import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo } from "./_worktree-fixture.ts";

/**
 * #46 (reviewer finding): when `git worktree add -b <branch>` hits a leftover branch that still carries commits, the failure rollback
 * deliberately keeps it (someone's work), and the bare stderr left the user with no cleanup path. The thrown error must now name the
 * exact probe and deletion commands, in both languages, so triage never ends at "already exists".
 */
it("a leftover branch with its own commits is kept and the error names the cleanup commands in both languages", () => {
	const dir = freshRepo("wt-leftover-guidance");
	const taskId = "t-leftover";
	const branch = wt.worktreeBranch(taskId);

	// A branch that moved past this creation's start commit must survive the rollback (deleting it would destroy real work), so it stays
	// exactly the leftover the guidance is for.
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
	expect(caught.message, "the English half must name the probe and the deletion command").toContain(`git -C ${dir} show-ref refs/heads/${branch}`);
	expect(caught.message, "the English half must prefer the safe prune path").toContain("/steward worktree prune");
	expect(caught.message, "the English half must offer the safe branch deletion").toContain(`git -C ${dir} branch -d ${branch}`);
	expect(caught.message, "a force delete must stay gated behind a confirmation").toContain("only after confirming it holds no commits worth keeping");
	expect(caught.messageZh, "the Chinese half must not decay to English").toContain("\u6b8b\u7559\u5206\u652f");
	expect(caught.messageZh, "the Chinese half must name the safe cleanup commands").toContain(`git -C ${dir} branch -d ${branch}`);
	expect(caught.messageZh, "the Chinese half must point at the safe prune command too").toContain("/steward worktree prune");
	expect(caught.messageZh, "the Chinese half must gate the force delete behind a confirmation").toContain("\u4ec5\u5728\u786e\u8ba4\u8be5\u5206\u652f\u6ca1\u6709\u9700\u8981\u4fdd\u7559\u7684\u63d0\u4ea4\u540e");
});
