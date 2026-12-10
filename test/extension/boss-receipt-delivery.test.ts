import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load7 from "../../src/extension/steward.ts";
import * as __load6 from "../../src/project/config.ts";
import * as __load8 from "../../src/project/paths.ts";
import * as __load4 from "../../src/tools/boss/create-task.ts";
import * as __load0 from "../../src/tools/member/index.ts";
import * as __load1 from "../../src/tools/member/report.ts";
import * as __load2 from "../../src/workflow/brief.ts";
import * as __load3 from "../../src/workflow/facts.ts";
import * as __load9 from "../../src/workflow/handover.ts";
import * as __load10 from "../../src/workflow/metrics.ts";
import * as __load5 from "../../src/workflow/report.ts";
import { BossDeliveryRecord, MemberMessage, SentEntry, TOOL_CTX, eventOfKind, firstTool, hireStaff, internals, mustIndex, mustOwn, lastRequest, stripComments, toolText, toolViews } from "./_receipt-fixture.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";


it("M5：回执走追加（不触发模型）；答复切片只认 user 轮", async () => {
	const rackSource = stripComments(readFileSync(new URL("../../src/rack/rack.ts", import.meta.url), "utf8"));
	const sayCase = rackSource.slice(rackSource.indexOf('case "say":'), rackSource.indexOf('case "wait-settled":'));
	expect(sayCase.length, "找不到 say 命令的实现").toBeGreaterThan(0);
	expect(!sayCase.includes("sendUserMessage"), "say 还在用 sendUserMessage（会启动新一轮，M5 复发）").toBeTruthy();
	expect(sayCase.includes("appendCustomMessageEntry"), "say 应当用 appendCustomMessageEntry 只追加不进循环").toBeTruthy();
	// 答复切片必须只认真正的用户消息。
	expect(/isUserTurn|role === "user"/.test(rackSource), "drainAnswers 没有按 user 轮切片").toBeTruthy();
	expect(!sayCase.includes("source: \"extension\""), "不该靠 source 字段猜（rack 里没有这个概念）").toBeTruthy();
	const { withNotes } = runtimeModule;
	expect(typeof withNotes, "缺少 withNotes（M11：笔记要随活带上）").toBe("function");
});

it("M11：被拒的派活只回「已提交」，管理请求有编号", async () => {
	const { createMemberTools } = __load0;
	const requests: RackEvent[] = [];
	const inputs = {
		create_task: { target: "w1", goal: "改文档" },
		finish_task: { taskId: "t-1" },
		talk: { target: "w1", text: "补一句说明" },
		hire: { members: [{ name: "w2" }] },
		fire: { names: ["w1"] },
		note: { target: "w1", text: "补上链接" },
	};
	const tools = toolViews(createMemberTools(Object.keys(inputs), 3, "manager", "docs", (event) => {
		requests.push(event);
		return true;
	}, () => {}));
	expect(tools.length, "管理工具应注册六项").toBe(6);
	for (const tool of tools) {
		const result = await tool.execute("call", inputs[tool.name as keyof typeof inputs], undefined, undefined, TOOL_CTX);
		const event = lastRequest(requests, tool.name);
		expect(event.generation === 3 && event.requestId.startsWith(`${tool.name}-`), `${tool.name} 应提交请求编号和成员代次`).toBeTruthy();
		expect(result.details?.status === "submitted" && result.details.requestId === event.requestId, `${tool.name} 应返回提交状态和同一请求编号`).toBeTruthy();
		if (tool.name === "hire") {
			expect(mustOwn(mustOwn(tool.parameters.properties, "members", "hire.members").items.properties, "role", "hire.members.role").enum?.join(), "部长招聘只公开员工角色").toBe("worker,reviewer,planner");
		}
		if (tool.name === "create_task") {
			const text = toolText(result, tool.name);
			expect(text.includes("Submitted to the front-end") && !text.includes("已派给"), "create_task 只能确认请求已提交").toBeTruthy();
		}
	}
	const { createReportTool } = __load1;
	const reportTool = createReportTool(3, "reviewer", "docs", () => false);
	expect(reportTool.parameters.properties.to.enum?.join(), "汇报只公开直属上级和 boss 收件人").toBe("up,boss");
	const report = await reportTool.execute("call", { text: "发现问题", to: "boss" }, undefined, undefined, TOOL_CTX);
	expect(report.isError && report.details.status === "error", "连接断开时 report 应返回失败").toBeTruthy();
});

it("M11：被拒的派活结论里不出现「已派给」", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m11-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireStaff(team, paths, [
		{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);
	const toManager: MemberMessage[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		requestHireApproval: async () => true,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	// 主管想派给它管不到的部门成员（越权）→ 结论必须是拒绝，不能是「已派给」。
	runtime.pool.insert = async (name, text) => {
		toManager.push({ name, text });
		return "";
	};
	await internals(runtime).handleDelegate({ name: "m1", generation: 1 }, { kind: "delegate", requestId: "talk-42", generation: 1, target: "w1", task: "改 README" });
	const reply = toManager.map((r) => r.text).join("\n");
	expect(!reply.includes("已派给"), `被拒的派活回了「已派给」：${reply}`).toBeTruthy();
	expect(reply.includes("Refused"), `结论里应当说清拒绝理由：${reply}`).toBeTruthy();
	expect(toManager.length === 1 && toManager[0]?.name === "m1", "应主动向发起人的会话投递一次结论").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("M11：笔记真的随下一次任务带进去（不是只落盘）", async () => {
	const { withNotes } = runtimeModule;
	const withNote = withNotes("这块地之前踩过：改 README 别动前两行", "把错字修掉");
	expect(withNote.startsWith("<steward-notes>"), "笔记要包成标签段").toBeTruthy();
	expect(withNote.includes("别动前两行") && withNote.endsWith("把错字修掉"), `笔记与任务拼错了：${withNote}`).toBeTruthy();
	expect(withNotes(undefined, "把错字修掉"), "没有笔记时不该加空标签").toBe("把错字修掉");
	expect(withNotes("   ", "把错字修掉"), "空白笔记也不该加标签").toBe("把错字修掉");
});

it("结构化派活：formatTaskBrief 拼装紧凑键值契约（无 steward-map），boss/manager 参数对齐并透传", async () => {
	const { formatTaskBrief } = __load2;
	const { buildSharedFact } = __load3;
	const { createCreateTaskTool } = __load4;
	const { createMemberTools } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-brief-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/api.ts"), "export function fetchUser() {}\n", "utf8");

		expect(formatTaskBrief("只改错字", undefined, dir), "无契约时保持原文").toBe("只改错字");
		const briefText = formatTaskBrief("补上校验", {
			files: ["src/api.ts:1-12"],
			context: "已核实入口在 fetchUser",
			boundaries: ["只改 src/api.ts", "不要动测试"],
			verify: "pnpm typecheck",
		}, dir);
		expect(briefText.startsWith("补上校验\n- files: src/api.ts:1-12\n"), `应拼装紧凑键值头：${briefText}`).toBeTruthy();
		expect(briefText.includes("- context: 已核实入口在 fetchUser"), "应拼装 context").toBeTruthy();
		expect(briefText.includes("- boundaries: 只改 src/api.ts | 不要动测试") && briefText.includes("- verify: pnpm typecheck"), `应拼装数组边界与验收：${briefText}`).toBeTruthy();
		expect(!briefText.includes("<steward-map>") && !briefText.includes("[派活契约]"), `不应再附带 steward-map 或旧标题：${briefText}`).toBeTruthy();

		const fact = buildSharedFact({
			taskId: "t-fact-goal",
			member: "w1",
			codename: "阿一",
			taskText: briefText,
			reply: "结论：已补上校验",
			reportFileName: "t-fact-goal.md",
		});
		expect(fact.goal, `共享事实只应抽取纯 goal，实际：${fact.goal}`).toBe("补上校验");

		const bossCreate = createCreateTaskTool(() => {
			throw new Error("unused");
		});
		const events: RackEvent[] = [];
		const createTaskTool = firstTool(toolViews(createMemberTools(["create_task"], 2, "manager", "core", (event) => { events.push(event); return true; }, () => {})), "create_task");
		const memberExpectedKeys = "target,title,goal,parentTaskId,files,context,boundaries,verify,isolate,readOnly";
		const bossExpectedKeys = `${memberExpectedKeys},overrideManager`;
		expect(Object.keys(bossCreate.parameters.properties).join(","), `boss create_task 字段应对齐模板：${Object.keys(bossCreate.parameters.properties)}`).toBe(bossExpectedKeys);
		expect(Object.keys(createTaskTool.parameters.properties).join(","), `manager create_task 字段应对齐模板：${Object.keys(createTaskTool.parameters.properties)}`).toBe(memberExpectedKeys);
		expect(bossCreate.parameters.properties.boundaries.type === "array" && mustOwn(createTaskTool.parameters.properties, "boundaries", "boundaries").type === "array", "boundaries 应为字符串数组").toBeTruthy();

		await createTaskTool.execute("c1", {
			target: "w1",
			title: "修复接口校验",
			goal: "修接口",
			files: ["src/api.ts:1"],
			context: "已查明入参为 string",
			boundaries: ["勿改返回值", "不 commit"],
			verify: "pnpm unit",
		}, undefined, undefined, TOOL_CTX);
		const created = eventOfKind(events[0], "delegate", "manager create_task");
		expect(created.title === "修复接口校验" &&
				created.goal === "修接口" &&
				created.files?.[0] === "src/api.ts:1" &&
				created.boundaries?.length === 2 &&
				created.verify === "pnpm unit", "manager create_task 应透传结构化字段（含 title）").toBeTruthy();
		await createTaskTool.execute("c2", {
			target: "w1",
			goal: "显式父任务透传",
			parentTaskId: "t-parent-1",
		}, undefined, undefined, TOOL_CTX);
		expect(eventOfKind(events[1], "delegate", "第二次 create_task").parentTaskId, "manager create_task 应透传 parentTaskId").toBe("t-parent-1");

		const team = loadTeam(stewardPaths(dir));
		hireStaff(team, stewardPaths(dir), [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(stewardPaths(dir), team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent: string[] = [];
		let activeW1State = "";
		runtime.pool.runTask = async (name, text) => {
			sent.push(text);
			if (name === "w1") activeW1State = runtime.memberContextOf("w1")?.state ?? "";
			return { status: "done", text: "ok" };
		};
		runtime.pool.insert = async () => "";
		await internals(runtime).handleDelegate({ name: "m1", generation: 1 }, eventOfKind(events[0], "delegate", "manager 派活"));
		await runtime.settlePending(1000);
		expect(sent[0]?.includes("New task "), `manager 派活应发精简触发消息：${sent[0]}`).toBeTruthy();
		expect(activeW1State.includes("- files: src/api.ts:1") && activeW1State.includes("- boundaries: 勿改返回值 | 不 commit") && !activeW1State.includes("<steward-map>"), `manager 派活应把紧凑契约送达 worker 状态块：${activeW1State}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("回执摘要：长答复抽取结构化要点并指路报告，短答复原样保留", async () => {
	const { summarizeReceipt } = __load5;
	expect(summarizeReceipt("改完了，diff 一行", undefined, "t-1", "t-1.md"), "短答复应原样保留").toBe("改完了，diff 一行");
	expect(summarizeReceipt("", "timeout", "t-1", "t-1.md").includes("[task t-1 failed] timeout"), "失败应带 taskId 与错误").toBeTruthy();
	const longReply = [
		"结论：已修复并发锁问题",
		"改动文件：src/workflow/runtime.ts",
		"验证：pnpm typecheck 通过",
		...Array.from({ length: 40 }, (_, i) => `细节日志第 ${i + 1} 行：${"x".repeat(20)}`),
	].join("\n");
	const summary = summarizeReceipt(longReply, undefined, "t-2", "t-2.md", 200);
	expect(summary.includes("结论：已修复并发锁问题") && summary.includes("t-2.md"), `长答复应抽取要点并指向报告：${summary}`).toBeTruthy();
	expect(summary.length, `回执摘要不应过长：${summary.length}`).toBeLessThan(300);
});

it("分级投递：auto 模式正常完工走 queue，失败与主动 report 走 steer", async () => {
	const { loadConfig } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "steward-auto-delivery-"));
	try {
		const paths = stewardPaths(dir);
		expect(loadConfig(paths).bossDelivery, "默认回执方式应为 auto").toBe("auto");
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
				return true;
			},
		});
		let nextOutcome: TaskOutcome = { status: "done", text: "正常完工" };
		runtime.pool.runTask = async () => nextOutcome;

		await runtime.executeTask("t-ok", "w1", "做任务", join(paths.reports, "t-ok.md"));
		expect(delivered.at(-1)?.delivery, `正常完工应走 queue：${JSON.stringify(delivered.at(-1))}`).toBe("queue");

		nextOutcome = { status: "failed", text: "", error: "boom" };
		await runtime.executeTask("t-err", "w1", "做任务", join(paths.reports, "t-err.md"));
		expect(delivered.at(-1)?.delivery, `失败回执应走 steer：${JSON.stringify(delivered.at(-1))}`).toBe("steer");

		runtime.start();
		const handler = mustIndex(runtime.pool.eventHandlers, 0, "rack 事件处理器");
		handler("w1", { kind: "report", generation: 1, text: "缺少 API 密钥无法继续", escalate: false });
		expect(delivered.at(-1)?.delivery, `阻塞 report 应走 steer：${JSON.stringify(delivered.at(-1))}`).toBe("steer");

		const { runStewardCommand } = __load7;
		const notices: string[] = [];
		const cmdDeps = {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text: string) => notices.push(text), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};
		await runStewardCommand("delivery queue", cmdDeps);
		expect(runtime.config.bossDelivery, "delivery queue 应生效").toBe("queue");
		await runStewardCommand("delivery auto", cmdDeps);
		expect(runtime.config.bossDelivery === "auto" && notices.at(-1)?.includes("auto"), "delivery auto 应生效").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("共享事实：成员完工自动沉淀事实并在后续派活注入，开启新任务自动清理", async () => {
	const { formatFacts, readFacts } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-facts-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent: SentEntry[] = [];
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
		expect(stored.length === 1 && stored[0]?.taskId === "t-fact-1" && stored[0]?.codename === "阿一", `应写入共享事实：${JSON.stringify(stored)}`).toBeTruthy();
		expect(stored[0]?.summary.includes("verifyToken") && stored[0]?.goal === "抽取鉴权模块", `事实目标与摘要应紧凑：${JSON.stringify(stored[0])}`).toBeTruthy();

		await runtime.executeTask("t-fact-2", "w2", "对接鉴权中间件", join(paths.reports, "t-fact-2.md"));
		const w2State = runtime.memberContextOf("w2")?.state ?? "";
		expect(w2State.includes("[FACTS]") && w2State.includes("[阿一 · t-fact-1]") && w2State.includes("verifyToken"), `后续成员状态块应自动带上共享事实：${w2State}`).toBeTruthy();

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
		expect(!formatted.includes("t-0") && !formatted.includes("t-6") && formatted.includes("t-7"), `应仅保留最近条目并排除自身：${formatted}`).toBeTruthy();
		expect(!formatted.includes("</steward-facts>"), `应中和闭合标签防止提前闭合：${formatted}`).toBeTruthy();

		// 开启全新任务时清空旧任务共享事实
		runtime.setTask("开启第二项任务");
		expect(readFacts(paths).length, "setTask 开启新任务应清空旧任务的共享事实").toBe(0);
		await runtime.executeTask("t-fact-3", "w2", "新任务步骤", join(paths.reports, "t-fact-3.md"));
		const freshPrompt = sent.at(-1)?.prompt ?? "";
		expect(!freshPrompt.includes("t-fact-1"), `新任务派活不应残留旧任务事实：${freshPrompt}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("去重注入：成员连续接活对未变黑板/笔记/事实使用轻量占位，变更或失败/换代自动重注", async () => {
	const { BOARD_UNCHANGED_MARKER, NOTES_UNCHANGED_MARKER, FACTS_UNCHANGED_MARKER, composeMemberContext } = __load5;
	const { notesFile } = __load8;
	const dir = mkdtempSync(join(tmpdir(), "steward-dedup-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);
		mkdirSync(paths.notes, { recursive: true });
		writeFileSync(paths.board, "黑板第一版：保持兼容", "utf8");
		writeFileSync(notesFile(paths, "w1"), "笔记第一版：别动导出名", "utf8");

		const pushedContexts: Array<{ member: string; state: string; reanchor: boolean }> = [];
		const sent: string[] = [];
		let failNext = false;
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const origSetContext = runtime.pool.setContext.bind(runtime.pool);
		runtime.pool.setContext = async (member, ctx) => {
			pushedContexts.push({ member, state: ctx?.state ?? "", reanchor: Boolean(ctx?.reanchor) });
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
		expect((sent[0] ?? "").includes("New task t-d1") && !(sent[0] ?? "").includes("黑板第一版"), `派活触发消息应保持精简：${sent[0]}`).toBeTruthy();
		const state1 = runtime.memberContextOf("w1")?.state ?? "";
		expect(state1.includes("黑板第一版：保持兼容") && state1.includes("笔记第一版：别动导出名"), `状态块应注入完整黑板与笔记：${state1}`).toBeTruthy();

		// 第 2 次派活：t-d1 写入的新 fact 自动进入状态块 [FACTS]。
		await runtime.executeTask("t-d2", "w1", "步骤 2", join(paths.reports, "t-d2.md"));
		const state2 = runtime.memberContextOf("w1")?.state ?? "";
		expect(state2.includes("[FACTS]") && state2.includes("t-d1"), `新增事实应进入状态块 [FACTS]：${state2}`).toBeTruthy();

		// 第 3 次派活：board 改动后动态状态块自动读取最新 board，无需在任务正文里重复夹带。
		writeFileSync(paths.board, "黑板第二版：新增限制", "utf8");
		failNext = true;
		await runtime.executeTask("t-d3", "w1", "步骤 3", join(paths.reports, "t-d3.md"));
		expect(pushedContexts.some((c) => c.state.includes("黑板第二版：新增限制")), "黑板变更后状态块应同步最新黑板").toBeTruthy();

		// 第 4 次派活：依然保持最新黑板。
		await runtime.executeTask("t-d4", "w1", "步骤 4", join(paths.reports, "t-d4.md"));
		expect(runtime.memberContextOf("w1")?.state ?? "".includes("黑板第二版：新增限制"), "后续状态块持续读取最新黑板").toBeTruthy();

		// 纯函数直测：composeMemberContext 的去重占位与换代重注逻辑仍可用。
		const first = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "任务 A", generation: 1 });
		const second = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "任务 B", generation: 1, previous: first.next });
		expect(second.text.includes(BOARD_UNCHANGED_MARKER) && second.text.includes(NOTES_UNCHANGED_MARKER), `未变黑板/笔记应使用轻量占位：${second.text}`).toBeTruthy();
		expect(second.text.includes(FACTS_UNCHANGED_MARKER) && !second.text.includes("F1"), `未变事实应使用轻量占位：${second.text}`).toBeTruthy();
		const nextGen = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "任务 C", generation: 2, previous: second.next });
		expect(nextGen.text.includes("B1") && nextGen.text.includes("N1") && nextGen.text.includes("F1"), `换代后应重新注入全部上下文：${nextGen.text}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("共享事实：从 git 实测采集 worktree 与主目录真实改动文件并随 <steward-facts> 注入", async () => {
	const { readFacts } = __load3;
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
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent: SentEntry[] = [];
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
		expect(mainFact?.touchedFiles?.includes("src/feature.ts"), `主目录任务应记录真实改动文件：${JSON.stringify(mainFact)}`).toBeTruthy();

		// 后续派活给 w2 时，成员动态状态块 [FACTS] 应直接带出改动文件清单。
		await runtime.executeTask("t-git-next", "w2", "写测试", join(paths.reports, "t-git-next.md"));
		const w2State = runtime.memberContextOf("w2")?.state ?? "";
		expect(w2State.includes("Changed files: src/feature.ts"), `共享事实应向后续成员状态块注入改动文件清单：${w2State}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("回执摘要：summarizeReceipt 兼容 Markdown 粗体与英文要点标题", async () => {
	const { summarizeReceipt } = __load5;
	const boldZh = [
		"- **结论**：已完成缓存重构",
		"**改动文件**：src/workflow/retention.ts",
		"**验证**：pnpm unit 通过",
		...Array.from({ length: 30 }, (_, i) => `冗余调试输出 ${i}：${"y".repeat(25)}`),
	].join("\n");
	const zhSummary = summarizeReceipt(boldZh, undefined, "t-zh", "t-zh.md", 240);
	expect(zhSummary.includes("已完成缓存重构") && zhSummary.includes("src/workflow/retention.ts") && zhSummary.includes("pnpm unit"), `应抽取粗体中文要点行：${zhSummary}`).toBeTruthy();

	const enReply = [
		"**Summary**: Migrated session compaction to rack IPC",
		"- **Changed files**: src/rack/rack.ts, src/rack/host.ts",
		"Tests: 189 unit checks passed",
		...Array.from({ length: 30 }, (_, i) => `verbose trace line ${i}: ${"z".repeat(25)}`),
	].join("\n");
	const enSummary = summarizeReceipt(enReply, undefined, "t-en", "t-en.md", 260);
	expect(enSummary.includes("Migrated session compaction") && enSummary.includes("src/rack/rack.ts") && enSummary.includes("189 unit checks"), `应抽取英文与粗体要点行：${enSummary}`).toBeTruthy();
});

it("防静默丢历史：facts.json 损坏先备份再写，handover.json 损坏拒绝覆盖写，metrics.jsonl 非 ENOENT 抛出", async () => {
	const { readdirSync } = await import("node:fs");
	const { readFacts, recordFact } = __load3;
	const { loadHandover, push: pushHandover, handoverFile } = __load9;
	const { readTaskMetrics } = __load10;
	const dir = mkdtempSync(join(tmpdir(), "steward-corrupt-guard-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });

		// 1. facts.json 损坏：readFacts 抛出；recordFact 隔离备份 .corrupt-* 后再写入，绝不静默销毁。
		writeFileSync(paths.facts, "{broken json", "utf8");
		let factsThrew = false;
		try { readFacts(paths); } catch { factsThrew = true; }
		expect(factsThrew, "损坏的 facts.json 调用 readFacts 应抛错").toBeTruthy();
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
		expect(backups.length, `应将损坏的 facts.json 隔离备份，实际目录：${readdirSync(paths.root).join(", ")}`).toBe(1);
		expect(readFileSync(join(paths.root, mustIndex(backups, 0, "损坏备份")), "utf8"), "备份文件应保留原损坏内容").toBe("{broken json");
		expect(readFacts(paths).length === 1 && readFacts(paths)[0]?.taskId === "t-new", "备份后新事实应正常写入").toBeTruthy();

		// 2. handover.json 损坏：loadHandover 与 push 均抛错，绝不拿空簿覆盖原文件。
		const hFile = handoverFile(paths);
		writeFileSync(hFile, "{corrupt handover", "utf8");
		let handoverLoadThrew = false;
		try { loadHandover(paths); } catch { handoverLoadThrew = true; }
		expect(handoverLoadThrew, "损坏的 handover.json 调用 loadHandover 应抛错").toBeTruthy();
		let handoverPushThrew = false;
		try { pushHandover(paths, "docs", { kind: "report", from: "w1", to: "m1", text: "msg" }); } catch { handoverPushThrew = true; }
		expect(handoverPushThrew, "损坏的 handover.json 调用 push 应抛错拒绝覆盖").toBeTruthy();
		expect(readFileSync(hFile, "utf8"), "handover.json 原文件不得被静默覆写").toBe("{corrupt handover");

		// 3. metrics.jsonl 非 ENOENT 读错误（如路径被目录占用）应抛出而非静默返回空。
		mkdirSync(paths.metrics, { recursive: true });
		let metricsThrew = false;
		try { readTaskMetrics(paths); } catch { metricsThrew = true; }
		expect(metricsThrew, "metrics.jsonl 非 ENOENT 读错误应抛出").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
