import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { appendCrashLog, DEFAULT_MAX_DETAIL_CHARS, extractErrorHeadline } from "../project/crash-log.js";
import { sanitizedGitEnv } from "../project/git-env.ts";
import { describeToolForTimeout, formatTimeoutDiagnostic, redactCommandSecrets } from "../workflow/report.js";
import { distillSessionFileForContextMode, resetSessionFileFresh } from "../workflow/clone-seed.js";
import type { WriteScopeEntry } from "../workflow/brief.js";
import { type BilingualText, pickLang, type OrdonLanguage } from "../i18n/index.js";
import type { ThinkingLevel } from "./model-spec.js";
import {
	EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS,
	isRackEvent,
	MAX_PROTOCOL_FRAME_CHARS,
	memberLanguageOf,
	type MemberCompactionSpec,
	type MemberContextBlock,
	type MemberRpcPayload,
	type MemberRpcReply,
	type RackEvent,
	type RoleDistillSpec,
} from "./rack-protocol.js";

export { describeToolForTimeout, formatTimeoutDiagnostic, redactCommandSecrets, MAX_PROTOCOL_FRAME_CHARS };

/** Communication handle between the foreground and one member. */
export interface Host {
	/** Start the member's turn; returns the final text of that turn. */
	prompt(name: string, text: string): Promise<string>;
	/** Append a user message to the member's session without starting a new turn. */
	say(name: string, text: string): Promise<void>;
	/** Insert a message: starts immediately when idle, otherwise joins the current turn's queue (no waiting in line). */
	insert(name: string, text: string, deliveryId?: string): Promise<string>;
	/** Insert and wait for this turn to end, returning its text (arm the wait first, then insert, so a fast finish loses no event). */
	insertAndWait(name: string, text: string, timeoutMs?: number): Promise<string>;
	/** Same as above, but separates "success / failure / no text" (report H4). */
	runTask(name: string, text: string, timeoutMs?: number): Promise<TaskOutcome>;
	/** Abort the member's current turn. */
	abort(name: string): Promise<void>;
	/** Whether the member is still alive right now (its session is still in the rack). */
	alive(name: string): Promise<boolean>;
	/** Kill the rack process hosting the member (simulated crash, used to verify self-healing). */
	killRack(name: string): void;
	/** Kill every rack process; called when the extension unloads. */
	shutdown(): void;
}

/** Redacted execution snapshot captured before a timeout abort (which tool/command it was stuck on, so the assigner can place it and the member avoids re-running it blindly). */
export interface TimeoutDiagnostic {
	kind: "idle" | "max" | "overall";
	/** The threshold seconds that triggered the timeout (idle / max / overall). */
	elapsedSeconds: number;
	/** Name of the tool running at that moment or called last (e.g. `bash`, `edit`). */
	toolName?: string;
	/** Tool/command summary after secret redaction and head/tail-preserving clipping. */
	toolSummary?: string;
	/** Seconds the tool had already been running while still in flight. */
	toolRunningSeconds?: number;
	/** true = the tool was still running at the timeout instant (stuck in the tool itself); false = the tool had finished and the following model wait was silent. */
	toolActive?: boolean;
}

/**
 * A live assignment's real outcome (report H4).
 *
 * `insertAndWait` used to return just one string, so "rack reported failure", "timeout" and "the model said nothing"
 * all collapsed into an empty string, and reports uniformly said `status: done`. Now the three cases are distinguished.
 */
export interface TaskOutcome {
	/** done: real text obtained; unknown: finished but no text; failed: the rack errored or the wait timed out. */
	status: "done" | "unknown" | "failed";
	text: string;
	error?: string;
	/** true = this failure came from the hosting rack process crashing unexpectedly (not a timeout/business error); the upper layer uses it to trigger one self-healing re-run. */
	crash?: boolean;
	/** Redacted snapshot captured before the abort on a timeout failure, used by the receipt, the report and the next turn's continuation hint. */
	timeoutContext?: TimeoutDiagnostic;
}

/** Process-level role tier: managers run in dedicated OS rack processes isolated from heavy-I/O workers/reviewers/explorers. */
export type RackRoleTier = "manager" | "worker";

export interface HostOptions {
	cwd: string;
	/** How many members each rack process hosts. */
	rackSize: number;
	sessionsDir: string;
	/**
	 * The real path of `.pi/ordon`; passed down to the member side so it can locate the task ledger directly.
	 * When omitted, the member side can only infer it from sessionFile, and a split-directory layout infers one level wrong.
	 */
	ordonRoot?: string;
	/** Whether to register and activate the codemode tool for member sessions (default true). */
	codemode?: boolean;
	/** Whether to enable the read-only sandbox for bash of reviewer (and of a manager inside a git repo that has not yet entered its department worktree) (default true). */
	readonlySandbox?: boolean;
	/** Context compaction config for member sessions (whether to load billion-context and the Pi native compaction cap). */
	memberCompaction?: MemberCompactionSpec;
	/** Optional allowlist of global Pi extensions/packages to load inside headless member sessions. */
	memberExtensions?: string[];
	/** User-configured environment overrides injected into newly spawned rack child processes (`null` unsets). */
	rackEnv?: Record<string, string | null>;
	/** Grace delay (ms) before shutting down an empty rack child process (`0` disables; default 15s). */
	emptyRackReapMs?: number;
	/** Inactivity delay (ms) before disposing an idle standing member's in-memory session to reclaim RAM (`0` disables; default 10m). */
	idleSessionEvictMs?: number;
	/** Non-fatal state warnings (e.g. a member's old isolation directory became invalid and was fallen back from), forwarded by the host to the foreground. */
	onWarning?: (message: string) => void;
	/**
	 * Re-check a marked member's session path right before it starts.
	 *
	 * The marker is computed at roster load, so a member whose `sessions` link was repaired afterwards would otherwise stay refused for the whole
	 * process lifetime (`runtime.reload()` only re-reads the roster when `team.json` changed). The host answers from a fresh roster read: a usable
	 * path clears the refusal and is adopted, an unusable one refreshes the reason.
	 */
	refreshMemberAvailability?: (member: string) => { sessionFile?: string; unavailable?: string } | undefined;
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
/** Living longer than this counts as "the previous relaunch succeeded", resetting the consecutive-failure counter. */
const RESPAWN_HEALTHY_MS = 10_000;

/** The stderr error code for "this Node was built without TypeScript erasure support". */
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

/** Characters of an offending frame kept in diagnostics: enough to identify the peer, never the whole multi-megabyte line. */
const PROTOCOL_FRAME_DETAIL_CHARS = 400;
/**
 * Frames allowed to wait behind a full stdin pipe, and the bytes they may hold at most.
 *
 * Unbounded, every `send` during a saturated pipe parked a closure holding its whole frame (a burst of 512KB prompts pinned O(N×frame)
 * here); the queue is therefore capped, and the frame past the cap is refused with an explicit backpressure error instead of being kept.
 */
export const MAX_STDIN_BACKLOG_FRAMES = 32;
export const MAX_STDIN_BACKLOG_CHARS = 2 * MAX_PROTOCOL_FRAME_CHARS;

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
	distEntry(dir: string = import.meta.dirname): string | undefined {
		const candidate = resolve(dir, "../../dist/rack/rack.js");
		return existsSync(candidate) ? candidate : undefined;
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
export function typeScriptEnvironmentHint(reason: BilingualText = ENV_HINT_DEFAULT, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `Node.js ${process.version} (${process.execPath}) ${reason.en}; the rack source cannot be run directly - use the official Node.js >=22.19.0 / 24.x (or a distribution's full build), or run the rack.js produced by tsc`,
		zh: `Node.js ${process.version}（${process.execPath}）${reason.zh}，无法直接运行 rack 源码；请改用官方 Node.js ≥22.19.0 / 24.x（或发行版的完整构建），或改用 tsc 编译后的 rack.js 运行`,
	});
}

function hintCannotStart(name: string, failure: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `rack ${name} cannot start: ${failure}`,
		zh: `rack ${name} 无法启动：${failure}`,
	});
}

function hintCrashLogNote(summary: string, logFile: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `${summary} (crash log: ${logFile})`,
		zh: `${summary}（崩溃日志：${logFile}）`,
	});
}

function hintCrashLogSuffix(logFile: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: ` (crash log: ${logFile})`,
		zh: `（崩溃日志：${logFile}）`,
	});
}

function hintRespawnExhausted(name: string, attempts: number, headline: string | undefined, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `rack ${name}: ${attempts} consecutive respawns failed; automatic retry is disabled${headline ? ` (${headline})` : ""}`,
		zh: `rack ${name}: 连续 ${attempts} 次重拉失败，不再自动重试${headline ? `（${headline}）` : ""}`,
	});
}

function hintProtocolFrameCorrupt(name: string, message: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `rack ${name} received an unparsable protocol frame (${message})`,
		zh: `rack ${name} 收到无法解析的协议帧（${message}）`,
	});
}

function hintExitUnconfirmed(name: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `rack ${name} did not confirm exit`,
		zh: `rack ${name} 未确认退出`,
	});
}

function hintStaleDirReleaseFailed(member: string, stale: string, message: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `member ${member}'s isolated directory ${stale} is unusable, and releasing the old session failed: ${message}`,
		zh: `成员 ${member} 的隔离目录 ${stale} 不可用，但旧会话释放失败：${message}`,
	});
}

function hintStaleDirWhy(staleExists: boolean, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: staleExists ? "exists but its git worktree metadata is stale" : "no longer exists",
		zh: staleExists ? "存在但 git worktree 元数据已失效" : "已不存在",
	});
}

function hintTaskStopped(name: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: `${name}'s task has stopped`,
		zh: `${name} 的任务已停止`,
	});
}

/** cwd hint at the tail of a crash summary: zh keeps the original full-width parentheses (en uses half-width, so English text carries no full-width punctuation). */
function hintCwdNote(cwd: string, lang?: OrdonLanguage): string {
	return pickLang(lang, {
		en: ` (cwd: ${cwd})`,
		zh: `（cwd: ${cwd}）`,
	});
}

/** Refuse to start a session by falling back to the root main directory: `why` is already picked in the same language by the caller (see `hintStaleDirWhy`). */
function hintStaleDirRefusal(
	member: string,
	stale: string,
	why: string,
	cwd: string,
	lang?: OrdonLanguage,
): string {
	return pickLang(lang, {
		en: `member ${member}'s isolated directory ${stale} ${why}: refusing to fall back to the project root ${cwd} for a session (to avoid writing the root main branch); rebuild the worktree, call setMemberDir again, then dispatch`,
		zh: `成员 ${member} 的隔离目录 ${stale} ${why}：拒绝回落到项目主目录 ${cwd} 启动会话（避免误写根主分支），请重建 worktree 后重新 setMemberDir 再派活`,
	});
}

/** Default reason for `typeScriptEnvironmentHint` (what to say when the build-time field was not read). */
export const ENV_HINT_DEFAULT: BilingualText = {
	en: "TypeScript type stripping support is not enabled at compile time",
	zh: "在编译期没有启用 TypeScript 擦除支持",
};

/** The reason that may only be named when the build-time field really reads `false`. */
export const ENV_HINT_BUILD: BilingualText = {
	en: "TypeScript type stripping support is not enabled at compile time (node_use_amaro=false)",
	zh: "在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）",
};

/** Language of human-visible text: neither the host nor the child process can read the runtime config, so follow the rack-side on-disk convention (en when unreadable). */
function langAt(ordonRoot: string | undefined, cwd: string): OrdonLanguage {
	return memberLanguageOf(ordonRoot ?? join(cwd, ".pi", "ordon"));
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
 * Locate the `@earendil-works/pi-coding-agent` ESM entry belonging to the currently running host `pi` process.
 *
 * When `ordon` runs from a local checkout (`pi -e .`) or carries an older local `node_modules/@earendil-works/pi-coding-agent`
 * devDependency, Node's default ESM resolution from `src/rack/rack.ts` hits the package-local copy instead of the host `pi` SDK,
 * causing built-in providers added in newer Pi versions (e.g. `google-ai-ultra`) to exist in Boss but vanish in member racks.
 */
export function resolveHostCodingAgentEntry(
	entryScript: string | undefined = process.argv[1],
	baseEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const explicit = baseEnv.PI_ORDON_HOST_SDK?.trim();
	if (explicit) return explicit;
	if (!entryScript) return undefined;
	let realEntry: string;
	try {
		realEntry = realpathSync(entryScript);
	} catch {
		return undefined;
	}
	// 1. Walk up from the host CLI script (covers global/monorepo/managed `pi` installs where argv[1] lives inside `@earendil-works/pi-coding-agent`).
	let dir = dirname(realEntry);
	for (let depth = 0; depth < 8; depth += 1) {
		const pkgPath = join(dir, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
					name?: unknown;
					main?: unknown;
					exports?: Record<string, unknown> | string;
				};
				if (pkg.name === "@earendil-works/pi-coding-agent") {
					const dot = typeof pkg.exports === "string"
						? pkg.exports
						: pkg.exports && typeof pkg.exports === "object"
							? pkg.exports["."]
							: undefined;
					const rel = typeof dot === "string"
						? dot
						: dot && typeof dot === "object" && typeof (dot as { import?: unknown }).import === "string"
							? (dot as { import: string }).import
							: typeof pkg.main === "string"
								? pkg.main
								: "./dist/index.js";
					const candidate = resolve(dir, rel);
					if (existsSync(candidate)) return pathToFileURL(candidate).href;
				}
			} catch {
				// Ignore unreadable/malformed package.json and continue walking up.
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	// 2. Fallback: if the host CLI is a wrapper script importing `@earendil-works/pi-coding-agent`, resolve from that script's location.
	try {
		const resolved = createRequire(realEntry).resolve("@earendil-works/pi-coding-agent");
		if (existsSync(resolved)) return pathToFileURL(resolved).href;
	} catch {
		// Not running inside a host that exposes `@earendil-works/pi-coding-agent` (e.g. unit test runner).
	}
	return undefined;
}

/**
 * Build the environment variables for the rack child process:
 * The Pi SDK's codemode module defaults to a global `DEFAULT_MAX_CODEMODE_WORKERS = 2` (queueing times out after 60s),
 * but a single rack process hosts `rackSize` (6 by default) members; when `PI_CODEMODE_MAX_WORKERS` is not explicitly configured,
 * automatically pass through `max(2, rackSize)` so concurrent slow scripts in one rack do not starve each other.
 */
const RACK_SPAWN_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROTECTED_SPAWN_ENV_KEYS = new Set(["PI_ORDON_IN_RACK", "PI_ORDON_HOST_SDK"]);

export function rackSpawnEnv(
	rackSize: number,
	baseEnv: NodeJS.ProcessEnv = process.env,
	entryScript: string | undefined = process.argv[1],
	options: { allowBili?: boolean; rackEnv?: Record<string, string | null> } = {},
): NodeJS.ProcessEnv {
	const existing = baseEnv.PI_CODEMODE_MAX_WORKERS;
	const parsed = existing !== undefined ? Number(existing) : Number.NaN;
	// Bound auto-derived codemode QuickJS workers to [2, 6] per rack so dense 20-24 member racks do not spawn 24 worker threads.
	const workers = Number.isInteger(parsed) && parsed > 0
		? parsed
		: Math.min(6, Math.max(2, Math.floor(Number.isFinite(rackSize) ? rackSize : 6)));
	const hostSdk = resolveHostCodingAgentEntry(entryScript, baseEnv);
	const hasProxyEnv = Boolean(
		baseEnv.HTTP_PROXY?.trim() ||
		baseEnv.http_proxy?.trim() ||
		baseEnv.HTTPS_PROXY?.trim() ||
		baseEnv.https_proxy?.trim(),
	);
	const enableNodeEnvProxy = hasProxyEnv && baseEnv.NODE_USE_ENV_PROXY === undefined;
	const normalizedNoProxy = hasProxyEnv
		? (() => {
				const raw = baseEnv.no_proxy?.trim() || baseEnv.NO_PROXY?.trim() || "";
				const parts = raw ? raw.split(",").map((p) => p.trim()).filter(Boolean) : [];
				const lower = new Set(parts.map((p) => p.toLowerCase()));
				for (const host of ["127.0.0.1", "localhost", "::1"]) {
					if (!lower.has(host)) parts.push(host);
				}
				return parts.join(",");
			})()
		: undefined;
	const env: NodeJS.ProcessEnv = sanitizedGitEnv(baseEnv, {
		PI_CODEMODE_MAX_WORKERS: String(workers),
		// Headless rack children have no TTY: disable interactive git editors and credential prompts so commands like
		// `git rebase --continue` never launch vim/nano and hang until the idle timeout (command-local env prefixes still override).
		GIT_EDITOR: "true",
		GIT_SEQUENCE_EDITOR: "true",
		GIT_TERMINAL_PROMPT: "0",
		// Fallback for Node 24+ native fetch when HTTP(S)_PROXY is set (complementing Pi's configureHttpDispatcher in rack.ts).
		...(enableNodeEnvProxy ? { NODE_USE_ENV_PROXY: "1" } : {}),
		// Undici's EnvHttpProxyAgent does not expand Clash-style `127.*` wildcards; ensure explicit loopback entries bypass the proxy.
		...(normalizedNoProxy !== undefined ? { NO_PROXY: normalizedNoProxy, no_proxy: normalizedNoProxy } : {}),
	});
	if (options.rackEnv) {
		for (const [key, value] of Object.entries(options.rackEnv)) {
			if (!RACK_SPAWN_ENV_KEY_RE.test(key) || PROTECTED_SPAWN_ENV_KEYS.has(key)) continue;
			if (value === null) {
				delete env[key];
			} else if (typeof value === "string" && !value.includes("\0")) {
				env[key] = value;
			}
		}
	}
	// Protected kernel invariants are enforced AFTER user `rack.env` overrides:
	// prevent the rack child from recursively loading ordon itself and keep the host SDK entry version-aligned.
	env.PI_ORDON_IN_RACK = "1";
	if (hostSdk) env.PI_ORDON_HOST_SDK = hostSdk;
	if (options.allowBili === false) {
		// Isolate non-bili racks (e.g. explorer or memberCompaction.bili=false) at the OS-process boundary:
		// strip inherited bili proxy/rewrite env vars from the Boss process and arm bili's native kill switches
		// so globalThis.fetch / globalThis.WebSocket can never be intercepted into wire-mode compression.
		delete env.BILLION_CONTEXT_PROXY;
		delete env.BILLION_CONTEXT_ATTACH;
		delete env.BILI_PROVIDER_REWRITES;
		env.BILLION_CONTEXT_PLUGIN = "0";
		env.BILI_NATIVE_PI = "0";
	}
	return env;
}

/** The request failed before dispatch. Only this failure is safe to replay without a delivery id. */
export class RackNotSentError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "RackNotSentError";
	}
}

/** A `[ORDON ACTIVE]` block plus the host's monotonic one-shot `reanchorSeq` marker (ignored by older racks). */
type SequencedContext = MemberContextBlock & { reanchorSeq?: number };

export class RackProcess {
	readonly name: string;
	private child: ChildProcess | undefined;
	private buffer = "";
	private seq = 0;
	/**
	 * Resolved when the child's stdin pipe drains; frames wait here while the pipe is full, so a burst of large frames
	 * (a big prompt, a large `member_rpc` reply) is paced by the child's reading speed instead of queueing in this process.
	 */
	private stdinGate?: Promise<void>;
	/**
	 * Frames waiting for the gate to open, oldest first.
	 *
	 * `isLive` is re-checked right before the write: an entry whose RPC already timed out (or a reply whose generation is gone) must
	 * never reach the child afterwards, or the member would run a prompt nobody waits for while the caller already saw a timeout.
	 */
	private stdinBacklog: {
		line: string;
		onError: (error: Error) => void;
		isLive: () => boolean;
	}[] = [];
	private stdinBacklogChars = 0;
	/**
	 * Set when this generation was closed for a protocol violation: the exit handler then reports this reason (and the
	 * violation's own crash log) instead of the bare `exited (signal=SIGKILL)` an intentional kill would produce.
	 */
	private protocolViolation?: string;
	private pending = new Map<string, Pending>();
	/** Member → session file (must survive a cross-process relaunch). */
	private sessions = new Map<string, string>();
	/** Member → why its recorded session file is unusable (the foreground marked it unavailable; the rack must refuse to start it). */
	private sessionUnavailable = new Map<string, string>();
	/** Member → role name (decides the tool set; rebuilt as-is after a relaunch). */
	private roles = new Map<string, string>();
	/** Member → role system prompt (if any). */
	private prompts = new Map<string, string>();
	/** Member → codename / direct superior (the report signature and the default recipient). */
	private codenames = new Map<string, string>();
	private ups = new Map<string, string>();
	/** Member → department (empty string = boss direct); carried out by the report frame so the handover can persist it. */
	private departments = new Map<string, string>();
	private parentDepartments = new Map<string, string>();
	/** Member → model and thinking level config (overrides the Pi default). */
	private models = new Map<string, string>();
	private thinkingLevels = new Map<string, ThinkingLevel>();
	/** Member → enabled Pi skill allowlist (`[]` = all disabled; `["*"]` = all loaded skills). */
	private skills = new Map<string, string[]>();
	/** Member → generation (report H3): re-hiring the same name makes a new person, and the rack drops the old session accordingly. */
	private generations = new Map<string, number>();
	/** Member → working directory (defaults to the pool's cwd). Points at a temporary worktree during parallel write tasks. */
	private dirs = new Map<string, MemberDirectory>();
	/** Member → latest `[ORDON ACTIVE]` dynamic status block. */
	private contexts = new Map<string, SequencedContext | null>();
	/** Member → read-only analysis guard for the current task (passed through spawn/rebind so a child-process relaunch does not lose it). */
	private readOnlyTasks = new Map<string, boolean>();
	/** Member → declared `writeScope` patterns for the current task (passed through spawn/rebind so a child-process relaunch does not lose it). */
	private writeScopes = new Map<string, WriteScopeEntry[]>();
	/** Members already spawned in this child process (void once the process dies). */
	private spawned = new Set<string>();
	/** Members currently being spawned, so concurrent calls do not spawn twice. */
	private spawning = new Map<string, Promise<void>>();
	/** Members assigned to this process (including those not spawned yet), used for capacity planning. */
	private assigned = new Set<string>();
	/** Member → the old session being dropped (`spawnMember()` waits for it first). */
	private dropping = new Map<string, Promise<unknown>>();
	/** Member → cross-role history distillation request to run on the next cold spawn. */
	private pendingDistill = new Map<string, RoleDistillSpec>();
	/** Members currently inside an active agent turn (`agent_start` / `member_rpc` .. `agent_end` / `settled` / `waiting`). */
	private busyMembers = new Set<string>();
	/** Waiters parked until a member's active turn finishes before issuing short-deadline lifecycle RPCs (`setDir`/`rebind`). */
	private idleWaiters = new Map<string, Set<{ resolve: () => void; refresh: () => void }>>();

	private markMemberIdle(member: string): void {
		this.busyMembers.delete(member);
		const waiters = this.idleWaiters.get(member);
		if (!waiters) return;
		this.idleWaiters.delete(member);
		for (const waiter of waiters) waiter.resolve();
	}

	private clearAllBusyMembers(): void {
		this.busyMembers.clear();
		for (const waiters of this.idleWaiters.values()) {
			for (const waiter of waiters) waiter.resolve();
		}
		this.idleWaiters.clear();
	}

	private refreshMemberIdleWaiters(member: string): void {
		const waiters = this.idleWaiters.get(member);
		if (!waiters) return;
		for (const waiter of waiters) waiter.refresh();
	}

	private noteMemberEventForIdle(member: string, event: RackEvent): void {
		if (!member) return;
		if (event.kind === "agent_start" || event.kind === "tool_start" || event.kind === "request_start") {
			this.busyMembers.add(member);
		}
		if (ACTIVITY_EVENTS.has(event.kind)) {
			this.refreshMemberIdleWaiters(member);
		}
		if (event.kind === "agent_end" || event.kind === "settled" || event.kind === "waiting") {
			this.markMemberIdle(member);
		}
	}

	/**
	 * Wait on the host side while `member` is actively executing an in-flight turn (e.g. a long `talk` bash loop or
	 * the remainder of a manager's `worktree init` turn) before sending a short-deadline lifecycle RPC (`cwd`/`rebind`)
	 * whose child handler blocks at `session.waitForIdle()`. Refreshes its inactivity timer on every activity event so
	 * healthy multi-minute turns never trip the 30s `setDir(cwd)` timeout and trigger a cascading rack kill.
	 */
	private waitForMemberIdle(
		member: string,
		inactivityMs = SET_DIR_IDLE_WAIT_INACTIVITY_MS,
		maxMs = PROMPT_RESULT_TIMEOUT_MS,
	): Promise<void> {
		if (!this.busyMembers.has(member) || !this.spawned.has(member) || !this.isUp) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			let settled = false;
			let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
			let maxTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				if (inactivityTimer) clearTimeout(inactivityTimer);
				if (maxTimer) clearTimeout(maxTimer);
				const set = this.idleWaiters.get(member);
				if (set) {
					set.delete(entry);
					if (set.size === 0) this.idleWaiters.delete(member);
				}
				resolve();
			};
			const armInactivity = (): void => {
				if (inactivityTimer) clearTimeout(inactivityTimer);
				inactivityTimer = setTimeout(finish, inactivityMs);
				inactivityTimer.unref?.();
			};
			const entry = { resolve: finish, refresh: armInactivity };
			let set = this.idleWaiters.get(member);
			if (!set) {
				set = new Set();
				this.idleWaiters.set(member, set);
			}
			set.add(entry);
			armInactivity();
			maxTimer = setTimeout(finish, maxMs);
			maxTimer.unref?.();
		});
	}

	setPendingRoleDistill(member: string, distill: RoleDistillSpec | undefined): void {
		if (distill) this.pendingDistill.set(member, distill);
		else this.pendingDistill.delete(member);
	}

	/** A started session must confirm the rebuild before later relaunches reuse the new directory. */
	async setDir(member: string, dir: string | undefined, worktreeLock?: string): Promise<void> {
		const spawning = this.spawning.get(member);
		if (spawning) await spawning;
		if (this.spawned.has(member)) {
			await this.waitForMemberIdle(member);
		}
		const want = { cwd: dir ?? this.cwd, worktreeLock };
		// Register the wanted directory **before** sending the frame: a `setDir(cwd)` timeout leaves the child possibly already moved into (and
		// holding the checkout lock of) the new directory, so the registration must survive the rejection to keep that ghost lock traceable and releasable.
		if (dir) this.dirs.set(member, want);
		else this.dirs.delete(member);
		if (this.spawned.has(member)) {
			await this.send(this.spawnFrame(member, "cwd", want), SET_DIR_TIMEOUT_MS, "setDir(cwd)");
		}
	}

	/** Lazily leave the isolation directory: release only the isolated session and checkout lock, no eager cold start in the main directory (the next assignment creates by target directory). */
	async releaseDir(member: string, timeoutMs = RELEASE_DIR_TIMEOUT_MS): Promise<void> {
		const spawning = this.spawning.get(member);
		if (spawning) await spawning;
		if (this.spawned.has(member) && this.dirs.has(member)) {
			await this.send({ type: "release-dir", name: member }, timeoutMs);
			this.spawned.delete(member);
		}
		this.markMemberIdle(member);
		this.dirs.delete(member);
	}

	async updateBinding(member: string, roleDistill?: RoleDistillSpec): Promise<boolean> {
		const spawning = this.spawning.get(member);
		if (spawning) await spawning;
		if (!this.spawned.has(member)) return false;
		await this.waitForMemberIdle(member);
		if (!this.spawned.has(member)) return false;
		const timeoutMs = roleDistill ? Math.max(UPDATE_BINDING_TIMEOUT_MS, 105_000) : UPDATE_BINDING_TIMEOUT_MS;
		await this.send(this.spawnFrame(member, "rebind", undefined, roleDistill), timeoutMs, "updateBinding(rebind)");
		this.pendingDistill.delete(member);
		return true;
	}

	/**
	 * Probe whether the member's live session can take a binding change right now.
	 *
	 * - `rebind` rebuilds the session in place (Pi waits for `isIdle`, and `spawnSession` carries over `wait`, `inflight` and pending steers), so
	 *   it is safe whenever no turn/compaction/stream/preflight is active — including the wait_timeout/inflight window.
	 * - `migrate` disposes the old session (`dropSession` → `dispose` → `abortMember`), so it additionally requires no wait, no inflight task and
	 *   no pending steer (the same busy set as `release-dir`); otherwise a waiting timeout + inflight window would abort the task.
	 */
	async memberBindingReadiness(member: string): Promise<{ rebind: boolean; migrate: boolean }> {
		if (!this.isUp || !this.spawned.has(member)) return { rebind: true, migrate: true };
		if (!this.child) return { rebind: true, migrate: true };
		try {
			const data = await this.sendIfUp({ type: "status", name: member }, 10_000);
			if (typeof data.canRebind === "boolean" && typeof data.canMigrate === "boolean") {
				return { rebind: data.canRebind, migrate: data.canMigrate };
			}
			// Fallback for a legacy status payload: derive from the raw busy/inflight fields conservatively.
			const sessionBusy =
				data.busy === true ||
				data.waiting === true ||
				data.streaming === true ||
				data.compacting === true ||
				data.preparing === true;
			const inflight = typeof data.inflight === "number" ? data.inflight : 0;
			const pendingSteers = typeof data.pendingSteers === "number" ? data.pendingSteers : 0;
			return {
				rebind: !sessionBusy,
				migrate: !sessionBusy && data.waiting !== true && inflight === 0 && pendingSteers === 0,
			};
		} catch (error) {
			// An unknown session has no live turn to protect; any other probe failure stays conservative and defers the change.
			const idle = /unknown session/i.test((error as Error).message);
			return { rebind: idle, migrate: idle };
		}
	}

	/** Whether the member already has a live session in the currently running rack (used for silent delivery without a cold start). */
	hasMember(member: string): boolean {
		return this.isUp && this.spawned.has(member);
	}
	private listeners: Array<(session: string, event: RackEvent) => void> = [];
	private crashListeners: Array<(reason: string, members: string[]) => void> = [];
	private recoverListeners: Array<(member: string) => void> = [];
	/** Set on an explicit shutdown: an exit then is not a crash and is not relaunched. */
	private disposed = false;
	/** This generation of the process has exited and the session is not reattached yet: report "not online" meanwhile. */
	private dead = false;
	/** Members alive before the crash that must be reattached after the relaunch; the upper layer is told "back online" once reattachment succeeds. */
	private pendingRecover = new Set<string>();
	/**
	 * The child generation whose crash has already been reported on its behalf (R-02).
	 *
	 * Internal suicide (`reportCrashBeforeDeath`) reports once before SIGKILL, and when node dispatches exit the handler
	 * must not report again. It is cleared right after reporting, so it only blocks "the same crash of the same process generation"
	 * and never permanently silences a real crash that follows.
	 */
	private announced: ChildProcess | undefined;
	/** Consecutive relaunch failures (R-01): 0 means the previous generation lived long enough, or it never crashed. */
	private respawnFailures = 0;
	/** When this generation was launched, used to tell whether the last relaunch actually survived. */
	private spawnedAt: number | undefined;
	/** Queued relaunch timer; must be cleared on dispose/giving up, or it keeps relaunching after shutdown. */
	private respawnTimer: NodeJS.Timeout | undefined;
	/** stderr tail captured at the last child-process crash (attached as the root cause when relaunch attempts run out). */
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
	/** Node binary for the child process (its own by default; tests may swap in a distribution build for comparison). */
	private readonly execPath: string;
	/**
	 * Child entry override (auto-selected as `rack.ts` / `rack.js` by default). For unit-test fixtures only:
	 * a branch like "the compiled build hits an ordinary error" needs an entry that is an existing process without depending on a real rack run.
	 */
	private readonly entryOverride: string | undefined;
	/** Real path of `.pi/ordon` (issued by the pool; the member side reads its ledger through get_task). */
	private readonly ordonRoot: string | undefined;
	/** The pool's actual sessions root (it may be custom); handed to the child for its session-file guard. */
	private readonly sessionsDir: string | undefined;
	/** Language of human-visible text (spawn frames and warnings are read by humans): follows the task's on-disk config, en when unreadable. */
	private get lang(): OrdonLanguage {
		return langAt(this.ordonRoot, this.cwd);
	}

	/** Concurrent member capacity this rack is designed for, used to pass `PI_CODEMODE_MAX_WORKERS` proportionally. */
	private readonly rackSize: number;
	/** Process-level bili isolation lane: `false` keeps billion-context completely out of this OS process (preventing global fetch/WebSocket wire-mode hijacking). */
	readonly allowBili: boolean;
	/** Process-level role tier: keeps sitting managers out of worker racks so worker OOM / frame-cap / release-dir kills never take down manager orchestration. */
	readonly roleTier: RackRoleTier;
	/** Context compaction config for member sessions. */
	private memberCompaction: MemberCompactionSpec | undefined;
	/** Allowlist of global Pi extensions/packages permitted in headless member sessions. */
	private memberExtensions: string[] | undefined;
	/** User-configured rack environment overrides (takes effect on the next spawn/respawn). */
	private rackEnv: Record<string, string | null> | undefined;
	/** Adaptive stream mode (`"all"` for small teams, `"focused"` when many members run concurrently). */
	private streamMode: "all" | "focused" = "all";
	private streamWatched = new Set<string>();
	/** Last stream state confirmed applied by the current child (`undefined` until synced after failure). */
	private appliedStreamKey: string | undefined = "all|";
	private inFlightStreamKey: string | undefined;
	private streamSyncSeq = 0;
	private lastAppliedStreamSeq = 0;

	private desiredStreamKey(): string {
		const watched = this.streamMode === "focused" ? [...this.streamWatched].sort() : [];
		return `${this.streamMode}|${watched.join("\u0000")}`;
	}

	/** Push desired stream mode to the live child only when not yet applied or already in flight; retries cleanly after failure/respawn. */
	private syncStreamMode(): void {
		const desiredKey = this.desiredStreamKey();
		if (this.inFlightStreamKey === desiredKey) return;
		if (this.inFlightStreamKey === undefined && this.appliedStreamKey === desiredKey) return;
		if (!this.isUp) return;
		const owner = this.child;
		const seq = ++this.streamSyncSeq;
		const mode = this.streamMode;
		const watched = mode === "focused" ? [...this.streamWatched].sort() : [];
		this.inFlightStreamKey = desiredKey;
		void this.dispatch({ type: "set-stream-mode", mode, watched }, 10_000, "set-stream-mode")
			.then(() => {
				if (this.child !== owner) return;
				if (seq > this.lastAppliedStreamSeq) {
					this.lastAppliedStreamSeq = seq;
					this.appliedStreamKey = desiredKey;
				}
				if (this.streamSyncSeq === seq || this.inFlightStreamKey === desiredKey) {
					this.inFlightStreamKey = undefined;
				}
				if (this.desiredStreamKey() !== this.appliedStreamKey) {
					this.syncStreamMode();
				}
			})
			.catch(() => {
				if (this.child !== owner) return;
				if (this.inFlightStreamKey === desiredKey) {
					this.inFlightStreamKey = undefined;
				}
			});
	}

	/** Update this rack's desired streaming mode; deduplicates against confirmed applied state and retries on failure/respawn. */
	setStreamMode(mode: "all" | "focused", watched: readonly string[]): void {
		const nextWatched = mode === "focused" ? [...new Set(watched)].sort() : [];
		this.streamMode = mode;
		this.streamWatched = new Set(nextWatched);
		this.syncStreamMode();
	}

	/** Hot-update runtime session-level config (delivered to the rack child process on the next spawn/rebind frame). */
	updateRuntimeSettings(next: {
		codemode?: boolean;
		readonlySandbox?: boolean;
		memberCompaction?: MemberCompactionSpec;
		memberExtensions?: string[];
		rackEnv?: Record<string, string | null>;
	}): void {
		if (typeof next.codemode === "boolean") this.codemode = next.codemode;
		if (typeof next.readonlySandbox === "boolean") this.readonlySandbox = next.readonlySandbox;
		if (next.memberCompaction !== undefined) {
			this.memberCompaction = this.allowBili ? { ...next.memberCompaction } : { ...next.memberCompaction, bili: false };
		}
		if ("memberExtensions" in next) {
			this.memberExtensions = next.memberExtensions ? [...next.memberExtensions] : undefined;
		}
		if ("rackEnv" in next) {
			this.rackEnv = next.rackEnv ? { ...next.rackEnv } : undefined;
		}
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
		ordonRoot?: string,
		readonlySandbox = true,
		options: { execPath?: string; entry?: string; rackSize?: number; memberCompaction?: MemberCompactionSpec; memberExtensions?: string[]; sessionsDir?: string; allowBili?: boolean; roleTier?: RackRoleTier; rackEnv?: Record<string, string | null> } = {},
	) {
		this.name = name;
		this.cwd = cwd;
		this.codemode = codemode;
		this.ordonRoot = ordonRoot;
		this.readonlySandbox = readonlySandbox;
		this.execPath = options.execPath ?? process.execPath;
		this.entryOverride = options.entry;
		this.rackSize = options.rackSize ?? 6;
		this.sessionsDir = options.sessionsDir;
		this.allowBili = options.allowBili ?? (options.memberCompaction?.bili !== false);
		this.roleTier = options.roleTier ?? "worker";
		this.memberCompaction = this.allowBili
			? options.memberCompaction
			: { ...options.memberCompaction, bili: false };
		this.memberExtensions = options.memberExtensions ? [...options.memberExtensions] : undefined;
		this.rackEnv = options.rackEnv ? { ...options.rackEnv } : undefined;
	}

	onEvent(listener: (session: string, event: RackEvent) => void): void {
		this.listeners.push(listener);
	}

	private rpcHandler?: (session: string, request: MemberRpcPayload) => Promise<MemberRpcReply>;

	/** Register the member-side synchronous RPC handlers (rack → host → rack, paired in both directions). */
	onMemberRpc(handler: (session: string, request: MemberRpcPayload) => Promise<MemberRpcReply>): void {
		this.rpcHandler = handler;
	}

	/**
	 * Which child each in-flight `member_rpc` request came from.
	 *
	 * A handler can resolve after its generation died: the reply then belongs to a process that no longer exists, and a bare `this.child`
	 * would address its replacement, whose rack would read the frame as the result of one of its own requests (cross-generation result
	 * mix-up). The owner is captured at ingest, i.e. when the request really came in.
	 */
	private readonly rpcOwners = new Map<string, ChildProcess>();
	/** Whether the "stale reply dropped" warning was already logged for this generation (one entry, not one per dropped reply). */
	private staleReplyWarned = false;

	replyMemberRpc(
		rpcId: string,
		reply: MemberRpcReply,
		owner: ChildProcess | undefined,
	): boolean {
		// The reply belongs to the generation that asked: writing it into a replacement would hand a request of the new process an answer
		// that was never meant for it. Dropped loudly (one crash-log entry per generation) instead of failing silently.
		if (!owner || this.child !== owner || !this.isUp || !owner.stdin) {
			this.rpcOwners.delete(rpcId);
			this.warnStaleMemberRpcReply(rpcId, owner);
			return false;
		}
		this.rpcOwners.delete(rpcId);
		const line = `${JSON.stringify({
			type: "member_rpc_reply",
			rpcId,
			ok: reply.ok,
			text: reply.text,
			...(reply.details ? { details: reply.details } : {}),
		})}\n`;
		// Same backpressure as `dispatch`: a reply carries tool output and can be large, so it queues behind a full pipe too.
		// A dead pipe is left to the refusal above and the child's stdin `error` handler; the boolean only means "handed over".
		const refused = this.sendStdinLine(
			line,
			() => undefined,
			() => this.child === owner && this.isUp,
		);
		// Only `false` means "the reply was not handed over": either the bounded backlog is full or the generation died meanwhile.
		return refused === undefined;
	}

	/** Report that a reply was dropped because its generation is gone, so the loss is diagnosable instead of silent. */
	private warnStaleMemberRpcReply(
		rpcId: string,
		owner: ChildProcess | undefined,
	): void {
		if (this.staleReplyWarned) return;
		this.staleReplyWarned = true;
		appendCrashLog({
			source: "rack-stale-reply",
			cwd: this.cwd,
			rack: this.name,
			members: [...this.assigned],
			summary: `rack ${this.name} dropped member_rpc reply ${rpcId}: ${owner ? "its process generation is gone" : "no owning generation was recorded"}`,
		});
	}

	/** Subscribe to "member back online" (replay the spawn success after a relaunch). */
	onRecover(listener: (member: string) => void): void {
		this.recoverListeners.push(listener);
	}

	/** Subscribe to "this process is gone": before relaunching, let the upper layer mark members dead and re-dispatch unfinished work. */
	onCrash(listener: (reason: string, members: string[]) => void): void {
		this.crashListeners.push(listener);
	}

	private fireCrash(reason: string, members = [...this.assigned]): void {
		for (const listener of this.crashListeners) listener(reason, members);
	}

	get isUp(): boolean {
		return !this.disposed && this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
	}

	/** Process online and session reattached (ready to work immediately). */
	get isReady(): boolean {
		return this.isUp && !this.dead && this.spawned.size > 0;
	}

	get sessionNames(): string[] {
		return [...this.sessions.keys()];
	}

	get spawnedNames(): string[] {
		return [...this.spawned];
	}

	get assignedNames(): string[] {
		return [...this.assigned];
	}

	/** Number of live or currently-spawning sessions inside the running child process. */
	get liveMemberCount(): number {
		return this.spawned.size + this.spawning.size;
	}

	/** Whether `member` has a live session, an in-flight spawn/drop, or a pending crash-recovery replay in this process. */
	hasActiveOrPendingSession(member: string): boolean {
		return (
			this.spawned.has(member) ||
			this.spawning.has(member) ||
			this.dropping.has(member) ||
			this.pendingRecover.has(member) ||
			this.busyMembers.has(member)
		);
	}

	get memberCount(): number {
		return this.assigned.size;
	}

	isMemberBusy(member: string): boolean {
		return this.busyMembers.has(member);
	}

	assign(member: string): void {
		this.assigned.add(member);
	}

	unassign(member: string): void {
		this.assigned.delete(member);
		this.sessions.delete(member);
		this.sessionUnavailable.delete(member);
		this.spawned.delete(member);
		this.markMemberIdle(member);
		this.contexts.delete(member);
		this.readOnlyTasks.delete(member);
		this.writeScopes.delete(member);
		this.pendingDistill.delete(member);
		// The person is no longer in this rack; do not reconnect their session after a respawn.
		this.pendingRecover.delete(member);
		if (this.streamWatched.delete(member) && this.streamMode === "focused") {
			this.syncStreamMode();
		}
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
		// A source run uses rack.ts; after being compiled by tsc (unit tests / manual checks / `pnpm build`) it is rack.js.
		const dir = import.meta.dirname;
		const source = rackRuntime.isSourceEntry(dir);
		let entry: string;
		if (this.entryOverride) {
			this.sourceEntry = source;
			entry = this.entryOverride;
		} else if (source && !rackRuntime.typescriptSupported()) {
			// When Pi loaded `src/index.ts` on a non-Amaro Node build (e.g. Debian/Ubuntu), prefer a prebuilt
			// `dist/rack/rack.js` produced by `pnpm build` before failing with ERR_NO_TYPESCRIPT.
			const distFallback = rackRuntime.distEntry(dir);
			if (distFallback) {
				this.sourceEntry = false;
				entry = distFallback;
			} else {
				this.sourceEntry = true;
				this.environmentFailure = typeScriptEnvironmentHint(ENV_HINT_BUILD, this.lang);
				throw new Error(hintCannotStart(this.name, this.environmentFailure, this.lang));
			}
		} else {
			this.sourceEntry = source;
			entry = source ? join(dir, "rack.ts") : join(dir, "rack.js");
		}
		// A new generation starts with an empty inbound buffer: no partial frame left over from a dead process may be glued onto its first reply.
		this.buffer = "";
		const spawnArgs = entry.endsWith(".ts")
			? ["--experimental-strip-types", "--no-warnings", entry]
			: ["--no-warnings", entry];
		const child = spawn(this.execPath, spawnArgs, {
			cwd: this.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: rackSpawnEnv(this.rackSize, process.env, process.argv[1], {
				allowBili: this.allowBili,
				...(this.rackEnv ? { rackEnv: this.rackEnv } : {}),
			}),
			// On POSIX make each rack its own process-group leader, so a stuck rack can be reaped as a whole tree by negative PID,
			// preventing a wedged grandchild bash inside a worktree from becoming an orphan that keeps occupying the directory or a lock.
			...(process.platform !== "win32" ? { detached: true } : {}),
		});
		this.child = child;
		this.dead = false;
		this.spawnedAt = Date.now();
		// A new generation brings a new stdin pipe: the previous one's gate and the frames waiting on it belong to a dead process.
		this.resetStdinBacklog();
		this.resetRpcOwners();
		// A freshly spawned rack always starts in `"all"` mode; mark applied as `"all|"` and converge if focused.
		this.appliedStreamKey = "all|";
		this.inFlightStreamKey = undefined;
		this.lastAppliedStreamSeq = this.streamSyncSeq;
		this.syncStreamMode();
		let stderrTail = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (this.child !== child) return;
			this.ingest(chunk);
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			if (this.child !== child) return;
			if (process.env.PI_ORDON_DEBUG) process.stderr.write(chunk);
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
			this.destroyChildStreams(child);
			// Only the exit of "the current" process triggers cleanup; otherwise a freshly respawned process would be hit by mistake.
			if (this.child !== child) return;
			if (this.disposed) return;
			// This generation is dead, but grandchildren in the group (bash started by the rack) may still be alive and writing the same worktree:
			// settle with one extra group kill (negative PID) to reap the orphans too; the call is a no-op when the group is already empty.
			this.killChildTree(child);
			this.child = undefined;
			this.resetStdinBacklog();
			this.resetRpcOwners();
			// A protocol violation closed this generation on purpose and already logged it: report that reason once instead of a bare SIGKILL.
			const violation = this.protocolViolation;
			this.protocolViolation = undefined;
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
			const summary =
				violation ??
				(unsupported
					? hintCannotStart(this.name, this.environmentFailure ?? "", this.lang)
					: headline
						? `${baseReason}: ${headline}`
						: baseReason);
			// The spawn-failure crash log's error handler already wrote one; reference the same file here instead of writing another.
			// A protocol violation wrote its own bounded entry (`rack-protocol-overflow`) earlier, so the intentional kill must not log twice.
			const logFile = spawnError
				? spawnLogFile
			: violation
				? undefined
				: appendCrashLog({ source: "rack-exit", cwd: this.cwd, rack: this.name, members: affected, exitCode: code, signal, summary, detail: stderrTail || undefined });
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

	/** Directory this member was spawned with in this process (the pool's cwd when never spawned). */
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
	waitDropping(name: string, pending: Promise<unknown>): void {
		this.dropping.set(name, pending);
	}

	/** Drop a stale `waitDropping` registration once the caller already awaited and verified it (a later retry must not re-consume an old failure). */
	clearDropping(name: string): void {
		this.dropping.delete(name);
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

	/** Cache the member's latest dynamic status block; push to the rack immediately when the member is already spawned in this process and the process is alive. */
	async pushContext(name: string, context: SequencedContext | null): Promise<void> {
		this.contexts.set(name, context);
		if (!this.isUp || !this.spawned.has(name)) return;
		await this.send({ type: "context", name, context }, 15_000);
	}

	/** Sync the read-only analysis guard of the member's current task; push immediately when the process is alive and the member spawned. */
	async pushTaskReadOnly(name: string, readOnly: boolean): Promise<void> {
		if (readOnly) this.readOnlyTasks.set(name, true);
		else this.readOnlyTasks.delete(name);
		if (!this.isUp || !this.spawned.has(name)) return;
		await this.send({ type: "task-mode", name, readOnly }, 15_000);
	}

	/** Sync the declared `writeScope` guard of the member's current task; push immediately when the process is alive and the member spawned. */
	async pushWriteScope(name: string, writeScope: readonly WriteScopeEntry[] | undefined): Promise<void> {
		const cleaned = writeScope?.length ? [...writeScope] : undefined;
		const prev = this.writeScopes.get(name);
		const same =
			(cleaned === undefined && prev === undefined) ||
			(cleaned !== undefined && prev !== undefined && JSON.stringify(cleaned) === JSON.stringify(prev));
		if (cleaned) this.writeScopes.set(name, cleaned);
		else this.writeScopes.delete(name);
		if (same || !this.isUp || !this.spawned.has(name)) return;
		await this.send({ type: "task-mode", name, writeScope: cleaned ?? null }, 15_000);
	}

	/** Spawn a member in this process (idempotent: concurrent calls share one promise). */
	spawnMember(name: string): Promise<void> {
		const inflight = this.spawning.get(name);
		if (inflight) return inflight;
		// Wait for the old session's dispose to land: otherwise spawn and dispose contend for the same name,
		// producing "the new session has no session file" or "the old name written into the new file".
		const dropping = this.dropping.get(name);
		if (dropping) {
			// Remove the registration before recursing: the recursion looks up `spawning` again, and leaving it would make two promises await each other.
			this.dropping.delete(name);
			const next = dropping.catch(() => undefined).then((disposed) => {
				// Detach itself from `spawning` before the recursive call, or it would receive the very promise it is waiting on.
				this.detachSpawn(name, next);
				// A crash during the drop clears `spawning` synchronously and the crash replay may have already registered a fresh spawn:
				// attach to that registration instead of launching a second spawn round (the frame would be sent twice and could bind
				// another `sessionFile`). `next` was just detached, so this can never be a self-wait.
				const current = this.spawning.get(name);
				if (current) return current;
				// A pool-recorded drop that explicitly failed (a timed-out dispose for a new generation) must never fall through to
				// `#spawnNow` and let the old `spawned` entry resolve as if it were the newcomer's session.
				if (disposed === false) {
					throw new Error(
						`rack ${this.name}: the old session for ${name} could not be disposed, so the same session file would be written by two processes; refusing to spawn a second writer`,
					);
				}
				return this.#spawnNow(name);
			});
			this.spawning.set(name, next);
			// Bookkeeping only: give the cleanup a rejection handler instead of `void next.finally(...)`, whose derived promise would
			// otherwise reject as unhandled whenever the spawn fails.
			void next.then(
				() => this.detachSpawn(name, next),
				() => this.detachSpawn(name, next),
			);
			return next;
		}
		return this.#spawnNow(name);
	}

	/**
	 * Unregister a spawn task, but only while it is still the one registered under that name.
	 *
	 * An old generation's task settles late (crash replay / `failAll()`); an unconditional delete would then wipe the **new**
	 * registration, so the next `spawnMember()` finds nothing, sends a duplicate spawn frame and can bind another `sessionFile`.
	 */
	private detachSpawn(name: string, task: Promise<void>): void {
		if (this.spawning.get(name) === task) this.spawning.delete(name);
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
			...(this.sessionUnavailable.get(name) ? { sessionFileUnavailable: this.sessionUnavailable.get(name) } : {}),
			role: this.roles.get(name) ?? "worker",
			systemPrompt: this.prompts.get(name),
			codename: this.codenames.get(name) ?? name,
			up: this.ups.get(name) ?? "boss",
			department: this.departments.get(name) ?? "",
			parentDepartment: this.parentDepartments.get(name) ?? "",
			generation: this.generations.get(name) ?? 1,
			codemode: this.codemode,
			readonlySandbox: this.readonlySandbox,
			...(this.allowBili
				? (this.memberCompaction ? { memberCompaction: this.memberCompaction } : {})
				: { memberCompaction: { ...this.memberCompaction, bili: false } }),
			...(this.memberExtensions ? { memberExtensions: this.memberExtensions } : {}),
			supportsBashAdmit: true,
			...(this.ordonRoot ? { ordonRoot: this.ordonRoot } : {}),
			// The pool owns the sessions root (`options.sessionsDir` may be custom); the rack validates the session file against the real one instead of
			// deriving `join(ordonRoot, "sessions")` and wrongly refusing a legal custom layout.
			sessionsRoot: this.sessionsDir,
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			skills: this.skills.get(name) ?? [],
			...(this.contexts.has(name) ? { initialContext: this.contexts.get(name) ?? null } : {}),
			// Always carry the flag explicitly (true or false): the rack side keeps its own copy across sessions, and an omitted
			// field on a relaunch would leave a stale read-only guard that blocks the next write task.
			readOnlyTask: this.readOnlyTasks.get(name) === true,
			writeScope: this.writeScopes.get(name) ?? [],
			...(roleDistill ? { roleDistill } : {}),
		};
	}

	/** The half that actually sends the spawn frame (decoupled from "wait for the old session to be dropped", avoiding a promise self-cycle). */
	#spawnNow(name: string): Promise<void> {
		if (this.spawned.has(name)) return Promise.resolve();
		const distill = this.pendingDistill.get(name);
		const timeoutMs = distill ? Math.max(SPAWN_TIMEOUT_MS, 105_000) : SPAWN_TIMEOUT_MS;
		const task = this.send(this.spawnFrame(name, "spawn", undefined, distill), timeoutMs, "spawnMember(spawn)")
			.then(() => {
				this.spawned.add(name);
				this.syncStreamMode();
				if (distill) this.pendingDistill.delete(name);
				if (!this.pendingRecover.delete(name)) return;
				for (const listener of this.recoverListeners) listener(name);
			})
			.finally(() => {
				this.detachSpawn(name, task);
			});
		this.spawning.set(name, task);
		return task;
	}

	/**
	 * Ask the rack to discard a member's session (used on rehiring under the same name, report H3).
	 *
	 * Send dispose only, not shutdown: other members in the same rack keep running.
	 * Clear this process's spawn/session records as well, so the next ensureMember replays on the new session file.
	 *
	 * Returns whether the dispose really landed. A timed-out dispose is **not** a harmless detail: the old process may still hold that session
	 * file and keep writing it while a new binding starts on the same file (verified P1: with `host.ts` swallowing the 10s timeout the pool still
	 * places and spawns, so the old and new processes double-write one session file, the parent chain forks and post-migration answers are lost).
	 * Callers therefore treat `false` as "fail closed" (`unverifiedDrops`) instead of proceeding.
	 */
	async dropSession(name: string): Promise<boolean> {
		if (!this.isUp) return true;
		// Remember "which session file this generation hung on when discarded": dispose is asynchronous, and meanwhile the pool may
		// already have bound the next generation for the same name (`bindSession()`), so a blind delete would wipe the **new** registration too,
		// leaving the next generation without a session file and writing into memory (probe-observed: lin.2.jsonl was never created).
		const dropped = this.sessions.get(name);
		let disposed = false;
		try {
			await this.send({ type: "dispose", name }, 10_000);
			disposed = true;
		} catch {
			disposed = false;
		} finally {
			// Only a confirmed dispose may drop the local records: on timeout the old process may still own this session file, and the next
			// ensure must refuse to bind it elsewhere until a retry actually lands.
			if (disposed) {
				this.spawned.delete(name);
				this.dirs.delete(name);
				this.markMemberIdle(name);
				if (this.sessions.get(name) === dropped) this.sessions.delete(name);
			}
		}
		if (disposed) this.spawned.delete(name);
		// A failed dispose must be remembered by the pool (which retries it in `ensureBoundMember`) rather than silently cleared.
		return disposed;
	}

	/** Re-spawn known sessions after a relaunch (otherwise the process is empty and members cannot pick up work). */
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

	/** Actually launch the process and replay the sessions that were alive before the crash (`ensure()` failures only report a crash so the timer does not throw out). */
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
			// A complete but oversized line is rejected before a single byte of it is parsed.
			if (index > MAX_PROTOCOL_FRAME_CHARS) {
				this.closeForProtocolViolation(
					index,
					this.buffer.slice(0, PROTOCOL_FRAME_DETAIL_CHARS),
				);
				return;
			}
			const line = this.buffer.slice(0, index).trim();
			this.buffer = this.buffer.slice(index + 1);
			if (line) this.handleLine(line);
			index = this.buffer.indexOf("\n");
		}
		// No newline yet: the frame is still growing, so the cap has to hold the pending fragment as well.
		if (this.buffer.length > MAX_PROTOCOL_FRAME_CHARS) {
			this.closeForProtocolViolation(
				this.buffer.length,
				this.buffer.slice(0, PROTOCOL_FRAME_DETAIL_CHARS),
			);
		}
	}

	/**
	 * Close this generation after a protocol violation (an oversized frame, whose frame boundary can no longer be trusted).
	 *
	 * The over-long line is dropped instead of truncated: the rest of it would otherwise be glued onto the next frame and every
	 * later message would be misparsed. In-flight RPCs are rejected with the cause, one crash log names the peer, the limit and the
	 * observed size (with a bounded detail), and the process group is killed so the ordinary exit path reports exactly one crash with
	 * this reason and respawns at the backoff.
	 */
	private closeForProtocolViolation(
		observedChars: number,
		detail: string,
	): void {
		this.buffer = "";
		const reason = hintProtocolFrameCorrupt(
			this.name,
			`a single frame of ${observedChars} chars exceeds the ${MAX_PROTOCOL_FRAME_CHARS}-char limit, so it was rejected and this connection is closed`,
			this.lang,
		);
		const logFile = appendCrashLog({
			source: "rack-protocol-overflow",
			cwd: this.cwd,
			rack: this.name,
			members: [...this.assigned],
			summary: reason,
			detail,
		});
		const summary = logFile
			? hintCrashLogNote(reason, logFile, this.lang)
			: reason;
		this.protocolViolation = summary;
		this.failAll(summary);
		this.killChildTree(this.child);
	}

	/**
	 * Arm the stdin backpressure gate after `write` reported a full pipe.
	 *
	 * `close`/`error` release it as well: a dead pipe must make the next frame fail at once (and reject its pending entry) instead of
	 * parking it here until the RPC timeout. A fake child without event emitters simply never arms the gate.
	 */
	private armStdinGate(stdin: NonNullable<ChildProcess["stdin"]>): void {
		if (typeof stdin.once !== "function" || this.stdinGate !== undefined)
			return;
		const gate = new Promise<void>((resolve) => {
			const release = () => {
				stdin.off("drain", release);
				stdin.off("close", release);
				stdin.off("error", release);
				if (this.stdinGate === gate) this.stdinGate = undefined;
				resolve();
			};
			stdin.once("drain", release);
			stdin.once("close", release);
			stdin.once("error", release);
		});
		this.stdinGate = gate;
		// The queued frames continue in arrival order once the pipe has room again.
		void gate.then(() => this.flushStdinBacklog());
	}

	/** Hand one frame to the child's stdin now, arming the gate when the pipe is full. */
	private writeStdinLineNow(
		line: string,
		onError: (error: Error) => void,
	): void {
		const stdin = this.child?.stdin;
		if (!stdin) {
			onError(new RackNotSentError(`rack ${this.name} is not running`));
			return;
		}
		try {
			if (
				stdin.write(line, (error?: Error | null) => {
					if (error) onError(error);
				}) === false
			)
				this.armStdinGate(stdin);
		} catch (error) {
			onError(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/**
	 * Hand one newline-terminated frame over, through the drain gate.
	 *
	 * Returns an error when the frame could not even be queued: keeping it would grow this process without limit during a saturated
	 * pipe, so the caller rejects its pending entry on the spot instead of letting the caller wait for a frame that will never go out.
	 */
	private sendStdinLine(
		line: string,
		onError: (error: Error) => void,
		isLive: () => boolean,
	): Error | undefined {
		// Reject an over-cap outbound frame before it can enter the pipe: the rack would treat it as a protocol violation and close the
		// whole connection (killing every member session it hosts), whereas refusing it here fails only the caller's request.
		const frameChars = line.endsWith("\n") ? line.length - 1 : line.length;
		if (frameChars > MAX_PROTOCOL_FRAME_CHARS) {
			return new RackNotSentError(
				`rack ${this.name}: outbound frame of ${frameChars} chars exceeds the ${MAX_PROTOCOL_FRAME_CHARS}-char limit, so it was not sent`,
			);
		}
		if (this.stdinGate === undefined && this.stdinBacklog.length === 0) {
			this.writeStdinLineNow(line, onError);
			return undefined;
		}
		if (
			this.stdinBacklog.length >= MAX_STDIN_BACKLOG_FRAMES ||
			this.stdinBacklogChars + line.length > MAX_STDIN_BACKLOG_CHARS
		) {
			return new Error(
				`rack ${this.name}: stdin is still full after ${this.stdinBacklog.length} waiting frames (${this.stdinBacklogChars} chars, limits ${MAX_STDIN_BACKLOG_FRAMES} frames / ${MAX_STDIN_BACKLOG_CHARS} chars), so the frame was not sent`,
			);
		}
		this.stdinBacklog.push({ line, onError, isLive });
		this.stdinBacklogChars += line.length;
		// Invariant: a non-empty backlog always has an armed gate. Keep it true even if a release and this push interleave.
		if (this.stdinGate === undefined) this.flushStdinBacklog();
		return undefined;
	}

	/** Write the waiting frames in arrival order, stopping as soon as the pipe is full again (the next drain continues). */
	private flushStdinBacklog(): void {
		while (this.stdinBacklog.length > 0) {
			const item = this.stdinBacklog.shift();
			if (!item) return;
			this.stdinBacklogChars -= item.line.length;
			// Dropped, not written: its caller already settled and no longer waits for this frame.
			if (!item.isLive()) continue;
			this.writeStdinLineNow(item.line, item.onError);
			if (this.stdinGate !== undefined) return;
		}
	}

	/** Drop waiting frames whose caller gave up (a timeout), so their bytes are not pinned until the pipe drains. */
	private pruneStdinBacklog(): void {
		this.stdinBacklog = this.stdinBacklog.filter((item) => {
			if (item.isLive()) return true;
			this.stdinBacklogChars -= item.line.length;
			return false;
		});
	}

	/** Forget the waiting frames (a new generation has its own pipe, and the old pipe's frames are not ours to write). */
	private resetStdinBacklog(): void {
		this.stdinBacklog = [];
		this.stdinBacklogChars = 0;
		this.stdinGate = undefined;
	}

	/** Drop per-generation request ownership: a new process owns none of the old requests, and its drop warning starts fresh. */
	private resetRpcOwners(): void {
		this.rpcOwners.clear();
		this.staleReplyWarned = false;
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
			this.noteMemberEventForIdle(session, frame.event);
			for (const listener of this.listeners) listener(session, frame.event);
			return;
		}
		if (frame.type === "member_rpc") {
			const rpcId = typeof frame.rpcId === "string" ? frame.rpcId : "";
			const session = String(frame.name ?? "");
			if (!rpcId || !session) return;
			const owner = this.child;
			if (!owner) return;
			if (!isRackEvent(frame.request)) {
				// Never silently drop an unknown member_rpc frame (a newer rack would otherwise stall until its RPC timeout).
				this.rpcOwners.set(rpcId, owner);
				this.replyMemberRpc(
					rpcId,
					{
						ok: false,
						text: "unsupported member_rpc kind",
						details: { unsupported: true },
					},
					owner,
				);
				return;
			}
			const request = frame.request as MemberRpcPayload;
			// A member sending an RPC is executing a live tool call inside an active turn; mark busy and refresh
			// idle waiters so deferred `setDir(cwd)` (e.g. from `worktree init`) waits for the turn to settle.
			// Skip marking busy for `bash_admit` release notifications, which may fire during `agent_settled`,
			// `abortMember`, `release-dir`, or `dispose` cleanup when the member is already idle/detached.
			if (!(request.kind === "bash_admit" && request.action === "release")) {
				this.busyMembers.add(session);
				this.refreshMemberIdleWaiters(session);
			}
			const handler = this.rpcHandler;
			this.rpcOwners.set(rpcId, owner);
			if (!handler) {
				this.replyMemberRpc(
					rpcId,
					{
						ok: false,
						text: "the foreground has not registered a member RPC handler",
						details: { noHandler: true },
					},
					owner,
				);
				return;
			}
			void handler(session, request)
				.then((reply) => {
					this.replyMemberRpc(rpcId, reply, owner);
				})
				.catch((error) => {
					this.replyMemberRpc(rpcId, { ok: false, text: `request execution failed: ${(error as Error).message}` }, owner);
				});
			return;
		}
		if (frame.type === "fatal") {
			// `close` marks a protocol violation the peer detected itself (an oversized inbound frame): it already logged the reason and the
			// connection is over, so this generation is stopped here. Recording the reason first makes the ordinary exit path report it (and
			// skip a second crash-log entry) instead of a bare `exited (signal=SIGKILL)`. A plain `fatal` (a bad JSON frame) only fails the
			// in-flight RPCs: the peer stays usable, as it always has.
			if (frame.close === true) {
				this.protocolViolation = String(frame.error);
			}
			this.failAll(String(frame.error));
			if (frame.close === true) this.killChildTree(this.child);
		}
	}

	private failAll(reason: string): void {
		this.clearAllBusyMembers();
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(reason));
			this.pending.delete(id);
		}
	}

	/** No relaunch: fail immediately when the process is absent, for health checks. */
	sendIfUp(cmd: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
		if (!this.isUp) return Promise.reject(new Error(`rack ${this.name} is down`));
		return this.dispatch(cmd, timeoutMs);
	}

	/** Session management and existing RPC calls keep the default timeout; tracking tasks pass theirs explicitly. */
	send(cmd: Record<string, unknown>, timeoutMs = 900_000, timeoutLabel?: string): Promise<Record<string, unknown>> {
		// A startup failure must become a rejected promise: many callers do `send(...).catch()`, and a synchronous throw would bypass them.
		try {
			this.ensure();
		} catch (error) {
			return Promise.reject(new RackNotSentError(error));
		}
		return this.dispatch(cmd, timeoutMs, timeoutLabel);
	}

	private dispatch(cmd: Record<string, unknown>, timeoutMs: number, timeoutLabel?: string): Promise<Record<string, unknown>> {
		const child = this.child;
		const stdin = child?.stdin;
		if (!child || !stdin) return Promise.reject(new RackNotSentError(`rack ${this.name} is not running`));
		const id = `c${++this.seq}`;
		const line = `${JSON.stringify({ id, ...cmd })}\n`;
		// label prefers the caller-provided entry name (a timeout receipt must show which step timed out), falling back to cmd.type.
		const label = timeoutLabel ?? (cmd.type === "prompt" && cmd.promptId ? "prompt delivery"
			: cmd.type === "wait-settled" ? "wait-settled registration"
			: cmd.type === "resume-wait" ? "resume-wait registration" : String(cmd.type));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				// Synchronous cancel: the queued frame's `isLive` is now false, so it is dropped (and unpinned) before any later drain.
				this.pruneStdinBacklog();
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
			// Backpressure: while the pipe is full the frame waits at the gate instead of being queued here (and growing this process's memory);
			// a synchronous write/throw still settles at once, exactly as before.
			const refusal = this.sendStdinLine(line, failWrite, () =>
				this.pending.has(id),
			);
			if (refusal) failWrite(refusal);
		});
	}

	/** Record why a member's session file is unusable, so its next spawn frame is refused (cleared when a usable path is bound again). */
	markSessionUnavailable(name: string, reason: string): void {
		this.sessionUnavailable.set(name, reason);
	}

	/** Drop the "unusable" marker (a repaired path / a rehire). */
	clearSessionUnavailable(name: string): void {
		this.sessionUnavailable.delete(name);
	}

	rememberSession(name: string, sessionFile: string): void {
		this.sessions.set(name, sessionFile);
	}

	/** Remember the member's role and dedicated prompt (the session must be rebuilt as-is after a relaunch). */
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
			skills?: string[];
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
		if (Array.isArray(identity?.skills)) this.skills.set(name, [...identity.skills]);
		else this.skills.delete(name);
	}

	/** Before relaunching the process, forget all sessions it hosted so spawn runs through again. */
	forgetAllSessions(): void {
		this.sessions.clear();
		this.spawned.clear();
		this.clearAllBusyMembers();
	}

	/** Safely close a child's stdout/stderr pipes so late buffered bytes from an old generation cannot reach the host. */
	private destroyChildStreams(child: ChildProcess | undefined): void {
		for (const stream of [child?.stdout, child?.stderr]) {
			try {
				stream?.destroy();
			} catch {
				// Ignore errors from pipes that are already closed or destroyed.
			}
		}
	}

	/** Force-kill the child process and its process group (on POSIX a negative PID reaps grandchildren, so no orphan bash lingers inside the worktree). */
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

	/** Explicit shutdown: later exits are no longer crashes and never relaunch. */
	kill(): void {
		const child = this.child;
		this.disposed = true;
		this.clearRespawnTimer();
		this.child = undefined;
		this.buffer = "";
		this.resetStdinBacklog();
		this.resetRpcOwners();
		this.failAll(`rack ${this.name} killed`);
		this.killChildTree(child);
		this.destroyChildStreams(child);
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
		this.destroyChildStreams(child);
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

	/** Whether a child process was really launched (no shutdown frame is needed if not). */
	get isSpawned(): boolean {
		return this.child !== undefined;
	}

	async shutdown(): Promise<void> {
		this.disposed = true;
		this.clearRespawnTimer();
		this.failAll(`rack ${this.name} is closed`);
		const child = this.child;
		try {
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
		} finally {
			this.child = undefined;
			this.destroyChildStreams(child);
			this.resetStdinBacklog();
			this.resetRpcOwners();
		}
	}
}

type PromptSettlement = { text?: string; error?: string; delivered?: boolean; crash?: boolean; timedOut?: boolean; timeoutKind?: "idle" | "max" };
/** Short timeout (ms) for the `release-dir` RPC: so a stuck tool that ignores `abort` cannot lock the queue and the worktree lock with the 900s default RPC timeout. */
const RELEASE_DIR_TIMEOUT_MS = 15_000;
/**
 * Entry deadlines (ms) for session-lifecycle RPCs. The 900s default is reserved for genuinely long waits; the entries below
 * only wait for delivery/rebuild/rebind confirmation, where the difference is session cold start, and a dead child must not hang the foreground for 15 minutes.
 */
const SPAWN_TIMEOUT_MS = 60_000;
const SET_DIR_TIMEOUT_MS = 30_000;
const SET_DIR_IDLE_WAIT_INACTIVITY_MS = 180_000;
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
 * the 15-minute default wait of `insertAndWait`; a busy turn exceeding that limit is already clamped by the 900s elsewhere.
 */
const HANDOVER_TIMEOUT_MS = 900_000;
/**
 * Ack budget for a tracked prompt sent to an explorer. While an explorer's post-task distillation turn is in flight,
 * the rack parks a tracked prompt behind `awaitDistill` and only acks after the clean root branch is in place; the
 * extended distillation budget (120s) exceeds the ordinary 60s delivery cap, so a 60s ack would misjudge a valid
 * queued prompt as a delivery timeout while the rack still executes it after the reset.
 */
const EXPLORER_PROMPT_ACK_TIMEOUT_MS = EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS + 15_000;

/** Event that the member is still making progress: each receipt refreshes the inactivity timeout timer. */
const ACTIVITY_EVENTS = new Set([
	"agent_start",
	"request_start",
	"request_end",
	"text_delta",
	"stream_heartbeat",
	"tool_start",
	"tool_update",
	"tool_end",
	"agent_end",
	"retry_start",
	"retry_end",
	"compaction_start",
	"compaction_end",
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

/** Minimal structure of a git repository directory (the `is_git_directory()` trio): `HEAD` + `objects/` + `refs/`; refs themselves are not resolved. */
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
	/** Member → reason its session file is unusable; carried into every spawn frame so a marked member is refused instead of run on an empty session. */
	private memberSessionUnavailable = new Map<string, string>();
	private memberRole = new Map<string, { role: string; systemPrompt?: string; codename?: string; up?: string; department?: string; parentDepartment?: string; model?: string; thinkingLevel?: ThinkingLevel; skills?: string[] }>();
	/** Member → generation (H3). Bumping a generation first makes the rack dispose the old session, so a new person does not inherit the old account. */
	private generations = new Map<string, number>();
	/** Member → rack that failed to dispose its old session (the old process may still write that session file: never start a second writer). */
	private readonly unverifiedDrops = new Map<string, string>();
	/** Member → in-flight generation-change dispose (registered synchronously by `bindGeneration`, cleared once it settles). */
	private readonly pendingDrops = new Map<string, { rack: string; promise: Promise<boolean> }>();

	/** Member → task-level working directory (the worktree of a parallel write task). */
	private memberDirs = new Map<string, MemberDirectory>();
	/** Member → latest `[ORDON ACTIVE]` dynamic status block (used by lazy spawn and hot push). */
	private memberContexts = new Map<string, SequencedContext | null>();
	/** Monotonic sequence assigned to each explicit one-shot reanchor so the rack can consume it exactly once. */
	private reanchorSeq = 0;
	/** Member → read-only analysis flag of the current task (`create_task({ readOnly: true })`). */
	private memberReadOnlyTasks = new Map<string, boolean>();
	/** Member → declared `writeScope` patterns of the current task (`create_task` / `update_task`). */
	private memberWriteScopes = new Map<string, WriteScopeEntry[]>();
	/** Member → summary of the current/last tool execution (in memory only, used to snapshot the scene before a timeout abort clears the state). */
	private memberToolState = new Map<string, { toolName: string; toolSummary: string; startedAt: number; active: boolean }>();
	private bindingChanges = new Map<string, Promise<unknown>>();
	private promptPermits = new Map<string, AbortController>();
	private rolesToRefresh = new Set<string>();
	/** Members with a deferred reconcile already queued, so settle events do not stack duplicate idle checks. */
	private deferredReconciles = new Set<string>();
	private pendingRoleDistill = new Map<string, RoleDistillSpec>();
	/** Idle grace timers shutting down empty rack child processes so their OS RSS returns to the host. */
	private readonly emptyRackTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Per-member idle timers evicting long-inactive in-memory sessions (history stays intact in session.jsonl). */
	private readonly idleSessionTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Timestamp (epoch ms) when each standing member entered idle state; used for pressure-driven early eviction. */
	private readonly memberIdleSince = new Map<string, number>();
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
	private readonly refreshMemberAvailability?: HostOptions["refreshMemberAvailability"];

	constructor(options: HostOptions) {
		this.options = options;
		this.refreshMemberAvailability = options.refreshMemberAvailability;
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

	/** Coroutine id of one prompt send (unique across processes is enough). */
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

	/** A rack process is gone: end only its own work as crash failures (H4); other racks are unaffected. */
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
	private releasePrompt(id: unknown, text: unknown, error?: unknown, crash = false, delivered = false): void {
		if (typeof id !== "string") return;
		this.promptWaiters.get(id)?.finish({
			text: typeof text === "string" ? text : undefined,
			...(typeof error === "string" ? { error } : {}),
			...(crash ? { crash: true } : {}),
			...(delivered ? { delivered: true } : {}),
		});
	}

	/** Subscribe to member events (text_delta / tool_start / …) to refresh status and the panel. */
	onMemberEvent(handler: (member: string, event: RackEvent) => void): void {
		this.eventHandlers.push(handler);
	}

	private memberRpcHandler?: (member: string, request: MemberRpcPayload) => Promise<MemberRpcReply>;

	/** Register the member-side synchronous management / worktree / board RPC handlers. */
	onMemberRpc(handler: (member: string, request: MemberRpcPayload) => Promise<MemberRpcReply>): void {
		this.memberRpcHandler = handler;
	}

	/** Subscribe to member recovery (re-spawned successfully after a relaunch). */
	onMemberRecovered(handler: (member: string) => void): void {
		this.recoverHandlers.push(handler);
	}

	/** Subscribe to rack crashes (before the relaunch). The upper layer marks members dead and re-dispatches unfinished work accordingly. */
	onRackCrash(handler: (members: string[], reason: string) => void): void {
		this.crashHandlers.push(handler);
	}

	private crashHandlers: Array<(members: string[], reason: string) => void> = [];
	private recoverHandlers: Array<(member: string) => void> = [];
	private streamMode: "all" | "focused" = "all";
	private watchedStreamMembers: string[] = [];
	/** Members evicted while idle; prevents routine `wire()` -> `bindSession()` reloads from re-pinning them onto racks before their next real turn. */
	private readonly evictedIdleMembers = new Set<string>();

	/**
	 * Effective per-rack capacity for `(allowBili, roleTier)`:
	 * - Honors explicit small `rackSize < 6` configs strictly (e.g. unit-test multi-rack isolation).
	 * - Keeps `manager` tier at `this.options.rackSize` so orchestration processes stay lightly loaded.
	 * - Scales `worker` tier capacity smoothly up to `24` as the registered lane population grows (e.g. 60-100 members -> 4-5 racks instead of 17).
	 */
	private effectiveRackCapacity(allowBili: boolean, roleTier: RackRoleTier): number {
		const base = Math.max(1, Math.floor(this.options.rackSize));
		if (base < 6 || roleTier === "manager") return base;
		const knownMembers = new Set<string>([...this.memberRole.keys(), ...this.memberSession.keys()]);
		let laneTotal = 0;
		for (const name of knownMembers) {
			if (this.memberAllowsBili(name) === allowBili && this.memberRoleTier(name) === roleTier) {
				laneTotal += 1;
			}
		}
		return Math.max(base, Math.min(24, Math.ceil(laneTotal / 4)));
	}

	/** Broadcast adaptive streaming mode (`"all"` vs `"focused"`) to all live racks, filtering watched members per rack. */
	setStreamMode(mode: "all" | "focused", watched: readonly string[]): void {
		const nextWatched = mode === "focused" ? [...new Set(watched)].sort() : [];
		this.streamMode = mode;
		this.watchedStreamMembers = nextWatched;
		for (const rack of this.racks.values()) {
			const rackWatched =
				mode === "focused" ? nextWatched.filter((m) => this.memberRack.get(m) === rack.name) : [];
			rack.setStreamMode(mode, rackWatched);
		}
	}

	/** Whether this member is allowed to run in a bili-enabled rack process (`explorer` and `memberCompaction.bili === false` always isolate into clean non-bili processes). */
	private memberAllowsBili(member: string): boolean {
		if (this.options.memberCompaction?.bili === false) return false;
		return this.memberRole.get(member)?.role !== "explorer";
	}

	/** Process-level role tier: sitting managers run in dedicated OS rack processes isolated from heavy-I/O worker/reviewer/explorer processes. */
	private memberRoleTier(member: string): RackRoleTier {
		return this.memberRole.get(member)?.role === "manager" ? "manager" : "worker";
	}

	/** Whether `rack` belongs to the exact OS-process isolation lane (`allowBili` × `roleTier`) required by `member`. */
	private rackMatchesMemberLane(rack: RackProcess, member: string): boolean {
		return (rack.allowBili ?? true) === this.memberAllowsBili(member) && (rack.roleTier ?? "worker") === this.memberRoleTier(member);
	}

	private rackFor(member: string): RackProcess {
		const name = this.memberRack.get(member);
		const rack = name ? this.racks.get(name) : undefined;
		if (rack) return rack;
		return this.place(member);
	}

	/** Assign the member to a rack: fill existing processes in the same `(allowBili, roleTier)` lane (preferring already-warm processes) first, otherwise create a new one by rotating on effective lane capacity. */
	private place(member: string): RackProcess {
		const allowBili = this.memberAllowsBili(member);
		const roleTier = this.memberRoleTier(member);
		const capacity = this.effectiveRackCapacity(allowBili, roleTier);
		let coldCandidate: RackProcess | undefined;
		for (const rack of this.racks.values()) {
			if (rack.allowBili === allowBili && rack.roleTier === roleTier && rack.memberCount < capacity) {
				if (rack.isUp) {
					this.cancelEmptyRackReap(rack.name);
					rack.assign(member);
					this.memberRack.set(member, rack.name);
					if (this.streamMode === "focused" && this.watchedStreamMembers.includes(member)) {
						rack.setStreamMode(
							this.streamMode,
							this.watchedStreamMembers.filter((m) => this.memberRack.get(m) === rack.name),
						);
					}
					return rack;
				}
				coldCandidate ??= rack;
			}
		}
		if (coldCandidate) {
			this.cancelEmptyRackReap(coldCandidate.name);
			coldCandidate.assign(member);
			this.memberRack.set(member, coldCandidate.name);
			if (this.streamMode === "focused" && this.watchedStreamMembers.includes(member)) {
				coldCandidate.setStreamMode(
					this.streamMode,
					this.watchedStreamMembers.filter((m) => this.memberRack.get(m) === coldCandidate.name),
				);
			}
			return coldCandidate;
		}
		const name = roleTier === "manager" ? `rack-mgr-${++this.seq}` : `rack-${++this.seq}`;
		const rack = new RackProcess(
			name,
			this.options.cwd,
			this.options.codemode ?? true,
			this.options.ordonRoot,
			this.options.readonlySandbox ?? true,
			{
				rackSize: this.options.rackSize,
				memberCompaction: allowBili
					? this.options.memberCompaction
					: { ...this.options.memberCompaction, bili: false },
				...(this.options.memberExtensions ? { memberExtensions: this.options.memberExtensions } : {}),
				sessionsDir: this.options.sessionsDir,
				allowBili,
				roleTier,
				...(this.options.rackEnv ? { rackEnv: this.options.rackEnv } : {}),
			},
		);
		rack.onMemberRpc((session, request) => {
			for (const waiter of this.promptWaiters.values()) {
				if (waiter.rack === name && waiter.member === session) waiter.touch();
			}
			return this.memberRpcHandler
				? this.memberRpcHandler(session, request)
				: Promise.resolve({
						ok: false,
						text: "the foreground has not registered a member RPC handler",
						details: { noHandler: true },
					});
		});
		rack.onEvent((session, event) => {
			if (event.kind === "agent_start") {
				this.cancelIdleSessionEvict(session);
				this.memberToolState.delete(session);
			} else if (event.kind === "request_start") {
				this.cancelIdleSessionEvict(session);
			} else if (event.kind === "tool_start") {
				this.cancelIdleSessionEvict(session);
				const { toolName, toolSummary } = describeToolForTimeout(String(event.tool ?? "?"), event.args);
				this.memberToolState.set(session, { toolName, toolSummary, startedAt: Date.now(), active: true });
			} else if (event.kind === "tool_end") {
				const current = this.memberToolState.get(session);
				if (current) current.active = false;
			}
			if (event.kind === "settled") {
				this.memberToolState.delete(session);
				this.releasePrompt(event.id, event.text, event.error, false, event.delivered === true);
				this.scheduleIdleSessionEvict(session);
			} else if (event.kind === "waiting") {
				this.cancelIdleSessionEvict(session);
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
			// `settled` is only emitted after the rack already marked the session idle (or aborted it); an in-flight reconcile triggered by
			// the per-prompt settled events therefore still sees `busy: false` once the child has finished settling its queues.
			if (event.kind === "settled") this.scheduleDeferredReconcile(session);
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
		if (this.streamMode === "focused") {
			rack.setStreamMode(
				this.streamMode,
				this.watchedStreamMembers.filter((m) => this.memberRack.get(m) === name),
			);
		}
		return rack;
	}

	/** Whether the member still has a deferred binding change (pending rebind or cross-lane OS-process migration) waiting for idle. */
	private hasPendingBindingWork(member: string): boolean {
		if (this.rolesToRefresh.has(member)) return true;
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		return rack !== undefined && !this.rackMatchesMemberLane(rack, member);
	}

	/**
	 * Apply a deferred rebind or lane migration once the member has settled (idle).
	 *
	 * Delivery paths never interrupt or block on a busy member; they keep the pending mark and deliver into the existing session. This idle flush
	 * makes the change take effect automatically after the current turn/wait ends; a later idle `ensureMember` remains the lazy fallback.
	 */
	private scheduleDeferredReconcile(member: string): void {
		if (this.closed || this.deferredReconciles.has(member) || !this.hasPendingBindingWork(member)) return;
		this.deferredReconciles.add(member);
		void this.changeBinding(member, async () => {
			if (this.closed || !this.hasPendingBindingWork(member)) return;
			try {
				await this.ensureBoundMember(member);
			} catch {
				// Transient failure (child respawning, or a new turn started meanwhile): keep the pending mark for the next settle/ensure.
			}
		})
			.catch(() => {})
			.finally(() => {
				this.deferredReconciles.delete(member);
			});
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

	/** Make sure the member has been spawned in some rack; a just-relaunched process replays the spawn. */
	ensureMember(member: string, signal?: AbortSignal): Promise<RackProcess> {
		return this.changeBinding(member, () => {
			signal?.throwIfAborted();
			return this.ensureBoundMember(member);
		});
	}

	/**
	 * When `member` sits on a not-yet-booted (`!current.isUp`) rack while an already-running warm rack in the exact
	 * same `(allowBili, roleTier)` lane has spare live capacity (either free slots or unspawned cold placeholders),
	 * consolidate `member` onto the warm rack instead of cold-spawning an extra Node OS process.
	 */
	private consolidateOntoWarmRack(member: string, current: RackProcess): RackProcess {
		if (
			current.isUp ||
			current.hasMember(member) ||
			(typeof current.hasActiveOrPendingSession === "function" && current.hasActiveOrPendingSession(member)) ||
			!this.rackMatchesMemberLane(current, member)
		) {
			return current;
		}
		const allowBili = this.memberAllowsBili(member);
		const roleTier = this.memberRoleTier(member);
		const capacity = this.effectiveRackCapacity(allowBili, roleTier);
		for (const candidate of this.racks.values()) {
			if (candidate === current || !candidate.isUp) continue;
			if (candidate.allowBili !== allowBili || candidate.roleTier !== roleTier) continue;
			const liveCount = typeof candidate.liveMemberCount === "number" ? candidate.liveMemberCount : candidate.memberCount;
			if (liveCount >= capacity) continue;
			if (candidate.memberCount >= capacity) {
				// Evict one cold, never-spawned placeholder from `candidate` onto `current` so active members pack densely.
				const assignedList = typeof candidate.assignedNames === "object" ? candidate.assignedNames : [];
				const placeholder = assignedList.find(
					(other) =>
						other !== member &&
						!candidate.hasMember(other) &&
						!(typeof candidate.hasActiveOrPendingSession === "function" && candidate.hasActiveOrPendingSession(other)) &&
						!this.bindingChanges.has(other) &&
						!this.hasPromptWaiterFor(other) &&
						!this.pendingDrops.has(other) &&
						!this.unverifiedDrops.has(other),
				);
				if (!placeholder) continue;
				candidate.forgetDir?.(placeholder);
				candidate.unassign(placeholder);
				current.assign(placeholder);
				this.memberRack.set(placeholder, current.name);
				const placeholderUnavailable = this.memberSessionUnavailable.get(placeholder);
				if (placeholderUnavailable) current.markSessionUnavailable?.(placeholder, placeholderUnavailable);
				else current.clearSessionUnavailable?.(placeholder);
			}
			current.forgetDir?.(member);
			current.unassign(member);
			if (current.memberCount === 0 && !current.isUp) {
				this.cancelEmptyRackReap(current.name);
				this.racks.delete(current.name);
			}
			this.cancelEmptyRackReap(candidate.name);
			candidate.assign(member);
			this.memberRack.set(member, candidate.name);
			if (this.streamMode === "focused") {
				for (const r of [current, candidate]) {
					if (!this.racks.has(r.name)) continue;
					r.setStreamMode(
						this.streamMode,
						this.watchedStreamMembers.filter((m) => this.memberRack.get(m) === r.name),
					);
				}
			}
			return candidate;
		}
		return current;
	}

	private async ensureBoundMember(member: string): Promise<RackProcess> {
		// Fail closed on an unverified/new-generation dispose: a timed-out `dispose` leaves the old process possibly still owning this session file,
		// and a second writer would double-write it (parent-chain fork). Wait for an in-flight drop and retry an unverified one; only bind once
		// the dispose provably landed (or the old process is gone with its rack record).
		await this.verifyDroppedSessions(member);
		this.evictedIdleMembers.delete(member);
		let rack = this.consolidateOntoWarmRack(member, this.rackFor(member));
		let readiness: { rebind: boolean; migrate: boolean } | undefined;
		const memberReadiness = async (): Promise<{ rebind: boolean; migrate: boolean }> => {
			if (readiness === undefined) {
				readiness = rack.hasMember(member) ? await rack.memberBindingReadiness(member) : { rebind: true, migrate: true };
			}
			return readiness;
		};
		let laneMigrationDeferred = false;
		if (!this.rackMatchesMemberLane(rack, member)) {
			// Crossing either the `allowBili` boundary (bili patches process-global fetch/WebSocket on module load) or the
			// manager/worker `roleTier` boundary (process blast-radius isolation) must migrate the member to a matching OS process
			// rather than rebinding inside the old rack. While the member still has an in-flight turn, wait, inflight task or pending
			// steer, disposing the session would abort it; keep the old lane for this delivery and let the deferred reconcile migrate once idle.
			if (!(rack.isUp && rack.hasMember(member)) || (await memberReadiness()).migrate) {
				if (rack.isUp && rack.hasMember(member)) {
					// `dropSession` reports whether the dispose really landed; on timeout the old process may still hold this session file, and
					// migrating now would spawn a second writer on the same file (verified double-write P1), so refuse instead of rebuilding.
					if (!(await rack.dropSession(member))) {
						this.unverifiedDrops.set(member, rack.name);
						throw new Error(
							`rack ${rack.name}: the session for ${member} could not be disposed before rebinding, so the old process may still write the same session file; refusing to migrate`,
						);
					}
				}
				rack.forgetDir?.(member);
				const previousRack = rack;
				rack.unassign(member);
				this.memberRack.delete(member);
				this.rolesToRefresh.delete(member);
				if (previousRack.memberCount === 0) this.scheduleEmptyRackReap(previousRack);
				rack = this.place(member);
				readiness = undefined;
			} else {
				laneMigrationDeferred = true;
			}
		}
		// Every ensure replays the "latest" registration: `forget()`/`unassign()` wipe the rack side's
		// old registration, yet the pool is the truth (both session file and generation change after a rehire).
		this.cancelIdleSessionEvict(member);
		const sessionFile = this.memberSession.get(member);
		if (sessionFile) rack.rememberSession(member, sessionFile);
		const unavailable = this.memberSessionUnavailable.get(member);
		if (unavailable && this.refreshMemberAvailability) {
			let refreshed: { sessionFile?: string; unavailable?: string } | undefined;
			try {
				refreshed = this.refreshMemberAvailability(member);
			} catch {
				refreshed = undefined;
			}
			if (refreshed && !refreshed.unavailable) {
				this.memberSessionUnavailable.delete(member);
				rack.clearSessionUnavailable(member);
				if (refreshed.sessionFile) {
					this.memberSession.set(member, refreshed.sessionFile);
					// The healed path must reach the spawn frame, not only the pool's memory (an empty path would start an in-memory session).
					rack.rememberSession(member, refreshed.sessionFile);
				}
			} else if (refreshed?.unavailable) {
				this.memberSessionUnavailable.set(member, refreshed.unavailable);
				rack.markSessionUnavailable(member, refreshed.unavailable);
			}
		}
		const latestUnavailable = this.memberSessionUnavailable.get(member);
		if (latestUnavailable) rack.markSessionUnavailable(member, latestUnavailable);
		else rack.clearSessionUnavailable?.(member);
		const role = this.memberRole.get(member);
		if (role) {
			rack.rememberRole(member, role.role, role.systemPrompt, {
				codename: role.codename,
				up: role.up,
				department: role.department ?? "",
				parentDepartment: role.parentDepartment ?? "",
				model: role.model,
				thinkingLevel: role.thinkingLevel,
				skills: role.skills,
			});
		}
		rack.rememberGeneration(member, this.generations.get(member) ?? 1);
		if (this.memberContexts.has(member)) {
			void rack.pushContext(member, this.memberContexts.get(member) ?? null).catch(() => {});
		}
		// Replay the latest read-only task mode in **both** directions (true and false). A false frame lost while the child was
		// respawning/exiting used to be swallowed, leaving the rack-side guard stuck at true and blocking the next write task;
		// the pool is the authority, so every ensure re-syncs it (awaited, so the following prompt cannot overtake the frame).
		try {
			await rack.pushTaskReadOnly(member, this.memberReadOnlyTasks.get(member) === true);
			await rack.pushWriteScope(member, this.memberWriteScopes.get(member));
		} catch {
			// Child is respawning/exiting: the next spawn frame carries the latest flags again.
		}
		if (this.rolesToRefresh.has(member)) {
			const distill = this.pendingRoleDistill.get(member);
			if (laneMigrationDeferred) {
				// The pending lane migration rebuilds the session in the target process with the latest role/model/distillation; applying a rebind
				// here in the old lane would consume the distillation and clear the refresh mark before the migration ever runs.
				if (distill) rack.setPendingRoleDistill(member, distill);
			} else if ((await memberReadiness()).rebind) {
				const rebound = await rack.updateBinding(member, distill);
				this.rolesToRefresh.delete(member);
				if (rebound) {
					this.pendingRoleDistill.delete(member);
					rack.setPendingRoleDistill(member, undefined);
				} else if (distill) {
					rack.setPendingRoleDistill(member, distill);
				}
			} else {
				// Active session: skip `rebind` (its `waitForIdle()` would block the delivery past the 15s RPC budget and drop the message) and keep
				// the pending mark (plus any one-time history distillation) for the idle reconcile.
				if (distill) rack.setPendingRoleDistill(member, distill);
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
				this.options.onWarning?.(hintStaleDirReleaseFailed(member, stale, (error as Error).message, langAt(this.options.ordonRoot, this.options.cwd)));
				throw error;
			}
			const lang = langAt(this.options.ordonRoot, this.options.cwd);
			const message = hintStaleDirRefusal(member, stale, hintStaleDirWhy(existsSync(stale), lang), this.options.cwd, lang);
			this.options.onWarning?.(message);
			throw new Error(message);
		}
		const liveDir = this.memberDirs.get(member);
		if (this.memberDirOf(member) !== rack.dirOf(member)) await rack.setDir(member, liveDir?.cwd, liveDir?.worktreeLock);
		// Only a real fresh spawn consumes the pending distillation; a deferred rebind on an already-spawned session must keep it pending.
		const spawnedBefore = rack.hasMember(member);
		await rack.spawnMember(member);
		// Re-check after the spawn: a same-name rehire whose dispose began while `spawnMember` was waiting/in flight must never leave an
		// unverified drop treating the old session as the newcomer's; fail closed instead.
		await this.verifyDroppedSessions(member);
		if (!spawnedBefore && this.pendingRoleDistill.has(member)) {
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
			// Same ordering as `setDir`: a timed-out cwd switch must still leave the directory registration behind, otherwise the ghost shared
			// lock held by the child process becomes invisible and every later merge/drop of that checkout hits an unsettleable ProjectBusyError.
			if (dir) this.memberDirs.set(member, { cwd: dir, worktreeLock });
			if (rack) {
				if (dir) await rack.setDir(member, dir, worktreeLock);
				else await rack.releaseDir(member);
			}
			if (!dir) this.memberDirs.delete(member);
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
			// If an idle-eviction or generation-change dispose is still in flight (or previously failed) on an old rack,
			// wait for that dispose to confirm closing its child-side checkout SQLite lock before confirming directory release.
			if (this.pendingDrops.has(member) || this.unverifiedDrops.has(member)) {
				try {
					await this.verifyDroppedSessions(member);
				} catch (error) {
					return { confirmed: false, reason: (error as Error).message };
				}
			}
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
					// Clear the directory registration BEFORE the hard kill: `reportCrashBeforeDeath()` lets the rack respawn as soon as the
					// old child exits and replay pending-recovery spawn frames, so forgetting afterwards would let that replay start the
					// member back in the released worktree (and re-acquire its checkout lock).
					forget();
					await rack.reportCrashBeforeDeath(rack.name);
					return { confirmed: true };
				}
				return { confirmed: false, reason: msg };
			}
			this.memberDirs.delete(member);
			return { confirmed: true };
		});
	}

	/** Working directory the member currently points at (the pool's cwd by default). */
	memberDirOf(member: string): string {
		return this.memberDir(member) ?? this.options.cwd;
	}

	/** Whether the registered directory may still host a session: the main directory counts as "not registered" and passes; a registered worktreeLock must be a real git worktree. */
	private dirUsable(dir: MemberDirectory): boolean {
		if (!existsSync(dir.cwd)) return false;
		if (!dir.worktreeLock || dir.cwd === this.options.cwd) return true;
		return gitWorktreeIntact(dir.cwd);
	}


	/** Working directory the member currently points at (the project's main directory by default). */
	memberDir(member: string): string | undefined {
		return this.memberDirs.get(member)?.cwd;
	}

	/** Every registered member directory binding (`member` → directory), including registrations whose cwd frame timed out. */
	memberDirRegistrations(): Iterable<[string, string]> {
		const entries: Array<[string, string]> = [];
		for (const [member, dir] of this.memberDirs) entries.push([member, dir.cwd]);
		return entries;
	}

	/** The member's role, dedicated prompt, codename, superior and model config are remembered with the session and rebuilt as-is after a process relaunch. */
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
			skills?: string[];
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
			...(Array.isArray(identity?.skills) ? { skills: [...identity.skills] } : {}),
		};
		this.memberRole.set(member, next);
		// If the member was assigned to a mismatched OS-process lane (`allowBili` or manager/worker `roleTier`) before its role was known
		// (or after a role switch such as worker <-> manager / explorer) and has not spawned there yet, release that slot immediately so it
		// places into the right OS process lane on spawn.
		const assignedRackName = this.memberRack.get(member);
		const assignedRack = assignedRackName ? this.racks.get(assignedRackName) : undefined;
		if (assignedRack && !this.rackMatchesMemberLane(assignedRack, member)) {
			if (!assignedRack.hasMember(member)) {
				assignedRack.forgetDir?.(member);
				assignedRack.unassign(member);
				this.memberRack.delete(member);
			} else {
				this.rolesToRefresh.add(member);
			}
		}
		// Mark a rebind as pending when the model, thinking effort, or enabled skill allowlist changes: switch smoothly while idle before the next assignment, without interrupting running work.
		const skillsChanged = JSON.stringify(previous?.skills ?? []) !== JSON.stringify(next.skills ?? []);
		if (previous && (previous.model !== next.model || previous.thinkingLevel !== next.thinkingLevel || skillsChanged)) {
			this.rolesToRefresh.add(member);
		}
	}

	/** Whether the member already has a live session in a running rack. */
	hasLiveSession(member: string): boolean {
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		return Boolean(rack?.hasMember(member));
	}

	/** Mark the member's role/department/prompt as changed, to rebind smoothly on the next idle moment or before assignment (without interrupting an in-flight turn); a cross-role change registers history pending distillation. */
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

	/** Clear the member's pending-distillation mark (e.g. when a cold session was distilled in place on disk). */
	clearPendingRoleDistill(member: string): void {
		this.pendingRoleDistill.delete(member);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		rack?.setPendingRoleDistill(member, undefined);
	}

	/** Rebind on the original session file after a role change (including history distillation inside active/cold sessions); true means a real rack already took over and finished it. */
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

	/** Bind the member's session file (the member knows its own file path when hired). */
	bindSession(member: string, sessionFile: string, unavailable?: string): void {
		if (this.closed) return;
		this.memberSession.set(member, sessionFile);
		if (unavailable) this.memberSessionUnavailable.set(member, unavailable);
		else this.memberSessionUnavailable.delete(member);
		if (this.evictedIdleMembers.has(member) && !this.memberRack.has(member)) {
			// Do not re-assign an evicted idle member during routine roster reloads (`wire()`); `ensureBoundMember` replays
			// `memberSession` and `memberSessionUnavailable` lazily onto a warm rack when the member next runs.
			return;
		}
		const rack = this.rackFor(member);
		if (unavailable) rack.markSessionUnavailable(member, unavailable);
		else rack.clearSessionUnavailable(member);
	}

	/**
	 * Fail closed unless every generation-change dispose for `member` has provably landed.
	 * A `bindGeneration` registers its in-flight dispose synchronously in `pendingDrops` and marks `unverifiedDrops`; awaiting it here
	 * prevents an `ensureMember` racing the dispose from binding the new generation onto the never-disposed old session. A failed drop
	 * stays recorded (`unverifiedDrops`) and is retried on the next ensure, exactly like a failed migration dispose.
	 */
	private async verifyDroppedSessions(member: string): Promise<void> {
		for (let round = 0; round < 8; round += 1) {
			const pending = this.pendingDrops.get(member);
			if (pending) {
				const disposed = await pending.promise.catch(() => false);
				// A newer generation bump replaced this pending drop while it was settling: keep waiting for the latest one.
				const currentPending = this.pendingDrops.get(member);
				if (currentPending !== undefined && currentPending !== pending) continue;
				if (currentPending === pending) this.pendingDrops.delete(member);
				if (!disposed) {
					this.unverifiedDrops.set(member, pending.rack);
					throw new Error(
						`rack ${pending.rack}: the old session for ${member} could not be disposed, so the same session file would be written by two processes; refusing to spawn a second writer`,
					);
				}
				if (this.unverifiedDrops.get(member) === pending.rack) this.unverifiedDrops.delete(member);
				this.racks.get(pending.rack)?.clearDropping(member);
				continue;
			}
			const stuckRackName = this.unverifiedDrops.get(member);
			if (!stuckRackName) return;
			const stuck = this.racks.get(stuckRackName);
			if (!stuck?.isUp) {
				this.unverifiedDrops.delete(member);
				return;
			}
			if (!(await stuck.dropSession(member))) {
				throw new Error(
					`rack ${stuckRackName}: the old session for ${member} could not be disposed, so the same session file would be written by two processes; refusing to spawn a second writer`,
				);
			}
			// A newer generation bump landed while the retry was in flight: let the loop await/verify that newer drop instead.
			if (this.pendingDrops.has(member) || this.unverifiedDrops.get(member) !== stuckRackName) continue;
			this.unverifiedDrops.delete(member);
			stuck.clearDropping(member);
			return;
		}
		throw new Error(
			`rack pool: generation-change disposals for ${member} kept being superseded before settling; refusing to spawn a second writer`,
		);
	}

	/**
	 * Fail-closed session dispose helper shared by `bindGeneration`, `forget`, and idle-session eviction:
	 * registers the in-flight drop synchronously in `pendingDrops` / `unverifiedDrops` so any racing `ensureMember`
	 * waits for it (and refuses to spawn a second writer on timeout), then schedules empty-rack reaping if the rack
	 * now hosts zero assigned members.
	 */
	private scheduleMemberDrop(member: string, rack: RackProcess): void {
		if (!rack.isUp) {
			if (rack.memberCount === 0) this.scheduleEmptyRackReap(rack);
			return;
		}
		this.unverifiedDrops.set(member, rack.name);
		const entry: { rack: string; promise: Promise<boolean> } = { rack: rack.name, promise: Promise.resolve(false) };
		const guarded = rack.dropSession(member).then(
			(disposed) => {
				if (this.pendingDrops.get(member) === entry) {
					this.pendingDrops.delete(member);
					if (disposed) {
						if (this.unverifiedDrops.get(member) === rack.name) this.unverifiedDrops.delete(member);
					} else {
						this.unverifiedDrops.set(member, rack.name);
					}
				}
				if (rack.memberCount === 0) this.scheduleEmptyRackReap(rack);
				return disposed;
			},
			() => {
				if (this.pendingDrops.get(member) === entry) {
					this.pendingDrops.delete(member);
					this.unverifiedDrops.set(member, rack.name);
				}
				return false;
			},
		);
		entry.promise = guarded;
		this.pendingDrops.set(member, entry);
		rack.waitDropping(member, guarded);
	}

	private cancelEmptyRackReap(rackName: string): void {
		const timer = this.emptyRackTimers.get(rackName);
		if (!timer) return;
		clearTimeout(timer);
		this.emptyRackTimers.delete(rackName);
	}

	private hasRackPendingWork(rackName: string): boolean {
		for (const waiter of this.promptWaiters.values()) {
			if (waiter.rack === rackName) return true;
		}
		for (const pending of this.pendingDrops.values()) {
			if (pending.rack === rackName) return true;
		}
		for (const stuck of this.unverifiedDrops.values()) {
			if (stuck === rackName) return true;
		}
		return false;
	}

	private scheduleEmptyRackReap(rack: RackProcess): void {
		const delayMs = this.options.emptyRackReapMs ?? 15_000;
		if (delayMs <= 0 || this.closed || !rack.isUp || rack.memberCount > 0) return;
		if (this.emptyRackTimers.has(rack.name)) return;
		const timer = setTimeout(() => {
			this.emptyRackTimers.delete(rack.name);
			if (this.closed) return;
			if (this.racks.get(rack.name) !== rack) return;
			if (rack.memberCount > 0 || this.hasRackPendingWork(rack.name)) return;
			this.racks.delete(rack.name);
			void rack.shutdown().catch(() => {});
		}, delayMs);
		timer.unref?.();
		this.emptyRackTimers.set(rack.name, timer);
	}

	private cancelIdleSessionEvict(member: string): void {
		const timer = this.idleSessionTimers.get(member);
		if (timer) {
			clearTimeout(timer);
			this.idleSessionTimers.delete(member);
		}
		this.memberIdleSince.delete(member);
	}

	private hasPromptWaiterFor(member: string): boolean {
		for (const waiter of this.promptWaiters.values()) {
			if (waiter.member === member) return true;
		}
		return false;
	}

	private tryEvictIdleMember(member: string): boolean {
		if (this.closed) return false;
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack || !rack.isUp) return false;
		if (
			rack.isMemberBusy(member) ||
			this.hasPromptWaiterFor(member) ||
			this.pendingDrops.has(member) ||
			this.unverifiedDrops.has(member) ||
			this.bindingChanges.has(member)
		) {
			return false;
		}
		this.cancelIdleSessionEvict(member);
		this.evictedIdleMembers.add(member);
		// Preserve host-side `memberDirs`, `memberSession`, `memberRole`, `memberContexts`, and `generations` so
		// standing members (including department managers bound to a worktree) transparently re-open `session.jsonl`
		// and re-attach their checkout lock on the next prompt, while freeing the rack process's in-memory session RSS
		// (and letting empty rack child processes exit after `emptyRackReapMs`).
		rack.unassign(member);
		this.memberRack.delete(member);
		this.scheduleMemberDrop(member, rack);
		return true;
	}

	private computeDefaultIdleEvictMs(member: string): number {
		let liveCount = 0;
		for (const rack of this.racks.values()) {
			if (!rack.isUp) continue;
			liveCount += typeof rack.liveMemberCount === "number" ? rack.liveMemberCount : rack.memberCount;
		}
		const isExplorer = this.memberRole.get(member)?.role === "explorer";
		if (liveCount > 36) return isExplorer ? 30_000 : 75_000;
		if (liveCount > 16) return isExplorer ? 60_000 : 180_000;
		return 10 * 60_000;
	}

	/**
	 * Reclaim RAM from standing members that have been completely idle longer than the upstream prompt-cache TTL
	 * (default 10m for small teams, tightening automatically at 17+ / 37+ concurrent live sessions so 50-100 member
	 * runs recycle idle heaps before hitting swap). Keeps all host-side registrations intact for transparent reopen.
	 */
	private scheduleIdleSessionEvict(member: string): void {
		this.cancelIdleSessionEvict(member);
		const delayMs = this.options.idleSessionEvictMs ?? this.computeDefaultIdleEvictMs(member);
		if (delayMs <= 0 || this.closed) return;
		this.memberIdleSince.set(member, Date.now());
		const timer = setTimeout(() => {
			this.idleSessionTimers.delete(member);
			this.tryEvictIdleMember(member);
		}, delayMs);
		timer.unref?.();
		this.idleSessionTimers.set(member, timer);
	}

	/**
	 * Proactively evict standing members that have been completely idle for at least `minIdleMs` (default 60s)
	 * when the host is under OS memory/swap pressure, returning their rack process RSS immediately.
	 */
	evictIdleSessionsUnderPressure(minIdleMs = 60_000): number {
		if (this.closed) return 0;
		const now = Date.now();
		const threshold = Math.max(0, minIdleMs);
		const candidates: string[] = [];
		for (const [member, idleSince] of this.memberIdleSince) {
			if (now - idleSince >= threshold) candidates.push(member);
		}
		let evicted = 0;
		for (const member of candidates) {
			if (this.tryEvictIdleMember(member)) evicted += 1;
		}
		return evicted;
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
				this.scheduleMemberDrop(member, rack);
			}
		}
	}

	sessionOf(member: string): string | undefined {
		return this.memberSession.get(member);
	}

	/** Append a user message into the member's session without starting a new turn. */
	/**
	 * Update a member's dynamic `[ORDON ACTIVE]` status block.
	 *
	 * Only record it in the pool and hot-push it when the member session is online, never cold-starting an idle child process just to refresh status.
	 */
	async setContext(member: string, context: MemberContextBlock | null): Promise<void> {
		const prev = this.memberContexts.get(member);
		let next: SequencedContext | null = context;
		if (context?.reanchor === true) {
			// Each explicit reanchor gets a fresh sequence so a replayed cached block cannot re-consume it, while a failed push can retry the same sequence.
			next = { ...context, reanchor: true, reanchorSeq: ++this.reanchorSeq };
		} else if (context && prev?.reanchor === true) {
			// A later broadcast (reanchor: false) must not wipe an unconsumed one-shot; the rack ignores the sequence once consumed.
			next = { ...context, reanchor: true, ...(prev.reanchorSeq !== undefined ? { reanchorSeq: prev.reanchorSeq } : {}) };
		}
		// Skip redundant IPC pushes when the serialized context block is bit-for-bit identical and no new reanchor is requested.
		const unchanged =
			context?.reanchor !== true &&
			prev !== undefined &&
			((prev === null && next === null) ||
				(prev !== null &&
					next !== null &&
					prev.state === next.state &&
					prev.scope === next.scope &&
					prev.lazyScope === next.lazyScope &&
					prev.taskScopeBase === next.taskScopeBase &&
					prev.notesSig === next.notesSig &&
					prev.reanchor === next.reanchor &&
					prev.reanchorSeq === next.reanchorSeq &&
					isDeepStrictEqual(prev.taskScopeEntries, next.taskScopeEntries)));
		if (unchanged) return;
		this.memberContexts.set(member, next);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack) return;
		try {
			await rack.pushContext(member, next);
		} catch {
			// Discard this push while the child is respawning or exiting; the next ensureMember/spawn carries the latest block.
		}
	}

	/** Dynamically toggle the read-only analysis guard of the member's current task (no cold start of an idle child process; pushed live once online). */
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

	/** Dynamically update the declared `writeScope` of the member's current task (no cold start; pushed live once online). */
	async setMemberWriteScope(member: string, writeScope: readonly WriteScopeEntry[] | undefined): Promise<void> {
		const cleaned = writeScope?.length ? [...writeScope] : undefined;
		const prev = this.memberWriteScopes.get(member);
		const same =
			(cleaned === undefined && prev === undefined) ||
			(cleaned !== undefined && prev !== undefined && JSON.stringify(cleaned) === JSON.stringify(prev));
		if (cleaned) this.memberWriteScopes.set(member, cleaned);
		else this.memberWriteScopes.delete(member);
		if (same) return;
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack) return;
		try {
			await rack.pushWriteScope(member, cleaned);
		} catch {
			// Discard this push while the child is respawning or exiting; the next ensureMember/spawn resends it according to memberWriteScopes.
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

	/**
	 * Run an in-cache project-understanding distillation turn on an explorer session right after a task completes,
	 * then reset the session to a fresh root branch (`parentId: null`) containing only the distilled seed while
	 * preserving all historical billing entries on disk.
	 *
	 * `ensure: true` is the pre-task self-heal path: it brings the member online first (a restarted rack restores the
	 * old branch from JSONL) and lets the rack wait up to `waitIdleMs` for an in-progress turn, so a reset that was
	 * skipped after the previous task (offline, paused, aborted, busy) still happens before the next task starts.
	 * The rack skips cheaply when nothing was explored since the last seed.
	 */
	async resetExplorerContext(
		name: string,
		options?: { maxChars?: number; timeoutMs?: number; ensure?: boolean; waitIdleMs?: number; signal?: AbortSignal },
	): Promise<{ ok: boolean; chars?: number; fellBack?: boolean; skipped?: boolean; reason?: string }> {
		let rack: RackProcess | undefined;
		if (options?.ensure) {
			rack = await this.ensureMember(name, options.signal);
		} else {
			const rackName = this.memberRack.get(name);
			rack = rackName ? this.racks.get(rackName) : undefined;
		}
		if (!rack?.hasMember(name)) return { ok: false, skipped: true, reason: "session not online" };
		const explicitTimeoutMs = options?.timeoutMs;
		const rpcTimeoutBudgetMs = explicitTimeoutMs ?? 120_000;
		const waitIdleMs = Math.max(0, options?.waitIdleMs ?? 0);
		const res = await rack.sendIfUp(
			{
				type: "reset-explorer-context",
				name,
				...(options?.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
				...(explicitTimeoutMs !== undefined ? { timeoutMs: explicitTimeoutMs } : {}),
				...(waitIdleMs > 0 ? { waitIdleMs } : {}),
			},
			rpcTimeoutBudgetMs + waitIdleMs + 15_000,
		);
		// `dispatch` resolves with the reply payload itself (like `compact`), not a `{ data }` envelope.
		const data = res as { ok?: boolean; chars?: number; fellBack?: boolean; skipped?: boolean; reason?: string } | undefined;
		return {
			ok: data?.ok === true,
			...(typeof data?.chars === "number" ? { chars: data.chars } : {}),
			...(data?.fellBack !== undefined ? { fellBack: data.fellBack } : {}),
			...(data?.skipped !== undefined ? { skipped: data.skipped } : {}),
			...(data?.reason ? { reason: data.reason } : {}),
		};
	}

	/**
	 * Reset a member's session context to a clean parentless root branch (`fresh` or `distilled`),
	 * keeping 100% of historical billing/usage entries intact on disk.
	 *
	 * - Online member: sends `reset-member-context` RPC to the hosting rack (waits up to `waitIdleMs` if busy).
	 * - Offline / cold member: applies the reset directly to the on-disk JSONL file without cold-spawning a rack
	 *   (except Explorer `"distilled"`, which delegates to `resetExplorerContext({ ensure: true })`).
	 */
	async resetMemberContext(
		name: string,
		mode: "fresh" | "distilled",
		options?: { reason?: string; inlineTokenLimit?: number; waitIdleMs?: number; signal?: AbortSignal },
	): Promise<{ ok: boolean; mode: "fresh" | "distilled"; chars?: number; estimatedTokens?: number; skipped?: boolean; reason?: string }> {
		const rackName = this.memberRack.get(name);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (rack?.isUp && rack.hasMember(name)) {
			const waitIdleMs = Math.max(0, options?.waitIdleMs ?? 0);
			const res = await rack.sendIfUp(
				{
					type: "reset-member-context",
					name,
					mode,
					...(options?.reason ? { reason: options.reason } : {}),
					...(options?.inlineTokenLimit !== undefined ? { inlineTokenLimit: options.inlineTokenLimit } : {}),
					...(waitIdleMs > 0 ? { waitIdleMs } : {}),
				},
				120_000 + waitIdleMs + 15_000,
			);
			const data = res as
				| { ok?: boolean; chars?: number; estimatedTokens?: number; skipped?: boolean; reason?: string }
				| undefined;
			return {
				ok: data?.ok === true,
				mode,
				...(typeof data?.chars === "number" ? { chars: data.chars } : {}),
				...(typeof data?.estimatedTokens === "number" ? { estimatedTokens: data.estimatedTokens } : {}),
				...(data?.skipped !== undefined ? { skipped: data.skipped } : {}),
				...(data?.reason ? { reason: data.reason } : {}),
			};
		}

		// Cold/offline member: apply directly on disk without unnecessarily spawning a rack.
		const roleInfo = this.memberRole.get(name);
		if (mode === "distilled" && roleInfo?.role === "explorer") {
			const expRes = await this.resetExplorerContext(name, {
				ensure: true,
				waitIdleMs: options?.waitIdleMs,
				signal: options?.signal,
			});
			return {
				ok: expRes.ok,
				mode: "distilled",
				...(expRes.chars !== undefined ? { chars: expRes.chars } : {}),
				...(expRes.skipped !== undefined ? { skipped: expRes.skipped } : {}),
				...(expRes.reason ? { reason: expRes.reason } : {}),
			};
		}
		const sessionPath = this.memberSession.get(name);
		if (!sessionPath) {
			return { ok: true, mode, skipped: true, reason: "no session file yet" };
		}
		if (mode === "fresh") {
			const res = resetSessionFileFresh(sessionPath, options?.reason);
			return { ok: true, mode: "fresh", chars: 0, ...(res.reset ? {} : { skipped: true }) };
		}
		const role = roleInfo?.role ?? "worker";
		const knowledge = distillSessionFileForContextMode(
			sessionPath,
			{
				sourceName: name,
				sourceCodename: roleInfo?.codename ?? name,
				sourceRole: role,
				targetName: name,
				targetCodename: roleInfo?.codename ?? name,
				targetRole: role,
				mode: "role_switch",
			},
			{
				...(options?.inlineTokenLimit !== undefined ? { inlineTokenLimit: options.inlineTokenLimit } : {}),
				...(options?.reason ? { reason: options.reason } : {}),
			},
		);
		if (!knowledge) {
			return { ok: true, mode: "distilled", chars: 0, skipped: true };
		}
		return {
			ok: true,
			mode: "distilled",
			chars: knowledge.seedText.length,
			estimatedTokens: knowledge.estimatedTokens,
		};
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
		let rack: RackProcess;
		try {
			rack = await this.ensureMember(name, permit.signal);
			permit.signal.throwIfAborted();
		} catch (error) {
			throw new RackNotSentError(error);
		}
		// The three contracts must not be mixed up: handover waits for the write-to-disk receipt (long wait, 900s, the same order as the insertAndWait default);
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
	 * Order matters: **arm the settlement wait through `runTask` first, then send the prompt**. Reversed, a small task that answers quickly
	 * would finish before the wait is attached, and the foreground could only wait out the 15-minute timeout.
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
		const ackCapMs = this.memberRole.get(name)?.role === "explorer" ? EXPLORER_PROMPT_ACK_TIMEOUT_MS : 60_000;
		const ackTimeoutMs = timeoutMs > 0 ? Math.min(Math.max(timeoutMs, 10_000), ackCapMs) : ackCapMs;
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
		// A turn terminated directly by a committed `deliver` intentionally skips the stop-tail prose round:
		// treat it as a clean `done` settlement rather than H4's silent-turn `unknown`.
		if (settled.delivered) return { status: "done", text: "" };
		// Success without a body: record `unknown` truthfully rather than fetching the session's last message as success (H4).
		return { status: "unknown", text: "" };
	}

	async resumeWait(
		name: string,
		seconds: number,
		notifyHost = false,
		timeoutMs = 15 * 60_000,
		signal?: AbortSignal,
		maxDurationMs = 0,
	): Promise<TaskOutcome> {
		const rack = await this.ensureMember(name, signal);
		signal?.throwIfAborted();
		const promptId = this.nextPromptId();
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
				await rack.send({ type: "resume-wait", name, seconds, notifyHost, promptId }, ackTimeoutMs);
			} catch (error) {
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
			const timeoutContext = this.captureTimeoutDiagnostic(name, settled.timeoutKind, timeoutMs, maxDurationMs);
			this.memberToolState?.delete(name);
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
		const answer = typeof settled.text === "string" ? settled.text : "";
		if (answer.trim().length > 0) return { status: "done", text: answer };
		if (settled.delivered) return { status: "done", text: "" };
		return { status: "unknown", text: "" };
	}

	/** Restore a member's wait timer without an open tracked task (e.g. a wait entered during a direct `talk` turn). */
	async restoreBareWait(name: string, seconds: number, notifyHost = false): Promise<void> {
		const rack = await this.ensureMember(name);
		await rack.send({ type: "resume-wait", name, seconds, notifyHost }, 30_000);
	}

	async abort(name: string): Promise<void> {
		// Also revoke notifications and handovers still waiting for the session, so no new turn starts right after the stop.
		this.promptPermits.get(name)?.abort(new Error(hintTaskStopped(name, langAt(this.options.ordonRoot, this.options.cwd))));
		this.promptPermits.delete(name);
		const rack = this.racks.get(this.memberRack.get(name) ?? "");
		if (!rack?.isUp) return;
		try {
			await rack.sendIfUp({ type: "abort", name });
		} catch (error) {
			if (rack.isUp) throw error;
		}
	}

	/** Compact the member's session context, releasing history that piled up across tasks. */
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

	/** Simulated external kill: takes the crash path (member marked dead and relaunched automatically). */
	killRack(name: string): void {
		const rackName = this.memberRack.get(name);
		if (!rackName) return;
		const rack = this.racks.get(rackName);
		if (rack) rack.reportCrashBeforeDeath(rackName);
	}

	/** Name of the rack process hosting the member (for the panel/log). */
	rackOf(name: string): string | undefined {
		return this.memberRack.get(name);
	}

	/** Rack process names already created. */
	rackNames(): string[] {
		return [...this.racks.keys()];
	}

	/** Hot-update session-level settings of the pool and every running rack (no process restart, no interrupting in-flight turns). */
	updateRuntimeSettings(next: {
		rackSize?: number;
		codemode?: boolean;
		readonlySandbox?: boolean;
		memberCompaction?: MemberCompactionSpec;
		memberExtensions?: string[];
		rackEnv?: Record<string, string | null>;
	}): void {
		if (typeof next.rackSize === "number" && Number.isFinite(next.rackSize) && next.rackSize >= 1) {
			this.options.rackSize = Math.floor(next.rackSize);
		}
		if (typeof next.codemode === "boolean") this.options.codemode = next.codemode;
		if (typeof next.readonlySandbox === "boolean") this.options.readonlySandbox = next.readonlySandbox;
		if (next.memberCompaction !== undefined) this.options.memberCompaction = { ...next.memberCompaction };
		if ("memberExtensions" in next) {
			this.options.memberExtensions = next.memberExtensions ? [...next.memberExtensions] : undefined;
		}
		if ("rackEnv" in next) {
			this.options.rackEnv = next.rackEnv ? { ...next.rackEnv } : undefined;
		}
		for (const rack of this.racks.values()) {
			rack.updateRuntimeSettings(next);
		}
	}

	/** Whether the rack hosting the member is still alive. */
	rackIsUp(name: string): boolean {
		const rackName = this.memberRack.get(name);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		return rack?.isUp ?? false;
	}

	/** Clear the member's assignment and dispose its in-rack session (used when firing / auto-releasing) without touching its session file. */
	forget(member: string): void {
		this.cancelIdleSessionEvict(member);
		this.evictedIdleMembers.delete(member);
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		rack?.unassign(member);
		rack?.forgetDir(member);
		rack?.setPendingRoleDistill(member, undefined);
		this.rolesToRefresh.delete(member);
		this.deferredReconciles.delete(member);
		this.pendingRoleDistill.delete(member);
		this.promptPermits.delete(member);
		this.memberSession.delete(member);
		this.memberSessionUnavailable.delete(member);
		this.memberRole.delete(member);
		this.memberDirs.delete(member);
		this.memberContexts.delete(member);
		this.memberReadOnlyTasks.delete(member);
		this.memberWriteScopes.delete(member);
		this.memberToolState.delete(member);
		this.memberRack.delete(member);
		// Actively dispose the departed member's in-memory AgentSession inside the rack subprocess (fail-closed via
		// `pendingDrops`/`unverifiedDrops` so a racing same-name rehire waits for disposal), and schedule empty-rack
		// reaping when no assigned members remain so OS RSS is returned immediately instead of leaking forever.
		if (rack) {
			this.scheduleMemberDrop(member, rack);
		}
		// Keep `this.generations` intact so `bindGeneration()` can still detect a same-name rehire generation bump.
	}

	shutdown(): void {
		void this.shutdownAndWait().catch(() => {});
	}

	/** Stop accepting new deliveries first, then wait for the current child process to really exit. On failure the process record is kept for a retry. */
	shutdownAndWait(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.closed = true;
		for (const timer of this.emptyRackTimers.values()) clearTimeout(timer);
		this.emptyRackTimers.clear();
		for (const timer of this.idleSessionTimers.values()) clearTimeout(timer);
		this.idleSessionTimers.clear();
		this.memberIdleSince.clear();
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
				this.deferredReconciles.clear();
				this.pendingRoleDistill.clear();
				this.generations.clear();
			})
			.finally(() => { this.shutdownPromise = undefined; });
		return this.shutdownPromise;
	}
}
