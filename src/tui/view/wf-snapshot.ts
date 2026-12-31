/**
 * Normalize the live workflow ledger (`workflows.json`) and archived records (`workflow-history.jsonl`) into the
 * view-only `ViewWorkflow` shape consumed by the `k` pane Workflows graph. Pure: reads nothing from disk.
 *
 * - executor ids become codenames; `run` nodes show `$ first command`; cross-workflow upstream refs become
 *   `external` nodes so their edges still have both endpoints;
 * - every free-text field passes through M13 `redactCommandSecrets` again (defence in depth);
 * - ordering: live running → blocked → awaiting settlement (newest first within each), then archived newest first.
 */

import type { MemberStatus, Team } from "../../team/types.js";
import type { WriteScopeEntry } from "../../workflow/brief.js";
import type { GateQueueEntryInfo } from "../../workflow/gate-queue.js";
import {
	effectiveEdgeMax,
	effectiveEdgeProgress,
	type GraphArchivedTopology,
	type GraphRoundNodeSummary,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "../../workflow/graph-model.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import { serializeArchivedWorkflowDefinition, serializeLiveWorkflowDefinition } from "../../workflow/wf-snapshot.js";
import type { ViewTaskItem, ViewWfEdge, ViewWfGateResult, ViewWfNode, ViewWorkflow } from "./types.js";

/** Raw workflow inputs handed over by the runtime adapter. */
export interface RawWorkflows {
	live: readonly GraphWorkflowRecord[];
	history: readonly GraphWorkflowHistoryRecord[];
}

/** Archived workflows kept in the view (newest first, aligned with disk `MAX_WORKFLOW_HISTORY_ENTRIES = 2000`). */
export const WF_HISTORY_LIMIT = 2_000;

const LIVE_RANK: Record<string, number> = { running: 0, blocked: 1, awaiting_settlement: 2 };

const flat = (text: string | undefined): string | undefined => {
	if (!text) return undefined;
	const clean = redactCommandSecrets(text).replace(/\s+/g, " ").trim();
	return clean || undefined;
};

function scopeText(entry: WriteScopeEntry): string {
	if (typeof entry === "string") return entry;
	return entry.file ?? entry.dir ?? entry.path ?? "";
}

function runLabel(run: readonly string[] | undefined): string {
	const first = flat(run?.[0]) ?? "";
	const more = (run?.length ?? 0) > 1 ? ` (+${(run?.length ?? 1) - 1})` : "";
	return `$ ${first}${more}`;
}

function joinLabel(
	join: "all" | "any" | "settle" | number | undefined,
	cancelRest: boolean | undefined,
	onFail: "collect" | "cancel" | "drain" | undefined,
): string {
	const policy =
		join === "any"
			? "any"
			: join === "settle"
				? "settle"
				: typeof join === "number"
					? `quorum ${join}`
					: "all";
	const suffix = onFail === "drain" ? " · drain" : cancelRest || onFail === "cancel" ? " · fast" : "";
	return `⋈ ${policy}${suffix}`;
}

interface Labeler {
	codename(id: string | undefined): string | undefined;
	role(id: string | undefined): string | undefined;
	poolOf(
		target: string | undefined,
		assignedMember: string | undefined,
		nodeId: string,
		poolRoutes?: Readonly<Record<string, string>>,
	): { name: string; role?: string } | undefined;
}

type WorkflowTeamView = Pick<Team, "members"> & { pools?: Team["pools"] };

function makeLabeler(team: WorkflowTeamView): Labeler {
	const poolsByExact = new Map<string, NonNullable<Team["pools"]>[number]>();
	const poolsByLower = new Map<string, NonNullable<Team["pools"]>[number]>();
	for (const pool of team.pools ?? []) {
		poolsByExact.set(pool.name, pool);
		poolsByLower.set(pool.name.toLowerCase(), pool);
	}
	const findPool = (name: string) => poolsByExact.get(name) ?? poolsByLower.get(name.toLowerCase());
	return {
		codename: (id) => (id ? (id === "boss" ? "boss" : team.members[id]?.codename || id) : undefined),
		role: (id) => (id && id !== "boss" ? team.members[id]?.role : undefined),
		poolOf: (target, assignedMember, nodeId, poolRoutes) => {
			if (!target) return undefined;
			const trimmed = target.trim();
			if (!trimmed) return undefined;
			if (trimmed.toLowerCase().startsWith("pool:")) {
				const rawName = trimmed.slice(5).trim();
				if (!rawName) return undefined;
				const matched = findPool(rawName);
				return { name: matched?.name ?? rawName, ...(matched?.role ? { role: matched.role } : {}) };
			}
			const matched = findPool(trimmed);
			if (matched && (!team.members[trimmed] || (assignedMember !== undefined && assignedMember !== trimmed))) {
				return { name: matched.name, ...(matched.role ? { role: matched.role } : {}) };
			}
			if (poolRoutes && (Object.hasOwn(poolRoutes, trimmed) || Object.hasOwn(poolRoutes, `${trimmed}:${nodeId}`))) {
				return { name: trimmed };
			}
			if (assignedMember && assignedMember !== trimmed && !team.members[trimmed]) {
				return { name: trimmed };
			}
			return undefined;
		},
	};
}

function withExternalNodes(nodes: ViewWfNode[], edges: ViewWfEdge[]): ViewWfNode[] {
	const known = new Set(nodes.map((n) => n.id));
	const extra: ViewWfNode[] = [];
	for (const e of edges) {
		if (known.has(e.from)) continue;
		known.add(e.from);
		extra.push({ id: e.from, kind: "external", state: "external", label: e.from, activations: 0 });
	}
	return [...extra, ...nodes];
}

interface TaskTimingInfo {
	startedAt: number;
	createdAt: number;
	waitingPool?: boolean;
}

type MemberWaitView = Pick<MemberStatus, "state" | "waitStartedAt">;

function liveWorkflow(
	wf: GraphWorkflowRecord,
	L: Labeler,
	taskTimings: ReadonlyMap<string, TaskTimingInfo>,
	gateStates?: ReadonlyMap<string, GateQueueEntryInfo>,
	memberStatuses?: ReadonlyMap<string, MemberWaitView>,
): ViewWorkflow {
	const entry = new Set(wf.entryNodes);
	const output = new Set(wf.outputNodes);
	const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
	const pendingEdgeIds = new Set<string>();
	const pendingFromByTarget = new Map<string, string[]>();
	if (wf.pendingLoopReentries) {
		for (const [targetId, bucket] of Object.entries(wf.pendingLoopReentries)) {
			if (!Object.hasOwn(wf.pendingLoopReentries, targetId) || !bucket) continue;
			const froms: string[] = [];
			for (const entryItem of bucket.entries) {
				pendingEdgeIds.add(entryItem.edgeId);
				if (!froms.includes(entryItem.fromNodeId)) froms.push(entryItem.fromNodeId);
			}
			if (froms.length > 0) pendingFromByTarget.set(targetId, froms);
		}
	}
	const edges: ViewWfEdge[] = wf.edges.map((e) => {
		const st = wf.edgeStates[e.id];
		const prog = effectiveEdgeProgress(wf, e);
		return {
			id: e.id,
			from: e.from,
			to: e.to,
			when: e.when,
			back: e.back,
			...(prog.max !== undefined ? { max: prog.max } : {}),
			...(e.ref ? { ref: flat(e.ref) } : {}),
			token: st?.token ?? "none",
			runs: prog.runs,
			...(pendingEdgeIds.has(e.id) ? { pendingReentry: true } : {}),
		};
	});
	const nodes: ViewWfNode[] = [];
	for (const id of wf.nodeOrder) {
		const n = wf.nodes[id];
		if (!n) continue;
		const poolInfo = n.kind === "agent" ? L.poolOf(n.target, n.assignedMember, id, wf.poolRoutes) : undefined;
		const executor = n.assignedMember ?? n.target;
		const concreteExecutor =
			n.kind === "agent"
				? n.assignedMember ?? (!poolInfo && n.target ? n.target : undefined)
				: undefined;
		const taskTiming = n.taskId ? taskTimings.get(n.taskId) : undefined;
		const poolQueued = Boolean(poolInfo && n.state === "running" && !n.assignedMember && taskTiming?.waitingPool);
		const started = poolQueued ? undefined : taskTiming?.startedAt;
		const gateInfo = n.kind === "run" && n.state === "running" ? gateStates?.get(`wf:${wf.id}:${id}`) : undefined;
		const gateQueued = gateInfo?.status === "queued";
		const runStartedAt = n.kind === "run" && n.state === "running" && !gateQueued ? (gateInfo?.sinceAt ?? n.updatedAt) : undefined;
		const effectiveStartedAt = n.kind === "run" ? runStartedAt : started;
		const memberStatus =
			n.kind === "agent" && n.state === "running" && concreteExecutor ? memberStatuses?.get(concreteExecutor) : undefined;
		const memberWaiting = memberStatus?.state === "waiting";
		const memberWaitSince = memberWaiting ? memberStatus?.waitStartedAt : undefined;
		const agentLabel = poolInfo
			? n.assignedMember
				? (L.codename(n.assignedMember) ?? n.assignedMember)
				: poolInfo.name
			: (L.codename(executor) ?? "?");
		const resolvedRole = L.role(concreteExecutor) ?? poolInfo?.role;
		const viaList = n.enteredViaEdges?.length
			? n.enteredViaEdges.map((eid) => edgeById.get(eid)?.from).filter((s): s is string => Boolean(s))
			: [];
		const via = viaList.length > 1 ? viaList.join(" + ") : (n.enteredVia ? edgeById.get(n.enteredVia)?.from : undefined);
		const pendingFrom = pendingFromByTarget.get(id);
		const handingOffTo = n.pendingHandoff?.toTarget
			? (() => {
					const destPool = L.poolOf(n.pendingHandoff.toTarget, undefined, id, wf.poolRoutes);
					return destPool ? `pool:${destPool.name}` : (L.codename(n.pendingHandoff.toTarget) ?? n.pendingHandoff.toTarget);
				})()
			: undefined;
		const attempts = n.attempts?.length
			? n.attempts.map((a) => {
					const destPool = !a.executor ? L.poolOf(a.boundTarget, undefined, id, wf.poolRoutes) : undefined;
					const who = a.executor
						? (L.codename(a.executor) ?? a.executor)
						: destPool
							? `pool:${destPool.name}`
							: (L.codename(a.boundTarget) ?? a.boundTarget);
					return {
						attempt: a.attempt,
						bindingVersion: a.bindingVersion,
						executorLabel: who,
						status: a.status,
						...(a.verdict ? { verdict: a.verdict } : {}),
					};
				})
			: undefined;
		const scope = n.writeScope?.map(scopeText).filter(Boolean);
		const gateResults: ViewWfGateResult[] | undefined = n.gateResults?.length
			? n.gateResults.map((r) => ({
					command: redactCommandSecrets(r.command),
					ok: r.ok,
					...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
					durationMs: r.durationMs,
					...(r.summary?.length ? { summary: r.summary.map((s) => ({ name: s.name, status: s.status })) } : {}),
					...(r.errorSnippet ? { errorSnippet: redactCommandSecrets(r.errorSnippet) } : {}),
					...(r.logPath ? { logPath: r.logPath } : {}),
					...(r.cached ? { cached: true } : {}),
					...(r.cachedFrom ? { cachedFrom: r.cachedFrom } : {}),
					...(r.cachedAt !== undefined ? { cachedAt: r.cachedAt } : {}),
				}))
			: undefined;
		nodes.push({
			id,
			kind: n.kind,
			state: n.state,
			label: n.kind === "run" ? runLabel(n.run) : n.kind === "join" ? joinLabel(n.join, n.cancelRest, n.onFail) : agentLabel,
			...(n.target ? { target: n.target, targetLabel: poolInfo ? poolInfo.name : L.codename(executor) } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			...(n.bindingVersion && n.bindingVersion > 1 ? { bindingVersion: n.bindingVersion } : {}),
			...(handingOffTo ? { handingOffTo } : {}),
			...(attempts ? { attempts } : {}),
			...(poolInfo ? { pool: poolInfo.name } : {}),
			...(poolQueued ? { poolQueued: true, poolQueuedAt: taskTiming?.createdAt ?? n.updatedAt } : {}),
			...(concreteExecutor ? { executor: concreteExecutor } : {}),
			...(resolvedRole ? { role: resolvedRole } : {}),
			...(flat(n.title) ? { title: flat(n.title) } : {}),
			...(flat(n.goal) ? { goal: flat(n.goal) } : {}),
			...(n.readOnly ? { readOnly: true } : {}),
			...(n.run?.length ? { run: n.run.map((c) => redactCommandSecrets(c)) } : {}),
			...(gateResults ? { gateResults } : {}),
			...(scope?.length ? { writeScope: scope } : {}),
			...(n.verdict ? { verdict: n.verdict } : {}),
			activations: n.activations,
			...(n.taskId ? { taskId: n.taskId } : {}),
			...(flat(n.outputSummary) ? { outputSummary: flat(n.outputSummary) } : {}),
			...(flat(n.blockReason) ? { blockReason: flat(n.blockReason) } : {}),
			...(via ? { enteredVia: via } : {}),
			...(n.enteredVia ? { enteredViaEdgeId: n.enteredVia } : {}),
			...(n.enteredViaEdges?.length ? { enteredViaEdgeIds: [...n.enteredViaEdges] } : {}),
			...(pendingFrom?.length ? { pendingReentryFrom: pendingFrom } : {}),
			...(effectiveStartedAt !== undefined && n.state === "running" ? { startedAt: effectiveStartedAt } : {}),
			...(memberWaiting ? { memberWaiting: true, ...(memberWaitSince !== undefined ? { memberWaitSince } : {}) } : {}),
			...(gateQueued ? { gateQueuePos: gateInfo.position ?? 1, gateQueuedAt: gateInfo.sinceAt } : {}),
			updatedAt: n.updatedAt,
			...(entry.has(id) ? { isEntry: true } : {}),
			...(output.has(id) ? { isOutput: true } : {}),
		});
	}
	return {
		id: wf.id,
		...(flat(wf.name) ? { name: flat(wf.name) } : {}),
		owner: wf.owner,
		ownerLabel: L.codename(wf.owner) ?? wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentWfId ? { parentWfId: wf.parentWfId } : {}),
		status: wf.status,
		live: true,
		round: wf.round,
		reworkCount: wf.reworkCount,
		contributors: wf.contributors.map((c) => L.codename(c) ?? c),
		...(wf.worktreeId ? { worktreeId: wf.worktreeId } : {}),
		nodes: withExternalNodes(nodes, edges),
		edges,
		hasTopology: true,
		definition: serializeLiveWorkflowDefinition(wf).definition,
		createdAt: wf.createdAt,
		updatedAt: wf.updatedAt,
	};
}

function archivedWorkflow(rec: GraphWorkflowHistoryRecord, L: Labeler): ViewWorkflow {
	const topo: GraphArchivedTopology | undefined = rec.topology;
	const entry = new Set(topo?.entryNodes ?? []);
	const output = new Set(topo?.outputNodes ?? []);
	const edges: ViewWfEdge[] = (topo?.edges ?? []).map((e) => {
		const effMax = effectiveEdgeMax(e, e.extraMax ? { extraMax: e.extraMax } : undefined);
		return {
			from: e.from,
			to: e.to,
			when: e.when,
			back: e.back,
			...(effMax !== undefined ? { max: effMax } : {}),
			...(e.ref ? { ref: flat(e.ref) } : {}),
			token: e.token ?? "none",
			runs: e.runs ?? 0,
		};
	});
	const nodes: ViewWfNode[] = rec.nodeSummary.map((n: GraphRoundNodeSummary) => {
		const desc = topo?.nodes[n.id];
		const poolInfo = n.kind === "agent" ? L.poolOf(desc?.target, n.assignedMember, n.id) : undefined;
		const executor = n.assignedMember ?? desc?.target;
		const concreteExecutor =
			n.kind === "agent"
				? n.assignedMember ?? (!poolInfo && desc?.target ? desc.target : undefined)
				: undefined;
		const agentLabel = poolInfo
			? n.assignedMember
				? (L.codename(n.assignedMember) ?? n.assignedMember)
				: poolInfo.name
			: (L.codename(executor) ?? "?");
		const resolvedRole = L.role(concreteExecutor) ?? poolInfo?.role;
		// The archived topology persists the static node descriptor (`goal`, `writeScope` shorthand strings, ...), so the archived
		// node must carry the same fields the live node does: dropping them blanked the goal and write scope in the k-pane/detail view.
		const scope = desc?.writeScope?.map((s) => s.trim()).filter(Boolean);
		const attempts = n.attempts?.length
			? n.attempts.map((a) => {
					const destPool = !a.executor ? L.poolOf(a.boundTarget, undefined, n.id) : undefined;
					const who = a.executor
						? (L.codename(a.executor) ?? a.executor)
						: destPool
							? `pool:${destPool.name}`
							: (L.codename(a.boundTarget) ?? a.boundTarget);
					return {
						attempt: a.attempt,
						bindingVersion: a.bindingVersion,
						executorLabel: who,
						status: a.status,
						...(a.verdict ? { verdict: a.verdict } : {}),
					};
				})
			: undefined;
		return {
			id: n.id,
			kind: n.kind,
			state: n.state,
			label: n.kind === "run" ? runLabel(desc?.run) : n.kind === "join" ? joinLabel(desc?.join, desc?.cancelRest, desc?.onFail) : agentLabel,
			...(desc?.target ? { target: desc.target, targetLabel: poolInfo ? poolInfo.name : L.codename(executor) } : {}),
			...(desc?.join !== undefined ? { join: desc.join } : {}),
			...(desc?.cancelRest ? { cancelRest: true } : {}),
			...(desc?.onFail ? { onFail: desc.onFail } : {}),
			...(n.bindingVersion && n.bindingVersion > 1 ? { bindingVersion: n.bindingVersion } : {}),
			...(attempts ? { attempts } : {}),
			...(poolInfo ? { pool: poolInfo.name } : {}),
			...(concreteExecutor ? { executor: concreteExecutor } : {}),
			...(resolvedRole ? { role: resolvedRole } : {}),
			...(flat(desc?.title) ? { title: flat(desc?.title) } : {}),
			...(flat(desc?.goal) ? { goal: flat(desc?.goal) } : {}),
			...(desc?.readOnly ? { readOnly: true } : {}),
			...(desc?.run?.length ? { run: desc.run.map((c) => redactCommandSecrets(c)) } : {}),
			...(scope?.length ? { writeScope: scope } : {}),
			...(n.verdict ? { verdict: n.verdict } : {}),
			activations: n.activations,
			...(n.taskId ? { taskId: n.taskId } : {}),
			...(flat(n.outputSummary) ? { outputSummary: flat(n.outputSummary) } : {}),
			...(entry.has(n.id) ? { isEntry: true } : {}),
			...(output.has(n.id) ? { isOutput: true } : {}),
		};
	});
	return {
		id: rec.id,
		...(flat(rec.name) ? { name: flat(rec.name) } : {}),
		owner: rec.owner,
		ownerLabel: L.codename(rec.owner) ?? rec.owner,
		ownerDepartment: rec.ownerDepartment,
		...(rec.parentWfId ? { parentWfId: rec.parentWfId } : {}),
		status: rec.status,
		live: false,
		round: rec.round,
		reworkCount: rec.reworkCount,
		contributors: rec.contributors.map((c) => L.codename(c) ?? c),
		...(rec.worktreeId ? { worktreeId: rec.worktreeId } : {}),
		nodes: withExternalNodes(nodes, edges),
		edges,
		hasTopology: Boolean(topo),
		definition: serializeArchivedWorkflowDefinition(rec).definition,
		createdAt: rec.createdAt,
		updatedAt: rec.finishedAt,
		...(flat(rec.reason) ? { reason: flat(rec.reason) } : {}),
	};
}

interface CachedArchivedWorkflow {
	labelsStamp: string;
	view: ViewWorkflow;
}

interface CachedViewWorkflows {
	history: readonly GraphWorkflowHistoryRecord[];
	liveLen: number;
	historyLen: number;
	labelsStamp: string;
	startedStamp: string;
	gateStamp: string;
	memberWaitingStamp: string;
	result: ViewWorkflow[];
}

const archivedWorkflowCache = new WeakMap<GraphWorkflowHistoryRecord, CachedArchivedWorkflow>();
const viewWorkflowsCache = new WeakMap<readonly GraphWorkflowRecord[], CachedViewWorkflows>();

function memberLabelsStamp(team: WorkflowTeamView): string {
	let out = "";
	for (const id of Object.keys(team.members)) {
		const m = team.members[id];
		if (m) out += `${id}=${m.codename}|${m.role}\0`;
	}
	for (const pool of team.pools ?? []) {
		out += `pool:${pool.name}=${pool.role}|${pool.members.length}\0`;
	}
	return out;
}

function runningTaskStartsStamp(
	live: readonly GraphWorkflowRecord[],
	taskTimings: ReadonlyMap<string, TaskTimingInfo>,
): string {
	if (live.length === 0) return "";
	let out = "";
	for (const wf of live) {
		for (const id of wf.nodeOrder) {
			const n = wf.nodes[id];
			if (n && n.state === "running" && n.taskId) {
				const info = taskTimings.get(n.taskId);
				out += `${wf.id}/${id}:${n.taskId}=${info?.startedAt ?? ""}|${info?.waitingPool ? 1 : 0}|${info?.createdAt ?? ""}\0`;
			}
		}
	}
	return out;
}

function runningGateStatesStamp(
	live: readonly GraphWorkflowRecord[],
	gateStates?: ReadonlyMap<string, GateQueueEntryInfo>,
): string {
	if (live.length === 0 || !gateStates || gateStates.size === 0) return "";
	let out = "";
	for (const wf of live) {
		for (const id of wf.nodeOrder) {
			const n = wf.nodes[id];
			if (!n || n.kind !== "run" || n.state !== "running") continue;
			const info = gateStates.get(`wf:${wf.id}:${id}`);
			if (info) out += `${wf.id}/${id}:${info.status}#${info.position ?? 0}@${info.sinceAt}\0`;
		}
	}
	return out;
}

function runningMemberWaitingStamp(
	live: readonly GraphWorkflowRecord[],
	memberStatuses?: ReadonlyMap<string, MemberWaitView>,
): string {
	if (live.length === 0 || !memberStatuses || memberStatuses.size === 0) return "";
	let out = "";
	for (const wf of live) {
		for (const id of wf.nodeOrder) {
			const n = wf.nodes[id];
			if (!n || n.kind !== "agent" || n.state !== "running") continue;
			const who = n.assignedMember ?? n.target;
			if (!who) continue;
			const st = memberStatuses.get(who);
			if (st?.state === "waiting") out += `${wf.id}/${id}:${who}@${st.waitStartedAt ?? ""}\0`;
		}
	}
	return out;
}

function cachedArchivedWorkflow(rec: GraphWorkflowHistoryRecord, L: Labeler, labelsStamp: string): ViewWorkflow {
	const hit = archivedWorkflowCache.get(rec);
	if (hit && hit.labelsStamp === labelsStamp) return hit.view;
	const view = archivedWorkflow(rec, L);
	archivedWorkflowCache.set(rec, { labelsStamp, view });
	return view;
}

/** Build the ordered `ViewSnapshot.workflows` list (memoized across unchanged frames). */
export function buildViewWorkflows(
	raw: RawWorkflows,
	team: WorkflowTeamView,
	tasks: readonly Pick<ViewTaskItem, "taskId" | "startedAt" | "createdAt" | "waitingPool" | "poolName">[],
	gateStates?: ReadonlyMap<string, GateQueueEntryInfo>,
	memberStatuses?: ReadonlyMap<string, MemberWaitView>,
): ViewWorkflow[] {
	const labelsStamp = memberLabelsStamp(team);
	const taskTimings = new Map<string, TaskTimingInfo>();
	if (raw.live.length > 0) {
		for (const t of tasks) {
			taskTimings.set(t.taskId, {
				startedAt: t.startedAt ?? t.createdAt,
				createdAt: t.createdAt,
				...(t.waitingPool ? { waitingPool: true } : {}),
			});
		}
	}
	const startedStamp = runningTaskStartsStamp(raw.live, taskTimings);
	const gateStamp = runningGateStatesStamp(raw.live, gateStates);
	const memberWaitingStamp = runningMemberWaitingStamp(raw.live, memberStatuses);
	const cached = viewWorkflowsCache.get(raw.live);
	if (
		cached &&
		cached.history === raw.history &&
		cached.liveLen === raw.live.length &&
		cached.historyLen === raw.history.length &&
		cached.labelsStamp === labelsStamp &&
		cached.startedStamp === startedStamp &&
		cached.gateStamp === gateStamp &&
		cached.memberWaitingStamp === memberWaitingStamp
	) {
		return cached.result;
	}
	const L = makeLabeler(team);
	const live = raw.live
		.map((wf) => liveWorkflow(wf, L, taskTimings, gateStates, memberStatuses))
		.sort((a, b) => (LIVE_RANK[a.status] ?? 3) - (LIVE_RANK[b.status] ?? 3) || b.updatedAt - a.updatedAt);
	const liveIds = new Set(live.map((w) => w.id));
	const seen = new Set<string>();
	const archived: ViewWorkflow[] = [];
	for (let i = raw.history.length - 1; i >= 0 && archived.length < WF_HISTORY_LIMIT; i -= 1) {
		const rec = raw.history[i]!;
		if (liveIds.has(rec.id) || seen.has(rec.id)) continue;
		seen.add(rec.id);
		archived.push(cachedArchivedWorkflow(rec, L, labelsStamp));
	}
	archived.sort((a, b) => b.updatedAt - a.updatedAt);
	const result = [...live, ...archived];
	viewWorkflowsCache.set(raw.live, {
		history: raw.history,
		liveLen: raw.live.length,
		historyLen: raw.history.length,
		labelsStamp,
		startedStamp,
		gateStamp,
		memberWaitingStamp,
		result,
	});
	return result;
}

/** Nodes that count towards progress (external upstream refs excluded). */
export function wfProgress(wf: Pick<ViewWorkflow, "nodes">): { done: number; total: number } {
	let done = 0;
	let total = 0;
	for (const n of wf.nodes) {
		if (n.kind === "external") continue;
		total += 1;
		if (n.state !== "waiting" && n.state !== "running" && n.state !== "blocked") done += 1;
	}
	return { done, total };
}
