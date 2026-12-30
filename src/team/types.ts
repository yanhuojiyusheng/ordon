import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "../rack/model-spec.ts";

export { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel };

/**
 * Sender labels the ledger reads as "the user dispatched this directly" (`src/workflow/user-origin.ts`): `assigner === "user"`
 * plus the foreground labels `you` / `user` and their Chinese renderings. They live here, next to `Role`, because the roster forbids them as
 * member ids and codenames: a member carrying one would make its own dispatches impersonate the user (skip the rebind sweep in
 * `runtime-roster.ts` and the settlement guard in `runtime-tasks.ts`). Matched after trimming and lowercasing.
 */
export const USER_ORIGIN_LABELS: ReadonlySet<string> = new Set(["user", "you", "\u4f60", "\u7528\u6237"]);

/**
 * Target keywords reserved by `create_wf` / workflow graph routing (`"self"` / `"me"` alias the boss root target; `"owner"` is
 * forbidden as a node/endpoint). Blocking them uniformly across member ids/codenames, pool names, and department names ensures
 * no roster entity can ever shadow or collide with workflow target keywords.
 */
export const RESERVED_TARGET_KEYWORDS: ReadonlySet<string> = new Set(["self", "me", "owner"]);

/**
 * Role of a team member.
 *
 * - `boss`     — the foreground session itself, the only one answerable to the user
 * - `manager`  — department head: takes work from boss, splits it among the department, reports upward
 * - `worker`   — the one doing the work
 * - `reviewer` — read-only reviewer that runs tests, cannot modify files
 * - `explorer` — read-only investigator with per-task clean context and distilled project memory
 */
export type Role = "boss" | "manager" | "worker" | "reviewer" | "explorer";

/** Runtime source of truth for `Role`: every whitelist (metrics, task usage, roster parsing) must read this array instead of its own literal copy. */
export const ROLES: readonly Role[] = ["boss", "manager", "worker", "reviewer", "explorer"];

/** Narrow an unknown value to a known `Role` (a foreign string must never leak in as a role). */
export function isRole(value: unknown): value is Role {
	return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** Non-boss roles that can run inside the rack. */
export type MemberRole = Exclude<Role, "boss">;

/** Homogeneous leaf roles eligible for membership in a `MemberPool` (`worker`, `reviewer`, or `explorer`; never `manager`). */
export const POOL_ROLES = ["worker", "reviewer", "explorer"] as const;
export type PoolRole = (typeof POOL_ROLES)[number];

/** Narrow an unknown value to a valid `PoolRole`. */
export function isPoolRole(value: unknown): value is PoolRole {
	return value === "worker" || value === "reviewer" || value === "explorer";
}

/** Format a member reference as `Codename(name)` when distinct, or plain `name` when `codename === name` (avoiding `Mei(Mei)`). */
export function formatMemberRef(codename: string | undefined, name: string): string {
	const c = codename?.trim();
	const n = name.trim();
	if (!c || c === n) return n || c || "";
	return `${c}(${n})`;
}

/** Posts a manager may recruit into its own department. */
export function isStaffRole(role: unknown): role is Exclude<Role, "boss" | "manager"> {
	return role === "worker" || role === "reviewer" || role === "explorer";
}

/**
 * Lifecycle state of a member.
 *
 * - `idle`    — hired, no active run
 * - `running` — active run, tokens or tool output flowing
 * - `waiting` — model idle until a message arrives or the wait expires
 * - `stuck`   — active run, silent past the stall threshold
 * - `interrupted` — a previous process died with the run unfinished; nothing is
 *                   running now, so it must not be reported as stuck (report M3)
 * - `dead`    — process/session gone without a clean finish
 * - `stopped` — the user asked this member's session to stop (`/ordon stop`);
 *               the session is gone on purpose, so `/reload` must not rebuild it
 */
export type MemberState = "idle" | "running" | "waiting" | "stuck" | "interrupted" | "dead" | "stopped";

export interface Member {
	/** Stable ASCII id; also the on-disk file stem. Never changes once hired. */
	name: string;
	/** Human-facing name the user and boss actually say out loud. */
	codename: string;
	role: Role;
	department: string;
	hiredAt: string;
	/** Session file that carries this member's transcript across runs. */
	sessionFile: string;
	/**
	 * Set when the recorded session path could not be used: the reason (the path resolves outside the team's sessions root, or its root is unusable).
	 *
	 * An unavailable member is refused at dispatch time (fail-closed) instead of silently running on an empty in-memory session, and the marker
	 * clears automatically once the path becomes usable again on the next roster load.
	 */
	sessionFileUnavailable?: string;
	/**
	 * How many times this "name" has been hired (report H3).
	 *
	 * The name is the id and may be rehired; sessions cannot be inherited. The generation keeps the old session's events out of the new member:
	 * the foreground partitions by (name, generation), and the rack's spawn command carries it too.
	 */
	generation: number;
	/** An approved hiring batch, used to reconcile the roster with the approval file. */
	hireRequestId?: string;
	/** Rack process currently hosting this member, if any. */
	rack?: string;
	/** Optional: this member's own model (overrides config.roleModels and the Pi default; accepts `provider/id` or `id:thinking`). */
	model?: string;
	/** Optional: this member's own thinking level (overrides config.roleThinking and the Pi default). */
	thinkingLevel?: ThinkingLevel;
	/** Accumulated usage and cost (reported by the rack after every turn, persisted into team.json). */
	usage?: MemberUsage;
	cost?: MemberCost;
	/** Watermark already counted into `usage`/`cost` for the current member session, so a reload does not double count and a session reset does not lose counts. */
	usageWatermark?: { usage: MemberUsage; cost: MemberCost };
	/** Historical accumulated active runtime (ms, kept across restarts/reloads/pauses). */
	totalActiveMs?: number;
	/** True when this member is temporary (exempt from permanent span reminders; standalone temporary members auto-release when their tasks finish). */
	temporary?: boolean;
	/** True when a standalone temporary member's task finished but auto-release was deferred (e.g. waiting on an unmerged worktree or running bg_task). */
	autoReleasePending?: boolean;
	/** Optional homogeneous `MemberPool` name this member currently belongs to (within its `department` scope). */
	pool?: string;
}

/**
 * Homogeneous pool of interchangeable leaf members (`worker`, `reviewer`, or `explorer`; never `manager`),
 * with zero management layer, zero sub-departments, shared waiting queue, idle-claim scheduling, and rework affinity.
 */
export interface MemberPool {
	/** Stable ASCII pool id (globally disjoint from member names/codenames and department names). */
	name: string;
	/** Strict homogeneous leaf role (`"worker"` | `"reviewer"`). */
	role: PoolRole;
	/** Owning tier scope (`""` = boss direct tier; non-empty = owning department name). */
	department: string;
	/** Ordered member `name`s belonging to this pool. */
	members: string[];
	/** Temporary pool: all members must be `temporary: true`; auto-dissolves once all pool tasks/worktrees settle. */
	temporary?: boolean;
	/** Deferred auto-dissolve marker while waiting on unmerged worktrees or running bg_tasks. */
	autoReleasePending?: boolean;
	createdAt: string;
}

export interface Department {
	name: string;
	/** Member name of the department head. */
	manager: string;
	members: string[];
	/** Optional parent department name (empty/undefined = L1 department directly under boss). */
	parent?: string;
	/** True when this is a temporary task-force department (all members and sub-departments must be temporary; dissolves automatically when its manager's task finishes). */
	temporary?: boolean;
	/** True when this temporary department's manager finished their task but auto-dissolve was deferred (e.g. waiting on unmerged worktrees or open subordinate tasks). */
	autoReleasePending?: boolean;
}

export interface Team {
	version: 1;
	createdAt: string;
	/** Absolute path of the project root this team belongs to. */
	root: string;
	departments: Department[];
	/** Optional homogeneous member pools (no manager, no nested sub-departments). */
	pools?: MemberPool[];
	members: Record<string, Member>;
	/**
	 * On-disk revision: incremented on every successful save (report M6).
	 *
	 * Both the foreground and the rack side modify the roster (boss writes usage/cost, managers go through the assignment chain);
	 * without a revision, "last write wins" wipes the other side's changes wholesale (usage and members can both be lost).
	 */
	revision?: number;
	/**
	 * Tombstones: fired names → firing time (report M6/M7).
	 *
	 * Merging rosters takes a union that brings back old members from disk (exactly what M6 wants:
	 * a member someone else just hired must not be lost), so a firing must leave an explicit tombstone, or the person just fired comes back.
	 */
	tombstones?: Record<string, number>;
	/** Fired name → how many times it was used (the next hire derives a new generation from it; see fireMember in team.ts). */
	retired?: Record<string, number>;
	/** Recall window left by a temporary departure (firing): the whole member snapshot + deadline, recallable within 30 minutes. */
	recalls?: RecallEntry[];
	/** Time of the last recall; cleared on the next temporary departure or when a new generation is hired. */
	revived?: Record<string, number>;
	/** Time of the formal departure once the recall window expires. */
	archived?: Record<string, number>;
	/**
	 * Dissolved department names → time.
	 *
	 * The department table is union-merged too: dissolving only removes it from memory, and the on-disk copy returns on save,
	 * so members reappear in a "dissolved" department. Record it explicitly and filter by it when merging.
	 */
	dissolvedDep?: Record<string, number>;
	/** Dissolved pool names → timestamp (prevents union-merge resurrection from stale snapshots). */
	dissolvedPools?: Record<string, number>;
	/** Foreground boss's accumulated usage and cost across sessions/reloads. */
	bossUsage?: MemberUsage;
	bossCost?: MemberCost;
	/** Watermark already counted for the foreground boss's current session. */
	bossSession?: { id: string; usage: MemberUsage; cost: MemberCost };
	/** Per-session watermarks for the foreground boss (booked by real sessionId; a revisit only adds the delta). */
	bossSessions?: Record<string, { id: string; usage: MemberUsage; cost: MemberCost }>;
	/** Foreground boss's historical accumulated active runtime (ms, kept across restarts/reloads/pauses). */
	bossActiveMs?: number;
	/** Last active or settled timestamp of the foreground boss (epoch ms), so the idle timer does not restart from zero after a reboot. */
	bossLastEventAt?: number;
}

/**
 * Leave records.
 *
 * "Firing" means **leave of absence** in the product: the person leaves the roster and their work stops, but identity and session remain,
 * and boss can recall them within 30 minutes (same department, codename and session); after that it is a real departure,
 * leaving only historical reports and handover files.
 *
 * Why store a whole `Member` snapshot instead of just the name: a recall restores the same person's
 * identity (codename / role / department / generation / sessionFile); keeping only the name would make
 * a recall equivalent to hiring someone new, who cannot inherit their own session — a different person in effect.
 */
export interface RecallEntry {
	/** Name of the departed member (also the name used when firing). */
	name: string;
	/** Full member snapshot: put back into the roster verbatim on recall. */
	member: Member;
	/** Fired (temporarily departed) time. */
	firedAt: number;
	/** Recall deadline (ms), default firedAt + 30 minutes; past it the member departs automatically. */
	deadline: number;
	/** Why it left: individual firing / department dissolved. */
	reason: "fire" | "suspend";
	/** The original department recorded when the department was dissolved; a whole-department recall needs it. */
	department?: string;
	/** Whether the suspended department was a temporary department (preserved across whole-department recall). */
	departmentTemporary?: boolean;
}

/** Fine-grained live execution phase derived purely from runtime events (never requires manual `report`). */
export type MemberLivePhase =
	| "working"
	| "reasoning"
	| "awaiting_model"
	| "retrying"
	| "compacting";

/** In-memory API auto-retry metadata captured from Pi SDK `auto_retry_start` (stripped on disk by `redactStatus`). */
export interface MemberRetryInfo {
	attempt: number;
	maxAttempts: number;
	nextRetryAt: number;
	reason?: string;
}

export interface MemberStatus {
	name: string;
	state: MemberState;
	/** Epoch ms of the last observed token or tool event. */
	lastEventAt: number;
	/** Fine-grained live execution phase while `state === "running"` (`working` / `reasoning` / `awaiting_model` / `retrying` / `compacting`). */
	activityPhase?: MemberLivePhase;
	/** In-memory short label of the latest observed runtime operation (e.g. `"model request started"`, `"tool bash started"`). */
	lastOperation?: string;
	/** In-memory active API retry info (cleared once retry ends or tokens resume). */
	retry?: MemberRetryInfo;
	/** Epoch ms when context compaction started (in-memory only; cleared on `compaction_end`). */
	compactingSince?: number;
	/** Epoch ms when the current run started. */
	runStartedAt?: number;
	/** Epoch ms when the current wait started (counts up from 0 on each entry into `waiting`; credited into `totalActiveMs`). */
	waitStartedAt?: number;
	/**
	 * Identity of the process/tracker that owns the open run (persisted with the status file).
	 * Legacy statuses written before this field existed have no owner and are recovered as abandoned.
	 */
	runOwner?: { pid: number; startTicks?: number; instanceId?: string };
	/** Active time already accumulated for the current open task before a pause/restart (ms; counting resumes on continuation and resets once the task is closed). */
	priorRunMs?: number;
	/** Member's historical accumulated active runtime (ms, persisted across restarts/reloads/pauses). */
	totalActiveMs?: number;
	/**
	 * The in-memory "human-readable" current action, e.g. `bash pnpm test` (**never persisted, never injected**).
	 *
	 * Report M13: tool arguments may contain secrets (`export TOKEN=…`), and writing them into the status json or the injected
	 * block leaks them, so persistence keeps only `currentToolName`.
	 */
	currentTool?: string;
	/** Tool name used for persistence/injection (`bash`, `edit` …), without arguments. */
	currentToolName?: string;
	/** Not-yet-newline-terminated text in the focus log; kept in memory only. */
	lastText?: string;
	/** Full multi-line live thinking buffer for the current streaming turn; kept in memory only (stripped on persist). */
	liveThinking?: string;
	/** Full multi-line live reply buffer for the current streaming turn; kept in memory only (stripped on persist). */
	liveReply?: string;
	/** Contiguous text for the panel preview. start is the UTF-16 offset before clipping, settledEnd the settled offset (used to backfill history); the original text stays in memory only. */
	preview?: { text: string; start: number; settledEnd?: number };
	/** Completed original lines of the focus log, blank lines included, newest last; kept in memory only. */
	recent?: string[];
	taskId?: string;
	/** M13-safe persistence: completed steps of the personal plan (digits only). */
	planDone?: number;
	/** M13-safe persistence: total steps of the personal plan (digits only). */
	planTotal?: number;
	/** In-memory display only: title of the plan step currently in progress (stripped by redactStatus when persisted). */
	planCurrent?: string;
	/** Set when state is `stuck` or `dead`. */
	note?: string;
	/** Actual model active in the member's live session (e.g. `provider/id`), synced from rack after open/fallback. */
	actualModel?: string;
	/** Actual thinking level active in the member's live session. */
	actualThinkingLevel?: ThinkingLevel;
	/** True when the member's session fell back from the configured model to Pi's default model. */
	modelFallback?: boolean;
}

/** Accumulated usage of one member (read from session stats by the rack). */
export interface MemberUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

/**
 * A member's accumulated cost.
 *
 * pi's `getSessionStats().cost` is a USD number (not an itemized object), so only a number is stored here.
 * Before v0.3 it was mistakenly written as an `{input,output,…}` object, so everything written into team.json was 0.
 */
export type MemberCost = number;

/** Zero value, used as the accumulation origin. */
export const ZERO_USAGE: MemberUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
export const ZERO_COST: MemberCost = 0;

/**
 * Take the maximum of two usage snapshots item by item.
 *
 * Session watermarks may only advance: after an occasional regression in foreground stats (reload, tree switch) they grow again,
 * and advancing by the maximum avoids counting already-billed usage twice.
 */
export function maxUsage(a: MemberUsage | undefined, b: MemberUsage | undefined): MemberUsage {
	return {
		input: Math.max(a?.input ?? 0, b?.input ?? 0),
		output: Math.max(a?.output ?? 0, b?.output ?? 0),
		cacheRead: Math.max(a?.cacheRead ?? 0, b?.cacheRead ?? 0),
		cacheWrite: Math.max(a?.cacheWrite ?? 0, b?.cacheWrite ?? 0),
		total: Math.max(a?.total ?? 0, b?.total ?? 0),
	};
}

export interface OrdonConfig {
	/** Project primary language for Ordon UI/settings (`"en"` default, `"zh"` supported). */
	language: OrdonLanguage;
	/** Sessions hosted per rack process. */
	rackSize: number;
	/** Hard cap on total team size. */
	maxTeamSize: number;
	/** Maximum nested department depth (default 2: boss -> L1 dept -> L2 sub-dept -> staff, 3 management tiers). */
	maxDepartmentDepth: number;
	/** Direct-report count that triggers soft reminders to organize into departments (default 8; 0 = Off; standing direct pools count at 80%, rounded up, min 1). */
	directSpanRemindThreshold: number;
	/** Legacy compatibility field retained for config parsing; hiring is gated only by maxTeamSize. */
	hireApprovalMinSize: number;
	/** Legacy compatibility field retained for config parsing; hiring is gated only by maxTeamSize. */
	growthApprovalThreshold: number;
	/** Legacy compatibility field retained for config parsing; hiring is gated only by maxTeamSize. */
	absoluteApprovalThreshold: number;
	/** A run with no events for this long and no active tool is considered stuck. */
	stallTimeoutMs: number;
	/**
	 * Inactivity timeout with renewal (ms, 15 minutes by default, `0` disables).
	 *
	 * As long as the member keeps producing events (streaming tokens, tool start/end, model requests) the timer renews itself,
	 * so a long task in progress is not killed by mistake; a timeout fires after this long without any new event and aborts the background session.
	 */
	taskTimeoutMs: number;
	/**
	 * Optional hard cap on a single task's total active duration (ms, `0` by default meaning unlimited; the timer pauses during `waiting`).
	 * Suited to unattended scenarios to stop an infinite loop from consuming forever; it also aborts the background session when triggered.
	 */
	maxTaskDurationMs: number;
	/**
	 * Isomorphic low-concurrency long-tail reminder threshold for boss and sitting managers (ms, 30 minutes by default, `0` disables).
	 * Fires when no direct child department is working (including managers in `wait()`), active direct + direct-pool count is at or
	 * below `max(1, floor(totalUnits * 0.3))` (with each pool and each child department counting as 1 unit), and at least one active
	 * direct/pool member task has run for at least this long without delivering.
	 */
	lowConcurrencyAlertMs: number;
	/**
	 * Single-task long-running system reminder injected into an ordinary member (`worker` / `reviewer` / `explorer`, never boss or managers)
	 * once an active task runs this long without delivering (ms, 60 minutes by default, `0` disables).
	 */
	memberLongTaskAlertMs: number;
	/**
	 * Fallback wake-up timeout for `wait()` calls by boss and members when no receipt or message arrives (ms, 60 minutes by default; minimum 1000ms).
	 */
	waitTimeoutMs: number;
	/**
	 * Short coalescing window (ms) for batching back-to-back ordinary deliveries / acceptance successes before waking an idle boss
	 * (`0` = disabled; `500`–`10000`ms; default `3000`ms). User messages, blockers, escalations, `[ACCEPT BLOCKED]`, failed `bg_task`s,
	 * and completed `wait` barriers always deliver immediately (`0ms`).
	 */
	notifyCoalesceMs: number;
	/**
	 * How member receipts get back to the boss session.
	 *
	 * - `auto` (default) — graded delivery: normal completion uses `queue` (delivered after this turn ends, not interrupting thinking),
	 *   while task failures, stuck alerts and hard-blocking `report`s use `steer` (cut into the current turn at once).
	 * - `steer` — everything cuts into the current turn immediately.
	 * - `queue` — everything waits for this turn to end before reaching boss (pi's followUp semantics).
	 */
	bossDelivery: BossDelivery;
	/** Default model configured per role (e.g. `{ worker: "openai/gpt-5-mini", reviewer: "anthropic/claude-opus-4-5" }`). */
	roleModels?: Partial<Record<MemberRole, string>>;
	/** Default thinking level configured per role (e.g. `{ worker: "low", reviewer: "high" }`). */
	roleThinking?: Partial<Record<MemberRole, ThinkingLevel>>;
	/** Default model configured per department level (`"1"` = first-level manager, `"2"` = second-level manager…); a level without its own config inherits its direct superior's model. */
	managerModels?: Record<string, string>;
	/** Default thinking level configured per department level (`"1"` = first-level manager, `"2"` = second-level manager…); a level without its own config inherits its direct superior's. */
	managerThinking?: Record<string, ThinkingLevel>;
	/** Default enabled Pi skills per role (`[]` = all disabled, `["*"]` = all loaded skills; unset defaults to all disabled; never affects the foreground Boss). */
	roleSkills?: Partial<Record<MemberRole, string[]>>;
	/** Default enabled Pi skills per department level (`"1"` = first-level manager, `"2"` = second-level manager…; unset levels inherit their direct superior, L1 defaults to all disabled). */
	managerSkills?: Record<string, string[]>;
	/** Whether to enable Pi's codemode batch-script tool for boss and all members (default true; set false to turn it off). */
	codemode: boolean;
	/** Whether to run the read-only role's (reviewer) bash inside a Linux bubblewrap read-only sandbox (default true; falls back to the role convention when unavailable). */
	readonlySandbox: boolean;
	/** Automatically checkpoint uncommitted changes on Ordon-owned department (`dept-*`) worktrees before branching subordinate worktrees so they inherit department WIP cleanly without merge-back or writeScope conflicts (default true; never touches the user's root repo). */
	deptAutoCheckpoint: boolean;
	/** Direct inline token cap for clone hiring (cloneFrom) and role-switch history distillation (default 50000; beyond it Pi's compaction summary is used). */
	cloneInlineTokenLimit: number;
	/** Context compaction config for member sessions (whether to load the user's installed billion-context extension and the Pi native compaction trigger cap). */
	memberCompaction: MemberCompactionConfig;
	/** Optional config for the `/ordon view` visualization. */
	view?: {
		/** Motion switch: with `off` arrows do not fly — the whole line appears and disappears after 1 second. */
		motion?: "on" | "off";
		/** Force plain ASCII symbols for terminals with incomplete fonts. */
		ascii?: boolean;
	};
	/** Optional process-level rack child config (applied when spawning or respawning rack child processes). */
	rack?: RackConfig;
	/** Optional adaptive load-aware FIFO scheduler config for host workflow `{ run }` gates. */
	gateQueue?: GateQueueConfig;
}

/** Adaptive load-aware FIFO scheduler config for host workflow `{ run }` gates (domain-agnostic). */
export interface GateQueueConfig {
	/** Hard cap on simultaneously executing gates (1–32; default: clamp(floor(cores * 0.75), 1, 6)). */
	maxConcurrency?: number;
	/** Maximum CPU utilization ratio (0.1–0.99) below which another gate may be admitted (default: 0.85). */
	maxCpuRatio?: number;
	/** Minimum available memory ratio (0.05–0.8) required to admit another gate (default: 0.15). */
	minFreeMemRatio?: number;
	/** Minimum staggered delay (ms) after admitting one gate before sampling load for the next (0–60000; default: 2000). */
	warmupMs?: number;
	/** Re-evaluation polling interval (ms) while queued gates wait for load to recede (50–60000; default: 2500). */
	pollMs?: number;
}

/** Process-level rack child configuration (mechanism-only, never bound to a specific domain tool). */
export interface RackConfig {
	/**
	 * Environment variables injected into rack child processes (`string` sets, `null` unsets an inherited or
	 * upper-layer variable). Protected kernel invariants (`PI_ORDON_IN_RACK`, `PI_ORDON_HOST_SDK`) cannot be
	 * overridden. Takes effect for newly spawned or respawned rack processes.
	 */
	env?: Record<string, string | null>;
}

/** Context compaction strategy for member sessions (does not affect the foreground boss). */
export interface MemberCompactionConfig {
	/**
	 * Whether member sessions load the user-installed `billion-context` (bili) extension.
	 * - `true` (default): loaded automatically when installed, skipped when not installed;
	 * - `false`: even if the host has `billion-context` installed, member sessions exclude that extension and its tools, leaving compaction to Pi native.
	 */
	bili: boolean;
	/**
	 * Cap ratio for Pi native auto-compaction (`0.1`–`0.99`; default `0.7`, i.e. compact at 70% of the context window; `0` disables the ratio cap and fully defers to Pi's default settings).
	 */
	triggerRatio: number;
	/**
	 * Optional absolute token cap for Pi native auto-compaction (e.g. `140000` stops 70% of a 1M window from still being 700k; unset or `0` triggers only by ratio and Pi's default settings).
	 */
	maxTokens?: number;
}

/** Body language option (default `"en"`; full Chinese `"zh"` switching is kept). */
export type OrdonLanguage = "en" | "zh";

/** How receipts are delivered. */
export type BossDelivery = "auto" | "steer" | "queue";

export const DEFAULT_CONFIG: OrdonConfig = {
	language: "en",
	rackSize: 6,
	maxTeamSize: 30,
	maxDepartmentDepth: 2,
	directSpanRemindThreshold: 8,
	hireApprovalMinSize: 10,
	growthApprovalThreshold: 0.3,
	absoluteApprovalThreshold: 9,
	stallTimeoutMs: 120_000,
	taskTimeoutMs: 15 * 60_000,
	maxTaskDurationMs: 0,
	lowConcurrencyAlertMs: 30 * 60_000,
	memberLongTaskAlertMs: 60 * 60_000,
	waitTimeoutMs: 60 * 60_000,
	notifyCoalesceMs: 3_000,
	bossDelivery: "auto",
	codemode: true,
	readonlySandbox: true,
	deptAutoCheckpoint: true,
	cloneInlineTokenLimit: 50_000,
	memberCompaction: {
		bili: true,
		triggerRatio: 0.7,
	},
};
