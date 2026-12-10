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



/** 断言合并被拒绝并取出 `reason`（`reason` 是可选字段，缺了就当场失败，而不是拼出 "undefined"）。 */
const refusedReason = (result: { readonly ok: boolean; readonly reason?: string }, what: string): string => {
	if (!result.reason) throw new Error(`${what}：拒绝时必须给出原因，实际：${JSON.stringify(result)}`);
	return result.reason;
};

it("worktree：分支里含嵌套 Steward 状态提交时也拒绝自动合并", () => {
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
		expect(!result.ok, `嵌套状态提交也应被历史守卫拦下：${JSON.stringify(result)}`).toBeTruthy();
		const resultReason = refusedReason(result, "合并应被拒绝");
		expect(resultReason.includes("touch Steward state"), `拒绝原因要点名状态提交：${resultReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "拒绝后主分支保持原样").toBe(baseCommitOf(record, "任务分支基线"));
		expect(existsSync(record.path), "保留工作树供处理").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：冲突时保留现场并上报，不静默丢弃", () => {
	const dir = freshRepo("wt-conflict");
	const record = wt.createWorktree({ root: dir, taskId: "t-par-2" });
	writeFileSync(join(record.path, "README.md"), "隔离版本的改法\n");
	// 主目录也改了同一行并提交：合并必然冲突。
	writeFileSync(join(dir, "README.md"), "主目录版本的改法\n");
	wt.git(dir, ["add", "-A"]);
	wt.git(dir, ["commit", "-q", "-m", "boss 的改动"]);
	const merged = wt.mergeWorktree(record);
	expect(!merged.ok, "冲突时应报失败").toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
	expect((merged.conflicting ?? []).some((f) => /README\.md/.test(f)), `应列出冲突文件：${JSON.stringify(merged)}`).toBeTruthy();
	// 现场保留：worktree 目录与分支都还在，冲突标记留在主目录里。
	expect(existsSync(record.path), "冲突后 worktree 不该被删").toBeTruthy();
	expect(wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "冲突后临时分支不该被删").toBeTruthy();
	expect(/<<<<<<<|=======/.test(readFileSync(join(dir, "README.md"), "utf8")), "主目录应留着冲突现场").toBeTruthy();
	// 本次冲突与「主目录本来就有未完成合并」必须能区分开。
	expect(mergedReason.includes("this merge hit conflicts"), `本次冲突要带前缀说明：${mergedReason}`).toBeTruthy();
	expect(/git reset --merge/.test(mergedReason), `根分支默认 squash 冲突应给出 git reset --merge 建议：${mergedReason}`).toBeTruthy();
	expect(mergedReason.includes("README.md"), `本次冲突要列出冲突文件：${mergedReason}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree：主目录残留 MERGE_HEAD 时合并前就拦下，不做任何改动", () => {
	const dir = freshRepo("wt-stale-merge");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-stale" });
		// 交付用新文件：避免与主目录那次冲突（README.md）叠在一起。
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 在主目录制造一次与任务无关的冲突合并，留下 MERGE_HEAD 现场（相当于用户上次没收拾完）。
		wt.git(dir, ["switch", "-c", "side", baseCommitOf(record, "任务分支基线")], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-", "--discard-changes"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["merge", "side"]);
		expect(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：主目录应停在未完成合并").toBeTruthy();
		const mainHead = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const mergeHead = wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).stdout;
		const branchTip = wt.git(dir, ["rev-parse", "--verify", record.branch]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `主目录有未完成合并时不该尝试合并：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished merge"), `reason 应说明主目录有未完成合并：${mergedReason}`).toBeTruthy();
		expect(/git merge --abort/.test(mergedReason), `应给出 abort 建议：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("Nothing was changed in the main directory"), `应说明没有改动主目录：${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`).toBeTruthy();
		// 关键证据：根本没跑 git merge —— 否则会冒出 "Merging is not possible" 这类含糊文案。
		expect(!mergedReason.includes("Merging is not possible"), `不该把 git 的含糊报错透给用户：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("原始信息"), "前置拦截不应带 git merge 的原始输出").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "主目录 HEAD 不该变").toBe(mainHead);
		expect(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).stdout, "MERGE_HEAD 应保持原值").toBe(mergeHead);
		expect(wt.git(dir, ["rev-parse", "--verify", record.branch]).stdout, "任务分支打点不该变").toBe(branchTip);
		expect(/<<<<<<<|=======/.test(readFileSync(join(dir, "README.md"), "utf8")), "用户冲突现场不该被动").toBeTruthy();
		// 收拾现场（只在临时仓库内），证明新行为不是靠残留现场"卡死"。
		wt.git(dir, ["merge", "--abort"], false);
		const after = wt.mergeWorktree(record);
		expect(after.ok, `abort 后应能正常合并：${JSON.stringify(after)}`).toBeTruthy();
		expect(readFileSync(join(dir, "delivered.txt"), "utf8"), "合并后主目录应有隔离改动").toBe("隔离里的交付\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：索引仍有 unmerged 但没有 MERGE_HEAD 时，只报现场不猜 abort 参数", () => {
	const dir = freshRepo("wt-unmerged-only");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-unmerged-only" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		wt.git(dir, ["switch", "-c", "side", baseCommitOf(record, "任务分支基线")], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-", "--discard-changes"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["merge", "side"]);
		// 用户删掉了 MERGE_HEAD 却没解索引：现场还在，但已看不出是 merge 还是别的操作留下的。
		rmSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim()), { force: true });
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：MERGE_HEAD 已清").toBeTruthy();
		expect(wt.git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length, "前置条件：索引仍有 unmerged").toBeGreaterThan(0);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `索引 unmerged 也应拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("still has unmerged entries in the index"), `应说明索引仍有未合并条目：${mergedReason}`).toBeTruthy();
		expect(!/git merge --abort|git rebase --abort|git cherry-pick --abort/.test(mergedReason), `类型拿不准时不该猜 abort 参数：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git status"), `应建议用 git status 看清来源：${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "拦下时主目录 HEAD 不该变").toBe(head);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：rebase 现场只建议 rebase --abort，不给 merge --abort", () => {
	const dir = freshRepo("wt-rebase");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-rebase" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 造一次 rebase 冲突（与任务无关，纯属用户上次没收拾完的现场）。
		wt.git(dir, ["switch", "-c", "rs", baseCommitOf(record, "任务分支基线")], false);
		writeFileSync(join(dir, "README.md"), "rs 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "rs"], false);
		wt.git(dir, ["switch", "-q", record.base], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["rebase", "rs"]);
		expect(wt.git(dir, ["rev-parse", "--verify", "REBASE_HEAD"]).ok, "前置条件：应停在 rebase 现场").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：rebase 现场没有 MERGE_HEAD").toBeTruthy();
		expect(wt.git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length, "前置条件：索引有 unmerged").toBeGreaterThan(0);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `rebase 现场应拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished rebase"), `应说明是 rebase 现场：${mergedReason}`).toBeTruthy();
		expect(/git rebase --abort/.test(mergedReason), `应建议 git rebase --abort：${mergedReason}`).toBeTruthy();
		expect(!/git merge --abort/.test(mergedReason), `rebase 现场不能建议 merge --abort：${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "拦下时主目录 HEAD 不该变").toBe(head);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：cherry-pick 现场只建议 cherry-pick --abort", () => {
	const dir = freshRepo("wt-cherry-pick");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-cherry-pick" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		wt.git(dir, ["switch", "-c", "cp", baseCommitOf(record, "任务分支基线")], false);
		writeFileSync(join(dir, "README.md"), "cp 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "cp"], false);
		wt.git(dir, ["switch", "-q", record.base], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["cherry-pick", "cp"]);
		expect(wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "前置条件：应停在 cherry-pick 现场").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：cherry-pick 现场没有 MERGE_HEAD").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `cherry-pick 现场应拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished cherry-pick"), `应说明是 cherry-pick 现场：${mergedReason}`).toBeTruthy();
		expect(/git cherry-pick --abort/.test(mergedReason), `应建议 git cherry-pick --abort：${mergedReason}`).toBeTruthy();
		expect(!/git merge --abort|git rebase --abort/.test(mergedReason), `cherry-pick 现场不该给别的 abort：${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：非冲突的 merge 失败原样透传 git 输出，不套「本次冲突」文案", () => {
	const dir = freshRepo("wt-plain-fail");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-plain-fail" });
		writeFileSync(join(record.path, "README.md"), "隔离里的改法\n");
		// 主目录改同一个文件但不提交：git merge 会因「local changes would be overwritten」拒绝，
		// 这条路径既不产生 MERGE_HEAD 也不产生 unmerged 条目（显式 allowDirtyMain 以测底层 git 失败透传）。
		writeFileSync(join(dir, "README.md"), "主目录未提交的改法\n");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record, { allowDirtyMain: true });
		expect(!merged.ok, `脏工作区应报失败：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(!mergedReason.includes("this merge hit conflicts"), `普通失败不能自造冲突文案：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("Your local changes to the following files would be overwritten"), `应原样保留 git 原始错误：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git merge --abort"), `普通失败不该附 abort 建议：${mergedReason}`).toBeTruthy();
		expect((merged.conflicting ?? []).length, `普通失败不该编出冲突文件：${JSON.stringify(merged)}`).toBe(0);
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "普通失败不该动主目录 HEAD").toBe(head);
		expect(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "普通失败不该留下 MERGE_HEAD").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：链接 checkout（.git 是文件）时也按 git 解析的路径认出 MERGE_HEAD", () => {
	const dir = freshRepo("wt-gitfile");
	const linked = join(dir, "linked");
	try {
		wt.git(dir, ["worktree", "add", "-q", "-b", "feature", linked], false);
		expect(existsSync(linked), "链接 checkout 应建好").toBeTruthy();
		expect(!existsSync(join(linked, ".git", "MERGE_HEAD")), "前置条件：链接 checkout 里 .git 是文件，硬拼路径找不到 MERGE_HEAD").toBeTruthy();
		// 在链接 checkout 里制造冲突合并：MERGE_HEAD 落在主仓库的 worktrees/<name>/ 下。
		writeFileSync(join(linked, "README.md"), "linked 分支\n");
		wt.git(linked, ["commit", "-qam", "feature"], false);
		wt.git(dir, ["switch", "-c", "other", "main"], false);
		writeFileSync(join(dir, "README.md"), "other 分支\n");
		wt.git(dir, ["commit", "-qam", "other"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		wt.git(linked, ["merge", "other"]);
		expect(wt.git(linked, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：链接 checkout 应停在未完成合并").toBeTruthy();
		// 把冲突文件 add 掉，只留 MERGE_HEAD —— 这样只有 MERGE_HEAD 这条判据能拦住，
		// 而它必须靠 `git rev-parse --git-path` 才找得到。
		writeFileSync(join(linked, "README.md"), "已解决\n");
		wt.git(linked, ["add", "README.md"], false);
		expect(wt.git(linked, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length, "前置条件：索引已无 unmerged").toBe(0);
		const record = wt.createWorktree({ root: linked, taskId: "t-gitfile", allowDirty: true });
		writeFileSync(join(record.path, "README.md"), "隔离里的交付\n");
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `链接 checkout 的 MERGE_HEAD 也应拦下：${JSON.stringify(merged)}`).toBeTruthy();
		const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished merge"), `链接 checkout 的 MERGE_HEAD 应说明是未完成合并：${mergedReason}`).toBeTruthy();
		const gitPath = wt.git(linked, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim();
		// 链接 checkout 下 git 给的是绝对路径，不能再拼一次 root。
		const resolved = gitPath.startsWith("/") ? gitPath : join(linked, gitPath);
		expect(existsSync(resolved), `MERGE_HEAD 仍在原位（没被我们动过）：${resolved}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：git am 现场给 git am --abort，不给必失败的 rebase --abort", () => {
	const dir = freshRepo("wt-am");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-am" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 造一个打不上的补丁：side 分支改了 README，主目录也改了同一行。
		wt.git(dir, ["switch", "-qc", "side"], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		const patch = wt.git(dir, ["format-patch", "-1", "--stdout"], false).stdout;
		wt.git(dir, ["switch", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		writeFileSync(join(dir, "p.patch"), `${patch}\n`);
		const am = wt.git(dir, ["am", "p.patch"]);
		expect(!am.ok, `前置条件：git am 应打不上：${JSON.stringify(am)}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/applying"]).ok, "前置条件：应留下 rebase-apply").toBeTruthy();
		expect(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/applying"]).stdout.trim())), "前置条件：应留下 applying").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).ok || !existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).stdout.trim())), "前置条件：am 现场不该有 rebasing").toBeTruthy();
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const index = wt.git(dir, ["ls-files", "-s"]).stdout;
		const mergeHeadBefore = wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `am 现场应拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(/git am/.test(mergedReason), `reason 应说明 am 现场：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git am --abort"), `应给 git am --abort：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git rebase --abort"), `不能给必失败的 rebase --abort：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("Merging is not possible"), `不该把 git 的含糊报错透给用户：${mergedReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "am 现场的 HEAD 不该变").toBe(head);
		expect(wt.git(dir, ["ls-files", "-s"]).stdout, "am 现场的索引不该变").toBe(index);
		expect(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "MERGE_HEAD 状态不该变").toBe(mergeHeadBefore);
		// 照着提示真跑一次：这个提示必须能真收拾现场（并删掉测试构造用的临时补丁文件）。
		wt.git(dir, ["am", "--abort"], false);
		rmSync(join(dir, "p.patch"), { force: true });
		expect(!existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply"]).stdout.trim())), "提示的 git am --abort 应能清掉现场").toBeTruthy();
		const after = wt.mergeWorktree(record);
		expect(after.ok, `收拾现场后应能正常合并：${JSON.stringify(after)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：git rebase --apply 现场仍判 rebase，不被 am 判据误伤", () => {
	const dir = freshRepo("wt-rebase-apply");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-rebase-apply" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		wt.git(dir, ["switch", "-qc", "side"], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["rebase", "--apply", "side"]);
		expect(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).stdout.trim())), "前置条件：应留下 rebase-apply/rebasing").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `rebase --apply 现场应拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished rebase"), `应判成 rebase：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git rebase --abort"), `应给 git rebase --abort：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git am --abort"), `不该误报成 am：${mergedReason}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：revert 现场给 git revert --abort，不落回含糊的 unmerged", () => {
	const dir = freshRepo("wt-revert");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-revert" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 三个提交后回退中间那个：反向补丁打不上，留 REVERT_HEAD + unmerged。
		writeFileSync(join(dir, "f.txt"), "c1\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "c1"], false);
		writeFileSync(join(dir, "f.txt"), "c2\n");
		wt.git(dir, ["commit", "-qam", "c2"], false);
		writeFileSync(join(dir, "f.txt"), "c3\n");
		wt.git(dir, ["commit", "-qam", "c3"], false);
		wt.git(dir, ["revert", "--no-edit", "HEAD~1"]);
		expect(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "REVERT_HEAD"]).stdout.trim())), "前置条件：应留下 REVERT_HEAD").toBeTruthy();
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `revert 现场应拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished revert"), `应判成 revert：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git revert --abort"), `应给 git revert --abort：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git merge --abort"), `不该建议 merge --abort：${mergedReason}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：批量 cherry-pick --no-commit 清空冲突后仍按 sequencer 拦下", () => {
	const dir = freshRepo("wt-sequencer-pick");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-seq-pick" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 两个都从 main 切出的提交改同一行：批量 --no-commit 在第二笔冲突，且不写 CHERRY_PICK_HEAD。
		for (const [branch, text] of [["pick-a", "pick-a\n"], ["pick-b", "pick-b\n"]] as const) {
			wt.git(dir, ["switch", "-qc", branch], false);
			writeFileSync(join(dir, "README.md"), text);
			wt.git(dir, ["commit", "-qam", branch], false);
			wt.git(dir, ["switch", "-q", "main"], false);
		}
		wt.git(dir, ["cherry-pick", "--no-commit", "pick-a", "pick-b"]);
		const todoPath = join(dir, wt.git(dir, ["rev-parse", "--git-path", "sequencer/todo"]).stdout.trim());
		expect(wt.git(dir, ["status", "--porcelain"]).stdout.includes("UU README.md"), "前置：应停在 cherry-pick 冲突").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "前置：--no-commit 冲突时没有 CHERRY_PICK_HEAD").toBeTruthy();
		expect(existsSync(todoPath), "前置：应留下 sequencer/todo").toBeTruthy();
		expect(wt.pendingGitState(dir)?.kind, "冲突阶段就应按 sequencer 判成 cherry-pick").toBe("cherry-pick");

		// 恢复冲突文件后工作区干净，但 cherry-pick 仍在进行。
		wt.git(dir, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(dir, ["add", "README.md"], false);
		expect(wt.dirtyProjectFiles(dir).files.length, "前置：冲突恢复后项目文件应干净").toBe(0);
		expect(!wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "前置：干净阶段仍没有 CHERRY_PICK_HEAD").toBeTruthy();
		expect(existsSync(todoPath), "前置：sequencer/todo 仍在").toBeTruthy();
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `只剩 sequencer 的 cherry-pick 现场也必须拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished cherry-pick"), `应判成 cherry-pick：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git cherry-pick --abort"), `应给 cherry-pick --abort：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("git merge --abort"), `不该退化成 merge --abort：${mergedReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head && wt.dirtyProjectFiles(dir).files.length === 0, "拦下时主目录不应被改动").toBeTruthy();
		wt.git(dir, ["cherry-pick", "--abort"], false);
		expect(!existsSync(todoPath), "提示的 git cherry-pick --abort 应能清掉 sequencer").toBeTruthy();
		const after = wt.mergeWorktree(record);
		expect(after.ok, `收拾现场后应能正常合并：${JSON.stringify(after)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：批量 revert 只剩 sequencer 时仍判 revert 并给 revert --abort", () => {
	const dir = freshRepo("wt-sequencer-revert");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-seq-revert" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 顺序提交 c1/c2 后回到 base 批量回退：第二笔冲突，--no-commit 留下 sequencer。
		wt.git(dir, ["switch", "-qc", "rev-c1"], false);
		writeFileSync(join(dir, "README.md"), "rev-c1\n");
		wt.git(dir, ["commit", "-qam", "rev-c1"], false);
		wt.git(dir, ["switch", "-qc", "rev-c2"], false);
		writeFileSync(join(dir, "README.md"), "rev-c2\n");
		wt.git(dir, ["commit", "-qam", "rev-c2"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		wt.git(dir, ["revert", "--no-commit", "rev-c1", "rev-c2"]);
		expect(wt.git(dir, ["status", "--porcelain"]).stdout.includes("UU README.md"), "前置：应停在 revert 冲突").toBeTruthy();
		wt.git(dir, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(dir, ["add", "README.md"], false);
		// 模拟 sequencer 独立于单条标记的阶段：清掉 REVERT_HEAD 后只看队列。
		wt.git(dir, ["update-ref", "-d", "REVERT_HEAD"], false);
		const todoPath = join(dir, wt.git(dir, ["rev-parse", "--git-path", "sequencer/todo"]).stdout.trim());
		expect(wt.dirtyProjectFiles(dir).files.length, "前置：冲突恢复后项目文件应干净").toBe(0);
		expect(!wt.git(dir, ["rev-parse", "--verify", "REVERT_HEAD"]).ok, "前置：单条标记已不在").toBeTruthy();
		expect(existsSync(todoPath), "前置：sequencer/todo 仍在").toBeTruthy();
		expect(wt.pendingGitState(dir)?.kind, "只剩 sequencer 也应判成 revert").toBe("revert");
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `只剩 sequencer 的 revert 现场也必须拦下：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("has an unfinished revert"), `应判成 revert：${mergedReason}`).toBeTruthy();
		expect(mergedReason.includes("git revert --abort"), `应给 git revert --abort：${mergedReason}`).toBeTruthy();
		wt.git(dir, ["revert", "--abort"], false);
		expect(!existsSync(todoPath), "提示的 git revert --abort 应能清掉 sequencer").toBeTruthy();
		const after = wt.mergeWorktree(record);
		expect(after.ok, `收拾现场后应能正常合并：${JSON.stringify(after)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：linked worktree 内的 sequencer 也能识别", () => {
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
		expect(wt.git(linked.path, ["status", "--porcelain"]).stdout.trim(), "前置：linked worktree 工作区应干净").toBe("");
		expect(wt.pendingGitState(linked.path)?.kind, "应通过 worktree 私有 gitdir 找到 sequencer/todo").toBe("cherry-pick");
		wt.git(linked.path, ["cherry-pick", "--abort"], false);
		expect(wt.pendingGitState(linked.path), "abort 后 sequencer 现场应消失").toBe(undefined);
	} finally {
		if (linked) wt.removeWorktree(linked, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：本次冲突时如实说明隔离目录已提交 steward 提交", () => {
	const dir = freshRepo("wt-iso-commit");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-iso" });
		// 隔离目录留未提交改动：mergeWorktree 会先 add + commit 到隔离分支。
		writeFileSync(join(record.path, "README.md"), "隔离里的改法\n");
		const before = wt.git(record.path, ["rev-parse", "HEAD"]).stdout;
		expect(wt.isDirty(record.path), "前置条件：隔离目录应有未提交改动").toBeTruthy();
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "main"], false);
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `冲突应报失败：${JSON.stringify(merged)}`).toBeTruthy();
	const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("the changes were committed in the isolation directory as steward: t-iso (not merged)"), `文案要如实说已提交：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("nothing was changed in the isolation directory"), `不能再写「没有动隔离目录」：${mergedReason}`).toBeTruthy();
		expect(!mergedReason.includes("no new commit was created"), `本次确实产生了新提交：${mergedReason}`).toBeTruthy();
		const after = wt.git(record.path, ["rev-parse", "HEAD"]).stdout;
		expect(after, "隔离分支应多出一条提交").not.toBe(before);
		expect(wt.git(record.path, ["rev-list", "--count", `${before}..HEAD`]).stdout, "隔离分支应正好多一条提交").toBe("1");
		const subject = wt.git(record.path, ["log", "-1", "--format=%s"]).stdout;
		expect(subject, `提交说明应是 steward: t-iso：${subject}`).toBe("steward: t-iso");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：拒绝错分支合并，建树重试保留原 checkout", async () => {
	const dir = freshRepo("wt-wrong-branch");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-branch" });
		writeFileSync(join(record.path, "README.md"), "留在隔离目录\n");
		wt.git(dir, ["switch", "-c", "other"], false);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, "必须先回到登记的基线分支").toBeTruthy();
		const mergedReason = refusedReason(merged, "合并应被拒绝");
		expect(mergedReason.includes("main"), `拒绝原因要点名基线分支：${mergedReason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "其它分支的 HEAD 应保持原样").toBe(head);
		expect(wt.isDirty(record.path), "拒绝时也不能在任务目录自动提交").toBeTruthy();
		let refused = false;
		try { wt.createWorktree({ root: dir, taskId: "t-branch" }); } catch { refused = true; }
		expect(refused && readFileSync(join(record.path, "README.md"), "utf8") === "留在隔离目录\n", "重试不能删除同名 checkout").toBeTruthy();

		// add 失败（hook 退出非零 / 磁盘满）时目录、登记、分支可能都已落地：必须回滚，
		// 否则同一 taskId 的重试永远被挡（R-12）。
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
			expect(addError, "hook 失败时应向调用方报错").not.toBe(undefined);
			expect(!existsSync(failPath), `失败后不得留下 worktree 目录：${failPath}`).toBeTruthy();
			expect(!wt.git(rollbackDir, ["show-ref", "--verify", "--quiet", `refs/heads/${failBranch}`]).ok, `失败后不得留下挡路分支：${failBranch}`).toBeTruthy();
			rmSync(hook, { force: true });
			const retried = wt.createWorktree({ root: rollbackDir, taskId: failId });
			expect(existsSync(retried.path), "回滚后同一 taskId 重试应成功").toBeTruthy();
			wt.removeWorktree(retried, { force: true });

			// 只剩分支的残留：失败回滚一并清掉，不抛 branch already exists。
			const staleId = "t-stale-branch";
			const staleBranch = wt.worktreeBranch(staleId);
			wt.git(rollbackDir, ["branch", staleBranch, "HEAD"], false);
			let firstStale;
			try {
				wt.createWorktree({ root: rollbackDir, taskId: staleId });
			} catch (caught) {
				firstStale = caught;
			}
			expect(firstStale, "stale 分支挡路时应报错").not.toBe(undefined);
			expect(!wt.git(rollbackDir, ["show-ref", "--verify", "--quiet", `refs/heads/${staleBranch}`]).ok, "stale 且无产出的分支应在失败回滚时删掉").toBeTruthy();
			const staleRec = wt.createWorktree({ root: rollbackDir, taskId: staleId });
			expect(existsSync(staleRec.path), "清掉 stale 分支后重试应成功").toBeTruthy();
			wt.removeWorktree(staleRec, { force: true });

			// 建树期间的 git 子进程不能攥着 state 锁：否则另一前台会话结单时
			// acquireProjectLock(timeout:0) 立刻抛 ProjectBusyError，用户看到的是「请稍后重试」（R-22）。
			const lockfreeDir = freshRepo("wt-lockfree");
			const probeOut = `${lockfreeDir}-lockfree-probe`;
			const lockHook = join(lockfreeDir, ".git", "hooks", "post-checkout");
			try {
				// post-checkout 正好落在「建树中途」：让另一个进程趁这个窗口去抢 state 锁，结果写进 probeOut。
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
				expect(existsSync(lockfreeRec.path), "建树本身应成功").toBeTruthy();
				const probe = existsSync(probeOut) ? readFileSync(probeOut, "utf8") : "missing";
				expect(probe, `建树期间不得占着 state 锁，另一个进程拿到的是 ${probe}`).toBe("free");
				expect(wt.loadWorktrees(lockfreeDir).length, "登记仍应落盘").toBe(1);
				wt.removeWorktree(lockfreeRec, { force: true });
			} finally {
				rmSync(lockfreeDir, { recursive: true, force: true });
				rmSync(probeOut, { force: true });
			}

			// 同 taskId 并发建树：只能有一个成功，另一个必须被「已有待验收 worktree」挡住（锁外建树也不得削弱互斥）。
			const raceDir = freshRepo("wt-race");
			try {
				/** 建树探针的 stdout 回执（`create-worktree.probe.ts` 约定）。 */
				type RaceOut = { ok: true; path: string } | { ok: false; message: string };
				const run = (): Promise<RaceOut> => probeJson<RaceOut>(spawnCreateWorktreeProbe(raceDir, "t-race"));
				const results = await Promise.all([run(), run()]);
				const winners = results.filter((r): r is { ok: true; path: string } => r.ok);
				const loser = results.find((r): r is { ok: false; message: string } => !r.ok);
				expect(winners.length, `同 taskId 并发建树只能成功一个：${JSON.stringify(results)}`).toBe(1);
				if (!loser) throw new Error(`并发建树必须有一方落败：${JSON.stringify(results)}`);
				expect(loser.message.includes("already awaiting review"), `落败方必须报已有待验收 worktree：${loser.message}`).toBeTruthy();
				const winner = winners[0];
				if (!winner) throw new Error(`并发建树必须有一方成功：${JSON.stringify(results)}`);
				expect(existsSync(winner.path), "落败方不得删掉赢家刚建好的 checkout").toBeTruthy();
				const raceRecord = wt.loadWorktrees(raceDir)[0];
				if (!raceRecord) throw new Error("赢家的登记应落盘");
				wt.removeWorktree(raceRecord, { force: true });
			} finally {
				rmSync(raceDir, { recursive: true, force: true });
			}

			// 占位文件的生命周期：持有者活着就挡住并点出 .claim 路径；持有者被 kill 留下的死 pid 不能永久占住 taskId。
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
				// 空内容 = 持有者刚 `open(wx)` 还没写 pid：宽限窗口内一律当活占位，既不能抢也不能删。
				writeFileSync(claimPath, "");
				const emptyBlocked = blockedBy("t-claim");
				expect(emptyBlocked.includes("already awaiting review") && emptyBlocked.includes(".claim"), `空内容的活占位必须挡住：${emptyBlocked || "（没报错）"}`).toBeTruthy();
				expect(existsSync(claimPath), "输方不得删掉别人的占位文件").toBeTruthy();
				writeFileSync(claimPath, String(process.pid));
				const blocked = blockedBy("t-claim");
				expect(blocked.includes("already awaiting review") && blocked.includes(".claim"), `活着的持有者必须挡住并在报错里点出占位文件：${blocked || "（没报错）"}`).toBeTruthy();
				const dying = spawn(process.execPath, ["-e", ""]);
				const deadPid = dying.pid;
				await new Promise((resolve) => dying.on("close", resolve));
				writeFileSync(claimPath, String(deadPid));
				const rebuilt = wt.createWorktree({ root: claimDir, taskId: "t-claim" });
				expect(existsSync(rebuilt.path), "陈旧占位（死 pid）不得永久占住 taskId，应能重新建树").toBeTruthy();
				// 占位文件是建树期的临时件，扫盘兜底不得把它当孤儿目录收成幽灵记录。
				writeFileSync(claimPath, String(process.pid));
				const listed = wt.loadWorktrees(claimDir);
				expect(!listed.some((record) => record.taskId === "t-claim.claim" || record.path.endsWith(".claim")), `扫盘不得收录 .claim：${listed.map((record) => record.taskId).join(",")}`).toBeTruthy();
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
