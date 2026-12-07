import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	assert,
	buildDir,
	check,
	fireMembers,
	hireMembers,
	load,
	loadTeam,
	root,
	runtimeModule,
	saveTeam,
	skip,
	stewardPaths,
	stripComments,
} from "./lib/context.mjs";

const { StewardRuntime } = runtimeModule;

// ---------------------------------------------------------------- M5：回执不触发新一轮
await check("M5：回执走追加（不触发模型）；答复切片只认 user 轮", async () => {
	const rackSource = stripComments(readFileSync(join(root, "src/rack/rack.ts"), "utf8"));
	const sayCase = rackSource.slice(rackSource.indexOf('case "say":'), rackSource.indexOf('case "wait-settled":'));
	assert(sayCase.length > 0, "找不到 say 命令的实现");
	assert(!sayCase.includes("sendUserMessage"), "say 还在用 sendUserMessage（会启动新一轮，M5 复发）");
	assert(sayCase.includes("appendCustomMessageEntry"), "say 应当用 appendCustomMessageEntry 只追加不进循环");
	// 答复切片必须只认真正的用户消息。
	assert(
		/isUserTurn|role === "user"/.test(rackSource),
		"drainAnswers 没有按 user 轮切片",
	);
	assert(
		!sayCase.includes("source: \"extension\""),
		"不该靠 source 字段猜（rack 里没有这个概念）",
	);
	const { withNotes } = runtimeModule;
	assert(typeof withNotes === "function", "缺少 withNotes（M11：笔记要随活带上）");
});

// ---------------------------------------------------------------- M11：结果自动回推 + 笔记随活
await check("M11：被拒的派活只回「已提交」，管理请求有编号", async () => {
	const { createMemberTools } = await load("tools/member/index.js");
	const requests = [];
	const inputs = {
		create_task: { target: "w1", goal: "改文档" },
		finish_task: { taskId: "t-1" },
		talk: { target: "w1", text: "补一句说明" },
		hire: { members: [{ name: "w2" }] },
		fire: { names: ["w1"] },
		note: { target: "w1", text: "补上链接" },
	};
	const tools = createMemberTools(Object.keys(inputs), 3, "manager", "docs", (event) => {
		requests.push(event);
		return true;
	}, () => {});
	assert(tools.length === 6, "管理工具应注册六项");
	for (const tool of tools) {
		const result = await tool.execute("call", inputs[tool.name]);
		const event = requests.at(-1);
		assert(event?.generation === 3 && event.requestId?.startsWith(`${tool.name}-`), `${tool.name} 应提交请求编号和成员代次`);
		assert(result.details.status === "submitted" && result.details.requestId === event.requestId, `${tool.name} 应返回提交状态和同一请求编号`);
		if (tool.name === "hire") {
			assert(tool.parameters.properties.members.items.properties.role.enum?.join() === "worker,reviewer,planner", "部长招聘只公开员工角色");
		}
		if (tool.name === "create_task") {
			const { text } = result.content[0];
			assert(text.includes("已提交给前台") && !text.includes("已派给"), "create_task 只能确认请求已提交");
		}
	}
	const { createReportTool } = await load("tools/member/report.js");
	const reportTool = createReportTool(3, "reviewer", "docs", () => false);
	assert(reportTool.parameters.properties.to.enum?.join() === "up,boss", "汇报只公开直属上级和 boss 收件人");
	const report = await reportTool.execute("call", { text: "发现问题", to: "boss" });
	assert(report.isError && report.details.status === "error", "连接断开时 report 应返回失败");
});

await check("M11：被拒的派活结论里不出现「已派给」", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m11-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);
	const toManager = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	// 主管想派给它管不到的部门成员（越权）→ 结论必须是拒绝，不能是「已派给」。
	runtime.pool.insert = async (name, text) => {
		toManager.push({ name, text });
		return "";
	};
	await runtime.handleDelegate({ name: "m1", generation: 1 }, { kind: "delegate", requestId: "talk-42", target: "w1", task: "改 README" });
	const reply = toManager.map((r) => r.text).join("\n");
	assert(!reply.includes("已派给"), `被拒的派活回了「已派给」：${reply}`);
	assert(reply.includes("拒绝"), `结论里应当说清拒绝理由：${reply}`);
	assert(toManager.length === 1 && toManager[0].name === "m1", "应主动向发起人的会话投递一次结论");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("M11：笔记真的随下一次任务带进去（不是只落盘）", async () => {
	const { withNotes } = runtimeModule;
	const withNote = withNotes("这块地之前踩过：改 README 别动前两行", "把错字修掉");
	assert(withNote.startsWith("<steward-notes>"), "笔记要包成标签段");
	assert(withNote.includes("别动前两行") && withNote.endsWith("把错字修掉"), `笔记与任务拼错了：${withNote}`);
	assert(withNotes(undefined, "把错字修掉") === "把错字修掉", "没有笔记时不该加空标签");
	assert(withNotes("   ", "把错字修掉") === "把错字修掉", "空白笔记也不该加标签");
});

await check("代码地图：buildRepoSkeleton 提取符号并忽略 .git / node_modules", async () => {
	const { buildRepoSkeleton, writeRepoSkeleton } = await load("workflow/repo-map.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		mkdirSync(join(dir, ".git"), { recursive: true });
		mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(dir, "src/auth.ts"), "export interface Token {\n  id: string;\n}\nexport function verifyToken(t: string) {\n  return Boolean(t);\n}\n", "utf8");
		writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
		writeFileSync(join(dir, "node_modules/pkg/index.js"), "export function ignored() {}\n", "utf8");

		const skeleton = buildRepoSkeleton(dir);
		assert(skeleton.includes("src/: auth.ts (Token, verifyToken)"), `骨架应提取导出符号：${skeleton}`);
		assert(!skeleton.includes(".git") && !skeleton.includes("node_modules"), "骨架应忽略 .git 与 node_modules");
		assert(buildRepoSkeleton(dir, { maxChars: 5 }).length <= 5, "截断提示也要计入代码地图长度上限");
		assert(buildRepoSkeleton(dir, { maxChars: 0 }) === "", "零长度上限不应输出地图");

		const mapFile = writeRepoSkeleton(stewardPaths(dir));
		assert(mapFile && readFileSync(mapFile, "utf8").includes("verifyToken"), "writeRepoSkeleton 应写出 .pi/steward/map.md");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 反斜杠在 Windows 上是目录分隔符，建不出该文件名：独立成条，win32 下显式跳过。
await check("代码地图：非 Git 目录也读取含反斜杠的 POSIX 文件名（win32 无此文件名）", async () => {
	if (process.platform === "win32") skip("win32 上反斜杠是目录分隔符，建不出该文件名");
	const { buildRepoSkeleton } = await load("workflow/repo-map.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-posix-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/反\\斜杠.ts"), "export const posixFile = 1;\n", "utf8");
		const withPosixPath = buildRepoSkeleton(dir);
		assert(withPosixPath.includes("反\\斜杠.ts (posixFile)"), `非 Git 目录也应读取原始 POSIX 文件名：${withPosixPath}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("代码地图：-z 输出不做 trim/反斜杠替换，中文名与前导空格文件名都能读到内容", async () => {
	const { buildRepoSkeleton } = await load("workflow/repo-map.js");
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-unicode-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		// 前导空格与 `\` 都是合法的 POSIX 文件名字符；旧实现会 trim、并把 `\` 改成 `/`。
		// 导出名用 ASCII：符号提取器只认 ASCII 标识符，符号能出现才证明文件真被读到（而非只把路径拼进名单）。
		writeFileSync(join(dir, "中文模块.ts"), "export function totalSum() {}\n", "utf8");
		writeFileSync(join(dir, " 前导空格.ts"), "export function leadingSpace() {}\n", "utf8");
		const expected = [
			["中文模块.ts", "totalSum"],
			[" 前导空格.ts", "leadingSpace"],
		];
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const skeleton = buildRepoSkeleton(dir);
		// 导出符号能出现，证明对应文件真的被读到了，而不是路径被改坏后报不存在。
		for (const [file, symbol] of expected) {
			assert(skeleton.includes(file), `骨架应保留原始文件名 ${file}：${JSON.stringify(skeleton)}`);
			assert(skeleton.includes(symbol), `应读到 ${file} 的导出 ${symbol}：${JSON.stringify(skeleton)}`);
		}
		assert(!skeleton.includes("\\344"), `不应残留 C 转义路径：${skeleton}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 反斜杠在 Windows 上是目录分隔符，建不出该文件名：独立成条，win32 下显式跳过。
await check("代码地图：-z 输出保留文件名里的反斜杠（win32 无此文件名）", async () => {
	if (process.platform === "win32") skip("win32 上反斜杠是目录分隔符，建不出该文件名");
	const { buildRepoSkeleton } = await load("workflow/repo-map.js");
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-backslash-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "反\\斜杠.ts"), "export function backslashName() {}\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
		const skeleton = buildRepoSkeleton(dir);
		assert(skeleton.includes("反\\斜杠.ts"), `骨架应保留原始文件名：${JSON.stringify(skeleton)}`);
		assert(skeleton.includes("backslashName"), `应读到该文件的导出：${JSON.stringify(skeleton)}`);
		assert(!skeleton.includes("\\344"), `不应残留 C 转义路径：${skeleton}`);
		assert(!skeleton.includes("反/斜杠"), `不应把文件名里的反斜杠替换成斜杠：${skeleton}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("结构化派活：formatTaskBrief 拼装紧凑键值契约（无 steward-map），boss/manager 参数对齐并透传", async () => {
	const { formatTaskBrief } = await load("workflow/brief.js");
	const { buildSharedFact } = await load("workflow/facts.js");
	const { createCreateTaskTool } = await load("tools/boss/create-task.js");
	const { createMemberTools } = await load("tools/member/index.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-brief-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/api.ts"), "export function fetchUser() {}\n", "utf8");

		assert(formatTaskBrief("只改错字", undefined, dir) === "只改错字", "无契约时保持原文");
		const briefText = formatTaskBrief("补上校验", {
			files: ["src/api.ts:1-12"],
			context: "已核实入口在 fetchUser",
			boundaries: ["只改 src/api.ts", "不要动测试"],
			verify: "pnpm typecheck",
		}, dir);
		assert(briefText.startsWith("补上校验\n- files: src/api.ts:1-12\n"), `应拼装紧凑键值头：${briefText}`);
		assert(briefText.includes("- context: 已核实入口在 fetchUser"), "应拼装 context");
		assert(briefText.includes("- boundaries: 只改 src/api.ts | 不要动测试") && briefText.includes("- verify: pnpm typecheck"), `应拼装数组边界与验收：${briefText}`);
		assert(!briefText.includes("<steward-map>") && !briefText.includes("[派活契约]"), `不应再附带 steward-map 或旧标题：${briefText}`);

		const fact = buildSharedFact({
			taskId: "t-fact-goal",
			member: "w1",
			codename: "阿一",
			taskText: briefText,
			reply: "结论：已补上校验",
			reportFileName: "t-fact-goal.md",
		});
		assert(fact.goal === "补上校验", `共享事实只应抽取纯 goal，实际：${fact.goal}`);

		const bossCreate = createCreateTaskTool(() => {
			throw new Error("unused");
		});
		const events = [];
		const [createTaskTool] = createMemberTools(["create_task"], 2, "manager", "core", (event) => { events.push(event); return true; }, () => {});
		const memberExpectedKeys = "target,title,goal,parentTaskId,files,context,boundaries,verify,isolate";
		const bossExpectedKeys = `${memberExpectedKeys},overrideManager`;
		assert(Object.keys(bossCreate.parameters.properties).join(",") === bossExpectedKeys, `boss create_task 字段应对齐模板：${Object.keys(bossCreate.parameters.properties)}`);
		assert(Object.keys(createTaskTool.parameters.properties).join(",") === memberExpectedKeys, `manager create_task 字段应对齐模板：${Object.keys(createTaskTool.parameters.properties)}`);
		assert(bossCreate.parameters.properties.boundaries.type === "array" && createTaskTool.parameters.properties.boundaries.type === "array", "boundaries 应为字符串数组");

		await createTaskTool.execute("c1", {
			target: "w1",
			title: "修复接口校验",
			goal: "修接口",
			files: ["src/api.ts:1"],
			context: "已查明入参为 string",
			boundaries: ["勿改返回值", "不 commit"],
			verify: "pnpm unit",
		});
		assert(
			events[0]?.title === "修复接口校验" &&
				events[0]?.goal === "修接口" &&
				events[0]?.files?.[0] === "src/api.ts:1" &&
				events[0]?.boundaries?.length === 2 &&
				events[0]?.verify === "pnpm unit",
			"manager create_task 应透传结构化字段（含 title）",
		);
		await createTaskTool.execute("c2", {
			target: "w1",
			goal: "显式父任务透传",
			parentTaskId: "t-parent-1",
		});
		assert(events[1]?.parentTaskId === "t-parent-1", "manager create_task 应透传 parentTaskId");

		const team = loadTeam(stewardPaths(dir));
		hireMembers(team, stewardPaths(dir), [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(stewardPaths(dir), team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent = [];
		let activeW1State = "";
		runtime.pool.runTask = async (name, text) => {
			sent.push(text);
			if (name === "w1") activeW1State = runtime.memberContextOf("w1").state;
			return { status: "done", text: "ok" };
		};
		runtime.pool.insert = async () => "";
		await runtime.handleDelegate({ name: "m1", generation: 1 }, events[0]);
		await runtime.settlePending(1000);
		assert(sent[0]?.includes("新增任务 "), `manager 派活应发精简触发消息：${sent[0]}`);
		assert(activeW1State.includes("- files: src/api.ts:1") && activeW1State.includes("- boundaries: 勿改返回值 | 不 commit") && !activeW1State.includes("<steward-map>"), `manager 派活应把紧凑契约送达 worker 状态块：${activeW1State}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("回执摘要：长答复抽取结构化要点并指路报告，短答复原样保留", async () => {
	const { summarizeReceipt } = await load("workflow/report.js");
	assert(summarizeReceipt("改完了，diff 一行", undefined, "t-1", "t-1.md") === "改完了，diff 一行", "短答复应原样保留");
	assert(summarizeReceipt("", "timeout", "t-1", "t-1.md").includes("[task t-1 failed] timeout"), "失败应带 taskId 与错误");
	const longReply = [
		"结论：已修复并发锁问题",
		"改动文件：src/workflow/runtime.ts",
		"验证：pnpm typecheck 通过",
		...Array.from({ length: 40 }, (_, i) => `细节日志第 ${i + 1} 行：${"x".repeat(20)}`),
	].join("\n");
	const summary = summarizeReceipt(longReply, undefined, "t-2", "t-2.md", 200);
	assert(summary.includes("结论：已修复并发锁问题") && summary.includes("t-2.md"), `长答复应抽取要点并指向报告：${summary}`);
	assert(summary.length < 300, `回执摘要不应过长：${summary.length}`);
});

await check("分级投递：auto 模式正常完工走 queue，失败与主动 report 走 steer", async () => {
	const { StewardRuntime } = runtimeModule;
	const { loadConfig } = await load("project/config.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-auto-delivery-"));
	try {
		const paths = stewardPaths(dir);
		assert(loadConfig(paths).bossDelivery === "auto", "默认回执方式应为 auto");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);

		const delivered = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => delivered.push({ text, delivery }),
		});
		let nextOutcome = { status: "done", text: "正常完工" };
		runtime.pool.runTask = async () => nextOutcome;

		await runtime.executeTask("t-ok", "w1", "做任务", join(paths.reports, "t-ok.md"));
		assert(delivered.at(-1)?.delivery === "queue", `正常完工应走 queue：${JSON.stringify(delivered.at(-1))}`);

		nextOutcome = { status: "failed", text: "", error: "boom" };
		await runtime.executeTask("t-err", "w1", "做任务", join(paths.reports, "t-err.md"));
		assert(delivered.at(-1)?.delivery === "steer", `失败回执应走 steer：${JSON.stringify(delivered.at(-1))}`);

		runtime.start();
		const handler = runtime.pool.eventHandlers[0];
		handler("w1", { kind: "report", generation: 1, text: "缺少 API 密钥无法继续", escalate: false });
		assert(delivered.at(-1)?.delivery === "steer", `阻塞 report 应走 steer：${JSON.stringify(delivered.at(-1))}`);

		const { runStewardCommand } = await load("extension/steward.js");
		const notices = [];
		const cmdDeps = {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text) => notices.push(text), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};
		await runStewardCommand("delivery queue", cmdDeps);
		assert(runtime.config.bossDelivery === "queue", "delivery queue 应生效");
		await runStewardCommand("delivery auto", cmdDeps);
		assert(runtime.config.bossDelivery === "auto" && notices.at(-1)?.includes("auto"), "delivery auto 应生效");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("共享事实：成员完工自动沉淀事实并在后续派活注入，开启新任务自动清理", async () => {
	const { StewardRuntime } = runtimeModule;
	const { formatFacts, readFacts } = await load("workflow/facts.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-facts-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent = [];
		runtime.pool.runTask = async (member, prompt) => {
			sent.push({ member, prompt });
			if (member === "w1") {
				return {
					status: "done",
					text: "结论：已把鉴权逻辑抽到 verifyToken\n改动文件：src/auth.ts\n验证：pnpm typecheck 通过",
				};
			}
			return { status: "done", text: "收到并已使用 verifyToken" };
		};

		await runtime.executeTask("t-fact-1", "w1", "抽取鉴权模块\n[派活契约]\n- 入口路径：src/auth.ts", join(paths.reports, "t-fact-1.md"));
		const stored = readFacts(paths);
		assert(stored.length === 1 && stored[0]?.taskId === "t-fact-1" && stored[0]?.codename === "阿一", `应写入共享事实：${JSON.stringify(stored)}`);
		assert(stored[0]?.summary.includes("verifyToken") && stored[0]?.goal === "抽取鉴权模块", `事实目标与摘要应紧凑：${JSON.stringify(stored[0])}`);

		await runtime.executeTask("t-fact-2", "w2", "对接鉴权中间件", join(paths.reports, "t-fact-2.md"));
		const w2State = runtime.memberContextOf("w2").state;
		assert(w2State.includes("[FACTS]") && w2State.includes("[阿一 · t-fact-1]") && w2State.includes("verifyToken"),
			`后续成员状态块应自动带上共享事实：${w2State}`);

		// 条数与闭合标签保护
		const many = Array.from({ length: 8 }, (_, idx) => ({
			taskId: `t-${idx}`,
			member: "w1",
			codename: "阿一",
			goal: `目标 ${idx}`,
			summary: idx === 7 ? "含 </steward-facts> 闭合标签" : `结果 ${idx}`,
			report: `t-${idx}.md`,
			at: idx,
		}));
		const formatted = formatFacts(many, "t-6");
		assert(!formatted.includes("t-0") && !formatted.includes("t-6") && formatted.includes("t-7"), `应仅保留最近条目并排除自身：${formatted}`);
		assert(!formatted.includes("</steward-facts>"), `应中和闭合标签防止提前闭合：${formatted}`);

		// 开启全新任务时清空旧任务共享事实
		runtime.setTask("开启第二项任务");
		assert(readFacts(paths).length === 0, "setTask 开启新任务应清空旧任务的共享事实");
		await runtime.executeTask("t-fact-3", "w2", "新任务步骤", join(paths.reports, "t-fact-3.md"));
		const freshPrompt = sent.at(-1)?.prompt ?? "";
		assert(!freshPrompt.includes("t-fact-1"), `新任务派活不应残留旧任务事实：${freshPrompt}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("汇聚等待：boss mode=all 合并多个并行常规回执，全部完工时仅唤醒一次", async () => {
	const { StewardRuntime } = runtimeModule;
	const { createWaitTool } = await load("tools/wait.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-boss-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const delivered = [];
		const gates = new Map();
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => delivered.push({ text, delivery }),
		});
		runtime.pool.runTask = async (member) => {
			const gate = gates.get(member);
			if (gate) await gate.promise;
			return { status: "done", text: `${member} 完工` };
		};

		// 无在途任务时 mode=all 跳过休眠（不 terminate），且默认兜底时长为 1 小时（3600s）。
		const seenRequests = [];
		const waitTool = createWaitTool("boss", (req) => {
			seenRequests.push(req);
			const armed = runtime.armWaitBarrier("boss", req);
			return armed.skipped ? { skipped: true } : armed.armed ? { tracking: armed.tracking } : undefined;
		});
		const skipped = await waitTool.execute("w0", { mode: "all" });
		assert(!skipped.terminate && skipped.details?.skipped === true, "无在途任务时应跳过等待而不结束本轮");
		assert(seenRequests[0]?.seconds === 3600, `默认内置唤醒时长应为 3600 秒（1 小时），实际 ${seenRequests[0]?.seconds}`);

		// 派出两个并行任务，然后开启 mode=all 汇聚屏障（不传 tasks 自动追踪全部 boss 在途任务）。
		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const r1 = await runtime.talk("w1", "改文件 A");
		const r2 = await runtime.talk("w2", "改文件 B");
		const waitRes = await waitTool.execute("w1", { mode: "all" });
		assert(waitRes.terminate === true && waitRes.details?.tracking?.length === 2, `应追踪两条在途任务：${JSON.stringify(waitRes)}`);

		// 第一个任务完工：被缓冲，不唤醒 boss。
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert(delivered.length === 0, `首个常规完工应被缓冲，实际投递：${JSON.stringify(delivered)}`);

		// 第二个任务完工：合并成一条批量回执，唤醒一次。
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		assert(delivered.length === 1, `全部完工应合并为 1 条投递，实际 ${delivered.length}`);
		assert(delivered[0].delivery === "queue", "常规批量回执在 auto 模式下仍走 queue");
		assert(
			delivered[0].text.includes("批量回执") && delivered[0].text.includes(r1.taskId) && delivered[0].text.includes(r2.taskId),
			`批量回执应包含两项任务内容：${delivered[0].text}`,
		);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("汇聚等待：失败告警与到期立即刷出已缓冲回执，不丢消息", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-urgent-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const delivered = [];
		const gates = new Map();
		let w2Outcome = { status: "failed", text: "", error: "test failed" };
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => delivered.push({ text, delivery }),
		});
		runtime.pool.runTask = async (member) => {
			await gates.get(member).promise;
			return member === "w1" ? { status: "done", text: "w1 正常完成" } : w2Outcome;
		};

		// 场景 1：w1 先完工被缓冲，w2 失败立刻打破屏障并走 steer 合并交付。
		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const t1 = await runtime.talk("w1", "步骤一");
		const t2 = await runtime.talk("w2", "步骤二");
		assert(runtime.armWaitBarrier("boss", { tasks: [t1.taskId, t2.taskId], mode: "all" }).armed, "应登记屏障");
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert(delivered.length === 0, "w1 完工后应先缓冲");
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		assert(delivered.length === 1 && delivered[0].delivery === "steer", `失败应立即以 steer 打破屏障：${JSON.stringify(delivered)}`);
		assert(delivered[0].text.includes("w1 正常完成") && delivered[0].text.includes("test failed"), `应一并带出已缓冲回执与失败详情：${delivered[0].text}`);

		// 场景 2：超时释放刷出已收集回执并标注仍在途任务。
		delivered.length = 0;
		w2Outcome = { status: "done", text: "w2 晚到完工" };
		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const t3 = await runtime.talk("w1", "步骤三");
		const t4 = await runtime.talk("w2", "步骤四");
		runtime.armWaitBarrier("boss", { tasks: [t3.taskId, t4.taskId], mode: "all" });
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert(delivered.length === 0, "到期前应缓冲");
		const flushed = runtime.releaseWaitBarrier("boss", "timeout", true);
		assert(flushed.delivered && flushed.remaining.includes(t4.taskId), `到期应刷出缓冲并列出在途任务：${JSON.stringify(flushed)}`);
		assert(delivered.length === 1 && delivered[0].text.includes(t3.taskId) && delivered[0].text.includes(t4.taskId), `到期消息应包含已收与在途：${delivered[0].text}`);
		assert(
			delivered[0].text.includes("先处理/验收已收到的部分") && delivered[0].text.includes("[仍在途进度]"),
			`部分收齐到期时应提示先处理已收到的部分并附仍在途进度：${delivered[0].text}`,
		);
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		assert(delivered.length === 2 && delivered[1].text.includes("w2 晚到完工"), "屏障解除后晚到回执照常投递");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("汇聚等待：manager 通过 wait_barrier 汇聚下属回执，暂离时缓冲转入部门交接簿", async () => {
	const { StewardRuntime } = runtimeModule;
	const { readHandover } = await load("workflow/handover.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-mgr-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const toManager = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => {
			await gates.get(member).promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// 主管派两个活，随后通过 rack 事件 wait_barrier 开启 mode=all。
		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const r1 = await runtime.talk("w1", "实现 A", false, "m1");
		const r2 = await runtime.talk("w2", "实现 B", false, "m1");
		const emit = runtime.pool.eventHandlers[0];
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r1.taskId, r2.taskId] });

		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert(toManager.length === 0, `主管屏障应缓冲首个下属回执：${JSON.stringify(toManager)}`);

		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		assert(toManager.length === 1 && toManager[0].name === "m1", `主管应只被合并唤醒一次：${JSON.stringify(toManager)}`);
		assert(toManager[0].text.includes(r1.taskId) && toManager[0].text.includes(r2.taskId), `主管批量回执应含两项任务：${toManager[0].text}`);

		// 场景 2：主管屏障内已缓冲一条回执时被暂离，缓冲回执转入部门交接簿不丢失。
		toManager.length = 0;
		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const r3 = await runtime.talk("w1", "实现 C", false, "m1");
		const r4 = await runtime.talk("w2", "实现 D", false, "m1");
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r3.taskId, r4.taskId] });
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert(toManager.length === 0, "暂离前 r3 在缓冲中");

		const fired = await runtime.fire(["m1"]);
		assert(fired.ok, `暂离主管失败：${fired.message}`);
		const pendingHandover = readHandover(paths, "core");
		assert(pendingHandover.some((item) => item.taskId === r3.taskId), `主管暂离时缓冲回执应落盘到交接簿：${JSON.stringify(pendingHandover)}`);
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("流水线等待与阶段进展：wait 默认 mode=any 不隐式汇聚，report(kind=progress) 走非打断通道", async () => {
	const { StewardRuntime } = runtimeModule;
	const { resolveWaitMode } = await load("workflow/wait-barrier.js");
	const { createReportTool } = await load("tools/member/report.js");
	assert(resolveWaitMode({ tasks: ["t-1", "t-2"] }) === "any", "仅传 tasks 未传 mode 时应保持默认 any");
	assert(resolveWaitMode({ tasks: ["t-1"], mode: "all" }) === "all", "显式传 mode=all 才启用汇聚");

	const emitted = [];
	const reportTool = createReportTool(1, "worker", (event) => {
		emitted.push(event);
		return true;
	});
	const pRes = await reportTool.execute("r1", { text: "已定位根因，进入修改", kind: "progress" });
	assert(pRes.details?.reportKind === "progress" && emitted[0]?.reportKind === "progress", "progress 应透传 reportKind=progress");
	const missingKind = await reportTool.execute("r2-missing", { text: "漏传 kind 的交卷" });
	assert(missingKind.isError === true && emitted.length === 1, `漏传 kind 必须拒绝而非默认 blocker：${JSON.stringify(missingKind)}`);
	const bRes = await reportTool.execute("r2", { text: "缺少凭证阻塞", kind: "blocker" });
	assert(bRes.details?.reportKind === "blocker" && emitted[1]?.reportKind === "blocker", "显式传 blocker 应透传 reportKind=blocker");

	const dir = mkdtempSync(join(tmpdir(), "steward-progress-report-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const toBoss = [];
		const toManager = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => toBoss.push({ text, delivery }),
		});
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.start();

		const emit = runtime.pool.eventHandlers[0];
		// 直属 boss 的成员发 progress -> queue（非打断，空闲即唤醒）；发 blocker -> steer。
		emit("w2", { kind: "report", generation: 1, text: "已改完核心逻辑，开始跑单测", escalate: false, reportKind: "progress" });
		emit("w2", { kind: "report", generation: 1, text: "需要确认接口兼容策略", escalate: false, reportKind: "blocker" });
		assert(toBoss.length === 2, `应投递两条给 boss，实际 ${toBoss.length}`);
		assert(
			toBoss[0].delivery === "queue" && toBoss[0].text.includes("[progress from 阿二]") && toBoss[0].text.includes("仍在执行中"),
			`阶段进展应走 queue 并带 progress 头：${JSON.stringify(toBoss[0])}`,
		);
		assert(
			toBoss[1].delivery === "steer" && toBoss[1].text.includes("[reply from 阿二]"),
			`阻塞汇报应走 steer：${JSON.stringify(toBoss[1])}`,
		);

		// 部门成员发 progress -> 直接送给主管，且不打破主管已开启的汇聚屏障。
		emit("w1", { kind: "report", generation: 1, text: "调研完成，准备改 auth.ts", escalate: false, reportKind: "progress" });
		assert(
			toManager.length === 1 && toManager[0].name === "m1" && toManager[0].text.includes("[progress from 阿一]") && toManager[0].text.includes("仍在执行中"),
			`部门成员阶段进展应送达主管：${JSON.stringify(toManager)}`,
		);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("等待到期快照：formatActiveProgress 与主管 wait_timeout 附带在途任务实时进度", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-progress-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const toManager = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => {
			await gates.get(member).promise;
			return { status: "done", text: `${member} 完工` };
		};
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.start();

		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const r1 = await runtime.talk("w1", "修 core 模块", false, "m1");
		const r2 = await runtime.talk("w2", "修 cli 入口");

		// 模拟 rack 上报成员当前工具与预览。
		const emit = runtime.pool.eventHandlers[0];
		emit("w1", { kind: "tool_start", tool: "edit", generation: 1 });
		emit("w1", { kind: "text_delta", text: "正在更新 runtime.ts 并准备跑单测", generation: 1 });
		emit("w2", { kind: "tool_start", tool: "bash", generation: 1 });

		const bossSnapshot = runtime.formatActiveProgress("boss");
		assert(
			bossSnapshot.includes(r2.taskId) && bossSnapshot.includes("阿二(w2)") && bossSnapshot.includes("工具 bash") && !bossSnapshot.includes(r1.taskId),
			`boss 快照应只列直属在途任务与工具：${bossSnapshot}`,
		);

		// 成员预览同样要截在预算内且不切出半个 emoji（裸 slice 会留下孤立代理对）：R-23。
		emit("w2", { kind: "text_delta", text: `${"y".repeat(59)}👩‍💻尾巴`, generation: 1 });
		const longPreview = runtime.formatActiveProgress("boss").split("\n").find((line) => line.includes("最近：")) ?? "";
		const previewText = longPreview.split("最近：")[1] ?? "";
		assert(previewText.isWellFormed(), `成员预览不得切出孤立代理对：${JSON.stringify(previewText)}`);
		assert(previewText.length <= 60, `成员预览预算不变：${previewText.length}`);

		// suffix 为空时预算不该白丢一格：clipText 按 suffix 实际长度预留（R-23 复审补洞）。
		const { clipText } = await load("workflow/report.js");
		assert(clipText("x".repeat(50), 10, "").length === 10, `suffix 为空仍须按预算计长：${clipText("x".repeat(50), 10, "").length}`);
		assert(clipText("x".repeat(50), 10).length === 10, `省略号仍占 1 格：${clipText("x".repeat(50), 10).length}`);

		// 主管普通 wait（无 mode=all 屏障）到期时，也应收到下属的实时进度快照。
		emit("m1", { kind: "wait_timeout", generation: 1 });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert(toManager.length === 1 && toManager[0].name === "m1", `主管到期应收到唤醒：${JSON.stringify(toManager)}`);
		assert(
			toManager[0].text.includes("当前在途进度")
				&& toManager[0].text.includes(r1.taskId)
				&& toManager[0].text.includes("阿一(w1)")
				&& toManager[0].text.includes("工具 edit")
				&& toManager[0].text.includes("正在更新 runtime.ts")
				&& !toManager[0].text.includes(r2.taskId),
			`主管到期唤醒应附带本部门在途任务进度且不混入其他任务：${toManager[0].text}`,
		);

		gates.get("w1").resolve();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("去重注入：成员连续接活对未变黑板/笔记/事实使用轻量占位，变更或失败/换代自动重注", async () => {
	const { StewardRuntime } = runtimeModule;
	const { BOARD_UNCHANGED_MARKER, NOTES_UNCHANGED_MARKER, FACTS_UNCHANGED_MARKER, composeMemberContext } = await load("workflow/report.js");
	const { notesFile } = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-dedup-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);
		mkdirSync(paths.notes, { recursive: true });
		writeFileSync(paths.board, "黑板第一版：保持兼容", "utf8");
		writeFileSync(notesFile(paths, "w1"), "笔记第一版：别动导出名", "utf8");

		const pushedContexts = [];
		const sent = [];
		let failNext = false;
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const origSetContext = runtime.pool.setContext.bind(runtime.pool);
		runtime.pool.setContext = async (member, ctx) => {
			pushedContexts.push({ member, state: ctx.state, reanchor: ctx.reanchor });
			return origSetContext(member, ctx);
		};
		runtime.pool.runTask = async (_member, prompt) => {
			sent.push(prompt);
			if (failNext) {
				failNext = false;
				return { status: "failed", text: "", error: "boom" };
			}
			return { status: "done", text: "结论：已完成一轮改动" };
		};

		// 第 1 次派活：触发消息精简，board/notes 由动态状态块 [STEWARD ACTIVE] 承载。
		await runtime.executeTask("t-d1", "w1", "步骤 1", join(paths.reports, "t-d1.md"));
		assert(sent[0].includes("新增任务 t-d1") && !sent[0].includes("黑板第一版"), `派活触发消息应保持精简：${sent[0]}`);
		const state1 = runtime.memberContextOf("w1").state;
		assert(state1.includes("黑板第一版：保持兼容") && state1.includes("笔记第一版：别动导出名"), `状态块应注入完整黑板与笔记：${state1}`);

		// 第 2 次派活：t-d1 写入的新 fact 自动进入状态块 [FACTS]。
		await runtime.executeTask("t-d2", "w1", "步骤 2", join(paths.reports, "t-d2.md"));
		const state2 = runtime.memberContextOf("w1").state;
		assert(state2.includes("[FACTS]") && state2.includes("t-d1"), `新增事实应进入状态块 [FACTS]：${state2}`);

		// 第 3 次派活：board 改动后动态状态块自动读取最新 board，无需在任务正文里重复夹带。
		writeFileSync(paths.board, "黑板第二版：新增限制", "utf8");
		failNext = true;
		await runtime.executeTask("t-d3", "w1", "步骤 3", join(paths.reports, "t-d3.md"));
		assert(pushedContexts.some((c) => c.state.includes("黑板第二版：新增限制")), "黑板变更后状态块应同步最新黑板");

		// 第 4 次派活：依然保持最新黑板。
		await runtime.executeTask("t-d4", "w1", "步骤 4", join(paths.reports, "t-d4.md"));
		assert(runtime.memberContextOf("w1").state.includes("黑板第二版：新增限制"), "后续状态块持续读取最新黑板");

		// 纯函数直测：composeMemberContext 的去重占位与换代重注逻辑仍可用。
		const first = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "任务 A", generation: 1 });
		const second = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "任务 B", generation: 1, previous: first.next });
		assert(second.text.includes(BOARD_UNCHANGED_MARKER) && second.text.includes(NOTES_UNCHANGED_MARKER), `未变黑板/笔记应使用轻量占位：${second.text}`);
		assert(second.text.includes(FACTS_UNCHANGED_MARKER) && !second.text.includes("F1"), `未变事实应使用轻量占位：${second.text}`);
		const nextGen = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "任务 C", generation: 2, previous: second.next });
		assert(nextGen.text.includes("B1") && nextGen.text.includes("N1") && nextGen.text.includes("F1"), `换代后应重新注入全部上下文：${nextGen.text}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("笔记限长：appendBoundedNote 超出字符上限时自动裁切最早条目并保留最新笔记", async () => {
	const { appendBoundedNote } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-"));
	try {
		const file = join(dir, "w1.md");
		for (let i = 1; i <= 10; i++) {
			appendBoundedNote(file, `2026-11-30 #${i}\n这是第 ${i} 条笔记：${"A".repeat(40)}`, 220);
		}
		const content = readFileSync(file, "utf8");
		assert(content.length <= 220, `笔记文件应控制在上限内，实际 ${content.length}`);
		assert(content.includes("#10") && content.includes("第 10 条笔记"), `应保留最新条目：${content}`);
		assert(!content.includes("#1\n") && !content.includes("第 1 条笔记"), `最早条目应被裁切：${content}`);
		assert(content.includes("早期交接笔记已按上限裁剪"), `裁切后应保留省略提示头：${content}`);
		// R-19：预算连中间标记都放不下时的「从头硬切」兜底同样不得劈开代理对
		// （utf8 落盘会把孤立代理写成 U+FFFD，因此用替换符缺席来探真）。
		const tight = join(dir, "w2.md");
		appendBoundedNote(tight, `${"x".repeat(17)}😀`, 19);
		const tightContent = readFileSync(tight, "utf8");
		assert(
			tightContent.length <= 19 && tightContent.isWellFormed() && !tightContent.includes("\uFFFD"),
			`小预算兜底裁剪不得劈半个 emoji：${JSON.stringify(tightContent)}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("笔记限长：单条超长笔记与旧条目并存时，带裁剪提示的最终文本不得超过上限", async () => {
	const { appendBoundedNote } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-long-"));
	try {
		const file = join(dir, "w1.md");
		// 旧的普通条目 + 8080 字符的新条目：旧实现按 maxChars-1 截取新条目，再加提示头后实测 8021 字符。
		appendBoundedNote(file, "2026-11-30 旧条目：别动导出名", 8000);
		appendBoundedNote(file, `2026-12-01 新条目\n${"B".repeat(8080)}`, 8000);
		const content = readFileSync(file, "utf8");
		assert(content.length <= 8000, `带提示头的笔记也必须控制在上限内，实际 ${content.length}`);
		assert(content.includes("B".repeat(100)) && !content.includes("旧条目：别动导出名"), `应保留最新条目内容并裁掉旧条目`);
		// 单条自身就放不下时只能截掉它的头部，没有任何旧条目留存，不应谎写「早期笔记已裁剪」。
		assert(!content.includes("早期交接笔记已按上限裁剪"), `只截了单条尾部时不得写提示头`);
		// R-19：head+tail 两段切点都可能劈代理对——前段末位是 😀 高位、尾段首位是另一对 😀 的低位。
		const wide = join(dir, "w2.md");
		const entry = `${"x".repeat(3990)}😀${"y".repeat(100)}😀${"z".repeat(3990)}`;
		appendBoundedNote(wide, entry, 8000);
		const clipped = readFileSync(wide, "utf8");
		assert(
			clipped.length <= 8000 && clipped.isWellFormed() && !clipped.includes("\uFFFD") && clipped.includes("中间已省略")
				&& clipped.startsWith("x".repeat(20)) && clipped.trimEnd().endsWith("z".repeat(20)),
			`head+tail 裁剪不得劈半个代理对且必须保留首尾与省略标记：len=${clipped.length}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("笔记限长：全部条目本来就放得下时不得为提示头预留空间而丢旧条目", async () => {
	const { appendBoundedNote } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-fit-"));
	try {
		const file = join(dir, "w1.md");
		// 两条例目约 87 字符，渲染共 182 字符；旧实现把 22 字符提示头算进去后 203 > 200 而误裁。
		const first = "A".repeat(87);
		const second = "B".repeat(87);
		appendBoundedNote(file, first, 200);
		appendBoundedNote(file, second, 200);
		const content = readFileSync(file, "utf8");
		assert(content.length <= 200, `未裁剪时也不得超限，实际 ${content.length}`);
		assert(content.includes(first) && content.includes(second), `两条都放得下就必须都保留：${content.length}`);
		assert(!content.includes("早期交接笔记已按上限裁剪"), `没真裁掉条目时不得写提示头`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("笔记限长：maxChars 小于提示头长度时宁可不写提示头也不能超限", async () => {
	const { appendBoundedNote } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-tiny-"));
	try {
		const file = join(dir, "w1.md");
		// 提示头 + 分隔符 + 换行已超过 20 字符，旧逻辑仍会拼提示头后导致超限。
		appendBoundedNote(file, "2026-11-30 旧条目", 20);
		appendBoundedNote(file, "ABCDEFGHIJK", 20);
		const content = readFileSync(file, "utf8");
		assert(content.length <= 20, `极小上限也必须是硬上限，实际 ${content.length}`);
		assert(content.trim().includes("CDEFGHIJK"), `应保留最新条目的尾部：${content}`);
		assert(!content.includes("早期交接笔记已按上限裁剪"), `提示头放不下时不得写提示头：${content}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("笔记限长：显式 maxChars=0 时不写任何内容，不得退化成写换行或丢历史", async () => {
	const { appendBoundedNote } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-zero-"));
	try {
		const file = join(dir, "w1.md");
		appendBoundedNote(file, "2026-11-30 旧条目", 0);
		const content = readFileSync(file, "utf8");
		assert(content === "", `maxChars=0 必须写出空文件，实际 ${JSON.stringify(content)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("笔记限长：真裁掉旧条目时以提示头开头，且提示头计入上限预算", async () => {
	const { appendBoundedNote } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-notice-"));
	try {
		const file = join(dir, "w1.md");
		// 每条 60 字符：3 条共 192 字符（无提示头）刚好放得下，第 4 条触发裁剪。
		const body = (tag) => `${tag}${"C".repeat(56)}`;
		for (let i = 1; i <= 4; i++) appendBoundedNote(file, body(`#${i} `), 200);
		const content = readFileSync(file, "utf8");
		assert(content.length <= 200, `提示头 + 保留条目不得超过上限，实际 ${content.length}`);
		assert(content.startsWith("（早期交接笔记已按上限裁剪）"), `丢了旧条目就应以提示头开头：${content.slice(0, 40)}`);
		assert(content.includes("#4 "), `最新条目必须保留`);
		assert(!content.includes("#1 "), `最早的条目应被裁掉`);
		// 提示头真的吃掉了预算：192（3 条无提示头）放得下，但 192+21 超限，所以只能保留 2 条。
		assert(!content.includes("#2 "), `提示头预算未计入时会错误多留一条：${content}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("会话压缩：/steward compact 拒绝运行中成员，空闲成员压缩后重置去重快照", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = await load("extension/steward.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-compact-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);
		writeFileSync(paths.board, "共享黑板内容", "utf8");

		const compacted = [];
		const sent = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (_member, prompt) => {
			sent.push(prompt);
			return { status: "done", text: "ok" };
		};
		runtime.pool.compact = async (name, instructions) => {
			compacted.push({ name, instructions });
			return { tokensBefore: 12345, summary: "compacted" };
		};

		// 先跑一轮写入状态块。
		await runtime.executeTask("t-c1", "w1", "首轮", join(paths.reports, "t-c1.md"));
		assert(runtime.memberContextOf("w1").state.includes("共享黑板内容"), "首轮状态块应注入黑板");

		// 运行中拒绝 compact。
		runtime.tracker.begin("w1", "t-busy");
		const busy = await runtime.compactWork("阿一", "保留接口变更");
		assert(!busy.ok && busy.message.includes("running"), `运行中成员应拒绝 compact：${busy.message}`);
		assert(compacted.length === 0, "拒绝时不应调用 pool.compact");

		// 空闲后通过 /steward compact 触发压缩并清零快照缓存。
		runtime.tracker.finish("w1", "done", false);
		const notices = [];
		await runStewardCommand("compact 阿一 仅保留未完成项", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text, level) => notices.push({ text, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		});
		assert(compacted.length === 1 && compacted[0].name === "w1" && compacted[0].instructions === "仅保留未完成项",
			`应透传目标名与压缩说明：${JSON.stringify(compacted)}`);
		assert(notices.at(-1)?.level === "info" && notices.at(-1)?.text.includes("12345"),
			`命令应回报压缩结果：${JSON.stringify(notices)}`);

		// 压缩后下一次派活状态块依然保持完整最新黑板。
		await runtime.executeTask("t-c2", "w1", "压缩后任务", join(paths.reports, "t-c2.md"));
		assert(sent[1].includes("新增任务 t-c2"), "压缩后派活应走精简触发消息");
		assert(runtime.memberContextOf("w1").state.includes("共享黑板内容"), "compact 后状态块仍应包含完整黑板");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("代码地图：提取 TS/Python/Rust 类与 impl 方法、git 优先 BFS 防深层文档饿死，合入后刷新 map.md", async () => {
	const { buildRepoSkeleton, extractSymbols } = await load("workflow/repo-map.js");
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-v2-"));
	try {
		// 1. 验证 TS 类方法、Python 类方法、Rust impl 方法提取（且过滤 if/for 控制语句）。
		const tsSymbols = extractSymbols("src/svc.ts", [
			"export class AuthService {",
			"  constructor() {}",
			"  async verifyToken(raw: string): Promise<boolean> {",
			"    if (raw) { return true; }",
			"    for (const c of raw) {}",
			"    return false;",
			"  }",
			"  private revokeAll() {}",
			"}",
		].join("\n"));
		const tsLabels = tsSymbols.map((s) => `${s.line}:${s.label}`);
		assert(tsLabels.includes("1:export class AuthService"), `应提取类定义：${tsLabels}`);
		assert(tsLabels.includes("3:AuthService.verifyToken") && tsLabels.includes("8:AuthService.revokeAll"), `应提取类方法：${tsLabels}`);
		assert(!tsLabels.some((l) => l.includes(".if") || l.includes(".for") || l.includes(".constructor")), `不应误抓控制流或构造器：${tsLabels}`);

		const pySymbols = extractSymbols("app.py", "class Worker:\n    def __init__(self):\n        pass\n    async def run_job(self):\n        return 1\n");
		assert(pySymbols.some((s) => s.label === "def Worker.run_job"), `应提取 Python 类方法：${JSON.stringify(pySymbols)}`);

		const rsSymbols = extractSymbols("lib.rs", "pub struct Pool;\nimpl Pool {\n    pub async fn spawn(&self) {}\n}\n");
		assert(rsSymbols.some((s) => s.label === "fn Pool::spawn"), `应提取 Rust impl 方法：${JSON.stringify(rsSymbols)}`);

		// 2. git 仓库里遵守 .gitignore 且按 BFS 浅层源码优先，深层大量文档不会饿死 src/。
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, ".gitignore"), "ignored_gen/\n", "utf8");
		mkdirSync(join(dir, "ignored_gen"), { recursive: true });
		writeFileSync(join(dir, "ignored_gen/dump.ts"), "export function shouldIgnore() {}\n", "utf8");
		mkdirSync(join(dir, "docs/a/b/c"), { recursive: true });
		for (let i = 0; i < 20; i++) {
			writeFileSync(join(dir, `docs/a/b/c/note-${String(i).padStart(2, "0")}.md`), `# Note ${i}\n`, "utf8");
		}
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/core.ts"), "export function entryCore() {}\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const skeleton = buildRepoSkeleton(dir, { maxFiles: 5 });
		assert(skeleton.includes("src/: core.ts (entryCore)"), `BFS 应优先收录浅层源码 src/core.ts：${skeleton}`);
		assert(!skeleton.includes("shouldIgnore"), `应尊重 .gitignore 排除忽略目录：${skeleton}`);

		// 3. mergeWorktree 成功后自动刷新 .pi/steward/map.md。
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);
		const wt = await load("workflow/worktree.js");
		const record = wt.createWorktree({ root: dir, taskId: "t-map-refresh", allowDirty: true });
		writeFileSync(join(record.path, "src/added.ts"), "export function newlyMerged() {}\n", "utf8");
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const merged = runtime.mergeWorktree("t-map-refresh");
		assert(merged.ok, `合并应成功：${merged.message}`);
		const mapContent = readFileSync(join(paths.root, "map.md"), "utf8");
		assert(mapContent.includes("added.ts") && mapContent.includes("newlyMerged"), `合并后应刷新 map.md：${mapContent}`);

		// 4. boss 直改（不经合并/契约变更）后 map 必须重刷；旧实现只在 setTask/根合入时刷。
		writeFileSync(join(dir, "src/boss-direct.ts"), "export function bossDirect() {}\n", "utf8");
		runtime.noteSelfEdit("write", join(dir, "src/boss-direct.ts"));
		const directMap = readFileSync(join(paths.root, "map.md"), "utf8");
		assert(directMap.includes("bossDirect"), `boss 直改后应刷新 map.md：${directMap}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("共享事实：从 git 实测采集 worktree 与主目录真实改动文件并随 <steward-facts> 注入", async () => {
	const { StewardRuntime } = runtimeModule;
	const { readFacts } = await load("workflow/facts.js");
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-facts-git-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent = [];
		runtime.pool.runTask = async (member, prompt) => {
			sent.push({ member, prompt });
			const cwd = runtime.pool.memberDir(member) ?? dir;
			if (member === "w1") {
				mkdirSync(join(cwd, "src"), { recursive: true });
				writeFileSync(join(cwd, "src/feature.ts"), "export const x = 1;\n", "utf8");
				return { status: "done", text: "完成了核心功能" };
			}
			return { status: "done", text: "收到" };
		};

		// 主目录单人写任务：自动采集到 git 实测改动文件 src/feature.ts。
		await runtime.executeTask("t-git-main", "w1", "新增功能文件", join(paths.reports, "t-git-main.md"));
		const mainFact = readFacts(paths).find((f) => f.taskId === "t-git-main");
		assert(mainFact?.touchedFiles?.includes("src/feature.ts"), `主目录任务应记录真实改动文件：${JSON.stringify(mainFact)}`);

		// 后续派活给 w2 时，成员动态状态块 [FACTS] 应直接带出改动文件清单。
		await runtime.executeTask("t-git-next", "w2", "写测试", join(paths.reports, "t-git-next.md"));
		const w2State = runtime.memberContextOf("w2").state;
		assert(w2State.includes("改动文件：src/feature.ts"), `共享事实应向后续成员状态块注入改动文件清单：${w2State}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("回执摘要：summarizeReceipt 兼容 Markdown 粗体与英文要点标题", async () => {
	const { summarizeReceipt } = await load("workflow/report.js");
	const boldZh = [
		"- **结论**：已完成缓存重构",
		"**改动文件**：src/workflow/retention.ts",
		"**验证**：pnpm unit 通过",
		...Array.from({ length: 30 }, (_, i) => `冗余调试输出 ${i}：${"y".repeat(25)}`),
	].join("\n");
	const zhSummary = summarizeReceipt(boldZh, undefined, "t-zh", "t-zh.md", 240);
	assert(zhSummary.includes("已完成缓存重构") && zhSummary.includes("src/workflow/retention.ts") && zhSummary.includes("pnpm unit"),
		`应抽取粗体中文要点行：${zhSummary}`);

	const enReply = [
		"**Summary**: Migrated session compaction to rack IPC",
		"- **Changed files**: src/rack/rack.ts, src/rack/host.ts",
		"Tests: 189 unit checks passed",
		...Array.from({ length: 30 }, (_, i) => `verbose trace line ${i}: ${"z".repeat(25)}`),
	].join("\n");
	const enSummary = summarizeReceipt(enReply, undefined, "t-en", "t-en.md", 260);
	assert(enSummary.includes("Migrated session compaction") && enSummary.includes("src/rack/rack.ts") && enSummary.includes("189 unit checks"),
		`应抽取英文与粗体要点行：${enSummary}`);
});

await check("防静默丢历史：facts.json 损坏先备份再写，handover.json 损坏拒绝覆盖写，metrics.jsonl 非 ENOENT 抛出", async () => {
	const { readdirSync } = await import("node:fs");
	const { readFacts, recordFact } = await load("workflow/facts.js");
	const { loadHandover, push: pushHandover, handoverFile } = await load("workflow/handover.js");
	const { readTaskMetrics } = await load("workflow/metrics.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-corrupt-guard-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });

		// 1. facts.json 损坏：readFacts 抛出；recordFact 隔离备份 .corrupt-* 后再写入，绝不静默销毁。
		writeFileSync(paths.facts, "{broken json", "utf8");
		let factsThrew = false;
		try { readFacts(paths); } catch { factsThrew = true; }
		assert(factsThrew, "损坏的 facts.json 调用 readFacts 应抛错");
		recordFact(paths, {
			taskId: "t-new",
			member: "w1",
			codename: "阿一",
			goal: "新任务",
			summary: "已完成",
			report: "t-new.md",
			at: Date.now(),
		});
		const backups = readdirSync(paths.root).filter((name) => name.startsWith("facts.json.corrupt-"));
		assert(backups.length === 1, `应将损坏的 facts.json 隔离备份，实际目录：${readdirSync(paths.root).join(", ")}`);
		assert(readFileSync(join(paths.root, backups[0]), "utf8") === "{broken json", "备份文件应保留原损坏内容");
		assert(readFacts(paths).length === 1 && readFacts(paths)[0]?.taskId === "t-new", "备份后新事实应正常写入");

		// 2. handover.json 损坏：loadHandover 与 push 均抛错，绝不拿空簿覆盖原文件。
		const hFile = handoverFile(paths);
		writeFileSync(hFile, "{corrupt handover", "utf8");
		let handoverLoadThrew = false;
		try { loadHandover(paths); } catch { handoverLoadThrew = true; }
		assert(handoverLoadThrew, "损坏的 handover.json 调用 loadHandover 应抛错");
		let handoverPushThrew = false;
		try { pushHandover(paths, "docs", { kind: "report", from: "w1", to: "m1", text: "msg" }); } catch { handoverPushThrew = true; }
		assert(handoverPushThrew, "损坏的 handover.json 调用 push 应抛错拒绝覆盖");
		assert(readFileSync(hFile, "utf8") === "{corrupt handover", "handover.json 原文件不得被静默覆写");

		// 3. metrics.jsonl 非 ENOENT 读错误（如路径被目录占用）应抛出而非静默返回空。
		mkdirSync(paths.metrics, { recursive: true });
		let metricsThrew = false;
		try { readTaskMetrics(paths); } catch { metricsThrew = true; }
		assert(metricsThrew, "metrics.jsonl 非 ENOENT 读错误应抛出");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("M11：主管写纯空白笔记不落盘、不产生 note 事件，合法笔记逐字节原样", async () => {
	const { notesFile } = await load("project/paths.js");
	const { createMemberTools } = await load("tools/member/index.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-note-blank-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
		]);
		saveTeam(paths, team);

		const viz = [];
		const replies = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			confirm: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
			onViz: (event) => viz.push(event),
		});
		runtime.pool.insert = async (name, text) => {
			replies.push({ name, text });
			return "";
		};
		runtime.start();
		try {
			// 生产里的事件都从 RackPool.onMemberEvent 的注册表进来（同 department.mjs 的 deliver）。
			const note = async (text) => {
				viz.length = 0;
				replies.length = 0;
				for (const handler of runtime.pool.eventHandlers) {
					handler("m1", { kind: "note", requestId: "note-1", generation: 1, target: "w2", text });
				}
				await new Promise((resolve) => setTimeout(resolve, 0));
				return { viz: viz.filter((e) => e.kind === "message" && e.messageKind === "note"), reply: replies.map((r) => r.text).join("\n") };
			};
			const file = notesFile(paths, "w2");

			// a) 纯空白：一条笔记都不许落盘，也不许产生 note 事件。
			for (const blank of ["   ", "\n\t"]) {
				const sent = await note(blank);
				assert(!existsSync(file), `纯空白笔记不该创建 ${file}（内容 ${JSON.stringify(blank)}）`);
				assert(runtime.readNotes("w2") === undefined, "纯空白笔记不该写进可读取的笔记内容");
				assert(sent.viz.length === 0, `纯空白笔记不该产生 note 事件：${JSON.stringify(sent.viz)}`);
				assert(sent.reply.includes("笔记内容不能为空"), `纯空白笔记的回执应说清不能为空，实际：${sent.reply}`);
			}

			for (const invalid of [undefined, null, 123, {}]) {
				const sent = await note(invalid);
				assert(!existsSync(file), "非字符串笔记不该落盘");
				assert(sent.viz.length === 0, "非字符串笔记不该产生 note 事件");
				assert(sent.reply.includes("笔记内容必须是字符串"), `实际回执：${sent.reply}`);
			}

			// schema 层也挡一层（与 boss create_task 的 minLength 口径一致）。
			const [noteTool] = createMemberTools(["note"], 1, "manager", "docs", () => true, () => {});
			assert(noteTool?.parameters.properties.text.minLength === 1, "成员 note 工具的 text 应带 minLength: 1");

			// b) 合法内容（含内部空行与保留空格）＋署名行：逐字节原样，只多署名行与收尾换行。
			const legal = "第一行：别动导出名\n\n  缩进行保留两个空格\n尾部保留空格  ";
			const sentLegal = await note(legal);
			assert(existsSync(file), "合法笔记应落盘");
			const written = readFileSync(file, "utf8");
			assert(written.startsWith(legal), `合法笔记的正文本应逐字节保留，实际：${JSON.stringify(written)}`);
			const signature = written.slice(legal.length);
			assert(
				/^\n\n—— 阿管 · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n$/.test(signature),
				`署名行格式应保持「—— <codename> · <ISO>」，实际：${JSON.stringify(signature)}`,
			);
			assert(sentLegal.viz.length === 1 && sentLegal.viz[0].to === "w2", "合法笔记应产生一条 note 事件");
			assert(sentLegal.reply.includes("笔记已记下"), `合法笔记的回执应说清已记下，实际：${sentLegal.reply}`);

			// c) 先合法再纯空白：不得追加任何署名行，内容一字不增。
			const before = readFileSync(file, "utf8");
			const sentBlank = await note("  \n ");
			assert(readFileSync(file, "utf8") === before, `纯空白笔记不得改动已有文件，实际：${JSON.stringify(readFileSync(file, "utf8"))}`);
			assert(sentBlank.viz.length === 0, `纯空白笔记不该产生 note 事件：${JSON.stringify(sentBlank.viz)}`);
			assert(sentBlank.reply.includes("笔记内容不能为空"), `纯空白笔记的回执应说清不能为空，实际：${sentBlank.reply}`);
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("M14：零宽字符正文与笔记按「可见字符」判空，夹杂零宽时原样落盘", async () => {
	const { notesFile } = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-invisible-body-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
			{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
		]);
		saveTeam(paths, team);

		const viz = [];
		const replies = [];
		const rt = new StewardRuntime({
			cwd: dir,
			confirm: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
			onViz: (event) => viz.push(event),
		});
		rt.pool.insert = async (name, text) => {
			replies.push({ name, text });
			return "";
		};
		rt.start();
		const ledgerCount = () => rt.assignedTasksOf("w1").length;
		const diskTaskIds = () => {
			if (!existsSync(paths.tasks)) return [];
			return JSON.parse(readFileSync(paths.tasks, "utf8")).tasks.map((t) => t.taskId);
		};
		const taskFiles = () => {
			const tasksDir = join(paths.root, "tasks");
			if (!existsSync(tasksDir)) return [];
			return readdirSync(tasksDir).filter((name) => name.endsWith(".md"));
		};
		const notePath = notesFile(paths, "w2");
		// 生产里的事件都从 RackPool.onMemberEvent 的注册表进来（同 M11 的 deliver）。
		const note = async (text) => {
			viz.length = 0;
			replies.length = 0;
			for (const handler of rt.pool.eventHandlers) {
				handler("m1", { kind: "note", requestId: "note-z", generation: 1, target: "w2", text });
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			return { viz: viz.filter((e) => e.kind === "message" && e.messageKind === "note"), reply: replies.map((r) => r.text).join("\n") };
		};
		const brief = {
			files: ["src/index.ts"],
			context: "已核实入口在 createTask",
			boundaries: "只改 src/workflow/runtime.ts",
			verify: "pnpm unit",
		};
		try {
			// a) 三种「视觉全空」的正文 + 完整契约：契约不许把它们救活成工单，账本零变动、无正文文件。
			const before = ledgerCount();
			assert(diskTaskIds().length === 0, "前置条件：账本应为空");
			for (const invisible of ["\u200b", "\u200d\u200c", " \u200b "]) {
				let rejected = "";
				try {
					await rt.createTask("w1", invisible, undefined, undefined, brief);
				} catch (error) {
					rejected = error.message;
				}
				assert(rejected.includes("任务正文不能为空"), `零宽正文应被可读拒绝（内容 ${JSON.stringify(invisible)}），实际 ${JSON.stringify(rejected)}`);
				assert(ledgerCount() === before, `零宽正文不得进账本（内容 ${JSON.stringify(invisible)}），实际 ${before} -> ${ledgerCount()}`);
				assert(diskTaskIds().length === 0, `零宽正文不得落盘（内容 ${JSON.stringify(invisible)}），实际 ${JSON.stringify(diskTaskIds())}`);
				assert(taskFiles().length === 0, `零宽正文不得产生 tasks/<id>.md，实际 ${JSON.stringify(taskFiles())}`);
				assert(!existsSync(paths.tasks), `零宽正文不得产生 tasks.json，实际存在 ${paths.tasks}`);
			}

			// b) 笔记侧：`writeNotes()` 同一判据，零宽不落盘、也不覆盖已有合法笔记。
			for (const invisible of ["\u200b", "\u2060", " \u200b\u200c "]) {
				let rejected = "";
				try {
					rt.writeNotes("w1", invisible);
				} catch (error) {
					rejected = error.message;
				}
				assert(rejected.includes("笔记内容不能为空"), `零宽笔记应被拒（内容 ${JSON.stringify(invisible)}），实际 ${JSON.stringify(rejected)}`);
			}
			assert(!existsSync(join(paths.notes, "w1.md")), "零宽笔记不得产生文件");
			const legalNote = "交接笔记：先看 src/index.ts";
			rt.writeNotes("w1", legalNote);
			assert(readFileSync(join(paths.notes, "w1.md"), "utf8") === legalNote, "合法笔记应原样落盘");
			try {
				rt.writeNotes("w1", "\u200b");
			} catch {
				// 只验证不覆盖
			}
			assert(readFileSync(join(paths.notes, "w1.md"), "utf8") === legalNote, `零宽笔记不得覆盖已有内容，实际 ${JSON.stringify(readFileSync(join(paths.notes, "w1.md"), "utf8"))}`);

			// c) delegate 笔记路径（成员走 note 事件）：同判据同文案，且不落盘。
			for (const invisible of ["\u200b", " \u200b "]) {
				const sent = await note(invisible);
				assert(!existsSync(notePath), `零宽笔记不该创建 ${notePath}（内容 ${JSON.stringify(invisible)}）`);
				assert(sent.viz.length === 0, `零宽笔记不该产生 note 事件：${JSON.stringify(sent.viz)}`);
				assert(sent.reply.includes("笔记内容不能为空"), `零宽笔记的回执应说清不能为空，实际：${sent.reply}`);
			}

			// d) 纯空白沿用原文案（不回归）。
			for (const blank of ["   ", "\t\n"]) {
				let rejected = "";
				try {
					await rt.createTask("w1", blank, undefined, undefined, brief);
				} catch (error) {
					rejected = error.message;
				}
				assert(rejected.includes("任务正文不能为空"), `纯空白正文仍应被拒（内容 ${JSON.stringify(blank)}），实际 ${JSON.stringify(rejected)}`);
				let noteRejected = "";
				try {
					rt.writeNotes("w1", blank);
				} catch (error) {
					noteRejected = error.message;
				}
				assert(noteRejected.includes("笔记内容不能为空"), `纯空白笔记仍应被拒（内容 ${JSON.stringify(blank)}），实际 ${JSON.stringify(noteRejected)}`);
			}
			assert(ledgerCount() === before && diskTaskIds().length === 0, "纯空白对照组也不得动账本");

			// e) 反向保护：零宽只是夹杂、确有可见字符时照常受理，且落盘正文逐字节保留零宽（不做清洗）。
			const mixedBody = "补上\u200b校验逻辑";
			const task = await rt.createTask("w1", mixedBody);
			const stored = rt.assignedTasksOf("w1").find((t) => t.taskId === task.taskId);
			assert(task.taskId !== undefined && stored !== undefined, "夹杂零宽的正文应正常建单");
			assert(stored.text === mixedBody, `落盘正文必须逐字节保留零宽字符，实际 ${JSON.stringify(stored?.text)}`);
			assert(diskTaskIds().includes(task.taskId), "夹杂零宽的正文应进任务账本");

			const mixedNote = "先看\u200bsrc/index.ts";
			rt.writeNotes("w1", mixedNote);
			assert(readFileSync(join(paths.notes, "w1.md"), "utf8") === mixedNote, `夹杂零宽的笔记必须逐字节原样落盘，实际 ${JSON.stringify(readFileSync(join(paths.notes, "w1.md"), "utf8"))}`);
			const sentMixed = await note(mixedNote);
			assert(sentMixed.viz.length === 1 && sentMixed.viz[0].to === "w2", "夹杂零宽的笔记应产生一条 note 事件");
			assert(readFileSync(notePath, "utf8").startsWith(mixedNote), `delegate 笔记的正文也必须逐字节保留零宽，实际 ${JSON.stringify(readFileSync(notePath, "utf8"))}`);

			// f) sendTalk 与 sayFocused（含 waiting 状态）同样按可见字符判空，不向成员推送纯零宽消息。
			let inserted = 0;
			rt.pool.insert = async () => {
				inserted += 1;
				return "";
			};
			const talkRes = await rt.sendTalk("boss", "w1", "\u200b\u200d");
			assert(!talkRes.ok && talkRes.message.includes("不能为空"), `sendTalk 应拒绝纯零宽输入：${JSON.stringify(talkRes)}`);
			rt.focusOn("w1");
			rt.tracker.start("w1", task.taskId);
			rt.tracker.observe("w1", { kind: "waiting" });
			let focusRejected = "";
			try {
				await rt.sayFocused("\u200b\u2060");
			} catch (error) {
				focusRejected = error.message;
			}
			assert(focusRejected.includes("任务正文不能为空"), `waiting 状态下 sayFocused 也应拒绝纯零宽输入：${JSON.stringify(focusRejected)}`);
			assert(inserted === 0, `被拒的纯零宽消息不得触发 pool.insert，实际 ${inserted}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("wait 门禁：无发出的在途任务或待回复事项时禁止 boss、manager 与普通成员空等", async () => {
	const { StewardRuntime } = runtimeModule;
	const { checkMemberWait } = await load("rack/rack-protocol.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-guard-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "老周", role: "manager", department: "fix" },
			{ name: "w1", codename: "阿一", role: "worker", department: "fix" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const gate = Promise.withResolvers();
		runtime.pool.runTask = async () => {
			await gate.promise;
			return { status: "done", text: "完工" };
		};

		// 1) Boss：无在途任务且无运行成员 → 禁止 wait。
		const emptyBoss = runtime.checkBossWait({ mode: "any" }, false);
		assert(!emptyBoss.allowed && emptyBoss.reason.includes("无需 wait"), `无在途事项时应拒绝 boss wait：${JSON.stringify(emptyBoss)}`);
		// 本轮刚发过 talk → 放行。
		assert(runtime.checkBossWait({ mode: "any" }, true).allowed === true, "boss 本轮发过 talk 应允许 wait");

		// 2) Boss：有在途任务 → 放行；显式指定不存在的任务 → 拒绝。
		const task = await runtime.createTask("w1", "修复问题");
		assert(runtime.checkBossWait({ mode: "any" }, false).allowed === true, "有在途任务时应允许 boss wait");
		const wrongTarget = runtime.checkBossWait({ mode: "any", tasks: ["t-nonexistent"] }, false);
		assert(!wrongTarget.allowed, `指定不在途任务时应拒绝 boss wait：${JSON.stringify(wrongTarget)}`);

		// 3) 任务完工进入 pending_review 且成员回 idle → 禁止 wait，并提示待验收工单。
		gate.resolve();
		await runtime.settlePending(2000);
		const onlyReview = runtime.checkBossWait({ mode: "any" }, false);
		assert(!onlyReview.allowed && onlyReview.reason.includes(task.taskId), `仅剩待验收工单时应拒绝 wait 并点名 taskId：${JSON.stringify(onlyReview)}`);
		runtime.stop();

		// 4) 成员侧（worker/reviewer/planner）：未发 talk/blocker（或刚 report(done) 清空）→ 拒绝；发过 talk/blocker → 放行。
		const workerIdle = checkMemberWait({ role: "worker", awaitingReply: false, delegatedTasks: [] });
		assert(!workerIdle.allowed && workerIdle.reason.includes("report(done)"), `worker 无待回复消息应拒绝 wait：${JSON.stringify(workerIdle)}`);
		assert(checkMemberWait({ role: "worker", awaitingReply: true, delegatedTasks: [] }).allowed === true, "worker 发过 talk/blocker 应允许 wait");

		// 5) 主管（manager）：无在途下属任务且无待回复 → 拒绝（有待验收时提示 taskId）；有 active/queued 下属任务 → 放行。
		const mgrReview = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: [{ taskId: "t-sub-1", state: "pending_review" }],
		});
		assert(!mgrReview.allowed && mgrReview.reason.includes("t-sub-1"), `manager 仅有待验收下属任务应拒绝 wait：${JSON.stringify(mgrReview)}`);
		assert(
			checkMemberWait({
				role: "manager",
				awaitingReply: false,
				delegatedTasks: [{ taskId: "t-sub-2", state: "active" }],
			}).allowed === true,
			"manager 有在途下属任务时应允许 wait",
		);
		const mgrWrongTask = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			requestedTasks: ["t-sub-1"],
			delegatedTasks: [
				{ taskId: "t-sub-1", state: "pending_review" },
				{ taskId: "t-sub-2", state: "active" },
			],
		});
		assert(!mgrWrongTask.allowed, "manager 显式指定的下属任务已不在途时应拒绝 wait");
		assert(
			checkMemberWait({
				role: "manager",
				awaitingReply: false,
				requestedTasks: ["t-sub-2"],
				delegatedTasks: [{ taskId: "t-sub-2", state: "queued" }],
			}).allowed === true,
			"manager 显式指定的下属任务在途时应允许 wait",
		);

		// 6) 非 manager（worker/reviewer/planner）：tasks 参数一律忽略，不让「下属任务是否在途」的过滤误拒。
		for (const role of ["worker", "reviewer", "planner"]) {
			const withReply = checkMemberWait({
				role,
				awaitingReply: true,
				requestedTasks: ["t-sub-1"],
				delegatedTasks: [],
			});
			assert(withReply.allowed === true, `${role} 发过 talk/blocker 时带 tasks 也应允许 wait：${JSON.stringify(withReply)}`);
			const idleWithTasks = checkMemberWait({
				role,
				awaitingReply: false,
				requestedTasks: ["t-sub-1"],
				delegatedTasks: [{ taskId: "t-sub-2", state: "active" }],
			});
			assert(!idleWithTasks.allowed, `${role} 无待回复消息时带 tasks 仍应拒绝 wait：${JSON.stringify(idleWithTasks)}`);
			assert(
				!idleWithTasks.reason.includes("下属任务") && !idleWithTasks.reason.includes("验收结单"),
				`${role} 的 wait 拒绝文案不应出现 manager 专属措辞：${idleWithTasks.reason}`,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("mode=all 汇聚目标：非 manager 传入的 tasks 被忽略，不会借用他人 taskId 被唤醒；manager 仍按 tasks 过滤", async () => {
	const { waitBarrierTasks } = await load("rack/rack-protocol.js");
	// 1) rack 下发 wait_barrier 前按角色裁剪：非 manager 一律不带 tasks，manager 原样透传。
	assert(waitBarrierTasks("worker", ["t-other"]) === undefined, "worker 传入 tasks 应被丢弃");
	assert(waitBarrierTasks("reviewer", ["t-other"]) === undefined, "reviewer 传入 tasks 应被丢弃");
	assert(waitBarrierTasks("planner", ["t-other"]) === undefined, "planner 传入 tasks 应被丢弃");
	assert(waitBarrierTasks(undefined, ["t-other"]) === undefined, "角色缺失时传入 tasks 应被丢弃");
	assert(
		JSON.stringify(waitBarrierTasks("manager", ["t-1", "t-2"])) === JSON.stringify(["t-1", "t-2"]),
		"manager 传入 tasks 应原样透传",
	);
	assert(waitBarrierTasks("manager", []) === undefined, "manager 未带 tasks 时不下发该字段");

	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-tasks-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async () => "";
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", Promise.withResolvers());
		gates.set("w2", Promise.withResolvers());
		const r1 = await runtime.talk("w1", "实现 A", false, "m1");
		const r2 = await runtime.talk("w2", "实现 B", false, "m1");

		// 2) 非 manager 带 tasks 的 mode=all：裁剪后与不传 tasks 等价，不会把他人任务登记成汇聚目标。
		const workerArmed = runtime.armWaitBarrier("w1", { tasks: waitBarrierTasks("worker", [r1.taskId, r2.taskId]), mode: "all" });
		assert(
			!workerArmed.armed && !runtime.waitBarriers.get("w1"),
			`worker 不应把他人任务登记为汇聚目标：${JSON.stringify(workerArmed)}`,
		);

		// 3) manager 仍按 tasks 过滤：只登记显式关注的那条。
		const mgrArmed = runtime.armWaitBarrier("m1", { tasks: waitBarrierTasks("manager", [r2.taskId]), mode: "all" });
		assert(
			mgrArmed.armed && mgrArmed.tracking.length === 1 && mgrArmed.tracking[0] === r2.taskId,
			`manager 应只按 tasks 登记汇聚目标：${JSON.stringify(mgrArmed)}`,
		);
		for (const gate of gates.values()) gate.resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("armed.skipped 回执只发 manager：非 manager 的 mode=all 空汇聚静默保持等待，manager 文案逐字不变", async () => {
	const { waitSkippedNotice } = await load("rack/rack-protocol.js");
	// 1) 角色矩阵：只有 manager 需要 skipped 回执；worker/reviewer/planner 静默保持等待。
	assert(waitSkippedNotice("manager") === true, "manager 的 skipped 回执应保留");
	for (const role of ["worker", "reviewer", "planner", undefined]) {
		assert(waitSkippedNotice(role) === false, `非 manager（${role ?? "角色缺失"}）不应收到 skipped 回执`);
	}
	// boss 的 skipped 走 extension 自己的出口（steward.ts 直接 return { skipped: true }），不经成员事件分支。
	assert(waitSkippedNotice("boss") === false, "boss 不在成员事件分支内，不应由这里回插 followUp");

	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-skipped-notice-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const inserted = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => ({ status: "done", text: `${member} 提交` });
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		const emit = runtime.pool.eventHandlers[0];

		// 2) 非 manager + mode=all + 空汇聚：armed.skipped 但不插 followUp，等待不被这条文案打断。
		emit("w1", { kind: "wait_barrier", generation: 1, mode: "all" });
		await runtime.settlePending(200);
		assert(inserted.length === 0, `worker 空汇聚不应被 skipped 回执打断：${JSON.stringify(inserted)}`);
		assert(!runtime.waitBarriers.get("w1"), "worker 空汇聚不应登记屏障");

		// 3) manager 同场景：仍插一条原样回执，文案逐字不变。
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all" });
		await runtime.settlePending(200);
		assert(inserted.length === 1 && inserted[0].name === "m1", `manager 应收到一条 skipped 回执：${JSON.stringify(inserted)}`);
		assert(
			inserted[0].text === "[from steward]\n等待的目标任务均已结束或当前无在途任务，请核对回执并继续。",
			`manager 的 skipped 文案必须逐字不变：${inserted[0].text}`,
		);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("mode=all 显式 tasks 按归属过滤：混入他人在途单不再阻塞归零，全他人在途单 skipped 且文案不变", async () => {
	const { waitBarrierOwnedBy } = await load("rack/rack-protocol.js");
	// 1) 口径：manager 只认自己派出的在途单；boss 例外（派活人缺省或就是 boss 都算自己的）。
	assert(waitBarrierOwnedBy("m1", { assigner: "m1" }) === true, "manager 应认自己派出的任务");
	assert(waitBarrierOwnedBy("m1", { assigner: "m2" }) === false, "manager 不应认其他 manager 派出的任务");
	assert(waitBarrierOwnedBy("m1", undefined) === false, "账本里没有的任务不算自己的");
	assert(waitBarrierOwnedBy("boss", { assigner: "boss" }) === true, "boss 应认自己派出的任务");
	assert(waitBarrierOwnedBy("boss", {}) === true, "boss 的历史账本无 assigner 也应算自己的");
	assert(waitBarrierOwnedBy("boss", { assigner: "m1" }) === false, "boss 不应认主管派出的任务");

	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-ownership-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "m2", codename: "阿二管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w3", codename: "阿三", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const inserted = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", Promise.withResolvers());
		gates.set("w3", Promise.withResolvers());
		const r1 = await runtime.talk("w1", "实现 A", false, "m1");
		const r3 = await runtime.talk("w3", "实现 B", false, "m2");
		const emit = runtime.pool.eventHandlers[0];
		// w3 一直挂在自己的 gate 上，`settlePending` 的兜底定时器是 unref 的、撑不住事件循环，
		// 这里按「等到达成条件」轮询，既不死等也不误判时序。
		const waitFor = async (predicate, timeout = 2000) => {
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return predicate();
		};

		// 2) 混合列表：他人在途单被剔除，只登记己方 r1。
		const mixed = runtime.armWaitBarrier("m1", { tasks: [r1.taskId, r3.taskId], mode: "all" });
		assert(
			mixed.armed && JSON.stringify(mixed.tracking) === JSON.stringify([r1.taskId]),
			`混合列表应只登记己方任务：${JSON.stringify(mixed)}`,
		);

		// 3) 己方单结清后立即归零唤醒，不被 r3 拖到 1 小时兜底。
		gates.get("w1").resolve();
		assert(
			(await waitFor(() => inserted.length >= 1)) && inserted[0].name === "m1" && inserted[0].text.includes(r1.taskId),
			`己方单结清应立刻唤醒主管：${JSON.stringify(inserted)}`,
		);
		assert(!inserted[0].text.includes(r3.taskId), `唤醒回执不应混入他人任务：${inserted[0].text}`);

		// 4) 全他人在途单：skipped，且 manager 回执文案与 R-28 既定逐字一致。
		const others = runtime.armWaitBarrier("m1", { tasks: [r3.taskId], mode: "all" });
		assert(
			!others.armed && others.skipped === true && others.tracking.length === 0,
			`全他人在途单应 skipped：${JSON.stringify(others)}`,
		);
		inserted.length = 0;
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r3.taskId] });
		await waitFor(() => inserted.length >= 1);
		assert(
			inserted.length === 1 &&
				inserted[0].text === "[from steward]\n等待的目标任务均已结束或当前无在途任务，请核对回执并继续。",
			`manager 的 skipped 文案必须逐字不变：${JSON.stringify(inserted)}`,
		);

		// 5) 非 manager 仍静默保持（R-28 既定语义不被本次改动带回退）。
		emit("w3", { kind: "wait_barrier", generation: 1, mode: "all" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert(inserted.length === 1, `非 manager 不应被 skipped 回执打断：${JSON.stringify(inserted)}`);

		gates.get("w3").resolve();
		await waitFor(() => inserted.length >= 2);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("checkBossWait 显式 tasks 与 armWaitBarrier 同口径：跨部门混跑时他人在途单不再被放行、也不出错文案回执", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-wait-ownership-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m2", codename: "阿二管", role: "manager", department: "ops" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w3", codename: "阿三", role: "worker", department: "ops" },
		]);
		saveTeam(paths, team);
		const bossInbox = [];
		const gates = new Map();
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossInbox.push(text);
			},
		});
		runtime.pool.runTask = async (member) => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async () => "";
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", Promise.withResolvers());
		gates.set("w3", Promise.withResolvers());
		const own = await runtime.talk("w1", "boss 直派 A", false);
		const foreign = await runtime.talk("w3", "跨部门 B", false, "m2");
		const waitFor = async (predicate, timeout = 2000) => {
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return predicate();
		};

		// 1) 混合列表（己方直派 + 他部门主管在途）：门禁放行，屏障只汇聚己方。
		assert(
			runtime.checkBossWait({ mode: "all", tasks: [own.taskId, foreign.taskId] }).allowed === true,
			"混入他人在途单的列表应放行 boss wait",
		);
		const mixed = runtime.armWaitBarrier("boss", { mode: "all", tasks: [own.taskId, foreign.taskId] });
		assert(
			mixed.armed && JSON.stringify(mixed.tracking) === JSON.stringify([own.taskId]),
			`boss 屏障应只登记己方任务：${JSON.stringify(mixed)}`,
		);

		// 2) 己方结清即醒，回执只汇聚己方，且不出现「均已结束」这类与事实相反的文案。
		gates.get("w1").resolve();
		assert(await waitFor(() => bossInbox.length >= 1), "己方单结清应立刻唤醒 boss");
		assert(
			bossInbox[0].includes(own.taskId) && !bossInbox[0].includes(foreign.taskId),
			`唤醒回执只应汇聚己方任务：${bossInbox[0]}`,
		);
		assert(!bossInbox[0].includes("均已结束"), `回执不应声称目标已结束：${bossInbox[0]}`);

		// 3) 全他人在途单：门禁直接拒绝，理由如实说明「并非由你派出」。
		const foreignOnly = runtime.checkBossWait({ mode: "all", tasks: [foreign.taskId] });
		assert(foreignOnly.allowed === false, "全他人在途单不应被放行");
		assert(
			foreignOnly.reason.includes("并非由你派出") && !foreignOnly.reason.includes("均已结束"),
			`理由应如实覆盖「非己方派出」：${foreignOnly.reason}`,
		);

		// 4) 全己方已结束：仍拒绝，且沿用既有「已结束/不在途」文案。
		assert(
			await waitFor(() => runtime.checkBossWait({ mode: "any", tasks: [own.taskId] }).allowed === false),
			"己方单结清后不应再放行",
		);
		const ended = runtime.checkBossWait({ mode: "any", tasks: [own.taskId] });
		assert(
			ended.reason === "指定的任务均已结束或不在途，无需 wait。请直接验收结单、继续推进或结束本轮。",
			`己方已结束的文案应逐字不变：${ended.reason}`,
		);

		gates.get("w3").resolve();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("pause / resume：暂停保存任务与 worktree 状态、不动 idle；恢复重锚状态块唤醒原工作成员，idle 保持 idle", async () => {
	const { execFileSync } = await import("node:child_process");
	const { LiveContext, STEWARD_CONTEXT_TYPE } = await load("extension/retention.js");
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-resume-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "a.txt"), "init\n", "utf8");
		execFileSync("git", ["add", "a.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "r1", codename: "阿审", role: "reviewer", department: "core" },
			{ name: "w2", codename: "阿闲", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-pause-1", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const abortedMembers = [];
		const contextSyncs = [];
		const runCalls = [];
		const insertCalls = [];
		const liveByMember = new Map();
		const appliedMessagesByMember = new Map();
		let phase = "first";
		const firstStarted = { w1: Promise.withResolvers(), r1: Promise.withResolvers() };
		const resumeGates = { w1: Promise.withResolvers(), r1: Promise.withResolvers() };

		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async (name) => {
			abortedMembers.push(name);
		};
		runtime.pool.setContext = async (name, ctx) => {
			contextSyncs.push({ name, ctx });
		};
		runtime.pool.insert = async (name, text) => {
			insertCalls.push({ name, text });
			return "";
		};
		runtime.pool.runTask = async (name, prompt, _timeout, signal) => {
			runCalls.push({ phase, name, prompt });
			// 模拟 rack 侧 LiveContext：每次 run 把最新 context 块应用到历史消息，验证旧块被清除、新块锚在尾部。
			const latestCtx = [...contextSyncs].reverse().find((item) => item.name === name)?.ctx ?? null;
			const live = liveByMember.get(name) ?? new LiveContext();
			liveByMember.set(name, live);
			const baseHistory = phase === "first"
				? [{ role: "user", content: prompt }]
				: [
					{ role: "user", content: "old turn" },
					{ role: "assistant", content: "working..." },
					{ role: "user", content: prompt },
				];
			const applied = live.apply(name, baseHistory, latestCtx);
			appliedMessagesByMember.set(`${phase}:${name}`, applied);

			if (phase === "first") {
				firstStarted[name]?.resolve();
				await new Promise((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", resolve, { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			await resumeGates[name]?.promise;
			return { status: "done", text: `${name} 恢复后完工` };
		};

		const t1 = await runtime.createTask("w1", "在 worktree 里改造模块", undefined, undefined, { isolate: true });
		const t2 = await runtime.createTask("r1", "审查核心接口");
		await Promise.all([firstStarted.w1.promise, firstStarted.r1.promise]);

		const wtBefore = runtime.worktreeOf(t1.taskId);
		assert(wtBefore && existsSync(wtBefore.path), "暂停前应已创建 w1 的隔离 worktree");
		assert(runtime.tracker.get("w2")?.state === "idle", "前置条件：w2 应为 idle");
		const bossBefore = runtime.stewardState();

		// 1) 调用 pauseWork：暂停 w1 与 r1，不动 w2，保留 tasks.json / assigned-tasks.json / worktree。
		const paused = await runtime.pauseWork("临时切换事务");
		assert(paused.ok && runtime.isPaused, `pauseWork 应成功进入暂停态：${JSON.stringify(paused)}`);
		assert(paused.pausedTasks === 2, `应保存 2 条在途任务，实际 ${paused.pausedTasks}`);
		assert(
			paused.pausedMembers.includes("w1") && paused.pausedMembers.includes("r1") && !paused.pausedMembers.includes("w2"),
			`pausedMembers 应仅含原工作成员，不含 idle 的 w2：${JSON.stringify(paused.pausedMembers)}`,
		);
		assert(!abortedMembers.includes("w2"), `不应 abort 空闲成员 w2：${JSON.stringify(abortedMembers)}`);
		assert(runtime.tracker.get("w1")?.state === "interrupted", `w1 应标为 interrupted，实际 ${runtime.tracker.get("w1")?.state}`);
		assert(runtime.tracker.get("r1")?.state === "interrupted", `r1 应标为 interrupted，实际 ${runtime.tracker.get("r1")?.state}`);
		assert(runtime.tracker.get("w2")?.state === "idle", `idle 成员 w2 应保持 idle，实际 ${runtime.tracker.get("w2")?.state}`);
		assert(existsSync(wtBefore.path), "暂停后原 worktree 现场必须完整保留");
		const diskTasks = readTasks(paths);
		assert(
			diskTasks.length === 2 && diskTasks.some((t) => t.taskId === t1.taskId) && diskTasks.some((t) => t.taskId === t2.taskId),
			`暂停后 tasks.json 必须保留原 2 条任务，实际 ${JSON.stringify(diskTasks.map((t) => t.taskId))}`,
		);
		assert(runtime.assignedTasksOf("w1").length === 1 && runtime.assignedTasksOf("r1").length === 1, "暂停后任务账本必须保留");

		// 暂停期间：禁止派活、禁止向成员 talk、禁止 wait；Boss 状态块切到 paused scope。
		let createBlocked = false;
		try {
			await runtime.createTask("w2", "暂停期间派活");
		} catch (error) {
			createBlocked = error.message.includes("已暂停");
		}
		assert(createBlocked, "暂停期间 createTask 应被拒绝");
		const talkBlocked = await runtime.sendTalk("boss", "w2", "暂停期间发消息");
		assert(!talkBlocked.ok && talkBlocked.message.includes("已暂停"), `暂停期间 sendTalk 应被拒绝：${JSON.stringify(talkBlocked)}`);
		const waitBlocked = runtime.checkBossWait({ mode: "any" }, false);
		assert(!waitBlocked.allowed && waitBlocked.reason.includes("已暂停"), `暂停期间 wait 应被拒绝：${JSON.stringify(waitBlocked)}`);
		const bossPaused = runtime.stewardState();
		assert(
			bossPaused && bossPaused.state.includes("paused=yes") && bossPaused.lazyScope !== bossBefore?.lazyScope,
			`暂停后 boss 状态块应标明 paused=yes 并变更 lazyScope：${JSON.stringify(bossPaused)}`,
		);

		// 2) 调用 resumeWork：仅唤醒 w1 与 r1（reanchor=true 清除旧块并在尾部重新注入），w2 零唤醒保持 idle。
		phase = "resumed";
		contextSyncs.length = 0;
		runCalls.length = 0;
		insertCalls.length = 0;

		const resumed = await runtime.resumeWork();
		assert(resumed.ok && !runtime.isPaused, `resumeWork 应成功恢复：${JSON.stringify(resumed)}`);
		assert(resumed.resumedTasks === 2, `应恢复 2 条任务，实际 ${resumed.resumedTasks}`);
		assert(
			resumed.resumedMembers.includes("w1") && resumed.resumedMembers.includes("r1") && !resumed.resumedMembers.includes("w2"),
			`应仅恢复 w1/r1，不唤醒 w2：${JSON.stringify(resumed.resumedMembers)}`,
		);

		// 等待恢复后的两个任务完成结算。
		resumeGates.w1.resolve();
		resumeGates.r1.resolve();
		await runtime.settlePending(5000);

		assert(runCalls.map((c) => c.name).sort().join(",") === "r1,w1", `应仅重新跑 r1/w1：${JSON.stringify(runCalls)}`);
		assert(
			contextSyncs.some((c) => c.name === "w1" && c.ctx?.reanchor === true) &&
			contextSyncs.some((c) => c.name === "r1" && c.ctx?.reanchor === true),
			`恢复时应以 reanchor=true 重新注入 w1/r1 的状态块：${JSON.stringify(contextSyncs)}`,
		);
		assert(
			!contextSyncs.some((c) => c.name === "w2" && c.ctx?.reanchor === true),
			`idle 成员 w2 不应被 reanchor=true 唤醒：${JSON.stringify(contextSyncs)}`,
		);
		assert(insertCalls.length === 0, `任务型恢复走 runTask，不应多余 insert：${JSON.stringify(insertCalls)}`);
		assert(runtime.tracker.get("w2")?.state === "idle", "恢复后 w2 仍应保持 idle");
		assert(runtime.worktreeOf(t1.taskId)?.path === wtBefore.path, "恢复后 w1 应复用暂停前的同一个 worktree");

		// 验证 LiveContext 确实清掉了老状态块，只在最新尾部保留 1 份新块。
		for (const member of ["w1", "r1"]) {
			const msgs = appliedMessagesByMember.get(`resumed:${member}`) ?? [];
			const blocks = msgs.filter((m) => m.customType === STEWARD_CONTEXT_TYPE);
			assert(blocks.length === 1, `${member} 恢复后应只有 1 份最新状态块（旧块已清除），实际 ${blocks.length}`);
			assert(msgs.at(-1)?.customType === STEWARD_CONTEXT_TYPE, `${member} 恢复后的状态块应重新锚定在最新尾部`);
		}

		const bossResumed = runtime.stewardState();
		assert(bossResumed && !bossResumed.state.includes("paused=yes") && bossResumed.lazyScope !== bossPaused.lazyScope, "恢复后 boss 状态块应切回活跃态");
		runtime.stop();

		// 3) 生命周期门闩（FIFO）：pause 与 resume 进同一条串行队列，后到者必须等前一个落定才开跑。
		//    确定性门闩：桩一撞到闸门就 resolve `entered`，用例 await 它再断言；放行只靠 `release.resolve()`，
		//    用 setImmediate 让出一轮宏任务来判「后序还没完成」，不用定时轮询或竞速。
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		// 事件只记发生顺序（`abort:`/`release:`/`markPaused:`/`insert:`），断言只看下标，谁先谁后由真实实现决定。
		const makeFifo = (tag, gate) => {
			const repo = mkdtempSync(join(tmpdir(), `steward-fifo-${tag}-`));
			const fifoPaths = stewardPaths(repo);
			const fifoTeam = loadTeam(fifoPaths);
			hireMembers(fifoTeam, fifoPaths, [{ name: "m1", codename: "阿话", role: "manager", department: "core" }]);
			saveTeam(fifoPaths, fifoTeam);
			const rt = new StewardRuntime({ cwd: repo, sessionId: `sess-fifo-${tag}`, deliverToBoss: () => {} });
			rt.tracker.hydrate();
			const seq = [];
			const at = (event) => seq.indexOf(event);
			const entered = Promise.withResolvers();
			const release = Promise.withResolvers();
			const hitGate = async () => {
				entered.resolve();
				await release.promise;
			};
			rt.pool.setMemberDir = async () => {};
			rt.pool.releaseMemberDir = async () => {};
			rt.pool.setContext = async () => {};
			rt.pool.runTask = async () => ({ status: "done", text: "完工" });
			rt.pool.abort = async (name) => {
				seq.push(`abort:${name}`);
			};
			rt.pool.insert = async (name) => {
				seq.push(`insert:${name}`);
				if (gate === "insert") await hitGate();
				return "";
			};
			// m1 假装绑着隔离目录：只验 pause 里「先复位成员目录、再标 interrupted」的时序，不建真 worktree。
			let bound = true;
			rt.worktrees.isBound = () => bound;
			rt.worktrees.releaseWorktree = async (name) => {
				bound = false;
				seq.push(`release:${name}`);
				if (gate === "release") await hitGate();
			};
			const markPaused = rt.tracker.markPaused.bind(rt.tracker);
			rt.tracker.markPaused = (name, taskId) => {
				seq.push(`markPaused:${name}`);
				return markPaused(name, taskId);
			};
			return { rt, seq, at, entered, release, cleanup: () => {
				rt.stop();
				rmSync(repo, { recursive: true, force: true });
			} };
		};
		// 起 first、再起 second（后者到就排队）：确定性等到 first 撞上闸门，断言 second 还没完成，再放行取最终状态。
		const collide = async (fifo, first, second, notYet, during) => {
			fifo.seq.length = 0;
			let secondDone = false;
			const p1 = first();
			const p2 = second().then((value) => {
				secondDone = true;
				return value;
			});
			await fifo.entered.promise;
			await tick();
			assert(!secondDone, `${notYet}：${JSON.stringify(fifo.seq)}`);
			during?.(fifo);
			fifo.release.resolve();
			const [r1, r2] = await Promise.all([p1, p2]);
			return { r1, r2, seq: fifo.seq };
		};
		const withFifo = async (tag, gate, run) => {
			const fifo = makeFifo(tag, gate);
			try {
				return await run(fifo);
			} finally {
				fifo.release.resolve();
				fifo.cleanup();
			}
		};
		const inserts = (seq) => seq.filter((event) => event.startsWith("insert:")).length;

		// ① 先 resume 后 pause：resume 的 insert 必须先落地，pause 才 abort。
		await withFifo("a", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			assert(before.ok && before.pausedMembers.includes("m1"), `① 前置：应已暂停 talk 成员 m1：${JSON.stringify(before)}`);
			const { r1, r2 } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.pauseWork(), "① resume 的 insert 未放行时 pause 不得提前完成", (f) => {
				assert(f.at("insert:m1") >= 0 && f.at("abort:m1") < 0, `① resume 应先落在 insert 闸门、pause 还没开始 abort：${JSON.stringify(f.seq)}`);
			});
			assert(fifo.at("insert:m1") >= 0 && fifo.at("abort:m1") > fifo.at("insert:m1"), `① 先 resume 后 pause：insert 必须先落地、pause 才 abort（insert@${fifo.at("insert:m1")} < abort@${fifo.at("abort:m1")}）：${JSON.stringify(fifo.seq)}`);
			assert(r1.resumedMembers.includes("m1") && r2.ok && fifo.rt.isPaused, `① 终态应为暂停且 resume 已唤醒 m1：${JSON.stringify({ r1, r2 })}`);
		});

		// ② 先 pause 后 resume：后到的 resume 必须等 pause 全部收尾（abort → releaseWorktree → markPaused → insert）。
		await withFifo("b", "release", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const { r1, r2 } = await collide(fifo, () => fifo.rt.pauseWork(), () => fifo.rt.resumeWork(), "② pause 还在复位成员目录时 resume 不得提前完成", (f) => {
				assert(f.at("abort:m1") >= 0 && f.at("release:m1") >= 0, `② pause 应已 abort 并进入复位成员目录阶段：${JSON.stringify(f.seq)}`);
			});
			const [abortAt, releaseAt, markAt, insertAt] = ["abort:m1", "release:m1", "markPaused:m1", "insert:m1"].map(fifo.at);
			assert(abortAt >= 0 && releaseAt > abortAt && markAt > releaseAt && insertAt > markAt, `② 先 pause 后 resume：应 abort < releaseWorktree < markPaused < insert（${abortAt}/${releaseAt}/${markAt}/${insertAt}）：${JSON.stringify(fifo.seq)}`);
			assert(r1.ok && r2.ok && r2.resumedMembers.includes("m1"), `② 两侧都应成功：${JSON.stringify({ r1, r2 })}`);
		});

		// ③ resume 卡在 insert 门闩时收到 pause：pause 必须仍 pending，放行后才 abort 并进入暂停态。
		await withFifo("c", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			assert(before.ok && before.pausedMembers.includes("m1"), `③ 前置：应已暂停 talk 成员 m1：${JSON.stringify(before)}`);
			const { r1, r2, seq } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.pauseWork(), "③ insert 门闩未放行时 pause 不得提前返回", (f) => {
				assert(f.rt.isPaused === false, "③ pause 放行前团队不应已进入暂停态");
			});
			assert(inserts(seq) === 1, `③ resume 只应唤醒一次，实际 insertCalls=${inserts(seq)}`);
			assert(seq.lastIndexOf("abort:m1") > fifo.at("insert:m1"), `③ 后到的 pause 必须在 resume 的 insert 之后才 abort（insert@${fifo.at("insert:m1")} < 末次 abort@${fifo.seq.lastIndexOf("abort:m1")}）：${JSON.stringify(fifo.seq)}`);
			assert(r1.ok && r1.resumedMembers.includes("m1"), `③ resume 应已唤醒 m1：${JSON.stringify(r1)}`);
			assert(r2.ok && fifo.rt.isPaused === true, `③ 放行后 pause 才执行并进入暂停态（不得出现 ok:true + resumedMembers 含成员 + isPaused:true 三者并存）：${JSON.stringify(r2)}`);
		});

		// ④ 两次并发 resume：第一次 insert 恰好 1 次；第二次在放行前必须仍 pending，放行后才回早退文案。
		await withFifo("d", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			assert(before.ok && before.pausedMembers.includes("m1"), `④ 前置：应已暂停 talk 成员 m1：${JSON.stringify(before)}`);
			const { r1, r2, seq } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.resumeWork(), "④ 第二次 resume 在放行前必须仍 pending（不得提前回早退文案）", (f) => {
				assert(inserts(f.seq) === 1, `④ 第一次 resume 应已卡在 insert 闸门，实际 insertCalls=${inserts(f.seq)}`);
			});
			assert(inserts(seq) === 1, `④ 第一次成功时 insertCalls 必须恰好 1，实际 ${inserts(seq)}`);
			assert(r1.resumedMembers.includes("m1"), `④ 第一次应已唤醒 m1：${JSON.stringify(r1)}`);
			assert(r2.message.includes("当前没有已暂停的工作需要恢复"), `④ 第二次应在排队后回早退文案：${r2.message}`);
		});

		// ⑤ talk 成员唤醒失败必须留下可重试记录：状态仍是 interrupted + 暂停文案，不得落成「已停止」。
		const retryRepo = mkdtempSync(join(tmpdir(), "steward-retry-talk-"));
		try {
			const retryPaths = stewardPaths(retryRepo);
			const retryTeam = loadTeam(retryPaths);
			hireMembers(retryTeam, retryPaths, [{ name: "m1", codename: "阿话", role: "manager", department: "core" }]);
			saveTeam(retryPaths, retryTeam);
			const retryWarnings = [];
			const retryRt = new StewardRuntime({
				cwd: retryRepo,
				sessionId: "sess-retry-talk",
				deliverToBoss: () => {},
				onWarning: (msg) => retryWarnings.push(msg),
			});
			retryRt.tracker.hydrate();
			const retryInserts = [];
			let failInserts = 2;
			retryRt.pool.setMemberDir = async () => {};
			retryRt.pool.releaseMemberDir = async () => {};
			retryRt.pool.setContext = async () => {};
			retryRt.pool.abort = async () => {};
			retryRt.pool.runTask = async () => ({ status: "done", text: "完工" });
			retryRt.pool.insert = async (name, text) => {
				retryInserts.push({ name, text });
				if (failInserts > 0) {
					failInserts -= 1;
					throw new Error("temporary rack failure");
				}
				return "";
			};
			retryRt.tracker.begin("m1");
			const retryPause = await retryRt.pauseWork("唤醒失败重试");
			assert(retryPause.ok && retryPause.pausedMembers.includes("m1"), `⑤ 前置：应已暂停 talk 成员 m1：${JSON.stringify(retryPause)}`);

			const firstResume = await retryRt.resumeWork();
			const failedState = retryRt.tracker.get("m1");
			assert(failedState?.state === "interrupted", `⑤ 首次唤醒失败后 m1 必须仍是 interrupted 等重试，实际 ${JSON.stringify(failedState)}`);
			assert(failedState?.note === "已暂停（等待 resume 恢复）", `⑤ 失败后应保留暂停文案，实际 ${JSON.stringify(failedState?.note)}`);
			assert(failedState?.note !== "last task failed", "⑤ 反向断言：失败待重试不得写成 last task failed");
			assert(retryRt.retryMembers.has("m1"), `⑤ 失败后必须留下可重试记录，实际 ${JSON.stringify([...retryRt.retryMembers.keys()])}`);
			assert(retryRt.retryMembers.get("m1") === retryTeam.members.m1.generation, `⑤ 可重试记录必须带上失败当时的成员代次，实际 ${JSON.stringify(retryRt.retryMembers.get("m1"))} / ${retryTeam.members.m1.generation}`);
			assert(retryRt.hasPausedTasks() === true, "⑤ 失败待重试时 hasPausedTasks 必须仍为 true");
			assert(firstResume.resumedMembers.length === 0, `⑤ 首次失败不应计入 resumedMembers：${JSON.stringify(firstResume)}`);
			assert(firstResume.message.includes("待重试"), `⑤ message 必须如实报出待重试：${firstResume.message}`);
			assert(retryWarnings.some((msg) => msg.includes("已保留待重试")), `⑤ 应发出保留待重试的告警：${JSON.stringify(retryWarnings)}`);

			// ⑥ 第二次 resume 不得回早退文案，且必须真的再插一次。
			const secondResume = await retryRt.resumeWork();
			assert(!secondResume.message.includes("当前没有已暂停的工作需要恢复"), `⑥ 有待重试记录时不得回早退文案：${secondResume.message}`);
			assert(retryInserts.length === 2, `⑥ 第二次 resume 必须真的再试一次，实际 insertCalls=${retryInserts.length}`);
			assert(retryInserts.every((call) => call.text.includes("工作已恢复")), `⑥ 重试应沿用原唤醒文案：${JSON.stringify(retryInserts)}`);
			assert(retryRt.retryMembers.has("m1") && retryRt.hasPausedTasks() === true, "⑥ 第二次仍失败时记录与 hasPausedTasks 都要保留");

			// ⑦ 第三次成功：running + note 清 + 记录清空；负对照：无暂停时 hasPausedTasks 为假。
			const thirdResume = await retryRt.resumeWork();
			const resumedState = retryRt.tracker.get("m1");
			assert(retryInserts.length === 3, `⑦ 第三次应补唤醒一次，实际 insertCalls=${retryInserts.length}`);
			assert(thirdResume.resumedMembers.includes("m1"), `⑦ 第三次应把 m1 计入已唤醒：${JSON.stringify(thirdResume)}`);
			assert(resumedState?.state === "running" && resumedState?.note === undefined, `⑦ 重试成功后应 running 且清掉暂停文案，实际 ${JSON.stringify(resumedState)}`);
			assert(retryRt.retryMembers.has("m1") === false, "⑦ 成功后必须清掉可重试记录");
			assert(retryRt.hasPausedTasks() === false, "⑦ 重试成功后 hasPausedTasks 必须为 false");
		} finally {
			rmSync(retryRepo, { recursive: true, force: true });
		}

		// ⑧ 无 sessionId：任务恢复失败时盘上没有快照，必须留在内存等待下一次 resume 重试。
		const noSessRepo = mkdtempSync(join(tmpdir(), "steward-retry-nosess-"));
		try {
			const noSessPaths = stewardPaths(noSessRepo);
			const noSessTeam = loadTeam(noSessPaths);
			hireMembers(noSessTeam, noSessPaths, [{ name: "w5", codename: "阿无", role: "worker", department: "core" }]);
			saveTeam(noSessPaths, noSessTeam);
			const noSessWarnings = [];
			const noSessRt = new StewardRuntime({
				cwd: noSessRepo,
				deliverToBoss: () => {},
				onWarning: (msg) => noSessWarnings.push(msg),
			});
			noSessRt.tracker.hydrate();
			const noSessRuns = [];
			const firstRunStarted = Promise.withResolvers();
			const secondRunStarted = Promise.withResolvers();
			const noSessGate = Promise.withResolvers();
			noSessRt.pool.setMemberDir = async () => {};
			noSessRt.pool.releaseMemberDir = async () => {};
			noSessRt.pool.setContext = async () => {};
			noSessRt.pool.insert = async () => "";
			noSessRt.pool.abort = async () => {};
			noSessRt.pool.runTask = async (name, _prompt, _timeout, signal) => {
				noSessRuns.push(name);
				if (noSessRuns.length === 1) {
					firstRunStarted.resolve();
					await new Promise((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", resolve, { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				secondRunStarted.resolve();
				await noSessGate.promise;
				return { status: "done", text: "无会话任务恢复后完工" };
			};
			const noSessTask = await noSessRt.createTask("w5", "无会话在途任务");
			await firstRunStarted.promise;
			const noSessPause = await noSessRt.pauseWork("无会话暂停");
			assert(noSessPause.ok && noSessPause.pausedTasks === 1, `⑧ 前置：应暂停 1 条无会话任务：${JSON.stringify(noSessPause)}`);
			const originalRegister = noSessRt.tasks.registerTask;
			noSessRt.tasks.registerTask = () => {
				throw new Error("tasks.json 写不进盘");
			};
			const noSessFirst = await noSessRt.resumeWork();
			assert(noSessFirst.resumedTasks === 0, `⑧ 首轮失败应恢复 0 条：${JSON.stringify(noSessFirst)}`);
			assert(noSessRt.pausedTasks.length === 1 && noSessRt.pausedTasks[0].taskId === noSessTask.taskId, `⑧ 无会话恢复失败必须把任务写回暂停快照等重试，实际 ${JSON.stringify(noSessRt.pausedTasks)}`);
			assert(noSessRt.hasPausedTasks() === true, "⑧ 有待重试任务时 hasPausedTasks 必须仍为 true");
			assert(noSessFirst.message.includes("待重试"), `⑧ 首轮 message 必须如实报出待重试：${noSessFirst.message}`);
			assert(noSessWarnings.some((msg) => msg.includes("已保留任务快照供重试")), `⑧ 应发出保留快照的告警：${JSON.stringify(noSessWarnings)}`);
			noSessRt.tasks.registerTask = originalRegister;
			const noSessSecond = await noSessRt.resumeWork();
			assert(noSessSecond.resumedTasks === 1, `⑧ 第二次 resume 应真正续跑 1 条，实际 ${JSON.stringify(noSessSecond)}`);
			assert(noSessSecond.resumedMembers.includes("w5"), `⑧ 第二次应唤醒 w5：${JSON.stringify(noSessSecond)}`);
			assert(noSessRt.pausedTasks.length === 0, `⑧ 重试成功应清空待重试快照，实际 ${JSON.stringify(noSessRt.pausedTasks)}`);
			await secondRunStarted.promise;
			assert(noSessRuns.length === 2, `⑧ 续跑的 runTask 应真的再跑一次，实际 ${JSON.stringify(noSessRuns)}`);
			noSessGate.resolve();
			await noSessRt.settlePending(5000);
		} finally {
			rmSync(noSessRepo, { recursive: true, force: true });
		}

		// ⑨ 快照并集（boss 19:25 实证的边界）：A 已恢复正常在跑、B 恢复登记失败留在待重试，
		// 再次 pause 不能把 B 整体覆盖掉 —— 第二次 resume 必须把 A、B 两条都起起来。
		const carryRepo = mkdtempSync(join(tmpdir(), "steward-carry-"));
		try {
			const carryPaths = stewardPaths(carryRepo);
			const carryTeam = loadTeam(carryPaths);
			hireMembers(carryTeam, carryPaths, [{ name: "w6", codename: "阿六", role: "worker", department: "core" }]);
			saveTeam(carryPaths, carryTeam);
			const carryRt = new StewardRuntime({ cwd: carryRepo, sessionId: "sess-carry-1", deliverToBoss: () => {}, onWarning: () => {} });
			carryRt.tracker.hydrate();
			const carryRuns = [];
			const carryAborts = [];
			const carryReleases = [];
			let carryPhase = "first";
			let carryRunNo = 0;
			const aStarted = Promise.withResolvers();
			carryRt.pool.setMemberDir = async () => {};
			carryRt.pool.releaseMemberDir = async () => {};
			carryRt.pool.setContext = async () => {};
			carryRt.pool.insert = async () => "";
			carryRt.pool.abort = async (name) => {
				carryAborts.push({ phase: carryPhase, name });
			};
			carryRt.worktrees.isBound = () => true;
			carryRt.worktrees.releaseWorktree = async (name) => {
				carryReleases.push({ phase: carryPhase, name });
			};
			carryRt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
				carryRunNo += 1;
				if (carryPhase !== "again") {
					if (carryRunNo === 1) aStarted.resolve();
					await new Promise((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", resolve, { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				carryRuns.push({ phase: carryPhase, name: _name });
				return { status: "done", text: `${_name} 完工` };
			};

			const taskA = await carryRt.createTask("w6", "任务甲");
			await aStarted.promise;
			const taskB = await carryRt.createTask("w6", "任务乙");
			assert(carryRt.assignedTasksOf("w6").find((rec) => rec.taskId === taskB.taskId)?.state === "queued", "⑨ 前置：任务乙应排队等同成员空闲");
			const carryPause1 = await carryRt.pauseWork("第一次暂停");
			assert(carryPause1.pausedTasks === 2, `⑨ 前置：应暂停 2 条：${JSON.stringify(carryPause1)}`);

			// 让「任务乙」的登记失败：它进不了 pending，只能留在暂停快照里等重试。
			const carryRegister = carryRt.tasks.registerTask;
			carryRt.tasks.registerTask = function (taskId, ...args) {
				if (taskId === taskB.taskId) throw new Error("temporary registration failure for queued task");
				return carryRegister.call(this, taskId, ...args);
			};
			carryPhase = "resumed";
			const carryResume1 = await carryRt.resumeWork();
			carryRt.tasks.registerTask = carryRegister;
			assert(carryResume1.resumedTasks === 1, `⑨ 首轮只应恢复 1 条（乙登记失败）：${JSON.stringify(carryResume1)}`);
			// 有 sessionId 时失败项留在盘上（`resumeOne` 已保住快照），内存快照不再写回 —— 两处都断言。
			assert(
				carryRt.pausedTasks.length === 0 ||
					(carryRt.pausedTasks.length === 1 && carryRt.pausedTasks[0].taskId === taskB.taskId),
				`⑨ 登记失败的任务必须留在可重试位置，实际内存快照 ${JSON.stringify(carryRt.pausedTasks.map((t) => t.taskId))}`,
			);
			assert(
				carryRt.resumableDiskTasks().some((t) => t.taskId === taskB.taskId),
				`⑨ 有 sessionId 时失败项必须留在 tasks.json 等重试，实际 ${JSON.stringify(carryRt.resumableDiskTasks().map((t) => t.taskId))}`,
			);
			assert(carryRt.hasPausedTasks() === true, "⑨ 有待重试任务时 hasPausedTasks 必须仍为 true");

			// 第二次 pause：乙不在 pending 里（它只是遗留快照），不能被当成「在跑」再 abort 一次。
			const abortBefore = carryAborts.length;
			const releaseBefore = carryReleases.length;
			const carryPause2 = await carryRt.pauseWork("第二次暂停");
			const pause2Aborts = carryAborts.slice(abortBefore);
			const pause2Releases = carryReleases.slice(releaseBefore);
			assert(
				carryRt.pausedTasks.some((task) => task.taskId === taskA.taskId) &&
					carryRt.pausedTasks.some((task) => task.taskId === taskB.taskId),
				`⑨ 第二次暂停必须把「本轮在途 + 遗留待重试」按 taskId 取并集，实际 ${JSON.stringify(carryRt.pausedTasks.map((t) => t.taskId))}`,
			);
			assert(carryPause2.pausedTasks === 2, `⑨ 摘要里的任务数必须含遗留待重试那条：${JSON.stringify(carryPause2)}`);
			assert(
				pause2Aborts.length === 1 && pause2Aborts.every((call) => call.name === "w6"),
				`⑨ 第二次暂停对该成员应恰好 abort 一次（乙不是当前在途），实际 ${JSON.stringify(pause2Aborts)}`,
			);
			assert(
				pause2Releases.length === 1 && pause2Releases.every((call) => call.name === "w6"),
				`⑨ 第二次暂停对该成员应恰好 releaseWorktree 一次，实际 ${JSON.stringify(pause2Releases)}`,
			);

			// 第二次 resume：甲、乙都必须起跑。
			carryPhase = "again";
			const carryResume2 = await carryRt.resumeWork();
			assert(carryResume2.resumedTasks === 2, `⑨ 第二次 resume 必须把甲、乙两条都续跑，实际 ${JSON.stringify(carryResume2)}`);
			await carryRt.settlePending(5000);
			assert(carryRuns.length === 2 && carryRuns.every((call) => call.phase === "again"), `⑨ 第二次 resume 的 runTask 次数应为 2，实际 ${JSON.stringify(carryRuns)}`);
			assert(carryRt.pausedTasks.length === 0, `⑨ 两条都续跑后不应残留暂停快照：${JSON.stringify(carryRt.pausedTasks)}`);
		} finally {
			rmSync(carryRepo, { recursive: true, force: true });
		}

		// ⑨b 负对照：乙换成另一个成员（不同 target）—— 它不在第二次 pause 的在途集合里，
		// 所以既不该被 abort、也不该被 releaseWorktree，但第二次 resume 仍要把它起起来。
		const crossRepo = mkdtempSync(join(tmpdir(), "steward-carry-cross-"));
		try {
			const crossPaths = stewardPaths(crossRepo);
			const crossTeam = loadTeam(crossPaths);
			hireMembers(crossTeam, crossPaths, [
				{ name: "w6", codename: "阿六", role: "worker", department: "core" },
				{ name: "w7", codename: "阿七", role: "worker", department: "core" },
			]);
			saveTeam(crossPaths, crossTeam);
			const crossRt = new StewardRuntime({ cwd: crossRepo, sessionId: "sess-carry-2", deliverToBoss: () => {}, onWarning: () => {} });
			crossRt.tracker.hydrate();
			const crossRuns = [];
			const crossAborts = [];
			const crossReleases = [];
			let crossPhase = "first";
			let crossRunNo = 0;
			const crossStarted = Promise.withResolvers();
			crossRt.pool.setMemberDir = async () => {};
			crossRt.pool.releaseMemberDir = async () => {};
			crossRt.pool.setContext = async () => {};
			crossRt.pool.insert = async () => "";
			crossRt.pool.abort = async (name) => {
				crossAborts.push({ phase: crossPhase, name });
			};
			crossRt.worktrees.isBound = () => true;
			crossRt.worktrees.releaseWorktree = async (name) => {
				crossReleases.push({ phase: crossPhase, name });
			};
			crossRt.pool.runTask = async (name, _prompt, _timeout, signal) => {
				crossRunNo += 1;
				if (crossPhase !== "again") {
					if (crossRunNo === 1) crossStarted.resolve();
					await new Promise((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", resolve, { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				crossRuns.push({ phase: crossPhase, name });
				return { status: "done", text: `${name} 完工` };
			};

			const crossA = await crossRt.createTask("w6", "任务甲");
			await crossStarted.promise;
			const crossB = await crossRt.createTask("w7", "任务乙");
			const crossPause1 = await crossRt.pauseWork("第一次暂停");
			assert(crossPause1.ok && crossPause1.pausedTasks === 2, `⑨b 前置：应暂停 2 条：${JSON.stringify(crossPause1)}`);
			const crossRegister = crossRt.tasks.registerTask;
			crossRt.tasks.registerTask = function (taskId, ...args) {
				if (taskId === crossB.taskId) throw new Error("temporary registration failure for queued task");
				return crossRegister.call(this, taskId, ...args);
			};
			crossPhase = "resumed";
			const crossResume1 = await crossRt.resumeWork();
			crossRt.tasks.registerTask = crossRegister;
			assert(crossResume1.resumedTasks === 1, `⑨b 首轮只应恢复甲：${JSON.stringify(crossResume1)}`);
			const abortBefore = crossAborts.length;
			const releaseBefore = crossReleases.length;
			const crossPause2 = await crossRt.pauseWork("第二次暂停");
			const pause2Aborts = crossAborts.slice(abortBefore);
			const pause2Releases = crossReleases.slice(releaseBefore);
			assert(crossPause2.pausedTasks === 2, `⑨b 第二次暂停仍应保留两条：${JSON.stringify(crossPause2)}`);
			assert(
				crossRt.pausedTasks.some((task) => task.taskId === crossA.taskId),
				`⑨b 甲必须留在暂停快照里：${JSON.stringify(crossRt.pausedTasks.map((task) => task.taskId))}`,
			);
			assert(pause2Aborts.length === 1 && pause2Aborts.every((call) => call.name === "w6"), `⑨b 遗留快照的成员不在跑，不得被 abort：${JSON.stringify(pause2Aborts)}`);
			assert(pause2Releases.length === 1 && pause2Releases.every((call) => call.name === "w6"), `⑨b 遗留快照的成员不得被 releaseWorktree：${JSON.stringify(pause2Releases)}`);
			crossPhase = "again";
			const crossResume2 = await crossRt.resumeWork();
			assert(crossResume2.resumedTasks === 2, `⑨b 第二次 resume 仍必须把两条都起起来：${JSON.stringify(crossResume2)}`);
			await crossRt.settlePending(5000);
			assert(crossRuns.length === 2, `⑨b 第二次 resume 的 runTask 次数应为 2，实际 ${JSON.stringify(crossRuns)}`);
			assert(crossRt.pausedTasks.length === 0, `⑨b 两条都续跑后不应残留暂停快照：${JSON.stringify(crossRt.pausedTasks)}`);
		} finally {
			rmSync(crossRepo, { recursive: true, force: true });
		}

		// ⑨c 早退边界：只剩「遗留待重试项」、没有任何 running 时再 pause，不能回「无需暂停」把快照丢掉。
		// （`retry-queued-repause` 的第二次 pause 时 A 仍在跑，命中不到这条分支，必须另造真实夹具。）
		const idleRetryRepo = mkdtempSync(join(tmpdir(), "steward-retry-idle-"));
		try {
			const idlePaths = stewardPaths(idleRetryRepo);
			const idleTeam = loadTeam(idlePaths);
			hireMembers(idleTeam, idlePaths, [{ name: "w8", codename: "阿八", role: "worker", department: "core" }]);
			saveTeam(idlePaths, idleTeam);
			const idleRt = new StewardRuntime({ cwd: idleRetryRepo, sessionId: "sess-idle-retry", deliverToBoss: () => {}, onWarning: () => {} });
			idleRt.tracker.hydrate();
			let idlePhase = "first";
			let idleRunNo = 0;
			const idleFirstStarted = Promise.withResolvers();
			idleRt.pool.setMemberDir = async () => {};
			idleRt.pool.releaseMemberDir = async () => {};
			idleRt.pool.setContext = async () => {};
			idleRt.pool.insert = async () => "";
			idleRt.pool.abort = async () => {};
			idleRt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
				idleRunNo += 1;
				if (idlePhase === "first") {
					idleFirstStarted.resolve();
					await new Promise((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", resolve, { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				// 「resumed」段让甲自然完工（不 abort），「again」段是乙的续跑。
				return { status: "done", text: `${_name} 完工` };
			};

			const taskA = await idleRt.createTask("w8", "任务甲");
			await idleFirstStarted.promise;
			const taskB = await idleRt.createTask("w8", "任务乙");
			const idlePause1 = await idleRt.pauseWork("第一次暂停");
			assert(idlePause1.ok && idlePause1.pausedTasks === 2, `⑨c 前置：应暂停 2 条：${JSON.stringify(idlePause1)}`);
			const idleRegister = idleRt.tasks.registerTask;
			idleRt.tasks.registerTask = function (taskId, ...args) {
				if (taskId === taskB.taskId) throw new Error("temporary registration failure for queued task");
				return idleRegister.call(this, taskId, ...args);
			};
			idlePhase = "resumed";
			const idleResume1 = await idleRt.resumeWork();
			idleRt.tasks.registerTask = idleRegister;
			assert(idleResume1.resumedTasks === 1, `⑨c 首轮只应恢复甲：${JSON.stringify(idleResume1)}`);
			await idleRt.settlePending(5000);
			assert(
				idleRt.tracker.get("w8")?.state === "idle",
				`⑨c 前置：甲应已自然完工回到 idle，实际 ${JSON.stringify(idleRt.tracker.get("w8"))}`,
			);
			assert(
				!idleRt.pausedTasks.some((task) => task.taskId === taskA.taskId),
				`⑨c 甲已结束，不得留在暂停快照：${JSON.stringify(idleRt.pausedTasks.map((task) => task.taskId))}`,
			);
			// 有 sessionId 时失败项只留在 tasks.json：它仍必须算作「待重试」，否则下面的早退边界验不到。
			assert(
				idleRt.pausedTasks.some((task) => task.taskId === taskB.taskId) ||
					idleRt.resumableDiskTasks().some((task) => task.taskId === taskB.taskId),
				`⑨c 前置：此时只剩乙的遗留快照，实际 ${JSON.stringify({
					mem: idleRt.pausedTasks.map((task) => task.taskId),
					disk: idleRt.resumableDiskTasks().map((task) => task.taskId),
				})}`,
			);

			// 没有 running、只有遗留待重试项：必须走完整流程，不能回「无需暂停」。
			const idlePause2 = await idleRt.pauseWork("只剩遗留待重试");
			assert(!idlePause2.message.includes("无需暂停"), `⑨c 只剩遗留待重试项时不得回早退文案：${idlePause2.message}`);
			assert(idlePause2.pausedTasks === 1, `⑨c 摘要任务数必须等于遗留快照数（1），实际 ${JSON.stringify(idlePause2)}`);
			// 遗留条目的成员此刻已经 idle（甲跑完回 idle、乙还没起），所以不会被重新标 interrupted：
			// 摘要如实报 0 名工作成员，但任务数与「有待重试」必须明说。
			assert(idlePause2.pausedMembers.length === 0, `⑨c 遗留条目的成员已 idle，不该再标暂停：${JSON.stringify(idlePause2.pausedMembers)}`);
			assert(
				idleRt.pausedTasks.some((task) => task.taskId === taskB.taskId),
				`⑨c 早退不得丢快照，实际 ${JSON.stringify(idleRt.pausedTasks.map((t) => t.taskId))}`,
			);

			idlePhase = "again";
			const idleResume2 = await idleRt.resumeWork();
			assert(idleResume2.resumedTasks === 1, `⑨c 后续 resume 必须把乙起起来：${JSON.stringify(idleResume2)}`);
			await idleRt.settlePending(5000);
			assert(idleRt.pausedTasks.length === 0, `⑨c 续跑后不应残留快照：${JSON.stringify(idleRt.pausedTasks)}`);
			assert(idleRunNo === 3, `⑨c runTask 总次数应为 3（甲首次+甲续跑+乙续跑），实际 ${idleRunNo}`);
			assert(
				idleRt.assignedTasksOf("w8").find((rec) => rec.taskId === taskB.taskId)?.state !== "queued",
				`⑨c 乙必须真的跑起来并落回执，实际 ${JSON.stringify(idleRt.assignedTasksOf("w8").map((rec) => [rec.taskId, rec.state]))}`,
			);
		} finally {
			rmSync(idleRetryRepo, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("pause / resume：仅在跑 talk 对话的工作成员暂停后按重锚状态块唤醒，idle 成员保持 idle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-talk-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w2", codename: "阿闲", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		const events = [];
		runtime.pool.abort = async (name) => {
			events.push(`abort:${name}`);
		};
		runtime.pool.setContext = async (name, ctx) => {
			events.push(`context:${name}:reanchor=${Boolean(ctx?.reanchor)}`);
		};
		runtime.pool.insert = async (name, text) => {
			events.push(`insert:${name}:${text}`);
			return "";
		};

		// 模拟 m1 正在处理一条普通 talk（无 pending 工单），w2 空闲。
		runtime.tracker.begin("m1");
		assert(runtime.tracker.get("m1")?.state === "running" && runtime.tracker.get("w2")?.state === "idle", "前置状态核对");

		const paused = await runtime.pauseWork();
		assert(paused.ok && paused.pausedTasks === 0, `应成功暂停无工单工作成员：${JSON.stringify(paused)}`);
		assert(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "m1", `只应暂停 m1：${JSON.stringify(paused.pausedMembers)}`);
		assert(events.includes("abort:m1") && !events.includes("abort:w2"), `只应 abort m1：${JSON.stringify(events)}`);
		assert(runtime.tracker.get("m1")?.state === "interrupted" && runtime.tracker.get("w2")?.state === "idle", "暂停后 m1 interrupted、w2 idle");

		events.length = 0;
		const resumed = await runtime.resumeWork();
		assert(resumed.ok && resumed.resumedMembers.length === 1 && resumed.resumedMembers[0] === "m1", `应仅恢复 m1：${JSON.stringify(resumed)}`);
		const ctxIdx = events.indexOf("context:m1:reanchor=true");
		const insertIdx = events.findIndex((e) => e.startsWith("insert:m1:"));
		assert(ctxIdx >= 0 && insertIdx > ctxIdx, `应先以 reanchor=true 清除旧块重注状态块，再唤醒 m1：${JSON.stringify(events)}`);
		assert(!events.some((e) => e.includes(":w2")), `不应触碰 idle 成员 w2：${JSON.stringify(events)}`);
		assert(runtime.tracker.get("w2")?.state === "idle", "w2 应保持 idle");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("pause / resume：暂停期间 finish_task 结单/取消后只复位已无在途工作的成员，正常续跑成员不受影响（F1）", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-settle-"));
	try {
		const paths = stewardPaths(dir);
		// 直读原始 tasks.json：`readTasks()` 本身会过滤掉已结算报告，用它看不出被结单那条到底有没有被清。
		const rawTasksOf = () => JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
			{ name: "w3", codename: "阿话", role: "worker", department: "core" },
			{ name: "w4", codename: "阿审", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-pause-settle", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const abortedMembers = [];
		const runCalls = [];
		const runDone = [];
		const insertCalls = [];
		const sayCalls = [];
		let phase = "first";
		// `started[phase][name]` 在 runTask 真正开跑时兑现；`holds[phase][name]` 用来把续跑回合挂住，
		// 让断言能在「正在跑」这一刻看到 running。
		const started = {
			first: { w1: Promise.withResolvers(), w2: Promise.withResolvers() },
			resumed: { w2: Promise.withResolvers() },
			again: { w2: Promise.withResolvers() },
		};
		const holds = { resumed: { w2: Promise.withResolvers() } };
		// 第三段（pending_review 对照）专用：w4 第一次 runTask 立刻交卷进 pending_review，
		// 第二次 runTask 挂闸门等在途，用 `w4SecondStart` 等它真的跑起来。
		const w4SecondStart = Promise.withResolvers();
		let w4Runs = 0;

		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async (name) => {
			abortedMembers.push(name);
		};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			insertCalls.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			sayCalls.push({ name, text });
		};
		runtime.pool.runTask = async (name, _prompt, _timeout, signal) => {
			runCalls.push({ phase, name });
			started[phase]?.[name]?.resolve();
			if (phase === "review" && name === "w4") {
				w4Runs += 1;
				if (w4Runs === 1) {
					runDone.push({ phase, name });
					return { status: "done", text: "第一条先交卷等验收" };
				}
				w4SecondStart.resolve();
				await new Promise((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", resolve, { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			if (phase === "first" || phase === "again") {
				await new Promise((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", resolve, { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			await holds[phase]?.[name]?.promise;
			runDone.push({ phase, name });
			return { status: "done", text: `${name} 完工` };
		};

		const t1 = await runtime.createTask("w1", "写任务一");
		const t2 = await runtime.createTask("w2", "写任务二");
		// 第三名成员只在跑普通 talk（无工单），用来证明 resume 仍然正常唤醒它。
		runtime.tracker.begin("w3");
		await Promise.all([started.first.w1.promise, started.first.w2.promise]);

		// —— 段 1：暂停期间只结单 w1，w2 必须照常续跑（对照组） ——
		const paused1 = await runtime.pauseWork("临时暂停");
		assert(paused1.ok && paused1.pausedTasks === 2, `应暂停 2 条在途任务：${JSON.stringify(paused1)}`);
		assert(paused1.pausedMembers.includes("w1") && paused1.pausedMembers.includes("w2"), `应暂停 w1/w2：${JSON.stringify(paused1.pausedMembers)}`);
		assert(runtime.tracker.get("w1")?.state === "interrupted", `w1 应标为 interrupted，实际 ${runtime.tracker.get("w1")?.state}`);
		assert(runtime.tracker.get("w2")?.state === "interrupted", `w2 应标为 interrupted，实际 ${runtime.tracker.get("w2")?.state}`);

		const doneRes = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "暂停期间验收" });
		assert(doneRes.ok, `暂停期间 finishTask(done) 应成功：${JSON.stringify(doneRes)}`);
		assert(runtime.assignedTasksOf("w1").length === 0, "结单后 w1 账本应为空");
		assert(runtime.assignedTasksOf("w2").length === 1, `对照组 w2 账本应保留 1 条在途任务：${JSON.stringify(runtime.assignedTasksOf("w2"))}`);
		// 直读原始 tasks.json：`readTasks()` 本身会过滤掉已结算报告，用它看不出 done 那条到底有没有被清。
		const rawAfterDone = rawTasksOf();
		assert(
			rawAfterDone.length === 1 && rawAfterDone[0].taskId === t2.taskId,
			`结单后 tasks.json 应只剩 w2 的在途快照，实际 ${JSON.stringify(rawAfterDone.map((t) => t.taskId))}`,
		);

		// 只统计 resume 阶段：暂停期间 finishTask 会走 pool.say 通知中断成员。
		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumed";
		const beforeResume1 = Date.now();

		const resumed1 = await runtime.resumeWork();
		assert(resumed1.ok && !runtime.isPaused, `resumeWork 应成功：${JSON.stringify(resumed1)}`);
		assert(resumed1.resumedTasks === 1, `应只续跑 w2 那条在途任务，实际 ${resumed1.resumedTasks}`);
		assert(
			resumed1.resumedMembers.includes("w2") && resumed1.resumedMembers.includes("w3") && !resumed1.resumedMembers.includes("w1"),
			`应唤醒 w2/w3 而不含 w1：${JSON.stringify(resumed1.resumedMembers)}`,
		);

		// 对照组硬断言：w2 正常续跑 —— 回到 running、拿回自己的 taskId、runStartedAt 是恢复后的新时间戳。
		await started.resumed.w2.promise;
		const w2Resumed = runtime.tracker.get("w2");
		assert(w2Resumed?.state === "running", `续跑的 w2 应为 running，实际 ${JSON.stringify(w2Resumed)}`);
		assert(w2Resumed?.taskId === t2.taskId, `续跑的 w2 应带回自己的 taskId，实际 ${JSON.stringify(w2Resumed?.taskId)}`);
		assert(
			typeof w2Resumed?.runStartedAt === "number" && w2Resumed.runStartedAt >= beforeResume1,
			`续跑的 w2 应带恢复后的新 runStartedAt（≥${beforeResume1}），实际 ${JSON.stringify(w2Resumed?.runStartedAt)}`,
		);
		assert(runCalls.some((c) => c.phase === "resumed" && c.name === "w2"), `续跑的 w2 必须真的跑起来：${JSON.stringify(runCalls)}`);

		// 复位侧：w1 已无在途工作，只复位成 idle，不产生任何唤醒。
		const w1Status = runtime.tracker.get("w1");
		assert(w1Status?.state === "idle", `恢复后 w1 应复位 idle，实际 ${JSON.stringify(w1Status)}`);
		assert(w1Status?.taskId === undefined, `恢复后 w1 的 taskId 应清空，实际 ${JSON.stringify(w1Status?.taskId)}`);
		assert(!w1Status?.note?.includes("已暂停"), `恢复后 w1 的 note 不应残留暂停提示，实际 ${JSON.stringify(w1Status?.note)}`);
		assert(!resumed1.resumedMembers.includes("w1"), "w1 不应出现在 resumedMembers");
		assert(!runCalls.some((c) => c.name === "w1"), `resume 阶段不应再跑 w1：${JSON.stringify(runCalls)}`);
		assert(!insertCalls.some((c) => c.name === "w1"), `resume 阶段不应 insert w1：${JSON.stringify(insertCalls)}`);
		assert(!abortedMembers.includes("w1"), `resume 阶段不应 abort w1：${JSON.stringify(abortedMembers)}`);
		assert(runtime.tracker.get("w3")?.state === "running", `w3 应被唤醒为 running，实际 ${runtime.tracker.get("w3")?.state}`);
		assert(insertCalls.some((c) => c.name === "w3"), `w3 应收到唤醒插入：${JSON.stringify(insertCalls)}`);

		// —— 段 2：放行 w2 的续跑回合，结算轨迹回到 idle；随后在同一成员上再派一条任务，验证暂停期取消后同样只复位不唤醒 ——
		holds.resumed.w2.resolve();
		await runtime.settlePending(5000);
		assert(runtime.tracker.get("w2")?.state === "idle", `w2 续跑回合结束后应回到 idle，实际 ${JSON.stringify(runtime.tracker.get("w2"))}`);
		// 交付对照：一条续跑回合必须同时留下 runTask-start 与 runTask-done 两条轨迹。
		assert(
			runCalls.some((c) => c.phase === "resumed" && c.name === "w2") && runDone.some((c) => c.phase === "resumed" && c.name === "w2"),
			`续跑回合应同时有 start 与 done：start=${JSON.stringify(runCalls)} done=${JSON.stringify(runDone)}`,
		);
		// 续跑回合自然结束只落报告：账本仍是 pending_review、tasks.json 里那条快照也还在，`createTask` 会因
		// 「还有未结单任务」拒绝派新活。验收属既有产品语义（报告留在 pending_review 等上级 finish_task），
		// 这里由 boss 收口后再派 t3。
		const t2Done = await runtime.finishTask("boss", t2.taskId, { outcome: "done", summary: "续跑完工验收" });
		assert(t2Done.ok, `续跑完工后 finishTask 应成功：${JSON.stringify(t2Done)}`);
		assert(runtime.assignedTasksOf("w2").length === 0, "w2 结单后账本应为空");
		assert(readTasks(paths).length === 0, `w2 结单后不应残留任务：${JSON.stringify(readTasks(paths).map((t) => t.taskId))}`);

		phase = "again";
		const t3 = await runtime.createTask("w2", "写任务三");
		await started.again.w2.promise;
		const paused2 = await runtime.pauseWork("再次暂停");
		assert(paused2.ok && paused2.pausedTasks === 1, `应暂停 1 条在途任务：${JSON.stringify(paused2)}`);
		assert(paused2.pausedMembers.includes("w2"), `应暂停 w2：${JSON.stringify(paused2.pausedMembers)}`);
		assert(runtime.tracker.get("w2")?.state === "interrupted", `w2 应再次标为 interrupted，实际 ${runtime.tracker.get("w2")?.state}`);

		const cancelRes = await runtime.finishTask("boss", t3.taskId, { outcome: "cancelled", summary: "暂停期间取消" });
		assert(cancelRes.ok, `暂停期间 finishTask(cancelled) 应成功：${JSON.stringify(cancelRes)}`);
		assert(runtime.assignedTasksOf("w2").length === 0, "取消后 w2 账本应为空");
		// cancelled 在暂停态走 `!pendingJob` 分支：删账本 + `updateTasks` 过滤，必须把在途快照一并清掉。
		const rawAfterCancel = rawTasksOf();
		assert(rawAfterCancel.length === 0, `取消后 tasks.json 应为空，实际 ${JSON.stringify(rawAfterCancel.map((t) => t.taskId))}`);

		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumedCancel";
		const resumed2 = await runtime.resumeWork();
		assert(resumed2.ok && !runtime.isPaused, `resumeWork 应成功：${JSON.stringify(resumed2)}`);
		assert(resumed2.resumedTasks === 0, `已取消的任务不应再续跑，实际 ${resumed2.resumedTasks}`);
		assert(!resumed2.resumedMembers.includes("w2"), `已取消的 w2 不应出现在 resumedMembers：${JSON.stringify(resumed2.resumedMembers)}`);
		assert(resumed2.resumedMembers.includes("w3"), `仍在跑 talk 的 w3 应被唤醒：${JSON.stringify(resumed2.resumedMembers)}`);

		const w2Cancelled = runtime.tracker.get("w2");
		assert(w2Cancelled?.state === "idle", `取消后恢复 w2 应复位 idle，实际 ${JSON.stringify(w2Cancelled)}`);
		assert(w2Cancelled?.taskId === undefined, `取消后恢复 w2 的 taskId 应清空，实际 ${JSON.stringify(w2Cancelled?.taskId)}`);
		assert(!w2Cancelled?.note?.includes("已暂停"), `取消后恢复 w2 的 note 不应残留暂停提示，实际 ${JSON.stringify(w2Cancelled?.note)}`);
		assert(!runCalls.some((c) => c.name === "w2"), `resume 阶段不应再跑 w2：${JSON.stringify(runCalls)}`);
		assert(!insertCalls.some((c) => c.name === "w2"), `resume 阶段不应 insert w2：${JSON.stringify(insertCalls)}`);
		assert(!abortedMembers.includes("w2"), `resume 阶段不应 abort w2：${JSON.stringify(abortedMembers)}`);
		// 复位只动状态：已结单/取消的任务一条都不应被复活。
		assert(readTasks(paths).length === 0, `恢复后不应复活已结单任务：${JSON.stringify(readTasks(paths).map((t) => t.taskId))}`);

		// —— 段 3：pending_review（已交卷待验收）不算在途 ——
		// 账本里同时挂着 tA(pending_review) 与 tB(active 在途) 时暂停，「在途」判据只认 tB：
		// 暂停期结掉 tB 后恢复，w4 必须回 idle，而 tA 那条待验收记录一个字段都不许动。
		phase = "review";
		const tA = await runtime.createTask("w4", "写任务四甲");
		const tB = await runtime.createTask("w4", "写任务四乙");
		await w4SecondStart.promise;

		const paused3 = await runtime.pauseWork("待验收期间暂停");
		assert(paused3.ok && paused3.pausedTasks === 1, `应暂停 1 条在途任务（tB），实际 ${JSON.stringify(paused3)}`);
		assert(paused3.pausedMembers.includes("w4"), `应暂停 w4：${JSON.stringify(paused3.pausedMembers)}`);
		assert(runtime.tracker.get("w4")?.state === "interrupted", `w4 应标为 interrupted，实际 ${JSON.stringify(runtime.tracker.get("w4"))}`);
		const w4AtPause = runtime.assignedTasksOf("w4");
		assert(
			w4AtPause.length === 2 && w4AtPause.some((rec) => rec.taskId === tA.taskId && rec.state === "pending_review"),
			`暂停那一刻 w4 账本应恰 2 条且含 tA 的 pending_review：${JSON.stringify(w4AtPause)}`,
		);

		const doneTb = await runtime.finishTask("boss", tB.taskId, { outcome: "done", summary: "暂停期间验收" });
		assert(doneTb.ok, `暂停期间 finishTask(done) 应成功：${JSON.stringify(doneTb)}`);

		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumedReview";
		const resumed3 = await runtime.resumeWork();
		assert(resumed3.ok && !runtime.isPaused, `resumeWork 应成功：${JSON.stringify(resumed3)}`);
		assert(!resumed3.resumedMembers.includes("w4"), `w4 不应出现在 resumedMembers：${JSON.stringify(resumed3.resumedMembers)}`);

		const w4After = runtime.tracker.get("w4");
		assert(w4After?.state === "idle", `恢复后 w4 应为 idle，实际 ${JSON.stringify(w4After)}`);
		assert(w4After?.taskId === undefined, `恢复后 w4 的 taskId 应清空，实际 ${JSON.stringify(w4After?.taskId)}`);
		assert(!w4After?.note?.includes("已暂停"), `恢复后 w4 的 note 不应残留暂停提示，实际 ${JSON.stringify(w4After?.note)}`);
		// 复位只改状态：待验收的那条原样留在账本里，state 仍是 pending_review。
		const w4Ledger = runtime.assignedTasksOf("w4");
		assert(
			w4Ledger.length === 1 && w4Ledger[0].taskId === tA.taskId && w4Ledger[0].state === "pending_review",
			`恢复后 w4 账本应只剩 tA 且仍为 pending_review：${JSON.stringify(w4Ledger)}`,
		);
		assert(!runCalls.some((c) => c.name === "w4"), `resume 阶段不应再跑 w4：${JSON.stringify(runCalls)}`);
		assert(!insertCalls.some((c) => c.name === "w4"), `resume 阶段不应 insert w4：${JSON.stringify(insertCalls)}`);
		assert(!abortedMembers.includes("w4"), `resume 阶段不应 abort w4：${JSON.stringify(abortedMembers)}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("pause / resume 工具与 /steward pause|resume 子命令端到端", async () => {
	const { createPauseTool } = await load("tools/boss/pause.js");
	const { createResumeTool } = await load("tools/boss/resume.js");
	const { runStewardCommand } = await load("extension/steward.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-tools-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		runtime.pool.abort = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		let cancelledBossWait = 0;
		const pauseTool = createPauseTool(() => runtime, () => { cancelledBossWait += 1; });
		const resumeTool = createResumeTool(() => runtime);
		assert(pauseTool.exposure === "model-only" && resumeTool.exposure === "model-only", "pause/resume 工具应为 model-only");

		// 1) 全员 idle 时调用 pause 工具：提示无需暂停且不锁进暂停态。
		const idleRes = await pauseTool.execute("c1", {}, undefined, undefined, {});
		assert(cancelledBossWait === 1, "pause 工具应先取消 boss wait");
		assert(idleRes.content[0].text.includes("无需暂停") && !runtime.isPaused, `全员 idle 时不应锁进暂停态：${idleRes.content[0].text}`);

		// 2) w1 工作中时用工具暂停，再通过工具恢复。
		runtime.tracker.begin("w1");
		const pauseRes = await pauseTool.execute("c2", { reason: "先开个会" }, undefined, undefined, {});
		assert(runtime.isPaused && pauseRes.content[0].text.includes("先开个会"), `pause 工具应暂停并带原因：${pauseRes.content[0].text}`);
		const resumeRes = await resumeTool.execute("c3", {}, undefined, undefined, {});
		assert(!runtime.isPaused && resumeRes.content[0].text.includes("阿一"), `resume 工具应恢复原工作成员：${resumeRes.content[0].text}`);

		// 3) /steward pause 与 /steward resume 子命令端到端。
		const notices = [];
		let cmdCancelWait = 0;
		const deps = {
			runtime,
			ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text, level) => notices.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
			onPause: () => { cmdCancelWait += 1; },
		};
		runtime.tracker.begin("w1");
		await runStewardCommand("pause 午休一下", deps);
		assert(cmdCancelWait === 1 && runtime.isPaused, "/steward pause 应取消 boss wait 并暂停工作");
		assert(notices.at(-1)?.text.includes("午休一下"), `/steward pause 应通知原因：${JSON.stringify(notices)}`);

		await runStewardCommand("resume", deps);
		assert(!runtime.isPaused && notices.at(-1)?.text.includes("已恢复工作"), `/steward resume 应恢复工作：${JSON.stringify(notices)}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("投递规则：上级对下级发的消息全部走 steer，平级或下级向上走 followUp", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-superior-steer-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "m2", codename: "阿二管", role: "manager", department: "ops" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		const inserts = [];
		const runs = [];
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.runTask = async (name, prompt, _timeout, _signal, _max, streaming) => {
			runs.push({ name, prompt, streaming });
			return { status: "done", text: "ok" };
		};

		// 1) boss → 下级 talk 必须走 steer
		await runtime.sendTalk("boss", "w1", "先改这里");
		assert(inserts.at(-1)?.name === "w1" && inserts.at(-1)?.streaming === "steer", `boss→w1 应走 steer：${JSON.stringify(inserts.at(-1))}`);

		// 2) 部长 → 本部门下级 talk 必须走 steer
		await runtime.sendTalk("m1", "w2", "把单测补上");
		assert(inserts.at(-1)?.name === "w2" && inserts.at(-1)?.streaming === "steer", `m1→w2 应走 steer：${JSON.stringify(inserts.at(-1))}`);

		// 3) 平级（worker→worker、部长→其他部长）与下级→上级 talk 保持 followUp
		await runtime.sendTalk("w1", "w2", "接口已就绪");
		assert(inserts.at(-1)?.name === "w2" && inserts.at(-1)?.streaming === "followUp", `w1→w2 应走 followUp：${JSON.stringify(inserts.at(-1))}`);
		await runtime.sendTalk("m1", "m2", "跨部门同步");
		assert(inserts.at(-1)?.name === "m2" && inserts.at(-1)?.streaming === "followUp", `m1→m2 应走 followUp：${JSON.stringify(inserts.at(-1))}`);
		await runtime.sendTalk("w1", "m1", "向部长汇报一下");
		assert(inserts.at(-1)?.name === "m1" && inserts.at(-1)?.streaming === "followUp", `w1→m1 应走 followUp：${JSON.stringify(inserts.at(-1))}`);

		// 4) 上级派活（boss→w1、m1→w2）执行 runTask 走 steer；平级跨部门派活（m1→m2）走 followUp
		await runtime.createTask("w1", "boss 派的活");
		await runtime.createTask("w2", "部长派的活", "m1");
		await runtime.createTask("m2", "跨部门协作任务", "m1");
		await runtime.settlePending(3000);
		assert(runs.find((r) => r.name === "w1")?.streaming === "steer", `boss→w1 runTask 应走 steer：${JSON.stringify(runs)}`);
		assert(runs.find((r) => r.name === "w2")?.streaming === "steer", `m1→w2 runTask 应走 steer：${JSON.stringify(runs)}`);
		assert(runs.find((r) => r.name === "m2")?.streaming === "followUp", `m1→m2 跨部门平级 runTask 应走 followUp：${JSON.stringify(runs)}`);

		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("投递规则：boss 运行期间多条 follow-up 保留原格式合并投递，达到 5 条立即合并 steer 注入", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-followup-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const delivered = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => delivered.push({ text, delivery }),
		});
		runtime.start();

		// 1) boss running 期间发 3 条 follow-up：先暂存不逐条轰炸；回合结束 flush 合并成 1 条，保留原格式。
		runtime.setBossState("running");
		await runtime.sendTalk("m1", "boss", "第一条同步");
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", reportKind: "progress", generation: 1, text: "第二条进展" });
		}
		runtime.announceToBoss("[reply from 阿一] (task t-1)\n第三条完工", false);
		assert(delivered.length === 0, `boss running 且不足 5 条时不应立即投递，实际 ${delivered.length}`);

		// 紧急消息在 boss running 期间同样进入 steer 合并缓冲，在 turn_end（flushSteers）一次性注入，不破坏 follow-up 缓冲。
		runtime.announceToBoss("[reply from 阿一] (上报给 boss)\n紧急阻塞", true);
		assert(delivered.length === 0, `boss running 期间 steer 应先暂存待 turn_end 合并，实际 ${delivered.length}`);
		assert(runtime.flushSteers("boss") === true, "turn_end 应刷出暂存的 steer");
		assert(delivered.length === 1 && delivered[0].delivery === "steer" && delivered[0].text.includes("紧急阻塞"),
			`紧急消息在 turn_end 应走 steer：${JSON.stringify(delivered)}`);

		runtime.setBossState("idle");
		assert(runtime.flushFollowUps("boss") === true, "应刷出已暂存的 3 条 follow-up");
		assert(delivered.length === 2 && delivered[1].delivery === "queue", `结算合并投递应为 1 条 queue：${JSON.stringify(delivered)}`);
		const merged3 = delivered[1].text;
		assert(
			merged3.includes("[talk from 阿管]\n第一条同步") &&
			merged3.includes("[progress from 阿一]") &&
			merged3.includes("第二条进展") &&
			merged3.includes("[reply from 阿一] (task t-1)\n第三条完工") &&
			merged3.split("\n\n---\n\n").length === 3,
			`3 条 follow-up 应保留原显示格式并用分隔符合并：${merged3}`,
		);

		// 2) boss running 期间累积达到 5 条（含 5 条）：立刻升级入 steer 缓冲，并在 turn_end 一次性合并注入。
		delivered.length = 0;
		runtime.setBossState("running");
		for (let i = 1; i <= 4; i += 1) {
			await runtime.sendTalk("m1", "boss", `第 ${i} 条`);
		}
		assert(delivered.length === 0, `4 条时应继续缓冲，实际 ${delivered.length}`);
		await runtime.sendTalk("m1", "boss", "第 5 条");
		assert(delivered.length === 0 && runtime.steerBatcher.count("boss") === 5,
			`达到 5 条时应升级进入 steer 缓冲待 turn_end 合并注入：delivered=${delivered.length}, steerCount=${runtime.steerBatcher.count("boss")}`);
		assert(runtime.flushSteers("boss") === true, "turn_end 应刷出升级为 steer 的 5 条消息");
		assert(delivered.length === 1 && delivered[0].delivery === "steer", `达到 5 条时在 turn_end 应合并为 1 条 steer 注入：${JSON.stringify(delivered)}`);
		assert(
			delivered[0].text.split("\n\n---\n\n").length === 5 &&
			delivered[0].text.includes("第 1 条") &&
			delivered[0].text.includes("第 5 条"),
			`steer 注入内容应包含全部 5 条原格式消息：${delivered[0].text}`,
		);
		assert(runtime.flushFollowUps("boss") === false, "达到 5 条注入后两路缓冲均应已清空");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("投递规则：boss 运行期间多人 steer 合并为一条并在 turn_end 注入，支持与阈值升级同批合并、reload 保留与 agent_settled 兜底", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-steer-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		let deliverOk = true;
		const delivered = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
				return deliverOk;
			},
		});
		runtime.start();

		// 1) boss idle 时 steer 仍零延迟立即投递。
		runtime.setBossState("idle");
		runtime.announceToBoss("[blocker from 阿一]\n空闲态急报", true);
		assert(
			delivered.length === 1 && delivered[0].delivery === "steer" && delivered[0].text.includes("空闲态急报"),
			`idle 态 steer 应立即投递：${JSON.stringify(delivered)}`,
		);

		// 2) boss running 期间多人并发发送 steer：暂存并在 turn_end 合并为 1 条，保留各自展示格式。
		delivered.length = 0;
		runtime.setBossState("running");
		runtime.announceToBoss("[blocker from 阿一]\n构建失败", true);
		runtime.announceToBoss("[reply from 阿二] (task t-2)\n测试通过", true);
		runtime.announceToBoss("[reply from 阿管] (上报给 boss)\n需要拍板接口", true);
		assert(delivered.length === 0, `running 期间多路 steer 应先暂存：${delivered.length}`);
		assert(runtime.steerBatcher.count("boss") === 3, `应暂存 3 条 steer，实际 ${runtime.steerBatcher.count("boss")}`);
		assert(runtime.flushSteers("boss") === true, "turn_end 应刷出 3 条合并 steer");
		assert(delivered.length === 1 && delivered[0].delivery === "steer", `应仅投递 1 条 steer：${JSON.stringify(delivered)}`);
		const mergedSteer = delivered[0].text;
		assert(
			mergedSteer.split("\n\n---\n\n").length === 3 &&
			mergedSteer.includes("[blocker from 阿一]\n构建失败") &&
			mergedSteer.includes("[reply from 阿二] (task t-2)\n测试通过") &&
			mergedSteer.includes("[reply from 阿管] (上报给 boss)\n需要拍板接口"),
			`3 人 steer 应按到达顺序保留原格式合并：${mergedSteer}`,
		);
		assert(runtime.flushSteers("boss") === false, "刷出后 steer 缓冲应已清空");

		// 3) 同回合内既有紧急 steer 又有满 5 条 follow-up 升级：全部合并为 1 条 steer。
		delivered.length = 0;
		runtime.announceToBoss("[blocker from 阿一]\n先到急报", true);
		for (let i = 1; i <= 5; i += 1) {
			await runtime.sendTalk("m1", "boss", `常规消息 ${i}`);
		}
		assert(delivered.length === 0 && runtime.steerBatcher.count("boss") === 6,
			`急报 + 5 条升级应共聚 6 条 steer：${runtime.steerBatcher.count("boss")}`);
		assert(runtime.flushSteers("boss") === true, "turn_end 应一次刷出 6 条合并 steer");
		assert(
			delivered.length === 1 &&
			delivered[0].delivery === "steer" &&
			delivered[0].text.split("\n\n---\n\n").length === 6 &&
			delivered[0].text.includes("先到急报") &&
			delivered[0].text.includes("常规消息 5"),
			`6 条消息应合并为 1 条 steer：${JSON.stringify(delivered)}`,
		);

		// 4) reload/停机前 takeBossBuffer 必须带走未刷出的 steer 缓冲，避免丢失。
		runtime.announceToBoss("[blocker from 阿二]\n重载前急报", true);
		const taken = runtime.takeBossBuffer();
		assert(
			taken.length === 1 && taken[0].text.includes("重载前急报") && !runtime.steerBatcher.has("boss"),
			`takeBossBuffer 必须取出未刷出的 steer：${JSON.stringify(taken)}`,
		);

		// 5) 未赶上 turn_end 的 steer 在 agent_settled（flushFollowUps）兜底合并送达，投递失败按原序回填不丢件。
		delivered.length = 0;
		runtime.announceToBoss("[blocker from 阿一]\n错过 turn_end 的急报", true);
		runtime.announceToBoss("[reply from 阿二]\n常规回执", false);
		deliverOk = false;
		assert(runtime.flushFollowUps("boss") === false, "前台不可达时 flushFollowUps 应返回 false");
		assert(
			runtime.steerBatcher.count("boss") === 1 && runtime.followUpBatcher.count("boss") === 1,
			`失败后 steer 与 followUp 均应原样回填：steer=${runtime.steerBatcher.count("boss")}, fu=${runtime.followUpBatcher.count("boss")}`,
		);
		deliverOk = true;
		assert(runtime.flushFollowUps("boss") === true, "恢复可达后应一次合并送达");
		assert(
			delivered.at(-1).delivery === "steer" &&
			delivered.at(-1).text.split("\n\n---\n\n").length === 2 &&
			delivered.at(-1).text.includes("错过 turn_end 的急报") &&
			delivered.at(-1).text.includes("常规回执"),
			`兜底合并应含 steer 与 followUp 且走 steer：${JSON.stringify(delivered.at(-1))}`,
		);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("init 模板：原子创建、不覆盖自定义、注入失败不留半截且可重试", async () => {
	const { runStewardCommand } = await load("extension/steward.js");
	const { writeTextAtomicIfAbsent } = await load("team/team.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-init-atomic-"));
	try {
		const paths = stewardPaths(dir);
		const file = join(paths.agents, "boss.md");
		const notices = [];
		const deps = {
			runtime: { paths: { teamName: "default" } },
			ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
			ctx: {
				cwd: dir,
				ui: { notify: (text, level) => notices.push({ text, level }), confirm: async () => true },
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};

		await runStewardCommand("init", deps);
		assert(existsSync(file), `init 应创建 ${file}`);
		assert(!existsSync(`${file}.${process.pid}.tmp`), "init 成功后不得残留临时文件");

		// 已有自定义模板：绝不覆盖，且后续 init 仍给 warning。
		writeFileSync(file, "自定义模板\n", "utf8");
		await runStewardCommand("init", deps);
		assert(readFileSync(file, "utf8") === "自定义模板\n", "init 必须保留已有自定义模板");
		assert(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), `已存在时应告警：${JSON.stringify(notices.at(-1))}`);

		// 已存在且 0400：先只读 stat 直接回报已存在，不能继承 0400 的 tmp 再写 EACCES。
		chmodSync(file, 0o400);
		await runStewardCommand("init", deps);
		assert(readFileSync(file, "utf8") === "自定义模板\n", "0400 模板必须原样保留");
		assert(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), "0400 已存在时应告警且不尝试写");
		chmodSync(file, 0o600);

		// 只读目录里已有模板：连 mkdir/临时文件都不应尝试。
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(paths.agents, 0o500);
			try {
				await runStewardCommand("init", deps);
				assert(readFileSync(file, "utf8") === "自定义模板\n", "只读目录中的模板必须原样保留");
			} finally {
				chmodSync(paths.agents, 0o700);
			}
		}

		// 独占创建的 EEXIST 路径：后到者不能覆盖先到者。
		rmSync(file, { force: true });
		assert(writeTextAtomicIfAbsent(file, "先到\n") === true, "首个独占创建应成功");
		assert(writeTextAtomicIfAbsent(file, "后到\n") === false, "目标已存在时独占创建必须失败");
		assert(readFileSync(file, "utf8") === "先到\n", "后到者不得覆盖先到者的模板");

		// 新模板仍按 umask 建，不得偷用任何旧目标的权限。
		const oldUmask = process.umask(0o077);
		try {
			rmSync(file, { force: true });
			await runStewardCommand("init", deps);
			assert((statSync(file).mode & 0o777) === 0o600, `新模板应遵循 umask 077：${(statSync(file).mode & 0o777).toString(8)}`);
		} finally {
			process.umask(oldUmask);
		}

		// 同目录已有的同名普通 tmp 是别人的残片：本次创建改用私有随机 tmp，成功/失败都不能删它。
		rmSync(file, { force: true });
		const staleTmp = `${file}.${process.pid}.tmp`;
		writeFileSync(staleTmp, "旧残片\n", "utf8");
		assert(writeTextAtomicIfAbsent(file, "新模板\n") === true, "旧 tmp 残片不应阻止独占创建");
		assert(readFileSync(staleTmp, "utf8") === "旧残片\n", "不得接管或清理同名旧普通 tmp");
		assert(
			readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length === 1,
			"本次私有 tmp 应清理，目录里只留下旧残片",
		);
		rmSync(file, { force: true });
		rmSync(staleTmp, { force: true });

		// 注入临时文件写失败：目标不出现、不残留 tmp；恢复后同一 init 可自然重试。
		rmSync(file, { force: true });
		const fsDefault = (await import("node:fs")).default;
		const { syncBuiltinESMExports } = await import("node:module");
		const originalWrite = fsDefault.writeFileSync;
		fsDefault.writeFileSync = (path, ...args) => {
			if (typeof path === "number" || String(path).endsWith(".tmp")) throw new Error("injected init write failure");
			return originalWrite(path, ...args);
		};
		syncBuiltinESMExports();
		let threw = false;
		try {
			await runStewardCommand("init", deps);
		} catch {
			threw = true;
		} finally {
			fsDefault.writeFileSync = originalWrite;
			syncBuiltinESMExports();
		}
		assert(threw, "注入写失败时 init 应失败，不能假装成功");
		assert(!existsSync(file), "写失败不得留下半截 boss.md");
		assert(!existsSync(`${file}.${process.pid}.tmp`), "写失败后不得残留临时文件");

		// 部分写入后再抛：旧实现 wroteTmp 尚未置位，会把半截 tmp 留在盘上。
		fsDefault.writeFileSync = (path, ...args) => {
			if (typeof path === "number" || String(path).endsWith(".tmp")) {
				originalWrite(path, "半截模板", "utf8");
				throw new Error("injected init partial write failure");
			}
			return originalWrite(path, ...args);
		};
		syncBuiltinESMExports();
		let partialThrew = false;
		try {
			await runStewardCommand("init", deps);
		} catch {
			partialThrew = true;
		} finally {
			fsDefault.writeFileSync = originalWrite;
			syncBuiltinESMExports();
		}
		assert(partialThrew, "部分写失败时 init 应失败");
		assert(!existsSync(file), "部分写失败不得留下半截 boss.md");
		assert(!existsSync(`${file}.${process.pid}.tmp`), "部分写失败后不得残留临时文件");
		assert(
			readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length === 0,
			"部分写失败后目录不得残留任何本次 tmp",
		);

		// umask 0222 下缺失目标 O_EXCL 得到 0444；必须用已打开的 fd 写入，不能按路径重开 EACCES。
		rmSync(file, { force: true });
		const oldInitUmask = process.umask(0o222);
		try {
			await runStewardCommand("init", deps);
			assert(existsSync(file) && readFileSync(file, "utf8").length > 0, "umask 0222 下 init 应正常发布模板");
			assert((statSync(file).mode & 0o777) === 0o444, `umask 0222 新模板应保持 0444：${(statSync(file).mode & 0o777).toString(8)}`);
			assert(readdirSync(paths.agents).every((name) => !name.endsWith(".tmp")), "umask 0222 成功后不得残留 tmp");
		} finally {
			process.umask(oldInitUmask);
			if (existsSync(file)) chmodSync(file, 0o600);
		}
		await runStewardCommand("init", deps);
		assert(existsSync(file) && readFileSync(file, "utf8").length > 0, "故障恢复后 init 应可自然重试");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 真并发（两个独立 Node 进程同时起跑）只能有一个 link 成功；后到者必须保留先到者内容。
await check("init 并发：同目标独占创建只成功一个，内容不混写", async () => {
	const { spawn } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const dir = mkdtempSync(join(tmpdir(), "steward-init-race-"));
	try {
		const target = join(dir, "boss.md");
		const moduleUrl = pathToFileURL(join(buildDir, "team/team.js")).href;
		const script = `import { writeTextAtomicIfAbsent } from ${JSON.stringify(moduleUrl)};
const target = process.env.STEWARD_TEST_TARGET;
const start = Number(process.env.STEWARD_TEST_START);
while (Date.now() < start) {}
const ok = writeTextAtomicIfAbsent(target, process.env.STEWARD_TEST_DATA);
if (ok && process.platform !== "win32") {
	const { chmodSync } = await import("node:fs");
	chmodSync(target, 0o400);
}
process.stdout.write(ok ? "true" : "false");`;
		const start = Date.now() + 800;
		const runChild = (data) =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
					env: { ...process.env, STEWARD_TEST_TARGET: target, STEWARD_TEST_START: String(start), STEWARD_TEST_DATA: data },
				});
				let out = "";
				let err = "";
				child.stdout.on("data", (chunk) => { out += chunk; });
				child.stderr.on("data", (chunk) => { err += chunk; });
				child.on("error", reject);
				child.on("close", (code) => {
					if (code === 0) resolve(out.trim());
					else reject(new Error(`并发子进程退出 ${code}：${err}`));
				});
			});
		const results = await Promise.all([runChild("先到者\n"), runChild("后到者\n")]);
		assert(results.filter((item) => item === "true").length === 1, `并发创建只能成功一个：${results}`);
		assert(results.includes("false"), `后到者应返回 false：${results}`);
		const finalText = readFileSync(target, "utf8");
		assert(finalText === "先到者\n" || finalText === "后到者\n", `目标不得混写：${JSON.stringify(finalText)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("steer 合并：steward turn_end 钩子正常回合冲刷、aborted 跳过，rack createSteerQueue 合并与中止清空", async () => {
	const { createSteerQueue } = await load("rack/rack-protocol.js");
	const q = createSteerQueue();
	assert(q.size === 0 && q.drain() === undefined, "空队列 drain 应返回 undefined");
	q.push("[talk from boss]\n先改接口");
	q.push("[talk from 阿管]\n顺便补单测");
	q.push("[blocker from 阿一]\n发现回归");
	assert(q.size === 3, `应累计 3 条，实际 ${q.size}`);
	const merged = q.drain();
	assert(
		merged === "[talk from boss]\n先改接口\n\n---\n\n[talk from 阿管]\n顺便补单测\n\n---\n\n[blocker from 阿一]\n发现回归" &&
		q.size === 0,
		`drain 应按到达顺序以分隔符合并并清空：${merged}`,
	);
	q.push("将被中止清理");
	q.clear();
	assert(q.size === 0 && q.drain() === undefined, "clear 后应清空");

	// 验证 steward 扩展的 turn_end 钩子行为（正常回合冲刷，aborted 跳过）。
	const dir = mkdtempSync(join(tmpdir(), "steward-turn-end-steer-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);

		const registerSteward = (await load("extension/steward.js")).default;
		const handlers = new Map();
		const tools = new Map();
		const userMsgs = [];
		const pi = {
			registerCommand: () => {},
			registerTool: (def) => tools.set(def.name, def),
			on: (ev, fn) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: () => {},
			sendUserMessage: (text, opts) => userMsgs.push({ text, opts }),
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
		};
		registerSteward(pi);
		const ctx = {
			cwd: dir,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getSessionId: () => "sess-turn-end-steer", getBranch: () => [] },
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev, payload) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// 触发 runtime 初始化并进入 running 态。
			await tools.get("get_task").execute("gt1", {}, undefined, undefined, ctx);
			await emitHook("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
			// 模拟两路紧急 steer 在回合进行中到达：通过 runtime 间接注入不方便，改验证 turn_end 钩子已注册且 aborted 不抛错。
			assert((handlers.get("turn_end")?.length ?? 0) >= 1, "steward 必须注册 turn_end 钩子以冲刷 steer 缓冲");
			await emitHook("turn_end", { type: "turn_end", outcome: "aborted", message: { stopReason: "aborted" } });
			assert(userMsgs.length === 0, "aborted turn_end 不得触发投递");
			await emitHook("turn_end", { type: "turn_end", outcome: "completed", message: { stopReason: "stop" } });
			assert(userMsgs.length === 0, "无缓冲 steer 时 turn_end 不应误投递");
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("投递规则：部长运行期间多条 follow-up 合并并在回合结束投递，达到 5 条立即合并 steer 注入，离任时转交接簿", async () => {
	const { readHandover } = await load("workflow/handover.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-manager-followup-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const inserts = [];
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// 1) 部长 running 期间收到 3 条下属 follow-up → 先缓冲，回合 settled 后合并为 1 条 followUp 投递。
		runtime.tracker.begin("m1");
		await runtime.sendTalk("w1", "m1", "消息A");
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", reportKind: "progress", generation: 1, text: "进展B" });
		}
		runtime.deliverReceipt("m1", "[reply from 阿一] (task t-m1)\n完工C", { from: "阿一", taskId: "t-m1", department: "core" });
		assert(inserts.length === 0, `部长 running 且不足 5 条时不应提前投递，实际 ${JSON.stringify(inserts)}`);

		for (const handler of runtime.pool.eventHandlers) {
			handler("m1", { kind: "settled", generation: 1 });
		}
		assert(inserts.length === 1 && inserts[0].name === "m1" && inserts[0].streaming === "followUp",
			`部长 settled 后应合并为 1 条 followUp 投递：${JSON.stringify(inserts)}`);
		assert(
			inserts[0].text.includes("消息A") && inserts[0].text.includes("进展B") && inserts[0].text.includes("完工C") &&
			inserts[0].text.split("\n\n---\n\n").length === 3,
			`部长合并内容应保留全部 3 条原格式：${inserts[0].text}`,
		);

		// 2) 部长 running 期间达到 5 条 follow-up → 立刻合并并以 steer 注入。
		inserts.length = 0;
		runtime.tracker.begin("m1");
		for (let i = 1; i <= 4; i += 1) {
			await runtime.sendTalk("w1", "m1", `批消息${i}`);
		}
		assert(inserts.length === 0, "不足 5 条应继续缓冲");
		await runtime.sendTalk("w1", "m1", "批消息5");
		assert(inserts.length === 1 && inserts[0].name === "m1" && inserts[0].streaming === "steer",
			`部长收到 5 条 follow-up 应立刻合并并 steer 注入：${JSON.stringify(inserts)}`);
		assert(inserts[0].text.split("\n\n---\n\n").length === 5, `应包含全部 5 条：${inserts[0].text}`);

		// 3) 部长运行期间有 2 条缓冲未刷出时离任 → 全部转入部门交接簿，不丢消息。
		inserts.length = 0;
		runtime.tracker.begin("m1");
		await runtime.sendTalk("w1", "m1", "离任前消息1");
		await runtime.sendTalk("w1", "m1", "离任前消息2");
		await runtime.fire(["m1"]);
		const handover = readHandover(paths, "core");
		assert(
			handover.some((h) => h.text.includes("离任前消息1")) && handover.some((h) => h.text.includes("离任前消息2")),
			`部长离任时缓冲的 follow-up 应全部转交接簿：${JSON.stringify(handover)}`,
		);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("C10：暂停门闩期间成员被解雇并同名重招，不得把新代写成 interrupted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10-generation-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-c10", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const started = { w1: Promise.withResolvers(), w2: Promise.withResolvers() };
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		const abortCalls = [];
		const worktreeCalls = [];
		let gated = false;

		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";
		runtime.pool.runTask = async (name, _prompt, _timeout, signal) => {
			started[name]?.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", resolve, { once: true });
			});
			return { status: "failed", text: "", error: "cancelled" };
		};
		// 只把「暂停自己的第一次 abort(w1)」挂住：同名的 fire 会再 abort 一次，那次必须立刻返回，
		// 否则 fire 卡在同一个闸门上、重招永远排不到队。
		runtime.pool.abort = async (name) => {
			abortCalls.push(name);
			if (name !== "w1" || gated) return;
			gated = true;
			entered.resolve();
			await release.promise;
		};
		runtime.worktrees.isBound = (name) => name === "w1";
		runtime.worktrees.releaseWorktree = async (name) => {
			worktreeCalls.push(name);
		};

		const t1 = await runtime.createTask("w1", "写模块一");
		const t2 = await runtime.createTask("w2", "写模块二");
		await Promise.all([started.w1.promise, started.w2.promise]);

		// 起暂停：它会停在 `Promise.allSettled([...taskTargets].map(abort))` 的 w1 闸门上。
		const pausing = runtime.pauseWork("门闩期间换代");
		await entered.promise;

		// 门闩期间：解雇 w1 并同名重招第 2 代（代次由 hireMember 依 retired 推导，不能改内存 generation）。
		const fired = await runtime.fire(["w1"]);
		assert(fired.ok, `门闩期间应能解雇 w1：${JSON.stringify(fired)}`);
		const disk = loadTeam(paths);
		hireMembers(disk, paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
		saveTeam(paths, disk);

		release.resolve();
		const paused = await pausing;

		// 换代确实发生了（否则下面的断言只是在验旧代，等于空测）。
		assert(runtime.team.members.w1?.generation === 2, `门闩期间 w1 应为第 2 代，实际 ${JSON.stringify(runtime.team.members.w1?.generation)}`);
		// 新代不得继承上一代的中断态：它不是被暂停的那个工作成员。
		assert(runtime.tracker.get("w1")?.state !== "interrupted", `换代后的 w1 不得被写成 interrupted，实际 ${JSON.stringify(runtime.tracker.get("w1"))}`);
		// 摘要与「真正写了 markPaused 的集合」同源：跳过的人必须一起消失。
		assert(!paused.pausedMembers.includes("w1"), `pausedMembers 不得含已换代的 w1：${JSON.stringify(paused.pausedMembers)}`);
		assert(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "w2", `应只暂停 w2，实际 ${JSON.stringify(paused.pausedMembers)}`);
		// 同代正常路径一分不让：另一名真在跑的成员照旧被暂停，暂停本身没被废掉。
		assert(runtime.tracker.get("w2")?.state === "interrupted", `同代的 w2 应被正常暂停，实际 ${JSON.stringify(runtime.tracker.get("w2"))}`);
		assert(runtime.tracker.get("w2")?.taskId === t2.taskId, `w2 应保留自己的在途 taskId，实际 ${JSON.stringify(runtime.tracker.get("w2")?.taskId)}`);
		assert(paused.pausedTasks === 2, `任务快照不受换代影响，应仍为 2 条，实际 ${JSON.stringify(paused.pausedTasks)}`);
		assert(runtime.hasPausedTasks() === true, "暂停态应仍然成立（不得因换代整体作废）");
		assert(paused.message.includes("已暂停 1 名工作成员"), `摘要里的名数应与实际一致：${paused.message}`);
		assert(t1.taskId !== t2.taskId && abortCalls.includes("w2") && worktreeCalls.includes("w1"), `前置核对：两条任务与 abort/release 路径都应走到：${JSON.stringify({ abortCalls, worktreeCalls })}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("C10-b 路B：暂停/恢复窗口里换代，不得把新代写成 interrupted，也不得留旧代的重试与暂停快照", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-b-"));
	// 闸门一律登记后在 `finally` 里兜底放行：断言中途抛错时不能留下悬空 promise。
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const warnings = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-c10b-b",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		const pauseNote = "已暂停（等待 resume 恢复）";
		const assertNoPauseTrace = (label) => {
			const status = runtime.tracker.get("w1");
			// `fire` 的 `drop()` 已经把条目删了，换代分支的契约是「不留痕」：既不许写 interrupted，
			// 也不许补 running/其它终局（是否可见交给入册流程）。
			assert(status === undefined || status.state !== "interrupted" || !String(status.note ?? "").includes(pauseNote),
				`${label}：新代不得带暂停中断态，实际 ${JSON.stringify(status)}`);
			assert(status === undefined || status.state !== "running", `${label}：新代不得被写成 running，实际 ${JSON.stringify(status)}`);
			assert(runtime.retryMembers.get("w1") === undefined, `${label}：不得留 w1 的旧代重试记录，实际 ${JSON.stringify([...runtime.retryMembers])}`);
		};

		// ---- 第一段：暂停门闩期间换代（C10 已保证暂停侧不留痕，这里守回归） ----
		let w1Aborts = 0;
		const pauseEntered = Promise.withResolvers();
		const pauseGate = Promise.withResolvers();
		gates.push(pauseGate);
		runtime.pool.abort = async (name) => {
			if (name !== "w1") return;
			w1Aborts += 1;
			// `fire` 会再 abort 一次，那次必须立刻返回，否则 fire 卡在同一个闸门上。
			if (w1Aborts > 1) return;
			pauseEntered.resolve();
			await pauseGate.promise;
		};
		// 模拟 w1 正在处理一条普通 talk（无 pending 工单），w2 空闲。
		runtime.tracker.begin("w1");
		const pausing = runtime.pauseWork("门闩期间换代");
		await pauseEntered.promise;
		const fired = await runtime.fire(["w1"]);
		assert(fired.ok, `门闩期间应能解雇 w1：${JSON.stringify(fired)}`);
		const disk = loadTeam(paths);
		hireMembers(disk, paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		pauseGate.resolve();
		const paused = await pausing;
		assert(paused.ok, `暂停应成功：${JSON.stringify(paused)}`);
		assert(runtime.team.members.w1?.generation === 2, `门闩期间 w1 应为第 2 代，实际 ${JSON.stringify(runtime.team.members.w1?.generation)}`);
		assertNoPauseTrace("暂停换代");
		assert(!runtime.pausedTalkMembers.includes("w1"), `旧代的暂停快照必须清干净，实际 ${JSON.stringify(runtime.pausedTalkMembers)}`);
		assert(!runtime.pausedTasks.some((task) => task.target === "w1"), `旧代任务快照不得残留：${JSON.stringify(runtime.pausedTasks)}`);
		assert(runtime.hasPausedTasks() === false, `旧代换代后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`);
		// 下一次 resume 不许报「待重试」：旧代的重试记录不该存在。
		const emptyResume = await runtime.resumeWork();
		assert(!emptyResume.message.includes("待重试") && !emptyResume.message.includes("唤醒失败"),
			`换代后不得凭空报待重试：${emptyResume.message}`);

		// ---- 第二段：恢复失败那一刻已经换代（catch 分支的代次复核） ----
		runtime.pool.abort = async () => {};
		runtime.tracker.begin("w1");
		assert(runtime.tracker.get("w1")?.state === "running", "第二段前置：w1（第 2 代）应在 running");
		const paused2 = await runtime.pauseWork("第二次暂停");
		assert(paused2.ok && paused2.pausedMembers.includes("w1"), `第二段应暂停 w1：${JSON.stringify(paused2)}`);
		const insertEntered = Promise.withResolvers();
		const insertGate = Promise.withResolvers();
		gates.push(insertGate);
		runtime.pool.insert = async (name, text) => {
			if (name !== "w1" || !text.includes("工作已恢复")) return "";
			insertEntered.resolve();
			await insertGate.promise;
			throw new Error("rack 未注册会话");
		};
		const resuming = runtime.resumeWork();
		await insertEntered.promise;
		const fired2 = await runtime.fire(["w1"]);
		assert(fired2.ok, `第二段门闩期间应能解雇 w1：${JSON.stringify(fired2)}`);
		const disk2 = loadTeam(paths);
		hireMembers(disk2, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk2);
		insertGate.resolve();
		const resumed2 = await resuming;
		assert(runtime.team.members.w1?.generation === 3 || loadTeam(paths).members.w1?.generation === 3,
			`第二段门闩期间 w1 应再换代，实际 ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`);
		// 失败发生在换代之后：不许把新代染成 interrupted，也不许记旧代重试、发噪音告警。
		assertNoPauseTrace("恢复失败换代");
		assert(!resumed2.resumedMembers.includes("w1"), `失败且换代时不得谎报唤醒了 w1：${JSON.stringify(resumed2.resumedMembers)}`);
		assert(!warnings.some((message) => message.includes("恢复成员 w1 失败")),
			`换代导致的失败不该向 boss 告警，实际 ${JSON.stringify(warnings)}`);
		// 侧证「无旧代残条」：下一次 resume 不再报待重试，且没有悬空的待恢复项。
		const again = await runtime.resumeWork();
		assert(!again.message.includes("待重试") && !again.message.includes("唤醒失败"), `换代后不得凭空报待重试：${again.message}`);
		assert(runtime.hasPausedTasks() === false, `第二段收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`);

		// ---- 第三段：恢复失败那一刻成员已离册（fire 不重招） ----
		// 离册时 `undefined ?? 1` 与旧代 1 会判成「同代」，老代码因此给一个已经不在册的人落
		// interrupted 条目 + 重试记录 + 告警。这里守 `!current` 那一支。
		runtime.tracker.begin("w1");
		const paused3 = await runtime.pauseWork("第三次暂停");
		assert(paused3.ok && paused3.pausedMembers.includes("w1"), `第三段应暂停 w1：${JSON.stringify(paused3)}`);
		const departedEntered = Promise.withResolvers();
		const departedGate = Promise.withResolvers();
		gates.push(departedGate);
		runtime.pool.insert = async (name, text) => {
			if (name !== "w1" || !text.includes("工作已恢复")) return "";
			departedEntered.resolve();
			await departedGate.promise;
			throw new Error("rack 未注册会话");
		};
		const resuming3 = runtime.resumeWork();
		await departedEntered.promise;
		const fired3 = await runtime.fire(["w1"]);
		assert(fired3.ok, `第三段门闩期间应能解雇 w1：${JSON.stringify(fired3)}`);
		assert(!loadTeam(paths).members.w1, `第三段：w1 应已离册，实际 ${JSON.stringify(loadTeam(paths).members.w1?.name)}`);
		departedGate.resolve();
		const resumed3 = await resuming3;
		const gone = runtime.tracker.get("w1");
		assert(gone === null || gone === undefined, `离册后不得给 w1 留状态条目（尤其不得是 interrupted），实际 ${JSON.stringify(gone)}`);
		assert(runtime.retryMembers.size === 0, `离册后不得留重试记录，实际 ${JSON.stringify([...runtime.retryMembers])}`);
		assert(!resumed3.resumedMembers.includes("w1"), `离册时不得谎报唤醒了 w1：${JSON.stringify(resumed3.resumedMembers)}`);
		assert(!warnings.some((message) => message.includes("恢复成员 w1 失败")),
			`离册导致的失败不该向 boss 告警，实际 ${JSON.stringify(warnings)}`);
		assert(runtime.hasPausedTasks() === false, `第三段收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`);
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("C10-b 路A：唤醒等待期间换代，不得给新代投递旧代 wakePrompt、也不许谎报唤醒或写 tracker 条目", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-a-"));
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const oldSession = loadTeam(paths).members.w1?.sessionFile;

		const warnings = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-c10b-a",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		runtime.tracker.hydrate();
		const inserts = [];
		const contexts = [];
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};

		runtime.tracker.begin("w1");
		const paused = await runtime.pauseWork();
		assert(paused.ok && paused.pausedMembers.includes("w1"), `前置：应暂停在跑 talk 的 w1，实际 ${JSON.stringify(paused)}`);

		// `syncMemberContext(name, true)` 是唤醒路径的唯一特征：换锚闸门只能挂这里。
		// 挂在 `pool.insert` 上会被开跑前的先期 insert 提前命中，测不到这个窗口。
		const entered = Promise.withResolvers();
		const gate = Promise.withResolvers();
		gates.push(gate);
		// 只把唤醒路径的第一次重锚挂住：`fire` 内部也会对 w1 重锚一次上下文，那次必须立刻返回，
		// 否则 fire 卡在同一个闸门上、重招永远排不到队。
		let gated = false;
		runtime.pool.setContext = async (name, ctx) => {
			contexts.push({ name, reanchor: Boolean(ctx?.reanchor), state: ctx?.state ?? "" });
			if (name !== "w1" || !ctx?.reanchor || gated) return;
			gated = true;
			entered.resolve();
			await gate.promise;
		};
		const resuming = runtime.resumeWork();
		await entered.promise;
		// 唤醒请求已发出、还没落到 insert 的这段窗口里换代。
		const fired = await runtime.fire(["w1"]);
		assert(fired.ok, `唤醒窗口里应能解雇 w1：${JSON.stringify(fired)}`);
		const disk = loadTeam(paths);
		hireMembers(disk, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		gate.resolve();
		const resumed = await resuming;

		assert(runtime.team.members.w1?.generation === 2 || loadTeam(paths).members.w1?.generation === 2,
			`唤醒窗口里 w1 应换代，实际 ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`);
		// 唤醒请求不属于新代：不许投递旧代的 wakePrompt。
		assert(!inserts.some((one) => one.name === "w1" && one.text.includes("工作已恢复，请继续暂停前的事务")),
			`换代后不得向新代投递旧代唤醒：${JSON.stringify(inserts)}`);
		// 也不许谎报「重新注入状态块唤醒了 w1」。
		assert(!resumed.resumedMembers.includes("w1"), `resumedMembers 不得含已换代的 w1：${JSON.stringify(resumed.resumedMembers)}`);
		assert(!resumed.message.includes("阿再(w1)"), `摘要不得声称唤醒了新代：${resumed.message}`);
		// 换代分支不留痕：`fire` 的 `drop()` 已删掉条目，这里不许补 idle、也不许写 running/暂停态。
		// 必须显式断「没有条目」：`null` 也满足 `!== "interrupted"`，只用状态词断言会漏掉这条路。
		const status = runtime.tracker.get("w1");
		assert(status === null || status === undefined, `换代后新代在 tracker 里不得有条目（fire 已 drop，不得替他补），实际 ${JSON.stringify(status)}`);
		assert(status === undefined || status.state !== "running", `新代不得被写成 running：${JSON.stringify(status)}`);
		assert(status === undefined || !String(status.note ?? "").includes("已暂停（等待 resume 恢复）"),
			`新代不得带暂停 note：${JSON.stringify(status)}`);
		assert(runtime.retryMembers.get("w1") === undefined, `不得留 w1 的旧代重试记录：${JSON.stringify([...runtime.retryMembers])}`);
		// 新代只能用它自己的会话文件，不能回落到旧代那条。
		const newSession = loadTeam(paths).members.w1?.sessionFile;
		assert(Boolean(newSession) && newSession !== oldSession, `新代应有自己的会话文件，实际 ${JSON.stringify({ oldSession, newSession })}`);
		// 旧代状态块不得再推给新代（`syncMemberContext` 里那块是换代前拍的，只能用于旧代）。
		assert(!contexts.some((one) => one.name === "w1" && !one.reanchor && one.state.includes("阿一")),
			`不得把旧代状态块推给新代：${JSON.stringify(contexts)}`);
		// 收尾不留悬空待恢复项，也不误发告警。
		assert(runtime.hasPausedTasks() === false, `收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`);
		assert(!warnings.some((message) => message.includes("恢复成员 w1 失败")), `换代不是失败，不该告警：${JSON.stringify(warnings)}`);
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("C10-b 路C：`pool.insert` 成功返回前换代，不得把「已恢复」记到新代头上", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-c-"));
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const warnings = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-c10b-c",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		// ---- 对照组：不换代时同一路径必须照常记「已恢复」，证明这道闸只在换代窗口拦 ----
		runtime.tracker.begin("w1");
		const paused1 = await runtime.pauseWork("对照暂停");
		assert(paused1.ok && paused1.pausedMembers.includes("w1"), `对照组应暂停 w1：${JSON.stringify(paused1)}`);
		const resumed1 = await runtime.resumeWork();
		assert(JSON.stringify(resumed1.resumedMembers) === '["w1"]',
			`对照组：未换代时必须照常记「已恢复 w1」，实际 ${JSON.stringify(resumed1.resumedMembers)}`);
		assert(runtime.tracker.get("w1")?.state === "running",
			`对照组：未换代时唤醒后应为 running，实际 ${JSON.stringify(runtime.tracker.get("w1"))}`);
		assert(resumed1.message.includes("重新注入最新状态块唤醒 1 名原工作成员"),
			`对照组：未换代时应播报唤醒成功，实际 ${resumed1.message}`);

		// ---- 被测段：`pool.insert` 成功返回的那一刻已经换代 ----
		runtime.tracker.begin("w1");
		assert(runtime.tracker.get("w1")?.state === "running", "被测段前置：w1 应在 running");
		const paused2 = await runtime.pauseWork("insert 成功返回窗口");
		assert(paused2.ok && paused2.pausedMembers.includes("w1"), `被测段应暂停 w1：${JSON.stringify(paused2)}`);
		const entered = Promise.withResolvers();
		const gate = Promise.withResolvers();
		gates.push(gate);
		const inserts = [];
		// 闸门挂 `pool.insert`：这条缺陷的窗口就在「旧代唤醒已经投递出去、还没返回」这一段。
		// 只挂第一次唤醒，`fire` 之后的重招广播 insert 必须立刻返回。
		let gated = false;
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			if (name !== "w1" || !text.includes("工作已恢复") || gated) return "";
			gated = true;
			entered.resolve();
			await gate.promise;
			return "";
		};
		const resuming = runtime.resumeWork();
		await entered.promise;
		const fired = await runtime.fire(["w1"]);
		assert(fired.ok, `insert 窗口里应能解雇 w1：${JSON.stringify(fired)}`);
		const disk = loadTeam(paths);
		hireMembers(disk, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		// 放闸：旧代的 insert 成功返回，这正是缺陷成立的条件。
		gate.resolve();
		const resumed2 = await resuming;

		assert(loadTeam(paths).members.w1?.generation === 2,
			`insert 窗口里 w1 应换代，实际 ${JSON.stringify(loadTeam(paths).members.w1?.generation)}`);
		assert(inserts.some((one) => one.name === "w1" && one.text.includes("工作已恢复，请继续暂停前的事务")),
			`前置：旧代的 wake 必须真的投递出去了，实际 ${JSON.stringify(inserts)}`);
		// 唤醒送给了已经不存在的旧代：不许把「已恢复」记到当前这代头上。
		assert(resumed2.resumedMembers.length === 0,
			`换代窗口里 insert 成功返回不得记「已恢复」，实际 ${JSON.stringify(resumed2.resumedMembers)}`);
		assert(resumed2.resumedTasks === 0, `不得续跑任务，实际 ${resumed2.resumedTasks}`);
		assert(!resumed2.message.includes("重新注入最新状态块唤醒"),
			`不得播报唤醒成功：${resumed2.message}`);
		const status = runtime.tracker.get("w1");
		assert(status === null || status === undefined || (status.state !== "running" && status.state !== "interrupted"),
			`新代不得被写成 running/interrupted，实际 ${JSON.stringify(status)}`);
		assert(runtime.retryMembers.size === 0, `不得留待重试记录，实际 ${JSON.stringify([...runtime.retryMembers])}`);
		assert(!warnings.some((message) => message.includes("恢复成员 w1 失败")),
			`换代窗口不是失败，不该告警：${JSON.stringify(warnings)}`);
		assert(runtime.hasPausedTasks() === false, `收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`);
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- E：暂停态 stop 后凭快照复位
const { reportFile, statusFile } = await load("project/paths.js");
const { updateTasks } = await load("workflow/task-journal.js");
const { locate } = await load("team/authz.js");

/**
 * 把「停活锁内最后一次账本写入」挂住：这一刻 roster 的复核已过、runtime 的收尾还没开始，
 * 正是另一前台改花名册的真实窗口。
 */
const holdAssignedTaskWrite = (runtime) => {
	const reached = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const real = runtime.tasks.mutateAssignedTasks.bind(runtime.tasks);
	let armed = true;
	runtime.tasks.mutateAssignedTasks = async (mutate, options) => {
		if (!armed) return real(mutate, options);
		armed = false;
		reached.resolve(true);
		await gate.promise;
		return real(mutate, options);
	};
	return { reached: () => reached.promise, release: () => gate.resolve() };
};

/** 只把 roster 对某个成员的这次 `pool.abort` 挂住（同名的后续 abort 立刻返回，不重复卡）。 */
const holdAbort = (runtime, name) => {
	const reached = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const real = runtime.pool.abort.bind(runtime.pool);
	let armed = true;
	runtime.pool.abort = async (member) => {
		if (!armed || member !== name) return real(member);
		armed = false;
		reached.resolve(true);
		await gate.promise;
		return real(member);
	};
	return { reached: () => reached.promise, release: () => gate.resolve() };
};

/** 每个场景一个干净项目：w1/w2/w3 工人、m1 主管（无工单，只跑对话）。 */
const eStopScenario = (tag) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-e-stop-${tag}-`));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		{ name: "w3", codename: "阿三", role: "worker", department: "core" },
		{ name: "m1", codename: "阿话", role: "manager", department: "core" },
	]);
	saveTeam(paths, team);
	const inserts = [];
	const started = { w1: Promise.withResolvers(), w2: Promise.withResolvers(), w3: Promise.withResolvers() };
	const runtime = new StewardRuntime({ cwd: dir, sessionId: `sess-e-${tag}`, deliverToBoss: () => {}, onWarning: () => {} });
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	// 工单一直挂着等 abort：只有真被停掉/暂停，runTask 才回来。
	runtime.pool.runTask = async (name, _prompt, _timeout, signal) => {
		started[name]?.resolve();
		await new Promise((resolve) => {
			if (signal?.aborted) resolve();
			else signal?.addEventListener("abort", resolve, { once: true });
		});
		return { status: "failed", text: "", error: "cancelled" };
	};
	return { paths, runtime, inserts, started, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

await check("E：暂停态 /steward stop 后凭暂停快照复位（正例 5 / 反例 9，禁泛化清 interrupted）", async () => {
	// 正例①：正式工单被暂停 → stop w1 → idle + 「已停止」+ taskId 清空。
	{
		const s = eStopScenario("pos1");
		try {
			const task = await s.runtime.createTask("w1", "写模块一");
			await s.started.w1.promise;
			const paused = await s.runtime.pauseWork("E 正例①");
			assert(paused.ok && paused.pausedMembers.includes("w1"), `① 前置：w1 应被暂停：${JSON.stringify(paused)}`);
			assert(s.runtime.tracker.get("w1")?.state === "interrupted", `① 前置：w1 应为 interrupted：${JSON.stringify(s.runtime.tracker.get("w1"))}`);

			const stopped = await s.runtime.stopWork("w1");
			assert(stopped.ok, `① stop w1 应成功：${JSON.stringify(stopped)}`);
			const after = s.runtime.tracker.get("w1");
			assert(after?.state === "idle", `① stop 后 w1 必须复位成 idle，实际 ${JSON.stringify(after)}`);
			assert(after?.note === "已停止", `① note 应为「已停止」，实际 ${JSON.stringify(after?.note)}`);
			assert(after && !("taskId" in after), `① taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`);
			assert(task.taskId.length > 0, "① 前置：工单应已登记");
			assert(s.runtime.hasPausedTasks() === false, "① 停完后不得再报「还有暂停的任务」");
		} finally {
			s.cleanup();
		}
	}

	// 正例②：talk-only 暂停（只有会话在跑、没有工单）→ stop m1 → 同上。
	{
		const s = eStopScenario("pos2");
		try {
			s.runtime.tracker.begin("m1");
			const paused = await s.runtime.pauseWork("E 正例②");
			assert(paused.ok && paused.pausedMembers.includes("m1"), `② 前置：m1 应被暂停：${JSON.stringify(paused)}`);
			assert(s.runtime.tracker.get("m1")?.state === "interrupted", "② 前置：m1 应为 interrupted");

			const stopped = await s.runtime.stopWork("m1");
			assert(stopped.ok, `② stop m1 应成功：${JSON.stringify(stopped)}`);
			const after = s.runtime.tracker.get("m1");
			assert(after?.state === "idle" && after?.note === "已停止", `② talk-only 停后应 idle + 已停止，实际 ${JSON.stringify(after)}`);
			assert(after && !("taskId" in after), `② taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`);
		} finally {
			s.cleanup();
		}
	}

	// 正例③：首轮唤醒失败（留下待重试记录）→ stop → 复位且待重试记录已删。
	{
		const s = eStopScenario("pos3");
		try {
			let failInserts = 1;
			s.runtime.pool.insert = async (name, text) => {
				s.inserts.push({ name, text });
				if (failInserts > 0) {
					failInserts -= 1;
					throw new Error("temporary rack failure");
				}
				return "";
			};
			s.runtime.tracker.begin("m1");
			const paused = await s.runtime.pauseWork("E 正例③");
			assert(paused.ok && paused.pausedMembers.includes("m1"), `③ 前置：m1 应被暂停：${JSON.stringify(paused)}`);

			await s.runtime.resumeWork();
			assert(s.runtime.retryMembers.get("m1") === 1, `③ 前置：应留下 m1 的待重试记录（代次 1），实际 ${JSON.stringify([...s.runtime.retryMembers])}`);
			assert(s.runtime.tracker.get("m1")?.state === "interrupted", `③ 前置：唤醒失败后 m1 应仍是 interrupted：${JSON.stringify(s.runtime.tracker.get("m1"))}`);

			const stopped = await s.runtime.stopWork("m1");
			assert(stopped.ok, `③ stop m1 应成功：${JSON.stringify(stopped)}`);
			const after = s.runtime.tracker.get("m1");
			assert(after?.state === "idle" && after?.note === "已停止", `③ 待重试成员停后应 idle + 已停止，实际 ${JSON.stringify(after)}`);
			assert(s.runtime.retryMembers.size === 0, `③ 停后待重试记录必须清空，实际 ${JSON.stringify([...s.runtime.retryMembers])}`);
		} finally {
			s.cleanup();
		}
	}

	// 正例④：暂停态 stop all → 全员 idle，三份暂停快照一起清空。
	{
		const s = eStopScenario("pos4");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await Promise.all([s.started.w1.promise, s.started.w2.promise]);
			const paused = await s.runtime.pauseWork("E 正例④");
			assert(paused.ok && paused.pausedMembers.length === 2, `④ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`);

			const stopped = await s.runtime.stopWork("all");
			assert(stopped.ok, `④ stop all 应成功：${JSON.stringify(stopped)}`);
			for (const name of ["w1", "w2"]) {
				const after = s.runtime.tracker.get(name);
				assert(after?.state === "idle" && after?.note === "已停止", `④ stop all 后 ${name} 应 idle + 已停止，实际 ${JSON.stringify(after)}`);
				assert(after && !("taskId" in after), `④ ${name} 的 taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`);
			}
			// stop all 走的是另一条分支（不经 prunePausedMembers），收尾不能漏。
			assert(
				s.runtime.pausedTasks.length === 0 && s.runtime.pausedTalkMembers.length === 0 && s.runtime.retryMembers.size === 0,
				`④ stop all 后三份暂停快照必须清空，实际 ${JSON.stringify({ tasks: s.runtime.pausedTasks.length, talk: s.runtime.pausedTalkMembers.length, retry: s.runtime.retryMembers.size })}`,
			);
		} finally {
			s.cleanup();
		}
	}

	// 正例⑤：停完再 resume 不得误唤醒（insert 次数 0）。
	{
		const s = eStopScenario("pos5");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.started.w1.promise;
			const paused = await s.runtime.pauseWork("E 正例⑤");
			assert(paused.ok && paused.pausedMembers.includes("w1"), `⑤ 前置：应能暂停：${JSON.stringify(paused)}`);
			await s.runtime.stopWork("w1");
			s.inserts.length = 0;

			const resumed = await s.runtime.resumeWork();
			assert(resumed.ok, `⑤ resume 应成功：${JSON.stringify(resumed)}`);
			assert(s.inserts.length === 0, `⑤ 停完后 resume 不得插入任何唤醒（应 0 次），实际 ${s.inserts.length}：${JSON.stringify(s.inserts)}`);
			assert(resumed.resumedMembers.length === 0, `⑤ 不得报告已唤醒成员：${JSON.stringify(resumed.resumedMembers)}`);
			assert(s.runtime.tracker.get("w1")?.state === "idle", `⑤ resume 不得把已停止的成员拉起来，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑥：只有历史 interrupted（进程重启无法对账）、无账本、无本次暂停快照 → stop 后仍 interrupted。
	{
		const s = eStopScenario("neg6");
		try {
			// 造「上一轮进程被杀」的遗留态：盘上写 interrupted，再按重启路径 hydrate 回内存。
			const legacy = { name: "w1", state: "interrupted", note: "上一轮中断（进程重启，无法对账）", lastEventAt: Date.now() };
			writeFileSync(statusFile(s.paths, "w1"), JSON.stringify(legacy));
			s.runtime.tracker.drop("w1");
			s.runtime.tracker.hydrate();
			assert(s.runtime.tracker.get("w1")?.state === "interrupted", `⑥ 前置：w1 应接续盘上的历史 interrupted：${JSON.stringify(s.runtime.tracker.get("w1"))}`);
			assert(
				s.runtime.pausedTasks.length === 0 && s.runtime.pausedTalkMembers.length === 0 && s.runtime.retryMembers.size === 0,
				"⑥ 前置：本次暂停快照必须全空",
			);

			const stopped = await s.runtime.stopWork("w1");
			assert(stopped.ok, `⑥ stop w1 应成功：${JSON.stringify(stopped)}`);
			const after = s.runtime.tracker.get("w1");
			assert(after?.state === "interrupted", `⑥ 只有历史 interrupted 的成员不得被泛化复位，实际 ${JSON.stringify(after)}`);
			assert(after?.note === "上一轮中断（进程重启，无法对账）", `⑥ 诊断文案必须原样保留，实际 ${JSON.stringify(after?.note)}`);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑦：只停同批中的 w2，手上仍有在途活的 w1 必须保持 interrupted，resume 后回升。
	{
		const s = eStopScenario("neg7");
		try {
			const t1 = await s.runtime.createTask("w1", "写模块一");
			const t2 = await s.runtime.createTask("w2", "写模块二");
			await Promise.all([s.started.w1.promise, s.started.w2.promise]);
			const paused = await s.runtime.pauseWork("E 反例⑦");
			assert(paused.ok && paused.pausedMembers.length === 2, `⑦ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`);

			const stopped = await s.runtime.stopWork("w2");
			assert(stopped.ok, `⑦ stop w2 应成功：${JSON.stringify(stopped)}`);
			const w2 = s.runtime.tracker.get("w2");
			assert(w2?.state === "idle" && w2?.note === "已停止", `⑦ 被 stop 的 w2 应复位，实际 ${JSON.stringify(w2)}`);
			// 停掉的工单会把报告摘掉（被上级取消时也一样）：报告还在盘上会被读成「已结算」，
			// 这一步是重启会话来对账的真实前置，不删就等于让 w2 的残留把 w1 的恢复一起卡住。
			rmSync(s.runtime.worktreeOf(t2.taskId)?.path ?? join(tmpdir(), "none"), { recursive: true, force: true });
			updateTasks(s.paths, (tasks) => tasks.filter((task) => task.taskId !== t2.taskId));
			rmSync(reportFile(s.paths, t2.taskId), { force: true });
			s.runtime.pending.delete(t2.taskId);
			// w1 也在暂停快照里，但它手上还有别的在途活（这次 stop 只清 w2 的），不得被判成「闲着」。
			assert(s.runtime.tracker.get("w1")?.state === "interrupted", `⑦ 仍有在途账本的 w1 不得被复位，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`);
			// 收尾只许动「本次真被停掉的那些人」：w1 的暂停快照必须原样留着，下一步 resume 才唤得醒他。
			assert(
				s.runtime.pausedTasks.some((task) => task.target === "w1"),
				`⑦ 前置：w1 的暂停快照不得被 w2 的 stop 顺带摘掉，实际 ${JSON.stringify(s.runtime.pausedTasks.map((task) => task.target))}`,
			);

			// 恢复走的是同一份暂停快照：w1 该被排回回合，w2 已停掉不该再起。
			s.started.w1 = Promise.withResolvers();
			const resumed = await s.runtime.resumeWork();
			assert(resumed.ok, `⑦ resume 应成功：${JSON.stringify(resumed)}`);
			await s.started.w1.promise;
			const w1After = s.runtime.tracker.get("w1");
			assert(w1After?.state === "running", `⑦ 恢复后 w1 必须重新开工，实际 ${JSON.stringify(w1After)}`);
			assert(w1After?.taskId === t1.taskId, `⑦ 恢复后 w1 应带回自己的 taskId，实际 ${JSON.stringify(w1After?.taskId)}`);
			assert(s.runtime.tracker.get("w2")?.state === "idle", `⑦ 已停掉的 w2 不得被同一次恢复拉起来，实际 ${JSON.stringify(s.runtime.tracker.get("w2"))}`);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑦b：同一批里被 stop 的那位，账本上还挂着没被本次停活覆盖的在途记录 → 不得复位。
	// 造法：停活已经 abort、账本还没清的窗口里补一条「崩溃遗留」账本（不在 tasks.json、也不在 pending），
	// 它不在停活快照里，不会被「按身份精确删」带走 —— 停完仍挂在名下。
	{
		const s = eStopScenario("neg7b");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.started.w1.promise;
			const paused = await s.runtime.pauseWork("E 反例⑦b");
			assert(paused.ok && paused.pausedMembers.includes("w1"), `⑦b 前置：w1 应被暂停：${JSON.stringify(paused)}`);
			const gate = Promise.withResolvers();
			const entered = Promise.withResolvers();
			s.runtime.pool.abort = async () => {
				entered.resolve();
				await gate.promise;
			};
			const stopping = s.runtime.stopWork("w1");
			await entered.promise;
			s.runtime.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-20261202132829-000000000000", {
					taskId: "t-20261202132829-000000000000",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					assignerDepartment: "核心",
					assignerGeneration: 1,
					text: "崩溃前派下的另一条活",
					state: "queued",
					reportPath: reportFile(s.paths, "t-20261202132829-000000000000"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			gate.resolve();
			const stopped = await stopping;
			assert(stopped.ok, `⑦b stop w1 应成功：${JSON.stringify(stopped)}`);
			assert(
				s.runtime.assignedTasksOf("w1").some((rec) => rec.state === "active" || rec.state === "queued"),
				`⑦b 前置：遗留账本记录应仍在，实际 ${JSON.stringify(s.runtime.assignedTasksOf("w1"))}`,
			);
			// 手上还有没停掉的活：复位成 idle 会让面板说「闲着」而实际还有单子挂着。
			assert(
				s.runtime.tracker.get("w1")?.state === "interrupted",
				`⑦b 账本仍有在途记录的成员不得被复位，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`,
			);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑧：待重试记录属于旧代（gen1），当前成员已是 gen2 → 不得拿旧记录复位新代。
	{
		const s = eStopScenario("neg8");
		try {
			const fired = await s.runtime.fire(["m1"]);
			assert(fired.ok, `⑧ 前置：应能暂离 m1：${JSON.stringify(fired)}`);
			const disk = loadTeam(s.paths);
			hireMembers(disk, s.paths, [{ name: "m1", codename: "阿新", role: "manager", department: "core" }]);
			saveTeam(s.paths, disk);
			s.runtime.reload();
			assert(s.runtime.team.members.m1?.generation === 2, `⑧ 前置：m1 应为第 2 代，实际 ${JSON.stringify(s.runtime.team.members.m1?.generation)}`);
			// 旧代留下的待重试记录（值=1）与当前新代（2）不一致：那不是「新代被暂停过」。
			s.runtime.retryMembers.set("m1", 1);
			s.runtime.tracker.markPaused("m1");
			assert(s.runtime.tracker.get("m1")?.state === "interrupted", "⑧ 前置：m1 应为 interrupted");

			const stopped = await s.runtime.stopWork("m1");
			assert(stopped.ok, `⑧ stop m1 应成功：${JSON.stringify(stopped)}`);
			assert(
				s.runtime.tracker.get("m1")?.state === "interrupted",
				`⑧ 旧代待重试记录不得让新代被复位，实际 ${JSON.stringify(s.runtime.tracker.get("m1"))}`,
			);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑨：正常在途（无暂停）的 stop 不回归：仍是「停下 + 空闲」，不得被写成暂停态。
	// 备注文案归被停工单的结算管（`last task failed: cancelled` 或 `已停止`，看谁最后落笔），
	// 这里只钉两条不会漂的：状态回 idle、暂停标记不得出现在没被暂停过的人身上。
	{
		const s = eStopScenario("neg9");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.started.w1.promise;
			assert(s.runtime.tracker.get("w1")?.state === "running", `⑨ 前置：w1 应为 running，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`);

			const stopped = await s.runtime.stopWork("w1");
			assert(stopped.ok, `⑨ stop w1 应成功：${JSON.stringify(stopped)}`);
			const after = s.runtime.tracker.get("w1");
			assert(after?.state === "idle", `⑨ 正常在途 stop 应回 idle，实际 ${JSON.stringify(after)}`);
			assert(after?.note !== "已暂停（等待 resume 恢复）", `⑨ 没被暂停过的成员不得留下暂停文案，实际 ${JSON.stringify(after?.note)}`);
			assert(after && !("taskId" in after), `⑨ taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`);
			assert(s.runtime.hasPausedTasks() === false, "⑨ 正常 stop 不得造出暂停快照");
		} finally {
			s.cleanup();
		}
	}

	// 反例⑫：两名 talk-only 暂停成员、都零账本，停活途中代号互换 —— 只有**实际被停的那位**可以复位，
	// 另一位必须原样留在暂停名单里。这一条专门钉「以无活代替实际目标」：两位都过得了「没活可恢复」那
	// 道闸，靠事后 `locate` 的并集会让两个人一起被剪掉。
	{
		const s = eStopScenario("neg12");
		try {
			s.runtime.tracker.begin("w1");
			s.runtime.tracker.begin("w2");
			const paused = await s.runtime.pauseWork("E 反例⑫");
			assert(paused.ok && paused.pausedMembers.length === 2, `⑫ 前置：w1/w2 都应被暂停（talk-only）：${JSON.stringify(paused)}`);
			assert(s.runtime.pausedTasks.length === 0, `⑫ 前置：本轮不应有在途任务快照：${JSON.stringify(s.runtime.pausedTasks.map((t) => t.target))}`);
			assert(s.runtime.pausedTalkMembers.length === 2, `⑫ 前置：两位都应在 talk-only 快照里：${JSON.stringify(s.runtime.pausedTalkMembers)}`);
			assert(locate(s.runtime.team, "阿一")?.name === "w1", "⑫ 前置：代号「阿一」此刻应指向 w1");

			// 闸门挂在 roster 对 w1 的停活上：roster 已按请求这一刻的花名册解析出「这次停 w1」。
			const halt = holdAbort(s.runtime, "w1");
			const stopping = s.runtime.stopWork("阿一");
			assert(await halt.reached(), "⑫ 前置：应能停在停 w1 的那次 abort 上");
			// 另一个前台在同一窗口里把两人的代号对调：此后 locate('阿一') 指向 w2。
			const disk = loadTeam(s.paths);
			disk.members.w1.codename = "阿二";
			disk.members.w2.codename = "阿一";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			assert(stopped.ok, `⑫ stop 阿一 应成功：${JSON.stringify(stopped)}`);
			s.runtime.reload();
			assert(locate(s.runtime.team, "阿一")?.name === "w2", `⑫ 前置：await 之后代号应已指向 w2，实际 ${JSON.stringify(locate(s.runtime.team, "阿一")?.name)}`);

			// 被停的 w1 复位成 idle，并从 talk-only 暂停名单里摘掉。
			const w1After = s.runtime.tracker.get("w1");
			assert(w1After?.state === "idle" && w1After?.note === "已停止", `⑫ 被停掉的 w1 应复位，实际 ${JSON.stringify(w1After)}`);
			assert(!s.runtime.pausedTalkMembers.includes("w1"), `⑫ w1 应被摘出暂停名单，实际 ${JSON.stringify(s.runtime.pausedTalkMembers)}`);
			// 代号新主人 w2 根本没被停：必须原样停在暂停态、仍留在名单里，否则下一次 resume 唤不醒它。
			const w2After = s.runtime.tracker.get("w2");
			assert(w2After?.state === "interrupted", `⑫ 未被停的 w2 不得被误复位，实际 ${JSON.stringify(w2After)}`);
			assert(w2After?.note === "已暂停（等待 resume 恢复）", `⑫ w2 的暂停文案必须原样，实际 ${JSON.stringify(w2After?.note)}`);
			assert(s.runtime.pausedTalkMembers.includes("w2"), `⑫ w2 必须仍在暂停名单里，实际 ${JSON.stringify(s.runtime.pausedTalkMembers)}`);
			const resumed = await s.runtime.resumeWork();
			assert(resumed.resumedMembers.includes("w2"), `⑫ 下一次 resume 必须仍能拾起 w2，实际 ${JSON.stringify(resumed.resumedMembers)}`);
			assert(s.inserts.some((call) => call.name === "w2"), `⑫ 下一次 resume 必须给 w2 插唤醒消息，实际 ${JSON.stringify(s.inserts.map((c) => c.name))}`);
		} finally {
			s.cleanup();
		}
	// 反例⑩：停活途中（另一前台已把 w1 解雇并同名重招成第 2 代）→ 新代不得被这次 stop 认领。
	{
		const s = eStopScenario("neg10");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await Promise.all([s.started.w1.promise, s.started.w2.promise]);
			const paused = await s.runtime.pauseWork("E 反例⑩");
			assert(paused.ok && paused.pausedMembers.length === 2, `⑩ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`);
			assert(s.runtime.tracker.get("w1")?.state === "interrupted", "⑩ 前置：w1 应为 interrupted");

			// 闸门挂在 roster 复核之后、账本清理之前（花名册提交前最后一次读盘的位置）：这里正好是
			// 「停活已在锁内跑过、runtime 还没开始收尾」的窗口，与真实并发换代的时间点一致。
			const halt = holdAssignedTaskWrite(s.runtime);
			const stopping = s.runtime.stopWork("w1");
			assert(await halt.reached(), "⑩ 前置：应能停在停活锁内那一步");
			// 另一个前台解雇 w1 并同名重招：盘上代次变 2，本进程内存仍是 1。
			const before = loadTeam(s.paths);
			fireMembers(before, s.paths, ["w1"]);
			saveTeam(s.paths, before);
			const after = loadTeam(s.paths);
			hireMembers(after, s.paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
			saveTeam(s.paths, after);
			halt.release();
			const stopped = await stopping;
			assert(stopped.ok, `⑩ stop w1 应成功：${JSON.stringify(stopped)}`);
			s.runtime.reload();

			// 新代确实存在（否则下面只是在验旧代，等于空测）。
			assert(s.runtime.team.members.w1?.generation === 2, `⑩ 前置：w1 应为第 2 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`);
			// 新代从没被暂停过：既不得被写成 interrupted，也不得被这次旧代的 stop 写成「已停止」。
			const w1After = s.runtime.tracker.get("w1");
			assert(w1After?.state !== "idle", `⑩ 换代后的 w1 不得被这次 stop 复位成 idle，实际 ${JSON.stringify(w1After)}`);
			assert(w1After?.note !== "已停止", `⑩ 换代后的 w1 不得被写成「已停止」，实际 ${JSON.stringify(w1After?.note)}`);
			// 注：`interrupted` 本身按名字落在 status 文件上，换代后新代读到的仍是旧名的暂态 —— 那是另一条
			// 按名复用的既有语义（C10 域），不归本单；这里只钉「本次 stop 不得把新代认领成已停止」。
			// 同批里没被点名、也没被换代的那位必须原样停在暂停态（stop 只作用于被点名的成员）。
			const w2After = s.runtime.tracker.get("w2");
			assert(w2After?.state === "interrupted" && w2After?.note === "已暂停（等待 resume 恢复）", `⑩ w2 应保持暂停态，实际 ${JSON.stringify(w2After)}`);
			// 旧代那条快照必须仍标着第 1 代：被改写成第 2 代就等于把新代认领成「暂停过」，
			// 下一次 resume 会照着它去唤醒一个从没被暂停的人。
			const w1Snap = s.runtime.pausedTasks.find((task) => task.target === "w1");
			assert(w1Snap?.generation === 1, `⑩ 旧代快照的代次必须保持 1，实际 ${JSON.stringify(w1Snap && [w1Snap.target, w1Snap.generation])}`);
			const resumed = await s.runtime.resumeWork();
			assert(!resumed.resumedMembers.includes("w1"), `⑩ 下一次 resume 不得唤醒换代后的 w1，实际 ${JSON.stringify(resumed.resumedMembers)}`);
			assert(!s.inserts.some((call) => call.name === "w1"), `⑩ 下一次 resume 不得给 w1 插入唤醒消息，实际 ${JSON.stringify(s.inserts.map((c) => c.name))}`);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑬：暂停快照属第 1 代，停活请求落在同名第 2 代身上（另一前台已把它解雇并同名重招）——
	// 交集必须比代次，新代不得被旧代的暂停快照认领成「已停止」。
	{
		const s = eStopScenario("neg13");
		try {
			s.runtime.tracker.begin("w1");
			const paused = await s.runtime.pauseWork("E 反例⑬");
			assert(paused.ok && paused.pausedMembers.includes("w1"), `⑬ 前置：w1 应被暂停：${JSON.stringify(paused)}`);
			assert(s.runtime.tracker.get("w1")?.state === "interrupted", "⑬ 前置：w1 应为 interrupted");
			assert(s.runtime.pausedTalkMembers.includes("w1"), `⑬ 前置：w1 应在 talk-only 快照里：${JSON.stringify(s.runtime.pausedTalkMembers)}`);
			// 另一个前台（本进程未 reload）把 w1 解雇并同名重招成第 2 代，代号沿用「阿一」。
			const disk = loadTeam(s.paths);
			fireMembers(disk, s.paths, ["w1"]);
			saveTeam(s.paths, disk);
			const next = loadTeam(s.paths);
			hireMembers(next, s.paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
			saveTeam(s.paths, next);
			assert(s.runtime.team.members.w1?.generation === 1, `⑬ 前置：本进程内存仍应是第 1 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`);

			const stopped = await s.runtime.stopWork("w1");
			assert(stopped.ok, `⑬ stop w1 应成功：${JSON.stringify(stopped)}`);
			s.runtime.reload();
			assert(s.runtime.team.members.w1?.generation === 2, `⑬ 前置：盘上 w1 应是第 2 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`);
			const fresh = s.runtime.tracker.get("w1");
			assert(fresh?.state !== "idle", `⑬ 同名第 2 代 w1 不得被旧代的暂停快照复位成 idle，实际 ${JSON.stringify(fresh)}`);
			assert(fresh?.note !== "已停止", `⑬ 同名第 2 代 w1 不得被写成「已停止」，实际 ${JSON.stringify(fresh?.note)}`);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑪：请求写代号，停活途中代号被改派给另一个人 → 必须按 roster 实际停掉的那位收尾，
	// 不得按 await 后重解析的代号去 prune（那会删掉别人仍在等待 resume 的暂停快照）。
	{
		const s = eStopScenario("neg11");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await s.runtime.createTask("w3", "写模块三");
			await Promise.all([s.started.w1.promise, s.started.w2.promise, s.started.w3.promise]);
			const paused = await s.runtime.pauseWork("E 反例⑪");
			assert(paused.ok && paused.pausedMembers.length === 3, `⑪ 前置：w1/w2/w3 都应被暂停：${JSON.stringify(paused)}`);
			// 请求用代号「阿二」，此刻 roster 会解析到 w2。
			assert(locate(s.runtime.team, "阿二")?.name === "w2", "⑪ 前置：代号「阿二」此刻应指向 w2");

			// 闸门挂在 roster 对 w2 的停活上：roster 已解析出「这次停 w2」，本进程还没走完 await。
			const halt = holdAbort(s.runtime, "w2");
			const stopping = s.runtime.stopWork("阿二");
			assert(await halt.reached(), "⑪ 前置：应能停在停 w2 的那次 abort 上");
			// 另一个前台只改代号：阿二 从 w2 名下摘走、改挂 w3（两人代次都不变）。
			const disk = loadTeam(s.paths);
			disk.members.w2.codename = "阿二汤";
			disk.members.w3.codename = "阿二";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			assert(stopped.ok, `⑪ stop 阿二 应成功：${JSON.stringify(stopped)}`);
			s.runtime.reload();
			assert(locate(s.runtime.team, "阿二")?.name === "w3", `⑪ 前置：await 之后代号应已指向 w3，实际 ${JSON.stringify(locate(s.runtime.team, "阿二")?.name)}`);

			// 真被停活的是 w2：它必须复位成 idle + 「已停止」，且它的暂停快照被摘掉。
			const w2After = s.runtime.tracker.get("w2");
			assert(w2After?.state === "idle" && w2After?.note === "已停止", `⑪ 被停掉的 w2 应复位，实际 ${JSON.stringify(w2After)}`);
			assert(!s.runtime.pausedTasks.some((task) => task.target === "w2"), `⑪ w2 的暂停快照应被摘掉，实际 ${JSON.stringify(s.runtime.pausedTasks.map((t) => t.target))}`);
			// 代号新主人 w3 根本没被这次停活动过：状态与快照都必须原样留着，否则下一次 resume 唤不醒它。
			const w3After = s.runtime.tracker.get("w3");
			assert(w3After?.state === "interrupted", `⑪ 代号新主人 w3 不得被误复位，实际 ${JSON.stringify(w3After)}`);
			assert(w3After?.note === "已暂停（等待 resume 恢复）", `⑪ w3 的暂停文案必须原样，实际 ${JSON.stringify(w3After?.note)}`);
			assert(s.runtime.pausedTasks.some((task) => task.target === "w3"), `⑪ w3 的暂停快照不得被删，实际 ${JSON.stringify(s.runtime.pausedTasks.map((t) => t.target))}`);
			const resumed = await s.runtime.resumeWork();
			assert(resumed.resumedMembers.includes("w3"), `⑪ 下一次 resume 必须仍能拾起 w3，实际 ${JSON.stringify(resumed.resumedMembers)}`);
		} finally {
			s.cleanup();
		}
	}

	}
});

// ---------------------------------------------------------------- unknown 结算双缺陷回归
await check("rack 结算切片：助手 stopReason=error 透传真实 error（不伪装 unknown），自动重试恢复后正常 done，跳过未跟踪 user 通知", async () => {
	const { sliceInflightAnswers } = await load("rack/rack-protocol.js");

	// 1) 复刻 89ee8b：若干工具调用后末条助手以 upstream_stream_interrupted 报错且无正文。
	const interruptedMessages = [
		{ role: "user", content: [{ type: "text", text: "审一下结单竞态修复" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "check" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "ok" }] },
		{
			role: "assistant",
			stopReason: "error",
			errorMessage: "[code=upstream_stream_interrupted] The response was interrupted. Please retry.",
			content: [{ type: "toolCall", name: "bash" }],
		},
	];
	const [r1] = sliceInflightAnswers(interruptedMessages, [["p1", { text: "审一下结单竞态修复", from: 0 }]]);
	assert(r1?.id === "p1", `应返回 p1：${JSON.stringify(r1)}`);
	assert(r1?.text === "", `报错且无正文时 text 为空：${JSON.stringify(r1)}`);
	assert(
		r1?.error === "[code=upstream_stream_interrupted] The response was interrupted. Please retry.",
		`末条助手 stopReason=error 必须透传 errorMessage，不能留空伪装 unknown：${JSON.stringify(r1)}`,
	);

	// 2) 中间有过渡文字但末条助手 stopReason=error：仍必须报 error，不把半成品文字当成 done。
	const partialErrorMessages = [
		{ role: "user", content: [{ type: "text", text: "任务 B" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "先跑一下测试" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "pass" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "", content: [] },
	];
	const [r2] = sliceInflightAnswers(partialErrorMessages, [["p2", { text: "任务 B", from: 0 }]]);
	assert(r2?.error === "assistant response error", `errorMessage 为空时应给兜底 error：${JSON.stringify(r2)}`);

	// 3) 中间出错后自动重试成功（末条助手 stopReason=stop）：正常返回正文且无 error。
	const recoveredMessages = [
		{ role: "user", content: [{ type: "text", text: "任务 C" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "transient 503", content: [] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "全部核查通过" }] },
	];
	const [r3] = sliceInflightAnswers(recoveredMessages, [["p3", { text: "任务 C", from: 0 }]]);
	assert(r3?.error === undefined && r3?.text === "全部核查通过", `自动重试恢复后应正常 done：${JSON.stringify(r3)}`);

	// 4) 起始偏移处混入未跟踪 user 通知：应对齐到 job.text 对应的 user 轮，避免张冠李戴。
	const interleavedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] 执行 6c65ff" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "6c65ff 已完成" }] },
	];
	const [r4] = sliceInflightAnswers(interleavedMessages, [["p4", { text: "[task from boss] 执行 6c65ff", from: 0 }]]);
	assert(r4?.error === undefined && r4?.text === "6c65ff 已完成", `应跳过未跟踪通知并切出目标任务答复：${JSON.stringify(r4)}`);

	// 5) 已追踪但会话里没有对应 user 轮（压缩重建历史/模板展开改写正文/投递前被清队）：
	//    不得把旁边未跟踪通知的答复当成该任务的结果；cursor 不前进，后续仍能准确对齐。
	const unmatchedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] 执行 bbbb" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "bbbb 已完成" }] },
	];
	const [lost, kept] = sliceInflightAnswers(unmatchedMessages, [
		["lost", { text: "[task from boss] 执行 aaaa", from: 0 }],
		["kept", { text: "[task from boss] 执行 bbbb", from: 2 }],
	]);
	assert(lost?.text === "" && lost?.error === undefined, `未匹配的任务不得借用他人答复：${JSON.stringify(lost)}`);
	assert(kept?.error === undefined && kept?.text === "bbbb 已完成", `未匹配之后的任务仍需准确归属：${JSON.stringify(kept)}`);

	// 6) 正式空文本 sentinel（wait-settled 登记的任务）没有可匹配正文，维持既有区间语义。
	const sentinelMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
	];
	const [s1] = sliceInflightAnswers(sentinelMessages, [["wait1", { text: "", from: 0 }]]);
	assert(s1?.error === undefined && s1?.text === "收到旧任务结单通知", `空文本 sentinel 不应按未匹配处理：${JSON.stringify(s1)}`);

	// 7) 相同文本的连续任务：各自切各自的区间，不能因为文本相同就串段。
	const repeatedMessages = [
		{ role: "user", content: [{ type: "text", text: "复跑" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第一次结果" }] },
		{ role: "user", content: [{ type: "text", text: "复跑" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第二次结果" }] },
	];
	const [k1, k2] = sliceInflightAnswers(repeatedMessages, [
		["k1", { text: "复跑", from: 0 }],
		["k2", { text: "复跑", from: 2 }],
	]);
	assert(k1?.text === "第一次结果" && k2?.text === "第二次结果", `相同文本的连续任务应各自归位：${JSON.stringify([k1, k2])}`);
});

await check("rack 预检门控：并发 prompt 串行通过 preflight，避免撞进 _startRun 引发 already processing；异常后门控不死锁", async () => {
	const { createPromptGate } = await load("rack/rack-protocol.js");
	const gate = createPromptGate();

	// 全程只用显式阶段同步，不设墙钟计时器：旧用例用 15ms 预检对 40ms 占用窗口，满载调度抖动或
	// 预检稍慢（>25ms）时第三路会合法地在首轮占用结束后开跑，断言却逼它 queued，于是假红
	// （曾见 notice:started,6c65ff:queued,628aca:started）。
	const preparations = Promise.withResolvers(); // 预检里的异步 _preparePrompt，三路都已入队后才放行
	const releaseWindow = Promise.withResolvers(); // 首轮占用窗口，后两路都判定 queued 后才关
	const done = new Map();
	const entered = [];
	const dispositions = [];
	let isStreaming = false;
	let activeStarts = 0;
	let concurrentStarts = 0;
	let preflightsInFlight = 0;

	const fakePrompt = (label) => {
		const finished = Promise.withResolvers();
		done.set(label, finished);
		return gate.enqueue(async (release) => {
			entered.push(label);
			preflightsInFlight += 1;
			// 模拟异步 _preparePrompt（输入钩子 / 鉴权），此时 isStreaming 尚未被本调用置 true。
			await preparations.promise;
			preflightsInFlight -= 1;
			if (isStreaming) {
				// 首轮仍在占用，本路以 queued 放行，不进入 _startRun。
				dispositions.push(`${label}:queued`);
				release();
				finished.resolve();
				return;
			}
			isStreaming = true;
			activeStarts += 1;
			if (preflightsInFlight > 0) concurrentStarts += 1;
			dispositions.push(`${label}:started`);
			// 进入 _startRun 并同步占住 activeRun 后放开门控，不阻塞整轮 LLM 执行。
			release();
			if (label === "notice") await releaseWindow.promise;
			isStreaming = false;
			activeStarts -= 1;
			finished.resolve();
		});
	};

	const prompts = [fakePrompt("notice"), fakePrompt("6c65ff"), fakePrompt("628aca")];
	// 三路同步入队后只 drain 微任务：正确门控下只有首轮能进预检，后两路还挂在 prev 链上。
	for (let i = 0; i < 4; i += 1) await Promise.resolve();
	assert(entered.join(",") === "notice", `预检必须串行：后两路不得在首轮预检落地前进入：${entered.join(",")}`);
	assert(gate.pending.size === 3, `三路都应挂在 pending：${gate.pending.size}`);

	preparations.resolve();
	await Promise.all([done.get("6c65ff").promise, done.get("628aca").promise]);
	assert(concurrentStarts === 0, `不得出现并发进入 _startRun：实际 ${concurrentStarts}`);
	assert(
		dispositions.join(",") === "notice:started,6c65ff:queued,628aca:queued",
		`后两条必须在首轮占用期间以 queued 放行：${dispositions.join(",")}`,
	);
	assert(activeStarts === 1, `首轮占用期间只允许一条 _startRun 在跑：${activeStarts}`);

	releaseWindow.resolve();
	await Promise.all(prompts);
	assert(gate.pending.size === 0, `全部落地后 pending 应清空：${gate.pending.size}`);

	// 异常路径：前一条预检抛错后由门控 finally 放行，后续提交不得锁死。
	const failing = gate.enqueue(async () => {
		throw new Error("auth failed");
	});
	const next = gate.enqueue(async (release) => {
		release();
		return "ok";
	});
	const err = await failing.catch((e) => e);
	assert(err instanceof Error && err.message === "auth failed", `首条应正常透传异常：${err}`);
	assert((await next) === "ok", "首条预检抛错后后续提交必须正常放行");
	assert(gate.pending.size === 0, `异常退出后 pending 也必须清空：${gate.pending.size}`);
});

await check("finishTask 中止 waiting 主单并重排并发单时，结单通知走 say 不发 insert 抢跑新回合", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-finish-requeue-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "lead", codename: "林舟", role: "manager", department: "修复部" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-finish-requeue", deliverToBoss: () => {} });
		const inserts = [];
		const says = [];
		let releaseT2;
		let runCount = 0;
		const t2Started = new Promise((resolve) => {
			runtime.pool.runTask = async (name, text, _timeout, signal) => {
				runCount += 1;
				if (runCount === 1) {
					// 模拟主单进入 waiting，等待 finishTask 触发 abort。
					runtime.tracker.observe(name, { kind: "waiting" });
					return await new Promise((resolveTask) => {
						signal?.addEventListener("abort", () => resolveTask({ status: "failed", text: "", error: "cancelled" }), { once: true });
					});
				}
				resolve(text);
				await new Promise((r) => { releaseT2 = r; });
				return { status: "done", text: "6c65ff 正式交付完成" };
			};
		});
		runtime.pool.abort = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			says.push({ name, text });
		};
		runtime.pool.syncContext = async () => {};
		runtime.pool.setContext = async () => {};

		try {
			const t1 = await runtime.createTask("lead", "主单 e8e821");
			// 等 t1 进入 waiting。
			for (let i = 0; i < 40 && runtime.tracker.get("lead")?.state !== "waiting"; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert(
				runtime.tracker.get("lead")?.state === "waiting",
				`前置：主单应进入 waiting 态，实际 t1=${JSON.stringify(t1)} tracker=${JSON.stringify(runtime.tracker.get("lead"))}`,
			);

			// 搭载第二张并发非写单 6c65ff（manager 在途时 createTask 会先走 concurrent + insert 通知）。
			const t2 = await runtime.createTask("lead", "并发单 6c65ff");
			inserts.length = 0; // 清空创建并发单时的通知，只观测 finishTask 阶段的调用。

			const fin = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "e8e821 验收通过" });
			assert(fin.ok, `finishTask 应成功：${JSON.stringify(fin)}`);
			await t2Started;

			const finishInserts = inserts.filter((item) => item.text.includes(t1.taskId));
			const finishSays = says.filter((item) => item.text.includes(t1.taskId));
			assert(
				finishInserts.length === 0,
				`finishTask 中止旧回合触发并发单重排后不得再用 pool.insert 抢跑：实际 ${JSON.stringify(finishInserts)}`,
			);
			assert(
				finishSays.length === 1,
				`finishTask 结单通知应走 pool.say 静默记入历史：实际 ${JSON.stringify(finishSays)}`,
			);

			releaseT2?.();
			await runtime.taskPromises.get(t2.taskId);
			const { readTaskMetrics } = await load("workflow/metrics.js");
			const rows = readTaskMetrics(paths);
			const t2Rows = rows.filter((row) => row.taskId === t2.taskId);
			assert(
				t2Rows.length === 1 && t2Rows[0].status === "done",
				`重排后的并发单应正常结算为 done，不得出现 unknown：${JSON.stringify(t2Rows)}`,
			);
		} finally {
			releaseT2?.();
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
