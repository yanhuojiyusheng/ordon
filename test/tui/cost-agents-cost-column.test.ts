import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import * as costMod from "../../src/tui/cost/index.ts";
import type { CostSnapshotInput, CostViewState } from "../../src/tui/cost/index.ts";
import * as viewMod from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";

const { buildCostSnapshot, renderCostView } = costMod;
const { createPalette } = viewMod;

const fakeTheme: ViewThemeLike = {
	appearance: "dark",
	getColorMode: () => "truecolor",
	getFgAnsi: () => "\x1b[38;2;230;235;245m",
};

/** Three members plus boss, cost fixed at 0.42 -> unified `fmtUsd` prints `$0.420`. */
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
			{
				who: "Sam(r1)",
				name: "r1",
				role: "reviewer",
				tokens: 900,
				cost: 0.42,
				usage: { input: 100, output: 300, cacheRead: 500, cacheWrite: 0, total: 900 },
				model: "stub/deep-reviewer",
			},
			{
				who: "Bob(w2)",
				name: "w2",
				role: "worker",
				tokens: 800,
				cost: 0.42,
				usage: { input: 300, output: 200, cacheRead: 300, cacheWrite: 0, total: 800 },
				model: "stub/fast-worker",
			},
		],
		metrics: [],
		traces: [],
	};
}

const agentsState: CostViewState = {
	tab: "agents",
	sortKey: "cost",
	cursor: 0,
	scroll: 0,
	detailScroll: 0,
	showHelp: false,
};

function plainLines(width: number, height = 24): string[] {
	const palette = createPalette(fakeTheme, false);
	return renderCostView(buildCostSnapshot(snapshotInput()), agentsState, width, height, palette, undefined, "en").map((line) =>
		stripTerminalSequences(line),
	);
}

const COST_HEADER = "Members & activity (sort: Cost)";
const NAMES = ["Alex", "Sam", "Bob"] as const;

it("cost/agents cost column: the Cost header and dollar amounts render fully at widths 100/101/105/110/140", () => {
	for (const width of [100, 101, 105, 110, 140]) {
		const lines = plainLines(width);
		const titleLine = lines.find((line) => line.includes(COST_HEADER));
		expect(titleLine, `width ${width} should draw the member table title`).toBeDefined();
		const header = lines.find((line) => line.includes("Member") && line.includes("Cost"));
		expect(header, `width ${width} should draw the member table header`).toBeDefined();
		expect(header!.includes("Cost"), `width ${width} must not clip the Cost header: ${header}`).toBe(true);
		expect(header!.includes("Co…"), `width ${width} must not truncate the Cost header with an ellipsis: ${header}`).toBe(false);

		// The member column shows de-identified short names (`fitAgentLabel`); select the three data rows by those short names here.
		const dataRows = lines.filter((line) => NAMES.some((name) => line.includes(name) && !line.includes(COST_HEADER)));
		expect(dataRows.length, `width ${width} should draw all three member rows`).toBeGreaterThanOrEqual(3);
		for (const row of dataRows) {
			expect(row.includes("$0.420"), `width ${width} amount should be fully legible, actual row: ${row}`).toBe(true);
			expect(row.includes("$0…") || row.includes("$0.4…"), `width ${width} amount must not be truncated: ${row}`).toBe(false);
		}
	}
});

it("cost/agents cost column: amounts stay complete at the wide/mid switch thresholds (96/104/105/106)", () => {
	for (const width of [96, 104, 105, 106]) {
		const lines = plainLines(width);
		const amounts = lines.filter((line) => NAMES.some((name) => line.includes(name)) && /\$0\.420/.test(line));
		expect(amounts.length, `width ${width} should show complete amounts for all three member rows`).toBeGreaterThanOrEqual(3);
		const header = lines.find((line) => line.includes("Member") && line.includes("Cost"));
		expect(header?.includes("Cost"), `width ${width} should keep the Cost header complete`).toBe(true);
	}
});

it("cost/agents cost column: full 72-160 width scan keeps amounts and header complete across narrow/mid/wide tiers", () => {
	const failures: string[] = [];
	for (let width = 72; width <= 160; width++) {
		const lines = plainLines(width);
		const header = lines.find((line) => line.includes("Member") && line.includes("Cost"));
		if (!header?.includes("Cost")) failures.push(`${width}:missing Cost header`);
		const amounts = lines.filter((line) => NAMES.some((name) => line.includes(name)) && /\$0\.420/.test(line));
		if (amounts.length < 3) failures.push(`${width}:incomplete amounts (${amounts.length})`);
	}
	expect(failures, `the Cost column is still clipped at these widths: ${failures.join(" / ")}`).toEqual([]);
});
