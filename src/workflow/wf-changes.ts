/**
 * Pure, strip-types-safe incremental change tracking for `get_wf({ section: "changes" })`.
 *
 * Shared identically by Host (`src/workflow/graph-query.ts`) and Rack (`src/rack/member-tasks.ts`)
 * with zero heavy dependencies (relative value imports keep the `.ts` suffix for Node
 * `--experimental-strip-types`).
 *
 * Diffs only semantic state fields (workflow status/round/nodes/baseSync, member allocation/execution/
 * taskId/paused, standalone task state/version/blocker, department manager/ready outputs/staff load,
 * pool active/available/queued) — deliberately excluding volatile clock fields (`idleMs`, `silentMs`,
 * `updatedAt`) so time ticking never creates false diffs.
 */

import { clipText, redactCommandSecrets } from "./report.ts";
import type {
	GetWfJsonDecisionChangesSummary,
	GetWfJsonDepartment,
	GetWfJsonMember,
	GetWfJsonPool,
	GetWfJsonSnapshot,
	GetWfJsonTask,
	GetWfJsonWorkflow,
} from "./wf-snapshot.ts";

export interface WfChangeWorkflowState {
	id: string;
	name?: string;
	status: GetWfJsonWorkflow["status"];
	round: number;
	reworkCount: number;
	nodeDigest: string;
	doneNodes: number;
	totalNodes: number;
	blockedLabel?: string;
	baseSyncTag?: string;
}

export interface WfChangeMemberState {
	name: string;
	codename: string;
	role: string;
	department: string;
	pool?: string;
	allocation: "assigned" | "available";
	execution: string;
	taskId?: string;
	paused: boolean;
}

export interface WfChangeTaskState {
	taskId: string;
	state: string;
	target: string;
	reportedDone: boolean;
	deliverableVersion?: number;
	reworkCount?: number;
	lastBlockerText?: string;
	waitingPool: boolean;
	waitingDependency: boolean;
}

export interface WfChangeDepartmentState {
	name: string;
	manager?: string;
	managerPaused: boolean;
	readyOutputs: number;
	readyUnitIds: string[];
	activeStaff: number;
	availableStaff: number;
	totalStaff: number;
	queuedPoolTasks: number;
}

export interface WfChangePoolState {
	name: string;
	role: GetWfJsonPool["role"];
	department: string;
	active: number;
	available: number;
	queued: number;
	total: number;
}

export interface WfChangeSnapshot {
	workflows: Record<string, WfChangeWorkflowState>;
	members: Record<string, WfChangeMemberState>;
	tasks: Record<string, WfChangeTaskState>;
	departments: Record<string, WfChangeDepartmentState>;
	pools: Record<string, WfChangePoolState>;
	/** Optional `bg-* -> status` map for tracking verification completion deltas in `section: "decisions"`. */
	verifications?: Record<string, string>;
}

export interface WfChangeItemDiff<T> {
	id: string;
	from?: T;
	to: T;
	changes: string[];
}

export interface WfRemovedWorkflow {
	id: string;
	from: WfChangeWorkflowState;
	archivedStatus?: "completed" | "cancelled";
}

export interface WfChangesDiff {
	hasChanges: boolean;
	workflows: {
		added: WfChangeWorkflowState[];
		changed: WfChangeItemDiff<WfChangeWorkflowState>[];
		removed: WfRemovedWorkflow[];
	};
	members: {
		added: WfChangeMemberState[];
		changed: WfChangeItemDiff<WfChangeMemberState>[];
		removed: WfChangeMemberState[];
	};
	tasks: {
		added: WfChangeTaskState[];
		changed: WfChangeItemDiff<WfChangeTaskState>[];
		removed: WfChangeTaskState[];
	};
	departments: {
		added: WfChangeDepartmentState[];
		changed: WfChangeItemDiff<WfChangeDepartmentState>[];
		removed: WfChangeDepartmentState[];
	};
	pools: {
		added: WfChangePoolState[];
		changed: WfChangeItemDiff<WfChangePoolState>[];
		removed: WfChangePoolState[];
	};
}

export interface GetWfChangesJsonSnapshot {
	schemaVersion: 1;
	scope: GetWfJsonSnapshot["scope"];
	section: "changes";
	generatedAt: number;
	baselineReset: boolean;
	hasChanges: boolean;
	changed?: {
		workflows: Array<{ id: string; kind: "added" | "changed"; changes: string[]; current?: WfChangeWorkflowState }>;
		members: Array<{ id: string; kind: "added" | "changed"; changes: string[]; current?: WfChangeMemberState }>;
		tasks: Array<{ id: string; kind: "added" | "changed"; changes: string[]; current?: WfChangeTaskState }>;
		departments: Array<{ id: string; kind: "added" | "changed"; changes: string[]; current?: WfChangeDepartmentState }>;
		pools: Array<{ id: string; kind: "added" | "changed"; changes: string[]; current?: WfChangePoolState }>;
	};
	removed?: {
		workflows: Array<{ id: string; previousStatus: string; archivedStatus?: "completed" | "cancelled" }>;
		members: Array<{ id: string; role: string; department: string }>;
		tasks: Array<{ id: string; target: string; previousState: string }>;
		departments: Array<{ id: string }>;
		pools: Array<{ id: string; department: string }>;
	};
	/** Populated when `baselineReset === true` so the caller gets a full snapshot immediately without a second call. */
	snapshot?: GetWfJsonSnapshot;
	/** True when `maxChars` triggered structural degradation to stay within budget while preserving valid JSON. */
	truncated?: boolean;
	/** Sections/fields progressively omitted when `truncated === true` (e.g. `changeStates` when `changed.*[].current` was stripped). */
	omitted?: string[];
}

function emptyDict<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

function summarizeWorkflowForChanges(wf: GetWfJsonWorkflow): WfChangeWorkflowState {
	let doneNodes = 0;
	let totalNodes = 0;
	let blockedLabel: string | undefined;
	const nodeParts: string[] = [];
	for (const n of wf.nodes ?? []) {
		nodeParts.push(`${n.id}:${n.state}${n.verdict ? `(${n.verdict})` : ""}`);
		if (n.state === "skipped" || n.state === "cancelled") continue;
		totalNodes += 1;
		if (n.state === "done" || n.state === "passed" || n.state === "failed") doneNodes += 1;
		if (n.state === "blocked" && !blockedLabel) {
			const reason = n.blockReason ? `: ${clipText(redactCommandSecrets(n.blockReason), 72, "…")}` : "";
			blockedLabel = `node "${n.id}"${reason}`;
		}
	}
	const baseSyncTag = wf.baseSync
		? wf.baseSync.conflictPending
			? `conflict:${wf.baseSync.branch}@${wf.baseSync.commit}`
			: `${wf.baseSync.branch}@${wf.baseSync.commit}#r${wf.baseSync.afterRound}`
		: undefined;
	return {
		id: wf.id,
		...(wf.name ? { name: wf.name } : {}),
		status: wf.status,
		round: wf.round,
		reworkCount: wf.reworkCount,
		nodeDigest: nodeParts.join(","),
		doneNodes,
		totalNodes,
		...(blockedLabel ? { blockedLabel } : {}),
		...(baseSyncTag ? { baseSyncTag } : {}),
	};
}

/** Extract a deterministic, clock-free semantic snapshot from a full-scope `GetWfJsonSnapshot`. */
export function buildWfChangeSnapshot(
	input: Pick<GetWfJsonSnapshot, "workflows" | "members" | "tasks" | "departments" | "pools" | "verifications">,
): WfChangeSnapshot {
	const workflows = emptyDict<WfChangeWorkflowState>();
	const wfIds = new Set<string>();
	for (const wf of input.workflows ?? []) {
		wfIds.add(wf.id);
		workflows[wf.id] = summarizeWorkflowForChanges(wf);
	}

	const members = emptyDict<WfChangeMemberState>();
	for (const m of (input.members ?? []) as GetWfJsonMember[]) {
		members[m.name] = {
			name: m.name,
			codename: m.codename,
			role: m.role,
			department: m.department,
			...(m.pool ? { pool: m.pool } : {}),
			allocation: m.allocation,
			execution: m.execution,
			...(m.taskId ? { taskId: m.taskId } : {}),
			paused: m.paused === true,
		};
	}

	const tasks = emptyDict<WfChangeTaskState>();
	for (const t of (input.tasks ?? []) as GetWfJsonTask[]) {
		// Exclude Boss's own root task and workflow step tasks already represented by their parent workflow above,
		// so `assigned`, `all`, and `changes` share the exact same canonical baseline.
		if (t.target === "boss") continue;
		if (t.workflowId && wfIds.has(t.workflowId)) continue;
		tasks[t.taskId] = {
			taskId: t.taskId,
			state: t.state,
			target: t.target,
			reportedDone: t.reportedDone === true,
			...(t.deliverableVersion !== undefined ? { deliverableVersion: t.deliverableVersion } : {}),
			...(t.reworkCount !== undefined && t.reworkCount > 0 ? { reworkCount: t.reworkCount } : {}),
			...(t.lastBlockerText ? { lastBlockerText: t.lastBlockerText } : {}),
			waitingPool: t.waitingPool === true,
			waitingDependency: t.waitingDependency === true,
		};
	}

	const departments = emptyDict<WfChangeDepartmentState>();
	for (const d of (input.departments ?? []) as GetWfJsonDepartment[]) {
		departments[d.name] = {
			name: d.name,
			...(d.manager ? { manager: d.manager } : {}),
			managerPaused: d.managerPaused === true,
			readyOutputs: d.readyOutputs,
			readyUnitIds: [...d.readyUnitIds],
			activeStaff: d.activeStaff,
			availableStaff: d.availableStaff,
			totalStaff: d.totalStaff,
			queuedPoolTasks: d.queuedPoolTasks,
		};
	}

	const pools = emptyDict<WfChangePoolState>();
	for (const p of (input.pools ?? []) as GetWfJsonPool[]) {
		pools[p.name] = {
			name: p.name,
			role: p.role,
			department: p.department,
			active: p.active,
			available: p.available,
			queued: p.queued,
			total: p.total,
		};
	}

	let verifications: Record<string, string> | undefined;
	if (input.verifications && input.verifications.length > 0) {
		verifications = emptyDict<string>();
		for (const v of input.verifications) {
			verifications[v.id] = v.status;
		}
	}

	return {
		workflows,
		members,
		tasks,
		departments,
		pools,
		...(verifications ? { verifications } : {}),
	};
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function memberStateLabel(m: WfChangeMemberState): string {
	const base = m.paused ? "paused" : m.allocation === "available" ? "available" : `${m.execution}${m.taskId ? `(${m.taskId})` : ""}`;
	return base;
}

/** Diff two canonical semantic snapshots. */
export function diffWfChangeSnapshots(
	prev: WfChangeSnapshot,
	curr: WfChangeSnapshot,
	archivedWorkflowStatus?: ReadonlyMap<string, "completed" | "cancelled">,
): WfChangesDiff {
	// 1) Workflows
	const wfAdded: WfChangeWorkflowState[] = [];
	const wfChanged: WfChangeItemDiff<WfChangeWorkflowState>[] = [];
	const wfRemoved: WfRemovedWorkflow[] = [];
	for (const id of Object.keys(curr.workflows).sort()) {
		const cur = curr.workflows[id]!;
		const old = Object.hasOwn(prev.workflows, id) ? prev.workflows[id] : undefined;
		if (!old) {
			wfAdded.push(cur);
			continue;
		}
		const changes: string[] = [];
		if (old.status !== cur.status) changes.push(`${old.status} → ${cur.status}`);
		if (old.round !== cur.round) changes.push(`round ${old.round} → round ${cur.round}`);
		if (old.nodeDigest !== cur.nodeDigest && old.status === cur.status) {
			changes.push(`progress ${old.doneNodes}/${old.totalNodes} → ${cur.doneNodes}/${cur.totalNodes}`);
		}
		if (old.blockedLabel !== cur.blockedLabel && cur.blockedLabel) {
			changes.push(`blocked: ${cur.blockedLabel}`);
		}
		if (old.baseSyncTag !== cur.baseSyncTag) {
			changes.push(cur.baseSyncTag ? `base sync (${cur.baseSyncTag})` : "base sync cleared");
		}
		if (changes.length > 0) wfChanged.push({ id, from: old, to: cur, changes });
	}
	for (const id of Object.keys(prev.workflows).sort()) {
		if (Object.hasOwn(curr.workflows, id)) continue;
		const old = prev.workflows[id]!;
		const archivedStatus = archivedWorkflowStatus?.get(id);
		wfRemoved.push({ id, from: old, ...(archivedStatus ? { archivedStatus } : {}) });
	}

	// 2) Members
	const mAdded: WfChangeMemberState[] = [];
	const mChanged: WfChangeItemDiff<WfChangeMemberState>[] = [];
	const mRemoved: WfChangeMemberState[] = [];
	for (const name of Object.keys(curr.members).sort()) {
		const cur = curr.members[name]!;
		const old = Object.hasOwn(prev.members, name) ? prev.members[name] : undefined;
		if (!old) {
			mAdded.push(cur);
			continue;
		}
		const changes: string[] = [];
		const oldLabel = memberStateLabel(old);
		const curLabel = memberStateLabel(cur);
		if (oldLabel !== curLabel) {
			changes.push(`${oldLabel} → ${curLabel}`);
		} else if (old.execution !== cur.execution || old.allocation !== cur.allocation || old.taskId !== cur.taskId || old.paused !== cur.paused) {
			changes.push(`${old.allocation}/${old.execution} → ${cur.allocation}/${cur.execution}`);
		}
		if (old.role !== cur.role) changes.push(`role ${old.role} → ${cur.role}`);
		if (old.department !== cur.department) changes.push(`dept ${old.department || "direct"} → ${cur.department || "direct"}`);
		if (old.pool !== cur.pool) changes.push(`pool ${old.pool || "none"} → ${cur.pool || "none"}`);
		if (changes.length > 0) mChanged.push({ id: name, from: old, to: cur, changes });
	}
	for (const name of Object.keys(prev.members).sort()) {
		if (!Object.hasOwn(curr.members, name)) mRemoved.push(prev.members[name]!);
	}

	// 3) Standalone tasks
	const tAdded: WfChangeTaskState[] = [];
	const tChanged: WfChangeItemDiff<WfChangeTaskState>[] = [];
	const tRemoved: WfChangeTaskState[] = [];
	for (const id of Object.keys(curr.tasks).sort()) {
		const cur = curr.tasks[id]!;
		const old = Object.hasOwn(prev.tasks, id) ? prev.tasks[id] : undefined;
		if (!old) {
			tAdded.push(cur);
			continue;
		}
		const changes: string[] = [];
		if (old.state !== cur.state) changes.push(`${old.state} → ${cur.state}`);
		if (old.target !== cur.target) changes.push(`target ${old.target} → ${cur.target}`);
		if (old.reportedDone !== cur.reportedDone) changes.push(cur.reportedDone ? "delivered" : "reopened");
		if (old.deliverableVersion !== cur.deliverableVersion && cur.deliverableVersion !== undefined) {
			changes.push(`deliverable v${cur.deliverableVersion}`);
		}
		if (old.lastBlockerText !== cur.lastBlockerText && cur.lastBlockerText) {
			changes.push(`blocker: ${clipText(cur.lastBlockerText, 72, "…")}`);
		}
		if (old.waitingPool !== cur.waitingPool) changes.push(cur.waitingPool ? "queued in pool" : "claimed from pool");
		if (old.waitingDependency !== cur.waitingDependency) changes.push(cur.waitingDependency ? "waiting dep" : "dep ready");
		if (changes.length > 0) tChanged.push({ id, from: old, to: cur, changes });
	}
	for (const id of Object.keys(prev.tasks).sort()) {
		if (!Object.hasOwn(curr.tasks, id)) tRemoved.push(prev.tasks[id]!);
	}

	// 4) Departments
	const dAdded: WfChangeDepartmentState[] = [];
	const dChanged: WfChangeItemDiff<WfChangeDepartmentState>[] = [];
	const dRemoved: WfChangeDepartmentState[] = [];
	for (const name of Object.keys(curr.departments).sort()) {
		const cur = curr.departments[name]!;
		const old = Object.hasOwn(prev.departments, name) ? prev.departments[name] : undefined;
		if (!old) {
			dAdded.push(cur);
			continue;
		}
		const changes: string[] = [];
		if (old.manager !== cur.manager) changes.push(`manager ${old.manager ?? "vacant"} → ${cur.manager ?? "vacant"}`);
		if (old.managerPaused !== cur.managerPaused) changes.push(cur.managerPaused ? "manager paused" : "manager resumed");
		if (old.readyOutputs !== cur.readyOutputs || !sameStringArray(old.readyUnitIds, cur.readyUnitIds)) {
			changes.push(`ready outputs ${old.readyOutputs} → ${cur.readyOutputs}`);
		}
		if (old.activeStaff !== cur.activeStaff || old.availableStaff !== cur.availableStaff || old.totalStaff !== cur.totalStaff) {
			changes.push(`staff ${old.activeStaff}/${old.totalStaff} → ${cur.activeStaff}/${cur.totalStaff} active`);
		}
		if (old.queuedPoolTasks !== cur.queuedPoolTasks) {
			changes.push(`queued pool ${old.queuedPoolTasks} → ${cur.queuedPoolTasks}`);
		}
		if (changes.length > 0) dChanged.push({ id: name, from: old, to: cur, changes });
	}
	for (const name of Object.keys(prev.departments).sort()) {
		if (!Object.hasOwn(curr.departments, name)) dRemoved.push(prev.departments[name]!);
	}

	// 5) Pools
	const pAdded: WfChangePoolState[] = [];
	const pChanged: WfChangeItemDiff<WfChangePoolState>[] = [];
	const pRemoved: WfChangePoolState[] = [];
	for (const name of Object.keys(curr.pools).sort()) {
		const cur = curr.pools[name]!;
		const old = Object.hasOwn(prev.pools, name) ? prev.pools[name] : undefined;
		if (!old) {
			pAdded.push(cur);
			continue;
		}
		const changes: string[] = [];
		if (old.active !== cur.active || old.available !== cur.available || old.total !== cur.total) {
			changes.push(`${old.active}/${old.total} → ${cur.active}/${cur.total} active (${cur.available} free)`);
		}
		if (old.queued !== cur.queued) changes.push(`queued ${old.queued} → ${cur.queued}`);
		if (changes.length > 0) pChanged.push({ id: name, from: old, to: cur, changes });
	}
	for (const name of Object.keys(prev.pools).sort()) {
		if (!Object.hasOwn(curr.pools, name)) pRemoved.push(prev.pools[name]!);
	}

	const hasChanges =
		wfAdded.length > 0 ||
		wfChanged.length > 0 ||
		wfRemoved.length > 0 ||
		mAdded.length > 0 ||
		mChanged.length > 0 ||
		mRemoved.length > 0 ||
		tAdded.length > 0 ||
		tChanged.length > 0 ||
		tRemoved.length > 0 ||
		dAdded.length > 0 ||
		dChanged.length > 0 ||
		dRemoved.length > 0 ||
		pAdded.length > 0 ||
		pChanged.length > 0 ||
		pRemoved.length > 0;

	return {
		hasChanges,
		workflows: { added: wfAdded, changed: wfChanged, removed: wfRemoved },
		members: { added: mAdded, changed: mChanged, removed: mRemoved },
		tasks: { added: tAdded, changed: tChanged, removed: tRemoved },
		departments: { added: dAdded, changed: dChanged, removed: dRemoved },
		pools: { added: pAdded, changed: pChanged, removed: pRemoved },
	};
}

/** Render a compact, human- and model-readable `[CHANGES]` card for `format: "text"`. */
export function formatWfChangesText(diff: WfChangesDiff): string {
	if (!diff.hasChanges) return "[CHANGES] No changes since last check.";

	const sections: string[] = ["[CHANGES]"];
	const counts: string[] = [];

	const wfCount = diff.workflows.added.length + diff.workflows.changed.length + diff.workflows.removed.length;
	if (wfCount > 0) {
		counts.push(`${wfCount} ${wfCount === 1 ? "workflow" : "workflows"}`);
		const lines: string[] = [`Workflows (${wfCount}):`];
		for (const wf of diff.workflows.added) {
			const namePart = wf.name ? ` · ${wf.name}` : "";
			const blockPart = wf.blockedLabel ? ` (${wf.blockedLabel})` : "";
			lines.push(`  + ${wf.id}${namePart}  ${wf.status} (r${wf.round}, ${wf.doneNodes}/${wf.totalNodes} done)${blockPart}`);
		}
		for (const entry of diff.workflows.changed) {
			const namePart = entry.to.name ? ` · ${entry.to.name}` : "";
			lines.push(`  ~ ${entry.id}${namePart}  ${entry.changes.join(" · ")}`);
		}
		for (const rem of diff.workflows.removed) {
			const namePart = rem.from.name ? ` · ${rem.from.name}` : "";
			const endLabel = rem.archivedStatus ? `${rem.archivedStatus} (archived)` : "removed";
			lines.push(`  - ${rem.id}${namePart}  ${rem.from.status} → ${endLabel}`);
		}
		sections.push(lines.join("\n"));
	}

	const mCount = diff.members.added.length + diff.members.changed.length + diff.members.removed.length;
	if (mCount > 0) {
		counts.push(`${mCount} ${mCount === 1 ? "member" : "members"}`);
		const lines: string[] = [`Members (${mCount}):`];
		for (const m of diff.members.added) {
			lines.push(`  + ${m.codename}(${m.name})  ${m.role}${m.department ? `/${m.department}` : ""} · ${memberStateLabel(m)}`);
		}
		for (const entry of diff.members.changed) {
			lines.push(`  ~ ${entry.to.codename}(${entry.to.name})  ${entry.changes.join(" · ")}`);
		}
		for (const m of diff.members.removed) {
			lines.push(`  - ${m.codename}(${m.name})  removed`);
		}
		sections.push(lines.join("\n"));
	}

	const tCount = diff.tasks.added.length + diff.tasks.changed.length + diff.tasks.removed.length;
	if (tCount > 0) {
		counts.push(`${tCount} ${tCount === 1 ? "task" : "tasks"}`);
		const lines: string[] = [`Tasks (${tCount}):`];
		for (const t of diff.tasks.added) {
			lines.push(`  + ${t.taskId}  ${t.state} (${t.target})`);
		}
		for (const entry of diff.tasks.changed) {
			lines.push(`  ~ ${entry.id} (${entry.to.target})  ${entry.changes.join(" · ")}`);
		}
		for (const t of diff.tasks.removed) {
			lines.push(`  - ${t.taskId} (${t.target})  ${t.state} → closed`);
		}
		sections.push(lines.join("\n"));
	}

	const dCount = diff.departments.added.length + diff.departments.changed.length + diff.departments.removed.length;
	if (dCount > 0) {
		counts.push(`${dCount} ${dCount === 1 ? "dept" : "depts"}`);
		const lines: string[] = [`Departments (${dCount}):`];
		for (const d of diff.departments.added) {
			lines.push(`  + ${d.name}  manager=${d.manager ?? "vacant"} · ${d.readyOutputs} ready`);
		}
		for (const entry of diff.departments.changed) {
			lines.push(`  ~ ${entry.id}  ${entry.changes.join(" · ")}`);
		}
		for (const d of diff.departments.removed) {
			lines.push(`  - ${d.name}  removed`);
		}
		sections.push(lines.join("\n"));
	}

	const pCount = diff.pools.added.length + diff.pools.changed.length + diff.pools.removed.length;
	if (pCount > 0) {
		counts.push(`${pCount} ${pCount === 1 ? "pool" : "pools"}`);
		const lines: string[] = [`Pools (${pCount}):`];
		for (const p of diff.pools.added) {
			lines.push(`  + ${p.name}  ${p.active}/${p.total} active, ${p.queued} queued`);
		}
		for (const entry of diff.pools.changed) {
			lines.push(`  ~ ${entry.id}  ${entry.changes.join(" · ")}`);
		}
		for (const p of diff.pools.removed) {
			lines.push(`  - ${p.name}  removed`);
		}
		sections.push(lines.join("\n"));
	}

	sections.push(`Summary: ${counts.join(" · ")} changed`);
	return sections.join("\n");
}

/** Build the structured JSON payload for `get_wf({ section: "changes", format: "json" })`. */
export function buildWfChangesJsonPayload(input: {
	scope: GetWfJsonSnapshot["scope"];
	now: number;
	diff?: WfChangesDiff;
	baselineReset: boolean;
	fullSnapshot?: GetWfJsonSnapshot;
}): GetWfChangesJsonSnapshot {
	if (input.baselineReset || !input.diff) {
		return {
			schemaVersion: 1,
			scope: input.scope,
			section: "changes",
			generatedAt: input.now,
			baselineReset: true,
			hasChanges: false,
			...(input.fullSnapshot ? { snapshot: input.fullSnapshot } : {}),
		};
	}
	const d = input.diff;
	return {
		schemaVersion: 1,
		scope: input.scope,
		section: "changes",
		generatedAt: input.now,
		baselineReset: false,
		hasChanges: d.hasChanges,
		changed: {
			workflows: [
				...d.workflows.added.map((current) => ({ id: current.id, kind: "added" as const, changes: [`created (${current.status})`], current })),
				...d.workflows.changed.map((entry) => ({ id: entry.id, kind: "changed" as const, changes: entry.changes, current: entry.to })),
			],
			members: [
				...d.members.added.map((current) => ({ id: current.name, kind: "added" as const, changes: ["hired"], current })),
				...d.members.changed.map((entry) => ({ id: entry.id, kind: "changed" as const, changes: entry.changes, current: entry.to })),
			],
			tasks: [
				...d.tasks.added.map((current) => ({ id: current.taskId, kind: "added" as const, changes: [`created (${current.state})`], current })),
				...d.tasks.changed.map((entry) => ({ id: entry.id, kind: "changed" as const, changes: entry.changes, current: entry.to })),
			],
			departments: [
				...d.departments.added.map((current) => ({ id: current.name, kind: "added" as const, changes: ["created"], current })),
				...d.departments.changed.map((entry) => ({ id: entry.id, kind: "changed" as const, changes: entry.changes, current: entry.to })),
			],
			pools: [
				...d.pools.added.map((current) => ({ id: current.name, kind: "added" as const, changes: ["created"], current })),
				...d.pools.changed.map((entry) => ({ id: entry.id, kind: "changed" as const, changes: entry.changes, current: entry.to })),
			],
		},
		removed: {
			workflows: d.workflows.removed.map((r) => ({
				id: r.id,
				previousStatus: r.from.status,
				...(r.archivedStatus ? { archivedStatus: r.archivedStatus } : {}),
			})),
			members: d.members.removed.map((m) => ({ id: m.name, role: m.role, department: m.department })),
			tasks: d.tasks.removed.map((t) => ({ id: t.taskId, target: t.target, previousState: t.state })),
			departments: d.departments.removed.map((dept) => ({ id: dept.name })),
			pools: d.pools.removed.map((p) => ({ id: p.name, department: p.department })),
		},
	};
}

/**
 * Summarize semantic state transitions since the actor's previous `get_wf` view into compact, objective
 * decision-dashboard bullet lines (zero prescriptive commentary; returns `undefined` when unchanged).
 */
export function summarizeDecisionChanges(
	prev: WfChangeSnapshot,
	curr: WfChangeSnapshot,
	archivedWorkflowStatuses?: ReadonlyMap<string, "completed" | "cancelled">,
): GetWfJsonDecisionChangesSummary | undefined {
	const diff = diffWfChangeSnapshots(prev, curr, archivedWorkflowStatuses);
	let deliveries = 0;
	let newlyBlocked = 0;
	const workflowsAdded = diff.workflows.added.length;
	const workflowsRemoved = diff.workflows.removed.length;
	let workflowsUpdated = 0;

	for (const wf of diff.workflows.added) {
		if (wf.status === "awaiting_settlement") deliveries += 1;
		else if (wf.status === "blocked") newlyBlocked += 1;
	}
	for (const item of diff.workflows.changed) {
		const fromSt = item.from?.status;
		const toSt = item.to.status;
		if (toSt === "awaiting_settlement" && fromSt !== "awaiting_settlement") {
			deliveries += 1;
		} else if (toSt === "blocked" && fromSt !== "blocked") {
			newlyBlocked += 1;
		} else {
			workflowsUpdated += 1;
		}
	}
	for (const rem of diff.workflows.removed) {
		if (rem.archivedStatus === "completed" && rem.from.status === "running") {
			deliveries += 1;
		}
	}

	for (const t of diff.tasks.added) {
		if (t.state === "pending_review" || t.reportedDone) deliveries += 1;
		else if (t.lastBlockerText) newlyBlocked += 1;
	}
	for (const item of diff.tasks.changed) {
		const fromDone = item.from?.state === "pending_review" || item.from?.reportedDone === true;
		const toDone = item.to.state === "pending_review" || item.to.reportedDone === true;
		if (toDone && !fromDone) deliveries += 1;
		if (item.to.lastBlockerText && !item.from?.lastBlockerText) newlyBlocked += 1;
	}

	let departmentOutputsChanged = 0;
	for (const d of diff.departments.changed) {
		const fromIds = d.from?.readyUnitIds.join(",") ?? "";
		const toIds = d.to.readyUnitIds.join(",");
		if (d.from?.readyOutputs !== d.to.readyOutputs || fromIds !== toIds) {
			departmentOutputsChanged += 1;
		}
	}

	let verificationsCompleted = 0;
	const terminalVer = new Set(["passed", "failed", "timed_out"]);
	const prevVers = prev.verifications ?? {};
	const currVers = curr.verifications ?? {};
	for (const [id, status] of Object.entries(currVers)) {
		if (!Object.hasOwn(currVers, id)) continue;
		const prevSt = Object.hasOwn(prevVers, id) ? prevVers[id] : undefined;
		if (terminalVer.has(status) && (!prevSt || prevSt === "running")) {
			verificationsCompleted += 1;
		}
	}

	const lines: string[] = [];
	if (deliveries > 0) lines.push(`+ ${deliveries} ${deliveries === 1 ? "delivery" : "deliveries"}`);
	if (newlyBlocked > 0) lines.push(`+ ${newlyBlocked} blocked`);
	if (verificationsCompleted > 0) {
		lines.push(`+ ${verificationsCompleted} ${verificationsCompleted === 1 ? "verification" : "verifications"} completed`);
	}
	if (departmentOutputsChanged > 0) {
		lines.push(`~ ${departmentOutputsChanged} ${departmentOutputsChanged === 1 ? "department delivery" : "department deliveries"} updated`);
	}
	if (workflowsAdded > 0) lines.push(`+ ${workflowsAdded} ${workflowsAdded === 1 ? "workflow" : "workflows"} started`);
	if (workflowsUpdated > 0) lines.push(`~ ${workflowsUpdated} ${workflowsUpdated === 1 ? "workflow" : "workflows"} progressed`);
	if (workflowsRemoved > 0) lines.push(`- ${workflowsRemoved} ${workflowsRemoved === 1 ? "workflow" : "workflows"} settled/closed`);

	if (lines.length === 0) return undefined;
	return {
		deliveries,
		newlyBlocked,
		workflowsAdded,
		workflowsRemoved,
		workflowsUpdated,
		departmentOutputsChanged,
		verificationsCompleted,
		lines,
	};
}

/** In-memory per-actor latest-snapshot tracker backing `get_wf({ section: "changes" })`. */
export class WfChangesTracker {
	private readonly baselines = new Map<string, WfChangeSnapshot>();

	get(key: string): WfChangeSnapshot | undefined {
		return this.baselines.get(key);
	}

	set(key: string, snapshot: WfChangeSnapshot): void {
		this.baselines.set(key, snapshot);
	}

	reset(key?: string): void {
		if (key === undefined) {
			this.baselines.clear();
			return;
		}
		this.baselines.delete(key);
	}

	keys(): IterableIterator<string> {
		return this.baselines.keys();
	}
}
