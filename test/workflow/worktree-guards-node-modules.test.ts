import { expect, it } from "vitest";
import { bossBashGuard } from "../../src/extension/steward.ts";
import * as __load1 from "../../src/rack/worktree-guard.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, } from "./_worktree-fixture.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";


import * as __load0 from "../../src/project/paths.ts";
import { stewardPaths } from "../../src/project/paths.ts";

import * as runtimeModule from "../../src/workflow/runtime.ts";

it("worktree：命名团队分支归属识别（清理删分支、兜底扫盘不记空串）", async () => {
	const { createTeamDir } = __load0;
	const dir = freshRepo("wt-named-team");
	createTeamDir(dir, "alpha");
	const state = join(dir, ".pi/steward/teams/alpha");
	try {
		// 1) Normal cleanup: the named team's temp branch must be deleted along with the dir, otherwise rebuilding the same taskId hits `branch already exists`.
		const first = wt.createWorktree({ root: dir, taskId: "t-named", teamName: "alpha" });
		expect(first.branch, `命名团队分支名不符：${first.branch}`).toBe("steward-team/alpha/t-named");
		const cleaned = wt.removeWorktree(first, { force: true, teamName: "alpha" });
		expect(cleaned.ok, `命名团队 worktree 应能清理：${cleaned.reason}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${first.branch}`]).ok, "清理后命名团队临时分支必须删除（残留会让同 taskId 重撞 branch already exists）").toBeTruthy();
		const rebuilt = wt.createWorktree({ root: dir, taskId: "t-named", teamName: "alpha" });
		expect(rebuilt.branch === first.branch && existsSync(rebuilt.path), `同 taskId 应能重建：${rebuilt.branch}`).toBeTruthy();
		wt.removeWorktree(rebuilt, { force: true, teamName: "alpha" });

		// 2) Disk-sweep fallback: after the index is lost and the dir leaves git's registry (renamed), the named-team branch should still be recognised instead of coming back empty.
		const scanned = wt.createWorktree({ root: dir, taskId: "t-named-scan", teamName: "alpha" });
		const expectedBranch = scanned.branch;
		rmSync(join(state, "worktree-index", "t-named-scan.json"), { force: true });
		const movedPath = join(state, "worktrees", "t-named-orphan");
		renameSync(scanned.path, movedPath);
		const listed = wt.loadWorktrees(dir, "alpha");
		const orphan = listed.find((record) => record.taskId === "t-named-orphan");
		expect(orphan, `兜底扫盘应收录改名后的目录：${JSON.stringify(listed)}`).toBeTruthy();
		if (!orphan) throw new Error(`兜底扫盘未收录改名后的目录：${JSON.stringify(listed)}`);
		expect(orphan.branch, `兜底扫盘应识别命名团队分支（旧实现只认 steward/ 会记成空串）：${JSON.stringify(orphan)}`).toBe(expectedBranch);
		// Wrap-up: the old registration from the rename that never happened is now a stale entry, so prune it and then delete the branch (the real drop path was already verified above).
		wt.git(dir, ["worktree", "prune"]);
		rmSync(movedPath, { recursive: true, force: true });
		wt.git(dir, ["branch", "-D", expectedBranch], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：分支归属缺省按默认团队，清理绝不波及其他团队", async () => {
	const { createTeamDir } = __load0;
	const { isWorktreeBranch } = wt;
	// 1) Default semantics: without teamName only the default-team prefix counts, never every named-team branch as our own temp branch.
	expect(isWorktreeBranch("steward/t-x"), "缺省应识别默认团队临时分支").toBeTruthy();
	expect(!isWorktreeBranch("steward-team/alpha/t-x"), "缺省（无团队上下文）不得把命名团队分支当成自己的临时分支").toBeTruthy();
	expect(isWorktreeBranch("steward-team/alpha/t-x", "alpha"), "显式 alpha 应识别 alpha 分支").toBeTruthy();
	expect(!isWorktreeBranch("steward-team/beta/t-x", "alpha"), "显式 alpha 不得跨团队识别").toBeTruthy();
	expect(!isWorktreeBranch("steward/t-x", "alpha"), "显式 alpha 不得识别默认团队分支").toBeTruthy();
	expect(!isWorktreeBranch("user-feature"), "普通用户分支永远不算临时分支").toBeTruthy();

	const dir = freshRepo("wt-cross-team");
	createTeamDir(dir, "alpha");
	createTeamDir(dir, "beta");
	try {
		const alpha = wt.createWorktree({ root: dir, taskId: "t-shared", teamName: "alpha" });
		const beta = wt.createWorktree({ root: dir, taskId: "t-shared", teamName: "beta" });
		const hasBranch = (branch: string) => wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;

		// 2) Cleanup with an explicit teamName deletes only this team's branch; a same-named checkout/branch of another team stays as it is.
		const cleanedAlpha = wt.removeWorktree(alpha, { force: true, teamName: "alpha" });
		expect(cleanedAlpha.ok, `显式 alpha 清理应成功：${cleanedAlpha.reason}`).toBeTruthy();
		expect(!hasBranch(alpha.branch), "显式 alpha 清理应删除 alpha 分支").toBeTruthy();
		expect(existsSync(beta.path) && hasBranch(beta.branch), "显式 alpha 清理绝不能动 beta 的目录与分支").toBeTruthy();

		// 3) Cleanup without teamName: dirs are still deleted, but under default-team semantics named-team branches must not be deleted.
		const cleanedBeta = wt.removeWorktree(beta, { force: true });
		expect(cleanedBeta.ok, `无 teamName 清理应成功：${cleanedBeta.reason}`).toBeTruthy();
		expect(!existsSync(beta.path), "无 teamName 清理仍应移除 checkout 目录").toBeTruthy();
		expect(hasBranch(beta.branch), "无 teamName（缺省默认团队语义）绝不能删命名团队分支，缺少归属就不猜").toBeTruthy();
		wt.git(dir, ["branch", "-D", beta.branch], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree 守卫：write/edit 禁写 node_modules，日常合法命令不误杀", async () => {
	const { checkWorktreeToolCall } = __load1;
	const wtCwd = "/repo/.pi/steward/worktrees/t-guard-1";
	for (const toolName of ["write", "edit"]) {
		expect(checkWorktreeToolCall({ toolName, input: { path: "node_modules/pkg/index.js" } }, wtCwd, { isolated: true })?.block, `${toolName} 相对路径写 node_modules 应拦截`).toBe(true);
		expect(checkWorktreeToolCall({ toolName, input: { path: `${wtCwd}/node_modules/@scope/a/index.js` } }, wtCwd, { isolated: true })?.block, `${toolName} 绝对路径写 worktree node_modules 应拦截`).toBe(true);
		expect(checkWorktreeToolCall({ toolName, input: { path: `${wtCwd}/node_modules/pkg/a.js` } }, "/repo", { isolated: false })?.block, `从主仓 ${toolName} 跨目录写 worktree node_modules 也应拦截`).toBe(true);
		expect(checkWorktreeToolCall({ toolName, input: { path: "/tmp/scratch/node_modules/a.js" } }, wtCwd, { isolated: true }), `${toolName} 写 /tmp 下的临时 node_modules 应放行`).toBe(undefined);
		expect(checkWorktreeToolCall({ toolName, input: { path: "src/index.ts" } }, wtCwd, { isolated: true }), `${toolName} 正常业务文件应放行`).toBe(undefined);
	}
	// Everyday legal commands (find excluding node_modules, sed replacing a literal, rg searching source, node -e writing /tmp) must not be killed by mistake.
	for (const cmd of [
		'find . -name node_modules -prune -o -name "*.ts" -exec wc -l {} +',
		'sed -i "s/node_modules/vendor/g" src/config.ts',
		'git clean -fd -e node_modules',
		'rg ">>node_modules" src/rack/worktree-guard.ts',
		'node -e "const fs = require(\'fs\'); fs.writeFileSync(\'/tmp/list.txt\', \'node_modules\')"',
	]) {
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, wtCwd, { isolated: true }), `合法命令不得误杀：${cmd}`).toBe(undefined);
	}
});

it("worktree 守卫：隔离会话硬拦 write/edit 越界写主仓或其他 worktree，放行本目录、/tmp 与共享 patches", async () => {
	const {
		checkWorktreeToolCall,
		WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	} = __load1;
	const wtCwd = "/repo/.pi/steward/teams/1205/worktrees/t-guard-self";
	for (const toolName of ["write", "edit"]) {
		// Out-of-bounds writes to main-repo source/docs, relative hops back, the state ledger and other worktrees must all be blocked.
		for (const badPath of [
			"/repo/README.md",
			"/repo/src/rack/host.ts",
			"../../../../../../README.md",
			"../../../../../../src/index.ts",
			"../../../../team.json",
			"/repo/.pi/steward/teams/1205/team.json",
			"/repo/.pi/steward/teams/1205/worktrees/t-other/src/a.ts",
		]) {
			const res = checkWorktreeToolCall({ toolName, input: { path: badPath } }, wtCwd, { isolated: true });
			expect(res?.block === true && res.reason === WORKTREE_OUTSIDE_WRITE_BLOCK_REASON, `${toolName} 越界写 ${badPath} 必须拦截：${JSON.stringify(res)}`).toBeTruthy();
		}
		// Files inside this worktree, /tmp scratch files, the project's .pi/steward/tmp and the shared patches archive outside worktrees are allowed.
		for (const okPath of [
			"src/rack/host.ts",
			`${wtCwd}/README.md`,
			"/tmp/my-fix.patch",
			"/repo/.pi/steward/tmp/check.log",
			"/repo/.pi/steward/teams/1205/patches/t-guard-self/fix.diff",
		]) {
			const res = checkWorktreeToolCall({ toolName, input: { path: okPath } }, wtCwd, { isolated: true });
			expect(res, `${toolName} 合法路径 ${okPath} 不应被误拦：${JSON.stringify(res)}`).toBe(undefined);
		}
		// A non-isolated main-repo session may write main-repo files as usual.
		expect(checkWorktreeToolCall({ toolName, input: { path: "/repo/README.md" } }, "/repo", { isolated: false }), `非隔离主仓会话 ${toolName} 写主仓应放行`).toBe(undefined);
	}
});

it("依赖断链防护：非隔离会话也拦整目录 node_modules 软链到 /tmp、/tmp pnpm 自动注入防重装、断链自检秒报并拒投影", async () => {
	const {
		checkWorktreeToolCall,
		rewriteWorktreeBashEnv,
		WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	} = __load1;

	// 1) A non-isolated session (say a main-repo reviewer) symlinking the whole main-repo node_modules into /tmp must also be blocked.
	const nonIsoLink = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "ln -s /repo/node_modules /tmp/steward-check-123/node_modules" } },
		"/repo",
	);
	expect(nonIsoLink?.block === true && nonIsoLink.reason === WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON, `非隔离会话整目录软链到 /tmp 也必须硬拦：${JSON.stringify(nonIsoLink)}`).toBeTruthy();

	// 2) When a /tmp verification script calls pnpm, a non-isolated session also gets pnpm_config_verify_deps_before_run=false injected.
	const tmpPnpm = { toolName: "bash", input: { command: "cd /tmp/steward-check-123 && pnpm typecheck" } };
	expect(rewriteWorktreeBashEnv(tmpPnpm, "/repo"), "/tmp 下调用 pnpm 必须自动注入防隐式重装环境变量").toBe(true);
	expect(tmpPnpm.input.command.startsWith("export pnpm_config_verify_deps_before_run=false\n"), `注入前缀应正确：${tmpPnpm.input.command}`).toBeTruthy();

	// 3) Simulate .pnpm/node_modules/@types/node pointing at a deleted /tmp dir: the broken-link self-check and the projection guard must catch it at once.
	const dir = freshRepo("wt-broken-pnpm");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore node_modules"], false);
		const mainNm = join(dir, "node_modules");
		const hoistedTypes = join(mainNm, ".pnpm", "node_modules", "@types");
		mkdirSync(join(mainNm, "typescript"), { recursive: true });
		writeFileSync(join(mainNm, "typescript", "index.js"), "module.exports = 1;\n");
		mkdirSync(hoistedTypes, { recursive: true });
		symlinkSync("/tmp/steward-check-deleted/tree/node_modules/.pnpm/@types+node@26.6.6/node_modules/@types/node", join(hoistedTypes, "node"), "dir");

		const scanWt = wt.findBrokenNodeModulesSymlinks(mainNm, 5);
		expect(
			scanWt.total === 1 && scanWt.samples[0]?.target.includes("/tmp/steward-check-deleted"),
			`worktree 扫描应检出 .pnpm 断链：${JSON.stringify(scanWt)}`,
		).toBeTruthy();

		const created = wt.createWorktree({ root: dir, taskId: "t-broken-pnpm" });
		try {
			expect(!existsSync(join(created.path, "node_modules")), "主仓 .pnpm/node_modules 断链时不得静默投影破损依赖树").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：主目录有未提交项目改动时默认拒绝 mergeWorktree（含无关文件），且不污染 worktree 提交", () => {
	const dir = freshRepo("wt-dirty-main-merge");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-dirty-main" });
		writeFileSync(join(record.path, "feature.txt"), "隔离交付\n");
		// The main dir changed unrelated files (a native git merge --no-ff would silently succeed and rewrite HEAD): this must be stopped first.
		writeFileSync(join(dir, "unrelated.txt"), "主目录未提交改动\n");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		expect(!merged.ok, `主目录脏态应默认拒绝合并：${JSON.stringify(merged)}`).toBeTruthy();
		expect(merged.reason?.includes("has uncommitted changes") && merged.reason?.includes("unrelated.txt"), `应点名主目录脏文件：${merged.reason}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "拒绝后主目录 HEAD 不应移动").toBe(head);
		expect(wt.git(record.path, ["status", "--porcelain"]).stdout.includes("feature.txt"), "拒绝应在隔离目录自动提交之前发生").toBeTruthy();
		// After cleaning the main dir, a retry should merge smoothly.
		rmSync(join(dir, "unrelated.txt"), { force: true });
		const retried = wt.mergeWorktree(record);
		expect(retried.ok, `清理主目录后应可正常合并：${JSON.stringify(retried)}`).toBeTruthy();
		wt.removeWorktree(record, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A hand-written stand-in for `Promise.withResolvers` (tsconfig's lib lacks es2024). */
const withResolvers = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

it("worktree：活跃 mainWriter 写主目录期间禁止并发 mergeWorktree，且主目录脏态开隔离 worktree 发出告警", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-mainwriter-merge-guard");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }, { name: "w2", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const warnings: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: (msg) => {
			warnings.push(msg);
		},
	});
	const entered = withResolvers<void>();
	const release = withResolvers<void>();
	try {
		runtime.pool.runTask = async (name) => {
			if (name === "w1") {
				entered.resolve();
				await release.promise;
				return { status: "done", text: "main done" };
			}
			const dirNow = runtime.pool.memberDir(name);
			if (dirNow) writeFileSync(join(dirNow, "iso.txt"), "isolated work\n");
			return { status: "done", text: "iso done" };
		};
		// 1) w1's single write occupies the main dir and leaves one uncommitted change there.
		await runtime.talk("w1", "solo main work");
		await entered.promise;
		writeFileSync(join(dir, "wip-main.txt"), "uncommitted main edit\n");

		// 2) w2 takes isolate: true and builds an isolated worktree: the dirty main dir should raise an explicit warning that the uncommitted changes were not carried over.
		const iso = await runtime.createTask("w2", "isolated work", "boss", undefined, { isolate: true });
		await new Promise((resolve) => setTimeout(resolve, 150));
		const deadline = Date.now() + 3000;
		while (runtime.tracker.get("w2")?.state === "running" && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(warnings.some((w) => w.includes("wip-main.txt") && w.includes("does not include them")), `主目录脏态切隔离 worktree 应发告警：${JSON.stringify(warnings)}`).toBeTruthy();

		// 3) w1 is still writing in the main dir: merging w2's isolated worktree must now be blocked by the active mainWriter guard.
		const blockedMerge = runtime.mergeWorktree(iso.taskId);
		expect(!blockedMerge.ok && blockedMerge.message.includes("w1") && blockedMerge.message.includes("in the main directory"), `活跃 mainWriter 应拦下合并：${blockedMerge.message}`).toBeTruthy();

		// 4) After releasing w1 and cleaning the main dir's uncommitted changes, the merge should succeed.
		release.resolve();
		await runtime.settlePending(3000);
		rmSync(join(dir, "wip-main.txt"), { force: true });
		const okMerge = runtime.mergeWorktree(iso.taskId);
		expect(okMerge.ok, `mainWriter 收工且主目录干净后应可合并：${okMerge.message}`).toBeTruthy();
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：主目录停在 MERGE_HEAD 冲突态时拒绝新单写任务落入主目录，isolate 任务仍可正常隔离执行", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-merge-head-single-writer");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const notices: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (msg) => {
			notices.push(msg);
		},
	});
	try {
		// Create a MERGE_HEAD conflict state.
		wt.git(dir, ["checkout", "-q", "-b", "conflict-side"], false);
		writeFileSync(join(dir, "README.md"), "side\n");
		wt.git(dir, ["add", "README.md"], false);
		wt.git(dir, ["commit", "-q", "-m", "side"], false);
		wt.git(dir, ["checkout", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main\n");
		wt.git(dir, ["add", "README.md"], false);
		wt.git(dir, ["commit", "-q", "-m", "main"], false);
		wt.git(dir, ["merge", "conflict-side"]);
		expect(wt.pendingGitState(dir)?.kind, "前置：主目录应处于 MERGE_HEAD 状态").toBe("merge");

		let mainCalls = 0;
		let isoCalls = 0;
		runtime.pool.runTask = async (name) => {
			if (runtime.pool.memberDir(name)) isoCalls++;
			else mainCalls++;
			return { status: "done", text: "ok" };
		};

		// A single write into the main dir: must refuse and never run runTask.
		await runtime.talk("w1", "do single write");
		await runtime.settlePending(3000);
		expect(mainCalls, "MERGE_HEAD 冲突态下不得放行单写任务落入主目录").toBe(0);
		expect(notices.some((n) => n.includes("must not land there")), `应向 boss 报告单写被 MERGE_HEAD 拦下：${JSON.stringify(notices)}`).toBeTruthy();

		// An explicit isolate: true task is unaffected by the main-dir conflict and can still run inside an isolated worktree.
		const iso = await runtime.createTask("w1", "do isolated write", "boss", undefined, { isolate: true });
		await runtime.settlePending(3000);
		expect(isoCalls, "isolate 任务应仍在独立 worktree 中执行").toBe(1);
		if (runtime.worktreeOf(iso.taskId)) runtime.discardWorktree(iso.taskId, { force: true });
	} finally {
		wt.git(dir, ["merge", "--abort"]);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：node_modules 投影重定向 workspace 内部包、保留生成点目录、投影子包依赖且逐条跳过 .bin 断链", () => {
	const dir = freshRepo("wt-nm-monorepo");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		mkdirSync(join(dir, "packages/core"), { recursive: true });
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		writeFileSync(join(dir, "packages/core/package.json"), JSON.stringify({ name: "@mono/core", version: "1.0.0" }));
		writeFileSync(join(dir, "packages/core/index.js"), "export const ver = 'main-v1';\n");
		writeFileSync(join(dir, "packages/app/package.json"), JSON.stringify({ name: "@mono/app", version: "1.0.0" }));
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "monorepo layout"], false);

		const mainNm = join(dir, "node_modules");
		const extPkg = join(mainNm, ".pnpm/ext@1.0.0/node_modules/ext");
		mkdirSync(extPkg, { recursive: true });
		writeFileSync(join(extPkg, "index.js"), "export const ext = 1;\n");
		mkdirSync(join(mainNm, "@mono"), { recursive: true });
		mkdirSync(join(mainNm, ".bin"), { recursive: true });
		mkdirSync(join(mainNm, ".prisma/client"), { recursive: true });
		writeFileSync(join(mainNm, ".prisma/client/index.js"), "export const prisma = true;\n");
		writeFileSync(join(mainNm, ".package-lock.json"), "{}\n");
		writeFileSync(join(mainNm, ".bin/good-cli"), "#!/bin/sh\necho ok\n");

		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/ext@1.0.0/node_modules/ext", join(mainNm, "ext"), linkType);
		// A workspace:* internal package symlink pointing at the main repo's packages/core
		symlinkSync("../../packages/core", join(mainNm, "@mono/core"), linkType);
		// .bin holds an orphaned broken link: node_modules projection must not be abandoned wholesale because of it
		symlinkSync("../missing-cli/bin.js", join(mainNm, ".bin/dead-cli"));

		// The sub-package packages/app also has its own node_modules (external packages plus workspace internals)
		const appNm = join(dir, "packages/app/node_modules");
		mkdirSync(join(appNm, "@mono"), { recursive: true });
		symlinkSync("../../../node_modules/.pnpm/ext@1.0.0/node_modules/ext", join(appNm, "ext"), linkType);
		symlinkSync("../../../../packages/core", join(appNm, "@mono/core"), linkType);
		expect(existsSync(join(appNm, "@mono/core/index.js")), "前置：子包 workspace 软链应指向有效源码").toBeTruthy();

		const created = wt.createWorktree({ root: dir, taskId: "t-mono-nm", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			// 1) The orphaned .bin link only skips that entry; other deps and .bin/good-cli project normally
			expect(existsSync(join(wtNm, "ext/index.js")), "外部依赖应正常投影").toBeTruthy();
			expect(existsSync(join(wtNm, ".bin/good-cli")), "有效 .bin 条目应正常投影").toBeTruthy();
			let deadBinExists = true;
			try {
				lstatSync(join(wtNm, ".bin/dead-cli"));
			} catch {
				deadBinExists = false;
			}
			expect(!deadBinExists, "断链 .bin 条目应单独跳过").toBeTruthy();

			// 2) The generated .prisma dir is kept while the package-manager metadata .package-lock.json is excluded
			expect(readFileSync(join(wtNm, ".prisma/client/index.js"), "utf8").includes("prisma = true"), "生成点目录 .prisma 应被投影").toBeTruthy();
			expect(!existsSync(join(wtNm, ".package-lock.json")), "包管理器元数据 .package-lock.json 不应投影").toBeTruthy();

			// 3) A workspace:* internal package must redirect to the worktree's own packages/core, not the stale main-repo source
			writeFileSync(join(created.path, "packages/core/index.js"), "export const ver = 'worktree-v2';\n");
			expect(readFileSync(join(wtNm, "@mono/core/index.js"), "utf8").includes("worktree-v2"), "根 node_modules/@mono/core 必须指向 worktree 内修改后的源码").toBeTruthy();
			expect(readFileSync(join(created.path, "packages/app/node_modules/@mono/core/index.js"), "utf8").includes("worktree-v2"), "子包 packages/app/node_modules/@mono/core 也必须指向 worktree 内修改后的源码").toBeTruthy();
			expect(readFileSync(join(dir, "packages/core/index.js"), "utf8").includes("main-v1"), "主仓 packages/core 必须毫发无损").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：子目录启动的 worktree 优先按 .git 指针拦截越界写主仓/兄弟包，且软链根目录 create/load/merge 一致无重复", async () => {
	const { checkWorktreeToolCall, resolveWorktreeMainRoot } = __load1;
	const dir = freshRepo("wt-subdir-symlink");
	const symHost = freshRepo("wt-sym-host", false);
	try {
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		mkdirSync(join(dir, "packages/sibling"), { recursive: true });
		writeFileSync(join(dir, "package.json"), '{"name":"mono"}\n');
		writeFileSync(join(dir, "packages/app/index.ts"), "export const app = 1;\n");
		writeFileSync(join(dir, "packages/sibling/index.ts"), "export const sib = 1;\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "mono"], false);

		// 1) Building a worktree from the sub-dir packages/app: resolveWorktreeMainRoot must find the real root dir through the .git pointer, not packages/app!
		const appDir = join(dir, "packages/app");
		const subRec = wt.createWorktree({ root: appDir, taskId: "t-subdir-guard" });
		try {
			const resolvedMain = resolveWorktreeMainRoot(subRec.path);
			expect(resolvedMain, `应通过 .git 指针反推真实仓库根 ${subRec.root}，实际 ${resolvedMain}`).toBe(subRec.root);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(dir, "package.json") } }, subRec.path)?.block, "隔离 worktree 必须拦截越界改写主仓根 package.json").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "edit", input: { path: join(dir, "packages/sibling/index.ts") } }, subRec.path)?.block, "隔离 worktree 必须拦截越界改写兄弟包文件").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(subRec.path, "packages/app/index.ts") } }, subRec.path), "隔离 worktree 内正常写入应放行").toBe(undefined);
		} finally {
			wt.removeWorktree(subRec, { force: true });
		}

		// 2) Building a worktree through a symlink path pointing at the repo: the path should be normalised via realpathSync, loadWorktrees shows no duplicate and mergeWorktree passes as usual.
		const repoLink = join(symHost, "repo-link");
		symlinkSync(dir, repoLink);
		const symRec = wt.createWorktree({ root: repoLink, taskId: "t-sym-root" });
		try {
			const loaded = wt.loadWorktrees(repoLink);
			expect(loaded.length === 1 && loaded[0]?.taskId === "t-sym-root", `软链根目录 loadWorktrees 不得重复：${JSON.stringify(loaded)}`).toBeTruthy();
			writeFileSync(join(symRec.path, "README.md"), "from symlinked root\n");
			const merged = wt.mergeWorktree(symRec);
			expect(merged.ok, `软链根目录建出的 worktree 应可正常 merge：${JSON.stringify(merged)}`).toBeTruthy();
		} finally {
			wt.removeWorktree(symRec, { force: true });
		}
	} finally {
		rmSync(symHost, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：git rebase 冲突（detached HEAD）不得绕过 pendingGitState 守卫，必须拒绝单写落主目录", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-rebase-single-writer");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const notices: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (msg) => {
			notices.push(msg);
		},
	});
	try {
		wt.git(dir, ["checkout", "-q", "-b", "feat"], false);
		writeFileSync(join(dir, "README.md"), "feat edit\n");
		wt.git(dir, ["commit", "-qam", "feat"], false);
		wt.git(dir, ["checkout", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main edit\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["checkout", "-q", "feat"], false);
		wt.git(dir, ["rebase", "main"]);
		expect(wt.pendingGitState(dir)?.kind, "前置：主目录应处于 detached HEAD 的 rebase 冲突态").toBe("rebase");
		expect(wt.needsIsolation({ root: dir, hasWriter: false }).branch, "前置：rebase 冲突态下 branch 应为 undefined").toBe(undefined);

		let mainCalls = 0;
		runtime.pool.runTask = async () => {
			mainCalls++;
			return { status: "done", text: "ok" };
		};
		await runtime.talk("w1", "edit during rebase");
		await runtime.settlePending(3000);
		expect(mainCalls, "git rebase detached HEAD 冲突态下绝不能放行单写落主目录").toBe(0);
		expect(notices.some((n) => n.includes("rebase") && n.includes("must not land there")), `应明确报告 rebase 现场拦截单写：${JSON.stringify(notices)}`).toBeTruthy();
	} finally {
		wt.git(dir, ["rebase", "--abort"]);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：残留 REBASE_HEAD（无 rebase 目录、工作区干净）不得误判为 rebase 现场", () => {
	const dir = freshRepo("wt-stale-rebase-head");
	try {
		// Fabricate leftover markers directly in a clean repo instead of depending on how a given Git version's `rebase --quit` cleans up.
		wt.git(dir, ["update-ref", "REBASE_HEAD", "HEAD"], false);
		expect(wt.git(dir, ["rev-parse", "--verify", "REBASE_HEAD"]).ok, "前置：应残留 REBASE_HEAD").toBeTruthy();
		expect(!existsSync(join(dir, ".git/rebase-merge")) && !existsSync(join(dir, ".git/rebase-apply")), "前置：不应有 rebase-merge/rebase-apply 目录").toBeTruthy();
		expect(wt.git(dir, ["status", "--porcelain"]).stdout.trim(), "前置：工作区应干净").toBe("");
		expect(!wt.git(dir, ["rebase", "--abort"]).ok, "前置：Git 应明确报 no rebase in progress").toBeTruthy();

		expect(wt.pendingGitState(dir), "残留 REBASE_HEAD 不应被判成 rebase 现场").toBe(undefined);
		expect(wt.needsIsolation({ root: dir, hasWriter: false }).branch, "干净主目录应识别分支并允许单写落主目录").toBe("main");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：node_modules 投影隔离可写点缓存、重映射 Windows .pnpm shim、支持自依赖与 3 层嵌套子包及根 .pnpm 断链全停", () => {
	// 1) rewriteCopiedBinShim rewrites the relative .pnpm paths in Windows .cmd/.ps1 and POSIX sh while keeping plain dependency/workspace relative paths
	const cmdShim =
		'@SET "NODE_PATH=%dp0%\\..\\.pnpm\\node_modules"\r\n"%dp0%\\..\\.pnpm\\typescript@5.9.3\\node_modules\\typescript\\bin\\tsc" %*\r\n"%~dp0..\\.pnpm\\vitest\\bin.js"\r\n"%dp0%\\..\\@mono\\core\\cli.js"';
	const rewrittenCmd = wt.rewriteCopiedBinShim(cmdShim, "C:\\repo\\node_modules\\.bin");
	expect(rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\node_modules") &&
			rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\typescript@5.9.3\\node_modules\\typescript\\bin\\tsc") &&
			rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\vitest\\bin.js"), `Windows .cmd shim 的 .pnpm 路径应重映射到主仓：${rewrittenCmd}`).toBeTruthy();
	expect(rewrittenCmd.includes("%dp0%\\..\\@mono\\core\\cli.js"), `指向普通包/workspace 包的相对路径应保持不变以指向 worktree：${rewrittenCmd}`).toBeTruthy();

	const ps1Shim = '& node "$basedir/../../../../node_modules/.pnpm/tsc/bin.js" $args';
	const rewrittenPs1 = wt.rewriteCopiedBinShim(ps1Shim, "C:\\repo\\packages\\app\\node_modules\\.bin");
	expect(rewrittenPs1.includes("C:\\repo\\node_modules\\.pnpm/tsc/bin.js") ||
			rewrittenPs1.includes("C:\\repo\\node_modules\\.pnpm\\tsc/bin.js"), `子包 .ps1 shim 应解析回主仓根 .pnpm：${rewrittenPs1}`).toBeTruthy();

	// 2) Writable-point caches (.vite/.cache/.turbo/.next/.nuxt) must not be symlinked back to the main repo; a 3-level nested sub-package and a root-package self-dependency (rel === "") should redirect correctly into the worktree
	const dir = freshRepo("wt-nm-iso-deep");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mono-root", version: "1.0.0" }));
		writeFileSync(join(dir, "index.js"), "export const rootVer = 'main-root';\n");
		mkdirSync(join(dir, "packages/scope/pkg"), { recursive: true });
		writeFileSync(join(dir, "packages/scope/pkg/package.json"), JSON.stringify({ name: "@scope/pkg", version: "1.0.0" }));
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "deep mono"], false);

		const mainNm = join(dir, "node_modules");
		const extPkg = join(mainNm, ".pnpm/ext@1.0.0/node_modules/ext");
		mkdirSync(extPkg, { recursive: true });
		writeFileSync(join(extPkg, "index.js"), "export const ext = 1;\n");
		mkdirSync(join(mainNm, ".prisma/client"), { recursive: true });
		writeFileSync(join(mainNm, ".prisma/client/index.js"), "export const p = 1;\n");
		for (const cacheDir of [".vite", ".cache", ".turbo", ".next", ".nuxt"]) {
			mkdirSync(join(mainNm, cacheDir), { recursive: true });
			writeFileSync(join(mainNm, cacheDir, "stamp.txt"), "main-cache\n");
		}
		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/ext@1.0.0/node_modules/ext", join(mainNm, "ext"), linkType);

		// A 3-level nested sub-package packages/scope/pkg: it depends on the external package ext plus the root package mono-root (rel === "")
		const deepNm = join(dir, "packages/scope/pkg/node_modules");
		mkdirSync(deepNm, { recursive: true });
		symlinkSync("../../../../node_modules/.pnpm/ext@1.0.0/node_modules/ext", join(deepNm, "ext"), linkType);
		symlinkSync("../../../..", join(deepNm, "mono-root"), linkType);
		expect(readFileSync(join(deepNm, "mono-root/index.js"), "utf8").includes("main-root"), "前置：子包自依赖指向主仓根").toBeTruthy();

		const created = wt.createWorktree({ root: dir, taskId: "t-deep-nm", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			expect(existsSync(join(wtNm, ".prisma/client/index.js")), ".prisma 生成目录应保留投影").toBeTruthy();
			for (const cacheDir of [".vite", ".cache", ".turbo", ".next", ".nuxt"]) {
				expect(!existsSync(join(wtNm, cacheDir)), `可写构建缓存 ${cacheDir} 绝不能软链回主仓`).toBeTruthy();
			}
			const wtDeepNm = join(created.path, "packages/scope/pkg/node_modules");
			expect(existsSync(join(wtDeepNm, "ext/index.js")), "3 层嵌套子包 packages/scope/pkg 应被发现并投影").toBeTruthy();
			writeFileSync(join(created.path, "index.js"), "export const rootVer = 'wt-root';\n");
			expect(readFileSync(join(wtDeepNm, "mono-root/index.js"), "utf8").includes("wt-root"), "根包自依赖（rel === ''）必须重定向到 worktree 根而非主仓").toBeTruthy();
			expect(readFileSync(join(dir, "index.js"), "utf8").includes("main-root"), "主仓根 index.js 必须不受影响").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}

		// 3) When the root repo's .pnpm/node_modules has a dangling symlink, refuse projection for the sub-packages as well
		mkdirSync(join(mainNm, ".pnpm/node_modules"), { recursive: true });
		symlinkSync("../missing-pkg", join(mainNm, ".pnpm/node_modules/broken-dep"), linkType);
		const createdBroken = wt.createWorktree({ root: dir, taskId: "t-broken-pnpm", owner: "w1", department: "core" });
		try {
			expect(!existsSync(join(createdBroken.path, "node_modules")), "根 .pnpm 断链时不得投影根 node_modules").toBeTruthy();
			expect(!existsSync(join(createdBroken.path, "packages/scope/pkg/node_modules")), "根 .pnpm 断链时必须连同子包一并中止投影").toBeTruthy();
		} finally {
			wt.removeWorktree(createdBroken, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("bossBashGuard: blocks foreground Boss from symlinking whole node_modules/.pnpm into scratch dirs while allowing safe commands", () => {
	// Whole-directory symlinks into .pi/steward/tmp/boss-verify or /tmp must be blocked
	for (const cmd of [
		"ln -s /repo/node_modules .pi/steward/tmp/boss-verify/node_modules",
		"ln -sfn $(pwd)/node_modules /tmp/verify/node_modules",
		"ln -s /repo/node_modules/.pnpm .pi/steward/tmp/verify/.pnpm",
		"ln -s -t .pi/steward/tmp/boss-verify /repo/node_modules",
	]) {
		const verdict = bossBashGuard({ toolName: "bash", input: { command: cmd } });
		expect(verdict?.block, `expected bossBashGuard to block: ${cmd}`).toBe(true);
		expect(verdict?.reason).toContain("Do not symlink the whole main-repo `node_modules`");
	}

	// Normal commands, package-level symlinks, and non-shell tools pass cleanly
	for (const cmd of [
		"pnpm install --frozen-lockfile",
		"pnpm check",
		"ln -s /repo/node_modules/vitest .pi/steward/tmp/verify/node_modules/vitest",
		"ln -s /repo/README.md /tmp/readme-link.md",
	]) {
		expect(bossBashGuard({ toolName: "bash", input: { command: cmd } }), `should allow: ${cmd}`).toBeUndefined();
	}
	expect(bossBashGuard({ toolName: "read", input: { path: "node_modules/foo" } })).toBeUndefined();
});
