/**
 * Off-main-thread dispatcher for Git-probing member `get_wf` queries in the Rack subprocess.
 *
 * Pure-fs/in-memory queries (`changes`, `profiles`, `capabilities` without Git probes) execute
 * inline in <2ms on the main thread, while Git-probing queries (`ready`, `decisions`, `all`/default
 * overview, single/batch `wfId`, `include: ["integration" | "diff"]`) run in a lazily spawned,
 * idle-reaped `worker_threads` Worker so synchronous Git subprocesses (`merge-tree`, fingerprinting,
 * drift, diff) never stall the Rack event loop or sibling sessions.
 */

import { Worker } from "node:worker_threads";
import {
	getDiskMemberWfChangesBaseline,
	getDiskMemberWfChangesEpoch,
	setDiskMemberWfChangesBaseline,
} from "./member-tasks.ts";
import {
	runMemberTasksRequest,
	type MemberTasksWorkerRequest,
	type MemberTasksWorkerResult,
} from "./member-tasks-worker.ts";

const WORKER_IDLE_TIMEOUT_MS = 60_000;
/** Default per-request timeout for off-thread Git-probing `get_wf` queries before recycling a wedged worker. */
export const DEFAULT_MEMBER_TASKS_WORKER_TIMEOUT_MS = 20_000;
/** Default maximum concurrent/queued off-thread `get_wf` requests per Rack process before applying backpressure (sized for dense 24-member racks). */
export const DEFAULT_MEMBER_TASKS_MAX_PENDING_JOBS = 64;

export interface ReadMemberTasksAsyncOptions {
	/** Per-request timeout in ms before recycling the wedged worker (default `DEFAULT_MEMBER_TASKS_WORKER_TIMEOUT_MS`). */
	timeoutMs?: number;
	/** Maximum queued/in-flight off-thread requests allowed simultaneously (default `DEFAULT_MEMBER_TASKS_MAX_PENDING_JOBS`). */
	maxPendingJobs?: number;
	/** Optional worker script URL override (used by tests to simulate slow/wedged workers cleanly). */
	workerUrl?: URL;
}

interface PendingWorkerJob {
	id: number;
	wireRequest: MemberTasksWorkerRequest;
	deadlineAt: number;
	timeoutMs: number;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: MemberTasksWorkerResult) => void;
	reject: (error: Error) => void;
}

let activeWorker: Worker | undefined;
let activeWorkerUrl: URL | undefined;
let workerSeq = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const pendingJobs = new Map<number, PendingWorkerJob>();

/** Whether a `get_wf` request may invoke synchronous Git subprocesses and should run off the Rack event loop. */
export function shouldOffloadMemberTaskQuery(request: MemberTasksWorkerRequest): boolean {
	if (request.format === "definition") return false;
	if (request.taskId?.trim() || (request.wfIds && request.wfIds.length > 0)) return true;
	if (request.include?.some((item) => item === "integration" || item === "diff")) return true;
	if (
		request.section === "changes" ||
		request.section === "profiles" ||
		request.section === "capabilities" ||
		request.section === "templates"
	) {
		return false;
	}
	if (!request.section && (request.filter?.member?.trim() || request.filter?.module?.trim())) {
		return false;
	}
	return true;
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
			void w.terminate().catch(() => {});
		}
	}, WORKER_IDLE_TIMEOUT_MS);
	idleTimer.unref();
}

/** Thrown when an in-flight worker query is cancelled by Rack shutdown (`disposeMemberTasksWorker`). */
export class MemberTasksWorkerDisposedError extends Error {
	constructor(message = "member-tasks worker disposed") {
		super(message);
		this.name = "MemberTasksWorkerDisposedError";
	}
}

/** Thrown when an off-thread `get_wf` query exceeds its timeout budget and triggers worker recycling. */
export class MemberTasksWorkerTimeoutError extends Error {
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(
			`get_wf off-thread query timed out after ${timeoutMs}ms (worker recycled); retry or narrow the query (e.g. pass a specific wfId or detail: "compact").`,
		);
		this.name = "MemberTasksWorkerTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

/** Thrown when the off-thread `get_wf` worker queue reaches its backpressure limit (`maxPendingJobs`). */
export class MemberTasksWorkerQueueFullError extends Error {
	readonly maxPendingJobs: number;

	constructor(pendingCount: number, maxPendingJobs: number) {
		super(
			`get_wf off-thread worker queue is full (${pendingCount}/${maxPendingJobs} pending Git-probing requests); retry shortly or narrow the query.`,
		);
		this.name = "MemberTasksWorkerQueueFullError";
		this.maxPendingJobs = maxPendingJobs;
	}
}

function failAllPending(reason: string, disposed = false): void {
	for (const [id, job] of pendingJobs) {
		pendingJobs.delete(id);
		clearTimeout(job.timer);
		job.reject(disposed ? new MemberTasksWorkerDisposedError(reason) : new Error(reason));
	}
}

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

/**
 * Build `Worker` `execArgv` consistent with `host.ts`: inherits safe parent runtime flags (memory/TLS/CA/DNS),
 * suppresses experimental TypeScript stripping warnings via `--no-warnings`, drops debugger/profiler flags that
 * conflict with worker threads, and guarantees `--experimental-strip-types` when booting `.ts` source directly.
 */
export function buildMemberTasksWorkerExecArgv(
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
	const workerFile = import.meta.url.endsWith(".js") ? "./member-tasks-worker.js" : "./member-tasks-worker.ts";
	return new URL(workerFile, import.meta.url);
}

function ensureWorker(workerUrlOverride?: URL): Worker {
	const targetUrl = workerUrlOverride ?? defaultWorkerUrl();
	if (activeWorker && activeWorkerUrl?.href === targetUrl.href) return activeWorker;
	if (activeWorker && pendingJobs.size === 0) {
		const prev = activeWorker;
		activeWorker = undefined;
		activeWorkerUrl = undefined;
		clearIdleTimer();
		void prev.terminate().catch(() => {});
	}
	if (activeWorker) return activeWorker;
	const execArgv = buildMemberTasksWorkerExecArgv(targetUrl.pathname);
	const worker = new Worker(targetUrl, { execArgv });
	worker.unref();
	worker.on("message", (msg: { id: number; ok: boolean; result?: MemberTasksWorkerResult; error?: string }) => {
		if (activeWorker !== worker) return;
		const job = pendingJobs.get(msg.id);
		if (!job) return;
		pendingJobs.delete(msg.id);
		clearTimeout(job.timer);
		if (msg.ok && msg.result) job.resolve(msg.result);
		else job.reject(new Error(msg.error ?? "member-tasks worker failed"));
		scheduleIdleTerminate();
	});
	worker.on("error", (err) => {
		if (activeWorker !== worker) return;
		activeWorker = undefined;
		activeWorkerUrl = undefined;
		clearIdleTimer();
		failAllPending(err instanceof Error ? err.message : String(err));
	});
	worker.on("exit", (code) => {
		if (activeWorker !== worker) return;
		activeWorker = undefined;
		activeWorkerUrl = undefined;
		clearIdleTimer();
		if (pendingJobs.size > 0) failAllPending(`member-tasks worker exited with code ${code}`);
	});
	activeWorker = worker;
	activeWorkerUrl = targetUrl;
	return worker;
}

/**
 * Recycle a wedged worker after a job times out, then re-dispatch any still-valid sibling jobs queued
 * behind it onto a fresh worker so one slow Git probe never starves other members in the same Rack.
 */
function recycleWorkerAfterTimeout(workerUrlOverride?: URL): void {
	clearIdleTimer();
	const wedged = activeWorker;
	activeWorker = undefined;
	activeWorkerUrl = undefined;
	if (wedged) {
		void wedged.terminate().catch(() => {});
	}
	const now = Date.now();
	const survivors: PendingWorkerJob[] = [];
	for (const [id, job] of pendingJobs) {
		if (job.deadlineAt <= now) {
			pendingJobs.delete(id);
			clearTimeout(job.timer);
			job.reject(new MemberTasksWorkerTimeoutError(job.timeoutMs));
		} else {
			survivors.push(job);
		}
	}
	if (survivors.length === 0) return;
	let fresh: Worker;
	try {
		fresh = ensureWorker(workerUrlOverride);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		failAllPending(`member-tasks worker restart failed: ${msg}`);
		return;
	}
	for (const job of survivors) {
		fresh.postMessage({ id: job.id, request: job.wireRequest });
	}
}

/**
 * Execute a member `get_wf` disk read asynchronously.
 *
 * Offloads Git-probing queries to the background worker thread with per-request timeout + worker recycling
 * and bounded queue backpressure, syncing refreshed `changes` baselines back only when updated on the same
 * epoch; falls back to inline execution only on unexpected worker boot/crash errors (never on dispose,
 * timeout, or queue-full backpressure).
 */
export async function readMemberTasksAsync(
	request: MemberTasksWorkerRequest,
	options: ReadMemberTasksAsyncOptions = {},
): Promise<string> {
	if (!shouldOffloadMemberTaskQuery(request)) {
		return runMemberTasksRequest(request).text;
	}
	const maxPendingJobs = Math.max(
		1,
		Math.floor(options.maxPendingJobs ?? DEFAULT_MEMBER_TASKS_MAX_PENDING_JOBS),
	);
	if (pendingJobs.size >= maxPendingJobs) {
		throw new MemberTasksWorkerQueueFullError(pendingJobs.size, maxPendingJobs);
	}
	const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_MEMBER_TASKS_WORKER_TIMEOUT_MS));
	const startEpoch = getDiskMemberWfChangesEpoch(request.ordonRoot, request.memberName);
	const prevChangesBaseline = getDiskMemberWfChangesBaseline(request.ordonRoot, request.memberName);
	const wireRequest: MemberTasksWorkerRequest = {
		...request,
		prevChangesBaseline,
	};
	try {
		clearIdleTimer();
		const worker = ensureWorker(options.workerUrl);
		const id = ++workerSeq;
		const deadlineAt = Date.now() + timeoutMs;
		const result = await new Promise<MemberTasksWorkerResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				const timedOut = pendingJobs.get(id);
				if (!timedOut) return;
				pendingJobs.delete(id);
				timedOut.reject(new MemberTasksWorkerTimeoutError(timeoutMs));
				recycleWorkerAfterTimeout(options.workerUrl);
			}, timeoutMs);
			timer.unref();
			pendingJobs.set(id, { id, wireRequest, deadlineAt, timeoutMs, timer, resolve, reject });
			worker.postMessage({ id, request: wireRequest });
		});
		if (
			result.baselineUpdated === true &&
			result.nextChangesBaseline &&
			getDiskMemberWfChangesEpoch(request.ordonRoot, request.memberName) === startEpoch
		) {
			setDiskMemberWfChangesBaseline(request.ordonRoot, request.memberName, result.nextChangesBaseline);
		}
		return result.text;
	} catch (error) {
		// On deliberate shutdown, timeout, or queue overflow, fail fast instead of synchronously re-running
		// blocking Git probes on the Rack main thread.
		if (
			error instanceof MemberTasksWorkerDisposedError ||
			error instanceof MemberTasksWorkerTimeoutError ||
			error instanceof MemberTasksWorkerQueueFullError
		) {
			throw error;
		}
		return runMemberTasksRequest(request).text;
	}
}

/** Current count of queued/in-flight off-thread member-tasks queries (used by tests & diagnostics). */
export function pendingMemberTasksWorkerJobs(): number {
	return pendingJobs.size;
}

/** Whether the background member-tasks worker thread is currently live (used by tests to confirm off-thread execution). */
export function isMemberTasksWorkerActive(): boolean {
	return activeWorker !== undefined;
}

/** Terminate the idle/active member-tasks worker thread (called on rack shutdown and test teardown). */
export async function disposeMemberTasksWorker(): Promise<void> {
	clearIdleTimer();
	const w = activeWorker;
	activeWorker = undefined;
	activeWorkerUrl = undefined;
	failAllPending("member-tasks worker disposed", true);
	if (w) {
		await w.terminate().catch(() => {});
	}
}
