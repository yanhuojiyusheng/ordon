import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { renderCostReport } from "../../src/workflow/metrics.ts";

const usage = (total: number) => ({ input: total, output: 100, cacheRead: 0, cacheWrite: 0, total });

// Chinese copy and codenames, spelled with escapes so this file stays free of literal CJK outside the fixtures.
const ZH_BOSS_LABEL = "boss(\u524d\u53f0)"; // `boss(front desk)` in zh
const ZH_TOTAL_LABEL = "\u5408\u8ba1"; // `Total` in zh
const ZH_CODENAME = "\u963f\u9752"; // a two-character Chinese codename (4 display columns)

/** Split a cost-report row into its first cell (the label/codename column) and the rest (`<n> tok ...`). */
function firstCell(line: string): { label: string; gap: number; rest: string } {
	const m = /^(.*?)(\s+)(\d+ tok .*)$/.exec(line);
	if (!m) throw new Error(`unexpected cost-report row: ${line}`);
	return { label: m[1]!, gap: m[2]!.length, rest: m[3]! };
}

/**
 * Regression: `/steward cost --plain` (also the non-interactive `/steward cost` fallback) padded its first column with
 * `String.prototype.padEnd`, i.e. by UTF-16 code units. A CJK character occupies 2 display columns, so a two-character
 * Chinese UI label or codename made that column 20–21 columns wide instead of 18 and drifted the `tok`/`$`/`cache`
 * columns 2–3 columns right — on exactly the rows a zh-language newcomer sees first.
 */
it("metrics: the zh cost report pads its first column by display width for CJK labels and codenames", () => {
	const lines = renderCostReport({
		lang: "zh",
		boss: { usage: usage(1200), cost: 0.123 },
		members: [
			{ who: ZH_CODENAME, tokens: 3400, cost: 0.5, usage: usage(3400) },
			{ who: "Alex", tokens: 2100, cost: 0.3, usage: usage(2100) },
		],
		metrics: [],
	});
	const cells = lines.map(firstCell);
	expect(cells.map((c) => c.label)).toEqual([ZH_BOSS_LABEL, ZH_CODENAME, "Alex", ZH_TOTAL_LABEL]);
	// Every first cell is padded to 18 display columns, plus the 1 separator space: the `tok` column lands on the same
	// screen column on every row (CJK labels, CJK codenames and ASCII alike).
	expect(cells.map((c) => visibleWidth(c.label) + c.gap)).toEqual([19, 19, 19, 19]);
	expect(cells.map((c) => c.rest)).toEqual([
		"1200 tok  $0.1230  cache 0%",
		"3400 tok  $0.5000  cache 0%",
		"2100 tok  $0.3000  cache 0%",
		"6700 tok  $0.9230  cache 0%",
	]);
});

it("metrics: the en cost report keeps its existing ASCII column layout", () => {
	const lines = renderCostReport({
		boss: { usage: usage(1200), cost: 0.123 },
		members: [{ who: "Rusty", tokens: 1100, cost: 0.015, usage: usage(1100), model: "stub/fast-worker" }],
		metrics: [],
	});
	expect(lines[0]).toBe("boss(front desk)   1200 tok  $0.1230  cache 0%");
	expect(lines[1]).toBe("Rusty              1100 tok  $0.0150  cache 0%  [stub/fast-worker]");
	expect(lines[2]).toBe("Total              2300 tok  $0.1380  cache 0%");
});
