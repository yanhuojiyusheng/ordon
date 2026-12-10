import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as uiModule from "../../src/tui/ui.ts";
import * as injectModule from "../../src/workflow/inject.ts";
import * as statusModule from "../../src/workflow/status.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.ts";
import { fixtureTeam } from "../helpers/team-factory.ts";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

// ---------------------------------------------------------------- M13: arguments never hit disk / never enter the injected block
it("M13：status json 里不留命令原文，只留工具名", () => {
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
	expect(!text.includes("sk-secret-123"), `落盘的 status 里不该出现密钥明文：${text}`).toBeTruthy();
	expect(!text.includes("curl"), `落盘的 status 里不该出现命令原文：${text}`).toBeTruthy();
	expect(stored.currentToolName, `应当只留工具名，实际 ${stored.currentToolName}`).toBe("bash");
	expect(stored.currentTool, "内存态才有的 currentTool 不该被写盘").toBe(undefined);
	// Still human-readable in memory (the panel shows it), just never written to disk.
	expect((tracker.get("w1")?.currentTool ?? "").includes("curl"), "内存里应当保留可读命令（面板显示用）").toBeTruthy();

	// Plan progress is redacted on disk: keep only the numeric planDone / planTotal counters, stripping the current step title and note.
	tracker.setPlan("w1", { done: 1, total: 3, current: "注入敏感口令 sk-plan-secret" });
	const storedPlan = JSON.parse(readFileSync(join(paths.status, "w1.json"), "utf8"));
	const planRaw = JSON.stringify(storedPlan);
	expect(storedPlan.planDone === 1 && storedPlan.planTotal === 3, `落盘应保留 planDone/planTotal 计数：${planRaw}`).toBeTruthy();
	expect(storedPlan.planCurrent === undefined && !planRaw.includes("sk-plan-secret"), `落盘绝不能保留步骤标题明文：${planRaw}`).toBeTruthy();
	expect(tracker.get("w1")?.planCurrent, "内存态仍保留 planCurrent 供空闲预览区展示").toBe("注入敏感口令 sk-plan-secret");
});

it("M13：注入块不泄漏工具参数与实时工具态", () => {
	const { buildStewardState } = injectModule;
	const team = fixtureTeam();
	// fixtureTeam has no w1, so add one first; otherwise this row would never be rendered and the assertion would be vacuous.
	team.members["w1"] = {
		name: "w1",
		codename: "阿岩",
		role: "worker",
		department: "",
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
	})!;
	expect(!built.state.includes("sk-secret-123"), `注入块泄漏了命令参数：${built.state}`).toBeTruthy();
	expect(!built.state.includes("export TOKEN"), "注入块不该带命令原文").toBeTruthy();
	expect(!built.state.includes("正在 bash"), `注入块不再包含瞬态工具名以保前缀缓存：${built.state}`).toBeTruthy();
	expect(built.state.includes("阿岩(worker)"), `注入块仍应展示稳定花名册：${built.state}`).toBeTruthy();
});

// ---------------------------------------------------------------- M9: no overflow on narrow terminals
it("M9：40 列下面板每一行都不超宽", () => {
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
	const theme = { fg: (_c: unknown, t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
	// Test both render paths: focused on someone (live window) and not focused (member rows + right-hand ghost).
	for (const focus of ["project-survey-with-a-very-long-name", undefined]) {
		const runtime = { lines: () => rows, focus } as unknown as ConstructorParameters<typeof StewardPanel>[0];
		// Pin the language explicitly, so a change to the default cannot turn the layout assertions falsely green.
		const panel = new StewardPanel(runtime, theme, () => false, () => "zh");
		for (const width of [40, 60, 120]) {
			for (const line of panel.render(width)) {
				expect(visibleWidth(line), `${width} 列（focus=${focus ?? "无"}）下超宽（${visibleWidth(line)}）：${line}`).toBeLessThanOrEqual(width);
			}
		}
	}
});

// ---------------------------------------------------------------- bilingual: layout constraints in both panel languages
it("6A：面板 zh 文案逐字不变，en 文案同样不超宽", () => {
	const { StewardPanel } = uiModule;
	const rows = [{ codename: "阿岩", name: "w1", role: "worker", department: "", state: "running" }];
	const theme = { fg: (_c: unknown, t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
	const runtime = { lines: () => rows, focus: undefined } as unknown as ConstructorParameters<typeof StewardPanel>[0];
	const zhPanel = new StewardPanel(runtime, theme, () => false, () => "zh");
	const enPanel = new StewardPanel(runtime, theme, () => false, () => "en");

	const zh = zhPanel.render(100).join("\n");
	expect(zh.includes("对话对象 boss") && zh.includes("1 人") && zh.includes("1 运行"), `zh 状态条应逐字保留旧文案：${zh}`).toBeTruthy();
	const en = enPanel.render(100).join("\n");
	expect(en.includes("talking to ") && en.includes("1 member") && en.includes("1 running"), `en 状态条应换成英文文案（成员单数）：${en}`).toBeTruthy();
	// English is longer than Chinese: a narrow window may only use the existing step-by-step yielding, never blow the row out.
	for (const width of [40, 60, 100]) {
		for (const line of enPanel.render(width)) {
			expect(visibleWidth(line), `${width} 列 en 状态条超宽（${visibleWidth(line)}）：${line}`).toBeLessThanOrEqual(width);
		}
	}
});

it("M9：编辑器提示行也按宽度裁（窄终端下不再撑出屏幕）", () => {
	const { displayWidth, clipDisplay } = statusModule;
	const hint = " ▸ 正在和 阿岩(project-survey-with-a-very-long-name) 说话 · /steward switch boss 回到 boss";
	for (const width of [40, 60]) {
		const clipped = clipDisplay(hint, width);
		expect(displayWidth(clipped), `${width} 列下提示行超宽：${displayWidth(clipped)}`).toBeLessThanOrEqual(width);
		expect(clipped.endsWith("…"), "裁了就要有省略号，别让人以为话说完了").toBeTruthy();
	}
	// Chinese is also two columns: 20 hanzi exactly fill 40 columns, so 21 have to be clipped.
	const cn = "字".repeat(21);
	expect(displayWidth(clipDisplay(cn, 40)), "中文按两列算").toBeLessThanOrEqual(40);
	// A working helper alone is not a fix: assert that the production code really calls it (the editor row render
	// would need a whole TUI context to run, so follow the repo's existing practice of asserting the call site in source).
	const source = readFileSync(join(root, "src/tui/ui.ts"), "utf8");
	expect(source.includes("clipDisplay(` ${hint}`, width)"), "编辑器提示行没有走 clipDisplay").toBeTruthy();
	// No hint row at all when width <= 1 (clipDisplay needs at least 2 columns, and forcing it would overflow).
	expect(/width >= 2 \? clipDisplay/.test(source), "编辑器提示行缺少极窄宽度的兜底").toBeTruthy();
	expect(!/truncateToWidth\(body, room/.test(source), "窗口正文仍在用 truncateToWidth（不走显示宽度算法）").toBeTruthy();
});
