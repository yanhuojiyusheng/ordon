import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireProjectLock } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool, type RackProcess } from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import { createWorktree, needsIsolation, worktreeLockFile, type WorktreeRecord } from "../../src/workflow/worktree.ts";
import { freshRepo, isolated } from "./_worktree-fixture.ts";
import { poolState } from "../rack/_rack-internals.ts";

const TIMEOUT = "timeout on setDir(cwd) after 30s";

/** A child rack stand-in whose cwd switch "times out" while the child keeps the checkout's shared lock, exactly like a real turn outlasting SET_DIR_TIMEOUT_MS. */
interface GhostRack {
	name: string;
	isUp: boolean;
	childLock?: () => void;
	setDir(member: string, dir: string, lockFile?: string): Promise<void>;
	releaseDir(member: string): Promise<void>;
	forgetDir(member: string): void;
	reportCrashBeforeDeath(name: string): Promise<void>;
}

/**
 * Regression: a `setDir(cwd)` timeout must not make the checkout's shared lock unreachable.
 *
 * Defect: `RackPool.setMemberDir` registered `memberDirs` only after the frame resolved, so a timed-out/rolled-back bind left the child's ghost
 * lock with no in-memory trace at all; `WorktreeCoordinator.holdersOf` only scanned `boundWorktrees`, so a merge could only ever answer
 * `ProjectBusyError` until the process died.
 */
it("ghost lock: a timed-out cwd switch stays registered and is releasable, so the blocked merge recovers", async () => {
	const dir = freshRepo("wt-ghost-lock-sync");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	const ghost: GhostRack = {
		name: "rack-1",
		isUp: true,
		setDir: async (_member: string, _dir: string, lockFile?: string) => {
			// The real child acquires the checkout's shared lock inside spawnSession and keeps it when the host's frame wait times out.
			if (lockFile) ghost.childLock = acquireProjectLock(lockFile, "shared");
			throw new Error(TIMEOUT);
		},
		releaseDir: async () => {
			ghost.childLock?.();
			ghost.childLock = undefined;
		},
		forgetDir: () => {},
		reportCrashBeforeDeath: async () => {},
	};
	poolState(pool).racks.set("rack-1", ghost as unknown as RackProcess);
	poolState(pool).memberRack.set("w1", "rack-1");
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const lockBusy = (record: WorktreeRecord): boolean => {
		try {
			acquireProjectLock(worktreeLockFile(record.stateRoot ?? dir, record.taskId, paths.teamName), "exclusive")();
			return false;
		} catch {
			return true;
		}
	};
	const cleanup = (record: WorktreeRecord): void => {
		const current = coord.worktreeOf(record.taskId);
		if (current) coord.discardWorktree(record.taskId, { force: true });
		coord.releaseAllLocks();
	};

	try {
		const record = isolated(coord.isolateFor("t-ghost", "w1", team, { isolation: true, reason: "", repo: dir, branch: "main" })).record;
		execFileSync("git", ["add", "-A"], { cwd: record.path });
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "ghost work"], { cwd: record.path });
		// Hand the checkout back to the child so only the rack-side ghost remains, then reproduce the timed-out switch.
		expect(await coord.releaseWorktree("w1"), "the in-memory fixture binding is released first").toBeUndefined();
		const warn = await coord.bindMemberWorktree("w1", record);
		expect(warn, `the switch must report the timeout: ${warn ?? ""}`).toContain(TIMEOUT);
		expect(coord.isBound("w1"), "the rolled-back bind must not leave an in-memory binding").toBe(false);

		// Fix A: the registration survives the timeout, so the ghost is traceable while its lock still blocks the merge.
		expect(pool.memberDir("w1"), "the timed-out switch must stay registered").toBe(record.path);
		expect(lockBusy(record), "the ghost child lock must still block an exclusive merge lock").toBe(true);

		// Fix B: the ghost joins the holder set and the ghost-only release path frees the lock.
		const holdersRelease = await coord.releaseWorktreeHolders(record.taskId);
		expect(holdersRelease, "releasing ghost holders must succeed").toBeUndefined();
		expect(pool.memberDir("w1"), "a confirmed release clears the ghost registration").toBeUndefined();
		expect(lockBusy(record), "the ghost lock must be gone after the release").toBe(false);

		const merged = coord.mergeWorktree(record.taskId);
		expect(merged.ok, `the merge must recover once the ghost lock is released: ${merged.message}`).toBe(true);
		cleanup(record);
	} finally {
		coord.releaseAllLocks();
		ghost.childLock?.();
	}
});

/** The shared lock of a checkout that is still bound in memory: `busy()` is true exactly while it is held. */
function checkoutLock(record: WorktreeRecord, paths: ReturnType<typeof stewardPaths>): { release: () => void; busy: () => boolean } {
	const lockFile = worktreeLockFile(record.stateRoot ?? record.root, record.taskId, paths.teamName);
	const release = acquireProjectLock(lockFile, "shared");
	let closed = false;
	return {
		// A lock is closed exactly once: the coordinator's `releaseAllLocks` may already have closed this one.
		release: () => {
			if (closed) return;
			closed = true;
			release();
		},
		busy: () => {
			try {
				acquireProjectLock(lockFile, "exclusive")();
				return false;
			} catch {
				return true;
			}
		},
	};
}

/**
 * Regression (P1): `isolateFor` used to publish the new binding over an older one, so an ownership-mismatch catch released the *new*
 * lock while the previous checkout's closure was lost — its shared lock stayed held by nobody knowable.
 *
 * Fix: the displaced binding keeps its closure (`displacedBindings`), so a later reset of that directory can release it and stop
 * always releases it; the new binding is published as before, because a member must keep working while a reset is unconfirmed.
 */
it("isolate: replacing a live binding keeps the previous checkout's shared lock releasable", () => {
	const dir = freshRepo("wt-isolate-displace");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const previous = createWorktree({ root: dir, taskId: "t-old" });
	const lock = checkoutLock(previous, paths);
	const internalsOf = coord as unknown as { boundWorktrees: Map<string, { release: () => void; dir: string }> };
	internalsOf.boundWorktrees.set("w1", { release: lock.release, dir: previous.path });
	try {
	const next = coord.isolateFor("t-new", "w1", team, needsIsolation({ root: dir, hasWriter: true }), undefined, "boss");
	expect(next.isolation, "the new task still gets its checkout").toBe(true);
	expect(coord.boundDirOf("w1"), "the new binding is published under the new checkout").toBe(next.isolation ? next.record.path : "");
	expect(lock.busy(), "the previous checkout's shared lock is still held (its closure is not lost)").toBe(true);
	} finally {
		lock.release();
		coord.releaseAllLocks();
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Regression (P1-c): the ownership-mismatch catch path of `isolateFor` (the previous task's checkout vanished, so the new binding
 * cannot be published) must release the new lock it just took and must not touch the previous checkout's lock.
 *
 * Readings: after the throw the old lock is still busy (count 1) and the new lock file is free (count 0), so neither is leaked.
 */
it("isolate: a failed rebind releases the new lock and keeps the old checkout's lock intact", () => {
	const dir = freshRepo("wt-isolate-mismatch");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const previous = createWorktree({ root: dir, taskId: "t-old" });
	const oldLock = checkoutLock(previous, paths);
	const gone: WorktreeRecord = { ...previous, taskId: "t-gone", path: join(dir, "gone-checkout") };
	const goneLockFile = worktreeLockFile(gone.stateRoot ?? gone.root, gone.taskId, paths.teamName);
	const lockFileFree = (file: string): boolean => {
		try {
			acquireProjectLock(file, "exclusive")();
			return true;
		} catch {
			return false;
		}
	};
	const internalsOf = coord as unknown as { boundWorktrees: Map<string, { release: () => void; dir: string }> };
	internalsOf.boundWorktrees.set("w1", { release: oldLock.release, dir: previous.path });
	try {
		expect(() => coord.isolateFor("t-gone", "w1", team, needsIsolation({ root: dir, hasWriter: true }), gone, "boss"), "a vanished checkout refuses the rebind").toThrow();
		// The catch path released exactly the lock it had just acquired for the failed attempt.
		expect(lockFileFree(goneLockFile), "the failed attempt's own lock is not leaked").toBe(true);
		expect(oldLock.busy(), "the previous binding's lock is untouched by the failed rebind").toBe(true);
		expect(internalsOf.boundWorktrees.get("w1")?.dir, "the previous binding is still published").toBe(previous.path);
	} finally {
		oldLock.release();
		coord.releaseAllLocks();
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Regression (P1): when `isolateFor` published a binding that `setMemberDir` never registered, the rollback released it through
 * `releaseMemberDir`, which scanned the *new* directory and reported it "confirmed" while the old registration stayed.
 *
 * Fix: a binding whose directory is not the pool's registration is dropped locally (its lock is safe to release: nothing was switched
 * into it), and no confirmation is invented for a directory the member never used.
 */
it("release: an unregistered isolate binding is dropped instead of confirmed through the wrong directory", async () => {
	const dir = freshRepo("wt-isolate-unregistered");
	const paths = stewardPaths(dir);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const oldDir = join(dir, "old-checkout");
	const next = createWorktree({ root: dir, taskId: "t-next" });
	const lock = checkoutLock(next, paths);
	const internalsOf = coord as unknown as { boundWorktrees: Map<string, { release: () => void; dir: string }> };
	internalsOf.boundWorktrees.set("w1", { release: lock.release, dir: next.path });
	poolState(pool).memberDirs.set("w1", { cwd: oldDir });
	try {
		const warn = await coord.releaseWorktree("w1");
		expect(warn, "a rollback of an unregistered binding reports nothing to fear").toBeUndefined();
		expect(internalsOf.boundWorktrees.has("w1"), "the unregistered binding is dropped").toBe(false);
		expect(lock.busy(), "its lock is released: no process was ever switched into that directory").toBe(false);
		expect(pool.memberDir("w1"), "the old registration is untouched").toBe(oldDir);
	} finally {
		coord.releaseAllLocks();
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Regression (BUG-04): `isolateFor` rebinding the same `record.path` overwrote the existing binding entry directly, losing the old
 * release closure and leaking its SQLite shared lock forever. The old closure must be released before republishing the same path.
 */
it("isolate: rebinding the same checkout path releases the previous binding's shared lock", () => {
	const dir = freshRepo("wt-isolate-same-path");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const record = createWorktree({ root: dir, taskId: "t-same" });
	const oldLock = checkoutLock(record, paths);
	const internalsOf = coord as unknown as { boundWorktrees: Map<string, { release: () => void; dir: string }> };
	internalsOf.boundWorktrees.set("w1", { release: oldLock.release, dir: record.path });
	try {
		const next = coord.isolateFor("t-same", "w1", team, needsIsolation({ root: dir, hasWriter: true }), record, "boss");
		expect(next.isolation).toBe(true);
		coord.releaseAllLocks();
		expect(oldLock.busy(), "the overwritten binding's shared lock must be released, not leaked").toBe(false);
	} finally {
		oldLock.release();
		coord.releaseAllLocks();
		rmSync(dir, { recursive: true, force: true });
	}
});
