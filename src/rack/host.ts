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
 * 一条活的真实结局（报告 H4）。
 *
 * 以前 `insertAndWait` 只返回一个 string，于是「rack 报失败」「超时」「模型没说话」
 * 全都被折叠成空串，报告里一律写 `status: done`。现在把三种情况分开。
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
	 * `.pi/steward` 的真实路径。下发到成员侧用于直接定位任务账本；
	 * 不传时成员侧只能从 sessionFile 反推，分目录布局会反推错一层。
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
 * 重拉的退避参数。
 *
 * 为什么是这几个数：
 * - 首次退出**不延迟**（见 `respawn()`）：崩溃自愈是常态，成员第一次摔倒必须立刻拉起来，
 *   否则 900s 的任务会因为这个退避慢上半拍。
 * - 连续失败才等：200ms → 400ms → 800ms → 1.6s → 3.2s（封顶 5s）。5 次连续失败合计约 6 秒，
 *   比原来的「3 秒 106 次」低两个数量级，足够让「入口坏了 / cwd 不可用」这种必然失败不再
 *   打满 CPU，又不至于让偶发的两次连崩等到肉眼可见。
 * - 上限 5 次：再多就是在对着一台必然起不来的环境刷日志；到顶后交给上层（`fireCrash`
 *   把成员标 dead），下一次真实的 `prompt`/`ensureMember` 会重新开一轮。
 */
const RESPAWN_BASE_DELAY_MS = 200;
const RESPAWN_MAX_DELAY_MS = 5_000;
const RESPAWN_MAX_ATTEMPTS = 5;
/** 活过这么久就当作「上一轮重拉成功了」，连续失败计数归零。 */
const RESPAWN_HEALTHY_MS = 10_000;

/** 子进程 stderr 里「这个 Node 根本没编译进 TypeScript 擦除」的错误码。 */
const NO_TYPESCRIPT_ERROR = "ERR_NO_TYPESCRIPT";

/**
 * Node 自己报「没编译 TS 擦除」时的**完整一行**，必须逐字相等才算证据。
 *
 * 只认片段（`[ERR_NO_TYPESCRIPT]` 或 `new ERR_NO_TYPESCRIPT()`）不行：普通运行错误的 stderr
 * 里随手提一句（`open '/tmp/.../ERR_NO_TYPESCRIPT'`、`test harness: [ERR_NO_TYPESCRIPT] ignored`）
 * 就会被当成「本机没编译 TS 擦除」而永久停掉重拉 —— 明明重启一次就好的偶发失败，变成再也起不来。
 * 发行版 Node v22.22.1 实测原文即这一行（前一行是 `throw tsError;`，后接堆栈）。
 */
const NO_TYPESCRIPT_LINE = `Error [${NO_TYPESCRIPT_ERROR}]: Node.js is not compiled with TypeScript support`;

/**
 * 启动源码 rack 所需的能力，导出给单测构造夹具（`node_use_amaro` 是编译期常量，本机改不了）。
 *
 * - `isSourceEntry`：同目录有 `rack.ts` 就是源码直跑，只有编译产物才需要额外能力；
 * - `typescriptSupported`：只看构建期的 `node_use_amaro`。**不能**用
 *   `process.features.typescript`：官方 Node 父进程带 `--no-experimental-strip-types` 时它是
 *   `false`，但子进程显式加 `--experimental-strip-types` 仍能跑，按它判会误伤正常环境。
 */
export const rackRuntime = {
	isSourceEntry(dir: string = import.meta.dirname): boolean {
		return existsSync(join(dir, "rack.ts"));
	},
	typescriptSupported(config: { variables?: Record<string, unknown> } = process.config): boolean {
		// 只有构建期明确关掉才算不支持；字段缺失时交给子进程自己报错，不预先拒绝新版本 Node。
		return config?.variables?.["node_use_amaro"] !== false;
	},
};

/**
 * 环境缺 TypeScript 擦除时给用户的可操作提示（不贴堆栈，只讲怎么修）。
 *
 * `reason` 由调用方给出**已核实**的原因：只有构建期字段真读到 `false` 才能说
 * `node_use_amaro=false`；靠子进程报错行判出来的情形字段可能根本没读到，不能编造它的值。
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
 * host.ts 的人类可见文案清单（en/zh 两版）。
 *
 * 口径：zh 一律取迁移前 `e594474:src/rack/host.ts` 的原文逐字，en 是现行英文，`lang` 缺省按 en。
 * 模型可见的 RPC 回执（`replyMemberRpc` 的 `text`）**不在本表**，仍为英文单语。
 * 抽成表是为了让测试能逐条覆盖「en 零 CJK + zh 与原文逐字一致」。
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
 * 子进程是否真的因「本机 Node 缺 TypeScript 擦除」而退出（这类失败重拉多少次都一样）。
 *
 * 两条同时成立才算：**非零退出** + stderr 里有一行与 `NO_TYPESCRIPT_LINE` 逐字相等。
 * 成功进程的启动提示、路径、夹具日志里提一句同样的话都不算证据。
 */
function typeScriptUnsupportedEvidence(stderr: string, exitCode: number | null | undefined): boolean {
	if (exitCode === 0 || exitCode === null || exitCode === undefined) return false;
	return stderr.split("\n").some((line) => line.trimEnd() === NO_TYPESCRIPT_LINE);
}

/**
 * 为 rack 子进程构造环境变量：
 * Pi SDK 的 codemode 模块默认全局 `DEFAULT_MAX_CODEMODE_WORKERS = 2`（排队 60s 超时），
 * 但单个 rack 进程承载 `rackSize`（默认 6）名成员；未显式配置 `PI_CODEMODE_MAX_WORKERS` 时
 * 自动按 `max(2, rackSize)` 透传，避免同 rack 并发跑慢脚本互相饿死。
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
		// 防止 rack 子进程加载用户全局扩展时递归再次加载 pi-steward 自身。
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
	 * 已经代它报过崩溃的那一代 child（R-02）。
	 *
	 * 内部自杀（`reportCrashBeforeDeath`）在 SIGKILL 之前先报一次，等 node 派发 exit 时
	 * 退出处理器不能再报一遍。报完即清，所以它只挡「同一代进程的同一次崩溃」，
	 * 不会把后面真正的崩溃永久静音。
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
	 * 环境本身缺 TypeScript 擦除时的可操作提示（非空即表示「重拉必然失败」）。
	 *
	 * 发行版 Node（如 Debian/Ubuntu 的 /usr/bin/node）常在编译期关掉 Amaro，源码 rack 一起来就
	 * `ERR_NO_TYPESCRIPT`。这不是偶发崩溃，退避重拉再多次也是同样的错误，只会刷满崩溃日志，
	 * 所以记下原因后直接停手，让上层把成员标 dead、把提示原样交给用户。
	 */
	private environmentFailure: string | undefined;
	/**
	 * 本代进程跑的是源码入口（`rack.ts`）还是编译产物（`rack.js`）。
	 *
	 * 只有源码直跑才可能撞上「本机 Node 没编译 TS 擦除」：编译产物压根不擦除类型，
	 * 它的普通运行错误不该被当成环境不兼容而永久停掉重拉。
	 */
	private sourceEntry = false;

	private readonly cwd: string;
	private codemode: boolean;
	private readonlySandbox: boolean;
	/** 子进程的 Node 二进制（默认自身；单测可换成发行版 Node 做对照）。 */
	private readonly execPath: string;
	/**
	 * 子进程入口覆盖（默认按 `rack.ts` / `rack.js` 自动选）。只给单测造夹具用：
	 * 「编译版撞上普通错误」这类分支需要一个既有进程、又不依赖真实 rack 运行的入口。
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
	 * `options.execPath` 覆盖子进程用的 Node 二进制，只给单测对照用（真实运行永远是 process.execPath）：
	 * 「编译版 rack 在发行版 Node 上照样能起」这条回归必须真用那个二进制，而不是 trust 能力判定。
	 * `options.entry` 同理覆盖入口脚本，用来构造「编译版子进程报普通错误」的确定性夹具。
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
		// 人已经不在这个 rack 了，别在重拉后还去接回它的会话。
		this.pendingRecover.delete(member);
	}

	/**
	 * 拉起进程（惰性入口：`send()` 发现进程不在时走这里）。
	 *
	 * 调用方可能是前台的真实派活，也可能是重拉后的会话重放，两者都无法区分，
	 * 所以**这里不动 `respawnFailures`**：连续失败的判据只看「上一代活了多少」
	 * （`respawn()` 里按 `spawnedAt` 算），否则一次重拉就把计数清零，退避永远生效不了。
	 * 「到上限后不再自动重试」也不会死锁：真实派活仍会走到这里立刻拉起一次。
	 */
	private ensure(): void {
		if (this.disposed) throw new Error(`rack ${this.name} is closed`);
		if (this.isUp) return;
		// 环境缺能力时只报一次：上一次抛出的提示已经交给上层，再刷也不会变好。
		if (this.environmentFailure) throw new Error(hintCannotStart(this.name, this.environmentFailure, this.lang));
		// 真有一个进程要拉起来了：之前排队的退避重拉作废（否则起来后又多拉一个）。
		this.clearRespawnTimer();
		// 源码运行时是 rack.ts；被 tsc 编过（单测/手工验证）时是 rack.js。
		const dir = import.meta.dirname;
		const source = rackRuntime.isSourceEntry(dir);
		this.sourceEntry = source;
		// 环境缺 TypeScript 擦除时，源码入口连 spawn 都不用试：先给出能照做的修法。
		// 这里能说 `node_use_amaro=false`：`typescriptSupported()` 只在构建期字段真读到 false 时才否定。
		if (source && !rackRuntime.typescriptSupported()) {
			this.environmentFailure = typeScriptEnvironmentHint(ENV_HINT_BUILD, this.lang);
			throw new Error(hintCannotStart(this.name, this.environmentFailure, this.lang));
		}
		const entry = this.entryOverride ?? (source ? join(dir, "rack.ts") : join(dir, "rack.js"));
		const child = spawn(this.execPath, ["--experimental-strip-types", "--no-warnings", entry], {
			cwd: this.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: rackSpawnEnv(this.rackSize),
			// POSIX 下让每个 rack 成为独立进程组组长，强杀僵死 rack 时可按负 PID 回收整个进程树，
			// 避免 worktree 内卡死的孙子 bash 成为孤儿进程继续占用目录或锁。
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
		// spawn 失败（cwd 不存在、node 起不来）时 node 只发 error + close，从不发 exit，
		// 以前只在 exit 上做下线与重拉，这一代进程就成为「永不退出」的僵尸：不报崩溃、
		// 不标 dead、退避也永远不生效（每次 send 都重新 spawn 一次，3 秒能刷上百次）。
		// 所以 exit / close 统一收敛到同一个「这一代结束」处理器，且只结算一次。
		let settled = false;
		let spawnError: Error | undefined;
		let spawnLogFile: string | undefined;
		const settle = (code: number | null, signal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			// 只有「当前这个」进程退出才清理；否则会误伤刚重拉起来的新进程。
			if (this.child !== child) return;
			if (this.disposed) return;
			// 这一代已死，但组内孙进程（rack 拉起的 bash）可能还活着继续写同一 worktree：
			// 结算时补一次组杀（负 PID），把孤儿一并回收；进程组已空时该调用无副作用。
			this.killChildTree(child);
			this.child = undefined;
			// 上一代可能被 SIGKILL 截断在半行 JSON 上：不清缓冲的话，它在新进程首帧到达时
			// 会拼成 `{...半行}{...first frame}`，JSON.parse 失败被静默丢弃，新代首帧凭空消失。
			this.buffer = "";
			this.lastStderr = stderrTail;
			// 子进程自己报「本机 Node 没编译 TypeScript 擦除」：记下原因并停止无谓重拉。
			// 只在源码直跑、且**非零退出 + Node 完整报错行**时成立：编译版的普通错误、成功进程
			// 启动提示里提到这个错误码，都必须照常重拉。字段值未必读到，提示不编造 `node_use_amaro`。
			const unsupported = this.sourceEntry && typeScriptUnsupportedEvidence(stderrTail, code);
			if (unsupported) this.environmentFailure = typeScriptEnvironmentHint(ENV_HINT_DEFAULT, this.lang);
			const cwdNote = hintCwdNote(this.cwd, this.lang);
			const baseReason = spawnError
				? `rack ${this.name} spawn failed: ${spawnError.message}${cwdNote}`
				: `rack ${this.name} exited (code=${code ?? "null"}, signal=${signal ?? "null"})${cwdNote}`;
			const headline = spawnError ? undefined : extractErrorHeadline(stderrTail);
			const wasSpawned = [...this.spawned];
			const affected = wasSpawned.length > 0 ? wasSpawned : [...this.assigned];
			// 环境不兼容时要让人看到「怎么修」，而不只是退出码与堆栈首行。
			const summary = unsupported
				? hintCannotStart(this.name, this.environmentFailure ?? "", this.lang)
				: headline
					? `${baseReason}: ${headline}`
					: baseReason;
			// spawn 失败的崩溃日志 error 处理器已经写过一份，这里只引用同一个文件，别重复落盘。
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
			// 新进程对旧会话一无所知：作废本代 spawn 记录，稍后按 session 文件重放。
			this.spawned.clear();
			this.spawning.clear();
			this.dead = true;
			// 上一代崩溃时已经把「还活着、等着接回」的成员登在 pendingRecover 里。
			// 紧接着的一代可能是 spawn 失败（cwd 不可用）而没 spawn 出任何人，
			// 这时候**不能**用空的 wasSpawned 覆盖它：那些人还没恢复，重拉成功后
			// 既不会重放会话，也不会发 recover 通知（成员永远停在“活过来但没回线”）。
			this.pendingRecover = new Set([...this.pendingRecover, ...wasSpawned]);
			// 先报死（上层标记 dead、重派未完成的活），再立刻重拉并把会话接回来。
			// 内部自杀（`reportCrashBeforeDeath`）已经代这一代报过一次，别重复报（R-02）。
			const announced = this.announced === child;
			this.announced = undefined;
			if (!announced) this.fireCrash(reason, wasSpawned);
			// 环境缺能力不是偶发崩溃：重拉只会重复同一个错误，停手等上层把提示交给用户。
			if (this.environmentFailure) return;
			this.respawn();
		};
		child.on("exit", (code, signal) => settle(code, signal));
		// 正常退出会先 exit 后 close，settled 保证不会结算两遍；spawn 失败只有 close。
		child.on("close", (code, signal) => settle(code, signal));
		child.on("error", (error) => {
			if (this.child !== child) return;
			if (child.pid === undefined) {
				// 没分到 pid 说明这一代根本没起来：不会有 exit，而 close 可能排到「调用者
				// await 到拒绝、立刻重试换了 this.child」之后才送达，那条 close 会被引用守卫
				// 判成「旧进程」而跳过，下线通知就丢了。所以在这里就结算，
				// close 时由 `settled` + 引用守卫去重（一次失败仍只报一次）。
				// 只有这种「压根没起来」的 error 才算 spawn 失败：进程已经在跑时收到的
				// error（如 kill 失败）必须保持原样，别把随后的 exit 结算写成 spawn failed、
				// 也别让它顶替掉 exit 自己的崩溃日志。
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
	 * 丢掉某个成员的目录登记（只改本进程的账，不发 RPC）。
	 *
	 * 只在 `release-dir` 根本发不出去（进程已失效）时用：没有会话可迁，
	 * 留着登记会让下一次 spawn 又落回马上要被清理的 checkout。
	 */
	forgetDir(member: string): void {
		this.dirs.delete(member);
	}

	/**
	 * 登记「这个成员的旧会话正在被丢弃」。
	 *
	 * `spawnMember()` 会先等它：dispose 与 spawn 争同一个名字时，新会话会拿不到自己的
	 * session 文件，或者旧会话的名字被写进新文件（探针实测）。
	 */
	waitDropping(name: string, pending: Promise<void>): void {
		this.dropping.set(name, pending);
	}

	/**
	 * 记下这一代是第几代（spawn 与 cwd 帧都带上它）。
	 *
	 * 池里那份 `generations` 只是池自己的账；rack 侧要发帧就得有自己的一份，
	 * 以前这份从来没被写过，于是**每一代都自称第 1 代**：`session_info` 永远写
	 * `<代号>#1`，同名重招的两代在外部观测里混成一个人。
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
		// 旧会话的 dispose 还没落地时先等它：否则 spawn 与 dispose 抢同一个名字，
		// 会出现「新会话没有 session 文件」或「旧名字写进新文件」。
		const dropping = this.dropping.get(name);
		if (dropping) {
			// 先删登记再递归：递归里会重新查 `spawning`，留着会让两条 promise 互相等待。
			this.dropping.delete(name);
			const next = dropping.catch(() => undefined).then(() => {
				// 递归调用前把自己从 `spawning` 里摘掉，否则它拿到的是正在等的这条 promise。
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
	 * 让 rack 丢弃某个成员的会话（同名重招时用，报告 H3）。
	 *
	 * 只发 dispose，不发 shutdown：同一个 rack 里别的成员还在跑。
	 * 本进程的 spawn/会话记录也一起清掉，下次 ensureMember 按新 session 文件重放。
	 */
	async dropSession(name: string): Promise<void> {
		if (!this.isUp) return;
		// 记住「丢弃时这一代挂的是哪个 session 文件」：dispose 是异步的，期间池可能已经
		// 给同名的人绑好下一代（`bindSession()`），无脑 delete 会把**新**登记一起抹掉，
		// 下一代于是拿不到 session 文件、写进内存（探针实测：lin.2.jsonl 根本没生成）。
		const dropped = this.sessions.get(name);
		try {
			await this.send({ type: "dispose", name }, 10_000);
		} catch {
			// 丢弃失败不阻塞：spawn 时 rack 侧还会按代次再拦一次。
		} finally {
			this.spawned.delete(name);
			if (this.sessions.get(name) === dropped) this.sessions.delete(name);
		}
	}

	/** 重拉之后把已知会话重新 spawn 回来（否则进程是空的，成员没法接活）。 */
	resumeSessions(names = this.sessionNames): void {
		for (const name of names) {
			void this.spawnMember(name).catch(() => {
				// 单个成员失败不影响其它成员；下一次 prompt 还会再补。
			});
		}
	}

	/**
	 * 崩溃后在后台把进程拉回来（R-01：带指数退避与次数上限）。
	 *
	 * 首次退出立刻重拉：成员单次摔倒、被 `killRack()` 模拟崩溃、宿主重启后重新拉起——
	 * 这些都不能等，否则一次崩溃就把 10 分钟的任务干成「重拉慢半拍」。
	 * 只有当「上一次重拉没活过 `RESPAWN_HEALTHY_MS` 就又退了」时才算连续失败，
	 * 才按 200ms → 400ms → …封顶 5s 排队；超过 `RESPAWN_MAX_ATTEMPTS` 次不再无限制重拉，
	 * 交给 `fireCrash()` 让上层把成员标 dead（下一次 `prompt`/`ensureMember` 会重新开一轮）。
	 */
	private respawn(): void {
		this.clearRespawnTimer();
		// 环境本身不满足（缺 TypeScript 擦除）：任何一次重拉都必然失败，直接不排。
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
		// 重放也得跟着退避走：以前放在 exit 处理器里直接调 `spawnMember()`，它会经 `send()`
		// 落到 `ensure()` 立刻拉起进程，把退避整个绕过去。
		for (const name of [...this.pendingRecover]) {
			void this.spawnMember(name).catch(() => {
				// 重拉失败留给下一次 prompt 的 ensureMember 再补。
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
		// 启动失败要变成 rejected promise：`send(...).catch()` 的调用方不少，同步抛出会绕过它们。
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
		// label 优先用调用方给的入口名（超时回执要能看出是哪一步超的），否则按 cmd.type 兜底。
		const label = timeoutLabel ?? (cmd.type === "prompt" && cmd.promptId ? "prompt delivery"
			: cmd.type === "wait-settled" ? "wait-settled registration" : String(cmd.type));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				// 回执写明入口与当前上限：只看「after 15s」分不清是哪个入口被拖住。
				reject(new Error(`rack ${this.name}: timeout on ${label} after ${Math.round(timeoutMs / 1000)}s (limit ${timeoutMs}ms)`));
			}, timeoutMs);
			// 长时限的定时器不能自己撑着进程不退出：派活停在没人回帧的 RPC 上时，前台退出要能立刻退。
			timer.unref?.();
			// 写入失败要当场结算：以前只在 Promise executor 里裸调 write，同步抛错留下的
			// pending 与长计时器要等超时才被回收，异步回调错误则完全丢失，调用方白等到时限。
			const failWrite = (error: Error) => {
				// 正常答复先到已删掉 pending 时这里让位：同一 id 只结算一次，不能把已完成的请求再拒一次。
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
				// 进程组已退出或平台不支持时回退单进程 SIGKILL。
			}
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// 忽略已退出进程的 kill 异常。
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
	 * 记下「这个进程用来以谁的名义报死」，并立即剥离垂死旧进程状态后强杀进程树。
	 *
	 * 关键时序不变量：
	 * - 必须在 `fireCrash(...)` **之前** 同步清空 `this.child`、`this.spawned`、`this.spawning`
	 *   并拒绝全部在途 RPC（使 `this.isUp === false`）；否则下一 microtask 里同 rack 其余无辜成员
	 *   触发 `crash: true` 唯一重试时仍看到 `isUp === true && spawned.has(name)`，会把重跑 prompt
	 *   写进垂死旧进程 stdin 并在几毫秒后全军覆没。
	 * - 返回的 Promise 在 OS 真正回收旧进程（`exit`/`close` 到达或 2s 安全上限）后 resolve，
	 *   供 `release-dir` 超时路径等待 SQLite checkout 锁彻底由内核释放后再返回 `{ confirmed: true }`。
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
 * 会话生命周期 RPC 的入口时限（ms）。900s 默认值只留给真正要长等的活；下面几个入口
 * 只等「投递/重建/重绑」确认，快慢差的是会话冷启，不该让一个死子进程把前台挂 15 分钟。
 */
const SPAWN_TIMEOUT_MS = 60_000;
const SET_DIR_TIMEOUT_MS = 30_000;
const UPDATE_BINDING_TIMEOUT_MS = 15_000;
/**
 * `prompt()` 等的是整轮结果（普通 prompt 不带 streaming/promptId，rack 要等 submitPrompt 跑完才回正文），
 * 因此沿用 900s 的模型结果预算；只有插入这类「投递确认」才收短。混用时长回合会被 60s 误杀（generation-probe 就走这个入口）。
 */
const PROMPT_RESULT_TIMEOUT_MS = 900_000;
const PROMPT_DELIVERY_TIMEOUT_MS = 60_000;
/**
 * 交接 ack 不是纯投递确认：`receiveHandover` 要等成员空闲、把交接消息真正写进会话 JSONL 才回执
 * （交接簿靠这条凭证去重，提前 ack 会在进程崩溃时丢消息）。所以交接的单列预算与 `insertAndWait`/`settled`
 * 的 15 分钟默认等待同量级；忙且剩的回合超过这个上限本身已被别处的 900s 收口。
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
 * 读一个小型元数据文件；只接受普通文件，且判型与读取共用同一个非阻塞 fd。
 *
 * 不能直接 `readFileSync(path)`：`<worktree>/.git` 被 FIFO 占位时读起来会阻塞到有写端为止（前台整轮卡死），
 * 而「先 `existsSync` 再读」又给并发删除/替换留了窗口（如 team.ts 看板读取算法一致）。
 * 返回 `undefined` 一律表示「不可当普通文件读」，由调用方按失效处理。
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
 * 目录里的 git 元数据是否真的可用（只看文件系统，不拉 git 子进程）：
 * - `.git` 是目录（含合法软链到目录）：元数据目录就是 `join(cwd, ".git")` 本身；
 * - `.git` 是 gitfile（含软链到 gitfile）：`gitdir:` 目标必须是存在的目录；
 * - 链接工作树（gitfile 的 gitdir 带 `commondir`）：私有 `HEAD` 在 gitdir 里，`objects/`、`refs/` 在公共目录里，
 *   两处合起来判活，但不额外要求公共目录带 `HEAD`（否则会误拒少见的合法布局）；
 * - 没有 `commondir` 的 gitdir 按 Git 语义当独立仓库：必须自带 `HEAD` + `objects/` + `refs/`。
 *
 * 为什么不能只 `existsSync(.git)`：worktree 被 `git worktree prune`/父仓被删后，目录与指针文件都还在，
 * 但 git 已拒绝一切操作——这种现场再派活，成员会写进一封永远合不进去的目录，验收时才暴露。
 */
function gitWorktreeIntact(cwd: string): boolean {
	const gitDir = resolveGitDir(cwd);
	if (!gitDir) return false;
	if (!existsSync(join(gitDir, "HEAD"))) return false;
	const common = readRegularFile(join(gitDir, "commondir"));
	// 独立的 gitdir（无 `commondir`）按 Git 语义就是仓库根，必须自带三件套；linked worktree 删掉
	// `commondir` 后 gitdir 里没有 `objects/`，自然失效——不看「读不到当正常」。
	if (common === undefined) return isRepoLayout(gitDir);
	const target = common.trim();
	// 空 `commondir` 是损坏的元数据（Git 也读不出根），不是「无此项」。
	if (!target) return false;
	const commonDir = resolve(gitDir, target);
	return existsSync(join(commonDir, "objects")) && existsSync(join(commonDir, "refs"));
}

/**
 * 解析 `.git` 指向的元数据目录；`undefined` = 不可用（缺失、坏链、FIFO/设备、链环、指针内容不合法）。
 *
 * 只做一次 `statSync` 让内核跟链（`statSync` 跟链、`lstatSync` 不跟），并 catch 一切错误：
 * 软链成环抛 `ELOOP`、悬挂链抛 `ENOENT`，都按失效处理，不把异常漏给派活路径。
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
 * rack 池：成员一律按名寻址，池负责决定它落在哪个进程、进程挂了怎么重拉。
 *
 * 重拉是惰性的——下一次 `prompt()` 发现进程不在就重新 spawn，并重放 spawn 命令。
 * session 文件是持久化的，所以重拉后上下文自动接上，这正是「不丢活」的关键。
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
	 * 成员事件订阅者（runtime 在 start() 里注册的那批）。
	 *
	 * 特意不是 private：单测要能「真的投一条事件进去」，而不是在测试里重写一遍判据。
	 * 报告 H3 上一版的断言就是这样自证自话、删掉生产代码也不红（审计驳回）。
	 */
	readonly eventHandlers: Array<(member: string, event: RackEvent) => void> = [];
	private seq = 0;

	private readonly options: HostOptions;

	constructor(options: HostOptions) {
		this.options = options;
	}

	/**
	 * 派活 id → 等它 settled 的回调。
	 *
	 * 按 id 而不是按「下一次 settled」等：成员正在跑上一轮时，插入的活要等那一轮跑完才轮到它，
	 * 而那一轮结束时也会发一次 settled。只等一次的话前台会在上一轮结束时就去读答复，
	 * 拿到的还是上一轮的文本（实测 insert-probe 里两条活都回了同一段话）。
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
	 * 等某条 prompt 真正跑完。
	 *
	 * - `idleTimeoutMs`（>0）采用**活跃续期**：只要成员还在吐字、跑工具或发起新回合，
	 *   就自动刷新计时器，避免正常干活的长任务被误杀；`0` 表示关闭空闲超时。
	 * - `maxDurationMs`（>0）为可选的总活跃时长硬上限（`waiting` 期间同样暂停），`0` 表示不限。
	 * - 超时不再「放行返回 undefined」，而是带 `timedOut` 结束（报告 H4）。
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
	 * rack 报「某条 prompt 跑完了」。
	 *
	 * 带 `error` 的终态帧表示这一轮失败了（模型报错、会话崩了）——不能当成
	 * 「跑完了但没说话」，否则报告里是新成功（报告 H4）。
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
			// 本进程上的活先按失败结束，不要等到超时（H4）；别的 rack 不受影响。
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
		// 每次 ensure 都把「最新的」登记重放一遍：`forget()`/`unassign()` 会把 rack 侧
		// 的旧登记清掉，而池里才是真相（重招后 session 文件与代次都换了）。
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
		// 登记目录失联（被删 / 被换成非 git 仓库）时必须 fail-closed：旧行为是把它从登记里删掉、让 `memberDirOf`
		// 回落 `options.cwd`，成员于是在**根主目录（root 主分支）**里起会话，下一次 bash/write 就直接改到根主分支
		// 而不报错；调用方（worktree-coordinator / runtime-tasks）只会在下次派活前重新 `setMemberDir`，所以这里
		// 保留登记、显式告警并拒绝兜底启动，等新目录登记进来后自然恢复。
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
	 * 把成员放到另一个目录（`undefined` 恢复成项目主目录）；只影响这个成员。
	 *
	 * 返回的 promise 在 rack 真正换完 cwd 后 resolve —— 并行写任务必须等它，
	 * 否则成员可能在旧目录里跑完这条活（审计抓到的那处洞穿）。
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
	 * 尽力把成员放回主目录，并报告能否确认它不会再写旧 checkout。
	 *
	 * 判定必须在 `changeBinding` 里做：换目录、重拉、释放都排在同一条队列上，
	 * 否则「确认退场」与「新绑定」交错时会清掉刚换上的目录登记。
	 * - 进程已退出（`!rack.isUp`）：没有会话能继续写 → 清掉仍指向 `expectedDir`
	 *   的登记并算确认；登记已被新绑定改到别处就只算确认，绝不动新绑定。
	 * - `release-dir` RPC 超时/失败：进程可能还活着（只是没回话）→ 未确认，
	 *   登记原样保留，调用方据此保留共享锁并重试。
	 */
	releaseMemberDir(
		member: string,
		expectedDir?: string,
	): Promise<{ confirmed: boolean; reason?: string } | void> {
		return this.changeBinding(member, async () => {
			const rackName = this.memberRack.get(member);
			const rack = rackName ? this.racks.get(rackName) : undefined;
			const registered = this.memberDirs.get(member);
			// 登记已被新绑定改走：这次复位只针对旧 checkout，确认即可，绝不碰新登记。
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
				// RPC 途中进程刚死：这次失败没有会话能继续写，按确认处理。
				if (!rack.isUp) {
					forget();
					return { confirmed: true };
				}
				const msg = (error as Error).message;
				// `release-dir` 15s 超时说明该 rack 里的后台工具已彻底僵死不响应 abort：
				// 强杀僵死 rack 以立刻释放 OS checkout 锁，同 rack 其余在跑成员借 crash:true 自动重跑自愈。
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
			// 部门也随身份走：report 帧带上它，部长离任后前台才能把汇报落到该部门的交接档。
			...(identity?.department !== undefined ? { department: identity.department } : {}),
			...(identity?.parentDepartment !== undefined ? { parentDepartment: identity.parentDepartment } : {}),
			...(identity?.model ? { model: identity.model } : {}),
			...(identity?.thinkingLevel ? { thinkingLevel: identity.thinkingLevel } : {}),
		};
		this.memberRole.set(member, next);
		// 模型或思考强度变化时标记待重绑：下次派活前在空闲时平滑切换，不打断正在跑的活。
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
	 * 记下成员的代次（报告 H3）。
	 *
	 * 代次换了就意味着「同名的新人」：必须让 rack 先把旧会话 dispose 掉，
	 * 否则 `spawnSession` 看到 sessions 里已有同名条目会直接 `resumed: true`，
	 * 新人继承了旧人的上下文与权限。
	 */
	bindGeneration(member: string, generation: number): void {
		const known = this.generations.get(member);
		this.generations.set(member, generation);
		if (known !== undefined && known !== generation) {
			const rackName = this.memberRack.get(member);
			const rack = rackName ? this.racks.get(rackName) : undefined;
			rack?.rememberGeneration(member, generation);
			if (rack) {
				// 让 rack 侧 spawn 先等 dispose 落地（同名字的 spawn 在 rack 里发生）。
				rack.waitDropping(member, rack.dropSession(member));
			}
		}
	}

	sessionOf(member: string): string | undefined {
		return this.memberSession.get(member);
	}

	/** 往成员会话里追加一条用户消息，不会触发新一轮。 */
	/**
	 * 更新成员的动态 `[STEWARD ACTIVE]` 状态块。
	 *
	 * 只记入池并在成员会话已上线时热推送，不为了刷状态而冷启动空闲子进程。
	 */
	async setContext(member: string, context: MemberContextBlock | null): Promise<void> {
		this.memberContexts.set(member, context);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack) return;
		try {
			await rack.pushContext(member, context);
		} catch {
			// 子进程重拉或退出途中丢弃本次推送，下次 ensureMember/spawn 会带最新块。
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
			// 子进程重拉或退出途中丢弃本次推送，下次 ensureMember/spawn 会按 memberReadOnlyTasks 补发。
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
		// 三类契约不能混用：交接要等写盘凭证（长等待，900s 与 insertAndWait/settled 默认同量级）；
		// insert 只等投递确认（60s 短预算）；普通 prompt 只有整轮跑完才回正文，必须保留模型结果预算。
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
	 * 插入一条消息：空闲时立刻开跑，正在跑时按 `streaming` 决定是 `steer`（立即插队，上级对下级默认）还是 `followUp`（回合结束后排队）。
	 *
	 * 与 `prompt()` 的差别在于携带 `streaming`：不带这个参数时，
	 * 会话在流式期间会直接抛 `Agent is already processing…`。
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
	 * 插入消息并等它所在的那一轮结束。
	 *
	 * 顺序很关键：**先把 settled 的等待挂上，再发 prompt**。反过来的话，很快就能答完的
	 * 小任务会在 `settled()` 挂上之前就结束，前台只能干等到 15 分钟超时。
	 */
	async insertAndWait(name: string, text: string, timeoutMs = 15 * 60_000): Promise<string> {
		const outcome = await this.runTask(name, text, timeoutMs);
		// 保留旧签名给不关心结局的调用方（内容探针、insert-probe）：失败时抛出，
		// 别再像以前那样把失败折叠成空串让报告写成 done（报告 H4）。
		if (outcome.status === "failed") throw new Error(outcome.error ?? "failed");
		return outcome.text;
	}

	/**
	 * 派一条活并等它的真实结局（报告 H4）。
	 *
	 * 三种结局分开，不再统一折叠成 string：
	 * - `done`：拿到非空正文；
	 * - `unknown`：这一轮跑完了（settled）但一句话都没说 —— 以前会去捞「会话最后一条
	 *   助手消息」兜底，那条往往是上一轮的旧话，报告里就变成了别人的成功；
	 * - `failed`：rack 报错、进程没了、或等到超时。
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
		// **先挂等待再发 prompt**：秒回的小任务可能在 send 返回之前就跑完了。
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
				// 连投递都没成功：把等待摘掉，直接判失败，别让它挂到超时。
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
			// 必须在 abort() 之前抓拍现场：abort() 会触发 tool_end / settled 清空正在运行的工具态。
			const timeoutContext = this.captureTimeoutDiagnostic(name, settled.timeoutKind, timeoutMs, maxDurationMs);
			this.memberToolState?.delete(name);
			// 超时后主动中止后台会话，避免前台已判失败/释放 worktree 而后台仍在运行。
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
		// 答复由 rack 按「这条活投递之后」的消息区间切出来，不共用 getLastAssistantText()。
		const answer = typeof settled.text === "string" ? settled.text : "";
		if (answer.trim().length > 0) return { status: "done", text: answer };
		// 成功但没正文：如实记 unknown，不去捞会话末条消息当成功（H4）。
		return { status: "unknown", text: "" };
	}

	/**
	 * 等某个成员这一轮真正结束（`agent_settled`）。
	 *
	 * `insert()` 只是把消息插进队列就返回，报告要写「这条活的答复」，
	 * 所以必须等 settled 之后再去读 `session.getLastAssistantText()`。
	 */
	async settled(name: string, timeoutMs = 15 * 60_000): Promise<string> {
		const rack = await this.ensureMember(name);
		// 不投递任何东西，只登记一个 id；如果此刻正忙，等这一轮跑完。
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
		// 也撤销尚在等待会话建立的通知和交接，避免停活后立即开新回合。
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
		// **代次不能在这里删**：`bindGeneration()` 判「代次变了」时才会给 rack 发
		// `dropSession`（真正 dispose 旧会话）。删掉之后池里认为「从来没这个人」，
		// 于是不发 dispose，rack 侧 `spawnSession` 看到同名旧会话仍然在跑、代次又对不上，
		// 就…… 继续复用旧会话 —— 新人不认识暗号却继承了旧人的记忆（探针实测）。
		// 只清「这个人相关的登记」，代次留给 `bindGeneration()` 去比。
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
