import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { clipDisplay, displayWidth } from "../../src/workflow/status.ts";

// The reviewer's repro: clipping ASCII text to a single column used to emit "p…" (two columns), which overflows a
// one-column terminal. The narrow widths are the interesting ones, so every case below asserts the hard invariant
// `visibleWidth(clipDisplay(text, n)) <= Math.max(0, n)`.
// CJK and emoji fixtures are written as escapes so the bilingual/i18n gate stays clean.
const WIDE = "\u4e2d";
const CJK_PREVIEW = "\u4e2d\u6587\u5b57\u5f88\u957f\u7684\u9884\u89c8";
const CJK_CLIPPED = "\u4e2d\u6587\u2026";
const TEXTS = ["panel not ready", "ab", "a", CJK_PREVIEW, WIDE, "\ud83c\udf89 party", "\x1b[31mred\x1b[0m banner"];

const expectFitsWidth = (text: string, width: number): string => {
	const out = clipDisplay(text, width);
	expect(visibleWidth(out), `clipDisplay(${JSON.stringify(text)}, ${width}) = ${JSON.stringify(out)} must fit ${Math.max(0, width)} columns`).toBeLessThanOrEqual(
		Math.max(0, width),
	);
	return out;
};

it("keeps the display-width invariant for every narrowed width from -2 to 12", () => {
	for (const text of TEXTS) {
		for (let width = -2; width <= 12; width++) expectFitsWidth(text, width);
	}
});

it("returns nothing at all when the column budget is zero or negative", () => {
	for (const width of [-2, -1, 0]) {
		expect(clipDisplay("panel not ready", width), "no column budget cannot hold even the ellipsis").toBe("");
		expect(clipDisplay(CJK_PREVIEW, width), "no column budget cannot hold even the ellipsis").toBe("");
	}
});

it("clips ASCII to a single column without appending the ellipsis", () => {
	// "p…" would be two columns; a one-column terminal can only show the first glyph.
	expect(clipDisplay("panel not ready", 1), "a single column must not get the two-column 'p…'").toBe("p");
	expect(clipDisplay("panel not ready", 1), "the old 'p…' overflow is the regression under test").not.toBe("p\u2026");
	expect(displayWidth(clipDisplay("panel not ready", 1))).toBe(1);
});

it("returns a lone wide glyph only when it fits and stays empty when it cannot", () => {
	// A wide character needs two columns: at one column the clip must stay empty rather than overflow by one.
	expect(clipDisplay(CJK_PREVIEW, 1), "one column cannot hold a wide glyph").toBe("");
	expect(clipDisplay(WIDE, 1), "one column cannot hold a wide glyph").toBe("");
	expect(clipDisplay(WIDE, 2), "a wide glyph that exactly fits is kept whole").toBe(WIDE);
	expect(clipDisplay(CJK_PREVIEW, 2), "two columns leave one column for the ellipsis and none for a wide glyph").toBe("\u2026");
	expect(clipDisplay(CJK_PREVIEW, 4), "four columns hold one wide glyph plus the ellipsis").toBe(`${WIDE}\u2026`);
});

it("keeps short text untouched and the content-plus-ellipsis shape for wider columns", () => {
	expect(clipDisplay("a", 1), "text that already fits must not be clipped").toBe("a");
	expect(clipDisplay("panel not ready", 40), "text that already fits must not be clipped").toBe("panel not ready");
	expect(clipDisplay("panel not ready", 2), "two columns hold one content column plus the ellipsis").toBe("p\u2026");
	expect(clipDisplay(CJK_PREVIEW, 5), "five columns hold two wide glyphs plus the ellipsis").toBe(CJK_CLIPPED);
});
