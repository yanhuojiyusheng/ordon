import { replaceControlCharacters, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { redactCommandSecrets } from "../../../workflow/report.js";
import type { CellStyle } from "../canvas.js";
import { formatClock } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import { fill, pickLang, type OrdonLanguage, TXT } from "../text.js";
import type { MemberView, TranscriptEntry, ViewSnapshot } from "../types.js";
import { DETAIL_EXPANDED_BLOCK_MAX_LINES, wrapLogLine, wrapLogLineDetailed } from "./shared.js";
import type { DetailVisualRow } from "./types.js";

const DETAIL_FOLD_THINKING_LINES = 14;
const DETAIL_FOLD_TOOL_ARG_LINES = 12;
const DETAIL_FOLD_TOOL_RESULT_LINES = 14;

function sanitizeLiveLines(raw: string): string[] {
	if (!raw) return [];
	const out = raw
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => redactCommandSecrets(replaceControlCharacters(stripTerminalSequences(line).replace(/\t/g, "  "))));
	while (out.length > 0 && out[0]!.trim() === "") out.shift();
	while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
	return out;
}

/**
 * True when the transcript's last reply already ends with the live streaming tail, comparing line by line so multi-line
 * tails are deduped too; the first live line may be a suffix of its persisted line while streaming mid-line.
 */
function replyEndsWithLiveText(replyLines: readonly string[], liveLines: readonly string[]): boolean {
	if (liveLines.length === 0 || replyLines.length < liveLines.length) return false;
	const offset = replyLines.length - liveLines.length;
	for (let i = 0; i < liveLines.length; i++) {
		const inTranscript = (replyLines[offset + i] ?? "").trim();
		const live = (liveLines[i] ?? "").trim();
		if (i === 0 ? !inTranscript.endsWith(live) : inTranscript !== live) return false;
	}
	return true;
}

interface CachedTranscriptRows {
	transcript: readonly TranscriptEntry[];
	expanded: boolean;
	innerW: number;
	lang: OrdonLanguage;
	ascii: boolean;
	palette: ViewPalette;
	hasMore: boolean;
	historyCapped: boolean;
	rows: DetailVisualRow[];
}

interface CachedEntryRows {
	styleKey: string;
	palette: ViewPalette;
	rows: DetailVisualRow[];
}

/**
 * Per-entry wrap cache: when a running member appends 1 new entry to `session.jsonl`, `DetailTranscriptCache` reuses
 * the earlier `TranscriptEntry` object references verbatim; caching wrapped rows per entry avoids re-wrapping all 240
 * entries (~35ms) on every append.
 */
const entryWrapCache = new WeakMap<TranscriptEntry, CachedEntryRows>();

let cachedTranscriptRows: CachedTranscriptRows | undefined;

export function buildDetailVisualRows(input: {
	isBoss: boolean;
	snapshot: ViewSnapshot;
	member: MemberView | undefined;
	transcript: readonly TranscriptEntry[] | undefined;
	hasMore?: boolean;
	historyCapped?: boolean;
	expanded: boolean;
	innerW: number;
	palette: ViewPalette;
	lang: OrdonLanguage;
}): DetailVisualRow[] {
	const { isBoss, snapshot, member, transcript, expanded, innerW, palette, lang } = input;
	const hasMore = Boolean(input.hasMore);
	const historyCapped = Boolean(input.historyCapped);
	const ascii = palette.ascii;
	const bodyW = Math.max(1, innerW - 2);

	const appendWrappedBlock = (
		target: DetailVisualRow[],
		lines: readonly string[],
		style: CellStyle,
		indent: string,
		foldLimit: number | undefined,
		foldSide: "bottom" | "top" = "bottom",
	): void => {
		const contentW = Math.max(1, innerW - visibleWidth(indent));
		const collapsedFold = foldLimit !== undefined && !expanded;
		const storeLimit = collapsedFold ? foldLimit : DETAIL_EXPANDED_BLOCK_MAX_LINES;
		if (foldSide === "top") {
			// Fold earlier lines above and show the latest `storeLimit` wrapped rows so live & long thinking always shows the newest reasoning.
			const tailRev: string[] = [];
			let total = 0;
			for (let i = lines.length - 1; i >= 0; i--) {
				const need = storeLimit - tailRev.length;
				const part = wrapLogLineDetailed(lines[i]!, contentW, need > 0 ? Number.MAX_SAFE_INTEGER : 0, true);
				total += part.total;
				if (need > 0 && part.lines.length > 0) {
					const takeFrom = Math.max(0, part.lines.length - need);
					for (let j = part.lines.length - 1; j >= takeFrom; j--) {
						tailRev.push(part.lines[j]!);
					}
				}
			}
			tailRev.reverse();
			if (collapsedFold && total > foldLimit) {
				target.push({
					text: `${indent}${fill(lang, TXT.detail.foldHintTop, { n: total - foldLimit })}`,
					style: palette.style("muted"),
				});
				for (const row of tailRev) {
					target.push({ text: `${indent}${row}`, style });
				}
				return;
			}
			if (total > storeLimit) {
				const extra = total - storeLimit;
				target.push({
					text: `${indent}${pickLang(lang, {
						en: `… (${extra} earlier ${extra === 1 ? "line" : "lines"} truncated · ${storeLimit}-row cap)`,
						zh: `…（上方 ${extra} 行已截断 · 上限 ${storeLimit} 行）`,
					})}`,
					style: palette.style("muted"),
				});
			}
			for (const row of tailRev) {
				target.push({ text: `${indent}${row}`, style });
			}
			return;
		}
		const wrapped: string[] = [];
		let total = 0;
		for (const line of lines) {
			// Walk the whole entry (countTotal) so hidden/truncated counts are exact while only `storeLimit` rows are stored.
			const part = wrapLogLineDetailed(line, contentW, Math.max(0, storeLimit - wrapped.length), true);
			if (part.lines.length > 0) wrapped.push(...part.lines);
			total += part.total;
		}
		if (collapsedFold && total > foldLimit) {
			for (let i = 0; i < foldLimit; i++) {
				target.push({ text: `${indent}${wrapped[i]!}`, style });
			}
			target.push({
				text: `${indent}${fill(lang, TXT.detail.foldHint, { n: total - foldLimit })}`,
				style: palette.style("muted"),
			});
			return;
		}
		for (const line of wrapped) {
			target.push({ text: `${indent}${line}`, style });
		}
		if (total > storeLimit) {
			// Expanded/plain blocks keep the hard row cap; say so explicitly instead of silently dropping the rest.
			const extra = total - storeLimit;
			target.push({
				text: `${indent}${pickLang(lang, {
					en: `… (+${extra} ${extra === 1 ? "line" : "lines"} truncated · ${storeLimit}-row cap)`,
					zh: `…（另有 ${extra} 行已截断 · 上限 ${storeLimit} 行）`,
				})}`,
				style: palette.style("muted"),
			});
		}
	};

	const formatTime = (ts: number | undefined): string => (ts ? ` · ${formatClock(ts)}` : "");

	const appendEntryRows = (target: DetailVisualRow[], entry: TranscriptEntry, addSpacer: boolean): void => {
		if (addSpacer) target.push({ text: "", style: palette.style("dim") });
		const timePart = formatTime(entry.ts);
		if (entry.kind === "input") {
			const icon = ascii ? ">" : "▶";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleInput)}${timePart}`,
				style: palette.style("accent", { bold: true }),
			});
			appendWrappedBlock(target, entry.lines, palette.style("text"), "  ", undefined);
		} else if (entry.kind === "thinking") {
			const icon = ascii ? "~" : "◇";
			const tag = entry.label ? ` · ${entry.label}` : "";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleThinking)}${tag}${timePart}`,
				style: palette.thinkingStyle({ bold: true }),
			});
			appendWrappedBlock(target, entry.lines, palette.thinkingStyle(), "  ", DETAIL_FOLD_THINKING_LINES, "top");
		} else if (entry.kind === "reply") {
			const icon = ascii ? "*" : "◆";
			const tag = entry.label ? ` · ${entry.label}` : "";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleReply)}${tag}${timePart}`,
				style: palette.style("success", { bold: true }),
			});
			appendWrappedBlock(target, entry.lines, palette.style("text"), "  ", undefined);
		} else if (entry.kind === "tool_call") {
			const icon = ascii ? ">" : "▸";
			const name = entry.label ? ` ${entry.label}` : "";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleTool)}${name}${timePart}`,
				style: palette.style("warning", { bold: true }),
			});
			if (entry.lines.length > 0) {
				appendWrappedBlock(target, entry.lines, palette.style("accent"), "  ", DETAIL_FOLD_TOOL_ARG_LINES);
			}
		} else if (entry.kind === "tool_result") {
			const icon = entry.isError ? (ascii ? "x" : "✗") : ascii ? "+" : "✓";
			const roleLbl = pickLang(lang, entry.isError ? TXT.detail.roleError : TXT.detail.roleResult);
			const name = entry.label ? ` ${entry.label}` : "";
			target.push({
				text: `${icon} ${roleLbl}${name}${timePart}`,
				style: palette.style(entry.isError ? "error" : "muted", { bold: true }),
			});
			appendWrappedBlock(
				target,
				entry.lines,
				palette.style(entry.isError ? "error" : "dim"),
				"  ",
				DETAIL_FOLD_TOOL_RESULT_LINES,
			);
		} else {
			const icon = ascii ? "*" : "⚙";
			const name = entry.label || pickLang(lang, TXT.detail.roleSystem);
			target.push({
				text: `${icon} ${name}${timePart}`,
				style: palette.style("dim"),
			});
			appendWrappedBlock(target, entry.lines, palette.style("dim"), "  ", DETAIL_FOLD_TOOL_RESULT_LINES);
		}
	};

	const isRunning = isBoss ? snapshot.boss.state === "running" : member?.state === "running";
	const rawLiveThinking = isBoss ? snapshot.boss.liveThinking : member?.liveThinking;
	const rawLiveReply = isBoss ? snapshot.boss.liveReply : member?.liveReply;
	const hasStructuredLive = Boolean(rawLiveThinking || rawLiveReply);
	const liveThinkingLines = rawLiveThinking ? sanitizeLiveLines(rawLiveThinking) : [];
	const liveReplyLines = rawLiveReply ? sanitizeLiveLines(rawLiveReply) : [];
	const runningTool = isBoss ? snapshot.boss.currentTool : member?.currentTool;

	if (transcript && transcript.length > 0) {
		let baseRows: DetailVisualRow[];
		if (
			cachedTranscriptRows &&
			cachedTranscriptRows.transcript === transcript &&
			cachedTranscriptRows.expanded === expanded &&
			cachedTranscriptRows.innerW === innerW &&
			cachedTranscriptRows.lang === lang &&
			cachedTranscriptRows.ascii === ascii &&
			cachedTranscriptRows.palette === palette &&
			cachedTranscriptRows.hasMore === hasMore &&
			cachedTranscriptRows.historyCapped === historyCapped
		) {
			baseRows = cachedTranscriptRows.rows;
		} else {
			baseRows = [];
			if (historyCapped || hasMore) {
				baseRows.push({
					text: pickLang(lang, historyCapped ? TXT.detail.historyCapHint : TXT.detail.historyMoreHint),
					style: palette.style("dim"),
				});
				baseRows.push({ text: "", style: palette.style("dim") });
			}
			const styleKey = `${innerW}|${expanded ? 1 : 0}|${lang}|${ascii ? 1 : 0}`;
			for (let idx = 0; idx < transcript.length; idx++) {
				const entry = transcript[idx]!;
				if (idx > 0) baseRows.push({ text: "", style: palette.style("dim") });
				const hit = entryWrapCache.get(entry);
				if (hit && hit.styleKey === styleKey && hit.palette === palette) {
					for (const r of hit.rows) baseRows.push(r);
				} else {
					const entryRows: DetailVisualRow[] = [];
					appendEntryRows(entryRows, entry, false);
					entryWrapCache.set(entry, { styleKey, palette, rows: entryRows });
					for (const r of entryRows) baseRows.push(r);
				}
			}
			cachedTranscriptRows = {
				transcript,
				expanded,
				innerW,
				lang,
				ascii,
				palette,
				hasMore,
				historyCapped,
				rows: baseRows,
			};
		}

		// Supplement live in-flight streaming output (or a just-ended tail not yet flushed into session.jsonl).
		// Only dedupe against assistant blocks at the very tail of `transcript` (after the last input/tool_result/system),
		// so a new turn's live thinking/reply is never swallowed by an earlier turn and hands over cleanly once persisted.
		let tailStart = transcript.length;
		while (tailStart > 0) {
			const k = transcript[tailStart - 1]!.kind;
			if (k === "input" || k === "tool_result" || k === "system") break;
			tailStart -= 1;
		}
		const trailingAssistant = transcript.slice(tailStart);

		const liveExtra: TranscriptEntry[] = [];
		if (hasStructuredLive) {
			if (liveThinkingLines.length > 0) {
				const lastThinking = [...trailingAssistant].reverse().find((e) => e.kind === "thinking");
				if (!lastThinking || !replyEndsWithLiveText(lastThinking.lines, liveThinkingLines)) {
					liveExtra.push({
						kind: "thinking",
						...(isRunning && liveReplyLines.length === 0 ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
						lines: liveThinkingLines,
					});
				}
			}
			if (liveReplyLines.length > 0) {
				const lastReply = [...trailingAssistant].reverse().find((e) => e.kind === "reply");
				if (!lastReply || !replyEndsWithLiveText(lastReply.lines, liveReplyLines)) {
					liveExtra.push({
						kind: "reply",
						...(isRunning ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
						lines: liveReplyLines,
					});
				}
			}
		} else {
			// Legacy/test-stub fallback when only single-line `liveTail` / `lastText` is populated.
			const rawLiveText = (isBoss ? snapshot.boss.liveTail : member?.lastText)?.trim();
			const liveText = rawLiveText ? redactCommandSecrets(rawLiveText) : undefined;
			if (liveText) {
				const lastTextBlock = [...transcript].reverse().find((e) => e.kind === "reply" || e.kind === "thinking");
				const liveLines = liveText.split(/\r?\n/);
				if (!lastTextBlock || !replyEndsWithLiveText(lastTextBlock.lines, liveLines)) {
					liveExtra.push({
						kind: "reply",
						...(isRunning ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
						lines: liveLines,
					});
				}
			}
		}
		if (runningTool) {
			const lastEntry = liveExtra.at(-1) ?? transcript.at(-1);
			const runningName = runningTool.split(/\s+/)[0] ?? runningTool;
			const alreadyShowing = lastEntry?.kind === "tool_call" && lastEntry.label === runningName;
			if (!alreadyShowing) {
				liveExtra.push({
					kind: "tool_call",
					label: `${runningName} · ${pickLang(lang, TXT.detail.liveTag)}`,
					lines: runningTool.length > runningName.length ? [runningTool.slice(runningName.length).trim()] : [],
				});
			}
		}

		if (liveExtra.length === 0) return baseRows;
		const rows = baseRows.slice();
		for (const entry of liveExtra) {
			appendEntryRows(rows, entry, true);
		}
		return rows;
	}

	const rows: DetailVisualRow[] = [];

	// Brand-new session still streaming its very first turn before `session.jsonl` exists: show structured live blocks smoothly.
	if (liveThinkingLines.length > 0 || liveReplyLines.length > 0) {
		const liveEntries: TranscriptEntry[] = [];
		if (liveThinkingLines.length > 0) {
			liveEntries.push({
				kind: "thinking",
				...(isRunning && liveReplyLines.length === 0 ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
				lines: liveThinkingLines,
			});
		}
		if (liveReplyLines.length > 0) {
			liveEntries.push({
				kind: "reply",
				...(isRunning ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
				lines: liveReplyLines,
			});
		}
		if (runningTool) {
			const runningName = runningTool.split(/\s+/)[0] ?? runningTool;
			liveEntries.push({
				kind: "tool_call",
				label: `${runningName} · ${pickLang(lang, TXT.detail.liveTag)}`,
				lines: runningTool.length > runningName.length ? [runningTool.slice(runningName.length).trim()] : [],
			});
		}
		for (let i = 0; i < liveEntries.length; i++) {
			appendEntryRows(rows, liveEntries[i]!, i > 0);
		}
		return rows;
	}

	// Fallback when no session transcript or structured live stream is available (e.g. unit-test snapshot stubs):
	// wrap every line cleanly to `innerW` instead of right-clipping at the border.
	const rawLogs = isBoss
		? [...snapshot.boss.recent, ...(snapshot.boss.liveTail ? [snapshot.boss.liveTail] : [])]
		: [...(member?.recent ?? []), ...(member?.lastText ? [member.lastText] : [])];
	for (let i = 0; i < rawLogs.length; i++) {
		const raw = redactCommandSecrets(rawLogs[i]!);
		const isTool = raw.startsWith("▸ ") || raw.startsWith("$ ");
		const isLatest = i === rawLogs.length - 1;
		const style = isTool ? palette.style("accent") : isLatest ? palette.style("text") : palette.style("dim");
		const wrapped = wrapLogLine(raw, Math.max(1, bodyW + 2));
		for (const part of wrapped) {
			rows.push({ text: part, style });
		}
	}
	return rows;
}
