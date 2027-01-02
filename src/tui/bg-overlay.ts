/**
 * Half-screen interactive `/ordon bg` overlay for inspecting background commands (`bg_task`) and their live output.
 *
 * Layout (anchored to the bottom half of the terminal):
 * - Left pane: all running and recent background tasks across boss and sitting managers (↑/↓ switches selection);
 * - Right pane: top row(s) show the full command, followed by a divider and the live scrollable redacted output
 *   (Enter or → focuses the output pane to scroll ↑/↓/PgUp/PgDn/g/G; ← or Esc returns to the task list; Esc closes).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	matchesKey,
	type OverlayHandle,
	sliceByColumn,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type BilingualText, pickLang, type OrdonLanguage } from "../i18n/index.js";
import type { BgTaskView } from "../workflow/bg-tasks.js";
import type { GateQueueSnapshot } from "../workflow/gate-queue.js";
import { formatDuration } from "../workflow/metrics.js";
import { redactCommandSecrets } from "../workflow/report.js";
import { errorScreenLines, summarizeTuiError } from "./fault.js";
import { Canvas, type CellStyle, sanitizeCellText } from "./view/canvas.js";
import { createPalette, type ViewPalette, type ViewThemeLike } from "./view/palette.js";
import type { ViewConfig } from "./view/types.js";

/** Minimum interval between reactive redraws when background task state or output changes. */
const LIVE_CHANGE_POLL_MS = 250;
/** Passive elapsed-clock tick while tasks are running/queued (matches OrdonUI 1s passive cadence so half-screen overlays do not re-layout multi-thousand-message chat transcripts at 5fps). */
const LIVE_CLOCK_TICK_MS = 1_000;
const SPLIT_MIN_WIDTH = 60;
const MAX_OUTPUT_LINES = 2_000;

export type BgOverlayFocus = "list" | "output";

export interface BgTaskOutputSlice {
	lines: string[];
	totalLines: number;
	truncated: boolean;
}

export interface BgOverlayHostBridge {
	getCtx(): ExtensionContext | undefined;
	getTasks(): BgTaskView[];
	getQueueSnapshot?(): GateQueueSnapshot | undefined;
	readOutput(id: string, maxLines?: number): BgTaskOutputSlice;
	ownerLabel(owner: string): string;
	getViewConfig(): ViewConfig | undefined;
	getLanguage?(): OrdonLanguage;
	subscribe?(onChange: () => void): () => void;
}

export interface BgOverlayRenderState {
	tasks: readonly BgTaskView[];
	queueSnapshot?: GateQueueSnapshot;
	selectedId: string | undefined;
	focus: BgOverlayFocus;
	listScroll: number;
	outputScroll: number;
	followBottom: boolean;
	output: BgTaskOutputSlice;
	ownerLabel: (owner: string) => string;
	now: number;
	lang: OrdonLanguage;
	/** Written back during render so key/mouse handlers clamp scrolling and perform hit-testing accurately. */
	metricsOut?: BgOverlayMetrics;
}

export interface BgOverlayMetrics {
	split: boolean;
	splitX: number;
	bodyTop: number;
	bodyHeight: number;
	listItemHeight: number;
	listScroll: number;
	maxOutputScroll: number;
	effectiveOutputScroll: number;
	outputViewportHeight: number;
	selectedIndex: number;
	selectedId: string | undefined;
}

const COPY = {
	title: { en: "Background Tasks", zh: "后台任务" },
	running: { en: "{n} running", zh: "{n} 运行中" },
	queued: { en: "{n} queued", zh: "{n} 排队中" },
	total: { en: "{n} total", zh: "共 {n} 项" },
	empty: { en: "No running or recent background tasks.", zh: "当前没有运行中或近期的后台任务。" },
	waitingQueue: { en: "(queued in host execution queue — will start once headroom opens…)", zh: "（已在宿主执行队列中排队，系统负载允许后自动启动…）" },
	waitingOutput: { en: "(waiting for output…)", zh: "（等待命令输出…）" },
	noOutput: { en: "(no output)", zh: "（无输出）" },
	truncatedHint: { en: "… earlier output truncated (see log file)", zh: "… 较早输出已截断（完整内容见日志文件）" },
	liveTag: { en: "live", zh: "实时" },
	statusQueued: { en: "queued", zh: "排队中" },
	statusRunning: { en: "running", zh: "运行中" },
	statusPassed: { en: "passed", zh: "成功" },
	statusFailed: { en: "failed", zh: "失败" },
	statusTimedOut: { en: "timed out", zh: "超时" },
	statusCancelled: { en: "cancelled", zh: "已取消" },
	hintList: { en: "↑↓ switch · Enter/→ view output · Esc close", zh: "↑↓ 切换任务 · Enter/→ 查看输出 · Esc 关闭" },
	hintListEmpty: { en: "Esc close", zh: "Esc 关闭" },
	hintOutput: { en: "↑↓/PgUp/PgDn scroll · g/G top/bottom · ←/Esc back to list", zh: "↑↓/PgUp/PgDn 滚动 · g/G 顶/底 · ←/Esc 返回列表" },
	readFailed: { en: "Failed to read background tasks · press Esc to close", zh: "后台任务读取失败 · 按 Esc 关闭" },
	reason: { en: "Reason: {reason}", zh: "原因: {reason}" },
} as const satisfies Record<string, BilingualText>;

function fillCopy(lang: OrdonLanguage, text: BilingualText, vars: Record<string, string | number>): string {
	return pickLang(lang, text).replace(/\{(\w+)\}/g, (_m, k: string) => String(vars[k] ?? ""));
}

/** Compute the half-screen overlay row count matching Pi's `maxHeight: "50%"`. */
export function bgOverlayHeight(termRows: number): number {
	const safeRows = Math.max(12, Math.floor(termRows || 24));
	return Math.max(6, Math.floor(safeRows * 0.5));
}

/** Wrap a single logical line cleanly into display-width chunks without splitting wide CJK characters. */
function wrapLineByWidth(line: string, width: number): string[] {
	const clean = sanitizeCellText(line).replace(/\t/g, "  ");
	if (width <= 0) return [""];
	if (!clean) return [""];
	if (visibleWidth(clean) <= width) return [clean];
	const out: string[] = [];
	let rest = clean;
	while (rest.length > 0) {
		if (visibleWidth(rest) <= width) {
			out.push(rest);
			break;
		}
		const chunk = sliceByColumn(rest, 0, width, true);
		if (!chunk) {
			// Guard against an unslicable wide cluster when width === 1.
			out.push(rest.slice(0, 1));
			rest = rest.slice(1);
			continue;
		}
		out.push(chunk);
		rest = rest.slice(chunk.length);
	}
	return out;
}

function statusVisual(
	status: BgTaskView["status"],
	palette: ViewPalette,
	now: number,
	lang: OrdonLanguage,
): { icon: string; label: string; style: CellStyle } {
	const ascii = palette.ascii;
	switch (status) {
		case "queued": {
			const pulse = Math.floor(now / 1_000) % 2 === 0;
			return {
				icon: ascii ? "~" : pulse ? "◌" : "○",
				label: pickLang(lang, COPY.statusQueued),
				style: palette.style("warning", { bold: true }),
			};
		}
		case "running": {
			const pulse = Math.floor(now / 1_000) % 2 === 0;
			return {
				icon: ascii ? "*" : pulse ? "●" : "◉",
				label: pickLang(lang, COPY.statusRunning),
				style: palette.style("accent", { bold: true }),
			};
		}
		case "passed":
			return {
				icon: ascii ? "+" : "✓",
				label: pickLang(lang, COPY.statusPassed),
				style: palette.style("success", { bold: true }),
			};
		case "failed":
			return {
				icon: ascii ? "x" : "✗",
				label: pickLang(lang, COPY.statusFailed),
				style: palette.style("error", { bold: true }),
			};
		case "timed_out":
			return {
				icon: ascii ? "!" : "⚠",
				label: pickLang(lang, COPY.statusTimedOut),
				style: palette.style("warning", { bold: true }),
			};
		case "cancelled":
			return {
				icon: ascii ? "-" : "■",
				label: pickLang(lang, COPY.statusCancelled),
				style: palette.style("muted"),
			};
	}
}

interface CachedBgWrappedOutput {
	taskId: string;
	lines: readonly string[];
	lineCount: number;
	firstLine: string | undefined;
	lastLine: string | undefined;
	truncated: boolean;
	innerW: number;
	lang: OrdonLanguage;
	palette: ViewPalette;
	rows: Array<{ text: string; style: CellStyle }>;
}

let cachedBgWrappedOutput: CachedBgWrappedOutput | undefined;

function sameLineContents(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	const len = a.length;
	if (len !== b.length) return false;
	for (let i = 0; i < len; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function buildWrappedBgOutput(
	taskId: string,
	output: BgTaskOutputSlice,
	innerW: number,
	lang: OrdonLanguage,
	palette: ViewPalette,
): Array<{ text: string; style: CellStyle }> {
	const lineCount = output.lines.length;
	const firstLine = lineCount > 0 ? output.lines[0] : undefined;
	const lastLine = lineCount > 0 ? output.lines[lineCount - 1] : undefined;
	if (
		cachedBgWrappedOutput &&
		cachedBgWrappedOutput.taskId === taskId &&
		cachedBgWrappedOutput.lineCount === lineCount &&
		cachedBgWrappedOutput.firstLine === firstLine &&
		cachedBgWrappedOutput.lastLine === lastLine &&
		cachedBgWrappedOutput.truncated === output.truncated &&
		cachedBgWrappedOutput.innerW === innerW &&
		cachedBgWrappedOutput.lang === lang &&
		cachedBgWrappedOutput.palette === palette &&
		sameLineContents(cachedBgWrappedOutput.lines, output.lines)
	) {
		return cachedBgWrappedOutput.rows;
	}
	const wrappedOut: Array<{ text: string; style: CellStyle }> = [];
	if (output.truncated) {
		wrappedOut.push({ text: pickLang(lang, COPY.truncatedHint), style: palette.style("dim", { italic: true }) });
	}
	const textStyle = palette.style("text");
	for (const rawLine of output.lines) {
		for (const chunk of wrapLineByWidth(redactCommandSecrets(rawLine), innerW)) {
			wrappedOut.push({ text: chunk, style: textStyle });
		}
	}
	cachedBgWrappedOutput = {
		taskId,
		lines: [...output.lines],
		lineCount,
		firstLine,
		lastLine,
		truncated: output.truncated,
		innerW,
		lang,
		palette,
		rows: wrappedOut,
	};
	return wrappedOut;
}

/** Pure canvas renderer for the half-screen `/ordon bg` overlay (unit-testable without a TTY). */
export function renderBgOverlayLines(
	width: number,
	height: number,
	palette: ViewPalette,
	state: BgOverlayRenderState,
): string[] {
	const W = Math.max(20, Math.floor(width));
	const H = Math.max(6, Math.floor(height));
	const ascii = palette.ascii;
	const lang = state.lang;
	const canvas = new Canvas(W, H);

	const tasks = state.tasks;
	const selectedIdx =
		tasks.length === 0
			? -1
			: Math.max(
					0,
					state.selectedId ? Math.max(0, tasks.findIndex((t) => t.id === state.selectedId)) : 0,
				);
	const selected = selectedIdx >= 0 ? tasks[selectedIdx] : undefined;
	const runningCount = tasks.filter((t) => t.status === "running").length;
	const queuedCount = tasks.filter((t) => t.status === "queued").length;

	const split = W >= SPLIT_MIN_WIDTH && tasks.length > 0;
	const leftW = split ? Math.max(22, Math.min(34, Math.floor((W - 3) * 0.32))) : Math.max(1, W - 2);
	const splitX = split ? 1 + leftW : -1;
	const bodyTop = 1;
	const bodyH = Math.max(1, H - 2);

	const borderMuted = palette.style("borderMuted");
	const borderActive = palette.style("accent", { bold: true });
	const hLine = ascii ? "-" : "─";
	const vLine = ascii ? "|" : "│";

	// Outer frame (rectangular single-line box)
	canvas.setCell(0, 0, ascii ? "+" : "┌", borderMuted);
	canvas.drawHLine(1, 0, Math.max(0, W - 2), hLine, borderMuted);
	canvas.setCell(W - 1, 0, ascii ? "+" : "┐", borderMuted);
	canvas.drawVLine(0, 1, bodyH, vLine, borderMuted);
	canvas.drawVLine(W - 1, 1, bodyH, vLine, borderMuted);
	canvas.setCell(0, H - 1, ascii ? "+" : "└", borderMuted);
	canvas.drawHLine(1, H - 1, Math.max(0, W - 2), hLine, borderMuted);
	canvas.setCell(W - 1, H - 1, ascii ? "+" : "┘", borderMuted);

	if (split) {
		const divStyle = state.focus === "output" ? borderActive : borderMuted;
		canvas.setCell(splitX, 0, ascii ? "+" : "┬", borderMuted);
		canvas.drawVLine(splitX, bodyTop, bodyH, vLine, divStyle);
		canvas.setCell(splitX, H - 1, ascii ? "+" : "┴", borderMuted);
	}

	// Top bar title + counts + shared host execution queue pressure (drawn after `┬` so never clipped by divider).
	const titleBits = [pickLang(lang, COPY.title)];
	if (runningCount > 0) titleBits.push(fillCopy(lang, COPY.running, { n: runningCount }));
	if (queuedCount > 0) titleBits.push(fillCopy(lang, COPY.queued, { n: queuedCount }));
	titleBits.push(fillCopy(lang, COPY.total, { n: tasks.length }));
	const qSnap = state.queueSnapshot;
	const pRunning = qSnap?.pressureRunningCount ?? 0;
	const pQueued = qSnap?.pressureQueuedCount ?? 0;
	if (qSnap && (qSnap.runningCount > 0 || qSnap.queuedCount > 0 || pRunning > 0 || pQueued > 0)) {
		const cpuStr = qSnap.lastSample ? ` · CPU ${Math.round(qSnap.lastSample.cpuRatio * 100)}%` : "";
		const memStr = qSnap.lastSample
			? ` · Mem ${(qSnap.lastSample.availableMemBytes / (1024 * 1024 * 1024)).toFixed(1)}G`
			: "";
		const qParts: string[] = [];
		if (qSnap.runningCount > 0 || qSnap.queuedCount > 0) {
			qParts.push(`Q ${qSnap.runningCount}/${qSnap.maxConcurrency}${qSnap.queuedCount > 0 ? `+${qSnap.queuedCount}q` : ""}`);
		}
		if (pRunning > 0 || pQueued > 0) {
			qParts.push(`Bash ${pRunning}${pQueued > 0 ? `+${pQueued}q` : ""}`);
		}
		titleBits.push(`${qParts.join(" · ")}${cpuStr}${memStr}`);
	}
	const titleText = ` ${titleBits.join(" · ")} `;
	const rightTag = " /ordon bg ";
	const rightTagW = visibleWidth(rightTag);
	const titleMaxW = Math.max(4, W - 4 - (W >= rightTagW + 18 ? rightTagW : 0));
	canvas.drawText(2, 0, titleText, palette.style("accent", { bold: true }), titleMaxW, true, ascii);
	if (W >= rightTagW + 18) {
		canvas.drawText(W - 2 - rightTagW, 0, rightTag, palette.style("dim"), rightTagW, false, ascii);
	}

	const metrics: BgOverlayMetrics = {
		split,
		splitX,
		bodyTop,
		bodyHeight: bodyH,
		listItemHeight: bodyH >= 4 ? 2 : 1,
		listScroll: 0,
		maxOutputScroll: 0,
		effectiveOutputScroll: 0,
		outputViewportHeight: Math.max(1, bodyH - 2),
		selectedIndex: selectedIdx,
		selectedId: selected?.id,
	};

	if (tasks.length === 0) {
		const emptyMsg = pickLang(lang, COPY.empty);
		const cx = Math.max(2, Math.floor((W - visibleWidth(emptyMsg)) / 2));
		const cy = bodyTop + Math.floor(bodyH / 2);
		canvas.drawText(cx, cy, emptyMsg, palette.style("muted"), Math.max(1, W - 4), true, ascii);
		const hint = ` ${pickLang(lang, COPY.hintListEmpty)} `;
		canvas.drawText(2, H - 1, hint, palette.style("dim"), Math.max(1, W - 4), true, ascii);
		if (state.metricsOut) Object.assign(state.metricsOut, metrics);
		return canvas.toLines();
	}

	// Render left task list (always in split mode, or when focused on list in narrow single-pane mode).
	const drawList = split || state.focus === "list";
	if (drawList) {
		const listX = 1;
		const listW = split ? leftW : Math.max(1, W - 2);
		const itemH = bodyH >= 4 ? 2 : 1;
		metrics.listItemHeight = itemH;
		const visibleSlots = Math.max(1, Math.floor(bodyH / itemH));
		let listScroll = Math.max(0, Math.min(state.listScroll, Math.max(0, tasks.length - visibleSlots)));
		if (selectedIdx >= 0) {
			if (selectedIdx < listScroll) listScroll = selectedIdx;
			else if (selectedIdx >= listScroll + visibleSlots) listScroll = selectedIdx - visibleSlots + 1;
		}
		metrics.listScroll = listScroll;

		const listFocused = state.focus === "list";
		canvas.withClip({ x: listX, y: bodyTop, w: listW, h: bodyH }, () => {
			for (let slot = 0; slot < visibleSlots; slot += 1) {
				const idx = listScroll + slot;
				const task = tasks[idx];
				if (!task) break;
				const y = bodyTop + slot * itemH;
				const isSelected = idx === selectedIdx;
				const vis = statusVisual(task.status, palette, state.now, lang);
				const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? state.now) - (task.enqueuedAt ?? task.startedAt)));
				const who = sanitizeCellText(state.ownerLabel(task.owner));
				const pointer = isSelected ? (ascii ? ">" : "▸") : " ";

				const row1Style: CellStyle = isSelected
					? listFocused
						? palette.style("accent", { bold: true, inverse: true })
						: palette.style("accent", { bold: true })
					: palette.style("text");
				if (isSelected && listFocused) {
					canvas.fillRect(listX, y, listW, 1, " ", row1Style);
				}

				const rightMeta =
					task.status === "queued" && task.queuePosition !== undefined ? ` #${task.queuePosition} ${elapsed}` : ` ${elapsed}`;
				const rightMetaW = visibleWidth(rightMeta);
				const leftLead = ` ${pointer} `;
				const leadW = visibleWidth(leftLead);
				const iconStr = `${vis.icon} `;
				const iconW = visibleWidth(iconStr);
				let cx = listX;
				cx += canvas.drawText(cx, y, leftLead, row1Style, listW, false, ascii);
				const iconStyle: CellStyle = isSelected && listFocused ? row1Style : vis.style;
				cx += canvas.drawText(cx, y, iconStr, iconStyle, Math.max(0, listX + listW - cx), false, ascii);
				const mainBudget = Math.max(1, listW - leadW - iconW - (listW >= 18 ? rightMetaW : 0));
				const headText = `${task.id} · ${who}`;
				canvas.drawText(cx, y, headText, row1Style, mainBudget, true, ascii);
				if (listW >= 18) {
					const timeStyle = isSelected && listFocused ? row1Style : palette.style("dim");
					canvas.drawText(listX + listW - rightMetaW, y, rightMeta, timeStyle, rightMetaW, false, ascii);
				}

				if (itemH >= 2 && y + 1 < bodyTop + bodyH) {
					const rawSub = task.label?.trim() || task.command;
					const subText = sanitizeCellText(redactCommandSecrets(rawSub));
					const subStyle = isSelected
						? palette.style("text", { dim: !listFocused })
						: palette.style("dim");
					canvas.drawText(listX + 4, y + 1, subText, subStyle, Math.max(1, listW - 5), true, ascii);
				}
			}
		});
	}

	// Render right pane (always in split mode, or when focused on output in narrow single-pane mode).
	const drawOutput = split || state.focus === "output";
	if (drawOutput && selected) {
		const rightX = split ? splitX + 1 : 1;
		const rightW = split ? Math.max(1, W - 1 - rightX) : Math.max(1, W - 2);
		const innerX = rightX + 1;
		const innerW = Math.max(1, rightW - 2);
		const outputFocused = state.focus === "output";

		// Top row(s) of right pane: full command wrapped neatly across up to 3 rows (1 row for typical commands).
		const safeCmd = sanitizeCellText(redactCommandSecrets(selected.command));
		const maxCmdRows = Math.max(1, Math.min(3, Math.floor(bodyH / 3)));
		const wrappedCmdAll = wrapLineByWidth(`$ ${safeCmd}`, innerW);
		const cmdLines = wrappedCmdAll.slice(0, maxCmdRows);
		if (wrappedCmdAll.length > maxCmdRows && cmdLines.length > 0) {
			const lastIdx = cmdLines.length - 1;
			const ell = ascii ? "..." : "…";
			const keep = sliceByColumn(cmdLines[lastIdx]!, 0, Math.max(1, innerW - visibleWidth(ell)), true);
			cmdLines[lastIdx] = `${keep}${ell}`;
		}
		const cmdStyle = outputFocused
			? palette.style("accent", { bold: true })
			: palette.style("text", { bold: true });
		for (let i = 0; i < cmdLines.length && bodyTop + i < bodyTop + bodyH; i += 1) {
			canvas.drawText(innerX, bodyTop + i, cmdLines[i]!, cmdStyle, innerW, false, ascii);
		}

		// Divider row right below the command, with status/exit/dir/scroll metadata on the right.
		const sepY = bodyTop + cmdLines.length;
		const hasSep = sepY < bodyTop + bodyH;
		const outStartY = hasSep ? sepY + 1 : sepY;
		const outH = Math.max(0, bodyTop + bodyH - outStartY);
		metrics.outputViewportHeight = Math.max(1, outH);

		// Build wrapped output lines (memoized across unchanged 200ms timer ticks).
		const wrappedOut = buildWrappedBgOutput(selected.id, state.output, innerW, lang, palette);

		const maxScroll = Math.max(0, wrappedOut.length - Math.max(1, outH));
		const effectiveScroll = state.followBottom
			? maxScroll
			: Math.max(0, Math.min(state.outputScroll, maxScroll));
		metrics.maxOutputScroll = maxScroll;
		metrics.effectiveOutputScroll = effectiveScroll;

		if (hasSep) {
			const sepStyle = outputFocused ? borderActive : borderMuted;
			canvas.drawHLine(rightX, sepY, rightW, hLine, sepStyle);
			if (split) canvas.setCell(splitX, sepY, ascii ? "+" : "├", sepStyle);
			else canvas.setCell(0, sepY, ascii ? "+" : "├", sepStyle);
			canvas.setCell(W - 1, sepY, ascii ? "+" : "┤", borderMuted);

			const vis = statusVisual(selected.status, palette, state.now, lang);
			const elapsed = formatDuration(Math.max(0, (selected.finishedAt ?? state.now) - (selected.enqueuedAt ?? selected.startedAt)));
			const queueTag =
				selected.status === "queued" && selected.queuePosition !== undefined ? ` #${selected.queuePosition}` : "";
			const exitPart =
				selected.status !== "running" && selected.status !== "queued" && selected.exitCode !== undefined && selected.exitCode !== null
					? ` exit=${selected.exitCode}`
					: "";
			const metaLeft = ` ${vis.icon} ${vis.label}${queueTag}${exitPart} · ${elapsed} · ${selected.dirLabel} `;
			const scrollPos =
				wrappedOut.length === 0
					? ""
					: state.followBottom && selected.status === "running"
						? ` [${pickLang(lang, COPY.liveTag)} · ${wrappedOut.length}] `
						: maxScroll > 0
							? ` [${effectiveScroll + 1}-${Math.min(wrappedOut.length, effectiveScroll + outH)}/${wrappedOut.length}] `
							: "";
			const scrollW = visibleWidth(scrollPos);
			const metaBudget = Math.max(0, rightW - 2 - (scrollW > 0 && rightW > scrollW + 14 ? scrollW : 0));
			if (metaBudget >= 8) {
				canvas.drawText(rightX + 1, sepY, metaLeft, vis.style, metaBudget, true, ascii);
			}
			if (scrollW > 0 && rightW > scrollW + 14) {
				const scrollStyle =
					state.followBottom && selected.status === "running"
						? palette.style("success", { bold: true })
						: palette.style("dim");
				canvas.drawText(rightX + rightW - scrollW - 1, sepY, scrollPos, scrollStyle, scrollW, false, ascii);
			}
		}

		// Draw live output viewport
		if (outH > 0) {
			canvas.withClip({ x: innerX, y: outStartY, w: innerW, h: outH }, () => {
				if (wrappedOut.length === 0) {
					const placeholder =
						selected.status === "queued"
							? pickLang(lang, COPY.waitingQueue)
							: selected.status === "running"
								? pickLang(lang, COPY.waitingOutput)
								: pickLang(lang, COPY.noOutput);
					canvas.drawText(innerX, outStartY, placeholder, palette.style("dim"), innerW, true, ascii);
					return;
				}
				const slice = wrappedOut.slice(effectiveScroll, effectiveScroll + outH);
				for (let i = 0; i < slice.length; i += 1) {
					const row = slice[i]!;
					canvas.drawText(innerX, outStartY + i, row.text, row.style, innerW, false, ascii);
				}
			});
		}
	}

	// Bottom bar key hints
	const hintText = ` ${pickLang(lang, state.focus === "output" ? COPY.hintOutput : COPY.hintList)} `;
	canvas.drawText(2, H - 1, hintText, palette.style("muted"), Math.max(1, W - 4), true, ascii);

	if (state.metricsOut) Object.assign(state.metricsOut, metrics);
	return canvas.toLines();
}

/** Interactive half-screen overlay component mounted via `ctx.ui.custom(..., { overlay: true })`. */
export class BgOverlayComponent implements Component {
	capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: ViewThemeLike;
	private readonly bridge: BgOverlayHostBridge;
	private readonly onClose: () => void;
	private readonly unsub: (() => void) | undefined;

	private timer: ReturnType<typeof setTimeout> | undefined;
	private probeTimer: ReturnType<typeof setTimeout> | undefined;
	private lastRenderAt = 0;
	private lastProbeAt = 0;
	private lastStateSig: string | undefined;
	private disposed = false;
	private focus: BgOverlayFocus = "list";
	private selectedId: string | undefined;
	private listScroll = 0;
	private outputScroll = 0;
	private followBottom = true;
	private lastTasks: BgTaskView[] = [];
	private cachedPalette: { theme: ViewThemeLike; ascii: boolean; lang: OrdonLanguage; palette: ViewPalette } | undefined;
	private lastMetrics: BgOverlayMetrics = {
		split: true,
		splitX: 28,
		bodyTop: 1,
		bodyHeight: 10,
		listItemHeight: 2,
		listScroll: 0,
		maxOutputScroll: 0,
		effectiveOutputScroll: 0,
		outputViewportHeight: 8,
		selectedIndex: -1,
		selectedId: undefined,
	};

	constructor(
		tui: TUI,
		theme: ViewThemeLike,
		bridge: BgOverlayHostBridge,
		onClose: () => void,
		initialTaskId?: string,
	) {
		this.tui = tui;
		this.theme = theme;
		this.bridge = bridge;
		this.onClose = onClose;
		if (initialTaskId) {
			this.selectedId = initialTaskId;
			this.focus = "output";
		}
		this.unsub = bridge.subscribe?.(() => {
			if (!this.disposed) this.scheduleRender();
		});
	}

	private computeStateSignature(
		tasks: readonly BgTaskView[],
		queueSnapshot: GateQueueSnapshot | undefined,
		selectedId: string | undefined,
		output: BgTaskOutputSlice,
	): string {
		const qActive = Boolean(
			queueSnapshot &&
				(queueSnapshot.runningCount > 0 ||
					queueSnapshot.queuedCount > 0 ||
					(queueSnapshot.pressureRunningCount ?? 0) > 0 ||
					(queueSnapshot.pressureQueuedCount ?? 0) > 0),
		);
		const qSampleSig =
			qActive && queueSnapshot?.lastSample
				? `${Math.round(queueSnapshot.lastSample.cpuRatio * 100)}:${(queueSnapshot.lastSample.availableMemBytes / (1024 * 1024 * 1024)).toFixed(1)}`
				: "";
		const qSig = queueSnapshot
			? `${queueSnapshot.runningCount}/${queueSnapshot.queuedCount}/${queueSnapshot.maxConcurrency}/${queueSnapshot.pressureRunningCount ?? 0}/${queueSnapshot.pressureQueuedCount ?? 0}/${qSampleSig}`
			: "";
		const lineCount = output.lines.length;
		const firstLine = lineCount > 0 ? (output.lines[0] ?? "") : "";
		const prevLine = lineCount > 1 ? (output.lines[lineCount - 2] ?? "") : "";
		const lastLine = lineCount > 0 ? (output.lines[lineCount - 1] ?? "") : "";
		let totalChars = 0;
		for (let i = 0; i < lineCount; i += 1) {
			totalChars += output.lines[i]!.length;
		}
		const parts: string[] = [
			qSig,
			selectedId ?? "",
			`${output.totalLines}:${lineCount}:${totalChars}:${output.truncated ? 1 : 0}:${firstLine}\x1f${prevLine}\x1f${lastLine}`,
		];
		for (const t of tasks) {
			parts.push(
				`${t.id}\x1f${t.status}\x1f${t.queuePosition ?? ""}\x1f${t.startedAt}\x1f${t.lastOutputAt}\x1f${t.finishedAt ?? ""}\x1f${t.exitCode ?? ""}\x1f${t.taintedByMerge ? 1 : 0}\x1f${t.cancelledReason ?? ""}`,
			);
		}
		return parts.join("\x1e");
	}

	private probeAndRequestRenderIfChanged(): void {
		if (this.disposed) return;
		this.lastProbeAt = Date.now();
		try {
			const tasks = this.bridge.getTasks();
			const effectiveSelectedId =
				tasks.length === 0
					? undefined
					: this.selectedId && tasks.some((t) => t.id === this.selectedId)
						? this.selectedId
						: tasks[0]!.id;
			const output = effectiveSelectedId
				? this.bridge.readOutput(effectiveSelectedId, MAX_OUTPUT_LINES)
				: { lines: [], totalLines: 0, truncated: false };
			const queueSnapshot = this.bridge.getQueueSnapshot?.();
			const sig = this.computeStateSignature(tasks, queueSnapshot, effectiveSelectedId, output);
			if (sig === this.lastStateSig) return;
		} catch {
			// Fall through and let `render()` display any read fault cleanly.
		}
		this.tui.requestRender();
	}

	private scheduleRender(): void {
		if (this.disposed || this.probeTimer) return;
		const lastCheckedAt = Math.max(this.lastRenderAt, this.lastProbeAt);
		const wait = Math.max(0, LIVE_CHANGE_POLL_MS - (Date.now() - lastCheckedAt));
		this.probeTimer = setTimeout(() => {
			this.probeTimer = undefined;
			this.probeAndRequestRenderIfChanged();
		}, wait);
		this.probeTimer.unref?.();
	}

	selectTask(taskId: string, focusOutput = true): void {
		this.selectedId = taskId;
		this.outputScroll = 0;
		this.followBottom = true;
		if (focusOutput) this.focus = "output";
		this.tui.requestRender();
	}

	get currentSelectedId(): string | undefined {
		return this.selectedId;
	}

	get currentFocus(): BgOverlayFocus {
		return this.focus;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		if (this.probeTimer) clearTimeout(this.probeTimer);
		this.probeTimer = undefined;
		this.unsub?.();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const now = Date.now();
		this.lastRenderAt = now;
		this.lastProbeAt = now;
		const height = bgOverlayHeight(this.tui.terminal?.rows || 24);
		const cfg = this.bridge.getViewConfig();
		const ascii = Boolean(cfg?.ascii);
		const lang: OrdonLanguage = this.bridge.getLanguage?.() ?? cfg?.language ?? "en";

		try {
			const tasks = this.bridge.getTasks();
			this.lastTasks = tasks;
			if (tasks.length === 0) {
				this.selectedId = undefined;
				this.focus = "list";
			} else if (!this.selectedId || !tasks.some((t) => t.id === this.selectedId)) {
				this.selectedId = tasks[0]!.id;
				this.outputScroll = 0;
				this.followBottom = true;
			}
			const output = this.selectedId
				? this.bridge.readOutput(this.selectedId, MAX_OUTPUT_LINES)
				: { lines: [], totalLines: 0, truncated: false };
			if (
				!this.cachedPalette ||
				this.cachedPalette.theme !== this.theme ||
				this.cachedPalette.ascii !== ascii ||
				this.cachedPalette.lang !== lang
			) {
				this.cachedPalette = { theme: this.theme, ascii, lang, palette: createPalette(this.theme, ascii, lang) };
			}
			const palette = this.cachedPalette.palette;
			const metricsOut = { ...this.lastMetrics };
			const queueSnapshot = this.bridge.getQueueSnapshot?.();
			this.lastStateSig = this.computeStateSignature(tasks, queueSnapshot, this.selectedId, output);
			const lines = renderBgOverlayLines(width, height, palette, {
				tasks,
				...(queueSnapshot ? { queueSnapshot } : {}),
				selectedId: this.selectedId,
				focus: this.focus,
				listScroll: this.listScroll,
				outputScroll: this.outputScroll,
				followBottom: this.followBottom,
				output,
				ownerLabel: (owner) => this.bridge.ownerLabel(owner),
				now,
				lang,
				metricsOut,
			});
			this.lastMetrics = metricsOut;
			this.listScroll = metricsOut.listScroll;
			this.outputScroll = metricsOut.effectiveOutputScroll;

			const hasQueueActive = Boolean(
				queueSnapshot &&
					(queueSnapshot.runningCount > 0 ||
						queueSnapshot.queuedCount > 0 ||
						(queueSnapshot.pressureRunningCount ?? 0) > 0 ||
						(queueSnapshot.pressureQueuedCount ?? 0) > 0),
			);
			const hasRunning = tasks.some((t) => t.status === "running" || t.status === "queued") || hasQueueActive;
			if (hasRunning && !this.disposed && !this.timer) {
				this.timer = setTimeout(() => {
					this.timer = undefined;
					if (!this.disposed) this.tui.requestRender();
				}, LIVE_CLOCK_TICK_MS);
				this.timer.unref?.();
			} else if (!hasRunning && this.timer) {
				clearTimeout(this.timer);
				this.timer = undefined;
			}

			return lines;
		} catch (error) {
			this.lastStateSig = undefined;
			return errorScreenLines(
				width,
				height,
				pickLang(lang, COPY.readFailed),
				fillCopy(lang, COPY.reason, { reason: summarizeTuiError(error, Math.max(20, width - 10), lang) }),
			);
		}
	}

	private moveSelection(delta: number): void {
		if (this.lastTasks.length === 0) return;
		const curIdx = this.selectedId ? this.lastTasks.findIndex((t) => t.id === this.selectedId) : 0;
		const base = curIdx >= 0 ? curIdx : 0;
		const nextIdx = Math.max(0, Math.min(this.lastTasks.length - 1, base + delta));
		const nextTask = this.lastTasks[nextIdx];
		if (!nextTask || nextTask.id === this.selectedId) return;
		this.selectedId = nextTask.id;
		this.outputScroll = 0;
		this.followBottom = true;
	}

	private scrollOutput(delta: number): void {
		const max = this.lastMetrics.maxOutputScroll;
		const cur = this.followBottom ? max : this.outputScroll;
		const next = Math.max(0, Math.min(max, cur + delta));
		this.outputScroll = next;
		this.followBottom = next >= max;
	}

	handleInput(data: string): void {
		if (this.disposed) return;

		if (this.focus === "output") {
			if (matchesKey(data, "left") || matchesKey(data, "escape")) {
				this.focus = "list";
				this.tui.requestRender();
				return;
			}
			if (data === "q" || data === "Q") {
				this.onClose();
				return;
			}
			const pageStep = Math.max(3, Math.floor(this.lastMetrics.outputViewportHeight * 0.8));
			if (matchesKey(data, "up") || data === "k") {
				this.scrollOutput(-1);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "down") || data === "j") {
				this.scrollOutput(1);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.scrollOutput(-pageStep);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.scrollOutput(pageStep);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "home") || data === "g") {
				this.outputScroll = 0;
				this.followBottom = false;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "end") || data === "G") {
				this.outputScroll = this.lastMetrics.maxOutputScroll;
				this.followBottom = true;
				this.tui.requestRender();
				return;
			}
			return;
		}

		// List focus
		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			this.onClose();
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return") || matchesKey(data, "right")) {
			if (this.lastTasks.length > 0 && this.selectedId) {
				this.focus = "output";
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.moveSelection(-1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.moveSelection(1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			const step = Math.max(1, Math.floor(this.lastMetrics.bodyHeight / Math.max(1, this.lastMetrics.listItemHeight)));
			this.moveSelection(-step);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			const step = Math.max(1, Math.floor(this.lastMetrics.bodyHeight / Math.max(1, this.lastMetrics.listItemHeight)));
			this.moveSelection(step);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "home") || data === "g") {
			this.moveSelection(-this.lastTasks.length);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "end") || data === "G") {
			this.moveSelection(this.lastTasks.length);
			this.tui.requestRender();
			return;
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed) return undefined;
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta === 0) return undefined;
			const overRight = this.lastMetrics.split && event.x > this.lastMetrics.splitX;
			if (this.focus === "output" || overRight) {
				this.scrollOutput(delta > 0 ? 3 : -3);
			} else {
				this.moveSelection(delta > 0 ? 1 : -1);
			}
			this.tui.requestRender();
			return { handled: true };
		}
		if (event.type === "click" && event.button === "left") {
			if (this.lastTasks.length === 0) return { handled: true };
			const inBody =
				event.y >= this.lastMetrics.bodyTop &&
				event.y < this.lastMetrics.bodyTop + this.lastMetrics.bodyHeight;
			if (!inBody) return { handled: true };
			if (this.lastMetrics.split && event.x > this.lastMetrics.splitX) {
				this.focus = "output";
				this.tui.requestRender();
				return { handled: true };
			}
			if (this.lastMetrics.split || this.focus === "list") {
				const slot = Math.floor((event.y - this.lastMetrics.bodyTop) / Math.max(1, this.lastMetrics.listItemHeight));
				const idx = this.lastMetrics.listScroll + slot;
				const picked = this.lastTasks[idx];
				if (picked) {
					if (picked.id !== this.selectedId) {
						this.selectedId = picked.id;
						this.outputScroll = 0;
						this.followBottom = true;
					}
					this.focus = (event.clickCount ?? 1) >= 2 ? "output" : "list";
					this.tui.requestRender();
				}
			}
			return { handled: true };
		}
		return undefined;
	}
}

/**
 * Half-screen `/ordon bg` overlay controller.
 *
 * Follows the same `open()` / `close()` / `suspend()` / `resume()` dialog-guard lifecycle as `CostOverlayController`
 * and `OrdonViewController`: returns `false` on non-interactive terminals so the command handler prints plain text.
 */
export class BgOverlayController {
	private openPromise: Promise<void> | undefined;
	private closeActive: (() => void) | undefined;
	private overlayHandle: OverlayHandle | undefined;
	private activeComponent: BgOverlayComponent | undefined;
	private active = false;
	private suspendDepth = 0;
	private reopenAfterSuspend = false;
	private pendingTaskId: string | undefined;

	private readonly bridge: BgOverlayHostBridge;

	constructor(bridge: BgOverlayHostBridge) {
		this.bridge = bridge;
	}

	get isOpen(): boolean {
		return this.active || this.reopenAfterSuspend;
	}

	open(ctxOverride?: ExtensionContext, initialTaskId?: string): boolean {
		const ctx = ctxOverride ?? this.bridge.getCtx();
		if (!ctx || !ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
			return false;
		}
		if (this.active) {
			if (initialTaskId) this.activeComponent?.selectTask(initialTaskId, true);
			this.overlayHandle?.focus();
			return true;
		}
		if (this.suspendDepth > 0) {
			if (initialTaskId) this.pendingTaskId = initialTaskId;
			this.reopenAfterSuspend = true;
			return true;
		}
		this.launchOverlay(ctx, initialTaskId);
		return true;
	}

	close(): void {
		this.reopenAfterSuspend = false;
		this.pendingTaskId = undefined;
		this.closeActive?.();
	}

	suspend(): void {
		this.suspendDepth += 1;
		if (this.suspendDepth === 1 && this.active) {
			this.pendingTaskId = this.activeComponent?.currentSelectedId;
			this.reopenAfterSuspend = true;
			this.closeActive?.();
		}
	}

	resume(): void {
		if (this.suspendDepth <= 0) return;
		this.suspendDepth -= 1;
		if (this.suspendDepth === 0 && this.reopenAfterSuspend) {
			const taskId = this.pendingTaskId;
			this.reopenAfterSuspend = false;
			this.pendingTaskId = undefined;
			const ctx = this.bridge.getCtx();
			if (ctx && ctx.hasUI && ctx.mode === "tui") {
				this.launchOverlay(ctx, taskId);
			}
		}
	}

	private launchOverlay(ctx: ExtensionContext, initialTaskId?: string): void {
		this.active = true;
		const donePromise = ctx.ui
			.custom<void>(
				(tui, theme, _kb, done) => {
					const component = new BgOverlayComponent(
						tui,
						theme as unknown as ViewThemeLike,
						this.bridge,
						() => {
							component.dispose();
							done();
						},
						initialTaskId,
					);
					this.activeComponent = component;
					this.closeActive = () => {
						component.dispose();
						done();
					};
					return component;
				},
				{
					overlay: true,
					overlayOptions: () => ({
						width: "100%",
						maxHeight: "50%",
						anchor: "bottom-center",
						margin: 0,
					}),
					onHandle: (handle) => {
						this.overlayHandle = handle;
					},
				},
			)
			.catch(() => {})
			.finally(() => {
				this.active = false;
				this.activeComponent = undefined;
				this.closeActive = undefined;
				this.overlayHandle = undefined;
			});
		this.openPromise = donePromise;
		void this.openPromise;
	}
}
