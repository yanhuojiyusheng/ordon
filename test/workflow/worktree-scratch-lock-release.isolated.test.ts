import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, internals, trackRuntime } from "./_worktree-fixture.ts";

/**
 * Injected `removeHeldLockFile` fault: the real implementation always calls `release()` exactly once (unlink path
 * in `unlinkAndClose` or its registry-error catch) and returns `false` when the lock file could not be removed.
 * The fault reproduces that exact contract without needing to force a filesystem/registry error.
 */
const lockFault = vi.hoisted(() => ({ returnFalseAfterRelease: false, calls: 0 }));
vi.mock("../../src/workflow/worktree.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../src/workflow/worktree.ts")>();
	const removeHeldLockFile = (lockPath: string, release: () => void): boolean => {
		lockFault.calls += 1;
		if (!lockFault.returnFalseAfterRelease) return real.removeHeldLockFile(lockPath, release);
		release();
		return false;
	};
	return { ...real, removeHeldLockFile };
});

afterEach(() => {
	lockFault.returnFalseAfterRelease = false;
	lockFault.calls = 0;
});

function scratchRuntime(tag: string): { repo: string; rt: StewardRuntime; ownerSessionFile: string } {
	const repo = freshRepo(`scratch-lock-${tag}`);
	const paths = stewardPaths(repo);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: repo, deliverToBoss: () => {} });
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	return { repo, rt, ownerSessionFile: loadTeam(paths).members.w1!.sessionFile };
}

function createScratch(repo: string, ownerSessionFile: string, taskId: string, ownerTaskId: string): wt.WorktreeRecord {
	return wt.createWorktree({
		root: repo,
		taskId,
		owner: "w1",
		ownerGeneration: 1,
		ownerSessionFile,
		assigner: "boss",
		kind: "scratch",
		ownerTaskId,
		allowDirty: true,
	});
}

describe("scratch worktree lock release on removeHeldLockFile false return", () => {
	it("dropScratchWorktree clears release after removeHeldLockFile already released once and returned false", () => {
		const { repo, rt, ownerSessionFile } = scratchRuntime("drop");
		const record = createScratch(repo, ownerSessionFile, "scratch-t-drop-exp1", "t-drop");
		lockFault.returnFalseAfterRelease = true;

		// Before the fix, `finally { release?.(); }` closed the already-closed DatabaseSync and threw ERR_INVALID_STATE.
		const result = internals(rt).worktrees.dropScratchWorktree(record.taskId, { owner: "w1" });

		expect(result.ok, result.message).toBe(true);
		expect(lockFault.calls).toBe(1);
		expect(existsSync(record.path), "the scratch checkout must still be removed even when lock cleanup reports failure").toBe(false);
	});

	it("cleanupScratchWorktrees clears release after removeHeldLockFile already released once and returned false", () => {
		const { repo, rt, ownerSessionFile } = scratchRuntime("cleanup");
		const record = createScratch(repo, ownerSessionFile, "scratch-t-clean-exp1", "t-clean");
		lockFault.returnFalseAfterRelease = true;

		// Before the fix, the finally double release threw ERR_INVALID_STATE out of cleanupScratchWorktrees despite removal succeeding.
		const result = internals(rt).worktrees.cleanupScratchWorktrees((entry) => entry.taskId === record.taskId);

		expect(result.removed).toEqual([record.taskId]);
		expect(result.failed).toEqual([]);
		expect(lockFault.calls).toBe(1);
		expect(existsSync(record.path), "the scratch checkout must still be removed even when lock cleanup reports failure").toBe(false);
	});
});
