/**
 * Regression for Zane wave-4 finding #1: the cost window's tab bar drew its right-hand mark
 * (clock window / "N trace records" / "no trace records") at `w - visibleWidth(rightMark) - 1` with only the
 * guard `w - tx >= 16`. When the mark is wider than the remaining space (`w - tx - 1`), its start column lands
 * left of `tx` and overwrites the last tab label (e.g. `6Tur1000 trace rec…` at 62/63/97/98 columns with
 * 1000 trace records).
 *
 * Invariant checked here: every tab label drawn on the tab-bar row stays intact, the right mark only appears when
 * it truly fits (`w - tx >= 16 && visibleWidth(mark) <= w - tx - 1`), and every row stays exactly `w` columns.
 */

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import * as costMod from "../../src/tui/cost/index.ts";
import type { CostSnapshotInput, CostViewState } from "../../src/tui/cost/index.ts";
import * as viewMod from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";
import type { TokenTraceRecord } from "../../src/workflow/token-trace.ts";

const { buildCostSnapshot, COST_TABS, renderCostView } = costMod;
const { createPalette } = viewMod;

function fakeTheme(): ViewThemeLike {
	return {
		appearance: "dark",
		getColorMode: () => "truecolor",
		getFgAnsi: () => "",
	} as unknown as ViewThemeLike;
}

/** 1000 valid side_usage traces: no turn traces, so the header mark is the plain "1000 trace records" label (18 cols). */
function makeSnapshotInput(count = 1000): CostSnapshotInput {
	const baseTs = 1_760_000_000_000;
	const traces: TokenTraceRecord[] = [];
	for (let i = 0; i < count; i++) {
		traces.push({
			version: 1,
			kind: "side_usage",
			ts: baseTs + i * 1_000,
			agent: { name: "w1", codename: "Alex", role: "worker", department: "core" },
			model: { provider: "stub", id: "fast-worker" },
			trigger: { kind: "task_assign", from: "boss" },
			action: { stopReason: "endTurn", textChars: 0, thinkingChars: 0, toolCalls: [] },
			usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, total: 120, cost: 0.001 },
			compression: { kind: "none" },
			durationMs: 500,
		});
	}
	return {
		now: baseTs + 3_600_000,
		boss: { usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, total: 700 }, cost: 0.03 },
		members: [
			{
				who: "Alex(w1)",
				name: "w1",
				role: "worker",
				department: "core",
				tokens: 120_000,
				cost: 1,
				usage: { input: 100_000, output: 20_000, cacheRead: 0, cacheWrite: 0, total: 120_000 },
				model: "stub/fast-worker",
			},
		],
		metrics: [],
		traces,
	};
}

type TabTier = "full" | "short" | "digit";
type Tab = (typeof COST_TABS)[number];

function tabText(tab: Tab, tier: TabTier, lang: "en" | "zh"): string {
	if (tier === "digit") return ` ${tab.num} `;
	if (tier === "full") return ` ${tab.num} ${tab.label[lang]} `;
	return ` ${tab.num}${tab.shortLabel[lang]} `;
}

function pickTier(w: number, lang: "en" | "zh"): { texts: string[]; fits: boolean } {
	for (const tier of ["full", "short", "digit"] as const) {
		const texts = COST_TABS.map((tab) => tabText(tab, tier, lang));
		const rowWidth = 1 + texts.reduce((sum, t) => sum + visibleWidth(t), 0) + texts.length;
		if (rowWidth <= w) return { texts, fits: true };
	}
	// Even the digit tier overflows: the bar windows around the active tab (not this regression's subject).
	return { texts: COST_TABS.map((tab) => tabText(tab, "digit", lang)), fits: false };
}

describe("cost tab bar right mark never overwrites tab labels", () => {
	const WIDTHS = [40, 50, 60, 61, 62, 63, 64, 70, 80, 90, 96, 97, 98, 99, 100, 110, 120];

	for (const lang of ["en", "zh"] as const) {
		it(`keeps every tab label intact and only draws the mark when it fits (${lang})`, () => {
			const snap = buildCostSnapshot(makeSnapshotInput(1000));
			expect(snap.hasTraces, "precondition: 1000 valid side_usage traces make hasTraces true").toBe(true);
			expect(snap.activity.hasTimeline, "precondition: no turn traces means hasTimeline is false").toBe(false);
			expect(snap.traceSummary.totals.records, "precondition: the mark reports 1000 records").toBe(1000);
			const mark = lang === "en" ? "1000 trace records" : "流水 1000 条";
			const markW = visibleWidth(mark);
			const palette = createPalette(fakeTheme(), false);
			const state: CostViewState = {
				tab: "turns",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			};

			for (const w of WIDTHS) {
				const lines = renderCostView(snap, state, w, 24, palette, undefined, lang);
				expect(lines.length, `line count must be 24 at width ${w}, actual ${lines.length}`).toBe(24);
				for (let row = 0; row < lines.length; row++) {
					const vw = visibleWidth(lines[row]!);
					expect(vw, `width ${w} row ${row} must be ${w} columns, actual ${vw}`).toBe(w);
				}

				const bar = stripTerminalSequences(lines[1]!);
				const { texts, fits } = pickTier(w, lang);
				// The tab bar is drawn frameless at column 1: one leading blank, then each tab label separated by one space.
				const prefix = ` ${texts.join(" ")} `;
				expect(
					bar.startsWith(prefix),
					`width ${w} (${lang}): the tab labels must be drawn intact, expected prefix ${JSON.stringify(prefix)}, actual row ${JSON.stringify(bar)}`,
				).toBe(true);

				// Columns consumed by the tabs plus their trailing gap: the mark may only start at or after this column.
				const tx = 1 + texts.reduce((sum, t) => sum + visibleWidth(t) + 1, 0);
				const avail = w - tx - 1;
				const expectMark = fits && w - tx >= 16 && markW <= avail;
				const markStart = bar.lastIndexOf(mark);
				if (expectMark) {
					expect(markStart, `width ${w}: the mark must be drawn when it fits`).toBeGreaterThanOrEqual(0);
					const markCol = visibleWidth(bar.slice(0, markStart));
					expect(markCol, `width ${w}: the mark must be right-aligned when it fits`).toBe(w - markW - 1);
					expect(
						bar.slice(prefix.length, markStart).trim(),
						`width ${w}: only blank padding may separate the tabs from the mark`,
					).toBe("");
				} else {
					expect(markStart, `width ${w}: the mark must be skipped when it does not fit (no room after tabs)`).toBe(-1);
					expect(bar.slice(prefix.length).trim(), `width ${w}: only blank padding may follow the tabs`).toBe("");
				}
			}
		});
	}
});
