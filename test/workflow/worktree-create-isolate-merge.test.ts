import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import {
	baseCommitOf,
	freshRepo,
	snapshotOf,
	trackTempDir,
} from "./_worktree-fixture.ts";
import { execFileSync, } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findOutOfScopePaths } from "../../src/workflow/brief.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";

it("worktree: a non-git repo / a single writer falls back to the main directory, only parallel writes get isolation", () => {
	const plain = freshRepo("wt-plain", false);
	expect(!wt.needsIsolation({ root: plain }).isolation, "a non-git repo must not be isolated").toBeTruthy();
	expect(/not a git repository/.test(wt.needsIsolation({ root: plain }).reason), "it should explain why there is no isolation").toBeTruthy();
	const dir = freshRepo("wt-solo");
	expect(wt.needsIsolation({ root: dir }).repo, "a git repo should be recognised by its toplevel").toBe(dir);
	expect(!wt.needsIsolation({ root: dir, hasWriter: false }).isolation, "with only one write task there is no isolation").toBeTruthy();
	expect(wt.needsIsolation({ root: dir, hasWriter: true }).isolation, "parallel writes should be isolated").toBeTruthy();
	expect(!wt.shouldIsolateTask({ role: "reviewer", onlyWriteTask: true, hasWriter: true }), "a reviewer never gets a worktree").toBeTruthy();
	expect(!wt.shouldIsolateTask({ role: "worker", onlyWriteTask: true, hasWriter: false }), "a single-writer task gets no worktree").toBeTruthy();
	rmSync(plain, { recursive: true, force: true });
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: the git repo root path preserves trailing spaces, newlines and carriage returns", (ctx) => {
	if (process.platform === "win32") ctx.skip("on win32 a directory name cannot contain trailing spaces/newlines/carriage returns, so that repo root cannot be created");
	const parent = freshRepo("wt-root-paths", false);
	for (const name of ["workspace ", "line\nbreak", "carriage\r"]) {
		const dir = join(parent, name);
		mkdirSync(dir);
		wt.git(dir, ["init", "-q", "-b", "main"], false);
		wt.git(dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "base"], false);
		const verdict = wt.needsIsolation({ root: dir, hasWriter: true });
		expect(verdict.isolation && verdict.repo === dir, `parallel writes should recognise the real root path ${JSON.stringify(dir)}: ${JSON.stringify(verdict)}`).toBeTruthy();
	}
});

it("worktree: on uncommitted main-directory changes isolation is refused without stash or overwrite", () => {
	const dir = freshRepo("wt-dirty");
	writeFileSync(join(dir, "README.md"), "half edited\n");
	expect(wt.isDirty(dir), "uncommitted changes should be visible").toBeTruthy();
	let threw = "";
	try {
		wt.createWorktree({ root: dir, taskId: "t-dirty-1" });
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/uncommitted changes/.test(threw), `it should refuse and explain why: ${threw}`).toBeTruthy();
	// The site was never touched: the change is still there and was not stashed.
	expect(readFileSync(join(dir, "README.md"), "utf8"), "the main-directory file must not be touched").toBe("half edited\n");
	expect(!existsSync(wt.worktreePath(dir, "t-dirty-1")), "a failure must not leave a half-built directory behind").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: a parallel write builds an independent checkout and cleans up completely after merging back into the branch", () => {
	const dir = freshRepo("wt-merge");
	const record = wt.createWorktree({ root: dir, taskId: "t-par-1" });
	expect(existsSync(record.path), "the worktree directory should exist").toBeTruthy();
	expect(record.base === "main" && record.branch === "ordon/t-par-1", `branch and baseline: ${JSON.stringify(record)}`).toBeTruthy();
	// The member edits files inside the isolated dir (without committing, like a real model).
	writeFileSync(join(record.path, "README.md"), "edited in isolation\n");
	expect(wt.hasChanges(record), "changes inside the isolation should be visible").toBeTruthy();
	// The main dir cannot see it yet (that is the proof that parallel work does not trample).
	expect(readFileSync(join(dir, "README.md"), "utf8"), "before the merge the main directory must not change").toBe("hello\n");
	const localFiles: [string, ...string[]] = [".pi/ordon/approval.json", ".pi/ordon-locks/task.sqlite", ".ordon/board.md"];
	for (const file of localFiles) {
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "local state fixture\n");
	}
	wt.git(record.path, ["add", "--", localFiles[0]], false);
	writeFileSync(join(record.path, ".pi/project-rules.md"), "project configuration\n");
	const inspected = wt.mergeStat(record.path, record.base);
	expect(/README.md/.test(inspected.summary) || /README/.test(inspected.diff), "the review should show what changed").toBeTruthy();
	expect(!`${inspected.summary}\n${inspected.diff}`.includes("local state fixture") && localFiles.every((file) => !inspected.summary.includes(file)), "the preview should exclude staged and untracked Ordon state").toBeTruthy();
	const merged = wt.mergeWorktree(record);
	expect(merged.ok, `the merge should succeed: ${JSON.stringify(merged)}`).toBeTruthy();
	expect(readFileSync(join(dir, "README.md"), "utf8"), "after the merge the main directory should hold the member's changes").toBe("edited in isolation\n");
	expect(existsSync(join(dir, ".pi/project-rules.md")), "other project .pi files should still merge").toBeTruthy();
	const tracked = wt.git(dir, ["ls-files"]).stdout;
	expect(localFiles.every((file) => !tracked.includes(file)), "local Ordon state must not reach the main branch").toBeTruthy();
	const cleaned = wt.removeWorktree(record);
	expect(cleaned.ok, `the clean-up should succeed: ${JSON.stringify(cleaned)}`).toBeTruthy();
	expect(!existsSync(record.path), "the worktree directory should be deleted").toBeTruthy();
	expect(!wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "the temporary branch should be deleted").toBeTruthy();
	expect(wt.git(dir, ["worktree", "list"]).stdout.split("\n").length, "git worktree list must not keep a ghost").toBe(1);
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: zero commits and unknown status must yield a neutral receipt and never present the old HEAD as a new commit", async () => {
	const dir = freshRepo("wt-no-new-commit");
	let runtime;
	try {
		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const mainCount = wt.git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim();

		// 1) Root squash: the isolated branch has no changes -> merge --squash succeeds but creates no commit and HEAD does not move.
		const squashRecord = wt.createWorktree({ root: dir, taskId: "t-zero-squash" });
		const squashed = wt.mergeWorktree(squashRecord);
		expect(squashed.ok, `an empty-branch squash should succeed: ${JSON.stringify(squashed)}`).toBeTruthy();
		expect(squashed.newCommit, `a squash with no staged diff must report newCommit:false: ${JSON.stringify(squashed)}`).toBe(false);
		expect(squashed.commit, `the receipt HEAD should be the unchanged main-branch HEAD: ${JSON.stringify(squashed)}`).toBe(mainHead);
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "a zero-commit merge must not move HEAD").toBe(mainHead);
		expect(wt.git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim(), "a zero-commit merge must not add a commit").toBe(mainCount);
		const cleanedOnce = wt.removeWorktree(squashRecord);
		expect(cleanedOnce.ok, `the clean-up should succeed: ${JSON.stringify(cleanedOnce)}`).toBeTruthy();

		// 2) Net-zero tree: the branch really has extra commits but the tree matches the baseline exactly -> squash stages no diff and still creates no commit.
		const netZeroRecord = wt.createWorktree({ root: dir, taskId: "t-zero-net" });
		writeFileSync(join(netZeroRecord.path, "tmp.txt"), "temp\n");
		wt.git(netZeroRecord.path, ["add", "tmp.txt"], false);
		wt.git(netZeroRecord.path, ["commit", "-m", "add temp"], false);
		rmSync(join(netZeroRecord.path, "tmp.txt"));
		wt.git(netZeroRecord.path, ["add", "-A"], false);
		wt.git(netZeroRecord.path, ["commit", "-m", "remove temp"], false);
		expect(wt.git(netZeroRecord.path, ["diff", "--quiet", baseCommitOf(netZeroRecord, "netZeroRecord baseline"), "HEAD"]).ok, "precondition: the net-zero tree matches the baseline exactly").toBeTruthy();
		const netZero = wt.mergeWorktree(netZeroRecord);
		expect(netZero.ok, `the net-zero tree squash should succeed: ${JSON.stringify(netZero)}`).toBeTruthy();
		expect(netZero.newCommit, `a net-zero tree must not be guessed as a new commit: ${JSON.stringify(netZero)}`).toBe(false);
		expect(netZero.commit, `the net-zero tree receipt HEAD should be unchanged: ${JSON.stringify(netZero)}`).toBe(mainHead);
		expect(netZero.unmergedCommits, `after the net-zero merge the branch should still leave 2 unmerged commits: ${JSON.stringify(netZero)}`).toBe(2);
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "a net-zero merge must not move HEAD").toBe(mainHead);
		const cleanedNetZero = wt.removeWorktree(netZeroRecord);
		expect(cleanedNetZero.ok, `the clean-up should succeed: ${JSON.stringify(cleanedNetZero)}`).toBeTruthy();

		// 3) no-ff: the branch is already an ancestor of the target -> merge --no-ff only says Already up to date and creates no commit either.
		const noFfRecord = wt.createWorktree({ root: dir, taskId: "t-zero-noff" });
		const noFf = wt.mergeWorktree(noFfRecord, { strategy: "no-ff" });
		expect(noFf.ok, `when already an ancestor no-ff should succeed: ${JSON.stringify(noFf)}`).toBeTruthy();
		expect(noFf.newCommit, `an already-ancestor no-ff must report newCommit:false: ${JSON.stringify(noFf)}`).toBe(false);
		expect(noFf.commit, `the receipt HEAD should remain the main-branch HEAD: ${JSON.stringify(noFf)}`).toBe(mainHead);
		expect(noFf.unmergedCommits, `when already an ancestor the unique commit count should be 0: ${JSON.stringify(noFf)}`).toBe(0);
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "an already-ancestor no-ff must not move HEAD").toBe(mainHead);
		const cleanedNoFf = wt.removeWorktree(noFfRecord);
		expect(cleanedNoFf.ok, `the clean-up should succeed: ${JSON.stringify(cleanedNoFf)}`).toBeTruthy();

		// A synthetic PATH shim: make only the specified `rev-parse` fail without disturbing the real merge.
		const makeGitShim = (mode: "full" | "short") => {
			// Placed outside the repo: a dir inside it would count as an uncommitted change and refuse the merge.
			const shimDir = trackTempDir(mkdtempSync(join(tmpdir(), `ordon-git-shim-${mode}-`)));
			const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
			const guard = mode === "full" ? '[ "$2" = "HEAD" ]' : '[ "$2" = "--short" ] && [ "$3" = "HEAD" ]';
			writeFileSync(join(shimDir, "git"), `#!/bin/sh\nif [ "$1" = "rev-parse" ] && ${guard}; then echo "shim: cannot read HEAD" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`);
			chmodSync(join(shimDir, "git"), 0o755);
			const previous = process.env.PATH;
			process.env.PATH = `${shimDir}:${previous}`;
			return () => {
				process.env.PATH = previous;
				rmSync(shimDir, { recursive: true, force: true });
			};
		};

		// 4) Normal entry receipt: a zero-commit squash uses neutral wording, carries the current HEAD and the actual cleanup result, and never claims the history was merged.
		runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		wt.createWorktree({ root: dir, taskId: "t-zero-squash-receipt" });
		const receipt = runtime.mergeWorktree("t-zero-squash-receipt");
		expect(receipt.ok, `the merge should succeed: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("no new commit was created this time"), `it must state that no new commit was created: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes(mainHead), `it must keep the current HEAD: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("does not prove the branch history was merged"), `a zero commit must not imply the history was merged: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("the worktree and branch are cleaned up"), `it must report the clean-up result honestly: ${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("merged back into"), `a zero commit must not be written as 'merged back into (SHA)': ${receipt.message}`).toBeTruthy();
		expect(!existsSync(wt.worktreePath(dir, "t-zero-squash-receipt")), "if the receipt says it was cleaned up it must really be gone").toBeTruthy();

		// 5) An already-ancestor no-ff follows the same neutral receipt semantics.
		wt.createWorktree({ root: dir, taskId: "t-zero-noff-receipt" });
		const noFfReceipt = runtime.mergeWorktree("t-zero-noff-receipt", { strategy: "no-ff" });
		expect(noFfReceipt.ok, `the no-ff merge should succeed: ${noFfReceipt.message}`).toBeTruthy();
		expect(noFfReceipt.message.includes("no new commit was created this time") && noFfReceipt.message.includes(mainHead), `no-ff zero-commit receipt: ${noFfReceipt.message}`).toBeTruthy();

		// 6) OIDs unreadable before and after no-ff -> the state is unknown, but the real merge and cleanup still complete as usual.
		const unknownRecord = wt.createWorktree({ root: dir, taskId: "t-unknown-head" });
		writeFileSync(join(unknownRecord.path, "README.md"), "real delivery but HEAD unreadable\n");
		wt.git(unknownRecord.path, ["add", "README.md"], false);
		wt.git(unknownRecord.path, ["commit", "-m", "real delivery"], false);
		const restoreFull = makeGitShim("full");
		let unknownReceipt;
		try {
			unknownReceipt = runtime.mergeWorktree("t-unknown-head", { strategy: "no-ff" });
		} finally {
			restoreFull();
		}
		expect(unknownReceipt.ok, `an unreadable HEAD must not block the merge: ${unknownReceipt.message}`).toBeTruthy();
		expect(unknownReceipt.message.includes("cannot confirm whether a new commit was created"), `an unknown status must be stated clearly: ${unknownReceipt.message}`).toBeTruthy();
		expect(unknownReceipt.message.includes("the worktree and branch are cleaned up"), `an unknown status must also report the clean-up result honestly: ${unknownReceipt.message}`).toBeTruthy();
		expect(!existsSync(unknownRecord.path), "an unknown status must not affect the clean-up").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "the real merge still happened as usual").not.toBe(mainHead);

		// 7) The squash display-only HEAD read fails: true/false no longer depends on it and the merge is not blocked.
		wt.createWorktree({ root: dir, taskId: "t-zero-nohead" });
		const restoreShort = makeGitShim("short");
		let shortReceipt;
		try {
			shortReceipt = runtime.mergeWorktree("t-zero-nohead");
		} finally {
			restoreShort();
		}
		expect(shortReceipt.ok, `an unreadable display HEAD must not block the merge: ${shortReceipt.message}`).toBeTruthy();
		expect(shortReceipt.message.includes("no new commit was created this time") && shortReceipt.message.includes("the worktree and branch are cleaned up"), `a display failure should still finish off normally: ${shortReceipt.message}`).toBeTruthy();
		expect(!existsSync(wt.worktreePath(dir, "t-zero-nohead")), "a display failure must still complete the clean-up").toBeTruthy();

		// 8) With real new commits the original receipt semantics stay, so this fix must not hit them.
		const realRecord = wt.createWorktree({ root: dir, taskId: "t-real-commit" });
		writeFileSync(join(realRecord.path, "README.md"), "real delivery\n");
		const real = runtime.mergeWorktree("t-real-commit");
		expect(real.ok, `the real-commit merge should succeed: ${real.message}`).toBeTruthy();
		expect(real.message.includes("merged back into main ("), `a real new commit keeps the original receipt: ${real.message}`).toBeTruthy();
		expect(!real.message.includes("no new commit was created this time"), `a real commit must not still say no commit was created: ${real.message}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "a real commit should move HEAD").not.toBe(mainHead);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: the unique history of a zero-commit squash is kept by the normal merge entrypoint, while empty branches/already-ancestor/unknown OIDs are cleaned up as usual", async () => {
	const dir = freshRepo("wt-squash-history");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();

		// 1) Empty commit: squash stages a zero diff but exclusive history remains -> keep the site and explain the basis and the next step.
		const empty = wt.createWorktree({ root: dir, taskId: "t-squash-empty" });
		wt.git(empty.path, ["commit", "--allow-empty", "-m", "empty work"], false);
		const emptyReceipt = runtime.mergeWorktree("t-squash-empty");
		expect(emptyReceipt.ok, `the merge itself should succeed: ${emptyReceipt.message}`).toBeTruthy();
		expect(emptyReceipt.message.includes("no new commit was created this time") && emptyReceipt.message.includes(mainHead), `zero-commit receipt: ${emptyReceipt.message}`).toBeTruthy();
		expect(emptyReceipt.message.includes("1 commits that are not in main"), `it must explain the keep criterion: ${emptyReceipt.message}`).toBeTruthy();
		expect(emptyReceipt.message.includes('no-ff') && emptyReceipt.message.includes("force: true"), `it must give the two next steps no-ff/force: ${emptyReceipt.message}`).toBeTruthy();
		expect(!emptyReceipt.message.includes("merged back into"), `the old HEAD must not be presented as a new commit: ${emptyReceipt.message}`).toBeTruthy();
		expect(!emptyReceipt.message.includes("the worktree and branch are cleaned up") && existsSync(empty.path), `unique history must keep the scene: ${emptyReceipt.message}`).toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${empty.branch}`]).ok, "when the scene is kept the branch must be kept too").toBeTruthy();
		expect(!runtime.discardWorktree("t-squash-empty").ok && existsSync(empty.path), "a non-forced drop must not delete kept unique history").toBeTruthy();

		// 1b) Exclusive history + ignored deliverables: the keep-the-site receipt must name the deliverables and say a force drop deletes them too.
		const both = wt.createWorktree({ root: dir, taskId: "t-squash-empty-delivery" });
		wt.git(both.path, ["commit", "--allow-empty", "-m", "empty work"], false);
		mkdirSync(join(both.path, "dist"), { recursive: true });
		writeFileSync(join(both.path, "dist/report.txt"), "delivery report\n");
		const bothReceipt = runtime.mergeWorktree("t-squash-empty-delivery");
		expect(bothReceipt.ok, `the merge itself should succeed: ${bothReceipt.message}`).toBeTruthy();
		expect(bothReceipt.message.includes("1 commits that are not in main"), `it must still explain the keep criterion: ${bothReceipt.message}`).toBeTruthy();
		expect(bothReceipt.message.includes("dist/report.txt"), `a receipt keeping unique history must name the ignored deliverables: ${bothReceipt.message}`).toBeTruthy();
		expect(bothReceipt.message.includes('force: true') && bothReceipt.message.includes("deletes them too"), `it must warn that a force drop also deletes deliverables not committed: ${bothReceipt.message}`).toBeTruthy();
		expect(existsSync(both.path) && !existsSync(join(dir, "dist/report.txt")), "both the unique history and the deliverable scene must be kept").toBeTruthy();

		// 2) Net-zero tree through the normal entry: keep the site; switching to no-ff then really lands the history in the baseline and cleans up normally.
		const net = wt.createWorktree({ root: dir, taskId: "t-squash-net" });
		writeFileSync(join(net.path, "tmp.txt"), "temp\n");
		wt.git(net.path, ["add", "tmp.txt"], false);
		wt.git(net.path, ["commit", "-m", "add temp"], false);
		rmSync(join(net.path, "tmp.txt"));
		wt.git(net.path, ["add", "-A"], false);
		wt.git(net.path, ["commit", "-m", "remove temp"], false);
		expect(wt.git(net.path, ["diff", "--quiet", baseCommitOf(net, "net baseline"), "HEAD"]).ok, "precondition: the net-zero tree matches the baseline exactly").toBeTruthy();
		const netReceipt = runtime.mergeWorktree("t-squash-net");
		expect(netReceipt.ok && netReceipt.message.includes("the branch still has 2 commits that are not in main"), `a net-zero tree must name the 2 unique commits: ${netReceipt.message}`).toBeTruthy();
		expect(existsSync(net.path), "the unique history of a net-zero tree must not be deleted silently").toBeTruthy();
		const netNoFf = runtime.mergeWorktree("t-squash-net", { strategy: "no-ff" });
		expect(netNoFf.ok && netNoFf.message.includes("merged back into main ("), `no-ff should really bring the history in: ${netNoFf.message}`).toBeTruthy();
		expect(!existsSync(net.path) && netNoFf.message.includes("the worktree and branch are cleaned up"), "after no-ff merges in, it is cleaned up as usual").toBeTruthy();
		const history = wt.git(dir, ["log", "--format=%s", `${mainHead}..HEAD`]).stdout;
		expect(history.includes("add temp") && history.includes("remove temp"), `after no-ff the net-zero history must be in the baseline: ${history}`).toBeTruthy();

		// 3) Empty branch: no exclusive commits at all -> clean up as usual, the new protection must not keep everything.
		const clean = wt.createWorktree({ root: dir, taskId: "t-squash-empty-branch" });
		const cleanReceipt = runtime.mergeWorktree("t-squash-empty-branch");
		expect(cleanReceipt.ok && cleanReceipt.message.includes("the worktree and branch are cleaned up"), `an empty branch should be cleaned up as usual: ${cleanReceipt.message}`).toBeTruthy();
		expect(!existsSync(clean.path), "the empty-branch clean-up should really happen").toBeTruthy();

		// 4) A real squash with new commits -> report "merged back" per the original convention and clean up.
		const real = wt.createWorktree({ root: dir, taskId: "t-squash-real" });
		writeFileSync(join(real.path, "README.md"), "real squash delivery\n");
		const realReceipt = runtime.mergeWorktree("t-squash-real");
		expect(realReceipt.ok && realReceipt.message.includes("merged back into main ("), `a real squash keeps the original receipt: ${realReceipt.message}`).toBeTruthy();
		expect(!existsSync(real.path), "after a real squash it is cleaned up as usual").toBeTruthy();

		// 5) Already squash-integrated earlier with ignored deliverables left: after retrieving them a retry must not pretend the history was merged; give the no-ff/force wrap-up.
		const prior = wt.createWorktree({ root: dir, taskId: "t-squash-prior" });
		writeFileSync(join(prior.path, "README.md"), "first squash\n");
		wt.git(prior.path, ["add", "README.md"], false);
		wt.git(prior.path, ["commit", "-m", "prior squash work"], false);
		mkdirSync(join(prior.path, "dist"), { recursive: true });
		writeFileSync(join(prior.path, "dist/report.txt"), "delivery report\n");
		const priorReceipt = runtime.mergeWorktree("t-squash-prior");
		expect(priorReceipt.ok && priorReceipt.message.includes("merged back into main ("), `a real squash should still succeed: ${priorReceipt.message}`).toBeTruthy();
		expect(priorReceipt.message.includes("Move the files you need out, then retry merge") && priorReceipt.message.includes('no-ff') && priorReceipt.message.includes("force: true"), `the kept-deliverable receipt must state the clean-up precisely: ${priorReceipt.message}`).toBeTruthy();
		expect(existsSync(prior.path) && !existsSync(join(dir, "dist/report.txt")), "the deliverable scene should be kept").toBeTruthy();
		rmSync(join(prior.path, "dist"), { recursive: true, force: true });
		const priorRetry = runtime.mergeWorktree("t-squash-prior");
		expect(priorRetry.ok, `the retried merge should succeed: ${priorRetry.message}`).toBeTruthy();
		expect(priorRetry.message.includes("no new commit was created this time") && priorRetry.message.includes("does not prove the branch history was merged"), `a retry must not pretend the history was merged: ${priorRetry.message}`).toBeTruthy();
		expect(priorRetry.message.includes('no-ff') && priorRetry.message.includes("force: true"), `a retry must give an actionable clean-up: ${priorRetry.message}`).toBeTruthy();
		expect(existsSync(prior.path), "the unique history of a prior squash must still be kept, awaiting an explicit no-ff or force").toBeTruthy();
		const priorNoFf = runtime.mergeWorktree("t-squash-prior", { strategy: "no-ff" });
		expect(priorNoFf.ok && !existsSync(prior.path) && priorNoFf.message.includes("the worktree and branch are cleaned up"), `the no-ff clean-up should succeed: ${priorNoFf.message}`).toBeTruthy();
		const priorHistory = wt.git(dir, ["log", "--format=%s", "HEAD"]).stdout;
		expect(priorHistory.includes("prior squash work"), "after no-ff that branch's history must really be in the baseline").toBeTruthy();

		// 6) The main branch pre-staged `.pi/ordon/*` (dirtyProjectFiles treats them as not dirty):
		// the squash commit must only take project paths and never swallow state files the user had not meant to commit.
		const stagedState = wt.createWorktree({ root: dir, taskId: "t-squash-staged-state" });
		writeFileSync(join(stagedState.path, "NOTES.md"), "squash with a pre-staged state file\n");
		// Stage after the worktree is built: a manual createWorktree refuses a dirty main dir (state files included),
		// but the pre-merge dirtyProjectFiles excludes `.pi/ordon/*` -- that is the entry point of the defect.
		mkdirSync(join(dir, ".pi/ordon"), { recursive: true });
		writeFileSync(join(dir, ".pi/ordon/board.md"), "staged-only\n");
		wt.git(dir, ["add", ".pi/ordon/board.md"], false);
		const stagedReceipt = runtime.mergeWorktree("t-squash-staged-state");
		expect(stagedReceipt.ok, `the merge itself should succeed: ${stagedReceipt.message}`).toBeTruthy();
		expect(stagedReceipt.message.includes("merged back into main ("), `a real squash should report a new commit: ${stagedReceipt.message}`).toBeTruthy();
		const commitFiles = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout;
		expect(commitFiles.includes("NOTES.md"), `the squash must include the project change: ${commitFiles}`).toBeTruthy();
		expect(!commitFiles.includes(".pi/ordon/board.md"), `the squash commit must not include pre-staged state files: ${commitFiles}`).toBeTruthy();
		expect(wt.git(dir, ["diff", "--cached", "--name-only"]).stdout.includes(".pi/ordon/board.md"), "the state file should remain the user's own staged change and not be stolen by the squash commit").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: refuse to merge automatically when the branch history contains Ordon state", () => {
	const dir = freshRepo("wt-state-history");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-state-history" });
		const file = ".pi/ordon/approval.json";
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "committed local state fixture\n");
		wt.git(record.path, ["add", "--", file], false);
		wt.git(record.path, ["commit", "-m", "local state fixture"], false);
		wt.git(record.path, ["rm", "--", file], false);
		wt.git(record.path, ["commit", "-m", "remove local state fixture"], false);
		writeFileSync(join(record.path, "README.md"), "keep for review\n");
		const result = wt.mergeWorktree(record);
		expect(!result.ok && result.reason?.includes("touch Ordon state"), "even if the state file was deleted later, the merge must not bring in history containing state").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "after the refusal the main branch stays as it was").toBe(baseCommitOf(record, "record baseline"));
		expect(readFileSync(join(record.path, "README.md"), "utf8"), "keep the working tree for handling").toBe("keep for review\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: nested Ordon state under a subdirectory cwd stays out of the change list and the merge commit", () => {
	const dir = freshRepo("wt-nested-state");
	// Nested state files already tracked in the baseline: the easiest class to leak (the pathspec only excluded the repo top level).
	const trackedNested = ["pkg/a/.pi/ordon/team.json", "pkg/a/.ordon/board.md"];
	for (const file of trackedNested) {
		mkdirSync(join(dir, file, ".."), { recursive: true });
		writeFileSync(join(dir, file), "baseline tracked state\n");
	}
	wt.git(dir, ["add", "--", ...trackedNested], false);
	wt.git(dir, ["commit", "-q", "-m", "baseline nested state"], false);
	let record;
	const listedSorted = (files: Iterable<string>) => [...files].sort((a, b) => a.localeCompare(b)).join(",");
	try {
		record = wt.createWorktree({ root: dir, taskId: "t-nested-state" });
		// Tracked nested state: change its content inside the isolated dir.
		for (const file of trackedNested) writeFileSync(join(record.path, file), "changed nested state\n");
		// Untracked nested state: create it under the sub-dir cwd.
		const untrackedNested = ["pkg/.pi/ordon/team.json", "pkg/a/.pi/ordon/new.json", "pkg/.pi/ordon-locks/task.sqlite"];
		for (const file of untrackedNested) {
			mkdirSync(join(record.path, file, ".."), { recursive: true });
			writeFileSync(join(record.path, file), "local state fixture\n");
		}
		// The user's real changes in the same dir must not be hit by mistake.
		const userFiles = ["pkg/a/src/a.txt", "pkg/.pi/project-rules.md"];
		for (const file of userFiles) {
			mkdirSync(join(record.path, file, ".."), { recursive: true });
			writeFileSync(join(record.path, file), "user change\n");
		}
		const nested = [...trackedNested, ...untrackedNested];
		// (a)(b)(c): all three states in one look (tracked modification, untracked addition, user's real change).
		// This time only the Ordon state dirs are excluded (.pi/ordon, .pi/ordon-locks, .ordon),
		// while other files under `.pi/` still count as user content and must be listed as usual.
		const listed = wt.listChangedFiles(record.path);
		expect(listedSorted(listed), `only the user's real changes should be listed: ${JSON.stringify(listed)}`).toBe(listedSorted(userFiles));
		expect(listed.includes("pkg/.pi/project-rules.md"), `files under \`.pi/\` that are not state directories belong to the user and should be listed: ${JSON.stringify(listed)}`).toBeTruthy();
		const inspected = wt.mergeStat(record.path, record.base);
		const preview = `${inspected.summary}\n${inspected.diff}`;
		expect(userFiles.every((file) => preview.includes(file)), `the preview should keep the user's real changes: ${preview}`).toBeTruthy();
		expect(!nested.some((file) => preview.includes(file)), `the preview must not contain nested Ordon state: ${preview}`).toBeTruthy();
		expect(!preview.includes("changed nested state") && !preview.includes("local state fixture"), "nested state content must not enter the preview").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(merged.ok, `the merge should succeed: ${JSON.stringify(merged)}`).toBeTruthy();
		const committed = wt.git(dir, ["diff", "--name-only", baseCommitOf(record, "record baseline"), "HEAD"]).stdout.split("\n").filter(Boolean);
		expect(userFiles.every((file) => committed.includes(file)), `the merge commit should contain the user's changes: ${JSON.stringify(committed)}`).toBeTruthy();
		expect(!nested.some((file) => committed.includes(file)), `the merge commit must not carry nested Ordon state: ${JSON.stringify(committed)}`).toBeTruthy();
		// Tracked nested state returns to the baseline content in the main dir: the pathspec only affects later add/commit and does not rewrite history.
		for (const file of trackedNested) expect(readFileSync(join(dir, file), "utf8"), `main directory ${file} should keep the baseline content`).toBe("baseline tracked state\n");
		expect(!wt.git(dir, ["status", "--porcelain", "--", ...nested]).stdout, "the main directory must not end up with pending changes because of nested state").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: Chinese file names and names with leading/trailing spaces survive the change receipt unchanged", () => {
	const dir = freshRepo("wt-path-fidelity");
	try {
		const trackedChinese = "中文.ts";
		const trackedSpaced = " 已跟踪.js ";
		for (const file of [trackedChinese, trackedSpaced]) writeFileSync(join(dir, file), "const value = 0;\n");
		writeFileSync(join(dir, ".gitignore"), "dist/\n\\ ignored.txt\\ \n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "path fixtures"], false);

		const record = wt.createWorktree({ root: dir, taskId: "t-path-fidelity" });
		const untrackedSpaced = " leading.js ";
		const untrackedChinese = "新增.ts";
		for (const file of [trackedChinese, trackedSpaced]) writeFileSync(join(record.path, file), "edited\n");
		for (const file of [untrackedSpaced, untrackedChinese]) writeFileSync(join(record.path, file), "added\n");

		const listed = wt.listChangedFiles(record.path);
		const expected = [trackedChinese, trackedSpaced, untrackedSpaced, untrackedChinese];
		for (const file of expected) expect(listed.includes(file), `the change receipt should preserve ${JSON.stringify(file)} verbatim: ${JSON.stringify(listed)}`).toBeTruthy();
		expect(!listed.some((file) => file.includes('"') || /\\[0-7]{3}/.test(file)), `no Git octal escapes may appear: ${JSON.stringify(listed)}`).toBeTruthy();

		// Committed paths (diff baseCommit..HEAD) must not be distorted either.
		wt.git(record.path, ["add", "-A"], false);
		wt.git(record.path, ["commit", "-q", "-m", "delivery"], false);
		const committed = wt.listChangedFiles(record.path, baseCommitOf(record, "record baseline"));
		for (const file of expected) expect(committed.includes(file), `the committed receipt should preserve ${JSON.stringify(file)} verbatim: ${JSON.stringify(committed)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: git mv reports both source and destination paths so writeScope cannot be bypassed by rename", () => {
	const dir = freshRepo("wt-rename-scope");
	try {
		mkdirSync(join(dir, "a"), { recursive: true });
		writeFileSync(join(dir, "a", "secret.ts"), "export const secret = 1;\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "rename fixture"], false);

		const record = wt.createWorktree({ root: dir, taskId: "t-rename-scope" });
		mkdirSync(join(record.path, "b"), { recursive: true });
		wt.git(record.path, ["mv", "a/secret.ts", "b/mine.ts"], false);

		const listed = wt.listChangedFiles(record.path);
		expect(listed.includes("a/secret.ts"), `git mv must report the removed source path: ${JSON.stringify(listed)}`).toBeTruthy();
		expect(listed.includes("b/mine.ts"), `git mv must report the added destination path: ${JSON.stringify(listed)}`).toBeTruthy();

		const outOfScope = findOutOfScopePaths(listed, ["b/mine.ts"]);
		expect(outOfScope.includes("a/secret.ts"), `writeScope validation must reject the out-of-scope source path: ${JSON.stringify(outOfScope)}`).toBeTruthy();
		expect(!outOfScope.includes("b/mine.ts"), `the in-scope destination path must pass: ${JSON.stringify(outOfScope)}`).toBeTruthy();

		wt.git(record.path, ["commit", "-q", "-m", "rename"], false);
		const committed = wt.listChangedFiles(record.path, baseCommitOf(record, "record baseline"));
		expect(committed.includes("a/secret.ts") && committed.includes("b/mine.ts"), `committed git mv must also report both paths: ${JSON.stringify(committed)}`).toBeTruthy();

		const before = wt.snapshotWorkingTree(dir);
		if (!before) throw new Error("snapshotWorkingTree should succeed in the fixture repo");
		mkdirSync(join(dir, "b"), { recursive: true });
		wt.git(dir, ["mv", "a/secret.ts", "b/mine.ts"], false);
		wt.git(dir, ["commit", "-q", "-m", "main rename"], false);
		const snapshotChanged = wt.diffWorkingTreeSnapshot(dir, before);
		expect(snapshotChanged.includes("a/secret.ts") && snapshotChanged.includes("b/mine.ts"), `committed main-directory git mv must also report both paths: ${JSON.stringify(snapshotChanged)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: merge refuses squash/no-ff/linear when the incoming branch would overwrite an ignored local file", () => {
	for (const strategy of ["squash", "no-ff", "linear"] as const) {
		const dir = freshRepo(`wt-ignored-overwrite-${strategy}`);
		try {
			writeFileSync(join(dir, ".gitignore"), "local.txt\n");
			wt.git(dir, ["add", ".gitignore"], false);
			wt.git(dir, ["commit", "-q", "-m", "ignore local file"], false);
			const localRecord = wt.createWorktree({ root: dir, taskId: `t-ignored-local-${strategy}` });
			try {
				writeFileSync(join(dir, "local.txt"), "user\n");
				rmSync(join(localRecord.path, ".gitignore"));
				writeFileSync(join(localRecord.path, "local.txt"), "incoming\n");
				wt.git(localRecord.path, ["add", "-A"], false);
				wt.git(localRecord.path, ["commit", "-q", "-m", "incoming local"], false);
				const merged = wt.mergeWorktree(localRecord, strategy === "squash" ? {} : { strategy });
				expect(!merged.ok, `merge (${strategy}) must refuse to overwrite ignored local.txt: ${JSON.stringify(merged)}`).toBeTruthy();
				const reason = merged.reason ?? "";
				expect(reason.includes("local.txt") && reason.includes("ignored"), `refusal should name the ignored file: ${reason}`).toBeTruthy();
				expect(readFileSync(join(dir, "local.txt"), "utf8"), "the ignored local file must stay untouched").toBe("user\n");
				expect(wt.git(dir, ["diff", "--cached", "--name-only"], false).stdout.trim(), "refused merge must not stage anything").toBe("");
			} finally {
				wt.removeWorktree(localRecord, { force: true });
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("worktree: merge refuses to replace an ignored local file with an incoming directory and treats glob-like names literally", () => {
	const dir = freshRepo("wt-ignored-ancestor");
	try {
		writeFileSync(join(dir, ".gitignore"), "foo\na\\[bc\\].txt\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore ancestor and glob-like names"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-ancestor" });
		try {
			writeFileSync(join(dir, "foo"), "user-foo\n");
			writeFileSync(join(dir, "a[bc].txt"), "user-special\n");
			rmSync(join(record.path, ".gitignore"));
			mkdirSync(join(record.path, "foo"), { recursive: true });
			writeFileSync(join(record.path, "foo", "bar"), "incoming-dir\n");
			writeFileSync(join(record.path, "a[bc].txt"), "incoming-special\n");
			wt.git(record.path, ["add", "-A"], false);
			wt.git(record.path, ["commit", "-q", "-m", "incoming ancestor and glob-like names"], false);
			const merged = wt.mergeWorktree(record);
			expect(!merged.ok, `merge must refuse ancestor/glob-like overwrite: ${JSON.stringify(merged)}`).toBeTruthy();
			const reason = merged.reason ?? "";
			expect(reason.includes("foo") && reason.includes("a[bc].txt"), `refusal should name both ignored paths: ${reason}`).toBeTruthy();
			expect(lstatSync(join(dir, "foo")).isFile(), "the ignored local file foo must stay a file").toBeTruthy();
			expect(readFileSync(join(dir, "foo"), "utf8"), "the ignored local file foo must stay untouched").toBe("user-foo\n");
			expect(readFileSync(join(dir, "a[bc].txt"), "utf8"), "the glob-like ignored file must stay untouched").toBe("user-special\n");
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: merge refuses to replace an ignored local directory with an incoming file, but allows same-directory additions", () => {
	for (const strategy of ["squash", "no-ff", "linear"] as const) {
		const dir = freshRepo(`wt-ignored-reverse-${strategy}`);
		try {
			writeFileSync(join(dir, ".gitignore"), "foo/\n");
			wt.git(dir, ["add", ".gitignore"], false);
			wt.git(dir, ["commit", "-q", "-m", "ignore foo directory"], false);
			const record = wt.createWorktree({ root: dir, taskId: `t-ignored-reverse-${strategy}` });
			try {
				mkdirSync(join(dir, "foo"), { recursive: true });
				writeFileSync(join(dir, "foo", "bar"), "user-bar\n");
				writeFileSync(join(record.path, "foo"), "incoming-file\n");
				wt.git(record.path, ["add", "-f", "foo"], false);
				wt.git(record.path, ["commit", "-q", "-m", "add foo file"], false);
				const merged = wt.mergeWorktree(record, strategy === "squash" ? {} : { strategy });
				expect(!merged.ok, `merge (${strategy}) must refuse replacing ignored foo/bar: ${JSON.stringify(merged)}`).toBeTruthy();
				const reason = merged.reason ?? "";
				expect(reason.includes("foo/bar") && reason.includes("ignored"), `refusal should name foo/bar: ${reason}`).toBeTruthy();
				expect(lstatSync(join(dir, "foo")).isDirectory(), "ignored local directory foo must stay a directory").toBeTruthy();
				expect(readFileSync(join(dir, "foo", "bar"), "utf8"), "ignored local foo/bar must stay untouched").toBe("user-bar\n");
				expect(wt.git(dir, ["diff", "--cached", "--name-only"], false).stdout.trim(), "refused merge must not stage anything").toBe("");
			} finally {
				wt.removeWorktree(record, { force: true });
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const dir = freshRepo("wt-ignored-same-dir");
	try {
		writeFileSync(join(dir, ".gitignore"), "foo/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore foo directory"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-same-dir" });
		try {
			mkdirSync(join(dir, "foo"), { recursive: true });
			writeFileSync(join(dir, "foo", "bar"), "user-bar\n");
			mkdirSync(join(record.path, "foo"), { recursive: true });
			writeFileSync(join(record.path, "foo", "other"), "incoming-other\n");
			wt.git(record.path, ["add", "-f", "foo/other"], false);
			wt.git(record.path, ["commit", "-q", "-m", "add sibling file"], false);
			const merged = wt.mergeWorktree(record);
			expect(merged.ok, `non-colliding sibling addition must merge: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(readFileSync(join(dir, "foo", "bar"), "utf8"), "ignored sibling foo/bar must stay untouched").toBe("user-bar\n");
			expect(readFileSync(join(dir, "foo", "other"), "utf8"), "incoming sibling must land").toBe("incoming-other\n");
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: an ignored deliverable with a leading space must be recognised and its scene kept", () => {
	const dir = freshRepo("wt-ignored-space");
	try {
		writeFileSync(join(dir, ".gitignore"), "\\ ignored.txt\\ \n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore leading-space delivery"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-space" });
		const ignoredName = " ignored.txt ";
		// Only this ignored deliverable is present: the first entry of `ls-files -z` carries a leading space and a trim would swallow it.
		writeFileSync(join(record.path, ignoredName), "deliverable\n");
		try {
			const artifacts = wt.ignoredArtifacts(record.path);
			expect(artifacts.ok, `the detection should succeed: ${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(artifacts.files.includes(ignoredName), `it should recognise the leading-space deliverable verbatim: ${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(wt.shouldKeepWorktree(artifacts), "with an ignored deliverable present the scene must be kept").toBeTruthy();
			const validity = wt.inspectWorktreeValidity(record);
			expect(validity.valid, `the clean-up criterion must keep the scene: ${JSON.stringify(validity)}`).toBeTruthy();
			const merged = wt.mergeWorktree(record);
			expect(merged.ok, `the empty-commit merge should succeed: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(merged.ignoredOk && merged.ignored?.includes(ignoredName), `the merge receipt should name the deliverable: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(existsSync(join(record.path, ignoredName)), "the deliverable must still be readable").toBeTruthy();
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a broken ignored symlink deliverable keeps the scene based on the directory entry itself", () => {
	const dir = freshRepo("wt-ignored-dangling");
	try {
		writeFileSync(join(dir, ".gitignore"), "release-link\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore dangling delivery"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-dangling" });
		const linkName = "release-link";
		const linkPath = join(record.path, linkName);
		// A broken link: the link exists but the target does not, so a following existsSync says it does not exist.
		symlinkSync("missing-target", linkPath);
		try {
			expect(!existsSync(linkPath), "precondition: the link target does not exist, so existsSync must be false").toBeTruthy();
			expect(lstatSync(linkPath).isSymbolicLink(), "precondition: the directory entry itself is a symbolic link").toBeTruthy();
			const artifacts = wt.ignoredArtifacts(record.path);
			expect(artifacts.ok, `the detection should succeed: ${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(artifacts.files.includes(linkName), `a broken link is an ignored deliverable too and must be named: ${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(wt.shouldKeepWorktree(artifacts), "a broken-link deliverable must keep the scene too").toBeTruthy();
			const validity = wt.inspectWorktreeValidity(record);
			expect(validity.valid, `a broken-link deliverable must not be judged an empty directory: ${JSON.stringify(validity)}`).toBeTruthy();
			const merged = wt.mergeWorktree(record);
			expect(merged.ok, `the empty-commit merge should succeed: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(merged.ignoredOk && merged.ignored?.includes(linkName), `the merge receipt should name the broken link: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(lstatSync(linkPath).isSymbolicLink(), "before the clean-up the broken link must be preserved as-is").toBeTruthy();
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: main-directory snapshot comparison preserves Chinese and space-padded paths", () => {
	const dir = freshRepo("wt-snapshot-paths");
	try {
		const before = snapshotOf(dir);
		const committed = ["中文.ts", " 带空格.js "];
		for (const file of committed) writeFileSync(join(dir, file), "x\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "add"], false);
		const after = wt.diffWorkingTreeSnapshot(dir, before);
		for (const file of committed) expect(after.includes(file), `the snapshot comparison should preserve the committed path ${JSON.stringify(file)}: ${JSON.stringify(after)}`).toBeTruthy();

		const mid = snapshotOf(dir);
		const uncommitted = " 未提交.ts ";
		writeFileSync(join(dir, uncommitted), "y\n");
		const delta = wt.diffWorkingTreeSnapshot(dir, mid);
		expect(delta.includes(uncommitted), `the snapshot comparison should preserve the uncommitted path: ${JSON.stringify(delta)}`).toBeTruthy();
		expect(!delta.some((file) => file.includes('"')), `the snapshot comparison must not contain escaped quotes: ${JSON.stringify(delta)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: untracked files remain visible for state checks, checkpoints and merges when status.showUntrackedFiles=no", () => {
	const dir = freshRepo("wt-untracked-config");
	try {
		wt.git(dir, ["config", "status.showUntrackedFiles", "no"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-untracked-config" });
		writeFileSync(join(record.path, "new.md"), "new delivery\n");
		expect(wt.worktreeChangeState(record), "worktreeChangeState must see the untracked file").toBe("dirty");
		expect(wt.hasChanges(record), "hasChanges must see the untracked file").toBeTruthy();
		expect(wt.dirtyProjectFiles(record.path).files.includes("new.md"), "dirtyProjectFiles must list the untracked file").toBeTruthy();
		const validity = wt.inspectWorktreeValidity(record);
		expect(validity.valid && validity.dirty, `inspectWorktreeValidity must keep and mark it dirty: ${JSON.stringify(validity)}`).toBeTruthy();
		const checkpoint = wt.checkpointWorktreeCommit(record.path, "ordon: checkpoint untracked file");
		expect(checkpoint.ok && checkpoint.committed, `checkpoint must commit the untracked file: ${JSON.stringify(checkpoint)}`).toBeTruthy();
		expect(wt.git(record.path, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout.split("\n").includes("new.md"), "the checkpoint commit must contain new.md").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(merged.ok, `the merge should succeed: ${JSON.stringify(merged)}`).toBeTruthy();
		expect(existsSync(join(dir, "new.md")), "the checkpointed untracked file must land on main").toBeTruthy();

		const uncheckpointed = wt.createWorktree({ root: dir, taskId: "t-untracked-config-merge" });
		writeFileSync(join(uncheckpointed.path, "late.md"), "late delivery\n");
		const direct = wt.mergeWorktree(uncheckpointed);
		expect(direct.ok, `the merge should succeed: ${JSON.stringify(direct)}`).toBeTruthy();
		expect(existsSync(join(dir, "late.md")), "the uncheckpointed untracked file must land on main").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
