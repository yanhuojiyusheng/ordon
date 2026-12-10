import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { buildViewSnapshot, computeLayout, createPalette, renderViewLines } from "../../src/tui/view/index.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { dev, fakeTheme, last, makeSnapshotSource, makeTeamFixture, type RenderState, type SnapshotSource, type Team } from "./_view-helpers.js";
import { ViewFeed } from "../../src/tui/view/index.js";

/** View language regression: default en, explicit zh, structured-label coloring, and a static guard against "prefix sniffing on glyphs". */
const ACCENT = "\x1b[38;2;90;170;255m";

function makeSource(extra: Record<string, unknown> = {}): { source: SnapshotSource; feed: ViewFeed } {
	const { __bossWait, ...rest } = extra;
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
		...rest,
	});
	const feed = new ViewFeed();
	if (__bossWait) feed.onBossWait(60_000, 10_000);
	return { source, feed };
}

function render(
	lang: "en" | "zh" | undefined,
	state: Partial<RenderState> = {},
	width = 130,
	height = 32,
	extra: Record<string, unknown> = {},
): string[] {
	const { source, feed } = makeSource(extra);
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
	expect(enText.includes("In-flight 1"), "默认 en 顶栏应逐字为 ` In-flight 1 `").toBeTruthy();
	expect(enText.includes("idle"), "默认 en 成员卡片状态应为 idle").toBeTruthy();
	expect(enText.includes("Boss direct"), "默认 en 直属部门标应为英文").toBeTruthy();

	const zh = render("zh");
	const zhText = zh.map((l) => stripTerminalSequences(l)).join("\n");
	expect(zhText.includes("Esc 关闭"), "显式 zh 底栏退出键应逐字为 `Esc 关闭`").toBeTruthy();
	expect(zhText.includes("在途 1"), "显式 zh 顶栏应逐字为 `在途 1`").toBeTruthy();
	expect(zhText.includes("空闲 0s"), "显式 zh 带耗时的成员状态应逐字为 `空闲 0s`").toBeTruthy();
	const zhIdle = render("zh", {}, 130, 32, { draftPhase: "idle" })
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(zhIdle.includes("(空闲)"), "显式 zh 无耗时路径的草案态应逐字为 `(空闲)`").toBeTruthy();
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

/** One finished history row so the history tab really renders a status word (`stopped`). */
const HISTORY_STOPPED: Record<string, unknown> = {
	version: 1,
	taskId: "t-h1",
	assigner: "boss",
	assignerLabel: "boss",
	target: "m1",
	targetLabel: "部长1",
	department: "前端部",
	title: "旧任务",
	rootTaskId: "t-h1",
	text: "旧任务正文",
	outcome: "stopped",
	createdAt: 1_000,
	finishedAt: 8_000,
	durationMs: 7_000,
	closedBy: "boss",
	closedByLabel: "boss",
	summary: "已完工",
};

const HISTORY_EXTRA: Record<string, unknown> = { taskHistory: () => [HISTORY_STOPPED] };

const TASKS_INFLIGHT: Partial<RenderState> = { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: false };
const TASKS_WAITING: Partial<RenderState> = { tasksOpen: true, tasksTab: "waiting", tasksCursor: 0, tasksDetailOpen: false };
const TASKS_PLANS: Partial<RenderState> = { tasksOpen: true, tasksTab: "plans", tasksCursor: 0, tasksDetailOpen: false };
const TASKS_HISTORY: Partial<RenderState> = { tasksOpen: true, tasksTab: "history", tasksCursor: 0, tasksDetailOpen: false };

function textOf(lang: "en" | "zh" | undefined, state: Partial<RenderState> = {}, extra: Record<string, unknown> = {}): string {
	return render(lang, state, 130, 32, extra)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
}

/** Human-visible tab bar: every label is asserted verbatim on its own, so a one-letter edit turns the suite red. */
it("view/i18n：en 页签栏标题逐字断言（4 页签 + 子提示 + 面板标题）", () => {
	expect(textOf(undefined, TASKS_INFLIGHT).includes(" [1] Tasks (1) "), "en 页签 1 应逐字为 ` [1] Tasks (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_WAITING).includes(" [2] Waiting (1) "), "en 页签 2 应逐字为 ` [2] Waiting (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_PLANS).includes(" [3] Plans (0) "), "en 页签 3 应逐字为 ` [3] Plans (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_HISTORY, HISTORY_EXTRA).includes(" [4] History (1) "), "en 页签 4 应逐字为 ` [4] History (n) `").toBeTruthy();
	expect(
		textOf(undefined, TASKS_INFLIGHT).includes("  Tab/←→/1-4 switch · ↑↓ move · Enter details"),
		"en 页签栏子提示应逐字为 `  Tab/←→/1-4 switch · ↑↓ move · Enter details`",
	).toBeTruthy();
	expect(
		textOf(undefined, TASKS_HISTORY, HISTORY_EXTRA).includes(" Tasks & wait tree · in-flight 1 · waiting 1 · plans 0 · history 1 "),
		"en 任务面板标题应逐字为 ` Tasks & wait tree · in-flight 1 · waiting 1 · plans 0 · history 1 `",
	).toBeTruthy();
});

/** Status words: one `expect` per single word (never `&&`/`||` chains), each fed by its own render input. */
it("view/i18n：en 状态词逐字断言（idle / running / stopped 各自独立）", () => {
	expect(textOf(undefined).includes("idle"), "en 成员卡片与 BOSS 面板状态词应逐字为 `idle`").toBeTruthy();
	expect(textOf(undefined, TASKS_INFLIGHT).includes("running"), "en 在途任务行状态词应逐字为 `running`").toBeTruthy();
	expect(textOf(undefined, TASKS_HISTORY, HISTORY_EXTRA).includes("stopped"), "en 历史任务行状态词应逐字为 `stopped`").toBeTruthy();
});

/** Page headers: each header is asserted verbatim on its own render input. */
it("view/i18n：en 页头逐字断言（Timeline / Status / Waiting node details）", () => {
	expect(textOf(undefined).includes("Timeline ["), "en 时间线页头应逐字为 `Timeline [`").toBeTruthy();
	expect(textOf(undefined, { detailId: "boss" }).includes("Status: "), "en BOSS 详情页应逐字为 `Status: `").toBeTruthy();
	expect(
		textOf(undefined, { ...TASKS_WAITING, tasksDetailOpen: true }).includes(" Waiting node details "),
		"en 等待节点详情页头应逐字为 ` Waiting node details `",
	).toBeTruthy();
});

/** Render the screen as plain lines (ANSI stripped), for per-line equality assertions. */
function linesOf(lang: "en" | "zh" | undefined, state: Partial<RenderState> = {}, extra: Record<string, unknown> = {}): string[] {
	return render(lang, state, 130, 32, extra).map((l) => stripTerminalSequences(l));
}

/** Assert the exact line appears exactly once: pins one i18n key without masking by same-word keys elsewhere on screen. */
function expectLineOnce(lines: readonly string[], expected: string, hint: string): void {
	expect(lines.filter((l) => l === expected).length, hint).toBe(1);
}

const RUNNING_EXTRA: Record<string, unknown> = {
	statuses: () => new Map([["m1", { name: "m1", state: "running", lastEventAt: 11_000, currentTool: "bash" }]]),
};
const STOPPED_EXTRA: Record<string, unknown> = {
	statuses: () => new Map([["m1", { name: "m1", state: "stopped", lastEventAt: 11_000 }]]),
};
const DRAFT_IDLE_EXTRA: Record<string, unknown> = { draftPhase: "idle" };
const WAITING_RUNNING_NOTE = "│ │   └─ ● 部长1(前端部) [running · bash] 拆分缓存层 · 11s                                                                     │ │";
const WAITING_IDLE_NOTE = "│ │   └─ ○ 部长1(前端部) [idle (no pending receipt)] 拆分缓存层 · 11s                                                          │ │";
const HISTORY_STOPPED_SUBTASK = "│ │ Subtasks (1): 旧子任务(部长1/stopped)                                                                                      │ │";
const WAITING_IDLE_EXTRA: Record<string, unknown> = { __bossWait: true, statuses: () => new Map() };
const WAITING_RUNNING_EXTRA: Record<string, unknown> = {
	__bossWait: true,
	statuses: () => new Map([["m1", { name: "m1", state: "running", lastEventAt: 11_000, currentTool: "bash" }]]),
};
const HISTORY_TREE_EXTRA: Record<string, unknown> = {
	statuses: () => new Map(),
	taskHistory: () => [
		{ version: 1, taskId: "t-p", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "部长1", department: "前端部", title: "父任务", rootTaskId: "t-p", text: "正文", outcome: "done", createdAt: 1_000, finishedAt: 8_000, durationMs: 7_000, closedBy: "boss", closedByLabel: "boss", summary: "s" },
		{ version: 1, taskId: "t-c", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "部长1", department: "前端部", title: "旧子任务", parentTaskId: "t-p", rootTaskId: "t-p", text: "正文", outcome: "stopped", createdAt: 1_000, finishedAt: 8_000, durationMs: 7_000, closedBy: "boss", closedByLabel: "boss", summary: "s" },
	],
};
const INFLIGHT_TREE_EXTRA: Record<string, unknown> = {
	inFlightTasks: () => [
		{ taskId: "t-root", assigner: "user", assignerLabel: "user", target: "boss", targetLabel: "boss", department: "前端部", state: "active", title: "根任务", rootTaskId: "t-root", text: "正文", createdAt: 1_000 },
		{ taskId: "t-l1", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "部长1", department: "前端部", state: "active", title: "子任务", parentTaskId: "t-root", rootTaskId: "t-root", text: "正文", createdAt: 1_000 },
	],
};

// Exact full lines captured from the real renderer; each pins a single `src/tui/view/text.ts` key.
const IDLE_CARD = "│ │ ○ idle 0s                            │   │ ◌ waiting 00:01                      │   │ ○ idle 0s                            │ │";
const BOSS_IDLE_LINE = "│                                ╭─ 👑 BOSS ──────────────────────────────────────── ○ idle 0s ─╮                                │";
const RUNNING_CARD = "│ │ ○ idle 0s                            │   │ ● running 00:01                      │   │ ○ idle 0s                            │ │";
const STOPPED_CARD = "│ │ ○ idle 0s                            │   │ ■ stopped                            │   │ ○ idle 0s                            │ │";
const FIXED_CLOCK = `${String(new Date(12_000).getHours()).padStart(2, "0")}:${String(new Date(12_000).getMinutes()).padStart(2, "0")}`;
const DRAFT_IDLE_HEADER = `╭─ pi-steward · demo-proj ─ 重构登录模块 (idle)  In-flight 1 ─────────────────────────────────────────────── $0.45 · 12k ─ ${FIXED_CLOCK} ╮`;
const SUBTASK_IN_PROGRESS = "│ │ Subtasks (1): 子任务(部长1/running)                                                                                        │ │";

/** State words pinned per key (full-line equality), so one mutated key cannot be masked by another same-word key. */
it("view/i18n：en 状态词按 key 逐条钉死（state.idle/running/stopped · boss.idle · draft.idle · tree.inProgress/stopped/idleNoReply/running）", () => {
	expectLineOnce(linesOf(undefined), IDLE_CARD, "text.ts:269 state.idle —— 成员卡片行须逐字为 `○ idle 0s`");
	expectLineOnce(linesOf(undefined), BOSS_IDLE_LINE, "text.ts:81 boss.idle —— BOSS 面板行须逐字为 `○ idle 0s`");
	expectLineOnce(linesOf(undefined, {}, RUNNING_EXTRA), RUNNING_CARD, "text.ts:263 state.running —— 成员卡片行须逐字为 `● running 00:01`");
	expectLineOnce(linesOf(undefined, {}, STOPPED_EXTRA), STOPPED_CARD, "text.ts:268 state.stopped —— 成员卡片行须逐字为 `■ stopped`");
	expectLineOnce(linesOf(undefined, {}, DRAFT_IDLE_EXTRA), DRAFT_IDLE_HEADER, "text.ts:65 draft.idle —— 顶栏行须逐字为 `(idle)`");
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true }, INFLIGHT_TREE_EXTRA),
		SUBTASK_IN_PROGRESS,
		"text.ts:303 tree.inProgress —— 子任务摘要行须逐字为 `子任务(部长1/running)`",
	);
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "waiting", tasksCursor: 0, tasksDetailOpen: false }, WAITING_RUNNING_EXTRA),
		WAITING_RUNNING_NOTE,
		"text.ts:313 tree.running —— 等待树节点注记行须逐字为 `[running · bash]`",
	);
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "waiting", tasksCursor: 0, tasksDetailOpen: false }, WAITING_IDLE_EXTRA),
		WAITING_IDLE_NOTE,
		"text.ts:316 tree.idleNoReply —— 等待树节点注记行须逐字为 `[idle (no pending receipt)]`",
	);
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "history", tasksCursor: 0, tasksDetailOpen: true }, HISTORY_TREE_EXTRA),
		HISTORY_STOPPED_SUBTASK,
		"text.ts:305 tree.stopped —— 历史子任务摘要行须逐字为 `旧子任务(部长1/stopped)`",
	);
});

function visibleWidthOf(line: string): number {
	return visibleWidth(stripTerminalSequences(line));
}

it("view/detail prefers actual live session model over configured model and labels fallbacks in en and zh", () => {
	const team = makeTeamFixture(1, 1) as Team;
	const statuses = new Map<string, unknown>([
		[
			"m1",
			{
				name: "m1",
				state: "running",
				lastEventAt: 11_000,
				actualModel: "magpie/group/general",
				actualThinkingLevel: "medium",
				modelFallback: true,
			},
		],
	]);
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		resolveMemberModel: () => ({ model: "google-ai-ultra/gemini-4-hydrogen", thinkingLevel: "high" }),
	});
	const feed = new ViewFeed();

	for (const [lang, expectedTag] of [
		["en", "magpie/group/general (fallback)"],
		["zh", "magpie/group/general (已回退)"],
	] as const) {
		const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000, lang });
		const m1 = snap.departments.flatMap((d) => d.members).find((m) => m.name === "m1");
		expect(m1?.model).toBe("magpie/group/general");
		expect(m1?.thinkingLevel).toBe("medium");
		expect(m1?.modelFallback).toBe(true);

		const layout = computeLayout(snap, 130, 32, { page: 0, scrollY: 0, timelineMode: "compact" });
		const palette = createPalette(fakeTheme("dark"), false, lang);
		const out = renderViewLines(
			snap,
			layout,
			palette,
			dev<RenderState>({
				now: 12_000,
				selectedId: "m1",
				detailId: "m1",
				detailScroll: 0,
				showHelp: false,
				filter: "all",
				timelineMode: "compact",
				timelineCursor: 0,
				arrows: [],
				lang,
			}),
		)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(out).toContain(expectedTag);
		expect(out).not.toContain("google-ai-ultra/gemini-4-hydrogen");
	}
});
