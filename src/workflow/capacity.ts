/**
 * Cache-preserving runtime capacity snapshot (`[Capacity]`) and long-tail bottleneck detector (`[Tail-alert]`).
 *
 * Appended once at the outbound wake-up flush boundary for `boss` and sitting `manager`s (never inside `[STEWARD ACTIVE]`),
 * giving dispatchers live role-grouped visibility into idle workers, reviewers, explorers, and child departments without
 * invalidating the prompt prefix cache or violating direct-chain isolation.
 */

import { childDepartments } from "../team/department.js";
import type { Department, Member, Team } from "../team/types.js";
import { formatDuration } from "./metrics.js";

/** Minimum runtime of an in-flight task (15 minutes) before it qualifies as a long-tail straggler. */
export const TAIL_LONG_TASK_MS = 15 * 60_000;

/** Minimum interval (10 minutes) between repeated `[Tail-alert]` reminders for the same active straggler task. */
export const TAIL_ALERT_COOLDOWN_MS = 10 * 60_000;

/** Minimum idle-worker ratio (60%) required to flag an active straggler bottleneck. */
export const TAIL_IDLE_RATIO_THRESHOLD = 0.6;

const MAX_TRACKED_ALERTS = 128;
const CAPACITY_FOOTER_RE = /\n\n\[Capacity\][^\n]*(?:\n\[Tail-alert\][^\n]*)?$/;

export interface CapacityTaskView {
	taskId: string;
	target: string;
	assigner: string;
	assignerDepartment?: string;
	state: "active" | "queued" | "pending_review";
	reportedDone?: boolean;
	reworkCount?: number;
	deliverableVersion?: number;
	createdAt: number;
	startedAt?: number;
}

export interface PendingJobView {
	target: string;
	assigner?: string;
	acceptedAt: number;
	startedAt?: number;
}

export interface CapacityInput {
	/** Recipient of the outbound wake-up message (`"boss"` or a `manager` member name). */
	owner: string;
	team: Team;
	tasks: Iterable<CapacityTaskView>;
	pending?: ReadonlyMap<string, PendingJobView>;
	/** True when a member is stopping or paused/suspended and therefore unavailable for immediate dispatch. */
	isUnavailable?: (memberName: string) => boolean;
	now?: number;
	alertTracker?: TailAlertTracker;
}

/**
 * Per-runtime deduplication & cooldown tracker for `[Tail-alert]` nudges:
 * - `"accept"` alerts fire at most once per `(owner, taskId, reworkCount, deliverableVersion)` edge;
 * - `"straggler"` alerts respect a time cooldown (`TAIL_ALERT_COOLDOWN_MS`) per `(owner, subjectKey)`.
 */
export class TailAlertTracker {
	private readonly seenAcceptEdges = new Set<string>();
	private readonly cooldownUntil = new Map<string, number>();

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

	clear(): void {
		this.seenAcceptEdges.clear();
		this.cooldownUntil.clear();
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

function formatDirectBuckets(buckets: RoleBuckets): string {
	const parts: string[] = [];
	const entries: Array<[label: string, bucket: RoleBucket]> = [
		["workers", buckets.worker],
		["reviewers", buckets.reviewer],
		["explorers", buckets.explorer],
	];
	for (const [label, bucket] of entries) {
		const total = bucket.busy.length + bucket.idle.length;
		if (total === 0) continue;
		const details: string[] = [];
		if (bucket.busy.length > 0 && bucket.busy.length <= 2) {
			details.push(`busy: ${bucket.busy.join(", ")}`);
		}
		if (bucket.idle.length > 0) {
			details.push(`idle: ${formatNameSample(bucket.idle, 4)}`);
		}
		const detailPart = details.length > 0 ? ` (${details.join("; ")})` : "";
		parts.push(`${label} ${bucket.busy.length}/${total} busy${detailPart}`);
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
			pendingReviewCount += 1;
		} else if (!isManagerTarget) {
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
): string | undefined {
	const total = bucket.busy.length + bucket.idle.length;
	if (total === 0) return undefined;
	const idleDirect = vacantDirectBucket?.idle ?? [];
	const idleHint = idleDirect.length > 0 ? ` (idle: ${formatNameSample(idleDirect, 3)})` : "";
	return `${shortLabel} ${bucket.busy.length}/${total}${idleHint}`;
}

function formatDeptSummaryChip(s: DeptSummary): string {
	const isVacant = !s.managerName;
	const roleCounts = [
		formatDeptRoleCount("w", s.buckets.worker, isVacant ? s.directVacantBuckets.worker : undefined),
		formatDeptRoleCount("r", s.buckets.reviewer, isVacant ? s.directVacantBuckets.reviewer : undefined),
		formatDeptRoleCount("e", s.buckets.explorer, isVacant ? s.directVacantBuckets.explorer : undefined),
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

function isBottleneckTask(task: CapacityTaskView, now: number): boolean {
	if ((task.reworkCount ?? 0) >= 2) return true;
	return taskAgeMs(task, now) >= TAIL_LONG_TASK_MS;
}

function pickWorstBottleneck(tasks: readonly CapacityTaskView[], now: number): CapacityTaskView | undefined {
	let best: CapacityTaskView | undefined;
	for (const t of tasks) {
		if (!isBottleneckTask(t, now)) continue;
		if (!best) {
			best = t;
			continue;
		}
		const rDiff = (t.reworkCount ?? 0) - (best.reworkCount ?? 0);
		if (rDiff > 0 || (rDiff === 0 && taskAgeMs(t, now) > taskAgeMs(best, now))) {
			best = t;
		}
	}
	return best;
}

function formatBottleneckReason(task: CapacityTaskView, now: number): string {
	const parts: string[] = [];
	if ((task.reworkCount ?? 0) >= 1) parts.push(`reworks: ${task.reworkCount}`);
	const elapsedMs = taskAgeMs(task, now);
	if (elapsedMs >= TAIL_LONG_TASK_MS) parts.push(`elapsed ${formatDuration(elapsedMs)}`);
	return parts.join(", ") || "long-running";
}

/** Strip an existing trailing `[Capacity]` / `[Tail-alert]` block before re-appending a fresh snapshot on retry/replay. */
export function stripCapacityFooter(text: string): string {
	return text.replace(CAPACITY_FOOTER_RE, "");
}

/**
 * Compute the trailing `\n\n[Capacity] ...` (plus optional `\n[Tail-alert] ...`) footer and a `commit()` callback
 * that records alert cooldown state only once the outbound delivery actually succeeds.
 */
export function planCapacityFooter(input: CapacityInput): { footer: string; commit: () => void } {
	const noop = () => {};
	const { owner, team, isUnavailable, alertTracker } = input;
	const now = input.now ?? Date.now();
	const isBoss = owner === "boss";
	const ownerMember: Member | undefined = isBoss ? undefined : team.members[owner];
	if (!isBoss && ownerMember?.role !== "manager") return { footer: "", commit: noop };

	const mgrDept = isBoss ? "" : (ownerMember?.department ?? "").trim();
	if (!isBoss && !mgrDept) return { footer: "", commit: noop };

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

	const busyMembers = new Set<string>();
	for (const t of taskList) {
		if (t.target === "boss") continue;
		if ((t.state === "active" || t.state === "queued") && t.reportedDone !== true) {
			busyMembers.add(t.target);
		}
	}

	// 1) Direct non-manager staff belonging directly to `owner`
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

	// 2) Direct child departments of `owner` (strict direct-chain isolation: aggregate counts only, no leaf member names)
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
	if (directStaffTotal === 0 && childSummaries.length === 0) return { footer: "", commit: noop };

	// 3) Tasks currently awaiting `owner`'s acceptance (`pending_review`)
	const awaitingAcceptance = taskList.filter((t) => {
		if (t.target === owner || t.target === "boss") return false;
		if (t.state !== "pending_review") return false;
		return isBoss ? !t.assigner || t.assigner === "boss" : t.assigner === owner;
	});

	const segments: string[] = [];
	const directText = formatDirectBuckets(directBuckets);
	if (directText) {
		segments.push(childSummaries.length > 0 ? `direct: ${directText}` : directText);
	}
	if (childSummaries.length > 0) {
		segments.push(`depts: ${childSummaries.map(formatDeptSummaryChip).join(" · ")}`);
	}
	if (awaitingAcceptance.length > 0) {
		segments.push(
			`awaiting_acceptance: ${awaitingAcceptance.length} (${formatNameSample(
				awaitingAcceptance.map((t) => t.taskId),
				3,
			)})`,
		);
	}
	if (segments.length === 0) return { footer: "", commit: noop };

	const capacityLine = `[Capacity] ${segments.join(" | ")}`;

	// 4) Evaluate role-aware, edge/cooldown-gated `[Tail-alert]`
	const directIdleWorkers = directBuckets.worker.idle;
	const directTotalWorkers = directBuckets.worker.busy.length + directIdleWorkers.length;
	const deptIdleWorkers = childSummaries.reduce((sum, s) => sum + s.buckets.worker.idle.length, 0);
	const totalIdleWorkersInScope = directIdleWorkers.length + deptIdleWorkers;

	let alertLine = "";
	let commit = noop;

	// Trigger A: Reworked or long-running `pending_review` task waiting on `owner` while idle workers are available
	const reworkedPending = awaitingAcceptance.find(
		(t) => (t.reworkCount ?? 0) >= 1 || taskAgeMs(t, now) >= TAIL_LONG_TASK_MS,
	);
	if (reworkedPending && totalIdleWorkersInScope >= 1) {
		const edgeKey = `${owner}\0accept\0${reworkedPending.taskId}:r${reworkedPending.reworkCount ?? 0}:v${reworkedPending.deliverableVersion ?? 0}`;
		if (!alertTracker || alertTracker.canFireAcceptEdge(edgeKey)) {
			alertLine = `[Tail-alert] ${reworkedPending.taskId} awaits your acceptance (${formatBottleneckReason(reworkedPending, now)}) while ${totalIdleWorkersInScope} worker(s) sit idle — if core P0/P1 pass, merge & settle now and split non-blocking P2/tests/docs into new tasks for idle workers (Land-and-Split) instead of reworking in place.`;
			commit = () => alertTracker?.commitAcceptEdge(edgeKey);
		}
	}

	// Trigger B: Direct-tier active straggler bottleneck while >=60% & >=2 direct workers sit idle
	if (!alertLine && directTotalWorkers >= 3 && directIdleWorkers.length >= 2) {
		const idleRatio = directIdleWorkers.length / directTotalWorkers;
		const directActiveWorkerTasks = taskList.filter((t) => {
			if (t.target === owner || t.target === "boss") return false;
			if ((t.state !== "active" && t.state !== "queued") || t.reportedDone === true) return false;
			const targetMember = team.members[t.target];
			if (targetMember?.role === "manager") return false;
			if (targetMember && classifyBucketRole(targetMember.role) !== "worker") return false;
			return isBoss ? !t.assigner || t.assigner === "boss" : t.assigner === owner;
		});
		if (
			idleRatio >= TAIL_IDLE_RATIO_THRESHOLD &&
			directActiveWorkerTasks.length >= 1 &&
			directActiveWorkerTasks.length <= 2
		) {
			const bottleneck = pickWorstBottleneck(directActiveWorkerTasks, now);
			if (bottleneck) {
				const cdKey = `${owner}\0direct-straggler\0${bottleneck.taskId}`;
				if (!alertTracker || alertTracker.canFireCooldown(cdKey, now)) {
					alertLine = `[Tail-alert] Long-tail bottleneck on ${bottleneck.taskId} (${formatBottleneckReason(bottleneck, now)}) with ${directIdleWorkers.length}/${directTotalWorkers} workers idle (${formatNameSample(directIdleWorkers, 3)}) — keep ${bottleneck.taskId} strictly on blocking P0/P1; peel untouched files via update_task + create_task to idle workers, or merge accepted core first and fan out follow-ups.`;
					commit = () => alertTracker?.commitCooldown(cdKey, now);
				}
			}
		}
	}

	// Trigger C: Cross-department bottleneck (1-2 leaf stragglers in child departments while sibling departments & >=60% staff sit idle)
	if (!alertLine && childSummaries.length >= 2) {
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
			const bottleneckTask = pickWorstBottleneck(allDeptLeafActiveTasks, now);
			const bottleneckSummary = bottleneckTask
				? childSummaries.find((s) => s.leafActiveTasks.includes(bottleneckTask))
				: undefined;
			if (bottleneckSummary && bottleneckTask) {
				const cdKey = `${owner}\0dept-straggler\0${bottleneckSummary.dept.name}:${bottleneckTask.taskId}`;
				if (!alertTracker || alertTracker.canFireCooldown(cdKey, now)) {
					const idleNames = formatNameSample(
						idleDepts.map((s) => s.dept.name),
						3,
					);
					const leadRef = bottleneckSummary.managerName ?? bottleneckSummary.dept.name;
					alertLine = `[Tail-alert] Cross-department bottleneck in "${bottleneckSummary.dept.name}" (${bottleneckTask.taskId}: ${formatBottleneckReason(bottleneckTask, now)}) while ${idleNames} sit idle — dispatch idle review/explorer capacity on already-merged commits (<base>..<dept-branch>), or instruct ${leadRef} to Land-and-Split non-blocking P2s instead of waiting on a full-department barrier.`;
					commit = () => alertTracker?.commitCooldown(cdKey, now);
				}
			}
		}
	}

	return {
		footer: alertLine ? `\n\n${capacityLine}\n${alertLine}` : `\n\n${capacityLine}`,
		commit,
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

/** Append a fresh `[Capacity]` / `[Tail-alert]` footer to an outbound Boss/Manager wake-up payload (idempotent across retries). */
export function appendCapacityFooter(payload: string, input: CapacityInput): string {
	const base = stripCapacityFooter(payload);
	const footer = buildCapacityFooter(input);
	return footer ? `${base}${footer}` : base;
}
