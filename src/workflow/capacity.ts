/**
 * Cache-preserving runtime capacity snapshot (`[Capacity]`), actionable `[READY]` queue, and long-tail bottleneck detector (`[Tail-alert]`).
 *
 * Appended once at the outbound wake-up flush boundary for `boss` and sitting `manager`s (never inside `[ORDON ACTIVE]`),
 * giving dispatchers live role-grouped visibility into idle workers, reviewers, explorers, child departments, and ready/blocked
 * tasks without invalidating the prompt prefix cache or violating direct-chain isolation.
 */

import { actingSuperiorOfDepartment, childDepartments } from "../team/department.js";
import { poolsInScope } from "../team/pool.js";
import type { Department, Member, Team } from "../team/types.js";
import { extractTaskGoal } from "./brief.js";
import type { ReviewVerdictStatus } from "./deliverable.js";
import { formatDuration } from "./metrics.js";
import { clipText, redactCommandSecrets } from "./report.js";
import {
	formatDependencySummary,
	type TaskDependency,
	type TaskDependencyBlock,
} from "./task-deps.js";
import { formatPoolOrgMetadata, type GetWfJsonPool } from "./wf-snapshot.js";

/** Minimum runtime of an active execution task (15 minutes) before it qualifies as a long-tail straggler even with ongoing progress. */
export const TAIL_LONG_TASK_MS = 15 * 60_000;

/** Silence window (10 minutes) without meaningful progress (`report(progress)`, `plan`, or live tool/token activity) before an active task triggers a stall/tail alert. */
export const TAIL_NO_PROGRESS_MS = 10 * 60_000;

/**
 * Recent-progress grace window (60 seconds): when an active task or review emitted live progress within this window
 * (e.g. `last progress 2.0s ago`), suppress the soft long-task nudge so an actively working member is not flagged as
 * stalled. Silence triggers (`TAIL_NO_PROGRESS_MS`) and the hard runaway ceiling (`TAIL_RUNAWAY_HARD_MULTIPLIER` x
 * soft threshold) still fire regardless.
 */
export const TAIL_RECENT_PROGRESS_GRACE_MS = 60_000;

/** Hard runaway multiplier (`15m -> 30m`, rework `5m -> 10m`, review `12m -> 24m`) that alerts even with continuous live progress. */
export const TAIL_RUNAWAY_HARD_MULTIPLIER = 2;

/** Minimum wait-for-acceptance duration (10 minutes) since delivery/review completion before an untouched `pending_review` task triggers Trigger A. */
export const TAIL_ACCEPT_WAIT_MS = 10 * 60_000;

/** Minimum duration of the current rework round (5 minutes) before a `reworkCount >= 2` active task fires as a bottleneck (prevents 0-second alerts right after a rework round starts). */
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

/** Default threshold (30 minutes) for the isomorphic low-concurrency long-tail reminder (boss & sitting managers). */
export const TAIL_LOW_CONCURRENCY_ALERT_MS = 30 * 60_000;

/** Low-concurrency floor ratio (`busyCount <= max(1, floor(totalUnits * 0.3))`, where each pool and child dept counts as 1 unit). */
export const TAIL_LOW_CONCURRENCY_RATIO = 0.3;

/** Maximum rows shown inside the inline outbound `[READY]` footer before pointing the caller to `get_wf({ section: "ready" })`. */
export const READY_FOOTER_MAX_ROWS = 8;

const MAX_TRACKED_ALERTS = 128;
const READY_BLOCK_PATTERN = String.raw`\[READY(?: Δ)?\][^\n]*(?:\n(?:ACCEPT|BLOCKED|REVIEWING|  )[^\n]*)*`;
const ORG_BLOCK_PATTERN = String.raw`\[ORG\](?:\n(?:Boss[^\n]*|Dept [^\n]*| [├└]─ [^\n]*))+`;
const DECISIONS_BLOCK_PATTERN = String.raw`\[DECISIONS\][^\n]*(?:\n(?:MERGE READY|REWORK|NEEDS DECISION|IN PROGRESS|  )[^\n]*)*`;
const WAITING_DEP_BLOCK_PATTERN = String.raw`\[WAITING DEPENDENCY\](?:\n  [^\n]*)*`;
const HINT_LINE_PATTERN = String.raw`\[(?:Hint|Org Hint)\][^\n]*(?:\n  [^\n]*)*`;
const NEXT_LINE_PATTERN = String.raw`\[Next\][^\n]*`;
const TAIL_ALERT_LINE_PATTERN = String.raw`\[Tail-alert\][^\n]*`;
const CAPACITY_FOOTER_RE = new RegExp(
	String.raw`(?:^|\n\n)(?:` +
		String.raw`\[Capacity\][^\n]*(?:\n${ORG_BLOCK_PATTERN})?(?:\n${READY_BLOCK_PATTERN})?(?:\n${DECISIONS_BLOCK_PATTERN})?(?:\n${WAITING_DEP_BLOCK_PATTERN})?(?:\n${HINT_LINE_PATTERN})?(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
		"|" +
		String.raw`${ORG_BLOCK_PATTERN}(?:\n${READY_BLOCK_PATTERN})?(?:\n${DECISIONS_BLOCK_PATTERN})?(?:\n${WAITING_DEP_BLOCK_PATTERN})?(?:\n${HINT_LINE_PATTERN})?(?:\n${NEXT_LINE_PATTERN})?(?:\n${TAIL_ALERT_LINE_PATTERN})?` +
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
	/** Originating workflow id when this row is a workflow step task. */
	workflowId?: string;
	/** Originating workflow node id when this row is a workflow step task. */
	workflowNodeId?: string;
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
	/** Explicit upstream execution dependencies declared via `create_wf` workflow edges. */
	dependsOn?: readonly TaskDependency[];
	/** `true` while this task has not been dispatched yet because upstream dependencies are unmet. */
	waitingDependency?: boolean;
	/** Originating pool name when dispatched to a `MemberPool`. */
	pool?: string;
	/** `true` while sitting in a pool's shared waiting queue awaiting an idle member. */
	waitingPool?: boolean;
	/** Non-empty block metadata when an upstream dependency failed, was cancelled/stopped, or dropped unmerged. */
	dependencyBlock?: TaskDependencyBlock;
	/** `true` when this `pending_review` task is currently undergoing downstream workflow gate/eval or waiting for wave convergence. */
	workflowManagedInFlight?: boolean;
	/** `true` when this delivered `pending_review` row will auto-close at turn-end (linked review, explorer, or workflow step) and must not be offered under `ACCEPT` / `MERGE READY`. */
	autoClosing?: boolean;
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
	/** Start of the current execution/rework round (reset on a new rework round). */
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
	status?: "queued" | "running" | "passed" | "failed" | "cancelled" | "timed_out";
	queuePosition?: number;
	startedAt: number;
	/** Epoch ms of the latest stdout/stderr output chunk (used to detect silent/hung background verification commands). */
	lastOutputAt?: number;
	tainted?: boolean;
}

/** Context extracted from an outbound receipt body so footers never echo tasks or `[next]` lines already shown above. */
export interface ReceiptPayloadContext {
	/** Task IDs already featured as primary cards/headers inside the receipt body. */
	coveredTaskIds?: readonly string[];
	/** Live workflow IDs already featured as primary `[WF DONE]`/`[WF BLOCKED]` cards inside the receipt body. */
	coveredWorkflowIds?: readonly string[];
	/** Live workflow IDs featured as primary `[WF DONE]` cards inside the receipt body. */
	coveredDoneWorkflowIds?: readonly string[];
	/** Live workflow IDs featured as primary `[WF BLOCKED]` cards inside the receipt body. */
	coveredBlockedWorkflowIds?: readonly string[];
	/** True when the receipt body already includes an inline `[next]` or `Available actions:` recommendation. */
	hasInlineNext?: boolean;
}

const ACCEPT_CARD_TASK_RE = /^\[ACCEPT(?: BLOCKED)?\]\s+([A-Za-z0-9._-]+)/gm;
const RECEIPT_HEADER_TASK_RE = /^\[(?:deliver|reply|report|STALLED)[^\n]*?\(task\s+([A-Za-z0-9._-]+)/gm;
const WF_CARD_ID_RE = /^\[WF (DONE|BLOCKED)\]\s+(wf-[A-Za-z0-9._-]+)/gm;
const INLINE_NEXT_RE = /^(?:\[next\]\s+|Available actions:)/m;

/** Extract primary covered `taskId`s, `wfId`s (split by DONE vs BLOCKED card status), and inline `[next]` presence from an outbound receipt payload for self-echo suppression. */
export function extractReceiptPayloadContext(payload: string): ReceiptPayloadContext {
	const ids = new Set<string>();
	for (const re of [ACCEPT_CARD_TASK_RE, RECEIPT_HEADER_TASK_RE]) {
		re.lastIndex = 0;
		for (let match = re.exec(payload); match; match = re.exec(payload)) {
			if (match[1]) ids.add(match[1]);
		}
	}
	const wfIds = new Set<string>();
	const doneWfIds = new Set<string>();
	const blockedWfIds = new Set<string>();
	WF_CARD_ID_RE.lastIndex = 0;
	for (let match = WF_CARD_ID_RE.exec(payload); match; match = WF_CARD_ID_RE.exec(payload)) {
		const kind = match[1];
		const id = match[2];
		if (!id) continue;
		wfIds.add(id);
		if (kind === "DONE") doneWfIds.add(id);
		else if (kind === "BLOCKED") blockedWfIds.add(id);
	}
	const hasInlineNext = INLINE_NEXT_RE.test(payload);
	return {
		...(ids.size > 0 ? { coveredTaskIds: [...ids] } : {}),
		...(wfIds.size > 0 ? { coveredWorkflowIds: [...wfIds] } : {}),
		...(doneWfIds.size > 0 ? { coveredDoneWorkflowIds: [...doneWfIds] } : {}),
		...(blockedWfIds.size > 0 ? { coveredBlockedWorkflowIds: [...blockedWfIds] } : {}),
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
	/** True when a member is stopping or paused/suspended and therefore unavailable for immediate dispatch. */
	isUnavailable?: (memberName: string) => boolean;
	now?: number;
	alertTracker?: TailAlertTracker;
	/** Optional per-owner delta tracker enabling incremental `[READY Δ]` and unchanged `[Capacity]` omission. */
	deltaTracker?: FooterDeltaTracker;
	/** When `true`, bypass delta omission and emit a complete `[Capacity]` + `[READY]` snapshot (still updating the tracker baseline on commit). */
	forceFull?: boolean;
	/** Number of notifications merged into this outbound wake (`>= 2` triggers `[DECISIONS]` summary attachment). */
	mergedCount?: number;
	/** Optional outbound receipt body context used to suppress self-echoing tasks already shown in the receipt and gate `[Capacity]` to active scheduling context. */
	payloadContext?: ReceiptPayloadContext;
	/** Optional count of ready unlanded delivery units per direct department (surfaced on `[ORG]` rows). */
	readyOutputsByDept?: ReadonlyMap<string, number>;
	/** Optional count of owner-level live workflows currently running (surfaced in `[Capacity]` WF summary). */
	runningWorkflows?: number;
	/** Optional count of owner-level workflows awaiting settlement (surfaced on `[ORG]` root header & `[Capacity]`). */
	awaitingWorkflows?: number;
	/** Optional IDs of owner-level workflows awaiting settlement (for exact per-ID/status `[WF DONE]` coverage checks). */
	awaitingWorkflowIds?: readonly string[];
	/** Optional count of owner-level blocked workflows (surfaced on `[ORG]` root header & `[Capacity]`). */
	blockedWorkflows?: number;
	/** Optional IDs of owner-level blocked workflows (for exact per-ID/status `[WF BLOCKED]` coverage checks). */
	blockedWorkflowIds?: readonly string[];
	/** Optional count of live workflows directly owned by this actor (surfaced on `[ORG]` root header). */
	ownedWorkflows?: number;
	/** Optional count of owned live workflows currently in rework (`round > 1` / `reworkCount > 0` / loop back-edge run). */
	reworkingWorkflows?: number;
	/** Optional count of distinct live isolated worktrees held by this actor's owned workflows. */
	ownedWorktrees?: number;
	/** Optional set of member names currently owning a live workflow (for subordinate manager active/idle visibility). */
	activeWorkflowOwners?: ReadonlySet<string>;
	/** Optional set of non-boss owning department names currently holding a live workflow. */
	activeWorkflowDepartments?: ReadonlySet<string>;
	/** Optional precomputed pool snapshots (for temporary release refs/blockers in `[ORG]`). */
	poolSnapshots?: ReadonlyMap<string, GetWfJsonPool>;
	/** Optional team-paused flag (marks pools as paused rather than accepting in `[ORG]`). */
	teamPaused?: boolean;
	/** Optional threshold (ms) for the isomorphic low-concurrency reminder (default 30m; `0` disables). */
	lowConcurrencyAlertMs?: number;
	/** Optional set of members currently suspended inside `wait()` (counted as working for child-dept exemption & busy counts). */
	waitingMembers?: ReadonlySet<string>;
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
 * Per-runtime incremental delta tracker for outbound Boss/Manager footers.
 *
 * Uses commit-on-send semantics (mirroring `TailAlertTracker`): planning a footer never mutates the committed
 * baseline until `commit()` is called after delivery succeeds. Call `reset(owner)` on compaction or session-tree
 * switches so the next wake emits a fresh complete snapshot.
 */
export class FooterDeltaTracker {
	private readonly baselines = new Map<string, OwnerFooterBaseline>();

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

	/** Drop one owner's baseline (e.g. after compaction/branch switch), or clear all owners when omitted. */
	reset(owner?: string): void {
		if (owner === undefined) {
			this.clear();
			return;
		}
		this.baselines.delete(owner);
	}

	clear(): void {
		this.baselines.clear();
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
	/** Whether the sitting non-paused manager is actively handling a task or owning a live workflow. */
	managerActive?: boolean;
	buckets: RoleBuckets;
	/** Direct members of `dept` itself when `dept` has no sitting manager (`vacant`), eligible for direct superior dispatch. */
	directVacantBuckets: RoleBuckets;
	/** Active/queued non-manager leaf execution tasks inside `dept`'s subtree (excludes manager umbrella tickets). */
	leafActiveTasks: CapacityTaskView[];
	pendingReviewCount: number;
	queuedPoolCount: number;
	totalBusyStaff: number;
	totalStaff: number;
}

function collectActiveTargets(taskList: readonly CapacityTaskView[]): Set<string> {
	const active = new Set<string>();
	for (const task of taskList) {
		if (task.state === "active" && task.reportedDone !== true && !task.waitingDependency && !task.waitingPool) {
			active.add(task.target);
		}
	}
	return active;
}

/**
 * Whether `task` is legitimately waiting in a member's own FIFO queue behind an active task currently running on the
 * same `target`. Queued follow-ups/reworks have not started yet and must not trigger `[Tail-alert]` straggler nudges
 * while the active task in front of them is running.
 */
function isLegitimatelyQueuedBehindActive(
	task: CapacityTaskView,
	activeTargets: ReadonlySet<string>,
): boolean {
	return task.state === "queued" && activeTargets.has(task.target);
}

function summarizeChildDepartment(
	team: Team,
	dept: Department,
	busyMembers: ReadonlySet<string>,
	activeTargets: ReadonlySet<string>,
	allTasks: readonly CapacityTaskView[],
	isUnavailable?: (name: string) => boolean,
	activeWorkflowOwners?: ReadonlySet<string>,
	activeWorkflowDepartments?: ReadonlySet<string>,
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
	let queuedPoolCount = 0;
	for (const t of allTasks) {
		const targetMember = team.members[t.target];
		const isManagerTarget = targetMember?.role === "manager";
		const inSubtree =
			leafMemberNames.has(t.target) ||
			subtreeManagerNames.has(t.target) ||
			(!targetMember && t.assignerDepartment ? subtree.has(t.assignerDepartment) : false);
		if (!inSubtree) continue;
		if (t.waitingPool === true) {
			queuedPoolCount += 1;
		} else if (t.state === "pending_review" || t.reportedDone === true) {
			if (!isAutoClosingDelivered(t, team)) pendingReviewCount += 1;
		} else if (!isManagerTarget && !t.waitingDependency && !isLegitimatelyQueuedBehindActive(t, activeTargets)) {
			leafActiveTasks.push(t);
		}
	}

	const totalBusyStaff = buckets.worker.busy.length + buckets.reviewer.busy.length + buckets.explorer.busy.length;
	const totalStaff =
		totalBusyStaff + buckets.worker.idle.length + buckets.reviewer.idle.length + buckets.explorer.idle.length;
	const managerUnavailable = Boolean(lead && isUnavailable?.(lead.name));
	const managerActive = Boolean(
		lead &&
			!managerUnavailable &&
			(busyMembers.has(lead.name) ||
				activeWorkflowOwners?.has(lead.name) ||
				activeWorkflowDepartments?.has(dept.name)),
	);

	return {
		dept,
		...(lead
			? {
					managerName: lead.name,
					...(managerUnavailable ? { managerUnavailable: true } : { managerActive }),
				}
			: {}),
		buckets,
		directVacantBuckets,
		leafActiveTasks,
		pendingReviewCount,
		queuedPoolCount,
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

function roundStartAtOf(task: CapacityTaskView): number {
	return task.roundStartedAt ?? task.startedAt ?? task.createdAt;
}

function roundThresholdMsOf(task: CapacityTaskView): number {
	return (task.reworkCount ?? 0) >= 2 && task.roundStartedAt !== undefined ? TAIL_REWORK_ROUND_MS : TAIL_LONG_TASK_MS;
}

function roundAgeMs(task: CapacityTaskView, now: number): number {
	return Math.max(0, now - roundStartAtOf(task));
}

function progressSilenceMs(task: CapacityTaskView, now: number): number | undefined {
	if (task.lastProgressAt === undefined || !Number.isFinite(task.lastProgressAt) || task.lastProgressAt <= 0) {
		return undefined;
	}
	return Math.max(0, now - task.lastProgressAt);
}

/**
 * Determine the exact moment a `pending_review` task became ready for superior acceptance:
 * `max(deliveredAt, reviewFinishedAt)`.
 * Falls back to `startedAt ?? createdAt` (`explicit: false`) only for legacy records lacking phase timestamps.
 */
function acceptWaitAnchorOf(task: CapacityTaskView): { anchor: number; explicit: boolean } {
	const candidates = [
		task.deliveredAt,
		task.reviewFinishedAt,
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
	const age = roundAgeMs(task, now);
	const softThreshold = roundThresholdMsOf(task);
	if (age < softThreshold) return false;
	if (silence !== undefined && silence < TAIL_RECENT_PROGRESS_GRACE_MS) {
		return age >= softThreshold * TAIL_RUNAWAY_HARD_MULTIPLIER;
	}
	return true;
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
	let bottleneck = false;
	if (silenceMs !== undefined && silenceMs >= TAIL_REVIEW_NO_PROGRESS_MS) {
		bottleneck = true;
	} else if (reviewMs >= TAIL_REVIEW_LONG_MS) {
		bottleneck =
			silenceMs === undefined ||
			silenceMs >= TAIL_RECENT_PROGRESS_GRACE_MS ||
			reviewMs >= TAIL_REVIEW_LONG_MS * TAIL_RUNAWAY_HARD_MULTIPLIER;
	}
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

/** True when the task's scope department sits on the dispatcher's direct tier. */
function isDirectTierScopeTask(team: Team, mgrDept: string, isBoss: boolean, task: CapacityTaskView): boolean {
	const dept = taskScopeDeptOf(team, task);
	return !dept || (!isBoss && dept === mgrDept);
}

/** The single cooldown/dedupe key shared by straggler rendering (Trigger B/C) and scheduling (`nextTailAlertDueAt`). */
function stragglerAlertKeyOf(owner: string, mgrDept: string, isBoss: boolean, team: Team, task: CapacityTaskView): string {
	if (task.reviewOf) return reviewStragglerKeyOf(owner, task.taskId);
	const directKey = `${owner}\0direct-straggler\0${task.taskId}`;
	if (isDirectTierScopeTask(team, mgrDept, isBoss, task)) return directKey;
	const dept = taskScopeDeptOf(team, task);
	const deptName = directChildDeptRoot(team, isBoss, mgrDept, dept) ?? dept;
	return deptStragglerKeyOf(owner, deptName, task.taskId);
}

function isAwaitingAcceptanceTask(
	task: CapacityTaskView,
	activeReviewsBySubject: ReadonlyMap<string, CapacityTaskView[]>,
): boolean {
	const hasActiveReview = (activeReviewsBySubject.get(task.taskId)?.length ?? 0) > 0;
	const isHardBlocked = Boolean(task.worktreeConflict?.trim()) || isFailedPendingReview(task);
	return !((hasActiveReview || task.workflowManagedInFlight === true) && !isHardBlocked);
}

function isFailedPendingReview(task: CapacityTaskView): boolean {
	return (
		task.state === "pending_review" &&
		(task.metricStatus === "failed" ||
			(task.reportedDone !== true && Boolean(task.lastReportText && /^Failed:/i.test(task.lastReportText.trim()))))
	);
}

/** True during the brief handoff between an auto-closing task's `deliver` (linked review, explorer, or workflow step) and its turn-end auto-close: hide from `ACCEPT` / `MERGE READY`. */
function isAutoClosingDelivered(task: CapacityTaskView, team?: Team): boolean {
	if (task.state !== "pending_review" || task.reportedDone !== true || isFailedPendingReview(task)) {
		return false;
	}
	return Boolean(
		task.reviewOf ||
			task.autoClosing === true ||
			team?.members[task.target]?.role === "explorer",
	);
}

/** Map each subject taskId to currently active/queued linked review tasks in workflow graphs. */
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
		if (isAutoClosingDelivered(task, team)) continue;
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

			// A workflow-managed step row that stays `pending_review` while its workflow is still running is owned by the
			// workflow engine (`finish_wf` refuses it until the workflow settles); it must not be offered under ACCEPT.
			if (task.workflowManagedInFlight === true) continue;
			const modeTag = formatDiffStatTag(task, team);
			const verdictTag =
				verdict?.status === "accepted"
					? `Review passed (${verdict.reviewer})`
					: verdict?.status === "reviewed"
						? `Reviewed (${verdict.reviewer})`
						: undefined;
			const evidence =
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
		lines.push(`  … +${omitted} more (call get_wf({ section: "decisions" }))`);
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
		out.push(`  … +${omitted} more (call get_wf({ section: "decisions" }))`);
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
		lines.push(`  … +${omitted} more${hiddenNote} (call get_wf({ section: "decisions" }))`);
	}
	return lines.join("\n");
}

interface PoolCapacitySummary {
	name: string;
	role: "worker" | "reviewer" | "explorer";
	temporary?: boolean;
	busy: number;
	total: number;
	queued: number;
}

interface CapacitySummaryComputation {
	isBoss: boolean;
	mgrDept: string;
	taskList: CapacityTaskView[];
	activeTargets: Set<string>;
	activeReviewsBySubject: Map<string, CapacityTaskView[]>;
	directBuckets: RoleBuckets;
	poolSummaries: PoolCapacitySummary[];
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

/** Snapshot entries without `status` predate the field and are treated as running. */
function isRunningBgTask(bg: CapacityBgTaskView): boolean {
	return bg.status === undefined || bg.status === "running";
}

function buildCapacitySignature(
	directBuckets: RoleBuckets,
	poolSummaries: ReadonlyArray<{ name: string; busy: number; total: number; queued: number }>,
	childSummaries: readonly DeptSummary[],
	runningBgTasks: ReadonlyArray<CapacityBgTaskView> | undefined,
	wfCounts?: { running: number; blocked: number; awaiting: number },
): string {
	const bucketSig = (b: RoleBucket) =>
		`${b.busy.length}/${b.busy.length + b.idle.length}:${[...b.idle].sort().join(",")}`;
	const directPart = `W=${bucketSig(directBuckets.worker)};R=${bucketSig(directBuckets.reviewer)};E=${bucketSig(directBuckets.explorer)}`;
	const poolPart = [...poolSummaries]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((p) => `${p.name}:${p.busy}/${p.total}:q=${p.queued}`)
		.join("|");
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
				.map((bg) => `${bg.id}:${bg.status ?? "running"}:${bg.tainted ? "1" : "0"}`)
				.join(",")
		: "";
	const wfPart =
		wfCounts && (wfCounts.running > 0 || wfCounts.blocked > 0 || wfCounts.awaiting > 0)
			? `r=${wfCounts.running},b=${wfCounts.blocked},a=${wfCounts.awaiting}`
			: "";
	return wfPart ? `${directPart}||${poolPart}||${deptPart}||${bgPart}||${wfPart}` : `${directPart}||${poolPart}||${deptPart}||${bgPart}`;
}

function computeCapacitySummary(input: CapacityInput): CapacitySummaryComputation | undefined {
	const { owner, team, isUnavailable } = input;
	const isBoss = owner === "boss";
	const ownerMember: Member | undefined = isBoss ? undefined : team.members[owner];
	if (!isBoss && ownerMember?.role !== "manager") return undefined;

	const mgrDept = isBoss ? "" : (ownerMember?.department ?? "").trim();
	if (!isBoss && !mgrDept) return undefined;

	const taskList = normalizeCapacityTasks(input);
	const activeTargets = collectActiveTargets(taskList);

	const busyMembers = new Set<string>();
	for (const t of taskList) {
		if (t.target === "boss" || t.waitingDependency === true || t.waitingPool === true) continue;
		if ((t.state === "active" || t.state === "queued") && t.reportedDone !== true) {
			busyMembers.add(t.target);
		}
	}
	if (input.waitingMembers) {
		for (const name of input.waitingMembers) {
			if (name !== "boss" && team.members[name] && !isUnavailable?.(name)) {
				busyMembers.add(name);
			}
		}
	}

	const directPools = poolsInScope(team, mgrDept);
	const pooledMemberNames = new Set<string>(directPools.flatMap((p) => p.members));

	const directBuckets = emptyBuckets();
	for (const m of Object.values(team.members)) {
		if (m.name === owner || m.role === "manager") continue;
		const mDept = (m.department ?? "").trim();
		if (isBoss ? mDept !== "" : mDept !== mgrDept) continue;
		if (isUnavailable?.(m.name)) continue;
		if (pooledMemberNames.has(m.name)) continue;
		const key = classifyBucketRole(m.role);
		if (busyMembers.has(m.name)) {
			directBuckets[key].busy.push(m.name);
		} else {
			directBuckets[key].idle.push(m.name);
		}
	}

	const poolSummaries: PoolCapacitySummary[] = directPools.map((p) => {
		const activeMembers = p.members.filter((name) => Boolean(team.members[name]) && !isUnavailable?.(name));
		const busy = activeMembers.filter((name) => busyMembers.has(name)).length;
		const queued = taskList.filter((t) => t.waitingPool === true && t.pool === p.name).length;
		return {
			name: p.name,
			role: p.role,
			...(p.temporary ? { temporary: true } : {}),
			busy,
			total: activeMembers.length,
			queued,
		};
	});
	const poolChips = poolSummaries.map((p) => {
		const qPart = p.queued > 0 ? ` (queued: ${p.queued})` : "";
		return `pool:${p.name} ${p.busy}/${p.total}${qPart}`;
	});

	const directChildDepts = isBoss
		? team.departments.filter((d) => !(d.parent ?? "").trim())
		: childDepartments(team, mgrDept);
	const childSummaries = directChildDepts.map((d) =>
		summarizeChildDepartment(
			team,
			d,
			busyMembers,
			activeTargets,
			taskList,
			isUnavailable,
			input.activeWorkflowOwners,
			input.activeWorkflowDepartments,
		),
	);

	const directStaffTotal =
		directBuckets.worker.busy.length +
		directBuckets.worker.idle.length +
		directBuckets.reviewer.busy.length +
		directBuckets.reviewer.idle.length +
		directBuckets.explorer.busy.length +
		directBuckets.explorer.idle.length +
		poolSummaries.reduce((sum, p) => sum + p.total, 0);

	const activeReviewsBySubject = buildActiveReviewsBySubject(taskList);
	const ownedPendingReview = taskList.filter(
		(t) =>
			t.state === "pending_review" &&
			isTaskOwnedByDispatcher(t, owner, mgrDept, team) &&
			!isAutoClosingDelivered(t, team),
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
		const bgTasks = input.runningBgTasks;
		const runningCount = bgTasks.filter(isRunningBgTask).length;
		const queuedCount = bgTasks.filter((entry) => entry.status === "queued").length;
		const bgSummary = bgTasks
			.slice(0, 2)
			.map((entry) => {
				const tag = cleanReadyLine(entry.label ?? entry.command, 28) ?? entry.id;
				const dur = formatDuration(Math.max(0, nowMs - entry.startedAt));
				const queued = entry.status === "queued" ? " \u00b7 queued" : "";
				return `${entry.id}: ${tag} \u00b7 ${dur}${queued}${entry.tainted ? " \u00b7 tainted" : ""}`;
			})
			.join(", ");
		const extra = bgTasks.length > 2 ? `, +${bgTasks.length - 2}` : "";
		const countPart =
			queuedCount > 0
				? runningCount > 0
					? `${runningCount} running, ${queuedCount} queued`
					: `${queuedCount} queued`
				: `${bgTasks.length}`;
		bgChip = `BG ${countPart} (${bgSummary}${extra})`;
	}

	const awaitingWfs = Math.max(0, input.awaitingWorkflows ?? 0);
	const blockedWfs = Math.max(0, input.blockedWorkflows ?? 0);
	const runningWfs = Math.max(
		0,
		input.runningWorkflows ?? Math.max(0, (input.ownedWorkflows ?? 0) - awaitingWfs - blockedWfs),
	);
	const wfParts: string[] = [];
	if (runningWfs > 0) wfParts.push(`${runningWfs} running`);
	if (blockedWfs > 0) wfParts.push(`${blockedWfs} blocked`);
	if (awaitingWfs > 0) wfParts.push(`${awaitingWfs} ready`);
	const wfChip = wfParts.length > 0 ? `WF ${wfParts.join(" · ")}` : "";

	const renderCapacityLine = (showIdleNames: boolean): string => {
		const directText = formatDirectBuckets(directBuckets, showIdleNames);
		const directCombined = [directText, ...poolChips].filter(Boolean).join(" · ");
		if (childSummaries.length > 0) {
			const segments: string[] = [];
			if (directCombined) segments.push(`direct: ${directCombined}`);
			segments.push(`depts: ${childSummaries.map((s) => formatDeptSummaryChip(s, showIdleNames)).join(" · ")}`);
			if (bgChip) segments.push(bgChip);
			if (wfChip) segments.push(wfChip);
			return `[Capacity] ${segments.join(" | ")}`;
		}
		const flatParts = [directCombined, bgChip].filter(Boolean);
		if (flatParts.length > 0 && wfChip) return `[Capacity] ${flatParts.join(" · ")} | ${wfChip}`;
		if (flatParts.length > 0) return `[Capacity] ${flatParts.join(" · ")}`;
		return wfChip ? `[Capacity] ${wfChip}` : "";
	};

	const capacitySig = buildCapacitySignature(directBuckets, poolSummaries, childSummaries, input.runningBgTasks, {
		running: runningWfs,
		blocked: blockedWfs,
		awaiting: awaitingWfs,
	});

	return {
		isBoss,
		mgrDept,
		taskList,
		activeTargets,
		activeReviewsBySubject,
		directBuckets,
		poolSummaries,
		childSummaries,
		directStaffTotal,
		awaitingAcceptance,
		reviewingTasks,
		actionableIdleMembers,
		capacitySig,
		renderCapacityLine,
	};
}

function lowConcurrencyKeyOf(owner: string, taskId: string): string {
	return `${owner}\0low-concurrency\0${taskId}`;
}

function isChildDeptWorking(s: DeptSummary): boolean {
	return Boolean(s.managerActive || s.totalBusyStaff > 0 || s.leafActiveTasks.length > 0);
}

interface LowConcurrencyEvaluation {
	thresholdMs: number;
	totalUnits: number;
	lowCap: number;
	busyCount: number;
	activeTasks: CapacityTaskView[];
	overdueTasks: CapacityTaskView[];
}

function evaluateLowConcurrencyState(
	summary: CapacitySummaryComputation,
	input: CapacityInput,
	now: number,
): LowConcurrencyEvaluation | undefined {
	const thresholdMs =
		input.lowConcurrencyAlertMs === undefined ? TAIL_LOW_CONCURRENCY_ALERT_MS : input.lowConcurrencyAlertMs;
	if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return undefined;

	// Any working direct child department (including a child manager in `wait()`) exempts this echelon.
	if (summary.childSummaries.some(isChildDeptWorking)) return undefined;

	const directNonPooledTotal =
		summary.directBuckets.worker.busy.length +
		summary.directBuckets.worker.idle.length +
		summary.directBuckets.reviewer.busy.length +
		summary.directBuckets.reviewer.idle.length +
		summary.directBuckets.explorer.busy.length +
		summary.directBuckets.explorer.idle.length;
	const directPoolUnits = summary.poolSummaries.filter((p) => p.total > 0).length;
	const directDeptUnits = summary.childSummaries.length;
	const totalUnits = directNonPooledTotal + directPoolUnits + directDeptUnits;
	if (totalUnits <= 0) return undefined;

	const lowCap = totalUnits >= 2 ? Math.max(1, Math.floor(totalUnits * TAIL_LOW_CONCURRENCY_RATIO)) : 1;
	const directNonPooledBusy =
		summary.directBuckets.worker.busy.length +
		summary.directBuckets.reviewer.busy.length +
		summary.directBuckets.explorer.busy.length;
	const directPoolBusy = summary.poolSummaries.reduce((sum, p) => sum + p.busy, 0);
	const busyCount = directNonPooledBusy + directPoolBusy;
	if (busyCount < 1 || busyCount > lowCap) return undefined;

	const { owner, team, isUnavailable } = input;
	const activeTasks = summary.taskList.filter((t) => {
		if (t.target === owner || t.target === "boss" || t.waitingDependency === true || t.waitingPool === true) return false;
		if ((t.state !== "active" && t.state !== "queued") || t.reportedDone === true) return false;
		if (isUnavailable?.(t.target)) return false;
		if (isLegitimatelyQueuedBehindActive(t, summary.activeTargets)) return false;
		const targetMember = team.members[t.target];
		if (targetMember?.role === "manager") return false;
		if (!isDirectTierScopeTask(team, summary.mgrDept, summary.isBoss, t)) return false;
		return isTaskOwnedByDispatcher(t, owner, summary.mgrDept, team);
	});
	if (activeTasks.length === 0) return undefined;

	const overdueTasks = activeTasks
		.filter((t) => roundAgeMs(t, now) >= thresholdMs)
		.sort((a, b) => roundAgeMs(b, now) - roundAgeMs(a, now));

	return {
		thresholdMs,
		totalUnits,
		lowCap,
		busyCount,
		activeTasks,
		overdueTasks,
	};
}

function formatLowConcurrencyTaskLabel(team: Team, task: CapacityTaskView, now: number): string {
	const role = team.members[task.target]?.role ?? "member";
	const poolTag = task.pool ? `, pool:${task.pool}` : "";
	const ref = task.workflowId ? (task.workflowNodeId ? `${task.workflowId}/${task.workflowNodeId}` : task.workflowId) : task.taskId;
	return `${task.target}(${role}${poolTag}) on ${ref} (${formatDuration(roundAgeMs(task, now))})`;
}

function pluralRoleWord(role: "worker" | "reviewer" | "explorer", count: number): string {
	return count === 1 ? role : `${role}s`;
}

function formatRoleCountList(buckets: RoleBuckets): string {
	const parts: string[] = [];
	const w = buckets.worker.busy.length + buckets.worker.idle.length;
	const r = buckets.reviewer.busy.length + buckets.reviewer.idle.length;
	const e = buckets.explorer.busy.length + buckets.explorer.idle.length;
	if (w > 0) parts.push(`${w} ${pluralRoleWord("worker", w)}`);
	if (r > 0) parts.push(`${r} ${pluralRoleWord("reviewer", r)}`);
	if (e > 0) parts.push(`${e} ${pluralRoleWord("explorer", e)}`);
	return parts.length > 0 ? parts.join(", ") : "0 staff";
}

function renderOrgOverviewFromComputation(
	comp: CapacitySummaryComputation,
	options: {
		team: Team;
		owner: string;
		showIdleNames?: boolean;
		readyOutputsByDept?: ReadonlyMap<string, number>;
		awaitingWorkflows?: number;
		blockedWorkflows?: number;
		ownedWorkflows?: number;
		reworkingWorkflows?: number;
		ownedWorktrees?: number;
		poolSnapshots?: ReadonlyMap<string, GetWfJsonPool>;
		teamPaused?: boolean;
	},
): string {
	const { team, owner } = options;
	const showIdleNames = options.showIdleNames !== false;
	const rows: Array<{ label: string; detail: string }> = [];

	// 1) Direct child departments (hierarchically folded: never expose leaf member names under a sitting manager).
	for (const s of comp.childSummaries) {
		const label = `${s.dept.name}${s.dept.temporary ? "[temp]" : ""}`;
		const parts: string[] = [];
		if (s.managerName) {
			const mgrMember = team.members[s.managerName];
			const mgrDisplay = mgrMember?.codename?.trim() || s.managerName;
			const mgrState = s.managerUnavailable ? "paused" : s.managerActive ? "active" : "idle";
			parts.push(`mgr ${mgrDisplay}(${mgrState})`);
		} else {
			parts.push("vacant");
		}
		parts.push(formatRoleCountList(s.buckets));
		if (s.totalStaff > 0) {
			const idleStaff = Math.max(0, s.totalStaff - s.totalBusyStaff);
			if (s.totalBusyStaff > 0 && idleStaff > 0) {
				parts.push(`${s.totalBusyStaff} active`, `${idleStaff} idle`);
			} else if (s.totalBusyStaff > 0) {
				parts.push(`${s.totalBusyStaff} active`);
			} else {
				parts.push("idle");
			}
		}
		if (s.queuedPoolCount > 0) parts.push(`${s.queuedPoolCount} queued`);
		if (s.pendingReviewCount > 0) parts.push(`${s.pendingReviewCount} review`);
		const deptOutputs = options.readyOutputsByDept?.get(s.dept.name) ?? 0;
		if (deptOutputs > 0) {
			parts.push(`${deptOutputs} ready ${deptOutputs === 1 ? "output" : "outputs"}`);
		}
		rows.push({ label, detail: parts.join(" · ") });
	}

	// 2) Direct homogeneous pools.
	for (const p of comp.poolSummaries) {
		const label = `pool:${p.name}${p.temporary ? "[temp]" : ""}`;
		const parts: string[] = [`${p.total} ${pluralRoleWord(p.role, p.total)}`];
		if (p.total > 0) {
			const poolIdle = Math.max(0, p.total - p.busy);
			if (p.busy > 0 && poolIdle > 0) {
				parts.push(`${p.busy} active`, `${poolIdle} idle`);
			} else if (p.busy > 0) {
				parts.push(`${p.busy} active`);
			} else {
				parts.push("idle");
			}
		}
		if (p.queued > 0) parts.push(`${p.queued} queued`);
		const snap = options.poolSnapshots?.get(p.name);
		if (snap) {
			parts.push(...formatPoolOrgMetadata(snap));
		} else {
			parts.push(
				...formatPoolOrgMetadata({
					role: p.role,
					temporary: p.temporary === true,
					lifecycle: p.temporary ? "temporary" : "standing",
					acceptingWork: !options.teamPaused && p.total > 0,
				}),
			);
		}
		rows.push({ label, detail: parts.join(" · ") });
	}

	// 3) Direct unpooled staff (aggregated by role; shows idle names only at direct tier).
	const directTotal =
		comp.directBuckets.worker.busy.length +
		comp.directBuckets.worker.idle.length +
		comp.directBuckets.reviewer.busy.length +
		comp.directBuckets.reviewer.idle.length +
		comp.directBuckets.explorer.busy.length +
		comp.directBuckets.explorer.idle.length;
	if (directTotal > 0) {
		const directBusy =
			comp.directBuckets.worker.busy.length +
			comp.directBuckets.reviewer.busy.length +
			comp.directBuckets.explorer.busy.length;
		const directIdleNames = [
			...comp.directBuckets.worker.idle,
			...comp.directBuckets.reviewer.idle,
			...comp.directBuckets.explorer.idle,
		];
		const parts: string[] = [formatRoleCountList(comp.directBuckets)];
		if (directBusy > 0) parts.push(`${directBusy} active`);
		if (directIdleNames.length > 0) {
			const namesNote =
				showIdleNames && directIdleNames.length <= 4 ? ` (${directIdleNames.join(", ")})` : "";
			parts.push(`${directIdleNames.length} idle${namesNote}`);
		}
		rows.push({ label: "Direct", detail: parts.join(" · ") });
	}

	if (rows.length === 0) return "";

	const attentionParts: string[] = [];
	if ((options.ownedWorkflows ?? 0) > 0) {
		const n = options.ownedWorkflows!;
		attentionParts.push(`${n} ${n === 1 ? "wf" : "wfs"}`);
	}
	const totalReady = (options.awaitingWorkflows ?? 0) + comp.awaitingAcceptance.length;
	const blockedTasks = comp.taskList.filter(
		(t) =>
			t.state === "active" &&
			Boolean(t.lastBlockerText?.trim()) &&
			isTaskOwnedByDispatcher(t, owner, comp.mgrDept, team),
	).length;
	const totalBlocked = (options.blockedWorkflows ?? 0) + blockedTasks;
	if (totalReady > 0) attentionParts.push(`${totalReady} ready`);
	if (totalBlocked > 0) attentionParts.push(`${totalBlocked} blocked`);
	if ((options.reworkingWorkflows ?? 0) > 0) attentionParts.push(`${options.reworkingWorkflows} rework`);
	if ((options.ownedWorktrees ?? 0) > 0) {
		const wtCount = options.ownedWorktrees!;
		attentionParts.push(`${wtCount} ${wtCount === 1 ? "wt" : "wts"}`);
	}
	const managersTotal = comp.childSummaries.filter((s) => Boolean(s.managerName) && !s.managerUnavailable).length;
	if (managersTotal > 0) {
		const managersActive = comp.childSummaries.filter((s) => s.managerActive === true).length;
		attentionParts.push(`${managersActive}/${managersTotal} ${managersTotal === 1 ? "mgr" : "mgrs"} active`);
	}
	const attentionTag = attentionParts.length > 0 ? ` (${attentionParts.join(" · ")})` : "";

	const ownerMember = comp.isBoss ? undefined : team.members[owner];
	const rootLabel = comp.isBoss
		? `Boss${attentionTag}`
		: `Dept ${comp.mgrDept}${ownerMember ? ` (mgr ${ownerMember.codename?.trim() || owner})` : ""}${attentionTag}`;

	const labelWidth = Math.max(...rows.map((r) => r.label.length));
	const treeLines = rows.map((row, idx) => {
		const branch = idx === rows.length - 1 ? " └─ " : " ├─ ";
		return `${branch}${row.label.padEnd(labelWidth)} · ${row.detail}`;
	});
	return `[ORG]\n${rootLabel}\n${treeLines.join("\n")}`;
}

/**
 * Render a single-line objective `[Capacity] ...` snapshot for `boss` or a sitting `manager`
 * without mutating any delta tracker or alert cooldowns (used on `hire`, `dept`, and `create_wf` tool receipts).
 */
export function formatCapacityLine(input: CapacityInput, showIdleNames = true): string {
	const comp = computeCapacitySummary(input);
	return comp ? comp.renderCapacityLine(showIdleNames) : "";
}

/**
 * Append a compact single-line `[Capacity]` snapshot to a tool receipt if non-empty and not already present.
 */
export function appendCompactCapacityLine(text: string, line: string): string {
	const trimmed = line.trim();
	if (!trimmed || !text.trim() || text.includes("[Capacity]")) return text;
	return `${text}\n${trimmed}`;
}

/**
 * Render a compact, hierarchically folded `[ORG]` overview tree for Boss or a sitting Manager
 * (organization structure, available capacity, pool backlogs, and items needing intervention).
 */
export function formatOrgOverviewTree(
	input: CapacityInput & { showIdleNames?: boolean },
): string {
	const comp = computeCapacitySummary(input);
	if (!comp) return "";
	return renderOrgOverviewFromComputation(comp, {
		team: input.team,
		owner: input.owner,
		...(input.showIdleNames !== undefined ? { showIdleNames: input.showIdleNames } : {}),
		...(input.readyOutputsByDept ? { readyOutputsByDept: input.readyOutputsByDept } : {}),
		...(input.awaitingWorkflows !== undefined ? { awaitingWorkflows: input.awaitingWorkflows } : {}),
		...(input.blockedWorkflows !== undefined ? { blockedWorkflows: input.blockedWorkflows } : {}),
		...(input.ownedWorkflows !== undefined ? { ownedWorkflows: input.ownedWorkflows } : {}),
		...(input.reworkingWorkflows !== undefined ? { reworkingWorkflows: input.reworkingWorkflows } : {}),
		...(input.ownedWorktrees !== undefined ? { ownedWorktrees: input.ownedWorktrees } : {}),
		...(input.poolSnapshots ? { poolSnapshots: input.poolSnapshots } : {}),
		...(input.teamPaused !== undefined ? { teamPaused: input.teamPaused } : {}),
	});
}

interface DecisionRow {
	taskId: string;
	workflowId?: string;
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
		if (isAutoClosingDelivered(task, team)) continue;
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
			if (activeReviews.length > 0) {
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
			// A workflow-managed step row staying `pending_review` while its workflow still runs is not merge-ready
			// (`finish_wf` refuses it until the workflow settles), so it never lands in MERGE READY.
			if (task.workflowManagedInFlight === true) continue;
			const badges: string[] = [];
			if (verdict?.status === "accepted" || verdict?.status === "reviewed") {
				badges.push("✓ review");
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
				...(task.workflowId ? { workflowId: task.workflowId } : {}),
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

function formatMergeReadyFinishItems(rows: readonly DecisionRow[]): string {
	const workflows = new Map<string, boolean>();
	for (const row of rows) {
		const wfId = row.workflowId?.trim() || row.taskId;
		workflows.set(wfId, (workflows.get(wfId) ?? false) || row.hasWorktree);
	}
	const entries = [...workflows.entries()].slice(0, 5);
	const sample = entries
		.map(([wfId, hasWorktree]) => (hasWorktree ? `{ wfId: "${wfId}", merge: true }` : `{ wfId: "${wfId}" }`))
		.join(", ");
	return `${sample}${workflows.size > 5 ? ", ..." : ""}`;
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
			lines.push(`  -> finish_wf({ items: [${formatMergeReadyFinishItems(view.mergeReady)}] })`);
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
		lines.push(`  … +${omitted} more (call get_wf({ section: "decisions" }))`);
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
 * for `get_wf({ section: "decisions" })` without mutating any tail-alert or delta tracker state.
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
 * for `get_wf({ section: "ready" })` without mutating any tail-alert or delta tracker state.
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
	const forceFull = Boolean(input.forceFull);
	const coveredSet =
		!forceFull && input.payloadContext?.coveredTaskIds?.length
			? new Set(input.payloadContext.coveredTaskIds)
			: undefined;
	const now = input.now ?? Date.now();
	const computed = computeCapacitySummary(input);
	if (!computed) return { footer: "", commit: noop, release: noop };

	const {
		isBoss,
		mgrDept,
		taskList,
		activeTargets,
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
	const rawReadyBlock = prevBaseline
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
					alertLine = `[Tail-alert] ${only.taskId} awaits your acceptance (${formatAcceptWaitReason(only, now)}) while ${totalIdleWorkersInScope} worker(s) sit idle.`;
				} else if (targets.length > 1) {
					const sample = formatNameSample(
						targets.map((t) => t.taskId),
						3,
					);
					alertLine = `[Tail-alert] ${targets.length} tasks await your acceptance (${sample}) while ${totalIdleWorkersInScope} worker(s) sit idle.`;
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
			if (t.target === owner || t.target === "boss" || t.waitingDependency === true || t.waitingPool === true) return false;
			if ((t.state !== "active" && t.state !== "queued") || t.reportedDone === true) return false;
			if (isLegitimatelyQueuedBehindActive(t, activeTargets)) return false;
			// Review tasks belong to Trigger C/R so their alert key always stays `review-straggler`.
			if (t.reviewOf) return false;
			const targetMember = team.members[t.target];
			if (targetMember?.role === "manager") return false;
			if (targetMember && classifyBucketRole(targetMember.role) !== "worker") return false;
			if (!isDirectTierScopeTask(team, mgrDept, isBoss, t)) return false;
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
					alertLine = `[Tail-alert] Long-tail bottleneck on ${bottleneck.taskId} (${formatBottleneckReason(bottleneck, now, depCount)}) with ${directIdleWorkers.length}/${directTotalWorkers} workers idle (${formatNameSample(directIdleWorkers, 3)}).`;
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
					const depCount = countWaitingDependentsOf(bottleneckTask.taskId, taskList);
					alertLine = `[Tail-alert] Cross-department bottleneck in "${bottleneckSummary.dept.name}" (${bottleneckTask.taskId}: ${formatBottleneckReason(bottleneckTask, now, depCount)}) while ${idleNames} sit idle.`;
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
				if (isLegitimatelyQueuedBehindActive(reviewTask, activeTargets)) continue;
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
				alertLine = `[Tail-alert] Review of ${worstReview.subjectId} by ${worstReview.review.target} (${worstReview.review.taskId}: ${reasonParts.join(", ")}) — check progress via get_wf({ wfId: "${worstReview.review.taskId}" }) or reassign if stalled.`;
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
			if (!isRunningBgTask(bg)) continue;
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

	// Trigger L: Isomorphic low-concurrency long-tail reminder (boss & sitting managers).
	// Fires when no narrower bottleneck alert already fired, no direct child department is working (including managers
	// in `wait()`), active direct + direct-pool count is <= max(1, floor(totalUnits * 0.3)) (each pool & child dept =
	// 1 unit), and at least one direct/pool member task has run >= lowConcurrencyAlertMs without delivering.
	if (ownerCanAlert && !alertLine) {
		const lowState = evaluateLowConcurrencyState(computed, input, now);
		if (lowState && lowState.overdueTasks.length > 0) {
			const eligible = lowState.overdueTasks.filter(
				(t) => !alertTracker || alertTracker.suppressionEndAt(lowConcurrencyKeyOf(owner, t.taskId), now) === undefined,
			);
			if (eligible.length > 0) {
				const primary = eligible[0]!;
				const cdKey = lowConcurrencyKeyOf(owner, primary.taskId);
				const ownerLease = alertTracker ? alertTracker.reserveOwnerAlert(owner, now) : undefined;
				const cdLease = alertTracker && ownerLease !== undefined ? alertTracker.reserveCooldown(cdKey, now) : undefined;
				if (alertTracker && ownerLease !== undefined && cdLease === undefined) {
					alertTracker.releaseOwnerAlert(owner, ownerLease);
				}
				if (!alertTracker || (ownerLease !== undefined && cdLease !== undefined)) {
					const items = eligible.slice(0, 3).map((t) => formatLowConcurrencyTaskLabel(team, t, now));
					const extra = eligible.length > 3 ? ` (+${eligible.length - 3} more)` : "";
					alertLine = `[Tail-alert] Low concurrency (${lowState.busyCount}/${lowState.totalUnits} active, no child dept working): check whether unblocked work can be dispatched ahead. Long-running >= ${formatDuration(lowState.thresholdMs)}: ${items.join(", ")}${extra} — consider handing off to a department, sending help, or continuing to wait.`;
					if (alertTracker && ownerLease !== undefined && cdLease !== undefined) {
						alertCommit = () => {
							alertTracker.confirmCooldown(cdKey, cdLease, now, lowState.thresholdMs);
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

	const totalBusyInScope =
		directBuckets.worker.busy.length +
		directBuckets.reviewer.busy.length +
		directBuckets.explorer.busy.length +
		childSummaries.reduce((sum, s) => sum + s.totalBusyStaff, 0);
	const uncoveredBlockedCount = displayReadyRows.blocked.length;
	const uncoveredAcceptCount = displayReadyRows.accept.length;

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
		Boolean(alertLine);
	const awaitingWfsCount = Math.max(0, input.awaitingWorkflows ?? 0, input.awaitingWorkflowIds?.length ?? 0);
	const blockedWfsCount = Math.max(0, input.blockedWorkflows ?? 0, input.blockedWorkflowIds?.length ?? 0);
	const runningWfsCount = Math.max(
		0,
		input.runningWorkflows ?? Math.max(0, (input.ownedWorkflows ?? 0) - awaitingWfsCount - blockedWfsCount),
	);
	const hasTypedCoveredWfs =
		input.payloadContext?.coveredDoneWorkflowIds !== undefined ||
		input.payloadContext?.coveredBlockedWorkflowIds !== undefined;
	const coveredDoneSet = new Set(
		input.payloadContext?.coveredDoneWorkflowIds ??
			(hasTypedCoveredWfs ? [] : (input.payloadContext?.coveredWorkflowIds ?? [])),
	);
	const coveredBlockedSet = new Set(
		input.payloadContext?.coveredBlockedWorkflowIds ??
			(hasTypedCoveredWfs ? [] : (input.payloadContext?.coveredWorkflowIds ?? [])),
	);
	const uncoveredBlockedWfs =
		input.blockedWorkflowIds !== undefined
			? input.blockedWorkflowIds.filter((id) => !coveredBlockedSet.has(id)).length
			: Math.max(0, blockedWfsCount - coveredBlockedSet.size);
	const uncoveredAwaitingWfs =
		input.awaitingWorkflowIds !== undefined
			? input.awaitingWorkflowIds.filter((id) => !coveredDoneSet.has(id)).length
			: Math.max(0, awaitingWfsCount - coveredDoneSet.size);
	const hasUncoveredPendingWorkflows =
		runningWfsCount > 0 || uncoveredBlockedWfs > 0 || uncoveredAwaitingWfs > 0;
	const hasUncoveredBlockedWorkflow = uncoveredBlockedWfs > 0;
	// Outbound receipt decorations (`payloadContext` supplied) omit `[Capacity]` when there is no active scheduling
	// context (e.g. a solo finished delivery with zero other open tasks or unhandled workflows). Standalone snapshot
	// callers without `payloadContext` keep emitting `[Capacity]` on every change or `forceFull`.
	const allowCapacityLine =
		input.payloadContext !== undefined
			? Boolean(
					forceFull ||
						alertLine ||
						uncoveredBlockedCount > 0 ||
						hasUncoveredBlockedWorkflow ||
						(capacityChanged &&
							(uncoveredAcceptCount > 0 ||
								totalBusyInScope > 0 ||
								hasRunningBg ||
								hasUncoveredPendingWorkflows)),
				)
			: capacityChanged;
	const capacityLine = allowCapacityLine ? renderCapacityLine(showIdleNames) : "";
	const waitingDepsSig = readyRows.waitingDeps.map((w) => w.line).join("\n");
	const waitingDepsChanged = !prevBaseline || waitingDepsSig !== prevBaseline.waitingDepsSig;
	const waitingDepsBlock =
		readyRows.waitingDeps.length > 0 && (waitingDepsChanged || forceFull)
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
		mergedCount >= 2 &&
		actionableDecisionCount >= 1 &&
		(!prevBaseline || decisionsView.signature !== prevBaseline.decisionsSig || forceFull);
	const decisionsBlock = shouldShowDecisions
		? renderDecisionsBlock(decisionsView, { maxRows: READY_FOOTER_MAX_ROWS, showWhenEmpty: false })
		: "";
	// `[DECISIONS]` already supersedes `[READY]` / `[READY Δ]` for batched wakes so tasks are never listed twice.
	const readyBlock = decisionsBlock ? "" : rawReadyBlock;

	const footerLines: string[] = [];
	if (capacityLine) {
		footerLines.push(capacityLine);
	}
	if (readyBlock) footerLines.push(readyBlock);
	if (decisionsBlock) footerLines.push(decisionsBlock);
	if (waitingDepsBlock) footerLines.push(waitingDepsBlock);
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
			deltaTracker.commitBaseline(owner, nextBaseline);
		}
	};
	const release = () => {
		alertRelease();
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
	const activeTargets = collectActiveTargets(normalizedTasks);
	const taskById = new Map(normalizedTasks.map((t) => [t.taskId, t]));
	const activeReviewsBySubject = buildActiveReviewsBySubject(normalizedTasks);
	const applyProgressGrace = (
		softDue: number,
		hardDue: number,
		lastProgressAt: number | undefined,
	): number => {
		if (lastProgressAt === undefined || !Number.isFinite(lastProgressAt) || lastProgressAt <= 0) {
			return softDue;
		}
		const graceEnd = lastProgressAt + TAIL_RECENT_PROGRESS_GRACE_MS;
		return Math.min(Math.max(softDue, graceEnd), hardDue);
	};
	for (const task of normalizedTasks) {
		if (task.target === owner || task.target === "boss" || task.waitingDependency === true || task.waitingPool === true) continue;
		const targetMember = team.members[task.target];
		// Trigger A renders a manager-targeted pending_review accept edge while Trigger B/C skip manager targets;
		// only skip manager targets for the active/queued straggler paths so scheduling stays aligned with rendering.
		if (targetMember?.role === "manager" && task.state !== "pending_review") continue;
		// Trigger A renders a pending_review accept edge regardless of the deliverer's availability (acceptance is the
		// owner's action and the deliverable already exists), so only the straggler paths skip paused/stopping targets.
		if (task.state !== "pending_review" && isUnavailable?.(task.target)) continue;
		if (task.state !== "pending_review" && isLegitimatelyQueuedBehindActive(task, activeTargets)) continue;
		if (isAutoClosingDelivered(task, team)) continue;
		const owned = isTaskOwnedByDispatcher(task, owner, mgrDept, team);
		const dept = taskScopeDeptOf(team, task);
		const inChildDept = Boolean(directChildDeptRoot(team, isBoss, mgrDept, dept));
		if (task.state === "pending_review") {
			if (!owned) continue;
			if (task.worktreeConflict?.trim()) continue;
			if (!isAwaitingAcceptanceTask(task, activeReviewsBySubject)) continue;
			if (isFailedPendingReview(task)) continue;
			if (isBlockingReviewVerdict(liveReviewVerdictOf(task))) continue;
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
			const revSoftDue = revStart + TAIL_REVIEW_LONG_MS;
			const revHardDue = revStart + TAIL_REVIEW_LONG_MS * TAIL_RUNAWAY_HARD_MULTIPLIER;
			const revDurationDue = applyProgressGrace(revSoftDue, revHardDue, task.lastProgressAt);
			const revSilenceDue =
				task.lastProgressAt !== undefined && task.lastProgressAt > 0
					? task.lastProgressAt + TAIL_REVIEW_NO_PROGRESS_MS
					: Number.POSITIVE_INFINITY;
			rawDue = Math.min(revDurationDue, revSilenceDue);
		} else {
			const roundStart = roundStartAtOf(task);
			const softThreshold = roundThresholdMsOf(task);
			const roundDue = applyProgressGrace(
				roundStart + softThreshold,
				roundStart + softThreshold * TAIL_RUNAWAY_HARD_MULTIPLIER,
				task.lastProgressAt,
			);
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
			if (!isRunningBgTask(bg)) continue;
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
	// Trigger L scheduling: isomorphic low-concurrency long-tail crossing (boss & sitting managers).
	const lowSummary = computeCapacitySummary(input);
	if (lowSummary) {
		const lowState = evaluateLowConcurrencyState(lowSummary, input, now);
		if (lowState) {
			for (const task of lowState.activeTasks) {
				const lowKey = lowConcurrencyKeyOf(owner, task.taskId);
				let due = Math.max(roundStartAtOf(task) + lowState.thresholdMs, now);
				if (alertTracker) {
					const suppressedUntil = alertTracker.suppressionEndAt(lowKey, now);
					if (suppressedUntil !== undefined && suppressedUntil > due) due = suppressedUntil;
				}
				consider(due);
			}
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
