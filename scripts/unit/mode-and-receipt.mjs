import {
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	assert,
	check,
	hireMembers,
	load,
	loadTeam,
	root,
	runtimeModule,
	saveTeam,
	stewardPaths,
	stripComments,
} from "./lib/context.mjs";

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
		talk: { target: "w1", task: "改文档" },
		hire: { members: [{ name: "w2" }] },
		fire: { names: ["w1"] },
		note: { target: "w1", text: "补上链接" },
	};
	const tools = createMemberTools(Object.keys(inputs), 3, "manager", (event) => {
		requests.push(event);
		return true;
	}, () => {});
	assert(tools.length === 4, "管理工具应注册四项");
	for (const tool of tools) {
		const result = await tool.execute("call", inputs[tool.name]);
		const event = requests.at(-1);
		assert(event?.generation === 3 && event.requestId?.startsWith(`${tool.name}-`), `${tool.name} 应提交请求编号和成员代次`);
		assert(result.details.status === "submitted" && result.details.requestId === event.requestId, `${tool.name} 应返回提交状态和同一请求编号`);
		if (tool.name === "hire") {
			assert(tool.parameters.properties.members.items.properties.role.enum?.join() === "worker,reviewer,planner", "部长招聘只公开员工角色");
		}
		if (tool.name === "talk") {
			const { text } = result.content[0];
			assert(text.includes("已提交给前台") && !text.includes("已派给"), "talk 只能确认请求已提交");
		}
	}
	const { createReportTool } = await load("tools/member/report.js");
	const reportTool = createReportTool(3, "reviewer", () => false);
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
