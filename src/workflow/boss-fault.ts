import { type OrdonLanguage, pickLang } from "../i18n/index.js";
import { redactCommandSecrets } from "./report.js";
import { clipDisplay } from "./status.js";

export type BossFaultKind =
	| "rate_limit"
	| "network"
	| "overloaded"
	| "auth_quota"
	| "context_overflow"
	| "error";

export interface BossFault {
	kind: BossFaultKind;
	/** Redacted, single-line compact detail (never raw secrets or terminal escape sequences). */
	detail: string;
	/** Short English label for model-facing state and en TUI. */
	en: string;
	/** Short Chinese label for zh TUI. */
	zh: string;
	at: number;
}

const MAX_DETAIL_COLS = 80;
const MAX_GENERIC_LABEL_COLS = 44;

// Strip ANSI/OSC/CSI escapes and C0/C1 control characters so provider error text can never manipulate the terminal.
const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F-\x9F]/g;

function sanitizeSingleLine(raw: string): string {
	return redactCommandSecrets(raw)
		.replace(ANSI_ESCAPE_RE, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(CONTROL_CHAR_RE, "")
		.replace(/\s+/g, " ")
		.trim();
}

const RATE_LIMIT_RE = /\b429\b|rate[\s_-]?limit|too many requests|requests per (min|minute|sec|second|day)|\b(rpm|tpm)\b/i;
const AUTH_QUOTA_RE =
	/\b(401|402|403)\b|unauthorized|forbidden|invalid[\s_-]?api[\s_-]?key|authentication|insufficient[\s_-]?quota|insufficient[\s_-]?balance|quota[\s_-]?exceeded|billing|credit balance|payment required/i;
const CONTEXT_OVERFLOW_RE =
	/context[\s_-]?length|context[\s_-]?window|context[\s_-]?overflow|maximum context|too many tokens|prompt is too long|input is too long/i;
const OVERLOADED_RE =
	/\b(500|502|503|504|529)\b|overloaded|service unavailable|bad gateway|gateway timeout|internal server error|server error/i;
const NETWORK_RE =
	/econnreset|econnrefused|etimedout|enotfound|eai_again|enetunreach|ehostunreach|epipe|socket hang up|fetch failed|network[\s_-]?error|connection[\s_-]?(reset|refused|closed|terminated|error)|timed out|timeout|\b(ssl|tls|dns)\b/i;

/**
 * Classify a foreground boss assistant error message into a redacted, compact bilingual fault descriptor.
 *
 * All returned strings have already passed M13 secret redaction and terminal escape stripping, so they are safe
 * to persist to `pause.json`, render in the TUI status bar, or include in English pause reasons.
 */
export function classifyBossFault(errorMessage?: string, at = Date.now()): BossFault {
	const cleaned = typeof errorMessage === "string" ? sanitizeSingleLine(errorMessage) : "";
	const detail = cleaned ? clipDisplay(cleaned, MAX_DETAIL_COLS) : "";

	if (RATE_LIMIT_RE.test(cleaned)) {
		return { kind: "rate_limit", detail, en: "429 rate limit", zh: "429 限流", at };
	}
	if (AUTH_QUOTA_RE.test(cleaned)) {
		return { kind: "auth_quota", detail, en: "auth/quota error", zh: "鉴权/配额异常", at };
	}
	if (CONTEXT_OVERFLOW_RE.test(cleaned)) {
		return { kind: "context_overflow", detail, en: "context overflow", zh: "上下文超限", at };
	}
	if (OVERLOADED_RE.test(cleaned)) {
		const is529 = /\b529\b|overloaded/i.test(cleaned);
		return {
			kind: "overloaded",
			detail,
			en: is529 ? "provider overloaded" : "provider error (5xx)",
			zh: is529 ? "服务过载" : "服务异常 (5xx)",
			at,
		};
	}
	if (NETWORK_RE.test(cleaned)) {
		return { kind: "network", detail, en: "network error", zh: "网络故障", at };
	}
	const generic = cleaned ? clipDisplay(cleaned, MAX_GENERIC_LABEL_COLS) : "";
	return {
		kind: "error",
		detail,
		en: generic || "API error",
		zh: generic || "API 异常",
		at,
	};
}

const VALID_KINDS = new Set<BossFaultKind>([
	"rate_limit",
	"network",
	"overloaded",
	"auth_quota",
	"context_overflow",
	"error",
]);

/** Validate and re-redact a `BossFault` read back from disk (`pause.json`). */
export function sanitizeBossFault(raw: unknown): BossFault | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const kind = typeof obj.kind === "string" && VALID_KINDS.has(obj.kind as BossFaultKind)
		? (obj.kind as BossFaultKind)
		: "error";
	const detail = typeof obj.detail === "string" ? clipDisplay(sanitizeSingleLine(obj.detail), MAX_DETAIL_COLS) : "";
	const en = typeof obj.en === "string" ? clipDisplay(sanitizeSingleLine(obj.en), MAX_GENERIC_LABEL_COLS) : "";
	const zh = typeof obj.zh === "string" ? clipDisplay(sanitizeSingleLine(obj.zh), MAX_GENERIC_LABEL_COLS) : "";
	const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? obj.at : Date.now();
	if (!en && !zh && !detail) return undefined;
	return {
		kind,
		detail,
		en: en || detail || "API error",
		zh: zh || en || detail || "API 异常",
		at,
	};
}

/** Default exponential backoff schedule (3 retries: 2s -> 4s -> 8s) for upstream API/provider failures before auto-pausing the team. */
export const DEFAULT_PROVIDER_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000];

const LOCAL_RACK_TIMEOUT_RE = /^rack\s+\S+:\s*timeout\b/i;

/** Whether a classified fault kind represents an upstream provider/network/quota failure eligible for host retry + team auto-pause. */
export function isProviderRetryableFaultKind(kind: BossFaultKind): boolean {
	return kind === "auth_quota" || kind === "rate_limit" || kind === "overloaded" || kind === "network";
}

/**
 * Classify a failed member task outcome into a retryable upstream provider fault, excluding:
 * - rack process crashes (handled separately by crash recovery);
 * - local Ordon task idle/max duration timeouts (`timeoutContext` or local rack RPC timeout);
 * - context overflow or generic non-API errors.
 */
export function classifyProviderApiFault(outcome: {
	status: string;
	error?: string;
	crash?: boolean;
	timeoutContext?: unknown;
}): BossFault | undefined {
	if (outcome.status !== "failed") return undefined;
	if (outcome.crash === true) return undefined;
	if (outcome.timeoutContext !== undefined) return undefined;
	const raw = typeof outcome.error === "string" ? outcome.error.trim() : "";
	if (!raw || LOCAL_RACK_TIMEOUT_RE.test(raw)) return undefined;
	const fault = classifyBossFault(raw);
	return isProviderRetryableFaultKind(fault.kind) ? fault : undefined;
}

/** English-only pause reason stored in `pause.json` and injected into model-facing `[ORDON ACTIVE]` blocks. */
export function formatBossFaultPauseReason(fault: BossFault): string {
	return `Boss interrupted (${fault.en})`;
}

/** English-only pause reason when a member exhausts host retries on an upstream provider/API fault. */
export function formatMemberFaultPauseReason(codename: string, fault: BossFault, retries: number): string {
	const cleanName = sanitizeSingleLine(codename) || "member";
	return `Member ${cleanName} failed with ${fault.en} after ${retries} retries`;
}

/** Human-facing bilingual summary for notifications and TUI status banners. */
export function formatBossFaultLabel(fault: BossFault, lang: OrdonLanguage): string {
	return pickLang(lang, { en: fault.en, zh: fault.zh });
}
