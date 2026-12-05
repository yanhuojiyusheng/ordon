import {
	readFileSync,
} from "node:fs";
import {
	join,
} from "node:path";
import {
	DEFAULT_CONFIG,
	assert,
	check,
	fixtureTeam,
	freshProject,
	injectModule,
	root,
	statusModule,
	uiModule,
	visibleWidth,
} from "./lib/context.mjs";

// ---------------------------------------------------------------- M13：参数不落盘 / 不进注入块
await check("M13：status json 里不留命令原文，只留工具名", () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("m13");
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", {
		kind: "tool_start",
		tool: "bash",
		args: { command: "export API_TOKEN=sk-secret-123 && curl -H 'x: y' https://example.com" },
	});
	const stored = JSON.parse(readFileSync(join(paths.status, "w1.json"), "utf8"));
	const text = JSON.stringify(stored);
	assert(!text.includes("sk-secret-123"), `落盘的 status 里不该出现密钥明文：${text}`);
	assert(!text.includes("curl"), `落盘的 status 里不该出现命令原文：${text}`);
	assert(stored.currentToolName === "bash", `应当只留工具名，实际 ${stored.currentToolName}`);
	assert(stored.currentTool === undefined, "内存态才有的 currentTool 不该被写盘");
	// 内存里仍然是人话（面板要显示），只是不落盘。
	assert((tracker.get("w1")?.currentTool ?? "").includes("curl"), "内存里应当保留可读命令（面板显示用）");

	// Plan 进度落盘脱敏：仅保留 planDone / planTotal 纯数字计数，剥离当前步骤标题与 note。
	tracker.setPlan("w1", { done: 1, total: 3, current: "注入敏感口令 sk-plan-secret" });
	const storedPlan = JSON.parse(readFileSync(join(paths.status, "w1.json"), "utf8"));
	const planRaw = JSON.stringify(storedPlan);
	assert(storedPlan.planDone === 1 && storedPlan.planTotal === 3, `落盘应保留 planDone/planTotal 计数：${planRaw}`);
	assert(storedPlan.planCurrent === undefined && !planRaw.includes("sk-plan-secret"), `落盘绝不能保留步骤标题明文：${planRaw}`);
	assert(tracker.get("w1")?.planCurrent === "注入敏感口令 sk-plan-secret", "内存态仍保留 planCurrent 供空闲预览区展示");
});

await check("M13：注入块不泄漏工具参数与实时工具态", () => {
	const { buildStewardState } = injectModule;
	const team = fixtureTeam();
	// fixtureTeam 里没有 w1，先补一个，否则这一行根本不会被渲染（断言就成了空转）。
	team.members["w1"] = {
		name: "w1",
		codename: "阿岩",
		role: "worker",
		department: "docs",
		hiredAt: "",
		sessionFile: "",
		generation: 1,
	};
	const built = buildStewardState({
		task: "修 README",
		team,
		statuses: [
			{ name: "w1", state: "running", lastEventAt: Date.now(), currentTool: "bash: export TOKEN=sk-secret-123", currentToolName: "bash" },
		],
		bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "修 README", state: "active" }],
	});
	assert(!built.state.includes("sk-secret-123"), `注入块泄漏了命令参数：${built.state}`);
	assert(!built.state.includes("export TOKEN"), "注入块不该带命令原文");
	assert(!built.state.includes("正在 bash"), `注入块不再包含瞬态工具名以保前缀缓存：${built.state}`);
	assert(built.state.includes("阿岩(worker)"), `注入块仍应展示稳定花名册：${built.state}`);
});

// ---------------------------------------------------------------- M9：窄终端不超宽
await check("M9：40 列下面板每一行都不超宽", () => {
	const { StewardPanel } = uiModule;
	const rows = [
		{
			codename: "阿岩",
			name: "project-survey-with-a-very-long-name",
			role: "worker",
			department: "一个很长很长的部门名字用来把行撑爆",
			state: "running",
			currentTool: "bash: pnpm test --filter=something --reporter=verbose",
			lastText: "我正在把 README 里那段关于安装步骤的描述彻底重写一遍，顺便核对所有命令行示例",
			ghostFresh: true,
		},
		{ codename: "小满", name: "man", role: "worker", department: "docs", state: "idle" },
	];
	const theme = { fg: (_c, t) => t };
	// 两条渲染路径都要测：聚焦某人（实时窗口）和没聚焦（成员行 + 右侧虚影）。
	for (const focus of ["project-survey-with-a-very-long-name", undefined]) {
		const runtime = { lines: () => rows, focus };
		const panel = new StewardPanel(runtime, theme);
		for (const width of [40, 60, 120]) {
			for (const line of panel.render(width)) {
				assert(visibleWidth(line) <= width, `${width} 列（focus=${focus ?? "无"}）下超宽（${visibleWidth(line)}）：${line}`);
			}
		}
	}
});

await check("M9：编辑器提示行也按宽度裁（窄终端下不再撑出屏幕）", () => {
	const { displayWidth, clipDisplay } = statusModule;
	const hint = " ▸ 正在和 阿岩(project-survey-with-a-very-long-name) 说话 · /steward switch boss 回到 boss";
	for (const width of [40, 60]) {
		const clipped = clipDisplay(hint, width);
		assert(displayWidth(clipped) <= width, `${width} 列下提示行超宽：${displayWidth(clipped)}`);
		assert(clipped.endsWith("…"), "裁了就要有省略号，别让人以为话说完了");
	}
	// 中文也是两列：20 个汉字在 40 列里正好放满，21 个就得裁。
	const cn = "字".repeat(21);
	assert(displayWidth(clipDisplay(cn, 40)) <= 40, "中文按两列算");
	// 光有工具函数不算修好：要断言生产代码真的走了它（编辑器那行渲染要构造
	// 整个 TUI 上下文才能跑，这里按本仓库既有做法断言源码调用点）。
	const source = readFileSync(join(root, "src/tui/ui.ts"), "utf8");
	assert(source.includes("clipDisplay(` ${hint}`, width)"), "编辑器提示行没有走 clipDisplay");
	// 提示行在 width <= 1 时直接不画（clipDisplay 保底要 2 列，硬凑会超宽）。
	assert(/width >= 2 \? clipDisplay/.test(source), "编辑器提示行缺少极窄宽度的兜底");
	assert(!/truncateToWidth\(body, room/.test(source), "窗口正文仍在用 truncateToWidth（不走显示宽度算法）");
});
