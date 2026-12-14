/**
 * Domain B (`task-ledger-persist`) shared fixture: ledger reads/writes, delivery observation, cross-process locking, legacy-package snapshots and site restoration.
 * Three invariants that cannot be inlined: `holdLockElsewhere` must use a real child process with `BEGIN EXCLUSIVE` (same-process re-entry would let it through);
 * `seedLedger` (whole-table overwrite) and `appendLedger` (read-modify-append) stay separate so a row `queueTask` just wrote is never wiped;
 * the `openSnapshotFront`/`stopSnapshotFront` pair must always be used together. Probes always go through `spawnProbe` + `ts-loader.mjs`.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import {
	reportFile,
	type StewardPaths,
	stewardPaths,
} from "../../src/project/paths.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import type {
	DiskLedgerRead,
	DiskTaskRecord,
} from "../../src/rack/member-tasks.ts";
import {
	loadDiskTaskRecords,
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	readMemberTasksFromDisk,
} from "../../src/rack/member-tasks.ts";
import {
	ensureDirs,
	hireMembers,
	loadTeam,
	saveTeam,
} from "../../src/team/team.ts";
import type { Member, Team } from "../../src/team/types.ts";
import { createGetTaskTool } from "../../src/tools/boss/get-task.ts";
import type { TaskLifecycleState } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { DeliveryController } from "../../src/workflow/runtime-delivery.ts";
import type { TaskController } from "../../src/workflow/runtime-tasks.ts";
import type {
	QueuedTask,
	ReloadTask,
	StewardRuntimeOptions,
} from "../../src/workflow/runtime-types.ts";
import type {
	LegacyAssignedRead,
	TaskRunSnapshot,
	TaskStore,
	TaskStoreMutation,
	UnifiedTaskRecord,
} from "../../src/workflow/task-store.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import type { TaskUsageTracker } from "../../src/workflow/task-usage.ts";
import type { WaitBarrierManager } from "../../src/workflow/wait-barrier.ts";
import type {
	GitOutcome,
	WorktreeRecord,
} from "../../src/workflow/worktree.ts";
import { git } from "../../src/workflow/worktree.ts";
import type { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import {
	freshProject,
	trackRuntime,
	trackTempDir,
} from "../helpers/fixture.ts";

declare global {
	/**
	 * Node 22's `lib` still stops at ES2022 (`Promise.withResolvers` only entered `lib` in ES2024),
	 * while the host runtime (engines: >=22.19.0) has had it for long — declare the host capability in the fixture layer instead of hand-writing a deferred for the types.
	 */
	interface PromiseConstructor {
		withResolvers<T>(): Deferred<T>;
	}
}

/** The tool-execution ctx has only optional "read session/model"-ish fields: ledger cases need no real session, an empty shell is enough. */
export function toolContext(): ExtensionToolContext {
	return {} as ExtensionToolContext;
}

export interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly resolve: (value?: T | PromiseLike<T>) => void;
	readonly reject: (reason?: unknown) => void;
}

/** Assertion-style narrowing: `expect(x !== undefined, msg).toBe(true)` cannot narrow for TS, so this is used at the declaration site. */
export function expectDefined<T>(
	value: T | null | undefined,
	message?: string,
): NonNullable<T> {
	expect(value, message).toBeDefined();
	// An assertion function cannot return: this is an ordinary function. `expect` owns the throwing path; the return only narrows the declared type.
	return value as NonNullable<T>;
}

export interface LedgerFixture {
	readonly dir: string;
	readonly paths: StewardPaths;
	readonly team: Team;
}

// ---------------------------------------------------------------- runtime internals view

/** Private members the tests need to poke (not exported by production code; the test side narrows through a structural view to avoid `as any`). */
export interface RuntimeWiring {
	readonly tasks: TaskController;
	readonly delivery: DeliveryController;
	readonly taskStore: TaskStore;
	readonly pending: Map<string, PendingEntry>;
	readonly concurrentTasks: Set<string>;
	readonly taskPromises: Map<string, Promise<void>>;
	readonly taskQueues: Map<string, Promise<void>>;
	readonly worktrees: WorktreeCoordinator;
	readonly waitBarriers: WaitBarrierManager;
	readonly options: StewardRuntimeOptions;
	readonly usageTracker: TaskUsageTracker;
	closing: boolean;
}

/** Take the public surface only (`keyof StewardRuntime` naturally excludes private members), then layer the internal view the tests need. */
type StewardRuntimePublic = { [K in keyof StewardRuntime]: StewardRuntime[K] };

export type RuntimeInternals = StewardRuntimePublic & RuntimeWiring;

export function runtimeInternals(runtime: StewardRuntime): RuntimeInternals {
	return runtime as unknown as RuntimeInternals;
}

/** The pool's private surface (`memberDirs`/`eventHandlers` are both private members; cases only stage directories and never touch behaviour). */
export interface PoolInternals {
	readonly eventHandlers: Array<(member: string, event: unknown) => void>;
	readonly memberDirs: Map<string, { cwd: string; worktreeLock?: unknown }>;
}

export function poolInternals(pool: unknown): PoolInternals {
	return pool as PoolInternals;
}

/** `TaskController`'s public surface plus the private settlement entry point the tests need. */
type TaskControllerInternals = {
	[K in keyof TaskController]: TaskController[K];
} & {
	settleDeliveredReport: (input: {
		taskId: string;
		pending: PendingEntry;
		reportPath: string;
		startedAt: number;
		cleanupWarning: string | undefined;
	}) => void;
	executeTaskBody: (
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
	) => Promise<void>;
	startRework: (
		taskId: string,
		plan: unknown,
		reportPath: string,
	) => string | undefined;
};

export function tasksInternals(tasks: TaskController): TaskControllerInternals {
	return tasks as unknown as TaskControllerInternals;
}

/** The ledger row's `run` snapshot: every case's precondition requires it, so a missing one means a broken fixture. */
export function runOf(
	row: UnifiedTaskRecord,
	why = "The ledger line must carry the run snapshot",
): TaskRunSnapshot {
	return expectDefined(row.run, why);
}

/** Roster members (used to narrow when names are hard-coded, so no site repeats the precondition assertion). */
export function memberOf(team: Team, name: string): Member {
	return expectDefined(
		team.members[name],
		`Precondition: ${name} must be on roster`,
	);
}

/** Success-branch narrowing: `ok:false` throws outright, so assertions can read `taskId`/`state`/`reactivated`/`outcome`. */
export function okResult<T extends { ok: boolean; message: string }>(
	result: T,
	label: string,
): Extract<T, { ok: true }> {
	if (!result.ok) throw new Error(`${label}：${result.message}`);
	return result as Extract<T, { ok: true }>;
}

/** The text of the tool receipt's `content[0]` (narrowing `TextContent | ImageContent`; non-text becomes an empty string). */
export function firstText(
	content: string | readonly { type?: string; text?: string }[] | undefined,
): string {
	if (typeof content === "string") return content;
	const first = content?.[0];
	return first !== undefined &&
		(first.type === undefined || first.type === "text")
		? (first.text ?? "")
		: "";
}

/** The parameter row of `resumeTasks`: an in-memory pending's `cancellation` is never persisted, so it is dropped here. */
export function reloadRow(
	taskId: string,
	overrides: Partial<PendingEntry> = {},
): ReloadTask {
	const { cancellation: _cancellation, ...rest } = queuedTaskOf({
		taskId,
		target: "w1",
		assigner: "boss",
		text: `Task body for ${taskId}`,
		cancellation: new AbortController(),
		...overrides,
	});
	return rest as ReloadTask;
}

/** The two return shapes used when overriding `runTask` (a failed `TaskOutcome` carries an empty text too). */
export function doneOutcome(text = "Done"): TaskOutcome {
	return { status: "done", text };
}

export function failedOutcome(error: string): TaskOutcome {
	return { status: "failed", text: "", error };
}

/** Turn a hand-made pending row into the `QueuedTask` `queueTask` wants (only the host-required fields are filled in). */
export function queuedTaskOf(
	pending: PendingEntry,
	overrides: Partial<QueuedTask> = {},
): QueuedTask {
	return {
		...pending,
		cancellation: pending.cancellation,
		sender: pending.sender ?? pending.assigner,
		generation: pending.generation ?? 1,
		acceptedAt: pending.acceptedAt ?? 1,
		...overrides,
	} as QueuedTask;
}

/** Get a row from the ledger/map: a missing one is a failure (narrows `Map.get`'s `undefined`). */
export function mustGet<V>(
	map: ReadonlyMap<string, V>,
	key: string,
	why = "Precondition: this row must be in the map",
): V {
	return expectDefined(map.get(key), why);
}

/** The success branch of a disk read (`DiskLedgerRead` is a discriminated union; the failure state has no tasks). */
export function diskTasks(read: DiskLedgerRead): readonly DiskTaskRecord[] {
	if (!read.ok)
		throw new Error(
			`Precondition: disk read must succeed, actually failed: ${read.reason}`,
		);
	return read.tasks;
}

/** The loose body fed straight to `queueTask`: cases write dispatch rows with all fields (the old mjs convention), stripped here. */
export function looseQueuedTask<T = QueuedTask>(input: object): T {
	// Only fill in the `cancellation` default and pass every other field through: both hand-made pending rows and `queueTask` arguments copy the fields the case provides.
	return {
		cancellation: new AbortController(),
		...(input as Record<string, unknown>),
	} as unknown as T;
}

/** Narrow an unknown error caught by `catch` to `Error` (plus the `reason` field read by lock-busy and similar scenarios). */
export function asError(caught: unknown): Error & { readonly reason?: string } {
	if (caught instanceof Error)
		return caught as Error & { readonly reason?: string };
	return new Error(String(caught));
}

/** A hand-made pending row: cases fill in only the fields they care about; deliberately not `extends QueuedTask` (that side's required fields are not the same thing as the observable surface). */
export interface PendingEntry {
	taskId: string;
	target: string;
	assigner: string;
	text: string;
	cancellation: AbortController;
	generation?: number;
	sender?: string;
	acceptedAt?: number;
	reworkPrompt?: string;
	reworkWorktree?: WorktreeRecord;
	priorReportKey?: string;
	dirReady?: boolean;
	settledByFinish?: boolean;
	resumedBeforeDelivery?: boolean;
	resuming?: boolean;
	started?: { at: number; worktree?: { path: string; createdAt: number } };
	readonly [extra: string]: unknown;
}

// ---------------------------------------------------------------- delivery observation

export interface DeliveryOptions {
	taskId?: string;
	settlesTask?: boolean;
	deferrable?: boolean;
}

export interface ObservedAnnouncement {
	readonly text: string;
	readonly urgent: boolean | undefined;
	readonly opts: DeliveryOptions | undefined;
	readonly dir?: string | undefined;
}

export interface ObservedInsert {
	readonly name: string;
	readonly text: string;
	readonly dir?: string | undefined;
	readonly deliveryId?: string | undefined;
	readonly opts?: DeliveryOptions | undefined;
}

export interface DeliveryObservations {
	readonly announced: ObservedAnnouncement[];
	readonly inserts: ObservedInsert[];
	/** Attached by a case when the prompt itself must be watched (the verbatim entries recorded by the `runTask` override). */
	prompts?: readonly (ObservedInsert | string)[];
}

export interface DirObservations {
	readonly inserts: ObservedInsert[];
	readonly prompts: ObservedInsert[];
}

// ---------------------------------------------------------------- ledger reads and writes

/** The body criterion for a rework kickoff prompt: the earlier merged section rides along with the prompt, the latest section lives in the ledger's `lastReworkText` and must not be duplicated. */
export function reworkPromptReaches(
	prompt: string,
	row: UnifiedTaskRecord | undefined,
	body: string,
): boolean {
	const inPrompt = prompt.includes(body);
	const inLedger = Boolean(row?.lastReworkText?.includes(body));
	return prompt.includes("get_task") && inPrompt !== inLedger;
}

/** One task's shared fixture: w1 writes for this department, m_fix is its manager. */
export function buildTeam({
	paths,
	team,
}: Pick<LedgerFixture, "paths" | "team">): void {
	hireMembers(team, paths, [
		{
			name: "m_fix",
			codename: "Lao Zhou",
			role: "manager",
			department: "Fix section",
		},
		{ name: "w1", codename: "Ayan", role: "worker", department: "Fix section" },
		{
			name: "w2",
			codename: "Aqing",
			role: "worker",
			department: "Fix section",
		},
	]);
	saveTeam(paths, team);
}

/** **Whole-table overwrite** (only for building a ledger from scratch); cases write just the fields they care about, the rest defaulted the way the old mjs "write verbatim" convention did. */
export type LedgerSeed = Omit<Partial<UnifiedTaskRecord>, "state"> & {
	readonly taskId: string;
	/** Cases often spread `state: string` from elsewhere (the old mjs wrote it verbatim); on disk it is narrowed by lifecycle again. */
	state?: TaskLifecycleState | string;
};

function fullRecord(paths: StewardPaths, seed: LedgerSeed): UnifiedTaskRecord {
	return {
		reportPath: reportFile(paths, seed.taskId),
		createdAt: 1,
		...(seed as Partial<UnifiedTaskRecord>),
	} as UnifiedTaskRecord;
}

export function seedLedger(
	paths: StewardPaths,
	records: readonly LedgerSeed[],
): void {
	const ledger = new Map<string, UnifiedTaskRecord>();
	for (const rec of records) ledger.set(rec.taskId, fullRecord(paths, rec));
	writeTaskLedger(paths, ledger);
}

/**
 * **Read-modify-append**: it is mandatory when the member already holds a running head task (`queueTask` has written the row),
 * otherwise that row gets wiped along with everything else and later turns are blocked by the guard as "that task is no longer in the ledger".
 */
/** Take the reason out of a degraded (not persisted) result (`undefined` when `applied: true`, so assertions can compare directly). */
export function unpersistedReason(
	result: TaskStoreMutation<unknown> | Error,
): string | undefined {
	if (result instanceof Error)
		return (result as Error & { readonly reason?: string }).reason;
	return result.applied ? undefined : result.reason;
}

/** Run a block that is expected to throw and narrow it into an error object; fail when nothing was thrown so a case is never silently let through. */
export async function failureOf(
	run: () => Promise<unknown>,
	label: string,
): Promise<ReturnType<typeof asError>> {
	try {
		await run();
	} catch (caught) {
		return asError(caught);
	}
	throw new Error(
		`${label}: expected to throw, actually returned successfully`,
	);
}

/** The synchronous twin of `failureOf`: same criterion for the places `await` does not fit (fails when nothing is thrown). */
export function failureOfSync(
	run: () => unknown,
	label: string,
): ReturnType<typeof asError> {
	try {
		run();
	} catch (caught) {
		return asError(caught);
	}
	throw new Error(
		`${label}: expected to throw, actually returned successfully`,
	);
}

/** The smallest discriminable `TaskRunSnapshot` (sender/generation/acceptedAt are the three required fields). */
export function runSnapshot(
	parts: Partial<TaskRunSnapshot> & { sessionId?: string } = {},
): TaskRunSnapshot {
	return { sender: "boss", generation: 1, acceptedAt: 1, ...parts };
}

/** A v2 record with every field present (a case may edit fields in place; each call returns a fresh object). */
export function ledgerRecord(
	paths: StewardPaths,
	taskId: string,
	overrides: Partial<LedgerSeed> = {},
): UnifiedTaskRecord {
	return fullRecord(paths, {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: `Task body for ${taskId}`,
		state: "active",
		...overrides,
	});
}

export interface LedgerHeaderView {
	readonly tasks: readonly UnifiedTaskRecord[];
	readonly legacyMigrated: readonly string[];
	readonly legacyUnverified: readonly string[];
}

/** A read-only view of the raw v2 ledger header on disk (for judging "persisted or not": never written, never merged with a legacy package). */
export function ledgerHeader(paths: StewardPaths): LedgerHeaderView {
	const parsed = JSON.parse(readFileSync(paths.tasks, "utf8")) as {
		tasks?: readonly UnifiedTaskRecord[];
		legacyMigrated?: readonly string[];
		legacyUnverified?: readonly string[];
	};
	return {
		tasks: parsed.tasks ?? [],
		legacyMigrated: parsed.legacyMigrated ?? [],
		legacyUnverified: parsed.legacyUnverified ?? [],
	};
}

export function appendLedger(
	paths: StewardPaths,
	records: readonly LedgerSeed[],
): void {
	const ledger = readTaskLedger(paths);
	for (const rec of records) ledger.set(rec.taskId, fullRecord(paths, rec));
	writeTaskLedger(paths, ledger);
}

export function ledgerIds(paths: StewardPaths): string[] {
	return [...readTaskLedger(paths).keys()];
}

/** The ledger's raw bytes: compare with `Buffer.equals`, since `===` compares references and is always false. */
export function ledgerBytes(paths: StewardPaths): Buffer | undefined {
	return existsSync(paths.tasks) ? readFileSync(paths.tasks) : undefined;
}

export function sameBytes(
	a: Buffer | undefined,
	b: Buffer | undefined,
): boolean {
	if (a === undefined || b === undefined) return a === b;
	return Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : false;
}

export function sha256(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * Build a "real write failure": `writeTaskLedger` goes through `writeJsonAtomic`, writing `${path}.${pid}.tmp` then renaming.
 * Turning the tmp path into a directory first makes the temp write fail with EISDIR/EACCES while **reading the ledger keeps working** — that is the write-broken case;
 * replacing `tasks.json` with a directory instead would hit the read-broken case first (which is E1's scenario).
 */
export function breakLedgerWrite(paths: StewardPaths): () => void {
	const tmp = `${paths.tasks}.${process.pid}.tmp`;
	rmSync(tmp, { force: true, recursive: true });
	mkdirSync(tmp, { recursive: true });
	return () => rmSync(tmp, { force: true, recursive: true });
}

/** Isolated rework needs a real worktree: a throwaway git repository plus paths/team shaped like `freshProject`'s. */
export function freshGitProject(tag: string): LedgerFixture {
	const dir = freshGitRepo(tag);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

/** Create a throwaway git repository (one commit and one branch) that cleans itself up on exit. */
function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	writeFileSync(join(dir, "README.md"), "hello\n");
	for (const args of [
		["init", "-q", "-b", "main"],
		["config", "user.email", "t@example.com"],
		["config", "user.name", "t"],
		["config", "commit.gpgsign", "false"],
		["add", "-A"],
		["commit", "-q", "-m", "init"],
	]) {
		const outcome: GitOutcome = git(dir, args ?? []);
		if (!outcome.ok)
			throw new Error(`git ${args?.join(" ")} failed: ${outcome.stderr}`);
	}
	return dir;
}

// ---------------------------------------------------------------- fake rack

/** Replace the real rack with a fake reply that does not block the event loop; tests only care about the ledger path. */
export function stubPool(raw: StewardRuntime | RuntimeInternals): void {
	const runtime = runtimeInternals(raw as StewardRuntime);
	runtime.pool.say = async () => {};
	runtime.pool.insert = async () => "";
	runtime.pool.setContext = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "Done" });
}

// ---------------------------------------------------------------- cross-process lock

export interface HeldLock {
	readonly ok: boolean;
	release(): Promise<void>;
}

/**
 * Another process really holds the project state lock with `BEGIN EXCLUSIVE`.
 *
 * The child does not run `ensureDirs`: this process must create the lock directory first, or `DatabaseSync` fails with ENOENT.
 */
export async function holdLockElsewhere(
	paths: StewardPaths,
): Promise<HeldLock> {
	mkdirSync(paths.locks, { recursive: true });
	const lockPath = join(paths.locks, "state.sqlite");
	const probe = spawnProbe(probeScript("hold-state-lock.probe.ts"), {
		args: [lockPath],
	});
	const child = probe.child;
	const held = await Promise.race([
		new Promise<boolean>((resolve) =>
			child.stdout?.once("data", () => resolve(true)),
		),
		new Promise<boolean>((resolve) =>
			child.once("error", () => resolve(false)),
		),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
	]);
	child.stdout?.resume();
	child.stderr?.resume();
	return {
		ok: held,
		release: async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM");
				await new Promise<void>((resolve) =>
					child.once("exit", () => resolve()),
				);
			}
		},
	};
}

export function probeScript(name: string): string {
	return fileURLToPath(new URL(`./_ledger-probes/${name}`, import.meta.url));
}

/** Lock-busy fast path: the retry budget starts at zero so a case never really waits 500ms. */
export const NO_RETRY: Readonly<{ attempts: number; intervalMs: number }> = {
	attempts: 0,
	intervalMs: 0,
};

// ---------------------------------------------------------------- delivery observation

/** Capture delivery results: boss-direct and member-direct are recorded separately so routing assertions have something to look at. */
export function observeDelivery(
	raw: StewardRuntime | RuntimeInternals,
): DeliveryObservations {
	const runtime = runtimeInternals(raw as StewardRuntime);
	const announced: ObservedAnnouncement[] = [];
	const inserts: ObservedInsert[] = [];
	runtime.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
		// The stub records instead of routing; report "routed" so marker-settling callers behave like the durable queue path.
		return true;
	};
	runtime.pool.insert = async (name, text, deliveryId) => {
		inserts.push({ name, text, deliveryId });
		return "";
	};
	return { announced, inserts };
}

/**
 * The possible landing spots of a rework body: merged into the batch-inserted message (`pool.insert`) or turned into the rework turn's prompt (`pool.runTask`).
 * Both count as "delivered", but exactly once — and not even once when nothing was persisted.
 */
export function assertTalkDelivered(
	observations: {
		readonly inserts: readonly ObservedInsert[];
		readonly prompts?: readonly (ObservedInsert | string)[];
	},
	label: string,
): void {
	const { inserts, prompts = [] } = observations;
	const count = inserts.length + prompts.length;
	expect(
		count,
		`${label}: body must be delivered exactly once (insert=${JSON.stringify(inserts.map((i) => i.name))}, prompts=${prompts.length})`,
	).toBe(1);
}

export function assertUnregisteredDone(
	observations: DeliveryObservations & { readonly warnings: string[] },
	{ extraText }: { extraText?: string } = {},
): string {
	const { announced, inserts } = observations;
	// A cross-level critical also copies the manager, so only the done receipt itself is counted.
	const delivered = [
		...announced.map((a) => a.text),
		...inserts.map((i) => i.text),
	].filter((t) => t.includes("[report/done"));
	expect(
		delivered.length,
		`there must be exactly one done receipt: ${JSON.stringify(delivered)}`,
	).toBe(1);
	const text = delivered[0] ?? "";
	expect(
		text.includes("[report/done"),
		`still uses the done header: ${text}`,
	).toBeTruthy();
	expect(
		!text.includes("submitted for acceptance"),
		`When unregistered, must not claim "submit for acceptance": ${text}`,
	).toBeTruthy();
	expect(
		text.includes("delivery unregistered · not settled"),
		`header must be tri-state: ${text}`,
	).toBeTruthy();
	expect(
		text.includes("reason=no-op"),
		`The description must indicate reason=no-op: ${text}`,
	).toBeTruthy();
	expect(
		text.includes("body is only the delivery content"),
		`Must declare body is delivery content only: ${text}`,
	).toBeTruthy();
	expect(
		!text.includes("finish_task({ taskId:"),
		`When unregistered, doneHint must not appear: ${text}`,
	).toBeTruthy();
	if (extraText !== undefined) {
		expect(
			text.includes(extraText),
			`Body must contain ${extraText}: ${text}`,
		).toBeTruthy();
	}
	expect(
		observations.warnings.length,
		`Must have at least one warning: ${JSON.stringify(observations.warnings)}`,
	).toBeGreaterThanOrEqual(1);
	expect(
		observations.warnings.some(
			(w) =>
				w.includes("the ledger row is gone") || w.includes("ownership changed"),
		),
		`no-op warning must name the cause: ${JSON.stringify(observations.warnings)}`,
	).toBeTruthy();
	return text;
}

export function assertNotSettled(observations: DeliveryObservations): void {
	const opts = [
		...observations.announced.map((a) => a.opts),
		...observations.inserts.map((i) => i.opts),
	].filter((o): o is DeliveryOptions => o !== undefined);
	// On member-direct delivery settle is collected by waitBarriers, so the criterion here is boss-direct opts or no opts at all.
	const settles = opts.filter((o) => o.settlesTask === true);
	expect(
		observations.announced.length === 0 || settles.length === 0,
		`When unregistered, settlesTask must not be true: ${JSON.stringify(opts)}`,
	).toBeTruthy();
}

export interface ObservedInsertWithOpts extends ObservedInsert {
	readonly opts?: DeliveryOptions | undefined;
}

/** The uniform "unregistered done receipt" row: only the fields routing and the ledger require. */
export function noopRow(
	paths: StewardPaths,
	{
		taskId,
		target,
		assigner,
		department,
	}: Pick<UnifiedTaskRecord, "taskId" | "target" | "assigner"> & {
		department?: string;
	},
): UnifiedTaskRecord {
	return {
		taskId,
		target,
		assigner,
		assignerLabel: assigner,
		...(department ? { assignerDepartment: department } : {}),
		text: "no-op receipt",
		state: "active",
		reportPath: reportFile(paths, taskId),
		createdAt: 1,
		generation: 1,
	};
}

// ---------------------------------------------------------------- site observation

/**
 * Record deliveries/turns together with "the directory the member was in at delivery time".
 * `stubPool` has already replaced `insert`/`runTask` with stubs; this wraps the stubs one more layer to observe without changing behaviour.
 */
export function observeDirs(
	raw: StewardRuntime | RuntimeInternals,
): DirObservations {
	const runtime = runtimeInternals(raw as StewardRuntime);
	const inserts: ObservedInsert[] = [];
	const prompts: ObservedInsert[] = [];
	const realInsert = runtime.pool.insert.bind(runtime.pool);
	runtime.pool.insert = async (name, text, deliveryId, streaming) => {
		inserts.push({ name, text, dir: runtime.pool.memberDir(name) });
		return realInsert(name, text, deliveryId, streaming);
	};
	const realRunTask = runtime.pool.runTask.bind(runtime.pool);
	runtime.pool.runTask = async (name, text, timeoutMs) => {
		prompts.push({ name, text, dir: runtime.pool.memberDir(name) });
		return realRunTask(name, text, timeoutMs);
	};
	return { inserts, prompts };
}

/** A hand-made "live turn" pending: the ledger row is active and this process's pending is already started (optionally with dirReady). */
export function liveRoundPending(
	taskId: string,
	wtRec: Pick<WorktreeRecord, "path" | "createdAt"> | undefined,
	options: { generation?: number; dirReady?: boolean; prompt?: string } = {},
): PendingEntry {
	const { generation, dirReady, prompt } = options;
	const started = {
		at: 1_700_000_001_000,
		...(wtRec
			? { worktree: { path: wtRec.path, createdAt: wtRec.createdAt } }
			: {}),
	};
	return {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Body",
		...(generation === undefined ? {} : { generation }),
		cancellation: new AbortController(),
		...(prompt ? { reworkPrompt: prompt } : {}),
		...(wtRec ? { reworkWorktree: wtRec as WorktreeRecord } : {}),
		started,
		...(dirReady ? { dirReady: true } : {}),
	};
}

/**
 * Fence for race one: block `syncMemberContext` to open the real await window between "already registered" and "not yet queued".
 * Only after the first talk walks into that window can the second talk hit the stale "no in-memory pending" state.
 */
export function fenceSyncMemberContext(
	raw: StewardRuntime | RuntimeInternals,
): { entered: Promise<void>; release: () => void } {
	const runtime = runtimeInternals(raw as StewardRuntime);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const realSync = runtime.syncMemberContext.bind(runtime);
	let fenced = false;
	runtime.syncMemberContext = async (name, reanchor) => {
		if (!fenced) {
			fenced = true;
			entered.resolve();
			await release.promise;
		}
		return realSync(name, reanchor);
	};
	return { entered: entered.promise, release: () => release.resolve() };
}

/** Whether the path is a directory (zero side effects: stat only). */
export function statIsDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** Stage a site where "A has submitted and awaits review while the member is occupied by B in B's worktree"; returns B's gate. */
export async function parkCompletedAAndBusyB(
	fixture: LedgerFixture,
	rt: RuntimeInternals,
	aId: string,
	bId: string,
): Promise<{
	bGate: Deferred<void>;
	aEntered: Deferred<void>;
	runs: ObservedRun[];
	wtA: WorktreeRecord;
}> {
	const bGate = Promise.withResolvers<void>();
	const bEntered = Promise.withResolvers<void>();
	const aEntered = Promise.withResolvers<void>();
	const runs: ObservedRun[] = [];
	let runIndex = 0;
	rt.pool.runTask = async (name, prompt) => {
		runIndex += 1;
		const taskId = runIndex === 1 ? aId : runIndex === 2 ? bId : aId;
		runs.push({
			index: runIndex,
			name,
			prompt,
			dir: rt.pool.memberDir(name),
			state: readTaskLedger(fixture.paths).get(taskId)?.state,
		});
		if (runIndex === 1)
			return { status: "done", text: "A first round complete" };
		if (runIndex === 2) {
			bEntered.resolve();
			await bGate.promise;
			return { status: "done", text: "B complete" };
		}
		aEntered.resolve();
		return { status: "done", text: "A rework complete" };
	};
	const createdA = await rt.insert("w1", "Task A: first-round body", {
		taskId: aId,
		isolate: true,
	});
	expect(
		createdA.taskId,
		`Precondition: A task creation succeeds: ${JSON.stringify(createdA)}`,
	).toBe(aId);
	await rt.settlePending(5000);
	const wtA = expectDefined(
		rt.worktreeOf(aId),
		"Precondition: A must retain the original worktree",
	);
	expect(
		wtA && readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
		"Precondition: A must have submitted report awaiting acceptance and retain the original worktree",
	).toBeTruthy();
	const createdB = await rt.insert("w1", "Task B: occupies the same member", {
		taskId: bId,
		isolate: true,
	});
	expect(
		createdB.taskId,
		`Precondition: B task creation succeeds: ${JSON.stringify(createdB)}`,
	).toBe(bId);
	await bEntered.promise;
	const wtB = rt.worktreeOf(bId);
	expect(
		wtB && rt.pool.memberDir("w1") === wtB.path,
		`Precondition: member must already be executing in B's worktree (memberDir=${rt.pool.memberDir("w1")})`,
	).toBeTruthy();
	return { bGate, aEntered, runs, wtA };
}

/** A snapshot of one `runTask` round (recorded turn by turn in the test, then reconciled as a whole). */
export interface RunRecord {
	readonly name: string;
	readonly prompt: string;
	readonly dir: string | undefined;
	readonly state: UnifiedTaskRecord["state"] | undefined;
}

export type ObservedRun = RunRecord & { readonly index: number };

/** A ledger row snapshot (a plain data copy produced by `structuredClone`). */
export type LedgerRow = UnifiedTaskRecord;

/** Recorded arguments of `waitBarriers.intercept`. */
export interface InterceptRecord {
	readonly owner: string;
	readonly opts: Parameters<WaitBarrierManager["intercept"]>[1];
}

/** `onViz` callback events. */
export type VizEvent = Parameters<
	NonNullable<StewardRuntimeOptions["onViz"]>
>[0];

// ---------------------------------------------------------------- both sides read the same ledger

/** `content` is a text/image union array: ledger assertions only care about text entries; image entries become empty strings to keep order stable. */
function textContent(
	content: readonly { readonly type: string; readonly text?: string }[],
): { readonly text: string }[] {
	return content.map((item) => ({ text: item.text ?? "" }));
}

export interface LedgerSide {
	readonly fixture: LedgerFixture;
	readonly bytes: Buffer | undefined;
	readonly warnings: string[];
	readonly bossRes: {
		readonly isError?: boolean;
		readonly content: { readonly text: string }[];
	};
	readonly rackText: string;
	readonly rackRecords: DiskTaskRecord[] | undefined;
	readonly prefix: string;
}

/**
 * Read the same ledger from both sides: the front desk uses a real `StewardRuntime` (startup warnings + boss `get_task`),
 * the rack uses the member-side entry point `readMemberTasksFromDisk`. Returns both sides' visibility verdicts for consistency assertions.
 */
export async function readLedgerOnBothSides(
	tag: string,
	ledger:
		| string
		| { readonly tasksText?: string; readonly assignedText?: string },
): Promise<LedgerSide> {
	const tasksText = typeof ledger === "string" ? ledger : ledger.tasksText;
	const assignedText =
		typeof ledger === "string" ? undefined : ledger.assignedText;
	const fixture = freshProject(tag);
	buildTeam(fixture);
	// Stage by **file role**: main format only (tasks.json only), legacy package only (assigned-tasks.json only), both present (write both).
	if (tasksText !== undefined)
		writeFileSync(fixture.paths.tasks, tasksText, "utf8");
	if (assignedText !== undefined)
		writeFileSync(fixture.paths.assignedTasks, assignedText, "utf8");
	const bytes = ledgerBytes(fixture.paths);
	const warnings: string[] = [];
	const rt = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: `sess-${tag}`,
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
	});
	stubPool(rt);
	const bossRes = await createGetTaskTool(() => rt).execute(
		"ledger-boss",
		{},
		undefined,
		undefined,
		toolContext(),
	);
	const rackText = readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");
	const rackRecords = loadDiskTaskRecords(fixture.paths.root);
	await rt.stopAndWait();
	rt.stop();
	return {
		fixture,
		bytes,
		warnings,
		bossRes: {
			isError: bossRes.isError,
			content: textContent(bossRes.content),
		},
		rackText,
		rackRecords,
		prefix: MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	};
}

/** The shared criterion both sides apply to the same corrupt ledger: both name "Task ledger is corrupt", both repeat the same reason fragment, and neither modifies the original file. */
export function assertBothDiagnose(
	side: LedgerSide,
	reasonFragment: string,
	label: string,
): void {
	const [first] = side.bossRes.content;
	expect(
		side.warnings.some(
			(message) =>
				message.includes("Task ledger is corrupt") &&
				message.includes(reasonFragment),
		),
		`${label}: frontend startup warning must name corruption and reason (${reasonFragment}): ${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`${label}: frontend boss get_task must mark isError: ${JSON.stringify(side.bossRes)}`,
	).toBe(true);
	expect(
		first?.text.includes(reasonFragment),
		`${label}: frontend receipt must repeat the same reason: ${first?.text ?? ""}`,
	).toBeTruthy();
	expect(
		side.rackText.startsWith(side.prefix),
		`${label}: rack side must not treat corrupt ledger as empty table/no tasks: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes(reasonFragment),
		`${label}: rack side must repeat the same reason as frontend (${reasonFragment}): ${side.rackText}`,
	).toBeTruthy();
	expect(
		!side.rackText.includes("No unclosed tasks."),
		`${label}: rack side must not read corruption as "no tasks": ${side.rackText}`,
	).toBeTruthy();
	// Second independent criterion: the diagnostic must name the corrupt ledger file path (no fixed phrasing, so rewording the copy can never make it vacuously true).
	expect(
		side.rackText.includes(side.fixture.paths.tasks),
		`${label}: rack side diagnostics must name corrupt ledger path ${side.fixture.paths.tasks}: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackRecords,
		`${label}: rack side disk record read must report unavailable, not return empty array`,
	).toBe(undefined);
	expect(
		sameBytes(ledgerBytes(side.fixture.paths), side.bytes),
		`${label}: both sides must not modify original ledger bytes`,
	).toBeTruthy();
}

// ---------------------------------------------------------------- legacy snapshot family

/** Stage 500 already-compaction-trimmed close-history rows: the `t-pruned` row has been trimmed away, leaving no terminal evidence at all. */
export function prunedHistoryRows(
	count: number,
	settledIds: readonly string[] = [],
): string {
	const rows: Array<Record<string, unknown>> = Array.from(
		{ length: count },
		(_, index) => ({
			version: 1,
			taskId: `t-h${index}`,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "R&D department",
			text: `Historical row ${index}`,
			outcome: "done",
			finishedAt: 1000 + index,
		}),
	);
	for (const taskId of settledIds) {
		rows.push({
			version: 1,
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "R&D department",
			text: "Closed",
			outcome: "done",
			finishedAt: 9000,
		});
	}
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

/**
 * Stage the site in the v2 ledger format (`legacyMigrated` defaults to not written).
 * The v2 header's "migrated names" decide whether a same-named record in the legacy package is still authoritative; both sides' assertions must be fed the same one.
 */
export function snapshotV2Ledger(
	tasks: readonly unknown[],
	migrated?: readonly string[],
): string {
	return `${JSON.stringify({ version: 2, tasks, ...(migrated === undefined ? {} : { legacyMigrated: migrated }) }, null, 2)}\n`;
}

/** Stage the site in the old `assigned-tasks.json` format. */
export function snapshotLegacyPackage(tasks: readonly unknown[]): string {
	return `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

export interface SnapshotFront {
	readonly rt: RuntimeInternals;
	readonly warnings: string[];
	readonly bossRes: {
		readonly isError?: boolean;
		readonly content: { readonly text: string }[];
	};
	readonly text: string;
}

/** Start a real front desk reading the same disk snapshot and take the three pieces: startup warnings + boss get_task receipt + runtime. */
export async function openSnapshotFront(
	dir: string,
	sessionId: string,
): Promise<SnapshotFront> {
	const warnings: string[] = [];
	const raw = new StewardRuntime({
		cwd: dir,
		sessionId,
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
	});
	const rt = runtimeInternals(raw);
	trackRuntime(raw);
	stubPool(raw);
	const bossRes = await createGetTaskTool(() => raw).execute(
		"snapshot-boss",
		{},
		undefined,
		undefined,
		toolContext(),
	);
	return {
		rt,
		warnings,
		bossRes: {
			isError: bossRes.isError,
			content: textContent(bossRes.content),
		},
		text: textContent(bossRes.content)[0]?.text ?? "",
	};
}

export async function stopSnapshotFront(front: SnapshotFront): Promise<void> {
	await front.rt.stopAndWait();
	front.rt.stop();
}

/** Stage the site in the v1 legacy run-snapshot format (no `assigned-tasks.json`: exercises the main snapshot only, not mixed with legacy-package scenarios). */
export function snapshotV1Ledger(tasks: readonly unknown[]): string {
	return `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

/** Used only to assert the three shapes of `LegacyAssignedRead`: turn the unreadable verdict into a boolean so cases need not scatter `status ===`. */
export function legacyReadBroken(
	read: LegacyAssignedRead | undefined,
): boolean {
	return read === undefined || read.status !== "parsed";
}

/**
 * Wait for a child process to write a signal file (three things must all hold, or cases hang until the global timeout or misread a failure as "slow environment"):
 * report at once when the child exits early, report against the deadline when it never comes, and distinguish "died first / slow start / wrote the wrong path".
 */
export async function waitForChildFile(
	path: string,
	child: {
		exitCode: number | null;
		signalCode: NodeJS.Signals | null;
		once(event: "exit", listener: () => void): unknown;
	},
	options: { timeoutMs?: number; label?: string } = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? 12_000;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(
				`The child process exited early (code=${child.exitCode}, signal=${child.signalCode}) without writing ${label}`,
			);
		}
		const left = deadline - Date.now();
		if (left <= 0)
			throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
	}
	return readFileSync(path, "utf8");
}

/** Start a real child process (probe) running an external script: same origin as `spawnProbe`, but keeps the raw `child` so an exit listener can be attached. */
export function spawnChild(
	script: string,
	args: readonly string[],
): ReturnType<typeof spawn> {
	return spawn(process.execPath, [probeScript(script), ...args], {
		stdio: "ignore",
	});
}

/** The probe directory's absolute path (for cases that need `cwd`/log location). */
export function probeDir(): string {
	return dirname(probeScript("hold-state-lock.probe.ts"));
}
