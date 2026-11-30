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

// ---------------------------------------------------------------- M11：结论可回收 + 笔记随活
await check("M11：被拒的派活只回「已提交」，结论按 requestId 取回且不含「已派给」", async () => {
	const rackSource = stripComments(readFileSync(join(root, "src/rack/rack.ts"), "utf8"));
	// 初始回执只确认提交。
	const talkBlock = rackSource.slice(rackSource.indexOf("const talk = {"), rackSource.indexOf("const hire = {"));
	assert(talkBlock.includes("已提交给前台"), "talk 的初始回执要写「已提交」而不是「已派给」");
	assert(!talkBlock.includes("已派给"), "talk 初始回执不能再说「已派给」（M11）");
	// 每个管理工具都要带 requestId。
	for (const name of ["talk", "hire", "fire", "note"]) {
		const at = rackSource.indexOf(`requestId = nextRequestId("${name}")`);
		assert(at > 0, `${name} 没有生成 requestId`);
	}
	// 结论缓存 + take 事件：被拒的请求不许出现「已派给」。
	const runtimeSource = stripComments(readFileSync(join(root, "src/workflow/runtime.ts"), "utf8"));
	assert(runtimeSource.includes("private requestResults = new Map"), "缺少结论缓存");
	assert(runtimeSource.includes('kind === "take"'), "缺少 take 事件处理");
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
	const status = runtime["requestResults"];
	await runtime.handleDelegate({ name: "m1", generation: 1 }, { kind: "delegate", requestId: "talk-42", target: "w1", task: "改 README" });
	const reply = toManager.map((r) => r.text).join("\n");
	assert(!reply.includes("已派给"), `被拒的派活回了「已派给」：${reply}`);
	assert(reply.includes("拒绝"), `结论里应当说清拒绝理由：${reply}`);
	assert([...status.values()].some((text) => reply === `[from steward]\n${text}`), "被拒的结论要保存供 take 取");
	assert(toManager.every((r) => r.name === "m1"), "结论要回到发起人的会话");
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
