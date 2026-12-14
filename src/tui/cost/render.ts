import { visibleWidth } from "@earendil-works/pi-tui";
import { type BilingualText, pickLang, type StewardLanguage } from "../../i18n/index.js";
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

/** Compact `{en, zh}` literal helper: every human-visible string is resolved through `pickLang(lang, ...)` to the active language. */
export function bi(en: string, zh: string): BilingualText {
	return { en, zh };
}

/** boss display codename: `zh` keeps the Chinese label, `en` shows `front desk` (member codenames are real data and are never translated). */
const BOSS_CODENAME = bi("front desk", "前台");

/** Pad to display columns: `padEnd` counts code points, so CJK text would count as 1 column; align by `visibleWidth` instead. */
function padCols(text: string, cols: number): string {
	const gap = cols - visibleWidth(text);
	return gap > 0 ? text + " ".repeat(gap) : text;
}

export function formatAgentWho(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	lang: StewardLanguage = "en",
): string {
	return row.isBoss ? `boss(${pickLang(lang, BOSS_CODENAME)})` : `${row.codename}(${row.name})`;
}

/** List/ranking display name: boss keeps its codename tag, members show the bare name (English IDs hidden). */
export function formatAgentLabel(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	lang: StewardLanguage = "en",
): string {
	return row.isBoss ? `boss(${pickLang(lang, BOSS_CODENAME)})` : row.codename || row.name;
}

/** Safely truncate a single line to terminal display columns (strip control chars first, then accumulate grapheme widths). */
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

/** Keep the `(name)` tag inside the width limit and truncate only over-long codenames, so rows stay aligned and `\S+\(\S+\)` stays matchable. */
export function fitAgentWho(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	maxCols: number,
	ascii: boolean,
	lang: StewardLanguage = "en",
): string {
	const full = formatAgentWho(row, lang);
	if (maxCols <= 0) return "";
	if (visibleWidth(full) <= maxCols) return full;

	const codename = row.isBoss ? "boss" : row.codename;
	const inner = row.isBoss ? pickLang(lang, BOSS_CODENAME) : row.name;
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

/** Truncate a list display name that only carries a (possibly CJK) codename. */
export function fitAgentLabel(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	maxCols: number,
	ascii: boolean,
	lang: StewardLanguage = "en",
): string {
	const full = formatAgentLabel(row, lang);
	if (maxCols <= 0) return "";
	if (visibleWidth(full) <= maxCols) return full;
	if (row.isBoss && maxCols >= 4) {
		return clipByWidth("boss", maxCols, ascii);
	}
	return clipByWidth(full, maxCols, ascii);
}

function buildNameLookup(snapshot: CostSnapshot, lang: StewardLanguage): Map<string, string> {
	const map = new Map<string, string>([
		["boss", "boss"],
		["system", pickLang(lang, bi("system", "系统"))],
		["user", pickLang(lang, bi("user", "用户"))],
		["dept-up", pickLang(lang, bi("dept head", "部长"))],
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

/** Width-limited model name: when over-wide and provider-prefixed, keep the concrete model name. */
function formatModelText(model: string, maxCols: number, ascii: boolean): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(model) <= maxCols) return model;
	const slash = model.lastIndexOf("/");
	const short = slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
	return clipByWidth(short, maxCols, ascii);
}

/** Bracket model tag: truncate the inner name when over-wide and always keep the closing `]`. */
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

function causeLabel(cause: CacheMissCause, lang: StewardLanguage): string {
	switch (cause) {
		case "ttlExpired":
			return pickLang(lang, bi("TTL expired (>5m)", "TTL 过期 (>5m)"));
		case "stewardReanchor":
			return pickLang(lang, bi("Steward re-anchor", "Steward 重锚"));
		case "postCompression":
			return pickLang(lang, bi("rewritten after compaction", "压缩后重写"));
		case "coldStart":
			return pickLang(lang, bi("cold-start first turn", "冷启动首轮"));
		case "other":
			return pickLang(lang, bi("other misses", "其它未命中"));
	}
}

function triggerLabel(
	trigger: TokenTraceTrigger,
	lookup: ReadonlyMap<string, string> | undefined,
	lang: StewardLanguage,
): string {
	const name = trigger.from ? displayMemberRef(trigger.from, lookup) : "";
	// zh appends the sender as `←name`, en as a trailing ` name`; kinds without a sender ignore both.
	const enTail = name ? ` ${name}` : "";
	const zhTail = name ? `←${name}` : "";
	switch (trigger.kind) {
		case "user":
			return pickLang(lang, bi("user input", "用户输入"));
		case "task_assign":
			return pickLang(lang, bi(`assign${enTail}`, `派活${zhTail}`));
		case "talk":
			return pickLang(lang, bi(`talk${enTail}`, `对话${zhTail}`));
		case "report":
			return pickLang(lang, bi(`report${enTail}`, `上报${zhTail}`));
		case "receipt":
			return pickLang(lang, bi(`receipt${enTail}`, `回执${zhTail}`));
		case "handover":
			return pickLang(lang, bi(`handover${enTail}`, `交接${zhTail}`));
		case "wait_timeout":
			return pickLang(lang, bi("wait timeout", "等待超时"));
		case "tool_result":
			return trigger.isError
				? pickLang(lang, bi(`tool error${enTail}`, `工具报错${zhTail}`))
				: pickLang(lang, bi(`tool result${enTail}`, `工具结果${zhTail}`));
		case "compaction":
			return pickLang(lang, bi("compaction", "会话压缩"));
		case "side":
			return pickLang(lang, bi(`side${enTail}`, `旁路${zhTail}`));
		default:
			return name
				? pickLang(lang, bi(`unknown${enTail}`, `unknown${zhTail}`))
				: pickLang(lang, bi("unknown", "未知"));
	}
}

function compressionBadge(comp: TokenTraceCompression, lang: StewardLanguage): string {
	switch (comp.kind) {
		case "bili_tool_only":
			return pickLang(lang, bi("[bili tool]", "[bili工具]"));
		case "bili_tool_mixed":
			return pickLang(lang, bi("[bili mixed]", "[bili混合]"));
		case "bili_auto_fold":
			return pickLang(lang, bi("[bili fold]", "[bili折叠]"));
		case "bili_acp_marker":
			return "[bili-ACP]";
		case "pi_compact":
			return pickLang(lang, bi("[pi compaction]", "[pi压缩]"));
		case "none":
			return comp.postFoldTurn ? pickLang(lang, bi("[post-fold]", "[fold后]")) : "";
	}
}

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

	// Row 0: title bar plus live global metrics
	const title = w >= 54
		? pickLang(lang, bi(" Steward Cost & Token Analysis ", " Steward 成本与 Token 追踪分析 "))
		: " Steward Cost ";
	const badge = `${fmtUsd(snapshot.totalCost)} · ${fmtTok(snapshot.totalTokens)} tok · cache ${fmtRate(snapshot.overallCacheHitRate)}`;
	const titleStyle = palette.style("accent", { bold: true });
	const badgeStyle = snapshot.totalCost > 0 ? palette.style("warning", { bold: true }) : palette.style("muted");
	const titleW = canvas.drawText(0, 0, title, titleStyle, w, true, palette.ascii);
	const badgeW = visibleWidth(badge);
	if (w - titleW >= 12) {
		const bx = Math.max(titleW + 1, w - badgeW - 1);
		canvas.drawText(bx, 0, badge, badgeStyle, Math.max(0, w - bx - 1), true, palette.ascii);
	}

	// Row 1: tab switch bar — one entry per COST_TABS, and the `1-N` hint range below is derived from its length
	let tx = 1;
	const compact = w < 66;
	for (const tab of COST_TABS) {
		const active = tab.key === state.tab;
		const text = compact
			? ` ${tab.num}${pickLang(lang, tab.shortLabel)} `
			: ` ${tab.num} ${pickLang(lang, tab.label)} `;
		const style = active
			? palette.style("accent", { bold: true, inverse: true })
			: palette.style("muted");
		const written = canvas.drawText(tx, 1, text, style, Math.max(0, w - tx - 1), true, palette.ascii);
		tx += written + 1;
		if (tx >= w - 2) break;
	}
	if (!compact && w - tx >= 18) {
		const traceMark = snapshot.hasTraces
			? pickLang(lang, bi(`${snapshot.traceSummary.totals.records} trace records`, `流水 ${snapshot.traceSummary.totals.records} 条`))
			: pickLang(lang, bi("no trace records", "无 trace 流水"));
		canvas.drawText(w - visibleWidth(traceMark) - 1, 1, traceMark, palette.style("dim"), Math.max(0, w - tx - 1), true, palette.ascii);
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
	} else if (state.tab === "tools" || state.tab === "cache") {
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
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const { totals, costSplit, bili } = snapshot.traceSummary;
	const ms = snapshot.metricsSummary;

	// 1. Top KPI block (wide screens: 4 cards side by side; narrow screens: one compact box)
	let curY = top;
	const kpiH = w >= 88 && bodyH >= 14 ? 4 : bodyH >= 13 ? 3 : 2;
	if (w >= 88 && kpiH === 4) {
		const cardW = Math.floor(w / 4);
		const cards: Array<{ title: string; main: string; mainStyle: CellStyle; sub: string }> = [
			{
				title: pickLang(lang, bi("Total cost", "累计费用")),
				main: fmtUsd(snapshot.totalCost),
				mainStyle: palette.style("warning", { bold: true }),
				sub: totals.cost > 0 && totals.costBreakdown.output + totals.costBreakdown.input > 0
					? `out ${fmtUsd(totals.costBreakdown.output)} · cw ${fmtUsd(totals.costBreakdown.cacheWrite)}`
					: pickLang(
						lang,
						bi(
							`avg ${ms.avgDurationMs !== undefined ? formatDuration(ms.avgDurationMs) : "-"}`,
							`均耗 ${ms.avgDurationMs !== undefined ? formatDuration(ms.avgDurationMs) : "-"}`,
						),
					),
			},
			{
				title: pickLang(lang, bi("Total tokens", "Token 总量")),
				main: `${fmtTok(snapshot.totalTokens)} tok`,
				mainStyle: palette.style("text", { bold: true }),
				sub: `out ${fmtTok(snapshot.totalUsage.output)} · cr ${fmtTok(snapshot.totalUsage.cacheRead)}`,
			},
			{
				title: pickLang(lang, bi("Cache efficiency", "缓存效率")),
				main: pickLang(lang, bi(`hit ${fmtRate(snapshot.overallCacheHitRate)}`, `命中 ${fmtRate(snapshot.overallCacheHitRate)}`)),
				mainStyle: palette.style(
					(snapshot.overallCacheHitRate ?? 0) >= 0.7 ? "success" : "warning",
					{ bold: true },
				),
				sub: pickLang(
					lang,
					bi(
						`miss ${fmtTok(snapshot.totalUsage.input)} · write ${fmtTok(snapshot.totalUsage.cacheWrite)}`,
						`miss ${fmtTok(snapshot.totalUsage.input)} · 写 ${fmtTok(snapshot.totalUsage.cacheWrite)}`,
					),
				),
			},
			{
				title: pickLang(lang, bi("Tasks & compaction", "任务与压缩")),
				main: ms.totalTasks > 0
					? pickLang(
							lang,
							bi(
								`${ms.doneTasks}/${ms.totalTasks} tasks (${ms.successRate !== undefined ? `${(ms.successRate * 100).toFixed(0)}%` : "-"})`,
								`${ms.doneTasks}/${ms.totalTasks} 任务 (${ms.successRate !== undefined ? `${(ms.successRate * 100).toFixed(0)}%` : "-"})`,
							),
						)
					: pickLang(lang, bi(`${totals.turns} turns`, `${totals.turns} 回合`)),
				mainStyle: palette.style("accent", { bold: true }),
				sub: pickLang(
					lang,
					bi(
						`bili ${bili.toolOnlyTurns + bili.toolMixedTurns + bili.autoFoldTurns} times · retries ${totals.retries}`,
						`bili ${bili.toolOnlyTurns + bili.toolMixedTurns + bili.autoFoldTurns} 次 · 重试 ${totals.retries}`,
					),
				),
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
		const inner = drawBoxSection(canvas, 0, curY, w, kpiH, pickLang(lang, bi("Overview metrics", "总览指标")), palette);
		const summaryLine = pickLang(
			lang,
			bi(
				`cost ${fmtUsd(snapshot.totalCost)} · total ${fmtTok(snapshot.totalTokens)} tok (out ${fmtTok(snapshot.totalUsage.output)} / miss ${fmtTok(snapshot.totalUsage.input)}) · cache ${fmtRate(snapshot.overallCacheHitRate)}`,
				`费用 ${fmtUsd(snapshot.totalCost)} · 总计 ${fmtTok(snapshot.totalTokens)} tok (out ${fmtTok(snapshot.totalUsage.output)} / miss ${fmtTok(snapshot.totalUsage.input)}) · cache ${fmtRate(snapshot.overallCacheHitRate)}`,
			),
		);
		if (inner.ih >= 1) {
			canvas.drawText(inner.ix, inner.iy, summaryLine, palette.style("text", { bold: true }), inner.iw, true, palette.ascii);
		}
		curY += kpiH;
	}

	const remH = top + bodyH - curY;
	if (remH < 4) return;

	// 2. Lower half: left column is the token mix and where the money goes, right column is the member usage ranking (stacked vertically on narrow screens so the member-row E2E regex stays intact)
	const sideBySide = w >= 100 && remH >= 8;
	const splitRect = sideBySide
		? { x: 0, y: curY, w: Math.floor(w * 0.48), h: remH }
		: { x: 0, y: curY, w, h: Math.min(8, Math.max(4, Math.floor(remH * 0.45))) };
	const membersRect = sideBySide
		? { x: splitRect.w, y: curY, w: w - splitRect.w, h: remH }
		: { x: 0, y: curY + splitRect.h, w, h: remH - splitRect.h };

	// Left/top: token mix bar + cost split
	const leftInner = drawBoxSection(canvas, splitRect.x, splitRect.y, splitRect.w, splitRect.h, pickLang(lang, bi("Token composition & cost split", "Token 构成与花费拆解")), palette);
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
			const legend = pickLang(
				lang,
				bi(
					`O out ${fmtPct(u.output, u.total)}  I miss ${fmtPct(u.input, u.total)}  W write ${fmtPct(u.cacheWrite, u.total)}  R hit ${fmtPct(u.cacheRead, u.total)}`,
					`O出${fmtPct(u.output, u.total)}  I缺${fmtPct(u.input, u.total)}  W写${fmtPct(u.cacheWrite, u.total)}  R命${fmtPct(u.cacheRead, u.total)}`,
				),
			);
			canvas.drawText(leftInner.ix, ly, legend, palette.style("muted"), leftInner.iw, true, palette.ascii);
			ly += 1;
		}
		if (ly < leftInner.iy + leftInner.ih) {
			if (!snapshot.hasTraces) {
				canvas.drawText(
					leftInner.ix,
					ly,
					pickLang(lang, bi("Note: no turn-level traces yet; showing member & task stats only", "提示：尚无回合级 trace，仅展示成员与任务统计")),
					palette.style("dim"),
					leftInner.iw,
					true,
					palette.ascii,
				);
			} else {
				const splitRows: Array<{ label: string; cost: number; count: number; style: CellStyle }> = [
					{ label: pickLang(lang, bi("Business reasoning", "业务推理")), cost: costSplit.business.cost, count: costSplit.business.count, style: palette.style("success") },
					{ label: pickLang(lang, bi("Bili tool", "Bili工具")), cost: costSplit.biliToolOnly.cost, count: costSplit.biliToolOnly.count, style: palette.style("warning") },
					{ label: pickLang(lang, bi("Bili mixed", "Bili混合")), cost: costSplit.biliToolMixed.cost, count: costSplit.biliToolMixed.count, style: palette.style("warning") },
					{ label: pickLang(lang, bi("Fold rewrite", "折叠重写")), cost: costSplit.biliAutoAndPostFold.cost, count: costSplit.biliAutoAndPostFold.count, style: palette.style("error") },
					{ label: pickLang(lang, bi("Pi compaction", "Pi压缩")), cost: costSplit.piCompact.cost, count: costSplit.piCompact.count, style: palette.style("accent") },
					{ label: pickLang(lang, bi("Tool sidepath", "工具旁路")), cost: costSplit.toolAndSideUsage.cost, count: costSplit.toolAndSideUsage.count, style: palette.style("muted") },
				];
				// Tab column width is calibrated by `visibleWidth`: CJK labels take exactly 10 columns (keeping the original layout) while long English labels expand instead of stealing space from the progress bar.
				const labelW = Math.max(10, ...splitRows.map((item) => visibleWidth(`${item.label} `)));
				const denom = Math.max(totals.cost, 0.000001);
				for (const item of splitRows) {
					if (ly >= leftInner.iy + leftInner.ih) break;
					const barW = Math.max(4, Math.min(12, leftInner.iw - labelW - 18));
					const labelText = `${item.label} `;
					canvas.drawText(leftInner.ix, ly, labelText, palette.style("text"), labelW, false, palette.ascii);
					const bx = leftInner.ix + labelW - 1;
					if (bx + barW + 14 <= leftInner.ix + leftInner.iw) {
						drawMeterBar(canvas, bx, ly, barW, item.cost / denom, item.style, palette.style("dim"), palette.ascii);
						const right = ` ${fmtUsd(item.cost)} (${item.count})`;
						canvas.drawText(bx + barW, ly, right, palette.style("muted"), leftInner.ix + leftInner.iw - bx - barW, true, palette.ascii);
					} else {
						canvas.drawText(bx, ly, `${fmtUsd(item.cost)} (${item.count})`, palette.style("muted"), leftInner.iw - labelW, true, palette.ascii);
					}
					ly += 1;
				}
			}
		}
	}

	// Right/bottom: member usage and cost ranking (keeps `${who} ${total} tok` compatible with the E2E regex `r"\S+\(\S+\)\s+\d+ tok"`)
	if (membersRect.h >= 3) {
		const memInner = drawBoxSection(
			canvas,
			membersRect.x,
			membersRect.y,
			membersRect.w,
			membersRect.h,
				pickLang(lang, bi(`Members & cost (${snapshot.agents.length})`, `成员用量与费用 (${snapshot.agents.length})`)),
				palette,
				snapshot.agents.length > 0 ? pickLang(lang, bi("2 for member detail", "2 切成员明细")) : undefined,
			);
			if (snapshot.agents.length === 0) {
				canvas.drawText(memInner.ix, memInner.iy, pickLang(lang, bi("No member usage data yet", "暂无成员消耗数据")), palette.style("dim"), memInner.iw, true, palette.ascii);
			return;
		}
		const visible = snapshot.agents.slice(0, memInner.ih);
		const maxCost = Math.max(0.000001, ...snapshot.agents.map((a) => a.cost));
		const maxTok = Math.max(1, ...snapshot.agents.map((a) => a.usage.total));

		const tokTexts = visible.map((row) => `${Math.round(row.usage.total)} tok`);
		const costTexts = visible.map((row) => fmtUsd(row.cost));
		const naturalWhoW = Math.max(4, ...visible.map((row) => visibleWidth(formatAgentLabel(row, lang))));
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
			// No longer hard-truncate the model tag at 20 columns; show the full `[provider/model]` on wide screens.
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
			// Keep `member  1100 tok` / `boss(tag)  2200 tok` columns aligned so the progress bar never disappears.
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
	lang: StewardLanguage,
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
		pickLang(
			lang,
			bi(
				`Member details & model split (sort: ${sortKeyLabel(state.sortKey, lang)})`,
				`成员明细与模型分布 (排序: ${sortKeyLabel(state.sortKey, lang)})`,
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
			inputMiss: bi("In-miss", "输入缺"),
			output: bi("Out", "输出"),
			cacheRead: bi("CacheR", "缓存读"),
			cacheWrite: bi("CacheW", "缓存写"),
			hit: bi("Hit", "命中"),
			totalTok: bi("Total tok", "总Tok"),
			cost: bi("Cost", "费用"),
		};
		/**
		  * Column layout: width = max(base width, header `visibleWidth`), 1 space between columns; the `$0.4200` amount column needs at least 8 columns (7 just barely fits).
		  * Base widths follow the CJK header calibration; long English headers (e.g. `In-miss`) expand automatically and are never half-truncated.
		 */
		const layout = (
			base: ReadonlyArray<{ w: number; label: BilingualText }>,
			costMin: number,
		): Array<{ x: number; w: number; label: string }> => {
			const cols: Array<{ x: number; w: number; label: string }> = [];
			let x = inner.ix + 2;
			for (const spec of base) {
				const label = pickLang(lang, spec.label);
				const colW = Math.max(spec.w, visibleWidth(label));
				cols.push({ x, w: colW, label });
				x += colW + 1;
			}
			const costLabel = pickLang(lang, header.cost);
			cols.push({ x, w: Math.max(costMin, visibleWidth(costLabel), inner.iw - (x - inner.ix)), label: costLabel });
			return cols;
		};
		const wideBase = (modelW: number): ReadonlyArray<{ w: number; label: BilingualText }> => [
			{ w: 18, label: header.member },
			{ w: 6, label: header.role },
			{ w: modelW, label: header.model },
			{ w: 6, label: header.turns },
			{ w: 8, label: header.inputMiss },
			{ w: 8, label: header.output },
			{ w: 8, label: header.cacheRead },
			{ w: 8, label: header.cacheWrite },
			{ w: 6, label: header.hit },
		];
		const midBase: ReadonlyArray<{ w: number; label: BilingualText }> = [
			{ w: 17, label: header.member },
			{ w: 6, label: header.role },
			{ w: 6, label: header.turns },
			{ w: 9, label: header.output },
			{ w: 9, label: header.totalTok },
			{ w: 6, label: header.hit },
		];
		const narrowBase: ReadonlyArray<{ w: number; label: BilingualText }> = [
			{ w: 16, label: header.member },
			{ w: 9, label: header.totalTok },
			{ w: 6, label: header.hit },
		];
		// Tier thresholds are calibrated by column width: the wide-row `Cost` column starts at 97 (CJK header) plus the 8-column amount minimum; 96..104 all render the full amount in the mid tier
		// (an earlier hardcoded >=96 made the whole cost column disappear or clip to `$0...`).
		const WIDE_MIN_INNER_W = (() => {
			let x = inner.ix + 2;
			for (const spec of wideBase(18)) x += Math.max(spec.w, visibleWidth(pickLang(lang, spec.label))) + 1;
			return x - inner.ix + 8;
		})();
		const wide = inner.iw >= WIDE_MIN_INNER_W;
		const mid = inner.iw >= 70;
		// Spare wide-screen width goes to the `Model` column first, so model names are not stuck at 18 columns while the cost column is left half-empty at 140+ columns.
		const wideModelW = wide ? 18 + Math.max(0, Math.min(28, inner.iw - (WIDE_MIN_INNER_W + 1))) : 18;
		const cols = wide ? layout(wideBase(wideModelW), 8) : mid ? layout(midBase, 8) : layout(narrowBase, 7);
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
			const nameW = cols[0]!.w;
			const vals = wide
				? [
					fitAgentLabel(row, nameW, palette.ascii, lang),
					roleLabel(row.role, lang),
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
						fitAgentLabel(row, nameW, palette.ascii, lang),
						roleLabel(row.role, lang),
						String(row.turns),
						fmtTok(row.usage.output),
						fmtTok(row.usage.total),
						fmtRate(row.cacheHitRate),
						fmtUsd(row.cost),
					]
					: [
						fitAgentLabel(row, nameW, palette.ascii, lang),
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
		const roleInner = drawBoxSection(canvas, 0, y, halfW, bottomRoleH, pickLang(lang, bi("By role", "按角色汇总")), palette);
		const roles = snapshot.traceSummary.byRole;
		for (let i = 0; i < roleInner.ih && i < roles.length; i++) {
			const r = roles[i]!;
			const line = pickLang(
				lang,
				bi(
					`${padCols(roleLabel(r.role, lang), 6)} ${r.agents} agents · ${r.turns} turns · out ${fmtTok(r.usage.output)} · ${fmtUsd(r.cost)} · cache ${fmtRate(r.cacheHitRate)}`,
					`${padCols(roleLabel(r.role, lang), 6)} ${r.agents}人 · ${r.turns}轮 · out ${fmtTok(r.usage.output)} · ${fmtUsd(r.cost)} · cache ${fmtRate(r.cacheHitRate)}`,
				),
			);
			canvas.drawText(roleInner.ix, roleInner.iy + i, line, palette.style("text"), roleInner.iw, true, palette.ascii);
		}
		if (w >= 88) {
			const modelInner = drawBoxSection(canvas, halfW, y, w - halfW, bottomRoleH, pickLang(lang, bi("By model", "按模型汇总")), palette);
			const models = snapshot.traceSummary.byModel;
			for (let i = 0; i < modelInner.ih && i < models.length; i++) {
				const m = models[i]!;
				const line = pickLang(
					lang,
					bi(
						`${m.model}  ${m.turns} turns  avg${m.avgDurationMs !== undefined ? formatDuration(m.avgDurationMs) : "-"}  ${fmtUsd(m.cost)}  ${fmtRate(m.cacheHitRate)}`,
						`${m.model}  ${m.turns}轮  均${m.avgDurationMs !== undefined ? formatDuration(m.avgDurationMs) : "-"}  ${fmtUsd(m.cost)}  ${fmtRate(m.cacheHitRate)}`,
					),
				);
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
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const { byTool, byEdge, byTrigger } = snapshot.traceSummary;
	if (!snapshot.hasTraces) {
		state.scrollLimit = 0;
		const inner = drawBoxSection(canvas, 0, top, w, bodyH, pickLang(lang, bi("Tools, comm topology & trigger sources", "工具、沟通拓扑与唤醒来源")), palette);
		canvas.drawText(
			inner.ix,
			inner.iy,
			pickLang(
				lang,
				bi(
					"No turn-level traces yet (needs .pi/steward/logs/token-trace.jsonl); tool output & comm edges are summarized from traces only.",
					"暂无回合级追踪记录（需 .pi/steward/logs/token-trace.jsonl），仅支持通过 trace 统计工具输出与沟通边。",
				),
			),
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

		const tInner = drawBoxSection(canvas, 0, top, leftW, bodyH, pickLang(lang, bi(`Top tool output cost (${byTool.length})`, `热门工具输出消耗 (${byTool.length})`)), palette, pickLang(lang, bi("by cost", "按费用排序")));
		const startT = Math.max(0, Math.min(state.scroll, Math.max(0, byTool.length - tInner.ih)));
		state.scroll = startT;
		state.scrollLimit = Math.max(0, byTool.length - tInner.ih);
		for (let i = 0; i < tInner.ih && startT + i < byTool.length; i++) {
			const t = byTool[startT + i]!;
			const line = pickLang(
				lang,
				bi(
					`${t.tool}  ${t.calls} calls  avg out ${fmtTok(t.avgOutputTokens)}  avg args ${fmtTok(t.avgArgsChars)}ch  ${fmtUsd(t.cost)}`,
					`${t.tool}  ${t.calls}次  均out ${fmtTok(t.avgOutputTokens)}  均参 ${fmtTok(t.avgArgsChars)}ch  ${fmtUsd(t.cost)}`,
				),
			);
			canvas.drawText(tInner.ix, tInner.iy + i, line, i === 0 && startT === 0 ? palette.style("warning") : palette.style("text"), tInner.iw, true, palette.ascii);
		}
		if (byTool.length === 0) {
			canvas.drawText(tInner.ix, tInner.iy, pickLang(lang, bi("No tool calls recorded", "无工具调用记录")), palette.style("dim"), tInner.iw, true, palette.ascii);
		}

		const eInner = drawBoxSection(canvas, leftW, top, rightW, edgeH, pickLang(lang, bi(`Member comm edges From → To (${byEdge.length})`, `成员沟通边 From → To (${byEdge.length})`)), palette);
		const edgeNameCap = Math.max(10, Math.min(24, Math.floor((eInner.iw - 34) / 2)));
		for (let i = 0; i < eInner.ih && i < byEdge.length; i++) {
			const e = byEdge[i]!;
			const from = clipByWidth(e.fromLabel, edgeNameCap, palette.ascii);
			const to = clipByWidth(displayMemberRef(e.to, lookup), edgeNameCap, palette.ascii);
			const line = pickLang(
				lang,
				bi(
					`${from} -> ${to} [${e.kind}]  ${e.count} msgs  avg ${Math.round(e.avgChars)} chars  ${fmtUsd(e.cost)}`,
					`${from} -> ${to} [${e.kind}]  ${e.count}次  均${Math.round(e.avgChars)}字  ${fmtUsd(e.cost)}`,
				),
			);
			canvas.drawText(eInner.ix, eInner.iy + i, line, palette.style("text"), eInner.iw, true, palette.ascii);
		}
		if (byEdge.length === 0) {
			canvas.drawText(eInner.ix, eInner.iy, pickLang(lang, bi("No collaboration edges (talk/report/finish_task)", "无协作消息边 (talk/report/finish_task)")), palette.style("dim"), eInner.iw, true, palette.ascii);
		}

		const gInner = drawBoxSection(canvas, leftW, top + edgeH, rightW, trigH, pickLang(lang, bi(`Trigger attribution (${byTrigger.length})`, `唤醒来源归因 Trigger (${byTrigger.length})`)), palette);
		for (let i = 0; i < gInner.ih && i < byTrigger.length; i++) {
			const g = byTrigger[i]!;
			const err = g.errors > 0 ? pickLang(lang, bi(` err${g.errors}`, ` 错${g.errors}`)) : "";
			const line = pickLang(
				lang,
				bi(
					`${formatTriggerKey(g.triggerKey, lookup)}  ${g.turns} turns${err}  in ${fmtTok(g.usage.input)}  out ${fmtTok(g.usage.output)}  ${fmtUsd(g.cost)}`,
					`${formatTriggerKey(g.triggerKey, lookup)}  ${g.turns}轮${err}  in ${fmtTok(g.usage.input)}  out ${fmtTok(g.usage.output)}  ${fmtUsd(g.cost)}`,
				),
			);
			canvas.drawText(gInner.ix, gInner.iy + i, line, g.errors > 0 ? palette.style("warning") : palette.style("text"), gInner.iw, true, palette.ascii);
		}
		return;
	}

	// Narrow screens merge everything into one scrollable container
	const inner = drawBoxSection(canvas, 0, top, w, bodyH, pickLang(lang, bi("Top tools / comm edges / trigger sources", "热门工具 / 沟通边 / 唤醒来源")), palette);
	const lines: Array<{ text: string; style: CellStyle }> = [];
	lines.push({ text: pickLang(lang, bi(`── Tool cost Top (${byTool.length}) ──`, `── 工具消耗 Top (${byTool.length}) ──`)), style: palette.style("accent", { bold: true }) });
	for (const t of byTool.slice(0, 12)) {
		lines.push({
			text: pickLang(
				lang,
				bi(
					`  ${t.tool} · ${t.calls} calls · avg out ${fmtTok(t.avgOutputTokens)} · ${fmtUsd(t.cost)}`,
					`  ${t.tool} · ${t.calls}次 · 均out ${fmtTok(t.avgOutputTokens)} · ${fmtUsd(t.cost)}`,
				),
			),
			style: palette.style("text"),
		});
	}
	lines.push({ text: pickLang(lang, bi(`── Comm edges Top (${byEdge.length}) ──`, `── 沟通边 Top (${byEdge.length}) ──`)), style: palette.style("accent", { bold: true }) });
	const narrowEdgeNameCap = Math.max(10, Math.min(24, Math.floor((inner.iw - 28) / 2)));
	for (const e of byEdge.slice(0, 10)) {
		const from = clipByWidth(e.fromLabel, narrowEdgeNameCap, palette.ascii);
		const to = clipByWidth(displayMemberRef(e.to, lookup), narrowEdgeNameCap, palette.ascii);
		lines.push({
			text: pickLang(
				lang,
				bi(
					`  ${from} -> ${to} [${e.kind}] · ${e.count} msgs · ${fmtUsd(e.cost)}`,
					`  ${from} -> ${to} [${e.kind}] · ${e.count}次 · ${fmtUsd(e.cost)}`,
				),
			),
			style: palette.style("text"),
		});
	}
	lines.push({ text: pickLang(lang, bi(`── Wake sources Top (${byTrigger.length}) ──`, `── 唤醒来源 Top (${byTrigger.length}) ──`)), style: palette.style("accent", { bold: true }) });
	for (const g of byTrigger.slice(0, 10)) {
		lines.push({
			text: pickLang(
				lang,
				bi(
					`  ${formatTriggerKey(g.triggerKey, lookup)} · ${g.turns} turns · out ${fmtTok(g.usage.output)} · ${fmtUsd(g.cost)}`,
					`  ${formatTriggerKey(g.triggerKey, lookup)} · ${g.turns}轮 · out ${fmtTok(g.usage.output)} · ${fmtUsd(g.cost)}`,
				),
			),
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
	lang: StewardLanguage,
): void {
	const w = canvas.width;
	const { bili, cacheHealth } = snapshot.traceSummary;
	const topSplit = w >= 92 && bodyH >= 12;
	const upperH = topSplit ? Math.min(8, Math.max(6, Math.floor(bodyH * 0.45))) : Math.min(7, Math.max(4, Math.floor(bodyH * 0.5)));

	if (topSplit) {
		const halfW = Math.floor(w * 0.48);
		const bInner = drawBoxSection(canvas, 0, top, halfW, upperH, pickLang(lang, bi("Bili & Pi compaction overhead", "Bili 与 Pi 压缩开销")), palette);
		const biliLines = [
			pickLang(
				lang,
				bi(
					`tool-only folds ${bili.toolOnlyTurns} · mixed ${bili.toolMixedTurns} · blocks created ${bili.blocksCreated}`,
					`纯工具压缩 ${bili.toolOnlyTurns} 次 · 混合 ${bili.toolMixedTurns} 次 · 新建块 ${bili.blocksCreated}`,
				),
			),
			pickLang(
				lang,
				bi(
					`auto folds ${bili.autoFoldTurns} · ACP marks ${bili.acpMarkerTurns} · post-fold first turns ${bili.postFoldTurns}`,
					`自动折叠 ${bili.autoFoldTurns} 次 · ACP 标记 ${bili.acpMarkerTurns} 次 · fold 后首轮 ${bili.postFoldTurns}`,
				),
			),
			pickLang(
				lang,
				bi(
					`Bili tool cost ${fmtUsd(bili.totalToolTaxCost)} · post-fold rewrite ${fmtTok(bili.totalPostFoldCacheWrite)} (${fmtUsd(bili.totalPostFoldCost)})`,
					`Bili 工具直耗 ${fmtUsd(bili.totalToolTaxCost)} · 折叠后重写 ${fmtTok(bili.totalPostFoldCacheWrite)} (${fmtUsd(bili.totalPostFoldCost)})`,
				),
			),
			pickLang(
				lang,
				bi(
					`Avg prompt drop after fold: ${bili.avgPromptDrop !== undefined ? `-${fmtTok(bili.avgPromptDrop)} tok` : "-"}`,
					`折叠平均降 Prompt: ${bili.avgPromptDrop !== undefined ? `-${fmtTok(bili.avgPromptDrop)} tok` : "-"}`,
				),
			),
			pickLang(
				lang,
				bi(
					`Pi native compaction + branch summary: ${fmtUsd(snapshot.traceSummary.costSplit.piCompact.cost)} (${snapshot.traceSummary.costSplit.piCompact.count} times)`,
					`Pi 原生压缩+分支摘要: ${fmtUsd(snapshot.traceSummary.costSplit.piCompact.cost)} (${snapshot.traceSummary.costSplit.piCompact.count} 次)`,
				),
			),
		];
		for (let i = 0; i < bInner.ih && i < biliLines.length; i++) {
			canvas.drawText(bInner.ix, bInner.iy + i, biliLines[i]!, palette.style("text"), bInner.iw, true, palette.ascii);
		}

		const cInner = drawBoxSection(canvas, halfW, top, w - halfW, upperH, pickLang(lang, bi("Cache Miss attribution", "Cache Miss 归因分布")), palette);
		const causeKeys: CacheMissCause[] = ["ttlExpired", "stewardReanchor", "postCompression", "coldStart", "other"];
		for (let i = 0; i < cInner.ih && i < causeKeys.length; i++) {
			const key = causeKeys[i]!;
			const b = cacheHealth.causes[key];
			const line = pickLang(
				lang,
				bi(
					`${causeLabel(key, lang)}  ${b.count} times  miss ${fmtTok(b.missedTokens)}  cw ${fmtTok(b.cacheWriteTokens)}  ${fmtUsd(b.cost)}`,
					`${causeLabel(key, lang)}  ${b.count}次  miss ${fmtTok(b.missedTokens)}  cw ${fmtTok(b.cacheWriteTokens)}  ${fmtUsd(b.cost)}`,
				),
			);
			canvas.drawText(cInner.ix, cInner.iy + i, line, b.count > 0 ? palette.style("warning") : palette.style("dim"), cInner.iw, true, palette.ascii);
		}
	} else {
		const cInner = drawBoxSection(canvas, 0, top, w, upperH, pickLang(lang, bi("Compaction tax & cache miss attribution", "压缩税与 Cache Miss 归因")), palette);
		const compactLines = [
			pickLang(
				lang,
				bi(
					`Bili: tool ${bili.toolOnlyTurns + bili.toolMixedTurns} times (${fmtUsd(bili.totalToolTaxCost)}) · auto fold ${bili.autoFoldTurns} · post-fold ${bili.postFoldTurns} (${fmtUsd(bili.totalPostFoldCost)})`,
					`Bili: 工具 ${bili.toolOnlyTurns + bili.toolMixedTurns} 次 (${fmtUsd(bili.totalToolTaxCost)}) · 自动折叠 ${bili.autoFoldTurns} · fold 后 ${bili.postFoldTurns} (${fmtUsd(bili.totalPostFoldCost)})`,
				),
			),
			pickLang(
				lang,
				bi(
					`Cache Miss: TTL=${cacheHealth.causes.ttlExpired.count} · reanchor=${cacheHealth.causes.stewardReanchor.count} · compaction=${cacheHealth.causes.postCompression.count} · cold start=${cacheHealth.causes.coldStart.count} · other=${cacheHealth.causes.other.count}`,
					`Cache Miss: TTL=${cacheHealth.causes.ttlExpired.count} · 重锚=${cacheHealth.causes.stewardReanchor.count} · 压缩=${cacheHealth.causes.postCompression.count} · 冷启=${cacheHealth.causes.coldStart.count} · 其它=${cacheHealth.causes.other.count}`,
				),
			),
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
	const mInner = drawBoxSection(canvas, 0, lowerY, w, lowerH, pickLang(lang, bi(`Expensive cache misses / rewrites (${misses.length})`, `高代价缓存未命中 / 重写事件 (${misses.length})`)), palette);
	if (misses.length === 0) {
		state.scrollLimit = 0;
		canvas.drawText(mInner.ix, mInner.iy, pickLang(lang, bi("No expensive cache miss / cache write events yet", "尚无高代价 Cache Miss / Cache Write 事件")), palette.style("dim"), mInner.iw, true, palette.ascii);
		return;
	}
	const start = Math.max(0, Math.min(state.scroll, Math.max(0, misses.length - mInner.ih)));
	state.scroll = start;
	state.scrollLimit = Math.max(0, misses.length - mInner.ih);
	for (let i = 0; i < mInner.ih && start + i < misses.length; i++) {
		const ev = misses[start + i]!;
		const ry = mInner.iy + i;
		const time = formatClock(ev.ts, true);
		const who = fitAgentLabel({ name: ev.agentName, codename: ev.codename, isBoss: ev.agentName === "boss" }, 16, palette.ascii, lang);
		const idle = ev.idleMs !== undefined ? ` idle ${(ev.idleMs / 1000).toFixed(0)}s` : "";
		canvas.drawText(mInner.ix, ry, time, palette.style("dim"), 8, false, palette.ascii);
		canvas.drawText(mInner.ix + 10, ry, who, palette.style("text"), 16, false, palette.ascii);
		const tail = `${causeLabel(ev.cause, lang)}  miss ${fmtTok(ev.missedTokens)}  cw ${fmtTok(ev.cacheWrite)}${idle}  ${fmtUsd(ev.cost)}  [${formatTriggerKey(ev.triggerKey, lookup)}]`;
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
		pickLang(lang, bi(`Recent turn traces (${turns.length})`, `最近回合流水 (${turns.length})`)),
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
		const kindTag = r.kind === "turn" ? triggerLabel(r.trigger, lookup, lang) : `[${r.kind}]`;
		const tools = r.action.toolCalls.length > 0
			? r.action.toolCalls.map((tc) => (tc.target ? `${tc.name}→${clipByWidth(displayMemberRef(tc.target, lookup), 10, palette.ascii)}` : tc.name)).join(",")
			: pickLang(lang, bi(`text ${r.action.textChars} chars`, `文本${r.action.textChars}字`));
		const comp = compressionBadge(r.compression, lang);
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
				`Total cost: ${fmtUsd(agent.cost)}    Total time: ${formatDuration(agent.durationMs)}    Avg: ${agent.avgDurationMs !== undefined ? formatDuration(agent.avgDurationMs) : "-"}`,
				`总费用: ${fmtUsd(agent.cost)}    总耗时: ${formatDuration(agent.durationMs)}    均耗: ${agent.avgDurationMs !== undefined ? formatDuration(agent.avgDurationMs) : "-"}`,
			),
		),
		pickLang(
			lang,
			bi(
				`Cache hit rate: ${fmtRate(agent.cacheHitRate)}    Retries: ${agent.retries}    Error triggers: ${agent.errors}    Bili/fold turns: ${agent.biliTurns}`,
				`缓存命中率: ${fmtRate(agent.cacheHitRate)}    重试: ${agent.retries}    错误触发: ${agent.errors}    Bili/折叠回合: ${agent.biliTurns}`,
			),
		),
		"",
		pickLang(lang, bi("Token detail (numeric summary only):", "Token 明细（仅数值摘要）:")),
		`  Input (CacheMiss): ${agent.usage.input}`,
		`  Cache Read:        ${agent.usage.cacheRead}`,
		`  Cache Write:       ${agent.usage.cacheWrite}${agent.usage.cacheWrite1h > 0 ? ` (1h: ${agent.usage.cacheWrite1h})` : ""}`,
		`  Output:            ${agent.usage.output}${agent.usage.reasoning > 0 ? ` (reasoning: ${agent.usage.reasoning})` : ""}`,
		`  Total:             ${agent.usage.total}`,
	];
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
	const agentTurns = snapshot.allTraces
		.filter((r) => r.agent.name === agent.name)
		.sort((a, b) => b.ts - a.ts)
		.slice(0, 15);
	if (agentTurns.length > 0) {
		lines.push("", pickLang(lang, bi(`Recent turns (${agentTurns.length}):`, `最近回合 (${agentTurns.length}):`)));
		for (const r of agentTurns) {
			const tools = r.action.toolCalls.map((t) => t.name).join(",") || `text:${r.action.textChars}`;
			lines.push(
				`  ${formatClock(r.ts, true)}  ${triggerLabel(r.trigger, undefined, lang)}  [${tools}]  out ${fmtTok(r.usage.output)}  miss ${fmtTok(r.usage.input)}  ${fmtUsd(r.usage.cost)} ${compressionBadge(r.compression, lang)}`,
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
				`模型: ${r.model?.provider ? `${r.model.provider}/` : ""}${r.model?.id ?? "-"}    thinking: ${r.model?.thinkingLevel ?? "-"}    stop: ${r.action.stopReason ?? "-"}`,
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
				`  trigger: ${triggerLabel(r.trigger, undefined, lang)}    error: ${yesNo(r.trigger.isError)}    上一工具结果长度: ${r.trigger.prevToolResultChars ?? 0} 字符`,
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
				pickLang(lang, bi(`    - ${tc.name} (args ${tc.argsChars} chars) ${extra}`, `    - ${tc.name} (args ${tc.argsChars} 字符) ${extra}`)).trimEnd(),
			);
		}
	}
	lines.push(
		"",
		pickLang(lang, bi("Token & cost breakdown:", "Token 与费用分解:")),
		`  input=${r.usage.input}  cacheRead=${r.usage.cacheRead}  cacheWrite=${r.usage.cacheWrite}  output=${r.usage.output}  total=${r.usage.total}`,
		`  ${pickLang(lang, bi("total cost", "总费用"))}=${fmtUsd(r.usage.cost)}${r.usage.costBreakdown ? `  [in ${fmtUsd(r.usage.costBreakdown.input)} · out ${fmtUsd(r.usage.costBreakdown.output)} · cr ${fmtUsd(r.usage.costBreakdown.cacheRead)} · cw ${fmtUsd(r.usage.costBreakdown.cacheWrite)}]` : ""}`,
		"",
		pickLang(lang, bi("Cache & compaction context:", "缓存与压缩上下文:")),
		`  prevPrompt=${r.cache?.prevPromptTokens ?? "-"}  delta=${r.cache?.promptDelta ?? "-"}  idleMs=${r.cache?.idleMs ?? "-"}  reanchored=${yesNo(Boolean(r.cache?.stewardReanchored))}`,
		`  compression=${r.compression.kind}  postFoldTurn=${yesNo(r.compression.postFoldTurn)}  blocksCreated=${r.compression.blocksCreated ?? "-"}  outcome=${r.compression.outcome ?? "-"}`,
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
		const statText =
			row.depth === 0 && row.treeTasks > 1
				? pickLang(
					lang,
					bi(
						`[${row.treeDone}/${row.treeTasks} done${row.treeLive > 0 ? ` · ${row.treeLive} live` : ""}] ${formatDuration(row.treeDurationMs)} · ${fmtTok(row.treeTokens)} · ${fmtUsd(row.treeCost)}`,
						`[${row.treeDone}/${row.treeTasks}完工${row.treeLive > 0 ? ` · ${row.treeLive}在途` : ""}] ${formatDuration(row.treeDurationMs)} · ${fmtTok(row.treeTokens)} · ${fmtUsd(row.treeCost)}`,
					),
				)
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

function buildGoalDetailLines(row: CostGoalRow, lang: StewardLanguage): string[] {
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
				`  tasks=${row.treeTasks} (done ${row.treeDone} / live ${row.treeLive})    total time=${formatDuration(row.treeDurationMs)}`,
				`  任务数=${row.treeTasks}（完工 ${row.treeDone} / 在途 ${row.treeLive}）    总耗时=${formatDuration(row.treeDurationMs)}`,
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
		lines.push("", pickLang(lang, bi("Task text:", "任务正文:")), ...row.text.trim().split(/\r?\n/).slice(0, 12).map((l) => `  ${l}`));
	}
	if (row.summary?.trim()) {
		lines.push("", pickLang(lang, bi("Completion summary:", "结单摘要:")), ...row.summary.trim().split(/\r?\n/).slice(0, 8).map((l) => `  ${l}`));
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
		case "agents":
			renderAgentsTab(canvas, snapshot, state, bodyTop, bodyH, palette, sortedAgents, lang);
			break;
		case "tools":
			renderToolsTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup, lang);
			break;
		case "cache":
			renderCacheTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup, lang);
			break;
		case "turns":
			renderTurnsTab(canvas, snapshot, state, bodyTop, bodyH, palette, nameLookup, lang);
			break;
		case "goals":
			renderGoalsTab(canvas, snapshot, state, bodyTop, bodyH, palette, lang);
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
				buildGoalDetailLines(target, lang),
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
			pickLang(lang, bi("Cost analysis window shortcuts", "Cost 分析窗口快捷键")),
			pickLang(lang, bi("press any close key to leave help", "按任意关闭键退出帮助")),
			[
			pickLang(
				lang,
				bi(
					"1 / 2 / 3 / 4 / 5 / 6  switch Overview / Members / Tools / Cache / Turns / Goal tree",
					"1 / 2 / 3 / 4 / 5 / 6  切换 总览 / 成员 / 工具 / 缓存 / 流水 / 目标树",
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
					"Enter                  open detail attribution on Members / Turns / Goal tree",
					"Enter                  在「成员 / 流水 / 目标树」打开详细归因弹窗",
				),
			),
			pickLang(
				lang,
				bi(
					"s                      cycle member sort (cost / output / total tokens / cache hit / turns)",
					"s                      循环切换成员排序（费用 / 输出 / 总Token / 缓存命中 / 回合数）",
				),
			),
			pickLang(lang, bi("r                      re-read and refresh the trace snapshot now", "r                      手动立即重新读取并刷新追踪快照")),
			pickLang(lang, bi("h / ?                  toggle this shortcut help", "h / ?                  打开/关闭本快捷键说明")),
			pickLang(
				lang,
				bi(
					"Esc                    close detail or help; on the main page exit the window",
					"Esc                    关闭详情或帮助弹窗；在主页面则退出窗口",
				),
			),
			pickLang(lang, bi("q / Ctrl+C             close the cost analysis window", "q / Ctrl+C             直接关闭成本分析窗口")),
			"",
			pickLang(
				lang,
				bi(
					"CLI extras: `/steward cost goals --plain` prints the goal tree as text; `pnpm analyze:tokens` for offline analysis",
					"命令行补充: `/steward cost goals --plain` 输出目标树纯文本；`pnpm analyze:tokens` 离线分析",
				),
			),
			],
			0,
			palette,
		);
	}

	return canvas.toLines();
}
