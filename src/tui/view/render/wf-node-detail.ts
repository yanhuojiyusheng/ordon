import { roleLabel } from "../../../rack/rack-protocol.js";
import { redactCommandSecrets } from "../../../workflow/report.js";
import type { Canvas } from "../canvas.js";
import { formatDuration } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import { fill, labelPrefix, pickLang, type StewardLanguage, TXT } from "../text.js";
import type { GateOutputView, TranscriptEntry, ViewSnapshot, ViewWfNode, ViewWorkflow } from "../types.js";
import { wfClock, wfNodeVisual, wfStateWord } from "../wf-draw.js";
import { wfStateIcon } from "../wf-layout.js";
import { memberDuration, wrapLogLine } from "./shared.js";
import { buildDetailVisualRows } from "./transcript-rows.js";
import type { DetailVisualRow } from "./types.js";

/**
 * Render output view for a node selected in the Workflows graph (`Enter` on a node):
 * - `agent` node: shows the executing member's transcript/live output identically to main-view role detail
 *   (bottom-anchored scrolling, `e` expand/fold tools, `t` toggles to the bound step task).
 * - `run` (gate) node: shows each shell check's status, duration/exit/cache metadata, summary, and live or
 *   persisted acceptance log lines (bottom-anchored scrolling so streaming output tracks the newest lines).
 * - `external` node: displays the upstream workflow reference summary.
 */
export function drawWorkflowNodeOutputContent(input: {
	canvas: Canvas;
	innerX: number;
	startY: number;
	maxY: number;
	innerW: number;
	palette: ViewPalette;
	lang: StewardLanguage;
	snapshot: ViewSnapshot;
	wf: ViewWorkflow;
	node: ViewWfNode;
	transcript: readonly TranscriptEntry[] | undefined;
	hasMore?: boolean;
	historyCapped?: boolean;
	expanded: boolean;
	gateOutput: GateOutputView | undefined;
	scroll: number;
	now: number;
}): number {
	const { canvas, innerX, startY, maxY, innerW, palette, lang, snapshot, wf, node, transcript, hasMore, historyCapped, expanded, gateOutput, scroll, now } = input;
	const ascii = palette.ascii;
	const hLineChar = ascii ? "-" : "─";
	let curY = startY;

	if (node.kind === "external") {
		canvas.drawText(
			innerX,
			curY,
			fill(lang, TXT.wf.externalNode, { id: node.id }),
			palette.style("muted"),
			innerW,
			true,
			ascii,
		);
		return 0;
	}

	const vis = wfNodeVisual(node);
	const isQueuedGate = node.state === "running" && node.gateQueuePos !== undefined;
	const runSince = node.state === "running" && !isQueuedGate ? (node.startedAt ?? (node.kind === "run" ? node.updatedAt : undefined)) : undefined;
	const stateIcon = isQueuedGate ? (ascii ? "~" : "◌") : wfStateIcon(node.state, ascii);
	const stateText = isQueuedGate
		? fill(lang, TXT.wf.gateQueuedInspector, {
				pos: node.gateQueuePos!,
				dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
			})
		: runSince !== undefined
			? `${wfStateWord(node, lang)} ${wfClock(now - runSince)}`
			: wfStateWord(node, lang);

	if (node.kind === "run") {
		// Gate header metadata
		const roundPart = wf.round > 1 ? ` · ${fill(lang, TXT.wf.round, { round: wf.round, rework: wf.reworkCount })}` : "";
		const actPart = node.activations > 1 ? ` · ${ascii ? "x" : "×"}${node.activations}` : "";
		const headLine = `${stateIcon} ${node.id} · ${stateText}${roundPart}${actPart}`;
		if (curY <= maxY) {
			canvas.drawText(innerX, curY++, headLine, palette.style(vis.color, { bold: true }), innerW, true, ascii);
		}
		if (node.run?.length && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${pickLang(lang, TXT.wf.labelRun)}: $ ${node.run.join(" ; ")}`,
				palette.style("muted"),
				innerW,
				true,
				ascii,
			);
		}
		if (node.blockReason && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${pickLang(lang, TXT.wf.labelBlocked)}: ${node.blockReason}`,
				palette.style("error"),
				innerW,
				true,
				ascii,
			);
		} else if (node.outputSummary && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${pickLang(lang, TXT.wf.labelOut)}: ${node.outputSummary}`,
				palette.style("muted"),
				innerW,
				true,
				ascii,
			);
		}
		if (curY <= maxY) {
			canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
		}

		const logRows = Math.max(0, maxY - curY + 1);
		if (logRows <= 0) return 0;

		const rows: DetailVisualRow[] = [];
		const entries = gateOutput?.entries ?? [];
		if (isQueuedGate && entries.length > 0) {
			rows.push({
				text: fill(lang, TXT.wf.gateQueuedDetail, {
					pos: node.gateQueuePos!,
					dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
				}),
				style: palette.style("warning", { bold: true }),
			});
			rows.push({ text: "", style: palette.style("dim") });
		}
		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx]!;
			if (idx > 0) rows.push({ text: "", style: palette.style("dim") });
			const badge =
				entry.status === "passed" || entry.status === "cached"
					? ascii ? "+" : "✓"
					: entry.status === "failed"
						? ascii ? "x" : "✗"
						: entry.status === "running"
							? ascii ? "*" : "●"
							: ascii ? "o" : "○";
			const badgeStyle =
				entry.status === "passed" || entry.status === "cached"
					? palette.style("success", { bold: true })
					: entry.status === "failed"
						? palette.style("error", { bold: true })
						: entry.status === "running"
							? palette.style("accent", { bold: true })
							: palette.style("dim", { bold: true });
			const metaParts: string[] = [];
			if (entry.status === "cached") {
				metaParts.push(fill(lang, TXT.wf.gateCached, { from: entry.cachedFrom ?? "cache" }));
			} else {
				if (entry.exitCode !== undefined && entry.exitCode !== null) metaParts.push(`exit ${entry.exitCode}`);
				if (entry.durationMs !== undefined) {
					metaParts.push(formatDuration(entry.durationMs));
				} else if (entry.status === "running" && runSince !== undefined) {
					metaParts.push(wfClock(now - runSince));
				}
			}
			const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
			for (const part of wrapLogLine(`${badge} $ ${entry.command}${metaSuffix}`, innerW)) {
				rows.push({ text: part, style: badgeStyle });
			}
			if (entry.displayPath) {
				for (const part of wrapLogLine(`  ${entry.displayPath}`, innerW)) {
					rows.push({ text: part, style: palette.style("dim") });
				}
			}
			if (entry.summary?.length) {
				const sumText = entry.summary.map((s) => `${s.name}: ${s.status}`).join(" · ");
				for (const part of wrapLogLine(`  ${sumText}`, innerW)) {
					rows.push({ text: part, style: palette.style("muted") });
				}
			}
			if (entry.lines.length > 0) {
				for (const rawLine of entry.lines) {
					if (!rawLine.trim()) {
						rows.push({ text: "", style: palette.style("dim") });
						continue;
					}
					const lineStyle =
						entry.status === "failed" &&
						/\berror\b|\bFAIL\b|\bAssertionError\b|TS\d+:|SyntaxError|TypeError|ReferenceError/i.test(rawLine)
							? palette.style("error")
							: palette.style("text");
					for (const part of wrapLogLine(rawLine, innerW)) {
						rows.push({ text: part, style: lineStyle });
					}
				}
			} else if (entry.errorSnippet) {
				for (const part of wrapLogLine(`  ${entry.errorSnippet}`, innerW)) {
					rows.push({ text: part, style: palette.style("error") });
				}
			} else if (entry.status === "running") {
				rows.push({ text: `  ${pickLang(lang, TXT.wf.gateRunningEmpty)}`, style: palette.style("dim") });
			} else if (entry.status !== "waiting" && entry.status !== "cached") {
				rows.push({ text: `  ${pickLang(lang, TXT.wf.gateNoLog)}`, style: palette.style("dim") });
			}
		}

		if (rows.length === 0) {
			const emptyText = isQueuedGate
				? fill(lang, TXT.wf.gateQueuedDetail, {
						pos: node.gateQueuePos!,
						dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
					})
				: node.state === "running"
					? pickLang(lang, TXT.wf.gateRunningEmpty)
					: node.state === "skipped"
						? pickLang(lang, TXT.wf.gateSkipped)
						: pickLang(lang, TXT.wf.gateWaiting);
			canvas.drawText(
				innerX,
				curY,
				emptyText,
				isQueuedGate ? palette.style("warning", { bold: true }) : palette.style("dim"),
				innerW,
				true,
				ascii,
			);
			return 0;
		}

		const maxOffset = Math.max(0, rows.length - logRows);
		const clampedScroll = Math.max(0, Math.min(scroll, maxOffset));
		const start = Math.max(0, rows.length - logRows - clampedScroll);
		const slice = rows.slice(start, start + logRows);
		for (let i = 0; i < slice.length; i++) {
			const row = slice[i]!;
			canvas.drawText(innerX, curY + i, row.text, row.style, innerW, false, ascii);
		}
		return maxOffset;
	}

	// Agent node: mirror the main-view role detail pane (member output/transcript + live streaming tail).
	const executor = node.executor;
	const isBoss = executor === "boss";
	const member =
		!isBoss && executor ? snapshot.departments.flatMap((d) => d.members).find((m) => m.name === executor) : undefined;
	const whoPart = `${node.label}${node.role ? ` (${roleLabel(node.role, lang)})` : ""}`;
	const taskPart = node.taskId ? ` · ${node.taskId}` : "";
	const headLine = `${stateIcon} ${node.id} · ${stateText} · ${whoPart}${taskPart}`;
	if (curY <= maxY) {
		canvas.drawText(innerX, curY++, headLine, palette.style(vis.color, { bold: true }), innerW, true, ascii);
	}
	if (member && curY <= maxY) {
		const stVis = palette.stateVisual(member.state);
		const placeholder = pickLang(lang, TXT.detail.defaultValue);
		const baseModel = member.model ?? snapshot.boss.model ?? placeholder;
		const effThinking = member.thinkingLevel ?? snapshot.boss.thinkingLevel ?? placeholder;
		const statusLine = fill(lang, TXT.detail.memberState, {
			head: `${stVis.icon} ${stVis.label}`,
			dur: memberDuration(member, now),
			active: "",
			model: baseModel,
			thinking: effThinking,
		});
		canvas.drawText(innerX, curY++, statusLine, palette.style("muted"), innerW, true, ascii);
		if (member.taskText && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${labelPrefix(lang, "taskContent")}${redactCommandSecrets(member.taskText).replace(/\s+/g, " ")}`,
				palette.style("muted"),
				innerW,
				true,
				ascii,
			);
		}
	} else if (node.goal && curY <= maxY) {
		canvas.drawText(
			innerX,
			curY++,
			`${pickLang(lang, TXT.wf.labelGoal)}: ${node.goal}`,
			palette.style("muted"),
			innerW,
			true,
			ascii,
		);
	}
	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
	}

	const logRows = Math.max(0, maxY - curY + 1);
	if (logRows <= 0) return 0;

	if (!executor) {
		canvas.drawText(innerX, curY, pickLang(lang, TXT.wf.noExecutor), palette.style("dim"), innerW, true, ascii);
		return 0;
	}

	const visualRows = buildDetailVisualRows({
		isBoss,
		snapshot,
		member,
		transcript,
		hasMore,
		historyCapped,
		expanded,
		innerW,
		palette,
		lang,
	});
	if (visualRows.length === 0) {
		const fallbackMsg = node.outputSummary ? `${pickLang(lang, TXT.wf.labelOut)}: ${node.outputSummary}` : pickLang(lang, TXT.detail.noRecentOutput);
		canvas.drawText(innerX, curY, fallbackMsg, palette.style("dim"), innerW, true, ascii);
		return 0;
	}

	const maxOffset = Math.max(0, visualRows.length - logRows);
	const clampedScroll = Math.max(0, Math.min(scroll, maxOffset));
	const start = Math.max(0, visualRows.length - logRows - clampedScroll);
	const slice = visualRows.slice(start, start + logRows);
	for (let i = 0; i < slice.length; i++) {
		const row = slice[i]!;
		canvas.drawText(innerX, curY + i, row.text, row.style, innerW, false, ascii);
	}
	return maxOffset;
}
