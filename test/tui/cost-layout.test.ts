import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import * as costMod from "../../src/tui/cost/index.ts";
import { buildCostSnapshot, type CostSnapshotInput, type CostViewState, renderCostView } from "../../src/tui/cost/index.ts";
import * as viewMod from "../../src/tui/view/index.ts";
import { createPalette } from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";

describe("cost-goals-title-budget", () => {
	const NOW = 10_000_000;

	function deepGoalTasks(depth: number): NonNullable<CostSnapshotInput["tasks"]> {
		return Array.from({ length: depth }, (_, index) => ({
			taskId: `t-${index}`,
			assigner: index === 0 ? "user" : "m1",
			assignerLabel: index === 0 ? "user" : "Lin",
			target: index === 0 ? "boss" : "w1",
			targetLabel: index === 0 ? "boss" : "Alex",
			department: "dev",
			state: "active",
			title: `deep goal subtree task title ${index}`,
			...(index > 0 ? { parentTaskId: `t-${index - 1}` } : {}),
			rootTaskId: "t-0",
			text: `deep goal subtree task title ${index} with a long descriptive goal body`,
			createdAt: NOW - (depth - index) * 1_000,
			startedAt: NOW - (depth - index) * 500,
		})) as unknown as NonNullable<CostSnapshotInput["tasks"]>;
	}

	it("goals tab title budget never exceeds the inner width, preserving the right box border at narrow widths", () => {
		const snapshot = buildCostSnapshot({
			members: [],
			traces: [],
			metrics: [],
			tasks: deepGoalTasks(5),
			taskHistory: [],
			now: NOW,
		});
		expect(snapshot.goalRows.length).toBeGreaterThanOrEqual(4);
		const palette = createPalette(undefined, false);
		for (const lang of ["en", "zh"] as const) {
			for (const [width, height] of [
				[20, 10],
				[24, 12],
				[28, 24],
			] as const) {
				const lines = renderCostView(
					snapshot,
					{
						tab: "goals",
						sortKey: "cost",
						cursor: 0,
						scroll: 0,
						detailScroll: 0,
						showHelp: false,
					},
					width,
					height,
					palette,
					undefined,
					lang,
				);
				expect(lines).toHaveLength(height);
				for (let y = 0; y < lines.length; y += 1) {
					const plain = stripTerminalSequences(lines[y]!);
					expect(visibleWidth(plain), `row ${y} width @ ${width}x${height} ${lang}`).toBe(width);
				}
				// The goals box spans rows 3 .. height-2; inner rows must keep their right border column intact
				// (regression: a titleBudget floor of 8 when avail < 8 drew the title over `│`).
				for (let y = 4; y <= height - 3; y += 1) {
					const plain = stripTerminalSequences(lines[y]!);
					expect(
						plain.endsWith("│"),
						`inner row ${y} lost its right box border @ ${width}x${height} ${lang}: ${JSON.stringify(plain)}`,
					).toBe(true);
				}
			}
		}
	});
});

describe("cost-overview-narrow", () => {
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
});

describe("cost-team-narrow", () => {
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
});

describe("cost-tab-bar-fit", () => {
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
});
