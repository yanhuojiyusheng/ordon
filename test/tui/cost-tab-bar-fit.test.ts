import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import * as costMod from "../../src/tui/cost/index.ts";
import type { CostSnapshotInput, CostViewState } from "../../src/tui/cost/index.ts";
import * as viewMod from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";

const { buildCostSnapshot, renderCostView } = costMod;
const { COST_TABS } = costMod;
const { createPalette } = viewMod;

const fakeTheme: ViewThemeLike = {
	appearance: "dark",
	getColorMode: () => "truecolor",
	getFgAnsi: () => "\x1b[38;2;230;235;245m",
};

function snapshotInput(): CostSnapshotInput {
	return {
		now: 1_760_000_120_000,
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.42 },
		members: [
			{
				who: "Alex(w1)",
				name: "w1",
				role: "worker",
				tokens: 1100,
				cost: 0.42,
				usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
				model: "stub/fast-worker",
			},
		],
		metrics: [],
		traces: [],
	};
}

function tabBar(width: number, tab: CostViewState["tab"], lang: "en" | "zh" = "en"): { raw: string; plain: string } {
	const palette = createPalette(fakeTheme, false);
	const lines = renderCostView(
		buildCostSnapshot(snapshotInput()),
		{ tab, sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false },
		width,
		24,
		palette,
		undefined,
		lang,
	);
	const raw = lines[1]!;
	return { raw, plain: stripTerminalSequences(raw) };
}

it("cost view tab bar: every English tab stays visible without truncation from 46 to 85 columns", () => {
	// Red before the fix: a fixed `w < 66` compact cut left full labels clipped/omitted across 66-84 columns,
	// and switching to the clipped tab made the active highlight invisible.
	for (const active of COST_TABS) {
		for (const width of [46, 60, 66, 70, 74, 80, 81, 84, 85]) {
			const { raw, plain } = tabBar(width, active.key, "en");
			expect(visibleWidth(raw), `row 1 width at ${width} for ${active.key}`).toBe(width);
			expect(plain.includes("…"), `no clipped tab label at ${width} for ${active.key}: ${plain}`).toBe(false);
			for (const tab of COST_TABS) {
				const full = ` ${tab.num} ${tab.label.en} `;
				const short = ` ${tab.num}${tab.shortLabel.en} `;
				expect(
					plain.includes(full) || plain.includes(short),
					`tab ${tab.key} missing at ${width} for active ${active.key}: ${plain}`,
				).toBe(true);
			}
		}
	}
});

it("cost view tab bar: full labels return once the row is wide enough, short labels cover 66-84", () => {
	for (const tab of COST_TABS) {
		expect(tabBar(85, "overview", "en").plain.includes(` ${tab.num} ${tab.label.en} `), `85 cols shows full ${tab.key}`).toBe(true);
		expect(tabBar(66, "overview", "en").plain.includes(` ${tab.num}${tab.shortLabel.en} `), `66 cols shows short ${tab.key}`).toBe(true);
	}
	// Chinese full labels are narrower, so they fit earlier than the English ones.
	for (const tab of COST_TABS) {
		expect(tabBar(60, "overview", "zh").plain.includes(` ${tab.num} ${tab.label.zh} `), `60 cols shows zh full ${tab.key}`).toBe(true);
	}
});

it("cost view tab bar: the active tab remains on screen even below the digit-only threshold", () => {
	for (const active of COST_TABS) {
		for (const width of [20, 24]) {
			const { plain } = tabBar(width, active.key, "en");
			expect(plain.includes(` ${active.num} `), `active tab ${active.key} digit must stay visible at ${width}: ${plain}`).toBe(true);
		}
	}
});
