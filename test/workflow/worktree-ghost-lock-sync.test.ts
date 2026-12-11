import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { acquireProjectLock } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool, type RackProcess } from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import { worktreeLockFile, type WorktreeRecord } from "../../src/workflow/worktree.ts";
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
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions });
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
