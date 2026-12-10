import { clipDisplay, flattenPreview } from "../../workflow/status.js";
import { type StewardLanguage, pickLang, TXT } from "./text.js";
import type { ViewFilter, ViewMessage, ViewMessageKind } from "./types.js";

/** 摘要最大显示列数。 */
export const MESSAGE_SUMMARY_MAX_COLS = 60;

/** 把原始消息正文压成安全、单行、定宽的摘要。 */
export function summarizeMessage(text: string, maxCols = MESSAGE_SUMMARY_MAX_COLS): string {
	const cleaned = flattenPreview(text).trim();
	if (!cleaned) return "";
	return clipDisplay(cleaned, maxCols);
}

/** 消息类型的短标签（`lang` 默认 en，zh 逐字沿用旧中文）。 */
export function messageKindLabel(kind: ViewMessageKind, ok?: boolean, lang: StewardLanguage = "en"): string {
	switch (kind) {
		case "user":
			return pickLang(lang, TXT.kind.user);
		case "assign":
			return pickLang(lang, TXT.kind.assign);
		case "talk":
			return pickLang(lang, TXT.kind.talk);
		case "finish":
			return pickLang(lang, ok === false ? TXT.kind.finishCancelled : TXT.kind.finish);
		case "receipt":
			return pickLang(lang, ok === false ? TXT.kind.receiptFailed : TXT.kind.receipt);
		case "report":
			return pickLang(lang, TXT.kind.report);
		case "escalate":
			return pickLang(lang, TXT.kind.escalate);
		case "note":
			return pickLang(lang, TXT.kind.note);
		case "handover":
			return pickLang(lang, TXT.kind.handover);
		case "roster":
			return pickLang(lang, ok === false ? TXT.kind.rosterFired : TXT.kind.roster);
		case "system":
			return pickLang(lang, TXT.kind.system);
	}
}

/** 过滤模式的短标签（`lang` 默认 en）。 */
export function filterLabel(filter: ViewFilter, lang: StewardLanguage = "en"): string {
	switch (filter) {
		case "all":
			return pickLang(lang, TXT.filter.all);
		case "no-system":
			return pickLang(lang, TXT.filter.noSystem);
		case "work":
			return pickLang(lang, TXT.filter.work);
		case "selected":
			return pickLang(lang, TXT.filter.selected);
	}
}

/** 下一档过滤模式。 */
export function nextFilter(filter: ViewFilter): ViewFilter {
	switch (filter) {
		case "all":
			return "no-system";
		case "no-system":
			return "work";
		case "work":
			return "selected";
		case "selected":
			return "all";
	}
}

/** 按当前过滤器和选中对象筛选消息。 */
export function filterMessages(
	messages: readonly ViewMessage[],
	filter: ViewFilter,
	selectedId?: string,
): ViewMessage[] {
	switch (filter) {
		case "all":
			return [...messages];
		case "no-system":
			return messages.filter((msg) => msg.kind !== "system");
		case "work":
			return messages.filter(
				(msg) =>
					msg.kind === "assign" ||
					msg.kind === "talk" ||
					msg.kind === "finish" ||
					msg.kind === "receipt" ||
					msg.kind === "report" ||
					msg.kind === "escalate",
			);
		case "selected":
			if (!selectedId) return [...messages];
			return messages.filter((msg) => msg.from === selectedId || msg.to === selectedId);
	}
}

/** 判断一条消息是否和某个选中对象相关。 */
export function isMessageRelated(msg: ViewMessage, selectedId: string | undefined): boolean {
	if (!selectedId) return true;
	return msg.from === selectedId || msg.to === selectedId;
}

/** 格式化时长（`00:14`、`02:35`、`1h05m`）。 */
export function formatDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	if (hours > 0) return `${hours}h${String(mins).padStart(2, "0")}m`;
	return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** 格式化短空闲时长（`12s`、`5m`、`2h`）。 */
export function formatShortDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	return `${hours}h`;
}

/** 格式化时间戳为 `HH:MM:SS` 或 `HH:MM`。 */
export function formatClock(ts: number, withSeconds = false): string {
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	if (!withSeconds) return `${hh}:${mm}`;
	const ss = String(d.getSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

/** 格式化 token 数（`850`、`412k`、`1.2M`）。 */
export function formatTokens(tokens: number): string {
	const n = Math.max(0, Math.floor(tokens));
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}

/** 格式化美元费用。 */
export function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(2)}`;
}
