import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { buildSampleTeam, rtOf } from "./_task-model-fixture.ts";
import { freshRepo } from "./_worktree-fixture.ts";

it("worktree-replay-branch: member-created replay branch merges cleanly and unblocks finish_task without branch-mismatch refusal", async () => {
	const dir = freshRepo("wt-replay-ok");
	try {
		buildSampleTeam(dir);
		const rt = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-wt-replay", deliverToBoss: () => {} }));
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		try {
			const record = wt.createWorktree({ root: dir, taskId: "t-replay-1", owner: "w1", department: "fix" });
			// Member creates a clean replay branch (like ret/xiaoyue-824 or replay-567a9a80) inside the isolated worktree.
			wt.git(record.path, ["checkout", "-b", "ret/xiaoyue-824"], false);
			writeFileSync(join(record.path, "replay.txt"), "clean replayed patch\n", "utf8");
			wt.git(record.path, ["add", "replay.txt"], false);
			wt.git(record.path, ["commit", "-m", "clean replay commit"], false);

			const validity = wt.inspectWorktreeValidity(record);
			expect(validity.valid).toBe(true);
			expect(validity.reason).not.toContain("does not match");
			expect(validity.aheadCommits).toBe(1);

			const preview = rt.inspectWorktree("t-replay-1");
			expect(preview.ok).toBe(true);
			expect(preview.message).toContain("ret/xiaoyue-824");
			expect(preview.diff).toContain("clean replayed patch");

			// Merge via coordinator: must merge the actual replay branch `ret/xiaoyue-824` (not the untouched `steward/t-replay-1`).
			const merged = await rt.settleWorktree("t-replay-1", "merge");
			expect(merged.ok, `replay branch merge should succeed: ${merged.message}`).toBe(true);
			expect(readFileSync(join(dir, "replay.txt"), "utf8")).toBe("clean replayed patch\n");
			expect(existsSync(record.path)).toBe(false);
			// Steward temporary branch is cleaned up; custom replay branch is not force-deleted.
			expect(wt.git(dir, ["branch", "--list", record.branch]).stdout.trim()).toBe("");
			expect(wt.git(dir, ["branch", "--list", "ret/xiaoyue-824"]).stdout.trim()).toContain("ret/xiaoyue-824");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree-replay-branch: syncWorktree works on a replay branch and a replay branch with no unmerged diff passes finish_task", () => {
	const dir = freshRepo("wt-replay-sync");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-replay-sync" });
		wt.git(record.path, ["checkout", "-b", "candidate/linear-v2"], false);
		// Advance main so syncWorktree actually merges upstream commits into the replay branch.
		writeFileSync(join(dir, "upstream.txt"), "from main\n", "utf8");
		wt.git(dir, ["add", "upstream.txt"], false);
		wt.git(dir, ["commit", "-m", "upstream advance"], false);

		const synced = wt.syncWorktree(record);
		expect(synced.ok, `syncWorktree should work on replay branch: ${synced.reason ?? ""}`).toBe(true);
		expect(readFileSync(join(record.path, "upstream.txt"), "utf8")).toBe("from main\n");

		// When replay branch has no extra unmerged commits relative to base, inspectWorktreeValidity returns valid: false (no deadlock).
		const recordClean = wt.createWorktree({ root: dir, taskId: "t-replay-clean" });
		wt.git(recordClean.path, ["checkout", "-b", "replay-clean-noop"], false);
		const validity = wt.inspectWorktreeValidity(recordClean);
		expect(validity.valid, `clean replay branch should not deadlock finish/prune: ${validity.reason}`).toBe(false);
		expect(validity.reason).not.toContain("does not match");
		expect(wt.removeWorktree(recordClean).ok).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree-replay-branch: safety guards still hard-block department branch drift, protected trunk/base switches, steward sibling branches, and detached HEAD", () => {
	const dir = freshRepo("wt-replay-guards");
	try {
		// 1) Department worktree switching to any other branch is still refused.
		const deptRec = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("dev"), kind: "department", department: "dev" });
		wt.git(deptRec.path, ["checkout", "-b", "candidate/dept-drift"], false);
		const deptValidity = wt.inspectWorktreeValidity(deptRec);
		expect(deptValidity.valid).toBe(true);
		expect(deptValidity.reason).toContain("does not match");
		const deptMerge = wt.mergeWorktree(deptRec);
		expect(deptMerge.ok).toBe(false);
		expect(deptMerge.reason).toContain("does not match");

		// 2) Task worktree switching to another Steward-managed branch is refused.
		const taskA = wt.createWorktree({ root: dir, taskId: "t-guard-a" });
		wt.git(taskA.path, ["checkout", "-b", "steward/t-forged"], false);
		const forgedMerge = wt.mergeWorktree(taskA);
		expect(forgedMerge.ok).toBe(false);
		expect(forgedMerge.reason).toContain("does not match");

		// 3) Task worktree on detached HEAD is still refused.
		const taskDetached = wt.createWorktree({ root: dir, taskId: "t-guard-detached" });
		wt.git(taskDetached.path, ["checkout", "--detach", "HEAD"], false);
		const detachedMerge = wt.mergeWorktree(taskDetached);
		expect(detachedMerge.ok).toBe(false);
		expect(detachedMerge.reason).toContain("detached HEAD");

		// 4) Task worktree switched to a branch named `master` (protected trunk) is still refused.
		const taskTrunk = wt.createWorktree({ root: dir, taskId: "t-guard-trunk" });
		wt.git(taskTrunk.path, ["checkout", "-b", "master"], false);
		const trunkMerge = wt.mergeWorktree(taskTrunk);
		expect(trunkMerge.ok).toBe(false);
		expect(trunkMerge.reason).toContain("does not match");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
