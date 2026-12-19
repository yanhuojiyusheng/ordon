import { visibleWidth } from "@earendil-works/pi-tui";
import { pickLang, type StewardLanguage } from "../../i18n/index.js";
import { type ActivityCell, sampleTeamTimeline } from "../../workflow/activity.js";
import { formatDuration } from "../../workflow/metrics.js";
import type { Canvas, CellStyle } from "../view/canvas.js";
import { formatClock } from "../view/messages.js";
import type { ViewPalette } from "../view/palette.js";
import {
	bi,
	clipByWidth,
	drawBoxSection,
	drawConcurrencySparkline,
	drawMeterBar,
	drawRightText,
	fmtRate,
} from "./render-format.js";
import type { CostSnapshot, CostViewState } from "./types.js";

function cellVisual(cell: ActivityCell, palette: ViewPalette): { ch: string; style: CellStyle } {
	switch (cell) {
		case "llm":
			return { ch: palette.ascii ? "#" : "█", style: palette.style("accent", { bold: true }) };
		case "tool":
			return { ch: palette.ascii ? "+" : "▓", style: palette.style("warning") };
		case "wait":
			return { ch: palette.ascii ? ":" : "░", style: palette.style("muted") };
		case "idle":
			return { ch: palette.ascii ? "." : "·", style: palette.style("dim") };
		case "gap":
			return { ch: palette.ascii ? "|" : "┊", style: palette.style("borderMuted") };
		case "absent":
		default:
			return { ch: " ", style: palette.style("dim") };
	}
}

export function renderTeamTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const act = snapshot.activity;

	if (!act.hasTimeline || act.agents.length === 0) {
		state.scrollLimit = 0;
		const inner = drawBoxSection(
			canvas,
			0,
			top,
			w,
			bodyH,
			pickLang(lang, bi("Team efficiency & swimlane", "团队效能与状态泳道")),
			palette,
		);
		canvas.drawText(
			inner.ix,
			inner.iy,
			pickLang(
				lang,
				bi(
					"No timeline activity yet (run tasks with tracing or metrics enabled to inspect parallelism and swimlanes).",
					"暂无团队运行时间线数据（运行任务后将展示状态泳道、并行度分布与等待瓶颈）。",
				),
			),
			palette.style("muted"),
			inner.iw,
			true,
			palette.ascii,
		);
		return;
	}

	// Size the top swimlane dynamically so we never waste 20 empty rows on tall screens.
	const minBottomH = bodyH >= 15 ? 7 : 0;
	const idealLaneH = act.agents.length + 4; // border(2) + concurrency row(1) + clock row(1)
	const maxLaneH = minBottomH > 0 ? Math.max(6, bodyH - minBottomH) : bodyH;
	const laneH = Math.min(maxLaneH, Math.max(6, Math.min(idealLaneH, Math.floor(bodyH * 0.65))));
	const bottomH = bodyH - laneH;

	// 1. Swimlane panel
	const showAllThreePct = w >= 86;
	const gapLegend =
		act.trimmedGaps.length > 0
			? pickLang(
					lang,
					bi(
						` ${palette.ascii ? "|gap" : "┊gap"}`,
						` ${palette.ascii ? "|静默" : "┊静默"}`,
					),
				)
			: "";
	const legend = palette.ascii
		? pickLang(lang, bi(`#llm +tool :wait .idle${gapLegend}`, `#推理 +工具 :等待 .空闲${gapLegend}`))
		: pickLang(lang, bi(`█llm ▓tool ░wait ·idle${gapLegend}`, `█推理 ▓工具 ░等待 ·空闲${gapLegend}`));
	const laneTitle =
		w >= 72
			? pickLang(lang, bi(`Team swimlane  ${legend}`, `团队状态泳道  ${legend}`))
			: pickLang(lang, bi("Team swimlane", "状态泳道"));
	const laneRight = showAllThreePct
		? pickLang(lang, bi(" Run  Wait  Idle", " 运行  等待  空闲"))
		: pickLang(lang, bi("Run", "运行"));

	const laneInner = drawBoxSection(canvas, 0, top, w, laneH, laneTitle, palette, laneRight);
	const nameW = Math.min(12, Math.max(6, Math.min(12, Math.floor(laneInner.iw * 0.16))));
	const pctBlockW = showAllThreePct ? 16 : 5;
	const availableTrackCols = laneInner.iw - nameW - 1 - pctBlockW - 1;
	const showPctBlock = availableTrackCols >= 1;
	const trackCols = showPctBlock ? availableTrackCols : Math.max(1, laneInner.iw - nameW - 1);

	const showClockRow = laneInner.ih >= 4;
	const showConcRow = laneInner.ih >= 3;
	const footerRows = (showConcRow ? 1 : 0) + (showClockRow ? 1 : 0);
	const visibleLaneRows = Math.max(1, laneInner.ih - footerRows);

	const sampled = sampleTeamTimeline(act, trackCols);
	const maxScroll = Math.max(0, sampled.lanes.length - visibleLaneRows);
	const scroll = Math.max(0, Math.min(state.scroll, maxScroll));
	state.scroll = scroll;
	state.scrollLimit = maxScroll;

	const trackX = laneInner.ix + nameW + 1;
	const pctX = trackX + trackCols + 1;

	for (let i = 0; i < visibleLaneRows && scroll + i < sampled.lanes.length; i++) {
		const lane = sampled.lanes[scroll + i]!;
		const ry = laneInner.iy + i;
		const displayName = lane.isBoss ? "boss" : lane.codename;
		canvas.drawText(
			laneInner.ix,
			ry,
			clipByWidth(displayName, nameW, palette.ascii),
			lane.isBoss ? palette.style("warning", { bold: true }) : palette.style("text"),
			nameW,
			false,
			palette.ascii,
		);
		for (let c = 0; c < lane.cells.length && c < trackCols; c++) {
			const vis = cellVisual(lane.cells[c]!, palette);
			canvas.setCell(trackX + c, ry, vis.ch, vis.style);
		}
		if (showPctBlock && showAllThreePct) {
			drawRightText(
				canvas,
				pctX,
				ry,
				4,
				fmtRate(lane.runningRate),
				(lane.runningRate ?? 0) >= 0.5 ? palette.style("success") : palette.style("text"),
				palette.ascii,
			);
			drawRightText(
				canvas,
				pctX + 6,
				ry,
				4,
				fmtRate(lane.waitingRate),
				(lane.waitingRate ?? 0) >= 0.2 ? palette.style("warning") : palette.style("muted"),
				palette.ascii,
			);
			drawRightText(canvas, pctX + 12, ry, 4, fmtRate(lane.idleRate), palette.style("dim"), palette.ascii);
		} else if (showPctBlock) {
			drawRightText(canvas, pctX, ry, 4, fmtRate(lane.runningRate), palette.style("text"), palette.ascii);
		}
	}

	if (showConcRow) {
		const concY = laneInner.iy + Math.min(visibleLaneRows, sampled.lanes.length);
		const concLabel = pickLang(lang, bi("Conc", "并行"));
		canvas.drawText(laneInner.ix, concY, clipByWidth(concLabel, nameW, palette.ascii), palette.style("accent", { bold: true }), nameW, false, palette.ascii);
		drawConcurrencySparkline(canvas, trackX, concY, sampled.concurrencySeries, sampled.peakConcurrency, palette);
		if (showPctBlock && showAllThreePct) {
			const peakStr = pickLang(lang, bi(`avg ${act.avgParallelism.toFixed(1)} · pk ${act.peakParallelism}`, `均${act.avgParallelism.toFixed(1)} 峰${act.peakParallelism}`));
			drawRightText(canvas, pctX, concY, pctBlockW, peakStr, palette.style("accent"), palette.ascii);
		} else if (showPctBlock) {
			drawRightText(canvas, pctX, concY, 4, act.avgParallelism.toFixed(1), palette.style("accent"), palette.ascii);
		}

		if (showClockRow && sampled.timeTicks.length >= 2) {
			const clockY = concY + 1;
			if (clockY < laneInner.iy + laneInner.ih) {
				let lastEnd = -2;
				for (let i = 0; i < sampled.timeTicks.length; i++) {
					const tick = sampled.timeTicks[i]!;
					const label = formatClock(tick.ts, false);
					const lw = visibleWidth(label);
					const tx =
						i === sampled.timeTicks.length - 1
							? Math.max(0, trackCols - lw)
							: Math.min(trackCols - lw, Math.max(0, tick.col));
					if (tx <= lastEnd + 1) continue;
					canvas.drawText(trackX + tx, clockY, label, palette.style("dim"), lw, false, palette.ascii);
					lastEnd = tx + lw;
				}
			}
		}
	}

	if (bottomH < 4) return;

	// 2. Lower split: Parallelism distribution (left) + Wait & acceptance bottlenecks (right).
	const split = w >= 92;
	const stackBoth = !split && bottomH >= 8;
	const leftRect = split
		? { x: 0, y: top + laneH, w: Math.floor(w * 0.46), h: bottomH }
		: stackBoth
			? { x: 0, y: top + laneH, w, h: Math.max(4, Math.floor(bottomH * 0.5)) }
			: { x: 0, y: top + laneH, w, h: bottomH };
	const rightRect = split
		? { x: leftRect.w, y: top + laneH, w: w - leftRect.w, h: bottomH }
		: stackBoth
			? { x: 0, y: top + laneH + leftRect.h, w, h: bottomH - leftRect.h }
			: { x: 0, y: top + laneH + bottomH, w, h: 0 };

	// Left: Parallelism histogram + staff-only utilization footer.
	const hInner = drawBoxSection(
		canvas,
		leftRect.x,
		leftRect.y,
		leftRect.w,
		leftRect.h,
		pickLang(lang, bi("Parallelism distribution", "并行度分布（占窗口时间）")),
		palette,
		act.staffCount > 0
			? pickLang(lang, bi(`staff ${fmtRate(act.staffRunningRate)} run`, `成员运行 ${fmtRate(act.staffRunningRate)}`))
			: undefined,
	);
	if (hInner.ih >= 1) {
		const reserveUtilLine = act.staffCount > 0 && hInner.ih >= 4 ? 1 : 0;
		const maxBuckets = Math.max(1, hInner.ih - reserveUtilLine);
		const buckets = act.histogram.filter((b) => b.concurrency > 0);
		const displayBuckets =
			buckets.length <= maxBuckets
				? buckets
				: [...buckets].sort((a, b) => b.share - a.share || b.concurrency - a.concurrency).slice(0, maxBuckets).sort((a, b) => b.concurrency - a.concurrency);
		const maxShare = Math.max(0.01, ...displayBuckets.map((b) => b.share));
		const lblW = 5;
		const tailW = hInner.iw >= 36 ? 13 : 5;
		const barW = Math.max(4, hInner.iw - lblW - 1 - tailW - 1);

		for (let i = 0; i < displayBuckets.length; i++) {
			const b = displayBuckets[i]!;
			const ry = hInner.iy + i;
			const lbl = pickLang(lang, bi(`${b.concurrency}x`, `${b.concurrency}人`));
			drawRightText(canvas, hInner.ix, ry, lblW, lbl, b.concurrency === 1 ? palette.style("warning") : palette.style("text"), palette.ascii);
			drawMeterBar(
				canvas,
				hInner.ix + lblW + 1,
				ry,
				barW,
				b.share / maxShare,
				b.concurrency === 1 ? palette.style("warning") : palette.style("accent"),
				palette.style("dim"),
				palette.ascii,
			);
			const pctText = `${Math.round(b.share * 100)}%`;
			const rightText = hInner.iw >= 36 ? `${pctText} (${formatDuration(b.durationMs)})` : pctText;
			drawRightText(canvas, hInner.ix + lblW + 1 + barW + 1, ry, tailW, rightText, palette.style("muted"), palette.ascii);
		}

		if (reserveUtilLine > 0) {
			const uy = hInner.iy + hInner.ih - 1;
			const utilText = pickLang(
				lang,
				bi(
					`Staff (${act.staffCount}, excl. boss): run ${fmtRate(act.staffRunningRate)} · wait ${fmtRate(act.staffWaitingRate)} · idle ${fmtRate(act.staffIdleRate)}`,
					`下属 (${act.staffCount}人, 不含boss): 运行 ${fmtRate(act.staffRunningRate)} · 等待 ${fmtRate(act.staffWaitingRate)} · 空闲 ${fmtRate(act.staffIdleRate)}`,
				),
			);
			canvas.drawText(hInner.ix, uy, utilText, palette.style("dim"), hInner.iw, true, palette.ascii);
		}
	}

	// Right: Wait & acceptance bottlenecks + timing summary.
	if (rightRect.h >= 3) {
		const bInner = drawBoxSection(
			canvas,
			rightRect.x,
			rightRect.y,
			rightRect.w,
			rightRect.h,
			pickLang(lang, bi("Wait & review bottlenecks", "等待与验收瓶颈")),
			palette,
			act.avgAcceptLatencyMs !== undefined
				? pickLang(lang, bi(`review avg ${formatDuration(act.avgAcceptLatencyMs)}`, `验收均 ${formatDuration(act.avgAcceptLatencyMs)}`))
				: undefined,
		);
		const lines: Array<{ tag: string; tagStyle: CellStyle; text: string; textStyle: CellStyle }> = [];

		for (const aw of act.activeWaits.slice(0, 2)) {
			lines.push({
				tag: pickLang(lang, bi("[wait]  ", "[等进展]")),
				tagStyle: palette.style("accent"),
				text: pickLang(
					lang,
					bi(
						`${aw.codename}  ${formatDuration(aw.totalMs)} (${aw.count}x · max ${formatDuration(aw.maxSingleMs)})`,
						`${aw.codename} 主动等待  ${formatDuration(aw.totalMs)} (${aw.count}次 · 最长 ${formatDuration(aw.maxSingleMs)})`,
					),
				),
				textStyle: palette.style("text"),
			});
		}

		for (const rw of act.reviewWaits.slice(0, 6)) {
			const countPart =
				rw.count > 1
					? pickLang(
							lang,
							bi(` (${rw.count}x · max ${formatDuration(rw.maxSingleMs)})`, ` (${rw.count}次 · 最长 ${formatDuration(rw.maxSingleMs)})`),
						)
					: "";
			lines.push({
				tag: pickLang(lang, bi("[review]", "[等验收]")),
				tagStyle: rw.maxSingleMs >= 60_000 ? palette.style("warning", { bold: true }) : palette.style("muted"),
				text: `${rw.memberCodename} ${palette.ascii ? "->" : "→"} ${rw.reviewerCodename}  ${formatDuration(rw.totalMs)}${countPart}`,
				textStyle: rw.maxSingleMs >= 60_000 ? palette.style("warning") : palette.style("text"),
			});
		}

		if (act.avgDispatchLatencyMs !== undefined || act.reworkTasks > 0) {
			const parts: string[] = [];
			if (act.avgDispatchLatencyMs !== undefined) {
				parts.push(
					pickLang(
						lang,
						bi(
							`dispatch avg ${formatDuration(act.avgDispatchLatencyMs)} (max ${formatDuration(act.maxDispatchLatencyMs ?? 0)})`,
							`派活均 ${formatDuration(act.avgDispatchLatencyMs)} (最长 ${formatDuration(act.maxDispatchLatencyMs ?? 0)})`,
						),
					),
				);
			}
			if (act.reworkTasks > 0) {
				parts.push(
					pickLang(
						lang,
						bi(
							`rework ${act.reworkTasks}/${act.staffTasksTotal} (${fmtRate(act.reworkRate)})`,
							`返工 ${act.reworkTasks}/${act.staffTasksTotal} (${fmtRate(act.reworkRate)})`,
						),
					),
				);
			}
			if (parts.length > 0) {
				lines.push({
					tag: pickLang(lang, bi("[flow]  ", "[流转]  ")),
					tagStyle: palette.style("dim"),
					text: parts.join(" · "),
					textStyle: palette.style("muted"),
				});
			}
		}

		if (act.tailShare !== undefined || act.management.tokenShare !== undefined) {
			const summaryParts: string[] = [];
			if (act.tailShare !== undefined) {
				summaryParts.push(
					pickLang(lang, bi(`long tail ${fmtRate(act.tailShare)}`, `长尾 ${fmtRate(act.tailShare)}`)),
				);
			}
			if (act.management.tokenShare !== undefined) {
				summaryParts.push(
					pickLang(
						lang,
						bi(
							`mgmt tokens ${fmtRate(act.management.tokenShare)}`,
							`管理 Token ${fmtRate(act.management.tokenShare)}`,
						),
					),
				);
			}
			if (summaryParts.length > 0) {
				lines.push({
					tag: pickLang(lang, bi("[meta]  ", "[概况]  ")),
					tagStyle: palette.style("dim"),
					text: summaryParts.join(" · "),
					textStyle: palette.style("dim"),
				});
			}
		}

		if (lines.length === 0) {
			canvas.drawText(
				bInner.ix,
				bInner.iy,
				pickLang(lang, bi("No wait or review bottlenecks observed", "未观测到明显的等待或验收阻塞")),
				palette.style("dim"),
				bInner.iw,
				true,
				palette.ascii,
			);
		} else {
			const tagW = Math.max(...lines.map((l) => visibleWidth(l.tag)));
			for (let i = 0; i < bInner.ih && i < lines.length; i++) {
				const item = lines[i]!;
				const ry = bInner.iy + i;
				canvas.drawText(bInner.ix, ry, item.tag, item.tagStyle, tagW, false, palette.ascii);
				const tx = bInner.ix + tagW + 1;
				const tw = Math.max(0, bInner.iw - tagW - 1);
				if (tw > 0) {
					canvas.drawText(tx, ry, item.text, item.textStyle, tw, true, palette.ascii);
				}
			}
		}
	}
}
