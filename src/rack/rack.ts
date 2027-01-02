/**
 * rack — the subprocess-side session host.
 *
 * One rack process runs N `AgentSession`s (in-process, not N pi CLI processes).
 * The foreground talks to it over JSONL: one JSON object per line, and the `id` field pairs responses.
 *
 * Protocol (foreground → rack)
 *   { id, type: "hello" }
 *   { id, type: "spawn",  name, cwd, sessionFile, role, tools?, systemPrompt? }
 *   { id, type: "prompt", name, text, streaming?: "steer" | "followUp" }
 *   { id, type: "abort",  name }
 *   { id, type: "say",    name, text }       —- append a user message without triggering a new turn
 *   { id, type: "status", name }
 *   { id, type: "dispose", name }
 *
 * Protocol (rack → foreground)
 *   { id, type: "reply",   ok, data?, error? }
 *   { type: "event", name, event }          —- session event stream
 *   { type: "fatal", error }
 */

import type {
	DefaultResourceLoader as DefaultResourceLoaderType,
	ExtensionAPI,
	ModelRuntime as ModelRuntimeType,
	SessionManager as SessionManagerType,
	SettingsManager as SettingsManagerType,
} from "@earendil-works/pi-coding-agent";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { normalizeWriteScopeList, type WriteScopeEntry } from "../workflow/brief.ts";
import { compactMalformedToolArgErrors, LiveContext, type FreshBlock } from "../extension/retention.ts";
import { appendCrashLog } from "../project/crash-log.ts";
import { createBoundedClose } from "./bounded-close.ts";
import {
	normalizeMemberExtensionAllowlist,
	selectAllowedMemberExtensionPaths,
	type ResolvedExtensionCandidate,
} from "./member-extensions.ts";

// Take over `process.stdout.write` before any user-level global extension loads:
// the private `writeProtocolLine` owns the JSONL protocol channel exclusively, and every other third-party extension's `console.log` / `stdout.write`
// is redirected to `stderr`, so noise can never corrupt protocol frames at the root.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
// Convert the anti-recursion environment variable passed in by the parent into an in-process global flag, then delete it from process.env at once:
// this keeps the in-process DefaultResourceLoader from loading ordon itself while scanning global extensions,
// and prevents members' bash-spawned test/build subprocesses from inheriting PI_ORDON_IN_RACK=1 and silently skipping the extension entry.
const rackProcessState = globalThis as typeof globalThis & { __piOrdonInRack?: boolean };
rackProcessState.__piOrdonInRack = true;
delete process.env.PI_ORDON_IN_RACK;
// Load the host `pi` process's `@earendil-works/pi-coding-agent` SDK when forwarded by `rackSpawnEnv`, falling back to
// package-local resolution. Delete the env var immediately so member bash subprocesses do not inherit it.
const hostSdkSpec = process.env.PI_ORDON_HOST_SDK?.trim();
delete process.env.PI_ORDON_HOST_SDK;
async function loadPiCodingAgent(): Promise<{
	sdk: typeof import("@earendil-works/pi-coding-agent");
	sdkEntryPath?: string;
}> {
	if (hostSdkSpec) {
		try {
			const target = hostSdkSpec.startsWith("file://") ? hostSdkSpec : pathToFileURL(hostSdkSpec).href;
			const sdk = (await import(target)) as typeof import("@earendil-works/pi-coding-agent");
			const sdkEntryPath = target.startsWith("file://") ? fileURLToPath(target) : hostSdkSpec;
			return { sdk, sdkEntryPath };
		} catch {
			// Fall back to package-local SDK if the host entry cannot be imported.
		}
	}
	let localEntryPath: string | undefined;
	try {
		const resolved = import.meta.resolve("@earendil-works/pi-coding-agent");
		if (resolved.startsWith("file://")) localEntryPath = fileURLToPath(resolved);
	} catch {
		// Ignore resolution error; fallback still loads the package normally.
	}
	return { sdk: await import("@earendil-works/pi-coding-agent"), sdkEntryPath: localEntryPath };
}
const { sdk: piCodingAgentSdk, sdkEntryPath } = await loadPiCodingAgent();
const {
	createAgentSession,
	createCodemodeExtension,
	DefaultPackageManager,
	DefaultResourceLoader,
	generateSummary,
	getAgentDir,
	loadProjectContextFiles,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} = piCodingAgentSdk;

/**
 * Mirror Pi CLI's HTTP dispatcher bootstrap inside the rack subprocess:
 * `rack.ts` spawns directly via `node` and calls `createAgentSession()` without passing through `pi`'s CLI entry,
 * so without calling `configureHttpDispatcher()` here, Node's global `fetch()` ignores `HTTP_PROXY`/`HTTPS_PROXY`
 * and Pi's `httpProxy`/`httpIdleTimeoutMs` settings (failing with `AggregateError (ETIMEDOUT)` on proxied providers).
 */
async function initRackHttpDispatcher(entryPath: string | undefined): Promise<void> {
	if (!entryPath) return;
	const dispatcherPath = join(dirname(entryPath), "core", "http-dispatcher.js");
	if (!existsSync(dispatcherPath)) return;
	try {
		const mod = (await import(pathToFileURL(dispatcherPath).href)) as {
			applyHttpProxySettings?: (httpProxy?: string) => void;
			configureHttpDispatcher?: (timeoutMs?: number) => void;
		};
		let httpProxy: string | undefined;
		let httpIdleTimeoutMs: number | undefined;
		try {
			const settings = SettingsManager.create(process.cwd(), getAgentDir()) as {
				getHttpProxy?: () => string | undefined;
				getHttpIdleTimeoutMs?: () => number | undefined;
			};
			httpProxy = settings.getHttpProxy?.();
			httpIdleTimeoutMs = settings.getHttpIdleTimeoutMs?.();
		} catch {
			// Unreadable Pi settings still configure the EnvHttpProxyAgent dispatcher with default timeout.
		}
		mod.applyHttpProxySettings?.(httpProxy);
		// Undici's EnvHttpProxyAgent does not expand wildcard entries like `127.*` in NO_PROXY; ensure explicit loopback
		// hosts (`127.0.0.1`, `localhost`, `::1`) always bypass HTTP(S)_PROXY so local providers/mocks stay directly reachable.
		if (
			process.env.HTTP_PROXY?.trim() ||
			process.env.http_proxy?.trim() ||
			process.env.HTTPS_PROXY?.trim() ||
			process.env.https_proxy?.trim()
		) {
			const rawNoProxy = process.env.no_proxy?.trim() || process.env.NO_PROXY?.trim() || "";
			const parts = rawNoProxy ? rawNoProxy.split(",").map((p) => p.trim()).filter(Boolean) : [];
			const lower = new Set(parts.map((p) => p.toLowerCase()));
			for (const host of ["127.0.0.1", "localhost", "::1"]) {
				if (!lower.has(host)) parts.push(host);
			}
			const joined = parts.join(",");
			process.env.NO_PROXY = joined;
			process.env.no_proxy = joined;
		}
		mod.configureHttpDispatcher?.(httpIdleTimeoutMs);
	} catch {
		// Keep running if an older or custom Pi SDK does not ship core/http-dispatcher.js.
	}
}
await initRackHttpDispatcher(sdkEntryPath);
import { createMemberTools } from "../tools/member/index.ts";
import {
	buildCompactedCloneSeed,
	CLONE_INLINE_TOKEN_LIMIT,
	CLONE_SEED_TYPE,
	CLONE_SUMMARY_INPUT_TOKEN_CAP,
	estimateTextTokens,
	extractCloneKnowledge,
	finalizeCloneSeedSessionFile,
	readPendingCloneCompaction,
	ROLE_RESET_TYPE,
	runExplorerDistillReset,
	type CloneSeedMeta,
	type PendingCloneCompaction,
} from "../workflow/clone-seed.ts";
import { redactCommandSecrets } from "../workflow/report.ts";
import {
	appendTextToToolResultContent,
	normalizeStoredPlan,
	PlanReminderTracker,
	selectUnfinishedPlanTask,
	type TaskPlanSnapshot,
} from "../workflow/task-plan.ts";
import {
	isRecognizedVerificationCommand,
	isTrustworthyVerificationCommand,
} from "../workflow/verification.ts";
import { filterMemberSkills, isThinkingLevel, isValidSkillList, normalizeSkillNames } from "./model-spec.ts";
import { summarizeSessionUsage } from "./model-cost.ts";
import {
	attachMemberCwdBlock,
	overrideSystemPreambleSections,
	projectRootFromOrdonRoot,
	ROLE_PREAMBLES,
	stabilizeMemberSystemPromptOptions,
	stripSystemCwdSections,
	teamNameFromOrdonRoot,
} from "./member-cwd.ts";
import {
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	readDiskManagerWaitOwnership,
	readDiskRunningBgTaskIds,
	readDiskTaskLedger,
	resetDiskMemberWfChangesBaseline,
} from "./member-tasks.ts";
import { disposeMemberTasksWorker, readMemberTasksAsync } from "./member-tasks-async.ts";
import {
	BASH_ADMIT_RPC_TIMEOUT_MS,
	BILI_TOOL_NAMES,
	boundToolStartArgs,
	buildWaitBarrierEvent,
	checkMemberWait,
	checkPostDoneToolCall,
	checkReadOnlyRoleToolCall,
	createPromptGate,
	createSteerQueue,
	computeExplorerDistillTimeoutMs,
	computeExplorerSeedMaxChars,
	CONTEXT_RESET_TYPE,
	MAX_PROTOCOL_FRAME_CHARS,
	MEMBER_RPC_TIMEOUT_MS,
	memberLanguageOf,
	memberWaitNeedsHostNotice,
	memberWaitTimeoutMsOf,
	memberRpcTimeoutReply,
	memberRpcCancelReply,
	memberRpcNotSentReply,
	sealDeliveredTurn,
	shouldDeferAndSealDoneReport,
	shouldFinishTurnEarly,
	toolsForRole as defaultToolsForRole,
	type InflightPrompt,
	type MemberContextBlock,
	computeCompactionReserveTokens,
	isBiliExtension,
	isBiliPackageSource,
	isBiliToolName,
	type MemberCompactionSpec,
	type MemberRpcPayload,
	resolveConfiguredModelForMember,
	type MemberRpcReply,
	type RackEvent,
	normalizeMemberCompaction,
	redactSessionMessageForPersistence,
	resolveOrdonRoot,
	resolveRoleCompactionSpec,
	serializeBoundedProtocolFrame,
	sliceInflightAnswers,
	type SlicedPromptAnswer,
} from "./rack-protocol.ts";
import { SessionTraceTracker } from "./trace-extract.ts";
import {
	authorizeExecutionToolCall,
	deriveExecutionPolicy,
	worktreeTaskIdFromCwd,
	type ExecutionTaskSnapshot,
} from "./worktree-guard.ts";
import { isLightweightBashCommand, wrapLowPriorityBashCommand } from "../workflow/bash-admission.ts";

/** An explicit tool set wins (minus bili tools when bili is disabled); other sessions allow tools by the codemode switch and the Bili extension. */
function toolsForRole(
	role: string | undefined,
	explicit: unknown,
	loader: DefaultResourceLoaderType,
	enableCodemode: boolean,
	enableBili: boolean,
): string[] {
	if (Array.isArray(explicit)) {
		const list = explicit.map(String);
		return enableBili ? list : list.filter((tool) => !isBiliToolName(tool));
	}
	const base = defaultToolsForRole(role);
	const tools = enableCodemode ? base : base.filter((tool) => tool !== "codemode");
	const hasBili = enableBili && loader.getExtensions().extensions.some((ext) => isBiliExtension(ext));
	return hasBili ? [...tools, ...BILI_TOOL_NAMES] : tools;
}

function stripBiliFromSettingsObject<T extends { packages?: unknown; extensions?: unknown }>(settings: T): T {
	const hasBiliPkg = Array.isArray(settings.packages) && settings.packages.some((item) => isBiliPackageSource(item));
	const hasBiliExt = Array.isArray(settings.extensions) && settings.extensions.some((item) => isBiliPackageSource(item));
	if (!hasBiliPkg && !hasBiliExt) return settings;
	return {
		...settings,
		...(hasBiliPkg ? { packages: (settings.packages as unknown[]).filter((item) => !isBiliPackageSource(item)) } : {}),
		...(hasBiliExt ? { extensions: (settings.extensions as unknown[]).filter((item) => !isBiliPackageSource(item)) } : {}),
	};
}

/**
 * Build a `SettingsManager` proxy with a context-compaction ceiling (and optional `bili` package/extension suppression) for member sessions:
 * - never modifies the user's on-disk `~/.pi/agent/settings.json`;
 * - when `allowBili === false` (e.g. `explorer` or `memberCompaction.bili: false`), strips `billion-context` / `bili` from
 *   `packages` and `extensions` before `DefaultResourceLoader` resolves them, preventing `bili` from even initializing or injecting skills/prompts;
 * - derives `reserveTokens` dynamically from the active model's `contextWindow`, following the new window when the model switches;
 * - delegates every other method verbatim to the original `SettingsManager`.
 */
function createMemberSettingsManager(
	cwd: string,
	agentDir: string,
	compaction: MemberCompactionSpec,
	allowBili = true,
): SettingsManagerType {
	const base = SettingsManager.create(cwd, agentDir);
	const hasRatio = typeof compaction.triggerRatio === "number" && compaction.triggerRatio > 0 && compaction.triggerRatio < 1;
	const hasCap = typeof compaction.maxTokens === "number" && compaction.maxTokens > 0;
	if (!hasRatio && !hasCap && allowBili) return base;
	type CompactionModelArg = Parameters<SettingsManagerType["getCompactionSettings"]>[0] & { contextWindow?: number };
	return new Proxy(base, {
		get(target, prop) {
			if (!allowBili) {
				if (prop === "getGlobalSettings") {
					return () => stripBiliFromSettingsObject(target.getGlobalSettings());
				}
				if (prop === "getProjectSettings") {
					return () => stripBiliFromSettingsObject(target.getProjectSettings());
				}
				if (prop === "getPackages") {
					return () => target.getPackages().filter((entry) => !isBiliPackageSource(entry));
				}
				if (prop === "getExtensionPaths") {
					return () => target.getExtensionPaths().filter((entry) => !isBiliPackageSource(entry));
				}
			}
			if (!allowBili && (hasRatio || hasCap) && prop === "getCompactionEnabled") {
				// Global `~/.pi/agent/settings.json` often sets `compaction.enabled: false` for `billion-context`.
				// When bili is stripped (e.g. `explorer`), explicitly re-enable Pi native compaction so the safety cap fires.
				return () => true;
			}
			if ((hasRatio || hasCap) && prop === "getCompactionReserveTokens") {
				return (model?: CompactionModelArg) => {
					const baseReserve = target.getCompactionReserveTokens(model);
					const keepRecent = target.getCompactionKeepRecentTokens(model);
					return computeCompactionReserveTokens(model?.contextWindow, baseReserve, keepRecent, compaction);
				};
			}
			if ((hasRatio || hasCap) && prop === "getCompactionSettings") {
				return (model?: CompactionModelArg) => {
					const current = target.getCompactionSettings(model);
					return {
						...current,
						...(!allowBili ? { enabled: true } : {}),
						reserveTokens: computeCompactionReserveTokens(
							model?.contextWindow,
							current.reserveTokens,
							current.keepRecentTokens,
							compaction,
						),
					};
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

interface SessionEntry {
	name: string;
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	modelRuntime: ModelRuntimeType;
	busy: boolean;
	/** Whether this turn emitted a collaboration action awaiting a reply (talk / report(blocker) / create_task); cleared by report(done) or when a new run starts. */
	awaitingReply?: boolean;
	wait?: { deadline: number; notifyHost?: boolean; timer?: ReturnType<typeof setTimeout> };
	stopping?: boolean;
	stopVersion?: number;
	promptGate: ReturnType<typeof createPromptGate>;
	/** Multi-way steer texts buffered while the member runs, merged into one one-shot injection at the turn_end boundary. */
	pendingSteers: ReturnType<typeof createSteerQueue>;
	/** The `agent_settled` hook already queued the fallback steer continuation, so this `forwardEvent` must not close the task early or emit settled. */
	drainingSteer?: boolean;
	/** Set when the member submits `deliver` / `report(kind="done")` on its sole active task: blocks further tool calls and terminates the turn immediately without an extra stop-tail LLM round until `agent_settled` or a new steer/prompt. */
	doneSealedTaskId?: string;
	/** True during an internal explorer post-task context distillation turn (suppresses tool calls, re-anchor, and normal task events while preserving usage). */
	distilling?: boolean;
	/** Resolves once an in-flight explorer distillation has reset the session and replayed every parked delivery. */
	distillDone?: Promise<void>;
	/** `say` notifications received during an explorer distillation, appended to the clean root branch after the reset. */
	distillParkedSays?: string[];
	/** Role bound to this session (e.g. manager, worker, reviewer, explorer). */
	role: string;
	/** Non-escalated sole-task `report(done)` events held until `agent_settled` (emitted right after final `usage` and before `settled`). */
	deferredDoneReports: RackEvent[];
	/**
	 * Assignments without a receipt yet: promptId → its original text and the message index at delivery time.
	 *
	 * The original text and index are kept so replies can be **taken per assignment**: several may be inserted in one turn, and once they all settle
	 * `getLastAssistantText()` only holds the last one, leaving the earlier ones with someone else's reply.
	 */
	inflight: Map<string, InflightPrompt>;
	/** Generation (report H3): re-hiring the same name carries a new generation in the spawn command, so the old session must be dropped first. */
	generation: number;
	/** Working directory the session currently sits in (swapped by the worktree of a parallel write task). */
	cwd: string;
	modelSpec?: string;
	thinkingSpec?: string;
	codemode?: boolean;
	readonlySandbox?: boolean;
	compactionKey?: string;
	checkout?: { lockFile: string; db: DatabaseSync };
	trace: SessionTraceTracker;
}

const sessions = new Map<string, SessionEntry>();

function reconciledUsageOf(entry: SessionEntry): {
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	cost: number;
} {
	const reconciled = summarizeSessionUsage(entry.session.sessionManager.getEntries(), entry.modelRuntime);
	if (reconciled) {
		return { tokens: reconciled.usage, cost: reconciled.cost };
	}
	const stats = entry.session.getSessionStats();
	return { tokens: stats.tokens, cost: stats.cost };
}
/** Reuse the turn tracker by `(name, generation)`, keeping idleMs and the previous-turn baseline across worktree directory switches. */
const memberTraces = new Map<string, SessionTraceTracker>();

function traceFor(name: string, generation: number): SessionTraceTracker {
	const key = `${name}:${generation}`;
	let tracker = memberTraces.get(key);
	if (!tracker) {
		tracker = new SessionTraceTracker();
		memberTraces.set(key, tracker);
	}
	return tracker;
}

function clearTracesOf(name: string): void {
	const prefix = `${name}:`;
	for (const key of memberTraces.keys()) {
		if (key.startsWith(prefix)) memberTraces.delete(key);
	}
}
/** A stored `[ORDON ACTIVE]` block also carries the host's monotonic one-shot `reanchorSeq`. */
type StoredContext = FreshBlock & { reanchorSeq?: number };
/** Member's latest `[ORDON ACTIVE]` block (pushed by the foreground, not persisted, frozen within one run). */
const memberContexts = new Map<string, StoredContext | null>();
/** Member → highest `reanchorSeq` already consumed by a model request, so a replayed cached block cannot re-arm it. */
const consumedReanchorSeq = new Map<string, number>();
/** Whether the member's current task is a read-only analysis task (`create_task({ readOnly: true })`, toggled live without rebuilding the session). */
const memberReadOnlyTasks = new Map<string, boolean>();
/** Member → declared `writeScope` patterns of the current task (synced via `spawn`/`rebind`/`task-mode`). */
const memberWriteScopes = new Map<string, WriteScopeEntry[]>();
/** Task id whose isolated task worktree has just been delivered and must stay frozen while awaiting review (auto-cleared once `tasks.json` flips back to `active`/`queued` on rework). */
const memberDeliveredFrozenTasks = new Map<string, string>();
// Large teams (50-100+ members with rehires/dense racks) may host dozens of sessions per rack: keep a generous LRU ceiling so active members never evict each other; `memberLive.clear(name)` releases them when stopped.
const memberLive = new LiveContext({ maxTrackedSessions: 256 });
let closingSessions: Promise<void> | undefined;
let inputClosed = false;

interface PendingHostRpc {
	name: string;
	generation: number;
	/** The request id travels back into the cancel reply, so a model-visible `unknown` can be correlated with the request it belongs to. */
	requestId?: string;
	resolve: (reply: MemberRpcReply) => void;
	timer: ReturnType<typeof setTimeout>;
}

const pendingHostRpcs = new Map<string, PendingHostRpc>();
let hostRpcSeq = 0;

function cancelPendingHostRpcs(filter?: (item: PendingHostRpc) => boolean, reason = "The foreground connection closed or the session was aborted."): void {
	for (const [rpcId, item] of pendingHostRpcs) {
		if (filter && !filter(item)) continue;
		clearTimeout(item.timer);
		pendingHostRpcs.delete(rpcId);
		// An entry only lives in this map **after** `send()` accepted it (`send` failures resolve and delete immediately), so a cancellation here always means
		// "already sent, outcome unknown": the host may still be running it or may already have persisted, and it must never read as an explicit refusal to retry.
		item.resolve(memberRpcCancelReply(reason, item.requestId));
	}
}

function callHostRpc(
	name: string,
	generation: number,
	request: MemberRpcPayload,
	options?: { timeoutMs?: number },
): Promise<MemberRpcReply> {
	if (inputClosed || closingSessions) {
		return Promise.resolve(memberRpcNotSentReply("The foreground connection is closed or the rack is shutting down.", request.requestId));
	}
	const timeoutMs = options?.timeoutMs ?? MEMBER_RPC_TIMEOUT_MS;
	const rpcId = `mrpc-${++hostRpcSeq}`;
	return new Promise<MemberRpcReply>((resolve) => {
		const timer = setTimeout(() => {
			pendingHostRpcs.delete(rpcId);
			resolve(memberRpcTimeoutReply(timeoutMs, request.requestId));
		}, timeoutMs);
		pendingHostRpcs.set(rpcId, { name, generation, ...(request.requestId ? { requestId: request.requestId } : {}), resolve, timer });
		if (!send({ type: "member_rpc", rpcId, name, request })) {
			clearTimeout(timer);
			pendingHostRpcs.delete(rpcId);
			resolve(memberRpcNotSentReply("The foreground did not pick up this request (connection lost before it was sent).", request.requestId));
		}
	}).then((reply) => {
		const entry = sessions.get(name);
		if (entry && entry.generation === generation) {
			if (
				(reply.ok && (request.kind === "talk" || request.kind === "create_wf")) ||
				reply.details?.status === "pending"
			) {
				entry.awaitingReply = true;
			}
		}
		return reply;
	});
}

const activeBashLeases = new Map<string, { name: string; generation: number; leaseId: string; untracked?: boolean }>();
let bashLeaseSeq = 0;
/** Only issue `bash_admit` RPCs once the host explicitly advertises `supportsBashAdmit: true` (prevents 10m hangs against an older un-reloaded foreground). */
let hostSupportsBashAdmit = false;

function bashLeaseScopeKey(name: string, generation: number, toolCallId: string): string {
	return `${name}#${generation}:${toolCallId}`;
}

function sendBashLeaseRelease(name: string, generation: number, leaseId: string): void {
	if (inputClosed || closingSessions) return;
	void callHostRpc(
		name,
		generation,
		{
			kind: "bash_admit",
			requestId: `rel-${leaseId}`,
			generation,
			action: "release",
			leaseId,
		},
		{ timeoutMs: 10_000 },
	).catch(() => {});
}

function releaseBashLease(
	name: string,
	generation: number | undefined,
	toolCallId: string | undefined,
	toolName?: string,
): void {
	if (generation !== undefined && toolCallId) {
		const key = bashLeaseScopeKey(name, generation, toolCallId);
		const lease = activeBashLeases.get(key);
		if (!lease) return;
		activeBashLeases.delete(key);
		sendBashLeaseRelease(lease.name, lease.generation, lease.leaseId);
		return;
	}
	// Fallback when `toolCallId` was missing: release the oldest untracked lease for this member/generation on bash completion.
	if (!toolCallId && (toolName === undefined || toolName === "bash")) {
		for (const [key, lease] of activeBashLeases) {
			if (lease.name !== name || !lease.untracked) continue;
			if (generation !== undefined && lease.generation !== generation) continue;
			activeBashLeases.delete(key);
			sendBashLeaseRelease(lease.name, lease.generation, lease.leaseId);
			return;
		}
	}
}

function releaseMemberBashLeasesInRack(name: string): void {
	for (const [key, lease] of [...activeBashLeases.entries()]) {
		if (lease.name !== name) continue;
		activeBashLeases.delete(key);
		sendBashLeaseRelease(lease.name, lease.generation, lease.leaseId);
	}
}

function normalizeContextBlock(raw: unknown): StoredContext | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Partial<MemberContextBlock> & { reanchorSeq?: unknown };
	if (typeof rec.state !== "string" || typeof rec.scope !== "string") return null;
	let taskScopeEntries: Record<string, string> | undefined;
	if (rec.taskScopeEntries && typeof rec.taskScopeEntries === "object" && !Array.isArray(rec.taskScopeEntries)) {
		taskScopeEntries = {};
		for (const [k, v] of Object.entries(rec.taskScopeEntries)) {
			if (typeof v === "string") taskScopeEntries[k] = v;
		}
	}
	const reanchorSeq =
		typeof rec.reanchorSeq === "number" && Number.isFinite(rec.reanchorSeq) && rec.reanchorSeq > 0
			? Math.floor(rec.reanchorSeq)
			: undefined;
	return {
		state: rec.state,
		scope: rec.scope,
		...(typeof rec.lazyScope === "string" ? { lazyScope: rec.lazyScope } : {}),
		...(typeof rec.taskScopeBase === "string" ? { taskScopeBase: rec.taskScopeBase } : {}),
		...(taskScopeEntries !== undefined ? { taskScopeEntries } : {}),
		...(typeof rec.notesSig === "string" ? { notesSig: rec.notesSig } : {}),
		...(rec.reanchor === true ? { reanchor: true } : {}),
		...(reanchorSeq !== undefined ? { reanchorSeq } : {}),
	};
}

/**
 * Normalize an incoming context frame and apply the one-shot reanchor sequence rules:
 * - a sequence already consumed by a model request is a replay of the host's cached block, so strip the marker;
 * - an unconsumed one-shot reanchor must not be silently wiped by a later broadcast (reanchor: false).
 */
function incomingMemberContext(name: string, raw: unknown): StoredContext | null {
	const next = normalizeContextBlock(raw);
	if (!next) return null;
	const consumed = consumedReanchorSeq.get(name) ?? 0;
	if (next.reanchor === true && next.reanchorSeq !== undefined && next.reanchorSeq <= consumed) {
		delete next.reanchor;
		delete next.reanchorSeq;
	}
	const prev = memberContexts.get(name) ?? null;
	if (prev?.reanchor && next.reanchor !== true) {
		next.reanchor = true;
		if (prev.reanchorSeq !== undefined) next.reanchorSeq = prev.reanchorSeq;
	}
	return next;
}

function extractToolResultText(content: unknown, maxChars = 16_384): string {
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as { type?: unknown; text?: unknown };
		if (b.type === "text" && typeof b.text === "string") {
			text += (text ? "\n" : "") + b.text;
		}
	}
	const redacted = redactCommandSecrets(text);
	return redacted.length > maxChars ? redacted.slice(-maxChars) : redacted;
}

/** Attach the same `LiveContext` to a member session as boss uses: align the role's first-paragraph persona, keep `<cwd>` out of the stable system prompt, and put the real directory in the trailing dynamic block (re-anchored the moment it changes). */
function createMemberContextExtension(
	name: string,
	generation: number,
	sessionCwd: string,
	projectRoot?: string,
	role?: string,
	listOwnOpenTasks?: () => Array<{ taskId: string; state?: string; plan?: TaskPlanSnapshot }>,
	onExtensionApi?: (pi: ExtensionAPI) => void,
) {
	return (pi: ExtensionAPI): void => {
		onExtensionApi?.(pi);
		const trace = traceFor(name, generation);
		const planReminder = new PlanReminderTracker();
		const pendingBashVerifications = new Map<string, { command: string; startedAt: number }>();
		const rolePreamble = role && Object.hasOwn(ROLE_PREAMBLES, role)
			? ROLE_PREAMBLES[role as keyof typeof ROLE_PREAMBLES]
			: undefined;
		pi.on("turn_start", () => {
			planReminder.onTurnStart();
		});
		pi.on("before_agent_start", (event, ctx) => {
			if (!memberContexts.get(name)) return;
			stabilizeMemberSystemPromptOptions(event.systemPromptOptions, ctx?.cwd || sessionCwd, projectRoot);
		});
		pi.on("context_with_system", (event, ctx) => {
			const rawFresh = memberContexts.get(name) ?? null;
			const isDistilling = sessions.get(name)?.distilling === true;
			let baseMessages = compactMalformedToolArgErrors(event.messages as Array<Record<string, unknown>>);
			if (rawFresh) {
				baseMessages = stripSystemCwdSections(baseMessages);
			}
			if (rolePreamble) {
				baseMessages = overrideSystemPreambleSections(baseMessages, rolePreamble);
			}
			const fresh = attachMemberCwdBlock(
				isDistilling && rawFresh ? { ...rawFresh, reanchor: false } : rawFresh,
				ctx?.cwd || sessionCwd,
			);
			const frozen = isDistilling ? memberLive.replayFrozen(name, baseMessages) : null;
			const messages = frozen ?? memberLive.apply(name, baseMessages, fresh);
			trace.onContext(messages, frozen ? false : memberLive.didReanchor(name));
			// reanchor is a one-shot signal: reset right after the first consumption, while lazyScope and the pure task-convergence metadata are kept so the next turn is not misjudged as dirty.
			if (!isDistilling && rawFresh?.reanchor) {
				if (rawFresh.reanchorSeq !== undefined) {
					consumedReanchorSeq.set(name, Math.max(consumedReanchorSeq.get(name) ?? 0, rawFresh.reanchorSeq));
				}
				memberContexts.set(name, {
					state: rawFresh.state,
					scope: rawFresh.scope,
					...(rawFresh.lazyScope !== undefined ? { lazyScope: rawFresh.lazyScope } : {}),
					...(rawFresh.taskScopeBase !== undefined ? { taskScopeBase: rawFresh.taskScopeBase } : {}),
					...(rawFresh.taskScopeEntries !== undefined ? { taskScopeEntries: rawFresh.taskScopeEntries } : {}),
					...(rawFresh.notesSig !== undefined ? { notesSig: rawFresh.notesSig } : {}),
				});
			}
			return { messages: messages as typeof event.messages };
		});
		pi.on("tool_call", (event) => {
			const entry = sessions.get(name);
			if (!entry || entry.generation !== generation) return undefined;
			if (entry.distilling) {
				return {
					block: true,
					reason: "Context distillation turn: reply in plain text only, do not call any tools.",
				};
			}
			const postDone = checkPostDoneToolCall(entry.doneSealedTaskId, event as { toolName?: string });
			if (postDone) return postDone;
			if (event.toolName === "bash" && typeof event.toolCallId === "string" && event.toolCallId) {
				const inputObj = event.input as { command?: unknown; cmd?: unknown } | undefined;
				const rawCmd =
					typeof inputObj?.command === "string"
						? inputObj.command
						: typeof inputObj?.cmd === "string"
							? inputObj.cmd
							: "";
				if (rawCmd && isTrustworthyVerificationCommand(rawCmd)) {
					if (isRecognizedVerificationCommand(rawCmd)) {
						pendingBashVerifications.set(event.toolCallId, { command: rawCmd, startedAt: Date.now() });
					}
				}
			}
			return undefined;
		});
		pi.on("tool_result", (event, ctx) => {
			const payload = trace.onToolResult(event);
			if (payload) {
				payload.sessionId = ctx?.sessionManager?.getSessionId?.() ?? sessions.get(name)?.session.sessionId;
				send({ type: "event", name, event: { kind: "turn_trace", generation, trace: payload } });
			}
			const entry = sessions.get(name);
			if (
				entry &&
				entry.generation === generation &&
				!entry.distilling &&
				event.toolName === "bash" &&
				typeof event.toolCallId === "string"
			) {
				const tracked = pendingBashVerifications.get(event.toolCallId);
				if (tracked) {
					pendingBashVerifications.delete(event.toolCallId);
					const durationMs = Math.max(0, Date.now() - tracked.startedAt);
					const outputTail = extractToolResultText(event.content);
					send({
						type: "event",
						name,
						event: {
							kind: "verification_observed",
							generation,
							command: redactCommandSecrets(tracked.command),
							cwd: ctx?.cwd || entry.cwd || sessionCwd,
							ok: !event.isError,
							durationMs,
							...(outputTail ? { outputTail } : {}),
						},
					});
				}
			}
			if (!listOwnOpenTasks || !entry || entry.generation !== generation || entry.distilling) return undefined;
			const reminder = planReminder.maybeBuildReminder(
				{
					toolName: event.toolName,
					parentToolCallId: event.parentToolCallId,
					isError: event.isError,
					content: event.content,
				},
				() => {
					try {
						const open = listOwnOpenTasks().filter(
							(t) => t.state === undefined || t.state === "active" || t.state === "queued",
						);
						return selectUnfinishedPlanTask(open);
					} catch {
						return undefined;
					}
				},
			);
			if (reminder) {
				return {
					content: appendTextToToolResultContent(event.content, reminder),
					...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
				};
			}
			return undefined;
		});
		pi.on("turn_end", (event) => {
			if (event?.outcome === "aborted") return;
			const msg = event?.message as { stopReason?: unknown } | undefined;
			if (msg?.stopReason === "aborted") return;
			const entry = sessions.get(name);
			if (!entry || entry.generation !== generation) return;
			// Steers parked during an explorer distillation are relayed only after the reset (never into the distillation turn).
			if (entry.distilling) return;
			planReminder.onTurnEnd();
			flushPendingSteers(entry, "turn_end");
		});
		pi.on("agent_settled", (event) => {
			pendingBashVerifications.clear();
			const entry = sessions.get(name);
			if (!entry || entry.generation !== generation) return;
			// A distillation turn (including its timeout abort) must neither relay nor drop parked steers.
			if (entry.distilling) return;
			if (event?.aborted) {
				entry.pendingSteers.clear();
				entry.drainingSteer = false;
				return;
			}
			flushPendingSteers(entry, "settled");
		});
		// Do not clear unconditionally on agent_settled: the status block holds only slow-changing structure and this member's tasks, staying frozen in place across turns to keep the prefix cache;
		// new assignments/settlements/notes/board edits re-anchor via reanchor or a scope change, while compaction or branch switches still clear it.
		pi.on("session_compact", (event, ctx) => {
			memberLive.clear(name);
			resetDiskMemberWfChangesBaseline(undefined, name);
			planReminder.onCompacted();
			const payload = trace.onCompaction(event?.compactionEntry, {
				sessionId: ctx?.sessionManager?.getSessionId?.() ?? sessions.get(name)?.session.sessionId,
			});
			if (payload) send({ type: "event", name, event: { kind: "turn_trace", generation, trace: payload } });
		});
		pi.on("session_tree", (event, ctx) => {
			memberLive.clear(name);
			resetDiskMemberWfChangesBaseline(undefined, name);
			planReminder.reset();
			const payload = trace.onBranchSummary(event?.summaryEntry, {
				sessionId: ctx?.sessionManager?.getSessionId?.() ?? sessions.get(name)?.session.sessionId,
			});
			if (payload) send({ type: "event", name, event: { kind: "turn_trace", generation, trace: payload } });
		});
	};
}

/** Attach a tool_call boundary guard to read-only/management roles (catching `mcp__*` and write tools that bypass ROLE_TOOLS through codemode). */
function createRoleToolGateExtension(role: string) {
	return (pi: ExtensionAPI): void => {
		pi.on("tool_call", (event) => {
			return checkReadOnlyRoleToolCall(role, event as { toolName?: string });
		});
	};
}

function createWorktreeGuardExtension(
	name: string,
	generation: number,
	cwd: string,
	hasWorktreeLock: boolean,
	role: string,
	projectRoot: string | undefined,
	teamName: string | undefined,
	enableReadonlySandbox: boolean,
	listOwnOpenTasks: () => ExecutionTaskSnapshot[],
	ownWorktreesDir?: string,
) {
	return (pi: ExtensionAPI): void => {
		pi.on("tool_call", async (event) => {
			const record = event as {
				toolName?: string;
				toolCallId?: string;
				input?: Record<string, unknown>;
				args?: Record<string, unknown>;
			};
			const argBag = record.input ?? record.args;
			const cmdKey =
				argBag && typeof argBag.command === "string"
					? "command"
					: argBag && typeof argBag.cmd === "string"
						? "cmd"
						: undefined;
			const rawCommand = record.toolName === "bash" && cmdKey ? (argBag![cmdKey] as string) : undefined;
			let openTasks: ExecutionTaskSnapshot[] = [];
			let ledgerUnreadable = false;
			try {
				openTasks = listOwnOpenTasks();
			} catch {
				ledgerUnreadable = true;
			}
			const policy = deriveExecutionPolicy({
				actor: { kind: "member", name, role, generation },
				cwd,
				...(projectRoot ? { repoRoot: projectRoot } : {}),
				...(teamName ? { teamName } : {}),
				hasWorktreeLock,
				...(ownWorktreesDir ? { ownWorktreesDir } : {}),
				openTasks,
				...(memberWriteScopes.get(name) ? { writeScope: memberWriteScopes.get(name) } : {}),
				sessionReadOnlyTask: memberReadOnlyTasks.get(name) === true,
				...(memberDeliveredFrozenTasks.get(name)
					? { sessionDeliveredFrozenWorktreeId: memberDeliveredFrozenTasks.get(name) }
					: {}),
				ledgerUnreadable,
				enableReadonlySandbox,
			});
			// Clear stale in-memory delivered latch once the live ledger confirms the worktree is no longer frozen.
			if (!ledgerUnreadable && !policy.deliveredFrozen && policy.taskWorktreeId && memberDeliveredFrozenTasks.get(name) === policy.taskWorktreeId) {
				memberDeliveredFrozenTasks.delete(name);
			}
			const verdict = authorizeExecutionToolCall(policy, record);
			if (verdict) return verdict;
			if (rawCommand !== undefined && cmdKey && argBag && !isLightweightBashCommand(rawCommand)) {
				if (hostSupportsBashAdmit) {
					const leaseId = `bl-${++bashLeaseSeq}`;
					const hasToolCallId = typeof record.toolCallId === "string" && record.toolCallId.length > 0;
					const leaseKey = hasToolCallId
						? bashLeaseScopeKey(name, generation, record.toolCallId!)
						: `${name}#${generation}:untracked:${leaseId}`;
					activeBashLeases.set(leaseKey, { name, generation, leaseId, ...(!hasToolCallId ? { untracked: true } : {}) });
					const redactedSummary = redactCommandSecrets(rawCommand).replace(/\s+/g, " ").trim().slice(0, 240);
					const admitReply = await callHostRpc(
						name,
						generation,
						{
							kind: "bash_admit",
							requestId: leaseId,
							generation,
							action: "acquire",
							leaseId,
							...(redactedSummary ? { command: redactedSummary } : {}),
							cwd,
						},
						{ timeoutMs: BASH_ADMIT_RPC_TIMEOUT_MS },
					);
					if (!admitReply.ok) {
						if (activeBashLeases.get(leaseKey)?.leaseId === leaseId) {
							activeBashLeases.delete(leaseKey);
						}
						if (admitReply.details?.status === "unknown") {
							sendBashLeaseRelease(name, generation, leaseId);
						}
						const allowDegrade =
							(admitReply.details?.noHandler === true || admitReply.details?.unsupported === true) &&
							!inputClosed &&
							!closingSessions &&
							!sessions.get(name)?.stopping;
						if (!allowDegrade) {
							return { block: true, reason: admitReply.text || "bash command cancelled before execution" };
						}
					} else if (activeBashLeases.get(leaseKey)?.leaseId !== leaseId) {
						sendBashLeaseRelease(name, generation, leaseId);
						return { block: true, reason: "bash command cancelled before execution" };
					}
				}
				const currentCmd = argBag[cmdKey];
				if (typeof currentCmd === "string") {
					argBag[cmdKey] = wrapLowPriorityBashCommand(currentCmd);
				}
			}
			return undefined;
		});
		pi.on("tool_execution_end", (event) => {
			const rec = event as { toolCallId?: string; toolName?: string };
			releaseBashLease(name, generation, typeof rec.toolCallId === "string" ? rec.toolCallId : undefined, rec.toolName);
		});
		pi.on("tool_result", (event) => {
			const rec = event as { toolCallId?: string; toolName?: string };
			releaseBashLease(name, generation, typeof rec.toolCallId === "string" ? rec.toolCallId : undefined, rec.toolName);
		});
	};
}

/** Reuse the ModelRuntime by agentDir and config file timestamp, cutting cold-start cost when one rack builds several sessions. */
let cachedModelRuntime: { key: string; promise: Promise<ModelRuntimeType> } | undefined;

function fileStamp(path: string): string {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

function extensionsDirStamp(dirPath: string): string {
	try {
		const dirStat = statSync(dirPath, { bigint: true });
		if (!dirStat.isDirectory()) return "not-dir";
		const names = readdirSync(dirPath).sort();
		const parts: string[] = [`${dirStat.mtimeNs}`];
		for (const entryName of names) {
			const full = join(dirPath, entryName);
			try {
				const st = statSync(full, { bigint: true });
				if (st.isDirectory()) {
					// Include child manifest and default index files so adding/editing an entry inside `extensions/<pkg>/` invalidates immediately.
					parts.push(
						`${entryName}/:${st.mtimeNs}:${fileStamp(join(full, "package.json"))}:${fileStamp(join(full, "index.ts"))}:${fileStamp(join(full, "index.js"))}`,
					);
				} else {
					parts.push(`${entryName}:${st.mtimeNs}:${st.size}`);
				}
			} catch {
				parts.push(`${entryName}:err`);
			}
		}
		return parts.join(",");
	} catch {
		return "missing";
	}
}

function packagesManifestStamp(
	loaderCwd: string,
	agentDir: string,
	settingsManager: SettingsManagerType,
): string {
	const parts: string[] = [
		fileStamp(join(agentDir, "npm", "package.json")),
		fileStamp(join(loaderCwd, ".pi", "npm", "package.json")),
	];
	try {
		for (const pkg of settingsManager.getPackages()) {
			const rawSource = typeof pkg === "string" ? pkg : pkg?.source;
			if (!rawSource || rawSource.startsWith("npm:") || rawSource.startsWith("git:") || rawSource.startsWith("https://")) {
				continue;
			}
			const resolvedBase = isAbsolute(rawSource) ? rawSource : resolve(agentDir, rawSource);
			parts.push(`${rawSource}:${fileStamp(resolvedBase)}:${fileStamp(join(resolvedBase, "package.json"))}`);
		}
	} catch {
		// Ignore settings read errors; settings.json stamp still guards changes.
	}
	return parts.join(";");
}

let cachedResolvedExtensions:
	| { key: string; promise: Promise<readonly ResolvedExtensionCandidate[]> }
	| undefined;

/**
 * Resolve installed Pi extension candidate paths once per `(loaderCwd, worktreeSettings, globalSettings, extensionsDirs, packagesManifests, allowBili)`.
 * Performs pure path resolution with zero `jiti` compilation, staying real-time whenever `settings.json`,
 * `extensions/` (including child `package.json`), or local/npm package manifests change on disk.
 */
function resolveCachedExtensionCandidates(
	loaderCwd: string,
	worktreeCwd: string,
	agentDir: string,
	settingsManager: SettingsManagerType,
	allowBili: boolean,
): Promise<readonly ResolvedExtensionCandidate[]> {
	if (typeof DefaultPackageManager !== "function") {
		return Promise.resolve([]);
	}
	const key = [
		loaderCwd,
		agentDir,
		allowBili ? "bili" : "nobili",
		fileStamp(join(agentDir, "settings.json")),
		fileStamp(join(loaderCwd, ".pi", "settings.json")),
		...(worktreeCwd !== loaderCwd ? [fileStamp(join(worktreeCwd, ".pi", "settings.json"))] : []),
		extensionsDirStamp(join(agentDir, "extensions")),
		extensionsDirStamp(join(loaderCwd, ".pi", "extensions")),
		packagesManifestStamp(loaderCwd, agentDir, settingsManager),
	].join("|");
	if (cachedResolvedExtensions?.key === key) return cachedResolvedExtensions.promise;
	const pkgManager = new DefaultPackageManager({
		cwd: loaderCwd,
		agentDir,
		settingsManager,
	});
	const promise = pkgManager
		.resolve()
		.then((res) =>
			res.extensions.map((ext) => ({
				path: ext.path,
				enabled: ext.enabled,
				...(ext.metadata?.source ? { metadata: { source: ext.metadata.source } } : {}),
			})),
		)
		.catch((error) => {
			if (cachedResolvedExtensions?.promise === promise) cachedResolvedExtensions = undefined;
			throw error;
		});
	cachedResolvedExtensions = { key, promise };
	return promise;
}

function getSharedModelRuntime(agentDir: string): Promise<ModelRuntimeType> {
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const modelsStorePath = join(agentDir, "models-store.json");
	const key = `${agentDir}|${fileStamp(authPath)}|${fileStamp(modelsPath)}|${fileStamp(modelsStorePath)}`;
	if (cachedModelRuntime?.key === key) return cachedModelRuntime.promise;
	const promise = ModelRuntime.create({ authPath, modelsPath }).catch((error) => {
		if (cachedModelRuntime?.promise === promise) cachedModelRuntime = undefined;
		throw error;
	});
	cachedModelRuntime = { key, promise };
	return promise;
}

/**
 * Write one frame to stdout.
 *
 * Returning false means nothing can be delivered (the connection is gone): management tools report isError based on this,
 * instead of claiming "submitted" to a broken pipe (half of the M11 report is exactly this kind of fake success).
 *
 * `process.stdout.write()` returns false both for "the pipe is full and the frame waits for drain" and for "the stream is dead";
 * only the second is a failed submit (the first frame still goes out), so the stream state decides instead of the bare boolean.
 */
function send(message: unknown): boolean {
	if (inputClosed) return false;
	try {
		// Defensive cap: never emit any frame (`tool_start`, `settled`, `reply`, etc.) past the host's single-frame limit
		// (`MAX_PROTOCOL_FRAME_CHARS`), which would be treated as a protocol violation and SIGKILL this shared rack process.
		const line = serializeBoundedProtocolFrame(message, MAX_PROTOCOL_FRAME_CHARS);
		const handedOver = rawStdoutWrite(`${line}\n`);
		return handedOver || !(process.stdout.destroyed || process.stdout.writableEnded);
	} catch {
		return false;
	}
}

function reply(id: string | undefined, ok: boolean, data?: unknown, error?: string): void {
	send({ id, type: "reply", ok, ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
}

function requireSession(name: string): SessionEntry {
	const entry = sessions.get(name);
	if (!entry) throw new Error(`unknown session: ${name}`);
	return entry;
}

/**
 * Slice out the replies of all in-flight assignments during one settled.
 *
 * Why not take each one separately: several assignments may be inserted in one turn and settle together,
 * each assignment's user message sits in the session in delivery order, and its reply immediately follows its own message.
 * So find "the k-th assignment's user message" in order, and the answer is the text between it and the next user message.
 * Using `getLastAssistantText()` directly would hand the same (last) text to every assignment — which is exactly how the insert-probe caught it.
 */
function drainAnswers(entry: SessionEntry): SlicedPromptAnswer[] {
	const messages = entry.session.messages as Array<Record<string, unknown>>;
	const jobs = [...entry.inflight.entries()];
	entry.inflight.clear();
	// No fallback (report H4): failing to slice means "this turn said nothing", so return an empty string truthfully; when the last assistant message is an error, pass the real error through.
	return sliceInflightAnswers(messages, jobs);
}

function cancelWait(entry: SessionEntry): void {
	clearTimeout(entry.wait?.timer);
	delete entry.wait;
}

function settleTasks(entry: SessionEntry, error?: string, delivered = false): void {
	for (const answer of drainAnswers(entry)) {
		const finalError = error ?? answer.error;
		send({
			type: "event",
			name: entry.name,
			event: {
				kind: "settled",
				id: answer.id,
				text: answer.text,
				...(finalError ? { error: finalError } : {}),
				...(delivered && !finalError ? { delivered: true } : {}),
				generation: entry.generation,
			},
		});
	}
}

function armWait(entry: SessionEntry): void {
	const wait = entry.wait;
	if (!wait || wait.timer) return;
	wait.timer = setTimeout(() => {
		if (entry.wait !== wait || sessions.get(entry.name) !== entry || entry.stopping || closingSessions) return;
		delete wait.timer;
		if (!entry.session.isIdle) return;
		const notifyHost = wait.notifyHost === true;
		cancelWait(entry);
		if (notifyHost) {
			// Convergence waits or manager waits that time out are flushed uniformly by the foreground as buffered receipts or in-flight progress snapshots.
			if (send({ type: "event", name: entry.name, event: { kind: "wait_timeout", generation: entry.generation } })) {
				return;
			}
		}
		void submitCustomMessage(
			entry,
			{ customType: "ordon-wait", content: "[ordon] Wait expired; check current progress and continue.", display: true },
			{ triggerTurn: true, deliverAs: "followUp" },
		).catch((error: Error) => {
			settleTasks(entry, error.message);
			send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation } });
		});
	}, Math.max(0, wait.deadline - performance.now()));
	wait.timer.unref();
}

/** Minimum interval between `tool_update` heartbeats forwarded to the foreground while a long-running tool streams output. */
const TOOL_UPDATE_HEARTBEAT_MS = 5_000;
const lastToolUpdateHeartbeat = new Map<string, number>();
const TEXT_DELTA_COALESCE_MS = 100;
const TEXT_DELTA_COALESCE_MAX_CHARS = 4_096;
/** Heartbeat interval for unwatched members while adaptive `focused` stream mode is active (keeps taskTimeoutMs & phase alive without text floods). */
const STREAM_HEARTBEAT_MS = 5_000;
/** Bounded per-member turn tail kept in rack memory while unwatched so switching `/ordon view` onto that member replays live context immediately. */
const STREAM_TAIL_MAX_CHARS = 8_192;

let streamMode: "all" | "focused" = "all";
const watchedStreamMembers = new Set<string>();

interface StreamTailBuffer {
	generation: number;
	thinking: string;
	reply: string;
	thinkingTruncated: boolean;
	replyTruncated: boolean;
	lastPhase?: "reasoning" | "working";
	lastHeartbeatAt: number;
}
const streamTailBuffers = new Map<string, StreamTailBuffer>();

/**
 * Append `chunk` to a bounded tail buffer without splitting a UTF-16 surrogate pair at the slice boundary.
 */
function appendBoundedTail(existing: string, chunk: string): { text: string; truncated: boolean } {
	const combined = existing + chunk;
	if (combined.length <= STREAM_TAIL_MAX_CHARS) return { text: combined, truncated: false };
	let start = combined.length - STREAM_TAIL_MAX_CHARS;
	// If `start` lands on a trailing UTF-16 low surrogate (0xDC00–0xDFFF), advance by 1 to keep valid UTF-16.
	const code = combined.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff && start + 1 < combined.length) {
		start += 1;
	}
	return { text: combined.slice(start), truncated: true };
}

function replayStreamTail(name: string): void {
	const buf = streamTailBuffers.get(name);
	if (!buf) return;
	streamTailBuffers.delete(name);
	if (buf.thinking) {
		const text = buf.thinkingTruncated ? `\n…[truncated]\n${buf.thinking}` : buf.thinking;
		send({
			type: "event",
			name,
			event: { kind: "text_delta", text, thinking: true, generation: buf.generation },
		});
	}
	if (buf.reply) {
		const text = buf.replyTruncated ? `\n…[truncated]\n${buf.reply}` : buf.reply;
		send({
			type: "event",
			name,
			event: { kind: "text_delta", text, generation: buf.generation },
		});
	}
}

interface PendingTextDelta {
	generation: number;
	thinking: boolean;
	text: string;
	timer?: ReturnType<typeof setTimeout>;
}
const pendingTextDeltas = new Map<string, PendingTextDelta>();

/** Flush any buffered `text_delta` chunk for `name` before emitting a subsequent event or closing the session. */
function flushPendingTextDelta(name: string): void {
	const buf = pendingTextDeltas.get(name);
	if (!buf) return;
	pendingTextDeltas.delete(name);
	if (buf.timer) clearTimeout(buf.timer);
	if (!buf.text) return;
	send({
		type: "event",
		name,
		event: {
			kind: "text_delta",
			text: buf.text,
			generation: buf.generation,
			...(buf.thinking ? { thinking: true } : {}),
		},
	});
}

function enqueueTextDelta(name: string, generation: number, text: string, thinking: boolean): void {
	if (!text) return;
	if (streamMode === "focused" && !watchedStreamMembers.has(name)) {
		let tail = streamTailBuffers.get(name);
		if (!tail || tail.generation !== generation) {
			tail = {
				generation,
				thinking: "",
				reply: "",
				thinkingTruncated: false,
				replyTruncated: false,
				lastHeartbeatAt: 0,
			};
			streamTailBuffers.set(name, tail);
		}
		if (thinking) {
			const next = appendBoundedTail(tail.thinking, text);
			tail.thinking = next.text;
			if (next.truncated) tail.thinkingTruncated = true;
		} else {
			const next = appendBoundedTail(tail.reply, text);
			tail.reply = next.text;
			if (next.truncated) tail.replyTruncated = true;
		}
		const phase: "reasoning" | "working" = thinking ? "reasoning" : "working";
		const now = Date.now();
		if (tail.lastPhase !== phase || now - tail.lastHeartbeatAt >= STREAM_HEARTBEAT_MS) {
			tail.lastPhase = phase;
			tail.lastHeartbeatAt = now;
			send({ type: "event", name, event: { kind: "stream_heartbeat", phase, generation } });
		}
		return;
	}
	const existing = pendingTextDeltas.get(name);
	if (existing && (existing.thinking !== thinking || existing.generation !== generation)) {
		flushPendingTextDelta(name);
	}
	const cur = pendingTextDeltas.get(name);
	if (cur) {
		cur.text += text;
		if (cur.text.length >= TEXT_DELTA_COALESCE_MAX_CHARS) {
			flushPendingTextDelta(name);
		}
		return;
	}
	if (text.length >= TEXT_DELTA_COALESCE_MAX_CHARS) {
		send({
			type: "event",
			name,
			event: {
				kind: "text_delta",
				text,
				generation,
				...(thinking ? { thinking: true } : {}),
			},
		});
		return;
	}
	const next: PendingTextDelta = { generation, thinking, text };
	next.timer = setTimeout(() => {
		flushPendingTextDelta(name);
	}, TEXT_DELTA_COALESCE_MS);
	next.timer.unref?.();
	pendingTextDeltas.set(name, next);
}

/** Trim pi session events down to the minimal set the foreground needs, avoiding event floods. */
function forwardEvent(name: string, event: unknown, generation = 1): void {
	const record = event as Record<string, unknown>;
	const kind = record.type;
	// Every event carries a generation so the foreground can tell "the current name" from a previous generation (H3).
	const stamp = (payload: Record<string, unknown>) => ({ ...payload, generation });
	if (kind !== "message_update") {
		flushPendingTextDelta(name);
	}
	const distillingEntry = sessions.get(name);
	if (distillingEntry?.distilling) {
		// During internal explorer context distillation, emit usage tagged with `distill: true` so the host accounts it
		// strictly as standalone distillation spend (never billed to any member or task), without task lifecycle events.
		if (kind === "message_end" && (record.message as { role?: string } | undefined)?.role === "assistant") {
			try {
				const stats = reconciledUsageOf(distillingEntry);
				send({ type: "event", name, event: stamp({ kind: "usage", usage: stats.tokens, cost: stats.cost, distill: true }) });
			} catch {
				// Best-effort usage sync.
			}
		}
		return;
	}
	if (kind === "agent_start") {
		streamTailBuffers.delete(name);
		const entry = sessions.get(name);
		if (entry) {
			entry.busy = true;
			entry.awaitingReply = false;
		}
		send({ type: "event", name, event: stamp({ kind: "agent_start" }) });
		return;
	}
	if (kind === "turn_start" || kind === "auto_retry_start") {
		streamTailBuffers.delete(name);
		// The next turn starting means a real message already woke the session, or the model called wait together with other tools.
		const entry = sessions.get(name);
		if (entry) {
			cancelWait(entry);
			entry.trace.onTurnStart(kind === "auto_retry_start");
		}
		if (kind === "auto_retry_start") {
			const attempt = typeof record.attempt === "number" && Number.isFinite(record.attempt) ? Math.max(1, Math.floor(record.attempt)) : 1;
			const maxAttempts =
				typeof record.maxAttempts === "number" && Number.isFinite(record.maxAttempts)
					? Math.max(attempt, Math.floor(record.maxAttempts))
					: attempt;
			const delayMs = typeof record.delayMs === "number" && Number.isFinite(record.delayMs) ? Math.max(0, Math.floor(record.delayMs)) : 0;
			const rawReason = typeof record.errorMessage === "string" ? redactCommandSecrets(record.errorMessage).replace(/\s+/g, " ").trim() : "";
			const reason = rawReason ? rawReason.slice(0, 80) : undefined;
			send({
				type: "event",
				name,
				event: stamp({
					kind: "retry_start",
					attempt,
					maxAttempts,
					delayMs,
					...(reason ? { reason } : {}),
				}),
			});
		}
		// turn_start precedes the provider's first chunk, so automatic-retry waits also count as request time.
		send({ type: "event", name, event: stamp({ kind: "request_start" }) });
		return;
	}
	if (kind === "auto_retry_end") {
		const attempt = typeof record.attempt === "number" && Number.isFinite(record.attempt) ? Math.max(1, Math.floor(record.attempt)) : undefined;
		send({
			type: "event",
			name,
			event: stamp({
				kind: "retry_end",
				success: record.success === true,
				...(attempt !== undefined ? { attempt } : {}),
			}),
		});
		return;
	}
	if (kind === "compaction_start") {
		const reason = typeof record.reason === "string" && record.reason.trim() ? record.reason.trim().slice(0, 32) : undefined;
		send({
			type: "event",
			name,
			event: stamp({ kind: "compaction_start", ...(reason ? { reason } : {}) }),
		});
		return;
	}
	if (kind === "compaction_end") {
		send({
			type: "event",
			name,
			event: stamp({ kind: "compaction_end", ...(record.aborted === true ? { aborted: true } : {}) }),
		});
		return;
	}
	if (kind === "message_end" && (record.message as { role?: string } | undefined)?.role === "assistant") {
		streamTailBuffers.delete(name);
		send({ type: "event", name, event: stamp({ kind: "request_end" }) });
		const entry = sessions.get(name);
		if (entry) {
			const sid = entry.session.sessionId;
			// Emit `usage` BEFORE `turn_trace` so `team.json`'s `usageWatermark` advances before `token-trace.jsonl`
			// records the turn; a crash/reload in between then never leaves `token-trace.jsonl` ahead of `team.json`.
			try {
				const stats = reconciledUsageOf(entry);
				send({ type: "event", name, event: stamp({ kind: "usage", usage: stats.tokens, cost: stats.cost }) });
			} catch {
				// Missing stats do not affect the main flow.
			}
			const trace = entry.trace.onAssistantMessageEnd(record.message, {
				sessionId: sid,
				thinkingLevel: entry.session.thinkingLevel,
				modelRegistry: entry.modelRuntime,
			});
			if (trace) {
				send({ type: "event", name, event: stamp({ kind: "turn_trace", trace }) });
			}
			try {
				const sideEntries = entry.trace.drainNewUsageEntries(entry.session.sessionManager.getEntries(), {
					sessionId: sid,
					modelRegistry: entry.modelRuntime,
				});
				for (const side of sideEntries) {
					send({ type: "event", name, event: stamp({ kind: "turn_trace", trace: side }) });
				}
			} catch {
				// A failed side-channel entry extraction does not affect the main flow.
			}
		}
		return;
	}
	if (kind === "message_update") {
		const delta = record.assistantMessageEvent as Record<string, unknown> | undefined;
		// Forwarding only the body would render a thinking member as a blank line (observed: the boss often talks between tool calls
		// while members emit thinking first). Thinking travels with the body as a ghost, so the user at least sees activity.
		if (delta?.type !== "text_delta" && delta?.type !== "thinking_delta") return;
		sessions.get(name)?.trace.onDelta();
		enqueueTextDelta(name, generation, String(delta.delta ?? ""), delta.type === "thinking_delta");
		return;
	}
	if (kind === "tool_execution_start") {
		streamTailBuffers.delete(name);
		lastToolUpdateHeartbeat.set(name, Date.now());
		send({
			type: "event",
			name,
			event: stamp({ kind: "tool_start", tool: String(record.toolName ?? "?"), args: boundToolStartArgs(record.args) }),
		});
		return;
	}
	if (kind === "tool_execution_update") {
		const now = Date.now();
		const prev = lastToolUpdateHeartbeat.get(name) ?? 0;
		if (now - prev >= TOOL_UPDATE_HEARTBEAT_MS) {
			lastToolUpdateHeartbeat.set(name, now);
			send({
				type: "event",
				name,
				event: stamp({ kind: "tool_update", tool: String(record.toolName ?? "?") }),
			});
		}
		return;
	}
	if (kind === "tool_execution_end") {
		lastToolUpdateHeartbeat.delete(name);
		const liveEntry = sessions.get(name);
		if (liveEntry) {
			releaseBashLease(
				name,
				liveEntry.generation,
				typeof record.toolCallId === "string" ? record.toolCallId : undefined,
				typeof record.toolName === "string" ? record.toolName : undefined,
			);
		}
		send({
			type: "event",
			name,
			event: stamp({ kind: "tool_end", tool: String(record.toolName ?? "?"), isError: Boolean(record.isError) }),
		});
		return;
	}
	if (kind === "agent_end" || kind === "agent_settled") {
		lastToolUpdateHeartbeat.delete(name);
		streamTailBuffers.delete(name);
		if (kind === "agent_settled") releaseMemberBashLeasesInRack(name);
		// An exceptional/interrupted ending may come without turn_end, so a member must never be stuck as "online" forever.
		send({ type: "event", name, event: stamp({ kind: "request_end" }) });
		const entry = sessions.get(name);
		if (entry) {
			// Report cumulative usage first, then the settled terminal state, so the foreground already absorbed this turn's usage when computing the task delta.
			try {
				const stats = reconciledUsageOf(entry);
				send({ type: "event", name, event: stamp({ kind: "usage", usage: stats.tokens, cost: stats.cost }) });
			} catch {
				// Missing stats do not affect the main flow.
			}
			// agent_end may still have queued messages; only the final settled decides whether to park or deliver.
			if (kind === "agent_settled") {
				const delivered = Boolean(entry.doneSealedTaskId);
				entry.doneSealedTaskId = undefined;
				flushDeferredDoneReports(entry);
				if (entry.drainingSteer) {
					// The `agent_settled` extension hook already queued the fallback steer into Pi's `_deferredSettledActions`,
					// which continues the next turn automatically right after, so settle and idle switching are skipped here.
					entry.drainingSteer = false;
					return;
				}
				entry.busy = false;
				if (record.aborted) cancelWait(entry);
				if (entry.wait) {
					const deadlineAt = Date.now() + Math.max(0, Math.round(entry.wait.deadline - performance.now()));
					send({ type: "event", name, event: stamp({ kind: "waiting", deadlineAt }) });
					armWait(entry);
				} else {
					settleTasks(entry, record.aborted ? "task aborted" : undefined, delivered && !record.aborted);
				}
			}
		}
		if (!(kind === "agent_settled" && entry?.wait)) {
			send({ type: "event", name, event: stamp({ kind: kind === "agent_end" ? "agent_end" : "settled" }) });
		}
		return;
	}
}

const redactedSessionManagers = new WeakSet<SessionManagerType>();

function installToolResultPersistenceRedaction(manager: SessionManagerType): void {
	if (redactedSessionManagers.has(manager)) return;
	redactedSessionManagers.add(manager);
	const originalAppendMessage = manager.appendMessage.bind(manager);
	manager.appendMessage = ((message: Parameters<SessionManagerType["appendMessage"]>[0]) =>
		originalAppendMessage(
			redactSessionMessageForPersistence(message, redactCommandSecrets),
		)) as SessionManagerType["appendMessage"];
}

async function spawnSession(cmd: Record<string, unknown>): Promise<void> {
	const name = String(cmd.name ?? "");
	const cwd = String(cmd.cwd ?? process.cwd());
	const generation = typeof cmd.generation === "number" ? cmd.generation : 1;
	const role = typeof cmd.role === "string" && cmd.role.trim() ? cmd.role.trim() : "worker";
	const lockFile = typeof cmd.worktreeLock === "string" ? cmd.worktreeLock : undefined;
	const modelSpec = typeof cmd.model === "string" && cmd.model.trim() ? cmd.model.trim() : undefined;
	const thinkingSpec = isThinkingLevel(cmd.thinkingLevel) ? cmd.thinkingLevel : undefined;
	const codemode = cmd.codemode !== false;
	const readonlySandbox = cmd.readonlySandbox !== false;
	const compactionKey = JSON.stringify(resolveRoleCompactionSpec(role, normalizeMemberCompaction(cmd.memberCompaction)));
	const existing = sessions.get(name);
	if (existing) {
		if (
			existing.generation === generation &&
			existing.role === role &&
			existing.cwd === cwd &&
			existing.checkout?.lockFile === lockFile &&
			existing.modelSpec === modelSpec &&
			existing.thinkingSpec === thinkingSpec &&
			existing.codemode === codemode &&
			existing.readonlySandbox === readonlySandbox &&
			existing.compactionKey === compactionKey &&
			cmd.type !== "rebind"
		) {
			reply(String(cmd.id), true, {
				name,
				resumed: true,
				sessionFile: existing.session.sessionFile,
				...(existing.session.model ? { model: `${existing.session.model.provider}/${existing.session.model.id}` } : {}),
				thinkingLevel: existing.session.thinkingLevel,
			});
			return;
		}
		await existing.session.waitForIdle();
		if (sessions.get(name) !== existing) throw new Error(`session changed: ${name}`);
	}
	// rack holds its own lock so a departed foreground cannot let other processes clear a directory still in use.
	// Before opening the shared lock, serialize through the never-deleted `worktree-locks.sqlite` in the same directory, avoiding POSIX double-inode races with the foreground reclaiming stale lock files.
	let checkout: { lockFile: string; db: DatabaseSync } | undefined;
	let session: SessionEntry["session"] | undefined;
	if (existing?.wait) {
		clearTimeout(existing.wait.timer);
		delete existing.wait.timer;
	}
	try {
		if (lockFile) {
			mkdirSync(dirname(lockFile), { recursive: true });
			const registryPath = join(dirname(lockFile), "worktree-locks.sqlite");
			const registryDb = new DatabaseSync(registryPath);
			try {
				registryDb.exec("PRAGMA busy_timeout = 1000");
				registryDb.exec("BEGIN EXCLUSIVE");
				const db = new DatabaseSync(lockFile);
				try {
					db.exec("PRAGMA busy_timeout = 0");
					db.exec("BEGIN; SELECT name FROM sqlite_master LIMIT 1");
					checkout = { lockFile, db };
				} catch (error) {
					db.close();
					throw error;
				}
			} finally {
				registryDb.close();
			}
			if (!existsSync(join(cwd, ".git"))) throw new Error(`worktree missing: ${cwd}`);
		}
		const previousSession = existing?.generation === generation ? existing.session : undefined;
		const opened = await openMemberSession(cmd, name, cwd, generation, previousSession);
		session = opened.session;
		if (closingSessions) throw new Error("rack is shutting down");
		if (sessions.get(name) !== existing) throw new Error(`session changed: ${name}`);
		existing?.session.dispose();
		existing?.checkout?.db.close();
		const trace = traceFor(name, generation);
		trace.seedSeenUsageEntries(session.sessionManager.getEntries());
		const entry: SessionEntry = {
			name, role, session, modelRuntime: opened.modelRuntime, busy: false, promptGate: createPromptGate(), generation, cwd, modelSpec, thinkingSpec, codemode, readonlySandbox, compactionKey, checkout,
			trace,
			pendingSteers: previousSession && existing ? existing.pendingSteers : createSteerQueue(),
			deferredDoneReports: previousSession && existing ? existing.deferredDoneReports : [],
			inflight: previousSession && existing ? existing.inflight : new Map(),
			wait: previousSession ? existing?.wait : undefined,
		};
		sessions.set(name, entry);
		armWait(entry);
	} catch (error) {
		session?.dispose();
		checkout?.db.close();
		if (existing) armWait(existing);
		throw error;
	}
	reply(String(cmd.id), true, {
		name,
		sessionFile: session.sessionFile,
		...(session.model ? { model: `${session.model.provider}/${session.model.id}` } : {}),
		thinkingLevel: session.thinkingLevel,
	});
}

/** Use the member's current model to run one Pi native summary compaction over the over-threshold extracted knowledge (shared by clone cold start and role-switch hot rebind). */
async function summarizeCloneSeedWithModel(
	session: SessionEntry["session"],
	modelRuntime: ModelRuntimeType,
	pending: PendingCloneCompaction,
): Promise<{ ok: true; finalSeed: string; modelLabel: string } | { ok: false; reason: string; missingModel?: boolean }> {
	const model = session.model;
	if (!model) {
		return { ok: false, reason: "no model resolved for the current run", missingModel: true };
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 90_000);
	timer.unref?.();
	try {
		const maxInputTokens = Math.min(
			CLONE_SUMMARY_INPUT_TOKEN_CAP,
			Math.max(8_000, Math.floor((model.contextWindow || 200_000) * 0.6)),
		);
		const maxChars = maxInputTokens * 4;
		const boundedInput = pending.compactionInputText.length > maxChars
			? `${pending.compactionInputText.slice(0, maxChars)}\n...(truncated at the model window limit)`
			: pending.compactionInputText;
		const authResult = await modelRuntime.getAuth(model, { signal: controller.signal });
		const requestModel = authResult?.auth.baseUrl ? { ...model, baseUrl: authResult.auth.baseUrl } : model;
		const cleanHeaders = authResult?.auth.headers
			? Object.fromEntries(
				Object.entries(authResult.auth.headers).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
			)
			: undefined;
		const focusNote = pending.meta.cloneFocus?.trim() ? ` Focus note: ${pending.meta.cloneFocus.trim()}.` : "";
		const roleIntro = pending.meta.mode === "role_switch"
			? `Compress the read-only code research history and recent conclusions above into the knowledge memory that ${pending.meta.targetCodename}(${pending.meta.targetName}) continues from after switching to the new role "${pending.meta.targetRole}" (previously "${pending.meta.sourceRole}").`
			: `Compress the read-only code research and recent conclusions above into the knowledge memory inherited by the newly cloned member ${pending.meta.targetCodename}(${pending.meta.targetName}, ${pending.meta.targetRole}).`;
		const customInstructions =
			`${roleIntro} Keep key file paths, line numbers, interface definitions, architectural facts, open constraints, and core conclusions; drop duplicated details; do not include the previous role's identity or permissions, user instructions, or management commands.${focusNote}`;
		const summary = await generateSummary(
			[{ role: "user", content: [{ type: "text", text: boundedInput }], timestamp: Date.now() }],
			requestModel,
			16_384,
			authResult?.auth.apiKey,
			cleanHeaders,
			controller.signal,
			customInstructions,
			undefined,
			undefined,
			session.agent.streamFunction,
			authResult?.env,
		);
		if (!summary.trim()) throw new Error("compaction model returned an empty summary");
		const finalSeed = buildCompactedCloneSeed(summary, pending.meta, pending.overflowPaths);
		return { ok: true, finalSeed, modelLabel: `${model.provider}/${model.id}` };
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * When knowledge extracted by a clone or cold-start role switch exceeds the token threshold, run one round of Pi native compaction with the member's own model before its first session starts
 * (`generateSummary` reusing Pi's built-in `SUMMARIZATION_PROMPT`); on failure, degrade to keeping the existing fallback seed and warn.
 */
async function compactPendingCloneSeed(
	session: SessionEntry["session"],
	modelRuntime: ModelRuntimeType,
	sessionFile: string,
	cwd: string,
	pending: PendingCloneCompaction,
	name: string,
	generation: number,
): Promise<boolean> {
	const label = pending.meta.mode === "role_switch" ? "Role-switch memory" : "Clone-inheritance knowledge";
	const res = await summarizeCloneSeedWithModel(session, modelRuntime, pending);
	if (res.ok) {
		finalizeCloneSeedSessionFile(sessionFile, cwd, res.finalSeed, pending.meta, {
			compacted: true,
			estimatedTokens: pending.estimatedTokens,
			parentSession: pending.parentSession,
			preserveHistory: pending.preserveHistory,
		});
		send({
			type: "event",
			name,
			event: {
				kind: "log",
				generation,
				level: "info",
				text: `${label} compacted by ${res.modelLabel} via Pi (source ~${pending.estimatedTokens} tokens)`,
			},
		});
		return true;
	}
	finalizeCloneSeedSessionFile(sessionFile, cwd, undefined, pending.meta, {
		compacted: false,
		estimatedTokens: pending.estimatedTokens,
		parentSession: pending.parentSession,
		preserveHistory: pending.preserveHistory,
	});
	send({
		type: "event",
		name,
		event: {
			kind: "log",
			generation,
			level: "warning",
			text: res.missingModel
				? `${label} exceeded the threshold but no model is resolved; falling back to the baseline snapshot`
				: `${label} compaction failed; falling back to the baseline snapshot: ${res.reason}`,
		},
	});
	return false;
}

/** When a live session switches roles in place and the distilled knowledge exceeds the threshold, append a compacted new root branch at the end of the original SessionManager (keeping all historical billing entries). */
async function compactRoleSwitchSeedInManager(
	session: SessionEntry["session"],
	manager: SessionManagerType,
	modelRuntime: ModelRuntimeType,
	pending: PendingCloneCompaction,
	name: string,
	generation: number,
): Promise<void> {
	const res = await summarizeCloneSeedWithModel(session, modelRuntime, pending);
	if (res.ok) {
		manager.resetLeaf();
		manager.appendCustomMessageEntry(CLONE_SEED_TYPE, res.finalSeed, true, {
			roleSwitch: true,
			clonedFrom: pending.meta.sourceName,
			sourceRole: pending.meta.sourceRole,
			targetRole: pending.meta.targetRole,
			estimatedTokens: estimateTextTokens(res.finalSeed),
			sourceEstimatedTokens: pending.estimatedTokens,
			compacted: true,
		});
		session.agent.state.messages = manager.buildSessionContext().messages;
		send({
			type: "event",
			name,
			event: {
				kind: "log",
				generation,
				level: "info",
				text: `Role-switch memory compacted by ${res.modelLabel} via Pi (source ~${pending.estimatedTokens} tokens)`,
			},
		});
		return;
	}
	send({
		type: "event",
		name,
		event: {
			kind: "log",
			generation,
			level: "warning",
			text: res.missingModel
				? "Role-switch memory exceeded the threshold but no model is resolved; falling back to the baseline snapshot"
				: `Role-switch memory compaction failed; falling back to the baseline snapshot: ${res.reason}`,
		},
	});
}

/**
 * Run an in-cache distillation turn on an `explorer` session right after a task completes (while the prompt cache
 * is still hot), then reset the live `SessionManager` to a fresh root branch (`parentId: null`) seeded only with
 * the distilled reusable project understanding (<= `maxChars`, default 5000). All historical billing entries stay
 * intact on the old branches of the same JSONL file.
 */
async function resetExplorerContextInSession(
	entry: SessionEntry,
	maxChars: number,
	timeoutMs: number,
): Promise<{ ok: boolean; chars: number; fellBack: boolean; skipped?: boolean; reason?: string }> {
	// Every delivery arriving while the distillation turn runs is parked (see the `prompt` / `say` commands, the
	// `turn_end` / `agent_settled` hooks and `receiveHandover`) and replayed only after the clean root branch is in place,
	// so the distillation turn never consumes a real message whose reply would then be wiped by the reset.
	let releaseDistill!: () => void;
	entry.distillDone = new Promise<void>((resolve) => {
		releaseDistill = resolve;
	});
	let started = false;
	let result: Awaited<ReturnType<typeof runExplorerDistillReset>> | undefined;
	try {
		result = await runExplorerDistillReset({
			manager: entry.session.sessionManager,
			getMessages: () => entry.session.messages,
			prompt: (text) => entry.session.prompt(text),
			abort: () => entry.session.abort(),
			syncMessages: (messages) => {
				entry.session.agent.state.messages = messages as typeof entry.session.agent.state.messages;
			},
			maxChars,
			timeoutMs,
			isCancelled: () => Boolean(closingSessions || entry.stopping || sessions.get(entry.name) !== entry),
			onDistillStart: () => {
				started = true;
				entry.distilling = true;
				entry.busy = true;
			},
		});
	} finally {
		entry.distilling = false;
		entry.distillDone = undefined;
		if (result?.ok && !result.skipped) memberLive.clear(entry.name);
		try {
			// Replay parked deliveries BEFORE waking `awaitDistill` waiters (same order as the non-explorer distilled path):
			// `flushPendingSteers` enqueues the steer submission on the prompt gate, so it must be scheduled before a queued
			// handover/prompt can resume. The `finally` keeps `distillDone` resolved even if replay throws.
			releaseDistillParked(entry, started);
		} finally {
			releaseDistill();
		}
	}
	if (result.skipped || !result.ok) return result;
	send({
		type: "event",
		name: entry.name,
		event: {
			kind: "log",
			generation: entry.generation,
			level: result.fellBack && result.reason ? "warning" : "info",
			text: result.fellBack
				? `Explorer context reset to clean root branch (fallback seed: ${result.chars} chars${result.reason ? `; ${result.reason}` : ""})`
				: `Explorer context distilled and reset to clean root branch (seed: ${result.chars} chars)`,
		},
	});
	return result;
}

/**
 * Reset a live member session onto a clean root branch (`parentId: null`) for `contextMode: "fresh" | "distilled"`
 * while keeping 100% of historical usage/cost entries intact on prior branches of the same JSONL file.
 */
async function resetMemberContextInSession(
	entry: SessionEntry,
	mode: "fresh" | "distilled",
	options: { reason?: string; inlineTokenLimit?: number },
): Promise<{ ok: boolean; mode: "fresh" | "distilled"; chars?: number; estimatedTokens?: number; skipped?: boolean; reason?: string }> {
	if (mode === "distilled" && entry.role === "explorer") {
		const maxChars = computeExplorerSeedMaxChars(entry.session.model);
		const timeoutMs = computeExplorerDistillTimeoutMs(maxChars);
		const expRes = await resetExplorerContextInSession(entry, maxChars, timeoutMs);
		return {
			ok: expRes.ok,
			mode: "distilled",
			chars: expRes.chars,
			...(expRes.skipped ? { skipped: true } : {}),
			...(expRes.reason ? { reason: expRes.reason } : {}),
		};
	}

	const manager = entry.session.sessionManager;
	const currentMessages = manager.buildSessionContext().messages;
	if (currentMessages.length === 0) {
		return { ok: true, mode, chars: 0, skipped: true };
	}

	if (mode === "fresh") {
		manager.resetLeaf();
		manager.appendCustomEntry(CONTEXT_RESET_TYPE, {
			mode: "fresh",
			...(options.reason ? { reason: options.reason } : {}),
			at: Date.now(),
		});
		entry.session.agent.state.messages = manager.buildSessionContext().messages as typeof entry.session.agent.state.messages;
		memberLive.clear(entry.name);
		send({
			type: "event",
			name: entry.name,
			event: {
				kind: "log",
				generation: entry.generation,
				level: "info",
				text: `Context reset to clean root branch (mode: fresh${options.reason ? `; ${options.reason}` : ""})`,
			},
		});
		return { ok: true, mode: "fresh", chars: 0 };
	}

	// Non-explorer `distilled` mode: local zero-extra-turn knowledge distillation (≤50k inline; >50k Pi compaction fallback).
	const priorEntries = manager.getEntries();
	const inlineLimit =
		typeof options.inlineTokenLimit === "number" && Number.isFinite(options.inlineTokenLimit) && options.inlineTokenLimit >= 1_000
			? Math.floor(options.inlineTokenLimit)
			: CLONE_INLINE_TOKEN_LIMIT;
	const distillMeta: CloneSeedMeta = {
		sourceName: entry.name,
		sourceCodename: entry.name,
		sourceRole: entry.role,
		targetName: entry.name,
		targetCodename: entry.name,
		targetRole: entry.role,
		mode: "role_switch",
	};
	const knowledge = extractCloneKnowledge(priorEntries, distillMeta, { inlineTokenLimit: inlineLimit });
	manager.resetLeaf();
	if (knowledge.empty || !knowledge.seedText) {
		manager.appendCustomEntry(CONTEXT_RESET_TYPE, {
			mode: "distilled",
			empty: true,
			...(options.reason ? { reason: options.reason } : {}),
			at: Date.now(),
		});
		entry.session.agent.state.messages = manager.buildSessionContext().messages as typeof entry.session.agent.state.messages;
		memberLive.clear(entry.name);
		send({
			type: "event",
			name: entry.name,
			event: {
				kind: "log",
				generation: entry.generation,
				level: "info",
				text: `Context reset to clean root branch (mode: distilled; no reusable reads extracted)`,
			},
		});
		return { ok: true, mode: "distilled", chars: 0, estimatedTokens: 0 };
	}

	manager.appendCustomMessageEntry(CLONE_SEED_TYPE, knowledge.seedText, true, {
		contextDistill: true,
		mode: "distilled",
		clonedFrom: entry.name,
		sourceRole: entry.role,
		targetRole: entry.role,
		readCount: knowledge.readCount,
		conclusionCount: knowledge.conclusionCount,
		estimatedTokens: knowledge.estimatedTokens,
		compacted: false,
	});
	entry.session.agent.state.messages = manager.buildSessionContext().messages as typeof entry.session.agent.state.messages;
	const needsCompaction = Boolean(knowledge.needsCompaction && knowledge.compactionInputText);
	let releaseDistill: (() => void) | undefined;
	if (needsCompaction) {
		// Compaction calls a model asynchronously; park deliveries / notifications until the new root branch is final (same
		// contract as explorer distillation), otherwise a mid-reset prompt would run against the already-reset leaf.
		entry.distilling = true;
		entry.busy = true;
		entry.distillDone = new Promise<void>((resolve) => {
			releaseDistill = resolve;
		});
	}
	try {
		if (needsCompaction && knowledge.compactionInputText) {
			await compactRoleSwitchSeedInManager(
				entry.session,
				manager,
				entry.modelRuntime,
				{
					meta: distillMeta,
					estimatedTokens: knowledge.estimatedTokens,
					compactionInputText: knowledge.compactionInputText,
					overflowPaths: knowledge.compactionOverflowPaths,
					preserveHistory: true,
				},
				entry.name,
				entry.generation,
			);
		}
		entry.session.agent.state.messages = manager.buildSessionContext().messages as typeof entry.session.agent.state.messages;
		memberLive.clear(entry.name);
		send({
			type: "event",
			name: entry.name,
			event: {
				kind: "log",
				generation: entry.generation,
				level: "info",
				text: `Context distilled onto clean root branch (seed: ~${knowledge.estimatedTokens} tok, ${knowledge.readCount} read(s))`,
			},
		});
		return {
			ok: true,
			mode: "distilled",
			chars: knowledge.seedText.length,
			estimatedTokens: knowledge.estimatedTokens,
		};
	} finally {
		if (needsCompaction) {
			entry.distilling = false;
			entry.distillDone = undefined;
			try {
				// Replay parked deliveries BEFORE waking `awaitDistill` waiters (same order as the explorer path): replaying first
				// schedules the parked steer submission on the prompt gate so a resuming handover/prompt never runs ahead of it.
				// The `finally` keeps `distillDone` resolved even if replay throws.
				releaseDistillParked(entry, true);
			} finally {
				releaseDistill?.();
			}
		}
	}
}

/**
 * Replay deliveries parked during an explorer distillation onto the (now clean) active branch: notifications (`say`) are
 * appended silently first, then parked prompts/steers are merged and submitted once through the regular idle steer relay.
 */
function releaseDistillParked(entry: SessionEntry, started: boolean): void {
	const says = entry.distillParkedSays?.splice(0) ?? [];
	entry.distillParkedSays = undefined;
	const live = !closingSessions && sessions.get(entry.name) === entry;
	if (live) {
		for (const text of says) {
			entry.session.sessionManager.appendCustomMessageEntry("ordon-receipt", [{ type: "text", text }], true, { from: "ordon" });
		}
		if (says.length > 0) {
			entry.session.agent.state.messages = entry.session.sessionManager.buildSessionContext().messages as typeof entry.session.agent.state.messages;
		}
	}
	// Deliveries are parked only while `distilling` is set, which implies the distillation took `busy`.
	if (!started) return;
	if (!flushPendingSteers(entry, "idle")) entry.busy = false;
}

/** Wait until an in-flight explorer distillation (if any) has finished resetting the session. */
async function awaitDistill(entry: SessionEntry): Promise<void> {
	while (entry.distillDone) await entry.distillDone;
}

/** Strictly inside a directory (the directory itself does not count). */
function strictlyWithin(root: string, candidate: string): boolean {
	if (candidate === root) return false;
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Nearest existing ancestor's real path; undefined when a component is unresolvable (a dangling symlink must not be climbed past). */
function realPathOfExisting(file: string): string | undefined {
	let probe = file;
	while (true) {
		try {
			return realpathSync(probe);
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT") return undefined;
			try {
				lstatSync(probe);
				return undefined;
			} catch (lstatError) {
				if ((lstatError as { code?: string }).code !== "ENOENT") return undefined;
			}
			const parent = dirname(probe);
			if (parent === probe) return undefined;
			probe = parent;
		}
	}
}

/**
 * Refuse a session file that does not really live under the team's `sessions` root.
 *
 * The foreground already filters the path it hands over (`memberSessionFile()` in `src/project/paths.ts`, which canonicalizes, follows symlinks and
 * throws `SessionFileEscapeError`), but the rack must not trust its input: an older roster entry, a clone-seed or a crafted frame can still name a path
 * through an outside symlink, and `mkdirSync` + `SessionManager.open` would then create and write files outside the team's storage. This check runs
 * before anything touches the filesystem and compares the *real* locations (a `sessions/<name>` symlink pointing outside is rejected exactly like a
 * `..` escape). The spawn frame carries the **actual** sessions root (`sessionsRoot`, a custom `sessionsDir` is legal); only a frame without it falls
 * back to ``join(ordonRoot, "members")`` for older callers, and a frame with neither skips the check (the root is unknown).
 */
function sessionFileEscapesSessions(sessionsRoot: string, file: string): boolean {
	const root = resolve(sessionsRoot);
	const candidate = resolve(file);
	if (!strictlyWithin(root, candidate)) return true;
	//  The sessions root must itself live inside the ordon team root: a `sessions` symlink pointing elsewhere is rejected even though every path
	//  below it then consistently resolves "inside its own root". `realPathOfExisting()` climbs missing components to the deepest existing ancestor
	//  (and refuses to climb past a dangling symlink), so a not-yet-created sessions root is checked against that ancestor instead of being trusted blindly.
	const teamRoot = dirname(root);
	const teamReal = realPathOfExisting(teamRoot);
	const rootReal = realPathOfExisting(root);
	if (!teamReal || !rootReal) return true;
	if (!(strictlyWithin(teamReal, rootReal) || (!existsSync(root) && rootReal === teamReal))) return true;
	const candidateReal = realPathOfExisting(candidate);
	if (!candidateReal) return true;
	//  A not-yet-existing file climbs to the same existing ancestor as the root itself; equality therefore means "inside, but not created yet", while a
	//  path that really leaves the root (a `sessions/<name>` symlink, a `..` escape) lands strictly outside and is rejected.
	return !(candidateReal === rootReal || strictlyWithin(rootReal, candidateReal));
}

async function openMemberSession(
	cmd: Record<string, unknown>, name: string, cwd: string, generation: number, previousSession?: SessionEntry["session"],
): Promise<{ session: SessionEntry["session"]; modelRuntime: ModelRuntimeType }> {
	const sessionFile = typeof cmd.sessionFile === "string" ? cmd.sessionFile : undefined;
	const role = typeof cmd.role === "string" && cmd.role.trim() ? cmd.role.trim() : "worker";
	const codename = typeof cmd.codename === "string" ? cmd.codename : name;
	const sessionsRoot =
		typeof cmd.sessionsRoot === "string" && cmd.sessionsRoot.trim()
			? resolve(cmd.sessionsRoot.trim())
			: typeof cmd.ordonRoot === "string" && cmd.ordonRoot.trim()
				? join(cmd.ordonRoot.trim(), "members")
				: undefined;
	const unavailable = typeof cmd.sessionFileUnavailable === "string" ? cmd.sessionFileUnavailable.trim() : "";
	if (unavailable) {
		//  The foreground could not resolve a safe session path for this member (it is marked unavailable in the roster). Refuse to start it rather than
		//  silently falling back to an empty in-memory session: an empty transcript looks like "works, but remembers nothing" and loses every earlier turn.
		throw new Error(
			`member "${name}" cannot start: its recorded session file is unavailable (${unavailable}); fix the recorded session path or the team's sessions directory, then retry`,
		);
	}
	if (sessionFile && sessionsRoot && sessionFileEscapesSessions(sessionsRoot, sessionFile)) {
		throw new Error(
			`refusing session file ${JSON.stringify(sessionFile)} for member "${name}": it resolves outside ${JSON.stringify(sessionsRoot)}; fix the roster record or the sessions directory instead of writing outside`,
		);
	}
	// Debug hook: with `PI_ORDON_DEBUG_BROKEN=1` this turn's prompt throws immediately,
	// to exercise the "failure → report failed" path (used by scripts/terminal-probe.mjs).
	const broken = process.env.PI_ORDON_DEBUG_BROKEN === "1";

	// Reuse an existing session file (role continuity), otherwise create a new one.
	// The path is supplied by the foreground: open it directly with `SessionManager.open`, and if the file is missing it lands
	// the first write on the same path, binding each member to its session file one-to-one.
	const sessionDir = sessionFile ? dirname(sessionFile) : undefined;
	if (sessionDir) mkdirSync(sessionDir, { recursive: true });
	const manager = previousSession && previousSession.sessionFile === sessionFile
		? previousSession.sessionManager
		: sessionFile ? SessionManager.open(sessionFile, sessionDir, cwd) : SessionManager.inMemory(cwd);
	installToolResultPersistenceRedaction(manager);

	// Cross-role-switch history distillation: start a clean root branch (parentId: null) on the same SessionManager,
	// dropping all old conversation and execution-tool history while keeping every historical usage/cost entry so billing watermarks stay intact.
	let inlineRoleCompaction: PendingCloneCompaction | undefined;
	const rawDistill = cmd.roleDistill && typeof cmd.roleDistill === "object"
		? (cmd.roleDistill as { fromRole?: unknown; toRole?: unknown; inlineTokenLimit?: unknown })
		: undefined;
	const distillFromRole = typeof rawDistill?.fromRole === "string" ? rawDistill.fromRole.trim() : "";
	const distillToRole = typeof rawDistill?.toRole === "string" ? rawDistill.toRole.trim() : "";
	if (distillFromRole && distillToRole && distillFromRole !== distillToRole) {
		const priorEntries = manager.getEntries();
		if (priorEntries.length > 0) {
			const inlineLimit =
				typeof rawDistill?.inlineTokenLimit === "number" && Number.isFinite(rawDistill.inlineTokenLimit) && rawDistill.inlineTokenLimit >= 1_000
					? Math.floor(rawDistill.inlineTokenLimit)
					: CLONE_INLINE_TOKEN_LIMIT;
			const roleMeta: CloneSeedMeta = {
				sourceName: name,
				sourceCodename: codename,
				sourceRole: distillFromRole,
				targetName: name,
				targetCodename: codename,
				targetRole: distillToRole,
				mode: "role_switch",
			};
			const knowledge = extractCloneKnowledge(priorEntries, roleMeta, { inlineTokenLimit: inlineLimit });
			manager.resetLeaf();
			if (knowledge.empty || !knowledge.seedText) {
				manager.appendCustomEntry(ROLE_RESET_TYPE, { fromRole: distillFromRole, toRole: distillToRole });
			} else {
				manager.appendCustomMessageEntry(CLONE_SEED_TYPE, knowledge.seedText, true, {
					roleSwitch: true,
					clonedFrom: name,
					sourceRole: distillFromRole,
					targetRole: distillToRole,
					readCount: knowledge.readCount,
					conclusionCount: knowledge.conclusionCount,
					estimatedTokens: knowledge.estimatedTokens,
					compacted: false,
				});
				if (knowledge.needsCompaction && knowledge.compactionInputText) {
					inlineRoleCompaction = {
						meta: roleMeta,
						estimatedTokens: knowledge.estimatedTokens,
						compactionInputText: knowledge.compactionInputText,
						overflowPaths: knowledge.compactionOverflowPaths,
						preserveHistory: true,
					};
				}
			}
			memberLive.clear(name);
		}
	}

	const enableCodemode = cmd.codemode !== false;
	const enableReadonlySandbox = cmd.readonlySandbox !== false;
	if (cmd.supportsBashAdmit === true) hostSupportsBashAdmit = true;
	const memberCompaction = normalizeMemberCompaction(cmd.memberCompaction);
	// Explorer explicitly disables bili (billion-context) and its compress tool so context stays pure per task and resets cleanly via in-cache distillation.
	const allowBili = memberCompaction.bili && role !== "explorer";
	const effectiveCompaction = resolveRoleCompactionSpec(role, memberCompaction);
	const agentDir = getAgentDir();
	const settingsManager = createMemberSettingsManager(cwd, agentDir, effectiveCompaction, allowBili);
	if ("initialContext" in cmd) {
		memberContexts.set(name, incomingMemberContext(name, cmd.initialContext));
	}
	if ("readOnlyTask" in cmd) {
		if (cmd.readOnlyTask === true) memberReadOnlyTasks.set(name, true);
		else memberReadOnlyTasks.delete(name);
	}
	if ("writeScope" in cmd) {
		const rawScope = Array.isArray(cmd.writeScope) ? normalizeWriteScopeList(cmd.writeScope) : [];
		if (rawScope.length > 0) memberWriteScopes.set(name, rawScope);
		else memberWriteScopes.delete(name);
	}
	const ordonRoot = resolveOrdonRoot({ ordonRoot: cmd.ordonRoot, sessionFile, cwd });
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	const teamName = teamNameFromOrdonRoot(ordonRoot);
	const hasWorktreeLock = typeof cmd.worktreeLock === "string" && cmd.worktreeLock.trim().length > 0;
	const spawnedTaskWorktreeId = worktreeTaskIdFromCwd(cwd);
	if (!spawnedTaskWorktreeId || memberDeliveredFrozenTasks.get(name) !== spawnedTaskWorktreeId) {
		memberDeliveredFrozenTasks.delete(name);
	}
	const listOwnOpenTasks = () => {
		// Both `plan` task binding, `deliver` auto-binding, and the post-delivery worktree freeze guard rely on this list:
		// an unreadable ledger must not silently return an empty table, but throw a recognizable error instead, preventing
		// "bound to the wrong task" or "thought there was nothing to do".
		const disk = readDiskTaskLedger(ordonRoot);
		if (!disk.ok) {
			throw new Error(
				`${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${disk.reason}): ${disk.path}; updatable tasks cannot be reconciled - fix the ledger and retry.`,
			);
		}
		return disk.tasks.flatMap((r) => {
			// Generation isolation: a rehired name is a different person, so the predecessor's still-open rows (e.g. a `pending_review`
			// deliverable) must not resurface in the newcomer's binding list. Rows without a generation stay visible to everyone.
			// Tasks still waiting on upstream dependencies (`waitingDependency === true`) are not dispatched yet and must not be bound.
			if (!(r.target === name && r.waitingDependency !== true && typeof r.taskId === "string" && r.taskId && (r.generation === undefined || r.generation === generation))) {
				return [];
			}
			const plan = normalizeStoredPlan(r.plan);
			return [
				{
					taskId: r.taskId,
					...(typeof r.workflowId === "string" && r.workflowId.trim() ? { workflowId: r.workflowId.trim() } : {}),
					...(typeof r.reviewOf === "string" && r.reviewOf.trim() ? { reviewOf: r.reviewOf.trim() } : {}),
					...(typeof r.worktreeId === "string" && r.worktreeId.trim() ? { worktreeId: r.worktreeId.trim() } : {}),
					...(r.state ? { state: r.state } : {}),
					...(r.readOnly === true ? { readOnly: true } : {}),
					...(r.reportedDone === true ? { reportedDone: true } : {}),
					...(r.requireVerdict === true ? { requireVerdict: true } : {}),
					...(typeof r.reworkCount === "number" && Number.isFinite(r.reworkCount) ? { reworkCount: r.reworkCount } : {}),
					...(typeof r.deliverableVersion === "number" && Number.isFinite(r.deliverableVersion)
						? { deliverableVersion: r.deliverableVersion }
						: {}),
					...(plan ? { plan } : {}),
				},
			];
		});
	};
	const ownWorktreesDir =
		sessionFile && /(?:^|[\\/])members[\\/][^\\/]+[\\/]session\.jsonl$/i.test(sessionFile)
			? join(dirname(sessionFile), "worktrees")
			: undefined;
	let sessionPi: ExtensionAPI | undefined;
	const extensionFactories = [
		createMemberContextExtension(name, generation, cwd, projectRoot, role, listOwnOpenTasks, (pi) => {
			sessionPi = pi;
		}),
		createRoleToolGateExtension(role),
		createWorktreeGuardExtension(name, generation, cwd, hasWorktreeLock, role, projectRoot, teamName, enableReadonlySandbox, listOwnOpenTasks, ownWorktreesDir),
		...(enableCodemode ? [createCodemodeExtension({ models: false })] : []),
	];
	const allowedSkills = isValidSkillList(cmd.skills) ? normalizeSkillNames(cmd.skills) : [];
	const memberExtensionAllowlist = normalizeMemberExtensionAllowlist(cmd.memberExtensions);
	// Pin `DefaultResourceLoader` cwd to `projectRoot` so Pi's `extensionCache` stays warm across all isolated
	// `wt/wf-*` worktrees (preventing `jiti({ moduleCache: false })` recompilation per worktree), while keeping
	// `AGENTS.md` context files bound to the real worktree `cwd` via `agentsFilesOverride`.
	const loaderCwd = projectRoot && existsSync(projectRoot) ? projectRoot : cwd;
	let extSelection: { loadAll: boolean; paths: string[] };
	if (memberExtensionAllowlist.includes("*") || typeof DefaultPackageManager !== "function") {
		extSelection = { loadAll: true, paths: [] };
	} else {
		try {
			const candidates = await resolveCachedExtensionCandidates(loaderCwd, cwd, agentDir, settingsManager, allowBili);
			extSelection = selectAllowedMemberExtensionPaths(candidates, {
				allowlist: memberExtensionAllowlist,
				allowBili,
				isBiliSource: isBiliPackageSource,
			});
		} catch {
			// Fail-safe fallback: if package discovery unexpectedly throws, keep normal Pi extension resolution.
			extSelection = { loadAll: true, paths: [] };
		}
	}
	const worktreeSkillsDir = loaderCwd !== cwd ? join(cwd, ".pi", "skills") : undefined;
	const hasWorktreeSkillsDir = Boolean(allowedSkills.length > 0 && worktreeSkillsDir && existsSync(worktreeSkillsDir));
	const worktreeSystemMd = loaderCwd !== cwd ? join(cwd, ".pi", "SYSTEM.md") : undefined;
	const hasWorktreeSystemMd = Boolean(worktreeSystemMd && existsSync(worktreeSystemMd));
	const worktreeAppendSystemMd = loaderCwd !== cwd ? join(cwd, ".pi", "APPEND_SYSTEM.md") : undefined;
	const hasWorktreeAppendSystemMd = Boolean(worktreeAppendSystemMd && existsSync(worktreeAppendSystemMd));
	const appendSystemPromptEntries: string[] = [];
	if (hasWorktreeAppendSystemMd) appendSystemPromptEntries.push(worktreeAppendSystemMd!);
	if (typeof cmd.systemPrompt === "string" && cmd.systemPrompt) appendSystemPromptEntries.push(cmd.systemPrompt);
	const loader = new DefaultResourceLoader({
		cwd: loaderCwd,
		agentDir,
		settingsManager,
		// Headless member sessions never render TUI themes or slash prompt templates.
		noThemes: true,
		noPromptTemplates: true,
		// Strip non-whitelisted foreground/personal global extensions BEFORE `jiti` compiles them, while automatically
		// keeping `bili` (when enabled), Provider-registering extensions (e.g. `magpie.ts`), and `memberExtensions`.
		...(!extSelection.loadAll
			? {
					noExtensions: true,
					...(extSelection.paths.length > 0 ? { additionalExtensionPaths: extSelection.paths } : {}),
				}
			: {}),
		// Disable the models API when codemode is enabled on the member side (prevents bypassing the role model layering and saves tool-description tokens).
		extensionFactories,
		// Order the Ordon inline extension before all user global extensions so that `before_agent_start` path stabilization and
		// `tool_call` role/worktree gates take effect before any third-party global extension; if member-side bili is disabled by config, the extension is filtered out entirely.
		extensionsOverride: (result) => {
			const allowed = allowBili
				? result.extensions
				: result.extensions.filter((ext) => !isBiliExtension(ext));
			return {
				...result,
				extensions: [
					...allowed.filter((ext) => ext.path.startsWith("<inline:")),
					...allowed.filter((ext) => !ext.path.startsWith("<inline:")),
				],
			};
		},
		// Member skill isolation: default `[]` disables all skills (both initial scan via `noSkills` and post-bind `resources_discover` via `skillsOverride`),
		// while explicit allowlists (`roleSkills` / `managerSkills`) expose only the selected skills (or `["*"]` for all loaded skills). Foreground Boss is unaffected.
		...(allowedSkills.length === 0 ? { noSkills: true } : {}),
		...(hasWorktreeSkillsDir ? { additionalSkillPaths: [worktreeSkillsDir!] } : {}),
		skillsOverride: (result) => {
			let skills = filterMemberSkills(result.skills, allowedSkills);
			if (hasWorktreeSkillsDir && worktreeSkillsDir) {
				// If a skill exists in both `projectRoot/.pi/skills` and the isolated worktree's `.pi/skills`, prefer the worktree version.
				const wtPrefix = `${resolve(worktreeSkillsDir)}${sep}`;
				const byName = new Map<string, (typeof skills)[number]>();
				for (const sk of skills) {
					const prev = byName.get(sk.name);
					if (!prev || resolve(sk.filePath).startsWith(wtPrefix)) {
						byName.set(sk.name, sk);
					}
				}
				skills = [...byName.values()];
			}
			return {
				skills,
				diagnostics: allowedSkills.length === 0 ? [] : result.diagnostics,
			};
		},
		// Preserve live per-worktree `AGENTS.md` context files when `loaderCwd` is pinned to `projectRoot`.
		...(loaderCwd !== cwd && typeof loadProjectContextFiles === "function"
			? {
					agentsFilesOverride: () => ({
						agentsFiles: loadProjectContextFiles({ cwd, agentDir }),
					}),
				}
			: {}),
		// Preserve per-worktree `.pi/SYSTEM.md` when `loaderCwd` is pinned to `projectRoot`.
		...(hasWorktreeSystemMd ? { systemPrompt: worktreeSystemMd } : {}),
		// Role rules go through an appended system prompt (not an override): the host's tool manual stays,
		// and our role constraints (plus any worktree `.pi/APPEND_SYSTEM.md`) are appended after it.
		...(appendSystemPromptEntries.length > 0 ? { appendSystemPrompt: appendSystemPromptEntries } : {}),
	});
	await loader.reload();
	const tools = toolsForRole(role, cmd.tools, loader, enableCodemode, allowBili);

	const modelSpec = typeof cmd.model === "string" && cmd.model.trim() ? cmd.model.trim() : undefined;
	const explicitThinking = isThinkingLevel(cmd.thinkingLevel) ? cmd.thinkingLevel : undefined;
	const modelRuntime = await getSharedModelRuntime(agentDir);
	let resolvedModel: ReturnType<ModelRuntimeType["getModels"]>[number] | undefined;
	let resolvedThinking = explicitThinking;
	let pendingModelWarning: string | undefined;
	if (modelSpec) {
		const resolved = resolveConfiguredModelForMember(
			modelSpec,
			explicitThinking,
			modelRuntime.getModels(),
			(provider) => modelRuntime.hasConfiguredAuth(provider),
			ordonRoot,
		);
		resolvedModel = resolved.model;
		resolvedThinking = resolved.thinkingLevel;
		pendingModelWarning = resolved.warning;
		if (pendingModelWarning && !resolvedModel && !extSelection.loadAll) {
			pendingModelWarning +=
				' (if this model comes from a custom Pi provider extension not auto-detected, add it to config.memberExtensions or ["*"])';
		}
	}

	const department = typeof cmd.department === "string" ? cmd.department : "";
	const parentDepartment = typeof cmd.parentDepartment === "string" ? cmd.parentDepartment : "";
	const customTools = createMemberTools(
		tools,
		generation,
		role,
		department,
		(event) => {
			const entry = sessions.get(name);
			if (entry) {
				if (event.kind === "talk" || event.kind === "create_wf") {
					entry.awaitingReply = true;
				} else if (event.kind === "deliver") {
					entry.awaitingReply = false;
					let openTasks: Array<{ taskId: string; worktreeId?: string; state?: string }> = [];
					try {
						openTasks = listOwnOpenTasks();
					} catch {
						openTasks = [];
					}
					const cwdWtId = worktreeTaskIdFromCwd(entry.cwd);
					if (
						event.taskId &&
						cwdWtId &&
						(cwdWtId === event.taskId || openTasks.some((t) => t.taskId === event.taskId && t.worktreeId === cwdWtId))
					) {
						memberDeliveredFrozenTasks.set(name, cwdWtId);
					}
					if (
						shouldDeferAndSealDoneReport({
							busy: entry.busy,
							escalate: false,
							taskId: event.taskId,
							openTasks,
						})
					) {
						entry.doneSealedTaskId = event.taskId;
						entry.deferredDoneReports.push(event);
						return true;
					}
				} else if (event.kind === "report") {
					if (event.reportKind === "blocker") entry.awaitingReply = true;
					else if (event.reportKind === "done") {
						entry.awaitingReply = false;
						let openTasks: Array<{ taskId: string; worktreeId?: string; state?: string }> = [];
						try {
							openTasks = listOwnOpenTasks();
						} catch {
							openTasks = [];
						}
						const cwdWtId = worktreeTaskIdFromCwd(entry.cwd);
						if (
							event.taskId &&
							cwdWtId &&
							(cwdWtId === event.taskId || openTasks.some((t) => t.taskId === event.taskId && t.worktreeId === cwdWtId))
						) {
							memberDeliveredFrozenTasks.set(name, cwdWtId);
						}
						if (
							shouldDeferAndSealDoneReport({
								busy: entry.busy,
								escalate: event.escalate,
								taskId: event.taskId,
								openTasks,
							})
						) {
							entry.doneSealedTaskId = event.taskId;
							entry.deferredDoneReports.push(event);
							return true;
						}
					}
				}
			}
			return send({ type: "event", name, event });
		},
		(request) => {
			const entry = requireSession(name);
			if (entry.stopping) throw new Error(`${name} is stopping`);
			// An unreadable ledger does not grant wait: whether the awaited child task exists cannot be verified, and silently assuming an empty table makes members miss waits and superiors think nobody is there.
			const disk = readDiskTaskLedger(ordonRoot);
			if (!disk.ok) {
				return {
					skipped: true,
					reason: `${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${disk.reason}): ${disk.path}; pending child tasks cannot be reconciled - fix the ledger and retry.`,
				};
			}
			const diskTasks = disk.tasks;
			const { delegatedTasks, ownedWorkflows } = readDiskManagerWaitOwnership(ordonRoot, name, role, diskTasks);
			const activeWorkflowIds =
				role === "manager"
					? new Set(ownedWorkflows.filter((wf) => wf.status === "running").map((wf) => wf.id))
					: undefined;
			const awaitingSettlementWorkflowIds =
				role === "manager"
					? ownedWorkflows.filter((wf) => wf.status === "awaiting_settlement").map((wf) => wf.id)
					: undefined;
			const blockedWorkflowIds =
				role === "manager"
					? ownedWorkflows.filter((wf) => wf.status === "blocked").map((wf) => wf.id)
					: undefined;
			const runningBgTaskIds = readDiskRunningBgTaskIds(ordonRoot, name, generation);
			const verdict = checkMemberWait({
				role,
				awaitingReply: Boolean(entry.awaitingReply),
				hasRunningBgTasks: runningBgTaskIds.size > 0,
				runningBgTaskIds,
				...(activeWorkflowIds && activeWorkflowIds.size > 0 ? { activeWorkflowIds } : {}),
				...(awaitingSettlementWorkflowIds && awaitingSettlementWorkflowIds.length > 0 ? { awaitingSettlementWorkflowIds } : {}),
				...(blockedWorkflowIds && blockedWorkflowIds.length > 0 ? { blockedWorkflowIds } : {}),
				requestedTasks: request.tasks,
				requestedBgTasks: request.bgTasks,
				requestedWorkflowId: request.workflowId,
				requestedEvents: request.events,
				delegatedTasks,
			});
			if (!verdict.allowed) {
				return { skipped: true, reason: verdict.reason };
			}
			cancelWait(entry);
			const needsBarrier = memberWaitNeedsHostNotice(request);
			const notifyHost = needsBarrier || role === "manager";
			entry.wait = { deadline: performance.now() + request.seconds * 1000, ...(notifyHost ? { notifyHost: true } : {}) };
			if (needsBarrier) {
				send({
					type: "event",
					name,
					event: buildWaitBarrierEvent({
						role,
						generation,
						...(request.mode !== undefined ? { mode: request.mode } : {}),
						...(request.tasks !== undefined ? { tasks: request.tasks } : {}),
						...(request.bgTasks !== undefined ? { bgTasks: request.bgTasks } : {}),
						...(request.events !== undefined ? { events: request.events } : {}),
						...(request.idleTimeoutMs !== undefined ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
					}),
				});
			}
			return undefined;
		},
		(taskId, section, filter, format, include, wfIds, detail, maxChars) => {
			const entry = sessions.get(name);
			let liveRegistry:
				| {
						allTools: Array<{ name: string; exposure: "direct" | "model-only" | "codemode" | "deferred" | "hidden" }>;
						activeTools: string[];
						codemodeMode?: "on" | "only";
				  }
				| undefined;
			if (entry) {
				try {
					const all = entry.session.getAllTools?.();
					const active = entry.session.getActiveToolNames?.();
					if (Array.isArray(all) && Array.isArray(active) && (all.length > 0 || active.length > 0)) {
						const rawMode = sessionPi?.getSettings?.()?.codemode?.mode;
						liveRegistry = {
							allTools: all.map((tool) => ({ name: tool.name, exposure: tool.exposure })),
							activeTools: [...active],
							...(rawMode === "on" || rawMode === "only" ? { codemodeMode: rawMode } : {}),
						};
					}
				} catch {
					// Fall back to unknown registry when session tool inspection is unavailable.
				}
			}
			const modelContextWindows: Record<string, number> = {};
			for (const model of modelRuntime.getModels()) {
				if (typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow)) {
					modelContextWindows[`${model.provider}/${model.id}`] = model.contextWindow;
					if (!(model.id in modelContextWindows)) {
						modelContextWindows[model.id] = model.contextWindow;
					}
				}
			}
			return readMemberTasksAsync({
				ordonRoot,
				memberName: name,
				role,
				...(taskId !== undefined ? { taskId } : {}),
				generation,
				...(section !== undefined ? { section } : {}),
				...(filter !== undefined ? { filter } : {}),
				modelContextWindows,
				...(format !== undefined ? { format } : {}),
				...(include !== undefined ? { include } : {}),
				...(wfIds !== undefined ? { wfIds } : {}),
				...(liveRegistry !== undefined ? { liveRegistry } : {}),
				codemodeEnabled: entry?.codemode ?? enableCodemode,
				...(detail !== undefined ? { detail } : {}),
				...(maxChars !== undefined ? { maxChars } : {}),
			});
		},
		listOwnOpenTasks,
		parentDepartment,
		(request) => callHostRpc(name, generation, request),
		() => memberLanguageOf(ordonRoot),
		(taskId) => {
			// A real deliver goes over `member_rpc`, so the `event.kind === "deliver"` seal below never sees it. Seal the closing turn here exactly like
			// that event does — with the same sole-task condition: sealing unconditionally would hard-block every tool call of a second queued task.
			const entry = sessions.get(name);
			if (!entry) return false;
			let openTasks: Array<{ taskId: string; worktreeId?: string; state?: string }> = [];
			try {
				openTasks = listOwnOpenTasks();
			} catch {
				openTasks = [];
			}
			const cwdWtId = worktreeTaskIdFromCwd(entry.cwd);
			if (
				taskId &&
				cwdWtId &&
				(cwdWtId === taskId || openTasks.some((t) => t.taskId === taskId && t.worktreeId === cwdWtId))
			) {
				memberDeliveredFrozenTasks.set(name, cwdWtId);
			}
			return sealDeliveredTurn(entry, generation, taskId, { busy: entry.busy, openTasks });
		},
		() => memberWaitTimeoutMsOf(ordonRoot),
	);

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		sessionManager: manager,
		resourceLoader: loader,
		...(modelRuntime ? { modelRuntime } : {}),
		...(resolvedModel ? { model: resolvedModel } : {}),
		...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
		tools,
		...(!allowBili ? { excludeTools: [...BILI_TOOL_NAMES] } : {}),
		customTools,
	});
	// Extensions must be bound before `session_start` fires.
	//
	// `createAgentSession()` only loads extensions; without binding, the host's lifecycle events are never emitted:
	// so any extension hooked on `session_start` (e.g. Loom pointing the provider at its proxy)
	// **never takes effect for members** — their requests go straight upstream and Loom sees not one byte (observed: member sessions
	// show records=0 in Loom while the boss's TUI session has dozens or hundreds).
	// `mode: "print"` is used because members have no UI; `onError` turns extension exceptions into events, so one failing extension
	// cannot silently kill a member.
	try {
		await session.bindExtensions({
			mode: "print",
			onError: (error) => {
				send({ type: "event", name, event: { kind: "log", text: `extension error (${error.event}): ${error.error}` } });
			},
		});
		// If the configured modelSpec comes from a custom provider registered by an extension, the provider only joins the registry after `bindExtensions()`
		// (and dynamic/stored models only populate after `refresh({ allowNetwork: false })`, matching Pi's `createAgentSessionServices`):
		// refresh and resolve once more here, warning only if the second resolution still misses.
		if (modelSpec && !resolvedModel) {
			if (typeof modelRuntime.refresh === "function") {
				try {
					await modelRuntime.refresh({ allowNetwork: false });
				} catch {
					// Keep existing snapshot on refresh error and still attempt resolution below.
				}
			}
			const retryResolved = resolveConfiguredModelForMember(
				modelSpec,
				explicitThinking,
				modelRuntime.getModels(),
				(provider) => modelRuntime.hasConfiguredAuth(provider),
				ordonRoot,
			);
			if (retryResolved.model) {
				await session.setModel(retryResolved.model);
				if (retryResolved.thinkingLevel) session.setThinkingLevel(retryResolved.thinkingLevel);
				pendingModelWarning = retryResolved.warning;
			} else if (retryResolved.warning) {
				pendingModelWarning = retryResolved.warning;
			}
		}
		if (pendingModelWarning) {
			send({
				type: "event",
				name,
				event: { kind: "log", generation, level: "warning", text: `${codename}(${name}) ${pendingModelWarning}` },
			});
		}
		const activeModelSpec = session.model ? `${session.model.provider}/${session.model.id}` : undefined;
		const activeThinking = isThinkingLevel(session.thinkingLevel) ? session.thinkingLevel : undefined;
		if (activeModelSpec || activeThinking || pendingModelWarning) {
			send({
				type: "event",
				name,
				event: {
					kind: "model_info",
					generation,
					...(activeModelSpec ? { model: activeModelSpec } : {}),
					...(activeThinking ? { thinkingLevel: activeThinking } : {}),
					...(pendingModelWarning ? { fallback: true } : {}),
				},
			});
		}
		// The name goes into session_info so external observers can distinguish generations of same-named members.
		session.setSessionName(`${codename}#${generation}`);
		// Terminal-deliver / wait safety net: Pi's `shouldTerminateToolBatch` only terminates when EVERY tool call in the
		// assistant message returns `terminate: true`. If a model pairs `plan`/`board`/`create_wf` with `deliver(...)` or
		// `wait(...)` in the same turn, returning `{ action: "end" }` here avoids a wasted full-context stop-tail LLM round
		// (and for `wait()`, stops the spurious follow-up `turn_start` from cancelling `entry.wait` and falsely failing a
		// manager's workflow step) while never parking over a sibling tool error or dropping queued steers/follow-ups.
		const previousFinishTurn = session.agent.finishTurn;
		session.agent.finishTurn = async (turn, signal) => {
			const previousDecision = (await previousFinishTurn?.(turn, signal)) || undefined;
			if (previousDecision?.action === "end") return previousDecision;
			const liveEntry = sessions.get(name);
			if (
				liveEntry &&
				liveEntry.generation === generation &&
				!liveEntry.distilling &&
				liveEntry.pendingSteers.size === 0 &&
				!session.agent.hasQueuedMessages() &&
				shouldFinishTurnEarly({
					doneSealedTaskId: liveEntry.doneSealedTaskId,
					hasPendingWait: Boolean(liveEntry.wait),
					toolResults: turn?.toolResults,
				})
			) {
				return { action: "end" };
			}
			return previousDecision;
		};
	} catch (error) {
		session.dispose();
		throw error;
	}
	if (inlineRoleCompaction) {
		await compactRoleSwitchSeedInManager(session, manager, modelRuntime, inlineRoleCompaction, name, generation);
	} else if (sessionFile && !previousSession) {
		const pendingClone = readPendingCloneCompaction(sessionFile);
		if (pendingClone) {
			const compacted = await compactPendingCloneSeed(session, modelRuntime, sessionFile, cwd, pendingClone, name, generation);
			if (compacted) {
				// After compaction wrote a clean final seed, reopen once to make memory and on-disk session fully consistent (triggered once, only the first time).
				session.dispose();
				return await openMemberSession({ ...cmd, roleDistill: undefined }, name, cwd, generation, undefined);
			}
		}
	}
	if (broken) {
		// Only the prompt changes: other commands (status / say / abort / dispose) keep working.
		session.prompt = (async () => {
			throw new Error("PI_ORDON_DEBUG_BROKEN=1: this turn was intentionally broken (probe use)");
		}) as typeof session.prompt;
	}

	session.subscribe((event) => {
		// Events carry a generation: the foreground uses it to block a previous session's trailing events from a new member (report H3).
		forwardEvent(name, event, generation);
	});
	return { session, modelRuntime };
}

const sessionChanges = new Map<string, Promise<void>>();

/** Rebuilding and handing over the same session must happen strictly in order. */
async function changeSession(name: string, change: () => Promise<void>): Promise<void> {
	const previous = sessionChanges.get(name);
	const running = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => {
		if (closingSessions) throw new Error("rack is shutting down");
		return change();
	});
	sessionChanges.set(name, running);
	try {
		await running;
	} finally {
		if (sessionChanges.get(name) === running) sessionChanges.delete(name);
	}
}

/**
 * Serialize `prompt` submission: call the underlying `session.prompt` only after the previous pre-check landed,
 * preventing two concurrent inputs from passing `_preparePrompt` together into `_startRun` and corrupting `_isAgentRunActive`;
 * stopping also awaits every in-flight pre-check, so nothing enters the session after cancellation.
 */
function submitPrompt(entry: SessionEntry, text: string, options: NonNullable<Parameters<SessionEntry["session"]["prompt"]>[1]>): Promise<void> {
	if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
	if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
	return entry.promptGate.enqueue((release) => {
		if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
		if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
		if (sessions.get(entry.name) !== entry) return Promise.reject(new Error(`session changed: ${entry.name}`));
		return entry.session.prompt(text, {
			...options,
			preflightResult: (disposition) => {
				release();
				options.preflightResult?.(disposition);
			},
		});
	});
}

/**
 * Deliver a custom message through the same pre-check gate, avoiding a concurrent start with a `prompt` still in `_preparePrompt`.
 *
 * Note: Pi SDK's `sendCustomMessage(..., { triggerTurn: true })` enqueues and returns synchronously only when `isStreaming === true`; if the member is currently idle/waiting (`isStreaming === false`), it `await`s `_startRun(...)`
 *   it enqueues synchronously and returns; if the member is currently idle/waiting (`isStreaming === false`), it `await`s `_startRun(...)`
 * blocking until the whole multi-step LLM + tool turn finally reaches `agent_settled`. Hence the `onDispatched` callback confirms delivery right after
 * `sendCustomMessage` takes over synchronously, so the outer RPC is never stuck for 900s or wrongly triggers a duplicate hand-over.
 */
function submitCustomMessage(
	entry: SessionEntry,
	message: Parameters<SessionEntry["session"]["sendCustomMessage"]>[0],
	options: Parameters<SessionEntry["session"]["sendCustomMessage"]>[1],
	onDispatched?: (disposition: "queued" | "started") => void,
): Promise<void> {
	if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
	if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
	return entry.promptGate.enqueue((release) => {
		if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
		if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
		if (sessions.get(entry.name) !== entry) return Promise.reject(new Error(`session changed: ${entry.name}`));
		const streamingNow = entry.session.isStreaming;
		if (!streamingNow) cancelWait(entry);
		// `sendCustomMessage` already set `_isAgentRunActive = true` or enqueued within the synchronous segment, so release the gate immediately to avoid blocking later steer/followUp.
		const delivery = entry.session.sendCustomMessage(message, options);
		release();
		onDispatched?.(streamingNow ? "queued" : "started");
		return delivery;
	});
}

/**
 * Flush the member's buffered multi-path steers:
 * - `turn_end`: the member is still streaming, and `sendCustomMessage(..., { deliverAs: "steer" })` synchronously writes into `agent.steeringQueue`,
 *   which Pi's `getSteeringMessages()` consumes immediately as this merged message;
 * - `settled`: the steer landed in the very narrow async window between `turn_end` and `agent_settled`; Pi's `_deferredSettledActions`
 *   continues the next turn, and `drainingSteer` keeps this turn's `forwardEvent` from settling early;
 * - `idle`: fallback relay for an earlier `prompt` that failed during pre-check and never entered `agent_start`, so queued steers do not linger.
 */
function flushDeferredDoneReports(entry: SessionEntry): void {
	if (entry.deferredDoneReports.length === 0) return;
	const queued = entry.deferredDoneReports.splice(0);
	for (const event of queued) {
		send({ type: "event", name: entry.name, event });
	}
}

function flushPendingSteers(entry: SessionEntry, phase: "turn_end" | "settled" | "idle"): boolean {
	if (closingSessions || entry.stopping || sessions.get(entry.name) !== entry) return false;
	const merged = entry.pendingSteers.drain();
	if (merged === undefined) return false;
	entry.doneSealedTaskId = undefined;
	flushDeferredDoneReports(entry);
	const message = { customType: "ordon-receipt", content: merged, display: true };
	const options = { triggerTurn: true, deliverAs: "steer" as const };
	if (phase === "turn_end") {
		cancelWait(entry);
		void entry.session.sendCustomMessage(message, options).catch((error) => {
			const reason = (error as Error).message;
			send({
				type: "event",
				name: entry.name,
				event: { kind: "log", generation: entry.generation, level: "warning", text: `steer merged delivery failed: ${reason}` },
			});
		});
		return true;
	}
	if (phase === "settled") {
		entry.drainingSteer = true;
		entry.busy = true;
		cancelWait(entry);
		void entry.session.sendCustomMessage(message, options).catch((error) => {
			const reason = (error as Error).message;
			entry.drainingSteer = false;
			if (entry.session.isIdle) entry.busy = false;
			send({
				type: "event",
				name: entry.name,
				event: { kind: "log", generation: entry.generation, level: "warning", text: `steer fallback resume failed: ${reason}` },
			});
			if (entry.inflight.size > 0) settleTasks(entry, reason);
		});
		return true;
	}
	entry.busy = true;
	void submitCustomMessage(entry, message, options)
		.catch((error) => {
			const reason = (error as Error).message;
			send({
				type: "event",
				name: entry.name,
				event: { kind: "log", generation: entry.generation, level: "warning", text: `steer idle fallback delivery failed: ${reason}` },
			});
			if (entry.inflight.size > 0) settleTasks(entry, reason);
		})
		.finally(() => {
			if (entry.session.isIdle) {
				if (!flushPendingSteers(entry, "idle")) entry.busy = false;
			}
		});
	return true;
}

async function abortMember(entry: SessionEntry): Promise<void> {
	if (entry.stopping) throw new Error(`${entry.name} is stopping`);
	entry.stopping = true;
	entry.stopVersion = (entry.stopVersion ?? 0) + 1;
	const wasWaiting = Boolean(entry.wait);
	cancelWait(entry);
	cancelPendingHostRpcs((item) => item.name === entry.name, "The member session was aborted.");
	releaseMemberBashLeasesInRack(entry.name);
	streamTailBuffers.delete(entry.name);
	entry.pendingSteers.clear();
	entry.drainingSteer = false;
	const cancelledIds = [...entry.inflight.keys()];
	entry.inflight.clear();
	const { session } = entry;
	try {
		// Debug hook: with `PI_ORDON_DEBUG_ABORT_BROKEN=1` abort throws immediately, to exercise the
		// "abort failure must still reset busy" path (used by test/rack/rack-routing.test.ts).
		if (process.env.PI_ORDON_DEBUG_ABORT_BROKEN === "1") throw new Error(`simulated abort failure: ${entry.name}`);
		session.clearQueue();
		const aborting = session.abort();
		if (entry.promptGate.pending.size === 0) {
			await aborting;
		} else {
			// Pi's input hooks and auth may still be preparing this message asynchronously. Cancel once more after preparation completes.
			const abortPreflights = Promise.all([...entry.promptGate.pending]).then(async () => {
				session.clearQueue();
				await session.abort();
			});
			await Promise.all([aborting, abortPreflights]);
		}
	} finally {
		// When abort throws (broken pipe, released session) the in-flight flag must still be reset: this turn can no longer end,
		// and a lingering busy would make every delivery after reconnect queue as "still in flight", never reaching settlement.
		entry.busy = false;
		entry.stopping = false;
		entry.doneSealedTaskId = undefined;
		try {
			const stats = reconciledUsageOf(entry);
			send({ type: "event", name: entry.name, event: { kind: "usage", generation: entry.generation, usage: stats.tokens, cost: stats.cost } });
		} catch {
			// Best-effort usage push before flushing deferred reports and abort settled.
		}
		flushDeferredDoneReports(entry);
		for (const id of cancelledIds) {
			send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation, id, error: "task stopped" } });
		}
		if (wasWaiting) send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation } });
	}
}

/** The handover is evidenced by the message already written into the session file. Retries reuse that evidence. */
async function receiveHandover(entry: SessionEntry, stopVersion: number | undefined, deliveryId: string, text: string): Promise<void> {
	const { session, name } = entry;
	const file = session.sessionFile;
	if (!file) throw new Error("handoff requires a persistable member session");
	const marker = `[ordon-handover ${deliveryId}]\n`;
	const received = () => existsSync(file) && session.sessionManager.getEntries().some((item) => {
		const content = item.type === "custom_message" && item.customType === "ordon-handover" ? item.content
			: item.type === "message" && item.message.role === "user" ? item.message.content : undefined;
		return typeof content === "string" ? content.startsWith(marker)
			: content?.some((part) => part.type === "text" && part.text.startsWith(marker));
	});
	await session.waitForIdle();
	// A handover must land on the explorer's clean root branch, never inside (and then wiped with) a distillation turn.
	while (entry.distillDone) {
		await awaitDistill(entry);
		await session.waitForIdle();
	}
	if (closingSessions) throw new Error("rack is shutting down");
	if (sessions.get(name) !== entry) throw new Error(`session changed: ${name}`);
	if (entry.stopVersion !== stopVersion || entry.stopping) throw new Error(`${name}'s task has stopped`);
	if (received()) return;
	let unsubscribe: (() => void) | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			unsubscribe = session.subscribe((event) => {
				if (event.type === "message_end" && (event.message.role === "user" || event.message.role === "custom")) {
					// Pi emits the event first, appends JSONL in the same call stack, and verifies credentials afterwards.
					queueMicrotask(() => { if (received()) resolve(); });
				}
			});
			const content = marker + text;
			const delivery = entry.inflight.size || entry.wait
				? submitCustomMessage(entry, { customType: "ordon-handover", content, display: true }, { triggerTurn: true, deliverAs: "followUp" })
				: submitPrompt(entry, content, { source: "extension", expandPromptTemplates: false });
			void delivery.then(
				() => received() ? resolve() : reject(new Error("handoff message was not written into the member session")),
				(error: unknown) => received() ? resolve() : reject(error),
			);
		});
	} finally {
		unsubscribe?.();
	}
}

function closeSessions(): Promise<void> {
	closingSessions ??= Promise.resolve().then(async () => {
		cancelPendingHostRpcs(undefined, "The rack is shutting down.");
		await disposeMemberTasksWorker();
		await Promise.allSettled([...sessions.values()].map((entry) => entry.stopping ? entry.session.abort() : abortMember(entry)));
		await Promise.allSettled(sessionChanges.values());
		for (const entry of sessions.values()) {
			entry.session.dispose();
			entry.checkout?.db.close();
		}
		sessions.clear();
		if (cachedModelRuntime) {
			try {
				const mr = await cachedModelRuntime.promise;
				if (typeof mr.settleCredentialWrites === "function") {
					await Promise.race([
						mr.settleCredentialWrites(),
						new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
					]);
				}
			} catch {
				// A credential flush error does not block subprocess exit.
			}
		}
	});
	return closingSessions;
}

async function handle(cmd: Record<string, unknown>): Promise<void> {
	const id = typeof cmd.id === "string" ? cmd.id : undefined;
	const type = String(cmd.type ?? "");
	try {
		if (type === "member_rpc_reply") {
			const rpcId = typeof cmd.rpcId === "string" ? cmd.rpcId : "";
			const pending = rpcId ? pendingHostRpcs.get(rpcId) : undefined;
			if (pending) {
				clearTimeout(pending.timer);
				pendingHostRpcs.delete(rpcId);
				pending.resolve({
					ok: cmd.ok === true,
					text: typeof cmd.text === "string" ? cmd.text : "",
					...(cmd.details && typeof cmd.details === "object"
						? { details: cmd.details as Record<string, unknown> }
						: {}),
				});
			}
			return;
		}
		if (closingSessions && type !== "shutdown") throw new Error("rack is shutting down");
		switch (type) {
			case "hello":
				reply(id, true, {
					pid: process.pid,
					sessions: [...sessions.keys()],
					envClean: process.env.PI_ORDON_IN_RACK === undefined,
				});
				return;
			case "spawn":
			case "cwd":
			case "rebind":
				await changeSession(String(cmd.name), () => spawnSession(cmd));
				return;
			case "handover": {
				const name = String(cmd.name);
				const deliveryId = String(cmd.deliveryId ?? "");
				if (!deliveryId) throw new Error("missing handover id");
				const previous = sessions.get(name);
				const stopVersion = previous?.stopVersion;
				if (previous?.stopping) throw new Error(`${name} is stopping`);
				await changeSession(name, () => {
					if (previous?.stopVersion !== stopVersion) throw new Error(`${name}'s task has stopped`);
					const entry = requireSession(name);
					return receiveHandover(entry, entry.stopVersion, deliveryId, String(cmd.text ?? ""));
				});
				reply(id, true);
				return;
			}
			case "context": {
				const name = String(cmd.name);
				memberContexts.set(name, incomingMemberContext(name, cmd.context));
				reply(id, true);
				return;
			}
			case "task-mode": {
				const name = String(cmd.name);
				if (cmd.readOnly !== undefined) {
					if (cmd.readOnly === true) memberReadOnlyTasks.set(name, true);
					else memberReadOnlyTasks.delete(name);
				}
				if (cmd.writeScope !== undefined) {
					const rawScope = Array.isArray(cmd.writeScope) ? normalizeWriteScopeList(cmd.writeScope) : [];
					if (rawScope.length > 0) memberWriteScopes.set(name, rawScope);
					else memberWriteScopes.delete(name);
				}
				reply(id, true);
				return;
			}
			case "prompt": {
				const name = String(cmd.name);
				const previous = sessions.get(name);
				const stopVersion = previous?.stopVersion;
				if (previous?.stopping) throw new Error(`${name} is stopping`);
				await sessionChanges.get(name);
				if (closingSessions) throw new Error("rack is shutting down");
				if (previous?.stopVersion !== stopVersion) throw new Error(`${name}'s task has stopped`);
				let entry = requireSession(name);
				if (entry.stopping) throw new Error(`${name} is stopping`);
				if (entry.distilling) {
					if (typeof cmd.promptId !== "string" || !cmd.promptId) {
						// Park non-task deliveries (talk, receipts, follow-ups) until the explorer's clean root branch is in place:
						// the distillation turn must never consume a real message whose reply the reset would then wipe.
						entry.pendingSteers.push(String(cmd.text ?? ""));
						reply(id, true, { disposition: "queued" });
						return;
					}
					await awaitDistill(entry);
					if (closingSessions) throw new Error("rack is shutting down");
					if (previous?.stopVersion !== stopVersion) throw new Error(`${name}'s task has stopped`);
					entry = requireSession(name);
					if (entry.stopping) throw new Error(`${name} is stopping`);
				}
				const wasBusy = entry.busy;
				entry.busy = true;
				entry.doneSealedTaskId = undefined;
				const streaming = cmd.streaming === "steer" || cmd.streaming === "followUp" ? cmd.streaming : undefined;
				const promptId = typeof cmd.promptId === "string" ? cmd.promptId : undefined;
				if (!promptId && streaming === "steer" && (entry.session.isStreaming || wasBusy)) {
					// While the member is executing the current turn, buffer multi-path steers and merge-inject them once at the turn_end boundary,
					// avoiding splitting several steers into separate interrupting turns and adding no extra latency.
					entry.pendingSteers.push(String(cmd.text ?? ""));
					reply(id, true, { disposition: "queued" });
					return;
				}
				let text = String(cmd.text ?? "");
				if (!promptId && streaming === "steer" && entry.pendingSteers.size > 0) {
					const prior = entry.pendingSteers.drain();
					if (prior) text = `${prior}\n\n---\n\n${text}`;
				}
				if (!promptId && (entry.wait || (streaming && entry.inflight.size))) {
					// Receipts and follow-ups stay inside the same task and occupy no new user-message range:
					// - if the peer is streaming (`isStreaming === true`), `sendCustomMessage` enqueues synchronously and returns at once;
					// - if the peer is idle in `entry.wait` (`isStreaming === false`), `sendCustomMessage`
					//   `await`s `_startRun()` and blocks the whole multi-step LLM turn, so the RPC ack must be replied immediately after the synchronous takeover enqueue (`onDispatched`);
					//   never block the outer RPC for 900s nor rewrite already-consumed messages into the hand-over book when later turns fail;
					// - and use try/finally so any sync or async failure resets `entry.busy = false` while idle, never deadlocking for good.
					let replied = false;
					const delivery = submitCustomMessage(
						entry,
						{ customType: "ordon-receipt", content: text, display: true },
						{ triggerTurn: true, deliverAs: streaming ?? "followUp" },
						(disposition) => {
							if (replied) return;
							replied = true;
							reply(id, true, { disposition });
						},
					);
					void delivery
						.then(() => {
							if (!replied) {
								replied = true;
								reply(id, true, { disposition: wasBusy ? "queued" : "started" });
							}
						})
						.catch((error) => {
							const reason = (error as Error).message;
							if (!replied) {
								replied = true;
								reply(id, false, undefined, reason);
							} else {
								send({
									type: "event",
									name: entry.name,
									event: { kind: "log", generation: entry.generation, level: "warning", text: `custom message follow-up turn failed: ${reason}` },
								});
								if (entry.inflight.size > 0) {
									settleTasks(entry, reason);
								}
							}
						})
						.finally(() => {
							if (entry.session.isIdle) {
								if (!flushPendingSteers(entry, "idle")) entry.busy = false;
							}
						});
					return;
				}
				// When does this prompt count as "finished": notify uniformly at settled, carrying its own reply text.
				// Do not wait for "the next settled" only — the previous turn's end also settles,
				// and the foreground would wake early and read the previous turn's text (exactly how the insert-probe exposed it).
				if (promptId) {
					entry.inflight.set(promptId, {
						text,
						from: entry.session.messages.length,
					});
					// Reply immediately: tracked assignments are closed by settled, so the reply cannot wait for prompt() to return.
					reply(id, true, { queued: true, busy: wasBusy });
				}
				// No await: the prompt may run for a long time, and the foreground must not block on one command.
				void (async () => {
					let accepted = false;
					try {
						let handled = false;
						await submitPrompt(entry, text, {
							streamingBehavior: streaming,
							preflightResult: (disposition) => {
								handled = disposition === "handled";
								if (!streaming || promptId || handled) return;
								accepted = true;
								reply(id, true, { disposition });
							},
						});
						if (handled && (promptId || Boolean(streaming))) throw new Error("prompt was handled without delivery");
						if (!promptId && !accepted) reply(id, true, { text: entry.session.getLastAssistantText() });
					} catch (error) {
						// The tracked assignment has already been acked, so only the failure can be reported here.
						// The error must be carried: without it, it reads as "finished but said nothing" and the foreground records unknown/success (H4).
						entry.doneSealedTaskId = undefined;
						flushDeferredDoneReports(entry);
						if (promptId) {
							if (!entry.inflight.delete(promptId)) return;
							send({
								type: "event",
								name: entry.name,
								event: { kind: "settled", generation: entry.generation, id: promptId, error: (error as Error).message },
							});
						} else if (!accepted) reply(id, false, undefined, (error as Error).message);
					} finally {
						if (entry.session.isIdle) {
							if (!flushPendingSteers(entry, "idle")) entry.busy = false;
						}
					}
				})();
				return;
			}
			case "abort": {
				const entry = sessions.get(String(cmd.name));
				if (entry) await abortMember(entry);
				reply(id, true);
				return;
			}
			case "release-dir": {
				const name = String(cmd.name);
				let busyReason: string | undefined;
				await changeSession(name, async () => {
					const entry = sessions.get(name);
					if (!entry) return;
					if (entry.busy || entry.wait || entry.inflight.size > 0 || entry.pendingSteers.size > 0) {
						busyReason = `member ${name} still has in-flight tasks or a pending wait; refusing to release the directory`;
						return;
					}
					await entry.session.waitForIdle();
					if (sessions.get(name) !== entry) return;
					if (entry.busy || entry.wait || entry.inflight.size > 0 || entry.pendingSteers.size > 0) {
						busyReason = `member ${name} still has in-flight tasks or a pending wait; refusing to release the directory`;
						return;
					}
					flushPendingTextDelta(name);
					streamTailBuffers.delete(name);
					watchedStreamMembers.delete(name);
					cancelWait(entry);
					entry.session.dispose();
					entry.checkout?.db.close();
					sessions.delete(name);
					releaseMemberBashLeasesInRack(name);
					memberContexts.delete(name);
					memberReadOnlyTasks.delete(name);
					memberWriteScopes.delete(name);
					memberDeliveredFrozenTasks.delete(name);
					memberLive.markDetached(name);
				});
				if (busyReason) {
					// The failure reason must go through reply's `error` field: the host restores the rejection reason from `frame.error`,
					// and stuffing it into `data.error` merely collapses to "rack error", losing the specific reason upstream.
					reply(id, false, undefined, busyReason);
					return;
				}
				reply(id, true, { detached: true });
				return;
			}
			case "compact": {
				const entry = requireSession(String(cmd.name));
				await entry.session.waitForIdle();
				const instructions = typeof cmd.instructions === "string" && cmd.instructions.trim() ? cmd.instructions.trim() : undefined;
				const result = await entry.session.compact(instructions);
				reply(id, true, { tokensBefore: result.tokensBefore, summary: result.summary });
				return;
			}
			case "say": {
				// Append a notification (report M5).
				//
				// It used to be `session.sendUserMessage()`: that is "user input" and joins the agent loop,
				// so a manager receiving one receipt meant an extra model round (costing money and possibly assigning more work),
				// and the receipt mixed into the user-message ranges, causing wrong attribution when slicing replies by range.
				// Now only a custom message is stored: it stays in session history (visible to the model next turn)
				// but never triggers a new turn and never occupies a user-message range.
				const entry = requireSession(String(cmd.name));
				const text = String(cmd.text ?? "");
				if (entry.distilling) {
					// Appending now would land on the branch the explorer reset is about to abandon; replay it onto the clean root branch.
					(entry.distillParkedSays ??= []).push(text);
					reply(id, true, { messages: entry.session.messages.length, appended: true, deferred: true });
					return;
				}
				// Route through Pi's sendCustomMessage instead of appending to sessionManager directly: while the member
				// is streaming (including an assistant tool call awaiting its result), Pi parks a triggerTurn:false custom
				// message in `_pendingCustomMessages` and flushes it at the turn_end boundary. Appending directly there
				// would split assistant(tool_calls) from its tool_result on the next request; after the turn_end flush the
				// receipt follows the real tool result and is visible to the model on the next request without waking a turn.
				const deferred = entry.session.isStreaming;
				await entry.session.sendCustomMessage(
					{
						customType: "ordon-receipt",
						content: [{ type: "text", text }],
						display: true,
						details: { from: "ordon" },
					},
					{ triggerTurn: false },
				);
				reply(id, true, { messages: entry.session.messages.length, appended: true, ...(deferred ? { deferred: true } : {}) });
				return;
			}
			case "wait-settled": {
				// Register only, do not deliver: the foreground uses it to await "this turn finishing".
				const entry = requireSession(String(cmd.name));
				const promptId = String(cmd.promptId ?? "");
				if (!entry.busy && !entry.wait && entry.pendingSteers.size === 0) {
					// Already empty: acknowledge at once.
					if (promptId) send({ type: "event", name: entry.name, event: { kind: "settled", id: promptId, generation: entry.generation } });
					reply(id, true, { settled: true });
					return;
				}
				if (promptId) {
					entry.inflight.set(promptId, { text: "", from: entry.session.messages.length });
				}
				if (entry.wait) {
					const deadlineAt = Date.now() + Math.max(0, Math.round(entry.wait.deadline - performance.now()));
					send({ type: "event", name: entry.name, event: { kind: "waiting", generation: entry.generation, deadlineAt } });
				}
				reply(id, true, { settled: false });
				return;
			}
			case "resume-wait": {
				// Restore a pre-reload `wait()` without sending a prompt or waking an LLM turn.
				// If a real receipt/talk already arrived and made the member busy before this command landed,
				// attach `promptId` to the active turn instead of re-arming `entry.wait`.
				const entry = requireSession(String(cmd.name));
				const promptId = typeof cmd.promptId === "string" && cmd.promptId ? cmd.promptId : "";
				if (promptId) {
					entry.inflight.set(promptId, { text: "", from: entry.session.messages.length, resumeWait: true });
				}
				if (entry.busy || entry.pendingSteers.size > 0) {
					reply(id, true, { waiting: false });
					return;
				}
				const rawSeconds = typeof cmd.seconds === "number" ? cmd.seconds : 3600;
				const seconds = Number.isFinite(rawSeconds) && rawSeconds > 0 ? rawSeconds : 3600;
				const notifyHost = cmd.notifyHost === true;
				cancelWait(entry);
				const deadline = performance.now() + seconds * 1000;
				const deadlineAt = Date.now() + Math.round(seconds * 1000);
				entry.wait = { deadline, ...(notifyHost ? { notifyHost: true } : {}) };
				send({ type: "event", name: entry.name, event: { kind: "waiting", generation: entry.generation, deadlineAt } });
				armWait(entry);
				reply(id, true, { waiting: true, deadlineAt });
				return;
			}
			case "status": {
				const entry = requireSession(String(cmd.name));
				const stats = reconciledUsageOf(entry);
				const preparing = entry.promptGate.pending.size > 0;
				const sessionActive =
					entry.busy ||
					entry.distilling === true ||
					entry.distillDone !== undefined ||
					entry.stopping === true ||
					entry.session.isStreaming ||
					entry.session.isCompacting ||
					preparing;
				// Both readiness flags are computed from the real session state rather than only busy/waiting: a waiting member can finish its
				// wait timeout while an inflight task still lives (entry.inflight > 0), and migrating then would dispose/abort that task.
				const canMigrate = !sessionActive && !entry.wait && entry.inflight.size === 0 && entry.pendingSteers.size === 0;
				// A plain in-place rebind keeps wait/inflight/pending steers (spawnSession carries them over), so it only needs no active session.
				const canRebind = !sessionActive;
				reply(id, true, {
					name: entry.name,
					busy: entry.busy,
					waiting: Boolean(entry.wait && !entry.busy),
					inflight: entry.inflight.size,
					pendingSteers: entry.pendingSteers.size,
					compacting: entry.session.isCompacting,
					streaming: entry.session.isStreaming,
					preparing,
					canRebind,
					canMigrate,
					sessionFile: entry.session.sessionFile,
					messages: entry.session.messages.length,
					tools: entry.session.getActiveToolNames(),
					...(entry.session.model ? { model: `${entry.session.model.provider}/${entry.session.model.id}` } : {}),
					thinkingLevel: entry.session.thinkingLevel,
					usage: stats.tokens,
					cost: stats.cost,
					// In insert mode the foreground uses it to get "what this turn said".
					text: entry.session.getLastAssistantText(),
				});
				return;
			}
			case "reset-explorer-context": {
				const name = String(cmd.name ?? "");
				let entry = sessions.get(name);
				if (!entry || entry.stopping || closingSessions) {
					reply(id, true, { ok: false, skipped: true, reason: "session unavailable" });
					return;
				}
				if (entry.role !== "explorer") {
					reply(id, true, { ok: false, skipped: true, reason: "not an explorer session" });
					return;
				}
				// Pre-task self-heal: wait (bounded) for an in-progress turn, e.g. a replayed parked talk, instead of skipping the reset.
				const waitIdleMs =
					typeof cmd.waitIdleMs === "number" && Number.isFinite(cmd.waitIdleMs) && cmd.waitIdleMs > 0 ? Math.floor(cmd.waitIdleMs) : 0;
				const idleDeadline = Date.now() + waitIdleMs;
				const isBusy = (e: SessionEntry) => e.busy || e.distilling === true || e.session.isStreaming || e.pendingSteers.size > 0;
				while (isBusy(entry) && Date.now() < idleDeadline) {
					await new Promise((resolve) => setTimeout(resolve, 100));
					const current = sessions.get(name);
					if (!current || current !== entry || current.stopping || closingSessions) {
						reply(id, true, { ok: false, skipped: true, reason: "session unavailable" });
						return;
					}
					entry = current;
				}
				if (isBusy(entry)) {
					reply(id, true, { ok: false, skipped: true, reason: "session busy" });
					return;
				}
				const maxChars =
					typeof cmd.maxChars === "number" && Number.isFinite(cmd.maxChars) && cmd.maxChars >= 200
						? Math.floor(cmd.maxChars)
						: computeExplorerSeedMaxChars(entry.session.model);
				const timeoutMs =
					typeof cmd.timeoutMs === "number" && Number.isFinite(cmd.timeoutMs) && cmd.timeoutMs >= 1_000
						? Math.floor(cmd.timeoutMs)
						: computeExplorerDistillTimeoutMs(maxChars);
				const result = await resetExplorerContextInSession(entry, maxChars, timeoutMs);
				streamTailBuffers.delete(name);
				reply(id, true, result);
				return;
			}
			case "reset-member-context": {
				const name = String(cmd.name);
				const mode = cmd.mode === "fresh" || cmd.mode === "distilled" ? cmd.mode : undefined;
				if (!mode) {
					reply(id, false, undefined, `invalid context reset mode: ${String(cmd.mode)}`);
					return;
				}
				let entry = sessions.get(name);
				if (!entry || entry.stopping || closingSessions) {
					reply(id, true, { ok: false, mode, skipped: true, reason: "session unavailable" });
					return;
				}
				const waitIdleMs =
					typeof cmd.waitIdleMs === "number" && Number.isFinite(cmd.waitIdleMs) && cmd.waitIdleMs > 0
						? Math.min(Math.floor(cmd.waitIdleMs), 60_000)
						: 0;
				const idleDeadline = Date.now() + waitIdleMs;
				const isBusy = (e: SessionEntry) => e.busy || e.distilling === true || e.session.isStreaming || e.pendingSteers.size > 0;
				while (isBusy(entry) && Date.now() < idleDeadline) {
					await new Promise((resolve) => setTimeout(resolve, 100));
					const current = sessions.get(name);
					if (!current || current !== entry || current.stopping || closingSessions) {
						reply(id, true, { ok: false, mode, skipped: true, reason: "session unavailable" });
						return;
					}
					entry = current;
				}
				if (isBusy(entry)) {
					reply(id, true, { ok: false, mode, skipped: true, reason: "session busy" });
					return;
				}
				const result = await resetMemberContextInSession(entry, mode, {
					reason: typeof cmd.reason === "string" ? cmd.reason : undefined,
					inlineTokenLimit: typeof cmd.inlineTokenLimit === "number" ? cmd.inlineTokenLimit : undefined,
				});
				streamTailBuffers.delete(name);
				reply(id, true, result);
				return;
			}
			case "set-stream-mode": {
				const nextMode: "all" | "focused" = cmd.mode === "focused" ? "focused" : "all";
				const nextWatched = new Set<string>(
					Array.isArray(cmd.watched) ? cmd.watched.filter((m): m is string => typeof m === "string" && m.length > 0) : [],
				);
				streamMode = nextMode;
				watchedStreamMembers.clear();
				for (const m of nextWatched) watchedStreamMembers.add(m);
				if (nextMode === "all") {
					for (const memberName of [...streamTailBuffers.keys()]) {
						replayStreamTail(memberName);
					}
				} else {
					for (const memberName of nextWatched) {
						replayStreamTail(memberName);
					}
					for (const memberName of [...pendingTextDeltas.keys()]) {
						if (!nextWatched.has(memberName)) flushPendingTextDelta(memberName);
					}
				}
				reply(id, true, { mode: streamMode, watched: [...watchedStreamMembers] });
				return;
			}
			case "dispose": {
				const name = String(cmd.name);
				await changeSession(name, async () => {
					const entry = sessions.get(name);
					if (!entry) return;
					flushPendingTextDelta(name);
					streamTailBuffers.delete(name);
					watchedStreamMembers.delete(name);
					await abortMember(entry);
					entry.session.dispose();
					entry.checkout?.db.close();
					sessions.delete(name);
					releaseMemberBashLeasesInRack(name);
					memberContexts.delete(name);
					consumedReanchorSeq.delete(name);
					lastToolUpdateHeartbeat.delete(name);
					memberReadOnlyTasks.delete(name);
					memberWriteScopes.delete(name);
					memberDeliveredFrozenTasks.delete(name);
					memberLive.clear(name);
					clearTracesOf(name);
				});
				reply(id, true);
				return;
			}
			case "shutdown": {
				// The foreground frame must reach the pipe before exit; the bounded shutdown drains stdout, releases sessions
				// through the memoized close, and caps a stuck close with the same deadline as SIGTERM/input-close.
				reply(id, true);
				shutdown(0);
				return;
			}
			default:
				reply(id, false, undefined, `unknown command: ${type}`);
		}
	} catch (error) {
		reply(id, false, undefined, (error as Error).message);
	}
}

/**
 * Set once a frame exceeded the shared protocol cap: the input direction is dead, so no further chunk may grow the buffer or be parsed.
 */
let inputRejected = false;
/**
 * Resolve once everything queued on stdout so far reached the OS pipe: `process.exit` would otherwise drop the fatal frame still
 * buffered. Waiting for `drain` alone misses a small pending buffer below the high-water mark: Node only emits `drain` after a write
 * returned false, so a queued reply from a `write() === true` buffer would wait for the shutdown deadline. Poll the public
 * `writableLength` instead (an empty write callback is not queued behind pending bytes); a pipe nobody reads is still bounded by the
 * shutdown deadline.
 */
function flushStdout(): Promise<void> {
	return new Promise((resolve) => {
		const out = process.stdout;
		const drained = (): boolean => !out.writableLength || out.destroyed;
		if (drained()) {
			resolve();
			return;
		}
		const timer = setInterval(() => {
			if (!drained()) return;
			clearInterval(timer);
			resolve();
		}, 10);
	});
}

/**
 * Refuse the input direction with an explicit, bounded error: tell the host why, flush that frame, then close this direction and end
 * the process non-zero. Shutdown goes through the same deadline as SIGTERM, so a session stuck in a provider call or a long tool
 * cannot keep this process (and its checkout shared lock) alive: the fatal frame is already off the queue by then.
 */
function rejectInput(reason: string, refusedAfterChars: number): void {
	if (inputRejected) return;
	inputRejected = true;
	buffer = "";
	// Write the crash-log entry BEFORE emitting the fatal frame: once the host receives `fatal` with `close: true`, it kills
	// this child immediately, so logging afterwards would race with SIGKILL and drop the diagnostic record.
	appendCrashLog({
		source: "rack-protocol-overflow",
		cwd: process.cwd(),
		members: [...sessions.keys()],
		summary: reason,
	});
	// The host must hear the real cause, not a later `disconnected`: send it before any teardown starts.
	// Report how much of the frame had arrived: the count proves the buffer never passed the cap, and it tells an operator how big the peer's frame was.
	// `close: true` tells the foreground that this frame ends the connection (unlike an ordinary bad-JSON fatal that keeps it alive).
	send({ type: "fatal", error: `${reason} (refused after ${refusedAfterChars} chars)`, close: true });
	cancelPendingHostRpcs(undefined, reason);
	// `inputClosed` makes every later `send()` refuse instead of claiming a reply that no longer leaves; the output pipe stays open for the fatal frame above.
	inputClosed = true;
	process.stdin.pause();
	process.stdin.destroy();
	// The bounded shutdown owns the sequence, so the deadline also covers the flush: a host that stopped reading this output pipe
	// must not pin the process while `flushStdout` waits for a callback that will never come.
	shutdown(1);
}

/** Split stdin by line; only complete lines are handled and the trailing fragment waits for the next chunk. */
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	if (inputRejected) return;
	// The cap bounds ONE frame, never the bytes of a chunk: a chunk may legally carry a near-cap frame followed by more frames, and
	// summing them used to refuse perfectly valid traffic. A chunk with no newline extends only the frame in progress, so that is the
	// single case where the aggregate *is* one frame, and it is rejected before being appended.
	if (!chunk.includes("\n") && buffer.length + chunk.length > MAX_PROTOCOL_FRAME_CHARS) {
		rejectInput(
			`stdin frame exceeds ${MAX_PROTOCOL_FRAME_CHARS} chars without a newline; refusing further input`,
			buffer.length + chunk.length,
		);
		return;
	}
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const raw = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		// Judge the RAW frame before trimming: whitespace is bytes too, so padding a short command with spaces must not buy an
		// over-cap frame a free pass. The chunk it happened to arrive in never decides this, only the frame itself.
		if (raw.length > MAX_PROTOCOL_FRAME_CHARS) {
			rejectInput(`stdin frame exceeds ${MAX_PROTOCOL_FRAME_CHARS} chars; refusing further input`, raw.length);
			return;
		}
		const line = raw.trim();
		if (line) {
			let cmd: Record<string, unknown>;
			try {
				cmd = JSON.parse(line) as Record<string, unknown>;
			} catch (error) {
				send({ type: "fatal", error: `bad json: ${(error as Error).message}` });
				index = buffer.indexOf("\n");
				continue;
			}
			void handle(cmd);
		}
		index = buffer.indexOf("\n");
	}
	// The leftover is the frame in progress: bound it here too, so a huge tail behind a legal line cannot accumulate either.
	if (buffer.length > MAX_PROTOCOL_FRAME_CHARS) {
		rejectInput(
			`stdin frame exceeds ${MAX_PROTOCOL_FRAME_CHARS} chars without a newline; refusing further input`,
			buffer.length,
		);
	}
});

process.on("uncaughtException", (error) => {
	appendCrashLog({
		source: "rack-uncaught",
		cwd: process.cwd(),
		members: [...sessions.keys()],
		summary: error?.message || String(error),
		error,
	});
	process.stderr.write(`${error?.stack || String(error)}\n`);
	process.exit(1);
});

process.on("unhandledRejection", (reason) => {
	const summary = reason instanceof Error ? reason.message : String(reason);
	appendCrashLog({
		source: "rack-unhandled-rejection",
		cwd: process.cwd(),
		members: [...sessions.keys()],
		summary,
		error: reason,
	});
	process.stderr.write(`UnhandledPromiseRejection: ${reason instanceof Error ? (reason.stack || reason.message) : String(reason)}\n`);
});

/**
 * Shutdown entry shared by SIGTERM, a closed input pipe, and protocol overflow: release every session and the worktree checkout
 * shared lock, then exit, all within the bounded deadline so a stuck close cannot keep the process (and its lock) alive.
 *
 * Idempotent: a repeated SIGTERM, or a SIGTERM racing the foreground `shutdown` frame, only joins the same memoized close and
 * never exits twice.
 */
const shutdown = createBoundedClose({
	// Flush queued output first (a fatal frame must reach the pipe before exit), then release sessions; the deadline covers both
	// steps, so a stdout pipe nobody reads cannot hold the process.
	close: async () => {
		await flushStdout();
		await closeSessions();
	},
	exit: (code) => process.exit(code),
});

process.on("SIGTERM", () => shutdown(0));

process.stdin.on("end", () => {
	inputClosed = true;
	cancelPendingHostRpcs(undefined, "The foreground input pipe is closed.");
	shutdown(0);
});
