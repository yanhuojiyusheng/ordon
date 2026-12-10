import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import * as hostModule from "../../src/rack/host.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load3 from "../../src/workflow/task-journal.ts";
import * as __load2 from "../../src/workflow/task-store.ts";
import type { UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	freshProject,
	freshRepo,
	internals,
	lastMessage,
	spawnBusyLockProbe,
	sseReply,
	stewardCommandDeps,
	startStubModel,
	waitForChildFile,
} from "./_worktree-fixture.ts";
import { type ChildProcess, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { dirname, join } from "node:path";


import * as __load1 from "../../src/project/paths.ts";
import { stewardPaths } from "../../src/project/paths.ts";

import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

/** 台账行（`writeTaskLedger` 的 Map value）。 */
type LedgerRow = UnifiedTaskRecord;

/** `send()` 回执里的 `tools` 是 `unknown`：投影成字符串数组再断言。 */
const toolNames = (status: Record<string, unknown>): string[] =>
	Array.isArray(status.tools) ? status.tools.filter((name): name is string => typeof name === "string") : [];

it("codemode：真 rack 默认全角色激活 codemode 且可运行脚本并守住只读边界，codemode=false 可关闭", async () => {
	const { dir } = freshProject("rack-codemode");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(dir, "hello.txt"), "hi\n", "utf8");
	const toolResults: string[] = [];
	const server = await startStubModel(async (request, response) => {
		const last = await lastMessage(request);
		const delta: Record<string, unknown> = last.role === "user" && last.text.includes("run-codemode")
			? {
					tool_calls: [{
						index: 0,
						id: "cm-1",
						type: "function",
						function: {
							name: "codemode",
							arguments: JSON.stringify({
								code: 'const files = await tools.ls({}); return JSON.stringify({ hasHello: files.includes("hello.txt"), hasWrite: "write" in tools, hasWait: "wait" in tools });',
							}),
						},
					}],
				}
			: (() => {
					toolResults.push(last.text);
					return { content: `DONE:${last.text}` };
				})();
		sseReply(response, "cm-probe", delta, "tool_calls" in delta ? "tool_calls" : "stop");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const poolOn = new hostModule.RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "s-on"), codemode: true });
	const poolOff = new hostModule.RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "s-off"), codemode: false });
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: server.baseUrl,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "cm-probe" }],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "cm-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;

		// 1. 默认开启：planner 拿到 codemode，脚本可调用 tools.ls，但拿不到 write 也拿不到 model-only 的 wait。
		poolOn.bindRole("p1", "planner");
		const rackOn = await poolOn.ensureMember("p1");
		const toolsOn = toolNames(await rackOn.send({ type: "status", name: "p1" }, 15_000));
		expect(toolsOn.includes("codemode"), `planner 应激活 codemode：${JSON.stringify(toolsOn)}`).toBeTruthy();
		expect(!toolsOn.includes("write") && !toolsOn.includes("bash"), `planner 仍保持纯只读：${JSON.stringify(toolsOn)}`).toBeTruthy();
		const outcome = await poolOn.runTask("p1", "run-codemode", 30_000);
		expect(outcome.status, `codemode 脚本任务应完成：${JSON.stringify(outcome)}`).toBe("done");
		const joined = toolResults.join("\n");
		expect(joined.includes('"hasHello":true'), `脚本应通过 tools.ls 看到 hello.txt：${joined}`).toBeTruthy();
		expect(joined.includes('"hasWrite":false'), `planner 的 codemode 不得暴露 write：${joined}`).toBeTruthy();
		expect(joined.includes('"hasWait":false'), `model-only 的 wait 不得暴露给 codemode 脚本：${joined}`).toBeTruthy();

		// 2. codemode: false 关闭：worker 不注册也不激活 codemode。
		poolOff.bindRole("w1", "worker");
		const rackOff = await poolOff.ensureMember("w1");
		const toolsOff = toolNames(await rackOff.send({ type: "status", name: "w1" }, 15_000));
		expect(!toolsOff.includes("codemode"), `codemode=false 时不应激活 codemode：${JSON.stringify(toolsOff)}`).toBeTruthy();
	} finally {
		await poolOn.shutdownAndWait();
		await poolOff.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：识别到被忽略的交付物时保留隔离目录与分支，回执点名可取回路径", async () => {
	const dir = freshRepo("wt-keep-ignored");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-keep" });
		// tracked 改动照旧合并；被忽略的交付物进不了提交，必须留着现场。
		writeFileSync(join(record.path, "README.md"), "隔离里改完\n");
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "交付报告\n");
		mkdirSync(join(record.path, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(record.path, "node_modules/pkg/index.js"), "依赖\n");
		const visible = wt.git(record.path, ["status", "--porcelain"]).stdout.trim();
		expect(visible, `测试前提：ignored 文件不进 status：${JSON.stringify(visible)}`).toBe("M README.md");

		const receipt = runtime.mergeWorktree("t-keep");
		expect(receipt.ok, `合并本身应成功：${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("the worktree and branch are cleaned up"), `有交付物时不能先清理再提示（boss 驳回点）：${receipt.message}`).toBeTruthy();
		expect(existsSync(record.path), `隔离目录必须保留，返回时还能操作：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes(record.path) && receipt.message.includes(record.branch), `回执要点名路径与分支：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("dist/report.txt"), `回执要点名交付物：${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("node_modules"), `依赖目录不该淹没回执：${receipt.message}`).toBeTruthy();
		// 交接的那一刻文件真的还在（不是「说过之后才被删」）。
		expect(existsSync(join(record.path, "dist/report.txt")), `合并返回时交付物必须仍可读取：${record.path}`).toBeTruthy();
		expect(readFileSync(join(record.path, "dist/report.txt"), "utf8"), "交付物内容应完好").toBe("交付报告\n");
		expect(readFileSync(join(dir, "README.md"), "utf8"), "tracked 改动仍应合并回主目录").toBe("隔离里改完\n");
		expect(!existsSync(join(dir, "dist")) && !existsSync(join(dir, "run.log")), "主目录不该凭空出现被忽略文件").toBeTruthy();

		// 取走前不带 force 的 drop 会保护未纳入提交的交付物；确认废弃须传 force: true。
		const safeBlocked = runtime.discardWorktree("t-keep");
		expect(!safeBlocked.ok && existsSync(record.path), `不带 force 不得误删保留的交付物现场：${safeBlocked.message}`).toBeTruthy();
		const dropped = runtime.discardWorktree("t-keep", { force: true });
		expect(dropped.ok, `显式强制丢弃应成功：${dropped.message}`).toBeTruthy();
		expect(!existsSync(record.path), "丢弃后目录应消失").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "丢弃后分支应删除").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：只有被忽略的交付物、没有 tracked 改动时同样保留现场并点名两份文件", async () => {
	const dir = freshRepo("wt-keep-ignored-only");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-keep-only" });
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "只交报告\n");
		writeFileSync(join(record.path, "run.log"), "只有日志\n");
		expect(wt.git(record.path, ["status", "--porcelain"]).stdout.trim(), "测试前提：没有 tracked 改动时 status 为空").toBe("");

		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const receipt = runtime.mergeWorktree("t-keep-only");
		expect(receipt.ok, `合并应成功：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("no new commit was created this time") && receipt.message.includes(mainHead), `零提交的保留现场回执也要说明 HEAD 未变：${receipt.message}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "零提交保留现场也不得移动 HEAD").toBe(mainHead);
		expect(existsSync(record.path), `没有任何 tracked 改动也必须保留交付物现场：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("dist/report.txt") && receipt.message.includes("run.log"), `回执要点名两份交付物：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes(record.path) && receipt.message.includes(record.branch), `回执要点名路径与分支：${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("the worktree and branch are cleaned up"), `此时不能清理：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("Move the files you need out, then retry merge") && receipt.message.includes('no-ff') && receipt.message.includes("force: true"), `保留现场回执要给出可执行的收尾：${receipt.message}`).toBeTruthy();
		expect(readFileSync(join(record.path, "dist/report.txt"), "utf8"), "交付物必须仍可读取").toBe("只交报告\n");
		expect(!existsSync(join(dir, "dist/report.txt")) && !existsSync(join(dir, "run.log")), "被忽略文件不该出现在主目录").toBeTruthy();

		expect(!runtime.discardWorktree("t-keep-only").ok && existsSync(record.path), "不带 force 不得误删被忽略交付物现场").toBeTruthy();
		const dropped = runtime.discardWorktree("t-keep-only", { force: true });
		expect(dropped.ok && !existsSync(record.path), `显式强制丢弃应成功：${dropped.message}`).toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：交付物检测失败不得当成「没有交付物」，也不静默清理", () => {
	// 纯判据：检测失败一律按「可能还有交付物」处理，只有 检测成功且真没有文件 才允许清理。
	expect(wt.shouldKeepWorktree({ ok: false, files: [] }), "检测失败必须保留现场").toBeTruthy();
	expect(wt.shouldKeepWorktree({ ok: false, files: ["dist/report.txt"] }), "检测失败且有候选也必须保留").toBeTruthy();
	expect(wt.shouldKeepWorktree({ ok: true, files: ["dist/report.txt"] }), "有交付物必须保留").toBeTruthy();
	expect(!wt.shouldKeepWorktree({ ok: true, files: [] }), "检测成功且确无交付物才清理").toBeTruthy();

	const dir = freshRepo("wt-detect-fail");
	let runtime;
	const exclude = join(dir, ".git/info/exclude");
	let saved = "";
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-detect-fail" });
		writeFileSync(join(record.path, "README.md"), "改完\n");
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "别删我\n");

		// 制造真实的检测失败：把 exclude 文件换成目录，`git ls-files --ignored` 直接 fatal。
		saved = readFileSync(exclude, "utf8");
		rmSync(exclude, { force: true });
		mkdirSync(exclude);
		const artifacts = wt.ignoredArtifacts(record.path);
		expect(artifacts.ok, `检测失败必须如实上报 ok:false，实际 ${JSON.stringify(artifacts)}`).toBe(false);
		expect(artifacts.files.length === 0 && artifacts.more === 0, `失败时不该伪造清单：${JSON.stringify(artifacts)}`).toBeTruthy();
		expect(wt.shouldKeepWorktree(artifacts), "检测失败的结论必须是「保留」").toBeTruthy();

		// 真跑一次合并：检测/状态读不出来时既不能报成功，也不能把现场清掉。
		const receipt = runtime.mergeWorktree("t-detect-fail");
		expect(!receipt.ok, `检测失败时不能报合并成功：${receipt.message}`).toBeTruthy();
		expect(existsSync(record.path) && existsSync(join(record.path, "dist/report.txt")), `现场必须保留：${receipt.message}`).toBeTruthy();
	} finally {
		runtime?.stop();
		if (saved) {
			rmSync(exclude, { recursive: true, force: true });
			writeFileSync(exclude, saved);
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：孤儿隔离目录可被识别并批量丢弃，/steward team clear --force 可连同隔离目录与暂停任务一并强制清理", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = __load0;
	const { worktreeArtifacts } = __load1;
	const dir = freshRepo("wt-clear-force");
	let runtime;
	try {
		const paths = stewardPaths(dir);
		// 1) 正常建一条 worktree + 一条非标准分支名的孤儿 git worktree（无索引）+ 一个未登记残留目录 + 一个损坏索引文件。
		const normal = wt.createWorktree({ root: dir, taskId: "t-normal" });
		const orphanPath = join(paths.root, "worktrees", "t-orphan-dir");
		wt.git(dir, ["worktree", "add", "-b", "steward/cleanup-fail", orphanPath, "HEAD"], false);
		const staleDir = join(paths.root, "worktrees", "t-unregistered");
		mkdirSync(staleDir, { recursive: true });
		writeFileSync(join(staleDir, "junk.txt"), "leftover\n");
		writeFileSync(join(paths.root, "worktree-index", "corrupt.json"), "{broken json");
		// 同时在主仓建一个非 steward/ 的用户分支，确认强制清理绝不误删它。
		wt.git(dir, ["branch", "user-feature"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const listed = runtime.worktreeList();
		expect(listed.some((r) => r.taskId === "t-normal"), "应列出正常 worktree").toBeTruthy();
		expect(listed.some((r) => r.taskId === "t-orphan-dir" && r.branch === "steward/cleanup-fail"), `应发现非标准分支孤儿 worktree：${JSON.stringify(listed)}`).toBeTruthy();
		expect(listed.some((r) => r.taskId === "t-unregistered"), `应发现未登记残留目录：${JSON.stringify(listed)}`).toBeTruthy();

		// 2) 不带 --force 的 /steward team clear 仍拒绝删除，并给出 drop --all 与 team clear --force 提示。
		const notes: string[] = [];
		let reset = false;
		await runStewardCommand(
			"team clear",
			stewardCommandDeps({ dir, runtime, notes, resetAll: () => { reset = true; } }),
		);
		expect(!reset && existsSync(normal.path) && existsSync(orphanPath), "普通 team clear 不应删除待验收隔离目录").toBeTruthy();
		expect(notes.at(-1)?.includes("/steward worktree drop --all") && notes.at(-1)?.includes("/steward team clear --force"), `普通 team clear 应给出批量丢弃与强制清理指引：${notes.at(-1)}`).toBeTruthy();

		// 3) /steward worktree drop --all 一次性清理所有隔离目录、steward/* 分支、残留目录与损坏索引。
		notes.length = 0;
		await runStewardCommand("worktree drop --all", stewardCommandDeps({ dir, runtime, notes }));
		expect(worktreeArtifacts(dir).length, `drop --all 后不应残留任何隔离产物：${JSON.stringify(worktreeArtifacts(dir))}`).toBe(0);
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", normal.branch]).ok, "正常 steward 分支应删除").toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/cleanup-fail"]).ok, "孤儿 steward/* 分支应删除").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-feature"]).ok, "非 steward/ 用户分支绝不能被删").toBeTruthy();

		// 4) 再建隔离目录并写一条暂停任务快照：/steward team clear --force 确认后应连同隔离目录与状态目录一并清干净。
		const again = wt.createWorktree({ root: dir, taskId: "t-force-clear" });
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [{ taskId: "t-force-clear", target: "w1", text: "paused", sessionId: "s-old", createdAt: Date.now() }] }));
		notes.length = 0;
		await runStewardCommand(
			"team clear --force",
			stewardCommandDeps({ dir, runtime, notes, resetAll: () => { reset = true; } }),
		);
		expect(reset, `team clear --force 应触发 resetAll：${notes.join(" | ")}`).toBeTruthy();
		expect(!existsSync(again.path) && !existsSync(paths.root), `team clear --force 应清理隔离目录与状态目录：${notes.join(" | ")}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", again.branch]).ok, "team clear --force 应一并删除 steward/* 分支").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-feature"]).ok, "team clear --force 仍不碰用户分支").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：loadWorktrees 单次调用只探测一次 Git 根与一次 worktree 列表", () => {
	const dir = freshRepo("wt-git-probe");
	const paths = stewardPaths(dir);
	try {
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const baseCommit = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const index = join(paths.root, "worktree-index");
		mkdirSync(index, { recursive: true });
		for (let i = 0; i < 20; i += 1) {
			const taskId = `t-git-probe-${i}`;
			writeFileSync(join(index, `${taskId}.json`), JSON.stringify({ taskId, base: "main", baseCommit, createdAt: 0 }));
		}
		const binDir = join(dir, ".git-probe-bin");
		const logPath = join(dir, ".git-probe.log");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "git"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$GIT_PROBE_LOG\"\nexec \"$GIT_PROBE_REAL\" \"$@\"\n");
		chmodSync(join(binDir, "git"), 0o755);
		writeFileSync(logPath, "");
		const previousPath = process.env.PATH;
		const previousLog = process.env.GIT_PROBE_LOG;
		const previousReal = process.env.GIT_PROBE_REAL;
		process.env.PATH = `${binDir}:${previousPath ?? ""}`;
		process.env.GIT_PROBE_LOG = logPath;
		process.env.GIT_PROBE_REAL = realGit;
		try {
			const records = wt.loadWorktrees(dir);
			const commands = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
			const rootProbes = commands.filter((line) => line === "rev-parse --show-toplevel").length;
			const listProbes = commands.filter((line) => line === "worktree list --porcelain -z").length;
			expect(rootProbes, `20 个索引也应只探测 1 次 Git 根，实际 ${rootProbes}：${commands.join(" | ")}`).toBe(1);
			expect(listProbes, `单次 loadWorktrees 应只枚举 1 次 worktree，实际 ${listProbes}：${commands.join(" | ")}`).toBe(1);
			expect(records.length, `应恢复全部 20 条索引：${records.length}`).toBe(20);
			expect(records.every((record) => record.stateRoot === dir), `索引应归属实际仓库根：${JSON.stringify({ actual: records[0]?.stateRoot, expected: dir })}`).toBeTruthy();
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			if (previousLog === undefined) delete process.env.GIT_PROBE_LOG;
			else process.env.GIT_PROBE_LOG = previousLog;
			if (previousReal === undefined) delete process.env.GIT_PROBE_REAL;
			else process.env.GIT_PROBE_REAL = previousReal;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：prune 安全清理无效/已合并/缺失目录与已合入孤儿分支，保留未提交、未合入与在途目录", async () => {
	const dir = freshRepo("wt-prune");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	// 1) 空 worktree（无任何改动）→ 无效，应被清理
	const wtEmpty = wt.createWorktree({ root: dir, taskId: "t-empty", owner: "w1", department: "core" });
	// 2) 已提交但尚未合入的 worktree → 有效，必须保留
	const wtCommitted = wt.createWorktree({ root: dir, taskId: "t-unmerged", owner: "w1", department: "core" });
	writeFileSync(join(wtCommitted.path, "README.md"), "committed change\n");
	wt.git(wtCommitted.path, ["add", "README.md"], false);
	wt.git(wtCommitted.path, ["commit", "-m", "work commit"], false);
	// 2b) 只有空提交（树未变）的 worktree → 仍有独有提交，必须保留
	const wtEmptyCommit = wt.createWorktree({ root: dir, taskId: "t-empty-commit", owner: "w1", department: "core" });
	wt.git(wtEmptyCommit.path, ["commit", "--allow-empty", "-m", "empty work"], false);
	const wtDirty = wt.createWorktree({ root: dir, taskId: "t-dirty", owner: "w2", department: "core" });
	writeFileSync(join(wtDirty.path, "dirty.txt"), "uncommitted\n");
	// 4) 已合入（no-ff 真实祖先）但目录残留的 worktree → 无效，应被清理
	const wtMerged = wt.createWorktree({ root: dir, taskId: "t-merged", owner: "w2", department: "core" });
	writeFileSync(join(wtMerged.path, "merged.txt"), "merged work\n");
	wt.git(wtMerged.path, ["add", "merged.txt"], false);
	wt.git(wtMerged.path, ["commit", "-m", "merged work"], false);
	const mergedRes = wt.mergeWorktree(wtMerged, { strategy: "no-ff" });
	expect(mergedRes.ok, `前置 merge 应成功：${JSON.stringify(mergedRes)}`).toBeTruthy();
	// 4b) squash 集成过、但提交不是基线祖先：没有可证实的提交关系，只能保守保留（不得凭树内容相同判无效）
	const wtSquashed = wt.createWorktree({ root: dir, taskId: "t-squash-merged", owner: "w1", department: "core" });
	writeFileSync(join(wtSquashed.path, "squashed.txt"), "squashed work\n");
	wt.git(wtSquashed.path, ["add", "squashed.txt"], false);
	wt.git(wtSquashed.path, ["commit", "-m", "squashed work"], false);
	const squashedRes = wt.mergeWorktree(wtSquashed);
	expect(squashedRes.ok && squashedRes.newCommit === true, `前置 squash merge 应成功：${JSON.stringify(squashedRes)}`).toBeTruthy();
	// 5) 在途任务 worktree → 即使暂无改动也仍在跑，必须保留
	const wtActive = wt.createWorktree({ root: dir, taskId: "t-inflight", owner: "w1", department: "core" });
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [{
				taskId: "t-inflight",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "跑着的任务",
				state: "active",
				reportPath: join(paths.reports, "t-inflight.md"),
				createdAt: Date.now(),
				generation: 1,
				run: { sessionId: "s-live", sender: "boss", generation: 1, acceptedAt: Date.now() },
			}],
		}),
	);
	// 6) 一条已合入孤儿 steward/* 分支 + 一条未合入孤儿 steward/* 分支 + 一条只有 squash 记录（非祖先）的孤儿分支
	wt.git(dir, ["branch", "steward/orphan-merged", "HEAD"], false);
	wt.git(dir, ["branch", "steward/orphan-unmerged", wtCommitted.branch], false);
	wt.git(dir, ["branch", "steward/orphan-squash", wtSquashed.branch], false);
	// 7) 隔离目录被异常删除、但未合入提交还在分支上：索引必须保留，分支不得被清
	const wtGone = wt.createWorktree({ root: dir, taskId: "t-gone", owner: "w2", department: "core" });
	writeFileSync(join(wtGone.path, "gone.txt"), "unmerged work\n");
	wt.git(wtGone.path, ["add", "gone.txt"], false);
	wt.git(wtGone.path, ["commit", "-m", "gone work"], false);
	rmSync(wtGone.path, { recursive: true, force: true });
	// 8) 隔离目录被异常删除且分支无未合入提交：prune 应能删分支并收回索引
	const wtGoneEmpty = wt.createWorktree({ root: dir, taskId: "t-gone-empty", owner: "w2", department: "core" });
	rmSync(wtGoneEmpty.path, { recursive: true, force: true });
	// 9) 普通用户工作树（仓库根下，不在 Steward 状态路径）被挪走：公开 prune 不得清其登记
	const userCheckout = join(dir, "user-checkout");
	wt.git(dir, ["worktree", "add", "-q", "-b", "user-side", userCheckout, "HEAD"], false);
	rmSync(userCheckout, { recursive: true, force: true });

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		expect(wt.inspectWorktreeValidity(wtEmpty).valid, "空 worktree 应判无效").toBe(false);
		expect(wt.inspectWorktreeValidity(wtCommitted).valid, "有未合入提交的 worktree 应判有效").toBe(true);
		expect(wt.inspectWorktreeValidity(wtDirty).valid, "有未提交改动的 worktree 应判有效").toBe(true);
		expect(wt.inspectWorktreeValidity(wtMerged).valid, "已合入无残留改动的 worktree 应判无效").toBe(false);
		// squash 集成后分支提交不是基线祖先：没有可证实的提交关系，只能保守保留；旧记录缺 base 时回退 baseCommit。
		const squashedValidity = wt.inspectWorktreeValidity(wtSquashed);
		expect(squashedValidity.valid, `squash 集成的分支不得凭树内容相同判无效：${JSON.stringify(squashedValidity)}`).toBe(true);
		expect(squashedValidity.reason?.includes("not merged into the baseline"), `保守保留的判据须说明还有未合入提交：${squashedValidity.reason}`).toBeTruthy();
		// `base` 是新字段（类型必填），旧索引里没有它：这里按旧记录的现场显式去掉。
		const legacySquashed = { ...wtSquashed } as Partial<wt.WorktreeRecord>;
		legacySquashed.base = undefined;
		expect(wt.inspectWorktreeValidity(legacySquashed as wt.WorktreeRecord).valid, "旧记录缺基线名时应回退 baseCommit 判据并保留").toBe(true);
		const emptyCommitValidity = wt.inspectWorktreeValidity(wtEmptyCommit);
		expect(emptyCommitValidity.valid, `空提交也是独有历史：${JSON.stringify(emptyCommitValidity)}`).toBe(true);
		expect(emptyCommitValidity.reason?.includes("1 commit(s) are not merged into the baseline"), `判据须点出 1 个未合入提交：${emptyCommitValidity.reason}`).toBeTruthy();
		expect(!runtime.discardWorktree("t-squash-merged").ok && existsSync(wtSquashed.path), "非 force drop 不得删 squash 集成的独有历史").toBeTruthy();

		const pruned = runtime.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruned.ok, `prune 应成功：${pruned.message}`).toBeTruthy();
		expect(pruned.prunedIds.includes("t-empty") && pruned.prunedIds.includes("t-merged"), `应清理空与已合入 worktree：${JSON.stringify(pruned)}`).toBeTruthy();
		expect(!pruned.prunedIds.includes("t-unmerged") && !pruned.prunedIds.includes("t-dirty") && !pruned.prunedIds.includes("t-inflight"), "有效与在途 worktree 不得被清理").toBeTruthy();
		expect(!pruned.prunedIds.includes("t-squash-merged") && existsSync(wtSquashed.path), "prune 不得凭树内容相同删掉 squash 集成的独有历史").toBeTruthy();
		expect(!pruned.prunedIds.includes("t-empty-commit") && existsSync(wtEmptyCommit.path), "prune 不得删掉空提交留下的独有历史").toBeTruthy();
		expect(!existsSync(wtEmpty.path) && !existsSync(wtMerged.path), "已清理 worktree 目录应消失").toBeTruthy();
		expect(existsSync(wtCommitted.path) && existsSync(wtDirty.path) && existsSync(wtActive.path), "被保留的 worktree 目录必须仍在").toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-merged"]).ok, "已合入孤儿 steward 分支应被清理").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-unmerged"]).ok, "未合入孤儿 steward 分支绝不能被删").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-squash"]).ok, "只有 squash 记录的孤儿分支不是祖先，不得回收").toBeTruthy();
		expect(!pruned.prunedIds.includes("t-gone") && runtime.worktreeOf("t-gone"), "目录丢失但分支未合入的 worktree 索引不得被清理").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtGone.branch}`]).ok, "其未合入临时分支也必须保留").toBeTruthy();
		expect(pruned.prunedIds.includes("t-gone-empty") && !runtime.worktreeOf("t-gone-empty"), `目录丢失的空 worktree 应连索引一起清掉：${JSON.stringify(pruned)}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtGoneEmpty.branch}`]).ok, "失效 worktree 的临时分支应随之删除").toBeTruthy();
		const registered = wt.git(dir, ["worktree", "list", "--porcelain"]).stdout;
		expect(registered.includes(userCheckout), "公开 prune 不得清掉用户挪走的普通工作树登记").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-side"]).ok, "用户工作树分支不得被牵连").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：返工目录登记与 prune 真互斥（同一 runtime、无 sessionId）：先登记保留，先清理/独占明确拒绝且无账本副作用", async () => {
	const dir = freshRepo("wt-prune-rework-race");
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const store = __load2;
	const ledgerRow = (
		taskId: string,
		state: UnifiedTaskRecord["state"],
		claim?: { path: string; createdAt: number },
	): LedgerRow => ({
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "重新登记的返工",
		state,
		...(claim ? { worktreeClaim: { path: claim.path, createdAt: claim.createdAt } } : {}),
		reportPath: join(paths.reports, `${taskId}.md`),
		createdAt: Date.now(),
	});
	let child: ChildProcess | undefined;
	try {
		mkdirSync(dirname(paths.tasks), { recursive: true });
		const wtRace = wt.createWorktree({ root: dir, taskId: "t-race-rework" });
		const wtGone = wt.createWorktree({ root: dir, taskId: "t-race-gone" });

		// 先登记：prune 入口已读完任务快照，filter 回调里才把返工登记落盘（同一 runtime、无 sessionId：
		// 账本只有 state=active，没有 journal 的 run 快照——只查 readTasks 的实现会漏掉并误删目录）。
		let registerSideEffects = 0;
		const pruned = runtime.pruneWorktrees({
			pruneOrphanBranches: true,
			filter: (record) => {
				if (record.taskId !== "t-race-rework") return true;
				const guarded = runtime.withReusedWorktree("t-race-rework", wtRace, () => {
					registerSideEffects += 1;
					store.writeTaskLedger(paths, new Map([["t-race-rework", ledgerRow("t-race-rework", "active", wtRace)]]));
					return "registered";
				});
				expect(guarded.ok, `先登记必须成功：${JSON.stringify(guarded)}`).toBe(true);
				return true;
			},
		});
		expect(registerSideEffects, "登记回调必须恰好执行一次").toBe(1);
		expect(pruned.ok, `prune 不该失败：${pruned.message}`).toBeTruthy();
		expect(!pruned.prunedIds.includes("t-race-rework"), `快照后登记的返工目录不得被清理：${JSON.stringify(pruned)}`).toBeTruthy();
		expect(existsSync(wtRace.path), "返工目录必须原样保留，否则后续 isolateFor 会报原 worktree 不存在").toBeTruthy();
		expect(pruned.kept.some((item) => item.taskId === "t-race-rework" && item.reason === "the task is still running"), `独占锁内应重读账本并保留：${JSON.stringify(pruned.kept)}`).toBeTruthy();

		// 先清理：普通 prune 已把空目录清掉并释放独占锁，晚到的返工登记复查发现索引/目录失联 → 明确拒绝，
		// 登记回调不得执行（无账本写入、无返工消息）。
		expect(pruned.prunedIds.includes("t-race-gone"), `无登记的空目录应先被清理：${JSON.stringify(pruned)}`).toBeTruthy();
		expect(!existsSync(wtGone.path), "先清理阶段目录应已消失").toBeTruthy();
		const registerAfterClean = runtime.withReusedWorktree("t-race-gone", wtGone, () => {
			registerSideEffects += 100;
			store.writeTaskLedger(paths, new Map([["t-race-gone", ledgerRow("t-race-gone", "active", wtGone)]]));
			return "registered";
		});
		expect(registerAfterClean.ok, `目录已清理后登记必须拒绝：${JSON.stringify(registerAfterClean)}`).toBe(false);
		if (registerAfterClean.ok) throw new Error(`目录已清理后登记必须拒绝：${JSON.stringify(registerAfterClean)}`);
		expect(registerAfterClean.reason.includes("is gone or was replaced"), `拒绝文案须说明目录失联：${registerAfterClean.reason}`).toBeTruthy();
		expect(registerSideEffects, "拒绝时登记回调不得执行（无账本/通知副作用）").toBe(1);
		expect(!store.readTaskLedger(paths).has("t-race-gone"), "拒绝时不得写账本").toBeTruthy();

		// 独占（验收/合并）中的目录：共享锁当场被拒（ProjectBusyError），同样零副作用。
		const wtBusy = wt.createWorktree({ root: dir, taskId: "t-race-busy" });
		const busyLock = wt.worktreeLockFile(dir, "t-race-busy");
		const busySignal = join(dir, "busy-signal");
		const busyAck = join(dir, "busy-ack");
		const holder = spawnBusyLockProbe(busyLock, busySignal, busyAck);
		child = holder.child;
		await waitForChildFile(busySignal, holder.child, { label: "worktree 独占锁持有者" });
		const prunedBusy = runtime.pruneWorktrees();
		expect(existsSync(wtBusy.path), "持锁中的 worktree 必须保留").toBeTruthy();
		expect(prunedBusy.kept.some((item) => item.taskId === "t-race-busy" && item.reason === "the isolation directory is in use or under review"), `持锁目录应报告占用保留：${JSON.stringify(prunedBusy.kept)}`).toBeTruthy();
		const registerBusy = runtime.withReusedWorktree("t-race-busy", wtBusy, () => {
			registerSideEffects += 1000;
			return "registered";
		});
		expect(registerBusy.ok, `独占中的目录登记必须拒绝：${JSON.stringify(registerBusy)}`).toBe(false);
		if (registerBusy.ok) throw new Error(`独占中的目录登记必须拒绝：${JSON.stringify(registerBusy)}`);
		expect(registerBusy.reason.includes("occupied by a merge, drop or review"), `拒绝文案须说明占用：${registerBusy.reason}`).toBeTruthy();
		expect(registerSideEffects, "独占拒绝时不得执行登记回调").toBe(1);
		writeFileSync(busyAck, "release");
		await holder.done;
		child = undefined;
	} finally {
		if (child?.exitCode === null) child.kill();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：执行凭据（run / worktreeClaim）统一挡住 merge/drop/prune；queued 不误保护、旧 active 僵尸可验收、清空凭据后正常收尾", async () => {
	const dir = freshRepo("wt-execution-claim");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿青", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "返工完成" });
	runtime.start();
	const store = __load2;
	const journal = __load3;
	let child: ChildProcess | undefined;
	try {
		mkdirSync(dirname(paths.tasks), { recursive: true });
		const row = (taskId: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "执行凭据探针",
			state: "active",
			reportPath: join(paths.reports, `${taskId}.md`),
			createdAt: Date.now(),
			...extra,
		});
		const writeRows = (...rows: LedgerRow[]): void =>
			store.writeTaskLedger(paths, new Map(rows.map((entry) => [entry.taskId, entry])));
		const readRow = (taskId: string): LedgerRow => {
			const found = store.readTaskLedger(paths).get(taskId);
			if (!found) throw new Error(`台账里没有 ${taskId}`);
			return found;
		};
		const seedCommit = (record: wt.WorktreeRecord): void => {
			// 前面的 merge 会把种子文件合进主分支，后面的工作树从 HEAD 建 → 每次用与任务同名的独立文件。
			writeFileSync(join(record.path, `${record.taskId}.txt`), "work\n");
			const added = wt.git(record.path, ["add", "-A"]);
			const committed = wt.git(record.path, ["commit", "-qm", "work"]);
			expect(added.ok && committed.ok, `种子提交失败：${JSON.stringify({ added, committed, path: record.path })}`).toBeTruthy();
		};

		// 1) 无 sessionId 返工登记只有 worktreeClaim（无 run）：merge / drop / prune 三入口同一凭据拒绝。
		const wtClaim = wt.createWorktree({ root: dir, taskId: "t-claim-nosession" });
		seedCommit(wtClaim);
		writeRows(row("t-claim-nosession", { worktreeClaim: { path: wtClaim.path, createdAt: wtClaim.createdAt } }));
		const merged = runtime.mergeWorktree("t-claim-nosession");
		expect(!merged.ok && merged.message.includes("not finished yet"), `有认领凭据时 merge 必须拒绝：${merged.message}`).toBeTruthy();
		expect(merged.message.includes(wtClaim.path), `拒绝文案须指明仍在认领的目录：${merged.message}`).toBeTruthy();
		const dropped = runtime.discardWorktree("t-claim-nosession");
		expect(!dropped.ok && dropped.message.includes("not finished yet"), `有认领凭据时 drop 必须拒绝：${dropped.message}`).toBeTruthy();
		const prunedClaim = runtime.pruneWorktrees();
		expect(!prunedClaim.prunedIds.includes("t-claim-nosession") && existsSync(wtClaim.path), `认领中的目录 prune 必须保留：${JSON.stringify(prunedClaim)}`).toBeTruthy();
		expect(prunedClaim.kept.some((item) => item.taskId === "t-claim-nosession" && item.reason === "the task is still running"), `认领凭据应报任务仍在执行：${JSON.stringify(prunedClaim.kept)}`).toBeTruthy();

		// 交卷/停止：凭据与 run 同生命周期（clearTaskRun），清掉后目录可正常验收。
		const claimRec = readRow("t-claim-nosession");
		expect(journal.clearTaskRun(claimRec), "清理应同时摘掉目录认领").toBe(true);
		claimRec.state = "pending_review";
		writeRows(claimRec);
		const mergedAfterClear = runtime.mergeWorktree("t-claim-nosession");
		expect(mergedAfterClear.ok, `凭据清除后 merge 应放行：${mergedAfterClear.message}`).toBeTruthy();
		expect(!existsSync(wtClaim.path), "merge 成功后目录应被收尾").toBeTruthy();

		// 1c) 崩溃恢复：只有 worktreeClaim、没有 run 的 queued 行，重启时没有可重投的 session 快照；
		// 必须在 resumeTasks 里安全释放孤儿认领，否则目录会被永久挡住。
		const wtOrphanClaim = wt.createWorktree({ root: dir, taskId: "t-claim-orphan" });
		seedCommit(wtOrphanClaim);
		writeRows(
			row("t-claim-orphan", {
				state: "queued",
				worktreeClaim: { path: wtOrphanClaim.path, createdAt: wtOrphanClaim.createdAt },
			}),
		);
		const resumedOrphan = runtime.resumeTasks();
		expect(resumedOrphan, `无 session 的 claim-only 行不应被误重投：${resumedOrphan}`).toBe(0);
		const orphanRec = readRow("t-claim-orphan");
		expect(orphanRec?.worktreeClaim, `重启后必须释放无主 worktreeClaim：${JSON.stringify(orphanRec?.worktreeClaim)}`).toBe(undefined);
		const mergedOrphan = runtime.mergeWorktree("t-claim-orphan");
		expect(mergedOrphan.ok, `释放无主认领后 merge 必须放行：${mergedOrphan.message}`).toBeTruthy();
		expect(!existsSync(wtOrphanClaim.path), "merge 成功后孤儿目录应被收尾").toBeTruthy();

		// 1b) 真入口：无 sessionId 的 rework_task 必须写出目录认领（而不是只翻 active、无凭据）。
		const wtReal = wt.createWorktree({ root: dir, taskId: "t-claim-real" });
		seedCommit(wtReal);
		writeRows(row("t-claim-real", { state: "pending_review", reportPath: join(paths.reports, "t-claim-real.md") }));
		writeFileSync(join(paths.reports, "t-claim-real.md"), "- status: done\n- member: w1\n");
		const reworked = await runtime.reworkTask("boss", "t-claim-real", "继续改：补写证据");
		expect(reworked.ok, `无 sessionId 的返工应能真登记：${JSON.stringify(reworked)}`).toBeTruthy();
		const realRec = readRow("t-claim-real");
		expect(realRec?.state === "active" && realRec.run === undefined, `无 sessionId 返工不得留下 run 快照：${JSON.stringify(realRec?.run)}`).toBeTruthy();
		expect(realRec?.worktreeClaim?.path === wtReal.path && realRec.worktreeClaim.createdAt === wtReal.createdAt, `无 sessionId 返工必须写出目录认领：${JSON.stringify(realRec?.worktreeClaim)}`).toBeTruthy();
		const mergedReal = runtime.mergeWorktree("t-claim-real");
		expect(!mergedReal.ok && mergedReal.message.includes("not finished yet"), `真入口登记的认领必须挡住 merge：${mergedReal.message}`).toBeTruthy();
		const prunedReal = runtime.pruneWorktrees();
		expect(!prunedReal.prunedIds.includes("t-claim-real") && existsSync(wtReal.path), `真入口登记的认领必须挡住 prune：${JSON.stringify(prunedReal)}`).toBeTruthy();
		const realCleared = readRow("t-claim-real");
		journal.clearTaskRun(realCleared);
		realCleared.state = "pending_review";
		writeRows(realCleared);
		const droppedReal = runtime.discardWorktree("t-claim-real", { force: true });
		expect(droppedReal.ok, `凭据清掉后显式 force 丢弃应放行：${droppedReal.message}`).toBeTruthy();
		expect(!existsSync(wtReal.path), "drop 成功后目录应消失").toBeTruthy();

		// 2) 82e304c 的 queued 行（run.reworkWorktree）：不能因旧判据只看 state 而误放过，也不能永久挡清理。
		const wtQueued = wt.createWorktree({ root: dir, taskId: "t-claim-queued" });
		seedCommit(wtQueued);
		writeRows(
			row("t-claim-queued", {
				state: "queued",
				run: { sessionId: "s-queued", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkWorktree: wtQueued },
			}),
		);
		const mergedQueued = runtime.mergeWorktree("t-claim-queued");
		expect(!mergedQueued.ok && mergedQueued.message.includes("not finished yet"), `排队返工目录不得被合并：${mergedQueued.message}`).toBeTruthy();
		const droppedQueued = runtime.discardWorktree("t-claim-queued");
		expect(!droppedQueued.ok && droppedQueued.message.includes("not finished yet"), `排队返工目录不得被丢弃：${droppedQueued.message}`).toBeTruthy();
		const prunedQueued = runtime.pruneWorktrees();
		expect(!prunedQueued.prunedIds.includes("t-claim-queued") && existsSync(wtQueued.path), `queued 的返工目录 prune 必须保留：${JSON.stringify(prunedQueued)}`).toBeTruthy();
		const queuedRec = readRow("t-claim-queued");
		journal.clearTaskRun(queuedRec);
		queuedRec.state = "pending_review";
		writeRows(queuedRec);
		const prunedQueuedAfter = runtime.pruneWorktrees();
		expect(prunedQueuedAfter.prunedIds.includes("t-claim-queued") ||
				prunedQueuedAfter.kept.find((item) => item.taskId === "t-claim-queued")?.reason.includes("not merged into the baseline") === true, `凭据清掉后 queued 不得再报「任务仍在执行中」（否则就是永久僵尸保护）：${JSON.stringify(prunedQueuedAfter)}`).toBeTruthy();
		expect(!prunedQueuedAfter.kept.some((item) => item.taskId === "t-claim-queued" && item.reason === "the task is still running"), `凭据清掉后不得再用凭据理由保留：${JSON.stringify(prunedQueuedAfter.kept)}`).toBeTruthy();
		const droppedQueuedAfter = runtime.discardWorktree("t-claim-queued", { force: true });
		expect(droppedQueuedAfter.ok && !existsSync(wtQueued.path), `凭据清掉后显式 force 丢弃应放行：${droppedQueuedAfter.message}`).toBeTruthy();

		// 3) 旧 active 僵尸（报告 failed、无 run / 无认领）：可以直接验收，不再被 state===active 永久挡住。
		const wtZombieMerge = wt.createWorktree({ root: dir, taskId: "t-claim-zombie-merge" });
		seedCommit(wtZombieMerge);
		writeRows(row("t-claim-zombie-merge"));
		writeFileSync(join(paths.reports, "t-claim-zombie-merge.md"), "- status: failed\n- member: w1\n");
		const mergedZombie = runtime.mergeWorktree("t-claim-zombie-merge");
		expect(mergedZombie.ok, `旧 active 无凭据的失败单必须可正常合并验收：${mergedZombie.message}`).toBeTruthy();
		const wtZombie = wt.createWorktree({ root: dir, taskId: "t-claim-zombie" });
		writeRows(row("t-claim-zombie"));
		writeFileSync(join(paths.reports, "t-claim-zombie.md"), "- status: failed\n- member: w1\n");
		const prunedZombie = runtime.pruneWorktrees();
		expect(prunedZombie.prunedIds.includes("t-claim-zombie") && !existsSync(wtZombie.path), `旧 active 无凭据的僵尸目录应被清理：${JSON.stringify(prunedZombie)}`).toBeTruthy();

		// 4) 在途（R5：成员已在同一目录执行，run.started.worktree）：merge / drop 拒绝；交卷后目录可清理。
		const wtRunning = wt.createWorktree({ root: dir, taskId: "t-claim-running" });
		writeRows(
			row("t-claim-running", {
				state: "active",
				run: {
					sessionId: "s-running",
					sender: "boss",
					generation: 1,
					acceptedAt: Date.now(),
					started: { at: Date.now(), worktree: { path: wtRunning.path, createdAt: wtRunning.createdAt } },
				},
			}),
		);
		const mergedRunning = runtime.mergeWorktree("t-claim-running");
		expect(!mergedRunning.ok && mergedRunning.message.includes("not finished yet"), `在途目录不得被合并：${mergedRunning.message}`).toBeTruthy();
		const droppedRunning = runtime.discardWorktree("t-claim-running");
		expect(!droppedRunning.ok && droppedRunning.message.includes("not finished yet"), `在途目录不得被丢弃：${droppedRunning.message}`).toBeTruthy();
		const prunedRunning = runtime.pruneWorktrees();
		expect(!prunedRunning.prunedIds.includes("t-claim-running") && existsSync(wtRunning.path), `在途目录 prune 必须保留：${JSON.stringify(prunedRunning)}`).toBeTruthy();
		const runningRec = readRow("t-claim-running");
		journal.clearTaskRun(runningRec);
		runningRec.state = "pending_review";
		writeRows(runningRec);
		const prunedRunningAfter = runtime.pruneWorktrees();
		expect(!prunedRunningAfter.kept.some((item) => item.taskId === "t-claim-running" && item.reason === "the task is still running"), `失败/交卷后凭据清掉，不得再以凭据理由永久保留：${JSON.stringify(prunedRunningAfter.kept)}`).toBeTruthy();
		const droppedRunningAfter = existsSync(wtRunning.path)
			? runtime.discardWorktree("t-claim-running", { force: true })
			: { ok: prunedRunningAfter.prunedIds.includes("t-claim-running"), message: "prune 已收尾" };
		expect(droppedRunningAfter.ok && !existsSync(wtRunning.path), `凭据清掉后显式 force 丢弃应放行：${droppedRunningAfter.message}`).toBeTruthy();

		// 5) 验收占用（prune/合并的独占锁持在别的进程）：merge / drop 的文案必须点明占用，不能伪装成凭据拒绝。
		wt.createWorktree({ root: dir, taskId: "t-claim-busy" });
		const busyLock = wt.worktreeLockFile(dir, "t-claim-busy");
		const busySignal = join(dir, "claim-busy-signal");
		const busyAck = join(dir, "claim-busy-ack");
		const holder = spawnBusyLockProbe(busyLock, busySignal, busyAck);
		child = holder.child;
		await waitForChildFile(busySignal, holder.child, { label: "验收占用锁持有者" });
		const mergedBusy = runtime.mergeWorktree("t-claim-busy");
		expect(!mergedBusy.ok && mergedBusy.message.includes("is in use or under review"), `占用时 merge 文案须点明占用：${mergedBusy.message}`).toBeTruthy();
		const droppedBusy = runtime.discardWorktree("t-claim-busy");
		expect(!droppedBusy.ok && droppedBusy.message.includes("is in use or under review"), `占用时 drop 文案须点明占用：${droppedBusy.message}`).toBeTruthy();
		writeFileSync(busyAck, "release");
		await holder.done;
		child = undefined;
	} finally {
		if (child?.exitCode === null) child.kill();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：交卷登记已落盘、报告尚未完成发布（run 未清）时，凭据拒绝文案必须可重试而不是「未完成」", async () => {
	const dir = freshRepo("wt-report-window-claim");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿青", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const store = __load2;
	const taskId = "t-window-claim";
	const startedAt = Date.now();
	mkdirSync(dirname(paths.tasks), { recursive: true });
	const wtWindow = wt.createWorktree({ root: dir, taskId });
	// 真实窗口：成员已交卷（账本 `pending_review` + `reportedDone` + `lastReportText`），报告发布收尾（rename + 摘 run）
	// 还没发生（可能在另一个前台里进行），于是 run 仍在盘上、报告文件也还没出现。
	writeFileSync(join(wtWindow.path, `${taskId}.txt`), "work\n");
	wt.git(wtWindow.path, ["add", "-A"], false);
	wt.git(wtWindow.path, ["commit", "-qm", "work"], false);
	store.writeTaskLedger(paths, new Map([[
		taskId,
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "窗口任务",
			state: "active",
			reportPath: join(paths.reports, `${taskId}.md`),
			createdAt: startedAt,
			generation: 1,
			run: { sessionId: "sess-old-front", sender: "boss", generation: 1, acceptedAt: startedAt, started: { at: startedAt } },
		},
	]]));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "窗口任务" });
	runtime.start();
	try {
		const member = runtime.team.members.w1;
		if (!member) throw new Error("前置：团队里应有成员 w1");
		// 1) 交卷登记（真实入口）：runtime-delivery 锁内写 state=pending_review / reportedDone=true / lastReportText，不动 run。
		internals(runtime).delivery.deliverReport(member, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "done",
			taskId,
			text: "结论：窗口交付完成",
		});
		// 2) 这里故意不调 `settleDeliveredReport`：报告尚未 rename 到盘上，正是「已交卷登记、收尾未完成」的瞬间。
		const windowRow = store.readTaskLedger(paths).get(taskId);
		expect(windowRow?.state === "pending_review" && windowRow.reportedDone === true, `前置：账本必须已交卷：${JSON.stringify(windowRow)}`).toBeTruthy();
		expect(windowRow?.run, "前置：交卷登记不摘 run，发布收尾才摘（窗口里 run 必须还在）").not.toBe(undefined);
		expect(!existsSync(join(paths.reports, `${taskId}.md`)), "前置：报告还没发布到盘上").toBeTruthy();

		// 凭据闸：这是可重试的短暂窗口，不能回「任务还未完成…请恢复原会话继续任务」让人以为要重跑。
		const droppedWindow = runtime.discardWorktree(taskId);
		expect(!droppedWindow.ok, `报告未发布时 drop 仍应拒绝：${droppedWindow.message}`).toBeTruthy();
		expect(droppedWindow.message.includes("is being published") && droppedWindow.message.includes("Retry the review/clean-up shortly"), `已交卷行的残留 run 必须回可重试文案：${droppedWindow.message}`).toBeTruthy();
		expect(!droppedWindow.message.includes("not finished yet"), `可重试窗口不得写成「还未完成」：${droppedWindow.message}`).toBeTruthy();
		const mergedWindow = runtime.mergeWorktree(taskId);
		expect(!mergedWindow.ok, `报告未发布时 merge 仍应拒绝：${mergedWindow.message}`).toBeTruthy();
		expect(mergedWindow.message.includes("is being published") && mergedWindow.message.includes("Retry the review/clean-up shortly"), `merge 在发布窗口也必须回可重试文案：${mergedWindow.message}`).toBeTruthy();
		expect(existsSync(wtWindow.path), "窗口拒绝不得先拆目录（重试时现场还在）").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：隔离目录被异常删除后仍能 drop/prune 收尾，不被 used by worktree 卡死", () => {
	const dir = freshRepo("wt-gone-dir");
	try {
		const gone = wt.createWorktree({ root: dir, taskId: "t-gone-direct" });
		writeFileSync(join(gone.path, "deliverable.txt"), "work\n");
		wt.git(gone.path, ["add", "-A"], false);
		wt.git(gone.path, ["commit", "-qm", "work"], false);
		const live = wt.createWorktree({ root: dir, taskId: "t-live-direct" });
		// 另一条无关 checkout 也被挪走、登记仍在：drop 目标时不得被连带清理
		const bystander = wt.createWorktree({ root: dir, taskId: "t-bystander-direct" });
		rmSync(bystander.path, { recursive: true, force: true });
		rmSync(gone.path, { recursive: true, force: true });
		expect(wt.inspectWorktreeValidity(gone).valid, "有未合入提交的残留分支仍应判有效").toBeTruthy();
		// 结构化基线判据：目录不存在且基线未知时必须显式置 unknownBaseline，而非仅靠 reason 文案。
		const unknownBaselineGone = wt.inspectWorktreeValidity({ ...gone, base: "", baseCommit: undefined });
		expect(
			unknownBaselineGone.exists === false && unknownBaselineGone.unknownBaseline === true,
			`目录已消失且基线未知应置 unknownBaseline：${JSON.stringify(unknownBaselineGone)}`,
		).toBeTruthy();
		const dropped = wt.removeWorktree(gone);
		expect(
			!wt.inspectWorktreeValidity(gone).unknownBaseline && !wt.inspectWorktreeValidity(live).unknownBaseline,
			"已知基线的有效/无效分支不得误置 unknownBaseline",
		).toBeTruthy();
		expect(dropped.ok, `目录消失后仍应能删分支收尾：${dropped.reason}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${gone.branch}`]).ok, "残留的 steward 分支应已删除").toBeTruthy();
		expect(!existsSync(join(dir, ".pi/steward/worktree-index/t-gone-direct.json")), "索引文件应被收回").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${live.branch}`]).ok && existsSync(live.path), "别的活 worktree 不应受牵连").toBeTruthy();
		const registered = wt.git(dir, ["worktree", "list", "--porcelain"]).stdout;
		expect(!registered.includes(gone.path), "目标失联登记应被精确移除").toBeTruthy();
		expect(registered.includes(bystander.path), "无关的失联 worktree 登记绝不能连带清掉").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${bystander.branch}`]).ok, "无关失联 worktree 的分支也必须保留").toBeTruthy();
		wt.git(dir, ["worktree", "remove", "--force", bystander.path], false);
		wt.git(dir, ["branch", "-D", bystander.branch], false);

		const empty = wt.createWorktree({ root: dir, taskId: "t-gone-empty-direct" });
		rmSync(empty.path, { recursive: true, force: true });
		expect(wt.inspectWorktreeValidity(empty).valid, "空且目录已丢失的应判无效").toBe(false);
		const cleaned = wt.removeWorktree(empty, { force: true });
		expect(cleaned.ok && !wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${empty.branch}`]).ok, `prune 走 force 路径也要能收尾：${cleaned.reason}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：失效索引清理保留仍有临时分支的恢复线索", () => {
	const dir = freshRepo("wt-orphan-index");
	try {
		const orphan = wt.createWorktree({ root: dir, taskId: "t-orphan-index" });
		writeFileSync(join(orphan.path, "lost.txt"), "unmerged work\n");
		wt.git(orphan.path, ["add", "-A"], false);
		wt.git(orphan.path, ["commit", "-qm", "work"], false);
		rmSync(orphan.path, { recursive: true, force: true });
		wt.pruneStaleWorktreeArtifacts(dir);
		expect(wt.loadWorktrees(dir).some((r) => r.taskId === "t-orphan-index"), "分支还在时不能删索引（否则任务号与基线全丢）").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${orphan.branch}`]).ok, "未合入分支必须保留").toBeTruthy();
		const loaded = wt.loadWorktrees(dir).find((r) => r.taskId === "t-orphan-index");
		if (!loaded) throw new Error("分支还在时索引必须保留");
		expect(wt.removeWorktree(loaded).ok, "保留的索引仍能驱动 drop 收尾").toBeTruthy();
		expect(!existsSync(join(dir, ".pi/steward/worktree-index/t-orphan-index.json")), "分支删掉后索引应被收回").toBeTruthy();

		// 相邻路径：分支已不存在，索引只是垃圾，仍应被清理
		const dead = wt.createWorktree({ root: dir, taskId: "t-dead-index" });
		rmSync(dead.path, { recursive: true, force: true });
		wt.git(dir, ["worktree", "prune"], false);
		wt.git(dir, ["branch", "-D", dead.branch], false);
		wt.pruneStaleWorktreeArtifacts(dir);
		expect(!existsSync(join(dir, ".pi/steward/worktree-index/t-dead-index.json")), "无分支无目录的失效索引应被清理").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：finish_task 结单或取消后提示失效/未合入 worktree 的处理与清理动作", async () => {
	const dir = freshRepo("wt-finish-hint");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "老周", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-fin-hint", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	try {
		runtime.start();
		// 1) 无效（空改动）worktree：finish_task(done) 明确提示已无效并要求 drop / prune 清理
		const emptyWt = wt.createWorktree({ root: dir, taskId: "t-fin-empty", owner: "w1", department: "core", assigner: "m1" });
		internals(runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-empty", {
				taskId: "t-fin-empty",
				target: "w1",
				assigner: "m1",
				assignerLabel: "老周",
				assignerDepartment: "core",
				text: "空任务",
				state: "pending_review",
				worktreeBranch: emptyWt.branch,
				reportPath: join(paths.reports, "t-fin-empty.md"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const emptyRes = await runtime.finishTask("m1", "t-fin-empty");
		expect(emptyRes.ok && emptyRes.message.includes("is invalid") && emptyRes.message.includes('action: "drop"') && emptyRes.message.includes('action: "prune"'), `失效 worktree 结单应提示清理：${JSON.stringify(emptyRes)}`).toBeTruthy();

		// 2) 仍有未合入改动的 worktree：manager 结单提示上报 boss 合并或废弃清理；boss 结单提示 show/merge/drop
		const validWt = wt.createWorktree({ root: dir, taskId: "t-fin-valid", owner: "w1", department: "core", assigner: "m1" });
		writeFileSync(join(validWt.path, "README.md"), "待合入改动\n");
		internals(runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-valid", {
				taskId: "t-fin-valid",
				target: "w1",
				assigner: "m1",
				assignerLabel: "老周",
				assignerDepartment: "core",
				text: "有效隔离任务",
				state: "pending_review",
				worktreeBranch: validWt.branch,
				reportPath: join(paths.reports, "t-fin-valid.md"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const validMgrRes = await runtime.finishTask("m1", "t-fin-valid");
		expect(validMgrRes.ok && validMgrRes.message.includes("there are uncommitted changes") && validMgrRes.message.includes("boss"), `有效 worktree 由部长结单应提示上报 boss 合并：${JSON.stringify(validMgrRes)}`).toBeTruthy();

		// 3) 取消含有效改动的任务（boss 侧）：提示确认废弃后 drop 清理
		const cancelWt = wt.createWorktree({ root: dir, taskId: "t-fin-cancel", owner: "w1", department: "core", assigner: "boss" });
		writeFileSync(join(cancelWt.path, "README.md"), "取消前改动\n");
		internals(runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-cancel", {
				taskId: "t-fin-cancel",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "被取消的任务",
				state: "pending_review",
				worktreeBranch: cancelWt.branch,
				reportPath: join(paths.reports, "t-fin-cancel.md"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const cancelRes = await runtime.finishTask("boss", "t-fin-cancel", { outcome: "cancelled" });
		expect(cancelRes.ok && cancelRes.message.includes("was cancelled") && cancelRes.message.includes('action: "drop"'), `取消隔离任务应提示清理：${JSON.stringify(cancelRes)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
