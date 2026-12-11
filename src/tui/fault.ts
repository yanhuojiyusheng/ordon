import { visibleWidth } from "@earendil-works/pi-tui";
import { type BilingualText, pickLang, type StewardLanguage } from "../i18n/index.js";
import { clipDisplay } from "../workflow/status.js";
import { sanitizeCellText } from "./view/canvas.js";

/** Max display columns of the error summary: wide enough to show the reason, narrow enough not to blow up the row. */
const MAX_ERROR_COLS = 200;

/** Fixed fallback copy used when no text can be obtained (non-string, empty message). */
const UNKNOWN_ERROR: BilingualText = { en: "unknown error", zh: "未知错误" };

/**
 * Split an exception message into its first meaningful line: take the first non-stack line by newline.
 *
 * Order matters: `sanitizeCellText` collapses newlines into spaces (`replaceControlCharacters`), so sanitizing
 * before splitting by newline would glue a multi-line stack into one line inside the summary — split first.
 *
 * A thrown string may itself start with `at ` (e.g. `throw "at parse failed"`), so frames are skipped only when a
 * later real line exists: all-frame input falls back to its first line instead of the fixed "unknown error" copy.
 */
function firstLine(text: string): string {
	const lines = text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((raw) => raw.trim())
		.filter(Boolean);
	return lines.find((line) => !/^at\s/.test(line)) ?? lines[0] ?? "";
}

/**
 * Compress a view-read exception into one readable summary line: keep only the first-line reason, drop the stack.
 *
 * TUI rendering runs inside pi-tui's timer callback, and any exception escaping it triggers the host's
 * uncaughtException exit, so the error row must be self-contained and displayable; the raw message (with paths) is
 * kept for debugging and is not redacted.
 *
 * `lang` defaults to `en` (same convention as `DEFAULT_CONFIG.language`): production paths without a configured
 * language still emit English; existing callers (the error screen in `view/view.ts`, `cost/controller.ts`, the failure
 * bar in `ui.ts`) all pass `config.language` explicitly.
 */
export function summarizeTuiError(error: unknown, maxCols = MAX_ERROR_COLS, lang: StewardLanguage = "en"): string {
	// Non-strings always take the fixed copy: `JSON.stringify(undefined)` yields undefined,
	// and objects may serialize into multiple lines or throw outright — neither belongs in the render path.
	let head = "";
	if (error instanceof Error) {
		head = firstLine(`${error.name}: ${error.message}`);
	} else if (typeof error === "string") {
		head = firstLine(error);
	}
	// Sanitizing may turn tabs and other control characters into spaces; collapse whitespace again before clipping.
	head = sanitizeCellText(head).replace(/\s+/g, " ").trim();
	if (!head) return pickLang(lang, UNKNOWN_ERROR);
	// `clipDisplay` is a width-aware plain-text clip (it adds its own ellipsis); it does not append an ANSI reset the way `truncateToWidth` does.
	return clipDisplay(head, maxCols);
}

/**
 * Build a whole-screen readable error view: centered title, then the reason summary below it (truncated to terminal
 * width).
 *
 * Shaped like `emptyScreen` in `view.ts`: the row count always equals the terminal height so the host overlay does
 * not jitter.
 */
export function errorScreenLines(width: number, height: number, title: string, detail?: string): string[] {
	const w = Math.max(1, Math.floor(width));
	const h = Math.max(1, Math.floor(height));
	const out = new Array<string>(h).fill(" ".repeat(w));
	const place = (row: number, text: string): void => {
		if (row < 0 || row >= h) return;
		const clean = sanitizeCellText(text).replace(/\r?\n/g, " ");
		const clipped = clipDisplay(clean, w);
		const pad = Math.max(0, Math.floor((w - visibleWidth(clipped)) / 2));
		out[row] = " ".repeat(pad) + clipped;
	};
	const mid = Math.floor(h / 2);
	// With a single row the title is the only thing that fits: showing the reason instead would lose what failed.
	const showDetail = Boolean(detail) && h >= 2;
	place(mid - (showDetail ? 1 : 0), title);
	if (detail && showDetail) place(mid, detail);
	return out;
}
