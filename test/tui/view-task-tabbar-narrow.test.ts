/**
 * Regression for wave4 TUI finding Z3: the tasks pane tab bar must degrade gracefully on narrow terminals.
 * Previously the bare `[1]`–`[5]` variant (19 cols) was still chosen when `innerW` was smaller (20–26 col
 * terminals), so the draw loop clipped tabs mid-label or dropped them and the active tab could vanish.
 * Now the bar uses compact variants (`[1][2][3][4][5]` = 15 cols, `1 2 3 4 5` = 9 cols) and, when even that
 * does not fit, windows the tabs around the active one; a tab is only drawn when its full label fits and the
 * active tab always stays visible.
 */

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { buildViewSnapshot, computeLayout, createPalette, renderViewLines, ViewFeed } from "../../src/tui/view/index.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, type RenderState } from "./_view-helpers.js";

function renderTasks(width: number, height: number, state: Partial<RenderState>): string[] {
	const source = makeSnapshotSource(makeTeamFixture(1, 2));
	const snap = buildViewSnapshot(source, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });
	const layout = computeLayout(snap, width, height, { page: 0, scrollY: 0, timelineMode: "compact" });
	const palette = createPalette(fakeTheme("dark"), false, undefined);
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
		...state,
	};
	return renderViewLines(snap, layout, palette, dev<RenderState>(full));
}

/** Assert the tab row exists, fully shows `expectedLabels`, contains no truncation marker, and highlights the active label. */
function expectTabRow(lines: string[], expectedLabels: string, activeLabel: string): void {
	const raw = lines.find((line) => stripTerminalSequences(line).includes(expectedLabels));
	expect(raw, `tab row must fully show the complete labels ${JSON.stringify(expectedLabels)}:\n${lines.map((l) => stripTerminalSequences(l)).join("\n")}`).toBeDefined();
	const stripped = stripTerminalSequences(raw!);
	expect(stripped, "no tab may be truncated with an ellipsis").not.toContain("…");
	// The active tab is inverse-styled; the first text drawn after the inverse marker must be the active label.
	const inverseAt = raw!.indexOf("\x1b[7m");
	expect(inverseAt, "the active tab must carry the inverse highlight").toBeGreaterThanOrEqual(0);
	const afterInverse = stripTerminalSequences(raw!.slice(inverseAt));
	expect(afterInverse.startsWith(activeLabel), `the highlighted tab must be the active one (${activeLabel}): ${JSON.stringify(afterInverse)}`).toBe(true);
}

it("view/tasks tab bar: 23-26 col terminals use the bracket-compact [1][2][3][4][5] variant and keep the active tab visible", () => {
	for (const width of [23, 24, 25, 26]) {
		const lines = renderTasks(width, 24, { tasksOpen: true, tasksTab: "workflows", tasksCursor: 0 });
		expectTabRow(lines, "[1][2][3][4][5]", "[5]");
		for (const line of lines) expect(visibleWidth(line), `row width must stay ${width} at W=${width}`).toBe(width);
	}
	// The active inflight tab is highlighted in the same compact variant.
	expectTabRow(renderTasks(25, 24, { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0 }), "[1][2][3][4][5]", "[1]");
});

it("view/tasks tab bar: 17-22 col terminals use the count-only 1 2 3 4 5 variant with the active tab highlighted", () => {
	for (const width of [17, 19, 20, 21, 22]) {
		const lines = renderTasks(width, 24, { tasksOpen: true, tasksTab: "workflows", tasksCursor: 0 });
		expectTabRow(lines, "1 2 3 4 5", "5");
	}
	for (const width of [20, 22]) {
		const lines = renderTasks(width, 24, { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0 });
		expectTabRow(lines, "1 2 3 4 5", "1");
	}
});

it("view/tasks tab bar: no narrow width clips a tab mid-label or loses the active tab", () => {
	for (let width = 20; width <= 40; width += 1) {
		const lines = renderTasks(width, 24, { tasksOpen: true, tasksTab: "workflows", tasksCursor: 0 });
		for (const line of lines) expect(visibleWidth(line), `row width must stay ${width}`).toBe(width);
		const tabRow = lines.find((line) => line.includes("\x1b[7m"));
		expect(tabRow, `W=${width}: the active workflows tab must stay visible`).toBeDefined();
		const strippedTabRow = stripTerminalSequences(tabRow!);
		expect(strippedTabRow, `W=${width}: the active workflows tab label is present`).toContain("5");
		expect(strippedTabRow, `W=${width}: no tab label may be clipped with an ellipsis`).not.toContain("…");
		expect(rawHasInverseBefore(tabRow!, "5"), `W=${width}: the active tab must stay highlighted`).toBe(true);
	}
});

/** True when the text right after the inverse-style marker (ignoring ANSI) is the active tab label (plain or bracketed). */
function rawHasInverseBefore(row: string, label: string): boolean {
	const at = row.indexOf("\x1b[7m");
	if (at < 0) return false;
	const after = stripTerminalSequences(row.slice(at));
	return after.startsWith(label) || after.startsWith(`[${label}]`);
}
