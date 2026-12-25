/**
 * Shared fixtures for the receipt domain: temp project, git repo, team, runtime, thread-pool stubs and cross-process probes.
 *
 * Cases in this domain almost always need a real `.pi/steward/teams/<name>` directory tree plus repeated
 * `StewardRuntime` construction and teardown, so the whole "create project → build roster → build runtime →
 * reclaim" pipeline is consolidated here; the probe launcher is re-exported straight from
 * `test/helpers/child-probe.ts` so every case does not have to carry its own spawn boilerplate.
 *
 * The shared `test/helpers/*` are reused read-only: `freshProject()` already handles the mkdtemp ownership
 * marker and afterEach reclamation, and this file only layers team/repo/runtime on top of it, holding no
 * extra process state of its own that would need resetting.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { copyTemplateRepoInto, freshProject, trackRuntime } from "../helpers/fixture.ts";
import { fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { StewardPaths } from "../../src/project/paths.ts";
import type { BossDelivery, Member, Team } from "../../src/team/types.ts";
import type { MemberContextBlock } from "../../src/rack/rack-protocol.ts";
import type { SteerBatcher } from "../../src/workflow/followup-batch.ts";
import type { TaskController } from "../../src/workflow/runtime-tasks.ts";
import type { ReloadTask } from "../../src/workflow/runtime-types.ts";
import type { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";

/** Hire input (same shape as production `hireMembers`, so it does not have to be duplicated here). */
export type HireInput = Parameters<typeof hireMembers>[2][number];

export { spawnProbe } from "../helpers/child-probe.ts";
export type { Probe, ProbeResult } from "../helpers/child-probe.ts";

/** Temp project for a single-step case: dir created, `.pi/steward/teams/<name>` tree ensured. */
export interface TempProject {
	dir: string;
	paths: StewardPaths;
}

/** Create a temp project (its dir and state tree are reclaimed by `freshProject` in afterEach). */
export function useTempProject(tag: string): TempProject {
	const { dir, paths } = freshProject(tag);
	return { dir, paths };
}

/** Hire input: `department` may be omitted (`hireMember` computes `(input.department ?? "").trim()` internally, i.e. reports directly to the root). */
export type HireStaffInput = Omit<HireInput, "department"> & { department?: string };

/**
 * Hire and persist (`department` may be omitted).
 * The production signature marks `department` as required, but the runtime has always allowed empty; this
 * aligns with the real semantics once, instead of every case asserting the type again.
 */
export function hireStaff(team: Team, paths: StewardPaths, inputs: HireStaffInput[]): Member[] {
	return hireMembers(team, paths, inputs as HireInput[]);
}

/** Team fixture: initial roster plus hire/fire entry points, so cases do not recopy `loadTeam/saveTeam`. */
export interface TeamHarness {
	readonly paths: StewardPaths;
	/** Current in-memory roster (`reload()` replaces it). */
	team: Team;
	/** Re-read from disk, simulating "another process changed the roster". */
	reload(): Team;
	/** Hire and persist; returns the new members. */
	hire(inputs: HireInput[]): Member[];
	/** Fire and persist; returns the members that were removed. */
	fire(names: string[]): Member[];
}

/** Build the team fixture on a temp project (no implicit disk writes; writes only happen inside hire/fire). */
export function useTeam(paths: StewardPaths): TeamHarness {
	const harness: TeamHarness = {
		paths,
		team: loadTeam(paths),
		reload() {
			harness.team = loadTeam(paths);
			return harness.team;
		},
		hire(inputs) {
			const hired = hireMembers(harness.team, paths, inputs);
			saveTeam(paths, harness.team);
			return hired;
		},
		fire(names) {
			const fired = fireMembers(harness.team, paths, names);
			saveTeam(paths, harness.team);
			return fired;
		},
	};
	return harness;
}

/** Git repo fixture: a temp project plus a repository already initialised with its first commit. */
export interface GitRepo extends TempProject {
	/** Run a git command; throws on failure (git errors are not swallowed). */
	git(args: string[]): void;
	/** Current HEAD commit. */
	head(): string;
}

/** Create a temp repo with `git init` done and a first commit made (`< 1ms` via cached template copy). */
export function useGitRepo(tag: string): GitRepo {
	const project = useTempProject(tag);
	copyTemplateRepoInto(project.dir, {
		branch: "main",
		allowEmpty: true,
		userName: "Test",
		userEmail: "test@example.com",
	});
	const git = (args: string[]): void => {
		execFileSync("git", args, { cwd: project.dir, stdio: "pipe" });
	};
	return {
		...project,
		git,
		head: () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: project.dir, stdio: "pipe" }).toString().trim(),
	};
}

/** Receipt/message delivered to boss (or to a member). */
export interface InsertedMessage {
	text: string;
	delivery?: BossDelivery;
}

/** One recorded `runTask` call (used when the host pumps members itself to assert "who was fed what"). */
export interface RunCall {
	member: string;
	prompt: string;
}

/** Thread-pool stub: override only the member methods this case cares about, everything else stays real. */
export type PoolStubs = Partial<StewardRuntime["pool"]>;

/** Runtime fixture: a constructed `StewardRuntime` plus its receipt records, stopped automatically in afterEach. */
export interface RuntimeHarness {
	readonly runtime: StewardRuntime;
	/** Receipts that arrived at `deliverToBoss`. */
	readonly deliveries: InsertedMessage[];
}

/**
 * Build a runtime on the current temp project and register it for reclamation: cases only assert, they never
 * hand-write stop/stopAndWait. `overrides` are layered over the default `{ cwd, deliverToBoss }` (e.g.
 * `sessionId`, `onWarning`, `defaultModel`).
 */
export function useRuntime(
	project: TempProject,
	overrides: Partial<ConstructorParameters<typeof StewardRuntime>[0]> = {},
): RuntimeHarness {
	const deliveries: InsertedMessage[] = [];
	const runtime = new StewardRuntime({
		cwd: project.dir,
		deliverToBoss: (text, delivery) => {
			deliveries.push({ text, delivery });
		},
		...overrides,
	});
	trackRuntime(runtime);
	return { runtime, deliveries };
}

/** Override thread-pool members (`Object.assign` keeps the real implementations of members not listed). */
export function stubPool(runtime: StewardRuntime, stubs: PoolStubs): void {
	Object.assign(runtime.pool, stubs);
}

/**
 * Type view of private runtime members.
 * Inside the class these members are `private` (they must not be public API), yet assertions on pause/retry/steer
 * counters have to see them; keeping the view in one place is more constraining than each case writing
 * `as unknown as …` on its own.
 */
export interface RuntimeInternals {
	readonly tasks: TaskController;
	readonly worktrees: WorktreeCoordinator;
	readonly steerBatcher: SteerBatcher;
	readonly followUpBatcher: { count(name: string): number; has(name: string): boolean };
	readonly waitBarriers: Map<string, unknown>;
	/** On-disk task snapshots that can be resumed (internal method; pause/resume cases read it directly). */
	resumableDiskTasks(): ReloadTask[];
	pausedTasks: ReloadTask[];
	pausedTalkMembers: string[];
	retryMembers: Map<string, number>;
	taskPromises: Map<string, Promise<void>>;
	/** In-flight dispatch queue (recovery-route cases remove one entry by hand). */
	pending: Map<string, unknown>;
	/** `handleDelegate` is a private method, but receipt/dispatch cases must feed one delegate event synchronously. */
	handleDelegate: (actor: { name: string; generation: number }, event: RackEvent) => Promise<void>;
}

/** Get the private-member view of the runtime (for read-only assertions; use `taskInternals` when assigning). */
export function internals(runtime: StewardRuntime): RuntimeInternals {
	return runtime as unknown as RuntimeInternals;
}

/** `TaskController.registerTask` is private; recovery-route cases need it to inject failures. */
export interface TaskInternals {
	registerTask: (taskId: string, pending: unknown, options?: { resume?: boolean }) => void;
}

/** Get the private-method view of the task controller (only for replacing/restoring `registerTask`). */
export function taskInternals(controller: TaskController): TaskInternals {
	return controller as unknown as TaskInternals;
}

/** Source text with comments stripped (used by M5-style assertions that comments must not leak into the prompt). */
export function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//"))
		.join("\n");
}

/** One receipt delivered to boss (same shape as the `deliverToBoss` argument). */
export interface BossDeliveryRecord {
	text: string;
	delivery?: BossDelivery;
}

/** One message delivered to a member (the minimal form of `pool.insert`). */
export interface MemberMessage {
	name: string;
	text: string;
}

/** Full `pool.insert` argument record (including delivery batch id and streaming flag). */
export interface InsertRecord extends MemberMessage {
	deliveryId?: string;
	/** The delivery mode is decided by `pool.insert`'s 4th argument: `"steer"` / `"followUp"`. */
	streaming?: "steer" | "followUp";
}

/** One `pool.runTask` call record (member name required, phase/prompt/streaming as needed). */
export interface RunRecord {
	name: string;
	phase?: string;
	prompt?: string;
	streaming?: "steer" | "followUp";
}

/** Front-end notification record (`ui.notify(text, level)`). */
export interface NoticeRecord {
	text: string;
	level?: string;
}

/** `setContext` sync record. */
export interface ContextSync {
	name: string;
	/** The injected context block (3rd argument of `live.apply`); recovery cases read the `reanchor` flag in it. */
	ctx?: MemberContextBlock | null;
}

/** Reanchor record. */
export interface ReanchorRecord {
	name: string;
	reanchor: boolean;
	/** Body of the injected block; assertions like "never push the old-generation state block at a new generation" read it. */
	state?: string;
}

/** "phase + member" tuple record (for calls asserted per phase, such as pause/wake/abort). */
export interface PhaseCall {
	phase: string;
	name: string;
}

/** The `{ member, prompt }` shape delivered to boss (some receipts carry the member name directly). */
export interface SentEntry {
	member: string;
	prompt: string;
}

/** Get a required entry from a Map: a missing key is an in-place failure (`Map.get`'s `undefined` must not flow on silently). */
export function mustGet<K, V>(map: Map<K, V>, key: K, label = "map"): V {
	const value = map.get(key);
	if (value === undefined) throw new Error(`${label} missing key: ${String(key)}`);
	return value;
}

/** Raw task ledger text: when the ledger is corrupted, assertions need the original bytes and must not parse it first. */
export function rawTasks(paths: StewardPaths): string {
	return existsSync(paths.assignedTasks) ? readFileSync(paths.assignedTasks, "utf8") : "";
}

/** Write raw task ledger text (for corrupted / truncated JSON scenarios). */
export function writeRawTasks(paths: StewardPaths, text: string): void {
	writeFileSync(paths.assignedTasks, text, "utf8");
}

/** Delete the task ledger file (keeping the "never persisted" semantics instead of writing an empty string). */
export function clearTasks(paths: StewardPaths): void {
	rmSync(paths.assignedTasks, { force: true });
}

/** A promise that can be settled from outside. */
export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

/** A wait-only latch that yields no value: `resolve()` works without arguments and can serve directly as the "this lane has started" signal. */
export interface VoidDeferred {
	readonly promise: Promise<void>;
	resolve(value?: void): void;
	reject(error: unknown): void;
}

/** A wait-only latch that yields no value: `resolve()` works without arguments and can serve directly as the "this lane has started" signal. */
export interface WaitSignal {
	readonly promise: Promise<void>;
	resolve(value?: void): void;
}

/** JSON Schema view of tool parameters: cases only read `type`/`enum`/`minLength`/`items` plus the field names. */
export interface ToolJsonSchema {
	readonly type?: string;
	readonly minLength?: number;
	readonly enum?: readonly string[];
	readonly required?: readonly string[];
	readonly description?: string;
	/** Sub-fields of a component: assertions often read the `.properties.a.b` chain, so this is declared non-optional — failing to read it means the contract regressed. */
	readonly properties: Record<string, ToolJsonSchema>;
	readonly items: ToolJsonSchema;
}

/** Common view of member tools: `createMemberTools` returns a heterogeneous tool array and traversal only needs this shape. */
export interface MemberToolView {
	readonly name: string;
	readonly parameters: ToolJsonSchema;
	execute(
		id: string,
		params: Record<string, unknown>,
		...rest: unknown[]
	): Promise<{ content?: readonly { readonly text?: string }[]; details?: Record<string, unknown>; isError?: boolean }>;
}

/** Collapse `createMemberTools`'s heterogeneous return value into a traversable tool view. */
export function toolViews(tools: readonly object[]): MemberToolView[] {
	return tools as unknown as MemberToolView[];
}

/** Get the last item of a list (asserted once under `noUncheckedIndexedAccess`). */
export function lastOf<T>(list: readonly T[], label: string): T {
	const hit = list.at(-1);
	if (hit === undefined) throw new Error(`missing ${label}`);
	return hit;
}

/** Get the last event that carries a request id: `create_task`/`finish_task`/`talk`/`hire`/`fire`/`note` each have their own kind, the common part is `requestId` and the generation. */
export function lastRequest(events: readonly RackEvent[], label: string): Extract<RackEvent, { requestId: string }> {
	const last = events.at(-1);
	if (!last || !("requestId" in last)) throw new Error(`expected a request event with requestId, found none: ${label}`);
	return last as Extract<RackEvent, { requestId: string }>;
}

/** Get a tool result's details (pi's `ToolDefinition` does not declare the details shape, so it is collapsed into a readable field table here). */
export function toolDetails(result: { readonly details?: unknown }): Record<string, unknown> {
	return (result.details ?? {}) as Record<string, unknown>;
}

/** Get the first text segment of a tool receipt (`content[0].text`); a missing one is an error rather than a silent empty string. */
export function toolText(result: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }, label: string): string {
	return mustIndex(result.content ?? [], 0, `the ${label} tool receipt`).text ?? "";
}

/** Get an entry that must exist in an array (asserted once under `noUncheckedIndexedAccess`). */
export function mustIndex<T>(list: readonly T[], index: number, label: string): T {
	const hit = list[index];
	if (hit === undefined) throw new Error(`missing ${label}`);
	return hit;
}

/** Get the first entry of a heterogeneous member tool array (`createMemberTools`'s return value has no unified call signature). */
export function firstTool<T>(tools: readonly T[], label: string): T {
	return mustIndex(tools, 0, `the ${label} tool`);
}

/** Narrow a rack event by `kind` (for assertion chains that only care about one class of event). */
export function eventOfKind<K extends RackEvent["kind"]>(
	event: RackEvent | undefined,
	kind: K,
	label: string,
): Extract<RackEvent, { kind: K }> {
	if (!event) throw new Error(`expected a ${kind} event, found none: ${label}`);
	if (event.kind !== kind) throw new Error(`expected a ${kind} event, got ${event.kind}: ${label}`);
	return event as Extract<RackEvent, { kind: K }>;
}

/** Get an entry that must exist in a `Record` (asserted once under `noUncheckedIndexedAccess`, so `?.` is not needed everywhere). */
export function mustOwn<T>(record: Record<string, T>, key: string, label = key): T {
	const hit = record[key];
	if (hit === undefined) throw new Error(`missing ${label}`);
	return hit;
}

/** Build a latch (a named alias of `deferred()`, so reading a test does not lose the `void` semantics inside the type). */
export function waitSignal(): WaitSignal {
	let resolve!: (value?: void) => void;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/** Build a deferred (`resolve` is required, dodging the `resolve?` type hole of `Promise.withResolvers`); without a type parameter it is a valueless latch. */
export function deferred(): VoidDeferred;
export function deferred<T>(): Deferred<T>;
export function deferred<T>(): Deferred<T> | VoidDeferred {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((settle, fail) => {
		resolve = settle;
		reject = fail;
	});
	return { promise, resolve, reject };
}

/**
 * Run under the given env vars and restore the previous values afterwards (including "did not exist before").
 * Env vars are host-level global state; one case that forgets to restore pollutes every later case.
 */
export async function withEnv<T>(
	vars: Record<string, string | undefined>,
	body: () => T | Promise<T>,
): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(vars)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await body();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** `String.prototype.isWellFormed` is ES2024 while the repo lib is ES2022; this is the equivalent predicate. */
export function isWellFormed(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

/** Uniformly extract the message from `catch (error)`'s `unknown`, so cases do not each assert the type. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}/**
 * The 5th parameter of a tool's `execute`, `ExtensionToolContext`: tools in this domain only use `kind`/`emit`, so cases pass a uniform placeholder.
 * (Signature from the pi SDK: `execute(id, params, signal, onUpdate, ctx)` — all five are required.)
 */
export const TOOL_CTX = {} as unknown as ExtensionToolContext;


