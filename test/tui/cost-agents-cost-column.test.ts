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

/** Three members plus boss, cost fixed at 0.42 -> `fmtUsd` prints `$0.4200` (7 columns, exactly the minimum width for full legibility). */
function snapshotInput(): CostSnapshotInput {
	return {
		now: 1_760_000_120_000,
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.42 },
		members: [
			{
				who: "阿岩(w1)",
				name: "w1",
				role: "worker",
				tokens: 1100,
				cost: 0.42,
				usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
				model: "stub/fast-worker",
			},
			{
				who: "周审(r1)",
				name: "r1",
				role: "reviewer",
				tokens: 900,
				cost: 0.42,
				usage: { input: 100, output: 300, cacheRead: 500, cacheWrite: 0, total: 900 },
				model: "stub/deep-reviewer",
			},
			{
				who: "老周(w2)",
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
	return renderCostView(buildCostSnapshot(snapshotInput()), agentsState, width, height, palette, undefined, "zh").map((line) =>
		stripTerminalSequences(line),
	);
}

const COST_HEADER = "成员明细与模型分布";
const NAMES = ["阿岩", "周审", "老周"] as const;

it("cost/agents 费用列：100/101/105/110/140 列下「费用」表头与美元金额完整显示", () => {
	for (const width of [100, 101, 105, 110, 140]) {
		const lines = plainLines(width);
		const header = lines.find((line) => line.includes(COST_HEADER));
		expect(header, `${width} 列应画出成员表表头`).toBeDefined();
		expect(header!.includes("费用"), `${width} 列「费用」表头不得被裁掉：${header}`).toBe(true);
		expect(header!.includes("费…"), `${width} 列「费用」表头不得被省略号截断：${header}`).toBe(false);

		// The member column shows de-identified short names (`fitAgentLabel`); select the three data rows by those short names here.
		const dataRows = lines.filter((line) => NAMES.some((name) => line.includes(name) && !line.includes(COST_HEADER)));
		expect(dataRows.length, `${width} 列应画出三名成员行`).toBeGreaterThanOrEqual(3);
		for (const row of dataRows) {
			expect(row.includes("$0.4200"), `${width} 列金额应完整可辨，实际行：${row}`).toBe(true);
			expect(row.includes("$0…") || row.includes("$0.4…"), `${width} 列金额不得被截断：${row}`).toBe(false);
		}
	}
});

it("cost/agents 费用列：wide/mid 档切换阈值处（96/104/105/106）金额同样完整", () => {
	// 96..104 now land in the mid tier (previously 96/97 lost the whole column and 98..104 kept only 1..7 columns); wide starts at 105.
	for (const width of [96, 104, 105, 106]) {
		const lines = plainLines(width);
		const amounts = lines.filter((line) => NAMES.some((name) => line.includes(name)) && /\$0\.4200/.test(line));
		expect(amounts.length, `${width} 列三行成员金额都应完整`).toBeGreaterThanOrEqual(3);
		const header = lines.find((line) => line.includes(COST_HEADER));
		expect(header?.includes("费用"), `${width} 列「费用」表头应完整`).toBe(true);
	}
});

it("cost/agents 费用列：72～160 列全宽度扫描，窄/中/宽三档金额与表头都完整", () => {
	const failures: string[] = [];
	for (let width = 72; width <= 160; width++) {
		const lines = plainLines(width);
		const header = lines.find((line) => line.includes(COST_HEADER));
		if (!header?.includes("费用")) failures.push(`${width}:表头缺费用`);
		const amounts = lines.filter((line) => NAMES.some((name) => line.includes(name)) && /\$0\.4200/.test(line));
		if (amounts.length < 3) failures.push(`${width}:金额不全(${amounts.length})`);
	}
	expect(failures, `下列宽度费用列仍有裁切：${failures.join(" / ")}`).toEqual([]);
});
