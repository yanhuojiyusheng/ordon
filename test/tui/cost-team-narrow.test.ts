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

function snapshotInput(): CostSnapshotInput {
	const t0 = 1_760_000_000_000;
	const gap = 20 * 60 * 1000;
	return {
		now: t0 + gap + 30_000,
		boss: {
			usage: { input: 200, output: 100, cacheRead: 1700, cacheWrite: 0, total: 2000 },
			cost: 5,
		},
		members: [
			{
				who: "Lin(w1)",
				name: "w1",
				role: "worker",
				hiredAt: t0,
				tokens: 15_000,
				cost: 0.05,
				usage: { input: 1000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 },
				model: "magpie/opendesign/deepseek-v4",
			},
		],
		metrics: [
			{
				version: 1,
				taskId: "t-narrow-1",
				member: "w1",
				codename: "Lin",
				role: "worker",
				department: "",
				status: "done",
				startedAt: t0 + 2_000,
				finishedAt: t0 + 45_000,
				durationMs: 43_000,
				usage: { input: 1000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 },
				cost: 0.05,
				worktree: false,
				retries: 0,
				round: 1,
			},
		],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: t0 + 5_000,
				agent: { name: "boss", codename: "boss", role: "boss", department: "" },
				model: { provider: "magpie", id: "expensive-boss" },
				trigger: { kind: "user" },
				action: { stopReason: "toolUse", textChars: 30, thinkingChars: 0, toolCalls: [{ name: "wait", argsChars: 2 }] },
				usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50, total: 1050, cost: 2.5 },
				compression: { kind: "none" },
				durationMs: 5_000,
			},
			{
				version: 1,
				kind: "turn",
				ts: t0 + 20_000,
				taskId: "t-narrow-1",
				agent: { name: "w1", codename: "Lin", role: "worker", department: "" },
				model: { provider: "magpie", id: "deepseek-v4" },
				trigger: { kind: "task_assign", from: "boss" },
				action: { stopReason: "toolUse", textChars: 100, thinkingChars: 0, toolCalls: [{ name: "deliver", argsChars: 80 }] },
				usage: { input: 1000, cacheRead: 13_500, cacheWrite: 0, output: 500, total: 15_000, cost: 0.05 },
				compression: { kind: "none" },
				durationMs: 15_000,
			},
			{
				version: 1,
				kind: "turn",
				ts: t0 + 45_000 + gap + 5_000,
				agent: { name: "boss", codename: "boss", role: "boss", department: "" },
				model: { provider: "magpie", id: "expensive-boss" },
				trigger: { kind: "report", from: "w1" },
				action: { stopReason: "stop", textChars: 40, thinkingChars: 0, toolCalls: [] },
				usage: { input: 100, cacheRead: 800, cacheWrite: 0, output: 50, total: 950, cost: 2.5 },
				compression: { kind: "none" },
				durationMs: 5_000,
			},
		],
	};
}

it("cost team swimlane keeps its frame intact at 20-24 columns", () => {
	const snap = buildCostSnapshot(snapshotInput());
	expect(snap.activity.hasTimeline, "fixture must include timeline activity").toBe(true);
	for (const ascii of [false, true]) {
		const palette = createPalette(fakeTheme, ascii);
		for (const lang of ["en", "zh"] as const) {
			for (const w of [20, 21, 22, 23, 24]) {
				for (const h of [20, 24]) {
					const state: CostViewState = {
						tab: "team",
						sortKey: "total",
						cursor: 0,
						scroll: 0,
						detailScroll: 0,
						showHelp: false,
					};
					const lines = renderCostView(snap, state, w, h, palette, undefined, lang);
					expect(lines.length, `line count at ${w}x${h}`).toBe(h);
					for (const line of lines) {
						expect(visibleWidth(line), `line width at ${w}x${h} (${lang}, ascii=${ascii})`).toBe(w);
					}
					const plain = lines.map((line) => stripTerminalSequences(line));
					const topLeft = ascii ? "+" : "╭";
					const bottomLeft = ascii ? "+" : "╰";
					const topRight = ascii ? "+" : "╮";
					const bottomRight = ascii ? "+" : "╯";
					const side = ascii ? "|" : "│";
					const start = plain.findIndex((line, index) => index >= 3 && line.startsWith(topLeft));
					expect(start, `swimlane top border at ${w}x${h}`).toBeGreaterThanOrEqual(3);
					const end = plain.findIndex((line, index) => index > start && line.startsWith(bottomLeft));
					expect(end, `swimlane bottom border at ${w}x${h}`).toBeGreaterThan(start);
					for (let row = start; row <= end; row++) {
						const line = plain[row]!;
						expect(line[0], `left edge row ${row} at ${w}x${h} (${lang}, ascii=${ascii})`).toBe(row === start ? topLeft : row === end ? bottomLeft : side);
						const last = line.at(-1);
						const expectedRight = row === start ? topRight : row === end ? bottomRight : side;
						expect(last, `right edge row ${row} at ${w}x${h} (${lang}, ascii=${ascii}): ${line}`).toBe(expectedRight);
					}
					const rightEdges = new Set([topRight, bottomRight, side]);
					for (let row = 3; row < h - 1; row++) {
						const line = plain[row]!;
						expect(
							rightEdges.has(line.at(-1) ?? ""),
							`body right border row ${row} at ${w}x${h} (${lang}, ascii=${ascii}): ${line}`,
						).toBe(true);
					}
				}
			}
		}
	}
});
