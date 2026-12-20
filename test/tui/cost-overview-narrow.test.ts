import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { buildCostSnapshot, renderCostView } from "../../src/tui/cost/index.ts";
import type { CostSnapshotInput, CostViewState } from "../../src/tui/cost/index.ts";
import { createPalette } from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";

const fakeTheme: ViewThemeLike = {
	appearance: "dark",
	getColorMode: () => "truecolor",
	getFgAnsi: () => "\x1b[38;2;230;235;245m",
};

function hugeSnapshot(tokens: number): CostSnapshotInput {
	const t0 = 1_760_000_000_000;
	const usage = { input: 1000, output: 500, cacheRead: tokens - 1500, cacheWrite: 0, total: tokens };
	return {
		now: t0 + 30_000,
		boss: { usage, cost: 5 },
		members: [
			{
				who: "Lin(w1)",
				name: "w1",
				role: "worker",
				hiredAt: t0,
				tokens,
				cost: 0.05,
				usage,
				model: "magpie/opendesign/deepseek-v4",
			},
		],
		metrics: [],
		traces: [],
	};
}

it("cost overview ranking keeps the right border intact at 20 columns with huge token counts", () => {
	// 123,456,789 exercises `123.5M tok`; the billion-scale case exercises the 11-column `123.46B tok` text.
	for (const tokens of [123_456_789, 123_456_789_012]) {
		const snap = buildCostSnapshot(hugeSnapshot(tokens));
		for (const ascii of [false, true]) {
			const palette = createPalette(fakeTheme, ascii);
			for (const lang of ["en", "zh"] as const) {
				for (const h of [20, 24]) {
					const state: CostViewState = {
						tab: "overview",
						sortKey: "total",
						cursor: 0,
						scroll: 0,
						detailScroll: 0,
						showHelp: false,
					};
					const lines = renderCostView(snap, state, 20, h, palette, undefined, lang);
					expect(lines.length, `line count at 20x${h}`).toBe(h);
					const plain = lines.map((line) => stripTerminalSequences(line));
					const leftEdges = ascii ? "|+" : "│╭╰";
					const rightEdges = ascii ? "|+" : "│╮╯";
					for (let row = 0; row < lines.length; row++) {
						const line = plain[row]!;
						expect(visibleWidth(lines[row]!), `line width at 20x${h} row ${row} (${lang}, ascii=${ascii})`).toBe(20);
						if (leftEdges.includes(line[0] ?? "")) {
							expect(
								rightEdges.includes(line.at(-1) ?? ""),
								`right border overwritten at row ${row} (tokens=${tokens}, ${lang}, ascii=${ascii}): ${line}`,
							).toBe(true);
						}
					}
					const tokRows = plain.filter((line) => line.includes(" tok") && leftEdges.includes(line[0] ?? ""));
					expect(tokRows.length, `token ranking rows at 20x${h}`).toBeGreaterThanOrEqual(2);
					for (const line of tokRows) {
						// Content must stay inside the inner width; the column next to the right border stays padding.
						expect(
							/ [│|]$/.test(line),
							`ranking row spills into border padding (tokens=${tokens}, ${lang}, ascii=${ascii}): ${line}`,
						).toBe(true);
					}
				}
			}
		}
	}
});
