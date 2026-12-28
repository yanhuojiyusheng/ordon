import { visibleWidth } from "@earendil-works/pi-tui";
import { type BilingualText, pickLang, type StewardLanguage } from "../../i18n/index.js";
import type {
	CacheMissCause,
	TokenTraceCompression,
	TokenTraceTrigger,
} from "../../workflow/token-trace.js";
import { type BorderStyle, type Canvas, type CellStyle, sanitizeCellText } from "../view/canvas.js";
import type { ViewPalette } from "../view/palette.js";
import type { CostAgentRow, CostSnapshot } from "./types.js";

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Compact `{en, zh}` literal helper: every human-visible string is resolved through `pickLang(lang, ...)` to the active language. */
export function bi(en: string, zh: string): BilingualText {
	return { en, zh };
}

/** boss display codename: `zh` keeps the Chinese label, `en` shows `front desk` (member codenames are real data and are never translated). */
export const BOSS_CODENAME = bi("front desk", "前台");

/** Unified USD formatting: >=$100 1dp, >=$1 2dp, >=$0.01 3dp, smaller 4dp, zero $0.00. */
export function fmtUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	if (cost >= 100) return `$${cost.toFixed(1)}`;
	if (cost >= 1) {
		return Number(cost.toFixed(2)) >= 100 ? `$${cost.toFixed(1)}` : `$${cost.toFixed(2)}`;
	}
	if (cost >= 0.01) {
		return Number(cost.toFixed(3)) >= 1 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(3)}`;
	}
	return Number(cost.toFixed(4)) >= 0.01 ? `$${cost.toFixed(3)}` : `$${cost.toFixed(4)}`;
}

/** Unified token count formatting: exact integer under 10k, compact k/M/B/T above. */
export function fmtTok(tokens: number): string {
	const n = Math.max(0, Math.round(tokens));
	if (Number.isNaN(n)) return String(n);
	if (n < 10_000) return String(n);
	if (n < 100_000) {
		const tenths = Math.round(n / 100);
		return tenths >= 1_000 ? `${Math.round(n / 1_000)}k` : `${(tenths / 10).toFixed(1)}k`;
	}
	if (n < 1_000_000) {
		const k = Math.round(n / 1_000);
		return k >= 1_000 ? `${(Math.round(n / 100_000) / 10).toFixed(1)}M` : `${k}k`;
	}
	if (n < 10_000_000) {
		const hundredths = Math.round(n / 10_000);
		return hundredths >= 1_000
			? `${(Math.round(n / 100_000) / 10).toFixed(1)}M`
			: `${(hundredths / 100).toFixed(2)}M`;
	}
	if (n < 1_000_000_000) {
		const tenths = Math.round(n / 100_000);
		return tenths >= 10_000
			? `${(Math.round(n / 10_000_000) / 100).toFixed(2)}B`
			: `${(tenths / 10).toFixed(1)}M`;
	}
	if (n >= 999_950_000_000) return `${(Math.round(n / 10_000_000_000) / 100).toFixed(2)}T`;
	return `${(Math.round(n / 10_000_000) / 100).toFixed(2)}B`;
}

export function fmtRate(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate)) return "-";
	return `${Math.round(Math.max(0, rate) * 100)}%`;
}

export function fmtRatePrecise(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate)) return "-";
	const pct = Math.max(0, rate) * 100;
	if (pct > 0 && Number(pct.toFixed(1)) < 10) return `${pct.toFixed(1)}%`;
	return `${Math.round(pct)}%`;
}

export function fmtPct(part: number, total: number): string {
	if (total <= 0) return "0%";
	return `${Math.round((Math.max(0, part) / total) * 100)}%`;
}

export function fmtParallel(val: number | undefined, ascii = false): string {
	if (val === undefined || !Number.isFinite(val) || val <= 0) return "-";
	return `${val.toFixed(1)}${ascii ? "x" : "×"}`;
}

/** Pad to display columns using `visibleWidth` so CJK text aligns cleanly. */
export function padCols(text: string, cols: number): string {
	const gap = cols - visibleWidth(text);
	return gap > 0 ? text + " ".repeat(gap) : text;
}

export function formatAgentWho(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	lang: StewardLanguage = "en",
): string {
	return row.isBoss ? `boss(${pickLang(lang, BOSS_CODENAME)})` : `${row.codename}(${row.name})`;
}

/** List/ranking display name: boss keeps its codename tag, members show the bare codename (English IDs hidden). */
export function formatAgentLabel(
	row: Pick<CostAgentRow, "codename" | "name" | "isBoss">,
	lang: StewardLanguage = "en",
): string {
	return row.isBoss ? `boss(${pickLang(lang, BOSS_CODENAME)})` : row.codename || row.name;
}

/** Safely truncate a single line to terminal display columns. */
export function clipByWidth(text: string, maxCols: number, ascii: boolean): string {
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

/** Keep the `(name)` tag inside the width limit and truncate only over-long codenames. */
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

/** Compact model name for tables: strips leading provider/org prefixes (`magpie/opendesign/foo` -> `foo`). */
export function shortModelName(model: string, maxCols: number, ascii: boolean): string {
	if (maxCols <= 0) return "";
	const slash = model.lastIndexOf("/");
	const core = slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
	return clipByWidth(core, maxCols, ascii);
}

export function buildNameLookup(snapshot: CostSnapshot, lang: StewardLanguage): Map<string, string> {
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

export function displayMemberRef(raw: string, lookup?: ReadonlyMap<string, string>): string {
	const trimmed = raw.trim();
	return lookup?.get(trimmed) ?? trimmed;
}

/** Human-readable trigger key (e.g. `tool_result:bash` -> `Tool: bash`). */
export function formatTriggerKey(
	key: string,
	lookup: ReadonlyMap<string, string>,
	lang: StewardLanguage = "en",
): string {
	const colon = key.indexOf(":");
	const kind = colon > 0 ? key.slice(0, colon) : key;
	const rawFrom = colon > 0 && colon < key.length - 1 ? key.slice(colon + 1) : "";
	const from = rawFrom ? displayMemberRef(rawFrom, lookup) : "";
	const suffix = from ? `: ${from}` : "";
	switch (kind) {
		case "tool_result":
			return pickLang(lang, bi(`Tool${suffix}`, `工具结果${suffix}`));
		case "user":
			return pickLang(lang, bi("User input", "用户输入"));
		case "task_assign":
			return pickLang(lang, bi(`Task assign${suffix}`, `派发任务${suffix}`));
		case "report":
			return pickLang(lang, bi(`Report${suffix}`, `成员汇报${suffix}`));
		case "receipt":
			return pickLang(lang, bi(`Receipt${suffix}`, `系统回执${suffix}`));
		case "talk":
			return pickLang(lang, bi(`Talk${suffix}`, `对话消息${suffix}`));
		case "handover":
			return pickLang(lang, bi(`Handover${suffix}`, `交接${suffix}`));
		case "wait_timeout":
			return pickLang(lang, bi("Wait timeout", "等待超时"));
		case "compaction":
			return pickLang(lang, bi("Compaction", "会话压缩"));
		case "side":
			return pickLang(lang, bi(`Sidecall${suffix}`, `旁路调用${suffix}`));
		default:
			return from ? `${kind}: ${from}` : key;
	}
}

export function causeLabel(cause: CacheMissCause, lang: StewardLanguage): string {
	switch (cause) {
		case "ttlExpired":
			return pickLang(lang, bi("TTL expired (>5m)", "TTL 过期 (>5m)"));
		case "stewardReanchor":
			return pickLang(lang, bi("Steward re-anchor", "状态块重锚"));
		case "postCompression":
			return pickLang(lang, bi("Post-fold rewrite", "压缩后重写"));
		case "coldStart":
			return pickLang(lang, bi("Cold-start first turn", "冷启动首轮"));
		case "other":
			return pickLang(lang, bi("Other misses", "其它未命中"));
	}
}

export function triggerLabel(
	trigger: TokenTraceTrigger,
	lookup: ReadonlyMap<string, string> | undefined,
	lang: StewardLanguage,
): string {
	const name = trigger.from ? displayMemberRef(trigger.from, lookup) : "";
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

export function compressionBadge(comp: TokenTraceCompression, lang: StewardLanguage): string {
	switch (comp.kind) {
		case "bili_tool_only":
			return pickLang(lang, bi("[fold tool]", "[压缩工具]"));
		case "bili_tool_mixed":
			return pickLang(lang, bi("[fold mixed]", "[混合压缩]"));
		case "bili_auto_fold":
			return pickLang(lang, bi("[auto fold]", "[自动折叠]"));
		case "bili_acp_marker":
			return "[ACP]";
		case "pi_compact":
			return pickLang(lang, bi("[pi compact]", "[会话压缩]"));
		case "none":
			return comp.postFoldTurn ? pickLang(lang, bi("[post-fold]", "[折叠后]")) : "";
	}
}

export function borderKind(palette: ViewPalette): BorderStyle {
	return palette.ascii ? "ascii" : "rounded";
}

export function drawRightText(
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

export const METER_FILL_CHAR = "▮";
export const METER_TRACK_CHAR = "▯";

export function drawBoxSection(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	title: string,
	palette: ViewPalette,
	rightTitle?: string,
): { ix: number; iy: number; iw: number; ih: number } {
	const paddedTitle = w >= 14 ? ` ${title} ` : title;
	const paddedRight = rightTitle ? (w >= 24 ? ` ${rightTitle} ` : rightTitle) : undefined;
	canvas.drawBox(x, y, w, h, palette.style("borderMuted"), {
		kind: borderKind(palette),
		title: paddedTitle,
		titleStyle: palette.style("accent", { bold: true }),
		...(paddedRight ? { rightTitle: paddedRight, rightTitleStyle: palette.style("dim") } : {}),
		ascii: palette.ascii,
	});
	return {
		ix: x + 2,
		iy: y + 1,
		iw: Math.max(0, w - 4),
		ih: Math.max(0, h - 2),
	};
}

export function drawMeterBar(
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
	const fillChar = ascii ? "#" : METER_FILL_CHAR;
	const trackChar = ascii ? "." : METER_TRACK_CHAR;
	for (let i = 0; i < barWidth; i++) {
		canvas.setCell(x + i, y, i < filled ? fillChar : trackChar, i < filled ? fillStyle : trackStyle);
	}
}

export function drawStackedBar(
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

const SPARK_UNICODE = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const SPARK_ASCII = [" ", ".", ":", "-", "=", "+", "*", "#", "%"] as const;

/** Draw a concurrency sparkline row where `-1` entries render as trimmed silent-gap markers (`┊` / `|`). */
export function drawConcurrencySparkline(
	canvas: Canvas,
	x: number,
	y: number,
	series: readonly number[],
	peak: number,
	palette: ViewPalette,
): void {
	const glyphs = palette.ascii ? SPARK_ASCII : SPARK_UNICODE;
	const gapChar = palette.ascii ? "|" : "┊";
	const denom = Math.max(1, peak);
	for (let i = 0; i < series.length; i++) {
		const val = series[i]!;
		if (val < 0) {
			canvas.setCell(x + i, y, gapChar, palette.style("borderMuted"));
			continue;
		}
		if (val <= 0.02) {
			canvas.setCell(x + i, y, palette.ascii ? "." : "·", palette.style("dim"));
			continue;
		}
		const ratio = Math.max(0, Math.min(1, val / denom));
		const level = Math.max(1, Math.min(8, Math.round(ratio * 8)));
		const style =
			ratio >= 0.7
				? palette.style("success", { bold: true })
				: ratio >= 0.35
					? palette.style("accent")
					: palette.style("muted");
		canvas.setCell(x + i, y, glyphs[level]!, style);
	}
}
