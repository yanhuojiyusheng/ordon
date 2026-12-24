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
	// Keep the legacy zh fixture names in this i18n regression: the exact full-line assertions pin zh labels alongside data names.
	const zhDepts = ["前端部", "后端部"];
	team.departments.forEach((dept, i) => {
		const oldName = dept.name;
		dept.name = zhDepts[i] ?? oldName;
		for (const member of Object.values(team.members)) {
			if (member.department === oldName) member.department = dept.name;
		}
	});
	for (const [name, member] of Object.entries(team.members)) {
		if (name === "d1") member.codename = "小规";
		else if (name.startsWith("m")) member.codename = `部长${name.slice(1)}`;
		else if (name.startsWith("w")) {
			const [d, w] = name.slice(1).split("_");
			member.codename = `员工${d}-${w}`;
		}
	}
	const statuses = new Map<string, unknown>([["m1", { name: "m1", state: "waiting", lastEventAt: 11_000 }]]);
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses, currentTask: "重构登录模块" }),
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

it("view/i18n: defaults to en; explicit zh keeps the legacy Chinese verbatim", () => {
	const en = render(undefined);
	const enText = en.map((l) => stripTerminalSequences(l)).join("\n");
	expect(enText.includes("Esc close"), `default (no language) bottom bar should be English：\n${last(en)}`).toBeTruthy();
	expect(enText.includes("In-flight 1"), "default en header should read exactly ` In-flight 1 `").toBeTruthy();
	expect(enText.includes("idle"), "default en member card state should be idle").toBeTruthy();
	expect(enText.includes("Boss direct"), "default en direct-department label should be English").toBeTruthy();

	const zh = render("zh");
	const zhText = zh.map((l) => stripTerminalSequences(l)).join("\n");
	expect(zhText.includes("Esc 关闭"), "explicit zh bottom bar exit key should read exactly `Esc 关闭`").toBeTruthy();
	expect(zhText.includes("在途 1"), "explicit zh header should read exactly `在途 1`").toBeTruthy();
	expect(zhText.includes("空闲 0s"), "explicit zh member state with elapsed time should read exactly `空闲 0s`").toBeTruthy();
	const zhIdle = render("zh", {}, 130, 32, { draftPhase: "idle" })
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(zhIdle.includes("(空闲)"), "explicit zh draft state without elapsed time should read exactly `(空闲)`").toBeTruthy();
	expect(zhText.includes("直属 boss"), "explicit zh direct-department label keeps the legacy Chinese verbatim").toBeTruthy();
	expect(zh.every((line, i) => visibleWidthOf(line) === visibleWidthOf(en[i] ?? "")), "en/zh rows should have equal display width at the same size").toBeTruthy();
});

it("view/i18n: the help overlay follows the language (en by default)", () => {
	const en = render(undefined, { showHelp: true }).join("\n");
	expect(en.includes("shortcuts") && en.includes("Close the view"), "default en help overlay should be English").toBeTruthy();
	const zh = render("zh", { showHelp: true }).join("\n");
	expect(zh.includes("/steward view 快捷键") && zh.includes("关闭视图"), "zh help overlay keeps the legacy Chinese verbatim").toBeTruthy();
});

it("view/i18n: the four former Chinese-prefix colorings work in en/zh (structured labelKey)", () => {
	const state: Partial<RenderState> = { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true };
	const zhLines = render("zh", state).filter((l) => l.includes("任务内容：") || l.includes("最近汇报："));
	const enLines = render(undefined, state).filter((l) => l.includes("Task: ") || l.includes("Last report: "));
	expect(zhLines.length, `zh task detail should draw the 任务内容/最近汇报 label rows：\n${render("zh", state).join("\n")}`).toBeGreaterThanOrEqual(2);
	expect(enLines.length, "en task detail should draw the Task / Last report label rows").toBeGreaterThanOrEqual(2);
	for (const line of enLines) expect(line.includes(ACCENT), `en label row should be colored by labelKey：${JSON.stringify(line)}`).toBeTruthy();
	for (const line of zhLines) expect(line.includes(ACCENT), `zh label row should be colored by labelKey：${JSON.stringify(line)}`).toBeTruthy();

	const zhMeta = render("zh", { ...state, tasksTab: "waiting", tasksDetailOpen: true }).join("\n");
	const enMeta = render(undefined, { ...state, tasksTab: "waiting", tasksDetailOpen: true }).join("\n");
	expect(zhMeta.includes("等待链：") && enMeta.includes("Wait chain: "), "the wait-tree meta chain label follows the language").toBeTruthy();
});

it("view/i18n: render.ts no longer detects label rows by zh/en prefixes", () => {
	const src = readFileSync("src/tui/view/render.ts", "utf8")
		.split("\n")
		.filter((line) => {
			const t = line.trim();
			return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/**") && !t.startsWith("/*");
		})
		.join("\n");
	for (const probe of ['startsWith("等待链：")', 'startsWith("任务内容：")', 'startsWith("最近汇报：")', 'startsWith("标题：")', 'startsWith("任务来源：")', 'startsWith("派活流向：")']) {
		expect(src.includes(probe), `must not rely on a literal prefix: ${probe}`).toBeFalsy();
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
it("view/i18n: exact en tab-bar titles (5 tabs + sub-hint + panel title)", () => {
	expect(textOf(undefined, TASKS_INFLIGHT).includes(" [1] Tasks (1) "), "en tab 1 should read exactly ` [1] Tasks (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_WAITING).includes(" [2] Waiting (1) "), "en tab 2 should read exactly ` [2] Waiting (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_PLANS).includes(" [3] Plans (0) "), "en tab 3 should read exactly ` [3] Plans (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_HISTORY, HISTORY_EXTRA).includes(" [4] History (1) "), "en tab 4 should read exactly ` [4] History (n) `").toBeTruthy();
	expect(textOf(undefined, TASKS_INFLIGHT).includes(" [5] Workflows (0) "), "en tab 5 should read exactly ` [5] Workflows (n) `").toBeTruthy();
	expect(
		textOf(undefined, TASKS_INFLIGHT).includes("  Tab/←→/1-5 · ↑↓ move · Enter"),
		"en tab-bar sub-hint must be verbatim `  Tab/←→/1-5 · ↑↓ move · Enter`",
	).toBeTruthy();
	expect(
		textOf(undefined, TASKS_HISTORY, HISTORY_EXTRA).includes(" Tasks & wait tree · in-flight 1 · waiting 1 · plans 0 · history 1 "),
		"en task-panel title must be verbatim ` Tasks & wait tree · in-flight 1 · waiting 1 · plans 0 · history 1 `",
	).toBeTruthy();
});

/** Status words: one `expect` per single word (never `&&`/`||` chains), each fed by its own render input. */
it("view/i18n: exact en state words (idle / running / stopped independently)", () => {
	expect(textOf(undefined).includes("idle"), "en member card and BOSS panel state word should be exactly `idle`").toBeTruthy();
	expect(textOf(undefined, TASKS_INFLIGHT).includes("running"), "en in-flight task row state word should be exactly `running`").toBeTruthy();
	expect(textOf(undefined, TASKS_HISTORY, HISTORY_EXTRA).includes("stopped"), "en history task row state word should be exactly `stopped`").toBeTruthy();
});

/** Page headers: each header is asserted verbatim on its own render input. */
it("view/i18n: exact en headers (Timeline / Status / Waiting node details)", () => {
	expect(textOf(undefined).includes("Timeline ["), "en timeline header should be exactly `Timeline [`").toBeTruthy();
	expect(textOf(undefined, { detailId: "boss" }).includes("Status: "), "en BOSS detail page should be exactly `Status: `").toBeTruthy();
	expect(
		textOf(undefined, { ...TASKS_WAITING, tasksDetailOpen: true }).includes(" Waiting node details "),
		"en waiting-node detail header must be verbatim ` Waiting node details `",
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
it("view/i18n: pin en state words key by key (state.idle/running/stopped · boss.idle · draft.idle · tree.inProgress/stopped/idleNoReply/running)", () => {
	expectLineOnce(linesOf(undefined), IDLE_CARD, "text.ts:269 state.idle — member card row must be exactly `○ idle 0s`");
	expectLineOnce(linesOf(undefined), BOSS_IDLE_LINE, "text.ts:81 boss.idle — BOSS panel row must be exactly `○ idle 0s`");
	expectLineOnce(linesOf(undefined, {}, RUNNING_EXTRA), RUNNING_CARD, "text.ts:263 state.running — member card row must be exactly `● running 00:01`");
	expectLineOnce(linesOf(undefined, {}, STOPPED_EXTRA), STOPPED_CARD, "text.ts:268 state.stopped — member card row must be exactly `■ stopped`");
	expectLineOnce(linesOf(undefined, {}, DRAFT_IDLE_EXTRA), DRAFT_IDLE_HEADER, "text.ts:65 draft.idle — header row must be exactly `(idle)`");
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true }, INFLIGHT_TREE_EXTRA),
		SUBTASK_IN_PROGRESS,
		"text.ts:303 tree.inProgress — subtask summary row must be exactly `子任务(部长1/running)`",
	);
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "waiting", tasksCursor: 0, tasksDetailOpen: false }, WAITING_RUNNING_EXTRA),
		WAITING_RUNNING_NOTE,
		"text.ts:313 tree.running — waiting-tree note row must be verbatim `[running · bash]`",
	);
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "waiting", tasksCursor: 0, tasksDetailOpen: false }, WAITING_IDLE_EXTRA),
		WAITING_IDLE_NOTE,
		"text.ts:316 tree.idleNoReply — waiting-tree note row must be verbatim `[idle (no pending receipt)]`",
	);
	expectLineOnce(
		linesOf(undefined, { tasksOpen: true, tasksTab: "history", tasksCursor: 0, tasksDetailOpen: true }, HISTORY_TREE_EXTRA),
		HISTORY_STOPPED_SUBTASK,
		"text.ts:305 tree.stopped — history subtask summary row must be verbatim `旧子任务(部长1/stopped)`",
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
		...makeSnapshotSource(team, { statuses, currentTask: "重构登录模块" }),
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

it("workflows task detail: Esc/q hint and corner title follow the real return target (zh + en)", () => {
	const wfRecord = {
		version: 3,
		id: "wf-3a9c",
		name: "cache-refactor",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		worktreeId: "wf-3a9c",
		entryNodes: ["impl"],
		outputNodes: ["impl"],
		status: "running",
		nodes: {
			impl: {
				id: "impl",
				kind: "agent",
				state: "running",
				pipe: "summary",
				target: "m1",
				goal: "Rewrite LRU cache",
				activations: 1,
				taskId: "t-impl",
				updatedAt: 1_700_000_000_000,
			},
		},
		nodeOrder: ["impl"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
	};
	const extra = {
		workflows: () => ({ live: [wfRecord], history: [] }),
		pendingTasks: () => new Map([["t-impl", { target: "m1", text: "Rewrite LRU cache", assigner: "boss" }]]),
	};
	const baseState: Partial<RenderState> = {
		tasksOpen: true,
		tasksTab: "workflows",
		tasksDetailOpen: true,
		wfDetailMode: "task",
		wf: { cursor: 0, focus: "graph", nodeId: "impl" },
	};
	const cases = [
		{ lang: "en" as const, entered: true, back: "Esc/q back", backOutput: "Esc/q back to output" },
		{ lang: "zh" as const, entered: true, back: "Esc/q 返回", backOutput: "Esc/q 返回输出" },
		{ lang: "en" as const, entered: false, back: "Esc/q back", backOutput: "Esc/q back to output" },
		{ lang: "zh" as const, entered: false, back: "Esc/q 返回", backOutput: "Esc/q 返回输出" },
	];
	for (const { lang, entered, back, backOutput } of cases) {
		const out = render(lang, { ...baseState, wfDetailEnteredViaTask: entered }, 130, 32, extra)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		if (entered) {
			// graph-opened task: Esc lands on the graph, so neither the bottom-bar hint nor the corner title may say "output".
			expect(out).toContain(back);
			expect(out).not.toContain(backOutput);
			expect(out).not.toContain("back to output");
			expect(out).not.toContain("返回输出");
		} else {
			// output-opened task: Esc goes back to output, so the hint keeps naming it.
			expect(out).toContain(backOutput);
			expect(out).not.toContain(`${back} ·`);
		}
	}
});
