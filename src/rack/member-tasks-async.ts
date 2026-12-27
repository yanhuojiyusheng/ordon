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

interface PendingWorkerJob {
	resolve: (result: MemberTasksWorkerResult) => void;
	reject: (error: Error) => void;
}

let activeWorker: Worker | undefined;
let workerSeq = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const pendingJobs = new Map<number, PendingWorkerJob>();

/** Whether a `get_wf` request may invoke synchronous Git subprocesses and should run off the Rack event loop. */
export function shouldOffloadMemberTaskQuery(request: MemberTasksWorkerRequest): boolean {
	if (request.format === "definition") return false;
	if (request.taskId?.trim() || (request.wfIds && request.wfIds.length > 0)) return true;
	if (request.include?.some((item) => item === "integration" || item === "diff")) return true;
	if (request.section === "changes" || request.section === "profiles" || request.section === "capabilities") {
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

function failAllPending(reason: string, disposed = false): void {
	for (const [id, job] of pendingJobs) {
		pendingJobs.delete(id);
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

function ensureWorker(): Worker {
	if (activeWorker) return activeWorker;
	const workerFile = import.meta.url.endsWith(".js") ? "./member-tasks-worker.js" : "./member-tasks-worker.ts";
	const workerUrl = new URL(workerFile, import.meta.url);
	const execArgv = buildMemberTasksWorkerExecArgv(workerFile);
	const worker = new Worker(workerUrl, { execArgv });
	worker.unref();
	worker.on("message", (msg: { id: number; ok: boolean; result?: MemberTasksWorkerResult; error?: string }) => {
		const job = pendingJobs.get(msg.id);
		if (!job) return;
		pendingJobs.delete(msg.id);
		if (msg.ok && msg.result) job.resolve(msg.result);
		else job.reject(new Error(msg.error ?? "member-tasks worker failed"));
		scheduleIdleTerminate();
	});
	worker.on("error", (err) => {
		if (activeWorker === worker) activeWorker = undefined;
		clearIdleTimer();
		failAllPending(err instanceof Error ? err.message : String(err));
	});
	worker.on("exit", (code) => {
		if (activeWorker === worker) activeWorker = undefined;
		clearIdleTimer();
		if (pendingJobs.size > 0) failAllPending(`member-tasks worker exited with code ${code}`);
	});
	activeWorker = worker;
	return worker;
}

/**
 * Execute a member `get_wf` disk read asynchronously.
 *
 * Offloads Git-probing queries to the background worker thread and syncs any refreshed `changes`
 * baseline back into the main thread tracker; automatically falls back to inline execution if the
 * worker fails to boot or exits mid-flight.
 */
export async function readMemberTasksAsync(request: MemberTasksWorkerRequest): Promise<string> {
	if (!shouldOffloadMemberTaskQuery(request)) {
		return runMemberTasksRequest(request).text;
	}
	const startEpoch = getDiskMemberWfChangesEpoch(request.stewardRoot, request.memberName);
	const prevChangesBaseline = getDiskMemberWfChangesBaseline(request.stewardRoot, request.memberName);
	const wireRequest: MemberTasksWorkerRequest = {
		...request,
		prevChangesBaseline,
	};
	try {
		clearIdleTimer();
		const worker = ensureWorker();
		const id = ++workerSeq;
		const result = await new Promise<MemberTasksWorkerResult>((resolve, reject) => {
			pendingJobs.set(id, { resolve, reject });
			worker.postMessage({ id, request: wireRequest });
		});
		if (
			result.baselineUpdated === true &&
			result.nextChangesBaseline &&
			getDiskMemberWfChangesEpoch(request.stewardRoot, request.memberName) === startEpoch
		) {
			setDiskMemberWfChangesBaseline(request.stewardRoot, request.memberName, result.nextChangesBaseline);
		}
		return result.text;
	} catch (error) {
		// On deliberate shutdown/dispose, fail fast instead of synchronously re-running blocking Git probes on the main thread.
		if (error instanceof MemberTasksWorkerDisposedError) {
			throw error;
		}
		return runMemberTasksRequest(request).text;
	}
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
	failAllPending("member-tasks worker disposed", true);
	if (w) {
		await w.terminate().catch(() => {});
	}
}
