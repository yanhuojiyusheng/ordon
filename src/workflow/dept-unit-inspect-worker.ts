/**
 * Worker-thread runner for Host department delivery-unit Git probes (`inspectDepartmentDeliveryUnits`).
 *
 * Strip-types safe: depends only on `node:worker_threads`, `./dept-unit-inspect.ts`, and type imports,
 * keeping synchronous `git merge-tree` / `commit-tree` / `log` subprocesses off the foreground TUI
 * event loop during Boss `get_wf`, `worktree show/snapshot/merge`, `finish_wf`, and manager `member_rpc`.
 */

import { isMainThread, parentPort } from "node:worker_threads";
import {
	computeDepartmentInspectCacheEntry,
	type PrimedDepartmentInspectEntry,
} from "./dept-unit-inspect.ts";
import type { GraphWorkflowHistoryRecord } from "./graph-model.ts";
import type { WorktreeRecord } from "./worktree.ts";

export interface SlimWfHistoryEntry {
	id: string;
	name?: string;
	contributors: string[];
	edges?: Array<{ from: string; to: string }>;
}

export interface DeptInspectWorkerJob {
	targetDir: string;
	deptRecord: Pick<WorktreeRecord, "taskId" | "path" | "branch" | "landings">;
	departmentName: string;
	skipDependencyProbe?: boolean;
}

export interface DeptInspectWorkerRequest {
	wfHistoryKey: string;
	wfHistoryStamp: string;
	/** Included only when `(wfHistoryKey, wfHistoryStamp)` changed or after worker spawn/recycle. */
	wfHistoryEntries?: readonly SlimWfHistoryEntry[];
	jobs: readonly DeptInspectWorkerJob[];
}

export interface DeptInspectWorkerResult {
	entries: PrimedDepartmentInspectEntry[];
	missingHistoryStamp?: boolean;
}

interface WorkerMessageIn {
	id: number;
	request: DeptInspectWorkerRequest;
}

type WorkerMessageOut =
	| { id: number; ok: true; result: DeptInspectWorkerResult }
	| { id: number; ok: false; error: string };

const MAX_WORKER_HISTORY_CACHES = 16;
const workerHistoryCache = new Map<
	string,
	{ stamp: string; map: Map<string, GraphWorkflowHistoryRecord> }
>();

function materializeSlimHistoryMap(entries: readonly SlimWfHistoryEntry[]): Map<string, GraphWorkflowHistoryRecord> {
	const map = new Map<string, GraphWorkflowHistoryRecord>();
	for (const item of entries) {
		const record = {
			id: item.id,
			...(item.name !== undefined ? { name: item.name } : {}),
			contributors: [...item.contributors],
			...(item.edges ? { topology: { edges: item.edges.map((e) => ({ from: e.from, to: e.to })) } } : {}),
		} as unknown as GraphWorkflowHistoryRecord;
		map.set(item.id, record);
	}
	return map;
}

function resolveWorkerHistoryMap(
	request: DeptInspectWorkerRequest,
): Map<string, GraphWorkflowHistoryRecord> | undefined {
	if (request.wfHistoryEntries !== undefined) {
		const map = materializeSlimHistoryMap(request.wfHistoryEntries);
		if (workerHistoryCache.size >= MAX_WORKER_HISTORY_CACHES && !workerHistoryCache.has(request.wfHistoryKey)) {
			const oldest = workerHistoryCache.keys().next().value;
			if (oldest !== undefined) workerHistoryCache.delete(oldest);
		}
		workerHistoryCache.set(request.wfHistoryKey, { stamp: request.wfHistoryStamp, map });
		return map;
	}
	const hit = workerHistoryCache.get(request.wfHistoryKey);
	if (hit && hit.stamp === request.wfHistoryStamp) return hit.map;
	return undefined;
}

/** Execute a batch of department delivery-unit inspections and return cacheable payloads. */
export function runDeptInspectWorkerRequest(request: DeptInspectWorkerRequest): DeptInspectWorkerResult {
	const wfHistory = resolveWorkerHistoryMap(request);
	if (!wfHistory) {
		return { entries: [], missingHistoryStamp: true };
	}
	const entries: PrimedDepartmentInspectEntry[] = [];
	for (const job of request.jobs) {
		try {
			const entry = computeDepartmentInspectCacheEntry({
				targetDir: job.targetDir,
				deptRecord: job.deptRecord,
				departmentName: job.departmentName,
				wfHistory,
				...(job.skipDependencyProbe ? { skipDependencyProbe: true } : {}),
			});
			if (entry) entries.push(entry);
		} catch {
			// Best-effort read-only prewarm; main thread falls back cleanly if a department fails to inspect.
		}
	}
	return { entries };
}

if (!isMainThread && parentPort) {
	const port = parentPort;
	port.on("message", (msg: WorkerMessageIn) => {
		try {
			const result = runDeptInspectWorkerRequest(msg.request);
			const reply: WorkerMessageOut = { id: msg.id, ok: true, result };
			port.postMessage(reply);
		} catch (error) {
			const reply: WorkerMessageOut = {
				id: msg.id,
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
			port.postMessage(reply);
		}
	});
}
