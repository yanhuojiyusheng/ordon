/**
 * Pure DAG task dependency primitives (`dependsOn`): condition validation, cycle detection,
 * intra-batch `key` alias resolution & topological planning, and deterministic evaluation of
 * `delivered` / `accepted` / `merged` gates.
 *
 * Zero non-`node:*` runtime dependencies so both host modules and strip-types rack modules
 * can safely import types and helpers from here.
 */

import type { ContextMode } from "../rack/rack-protocol.js";
import { normalizeWriteScopeList, type WriteScopeEntry } from "./brief.ts";

export const TASK_DEPENDENCY_CONDITIONS = ["delivered", "accepted", "merged"] as const;

export type TaskDependencyCondition = (typeof TASK_DEPENDENCY_CONDITIONS)[number];

export interface TaskDependency {
	taskId: string;
	condition: TaskDependencyCondition;
}

export interface TaskDependencyBlock {
	upstreamTaskId: string;
	condition: TaskDependencyCondition;
	reason: string;
	at: number;
}

/**
 * Dispatch options preserved on disk while a task waits for its `dependsOn` gates to be satisfied,
 * so activation (including after host restart or pause/resume) launches with the exact original contract.
 */
export interface TaskDispatchSpec {
	isolate?: boolean;
	readOnly?: boolean;
	contextMode?: ContextMode;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	sender?: string;
}

export const MAX_TASK_DEPENDENCIES = 16;

const CONDITION_SET = new Set<string>(TASK_DEPENDENCY_CONDITIONS);

export function isTaskDependencyCondition(value: unknown): value is TaskDependencyCondition {
	return typeof value === "string" && CONDITION_SET.has(value);
}

/** Strict normalization used at tool/create_task boundaries (throws descriptive errors on malformed entries). */
export function normalizeTaskDependenciesStrict(raw: unknown): TaskDependency[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!Array.isArray(raw)) {
		throw new Error("dependsOn must be an array of { taskId, condition } objects.");
	}
	if (raw.length === 0) return undefined;
	if (raw.length > MAX_TASK_DEPENDENCIES) {
		throw new Error(`dependsOn cannot declare more than ${MAX_TASK_DEPENDENCIES} dependencies on a single task.`);
	}
	const out: TaskDependency[] = [];
	const seen = new Set<string>();
	for (const [idx, item] of raw.entries()) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error(`dependsOn[${idx}] must be an object with taskId and condition ("delivered" | "accepted" | "merged").`);
		}
		const rec = item as { taskId?: unknown; condition?: unknown };
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId) {
			throw new Error(`dependsOn[${idx}].taskId must be a non-empty string.`);
		}
		if (!isTaskDependencyCondition(rec.condition)) {
			throw new Error(
				`dependsOn[${idx}].condition must be one of ${TASK_DEPENDENCY_CONDITIONS.join(" | ")} (got ${JSON.stringify(rec.condition)}).`,
			);
		}
		const dedupeKey = `${taskId}\0${rec.condition}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		out.push({ taskId, condition: rec.condition });
	}
	return out.length > 0 ? out : undefined;
}

/** Lenient normalization used when reading persisted JSON ledgers/history (ignores malformed entries instead of crashing). */
export function normalizeTaskDependenciesLenient(raw: unknown): TaskDependency[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: TaskDependency[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const rec = item as { taskId?: unknown; condition?: unknown };
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId || !isTaskDependencyCondition(rec.condition)) continue;
		const key = `${taskId}\0${rec.condition}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ taskId, condition: rec.condition });
		if (out.length >= MAX_TASK_DEPENDENCIES) break;
	}
	return out.length > 0 ? out : undefined;
}

export function normalizeDependencyBlockLenient(raw: unknown): TaskDependencyBlock | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const upstreamTaskId = typeof obj.upstreamTaskId === "string" ? obj.upstreamTaskId.trim() : "";
	const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
	const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? obj.at : 0;
	if (!upstreamTaskId || !isTaskDependencyCondition(obj.condition) || !reason) return undefined;
	return { upstreamTaskId, condition: obj.condition, reason, at };
}

export function normalizeDispatchSpecLenient(raw: unknown): TaskDispatchSpec | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const isolate = typeof obj.isolate === "boolean" ? obj.isolate : undefined;
	const readOnly = obj.readOnly === true ? true : undefined;
	const contextMode: ContextMode | undefined =
		obj.contextMode === "continue" || obj.contextMode === "fresh" || obj.contextMode === "distilled"
			? obj.contextMode
			: undefined;
	const files = Array.isArray(obj.files)
		? obj.files.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		: undefined;
	const writeScope = Array.isArray(obj.writeScope) ? normalizeWriteScopeList(obj.writeScope) : undefined;
	const sender = typeof obj.sender === "string" && obj.sender.trim() ? obj.sender.trim() : undefined;
	if (isolate === undefined && !readOnly && !contextMode && !files?.length && !writeScope?.length && !sender) return undefined;
	return {
		...(isolate !== undefined ? { isolate } : {}),
		...(readOnly ? { readOnly: true } : {}),
		...(contextMode ? { contextMode } : {}),
		...(files?.length ? { files } : {}),
		...(writeScope?.length ? { writeScope } : {}),
		...(sender ? { sender } : {}),
	};
}

/**
 * Detect whether adding edge set `newTaskId -> deps` introduces a dependency cycle in `existingTasks`.
 * Returns the cycle path (e.g. `["t-a", "t-b", "t-a"]`) when a cycle exists, or `undefined` if acyclic.
 */
export function detectDependencyCycle(
	newTaskId: string,
	deps: readonly TaskDependency[],
	existingTasks: ReadonlyMap<string, { dependsOn?: readonly TaskDependency[] }>,
): string[] | undefined {
	for (const dep of deps) {
		if (dep.taskId === newTaskId) return [newTaskId, newTaskId];
	}
	const visited = new Set<string>();
	const stack: string[] = [newTaskId];
	const dfs = (current: string): string[] | undefined => {
		const node = existingTasks.get(current);
		const edges = node?.dependsOn;
		if (!edges || edges.length === 0) return undefined;
		for (const edge of edges) {
			if (edge.taskId === newTaskId) {
				return [...stack, edge.taskId];
			}
			if (visited.has(edge.taskId)) continue;
			visited.add(edge.taskId);
			stack.push(edge.taskId);
			const found = dfs(edge.taskId);
			if (found) return found;
			stack.pop();
		}
		return undefined;
	};
	for (const dep of deps) {
		if (visited.has(dep.taskId)) continue;
		visited.add(dep.taskId);
		stack.push(dep.taskId);
		const found = dfs(dep.taskId);
		if (found) return found;
		stack.pop();
	}
	return undefined;
}

export interface BatchDependencyItemLike {
	key?: string;
	dependsOn?: readonly TaskDependency[];
}

/**
 * Validate intra-batch `key` aliases, reject duplicate keys and intra-batch cycles, and return a deterministic
 * topological execution order (preserving input order whenever multiple items are ready).
 */
export function planBatchDependencyOrder<T extends BatchDependencyItemLike>(
	items: readonly T[],
): { order: number[]; keyToIndex: Map<string, number> } {
	const keyToIndex = new Map<string, number>();
	for (const [index, item] of items.entries()) {
		const rawKey = item.key?.trim();
		if (!rawKey) continue;
		if (keyToIndex.has(rawKey)) {
			throw new Error(`create_wf batch has duplicate key "${rawKey}"; every batch key must be unique.`);
		}
		keyToIndex.set(rawKey, index);
	}

	// Build intra-batch adjacency: `upstreamIdx -> downstreamIdx[]` and in-degree per item.
	const inDegree = new Array<number>(items.length).fill(0);
	const dependents: number[][] = Array.from({ length: items.length }, () => []);
	for (const [index, item] of items.entries()) {
		const deps = item.dependsOn;
		if (!deps || deps.length === 0) continue;
		const seenUpstream = new Set<number>();
		for (const dep of deps) {
			const upIdx = keyToIndex.get(dep.taskId.trim());
			if (upIdx === undefined) continue;
			if (upIdx === index) {
				const label = item.key?.trim() || `#${index + 1}`;
				throw new Error(`Refused: circular dependency detected inside batch (${label} -> ${label}).`);
			}
			if (seenUpstream.has(upIdx)) continue;
			seenUpstream.add(upIdx);
			dependents[upIdx]!.push(index);
			inDegree[index] = (inDegree[index] ?? 0) + 1;
		}
	}

	// Stable Kahn topological sort: pick the lowest original index among zero-in-degree nodes.
	const order: number[] = [];
	const ready: number[] = [];
	for (let i = 0; i < items.length; i += 1) {
		if (inDegree[i] === 0) ready.push(i);
	}
	while (ready.length > 0) {
		ready.sort((a, b) => a - b);
		const cur = ready.shift()!;
		order.push(cur);
		for (const next of dependents[cur]!) {
			inDegree[next] = (inDegree[next] ?? 1) - 1;
			if (inDegree[next] === 0) ready.push(next);
		}
	}

	if (order.length < items.length) {
		const stuckLabels = items
			.map((item, idx) => ({ idx, label: item.key?.trim() || `#${idx + 1}` }))
			.filter(({ idx }) => (inDegree[idx] ?? 0) > 0)
			.map(({ label }) => label);
		throw new Error(`Refused: circular dependency detected inside batch (${stuckLabels.join(" <-> ")}).`);
	}
	return { order, keyToIndex };
}

export interface DependencyUpstreamOpenView {
	taskId: string;
	state: "active" | "queued" | "pending_review";
	reportedDone?: boolean;
	metricStatus?: "done" | "unknown" | "failed";
	lastReportText?: string;
	worktreeBranch?: string;
	mergedAt?: number;
	droppedUnmergedAt?: number;
	waitingDependency?: boolean;
	dependencyBlock?: TaskDependencyBlock;
}

export interface DependencyUpstreamHistoryView {
	taskId: string;
	outcome: "done" | "cancelled" | "stopped";
	worktreeBranch?: string;
	mergedAt?: number;
	droppedUnmergedAt?: number;
}

export interface DependencyEvaluationContext {
	openTasks: ReadonlyMap<string, DependencyUpstreamOpenView>;
	historyById: ReadonlyMap<string, DependencyUpstreamHistoryView>;
	hasLiveWorktree: (taskId: string) => boolean;
	now?: number;
}

export type SingleDependencyEval =
	| { status: "satisfied" }
	| { status: "waiting" }
	| { status: "blocked"; reason: string };

export type TaskDependenciesEval =
	| { status: "satisfied" }
	| { status: "waiting"; unmet: TaskDependency[] }
	| { status: "blocked"; block: TaskDependencyBlock; unmet: TaskDependency[] };

function isOpenUpstreamFailed(task: DependencyUpstreamOpenView): boolean {
	return (
		task.state === "pending_review" &&
		(task.metricStatus === "failed" ||
			(task.reportedDone !== true && Boolean(task.lastReportText && /^Failed:/i.test(task.lastReportText.trim()))))
	);
}

/** Evaluate a single dependency edge against the current open ledger, closed history, and live worktree registry. */
export function evaluateDependency(
	dep: TaskDependency,
	ctx: DependencyEvaluationContext,
): SingleDependencyEval {
	const open = ctx.openTasks.get(dep.taskId);
	if (open) {
		if (open.waitingDependency && open.dependencyBlock) {
			return {
				status: "blocked",
				reason: `upstream ${dep.taskId} is blocked (${open.dependencyBlock.reason})`,
			};
		}
		if (dep.condition === "merged") {
			if (open.mergedAt !== undefined) return { status: "satisfied" };
			if (open.droppedUnmergedAt !== undefined) {
				return { status: "blocked", reason: `upstream ${dep.taskId} worktree was dropped without merging` };
			}
			if (isOpenUpstreamFailed(open)) {
				return { status: "blocked", reason: `upstream ${dep.taskId} failed` };
			}
			return { status: "waiting" };
		}
		if (dep.condition === "accepted") {
			if (isOpenUpstreamFailed(open)) {
				return { status: "blocked", reason: `upstream ${dep.taskId} failed` };
			}
			return { status: "waiting" };
		}
		// `delivered`
		if (isOpenUpstreamFailed(open)) {
			return { status: "blocked", reason: `upstream ${dep.taskId} failed` };
		}
		if (open.state === "pending_review" && open.reportedDone === true) {
			return { status: "satisfied" };
		}
		return { status: "waiting" };
	}

	const hist = ctx.historyById.get(dep.taskId);
	if (hist) {
		if (hist.outcome !== "done") {
			return { status: "blocked", reason: `upstream ${dep.taskId} was ${hist.outcome}` };
		}
		if (dep.condition === "delivered" || dep.condition === "accepted") {
			return { status: "satisfied" };
		}
		// `merged` on a closed `outcome: "done"` task
		if (hist.mergedAt !== undefined) return { status: "satisfied" };
		if (hist.droppedUnmergedAt !== undefined) {
			return { status: "blocked", reason: `upstream ${dep.taskId} worktree was dropped without merging` };
		}
		if (ctx.hasLiveWorktree(dep.taskId)) {
			// Task was accepted without merging yet; keep waiting until `worktree merge` lands or drops it.
			return { status: "waiting" };
		}
		if (!hist.worktreeBranch) {
			// Non-isolated / read-only task settled cleanly on the target branch: `accepted` satisfies `merged`.
			return { status: "satisfied" };
		}
		return { status: "blocked", reason: `upstream ${dep.taskId} closed without merging its worktree` };
	}

	return { status: "blocked", reason: `upstream ${dep.taskId} no longer exists` };
}

/** Evaluate all dependencies of a task; any blocked upstream blocks the task, otherwise any waiting edge keeps it queued. */
export function evaluateTaskDependencies(
	deps: readonly TaskDependency[] | undefined,
	ctx: DependencyEvaluationContext,
): TaskDependenciesEval {
	if (!deps || deps.length === 0) return { status: "satisfied" };
	const now = ctx.now ?? Date.now();
	const unmet: TaskDependency[] = [];
	let firstBlock: TaskDependencyBlock | undefined;
	for (const dep of deps) {
		const res = evaluateDependency(dep, ctx);
		if (res.status === "satisfied") continue;
		unmet.push(dep);
		if (res.status === "blocked" && !firstBlock) {
			firstBlock = {
				upstreamTaskId: dep.taskId,
				condition: dep.condition,
				reason: res.reason,
				at: now,
			};
		}
	}
	if (firstBlock) return { status: "blocked", block: firstBlock, unmet };
	if (unmet.length > 0) return { status: "waiting", unmet };
	return { status: "satisfied" };
}

/** True when `deps` declares a `merged` dependency on `upstreamTaskId` (used to suppress false concurrent writeScope overlap warnings). */
export function hasMergedDependencyOn(deps: readonly TaskDependency[] | undefined, upstreamTaskId: string): boolean {
	if (!deps || deps.length === 0) return false;
	return deps.some((dep) => dep.taskId === upstreamTaskId && dep.condition === "merged");
}

export function formatDependencyEdge(dep: TaskDependency): string {
	return `${dep.taskId} ${dep.condition}`;
}

export function formatDependencySummary(deps: readonly TaskDependency[]): string {
	return deps.map(formatDependencyEdge).join(", ");
}
