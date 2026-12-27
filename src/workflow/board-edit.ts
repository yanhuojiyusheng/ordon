/**
 * Shared write-mode validation and mutation logic for the layered `board` tool (Boss root board & manager department boards).
 *
 * Kept dependency-free and `.ts`-import safe so `src/tools/member/board.ts` (loaded directly by Node `--experimental-strip-types`)
 * can share the exact same contract as the host side.
 */

import { redactCommandSecrets } from "./report.ts";

export const BOARD_WRITE_MAX_CHARS = 2000;
export const BOARD_PREVIEW_CHARS = 800;
/* A sitting manager's own department board is injected at 400 chars (lazyScope) while other board previews use BOARD_PREVIEW_CHARS. */
export const MANAGER_OWN_BOARD_PREVIEW_CHARS = 400;

export interface BoardMutationInput {
	content?: string;
	prepend?: string;
	oldText?: string;
	newText?: string;
}

export type BoardWriteMode = "replace" | "prepend" | "edit";

export function hasBoardWriteArgs(input: BoardMutationInput): boolean {
	return (
		input.content !== undefined ||
		input.prepend !== undefined ||
		input.oldText !== undefined ||
		input.newText !== undefined
	);
}

export function validateBoardMutationShape(
	input: BoardMutationInput,
): { ok: true; mode: "read" | BoardWriteMode } | { ok: false; message: string } {
	const hasContent = input.content !== undefined;
	const hasPrepend = input.prepend !== undefined;
	const hasEdit = input.oldText !== undefined || input.newText !== undefined;
	const modeCount = (hasContent ? 1 : 0) + (hasPrepend ? 1 : 0) + (hasEdit ? 1 : 0);

	if (modeCount === 0) return { ok: true, mode: "read" };
	if (modeCount > 1) {
		return {
			ok: false,
			message:
				"Refused: choose only one board write mode per call — content (full overwrite), prepend (insert newest entry at top), or oldText + newText (targeted edit).",
		};
	}
	if (hasEdit) {
		if (input.oldText === undefined || input.newText === undefined) {
			return {
				ok: false,
				message: 'Refused: partial board edit requires both oldText and newText (pass newText: "" to delete oldText).',
			};
		}
		if (!input.oldText) {
			return { ok: false, message: "Refused: oldText must be non-empty." };
		}
		return { ok: true, mode: "edit" };
	}
	if (hasPrepend) {
		if (!input.prepend?.replace(/\r\n/g, "\n").trim()) {
			return {
				ok: false,
				message: 'Refused: prepend must be non-empty (pass content: "" to clear the board).',
			};
		}
		return { ok: true, mode: "prepend" };
	}
	return { ok: true, mode: "replace" };
}

function countOccurrences(haystack: string, needle: string): { count: number; firstIndex: number } {
	let count = 0;
	let firstIndex = -1;
	let pos = 0;
	while (pos <= haystack.length) {
		const idx = haystack.indexOf(needle, pos);
		if (idx < 0) break;
		if (firstIndex < 0) firstIndex = idx;
		count += 1;
		// Overlapping matches must count too: with `aaa` and oldText `aa` a non-overlapping scan reports 1 and lets the edit
		// silently rewrite the wrong spot instead of refusing as ambiguous.
		pos = idx + 1;
	}
	return { count, firstIndex };
}

/**
 * Deletion seam normalization: a deletion can leave stacked blank lines at the splice point (e.g. `\n\n` before and
 * `\n\n` after the removed text). Collapse only that junction to at most one blank line and drop blank lines that end up
 * at the board's leading/trailing edge, leaving every other byte (including fenced code blocks) untouched.
 */
function normalizeDeletionSeam(current: string, start: number, end: number): string {
	const before = current.slice(0, start);
	const after = current.slice(end);
	const leftBody = before.replace(/\n+$/, "");
	const rightBody = after.replace(/^\n+/, "");
	// A side that is empty once blank lines are stripped means the splice sits at the board edge: keep no padding.
	if (!leftBody || !rightBody) return `${leftBody}${rightBody}`;
	const seamNewlines = Math.min(before.length - leftBody.length + (after.length - rightBody.length), 2);
	return `${leftBody}${"\n".repeat(seamNewlines)}${rightBody}`;
}

export function applyBoardMutation(
	currentRaw: string,
	input: BoardMutationInput,
): { ok: true; mode: BoardWriteMode; next: string } | { ok: false; message: string } {
	const shape = validateBoardMutationShape(input);
	if (!shape.ok) return shape;
	if (shape.mode === "read") {
		return { ok: false, message: "Refused: no board write arguments provided." };
	}

	const current = currentRaw.replace(/\r\n/g, "\n");
	let next: string;

	if (shape.mode === "replace") {
		next = input.content!.replace(/\r\n/g, "\n");
	} else if (shape.mode === "prepend") {
		// Prepend newest entry at the top so it always lands inside the visible `[BOARD]` slice.
		const incoming = input.prepend!.replace(/\r\n/g, "\n").trim();
		const existing = current.trim();
		next = existing ? `${incoming}\n\n${existing}` : incoming;
	} else {
		const needle = input.oldText!.replace(/\r\n/g, "\n");
		const repl = input.newText!.replace(/\r\n/g, "\n");
		const { count, firstIndex } = countOccurrences(current, needle);
		if (count === 0) {
			return {
				ok: false,
				message: "Refused: oldText was not found in the current board; call board() first to inspect the exact text.",
			};
		}
		if (count > 1) {
			return {
				ok: false,
				message: `Refused: oldText matched ${count} places in the current board; include more surrounding context so it matches uniquely.`,
			};
		}
		const replaced = current.slice(0, firstIndex) + repl + current.slice(firstIndex + needle.length);
		next = repl === "" ? normalizeDeletionSeam(current, firstIndex, firstIndex + needle.length) : replaced;
	}

	// Redact before measuring: the board is persisted redacted, and redaction can expand a short secret into
	// `[REDACTED]`, so the limit must count the bytes that will actually land on disk.
	next = redactCommandSecrets(next);
	if (next.length > BOARD_WRITE_MAX_CHARS) {
		return {
			ok: false,
			message: `Refused: board exceeds the ${BOARD_WRITE_MAX_CHARS}-character limit (${next.length}/${BOARD_WRITE_MAX_CHARS} chars). Please condense the board by removing outdated items before writing.`,
		};
	}

	return { ok: true, mode: shape.mode, next };
}

export function formatBoardWriteNote(length: number, previewChars: number = BOARD_PREVIEW_CHARS): string {
	if (length === 0) return `(cleared, 0/${BOARD_WRITE_MAX_CHARS} chars)`;
	if (length > previewChars) {
		return `(${length}/${BOARD_WRITE_MAX_CHARS} chars; [BOARD] shows the first ${previewChars} chars, so keep key rules near the top)`;
	}
	return `(${length}/${BOARD_WRITE_MAX_CHARS} chars)`;
}
