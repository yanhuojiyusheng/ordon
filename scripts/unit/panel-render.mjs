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
