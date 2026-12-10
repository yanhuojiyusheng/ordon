import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, statSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { appendCrashLog, DEFAULT_MAX_DETAIL_CHARS, extractErrorHeadline } from "../project/crash-log.js";
import { describeToolForTimeout, formatTimeoutDiagnostic, redactCommandSecrets } from "../workflow/report.js";
import { type BilingualText, pickLang, type StewardLanguage } from "../i18n/index.js";
import type { ThinkingLevel } from "./model-spec.js";
import {
	isRackEvent,
	memberLanguageOf,
	type MemberCompactionSpec,
	type MemberContextBlock,
	type MemberRpcPayload,
	type MemberRpcReply,
	type RackEvent,
	type RoleDistillSpec,
} from "./rack-protocol.js";

export { describeToolForTimeout, formatTimeoutDiagnostic, redactCommandSecrets };

/** 前台与某一个成员的通信把手。 */
export interface Host {
	/** 让成员开工；返回它这一轮的最终文本。 */
	prompt(name: string, text: string): Promise<string>;
	/** 往成员会话追加一条用户消息，不触发新一轮。 */
	say(name: string, text: string): Promise<void>;
	/** 插入一条消息：空闲时立刻开跑，正在跑时插进当前回合队列（不排队等）。 */
	insert(name: string, text: string, deliveryId?: string): Promise<string>;
	/** 插入并等这一轮结束，返回这一轮的正文（先挂等待，再插，避免抢跑丢事件）。 */
	insertAndWait(name: string, text: string, timeoutMs?: number): Promise<string>;
	/** 同上，但把「成功 / 失败 / 没正文」区分开（报告 H4）。 */
	runTask(name: string, text: string, timeoutMs?: number): Promise<TaskOutcome>;
	/** 等成员这一轮结束，返回它这一轮的正文。 */
	settled(name: string, timeoutMs?: number): Promise<string>;
	/** 中断成员当前这一轮。 */
	abort(name: string): Promise<void>;
	/** 成员当前是否还活着（session 还在 rack 里）。 */
	alive(name: string): Promise<boolean>;
	/** 关掉成员所在 rack 进程（模拟崩溃，用于自愈验证）。 */
	killRack(name: string): void;
	/** 关掉全部 rack 进程；扩展卸载时调用。 */
	shutdown(): void;
}

/** 超时中止前抓拍到的脱敏执行现场（记录卡在哪个工具/命令，便于派活人定位与成员避免原样重跑）。 */
export interface TimeoutDiagnostic {
	kind: "idle" | "max" | "overall";
	/** 触发超时的阈值秒数（idle / max / overall）。 */
	elapsedSeconds: number;
	/** 当时正在执行或最后一次调用的工具名（如 `bash`、`edit`）。 */
	toolName?: string;
	/** 经密钥脱敏与头尾保留裁剪后的工具/命令摘要。 */
	toolSummary?: string;
	/** 工具仍在运行中时已持续的秒数。 */
	toolRunningSeconds?: number;
	/** true 表示超时瞬间工具仍未结束（卡在工具本身）；false 表示工具已结束、后续等待模型无活动。 */
	toolActive?: boolean;
}

/**
 * A live assignment's real outcome (report H4).
 *
 * `insertAndWait` used to return just one string, so "rack reported failure", "timeout" and "the model said nothing"
 * all collapsed into an empty string, and reports uniformly said `status: done`. Now the three cases are distinguished.
 */
export interface TaskOutcome {
	/** done：拿到真实正文；unknown：跑完了但没有正文；failed：rack 报错或等待超时。 */
	status: "done" | "unknown" | "failed";
	text: string;
	error?: string;
	/** true 表示本次失败源于所属 rack 进程意外崩溃退出（非超时/业务错误），上层据此触发一次自愈重跑。 */
	crash?: boolean;
	/** 超时失败时在 abort 前捕获的脱敏现场，供回执、报告与下轮续跑提示使用。 */
	timeoutContext?: TimeoutDiagnostic;
}

export interface HostOptions {
	cwd: string;
	/** 每个 rack 进程托管多少个成员。 */
	rackSize: number;
	sessionsDir: string;
	/**
	 * The real path of `.pi/steward`; passed down to the member side so it can locate the task ledger directly.
	 * When omitted, the member side can only infer it from sessionFile, and a split-directory layout infers one level wrong.
	 */
	stewardRoot?: string;
	/** 是否为成员会话注册并激活 codemode 工具（默认 true）。 */
	codemode?: boolean;
	/** 是否为 reviewer（及 git 仓内尚未驻留部门工作树的 manager）的 bash 启用只读沙箱（默认 true）。 */
	readonlySandbox?: boolean;
	/** 员工会话上下文压缩配置（是否引入 billion-context 与 Pi 原生压缩上限）。 */
	memberCompaction?: MemberCompactionSpec;
	/** 非致命状态异常提示（如成员旧隔离目录已失效并被回落），由宿主转给前台。 */
	onWarning?: (message: string) => void;
}

interface Pending {
	resolve: (value: Record<string, unknown>) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

interface MemberDirectory {
	cwd: string;
	worktreeLock?: string;
}

/**
 * Respawn backoff parameters.
 *
 * Why these numbers:
 * - The first exit is **not delayed** (see `respawn()`): crash self-healing is the norm, and a member's first fall must be lifted at once,
 *   otherwise a 900s task would be half a beat slower just because of this backoff.
 * - Only consecutive failures wait: 200ms → 400ms → 800ms → 1.6s → 3.2s (capped at 5s). Five consecutive failures add up to about 6 seconds,
 *   two orders of magnitude below the old "106 times in 3 seconds", enough that an inevitable failure ("entry broken / cwd unusable") no longer
 *   maxes out the CPU, without making two occasional consecutive crashes wait visibly long.
 * - Cap at 5 attempts: more than that is just logging against an environment that can never come up; once the cap is hit it is handed to the upper layer (`fireCrash`
 *   marks the member dead), and the next real `prompt`/`ensureMember` opens a fresh round.
 */
const RESPAWN_BASE_DELAY_MS = 200;
const RESPAWN_MAX_DELAY_MS = 5_000;
const RESPAWN_MAX_ATTEMPTS = 5;
/** 活过这么久就当作「上一轮重拉成功了」，连续失败计数归零。 */
const RESPAWN_HEALTHY_MS = 10_000;

/** 子进程 stderr 里「这个 Node 根本没编译进 TypeScript 擦除」的错误码。 */
const NO_TYPESCRIPT_ERROR = "ERR_NO_TYPESCRIPT";

/**
 * The **complete line** Node itself prints when it reports "no compiled TS stripping"; only a byte-for-byte match counts as evidence.
 *
 * Matching a fragment (`[ERR_NO_TYPESCRIPT]` or `new ERR_NO_TYPESCRIPT()`) is not enough: an ordinary runtime error's stderr
 * that merely mentions it (`open '/tmp/.../ERR_NO_TYPESCRIPT'`, `test harness: [ERR_NO_TYPESCRIPT] ignored`)
 * would be taken as "this machine lacks compiled TS stripping" and permanently stop respawning — turning an occasional failure a restart would fix into one that never comes back.
 * The exact text below is what distro Node v22.22.1 actually prints (the preceding line is `throw tsError;`, followed by the stack).
 */
const NO_TYPESCRIPT_LINE = `Error [${NO_TYPESCRIPT_ERROR}]: Node.js is not compiled with TypeScript support`;

/**
 * Capabilities needed to start a source rack, exported so unit tests can build fixtures (`node_use_amaro` is a compile-time constant that cannot be changed on this machine).
 *
 * - `isSourceEntry`: a sibling `rack.ts` means a source run; only compiled output needs extra capabilities.
 * - `typescriptSupported`: looks only at build-time `node_use_amaro`. It **must not** use
 *   `process.features.typescript`: it is `false` when the official Node parent carries `--no-experimental-strip-types`,
 *   yet a child explicitly adding `--experimental-strip-types` still runs; judging by it would break healthy environments.
 */
export const rackRuntime = {
	isSourceEntry(dir: string = import.meta.dirname): boolean {
		return existsSync(join(dir, "rack.ts"));
	},
	typescriptSupported(config: { variables?: Record<string, unknown> } = process.config): boolean {
		// Only an explicit build-time "off" counts as unsupported; a missing field is left to the child to report, never pre-rejecting a newer Node.
		return config?.variables?.["node_use_amaro"] !== false;
	},
};

/**
 * Actionable hint for the user when the environment lacks TypeScript stripping (no stack, only how to fix it).
 *
 * `reason` is a **verified** cause supplied by the caller: only when the build-time field really read `false` may it say
 * `node_use_amaro=false`; when the cause is inferred from a child's error line the field may never have been read, so its value must not be invented.
 */
export function typeScriptEnvironmentHint(reason: BilingualText = ENV_HINT_DEFAULT, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `Node.js ${process.version} (${process.execPath}) ${reason.en}; the rack source cannot be run directly - use the official Node.js >=22.19.0 / 24.x (or a distribution's full build), or run the rack.js produced by tsc`,
		zh: `Node.js ${process.version}（${process.execPath}）${reason.zh}，无法直接运行 rack 源码；请改用官方 Node.js ≥22.19.0 / 24.x（或发行版的完整构建），或改用 tsc 编译后的 rack.js 运行`,
	});
}

function hintCannotStart(name: string, failure: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `rack ${name} cannot start: ${failure}`,
		zh: `rack ${name} 无法启动：${failure}`,
	});
}

function hintCrashLogNote(summary: string, logFile: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `${summary} (crash log: ${logFile})`,
		zh: `${summary}（崩溃日志：${logFile}）`,
	});
}

function hintCrashLogSuffix(logFile: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: ` (crash log: ${logFile})`,
		zh: `（崩溃日志：${logFile}）`,
	});
}

function hintRespawnExhausted(name: string, attempts: number, headline: string | undefined, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `rack ${name}: ${attempts} consecutive respawns failed; automatic retry is disabled${headline ? ` (${headline})` : ""}`,
		zh: `rack ${name}: 连续 ${attempts} 次重拉失败，不再自动重试${headline ? `（${headline}）` : ""}`,
	});
}

function hintProtocolFrameCorrupt(name: string, message: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `rack ${name} received an unparsable protocol frame (${message})`,
		zh: `rack ${name} 收到无法解析的协议帧（${message}）`,
	});
}

function hintExitUnconfirmed(name: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `rack ${name} did not confirm exit`,
		zh: `rack ${name} 未确认退出`,
	});
}

function hintStaleDirReleaseFailed(member: string, stale: string, message: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `member ${member}'s isolated directory ${stale} is unusable, and releasing the old session failed: ${message}`,
		zh: `成员 ${member} 的隔离目录 ${stale} 不可用，但旧会话释放失败：${message}`,
	});
}

function hintStaleDirWhy(staleExists: boolean, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: staleExists ? "exists but its git worktree metadata is stale" : "no longer exists",
		zh: staleExists ? "存在但 git worktree 元数据已失效" : "已不存在",
	});
}

function hintTaskStopped(name: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: `${name}'s task has stopped`,
		zh: `${name} 的任务已停止`,
	});
}

/** 崩溃摘要尾巴上的 cwd 提示：zh 沿用原文的全角括号（en 用半角，避免英文里混全角标点）。 */
function hintCwdNote(cwd: string, lang?: StewardLanguage): string {
	return pickLang(lang, {
		en: ` (cwd: ${cwd})`,
		zh: `（cwd: ${cwd}）`,
	});
}

/** 拒绝回落到根主目录起会话：`why` 由调用方先按同一语种取好（见 `hintStaleDirWhy`）。 */
function hintStaleDirRefusal(
	member: string,
	stale: string,
	why: string,
	cwd: string,
	lang?: StewardLanguage,
): string {
	return pickLang(lang, {
		en: `member ${member}'s isolated directory ${stale} ${why}: refusing to fall back to the project root ${cwd} for a session (to avoid writing the root main branch); rebuild the worktree, call setMemberDir again, then dispatch`,
		zh: `成员 ${member} 的隔离目录 ${stale} ${why}：拒绝回落到项目主目录 ${cwd} 启动会话（避免误写根主分支），请重建 worktree 后重新 setMemberDir 再派活`,
	});
}

/** `typeScriptEnvironmentHint` 的缺省原因（构建期字段没读到时的说法）。 */
export const ENV_HINT_DEFAULT: BilingualText = {
	en: "TypeScript type stripping support is not enabled at compile time",
	zh: "在编译期没有启用 TypeScript 擦除支持",
};

/** 构建期字段真读到 `false` 时才敢点名的原因。 */
export const ENV_HINT_BUILD: BilingualText = {
	en: "TypeScript type stripping support is not enabled at compile time (node_use_amaro=false)",
	zh: "在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）",
};

/** 人类可见文案的语种：宿主/子进程都拿不到 runtime 配置，沿用 rack 侧盘上口径（读不到按 en）。 */
function langAt(stewardRoot: string | undefined, cwd: string): StewardLanguage {
	return memberLanguageOf(stewardRoot ?? join(cwd, ".pi", "steward"));
}

/**
 * The list of host.ts human-visible texts (en/zh versions).
 *
 * Convention: zh is always verbatim from `e594474:src/rack/host.ts` before the migration, en is the current English, and a missing `lang` means en.
 * Model-visible RPC receipts (`replyMemberRpc`'s `text`) are **not** in this table and stay English-only.
 * The table exists so tests can cover "en has zero CJK + zh matches the original verbatim" entry by entry.
 */
export const HOST_HUMAN_TEXT = {
	typeScriptEnvironmentHint,
	cannotStart: hintCannotStart,
	crashLogNote: hintCrashLogNote,
	crashLogSuffix: hintCrashLogSuffix,
	cwdNote: hintCwdNote,
	respawnExhausted: hintRespawnExhausted,
	protocolFrameCorrupt: hintProtocolFrameCorrupt,
	exitUnconfirmed: hintExitUnconfirmed,
	staleDirReleaseFailed: hintStaleDirReleaseFailed,
	staleDirWhy: hintStaleDirWhy,
	staleDirRefusal: hintStaleDirRefusal,
	taskStopped: hintTaskStopped,
} as const;

/**
 * Whether the child really exited because "this machine's Node lacks TypeScript stripping" (this kind of failure is identical no matter how often it is respawned).
 *
 * Both must hold: **non-zero exit** + one stderr line byte-for-byte equal to `NO_TYPESCRIPT_LINE`.
 * A successful process's startup hint, a path, or a fixture log merely mentioning the same line does not count as evidence.
 */
function typeScriptUnsupportedEvidence(stderr: string, exitCode: number | null | undefined): boolean {
	if (exitCode === 0 || exitCode === null || exitCode === undefined) return false;
	return stderr.split("\n").some((line) => line.trimEnd() === NO_TYPESCRIPT_LINE);
}

/**
 * Build the environment variables for the rack child process:
 * The Pi SDK's codemode module defaults to a global `DEFAULT_MAX_CODEMODE_WORKERS = 2` (queueing times out after 60s),
 * but a single rack process hosts `rackSize` (6 by default) members; when `PI_CODEMODE_MAX_WORKERS` is not explicitly configured,
 * automatically pass through `max(2, rackSize)` so concurrent slow scripts in one rack do not starve each other.
 */
export function rackSpawnEnv(rackSize: number, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const existing = baseEnv.PI_CODEMODE_MAX_WORKERS;
	const parsed = existing !== undefined ? Number(existing) : Number.NaN;
	const workers = Number.isInteger(parsed) && parsed > 0
		? parsed
		: Math.max(2, Math.floor(Number.isFinite(rackSize) ? rackSize : 6));
	return {
		...baseEnv,
		PI_CODEMODE_MAX_WORKERS: String(workers),
		// Prevent the rack child from recursively loading pi-steward itself when it loads user global extensions.
		PI_STEWARD_IN_RACK: "1",
	};
}

export class RackProcess {
	readonly name: string;
	private child: ChildProcess | undefined;
	private buffer = "";
	private seq = 0;
	private pending = new Map<string, Pending>();
	/** 成员 → session 文件（跨进程重拉都要保留）。 */
	private sessions = new Map<string, string>();
	/** 成员 → 角色名（决定工具集，重拉后要照原样重建）。 */
	private roles = new Map<string, string>();
	/** 成员 → 角色 system prompt（若有）。 */
	private prompts = new Map<string, string>();
	/** 成员 → 代号 / 直属上级（report 的落款与默认收件人）。 */
	private codenames = new Map<string, string>();
	private ups = new Map<string, string>();
	/** 成员 → 所属部门（空串 = 直属 boss）；report 帧带出去，供交接落盘。 */
	private departments = new Map<string, string>();
	private parentDepartments = new Map<string, string>();
	/** 成员 → 模型与思考强度配置（覆盖 Pi 默认）。 */
	private models = new Map<string, string>();
	private thinkingLevels = new Map<string, ThinkingLevel>();
	/** 成员 → 代次（报告 H3）：同名重招是新的人，rack 侧据此丢弃旧会话。 */
	private generations = new Map<string, number>();
	/** 成员 → 工作目录（缺省是池的 cwd）。并行写任务时指到临时 worktree。 */
	private dirs = new Map<string, MemberDirectory>();
	/** 成员 → 最新 `[STEWARD ACTIVE]` 动态状态块。 */
	private contexts = new Map<string, MemberContextBlock | null>();
	/** 成员 → 当前任务级只读分析单开关（随 spawn/rebind 透传，防子进程重拉丢失）。 */
	private readOnlyTasks = new Map<string, boolean>();
	/** 当前这个子进程里已经 spawn 过的成员（进程一死就作废）。 */
	private spawned = new Set<string>();
	/** 正在 spawn 的成员，避免并发重复 spawn。 */
	private spawning = new Map<string, Promise<void>>();
	/** 已分配给本进程的成员（含尚未 spawn 的），用于容量规划。 */
	private assigned = new Set<string>();
	/** 成员 → 正在被丢弃的旧会话（`spawnMember()` 先等它）。 */
	private dropping = new Map<string, Promise<void>>();
	/** 成员 → 下次冷 spawn 时顺带执行的跨角色历史蒸馏请求。 */
	private pendingDistill = new Map<string, RoleDistillSpec>();

	setPendingRoleDistill(member: string, distill: RoleDistillSpec | undefined): void {
		if (distill) this.pendingDistill.set(member, distill);
		else this.pendingDistill.delete(member);
	}

	/** 已启动的会话需要确认重建成功，后续重拉才沿用新目录。 */
	async setDir(member: string, dir: string | undefined, worktreeLock?: string): Promise<void> {
		const spawning = this.spawning.get(member);
		if (spawning) await spawning;
		const want = { cwd: dir ?? this.cwd, worktreeLock };
		if (this.spawned.has(member)) {
			await this.send(this.spawnFrame(member, "cwd", want), SET_DIR_TIMEOUT_MS, "setDir(cwd)");
		}
		if (dir) this.dirs.set(member, want);
		else this.dirs.delete(member);
	}

	/** 惰性退出隔离目录：只释放隔离会话与 checkout 锁，不在主目录急切冷启（下次派活再按目标目录创建）。 */
	async releaseDir(member: string, timeoutMs = RELEASE_DIR_TIMEOUT_MS): Promise<void> {
		const spawning = this.spawning.get(member);
		if (spawning) await spawning;
		if (this.spawned.has(member) && this.dirs.has(member)) {
			await this.send({ type: "release-dir", name: member }, timeoutMs);
			this.spawned.delete(member);
		}
		this.dirs.delete(member);
	}

	async updateBinding(member: string, roleDistill?: RoleDistillSpec): Promise<boolean> {
		const spawning = this.spawning.get(member);
		if (spawning) await spawning;
		if (!this.spawned.has(member)) return false;
		const timeoutMs = roleDistill ? Math.max(UPDATE_BINDING_TIMEOUT_MS, 105_000) : UPDATE_BINDING_TIMEOUT_MS;
		await this.send(this.spawnFrame(member, "rebind", undefined, roleDistill), timeoutMs, "updateBinding(rebind)");
		this.pendingDistill.delete(member);
		return true;
	}

	/** 成员在当前活着的 rack 里是否已有活跃会话（用于非冷启动静默投递）。 */
	hasMember(member: string): boolean {
		return this.isUp && this.spawned.has(member);
	}
	private listeners: Array<(session: string, event: RackEvent) => void> = [];
	private crashListeners: Array<(reason: string, members: string[]) => void> = [];
	private recoverListeners: Array<(member: string) => void> = [];
	/** 主动关闭（shutdown）时置位：此时退出不算崩溃，不重拉。 */
	private disposed = false;
	/** 本代进程已退出、尚未接回会话：此时对外报「不在线」。 */
	private dead = false;
	/** 崩溃前活着、需要在重拉后接回的成员；接回成功时通知上层「活过来了」。 */
	private pendingRecover = new Set<string>();
	/**
	 * The child generation whose crash has already been reported on its behalf (R-02).
	 *
	 * Internal suicide (`reportCrashBeforeDeath`) reports once before SIGKILL, and when node dispatches exit the handler
	 * must not report again. It is cleared right after reporting, so it only blocks "the same crash of the same process generation"
	 * and never permanently silences a real crash that follows.
	 */
	private announced: ChildProcess | undefined;
	/** 连续重拉失败次数（R-01）：0 表示上一代活得够久、或还没崩过。 */
	private respawnFailures = 0;
	/** 这一代是什么时候拉起来的，用来判断「上一次重拉到底活下来没有」。 */
	private spawnedAt: number | undefined;
	/** 排队中的重拉定时器；dispose/彻底放弃时必须清掉，否则关了还拉。 */
	private respawnTimer: NodeJS.Timeout | undefined;
	/** 最近一次子进程崩溃时捕获到的 stderr 尾部（用于重拉耗尽时附带根因）。 */
	private lastStderr = "";
	/**
	 * Actionable hint when the environment itself lacks TypeScript stripping (non-empty means "respawning is bound to fail").
	 *
	 * Distro Node (e.g. Debian/Ubuntu's /usr/bin/node) often has Amaro off at build time, and a source rack hits
	 * `ERR_NO_TYPESCRIPT` as soon as it starts. That is not an occasional crash: respawning with backoff yields the same error however many times, only filling the crash log,
	 * so record the cause and stop, letting the upper layer mark the member dead and hand the hint to the user verbatim.
	 */
	private environmentFailure: string | undefined;
	/**
	 * Whether this process generation runs the source entry (`rack.ts`) or compiled output (`rack.js`).
	 *
	 * Only a source run can hit "this machine's Node lacks compiled TS stripping": compiled output never strips types,
	 * so its ordinary runtime errors must not be treated as environment incompatibility and permanently stop respawning.
	 */
	private sourceEntry = false;

	private readonly cwd: string;
	private codemode: boolean;
	private readonlySandbox: boolean;
	/** 子进程的 Node 二进制（默认自身；单测可换成发行版 Node 做对照）。 */
	private readonly execPath: string;
	/**
	 * Child entry override (auto-selected as `rack.ts` / `rack.js` by default). For unit-test fixtures only:
	 * a branch like "the compiled build hits an ordinary error" needs an entry that is an existing process without depending on a real rack run.
	 */
	private readonly entryOverride: string | undefined;
	/** `.pi/steward` 的真实路径（由池下发，成员侧 get_task 据此读账本）。 */
	private readonly stewardRoot: string | undefined;
	/** 人类可见文案的语种（spawn 帧/告警都是人看的）：跟着任务现场配置走，读不到按 en。 */
	private get lang(): StewardLanguage {
		return langAt(this.stewardRoot, this.cwd);
	}

	/** 本 rack 设计的并发成员容量，用于按比例透传 `PI_CODEMODE_MAX_WORKERS`。 */
	private readonly rackSize: number;
	/** 员工会话上下文压缩配置。 */
	private memberCompaction: MemberCompactionSpec | undefined;

	/** 热更新运行期会话级配置（下次 spawn/rebind 帧立即下发到 rack 子进程）。 */
	updateRuntimeSettings(next: {
		codemode?: boolean;
		readonlySandbox?: boolean;
		memberCompaction?: MemberCompactionSpec;
	}): void {
		if (typeof next.codemode === "boolean") this.codemode = next.codemode;
		if (typeof next.readonlySandbox === "boolean") this.readonlySandbox = next.readonlySandbox;
		if (next.memberCompaction !== undefined) this.memberCompaction = { ...next.memberCompaction };
	}

	/**
	 * `options.execPath` overrides the Node binary used by the child, for unit-test comparison only (a real run always uses process.execPath):
	 * the regression "a compiled rack still starts on distro Node" must really use that binary rather than trusting the capability check.
	 * `options.entry` likewise overrides the entry script, to build a deterministic fixture for "a compiled child reports an ordinary error".
	 */
	constructor(
		name: string,
		cwd: string,
		codemode = true,
		stewardRoot?: string,
		readonlySandbox = true,
		options: { execPath?: string; entry?: string; rackSize?: number; memberCompaction?: MemberCompactionSpec } = {},
	) {
		this.name = name;
		this.cwd = cwd;
		this.codemode = codemode;
		this.stewardRoot = stewardRoot;
		this.readonlySandbox = readonlySandbox;
		this.execPath = options.execPath ?? process.execPath;
		this.entryOverride = options.entry;
		this.rackSize = options.rackSize ?? 6;
		this.memberCompaction = options.memberCompaction;
	}

	onEvent(listener: (session: string, event: RackEvent) => void): void {
		this.listeners.push(listener);
	}

	private rpcHandler?: (session: string, request: MemberRpcPayload) => Promise<MemberRpcReply>;

	/** 注册成员侧同步 RPC 处理器（rack → host → rack 双向配对）。 */
	onMemberRpc(handler: (session: string, request: MemberRpcPayload) => Promise<MemberRpcReply>): void {
		this.rpcHandler = handler;
	}

	replyMemberRpc(rpcId: string, reply: MemberRpcReply): boolean {
		const stdin = this.child?.stdin;
		if (!this.isUp || !stdin) return false;
		try {
			stdin.write(
				`${JSON.stringify({
					type: "member_rpc_reply",
					rpcId,
					ok: reply.ok,
					text: reply.text,
					...(reply.details ? { details: reply.details } : {}),
				})}\n`,
			);
			return true;
		} catch {
			return false;
		}
	}

	/** 订阅「成员重新上线」（重拉后重放 spawn 成功）。 */
	onRecover(listener: (member: string) => void): void {
		this.recoverListeners.push(listener);
	}

	/** 订阅「本进程没了」——重拉之前先让上层把成员标成 dead、把未完成的活重派。 */
	onCrash(listener: (reason: string, members: string[]) => void): void {
		this.crashListeners.push(listener);
	}

	private fireCrash(reason: string, members = [...this.assigned]): void {
		for (const listener of this.crashListeners) listener(reason, members);
	}

	get isUp(): boolean {
		return !this.disposed && this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
	}

	/** 进程在线且会话已接回（可以立刻干活）。 */
	get isReady(): boolean {
		return this.isUp && !this.dead && this.spawned.size > 0;
	}

	get sessionNames(): string[] {
		return [...this.sessions.keys()];
	}

	get spawnedNames(): string[] {
		return [...this.spawned];
	}

	get memberCount(): number {
		return this.assigned.size;
	}

	assign(member: string): void {
		this.assigned.add(member);
	}

	unassign(member: string): void {
		this.assigned.delete(member);
		this.sessions.delete(member);
		this.spawned.delete(member);
		this.contexts.delete(member);
		// The person is no longer in this rack; do not reconnect their session after a respawn.
		this.pendingRecover.delete(member);
	}

	/**
	 * Start the process (lazy entry: `send()` lands here when the process is gone).
	 *
	 * The caller may be a real assignment from the foreground or a session replay after a respawn, and the two cannot be told apart,
	 * so **`respawnFailures` is left untouched here**: consecutive failures are judged only by "how long the previous generation lived"
	 * (computed from `spawnedAt` in `respawn()`), otherwise one respawn would reset the counter and the backoff would never take effect.
	 * "No automatic retry once capped" also cannot deadlock: a real assignment still lands here and starts one immediately.
	 */
	private ensure(): void {
		if (this.disposed) throw new Error(`rack ${this.name} is closed`);
		if (this.isUp) return;
		// Report only once when the environment lacks the capability: the previous hint was already handed up, and repeating it changes nothing.
		if (this.environmentFailure) throw new Error(hintCannotStart(this.name, this.environmentFailure, this.lang));
		// A process really is about to start: void the previously queued backoff respawn (otherwise one more would be started afterwards).
		this.clearRespawnTimer();
		// A source run uses rack.ts; after being compiled by tsc (unit tests / manual checks) it is rack.js.
		const dir = import.meta.dirname;
		const source = rackRuntime.isSourceEntry(dir);
		this.sourceEntry = source;
		// When the environment lacks TypeScript stripping, do not even try to spawn the source entry: give the fix that can actually be followed first.
		// Here `node_use_amaro=false` may be said: `typescriptSupported()` only negates when the build-time field really read false.
		if (source && !rackRuntime.typescriptSupported()) {
			this.environmentFailure = typeScriptEnvironmentHint(ENV_HINT_BUILD, this.lang);
			throw new Error(hintCannotStart(this.name, this.environmentFailure, this.lang));
		}
		const entry = this.entryOverride ?? (source ? join(dir, "rack.ts") : join(dir, "rack.js"));
		const child = spawn(this.execPath, ["--experimental-strip-types", "--no-warnings", entry], {
			cwd: this.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: rackSpawnEnv(this.rackSize),
			// On POSIX make each rack its own process-group leader, so a stuck rack can be reaped as a whole tree by negative PID,
			// preventing a wedged grandchild bash inside a worktree from becoming an orphan that keeps occupying the directory or a lock.
			...(process.platform !== "win32" ? { detached: true } : {}),
		});
		this.child = child;
		this.dead = false;
		this.spawnedAt = Date.now();
		let stderrTail = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => this.ingest(chunk));
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			if (process.env.PI_STEWARD_DEBUG) process.stderr.write(chunk);
			stderrTail += chunk;
			if (stderrTail.length > DEFAULT_MAX_DETAIL_CHARS) {
				stderrTail = stderrTail.slice(stderrTail.length - DEFAULT_MAX_DETAIL_CHARS);
			}
		});
		child.stdin?.on("error", (error) => {
			if (this.child === child) {
				appendCrashLog({
					source: "rack-stdin-error",
					cwd: this.cwd,
					rack: this.name,
					members: [...this.assigned],
					summary: `rack ${this.name} stdin error: ${error.message}`,
					detail: stderrTail || undefined,
					error,
				});
				this.failAll(`rack ${this.name}: ${error.message}`);
			}
		});
		// When spawn fails (cwd missing, node cannot start) node emits only error + close, never exit;
		// since teardown and respawn were only done on exit, that generation became a zombie that "never exits": no crash reported,
		// not marked dead, backoff never taking effect (it re-spawned on every send, hundreds of times in 3 seconds).
		// So exit / close converge on the same "this generation is over" handler, and settle exactly once.
		let settled = false;
		let spawnError: Error | undefined;
		let spawnLogFile: string | undefined;
		const settle = (code: number | null, signal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			// Only the exit of "the current" process triggers cleanup; otherwise a freshly respawned process would be hit by mistake.
			if (this.child !== child) return;
			if (this.disposed) return;
			// This generation is dead, but grandchildren in the group (bash started by the rack) may still be alive and writing the same worktree:
			// settle with one extra group kill (negative PID) to reap the orphans too; the call is a no-op when the group is already empty.
			this.killChildTree(child);
			this.child = undefined;
			// The previous generation may have been cut off mid-JSON by SIGKILL: without clearing the buffer, it would be glued to
			// `{...half line}{...first frame}` when the new process's first frame arrives, JSON.parse fails and it is silently dropped, making the new generation's first frame vanish.
			this.buffer = "";
			this.lastStderr = stderrTail;
			// The child itself reports "this machine's Node lacks compiled TypeScript stripping": record the cause and stop pointless respawning.
			// It holds only for a source run with a **non-zero exit + Node's complete error line**: ordinary errors of the compiled build, or a startup hint of a successful process
			// mentioning this error code, must all still respawn normally. The field value may not have been read, so the hint never invents `node_use_amaro`.
			const unsupported = this.sourceEntry && typeScriptUnsupportedEvidence(stderrTail, code);
			if (unsupported) this.environmentFailure = typeScriptEnvironmentHint(ENV_HINT_DEFAULT, this.lang);
			const cwdNote = hintCwdNote(this.cwd, this.lang);
			const baseReason = spawnError
				? `rack ${this.name} spawn failed: ${spawnError.message}${cwdNote}`
				: `rack ${this.name} exited (code=${code ?? "null"}, signal=${signal ?? "null"})${cwdNote}`;
			const headline = spawnError ? undefined : extractErrorHeadline(stderrTail);
			const wasSpawned = [...this.spawned];
			const affected = wasSpawned.length > 0 ? wasSpawned : [...this.assigned];
			// When the environment is incompatible, users must see "how to fix it", not just the exit code and the first stack line.
			const summary = unsupported
				? hintCannotStart(this.name, this.environmentFailure ?? "", this.lang)
				: headline
					? `${baseReason}: ${headline}`
					: baseReason;
			// The spawn-failure crash log's error handler already wrote one; reference the same file here instead of writing another.
			const logFile = spawnError
				? spawnLogFile
				: appendCrashLog({
						source: "rack-exit",
						cwd: this.cwd,
						rack: this.name,
						members: affected,
						exitCode: code,
						signal,
						summary,
						detail: stderrTail || undefined,
					});
			const reason = logFile ? hintCrashLogNote(summary, logFile, this.lang) : summary;
			this.failAll(reason);
			// The new process knows nothing about the old sessions: void this generation's spawn record and replay by session file later.
			this.spawned.clear();
			this.spawning.clear();
			this.dead = true;
			// The previous generation's crash already registered members that are still alive and awaiting reconnection in pendingRecover.
			// The immediately following generation may have failed to spawn (cwd unusable) and spawned nobody,
			// in which case it **must not** be overwritten with an empty wasSpawned: those members are not recovered yet, and after a successful respawn
			// their sessions would be neither replayed nor sent a recover notice (the member stays "alive but never back online" forever).
			this.pendingRecover = new Set([...this.pendingRecover, ...wasSpawned]);
			// Report the death first (the upper layer marks dead and reassigns unfinished work), then respawn immediately and reconnect the sessions.
			// Internal suicide (`reportCrashBeforeDeath`) already reported on behalf of this generation; do not report twice (R-02).
			const announced = this.announced === child;
			this.announced = undefined;
			if (!announced) this.fireCrash(reason, wasSpawned);
			// A missing environment capability is not an occasional crash: respawning only repeats the same error, so stop and let the upper layer hand the hint to the user.
			if (this.environmentFailure) return;
			this.respawn();
		};
		child.on("exit", (code, signal) => settle(code, signal));
		// A normal exit emits exit before close, and settled guarantees one settlement; a spawn failure emits only close.
		child.on("close", (code, signal) => settle(code, signal));
		child.on("error", (error) => {
			if (this.child !== child) return;
			if (child.pid === undefined) {
				// No pid means this generation never started: there will be no exit, and close may arrive only after the caller
				// caught the rejection and retried, replacing this.child — that close would then be judged "the old process" by the reference guard
				// and skipped, losing the offline notice. So settle here instead,
				// with `settled` + the reference guard deduplicating on close (one failure is still reported only once).
				// Only this "never started" error counts as a spawn failure: an error received while the process is already running
				// (e.g. a failed kill) must stay as-is, and the following exit must not be settled as spawn failed nor have its crash log replaced.
				//   nor let it replace the exit's own crash log.
				spawnError ??= error;
				spawnLogFile ??= appendCrashLog({
					source: "rack-spawn-error",
					cwd: this.cwd,
					rack: this.name,
					members: [...this.assigned],
					summary: `rack ${this.name} spawn error: ${error.message}`,
					detail: stderrTail || undefined,
					error,
				});
				settle(null, null);
				return;
			}
			const logFile = appendCrashLog({
				source: "rack-spawn-error",
				cwd: this.cwd,
				rack: this.name,
				members: [...this.assigned],
				summary: `rack ${this.name} spawn error: ${error.message}`,
				detail: stderrTail || undefined,
				error,
			});
			const suffix = logFile ? hintCrashLogSuffix(logFile, this.lang) : "";
			this.failAll(`rack ${this.name}: ${error.message}${suffix}`);
		});
	}

	/** 这个成员在本进程里被 spawn 时用的目录（没 spawn 过就是池的 cwd）。 */
	dirOf(member: string): string {
		return this.dirs.get(member)?.cwd ?? this.cwd;
	}

	/**
	 * Drop a member's directory registration (local bookkeeping only, no RPC).
	 *
	 * Used only when `release-dir` cannot be sent at all (the process is gone): there is no session to migrate, and
	 * keeping the registration would make the next spawn land back on a checkout that is about to be cleaned up.
	 */
	forgetDir(member: string): void {
		this.dirs.delete(member);
	}

	/**
	 * Register "this member's old session is being discarded".
	 *
	 * `spawnMember()` waits for it first: when dispose and spawn contend for the same name, the new session would not get its own
	 * session file, or the old session's name would be written into the new file (observed by the probe).
	 */
	waitDropping(name: string, pending: Promise<void>): void {
		this.dropping.set(name, pending);
	}

	/**
	 * Record which generation this is (both spawn and cwd frames carry it).
	 *
	 * The `generations` entry in the pool is only the pool's bookkeeping; to emit frames the rack side needs its own copy,
	 * which was never written before, so **every generation called itself generation 1**: `session_info` always wrote
	 * `<codename>#1`, and two generations rehired under the same name merged into one person for outside observers.
	 */
	rememberGeneration(name: string, generation: number): void {
		this.generations.set(name, generation);
	}

	/** 缓存成员最新动态状态块；若该成员已在本进程 spawn 且进程活着，立刻推送给 rack。 */
	async pushContext(name: string, context: MemberContextBlock | null): Promise<void> {
		this.contexts.set(name, context);
		if (!this.isUp || !this.spawned.has(name)) return;
		await this.send({ type: "context", name, context }, 15_000);
	}

	/** 同步成员当前任务的只读分析单守卫；进程活着且已 spawn 时立即推送。 */
	async pushTaskReadOnly(name: string, readOnly: boolean): Promise<void> {
		if (readOnly) this.readOnlyTasks.set(name, true);
		else this.readOnlyTasks.delete(name);
		if (!this.isUp || !this.spawned.has(name)) return;
		await this.send({ type: "task-mode", name, readOnly }, 15_000);
	}

	/** 在本进程里 spawn 一个成员（幂等：并发调用共享同一个 promise）。 */
	spawnMember(name: string): Promise<void> {
		const inflight = this.spawning.get(name);
		if (inflight) return inflight;
		// Wait for the old session's dispose to land: otherwise spawn and dispose contend for the same name,
		// producing "the new session has no session file" or "the old name written into the new file".
		const dropping = this.dropping.get(name);
		if (dropping) {
			// Remove the registration before recursing: the recursion looks up `spawning` again, and leaving it would make two promises await each other.
			this.dropping.delete(name);
			const next = dropping.catch(() => undefined).then(() => {
				// Detach itself from `spawning` before the recursive call, or it would receive the very promise it is waiting on.
				this.spawning.delete(name);
				return this.#spawnNow(name);
			});
			this.spawning.set(name, next);
			void next.finally(() => this.spawning.delete(name));
			return next;
		}
		return this.#spawnNow(name);
	}

	private spawnFrame(
		name: string,
		type: "spawn" | "cwd" | "rebind",
		dir = this.dirs.get(name),
		roleDistill?: RoleDistillSpec,
	): Record<string, unknown> {
		const model = this.models.get(name);
		const thinkingLevel = this.thinkingLevels.get(name);
		return {
			type,
			name,
			cwd: dir?.cwd ?? this.cwd,
			worktreeLock: dir?.worktreeLock,
			sessionFile: this.sessions.get(name),
			role: this.roles.get(name) ?? "worker",
			systemPrompt: this.prompts.get(name),
			codename: this.codenames.get(name) ?? name,
			up: this.ups.get(name) ?? "boss",
			department: this.departments.get(name) ?? "",
			parentDepartment: this.parentDepartments.get(name) ?? "",
			generation: this.generations.get(name) ?? 1,
			codemode: this.codemode,
			readonlySandbox: this.readonlySandbox,
			...(this.memberCompaction ? { memberCompaction: this.memberCompaction } : {}),
			...(this.stewardRoot ? { stewardRoot: this.stewardRoot } : {}),
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(this.contexts.has(name) ? { initialContext: this.contexts.get(name) ?? null } : {}),
			...(this.readOnlyTasks.get(name) ? { readOnlyTask: true } : {}),
			...(roleDistill ? { roleDistill } : {}),
		};
	}

	/** 真正发 spawn 帧的那一半（与「等旧会话丢弃」解耦，避免 promise 自环）。 */
	#spawnNow(name: string): Promise<void> {
		if (this.spawned.has(name)) return Promise.resolve();
		const distill = this.pendingDistill.get(name);
		const timeoutMs = distill ? Math.max(SPAWN_TIMEOUT_MS, 105_000) : SPAWN_TIMEOUT_MS;
		const task = this.send(this.spawnFrame(name, "spawn", undefined, distill), timeoutMs, "spawnMember(spawn)")
			.then(() => {
				this.spawned.add(name);
				if (distill) this.pendingDistill.delete(name);
				if (!this.pendingRecover.delete(name)) return;
				for (const listener of this.recoverListeners) listener(name);
			})
			.finally(() => {
				this.spawning.delete(name);
			});
		this.spawning.set(name, task);
		return task;
	}

	/**
	 * Ask the rack to discard a member's session (used on rehiring under the same name, report H3).
	 *
	 * Send dispose only, not shutdown: other members in the same rack keep running.
	 * Clear this process's spawn/session records as well, so the next ensureMember replays on the new session file.
	 */
	async dropSession(name: string): Promise<void> {
		if (!this.isUp) return;
		// Remember "which session file this generation hung on when discarded": dispose is asynchronous, and meanwhile the pool may
		// already have bound the next generation for the same name (`bindSession()`), so a blind delete would wipe the **new** registration too,
		// leaving the next generation without a session file and writing into memory (probe-observed: lin.2.jsonl was never created).
		const dropped = this.sessions.get(name);
		try {
			await this.send({ type: "dispose", name }, 10_000);
		} catch {
			// A failed discard does not block: the rack side blocks once more by generation on spawn.
		} finally {
			this.spawned.delete(name);
			if (this.sessions.get(name) === dropped) this.sessions.delete(name);
		}
	}

	/** 重拉之后把已知会话重新 spawn 回来（否则进程是空的，成员没法接活）。 */
	resumeSessions(names = this.sessionNames): void {
		for (const name of names) {
			void this.spawnMember(name).catch(() => {
				// One member failing does not affect the others; the next prompt patches it up.
			});
		}
	}

	/**
	 * Bring the process back in the background after a crash (R-01: exponential backoff with an attempt cap).
	 *
	 * The first exit respawns immediately: a single fall, a simulated crash via `killRack()`, a relaunch after a host reboot —
	 * none of these can wait, or one crash would turn a 10-minute task into "respawn half a beat late".
	 * Only when "the last respawn did not live past `RESPAWN_HEALTHY_MS` before exiting" does it count as a consecutive failure,
	 * queueing at 200ms → 400ms → … capped at 5s; beyond `RESPAWN_MAX_ATTEMPTS` it stops respawning endlessly
	 * and hands over to `fireCrash()` so the upper layer marks the member dead (the next `prompt`/`ensureMember` opens a fresh round).
	 */
	private respawn(): void {
		this.clearRespawnTimer();
		// The environment itself does not qualify (no TypeScript stripping): any respawn is bound to fail, so queue none.
		if (this.environmentFailure) return;
		const lived = this.spawnedAt === undefined ? Number.POSITIVE_INFINITY : Date.now() - this.spawnedAt;
		this.respawnFailures = lived >= RESPAWN_HEALTHY_MS ? 0 : this.respawnFailures + 1;
		if (this.respawnFailures > RESPAWN_MAX_ATTEMPTS) {
			const headline = extractErrorHeadline(this.lastStderr);
			const summary = hintRespawnExhausted(this.name, RESPAWN_MAX_ATTEMPTS, headline, this.lang);
			const logFile = appendCrashLog({
				source: "rack-respawn-exhausted",
				cwd: this.cwd,
				rack: this.name,
				members: [...this.assigned],
				summary,
				detail: this.lastStderr || undefined,
			});
			this.fireCrash(logFile ? hintCrashLogNote(summary, logFile, this.lang) : summary, [...this.assigned]);
			return;
		}
		if (this.respawnFailures <= 1) {
			this.spawnNow();
			return;
		}
		const delay = Math.min(RESPAWN_BASE_DELAY_MS * 2 ** (this.respawnFailures - 2), RESPAWN_MAX_DELAY_MS);
		this.respawnTimer = setTimeout(() => {
			this.respawnTimer = undefined;
			if (this.disposed) return;
			this.spawnNow();
		}, delay);
	}

	/** 真正拉起进程，并把崩溃前活着的会话重放回去（`ensure()` 失败只报崩溃，不让定时器抛出去）。 */
	private spawnNow(): void {
		try {
			this.ensure();
		} catch (error) {
			this.fireCrash(`rack ${this.name}: respawn failed: ${(error as Error).message}`, [...this.assigned]);
			return;
		}
		if (!this.isUp) return;
		// Replay must follow the backoff too: it used to sit in the exit handler calling `spawnMember()` directly, which went through `send()`
		// into `ensure()` and started a process at once, bypassing the whole backoff.
		for (const name of [...this.pendingRecover]) {
			void this.spawnMember(name).catch(() => {
				// A failed respawn is left to the next prompt's ensureMember.
			});
		}
	}

	private clearRespawnTimer(): void {
		if (this.respawnTimer === undefined) return;
		clearTimeout(this.respawnTimer);
		this.respawnTimer = undefined;
	}

	private ingest(chunk: string): void {
		this.buffer += chunk;
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			const line = this.buffer.slice(0, index).trim();
			this.buffer = this.buffer.slice(index + 1);
			if (line) this.handleLine(line);
			index = this.buffer.indexOf("\n");
		}
	}

	private corruptFrameLogCount = 0;

	private handleLine(line: string): void {
		let frame: Record<string, unknown>;
		try {
			frame = JSON.parse(line) as Record<string, unknown>;
		} catch (error) {
			if (this.corruptFrameLogCount < 5) {
				this.corruptFrameLogCount += 1;
				appendCrashLog({
					source: "rack-protocol-corrupt",
					cwd: this.cwd,
					rack: this.name,
					members: [...this.assigned],
					summary: hintProtocolFrameCorrupt(this.name, (error as Error).message, this.lang),
					detail: line.slice(0, 400),
				});
			}
			return;
		}
		if (frame.type === "reply") {
			const id = typeof frame.id === "string" ? frame.id : undefined;
			if (!id) return;
			const pending = this.pending.get(id);
			if (!pending) return;
			this.pending.delete(id);
			clearTimeout(pending.timer);
			if (frame.ok) pending.resolve((frame.data as Record<string, unknown> | undefined) ?? {});
			else pending.reject(new Error(String(frame.error ?? "rack error")));
			return;
		}
		if (frame.type === "event") {
			const session = String(frame.name ?? "");
			if (!isRackEvent(frame.event)) return;
			for (const listener of this.listeners) listener(session, frame.event);
			return;
		}
		if (frame.type === "member_rpc") {
			const rpcId = typeof frame.rpcId === "string" ? frame.rpcId : "";
			const session = String(frame.name ?? "");
			if (!rpcId || !session || !isRackEvent(frame.request)) return;
			const request = frame.request as MemberRpcPayload;
			const handler = this.rpcHandler;
			if (!handler) {
				this.replyMemberRpc(rpcId, { ok: false, text: "the foreground has not registered a member RPC handler" });
				return;
			}
			void handler(session, request)
				.then((reply) => {
					this.replyMemberRpc(rpcId, reply);
				})
				.catch((error) => {
					this.replyMemberRpc(rpcId, { ok: false, text: `request execution failed: ${(error as Error).message}` });
				});
			return;
		}
		if (frame.type === "fatal") {
			this.failAll(String(frame.error));
		}
	}

	private failAll(reason: string): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(reason));
			this.pending.delete(id);
		}
	}

	/** 不触发重拉：进程不在就直接失败，供健康检查使用。 */
	sendIfUp(cmd: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
		if (!this.isUp) return Promise.reject(new Error(`rack ${this.name} is down`));
		return this.dispatch(cmd, timeoutMs);
	}

	/** 会话管理和既有 RPC 调用沿用默认时限，跟踪式任务显式传入其时限。 */
	send(cmd: Record<string, unknown>, timeoutMs = 900_000, timeoutLabel?: string): Promise<Record<string, unknown>> {
		// A startup failure must become a rejected promise: many callers do `send(...).catch()`, and a synchronous throw would bypass them.
		try {
			this.ensure();
		} catch (error) {
			return Promise.reject(error);
		}
		return this.dispatch(cmd, timeoutMs, timeoutLabel);
	}

	private dispatch(cmd: Record<string, unknown>, timeoutMs: number, timeoutLabel?: string): Promise<Record<string, unknown>> {
		const child = this.child;
		const stdin = child?.stdin;
		if (!child || !stdin) return Promise.reject(new Error(`rack ${this.name} is not running`));
		const id = `c${++this.seq}`;
		const line = `${JSON.stringify({ id, ...cmd })}\n`;
		// label prefers the caller-provided entry name (a timeout receipt must show which step timed out), falling back to cmd.type.
		const label = timeoutLabel ?? (cmd.type === "prompt" && cmd.promptId ? "prompt delivery"
			: cmd.type === "wait-settled" ? "wait-settled registration" : String(cmd.type));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				// The receipt names the entry and the current limit: "after 15s" alone cannot tell which entry is stuck.
				reject(new Error(`rack ${this.name}: timeout on ${label} after ${Math.round(timeoutMs / 1000)}s (limit ${timeoutMs}ms)`));
			}, timeoutMs);
			// A long timer must not keep the process alive on its own: when an assignment sits on an RPC nobody answers, the foreground must be able to exit immediately.
			timer.unref?.();
			// A write failure must settle on the spot: previously write was called bare inside the Promise executor, and a synchronous throw left the
			// pending entry and the long timer to be reclaimed only on timeout, while asynchronous callback errors were lost entirely and the caller waited in vain until the limit.
			const failWrite = (error: Error) => {
				// Yields when the normal reply arrived first and pending was already deleted: the same id settles only once and a completed request must not be rejected again.
				if (!this.pending.delete(id)) return;
				clearTimeout(timer);
				reject(error);
			};
			this.pending.set(id, { resolve, reject, timer });
			try {
				stdin.write(line, (error?: Error | null) => {
					if (error) failWrite(error);
				});
			} catch (error) {
				failWrite(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	rememberSession(name: string, sessionFile: string): void {
		this.sessions.set(name, sessionFile);
	}

	/** 记下成员的角色与专属 prompt（重拉后要照原样重建会话）。 */
	rememberRole(
		name: string,
		role: string,
		systemPrompt?: string,
		identity?: {
			codename?: string;
			up?: string;
			department?: string;
			parentDepartment?: string;
			model?: string;
			thinkingLevel?: ThinkingLevel;
		},
	): void {
		this.roles.set(name, role);
		if (systemPrompt) this.prompts.set(name, systemPrompt);
		else this.prompts.delete(name);
		if (identity?.codename) this.codenames.set(name, identity.codename);
		if (identity?.up) this.ups.set(name, identity.up);
		if (identity?.department !== undefined) this.departments.set(name, identity.department);
		if (identity?.parentDepartment !== undefined) this.parentDepartments.set(name, identity.parentDepartment);
		if (identity?.model) this.models.set(name, identity.model);
		else this.models.delete(name);
		if (identity?.thinkingLevel) this.thinkingLevels.set(name, identity.thinkingLevel);
		else this.thinkingLevels.delete(name);
	}

	/** 进程重拉前，把它承载的 session 全部忘掉，好让 spawn 重新走一遍。 */
	forgetAllSessions(): void {
		this.sessions.clear();
		this.spawned.clear();
	}

	/** 强杀子进程及其进程组（POSIX 下用负 PID 回收孙子进程，避免 worktree 内孤儿 bash 滞留）。 */
	private killChildTree(child: ChildProcess | undefined): void {
		if (!child) return;
		if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
			try {
				process.kill(-child.pid, "SIGKILL");
				return;
			} catch {
				// Fall back to a single-process SIGKILL when the process group is gone or unsupported on this platform.
			}
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore kill errors on an already exited process.
		}
	}

	/** 主动关闭：之后的退出不再算崩溃，也不会重拉。 */
	kill(): void {
		const child = this.child;
		this.disposed = true;
		this.clearRespawnTimer();
		this.child = undefined;
		this.buffer = "";
		this.failAll(`rack ${this.name} killed`);
		this.killChildTree(child);
	}

	/**
	 * Record "in whose name this process reports death", then strip the dying old process's state and hard-kill the process tree immediately.
	 *
	 * Critical ordering invariant:
	 * - `this.child`, `this.spawned` and `this.spawning` must be cleared synchronously **before** `fireCrash(...)`
	 *   and every in-flight RPC rejected (making `this.isUp === false`); otherwise in the next microtask the other innocent members of the same rack,
	 *   on the single `crash: true` retry, would still see `isUp === true && spawned.has(name)` and write the rerun prompt
	 *   into the dying old process's stdin, where everything dies within milliseconds.
	 * - The returned Promise resolves after the OS has really reclaimed the old process (`exit`/`close` arrived, or the 2s safety cap),
	 *   so the `release-dir` timeout path can wait until the SQLite checkout lock is truly released by the kernel before returning `{ confirmed: true }`.
	 */
	reportCrashBeforeDeath(rackName: string): Promise<void> {
		const child = this.child;
		if (!child || this.announced === child) return Promise.resolve();
		const alive = this.spawnedNames;
		this.announced = child;
		this.child = undefined;
		this.buffer = "";
		this.dead = true;
		this.spawned.clear();
		this.spawning.clear();
		this.pendingRecover = new Set([...this.pendingRecover, ...alive]);
		const reason = `rack ${rackName} killed externally`;
		this.failAll(reason);

		const exited =
			child.exitCode !== null || child.signalCode !== null
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						let done = false;
						const finish = () => {
							if (done) return;
							done = true;
							clearTimeout(timer);
							child.off("exit", finish);
							child.off("close", finish);
							resolve();
						};
						const timer = setTimeout(finish, 2_000);
						timer.unref();
						child.once("exit", finish);
						child.once("close", finish);
					});

		this.killChildTree(child);
		this.fireCrash(reason, alive);
		if (!this.disposed && !this.environmentFailure) {
			void exited.then(() => {
				if (!this.disposed && !this.environmentFailure && !this.isUp && this.respawnTimer === undefined) {
					this.respawn();
				}
			});
		}
		return exited;
	}

	/** 有没有真的拉起过子进程（没拉起就不用发 shutdown）。 */
	get isSpawned(): boolean {
		return this.child !== undefined;
	}

	async shutdown(): Promise<void> {
		this.disposed = true;
		this.clearRespawnTimer();
		this.failAll(`rack ${this.name} is closed`);
		const child = this.child;
		if (child?.pid && child.exitCode === null && child.signalCode === null) {
			await new Promise<void>((resolve, reject) => {
				const onExit = () => {
					clearTimeout(force);
					clearTimeout(deadline);
					resolve();
				};
				const force = setTimeout(() => this.killChildTree(child), 2_000);
				const deadline = setTimeout(() => {
					child.off("exit", onExit);
					reject(new Error(hintExitUnconfirmed(this.name, this.lang)));
				}, 4_000);
				child.once("exit", onExit);
				if (child.stdin && !child.stdin.writableEnded) child.stdin.end('{"type":"shutdown"}\n');
			});
		}
		this.child = undefined;
	}
}

type PromptSettlement = { text?: string; error?: string; crash?: boolean; timedOut?: boolean; timeoutKind?: "idle" | "max" };
/** `release-dir` RPC 短超时（ms）：避免卡死工具未响应 `abort` 时按 900s 默认 RPC 超时锁死队列与 worktree 锁。 */
const RELEASE_DIR_TIMEOUT_MS = 15_000;
/**
 * Entry deadlines (ms) for session-lifecycle RPCs. The 900s default is reserved for genuinely long waits; the entries below
 * only wait for delivery/rebuild/rebind confirmation, where the difference is session cold start, and a dead child must not hang the foreground for 15 minutes.
 */
const SPAWN_TIMEOUT_MS = 60_000;
const SET_DIR_TIMEOUT_MS = 30_000;
const UPDATE_BINDING_TIMEOUT_MS = 15_000;
/**
 * `prompt()` waits for the whole turn (an ordinary prompt has no streaming/promptId, and the rack replies with the body only after submitPrompt finishes),
 * so it keeps the 900s model-result budget; only delivery-confirmation entries like insert are shortened. Mixing the long duration into short turns would kill them at 60s (the generation probe takes this entry).
 */
const PROMPT_RESULT_TIMEOUT_MS = 900_000;
const PROMPT_DELIVERY_TIMEOUT_MS = 60_000;
/**
 * The handover ack is not pure delivery confirmation: `receiveHandover` waits for the member to be idle and only acks after the handover message is really written into the session JSONL
 * (the handover book uses this receipt for deduplication, and acking early loses the message if the process crashes). So the handover gets its own budget of the same order as
 * the 15-minute default wait of `insertAndWait`/`settled`; a busy turn exceeding that limit is already clamped by the 900s elsewhere.
 */
const HANDOVER_TIMEOUT_MS = 900_000;

/** 成员还在持续推进工作的事件：每次收到都会刷新无活动超时计时器。 */
const ACTIVITY_EVENTS = new Set([
	"agent_start",
	"request_start",
	"request_end",
	"text_delta",
	"tool_start",
	"tool_end",
	"agent_end",
]);

/**
 * Read a small metadata file; only regular files are accepted, and type checking and reading share the same non-blocking fd.
 *
 * `readFileSync(path)` cannot be used directly: when `<worktree>/.git` is occupied by a FIFO, reading blocks until a writer appears (hanging the whole foreground turn),
 * while "`existsSync` first, then read" leaves a window for concurrent deletion/replacement (team.ts's board-reading algorithm follows the same rule).
 * Returning `undefined` always means "cannot be read as a regular file", and the caller treats it as invalid.
 */
function readRegularFile(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		if (!fstatSync(fd).isFile()) return undefined;
		return readFileSync(fd, "utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Whether the git metadata in the directory really works (filesystem only, no git subprocess):
 * - `.git` is a directory (including a valid symlink to a directory): the metadata directory is `join(cwd, ".git")` itself;
 * - `.git` is a gitfile (including a symlink to a gitfile): the `gitdir:` target must be an existing directory;
 * - linked worktree (gitfile's gitdir has `commondir`): the private `HEAD` lives in gitdir, `objects/` and `refs/` live in the common directory,
 *   liveness is judged across both, but the common directory is not additionally required to carry `HEAD` (that would wrongly reject rare legal layouts);
 * - a gitdir without `commondir` is an independent repo per Git semantics: it must carry its own `HEAD` + `objects/` + `refs/`.
 *
 * Why `existsSync(.git)` alone is not enough: after a worktree is pruned by `git worktree prune`/the parent repo is deleted, both the directory and the pointer file remain,
 * but git refuses every operation — assigning work there makes the member write into a directory that can never be merged, exposed only at acceptance.
 */
function gitWorktreeIntact(cwd: string): boolean {
	const gitDir = resolveGitDir(cwd);
	if (!gitDir) return false;
	if (!existsSync(join(gitDir, "HEAD"))) return false;
	const common = readRegularFile(join(gitDir, "commondir"));
	// An independent gitdir (no `commondir`) is the repo root per Git semantics and must carry all three; a linked worktree that lost
	// `commondir` has no `objects/` in its gitdir and naturally fails — "unreadable is not treated as normal".
	if (common === undefined) return isRepoLayout(gitDir);
	const target = common.trim();
	// An empty `commondir` is corrupt metadata (Git cannot read the root either), not "absent".
	if (!target) return false;
	const commonDir = resolve(gitDir, target);
	return existsSync(join(commonDir, "objects")) && existsSync(join(commonDir, "refs"));
}

/**
 * Resolve the metadata directory `.git` points to; `undefined` = unusable (missing, broken link, FIFO/device, link loop, illegal pointer content).
 *
 * Do a single `statSync` so the kernel follows links (`statSync` follows, `lstatSync` does not), and catch every error:
 * a link loop throws `ELOOP` and a dangling link `ENOENT`; both are treated as invalid, and no exception leaks into the assignment path.
 */
function resolveGitDir(cwd: string): string | undefined {
	const entry = join(cwd, ".git");
	let stats: Stats | undefined;
	try {
		stats = statSync(entry, { throwIfNoEntry: false }) ?? undefined;
	} catch {
		return undefined;
	}
	if (!stats) return undefined;
	if (stats.isDirectory()) return entry;
	if (!stats.isFile()) return undefined;
	const pointer = /^gitdir:\s*(.+)$/i.exec((readRegularFile(entry) ?? "").trim());
	const target = pointer?.[1]?.trim();
	if (!target) return undefined;
	const gitDir = resolve(cwd, target);
	return existsSync(gitDir) ? gitDir : undefined;
}

/** Git 仓库目录的最小结构（`is_git_directory()` 三件套）：`HEAD` + `objects/` + `refs/`，不解析引用本身。 */
function isRepoLayout(dir: string): boolean {
	return existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")) && existsSync(join(dir, "refs"));
}

/**
 * The rack pool: members are addressed by name, and the pool decides which process hosts them and how to respawn after a crash.
 *
 * Respawn is lazy — the next `prompt()` finds the process gone, spawns again and replays the spawn commands.
 * The session file is persisted, so context reconnects automatically after a respawn, which is the key to "never losing work".
 */
export class RackPool implements Host {
	private racks = new Map<string, RackProcess>();
	private memberRack = new Map<string, string>();
	private memberSession = new Map<string, string>();
	private memberRole = new Map<string, { role: string; systemPrompt?: string; codename?: string; up?: string; department?: string; parentDepartment?: string; model?: string; thinkingLevel?: ThinkingLevel }>();
	/** 成员 → 代次（H3）。换代次时先让 rack dispose 旧会话，避免新人继承旧账。 */
	private generations = new Map<string, number>();

	/** 成员 → 任务级工作目录（并行写任务的 worktree）。 */
	private memberDirs = new Map<string, MemberDirectory>();
	/** 成员 → 最新 `[STEWARD ACTIVE]` 动态状态块（用于惰性 spawn 与热推送）。 */
	private memberContexts = new Map<string, MemberContextBlock | null>();
	/** 成员 → 当前任务级只读分析单标记（`create_task({ readOnly: true })`）。 */
	private memberReadOnlyTasks = new Map<string, boolean>();
	/** 成员 → 当前/最近一次工具执行摘要（仅存内存，用于在超时 abort 清空状态前抓拍现场）。 */
	private memberToolState = new Map<string, { toolName: string; toolSummary: string; startedAt: number; active: boolean }>();
	private bindingChanges = new Map<string, Promise<unknown>>();
	private promptPermits = new Map<string, AbortController>();
	private rolesToRefresh = new Set<string>();
	private pendingRoleDistill = new Map<string, RoleDistillSpec>();
	private closed = false;
	private shutdownPromise: Promise<void> | undefined;
	/**
	 * Member event subscribers (the ones the runtime registers in start()).
	 *
	 * Deliberately not private: unit tests must be able to "really inject one event" instead of re-writing the predicate in the test.
	 * That is exactly how report H3's previous assertion proved itself while deleting production code still stayed green (audit rejection).
	 */
	readonly eventHandlers: Array<(member: string, event: RackEvent) => void> = [];
	private seq = 0;

	private readonly options: HostOptions;

	constructor(options: HostOptions) {
		this.options = options;
	}

	/**
	 * Assignment id → callback waiting for it to settle.
	 *
	 * Wait by id rather than by "the next settled": when the member is running a previous turn, an inserted assignment waits for that turn,
	 * and that turn's end also emits a settled. Waiting once would make the foreground read the reply at the previous turn's end,
	 * still getting the previous turn's text (measured: both assignments in insert-probe replied with the same paragraph).
	 */
	private promptWaiters = new Map<string, {
		rack: string;
		member: string;
		finish: (settled: PromptSettlement) => void;
		pause: (paused: boolean) => void;
		touch: () => void;
	}>();

	/** 发一条 prompt 的协程 id（跨进程唯一即可）。 */
	private promptSeq = 0;

	private nextPromptId(): string {
		return `p${++this.promptSeq}`;
	}

	/**
	 * Wait for a prompt to really finish.
	 *
	 * - `idleTimeoutMs` (>0) uses **activity renewal**: as long as the member keeps streaming, running tools or starting a new turn,
	 *   the timer refreshes automatically so a long healthy task is not killed by mistake; `0` disables the idle timeout.
	 * - `maxDurationMs` (>0) is an optional hard cap on total active duration (also paused during `waiting`); `0` means unlimited.
	 * - Timeouts no longer "release and return undefined" but end with `timedOut` (report H4).
	 */
	private waitPrompt(
		id: string,
		idleTimeoutMs: number,
		rackName: string,
		member: string,
		maxDurationMs = 0,
	): Promise<PromptSettlement> {
		return new Promise((resolve) => {
			const hasIdle = idleTimeoutMs > 0;
			const hasMax = maxDurationMs > 0;
			const touchThrottleMs = hasIdle ? Math.min(1_000, Math.max(0, Math.floor(idleTimeoutMs / 4))) : 0;
			let paused = false;
			let lastTouchAt = 0;
			let idleTimer: ReturnType<typeof setTimeout> | undefined;
			let remainingMax = maxDurationMs;
			let maxStarted = 0;
			let maxTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (settled: PromptSettlement) => {
				clearTimeout(idleTimer);
				clearTimeout(maxTimer);
				idleTimer = undefined;
				maxTimer = undefined;
				this.promptWaiters.delete(id);
				resolve(settled);
			};
			const armIdle = (now: number) => {
				if (!hasIdle) return;
				clearTimeout(idleTimer);
				lastTouchAt = now;
				idleTimer = setTimeout(() => finish({ timedOut: true, timeoutKind: "idle" }), idleTimeoutMs);
			};
			const armMax = (now: number) => {
				if (!hasMax || maxTimer) return;
				maxStarted = now;
				maxTimer = setTimeout(() => finish({ timedOut: true, timeoutKind: "max" }), remainingMax);
			};
			const pause = (wantPause: boolean) => {
				const now = performance.now();
				if (wantPause) {
					if (paused) return;
					paused = true;
					clearTimeout(idleTimer);
					idleTimer = undefined;
					if (maxTimer) {
						remainingMax = Math.max(0, remainingMax - (now - maxStarted));
						clearTimeout(maxTimer);
						maxTimer = undefined;
					}
					return;
				}
				paused = false;
				armIdle(now);
				armMax(now);
			};
			const touch = () => {
				const now = performance.now();
				if (paused) {
					pause(false);
					return;
				}
				if (hasIdle && now - lastTouchAt >= touchThrottleMs) {
					armIdle(now);
				}
			};
			this.promptWaiters.set(id, { rack: rackName, member, finish, pause, touch });
			pause(false);
		});
	}

	/** 某个 rack 进程没了：只把它自己的活按崩溃失败结束（H4），别的 rack 不受影响。 */
	private failWaiters(reason: string, rackName: string): void {
		for (const waiter of this.promptWaiters.values()) {
			if (waiter.rack === rackName) waiter.finish({ error: reason, crash: true });
		}
	}

	/**
	 * The rack reports "a prompt finished".
	 *
	 * A terminal frame carrying `error` means this turn failed (model error, session crash) — it must not be treated as
	 * "finished but said nothing", or the report would record a fresh success (report H4).
	 */
	private releasePrompt(id: unknown, text: unknown, error?: unknown, crash = false): void {
		if (typeof id !== "string") return;
		this.promptWaiters.get(id)?.finish({
			text: typeof text === "string" ? text : undefined,
			...(typeof error === "string" ? { error } : {}),
			...(crash ? { crash: true } : {}),
		});
	}

	/** 订阅成员事件（text_delta / tool_start / …），用于刷状态与面板。 */
	onMemberEvent(handler: (member: string, event: RackEvent) => void): void {
		this.eventHandlers.push(handler);
	}

	private memberRpcHandler?: (member: string, request: MemberRpcPayload) => Promise<MemberRpcReply>;

	/** 注册成员侧同步管理/工作树/看板 RPC 处理器。 */
	onMemberRpc(handler: (member: string, request: MemberRpcPayload) => Promise<MemberRpcReply>): void {
		this.memberRpcHandler = handler;
	}

	/** 订阅成员恢复（重拉后重新 spawn 成功）。 */
	onMemberRecovered(handler: (member: string) => void): void {
		this.recoverHandlers.push(handler);
	}

	/** 订阅 rack 崩溃（重拉之前）。上层据此把成员标 dead、重派未完成的活。 */
	onRackCrash(handler: (members: string[], reason: string) => void): void {
		this.crashHandlers.push(handler);
	}

	private crashHandlers: Array<(members: string[], reason: string) => void> = [];
	private recoverHandlers: Array<(member: string) => void> = [];

	private rackFor(member: string): RackProcess {
		const name = this.memberRack.get(member);
		const rack = name ? this.racks.get(name) : undefined;
		if (rack) return rack;
		return this.place(member);
	}

	/** 把成员分配到 rack：优先补满已有进程，否则按 rackSize 轮转新建。 */
	private place(member: string): RackProcess {
		for (const rack of this.racks.values()) {
			if (rack.memberCount < this.options.rackSize) {
				rack.assign(member);
				this.memberRack.set(member, rack.name);
				return rack;
			}
		}
		const name = `rack-${++this.seq}`;
		const rack = new RackProcess(
			name,
			this.options.cwd,
			this.options.codemode ?? true,
			this.options.stewardRoot,
			this.options.readonlySandbox ?? true,
			{ rackSize: this.options.rackSize, memberCompaction: this.options.memberCompaction },
		);
		rack.onMemberRpc((session, request) => {
			for (const waiter of this.promptWaiters.values()) {
				if (waiter.rack === name && waiter.member === session) waiter.touch();
			}
			return this.memberRpcHandler
				? this.memberRpcHandler(session, request)
				: Promise.resolve({ ok: false, text: "the foreground has not registered a member RPC handler" });
		});
		rack.onEvent((session, event) => {
			if (event.kind === "agent_start") {
				this.memberToolState.delete(session);
			} else if (event.kind === "tool_start") {
				const { toolName, toolSummary } = describeToolForTimeout(String(event.tool ?? "?"), event.args);
				this.memberToolState.set(session, { toolName, toolSummary, startedAt: Date.now(), active: true });
			} else if (event.kind === "tool_end") {
				const current = this.memberToolState.get(session);
				if (current) current.active = false;
			}
			if (event.kind === "settled") {
				this.memberToolState.delete(session);
				this.releasePrompt(event.id, event.text, event.error);
			} else if (event.kind === "waiting") {
				const current = this.memberToolState.get(session);
				if (current) current.active = false;
				for (const waiter of this.promptWaiters.values()) {
					if (waiter.rack === name && waiter.member === session) waiter.pause(true);
				}
			} else if (ACTIVITY_EVENTS.has(event.kind)) {
				for (const waiter of this.promptWaiters.values()) {
					if (waiter.rack === name && waiter.member === session) waiter.touch();
				}
			}
			for (const handler of this.eventHandlers) handler(session, event);
		});
		rack.onCrash((reason, members) => {
			for (const m of members) this.memberToolState.delete(m);
			// Assignments on this process are finished as failures rather than waiting for the timeout (H4); other racks are unaffected.
			this.failWaiters(reason, name);
			for (const handler of this.crashHandlers) handler(members, reason);
		});
		rack.onRecover((member) => {
			for (const handler of this.recoverHandlers) handler(member);
		});
		rack.assign(member);
		this.racks.set(name, rack);
		this.memberRack.set(member, name);
		return rack;
	}

	private async changeBinding<T>(member: string, change: () => Promise<T>): Promise<T> {
		const previous = this.bindingChanges.get(member);
		const running = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => {
			if (this.closed) throw new Error("rack pool is closed");
			return change();
		});
		this.bindingChanges.set(member, running);
		try {
			return await running;
		} finally {
			if (this.bindingChanges.get(member) === running) this.bindingChanges.delete(member);
		}
	}

	/** 确保成员已在某个 rack 里 spawn 过；进程刚被重拉时会重放 spawn。 */
	ensureMember(member: string, signal?: AbortSignal): Promise<RackProcess> {
		return this.changeBinding(member, () => {
			signal?.throwIfAborted();
			return this.ensureBoundMember(member);
		});
	}

	private async ensureBoundMember(member: string): Promise<RackProcess> {
		const rack = this.rackFor(member);
		// Every ensure replays the "latest" registration: `forget()`/`unassign()` wipe the rack side's
		// old registration, yet the pool is the truth (both session file and generation change after a rehire).
		const sessionFile = this.memberSession.get(member);
		if (sessionFile) rack.rememberSession(member, sessionFile);
		const role = this.memberRole.get(member);
		if (role) {
			rack.rememberRole(member, role.role, role.systemPrompt, {
				codename: role.codename,
				up: role.up,
				department: role.department ?? "",
				parentDepartment: role.parentDepartment ?? "",
				model: role.model,
				thinkingLevel: role.thinkingLevel,
			});
		}
		rack.rememberGeneration(member, this.generations.get(member) ?? 1);
		if (this.memberContexts.has(member)) {
			void rack.pushContext(member, this.memberContexts.get(member) ?? null).catch(() => {});
		}
		if (this.memberReadOnlyTasks.get(member)) {
			void rack.pushTaskReadOnly(member, true).catch(() => {});
		}
		if (this.rolesToRefresh.has(member)) {
			const distill = this.pendingRoleDistill.get(member);
			const rebound = await rack.updateBinding(member, distill);
			this.rolesToRefresh.delete(member);
			if (rebound) {
				this.pendingRoleDistill.delete(member);
				rack.setPendingRoleDistill(member, undefined);
			} else if (distill) {
				rack.setPendingRoleDistill(member, distill);
			}
		} else if (this.pendingRoleDistill.has(member)) {
			rack.setPendingRoleDistill(member, this.pendingRoleDistill.get(member));
		}
		const dir = this.memberDirs.get(member);
		// When the registered directory is gone (deleted / replaced by a non-git repo) it must fail closed: the old behavior deleted it from the registry and let `memberDirOf`
		// fall back to `options.cwd`, so the member started its session in the **root main directory (root main branch)** and its next bash/write landed straight there
		// without error; the caller (worktree-coordinator / runtime-tasks) only calls `setMemberDir` again before the next assignment, so here
		// the registration is kept, a warning is emitted explicitly, and the fallback start is refused; it recovers naturally once a new directory registration arrives.
		if (dir && !this.dirUsable(dir)) {
			const stale = dir.cwd;
			try {
				await rack.releaseDir(member);
			} catch (error) {
				this.options.onWarning?.(hintStaleDirReleaseFailed(member, stale, (error as Error).message, langAt(this.options.stewardRoot, this.options.cwd)));
				throw error;
			}
			const lang = langAt(this.options.stewardRoot, this.options.cwd);
			const message = hintStaleDirRefusal(member, stale, hintStaleDirWhy(existsSync(stale), lang), this.options.cwd, lang);
			this.options.onWarning?.(message);
			throw new Error(message);
		}
		const liveDir = this.memberDirs.get(member);
		if (this.memberDirOf(member) !== rack.dirOf(member)) await rack.setDir(member, liveDir?.cwd, liveDir?.worktreeLock);
		await rack.spawnMember(member);
		if (this.pendingRoleDistill.has(member)) {
			this.pendingRoleDistill.delete(member);
			rack.setPendingRoleDistill(member, undefined);
		}
		return rack;
	}

	/**
	 * Put a member into another directory (`undefined` restores the project main directory); affects only this member.
	 *
	 * The returned promise resolves after the rack really switched cwd — parallel write tasks must wait for it,
	 * or the member may finish this assignment inside the old directory (the leak the audit caught).
	 */
	setMemberDir(member: string, dir: string | undefined, worktreeLock?: string): Promise<void> {
		return this.changeBinding(member, async () => {
			const rack = this.racks.get(this.memberRack.get(member) ?? "");
			if (rack) {
				if (dir) await rack.setDir(member, dir, worktreeLock);
				else await rack.releaseDir(member);
			}
			if (dir) this.memberDirs.set(member, { cwd: dir, worktreeLock });
			else this.memberDirs.delete(member);
		});
	}

	/**
	 * Best-effort return of a member to the main directory, reporting whether it is confirmed that it will no longer write the old checkout.
	 *
	 * The decision must be made inside `changeBinding`: directory switches, respawns and releases are queued on the same chain,
	 * otherwise "confirm exit" interleaving with "new binding" would wipe the directory registration just installed.
	 * - The process exited already (`!rack.isUp`): no session can keep writing → clear a registration still pointing at `expectedDir`
	 *   and count it as confirmed; if the registration was already moved elsewhere by a new binding, only confirm and never touch the new binding.
	 * - The `release-dir` RPC timed out/failed: the process may still be alive (just not answering) → not confirmed,
	 *   the registration is kept as-is, and the caller keeps the shared lock and retries accordingly.
	 */
	releaseMemberDir(
		member: string,
		expectedDir?: string,
	): Promise<{ confirmed: boolean; reason?: string } | void> {
		return this.changeBinding(member, async () => {
			const rackName = this.memberRack.get(member);
			const rack = rackName ? this.racks.get(rackName) : undefined;
			const registered = this.memberDirs.get(member);
			// The registration was taken over by a new binding: this reset targets only the old checkout, so confirming is enough and the new registration must never be touched.
			if (expectedDir !== undefined && registered && registered.cwd !== expectedDir) {
				return { confirmed: true };
			}
			const forget = (): void => {
				rack?.forgetDir(member);
				this.memberDirs.delete(member);
			};
			if (!rack) {
				this.memberDirs.delete(member);
				return { confirmed: true };
			}
			if (!rack.isUp) {
				forget();
				return { confirmed: true };
			}
			try {
				await rack.releaseDir(member);
			} catch (error) {
				// The process died right in the middle of the RPC: this failure leaves no session able to keep writing, so treat it as confirmed.
				if (!rack.isUp) {
					forget();
					return { confirmed: true };
				}
				const msg = (error as Error).message;
				// A `release-dir` 15s timeout means background tools in that rack are completely wedged and ignore abort:
				// hard-kill the wedged rack to release the OS checkout lock at once, and the other running members in it self-heal by rerunning with crash:true.
				if (/\btimeout on release-dir\b/i.test(msg)) {
					await rack.reportCrashBeforeDeath(rack.name);
					forget();
					return { confirmed: true };
				}
				return { confirmed: false, reason: msg };
			}
			this.memberDirs.delete(member);
			return { confirmed: true };
		});
	}

	/** 这个成员当前被指到哪个工作目录（缺省是池的 cwd）。 */
	memberDirOf(member: string): string {
		return this.memberDir(member) ?? this.options.cwd;
	}

	/** 登记目录还能不能拿来起会话：主目录等价于「未登记」直接放行；登记了 worktreeLock 的必须是真实 git worktree。 */
	private dirUsable(dir: MemberDirectory): boolean {
		if (!existsSync(dir.cwd)) return false;
		if (!dir.worktreeLock || dir.cwd === this.options.cwd) return true;
		return gitWorktreeIntact(dir.cwd);
	}


	/** 成员当前被指到哪个工作目录（缺省就是项目主目录）。 */
	memberDir(member: string): string | undefined {
		return this.memberDirs.get(member)?.cwd;
	}

	/** 成员的角色、专属 prompt、代号、上级与模型配置随会话一起记住，进程重拉后照原样重建。 */
	bindRole(
		member: string,
		role: string,
		systemPrompt?: string,
		identity?: {
			codename?: string;
			up?: string;
			department?: string;
			parentDepartment?: string;
			model?: string;
			thinkingLevel?: ThinkingLevel;
		},
	): void {
		const previous = this.memberRole.get(member);
		const next = {
			role,
			...(systemPrompt ? { systemPrompt } : {}),
			...(identity?.codename ? { codename: identity.codename } : {}),
			...(identity?.up ? { up: identity.up } : {}),
			// The department travels with the identity too: report frames carry it, so after a manager leaves the foreground can file the report into that department's handover book.
			...(identity?.department !== undefined ? { department: identity.department } : {}),
			...(identity?.parentDepartment !== undefined ? { parentDepartment: identity.parentDepartment } : {}),
			...(identity?.model ? { model: identity.model } : {}),
			...(identity?.thinkingLevel ? { thinkingLevel: identity.thinkingLevel } : {}),
		};
		this.memberRole.set(member, next);
		// Mark a rebind as pending when the model or thinking effort changes: switch smoothly while idle before the next assignment, without interrupting running work.
		if (previous && (previous.model !== next.model || previous.thinkingLevel !== next.thinkingLevel)) {
			this.rolesToRefresh.add(member);
		}
	}

	/** 成员当前在活 rack 里是否已有活跃会话。 */
	hasLiveSession(member: string): boolean {
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		return Boolean(rack?.hasMember(member));
	}

	/** 标记成员角色/部门/提示词已变化，下次空闲或派活前平滑重绑（不打断在途回合）；跨角色变更时登记待蒸馏历史。 */
	markRoleDirty(member: string, roleDistill?: RoleDistillSpec): void {
		this.rolesToRefresh.add(member);
		if (roleDistill) {
			const existing = this.pendingRoleDistill.get(member);
			const fromRole = existing?.fromRole ?? roleDistill.fromRole;
			if (fromRole === roleDistill.toRole) {
				this.pendingRoleDistill.delete(member);
			} else {
				this.pendingRoleDistill.set(member, { ...roleDistill, fromRole });
			}
		}
	}

	/** 清除成员待蒸馏标记（例如冷会话已在磁盘原地蒸馏完成时）。 */
	clearPendingRoleDistill(member: string): void {
		this.pendingRoleDistill.delete(member);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		rack?.setPendingRoleDistill(member, undefined);
	}

	/** 角色变更后按原会话文件重绑（含活跃/冷启会话内历史蒸馏）；返回 true 表示已由真实 rack 接管完成。 */
	async rebindRole(member: string, roleDistill?: RoleDistillSpec): Promise<boolean> {
		await this.changeBinding(member, async () => {
			if (roleDistill) {
				this.markRoleDirty(member, roleDistill);
			} else {
				this.rolesToRefresh.add(member);
			}
			await this.ensureBoundMember(member);
		});
		return true;
	}

	/** 绑定成员的 session 文件（成员被 hire 时就知道自己的文件路径）。 */
	bindSession(member: string, sessionFile: string): void {
		if (this.closed) return;
		this.memberSession.set(member, sessionFile);
		this.rackFor(member);
	}

	/**
	 * Record a member's generation (report H3).
	 *
	 * A different generation means "a new person under the same name": the rack must dispose the old session first,
	 * otherwise `spawnSession` sees an entry with that name already in sessions and returns `resumed: true` directly,
	 * so the newcomer inherits the predecessor's context and permissions.
	 */
	bindGeneration(member: string, generation: number): void {
		const known = this.generations.get(member);
		this.generations.set(member, generation);
		if (known !== undefined && known !== generation) {
			const rackName = this.memberRack.get(member);
			const rack = rackName ? this.racks.get(rackName) : undefined;
			rack?.rememberGeneration(member, generation);
			if (rack) {
				// Let the rack-side spawn wait for dispose to land (spawn of the same name happens inside the rack).
				rack.waitDropping(member, rack.dropSession(member));
			}
		}
	}

	sessionOf(member: string): string | undefined {
		return this.memberSession.get(member);
	}

	/** 往成员会话里追加一条用户消息，不会触发新一轮。 */
	/**
	 * Update a member's dynamic `[STEWARD ACTIVE]` status block.
	 *
	 * Only record it in the pool and hot-push it when the member session is online, never cold-starting an idle child process just to refresh status.
	 */
	async setContext(member: string, context: MemberContextBlock | null): Promise<void> {
		this.memberContexts.set(member, context);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack) return;
		try {
			await rack.pushContext(member, context);
		} catch {
			// Discard this push while the child is respawning or exiting; the next ensureMember/spawn carries the latest block.
		}
	}

	/** 动态开关成员当前任务的只读分析单守卫（不冷启动空闲子进程，已上线则实时热推送）。 */
	async setMemberTaskReadOnly(member: string, readOnly: boolean): Promise<void> {
		if (readOnly) this.memberReadOnlyTasks.set(member, true);
		else this.memberReadOnlyTasks.delete(member);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack) return;
		try {
			await rack.pushTaskReadOnly(member, readOnly);
		} catch {
			// Discard this push while the child is respawning or exiting; the next ensureMember/spawn resends it according to memberReadOnlyTasks.
		}
	}

	async say(name: string, text: string, options?: { spawn?: boolean }): Promise<void> {
		if (options?.spawn === false) {
			const rackName = this.memberRack.get(name);
			const rack = rackName ? this.racks.get(rackName) : undefined;
			if (!rack?.hasMember(name)) return;
			await rack.sendIfUp({ type: "say", name, text }, 15_000);
			return;
		}
		const rack = await this.ensureMember(name);
		await rack.send({ type: "say", name, text }, 30_000);
	}

	private async sendPrompt(
		name: string,
		text: string,
		streaming?: "steer" | "followUp",
		deliveryId?: string,
	): Promise<string> {
		let permit = this.promptPermits.get(name);
		if (!permit) {
			permit = new AbortController();
			this.promptPermits.set(name, permit);
		}
		const rack = await this.ensureMember(name, permit.signal);
		permit.signal.throwIfAborted();
		// The three contracts must not be mixed up: handover waits for the write-to-disk receipt (long wait, 900s, the same order as the insertAndWait/settled default);
		// insert waits only for delivery confirmation (a short 60s budget); an ordinary prompt replies with the body only after the whole turn, so it must keep the model-result budget.
		const delivery = Boolean(streaming);
		const timeoutMs = deliveryId ? HANDOVER_TIMEOUT_MS : delivery ? PROMPT_DELIVERY_TIMEOUT_MS : PROMPT_RESULT_TIMEOUT_MS;
		const label = deliveryId ? "sendPrompt(handover)" : streaming ? "sendPrompt(insert)" : "sendPrompt(prompt result)";
		const data = await rack.send(deliveryId
			? { type: "handover", name, text, deliveryId }
			: { type: "prompt", name, text, streaming }, timeoutMs, label);
		return String(data.text ?? "");
	}

	prompt(name: string, text: string): Promise<string> {
		return this.sendPrompt(name, text);
	}

	/**
	 * Insert a message: it starts at once when idle, and while running `streaming` decides between `steer` (cut in immediately, the default for superior → subordinate) and `followUp` (queue after the turn).
	 *
	 * The difference from `prompt()` is carrying `streaming`: without that parameter the
	 * session throws `Agent is already processing…` outright while streaming.
	 */
	insert(
		name: string,
		text: string,
		deliveryId?: string,
		streaming: "steer" | "followUp" = "followUp",
	): Promise<string> {
		return this.sendPrompt(name, text, streaming, deliveryId);
	}

	/**
	 * Insert a message and wait for the turn it lands in to finish.
	 *
	 * Order matters: **attach the settled wait first, then send the prompt**. Reversed, a small task that answers quickly
	 * would finish before `settled()` is attached, and the foreground could only wait out the 15-minute timeout.
	 */
	async insertAndWait(name: string, text: string, timeoutMs = 15 * 60_000): Promise<string> {
		const outcome = await this.runTask(name, text, timeoutMs);
		// Keep the old signature for callers that do not care about the outcome (content probe, insert-probe): it throws on failure,
		// instead of collapsing failure into an empty string and letting the report say done as before (report H4).
		if (outcome.status === "failed") throw new Error(outcome.error ?? "failed");
		return outcome.text;
	}

	/**
	 * Assign one task and wait for its real outcome (report H4).
	 *
	 * The three outcomes are separated instead of being collapsed into one string:
	 * - `done`: a non-empty body was obtained;
	 * - `unknown`: the turn finished (settled) without saying a word — it used to fall back to fetching the session's last
	 *   assistant message, which was often the previous turn's old text, turning the report into someone else's success;
	 * - `failed`: the rack reported an error, the process is gone, or the wait timed out.
	 */
	private captureTimeoutDiagnostic(
		member: string,
		timeoutKind: "idle" | "max" | undefined,
		idleTimeoutMs: number,
		maxDurationMs: number,
	): TimeoutDiagnostic {
		const kind = timeoutKind ?? "overall";
		const elapsedSeconds = Math.round((kind === "max" ? maxDurationMs : idleTimeoutMs) / 1000);
		const snap = this.memberToolState?.get(member);
		if (!snap) return { kind, elapsedSeconds };
		const toolRunningSeconds = snap.active ? Math.max(0, Math.round((Date.now() - snap.startedAt) / 1000)) : undefined;
		return {
			kind,
			elapsedSeconds,
			toolName: snap.toolName,
			toolSummary: snap.toolSummary,
			toolActive: snap.active,
			...(toolRunningSeconds !== undefined ? { toolRunningSeconds } : {}),
		};
	}

	async runTask(
		name: string,
		text: string,
		timeoutMs = 15 * 60_000,
		signal?: AbortSignal,
		maxDurationMs = 0,
		streaming: "steer" | "followUp" = "followUp",
	): Promise<TaskOutcome> {
		const rack = await this.ensureMember(name, signal);
		signal?.throwIfAborted();
		const promptId = this.nextPromptId();
		// **Attach the wait before sending the prompt**: an instant small task may finish before send returns.
		const wait = this.waitPrompt(promptId, timeoutMs, rack.name, name, maxDurationMs);
		let aborted = false;
		const onAbort = () => {
			aborted = true;
			this.releasePrompt(promptId, undefined, "cancelled");
			void this.abort(name).catch(() => {});
		};
		if (signal) {
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		const ackTimeoutMs = timeoutMs > 0 ? Math.min(Math.max(timeoutMs, 10_000), 60_000) : 60_000;
		if (!aborted) {
			try {
				await rack.send({ type: "prompt", name, text, streaming, promptId }, ackTimeoutMs);
			} catch (error) {
				// Even delivery failed: detach the wait and fail immediately instead of letting it hang until the timeout.
				this.releasePrompt(promptId, undefined, (error as Error).message, !rack.isUp);
			}
		}
		let settled: PromptSettlement;
		try {
			settled = await wait;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		if (aborted) {
			if (this.racks) {
				await this.abort(name).catch(() => {});
			}
			return { status: "failed", text: "", error: "cancelled" };
		}
		if (settled.timedOut) {
			// Snapshot the scene before abort(): abort() triggers tool_end / settled, clearing the running tool state.
			const timeoutContext = this.captureTimeoutDiagnostic(name, settled.timeoutKind, timeoutMs, maxDurationMs);
			this.memberToolState?.delete(name);
			// After a timeout, actively abort the background session so the foreground is not left having failed/released the worktree while the background keeps running.
			if (this.racks) {
				await this.abort(name).catch(() => {});
			}
			const error = settled.timeoutKind === "max"
				? `no settle (max duration ${Math.round(maxDurationMs / 1000)}s)`
				: settled.timeoutKind === "idle"
					? `no settle (idle ${Math.round(timeoutMs / 1000)}s)`
					: `no settle within ${Math.round(timeoutMs / 1000)}s`;
			return { status: "failed", text: "", error, timeoutContext };
		}
		if (settled.error) {
			return {
				status: "failed",
				text: "",
				error: settled.error,
				...(settled.crash ? { crash: true } : {}),
			};
		}
		// The rack slices the reply from the message range "after this assignment was delivered" rather than sharing getLastAssistantText().
		const answer = typeof settled.text === "string" ? settled.text : "";
		if (answer.trim().length > 0) return { status: "done", text: answer };
		// Success without a body: record `unknown` truthfully rather than fetching the session's last message as success (H4).
		return { status: "unknown", text: "" };
	}

	/**
	 * Wait for a member's turn to really end (`agent_settled`).
	 *
	 * `insert()` only pushes the message into the queue and returns, and a report must state "this assignment's reply",
	 * so `session.getLastAssistantText()` may only be read after settled.
	 */
	async settled(name: string, timeoutMs = 15 * 60_000): Promise<string> {
		const rack = await this.ensureMember(name);
		// Delivers nothing, only registers an id; if the member is busy right now, wait for the turn to finish.
		const promptId = this.nextPromptId();
		const wait = this.waitPrompt(promptId, timeoutMs, rack.name, name);
		const ackTimeoutMs = timeoutMs > 0 ? Math.min(Math.max(timeoutMs, 10_000), 60_000) : 60_000;
		try {
			await rack.send({ type: "wait-settled", name, promptId }, ackTimeoutMs);
		} catch (error) {
			this.releasePrompt(promptId, undefined, (error as Error).message);
		}
		const outcome = await wait;
		if (outcome.timedOut || outcome.error) return "";
		const data = await rack.send({ type: "status", name }, 30_000);
		return String(data.text ?? "");
	}

	async abort(name: string): Promise<void> {
		// Also revoke notifications and handovers still waiting for the session, so no new turn starts right after the stop.
		this.promptPermits.get(name)?.abort(new Error(hintTaskStopped(name, langAt(this.options.stewardRoot, this.options.cwd))));
		this.promptPermits.delete(name);
		const rack = this.racks.get(this.memberRack.get(name) ?? "");
		if (!rack?.isUp) return;
		try {
			await rack.sendIfUp({ type: "abort", name });
		} catch (error) {
			if (rack.isUp) throw error;
		}
	}

	/** 压缩成员会话上下文，释放跨任务积累的过期历史。 */
	async compact(name: string, instructions?: string): Promise<{ tokensBefore?: number; summary?: string }> {
		const rack = await this.ensureMember(name);
		const data = await rack.send(
			{ type: "compact", name, ...(instructions ? { instructions } : {}) },
			120_000,
		);
		return {
			...(typeof data.tokensBefore === "number" ? { tokensBefore: data.tokensBefore } : {}),
			...(typeof data.summary === "string" ? { summary: data.summary } : {}),
		};
	}

	async alive(name: string): Promise<boolean> {
		const rackName = this.memberRack.get(name);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack || !rack.isUp) return false;
		try {
			await rack.sendIfUp({ type: "status", name }, 10_000);
			return true;
		} catch {
			return false;
		}
	}

	/** 外部 kill 模拟：走崩溃路径（成员标 dead 并自动重拉）。 */
	killRack(name: string): void {
		const rackName = this.memberRack.get(name);
		if (!rackName) return;
		const rack = this.racks.get(rackName);
		if (rack) rack.reportCrashBeforeDeath(rackName);
	}

	/** 成员所在的 rack 进程名（用于面板/日志）。 */
	rackOf(name: string): string | undefined {
		return this.memberRack.get(name);
	}

	/** 已创建过的 rack 进程名。 */
	rackNames(): string[] {
		return [...this.racks.keys()];
	}

	/** 热更新池与全部在运 rack 的会话级设置（不重启进程、不打断在途回合）。 */
	updateRuntimeSettings(next: {
		rackSize?: number;
		codemode?: boolean;
		readonlySandbox?: boolean;
		memberCompaction?: MemberCompactionSpec;
	}): void {
		if (typeof next.rackSize === "number" && Number.isFinite(next.rackSize) && next.rackSize >= 1) {
			this.options.rackSize = Math.floor(next.rackSize);
		}
		if (typeof next.codemode === "boolean") this.options.codemode = next.codemode;
		if (typeof next.readonlySandbox === "boolean") this.options.readonlySandbox = next.readonlySandbox;
		if (next.memberCompaction !== undefined) this.options.memberCompaction = { ...next.memberCompaction };
		for (const rack of this.racks.values()) {
			rack.updateRuntimeSettings(next);
		}
	}

	/** 成员所在 rack 是否还活着。 */
	rackIsUp(name: string): boolean {
		const rackName = this.memberRack.get(name);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		return rack?.isUp ?? false;
	}

	/** 清空成员分配（fire 时用），但不动 session 文件。 */
	forget(member: string): void {
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		rack?.unassign(member);
		rack?.setPendingRoleDistill(member, undefined);
		this.rolesToRefresh.delete(member);
		this.pendingRoleDistill.delete(member);
		this.promptPermits.delete(member);
		this.memberSession.delete(member);
		this.memberRole.delete(member);
		this.memberDirs.delete(member);
		this.memberContexts.delete(member);
		this.memberReadOnlyTasks.delete(member);
		this.memberToolState.delete(member);
		this.memberRack.delete(member);
		// **The generation must not be deleted here**: only when `bindGeneration()` decides "the generation changed" does it send the rack
		// `dropSession` (really disposing the old session). Once deleted, the pool believes "this person never existed",
		// sends no dispose, and the rack-side `spawnSession` sees the same-named old session still running with a mismatched generation
		// and just … keeps reusing the old session — the newcomer knows no code phrase but inherits the predecessor's memory (probe-observed).
		// Only clear "this person's related registrations"; leave the generation for `bindGeneration()` to compare.
	}

	shutdown(): void {
		void this.shutdownAndWait().catch(() => {});
	}

	/** 先关闭新投递，等待当前子进程实际退出。失败时保留进程记录以便重试。 */
	shutdownAndWait(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.closed = true;
		for (const permit of this.promptPermits.values()) permit.abort(new Error("rack pool is closed"));
		this.promptPermits.clear();
		for (const rack of this.racks.values()) this.failWaiters("rack pool is closed", rack.name);
		this.shutdownPromise = Promise.allSettled([...this.racks.values()].map((rack) => rack.shutdown()))
			.then((results) => {
				for (const result of results) {
					if (result.status === "rejected") throw result.reason;
				}
				this.racks.clear();
				this.memberRack.clear();
				this.memberSession.clear();
				this.memberRole.clear();
				this.memberDirs.clear();
				this.memberContexts.clear();
				this.memberToolState.clear();
				this.rolesToRefresh.clear();
				this.pendingRoleDistill.clear();
				this.generations.clear();
			})
			.finally(() => { this.shutdownPromise = undefined; });
		return this.shutdownPromise;
	}
}
