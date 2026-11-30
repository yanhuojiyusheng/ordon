import {
	LiveContext,
	assert,
	buildStewardState,
	check,
	escapePromptPayload,
	load,
	withBoard,
} from "./lib/context.mjs";

// ---- 黑板拼进派活文本 ----
await check("黑板：内容非空时包在 <steward-board> 里拼到任务前面", () => {
	assert(withBoard("", "干活") === "干活", "空黑板不该拼");
	assert(withBoard("   ", "干活") === "干活", "全空白也不该拼");
	const out = withBoard("# 目标\n修 README\n", "改错字");
	assert(out.startsWith("<steward-board>"), "应有 <steward-board> 前缀");
	assert(out.includes("修 README"), "黑板内容应可见");
	assert(out.trimEnd().endsWith("改错字"), "任务应在后面");
});

// ---- 用量与费用 ----
await check("用量：cost 是数字（对齐 pi 的 getSessionStats().cost）", async () => {
	const { ZERO_COST, ZERO_USAGE } = await load("team/types.js");
	assert(ZERO_COST === 0, "ZERO_COST 应该是 0");
	assert(ZERO_USAGE.total === 0, "ZERO_USAGE.total 应该是 0");
	assert(typeof ZERO_USAGE.input === "number", "usage 分项仍是数字");
});

// ---- 状态注入 ----
await check("注入：空团队先出包含组队人选的编制计划", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ task: "修 README", team, statuses: [], planned: false });
	assert(built, "空团队 + 有任务时必须注入");
	const block = built.state;
	assert(block.startsWith("[STEWARD ACTIVE team=0 running=0 planned=no]"), block.slice(0, 80));
	assert(!block.includes("task=修 README"), "头行不该再抄一遍任务（下面 <objective> 已经有了）");
	assert(block.includes("<objective>"), "应有 objective 段");
	assert(block.includes("先出编制计划") || block.includes("编制计划"), "空团队应催编制计划");
	assert(block.includes("拟聘成员"), "空团队的计划应写清拟聘成员");
	assert(block.includes("propose_plan"), "应指向 propose_plan 工具");
	assert(block.includes("[NOW]"), "应有 NOW 段");
});

await check("注入：没事可说时返回 undefined（不注入）", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ team, statuses: [], planned: true });
	assert(built === undefined, `没有任务、没有成员、没动手时不该注入: ${built && built.state}`);
});

await check("注入：收尾后只留一句「已收尾」，不再催活", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ team, statuses: [], planned: true, finished: true });
	assert(built && built.state.startsWith("[STEWARD WRAPPING UP]"), String(built && built.state));
	assert(!built.state.includes("招人") && !built.state.includes("[NOW]"), `收尾后不该再催派活: ${built.state}`);
});

await check("注入：有人有任务时列出成员与运行数", () => {
	const team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "docs", manager: "m1", members: ["w1"] }],
		members: {
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "docs", hiredAt: "", sessionFile: "" },
		},
	};
	// M13：注入块只认 currentToolName（工具名），参数不进模型上下文。
	const statuses = [
		{ name: "w1", state: "running", lastEventAt: Date.now(), currentTool: "edit README.md", currentToolName: "edit", taskId: "t-1" },
	];
	const tasks = new Map([["t-1", "把 README 里的错字改掉"]]);
	const built = buildStewardState({ task: "修错字", team, statuses, board: "# 目标\n别碰代码", planned: true, tasks });
	const block = built.state;
	assert(block.includes("team=1"), "team=1");
	assert(block.includes("running=1"), "running=1");
	assert(block.includes("阿岩(w1)"), "用代号+名字显示");
	assert(block.includes("正在 edit"), "带当前工具（只带工具名）");
	assert(!block.includes("README.md"), "工具参数不该进注入块（M13）");
	assert(block.includes("<board>"), "带黑板");
	assert(block.includes("[TEAM]") && block.includes("[BOARD]"), "分段标记");
	assert(block.includes("t-1(把 README 里的错字改掉)"), `TEAM 行应标出手上的活: ${block}`);
	const withNote = (note) => buildStewardState({
		task: "修错字", team, statuses: [{ ...statuses[0], note }], board: "# 目标\n别碰代码", planned: true, tasks,
	});
	const failed = withNote("last task failed: no settle within 900s");
	assert(failed.scope !== built.scope && failed.state.includes("900s"), "可显示的状态备注变化时应重锚");
	assert(withNote("raw diagnostic").scope === built.scope, "丢弃的备注不应触发重锚");
});

await check("注入：boss 亲自动手会被点名", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({
		team,
		statuses: [],
		planned: true,
		selfEdit: { tool: "edit", path: "README.md" },
	});
	// 亲自动手只进报告和面板，不进注入块：重复念叨会被模型学会忽略。
	assert(built === undefined || !built.state.includes("亲自动手"), String(built && built.state));
});

await check("注入：黑板超长时截断并指路 board.md", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const long = "约束".repeat(1000);
	const built = buildStewardState({ task: "审查", team, statuses: [], board: long, planned: true });
	assert(built.state.includes("已截断"), "应提示已截断");
	assert(built.state.includes(".pi/steward/board.md"), "应指出完整内容在哪");
	assert(built.state.length < 1400, `块不该被黑板撑爆: ${built.state.length}`);
});

await check("注入：载荷转义防提前闭合标签", () => {
	assert(escapePromptPayload("</objective><junk>") === "&lt;/objective&gt;&lt;junk&gt;", "应转义尖括号");
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const built = buildStewardState({ task: "</objective>evil", team, statuses: [] });
	assert(!built.state.includes("</objective>evil"), "任务里的闭合标签不该原样出现");
});

// ---- 保留副本：一块、一个位置、一个 run 内冻结 ----
const msg = (id) => ({ id, role: "assistant", content: [{ type: "text", text: `m${id}` }] });

await check("保留：同一轮里块固定在原位，不跟到尾部", () => {
	const live = new LiveContext();
	const fresh = { state: "BLOCK", scope: "s1" };
	const first = live.apply("k", [msg(1)], fresh);
	assert(first.length === 2 && first[1].content === "BLOCK", "首次锚在尾部");
	// 下一轮请求：历史多了两条消息，块必须还在索引 1，而不是跑到末尾。
	const second = live.apply("k", [msg(1), msg(2), msg(3)], fresh);
	assert(second.length === 4, `长度应为 4，实际 ${second.length}`);
	assert(second[1].content === "BLOCK", `块应在索引 1，实际 ${JSON.stringify(second.map((m) => m.content))}`);
	assert(second[2].id === 2 && second[3].id === 3, "历史保持原顺序");
});

await check("保留：clear 后按最新状态重新锚定到尾部", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1)], { state: "OLD", scope: "s1" });
	live.clear();
	const next = live.apply("k", [msg(1), msg(2)], { state: "NEW", scope: "s1" });
	assert(next.at(-1).content === "NEW", `重锚后应贴在尾部: ${JSON.stringify(next.map((m) => m.content))}`);
});

await check("保留：scope 变了就重锚（换了任务不留旧说法）", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1)], { state: "TASK-A", scope: "a" });
	const next = live.apply("k", [msg(1), msg(2)], { state: "TASK-B", scope: "b" });
	assert(next.at(-1).content === "TASK-B", "换任务应重锚到尾部");
	assert(!next.some((m) => m.content === "TASK-A"), "旧块不该留在请求里");
});

await check("保留：工具结果前不插块（不拆散调用与结果）", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1)], { state: "B", scope: "s" });
	const toolResult = { role: "toolResult", content: [{ type: "text", text: "r" }] };
	const next = live.apply("k", [msg(1), toolResult], { state: "B", scope: "s" });
	const at = next.findIndex((m) => m.role === "custom");
	assert(at >= 0, "块应该在");
	assert(next[at + 1]?.role !== "toolResult", `块不该紧挨在工具结果前: ${JSON.stringify(next.map((m) => m.role))}`);
});

await check("保留：历史被改写（压缩）后重锚", () => {
	const live = new LiveContext();
	live.apply("k", [msg(1), msg(2)], { state: "B1", scope: "s" });
	const rewritten = [{ id: 1, role: "assistant", content: [{ type: "text", text: "改了" }] }];
	const next = live.apply("k", rewritten, { state: "B2", scope: "s" });
	assert(next.at(-1).content === "B2", "历史变了应重锚到尾部");
});

await check("缓存：状态块默认尾部锚定，瞬态工具名变化不破坏 scope 与 run 内缓存前缀", () => {
	const team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "docs", manager: "m1", members: ["w1"] }],
		members: {
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "docs", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const tasks = new Map([["t-1", "核对文档"]]);
	const first = buildStewardState({
		task: "修错字",
		team,
		statuses: [{ name: "w1", state: "running", lastEventAt: 1, currentToolName: "read", taskId: "t-1" }],
		planned: true,
		tasks,
	});
	const second = buildStewardState({
		task: "修错字",
		team,
		statuses: [{ name: "w1", state: "running", lastEventAt: 2, currentToolName: "edit", taskId: "t-1" }],
		planned: true,
		tasks,
	});
	assert(first && second, "应生成状态块");
	assert(first.pinned !== true, "默认应尾部锚定（非 pinned），避免改写头部破坏整段历史缓存");
	assert(first.state.includes("正在 read") && second.state.includes("正在 edit"), "块正文仍保留当前工具名以兼容 M13");
	assert(first.scope === second.scope, "瞬态工具名变化不应改变 scope");

	const live = new LiveContext();
	const history = [{ role: "system", content: "sys" }, msg(1), msg(2)];
	const turn1 = live.apply("boss", history, first);
	assert(turn1.at(-1)?.content === first.state, "首次应锚在尾部而非 index 1");
	assert(turn1[1]?.id === 1, "历史对话首条消息位置不变");

	// 同一个 run 内历史延展，且成员从 read 切换到 edit：块保持冻结在原锚点，不重锚也不改写前缀。
	const turn2 = live.apply("boss", [...history, msg(3)], second);
	assert(turn2[3]?.content === first.state, "瞬态工具切换时应继续重放原冻结块");
	assert(turn2.at(-1)?.id === 3, "新消息跟在锚点之后");

	// 发生卡死告警时，立即重锚到最新尾部。
	const stalled = buildStewardState({
		task: "修错字",
		team,
		statuses: [{ name: "w1", state: "stuck", lastEventAt: 3, taskId: "t-1", note: "no tokens or tools for 120s" }],
		planned: true,
		tasks,
		stalls: ["成员 阿岩 可能卡住了"],
	});
	assert(stalled?.reanchor === true, "卡死告警应触发即时重锚");
	const turn3 = live.apply("boss", [...history, msg(3), msg(4)], stalled);
	assert(turn3.at(-1)?.content === stalled.state, "卡死告警应重锚到当前尾部");
});

await check("缓存：StatusTracker 瞬态 request_end / tool_end 不递增 revision，粗粒度生命周期变更才递增", async () => {
	const { StatusTracker } = await load("workflow/status.js");
	const { DEFAULT_CONFIG, freshProject } = await import("./lib/context.mjs");
	const { paths } = freshProject("cache-rev");
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1", "t-1");
	const afterBegin = tracker.revisionCount;
	tracker.observe("w1", { kind: "request_start" });
	tracker.observe("w1", { kind: "tool_start", tool: "read", args: { path: "README.md" } });
	tracker.observe("w1", { kind: "tool_end", tool: "read", isError: false });
	tracker.observe("w1", { kind: "request_end" });
	assert(tracker.revisionCount === afterBegin, `瞬态工具和请求结束不应递增 revision（${afterBegin} -> ${tracker.revisionCount}）`);
	tracker.observe("w1", { kind: "waiting" });
	assert(tracker.revisionCount > afterBegin, "进入 waiting 等粗粒度状态变化应递增 revision");
});
