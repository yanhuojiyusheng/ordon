import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { acquireProjectLock, WORKTREE_LOCK_REGISTRY_FILE } from "../../src/project/lock.ts";
import { ORDON_LOCK_DIR, ordonPaths } from "../../src/project/paths.ts";
import { DEFAULT_PROJECT_TMP_MAX_AGE_MS, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER, markManagedTempDir, sweepStaleTempDirs } from "../../src/project/tmp-cleanup.ts";
import type { RackPool } from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import { computeWorktreeContentFingerprint } from "../../src/workflow/worktree-fingerprint.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { needsIsolation, worktreeLockFile } from "../../src/workflow/worktree.ts";
import { freshProject, freshTemplateRepo } from "../helpers/fixture.ts";
import { rtOf } from "./_task-model-fixture.ts";
import { freshRepo, internals, spawnBusyLockProbe, waitForChildFile } from "./_worktree-fixture.ts";

describe("worktree-displaced-lock-leak", () => {
	/**
	 * Regression (Wade audit wave 4 Finding 2): a displaced checkout's shared worktree lock leaked whenever
	 * `releaseWorktree` first took the `registered !== current.dir` branch (dropping the local binding) and a retry then
	 * ran the ghost-registration path (`!current`).
	 *
	 * The second call confirmed the reset but returned early from the `!current` branch, skipping the
	 * `confirmed && displaced` cleanup at the bottom: `displacedBindings` kept the old lock closure forever, so an
	 * exclusive lock on the displaced checkout always answered ProjectBusyError ("in use or under review").
	 */

	it("release: a confirmed retry on the ghost path releases the displaced checkout's shared lock closure", async () => {
		const dir = freshRepo("wt-displaced-lock-leak");
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(paths, team);

		// Fake pool: the member registration stays on checkout A while the in-memory binding was already moved to B (the
		// cwd switch never landed). The first reset attempt is unconfirmed (process may still be running), the retry confirms.
		let memberDir: string | undefined;
		let releaseConfirmed = false;
		const pool = {
			memberDir: () => memberDir,
			releaseMemberDir: async (_member: string, resetDir: string) => {
				if (!releaseConfirmed) return { confirmed: false, reason: "the member session is still running" };
				if (memberDir === resetDir) memberDir = undefined;
				return { confirmed: true };
			},
			setMemberDir: async (_member: string, nextDir: string) => {
				memberDir = nextDir;
			},
		} as unknown as RackPool;
		const coord = new WorktreeCoordinator(dir, paths, pool);
		const verdict = () => needsIsolation({ root: dir, hasWriter: true });
		const lockBusy = (recordId: string, stateRoot: string): boolean => {
			try {
				acquireProjectLock(worktreeLockFile(stateRoot, recordId, paths.teamName), "exclusive")();
				return false;
			} catch {
				return true;
			}
		};
		const internalsOf = coord as unknown as {
			displacedBindings: Map<string, { release: () => void; dir: string }>;
			boundWorktrees: Map<string, { release: () => void; dir: string }>;
		};

		try {
			const first = coord.isolateFor("t-a", "w1", team, verdict());
			expect(first.isolation).toBe(true);
			if (!first.isolation) return;
			const a = first.record;
			// Pool registration points at A (the cwd switch for the first isolate landed).
			memberDir = a.path;

			const second = coord.isolateFor("t-b", "w1", team, verdict());
			expect(second.isolation).toBe(true);
			if (!second.isolation) return;
			const b = second.record;
			expect(coord.boundDirOf("w1"), "the new binding is B").toBe(b.path);
			expect(internalsOf.displacedBindings.get("w1")?.dir, "A is held as a displaced binding").toBe(a.path);
			expect(lockBusy(a.taskId, a.stateRoot ?? dir), "A's shared lock is still held by the displaced binding").toBe(true);

			// First release: pool registration still names A while the binding is B -> B is dropped and A's reset is unconfirmed.
			const firstWarn = await coord.releaseWorktree("w1");
			expect(firstWarn, "an unconfirmed release must warn instead of claiming success").toContain("could not be reset");
			expect(internalsOf.displacedBindings.get("w1")?.dir, "an unconfirmed reset keeps A's closure protected").toBe(a.path);
			expect(lockBusy(a.taskId, a.stateRoot ?? dir), "A's lock must stay held while the reset is unconfirmed").toBe(true);

			// Retry on the ghost path (no in-memory binding): the confirmed reset must now release A's displaced closure.
			releaseConfirmed = true;
			expect(await coord.releaseWorktree("w1"), "the confirmed ghost release settles").toBeUndefined();
			expect(internalsOf.displacedBindings.size, "the displaced binding must be cleared once its reset is confirmed").toBe(0);
			expect(lockBusy(a.taskId, a.stateRoot ?? dir), "A's shared lock must be acquirable after the confirmed release").toBe(false);
			expect(memberDir, "the confirmed release clears the pool registration").toBeUndefined();
		} finally {
			for (const id of ["t-a", "t-b"]) {
				if (coord.worktreeOf(id)) coord.discardWorktree(id, { force: true });
			}
			coord.releaseAllLocks();
		}
	});
});

describe("worktree-fingerprint-tmp-owner", () => {
	/**
	 * Regression guard for the `ordon-git-hash-*` temp directory created by `hashGitOutputInto`
	 * (`src/workflow/worktree-fingerprint.ts`): it must carry the managed-temp ownership marker so a
	 * crash/SIGKILL leftover is reclaimed by `sweepStaleTempDirs` after the idle window, while a
	 * same-prefix directory without the marker is never deleted.
	 */

	function initRepo(): string {
		return freshTemplateRepo("git-hash-repo", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	it("sweepStaleTempDirs reclaims a marked ordon-git-hash-* crash leftover but never an unmarked same-prefix dir", () => {
		const base = mkdtempSync(join(tmpdir(), "git-hash-owner-suite-"));
		try {
			const now = Date.now();
			const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
			const touch = (target: string) => utimesSync(target, oldSec, oldSec);

			// Simulated crash residue: mkdtemp dir + git output + ownership marker, no process left to clean it.
			const marked = join(base, "ordon-git-hash-abc123");
			mkdirSync(marked);
			writeFileSync(join(marked, "output"), "diff --git a/x b/x\n", "utf8");
			markManagedTempDir(marked);
			touch(join(marked, MANAGED_TMP_MARKER));
			touch(join(marked, "output"));
			touch(marked);

			// Same prefix but no marker: a foreign/user directory, never deleted.
			const unowned = join(base, "ordon-git-hash-foreign");
			mkdirSync(unowned);
			writeFileSync(join(unowned, "output"), "keep me\n", "utf8");
			touch(join(unowned, "output"));
			touch(unowned);

			const fresh = join(base, "ordon-git-hash-fresh");
			mkdirSync(fresh);
			writeFileSync(join(fresh, "output"), "in flight\n", "utf8");
			markManagedTempDir(fresh);

			const res = sweepStaleTempDirs({ baseDir: base, now, maxAgeMs: DEFAULT_STALE_TMP_MS, maxDurationMs: 5_000 });
			expect(res.removed, `marked crash leftover must be reclaimed: ${JSON.stringify(res)}`).toContain(marked);
			expect(existsSync(marked)).toBe(false);
			expect(existsSync(unowned), "unmarked same-prefix directory must never be swept").toBe(true);
			expect(existsSync(fresh), "fresh marked directory inside the idle window must be kept").toBe(true);
			expect(res.skippedUnowned).toBe(1);
			expect(res.skippedActive).toBeGreaterThanOrEqual(1);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("computeWorktreeContentFingerprint stamps its ordon-git-hash-* temp dir with the ownership marker and leaves no residue", () => {
		const repo = initRepo();
		const isolatedTmp = mkdtempSync(join(tmpdir(), "git-hash-tmpdir-"));
		const prevTmpdir = process.env.TMPDIR;
		try {
			process.env.TMPDIR = isolatedTmp;
			const fingerprint = computeWorktreeContentFingerprint(repo);
			expect(fingerprint, "fingerprint must be computed").toMatch(/^[0-9a-f]{64}$/);
			expect(readdirSync(isolatedTmp), "normal completion must remove its temp directory").toEqual([]);

			// Static guard: the ownership marker must be stamped right after mkdtempSync, otherwise a killed
			// process leaves an unmarked directory that sweepStaleTempDirs deliberately refuses to reclaim.
			const source = readFileSync(fileURLToPath(new URL("../../src/workflow/worktree-fingerprint.ts", import.meta.url)), "utf8");
			const createIdx = source.indexOf('mkdtempSync(join(tmpdir(), "ordon-git-hash-"))');
			const markIdx = source.indexOf("markManagedTempDir(tempDir)");
			expect(createIdx, "ordon-git-hash-* temp dir creation must stay present").toBeGreaterThanOrEqual(0);
			expect(markIdx, "the temp dir must be marked via markManagedTempDir(tempDir)").toBeGreaterThan(createIdx);
		} finally {
			if (prevTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmpdir;
			rmSync(repo, { recursive: true, force: true });
			rmSync(isolatedTmp, { recursive: true, force: true });
		}
	});
});

describe("worktree-incremental-dept-merge", () => {
	function setupNestedDeptRuntime(dir: string) {
		const raw = new OrdonRuntime({ cwd: dir, sessionId: "sess-wt-inc", deliverToBoss: () => {} });
		const paths = raw.paths;
		const nowIso = new Date().toISOString();
		const sf = (name: string) => join(paths.root, "members", name, "session.jsonl");
		saveTeam(paths, {
			version: 1,
			createdAt: nowIso,
			root: dir,
			departments: [
				{ name: "dev", manager: "dev-lead", members: ["dev-lead"] },
				{ name: "rel", parent: "dev", manager: "rel-lead", members: ["rel-lead", "w1"] },
			],
			members: {
				"dev-lead": { name: "dev-lead", codename: "Zhou", role: "manager", department: "dev", generation: 1, hiredAt: nowIso, sessionFile: sf("dev-lead") },
				"rel-lead": { name: "rel-lead", codename: "Min", role: "manager", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("rel-lead") },
				w1: { name: "w1", codename: "Yu", role: "worker", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("w1") },
			},
		});
		raw.reload();
		const rt = rtOf(raw);
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		return { raw, rt, coord: internals(raw).worktrees };
	}

	function holdersOf(coord: ReturnType<typeof internals>["worktrees"], dir: string): string[] {
		return (coord as unknown as { holdersOf(path: string): string[] }).holdersOf(dir);
	}

	it("worktree-incremental: boss promotes a verified department commit to root main while resident manager is active and child worktrees stay open", async () => {
		const dir = freshRepo("wt-inc-dept-root");
		try {
			const { raw, rt, coord } = setupNestedDeptRuntime(dir);
			try {
				// 1) Create top-level department worktree `dev` and bind `dev-lead` as active resident holding the shared lock.
				const ensured = raw.ensureDepartmentWorktree("dev", { owner: "dev-lead" });
				expect(ensured.ok).toBe(true);
				if (!ensured.ok) return;
				const deptRec = ensured.record;
				const bindWarn = await coord.bindMemberWorktree("dev-lead", deptRec);
				expect(bindWarn).toBeUndefined();
				rt.tracker.begin("dev-lead", "t-dev-coord");

				// 2) Land two commits on `ordon/dept-dev`: c1 (verified, ready to promote) and c2 (newer WIP), plus uncommitted WIP in dept worktree.
				writeFileSync(join(deptRec.path, "verified.txt"), "verified fix 567a9a80\n", "utf8");
				wt.git(deptRec.path, ["add", "verified.txt"], false);
				wt.git(deptRec.path, ["commit", "-m", "verified batch"], false);
				const c1 = wt.git(deptRec.path, ["rev-parse", "HEAD"]).stdout.trim();

				writeFileSync(join(deptRec.path, "wip-commit.txt"), "not ready yet\n", "utf8");
				wt.git(deptRec.path, ["add", "wip-commit.txt"], false);
				wt.git(deptRec.path, ["commit", "-m", "wip batch"], false);

				writeFileSync(join(deptRec.path, "uncommitted.txt"), "active manager edit\n", "utf8");

				// 3) Create an open child worktree branching off the department main branch.
				const childRec = wt.createWorktree({
					root: dir,
					taskId: "t-child-inflight",
					owner: "w1",
					department: "dev",
					baseDir: deptRec.path,
					parentTaskId: deptRec.taskId,
					allowDirty: true,
				});
				expect(existsSync(childRec.path)).toBe(true);

				// 4) Ordinary destructive merge MUST still refuse (active resident manager + open child worktree).
				const destructive = await raw.settleWorktree(deptRec.taskId, "merge");
				expect(destructive.ok, "non-incremental merge must remain blocked while resident manager is active").toBe(false);

				// 5) Incremental merge with `commit: c1` MUST succeed without touching deptRec.path, evicting dev-lead, or closing childRec!
				const promoted = await raw.settleWorktree(deptRec.taskId, "merge", {
					commit: c1.slice(0, 8),
					message: "fix: promote verified batch incrementally",
				});
				expect(promoted.ok, `incremental commit merge should succeed: ${promoted.message}`).toBe(true);
				expect(promoted.message).toContain("incrementally merged");

				// Root main receives ONLY c1 (`verified.txt`), NOT c2 (`wip-commit.txt`) and NOT `uncommitted.txt`.
				expect(readFileSync(join(dir, "verified.txt"), "utf8")).toBe("verified fix 567a9a80\n");
				expect(existsSync(join(dir, "wip-commit.txt"))).toBe(false);
				expect(existsSync(join(dir, "uncommitted.txt"))).toBe(false);

				// Department worktree, uncommitted WIP, resident manager binding, and child worktree all stay 100% intact!
				expect(existsSync(deptRec.path)).toBe(true);
				expect(readFileSync(join(deptRec.path, "uncommitted.txt"), "utf8")).toBe("active manager edit\n");
				expect(holdersOf(coord, deptRec.path)).toContain("dev-lead");
				expect(existsSync(childRec.path)).toBe(true);

				// 6) Incremental merge with `keepWorktree: true` (no `commit`) promotes department HEAD (`c2`) while still keeping everything intact!
				const promotedHead = await raw.settleWorktree(deptRec.taskId, "merge", {
					keepWorktree: true,
					message: "fix: promote department HEAD incrementally",
				});
				expect(promotedHead.ok, `incremental HEAD merge should succeed: ${promotedHead.message}`).toBe(true);
				expect(readFileSync(join(dir, "wip-commit.txt"), "utf8")).toBe("not ready yet\n");
				expect(existsSync(join(dir, "uncommitted.txt"))).toBe(false);
				expect(existsSync(deptRec.path)).toBe(true);
				expect(holdersOf(coord, deptRec.path)).toContain("dev-lead");
				expect(existsSync(childRec.path)).toBe(true);
			} finally {
				raw.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("worktree-incremental: supports sub-department incremental merge into parent department and rejects invalid commits or non-department worktrees", async () => {
		const dir = freshRepo("wt-inc-dept-guards");
		try {
			const { raw, rt, coord } = setupNestedDeptRuntime(dir);
			try {
				const devEnsured = raw.ensureDepartmentWorktree("dev", { owner: "dev-lead" });
				const relEnsured = raw.ensureDepartmentWorktree("rel", { owner: "rel-lead" });
				expect(devEnsured.ok && relEnsured.ok).toBe(true);
				if (!devEnsured.ok || !relEnsured.ok) return;

				await coord.bindMemberWorktree("dev-lead", devEnsured.record);
				await coord.bindMemberWorktree("rel-lead", relEnsured.record);
				rt.tracker.begin("dev-lead", "t-dev");
				rt.tracker.begin("rel-lead", "t-rel");

				// Commit on sub-department `rel` and an open worker child under `rel`.
				writeFileSync(join(relEnsured.record.path, "rel-verified.txt"), "rel ok\n", "utf8");
				wt.git(relEnsured.record.path, ["add", "rel-verified.txt"], false);
				wt.git(relEnsured.record.path, ["commit", "-m", "rel verified"], false);
				const relSha = wt.git(relEnsured.record.path, ["rev-parse", "HEAD"]).stdout.trim();

				wt.createWorktree({
					root: dir,
					taskId: "t-rel-worker",
					owner: "w1",
					department: "rel",
					baseDir: relEnsured.record.path,
					parentTaskId: relEnsured.record.taskId,
				});

				// 1) Parent manager `dev-lead` (`requester: "dev-lead"`) incrementally merges sub-department `rel` into `dev` while `rel-lead` & `w1` stay active!
				const subPromoted = await raw.settleWorktree(relEnsured.record.taskId, "merge", {
					targetDir: devEnsured.record.path,
					requester: "dev-lead",
					commit: relSha,
				});
				expect(subPromoted.ok, `sub-department incremental merge should succeed: ${subPromoted.message}`).toBe(true);
				expect(readFileSync(join(devEnsured.record.path, "rel-verified.txt"), "utf8")).toBe("rel ok\n");
				expect(holdersOf(coord, relEnsured.record.path)).toContain("rel-lead");

				// 2) Reject unrelated commit that is NOT an ancestor of the department branch.
				const strayWt = wt.createWorktree({ root: dir, taskId: "t-stray-branch" });
				writeFileSync(join(strayWt.path, "stray.txt"), "unrelated\n", "utf8");
				wt.git(strayWt.path, ["add", "stray.txt"], false);
				wt.git(strayWt.path, ["commit", "-m", "stray"], false);
				const straySha = wt.git(strayWt.path, ["rev-parse", "HEAD"]).stdout.trim();

				const unrelated = await raw.settleWorktree(devEnsured.record.taskId, "merge", { commit: straySha });
				expect(unrelated.ok).toBe(false);
				expect(unrelated.message).toContain("not an ancestor");

				// 3) Reject flag-like commit refs (git option injection).
				const flagRef = await raw.settleWorktree(devEnsured.record.taskId, "merge", { commit: "--all" });
				expect(flagRef.ok).toBe(false);
				expect(flagRef.message).toContain("invalid commit ref");

				// 4) Reject keepWorktree/commit on a non-department leaf task worktree.
				const leafKeep = await raw.settleWorktree(strayWt.taskId, "merge", { keepWorktree: true });
				expect(leafKeep.ok).toBe(false);
				expect(leafKeep.message).toContain("only supported for department");
			} finally {
				raw.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("worktree-leftover-branch-guidance", () => {
	/**
	 * #52 (reviewer finding): the leftover-branch guidance must be executable. This case has no worktree record (a record fails fast
	 * earlier), so `worktree merge` has no checkout to merge and `worktree prune` only clears merged/orphan artifacts: the message must
	 * admit that and name the manual order instead — inspect, merge/cherry-pick what is worth keeping, `branch -d`, `-D` only last.
	 * The test then performs exactly that order and proves the retry succeeds, so the copy cannot drift away from real git behaviour.
	 */
	it("a leftover branch with commits is kept, and the guidance's manual order actually clears it", () => {
		const dir = freshRepo("wt-leftover-guidance");
		const taskId = "t-leftover";
		const branch = wt.worktreeBranch(taskId);
		const base = wt.currentBranch(dir) ?? "main";

		// A branch that moved past this creation's start commit must survive the rollback (deleting it would destroy real work), which
		// is exactly the leftover the guidance is for.
		wt.git(dir, ["commit", "-q", "--allow-empty", "-m", "stale work"], false);
		wt.git(dir, ["branch", branch, "HEAD"], false);
		wt.git(dir, ["reset", "-q", "--hard", "HEAD~1"], false);

		let caught: unknown;
		try {
			wt.createWorktree({ root: dir, taskId });
		} catch (error) {
			caught = error;
		}
		expect(caught instanceof wt.WorktreeError, `a leftover branch must make creation fail loudly: ${String(caught)}`).toBe(true);
		if (!(caught instanceof wt.WorktreeError)) return;
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok, "the rollback must not delete a branch that carries commits").toBe(true);

		const displayDir = dir.replace(/\\/g, "/");
		expect(caught.message, "the English half must name the probe").toContain(`git -C ${displayDir} show-ref refs/heads/${branch}`);
		expect(caught.message, "the English half must admit that merge/prune cannot clear this branch").toContain("has no worktree record");
		expect(caught.message, "the English half must offer the safe branch deletion").toContain(`git -C ${displayDir} branch -d ${branch}`);
		expect(caught.message, "a force delete must stay gated behind a confirmation").toContain("only after confirming nothing in it is worth keeping");
		// Ordered steps: merge what is worth keeping -> `-d` -> `-D` last. A fixed sequence is the only form the user can execute.
		const enMergeAt = caught.message.indexOf(`merge or cherry-pick its commits into ${base}`);
		const enDashAt = caught.message.indexOf(`branch -d ${branch}`);
		const enForceAt = caught.message.indexOf(`branch -D ${branch}`);
		expect(enMergeAt >= 0 && enMergeAt < enDashAt && enDashAt < enForceAt, `the English order must be merge -> -d -> -D, actual: ${caught.message}`).toBe(true);

		expect(caught.messageZh, "the Chinese half must not decay to English").toContain("\u6b8b\u7559\u5206\u652f");
		expect(caught.messageZh, "the Chinese half must state that merge/prune cannot clear it").toContain("\u6ca1\u6709 worktree \u8bb0\u5f55");
		expect(caught.messageZh, "the Chinese half must name the safe cleanup commands").toContain(`git -C ${displayDir} branch -d ${branch}`);
		expect(caught.messageZh, "the Chinese half must gate the force delete behind a confirmation").toContain("\u8be5\u5206\u652f\u6ca1\u6709\u9700\u8981\u4fdd\u7559\u7684\u63d0\u4ea4");
		expect(caught.messageZh.indexOf(`branch -d ${branch}`) > 0 && caught.messageZh.indexOf(`branch -D ${branch}`) > caught.messageZh.indexOf(`branch -d ${branch}`), "the Chinese order must keep -d before -D").toBe(true);

		// Executability proof: doing exactly what the guidance says (merge the branch into the base, then `branch -d`) clears the blocker,
		// so the retry with the same taskId succeeds instead of hitting the very same "branch already exists".
		expect(wt.git(dir, ["merge", "-q", "--no-ff", "-m", "bring the stale work in", branch], false).ok, "the documented merge step must work").toBe(true);
		expect(wt.git(dir, ["branch", "-d", branch], false).ok, "the documented safe delete must work once the branch is merged").toBe(true);
		const retried = wt.createWorktree({ root: dir, taskId });
		expect(retried.taskId).toBe(taskId);
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok, "the retry must recreate the branch").toBe(true);
	});
});

describe("worktree-prune-registry-lock", () => {
	it("pruneStaleWorktreeLocks: skips the resident worktree-locks.sqlite registry instead of self-locking it, while still pruning stale task locks", () => {
		const { dir } = freshProject("wt-prune-registry");
		const paths = ordonPaths(realpathSync(dir));
		mkdirSync(paths.locks, { recursive: true });
		const registry = join(paths.locks, WORKTREE_LOCK_REGISTRY_FILE);
		writeFileSync(registry, "");

		// Hold the registry from another connection: skipping the resident file returns at once, while treating it as a
		// candidate would try to acquire the registry through itself and wait out the 1s registry timeout.
		const release = acquireProjectLock(registry, "exclusive");
		try {
			const started = Date.now();
			const removed = wt.pruneStaleWorktreeLocks(dir);
			const elapsed = Date.now() - started;
			expect(removed).toEqual([]);
			expect(elapsed, `resident registry must not be locked by prune (took ${elapsed}ms)`).toBeLessThan(500);
			expect(existsSync(registry), "the resident registry must stay on disk").toBe(true);
		} finally {
			release();
		}

		const stale = join(paths.locks, "worktree-t-stale.sqlite");
		writeFileSync(stale, "");
		const beforeIno = statSync(registry).ino;
		const removed = wt.pruneStaleWorktreeLocks(dir);
		expect(removed.includes("worktree-t-stale.sqlite"), `stale per-task locks should still be pruned: ${JSON.stringify(removed)}`).toBe(true);
		expect(!existsSync(stale), "the stale per-task lock should be removed").toBe(true);
		expect(existsSync(registry) && statSync(registry).ino === beforeIno, "the resident registry must be neither deleted nor recreated").toBe(true);
	});
});

describe("runtime-project-tmp-sweep", () => {
	const seedTmpEntry = (tmpRoot: string, name: string, stale: boolean): string => {
		const entry = join(tmpRoot, name);
		mkdirSync(entry, { recursive: true });
		const file = join(entry, "artifact.log");
		writeFileSync(file, "payload");
		if (stale) {
			const staleAgeSec = (DEFAULT_PROJECT_TMP_MAX_AGE_MS + 2 * 60 * 60 * 1000) / 1000;
			const old = Date.now() / 1000 - staleAgeSec;
			utimesSync(file, old, old);
			utimesSync(entry, old, old);
		}
		return entry;
	};

	const startRuntimeWithSweep = (dir: string): OrdonRuntime => {
		delete process.env.PI_ORDON_DISABLE_TMP_CLEANUP;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.start();
		vi.advanceTimersByTime(15_000);
		return rt;
	};

	const finishRuntimeWithSweep = (rt: OrdonRuntime | undefined, dir: string, previousCleanupEnv: string | undefined, fakeTimers: boolean): void => {
		rt?.stop();
		if (fakeTimers) vi.useRealTimers();
		if (previousCleanupEnv === undefined) delete process.env.PI_ORDON_DISABLE_TMP_CLEANUP;
		else process.env.PI_ORDON_DISABLE_TMP_CLEANUP = previousCleanupEnv;
		rmSync(dir, { recursive: true, force: true });
	};

	it("automatic sweep covers legacy .ordon/tmp and sandbox .pi/ordon/tmp with the same TTL protection, without wiping fresh entries", () => {
		const dir = freshRepo("runtime-tmp-sweep-legacy");
		mkdirSync(join(dir, ".ordon", "teams", "default"), { recursive: true });
		const paths = ordonPaths(dir);
		expect(paths.tmp, "precondition: this fixture must resolve to the legacy .ordon state root").toBe(join(dir, ".ordon", "tmp"));

		const legacyTmp = paths.tmp;
		const sandboxTmp = join(dir, ".pi", "ordon", "tmp");
		mkdirSync(legacyTmp, { recursive: true });
		mkdirSync(sandboxTmp, { recursive: true });
		const staleLegacy = seedTmpEntry(legacyTmp, "old-legacy-26h", true);
		const freshLegacy = seedTmpEntry(legacyTmp, "fresh-legacy", false);
		const staleSandbox = seedTmpEntry(sandboxTmp, "old-sandbox-26h", true);
		const freshSandbox = seedTmpEntry(sandboxTmp, "fresh-sandbox", false);

		const previousCleanupEnv = process.env.PI_ORDON_DISABLE_TMP_CLEANUP;
		let rt: OrdonRuntime | undefined;
		let fakeTimers = false;
		try {
			fakeTimers = true;
			rt = startRuntimeWithSweep(dir);
			expect(!existsSync(staleLegacy), "the automatic sweep must TTL-clean legacy .ordon/tmp").toBe(true);
			expect(!existsSync(staleSandbox), "the automatic sweep must also TTL-clean sandbox .pi/ordon/tmp").toBe(true);
			expect(existsSync(freshLegacy), "fresh entries in legacy .ordon/tmp must survive the sweep").toBe(true);
			expect(existsSync(freshSandbox), "fresh entries in sandbox .pi/ordon/tmp must survive the sweep").toBe(true);
		} finally {
			finishRuntimeWithSweep(rt, dir, previousCleanupEnv, fakeTimers);
		}
	});

	it("automatic sweep in a new project cleans only .pi/ordon/tmp and leaves an unused legacy .ordon/tmp untouched", () => {
		const dir = freshRepo("runtime-tmp-sweep-new");
		const freshTmp = join(dir, ".pi", "ordon", "tmp");
		const legacyDecoy = join(dir, ".ordon", "tmp");
		mkdirSync(join(dir, ".pi", "ordon", "teams", "default"), { recursive: true });
		mkdirSync(freshTmp, { recursive: true });
		mkdirSync(legacyDecoy, { recursive: true });
		const staleFresh = seedTmpEntry(freshTmp, "old-fresh-26h", true);
		const liveFresh = seedTmpEntry(freshTmp, "fresh", false);
		const staleDecoy = seedTmpEntry(legacyDecoy, "old-decoy-26h", true);
		const paths = ordonPaths(dir);
		expect(paths.tmp, "precondition: this fixture must resolve to the new .pi/ordon state root").toBe(freshTmp);

		const previousCleanupEnv = process.env.PI_ORDON_DISABLE_TMP_CLEANUP;
		let rt: OrdonRuntime | undefined;
		let fakeTimers = false;
		try {
			fakeTimers = true;
			rt = startRuntimeWithSweep(dir);
			expect(!existsSync(staleFresh), "the automatic sweep must TTL-clean the active .pi/ordon/tmp").toBe(true);
			expect(existsSync(liveFresh), "fresh entries in .pi/ordon/tmp must survive the sweep").toBe(true);
			expect(existsSync(staleDecoy), "an unused legacy .ordon/tmp in a new project must stay untouched").toBe(true);
		} finally {
			finishRuntimeWithSweep(rt, dir, previousCleanupEnv, fakeTimers);
		}
	});
});

describe("worktree-root-merge-lock", () => {
	it("root-merge lock: a concurrent root merge is refused with a friendly busy message and succeeds after the holder releases", async () => {
		const dir = freshRepo("wt-root-merge-lock");
		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		let child: ChildProcess | undefined;
		try {
			const record = wt.createWorktree({ root: dir, taskId: "t-root-merge" });
			writeFileSync(join(record.path, "root-merge.txt"), "from task\n", "utf8");

			// The root git write mutex has one fixed cross-process key and lives in the project lock directory: every team merging
			// into the same root main directory must serialize on the very same file, so a team-scoped path would let two teams merge at once.
			const rootGitLock = wt.rootWorktreeGitLockFile(dir);
			expect(rootGitLock, `the root mutex must use a stable fixed key in the project lock directory, actual ${rootGitLock}`).toBe(
				join(dir, ORDON_LOCK_DIR, "worktree-git-__root__.sqlite"),
			);
			// Regression guard: the old team-scoped path stayed under `.pi/ordon-locks/teams/<team>/`, invisible to another team's merge.
			expect(rootGitLock.includes(`${join(ORDON_LOCK_DIR, "teams")}`), `the root mutex must not be team-scoped: ${rootGitLock}`).toBe(false);
			expect(dirname(rootGitLock), "the root mutex must sit directly in the project lock directory").toBe(join(dir, ORDON_LOCK_DIR));
			const signal = join(dir, "root-git-signal");
			const ack = join(dir, "root-git-ack");
			const holder = spawnBusyLockProbe(rootGitLock, signal, ack);
			child = holder.child;
			await waitForChildFile(signal, holder.child, { label: "root git write lock holder" });

			// While another process holds the root mutex, a second front-end must be refused at once and must not leave any scene behind.
			const busy = rt.mergeWorktree("t-root-merge");
			expect(!busy.ok && busy.message.includes("root main directory is busy") && busy.message.includes("retry later"), `a held root mutex must refuse the merge: ${busy.message}`).toBeTruthy();
			expect(!existsSync(join(dir, "root-merge.txt")), "after the refusal the root main directory must stay untouched").toBeTruthy();
			expect(rt.worktreeOf("t-root-merge") && existsSync(record.path), "after the refusal the source worktree and branch must be kept").toBeTruthy();

			writeFileSync(ack, "release");
			await holder.done;
			child = undefined;
			// Signal/ack files lived in the root directory: remove them so the dirty-target guard does not refuse the retry.
			for (const path of [signal, ack]) rmSync(path, { force: true });

			const merged = rt.mergeWorktree("t-root-merge");
			expect(merged.ok, `after the holder releases, the root merge should succeed: ${merged.message}`).toBeTruthy();
			expect(readFileSync(join(dir, "root-merge.txt"), "utf8").trim(), "the deliverable should reach the root main directory").toBe("from task");
			expect(!rt.worktreeOf("t-root-merge"), "a successful root merge should clean up the source worktree").toBeTruthy();
		} finally {
			if (child?.exitCode === null) child.kill();
			await rt.stopAndWait();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
