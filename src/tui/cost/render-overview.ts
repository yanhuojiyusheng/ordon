import { visibleWidth } from "@earendil-works/pi-tui";
import { pickLang, type OrdonLanguage } from "../../i18n/index.js";
import { sampleTeamTimeline } from "../../workflow/activity.js";
import { formatDuration } from "../../workflow/metrics.js";
import type { Canvas, CellStyle } from "../view/canvas.js";
import { formatClock } from "../view/messages.js";
import type { ViewPalette } from "../view/palette.js";
import {
	bi,
	drawBoxSection,
	drawConcurrencySparkline,
	drawMeterBar,
	drawRightText,
	drawStackedBar,
	fitAgentLabel,
	fmtParallel,
	fmtPct,
	fmtRate,
	fmtRatePrecise,
	fmtTok,
	fmtUsd,
	formatAgentLabel,
} from "./render-format.js";
import type { CostSnapshot } from "./types.js";

function drawKeyValRow(
	canvas: Canvas,
	x: number,
	y: number,
	width: number,
	label: string,
	labelW: number,
	value: string,
	valueStyle: CellStyle,
	palette: ViewPalette,
): void {
	canvas.drawText(x, y, label, palette.style("muted"), labelW, false, palette.ascii);
	const vx = x + labelW + 1;
	const vw = Math.max(0, width - labelW - 1);
	if (vw > 0) {
		canvas.drawText(vx, y, value, valueStyle, vw, true, palette.ascii);
	}
}

export function renderOverviewTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	lang: OrdonLanguage,
): void {
	const w = canvas.width;
	const act = snapshot.activity;
	const ms = snapshot.metricsSummary;
	const u = snapshot.totalUsage;

	// 1. Top KPI strip: 4 cards on wide screens, single compact bar on narrow screens.
	let curY = top;
	const kpiH = w >= 88 && bodyH >= 15 ? 4 : bodyH >= 12 ? 3 : 2;
	if (w >= 88 && kpiH === 4) {
		const cardW = Math.floor(w / 4);
		const utilMain =
			act.staffCount > 0 && act.staffRunningRate !== undefined
				? pickLang(lang, bi(`Running ${fmtRate(act.staffRunningRate)}`, `运行 ${fmtRate(act.staffRunningRate)}`))
				: pickLang(lang, bi("No staff yet", "暂无下属"));
		const utilStyle =
			act.staffCount === 0 || act.staffRunningRate === undefined
				? palette.style("dim", { bold: true })
				: act.staffRunningRate >= 0.5
					? palette.style("success", { bold: true })
					: act.staffRunningRate >= 0.25
						? palette.style("warning", { bold: true })
						: palette.style("error", { bold: true });
		const utilSub =
			act.staffCount > 0
				? pickLang(
						lang,
						bi(
							`wait ${fmtRate(act.staffWaitingRate)} · idle ${fmtRate(act.staffIdleRate)}`,
							`等待 ${fmtRate(act.staffWaitingRate)} · 空闲 ${fmtRate(act.staffIdleRate)}`,
						),
					)
				: pickLang(lang, bi("boss only", "仅前台运行"));

		const wallMain = act.hasTimeline
			? `${formatDuration(act.effectiveWallMs)} · ${fmtParallel(act.avgParallelism, palette.ascii)}`
			: ms.totalTasks > 0
				? pickLang(lang, bi(`${ms.doneTasks}/${ms.totalTasks} tasks`, `${ms.doneTasks}/${ms.totalTasks} 任务`))
				: pickLang(lang, bi(`${snapshot.traceSummary.totals.turns} turns`, `${snapshot.traceSummary.totals.turns} 回合`));
		const wallSub = act.hasTimeline
			? pickLang(
					lang,
					bi(
						`pk ${act.peakParallelism} · work ${formatDuration(act.staffTaskWorkMs || act.totalRunningAgentMs)}`,
						`峰值 ${act.peakParallelism} 人 · 工时 ${formatDuration(act.staffTaskWorkMs || act.totalRunningAgentMs)}`,
					),
				)
			: pickLang(
					lang,
					bi(
						`avg ${ms.avgDurationMs !== undefined ? formatDuration(ms.avgDurationMs) : "-"}`,
						`均耗 ${ms.avgDurationMs !== undefined ? formatDuration(ms.avgDurationMs) : "-"}`,
					),
				);

		const cacheSub =
			u.cacheWrite > 0
				? pickLang(
						lang,
						bi(
							`cache ${fmtRate(snapshot.overallCacheHitRate)} · write ${fmtTok(u.cacheWrite)}`,
							`缓存命中 ${fmtRate(snapshot.overallCacheHitRate)} · 写 ${fmtTok(u.cacheWrite)}`,
						),
					)
				: pickLang(
						lang,
						bi(
							`cache hit ${fmtRate(snapshot.overallCacheHitRate)}`,
							`缓存命中 ${fmtRate(snapshot.overallCacheHitRate)}`,
						),
					);

		const cards: Array<{ title: string; main: string; mainStyle: CellStyle; sub: string }> = [
			{
				title: pickLang(lang, bi("Total tokens", "Token 总量")),
				main: `${fmtTok(snapshot.totalTokens)} tok`,
				mainStyle: palette.style("text", { bold: true }),
				sub: pickLang(
					lang,
					bi(
						`out ${fmtTok(u.output)} · in ${fmtTok(u.input)}`,
						`输出 ${fmtTok(u.output)} · 新输入 ${fmtTok(u.input)}`,
					),
				),
			},
			{
				title: pickLang(lang, bi("Wall & parallelism", "墙钟与并行")),
				main: wallMain,
				mainStyle: palette.style("accent", { bold: true }),
				sub: wallSub,
			},
			{
				title: pickLang(lang, bi("Staff utilization", "成员利用率")),
				main: utilMain,
				mainStyle: utilStyle,
				sub: utilSub,
			},
			{
				title: pickLang(lang, bi("Spend & cache", "费用与缓存")),
				main: fmtUsd(snapshot.totalCost),
				mainStyle: palette.style("warning", { bold: true }),
				sub: cacheSub,
			},
		];

		for (let i = 0; i < cards.length; i++) {
			const c = cards[i]!;
			const cx = i * cardW;
			const cw = i === cards.length - 1 ? w - cx : cardW;
			const inner = drawBoxSection(canvas, cx, curY, cw, 4, c.title, palette);
			canvas.drawText(inner.ix, inner.iy, c.main, c.mainStyle, inner.iw, true, palette.ascii);
			canvas.drawText(inner.ix, inner.iy + 1, c.sub, palette.style("muted"), inner.iw, true, palette.ascii);
		}
		curY += 4;
	} else {
		const inner = drawBoxSection(canvas, 0, curY, w, kpiH, pickLang(lang, bi("Overview", "总览")), palette);
		const utilStr =
			act.staffCount > 0 && act.staffRunningRate !== undefined
				? pickLang(
						lang,
						bi(
							` · staff ${fmtRate(act.staffRunningRate)} run`,
							` · 成员运行 ${fmtRate(act.staffRunningRate)}`,
						),
					)
				: "";
		const parStr = act.hasTimeline
			? pickLang(
					lang,
					bi(
						` · ${fmtParallel(act.avgParallelism, palette.ascii)} (peak ${act.peakParallelism})`,
						` · 并行 ${fmtParallel(act.avgParallelism, palette.ascii)} (峰${act.peakParallelism})`,
					),
				)
			: "";
		const summaryLine = pickLang(
			lang,
			bi(
				`${fmtTok(snapshot.totalTokens)} tok · ${fmtUsd(snapshot.totalCost)} · cache ${fmtRate(snapshot.overallCacheHitRate)}${parStr}${utilStr}`,
				`${fmtTok(snapshot.totalTokens)} tok · ${fmtUsd(snapshot.totalCost)} · 缓存 ${fmtRate(snapshot.overallCacheHitRate)}${parStr}${utilStr}`,
			),
		);
		if (inner.ih >= 1) {
			canvas.drawText(inner.ix, inner.iy, summaryLine, palette.style("text", { bold: true }), inner.iw, true, palette.ascii);
		}
		curY += kpiH;
	}

	// 2. Parallelism sparkline band (shown whenever timeline data exists and there is vertical room).
	let remH = top + bodyH - curY;
	if (act.hasTimeline && remH >= 11 && w >= 50) {
		const sparkH = 4;
		const gapHint =
			act.trimmedGaps.length > 0
				? pickLang(lang, bi(` · ${palette.ascii ? "|" : "┊"} silent trimmed`, ` · ${palette.ascii ? "|" : "┊"} 已切静默`))
				: "";
		const rightNote = pickLang(
			lang,
			bi(
				`peak ${act.peakParallelism} · avg ${act.avgParallelism.toFixed(1)}${gapHint}`,
				`峰值 ${act.peakParallelism} 人 · 均 ${act.avgParallelism.toFixed(1)}${gapHint}`,
			),
		);
		const sInner = drawBoxSection(
			canvas,
			0,
			curY,
			w,
			sparkH,
			pickLang(lang, bi("Parallelism timeline (running agents)", "并行度时间线（运行人数）")),
			palette,
			rightNote,
		);
		if (sInner.iw >= 8 && sInner.ih >= 1) {
			const sampled = sampleTeamTimeline(act, sInner.iw);
			drawConcurrencySparkline(canvas, sInner.ix, sInner.iy, sampled.concurrencySeries, sampled.peakConcurrency, palette);
			if (sInner.ih >= 2 && sampled.timeTicks.length >= 2) {
				let lastEnd = -2;
				for (let i = 0; i < sampled.timeTicks.length; i++) {
					const tick = sampled.timeTicks[i]!;
					const label = formatClock(tick.ts, false);
					const lw = visibleWidth(label);
					const tx =
						i === sampled.timeTicks.length - 1
							? Math.max(0, sInner.iw - lw)
							: Math.min(sInner.iw - lw, Math.max(0, tick.col));
					if (tx <= lastEnd + 1) continue;
					canvas.drawText(sInner.ix + tx, sInner.iy + 1, label, palette.style("dim"), lw, false, palette.ascii);
					lastEnd = tx + lw;
				}
			}
		}
		curY += sparkH;
		remH = top + bodyH - curY;
	}

	if (remH < 4) return;

	// 3. Lower section: Token ranking (left/top) + Efficiency highlights & token mix (right/bottom).
	const sideBySide = w >= 96 && remH >= 8;
	const rankRect = sideBySide
		? { x: 0, y: curY, w: Math.floor(w * 0.56), h: remH }
		: { x: 0, y: curY, w, h: Math.max(4, Math.ceil(remH * 0.55)) };
	const infoRect = sideBySide
		? { x: rankRect.w, y: curY, w: w - rankRect.w, h: remH }
		: { x: 0, y: curY + rankRect.h, w, h: remH - rankRect.h };

	// Left/top: Token ranking (sorted by Total Tokens descending, adaptive row count).
	const rankInner = drawBoxSection(
		canvas,
		rankRect.x,
		rankRect.y,
		rankRect.w,
		rankRect.h,
		pickLang(lang, bi(`Token ranking (${snapshot.agents.length})`, `Token 排行 (${snapshot.agents.length} 人)`)),
		palette,
		snapshot.agents.length > 0 ? pickLang(lang, bi("3 for members", "3 看成员明细")) : undefined,
	);
	if (snapshot.agents.length === 0) {
		canvas.drawText(
			rankInner.ix,
			rankInner.iy,
			pickLang(lang, bi("No member usage data yet", "暂无成员消耗数据")),
			palette.style("dim"),
			rankInner.iw,
			true,
			palette.ascii,
		);
	} else if (rankInner.ih >= 1) {
		const hasOverflow = snapshot.agents.length > rankInner.ih;
		const visibleCount = hasOverflow && rankInner.ih >= 3 ? rankInner.ih - 1 : Math.min(snapshot.agents.length, rankInner.ih);
		const visible = snapshot.agents.slice(0, visibleCount);
		const maxTok = Math.max(1, ...snapshot.agents.map((a) => a.usage.total));
		const totalTok = Math.max(1, snapshot.totalTokens);

		const tokTexts = visible.map((row) => `${fmtTok(row.usage.total)} tok`);
		const pctTexts = visible.map((row) => fmtPct(row.usage.total, totalTok));
		const outTexts = visible.map((row) => pickLang(lang, bi(`out ${fmtTok(row.usage.output)}`, `输出 ${fmtTok(row.usage.output)}`)));
		const costTexts = visible.map((row) => fmtUsd(row.cost));

		const naturalWhoW = Math.max(4, ...visible.map((row) => visibleWidth(formatAgentLabel(row, lang))));
		const tokW = Math.min(14, Math.max(8, ...tokTexts.map((t) => visibleWidth(t))));
		const pctW = 4;
		const outW = Math.max(8, ...outTexts.map((t) => visibleWidth(t)));
		const costW = Math.max(6, ...costTexts.map((t) => visibleWidth(t)));

		const showPct = rankInner.iw >= 12 + 1 + tokW + 1 + pctW;
		const barBase = 1 + tokW + (showPct ? 1 + pctW : 0);
		const showOut = rankInner.iw >= 14 + barBase + 2 + 8 + 2 + outW;
		const showCost = rankInner.iw >= 14 + barBase + 2 + 10 + 2 + outW + 2 + costW;
		const rightExtra = (showOut ? 2 + outW : 0) + (showCost ? 2 + costW : 0);
		const desiredWhoW = Math.min(18, Math.max(10, naturalWhoW));
		const rawBarSpace = rankInner.iw - desiredWhoW - barBase - rightExtra - 2;
		const barW = rawBarSpace >= 6 ? Math.min(24, rawBarSpace) : 0;
		const showBar = barW >= 6;
		const fixedUsed = barBase + (showBar ? 2 + barW : 0) + rightExtra;
		// Allow the label column to shrink instead of forcing a floor: a hard minimum pushes the token column past rankInner.iw on narrow terminals.
		const whoW = Math.max(0, Math.min(desiredWhoW, rankInner.iw - fixedUsed));

		const whoX = rankInner.ix;
		const tokX = whoX + whoW + 1;
		const pctX = tokX + tokW + 1;
		const barX = (showPct ? pctX + pctW : tokX + tokW) + 2;
		const outX = (showBar ? barX + barW : showPct ? pctX + pctW : tokX + tokW) + 2;
		const costX = (showOut ? outX + outW : outX - 2) + 2;

		canvas.withClip({ x: rankInner.ix, y: rankInner.iy, w: rankInner.iw, h: rankInner.ih }, () => {
			for (let i = 0; i < visible.length; i++) {
				const row = visible[i]!;
				const ry = rankInner.iy + i;
				const whoText = fitAgentLabel(row, whoW, palette.ascii, lang);
				canvas.drawText(
					whoX,
					ry,
					whoText,
					row.isBoss ? palette.style("warning", { bold: true }) : palette.style("text", { bold: true }),
					whoW,
					false,
					palette.ascii,
				);
				drawRightText(canvas, tokX, ry, tokW, tokTexts[i]!, palette.style("text"), palette.ascii);
				if (showPct) {
					drawRightText(canvas, pctX, ry, pctW, pctTexts[i]!, palette.style("muted"), palette.ascii);
				}
				if (showBar) {
					drawMeterBar(
						canvas,
						barX,
						ry,
						barW,
						row.usage.total / maxTok,
						row.isBoss ? palette.style("warning") : palette.style("accent"),
						palette.style("dim"),
						palette.ascii,
					);
				}
				if (showOut) {
					drawRightText(canvas, outX, ry, outW, outTexts[i]!, palette.style("muted"), palette.ascii);
				}
				if (showCost) {
					drawRightText(canvas, costX, ry, costW, costTexts[i]!, palette.style("dim"), palette.ascii);
				}
			}

			if (hasOverflow && rankInner.ih >= 3) {
				const more = snapshot.agents.length - visibleCount;
				canvas.drawText(
					rankInner.ix,
					rankInner.iy + visibleCount,
					pickLang(lang, bi(`… +${more} more (press 3 for all members)`, `… 另有 ${more} 人（按 3 查看全部成员）`)),
					palette.style("dim"),
					rankInner.iw,
					true,
					palette.ascii,
				);
			}
		});
	}

	// Right/bottom: Key efficiency signals + Token composition bar.
	if (infoRect.h >= 3) {
		const infoInner = drawBoxSection(
			canvas,
			infoRect.x,
			infoRect.y,
			infoRect.w,
			infoRect.h,
			pickLang(lang, bi("Efficiency highlights", "效能要点")),
			palette,
			act.hasTimeline ? pickLang(lang, bi("2 for swimlane", "2 看泳道")) : undefined,
		);
		if (infoInner.ih >= 1 && infoInner.iw >= 10) {
			const rows: Array<{ label: string; value: string; style: CellStyle }> = [];

			// 1. Staff tasks & rework / first-pass quality
			if (act.staffTasksTotal > 0) {
				const liveStr =
					act.staffTasksLive > 0
						? pickLang(lang, bi(` · ${act.staffTasksLive} live`, ` · 在途 ${act.staffTasksLive}`))
						: "";
				const reworkStr =
					act.reworkTasks > 0
						? pickLang(
								lang,
								bi(
									` · rework ${act.reworkTasks} · 1st-pass ${fmtRate(act.firstPassRate)}`,
									` · 返工 ${act.reworkTasks} · 一次过 ${fmtRate(act.firstPassRate)}`,
								),
							)
						: pickLang(lang, bi(" · 0 rework", " · 零返工"));
				rows.push({
					label: pickLang(lang, bi("Tasks", "任务交付")),
					value: pickLang(
						lang,
						bi(
							`${act.staffTasksDone}/${act.staffTasksTotal} done${liveStr}${reworkStr}`,
							`${act.staffTasksDone}/${act.staffTasksTotal} 完成${liveStr}${reworkStr}`,
						),
					),
					style: act.staffTasksFailed > 0 ? palette.style("warning") : palette.style("success"),
				});
			} else if (ms.totalTasks > 0) {
				rows.push({
					label: pickLang(lang, bi("Tasks", "任务交付")),
					value: pickLang(
						lang,
						bi(
							`${ms.doneTasks}/${ms.totalTasks} done (${fmtRate(ms.successRate)})`,
							`${ms.doneTasks}/${ms.totalTasks} 完成 (${fmtRate(ms.successRate)})`,
						),
					),
					style: palette.style("text"),
				});
			}

			// 2. Management overhead (strictly measured by Tokens, NOT cost!)
			if (act.management.tokenShare !== undefined) {
				rows.push({
					label: pickLang(lang, bi("Mgmt share", "管理开销")),
					value: pickLang(
						lang,
						bi(
							`tokens ${fmtRatePrecise(act.management.tokenShare)} · out ${fmtRatePrecise(act.management.outputShare)}`,
							`Token ${fmtRatePrecise(act.management.tokenShare)} · 输出 ${fmtRatePrecise(act.management.outputShare)}`,
						),
					),
					style: palette.style("text"),
				});
			}

			// 3. Long-tail share
			if (act.tailShare !== undefined) {
				rows.push({
					label: pickLang(lang, bi("Long tail", "长尾占比")),
					value: pickLang(
						lang,
						bi(
							`${fmtRate(act.tailShare)} time at 1 running (${formatDuration(act.tailDurationMs)})`,
							`${fmtRate(act.tailShare)} 时间仅 1 人运行 (${formatDuration(act.tailDurationMs)})`,
						),
					),
					style: act.tailShare >= 0.3 ? palette.style("warning") : palette.style("text"),
				});
			}

			// 4. Dispatch & acceptance latencies
			if (act.avgDispatchLatencyMs !== undefined || act.avgAcceptLatencyMs !== undefined) {
				const parts: string[] = [];
				if (act.avgDispatchLatencyMs !== undefined) {
					parts.push(
						pickLang(
							lang,
							bi(
								`dispatch ${formatDuration(act.avgDispatchLatencyMs)}`,
								`派活均 ${formatDuration(act.avgDispatchLatencyMs)}`,
							),
						),
					);
				}
				if (act.avgAcceptLatencyMs !== undefined) {
					parts.push(
						pickLang(
							lang,
							bi(
								`review ${formatDuration(act.avgAcceptLatencyMs)}`,
								`验收均 ${formatDuration(act.avgAcceptLatencyMs)}`,
							),
						),
					);
				}
				rows.push({
					label: pickLang(lang, bi("Latency", "流转延迟")),
					value: parts.join(" · "),
					style: (act.avgAcceptLatencyMs ?? 0) >= 60_000 ? palette.style("warning") : palette.style("text"),
				});
			}

			// 5. Top bottleneck (longest single review wait, or active wait)
			if (act.reviewWaits.length > 0) {
				const topRev = [...act.reviewWaits].sort((a, b) => b.maxSingleMs - a.maxSingleMs || b.totalMs - a.totalMs)[0]!;
				rows.push({
					label: pickLang(lang, bi("Slowest rev", "最久等验收")),
					value: pickLang(
						lang,
						bi(
							`${topRev.memberCodename} → ${topRev.reviewerCodename} ${formatDuration(topRev.maxSingleMs)}`,
							`${topRev.memberCodename} 等 ${topRev.reviewerCodename} ${formatDuration(topRev.maxSingleMs)}`,
						),
					),
					style: topRev.maxSingleMs >= 60_000 ? palette.style("warning") : palette.style("text"),
				});
			} else if (act.activeWaits.length > 0) {
				const topAct = act.activeWaits[0]!;
				rows.push({
					label: pickLang(lang, bi("Active wait", "主动等待")),
					value: pickLang(
						lang,
						bi(
							`${topAct.codename} ${formatDuration(topAct.totalMs)} (${topAct.count}x)`,
							`${topAct.codename} 等进展 ${formatDuration(topAct.totalMs)} (${topAct.count}次)`,
						),
					),
					style: palette.style("muted"),
				});
			}

			// 6. Compaction & standalone distillation overhead summary (only if non-zero!)
			const { bili } = snapshot.traceSummary;
			const foldCount = bili.toolOnlyTurns + bili.toolMixedTurns + bili.autoFoldTurns;
			if (foldCount > 0) {
				const dropStr =
					bili.avgPromptDrop !== undefined
						? pickLang(lang, bi(` · avg -${fmtTok(bili.avgPromptDrop)}`, ` · 均降 ${fmtTok(bili.avgPromptDrop)}`))
						: "";
				rows.push({
					label: pickLang(lang, bi("Compaction", "上下文折叠")),
					value: pickLang(lang, bi(`${foldCount} folds${dropStr}`, `${foldCount} 次${dropStr}`)),
					style: palette.style("muted"),
				});
			}
			if (snapshot.distillation.count > 0) {
				rows.push({
					label: pickLang(lang, bi("Distillation", "上下文蒸馏")),
					value: pickLang(
						lang,
						bi(
							`${snapshot.distillation.count}x · ${fmtTok(snapshot.distillation.usage.total)} · ${fmtUsd(snapshot.distillation.cost)}`,
							`${snapshot.distillation.count} 次 · ${fmtTok(snapshot.distillation.usage.total)} · ${fmtUsd(snapshot.distillation.cost)}`,
						),
					),
					style: palette.style("muted"),
				});
			}

			const labelW = Math.max(8, ...rows.map((r) => visibleWidth(r.label)));
			const reserveMix = infoInner.ih >= rows.length + 3 && u.total > 0 ? 3 : 0;
			const maxRows = Math.max(1, infoInner.ih - reserveMix);
			let iy = infoInner.iy;
			for (let i = 0; i < Math.min(rows.length, maxRows); i++) {
				const row = rows[i]!;
				drawKeyValRow(canvas, infoInner.ix, iy, infoInner.iw, row.label, labelW, row.value, row.style, palette);
				iy += 1;
			}

			if (rows.length === 0) {
				canvas.drawText(
					infoInner.ix,
					iy,
					pickLang(
						lang,
						bi("Run tasks to see parallelism, utilization and review latencies", "运行任务后将展示并行度、利用率与验收瓶颈"),
					),
					palette.style("dim"),
					infoInner.iw,
					true,
					palette.ascii,
				);
				iy += 1;
			}

			// Token mix stacked bar at bottom of the highlights card when vertical room permits.
			if (u.total > 0 && infoInner.iy + infoInner.ih - iy >= 3) {
				const barY = infoInner.iy + infoInner.ih - 2;
				drawStackedBar(
					canvas,
					infoInner.ix,
					barY,
					infoInner.iw,
					[
						{ value: u.cacheRead, style: palette.style("success"), asciiChar: "R" },
						{ value: u.input, style: palette.style("error"), asciiChar: "I" },
						{ value: u.cacheWrite, style: palette.style("accent"), asciiChar: "W" },
						{ value: u.output, style: palette.style("warning"), asciiChar: "O" },
					],
					palette.style("dim"),
					palette.ascii,
				);
				const parts: string[] = [
					pickLang(lang, bi(`hit ${fmtPct(u.cacheRead, u.total)}`, `缓存读 ${fmtPct(u.cacheRead, u.total)}`)),
					pickLang(lang, bi(`new ${fmtPct(u.input, u.total)}`, `新输入 ${fmtPct(u.input, u.total)}`)),
				];
				if (u.cacheWrite > 0) {
					parts.push(pickLang(lang, bi(`write ${fmtPct(u.cacheWrite, u.total)}`, `缓存写 ${fmtPct(u.cacheWrite, u.total)}`)));
				}
				parts.push(pickLang(lang, bi(`out ${fmtPct(u.output, u.total)}`, `输出 ${fmtPct(u.output, u.total)}`)));
				canvas.drawText(infoInner.ix, barY + 1, parts.join(" · "), palette.style("dim"), infoInner.iw, true, palette.ascii);
			}
		}
	}
}
