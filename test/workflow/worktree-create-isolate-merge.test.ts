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
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("worktree：非 git 仓库 / 单人写都回退主目录，并行写才隔离", () => {
	const plain = freshRepo("wt-plain", false);
	expect(!wt.needsIsolation({ root: plain }).isolation, "非 git 仓库不该隔离").toBeTruthy();
	expect(/not a git repository/.test(wt.needsIsolation({ root: plain }).reason), "应说明为什么没隔离").toBeTruthy();
	const dir = freshRepo("wt-solo");
	expect(wt.needsIsolation({ root: dir }).repo, "git 仓库应识别 toplevel").toBe(dir);
	expect(!wt.needsIsolation({ root: dir, hasWriter: false }).isolation, "只有一个写任务不隔离").toBeTruthy();
	expect(wt.needsIsolation({ root: dir, hasWriter: true }).isolation, "并行写应隔离").toBeTruthy();
	expect(!wt.shouldIsolateTask({ role: "reviewer", onlyWriteTask: true, hasWriter: true }), "reviewer 不建 worktree").toBeTruthy();
	expect(!wt.shouldIsolateTask({ role: "worker", onlyWriteTask: true, hasWriter: false }), "单人写任务不建 worktree").toBeTruthy();
	rmSync(plain, { recursive: true, force: true });
	rmSync(dir, { recursive: true, force: true });
});

it("worktree：Git 仓库根路径保留尾随空格、换行和回车", (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 上目录名不能含尾随空格/换行/回车，建不出该仓库根");
	const parent = freshRepo("wt-root-paths", false);
	for (const name of ["workspace ", "line\nbreak", "carriage\r"]) {
		const dir = join(parent, name);
		mkdirSync(dir);
		wt.git(dir, ["init", "-q", "-b", "main"], false);
		wt.git(dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "base"], false);
		const verdict = wt.needsIsolation({ root: dir, hasWriter: true });
		expect(verdict.isolation && verdict.repo === dir, `并行写应识别真实根路径 ${JSON.stringify(dir)}：${JSON.stringify(verdict)}`).toBeTruthy();
	}
});

it("worktree：主目录有未提交改动时拒绝隔离，不 stash 不覆盖", () => {
	const dir = freshRepo("wt-dirty");
	writeFileSync(join(dir, "README.md"), "改了一半\n");
	expect(wt.isDirty(dir), "应看到未提交改动").toBeTruthy();
	let threw = "";
	try {
		wt.createWorktree({ root: dir, taskId: "t-dirty-1" });
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/uncommitted changes/.test(threw), `应拒绝并说明原因：${threw}`).toBeTruthy();
	// The site was never touched: the change is still there and was not stashed.
	expect(readFileSync(join(dir, "README.md"), "utf8"), "不该动主目录的文件").toBe("改了一半\n");
	expect(!existsSync(wt.worktreePath(dir, "t-dirty-1")), "失败时不该留下半成品目录").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree：并行写建独立 checkout，合并回分支后清理干净", () => {
	const dir = freshRepo("wt-merge");
	const record = wt.createWorktree({ root: dir, taskId: "t-par-1" });
	expect(existsSync(record.path), "worktree 目录应存在").toBeTruthy();
	expect(record.base === "main" && record.branch === "steward/t-par-1", `分支与基线：${JSON.stringify(record)}`).toBeTruthy();
	// The member edits files inside the isolated dir (without committing, like a real model).
	writeFileSync(join(record.path, "README.md"), "隔离里改完\n");
	expect(wt.hasChanges(record), "应看到隔离里的改动").toBeTruthy();
	// The main dir cannot see it yet (that is the proof that parallel work does not trample).
	expect(readFileSync(join(dir, "README.md"), "utf8"), "合并前主目录不该变").toBe("hello\n");
	const localFiles: [string, ...string[]] = [".pi/steward/approval.json", ".pi/steward-locks/task.sqlite", ".steward/board.md"];
	for (const file of localFiles) {
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "local state fixture\n");
	}
	wt.git(record.path, ["add", "--", localFiles[0]], false);
	writeFileSync(join(record.path, ".pi/project-rules.md"), "project configuration\n");
	const inspected = wt.mergeStat(record.path, record.base);
	expect(/README.md/.test(inspected.summary) || /README/.test(inspected.diff), "验收应能看到改了什么").toBeTruthy();
	expect(!`${inspected.summary}\n${inspected.diff}`.includes("local state fixture") && localFiles.every((file) => !inspected.summary.includes(file)), "预览应排除已暂存和未跟踪的 Steward 状态").toBeTruthy();
	const merged = wt.mergeWorktree(record);
	expect(merged.ok, `合并应成功：${JSON.stringify(merged)}`).toBeTruthy();
	expect(readFileSync(join(dir, "README.md"), "utf8"), "合并后主目录应有成员的改动").toBe("隔离里改完\n");
	expect(existsSync(join(dir, ".pi/project-rules.md")), "其它项目 .pi 文件仍应合并").toBeTruthy();
	const tracked = wt.git(dir, ["ls-files"]).stdout;
	expect(localFiles.every((file) => !tracked.includes(file)), "本地 Steward 状态不能进入主分支").toBeTruthy();
	const cleaned = wt.removeWorktree(record);
	expect(cleaned.ok, `清理应成功：${JSON.stringify(cleaned)}`).toBeTruthy();
	expect(!existsSync(record.path), "worktree 目录应删除").toBeTruthy();
	expect(!wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "临时分支应删除").toBeTruthy();
	expect(wt.git(dir, ["worktree", "list"]).stdout.split("\n").length, "git worktree list 不该留幽灵").toBe(1);
	rmSync(dir, { recursive: true, force: true });
});

it("worktree：零提交与未知状态必须给中性回执，不能把旧 HEAD 当成新提交", async () => {
	const dir = freshRepo("wt-no-new-commit");
	let runtime;
	try {
		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const mainCount = wt.git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim();

		// 1) Root squash: the isolated branch has no changes -> merge --squash succeeds but creates no commit and HEAD does not move.
		const squashRecord = wt.createWorktree({ root: dir, taskId: "t-zero-squash" });
		const squashed = wt.mergeWorktree(squashRecord);
		expect(squashed.ok, `空分支 squash 应成功：${JSON.stringify(squashed)}`).toBeTruthy();
		expect(squashed.newCommit, `无暂存差异的 squash 必须报 newCommit:false：${JSON.stringify(squashed)}`).toBe(false);
		expect(squashed.commit, `回执 HEAD 应是未变化的主分支 HEAD：${JSON.stringify(squashed)}`).toBe(mainHead);
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "零提交合并不得移动 HEAD").toBe(mainHead);
		expect(wt.git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim(), "零提交合并不得新增提交").toBe(mainCount);
		const cleanedOnce = wt.removeWorktree(squashRecord);
		expect(cleanedOnce.ok, `清理应成功：${JSON.stringify(cleanedOnce)}`).toBeTruthy();

		// 2) Net-zero tree: the branch really has extra commits but the tree matches the baseline exactly -> squash stages no diff and still creates no commit.
		const netZeroRecord = wt.createWorktree({ root: dir, taskId: "t-zero-net" });
		writeFileSync(join(netZeroRecord.path, "tmp.txt"), "temp\n");
		wt.git(netZeroRecord.path, ["add", "tmp.txt"], false);
		wt.git(netZeroRecord.path, ["commit", "-m", "add temp"], false);
		rmSync(join(netZeroRecord.path, "tmp.txt"));
		wt.git(netZeroRecord.path, ["add", "-A"], false);
		wt.git(netZeroRecord.path, ["commit", "-m", "remove temp"], false);
		expect(wt.git(netZeroRecord.path, ["diff", "--quiet", baseCommitOf(netZeroRecord, "netZeroRecord 基线"), "HEAD"]).ok, "前置：净零树与基线完全一致").toBeTruthy();
		const netZero = wt.mergeWorktree(netZeroRecord);
		expect(netZero.ok, `净零树 squash 应成功：${JSON.stringify(netZero)}`).toBeTruthy();
		expect(netZero.newCommit, `净零树不能猜成有新提交：${JSON.stringify(netZero)}`).toBe(false);
		expect(netZero.commit, `净零树回执 HEAD 应未变：${JSON.stringify(netZero)}`).toBe(mainHead);
		expect(netZero.unmergedCommits, `净零树合并后分支仍应留下 2 个未合入提交：${JSON.stringify(netZero)}`).toBe(2);
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "净零树合并不得移动 HEAD").toBe(mainHead);
		const cleanedNetZero = wt.removeWorktree(netZeroRecord);
		expect(cleanedNetZero.ok, `清理应成功：${JSON.stringify(cleanedNetZero)}`).toBeTruthy();

		// 3) no-ff: the branch is already an ancestor of the target -> merge --no-ff only says Already up to date and creates no commit either.
		const noFfRecord = wt.createWorktree({ root: dir, taskId: "t-zero-noff" });
		const noFf = wt.mergeWorktree(noFfRecord, { strategy: "no-ff" });
		expect(noFf.ok, `已是祖先时 no-ff 应成功：${JSON.stringify(noFf)}`).toBeTruthy();
		expect(noFf.newCommit, `已是祖先的 no-ff 必须报 newCommit:false：${JSON.stringify(noFf)}`).toBe(false);
		expect(noFf.commit, `回执 HEAD 应保持主分支 HEAD：${JSON.stringify(noFf)}`).toBe(mainHead);
		expect(noFf.unmergedCommits, `已是祖先时独有提交数应为 0：${JSON.stringify(noFf)}`).toBe(0);
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "已祖先时 no-ff 不得移动 HEAD").toBe(mainHead);
		const cleanedNoFf = wt.removeWorktree(noFfRecord);
		expect(cleanedNoFf.ok, `清理应成功：${JSON.stringify(cleanedNoFf)}`).toBeTruthy();

		// A synthetic PATH shim: make only the specified `rev-parse` fail without disturbing the real merge.
		const makeGitShim = (mode: "full" | "short") => {
			// Placed outside the repo: a dir inside it would count as an uncommitted change and refuse the merge.
			const shimDir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-git-shim-${mode}-`)));
			const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
			const guard = mode === "full" ? '[ "$2" = "HEAD" ]' : '[ "$2" = "--short" ] && [ "$3" = "HEAD" ]';
			writeFileSync(join(shimDir, "git"), `#!/bin/sh\nif [ "$1" = "rev-parse" ] && ${guard}; then echo "shim: 读不到 HEAD" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`);
			chmodSync(join(shimDir, "git"), 0o755);
			const previous = process.env.PATH;
			process.env.PATH = `${shimDir}:${previous}`;
			return () => {
				process.env.PATH = previous;
				rmSync(shimDir, { recursive: true, force: true });
			};
		};

		// 4) Normal entry receipt: a zero-commit squash uses neutral wording, carries the current HEAD and the actual cleanup result, and never claims the history was merged.
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		wt.createWorktree({ root: dir, taskId: "t-zero-squash-receipt" });
		const receipt = runtime.mergeWorktree("t-zero-squash-receipt");
		expect(receipt.ok, `合并应成功：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("no new commit was created this time"), `必须说明没有创建新提交：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes(mainHead), `必须保留当前 HEAD：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("does not prove the branch history was merged"), `零提交不得暗示历史已合入：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("the worktree and branch are cleaned up"), `必须如实给出清理结果：${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("merged back into"), `零提交不能写成「已合并回（SHA）」：${receipt.message}`).toBeTruthy();
		expect(!existsSync(wt.worktreePath(dir, "t-zero-squash-receipt")), "回执说已清理就应真的清掉").toBeTruthy();

		// 5) An already-ancestor no-ff follows the same neutral receipt semantics.
		wt.createWorktree({ root: dir, taskId: "t-zero-noff-receipt" });
		const noFfReceipt = runtime.mergeWorktree("t-zero-noff-receipt", { strategy: "no-ff" });
		expect(noFfReceipt.ok, `no-ff 合并应成功：${noFfReceipt.message}`).toBeTruthy();
		expect(noFfReceipt.message.includes("no new commit was created this time") && noFfReceipt.message.includes(mainHead), `no-ff 零提交回执：${noFfReceipt.message}`).toBeTruthy();

		// 6) OIDs unreadable before and after no-ff -> the state is unknown, but the real merge and cleanup still complete as usual.
		const unknownRecord = wt.createWorktree({ root: dir, taskId: "t-unknown-head" });
		writeFileSync(join(unknownRecord.path, "README.md"), "真交付但读不到 HEAD\n");
		wt.git(unknownRecord.path, ["add", "README.md"], false);
		wt.git(unknownRecord.path, ["commit", "-m", "real delivery"], false);
		const restoreFull = makeGitShim("full");
		let unknownReceipt;
		try {
			unknownReceipt = runtime.mergeWorktree("t-unknown-head", { strategy: "no-ff" });
		} finally {
			restoreFull();
		}
		expect(unknownReceipt.ok, `HEAD 读不到也不能阻断合并：${unknownReceipt.message}`).toBeTruthy();
		expect(unknownReceipt.message.includes("cannot confirm whether a new commit was created"), `未知状态必须明确：${unknownReceipt.message}`).toBeTruthy();
		expect(unknownReceipt.message.includes("the worktree and branch are cleaned up"), `未知状态也要如实给出清理结果：${unknownReceipt.message}`).toBeTruthy();
		expect(!existsSync(unknownRecord.path), "未知状态不影响清理").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "真实合并已照常发生").not.toBe(mainHead);

		// 7) The squash display-only HEAD read fails: true/false no longer depends on it and the merge is not blocked.
		wt.createWorktree({ root: dir, taskId: "t-zero-nohead" });
		const restoreShort = makeGitShim("short");
		let shortReceipt;
		try {
			shortReceipt = runtime.mergeWorktree("t-zero-nohead");
		} finally {
			restoreShort();
		}
		expect(shortReceipt.ok, `展示用 HEAD 读不到也不能阻断合并：${shortReceipt.message}`).toBeTruthy();
		expect(shortReceipt.message.includes("no new commit was created this time") && shortReceipt.message.includes("the worktree and branch are cleaned up"), `展示失败仍应正常收尾：${shortReceipt.message}`).toBeTruthy();
		expect(!existsSync(wt.worktreePath(dir, "t-zero-nohead")), "展示失败也要完成清理").toBeTruthy();

		// 8) With real new commits the original receipt semantics stay, so this fix must not hit them.
		const realRecord = wt.createWorktree({ root: dir, taskId: "t-real-commit" });
		writeFileSync(join(realRecord.path, "README.md"), "真交付\n");
		const real = runtime.mergeWorktree("t-real-commit");
		expect(real.ok, `真实提交合并应成功：${real.message}`).toBeTruthy();
		expect(real.message.includes("merged back into main ("), `真新增提交保留原回执：${real.message}`).toBeTruthy();
		expect(!real.message.includes("no new commit was created this time"), `真提交不能再说没创建：${real.message}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "真提交应移动 HEAD").not.toBe(mainHead);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：零提交 squash 的独有历史从正常 merge 入口留存，空分支/已祖先/未知 OID 照常清理", async () => {
	const dir = freshRepo("wt-squash-history");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();

		// 1) Empty commit: squash stages a zero diff but exclusive history remains -> keep the site and explain the basis and the next step.
		const empty = wt.createWorktree({ root: dir, taskId: "t-squash-empty" });
		wt.git(empty.path, ["commit", "--allow-empty", "-m", "empty work"], false);
		const emptyReceipt = runtime.mergeWorktree("t-squash-empty");
		expect(emptyReceipt.ok, `合并本身应成功：${emptyReceipt.message}`).toBeTruthy();
		expect(emptyReceipt.message.includes("no new commit was created this time") && emptyReceipt.message.includes(mainHead), `零提交回执：${emptyReceipt.message}`).toBeTruthy();
		expect(emptyReceipt.message.includes("1 commits that are not in main"), `必须解释保留依据：${emptyReceipt.message}`).toBeTruthy();
		expect(emptyReceipt.message.includes('no-ff') && emptyReceipt.message.includes("force: true"), `必须给出 no-ff/force 两条下一步：${emptyReceipt.message}`).toBeTruthy();
		expect(!emptyReceipt.message.includes("merged back into"), `不得把旧 HEAD 当成新提交：${emptyReceipt.message}`).toBeTruthy();
		expect(!emptyReceipt.message.includes("the worktree and branch are cleaned up") && existsSync(empty.path), `独有历史必须保留现场：${emptyReceipt.message}`).toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${empty.branch}`]).ok, "保留现场时分支也必须留着").toBeTruthy();
		expect(!runtime.discardWorktree("t-squash-empty").ok && existsSync(empty.path), "非 force drop 不得删保留的独有历史").toBeTruthy();

		// 1b) Exclusive history + ignored deliverables: the keep-the-site receipt must name the deliverables and say a force drop deletes them too.
		const both = wt.createWorktree({ root: dir, taskId: "t-squash-empty-delivery" });
		wt.git(both.path, ["commit", "--allow-empty", "-m", "empty work"], false);
		mkdirSync(join(both.path, "dist"), { recursive: true });
		writeFileSync(join(both.path, "dist/report.txt"), "交付报告\n");
		const bothReceipt = runtime.mergeWorktree("t-squash-empty-delivery");
		expect(bothReceipt.ok, `合并本身应成功：${bothReceipt.message}`).toBeTruthy();
		expect(bothReceipt.message.includes("1 commits that are not in main"), `仍要解释保留依据：${bothReceipt.message}`).toBeTruthy();
		expect(bothReceipt.message.includes("dist/report.txt"), `保留独有历史的回执必须点名被忽略交付物：${bothReceipt.message}`).toBeTruthy();
		expect(bothReceipt.message.includes('force: true') && bothReceipt.message.includes("deletes them too"), `必须提示 force drop 会删掉未纳入提交的交付物：${bothReceipt.message}`).toBeTruthy();
		expect(existsSync(both.path) && !existsSync(join(dir, "dist/report.txt")), "独有历史与交付物现场都要保留").toBeTruthy();

		// 2) Net-zero tree through the normal entry: keep the site; switching to no-ff then really lands the history in the baseline and cleans up normally.
		const net = wt.createWorktree({ root: dir, taskId: "t-squash-net" });
		writeFileSync(join(net.path, "tmp.txt"), "temp\n");
		wt.git(net.path, ["add", "tmp.txt"], false);
		wt.git(net.path, ["commit", "-m", "add temp"], false);
		rmSync(join(net.path, "tmp.txt"));
		wt.git(net.path, ["add", "-A"], false);
		wt.git(net.path, ["commit", "-m", "remove temp"], false);
		expect(wt.git(net.path, ["diff", "--quiet", baseCommitOf(net, "net 基线"), "HEAD"]).ok, "前置：净零树与基线完全一致").toBeTruthy();
		const netReceipt = runtime.mergeWorktree("t-squash-net");
		expect(netReceipt.ok && netReceipt.message.includes("the branch still has 2 commits that are not in main"), `净零树必须点名 2 个独有提交：${netReceipt.message}`).toBeTruthy();
		expect(existsSync(net.path), "净零树的独有历史不得被静默删掉").toBeTruthy();
		const netNoFf = runtime.mergeWorktree("t-squash-net", { strategy: "no-ff" });
		expect(netNoFf.ok && netNoFf.message.includes("merged back into main ("), `no-ff 应真实带入历史：${netNoFf.message}`).toBeTruthy();
		expect(!existsSync(net.path) && netNoFf.message.includes("the worktree and branch are cleaned up"), "no-ff 合入后正常清理").toBeTruthy();
		const history = wt.git(dir, ["log", "--format=%s", `${mainHead}..HEAD`]).stdout;
		expect(history.includes("add temp") && history.includes("remove temp"), `no-ff 后净零历史必须在基线里：${history}`).toBeTruthy();

		// 3) Empty branch: no exclusive commits at all -> clean up as usual, the new protection must not keep everything.
		const clean = wt.createWorktree({ root: dir, taskId: "t-squash-empty-branch" });
		const cleanReceipt = runtime.mergeWorktree("t-squash-empty-branch");
		expect(cleanReceipt.ok && cleanReceipt.message.includes("the worktree and branch are cleaned up"), `空分支应正常清理：${cleanReceipt.message}`).toBeTruthy();
		expect(!existsSync(clean.path), "空分支清理应真的发生").toBeTruthy();

		// 4) A real squash with new commits -> report "merged back" per the original convention and clean up.
		const real = wt.createWorktree({ root: dir, taskId: "t-squash-real" });
		writeFileSync(join(real.path, "README.md"), "真 squash 交付\n");
		const realReceipt = runtime.mergeWorktree("t-squash-real");
		expect(realReceipt.ok && realReceipt.message.includes("merged back into main ("), `真实 squash 保持原回执：${realReceipt.message}`).toBeTruthy();
		expect(!existsSync(real.path), "真实 squash 后正常清理").toBeTruthy();

		// 5) Already squash-integrated earlier with ignored deliverables left: after retrieving them a retry must not pretend the history was merged; give the no-ff/force wrap-up.
		const prior = wt.createWorktree({ root: dir, taskId: "t-squash-prior" });
		writeFileSync(join(prior.path, "README.md"), "第一次 squash\n");
		wt.git(prior.path, ["add", "README.md"], false);
		wt.git(prior.path, ["commit", "-m", "prior squash work"], false);
		mkdirSync(join(prior.path, "dist"), { recursive: true });
		writeFileSync(join(prior.path, "dist/report.txt"), "交付报告\n");
		const priorReceipt = runtime.mergeWorktree("t-squash-prior");
		expect(priorReceipt.ok && priorReceipt.message.includes("merged back into main ("), `真实 squash 仍应成功：${priorReceipt.message}`).toBeTruthy();
		expect(priorReceipt.message.includes("Move the files you need out, then retry merge") && priorReceipt.message.includes('no-ff') && priorReceipt.message.includes("force: true"), `保留交付物回执要精确交代收尾：${priorReceipt.message}`).toBeTruthy();
		expect(existsSync(prior.path) && !existsSync(join(dir, "dist/report.txt")), "交付物现场应保留").toBeTruthy();
		rmSync(join(prior.path, "dist"), { recursive: true, force: true });
		const priorRetry = runtime.mergeWorktree("t-squash-prior");
		expect(priorRetry.ok, `重试 merge 应成功：${priorRetry.message}`).toBeTruthy();
		expect(priorRetry.message.includes("no new commit was created this time") && priorRetry.message.includes("does not prove the branch history was merged"), `重试不得假称历史已合：${priorRetry.message}`).toBeTruthy();
		expect(priorRetry.message.includes('no-ff') && priorRetry.message.includes("force: true"), `重试要给可执行收尾：${priorRetry.message}`).toBeTruthy();
		expect(existsSync(prior.path), "已先前 squash 的独有历史仍要保留，等显式 no-ff 或 force").toBeTruthy();
		const priorNoFf = runtime.mergeWorktree("t-squash-prior", { strategy: "no-ff" });
		expect(priorNoFf.ok && !existsSync(prior.path) && priorNoFf.message.includes("the worktree and branch are cleaned up"), `no-ff 收尾应成功：${priorNoFf.message}`).toBeTruthy();
		const priorHistory = wt.git(dir, ["log", "--format=%s", "HEAD"]).stdout;
		expect(priorHistory.includes("prior squash work"), "no-ff 后该分支历史必须真实进入基线").toBeTruthy();

		// 6) The main branch pre-staged `.pi/steward/*` (dirtyProjectFiles treats them as not dirty):
		// the squash commit must only take project paths and never swallow state files the user had not meant to commit.
		const stagedState = wt.createWorktree({ root: dir, taskId: "t-squash-staged-state" });
		writeFileSync(join(stagedState.path, "NOTES.md"), "带预暂存状态文件的 squash\n");
		// Stage after the worktree is built: a manual createWorktree refuses a dirty main dir (state files included),
		// but the pre-merge dirtyProjectFiles excludes `.pi/steward/*` -- that is the entry point of the defect.
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });
		writeFileSync(join(dir, ".pi/steward/board.md"), "staged-only\n");
		wt.git(dir, ["add", ".pi/steward/board.md"], false);
		const stagedReceipt = runtime.mergeWorktree("t-squash-staged-state");
		expect(stagedReceipt.ok, `合并本身应成功：${stagedReceipt.message}`).toBeTruthy();
		expect(stagedReceipt.message.includes("merged back into main ("), `真实 squash 应报新提交：${stagedReceipt.message}`).toBeTruthy();
		const commitFiles = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout;
		expect(commitFiles.includes("NOTES.md"), `squash 必须收进项目改动：${commitFiles}`).toBeTruthy();
		expect(!commitFiles.includes(".pi/steward/board.md"), `squash 提交不得混入预暂存的状态文件：${commitFiles}`).toBeTruthy();
		expect(wt.git(dir, ["diff", "--cached", "--name-only"]).stdout.includes(".pi/steward/board.md"), "状态文件应仍是用户自己的 staged 改动，不被 squash 提交偷走").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：分支有 Steward 状态的历史时拒绝自动合并", () => {
	const dir = freshRepo("wt-state-history");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-state-history" });
		const file = ".pi/steward/approval.json";
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "committed local state fixture\n");
		wt.git(record.path, ["add", "--", file], false);
		wt.git(record.path, ["commit", "-m", "local state fixture"], false);
		wt.git(record.path, ["rm", "--", file], false);
		wt.git(record.path, ["commit", "-m", "remove local state fixture"], false);
		writeFileSync(join(record.path, "README.md"), "keep for review\n");
		const result = wt.mergeWorktree(record);
		expect(!result.ok && result.reason?.includes("touch Steward state"), "即使后来删除状态文件，合并也不能带入含状态的提交历史").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "拒绝后主分支保持原样").toBe(baseCommitOf(record, "record 基线"));
		expect(readFileSync(join(record.path, "README.md"), "utf8"), "保留工作树供处理").toBe("keep for review\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：子目录 cwd 下的嵌套 Steward 状态不进入改动列表与合并提交", () => {
	const dir = freshRepo("wt-nested-state");
	// Nested state files already tracked in the baseline: the easiest class to leak (the pathspec only excluded the repo top level).
	const trackedNested = ["pkg/a/.pi/steward/team.json", "pkg/a/.steward/board.md"];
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
		const untrackedNested = ["pkg/.pi/steward/team.json", "pkg/a/.pi/steward/new.json", "pkg/.pi/steward-locks/task.sqlite"];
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
		// This time only the Steward state dirs are excluded (.pi/steward, .pi/steward-locks, .steward),
		// while other files under `.pi/` still count as user content and must be listed as usual.
		const listed = wt.listChangedFiles(record.path);
		expect(listedSorted(listed), `只应列出用户真实改动：${JSON.stringify(listed)}`).toBe(listedSorted(userFiles));
		expect(listed.includes("pkg/.pi/project-rules.md"), `\`.pi/\` 下非状态目录的文件属用户内容，应被列出：${JSON.stringify(listed)}`).toBeTruthy();
		const inspected = wt.mergeStat(record.path, record.base);
		const preview = `${inspected.summary}\n${inspected.diff}`;
		expect(userFiles.every((file) => preview.includes(file)), `预览应保留用户真实改动：${preview}`).toBeTruthy();
		expect(!nested.some((file) => preview.includes(file)), `预览不该出现嵌套 Steward 状态：${preview}`).toBeTruthy();
		expect(!preview.includes("changed nested state") && !preview.includes("local state fixture"), "嵌套状态内容不该进预览").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(merged.ok, `合并应成功：${JSON.stringify(merged)}`).toBeTruthy();
		const committed = wt.git(dir, ["diff", "--name-only", baseCommitOf(record, "record 基线"), "HEAD"]).stdout.split("\n").filter(Boolean);
		expect(userFiles.every((file) => committed.includes(file)), `合并提交应含用户改动：${JSON.stringify(committed)}`).toBeTruthy();
		expect(!nested.some((file) => committed.includes(file)), `合并提交不该带嵌套 Steward 状态：${JSON.stringify(committed)}`).toBeTruthy();
		// Tracked nested state returns to the baseline content in the main dir: the pathspec only affects later add/commit and does not rewrite history.
		for (const file of trackedNested) expect(readFileSync(join(dir, file), "utf8"), `主目录 ${file} 应保留基线内容`).toBe("baseline tracked state\n");
		expect(!wt.git(dir, ["status", "--porcelain", "--", ...nested]).stdout, "主目录不该因嵌套状态产生待提交改动").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：中文与含前后空格的文件名在变更回执里不失真", () => {
	const dir = freshRepo("wt-path-fidelity");
	try {
		const trackedChinese = "中文.ts";
		const trackedSpaced = " 已跟踪.js ";
		for (const file of [trackedChinese, trackedSpaced]) writeFileSync(join(dir, file), "const 值 = 0;\n");
		writeFileSync(join(dir, ".gitignore"), "dist/\n\\ ignored.txt\\ \n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "path fixtures"], false);

		const record = wt.createWorktree({ root: dir, taskId: "t-path-fidelity" });
		const untrackedSpaced = " leading.js ";
		const untrackedChinese = "新增.ts";
		for (const file of [trackedChinese, trackedSpaced]) writeFileSync(join(record.path, file), "改过\n");
		for (const file of [untrackedSpaced, untrackedChinese]) writeFileSync(join(record.path, file), "新增\n");

		const listed = wt.listChangedFiles(record.path);
		const expected = [trackedChinese, trackedSpaced, untrackedSpaced, untrackedChinese];
		for (const file of expected) expect(listed.includes(file), `变更回执应原样保留 ${JSON.stringify(file)}：${JSON.stringify(listed)}`).toBeTruthy();
		expect(!listed.some((file) => file.includes('"') || /\\[0-7]{3}/.test(file)), `不该出现 Git 八进制转义：${JSON.stringify(listed)}`).toBeTruthy();

		// Committed paths (diff baseCommit..HEAD) must not be distorted either.
		wt.git(record.path, ["add", "-A"], false);
		wt.git(record.path, ["commit", "-q", "-m", "交付"], false);
		const committed = wt.listChangedFiles(record.path, baseCommitOf(record, "record 基线"));
		for (const file of expected) expect(committed.includes(file), `已提交回执应原样保留 ${JSON.stringify(file)}：${JSON.stringify(committed)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：带前导空格的被忽略交付物必须被认出并保留现场", () => {
	const dir = freshRepo("wt-ignored-space");
	try {
		writeFileSync(join(dir, ".gitignore"), "\\ ignored.txt\\ \n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore leading-space delivery"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-space" });
		const ignoredName = " ignored.txt ";
		// Only this ignored deliverable is present: the first entry of `ls-files -z` carries a leading space and a trim would swallow it.
		writeFileSync(join(record.path, ignoredName), "交付物\n");
		try {
			const artifacts = wt.ignoredArtifacts(record.path);
			expect(artifacts.ok, `检测应成功：${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(artifacts.files.includes(ignoredName), `应原样认出前导空格交付物：${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(wt.shouldKeepWorktree(artifacts), "有被忽略交付物时必须保留现场").toBeTruthy();
			const validity = wt.inspectWorktreeValidity(record);
			expect(validity.valid, `清理判据必须保留现场：${JSON.stringify(validity)}`).toBeTruthy();
			const merged = wt.mergeWorktree(record);
			expect(merged.ok, `空提交的合并应成功：${JSON.stringify(merged)}`).toBeTruthy();
			expect(merged.ignoredOk && merged.ignored?.includes(ignoredName), `合并回执应点名交付物：${JSON.stringify(merged)}`).toBeTruthy();
			expect(existsSync(join(record.path, ignoredName)), "交付物必须仍可读取").toBeTruthy();
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：被忽略的断链交付物按目录项本身保留现场", () => {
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
			expect(!existsSync(linkPath), "前置：断链目标不存在，existsSync 必须为 false").toBeTruthy();
			expect(lstatSync(linkPath).isSymbolicLink(), "前置：目录项本身是一条符号链接").toBeTruthy();
			const artifacts = wt.ignoredArtifacts(record.path);
			expect(artifacts.ok, `检测应成功：${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(artifacts.files.includes(linkName), `断链也是被忽略交付物，必须点名：${JSON.stringify(artifacts)}`).toBeTruthy();
			expect(wt.shouldKeepWorktree(artifacts), "断链交付物也必须保留现场").toBeTruthy();
			const validity = wt.inspectWorktreeValidity(record);
			expect(validity.valid, `断链交付物不能被判成空目录：${JSON.stringify(validity)}`).toBeTruthy();
			const merged = wt.mergeWorktree(record);
			expect(merged.ok, `空提交的合并应成功：${JSON.stringify(merged)}`).toBeTruthy();
			expect(merged.ignoredOk && merged.ignored?.includes(linkName), `合并回执应点名断链：${JSON.stringify(merged)}`).toBeTruthy();
			expect(lstatSync(linkPath).isSymbolicLink(), "清理前断链必须原样保留").toBeTruthy();
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：主目录快照对比保留中文与空格路径", () => {
	const dir = freshRepo("wt-snapshot-paths");
	try {
		const before = snapshotOf(dir);
		const committed = ["中文.ts", " 带空格.js "];
		for (const file of committed) writeFileSync(join(dir, file), "x\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "新增"], false);
		const after = wt.diffWorkingTreeSnapshot(dir, before);
		for (const file of committed) expect(after.includes(file), `快照对比应保留已提交路径 ${JSON.stringify(file)}：${JSON.stringify(after)}`).toBeTruthy();

		const mid = snapshotOf(dir);
		const uncommitted = " 未提交.ts ";
		writeFileSync(join(dir, uncommitted), "y\n");
		const delta = wt.diffWorkingTreeSnapshot(dir, mid);
		expect(delta.includes(uncommitted), `快照对比应保留未提交路径：${JSON.stringify(delta)}`).toBeTruthy();
		expect(!delta.some((file) => file.includes('"')), `快照对比不该出现转义引号：${JSON.stringify(delta)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
