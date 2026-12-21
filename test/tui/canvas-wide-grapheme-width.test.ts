/**
 * Regression for Elias E1: a grapheme cluster wider than 2 columns (Devanagari / Thai stacked clusters such as
 * "क्षा" (3 columns) or "कााा" (4 columns)) used to be written into a single cell with at most one continuation
 * placeholder, so every row containing one grew to `canvas.width + (w - 1)` display columns.
 *
 * Invariant: every `Canvas.toLines()` row has exactly `canvas.width` display columns, for any glyph width, clipping
 * or overwrite order — and width-2 CJK/emoji behavior stays unchanged.
 */

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { Canvas, ViewFeed, buildViewSnapshot, computeLayout, createPalette, renderViewLines } from "../../src/tui/view/index.js";
import { fakeTheme, first, makeSnapshotSource, makeTeamFixture, nth } from "./_view-helpers.js";

const W3 = "क्षा"; // 3 columns
const W4 = "कााा"; // 4 columns

function expectRowWidth(lines: string[], width: number): void {
	for (let row = 0; row < lines.length; row++) {
		const actual = visibleWidth(lines[row]!);
		expect(actual, `row ${row} must be exactly ${width} columns, actual ${actual}: ${JSON.stringify(stripTerminalSequences(lines[row]!))}`).toBe(width);
	}
}

it("canvas: width-3/4 grapheme clusters keep every row exactly canvas.width columns", () => {
	for (const cluster of [W3, W4]) {
		const w = visibleWidth(cluster);
		expect(w >= 3, `precondition: ${cluster} is a >=3 column cluster, actual ${w}`).toBeTruthy();
		const canvas = new Canvas(10, 1);
		const written = canvas.drawText(0, 0, `a${cluster}b`);
		expect(written, "drawText reports the display columns consumed").toBe(2 + w);
		expect(canvas.getChar(0, 0)).toBe("a");
		expect(canvas.getChar(1, 0), "the cluster is written whole at its start cell").toBe(cluster);
		for (let col = 2; col < 1 + w; col++) {
			expect(canvas.getChar(col, 0), `cell ${col} must be a continuation placeholder`).toBe("");
		}
		expect(canvas.getChar(1 + w, 0)).toBe("b");
		const lines = canvas.toLines();
		expectRowWidth(lines, 10);
		expect(stripTerminalSequences(first(lines))).toBe(`a${cluster}b${" ".repeat(10 - 2 - w)}`);
	}
});

it("canvas: overwriting any continuation cell or the start cell clears the whole wide cluster", () => {
	// Overwrite a middle continuation cell of a width-4 cluster.
	const mid = new Canvas(10, 1);
	mid.drawText(0, 0, `${W4}Z`);
	expect(mid.setCell(2, 0, "x"), "a 1-column glyph still occupies its cell").toBe(1);
	const midLine = stripTerminalSequences(first(mid.toLines()));
	expect(midLine).toBe(`  x Z${" ".repeat(5)}`);
	expectRowWidth(mid.toLines(), 10);

	// Overwrite the start cell with a narrow glyph: no continuation residue may remain.
	const start = new Canvas(10, 1);
	start.drawText(0, 0, `${W4}Z`);
	start.setCell(0, 0, "y");
	const startLine = stripTerminalSequences(first(start.toLines()));
	expect(startLine).toBe(`y   Z${" ".repeat(5)}`);
	expectRowWidth(start.toLines(), 10);

	// Overwrite with another wide cluster that is shorter than the previous one.
	const shrink = new Canvas(10, 1);
	shrink.drawText(0, 0, `${W4}Z`);
	shrink.setCell(0, 0, "中");
	const shrinkLine = stripTerminalSequences(first(shrink.toLines()));
	expect(shrinkLine).toBe(`中  Z${" ".repeat(5)}`);
	expectRowWidth(shrink.toLines(), 10);
});

it("canvas: a wide cluster that does not fit the remaining width or the clip rect is dropped whole", () => {
	// maxWidth cuts the cluster in half: only "a" fits (2 columns left < 3-column cluster).
	const truncated = new Canvas(4, 1);
	truncated.drawText(0, 0, `a${W3}b`, undefined, 3);
	expectRowWidth(truncated.toLines(), 4);
	expect(stripTerminalSequences(first(truncated.toLines()))).toBe("a   ");

	// Clip rectangle right edge cuts the cluster: cells outside the clip stay blank and the row width holds.
	const clipped = new Canvas(10, 1);
	clipped.withClip({ x: 0, y: 0, w: 3, h: 1 }, () => {
		clipped.drawText(0, 0, `a${W3}b`);
	});
	expectRowWidth(clipped.toLines(), 10);
	expect(stripTerminalSequences(first(clipped.toLines()))).toBe(`a${" ".repeat(9)}`);

	// A cluster at the very last column of the canvas cannot fit and is blanked instead of overflowing.
	const edge = new Canvas(4, 1);
	edge.drawText(3, 0, W4);
	expectRowWidth(edge.toLines(), 4);
	expect(stripTerminalSequences(first(edge.toLines()))).toBe("    ");
});

it("canvas: width-2 CJK/emoji continuation behavior is unchanged", () => {
	const canvas = new Canvas(8, 1);
	canvas.drawText(0, 0, "中文😀a");
	expect(canvas.getChar(0, 0)).toBe("中");
	expect(canvas.getChar(1, 0)).toBe("");
	expect(canvas.getChar(2, 0)).toBe("文");
	expect(canvas.getChar(3, 0)).toBe("");
	expect(canvas.getChar(4, 0)).toBe("😀");
	expect(canvas.getChar(5, 0)).toBe("");
	expect(canvas.getChar(6, 0)).toBe("a");
	const line = first(canvas.toLines());
	expect(visibleWidth(line), "width-2 glyphs keep the row exactly 8 columns").toBe(8);
	expect(stripTerminalSequences(line)).toBe("中文😀a ");
});

it("view render: a snapshot containing width-3/4 clusters still renders every row at exactly the requested width", () => {
	const team = makeTeamFixture(3, 3);
	team.members.m1!.codename = `Mgr ${W3}`;
	team.members.w1_1!.codename = `Staff ${W4}`;
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, { currentTask: `Fix ${W3} overflow ${W4}` });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.2, bossTokens: 5000, now: 10_000 });
	const palette = createPalette(fakeTheme("dark"), false, "zh");
	for (const [w, h] of [
		[140, 40],
		[96, 28],
		[66, 20],
		[48, 16],
	] as const) {
		const layout = computeLayout(snap, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		const lines = renderViewLines(snap, layout, palette, {
			lang: "zh",
			now: 10_000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			arrows: [],
		});
		expect(lines.length, `${w}x${h} line count must be ${h}`).toBe(h);
		expectRowWidth(lines, w);
	}
	expect(nth(team.departments, 0).name).toBe("Frontend");
});
