/**
 * Shared fixture for the worktree mega-domain: real git repositories, cross-process probes, env overrides and reclamation.
 *
 * Every cross-process scenario lives in `_worktree-probes/*.probe.ts`: run by `spawnProbe` (`--experimental-strip-types`
 * plus `test/helpers/ts-loader.mjs`) straight against the latest `src/` sources, **with no build output directory at all**,
 * which is why the old runner's `STEWARD_UNIT_BUILD` is gone for good.
 */

import { type ChildProcess, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StewardCommandDeps } from "../../src/extension/steward.ts";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam, ensureDirs } from "../../src/team/team.ts";
import { type RackPool, RackProcess } from "../../src/rack/host.ts";
import { DeliveryController } from "../../src/workflow/runtime-delivery.ts";
import { TaskController } from "../../src/workflow/runtime-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import * as wt from "../../src/workflow/worktree.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawnProbe, type Probe } from "../helpers/child-probe.ts";
import { trackChild, trackRuntime, trackTempDir } from "../helpers/fixture.ts";


export { freshProject, trackChild, trackRuntime, trackTempDir } from "../helpers/fixture.ts";
export { fixtureTeam, hireApproved } from "../helpers/team-factory.ts";

/** Default upper bound for headless waits, matching the old `waitForChildFile` default. */
const DEFAULT_WAIT_MS = 12_000;
const STALL_REPORT_MS = 20;

/** A clean git repository (`withGit=false` drops just a README, for staging the "not a git repository" site). */
export function freshRepo(tag: string, withGit = true): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	writeFileSync(join(dir, "README.md"), "hello\n");
	if (withGit) {
		wt.git(dir, ["init", "-q", "-b", "main"]);
		wt.git(dir, ["config", "user.email", "t@example.com"]);
		wt.git(dir, ["config", "user.name", "t"]);
		wt.git(dir, ["config", "commit.gpgsign", "false"]);
		wt.git(dir, ["add", "-A"]);
		wt.git(dir, ["commit", "-q", "-m", "init"]);
	}
	return dir;
}

/**
 * Wait for a child process to write a signal file.
 *
 * Three things must all hold, or cases hang until the global timeout or misread a failure as a "slow environment":
 * 1. a child that exits early (exit code/signal) reports at once, with the buffered stderr and the remaining budget;
 * 2. when the file never shows up it reports against the deadline, never unbounded-spinning with `while (!existsSync(...))`;
 * 3. the error distinguishes "the child died first", "the start was too slow" and "the wrong path was written".
 */
export async function waitForChildFile(
	path: string,
	child: ChildProcess,
	options: { timeoutMs?: number; label?: string } = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	let seenExit: string | null = null;
	const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
		seenExit = `${signal ? `signal=${signal}` : `code=${code}`}`;
	};
	child.once("exit", onExit);
	// stderr is collected only here, for failure diagnosis. A data listener keeps the stream flowing,
	// so the last line the child wrote before crashing is not lost (otherwise the diagnosis becomes an empty string).
	const stderrChunks: string[] = [];
	const onStderr = (chunk: unknown) => {
		stderrChunks.push(String(chunk));
		if (stderrChunks.length > 32) stderrChunks.splice(0, stderrChunks.length - 32);
	};
	if (child.stderr) child.stderr.on("data", onStderr);
	try {
		while (!existsSync(path)) {
			if (seenExit !== null || child.exitCode !== null || child.signalCode !== null) {
				const why = seenExit ?? `code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}`;
				throw new Error(`the child exited first (${why}) before writing ${label}: ${describeChild(child, stderrChunks.join(""), path)}`);
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				throw new Error(`timed out waiting for ${label} (${timeoutMs}ms): ${describeChild(child, stderrChunks.join(""), path)}`);
			}
			await new Promise((resolve) => setTimeout(resolve, Math.min(STALL_REPORT_MS, left)));
		}
		return readFileSync(path, "utf8");
	} finally {
		child.off("exit", onExit);
		child.stderr?.off("data", onStderr);
	}
}

/** Wait for a signal file that has no owning child process (scenarios advanced by another process, like a front-desk rack handover or a FIFO). */
export async function waitForFile(path: string, options: { timeoutMs?: number; label?: string } = {}): Promise<string> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		const left = deadline - Date.now();
		if (left <= 0) throw new Error(`timed out waiting for ${label} (${timeoutMs}ms, expected file ${path})`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(STALL_REPORT_MS, left)));
	}
	return readFileSync(path, "utf8");
}

/** Describe a child's site: report pid and termination state while alive; on death carry the exit code, signal and stderr tail lines. */
function describeChild(child: ChildProcess, stderr: string, path: string): string {
	const text = stderr.trim();
	const tail = text ? `\n  child stderr (last 800 chars): ${text.slice(-800)}` : "\n  child stderr is empty";
	if (child.exitCode !== null || child.signalCode !== null) {
		return `exited (code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}, expected file ${path})${tail}`;
	}
	return `still running (pid=${child.pid}, ${child.killed ? "termination signal received" : "no termination signal yet"}, expected file ${path})${tail}`;
}

/**
 * Temporarily override environment variables inside a case: both sync and async callbacks are supported, and the variables are always restored at the end (errors included).
 *
 * Sync sections always go through here, never hand-written save/restore: one missed spot pollutes later cases in the same file (Vitest runs a file sequentially).
 */
export function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
	const saved = new Map<string, string | undefined>();
	for (const key of Object.keys(overrides)) saved.set(key, process.env[key]);
	const restore = () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	let result: T;
	try {
		result = fn();
	} catch (error) {
		restore();
		throw error;
	}
	if (result instanceof Promise) {
		return result.finally(restore) as T;
	}
	restore();
	return result;
}

/** Whether `mkfifo` is available: without it there is no pause point where a read blocks on open. */
export function hasMkfifo(): boolean {
	try {
		execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}


// ---------------------------------------------------------------------------
// Internal view: cases drive internal paths that were never turned into public methods
// ---------------------------------------------------------------------------

/**
 * Runtime internal handles. A batch of cases in the worktree mega-domain must be driven through the coordinator's view
 * (isolateFor / bind / settle / isBound, member delivery, task controller, main-directory writer mutex);
 * these are all private in TS, so they are asserted once here and the 13 case files no longer each write their own `as unknown as`.
 */
export interface RuntimeInternals {
	worktrees: WorktreeCoordinator;
	delivery: DeliveryController;
	tasks: TaskController;
	mainWriterMember: string | undefined;
	/**
	 * `StewardRuntime.isolateFor` is private, but cases must verify the "should it isolate" verdict layer directly,
	 * so it is declared faithfully with its real signature in the class (the default verdict is computed by the runtime itself).
	 */
	isolateFor(
		taskId: string,
		target: string,
		verdict?: ReturnType<typeof wt.needsIsolation>,
		existing?: WorktreeRecord,
		assigner?: string,
	): ReturnType<WorktreeCoordinator["isolateFor"]>;
}

export const internals = (rt: StewardRuntime): RuntimeInternals => rt as unknown as RuntimeInternals;

/** Registration inside the rack process (`spawned` member set, member -> directory). */
export interface RackInternals {
	spawned: Set<string>;
	dirs: Map<string, { cwd: string }>;
}

export const rackInternals = (rack: RackProcess): RackInternals => rack as unknown as RackInternals;

/** Registration inside the rack pool (member -> directory, member -> rack). */
export interface PoolInternals {
	memberDirs: Map<string, { cwd: string }>;
	rackFor(member: string): RackProcess;
}

export const poolInternals = (pool: RackPool): PoolInternals => pool as unknown as PoolInternals;

// ---------------------------------------------------------------------------
// Probe script entry points
// ---------------------------------------------------------------------------

const PROBE_DIR = fileURLToPath(new URL("./_worktree-probes/", import.meta.url));
const LOADER = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));

/** A probe file's absolute path. */
export const probePath = (name: string): string => join(PROBE_DIR, name);

/** Build a node command line carrying the loader, for sites like git hooks that "cannot start a JS process". */
export function stripTypesProbeCommand(name: string, args: string[]): string {
	return [process.execPath, "--experimental-strip-types", "--import", LOADER, probePath(name), ...args]
		.map((part) => `'${part.replaceAll("'", "'\\''")}'`)
		.join(" ");
}

/** Start a probe and catch the "timeout reject": a case that only awaits close leaves no unhandled rejection behind. */
function startProbe(name: string, args: string[], env: Record<string, string> = {}, timeoutMs = 60_000): Probe {
	const probe = spawnProbe(probePath(name), { args, env, timeoutMs });
	probe.done.catch(() => {});
	return probe;
}

/** Create-worktree child: the `createWorktree` result goes to stdout (the parent asserts on it instead of guessing from the exit code). */
export const spawnCreateWorktreeProbe = (root: string, taskId = "t-race"): Probe =>
	startProbe("create-worktree.probe.ts", [root], { PI_WT_TASK_ID: taskId });

/** Create-worktree probe where two children line up then the gate opens (`ready-<tag>` -> `go` -> `out-<tag>`). */
export const spawnGatedCreateWorktreeProbe = (root: string, tag: string): Probe =>
	startProbe("gated-create-worktree.probe.ts", [root, tag], { PI_WT_TASK_ID: "t-seize" });

/** Prune probe: the result JSON is written to outFile. */
export const spawnPruneProbe = (root: string, outFile: string, env: Record<string, string> = {}): Probe =>
	startProbe("prune.probe.ts", [root, outFile], env);

/** Exclusive lock holder: `acquireProjectLock(lock, "exclusive", 0)` -> write signal -> wait ack -> release. */
export const spawnBusyLockProbe = (lock: string, signal: string, ack: string): Probe =>
	startProbe("busy-lock.probe.ts", [lock, signal, ack]);

interface DeptWorktreeResult {
	ok: boolean;
	created?: boolean;
	path?: string;
	message?: string;
}

export function spawnDeptWorktreeProbe(cwd: string, department = "研发部"): Probe {
	return startProbe("dept-worktree.probe.ts", [cwd, department]);
}

/** Run a probe and parse the JSON it wrote to stdout (carrying the real stderr on failure). */
export async function probeJson<T>(probe: Probe): Promise<T> {
	const result = await probe.done;
	try {
		return JSON.parse(result.stdout.trim()) as T;
	} catch {
		throw new Error(`the probe output is not JSON: ${result.stdout}\n  probe stderr: ${result.stderr}`);
	}
}

/** Department main-branch lazy-create probe (single process): the result is `ensureDepartmentWorktree`'s receipt fields. */
export const runDeptWorktreeProbe = async (cwd: string, department = "研发部"): Promise<DeptWorktreeResult> =>
	probeJson<DeptWorktreeResult>(spawnDeptWorktreeProbe(cwd, department));

/** The old placeholder timestamp is both stale and guaranteed to be older than this process, so the live pid inside really is reused (see the source case's note: after a long run this process is not newer than the placeholder). */
export const staleClaimTime = (): number =>
	Math.min(Date.now() - 11 * 60_000, Date.now() - process.uptime() * 1000 - 120_000) / 1000;

/** The placeholder file path (same `.<taskId>.claim` suffix). */
export const claimPath = (root: string, taskId: string): string => `${wt.worktreePath(root, taskId)}.claim`;

/**
 * Hard upper bound for the two test pause points (judged-then-seize, moved-then-return). A child waits at most this long for the parent's ack,
 * and timing out is a failure — unbounded waits are never allowed; the parent side has its own `waitForChildFile` budget as well.
 */
export const SEIZE_GATE_BUDGET_MS = 20_000;

/**
 * Stage a child process that is "already judged stale and is parked inside the seize window".
 *
 * The parent always decides when to act from a signal file the child writes: a fixed sleep misses the window under host load or a slow node cold start,
 * `bootDelayMs` only changes the test script's own startup pacing (simulating a cold start/load) and never affects the code under test.
 * `mode: "crash"` stages "explode before the module is read" (so the validation-failure diagnosis really carries stderr).
 */
export function spawnSeizeChild(
	dir: string,
	options: { bootDelayMs?: number; claimDelayMs?: number; restoreDelayMs?: number; mode?: "create" | "crash"; taskId?: string; outFile: string },
): { child: ChildProcess; signalFile: string; ackFile: string; restoreSignalFile: string; restoreAckFile: string } {
	// Both pause points are handshakes: the child writes a signal saying "I am parked in the window", and only continues once the parent has staged the site and written ack.
	const signalFile = join(dir, "seize-signal");
	const ackFile = join(dir, "seize-ack");
	const restoreSignalFile = join(dir, "seize-restore-signal");
	const restoreAckFile = join(dir, "seize-restore-ack");
	const probe = startProbe(
		"seize-child.probe.ts",
		[dir, options.outFile],
		{
			PI_WT_TASK_ID: options.taskId ?? "t-seize",
			PI_WT_SEIZE_MODE: options.mode ?? "create",
			PI_WT_SEIZE_BOOT_DELAY_MS: String(options.bootDelayMs ?? 0),
			PI_STEWARD_TEST_CLAIM_DELAY_MS: String(options.claimDelayMs ?? SEIZE_GATE_BUDGET_MS),
			PI_STEWARD_TEST_CLAIM_RESTORE_DELAY_MS: String(options.restoreDelayMs ?? SEIZE_GATE_BUDGET_MS),
			PI_STEWARD_TEST_CLAIM_SIGNAL_FILE: signalFile,
			PI_STEWARD_TEST_CLAIM_ACK_FILE: ackFile,
			PI_STEWARD_TEST_CLAIM_RESTORE_SIGNAL_FILE: restoreSignalFile,
			PI_STEWARD_TEST_CLAIM_RESTORE_ACK_FILE: restoreAckFile,
		},
		90_000,
	);
	return { child: probe.child, signalFile, ackFile, restoreSignalFile, restoreAckFile };
}

/** Parent confirmation: the site to stage inside the window is ready, the child may continue. */
export const ackSeize = (path: string): void => {
	writeFileSync(path, "1");
};

/** The child side's common tail: the worktree-race result goes to outFile whether it succeeded or failed, and the parent asserts on it rather than guessing from the exit code. */
export const seizeBody = (taskId: string): string => `createWorktree({ root: dir, taskId: ${JSON.stringify(taskId)} })`;

/**
 * There is only **one** absolute deadline (`deadlineAt`) for the budget: the ready and rackReady phases share it,
 * and the child's release gate derives its remaining time from it too. Giving each phase its own budget can drag a case to twice as long at worst.
 */
export const RACK_FIXTURE_BUDGET_MS = 45_000;
/**
 * A single case's watchdog must be longer than the whole budget, or an exhausted budget is first cut by the watchdog into "case timed out",
 * disguising "slow fixture startup" as an infinite loop and losing the precise diagnosis with pid/stderr.
 */
export const RACK_FIXTURE_WATCHDOG_MS = RACK_FIXTURE_BUDGET_MS * 2;

/** Wait for a signal file on the holder's same absolute deadline: `waitForChildFile` settles the remaining budget itself. */
export const waitForHolderFile = (holder: CheckoutHolder, path: string, label: string): Promise<string> =>
	waitForChildFile(path, holder.child, { timeoutMs: Math.max(0, holder.deadlineAt - Date.now()), label });

export interface CheckoutHolder {
	ready: string;
	rackReady: string;
	startRack: string;
	child: ChildProcess;
	exitCode: () => number | null;
	exited: Promise<void>;
	deadlineAt: number;
}

/**
 * Start a front-desk child process that hands the checkout to its rack: the handover advances through the ready / rackReady / startRack files,
 * and the handle and cleanup belong to the caller (each case stages its own site with no interference).
 * `budgetMs` is only shortened by negative-control cases (verifying the budget-exhausted diagnosis); it defaults to `RACK_FIXTURE_BUDGET_MS`.
 */
export function spawnCheckoutHolder(dir: string, budgetMs = RACK_FIXTURE_BUDGET_MS): CheckoutHolder {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "w1", role: "worker", department: "研发部" }]);
	saveTeam(paths, team);
	const files = {
		ready: join(paths.root, "worktree-owner-ready"),
		rackReady: join(paths.root, "worktree-rack-ready"),
		startRack: join(paths.root, "worktree-start-rack"),
	};
	// The same deadline for the entire wait: the child's release gate and both parent wait phases derive their remaining budget from it.
	const deadlineAt = Date.now() + budgetMs;
	const probe = startProbe(
		"checkout-holder.probe.ts",
		[dir, files.ready, files.rackReady, files.startRack],
		// The release gate uses the deadline the parent computed: when the budget changes (negative-control shortening included) the child follows.
		{ PI_STEWARD_TEST_HOLDER_DEADLINE_AT: String(deadlineAt) },
		120_000,
	);
	// stderr is piped rather than inherited: `waitForChildFile`'s failure diagnosis claims to carry stderr tail lines, but with
	// inherit it would only say "child stderr is empty"; piping lets this forward it to this process's own stderr.
	probe.child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	const exited = new Promise<void>((resolve) => probe.child.once("exit", () => resolve()));
	return { ...files, child: probe.child, exitCode: () => probe.child.exitCode, exited, deadlineAt };
}

/** Department main-branch fixture: a small roster on disk plus a runtime whose member directories are stripped to nothing. */
export interface DeptFixture {
	paths: StewardPaths;
	team: ReturnType<typeof loadTeam>;
	rt: StewardRuntime;
	tag: string;
}

export function deptFixture(dir: string, tag: string): DeptFixture {
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
		{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
	]);
	team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	trackRuntime(rt);
	return { paths, team, rt, tag };
}



/**
 * The context argument of a tool's `execute()`: the execute under test only reads `params` (`_id/signal/onUpdate/ctx` take no part),
 * but pi's `ToolDefinition.execute` signature demands an `ExtensionToolContext`, so cases uniformly supply this placeholder.
 */
export const TOOL_CTX = {} as unknown as ExtensionToolContext;

/**
 * For cases that must call a tool per cwd: the execute under test only reads `ctx.cwd`, the rest of the fields are placeholders per the SDK types.
 */
export const toolCtx = (cwd: string): ExtensionToolContext => ({ cwd }) as unknown as ExtensionToolContext;

/**
 * Plain text of a tool receipt: `ImageContent` has no `text`, so like a missing `content` it concatenates as an empty string.
 */
export const contentText = (result: { readonly content?: ReadonlyArray<unknown> }): string =>
	(result.content ?? [])
		.map((part) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");

/**
 * A tool receipt's `details`: tools under test return a multi-shape union per branch, and cases read only the criterion fields.
 */
export const detailOf = (result: { readonly details?: unknown }): Record<string, unknown> =>
	(result.details ?? {}) as Record<string, unknown>;

/** Take the success branch of a `{ ok }` structured result: the failure branch throws the message the code under test supplies. */
export function okOf<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
	if (!result.ok) {
		const message = "message" in result && typeof result.message === "string" ? result.message : "";
		throw new Error(message || "the structured result should succeed");
	}
	return result as Extract<T, { ok: true }>;
}

/** Take a record that must exist: a missing one is a broken site, so it throws rather than silently becoming undefined. */
export function recordOf<T>(record: T | undefined, label: string): T {
	if (record === undefined) throw new Error(`${label}: the worktree record is missing`);
	return record;
}

/** Take the reason of a rejection result: a missing one is a broken site, so it throws rather than silently becoming an empty string. */
export function reasonOf(result: { readonly reason?: string }, label: string): string {
	if (!result.reason) throw new Error(`${label}: the refusal result is missing a reason`);
	return result.reason;
}

/** Take the isolation branch of a `{ isolation }` structured result: when not isolated, throw the reason the code under test supplies. */
export function isolateOf<T extends { isolation: boolean }>(result: T): Extract<T, { isolation: true }> {
	if (!result.isolation) {
		const reason = "reason" in result && typeof result.reason === "string" ? result.reason : "";
		throw new Error(reason || "the structured result should be isolated");
	}
	return result as Extract<T, { isolation: true }>;
}

/**
 * A manually released promise: the test side's lib has no `Promise.withResolvers`, and call sites often want "release without a value",
 * so `resolve`'s parameter is optional here.
 */
export function withResolvers<T = void>(): { promise: Promise<T>; resolve: (value?: T) => void; reject: (reason?: unknown) => void } {
	const deferred: { promise: Promise<T>; resolve: (value?: T) => void; reject: (reason?: unknown) => void } = {
		promise: new Promise<T>(() => {}),
		resolve: () => {},
		reject: () => {},
	};
	deferred.promise = new Promise<T>((resolve, reject) => {
		deferred.resolve = (value?: T) => resolve(value as T);
		deferred.reject = reject;
	});
	return deferred;
}

/** Start a local OpenAI-compatible stub model service, returning baseUrl and a closer (shared by real-rack cases). */
export async function startStubModel(
	handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
	const server = createServer(async (request, response) => {
		await handler(request, response);
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error(`the stub server got no port: ${JSON.stringify(address)}`);
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}

/** Read the role and plain text of the last message in the stub request body (what the model answers from). */
export async function lastMessage(request: IncomingMessage): Promise<{ role?: string; text: string }> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
		messages?: Array<{ role?: string; content?: unknown }>;
	};
	const last = parsed.messages?.at(-1);
	const content = last?.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content
						.map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
						.join("\n")
				: "";
	return { role: last?.role, text };
}

/** One OpenAI-compatible SSE chunk. */
export const sseFrame = (id: string, delta: Record<string, unknown>, finish: string | null): string =>
	`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: id, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** Write a complete reply back to the stub response (the first frame carries delta, the last carries finish_reason). */
export const sseReply = (response: ServerResponse, id: string, delta: Record<string, unknown>, finish: string): void => {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.end(`${sseFrame(id, { role: "assistant", ...delta }, null)}${sseFrame(id, {}, finish)}data: [DONE]\n\n`);
};

/**
 * Assemble the minimal dependencies that really run `runStewardCommand`: `notify` text is collected into `notes` (for prompting assertions),
 * `confirm` defaults to always true, and `ui`/`reviewPendingHire` get empty implementations (unused by the member-side command surface).
 */
export function stewardCommandDeps(options: {
	dir: string;
	runtime: StewardRuntime;
	notes: string[];
	resetAll?: () => void;
	confirm?: () => Promise<boolean>;
}): StewardCommandDeps {
	const { dir, runtime, notes, resetAll = () => {}, confirm = async () => true } = options;
	return {
		runtime,
		ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string) => {
					notes.push(text);
				},
				confirm,
			},
		},
		resetAll,
		reviewPendingHire: async () => {},
	};
}

/** The worktree record's base commit: always written when creating a worktree, so a missing one is a broken site and is reported rather than silently becoming undefined. */
export function baseCommitOf(record: WorktreeRecord, label: string): string {
	if (!record.baseCommit) throw new Error(`${label}: the worktree record is missing baseCommit (${record.taskId})`);
	return record.baseCommit;
}

/** Main-directory snapshot: undefined when not a git repository or when the read fails, so cases must block it explicitly instead of comparing an empty snapshot. */
export function snapshotOf(dir: string): wt.WorkingTreeSnapshot {
	const snapshot = wt.snapshotWorkingTree(dir);
	if (!snapshot) throw new Error(`a main-directory snapshot of ${dir} should be obtainable`);
	return snapshot;
}

/** The success receipt of department main-branch lazy create (after discriminated-union narrowing). */
export type DeptEnsureOk = Extract<ReturnType<StewardRuntime["ensureDepartmentWorktree"]>, { ok: true }>;

/**
 * Assert that department main-branch lazy create succeeded and take the receipt: on failure throw an error carrying the message,
 * which is both a type narrowing and a diagnostic (never hiding the failure behind `!` or an assertion).
 */
export function deptEnsured(
	rt: StewardRuntime,
	department = "研发部",
	options?: Parameters<StewardRuntime["ensureDepartmentWorktree"]>[1],
): DeptEnsureOk {
	const result = rt.ensureDepartmentWorktree(department, options);
	if (!result.ok) throw new Error(`lazily creating the department main branch should succeed: ${result.message}`);
	return result;
}

/** The receipt of a successful isolated worktree create (after discriminated-union narrowing). */
export type IsolateOk = Extract<ReturnType<WorktreeCoordinator["isolateFor"]>, { isolation: true }>;

/** Assert that isolated worktree create took effect and take the receipt, with the rejection reason going into the diagnostic. */
export function isolated(result: ReturnType<WorktreeCoordinator["isolateFor"]>): IsolateOk {
	if (!result.isolation) throw new Error(`the task should create an isolated worktree: ${result.reason}`);
	return result;
}

export const deptIndexFile = (paths: StewardPaths, taskId: string = wt.departmentWorktreeId("研发部")): string =>
	join(paths.root, "worktree-index", `${taskId}.json`);

/** Remove a temporary directory (the fixture already registers reclamation; this is only for clearing the site early inside a case). */
export const dropDir = (dir: string): void => {
	rmSync(dir, { recursive: true, force: true });
};

/** Register a child process for afterEach reclamation (for cases that take over the handle themselves). */
export const trackProbeChild = (child: ChildProcess): ChildProcess => trackChild(child);
