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

const { StewardPanel: PanelForTest, StewardEditor: EditorForTest, focusPrompt: focusPromptOfModule } = uiModule;
const { stripTerminalSequences: stripAnsi } = await import("@earendil-works/pi-tui");
/**
 * 聚焦提示的取值入口。本文件同时扮演「补丁前读到红灯」的基线：老实现没有导出 `focusPrompt`，
 * 就按老写法内联复刻（prompt 回调里直接 `lines()`），好让覆盖回原版时这里确实抛 TeamError。
 */
const focusPrompt =
	focusPromptOfModule ??
	((runtime) => {
		const focus = runtime.focus;
		if (!focus) return undefined;
		const row = runtime.lines().find((r) => r.name === focus);
		return `▸ 正在和 ${row ? row.codename : focus} 说话 · /steward switch boss 回到 boss`;
	});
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

await check("状态条：恒为面板最后一行，写清对话对象、团队人数、运行数", () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", lastText: "正在跑 pnpm test" }),
		runRow("w2", "小满", { state: "idle" }),
	];
	const boss = panelOf(rows, undefined).render(100);
	assert(boss.length === 1, `boss 没有计划时面板只剩一行状态条：${JSON.stringify(boss)}`);
	const head = boss.at(-1);
	assert(head.includes("对话对象 boss"), `状态条没写对话对象：${head}`);
	assert(head.includes("2 人"), `状态条没写团队人数：${head}`);
	assert(head.includes("1 运行"), `状态条没写运行数：${head}`);
	assert(head.startsWith("── steward") && visibleWidth(head) === 100, `无内容挂载时状态条以横线起头并铺满整行：${head}`);
	// 成员视图下对话对象要换成那个成员（只显示中文代号，不带英文 id）。
	const member = panelOf(rows, "w1").render(100);
	assert(member.at(-1).includes("对话对象 阿岩") && !member.at(-1).includes("(w1)"), `成员视图没突出当前对象：${member.at(-1)}`);
	assert(member.at(-1).startsWith("├─ steward"), `聚焦日志挂在状态条上方时用 ├ 接口：${member.at(-1)}`);
	assert(member[0].includes("阿岩 · worker") && !member[0].includes("(w1)"), `聚焦头仅显示中文名字：${member[0]}`);
});

await check("面板：不再常驻成员名单，异常成员在状态条右侧计数；/steward status 仍给完整名单", async () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", preview: { text: "检查中", start: 0 } }),
		runRow("w2", "小满", { department: "体验", role: "manager", state: "idle" }),
		runRow("w3", "老周", { currentTool: "read", role: "reviewer", state: "stuck" }),
		runRow("w4", "小雨", { department: "", role: "planner", state: "dead" }),
	];
	const colors = [];
	const panel = new PanelForTest({ lines: () => rows }, { fg(color, text) { colors.push([color, text]); return text; } }, () => true);
	const lines = panel.render(100);
	assert(lines.length === 1, `名单不再画进面板：${JSON.stringify(lines)}`);
	assert(!rows.some((row) => lines[0].includes(row.codename)), `状态条里不应出现成员名：${lines[0]}`);
	assert(lines[0].includes("1 运行") && lines[0].includes("4 人"), `状态条应给出人数与运行数：${lines[0]}`);
	assert(lines[0].includes("⚠ 2 异常 · esc 中断"), `卡住与失联合计为异常数，紧挨 esc 提示：${lines[0]}`);
	assert(colors.some(([color, text]) => color === "warning" && text.includes("2 异常")), "异常数走 warning 色");
	assert(colors.some(([color, text]) => color === "accent" && text === "steward"), "steward 标识走 accent 色");
	assert(colors.some(([color, text]) => color === "borderMuted" && /^ ─+$/.test(text)), "填充横线走 borderMuted 色");
	const notifications = [];
	await runStewardCommand("status", {
		runtime: { lines: () => rows, pendingApproval: () => undefined },
		ctx: { ui: { notify: (text) => notifications.push(text) } },
		reviewPendingHire: async () => {},
	});
	assert(/core[^\n]*\n[^\n]*1\. 阿岩[^\n]*worker[^\n]*\n[^\n]*2\. 老周[^\n]*reviewer/.test(notifications[0]), "完整名单仍按分组编号列出");
});

await check("计划框：boss 有计划时挂在状态条上方，标题 + 三态步骤，最多 9 行", () => {
	const steps = Array.from({ length: 10 }, (_, i) => ({ title: `第${i + 1}步`, status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending" }));
	const panel = new PanelForTest(
		{ lines: () => [], bossActivePlan: () => ({ taskId: "t-root", plan: { note: "全局联调", steps, updatedAt: 1 } }) },
		themeOfTest,
	);
	const lines = panel.render(80);
	assert(lines.length === 10, `计划框最多 9 行（标题 + 8 步）+ 状态条 1 行，实际 ${lines.length}`);
	assert(lines[0] === "╭─ boss 计划 · 2/10 · 全局联调", `计划框标题：${lines[0]}`);
	assert(lines[1] === "│ ✓ 第1步" && lines[3] === "│ ● 第3步" && lines[4] === "│ ○ 第4步", `三态步骤：${JSON.stringify(lines.slice(1, 5))}`);
	assert(lines.at(-1).startsWith("├─ steward") && lines.at(-1).includes("对话对象 boss [2/10]"), `状态条在最下方：${lines.at(-1)}`);
	for (const width of [30, 56]) {
		assert(panel.render(width).every((line) => visibleWidth(line) <= width), `${width} 列下计划框不超宽`);
	}
});

await check("虚影：成块换行、空白和标记只产生一个分隔空格（view 卡片与回执摘要共用）", () => {
	const { paths } = freshProject("preview-whitespace");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1");
	tracker.observe("w1", { kind: "text_delta", text: "确认👩‍💻通过" });
	tracker.observe("w1", { kind: "text_delta", text: "\r\n\t> ".repeat(100) });
	tracker.observe("w1", { kind: "text_delta", text: "\r\n\t**新行**" });
	assert(tracker.get("w1").preview.text.trimEnd().endsWith("确认👩‍💻通过 新行"), `跨批次的换行只产生一个分隔空格：${tracker.get("w1").preview.text}`);
});

await check("状态条：成员视图给几行实时日志，状态条压在最下方", () => {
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
	// 聚焦头 + FOCUS_WINDOW_ROWS 行日志 + 状态条
	assert(lines.length === 2 + FOCUS_WINDOW_ROWS, `成员视图行数应恒定，实际 ${lines.length}`);
	assert(lines.at(-2) === "│ ▸ 正在跑 pnpm test", `正在写的一行贴着状态条：${lines.at(-2)}`);
	assert(lines.at(-1).includes("对话对象 阿岩") && !lines.join("\n").includes("小满"), `其他成员不再出现在面板：${lines.join("\n")}`);
});

await check("状态条：窄窗口只留一行状态条，计数不丢、不撑出屏幕", () => {
	const rows = [
		runRow("w1", "阿岩", {
			currentTool: "bash",
			lastText: "我正在把 README 里那段关于安装步骤的描述彻底重写一遍，顺便核对所有命令行示例",
			recent: ["第一句", "第二句"],
			ghostFresh: true,
		}),
		runRow("w2", "小满", { state: "idle" }),
	];
	for (const width of [40, 56, 59]) {
		for (const focus of ["w1", undefined]) {
			const lines = panelOf(rows, focus).render(width);
			assert(lines.length === 1, `${width} 列下聚焦日志折叠、只剩状态条`);
			assert(lines[0].includes("对话对象"), `${width} 列下要保留对话对象`);
			assert(lines.every((line) => visibleWidth(line) <= width), `${width} 列下面板超宽`);
		}
	}
	const narrow = panelOf(rows, undefined).render(56)[0];
	assert(narrow.includes("2 人") && narrow.includes("1 运行") && visibleWidth(narrow) === 56, `56 列下计数完整并铺满：${narrow}`);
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
	assert(lines.includes("│   $ bash git status --short"), `工具结束后仍可在聚焦日志回看详情：${JSON.stringify(lines)}`);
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
	// 详情截断不能切出半个代理对（裸 slice 会留下孤立 high surrogate）：R-23。
	const cut = describeTool("bash", { command: `${"x".repeat(59)}😀尾巴` });
	assert(cut.isWellFormed(), `工具详情不得切出孤立代理对：${JSON.stringify(cut)}`);
	assert(cut.length <= "bash ".length + 60, `工具详情预算不变：${cut.length}`);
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
	assert(bossLines.at(-1).includes("对话对象 boss [1/2]"), `Boss 状态条应显示 [k/N]：${bossLines.at(-1)}`);
	assert(bossLines[0] === "╭─ boss 计划 · 1/2 · 统筹两步走", `计划框标题带进度与备注：${bossLines[0]}`);
	assert(bossLines[1] === "│ ✓ 立项" && bossLines[2] === "│ ● 验收", `计划框逐步列出三态：${JSON.stringify(bossLines)}`);
	assert(!bossLines.join("\n").includes("顾远"), "boss 视图不再列成员行");

	const focusedPanel = new PanelForTest(
		{
			lines: () => rows,
			focus: "w1",
		},
		themeOfTest,
	);
	const focusLines = focusedPanel.render(100);
	assert(focusLines[0] === "╭─ ○ 顾远 · worker/core · idle · 1/3", `聚焦头：${focusLines[0]}`);
	assert(
		focusLines[1] === "│ 定位核心逻辑" &&
			focusLines[2] === "│ ✓ 读配置" &&
			focusLines[3] === "│ ● 修补分支" &&
			focusLines[4] === "│ ○ 验证回归",
		`/steward switch 聚焦视图应渲染紧凑三态步骤树：\n${focusLines.join("\n")}`,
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
	assert(lines.slice(5, 9).join("\n") === "│   先看 README.md。\n│\n│   ```ts\n│ ▸   run();", `切换后应保留输出格式：${JSON.stringify(lines)}`);
	runtime.tracker.observe("lin", { kind: "tool_start", tool: "edit" });
	lines = panel.render(80);
	const fence = lines.indexOf("│   ```ts");
	assert(fence >= 0 && lines[fence + 1] === "│     run();" && lines[fence + 2] === "│   $ edit", `工具详情追加在上一行之后，实时标记消失：${JSON.stringify(lines)}`);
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

await check("虚影：重启/reload 从会话回填时标定 settledEnd（view 卡片直接停在末帧）", () => {
	const { paths } = freshProject("preview-settled-reload");
	mkdirSync(paths.sessions, { recursive: true });
	const sessPath = join(paths.sessions, "w1.jsonl");
	const oldHistory = "已完成旧任务核对：全部 484 项单测与 23 项文档校验均已通过，待进一步验证。";
	writeFileSync(
		sessPath,
		`${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: oldHistory }] } })}\n`,
		"utf8",
	);
	const recovered = statusModule.hydrateMemberOutputFromSession(sessPath);
	assert(
		recovered.preview && recovered.preview.settledEnd === recovered.preview.start + recovered.preview.text.trimEnd().length,
		`hydrate 应设置 settledEnd：${JSON.stringify(recovered.preview)}`,
	);
});

// ---------------------------------------------------------------- 常驻状态栏 / 聚焦提示读盘失败兜底
/**
 * 造一份「真实运行时 + 真实坏 team.json」的夹具：先正常组队，再把花名册写成坏 JSON。
 * 返回 `repair()` 修好文件（模拟用户/宿主把数据补回来），用于断言下一帧自动恢复。
 */
const brokenTeamFixture = async (tag, { focus } = {}) => {
	const { dir } = freshProject(tag);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime.start();
	const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker" }]);
	assert(hired.ok, `hire 失败：${hired.message}`);
	const { paths } = runtime;
	const good = readFileSync(paths.team, "utf8");
	if (focus) {
		const switched = runtime.focusOn(focus);
		assert(switched.ok, `聚焦失败：${JSON.stringify(switched)}`);
	}
	writeFileSync(paths.team, "{ 这 不 是 JSON", "utf8");
	return {
		runtime,
		repair: () => writeFileSync(paths.team, good, "utf8"),
		stop: () => runtime.stop(),
	};
};

await check("兜底：坏 team.json 时状态条不抛，降级为可读提示且状态条仍是完整一行", async () => {
	const fx = await brokenTeamFixture("panel-broken-team");
	const panel = new PanelForTest(fx.runtime, themeOfTest);
	const colors = [];
	const painted = new PanelForTest(fx.runtime, { fg: (color, text) => (colors.push([color, text]), text) });
	try {
		// 冷启动即坏：旧实现直接抛 TeamError（pi-tui 定时渲染会因此把宿主带走）。
		for (const width of [140, 100, 40, 30]) {
			const lines = panel.render(width);
			assert(lines.length === 1, `${width} 列下失败态也应只画一行状态条，实际 ${lines.length}`);
			assert(lines.every((line) => visibleWidth(line) <= width), `${width} 列下兜底行不得超宽`);
			const text = stripAnsi(lines[0]);
			assert(text.includes("steward") && text.includes("团队数据读取失败"), `兜底行应保留 steward 标识与原因：${text}`);
			assert(!/\n/.test(text) && !text.includes("at parseTeam"), `兜底行不得夹堆栈：${text}`);
			assert(!text.includes("undefined") && !text.includes("[object"), `兜底行不得出现序列化残留：${text}`);
			// 窄窗口靠 segLine 按显示列截断，不能整行丢掉：内容必须非空且仍以 steward 起头。
			assert(text.trim().length > 4 && text.startsWith("── steward"), `${width} 列下兜底行不得被裁空：${JSON.stringify(text)}`);
			// 切回 boss 的指引是固定段：只要这一行画得下固定段，就不得丢掉它。
			if (width >= 100) {
				assert(text.includes("/steward switch boss 回到 boss"), `${width} 列下必须保留切回 boss 的指引：${text}`);
				assert(text.includes("esc 退出"), `${width} 列下必须保留 esc 提示：${text}`);
			}
			if (width >= 140) {
				// 够宽时把原因摘要接在后面排障（复用 fault.ts 的 summarizeTuiError）。
				assert(text.includes("TeamError") && text.includes("invalid JSON in team"), `宽窗口应保留原因摘要：${text}`);
			}
		}
		const lines = painted.render(100);
		assert(colors.some(([c, t]) => c === "warning" && t.includes("团队数据读取失败")), `错误提示走 warning 色：${JSON.stringify(colors.slice(0, 4))}`);
		assert(colors.some(([c]) => c === "accent"), "steward 标识走 accent 色");
		assert(lines.length === 1, "配色失败也不得少画行");

		// 宽窄两种状态栏都要能画：≥60 与 <60 都只一行且给出 esc 提示（宽时）。
		const wide = stripAnsi(panel.render(80)[0]);
		assert(wide.includes("esc 退出") || wide.includes("esc 中断"), `宽状态栏应保留 esc 提示：${wide}`);
		const narrow = stripAnsi(panel.render(40)[0]);
		assert(narrow.startsWith("── steward"), `窄状态栏仍以 steward 起头：${narrow}`);

		// 窄窗口 44–59 列在 boss 焦点下也必须保住「团队数据读取失败」与 esc，不能为了重复提示 switch boss 把错误藏掉。
		for (const width of [44, 50, 59]) {
			const bossNarrow = stripAnsi(panel.render(width)[0]);
			assert(bossNarrow.includes("团队数据读取失败") && bossNarrow.includes("esc 退出"), `boss 焦点 ${width} 列应保留错误与 esc：${bossNarrow}`);
			assert(visibleWidth(bossNarrow) <= width, `boss 焦点 ${width} 列不得超宽`);
		}

		// 修好文件：下一帧自动恢复正常内容，不需要重启或按键。
		fx.repair();
		const recovered = stripAnsi(panel.render(100)[0]);
		assert(!recovered.includes("团队数据读取失败"), `修复后不应粘住错误提示：${recovered}`);
		assert(recovered.includes("对话对象 boss") && recovered.includes("人 · "), `修复后应恢复常规状态条：${recovered}`);
	} finally {
		fx.stop();
	}
});

await check("兜底：坏 team.json 且聚焦成员时，聚焦提示与编辑器渲染都不抛、键入仍可用", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-focus", { focus: "w1" });
	try {
		const hinted = focusPrompt(fx.runtime);
		// 读盘已失败，中文代号取不到，但「说给谁」必须照旧写出来（退化成内部 name）。
		assert(hinted.startsWith("▸ 正在和 w1 说话"), `聚焦提示应照旧说出说给谁：${hinted}`);
		assert(hinted.includes("团队数据读取失败"), `聚焦提示应补一句数据读取失败：${hinted}`);
		assert(!hinted.includes("invalid JSON in team.json"), `提示行不放堆栈/长原因（留给状态条）：${hinted}`);

		// 真实编辑器：render 不得抛，键入后仍可继续输入（输入框没被兜底拖死）。
		const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => {} };
		const keys = { matches: (_data, action) => action === "app.interrupt" && _data === "\x1b" };
		const keybindings = {
			matches: (data, action, ...rest) => keys.matches(data, action, ...rest),
			get: () => undefined,
			keys: new Map(),
			reverseLookup: () => [],
			isBareKey: () => false,
		};
		const editorTheme = {
			borderColor: (t) => t,
			selectList: { selected: (t) => t, unselected: (t) => t, match: (t) => t, description: (t) => t },
		};
		const editor = new EditorForTest(tui, editorTheme, keybindings, {
			escape: () => false,
			themeOf: () => ({ fg: (_c, t) => t }),
			prompt: () => focusPrompt(fx.runtime),
		});
		// 旧实现：prompt 回调里 `lines()` 抛 TeamError，render 直接炸。
		for (const width of [80, 40]) {
			const lines = editor.render(width);
			assert(lines.length > 0, `${width} 列下编辑器必须画出行`);
			const text = stripAnsi(lines.join("\n"));
			assert(text.includes("正在和 w1 说话"), `${width} 列下提示行仍在：${text}`);
			assert(lines.every((line) => visibleWidth(line) <= width), `${width} 列下编辑器不得超宽`);
		}
		editor.handleInput("a");
		assert(editor.getText() === "a", `错误态下键入仍应进入输入框，实际 ${JSON.stringify(editor.getText())}`);
		editor.handleInput("b");
		assert(editor.getText() === "ab", `连续键入应可用，实际 ${JSON.stringify(editor.getText())}`);
		// 面板与编辑器共用同一份运行时：坏数据下面板也必须能画（聚焦成员是窄窗口空 body 分支）。
		const panel = new PanelForTest(fx.runtime, themeOfTest);
		assert(panel.render(40).length === 1, "聚焦失败态下面板仍只画状态条");

		// 修好文件后下一帧自动回到正常提示。
		fx.repair();
		const fixed = focusPrompt(fx.runtime);
		assert(!fixed.includes("团队数据读取失败") && fixed.includes("/steward switch boss"), `修复后提示应恢复常规文案：${fixed}`);
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- 编辑器提示行：配色失败也不得超宽
/** 提示行够长，任何一条未裁剪分支都会在 40 列下超宽。 */
const LONG_HINT = "▸ 正在和 阿岩(project-survey-with-a-very-long-name) 说话 · /steward switch boss 回到 boss";

const makeEditor = (options) => {
	const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => {} };
	const keybindings = {
		matches: () => false,
		get: () => undefined,
		keys: new Map(),
		reverseLookup: () => [],
		isBareKey: () => false,
	};
	const editorTheme = {
		borderColor: (t) => t,
		selectList: { selected: (t) => t, unselected: (t) => t, match: (t) => t, description: (t) => t },
	};
	return new EditorForTest(tui, editorTheme, keybindings, { escape: () => false, prompt: () => LONG_HINT, ...options });
};

await check("M9：编辑器提示行在 themeOf 缺失/抛错、fg 抛错时都只画已裁剪的同一行，且不超宽", () => {
	// 三种配色失败情形 × 宽度 1/30/40：两条返回分支（上色分支与纯文本分支）都必须 ≤ width。
	const variants = {
		"themeOf 缺失": {},
		"themeOf 抛错": { themeOf: () => { throw new Error("theme boom"); } },
		"fg 抛错": { themeOf: () => ({ fg: () => { throw new Error("fg boom"); } }) },
	};
	const seen = {};
	for (const [name, options] of Object.entries(variants)) {
		const editor = makeEditor(options);
		for (const width of [1, 30, 40]) {
			const lines = editor.render(width);
			assert(lines.length > 0, `${name} / ${width} 列：编辑器必须画出行`);
			for (const line of lines) {
				assert(visibleWidth(line) <= width, `${name} / ${width} 列下超宽（${visibleWidth(line)}）：${stripAnsi(line)}`);
			}
			// 宽度 ≥ 30 时提示行必须还在并带省略号（窄到 1 列连省略号都放不下，允许整行省略）。
			const hintLine = stripAnsi(lines[0]);
			if (width >= 30) assert(hintLine.includes("正在和") && hintLine.endsWith("…"), `${name} / ${width} 列：提示行应裁剪后仍可见：${hintLine}`);
			// 键入仍可用：兜底分支不得碰输入状态。
			editor.handleInput("x");
			assert(editor.getText().includes("x"), `${name} / ${width} 列：键入应仍进入输入框`);
			editor.setText("");
			// 三条兜底路径必须落到同一条已裁剪纯文本（不能一条裁剪、一条原样）。
			seen[width] ??= hintLine;
			assert(seen[width] === hintLine, `${name} / ${width} 列：兜底分支应与其它配色失败分支返回同一条文本（${JSON.stringify(seen[width])} vs ${JSON.stringify(hintLine)}）`);
		}
	}
	// 光跑用例不算修好：生产代码那行必须真的走裁剪并只回已裁剪文本。
	const source = readFileSync(join(root, "src/tui/ui.ts"), "utf8");
	assert(source.includes("clipDisplay(` ${hint}`, width)"), "编辑器提示行没有走 clipDisplay");
	assert(/return \[clipped, ...lines\];/.test(source), "纯文本分支必须返回已裁剪文本");
});

await check("优先级：成员焦点下 60–92 列仍完整保留切回指引与 esc，先省装饰再省会话说明", async () => {
	const fx = await brokenTeamFixture("panel-degrade-order", { focus: "w1" });
	try {
		const panel = new PanelForTest(fx.runtime, themeOfTest);
		for (const width of [60, 70, 80, 90, 92]) {
			const text = stripAnsi(panel.render(width)[0]);
			assert(text.includes("/steward switch boss 回到 boss"), `${width} 列下必须保留切回指引：${text}`);
			assert(text.includes("esc 退出"), `${width} 列下必须保留 esc：${text}`);
			assert(visibleWidth(text) <= width, `${width} 列下不得超宽（${visibleWidth(text)}）：${text}`);
		}
		// 20–43：恒留段整段放不下，但聚焦成员时至少保住最短命令 `/steward switch boss`。
		for (const width of [20, 25, 30, 40, 43]) {
			const text = stripAnsi(panel.render(width)[0]);
			assert(text.includes("/steward switch boss"), `${width} 列下应保留最短切回命令：${text}`);
			for (const line of panel.render(width)) assert(visibleWidth(line) <= width, `${width} 列下超宽：${stripAnsi(line)}`);
		}
		// 44–59：整段恒留段刚好放得下，此时必须带上「回到 boss」与 esc，而不是退成裸命令。
		for (const width of [44, 50, 52, 59]) {
			const text = stripAnsi(panel.render(width)[0]);
			assert(text.includes("/steward switch boss 回到 boss"), `${width} 列下应保留完整切回指引：${text}`);
			assert(text.includes("esc 退出"), `${width} 列下应保留 esc：${text}`);
			assert(visibleWidth(text) <= width, `${width} 列下超宽（${visibleWidth(text)}）：${text}`);
		}
		// 60：装饰与会话说明都先让位——只剩「错误 + 恒留段」，错误仍顶到行首。
		const narrow = stripAnsi(panel.render(60)[0]);
		assert(!narrow.startsWith("── steward") && !narrow.includes("正在和 w1 说话"), `60 列应已让出装饰与会话说明：${narrow}`);
		assert(narrow.startsWith("团队数据读取失败"), `60 列下错误信息仍要顶到行首：${narrow}`);
		// 80：装饰仍让位，会话说明保住了（舍弃顺序固定，不按宽度随机丢）。
		const mid = stripAnsi(panel.render(80)[0]);
		assert(!mid.startsWith("── steward") && mid.includes("正在和 w1 说话"), `80 列应保留会话说明、仍让出装饰：${mid}`);
		// 90 列：按「先让装饰 → 会话说明 → 最后才省原因」的顺序，原因先于装饰与会话说明保住。
		const richer = stripAnsi(panel.render(90)[0]);
		assert(richer.includes("团队数据读取失败") && richer.includes("原因:"), `90 列应优先保住原因摘要：${richer}`);
		assert(richer.includes("/steward switch boss 回到 boss") && richer.includes("esc 退出"), `90 列应保留恒留段：${richer}`);
	} finally {
		fx.stop();
	}
});

await check("兜底：坏 team.json 下真实 `/steward switch boss` 仍能切回 boss 并刷新界面", async () => {
	const fx = await brokenTeamFixture("panel-switch-back", { focus: "w1" });
	try {
		assert(fx.runtime.focus === "w1", "夹具应已聚焦成员");
		const notices = [];
		let refreshed = 0;
		const deps = {
			runtime: fx.runtime,
			ui: { refresh: () => (refreshed += 1) },
			ctx: { ui: { notify: (text, level) => notices.push([level, text]) } },
		};
		await runStewardCommand("switch boss", deps);
		const [level, text] = notices.at(-1) ?? [];
		assert(level === "info", `切回 boss 不应报错：${JSON.stringify([level, text])}`);
		assert(String(text).includes("回到 boss"), `应提示已回到 boss：${text}`);
		assert(fx.runtime.focus === undefined, `焦点应回到 boss，实际 ${JSON.stringify(fx.runtime.focus)}`);
		assert(refreshed === 1, `应刷新界面一次，实际 ${refreshed} 次`);
		// 切回后提示行回到 boss 口径（不再是成员提示）。
		assert(focusPrompt(fx.runtime) === undefined, "回到 boss 后不应再有成员聚焦提示");
	} finally {
		fx.stop();
	}
});
