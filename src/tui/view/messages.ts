import { clipDisplay, flattenPreview } from "../../workflow/status.js";
import type { LinkOverlayMode, ViewFilter, ViewMessage, ViewMessageKind } from "./types.js";

/** 摘要最大显示列数。 */
export const MESSAGE_SUMMARY_MAX_COLS = 60;

/** 把原始消息正文压成安全、单行、定宽的摘要。 */
export function summarizeMessage(text: string, maxCols = MESSAGE_SUMMARY_MAX_COLS): string {
	const cleaned = flattenPreview(text).trim();
	if (!cleaned) return "";
	return clipDisplay(cleaned, maxCols);
}

/** 消息类型的中文短标签。 */
export function messageKindLabel(kind: ViewMessageKind, ok?: boolean): string {
	switch (kind) {
		case "user":
			return "用户";
		case "assign":
			return "派活";
		case "talk":
			return "对话";
		case "finish":
			return ok === false ? "取消" : "结单";
		case "receipt":
			return ok === false ? "失败" : "回执";
		case "report":
			return "上报";
		case "escalate":
			return "越级";
		case "note":
			return "笔记";
		case "handover":
			return "交接";
		case "roster":
			return ok === false ? "解雇" : "入册";
		case "system":
			return "系统";
	}
}

/** 过滤模式的中文短标签。 */
export function filterLabel(filter: ViewFilter): string {
	switch (filter) {
		case "all":
			return "全部";
		case "no-system":
			return "不含系统";
		case "work":
			return "派活/回执";
		case "selected":
			return "仅选中";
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

/** 下一档关系连线：关 → 等待关系 → 派活关系 → 关。 */
export function nextLinkMode(mode: LinkOverlayMode): LinkOverlayMode {
	switch (mode) {
		case "none":
			return "wait";
		case "wait":
			return "assign";
		case "assign":
			return "none";
	}
}

/** 关系连线档位的中文短标签（底栏 `空格 连线:关` 用）。 */
export function linkModeLabel(mode: LinkOverlayMode): string {
	switch (mode) {
		case "none":
			return "关";
		case "wait":
			return "等待";
		case "assign":
			return "派活";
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
