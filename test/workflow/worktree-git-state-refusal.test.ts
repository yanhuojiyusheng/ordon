import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	baseCommitOf,
	freshRepo,
	probeJson,
	spawnCreateWorktreeProbe,
	stripTypesProbeCommand,
} from "./_worktree-fixture.ts";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { dirname, join } from "node:path";



/** Assert the merge was refused and take its `reason` (`reason` is optional, so a missing one must fail on the spot instead of yielding "undefined"). */
const refusedReason = (result: { readonly ok: boolean; readonly reason?: string }, what: string): string => {
	if (!result.reason) throw new Error(`${what}: a refusal must give a reason, actual: ${JSON.stringify(result)}`);
	return result.reason;
};

it("worktree: a branch whose history contains nested Steward state commits is likewise refused automatic merging", () => {
	const dir = freshRepo("wt-nested-history");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-nested-history" });
		const file = "pkg/a/.pi/steward/team.json";
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "nested state fixture\n");
		wt.git(record.path, ["add", "--", file], false);
		wt.git(record.path, ["commit", "-m", "nested state fixture"], false);
		writeFileSync(join(record.path, "README.md"), "keep for review\n");
		const result = wt.mergeWorktree(record);
		expect(!result.ok, `nested state commits should be stopped by the history guard too: ${JSON.stringify(result)}`).toBeTruthy();
		const resultReason = refusedReason(result, "the merge should be refused");
		expect(resultReason.includes("touch Steward state"), `the refusal reason must name the state commits: ${resultReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "after the refusal the main branch stays as it was").toBe(baseCommitOf(record, "task branch baseline"));
		expect(existsSync(record.path), "keep the working tree for handling").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: on conflict the scene is kept and reported instead of being dropped silently", () => {
	const dir = freshRepo("wt-conflict");
	const record = wt.createWorktree({ root: dir, taskId: "t-par-2" });
	writeFileSync(join(record.path, "README.md"), "isolation-side change\n");
	// The main dir also changed the same line and committed: the merge is bound to conflict.
	writeFileSync(join(dir, "README.md"), "main-side change\n");
	wt.git(dir, ["add", "-A"]);
	wt.git(dir, ["commit", "-q", "-m", "boss change"]);
	const merged = wt.mergeWorktree(record);
	expect(!merged.ok, "a conflict should report a failure").toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
	expect((merged.conflicting ?? []).some((f) => /README\.md/.test(f)), `the conflicting files should be listed: ${JSON.stringify(merged)}`).toBeTruthy();
	// Scene preserved: both the worktree dir and the branch are still there, and the conflict markers stay in the main dir.
	expect(existsSync(record.path), "after a conflict the worktree must not be deleted").toBeTruthy();
	expect(wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "after a conflict the temporary branch must not be deleted").toBeTruthy();
	expect(/<<<<<<<|=======/.test(readFileSync(join(dir, "README.md"), "utf8")), "the main directory should keep the conflict scene").toBeTruthy();
	// This conflict must stay distinguishable from "the main dir already had an unfinished merge".
	expect(mergedReason.includes("this merge hit conflicts"), `this conflict needs the prefix explanation: ${mergedReason}`).toBeTruthy();
	expect(/git reset --merge/.test(mergedReason), `the default squash conflict on the root branch should suggest git reset --merge: ${mergedReason}`).toBeTruthy();
	expect(mergedReason.includes("README.md"), `this conflict must list the conflicting files: ${mergedReason}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: when the main directory has a leftover MERGE_HEAD the merge is stopped before doing anything", () => {
	const dir = freshRepo("wt-stale-merge");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-stale" });
		// A fresh file for delivery: keeps it from overlapping the README.md conflict made in the main dir.
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		// Create an unrelated conflicting merge in the main dir, leaving a MERGE_HEAD scene (as if the user had not cleaned up last time).
		wt.git(dir, ["switch", "-c", "side", baseCommitOf(record, "task branch baseline")], false);
		writeFileSync(join(dir, "README.md"), "side branch change\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-", "--discard-changes"], false);
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["merge", "side"]);
		expect(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "precondition: the main directory should be stuck in an unfinished merge").toBeTruthy();
		const mainHead = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const mergeHead = wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).stdout;
		const branchTip = wt.git(dir, ["rev-parse", "--verify", record.branch]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `with an unfinished merge in the main directory it must not even try to merge: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished merge"), `the reason should state that the main directory has an unfinished merge: ${mergedReason}`).toBeTruthy();
		expect(/git merge --abort/.test(mergedReason), `it should suggest abort: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("Nothing was changed in the main directory"), `it should state that the main directory was not changed: ${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `the conflicting files should be listed: ${JSON.stringify(merged)}`).toBeTruthy();
		// Key evidence: no git merge ran at all -- otherwise vague copy like "Merging is not possible" would show up.
		expect(!mergedReason.includes("Merging is not possible"), `git's vague error must not be passed through to the user: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("raw git merge output"), "a pre-check block must not carry the raw git merge output").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "the main-directory HEAD must not change").toBe(mainHead);
		expect(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).stdout, "MERGE_HEAD should keep its original value").toBe(mergeHead);
		expect(wt.git(dir, ["rev-parse", "--verify", record.branch]).stdout, "the task branch tip must not change").toBe(branchTip);
		expect(/<<<<<<<|=======/.test(readFileSync(join(dir, "README.md"), "utf8")), "the user's conflict scene must not be touched").toBeTruthy();
		// Clean up the scene (inside the temp repo only) to prove the new behaviour does not merely hang on the leftover state.
		wt.git(dir, ["merge", "--abort"], false);
		const after = wt.mergeWorktree(record);
		expect(after.ok, `after the abort it should merge normally: ${JSON.stringify(after)}`).toBeTruthy();
		expect(readFileSync(join(dir, "delivered.txt"), "utf8"), "after the merge the main directory should hold the isolated change").toBe("delivery from the isolation\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: with unmerged index entries but no MERGE_HEAD only the scene is reported, without guessing the abort command", () => {
	const dir = freshRepo("wt-unmerged-only");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-unmerged-only" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		wt.git(dir, ["switch", "-c", "side", baseCommitOf(record, "task branch baseline")], false);
		writeFileSync(join(dir, "README.md"), "side branch change\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-", "--discard-changes"], false);
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["merge", "side"]);
		// The user deleted MERGE_HEAD without resolving the index: the scene is still there but no longer identifiable as a merge or something else.
		rmSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim()), { force: true });
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "precondition: MERGE_HEAD is already cleared").toBeTruthy();
		expect(wt.git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length, "precondition: the index still has unmerged entries").toBeGreaterThan(0);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `unmerged index entries should stop it too: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("still has unmerged entries in the index"), `it should state that the index still has unmerged entries: ${mergedReason}`).toBeTruthy();
		expect(!/git merge --abort|git rebase --abort|git cherry-pick --abort/.test(mergedReason), `when the kind is unclear it must not guess an abort command: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git status"), `it should suggest using git status to see where it came from: ${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `the conflicting files should be listed: ${JSON.stringify(merged)}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "when stopped the main-directory HEAD must not change").toBe(head);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a rebase scene only suggests rebase --abort, never merge --abort", () => {
	const dir = freshRepo("wt-rebase");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-rebase" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		// Create a rebase conflict (unrelated to the task, purely the user's unfinished business from last time).
		wt.git(dir, ["switch", "-c", "rs", baseCommitOf(record, "task branch baseline")], false);
		writeFileSync(join(dir, "README.md"), "rs branch change\n");
		wt.git(dir, ["commit", "-qam", "rs"], false);
		wt.git(dir, ["switch", "-q", record.base], false);
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["rebase", "rs"]);
		expect(wt.git(dir, ["rev-parse", "--verify", "REBASE_HEAD"]).ok, "precondition: it should be stuck in a rebase scene").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "precondition: a rebase scene has no MERGE_HEAD").toBeTruthy();
		expect(wt.git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length, "precondition: the index has unmerged entries").toBeGreaterThan(0);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a rebase scene should stop it: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished rebase"), `it should state that this is a rebase scene: ${mergedReason}`).toBeTruthy();
		expect(/git rebase --abort/.test(mergedReason), `it should suggest git rebase --abort: ${mergedReason}`).toBeTruthy();
		expect(!/git merge --abort/.test(mergedReason), `a rebase scene must not suggest merge --abort: ${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `the conflicting files should be listed: ${JSON.stringify(merged)}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "when stopped the main-directory HEAD must not change").toBe(head);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a cherry-pick scene only suggests cherry-pick --abort", () => {
	const dir = freshRepo("wt-cherry-pick");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-cherry-pick" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		wt.git(dir, ["switch", "-c", "cp", baseCommitOf(record, "task branch baseline")], false);
		writeFileSync(join(dir, "README.md"), "cp branch change\n");
		wt.git(dir, ["commit", "-qam", "cp"], false);
		wt.git(dir, ["switch", "-q", record.base], false);
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["cherry-pick", "cp"]);
		expect(wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "precondition: it should be stuck in a cherry-pick scene").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "precondition: a cherry-pick scene has no MERGE_HEAD").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a cherry-pick scene should stop it: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished cherry-pick"), `it should state that this is a cherry-pick scene: ${mergedReason}`).toBeTruthy();
		expect(/git cherry-pick --abort/.test(mergedReason), `it should suggest git cherry-pick --abort: ${mergedReason}`).toBeTruthy();
		expect(!/git merge --abort|git rebase --abort/.test(mergedReason), `a cherry-pick scene must not give another abort: ${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `the conflicting files should be listed: ${JSON.stringify(merged)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a non-conflict merge failure passes git's output through unchanged without the 'this merge hit conflicts' wording", () => {
	const dir = freshRepo("wt-plain-fail");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-plain-fail" });
		writeFileSync(join(record.path, "README.md"), "isolation-side change\n");
		// The main dir changed the same file without committing: git merge refuses with "local changes would be overwritten",
		// a path that produces neither MERGE_HEAD nor unmerged entries (explicit allowDirtyMain to test how the low-level git failure passes through).
		writeFileSync(join(dir, "README.md"), "uncommitted main-side change\n");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record, { allowDirtyMain: true });
		expect(!merged.ok, `a dirty working area should report a failure: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(!mergedReason.includes("this merge hit conflicts"), `an ordinary failure must not invent conflict wording: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("Your local changes to the following files would be overwritten"), `git's original error should be kept verbatim: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git merge --abort"), `an ordinary failure must not add an abort suggestion: ${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).length, `an ordinary failure must not invent conflicting files: ${JSON.stringify(merged)}`).toBe(0);
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "an ordinary failure must not move the main-directory HEAD").toBe(head);
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "an ordinary failure must not leave a MERGE_HEAD behind").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: in a linked checkout (.git is a file) MERGE_HEAD is still recognised via the path git resolves", () => {
	const dir = freshRepo("wt-gitfile");
	const linked = join(dir, "linked");
	try {
		wt.git(dir, ["worktree", "add", "-q", "-b", "feature", linked], false);
		expect(existsSync(linked), "the linked checkout should be created").toBeTruthy();
		expect(!existsSync(join(linked, ".git", "MERGE_HEAD")), "precondition: in a linked checkout .git is a file, so a hand-built path finds no MERGE_HEAD").toBeTruthy();
		// Create a conflicting merge inside the linked checkout: MERGE_HEAD lands under worktrees/<name>/ in the main repo.
		writeFileSync(join(linked, "README.md"), "linked branch\n");
		wt.git(linked, ["commit", "-qam", "feature"], false);
		wt.git(dir, ["switch", "-c", "other", "main"], false);
		writeFileSync(join(dir, "README.md"), "other branch\n");
		wt.git(dir, ["commit", "-qam", "other"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		wt.git(linked, ["merge", "other"]);
		expect(wt.git(linked, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "precondition: the linked checkout should be stuck in an unfinished merge").toBeTruthy();
		// Add the conflicting file away and leave only MERGE_HEAD -- so only the MERGE_HEAD predicate can stop it,
		// and it can only be found through `git rev-parse --git-path`.
		writeFileSync(join(linked, "README.md"), "resolved\n");
		wt.git(linked, ["add", "README.md"], false);
		expect(wt.git(linked, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length, "precondition: the index has no unmerged entries any more").toBe(0);
		const record = wt.createWorktree({ root: linked, taskId: "t-gitfile", allowDirty: true });
		writeFileSync(join(record.path, "README.md"), "delivery from the isolation\n");
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `the linked checkout's MERGE_HEAD should stop it too: ${JSON.stringify(merged)}`).toBeTruthy();
		const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished merge"), `the linked checkout's MERGE_HEAD should be described as an unfinished merge: ${mergedReason}`).toBeTruthy();
		const gitPath = wt.git(linked, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim();
		// In a linked checkout git gives an absolute path, so the root must not be joined again.
		const resolved = gitPath.startsWith("/") ? gitPath : join(linked, gitPath);
		expect(existsSync(resolved), `MERGE_HEAD is still in place (we did not touch it): ${resolved}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a git am scene gets git am --abort instead of a rebase --abort that is bound to fail", () => {
	const dir = freshRepo("wt-am");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-am" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		// Create a patch that cannot apply: the side branch changed README and the main dir changed the same line.
		wt.git(dir, ["switch", "-qc", "side"], false);
		writeFileSync(join(dir, "README.md"), "side branch change\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		const patch = wt.git(dir, ["format-patch", "-1", "--stdout"], false).stdout;
		wt.git(dir, ["switch", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		writeFileSync(join(dir, "p.patch"), `${patch}\n`);
		const am = wt.git(dir, ["am", "p.patch"]);
		expect(!am.ok, `precondition: git am should fail to apply: ${JSON.stringify(am)}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/applying"]).ok, "precondition: a rebase-apply should be left behind").toBeTruthy();
		expect(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/applying"]).stdout.trim())), "precondition: an applying marker should be left behind").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).ok || !existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).stdout.trim())), "precondition: an am scene should have no rebasing marker").toBeTruthy();
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const index = wt.git(dir, ["ls-files", "-s"]).stdout;
		const mergeHeadBefore = wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `an am scene should stop it: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(/git am/.test(mergedReason), `the reason should describe the am scene: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git am --abort"), `it should give git am --abort: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git rebase --abort"), `it must not give a rebase --abort that is bound to fail: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("Merging is not possible"), `git's vague error must not be passed through to the user: ${mergedReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "the HEAD in an am scene must not change").toBe(head);
		expect(wt.git(dir, ["ls-files", "-s"]).stdout, "the index in an am scene must not change").toBe(index);
		expect(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "the MERGE_HEAD state must not change").toBe(mergeHeadBefore);
		// Follow the hint for real: the hint must actually clean the scene (and delete the temp patch file the test built).
		wt.git(dir, ["am", "--abort"], false);
		rmSync(join(dir, "p.patch"), { force: true });
		expect(!existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply"]).stdout.trim())), "the suggested git am --abort should be able to clear the scene").toBeTruthy();
		const after = wt.mergeWorktree(record);
		expect(after.ok, `after clearing the scene it should merge normally: ${JSON.stringify(after)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a git rebase --apply scene is still judged a rebase and is not mis-harmed by the am criterion", () => {
	const dir = freshRepo("wt-rebase-apply");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-rebase-apply" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		wt.git(dir, ["switch", "-qc", "side"], false);
		writeFileSync(join(dir, "README.md"), "side branch change\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["rebase", "--apply", "side"]);
		expect(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).stdout.trim())), "precondition: a rebase-apply/rebasing marker should be left behind").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a rebase --apply scene should stop it: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished rebase"), `it should be judged a rebase: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git rebase --abort"), `it should give git rebase --abort: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git am --abort"), `it must not be misreported as am: ${mergedReason}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a revert scene gets git revert --abort instead of falling back to a vague unmerged", () => {
	const dir = freshRepo("wt-revert");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-revert" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		// After three commits, revert the middle one: the reverse patch does not apply, leaving REVERT_HEAD + unmerged.
		writeFileSync(join(dir, "f.txt"), "c1\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "c1"], false);
		writeFileSync(join(dir, "f.txt"), "c2\n");
		wt.git(dir, ["commit", "-qam", "c2"], false);
		writeFileSync(join(dir, "f.txt"), "c3\n");
		wt.git(dir, ["commit", "-qam", "c3"], false);
		wt.git(dir, ["revert", "--no-edit", "HEAD~1"]);
		expect(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "REVERT_HEAD"]).stdout.trim())), "precondition: a REVERT_HEAD should be left behind").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a revert scene should stop it: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished revert"), `it should be judged a revert: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git revert --abort"), `it should give git revert --abort: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git merge --abort"), `it must not suggest merge --abort: ${mergedReason}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: after a batch cherry-pick --no-commit clears the conflicts it is still stopped via the sequencer", () => {
	const dir = freshRepo("wt-sequencer-pick");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-seq-pick" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		// Two commits branched from main change the same line: a batch --no-commit conflicts on the second and does not write CHERRY_PICK_HEAD.
		for (const [branch, text] of [["pick-a", "pick-a\n"], ["pick-b", "pick-b\n"]] as const) {
			wt.git(dir, ["switch", "-qc", branch], false);
			writeFileSync(join(dir, "README.md"), text);
			wt.git(dir, ["commit", "-qam", branch], false);
			wt.git(dir, ["switch", "-q", "main"], false);
		}
		wt.git(dir, ["cherry-pick", "--no-commit", "pick-a", "pick-b"]);
		const todoPath = join(dir, wt.git(dir, ["rev-parse", "--git-path", "sequencer/todo"]).stdout.trim());
		expect(wt.git(dir, ["status", "--porcelain"]).stdout.includes("UU README.md"), "precondition: it should be stuck in a cherry-pick conflict").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "precondition: a --no-commit conflict has no CHERRY_PICK_HEAD").toBeTruthy();
		expect(existsSync(todoPath), "precondition: sequencer/todo should be left behind").toBeTruthy();
		expect(wt.pendingGitState(dir)?.kind, "even at the conflict stage it should be judged a cherry-pick via the sequencer").toBe("cherry-pick");

		// After restoring the conflicting file the worktree is clean, but the cherry-pick is still in progress.
		wt.git(dir, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(dir, ["add", "README.md"], false);
		expect(wt.dirtyProjectFiles(dir).files.length, "precondition: after resolving the conflict the project files should be clean").toBe(0);
		expect(!wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "precondition: the clean stage still has no CHERRY_PICK_HEAD").toBeTruthy();
		expect(existsSync(todoPath), "precondition: sequencer/todo is still there").toBeTruthy();
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a cherry-pick scene with only the sequencer left must be stopped too: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished cherry-pick"), `it should be judged a cherry-pick: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git cherry-pick --abort"), `it should give cherry-pick --abort: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git merge --abort"), `it must not degrade into merge --abort: ${mergedReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head && wt.dirtyProjectFiles(dir).files.length === 0, "when stopped the main directory should not be modified").toBeTruthy();
		wt.git(dir, ["cherry-pick", "--abort"], false);
		expect(!existsSync(todoPath), "the suggested git cherry-pick --abort should be able to clear the sequencer").toBeTruthy();
		const after = wt.mergeWorktree(record);
		expect(after.ok, `after clearing the scene it should merge normally: ${JSON.stringify(after)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a batch revert with only the sequencer left is still judged a revert and gets revert --abort", () => {
	const dir = freshRepo("wt-sequencer-revert");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-seq-revert" });
		writeFileSync(join(record.path, "delivered.txt"), "delivery from the isolation\n");
		// Commit c1/c2 then return to base for a batch revert: the second conflicts and --no-commit leaves a sequencer.
		wt.git(dir, ["switch", "-qc", "rev-c1"], false);
		writeFileSync(join(dir, "README.md"), "rev-c1\n");
		wt.git(dir, ["commit", "-qam", "rev-c1"], false);
		wt.git(dir, ["switch", "-qc", "rev-c2"], false);
		writeFileSync(join(dir, "README.md"), "rev-c2\n");
		wt.git(dir, ["commit", "-qam", "rev-c2"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		wt.git(dir, ["revert", "--no-commit", "rev-c1", "rev-c2"]);
		expect(wt.git(dir, ["status", "--porcelain"]).stdout.includes("UU README.md"), "precondition: it should be stuck in a revert conflict").toBeTruthy();
		wt.git(dir, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(dir, ["add", "README.md"], false);
		// Simulate the sequencer stage that is independent of single-commit markers: clear REVERT_HEAD and look only at the queue.
		wt.git(dir, ["update-ref", "-d", "REVERT_HEAD"], false);
		const todoPath = join(dir, wt.git(dir, ["rev-parse", "--git-path", "sequencer/todo"]).stdout.trim());
		expect(wt.dirtyProjectFiles(dir).files.length, "precondition: after resolving the conflict the project files should be clean").toBe(0);
		expect(!wt.git(dir, ["rev-parse", "--verify", "REVERT_HEAD"]).ok, "precondition: the single marker is gone already").toBeTruthy();
		expect(existsSync(todoPath), "precondition: sequencer/todo is still there").toBeTruthy();
		expect(wt.pendingGitState(dir)?.kind, "with only the sequencer left it should still be judged a revert").toBe("revert");
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a revert scene with only the sequencer left must be stopped too: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("has an unfinished revert"), `it should be judged a revert: ${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git revert --abort"), `it should give git revert --abort: ${mergedReason}`).toBeTruthy();
		wt.git(dir, ["revert", "--abort"], false);
		expect(!existsSync(todoPath), "the suggested git revert --abort should be able to clear the sequencer").toBeTruthy();
		const after = wt.mergeWorktree(record);
		expect(after.ok, `after clearing the scene it should merge normally: ${JSON.stringify(after)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a sequencer inside a linked worktree is recognised too", () => {
	const dir = freshRepo("wt-sequencer-linked");
	let linked;
	try {
		linked = wt.createWorktree({ root: dir, taskId: "t-seq-linked" });
		for (const [branch, text] of [["link-pick-a", "link-a\n"], ["link-pick-b", "link-b\n"]] as const) {
			wt.git(linked.path, ["switch", "-qc", branch], false);
			writeFileSync(join(linked.path, "README.md"), text);
			wt.git(linked.path, ["commit", "-qam", branch], false);
			wt.git(linked.path, ["switch", "-q", linked.branch], false);
		}
		wt.git(linked.path, ["cherry-pick", "--no-commit", "link-pick-a", "link-pick-b"]);
		wt.git(linked.path, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(linked.path, ["add", "README.md"], false);
		expect(wt.git(linked.path, ["status", "--porcelain"]).stdout.trim(), "precondition: the linked worktree's working area should be clean").toBe("");
		expect(wt.pendingGitState(linked.path)?.kind, "the sequencer/todo should be found through the worktree-private gitdir").toBe("cherry-pick");
		wt.git(linked.path, ["cherry-pick", "--abort"], false);
		expect(wt.pendingGitState(linked.path), "after the abort the sequencer scene should be gone").toBe(undefined);
	} finally {
		if (linked) wt.removeWorktree(linked, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: on this conflict honestly state that the isolation directory already committed the steward commit", () => {
	const dir = freshRepo("wt-iso-commit");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-iso" });
		// Leave uncommitted changes in the isolated dir: mergeWorktree adds + commits them onto the isolated branch first.
		writeFileSync(join(record.path, "README.md"), "isolation-side change\n");
		const before = wt.git(record.path, ["rev-parse", "HEAD"]).stdout;
		expect(wt.isDirty(record.path), "precondition: the isolation directory should have uncommitted changes").toBeTruthy();
		writeFileSync(join(dir, "README.md"), "main-side change\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "main"], false);
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `a conflict should report a failure: ${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("the changes were committed in the isolation directory as steward: t-iso (not merged)"), `the wording must honestly say it was committed: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("nothing was changed in the isolation directory"), `it must not say 'the isolation directory was not touched' any more: ${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("no new commit was created"), `this time a new commit was really created: ${mergedReason}`).toBeTruthy();
		const after = wt.git(record.path, ["rev-parse", "HEAD"]).stdout;
		expect(after, "the isolation branch should gain one commit").not.toBe(before);
		expect(wt.git(record.path, ["rev-list", "--count", `${before}..HEAD`]).stdout, "the isolation branch should gain exactly one commit").toBe("1");
		const subject = wt.git(record.path, ["log", "-1", "--format=%s"]).stdout;
		expect(subject, `the commit subject should be steward: t-iso: ${subject}`).toBe("steward: t-iso");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: refuse to merge into the wrong branch; retrying the tree build keeps the original checkout", async () => {
	const dir = freshRepo("wt-wrong-branch");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-branch" });
		writeFileSync(join(record.path, "README.md"), "stay in the isolation directory\n");
		wt.git(dir, ["switch", "-c", "other"], false);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, "it must first return to the registered baseline branch").toBeTruthy();
		const mergedReason = refusedReason(merged, "the merge should be refused");
		expect(mergedReason.includes("main"), `the refusal reason must name the baseline branch: ${mergedReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "on another branch the HEAD should stay as it was").toBe(head);
		expect(wt.isDirty(record.path), "on refusal it must not auto-commit inside the task directory either").toBeTruthy();
		let refused = false;
		try { wt.createWorktree({ root: dir, taskId: "t-branch" }); } catch { refused = true; }
		expect(refused && readFileSync(join(record.path, "README.md"), "utf8") === "stay in the isolation directory\n", "a retry must not delete a checkout with the same name").toBeTruthy();

		// When add fails (hook exits non-zero / disk full) the dir, registration and branch may all be in place already: everything must roll back,
		// otherwise retries for the same taskId are blocked forever (R-12).
		const rollbackDir = freshRepo("wt-add-rollback");
		try {
			const failId = "t-add-fail";
			const failPath = wt.worktreePath(rollbackDir, failId);
			const failBranch = wt.worktreeBranch(failId);
			const hook = join(rollbackDir, ".git", "hooks", "post-checkout");
			writeFileSync(hook, "#!/bin/sh\nexit 1\n");
			chmodSync(hook, 0o755);
			let addError;
			try {
				wt.createWorktree({ root: rollbackDir, taskId: failId });
			} catch (caught) {
				addError = caught;
			}
			expect(addError, "a hook failure should be reported back to the caller").not.toBe(undefined);
			expect(!existsSync(failPath), `after a failure no worktree directory may be left behind: ${failPath}`).toBeTruthy();
			expect(!wt.git(rollbackDir, ["show-ref", "--verify", "--quiet", `refs/heads/${failBranch}`]).ok, `after a failure no blocking branch may be left behind: ${failBranch}`).toBeTruthy();
			rmSync(hook, { force: true });
			const retried = wt.createWorktree({ root: rollbackDir, taskId: failId });
			expect(existsSync(retried.path), "after the rollback a retry with the same taskId should succeed").toBeTruthy();
			wt.removeWorktree(retried, { force: true });

			// Only the branch is left over: the failure rollback cleans it too, without throwing branch already exists.
			const staleId = "t-stale-branch";
			const staleBranch = wt.worktreeBranch(staleId);
			wt.git(rollbackDir, ["branch", staleBranch, "HEAD"], false);
			let firstStale;
			try {
				wt.createWorktree({ root: rollbackDir, taskId: staleId });
			} catch (caught) {
				firstStale = caught;
			}
			expect(firstStale, "a blocking stale branch should raise an error").not.toBe(undefined);
			expect(!wt.git(rollbackDir, ["show-ref", "--verify", "--quiet", `refs/heads/${staleBranch}`]).ok, "a stale branch with no output should be deleted on the failure rollback").toBeTruthy();
			const staleRec = wt.createWorktree({ root: rollbackDir, taskId: staleId });
			expect(existsSync(staleRec.path), "after clearing the stale branch a retry should succeed").toBeTruthy();
			wt.removeWorktree(staleRec, { force: true });

			// git subprocesses during worktree creation must not hold the state lock, otherwise when another front-end session settles a task,
			// acquireProjectLock(timeout:0) throws ProjectBusyError at once and the user only sees "please retry later" (R-22).
			const lockfreeDir = freshRepo("wt-lockfree");
			const probeOut = `${lockfreeDir}-lockfree-probe`;
			const lockHook = join(lockfreeDir, ".git", "hooks", "post-checkout");
			try {
				// post-checkout lands exactly mid-creation: let another process grab the state lock in that window and write the result into probeOut.
				writeFileSync(
					lockHook,
					[
						"#!/bin/sh",
						stripTypesProbeCommand("lockfree.probe.ts", [
							join(stewardPaths(lockfreeDir).locks, "state.sqlite"),
							probeOut,
						]),
						"exit 0",
						"",
					].join("\n"),
				);
				chmodSync(lockHook, 0o755);
				const lockfreeRec = wt.createWorktree({ root: lockfreeDir, taskId: "t-lockfree" });
				expect(existsSync(lockfreeRec.path), "the tree build itself should succeed").toBeTruthy();
				const probe = existsSync(probeOut) ? readFileSync(probeOut, "utf8") : "missing";
				expect(probe, `the tree build must not hold the state lock, another process got ${probe}`).toBe("free");
				expect(wt.loadWorktrees(lockfreeDir).length, "the registration should still be written to disk").toBe(1);
				wt.removeWorktree(lockfreeRec, { force: true });
			} finally {
				rmSync(lockfreeDir, { recursive: true, force: true });
				rmSync(probeOut, { force: true });
			}

			// Concurrent creation for the same taskId: exactly one may succeed and the other must be stopped by "a worktree is already awaiting review" (creating outside the lock must not weaken the exclusion either).
			const raceDir = freshRepo("wt-race");
			try {
				/** The stdout receipt of the create probe (per the `create-worktree.probe.ts` contract). */
				type RaceOut = { ok: true; path: string } | { ok: false; message: string };
				const run = (): Promise<RaceOut> => probeJson<RaceOut>(spawnCreateWorktreeProbe(raceDir, "t-race"));
				const results = await Promise.all([run(), run()]);
				const winners = results.filter((r): r is { ok: true; path: string } => r.ok);
				const loser = results.find((r): r is { ok: false; message: string } => !r.ok);
				expect(winners.length, `concurrent tree builds for the same taskId may only have one winner: ${JSON.stringify(results)}`).toBe(1);
				if (!loser) throw new Error(`concurrent tree builds must have one side lose: ${JSON.stringify(results)}`);
				expect(loser.message.includes("already awaiting review"), `the loser must report an existing worktree awaiting review: ${loser.message}`).toBeTruthy();
				const winner = winners[0];
				if (!winner) throw new Error(`concurrent tree builds must have one side win: ${JSON.stringify(results)}`);
				expect(existsSync(winner.path), "the loser must not delete the checkout the winner just built").toBeTruthy();
				const raceRecord = wt.loadWorktrees(raceDir)[0];
				if (!raceRecord) throw new Error("the winner's registration should be written to disk");
				wt.removeWorktree(raceRecord, { force: true });
			} finally {
				rmSync(raceDir, { recursive: true, force: true });
			}

			// Lifecycle of the placeholder file: while the holder lives it blocks and names the .claim path; a dead pid left by a killed holder must not hold the taskId forever.
			const claimDir = freshRepo("wt-claim");
			try {
				const claimPath = `${wt.worktreePath(claimDir, "t-claim")}.claim`;
				mkdirSync(dirname(claimPath), { recursive: true });
				const blockedBy = (taskId: string): string => {
					try {
						wt.createWorktree({ root: claimDir, taskId });
						return "";
					} catch (error) {
						return (error as Error).message;
					}
				};
				// Empty content = the holder just open(wx) and has not written a pid yet: during the grace window treat it as a live placeholder -- neither grab nor delete it.
				writeFileSync(claimPath, "");
				const emptyBlocked = blockedBy("t-claim");
				expect(emptyBlocked.includes("already awaiting review") && emptyBlocked.includes(".claim"), `an empty live placeholder must still block: ${emptyBlocked || "(no error reported)"}`).toBeTruthy();
				expect(existsSync(claimPath), "the loser must not delete someone else's placeholder file").toBeTruthy();
				writeFileSync(claimPath, String(process.pid));
				const blocked = blockedBy("t-claim");
				expect(blocked.includes("already awaiting review") && blocked.includes(".claim"), `a live holder must block and the error must point out the placeholder file: ${blocked || "(no error reported)"}`).toBeTruthy();
				const dying = spawn(process.execPath, ["-e", ""]);
				const deadPid = dying.pid;
				await new Promise((resolve) => dying.on("close", resolve));
				writeFileSync(claimPath, String(deadPid));
				const rebuilt = wt.createWorktree({ root: claimDir, taskId: "t-claim" });
				expect(existsSync(rebuilt.path), "a stale placeholder (dead pid) must not hold the taskId for ever; the tree should be buildable again").toBeTruthy();
				// The placeholder is a creation-time temp file, so the disk-sweep fallback must not collect it as an orphan dir and turn it into a ghost record.
				writeFileSync(claimPath, String(process.pid));
				const listed = wt.loadWorktrees(claimDir);
				expect(!listed.some((record) => record.taskId === "t-claim.claim" || record.path.endsWith(".claim")), `directory scanning must not pick up .claim: ${listed.map((record) => record.taskId).join(",")}`).toBeTruthy();
				rmSync(claimPath, { force: true });
				wt.removeWorktree(rebuilt, { force: true });
			} finally {
				rmSync(claimDir, { recursive: true, force: true });
			}
		} finally {
			rmSync(rollbackDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
