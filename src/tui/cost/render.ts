import { visibleWidth } from "@earendil-works/pi-tui";
import { type BilingualText, pickLang, type StewardLanguage } from "../../i18n/index.js";
import { roleLabel } from "../../rack/rack-protocol.js";
import { cacheHitRate, formatDuration } from "../../workflow/metrics.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import type { TokenTraceRecord } from "../../workflow/token-trace.js";
import { Canvas, type CellStyle } from "../view/canvas.js";
import { formatClock } from "../view/messages.js";
import type { ViewPalette } from "../view/palette.js";
import { wrapLogLineDetailed } from "../view/render.js";
import type { TaskDeliverableView } from "../view/types.js";
import { COST_TABS, sortKeyLabel, turnRecordKey } from "./model.js";
import { renderDiagTab } from "./render-diag.js";
import {
	bi,
	borderKind,
	buildNameLookup,
	clipByWidth,
	compressionBadge,
	displayMemberRef,
	drawBoxSection,
	drawRightText,
	fitAgentLabel,
	fitAgentWho,
	fmtParallel,
	fmtPct,
	fmtRate,
	fmtTok,
	fmtUsd,
	formatAgentLabel,
	formatAgentWho,
	padCols,
	shortModelName,
	triggerLabel,
} from "./render-format.js";
import { renderOverviewTab } from "./render-overview.js";
import { renderTeamTab } from "./render-team.js";
import type { CostAgentRow, CostGoalRow, CostSnapshot, CostTab, CostViewState } from "./types.js";

export { bi, fitAgentLabel, fitAgentWho, formatAgentLabel, formatAgentWho };

function renderChrome(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	palette: ViewPalette,
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const h = canvas.height;
	const hLine = palette.ascii ? "-" : "─";
	const act = snapshot.activity;

	// Row 0: title bar plus live global metrics
	const title =
		w >= 54
			? pickLang(lang, bi(" Steward Cost & Efficiency ", " Steward 成本与效能 "))
			: " Steward Cost ";
	const thirdMetric = act.hasTimeline
		? pickLang(
				lang,
				bi(
					`par ${fmtParallel(act.avgParallelism, palette.ascii)}`,
					`并行 ${fmtParallel(act.avgParallelism, palette.ascii)}`,
				),
			)
		: pickLang(lang, bi(`cache ${fmtRate(snapshot.overallCacheHitRate)}`, `缓存 ${fmtRate(snapshot.overallCacheHitRate)}`));
	const badge = `${fmtTok(snapshot.totalTokens)} tok · ${fmtUsd(snapshot.totalCost)} · ${thirdMetric}`;
	const titleStyle = palette.style("accent", { bold: true });
	const badgeStyle = snapshot.totalTokens > 0 || snapshot.totalCost > 0 ? palette.style("warning", { bold: true }) : palette.style("muted");
	const titleW = canvas.drawText(0, 0, title, titleStyle, w, true, palette.ascii);
	const badgeW = visibleWidth(badge);
	if (w - titleW >= 12) {
		const bx = Math.max(titleW + 1, w - badgeW - 1);
		canvas.drawText(bx, 0, badge, badgeStyle, Math.max(0, w - bx - 1), true, palette.ascii);
	}

	// Row 1: tab switch bar — one entry per COST_TABS, and the `1-N` hint range below is derived from its length.
	// Choose the widest label tier that fits every tab (full → short → digit-only) instead of a fixed width cut,
	// and when even digit-only overflows, window the bar so the active tab stays visible.
	const tabFormats: Array<(tab: (typeof COST_TABS)[number]) => string> = [
		(tab) => ` ${tab.num} ${pickLang(lang, tab.label)} `,
		(tab) => ` ${tab.num}${pickLang(lang, tab.shortLabel)} `,
		(tab) => ` ${tab.num} `,
	];
	const textsFor = (format: (tab: (typeof COST_TABS)[number]) => string): string[] =>
		COST_TABS.map((tab) => format(tab));
	const rowWidthFor = (texts: readonly string[]): number =>
		1 + texts.reduce((sum, text) => sum + visibleWidth(text), 0) + texts.length;
	let tabTexts = textsFor(tabFormats[tabFormats.length - 1]!);
	for (const format of tabFormats) {
		const candidate = textsFor(format);
		if (rowWidthFor(candidate) <= w) {
			tabTexts = candidate;
			break;
		}
	}
	const tabsFit = rowWidthFor(tabTexts) <= w;
	const activeIdx = Math.max(0, COST_TABS.findIndex((tab) => tab.key === state.tab));
	let startIdx = 0;
	if (!tabsFit) {
		startIdx = activeIdx;
		let used = 1 + visibleWidth(tabTexts[activeIdx]!) + 1;
		while (startIdx > 0 && used + visibleWidth(tabTexts[startIdx - 1]!) + 1 <= w) {
			startIdx -= 1;
			used += visibleWidth(tabTexts[startIdx]!) + 1;
		}
	}
	let tx = 1;
	for (let i = startIdx; i < COST_TABS.length; i++) {
		const tab = COST_TABS[i]!;
		const text = tabTexts[i]!;
		const active = tab.key === state.tab;
		const style = active ? palette.style("accent", { bold: true, inverse: true }) : palette.style("muted");
		const written = canvas.drawText(tx, 1, text, style, Math.max(0, w - tx - 1), true, palette.ascii);
		tx += written + 1;
		if (tx >= w - 2) break;
	}
	if (tabsFit && w - tx >= 16) {
		const dash = palette.ascii ? "-" : "–";
		const rightMark = act.hasTimeline
			? `${formatClock(act.windowStart, false)}${dash}${formatClock(act.windowEnd, false)}`
			: snapshot.hasTraces
				? pickLang(lang, bi(`${snapshot.traceSummary.totals.records} trace records`, `流水 ${snapshot.traceSummary.totals.records} 条`))
				: pickLang(lang, bi("no trace records", "无 trace 流水"));
		const markW = visibleWidth(rightMark);
		// Only draw the mark when it truly fits after the tabs: right-aligning a wider mark would start left of `tx`
		// and overwrite the last tab label. `avail` leaves one blank gap column between the tabs and the mark.
		const avail = w - tx - 1;
		if (markW > 0 && markW <= avail) {
			canvas.drawText(w - markW - 1, 1, rightMark, palette.style("dim"), avail, true, palette.ascii);
		}
	}

	// Row 2: separator
	canvas.drawHLine(0, 2, w, hLine, palette.style("borderMuted"));

	// Row h - 1: bottom shortcut hint bar
	const tabRange = `1-${COST_TABS.length}`;
	const fy = h - 1;
	let footerText: string;
	if (state.detailKind) {
		footerText = pickLang(
			lang,
			bi(
				" [↑↓/PgUp/PgDn] scroll detail   [Esc/Enter] back to list   [q] close window",
				" [↑↓/PgUp/PgDn] 滚动详情   [Esc/Enter] 返回列表   [q] 关闭窗口",
			),
		);
	} else if (state.tab === "agents") {
		footerText = pickLang(
			lang,
			bi(
				` [↑↓] select   [Enter] member detail   [s] sort(${sortKeyLabel(state.sortKey, lang)})   [${tabRange}/Tab] tabs   [?] help   [q/Esc] close`,
				` [↑↓] 选择   [Enter] 成员详情   [s] 排序(${sortKeyLabel(state.sortKey, lang)})   [${tabRange}/Tab] 切页   [?] 帮助   [q/Esc] 关闭`,
			),
		);
	} else if (state.tab === "turns") {
		footerText = pickLang(
			lang,
			bi(
				` [↑↓/PgUp/PgDn] select turn   [Enter] turn detail   [r] refresh   [${tabRange}/Tab] tabs   [?] help   [q/Esc] close`,
				` [↑↓/PgUp/PgDn] 选流水   [Enter] 回合详情   [r] 刷新   [${tabRange}/Tab] 切页   [?] 帮助   [q/Esc] 关闭`,
			),
		);
	} else if (state.tab === "goals") {
		footerText = pickLang(
			lang,
			bi(
				` [↑↓/PgUp/PgDn] select task   [Enter] goal detail   [r] refresh   [${tabRange}/Tab] tabs   [?] help   [q/Esc] close`,
				` [↑↓/PgUp/PgDn] 选任务   [Enter] 目标详情   [r] 刷新   [${tabRange}/Tab] 切页   [?] 帮助   [q/Esc] 关闭`,
			),
		);
	} else if (state.tab === "team" || state.tab === "diag") {
		footerText = pickLang(
			lang,
			bi(
				` [↑↓/PgUp/PgDn] scroll   [r] refresh   [${tabRange}/Tab] tabs   [?] help   [q/Esc] close`,
				` [↑↓/PgUp/PgDn] 滚动   [r] 刷新   [${tabRange}/Tab] 切页   [?] 帮助   [q/Esc] 关闭`,
			),
		);
	} else {
		footerText = pickLang(
			lang,
			bi(
				` [${tabRange}/Tab] tabs   [r] refresh   [?] help   [--plain] text report   [q/Esc] close`,
				` [${tabRange}/Tab] 切页   [r] 刷新   [?] 帮助   [--plain] 文本版   [q/Esc] 关闭`,
			),
		);
	}
	canvas.drawText(0, fy, footerText, palette.style("dim"), w, true, palette.ascii);
}

interface ColSpec {
	key: string;
	w: number;
	label: BilingualText;
	right?: boolean;
}

function renderAgentsTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	sortedAgents: readonly CostAgentRow[],
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const bottomRoleH =
		bodyH >= 16 && (snapshot.traceSummary.byRole.length > 0 || snapshot.traceSummary.byModel.length > 0) ? 6 : 0;
	const tableH = Math.max(4, bodyH - bottomRoleH);
	const inner = drawBoxSection(
		canvas,
		0,
		top,
		w,
		tableH,
		pickLang(
			lang,
			bi(
				`Members & activity (sort: ${sortKeyLabel(state.sortKey, lang)})`,
				`成员明细与效能 (排序: ${sortKeyLabel(state.sortKey, lang)})`,
			),
		),
		palette,
		sortedAgents.length > 0
			? `[${Math.min(state.cursor + 1, sortedAgents.length)}/${sortedAgents.length}] ${pickLang(lang, bi("Enter for detail", "Enter 看详情"))}`
			: undefined,
	);

	if (sortedAgents.length === 0) {
		canvas.drawText(
			inner.ix,
			inner.iy,
			pickLang(lang, bi("No one has worked yet: empty team or no token records", "还没有人干过活：团队为空或尚未产生 Token 记录")),
			palette.style("dim"),
			inner.iw,
			true,
			palette.ascii,
		);
	} else if (inner.ih >= 2) {
		const hdrY = inner.iy;
		const header = {
			member: bi("Member", "成员"),
			role: bi("Role", "角色"),
			model: bi("Model", "模型"),
			turns: bi("Turns", "回合"),
			run: bi("Run%", "运行"),
			inputMiss: bi("NewIn", "新输入"),
			output: bi("Out", "输出"),
			cacheRead: bi("CacheR", "缓存读"),
			cacheWrite: bi("CacheW", "缓存写"),
			hit: bi("Hit", "命中"),
			totalTok: bi("Total", "总Token"),
			cost: bi("Cost", "费用"),
		};

		const hasCacheWrite = sortedAgents.some((a) => a.usage.cacheWrite > 0);
		const hasRunRate = sortedAgents.some((a) => a.runningRate !== undefined);
		const hasModels = sortedAgents.some((a) => Boolean(a.topModel));
		const maxShortModel = hasModels
			? Math.min(24, Math.max(10, ...sortedAgents.map((a) => (a.topModel ? visibleWidth(shortModelName(a.topModel, 24, palette.ascii)) : 0))))
			: 0;
		const naturalNameW = Math.min(
			18,
			Math.max(10, ...sortedAgents.map((a) => visibleWidth(formatAgentLabel(a, lang)))),
		);

		const layoutCols = (
			specs: readonly ColSpec[],
			costMin: number,
		): Array<{ key: string; x: number; w: number; label: string; right: boolean }> => {
			const costLabel = pickLang(lang, header.cost);
			const costBaseW = Math.max(costMin, visibleWidth(costLabel));
			const resolved = specs.map((spec) => {
				const label = pickLang(lang, spec.label);
				return { key: spec.key, w: Math.max(spec.w, visibleWidth(label)), label, right: Boolean(spec.right) };
			});
			const baseUsed = 2 + resolved.reduce((sum, c) => sum + c.w + 1, 0) + costBaseW;
			const spare = Math.max(0, inner.iw - baseUsed);
			// Use spare width for comfortable 2-space column gutters first, then give remaining slack to Cost (capped) or Member/Model.
			const colCount = resolved.length + 1;
			const extraGap = spare >= colCount ? 2 : 1;
			const afterGapSpare = Math.max(0, spare - (extraGap - 1) * resolved.length);
			const cols: Array<{ key: string; x: number; w: number; label: string; right: boolean }> = [];
			let x = inner.ix + 2;
			for (const c of resolved) {
				let wCol = c.w;
				if (c.key === "member" && afterGapSpare > 4) {
					wCol += Math.min(6, Math.floor(afterGapSpare / 3));
				} else if (c.key === "model" && afterGapSpare > 4) {
					wCol += Math.min(12, Math.floor(afterGapSpare / 2));
				}
				cols.push({ key: c.key, x, w: wCol, label: c.label, right: c.right });
				x += wCol + extraGap;
			}
			const remaining = Math.max(costBaseW, inner.iw - (x - inner.ix));
			cols.push({
				key: "cost",
				x,
				w: Math.min(remaining, Math.max(costBaseW, 10)),
				label: costLabel,
				right: true,
			});
			return cols;
		};

		const minWidthFor = (specs: readonly ColSpec[], costMin: number): number => {
			let used = 2;
			for (const spec of specs) {
				used += Math.max(spec.w, visibleWidth(pickLang(lang, spec.label))) + 1;
			}
			return used + Math.max(costMin, visibleWidth(pickLang(lang, header.cost)));
		};

		const roleW = lang === "en" ? 8 : 6;
		const buildWideSpecs = (modelW: number): ColSpec[] => {
			const list: ColSpec[] = [
				{ key: "member", w: naturalNameW, label: header.member },
				{ key: "role", w: roleW, label: header.role },
			];
			if (modelW > 0) list.push({ key: "model", w: modelW, label: header.model });
			list.push({ key: "turns", w: 5, label: header.turns, right: true });
			if (hasRunRate) list.push({ key: "run", w: 5, label: header.run, right: true });
			list.push(
				{ key: "input", w: 7, label: header.inputMiss, right: true },
				{ key: "output", w: 7, label: header.output, right: true },
				{ key: "cacheRead", w: 7, label: header.cacheRead, right: true },
			);
			if (hasCacheWrite) list.push({ key: "cacheWrite", w: 7, label: header.cacheWrite, right: true });
			list.push(
				{ key: "hit", w: 5, label: header.hit, right: true },
				{ key: "total", w: 7, label: header.totalTok, right: true },
			);
			return list;
		};

		const midSpecs: ColSpec[] = [
			{ key: "member", w: Math.min(16, naturalNameW), label: header.member },
			{ key: "role", w: roleW, label: header.role },
			{ key: "turns", w: 5, label: header.turns, right: true },
			...(hasRunRate ? [{ key: "run", w: 5, label: header.run, right: true }] : []),
			{ key: "output", w: 7, label: header.output, right: true },
			{ key: "total", w: 8, label: header.totalTok, right: true },
			{ key: "hit", w: 5, label: header.hit, right: true },
		];

		const narrowSpecs: ColSpec[] = [
			{ key: "member", w: Math.min(14, naturalNameW), label: header.member },
			{ key: "total", w: 8, label: header.totalTok, right: true },
			{ key: "hit", w: 5, label: header.hit, right: true },
		];

		const baseWideNoModel = buildWideSpecs(0);
		const wideWithModelMin = hasModels ? minWidthFor(buildWideSpecs(Math.min(14, maxShortModel)), 8) : Number.POSITIVE_INFINITY;
		const wideNoModelMin = minWidthFor(baseWideNoModel, 8);
		const midMin = minWidthFor(midSpecs, 8);

		let cols: Array<{ key: string; x: number; w: number; label: string; right: boolean }>;
		let activeModelW = 0;
		if (inner.iw >= wideWithModelMin && hasModels) {
			const spare = inner.iw - wideWithModelMin;
			activeModelW = Math.min(maxShortModel, Math.min(14, maxShortModel) + spare);
			cols = layoutCols(buildWideSpecs(activeModelW), 8);
		} else if (inner.iw >= wideNoModelMin) {
			cols = layoutCols(baseWideNoModel, 8);
		} else if (inner.iw >= midMin) {
			cols = layoutCols(midSpecs, 8);
		} else {
			cols = layoutCols(narrowSpecs, 7);
		}

		for (const col of cols) {
			const maxColW = Math.max(0, inner.ix + inner.iw - col.x);
			if (maxColW <= 0) continue;
			const drawW = Math.min(col.w, maxColW);
			if (col.right) {
				drawRightText(canvas, col.x, hdrY, drawW, col.label, palette.style("muted", { bold: true }), palette.ascii);
			} else {
				canvas.drawText(col.x, hdrY, col.label, palette.style("muted", { bold: true }), drawW, false, palette.ascii);
			}
		}

		const listRows = Math.max(1, inner.ih - 1);
		const cursor = Math.max(0, Math.min(state.cursor, sortedAgents.length - 1));
		const start = Math.max(0, Math.min(state.scroll, Math.max(0, sortedAgents.length - listRows)));
		const adjStart = cursor < start ? cursor : cursor >= start + listRows ? cursor - listRows + 1 : start;

		for (let i = 0; i < listRows && adjStart + i < sortedAgents.length; i++) {
			const idx = adjStart + i;
			const row = sortedAgents[idx]!;
			const ry = hdrY + 1 + i;
			const selected = idx === cursor;
			if (selected) {
				canvas.fillRect(inner.ix, ry, inner.iw, 1, " ", palette.style("accent", { inverse: true }));
				canvas.setCell(inner.ix, ry, palette.ascii ? ">" : "▸", palette.style("accent", { bold: true, inverse: true }));
			}
			const st = selected
				? palette.style("accent", { bold: true, inverse: true })
				: row.isBoss
					? palette.style("warning")
					: palette.style("text");

			for (const col of cols) {
				const maxColW = Math.max(0, inner.ix + inner.iw - col.x);
				if (maxColW <= 0) continue;
				const drawW = Math.min(col.w, maxColW);
				let val = "";
				switch (col.key) {
					case "member":
						val = fitAgentLabel(row, drawW, palette.ascii, lang);
						break;
					case "role":
						val = roleLabel(row.role, lang);
						break;
					case "model":
						val = row.topModel ? shortModelName(row.topModel, drawW, palette.ascii) : "-";
						break;
					case "turns":
						val = String(row.turns);
						break;
					case "run":
						val = fmtRate(row.runningRate);
						break;
					case "input":
						val = fmtTok(row.usage.input);
						break;
					case "output":
						val = fmtTok(row.usage.output);
						break;
					case "cacheRead":
						val = fmtTok(row.usage.cacheRead);
						break;
					case "cacheWrite":
						val = fmtTok(row.usage.cacheWrite);
						break;
					case "hit":
						val = fmtRate(row.cacheHitRate);
						break;
					case "total":
						val = fmtTok(row.usage.total);
						break;
					case "cost":
						val = fmtUsd(row.cost);
						break;
				}
				if (col.right) {
					drawRightText(canvas, col.x, ry, drawW, val, st, palette.ascii);
				} else {
					canvas.drawText(col.x, ry, val, st, drawW, true, palette.ascii);
				}
			}
		}
	}

	if (bottomRoleH > 0) {
		const y = top + tableH;
		const halfW = w >= 88 ? Math.floor(w / 2) : w;
		const roleInner = drawBoxSection(canvas, 0, y, halfW, bottomRoleH, pickLang(lang, bi("By role", "按角色汇总")), palette);
		const roles = [...snapshot.traceSummary.byRole].sort((a, b) => b.usage.total - a.usage.total || b.cost - a.cost);
		const totalTok = Math.max(1, snapshot.totalTokens);
		for (let i = 0; i < roleInner.ih && i < roles.length; i++) {
			const r = roles[i]!;
			const line = pickLang(
				lang,
				bi(
					`${padCols(roleLabel(r.role, lang), 6)} ${r.agents} · ${fmtTok(r.usage.total)} (${fmtPct(r.usage.total, totalTok)}) · out ${fmtTok(r.usage.output)} · ${fmtUsd(r.cost)}`,
					`${padCols(roleLabel(r.role, lang), 6)} ${r.agents}人 · ${fmtTok(r.usage.total)} (${fmtPct(r.usage.total, totalTok)}) · 输出 ${fmtTok(r.usage.output)} · ${fmtUsd(r.cost)}`,
				),
			);
			canvas.drawText(roleInner.ix, roleInner.iy + i, line, palette.style("text"), roleInner.iw, true, palette.ascii);
		}
		if (w >= 88) {
			const modelInner = drawBoxSection(canvas, halfW, y, w - halfW, bottomRoleH, pickLang(lang, bi("By model", "按模型汇总")), palette);
			const models = snapshot.traceSummary.byModel.filter((m) => m.turns > 0 || m.cost > 0);
			const modelNameCap = Math.max(14, modelInner.iw - 30);
			for (let i = 0; i < modelInner.ih && i < models.length; i++) {
				const m = models[i]!;
				const shortM = shortModelName(m.model, modelNameCap, palette.ascii);
				const avgStr = m.avgDurationMs !== undefined ? formatDuration(m.avgDurationMs) : "-";
				const line = pickLang(
					lang,
					bi(
						`${padCols(shortM, Math.min(modelNameCap, 24))}  ${m.turns}t  avg ${avgStr}  ${fmtUsd(m.cost)}  ${fmtRate(m.cacheHitRate)}`,
						`${padCols(shortM, Math.min(modelNameCap, 24))}  ${m.turns}轮  均${avgStr}  ${fmtUsd(m.cost)}  ${fmtRate(m.cacheHitRate)}`,
					),
				);
				canvas.drawText(modelInner.ix, modelInner.iy + i, line, palette.style("text"), modelInner.iw, true, palette.ascii);
			}
		}
	}
}

function renderTurnsTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	lookup: ReadonlyMap<string, string>,
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const turns = snapshot.recentTurns;
	const inner = drawBoxSection(
		canvas,
		0,
		top,
		w,
		bodyH,
		pickLang(lang, bi(`Recent turns (${turns.length})`, `最近回合流水 (${turns.length})`)),
		palette,
		turns.length > 0
			? pickLang(
					lang,
					bi(
						`[${Math.min(state.cursor + 1, turns.length)}/${turns.length}] Enter for full attribution`,
						`[${Math.min(state.cursor + 1, turns.length)}/${turns.length}] Enter 看完整归因`,
					),
				)
			: undefined,
	);
	if (turns.length === 0) {
		canvas.drawText(
			inner.ix,
			inner.iy,
			pickLang(
				lang,
				bi(
					"No turn-level traces yet (run a task first; traces default to .pi/steward/logs/token-trace.jsonl)",
					"尚无回合级追踪流水（请先运行一次任务，默认落盘到 .pi/steward/logs/token-trace.jsonl）",
				),
			),
			palette.style("dim"),
			inner.iw,
			true,
			palette.ascii,
		);
		return;
	}

	const showHeader = inner.ih >= 3 && inner.iw >= 90;
	const rowX = inner.ix + 2;
	const rowW = Math.max(0, inner.iw - 2);
	const whoW = inner.iw >= 116 ? 12 : 10;
	const kindW = inner.iw >= 116 ? 18 : 14;
	const midX = rowX + 14 + whoW + kindW;

	if (showHeader) {
		const hdrStyle = palette.style("muted", { bold: true });
		canvas.drawText(rowX, inner.iy, pickLang(lang, bi("Time", "时间")), hdrStyle, 8, false, palette.ascii);
		canvas.drawText(rowX + 10, inner.iy, pickLang(lang, bi("Member", "成员")), hdrStyle, whoW, false, palette.ascii);
		canvas.drawText(rowX + 12 + whoW, inner.iy, pickLang(lang, bi("Trigger", "触发来源")), hdrStyle, kindW, false, palette.ascii);
		const actionW = Math.max(0, rowX + rowW - 36 - midX);
		if (actionW > 4) {
			canvas.drawText(midX, inner.iy, pickLang(lang, bi("Action", "动作")), hdrStyle, actionW, false, palette.ascii);
		}
		drawRightText(
			canvas,
			rowX + rowW - 34,
			inner.iy,
			34,
			pickLang(lang, bi("Out · Hit · Dur · Cost", "输出 · 命中 · 耗时 · 费用")),
			hdrStyle,
			palette.ascii,
		);
	}

	const listTop = inner.iy + (showHeader ? 1 : 0);
	const listRows = Math.max(1, inner.ih - (showHeader ? 1 : 0));
	const cursor = Math.max(0, Math.min(state.cursor, turns.length - 1));
	const start = Math.max(0, Math.min(state.scroll, Math.max(0, turns.length - listRows)));
	const adjStart = cursor < start ? cursor : cursor >= start + listRows ? cursor - listRows + 1 : start;

	for (let i = 0; i < listRows && adjStart + i < turns.length; i++) {
		const idx = adjStart + i;
		const r = turns[idx]!;
		const ry = listTop + i;
		const selected = idx === cursor;
		if (selected) {
			canvas.fillRect(inner.ix, ry, inner.iw, 1, " ", palette.style("accent", { inverse: true }));
			canvas.setCell(inner.ix, ry, palette.ascii ? ">" : "▸", palette.style("accent", { bold: true, inverse: true }));
		}
		const time = formatClock(r.ts, true);
		const whoRaw = r.agent.name === "boss" ? "boss" : r.agent.codename;
		const who = clipByWidth(whoRaw, 10, palette.ascii);
		const kindTag = r.kind === "turn" ? triggerLabel(r.trigger, lookup, lang) : `[${r.kind}]`;
		const arrow = palette.ascii ? "->" : "→";
		const tools =
			r.action.toolCalls.length > 0
				? r.action.toolCalls
						.map((tc) => (tc.target ? `${tc.name}${arrow}${clipByWidth(displayMemberRef(tc.target, lookup), 10, palette.ascii)}` : tc.name))
						.join(",")
				: pickLang(lang, bi(`text ${r.action.textChars} chars`, `文本${r.action.textChars}字`));
		const comp = compressionBadge(r.compression, lang);
		const st = selected
			? palette.style("accent", { bold: true, inverse: true })
			: r.compression.kind !== "none" || r.compression.postFoldTurn
				? palette.style("warning")
				: r.trigger.isError || r.isRetry
					? palette.style("error")
					: palette.style("text");

		if (inner.iw >= 90) {
			const metricsStr = pickLang(
				lang,
				bi(
					`out ${fmtTok(r.usage.output)}  hit ${fmtRate(cacheHitRate(r.usage))}  ${formatDuration(r.durationMs)}  ${fmtUsd(r.usage.cost)}${comp ? ` ${comp}` : ""}`,
					`输出 ${fmtTok(r.usage.output)}  命中 ${fmtRate(cacheHitRate(r.usage))}  ${formatDuration(r.durationMs)}  ${fmtUsd(r.usage.cost)}${comp ? ` ${comp}` : ""}`,
				),
			);
			const metricsW = Math.min(Math.max(40, Math.floor(rowW * 0.44)), visibleWidth(metricsStr));
			canvas.drawText(rowX, ry, time, st, 8, false, palette.ascii);
			canvas.drawText(rowX + 10, ry, clipByWidth(whoRaw, whoW, palette.ascii), st, whoW, false, palette.ascii);
			canvas.drawText(rowX + 12 + whoW, ry, kindTag, st, kindW, true, palette.ascii);
			const midW = Math.max(0, rowX + rowW - metricsW - 2 - midX);
			if (midW > 4) {
				canvas.drawText(midX, ry, tools, st, midW, true, palette.ascii);
			}
			drawRightText(canvas, rowX + rowW - metricsW, ry, metricsW, metricsStr, st, palette.ascii);
		} else {
			const line = pickLang(
				lang,
				bi(
					`${time} ${who} ${kindTag} · ${tools} · out ${fmtTok(r.usage.output)} · ${fmtUsd(r.usage.cost)} ${comp}`,
					`${time} ${who} ${kindTag} · ${tools} · 输出 ${fmtTok(r.usage.output)} · ${fmtUsd(r.usage.cost)} ${comp}`,
				),
			);
			canvas.drawText(inner.ix + 2, ry, line, st, Math.max(0, inner.iw - 2), true, palette.ascii);
		}
	}
}

function buildAgentDetailLines(snapshot: CostSnapshot, agent: CostAgentRow, lang: StewardLanguage): string[] {
	const lines: string[] = [
		pickLang(
			lang,
			bi(
				`Member: ${formatAgentWho(agent, lang)}    Role: ${roleLabel(agent.role, lang)}    Department: ${agent.department || "boss direct"}`,
				`成员: ${formatAgentWho(agent, lang)}    角色: ${roleLabel(agent.role, lang)}    部门: ${agent.department || "boss 直属"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Top model: ${agent.topModel ?? "-"}    Turns: ${agent.turns}    Side/compaction records: ${agent.otherRecords}`,
				`常用模型: ${agent.topModel ?? "-"}    回合数: ${agent.turns}    旁路/压缩记录: ${agent.otherRecords}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Total cost: ${fmtUsd(agent.cost)}    Total LLM time: ${formatDuration(agent.durationMs)}    Avg: ${agent.avgDurationMs !== undefined ? formatDuration(agent.avgDurationMs) : "-"}`,
				`总费用: ${fmtUsd(agent.cost)}    模型总耗时: ${formatDuration(agent.durationMs)}    均耗: ${agent.avgDurationMs !== undefined ? formatDuration(agent.avgDurationMs) : "-"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Cache hit rate: ${fmtRate(agent.cacheHitRate)}    Retries: ${agent.retries}    Error triggers: ${agent.errors}    Fold turns: ${agent.biliTurns}`,
				`缓存命中率: ${fmtRate(agent.cacheHitRate)}    重试: ${agent.retries}    错误触发: ${agent.errors}    折叠回合: ${agent.biliTurns}`,
			),
		),
	];
	if (agent.presentMs !== undefined && agent.presentMs > 0) {
		lines.push(
			pickLang(
				lang,
				bi(
					`Activity: running ${fmtRate(agent.runningRate)} (llm ${formatDuration(agent.llmMs ?? 0)} + tool ${formatDuration(agent.toolMs ?? 0)}) · waiting ${fmtRate(agent.waitingRate)} (${formatDuration(agent.waitMs ?? 0)}) · idle ${fmtRate(agent.idleRate)} (${formatDuration(agent.idleMs ?? 0)})`,
					`效能分布: 运行 ${fmtRate(agent.runningRate)} (推理 ${formatDuration(agent.llmMs ?? 0)} + 工具 ${formatDuration(agent.toolMs ?? 0)}) · 等待 ${fmtRate(agent.waitingRate)} (${formatDuration(agent.waitMs ?? 0)}) · 空闲 ${fmtRate(agent.idleRate)} (${formatDuration(agent.idleMs ?? 0)})`,
				),
			),
		);
	}
	lines.push(
		"",
		pickLang(lang, bi("Token detail (numeric summary only):", "Token 明细（仅数值摘要）:")),
		pickLang(lang, bi(
			`  Input (CacheMiss): ${agent.usage.input}`,
			`  新输入 (CacheMiss): ${agent.usage.input}`,
		)),
		pickLang(lang, bi(
			`  Cache Read:        ${agent.usage.cacheRead}`,
			`  缓存读:            ${agent.usage.cacheRead}`,
		)),
		pickLang(lang, bi(
			`  Cache Write:       ${agent.usage.cacheWrite}${agent.usage.cacheWrite1h > 0 ? ` (1h: ${agent.usage.cacheWrite1h})` : ""}`,
			`  缓存写:            ${agent.usage.cacheWrite}${agent.usage.cacheWrite1h > 0 ? `（1h: ${agent.usage.cacheWrite1h}）` : ""}`,
		)),
		pickLang(lang, bi(
			`  Output:            ${agent.usage.output}${agent.usage.reasoning > 0 ? ` (reasoning: ${agent.usage.reasoning})` : ""}`,
			`  输出:              ${agent.usage.output}${agent.usage.reasoning > 0 ? `（推理: ${agent.usage.reasoning}）` : ""}`,
		)),
		pickLang(lang, bi(
			`  Total:             ${agent.usage.total}`,
			`  总计:              ${agent.usage.total}`,
		)),
	);
	if (agent.runs !== undefined) {
		const cancelEn = agent.cancelled ? `, ${agent.cancelled} cancelled` : "";
		const cancelZh = agent.cancelled ? `，取消 ${agent.cancelled} 项` : "";
		lines.push(
			pickLang(
				lang,
				bi(
					`Task stats: ${agent.runs} total (${agent.failed ?? 0} failed${cancelEn})`,
					`任务统计: 共 ${agent.runs} 项（失败 ${agent.failed ?? 0} 项${cancelZh}）`,
				),
			),
		);
	}
	if (
		(agent.tasksReceived ?? 0) > 0 ||
		(agent.tasksCompleted ?? 0) > 0 ||
		(agent.reworkRounds ?? 0) > 0 ||
		(agent.contextResets ?? 0) > 0 ||
		(agent.toolCalls ?? 0) > 0
	) {
		lines.push(
			pickLang(
				lang,
				bi(
					`Execution facts: ${agent.tasksReceived ?? 0} received · ${agent.tasksCompleted ?? 0} completed · ${agent.reworkRounds ?? 0} rework · ${agent.contextResets ?? 0} resets · ${agent.toolCalls ?? 0} tool calls`,
					`执行统计: 收到 ${agent.tasksReceived ?? 0} · 完成 ${agent.tasksCompleted ?? 0} · 返工 ${agent.reworkRounds ?? 0} 轮 · 上下文重置 ${agent.contextResets ?? 0} 次 · 工具调用 ${agent.toolCalls ?? 0} 次`,
				),
			),
		);
	}
	const agentTurns = snapshot.allTraces
		.filter((r) => r.agent.name === agent.name)
		.sort((a, b) => b.ts - a.ts)
		.slice(0, 15);
	if (agentTurns.length > 0) {
		lines.push("", pickLang(lang, bi(`Recent turns (${agentTurns.length}):`, `最近回合 (${agentTurns.length}):`)));
		for (const r of agentTurns) {
			const tools = r.action.toolCalls.map((t) => t.name).join(",") || `text:${r.action.textChars}`;
			lines.push(
				pickLang(
					lang,
					bi(
						`  ${formatClock(r.ts, true)}  ${triggerLabel(r.trigger, undefined, lang)}  [${tools}]  out ${fmtTok(r.usage.output)}  miss ${fmtTok(r.usage.input)}  ${fmtUsd(r.usage.cost)} ${compressionBadge(r.compression, lang)}`,
						`  ${formatClock(r.ts, true)}  ${triggerLabel(r.trigger, undefined, lang)}  [${tools}]  输出 ${fmtTok(r.usage.output)}  新输入 ${fmtTok(r.usage.input)}  ${fmtUsd(r.usage.cost)} ${compressionBadge(r.compression, lang)}`,
					),
				),
			);
		}
	}
	return lines;
}

function buildTurnDetailLines(r: TokenTraceRecord, lang: StewardLanguage): string[] {
	const yesNo = (v: boolean | undefined): string => pickLang(lang, bi(v ? "yes" : "no", v ? "是" : "否"));
	const lines: string[] = [
		pickLang(
			lang,
			bi(
				`Time: ${formatClock(r.ts, true)}    Kind: ${r.kind}    turnIndex: ${r.turnIndex ?? "-"}    Task: ${r.taskId ?? "-"}`,
				`时间: ${formatClock(r.ts, true)}    类型: ${r.kind}    turnIndex: ${r.turnIndex ?? "-"}    任务ID: ${r.taskId ?? "-"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Agent: ${r.agent.codename}(${r.agent.name}) · ${roleLabel(r.agent.role, lang)} · Dept: ${r.agent.department || "direct"}`,
				`Agent: ${r.agent.codename}(${r.agent.name}) · ${roleLabel(r.agent.role, lang)} · 部门: ${r.agent.department || "直属"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Model: ${r.model?.provider ? `${r.model.provider}/` : ""}${r.model?.id ?? "-"}    thinking: ${r.model?.thinkingLevel ?? "-"}    stop: ${r.action.stopReason ?? "-"}`,
				`模型: ${r.model?.provider ? `${r.model.provider}/` : ""}${r.model?.id ?? "-"}    思考强度: ${r.model?.thinkingLevel ?? "-"}    停止原因: ${r.action.stopReason ?? "-"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Duration: ${formatDuration(r.durationMs)}    TTFT: ${r.ttftMs !== undefined ? `${Math.round(r.ttftMs)}ms` : "-"}    Retry: ${yesNo(r.isRetry)}`,
				`耗时: ${formatDuration(r.durationMs)}    TTFT: ${r.ttftMs !== undefined ? `${Math.round(r.ttftMs)}ms` : "-"}    重试: ${yesNo(r.isRetry)}`,
			),
		),
		"",
		pickLang(lang, bi("Wake & input shape (M13 redacted summary):", "唤醒与输入特征（M13 脱敏摘要）:")),
		pickLang(
			lang,
			bi(
				`  trigger: ${triggerLabel(r.trigger, undefined, lang)}    error: ${yesNo(r.trigger.isError)}    prev tool result length: ${r.trigger.prevToolResultChars ?? 0} chars`,
				`  触发: ${triggerLabel(r.trigger, undefined, lang)}    报错: ${yesNo(r.trigger.isError)}    上一工具结果长度: ${r.trigger.prevToolResultChars ?? 0} 字符`,
			),
		),
		pickLang(
			lang,
			bi(
				`  output length: body ${r.action.textChars} chars / thinking ${r.action.thinkingChars} chars`,
				`  输出长度: 正文 ${r.action.textChars} 字 / 思考 ${r.action.thinkingChars} 字`,
			),
		),
	];
	if (r.action.toolCalls.length > 0) {
		lines.push(pickLang(lang, bi("  Tool calls:", "  工具调用:")));
		for (const tc of r.action.toolCalls) {
			const extra = [tc.target ? `-> ${tc.target}` : "", tc.reportKind ? `kind=${tc.reportKind}` : "", tc.taskId ? `task=${tc.taskId}` : ""]
				.filter(Boolean)
				.join(" ");
			lines.push(
				pickLang(lang, bi(`    - ${tc.name} (args ${tc.argsChars} chars) ${extra}`, `    - ${tc.name}（参数 ${tc.argsChars} 字符）${extra}`)).trimEnd(),
			);
		}
	}
	lines.push(
		"",
		pickLang(lang, bi("Token & cost breakdown:", "Token 与费用分解:")),
		pickLang(
			lang,
			bi(
				`  input=${r.usage.input}  cacheRead=${r.usage.cacheRead}  cacheWrite=${r.usage.cacheWrite}  output=${r.usage.output}  total=${r.usage.total}`,
				`  新输入=${r.usage.input}  缓存读=${r.usage.cacheRead}  缓存写=${r.usage.cacheWrite}  输出=${r.usage.output}  总计=${r.usage.total}`,
			),
		),
		`  ${pickLang(lang, bi("total cost", "总费用"))}=${fmtUsd(r.usage.cost)}${r.usage.costBreakdown ? pickLang(lang, bi(`  [in ${fmtUsd(r.usage.costBreakdown.input)} · out ${fmtUsd(r.usage.costBreakdown.output)} · cr ${fmtUsd(r.usage.costBreakdown.cacheRead)} · cw ${fmtUsd(r.usage.costBreakdown.cacheWrite)}]`, `  [新输入 ${fmtUsd(r.usage.costBreakdown.input)} · 输出 ${fmtUsd(r.usage.costBreakdown.output)} · 缓存读 ${fmtUsd(r.usage.costBreakdown.cacheRead)} · 缓存写 ${fmtUsd(r.usage.costBreakdown.cacheWrite)}]`)) : ""}`,
		"",
		pickLang(lang, bi("Cache & compaction context:", "缓存与压缩上下文:")),
		pickLang(
			lang,
			bi(
				`  prevPrompt=${r.cache?.prevPromptTokens ?? "-"}  delta=${r.cache?.promptDelta ?? "-"}  idleMs=${r.cache?.idleMs ?? "-"}  reanchored=${yesNo(Boolean(r.cache?.stewardReanchored))}`,
				`  前次提示=${r.cache?.prevPromptTokens ?? "-"}  增量=${r.cache?.promptDelta ?? "-"}  间隔ms=${r.cache?.idleMs ?? "-"}  状态块重锚=${yesNo(Boolean(r.cache?.stewardReanchored))}`,
			),
		),
		pickLang(
			lang,
			bi(
				`  compression=${r.compression.kind}  postFoldTurn=${yesNo(r.compression.postFoldTurn)}  blocksCreated=${r.compression.blocksCreated ?? "-"}  outcome=${r.compression.outcome ?? "-"}`,
				`  压缩=${r.compression.kind}  折叠后=${yesNo(r.compression.postFoldTurn)}  新建块=${r.compression.blocksCreated ?? "-"}  结果=${r.compression.outcome ?? "-"}`,
			),
		),
	);
	return lines;
}

function goalStatusVisual(row: CostGoalRow, palette: ViewPalette): { icon: string; style: CellStyle } {
	if (row.isLive) {
		if (row.status === "pending_review") {
			return { icon: palette.ascii ? "o" : "◐", style: palette.style("warning", { bold: true }) };
		}
		if (row.status === "queued") {
			return { icon: palette.ascii ? "." : "◷", style: palette.style("accent", { bold: true }) };
		}
		return { icon: palette.ascii ? "*" : "●", style: palette.style("warning", { bold: true }) };
	}
	if (row.status === "done") {
		return { icon: palette.ascii ? "+" : "✓", style: palette.style("success", { bold: true }) };
	}
	if (row.status === "failed") {
		return { icon: palette.ascii ? "!" : "✕", style: palette.style("error", { bold: true }) };
	}
	if (row.status === "stopped") {
		return { icon: palette.ascii ? "#" : "■", style: palette.style("warning") };
	}
	return { icon: palette.ascii ? "x" : "✕", style: palette.style("muted") };
}

function renderGoalsTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	height: number,
	palette: ViewPalette,
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const rows = snapshot.goalRows;
	const { ix, iy, iw, ih } = drawBoxSection(
		canvas,
		0,
		top,
		w,
		height,
		pickLang(
			lang,
			bi(
				`Goal-attributed task tree (${snapshot.goalRootCount} goals · ${rows.length} tasks)`,
				`按大目标归因任务树 (${snapshot.goalRootCount} 目标 · ${rows.length} 项)`,
			),
		),
		palette,
		rows.length > 0
			? pickLang(
					lang,
					bi(
						`[${Math.min(state.cursor + 1, rows.length)}/${rows.length}] Enter for detail`,
						`[${Math.min(state.cursor + 1, rows.length)}/${rows.length}] Enter 看详情`,
					),
				)
			: undefined,
	);
	if (rows.length === 0) {
		canvas.drawText(
			ix,
			iy,
			pickLang(
				lang,
				bi(
					"No attributable task tree yet (goals are rolled up automatically after create/assign).",
					"暂无可归因的任务树记录（立项或派活后将按根目标自动汇总）。",
				),
			),
			palette.style("muted"),
			iw,
			true,
			palette.ascii,
		);
		return;
	}
	const listRows = Math.max(1, ih);
	const cursor = Math.max(0, Math.min(state.cursor, rows.length - 1));
	const start = Math.max(0, Math.min(state.scroll, Math.max(0, rows.length - listRows)));
	const adjStart = cursor < start ? cursor : cursor >= start + listRows ? cursor - listRows + 1 : start;

	for (let i = 0; i < listRows && adjStart + i < rows.length; i += 1) {
		const idx = adjStart + i;
		const row = rows[idx]!;
		const y = iy + i;
		const selected = idx === cursor;
		let x = ix;
		const maxX = ix + iw;

		const marker = selected ? (palette.ascii ? "> " : "▸ ") : "  ";
		x += canvas.drawText(x, y, marker, selected ? palette.style("accent", { bold: true }) : palette.style("dim"), maxX - x, false, palette.ascii);

		const branch = palette.ascii ? row.branchPrefixAscii : row.branchPrefix;
		if (branch) {
			x += canvas.drawText(x, y, branch, palette.style("borderMuted"), maxX - x, false, palette.ascii);
		}

		const vis = goalStatusVisual(row, palette);
		const liveTag = row.isLive ? pickLang(lang, bi("[live] ", "[在途] ")) : "";
		x += canvas.drawText(x, y, `${liveTag}${vis.icon} `, vis.style, maxX - x, false, palette.ascii);

		const titleStyle = selected
			? palette.style("accent", { bold: true, inverse: true })
			: row.depth === 0
				? palette.style("text", { bold: true })
				: palette.style("text");
		const ownerPart = `(${row.targetLabel})`;
		let statText: string;
		if (row.depth === 0 && row.treeTasks > 1) {
			const wallMs = row.treeWallMs ?? 0;
			const workMs = (row.treeStaffWorkMs ?? 0) > 0 ? row.treeStaffWorkMs! : row.treeDurationMs;
			const timePart =
				wallMs > 0
					? pickLang(
							lang,
							bi(
								`wall ${formatDuration(wallMs)} · work ${formatDuration(workMs)}`,
								`墙钟 ${formatDuration(wallMs)} · 工时 ${formatDuration(workMs)}`,
							),
						)
					: formatDuration(row.treeDurationMs);
			statText = pickLang(
				lang,
				bi(
					`[${row.treeDone}/${row.treeTasks} done${row.treeLive > 0 ? ` · ${row.treeLive} live` : ""}] ${timePart} · ${fmtTok(row.treeTokens)} · ${fmtUsd(row.treeCost)}`,
					`[${row.treeDone}/${row.treeTasks}完工${row.treeLive > 0 ? ` · ${row.treeLive}在途` : ""}] ${timePart} · ${fmtTok(row.treeTokens)} · ${fmtUsd(row.treeCost)}`,
				),
			);
		} else {
			statText = `${formatDuration(row.ownDurationMs)} · ${fmtTok(row.ownTokens)} · ${fmtUsd(row.ownCost)}`;
		}
		const avail = Math.max(0, maxX - x);
		const ownerW = visibleWidth(ownerPart);
		const statW = visibleWidth(statText);
		const tailW = ownerW + 1 + statW;
		const titleBudget = Math.min(
			avail,
			avail > tailW + 8 ? avail - tailW - 1 : Math.max(8, Math.min(avail, Math.floor(avail * 0.5))),
		);
		const titleUsed = canvas.drawText(x, y, row.title, titleStyle, titleBudget, true, palette.ascii);
		x += titleUsed > 0 ? titleUsed + 1 : 0;

		if (x < maxX) {
			const ownerUsed = canvas.drawText(
				x,
				y,
				ownerPart,
				palette.style("muted"),
				Math.min(ownerW, Math.max(0, maxX - x)),
				true,
				palette.ascii,
			);
			x += ownerUsed > 0 ? ownerUsed + 1 : 0;
		}

		if (x < maxX) {
			canvas.drawText(x, y, statText, selected ? palette.style("text", { bold: true }) : palette.style("dim"), maxX - x, true, palette.ascii);
		}
	}
}

function buildGoalDetailLines(
	row: CostGoalRow,
	lang: StewardLanguage,
	deliverable?: TaskDeliverableView,
): string[] {
	const wallMs = row.treeWallMs ?? 0;
	const workMs = (row.treeStaffWorkMs ?? 0) > 0 ? row.treeStaffWorkMs! : row.treeDurationMs;
	const speedup = wallMs > 0 && workMs > 0 ? workMs / wallMs : undefined;
	const lines: string[] = [
		pickLang(lang, bi(`Title: ${row.title}    Task: ${row.taskId}`, `标题: ${row.title}    工单: ${row.taskId}`)),
		pickLang(
			lang,
			bi(
				`Attribution: root goal ${row.rootTaskId}${row.parentTaskId ? `    direct parent ${row.parentTaskId}` : " (this is the root goal)"}`,
				`归属: 根目标 ${row.rootTaskId}${row.parentTaskId ? `    直属上级 ${row.parentTaskId}` : "（自身为根目标）"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Owner: ${row.targetLabel}(${row.target})    Dept: ${row.department || "direct"}    Status: ${row.isLive ? `live(${row.status})` : row.status}`,
				`负责人: ${row.targetLabel}(${row.target})    部门: ${row.department || "直属"}    状态: ${row.isLive ? `在途(${row.status})` : row.status}`,
			),
		),
		"",
		pickLang(lang, bi("Own usage:", "自身消耗:")),
		pickLang(
			lang,
			bi(
				`  time=${formatDuration(row.ownDurationMs)}    Tokens=${row.ownTokens}    cost=${fmtUsd(row.ownCost)}`,
				`  耗时=${formatDuration(row.ownDurationMs)}    Token=${row.ownTokens}    费用=${fmtUsd(row.ownCost)}`,
			),
		),
		"",
		pickLang(lang, bi("Subtree rollup (this task and all descendants):", "整棵子树汇总（含自身及全部后代任务）:")),
		pickLang(
			lang,
			bi(
				`  tasks=${row.treeTasks} (done ${row.treeDone} / live ${row.treeLive})    wall=${wallMs > 0 ? formatDuration(wallMs) : "-"}    staff work=${formatDuration(workMs)}${speedup !== undefined ? ` (${fmtParallel(speedup)})` : ""}`,
				`  任务数=${row.treeTasks}（完工 ${row.treeDone} / 在途 ${row.treeLive}）    有效墙钟=${wallMs > 0 ? formatDuration(wallMs) : "-"}    成员工时=${formatDuration(workMs)}${speedup !== undefined ? ` (${fmtParallel(speedup)})` : ""}`,
			),
		),
		pickLang(
			lang,
			bi(
				`  total Tokens=${row.treeTokens}    total cost=${fmtUsd(row.treeCost)}`,
				`  总Token=${row.treeTokens}    总费用=${fmtUsd(row.treeCost)}`,
			),
		),
	];
	if (row.text?.trim()) {
		const rawBody = redactCommandSecrets(row.text.trim());
		lines.push("", pickLang(lang, bi("Task text:", "任务正文:")), ...rawBody.split(/\r?\n/).map((l) => `  ${l}`));
	}
	if (deliverable && deliverable.lines.length > 0) {
		const versionTag =
			deliverable.isDeliverable && deliverable.version !== undefined
				? deliverable.versions && deliverable.versions.length > 1
					? ` v${deliverable.version} [v${deliverable.versions.join(",v")}]`
					: ` v${deliverable.version}`
				: "";
		const sectionHead = deliverable.isDeliverable
			? pickLang(
					lang,
					bi(
						`Deliverable${versionTag} (${deliverable.displayPath}):`,
						`交付成果${versionTag}（${deliverable.displayPath}）:`,
					),
				)
			: pickLang(
					lang,
					bi(`Delivery report (${deliverable.displayPath}):`, `交付报告（${deliverable.displayPath}）:`),
				);
		lines.push("", sectionHead, ...deliverable.lines.map((l) => `  ${l}`));
	} else if (row.summary?.trim()) {
		const rawSummary = redactCommandSecrets(row.summary.trim());
		lines.push("", pickLang(lang, bi("Completion summary:", "结单摘要:")), ...rawSummary.split(/\r?\n/).map((l) => `  ${l}`));
	}
	return lines;
}

const MODAL_WRAP_LINE_CAP = 500;

function wrapModalLines(lines: readonly string[], innerW: number): string[] {
	if (innerW <= 0) return [];
	const out: string[] = [];
	for (const raw of lines) {
		if (!raw) {
			out.push("");
			continue;
		}
		if (visibleWidth(raw) <= innerW) {
			out.push(raw);
			continue;
		}
		// Preserve leading whitespace indent (up to 6 cols) on wrapped continuation lines so body sections stay aligned.
		const indentMatch = /^( +)/.exec(raw);
		const rawIndent = indentMatch?.[1] ?? "";
		const indent = rawIndent.length > 0 && rawIndent.length < Math.min(8, innerW - 4) ? rawIndent : "";
		const body = indent ? raw.slice(indent.length) : raw;
		const bodyW = Math.max(1, innerW - indent.length);
		const wrapped = wrapLogLineDetailed(body, bodyW, MODAL_WRAP_LINE_CAP, false).lines;
		for (const part of wrapped) {
			out.push(`${indent}${part}`);
		}
	}
	return out;
}

function renderModalLines(
	canvas: Canvas,
	title: string,
	rightTitle: string,
	lines: readonly string[],
	scroll: number,
	palette: ViewPalette,
): { offset: number; max: number } {
	const mw = Math.max(8, Math.min(canvas.width - 4, 128));
	const innerW = Math.max(1, mw - 4);
	const wrappedLines = wrapModalLines(lines, innerW);
	const mh = Math.max(8, Math.min(canvas.height - 2, wrappedLines.length + 4));
	const mx = Math.max(0, Math.floor((canvas.width - mw) / 2));
	const my = Math.max(0, Math.floor((canvas.height - mh) / 2));
	canvas.drawBox(mx, my, mw, mh, palette.style("accent", { bold: true }), {
		kind: borderKind(palette),
		title,
		titleStyle: palette.style("accent", { bold: true }),
		rightTitle,
		rightTitleStyle: palette.style("dim"),
		fill: true,
		ascii: palette.ascii,
	});
	const innerH = mh - 2;
	const maxOffset = Math.max(0, wrappedLines.length - innerH);
	const clamped = Math.max(0, Math.min(scroll, maxOffset));
	for (let i = 0; i < innerH && clamped + i < wrappedLines.length; i++) {
		const text = wrappedLines[clamped + i]!;
		canvas.drawText(mx + 2, my + 1 + i, text, palette.style("text"), innerW, false, palette.ascii);
	}
	// Return the clamped offset and its cap so callers can write back to state: the input side clamps to the cap and rendering keeps no copy.
	return { offset: clamped, max: maxOffset };
}

export function renderCostView(
	snapshot: CostSnapshot,
	state: CostViewState,
	width: number,
	height: number,
	palette: ViewPalette,
	sortedAgents: readonly CostAgentRow[] = snapshot.agents,
	lang: StewardLanguage = "en",
	goalDeliverable?: TaskDeliverableView,
): string[] {
	const w = Math.max(20, Math.floor(width));
	const h = Math.max(10, Math.floor(height));
	const canvas = new Canvas(w, h);

	renderChrome(canvas, snapshot, state, palette, lang);

	const bodyTop = 3;
	const bodyH = Math.max(1, h - 4);
	const nameLookup = buildNameLookup(snapshot, lang);
	switch (state.tab as CostTab) {
		case "overview":
			renderOverviewTab(canvas, snapshot, bodyTop, bodyH, palette, lang);
			break;
		case "team":
			renderTeamTab(canvas, snapshot, state, bodyTop, bodyH, palette, lang);
			break;
		case "agents":
			renderAgentsTab(canvas, snapshot, state, bodyTop, bodyH, palette, sortedAgents, lang);
			break;
		case "goals":
			renderGoalsTab(canvas, snapshot, state, bodyTop, bodyH, palette, lang);
			break;
		case "diag":
			renderDiagTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup, lang);
			break;
		case "turns":
			renderTurnsTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup, lang);
			break;
	}

	const backHint = pickLang(lang, bi("↑↓ scroll · Esc back", "↑↓ 滚动 · Esc 返回"));

	if (state.detailKind === "agent" && state.detailId) {
		const target = sortedAgents.find((a) => a.name === state.detailId);
		if (target) {
			const modal = renderModalLines(
				canvas,
				pickLang(lang, bi(`Member detail · ${formatAgentWho(target, lang)}`, `成员详情 · ${formatAgentWho(target, lang)}`)),
				backHint,
				buildAgentDetailLines(snapshot, target, lang),
				state.detailScroll,
				palette,
			);
			state.detailScroll = modal.offset;
			state.detailScrollLimit = modal.max;
		}
	} else if (state.detailKind === "turn" && state.detailId) {
		const target = snapshot.recentTurns.find((r) => turnRecordKey(r) === state.detailId);
		if (target) {
			const modal = renderModalLines(
				canvas,
				pickLang(
					lang,
					bi(
						`Turn detail · ${target.agent.codename}(${target.agent.name})`,
						`回合详情 · ${target.agent.codename}(${target.agent.name})`,
					),
				),
				backHint,
				buildTurnDetailLines(target, lang),
				state.detailScroll,
				palette,
			);
			state.detailScroll = modal.offset;
			state.detailScrollLimit = modal.max;
		}
	} else if (state.detailKind === "goal" && state.detailId) {
		const target = snapshot.goalRows.find((r) => r.taskId === state.detailId);
		if (target) {
			const modal = renderModalLines(
				canvas,
				pickLang(lang, bi(`Goal task detail · ${target.title}`, `目标任务详情 · ${target.title}`)),
				backHint,
				buildGoalDetailLines(target, lang, goalDeliverable),
				state.detailScroll,
				palette,
			);
			state.detailScroll = modal.offset;
			state.detailScrollLimit = modal.max;
		}
	}

	if (state.showHelp) {
		renderModalLines(
			canvas,
			pickLang(lang, bi("Cost & efficiency window shortcuts", "Cost 成本与效能窗口快捷键")),
			pickLang(lang, bi("press any close key to leave help", "按任意关闭键退出帮助")),
			[
				pickLang(
					lang,
					bi(
						"1 / 2 / 3 / 4 / 5 / 6  switch Overview / Efficiency / Members / Goal tree / Diagnostics / Turns",
						"1 / 2 / 3 / 4 / 5 / 6  切换 总览 / 效能 / 成员 / 目标树 / 诊断 / 流水",
					),
				),
				pickLang(
					lang,
					bi(
						"Tab / Shift+Tab        cycle tabs (← / → work too)",
						"Tab / Shift+Tab        循环切换标签页（← / → 同效）",
					),
				),
				pickLang(
					lang,
					bi(
						"↑ / ↓ / j / k          move list cursor or scroll the current panel",
						"↑ / ↓ / j / k          移动列表光标或滚动当前面板",
					),
				),
				pickLang(lang, bi("PgUp / PgDn            page quickly (6 rows each)", "PgUp / PgDn            快速翻页（每次 6 行）")),
				pickLang(
					lang,
					bi(
						"Enter                  open detail attribution on Members / Goal tree / Turns",
						"Enter                  在「成员 / 目标树 / 流水」打开详细归因弹窗",
					),
				),
				pickLang(
					lang,
					bi(
						"s                      cycle member sort (tokens / output / running% / cost / cache / turns)",
						"s                      循环切换成员排序（总Token / 输出 / 运行率 / 费用 / 缓存命中 / 回合数）",
					),
				),
				pickLang(lang, bi("r                      re-read and refresh the snapshot now", "r                      手动立即重新读取并刷新快照")),
				pickLang(lang, bi("h / ?                  toggle this shortcut help", "h / ?                  打开/关闭本快捷键说明")),
				pickLang(
					lang,
					bi(
						"Esc                    close detail or help; on the main page exit the window",
						"Esc                    关闭详情或帮助弹窗；在主页面则退出窗口",
					),
				),
				pickLang(lang, bi("q / Ctrl+C             close the cost & efficiency window", "q / Ctrl+C             直接关闭成本与效能窗口")),
				"",
				pickLang(
					lang,
					bi(
						"CLI extras: `/steward cost goals --plain` prints the goal tree; `/steward cost --plain` prints text summary",
						"命令行补充: `/steward cost goals --plain` 输出目标树纯文本；`/steward cost --plain` 输出文本汇总",
					),
				),
			],
			0,
			palette,
		);
	}

	return canvas.toLines();
}
