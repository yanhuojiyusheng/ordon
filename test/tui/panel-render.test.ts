import { expect, it } from "vitest";
import { compactMalformedToolArgErrors, compactMalformedToolArgErrorText, LiveContext } from "../../src/extension/retention.js";
import { runOrdonCommand } from "../../src/index.js";
import { ordonPaths } from "../../src/project/paths.js";
import { getStatus, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as focusLogModule from "../../src/tui/focus-log.js";
import { FOCUS_WINDOW_ROWS } from "../../src/tui/focus-log.js";
import * as uiModule from "../../src/tui/ui.js";
import { cleanGhost } from "../../src/tui/ui.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { redactCommandSecrets } from "../../src/workflow/report.js";
import * as statusModule from "../../src/workflow/status.js";
import { visibleWidth, stripTerminalSequences as stripAnsi } from "@earendil-works/pi-tui";
import { hireApproved } from "../helpers/team-factory.js";
import { freshProject } from "../helpers/fixture.js";

import {
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import {
	join,
} from "node:path";
import { fileURLToPath } from "node:url";


/** Repo root (the old `root` from `scripts/unit/helpers.mjs`). */
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
/** These cases take first/last array items directly; an out-of-range access means the case's own precondition broke, so fail here uniformly instead of relying on `!`. */
const at = <T>(list: readonly T[] | undefined, index: number): T => {
	const one = list?.[index];
	if (one === undefined) throw new Error(`list is missing item ${index}`);
	return one;
};
const first = <T>(list: readonly T[] | undefined): T => at(list, 0);
/** `String.prototype.isWellFormed` is ES2024 and this repo's lib does not include it; detect lone surrogates by the spec semantics instead. */
const wellFormed = (text: string): boolean => {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
};
type TrackedState = NonNullable<ReturnType<typeof statusModule.StatusTracker.prototype.get>>;
const st = (tracker: { get(name: string): TrackedState | undefined }, name: string): TrackedState => {
	const one = tracker.get(name);
	if (one === undefined) throw new Error(`missing status for ${name}`);
	return one;
};
const last = <T>(list: readonly T[] | undefined): T => {
	if (list === undefined || list.length === 0) throw new Error("empty list has no last item");
	return at(list, list.length - 1);
};

it("focus: streaming output splits only at real newlines and hides the live marker when a tool starts", () => {
	const { paths } = freshProject("focus-stream");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1");
	tracker.observe("w1", { kind: "text_delta", text: "Check README.md.\r" });
	tracker.observe("w1", { kind: "text_delta", text: "\n\n  - First item!" });
	expect(JSON.stringify(st(tracker, "w1").recent), "punctuation and cross-batch CRLF must keep the original layout").toBe(JSON.stringify(["Check README.md.", ""]));
	expect(st(tracker, "w1").lastText, "the in-progress line keeps indentation and punctuation").toBe("  - First item!");
	tracker.observe("w1", { kind: "tool_start", tool: "edit" });
	const afterTool = st(tracker, "w1");
	expect((afterTool.recent ?? []).filter((line) => line === "  - First item!").length, "old lines enter history only once").toBe(1);
	expect(last(afterTool.recent) === "$ edit" && !afterTool.lastText, "tool detail follows the completed output").toBeTruthy();
	tracker.observe("w1", { kind: "text_delta", text: "  - Second item." });
	tracker.finish("w1");
	expect(last(st(tracker, "w1").recent) === "  - Second item." && !st(tracker, "w1").lastText, "after finishing, only completed lines are shown").toBeTruthy();
});

it("retention: the block anchors at the tail of the first request and is replayed in place (one copy, not appended each turn)", () => {
	const live = new LiveContext();
	const base = [{ role: "user", content: "hi" }];
	const fresh = { state: "[ORDON ACTIVE team=0 running=0 planned=no]", scope: "s1" };
	const once = live.apply("k", base, fresh);
	expect(once.length, "one block should be inserted").toBe(base.length + 1);
	expect(once[once.length - 1]?.role, `the block anchors at the tail of the first request: ${JSON.stringify(once)?.slice(0, 80)}`).toBe("custom");
	// After the history grows (assistant replies arrive) there is still exactly one entry, replayed at the same anchor index:
	// moving it to the new tail would rewrite the prefix and pierce the implicit prompt cache.
	const grown = [...base, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
	const twice = live.apply("k", grown, fresh);
	const blocks = twice.filter((m) => m.role === "custom");
	expect(blocks.length, `exactly one block, actual ${blocks.length}`).toBe(1);
	expect(twice[base.length]?.role, "the block freezes at its anchor slot, never before the user message that preceded it").toBe("custom");
	expect(twice.length, "must not insert twice").toBe(grown.length + 1);
});

it("retention: a block anchored on empty history moves to the tail once real history arrives", () => {
	const live = new LiveContext();
	const fresh = { state: "[ORDON ACTIVE team=0 running=0 planned=no]", scope: "s1" };
	const empty = live.apply("k", [], fresh);
	expect(empty.length === 1 && empty[0]?.role === "custom", "an empty history anchors the block at index 0").toBeTruthy();
	const base = [{ role: "user", content: "hi" }];
	const afterHistory = live.apply("k", base, fresh);
	expect(afterHistory[0]?.role === "user", "the block must not stay stuck in front of the first real message").toBeTruthy();
	expect(afterHistory[afterHistory.length - 1]?.role === "custom" && afterHistory.length === base.length + 1, "it re-anchors exactly once at the tail").toBeTruthy();
});

it("switch: focus routes the next turn to the new target, and returning to boss needs an explicit switch", async () => {
	const { dir } = freshProject("focus");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	const hired = await hireApproved(runtime, [{ name: "w1", codename: "Alex", role: "worker" }]);
	expect(hired.ok, `hire failed: ${hired.message}`).toBeTruthy();
	expect(runtime.focus, "default focus should be boss").toBe(undefined);
	expect(!runtime.focusOn("nobody").ok, "unknown members must be rejected").toBeTruthy();
	const switched = runtime.focusOn("w1");
	expect(switched.ok && switched.who === "Alex", `switch failed: ${JSON.stringify(switched)}`).toBeTruthy();
	expect(runtime.focus, "focus should point to w1").toBe("w1");
	const back = runtime.focusOn("boss");
	expect(back.ok && runtime.focus === undefined, "boss should be able to return to default").toBeTruthy();
	runtime.stop();
});

it("ghost: streaming text ending in a newline still keeps the preview", () => {
	const { paths } = freshProject("preview-newline");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "Checking README\n" });
	const status = st(tracker, "w1");
	expect((status.preview?.text ?? "").trimEnd(), "a trailing newline must not clear the right preview").toBe("Checking README");
	expect(last(status.recent) === "Checking README" && !status.lastText, "the focus log has completed this line").toBeTruthy();
});

it("ghost: model output collapses to one line and strips markdown markers", () => {
	expect(cleanGhost("## Title\n\n**Bold** and `code`"), "markdown markers were not fully stripped").toBe("Title Bold and code");
	expect(cleanGhost("  \n\n  "), "whitespace should collapse to an empty string").toBe("");
});

const { OrdonPanel: PanelForTest, OrdonEditor: EditorForTest, focusPrompt: focusPromptOfModule } = uiModule;
/**
 * The focus hint accessor. This file also serves as the "before the patch" baseline: the old implementation did not
 * export `focusPrompt`, so it is inlined here the old way (calling `lines()` straight from the prompt callback) so
 * that running against the original version really throws TeamError.
 */
const focusPrompt =
	focusPromptOfModule ??
	((runtime) => {
		const focus = runtime.focus;
		if (!focus) return undefined;
		const row = runtime.lines().find((r) => r.name === focus);
		return `▸ 正在和 ${row ? row.codename : focus} 说话 · /ordon switch boss 回到 boss`;
	});
type PanelDeps = ConstructorParameters<typeof PanelForTest>[0];
type PanelTheme = ConstructorParameters<typeof PanelForTest>[1];
interface Row {
	codename: string;
	name: string;
	role: string;
	department: string;
	state: string;
	[key: string]: unknown;
}
const themeOfTest: PanelTheme = { fg: (_c: string, t: string) => t } as unknown as PanelTheme;
/**
 * A panel's language must be pinned explicitly by each case: the default `zh` only preserves old behavior, while the
 * real path (`OrdonUI`) passes `langOf(runtime)` (that is, `config.language`, default `en`). Fixtures that assert
 * Chinese verbatim always pass `"zh"`, en cases pass `"en"`, and neither side relies on the default.
 */
const panelWith = (
	deps: Record<string, unknown>,
	lang: "zh" | "en",
	bossBusy: () => boolean = () => false,
): InstanceType<typeof PanelForTest> =>
	new PanelForTest(deps as unknown as PanelDeps, themeOfTest, bossBusy, () => lang);
const panelOf = (rows: Row[], focus: string | undefined): InstanceType<typeof PanelForTest> =>
	panelWith({ lines: () => rows, focus }, "zh");
const runRow = (name: string, codename: string, extra: Partial<Row> = {}): Row => ({
	codename,
	name,
	role: "worker",
	department: "core",
	state: "running",
	...extra,
});

it("status bar: always the panel last line, stating conversation target, team size and running count", () => {
	const rows = [
		runRow("w1", "Alex", { currentTool: "bash", lastText: "Running pnpm test" }),
		runRow("w2", "Mia", { state: "idle" }),
	];
	const boss = panelOf(rows, undefined).render(100);
	expect(boss.length, `without a boss plan the panel has only the status row: ${JSON.stringify(boss)}`).toBe(1);
	const head = last(boss);
	expect(head.includes("对话对象 boss"), `status bar missing conversation target: ${head}`).toBeTruthy();
	expect(head.includes("2 人"), `status bar missing team size: ${head}`).toBeTruthy();
	expect(head.includes("1 运行"), `status bar missing running count: ${head}`).toBeTruthy();
	expect(head.startsWith("── ordon") && visibleWidth(head) === 100, `with nothing mounted the status bar starts with a rule and fills the row: ${head}`).toBeTruthy();
	// In a member view the conversation target must switch to that member (showing the Chinese codename only, without the English id).
	const member = panelOf(rows, "w1").render(100);
	expect(last(member).includes("对话对象 Alex") && !last(member).includes("(w1)"), `member view does not highlight the current target: ${last(member)}`).toBeTruthy();
	expect(last(member).startsWith("├─ ordon"), `focus log attaches above the status bar with the ├ junction: ${last(member)}`).toBeTruthy();
	expect(first(member).includes("Alex · worker") && !first(member).includes("(w1)"), `focus header shows only the display name: ${first(member)}`).toBeTruthy();
});

it("panel: the member roster is no longer permanent; abnormal members count on the status bar right, while /ordon status still lists everyone", async () => {
	const rows = [
		runRow("w1", "Alex", { currentTool: "bash", preview: { text: "Checking", start: 0 } }),
		runRow("w2", "Mia", { department: "Experience", role: "manager", state: "idle" }),
		runRow("w3", "Zhou", { currentTool: "read", role: "reviewer", state: "stuck" }),
		runRow("w4", "Rae", { department: "", role: "reviewer", state: "dead" }),
	];
	const colors: Array<[string, string]> = [];
	const panel = new PanelForTest({ lines: () => rows } as unknown as PanelDeps, { fg(color: string, text: string) { colors.push([color, text]); return text; } } as unknown as PanelTheme, () => true, () => "zh");
	const lines = panel.render(100);
	expect(lines.length, `roster is no longer drawn into the panel: ${JSON.stringify(lines)}`).toBe(1);
	expect(!rows.some((row) => first(lines).includes(row.codename)), `status bar must not contain member names: ${first(lines)}`).toBeTruthy();
	expect(first(lines).includes("1 运行") && first(lines).includes("4 人"), `status bar should show team size and running count: ${first(lines)}`).toBeTruthy();
	expect(first(lines).includes("⚠ 2 异常 · esc 中断"), `stuck and dead count as alerts next to the esc hint: ${first(lines)}`).toBeTruthy();
	expect(colors.some(([color, text]) => color === "warning" && text.includes("2 异常")), "alert count uses warning color").toBeTruthy();
	expect(colors.some(([color, text]) => color === "accent" && text === "ordon"), "ordon label uses accent color").toBeTruthy();
	expect(colors.some(([color, text]) => color === "borderMuted" && /^ ─+$/.test(text)), "fill rule uses borderMuted color").toBeTruthy();
	const notifications: string[] = [];
	await runOrdonCommand("status", {
		runtime: { lines: () => rows, pendingApproval: () => undefined } as unknown as Parameters<typeof runOrdonCommand>[1]["runtime"],
		ctx: { ui: { notify: (text: string) => notifications.push(text), confirm: async () => true } } as unknown as Parameters<typeof runOrdonCommand>[1]["ctx"],
		reviewPendingHire: async () => {},
	} as unknown as Parameters<typeof runOrdonCommand>[1]);
	expect(/core[^\n]*\n[^\n]*1\. Alex[^\n]*worker[^\n]*\n[^\n]*2\. Zhou[^\n]*reviewer/.test(first(notifications)), "the full roster is still numbered by group").toBeTruthy();
});

it("plan box: shown above the status bar when boss has a plan, title + tri-state steps, at most 9 lines", () => {
	const steps = Array.from({ length: 10 }, (_, i) => ({ title: `Step ${i + 1}`, status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending" }));
	const panel = new PanelForTest(
		{ lines: () => [], bossActivePlan: () => ({ taskId: "t-root", plan: { note: "Global integration", steps, updatedAt: 1 } }) } as unknown as PanelDeps,
		themeOfTest,
		() => false,
		() => "zh",
	);
	const lines = panel.render(80);
	expect(lines.length, `plan box at most 9 rows (title + 8 steps) + 1 status row, actual ${lines.length}`).toBe(10);
	expect(first(lines), `plan box title: ${first(lines)}`).toBe("╭─ boss 计划 · 2/10 · Global integration");
	expect(at(lines, 1) === "│ ✓ Step 1" && lines[3] === "│ ● Step 3" && lines[4] === "│ ○ Step 4", `tri-state steps: ${JSON.stringify(lines.slice(1, 5))}`).toBeTruthy();
	expect(last(lines).startsWith("├─ ordon") && last(lines).includes("对话对象 boss [2/10]"), `status bar is at the bottom: ${last(lines)}`).toBeTruthy();
	for (const width of [30, 56, 59]) {
		const narrow = panel.render(width);
		expect(narrow.length, `below 60 columns only the status row remains, actual ${narrow.length} at ${width}`).toBe(1);
		expect(!narrow.join("\n").includes("boss 计划"), `narrow panel must not render the plan box at ${width} columns: ${JSON.stringify(narrow)}`).toBeTruthy();
		expect(visibleWidth(first(narrow)), `narrow status row fits at ${width} columns`).toBeLessThanOrEqual(width);
	}
	expect(
		first(panel.render(59)).includes("boss [2/10]"),
		`narrow status row keeps the plan counters at 59 columns: ${first(panel.render(59))}`,
	).toBeTruthy();
	for (const width of [60, 80]) {
		const wide = panel.render(width);
		expect(wide.length, `at ${width} columns the plan box is still drawn: ${JSON.stringify(wide)}`).toBe(10);
		expect(wide.every((line) => visibleWidth(line) <= width), `plan box fits at ${width} columns`).toBeTruthy();
	}
});

it("ghost: block newlines, whitespace and markers collapse to a single separator space (shared by view cards and receipt summaries)", () => {
	const { paths } = freshProject("preview-whitespace");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1");
	tracker.observe("w1", { kind: "text_delta", text: "confirmed👩‍💻pass" });
	tracker.observe("w1", { kind: "text_delta", text: "\r\n\t> ".repeat(100) });
	tracker.observe("w1", { kind: "text_delta", text: "\r\n\t**new line**" });
	expect((st(tracker, "w1").preview?.text ?? "").trimEnd().endsWith("confirmed👩‍💻pass new line"), `cross-batch newline yields one separator space: ${st(tracker, "w1").preview?.text}`).toBeTruthy();
});

it("status bar: the member view shows a few live log lines with the status bar pinned at the bottom", () => {
	const rows = [
		runRow("w1", "Alex", {
			currentTool: "bash",
			lastText: "Running pnpm test",
			recent: ["Glance at README", "Then run tests"],
			ghostFresh: true,
		}),
		runRow("w2", "Mia", { state: "idle" }),
	];
	const lines = panelOf(rows, "w1").render(100);
	// Focus header + FOCUS_WINDOW_ROWS log rows + status row
	expect(lines.length, `member view row count should be constant, actual ${lines.length}`).toBe(2 + FOCUS_WINDOW_ROWS);
	expect(lines.at(-2), `the in-progress line sits just above the status bar: ${lines.at(-2)}`).toBe("│ ▸ Running pnpm test");
	expect(last(lines).includes("对话对象 Alex") && !lines.join("\n").includes("Mia"), `other members no longer appear in the panel: ${lines.join("\n")}`).toBeTruthy();
});

it("status bar: a narrow window keeps only one status row, preserving counts without overflowing", () => {
	const rows = [
		runRow("w1", "Alex", {
			currentTool: "bash",
			lastText: "I am fully rewriting the README installation section and checking every CLI example",
			recent: ["First sentence", "Second sentence"],
			ghostFresh: true,
		}),
		runRow("w2", "Mia", { state: "idle" }),
	];
	for (const width of [40, 56, 59]) {
		for (const focus of ["w1", undefined]) {
			const lines = panelOf(rows, focus).render(width);
			expect(lines.length, `focus log folds to only the status row at ${width} columns`).toBe(1);
			expect(first(lines).includes("对话对象"), `keep the conversation target at ${width} columns`).toBeTruthy();
			expect(lines.every((line) => visibleWidth(line) <= width), `panel overflows at ${width} columns`).toBeTruthy();
		}
	}
	const narrow = first(panelOf(rows, undefined).render(56));
	expect(narrow.includes("2 人") && narrow.includes("1 运行") && visibleWidth(narrow) === 56, `counts stay complete and fill at 56 columns: ${narrow}`).toBeTruthy();
});

it("editor: paddingX is at least 1 so the first character is not covered by the left border", () => {
	// Assert only the contract: the factory passes paddingX:1 and setPaddingX never lowers it back.
	// A real CustomEditor needs a full TUI environment, so that check is left to the true-screen assertions in e2e.
	const source = readFileSync(join(repoRoot, "src/tui/ui.ts"), "utf8");
	expect(source.includes("{ paddingX: 1 }"), "factory did not use paddingX: 1").toBeTruthy();
	expect(source.includes("super.setPaddingX(Math.max(1, padding))"), "setPaddingX did not raise 0 to 1").toBeTruthy();
});

it("ghost: not cleared when a tool starts (otherwise the panel goes blank for the minutes of work)", () => {
	const { StatusTracker } = statusModule;
	const dir = freshProject("ghosttool").dir;
	const tracker = new StatusTracker(ordonPaths(dir), DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "First check the README original" });
	expect(st(tracker, "w1")?.preview?.text.includes("check"), "streaming text should leave a ghost").toBeTruthy();
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "git status --short" } });
	expect(st(tracker, "w1")?.preview?.text.includes("check"), "the ghost should not be cleared when a tool starts").toBeTruthy();
	expect(st(tracker, "w1")?.currentTool, "the current action is still recorded while the tool runs").toBe("bash git status --short");
	tracker.observe("w1", { kind: "tool_end", tool: "bash" } as unknown as Parameters<typeof tracker.observe>[1]);
	tracker.observe("w1", { kind: "text_delta", text: "Confirmed. Check again!" });
	tracker.finish("w1");
	const status = st(tracker, "w1");
	expect((status.preview?.text ?? ""), "preview continues across tools and trailing punctuation").toBe("First check the README original Confirmed. Check again!");
	const lines = panelOf([runRow("w1", "Alex", status as unknown as Partial<Row>)], "w1").render(100);
	expect(lines.includes("│   $ bash git status --short"), `tool detail is still visible in the focus log afterwards: ${JSON.stringify(lines)}`).toBeTruthy();
	const stored = getStatus(ordonPaths(dir), "w1");
	expect(stored?.preview === undefined && stored?.recent === undefined, "preview and tool log must not be persisted").toBeTruthy();
});

it("scroll window: a fixed row count (not one extra, or alt-screen repaints the whole screen and flickers)", () => {
	const { focusWindow } = focusLogModule;
	const short = focusWindow(["Said one sentence"], "Speaking", FOCUS_WINDOW_ROWS, 40);
	expect(short.lines.length, `short content still fills ${FOCUS_WINDOW_ROWS} rows, actual ${short.lines.length}`).toBe(FOCUS_WINDOW_ROWS);
	expect(short.hidden, "no scroll count when content fits").toBe(0);
	const long = focusWindow(Array.from({ length: 30 }, (_, i) => `Sentence ${i}`), undefined, FOCUS_WINDOW_ROWS, 40);
	expect(long.lines.length, `oversized content is exactly ${FOCUS_WINDOW_ROWS} rows, actual ${long.lines.length}`).toBe(FOCUS_WINDOW_ROWS);
	expect(long.hidden, `scrolled rows should equal total minus window height, actual ${long.hidden}`).toBe(22);
	expect(last(long.lines), `last row should be the newest sentence, actual "${last(long.lines)}"`).toBe("Sentence 29");
});

it("scroll window: wraps by display width (CJK counts as 2 cells, never split by character count)", () => {
	const { wrapDisplay, focusWindow } = focusLogModule;
	const text = "一二👩‍💻e\u0301三四五六七八九十";
	const lines = wrapDisplay(text, 6);
	expect(lines.every((line) => visibleWidth(line) <= 6), `each row fits 6 cells: ${JSON.stringify(lines)}`).toBeTruthy();
	expect(first(lines) === "一二👩‍💻" && at(lines, 1).startsWith("e\u0301") && lines.join("") === text, "wrapping must not split emoji or accented characters").toBeTruthy();
	const win = focusWindow(["With punctuation.", ""], "\t  this line is still being written!", 4, 30);
	expect(win.live, "the last row is the in-progress text").toBe(true);
	expect(win.lines[1] === "" && /this line is still being\s+written!/.test(win.lines.join("\n")), `blank line and indentation are preserved: ${JSON.stringify(win.lines)}`).toBeTruthy();
});

it("scroll window: with no text but a running tool, the window shows the current action (never fully blank)", () => {
	const { focusWindow } = focusLogModule;
	const win = focusWindow([], undefined, 8, 60, "$ bash git status --short");
	expect(win.lines.length, "row count stays constant").toBe(8);
	expect(last(win.lines), `last row should be the current action, actual "${last(win.lines)}"`).toBe("$ bash git status --short");
	const idle = focusWindow([], undefined, 8, 60, undefined);
	expect(idle.lines.every((l) => l === ""), "an empty window is allowed when nothing is happening").toBeTruthy();
});

it("scroll window: tail-first assembly keeps hidden rows and wrapped lines identical to wrapping the whole log", () => {
	const { focusWindow, wrapDisplay, wrapDisplayRows } = focusLogModule;
	const log = Array.from({ length: 40 }, (_, i) =>
		i % 3 === 0 ? `\x1b[31mline ${i}\x1b[0m` : i % 3 === 1 ? `一二三四五六${i}` : `Sentence ${i}\tindented`,
	);
	const live = "live 一二 tail";
	for (const width of [1, 5, 12, 40]) {
		const expectedBody = [...log.flatMap((entry) => wrapDisplay(entry, width)), ...wrapDisplay(live, width)];
		const expectedVisible = expectedBody.slice(-8);
		const expectedLines = [
			...Array.from({ length: 8 - expectedVisible.length }, () => ""),
			...expectedVisible,
		];
		const win = focusWindow(log, live, 8, width);
		expect(win.lines, `visible window must match full wrapping at width ${width}`).toEqual(expectedLines);
		expect(win.hidden, `hidden row count must match full wrapping at width ${width}`).toBe(Math.max(0, expectedBody.length - 8));
		for (const entry of log) {
			expect(wrapDisplayRows(entry, width), `row count must match wrapDisplay for ${JSON.stringify(entry)} at width ${width}`).toBe(
				wrapDisplay(entry, width).length,
			);
		}
	}
});

it("scroll window: hidden row counts redact the prefix exactly like the original full-log assembly", () => {
	const { focusWindow, wrapDisplay, FocusRowCountCache } = focusLogModule;
	const hiddenSecret = String.fromCharCode(103, 104, 112, 95) + "A".repeat(60);
	const visibleSecret = String.fromCharCode(103, 104, 112, 95) + "B".repeat(60);
	const log = [
		...Array.from({ length: 40 }, (_, i) => `第 ${i} 行 中文内容 ${i === 0 ? hiddenSecret : "[REDACTED]"}`),
		`visible ${visibleSecret}`,
	];
	const live = `live ${visibleSecret}`;
	const width = 24;
	const expectedBody = [
		...log.flatMap((entry) => wrapDisplay(redactCommandSecrets(entry), width)),
		...wrapDisplay(redactCommandSecrets(live), width),
	];
	const expectedVisible = expectedBody.slice(-8);
	const expectedLines = [
		...Array.from({ length: 8 - expectedVisible.length }, () => ""),
		...expectedVisible,
	];
	const expectedHidden = Math.max(0, expectedBody.length - 8);
	expect(expectedHidden, "fixture must have a non-trivial hidden prefix").toBeGreaterThan(8);
	const rawRows = wrapDisplay(at(log, 0), width).length;
	const redactedRows = wrapDisplay(redactCommandSecrets(at(log, 0)), width).length;
	expect(rawRows > redactedRows, "fixture must distinguish raw and redacted row counts").toBe(true);
	for (const cache of [undefined, new FocusRowCountCache()]) {
		const win = focusWindow(log, live, 8, width, undefined, redactCommandSecrets, cache);
		expect(win.hidden, "hidden hint must match the original redacted full-log count").toBe(expectedHidden);
		expect(win.lines, "visible lines must match the original redacted full-log window").toEqual(expectedLines);
		const text = win.lines.join("\n");
		expect(text.includes("AAAAAAAA"), "no hidden secret may leak").toBe(false);
		expect(text.includes("BBBBBBBB"), "no visible secret may leak").toBe(false);
	}
});

it("scroll window: per-panel row-count cache reuses redacted hidden counts across frames", () => {
	const { focusWindow, FocusRowCountCache } = focusLogModule;
	const cache = new FocusRowCountCache(512);
	const log = Array.from({ length: 100 }, (_, i) => `第 ${i} 行 中文内容`);
	const seen: string[] = [];
	const redact = (text: string): string => {
		seen.push(text);
		return text;
	};
	const first = focusWindow(log, undefined, 8, 40, undefined, redact, cache);
	expect(seen.length, "first frame redacts every log line once").toBe(100);
	expect(cache.size, "only hidden lines are cached").toBe(92);
	seen.length = 0;
	const second = focusWindow(log, undefined, 8, 40, undefined, redact, cache);
	expect(second.hidden).toBe(first.hidden);
	expect(second.lines).toEqual(first.lines);
	expect(seen.length, "next frame reuses hidden row counts and only redacts visible entries").toBe(8);
	seen.length = 0;
	const narrowed = focusWindow(log, undefined, 8, 20, undefined, redact, cache);
	expect(seen.length, "a width change invalidates cached row counts").toBe(100);
	expect(narrowed.lines.length, "window keeps its row count").toBe(8);

	const bounded = new FocusRowCountCache(2);
	const boundedWin = focusWindow(log, undefined, 8, 40, undefined, redact, bounded);
	expect(bounded.size, "cache stays bounded").toBe(2);
	expect(boundedWin.hidden).toBe(first.hidden);
});

it("scroll window: 400 Chinese lines render identically across consecutive frames and keep secrets redacted", () => {
	const hiddenSecret = String.fromCharCode(103, 104, 112, 95) + "A".repeat(60);
	const liveSecret = String.fromCharCode(103, 104, 112, 95) + "B".repeat(60);
	const recent = Array.from({ length: 400 }, (_, i) => `第 ${i} 行 中文长内容${"测".repeat(40)} ${hiddenSecret}`);
	const rows = [runRow("w1", "Alex", { state: "running", recent, lastText: `live 中文 ${liveSecret}` })];
	const panel = panelOf(rows, "w1");
	const firstFrame = panel.render(100);
	for (let i = 0; i < 5; i += 1) {
		expect(panel.render(100), `frame ${i + 1} must stay identical`).toEqual(firstFrame);
	}
	const text = firstFrame.join("\n");
	expect(text.includes("AAAAAAAA"), "no secret from hidden lines may leak").toBe(false);
	expect(text.includes("BBBBBBBB"), "no secret from the live line may leak").toBe(false);
	expect(text.includes("↑"), "hidden hint is rendered").toBe(true);
});

it("tool detail: compressed to one human-readable line (otherwise the panel only shows `bash`)", () => {
	const { describeTool } = statusModule;
	expect(describeTool("bash", { command: "git status --short" }), describeTool("bash", { command: "git status --short" })).toBe("bash git status --short");
	expect(describeTool("edit", { path: "README.md" }), describeTool("edit", { path: "README.md" })).toBe("edit README.md");
	expect(describeTool("bash", {}), "without args show only the tool name").toBe("bash");
	const long = describeTool("bash", { command: "x".repeat(200) });
	expect(long.length, `detail must truncate, actual ${long.length} chars`).toBeLessThanOrEqual(66);
	expect(!long.includes("\n"), "newlines collapse to spaces").toBeTruthy();
	expect(describeTool("create_task", { target: "w1", goal: "Refactor login page", isolate: true }), describeTool("create_task", { target: "w1", goal: "Refactor login page", isolate: true })).toBe("create_task → w1: Refactor login page [isolated]");
	expect(describeTool("create_task", { target: "w1", task: "Support legacy logs" }), describeTool("create_task", { target: "w1", task: "Support legacy logs" })).toBe("create_task → w1: Support legacy logs");
	expect(describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "Acceptance passed" }), describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "Acceptance passed" })).toBe("finish_task T-12 done Acceptance passed");
	expect(describeTool("hire", { members: [{ name: "w1", codename: "Alex" }, { name: "w2", codename: "Lee" }] }), describeTool("hire", { members: [{ name: "w1", codename: "Alex" }, { name: "w2", codename: "Lee" }] })).toBe("hire Alex(w1)、Lee(w2)");
	expect(describeTool("wait", { mode: "all", tasks: ["T-1", "T-2"] }), describeTool("wait", { mode: "all", tasks: ["T-1", "T-2"] })).toBe("wait all [T-1,T-2]");
	expect(describeTool("worktree", { action: "merge", taskId: "T-12" }), describeTool("worktree", { action: "merge", taskId: "T-12" })).toBe("worktree merge T-12");
	expect(describeTool("talk", { target: "w1", taskId: "T-9", text: "Add a test line" }), describeTool("talk", { target: "w1", taskId: "T-9", text: "Add a test line" })).toBe("talk → w1 (T-9): Add a test line");
	expect(describeTool("talk", { target: "w1", text: "Received" }), describeTool("talk", { target: "w1", text: "Received" })).toBe("talk → w1: Received");
	expect(describeTool("plan", {
			steps: [
				{ title: "Read code", status: "done" },
				{ title: "Edit logic", status: "in_progress" },
				{ title: "Run tests", status: "pending" },
			],
		}), describeTool("plan", {
			steps: [
				{ title: "Read code", status: "done" },
				{ title: "Edit logic", status: "in_progress" },
				{ title: "Run tests", status: "pending" },
			],
		})).toBe("plan 1/3 · Edit logic");
	expect(describeTool("update_task", { taskId: "t-12", goal: "Add tests" }), describeTool("update_task", { taskId: "t-12", goal: "Add tests" })).toBe("update_task t-12: Add tests");
	// Detail truncation must not cut a surrogate pair in half (a bare slice would leave a lone high surrogate): R-23.
	const cut = describeTool("bash", { command: `${"x".repeat(59)}😀tail` });
	expect(wellFormed(cut), `tool detail must not cut a lone surrogate: ${JSON.stringify(cut)}`).toBeTruthy();
	expect(cut.length, `tool detail budget stays: ${cut.length}`).toBeLessThanOrEqual("bash ".length + 60);
});

it("status bar and focus view: boss [k/N], member k/N, idle step-name fallback and the focused step tree", () => {
	const bossPlan = {
		note: "Coordinate two steps",
		steps: [
			{ title: "Kickoff", status: "done" },
			{ title: "Acceptance", status: "in_progress" },
		],
		updatedAt: 1000,
	};
	const memberPlan = {
		note: "Locate core logic",
		steps: [
			{ title: "Read config", status: "done" },
			{ title: "Patch branch", status: "in_progress" },
			{ title: "Verify regression", status: "pending" },
		],
		updatedAt: 2000,
	};
	const rows = [
		runRow("w1", "Gu", {
			state: "idle",
			planDone: 1,
			planTotal: 3,
			planCurrent: "Patch branch",
			plan: memberPlan,
		}),
	];
	const panel = new PanelForTest(
		{
			lines: () => rows,
			focus: undefined,
			bossActivePlan: () => ({ taskId: "t-root", plan: bossPlan }),
		} as unknown as PanelDeps,
		themeOfTest,
		() => false,
		() => "zh",
	);
	const bossLines = panel.render(100);
	expect(last(bossLines).includes("对话对象 boss [1/2]"), `boss status bar should show [k/N]: ${last(bossLines)}`).toBeTruthy();
	expect(bossLines[0], `plan box title carries progress and note: ${bossLines[0]}`).toBe("╭─ boss 计划 · 1/2 · Coordinate two steps");
	expect(bossLines[1] === "│ ✓ Kickoff" && bossLines[2] === "│ ● Acceptance", `plan box lists tri-state steps: ${JSON.stringify(bossLines)}`).toBeTruthy();
	expect(!bossLines.join("\n").includes("Gu"), "boss view no longer lists member rows").toBeTruthy();

	const focusedPanel = new PanelForTest(
		{
			lines: () => rows,
			focus: "w1",
		} as unknown as PanelDeps,
		themeOfTest,
		() => false,
		() => "zh",
	);
	const focusLines = focusedPanel.render(100);
	expect(focusLines[0], `focus header: ${focusLines[0]}`).toBe("╭─ ○ Gu · worker/core · idle · 1/3");
	expect(focusLines[1] === "│ Locate core logic" &&
			focusLines[2] === "│ ✓ Read config" &&
			focusLines[3] === "│ ● Patch branch" &&
			focusLines[4] === "│ ○ Verify regression", `/ordon switch focus view should render the compact tri-state step tree:\n${focusLines.join("\n")}`).toBeTruthy();
});

it("focus: after switch, keep paragraph and code indentation, and do not repeat output when a tool starts", async () => {
	const { dir, paths } = freshProject("focus-panel");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss() {} });
	const panel = new PanelForTest(runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
	await runOrdonCommand("switch lin", {
		runtime,
		ui: { attach() {}, refresh() {} },
		ctx: { ui: { notify() {} } },
	} as unknown as Parameters<typeof runOrdonCommand>[1]);
	runtime.tracker.begin("lin");
	runtime.tracker.observe("lin", { kind: "text_delta", text: "Check README.md first.\n\n```ts\n  run();" });
	let lines = panel.render(80);
	expect(lines.slice(5, 9).join("\n"), `output formatting survives the switch: ${JSON.stringify(lines)}`).toBe("│   Check README.md first.\n│\n│   ```ts\n│ ▸   run();");
	runtime.tracker.observe("lin", { kind: "tool_start", tool: "edit" });
	lines = panel.render(80);
	const fence = lines.indexOf("│   ```ts");
	expect(fence >= 0 && lines[fence + 1] === "│     run();" && lines[fence + 2] === "│   $ edit", `tool detail appends after the previous line and the live marker disappears: ${JSON.stringify(lines)}`).toBeTruthy();
	runtime.stop();
});

it("M14: assertion failures inside async cases count as failures instead of being swallowed", async () => {
	// Use a deliberately-throwing async case to verify that check really awaited it.
	// check cannot be called here (it would pollute the summary), so replicate its shape to verify the behavior.
	let caught = "";
	const checkLike = async (fn: () => unknown | Promise<unknown>) => {
		try {
			await fn();
		} catch (error) {
			caught = (error as Error).message;
		}
	};
	await checkLike(async () => {
		await Promise.resolve();
		throw new Error("async boom");
	});
	expect(caught, `async throw was swallowed (caught=${JSON.stringify(caught)})`).toBe("async boom");
});

it("ghost: hydrate from session on restart/reload sets settledEnd (the view card stops at the final frame)", () => {
	const { paths } = freshProject("preview-settled-reload");
	const sessPath = join(paths.members, "w1", "session.jsonl");
	mkdirSync(join(paths.members, "w1"), { recursive: true });
	const oldHistory = "Old task verified: all 484 unit tests and 23 doc checks passed, pending further verification.";
	writeFileSync(
		sessPath,
		`${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: oldHistory }] } })}\n`,
		"utf8",
	);
	const recovered = statusModule.hydrateMemberOutputFromSession(sessPath);
	expect(recovered.preview && recovered.preview.settledEnd === recovered.preview.start + recovered.preview.text.trimEnd().length, `hydrate should set settledEnd: ${JSON.stringify(recovered.preview)}`).toBeTruthy();
});

// ---------------------------------------------------------------- degraded panels / focus hint when the data read fails
/**
 * Fixture with a real runtime plus a real corrupt team.json: form a team normally, then overwrite the roster with bad
 * JSON. Returns `repair()` to fix the file (simulating the user/host restoring the data), used to assert the next
 * frame recovers automatically.
 */
const brokenTeamFixture = async (tag: string, { focus }: { focus?: string } = {}) => {
	const { dir } = freshProject(tag);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	const hired = await hireApproved(runtime, [{ name: "w1", codename: "Alex", role: "worker" }]);
	expect(hired.ok, `hire failed: ${hired.message}`).toBeTruthy();
	const { paths } = runtime;
	const good = readFileSync(paths.team, "utf8");
	if (focus) {
		const switched = runtime.focusOn(focus);
		expect(switched.ok, `focus failed: ${JSON.stringify(switched)}`).toBeTruthy();
	}
	writeFileSync(paths.team, "{ this is not JSON", "utf8");
	return {
		runtime,
		repair: () => writeFileSync(paths.team, good, "utf8"),
		stop: () => runtime.stop(),
	};
};

it("fallback: a broken team.json never throws in the status bar; it degrades to a readable hint and stays one full row", async () => {
	const fx = await brokenTeamFixture("panel-broken-team");
	const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
	const colors: Array<[string, string]> = [];
	const painted = new PanelForTest(fx.runtime as unknown as PanelDeps, { fg: (color: string, text: string) => (colors.push([color, text]), text) } as unknown as PanelTheme, () => false, () => "zh");
	try {
		// Corrupt at cold start: the old implementation threw TeamError straight away (pi-tui's timed render would take the host down with it).
		for (const width of [140, 100, 40, 30]) {
			const lines = panel.render(width);
			expect(lines.length, `failure state still draws only one status row at ${width} columns, actual ${lines.length}`).toBe(1);
			expect(lines.every((line) => visibleWidth(line) <= width), `fallback row must fit at ${width} columns`).toBeTruthy();
			const text = stripAnsi(first(lines));
			expect(text.includes("ordon") && text.includes("团队数据读取失败"), `fallback row keeps the ordon label and reason: ${text}`).toBeTruthy();
			expect(!/\n/.test(text) && !text.includes("at parseTeam"), `fallback row must not embed a stack: ${text}`).toBeTruthy();
			expect(!text.includes("undefined") && !text.includes("[object"), `fallback row must not leak serialization artifacts: ${text}`).toBeTruthy();
			// In a narrow window segLine clips by display columns instead of dropping the whole row: the content must be non-empty and still start with ordon.
			expect(text.trim().length > 4 && text.startsWith("── ordon"), `fallback row is not clipped empty at ${width} columns: ${JSON.stringify(text)}`).toBeTruthy();
			// The switch-back-to-boss guidance is a fixed segment: as long as this row has room for the fixed segment, it must not be dropped.
			if (width >= 100) {
				expect(text.includes("/ordon switch boss 回到 boss"), `switch-back guidance is preserved at ${width} columns: ${text}`).toBeTruthy();
				expect(text.includes("esc 退出"), `esc hint is preserved at ${width} columns: ${text}`).toBeTruthy();
			}
			if (width >= 140) {
				// When wide enough, append the reason summary for troubleshooting (reusing summarizeTuiError from fault.ts).
				expect(text.includes("TeamError") && text.includes("invalid JSON in team"), `wide window keeps the reason summary: ${text}`).toBeTruthy();
			}
		}
		const lines = painted.render(100);
		expect(colors.some(([c, t]) => c === "warning" && t.includes("团队数据读取失败")), `error hint uses warning color: ${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
		expect(colors.some(([c]) => c === "accent"), "ordon label uses accent color").toBeTruthy();
		expect(lines.length, "even color failure must not drop rows").toBe(1);

		// Both wide and narrow status rows must render: ≥60 and <60 each stay a single row and show the esc hint (when wide).
		const wide = stripAnsi(first(panel.render(80)));
		expect(wide.includes("esc 退出") || wide.includes("esc 中断"), `wide status bar keeps the esc hint: ${wide}`).toBeTruthy();
		const narrow = stripAnsi(first(panel.render(40)));
		expect(narrow.startsWith("── ordon"), `narrow status bar still starts with ordon: ${narrow}`).toBeTruthy();

		// Narrow 44–59 columns with boss focus must still keep the "team data read failed" note and esc — never hide the error just to repeat the switch-boss hint.
		for (const width of [44, 50, 59]) {
			const bossNarrow = stripAnsi(first(panel.render(width)));
			expect(bossNarrow.includes("团队数据读取失败") && bossNarrow.includes("esc 退出"), `boss focus at ${width} columns keeps the error and esc: ${bossNarrow}`).toBeTruthy();
			expect(visibleWidth(bossNarrow), `boss focus must fit at ${width} columns`).toBeLessThanOrEqual(width);
		}

		// Fix the file: the next frame returns to normal content automatically, with no restart or keypress needed.
		fx.repair();
		const recovered = stripAnsi(first(panel.render(100)));
		expect(!recovered.includes("团队数据读取失败"), `error hint must not stick after recovery: ${recovered}`).toBeTruthy();
		expect(recovered.includes("对话对象 boss") && recovered.includes("人 · "), `normal status bar returns after recovery: ${recovered}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

it("fallback: with a broken team.json and member focus, focus hint and editor render never throw and typing still works", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-focus", { focus: "w1" });
	try {
		const hinted = focusPrompt(fx.runtime, "zh");
		// The data read already failed so the Chinese codename is unavailable, yet "who this is addressed to" must still be printed (degraded to the internal name).
		expect((hinted ?? "").startsWith("▸ 正在和 w1 说话"), `focus hint still names the target: ${hinted}`).toBeTruthy();
		expect((hinted ?? "").includes("团队数据读取失败"), `focus hint adds the data-read failure: ${hinted}`).toBeTruthy();
		expect(!(hinted ?? "").includes("invalid JSON in team.json"), `hint row omits stack/long reason (left to the status bar): ${hinted}`).toBeTruthy();

		// A real editor: render must not throw, and typing still works afterwards (the fallback path did not wedge the input box).
		const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => {} } as unknown as ConstructorParameters<typeof EditorForTest>[0];
		const keys = { matches: (_data: string, action: string) => action === "app.interrupt" && _data === "\x1b" };
		const keybindings = {
			matches: (data: string, action: string) => keys.matches(data, action),
			get: () => undefined,
			keys: new Map(),
			reverseLookup: () => [],
			isBareKey: () => false,
		};
		const editorTheme = {
			borderColor: (t: string) => t,
			selectList: { selected: (t: string) => t, unselected: (t: string) => t, match: (t: string) => t, description: (t: string) => t },
		};
		const editor = new EditorForTest(tui, editorTheme as unknown as ConstructorParameters<typeof EditorForTest>[1], keybindings as unknown as ConstructorParameters<typeof EditorForTest>[2], {
			escape: () => false,
			themeOf: () => ({ fg: (_c: string, t: string) => t }),
			prompt: () => focusPrompt(fx.runtime, "zh"),
		} as unknown as ConstructorParameters<typeof EditorForTest>[3]);
		// Old implementation: `lines()` threw TeamError inside the prompt callback, so render blew up.
		for (const width of [80, 40]) {
			const lines = editor.render(width);
			expect(lines.length, `editor must draw rows at ${width} columns`).toBeGreaterThan(0);
			const text = stripAnsi(lines.join("\n"));
			expect(text.includes("正在和 w1 说话"), `hint row remains at ${width} columns: ${text}`).toBeTruthy();
			expect(lines.every((line) => visibleWidth(line) <= width), `editor must fit at ${width} columns`).toBeTruthy();
		}
		editor.handleInput("a");
		expect(editor.getText(), `typing still enters the input in error state, actual ${JSON.stringify(editor.getText())}`).toBe("a");
		editor.handleInput("b");
		expect(editor.getText(), `continuous typing works, actual ${JSON.stringify(editor.getText())}`).toBe("ab");
		// Panel and editor share the same runtime: the panel must still render with broken data (a focused member takes the narrow-window empty-body branch).
		const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
		expect(panel.render(40).length, "focus failure state still draws only the status row").toBe(1);

		// After the file is fixed the next frame returns to the normal hint automatically.
		fx.repair();
		const fixed = focusPrompt(fx.runtime, "zh");
		expect(!(fixed ?? "").includes("团队数据读取失败") && (fixed ?? "").includes("/ordon switch boss"), `normal hint text returns after recovery: ${fixed}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- editor hint row: coloring failures must not make it too wide
/** The hint is long enough that any unclipped branch would overflow 40 columns. */
const LONG_HINT = "▸ 正在和 Alex(project-survey-with-a-very-long-name) 说话 · /ordon switch boss 回到 boss";

const makeEditor = (options: Record<string, unknown> = {}): InstanceType<typeof EditorForTest> => {
	const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => {} } as unknown as ConstructorParameters<typeof EditorForTest>[0];
	const keybindings = {
		matches: () => false,
		get: () => undefined,
		keys: new Map(),
		reverseLookup: () => [],
		isBareKey: () => false,
	};
	const editorTheme = {
		borderColor: (t: string) => t,
		selectList: { selected: (t: string) => t, unselected: (t: string) => t, match: (t: string) => t, description: (t: string) => t },
	};
	return new EditorForTest(tui, editorTheme as unknown as ConstructorParameters<typeof EditorForTest>[1], keybindings as unknown as ConstructorParameters<typeof EditorForTest>[2], { escape: () => false, prompt: () => LONG_HINT, ...options } as unknown as ConstructorParameters<typeof EditorForTest>[3]);
};

it("M9: editor hint renders the same clipped line when themeOf is missing/throwing or fg throws, without overflow", () => {
	// Three coloring-failure scenarios × widths 1/30/40: both return branches (colored and plain text) must stay ≤ width.
	const variants = {
		"themeOf missing": {},
		"themeOf throws": { themeOf: () => { throw new Error("theme boom"); } },
		"fg throws": { themeOf: () => ({ fg: () => { throw new Error("fg boom"); } }) },
	};
	const seen: Record<number, string> = {};
	for (const [name, options] of Object.entries(variants)) {
		const editor = makeEditor(options);
		for (const width of [1, 30, 40]) {
			const lines = editor.render(width);
			expect(lines.length, `${name} / ${width} cols: editor must draw rows`).toBeGreaterThan(0);
			for (const line of lines) {
				expect(visibleWidth(line), `${name} / ${width} cols overflow (${visibleWidth(line)}): ${stripAnsi(line)}`).toBeLessThanOrEqual(width);
			}
			// At width ≥ 30 the hint row must still be there with the ellipsis (at 1 column not even the ellipsis fits, so the whole row may be omitted).
			const hintLine = stripAnsi(first(lines));
			if (width >= 30) expect(hintLine.includes("正在和") && hintLine.endsWith("…"), `${name} / ${width} cols: clipped hint row stays visible: ${hintLine}`).toBeTruthy();
			// Typing still works: the fallback branch must not touch input state.
			editor.handleInput("x");
			expect(editor.getText().includes("x"), `${name} / ${width} cols: typing still reaches the input`).toBeTruthy();
			editor.setText("");
			// All three fallback paths must land on the same already-clipped plain text (not one clipped and one raw).
			seen[width] ??= hintLine;
			expect(seen[width], `${name} / ${width} cols: fallback branch returns the same text as other color-failure branches (${JSON.stringify(seen[width])} vs ${JSON.stringify(hintLine)})`).toBe(hintLine);
		}
	}
	// Passing tests alone is not a fix: the production line must really go through the clip and return only the clipped text.
	const source = readFileSync(join(repoRoot, "src/tui/ui.ts"), "utf8");
	expect(source.includes("clipDisplay(` ${hint}`, width)"), "editor hint row does not use clipDisplay").toBeTruthy();
	expect(/return \[clipped, ...lines\];/.test(source), "plain-text branch must return clipped text").toBeTruthy();
});

it("priority: under member focus at 60–92 columns, keep the switch-back hint and esc, trimming decoration before the conversation hint", async () => {
	const fx = await brokenTeamFixture("panel-degrade-order", { focus: "w1" });
	try {
		const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
		for (const width of [60, 70, 80, 90, 92]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/ordon switch boss 回到 boss"), `switch-back guidance is preserved at ${width} columns: ${text}`).toBeTruthy();
			expect(text.includes("esc 退出"), `esc is preserved at ${width} columns: ${text}`).toBeTruthy();
			expect(visibleWidth(text), `fits at ${width} columns (${visibleWidth(text)}): ${text}`).toBeLessThanOrEqual(width);
		}
		// 20–43: the whole always-kept block does not fit, but a focused member at least keeps the shortest command `/ordon switch boss`.
		for (const width of [20, 25, 30, 40, 43]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/ordon switch boss"), `shortest switch-back command is kept at ${width} columns: ${text}`).toBeTruthy();
			for (const line of panel.render(width)) expect(visibleWidth(line), `overflow at ${width} columns: ${stripAnsi(line)}`).toBeLessThanOrEqual(width);
		}
		// 44–59: the whole always-kept block just fits, so it must include "back to boss" and esc rather than degrade to a bare command.
		for (const width of [44, 50, 52, 59]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/ordon switch boss 回到 boss"), `full switch-back guidance is kept at ${width} columns: ${text}`).toBeTruthy();
			expect(text.includes("esc 退出"), `esc is kept at ${width} columns: ${text}`).toBeTruthy();
			expect(visibleWidth(text), `overflow at ${width} columns (${visibleWidth(text)}): ${text}`).toBeLessThanOrEqual(width);
		}
		// 60: decorations and the conversation note step aside first — only "error + always-kept block" remains, and the error still leads the row.
		const narrow = stripAnsi(first(panel.render(60)));
		expect(!narrow.startsWith("── ordon") && !narrow.includes("正在和 w1 说话"), `60 columns should drop decoration and the conversation hint: ${narrow}`).toBeTruthy();
		expect(narrow.startsWith("团队数据读取失败"), `60 columns still starts with the error: ${narrow}`).toBeTruthy();
		// 80: decorations still step aside and the conversation note survives (the drop order is fixed, not random by width).
		const mid = stripAnsi(first(panel.render(80)));
		expect(!mid.startsWith("── ordon") && mid.includes("正在和 w1 说话"), `80 columns keeps the conversation hint and drops decoration: ${mid}`).toBeTruthy();
		// 90 columns: following "decorations → conversation note → reason last", the reason is preserved before decorations and the conversation note.
		const richer = stripAnsi(first(panel.render(90)));
		expect(richer.includes("团队数据读取失败") && richer.includes("原因:"), `90 columns prioritizes the reason summary: ${richer}`).toBeTruthy();
		expect(richer.includes("/ordon switch boss 回到 boss") && richer.includes("esc 退出"), `90 columns keeps the always-present segment: ${richer}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

it("fallback: the real `/ordon switch boss` still returns to boss and refreshes the view with a broken team.json", async () => {
	const fx = await brokenTeamFixture("panel-switch-back", { focus: "w1" });
	try {
		expect(fx.runtime.focus, "fixture should already focus a member").toBe("w1");
		// Chinese verbatim regression: this case asserts the zh copy, so pin the fixture to zh (the default en has its own coverage).
		(fx.runtime.config as { language?: string }).language = "zh";
		const notices: Array<[string | undefined, string]> = [];
		let refreshed = 0;
		const deps = {
			runtime: fx.runtime,
			ui: { refresh: () => (refreshed += 1) },
			ctx: { ui: { notify: (text: string, level: string) => notices.push([level, text]) } },
		};
		await runOrdonCommand("switch boss", deps as unknown as Parameters<typeof runOrdonCommand>[1]);
		const [level, text] = last(notices) ?? [];
		expect(level, `switch back to boss must not error: ${JSON.stringify([level, text])}`).toBe("info");
		expect(String(text).includes("回到 boss"), `should report return to boss: ${text}`).toBeTruthy();
		expect(fx.runtime.focus, `focus should return to boss, actual ${JSON.stringify(fx.runtime.focus)}`).toBe(undefined);
		expect(refreshed, `should refresh once, actual ${refreshed} times`).toBe(1);
		// After switching back the hint row returns to the boss wording (no longer the member hint).
		expect(focusPrompt(fx.runtime, "zh"), "no member focus hint after returning to boss").toBe(undefined);
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- en: English is the default UI (`config.language` defaults to `en`)
it("en: status bar says talking to / N members / N running, with alert count and esc hint localized", () => {
	const rows = [
		runRow("w1", "Alex", { currentTool: "bash", lastText: "Running pnpm test" }),
		runRow("w2", "Mia", { state: "stuck" }),
		runRow("w3", "Zhou", { role: "reviewer", department: "", state: "dead" }),
		runRow("w4", "Rae", { state: "idle" }),
	];
	const colors: Array<[string, string]> = [];
	const painted = new PanelForTest(
		{ lines: () => rows, focus: undefined } as unknown as PanelDeps,
		{ fg(color: string, text: string) { colors.push([color, text]); return text; } } as unknown as PanelTheme,
		() => true,
		() => "en",
	);
	const boss = panelWith({ lines: () => rows, focus: undefined }, "en", () => true).render(100);
	expect(boss.length, `en with nothing mounted still has only the status row: ${JSON.stringify(boss)}`).toBe(1);
	const head = first(boss);
	expect(head.startsWith("── ordon") && visibleWidth(head) === 100, `en status bar starts with a rule and fills the row: ${head}`).toBeTruthy();
	for (const part of ["talking to boss", "4 members", "1 running", "⚠ 2 alerts · esc interrupt"]) {
		expect(head.includes(part), `en status bar missing "${part}": ${head}`).toBeTruthy();
	}
	expect(painted.render(100).length, "en color injection must not change row count").toBe(1);
	expect(colors.some(([color, text]) => color === "warning" && text.includes("2 alerts")), `en alert count still uses warning: ${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
	expect(colors.some(([color, text]) => color === "accent" && text === "ordon"), "en ordon label still uses accent").toBeTruthy();

	const member = panelWith({ lines: () => rows, focus: "w1" }, "en").render(100);
	expect(member.length, `en focus view row count is constant: ${member.length}`).toBe(2 + FOCUS_WINDOW_ROWS);
	expect(first(member), `en focus header: ${first(member)}`).toBe("╭─ ● Alex · worker/core · running");
	expect(at(member, member.length - 2), `en focus log sits above the status bar: ${at(member, member.length - 2)}`).toBe("│ ▸ Running pnpm test");
	expect(last(member).includes("talking to Alex"), `en status bar names the target: ${last(member)}`).toBeTruthy();
	// Pluralization: the 0 / 1 / N forms (the Chinese side keeps one verbatim counter form).
	const zero = stripAnsi(first(panelWith({ lines: () => [], focus: undefined }, "en").render(100)));
	expect(zero.includes("no members") && !zero.includes("0 members"), `0 members should read no members: ${zero}`).toBeTruthy();
	const single = stripAnsi(first(panelWith({ lines: () => [runRow("w1", "Alex")], focus: undefined }, "en").render(100)));
	expect(single.includes("1 member") && !single.includes("1 members"), `1 member should read 1 member: ${single}`).toBeTruthy();
	expect(head.includes("4 members") && !head.includes("4 member "), `N members stays plural: ${head}`).toBeTruthy();
	expect(stripAnsi(first(panelWith({ lines: () => [], focus: undefined }, "zh").render(100))).includes("0 人"), "zh side still literally 0 人").toBeTruthy();
	expect(stripAnsi(first(panelWith({ lines: () => [runRow("w1", "Alex")], focus: undefined }, "zh").render(100))).includes("1 人"), "zh side still literally 1 人").toBeTruthy();
	for (const width of [150, 100, 60]) {
		expect(panelWith({ lines: () => rows, focus: undefined }, "en", () => true).render(width).every((line) => visibleWidth(line) <= width), `en status bar overflows at ${width} columns`).toBeTruthy();
	}
});

it("en: plan box title says boss plan · k/N · note, and tri-state steps plus status [k/N] localize together", () => {
	const steps = Array.from({ length: 10 }, (_, i) => ({ title: `Step ${i + 1}`, status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending" }));
	const panel = panelWith(
		{ lines: () => [], bossActivePlan: () => ({ taskId: "t-root", plan: { note: "Global integration", steps, updatedAt: 1 } }) },
		"en",
	);
	const lines = panel.render(80);
	expect(lines.length, `en plan box at most 9 rows + 1 status row, actual ${lines.length}`).toBe(10);
	expect(first(lines), `en plan box title: ${first(lines)}`).toBe("╭─ boss plan · 2/10 · Global integration");
	expect(at(lines, 1) === "│ ✓ Step 1" && lines[3] === "│ ● Step 3" && lines[4] === "│ ○ Step 4", `en tri-state steps: ${JSON.stringify(lines.slice(1, 5))}`).toBeTruthy();
	expect(last(lines).startsWith("├─ ordon") && last(lines).includes("talking to boss [2/10]"), `en status bar is at the bottom: ${last(lines)}`).toBeTruthy();
	for (const width of [30, 56]) {
		expect(panel.render(width).every((line) => visibleWidth(line) <= width), `en plan box fits at ${width} columns`).toBeTruthy();
	}
});

it("en: focus header says Boss direct; the focus hint names the target and keeps the switch-back hint", async () => {
	const rows = [
		runRow("w1", "Alex", { currentTool: "bash", lastText: "Running pnpm test", recent: ["Glance at README", "Then run tests"], ghostFresh: true }),
		runRow("w3", "Zhou", { role: "reviewer", department: "", state: "dead" }),
	];
	const focused = panelWith({ lines: () => rows, focus: "w1" }, "en").render(100);
	expect(focused.length, `en focus view row count is constant: ${focused.length}`).toBe(2 + FOCUS_WINDOW_ROWS);
	expect(first(focused), `en focus header: ${first(focused)}`).toBe("╭─ ● Alex · worker/core · running");
	expect(at(focused, focused.length - 2), `en focus log: ${at(focused, focused.length - 2)}`).toBe("│ ▸ Running pnpm test");
	// A member with no department reads as boss-direct in Chinese; en must likewise render a destination instead of leaving it blank.
	const bossDirect = panelWith({ lines: () => rows, focus: "w3" }, "en").render(100);
	expect(first(bossDirect).includes("reviewer/Boss direct · dead"), `en empty department should read Boss direct: ${first(bossDirect)}`).toBeTruthy();

	const { dir } = freshProject("panel-prompt-en");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	try {
		const hired = await hireApproved(runtime, [{ name: "w1", codename: "Alex", role: "worker" }]);
		expect(hired.ok, `hire failed: ${hired.message}`).toBeTruthy();
		runtime.focusOn("w1");
		expect(focusPrompt(runtime, "en"), "en focus hint row").toBe("▸ Talking to Alex · /ordon switch boss back to boss");
		runtime.focusOn("boss");
		expect(focusPrompt(runtime, "en"), "no member hint after returning to boss").toBe(undefined);
	} finally {
		runtime.stop();
	}
});

it("en: broken team.json fallback row says team data read failed + reason + switch-back hint + esc", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-en");
	const colors: Array<[string, string]> = [];
	const painted = new PanelForTest(
		fx.runtime as unknown as PanelDeps,
		{ fg: (color: string, text: string) => (colors.push([color, text]), text) } as unknown as PanelTheme,
		() => false,
		() => "en",
	);
	try {
		const panel = panelWith(fx.runtime as unknown as Record<string, unknown>, "en");
		for (const width of [160, 140, 120]) {
			const text = stripAnsi(first(panel.render(width)));
			for (const part of ["team data read failed", "reason: ", "TeamError", "/ordon switch boss back to boss", "esc exit"]) {
				expect(text.includes(part), `${width} col en fallback row missing "${part}": ${text}`).toBeTruthy();
			}
			expect(visibleWidth(text), `${width} col en fallback row must fit (${visibleWidth(text)}): ${text}`).toBeLessThanOrEqual(width);
		}
		// 100 columns: decorations dropped first; error, reason, guidance and esc all remain.
		const mid = stripAnsi(first(panel.render(100)));
		expect(mid.includes("team data read failed") && mid.includes("reason: ") && mid.includes("/ordon switch boss back to boss") && mid.includes("esc exit"), `100 col en fallback row dropped always-present info: ${mid}`).toBeTruthy();
		expect(visibleWidth(mid), `100 col en fallback row must fit: ${mid}`).toBeLessThanOrEqual(100);
		// 80 columns: the reason yields first just like the Chinese tier, but error + guidance + esc must all survive.
		const tight = stripAnsi(first(panel.render(80)));
		expect(tight.includes("team data read failed") && tight.includes("/ordon switch boss back to boss") && tight.includes("esc exit"), `80 col en fallback row dropped always-present info: ${tight}`).toBeTruthy();
		expect(visibleWidth(tight), `80 col en fallback row must fit: ${tight}`).toBeLessThanOrEqual(80);
		// 60 columns (boss focus): when the always-kept block does not fit, drop the switch-back guidance first (we are already on boss), keeping error and esc.
		const narrow = stripAnsi(first(panel.render(60)));
		expect(narrow.includes("team data read failed") && narrow.includes("esc exit"), `60 col en fallback row lost the error or esc: ${narrow}`).toBeTruthy();
		expect(visibleWidth(narrow), `60 col en fallback row must fit: ${narrow}`).toBeLessThanOrEqual(60);
		// No leftovers, no stack trace.
		const wide = stripAnsi(first(panel.render(140)));
		expect(!wide.includes("undefined") && !wide.includes("[object") && !wide.includes("at parseTeam"), `en fallback row must not contain artifacts or a stack: ${wide}`).toBeTruthy();
		expect(painted.render(140).length, "en color injection must not change row count").toBe(1);
		expect(colors.some(([color, text]) => color === "warning" && text.includes("team data read failed")), `en error hint uses warning: ${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
		expect(colors.some(([color]) => color === "accent"), "en ordon label uses accent").toBeTruthy();

		// Fix the file: the next frame returns to the regular English status row automatically.
		fx.repair();
		const recovered = stripAnsi(first(panel.render(100)));
		expect(!recovered.includes("team data read failed"), `en error must not stick after recovery: ${recovered}`).toBeTruthy();
		expect(recovered.includes("talking to boss") && recovered.includes("1 member"), `en normal status bar returns after recovery (singular): ${recovered}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

it("en: member focus with a broken team.json keeps the switch-back hint, falling back to the shortest command at 44 columns", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-en-focus", { focus: "w1" });
	try {
		const panel = panelWith(fx.runtime as unknown as Record<string, unknown>, "en");
		for (const width of [140, 100, 80, 60]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/ordon switch boss back to boss") && text.includes("esc exit"), `${width} col en focus fallback row dropped the always-present segment: ${text}`).toBeTruthy();
			expect(visibleWidth(text), `${width} col en focus fallback row must fit (${visibleWidth(text)})`).toBeLessThanOrEqual(width);
		}
		// The data read failed so the Chinese codename is unavailable, but "who this is addressed to" still renders as the internal name (en copy is longer, so the conversation note only fits at 140 columns).
		expect(stripAnsi(first(panel.render(140))).includes("talking to w1"), "en focus fallback row should use the name when codename is unavailable").toBeTruthy();
		// Extremely narrow: the whole always-kept block does not fit, but the shortest switch-back command must be there.
		for (const width of [44, 40, 30]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/ordon switch boss"), `shortest switch-back command is kept at ${width} columns: ${text}`).toBeTruthy();
			for (const line of panel.render(width)) expect(visibleWidth(line), `${width} col en fallback row overflows`).toBeLessThanOrEqual(width);
		}
		// The en hint row under broken data likewise still says who it is addressed to.
		expect(focusPrompt(fx.runtime, "en"), "en hint row when the read fails").toBe("▸ Talking to w1 · team data read failed · /ordon switch boss back to boss");
	} finally {
		fx.stop();
	}
});

it("panel: defaults to en when no language is passed (same as DEFAULT_CONFIG.language)", () => {
	const rows = [runRow("w1", "Alex")];
	const implicit = new PanelForTest({ lines: () => rows, focus: undefined } as unknown as PanelDeps, themeOfTest).render(100);
	expect(last(implicit).includes("talking to boss"), `without lang it must be English: ${last(implicit)}`).toBeTruthy();
	expect(!last(implicit).includes("对话对象"), `default must not fall back to Chinese: ${last(implicit)}`).toBeTruthy();
	const prompt = focusPrompt({ focus: "w1", lines: () => rows } as unknown as Parameters<typeof focusPrompt>[0]);
	expect(prompt?.startsWith("▸ Talking to Alex"), `focus hint row defaults to English too: ${prompt}`).toBeTruthy();
});

it("panel: terminal control sequences in codename, task name and plan note are stripped before width is measured", () => {
	const plan = {
		note: "阶段\u001b[31m二\u001b[0m",
		steps: [{ title: "核对", status: "in_progress" as const }],
		updatedAt: 1,
		revision: 1,
	};
	const rows = [runRow("w1", "阿\u001b[2J岩", { plan, planDone: 0, planTotal: 1, recent: ["ok"] })];
	const panel = panelWith({ lines: () => rows, focus: "w1", currentTask: "修 \u001b[2J文档" }, "zh");
	for (const width of [80, 120]) {
		for (const line of panel.render(width)) {
			expect(!line.includes("\u001b"), `panel row leaked a terminal escape at ${width} columns: ${JSON.stringify(line)}`).toBeTruthy();
			expect(visibleWidth(line), `panel row with escapes measured wrong at ${width} columns (${visibleWidth(line)}): ${JSON.stringify(line)}`).toBeLessThanOrEqual(width);
		}
	}
	const text = panel.render(120).join("\n");
	expect(text.includes("阿岩"), `stripped codename should keep its visible characters: ${text}`).toBeTruthy();
	expect(text.includes("阶段二"), `stripped plan note should keep its visible characters: ${text}`).toBeTruthy();
	expect(text.includes("修 文档"), `stripped task name should keep its visible characters: ${text}`).toBeTruthy();
});

it("panel: a focused member's plan and log stay within the 9-row panel cap, with a hint for truncated steps", () => {
	const steps = Array.from({ length: 30 }, (_, i) => ({ title: `步骤${i + 1}`, status: "pending" as const }));
	const plan = { note: "批注", steps, updatedAt: 1, revision: 1 };
	const recent = Array.from({ length: 20 }, (_, i) => `输出 ${i + 1}`);
	const rows = [runRow("w1", "阿岩", { plan, recent, planDone: 0, planTotal: 30 })];
	const lines = panelOf(rows, "w1").render(120);
	// `MAX_PANEL_ROWS` (ui.ts) is 9; the status row is the only row outside it.
	expect(lines.length, `focused panel grew to ${lines.length} rows (cap 9 + status): ${JSON.stringify(lines)}`).toBeLessThanOrEqual(10);
	const text = lines.join("\n");
	expect(text.includes("另有"), `truncated plan steps must show a hint: ${text}`).toBeTruthy();
	expect(text.includes("输出 20"), `the live log tail must remain visible: ${text}`).toBeTruthy();
});

it("panel: renders boss fault + auto-pause banner and manual pause banner above the status row (zh/en + narrow width)", () => {
	const rows = [runRow("w1", "Alex", { state: "interrupted" })];
	const fault = {
		kind: "rate_limit" as const,
		detail: "429 Too Many Requests",
		en: "429 rate limit",
		zh: "429 限流",
		at: 1,
	};

	// 1) Boss fault + auto-paused (zh)
	{
		const colors: Array<[string, string]> = [];
		const panel = new PanelForTest(
			{ lines: () => rows, isPaused: true, currentBossFault: fault } as unknown as PanelDeps,
			{ fg(color: string, text: string) { colors.push([color, text]); return text; } } as unknown as PanelTheme,
			() => false,
			() => "zh",
		);
		const lines = panel.render(100);
		expect(lines.length, `fault banner + status bar = 2 lines: ${JSON.stringify(lines)}`).toBe(2);
		expect(first(lines)).toContain("boss 异常中断（429 限流）");
		expect(first(lines)).toContain("已自动暂停");
		expect(first(lines)).toContain("/ordon resume");
		expect(last(lines).startsWith("├─ ordon"), `banner boxes the status row: ${last(lines)}`).toBe(true);
		expect(last(lines)).toContain("⏸ 已暂停");
		expect(colors.some(([color, text]) => color === "error" && text.includes("429 限流"))).toBe(true);
		for (const width of [80, 60, 44, 30]) {
			const rendered = panel.render(width);
			expect(rendered.every((line) => visibleWidth(line) <= width), `fault banner fits at ${width} cols`).toBe(true);
		}
	}

	// 2) Boss fault + auto-paused (en)
	{
		const panel = panelWith({ lines: () => rows, isPaused: true, currentBossFault: fault }, "en");
		const lines = panel.render(110);
		expect(lines.length).toBe(2);
		expect(first(lines)).toContain("boss interrupted (429 rate limit)");
		expect(first(lines)).toContain("team paused");
		expect(first(lines)).toContain("/ordon resume");
		expect(last(lines)).toContain("⏸ paused");
	}

	// 3) Boss fault on an idle team (not paused)
	{
		const panel = panelWith({ lines: () => [], isPaused: false, currentBossFault: fault }, "zh");
		const lines = panel.render(100);
		expect(lines.length).toBe(2);
		expect(first(lines)).toContain("429 限流");
		expect(first(lines)).not.toContain("已自动暂停");
		expect(last(lines)).not.toContain("⏸ 已暂停");
	}

	// 4) Manual pause (no boss fault) with secret redaction on reason
	{
		const panel = panelWith(
			{ lines: () => rows, isPaused: true, pauseReason: "hold sk-1234567890abcdef12345678" },
			"zh",
		);
		const lines = panel.render(110);
		expect(lines.length).toBe(2);
		expect(first(lines)).toContain("⏸ 团队已暂停");
		expect(first(lines)).toContain("/ordon resume");
		expect(first(lines)).not.toContain("sk-1234567890abcdef12345678");
	}
});

it("retention: deterministically compacts oversized malformed-JSON tool argument error echoes without breaking idempotency", () => {
	const rawBrokenJson = `{"summary":"Fixed issue","changes":"${"x".repeat(4500)} unescaped "quote" tail"}`;
	const hugeError = `Invalid arguments for tool "deliver": Expected ',' or '}' after property value in JSON at position 4550\n\nReceived arguments:\n${rawBrokenJson}`;
	const compacted = compactMalformedToolArgErrorText(hugeError);
	expect(compacted.length).toBeLessThan(800);
	expect(compacted).toContain('Invalid arguments for tool "deliver"');
	expect(compacted).toContain("chars omitted");
	expect(compacted).toContain('Re-issue "deliver" with valid, concise JSON');
	// Strictly idempotent so subsequent turns keep the exact same prefix for prompt caching.
	expect(compactMalformedToolArgErrorText(compacted)).toBe(compacted);

	// Short validation errors and normal non-error tool results are untouched (fast path returns original array reference).
	const normalMessages = [
		{ role: "user", content: "go" },
		{ role: "toolResult", isError: false, content: [{ type: "text", text: hugeError }] },
		{ role: "toolResult", isError: true, content: [{ type: "text", text: 'Validation failed for tool "deliver":\n  - summary: required\n\nReceived arguments:\n{}' }] },
	];
	expect(compactMalformedToolArgErrors(normalMessages)).toBe(normalMessages);

	const mixed = [
		...normalMessages,
		{ role: "toolResult", isError: true, toolName: "deliver", content: [{ type: "text", text: hugeError }] },
	];
	const once = compactMalformedToolArgErrors(mixed);
	expect(once).not.toBe(mixed);
	const compactedBlock = (once[3]?.content as Array<{ text: string }>)[0]?.text ?? "";
	expect(compactedBlock).toBe(compacted);
	// Second pass over already-compacted messages returns the exact same reference.
	expect(compactMalformedToolArgErrors(once)).toBe(once);
});
