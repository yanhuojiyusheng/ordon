import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { buildCostSnapshot, type CostSnapshotInput, renderCostView } from "../../src/tui/cost/index.ts";
import { createPalette } from "../../src/tui/view/index.ts";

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
