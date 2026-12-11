import { describe, expect, it } from "vitest";
import { errorScreenLines, summarizeTuiError } from "../../src/tui/fault.ts";
import { clipDisplay, displayWidth } from "../../src/workflow/status.ts";

/** Build an Error with a multi-line stack, mimicking a real read failure's `error.stack`. */
const stackedError = () => {
	const err = new Error("loadHandover failed: /repo/.pi/steward/teams/1205/handover.json parse failed");
	err.stack = [
		`${err.name}: ${err.message}`,
		"    at loadHandover (/repo/src/team/handover.ts:42:11)",
		"    at StewardViewComponent.render (/repo/src/tui/view/view.ts:298:9)",
		"    at Timeout._onTimeout (/repo/node_modules/@earendil-works/pi-tui/dist/index.js:1:1)",
	].join("\n");
	return err;
};

/**
 * Language contract: `summarizeTuiError`'s `lang` parameter defaults to `zh`, only for compatibility with call sites
 * that have not migrated yet (`view/**` and `cost/**` will pass `config.language` explicitly in their own batches);
 * tests always pass a language explicitly, so a change to the default cannot turn assertions falsely green.
 */
const inZh = (error: unknown, maxCols = 200) => summarizeTuiError(error, maxCols, "zh");
const inEn = (error: unknown, maxCols = 200) => summarizeTuiError(error, maxCols, "en");

describe("fault: error summaries and error screen", () => {
	it("fault: defaults to English when lang is omitted (the unconfigured production path)", () => {
		// The default must match `DEFAULT_CONFIG.language`: when the language is `undefined`, the fixed fallback copy is English.
		expect(summarizeTuiError(undefined), "default should fall back to English").toBe("unknown error");
		expect(summarizeTuiError({ code: "EACCES" }), "objects should also fall back to English").toBe("unknown error");
	});

	it("fault: multi-line stacks keep only the first message line, without at-frames", () => {
		const text = inZh(stackedError());
		expect(text, `should be a single name: message line, actual ${text}`).toBe(`Error: ${stackedError().message}`);
		expect(!/\n/.test(text) && !text.includes("at loadHandover"), `stack frames must not enter the summary: ${text}`).toBeTruthy();
		// Keep the original message (including absolute paths) for troubleshooting; no redaction here.
		expect(text.includes("/repo/.pi/steward/teams/1205/handover.json"), `should keep the original message: ${text}`).toBeTruthy();
		// The summary itself must be text that is safe to write straight into a cell.
		expect(!text.includes("\u001b") && !text.includes("\t"), `summary must not contain control characters: ${text}`).toBeTruthy();
	});

	it("fault: plain strings pass through, and multi-line strings keep only the first line", () => {
		expect(inZh("磁盘已满"), "plain strings should pass through unchanged").toBe("磁盘已满");
		const multi = "readState failed\n    at readState (/repo/src/team/state.ts:12:5)\n    at /repo/src/tui/view/view.ts:1:1";
		expect(inZh(multi), `plain strings should also keep only the first line: ${inZh(multi)}`).toBe("readState failed");
	});

	it("fault: a thrown string whose first line looks like a stack frame is still shown instead of 'unknown error'", () => {
		// A string exception may itself begin with `at ` (e.g. a tool error quoting a frame); skipping it would degrade the summary to the fixed copy.
		const frameLike = "at parseJunit (/repo/src/team/junit.ts:42:11): unexpected token";
		expect(inZh(frameLike), `a frame-looking thrown string must keep its text: ${inZh(frameLike)}`).toBe(frameLike);
		expect(inEn(frameLike), "the same text passes through under en").toBe(frameLike);
		// A pure stack text (nothing but frames) falls back to its first frame rather than the fixed copy: it is the only information there is.
		const framesOnly = "    at a (/repo/a.ts:1:1)\n    at b (/repo/b.ts:2:2)";
		expect(inZh(framesOnly), `all-frame input must keep its first frame: ${inZh(framesOnly)}`).toBe("at a (/repo/a.ts:1:1)");
		// When a real message line exists after frames, the message still wins: ordinary stacks must not surface a frame.
		const frameThenMessage = "at a (/repo/a.ts:1:1)\nreadState failed";
		expect(inZh(frameThenMessage), `a message after frames must win: ${inZh(frameThenMessage)}`).toBe("readState failed");
	});

	it("fault: undefined / null / objects / non-empty strings never use JSON.stringify and yield fixed fallback copy", () => {
		for (const value of [undefined, null, {}, { code: "EACCES" }, 42, true, Symbol("boom"), () => {}]) {
			const text = inZh(value);
			expect(text, `${String(value)} should fall back to fixed copy, actual ${text}`).toBe("未知错误");
		}
		// An empty (or whitespace-only) message goes through the same fallback — never return an empty string (the error screen would be left with just the title).
		expect(inZh(""), "empty strings should fall back to fixed copy").toBe("未知错误");
		expect(inZh("   \n\t  "), "whitespace-only strings should fall back to fixed copy").toBe("未知错误");
		expect(inZh(new Error("")), "Errors keep the name: message shape").toBe("Error:");
	});

	it("fault: English fallback copy under en, while message text is never translated", () => {
		for (const value of [undefined, null, {}, 42]) {
			const text = inEn(value);
			expect(text, `English fallback copy for ${String(value)}, actual ${text}`).toBe("unknown error");
		}
		expect(inEn(""), "empty strings should also fall back to English").toBe("unknown error");
		// The message is the user's own data (paths and Chinese errors included): pick copy, never translate it.
		expect(inEn("磁盘已满"), "message should pass through unchanged").toBe("磁盘已满");
		expect(inEn(new Error("")), "Error shape is language-independent").toBe("Error:");
	});

	it("fault: over-wide messages clip width-aware with an ellipsis and stay within the given columns", () => {
		const long = `read failed: ${"x".repeat(400)}`;
		const clipped = inZh(long, 40);
		expect(clipped.endsWith("…"), `over-wide summary should end with an ellipsis: ${clipped.slice(-8)}`).toBe(true);
		expect(displayWidth(clipped), `clipped text must not exceed 40 columns, actual ${displayWidth(clipped)}`).toBeLessThanOrEqual(40);
		expect(clipDisplay(long, 40), "should match clipDisplay (reuses the existing width-aware clipping)").toBe(clipped);
		// Do not append escapes such as an ANSI reset on narrow terminals, so the text stays safe to write into a cell.
		expect(clipped.includes("\u001b"), "clipped output must not contain ANSI sequences").toBe(false);
		// When it does not overflow, keep it as-is instead of blindly appending an ellipsis.
		expect(inZh("boom", 40), "non-overflowing text should not be clipped").toBe("boom");
		// Wide characters (CJK) must be clipped by display column too, not by code point.
		const cjk = "错".repeat(60);
		const cjkClipped = inZh(cjk, 20);
		expect(displayWidth(cjkClipped) <= 20 && cjkClipped.endsWith("…"), `wide-character clipping should count display columns: ${displayWidth(cjkClipped)}`).toBe(true);
	});

	it("fault: the error screen fills the terminal, centers title/reason, and never overflows", () => {
		const lines = errorScreenLines(80, 24, "steward view failed to read team data · press Esc to close", "reason: boom");
		expect(lines.length, `line count should equal terminal height, actual ${lines.length}`).toBe(24);
		expect(lines.every((line) => displayWidth(line) <= 80), "every line must stay within terminal width").toBe(true);
		const text = lines.join("\n");
		expect(text.includes("steward view failed to read team data") && text.includes("reason: boom"), "title and reason should both be visible").toBe(true);
		// Degenerate input must not throw: 0/negative width and height, an over-wide title, a reason containing control characters.
		const degenerate = errorScreenLines(0, 0, "title", "re\ta\son\u0007");
		expect(degenerate.length, "zero width/height should keep at least 1 line").toBe(1);
		const wide = errorScreenLines(10, 3, "a very long title that will not fit", undefined);
		expect(wide.length === 3 && wide.every((line) => displayWidth(line) <= 10), "over-wide titles should clip to the column width").toBe(true);
		expect(wide.some((line) => line.includes("…")), "over-wide titles should carry an ellipsis").toBe(true);
	});

	it("fault: a single-row error screen keeps the title (the reason is the part that gives way)", () => {
		// `height=1` used to place the reason into row 0 and pushed the title off-screen: the user saw the detail without what failed.
		const oneRow = errorScreenLines(40, 1, "steward view failed", "reason: boom");
		expect(oneRow.length, "line count should equal terminal height").toBe(1);
		expect(oneRow[0]?.includes("steward view failed"), `the title must survive height=1: ${oneRow[0]}`).toBe(true);
		expect(oneRow[0]?.includes("reason: boom"), "one row cannot show both; the reason gives way").toBe(false);
		// With two rows both still fit, so the normal title/reason pairing must not regress.
		const twoRows = errorScreenLines(40, 2, "steward view failed", "reason: boom");
		expect(twoRows.length).toBe(2);
		expect(twoRows.some((line) => line.includes("steward view failed")), `title on two rows: ${twoRows.join("|")}`).toBe(true);
		expect(twoRows.some((line) => line.includes("reason: boom")), `reason on two rows: ${twoRows.join("|")}`).toBe(true);
	});
});
