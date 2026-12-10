import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { buildViewSnapshot, computeLayout, createPalette, renderViewLines } from "../../src/tui/view/index.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { dev, fakeTheme, last, makeSnapshotSource, makeTeamFixture, type RenderState, type SnapshotSource, type Team } from "./_view-helpers.js";
import { ViewFeed } from "../../src/tui/view/index.js";

/** View language regression: default en, explicit zh, structured-label coloring, and a static guard against "prefix sniffing on glyphs". */
const ACCENT = "\x1b[38;2;90;170;255m";

function makeSource(): { source: SnapshotSource; feed: ViewFeed } {
	const team = makeTeamFixture(2, 2) as Team;
	const statuses = new Map<string, unknown>([["m1", { name: "m1", state: "waiting", lastEventAt: 11_000 }]]);
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		inFlightTasks: () => [
			{
				taskId: "t-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "部长1",
				department: "前端部",
				state: "active",
				title: "拆分缓存层",
				rootTaskId: "t-1",
				text: "完成前置重构",
				lastReportText: "前置重构已落地",
				createdAt: 1_000,
			},
		],
		waitingTargets: () => new Map([["boss", ["m1"]]]),
	});
	return { source, feed: new ViewFeed() };
}

function render(
	lang: "en" | "zh" | undefined,
	state: Partial<RenderState> = {},
	width = 130,
	height = 32,
): string[] {
	const { source, feed } = makeSource();
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000, ...(lang ? { lang } : {}) });
	const layout = computeLayout(snap, width, height, { page: 0, scrollY: 0, timelineMode: "compact" });
	const palette = createPalette(fakeTheme("dark"), false, lang);
	const full: Record<string, unknown> = {
		now: 12_000,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		...(lang ? { lang } : {}),
		...state,
	};
	return renderViewLines(snap, layout, palette, dev<RenderState>(full));
}

it("view/i18n：默认 en，显式 zh 逐字沿用旧中文", () => {
	const en = render(undefined);
	const enText = en.map((l) => stripTerminalSequences(l)).join("\n");
	expect(enText.includes("Esc close"), `默认（不传 language）底栏应为英文：\n${last(en)}`).toBeTruthy();
	expect(enText.includes("In-flight 1") && enText.includes("idle"), "默认 en 顶栏与成员状态应为英文").toBeTruthy();
	expect(enText.includes("Boss direct"), "默认 en 直属部门标应为英文").toBeTruthy();

	const zh = render("zh");
	const zhText = zh.map((l) => stripTerminalSequences(l)).join("\n");
	expect(zhText.includes("Esc 关闭") && zhText.includes("在途 1"), "显式 zh 底栏与顶栏应逐字沿用旧中文").toBeTruthy();
	expect(zhText.includes("空闲 0s") || zhText.includes("空闲"), "显式 zh 成员状态应为中文").toBeTruthy();
	expect(zhText.includes("直属 boss"), "显式 zh 直属部门标应逐字沿用旧中文").toBeTruthy();
	expect(zh.every((line, i) => visibleWidthOf(line) === visibleWidthOf(en[i] ?? "")), "en/zh 同尺寸下每一行显示宽度应一致").toBeTruthy();
});

it("view/i18n：帮助浮层随语言切换（en 为默认）", () => {
	const en = render(undefined, { showHelp: true }).join("\n");
	expect(en.includes("shortcuts") && en.includes("Close the view"), "默认 en 帮助浮层应为英文").toBeTruthy();
	const zh = render("zh", { showHelp: true }).join("\n");
	expect(zh.includes("/steward view 快捷键") && zh.includes("关闭视图"), "zh 帮助浮层应逐字沿用旧中文").toBeTruthy();
});

it("view/i18n：四个原中文前缀判别的着色在 en/zh 均生效（结构化 labelKey）", () => {
	const state: Partial<RenderState> = { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true };
	const zhLines = render("zh", state).filter((l) => l.includes("任务内容：") || l.includes("最近汇报："));
	const enLines = render(undefined, state).filter((l) => l.includes("Task: ") || l.includes("Last report: "));
	expect(zhLines.length, `zh 任务详情应画出「任务内容/最近汇报」标签行：\n${render("zh", state).join("\n")}`).toBeGreaterThanOrEqual(2);
	expect(enLines.length, "en 任务详情应画出 Task / Last report 标签行").toBeGreaterThanOrEqual(2);
	for (const line of enLines) expect(line.includes(ACCENT), `en 标签行应按 labelKey 上色：${JSON.stringify(line)}`).toBeTruthy();
	for (const line of zhLines) expect(line.includes(ACCENT), `zh 标签行应按 labelKey 上色：${JSON.stringify(line)}`).toBeTruthy();

	const zhMeta = render("zh", { ...state, tasksTab: "waiting", tasksDetailOpen: true }).join("\n");
	const enMeta = render(undefined, { ...state, tasksTab: "waiting", tasksDetailOpen: true }).join("\n");
	expect(zhMeta.includes("等待链：") && enMeta.includes("Wait chain: "), "等待树 meta 行的链标签随语言切换").toBeTruthy();
});

it("view/i18n：render.ts 不再以中文/英文前缀判别标签行", () => {
	const src = readFileSync("src/tui/view/render.ts", "utf8")
		.split("\n")
		.filter((line) => {
			const t = line.trim();
			return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/**") && !t.startsWith("/*");
		})
		.join("\n");
	for (const probe of ['startsWith("等待链：")', 'startsWith("任务内容：")', 'startsWith("最近汇报：")', 'startsWith("标题：")', 'startsWith("任务来源：")', 'startsWith("派活流向：")']) {
		expect(src.includes(probe), `不得再依赖字面前缀判别：${probe}`).toBeFalsy();
	}
});

function visibleWidthOf(line: string): number {
	return visibleWidth(stripTerminalSequences(line));
}
