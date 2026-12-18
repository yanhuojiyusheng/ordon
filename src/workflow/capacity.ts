/**
 * Cache-preserving runtime capacity snapshot (`[Capacity]`), actionable `[READY]` queue, and long-tail bottleneck detector (`[Tail-alert]`).
 *
 * Appended once at the outbound wake-up flush boundary for `boss` and sitting `manager`s (never inside `[STEWARD ACTIVE]`),
 * giving dispatchers live role-grouped visibility into idle workers, reviewers, explorers, child departments, and ready/blocked
 * tasks without invalidating the prompt prefix cache or violating direct-chain isolation.
 */

import { actingSuperiorOfDepartment, childDepartments } from "../team/department.js";
import type { AgentFeedbackLevel, Department, Member, Team } from "../team/types.js";
import { compactAcceptanceEvidence, type TaskAcceptanceState } from "./acceptance.js";
import { extractTaskGoal } from "./brief.js";
import type { ReviewVerdictStatus } from "./deliverable.js";
import { formatDuration } from "./metrics.js";
import { clipText, redactCommandSecrets } from "./report.js";
import {
	formatDependencySummary,
	type TaskDependency,
	type TaskDependencyBlock,
} from "./task-deps.js";

/** Minimum runtime of an active execution task (15 minutes) before it qualifies as a long-tail straggler even with ongoing progress. */
export const TAIL_LONG_TASK_MS = 15 * 60_000;

/** Silence window (10 minutes) without meaningful progress (`report(progress)`, `plan`, or live tool/token activity) before an active task triggers a stall/tail alert. */
export const TAIL_NO_PROGRESS_MS = 10 * 60_000;

/** Minimum wait-for-acceptance duration (10 minutes) since delivery/review completion before an untouched `pending_review` task triggers Trigger A. */
export const TAIL_ACCEPT_WAIT_MS = 10 * 60_000;

/** Minimum duration of the current rework round (5 minutes) before a `reworkCount >= 2` active task fires as a bottleneck (prevents 0-second alerts right after `rework_task`). */
export const TAIL_REWORK_ROUND_MS = 5 * 60_000;

/** Minimum duration of a linked `reviewOf` review task (12 minutes) before firing a review-bottleneck alert. */
export const TAIL_REVIEW_LONG_MS = 12 * 60_000;

/** Silence window (8 minutes) without reviewer activity before a linked `reviewOf` task fires a review-bottleneck alert. */
export const TAIL_REVIEW_NO_PROGRESS_MS = 8 * 60_000;

/** Silence window (5 minutes) without stdout/stderr output before a running `bg_task` fires a silent-command alert. */
export const TAIL_BG_SILENT_MS = 5 * 60_000;

/** Minimum interval (10 minutes) between repeated `[Tail-alert]` reminders for the same active straggler task. */
export const TAIL_ALERT_COOLDOWN_MS = 10 * 60_000;

/** Minimum interval (5 minutes) between any two `[Tail-alert]` nudges delivered to the same owner (boss or sitting manager). */
export const TAIL_ALERT_OWNER_COOLDOWN_MS = 5 * 60_000;

/**
 * Lease (60 seconds) protecting a `[Tail-alert]` edge that was rendered into an outbound footer but whose insert has not
 * settled yet: concurrent flushes of the same edge enqueue it once, while a refused/failed send releases the lease so the
 * next retry still carries the alert. Without an explicit commit/release the lease expires and the edge may fire again.
 */
export const TAIL_ALERT_LEASE_MS = 60_000;

/** Minimum delay between bounded `[Tail-alert]` wake retries (one lease window), so a still-due wake cannot spin at 0ms. */
export const TAIL_ALERT_WAKE_RETRY_MS = 60_000;
/** Bound on consecutive retries of a wake that rendered nothing or was refused; a real outbound footer resets it. */
export const TAIL_ALERT_WAKE_MAX_RETRIES = 3;

/** Minimum idle-worker ratio (60%) required to flag an active straggler bottleneck. */
export const TAIL_IDLE_RATIO_THRESHOLD = 0.6;

/** Maximum rows shown inside the inline outbound `[READY]` footer before pointing the caller to `get_task({ section: "ready" })`. */
export const READY_FOOTER_MAX_ROWS = 8;

const MAX_TRACKED_ALERTS = 128;
const READY_BLOCK_PATTERN = String.raw`\[READY(?: Δ)?\][^\n]*(?:\n(?:ACCEPT|BLOCKED|REVIEWING|  )[^\n]*)*`;
const DECISIONS_BLOCK_PATTERN = String.raw`\[DECISIONS\][^\n]*(?:\n(?:MERGE READY|REWORK|NEEDS DECISION|IN PROGRESS|  )[^\n]*)*`;
const WAITING_DEP_BLOCK_PATTERN = String.raw`\[WAITING DEPENDENCY\](?:\n  [^\n]*)*`;
const HINT_LINE_PATTERN = String.raw`\[(?:Hint|Org Hint)\][^\n]*(?:\n  [^\n]*)*`;
const NEXT_LINE_PATTERN = String.raw`\[Next\][^\n]*`;
const TAIL_ALERT_LINE_PATTERN = String.raw`\[Tail-alert\][^\n]*`;
const CAPACITY_FOOTER_RE = new RegExp(
	String.raw`(?:^|\n\n)(?:` +
		String.raw`\[Capacity\][^\n]*(?:\n${READY_BLOCK_PATTERN})?(?:\n${DECISIONS_BLOCK_PATTERN})?(?:\n${WAITING_DEP_BLOCK_PATTERN})?(?:\n${HINT_LINE_PATTERN})?(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${READY_BLOCK_PATTERN}(?:\n${DECISIONS_BLOCK_PATTERN})?(?:\n${WAITING_DEP_BLOCK_PATTERN})?(?:\n${HINT_LINE_PATTERN})?(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${DECISIONS_BLOCK_PATTERN}(?:\n${WAITING_DEP_BLOCK_PATTERN})?(?:\n${HINT_LINE_PATTERN})?(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${WAITING_DEP_BLOCK_PATTERN}(?:\n${HINT_LINE_PATTERN})?(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${HINT_LINE_PATTERN}(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${NEXT_LINE_PATTERN}(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${TAIL_ALERT_LINE_PATTERN}` +
		String.raw`)$`,
);
const DELIVERABLE_HEADING_RE = /^#{1,6}\s+(?:summary|problem|rework\s*response|approach|changes|verification|risks)\s*$/i;
const VERDICT_PREFIX_RE =
	/^(?:changes[\s_-]+required|needs[\s_-]+changes|request(?:ed)?[\s_-]+changes|rejected|not[\s_-]+accepted|gaps[\s_-]+found|missing[\s_-]+gaps|accepted|approved|lgtm|pass(?:ed)?|fail(?:ed)?|需修改|需要修改|打回|不通过|存在缺口|发现缺口|审查通过|验收通过|通过)\s*[:：\-—–·]?\s*/i;

export interface CapacityReviewVerdict {
	status: ReviewVerdictStatus;
	reviewer: string;
	reviewerLabel: string;
	reviewTaskId: string;
	forVersion?: number;
	summary?: string;
	at: number;
}

export interface CapacityTaskView {
	taskId: string;
	target: string;
	assigner: string;
	assignerDepartment?: string;
	state: "active" | "queued" | "pending_review";
	title?: string;
	goal?: string;
	/** Formal review linkage: subject taskId being reviewed by this task. */
	reviewOf?: string;
	/** Deliverable version of `reviewOf` captured when this review task was dispatched. */
	reviewOfVersion?: number;
	/** Latest review verdict written back onto this subject task. */
	reviewVerdict?: CapacityReviewVerdict;
	/** Explicit upstream execution dependencies declared via `create_task({ dependsOn })`. */
	dependsOn?: readonly TaskDependency[];
	/** `true` while this task has not been dispatched yet because upstream dependencies are unmet. */
	waitingDependency?: boolean;
	/** Non-empty block metadata when an upstream dependency failed, was cancelled/stopped, or dropped unmerged. */
	dependencyBlock?: TaskDependencyBlock;
	/** Live post-delivery acceptance pipeline status for the latest delivered version. */
	acceptanceState?: TaskAcceptanceState;
	reportedDone?: boolean;
	reworkCount?: number;
	deliverableVersion?: number;
	hasWorktree?: boolean;
	/** Non-empty Git conflict marker (`MERGE_HEAD`, `REBASE_HEAD`, etc.) when the task's live worktree has unresolved conflicts. */
	worktreeConflict?: string;
	deliverableDiffStat?: { files: number; added: number; deleted: number; binary?: number };
	deliverableVerifySummary?: string;
	lastReportText?: string;
	lastBlockerText?: string;
	metricStatus?: "done" | "unknown" | "failed";
	/** Non-empty stall detail when the target member's live StatusTracker state is `"stalled"`. */
	stalledNote?: string;
	createdAt: number;
	startedAt?: number;
	/** Start of the current execution/rework round (reset on `rework_task`). */
	roundStartedAt?: number;
	/** Latest meaningful progress timestamp (combining `report(progress)`, `plan` updates, and live member token/tool events). */
	lastProgressAt?: number;
	/** Latest delivery timestamp into `pending_review`. */
	deliveredAt?: number;
	/** Latest linked `reviewOf` review start timestamp on this subject task. */
	reviewStartedAt?: number;
	/** Latest linked `reviewOf` review completion timestamp on this subject task. */
	reviewFinishedAt?: number;
}

export interface PendingJobView {
	target: string;
	assigner?: string;
	acceptedAt: number;
	startedAt?: number;
}

export interface CapacityBgTaskView {
	id: string;
	label?: string;
	command: string;
	startedAt: number;
	/** Epoch ms of the latest stdout/stderr output chunk (used to detect silent/hung background verification commands). */
	lastOutputAt?: number;
	tainted?: boolean;
}

export interface RootExplorerOpportunityView {
	rootTaskId: string;
	rootTitle?: string;
	/** Completed (`done`) non-boss, non-explorer staff tasks under this root. */
	completedStaffTasks: number;
	/** Completed formal `reviewOf` tasks under this root. */
	completedReviews: number;
	/** Distinct top-level repository modules touched across completed/delivered tasks under this root. */
	touchedModulesCount: number;
	/** Cumulative rework count across tasks under this root. */
	totalReworks: number;
	/** Maximum rework count observed on any single task under this root. */
	maxSingleTaskReworks: number;
	/** Count of open or completed explorer tasks under this root (> 0 permanently suppresses the hint). */
	explorerTasksCount: number;
	/** Count of still-open (`active`/`queued`/`pending_review`) staff tasks under this root. */
	openStaffTasks: number;
}

export interface OrgLoadGroupSuggestion {
	/** Suggested functional/module group label (e.g. `"Quality"`, `"workflow"`). */
	label: string;
	/** Direct member names in this suggested group (always >= 2). */
	members: string[];
	/** Concise factual basis (e.g. `"2 review/explorer"`, `"4 workflow tasks"`). */
	reason: string;
}

export interface OrgLoadView {
	/** Active root/parent task ID anchoring per-phase edge deduplication (or `"global"` when no root task is active). */
	anchorId: string;
	/** Current department depth of `owner` (0 for boss). */
	depth: number;
	/** Configured `maxDepartmentDepth` ceiling. */
	maxDepartmentDepth: number;
	/** Count of direct non-manager reports under `owner`. */
	directStaffCount: number;
	/** Count of direct non-manager reports currently busy. */
	busyDirectStaffCount: number;
	/** Open unmerged isolated task worktrees belonging to direct reports. */
	activeWorktrees: number;
	/** Direct tasks currently awaiting owner decision (`pending_review` + blocked). */
	pendingDecisions: number;
	/** Count of write-scope / touched-file conflict pairs across direct active/unmerged write tasks. */
	overlappingScopes: number;
	/** Open direct tasks with explicit `dependsOn` or `waitingDependency`. */
	activeDependencies: number;
	/** Cumulative rework count under the active root/parent task. */
	recentReworks: number;
	/** Optional deterministic grouping suggestions (only clusters with >= 2 direct members). */
	suggestedGroups?: OrgLoadGroupSuggestion[];
}

/** Context extracted from an outbound receipt body so compact footers never echo tasks or `[next]` hints already shown above. */
export interface ReceiptPayloadContext {
	/** Task IDs already featured as primary cards/headers inside the receipt body. */
	coveredTaskIds?: readonly string[];
	/** True when the receipt body already includes an inline `[next]` or `Available actions:` recommendation. */
	hasInlineNext?: boolean;
}

const ACCEPT_CARD_TASK_RE = /^\[ACCEPT(?: BLOCKED)?\]\s+([A-Za-z0-9._-]+)/gm;
const RECEIPT_HEADER_TASK_RE = /^\[(?:deliver|reply|report|STALLED)[^\n]*?\(task\s+([A-Za-z0-9._-]+)/gm;
const INLINE_NEXT_RE = /^(?:\[next\]\s+|Available actions:)/m;

/** Extract primary covered `taskId`s and inline `[next]` presence from an outbound receipt payload for self-echo suppression. */
export function extractReceiptPayloadContext(payload: string): ReceiptPayloadContext {
	const ids = new Set<string>();
	for (const re of [ACCEPT_CARD_TASK_RE, RECEIPT_HEADER_TASK_RE]) {
		re.lastIndex = 0;
		for (let match = re.exec(payload); match; match = re.exec(payload)) {
			if (match[1]) ids.add(match[1]);
		}
	}
	const hasInlineNext = INLINE_NEXT_RE.test(payload);
	return {
		...(ids.size > 0 ? { coveredTaskIds: [...ids] } : {}),
		...(hasInlineNext ? { hasInlineNext: true } : {}),
	};
}

export interface CapacityInput {
	/** Recipient of the outbound wake-up message (`"boss"` or a `manager` member name). */
	owner: string;
	team: Team;
	tasks: Iterable<CapacityTaskView>;
	pending?: ReadonlyMap<string, PendingJobView>;
	/** Currently running `bg_task`s owned by `owner` (surfaced as a compact chip on `[Capacity]`). */
	runningBgTasks?: ReadonlyArray<CapacityBgTaskView>;
	/** Optional active-root summary used to emit a soft, edge-deduplicated Explorer fresh-eyes acceptance `[Hint]`. */
	explorerOpportunity?: RootExplorerOpportunityView;
	/** Optional coordination-load summary used to emit a soft, edge-deduplicated `[Org Hint]` before static span caps hit. */
	orgLoad?: OrgLoadView;
	/** True when a member is stopping or paused/suspended and therefore unavailable for immediate dispatch. */
	isUnavailable?: (memberName: string) => boolean;
	now?: number;
	alertTracker?: TailAlertTracker;
	/** Optional per-owner delta tracker enabling compact incremental `[READY Δ]`, unchanged `[Capacity]` omission, and `[Hint]` edge dedupe. */
	deltaTracker?: FooterDeltaTracker;
	/** When `true`, bypass delta omission and emit a complete `[Capacity]` + `[READY]` snapshot (still updating the tracker baseline on commit). */
	forceFull?: boolean;
	/** Number of notifications merged into this outbound wake (`>= 2` triggers compact `[DECISIONS]` summary attachment). */
	mergedCount?: number;
	/** Model-facing feedback density (`minimal` | `compact` | `normal` | `verbose`). Defaults to `"normal"` when omitted in standalone calls; runtime passes `config.agentFeedback` (`"compact"` default). */
	feedback?: AgentFeedbackLevel;
	/** Optional outbound receipt body context used under `compact` to suppress self-echoing the same task/action. */
	payloadContext?: ReceiptPayloadContext;
}

/**
 * Per-runtime deduplication & cooldown tracker for `[Tail-alert]` nudges:
 * - `"accept"` alerts fire at most once per `(owner, taskId, reworkCount, deliverableVersion)` edge;
 * - `"straggler"` alerts respect a time cooldown (`TAIL_ALERT_COOLDOWN_MS`) per `(owner, subjectKey)`.
 */
export class TailAlertTracker {
	private readonly seenAcceptEdges = new Set<string>();
	private readonly cooldownUntil = new Map<string, number>();
	/** `key -> armedAt` leases held by planned-but-unsettled footers (see `TAIL_ALERT_LEASE_MS`). */
	private readonly leases = new Map<string, number>();
	/** Owner-wide cooldown (`owner -> until`) coalescing consecutive `[Tail-alert]` nudges within `TAIL_ALERT_OWNER_COOLDOWN_MS`. */
	private readonly ownerCooldownUntil = new Map<string, number>();
	/** Owner-wide in-flight leases (`owner -> armedAt`) preventing concurrent flushes from emitting duplicate `[Tail-alert]` lines. */
	private readonly ownerLeases = new Map<string, number>();

	canFireAcceptEdge(key: string): boolean {
		return !this.seenAcceptEdges.has(key);
	}

	commitAcceptEdge(key: string): void {
		if (this.seenAcceptEdges.has(key)) return;
		if (this.seenAcceptEdges.size >= MAX_TRACKED_ALERTS) {
			const oldest = this.seenAcceptEdges.values().next();
			if (!oldest.done) this.seenAcceptEdges.delete(oldest.value);
		}
		this.seenAcceptEdges.add(key);
	}

	shouldFireAcceptEdge(key: string): boolean {
		if (!this.canFireAcceptEdge(key)) return false;
		this.commitAcceptEdge(key);
		return true;
	}

	canFireCooldown(key: string, now: number): boolean {
		const until = this.cooldownUntil.get(key);
		return until === undefined || now >= until;
	}

	commitCooldown(key: string, now: number, cooldownMs = TAIL_ALERT_COOLDOWN_MS): void {
		this.leases.delete(key);
		if (this.cooldownUntil.size >= MAX_TRACKED_ALERTS && !this.cooldownUntil.has(key)) {
			const oldest = this.cooldownUntil.keys().next();
			if (!oldest.done) this.cooldownUntil.delete(oldest.value);
		}
		this.cooldownUntil.set(key, now + cooldownMs);
	}

	shouldFireCooldown(key: string, now: number, cooldownMs = TAIL_ALERT_COOLDOWN_MS): boolean {
		if (!this.canFireCooldown(key, now)) return false;
		this.commitCooldown(key, now, cooldownMs);
		return true;
	}

	/** True while a planned footer for `key` is still in flight; an expired lease is dropped so a lost send cannot mute the alert forever. */
	private leaseHeld(key: string, now: number): boolean {
		const armedAt = this.leases.get(key);
		if (armedAt === undefined) return false;
		if (now - armedAt < TAIL_ALERT_LEASE_MS) return true;
		this.leases.delete(key);
		return false;
	}

	/**
	 * Take the lease for an accept edge just rendered into an outbound footer. `undefined` means the edge was already
	 * delivered (cross-turn dedupe) or another flush holds the lease, so this flush must not enqueue it again.
	 */
	reserveAcceptEdge(key: string, now: number): number | undefined {
		if (this.seenAcceptEdges.has(key) || this.leaseHeld(key, now)) return undefined;
		this.leases.set(key, now);
		return now;
	}

	/** Confirm a sent footer: the accept edge becomes permanently seen and its lease is dropped. */
	confirmAcceptEdge(key: string, token: number): void {
		if (this.leases.get(key) !== token) return;
		this.leases.delete(key);
		this.commitAcceptEdge(key);
	}

	/** Take the lease for a cooldown-gated straggler alert; `undefined` while the cooldown or another lease still holds. */
	reserveCooldown(key: string, now: number): number | undefined {
		if (!this.canFireCooldown(key, now) || this.leaseHeld(key, now)) return undefined;
		this.leases.set(key, now);
		return now;
	}

	/** Confirm a sent cooldown alert: the cooldown starts only now, from the actual send time. */
	confirmCooldown(key: string, token: number, now: number, cooldownMs = TAIL_ALERT_COOLDOWN_MS): void {
		if (this.leases.get(key) !== token) return;
		this.commitCooldown(key, now, cooldownMs);
	}

	/** Release a lease whose send was refused/failed, so the next flush (even a later macrotask retry) still carries the alert. */
	releaseEdgeLease(key: string, token: number): void {
		if (this.leases.get(key) === token) this.leases.delete(key);
	}

	private ownerLeaseHeld(owner: string, now: number): boolean {
		const armedAt = this.ownerLeases.get(owner);
		if (armedAt === undefined) return false;
		if (now - armedAt < TAIL_ALERT_LEASE_MS) return true;
		this.ownerLeases.delete(owner);
		return false;
	}

	/** Whether this owner is allowed to receive a `[Tail-alert]` right now (outside the 5-minute owner cooldown and with no alert lease in flight). */
	canFireForOwner(owner: string, now: number): boolean {
		const until = this.ownerCooldownUntil.get(owner);
		if (until !== undefined && now < until) return false;
		return !this.ownerLeaseHeld(owner, now);
	}

	/** Earliest moment an owner-wide `[Tail-alert]` cooldown or in-flight lease ends (`undefined` = owner is unsuppressed). */
	ownerSuppressionEndAt(owner: string, now: number): number | undefined {
		const until = this.ownerCooldownUntil.get(owner);
		let end = until !== undefined && until > now ? until : undefined;
		if (this.ownerLeaseHeld(owner, now)) {
			const armedAt = this.ownerLeases.get(owner);
			const expiry = (armedAt ?? now) + TAIL_ALERT_LEASE_MS;
			if (end === undefined || expiry > end) end = expiry;
		}
		return end;
	}

	/** Reserve the owner-level alert lease before emitting any `[Tail-alert]` line for `owner`. */
	reserveOwnerAlert(owner: string, now: number): number | undefined {
		if (!this.canFireForOwner(owner, now)) return undefined;
		this.ownerLeases.set(owner, now);
		return now;
	}

	/** Confirm a delivered `[Tail-alert]` for `owner`: drops the in-flight lease and arms the 5-minute owner cooldown. */
	confirmOwnerAlert(owner: string, token: number, now: number, cooldownMs = TAIL_ALERT_OWNER_COOLDOWN_MS): void {
		if (this.ownerLeases.get(owner) !== token) return;
		this.commitOwnerCooldown(owner, now, cooldownMs);
	}

	/** Release an owner-level alert lease after a refused/failed send so retries keep the alert. */
	releaseOwnerAlert(owner: string, token: number): void {
		if (this.ownerLeases.get(owner) === token) this.ownerLeases.delete(owner);
	}

	/** Directly arm the owner-level `[Tail-alert]` cooldown (used by commit paths and tests). */
	commitOwnerCooldown(owner: string, now: number, cooldownMs = TAIL_ALERT_OWNER_COOLDOWN_MS): void {
		this.ownerLeases.delete(owner);
		if (this.ownerCooldownUntil.size >= MAX_TRACKED_ALERTS && !this.ownerCooldownUntil.has(owner)) {
			const oldest = this.ownerCooldownUntil.keys().next();
			if (!oldest.done) this.ownerCooldownUntil.delete(oldest.value);
		}
		this.ownerCooldownUntil.set(owner, now + cooldownMs);
	}

	/**
	 * Earliest moment a suppressed alert may fire again: a cooldown ends or an in-flight lease expires.
	 *
	 * Pass `owner` to look at one recipient's keys only: the tracker is shared by the boss and every sitting manager, and
	 * all keys are prefixed with the owner they belong to, so a manager's cooldown/lease must never delay the boss wake
	 * (and vice versa). Omitting `owner` keeps the legacy whole-tracker minimum.
	 */
	earliestWakeAt(now: number, owner?: string): number | undefined {
		let earliest: number | undefined;
		const consider = (at: number) => {
			if (at <= now) return;
			if (earliest === undefined || at < earliest) earliest = at;
		};
		const inOwnerScope = (key: string) => owner === undefined || key.startsWith(`${owner}\0`);
		for (const [key, until] of this.cooldownUntil) if (inOwnerScope(key)) consider(until);
		for (const [key, armedAt] of this.leases) if (inOwnerScope(key)) consider(armedAt + TAIL_ALERT_LEASE_MS);
		if (owner !== undefined) {
			const ownerEnd = this.ownerSuppressionEndAt(owner, now);
			if (ownerEnd !== undefined) consider(ownerEnd);
		} else {
			for (const [, until] of this.ownerCooldownUntil) consider(until);
			for (const [, armedAt] of this.ownerLeases) consider(armedAt + TAIL_ALERT_LEASE_MS);
		}
		return earliest;
	}

	/**
	 * Earliest moment this exact alert `key` may fire again (`undefined` = not suppressed): its own cooldown end and, when a
	 * footer for it is still in flight, the lease expiry. Scheduling must ask per key — an owner-wide minimum would let one
	 * alert's cooldown postpone an unsuppressed sibling alert of the same owner.
	 */
	suppressionEndAt(key: string, now: number): number | undefined {
		const until = this.cooldownUntil.get(key);
		let end = until !== undefined && until > now ? until : undefined;
		if (this.leaseHeld(key, now)) {
			const armedAt = this.leases.get(key);
			const expiry = (armedAt ?? now) + TAIL_ALERT_LEASE_MS;
			if (end === undefined || expiry > end) end = expiry;
		}
		return end;
	}

	clear(): void {
		this.seenAcceptEdges.clear();
		this.cooldownUntil.clear();
		this.leases.clear();
		this.ownerCooldownUntil.clear();
		this.ownerLeases.clear();
	}
}

export type ReadyBucket = "blocked" | "accept" | "reviewing";

export interface ReadyItemSnapshot {
	taskId: string;
	bucket: ReadyBucket;
	/** Stable fingerprint for change detection (excludes ticking elapsed durations). */
	fingerprint: string;
}

interface OwnerFooterBaseline {
	/** Normalized `[Capacity]` signature (excludes ticking bg_task elapsed durations). */
	capacitySig: string;
	/** Direct-tier & vacant-department idle members shown in the last committed snapshot. */
	idleMembers: Set<string>;
	/** Last committed `[READY]` items keyed by `taskId`. */
	readyItems: Map<string, ReadyItemSnapshot>;
	/** Normalized `[WAITING DEPENDENCY]` signature (so unchanged waiting deps are omitted on delta wakes). */
	waitingDepsSig: string;
	/** Normalized `[DECISIONS]` signature (so unchanged batch decision queues are omitted on unrelated turns). */
	decisionsSig?: string;
}

/**
 * Per-runtime incremental delta & `[Hint]` edge-dedupe tracker for outbound Boss/Manager footers.
 *
 * Uses commit-on-send semantics (mirroring `TailAlertTracker`): planning a footer never mutates the committed
 * baseline, and `[Hint]` edges are protected by a short in-flight lease that is confirmed on `commit()` or released
 * on `release()` so failed/refused sends never drop deltas or hints. Call `reset(owner)` on compaction or session-tree
 * switches so the next wake emits a fresh complete snapshot.
 */
export class FooterDeltaTracker {
	private readonly baselines = new Map<string, OwnerFooterBaseline>();
	private readonly seenHintEdges = new Set<string>();
	private readonly hintLeases = new Map<string, number>();

	getBaseline(owner: string): OwnerFooterBaseline | undefined {
		return this.baselines.get(owner);
	}

	commitBaseline(owner: string, baseline: OwnerFooterBaseline): void {
		if (this.baselines.size >= MAX_TRACKED_ALERTS && !this.baselines.has(owner)) {
			const oldest = this.baselines.keys().next();
			if (!oldest.done) this.baselines.delete(oldest.value);
		}
		this.baselines.set(owner, baseline);
	}

	private hintLeaseHeld(key: string, now: number): boolean {
		const armedAt = this.hintLeases.get(key);
		if (armedAt === undefined) return false;
		if (now - armedAt < TAIL_ALERT_LEASE_MS) return true;
		this.hintLeases.delete(key);
		return false;
	}

	/** Reserve leases for all not-yet-seen `[Hint]` edges in `keys`. Returns the newly reserved keys, or empty if all were already seen/leased. */
	reserveHintEdges(keys: readonly string[], now: number): Array<{ key: string; token: number }> {
		const reserved: Array<{ key: string; token: number }> = [];
		for (const key of keys) {
			if (this.seenHintEdges.has(key) || this.hintLeaseHeld(key, now)) continue;
			this.hintLeases.set(key, now);
			reserved.push({ key, token: now });
		}
		return reserved;
	}

	confirmHintEdges(entries: ReadonlyArray<{ key: string; token: number }>): void {
		for (const { key, token } of entries) {
			if (this.hintLeases.get(key) !== token) continue;
			this.hintLeases.delete(key);
			if (this.seenHintEdges.has(key)) continue;
			if (this.seenHintEdges.size >= MAX_TRACKED_ALERTS) {
				const oldest = this.seenHintEdges.values().next();
				if (!oldest.done) this.seenHintEdges.delete(oldest.value);
			}
			this.seenHintEdges.add(key);
		}
	}

	releaseHintEdges(entries: ReadonlyArray<{ key: string; token: number }>): void {
		for (const { key, token } of entries) {
			if (this.hintLeases.get(key) === token) this.hintLeases.delete(key);
		}
	}

	/** Drop one owner's baseline & hint history (e.g. after compaction/branch switch), or clear all owners when omitted. */
	reset(owner?: string): void {
		if (owner === undefined) {
			this.clear();
			return;
		}
		this.baselines.delete(owner);
		const prefix = `${owner}\0`;
		for (const key of [...this.seenHintEdges]) {
			if (key.startsWith(prefix)) this.seenHintEdges.delete(key);
		}
		for (const key of [...this.hintLeases.keys()]) {
			if (key.startsWith(prefix)) this.hintLeases.delete(key);
		}
	}

	clear(): void {
		this.baselines.clear();
		this.seenHintEdges.clear();
		this.hintLeases.clear();
	}
}

interface RoleBucket {
	busy: string[];
	idle: string[];
}

interface RoleBuckets {
	worker: RoleBucket;
	reviewer: RoleBucket;
	explorer: RoleBucket;
}

function emptyBuckets(): RoleBuckets {
	return {
		worker: { busy: [], idle: [] },
		reviewer: { busy: [], idle: [] },
		explorer: { busy: [], idle: [] },
	};
}

function classifyBucketRole(role: string | undefined): keyof RoleBuckets {
	if (role === "reviewer") return "reviewer";
	if (role === "explorer") return "explorer";
	return "worker";
}

function formatNameSample(names: readonly string[], limit: number): string {
	if (names.length <= limit) return names.join(", ");
	return `${names.slice(0, limit).join(", ")}, +${names.length - limit}`;
}

function formatDirectBuckets(buckets: RoleBuckets, showIdleNames: boolean): string {
	const parts: string[] = [];
	const entries: Array<[label: string, bucket: RoleBucket]> = [
		["W", buckets.worker],
		["R", buckets.reviewer],
		["E", buckets.explorer],
	];
	for (const [label, bucket] of entries) {
		const total = bucket.busy.length + bucket.idle.length;
		if (total === 0) continue;
		const idlePart =
			showIdleNames && bucket.idle.length > 0 ? ` (idle: ${formatNameSample(bucket.idle, 4)})` : "";
		parts.push(`${label} ${bucket.busy.length}/${total}${idlePart}`);
	}
	return parts.join(" · ");
}

function collectSubtreeDeptNames(team: Team, rootDept: string): Set<string> {
	const out = new Set<string>([rootDept]);
	const queue = [rootDept];
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const child of childDepartments(team, cur)) {
			if (!out.has(child.name)) {
				out.add(child.name);
				queue.push(child.name);
			}
		}
	}
	return out;
}

function activeDepartmentLead(team: Team, dept: Department): Member | undefined {
	if (!dept.manager) return undefined;
	const lead = team.members[dept.manager];
	return lead && lead.role === "manager" && (lead.department ?? "").trim() === dept.name ? lead : undefined;
}

interface DeptSummary {
	dept: Department;
	managerName?: string;
	managerUnavailable?: boolean;
	buckets: RoleBuckets;
	/** Direct members of `dept` itself when `dept` has no sitting manager (`vacant`), eligible for direct superior dispatch. */
	directVacantBuckets: RoleBuckets;
	/** Active/queued non-manager leaf execution tasks inside `dept`'s subtree (excludes manager umbrella tickets). */
	leafActiveTasks: CapacityTaskView[];
	pendingReviewCount: number;
	totalBusyStaff: number;
	totalStaff: number;
}

function summarizeChildDepartment(
	team: Team,
	dept: Department,
	busyMembers: ReadonlySet<string>,
	allTasks: readonly CapacityTaskView[],
	isUnavailable?: (name: string) => boolean,
): DeptSummary {
	const subtree = collectSubtreeDeptNames(team, dept.name);
	const lead = activeDepartmentLead(team, dept);
	const buckets = emptyBuckets();
	const directVacantBuckets = emptyBuckets();
	const leafMemberNames = new Set<string>();
	const subtreeManagerNames = new Set<string>();

	for (const m of Object.values(team.members)) {
		const mDept = (m.department ?? "").trim();
		if (!subtree.has(mDept)) continue;
		if (m.role === "manager") {
			subtreeManagerNames.add(m.name);
			continue;
		}
		leafMemberNames.add(m.name);
		if (isUnavailable?.(m.name)) continue;
		const key = classifyBucketRole(m.role);
		const isBusy = busyMembers.has(m.name);
		if (isBusy) {
			buckets[key].busy.push(m.name);
		} else {
			buckets[key].idle.push(m.name);
		}
		if (!lead && mDept === dept.name) {
			if (isBusy) {
				directVacantBuckets[key].busy.push(m.name);
			} else {
				directVacantBuckets[key].idle.push(m.name);
			}
		}
	}

	const leafActiveTasks: CapacityTaskView[] = [];
	let pendingReviewCount = 0;
	for (const t of allTasks) {
		const targetMember = team.members[t.target];
		const isManagerTarget = targetMember?.role === "manager";
		const inSubtree =
			leafMemberNames.has(t.target) ||
			subtreeManagerNames.has(t.target) ||
			(!targetMember && t.assignerDepartment ? subtree.has(t.assignerDepartment) : false);
		if (!inSubtree) continue;
		if (t.state === "pending_review" || t.reportedDone === true) {
			if (!isAutoClosingReviewDelivered(t)) pendingReviewCount += 1;
		} else if (!isManagerTarget && !t.waitingDependency) {
			leafActiveTasks.push(t);
		}
	}

	const totalBusyStaff = buckets.worker.busy.length + buckets.reviewer.busy.length + buckets.explorer.busy.length;
	const totalStaff =
		totalBusyStaff + buckets.worker.idle.length + buckets.reviewer.idle.length + buckets.explorer.idle.length;

	return {
		dept,
		...(lead
			? {
					managerName: lead.name,
					...(isUnavailable?.(lead.name) ? { managerUnavailable: true } : {}),
				}
			: {}),
		buckets,
		directVacantBuckets,
		leafActiveTasks,
		pendingReviewCount,
		totalBusyStaff,
		totalStaff,
	};
}

function formatDeptRoleCount(
	shortLabel: string,
	bucket: RoleBucket,
	vacantDirectBucket?: RoleBucket,
	showIdleNames = true,
): string | undefined {
	const total = bucket.busy.length + bucket.idle.length;
	if (total === 0) return undefined;
	const idleDirect = showIdleNames ? (vacantDirectBucket?.idle ?? []) : [];
	const idleHint = idleDirect.length > 0 ? ` (idle: ${formatNameSample(idleDirect, 3)})` : "";
	return `${shortLabel} ${bucket.busy.length}/${total}${idleHint}`;
}

function formatDeptSummaryChip(s: DeptSummary, showIdleNames = true): string {
	const isVacant = !s.managerName;
	const roleCounts = [
		formatDeptRoleCount("w", s.buckets.worker, isVacant ? s.directVacantBuckets.worker : undefined, showIdleNames),
		formatDeptRoleCount("r", s.buckets.reviewer, isVacant ? s.directVacantBuckets.reviewer : undefined, showIdleNames),
		formatDeptRoleCount("e", s.buckets.explorer, isVacant ? s.directVacantBuckets.explorer : undefined, showIdleNames),
	].filter((part): part is string => Boolean(part));

	const mgrTag = s.managerName
		? s.managerUnavailable
			? `mgr:${s.managerName}(paused)`
			: `mgr:${s.managerName}`
		: "vacant";
	const meta: string[] = [mgrTag];
	if (roleCounts.length > 0) meta.push(roleCounts.join(", "));
	if (s.totalStaff > 0 && s.totalBusyStaff === 0 && s.leafActiveTasks.length === 0) {
		meta.push("idle");
	}
	if (s.pendingReviewCount > 0) {
		meta.push(`review:${s.pendingReviewCount}`);
	}
	return `${s.dept.name}[${meta.join(" · ")}]`;
}

function taskAgeMs(task: CapacityTaskView, now: number): number {
	return Math.max(0, now - (task.startedAt ?? task.createdAt));
}

function roundAgeMs(task: CapacityTaskView, now: number): number {
	return Math.max(0, now - (task.roundStartedAt ?? task.startedAt ?? task.createdAt));
}

function progressSilenceMs(task: CapacityTaskView, now: number): number | undefined {
	if (task.lastProgressAt === undefined || !Number.isFinite(task.lastProgressAt) || task.lastProgressAt <= 0) {
		return undefined;
	}
	return Math.max(0, now - task.lastProgressAt);
}

/**
 * Determine the exact moment a `pending_review` task became ready for superior acceptance:
 * `max(deliveredAt, reviewFinishedAt, acceptanceState.updatedAt when stage === "ready")`.
 * Falls back to `startedAt ?? createdAt` (`explicit: false`) only for legacy records lacking phase timestamps.
 */
function acceptWaitAnchorOf(task: CapacityTaskView): { anchor: number; explicit: boolean } {
	const acc = liveAcceptanceStateOf(task);
	const candidates = [
		task.deliveredAt,
		task.reviewFinishedAt,
		acc?.stage === "ready" ? acc.updatedAt : undefined,
	].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
	if (candidates.length > 0) {
		return { anchor: Math.max(...candidates), explicit: true };
	}
	return { anchor: task.startedAt ?? task.createdAt, explicit: false };
}

function isAcceptWaitEligible(task: CapacityTaskView, now: number): boolean {
	// Reworked tasks (`reworkCount >= 1`) still trigger the one-shot Land-and-Split nudge as soon as their new version lands,
	// so Boss/Manager considers landing core & splitting P2s before issuing another rework round.
	if ((task.reworkCount ?? 0) >= 1) return true;
	const { anchor, explicit } = acceptWaitAnchorOf(task);
	const waitMs = Math.max(0, now - anchor);
	return waitMs >= (explicit ? TAIL_ACCEPT_WAIT_MS : TAIL_LONG_TASK_MS);
}

function formatAcceptWaitReason(task: CapacityTaskView, now: number): string {
	const { anchor, explicit } = acceptWaitAnchorOf(task);
	if (!explicit) return formatBottleneckReason(task, now);
	const waitMs = Math.max(0, now - anchor);
	const parts: string[] = [];
	if ((task.reworkCount ?? 0) >= 1) parts.push(`reworks: ${task.reworkCount}`);
	parts.push(`awaiting acceptance ${formatDuration(waitMs)}`);
	return parts.join(", ");
}

function isBottleneckTask(task: CapacityTaskView, now: number): boolean {
	const silence = progressSilenceMs(task, now);
	if (silence !== undefined && silence >= TAIL_NO_PROGRESS_MS) return true;
	const roundMs = roundAgeMs(task, now);
	if ((task.reworkCount ?? 0) >= 2) {
		return task.roundStartedAt !== undefined ? roundMs >= TAIL_REWORK_ROUND_MS : true;
	}
	return roundMs >= TAIL_LONG_TASK_MS;
}

/**
 * Worst bottleneck among the candidates that may actually be rendered *now*: a task whose own alert key is still cooling
 * down (or leased by an in-flight footer) drops out of the contest instead of masking an eligible sibling, which would
 * otherwise starve that sibling for the whole cooldown (the renderer only ever emits one alert line).
 */
function renderableBottleneck(
	tasks: readonly CapacityTaskView[],
	now: number,
	keyOf: (task: CapacityTaskView) => string,
	alertTracker: TailAlertTracker | undefined,
): CapacityTaskView | undefined {
	const eligible = alertTracker ? tasks.filter((task) => alertTracker.suppressionEndAt(keyOf(task), now) === undefined) : tasks;
	return pickWorstBottleneck(eligible, now);
}

function pickWorstBottleneck(tasks: readonly CapacityTaskView[], now: number): CapacityTaskView | undefined {
	let best: CapacityTaskView | undefined;
	for (const t of tasks) {
		if (!isBottleneckTask(t, now)) continue;
		if (!best) {
			best = t;
			continue;
		}
		const tSilent = (progressSilenceMs(t, now) ?? 0) >= TAIL_NO_PROGRESS_MS ? 1 : 0;
		const bSilent = (progressSilenceMs(best, now) ?? 0) >= TAIL_NO_PROGRESS_MS ? 1 : 0;
		if (tSilent !== bSilent) {
			if (tSilent > bSilent) best = t;
			continue;
		}
		const rDiff = (t.reworkCount ?? 0) - (best.reworkCount ?? 0);
		if (rDiff > 0 || (rDiff === 0 && roundAgeMs(t, now) > roundAgeMs(best, now))) {
			best = t;
		}
	}
	return best;
}

function countWaitingDependentsOf(taskId: string, allTasks: readonly CapacityTaskView[]): number {
	let count = 0;
	for (const t of allTasks) {
		if (t.waitingDependency !== true || t.dependencyBlock) continue;
		if (t.dependsOn?.some((dep) => dep.taskId === taskId)) count += 1;
	}
	return count;
}

function formatBottleneckReason(task: CapacityTaskView, now: number, blockedDependents = 0): string {
	const parts: string[] = [];
	const reworks = task.reworkCount ?? 0;
	const roundMs = roundAgeMs(task, now);
	const silence = progressSilenceMs(task, now);
	if (reworks >= 1) parts.push(`reworks: ${reworks}`);
	if (silence !== undefined && silence >= TAIL_NO_PROGRESS_MS) {
		parts.push(`no progress ${formatDuration(silence)}`);
		parts.push(reworks >= 1 && task.roundStartedAt !== undefined ? `round ${formatDuration(roundMs)}` : `elapsed ${formatDuration(roundMs)}`);
	} else if (reworks >= 1 && task.roundStartedAt !== undefined) {
		parts.push(`round ${formatDuration(roundMs)}`);
		if (silence !== undefined) parts.push(`last progress ${formatDuration(silence)} ago`);
	} else if (roundMs >= TAIL_LONG_TASK_MS) {
		parts.push(`elapsed ${formatDuration(roundMs)}`);
		if (silence !== undefined) parts.push(`last progress ${formatDuration(silence)} ago`);
	}
	if (blockedDependents > 0) {
		parts.push(`blocking ${blockedDependents} waiting task${blockedDependents === 1 ? "" : "s"}`);
	}
	return parts.join(", ") || "long-running";
}

function evaluateReviewBottleneck(
	reviewTask: CapacityTaskView,
	subjectTask: CapacityTaskView | undefined,
	now: number,
): { bottleneck: boolean; reviewMs: number; silenceMs?: number } {
	const revStart = reviewTask.startedAt ?? subjectTask?.reviewStartedAt ?? reviewTask.createdAt;
	const reviewMs = Math.max(0, now - revStart);
	const silenceMs = progressSilenceMs(reviewTask, now);
	const bottleneck = (silenceMs !== undefined && silenceMs >= TAIL_REVIEW_NO_PROGRESS_MS) || reviewMs >= TAIL_REVIEW_LONG_MS;
	return { bottleneck, reviewMs, ...(silenceMs !== undefined ? { silenceMs } : {}) };
}

/** Strip an existing trailing `[Capacity]` / `[READY]` / `[Tail-alert]` block before re-appending a fresh snapshot on retry/replay. */
export function stripCapacityFooter(text: string): string {
	return text.replace(CAPACITY_FOOTER_RE, "");
}

function cleanReadyLine(raw: string | undefined, maxChars: number): string | undefined {
	if (!raw) return undefined;
	const collapsed = redactCommandSecrets(raw)
		.replace(/\r?\n+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!collapsed) return undefined;
	return clipText(collapsed, maxChars, "…");
}

function compactReadySnippet(raw: string | undefined, maxChars: number): string | undefined {
	if (!raw) return undefined;
	const lines = redactCommandSecrets(raw)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !DELIVERABLE_HEADING_RE.test(line))
		.map((line) => line.replace(/^[-*•]+\s+/, "").replace(/^#{1,6}\s+/, "").trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;
	return clipText(lines[0]!.replace(/\s+/g, " "), maxChars, "…");
}

function shortReadyTaskLabel(task: CapacityTaskView): string | undefined {
	const explicit = cleanReadyLine(task.title, 28);
	if (explicit) return explicit;
	if (!task.goal) return undefined;
	const goal = extractTaskGoal(task.goal);
	return cleanReadyLine(goal || task.goal, 28);
}

function formatDiffStatTag(task: CapacityTaskView, team: Team): string {
	if (task.deliverableDiffStat) {
		const { files, added, deleted, binary } = task.deliverableDiffStat;
		if (files === 0 && added === 0 && deleted === 0 && !binary) return "wt:clean";
		if (added === 0 && deleted === 0 && binary) return `wt:${binary}bin`;
		return `wt:+${added}/-${deleted}${binary ? `(${binary}bin)` : ""}`;
	}
	if (task.hasWorktree) return "[wt]";
	if (team.members[task.target]?.role === "reviewer") return "[review]";
	return "[no-wt]";
}

function isTaskOwnedByDispatcher(task: CapacityTaskView, owner: string, mgrDept: string, team: Team): boolean {
	if (task.target === owner || task.target === "boss") return false;
	if (owner === "boss") {
		if (!task.assigner || task.assigner === "boss") return true;
		// Acting coverage for legacy rows left by a fired lead in a vacant (sub-)department, mirroring `actingVacantDeptsOf`.
		const dept = (task.assignerDepartment ?? "").trim();
		return Boolean(dept) && actingSuperiorOfDepartment(team, dept) === "boss";
	}
	if (task.assigner === owner) return true;
	const dept = (task.assignerDepartment ?? "").trim();
	if (!dept) return false;
	// Acting coverage: a sitting manager inherits tasks of a vacant (sub-)department along their chain.
	if (actingSuperiorOfDepartment(team, dept) === owner) return true;
	if (mgrDept && dept === mgrDept) {
		const prev = team.members[task.assigner];
		const stillLead = Boolean(prev && prev.role === "manager" && (prev.department ?? "").trim() === mgrDept);
		if (!stillLead) return true;
	}
	return false;
}

function acceptEdgeKeyOf(owner: string, task: CapacityTaskView): string {
	return `${owner}\0accept\0${task.taskId}:r${task.reworkCount ?? 0}:v${task.deliverableVersion ?? 0}`;
}

function reviewStragglerKeyOf(owner: string, taskId: string): string {
	return `${owner}\0review-straggler\0${taskId}`;
}

function deptStragglerKeyOf(owner: string, deptName: string, taskId: string): string {
	return `${owner}\0dept-straggler\0${deptName.trim()}:${taskId}`;
}

function bgSilentKeyOf(owner: string, bgId: string): string {
	return `${owner}\0bg-silent\0${bgId}`;
}

/** Resolve the direct child department of `mgrDept` (top-level for boss) that owns `dept`; undefined for the direct tier. */
function directChildDeptRoot(team: Team, isBoss: boolean, mgrDept: string, dept: string): string | undefined {
	const target = dept.trim();
	if (!target) return undefined;
	if (!isBoss && target === mgrDept) return undefined;
	const children = isBoss
		? team.departments.filter((d) => !(d.parent ?? "").trim())
		: childDepartments(team, mgrDept);
	for (const child of children) {
		if (child.name === target || collectSubtreeDeptNames(team, child.name).has(target)) return child.name;
	}
	return undefined;
}

/** Target member's department, or `assignerDepartment` for orphan tasks whose target member no longer exists. */
function taskScopeDeptOf(team: Team, task: CapacityTaskView): string {
	const member = team.members[task.target];
	return (member ? (member.department ?? "") : (task.assignerDepartment ?? "")).trim();
}

/** The single cooldown/dedupe key shared by straggler rendering (Trigger B/C) and scheduling (`nextTailAlertDueAt`). */
function stragglerAlertKeyOf(owner: string, mgrDept: string, isBoss: boolean, team: Team, task: CapacityTaskView): string {
	if (task.reviewOf) return reviewStragglerKeyOf(owner, task.taskId);
	const directKey = `${owner}\0direct-straggler\0${task.taskId}`;
	const dept = taskScopeDeptOf(team, task);
	if (!dept) return directKey;
	if (!isBoss && dept === mgrDept) return directKey;
	const deptName = directChildDeptRoot(team, isBoss, mgrDept, dept) ?? dept;
	return deptStragglerKeyOf(owner, deptName, task.taskId);
}

function isAwaitingAcceptanceTask(
	task: CapacityTaskView,
	activeReviewsBySubject: ReadonlyMap<string, CapacityTaskView[]>,
): boolean {
	const hasActiveReview = (activeReviewsBySubject.get(task.taskId)?.length ?? 0) > 0;
	const acc = liveAcceptanceStateOf(task);
	const inAcceptancePipeline =
		acc?.stage === "verifying" || acc?.stage === "waiting_reviewer" || acc?.stage === "reviewing";
	const isHardBlocked = Boolean(task.worktreeConflict?.trim()) || isFailedPendingReview(task) || acc?.stage === "blocked";
	return !((hasActiveReview || inAcceptancePipeline) && !isHardBlocked);
}

function isFailedPendingReview(task: CapacityTaskView): boolean {
	return (
		task.state === "pending_review" &&
		(task.metricStatus === "failed" ||
			(task.reportedDone !== true && Boolean(task.lastReportText && /^Failed:/i.test(task.lastReportText.trim()))))
	);
}

/** True during the brief handoff between a linked review's `deliver` and its auto-close settlement: hide from `ACCEPT`. */
function isAutoClosingReviewDelivered(task: CapacityTaskView): boolean {
	return Boolean(
		task.reviewOf &&
			task.state === "pending_review" &&
			task.reportedDone === true &&
			!isFailedPendingReview(task),
	);
}

/** Map each subject taskId to currently active/queued linked review tasks (`create_task({ reviewOf })`). */
function buildActiveReviewsBySubject(taskList: readonly CapacityTaskView[]): Map<string, CapacityTaskView[]> {
	const map = new Map<string, CapacityTaskView[]>();
	for (const task of taskList) {
		const subjectId = task.reviewOf?.trim();
		if (!subjectId) continue;
		if ((task.state !== "active" && task.state !== "queued") || task.reportedDone === true) continue;
		let list = map.get(subjectId);
		if (!list) {
			list = [];
			map.set(subjectId, list);
		}
		list.push(task);
	}
	return map;
}

/** Return the subject task's review verdict only when it still matches the subject's current deliverable version. */
function liveReviewVerdictOf(task: CapacityTaskView): CapacityReviewVerdict | undefined {
	const rv = task.reviewVerdict;
	if (!rv) return undefined;
	if (rv.forVersion !== undefined && task.deliverableVersion !== undefined && rv.forVersion !== task.deliverableVersion) {
		return undefined;
	}
	return rv;
}

function isBlockingReviewVerdict(verdict: CapacityReviewVerdict | undefined): boolean {
	return verdict?.status === "changes_required" || verdict?.status === "gaps_found";
}

/** Return the subject task's acceptance pipeline state only when it still matches the current deliverable version. */
function liveAcceptanceStateOf(task: CapacityTaskView): TaskAcceptanceState | undefined {
	const st = task.acceptanceState;
	if (!st) return undefined;
	if (task.deliverableVersion !== undefined && st.forVersion !== task.deliverableVersion) return undefined;
	return st;
}

function formatActiveReviewersTag(reviews: readonly CapacityTaskView[], now: number): string {
	const parts = reviews.slice(0, 2).map((r) => `${r.target} · ${formatDuration(taskAgeMs(r, now))}`);
	const extra = reviews.length > 2 ? `, +${reviews.length - 2}` : "";
	return `${parts.join(", ")}${extra}`;
}

interface ReadyQueueRow {
	taskId: string;
	bucket: ReadyBucket;
	line: string;
	/** Stable content fingerprint excluding ticking elapsed durations (for `[READY Δ]` change detection). */
	fingerprint: string;
	priority: number;
	createdAt: number;
}

function collectReadyQueueRows(
	owner: string,
	mgrDept: string,
	team: Team,
	taskList: readonly CapacityTaskView[],
	activeReviewsBySubject: ReadonlyMap<string, readonly CapacityTaskView[]>,
	now: number,
	options: { includeReportSnippet: boolean },
): { blocked: ReadyQueueRow[]; accept: ReadyQueueRow[]; reviewing: ReadyQueueRow[]; waitingDeps: Array<{ taskId: string; line: string; createdAt: number }> } {
	const blocked: ReadyQueueRow[] = [];
	const accept: ReadyQueueRow[] = [];
	const reviewing: ReadyQueueRow[] = [];
	const waitingDeps: Array<{ taskId: string; line: string; createdAt: number }> = [];

	for (const task of taskList) {
		if (!isTaskOwnedByDispatcher(task, owner, mgrDept, team)) continue;
		if (isAutoClosingReviewDelivered(task)) continue;
		const label = shortReadyTaskLabel(task);

		if (task.waitingDependency === true) {
			if (task.dependencyBlock) {
				const reason = cleanReadyLine(task.dependencyBlock.reason, 60) ?? "upstream dependency blocked";
				const cols = [task.taskId, task.target, ...(label ? [label] : []), `dependency blocked: ${reason}`];
				const line = `  ${cols.join("  ")}`;
				blocked.push({
					taskId: task.taskId,
					bucket: "blocked",
					line,
					fingerprint: line,
					priority: 1,
					createdAt: task.createdAt,
				});
			} else if (task.dependsOn && task.dependsOn.length > 0) {
				waitingDeps.push({
					taskId: task.taskId,
					line: `  ${task.taskId} → ${formatDependencySummary(task.dependsOn)}`,
					createdAt: task.createdAt,
				});
			}
			continue;
		}

		// Deterministic BLOCKED checks (highest priority; a task appears in at most one bucket).
		let blockReason: string | undefined;
		let blockPriority = 99;
		const conflict = cleanReadyLine(task.worktreeConflict, 36);
		const isFailedPending = isFailedPendingReview(task);

		if (conflict) {
			blockReason = `git conflict (${conflict})`;
			blockPriority = 0;
		} else if (isFailedPending) {
			blockReason = compactReadySnippet(task.lastReportText, 60) ?? "turn failed";
			blockPriority = 1;
		} else if ((task.state === "active" || task.state === "queued") && task.lastBlockerText?.trim()) {
			const note = cleanReadyLine(task.lastBlockerText, 60);
			if (note) {
				blockReason = `blocker: ${note}`;
				blockPriority = 2;
			}
		} else if (
			(task.state === "active" || task.state === "queued") &&
			task.reportedDone !== true &&
			task.stalledNote?.trim()
		) {
			const note = cleanReadyLine(task.stalledNote, 60);
			if (note) {
				blockReason = `stalled: ${note}`;
				blockPriority = 3;
			}
		}

		if (blockReason) {
			const cols = [task.taskId, task.target, ...(label ? [label] : []), blockReason];
			const line = `  ${cols.join("  ")}`;
			blocked.push({
				taskId: task.taskId,
				bucket: "blocked",
				line,
				fingerprint: line,
				priority: blockPriority,
				createdAt: task.createdAt,
			});
			continue;
		}

		if (task.state === "pending_review") {
			const versionTag =
				task.deliverableVersion !== undefined && task.deliverableVersion >= 1
					? `v${task.deliverableVersion}`
					: (task.reworkCount ?? 0) >= 1
						? `r${task.reworkCount}`
						: undefined;
			const acc = liveAcceptanceStateOf(task);
			if (acc?.stage === "verifying" || acc?.stage === "waiting_reviewer") {
				const stageNote = acc.stage === "verifying" ? "verifying checks" : "waiting reviewer";
				const cols = [
					task.taskId,
					task.target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					stageNote,
				];
				const line = `  ${cols.join("  ")}`;
				reviewing.push({
					taskId: task.taskId,
					bucket: "reviewing",
					line,
					fingerprint: `${task.taskId}|${task.target}|${label ?? ""}|${versionTag ?? ""}|${acc.stage}`,
					priority: 0,
					createdAt: task.createdAt,
				});
				continue;
			}
			const activeReviews = activeReviewsBySubject.get(task.taskId);
			if (activeReviews && activeReviews.length > 0) {
				const cols = [
					task.taskId,
					task.target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					formatActiveReviewersTag(activeReviews, now),
				];
				const stableReviewers = activeReviews
					.map((r) => `${r.taskId}:${r.target}`)
					.sort()
					.join(",");
				reviewing.push({
					taskId: task.taskId,
					bucket: "reviewing",
					line: `  ${cols.join("  ")}`,
					fingerprint: `${task.taskId}|${task.target}|${label ?? ""}|${versionTag ?? ""}|${stableReviewers}`,
					priority: 0,
					createdAt: task.createdAt,
				});
				continue;
			}

			const verdict = liveReviewVerdictOf(task);
			if (isBlockingReviewVerdict(verdict)) {
				const prefix =
					verdict!.status === "changes_required"
						? `changes required by ${verdict!.reviewer}`
						: `gaps found by ${verdict!.reviewer}`;
				const stripped = verdict!.summary ? verdict!.summary.replace(VERDICT_PREFIX_RE, "").trim() : "";
				const detail = cleanReadyLine(stripped, 48);
				const reason = detail ? `${prefix}: ${detail}` : prefix;
				const cols = [
					task.taskId,
					task.target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					reason,
				];
				const line = `  ${cols.join("  ")}`;
				blocked.push({
					taskId: task.taskId,
					bucket: "blocked",
					line,
					fingerprint: line,
					priority: 2,
					createdAt: task.createdAt,
				});
				continue;
			}
			if (acc?.stage === "blocked") {
				const reason = cleanReadyLine(acc.blockReason, 60) ?? "acceptance blocked";
				const cols = [
					task.taskId,
					task.target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					`acceptance blocked: ${reason}`,
				];
				const line = `  ${cols.join("  ")}`;
				blocked.push({
					taskId: task.taskId,
					bucket: "blocked",
					line,
					fingerprint: line,
					priority: 1,
					createdAt: task.createdAt,
				});
				continue;
			}

			const modeTag = formatDiffStatTag(task, team);
			const verdictTag =
				verdict?.status === "accepted"
					? `Review passed (${verdict.reviewer})`
					: verdict?.status === "reviewed"
						? `Reviewed (${verdict.reviewer})`
						: acc?.stage === "ready" && acc.reviewDecision === "exempt"
							? `Review exempt (${acc.exemptReason ?? "policy"})`
							: acc?.stage === "ready" && acc.reviewDecision === "skipped"
								? "No review required"
								: undefined;
			const evidence =
				cleanReadyLine(compactAcceptanceEvidence(acc), 52) ??
				cleanReadyLine(task.deliverableVerifySummary, 52) ??
				(options.includeReportSnippet ? compactReadySnippet(task.lastReportText, 52) : undefined);
			const cols = [
				task.taskId,
				task.target,
				...(label ? [label] : []),
				...(versionTag ? [versionTag] : []),
				modeTag,
				...(verdictTag ? [verdictTag] : []),
				...(evidence ? [evidence] : []),
			];
			const line = `  ${cols.join("  ")}`;
			accept.push({
				taskId: task.taskId,
				bucket: "accept",
				line,
				fingerprint: line,
				priority: 0,
				createdAt: task.createdAt,
			});
		}
	}

	blocked.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
	accept.sort((a, b) => a.createdAt - b.createdAt);
	reviewing.sort((a, b) => a.createdAt - b.createdAt);
	waitingDeps.sort((a, b) => a.createdAt - b.createdAt);
	return { blocked, accept, reviewing, waitingDeps };
}

function renderWaitingDependencyBlock(
	waitingDeps: ReadonlyArray<{ taskId: string; line: string; createdAt: number }>,
	maxRows: number,
): string {
	if (waitingDeps.length === 0) return "";
	const limit = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : Number.POSITIVE_INFINITY;
	const shown = waitingDeps.slice(0, limit);
	const omitted = waitingDeps.length - shown.length;
	const lines = ["[WAITING DEPENDENCY]", ...shown.map((row) => row.line)];
	if (omitted > 0) {
		lines.push(`  … +${omitted} more (call get_task({ section: "ready" }))`);
	}
	return lines.join("\n");
}

function readySnapshotMapOf(rows: {
	blocked: readonly ReadyQueueRow[];
	accept: readonly ReadyQueueRow[];
	reviewing: readonly ReadyQueueRow[];
}): Map<string, ReadyItemSnapshot> {
	const map = new Map<string, ReadyItemSnapshot>();
	for (const list of [rows.blocked, rows.accept, rows.reviewing]) {
		for (const row of list) {
			map.set(row.taskId, { taskId: row.taskId, bucket: row.bucket, fingerprint: row.fingerprint });
		}
	}
	return map;
}

const READY_BUCKET_TAG: Record<ReadyBucket, string> = {
	blocked: "BLOCKED",
	accept: "ACCEPT",
	reviewing: "REVIEWING",
};

const READY_BUCKET_ORDER: Record<ReadyBucket, number> = {
	blocked: 0,
	accept: 1,
	reviewing: 2,
};

function renderReadyDeltaBlock(
	rows: { blocked: readonly ReadyQueueRow[]; accept: readonly ReadyQueueRow[]; reviewing: readonly ReadyQueueRow[] },
	prevReady: ReadonlyMap<string, ReadyItemSnapshot>,
	maxRows: number,
	suppressTaskIds?: ReadonlySet<string>,
): string {
	const currentIds = new Set<string>();
	const deltaLines: string[] = [];

	// Added or changed rows in priority order: BLOCKED -> ACCEPT -> REVIEWING
	for (const list of [rows.blocked, rows.accept, rows.reviewing]) {
		for (const row of list) {
			currentIds.add(row.taskId);
			const prev = prevReady.get(row.taskId);
			if (!prev || prev.bucket !== row.bucket || prev.fingerprint !== row.fingerprint) {
				if (suppressTaskIds?.has(row.taskId)) continue;
				deltaLines.push(`  + ${READY_BUCKET_TAG[row.bucket]}  ${row.line.trimStart()}`);
			}
		}
	}

	// Removed rows (tasks that left all READY buckets, e.g. closed/reworked/unblocked)
	const removed: ReadyItemSnapshot[] = [];
	for (const [taskId, prev] of prevReady) {
		if (!currentIds.has(taskId)) removed.push(prev);
	}
	removed.sort((a, b) => READY_BUCKET_ORDER[a.bucket] - READY_BUCKET_ORDER[b.bucket] || a.taskId.localeCompare(b.taskId));
	for (const item of removed) {
		deltaLines.push(`  - ${READY_BUCKET_TAG[item.bucket]}  ${item.taskId}`);
	}

	if (deltaLines.length === 0) return "";

	const limit = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : Number.POSITIVE_INFINITY;
	const shown = deltaLines.slice(0, limit);
	const omitted = deltaLines.length - shown.length;
	const out: string[] = [`[READY Δ] B:${rows.blocked.length} · A:${rows.accept.length} · R:${rows.reviewing.length}`, ...shown];
	if (omitted > 0) {
		out.push(`  … +${omitted} more (call get_task({ section: "ready" }))`);
	}
	return out.join("\n");
}

function renderReadyBlock(
	rows: { blocked: readonly ReadyQueueRow[]; accept: readonly ReadyQueueRow[]; reviewing: readonly ReadyQueueRow[] },
	maxRows: number,
	showWhenEmpty: boolean,
): string {
	const total = rows.blocked.length + rows.accept.length + rows.reviewing.length;
	if (total === 0) {
		return showWhenEmpty ? "[READY]\n(no tasks awaiting acceptance or blocked)" : "";
	}
	const limit = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : Number.POSITIVE_INFINITY;
	const shownBlocked = rows.blocked.slice(0, limit);
	const remAfterBlocked = Number.isFinite(limit) ? Math.max(0, limit - shownBlocked.length) : Number.POSITIVE_INFINITY;
	const shownAccept = rows.accept.slice(0, remAfterBlocked);
	const remAfterAccept = Number.isFinite(remAfterBlocked)
		? Math.max(0, remAfterBlocked - shownAccept.length)
		: Number.POSITIVE_INFINITY;
	const shownReviewing = rows.reviewing.slice(0, remAfterAccept);
	const omitted = total - shownBlocked.length - shownAccept.length - shownReviewing.length;

	const lines: string[] = ["[READY]"];
	if (shownBlocked.length > 0) {
		lines.push(`BLOCKED (${rows.blocked.length})`);
		for (const row of shownBlocked) lines.push(row.line);
	}
	if (shownAccept.length > 0) {
		lines.push(`ACCEPT (${rows.accept.length})`);
		for (const row of shownAccept) lines.push(row.line);
	}
	if (shownReviewing.length > 0) {
		lines.push(`REVIEWING (${rows.reviewing.length})`);
		for (const row of shownReviewing) lines.push(row.line);
	}
	if (omitted > 0) {
		const hiddenParts: string[] = [];
		if (shownAccept.length === 0 && rows.accept.length > 0) hiddenParts.push(`${rows.accept.length} awaiting acceptance`);
		if (shownReviewing.length === 0 && rows.reviewing.length > 0) hiddenParts.push(`${rows.reviewing.length} under review`);
		const hiddenNote = hiddenParts.length > 0 ? ` (${hiddenParts.join(", ")})` : "";
		lines.push(`  … +${omitted} more${hiddenNote} (call get_task({ section: "ready" }))`);
	}
	return lines.join("\n");
}

interface CapacitySummaryComputation {
	isBoss: boolean;
	mgrDept: string;
	taskList: CapacityTaskView[];
	activeReviewsBySubject: Map<string, CapacityTaskView[]>;
	directBuckets: RoleBuckets;
	childSummaries: DeptSummary[];
	directStaffTotal: number;
	awaitingAcceptance: CapacityTaskView[];
	reviewingTasks: CapacityTaskView[];
	/** Direct-tier & vacant-department idle members in this snapshot. */
	actionableIdleMembers: Set<string>;
	/** Normalized signature excluding ticking bg_task elapsed durations (for unchanged `[Capacity]` omission). */
	capacitySig: string;
	renderCapacityLine: (showIdleNames: boolean) => string;
}

function buildCapacitySignature(
	directBuckets: RoleBuckets,
	childSummaries: readonly DeptSummary[],
	runningBgTasks: ReadonlyArray<CapacityBgTaskView> | undefined,
): string {
	const bucketSig = (b: RoleBucket) =>
		`${b.busy.length}/${b.busy.length + b.idle.length}:${[...b.idle].sort().join(",")}`;
	const directPart = `W=${bucketSig(directBuckets.worker)};R=${bucketSig(directBuckets.reviewer)};E=${bucketSig(directBuckets.explorer)}`;
	const deptPart = [...childSummaries]
		.sort((a, b) => a.dept.name.localeCompare(b.dept.name))
		.map((s) => {
			const mgr = s.managerName ? `${s.managerName}${s.managerUnavailable ? "!" : ""}` : "";
			const idleFlag = s.totalStaff > 0 && s.totalBusyStaff === 0 && s.leafActiveTasks.length === 0 ? "1" : "0";
			const vacantIdle = s.managerName
				? ""
				: [
						...s.directVacantBuckets.worker.idle,
						...s.directVacantBuckets.reviewer.idle,
						...s.directVacantBuckets.explorer.idle,
					]
						.sort()
						.join(",");
			return `${s.dept.name}:${mgr}:w=${s.buckets.worker.busy.length}/${s.buckets.worker.busy.length + s.buckets.worker.idle.length}:r=${s.buckets.reviewer.busy.length}/${s.buckets.reviewer.busy.length + s.buckets.reviewer.idle.length}:e=${s.buckets.explorer.busy.length}/${s.buckets.explorer.busy.length + s.buckets.explorer.idle.length}:i=${idleFlag}:p=${s.pendingReviewCount}:v=${vacantIdle}`;
		})
		.join("|");
	const bgPart = runningBgTasks?.length
		? [...runningBgTasks]
				.sort((a, b) => a.id.localeCompare(b.id))
				.map((bg) => `${bg.id}:${bg.tainted ? "1" : "0"}`)
				.join(",")
		: "";
	return `${directPart}||${deptPart}||${bgPart}`;
}

function computeCapacitySummary(input: CapacityInput): CapacitySummaryComputation | undefined {
	const { owner, team, isUnavailable } = input;
	const isBoss = owner === "boss";
	const ownerMember: Member | undefined = isBoss ? undefined : team.members[owner];
	if (!isBoss && ownerMember?.role !== "manager") return undefined;

	const mgrDept = isBoss ? "" : (ownerMember?.department ?? "").trim();
	if (!isBoss && !mgrDept) return undefined;

	const taskList = normalizeCapacityTasks(input);

	const busyMembers = new Set<string>();
	for (const t of taskList) {
		if (t.target === "boss" || t.waitingDependency === true) continue;
		if ((t.state === "active" || t.state === "queued") && t.reportedDone !== true) {
			busyMembers.add(t.target);
		}
	}

	const directBuckets = emptyBuckets();
	for (const m of Object.values(team.members)) {
		if (m.name === owner || m.role === "manager") continue;
		const mDept = (m.department ?? "").trim();
		if (isBoss ? mDept !== "" : mDept !== mgrDept) continue;
		if (isUnavailable?.(m.name)) continue;
		const key = classifyBucketRole(m.role);
		if (busyMembers.has(m.name)) {
			directBuckets[key].busy.push(m.name);
		} else {
			directBuckets[key].idle.push(m.name);
		}
	}

	const directChildDepts = isBoss
		? team.departments.filter((d) => !(d.parent ?? "").trim())
		: childDepartments(team, mgrDept);
	const childSummaries = directChildDepts.map((d) =>
		summarizeChildDepartment(team, d, busyMembers, taskList, isUnavailable),
	);

	const directStaffTotal =
		directBuckets.worker.busy.length +
		directBuckets.worker.idle.length +
		directBuckets.reviewer.busy.length +
		directBuckets.reviewer.idle.length +
		directBuckets.explorer.busy.length +
		directBuckets.explorer.idle.length;

	const activeReviewsBySubject = buildActiveReviewsBySubject(taskList);
	const ownedPendingReview = taskList.filter(
		(t) =>
			t.state === "pending_review" &&
			isTaskOwnedByDispatcher(t, owner, mgrDept, team) &&
			!isAutoClosingReviewDelivered(t),
	);
	const reviewingTasks: CapacityTaskView[] = [];
	const awaitingAcceptance: CapacityTaskView[] = [];
	for (const t of ownedPendingReview) {
		if (!isAwaitingAcceptanceTask(t, activeReviewsBySubject)) {
			reviewingTasks.push(t);
		} else {
			awaitingAcceptance.push(t);
		}
	}

	const actionableIdleMembers = new Set<string>([
		...directBuckets.worker.idle,
		...directBuckets.reviewer.idle,
		...directBuckets.explorer.idle,
		...childSummaries
			.filter((s) => !s.managerName)
			.flatMap((s) => [
				...s.directVacantBuckets.worker.idle,
				...s.directVacantBuckets.reviewer.idle,
				...s.directVacantBuckets.explorer.idle,
			]),
	]);

	const nowMs = input.now ?? Date.now();
	let bgChip = "";
	if (input.runningBgTasks && input.runningBgTasks.length > 0) {
		const bgSummary = input.runningBgTasks
			.slice(0, 2)
			.map((entry) => {
				const tag = cleanReadyLine(entry.label ?? entry.command, 28) ?? entry.id;
				const dur = formatDuration(Math.max(0, nowMs - entry.startedAt));
				return `${entry.id}: ${tag} · ${dur}${entry.tainted ? " · tainted" : ""}`;
			})
			.join(", ");
		const extra = input.runningBgTasks.length > 2 ? `, +${input.runningBgTasks.length - 2}` : "";
		bgChip = `BG ${input.runningBgTasks.length} (${bgSummary}${extra})`;
	}

	const renderCapacityLine = (showIdleNames: boolean): string => {
		const directText = formatDirectBuckets(directBuckets, showIdleNames);
		if (childSummaries.length > 0) {
			const segments: string[] = [];
			if (directText) segments.push(`direct: ${directText}`);
			segments.push(`depts: ${childSummaries.map((s) => formatDeptSummaryChip(s, showIdleNames)).join(" · ")}`);
			if (bgChip) segments.push(bgChip);
			return `[Capacity] ${segments.join(" | ")}`;
		}
		const flatParts = [directText, bgChip].filter(Boolean);
		return flatParts.length > 0 ? `[Capacity] ${flatParts.join(" · ")}` : "";
	};

	const capacitySig = buildCapacitySignature(directBuckets, childSummaries, input.runningBgTasks);

	return {
		isBoss,
		mgrDept,
		taskList,
		activeReviewsBySubject,
		directBuckets,
		childSummaries,
		directStaffTotal,
		awaitingAcceptance,
		reviewingTasks,
		actionableIdleMembers,
		capacitySig,
		renderCapacityLine,
	};
}

interface DecisionRow {
	taskId: string;
	target: string;
	hasWorktree: boolean;
	line: string;
	fingerprint: string;
	priority: number;
	createdAt: number;
}

interface DecisionsView {
	mergeReady: DecisionRow[];
	rework: DecisionRow[];
	needsDecision: DecisionRow[];
	inProgress: {
		active: number;
		verifying: number;
		reviewing: number;
		waitingDep: number;
		bg: number;
	};
	signature: string;
}

function collectDecisionsView(
	owner: string,
	mgrDept: string,
	team: Team,
	taskList: readonly CapacityTaskView[],
	activeReviewsBySubject: ReadonlyMap<string, readonly CapacityTaskView[]>,
	runningBgCount: number,
): DecisionsView {
	const mergeReady: DecisionRow[] = [];
	const rework: DecisionRow[] = [];
	const needsDecision: DecisionRow[] = [];
	const inProgress = {
		active: 0,
		verifying: 0,
		reviewing: 0,
		waitingDep: 0,
		bg: runningBgCount,
	};

	for (const task of taskList) {
		if (!isTaskOwnedByDispatcher(task, owner, mgrDept, team)) continue;
		if (isAutoClosingReviewDelivered(task)) continue;
		const label = shortReadyTaskLabel(task);

		if (task.waitingDependency === true) {
			if (task.dependencyBlock) {
				const reason = cleanReadyLine(task.dependencyBlock.reason, 56) ?? "dependency blocked";
				const cols = [task.taskId, task.target, ...(label ? [label] : []), `dependency: ${reason}`];
				const line = `  ${cols.join("  ")}`;
				needsDecision.push({
					taskId: task.taskId,
					target: task.target,
					hasWorktree: Boolean(task.hasWorktree),
					line,
					fingerprint: line,
					priority: 2,
					createdAt: task.createdAt,
				});
			} else {
				inProgress.waitingDep += 1;
			}
			continue;
		}

		// Linked review tasks in progress count under `reviewing` rather than actionable merge items.
		if (task.reviewOf && (task.state === "active" || task.state === "queued")) {
			inProgress.reviewing += 1;
			continue;
		}

		const conflict = cleanReadyLine(task.worktreeConflict, 36);
		const isFailedPending = isFailedPendingReview(task);
		const acc = liveAcceptanceStateOf(task);
		const verdict = liveReviewVerdictOf(task);
		const activeReviews = activeReviewsBySubject.get(task.taskId) ?? [];

		// 1) NEEDS DECISION: git conflicts, blockers, escalations, integration conflicts, failed turns, stalls.
		if (conflict) {
			const cols = [task.taskId, task.target, ...(label ? [label] : []), `git conflict (${conflict})`];
			const line = `  ${cols.join("  ")}`;
			needsDecision.push({
				taskId: task.taskId,
				target: task.target,
				hasWorktree: Boolean(task.hasWorktree),
				line,
				fingerprint: line,
				priority: 0,
				createdAt: task.createdAt,
			});
			continue;
		}
		if (isFailedPending) {
			const reason = compactReadySnippet(task.lastReportText, 56) ?? "turn failed";
			const cols = [task.taskId, task.target, ...(label ? [label] : []), reason];
			const line = `  ${cols.join("  ")}`;
			needsDecision.push({
				taskId: task.taskId,
				target: task.target,
				hasWorktree: Boolean(task.hasWorktree),
				line,
				fingerprint: line,
				priority: 1,
				createdAt: task.createdAt,
			});
			continue;
		}
		if ((task.state === "active" || task.state === "queued") && task.lastBlockerText?.trim()) {
			const note = cleanReadyLine(task.lastBlockerText, 56) ?? "blocked";
			const cols = [task.taskId, task.target, ...(label ? [label] : []), `blocker: ${note}`];
			const line = `  ${cols.join("  ")}`;
			needsDecision.push({
				taskId: task.taskId,
				target: task.target,
				hasWorktree: Boolean(task.hasWorktree),
				line,
				fingerprint: line,
				priority: 1,
				createdAt: task.createdAt,
			});
			continue;
		}
		if ((task.state === "active" || task.state === "queued") && task.reportedDone !== true && task.stalledNote?.trim()) {
			const note = cleanReadyLine(task.stalledNote, 56) ?? "stalled";
			const cols = [task.taskId, task.target, ...(label ? [label] : []), note];
			const line = `  ${cols.join("  ")}`;
			needsDecision.push({
				taskId: task.taskId,
				target: task.target,
				hasWorktree: Boolean(task.hasWorktree),
				line,
				fingerprint: line,
				priority: 3,
				createdAt: task.createdAt,
			});
			continue;
		}

		if (task.state === "pending_review") {
			if (acc?.stage === "blocked") {
				const reason = cleanReadyLine(acc.blockReason, 56) ?? "acceptance blocked";
				const isEscalation =
					Boolean(acc.autoReworkEscalationReason) ||
					acc.integrationStatus === "conflict" ||
					/no reviewer available|pinned reviewer|reviewer failed|no verdict/i.test(reason);
				const detail = acc.autoReworkEscalationReason
					? `${reason} (${cleanReadyLine(acc.autoReworkEscalationReason, 44) ?? "escalated"})`
					: reason;
				const cols = [task.taskId, task.target, ...(label ? [label] : []), detail];
				const line = `  ${cols.join("  ")}`;
				const row: DecisionRow = {
					taskId: task.taskId,
					target: task.target,
					hasWorktree: Boolean(task.hasWorktree),
					line,
					fingerprint: line,
					priority: isEscalation ? 1 : 2,
					createdAt: task.createdAt,
				};
				if (isEscalation) needsDecision.push(row);
				else rework.push(row);
				continue;
			}
			if (acc?.stage === "verifying") {
				inProgress.verifying += 1;
				continue;
			}
			if (acc?.stage === "waiting_reviewer" || acc?.stage === "reviewing" || activeReviews.length > 0) {
				if (activeReviews.length === 0) inProgress.reviewing += 1;
				continue;
			}
			if (isBlockingReviewVerdict(verdict)) {
				const summary = cleanReadyLine(verdict?.summary, 52);
				const reason = `${verdict!.status}${summary ? `: ${summary}` : ""}`;
				const cols = [task.taskId, task.target, ...(label ? [label] : []), reason];
				const line = `  ${cols.join("  ")}`;
				rework.push({
					taskId: task.taskId,
					target: task.target,
					hasWorktree: Boolean(task.hasWorktree),
					line,
					fingerprint: line,
					priority: 2,
					createdAt: task.createdAt,
				});
				continue;
			}

			// Otherwise ready for merge / settlement!
			const badges: string[] = [];
			if (acc?.checks.length && acc.checks.every((c) => c.ok)) badges.push("✓ checks");
			if (acc?.integrationStatus === "passed") badges.push("✓ integration");
			if (
				(acc?.reviewDecision === "required" && acc.stage === "ready") ||
				verdict?.status === "accepted" ||
				verdict?.status === "reviewed"
			) {
				badges.push("✓ review");
			} else if (acc?.reviewDecision === "exempt") {
				badges.push(`exempt (${acc.exemptReason ?? "policy"})`);
			}
			if (badges.length === 0) {
				badges.push(formatDiffStatTag(task, team));
			} else if (task.hasWorktree) {
				badges.push("[wt]");
			}
			const cols = [task.taskId, task.target, ...(label ? [label] : []), badges.join(" ")];
			const line = `  ${cols.join("  ")}`;
			mergeReady.push({
				taskId: task.taskId,
				target: task.target,
				hasWorktree: Boolean(task.hasWorktree),
				line,
				fingerprint: line,
				priority: 0,
				createdAt: task.createdAt,
			});
			continue;
		}

		if (task.state === "active" || task.state === "queued") {
			inProgress.active += 1;
		}
	}

	const byOrder = (a: DecisionRow, b: DecisionRow) =>
		a.priority - b.priority || a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId);
	mergeReady.sort(byOrder);
	rework.sort(byOrder);
	needsDecision.sort(byOrder);

	const signature = [
		`M:${mergeReady.map((r) => r.fingerprint).join("|")}`,
		`R:${rework.map((r) => r.fingerprint).join("|")}`,
		`D:${needsDecision.map((r) => r.fingerprint).join("|")}`,
	].join("\n");

	return { mergeReady, rework, needsDecision, inProgress, signature };
}

function renderDecisionsBlock(
	view: DecisionsView,
	options: { maxRows?: number; showWhenEmpty?: boolean } = {},
): string {
	const actionable = view.mergeReady.length + view.rework.length + view.needsDecision.length;
	const inProgTotal =
		view.inProgress.active +
		view.inProgress.verifying +
		view.inProgress.reviewing +
		view.inProgress.waitingDep +
		view.inProgress.bg;
	if (actionable === 0) {
		if (!options.showWhenEmpty) return "";
		if (inProgTotal === 0) return "[DECISIONS]\n(no pending decisions or in-progress tasks)";
		const ipParts: string[] = [];
		if (view.inProgress.active > 0) ipParts.push(`${view.inProgress.active} active`);
		if (view.inProgress.verifying > 0) ipParts.push(`${view.inProgress.verifying} verifying`);
		if (view.inProgress.reviewing > 0) ipParts.push(`${view.inProgress.reviewing} reviewing`);
		if (view.inProgress.waitingDep > 0) ipParts.push(`${view.inProgress.waitingDep} waiting-dep`);
		if (view.inProgress.bg > 0) ipParts.push(`${view.inProgress.bg} bg`);
		return `[DECISIONS]\n(no pending decisions)\nIN PROGRESS  ${inProgTotal} (${ipParts.join(" · ")})`;
	}

	const limit = Number.isFinite(options.maxRows ?? Number.POSITIVE_INFINITY)
		? Math.max(2, Math.floor(options.maxRows!))
		: Number.POSITIVE_INFINITY;
	let remaining = limit;
	const take = (list: readonly DecisionRow[]): DecisionRow[] => {
		if (!Number.isFinite(remaining)) return [...list];
		if (remaining <= 0) return [];
		const slice = list.slice(0, remaining);
		remaining -= slice.length;
		return slice;
	};

	const shownDecision = take(view.needsDecision);
	const shownMerge = take(view.mergeReady);
	const shownRework = take(view.rework);
	const omitted = actionable - shownDecision.length - shownMerge.length - shownRework.length;

	const lines: string[] = ["[DECISIONS]"];
	if (shownMerge.length > 0) {
		lines.push(`MERGE READY (${view.mergeReady.length})`);
		for (const row of shownMerge) lines.push(row.line);
		if (view.mergeReady.length >= 2) {
			const sampleItems = view.mergeReady
				.slice(0, 5)
				.map((r) => (r.hasWorktree ? `{ taskId: "${r.taskId}", merge: true }` : `{ taskId: "${r.taskId}" }`))
				.join(", ");
			const suffix = view.mergeReady.length > 5 ? ", ..." : "";
			lines.push(`  -> finish_task({ items: [${sampleItems}${suffix}] })`);
		}
	}
	if (shownRework.length > 0) {
		lines.push(`REWORK (${view.rework.length})`);
		for (const row of shownRework) lines.push(row.line);
	}
	if (shownDecision.length > 0) {
		lines.push(`NEEDS DECISION (${view.needsDecision.length})`);
		for (const row of shownDecision) lines.push(row.line);
	}
	if (omitted > 0) {
		lines.push(`  … +${omitted} more (call get_task({ section: "decisions" }))`);
	}
	if (inProgTotal > 0) {
		const ipParts: string[] = [];
		if (view.inProgress.active > 0) ipParts.push(`${view.inProgress.active} active`);
		if (view.inProgress.verifying > 0) ipParts.push(`${view.inProgress.verifying} verifying`);
		if (view.inProgress.reviewing > 0) ipParts.push(`${view.inProgress.reviewing} reviewing`);
		if (view.inProgress.waitingDep > 0) ipParts.push(`${view.inProgress.waitingDep} waiting-dep`);
		if (view.inProgress.bg > 0) ipParts.push(`${view.inProgress.bg} bg`);
		lines.push(`IN PROGRESS  ${inProgTotal} (${ipParts.join(" · ")})`);
	}
	return lines.join("\n");
}

/**
 * Render the standalone on-demand `[DECISIONS]` batch decision queue (`MERGE READY` / `REWORK` / `NEEDS DECISION` / `IN PROGRESS`)
 * for `get_task({ section: "decisions" })` without mutating any tail-alert or delta tracker state.
 */
export function formatDecisionsQueue(
	input: CapacityInput,
	options: { maxRows?: number; includeCapacity?: boolean } = {},
): string {
	const computed = computeCapacitySummary(input);
	if (!computed) return "[DECISIONS]\n(no pending decisions or in-progress tasks)";
	const view = collectDecisionsView(
		input.owner,
		computed.mgrDept,
		input.team,
		computed.taskList,
		computed.activeReviewsBySubject,
		input.runningBgTasks?.length ?? 0,
	);
	const block = renderDecisionsBlock(view, {
		maxRows: options.maxRows ?? Number.POSITIVE_INFINITY,
		showWhenEmpty: true,
	});
	const capacityLine = computed.renderCapacityLine(true);
	if (options.includeCapacity !== false && capacityLine) {
		return `${block}\n\n${capacityLine}`;
	}
	return block;
}

/**
 * Render the standalone on-demand `[READY]` actionable queue (plus optional live `[Capacity]` summary)
 * for `get_task({ section: "ready" })` without mutating any tail-alert or delta tracker state.
 */
export function formatReadyQueue(
	input: CapacityInput,
	options: { maxRows?: number; includeCapacity?: boolean } = {},
): string {
	const computed = computeCapacitySummary(input);
	if (!computed) return "[READY]\n(no tasks awaiting acceptance or blocked)";
	const now = input.now ?? Date.now();
	const rows = collectReadyQueueRows(
		input.owner,
		computed.mgrDept,
		input.team,
		computed.taskList,
		computed.activeReviewsBySubject,
		now,
		{ includeReportSnippet: true },
	);
	const readyBlock = renderReadyBlock(rows, options.maxRows ?? Number.POSITIVE_INFINITY, true);
	const waitingBlock = renderWaitingDependencyBlock(rows.waitingDeps, options.maxRows ?? Number.POSITIVE_INFINITY);
	const capacityLine = computed.renderCapacityLine(true);
	const sections = [readyBlock];
	if (waitingBlock) sections.push(waitingBlock);
	if (options.includeCapacity !== false && capacityLine) {
		sections.push(capacityLine);
	}
	return sections.join("\n\n");
}

/**
 * Merge the ledger views with the in-flight pending jobs exactly like rendering does, so scheduling and rendering agree on
 * which tasks are in scope and when a straggler crosses `TAIL_LONG_TASK_MS`.
 */
function normalizeCapacityTasks(input: CapacityInput): CapacityTaskView[] {
	const taskList: CapacityTaskView[] = [];
	const taskById = new Map<string, CapacityTaskView>();
	for (const raw of input.tasks) {
		const pendingJob = input.pending?.get(raw.taskId);
		const startedAt = raw.startedAt ?? pendingJob?.startedAt;
		const enriched: CapacityTaskView = startedAt !== undefined ? { ...raw, startedAt } : raw;
		taskList.push(enriched);
		taskById.set(raw.taskId, enriched);
	}
	if (input.pending) {
		for (const [taskId, job] of input.pending) {
			if (taskById.has(taskId)) continue;
			const synthetic: CapacityTaskView = {
				taskId,
				target: job.target,
				assigner: job.assigner ?? "boss",
				state: "active",
				createdAt: job.acceptedAt,
				...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
			};
			taskList.push(synthetic);
			taskById.set(taskId, synthetic);
		}
	}
	return taskList;
}

/**
 * Compute the trailing `\n\n[Capacity] ...` (plus optional `\n[Tail-alert] ...`) footer plus the `commit()` / `release()`
 * pair that settles the lease of every edge rendered into it: commit only after the outbound delivery succeeded, release on
 * refusal/failure so the next retry still carries the same `[Tail-alert]`.
 */
export function planCapacityFooter(input: CapacityInput): { footer: string; commit: () => void; release: () => void } {
	const noop = () => {};
	const { owner, team, alertTracker, deltaTracker } = input;
	const feedback: AgentFeedbackLevel = input.feedback ?? "normal";
	const forceFull = Boolean(input.forceFull) || feedback === "verbose";
	const coveredSet =
		feedback === "compact" && !forceFull && input.payloadContext?.coveredTaskIds?.length
			? new Set(input.payloadContext.coveredTaskIds)
			: undefined;
	const hasInlineNext = Boolean(feedback === "compact" && !forceFull && input.payloadContext?.hasInlineNext);
	const now = input.now ?? Date.now();
	const computed = computeCapacitySummary(input);
	if (!computed) return { footer: "", commit: noop, release: noop };

	const {
		isBoss,
		mgrDept,
		taskList,
		activeReviewsBySubject,
		directBuckets,
		childSummaries,
		directStaffTotal,
		awaitingAcceptance,
		actionableIdleMembers,
		capacitySig,
		renderCapacityLine,
	} = computed;
	const hasRunningBg = Boolean(input.runningBgTasks && input.runningBgTasks.length > 0);
	if (directStaffTotal === 0 && childSummaries.length === 0 && !hasRunningBg) {
		return { footer: "", commit: noop, release: noop };
	}

	const prevBaseline = deltaTracker && !forceFull ? deltaTracker.getBaseline(owner) : undefined;
	const readyRows = collectReadyQueueRows(owner, mgrDept, team, taskList, activeReviewsBySubject, now, {
		includeReportSnippet: false,
	});
	const nextReadyMap = readySnapshotMapOf(readyRows);
	const displayReadyRows = coveredSet
		? {
				blocked: readyRows.blocked.filter((r) => !coveredSet.has(r.taskId)),
				accept: readyRows.accept.filter((r) => !coveredSet.has(r.taskId)),
				reviewing: readyRows.reviewing.filter((r) => !coveredSet.has(r.taskId)),
			}
		: readyRows;
	const rawReadyBlock =
		feedback === "minimal"
			? ""
			: prevBaseline
				? renderReadyDeltaBlock(readyRows, prevBaseline.readyItems, READY_FOOTER_MAX_ROWS, coveredSet)
				: renderReadyBlock(displayReadyRows, READY_FOOTER_MAX_ROWS, false);

	// 4) Evaluate role-aware, edge/cooldown-gated `[Tail-alert]`
	const directIdleWorkers = directBuckets.worker.idle;
	const directTotalWorkers = directBuckets.worker.busy.length + directIdleWorkers.length;
	const deptIdleWorkers = childSummaries.reduce((sum, s) => sum + s.buckets.worker.idle.length, 0);
	const totalIdleWorkersInScope = directIdleWorkers.length + deptIdleWorkers;

	let alertLine = "";
	let alertCommit = noop;
	let alertRelease = noop;
	const ownerCanAlert = !alertTracker || alertTracker.canFireForOwner(owner, now);

	// Trigger A: Reworked or long-running `pending_review` task(s) waiting on `owner` while idle workers are available.
	// Multiple eligible tasks are coalesced into ONE alert line instead of firing separately per task.
	if (ownerCanAlert && totalIdleWorkersInScope >= 1) {
		const eligibleAccept = awaitingAcceptance.filter((t) => {
			if (t.worktreeConflict?.trim()) return false;
			if (isFailedPendingReview(t)) return false;
			if (isBlockingReviewVerdict(liveReviewVerdictOf(t))) return false;
			if (liveAcceptanceStateOf(t)?.stage === "blocked") return false;
			if (!isAcceptWaitEligible(t, now)) return false;
			if (!alertTracker) return true;
			const edgeKey = acceptEdgeKeyOf(owner, t);
			return alertTracker.canFireAcceptEdge(edgeKey) && alertTracker.suppressionEndAt(edgeKey, now) === undefined;
		});
		if (eligibleAccept.length > 0) {
			const ownerLease = alertTracker ? alertTracker.reserveOwnerAlert(owner, now) : undefined;
			if (!alertTracker || ownerLease !== undefined) {
				const reserved: Array<{ task: CapacityTaskView; key: string; token: number }> = [];
				if (alertTracker) {
					for (const task of eligibleAccept) {
						const edgeKey = acceptEdgeKeyOf(owner, task);
						const token = alertTracker.reserveAcceptEdge(edgeKey, now);
						if (token !== undefined) reserved.push({ task, key: edgeKey, token });
					}
					if (reserved.length === 0) {
						alertTracker.releaseOwnerAlert(owner, ownerLease!);
					}
				}
				const targets = alertTracker ? reserved.map((r) => r.task) : eligibleAccept;
				if (targets.length === 1) {
					const only = targets[0]!;
					alertLine = `[Tail-alert] ${only.taskId} awaits your acceptance (${formatAcceptWaitReason(only, now)}) while ${totalIdleWorkersInScope} worker(s) sit idle — if core P0/P1 pass, merge & settle now and split non-blocking P2/tests/docs into new tasks for idle workers (Land-and-Split) instead of reworking in place.`;
				} else if (targets.length > 1) {
					const sample = formatNameSample(
						targets.map((t) => t.taskId),
						3,
					);
					alertLine = `[Tail-alert] ${targets.length} tasks await your acceptance (${sample}) while ${totalIdleWorkersInScope} worker(s) sit idle — if core P0/P1 pass, merge & settle now (batch finish_task / worktree merge) and split non-blocking P2/tests/docs into new tasks for idle workers (Land-and-Split) instead of reworking in place.`;
				}
				if (alertLine && alertTracker && ownerLease !== undefined) {
					alertCommit = () => {
						for (const entry of reserved) alertTracker.confirmAcceptEdge(entry.key, entry.token);
						alertTracker.confirmOwnerAlert(owner, ownerLease, now);
					};
					alertRelease = () => {
						for (const entry of reserved) alertTracker.releaseEdgeLease(entry.key, entry.token);
						alertTracker.releaseOwnerAlert(owner, ownerLease);
					};
				}
			}
		}
	}

	// Trigger B: Direct-tier active straggler bottleneck while >=60% & >=2 direct workers sit idle
	if (ownerCanAlert && !alertLine && directTotalWorkers >= 3 && directIdleWorkers.length >= 2) {
		const idleRatio = directIdleWorkers.length / directTotalWorkers;
		const directActiveWorkerTasks = taskList.filter((t) => {
			if (t.target === owner || t.target === "boss" || t.waitingDependency === true) return false;
			if ((t.state !== "active" && t.state !== "queued") || t.reportedDone === true) return false;
			// Review tasks belong to Trigger C/R so their alert key always stays `review-straggler`.
			if (t.reviewOf) return false;
			const targetMember = team.members[t.target];
			if (targetMember?.role === "manager") return false;
			if (targetMember && classifyBucketRole(targetMember.role) !== "worker") return false;
			return isTaskOwnedByDispatcher(t, owner, mgrDept, team);
		});
		if (
			idleRatio >= TAIL_IDLE_RATIO_THRESHOLD &&
			directActiveWorkerTasks.length >= 1 &&
			directActiveWorkerTasks.length <= 2
		) {
			const directKeyOf = (task: CapacityTaskView) => stragglerAlertKeyOf(owner, mgrDept, isBoss, team, task);
			const bottleneck = renderableBottleneck(directActiveWorkerTasks, now, directKeyOf, alertTracker);
			if (bottleneck) {
				const cdKey = directKeyOf(bottleneck);
				const ownerLease = alertTracker ? alertTracker.reserveOwnerAlert(owner, now) : undefined;
				const cdLease = alertTracker && ownerLease !== undefined ? alertTracker.reserveCooldown(cdKey, now) : undefined;
				if (alertTracker && ownerLease !== undefined && cdLease === undefined) {
					alertTracker.releaseOwnerAlert(owner, ownerLease);
				}
				if (!alertTracker || (ownerLease !== undefined && cdLease !== undefined)) {
					const depCount = countWaitingDependentsOf(bottleneck.taskId, taskList);
					alertLine = `[Tail-alert] Long-tail bottleneck on ${bottleneck.taskId} (${formatBottleneckReason(bottleneck, now, depCount)}) with ${directIdleWorkers.length}/${directTotalWorkers} workers idle (${formatNameSample(directIdleWorkers, 3)}) — keep ${bottleneck.taskId} strictly on blocking P0/P1; peel untouched files via update_task + create_task to idle workers, or merge accepted core first and fan out follow-ups.`;
					if (alertTracker && ownerLease !== undefined && cdLease !== undefined) {
						alertCommit = () => {
							alertTracker.confirmCooldown(cdKey, cdLease, now);
							alertTracker.confirmOwnerAlert(owner, ownerLease, now);
						};
						alertRelease = () => {
							alertTracker.releaseEdgeLease(cdKey, cdLease);
							alertTracker.releaseOwnerAlert(owner, ownerLease);
						};
					}
				}
			}
		}
	}

	// Trigger C: Cross-department bottleneck (1-2 leaf stragglers in child departments while sibling departments & >=60% staff sit idle)
	if (ownerCanAlert && !alertLine && childSummaries.length >= 2) {
		const totalStaff =
			directStaffTotal + childSummaries.reduce((sum, s) => sum + s.totalStaff, 0);
		const totalBusy =
			directBuckets.worker.busy.length +
			directBuckets.reviewer.busy.length +
			directBuckets.explorer.busy.length +
			childSummaries.reduce((sum, s) => sum + s.totalBusyStaff, 0);
		const totalIdle = totalStaff - totalBusy;
		const idleDepts = childSummaries.filter(
			(s) => s.totalStaff > 0 && s.totalBusyStaff === 0 && s.leafActiveTasks.length === 0,
		);
		const allDeptLeafActiveTasks = childSummaries.flatMap((s) => s.leafActiveTasks);
		if (
			totalStaff >= 4 &&
			totalIdle / totalStaff >= TAIL_IDLE_RATIO_THRESHOLD &&
			idleDepts.length >= 1 &&
			allDeptLeafActiveTasks.length >= 1 &&
			allDeptLeafActiveTasks.length <= 2
		) {
			const deptKeyOf = (task: CapacityTaskView) => stragglerAlertKeyOf(owner, mgrDept, isBoss, team, task);
			const bottleneckTask = renderableBottleneck(allDeptLeafActiveTasks, now, deptKeyOf, alertTracker);
			const bottleneckSummary = bottleneckTask
				? childSummaries.find((s) => s.leafActiveTasks.includes(bottleneckTask))
				: undefined;
			if (bottleneckSummary && bottleneckTask) {
				const cdKey = deptKeyOf(bottleneckTask);
				const ownerLease = alertTracker ? alertTracker.reserveOwnerAlert(owner, now) : undefined;
				const cdLease = alertTracker && ownerLease !== undefined ? alertTracker.reserveCooldown(cdKey, now) : undefined;
				if (alertTracker && ownerLease !== undefined && cdLease === undefined) {
					alertTracker.releaseOwnerAlert(owner, ownerLease);
				}
				if (!alertTracker || (ownerLease !== undefined && cdLease !== undefined)) {
					const idleNames = formatNameSample(
						idleDepts.map((s) => s.dept.name),
						3,
					);
					const leadRef = bottleneckSummary.managerName ?? bottleneckSummary.dept.name;
					const depCount = countWaitingDependentsOf(bottleneckTask.taskId, taskList);
					alertLine = `[Tail-alert] Cross-department bottleneck in "${bottleneckSummary.dept.name}" (${bottleneckTask.taskId}: ${formatBottleneckReason(bottleneckTask, now, depCount)}) while ${idleNames} sit idle — dispatch idle review/explorer capacity on already-merged commits (<base>..<dept-branch>), or instruct ${leadRef} to Land-and-Split non-blocking P2s instead of waiting on a full-department barrier.`;
					if (alertTracker && ownerLease !== undefined && cdLease !== undefined) {
						alertCommit = () => {
							alertTracker.confirmCooldown(cdKey, cdLease, now);
							alertTracker.confirmOwnerAlert(owner, ownerLease, now);
						};
						alertRelease = () => {
							alertTracker.releaseEdgeLease(cdKey, cdLease);
							alertTracker.releaseOwnerAlert(owner, ownerLease);
						};
					}
				}
			}
		}
	}

	// Trigger R: Long-running or silent linked `reviewOf` review task (measured by review duration & reviewer activity, not subject creation time)
	if (ownerCanAlert && !alertLine) {
		const taskById = new Map(taskList.map((t) => [t.taskId, t]));
		let worstReview: { review: CapacityTaskView; subjectId: string; reviewMs: number; silenceMs?: number } | undefined;
		for (const [subjectId, reviews] of activeReviewsBySubject.entries()) {
			const subjectTask = taskById.get(subjectId);
			for (const reviewTask of reviews) {
				if (!isTaskOwnedByDispatcher(reviewTask, owner, mgrDept, team)) continue;
				const cdKey = reviewStragglerKeyOf(owner, reviewTask.taskId);
				if (alertTracker && alertTracker.suppressionEndAt(cdKey, now) !== undefined) continue;
				const evalRes = evaluateReviewBottleneck(reviewTask, subjectTask, now);
				if (!evalRes.bottleneck) continue;
				if (!worstReview || evalRes.reviewMs > worstReview.reviewMs) {
					worstReview = {
						review: reviewTask,
						subjectId,
						reviewMs: evalRes.reviewMs,
						...(evalRes.silenceMs !== undefined ? { silenceMs: evalRes.silenceMs } : {}),
					};
				}
			}
		}
		if (worstReview) {
			const cdKey = reviewStragglerKeyOf(owner, worstReview.review.taskId);
			const ownerLease = alertTracker ? alertTracker.reserveOwnerAlert(owner, now) : undefined;
			const cdLease = alertTracker && ownerLease !== undefined ? alertTracker.reserveCooldown(cdKey, now) : undefined;
			if (alertTracker && ownerLease !== undefined && cdLease === undefined) {
				alertTracker.releaseOwnerAlert(owner, ownerLease);
			}
			if (!alertTracker || (ownerLease !== undefined && cdLease !== undefined)) {
				const reasonParts = [`reviewing ${formatDuration(worstReview.reviewMs)}`];
				if (worstReview.silenceMs !== undefined && worstReview.silenceMs >= TAIL_REVIEW_NO_PROGRESS_MS) {
					reasonParts.push(`no progress ${formatDuration(worstReview.silenceMs)}`);
				} else if (worstReview.silenceMs !== undefined) {
					reasonParts.push(`last progress ${formatDuration(worstReview.silenceMs)} ago`);
				}
				alertLine = `[Tail-alert] Review of ${worstReview.subjectId} by ${worstReview.review.target} (${worstReview.review.taskId}: ${reasonParts.join(", ")}) — check progress via get_task({ taskId: "${worstReview.review.taskId}" }) or reassign if stalled.`;
				if (alertTracker && ownerLease !== undefined && cdLease !== undefined) {
					alertCommit = () => {
						alertTracker.confirmCooldown(cdKey, cdLease, now);
						alertTracker.confirmOwnerAlert(owner, ownerLease, now);
					};
					alertRelease = () => {
						alertTracker.releaseEdgeLease(cdKey, cdLease);
						alertTracker.releaseOwnerAlert(owner, ownerLease);
					};
				}
			}
		}
	}

	// Trigger BG: Running background verification command (`bg_task`) with prolonged silence (no stdout/stderr output)
	if (ownerCanAlert && !alertLine && input.runningBgTasks && input.runningBgTasks.length > 0) {
		let worstBg: { bg: CapacityBgTaskView; silentMs: number; runMs: number } | undefined;
		for (const bg of input.runningBgTasks) {
			if (bg.lastOutputAt === undefined || !Number.isFinite(bg.lastOutputAt) || bg.lastOutputAt <= 0) continue;
			const silentMs = Math.max(0, now - bg.lastOutputAt);
			if (silentMs < TAIL_BG_SILENT_MS) continue;
			const cdKey = bgSilentKeyOf(owner, bg.id);
			if (alertTracker && alertTracker.suppressionEndAt(cdKey, now) !== undefined) continue;
			const runMs = Math.max(0, now - bg.startedAt);
			if (!worstBg || silentMs > worstBg.silentMs) {
				worstBg = { bg, silentMs, runMs };
			}
		}
		if (worstBg) {
			const cdKey = bgSilentKeyOf(owner, worstBg.bg.id);
			const ownerLease = alertTracker ? alertTracker.reserveOwnerAlert(owner, now) : undefined;
			const cdLease = alertTracker && ownerLease !== undefined ? alertTracker.reserveCooldown(cdKey, now) : undefined;
			if (alertTracker && ownerLease !== undefined && cdLease === undefined) {
				alertTracker.releaseOwnerAlert(owner, ownerLease);
			}
			if (!alertTracker || (ownerLease !== undefined && cdLease !== undefined)) {
				const tag = cleanReadyLine(worstBg.bg.label ?? worstBg.bg.command, 32) ?? worstBg.bg.id;
				alertLine = `[Tail-alert] Background command ${worstBg.bg.id} (${tag}) silent for ${formatDuration(worstBg.silentMs)} (running ${formatDuration(worstBg.runMs)}) — check bg_task({ action: "status", id: "${worstBg.bg.id}" }) or cancel if hung.`;
				if (alertTracker && ownerLease !== undefined && cdLease !== undefined) {
					alertCommit = () => {
						alertTracker.confirmCooldown(cdKey, cdLease, now);
						alertTracker.confirmOwnerAlert(owner, ownerLease, now);
					};
					alertRelease = () => {
						alertTracker.releaseEdgeLease(cdKey, cdLease);
						alertTracker.releaseOwnerAlert(owner, ownerLease);
					};
				}
			}
		}
	}

	// 5) Contextual on-demand `[Hint]` (suppressed whenever a higher-priority `[Tail-alert]` already fires,
	// and edge-deduplicated per unreviewed worktree deliverable version when `deltaTracker` is supplied):
	// surface idle reviewer capacity directly when delivered worktrees are waiting for acceptance.
	let hintLine = "";
	let hintReserved: Array<{ key: string; token: number }> = [];
	const deliveredWorktrees = awaitingAcceptance.filter(
		(t) => {
			const acc = liveAcceptanceStateOf(t);
			return (
				!isFailedPendingReview(t) &&
				!t.worktreeConflict?.trim() &&
				!liveReviewVerdictOf(t) &&
				acc?.stage !== "blocked" &&
				acc?.reviewDecision !== "exempt" &&
				acc?.reviewDecision !== "skipped" &&
				Boolean(t.hasWorktree || t.deliverableDiffStat)
			);
		},
	);
	let reviewerHintApplicable = false;
	if (feedback !== "minimal" && !alertLine && deliveredWorktrees.length > 0) {
		const directIdleReviewers = [
			...directBuckets.reviewer.idle,
			...childSummaries.filter((s) => !s.managerName).flatMap((s) => s.directVacantBuckets.reviewer.idle),
		];
		const idleReviewDepts = childSummaries.filter(
			(s) =>
				Boolean(s.managerName) &&
				!s.managerUnavailable &&
				s.buckets.reviewer.idle.length > 0 &&
				s.totalBusyStaff === 0 &&
				s.leafActiveTasks.length === 0,
		);
		const reviewerRef =
			directIdleReviewers.length > 0
				? formatNameSample(directIdleReviewers, 3)
				: idleReviewDepts.length > 0
					? formatNameSample(
							idleReviewDepts.map((s) => s.dept.name),
							2,
						)
					: "";
		if (reviewerRef) {
			reviewerHintApplicable = true;
			const hintKeys = deliveredWorktrees.map(
				(t) => `${owner}\0hint\0${t.taskId}:v${t.deliverableVersion ?? 0}:r${t.reworkCount ?? 0}`,
			);
			const shouldEmitHint = !deltaTracker
				? true
				: (hintReserved = deltaTracker.reserveHintEdges(hintKeys, now)).length > 0;
			if (shouldEmitHint) {
				hintLine = `[Hint] Idle reviewer capacity (${reviewerRef}) while ${deliveredWorktrees.length} delivered worktree(s) await acceptance — dispatch independent review or finish_task({ ..., merge: true }) if already verified.`;
			}
		}
	}

	// 5b) Explorer Opportunity `[Hint]` (soft, objective, edge-deduplicated once per `(owner, rootTaskId, phase)`):
	// never fires alongside a higher-priority `[Tail-alert]` or Reviewer `[Hint]`, and permanently suppresses once
	// any explorer task is open or completed under the current root task.
	let explorerHintApplicable = false;
	if (
		feedback !== "minimal" &&
		!alertLine &&
		!reviewerHintApplicable &&
		!hintLine &&
		input.explorerOpportunity &&
		input.explorerOpportunity.explorerTasksCount === 0
	) {
		const opp = input.explorerOpportunity;
		const directIdleExplorers = [
			...directBuckets.explorer.idle,
			...childSummaries.filter((s) => !s.managerName).flatMap((s) => s.directVacantBuckets.explorer.idle),
		];
		const idleExplorerDepts = childSummaries.filter(
			(s) =>
				Boolean(s.managerName) &&
				!s.managerUnavailable &&
				s.buckets.explorer.idle.length > 0 &&
				s.totalBusyStaff === 0 &&
				s.leafActiveTasks.length === 0,
		);
		const totalExplorersInScope =
			directBuckets.explorer.idle.length +
			directBuckets.explorer.busy.length +
			childSummaries.reduce(
				(sum, s) => sum + s.buckets.explorer.idle.length + s.buckets.explorer.busy.length,
				0,
			);
		const hasIdleExplorer = directIdleExplorers.length > 0 || idleExplorerDepts.length > 0;
		const converged = opp.openStaffTasks === 0;
		const convergedQualifies =
			converged &&
			((opp.completedStaffTasks >= 3 && opp.touchedModulesCount >= 3) ||
				opp.completedStaffTasks >= 5 ||
				opp.totalReworks >= 2 ||
				opp.completedReviews >= 2);
		const noExplorerConvergedQualifies =
			converged &&
			((opp.completedStaffTasks >= 3 && opp.touchedModulesCount >= 3) ||
				opp.completedStaffTasks >= 5 ||
				opp.totalReworks >= 2);
		const milestoneQualifies =
			!converged &&
			hasIdleExplorer &&
			opp.completedStaffTasks >= 3 &&
			((opp.completedStaffTasks >= 4 && opp.touchedModulesCount >= 3) ||
				opp.maxSingleTaskReworks >= 2 ||
				opp.completedReviews >= 3);

		const phase =
			hasIdleExplorer && convergedQualifies
				? "converged"
				: hasIdleExplorer && milestoneQualifies
					? "milestone"
					: totalExplorersInScope === 0 && noExplorerConvergedQualifies
						? "converged-hire"
						: undefined;

		if (phase) {
			explorerHintApplicable = true;
			const edgeKey = `${owner}\0explorer-hint\0${opp.rootTaskId}:${phase}`;
			const shouldEmitExplorerHint = !deltaTracker
				? true
				: (hintReserved = deltaTracker.reserveHintEdges([edgeKey], now)).length > 0;
			if (shouldEmitExplorerHint) {
				const statParts: string[] = [
					`${opp.completedStaffTasks} done${opp.touchedModulesCount >= 2 ? ` across ${opp.touchedModulesCount} modules` : ""}`,
				];
				if (opp.completedReviews > 0) statParts.push(`${opp.completedReviews} review(s)`);
				if (opp.totalReworks >= 2) statParts.push(`${opp.totalReworks} reworks`);
				statParts.push("0 explorer");
				const statsText = statParts.join(", ");
				if (directIdleExplorers.length > 0) {
					const explorerRef = formatNameSample(directIdleExplorers, 2);
					const primaryTarget = directIdleExplorers[0]!;
					hintLine = `[Hint] Fresh-eyes acceptance opportunity (root ${opp.rootTaskId}: ${statsText}) — idle explorer: ${explorerRef}; consider create_task({ target: "${primaryTarget}", options: { independent: true }, goal: "..." }) before final delivery.`;
				} else if (idleExplorerDepts.length > 0) {
					const deptRef = formatNameSample(
						idleExplorerDepts.map((s) => s.dept.name),
						2,
					);
					hintLine = `[Hint] Fresh-eyes acceptance opportunity (root ${opp.rootTaskId}: ${statsText}) — idle explorer in ${deptRef}; consider an independent acceptance pass before final delivery.`;
				} else {
					hintLine = `[Hint] Fresh-eyes acceptance opportunity (root ${opp.rootTaskId}: ${statsText}; no explorer on roster) — consider hiring a temporary explorer for independent acceptance before final delivery.`;
				}
			}
		}
	}

	// 5c) Coordination-load `[Org Hint]` (soft, purely structural, edge-deduplicated once per `(owner, anchorId)`):
	// yields to `[Tail-alert]`, Reviewer `[Hint]`, and Explorer `[Hint]`, and fires before static 10-person span caps
	// when parallel worktrees, pending decisions, scope overlaps, dependencies, or reworks push direct coordination load high.
	let orgHintApplicable = false;
	if (
		(feedback === "normal" || feedback === "verbose") &&
		!alertLine &&
		!reviewerHintApplicable &&
		!explorerHintApplicable &&
		!hintLine &&
		input.orgLoad
	) {
		const load = input.orgLoad;
		const canSubdivide = load.depth < load.maxDepartmentDepth && load.directStaffCount >= 4;
		const highParallelLoad =
			load.directStaffCount >= 5 &&
			(load.activeWorktrees >= 3 || load.pendingDecisions >= 3 || load.overlappingScopes >= 2);
		const highCoordinationLoad =
			load.directStaffCount >= 4 && (load.recentReworks >= 3 || load.activeDependencies >= 3);
		const wideSpanEarly = load.directStaffCount >= 7;
		if (canSubdivide && (highParallelLoad || highCoordinationLoad || wideSpanEarly)) {
			orgHintApplicable = true;
			const edgeKey = `${owner}\0org-hint\0${load.anchorId}`;
			const shouldEmitOrgHint = !deltaTracker
				? true
				: (hintReserved = deltaTracker.reserveHintEdges([edgeKey], now)).length > 0;
			if (shouldEmitOrgHint) {
				const metricParts: string[] = [`direct ${load.directStaffCount}`];
				if (load.activeWorktrees > 0) metricParts.push(`worktrees ${load.activeWorktrees}`);
				if (load.pendingDecisions > 0) metricParts.push(`pending ${load.pendingDecisions}`);
				if (load.overlappingScopes > 0) metricParts.push(`overlaps ${load.overlappingScopes}`);
				if (load.activeDependencies > 0) metricParts.push(`deps ${load.activeDependencies}`);
				if (load.recentReworks > 0) metricParts.push(`reworks ${load.recentReworks}`);
				const deptNoun = isBoss ? "department" : "sub-department";
				const header = `[Org Hint] High coordination load (${metricParts.join(" · ")}) — consider grouping related work into a ${deptNoun} via dept({ action: "create", name, hireManager, members }).`;
				const groups = (load.suggestedGroups ?? [])
					.filter((g) => g.members.length >= 2)
					.slice(0, 3);
				if (groups.length > 0) {
					const groupText = groups
						.map((g) => `${g.label} (${g.members.slice(0, 4).join(", ")}${g.members.length > 4 ? `, +${g.members.length - 4}` : ""} · ${g.reason})`)
						.join(" | ");
					hintLine = `${header}\n  Suggested: ${groupText}`;
				} else {
					hintLine = header;
				}
			}
		}
	}

	// 5d) Stage-aware single-line `[Next]` action cue (suppressed when `[Tail-alert]` fires, edge-deduplicated so
	// unchanged wakes stay 0 bytes; offloads wake-up priority & wrap-up checklists from static system prompts).
	// Yields to state predicates (`*HintApplicable`), not merely rendered `hintLine`, so deduped hints never let
	// lower-priority `[Next]` lines leak onto an unchanged wake.
	const totalBusyInScope =
		directBuckets.worker.busy.length +
		directBuckets.reviewer.busy.length +
		directBuckets.explorer.busy.length +
		childSummaries.reduce((sum, s) => sum + s.totalBusyStaff, 0);
	const uncoveredBlockedCount = displayReadyRows.blocked.length;
	const uncoveredAcceptCount = displayReadyRows.accept.length;

	let nextLine = "";
	if (feedback !== "minimal" && !alertLine) {
		const reserveNext = (keys: readonly string[]): boolean => {
			if (!deltaTracker) return true;
			const reserved = deltaTracker.reserveHintEdges(keys, now);
			if (reserved.length === 0) return false;
			hintReserved = [...hintReserved, ...reserved];
			return true;
		};
		const hasOpenSubtasks = taskList.some((t) => t.target !== "boss");
		const higherHintApplicable = reviewerHintApplicable || explorerHintApplicable || orgHintApplicable;

		if (
			isBoss &&
			!explorerHintApplicable &&
			!orgHintApplicable &&
			input.explorerOpportunity &&
			input.explorerOpportunity.openStaffTasks === 0 &&
			input.explorerOpportunity.completedStaffTasks >= 1 &&
			!hasOpenSubtasks
		) {
			const opp = input.explorerOpportunity;
			const key = `${owner}\0next-wrapup\0${opp.rootTaskId}:${opp.completedStaffTasks}`;
			if (reserveNext([key])) {
				nextLine = `[Next] All subtasks under root ${opp.rootTaskId} are closed — run final verification if needed, close root via finish_task, and report conclusion, key changes, trade-offs, and verification.`;
			}
		} else if (readyRows.blocked.length > 0 && (!hasInlineNext || uncoveredBlockedCount > 0)) {
			const keys = readyRows.blocked.map((b) => `${owner}\0next-blocked\0${b.taskId}:${b.line}`);
			if (reserveNext(keys)) {
				nextLine =
					"[Next] Unblock BLOCKED first — use rework_task for P0/P1 failures, or update_task to expand writeScope on scope blockers.";
			}
		} else if (!hasInlineNext && !higherHintApplicable && awaitingAcceptance.length > 0 && totalIdleWorkersInScope >= 1) {
			const keys = awaitingAcceptance.map((t) => `${owner}\0next-accept\0${t.taskId}:v${t.deliverableVersion ?? 0}`);
			if (reserveNext(keys)) {
				nextLine =
					"[Next] Land-and-Split: merge verified P0/P1 via finish_task({ ..., merge: true }) now; split non-blocking P2/docs into fresh tasks for idle workers.";
			}
		} else if (
			!hasInlineNext &&
			!higherHintApplicable &&
			awaitingAcceptance.length === 0 &&
			totalIdleWorkersInScope === 0 &&
			totalBusyInScope > 0
		) {
			const key = `${owner}\0next-wait\0${capacitySig}`;
			if (reserveNext([key])) {
				nextLine = "[Next] Active subtasks are running with no local actions pending — call wait() if nothing local remains.";
			}
		}
	}

	const capacityChanged = !prevBaseline || capacitySig !== prevBaseline.capacitySig;
	const hasNewlyIdle =
		prevBaseline !== undefined &&
		[...actionableIdleMembers].some((name) => !prevBaseline.idleMembers.has(name));
	const unreviewedAcceptCount = awaitingAcceptance.filter(
		(t) => !isFailedPendingReview(t) && !t.worktreeConflict?.trim() && !liveReviewVerdictOf(t),
	).length;
	const showIdleNames =
		!prevBaseline ||
		forceFull ||
		hasNewlyIdle ||
		readyRows.blocked.length > 0 ||
		unreviewedAcceptCount > 0 ||
		Boolean(alertLine) ||
		Boolean(hintLine);
	const allowCapacityLine =
		feedback === "minimal"
			? false
			: feedback === "compact"
				? Boolean(
						forceFull ||
							alertLine ||
							reviewerHintApplicable ||
							uncoveredBlockedCount > 0 ||
							(capacityChanged && (uncoveredAcceptCount > 0 || totalBusyInScope > 0 || hasRunningBg)),
					)
				: capacityChanged;
	const capacityLine = allowCapacityLine ? renderCapacityLine(showIdleNames) : "";
	const waitingDepsSig = readyRows.waitingDeps.map((w) => w.line).join("\n");
	const waitingDepsChanged = !prevBaseline || waitingDepsSig !== prevBaseline.waitingDepsSig;
	const waitingDepsBlock =
		feedback !== "minimal" && readyRows.waitingDeps.length > 0 && (waitingDepsChanged || forceFull)
			? renderWaitingDependencyBlock(readyRows.waitingDeps, READY_FOOTER_MAX_ROWS)
			: "";

	const decisionsView = collectDecisionsView(
		owner,
		mgrDept,
		team,
		taskList,
		activeReviewsBySubject,
		input.runningBgTasks?.length ?? 0,
	);
	const actionableDecisionCount =
		decisionsView.mergeReady.length + decisionsView.rework.length + decisionsView.needsDecision.length;
	const mergedCount = input.mergedCount ?? 1;
	const shouldShowDecisions =
		feedback !== "minimal" &&
		mergedCount >= 2 &&
		actionableDecisionCount >= 1 &&
		(!prevBaseline || decisionsView.signature !== prevBaseline.decisionsSig || forceFull);
	const decisionsBlock = shouldShowDecisions
		? renderDecisionsBlock(decisionsView, { maxRows: READY_FOOTER_MAX_ROWS, showWhenEmpty: false })
		: "";
	// In `compact`, `[DECISIONS]` already supersedes `[READY Δ]` for batched wakes so tasks are never listed twice.
	const readyBlock = feedback === "compact" && decisionsBlock ? "" : rawReadyBlock;

	const footerLines: string[] = [];
	if (capacityLine) footerLines.push(capacityLine);
	if (readyBlock) footerLines.push(readyBlock);
	if (decisionsBlock) footerLines.push(decisionsBlock);
	if (waitingDepsBlock) footerLines.push(waitingDepsBlock);
	if (hintLine) footerLines.push(hintLine);
	if (nextLine) footerLines.push(nextLine);
	if (alertLine) footerLines.push(alertLine);

	const nextBaseline: OwnerFooterBaseline = {
		capacitySig,
		idleMembers: actionableIdleMembers,
		readyItems: nextReadyMap,
		waitingDepsSig,
		// Commit the decisions baseline only when [DECISIONS] actually rendered — or when the queue is empty, so a
		// recurrence of the same signature (render → queue cleared → same signature returns) is not suppressed forever.
		// A non-empty queue below the mergedCount >= 2 display threshold keeps the previous baseline for the same reason a
		// single-item wake must not consume it.
		...(shouldShowDecisions || actionableDecisionCount === 0
			? { decisionsSig: decisionsView.signature }
			: prevBaseline?.decisionsSig !== undefined
				? { decisionsSig: prevBaseline.decisionsSig }
				: {}),
	};
	const commit = () => {
		alertCommit();
		if (deltaTracker) {
			if (hintReserved.length > 0) deltaTracker.confirmHintEdges(hintReserved);
			deltaTracker.commitBaseline(owner, nextBaseline);
		}
	};
	const release = () => {
		alertRelease();
		if (deltaTracker && hintReserved.length > 0) {
			deltaTracker.releaseHintEdges(hintReserved);
		}
	};

	if (footerLines.length === 0) {
		return { footer: "", commit, release };
	}

	return {
		footer: `\n\n${footerLines.join("\n")}`,
		commit,
		release,
	};
}

/**
 * Build the trailing `\n\n[Capacity] ...` (plus optional `\n[Tail-alert] ...`) footer for `boss` or a sitting `manager`.
 * Returns `""` for leaf members or empty rosters so zero noise is added.
 */
export function buildCapacityFooter(input: CapacityInput): string {
	const planned = planCapacityFooter(input);
	planned.commit();
	return planned.footer;
}

/**
 * Join an outbound body with a `[Capacity]` footer without leaving leading blank lines when the body is empty
 * (Pi's `Follow-up:` / `Steering:` queue banner renders only the first line up to `\n`).
 */
export function joinCapacityFooter(body: string, footer: string): string {
	if (!footer) return body;
	return body.trim() ? `${body}${footer}` : footer.replace(/^\n+/, "");
}

/** Append a fresh `[Capacity]` / `[Tail-alert]` footer to an outbound Boss/Manager wake-up payload (idempotent across retries). */
export function appendCapacityFooter(payload: string, input: CapacityInput): string {
	const base = stripCapacityFooter(payload);
	const footer = buildCapacityFooter(input);
	return joinCapacityFooter(base, footer);
}

/**
 * Earliest moment a fresh `[Tail-alert]` could fire for this owner, or `undefined` when nothing in scope is pending.
 *
 * Scope: the same members the triggers can name as a bottleneck — direct staff plus (Trigger C) leaf tasks inside the
 * owner's child departments; `boss` covers every department, a sitting manager only its subtree. Departments outside that
 * scope are excluded, so an unrelated straggler can never keep the scheduler awake.
 *
 * Three cases, all measured against a silent stretch: a task that is still short contributes its `TAIL_LONG_TASK_MS`
 * crossing, a task that has already crossed (a straggler nobody looked at for >15 min) contributes `now` so the alert is
 * due immediately instead of "never", and a cooldown/lease that currently suppresses the alert defers that moment to its
 * end. Suppression is asked per alert key (the very key the trigger would render: accept edge, direct straggler, or
 * department straggler) and per owner: the tracker is shared by every recipient and by every sibling alert of one owner,
 * so neither another owner's nor another alert's cooldown may postpone this wake. The wake itself only re-renders the
 * footer for the due key, which the lease/dedupe tracker keeps idempotent.
 */
export function nextTailAlertDueAt(input: CapacityInput): number | undefined {
	const { owner, team, alertTracker, isUnavailable } = input;
	const now = input.now ?? Date.now();
	const isBoss = owner === "boss";
	const ownerMember: Member | undefined = isBoss ? undefined : team.members[owner];
	if (!isBoss && ownerMember?.role !== "manager") return undefined;
	const mgrDept = isBoss ? "" : (ownerMember?.department ?? "").trim();
	if (!isBoss && !mgrDept) return undefined;

	// Scope mirrors the three triggers: ownership (`isTaskOwnedByDispatcher`) gates Trigger A/B and review tasks, while
	// Trigger C (cross-department bottleneck) covers leaf tasks inside the owner's child departments — for `boss` every
	// department. A task no trigger can render must not schedule a wake; tasks that can render keep the crossing/`now`
	// semantics even before the numeric thresholds (>=60% idle, 1-2 stragglers) are met, because the wake only re-renders
	// an idempotent footer.
	const alertKeys = (task: CapacityTaskView): string[] => {
		if (task.state === "pending_review") {
			const acceptKey = acceptEdgeKeyOf(owner, task);
			// A delivered accept edge is permanently deduplicated: it can never render again, so it must never schedule a wake.
			if (alertTracker && !alertTracker.canFireAcceptEdge(acceptKey)) return [];
			return [acceptKey];
		}
		return [stragglerAlertKeyOf(owner, mgrDept, isBoss, team, task)];
	};

	let earliestDue: number | undefined;
	const consider = (at: number) => {
		if (earliestDue === undefined || at < earliestDue) earliestDue = at;
	};
	const normalizedTasks = normalizeCapacityTasks(input);
	const taskById = new Map(normalizedTasks.map((t) => [t.taskId, t]));
	const activeReviewsBySubject = buildActiveReviewsBySubject(normalizedTasks);
	for (const task of normalizedTasks) {
		if (task.target === owner || task.target === "boss" || task.waitingDependency === true) continue;
		const targetMember = team.members[task.target];
		// Trigger A renders a manager-targeted pending_review accept edge while Trigger B/C skip manager targets;
		// only skip manager targets for the active/queued straggler paths so scheduling stays aligned with rendering.
		if (targetMember?.role === "manager" && task.state !== "pending_review") continue;
		// Trigger A renders a pending_review accept edge regardless of the deliverer's availability (acceptance is the
		// owner's action and the deliverable already exists), so only the straggler paths skip paused/stopping targets.
		if (task.state !== "pending_review" && isUnavailable?.(task.target)) continue;
		if (isAutoClosingReviewDelivered(task)) continue;
		const owned = isTaskOwnedByDispatcher(task, owner, mgrDept, team);
		const dept = taskScopeDeptOf(team, task);
		const inChildDept = Boolean(directChildDeptRoot(team, isBoss, mgrDept, dept));
		if (task.state === "pending_review") {
			if (!owned) continue;
			if (task.worktreeConflict?.trim()) continue;
			if (!isAwaitingAcceptanceTask(task, activeReviewsBySubject)) continue;
			if (isFailedPendingReview(task)) continue;
			if (isBlockingReviewVerdict(liveReviewVerdictOf(task))) continue;
			if (liveAcceptanceStateOf(task)?.stage === "blocked") continue;
		}
		const tracked =
			task.state === "pending_review" ? true : (task.state === "active" || task.state === "queued") && task.reportedDone !== true;
		if (!tracked) continue;
		if (task.state !== "pending_review") {
			if (task.reviewOf) {
				// Trigger R requires ownership; a non-owned review task can only render through Trigger C inside a child department.
				if (!owned && !inChildDept) continue;
			} else {
				const workerTarget = !targetMember || classifyBucketRole(targetMember.role) === "worker";
				if (!(owned && workerTarget) && !inChildDept) continue;
			}
		}
		let rawDue: number;
		if (task.state === "pending_review") {
			if ((task.reworkCount ?? 0) >= 1) {
				rawDue = now;
			} else {
				const { anchor, explicit } = acceptWaitAnchorOf(task);
				rawDue = anchor + (explicit ? TAIL_ACCEPT_WAIT_MS : TAIL_LONG_TASK_MS);
			}
		} else if (task.reviewOf && owned) {
			// Owned review tasks render via Trigger R first (or C earlier with the same review key); non-owned ones only via C
			// and therefore use the generic active-straggler thresholds below.
			const subject = taskById.get(task.reviewOf);
			const revStart = task.startedAt ?? subject?.reviewStartedAt ?? task.createdAt;
			const revDurationDue = revStart + TAIL_REVIEW_LONG_MS;
			const revSilenceDue =
				task.lastProgressAt !== undefined && task.lastProgressAt > 0
					? task.lastProgressAt + TAIL_REVIEW_NO_PROGRESS_MS
					: Number.POSITIVE_INFINITY;
			rawDue = Math.min(revDurationDue, revSilenceDue);
		} else {
			const roundStart = task.roundStartedAt ?? task.startedAt ?? task.createdAt;
			const roundThreshold =
				(task.reworkCount ?? 0) >= 2 && task.roundStartedAt !== undefined ? TAIL_REWORK_ROUND_MS : TAIL_LONG_TASK_MS;
			const roundDue = roundStart + roundThreshold;
			const progressDue =
				task.lastProgressAt !== undefined && task.lastProgressAt > 0
					? task.lastProgressAt + TAIL_NO_PROGRESS_MS
					: Number.POSITIVE_INFINITY;
			rawDue = Math.min(roundDue, progressDue);
		}
		// Clamped to `now` so an already-overdue straggler is due immediately, then deferred only by its own key.
		const wanted = Math.max(rawDue, now);
		const keys = alertKeys(task);
		if (keys.length === 0) continue;
		let due = wanted;
		if (alertTracker) {
			for (const key of keys) {
				const suppressedUntil = alertTracker.suppressionEndAt(key, now);
				if (suppressedUntil !== undefined && suppressedUntil > due) due = suppressedUntil;
			}
		}
		consider(due);
	}
	if (input.runningBgTasks && input.runningBgTasks.length > 0) {
		for (const bg of input.runningBgTasks) {
			if (bg.lastOutputAt === undefined || !Number.isFinite(bg.lastOutputAt) || bg.lastOutputAt <= 0) continue;
			const bgKey = bgSilentKeyOf(owner, bg.id);
			let due = Math.max(bg.lastOutputAt + TAIL_BG_SILENT_MS, now);
			if (alertTracker) {
				const suppressedUntil = alertTracker.suppressionEndAt(bgKey, now);
				if (suppressedUntil !== undefined && suppressedUntil > due) due = suppressedUntil;
			}
			consider(due);
		}
	}
	// Nothing pending in scope: no wake at all. Otherwise defer by any active owner-level `[Tail-alert]` cooldown/lease too.
	if (earliestDue !== undefined && alertTracker) {
		const ownerUntil = alertTracker.ownerSuppressionEndAt(owner, now);
		if (ownerUntil !== undefined && ownerUntil > earliestDue) {
			earliestDue = ownerUntil;
		}
	}
	return earliestDue;
}

/** Milliseconds until the next `[Tail-alert]` could fire (`0` when it is already due); `undefined` when nothing is pending. */
export function tailAlertWakeDelayMs(input: CapacityInput): number | undefined {
	const dueAt = nextTailAlertDueAt(input);
	if (dueAt === undefined) return undefined;
	return Math.max(0, dueAt - (input.now ?? Date.now()));
}

/**
 * Arm a single unref'd wake for the next `[Tail-alert]` due point. The caller owns the returned `cancel()` and must call it
 * on stop/close so no timer leaks; the timer itself never keeps the process alive.
 *
 * Single consumption point: the runtime wake channel (delivery controller). Until `runtime.ts` arms it, the only caller is
 * `test/workflow/capacity-and-tail-alert.test.ts` — a wake alone cannot send a payload, it can only re-render a footer for
 * the next outbound message, which is why this stays a pure primitive instead of a self-delivering timer.
 */
export function createTailAlertWake(
	input: CapacityInput,
	onWake: () => void,
	minDelayMs = 0,
): { dueAt: number; cancel: () => void } | undefined {
	const computed = tailAlertWakeDelayMs(input);
	if (computed === undefined) return undefined;
	// `minDelayMs` is the caller's backoff floor: a wake that fired but rendered nothing (or was refused) must not be
	// re-armed at 0ms just because the same due point is still "now".
	const delay = Math.max(computed, minDelayMs);
	const dueAt = (input.now ?? Date.now()) + delay;
	const timer = setTimeout(onWake, delay);
	(timer as { unref?: () => void }).unref?.();
	return { dueAt, cancel: () => clearTimeout(timer) };
}
