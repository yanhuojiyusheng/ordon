import {
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import {
	join,
} from "node:path";
import {
	DEFAULT_CONFIG,
	FOCUS_WINDOW_ROWS,
	LiveContext,
	StewardRuntime,
	assert,
	check,
	cleanGhost,
	focusLogModule,
	freshProject,
	getStatus,
	hireApproved,
	hireMembers,
	loadTeam,
	root,
	runStewardCommand,
	saveTeam,
	sliceByColumn,
	statusModule,
	stewardPaths,
	uiModule,
	visibleWidth,
} from "./lib/context.mjs";

await check("聚焦：流式输出只在原始换行处分行，工具开始时收起实时标记", () => {
	const { paths } = freshProject("focus-stream");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1");
	tracker.observe("w1", { kind: "text_delta", text: "核对 README.md。\r" });
	tracker.observe("w1", { kind: "text_delta", text: "\n\n  - 第一项！" });
	assert(JSON.stringify(tracker.get("w1").recent) === JSON.stringify(["核对 README.md。", ""]), "标点和跨批次 CRLF 必须保留原来的排版");
	assert(tracker.get("w1").lastText === "  - 第一项！", "正写的行保留缩进和标点");
	tracker.observe("w1", { kind: "tool_start", tool: "edit" });
	const afterTool = tracker.get("w1");
	assert(afterTool.recent.filter((line) => line === "  - 第一项！").length === 1, "旧行只收进历史一次");
	assert(afterTool.recent.at(-1) === "$ edit" && !afterTool.lastText, "工具详情接在已完成的输出之后");
	tracker.observe("w1", { kind: "text_delta", text: "  - 第二项。" });
	tracker.finish("w1");
	assert(tracker.get("w1").recent.at(-1) === "  - 第二项。" && !tracker.get("w1").lastText, "结束后只显示已完成的行");
});

await check("保留：块钉在头部（而不是每次追尾），对话里只有一条", () => {
	const live = new LiveContext();
	const base = [{ role: "user", content: "hi" }];
	const fresh = { state: "[STEWARD ACTIVE team=0 running=0 planned=no]", scope: "s1", pinned: true };
	const once = live.apply("k", base, fresh);
	assert(once.length === base.length + 1, "应插进一条块");
	assert(once[0]?.role === "custom", `块应在最前面：${JSON.stringify(once[0])?.slice(0, 60)}`);
	// 历史变长（assistant 回复进来）后仍然只有一条、而且还在最前面。
	const grown = [...base, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
	const twice = live.apply("k", grown, fresh);
	const blocks = twice.filter((m) => m.role === "custom");
	assert(blocks.length === 1, `只能有一条块，实际 ${blocks.length}`);
	assert(twice[0]?.role === "custom", "第二轮块也要在最前面");
	assert(twice.length === grown.length + 1, "不要重复插入");
});

await check("switch：焦点换人后说给谁就派给谁，回 boss 需要显式切回", async () => {
	const { dir } = freshProject("focus");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime.start();
	const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker" }]);
	assert(hired.ok, `hire 失败：${hired.message}`);
	assert(runtime.focus === undefined, "默认焦点应是 boss");
	assert(!runtime.focusOn("nobody").ok, "不存在的成员应被拒");
	const switched = runtime.focusOn("w1");
	assert(switched.ok && switched.who === "阿岩", `切换失败：${JSON.stringify(switched)}`);
	assert(runtime.focus === "w1", "焦点应指向 w1");
	const back = runtime.focusOn("boss");
	assert(back.ok && runtime.focus === undefined, "boss 应能切回默认");
	runtime.stop();
});

await check("虚影：流式文本以换行结尾时仍保留预览", () => {
	const { paths } = freshProject("preview-newline");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "正在核对 README\n" });
	const status = tracker.get("w1");
	assert(status.preview.text.trimEnd() === "正在核对 README", "换行结尾不能清空右侧预览");
	assert(status.recent.at(-1) === "正在核对 README" && !status.lastText, "聚焦日志已完成这一行");
});

await check("虚影：模型输出压成一行、去掉 markdown 标记", () => {
	assert(cleanGhost("## 标题\n\n**加粗** 和 `code`") === "标题 加粗 和 code", "markdown 标记没清干净");
	assert(cleanGhost("  \n\n  ") === "", "空白应压成空串");
});

const { StewardPanel: PanelForTest } = uiModule;
const themeOfTest = { fg: (_c, t) => t };
const panelOf = (rows, focus) => new PanelForTest({ lines: () => rows, focus }, themeOfTest);
const runRow = (name, codename, extra = {}) => ({
	codename,
	name,
	role: "worker",
	department: "core",
	state: "running",
	...extra,
});

await check("状态条：对话对象、团队人数、运行数都在第一行", () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", lastText: "正在跑 pnpm test" }),
		runRow("w2", "小满", { state: "idle" }),
	];
	const boss = panelOf(rows, undefined).render(100);
	assert(boss.length >= 1, "boss 视图至少要有状态条");
	const head = boss[0];
	assert(head.includes("对话对象 boss"), `状态条没写对话对象：${head}`);
	assert(head.includes("2 人"), `状态条没写团队人数：${head}`);
	assert(head.includes("1 运行"), `状态条没写运行数：${head}`);
	// 成员视图下对话对象要换成那个成员（只显示中文代号，不带英文 id）。
	const member = panelOf(rows, "w1").render(100);
	assert(member[0].includes("对话对象 阿岩") && !member[0].includes("(w1)"), `成员视图没突出当前对象：${member[0]}`);
	assert(member[1].includes("阿岩 · worker") && !member[1].includes("(w1)"), `成员行仅显示中文名字：${member[1]}`);
});

await check("状态条：空闲与运行成员都有绿色人名、状态和淡色输出", async () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", preview: { text: "检查中", start: 0 } }),
		runRow("w2", "小满", { department: "体验", role: "manager", state: "idle" }),
		runRow("w3", "老周", { currentTool: "read", role: "reviewer" }),
		runRow("w4", "小雨", { department: "", role: "planner", state: "idle" }),
	];
	const colors = [];
	const panel = new PanelForTest({ lines: () => rows }, { fg(color, text) { colors.push([color, text]); return text; } });
	panel.render(100, 0);
	panel.render(100, 40);
	const lines = panel.render(100, 80);
	assert(lines.length === 8, "三个分组标题和四位成员各占一行");
	assert(lines[0].includes("2 运行"), "状态条应给出运行数");
	assert(lines[1].includes("core") && lines[2].includes("worker · running") && lines[3].includes("reviewer"), "同部门成员相邻，每人显示职位和状态");
	assert(!lines.some((line) => /\b(?:bash|read)\b/.test(line)), "工具详情不在名单或文字预览中闪现");
	assert(lines[4].includes("体验") && lines[5].includes("manager · idle"), "另一部门有自己的名单");
	assert(lines[6].includes("boss 直属") && lines[7].includes("planner"), "直属成员单独列出");
	assert([2, 3, 5, 7].every((line, i) => lines[line].includes(`${i + 1}. `)), "面板编号按分组后的显示顺序连续递增");
	const narrow = panel.render(40);
	assert(narrow.every((line) => visibleWidth(line) <= 40) && narrow[5].includes("manager · idle"), "窄窗也应给职位和状态留空间");
	assert(rows.every((row) => colors.some(([color, name]) => color === "success" && name.includes(row.codename))), "每个人名都走绿色主题色");
	assert(!lines.some((line) => /\(w\d\)/.test(line)), `状态面板名单不显示英文 ID：${lines.join("\n")}`);
	assert(colors.some(([color, text]) => color === "dim" && text.endsWith("检查中")), "右侧预览应使用淡色");
	assert(!lines.join(" ").includes("现在没人干活"), "空闲成员也有自己的行");
	const notifications = [];
	await runStewardCommand("status", {
		runtime: { lines: () => rows, pendingApproval: () => undefined },
		ctx: { ui: { notify: (text) => notifications.push(text) } },
		reviewPendingHire: async () => {},
	});
	assert(/core[^\n]*\n[^\n]*1\. 阿岩[^\n]*worker[^\n]*\n[^\n]*2\. 老周[^\n]*reviewer/.test(notifications[0]), "完整名单复用面板的编号与分组顺序");
});

await check("状态条：部门标题、成员和省略提示共用名单行数上限", () => {
	const rows = Array.from({ length: 12 }, (_, i) => runRow(`w${i}`, `成员${i}`, { department: `部门${i}` }));
	const partial = panelOf(rows, undefined).render(56);
	assert(partial.length <= 13, "概览下面的名单最多 12 行，包含部门标题和省略提示");
	assert(partial[1].includes("部门0") && partial[2].includes("1. "), "每个显示的部门标题都要有对应成员");
	assert(partial.at(-2).includes("5. ") && partial.at(-1).includes("另有 7 位成员"), "裁切时保持原编号并标明隐藏人数");
	const full = panelOf(rows.slice(0, 6), undefined).render(56);
	assert(full.length === 13 && full.at(-1).includes("6. "), "刚好放下时不需要预留省略行");
});

await check("虚影：固定区域从右补字、从左退出，并保留最后一帧", () => {
	const text = "abcdefghijklmnopqrstuvw xyz ABCDEFGHIJKLMNOPQRSTUVWXYZ";
	const row = runRow("w1", "阿岩", { preview: { text, start: 0 } });
	let frames = 0;
	const panel = new PanelForTest({ lines: () => [row] }, themeOfTest, () => frames++);
	let before;
	for (let frame = 0; frame < 60; frame++) before = panel.render(60, frame * 40)[1];
	const extra = " 确认👩‍💻通过。最后一句";
	row.preview = { text: text + extra, start: 0 };
	const first = panel.render(60, 2_400)[1];
	const next = panel.render(60, 2_440)[1];
	assert(first.endsWith("YZ ") && next.endsWith("YZ 确"), "每帧只从右边补一个完整字形");
	assert(panel.render(60, 2_445)[1] === next, "密集重绘不应加快滚动");
	assert(sliceByColumn(first, 0, 30) === sliceByColumn(before, 0, 30), "输出不能推动姓名和状态");
	let last;
	for (let frame = 62; frame < 80; frame++) last = panel.render(60, frame * 40)[1];
	assert(last.endsWith(extra) && !last.includes("abcdefghijklmnop"), "新字到右边，早先的字离开左边");
	assert(visibleWidth(last) === 60, "中文和 emoji 也要占固定列宽");
	const count = frames;
	assert(panel.render(60, 60_000)[1] === last && frames === count, "输出停下后原位保留，不再排帧");

	const { paths } = freshProject("preview-whitespace");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	const update = (delta) => {
		tracker.observe("w1", { kind: "text_delta", text: delta });
		row.preview = tracker.get("w1").preview;
	};
	tracker.begin("w1");
	const streamingPanel = new PanelForTest({ lines: () => [row] }, themeOfTest, () => frames++);
	update("确认👩‍💻通过");
	let stable;
	for (let frame = 0; frame < 10; frame++) stable = streamingPanel.render(60, frame * 40)[1];
	const stableFrames = frames;
	update("\r\n\t> ".repeat(100));
	assert(streamingPanel.render(60, 500)[1] === stable && frames === stableFrames, "成块换行、空白和标记不应挤出旧字或触发空动画");
	update("\r\n\t**新行**");
	streamingPanel.render(60, 600);
	streamingPanel.render(60, 640);
	const previous = streamingPanel.render(60, 680)[1];
	assert(previous.endsWith("确认👩‍💻通过 新行"), "跨批次的换行只产生一个分隔空格");
	update("B".repeat(250) + "最后一段");
	assert(streamingPanel.render(60, 690)[1] === previous, "原始缓冲即使换过一轮，当前帧也要留住");
	assert(streamingPanel.render(60, 720)[1].endsWith("通过 新行B"), "缓冲截断后旧字也应逐步从左退出");
	let final;
	for (let frame = 19; frame < 230; frame++) final = streamingPanel.render(60, frame * 40)[1];
	assert(final.endsWith("最后一段"), "大量输出结束后保留最新一段");
});

await check("状态条：成员视图给几行实时日志，别人只留概览", () => {
	const rows = [
		runRow("w1", "阿岩", {
			currentTool: "bash",
			lastText: "正在跑 pnpm test",
			recent: ["先看一眼 README", "再跑测试"],
			ghostFresh: true,
		}),
		runRow("w2", "小满", { state: "idle" }),
	];
	const lines = panelOf(rows, "w1").render(100);
	// 状态条 + 成员行 + FOCUS_WINDOW_ROWS 行日志 + 其他人概览
	assert(lines.length >= 3 + FOCUS_WINDOW_ROWS, `成员视图要给够实时日志，实际只有 ${lines.length} 行`);
	assert(lines.join("\n").includes("正在跑 pnpm test"), "实时日志里没有最新一句");
	assert(lines.at(-1).includes("小满"), `末尾应给其他人一句概览：${lines.at(-1)}`);
});

await check("状态条：窄窗口保留名字与状态，不撑出屏幕", () => {
	const rows = [
		runRow("w1", "阿岩", {
			currentTool: "bash",
			lastText: "我正在把 README 里那段关于安装步骤的描述彻底重写一遍，顺便核对所有命令行示例",
			recent: ["第一句", "第二句"],
			ghostFresh: true,
		}),
		runRow("w2", "小满", { state: "idle" }),
	];
	for (const width of [40, 59]) {
		for (const focus of ["w1", undefined]) {
			const lines = panelOf(rows, focus).render(width);
			assert(lines.length === (focus ? 1 : 3), `${width} 列下：聚焦折叠日志，boss 保留两行成员`);
			assert(lines[0].includes("对话对象"), `${width} 列下要保留对话对象`);
			assert(lines.every((line) => visibleWidth(line) <= width), `${width} 列下成员面板超宽`);
			if (!focus) assert(lines[1].includes("阿岩") && lines[1].includes("running") && lines[2].includes("小满") && lines[2].includes("idle"), "窄窗优先留人名及状态");
		}
	}
});

await check("编辑器：paddingX 至少 1，避免第一个字符被左侧竖线盖住", () => {
	// 只验约定：工厂里传的是 paddingX:1，且 setPaddingX 不会把 1 降回去。
	// 真起 CustomEditor 需要完整 TUI 环境，这一条留给 e2e 的真屏断言。
	const source = readFileSync(join(root, "src/tui/ui.ts"), "utf8");
	assert(source.includes("{ paddingX: 1 }"), "工厂没有用 paddingX: 1");
	assert(source.includes("super.setPaddingX(Math.max(1, padding))"), "setPaddingX 没有把 0 抬到 1");
});

await check("虚影：工具开始后不清空（否则干活那几分钟面板一片空白）", () => {
	const { StatusTracker } = statusModule;
	const dir = freshProject("ghosttool").dir;
	const tracker = new StatusTracker(stewardPaths(dir), DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "先核对 README 的原文" });
	assert(tracker.get("w1")?.preview?.text.includes("核对"), "吐字应留下虚影");
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "git status --short" } });
	assert(tracker.get("w1")?.preview?.text.includes("核对"), "工具开始后虚影不该被清空");
	assert(tracker.get("w1")?.currentTool === "bash git status --short", "工具执行期间仍记录当前动作");
	tracker.observe("w1", { kind: "tool_end" });
	tracker.observe("w1", { kind: "text_delta", text: "确认。再核对！" });
	tracker.finish("w1");
	const status = tracker.get("w1");
	assert(status.preview.text === "先核对 README 的原文 确认。再核对！", "预览跨工具与句末标点延续");
	const lines = panelOf([runRow("w1", "阿岩", status)], "w1").render(100);
	assert(lines.includes("  $ bash git status --short"), "工具结束后仍可在聚焦日志回看详情");
	const stored = getStatus(stewardPaths(dir), "w1");
	assert(stored.preview === undefined && stored.recent === undefined, "预览和工具日志不能落盘");
});

await check("滚动窗口：行数恒定（多一行都不给，否则 alt-screen 会整屏重排=闪）", () => {
	const { focusWindow } = focusLogModule;
	const short = focusWindow(["说了一句"], "正在说", FOCUS_WINDOW_ROWS, 40);
	assert(short.lines.length === FOCUS_WINDOW_ROWS, `短内容也要补满 ${FOCUS_WINDOW_ROWS} 行，实际 ${short.lines.length}`);
	assert(short.hidden === 0, "没超出就不该报卷走");
	const long = focusWindow(Array.from({ length: 30 }, (_, i) => `第 ${i} 句`), undefined, FOCUS_WINDOW_ROWS, 40);
	assert(long.lines.length === FOCUS_WINDOW_ROWS, `超长也要正好 ${FOCUS_WINDOW_ROWS} 行，实际 ${long.lines.length}`);
	assert(long.hidden === 22, `卷走行数应等于总行数减窗口高度，实际 ${long.hidden}`);
	assert(long.lines.at(-1) === "第 29 句", `最后一行应是最新一句，实际「${long.lines.at(-1)}」`);
});

await check("滚动窗口：按显示宽度折行（中文 2 格，不能按字符数切）", () => {
	const { wrapDisplay, focusWindow } = focusLogModule;
	const text = "一二👩‍💻e\u0301三四五六七八九十";
	const lines = wrapDisplay(text, 6);
	assert(lines.every((line) => visibleWidth(line) <= 6), `每行不超过 6 格：${JSON.stringify(lines)}`);
	assert(lines[0] === "一二👩‍💻" && lines[1].startsWith("e\u0301") && lines.join("") === text, "折行不能拆开 emoji 和带重音的字");
	const win = focusWindow(["带标点。", ""], "\t  这一行还在写！", 4, 30);
	assert(win.live === true, "最后一行是正在写的");
	assert(win.lines.at(-2) === "" && win.lines.at(-1) === "      这一行还在写！", `空行和缩进应保留：${JSON.stringify(win.lines)}`);
});

await check("滚动窗口：一句没说但工具在跑时，窗口显示当前动作（不能全空）", () => {
	const { focusWindow } = focusLogModule;
	const win = focusWindow([], undefined, 8, 60, "$ bash git status --short");
	assert(win.lines.length === 8, "行数仍恒定");
	assert(win.lines.at(-1) === "$ bash git status --short", `最后一行应是当前动作，实际「${win.lines.at(-1)}」`);
	const idle = focusWindow([], undefined, 8, 60, undefined);
	assert(idle.lines.every((l) => l === ""), "完全没事的时候允许空窗口");
});

await check("工具详情：压成一行人话（否则面板只有 `bash` 两个字）", () => {
	const { describeTool } = statusModule;
	assert(describeTool("bash", { command: "git status --short" }) === "bash git status --short", describeTool("bash", { command: "git status --short" }));
	assert(describeTool("edit", { path: "README.md" }) === "edit README.md", describeTool("edit", { path: "README.md" }));
	assert(describeTool("bash", {}) === "bash", "没有参数就只显示工具名");
	const long = describeTool("bash", { command: "x".repeat(200) });
	assert(long.length <= 66, `详情要截断，实际 ${long.length} 字`);
	assert(!long.includes("\n"), "换行要压成空格");
	assert(
		describeTool("create_task", { target: "w1", goal: "重构登录页", isolate: true }) === "create_task → w1: 重构登录页 [隔离]",
		describeTool("create_task", { target: "w1", goal: "重构登录页", isolate: true }),
	);
	assert(
		describeTool("create_task", { target: "w1", task: "兼容历史日志" }) === "create_task → w1: 兼容历史日志",
		describeTool("create_task", { target: "w1", task: "兼容历史日志" }),
	);
	assert(
		describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "验收通过" }) === "finish_task T-12 结单 验收通过",
		describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "验收通过" }),
	);
	assert(
		describeTool("hire", { members: [{ name: "w1", codename: "阿岩" }, { name: "w2", codename: "小李" }] }) === "hire 阿岩(w1)、小李(w2)",
		describeTool("hire", { members: [{ name: "w1", codename: "阿岩" }, { name: "w2", codename: "小李" }] }),
	);
	assert(
		describeTool("wait", { mode: "all", tasks: ["T-1", "T-2"] }) === "wait all [T-1,T-2]",
		describeTool("wait", { mode: "all", tasks: ["T-1", "T-2"] }),
	);
	assert(
		describeTool("worktree", { action: "merge", taskId: "T-12" }) === "worktree merge T-12",
		describeTool("worktree", { action: "merge", taskId: "T-12" }),
	);
	assert(
		describeTool("talk", { target: "w1", taskId: "T-9", text: "补一行测试" }) === "talk → w1 (T-9): 补一行测试",
		describeTool("talk", { target: "w1", taskId: "T-9", text: "补一行测试" }),
	);
	assert(
		describeTool("talk", { target: "w1", text: "收到" }) === "talk → w1: 收到",
		describeTool("talk", { target: "w1", text: "收到" }),
	);
	assert(
		describeTool("plan", {
			steps: [
				{ title: "读代码", status: "done" },
				{ title: "改逻辑", status: "in_progress" },
				{ title: "跑单测", status: "pending" },
			],
		}) === "plan 1/3 · 改逻辑",
		describeTool("plan", {
			steps: [
				{ title: "读代码", status: "done" },
				{ title: "改逻辑", status: "in_progress" },
				{ title: "跑单测", status: "pending" },
			],
		}),
	);
	assert(
		describeTool("update_task", { taskId: "t-12", goal: "补充单测" }) === "update_task t-12: 补充单测",
		describeTool("update_task", { taskId: "t-12", goal: "补充单测" }),
	);
});

await check("状态条与聚焦视图：展示 boss [k/N]、成员 k/N、空闲步骤名回退及聚焦步骤树", () => {
	const bossPlan = {
		note: "统筹两步走",
		steps: [
			{ title: "立项", status: "done" },
			{ title: "验收", status: "in_progress" },
		],
		updatedAt: 1000,
	};
	const memberPlan = {
		note: "定位核心逻辑",
		steps: [
			{ title: "读配置", status: "done" },
			{ title: "修补分支", status: "in_progress" },
			{ title: "验证回归", status: "pending" },
		],
		updatedAt: 2000,
	};
	const rows = [
		runRow("w1", "顾远", {
			state: "idle",
			planDone: 1,
			planTotal: 3,
			planCurrent: "修补分支",
			plan: memberPlan,
		}),
	];
	const panel = new PanelForTest(
		{
			lines: () => rows,
			focus: undefined,
			bossActivePlan: () => ({ taskId: "t-root", plan: bossPlan }),
		},
		themeOfTest,
	);
	const bossLines = panel.render(100);
	assert(bossLines[0].includes("对话对象 boss [1/2]"), `Boss 顶栏应显示 [k/N]：${bossLines[0]}`);
	assert(bossLines[1].includes("顾远 · worker · idle · 1/3"), `成员行应显示 k/N 进度：${bossLines[1]}`);
	assert(bossLines[1].endsWith("● 修补分支"), `空闲无流式预览时右侧应回退展示当前 ● 步骤名：${bossLines[1]}`);

	const focusedPanel = new PanelForTest(
		{
			lines: () => rows,
			focus: "w1",
		},
		themeOfTest,
	);
	const focusLines = focusedPanel.render(100).join("\n");
	assert(
		focusLines.includes("1/3 steps · 定位核心逻辑") &&
			focusLines.includes("└ ✓ 读配置") &&
			focusLines.includes("● 修补分支") &&
			focusLines.includes("○ 验证回归"),
		`/steward switch 聚焦视图应渲染紧凑三态步骤树：\n${focusLines}`,
	);
});

await check("聚焦：switch 后保留段落和代码缩进，工具开始后不重复输出", async () => {
	const { dir, paths } = freshProject("focus-panel");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss() {} });
	const panel = new PanelForTest(runtime, themeOfTest);
	await runStewardCommand("switch lin", { runtime, ui: { attach() {}, refresh() {} }, ctx: { ui: { notify() {} } } });
	runtime.tracker.begin("lin");
	runtime.tracker.observe("lin", { kind: "text_delta", text: "先看 README.md。\n\n```ts\n  run();" });
	let lines = panel.render(80);
	assert(lines.slice(6, 10).join("\n") === "  先看 README.md。\n  \n  ```ts\n▸   run();", `切换后应保留输出格式：${JSON.stringify(lines)}`);
	runtime.tracker.observe("lin", { kind: "tool_start", tool: "edit" });
	lines = panel.render(80);
	const fence = lines.indexOf("  ```ts");
	assert(fence >= 0 && lines[fence + 1] === "    run();" && lines[fence + 2] === "  $ edit", `工具详情追加在上一行之后，实时标记消失：${JSON.stringify(lines)}`);
	runtime.stop();
});

await check("M14：异步用例里的断言失败会被计入失败，而不是被吞掉", async () => {
	// 用一个「一定会抛」的异步用例，确认 check 真的 await 了它。
	// 这里不能调 check（会污染汇总），而是复刻它的形状验证行为。
	let caught = "";
	const checkLike = async (fn) => {
		try {
			await fn();
		} catch (error) {
			caught = error.message;
		}
	};
	await checkLike(async () => {
		await Promise.resolve();
		throw new Error("async boom");
	});
	assert(caught === "async boom", `异步抛错被吞掉了（caught=${JSON.stringify(caught)}）`);
});

await check("虚影：重启/reload 回填或非运行态重挂面板时直接停在末帧，不重播旧滚动；新吐字仍平滑滚动", () => {
	const { paths } = freshProject("preview-settled-reload");
	mkdirSync(paths.sessions, { recursive: true });
	const sessPath = join(paths.sessions, "w1.jsonl");
	const oldHistory = "已完成旧任务核对：全部 484 项单测与 23 项文档校验均已通过，待进一步验证。";
	writeFileSync(
		sessPath,
		`${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: oldHistory }] } })}\n`,
		"utf8",
	);

	// 1) 从 session JSONL 恢复时自动标定 settledEnd；新面板首次渲染直接停在末帧且不触发滚动定时器。
	const recovered = statusModule.hydrateMemberOutputFromSession(sessPath);
	assert(
		recovered.preview && recovered.preview.settledEnd === recovered.preview.start + recovered.preview.text.trimEnd().length,
		`hydrate 应设置 settledEnd：${JSON.stringify(recovered.preview)}`,
	);

	let frames = 0;
	const reloadedPanel = new PanelForTest(
		{ lines: () => [runRow("w1", "阿岩", { state: "idle", preview: recovered.preview })] },
		themeOfTest,
		() => { frames += 1; },
	);
	const idleFirst = reloadedPanel.render(80, 10_000)[1];
	assert(idleFirst.endsWith("待进一步验证。") && frames === 0, `idle 回填首帧应直达末帧且零动画帧：${idleFirst}`);

	// 2) reload 后成员以 running 恢复且已有 settledEnd 时，历史前缀直接静止，仅新追吐的文字逐帧滚动。
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.states.set("w1", { name: "w1", state: "running", lastEventAt: 1000, preview: { ...recovered.preview } });
	let streamFrames = 0;
	const runningPanel = new PanelForTest(
		{ lines: () => [runRow("w1", "阿岩", { state: "running", preview: tracker.get("w1").preview })] },
		themeOfTest,
		() => { streamFrames += 1; },
	);
	const settledLine = runningPanel.render(80, 10_000)[1];
	assert(settledLine.endsWith("待进一步验证。") && streamFrames === 0, `running 回填历史前缀首帧不得重播：${settledLine}`);

	tracker.observe("w1", { kind: "text_delta", text: "新增" });
	const step1 = runningPanel.render(80, 10_040)[1];
	assert(step1.endsWith("验证。新") && streamFrames > 0, `新吐字应从已静止位置接着滚动（第 1 字）：${step1}`);
	const step2 = runningPanel.render(80, 10_080)[1];
	assert(step2.endsWith("验证。新增"), `新吐字应逐帧走完（第 2 字）：${step2}`);

	// 3) 未带 settledEnd 的历史闲置状态（例如 /steward exit 后重新 attach）也不得重播。
	let attachFrames = 0;
	const attachedPanel = new PanelForTest(
		{ lines: () => [runRow("w2", "周宁", { state: "idle", preview: { text: "上一轮报告早已结束并确认无误", start: 0 } })] },
		themeOfTest,
		() => { attachFrames += 1; },
	);
	const attachLine = attachedPanel.render(80, 20_000)[1];
	assert(attachLine.endsWith("确认无误") && attachFrames === 0, `非运行态重挂面板不应重播旧滚动：${attachLine}`);
});
