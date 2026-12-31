import { visibleWidth } from "@earendil-works/pi-tui";
import { pickLang, type OrdonLanguage } from "../../i18n/index.js";
import { formatDuration } from "../../workflow/metrics.js";
import { hasAnyOpsCounters } from "../../workflow/ops-counters.js";
import type { CacheMissCause } from "../../workflow/token-trace.js";
import type { Canvas, CellStyle } from "../view/canvas.js";
import { formatClock } from "../view/messages.js";
import type { ViewPalette } from "../view/palette.js";
import { bossSchedulingCategoryLabel, formatWorkflowTimeBreakdown } from "./model.js";
import {
	bi,
	causeLabel,
	clipByWidth,
	displayMemberRef,
	drawBoxSection,
	fitAgentLabel,
	fmtRate,
	fmtTok,
	fmtUsd,
	formatTriggerKey,
	METER_FILL_CHAR,
	METER_TRACK_CHAR,
	padCols,
} from "./render-format.js";
import type { CostSnapshot, CostViewState } from "./types.js";

interface DiagLine {
	text: string;
	style: CellStyle;
}

function sectionHeader(title: string, palette: ViewPalette): DiagLine {
	const bar = palette.ascii ? "--" : "──";
	return { text: `${bar} ${title} ${bar}`, style: palette.style("accent", { bold: true }) };
}

/**
 * Diagnostics tab (Tab 5): combines Cache & Compaction, Top Cache Misses, Top Tools,
 * Collaboration Edges, and Wake Sources into one cleanly formatted scrollable report,
 * hiding zero-value noise rows.
 */
export function renderDiagTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	lookup: ReadonlyMap<string, string>,
	lang: OrdonLanguage,
): void {
	const w = canvas.width;
	const { bili, cacheHealth, byTool, byEdge, byTrigger, costSplit } = snapshot.traceSummary;
	const { scheduling } = snapshot;
	const orch = scheduling.orchestration;
	const hasOrch = Boolean(
		orch &&
			(orch.bossWakes > 0 ||
				orch.bossActiveQueries > 0 ||
				orch.autoTransitions > 0 ||
				orch.queuedTasks > 0 ||
				orch.idleWithAssignableMs > 0 ||
				orch.stalledForSuperiorNodes > 0 ||
				orch.workflows.length > 0 ||
				hasAnyOpsCounters(orch.opsCounters)),
	);

	if (!snapshot.hasTraces && scheduling.kpis.totalVerifyRuns === 0 && !hasOrch && snapshot.distillation.count === 0) {
		state.scrollLimit = 0;
		const inner = drawBoxSection(
			canvas,
			0,
			top,
			w,
			bodyH,
			pickLang(lang, bi("Diagnostics (scheduling, cache, tools & comms)", "诊断（调度成本、缓存、工具与沟通）")),
			palette,
		);
		canvas.drawText(
			inner.ix,
			inner.iy,
			pickLang(
				lang,
				bi(
					"No turn-level traces yet (needs .pi/ordon/logs/token-trace.jsonl); scheduling, cache, tool and comm diagnostics are computed from traces.",
					"暂无回合级追踪记录（需 .pi/ordon/logs/token-trace.jsonl），调度成本、缓存、工具与沟通诊断依赖 trace 数据。",
				),
			),
			palette.style("muted"),
			inner.iw,
			true,
			palette.ascii,
		);
		return;
	}

	const lines: DiagLine[] = [];

	// Section 0: Boss scheduling cost breakdown & efficiency KPIs
	if (scheduling.hasBossTurns || scheduling.kpis.totalVerifyRuns > 0) {
		const { kpis } = scheduling;
		lines.push(
			sectionHeader(
				pickLang(lang, bi("Boss scheduling cost & efficiency", "Boss 调度成本与效率指标")),
				palette,
			),
		);
		if (scheduling.hasBossTurns) {
			const activeCats = scheduling.categories
				.filter((c) => c.turns > 0)
				.sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
			const labelW = Math.max(14, ...activeCats.map((c) => visibleWidth(bossSchedulingCategoryLabel(c.key, lang))));
			const barW = Math.max(8, Math.min(18, Math.floor((w - 58) / 2)));
			const fillChar = palette.ascii ? "#" : METER_FILL_CHAR;
			const emptyChar = palette.ascii ? "." : METER_TRACK_CHAR;
			for (const cat of activeCats) {
				const label = padCols(bossSchedulingCategoryLabel(cat.key, lang), labelW);
				const filled = Math.round(Math.min(1, Math.max(0, cat.tokenShare)) * barW);
				const bar = fillChar.repeat(filled) + emptyChar.repeat(Math.max(0, barW - filled));
				const isWaste = cat.key === "status_injection" || cat.key === "wait_wake";
				lines.push({
					text: pickLang(
						lang,
						bi(
							`  ${label}  ${fmtTok(cat.tokens).padStart(7)}  ${fmtRate(cat.tokenShare).padStart(4)}  ${bar}  ${fmtUsd(cat.cost).padStart(7)}  ${String(cat.turns).padStart(3)} turns`,
							`  ${label}  ${fmtTok(cat.tokens).padStart(7)}  ${fmtRate(cat.tokenShare).padStart(4)}  ${bar}  ${fmtUsd(cat.cost).padStart(7)}  ${String(cat.turns).padStart(3)}轮`,
						),
					),
					style: isWaste && cat.tokenShare >= 0.15 ? palette.style("warning") : palette.style("text"),
				});
			}

			// Compact KPI summary lines covering all 7 efficiency indicators
			const avgIn = kpis.avgInputPerWake !== undefined ? fmtTok(kpis.avgInputPerWake) : "-";
			const avgUncached = kpis.avgUncachedInputPerWake !== undefined ? fmtTok(kpis.avgUncachedInputPerWake) : "-";
			const perTaskText =
				kpis.completedTasks > 0 && kpis.costPerCompletedTask !== undefined && kpis.tokensPerCompletedTask !== undefined
					? pickLang(
							lang,
							bi(
								`${fmtUsd(kpis.costPerCompletedTask)} / ${fmtTok(kpis.tokensPerCompletedTask)} tok (${kpis.completedTasks} done)`,
								`${fmtUsd(kpis.costPerCompletedTask)} / ${fmtTok(kpis.tokensPerCompletedTask)} tok（${kpis.completedTasks}项完工）`,
							),
						)
					: "-";
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Avg input/wake: ${avgIn} (new ${avgUncached}) · Per completed task: ${perTaskText}`,
						`  每次唤醒均输入：${avgIn}（新输入 ${avgUncached}）· 单完工任务调度：${perTaskText}`,
					),
				),
				style: palette.style("muted"),
			});

			const statusTag = kpis.statusMeasurementMode === "estimated" ? pickLang(lang, bi(" est.", " 估")) : "";
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Repeated status: ${fmtRate(kpis.repeatedStatusTokenShare)} (${fmtTok(kpis.repeatedStatusTokens)} tok${statusTag}) · No-op wakes: ${kpis.noopWakes}/${kpis.bossTurns} (${fmtRate(kpis.noopWakeRate)}, ${fmtUsd(kpis.noopWakeCost)})`,
						`  重复状态占比：${fmtRate(kpis.repeatedStatusTokenShare)}（${fmtTok(kpis.repeatedStatusTokens)} tok${statusTag}）· 无效唤醒：${kpis.noopWakes}/${kpis.bossTurns}（${fmtRate(kpis.noopWakeRate)}，${fmtUsd(kpis.noopWakeCost)}）`,
					),
				),
				style: kpis.noopWakes > 0 || (kpis.repeatedStatusTokenShare ?? 0) >= 0.15 ? palette.style("warning") : palette.style("muted"),
			});

			const reviewPart =
				kpis.reviewTokens > 0 || kpis.devTokens > 0
					? pickLang(
							lang,
							bi(
								`Review share: ${fmtRate(kpis.reviewCostShare)} of total (${fmtUsd(kpis.reviewCost)} vs dev ${fmtUsd(kpis.devCost)}, ratio ${fmtRate(kpis.reviewToDevRatio)})`,
								`审查占比：占总费 ${fmtRate(kpis.reviewCostShare)}（审查 ${fmtUsd(kpis.reviewCost)} / 开发 ${fmtUsd(kpis.devCost)}，比值 ${fmtRate(kpis.reviewToDevRatio)}）`,
							),
						)
					: "";
			const uncachedTag = kpis.uncachedCostExact ? "" : pickLang(lang, bi(" est.", " 估"));
			const cachePart = pickLang(
				lang,
				bi(
					`Cache hit: boss ${fmtRate(kpis.bossCacheHitRate)} / team ${fmtRate(kpis.overallCacheHitRate)} · Uncached input: boss ${fmtUsd(kpis.bossUncachedInputCost)} / team ${fmtUsd(kpis.overallUncachedInputCost)}${uncachedTag}`,
					`缓存命中：Boss ${fmtRate(kpis.bossCacheHitRate)} / 全局 ${fmtRate(kpis.overallCacheHitRate)} · 未缓存输入成本：Boss ${fmtUsd(kpis.bossUncachedInputCost)} / 全局 ${fmtUsd(kpis.overallUncachedInputCost)}${uncachedTag}`,
				),
			);
			lines.push({ text: `  ${cachePart}`, style: palette.style("muted") });
			if (reviewPart) {
				lines.push({ text: `  ${reviewPart}`, style: palette.style("muted") });
			}
		}

		if (kpis.totalVerifyRuns > 0) {
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Duplicate verifications: ${kpis.duplicateVerifyRuns}/${kpis.totalVerifyRuns} runs · wasted ${formatDuration(kpis.duplicateVerifyDurationMs)} (of ${formatDuration(kpis.totalVerifyDurationMs)})`,
						`  重复验证耗时：${formatDuration(kpis.duplicateVerifyDurationMs)}（重复 ${kpis.duplicateVerifyRuns}/${kpis.totalVerifyRuns} 次，总计 ${formatDuration(kpis.totalVerifyDurationMs)}）`,
					),
				),
				style: kpis.duplicateVerifyRuns > 0 ? palette.style("warning") : palette.style("muted"),
			});
		}

		if (hasOrch || snapshot.hasTraces) {
			lines.push({ text: "", style: palette.style("dim") });
		}
	}

	// Section 0b: Objective orchestration flow & friction diagnostics (no org-form scoring or leaderboards)
	if (hasOrch && orch) {
		lines.push(
			sectionHeader(
				pickLang(lang, bi("Orchestration flow & friction (objective)", "编排流转与摩擦（客观观测）")),
				palette,
			),
		);
		if (orch.bossWakes > 0 || orch.bossActiveQueries > 0) {
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Boss wakes: ${orch.bossWakes} (${orch.bossEventWakes} event) · Active queries: ${orch.bossActiveQueries} (${orch.bossQueryTurns} turns) · Repeated: ${orch.repeatedQueries} queries, ${orch.repeatedStatusWakes} status wakes`,
						`  Boss 唤醒：${orch.bossWakes}次（事件 ${orch.bossEventWakes}）· 主动查询：${orch.bossActiveQueries}次（${orch.bossQueryTurns}轮）· 重复：查询 ${orch.repeatedQueries}次 / 状态唤醒 ${orch.repeatedStatusWakes}次`,
					),
				),
				style: orch.repeatedQueries > 0 ? palette.style("warning") : palette.style("text"),
			});
		}
		if (orch.autoTransitions > 0 || orch.manualReworks > 0 || orch.workflows.length > 0) {
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Auto transitions: ${orch.autoTransitions} (0-wakeup) · Manual reworks: ${orch.manualReworks} · Workflows: ${orch.workflows.length}`,
						`  自动节点转换：${orch.autoTransitions}次（0唤醒）· 上级返工：${orch.manualReworks}轮 · 工作流：${orch.workflows.length}条`,
					),
				),
				style: palette.style("muted"),
			});
		}
		if (orch.queuedTasks > 0 || orch.idleWithAssignableMs > 0) {
			const avgQ = orch.avgQueueMs !== undefined ? formatDuration(orch.avgQueueMs) : "-";
			const idleOverlap =
				orch.idleWithAssignableMs > 0
					? pickLang(
							lang,
							bi(
								` · Idle w/ assignable: ${formatDuration(orch.idleWithAssignableMs)} (${fmtRate(orch.idleWithAssignableShare)} wall)`,
								` · 空闲×可分配重叠：${formatDuration(orch.idleWithAssignableMs)}（${fmtRate(orch.idleWithAssignableShare)}墙钟）`,
							),
						)
					: "";
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Queueing (${orch.queuedTasks}): total ${formatDuration(orch.totalQueueMs)} · avg ${avgQ} · max ${formatDuration(orch.maxQueueMs)}${idleOverlap}`,
						`  任务排队（${orch.queuedTasks}项）：总 ${formatDuration(orch.totalQueueMs)} · 均 ${avgQ} · 最长 ${formatDuration(orch.maxQueueMs)}${idleOverlap}`,
					),
				),
				style: orch.idleWithAssignableMs > 0 ? palette.style("warning") : palette.style("muted"),
			});
		}
		if (orch.stalledForSuperiorNodes > 0) {
			const avgSup = orch.avgSuperiorWaitMs !== undefined ? formatDuration(orch.avgSuperiorWaitMs) : "-";
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  Waiting on superior: ${orch.stalledForSuperiorNodes} nodes · total ${formatDuration(orch.totalSuperiorWaitMs)} · avg ${avgSup}`,
						`  等待上级操作停滞：${orch.stalledForSuperiorNodes}节点 · 总 ${formatDuration(orch.totalSuperiorWaitMs)} · 均 ${avgSup}`,
					),
				),
				style: palette.style("muted"),
			});
		}
		const wfRows = orch.workflows.slice(0, 6);
		if (wfRows.length > 0) {
			const labelW = Math.min(24, Math.max(12, ...wfRows.map((r) => visibleWidth(r.label))));
			for (const wf of wfRows) {
				const lbl = padCols(clipByWidth(wf.label, labelW, palette.ascii), labelW);
				const breakdown = formatWorkflowTimeBreakdown(wf, lang);
				const breakdownPart = breakdown ? `  (${breakdown})` : "";
				const autoPart = wf.autoTransitions > 0 ? pickLang(lang, bi(` auto ${wf.autoTransitions}`, ` 跳${wf.autoTransitions}`)) : "";
				lines.push({
					text: `  ${lbl}  ${wf.status.padEnd(10)}  ${fmtTok(wf.tokens).padStart(7)}  ${fmtUsd(wf.cost).padStart(7)}  wall ${formatDuration(wf.wallMs)}${breakdownPart}${autoPart}`,
					style: palette.style("text"),
				});
			}
		}
		const ops = orch.opsCounters;
		if (ops && hasAnyOpsCounters(ops)) {
			lines.push({ text: "", style: palette.style("dim") });
			lines.push(
				sectionHeader(
					pickLang(lang, bi("Team operational counters (objective)", "团队运行事件计数（客观事实）")),
					palette,
				),
			);
			if (ops.notificationsEmitted > 0 || ops.notificationsDelivered > 0 || ops.notificationsSuppressed > 0) {
				lines.push({
					text: pickLang(
						lang,
						bi(
							`  Notifications: emitted ${ops.notificationsEmitted} · delivered ${ops.notificationsDelivered} · stale suppressed ${ops.notificationsSuppressed}`,
							`  通知：产生 ${ops.notificationsEmitted} · 实际投递 ${ops.notificationsDelivered} · 过期抑制 ${ops.notificationsSuppressed}`,
						),
					),
					style: palette.style("text"),
				});
			}
			const wtParts: string[] = [];
			if (ops.worktreeSyncs > 0) {
				wtParts.push(pickLang(lang, bi(`syncs ${ops.worktreeSyncs}`, `工作树同步 ${ops.worktreeSyncs}`)));
			}
			if (ops.integrationConflicts > 0) {
				wtParts.push(pickLang(lang, bi(`conflicts ${ops.integrationConflicts}`, `集成冲突 ${ops.integrationConflicts}`)));
			}
			if (ops.snapshotsCreated > 0 || ops.snapshotsCleaned > 0) {
				wtParts.push(
					pickLang(
						lang,
						bi(
							`snapshots ${ops.snapshotsCreated} created / ${ops.snapshotsCleaned} cleaned`,
							`快照 建 ${ops.snapshotsCreated} / 清 ${ops.snapshotsCleaned}`,
						),
					),
				);
			}
			if (ops.verificationsExpired > 0) {
				wtParts.push(pickLang(lang, bi(`verifications expired ${ops.verificationsExpired}`, `验证过期 ${ops.verificationsExpired}`)));
			}
			if (wtParts.length > 0) {
				lines.push({
					text: `  ${wtParts.join(" · ")}`,
					style: palette.style("muted"),
				});
			}
		}
		if (snapshot.hasTraces || snapshot.distillation.count > 0) {
			lines.push({ text: "", style: palette.style("dim") });
		}
	}

	if (snapshot.distillation.count > 0) {
		lines.push(
			sectionHeader(
				pickLang(lang, bi("Context distillation (standalone)", "上下文蒸馏（独立计费）")),
				palette,
			),
		);
		lines.push({
			text: pickLang(
				lang,
				bi(
					`  Distillation (excluded from member/task bills): ${snapshot.distillation.count}x · ${fmtTok(snapshot.distillation.usage.total)} tok · ${fmtUsd(snapshot.distillation.cost)}`,
					`  上下文蒸馏（不计入成员/任务账单）：${snapshot.distillation.count} 次 · ${fmtTok(snapshot.distillation.usage.total)} tok · ${fmtUsd(snapshot.distillation.cost)}`,
				),
			),
			style: palette.style("text"),
		});
		if (snapshot.hasTraces) {
			lines.push({ text: "", style: palette.style("dim") });
		}
	}

	if (snapshot.hasTraces) {
	// Section 1: Cache health & compaction overhead (non-zero items only)
	lines.push(sectionHeader(pickLang(lang, bi("Cache health & compaction", "缓存健康与压缩开销")), palette));
	lines.push({
		text: pickLang(
			lang,
			bi(
				`  Overall cache hit ${fmtRate(snapshot.overallCacheHitRate)} · cache read ${fmtTok(snapshot.totalUsage.cacheRead)} · new input ${fmtTok(snapshot.totalUsage.input)}${snapshot.totalUsage.cacheWrite > 0 ? ` · cache write ${fmtTok(snapshot.totalUsage.cacheWrite)}` : ""}`,
				`  全局缓存命中 ${fmtRate(snapshot.overallCacheHitRate)} · 缓存读 ${fmtTok(snapshot.totalUsage.cacheRead)} · 新输入 ${fmtTok(snapshot.totalUsage.input)}${snapshot.totalUsage.cacheWrite > 0 ? ` · 缓存写 ${fmtTok(snapshot.totalUsage.cacheWrite)}` : ""}`,
			),
		),
		style: palette.style("text"),
	});

	const foldParts: string[] = [];
	if (bili.toolOnlyTurns > 0) foldParts.push(pickLang(lang, bi(`tool folds ${bili.toolOnlyTurns}`, `工具压缩 ${bili.toolOnlyTurns}次`)));
	if (bili.toolMixedTurns > 0) foldParts.push(pickLang(lang, bi(`mixed ${bili.toolMixedTurns}`, `混合 ${bili.toolMixedTurns}次`)));
	if (bili.autoFoldTurns > 0) foldParts.push(pickLang(lang, bi(`auto fold ${bili.autoFoldTurns}`, `自动折叠 ${bili.autoFoldTurns}次`)));
	if (bili.acpMarkerTurns > 0) foldParts.push(pickLang(lang, bi(`ACP ${bili.acpMarkerTurns}`, `ACP ${bili.acpMarkerTurns}次`)));
	if (bili.blocksCreated > 0) foldParts.push(pickLang(lang, bi(`blocks ${bili.blocksCreated}`, `新建块 ${bili.blocksCreated}`)));
	if (bili.avgPromptDrop !== undefined) {
		foldParts.push(pickLang(lang, bi(`avg drop -${fmtTok(bili.avgPromptDrop)} tok`, `均降 ${fmtTok(bili.avgPromptDrop)} tok`)));
	}
	if (foldParts.length > 0) {
		lines.push({
			text: `  ${pickLang(lang, bi("Context folding", "上下文折叠"))}: ${foldParts.join(" · ")}`,
			style: palette.style("muted"),
		});
	}
	const taxParts: string[] = [];
	if (bili.totalToolTaxCost > 0) {
		taxParts.push(pickLang(lang, bi(`fold tool ${fmtUsd(bili.totalToolTaxCost)}`, `折叠工具 ${fmtUsd(bili.totalToolTaxCost)}`)));
	}
	if (bili.totalPostFoldCost > 0 || bili.totalPostFoldCacheWrite > 0) {
		taxParts.push(
			pickLang(
				lang,
				bi(
					`post-fold rewrite ${fmtUsd(bili.totalPostFoldCost)}${bili.totalPostFoldCacheWrite > 0 ? ` (cw ${fmtTok(bili.totalPostFoldCacheWrite)})` : ""}`,
					`折叠后重写 ${fmtUsd(bili.totalPostFoldCost)}${bili.totalPostFoldCacheWrite > 0 ? ` (写 ${fmtTok(bili.totalPostFoldCacheWrite)})` : ""}`,
				),
			),
		);
	}
	if (costSplit.piCompact.count > 0) {
		taxParts.push(
			pickLang(
				lang,
				bi(
					`Pi compaction ${fmtUsd(costSplit.piCompact.cost)} (${costSplit.piCompact.count}x)`,
					`会话压缩 ${fmtUsd(costSplit.piCompact.cost)} (${costSplit.piCompact.count}次)`,
				),
			),
		);
	}
	if (taxParts.length > 0) {
		lines.push({
			text: `  ${pickLang(lang, bi("Compaction spend", "压缩相关费用"))}: ${taxParts.join(" · ")}`,
			style: palette.style("muted"),
		});
	}

	const causeKeys: CacheMissCause[] = ["postCompression", "ordonReanchor", "coldStart", "ttlExpired", "other"];
	const activeCauses = causeKeys.filter((k) => cacheHealth.causes[k].count > 0);
	if (activeCauses.length > 0) {
		const causeW = Math.max(14, ...activeCauses.map((k) => visibleWidth(causeLabel(k, lang))));
		for (const key of activeCauses) {
			const b = cacheHealth.causes[key];
			const cwPart =
				b.cacheWriteTokens > 0
					? pickLang(lang, bi(`  cw ${fmtTok(b.cacheWriteTokens)}`, `  缓存写 ${fmtTok(b.cacheWriteTokens)}`))
					: "";
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  ${padCols(causeLabel(key, lang), causeW)}  ${String(b.count).padStart(3)}x  miss ${fmtTok(b.missedTokens).padStart(7)}${cwPart}  ${fmtUsd(b.cost)}`,
						`  ${padCols(causeLabel(key, lang), causeW)}  ${String(b.count).padStart(3)}次  未命中 ${fmtTok(b.missedTokens).padStart(7)}${cwPart}  ${fmtUsd(b.cost)}`,
					),
				),
				style: palette.style("warning"),
			});
		}
	}

	// Section 2: Top expensive cache miss / rewrite events
	const misses = cacheHealth.topMisses;
	if (misses.length > 0) {
		lines.push({ text: "", style: palette.style("dim") });
		lines.push(
			sectionHeader(
				pickLang(lang, bi(`Top cache misses / rewrites (${misses.length})`, `高代价缓存未命中 / 重写 (${misses.length})`)),
				palette,
			),
		);
		for (const ev of misses.slice(0, 15)) {
			const time = formatClock(ev.ts, true);
			const who = padCols(
				fitAgentLabel({ name: ev.agentName, codename: ev.codename, isBoss: ev.agentName === "boss" }, 12, palette.ascii, lang),
				12,
			);
			const cwPart =
				ev.cacheWrite > 0
					? pickLang(lang, bi(`  cw ${fmtTok(ev.cacheWrite)}`, `  缓存写 ${fmtTok(ev.cacheWrite)}`))
					: "";
			const missPart = pickLang(lang, bi(`miss ${fmtTok(ev.missedTokens)}`, `未命中 ${fmtTok(ev.missedTokens)}`));
			const idlePart =
				ev.idleMs !== undefined && ev.idleMs >= 1000
					? pickLang(lang, bi(`  idle ${formatDuration(ev.idleMs)}`, `  间隔 ${formatDuration(ev.idleMs)}`))
					: "";
			const trig = formatTriggerKey(ev.triggerKey, lookup, lang);
			lines.push({
				text: `  ${time}  ${who}  ${causeLabel(ev.cause, lang)}  ${missPart}${cwPart}${idlePart}  ${fmtUsd(ev.cost)}  [${trig}]`,
				style: palette.style("text"),
			});
		}
	}

	// Section 3: Top tools
	if (byTool.length > 0) {
		lines.push({ text: "", style: palette.style("dim") });
		lines.push(
			sectionHeader(
				pickLang(lang, bi(`Top tools (${byTool.length})`, `高频工具消耗 (${byTool.length})`)),
				palette,
			),
		);
		const toolW = Math.min(20, Math.max(12, ...byTool.slice(0, 20).map((t) => visibleWidth(t.tool))));
		for (let i = 0; i < Math.min(20, byTool.length); i++) {
			const t = byTool[i]!;
			const line = pickLang(
				lang,
				bi(
					`  ${padCols(clipByWidth(t.tool, toolW, palette.ascii), toolW)}  ${String(t.calls).padStart(4)} calls  avg out ${fmtTok(t.avgOutputTokens).padStart(6)}  avg args ${fmtTok(t.avgArgsChars).padStart(6)}ch  ${fmtUsd(t.cost)}`,
					`  ${padCols(clipByWidth(t.tool, toolW, palette.ascii), toolW)}  ${String(t.calls).padStart(4)}次  均输出 ${fmtTok(t.avgOutputTokens).padStart(6)}  均参数 ${fmtTok(t.avgArgsChars).padStart(6)}字  ${fmtUsd(t.cost)}`,
				),
			);
			lines.push({ text: line, style: i === 0 ? palette.style("warning") : palette.style("text") });
		}
	}

	// Section 4: Collaboration edges (From -> To)
	if (byEdge.length > 0) {
		lines.push({ text: "", style: palette.style("dim") });
		lines.push(
			sectionHeader(
				pickLang(lang, bi(`Collaboration edges (${byEdge.length})`, `成员协作边 (${byEdge.length})`)),
				palette,
			),
		);
		const arrow = palette.ascii ? "->" : "→";
		for (const e of byEdge.slice(0, 20)) {
			const from = clipByWidth(e.fromLabel, 14, palette.ascii);
			const to = clipByWidth(displayMemberRef(e.to, lookup), 14, palette.ascii);
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  ${from} ${arrow} ${to} [${e.kind}]  ${e.count}x  avg ${Math.round(e.avgChars)}ch  ${fmtUsd(e.cost)}`,
						`  ${from} ${arrow} ${to} [${e.kind}]  ${e.count}次  均 ${Math.round(e.avgChars)}字  ${fmtUsd(e.cost)}`,
					),
				),
				style: palette.style("text"),
			});
		}
	}

	// Section 5: Wake triggers (human-readable labels)
	if (byTrigger.length > 0) {
		lines.push({ text: "", style: palette.style("dim") });
		lines.push(
			sectionHeader(
				pickLang(lang, bi(`Wake sources (${byTrigger.length})`, `唤醒来源归因 (${byTrigger.length})`)),
				palette,
			),
		);
		const topTrigs = byTrigger.slice(0, 15);
		const trigW = Math.min(26, Math.max(16, ...topTrigs.map((g) => visibleWidth(formatTriggerKey(g.triggerKey, lookup, lang)))));
		for (const g of topTrigs) {
			const label = padCols(clipByWidth(formatTriggerKey(g.triggerKey, lookup, lang), trigW, palette.ascii), trigW);
			const err = g.errors > 0 ? pickLang(lang, bi(` err ${g.errors}`, ` 错${g.errors}`)) : "";
			lines.push({
				text: pickLang(
					lang,
					bi(
						`  ${label}  ${String(g.turns).padStart(4)} turns${err}  in ${fmtTok(g.usage.input).padStart(6)}  out ${fmtTok(g.usage.output).padStart(6)}  ${fmtUsd(g.cost)}`,
						`  ${label}  ${String(g.turns).padStart(4)}轮${err}  新输入 ${fmtTok(g.usage.input).padStart(6)}  输出 ${fmtTok(g.usage.output).padStart(6)}  ${fmtUsd(g.cost)}`,
					),
				),
				style: g.errors > 0 ? palette.style("warning") : palette.style("text"),
			});
		}
	}
	}

	const totalLines = lines.length;
	const inner = drawBoxSection(
		canvas,
		0,
		top,
		w,
		bodyH,
		pickLang(lang, bi("Diagnostics (scheduling, cache, tools & comms)", "诊断（调度成本、缓存、工具与沟通）")),
		palette,
		totalLines > 0
			? pickLang(
					lang,
					bi(
						`${Math.min(state.scroll + 1, totalLines)}/${totalLines} · ↑↓ scroll`,
						`${Math.min(state.scroll + 1, totalLines)}/${totalLines} · ↑↓ 滚动`,
					),
				)
			: undefined,
	);
	const maxScroll = Math.max(0, totalLines - inner.ih);
	const start = Math.max(0, Math.min(state.scroll, maxScroll));
	state.scroll = start;
	state.scrollLimit = maxScroll;
	for (let i = 0; i < inner.ih && start + i < totalLines; i++) {
		const item = lines[start + i]!;
		canvas.drawText(inner.ix, inner.iy + i, item.text, item.style, inner.iw, true, palette.ascii);
	}
}
