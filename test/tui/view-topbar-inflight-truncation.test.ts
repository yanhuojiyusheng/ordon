/**
 * Regression (wave4 TUI audit Z7): the top-bar in-flight badge was guarded by a fixed `x + 8 < maxLeftX`
 * (9 cols) while the real badge is 14+ cols, so `drawText(..., ellipsis = false)` silently clipped it
 * mid-word at 90x30 with a title length of 15-17 and the task count disappeared.
 */

import { expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { StewardViewComponent, ViewFeed } from "../../src/tui/view/index.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

const badge = (open: boolean) => (open ? "[In-flight 1]" : "In-flight 1");

function topRow(width: number, title: string, tasksOpen: boolean): string {
	const source: SnapshotSource = makeSnapshotSource(makeTeamFixture(1, 2), {
		currentTask: title,
		pendingTasks: new Map([["T-1", { target: "m1", text: "Coordinate frontend refactor" }]]),
	});
	const feed = new ViewFeed();
	const fakeTui = dev<TUI>({ terminal: { rows: 30, columns: width }, requestRender() {} });
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		}),
		[],
		() => {},
	);
	try {
		peek<{ tasksOpen: boolean }>(comp).tasksOpen = tasksOpen;
		const lines = comp.render(width);
		const first = lines[0] ?? "";
		expect(visibleWidth(stripTerminalSequences(first)), `top bar width at ${width} cols`).toBe(width);
		return stripTerminalSequences(first);
	} finally {
		comp.dispose();
	}
}

it("repro: 90 cols with a 17-char title shows the full in-flight badge and count", () => {
	for (const open of [false, true]) {
		const row = topRow(90, "T".repeat(17), open);
		expect(row, `badge must be intact when the task dialog is ${open ? "open" : "closed"}:\n${row}`).toContain(badge(open));
	}
});

it("top bar in-flight badge is always rendered whole or omitted, never clipped mid-word", () => {
	for (const open of [false, true]) {
		for (const width of [62, 70, 78, 86, 90, 94, 100, 110, 120]) {
			for (const len of [8, 12, 14, 15, 16, 17, 18, 22, 30]) {
				const row = topRow(width, "T".repeat(len), open);
				const leftover = row.replace(badge(open), "");
				expect(
					leftover.includes("In-fl") || leftover.includes("[In-f"),
					`no partial badge at ${width}x30 title=${len} open=${open}:\n${row}`,
				).toBe(false);
			}
		}
	}
});
