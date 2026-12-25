import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import type { TaskPlanSnapshot } from "../../../workflow/task-plan.js";
import type { Canvas, CellStyle } from "../canvas.js";
import { formatDuration, formatShortDuration, isMessageRelated } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import { labelPrefix, pickLang, type StewardLanguage, TXT, type ViewLabelKey } from "../text.js";
import type {
	MemberView,
	ViewFilter,
	ViewMessage,
	ViewSnapshot,
	ViewTaskHistoryItem,
	ViewTaskItem,
} from "../types.js";
import type { LabeledLine } from "./types.js";

export const DETAIL_EXPANDED_BLOCK_MAX_LINES = 500;

export function passesFilter(
	msg: ViewMessage,
	filter: ViewFilter,
	selectedId: string | undefined,
	relatedIds?: ReadonlySet<string>,
): boolean {
	if (filter === "no-system") return msg.kind !== "system";
	if (filter === "work") {
		return (
			msg.kind === "assign" ||
			msg.kind === "talk" ||
			msg.kind === "finish" ||
			msg.kind === "receipt" ||
			msg.kind === "report" ||
			msg.kind === "escalate"
		);
	}
	if (filter === "selected" && selectedId) return isMessageRelated(msg, selectedId, relatedIds);
	return true;
}

/** Coloring of label lines: accent family means section heading, `flow` bolds the body, everything else uses the `fallback` base. */
export function labelLineStyle(
	palette: ViewPalette,
	labelKey: ViewLabelKey | undefined,
	fallback: "text" | "muted",
): CellStyle {
	switch (labelKey) {
		case "chain":
		case "taskContent":
		case "lastReport":
		case "closeSummary":
		case "title":
		case "taskSource":
			return palette.style("accent", { bold: true });
		case "deliverable":
			return palette.style("success", { bold: true });
		case "flow":
			return palette.style("text", { bold: true });
		case "node":
			return palette.style("text");
		default:
			return palette.style(fallback);
	}
}

/** Wrap a whole "label + body" block, carrying labelKey on the first line only (a prefix fragment left by a narrow-window truncation still belongs to that line, so its coloring is kept). */
export function wrapLabeledLines(
	labelKey: ViewLabelKey | undefined,
	text: string,
	innerW: number,
	lang: StewardLanguage,
	ascii: boolean,
): LabeledLine[] {
	const prefix = labelKey ? labelPrefix(lang, labelKey) : "";
	const lines = wrapMultiParagraphs(`${prefix}${text}`, innerW, ascii);
	return lines.map((line, idx) => (idx === 0 && labelKey ? { labelKey, text: line } : { text: line }));
}

export function phaseLabel(phase: string, lang: StewardLanguage = "en"): string {
	switch (phase) {
		case "drafting":
			return pickLang(lang, TXT.draft.drafting);
		case "confirmed":
			return pickLang(lang, TXT.draft.confirmed);
		case "cancelled":
			return pickLang(lang, TXT.draft.cancelled);
		default:
			return pickLang(lang, TXT.draft.idle);
	}
}

export function wrapDisplayLines(text: string, width: number, maxRows: number, ascii: boolean): string[] {
	if (maxRows <= 0 || width <= 0) return [];
	const clean = text.trim();
	if (!clean) return [];
	const out: string[] = [];
	let rest = clean;
	while (rest && out.length < maxRows) {
		if (visibleWidth(rest) <= width) {
			out.push(rest);
			break;
		}
		if (out.length === maxRows - 1) {
			const ellipsis = ascii ? "..." : "…";
			const ellW = visibleWidth(ellipsis);
			const slice = sliceByColumn(rest, 0, Math.max(1, width - ellW), true).trimEnd();
			out.push(`${slice}${ellipsis}`);
			break;
		}
		const chunk = sliceByColumn(rest, 0, width, true);
		if (!chunk) break;
		out.push(chunk);
		rest = rest.slice(chunk.length).trimStart();
	}
	return out;
}

export function wrapMultiParagraphs(text: string, width: number, ascii: boolean): string[] {
	const lines: string[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const wrapped = wrapDisplayLines(trimmed, width, 40, ascii);
		lines.push(...wrapped);
	}
	return lines;
}

/** Index just past an ANSI sequence starting at `pos` (same recognition as the TUI library), or `pos` when not a code. */
function escapeSequenceEnd(text: string, pos: number): number {
	if (text.charCodeAt(pos) !== 0x1b) return pos;
	const next = text[pos + 1];
	if (next === "[") {
		for (let j = pos + 2; j < text.length; j++) {
			const code = text.charCodeAt(j);
			if (code === 0x6d || code === 0x47 || code === 0x4b || code === 0x48 || code === 0x4a) return j + 1;
		}
		return pos;
	}
	if (next === "]" || next === "_") {
		for (let j = pos + 2; j < text.length; j++) {
			const code = text.charCodeAt(j);
			if (code === 0x07) return j + 1;
			if (code === 0x1b && text[j + 1] === "\\") return j + 2;
		}
		return pos;
	}
	return pos;
}

/** All chars are printable ASCII, so `visibleWidth(chunk) === chunk.length` and no ANSI/CJK handling is needed. */
function isPrintableAsciiLine(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

/**
 * Wrap a single logical line across rows without right-clipping, preferring ASCII word boundaries when breaking.
 * `stored` is capped at `maxStored`; when `countTotal` is set the walk continues over the rest of the text and `total`
 * reports the true row count, so folded blocks can print an exact hidden-row count without materializing every row.
 */
export function wrapLogLineDetailed(
	text: string,
	width: number,
	maxStored: number,
	countTotal: boolean,
): { lines: string[]; total: number } {
	if (width <= 0 || (maxStored <= 0 && !countTotal)) return { lines: [], total: 0 };
	const out: string[] = [];
	let total = 0;
	const push = (line: string): void => {
		total += 1;
		if (out.length < maxStored) out.push(line);
	};
	if (!text) {
		push("");
		return { lines: out, total };
	}
	// Printable-ASCII lines are one column per char, so row slices are plain length slices; this keeps the exact-count
	// walk linear. Other text (ANSI/CJK) falls back to sliceByColumn for width-accurate chunks.
	const plainAscii = isPrintableAsciiLine(text);
	let rest = text;
	while (rest) {
		if (!countTotal && total >= maxStored) break;
		let chunk: string;
		let chunkWidth = width;
		if (plainAscii) {
			chunk = rest.slice(0, width);
			if (chunk.length >= rest.length) {
				push(chunk);
				break;
			}
		} else {
			// Bound the candidate handed to sliceByColumn: it scans a text run looking for ANSI codes, so passing the whole
			// shrinking remainder made non-ASCII counting quadratic. Grow the window only when a wide/zero-width prefix
			// cannot fill one row.
			const alignCandidate = (candidate: number): number => {
				// Never let the candidate end inside an ESC/CSI/OSC sequence: a truncated escape makes sliceByColumn treat the
				// fragment as text, so row content and styles would drift from a full-remainder slice.
				const lastEsc = rest.lastIndexOf("\u001b", candidate - 1);
				if (lastEsc < 0) return candidate;
				const seqEnd = escapeSequenceEnd(rest, lastEsc);
				return seqEnd > candidate ? Math.min(rest.length, seqEnd) : candidate;
			};
			let take = alignCandidate(Math.min(rest.length, Math.max(width * 4, 256)));
			chunk = sliceByColumn(rest.slice(0, take), 0, width, true);
			chunkWidth = visibleWidth(chunk);
			while (chunkWidth < width && take < rest.length) {
				take = alignCandidate(Math.min(rest.length, take * 2));
				chunk = sliceByColumn(rest.slice(0, take), 0, width, true);
				chunkWidth = visibleWidth(chunk);
			}
			if (take >= rest.length && visibleWidth(rest) <= width) {
				// The candidate covered the whole remainder and the real width fits, so keep trailing zero-width codes/U+200B on
				// the same row instead of slicing out a phantom extra row.
				push(rest);
				break;
			}
		}
		if (!chunk) {
			// Guard against a 2-column glyph when width === 1: advance by one code point to avoid an infinite loop.
			const cp = rest.codePointAt(0);
			const step = cp !== undefined && cp > 0xffff ? 2 : 1;
			push(rest.slice(0, step));
			rest = rest.slice(step);
			continue;
		}
		const nextChar = rest[chunk.length];
		if (nextChar && !/\s/.test(nextChar)) {
			const lastSpace = chunk.lastIndexOf(" ");
			// Break at an ASCII space if it avoids splitting a word and keeps at least a third of the line filled.
			if (lastSpace > 0 && visibleWidth(chunk.slice(0, lastSpace)) >= Math.floor(width / 3)) {
				chunk = chunk.slice(0, lastSpace);
				push(chunk);
				rest = rest.slice(lastSpace + 1);
				continue;
			}
		}
		push(chunk);
		rest = rest.slice(chunk.length);
	}
	return { lines: out, total };
}

export function wrapLogLine(text: string, width: number, maxRows = DETAIL_EXPANDED_BLOCK_MAX_LINES): string[] {
	return wrapLogLineDetailed(text, width, maxRows, false).lines;
}

export function inFlightStateVisual(
	item: ViewTaskItem,
	palette: ViewPalette,
	lang: StewardLanguage = "en",
): { icon: string; label: string; style: CellStyle } {
	if (item.state === "active") {
		return {
			icon: palette.ascii ? "*" : "●",
			label: pickLang(lang, TXT.inflight.running),
			style: palette.style("success", { bold: true }),
		};
	}
	if (item.state === "pending_review") {
		return {
			icon: palette.ascii ? "?" : "◐",
			label: pickLang(lang, item.reportedDone ? TXT.inflight.toVerify : TXT.inflight.toRuling),
			style: palette.style("warning", { bold: true }),
		};
	}
	return { icon: palette.ascii ? "." : "◌", label: pickLang(lang, TXT.inflight.queued), style: palette.style("muted") };
}

export function historyOutcomeVisual(
	item: ViewTaskHistoryItem,
	palette: ViewPalette,
	lang: StewardLanguage = "en",
): { icon: string; label: string; style: CellStyle } {
	if (item.outcome === "done") {
		return {
			icon: palette.ascii ? "+" : "✓",
			label: pickLang(lang, TXT.history.done),
			style: palette.style("success", { bold: true }),
		};
	}
	if (item.outcome === "cancelled") {
		return {
			icon: palette.ascii ? "x" : "✕",
			label: pickLang(lang, TXT.history.cancelled),
			style: palette.style("warning", { bold: true }),
		};
	}
	return { icon: palette.ascii ? "!" : "■", label: pickLang(lang, TXT.history.stopped), style: palette.style("error", { bold: true }) };
}

export function drawPlanStepRow(
	canvas: Canvas,
	x: number,
	y: number,
	maxW: number,
	step: TaskPlanSnapshot["steps"][number],
	isFirst: boolean,
	palette: ViewPalette,
): void {
	if (maxW <= 0) return;
	const branch = isFirst ? (palette.ascii ? "\\- " : "└ ") : "  ";
	let curX = x;
	const limitX = x + maxW;
	curX += canvas.drawText(curX, y, branch, palette.style("dim"), limitX - curX, false, palette.ascii);
	if (curX >= limitX) return;
	if (step.status === "done") {
		const icon = palette.ascii ? "+ " : "✓ ";
		curX += canvas.drawText(curX, y, icon, palette.style("success", { bold: true }), limitX - curX, false, palette.ascii);
		if (curX < limitX) {
			canvas.drawText(curX, y, step.title, palette.style("muted"), limitX - curX, true, palette.ascii);
		}
	} else if (step.status === "in_progress") {
		const icon = palette.ascii ? "* " : "● ";
		curX += canvas.drawText(curX, y, icon, palette.style("warning", { bold: true }), limitX - curX, false, palette.ascii);
		if (curX < limitX) {
			canvas.drawText(curX, y, step.title, palette.style("text", { bold: true }), limitX - curX, true, palette.ascii);
		}
	} else {
		const icon = palette.ascii ? "o " : "○ ";
		canvas.drawText(curX, y, `${icon}${step.title}`, palette.style("dim"), limitX - curX, true, palette.ascii);
	}
}

export function planItemsOf(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): ViewTaskItem[] {
	const items = snapshot.tasks.filter((t) => Boolean(t.plan?.steps.length));
	if (snapshot.boss.plan?.steps.length && !items.some((t) => t.target === "boss")) {
		items.unshift({
			taskId: "boss-root",
			assigner: "user",
			assignerLabel: pickLang(lang, TXT.node.user),
			target: "boss",
			targetLabel: "boss",
			department: "",
			state: "active",
			text: snapshot.taskTitle ?? pickLang(lang, TXT.plan.rootTask),
			createdAt: snapshot.boss.plan.updatedAt,
			plan: snapshot.boss.plan,
		});
	}
	return items;
}

/**
 * Within `[x, maxX)` first reserve room for the trailing metadata, giving the remaining column width entirely to the main text;
 * truncate the main text only when the whole row truly does not fit, always keeping 1 blank cell between the main text and the metadata.
 */
export function drawPrimaryWithMeta(
	canvas: Canvas,
	x: number,
	y: number,
	maxX: number,
	primary: string,
	primaryStyle: CellStyle,
	meta: string,
	metaStyle: CellStyle,
	ascii: boolean,
): void {
	const avail = Math.max(0, maxX - x);
	if (avail <= 0) return;
	if (!meta) {
		canvas.drawText(x, y, primary, primaryStyle, avail, true, ascii);
		return;
	}
	const metaW = visibleWidth(meta);
	const primaryBudget =
		avail > metaW + 8
			? avail - metaW - 1
			: Math.min(avail, Math.max(4, Math.floor(avail * 0.55)));
	const used = canvas.drawText(x, y, primary, primaryStyle, primaryBudget, true, ascii);
	const metaX = used > 0 ? x + used + 1 : x;
	if (metaX < maxX) {
		canvas.drawText(metaX, y, meta, metaStyle, maxX - metaX, true, ascii);
	}
}

export function pickStateIcon(state: string, icon: string, altIcon: string | undefined, now: number): string {
	if (state === "running" && altIcon) {
		return Math.floor(now / 500) % 2 === 0 ? icon : altIcon;
	}
	return icon;
}

export function memberDuration(member: MemberView, now: number): string {
	if (member.state === "waiting") {
		const start = member.waitStartedAt ?? member.lastEventAt;
		return formatDuration(Math.max(0, now - start));
	}
	if (member.state === "running" || member.state === "stuck") {
		const start = member.runStartedAt ?? member.lastEventAt;
		return formatDuration(Math.max(0, now - start));
	}
	if (member.state === "interrupted" && member.priorRunMs && member.priorRunMs > 0) {
		return formatDuration(member.priorRunMs);
	}
	if (member.state === "idle") {
		return formatShortDuration(now - member.lastEventAt);
	}
	return "";
}

export function recentMemberLines(member: MemberView, count: number): string[] {
	const out: string[] = [];
	if (member.recent?.length) out.push(...member.recent);
	if (member.lastText) out.push(member.lastText);
	if (out.length === 0 && member.preview) out.push(member.preview);
	return out.slice(-count);
}

export function latestMemberLine(member: MemberView): string {
	const lines = recentMemberLines(member, 1);
	return lines[0] ?? "";
}
