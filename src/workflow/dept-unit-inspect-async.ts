/**
 * Off-main-thread dispatcher for Host department delivery-unit Git probes (`inspectDepartmentDeliveryUnits`).
 *
 * Pre-warms `DEPT_COMMIT_GRAPH_CACHE` / `DEPT_SUMMARY_CACHE` inside a lazily spawned, idle-reaped
 * `worker_threads` Worker so foreground Boss TUI commands (`get_wf`, `worktree show/snapshot/merge`,
 * `finish_wf`) and background manager `member_rpc` requests never stall keystroke rendering on
 * synchronous `git merge-tree` / `commit-tree` / `log` subprocesses.
 */

import { statSync } from "node:fs";
import { Worker } from "node:worker_threads";
import {
	primeDepartmentInspectCacheEntry,
	type PrimedDepartmentInspectEntry,
} from "./dept-unit-inspect.ts";
import {
	runDeptInspectWorkerRequest,
	type DeptInspectWorkerJob,
	type DeptInspectWorkerRequest,
	type DeptInspectWorkerResult,
	type SlimWfHistoryEntry,
} from "./dept-unit-inspect-worker.ts";
import type { GraphWorkflowHistoryRecord } from "./graph-model.ts";

const WORKER_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_DEPT_INSPECT_WORKER_TIMEOUT_MS = 45_000;
export const DEFAULT_DEPT_INSPECT_MAX_PENDING_JOBS = 32;

export interface PrewarmDeptInspectAsyncOptions {
	timeoutMs?: number;
	maxPendingJobs?: number;
	workerUrl?: URL;
}

interface PendingDeptWorkerJob {
	id: number;
	wireRequest: DeptInspectWorkerRequest;
	deadlineAt: number;
	timeoutMs: number;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: DeptInspectWorkerResult) => void;
	reject: (error: Error) => void;
}

let activeWorker: Worker | undefined;
let activeWorkerUrl: URL | undefined;
let workerSeq = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const pendingJobs = new Map<number, PendingDeptWorkerJob>();
/** Tracks the last `(wfHistoryKey -> stamp)` confirmed received by the currently active `Worker`. */
const syncedHistoryStamps = new Map<string, string>();

const WORKER_SKIPPED_PARENT_FLAGS = new Set([
	"--experimental-strip-types",
	"--no-warnings",
	"--inspect",
	"--inspect-brk",
	"--inspect-wait",
	"--debug",
	"--debug-brk",
	"--prof",
]);

const WORKER_SKIPPED_VALUE_FLAGS = new Set(["--inspect-port", "--debug-port", "--cpu-prof-dir", "--heap-prof-dir"]);

export function buildDeptInspectWorkerExecArgv(
	workerFile: string,
	parentExecArgv: readonly string[] = process.execArgv,
): string[] {
	const isTs = workerFile.endsWith(".ts");
	const out: string[] = [];
	for (let i = 0; i < parentExecArgv.length; i += 1) {
		const arg = parentExecArgv[i]!;
		if (isTs && arg === "--no-experimental-strip-types") continue;
		if (WORKER_SKIPPED_PARENT_FLAGS.has(arg)) continue;
		if (
			arg.startsWith("--inspect=") ||
			arg.startsWith("--inspect-brk=") ||
			arg.startsWith("--inspect-wait=") ||
			arg.startsWith("--inspect-port=") ||
			arg.startsWith("--debug=") ||
			arg.startsWith("--debug-brk=") ||
			arg.startsWith("--debug-port=") ||
			arg.startsWith("--cpu-prof") ||
			arg.startsWith("--heap-prof")
		) {
			continue;
		}
		if (WORKER_SKIPPED_VALUE_FLAGS.has(arg)) {
			i += 1;
			continue;
		}
		out.push(arg);
	}
	if (isTs) out.push("--experimental-strip-types");
	out.push("--no-warnings");
	return out;
}

function defaultWorkerUrl(): URL {
	const workerFile = import.meta.url.endsWith(".js")
		? "./dept-unit-inspect-worker.js"
		: "./dept-unit-inspect-worker.ts";
	return new URL(workerFile, import.meta.url);
}

function clearIdleTimer(): void {
	if (idleTimer !== undefined) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
}

function scheduleIdleTerminate(): void {
	clearIdleTimer();
	if (pendingJobs.size > 0 || !activeWorker) return;
	idleTimer = setTimeout(() => {
		idleTimer = undefined;
		if (pendingJobs.size === 0 && activeWorker) {
			const w = activeWorker;
			activeWorker = undefined;
			activeWorkerUrl = undefined;
			syncedHistoryStamps.clear();
			void w.terminate().catch(() => {});
		}
	}, WORKER_IDLE_TIMEOUT_MS);
	idleTimer.unref();
}

function failAllPending(reason: string): void {
	for (const [id, job] of pendingJobs) {
		pendingJobs.delete(id);
		clearTimeout(job.timer);
		job.reject(new Error(reason));
	}
}

function ensureWorker(workerUrlOverride?: URL): Worker {
	const targetUrl = workerUrlOverride ?? defaultWorkerUrl();
	if (activeWorker && activeWorkerUrl?.href === targetUrl.href) return activeWorker;
	if (activeWorker && pendingJobs.size === 0) {
		const prev = activeWorker;
		activeWorker = undefined;
		activeWorkerUrl = undefined;
		syncedHistoryStamps.clear();
		clearIdleTimer();
		void prev.terminate().catch(() => {});
	}
	if (activeWorker) return activeWorker;
	const execArgv = buildDeptInspectWorkerExecArgv(targetUrl.pathname);
	const worker = new Worker(targetUrl, { execArgv });
	worker.unref();
	syncedHistoryStamps.clear();
	worker.on("message", (msg: { id: number; ok: boolean; result?: DeptInspectWorkerResult; error?: string }) => {
		if (activeWorker !== worker) return;
		const job = pendingJobs.get(msg.id);
		if (!job) return;
		pendingJobs.delete(msg.id);
		clearTimeout(job.timer);
		if (msg.ok && msg.result) job.resolve(msg.result);
		else job.reject(new Error(msg.error ?? "dept-unit-inspect worker failed"));
		scheduleIdleTerminate();
	});
	worker.on("error", (err) => {
		if (activeWorker !== worker) return;
		activeWorker = undefined;
		activeWorkerUrl = undefined;
		syncedHistoryStamps.clear();
		clearIdleTimer();
		failAllPending(err instanceof Error ? err.message : String(err));
	});
	worker.on("exit", (code) => {
		if (activeWorker !== worker) return;
		activeWorker = undefined;
		activeWorkerUrl = undefined;
		syncedHistoryStamps.clear();
		clearIdleTimer();
		if (pendingJobs.size > 0) failAllPending(`dept-unit-inspect worker exited with code ${code}`);
	});
	activeWorker = worker;
	activeWorkerUrl = targetUrl;
	return worker;
}

function recycleWorkerAfterTimeout(workerUrlOverride?: URL): void {
	clearIdleTimer();
	const wedged = activeWorker;
	activeWorker = undefined;
	activeWorkerUrl = undefined;
	syncedHistoryStamps.clear();
	if (wedged) {
		void wedged.terminate().catch(() => {});
	}
	const now = Date.now();
	const survivors: PendingDeptWorkerJob[] = [];
	for (const [id, job] of pendingJobs) {
		if (job.deadlineAt <= now) {
			pendingJobs.delete(id);
			clearTimeout(job.timer);
			job.reject(new Error(`dept-unit-inspect worker timed out after ${job.timeoutMs}ms`));
		} else {
			survivors.push(job);
		}
	}
	if (survivors.length === 0) return;
	let fresh: Worker;
	try {
		fresh = ensureWorker(workerUrlOverride);
	} catch (error) {
		failAllPending(`dept-unit-inspect worker restart failed: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	for (const job of survivors) {
		fresh.postMessage({ id: job.id, request: job.wireRequest });
	}
}

function statHistoryStamp(workflowHistoryPath: string): string {
	try {
		const st = statSync(workflowHistoryPath);
		return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
	} catch {
		return "missing";
	}
}

function buildSlimWfHistoryEntries(
	wfHistory: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
): SlimWfHistoryEntry[] {
	const out: SlimWfHistoryEntry[] = [];
	for (const [id, rec] of wfHistory) {
		const edges = rec.topology?.edges
			? rec.topology.edges.map((e) => ({ from: e.from, to: e.to }))
			: undefined;
		out.push({
			id,
			...(rec.name !== undefined ? { name: rec.name } : {}),
			contributors: [...(rec.contributors ?? [])],
			...(edges ? { edges } : {}),
		});
	}
	return out;
}

function dispatchWorkerRequest(
	wireRequest: DeptInspectWorkerRequest,
	options: PrewarmDeptInspectAsyncOptions,
): Promise<DeptInspectWorkerResult> {
	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.floor(options.timeoutMs)
			: DEFAULT_DEPT_INSPECT_WORKER_TIMEOUT_MS;
	const maxPending =
		typeof options.maxPendingJobs === "number" && Number.isFinite(options.maxPendingJobs) && options.maxPendingJobs > 0
			? Math.floor(options.maxPendingJobs)
			: DEFAULT_DEPT_INSPECT_MAX_PENDING_JOBS;
	if (pendingJobs.size >= maxPending) {
		return Promise.reject(new Error(`dept-unit-inspect worker queue full (${pendingJobs.size}/${maxPending})`));
	}
	clearIdleTimer();
	const worker = ensureWorker(options.workerUrl);
	const id = ++workerSeq;
	const deadlineAt = Date.now() + timeoutMs;
	return new Promise<DeptInspectWorkerResult>((resolve, reject) => {
		const timer = setTimeout(() => {
			if (!pendingJobs.has(id)) return;
			recycleWorkerAfterTimeout(options.workerUrl);
		}, timeoutMs);
		timer.unref();
		pendingJobs.set(id, {
			id,
			wireRequest,
			deadlineAt,
			timeoutMs,
			timer,
			resolve,
			reject,
		});
		try {
			worker.postMessage({ id, request: wireRequest });
		} catch (err) {
			pendingJobs.delete(id);
			clearTimeout(timer);
			scheduleIdleTerminate();
			reject(err instanceof Error ? err : new Error(String(err)));
		}
	});
}

/**
 * Offload department delivery-unit Git probes to a background `worker_threads` Worker and prime
 * the main thread's `DEPT_COMMIT_GRAPH_CACHE` / `DEPT_SUMMARY_CACHE`.
 *
 * Never throws on worker transient failure or queue pressure: if the worker fails or times out,
 * returns `0` so the subsequent synchronous call degrades gracefully to direct execution.
 */
export async function prewarmDepartmentInspectJobsAsync(
	input: {
		workflowHistoryPath: string;
		getWfHistory: () => ReadonlyMap<string, GraphWorkflowHistoryRecord>;
		jobs: readonly DeptInspectWorkerJob[];
		primeDirtyMemo?: boolean;
	},
	options: PrewarmDeptInspectAsyncOptions = {},
): Promise<number> {
	if (input.jobs.length === 0) return 0;
	const wfHistoryKey = input.workflowHistoryPath;
	const wfHistoryStamp = statHistoryStamp(wfHistoryKey);
	const alreadySynced = activeWorker !== undefined && syncedHistoryStamps.get(wfHistoryKey) === wfHistoryStamp;
	const makeWireRequest = (includeHistory: boolean): DeptInspectWorkerRequest => ({
		wfHistoryKey,
		wfHistoryStamp,
		...(includeHistory ? { wfHistoryEntries: buildSlimWfHistoryEntries(input.getWfHistory()) } : {}),
		jobs: input.jobs.map((job) => ({
			targetDir: job.targetDir,
			departmentName: job.departmentName,
			...(job.skipDependencyProbe ? { skipDependencyProbe: true } : {}),
			deptRecord: {
				taskId: job.deptRecord.taskId,
				path: job.deptRecord.path,
				branch: job.deptRecord.branch,
				...(job.deptRecord.landings !== undefined
					? { landings: job.deptRecord.landings.map((l) => ({ ...l })) }
					: {}),
			},
		})),
	});

	let entries: PrimedDepartmentInspectEntry[] = [];
	try {
		let res = await dispatchWorkerRequest(makeWireRequest(!alreadySynced), options);
		if (res.missingHistoryStamp) {
			res = await dispatchWorkerRequest(makeWireRequest(true), options);
		}
		if (!res.missingHistoryStamp) {
			syncedHistoryStamps.set(wfHistoryKey, wfHistoryStamp);
		}
		entries = res.entries;
	} catch {
		// Graceful degradation: if worker spawning fails in a restricted environment, fall back inline.
		try {
			const fallbackRes = runDeptInspectWorkerRequest(makeWireRequest(true));
			entries = fallbackRes.entries;
		} catch {
			return 0;
		}
	}

	for (const entry of entries) {
		primeDepartmentInspectCacheEntry(entry, { primeDirtyMemo: input.primeDirtyMemo });
	}
	return entries.length;
}

/** Terminate the background worker only when no requests are currently in flight (safe across shared-process runtimes). */
export async function disposeIdleDeptInspectWorker(): Promise<void> {
	if (pendingJobs.size > 0) return;
	clearIdleTimer();
	const w = activeWorker;
	activeWorker = undefined;
	activeWorkerUrl = undefined;
	syncedHistoryStamps.clear();
	if (w) {
		await w.terminate().catch(() => {});
	}
}

/** Force-terminate the background worker and cancel any pending jobs (used in worker lifecycle unit tests). */
export async function disposeDeptInspectWorker(): Promise<void> {
	clearIdleTimer();
	const w = activeWorker;
	activeWorker = undefined;
	activeWorkerUrl = undefined;
	syncedHistoryStamps.clear();
	failAllPending("dept-unit-inspect worker disposed");
	if (w) {
		await w.terminate().catch(() => {});
	}
}
