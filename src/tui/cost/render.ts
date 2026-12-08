import { visibleWidth } from "@earendil-works/pi-tui";
import { roleLabel } from "../../rack/rack-protocol.js";
import { cacheHitRate, formatDuration } from "../../workflow/metrics.js";
import type {
	CacheMissCause,
	TokenTraceCompression,
	TokenTraceRecord,
	TokenTraceTrigger,
} from "../../workflow/token-trace.js";
import { type BorderStyle, Canvas, type CellStyle, sanitizeCellText } from "../view/canvas.js";
import { formatClock } from "../view/messages.js";
import type { ViewPalette } from "../view/palette.js";
import { COST_TABS, sortKeyLabel, turnRecordKey } from "./model.js";
import type { CostAgentRow, CostGoalRow, CostSnapshot, CostTab, CostViewState } from "./types.js";

function fmtUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.0000";
	if (cost >= 100) return `$${cost.toFixed(1)}`;
	if (cost >= 10) return `$${cost.toFixed(2)}`;
	if (cost >= 1) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(4)}`;
}

function fmtTok(tokens: number): string {
	const n = Math.max(0, Math.round(tokens));
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
	if (n >= 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function fmtRate(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate)) return "-";
	return `${(rate * 100).toFixed(0)}%`;
}

function fmtPct(part: number, total: number): string {
	if (total <= 0) return "0%";
	return `${((Math.max(0, part) / total) * 100).toFixed(0)}%`;
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function formatAgentWho(row: Pick<CostAgentRow, "codename" | "name" | "isBoss">): string {
	return row.isBoss ? "boss(前台)" : `${row.codename}(${row.name})`;
}

/** 列表/排行展示名：boss 保留前台标注，成员仅展示中文名字（隐藏英文 ID）。 */
export function formatAgentLabel(row: Pick<CostAgentRow, "codename" | "name" | "isBoss">): string {
	return row.isBoss ? "boss(前台)" : (row.codename || row.name);
}

/** 按终端显示列安全截断单行文本（先清控制字符，再按字素累计显示列宽）。 */
function clipByWidth(text: string, maxCols: number, ascii: boolean): string {
	const clean = sanitizeCellText(text).replace(/\r?\n/g, " ");
	if (maxCols <= 0) return "";
	if (visibleWidth(clean) <= maxCols) return clean;
	const ell = ascii ? "." : "…";
	if (maxCols === 1) return ell;

	let out = "";
	let width = 0;
	for (const { segment } of GRAPHEMES.segment(clean)) {
		const w = visibleWidth(segment);
		if (w <= 0) continue;
		if (width + w > maxCols - 1) break;
		out += segment;
		width += w;
	}
	return `${out}${ell}`;
}

/** 在限宽内优先保留 `(name)` 标识，仅截断过长代号以保持行对齐与 `\S+\(\S+\)` 可识别。 */
export function fitAgentWho(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	maxCols: number,
	ascii: boolean,
): string {
	const full = formatAgentWho(row);
	if (maxCols <= 0) return "";
	if (visibleWidth(full) <= maxCols) return full;

	const codename = row.isBoss ? "boss" : row.codename;
	const inner = row.isBoss ? "前台" : row.name;
	const suffix = `(${inner})`;
	const suffixW = visibleWidth(suffix);
	if (suffixW + 3 <= maxCols) {
		return `${clipByWidth(codename, maxCols - suffixW, ascii)}${suffix}`;
	}
	if (maxCols >= 6) {
		const codeCols = Math.min(visibleWidth(codename), Math.max(2, Math.floor((maxCols - 2) / 2)));
		const nameCols = Math.max(2, maxCols - codeCols - 2);
		return `${clipByWidth(codename, codeCols, ascii)}(${clipByWidth(inner, nameCols, ascii)})`;
	}
	return clipByWidth(full, maxCols, ascii);
}

/** 在限宽内截断仅含中文代号的列表显示名。 */
export function fitAgentLabel(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	maxCols: number,
	ascii: boolean,
): string {
	const full = formatAgentLabel(row);
	if (maxCols <= 0) return "";
	if (visibleWidth(full) <= maxCols) return full;
	if (row.isBoss && maxCols >= 4) {
		return clipByWidth("boss", maxCols, ascii);
	}
	return clipByWidth(full, maxCols, ascii);
}

function buildNameLookup(snapshot: CostSnapshot): Map<string, string> {
	const map = new Map<string, string>([
		["boss", "boss"],
		["system", "系统"],
		["user", "用户"],
		["dept-up", "部长"],
	]);
	for (const a of snapshot.agents) {
		if (a.name && a.codename && !a.isBoss) {
			map.set(a.name, a.codename);
		}
	}
	for (const r of snapshot.allTraces) {
		if (r.agent.name && r.agent.codename && r.agent.name !== "boss" && !map.has(r.agent.name)) {
			map.set(r.agent.name, r.agent.codename);
		}
	}
	return map;
}

function displayMemberRef(raw: string, lookup?: ReadonlyMap<string, string>): string {
	const trimmed = raw.trim();
	return lookup?.get(trimmed) ?? trimmed;
}

function formatTriggerKey(key: string, lookup: ReadonlyMap<string, string>): string {
	const colon = key.indexOf(":");
	if (colon <= 0 || colon >= key.length - 1) return key;
	const kind = key.slice(0, colon);
	const from = key.slice(colon + 1);
	return `${kind}:${displayMemberRef(from, lookup)}`;
}

/** 限宽展示模型名：超宽且带 provider 前缀时优先保留具体模型名。 */
function formatModelText(model: string, maxCols: number, ascii: boolean): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(model) <= maxCols) return model;
	const slash = model.lastIndexOf("/");
	const short = slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
	return clipByWidth(short, maxCols, ascii);
}

/** 方括号模型标签：超宽时截断内部名称并始终保留右括号 `]`。 */
function formatModelTag(model: string, maxCols: number, ascii: boolean): string {
	if (maxCols < 4) return "";
	const full = `[${model}]`;
	if (visibleWidth(full) <= maxCols) return full;
	return `[${formatModelText(model, maxCols - 2, ascii)}]`;
}

function drawRightText(
	canvas: Canvas,
	x: number,
	y: number,
	colW: number,
	text: string,
	style: CellStyle,
	ascii: boolean,
): void {
	if (colW <= 0) return;
	const clipped = clipByWidth(text, colW, ascii);
	const tw = visibleWidth(clipped);
	const rx = x + Math.max(0, colW - tw);
	canvas.drawText(rx, y, clipped, style, colW, false, ascii);
}

function borderKind(palette: ViewPalette): BorderStyle {
	return palette.ascii ? "ascii" : "rounded";
}

function drawMeterBar(
	canvas: Canvas,
	x: number,
	y: number,
	barWidth: number,
	ratio: number,
	fillStyle: CellStyle,
	trackStyle: CellStyle,
	ascii: boolean,
): void {
	if (barWidth <= 0) return;
	const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
	const filled = clamped > 0 ? Math.max(1, Math.round(clamped * barWidth)) : 0;
	const fillChar = ascii ? "#" : "█";
	const trackChar = ascii ? "." : "░";
	for (let i = 0; i < barWidth; i++) {
		canvas.setCell(x + i, y, i < filled ? fillChar : trackChar, i < filled ? fillStyle : trackStyle);
	}
}

function drawStackedBar(
	canvas: Canvas,
	x: number,
	y: number,
	barWidth: number,
	segments: ReadonlyArray<{ value: number; style: CellStyle; asciiChar: string }>,
	trackStyle: CellStyle,
	ascii: boolean,
): void {
	if (barWidth <= 0) return;
	const total = segments.reduce((sum, seg) => sum + Math.max(0, seg.value), 0);
	const fillChar = ascii ? "#" : "█";
	const emptyChar = ascii ? "." : "░";
	if (total <= 0) {
		canvas.drawHLine(x, y, barWidth, emptyChar, trackStyle);
		return;
	}
	let cursor = 0;
	for (let s = 0; s < segments.length; s++) {
		const seg = segments[s]!;
		if (seg.value <= 0 || cursor >= barWidth) continue;
		const isLastPositive = segments.slice(s + 1).every((next) => next.value <= 0);
		const share = isLastPositive ? barWidth - cursor : Math.max(1, Math.round((seg.value / total) * barWidth));
		const len = Math.min(barWidth - cursor, share);
		const ch = ascii ? seg.asciiChar : fillChar;
		for (let i = 0; i < len; i++) {
			canvas.setCell(x + cursor + i, y, ch, seg.style);
		}
		cursor += len;
	}
	while (cursor < barWidth) {
		canvas.setCell(x + cursor, y, emptyChar, trackStyle);
		cursor += 1;
	}
}

function causeLabel(cause: CacheMissCause): string {
	switch (cause) {
		case "ttlExpired":
			return "TTL 过期 (>5m)";
		case "stewardReanchor":
			return "Steward 重锚";
		case "postCompression":
			return "压缩后重写";
		case "coldStart":
			return "冷启动首轮";
		case "other":
			return "其它未命中";
	}
}

function triggerLabel(trigger: TokenTraceTrigger, lookup?: ReadonlyMap<string, string>): string {
	const from = trigger.from ? `←${displayMemberRef(trigger.from, lookup)}` : "";
	switch (trigger.kind) {
		case "user":
			return "用户输入";
		case "task_assign":
			return `派活${from}`;
		case "talk":
			return `对话${from}`;
		case "report":
			return `上报${from}`;
		case "receipt":
			return `回执${from}`;
		case "handover":
			return `交接${from}`;
		case "wait_timeout":
			return "等待超时";
		case "tool_result":
			return trigger.isError ? `工具报错${from}` : `工具结果${from}`;
		case "compaction":
			return "会话压缩";
		case "side":
			return `旁路${from}`;
		default:
			return from ? `unknown${from}` : "未知";
	}
}

function compressionBadge(comp: TokenTraceCompression): string {
	switch (comp.kind) {
		case "bili_tool_only":
			return "[bili工具]";
		case "bili_tool_mixed":
			return "[bili混合]";
		case "bili_auto_fold":
			return "[bili折叠]";
		case "bili_acp_marker":
			return "[bili-ACP]";
		case "pi_compact":
			return "[pi压缩]";
		case "none":
			return comp.postFoldTurn ? "[fold后]" : "";
	}
}

function renderChrome(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	palette: ViewPalette,
): void {
	const w = canvas.width;
	const h = canvas.height;
	const hLine = palette.ascii ? "-" : "─";

	// Row 0: 标题栏与实时全局指标
	const title = w >= 54 ? " Steward 成本与 Token 追踪分析 " : " Steward Cost ";
	const badge = `${fmtUsd(snapshot.totalCost)} · ${fmtTok(snapshot.totalTokens)} tok · cache ${fmtRate(snapshot.overallCacheHitRate)}`;
	const titleStyle = palette.style("accent", { bold: true });
	const badgeStyle = snapshot.totalCost > 0 ? palette.style("warning", { bold: true }) : palette.style("muted");
	const titleW = canvas.drawText(0, 0, title, titleStyle, w, true, palette.ascii);
	const badgeW = visibleWidth(badge);
	if (w - titleW >= 12) {
		const bx = Math.max(titleW + 1, w - badgeW - 1);
		canvas.drawText(bx, 0, badge, badgeStyle, Math.max(0, w - bx - 1), true, palette.ascii);
	}

	// Row 1: 5 个标签页切换栏
	let tx = 1;
	const compact = w < 66;
	for (const tab of COST_TABS) {
		const active = tab.key === state.tab;
		const text = compact ? ` ${tab.num}${tab.shortLabel} ` : ` ${tab.num} ${tab.label} `;
		const style = active
			? palette.style("accent", { bold: true, inverse: true })
			: palette.style("muted");
		const written = canvas.drawText(tx, 1, text, style, Math.max(0, w - tx - 1), true, palette.ascii);
		tx += written + 1;
		if (tx >= w - 2) break;
	}
	if (!compact && w - tx >= 18) {
		const traceMark = snapshot.hasTraces
			? `流水 ${snapshot.traceSummary.totals.records} 条`
			: "无 trace 流水";
		canvas.drawText(w - visibleWidth(traceMark) - 1, 1, traceMark, palette.style("dim"), Math.max(0, w - tx - 1), true, palette.ascii);
	}

	// Row 2: 分隔线
	canvas.drawHLine(0, 2, w, hLine, palette.style("borderMuted"));

	// Row h - 1: 底部快捷键提示条
	const fy = h - 1;
	let footerText: string;
	if (state.detailKind) {
		footerText = " [↑↓/PgUp/PgDn] 滚动详情   [Esc/Enter] 返回列表   [q] 关闭窗口";
	} else if (state.tab === "agents") {
		footerText = ` [↑↓] 选择   [Enter] 成员详情   [s] 排序(${sortKeyLabel(state.sortKey)})   [1-6/Tab] 切页   [?] 帮助   [q/Esc] 关闭`;
	} else if (state.tab === "turns") {
		footerText = " [↑↓/PgUp/PgDn] 选流水   [Enter] 回合详情   [r] 刷新   [1-6/Tab] 切页   [?] 帮助   [q/Esc] 关闭";
	} else if (state.tab === "goals") {
		footerText = " [↑↓/PgUp/PgDn] 选任务   [Enter] 目标详情   [r] 刷新   [1-6/Tab] 切页   [?] 帮助   [q/Esc] 关闭";
	} else if (state.tab === "tools" || state.tab === "cache") {
		footerText = " [↑↓/PgUp/PgDn] 滚动   [r] 刷新   [1-6/Tab] 切页   [?] 帮助   [q/Esc] 关闭";
	} else {
		footerText = " [1-6/Tab] 切页   [r] 刷新   [?] 帮助   [--plain] 文本版   [q/Esc] 关闭";
	}
	canvas.drawText(0, fy, footerText, palette.style("dim"), w, true, palette.ascii);
}

function drawBoxSection(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	title: string,
	palette: ViewPalette,
	rightTitle?: string,
): { ix: number; iy: number; iw: number; ih: number } {
	canvas.drawBox(x, y, w, h, palette.style("borderMuted"), {
		kind: borderKind(palette),
		title,
		titleStyle: palette.style("accent", { bold: true }),
		...(rightTitle ? { rightTitle, rightTitleStyle: palette.style("dim") } : {}),
		ascii: palette.ascii,
	});
	return {
		ix: x + 2,
		iy: y + 1,
		iw: Math.max(0, w - 4),
		ih: Math.max(0, h - 2),
	};
}

function renderOverviewTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	top: number,
	bodyH: number,
	palette: ViewPalette,
): void {
	const w = canvas.width;
	const { totals, costSplit, bili } = snapshot.traceSummary;
	const ms = snapshot.metricsSummary;

	// 1. 顶部 KPI 区（宽屏 4 卡片并排，中窄屏紧凑单盒）
	let curY = top;
	const kpiH = w >= 88 && bodyH >= 14 ? 4 : bodyH >= 13 ? 3 : 2;
	if (w >= 88 && kpiH === 4) {
		const cardW = Math.floor(w / 4);
		const cards: Array<{ title: string; main: string; mainStyle: CellStyle; sub: string }> = [
			{
				title: "累计费用",
				main: fmtUsd(snapshot.totalCost),
				mainStyle: palette.style("warning", { bold: true }),
				sub: totals.cost > 0 && totals.costBreakdown.output + totals.costBreakdown.input > 0
					? `out ${fmtUsd(totals.costBreakdown.output)} · cw ${fmtUsd(totals.costBreakdown.cacheWrite)}`
					: `均耗 ${ms.avgDurationMs !== undefined ? formatDuration(ms.avgDurationMs) : "-"}`,
			},
			{
				title: "Token 总量",
				main: `${fmtTok(snapshot.totalTokens)} tok`,
				mainStyle: palette.style("text", { bold: true }),
				sub: `out ${fmtTok(snapshot.totalUsage.output)} · cr ${fmtTok(snapshot.totalUsage.cacheRead)}`,
			},
			{
				title: "缓存效率",
				main: `命中 ${fmtRate(snapshot.overallCacheHitRate)}`,
				mainStyle: palette.style(
					(snapshot.overallCacheHitRate ?? 0) >= 0.7 ? "success" : "warning",
					{ bold: true },
				),
				sub: `miss ${fmtTok(snapshot.totalUsage.input)} · 写 ${fmtTok(snapshot.totalUsage.cacheWrite)}`,
			},
			{
				title: "任务与压缩",
				main: ms.totalTasks > 0
					? `${ms.doneTasks}/${ms.totalTasks} 任务 (${ms.successRate !== undefined ? `${(ms.successRate * 100).toFixed(0)}%` : "-"})`
					: `${totals.turns} 回合`,
				mainStyle: palette.style("accent", { bold: true }),
				sub: `bili ${bili.toolOnlyTurns + bili.toolMixedTurns + bili.autoFoldTurns} 次 · 重试 ${totals.retries}`,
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
		const inner = drawBoxSection(canvas, 0, curY, w, kpiH, "总览指标", palette);
		const summaryLine = `费用 ${fmtUsd(snapshot.totalCost)} · 总计 ${fmtTok(snapshot.totalTokens)} tok (out ${fmtTok(snapshot.totalUsage.output)} / miss ${fmtTok(snapshot.totalUsage.input)}) · cache ${fmtRate(snapshot.overallCacheHitRate)}`;
		if (inner.ih >= 1) {
			canvas.drawText(inner.ix, inner.iy, summaryLine, palette.style("text", { bold: true }), inner.iw, true, palette.ascii);
		}
		curY += kpiH;
	}

	const remH = top + bodyH - curY;
	if (remH < 4) return;

	// 2. 下半区：左栏「Token 结构与钱花在哪」，右栏「成员用量排行」（窄屏上下堆叠，确保成员行 E2E 正则完整）
	const sideBySide = w >= 100 && remH >= 8;
	const splitRect = sideBySide
		? { x: 0, y: curY, w: Math.floor(w * 0.48), h: remH }
		: { x: 0, y: curY, w, h: Math.min(8, Math.max(4, Math.floor(remH * 0.45))) };
	const membersRect = sideBySide
		? { x: splitRect.w, y: curY, w: w - splitRect.w, h: remH }
		: { x: 0, y: curY + splitRect.h, w, h: remH - splitRect.h };

	// 左/上：Token 结构条 + 费用拆分
	const leftInner = drawBoxSection(canvas, splitRect.x, splitRect.y, splitRect.w, splitRect.h, "Token 构成与花费拆解", palette);
	if (leftInner.ih >= 1 && leftInner.iw > 6) {
		const u = snapshot.totalUsage;
		drawStackedBar(
			canvas,
			leftInner.ix,
			leftInner.iy,
			leftInner.iw,
			[
				{ value: u.output, style: palette.style("warning", { bold: true }), asciiChar: "O" },
				{ value: u.input, style: palette.style("error", { bold: true }), asciiChar: "I" },
				{ value: u.cacheWrite, style: palette.style("accent"), asciiChar: "W" },
				{ value: u.cacheRead, style: palette.style("success"), asciiChar: "R" },
			],
			palette.style("dim"),
			palette.ascii,
		);
		let ly = leftInner.iy + 1;
		if (ly < leftInner.iy + leftInner.ih) {
			const legend = `O出${fmtPct(u.output, u.total)}  I缺${fmtPct(u.input, u.total)}  W写${fmtPct(u.cacheWrite, u.total)}  R命${fmtPct(u.cacheRead, u.total)}`;
			canvas.drawText(leftInner.ix, ly, legend, palette.style("muted"), leftInner.iw, true, palette.ascii);
			ly += 1;
		}
		if (ly < leftInner.iy + leftInner.ih) {
			if (!snapshot.hasTraces) {
				canvas.drawText(
					leftInner.ix,
					ly,
					"提示：尚无回合级 trace，仅展示成员与任务统计",
					palette.style("dim"),
					leftInner.iw,
					true,
					palette.ascii,
				);
			} else {
				const splitRows: Array<{ label: string; cost: number; count: number; style: CellStyle }> = [
					{ label: "业务推理", cost: costSplit.business.cost, count: costSplit.business.count, style: palette.style("success") },
					{ label: "Bili工具", cost: costSplit.biliToolOnly.cost, count: costSplit.biliToolOnly.count, style: palette.style("warning") },
					{ label: "Bili混合", cost: costSplit.biliToolMixed.cost, count: costSplit.biliToolMixed.count, style: palette.style("warning") },
					{ label: "折叠重写", cost: costSplit.biliAutoAndPostFold.cost, count: costSplit.biliAutoAndPostFold.count, style: palette.style("error") },
					{ label: "Pi压缩", cost: costSplit.piCompact.cost, count: costSplit.piCompact.count, style: palette.style("accent") },
					{ label: "工具旁路", cost: costSplit.toolAndSideUsage.cost, count: costSplit.toolAndSideUsage.count, style: palette.style("muted") },
				];
				const denom = Math.max(totals.cost, 0.000001);
				for (const item of splitRows) {
					if (ly >= leftInner.iy + leftInner.ih) break;
					const barW = Math.max(4, Math.min(12, leftInner.iw - 28));
					const labelText = `${item.label} `;
					canvas.drawText(leftInner.ix, ly, labelText, palette.style("text"), 10, false, palette.ascii);
					const bx = leftInner.ix + 9;
					if (bx + barW + 14 <= leftInner.ix + leftInner.iw) {
						drawMeterBar(canvas, bx, ly, barW, item.cost / denom, item.style, palette.style("dim"), palette.ascii);
						const right = ` ${fmtUsd(item.cost)} (${item.count})`;
						canvas.drawText(bx + barW, ly, right, palette.style("muted"), leftInner.ix + leftInner.iw - bx - barW, true, palette.ascii);
					} else {
						canvas.drawText(bx, ly, `${fmtUsd(item.cost)} (${item.count})`, palette.style("muted"), leftInner.iw - 9, true, palette.ascii);
					}
					ly += 1;
				}
			}
		}
	}

	// 右/下：成员用量与费用榜（保持 `${who} ${total} tok` 兼容 E2E 正则 `r"\S+\(\S+\)\s+\d+ tok"`）
	if (membersRect.h >= 3) {
		const memInner = drawBoxSection(
			canvas,
			membersRect.x,
			membersRect.y,
			membersRect.w,
			membersRect.h,
			`成员用量与费用 (${snapshot.agents.length})`,
			palette,
			snapshot.agents.length > 0 ? "2 切成员明细" : undefined,
		);
		if (snapshot.agents.length === 0) {
			canvas.drawText(memInner.ix, memInner.iy, "暂无成员消耗数据", palette.style("dim"), memInner.iw, true, palette.ascii);
			return;
		}
		const visible = snapshot.agents.slice(0, memInner.ih);
		const maxCost = Math.max(0.000001, ...snapshot.agents.map((a) => a.cost));
		const maxTok = Math.max(1, ...snapshot.agents.map((a) => a.usage.total));

		const tokTexts = visible.map((row) => `${Math.round(row.usage.total)} tok`);
		const costTexts = visible.map((row) => fmtUsd(row.cost));
		const naturalWhoW = Math.max(4, ...visible.map((row) => visibleWidth(formatAgentLabel(row))));
		const tokW = Math.min(16, Math.max(8, ...tokTexts.map((t) => visibleWidth(t))));
		const costW = Math.min(10, Math.max(7, ...costTexts.map((c) => visibleWidth(c))));
		const cacheW = 4;
		const barW = memInner.iw >= 46 ? 8 : memInner.iw >= 36 ? 6 : 0;

		const showCost = memInner.iw >= 10 + 1 + tokW + 2 + costW;
		const barCostBase = 1 + tokW + (showCost ? 2 + costW : 0);
		const showBar = barW > 0 && memInner.iw >= 10 + barCostBase + 2 + barW;
		const showCache = showCost && memInner.iw >= 10 + barCostBase + 2 + cacheW + (showBar ? 2 + barW : 0);
		const fixedUsed = barCostBase + (showCache ? 2 + cacheW : 0) + (showBar ? 2 + barW : 0);
		const avail = Math.max(6, memInner.iw - fixedUsed);

		const hasModels = visible.some((row) => Boolean(row.topModel));
		let modelW = 0;
		let whoW = Math.min(avail, Math.min(20, naturalWhoW));
		if (hasModels && avail >= 26) {
			whoW = Math.min(16, naturalWhoW);
			// 不再把模型标签硬截在 20 列，宽屏下尽量完整展示 `[provider/model]`。
			modelW = Math.max(0, avail - whoW - 2);
		} else {
			whoW = Math.min(avail, Math.max(12, Math.min(20, naturalWhoW)));
		}

		const whoX = memInner.ix;
		const tokX = whoX + whoW + 1;
		const costX = tokX + tokW + 2;
		const cacheX = costX + costW + 2;
		const modelX = (showCache ? cacheX + cacheW : showCost ? costX + costW : tokX + tokW) + 2;
		const barX = memInner.ix + memInner.iw - barW;

		for (let i = 0; i < visible.length; i++) {
			const row = visible[i]!;
			const ry = memInner.iy + i;
			const whoText = fitAgentLabel(row, whoW, palette.ascii);
			canvas.drawText(
				whoX,
				ry,
				whoText,
				row.isBoss ? palette.style("warning", { bold: true }) : palette.style("text", { bold: true }),
				whoW,
				false,
				palette.ascii,
			);
			// 保持 `阿岩  1100 tok` / `boss(前台)  2200 tok` 列齐且进度条永不丢失。
			drawRightText(canvas, tokX, ry, tokW, tokTexts[i]!, palette.style("text"), palette.ascii);
			if (showCost) {
				drawRightText(canvas, costX, ry, costW, costTexts[i]!, palette.style("muted"), palette.ascii);
			}
			if (showCache) {
				drawRightText(canvas, cacheX, ry, cacheW, fmtRate(row.cacheHitRate), palette.style("muted"), palette.ascii);
			}
			if (modelW >= 6 && row.topModel) {
				const tag = formatModelTag(row.topModel, modelW, palette.ascii);
				canvas.drawText(modelX, ry, tag, palette.style("dim"), modelW, false, palette.ascii);
			}
			if (showBar) {
				const ratio = snapshot.totalCost > 0 ? row.cost / maxCost : row.usage.total / maxTok;
				drawMeterBar(
					canvas,
					barX,
					ry,
					barW,
					ratio,
					row.isBoss ? palette.style("warning") : palette.style("accent"),
					palette.style("dim"),
					palette.ascii,
				);
			}
		}
	}
}

function renderAgentsTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	sortedAgents: readonly CostAgentRow[],
): void {
	const w = canvas.width;
	const bottomRoleH = bodyH >= 16 && (snapshot.traceSummary.byRole.length > 0 || snapshot.traceSummary.byModel.length > 0) ? 6 : 0;
	const tableH = Math.max(4, bodyH - bottomRoleH);
	const inner = drawBoxSection(
		canvas,
		0,
		top,
		w,
		tableH,
		`成员明细与模型分布 (排序: ${sortKeyLabel(state.sortKey)})`,
		palette,
		sortedAgents.length > 0 ? `[${Math.min(state.cursor + 1, sortedAgents.length)}/${sortedAgents.length}] Enter 看详情` : undefined,
	);

	if (sortedAgents.length === 0) {
		canvas.drawText(inner.ix, inner.iy, "还没有人干过活：团队为空或尚未产生 Token 记录", palette.style("dim"), inner.iw, true, palette.ascii);
	} else if (inner.ih >= 2) {
		const hdrY = inner.iy;
		// wide 档要求「费用」列至少剩 8 列（`$0.4200` 需 7 列）：费用列起点在 `inner.ix + 97 + wideDelta`，
		// 故门槛必须 ≥ 105；96～104 一律落 mid 档完整显示金额（此前 ≥96 会让费用列整列消失或被截成 `$0…`）。
		const WIDE_MIN_INNER_W = 105;
		const wide = inner.iw >= WIDE_MIN_INNER_W;
		const mid = inner.iw >= 70;
		// 宽屏富余宽度优先分配给「模型」列，避免 140+ 列时模型名仍被硬截在 18 列而费用列大片留白。
		const wideModelW = wide ? 18 + Math.max(0, Math.min(28, inner.iw - 106)) : 18;
		const wideDelta = wideModelW - 18;
		const cols = wide
			? [
				{ x: inner.ix + 2, w: 18, label: "成员" },
				{ x: inner.ix + 21, w: 6, label: "角色" },
				{ x: inner.ix + 28, w: wideModelW, label: "模型" },
				{ x: inner.ix + 47 + wideDelta, w: 6, label: "回合" },
				{ x: inner.ix + 54 + wideDelta, w: 8, label: "输入缺" },
				{ x: inner.ix + 63 + wideDelta, w: 8, label: "输出" },
				{ x: inner.ix + 72 + wideDelta, w: 8, label: "缓存读" },
				{ x: inner.ix + 81 + wideDelta, w: 8, label: "缓存写" },
				{ x: inner.ix + 90 + wideDelta, w: 6, label: "命中" },
				{ x: inner.ix + 97 + wideDelta, w: Math.max(8, inner.iw - (97 + wideDelta)), label: "费用" },
			]
			: mid
				? [
					{ x: inner.ix + 2, w: 17, label: "成员" },
					{ x: inner.ix + 20, w: 6, label: "角色" },
					{ x: inner.ix + 27, w: 6, label: "回合" },
					{ x: inner.ix + 34, w: 9, label: "输出" },
					{ x: inner.ix + 44, w: 9, label: "总Tok" },
					{ x: inner.ix + 54, w: 6, label: "命中" },
					{ x: inner.ix + 61, w: Math.max(8, inner.iw - 61), label: "费用" },
				]
				: [
					{ x: inner.ix + 2, w: 16, label: "成员" },
					{ x: inner.ix + 19, w: 9, label: "总Tok" },
					{ x: inner.ix + 29, w: 6, label: "命中" },
					{ x: inner.ix + 36, w: Math.max(7, inner.iw - 36), label: "费用" },
				];
		for (const col of cols) {
			if (col.x < inner.ix + inner.iw) {
				canvas.drawText(col.x, hdrY, col.label, palette.style("muted", { bold: true }), Math.min(col.w, inner.ix + inner.iw - col.x), false, palette.ascii);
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
			const vals = wide
				? [
					fitAgentLabel(row, 18, palette.ascii),
					roleLabel(row.role),
					row.topModel ? formatModelText(row.topModel, wideModelW, palette.ascii) : "-",
					String(row.turns),
					fmtTok(row.usage.input),
					fmtTok(row.usage.output),
					fmtTok(row.usage.cacheRead),
					fmtTok(row.usage.cacheWrite),
					fmtRate(row.cacheHitRate),
					fmtUsd(row.cost),
				]
				: mid
					? [
						fitAgentLabel(row, 17, palette.ascii),
						roleLabel(row.role),
						String(row.turns),
						fmtTok(row.usage.output),
						fmtTok(row.usage.total),
						fmtRate(row.cacheHitRate),
						fmtUsd(row.cost),
					]
					: [
						fitAgentLabel(row, 16, palette.ascii),
						fmtTok(row.usage.total),
						fmtRate(row.cacheHitRate),
						fmtUsd(row.cost),
					];
			for (let c = 0; c < cols.length; c++) {
				const col = cols[c]!;
				if (col.x < inner.ix + inner.iw) {
					canvas.drawText(col.x, ry, vals[c] ?? "", st, Math.min(col.w, inner.ix + inner.iw - col.x), true, palette.ascii);
				}
			}
		}
	}

	if (bottomRoleH > 0) {
		const y = top + tableH;
		const halfW = w >= 88 ? Math.floor(w / 2) : w;
		const roleInner = drawBoxSection(canvas, 0, y, halfW, bottomRoleH, "按角色汇总", palette);
		const roles = snapshot.traceSummary.byRole;
		for (let i = 0; i < roleInner.ih && i < roles.length; i++) {
			const r = roles[i]!;
			const line = `${roleLabel(r.role).padEnd(6)} ${r.agents}人 · ${r.turns}轮 · out ${fmtTok(r.usage.output)} · ${fmtUsd(r.cost)} · cache ${fmtRate(r.cacheHitRate)}`;
			canvas.drawText(roleInner.ix, roleInner.iy + i, line, palette.style("text"), roleInner.iw, true, palette.ascii);
		}
		if (w >= 88) {
			const modelInner = drawBoxSection(canvas, halfW, y, w - halfW, bottomRoleH, "按模型汇总", palette);
			const models = snapshot.traceSummary.byModel;
			for (let i = 0; i < modelInner.ih && i < models.length; i++) {
				const m = models[i]!;
				const line = `${m.model}  ${m.turns}轮  均${m.avgDurationMs !== undefined ? formatDuration(m.avgDurationMs) : "-"}  ${fmtUsd(m.cost)}  ${fmtRate(m.cacheHitRate)}`;
				canvas.drawText(modelInner.ix, modelInner.iy + i, line, palette.style("text"), modelInner.iw, true, palette.ascii);
			}
		}
	}
}

function renderToolsTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	lookup: ReadonlyMap<string, string>,
): void {
	const w = canvas.width;
	const { byTool, byEdge, byTrigger } = snapshot.traceSummary;
	if (!snapshot.hasTraces) {
		state.scrollLimit = 0;
		const inner = drawBoxSection(canvas, 0, top, w, bodyH, "工具、沟通拓扑与唤醒来源", palette);
		canvas.drawText(
			inner.ix,
			inner.iy,
			"暂无回合级追踪记录（需 .pi/steward/logs/token-trace.jsonl），仅支持通过 trace 统计工具输出与沟通边。",
			palette.style("muted"),
			inner.iw,
			true,
			palette.ascii,
		);
		return;
	}

	const split = w >= 100 && bodyH >= 12;
	if (split) {
		const leftW = Math.floor(w * 0.5);
		const rightW = w - leftW;
		const edgeH = Math.max(5, Math.floor(bodyH * 0.5));
		const trigH = bodyH - edgeH;

		const tInner = drawBoxSection(canvas, 0, top, leftW, bodyH, `热门工具输出消耗 (${byTool.length})`, palette, "按费用排序");
		const startT = Math.max(0, Math.min(state.scroll, Math.max(0, byTool.length - tInner.ih)));
		state.scroll = startT;
		state.scrollLimit = Math.max(0, byTool.length - tInner.ih);
		for (let i = 0; i < tInner.ih && startT + i < byTool.length; i++) {
			const t = byTool[startT + i]!;
			const line = `${t.tool}  ${t.calls}次  均out ${fmtTok(t.avgOutputTokens)}  均参 ${fmtTok(t.avgArgsChars)}ch  ${fmtUsd(t.cost)}`;
			canvas.drawText(tInner.ix, tInner.iy + i, line, i === 0 && startT === 0 ? palette.style("warning") : palette.style("text"), tInner.iw, true, palette.ascii);
		}
		if (byTool.length === 0) {
			canvas.drawText(tInner.ix, tInner.iy, "无工具调用记录", palette.style("dim"), tInner.iw, true, palette.ascii);
		}

		const eInner = drawBoxSection(canvas, leftW, top, rightW, edgeH, `成员沟通边 From → To (${byEdge.length})`, palette);
		const edgeNameCap = Math.max(10, Math.min(24, Math.floor((eInner.iw - 34) / 2)));
		for (let i = 0; i < eInner.ih && i < byEdge.length; i++) {
			const e = byEdge[i]!;
			const from = clipByWidth(e.fromLabel, edgeNameCap, palette.ascii);
			const to = clipByWidth(displayMemberRef(e.to, lookup), edgeNameCap, palette.ascii);
			const line = `${from} -> ${to} [${e.kind}]  ${e.count}次  均${Math.round(e.avgChars)}字  ${fmtUsd(e.cost)}`;
			canvas.drawText(eInner.ix, eInner.iy + i, line, palette.style("text"), eInner.iw, true, palette.ascii);
		}
		if (byEdge.length === 0) {
			canvas.drawText(eInner.ix, eInner.iy, "无协作消息边 (talk/report/finish_task)", palette.style("dim"), eInner.iw, true, palette.ascii);
		}

		const gInner = drawBoxSection(canvas, leftW, top + edgeH, rightW, trigH, `唤醒来源归因 Trigger (${byTrigger.length})`, palette);
		for (let i = 0; i < gInner.ih && i < byTrigger.length; i++) {
			const g = byTrigger[i]!;
			const err = g.errors > 0 ? ` 错${g.errors}` : "";
			const line = `${formatTriggerKey(g.triggerKey, lookup)}  ${g.turns}轮${err}  in ${fmtTok(g.usage.input)}  out ${fmtTok(g.usage.output)}  ${fmtUsd(g.cost)}`;
			canvas.drawText(gInner.ix, gInner.iy + i, line, g.errors > 0 ? palette.style("warning") : palette.style("text"), gInner.iw, true, palette.ascii);
		}
		return;
	}

	// 窄屏按列表整合在一个可滚动容器里
	const inner = drawBoxSection(canvas, 0, top, w, bodyH, "热门工具 / 沟通边 / 唤醒来源", palette);
	const lines: Array<{ text: string; style: CellStyle }> = [];
	lines.push({ text: `── 工具消耗 Top (${byTool.length}) ──`, style: palette.style("accent", { bold: true }) });
	for (const t of byTool.slice(0, 12)) {
		lines.push({
			text: `  ${t.tool} · ${t.calls}次 · 均out ${fmtTok(t.avgOutputTokens)} · ${fmtUsd(t.cost)}`,
			style: palette.style("text"),
		});
	}
	lines.push({ text: `── 沟通边 Top (${byEdge.length}) ──`, style: palette.style("accent", { bold: true }) });
	const narrowEdgeNameCap = Math.max(10, Math.min(24, Math.floor((inner.iw - 28) / 2)));
	for (const e of byEdge.slice(0, 10)) {
		const from = clipByWidth(e.fromLabel, narrowEdgeNameCap, palette.ascii);
		const to = clipByWidth(displayMemberRef(e.to, lookup), narrowEdgeNameCap, palette.ascii);
		lines.push({
			text: `  ${from} -> ${to} [${e.kind}] · ${e.count}次 · ${fmtUsd(e.cost)}`,
			style: palette.style("text"),
		});
	}
	lines.push({ text: `── 唤醒来源 Top (${byTrigger.length}) ──`, style: palette.style("accent", { bold: true }) });
	for (const g of byTrigger.slice(0, 10)) {
		lines.push({
			text: `  ${formatTriggerKey(g.triggerKey, lookup)} · ${g.turns}轮 · out ${fmtTok(g.usage.output)} · ${fmtUsd(g.cost)}`,
			style: palette.style("text"),
		});
	}
	const start = Math.max(0, Math.min(state.scroll, Math.max(0, lines.length - inner.ih)));
	state.scroll = start;
	state.scrollLimit = Math.max(0, lines.length - inner.ih);
	for (let i = 0; i < inner.ih && start + i < lines.length; i++) {
		const item = lines[start + i]!;
		canvas.drawText(inner.ix, inner.iy + i, item.text, item.style, inner.iw, true, palette.ascii);
	}
}

function renderCacheTab(
	canvas: Canvas,
	snapshot: CostSnapshot,
	state: CostViewState,
	top: number,
	bodyH: number,
	palette: ViewPalette,
	lookup: ReadonlyMap<string, string>,
): void {
	const w = canvas.width;
	const { bili, cacheHealth } = snapshot.traceSummary;
	const topSplit = w >= 92 && bodyH >= 12;
	const upperH = topSplit ? Math.min(8, Math.max(6, Math.floor(bodyH * 0.45))) : Math.min(7, Math.max(4, Math.floor(bodyH * 0.5)));

	if (topSplit) {
		const halfW = Math.floor(w * 0.48);
		const bInner = drawBoxSection(canvas, 0, top, halfW, upperH, "Bili 与 Pi 压缩开销", palette);
		const biliLines = [
			`纯工具压缩 ${bili.toolOnlyTurns} 次 · 混合 ${bili.toolMixedTurns} 次 · 新建块 ${bili.blocksCreated}`,
			`自动折叠 ${bili.autoFoldTurns} 次 · ACP 标记 ${bili.acpMarkerTurns} 次 · fold 后首轮 ${bili.postFoldTurns}`,
			`Bili 工具直耗 ${fmtUsd(bili.totalToolTaxCost)} · 折叠后重写 ${fmtTok(bili.totalPostFoldCacheWrite)} (${fmtUsd(bili.totalPostFoldCost)})`,
			`折叠平均降 Prompt: ${bili.avgPromptDrop !== undefined ? `-${fmtTok(bili.avgPromptDrop)} tok` : "-"}`,
			`Pi 原生压缩+分支摘要: ${fmtUsd(snapshot.traceSummary.costSplit.piCompact.cost)} (${snapshot.traceSummary.costSplit.piCompact.count} 次)`,
		];
		for (let i = 0; i < bInner.ih && i < biliLines.length; i++) {
			canvas.drawText(bInner.ix, bInner.iy + i, biliLines[i]!, palette.style("text"), bInner.iw, true, palette.ascii);
		}

		const cInner = drawBoxSection(canvas, halfW, top, w - halfW, upperH, "Cache Miss 归因分布", palette);
		const causeKeys: CacheMissCause[] = ["ttlExpired", "stewardReanchor", "postCompression", "coldStart", "other"];
		for (let i = 0; i < cInner.ih && i < causeKeys.length; i++) {
			const key = causeKeys[i]!;
			const b = cacheHealth.causes[key];
			const line = `${causeLabel(key)}  ${b.count}次  miss ${fmtTok(b.missedTokens)}  cw ${fmtTok(b.cacheWriteTokens)}  ${fmtUsd(b.cost)}`;
			canvas.drawText(cInner.ix, cInner.iy + i, line, b.count > 0 ? palette.style("warning") : palette.style("dim"), cInner.iw, true, palette.ascii);
		}
	} else {
		const cInner = drawBoxSection(canvas, 0, top, w, upperH, "压缩税与 Cache Miss 归因", palette);
		const compactLines = [
			`Bili: 工具 ${bili.toolOnlyTurns + bili.toolMixedTurns} 次 (${fmtUsd(bili.totalToolTaxCost)}) · 自动折叠 ${bili.autoFoldTurns} · fold 后 ${bili.postFoldTurns} (${fmtUsd(bili.totalPostFoldCost)})`,
			`Cache Miss: TTL=${cacheHealth.causes.ttlExpired.count} · 重锚=${cacheHealth.causes.stewardReanchor.count} · 压缩=${cacheHealth.causes.postCompression.count} · 冷启=${cacheHealth.causes.coldStart.count} · 其它=${cacheHealth.causes.other.count}`,
		];
		for (let i = 0; i < cInner.ih && i < compactLines.length; i++) {
			canvas.drawText(cInner.ix, cInner.iy + i, compactLines[i]!, palette.style("text"), cInner.iw, true, palette.ascii);
		}
	}

	const lowerY = top + upperH;
	const lowerH = top + bodyH - lowerY;
	if (lowerH < 3) {
		state.scrollLimit = 0;
		return;
	}
	const misses = cacheHealth.topMisses;
	const mInner = drawBoxSection(canvas, 0, lowerY, w, lowerH, `高代价缓存未命中 / 重写事件 (${misses.length})`, palette);
	if (misses.length === 0) {
		state.scrollLimit = 0;
		canvas.drawText(mInner.ix, mInner.iy, "尚无高代价 Cache Miss / Cache Write 事件", palette.style("dim"), mInner.iw, true, palette.ascii);
		return;
	}
	const start = Math.max(0, Math.min(state.scroll, Math.max(0, misses.length - mInner.ih)));
	state.scroll = start;
	state.scrollLimit = Math.max(0, misses.length - mInner.ih);
	for (let i = 0; i < mInner.ih && start + i < misses.length; i++) {
		const ev = misses[start + i]!;
		const ry = mInner.iy + i;
		const time = formatClock(ev.ts, true);
		const who = fitAgentLabel({ name: ev.agentName, codename: ev.codename, isBoss: ev.agentName === "boss" }, 16, palette.ascii);
		const idle = ev.idleMs !== undefined ? ` idle ${(ev.idleMs / 1000).toFixed(0)}s` : "";
		canvas.drawText(mInner.ix, ry, time, palette.style("dim"), 8, false, palette.ascii);
		canvas.drawText(mInner.ix + 10, ry, who, palette.style("text"), 16, false, palette.ascii);
		const tail = `${causeLabel(ev.cause)}  miss ${fmtTok(ev.missedTokens)}  cw ${fmtTok(ev.cacheWrite)}${idle}  ${fmtUsd(ev.cost)}  [${formatTriggerKey(ev.triggerKey, lookup)}]`;
		canvas.drawText(mInner.ix + 28, ry, tail, palette.style("text"), Math.max(0, mInner.iw - 28), true, palette.ascii);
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
): void {
	const w = canvas.width;
	const turns = snapshot.recentTurns;
	const inner = drawBoxSection(
		canvas,
		0,
		top,
		w,
		bodyH,
		`最近回合流水 (${turns.length})`,
		palette,
		turns.length > 0 ? `[${Math.min(state.cursor + 1, turns.length)}/${turns.length}] Enter 看完整归因` : undefined,
	);
	if (turns.length === 0) {
		canvas.drawText(inner.ix, inner.iy, "尚无回合级追踪流水（请先运行一次任务，默认落盘到 .pi/steward/logs/token-trace.jsonl）", palette.style("dim"), inner.iw, true, palette.ascii);
		return;
	}

	const listRows = Math.max(1, inner.ih);
	const cursor = Math.max(0, Math.min(state.cursor, turns.length - 1));
	const start = Math.max(0, Math.min(state.scroll, Math.max(0, turns.length - listRows)));
	const adjStart = cursor < start ? cursor : cursor >= start + listRows ? cursor - listRows + 1 : start;

	for (let i = 0; i < listRows && adjStart + i < turns.length; i++) {
		const idx = adjStart + i;
		const r = turns[idx]!;
		const ry = inner.iy + i;
		const selected = idx === cursor;
		if (selected) {
			canvas.fillRect(inner.ix, ry, inner.iw, 1, " ", palette.style("accent", { inverse: true }));
			canvas.setCell(inner.ix, ry, palette.ascii ? ">" : "▸", palette.style("accent", { bold: true, inverse: true }));
		}
		const time = formatClock(r.ts, true);
		const whoRaw = r.agent.name === "boss" ? "boss" : r.agent.codename;
		const who = clipByWidth(whoRaw, 10, palette.ascii);
		const kindTag = r.kind === "turn" ? triggerLabel(r.trigger, lookup) : `[${r.kind}]`;
		const tools = r.action.toolCalls.length > 0
			? r.action.toolCalls.map((tc) => (tc.target ? `${tc.name}→${clipByWidth(displayMemberRef(tc.target, lookup), 10, palette.ascii)}` : tc.name)).join(",")
			: `文本${r.action.textChars}字`;
		const comp = compressionBadge(r.compression);
		const cacheInfo = `hit ${fmtRate(cacheHitRate(r.usage))}`;
		const st = selected
			? palette.style("accent", { bold: true, inverse: true })
			: r.compression.kind !== "none" || r.compression.postFoldTurn
				? palette.style("warning")
				: r.trigger.isError || r.isRetry
					? palette.style("error")
					: palette.style("text");
		if (inner.iw >= 90) {
			const rowX = inner.ix + 2;
			const rowW = inner.iw - 2;
			const whoW = inner.iw >= 116 ? 12 : 10;
			const kindW = inner.iw >= 116 ? 18 : 14;
			const metricsStr = `out ${fmtTok(r.usage.output)}  ${cacheInfo}  ${formatDuration(r.durationMs)}  ${fmtUsd(r.usage.cost)}${comp ? ` ${comp}` : ""}`;
			const metricsW = Math.min(Math.max(38, Math.floor(rowW * 0.42)), visibleWidth(metricsStr));
			canvas.drawText(rowX, ry, time, st, 8, false, palette.ascii);
			canvas.drawText(rowX + 10, ry, clipByWidth(whoRaw, whoW, palette.ascii), st, whoW, false, palette.ascii);
			canvas.drawText(rowX + 12 + whoW, ry, kindTag, st, kindW, true, palette.ascii);
			const midX = rowX + 14 + whoW + kindW;
			const midW = Math.max(0, rowX + rowW - metricsW - 2 - midX);
			if (midW > 4) {
				canvas.drawText(midX, ry, tools, st, midW, true, palette.ascii);
			}
			drawRightText(canvas, rowX + rowW - metricsW, ry, metricsW, metricsStr, st, palette.ascii);
		} else {
			const line = `${time} ${who} ${kindTag} · ${tools} · out ${fmtTok(r.usage.output)} · ${fmtUsd(r.usage.cost)} ${comp}`;
			canvas.drawText(inner.ix + 2, ry, line, st, Math.max(0, inner.iw - 2), true, palette.ascii);
		}
	}
}

function buildAgentDetailLines(snapshot: CostSnapshot, agent: CostAgentRow): string[] {
	const lines: string[] = [
		`成员: ${formatAgentWho(agent)}    角色: ${roleLabel(agent.role)}    部门: ${agent.department || "boss 直属"}`,
		`常用模型: ${agent.topModel ?? "-"}    回合数: ${agent.turns}    旁路/压缩记录: ${agent.otherRecords}`,
		`总费用: ${fmtUsd(agent.cost)}    总耗时: ${formatDuration(agent.durationMs)}    均耗: ${agent.avgDurationMs !== undefined ? formatDuration(agent.avgDurationMs) : "-"}`,
		`缓存命中率: ${fmtRate(agent.cacheHitRate)}    重试: ${agent.retries}    错误触发: ${agent.errors}    Bili/折叠回合: ${agent.biliTurns}`,
		"",
		"Token 明细（仅数值摘要）:",
		`  Input (CacheMiss): ${agent.usage.input}`,
		`  Cache Read:        ${agent.usage.cacheRead}`,
		`  Cache Write:       ${agent.usage.cacheWrite}${agent.usage.cacheWrite1h > 0 ? ` (1h: ${agent.usage.cacheWrite1h})` : ""}`,
		`  Output:            ${agent.usage.output}${agent.usage.reasoning > 0 ? ` (reasoning: ${agent.usage.reasoning})` : ""}`,
		`  Total:             ${agent.usage.total}`,
	];
	if (agent.runs !== undefined) {
		lines.push(`任务统计: 共 ${agent.runs} 项（失败 ${agent.failed ?? 0} 项）`);
	}
	const agentTurns = snapshot.allTraces
		.filter((r) => r.agent.name === agent.name)
		.sort((a, b) => b.ts - a.ts)
		.slice(0, 15);
	if (agentTurns.length > 0) {
		lines.push("", `最近回合 (${agentTurns.length}):`);
		for (const r of agentTurns) {
			const tools = r.action.toolCalls.map((t) => t.name).join(",") || `text:${r.action.textChars}`;
			lines.push(
				`  ${formatClock(r.ts, true)}  ${triggerLabel(r.trigger)}  [${tools}]  out ${fmtTok(r.usage.output)}  miss ${fmtTok(r.usage.input)}  ${fmtUsd(r.usage.cost)} ${compressionBadge(r.compression)}`,
			);
		}
	}
	return lines;
}

function buildTurnDetailLines(r: TokenTraceRecord): string[] {
	const lines: string[] = [
		`时间: ${formatClock(r.ts, true)}    类型: ${r.kind}    turnIndex: ${r.turnIndex ?? "-"}    任务ID: ${r.taskId ?? "-"}`,
		`Agent: ${r.agent.codename}(${r.agent.name}) · ${roleLabel(r.agent.role)} · 部门: ${r.agent.department || "直属"}`,
		`模型: ${r.model?.provider ? `${r.model.provider}/` : ""}${r.model?.id ?? "-"}    thinking: ${r.model?.thinkingLevel ?? "-"}    stop: ${r.action.stopReason ?? "-"}`,
		`耗时: ${formatDuration(r.durationMs)}    TTFT: ${r.ttftMs !== undefined ? `${Math.round(r.ttftMs)}ms` : "-"}    重试: ${r.isRetry ? "是" : "否"}`,
		"",
		"唤醒与输入特征（M13 脱敏摘要）:",
		`  trigger: ${triggerLabel(r.trigger)}    error: ${r.trigger.isError ? "是" : "否"}    上一工具结果长度: ${r.trigger.prevToolResultChars ?? 0} 字符`,
		`  输出长度: 正文 ${r.action.textChars} 字 / 思考 ${r.action.thinkingChars} 字`,
	];
	if (r.action.toolCalls.length > 0) {
		lines.push("  工具调用:");
		for (const tc of r.action.toolCalls) {
			const extra = [tc.target ? `-> ${tc.target}` : "", tc.reportKind ? `kind=${tc.reportKind}` : "", tc.taskId ? `task=${tc.taskId}` : ""]
				.filter(Boolean)
				.join(" ");
			lines.push(`    - ${tc.name} (args ${tc.argsChars} 字符) ${extra}`.trimEnd());
		}
	}
	lines.push(
		"",
		"Token 与费用分解:",
		`  input=${r.usage.input}  cacheRead=${r.usage.cacheRead}  cacheWrite=${r.usage.cacheWrite}  output=${r.usage.output}  total=${r.usage.total}`,
		`  总费用=${fmtUsd(r.usage.cost)}${r.usage.costBreakdown ? `  [in ${fmtUsd(r.usage.costBreakdown.input)} · out ${fmtUsd(r.usage.costBreakdown.output)} · cr ${fmtUsd(r.usage.costBreakdown.cacheRead)} · cw ${fmtUsd(r.usage.costBreakdown.cacheWrite)}]` : ""}`,
		"",
		"缓存与压缩上下文:",
		`  prevPrompt=${r.cache?.prevPromptTokens ?? "-"}  delta=${r.cache?.promptDelta ?? "-"}  idleMs=${r.cache?.idleMs ?? "-"}  reanchored=${r.cache?.stewardReanchored ? "是" : "否"}`,
		`  compression=${r.compression.kind}  postFoldTurn=${r.compression.postFoldTurn ? "是" : "否"}  blocksCreated=${r.compression.blocksCreated ?? "-"}  outcome=${r.compression.outcome ?? "-"}`,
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
): void {
	const w = canvas.width;
	const rows = snapshot.goalRows;
	const { ix, iy, iw, ih } = drawBoxSection(
		canvas,
		0,
		top,
		w,
		height,
		`按大目标归因任务树 (${snapshot.goalRootCount} 目标 · ${rows.length} 项)`,
		palette,
		rows.length > 0 ? `[${Math.min(state.cursor + 1, rows.length)}/${rows.length}] Enter 看详情` : undefined,
	);
	if (rows.length === 0) {
		canvas.drawText(ix, iy, "暂无可归因的任务树记录（立项或派活后将按根目标自动汇总）。", palette.style("muted"), iw, true, palette.ascii);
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
		const liveTag = row.isLive ? "[在途] " : "";
		x += canvas.drawText(x, y, `${liveTag}${vis.icon} `, vis.style, maxX - x, false, palette.ascii);

		const titleStyle = selected
			? palette.style("accent", { bold: true, inverse: true })
			: row.depth === 0
				? palette.style("text", { bold: true })
				: palette.style("text");
		const ownerPart = `(${row.targetLabel})`;
		const statText =
			row.depth === 0 && row.treeTasks > 1
				? `[${row.treeDone}/${row.treeTasks}完工${row.treeLive > 0 ? ` · ${row.treeLive}在途` : ""}] ${formatDuration(row.treeDurationMs)} · ${fmtTok(row.treeTokens)} · ${fmtUsd(row.treeCost)}`
				: `${formatDuration(row.ownDurationMs)} · ${fmtTok(row.ownTokens)} · ${fmtUsd(row.ownCost)}`;
		const avail = Math.max(0, maxX - x);
		const ownerW = visibleWidth(ownerPart);
		const statW = visibleWidth(statText);
		const tailW = ownerW + 1 + statW;
		const titleBudget =
			avail > tailW + 8
				? avail - tailW - 1
				: Math.max(8, Math.min(avail, Math.floor(avail * 0.5)));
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

function buildGoalDetailLines(row: CostGoalRow): string[] {
	const lines: string[] = [
		`标题: ${row.title}    工单: ${row.taskId}`,
		`归属: 根目标 ${row.rootTaskId}${row.parentTaskId ? `    直属上级 ${row.parentTaskId}` : "（自身为根目标）"}`,
		`负责人: ${row.targetLabel}(${row.target})    部门: ${row.department || "直属"}    状态: ${row.isLive ? `在途(${row.status})` : row.status}`,
		"",
		"自身消耗:",
		`  耗时=${formatDuration(row.ownDurationMs)}    Token=${row.ownTokens}    费用=${fmtUsd(row.ownCost)}`,
		"",
		"整棵子树汇总（含自身及全部后代任务）:",
		`  任务数=${row.treeTasks}（完工 ${row.treeDone} / 在途 ${row.treeLive}）    总耗时=${formatDuration(row.treeDurationMs)}`,
		`  总Token=${row.treeTokens}    总费用=${fmtUsd(row.treeCost)}`,
	];
	if (row.text?.trim()) {
		lines.push("", "任务正文:", ...row.text.trim().split(/\r?\n/).slice(0, 12).map((l) => `  ${l}`));
	}
	if (row.summary?.trim()) {
		lines.push("", "结单摘要:", ...row.summary.trim().split(/\r?\n/).slice(0, 8).map((l) => `  ${l}`));
	}
	return lines;
}

function renderModalLines(
	canvas: Canvas,
	title: string,
	rightTitle: string,
	lines: readonly string[],
	scroll: number,
	palette: ViewPalette,
): { offset: number; max: number } {
	const mw = Math.max(30, Math.min(canvas.width - 4, 128));
	const mh = Math.max(8, Math.min(canvas.height - 2, lines.length + 4));
	const mx = Math.floor((canvas.width - mw) / 2);
	const my = Math.floor((canvas.height - mh) / 2);
	canvas.drawBox(mx, my, mw, mh, palette.style("accent", { bold: true }), {
		kind: borderKind(palette),
		title,
		titleStyle: palette.style("accent", { bold: true }),
		rightTitle,
		rightTitleStyle: palette.style("dim"),
		fill: true,
		ascii: palette.ascii,
	});
	const innerW = mw - 4;
	const innerH = mh - 2;
	const maxOffset = Math.max(0, lines.length - innerH);
	const clamped = Math.max(0, Math.min(scroll, maxOffset));
	for (let i = 0; i < innerH && clamped + i < lines.length; i++) {
		const text = lines[clamped + i]!;
		canvas.drawText(mx + 2, my + 1 + i, text, palette.style("text"), innerW, true, palette.ascii);
	}
	// 返回钳回的偏移与上限，供调用方回写 state：输入侧按上限钳制，渲染侧不丢副本。
	return { offset: clamped, max: maxOffset };
}

export function renderCostView(
	snapshot: CostSnapshot,
	state: CostViewState,
	width: number,
	height: number,
	palette: ViewPalette,
	sortedAgents: readonly CostAgentRow[] = snapshot.agents,
): string[] {
	const w = Math.max(20, Math.floor(width));
	const h = Math.max(10, Math.floor(height));
	const canvas = new Canvas(w, h);

	renderChrome(canvas, snapshot, state, palette);

	const bodyTop = 3;
	const bodyH = Math.max(1, h - 4);
	const nameLookup = buildNameLookup(snapshot);
	switch (state.tab as CostTab) {
		case "overview":
			renderOverviewTab(canvas, snapshot, bodyTop, bodyH, palette);
			break;
		case "agents":
			renderAgentsTab(canvas, snapshot, state, bodyTop, bodyH, palette, sortedAgents);
			break;
		case "tools":
			renderToolsTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup);
			break;
		case "cache":
			renderCacheTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup);
			break;
		case "turns":
			renderTurnsTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup);
			break;
		case "goals":
			renderGoalsTab(canvas, snapshot, state, bodyTop, bodyH, palette);
			break;
	}

	if (state.detailKind === "agent" && state.detailId) {
		const target = sortedAgents.find((a) => a.name === state.detailId);
		if (target) {
			const modal = renderModalLines(
				canvas,
				`成员详情 · ${formatAgentWho(target)}`,
				"↑↓ 滚动 · Esc 返回",
				buildAgentDetailLines(snapshot, target),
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
				`回合详情 · ${target.agent.codename}(${target.agent.name})`,
				"↑↓ 滚动 · Esc 返回",
				buildTurnDetailLines(target),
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
				`目标任务详情 · ${target.title}`,
				"↑↓ 滚动 · Esc 返回",
				buildGoalDetailLines(target),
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
			"Cost 分析窗口快捷键",
			"按任意关闭键退出帮助",
			[
				"1 / 2 / 3 / 4 / 5 / 6  切换 总览 / 成员 / 工具 / 缓存 / 流水 / 目标树",
				"Tab / Shift+Tab        循环切换标签页（← / → 同效）",
				"↑ / ↓ / j / k          移动列表光标或滚动当前面板",
				"PgUp / PgDn            快速翻页（每次 6 行）",
				"Enter                  在「成员 / 流水 / 目标树」打开详细归因弹窗",
				"s                      循环切换成员排序（费用 / 输出 / 总Token / 缓存命中 / 回合数）",
				"r                      手动立即重新读取并刷新追踪快照",
				"h / ?                  打开/关闭本快捷键说明",
				"Esc                    关闭详情或帮助弹窗；在主页面则退出窗口",
				"q / Ctrl+C             直接关闭成本分析窗口",
				"",
				"命令行补充: `/steward cost goals --plain` 输出目标树纯文本；`pnpm analyze:tokens` 离线分析",
			],
			0,
			palette,
		);
	}

	return canvas.toLines();
}
