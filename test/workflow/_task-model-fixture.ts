/**
 * task-model domain fixture: gathers the local primitives that used to live in `scripts/unit/task-model.mjs` into one place.
 *
 * Only what this domain needs; nothing spills into `test/helpers/**` (those four files are Phase 0's shared surface and this domain leaves them alone).
 * Shared capabilities are always reused: `freshProject`/`trackTempDir`/`trackChild` (`helpers/fixture.ts`),
 * `buildSampleTeam`/`hireApproved` (`helpers/team-factory.ts`) and `spawnProbe` (`helpers/child-probe.ts`).
 */

import { execFileSync, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { Member, MemberCost, MemberUsage, Role, Team } from "../../src/team/types.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import type { StoredTask } from "../../src/workflow/task-journal.ts";
import type { RosterController } from "../../src/workflow/runtime-roster.ts";
import type { TaskStoreMutateOptions, TaskStoreMutation } from "../../src/workflow/task-store.ts";
import type {
	AssignedTaskRecord,
	DelegateEvent,
	MemberIdentity,
	QueuedTask,
	ReloadTask,
	ReportEvent,
	ReworkTaskResult,
} from "../../src/workflow/runtime-types.ts";
import type { WorktreeRecord, WorkingTreeSnapshot } from "../../src/workflow/worktree.ts";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { buildSampleTeam as buildSampleTeamRows, type SampleMemberInput } from "../helpers/team-factory.ts";

/** Repo root: the source-text scan (`:7385-7394`) and the direct run of `src/rack/rack.ts` both use it as the base. */
export const root = fileURLToPath(new URL("../..", import.meta.url));

/** Take the first text segment of a tool receipt: `content` is a TextContent/ImageContent union and tests only care about text. */
export function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

/** A tool receipt (the old runner only read `isError` / `content` / `details`). */
export interface ToolReceipt<D = Record<string, unknown>> {
	isError?: boolean;
	content: Array<{ type: string; text?: string }>;
	details?: D;
}

/**
 * Call with the tool's real five-parameter `execute(id, params, signal, onUpdate, ctx)` signature:
 * the old runner passed only the first two, so this uniformly supplies `undefined` plus a minimal `ctx` instead of hand-writing the boilerplate everywhere.
 */
export async function callTool<D = Record<string, unknown>>(
	tool: unknown,
	id: string,
	params: Record<string, unknown>,
	options: { signal?: AbortSignal } = {},
): Promise<ToolReceipt<D>> {
	const execute = (
		tool as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: AbortSignal | undefined,
				onUpdate: undefined,
				ctx: unknown,
			) => Promise<ToolReceipt<D>>;
		}
	).execute;
	return execute(id, params, options.signal, undefined, { cwd: root });
}

/** One row of the `tasks.json` ledger (the old runner JSON.parsed it and poked at fields). */
export interface LedgerTask {
	taskId: string;
	text: string;
	state?: string;
	worktreeClaim?: { path?: string; createdAt?: number; ownerPid?: number; ownerInstanceId?: string };
	run?: { sessionId?: string };
	parentTaskId?: string;
	rootTaskId?: string;
}

/** The legacy domain's seven-person roster (a review department, a fix department, two direct reports); 90-odd call sites in this domain rely on it. */
const SEED_MEMBERS: SampleMemberInput[] = [
	{ name: "m_rev", codename: "Reed", role: "manager", department: "review" },
	{ name: "r1", codename: "Lena", role: "reviewer", department: "review" },
	{ name: "m_fix", codename: "Wade", role: "manager", department: "fix" },
	{ name: "w1", codename: "Ash", role: "worker", department: "fix" },
	{ name: "w2", codename: "Quinn", role: "worker", department: "fix" },
	{ name: "d1", codename: "Dee", role: "reviewer", department: "" },
	{ name: "d2", codename: "Sam", role: "worker", department: "" },
];

/** Create the directory and persist the seven-person roster; returns this directory's paths/team. */
export function buildSampleTeam(dir: string): { paths: StewardPaths; team: Team } {
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	buildSampleTeamRows(
		team,
		paths,
		SEED_MEMBERS.map((member) => ({ ...member })),
	);
	saveTeam(paths, team);
	return { paths, team };
}

/**
 * Drain the backlog: a piggyback dispatch (an `insert` with just one trigger message for a parallel task) now continues as its own turn,
 * while `settlePending` only waits for turns running at call time, so newly queued turns need another round; hence the loop until pending is empty.
 */
export async function drainPending(runtime: TestRuntime, rounds = 6, timeoutMs = 3000): Promise<number> {
	const queued = runtime as unknown as { readonly pending: Map<string, unknown> };
	for (let i = 0; i < rounds && queued.pending.size > 0; i += 1) await runtime.settlePending(timeoutMs);
	return queued.pending.size;
}

/** Assert that a call must throw and the error message matches the given regex (a refusal must reach the caller, never be swallowed by fire-and-forget). */
export async function assertRejects(
	fn: () => Promise<unknown> | unknown,
	pattern: RegExp,
	message?: string,
): Promise<void> {
	let error: unknown;
	try {
		await fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof Error)) throw new Error(message ?? `expected to throw ${pattern.toString()}, but nothing was thrown (the rejection was swallowed)`);
	if (!pattern.test(error.message)) {
		throw new Error(`error text mismatch, expected ${pattern.toString()}, actual ${JSON.stringify(error.message)}`);
	}
}

/** Create a temporary git repository (already has one init commit); `trackTempDir` reclaims the directory. */
export function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	writeFileSync(join(dir, "README.md"), "init\n", "utf8");
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
	return dir;
}

/**
 * Decide whether this machine's Node can run `.ts` directly (erased by `--experimental-strip-types`).
 *
 * `undefined` means "no evidence, treat as supported" (run the assertions as usual); otherwise returns the skip reason shown to the user.
 * When build fields are missing it falls back to one minimal child probe, and **both** must hold to count as evidence: the probe exits non-zero + Node's own full line
 * `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`.
 * Merely looking for the `[ERR_NO_TYPESCRIPT]` fragment in stderr is not enough: a successful child's startup banner, a path, or the fixture's own
 * `test harness: [ERR_NO_TYPESCRIPT] ignored` can all silently skip a whole case (a fake green).
 */
export function typeScriptStripUnsupported(): string | undefined {
	const amaro = (process.config as { variables?: Record<string, unknown> }).variables?.["node_use_amaro"];
	if (amaro === true) return undefined;
	if (amaro === false) return "TypeScript erasure is not enabled at build time (node_use_amaro=false)";
	const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "-e", "const answer: number = 1;"], {
		encoding: "utf8",
		timeout: 15_000,
	});
	// A null status (killed by a signal / timed out) means this is not "missing erase support", so it is never a skip reason.
	if (probe.status === null || probe.status === 0) return undefined;
	// Match Node's **full error line**: on distro v22.22.1 it measured as
	// `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`.
	if (!/^Error \[ERR_NO_TYPESCRIPT\]: Node\.js is not compiled with TypeScript support$/m.test(probe.stderr ?? "")) return undefined;
	return `build field node_use_amaro missing, and the child process exited with exit=${probe.status} reporting Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`;
}

/**
 * Test-double surface: the old runner poked runtime private fields/internal controllers directly (190+ sites in this domain); the real signatures are declared once here,
 * so every case keeps passing `tsc`. Member types all reuse `src/`-exported public types, never widened to `unknown`/`any`.
 */
/**
 * Test-double surface (the old runner poked private fields/internal controllers, 190+ sites in this domain). `StewardRuntime` has private members, so
 * declaring field by field is steadier than an intersection type: an intersection makes same-named private members incompatible. When one must be passed to a factory that only takes `StewardRuntime`,
 * narrow with `as unknown as StewardRuntime` at the call site.
 */
export interface TestRuntime extends Omit<StewardRuntime, never> {
	pending: Map<string, QueuedTask>;
	concurrentTasks: Set<string>;
	taskPromises: Map<string, Promise<void>>;
	taskQueues: Map<string, Promise<void>>;
	pausedTasks: ReloadTask[];
	/** The scratch slot where the old runner hung "this round's insert records" on the runtime at run time (not a member of the runtime itself). */
	inserts: Array<{ name: string; text: string }>;
	roster: RosterController;
	tasks: TestTaskController;
	delivery: TestDelivery;
	worktrees: TestWorktreeCoordinator;
	hasPausedTask(target: string, tasks?: readonly StoredTask[]): boolean;
	handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void>;
};

/** `TaskController`'s internal surface: this domain touches only these few methods, signatures copied from `src/workflow/runtime-tasks.ts`. */
export interface TestTaskController {
	mutateAssignedTasks<T>(
		mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T,
		options?: Omit<TaskStoreMutateOptions<T>, "closing">,
	): TaskStoreMutation<T>;
	queueTask(taskId: string, pending: QueuedTask, reportPath: string, options?: { requireExistingRow?: boolean }): Promise<void>;
	reworkTask(from: string, taskId: string, text: string, signal?: AbortSignal): Promise<ReworkTaskResult>;
	reloadAssignedTasks(force?: boolean): void;
	newPendingTask(target: string, text: string, assigner?: string, sender?: string, isolate?: boolean, files?: string[]): QueuedTask;
	settleTaskOutcome(input: SettleTaskOutcomeInput): void;
	settleDeliveredReport(input: SettleDeliveredReportInput): void;
	resolveTaskLineage(
		taskId: string,
		assignerId: string,
		isUserDirect: boolean,
		explicitParentId: string | undefined,
		tasks: ReadonlyMap<string, AssignedTaskRecord>,
	): { parentTaskId?: string; rootTaskId: string };
	releaseAbandonedPending(taskId: string, plan: ReworkPlanLike): void;
}

interface SettleDeliveredReportInput {
	taskId: string;
	pending: QueuedTask;
	reportPath: string;
	startedAt: number;
	cleanupWarning: string | undefined;
}

interface SettleTaskOutcomeInput extends SettleDeliveredReportInput {
	memberRole: Role;
	memberDepartment: string;
	memberModel: string | undefined;
	beforeUsage: { usage: MemberUsage; cost: MemberCost };
	isolation: IsolationOutcome;
	beforeMainTree: WorkingTreeSnapshot | undefined;
	outcome: TaskOutcome;
	retries: number;
}

type IsolationOutcome = { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string };

/** The enqueue plan of `reworkTask` (the shape of the private `ReworkPlan` in `src/workflow/runtime-tasks.ts`). */
interface ReworkPlanLike {
	pending: QueuedTask;
	prompt?: string;
	wt?: WorktreeRecord;
	merge: boolean;
	appendOnly?: boolean;
	reportPath?: string;
}

/** `DeliveryController`'s internal surface: this domain touches only these two methods. */
export interface TestDelivery {
	deliverReport(sender: Member, event: ReportEvent): void;
	handleMemberRpc(member: MemberIdentity, request: MemberRpcPayload): Promise<MemberRpcReply>;
	deliverReceipt(route: string, text: string, meta?: Record<string, unknown>): void;
}

/** `WorktreeCoordinator`'s internal surface: this domain touches only these two methods. */
export interface TestWorktreeCoordinator {
	isolationVerdict(
		target: string,
		pendingTasks: Iterable<{ target: string }>,
		isWriteTask: (name: string) => boolean,
		forceIsolate?: boolean,
	): { isolation: boolean; reason?: string };
	isolateFor(
		taskId: string,
		target: string,
		team: Team,
		verdict: { isolation: boolean; reason?: string },
		existing?: WorktreeRecord,
		assigner?: string,
	): IsolationOutcome;
}

/** Narrow the runtime to the test-double surface: private members are declared explicitly here, so call sites type-check as usual. */
export function rtOf<T extends StewardRuntime>(runtime: T): TestRuntime {
	return runtime as unknown as TestRuntime;
}

/** The ES2023 equivalent of `Promise.withResolvers` (the test side's lib stops at ES2023). */
export interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value?: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
	let resolve!: (value?: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res as (value?: T | PromiseLike<T>) => void;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * Wait for a file to appear and read it back: keyed by path only (the probe may have re-execed with a new pid), never bound to `ChildProcess`.
 *
 * With `child`, also collect its stderr tail (up to 32 chunks) so a timeout/early exit can splice the last lines into the error —
 * otherwise an assertion only sees "timed out" and not what the child itself printed. The listener is removed in `finally`.
 */
export async function waitForFile(
	path: string,
	options: { timeoutMs?: number; label?: string; child?: ChildProcess } = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? 12_000;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	const child = options.child;
	const tail: string[] = [];
	const onStderr = (chunk: Buffer | string): void => {
		tail.push(String(chunk));
		if (tail.length > 32) tail.shift();
	};
	child?.stderr?.on("data", onStderr);
	const stderrTail = (): string => tail.join("").trim().split("\n").slice(-5).join(" | ");
	try {
		while (!existsSync(path)) {
			const exited = child && (child.exitCode !== null || child.signalCode !== null);
			if (exited) {
				throw new Error(
					`the child process exited first (code=${child?.exitCode ?? "null"}, signal=${child?.signalCode ?? "null"}) without writing ${label}; stderr tail: ${stderrTail()}`,
				);
			}
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`timed out waiting for ${label} (${timeoutMs}ms); stderr tail: ${stderrTail()}`);
			await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
		}
		return readFileSync(path, "utf8");
	} finally {
		child?.stderr?.off("data", onStderr);
	}
}

/** The model stub's resource-failure injection switch (passed by tests only; by default nothing is injected). */
export interface StubInject {
	agentDirParent?: string;
	listenPort?: number;
	failWrite?: "models" | "settings";
}

/**
 * A model stub served by a real pool: a local openai-completions endpoint plus an isolated agentDir (models.json/settings.json).
 * It never reads the real auth.json nor which *_API_KEY variables the environment has: member rack children only know this temp directory,
 * so offline environments or ones holding only unrelated credentials no longer go falsely red, and no external service dependency is introduced.
 */
export async function withStubModelAgentDir<T>(
	fn: (agentDir: string, requests: string[]) => Promise<T>,
	inject: StubInject = {},
): Promise<T> {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: string | undefined;
	let server: ReturnType<typeof createServer> | undefined;
	let envApplied = false;
	const requests: string[] = [];
	try {
		agentDir = mkdtempSync(join(inject.agentDirParent ?? tmpdir(), "steward-stub-agent-"));
		const dir: string = agentDir;
		const httpServer = createServer((req, res) => {
			// Count occurrences only (never read the request body, let alone echo any credential), just enough to close the real rack's delivery loop.
			requests.push(req.url ?? "");
			const frame = (delta: Record<string, unknown>, finish: string | null) =>
				`data: ${JSON.stringify({
					id: "rpc-dedupe-stub",
					object: "chat.completion.chunk",
					model: "rpc-dedupe-stub",
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(frame({ role: "assistant", content: "stub received it" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
		});
		server = httpServer;
		await new Promise<void>((resolve, reject) => {
			// A failed listen must keep the original error and let finally clean up the directory; on success this one-shot listener is removed at once
			// instead of becoming a permanent error handler on the server.
			const onListenError = (error: Error) => {
				httpServer.off("error", onListenError);
				reject(error);
			};
			httpServer.once("error", onListenError);
			httpServer.listen(inject.listenPort ?? 0, "127.0.0.1", () => {
				httpServer.off("error", onListenError);
				resolve();
			});
		});
		const address = httpServer.address();
		if (address === null || typeof address === "string") throw new Error("model stub listen address missing");
		// A deterministic write-failure injection (passed by tests only): throw before the corresponding write to verify both failures take the same cleanup path.
		if (inject.failWrite === "models") throw new Error("injected stub write failure: models");
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					stub: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "rpc-dedupe-stub" }],
					},
				},
			}),
		);
		if (inject.failWrite === "settings") throw new Error("injected stub write failure: settings");
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "rpc-dedupe-stub" }));
		process.env.PI_CODING_AGENT_DIR = dir;
		envApplied = true;
		return await fn(dir, requests);
	} finally {
		if (envApplied) {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
		if (server) {
			server.closeAllConnections?.();
			// When listen fails the server is not open yet, so close's callback carries ERR_SERVER_NOT_RUNNING;
			// wait for it to complete in callback form, so cleanup itself never throws and masks the original failure.
			await new Promise<void>((resolve) => {
				server?.close(() => resolve());
			});
		}
		if (agentDir !== undefined) rmSync(agentDir, { recursive: true, force: true });
	}
}

/** Poll until a process state that may linger after `stop()` settles (used by cases judging an idle instance alive). */
export async function waitFor(check: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label} (${timeoutMs}ms)`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Build a directory with an existing roster, reused by `beforeEach` (`afterEach` is covered by `trackTempDir`). */
export function freshTaskModelDir(tag: string): { dir: string; paths: StewardPaths; team: Team } {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, []);
	saveTeam(paths, team);
	return { dir, paths, team };
}
