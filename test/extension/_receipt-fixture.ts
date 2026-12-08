/**
 * receipt（收据/回执）域共用夹具：临时项目、Git 仓库、团队、运行时、线程池桩与跨进程探针。
 *
 * 本域用例几乎都要真起 `.pi/steward/teams/<name>` 目录树、反复构造 `StewardRuntime` 并收尾，
 * 因此把「建项目 → 造花名册 → 造运行时 → 回收」这一套内聚在这里；探针启动器直接从
 * `test/helpers/child-probe.ts` 再导出，避免每个用例各写一份 spawn 样板。
 *
 * 共享的 `test/helpers/*` 只读复用：`freshProject()` 已负责 mkdtemp 归属标记与 afterEach 回收，
 * 本文件只在它之上叠加团队/仓库/运行时三层，自身不额外持有需要复位的过程状态。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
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

/** 招人入参（与生产 `hireMembers` 同型，避免自己再骡一份。）。 */
export type HireInput = Parameters<typeof hireMembers>[2][number];

export { spawnProbe } from "../helpers/child-probe.ts";
export type { Probe, ProbeResult } from "../helpers/child-probe.ts";

/** 一步用例用的临时项目：目录已建、`.pi/steward/teams/<name>` 目录树已 ensure。 */
export interface TempProject {
	dir: string;
	paths: StewardPaths;
}

/** 建一个临时项目（目录与状态树由 `freshProject` 负责 afterEach 回收）。 */
export function useTempProject(tag: string): TempProject {
	const { dir, paths } = freshProject(tag);
	return { dir, paths };
}

/** 招人入参：`department` 可省（`hireMember` 内部按 `(input.department ?? "").trim()` 落空值，即直属根）。 */
export type HireStaffInput = Omit<HireInput, "department"> & { department?: string };

/**
 * 招人并落盘（`department` 可省）。
 * 生产签名把 `department` 标成必填，但运行时本就允许空；这里一次性对齐真实语义，
 * 避免每条用例各自断言一次类型。
 */
export function hireStaff(team: Team, paths: StewardPaths, inputs: HireStaffInput[]): Member[] {
	return hireMembers(team, paths, inputs as HireInput[]);
}

/** 团队夹具：初始花名册 + 招人/离职入口，避免每条用例重抄 `loadTeam/saveTeam`。 */
export interface TeamHarness {
	readonly paths: StewardPaths;
	/** 当前内存中的花名册（`reload()` 会替换它）。 */
	team: Team;
	/** 重新读盘，模拟「另一个进程改过花名册」。 */
	reload(): Team;
	/** 招人并落盘，返回新成员。 */
	hire(inputs: HireInput[]): Member[];
	/** 离职并落盘，返回被移出的成员。 */
	fire(names: string[]): Member[];
}

/** 在临时项目上建团队夹具（不隐式写盘，写盘只发生在 hire/fire 内）。 */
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

/** Git 仓库夹具：临时项目 + 已 init 且已有首个提交的仓库。 */
export interface GitRepo extends TempProject {
	/** 跑一条 git 命令；失败即抛（不吞 git 报错）。 */
	git(args: string[]): void;
	/** 当前 HEAD commit。 */
	head(): string;
}

/** 建一个已 `git init` + 首次提交的临时仓库。 */
export function useGitRepo(tag: string): GitRepo {
	const project = useTempProject(tag);
	const git = (args: string[]): void => {
		execFileSync("git", args, { cwd: project.dir, stdio: "pipe" });
	};
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.name", "Test"]);
	git(["config", "user.email", "test@example.com"]);
	git(["commit", "-q", "--allow-empty", "-m", "init"]);
	return {
		...project,
		git,
		head: () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: project.dir, stdio: "pipe" }).toString().trim(),
	};
}

/** 投递给 boss（或成员）的回执/消息。 */
export interface InsertedMessage {
	text: string;
	delivery?: BossDelivery;
}

/** 一次 `runTask` 调用记录（宿主自己 pump 成员时用它断言「谁被喂了什么」。） */
export interface RunCall {
	member: string;
	prompt: string;
}

/** 线程池桩：只覆写本用例关心的成员方法，其余保持真实实现。 */
export type PoolStubs = Partial<StewardRuntime["pool"]>;

/** 运行时夹具：构造好的 `StewardRuntime` + 回执记录，afterEach 自动 stop。 */
export interface RuntimeHarness {
	readonly runtime: StewardRuntime;
	/** `deliverToBoss` 收到的回执。 */
	readonly deliveries: InsertedMessage[];
}

/**
 * 在当前临时项目上构造运行时并登记回收：用例只管断言，不必手写 stop/stopAndWait。
 * `overrides` 盖在默认 `{ cwd, deliverToBoss }` 之上（如 `sessionId`、`onWarning`、`defaultModel`）。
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

/** 覆写线程池成员（`Object.assign` 保留未列出的真实实现）。 */
export function stubPool(runtime: StewardRuntime, stubs: PoolStubs): void {
	Object.assign(runtime.pool, stubs);
}

/**
 * 运行时私有成员的类型视图。
 * 这些成员在类内是 `private`（不应对外公开），但暂停/重试/steer 计数的断言必须能看它们；
 * 视图集中在这里，比每个用例各自 `as unknown as …` 更有约束力。
 */
export interface RuntimeInternals {
	readonly tasks: TaskController;
	readonly worktrees: WorktreeCoordinator;
	readonly steerBatcher: SteerBatcher;
	readonly followUpBatcher: { count(name: string): number; has(name: string): boolean };
	readonly waitBarriers: Map<string, unknown>;
	/** 磁盘上可续跑的任务快照（内部方法，暂停恢复用例直接读）。 */
	resumableDiskTasks(): ReloadTask[];
	pausedTasks: ReloadTask[];
	pausedTalkMembers: string[];
	retryMembers: Map<string, number>;
	taskPromises: Map<string, Promise<void>>;
	/** 在途派活队列（恢复路线用例要手工摘掉某条）。 */
	pending: Map<string, unknown>;
	/** `handleDelegate` 是私有方法，但回执/派活用例必须同步喂一条 delegate 事件。 */
	handleDelegate: (actor: { name: string; generation: number }, event: RackEvent) => Promise<void>;
}

/** 取运行时私有成员视图（只读断言用；赋值场景请用 `taskInternals`）。 */
export function internals(runtime: StewardRuntime): RuntimeInternals {
	return runtime as unknown as RuntimeInternals;
}

/** `TaskController.registerTask` 是私有方法，恢复路线用例需要替它做故障注入。 */
export interface TaskInternals {
	registerTask: (taskId: string, pending: unknown, options?: { resume?: boolean }) => void;
}

/** 取任务控制器的私有方法视图（仅用于替换/还原 `registerTask`）。 */
export function taskInternals(controller: TaskController): TaskInternals {
	return controller as unknown as TaskInternals;
}

/** 去掉注释后的源码文本（M5 一类「注释不该被写进 prompt」的断言用它）。 */
export function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//"))
		.join("\n");
}

/** 投给 boss 的一条回执（与 `deliverToBoss` 的入参同形）。 */
export interface BossDeliveryRecord {
	text: string;
	delivery?: BossDelivery;
}

/** 投给某个成员的一条消息（`pool.insert` 的最简形态）。 */
export interface MemberMessage {
	name: string;
	text: string;
}

/** `pool.insert` 完整入参记录（含投递批次与流式标记）。 */
export interface InsertRecord extends MemberMessage {
	deliveryId?: string;
	/** 投递方式由 `pool.insert` 的第 4 参决定：`"steer"` / `"followUp"`。 */
	streaming?: "steer" | "followUp";
}

/** 一次 `pool.runTask` 调用记录（成员名必填，阶段/提示词/流式按需）。 */
export interface RunRecord {
	name: string;
	phase?: string;
	prompt?: string;
	streaming?: "steer" | "followUp";
}

/** 前台通知记录（`ui.notify(text, level)`）。 */
export interface NoticeRecord {
	text: string;
	level?: string;
}

/** `setContext` 同步记录。 */
export interface ContextSync {
	name: string;
	/** 注入的上下文块（`live.apply` 的第三参），恢复用例要读其中的 `reanchor` 标记。 */
	ctx?: MemberContextBlock | null;
}

/** 重锚（reanchor）记录。 */
export interface ReanchorRecord {
	name: string;
	reanchor: boolean;
	/** 注入块正文；「不得把旧代状态块推给新代」这类断言要读它。 */
	state?: string;
}

/** 「阶段 + 成员」两元组记录（暂停/唤醒/中止这类按阶段断言的调用）。 */
export interface PhaseCall {
	phase: string;
	name: string;
}

/** 投给 boss 的 `{ member, prompt }` 形态（部分回执直接带成员名）。 */
export interface SentEntry {
	member: string;
	prompt: string;
}

/** 取 Map 中的必有项：缺键即现场异常（`Map.get` 的 `undefined` 不该静默传下去）。 */
export function mustGet<K, V>(map: Map<K, V>, key: K, label = "map"): V {
	const value = map.get(key);
	if (value === undefined) throw new Error(`${label} 缺键：${String(key)}`);
	return value;
}

/** 任务账本原文：账本被写坏时断言要看原始字节，不能先经解析。 */
export function rawTasks(paths: StewardPaths): string {
	return existsSync(paths.assignedTasks) ? readFileSync(paths.assignedTasks, "utf8") : "";
}

/** 写一份任务账本原文（用于损坏/半截 JSON 场景）。 */
export function writeRawTasks(paths: StewardPaths, text: string): void {
	writeFileSync(paths.assignedTasks, text, "utf8");
}

/** 删掉任务账本文件（保持「从未落盘」语义，而不是写空串）。 */
export function clearTasks(paths: StewardPaths): void {
	rmSync(paths.assignedTasks, { force: true });
}

/** 可外部结算的 promise。 */
export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

/** 只等待、不产值的闩锁：`resolve()` 无参可用，可直接当「这一路已起跑」的信号。 */
export interface VoidDeferred {
	readonly promise: Promise<void>;
	resolve(value?: void): void;
	reject(error: unknown): void;
}

/** 只等待、不产值的闩锁：`resolve()` 无参可用，可直接当「这一路已起跑」的信号。 */
export interface WaitSignal {
	readonly promise: Promise<void>;
	resolve(value?: void): void;
}

/** 工具参数的 JSON Schema 视图：用例只读 `type`/`enum`/`minLength`/`items` 与字段名。 */
export interface ToolJsonSchema {
	readonly type?: string;
	readonly minLength?: number;
	readonly enum?: readonly string[];
	readonly required?: readonly string[];
	readonly description?: string;
	/** 组件的子字段：断言常按 `.properties.a.b` 链式读，故这里声明为非可选，读不到即说明契约退化。 */
	readonly properties: Record<string, ToolJsonSchema>;
	readonly items: ToolJsonSchema;
}

/** 成员工具的公共视图：`createMemberTools` 返回异构工具数组，遍历时只用到这份形状。 */
export interface MemberToolView {
	readonly name: string;
	readonly parameters: ToolJsonSchema;
	execute(
		id: string,
		params: Record<string, unknown>,
		...rest: unknown[]
	): Promise<{ content?: readonly { readonly text?: string }[]; details?: Record<string, unknown>; isError?: boolean }>;
}

/** 把 `createMemberTools` 的异构返回值收成可遍历的工具视图。 */
export function toolViews(tools: readonly object[]): MemberToolView[] {
	return tools as unknown as MemberToolView[];
}

/** 取列表末尾一项（`noUncheckedIndexedAccess` 下断言一次）。 */
export function lastOf<T>(list: readonly T[], label: string): T {
	const hit = list.at(-1);
	if (hit === undefined) throw new Error(`缺少 ${label}`);
	return hit;
}

/** 取最后一条「带请求编号」的事件：`create_task`/`finish_task`/`talk`/`hire`/`fire`/`note` 各有 kind，共性是 `requestId` 与代次。 */
export function lastRequest(events: readonly RackEvent[], label: string): Extract<RackEvent, { requestId: string }> {
	const last = events.at(-1);
	if (!last || !("requestId" in last)) throw new Error(`期望带 requestId 的请求事件，实际没有：${label}`);
	return last as Extract<RackEvent, { requestId: string }>;
}

/** 取工具结果的 details（pi 的 `ToolDefinition` 未声明 details 形状，这里收成可读字段表）。 */
export function toolDetails(result: { readonly details?: unknown }): Record<string, unknown> {
	return (result.details ?? {}) as Record<string, unknown>;
}

/** 取工具回执的第一段文本（`content[0].text`），缺失即报错而不是静默空串。 */
export function toolText(result: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }, label: string): string {
	return mustIndex(result.content ?? [], 0, `工具 ${label} 的回执`).text ?? "";
}

/** 取数组里必存在的一项（`noUncheckedIndexedAccess` 下断言一次）。 */
export function mustIndex<T>(list: readonly T[], index: number, label: string): T {
	const hit = list[index];
	if (hit === undefined) throw new Error(`缺少 ${label}`);
	return hit;
}

/** 取异构成员工具数组的第一项（`createMemberTools` 的返回值没有统一的调用签名）。 */
export function firstTool<T>(tools: readonly T[], label: string): T {
	return mustIndex(tools, 0, `工具 ${label}`);
}

/** 按 `kind` 收窄一条 rack 事件（断言链只关心某一类事件时用）。 */
export function eventOfKind<K extends RackEvent["kind"]>(
	event: RackEvent | undefined,
	kind: K,
	label: string,
): Extract<RackEvent, { kind: K }> {
	if (!event) throw new Error(`期望 ${kind} 事件，实际没有事件：${label}`);
	if (event.kind !== kind) throw new Error(`期望 ${kind} 事件，实际 ${event.kind}：${label}`);
	return event as Extract<RackEvent, { kind: K }>;
}

/** 取 `Record` 里必存在的条目（`noUncheckedIndexedAccess` 下断言一次，免得到处写 `?.`）。 */
export function mustOwn<T>(record: Record<string, T>, key: string, label = key): T {
	const hit = record[key];
	if (hit === undefined) throw new Error(`缺少 ${label}`);
	return hit;
}

/** 建一个闩锁（`deferred()` 的具名别名，读用例时不至于把 `void` 语义丢在类型里）。 */
export function waitSignal(): WaitSignal {
	let resolve!: (value?: void) => void;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/** 建一个 deferred（`resolve` 必填，避免 `Promise.withResolvers` 的 `resolve?` 类型空洞）；无泛型时是空值闩锁。 */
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
 * 在指定环境变量下执行，并恢复原值（含「原本不存在」）。
 * 环境变量是宿主级全局状态，一条用例漏恢复就会污染后续用例。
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

/** `String.prototype.isWellFormed` 是 ES2024：仓库 lib 是 ES2022，这里给等价判据。 */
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

/** 统一从 `catch (error)` 的 `unknown` 取消息，用例里不必各自断言类型。 */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}/**
 * 工具 `execute` 的第 5 参 `ExtensionToolContext`：本域工具只用 `kind`/`emit`，用例统一给占位。
 * （签名见 pi SDK：`execute(id, params, signal, onUpdate, ctx)` 五参必填。）
 */
export const TOOL_CTX = {} as unknown as ExtensionToolContext;


