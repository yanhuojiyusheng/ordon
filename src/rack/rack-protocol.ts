/**
 * JSONL protocol and role tool lists shared by the foreground and rack.
 */

import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { MemberCost, MemberUsage, PoolRole, Role, ThinkingLevel } from "../team/types.js";
import type {
	MemberCreateWfParams,
	MemberFinishWfParams,
	MemberUpdateWfParams,
} from "../tools/wf-schema.js";
import type { DeliverableFields } from "../workflow/deliverable.js";
import type { DismissedFinding, WriteScopeEntry } from "../workflow/brief.js";
import type { TaskDependency } from "../workflow/task-deps.js";
import type { PlanStep } from "../workflow/task-plan.js";
import type { TurnTracePayload } from "./trace-extract.js";
import type { OrdonLanguage } from "../i18n/index.js";
import type { WaitEventType, WaitMode, WaitRequest } from "../workflow/wait-barrier.js";
import { readRegularFileSync } from "../workflow/report.ts";
import { type ModelLike, type ResolvedModelResult, resolveConfiguredModel } from "./model-spec.ts";

/**
 * Hard cap on a **single** newline-delimited protocol frame, shared by the foreground host and the rack subprocess.
 *
 * Legitimate frames stay far below this (the largest realistic line is a few hundred KB, e.g. a 512KB tool result, and it must keep
 * working). A peer past the cap is broken, and truncating the line is not a safe reaction: the rest of its bytes would be glued onto
 * the next frame and every later message would be misparsed. So the frame is rejected as a protocol violation and the connection is
 * closed instead (see `closeForProtocolViolation` on the host and `rejectInput` in the rack).
 */
export const MAX_PROTOCOL_FRAME_CHARS = 8 * 1024 * 1024;

/**
 * Serialized-size budget for the `args` payload of an outbound `tool_start` event.
 *
 * The foreground only derives a short human summary from `args` (`describeToolForTimeout` / `describeTool`), so forwarding a
 * multi-megabyte `write.content` verbatim buys nothing and used to push a single legitimate frame past
 * `MAX_PROTOCOL_FRAME_CHARS`: the host then treated it as a protocol violation and killed the whole rack process, losing every
 * other member session hosted there. Bounding `args` far below the frame cap keeps such tool calls harmless while preserving
 * the readable summary fields (path, command, pattern, …).
 */
export const MAX_TOOL_START_ARGS_CHARS = 16 * 1024;
const TOOL_START_ARGS_MAX_STRING_CHARS = 1024;
const TOOL_START_ARGS_MAX_KEYS = 32;
const TOOL_START_ARGS_MAX_ITEMS = 32;
const TOOL_START_ARGS_MAX_DEPTH = 4;
const TOOL_START_ARGS_MAX_KEY_CHARS = 128;
const TOOL_START_ARGS_SUMMARY_MAX_STRING_CHARS = 256;
/** Argument keys the foreground uses to render a readable tool summary; kept when the payload degrades to a compact summary. */
const TOOL_START_ARGS_SUMMARY_KEYS = [
	"command",
	"cmd",
	"path",
	"file",
	"file_path",
	"filePath",
	"pattern",
	"query",
	"glob",
	"code",
	"wfId",
	"nodeId",
	"target",
	"name",
	"goal",
	"context",
	"taskId",
	"task",
	"text",
	"summary",
	"action",
	"mode",
	"outcome",
	"url",
	"section",
	"verify",
] as const;

function clipToolStartString(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	return `${value.slice(0, maxChars)}…[truncated ${value.length - maxChars} chars]`;
}

interface ToolStartSanitizeState {
	changed: boolean;
}

function sanitizeToolStartValue(
	value: unknown,
	depth: number,
	seen: WeakSet<object>,
	state: ToolStartSanitizeState,
): unknown {
	if (typeof value === "string") {
		if (value.length <= TOOL_START_ARGS_MAX_STRING_CHARS) return value;
		state.changed = true;
		return clipToolStartString(value, TOOL_START_ARGS_MAX_STRING_CHARS);
	}
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (Number.isFinite(value)) return value;
		state.changed = true;
		return String(value);
	}
	if (typeof value === "bigint") {
		state.changed = true;
		return clipToolStartString(value.toString(), TOOL_START_ARGS_MAX_STRING_CHARS);
	}
	if (typeof value !== "object") {
		if (typeof value === "undefined") return undefined;
		state.changed = true;
		return clipToolStartString(String(value), TOOL_START_ARGS_MAX_STRING_CHARS);
	}
	if (value instanceof Date) return value;
	if (seen.has(value)) {
		state.changed = true;
		return "[Circular]";
	}
	if (depth >= TOOL_START_ARGS_MAX_DEPTH) {
		state.changed = true;
		return "[Truncated: depth limit]";
	}
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const out: unknown[] = [];
			const limit = Math.min(value.length, TOOL_START_ARGS_MAX_ITEMS);
			for (let index = 0; index < limit; index += 1) {
				const item = sanitizeToolStartValue(value[index], depth + 1, seen, state);
				out.push(item === undefined ? null : item);
			}
			if (value.length > limit) {
				state.changed = true;
				out.push(`…[truncated ${value.length - limit} items]`);
			}
			return out;
		}
		let keys: string[];
		try {
			keys = Object.keys(value as Record<string, unknown>);
		} catch {
			state.changed = true;
			return "[Unserializable]";
		}
		const truncatedKeys = keys.length > TOOL_START_ARGS_MAX_KEYS;
		if (truncatedKeys) {
			state.changed = true;
			keys = keys.slice(0, TOOL_START_ARGS_MAX_KEYS);
		}
		const out: Record<string, unknown> = {};
		for (const key of keys) {
			let safeKey = key;
			if (key.length > TOOL_START_ARGS_MAX_KEY_CHARS) {
				safeKey = `${key.slice(0, TOOL_START_ARGS_MAX_KEY_CHARS)}…`;
				state.changed = true;
			}
			let property: unknown;
			try {
				property = (value as Record<string, unknown>)[key];
			} catch {
				state.changed = true;
				property = "[Unreadable]";
			}
			const sanitized = sanitizeToolStartValue(property, depth + 1, seen, state);
			if (sanitized !== undefined) out[safeKey] = sanitized;
		}
		if (truncatedKeys) out["…truncated keys"] = true;
		return out;
	} finally {
		seen.delete(value);
	}
}

function serializedToolStartChars(value: unknown): number {
	try {
		const text = JSON.stringify(value);
		return typeof text === "string" ? text.length : 0;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

/** Compact readable summary used when a full tool argument payload cannot fit its budget. */
export function summarizeToolStartArgs(args: unknown): unknown {
	const summary: Record<string, unknown> = {};
	if (args && typeof args === "object" && !Array.isArray(args)) {
		for (const key of TOOL_START_ARGS_SUMMARY_KEYS) {
			let value: unknown;
			try {
				value = (args as Record<string, unknown>)[key];
			} catch {
				continue;
			}
			if (typeof value === "string" && value.trim()) {
				summary[key] = clipToolStartString(value.trim(), TOOL_START_ARGS_SUMMARY_MAX_STRING_CHARS);
			} else if (typeof value === "number" && Number.isFinite(value)) {
				summary[key] = value;
			} else if (typeof value === "boolean") {
				summary[key] = value;
			}
		}
	} else if (typeof args === "string" && args.trim()) {
		summary.text = clipToolStartString(args.trim(), TOOL_START_ARGS_SUMMARY_MAX_STRING_CHARS);
	} else if (Array.isArray(args)) {
		summary.summary = `[array ${args.length} items]`;
	} else if (args !== undefined && args !== null) {
		summary.summary = `[${typeof args}]`;
	}
	summary.truncated = true;
	return summary;
}

/**
 * Bound a `tool_start` event's `args` so its serialized frame always stays far below `MAX_PROTOCOL_FRAME_CHARS`.
 *
 * Normal small tool arguments are returned untouched (same reference, no rewriting). Large strings, long arrays, wide objects,
 * deep nesting and circular references are sanitized; if the sanitized payload still exceeds the budget it degrades to a
 * compact summary that keeps the readable fields the foreground uses for its tool description.
 */
export function boundToolStartArgs(args: unknown): unknown {
	if (args === undefined) return undefined;
	const state: ToolStartSanitizeState = { changed: false };
	const sanitized = sanitizeToolStartValue(args, 0, new WeakSet<object>(), state);
	if (!state.changed && serializedToolStartChars(sanitized) <= MAX_TOOL_START_ARGS_CHARS) return args;
	if (serializedToolStartChars(sanitized) <= MAX_TOOL_START_ARGS_CHARS) return sanitized;
	const summary = summarizeToolStartArgs(args);
	if (serializedToolStartChars(summary) <= MAX_TOOL_START_ARGS_CHARS) return summary;
	return { truncated: true };
}

function truncateProtocolString(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const budget = Math.max(32, maxChars);
	const suffix = ` … [truncated ${value.length - budget} chars to fit protocol frame limit]`;
	const headLen = Math.max(0, budget - suffix.length);
	if (headLen <= 0) return value.slice(0, budget);
	return `${value.slice(0, headLen)}${suffix}`;
}

function cloneProtocolValueBounded(
	value: unknown,
	maxStringChars: number,
	maxCollectionEntries: number,
	depth: number,
	seen: WeakSet<object>,
): unknown {
	if (typeof value === "string") return truncateProtocolString(value, maxStringChars);
	if (value === null || value === undefined || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "object") return truncateProtocolString(String(value), maxStringChars);
	if (seen.has(value)) return "[circular]";
	if (depth >= 8) return "[truncated nested payload]";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const limit = Math.min(value.length, maxCollectionEntries);
			const out: unknown[] = [];
			for (let i = 0; i < limit; i += 1) {
				out.push(cloneProtocolValueBounded(value[i], maxStringChars, maxCollectionEntries, depth + 1, seen));
			}
			if (value.length > limit) out.push(`[+${value.length - limit} truncated items]`);
			return out;
		}
		const out: Record<string, unknown> = {};
		const entries = Object.entries(value as Record<string, unknown>);
		const limit = Math.min(entries.length, maxCollectionEntries);
		for (let i = 0; i < limit; i += 1) {
			const [k, v] = entries[i]!;
			out[k] = cloneProtocolValueBounded(v, maxStringChars, maxCollectionEntries, depth + 1, seen);
		}
		if (entries.length > limit) out.__truncatedKeys = entries.length - limit;
		return out;
	} finally {
		seen.delete(value);
	}
}

/**
 * Serialize an outbound rack→host JSONL protocol frame, guaranteeing the serialized line never exceeds
 * `maxChars` (`MAX_PROTOCOL_FRAME_CHARS`, 8 MiB).
 *
 * Normal frames return their verbatim `JSON.stringify` output on the fast path. Oversized `tool_start`,
 * `settled`, `reply`, or other event frames have their oversized strings/collections truncated in place
 * with an explicit truncation marker while preserving protocol control fields (`type`, `name`, `id`,
 * `kind`, `ok`, `generation`, `delivered`, `error`) so one noisy member turn can never trigger a host
 * protocol-violation SIGKILL against the entire shared rack process.
 */
export function serializeBoundedProtocolFrame(message: unknown, maxChars = MAX_PROTOCOL_FRAME_CHARS): string {
	const safeCap = Math.max(512, Math.floor(maxChars));
	let initial: string | undefined;
	try {
		initial = JSON.stringify(message);
	} catch {
		initial = undefined;
	}
	if (initial !== undefined && initial.length <= safeCap) return initial;

	const record =
		message && typeof message === "object" && !Array.isArray(message)
			? (message as Record<string, unknown>)
			: undefined;

	// Preserve existing compact `tool_start` summarization before general string truncation.
	if (
		record?.type === "event" &&
		record.event &&
		typeof record.event === "object" &&
		!Array.isArray(record.event) &&
		(record.event as Record<string, unknown>).kind === "tool_start"
	) {
		const ev = record.event as Record<string, unknown>;
		const summarized = JSON.stringify({ ...record, event: { ...ev, args: summarizeToolStartArgs(ev.args) } });
		if (summarized.length <= safeCap) return summarized;
		const compactEvent: Record<string, unknown> = {
			...ev,
			tool: typeof ev.tool === "string" ? ev.tool.slice(0, 64) : "?",
		};
		delete compactEvent.args;
		const compactLine = JSON.stringify({ ...record, event: compactEvent });
		if (compactLine.length <= safeCap) return compactLine;
	}

	// Step down per-string and collection caps until the actual serialized JSON (including escape expansion) fits.
	const passes: Array<{ maxStr: number; maxItems: number }> = [
		{ maxStr: Math.max(512, Math.floor(safeCap / 4)), maxItems: 512 },
		{ maxStr: Math.max(256, Math.floor(safeCap / 16)), maxItems: 128 },
		{ maxStr: 4_096, maxItems: 64 },
		{ maxStr: 512, maxItems: 32 },
		{ maxStr: 128, maxItems: 16 },
	];
	for (const pass of passes) {
		try {
			const bounded = cloneProtocolValueBounded(message, pass.maxStr, pass.maxItems, 0, new WeakSet<object>());
			const line = JSON.stringify(bounded);
			if (line !== undefined && line.length <= safeCap) return line;
		} catch {
			// Fall through to tighter pass or minimal envelope.
		}
	}

	// Minimal structured envelope fallback: always fits under `safeCap` while preserving protocol correlation.
	if (record?.type === "event" && record.event && typeof record.event === "object" && !Array.isArray(record.event)) {
		const ev = record.event as Record<string, unknown>;
		const minimalEvent: Record<string, unknown> = {
			kind: typeof ev.kind === "string" ? ev.kind.slice(0, 64) : "unknown",
			truncated: true,
		};
		if (typeof ev.id === "string") minimalEvent.id = ev.id.slice(0, 128);
		if (typeof ev.generation === "number" && Number.isFinite(ev.generation)) minimalEvent.generation = ev.generation;
		if (typeof ev.delivered === "boolean") minimalEvent.delivered = ev.delivered;
		if (typeof ev.text === "string") minimalEvent.text = truncateProtocolString(ev.text, 160);
		if (typeof ev.error === "string") minimalEvent.error = truncateProtocolString(ev.error, 160);
		return JSON.stringify({
			type: "event",
			...(typeof record.name === "string" ? { name: record.name.slice(0, 128) } : {}),
			event: minimalEvent,
		});
	}
	if (record?.type === "reply") {
		const minimalReply: Record<string, unknown> = {
			...(typeof record.id === "string" ? { id: record.id.slice(0, 128) } : {}),
			type: "reply",
			ok: Boolean(record.ok),
			data: { truncated: true },
		};
		if (typeof record.error === "string") minimalReply.error = truncateProtocolString(record.error, 160);
		return JSON.stringify(minimalReply);
	}
	return JSON.stringify({ type: "event", event: { kind: "truncated", truncated: true } });
}

/**
 * Derive the member-side `.pi/ordon` path from the spawn frame (the root `get_task` reads the ledger from).
 *
 * Prefer the `ordonRoot` the foreground explicitly sends; when missing, infer from the **layout shape** of `sessionFile` only,
 * without reading file contents and without guessing other levels:
 * - `sessions/<name>.jsonl`, `sessions/<name>.<generation>.jsonl` (flat layout) → two levels up;
 * - `sessions/<name>/<generation>.jsonl` (per-directory layout) → three levels up.
 */
/**
 * Member-side UI language: the subprocess cannot reach the host runtime config, so it reads from disk (same order as `loadConfig`:
 * team `config.json` → project `.pi/ordon/config.json` → user-global `~/.pi/ordon/config.json`,
 * the former overriding the latter; `PI_ORDON_GLOBAL_CONFIG` matches the environment override, and an empty string or `none` disables the global layer).
 * It only affects human-visible text (e.g. model fallback warnings); an unreadable config counts as English and is not treated as an error.
 */
export function memberLanguageOf(ordonRoot: string): OrdonLanguage {
	// Only a `teams/<name>` root sits two levels below the project `.pi/ordon`; a project-level root must never climb
	// into the repo root and read a stray `<repo>/config.json` as ordon config.
	const projectConfig =
		basename(dirname(ordonRoot)) === "teams" ? join(ordonRoot, "..", "..", "config.json") : undefined;
	const candidates = [join(ordonRoot, "config.json"), projectConfig, globalConfigCandidate()];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			// Non-blocking read: a FIFO/special placeholder at a config path counts as unreadable and falls through to the next layer.
			const text = readRegularFileSync(candidate);
			if (text === undefined) continue;
			const raw = JSON.parse(text) as { language?: unknown };
			if (raw.language === "zh" || raw.language === "en") return raw.language;
		} catch {
			// File missing or not valid JSON: continue to the next layer and finally default to en.
		}
	}
	return "en";
}

/**
 * Member-side wait fallback timeout (ms): reads the same three-layer config hierarchy as `memberLanguageOf`
 * (team → project → user-global) so changes made in `/ordon settings` take effect immediately on the next `wait()` call
 * without restarting running rack sessions. Unreadable or invalid values fall back to 60 minutes (`3_600_000` ms).
 */
export function memberWaitTimeoutMsOf(ordonRoot: string): number {
	const projectConfig =
		basename(dirname(ordonRoot)) === "teams" ? join(ordonRoot, "..", "..", "config.json") : undefined;
	const candidates = [join(ordonRoot, "config.json"), projectConfig, globalConfigCandidate()];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			// Non-blocking read: a FIFO/special placeholder at a config path counts as unreadable and falls through to the next layer.
			const text = readRegularFileSync(candidate);
			if (text === undefined) continue;
			const raw = JSON.parse(text) as { waitTimeoutMs?: unknown };
			if (typeof raw.waitTimeoutMs === "number" && Number.isFinite(raw.waitTimeoutMs) && raw.waitTimeoutMs >= 1_000) {
				return Math.min(Math.floor(raw.waitTimeoutMs), 2_147_483_647);
			}
		} catch {
			// File missing or not valid JSON: continue to the next layer and finally fall back to the default.
		}
	}
	return 60 * 60_000;
}

/**
 * Global config path (same as `globalConfigPath`, but without value-importing `paths.ts`: the rack subprocess's strip-types chain must not pull in SQLite locks or other heavy dependencies).
 */
function globalConfigCandidate(): string | undefined {
	const override = process.env.PI_ORDON_GLOBAL_CONFIG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), ".pi", "ordon", "config.json");
}

/**
 * Member-side model resolution (the real call site in the rack subprocess): the language is decided by the config the member reads from its own `.pi/ordon`,
 * so a zh user's fallback warning stays Chinese; unreadable configs default to en (see `memberLanguageOf`).
 */
export function resolveConfiguredModelForMember<T extends ModelLike>(
	spec: string | undefined,
	explicitThinking: ThinkingLevel | undefined,
	models: readonly T[],
	hasAuth: (provider: string) => boolean,
	ordonRoot: string,
): ResolvedModelResult<T> {
	return resolveConfiguredModel(spec, explicitThinking, models, hasAuth, memberLanguageOf(ordonRoot));
}

export function resolveOrdonRoot(input: { ordonRoot?: unknown; sessionFile?: unknown; cwd: string }): string {
	if (typeof input.ordonRoot === "string" && input.ordonRoot.trim()) return input.ordonRoot.trim();
	if (typeof input.sessionFile === "string" && input.sessionFile.trim()) {
		const parent = dirname(input.sessionFile);
		const grandParent = dirname(parent);
		if (basename(grandParent) === "members") return dirname(grandParent);
		if (basename(grandParent) === "sessions") return dirname(grandParent);
		if (basename(parent) === "sessions") return grandParent;
		return dirname(grandParent);
	}
	return join(input.cwd, ".pi", "ordon");
}

/**
 * Member-side synchronous check of whether a `wait` call is allowed.
 *
 * Rules:
 * - `manager`: has issued `active`/`queued` subordinate tasks, or issued `create_task`/`talk`/`report(blocker)` this turn;
 *   the explicitly passed `requestedTasks` are checked here for being still in flight, and with `mode="all"` rack also forwards them as-is to
 *   `wait_barrier` as convergence targets (see `waitBarrierTasks`); other roles use neither;
 * - other roles (worker/reviewer/explorer): allowed only when they just issued `talk` or `report(blocker)` and await a reply;
 *   `requestedTasks` is always ignored — they have no subordinate tasks, so filtering by in-flight tasks would only cause false rejections;
 * - rejected whenever `deliver` was just called or nothing is being awaited, avoiding dangling timers and holding the worktree lock for nothing.
 */
export function checkMemberWait(input: {
	role: string | undefined;
	awaitingReply: boolean;
	hasRunningBgTasks?: boolean;
	runningBgTaskIds?: ReadonlySet<string>;
	activeWorkflowIds?: ReadonlySet<string>;
	awaitingSettlementWorkflowIds?: readonly string[];
	blockedWorkflowIds?: readonly string[];
	requestedTasks?: readonly string[];
	requestedBgTasks?: readonly string[];
	requestedWorkflowId?: string;
	requestedEvents?: readonly WaitEventType[];
	delegatedTasks: ReadonlyArray<{
		taskId?: string;
		state?: string;
		waitingDependency?: boolean;
		deliverableVersion?: number;
	}>;
}): { allowed: true } | { allowed: false; reason: string } {
	const isManager = input.role === "manager";
	const outgoingActive = isManager
		? input.delegatedTasks.filter(
				(t) =>
					Boolean(t.taskId) &&
					!t.waitingDependency &&
					(t.state === "active" || t.state === "queued"),
			)
		: [];
	const outgoingReview = isManager
		? input.delegatedTasks.filter((t) => Boolean(t.taskId) && t.state === "pending_review")
		: [];
	const runningBgSet = input.runningBgTaskIds;
	const hasRunningBg = Boolean(input.hasRunningBgTasks || (runningBgSet && runningBgSet.size > 0));
	const activeWfSet = isManager ? input.activeWorkflowIds : undefined;
	const hasRunningWf = Boolean(activeWfSet && activeWfSet.size > 0);
	const wantedWfId = isManager ? input.requestedWorkflowId?.trim() || undefined : undefined;
	if (wantedWfId) {
		if (!activeWfSet?.has(wantedWfId)) {
			return {
				allowed: false,
				reason: `Workflow "${wantedWfId}" is not currently running; inspect via get_wf({ wfId: "${wantedWfId}" }) or settle via finish_wf.`,
			};
		}
		return { allowed: true };
	}
	// `tasks` and `bgTasks` apply to managers; non-managers carrying them have those parameters ignored and fall through below.
	const wantedTasks = isManager
		? input.requestedTasks?.map((id) => id.trim()).filter(Boolean)
		: undefined;
	const wantedBgTasks = input.requestedBgTasks?.map((id) => id.trim()).filter(Boolean);
	const wantedEvents = input.requestedEvents?.filter(Boolean);

	const activeIds = new Set(outgoingActive.map((t) => t.taskId));
	const hasWantedTask = Boolean(wantedTasks?.some((id) => activeIds.has(id) || activeWfSet?.has(id)));
	const hasWantedBg = Boolean(
		wantedBgTasks?.some((id) => (runningBgSet ? runningBgSet.has(id) : hasRunningBg)),
	);
	if (wantedTasks?.length || wantedBgTasks?.length) {
		if (!hasWantedTask && !hasWantedBg) {
			if (wantedBgTasks?.length && !wantedTasks?.length) {
				return {
					allowed: false,
					reason:
						'The specified background task(s) are no longer running; no need to wait. Check bg_task({ action: "status" }), keep going, or report upward.',
				};
			}
			return {
				allowed: false,
				reason:
					"The assigned workflows/tasks have all ended or are no longer in flight; no need to wait. Settle them with finish_wf, launch new work with create_wf, or report upward.",
			};
		}
	}

	if (wantedEvents?.length) {
		const hasLiveEventSource = wantedEvents.some((ev) => {
			switch (ev) {
				case "delivery":
				case "progress":
				case "blocker":
				case "stalled":
					return isManager && (wantedTasks?.length ? hasWantedTask : outgoingActive.length > 0 || hasRunningWf);
				case "bg_complete":
				case "bg_failed":
					return wantedBgTasks?.length ? hasWantedBg : hasRunningBg;
				case "talk":
					return input.awaitingReply || (isManager && (outgoingActive.length > 0 || hasRunningWf));
				case "approval":
					return isManager && input.awaitingReply;
			}
		});
		if (!hasLiveEventSource) {
			return {
				allowed: false,
				reason: `None of the requested wait events (${wantedEvents.join(", ")}) have an active source in flight; no need to wait. Carry on with the current task, or deliver and end this turn.`,
			};
		}
		return { allowed: true };
	}

	if (wantedTasks?.length || wantedBgTasks?.length) {
		return { allowed: true };
	}
	const hasManagerInFlight = isManager && (outgoingActive.length > 0 || hasRunningBg || hasRunningWf);
	const hasOwnInFlight = hasRunningBg || hasManagerInFlight;
	if (isManager && !input.awaitingReply) {
		const awaitingIds = input.awaitingSettlementWorkflowIds ?? [];
		const blockedIds = input.blockedWorkflowIds ?? [];
		if (awaitingIds.length > 0 || blockedIds.length > 0) {
			const parts: string[] = [];
			if (awaitingIds.length > 0) parts.push(`awaiting_settlement: ${awaitingIds.join(", ")}`);
			if (blockedIds.length > 0) parts.push(`blocked: ${blockedIds.join(", ")}`);
			const bypassHint = hasManagerInFlight
				? ' Settle/unblock them first via finish_wf / update_wf / create_wf, or pass explicit targets (e.g. wait({ targets: ["<in-flight-id>"], mode: "all" })) to keep waiting on specific in-flight work.'
				: " Settle/unblock them via finish_wf / update_wf / create_wf, or deliver and end this turn.";
			return {
				allowed: false,
				reason: `Refused bare wait(): you own unhandled workflow(s) needing attention (${parts.join("; ")}).${bypassHint}`,
			};
		}
	}
	if (hasOwnInFlight || input.awaitingReply) {
		return { allowed: true };
	}
	if (isManager && outgoingReview.length > 0) {
		return {
			allowed: false,
			reason: `Nothing is in flight and no message awaits a reply, so no need to wait (${outgoingReview.length} task(s) still pending acceptance: ${outgoingReview.map((t) => t.taskId).join(", ")}). Just finish and close them, assign new work, or deliver and end this turn.`,
		};
	}
	if (isManager) {
		return {
			allowed: false,
			reason: "Nothing is in flight and no message awaits a reply; no need to wait. Carry on with the current task, or deliver and end this turn.",
		};
	}
	return {
		allowed: false,
		reason: "No collaboration message awaits a reply; no need to wait. If you already delivered for acceptance, end this turn now (calling wait would keep the task and worktree locks held).",
	};
}

/**
 * When rack sends `wait_barrier`, convergence targets `tasks` are trimmed by role.
 *
 * Only a manager has the "converge subordinate receipts by taskId" view, so it is forwarded as-is; `tasks` passed by other roles is always dropped,
 * making `mode="all"` equivalent to "no tasks" (falling back only to in-flight tasks owned by the caller),
 * and preventing non-managers from borrowing someone else's taskId and being woken by another's settlement.
 */
export function waitBarrierTasks(
	role: string | undefined,
	tasks: readonly string[] | undefined,
): string[] | undefined {
	return role === "manager" && tasks && tasks.length > 0
		? [...tasks]
		: undefined;
}

/** Forward `bgTasks` targets on `wait_barrier` for any member role (every role may own `bg_task` instances). */
export function waitBarrierBgTasks(
	_role: string | undefined,
	bgTasks: readonly string[] | undefined,
): string[] | undefined {
	return bgTasks && bgTasks.length > 0 ? [...bgTasks] : undefined;
}

/** Whether a member wait request needs a foreground `wait_barrier` notice (barrier semantics or an idle-stall wake threshold). */
export function memberWaitNeedsHostNotice(
	request: Pick<WaitRequest, "mode" | "events" | "tasks" | "bgTasks" | "idleTimeoutMs">,
): boolean {
	return (
		request.mode === "all" ||
		Boolean(request.events && request.events.length > 0) ||
		Boolean(request.tasks && request.tasks.length > 0) ||
		Boolean(request.bgTasks && request.bgTasks.length > 0) ||
		(typeof request.idleTimeoutMs === "number" && Number.isFinite(request.idleTimeoutMs))
	);
}

/** Build the role-trimmed `wait_barrier` event the rack sends to the foreground for a member wait request. */
export function buildWaitBarrierEvent(input: {
	role: string | undefined;
	generation: number;
	mode?: WaitMode;
	tasks?: readonly string[];
	bgTasks?: readonly string[];
	events?: readonly WaitEventType[];
	idleTimeoutMs?: number;
}): Extract<RackEvent, { kind: "wait_barrier" }> {
	const barrierTasks = waitBarrierTasks(input.role, input.tasks);
	const barrierBgTasks = waitBarrierBgTasks(input.role, input.bgTasks);
	const idleTimeoutMs =
		typeof input.idleTimeoutMs === "number" && Number.isFinite(input.idleTimeoutMs) && input.idleTimeoutMs > 0
			? input.idleTimeoutMs
			: undefined;
	return {
		kind: "wait_barrier",
		generation: input.generation,
		mode: input.mode ?? "any",
		...(barrierTasks ? { tasks: barrierTasks } : {}),
		...(barrierBgTasks ? { bgTasks: barrierBgTasks } : {}),
		...(input.events?.length ? { events: [...input.events] } : {}),
		...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
	};
}

/**
 * Whether a followUp hint is injected back to the initiator when `armed.skipped` fires (empty convergence / no in-flight tasks).
 *
 * Only managers need this hint: after sending `wait_barrier` they await subordinate receipts and must explicitly close out on an empty convergence;
 * worker/reviewer/explorer have no convergence notion — a real receipt arriving naturally wakes them via the rack-delivery `cancelWait`,
 * so injecting "all tasks finished" would instantly interrupt their wait with misleading text.
 * Boss's skipped path is returned straight to the wait tool by the foreground `src/extension/ordon.ts` and never passes through here.
 */
export function waitSkippedNotice(role: string | undefined): boolean {
	return role === "manager";
}

/**
 * Whether the barrier's convergence targets belong to the initiator (explicit `tasks` and the no-tasks fallback follow the same policy).
 *
 * A manager only honors in-flight tasks it issued; boss is the exception — tasks whose assigner is unrecorded or is boss count as its own,
 * so the foreground never waits forever on a historical ledger with a missing `assigner`. Tasks issued by anyone else are always dropped:
 * otherwise other people's in-flight tasks leak into `remaining` and the caller still idles until the 1-hour fallback after its own tasks are settled.
 */
export function waitBarrierOwnedBy(owner: string, task: { assigner?: string } | undefined): boolean {
	if (!task) return false;
	return owner === "boss" ? !task.assigner || task.assigner === "boss" : task.assigner === owner;
}

/** Spec shipped down for member session context compaction (controls whether the billion-context extension is loaded and the Pi native compaction cap). */
export interface MemberCompactionSpec {
	bili?: boolean;
	triggerRatio?: number;
	maxTokens?: number;
}

/** History distillation instruction for a cross-role switch (start a parentless root branch on the original session while keeping every historical billing entry). */
export interface RoleDistillSpec {
	fromRole: string;
	toRole: string;
	inlineTokenLimit?: number;
}

/** Payload of the member's dynamic `[ORDON ACTIVE]` status block (aligned with `LiveContext`'s `FreshBlock`). */

export interface MemberContextBlock {
	state: string;
	scope: string;
	lazyScope?: string;
	taskScopeBase?: string;
	taskScopeEntries?: Record<string, string>;
	/** Visible project-notes fragment inside the `[NOTES]` budget (see `OrdonState.notesSig`). */
	notesSig?: string;
	reanchor?: boolean;
}

/** Command sent by the foreground to the rack. */
export type RackCommand =
	| { id: string; type: "hello" }
	| {
			id: string;
			type: "spawn" | "cwd" | "rebind";
			name: string;
			cwd: string;
			ordonRoot?: string;
			worktreeLock?: string;
			sessionFile?: string;
			/** The foreground marked this member unusable (its recorded session path cannot be used); the rack must refuse to start it. */
			sessionFileUnavailable?: string;
			role?: Role;
			tools?: string[];
			systemPrompt?: string;
			codename?: string;
			up?: string;
			department?: string;
			parentDepartment?: string;
			generation?: number;
			model?: string;
			thinkingLevel?: ThinkingLevel;
			codemode?: boolean;
			readonlySandbox?: boolean;
			memberCompaction?: MemberCompactionSpec;
			memberExtensions?: string[];
			/** Explicit capability bit set by hosts that handle `bash_admit` member RPCs (prevents hanging when a newer rack talks to an older un-reloaded host). */
			supportsBashAdmit?: boolean;
			initialContext?: MemberContextBlock | null;
			roleDistill?: RoleDistillSpec;
			/** Whether the current task is a read-only analysis task (used to restore the task-level read-only guard when the rack relaunches). */
			readOnlyTask?: boolean;
			/** Declared `writeScope` patterns of the current task (empty/absent = unrestricted; passed through spawn/rebind so relaunches keep the guard). */
			writeScope?: WriteScopeEntry[];
	  }
	/** Update the member's dynamic `[ORDON ACTIVE]` status block (not persisted; injected by the rack-side LiveContext). */
	| { id: string; type: "context"; name: string; context: MemberContextBlock | null }
	/** Toggle the read-only analysis guard and/or declared `writeScope` of the member's current task live (no session rebuild, so the prefix cache is kept). */
	| { id: string; type: "task-mode"; name: string; readOnly?: boolean; writeScope?: WriteScopeEntry[] | null }
	| { id: string; type: "prompt"; name: string; text: string; promptId?: string; streaming?: "steer" | "followUp" }
	/** Re-arm an idle member's wait timer and attach `promptId` without triggering an LLM turn (used by `/reload`). */
	| { id: string; type: "resume-wait"; name: string; seconds: number; notifyHost?: boolean; promptId?: string }
	/** Reply only after the handover message has been written into the member's session. */
	| { id: string; type: "handover"; name: string; text: string; deliveryId: string }
	/** Append a notification (report M5): writes session history only, no model call. */
	| { id: string; type: "say"; name: string; text: string }
	| { id: string; type: "abort"; name: string }
	| { id: string; type: "release-dir"; name: string }
	| { id: string; type: "compact"; name: string; instructions?: string }
	| {
			id: string;
			type: "reset-member-context";
			name: string;
			mode: "fresh" | "distilled";
			reason?: string;
			inlineTokenLimit?: number;
			waitIdleMs?: number;
	  }
	| { id: string; type: "status"; name: string }
	| { id: string; type: "set-stream-mode"; mode: "all" | "focused"; watched?: string[] }
	| { id: string; type: "dispose"; name: string }
	| { id: string; type: "shutdown" }
	/** One-way response frame of the foreground to a member's synchronous RPC request (no outer command id). */
	| { type: "member_rpc_reply"; rpcId: string; ok: boolean; text: string; details?: Record<string, unknown> };

/** Reply the rack sends back to the foreground. */
export interface RackReply {
	id?: string;
	type: "reply";
	ok: boolean;
	data?: Record<string, unknown>;
	error?: string;
}

/** Existing seated members to move into a department right after a `hire({ departments })` batch completes. */
export interface HireDepartmentExistingMove {
	department: string;
	parent?: string;
	temporary?: boolean;
	members: string[];
}

/** Pool creation/expansion attachment carried alongside a `hire({ pools })` batch (caller's own tier). */
export interface HirePoolAttachment {
	name: string;
	role?: PoolRole;
	temporary?: boolean;
	/** Canonical names of newly hired members in this batch that belong to this pool. */
	hiredMembers: string[];
	/** Optional seated in-scope member names/codenames to attach alongside newly hired members. */
	existingMembers?: string[];
}

/** One task contract inside a batched manager `create_task` (`delegate`) RPC payload. */
export interface DelegateTaskItem {
	key?: string;
	target: string;
	task: string;
	title?: string;
	parentTaskId?: string;
	reviewOf?: string;
	followUpOf?: string;
	findingRef?: string;
	closeSource?: boolean;
	keepSourceOpen?: boolean;
	dependsOn?: TaskDependency[];
	applyDefaults?: boolean;
	goal?: string;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	context?: string;
	boundaries?: string[] | string;
	verify?: string;
	isolate?: boolean;
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: ContextMode;
}

/** File classification buckets for layered `worktree({ action: "show" })` review, ordered by default review priority. */
export const WORKTREE_FILE_CATEGORIES = ["source", "tests", "config", "docs", "other"] as const;
export type WorktreeFileCategory = (typeof WORKTREE_FILE_CATEGORIES)[number];

/** One target entry inside a batched manager `finish_task({ items })` RPC payload. */
export interface MemberFinishTaskItem {
	taskId: string;
	summary?: string;
	merge?: boolean;
	dismissedFindings?: DismissedFinding[];
}

/** Events the rack pushes proactively, already trimmed to the shape the foreground needs. */
export type RackEvent =
	| { kind: "text_delta"; text: string; thinking?: boolean; generation?: number }
	/** Low-frequency streaming liveness/phase heartbeat emitted instead of `text_delta` for unwatched members when adaptive `focused` mode is active. */
	| { kind: "stream_heartbeat"; phase: "reasoning" | "working"; generation?: number }
	/** Start/end of a model request: while a request is open, silence means waiting on the network/first packet and is not judged as a hang. */
	| { kind: "request_start"; generation?: number }
	| { kind: "request_end"; generation?: number }
	/** API auto-retry scheduled/finished by Pi SDK (carries attempt/maxAttempts/delayMs and M13-redacted reason). */
	| { kind: "retry_start"; attempt: number; maxAttempts: number; delayMs: number; reason?: string; generation?: number }
	| { kind: "retry_end"; success: boolean; attempt?: number; generation?: number }
	/** Context compaction lifecycle from Pi SDK so superiors see `compacting` instead of guessing why a member is quiet. */
	| { kind: "compaction_start"; reason?: string; generation?: number }
	| { kind: "compaction_end"; aborted?: boolean; generation?: number }
	| { kind: "tool_start"; tool: string; args?: unknown; generation?: number }
	| { kind: "tool_update"; tool: string; generation?: number }
	| { kind: "tool_end"; tool: string; isError: boolean; generation?: number }
	/** Host-verified bash check observation emitted after a trustworthy verification command finishes so results can be bound to the live worktree fingerprint. */
	| {
			kind: "verification_observed";
			generation?: number;
			command: string;
			cwd: string;
			ok: boolean;
			durationMs: number;
			outputTail?: string;
	  }
	| { kind: "agent_start"; generation?: number }
	| { kind: "agent_end"; generation?: number }
	| { kind: "waiting"; generation?: number; deadlineAt?: number }
	/** The member opened a mode="all" gather-wait or event-filtered wait barrier (and/or requested an idle-stall wake); the foreground buffers non-matching/routine receipts accordingly. */
	| {
			kind: "wait_barrier";
			generation: number;
			mode: WaitMode;
			tasks?: string[];
			bgTasks?: string[];
			events?: WaitEventType[];
			/** Effective activity-stall wakeup threshold in ms for this wait (`resolveWaitIdleTimeoutMs` resolved by the wait tool). */
			idleTimeoutMs?: number;
	  }
	/** The gather wait expired; the foreground flushes buffered receipts or wakes the member accordingly. */
	| { kind: "wait_timeout"; generation: number }
	| { kind: "settled"; id?: string; text?: string; error?: string; delivered?: boolean; generation?: number }
	| { kind: "usage"; usage: MemberUsage; cost?: MemberCost; generation?: number; distill?: boolean }
	| { kind: "turn_trace"; trace: TurnTracePayload; generation?: number }
	/** Effective model and thinking level actually active in the member's session after opening and fallback resolution. */
	| { kind: "model_info"; model?: string; thinkingLevel?: ThinkingLevel; fallback?: boolean; generation?: number }
	| { kind: "log"; text: string; generation?: number; level?: "warning" | "info" }
	/** The foreground decides where a report goes from the message's outer member name, generation and current roster. */
	| {
			kind: "report";
			generation: number;
			text: string;
			escalate: boolean;
			reportKind?: "progress" | "blocker" | "done";
			taskId?: string;
			severity?: "normal" | "critical";
			reason?: string;
	  }
	/** Formal versioned task deliverable (`deliver` tool): validated by the foreground against the **authoritative** version, then persisted atomically as `<taskId>.v<N>.md`.
	 *
	 * This is a synchronous RPC (`MemberRpcPayload`): the member is only told it succeeded once the file and the ledger pointer are both committed; a persistence or
	 * ledger failure comes back as `ok:false` (plus the authoritative version in `details`, so a stale `expectedVersion` is renumbered visibly instead of silently).
	 */
	| {
			kind: "deliver";
			requestId?: string;
			generation: number;
			taskId: string;
			fields: DeliverableFields;
			body: string;
			expectedVersion?: number;
	  }
	/** Pure conversation message (creates no workflow, does not reactivate task state, attaches no worktree; available to everyone within their authorization). */
	| { kind: "talk"; requestId: string; generation: number; target: string; text: string; taskId?: string }
	/** Unified workflow creation / single shortcut / batch / rework round (`create_wf`) for a sitting manager. */
	| ({ kind: "create_wf"; requestId: string; generation: number } & MemberCreateWfParams)
	/** Amend an in-flight running workflow node contract (`update_wf`) for a sitting manager. */
	| ({ kind: "update_wf"; requestId: string; generation: number } & MemberUpdateWfParams)
	/** Settle/merge or cancel one or more owned workflows (`finish_wf`) for a sitting manager. */
	| ({ kind: "finish_wf"; requestId: string; generation: number } & MemberFinishWfParams)
	/** A manager's hire/fire request. */
	| {
			kind: "delegate";
			/** Id of each management request. */
			requestId: string;
			generation: number;
			target: string;
			task: string;
			hire?: Array<{
				name: string;
				codename?: string;
				role?: string;
				department?: string;
				parentDepartment?: string;
				persona?: string;
				cloneFrom?: string;
				cloneFocus?: string;
				temporary?: boolean;
				departmentTemporary?: boolean;
			}>;
			/** Existing seated members to move into newly created or reinforced departments right after `hire` succeeds. */
			existingMoves?: HireDepartmentExistingMove[];
			/** Same-tier pool creations/expansions to bind right after `hire` succeeds. */
			poolAttachments?: HirePoolAttachment[];
			fire?: string[];
	  }
	/** Handover note a manager leaves for a member (omit wfId for a persistent project note; pass wfId for a workflow-scoped note auto-cleaned on finish_wf). */
	| { kind: "note"; requestId: string; generation: number; target: string; text: string; wfId?: string; taskId?: string }
	/** A manager managing its department main branch and subordinate worktrees, or a worker managing its own experimental scratch worktrees (`list`/`show`/`create`/`drop`). */
	| {
			kind: "worktree";
			requestId: string;
			generation: number;
			action: "list" | "show" | "snapshot" | "init" | "create" | "commit" | "merge" | "sync" | "drop" | "prune";
			taskId?: string;
			taskIds?: string[];
			snapshotId?: string;
			integration?: boolean;
			detail?: "summary" | "full";
			files?: string[];
			include?: WorktreeFileCategory[];
			offset?: number;
			limit?: number;
			tag?: string;
			from?: string;
			message?: string;
			keepWorktree?: boolean;
			commit?: string;
			strategy?: "no-ff" | "linear";
			units?: string[];
			onConflict?: "abort" | "keep";
			abort?: boolean;
	  }
	/** A manager reading and writing its own department board, or reading a direct sub-department board read-only. */
	| {
			kind: "board";
			requestId: string;
			generation: number;
			content?: string;
			prepend?: string;
			oldText?: string;
			newText?: string;
			department?: string;
			wfId?: string;
	  }
	/** A manager adjusting its own department and direct sub-departments within its own authority (seated members only: create/move/lead/dissolve/transfer). */
	| {
			kind: "dept";
			requestId: string;
			generation: number;
			action: "create" | "move" | "lead" | "dissolve" | "transfer";
			name?: string;
			department?: string;
			manager?: string;
			members?: string[];
			workflows?: string[];
			preview?: boolean;
			temporary?: boolean;
	  }
	/** A manager managing homogeneous worker/reviewer/explorer pools inside its own department (seated members only; use hire({ pools }) to hire into a pool). */
	| {
			kind: "pool";
			requestId: string;
			generation: number;
			action: "create" | "add" | "remove" | "dissolve" | "list";
			name?: string;
			role?: PoolRole;
			members?: string[];
			temporary?: boolean;
			releaseMembers?: boolean;
	  }
	/** A member syncing or advancing the personal plan snapshot of the current task (without re-anchoring the status block). */
	| {
			kind: "plan";
			requestId?: string;
			generation: number;
			taskId?: string;
			note?: string;
			steps?: PlanStep[];
			advance?: boolean | number;
			updatedAt: number;
	  }
	/** A manager running/inspecting/cancelling a managed asynchronous background command (`bg_task`). */
	| {
			kind: "bg_task";
			requestId: string;
			generation: number;
			action?: "start" | "list" | "status" | "cancel";
			command?: string;
			id?: string;
			label?: string;
			wfId?: string;
			taskId?: string;
			snapshotId?: string;
			timeoutSeconds?: number;
			tailLines?: number;
	  }
	/** Member non-lightweight `bash` pressure-gate lease acquire/release (non-slot OS-pressure admission). */
	| {
			kind: "bash_admit";
			requestId: string;
			generation: number;
			action: "acquire" | "release";
			leaseId: string;
			/** M13-redacted compact command summary for `/ordon bg` visibility (sent on `acquire`). */
			command?: string;
			/** Working directory where the member invoked `bash` (sent on `acquire`). */
			cwd?: string;
	  };

const RACK_EVENT_KIND_MAP: Record<RackEvent["kind"], true> = {
	text_delta: true,
	stream_heartbeat: true,
	request_start: true,
	request_end: true,
	retry_start: true,
	retry_end: true,
	compaction_start: true,
	compaction_end: true,
	tool_start: true,
	tool_update: true,
	tool_end: true,
	verification_observed: true,
	agent_start: true,
	agent_end: true,
	waiting: true,
	wait_barrier: true,
	wait_timeout: true,
	settled: true,
	usage: true,
	turn_trace: true,
	model_info: true,
	log: true,
	report: true,
	deliver: true,
	talk: true,
	create_wf: true,
	update_wf: true,
	finish_wf: true,
	delegate: true,
	note: true,
	board: true,
	worktree: true,
	dept: true,
	pool: true,
	plan: true,
	bg_task: true,
	bash_admit: true,
};

export const ALL_RACK_EVENT_KINDS = Object.keys(RACK_EVENT_KIND_MAP) as ReadonlyArray<RackEvent["kind"]>;

const RACK_EVENT_KINDS: ReadonlySet<string> = new Set(ALL_RACK_EVENT_KINDS);

/** Validate at the IPC boundary whether an inbound JSON object is a known RackEvent. */
export function isRackEvent(value: unknown): value is RackEvent {
	if (typeof value !== "object" || value === null) return false;
	const kind = (value as { kind?: unknown }).kind;
	return typeof kind === "string" && RACK_EVENT_KINDS.has(kind);
}

/** Union of management tool payloads that support synchronous request-response RPC on the member side. */
export type MemberRpcPayload = Extract<
	RackEvent,
	{
		kind:
			| "board"
			| "note"
			| "delegate"
			| "create_wf"
			| "update_wf"
			| "finish_wf"
			| "talk"
			| "worktree"
			| "dept"
			| "pool"
			| "deliver"
			| "plan"
			| "bg_task"
			| "bash_admit";
	}
>;

/** Failure semantics of a member RPC that never produced a reply.
 *
 * `pending`: still awaiting approval (the host accepted it). `unknown`: the request **was already sent**, so the host may still be running or may already have
 * persisted (never read this as an explicit rejection to retry). `not-sent`: the request never left this process (it can be retried safely).
 */
export type MemberRpcFailureStatus = "pending" | "unknown" | "not-sent";

/** Payload returned after the foreground synchronously runs a member RPC.
 *
 * On `ok:false`, `details.status` distinguishes the failure semantics (see `MemberRpcFailureStatus`); absent means an explicit rejection by the host.
 */
export interface MemberRpcReply {
	ok: boolean;
	text: string;
	details?: Record<string, unknown> & { status?: MemberRpcFailureStatus };
}

/** Default member→host RPC timeout (120s): exceeds clone-hire distillation (105s) and batch `finish_wf({ merge: true })` so valid slow RPCs do not spuriously time out and trigger retries. */
export const MEMBER_RPC_TIMEOUT_MS = 120_000;
/** Timeout for member `bash_admit` acquire RPCs waiting on host OS pressure headroom (10 minutes; cancelled immediately on abort/pause/dispose). */
export const BASH_ADMIT_RPC_TIMEOUT_MS = 10 * 60_000;

const PERSISTED_REDACTION_SKIP_KEYS = new Set([
	"type",
	"role",
	"id",
	"callId",
	"toolCallId",
	"name",
	"toolName",
	"mimeType",
	"thinkingSignature",
	"signature",
	"encrypted_content",
]);

/**
 * Redact secrets inside persisted session messages (`toolResult`, `assistant` including `toolCall.arguments`,
 * and `user`) before `SessionManager` writes them to `session.jsonl` (M13).
 *
 * Clean messages and unsupported roles are returned by exact reference with zero extra allocations;
 * binary `image` blocks (`{ type: "image", data }`) and opaque protocol metadata (`thinkingSignature`,
 * `signature`, `encrypted_content`, `id`, `toolCallId`, ...) are preserved untouched.
 */
export function redactSessionMessageForPersistence<T>(message: T, redact: (text: string) => string): T {
	if (!message || typeof message !== "object") return message;
	const msg = message as Record<string, unknown>;
	if (msg.role !== "toolResult" && msg.role !== "assistant" && msg.role !== "user") return message;
	const redactNode = (val: unknown, depth: number): { value: unknown; changed: boolean } => {
		if (depth > 8) return { value: val, changed: false };
		if (typeof val === "string") {
			const next = redact(val);
			return { value: next, changed: next !== val };
		}
		if (Array.isArray(val)) {
			let arrChanged = false;
			const mapped = val.map((item) => {
				const res = redactNode(item, depth + 1);
				if (res.changed) arrChanged = true;
				return res.value;
			});
			return { value: arrChanged ? mapped : val, changed: arrChanged };
		}
		if (val && typeof val === "object") {
			const rec = val as Record<string, unknown>;
			if (rec.type === "image" && typeof rec.data === "string") return { value: val, changed: false };
			let objChanged = false;
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(rec)) {
				if (PERSISTED_REDACTION_SKIP_KEYS.has(k)) {
					out[k] = v;
					continue;
				}
				const res = redactNode(v, depth + 1);
				if (res.changed) objChanged = true;
				out[k] = res.value;
			}
			return { value: objChanged ? out : val, changed: objChanged };
		}
		return { value: val, changed: false };
	};
	let changed = false;
	const out: Record<string, unknown> = { ...msg };
	for (const key of ["content", "details", "structuredContent", "errorMessage"] as const) {
		if (!(key in msg)) continue;
		const res = redactNode(msg[key], 0);
		if (res.changed) {
			changed = true;
			out[key] = res.value;
		}
	}
	return (changed ? out : message) as T;
}

/** Unified receipt for a member RPC wait timeout: only the local wait entry is dropped while the host may still be running or may already have persisted, so the semantics must be "result unknown".
 * The body carries the original request id (so the model-visible `content` can be correlated with the request too), consistent with `details`.
 */
export function memberRpcTimeoutReply(timeoutMs: number, requestId?: string): MemberRpcReply {
	const seconds = Math.round(timeoutMs / 1000);
	const request = requestId ? `, request ${requestId}` : "";
	return {
		ok: false,
		text: `Timed out waiting for the foreground response (>${seconds}s${request}); the host may still be running or may already have persisted (result unknown). Check the state first instead of retrying directly.`,
		details: { status: "unknown", timeoutMs },
	};
}

/** The request never reached the foreground (a pre-send refusal or a failed write): retrying it is safe. */
export function memberRpcNotSentReply(reason: string, requestId?: string): MemberRpcReply {
	const request = requestId ? ` (request ${requestId})` : "";
	return {
		ok: false,
		text: `${reason} This request never reached the foreground, so nothing was executed and retrying it is safe.${request}`,
		details: { status: "not-sent" },
	};
}

/** The request **was already sent** and then cancelled (aborted session, closing rack, dropped input pipe): its outcome is unknown, so retrying must not be read as an explicit rejection. */
export function memberRpcCancelReply(reason: string, requestId?: string): MemberRpcReply {
	const request = requestId ? ` (request ${requestId})` : "";
	return {
		ok: false,
		text: `${reason} This request had already been sent to the foreground, so its outcome is unknown: it may have been executed or even persisted before the cancellation. Check the task state first instead of retrying directly.${request}`,
		details: { status: "unknown" },
	};
}

/** Frame pushed by the rack. */
export type RackFrame =
	| RackReply
	| { type: "event"; name: string; event: RackEvent }
	| { type: "member_rpc"; rpcId: string; name: string; request: MemberRpcPayload }
	| { type: "fatal"; error: string };

/**
 * Role → tool set.
 *
 * Roles are not disciplined by prompts; the SDK simply withholds tools:
 * - `manager` additionally gets hire/fire/talk/note/report, so it really can split work and assign people (within its own department only);
 * - `reviewer` is read-only plus test runs; `write`/`edit` are simply not in its allow list;
 * - `explorer` is read-only investigation plus sandboxed bash, with `bili` disabled and per-task distilled context resets.
 *
 * These tools are registered by rack inside the subprocess (see src/rack/rack.ts); the foreground is not involved.
 */
export const ROLE_TOOLS: Record<Exclude<Role, "boss">, readonly string[]> = {
	manager: ["read", "write", "edit", "grep", "find", "ls", "bash", "codemode", "board", "hire", "fire", "dept", "pool", "create_wf", "update_wf", "finish_wf", "get_wf", "plan", "worktree", "bg_task", "talk", "note", "deliver", "report", "wait"],
	worker: ["read", "write", "edit", "grep", "find", "bash", "ls", "codemode", "get_wf", "plan", "worktree", "bg_task", "talk", "deliver", "report", "wait"],
	reviewer: ["read", "grep", "find", "ls", "bash", "codemode", "get_wf", "plan", "bg_task", "talk", "deliver", "report", "wait"],
	explorer: ["read", "grep", "find", "ls", "bash", "codemode", "get_wf", "plan", "bg_task", "talk", "deliver", "report", "wait"],
};

/** Backwards-compatible name: worker's tool set is the default tool set. */
export const WORKER_TOOLS = ROLE_TOOLS.worker;

/** Return the tool set of a role; unknown roles fall back to worker (role is a free-form field on the roster). */
export function toolsForRole(role: string | undefined): string[] {
	if (role === "manager" || role === "reviewer" || role === "explorer" || role === "worker") {
		return [...ROLE_TOOLS[role]];
	}
	return [...ROLE_TOOLS.worker];
}

/** Recognize the externally loaded MCP tool name from Pi's lazy loading (`mcp__<server>__<tool>`). */
export function isMcpToolName(name: string): boolean {
	return /^mcp__/i.test(name);
}

const READ_ONLY_MEMBER_ROLES = new Set(["reviewer", "explorer"]);

/** Custom session entry type storing an explorer's distilled project understanding on a clean root branch (`parentId: null`). */
export const EXPLORER_SEED_TYPE = "ordon-explorer-seed";

/** Custom session marker appended when an explorer resets to a clean root branch with no prior/distilled seed. */
export const EXPLORER_RESET_TYPE = "ordon-explorer-reset";

/** Custom session marker appended when a member's context is explicitly reset via `contextMode: "fresh" | "distilled"` onto a clean root branch (`parentId: null`) while preserving all historical billing entries. */
export const CONTEXT_RESET_TYPE = "ordon-context-reset";

/** Allowed values for the orthogonal Context dimension (`create_task` / `rework_task`). */
export const CONTEXT_MODES = ["continue", "fresh", "distilled"] as const;
export type ContextMode = (typeof CONTEXT_MODES)[number];

/** Role defaults when `contextMode` is omitted (preserves existing behavior across all four roles). */
export const DEFAULT_ROLE_CONTEXT_MODE: Readonly<Record<Role, ContextMode>> = {
	boss: "continue",
	worker: "continue",
	reviewer: "continue",
	explorer: "distilled",
	manager: "continue",
};

const CONTEXT_MODE_SET = new Set<string>(CONTEXT_MODES);

export function isContextMode(value: unknown): value is ContextMode {
	return typeof value === "string" && CONTEXT_MODE_SET.has(value);
}

/** Strict validation at tool/RPC boundaries: rejects unknown values with a clear error message. */
export function parseContextModeStrict(value: unknown): { ok: true; mode?: ContextMode } | { ok: false; message: string } {
	if (value === undefined || value === null || value === "") return { ok: true, mode: undefined };
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (!normalized) return { ok: true, mode: undefined };
		if (CONTEXT_MODE_SET.has(normalized)) return { ok: true, mode: normalized as ContextMode };
	}
	return {
		ok: false,
		message: `Invalid contextMode (${JSON.stringify(value)}): expected one of ${CONTEXT_MODES.join(" | ")}.`,
	};
}

/** Resolve the effective context mode for a role when an explicit `contextMode` may be omitted. */
export function resolveEffectiveContextMode(explicit: ContextMode | undefined, role: Role | undefined): ContextMode {
	if (explicit) return explicit;
	return role ? (DEFAULT_ROLE_CONTEXT_MODE[role] ?? "continue") : "continue";
}

/** Baseline / floor character budget for an explorer's distilled project-understanding seed carried across task resets. */
export const EXPLORER_SEED_MAX_CHARS = 5000;
/** Minimum character budget floor when dynamically deriving explorer seed limits from a model's context window. */
export const EXPLORER_SEED_MIN_CHARS = EXPLORER_SEED_MAX_CHARS;
/** Hard upper ceiling (chars, ~8k tokens) so 1M-window models never bloat the lightweight structure map. */
export const EXPLORER_SEED_CEILING_CHARS = 32_000;
/** Fraction of the active model's context window allocated to the explorer structure map (10%). */
export const EXPLORER_SEED_WINDOW_RATIO = 0.1;
/** Fraction of the active model's single-turn output limit (`maxTokens`) respected so distillation does not hit `length`. */
export const EXPLORER_SEED_OUTPUT_RATIO = 0.6;
/** Conservative token-to-character multiplier consistent with `estimateTextTokens` (`chars / 4`). */
export const EXPLORER_SEED_CHARS_PER_TOKEN = 4;
/** Soft target ratio advertised in the prompt so the model stays comfortably below the hard truncation ceiling. */
export const EXPLORER_SEED_SOFT_RATIO = 0.8;
/** Default distillation timeout (ms) for compact seeds (<= 10k chars). */
export const EXPLORER_DISTILL_DEFAULT_TIMEOUT_MS = 60_000;
/** Extended distillation timeout (ms) when the dynamic seed budget exceeds 10k chars. */
export const EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS = 120_000;

/**
 * Derive an explorer's distilled structure-map character ceiling from its active model's `contextWindow` (10%),
 * bounded below by `EXPLORER_SEED_MIN_CHARS` (5,000), bounded above by `EXPLORER_SEED_CEILING_CHARS` (32,000),
 * and also capped at 60% of `model.maxTokens` when available so single-turn distillation does not clip mid-sentence.
 */
export function computeExplorerSeedMaxChars(model?: { contextWindow?: number; maxTokens?: number }): number {
	const ctx = model?.contextWindow;
	if (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0) {
		return EXPLORER_SEED_MAX_CHARS;
	}
	const windowChars = Math.floor(ctx * EXPLORER_SEED_WINDOW_RATIO * EXPLORER_SEED_CHARS_PER_TOKEN);
	const outTokens = model?.maxTokens;
	const outputChars =
		typeof outTokens === "number" && Number.isFinite(outTokens) && outTokens > 0
			? Math.floor(outTokens * EXPLORER_SEED_OUTPUT_RATIO * EXPLORER_SEED_CHARS_PER_TOKEN)
			: Number.POSITIVE_INFINITY;
	const raw = Math.min(windowChars, outputChars);
	return Math.max(EXPLORER_SEED_MIN_CHARS, Math.min(EXPLORER_SEED_CEILING_CHARS, raw));
}

/** Choose a distillation turn timeout matched to the seed budget so larger structure maps do not abort prematurely. */
export function computeExplorerDistillTimeoutMs(maxChars: number): number {
	return maxChars > 10_000 ? EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS : EXPLORER_DISTILL_DEFAULT_TIMEOUT_MS;
}

/**
 * Build the in-cache distillation prompt for an `explorer` session with the effective character budget.
 * For budgets above the baseline floor, advertises an 80% soft target alongside the hard cap so the model
 * stays concise without hitting hard tail clipping.
 */
export function buildExplorerDistillPrompt(maxChars: number = EXPLORER_SEED_MAX_CHARS): string {
	const limit = Math.max(200, Math.floor(maxChars));
	const budgetClause =
		limit > EXPLORER_SEED_MAX_CHARS
			? `aim for ~${Math.floor(limit * EXPLORER_SEED_SOFT_RATIO)} characters, hard limit: ${limit} characters; plain markdown, do NOT call any tools`
			: `hard limit: ${limit} characters; plain markdown, do NOT call any tools`;
	return [
		"[ordon explorer context distillation]",
		`Before clearing this session for the next task, output ONLY a concise reusable **project-structure map** (${budgetClause}).`,
		"Merge any prior project-structure map with newly verified structural facts: directory/corpus layout, key file paths and entry points (`path:line`), module/section boundaries, check/test commands, and static contracts.",
		"HARD EXCLUSION — preserve ZERO conclusions or verdicts: do NOT keep any task verdict, acceptance outcome, root-cause finding, bug list, claim that anything is fixed/working/clean, hypothesis, dead end, or command output. The next task must start with zero-bias newcomer eyes.",
		"Output only the updated structural map.",
	].join("\n");
}

/**
 * Baseline in-cache distillation prompt (5,000-char floor) retained for backwards compatibility.
 */
export const EXPLORER_DISTILL_PROMPT = buildExplorerDistillPrompt(EXPLORER_SEED_MAX_CHARS);

/**
 * `tool_call` boundary guard for read-only roles (reviewer / explorer):
 * - prevents bypassing `ROLE_TOOLS` through `codemode` (deferred tool passthrough) to call external `mcp__*` or file-writing/executing tools;
 * - `manager` and `worker` follow Pi's trust model and are allowed (root-main-directory protection for `manager` is a directory guard in `worktree-guard.ts`).
 */
export function checkReadOnlyRoleToolCall(
	role: string | undefined,
	record: { toolName?: string },
): { block: true; reason: string } | undefined {
	if (!role || !READ_ONLY_MEMBER_ROLES.has(role)) return undefined;
	const name = record.toolName ?? "";
	if (!name) return undefined;
	if (isMcpToolName(name)) {
		return {
			block: true,
			reason: `Role ${role} is a read-only/management role: calling external MCP tool ${name} directly or via codemode is forbidden; delegate work on external systems to a worker.`,
		};
	}
	if (name === "write" || name === "edit") {
		return {
			block: true,
			reason: `Role ${role} may not call ${name} to modify files directly; delegate code changes to a worker.`,
		};
	}
	if (role === "explorer" && isBiliToolName(name)) {
		return {
			block: true,
			reason: `Role explorer does not use bili compaction tool ${name}; context resets cleanly via post-task distillation.`,
		};
	}
	return undefined;
}

/**
 * Decide whether a member's `report(kind="done")` should seal the remainder of the current turn
 * and defer emitting the `report` frame until `agent_settled` (after final `usage` has been pushed).
 *
 * Deferring & sealing applies only to a non-escalated `report(done)` on the member's sole remaining
 * active task while the member is mid-turn (`busy`). Queued tasks do not keep the turn open: they are only
 * activated after the current turn settles, and sealing lets the next task switch in promptly.
 * - Prevents post-done tool sprees (e.g. extra `bash`/`plan` calls mutating an already-submitted worktree),
 * - Guarantees final turn usage (both the report turn and closing stop turn) reaches the host BEFORE
 *   the superior is woken to run `worktree(merge)` / `finish_task(done)`,
 * - Leaves concurrent multi-task turns and critical escalations immediate.
 *
 * The steer deliberately **overrides** the seal: `src/rack/rack.ts` clears this state on every new push
 * (`flushPendingSteers`: `doneSealedTaskId = undefined` + `flushDeferredDoneReports`, and the prompt path before
 * `submitPrompt`). A seal is only valid for the closing tail of the turn the member submitted in — a steer arriving
 * mid-turn is a new instruction from the superior: its tool calls must not be swallowed by a guard aimed at the previous
 * submission, and the deferred `report(done)` frame is flushed first so the superior receives the receipt before the new
 * turn starts.
 */
export function shouldDeferAndSealDoneReport(input: {
	busy: boolean;
	escalate: boolean;
	taskId?: string;
	openTasks: ReadonlyArray<{ taskId?: string; state?: string }>;
}): boolean {
	if (!input.busy || input.escalate) return false;
	const submittedId = input.taskId?.trim();
	if (!submittedId) return false;
	const otherActionable = input.openTasks.some((t) => {
		const id = t.taskId?.trim();
		if (!id || id === submittedId) return false;
		return t.state === undefined || t.state === "active";
	});
	return !otherActionable;
}

/**
 * `tool_call` guard active after a member has submitted `deliver` / `report(kind="done")` on its sole active task:
 * blocks any further tool calls in the same closing batch and marks them `terminate: true` so the worktree stays
 * frozen and the turn ends immediately without an extra stop-tail LLM round.
 */
export interface ClosingTurnSeal {
	generation?: number;
	doneSealedTaskId?: string;
}

/**
 * Seal the closing turn after a committed deliver. A real member delivers over `member_rpc`, which never produces an `event.kind === "deliver"` frame
 * for the event path below to seal on, so both paths must converge on this one state. Returns false when the seal belongs to another generation.
 */
export function sealClosingTurn(seal: ClosingTurnSeal, generation: number, taskId: string): boolean {
	if (seal.generation !== undefined && seal.generation !== generation) return false;
	seal.doneSealedTaskId = taskId;
	return true;
}

/**
 * Seal the closing turn for an RPC `deliver` — the one path that never raises an `event.kind === "deliver"` frame.
 * It must carry the same sole-task condition as the event path: a member holding a queued task delivers the first one, and an unconditional seal would
 * hard-block every later tool call of the second task (its `read`/`deliver`/`report` all refused) until the turn ends.
 */
export function sealDeliveredTurn(
	seal: ClosingTurnSeal,
	generation: number,
	taskId: string,
	input: { busy: boolean; openTasks: ReadonlyArray<{ taskId?: string; state?: string }> },
): boolean {
	if (!shouldDeferAndSealDoneReport({ busy: input.busy, escalate: false, taskId, openTasks: input.openTasks })) return false;
	return sealClosingTurn(seal, generation, taskId);
}

export function checkPostDoneToolCall(
	sealedTaskId: string | undefined,
	record: { toolName?: string },
): { block: true; reason: string; terminate: true } | undefined {
	if (!sealedTaskId) return undefined;
	const toolName = record.toolName?.trim() || "more tools";
	// Pure read-only `get_wf` batched alongside `deliver` in the same assistant turn has zero side effects and does
	// not keep the turn open (`shouldFinishTurnEarly` still ends the turn right after the batch), so let it run
	// cleanly instead of surfacing a spurious `isError`.
	if (toolName === "get_wf") return undefined;
	return {
		block: true,
		reason: `Task ${sealedTaskId} was already submitted via deliver; do not call ${toolName} — this turn is terminating now so your superior can review and merge.`,
		terminate: true,
	};
}

/**
 * Safety net for Pi's `session.agent.finishTurn`: Pi's `shouldTerminateToolBatch` only ends a turn automatically
 * when EVERY tool call in the assistant message returns `terminate: true`. When a member pairs bookkeeping or
 * dispatch tools (`plan`, `board`, `create_wf`, `talk`, etc.) with a terminal `deliver` (`doneSealedTaskId`) or
 * `wait()` (`hasPendingWait`), returning `true` here ends the turn immediately without a wasted stop-tail LLM round —
 * and for `wait()`, prevents the spurious follow-up `turn_start` from cancelling `entry.wait` and falsely failing
 * a manager's workflow step with `"Step turn ended without calling deliver."`.
 *
 * When `hasPendingWait` is set alongside a sibling tool error (`isError === true`), returns `false` so the model
 * sees the error and can recover instead of parking silently.
 */
export function shouldFinishTurnEarly(input: {
	doneSealedTaskId: string | undefined;
	hasPendingWait: boolean;
	toolResults?: ReadonlyArray<{ isError?: boolean }>;
}): boolean {
	if (input.doneSealedTaskId) return true;
	if (!input.hasPendingWait) return false;
	const results = input.toolResults ?? [];
	return !results.some((r) => r.isError === true);
}

export interface InflightPrompt {
	text: string;
	from: number;
	/**
	 * Registered by `resume-wait`: the member is idle in a restored `wait`, so there is no user turn to match by text
	 * and the wake comes from a custom (`ordon-receipt` / talk) message. Its answer is the assistant replies right
	 * after `from`, stopping before the next user turn so a task dispatched afterwards still owns its own turn.
	 */
	resumeWait?: boolean;
}

export interface SlicedPromptAnswer {
	id: string;
	text: string;
	error?: string;
}

function isUserTurn(message: Record<string, unknown>): boolean {
	return message.role === "user";
}

function userTurnText(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as Array<Record<string, unknown>>) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

/** True when another tracked job matches this user turn's body, so an empty-text sentinel must not consume it. */
function userTurnClaimedByOtherJob(
	messages: ReadonlyArray<Record<string, unknown>>,
	jobs: ReadonlyArray<readonly [string, InflightPrompt]>,
	index: number,
	selfIndex: number,
): boolean {
	const text = userTurnText(messages[index]!);
	if (!text) return false;
	return jobs.some(([, job], j) => j !== selfIndex && job.text !== "" && job.text === text);
}

/**
 * Slice every tracked assignment in this turn into its replies and terminal error by delivery range.
 *
 * - only genuine `role === "user"` messages count as task boundaries (`ordon-receipt` and other `role === "custom"` messages do not split ranges);
 * - if untracked `user` notifications are interleaved after the start offset (e.g. an `insert` without `promptId`) and a later `user` message matches the current task's original text,
 *   jump to that `user` turn to avoid attributing the wrong reply;
 * - if the last `assistant` message inside that task range ended with `stopReason === "error"` (e.g. an upstream stream cut,
 *   `upstream_stream_interrupted`), pass through `errorMessage` (or a fallback text) as `error`, so it is not disguised as
 *   `status: "unknown"` / `(no text output)`;
 * - when a non-empty body has no `user` turn with matching original text (session compacted and rebuilt, template expansion rewrote the body, delivery was dequeued, etc.),
 *   do not borrow replies from the adjacent untracked range; return an empty body, keep the cursor, and later tasks with matching bodies still align accurately;
 * - a `resumeWait` sentinel (restored wait woken by a custom receipt/talk message) slices assistant replies from `from` up to the next `user` turn,
 *   and a legacy empty-text sentinel never consumes a `user` turn whose text another tracked job claims.
 */
export function sliceInflightAnswers(
	messages: ReadonlyArray<Record<string, unknown>>,
	jobs: ReadonlyArray<readonly [string, InflightPrompt]>,
): SlicedPromptAnswer[] {
	if (jobs.length === 0) return [];
	let cursor = 0;
	const out: SlicedPromptAnswer[] = [];
	for (let j = 0; j < jobs.length; j += 1) {
		const [id, job] = jobs[j]!;
		// Each job owns its own delivery offset: an empty-body job must start scanning at `from`, never at a stale cursor that
		// still sits before it, otherwise it slices the reply of an earlier user turn as its own result.
		cursor = Math.max(cursor, job.from);
		let start: number;
		let end: number;
		if (job.text) {
			while (cursor < messages.length && !isUserTurn(messages[cursor]!)) cursor += 1;
			let matched = cursor < messages.length && userTurnText(messages[cursor]!) === job.text;
			if (!matched) {
				for (let probe = cursor + 1; probe < messages.length; probe += 1) {
					if (isUserTurn(messages[probe]!) && userTurnText(messages[probe]!) === job.text) {
						cursor = probe;
						matched = true;
						break;
					}
				}
			}
			if (!matched) {
				// A tracked task cannot find its own user turn in the session (compaction rebuilt history, template expansion rewrote the body,
				// delivery was dequeued, etc.): never mistake the reply of a neighbouring untracked notification for its result (wrong attribution),
				// report an empty body truthfully; the cursor stays put so later genuinely matching tasks still align accurately.
				out.push({ id, text: "" });
				continue;
			}
			start = cursor + 1;
			end = start;
			while (end < messages.length && !isUserTurn(messages[end]!)) end += 1;
		} else if (job.resumeWait) {
			// A resume-wait sentinel has no user turn to anchor on: it was registered while the member was idle in `wait`
			// and is woken by a custom (`ordon-receipt` / talk) message. Collect assistant replies from `from` up to the
			// next user turn, and leave that turn (and its reply) for a later tracked job to claim.
			start = cursor;
			end = start;
			while (end < messages.length && !isUserTurn(messages[end]!)) end += 1;
		} else {
			// wait-settled sentinel: keep the existing range semantics (anchor after the next user turn), but never consume
			// a user turn whose reply belongs to another tracked job's text (e.g. a task dispatched after the sentinel).
			while (cursor < messages.length && !isUserTurn(messages[cursor]!)) cursor += 1;
			if (cursor < messages.length && userTurnClaimedByOtherJob(messages, jobs, cursor, j)) {
				out.push({ id, text: "" });
				continue;
			}
			start = cursor + 1;
			end = start;
			while (end < messages.length && !isUserTurn(messages[end]!)) end += 1;
		}
		const collected: string[] = [];
		let lastAssistant: Record<string, unknown> | undefined;
		for (let index = start; index < end; index += 1) {
			const message = messages[index]!;
			if (message.role !== "assistant") continue;
			lastAssistant = message;
			for (const block of (message.content as Array<Record<string, unknown>>) ?? []) {
				if (block.type === "text" && typeof block.text === "string") collected.push(block.text);
			}
		}
		const text = collected.join("\n").trim();
		let error: string | undefined;
		if (lastAssistant?.stopReason === "error") {
			const rawError = typeof lastAssistant.errorMessage === "string" ? lastAssistant.errorMessage.trim() : "";
			error = rawError || "assistant response error";
		}
		out.push({ id, text, ...(error ? { error } : {}) });
		cursor = end;
	}
	return out;
}

/**
 * Serialize the pre-check entry of the same session (shared by `prompt` and `sendCustomMessage`).
 *
 * Pi's `AgentSession.prompt()` is still asynchronous during `_preparePrompt()`, and `_isAgentRunActive`
 * only becomes `true` once `_startRun()` is entered. If two inputs pass `_preparePrompt()` concurrently, both judge the session as idle and
 * enter `_startRun()` concurrently; when the second one throws `already processing` in `agent.prompt()`, the `finally`
 * `_emitAgentSettled()` overwrites `_isAgentRunActive` with `false`, collapsing many later turns in a row.
 *
 * This gate guarantees that the later input must wait until the earlier pre-check lands (entering `started`/`queued`/`handled` or exiting with an error)
 * before calling the underlying session entry, while the `pending` set is kept so `abortMember` can await them uniformly.
 */
export function createPromptGate(): {
	readonly pending: Set<Promise<void>>;
	enqueue: <T>(run: (release: () => void) => Promise<T>) => Promise<T>;
} {
	const pending = new Set<Promise<void>>();
	let tail: Promise<void> = Promise.resolve();
	return {
		pending,
		enqueue<T>(run: (release: () => void) => Promise<T>): Promise<T> {
			const prev = tail;
			let signalReady!: () => void;
			let released = false;
			const ready = new Promise<void>((resolve) => {
				signalReady = resolve;
			});
			const release = () => {
				if (released) return;
				released = true;
				pending.delete(ready);
				signalReady();
			};
			pending.add(ready);
			tail = ready;
			return (async () => {
				await prev;
				return await run(release);
			})().finally(release);
		},
	};
}

/**
 * Member-side `steer` merge queue: while a member is executing the current turn, multiple concurrent `steer` texts are buffered
 * and merged into one injected message in arrival order with `\n\n---\n\n` at `turn_end` (or the `agent_settled` / idle fallbacks).
 */
export function createSteerQueue(): {
	readonly size: number;
	push: (text: string) => number;
	drain: () => string | undefined;
	clear: () => void;
} {
	const items: string[] = [];
	return {
		get size() {
			return items.length;
		},
		push(text: string): number {
			items.push(text);
			return items.length;
		},
		drain(): string | undefined {
			if (items.length === 0) return undefined;
			return items.splice(0).join("\n\n---\n\n");
		},
		clear(): void {
			items.length = 0;
		},
	};
}

/** Human-readable description of a role, for errors and the panel. `lang` defaults to `zh`, so existing callers' output is unchanged. */
export function roleLabel(role: string, lang: OrdonLanguage = "zh"): string {
	if (lang !== "zh") {
		switch (role) {
			case "manager":
				return "Manager";
			case "reviewer":
				return "Reviewer";
			case "explorer":
				return "Explorer";
			case "boss":
				return "Boss";
			default:
				return "Worker";
		}
	}
	switch (role) {
		case "manager":
			return "主管";
		case "reviewer":
			return "审查";
		case "explorer":
			return "探索";
		case "boss":
			return "boss";
		default:
			return "成员";
	}
}

/** One-line summary of a member in the fullscreen panel. */
export interface MemberLine {
	name: string;
	codename: string;
	role: string;
	department: string;
	state: string;
	currentTool?: string;
	lastText?: string;
}

/** Maximum characters of one `talk` message body (counted after `trim()`). */
export const TALK_MAX_CHARS = 400;

const TALK_INVISIBLE = /[\u200b\u200c\u200d\u2060]/gu;

/** Validate a `talk` body: reject empty/zero-width-only strings and oversized pastes (code snippets, long logs). */
export function validateTalkText(raw: unknown): { ok: true; text: string } | { ok: false; message: string } {
	const text = typeof raw === "string" ? raw : String(raw ?? "");
	if (text.replace(TALK_INVISIBLE, "").trim().length === 0) {
		return { ok: false, message: "talk text must not be empty" };
	}
	const clean = text.trim();
	if (clean.length > TALK_MAX_CHARS) {
		return {
			ok: false,
			message: `talk text too long (${clean.length}/${TALK_MAX_CHARS} chars): talk is only for in-flight course-correction or blocking clarification, never paste code snippets or raw logs; use create_wf({ wfId, ... }) for rework rounds, and put long background in board / note or pass just file:line.`,
		};
	}
	return { ok: true, text: clean };
}

/** Tool names registered by the `billion-context` (bili) extension; never exposed or registered for `explorer` (or when `memberCompaction.bili` is false). */
export const BILI_TOOL_NAMES = [
	"compress",
	"decompress",
	"search_context",
	"acp_status",
	"acp_cache",
	"acp_read_original_image",
	"acp_rule",
] as const;

const BILI_TOOL_SET = new Set<string>(BILI_TOOL_NAMES);

export function isBiliToolName(name: string): boolean {
	return BILI_TOOL_SET.has(name);
}

const BILI_EXTENSION_RE = /(?:^|[\\/:])(?:pi-)?(?:billion-context|bili)(?:[\\/@]|\.[cm]?[jt]s$|$)/i;

/** Recognize a `billion-context` / `bili` package or extension entry in Pi's `settings.json` (`string` or `{ source }`). */
export function isBiliPackageSource(entry: unknown): boolean {
	const raw =
		typeof entry === "string"
			? entry
			: entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string"
				? (entry as { source: string }).source
				: undefined;
	if (!raw) return false;
	return BILI_EXTENSION_RE.test(raw.trim());
}

/** Recognize the user's installed `billion-context` (bili) extension (path match or signature tool-set match, tolerating renamed/symlinked installs and minimal tool configs). */
export function isBiliExtension(ext: { path?: string; resolvedPath?: string; tools?: ReadonlyMap<string, unknown> }): boolean {
	if (typeof ext.resolvedPath === "string" && BILI_EXTENSION_RE.test(ext.resolvedPath)) return true;
	if (typeof ext.path === "string" && BILI_EXTENSION_RE.test(ext.path)) return true;
	if (ext.tools) {
		if (
			ext.tools.has("acp_status") ||
			ext.tools.has("acp_cache") ||
			ext.tools.has("acp_rule") ||
			ext.tools.has("acp_read_original_image")
		) {
			return true;
		}
		if (ext.tools.has("compress") && (ext.tools.has("search_context") || ext.tools.has("decompress"))) {
			return true;
		}
	}
	return false;
}

/**
 * Normalize member compaction config (lenient protocol-level parsing; defaults match `DEFAULT_CONFIG.memberCompaction`).
 */
export function normalizeMemberCompaction(raw: unknown): { bili: boolean; triggerRatio: number; maxTokens?: number } {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
	const bili = typeof rec?.bili === "boolean" ? rec.bili : true;
	let triggerRatio = 0.7;
	if (typeof rec?.triggerRatio === "number" && Number.isFinite(rec.triggerRatio)) {
		if (rec.triggerRatio === 0 || (rec.triggerRatio >= 0.1 && rec.triggerRatio <= 0.99)) {
			triggerRatio = rec.triggerRatio;
		}
	}
	let maxTokens: number | undefined;
	if (typeof rec?.maxTokens === "number" && Number.isFinite(rec.maxTokens) && rec.maxTokens >= 10_000) {
		maxTokens = Math.floor(rec.maxTokens);
	}
	return {
		bili,
		triggerRatio,
		...(maxTokens !== undefined ? { maxTokens } : {}),
	};
}

/**
 * Default context ceiling and Pi native compaction trigger ratio for `explorer`.
 *
 * Explorer disables `bili` so long investigations keep verbatim line-level evidence and high prefix-cache hit rates,
 * while capping runaway growth on huge-window models (e.g. 1M) at `300k × 90% = 270k` (and triggering at 90% on smaller
 * windows such as `200k → 180k`). An explicit `memberCompaction.maxTokens` override still takes precedence.
 */
export const EXPLORER_COMPACTION_CONTEXT_CAP = 300_000;
export const EXPLORER_COMPACTION_TRIGGER_RATIO = 0.9;
export const EXPLORER_COMPACTION_MAX_TOKENS = Math.floor(
	EXPLORER_COMPACTION_CONTEXT_CAP * EXPLORER_COMPACTION_TRIGGER_RATIO,
);

/** Derive the effective member compaction spec for a given role. */
export function resolveRoleCompactionSpec(
	role: string,
	compaction: { bili: boolean; triggerRatio: number; maxTokens?: number },
): { bili: boolean; triggerRatio: number; maxTokens?: number } {
	if (role !== "explorer") return compaction;
	return {
		bili: false,
		triggerRatio: compaction.triggerRatio === 0 ? 0 : EXPLORER_COMPACTION_TRIGGER_RATIO,
		maxTokens: compaction.maxTokens ?? EXPLORER_COMPACTION_MAX_TOKENS,
	};
}

/**
 * Compute the `reserveTokens` that Pi's native auto-compaction uses.
 *
 * Pi's native trigger is `contextTokens > contextWindow - reserveTokens`.
 * This function combines `triggerRatio` (e.g. 0.7 → 70% of the context window) with the optional `maxTokens`, taking the tighter trigger ceiling,
 * while honoring a tighter `baseReserveTokens` the user already configured in Pi `settings.json`, and using `keepRecentTokens + 4000`
 * as a floor so compaction does not immediately re-trigger in a loop.
 */
export function computeCompactionReserveTokens(
	contextWindow: number | undefined,
	baseReserveTokens: number,
	keepRecentTokens: number,
	compaction?: MemberCompactionSpec,
): number {
	const baseReserve = Number.isFinite(baseReserveTokens) && baseReserveTokens >= 0 ? Math.floor(baseReserveTokens) : 16_384;
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return baseReserve;
	}
	const windowTokens = Math.floor(contextWindow);
	const baseTrigger = Math.max(0, windowTokens - baseReserve);
	let limit = baseTrigger;
	const ratio = compaction?.triggerRatio;
	if (typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0 && ratio < 1) {
		limit = Math.min(limit, Math.floor(windowTokens * ratio));
	}
	const maxTokens = compaction?.maxTokens;
	if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
		limit = Math.min(limit, Math.floor(maxTokens));
	}
	const keepRecent = Number.isFinite(keepRecentTokens) && keepRecentTokens >= 0 ? Math.floor(keepRecentTokens) : 20_000;
	const minSafeTrigger = Math.min(baseTrigger, keepRecent + 4_000);
	const effectiveTrigger = Math.max(minSafeTrigger, limit);
	return Math.max(baseReserve, windowTokens - effectiveTrigger);
}
