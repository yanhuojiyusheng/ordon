import { redactCommandSecrets } from "../../workflow/report.js";
import { clipDisplay, flattenPreview } from "../../workflow/status.js";
import { type StewardLanguage, pickLang, TXT } from "./text.js";
import type { ViewFilter, ViewMessage, ViewMessageKind } from "./types.js";

/** Maximum display columns of a summary. */
export const MESSAGE_SUMMARY_MAX_COLS = 60;

/** Compress raw message bodies into safe, single-line, fixed-width summaries. */
export function summarizeMessage(text: string, maxCols = MESSAGE_SUMMARY_MAX_COLS): string {
	const cleaned = redactCommandSecrets(flattenPreview(text)).trim();
	if (!cleaned) return "";
	return clipDisplay(cleaned, maxCols);
}

/** Short labels for message kinds (`lang` defaults to en; zh reuses the legacy Chinese wording verbatim). */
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

/** Short labels for filter modes (`lang` defaults to en). */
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

/** Next filter mode in the cycle. */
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

/** Resolve the set of participant ids associated with the selected subject (`pool:<name>` expands to the pool hub plus all seated members of that pool). */
export function resolveSelectedRelatedIds(
	selectedId: string | undefined,
	departments?: readonly { kind?: "department" | "pool"; name: string; members: readonly { name: string }[] }[],
): ReadonlySet<string> | undefined {
	if (!selectedId || !selectedId.startsWith("pool:") || !departments?.length) return undefined;
	const poolDept = departments.find((d) => d.kind === "pool" && d.name === selectedId);
	if (!poolDept || poolDept.members.length === 0) return undefined;
	const ids = new Set<string>([selectedId]);
	for (const m of poolDept.members) ids.add(m.name);
	return ids;
}

/** Select messages by the current filter and the selected subject. */
export function filterMessages(
	messages: readonly ViewMessage[],
	filter: ViewFilter,
	selectedId?: string,
	relatedIds?: ReadonlySet<string>,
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
			return messages.filter((msg) => isMessageRelated(msg, selectedId, relatedIds));
	}
}

/** Whether a message relates to a given selected subject (or its expanded pool member set). */
export function isMessageRelated(
	msg: ViewMessage,
	selectedId: string | undefined,
	relatedIds?: ReadonlySet<string>,
): boolean {
	if (!selectedId) return true;
	if (relatedIds) return relatedIds.has(msg.from) || relatedIds.has(msg.to);
	return msg.from === selectedId || msg.to === selectedId;
}

/** Format a duration (`00:14`, `02:35`, `1h05m`). */
export function formatDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	if (hours > 0) return `${hours}h${String(mins).padStart(2, "0")}m`;
	return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Format a short idle duration (`12s`, `5m`, `2h`). */
export function formatShortDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	return `${hours}h`;
}

/** Format a timestamp as `HH:MM:SS` or `HH:MM`. */
export function formatClock(ts: number, withSeconds = false): string {
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	if (!withSeconds) return `${hh}:${mm}`;
	const ss = String(d.getSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

/** Format a token count (`850`, `412k`, `1.2M`). */
export function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens)) return "0";
	const n = Math.max(0, Math.floor(tokens));
	if (n < 1_000) return String(n);
	const units = [
		{ divisor: 1_000, suffix: "k", decimals: 0 },
		{ divisor: 1_000_000, suffix: "M", decimals: 1 },
		{ divisor: 1_000_000_000, suffix: "B", decimals: 1 },
		{ divisor: 1_000_000_000_000, suffix: "T", decimals: 1 },
	] as const;
	for (let i = 0; i < units.length; i += 1) {
		const unit = units[i]!;
		const rounded =
			unit.decimals === 0 ? String(Math.round(n / unit.divisor)) : (n / unit.divisor).toFixed(unit.decimals);
		if (i === units.length - 1 || Number(rounded) < 1_000) return `${rounded}${unit.suffix}`;
	}
	return String(n);
}

/** Format a USD cost. */
export function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(2)}`;
}
