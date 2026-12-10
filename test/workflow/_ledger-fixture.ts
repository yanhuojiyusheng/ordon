/**
 * 域 B（`task-ledger-persist`）共享夹具：账本读写、投递观察、跨进程锁、旧包快照与恢复现场。
 * 三条不可 inline 的不变量：`holdLockElsewhere` 必须走真子进程 `BEGIN EXCLUSIVE`（同进程会重入放行）；
 * `seedLedger`（整表覆写）与 `appendLedger`（读改追加）分开，避免抹掉 `queueTask` 刚写的行；
 * 旧包快照族的 `openSnapshotFront`/`stopSnapshotFront` 必须成对。探针一律 `spawnProbe` + `ts-loader.mjs`。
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
	 * Node 22 的 `lib` 还停在 ES2022（`Promise.withResolvers` 是 ES2024 才进 `lib`），
	 * 而宿主运行时（engines: >=22.19.0）早就有它 —— 宿主能力在夹具层补声明，别为了类型去手写 deferred。
	 */
	interface PromiseConstructor {
		withResolvers<T>(): Deferred<T>;
	}
}

/** 工具执行的 ctx 只有「读会话/模型」这类可选项：账本用例不需要真会话，给个空壳即可。 */
export function toolContext(): ExtensionToolContext {
	return {} as ExtensionToolContext;
}

export interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly resolve: (value?: T | PromiseLike<T>) => void;
	readonly reject: (reason?: unknown) => void;
}

/** 断言型收窄：`expect(x !== undefined, msg).toBe(true)` 无法让 TS 收窄，需要在声明处走它。 */
export function expectDefined<T>(
	value: T | null | undefined,
	message?: string,
): NonNullable<T> {
	expect(value, message).toBeDefined();
	// 断言函数不可返回，这里是普通函数：抛错路径由 `expect` 负责，返回仅用于收窄声明类型。
	return value as NonNullable<T>;
}

export interface LedgerFixture {
	readonly dir: string;
	readonly paths: StewardPaths;
	readonly team: Team;
}

// ---------------------------------------------------------------- 运行时内部视角

/** 测试要戳的私有成员（生产代码不导出，测试侧用一个结构化视图收窄，避免 `as any`）。 */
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

/** 只取公开面（`keyof StewardRuntime` 天然不含私有成员），再叠加测试要戳的内部视图。 */
type StewardRuntimePublic = { [K in keyof StewardRuntime]: StewardRuntime[K] };

export type RuntimeInternals = StewardRuntimePublic & RuntimeWiring;

export function runtimeInternals(runtime: StewardRuntime): RuntimeInternals {
	return runtime as unknown as RuntimeInternals;
}

/** 池子的私有面（`memberDirs`/`eventHandlers` 都是私有成员，用例只摆目录、不碰行为）。 */
export interface PoolInternals {
	readonly eventHandlers: Array<(member: string, event: unknown) => void>;
	readonly memberDirs: Map<string, { cwd: string; worktreeLock?: unknown }>;
}

export function poolInternals(pool: unknown): PoolInternals {
	return pool as PoolInternals;
}

/** `TaskController` 的公开面 + 测试要戳的私有结算入口。 */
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

/** 账本行的 `run` 快照：用例的前置断言都要求它存在，缺了就是夹具写坏。 */
export function runOf(
	row: UnifiedTaskRecord,
	why = "账本行必须带 run 快照",
): TaskRunSnapshot {
	return expectDefined(row.run, why);
}

/** 在册成员（名字写死时用它收窄，避免每处都写一遍前置断言）。 */
export function memberOf(team: Team, name: string): Member {
	return expectDefined(team.members[name], `前置：${name} 必须在册`);
}

/** 成功分支收窄：`ok:false` 直接抛，断言面才能读到 `taskId`/`state`/`reactivated`/`outcome`。 */
export function okResult<T extends { ok: boolean; message: string }>(
	result: T,
	label: string,
): Extract<T, { ok: true }> {
	if (!result.ok) throw new Error(`${label}：${result.message}`);
	return result as Extract<T, { ok: true }>;
}

/** 工具回执 `content[0]` 的文本（`TextContent | ImageContent` 收窄，非文本按空串处理）。 */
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

/** `resumeTasks` 的入参行：内存 pending 的 `cancellation` 不落账本，所以要去掉它。 */
export function reloadRow(
	taskId: string,
	overrides: Partial<PendingEntry> = {},
): ReloadTask {
	const { cancellation: _cancellation, ...rest } = queuedTaskOf({
		taskId,
		target: "w1",
		assigner: "boss",
		text: `${taskId} 的任务正文`,
		cancellation: new AbortController(),
		...overrides,
	});
	return rest as ReloadTask;
}

/** `runTask` 覆写用的两种返回值（`TaskOutcome` 的 failed 也要带空 text）。 */
export function doneOutcome(text = "完成"): TaskOutcome {
	return { status: "done", text };
}

export function failedOutcome(error: string): TaskOutcome {
	return { status: "failed", text: "", error };
}

/** 手造 pending 行转成 `queueTask` 要的 `QueuedTask`（只补宿主侧必填字段）。 */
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

/** 从账本/映射里取行：不存在即失败（收窄 `Map.get` 的 `undefined`）。 */
export function mustGet<V>(
	map: ReadonlyMap<string, V>,
	key: string,
	why = "前置：映射里必须有这一行",
): V {
	return expectDefined(map.get(key), why);
}

/** 读盘结果的成功分支（`DiskLedgerRead` 是判别联合，失败态没有 tasks）。 */
export function diskTasks(read: DiskLedgerRead): readonly DiskTaskRecord[] {
	if (!read.ok) throw new Error(`前置：读盘必须成功，实际失败：${read.reason}`);
	return read.tasks;
}

/** 直接喂 `queueTask` 的宽松体：用例把派活行字段一起写进来（旧 mjs 口径），这里剥掉。 */
export function looseQueuedTask<T = QueuedTask>(input: object): T {
	// 只补 `cancellation` 默认值，其余字段原样透传：手造 pending 行与 `queueTask` 的入参形态都要照抄用例给的字段。
	return {
		cancellation: new AbortController(),
		...(input as Record<string, unknown>),
	} as unknown as T;
}

/** `catch` 到的未知错误收窄为 `Error`（附上锁忙等场景读的 `reason` 字段）。 */
export function asError(caught: unknown): Error & { readonly reason?: string } {
	if (caught instanceof Error)
		return caught as Error & { readonly reason?: string };
	return new Error(String(caught));
}

/** 手造的 pending 行：用例只填关心的字段；刻意不 `extends QueuedTask`（那侧必填字段与观察面不是一回事）。 */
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

// ---------------------------------------------------------------- 投递观察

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
	/** 需要额外盯提示词时由用例挂上来（`runTask` 覆写里记下的原样条目）。 */
	prompts?: readonly (ObservedInsert | string)[];
}

export interface DirObservations {
	readonly inserts: ObservedInsert[];
	readonly prompts: ObservedInsert[];
}

// ---------------------------------------------------------------- 账本读写

/** 返工起跑提示的正文判据：早期合并段随提示词带上，最新段由账本 `lastReworkText` 承载且不得两处重复。 */
export function reworkPromptReaches(
	prompt: string,
	row: UnifiedTaskRecord | undefined,
	body: string,
): boolean {
	const inPrompt = prompt.includes(body);
	const inLedger = Boolean(row?.lastReworkText?.includes(body));
	return prompt.includes("get_task") && inPrompt !== inLedger;
}

/** 一条工单的共享夹具：w1 为本部门写者，m_fix 为它的部长。 */
export function buildTeam({
	paths,
	team,
}: Pick<LedgerFixture, "paths" | "team">): void {
	hireMembers(team, paths, [
		{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
		{ name: "w2", codename: "阿青", role: "worker", department: "修复部" },
	]);
	saveTeam(paths, team);
}

/** **整表覆写**（仅用于从零构造账本）；用例只写关心的字段，其余按老 mjs 的「原样写盘」口径补默认。 */
export type LedgerSeed = Omit<Partial<UnifiedTaskRecord>, "state"> & {
	readonly taskId: string;
	/** 用例常从别处摊开 `state: string`（旧 mjs 是原样写盘口径），落到盘上再按生命周期收窄。 */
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
 * **读改追加**：成员手里已有在跑的头单（`queueTask` 已写下行）时必须用它，
 * 否则会把该行一并抹掉，后续回合被守卫拦成「账本上已没有该工单」。
 */
/** 未落盘降级结果里取原因（`applied: true` 时返回 undefined，断言直接比即可）。 */
export function unpersistedReason(
	result: TaskStoreMutation<unknown> | Error,
): string | undefined {
	if (result instanceof Error)
		return (result as Error & { readonly reason?: string }).reason;
	return result.applied ? undefined : result.reason;
}

/** 跑一段「预期必抛」的代码并收窄成错误对象；没抛就 fail，避免用例被静默放过。 */
export async function failureOf(
	run: () => Promise<unknown>,
	label: string,
): Promise<ReturnType<typeof asError>> {
	try {
		await run();
	} catch (caught) {
		return asError(caught);
	}
	throw new Error(`${label}：预期抛错，实际成功返回`);
}

/** 同步版 `failureOf`：`await` 用不上时的同一口径（没抛就 fail）。 */
export function failureOfSync(
	run: () => unknown,
	label: string,
): ReturnType<typeof asError> {
	try {
		run();
	} catch (caught) {
		return asError(caught);
	}
	throw new Error(`${label}：预期抛错，实际成功返回`);
}

/** `TaskRunSnapshot` 的最小可判别快照（sender/generation/acceptedAt 是必填三元）。 */
export function runSnapshot(
	parts: Partial<TaskRunSnapshot> & { sessionId?: string } = {},
): TaskRunSnapshot {
	return { sender: "boss", generation: 1, acceptedAt: 1, ...parts };
}

/** 一条字段齐全的 v2 记录（用例可再就地改字段，每次都是新对象）。 */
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
		text: `${taskId} 的任务正文`,
		state: "active",
		...overrides,
	});
}

export interface LedgerHeaderView {
	readonly tasks: readonly UnifiedTaskRecord[];
	readonly legacyMigrated: readonly string[];
	readonly legacyUnverified: readonly string[];
}

/** 盘上 v2 账本原始头的只读视图（判「落没落盘」用：不参与写入、不合并旧包）。 */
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

/** 读账本的原始字节：用 `Buffer.equals` 比较，`===` 比的是引用、永远为假。 */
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
 * 造「真写盘失败」：`writeTaskLedger` 走 `writeJsonAtomic`，先写 `${path}.${pid}.tmp` 再 rename。
 * 先把 tmp 路径建成目录，写临时文件必 EISDIR/EACCES，而**读账本仍然正常** —— 这条才是写坏，
 * 换成把 `tasks.json` 变目录会先撞读坏（那是 E1 的场景）。
 */
export function breakLedgerWrite(paths: StewardPaths): () => void {
	const tmp = `${paths.tasks}.${process.pid}.tmp`;
	rmSync(tmp, { force: true, recursive: true });
	mkdirSync(tmp, { recursive: true });
	return () => rmSync(tmp, { force: true, recursive: true });
}

/** 隔离返工需要真 worktree：一次性 git 仓库 + 与 `freshProject` 同形的 paths/team。 */
export function freshGitProject(tag: string): LedgerFixture {
	const dir = freshGitRepo(tag);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

/** 建一个一次性 git 仓库（带一次提交与一个分支），退出时自动清理。 */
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
			throw new Error(`git ${args?.join(" ")} 失败：${outcome.stderr}`);
	}
	return dir;
}

// ---------------------------------------------------------------- 假 rack

/** 用不阻塞事件循环的假回复顶掉真实 rack，测试只关心账本路径。 */
export function stubPool(raw: StewardRuntime | RuntimeInternals): void {
	const runtime = runtimeInternals(raw as StewardRuntime);
	runtime.pool.say = async () => {};
	runtime.pool.insert = async () => "";
	runtime.pool.setContext = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "完成" });
}

// ---------------------------------------------------------------- 跨进程锁

export interface HeldLock {
	readonly ok: boolean;
	release(): Promise<void>;
}

/**
 * 另一进程用 `BEGIN EXCLUSIVE` 真正占住项目状态锁。
 *
 * 子进程不跑 `ensureDirs`：锁目录得先由本进程建出来，否则 `DatabaseSync` 直接 ENOENT。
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

/** 锁忙快路径：重试预算归零，用例不必真等 500ms。 */
export const NO_RETRY: Readonly<{ attempts: number; intervalMs: number }> = {
	attempts: 0,
	intervalMs: 0,
};

// ---------------------------------------------------------------- 投递观察

/** 抓投递结果：boss 直投与成员直投分开记，路由断言才有得看。 */
export function observeDelivery(
	raw: StewardRuntime | RuntimeInternals,
): DeliveryObservations {
	const runtime = runtimeInternals(raw as StewardRuntime);
	const announced: ObservedAnnouncement[] = [];
	const inserts: ObservedInsert[] = [];
	runtime.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
	};
	runtime.pool.insert = async (name, text, deliveryId) => {
		inserts.push({ name, text, deliveryId });
		return "";
	};
	return { announced, inserts };
}

/**
 * 返工正文的可能落点：要么并进批量插入的消息（`pool.insert`），要么成为返工回合的 prompt（`pool.runTask`）。
 * 两种都算「投递到位」，但必须恰好一次 —— 未落盘时一次都不能有。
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
		`${label}：正文必须恰好投递一次（insert=${JSON.stringify(inserts.map((i) => i.name))}，prompts=${prompts.length}）`,
	).toBe(1);
}

export function assertUnregisteredDone(
	observations: DeliveryObservations & { readonly warnings: string[] },
	{ extraText }: { extraText?: string } = {},
): string {
	const { announced, inserts } = observations;
	// 越级 critical 还会额外抄送部长一条，所以只数 done 回执本身。
	const delivered = [
		...announced.map((a) => a.text),
		...inserts.map((i) => i.text),
	].filter((t) => t.includes("[report/done"));
	expect(
		delivered.length,
		`done 回执必须恰好一条：${JSON.stringify(delivered)}`,
	).toBe(1);
	const text = delivered[0] ?? "";
	expect(text.includes("[report/done"), `仍走 done 头：${text}`).toBeTruthy();
	expect(
		!text.includes("submitted for acceptance"),
		`未登记时不得宣称「提交验收」：${text}`,
	).toBeTruthy();
	expect(
		text.includes("delivery unregistered · not settled"),
		`header 必须三态化：${text}`,
	).toBeTruthy();
	expect(
		text.includes("reason=no-op"),
		`说明里必须标明 reason=no-op：${text}`,
	).toBeTruthy();
	expect(
		text.includes("body is only the delivery content"),
		`必须声明正文仅为交付内容：${text}`,
	).toBeTruthy();
	expect(
		!text.includes("finish_task({ taskId:"),
		`未登记时不得出现 doneHint：${text}`,
	).toBeTruthy();
	if (extraText !== undefined) {
		expect(
			text.includes(extraText),
			`正文必须含 ${extraText}：${text}`,
		).toBeTruthy();
	}
	expect(
		observations.warnings.length,
		`必须至少一条告警：${JSON.stringify(observations.warnings)}`,
	).toBeGreaterThanOrEqual(1);
	expect(
		observations.warnings.some(
			(w) => w.includes("the ledger row is gone") || w.includes("ownership changed"),
		),
		`no-op 告警必须点名成因：${JSON.stringify(observations.warnings)}`,
	).toBeTruthy();
	return text;
}

export function assertNotSettled(observations: DeliveryObservations): void {
	const opts = [
		...observations.announced.map((a) => a.opts),
		...observations.inserts.map((i) => i.opts),
	].filter((o): o is DeliveryOptions => o !== undefined);
	// 走成员直投时 settle 由 waitBarriers 收，这里以 boss 直投的 opts 或整体无 opts 为判据。
	const settles = opts.filter((o) => o.settlesTask === true);
	expect(
		observations.announced.length === 0 || settles.length === 0,
		`未登记时 settlesTask 不得为 true：${JSON.stringify(opts)}`,
	).toBeTruthy();
}

export interface ObservedInsertWithOpts extends ObservedInsert {
	readonly opts?: DeliveryOptions | undefined;
}

/** 统一的「未登记 done 回执」行：只填路由与账本必需的字段。 */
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
		text: "no-op 回执",
		state: "active",
		reportPath: reportFile(paths, taskId),
		createdAt: 1,
		generation: 1,
	};
}

// ---------------------------------------------------------------- 现场观察

/**
 * 把投递/回合与「投递那一刻成员所在的目录」一起记下来。
 * `stubPool` 已经把 `insert`/`runTask` 换成桩函数，这里在桩上再套一层，只观察不改行为。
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

/** 手造「活回合」的 pending：账本行是 active、本进程这条 pending 已 started（可带 dirReady）。 */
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
		text: "正文",
		...(generation === undefined ? {} : { generation }),
		cancellation: new AbortController(),
		...(prompt ? { reworkPrompt: prompt } : {}),
		...(wtRec ? { reworkWorktree: wtRec as WorktreeRecord } : {}),
		started,
		...(dirReady ? { dirReady: true } : {}),
	};
}

/**
 * 竞态一的栅栏：把 `syncMemberContext` 卡住，撑开「已登记、还没入队」的真实 await 窗口。
 * 第一条 talk 走进这个窗口后，第二条 talk 才可能撞上「内存没有 pending」的旧状态。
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

/** 路径是否为目录（副作用零：仅 stat）。 */
export function statIsDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** 铺一个「A 已交卷待验收、成员正被 B 占在 B 的 worktree」的现场；返回 B 的闸门。 */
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
		if (runIndex === 1) return { status: "done", text: "A 首轮完成" };
		if (runIndex === 2) {
			bEntered.resolve();
			await bGate.promise;
			return { status: "done", text: "B 完成" };
		}
		aEntered.resolve();
		return { status: "done", text: "A 返工完成" };
	};
	const createdA = await rt.insert("w1", "任务 A：首轮正文", {
		taskId: aId,
		isolate: true,
	});
	expect(createdA.taskId, `前置：A 建单成功：${JSON.stringify(createdA)}`).toBe(
		aId,
	);
	await rt.settlePending(5000);
	const wtA = expectDefined(rt.worktreeOf(aId), "前置：A 必须保留原 worktree");
	expect(
		wtA && readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
		"前置：A 必须已交卷待验收并保留原 worktree",
	).toBeTruthy();
	const createdB = await rt.insert("w1", "任务 B：占用同一成员", {
		taskId: bId,
		isolate: true,
	});
	expect(createdB.taskId, `前置：B 建单成功：${JSON.stringify(createdB)}`).toBe(
		bId,
	);
	await bEntered.promise;
	const wtB = rt.worktreeOf(bId);
	expect(
		wtB && rt.pool.memberDir("w1") === wtB.path,
		`前置：成员必须已在 B 的 worktree 里执行（memberDir=${rt.pool.memberDir("w1")}）`,
	).toBeTruthy();
	return { bGate, aEntered, runs, wtA };
}

/** 一轮 `runTask` 的现场快照（测试里逐轮记录，最后整体对账）。 */
export interface RunRecord {
	readonly name: string;
	readonly prompt: string;
	readonly dir: string | undefined;
	readonly state: UnifiedTaskRecord["state"] | undefined;
}

export type ObservedRun = RunRecord & { readonly index: number };

/** 账本行快照（`structuredClone` 出来的纯数据副本）。 */
export type LedgerRow = UnifiedTaskRecord;

/** `waitBarriers.intercept` 的入参记录。 */
export interface InterceptRecord {
	readonly owner: string;
	readonly opts: Parameters<WaitBarrierManager["intercept"]>[1];
}

/** `onViz` 回调事件。 */
export type VizEvent = Parameters<
	NonNullable<StewardRuntimeOptions["onViz"]>
>[0];

// ---------------------------------------------------------------- 两侧同读

/** `content` 是文本/图片联合数组：账本断言只关心文本条目，图片条目按空串占位保持顺序稳定。 */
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
 * 同一份账本两侧一起读：前台走真 `StewardRuntime`（启动告警 + boss `get_task`），
 * rack 走成员侧同一入口 `readMemberTasksFromDisk`。返回两侧的可见判定供一致性断言复用。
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
	// 按**文件角色**铺场景：只主格式（仅 tasks.json）、只旧包（仅 assigned-tasks.json）、两者同存（两份都写）。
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

/** 两侧对同一坏账本的共同判据：都点名「Task ledger is corrupt」、都复述同一原因片段，且都没改动原文件。 */
export function assertBothDiagnose(
	side: LedgerSide,
	reasonFragment: string,
	label: string,
): void {
	const [first] = side.bossRes.content;
	expect(
		side.warnings.some(
			(message) =>
				message.includes("Task ledger is corrupt") && message.includes(reasonFragment),
		),
		`${label}：前台启动告警必须点名损坏与原因（${reasonFragment}）：${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`${label}：前台 boss get_task 必须标 isError：${JSON.stringify(side.bossRes)}`,
	).toBe(true);
	expect(
		first?.text.includes(reasonFragment),
		`${label}：前台回执必须复述同一原因：${first?.text ?? ""}`,
	).toBeTruthy();
	expect(
		side.rackText.startsWith(side.prefix),
		`${label}：rack 侧不得把坏账本当空表/暂无任务：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes(reasonFragment),
		`${label}：rack 侧必须复述与前台同一原因（${reasonFragment}）：${side.rackText}`,
	).toBeTruthy();
	expect(
		!side.rackText.includes("No unclosed tasks."),
		`${label}：rack 侧不得把损坏读成「暂无任务」：${side.rackText}`,
	).toBeTruthy();
	// 第二条独立判据：诊断必须点名坏账本文件路径（不依赖任何固定句式，文案改写也不会恒真）。
	expect(
		side.rackText.includes(side.fixture.paths.tasks),
		`${label}：rack 侧诊断必须点名坏账本路径 ${side.fixture.paths.tasks}：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackRecords,
		`${label}：rack 侧磁盘记录读取必须报告不可用，而不是返回空数组`,
	).toBe(undefined);
	expect(
		sameBytes(ledgerBytes(side.fixture.paths), side.bytes),
		`${label}：两侧都不得改动原账本字节`,
	).toBeTruthy();
}

// ---------------------------------------------------------------- 旧包快照族

/** 铺 500 行「已被压缩裁剪」的结单历史：`t-pruned` 那条已被裁掉，没有任何终结证据。 */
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
			department: "研发部",
			text: `历史行 ${index}`,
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
			department: "研发部",
			text: "已结单",
			outcome: "done",
			finishedAt: 9000,
		});
	}
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

/**
 * 按 v2 账本格式铺现场（`legacyMigrated` 缺省为不写）。
 * v2 头的「已迁移名单」决定旧包里同名记录还算不算权威，两侧断言必须喂同一份。
 */
export function snapshotV2Ledger(
	tasks: readonly unknown[],
	migrated?: readonly string[],
): string {
	return `${JSON.stringify({ version: 2, tasks, ...(migrated === undefined ? {} : { legacyMigrated: migrated }) }, null, 2)}\n`;
}

/** 按旧 `assigned-tasks.json` 格式铺现场。 */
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

/** 起一个真前台读同一份磁盘快照，取「启动告警 + boss get_task 回执 + 运行时」三样。 */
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

/** 按 v1 旧运行快照格式铺现场（无 `assigned-tasks.json`：只考验主快照，不与旧包场景混淆）。 */
export function snapshotV1Ledger(tasks: readonly unknown[]): string {
	return `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

/** 只对 `LegacyAssignedRead` 的三种形态做断言用：把不可读判定写成布尔，避免用例里到处 `status ===`。 */
export function legacyReadBroken(
	read: LegacyAssignedRead | undefined,
): boolean {
	return read === undefined || read.status !== "parsed";
}

/**
 * 等子进程写出某个信号文件（三件事必须同时做到，否则用例会挂死到全局超时或把失败读成「环境慢」）：
 * 子进程早退立刻报错、等不到按 deadline 报错、报错能区分「先死了 / 启动慢 / 写错路径」。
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
				`子进程先退出了（code=${child.exitCode}, signal=${child.signalCode}），没写出 ${label}`,
			);
		}
		const left = deadline - Date.now();
		if (left <= 0) throw new Error(`等 ${label} 超时（${timeoutMs}ms）`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
	}
	return readFileSync(path, "utf8");
}

/** 起一个真子进程（探针）跑外部脚本：与 `spawnProbe` 同源，但保留原始 `child` 便于挂 exit 监听。 */
export function spawnChild(
	script: string,
	args: readonly string[],
): ReturnType<typeof spawn> {
	return spawn(process.execPath, [probeScript(script), ...args], {
		stdio: "ignore",
	});
}

/** 探针目录的绝对路径（供需要 `cwd`/日志定位的用例使用）。 */
export function probeDir(): string {
	return dirname(probeScript("hold-state-lock.probe.ts"));
}
