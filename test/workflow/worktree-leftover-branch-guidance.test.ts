import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo } from "./_worktree-fixture.ts";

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

	expect(caught.message, "the English half must name the probe").toContain(`git -C ${dir} show-ref refs/heads/${branch}`);
	expect(caught.message, "the English half must admit that merge/prune cannot clear this branch").toContain("has no worktree record");
	expect(caught.message, "the English half must offer the safe branch deletion").toContain(`git -C ${dir} branch -d ${branch}`);
	expect(caught.message, "a force delete must stay gated behind a confirmation").toContain("only after confirming nothing in it is worth keeping");
	// Ordered steps: merge what is worth keeping -> `-d` -> `-D` last. A fixed sequence is the only form the user can execute.
	const enMergeAt = caught.message.indexOf(`merge or cherry-pick its commits into ${base}`);
	const enDashAt = caught.message.indexOf(`branch -d ${branch}`);
	const enForceAt = caught.message.indexOf(`branch -D ${branch}`);
	expect(enMergeAt >= 0 && enMergeAt < enDashAt && enDashAt < enForceAt, `the English order must be merge -> -d -> -D, actual: ${caught.message}`).toBe(true);

	expect(caught.messageZh, "the Chinese half must not decay to English").toContain("\u6b8b\u7559\u5206\u652f");
	expect(caught.messageZh, "the Chinese half must state that merge/prune cannot clear it").toContain("\u6ca1\u6709 worktree \u8bb0\u5f55");
	expect(caught.messageZh, "the Chinese half must name the safe cleanup commands").toContain(`git -C ${dir} branch -d ${branch}`);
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
