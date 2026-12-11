import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { emptyScreen } from "../../src/tui/view/index.js";

it("view/emptyScreen: centers by terminal display columns, not UTF-16 length (CJK + emoji)", () => {
	const width = 40;
	const height = 11;
	for (const message of [
		"steward \u8fd0\u884c\u65f6\u5c1a\u672a\u521d\u59cb\u5316 \u00b7 \u6309 Esc \u5173\u95ed",
		"\u8fd0\u884c\u65f6\u5c1a\u672a\u521d\u59cb\u5316",
		"\u26a0\ufe0f \u672a\u521d\u59cb\u5316 \ud83d\ude80",
		"steward \u89c6\u56fe\u8bfb\u53d6\u56e2\u961f\u6570\u636e\u5931\u8d25",
	]) {
		const lines = emptyScreen(width, height, message);
		expect(lines.length, `row count must equal terminal height: ${JSON.stringify(message)}`).toBe(height);
		const mid = Math.floor(height / 2);
		const row = stripTerminalSequences(lines[mid] ?? "");
		const pad = row.length - row.trimStart().length;
		const shown = row.trimStart();
		const shownWidth = visibleWidth(shown);
		// Center in display columns: left pad + half the remaining columns.
		expect(pad, `left pad must center the display width of ${JSON.stringify(message)}`).toBe(Math.floor((width - shownWidth) / 2));
		// New behavior: padding computed from UTF-16 length would leave a visibly shifted row.
		expect(pad === Math.floor((width - shown.length) / 2) && shown.length !== shownWidth, `must not pad by code-unit length: ${JSON.stringify(message)}`).toBe(false);
		expect(visibleWidth(row), `row must not exceed the terminal width: ${JSON.stringify(message)}`).toBeLessThanOrEqual(width);
		// Symmetric around the center: left pad + content = floor((width + contentWidth) / 2).
		expect(visibleWidth(row), `row must be symmetric around the center: ${JSON.stringify(message)}`).toBe(Math.floor((width + shownWidth) / 2));
	}
});

it("view/emptyScreen: clips an over-wide message to the terminal width", () => {
	const width = 10;
	const message = "\u8fd0\u884c\u65f6\u5c1a\u672a\u521d\u59cb\u5316\u6309 Esc \u5173\u95ed";
	const lines = emptyScreen(width, 3, message);
	expect(lines.length, "row count must equal terminal height").toBe(3);
	const row = stripTerminalSequences(lines[1] as string);
	expect(visibleWidth(row), `clipped row must fit ${width} columns`).toBeLessThanOrEqual(width);
	expect(row.trimStart().endsWith("\u2026"), "over-wide message must be clipped with an ellipsis").toBe(true);
});

it("view/emptyScreen: degenerates safely at zero width/height and normalizes newlines and ANSI inside the message", () => {
	// width/height are clamped to at least one row/column so the host overlay always gets a drawable buffer.
	for (const [w, h] of [[0, 0], [0, 5], [5, 0]] as const) {
		const lines = emptyScreen(w, h, "\u4e2d");
		expect(lines.length, `height ${h} must clamp to at least one row`).toBe(Math.max(1, h));
		expect(lines.every((line) => visibleWidth(line) <= Math.max(1, w)), `width ${w} must clamp to one column: ${JSON.stringify(lines)}`).toBeTruthy();
	}

	// A multi-line message must collapse into one sanitized row instead of leaking a raw newline into the overlay buffer.
	const wrapped = emptyScreen(30, 3, "\u8fd0\u884c\r\n\u65f6\u5c1a\n\u672a\u521d\u59cb\u5316");
	expect(wrapped.length, "row count must equal terminal height").toBe(3);
	const wrappedRow = stripTerminalSequences(wrapped[1] as string);
	expect(wrappedRow.includes("\n") || wrappedRow.includes("\r"), `newlines must not survive: ${JSON.stringify(wrappedRow)}`).toBe(false);
	expect(visibleWidth(wrappedRow), `wrapped row must fit 30 columns: ${JSON.stringify(wrappedRow)}`).toBeLessThanOrEqual(30);

	// ANSI color input must be stripped before measuring: the padding is computed from the visible text only.
	const ansi = emptyScreen(20, 3, "\x1b[31m\u4e2d\u6587\x1b[0m");
	const ansiRow = stripTerminalSequences(ansi[1] as string);
	expect(ansiRow.includes("\x1b"), `ANSI escapes must be sanitized away: ${JSON.stringify(ansiRow)}`).toBe(false);
	expect(visibleWidth(ansiRow), `ANSI-bearing row must stay within 20 columns: ${JSON.stringify(ansiRow)}`).toBeLessThanOrEqual(20);
	expect(ansiRow.trimStart(), "only the visible text may remain after sanitizing").toBe("\u4e2d\u6587");
});
