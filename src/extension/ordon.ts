import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createWorkflowViewReader } from "../workflow/graph-store.js";
import { ProjectBusyError } from "../project/lock.js";
import {
	agentFile,
	bossBufferFile,
	bossBufferOwnerFile,
	DEFAULT_TEAM,
	InvalidNameError,
	legacyLogFile,
	memberSessionFile,
	normalizeTeamName,
	pauseStateFile,
	resolveTeamName,
	ordonPaths,
	type OrdonPaths,
	rosterStampRevision,
	teamExists,
	writeActiveTeam,
} from "../project/paths.js";
import { liveSessionId } from "./session-id.js";
import { appendCrashLog, clearCrashLog, formatErrorDetail, readCrashLogTail } from "../project/crash-log.js";
import { loadConfig } from "../project/config.js";
import { overrideSystemPreambleSections, ROLE_PREAMBLES } from "../rack/member-cwd.js";
import {
	containsWorktreeNodeModulesSymlinkCommand,
	isManagerRootRepoWritePath,
	isPureSleepCommand,
	isReadOnlyTaskAllowedWritePath,
	WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
} from "../rack/worktree-guard.js";
import { BOSS_CUSTOM_TEMPLATE, buildBossPrompt } from "../prompts/boss.js";
import { describeRequest, loadApproval, type HireRequest } from "../team/approval.js";
import { writeTextAtomicIfAbsent } from "../team/team.js";
import { isThinkingLevel, type BossDelivery, type Role, type OrdonLanguage, type ThinkingLevel } from "../team/types.js";
import { BgOverlayController, type BgOverlayHostBridge } from "../tui/bg-overlay.js";
import { hireApprovalDialog, registerDialogGuard } from "../tui/dialog.js";
import { buildCostGoalRows, buildCostSnapshot, CostOverlayController, parseCostArgs, renderActivityPlain, renderBossSchedulingPlain, renderGoalTreePlain, renderMemberFactsPlain, type CostHostBridge, type CostTab } from "../tui/cost/index.js";
import {
	createHandoverCountsViewReader,
	createSessionUsageCache,
	createTaskHistoryViewReader,
	createWorktreeBranchesViewReader,
	OrdonViewController,
	ViewFeed,
	type SnapshotSource,
	type TasksTab,
	type ViewConfig,
} from "../tui/view/index.js";
import { extractSessionUsage, renderCostReport, type CostReportRow, type TaskMetricRecord } from "../workflow/metrics.js";
import { appendTokenTrace, SessionTraceTracker, type TokenTraceRecord, type TurnTracePayload, tokenTraceLockStats } from "../workflow/token-trace.js";
import { seedBossSessionBaseline, seedBossSessionBaselineOnSessionBind, sumUsage } from "../workflow/usage-accounting.js";
import { shellJoin } from "../workflow/readonly.js";
import { clipText, redactCommandSecrets } from "../workflow/report.js";
import {
	classifyBossFault,
	DEFAULT_PROVIDER_RETRY_DELAYS_MS,
	formatBossFaultLabel,
	formatBossFaultPauseReason,
	type BossFault,
} from "../workflow/boss-fault.js";
import { messageFrom, OrdonRuntime, type PauseResult, type PauseWorkOptions, type ReloadTask, type ReloadWaitState, type ResumeResult } from "../workflow/runtime.js";
import { IDLE_COALESCE_MAX_MS, IDLE_COALESCE_MS, type QueuedFollowUp } from "../workflow/followup-batch.js";
import { readTasks } from "../workflow/task-journal.js";
import { appendTextToToolResultContent, PlanReminderTracker, selectUnfinishedPlanTask } from "../workflow/task-plan.js";
import { FIRST_BATCH_ALLOWED_TOOLS, type LiveToolRegistrySnapshot } from "../workflow/wf-snapshot.js";
import { hasActiveGitMergeConflict, isScratchWorktree, isSnapshotWorktree } from "../workflow/worktree.js";
import { registerBossTools } from "../tools/boss/index.js";
import {
	cliMemberRows,
	collectAvailableSkills,
	findMemberIdentifier,
	handleClearCommand,
	handleDeliveryCommand,
	handleDeptCommand,
	handleDoctorCommand,
	handleSettingsCommand,
	handleSwitchCommand,
	handleTeamClearCommand,
	handleTeamCommand,
	handleWorktreeCommand,
	hireUsage,
	parseCompactTargetArgs,
	parseFireArgs,
	parseHireArgs,
	renderRoster,
	resolveMemberIdentifier,
	sanitizeNotifyText,
	unquoteSingleArg,
} from "./commands.js";
import {
	formatAllCommandsHelp,
	formatSubcommandHelp,
	isSubcommandHelpRequest,
	ORDON_COMMAND_DESCRIPTION,
	type OrdonSubcommand,
} from "./command-help.js";
import { pickLang, type BilingualText } from "../i18n/index.js";
import { readPlanEntry, writePlanEntry, type PlanEntry } from "./plan-entry.js";
import { compactMalformedToolArgErrors, LiveContext } from "./retention.js";
import { MemberProfilesStoreError, profileStorageOf, resetMemberProfiles } from "../workflow/member-profile.js";
import { OrdonUI } from "../tui/ui.js";
import { sanitizeCellText } from "../tui/view/canvas.js";

function readPackageVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
			version?: unknown;
		};
		return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";
	} catch {
		return "0.0.0";
	}
}

export const VERSION: string = readPackageVersion();

/** Pi returns the session cwd in a separate header. Clone extraction expects the JSONL order. */
export function bossCloneEntries(manager?: { getHeader?: () => unknown; getEntries?: () => readonly unknown[] }): readonly unknown[] {
	const header = manager?.getHeader?.();
	const entries = manager?.getEntries?.() ?? [];
	return header ? [header, ...entries] : entries;
}

/**
 * Runtime warning persistence: reuses the global crash log's `appendCrashLog` (with its 2 MiB rotation, short-lock mutex and exception isolation,
 * view/clear it with `/ordon logs`; `PI_ORDON_CRASH_LOG` can change the path or be set to `none` to turn it off).
 * Every entry carries the project directory and team name, and summary/detail/exception stacks all pass M13 redaction first;
 * a write failure only drops this one entry (returns undefined, never throws) and never interrupts recovery, replay or session shutdown.
 */
/**
 * Recovery-class `/ordon team …` subcommands: the only ones reachable while the on-disk team state or project config is unreadable.
 * Listing, switching, deleting and clearing are all team-level file operations, so an empty-roster runtime can still serve them.
 */
const RECOVERY_TEAM_ACTIONS = new Set(["list", "ls", "use", "switch", "delete", "rm", "remove", "clear", "wipe", "reset"]);

export function isRecoveryTeamCommand(args: string): boolean {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	// `/ordon wipe` and `/ordon reset` are the supported top-level aliases of `/ordon team clear`.
	if (tokens[0] === "wipe" || tokens[0] === "reset") return true;
	if (tokens[0] !== "team") return false;
	// A bare `/ordon team` is the listing.
	return RECOVERY_TEAM_ACTIONS.has((tokens[1] ?? "list").toLowerCase());
}

export function logRuntimeWarning(
	paths: Pick<OrdonPaths, "projectRoot" | "teamName">,
	message: string,
	extra: { detail?: string; error?: unknown; path?: string; maxBytes?: number } = {},
): string | undefined {
	// Redact before trimming/wrapping: clipping first would cut URL credentials before the `@` and turn quoted values into bare fragments,
	// so the redaction regexes no longer recognise them and the credential prefix stays in the log instead.
	const detailParts: string[] = [];
	if (extra.detail) detailParts.push(clipText(redactCommandSecrets(extra.detail), 8000));
	if (extra.error !== undefined) detailParts.push(redactCommandSecrets(formatErrorDetail(extra.error)));
	return appendCrashLog(
		{
			source: "runtime-warning",
			cwd: paths.projectRoot,
			summary: clipText(
				redactCommandSecrets(`[team:${paths.teamName}] ${message}`).replace(/\s+/g, " ").trim(),
				900,
			),
			...(detailParts.length > 0 ? { detail: detailParts.join("\n\n") } : {}),
		},
		{
			...(extra.path ? { path: extra.path } : {}),
			...(extra.maxBytes !== undefined ? { maxBytes: extra.maxBytes } : {}),
		},
	);
}

/** `/ordon` subcommand allowlist: only a first-word hit counts as a subcommand, otherwise the whole string is a task. */
const SUBCOMMANDS = new Set([
	"start",
	"init",
	"attach",
	"exit",
	"status",
	"hire",
	"fire",
	"pause",
	"resume",
	"stop",
	"compact",
	"cost",
	"clear",
	"wipe",
	"reset",
	"delivery",
	"settings",
	"setting",
	"switch",
	"dept",
	"plan",
	"profile",
	"worktree",
	"doctor",
	"reconcile",
	"view",
	"logs",
	"bg",
	"team",
	"help",
]);

/** The three tool classes that can modify the repository during the draft period (shell goes through the sandbox check separately). */
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SELF_EDIT_TOOLS = new Set(["write", "edit", "bash", "powershell"]);

/**
 * Probe Pi's live registered & active tool tables for the foreground Boss session so `get_wf({ section: "capabilities" })`
 * shares the exact same ground truth as Pi's runtime and Codemode. Returns `undefined` when running under a minimal test double
 * that does not implement `getAllTools()` / `getActiveTools()`.
 */
function readPiToolRegistry(pi: ExtensionAPI): LiveToolRegistrySnapshot | undefined {
	try {
		const all = pi.getAllTools?.();
		const active = pi.getActiveTools?.();
		if (!Array.isArray(all) || !Array.isArray(active)) return undefined;
		if (all.length === 0 && active.length === 0) return undefined;
		const rawMode = pi.getSettings?.()?.codemode?.mode;
		return {
			allTools: all.map((tool) => ({ name: tool.name, exposure: tool.exposure })),
			activeTools: [...active],
			...(rawMode === "on" || rawMode === "only" ? { codemodeMode: rawMode } : {}),
		};
	} catch {
		return undefined;
	}
}

/** The minimal shape we use from the `tool_call` event (pi's input is mutable, and the hook rewrites commands in place). */
export interface ToolCallRecord {
	toolName?: string;
	/** pi's `ToolCallEvent.input`: **mutable** — an in-place rewrite changes this call's arguments. */
	input?: Record<string, unknown>;
	/** Alias used by older versions/test doubles, a fallback only when `input` is missing. */
	args?: Record<string, unknown>;
}

/** Input to the draft-period gate; extracted as a parameter so unit tests hit the same logic as the real hook. */
export interface DraftGateDeps {
	/** Non-empty = currently in the draft period/after a cancel, so file writes must be blocked. */
	blocked?: string;
	/** Project working directory; when present, `write` / `edit` strictly inside `<cwd>/.pi/ordon/tmp/**` is permitted for bootstrap scratch files. */
	cwd?: string;
	/** Whether this shell command may run (`runtime.shellGate()`); undefined means no runtime is wired. */
	shellGate?: (command: string | undefined) => { allow: boolean; argv?: string[] };
}

/**
 * `tool_call` gate for the first team build on an empty roster: return `{ block: true, reason }` to block, `undefined` to let it through.
 *
 * Three outcomes:
 * - `write` / `edit` → allow strictly inside `<cwd>/.pi/ordon/tmp/**` (symlink-checked scratch area matching member read-only tasks), otherwise block;
 * - `bash` / `powershell` → handed to `shellGate()`: when a sandbox is available the command is rewritten into its sandboxed form (in place on
 *   `record.args.command`) and let through; when no sandbox is available only allowlisted commands pass;
 * - team already on the roster (or there is no task yet) → not blocked (stray self-edits are recorded by the caller via `shouldWarnSelfEdit()`).
 */
export function draftToolGate(
	record: ToolCallRecord,
	deps: DraftGateDeps,
): { block: true; code?: "EMPTY_TEAM_BOOTSTRAP"; reason: string } | undefined {
	if (!deps.blocked) return undefined;
	const name = record.toolName ?? "";
	if (FIRST_BATCH_ALLOWED_TOOLS.has(name)) return undefined;
	const args = toolCallArgs(record);
	if (name === "bg_task") {
		const rawAction = typeof args?.action === "string" ? args.action.trim() : "";
		const command = typeof args?.command === "string" ? args.command : undefined;
		const effectiveAction = rawAction || (command?.trim() ? "start" : "list");
		if (effectiveAction === "list" || effectiveAction === "status" || effectiveAction === "cancel") {
			return undefined;
		}
		const gate = deps.shellGate?.(command) ?? { allow: false };
		if (gate.allow) return undefined;
		return { block: true, code: "EMPTY_TEAM_BOOTSTRAP", reason: deps.blocked };
	}
	if (SHELL_TOOLS.has(name)) {
		const command = typeof args?.command === "string" ? args.command : undefined;
		const gate = deps.shellGate?.(command) ?? { allow: false };
		if (gate.allow) {
			if (gate.argv && args) {
				// Rewrite the arguments: the model's command is unchanged, it is only wrapped to run inside the sandbox (each argv is escaped separately,
				// otherwise quotes/spaces in the command would be interpreted a second time by the outer shell).
				args.command = shellJoin(gate.argv);
			}
			return undefined;
		}
		return { block: true, code: "EMPTY_TEAM_BOOTSTRAP" as const, reason: deps.blocked };
	}
	if (SELF_EDIT_TOOLS.has(name)) {
		if ((name === "write" || name === "edit") && deps.cwd) {
			const targetPath = toolArgsPath(args);
			if (targetPath && isReadOnlyTaskAllowedWritePath(targetPath, deps.cwd, deps.cwd)) {
				return undefined;
			}
		}
		return { block: true, code: "EMPTY_TEAM_BOOTSTRAP" as const, reason: deps.blocked };
	}
	return {
		block: true,
		code: "EMPTY_TEAM_BOOTSTRAP" as const,
		reason: `${deps.blocked}\n\n(Only read-only research and Ordon team-control tools are allowed before the first team is hired; calling external tool ${name || "(unknown)"} — directly or via codemode — is blocked. Hire a team first.)`,
	};
}

/**
 * Foreground Boss shell guard active whenever Ordon mode is on:
 * blocks symlinking the whole main-repo `node_modules` (or `.pnpm`) directory into any scratch/verification directory
 * (e.g. `.pi/ordon/tmp/boss-verify/node_modules` or `/tmp/...`), because running `pnpm` inside such a directory follows
 * the symlink and rewrites the main repo's `.pnpm/node_modules/*` hoisted links to the throwaway path, stranding every
 * dependency once the temp directory is removed and tripping Ordon's worktree dependency-projection circuit breaker.
 */
export function bossBashGuard(record: ToolCallRecord): { block: true; reason: string } | undefined {
	const name = record.toolName ?? "";
	if (name !== "bash" && name !== "powershell") return undefined;
	const args = toolCallArgs(record);
	const command = typeof args?.command === "string" ? args.command : "";
	if (!command.trim()) return undefined;
	if (containsWorktreeNodeModulesSymlinkCommand(command)) {
		return { block: true, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON };
	}
	if (isPureSleepCommand(command)) {
		return { block: true, reason: WORKTREE_PURE_SLEEP_BLOCK_REASON };
	}
	return undefined;
}

export interface BossActiveWorktreeGuardDeps {
	/** Repository / project working directory for the foreground Boss session. */
	cwd: string;
	/** Live non-scratch task/department worktrees currently open under this team. */
	activeWorktrees: ReadonlyArray<{ taskId: string; branch: string }>;
	/** Whether the root repo is currently resolving an active git merge/squash/rebase conflict. */
	hasRootConflict?: () => boolean;
}

/**
 * Guard against Boss directly editing repository files via `write` / `edit` while active isolated child worktrees
 * exist: editing and committing on the root main branch behind in-flight worktrees pollutes the baseline and causes
 * avoidable merge conflicts.
 *
 * Exemptions:
 * - No active non-scratch worktrees (`activeWorktrees.length === 0`): allowed (tiny direct edits / solo wrap-up);
 * - Paths outside the repository root or inside `.pi/ordon/tmp/` / `.pi/ordon/patches/`: allowed;
 * - Active root merge/squash/rebase conflict (`hasRootConflict()`): allowed so Boss can resolve merge conflicts.
 */
export function bossActiveWorktreeEditGuard(
	record: ToolCallRecord,
	deps: BossActiveWorktreeGuardDeps,
): { block: true; code: "ACTIVE_ISOLATED_WORKTREES"; related: string[]; reason: string } | undefined {
	const name = record.toolName ?? "";
	if (name !== "write" && name !== "edit") return undefined;
	if (deps.activeWorktrees.length === 0) return undefined;
	const targetPath = toolArgsPath(toolCallArgs(record));
	if (!targetPath) return undefined;
	if (!isManagerRootRepoWritePath(targetPath, deps.cwd)) return undefined;
	if (deps.hasRootConflict?.()) return undefined;
	const related = deps.activeWorktrees.map((wt) => wt.taskId);
	const preview = deps.activeWorktrees
		.slice(0, 4)
		.map((wt) => `${wt.taskId} (${wt.branch})`)
		.join(", ");
	const more = deps.activeWorktrees.length > 4 ? ` +${deps.activeWorktrees.length - 4} more` : "";
	return {
		block: true,
		code: "ACTIVE_ISOLATED_WORKTREES",
		related,
		reason:
			`Refused [ACTIVE_ISOLATED_WORKTREES]: cannot directly ${name} repository files while ${deps.activeWorktrees.length} active isolated worktree(s) exist (${preview}${more}). ` +
			"Editing root source behind in-flight worktrees pollutes the baseline and triggers avoidable merge conflicts. " +
			"Delegate the change via create_wf(...), or merge/settle the active worktrees first via finish_wf (writes under .pi/ordon/tmp/ and active root merge-conflict resolution remain allowed).",
	};
}

/**
 * Inject the Boss hard rules and persona into Pi 1.6's structured system prompt:
 * - prefer writing into `event.systemPromptOptions.sections["ordon-boss"]`, to avoid returning `{ systemPrompt }` and
 *   triggering `forceSystemPrompt`, which folds the whole structured section diff back into `messages[0]`;
 * - fall back to returning `{ systemPrompt }` only on old hosts/test doubles without `systemPromptOptions`.
 */
export function applyBossSystemPrompt(
	event: { systemPrompt?: string; systemPromptOptions?: { forceSystemPrompt?: string; sections?: Record<string, string> } },
	extra: string,
): { systemPrompt: string } | undefined {
	const options = event.systemPromptOptions;
	if (options && typeof options === "object") {
		// If a preceding third-party extension already returned `{ systemPrompt }` and set `forceSystemPrompt`,
		// the Pi SDK ignores `sections` entirely; then `<ordon-boss>` must be appended to `forceSystemPrompt` so the Boss hard rules are not silently swallowed.
		if (options.forceSystemPrompt !== undefined) {
			const next = `${options.forceSystemPrompt}\n\n<ordon-boss>\n${extra}\n</ordon-boss>`;
			options.forceSystemPrompt = next;
			return { systemPrompt: next };
		}
		if (!options.sections || typeof options.sections !== "object") {
			options.sections = {};
		}
		options.sections["ordon-boss"] = extra;
		return undefined;
	}
	return {
		systemPrompt: `${event.systemPrompt ?? ""}\n\n<ordon-boss>\n${extra}\n</ordon-boss>`,
	};
}

/** That mutable argument object in the `tool_call` event: called `input` since pi 1.6, older doubles may use `args`. */
export function toolCallArgs(record: ToolCallRecord): Record<string, unknown> | undefined {
	return record.input ?? record.args;
}

/** The file a `write`/`edit` call targets, read from either the tool-call input or the tool-result event payload. */
export function toolArgsPath(args: Record<string, unknown> | undefined): string | undefined {
	if (!args) return undefined;
	if (typeof args.path === "string") return args.path;
	return typeof args.file_path === "string" ? args.file_path : undefined;
}

/**
 * All subcommands of `/ordon` (extracted after report M12 so unit tests can call them directly).
 *
 * Why not inside the handler: the flaws of `attach / delivery / switch` (rewriting the title, taking only one character, not recognising codenames)
 * are all "argument parsing" problems, which must be testable directly.
 * Here only a very narrow interface is depended on (runtime + ui + ctx), and production and unit tests share the same code.
 */
export interface OrdonCommandDeps {
	runtime: {
		members(): string[];
		lines(): Array<{ name: string; codename: string; role: string; department: string; state: string; currentTool?: string; temporary?: boolean }>;
		costReport(): CostReportRow[];
		costRoster?(): import("../workflow/activity.js").ActivityRosterEntry[];
		syncBossUsage?(
			sessionId: string | undefined,
			sessionStats: { usage: import("../team/types.js").MemberUsage; cost: number } | undefined,
		): { usage: import("../team/types.js").MemberUsage; cost: number } | undefined;
		taskMetrics?(): TaskMetricRecord[];
		tokenTraces?(): TokenTraceRecord[];
		taskVerifications?(): import("../workflow/verification.js").WorktreeVerificationLedger[];
		opsCounters?(): import("../workflow/ops-counters.js").TeamOpsCounters;
		memberProfiles?(): Record<string, import("../workflow/member-profile.js").MemberProfileRecord>;
		liveWorkflows?(): import("../workflow/graph-model.js").GraphWorkflowRecord[];
		workflowHistory?(): import("../workflow/graph-model.js").GraphWorkflowHistoryRecord[];
		focus: string | undefined;
		focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string; messageZh?: string };
		config: { bossDelivery: string } & Partial<import("../team/types.js").OrdonConfig>;
		paths: {
			config: string;
			projectConfig?: string;
			plan: string;
			planDraft: string;
			root: string;
			teamName?: string;
			memberProfiles?: string;
			locks?: string;
			taskHistory?: string;
			metrics?: string;
		};
		updateConfig?(
			patch: import("../project/config.js").ConfigPatch,
			options?: { scope?: import("../project/config.js").ConfigScope; globalConfigPath?: string },
		): {
			config: import("../team/types.js").OrdonConfig;
			path: string;
			scope: import("../project/config.js").ConfigScope;
			dirtyMembers: number;
			codemodeChanged: boolean;
		};
		blockedByDraft(): string | undefined;
		hireBlock(): string | undefined;
		getTaskText?(options?: { taskId?: string; section?: "all" | "plan" | "assigned" | "ready" | "decisions" | "profiles"; member?: string; module?: string; lang?: "en" | "zh" }): string;
		inspectEnvironment?(probes?: import("../workflow/env-doctor.js").EnvDoctorProbes): import("../workflow/env-doctor.js").EnvDoctorReport;
		inspectState?(): import("../workflow/state-reconcile.js").StateReconcileReport;
		reconcileState?(options?: { apply?: boolean }): Promise<import("../workflow/state-reconcile.js").StateReconcileResult>;
		getMemberProfilesText?(options?: { member?: string; module?: string; lang?: "en" | "zh"; includeAll?: boolean }): string;
		resetMemberProfiles?(target: "all" | string): { ok: boolean; target: string; clearedCount: number; message: string };
		setTask(task: string | undefined): void;
		hire(
			inputs: Array<{ name: string; codename?: string; role: Role; department?: string }>,
			applicant?: undefined,
			options?: { notifyDirectSpan?: boolean },
		): Promise<{ ok: boolean; message: string }>;
		fire(names: string[]): Promise<{ ok: boolean; message: string }>;
		stopWork(target: string): Promise<{ ok: boolean; message: string; messageZh?: string }>;
		pauseWork?(reason?: string, options?: PauseWorkOptions): Promise<PauseResult>;
		resumeWork?(): Promise<ResumeResult>;
		readonly isPaused?: boolean;
		readonly isBossPaused?: boolean;
		readonly currentBossFault?: BossFault;
		compactWork?(target: string, instructions?: string): Promise<{ ok: boolean; message: string; messageZh?: string }>;
		pendingApproval(): HireRequest | undefined;
		// Departments: boss creates departments/sub-departments, transfers members, replaces the manager (the manager must already be seated).
		createDepartment(
			name: string,
			manager: string,
			options?: { parent?: string; members?: string[]; temporary?: boolean },
		): Promise<{ ok: boolean; message: string }>;
		moveMembers?(department: string, members: string[]): Promise<{ ok: boolean; message: string; moved?: string[] }>;
		appointManager(department: string, manager: string): Promise<{ ok: boolean; message: string }>;
		departmentLines(): Array<{ name: string; parent?: string; depth?: number; manager: string; members: string[]; vacancy: boolean; temporary?: boolean }>;
		// Permanent department dissolution: fires members (if any), writes departure archive, and deletes the department board.
		dissolveDepartment(department: string, note?: string): Promise<{ ok: boolean; message: string; archive?: string }>;
		directMembers(): string[];
		codenameOf(name: string): string;
		bgTasks?: Pick<
			import("../workflow/bg-tasks.js").BgTaskManager,
			"runningCountAll" | "allTasks" | "readOutputLines" | "listAllPlain" | "statusAny"
		>;
		listOverlayBgTasks?(): import("../workflow/bg-tasks.js").BgTaskView[];
		readOverlayBgOutput?(
			id: string,
			maxLines?: number,
		): { lines: string[]; totalLines: number; truncated: boolean };
		listAllBgTasksPlain?(ownerLabel?: (owner: string) => string): string;
		statusAnyBgTask?(
			idRaw: string,
			tailLinesRaw?: number,
			ownerLabel?: (owner: string) => string,
		): import("../workflow/bg-tasks.js").BgTaskActionResult;
		stopAndWait(): Promise<void>;
		// Isolated checkouts for parallel write tasks (list / show / merge / drop / prune).
		inFlightTasks?(): import("../workflow/task-history.js").InFlightTaskRecord[];
		taskHistory?(): import("../workflow/task-history.js").TaskHistoryRecord[];
		worktreeList(): Array<import("../workflow/worktree.js").WorktreeRecord>;
		inspectWorktree(taskId: string): { ok: boolean; message: string; diff?: string };
		mergeWorktree(taskId: string, options?: { strategy?: "squash" | "no-ff"; message?: string }): { ok: boolean; message: string };
		discardWorktree(taskId: string, options?: { force?: boolean }): { ok: boolean; message: string };
		releaseWorktreeHolders?(taskId: string): Promise<string | undefined>;
		settleWorktree?(
			taskId: string,
			action: "merge" | "drop",
			options?: { force?: boolean; targetDir?: string; strategy?: "squash" | "no-ff"; message?: string },
		): Promise<{ ok: boolean; message: string }>;
		settleAllWorktrees?(options?: { force?: boolean }): Promise<{
			ok: boolean;
			dropped: number;
			failed: string[];
			/** The pre-migration Chinese original of `failed`. */
			failedZh?: string[];
			message: string;
			messageZh?: string;
		}>;
		discardAllWorktrees(options?: { force?: boolean }): {
			ok: boolean;
			dropped: number;
			failed: string[];
			/** The pre-migration Chinese original of `failed`. */
			failedZh?: string[];
			message: string;
			messageZh?: string;
		};
		pruneWorktrees?(options?: {
			pruneOrphanBranches?: boolean;
			includeDeletedTeams?: boolean;
			allTeams?: boolean;
			includeSquashed?: boolean;
			dryRun?: boolean;
		}): {
			ok: boolean;
			prunedIds: string[];
			prunedBranches: string[];
			prunedLocks?: string[];
			kept: Array<{ taskId: string; reason: string }>;
			keptOrphanBranches?: Array<{ branch: string; squashed: boolean }>;
			failed: string[];
			dryRun?: boolean;
			message: string;
		};
	};
	ui: { enter(task?: string): void; attach(): void; exit(): void; refresh(): void };
	ctx: {
		cwd: string;
		/** True for TUI/RPC; false for print (`-p`) and JSON mode, where `ui.notify` is a no-op. */
		hasUI?: boolean;
		ui: { notify(text: string, level: "info" | "warning" | "error"): void; confirm(title: string, message: string): Promise<boolean> };
		sessionManager?: { getEntries?: () => readonly unknown[]; getSessionFile?: () => string | undefined; getSessionId?: () => string };
		modelRegistry?: import("../rack/model-cost.js").ModelCostRegistry;
	};
	resetAll(): void;
	reviewPendingHire(): Promise<void>;
	/** Cancel boss wait timers and optionally abort an active boss turn before pausing; returns true when boss should be included in the pause. */
	onPause?(): boolean | void;
	/** Called after `/ordon resume` succeeds so the host can refresh UI, flush buffered receipts, or wake boss. */
	onResume?(info: {
		bossPaused: boolean;
		bossFault?: BossFault;
		resumedTasks: number;
		resumedMembers: string[];
	}): void;
	/** Open the terminal full-screen team visualisation view (optionally choosing the initial task-window tab; returns true when it opened). */
	openView?(initialTab?: TasksTab): boolean | void;
	/** Open the terminal full-screen cost analysis window; returns false in a non-interactive environment so it can fall back to the plain-text report. */
	openCost?(tab?: CostTab): boolean;
	/** Open the half-screen background task output overlay (optionally pre-selecting one bg task id); returns false when no TUI is available. */
	openBg?(initialTaskId?: string): boolean;
	/** Memoized session-usage reader shared with the render path so `/ordon cost` does not re-summarize every frame. */
	bossUsageCache?: ReturnType<typeof createSessionUsageCache>;
	/** Record plan state onto the current session branch. */
	writePlanEntry?(entry: PlanEntry): void;
	/** Notify the Boss to re-anchor immediately next turn when the user rewrites external state via a `/ordon` subcommand. */
	onExternalStateChange?(): void;
	/** After `/ordon settings` hot-updates the config, notify the host to sync the foreground Boss toolset and UI state. */
	onConfigUpdated?(info: { codemodeChanged: boolean }): void;
	/** Return the team name active in the current session (defaults to `"default"`). */
	currentTeam?(): string;
	/** Hot team switching triggered only by a user command (fully transparent to the Boss; auto-pauses running tasks of the old team and re-anchors the dynamic state block). */
	switchTeam?(teamName: string, options?: { skipPause?: boolean }): Promise<{ ok: boolean; message: string }>;
	/** Return all skills currently loaded by Pi (for `/ordon settings` per-role/level skill selection). */
	getAvailableSkills?(): readonly import("../tui/settings.js").AvailableSkillOption[];
	getAvailableExtensions?(): readonly import("../tui/settings.js").AvailableExtensionOption[];
	onFocusChange?(focus: string | undefined): void;
}

/**
 * Split a one-line `/ordon` input.
 *
 * - a first-word subcommand hit → `{ sub, restText }`
 * - otherwise the whole string is a task (`{ sub: "", task }`)
 */
export function parseOrdonCommand(raw: string): { sub: string; rest: string[]; restText: string; task: string } {
	const text = raw.trim();
	const [first = "", ...rest] = text.split(/\s+/);
	if (first === "-h" || first === "--help") {
		return { sub: "help", rest, restText: rest.join(" ").trim(), task: text };
	}
	const sub = SUBCOMMANDS.has(first as OrdonSubcommand) ? first : "";
	return { sub, rest, restText: rest.join(" ").trim(), task: text };
}

/** Current language: same convention as `commands.ts`'s `langOf`, unset means English (`language ?? "en"`). */
export function currentLang(config: { language?: OrdonLanguage } | undefined): OrdonLanguage {
	return config?.language === "zh" ? "zh" : "en";
}

/** If the whole `/ordon` input is asking for `-h` / `--help` / `help`, return the help text and level to show. */
export function resolveCommandHelp(
	raw: string,
	lang: OrdonLanguage = "en",
): { text: string; level: "info" | "warning" } | undefined {
	const [first = ""] = raw.trim().split(/\s+/);
	const { sub, rest } = parseOrdonCommand(raw);
	if (sub === "help") {
		if (first === "help" && rest.length > 0 && rest.every((tok) => tok === "-h" || tok === "--help")) {
			return { text: formatSubcommandHelp("help", lang) ?? formatAllCommandsHelp(lang), level: "info" };
		}
		const target = rest.find((tok) => tok !== "-h" && tok !== "--help");
		if (!target) return { text: formatAllCommandsHelp(lang), level: "info" };
		const detail = formatSubcommandHelp(target, lang);
		if (detail) return { text: detail, level: "info" };
		const prefix = pickLang(lang, { en: "Unknown subcommand: ", zh: "未知子命令：" });
		return { text: `${prefix}${target}\n\n${formatAllCommandsHelp(lang)}`, level: "warning" };
	}
	if (sub && isSubcommandHelpRequest(sub, rest)) {
		return { text: formatSubcommandHelp(sub, lang) ?? formatAllCommandsHelp(lang), level: "info" };
	}
	return undefined;
}

/** Shared wording for when a view cannot be opened: the three real call sites decide per their own boundaries whether/how to surface it. */
const VIEW_UNAVAILABLE_MESSAGE: BilingualText = {
	en: "The visual view needs an interactive terminal (drop -p)",
	zh: "可视化视图需要交互终端（去掉 -p）",
};

/** The extension's single notify choke point (commands.ts `sanitizeNotifyText`): the notify sink is plain text, so every body is
 * sanitized line by line before it is handed over. */
function notify(ctx: OrdonCommandDeps["ctx"], text: string, level: "info" | "warning" | "error" = "info"): void {
	ctx.ui.notify(sanitizeNotifyText(text), level);
}

/**
 * Single exit for report-style commands (`plan` / `cost`): TUI/RPC goes through `ui.notify` (RPC turns it into a JSON protocol notification);
 * print (`-p`) and JSON mode have `hasUI === false` and `notify` is a no-op, so the report body must be written to stderr explicitly.
 * In non-interactive mode Pi has already redirected the extension's stdout to stderr (`core/output-guard.ts`'s takeOverStdout),
 * so stderr is used explicitly rather than stdout here: even if the host does not take over, it never pollutes the JSON event stream (stdout belongs only to the host/machine-readable stream).
 * `notifyReport` sanitizes once and writes the same body to both exits, so stderr never carries more than the TUI does.
 */
function notifyReport(
	ctx: OrdonCommandDeps["ctx"],
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	const body = sanitizeNotifyText(text);
	ctx.ui.notify(body, level);
	if (ctx.hasUI === false) process.stderr.write(`${body}\n`);
}

/** Reset only profiles whose internal member name is literally `all` (case variants included), never the wipe-all branch. */
function resetLiteralAllMemberProfile(
	runtime: OrdonCommandDeps["runtime"],
	memberName: string,
	lang: OrdonLanguage,
): { ok: boolean; target: string; clearedCount: number; message: string } {
	const paths = runtime.paths;
	if (!paths.memberProfiles || !paths.locks || !paths.taskHistory) {
		return {
			ok: false,
			target: memberName,
			clearedCount: 0,
			message: pickLang(lang, {
				en: `Refused: cannot reset the profile of member "${memberName}" without full runtime paths; no profile was changed.`,
				zh: `已拒绝：缺少完整运行路径，无法重置成员「${memberName}」的履历；未改动任何履历。`,
			}),
		};
	}
	try {
		const storage = profileStorageOf({
			memberProfiles: paths.memberProfiles,
			locks: paths.locks,
			taskHistory: paths.taskHistory,
			...(paths.metrics ? { metrics: paths.metrics } : {}),
			root: paths.root,
		});
		const { clearedCount } = resetMemberProfiles(storage, memberName, { onlyMember: true });
		return {
			ok: true,
			target: memberName,
			clearedCount,
			message: pickLang(lang, {
				en: clearedCount > 0
					? `Cleared profile for ${memberName} (task-history.jsonl preserved).`
					: `Profile for ${memberName} is now empty (0 prior entries cleared).`,
				zh: clearedCount > 0
					? `已清除 ${memberName} 的成员履历（共清除 ${clearedCount} 条，已保留 task-history.jsonl）。`
					: `已清除 ${memberName} 的成员履历（共清除 0 条，已保留 task-history.jsonl）。`,
			}),
		};
	} catch (error) {
		if (!(error instanceof MemberProfilesStoreError)) throw error;
		return {
			ok: false,
			target: memberName,
			clearedCount: 0,
			message: `Cannot reset member profiles (${error.reason === "unsupported-version" ? "unsupported store version" : "corrupt store"}): ${error.message}. The existing member-profiles.json was left untouched; repair or remove it manually, then retry.`,
		};
	}
}

export async function runOrdonCommand(args: string, deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ui, ctx } = deps;
	const lang = currentLang(runtime.config);
	const t = (en: string, zh: string): string => pickLang(lang, { en, zh });
	const help = resolveCommandHelp(args, lang);
	if (help) {
		notify(ctx, help.text, help.level);
		return;
	}
	const { sub, rest, restText, task } = parseOrdonCommand(args);
	switch (sub) {
		case "attach": {
			// Report M12: attach means "attach to the existing view" and should not wipe the task title as a side effect
			// (it used to call setTask(undefined) first, so one attach and the title was gone).
			// The receipt promises input goes straight to boss: restore boss focus first (through focusOn so manual
			// /ordon switch and its reload handoff stay intact), otherwise a focused member keeps taking input.
			if (runtime.focus) runtime.focusOn(undefined);
			ui.attach();
			notify(ctx,
				t(
					`ordon: ${runtime.members().length} member(s) online; your input goes straight to boss`,
					`ordon: ${runtime.members().length} 名成员在线；输入直接给 boss`,
				),
				"info",
			);
			return;
		}
		case "": {
			if (!task.trim()) {
				// A /ordon without a task clears the current task, while attach keeps it.
				runtime.setTask(undefined);
				deps.writePlanEntry?.({ task: undefined });
				deps.onExternalStateChange?.();
				ui.attach();
				notify(ctx,
					t(
						`ordon: ${runtime.members().length} member(s) online; usage /ordon <task>`,
						`ordon: ${runtime.members().length} 名成员在线；用法 /ordon <任务>`,
					),
					"info",
				);
				return;
			}
			// Whole string as a task: enter the mode and hand this sentence to the boss (focus goes back to the boss first,
			// otherwise the task would be delivered to whichever member the last switch selected).
			runtime.focusOn(undefined);
			runtime.setTask(task);
			deps.writePlanEntry?.({ task });
			deps.onExternalStateChange?.();
			ui.enter(task);
			return;
		}
		case "start": {
			runtime.focusOn(undefined);
			const task = restText || undefined;
			runtime.setTask(task);
			deps.writePlanEntry?.({ task });
			deps.onExternalStateChange?.();
			ui.enter(task);
			return;
		}
		case "init": {
			const teamName = deps.currentTeam?.() ?? runtime.paths.teamName;
			const paths = ordonPaths(ctx.cwd, teamName);
			mkdirSync(paths.agents, { recursive: true });
			const file = agentFile(paths, "boss");
			if (!writeTextAtomicIfAbsent(file, `${BOSS_CUSTOM_TEMPLATE}\n`)) {
				notify(ctx, t(`Already exists: ${file} — not overwritten`, `已存在 ${file}，没有覆盖`), "warning");
				return;
			}
			notify(ctx, t(`Wrote ${file}`, `写入 ${file}`), "info");
			return;
		}
		case "exit": {
			ui.exit();
			return;
		}
		case "status": {
			await deps.reviewPendingHire();
			const pending = runtime.pendingApproval();
			if (pending) notify(ctx, t(`Pending approval: ${describeRequest(pending)}`, `待审批：${describeRequest(pending)}`), "warning");
			const rows = runtime.lines();
			if (rows.length === 0) {
				if (!pending) notify(ctx, t("Team is empty", "团队为空"), "info");
				return;
			}
			notify(ctx, renderRoster(rows, undefined, runtime.departmentLines?.(), lang).join("\n"), "info");
			return;
		}
		case "dept":
			await handleDeptCommand(rest, deps);
			return;
		case "hire": {
			if (!rest[0]) {
				notify(ctx, hireUsage(lang), "warning");
				return;
			}
			// Argument mistakes (e.g. a department name with a space split into someone else's name) must be blocked before hiring:
			// throwing to runtime.hire only yields a hard-to-read `invalid member name`, and the roster is already dirty by then.
			// The usage text only exists as that one constant in commands.ts, so it is not duplicated here.
			let inputs: ReturnType<typeof parseHireArgs>;
			try {
				inputs = parseHireArgs(rest, lang);
			} catch (error) {
				notify(ctx, `${(error as Error).message}\n${hireUsage(lang)}`, "warning");
				return;
			}
			const result = await runtime.hire(inputs, undefined, { notifyDirectSpan: false });
			if (result.ok) deps.onExternalStateChange?.();
			notify(ctx, result.message, result.ok ? "info" : "error");
			return;
		}
		case "delivery": {
			// Let the user switch on the spot between "receipts are inserted into the current turn" and "queued". Written to config.json so it survives a restart.
			const want = restText.trim();
			handleDeliveryCommand(want, deps);
			return;
		}
		case "settings":
		case "setting":
			await handleSettingsCommand(rest, deps);
			return;
		case "clear":
			handleClearCommand(rest, deps);
			return;
		case "wipe":
		case "reset":
			await handleTeamClearCommand(rest, deps);
			deps.onExternalStateChange?.();
			return;
		case "worktree":
			await handleWorktreeCommand(rest, deps);
			return;
		case "doctor":
		case "reconcile":
			await handleDoctorCommand(rest, deps);
			return;
		case "plan": {
			const wantPlain = restText === "--plain" || restText === "plain";
			const opened = wantPlain ? undefined : deps.openView?.("plans");
			if (opened === true) {
				return;
			}
			// Keep the original prompt boundary: on a view refusal add one warning only where notifications are available, while print still carries only the plan body.
			if (opened === false) notify(ctx, pickLang(lang, VIEW_UNAVAILABLE_MESSAGE), "warning");
			const text = runtime.getTaskText?.({ section: "plan", lang }) ?? t("No active execution plan.", "当前没有活跃的执行计划。");
			notifyReport(ctx, text, "info");
			return;
		}
		case "profile": {
			const action = (rest[0] ?? "").toLowerCase();
			if (action === "reset" || action === "clear") {
				const rawTarget = rest.slice(1).join(" ").trim();
				if (!rawTarget) {
					notify(
						ctx,
						t(
							"Usage: /ordon profile reset <member|all>",
							"用法：/ordon profile reset <成员|all>",
						),
						"warning",
					);
					return;
				}
				const parsedTarget = unquoteSingleArg(rawTarget, lang);
				if (!parsedTarget.ok) {
					notify(ctx, parsedTarget.message, "warning");
					return;
				}
				const isAllKeyword = !parsedTarget.quoted && parsedTarget.value.toLowerCase() === "all";
				const rows = cliMemberRows(runtime);
				const matchedMember = isAllKeyword ? undefined : findMemberIdentifier(rows, parsedTarget.value);
				if (!isAllKeyword && !matchedMember && parsedTarget.quoted && parsedTarget.value.toLowerCase() === "all") {
					notify(ctx,
						t(
							'No active member with id or codename "all"; a quoted "all" only targets that member and never clears every profile. Remove the quotes to clear everyone.',
							'没有 ID 或代号为「all」的在岗成员；带引号的 "all" 只指向该成员，绝不会清空全员履历。要清空全员请去掉引号直接写 all。',
						),
						"warning",
					);
					return;
				}
				const target = isAllKeyword ? "all" : matchedMember ? matchedMember.name : resolveMemberIdentifier(rows, parsedTarget.value);
				const res = !isAllKeyword && matchedMember && matchedMember.name.toLowerCase() === "all"
					? resetLiteralAllMemberProfile(runtime, matchedMember.name, lang)
					: runtime.resetMemberProfiles?.(target);
				if (!res) {
					notify(ctx, t("Profile reset is unavailable in this runtime.", "当前运行时不支持重置成员履历。"), "error");
					return;
				}
				if (!res.ok) {
					notify(ctx, res.message, "warning");
					return;
				}
				const wipeAll = isAllKeyword && res.target === "all";
				const zhMsg =
					wipeAll
						? `已清空全队 ${res.clearedCount} 份成员履历（已保留 task-history.jsonl 与成本账单）。`
						: `已清除 ${res.target} 的成员履历（共清除 ${res.clearedCount} 条，已保留 task-history.jsonl）。`;
				notify(ctx, t(res.message, zhMsg), "info");
				return;
			}
			let moduleFilter: string | undefined;
			const memberParts: string[] = [];
			const moduleUsage = t("Usage: /ordon profile --module <module>", "用法：/ordon profile --module <模块名>");
			for (let i = 0; i < rest.length; i += 1) {
				const token = rest[i]!;
				if (token === "--module" || token === "-m") {
					const val = rest[i + 1]?.trim();
					if (!val) {
						notify(ctx, moduleUsage, "warning");
						return;
					}
					moduleFilter = val;
					i += 1;
					continue;
				}
				if (token.startsWith("--module=")) {
					const val = token.slice("--module=".length).trim();
					// An empty value must not silently drop the filter and print the whole team: fail closed with the usage hint,
					// exactly like the bare `--module` form above.
					if (!val) {
						notify(ctx, moduleUsage, "warning");
						return;
					}
					moduleFilter = val;
					continue;
				}
				memberParts.push(token);
			}
			const memberFilterRaw = memberParts.join(" ").trim();
			let memberFilter: string | undefined = memberFilterRaw || undefined;
			if (memberFilter) {
				const parsedMember = unquoteSingleArg(memberFilter, lang);
				if (!parsedMember.ok) {
					notify(ctx, parsedMember.message, "warning");
					return;
				}
				memberFilter = parsedMember.value ? resolveMemberIdentifier(cliMemberRows(runtime), parsedMember.value) : undefined;
			}
			const text =
				runtime.getMemberProfilesText?.({
					member: memberFilter,
					module: moduleFilter,
					lang,
					includeAll: true,
				}) ?? t("Member profiles are unavailable in this runtime.", "当前运行时不支持查看成员履历。");
			notifyReport(ctx, text, "info");
			return;
		}
		case "switch":
			handleSwitchCommand(restText, deps);
			return;
		case "cost": {
			const parsed = parseCostArgs(restText);
			if (parsed.mode === "window" && deps.openCost?.(parsed.tab ?? (parsed.detail ? "agents" : undefined))) {
				return;
			}
			const rows = runtime.costReport();
			const readBossUsage = deps.bossUsageCache ?? ((entries, registry) => extractSessionUsage(entries, registry));
			const rawBoss = readBossUsage(ctx.sessionManager?.getEntries?.(), ctx.modelRegistry);
			const sid = liveSessionId(ctx);
			const boss = runtime.syncBossUsage ? runtime.syncBossUsage(sid, rawBoss) : rawBoss;
			const metrics = runtime.taskMetrics?.() ?? [];
			const tasks = runtime.inFlightTasks?.() ?? [];
			const taskHistory = runtime.taskHistory?.() ?? [];
			if (parsed.tab === "goals") {
				const { rows: goalRows } = buildCostGoalRows({ metrics, tasks, taskHistory });
				const goalLines = renderGoalTreePlain(goalRows, runtime.config.language ?? "en");
				notifyReport(
					ctx,
					goalLines.length > 0
						? goalLines.join("\n")
						: t("No task records to aggregate under goals yet.", "暂无可按目标树统计的任务记录"),
					"info",
				);
				return;
			}
			const lines = renderCostReport({ boss, members: rows, metrics, taskHistory, detail: parsed.detail, lang });
			const traces = runtime.tokenTraces?.() ?? [];
			const roster = runtime.costRoster?.() ?? [];
			const verifications = runtime.taskVerifications?.() ?? [];
			const workflows = runtime.liveWorkflows?.() ?? [];
			const workflowHistory = runtime.workflowHistory?.() ?? [];
			const profiles = runtime.memberProfiles?.() ?? {};
			const opsCounters = runtime.opsCounters?.();
			const hasOps = Boolean(
				opsCounters &&
					(opsCounters.notificationsEmitted > 0 ||
						opsCounters.notificationsDelivered > 0 ||
						opsCounters.notificationsSuppressed > 0 ||
						opsCounters.worktreeSyncs > 0 ||
						opsCounters.integrationConflicts > 0 ||
						opsCounters.snapshotsCreated > 0 ||
						opsCounters.snapshotsCleaned > 0 ||
						opsCounters.verificationsExpired > 0),
			);
			if (
				traces.length > 0 ||
				metrics.length > 0 ||
				verifications.length > 0 ||
				workflows.length > 0 ||
				workflowHistory.length > 0 ||
				hasOps
			) {
				const snap = buildCostSnapshot({
					...(boss ? { boss } : {}),
					members: rows,
					metrics,
					traces,
					tasks,
					taskHistory,
					workflows,
					workflowHistory,
					roster,
					verifications,
					profiles,
					...(opsCounters ? { opsCounters } : {}),
				});
				const actLines = renderActivityPlain(snap.activity, lang);
				if (actLines.length > 0) lines.push("", ...actLines);
				const schedLines = renderBossSchedulingPlain(snap.scheduling, lang);
				if (schedLines.length > 0) lines.push("", ...schedLines);
				if (parsed.detail) {
					const factLines = renderMemberFactsPlain(snap.agents, lang);
					if (factLines.length > 0) lines.push("", ...factLines);
				}
			}
			if (parsed.detail) {
				const { rows: goalRows } = buildCostGoalRows({ metrics, tasks, taskHistory });
				const goalLines = renderGoalTreePlain(goalRows, lang);
				if (goalLines.length > 0) lines.push("", ...goalLines);
			}
			if (lines.length === 0) {
				notifyReport(ctx, t("Nobody has worked yet: the team is empty or no member has run a task.", "还没有人干过活：团队为空或成员没有跑过任务"), "info");
				return;
			}
			notifyReport(ctx, lines.join("\n"), "info");
			return;
		}
		case "logs": {
			if (rest[0] === "clear") {
				const cleared = clearCrashLog();
				notify(ctx,
					cleared ? t(`Crash log cleared: ${cleared}`, `已清空崩溃日志：${cleared}`) : t("No crash log to clear", "当前没有崩溃日志可清空"),
					"info",
				);
				return;
			}
			const parsedLines = rest[0] ? Number.parseInt(rest[0], 10) : 60;
			const maxLines = Number.isFinite(parsedLines) && parsedLines > 0 ? Math.min(parsedLines, 500) : 60;
			const tail = readCrashLogTail(maxLines);
			if (!tail.path) {
				notify(ctx,
					t("Global crash log disabled (PI_ORDON_CRASH_LOG=none)", "全局崩溃日志已禁用（PI_ORDON_CRASH_LOG=none）"),
					"warning",
				);
				return;
			}
			if (!tail.text) {
				notify(ctx, t(`No crash log yet (path: ${tail.path})`, `暂无崩溃日志（路径：${tail.path}）`), "info");
				return;
			}
			notify(ctx,
				t(
					`Crash log (${tail.path}, last ${maxLines} line(s)):\n${tail.text}`,
					`崩溃日志（${tail.path}，最近 ${maxLines} 行）：\n${tail.text}`,
				),
				"info",
			);
			return;
		}
		case "bg": {
			const bgTasks = runtime.bgTasks;
			if (!bgTasks) {
				notifyReport(ctx, t("Background tasks are unavailable in this runtime.", "当前运行时不支持后台任务查看。"), "warning");
				return;
			}
			const ownerLabel = (owner: string) => (owner === "boss" ? "boss" : runtime.codenameOf(owner));
			const plainFlags = new Set(["--plain", "-p", "plain", "list"]);
			const wantPlain = rest.some((tok) => plainFlags.has(tok.toLowerCase()));
			const positional = rest.filter((tok) => !plainFlags.has(tok.toLowerCase()));
			const firstArg = positional[0];
			const secondArg = positional[1];
			if (!wantPlain && !secondArg) {
				if (deps.openBg?.(firstArg)) return;
			}
			if (!firstArg) {
				notifyReport(
					ctx,
					runtime.listAllBgTasksPlain ? runtime.listAllBgTasksPlain(ownerLabel) : bgTasks.listAllPlain(ownerLabel),
					"info",
				);
				return;
			}
			const parsedLines = secondArg ? Number.parseInt(secondArg, 10) : undefined;
			const tailLines =
				parsedLines !== undefined && Number.isFinite(parsedLines) && parsedLines > 0 ? parsedLines : undefined;
			const res = runtime.statusAnyBgTask
				? runtime.statusAnyBgTask(firstArg, tailLines, ownerLabel)
				: bgTasks.statusAny(firstArg, tailLines, ownerLabel);
			notifyReport(ctx, res.text, res.ok ? "info" : "warning");
			return;
		}
		case "pause": {
			if (!runtime.pauseWork) {
				notify(ctx, t("Current runtime does not support pause", "当前运行时不支持 pause"), "error");
				return;
			}
			const pauseBoss = deps.onPause?.() === true;
			const result = await runtime.pauseWork(restText || undefined, pauseBoss ? { pauseBoss: true } : undefined);
			if (result.ok) deps.onExternalStateChange?.();
			// The backend receipt carries `messageZh` (the Chinese counterpart of the English `message` the model reads); the zh UI echoes it verbatim.
			notify(ctx, pickLang(lang, { en: result.message, zh: result.messageZh ?? result.message }), result.ok ? "info" : "error");
			return;
		}
		case "resume": {
			if (!runtime.resumeWork) {
				notify(ctx, t("Current runtime does not support resume", "当前运行时不支持 resume"), "error");
				return;
			}
			const wasBossPaused = runtime.isBossPaused === true;
			const hadBossFault = runtime.currentBossFault;
			const result = await runtime.resumeWork();
			if (result.ok) {
				deps.onExternalStateChange?.();
				deps.onResume?.({
					bossPaused: wasBossPaused || result.bossResumed === true,
					bossFault: hadBossFault,
					resumedTasks: result.resumedTasks,
					resumedMembers: result.resumedMembers,
				});
			}
			// Same bilingual receipt contract as pause/stop: en echoes the model-facing `message`, zh echoes `messageZh`.
			notify(ctx, pickLang(lang, { en: result.message, zh: result.messageZh ?? result.message }), result.ok ? "info" : "error");
			return;
		}
		case "stop": {
			if (!restText) {
				notify(ctx, t("Usage: /ordon stop <name|codename|all>", "用法：/ordon stop <成员名|代号|all>"), "warning");
				return;
			}
			const parsedTarget = unquoteSingleArg(restText, lang);
			if (!parsedTarget.ok) {
				notify(ctx, parsedTarget.message, "warning");
				return;
			}
			if (!parsedTarget.value) {
				notify(ctx, t("Usage: /ordon stop <name|codename|all>", "用法：/ordon stop <成员名|代号|all>"), "warning");
				return;
			}
			const stopTarget = parsedTarget.value === "all" ? "all" : resolveMemberIdentifier(cliMemberRows(runtime), parsedTarget.value);
			const result = await runtime.stopWork(stopTarget);
			// The backend receipt carries `messageZh` (the pre-migration Chinese original); the zh UI echoes it verbatim, en echoes `message`.
			notify(ctx, pickLang(lang, { en: result.message, zh: result.messageZh ?? result.message }), result.ok ? "info" : "error");
			return;
		}
		case "compact": {
			const parsed = parseCompactTargetArgs(restText, cliMemberRows(runtime), lang);
			if (!parsed.ok) {
				notify(ctx, parsed.message, "warning");
				return;
			}
			const target = parsed.target;
			if (!target) {
				notify(ctx,
					t(
						"Usage: /ordon compact <name|codename|all> [compaction instructions]",
						"用法：/ordon compact <成员名|代号|all> [压缩说明]",
					),
					"warning",
				);
				return;
			}
			if (!runtime.compactWork) {
				notify(ctx, t("Current runtime does not support compact", "当前运行时不支持 compact"), "error");
				return;
			}
			const result = await runtime.compactWork(target, parsed.instructions);
			notify(ctx, pickLang(lang, { en: result.message, zh: result.messageZh ?? result.message }), result.ok ? "info" : "error");
			return;
		}
		case "fire": {
			// Unknown switches must not be dropped silently: `fire --force` or `fire -f` would look like a special departure
			// took effect when only an ordinary leave happened (and a bare flag would otherwise reach name validation and throw).
			const parsed = parseFireArgs(restText, cliMemberRows(runtime), lang);
			if (!parsed.ok) {
				notify(ctx, parsed.message, "warning");
				return;
			}
			if (parsed.flags.length > 0) {
				notify(ctx,
					t(
						`fire does not accept flags ${parsed.flags.join(" ")}; no member was changed.\nUsage: /ordon fire <name> [name ...]`,
						`fire 不支持开关 ${parsed.flags.join(" ")}，未改动任何成员。\n用法：/ordon fire <name> [name ...]`,
					),
					"warning",
				);
				return;
			}
			if (parsed.names.length === 0) {
				notify(ctx, t("Usage: /ordon fire <name> [name ...]", "用法：/ordon fire <name> [name ...]"), "warning");
				return;
			}
			try {
				const result = await runtime.fire(parsed.names);
				if (result.ok) deps.onExternalStateChange?.();
				notify(ctx, result.message, result.ok ? "info" : "error");
			} catch (error) {
				// `fire bad/name` fails member-name validation inside the runtime; report a clean warning instead of crashing the command handler.
				if (!(error instanceof InvalidNameError)) throw error;
				notify(ctx,
					t(
						`fire rejected an invalid member name (${error.message}); no member was changed.\nUsage: /ordon fire <name> [name ...]`,
						`fire 拒绝了非法成员名（${error.message}），未改动任何成员。\n用法：/ordon fire <name> [name ...]`,
					),
					"warning",
				);
			}
			return;
		}
		case "view": {
			if (!deps.openView) {
				notifyReport(ctx, t("The current environment does not support the visual view", "当前环境不支持可视化视图"), "warning");
				return;
			}
			// notify is a no-op for print/hosts without UI, so failed receipts must go through notifyReport to stderr; on success nothing extra is printed.
			if (deps.openView() === false) {
				notifyReport(ctx, pickLang(lang, VIEW_UNAVAILABLE_MESSAGE), "warning");
			}
			return;
		}
		case "team": {
			await handleTeamCommand(rest, deps);
			return;
		}
	}
}

const reloadState = globalThis as typeof globalThis & {
	__piOrdonReload?: {
		cwd: string;
		sessionId: string;
		teamName?: string;
		/** Roster identity watermark at shutdown: a same-name delete/recreate during reload must invalidate task recovery. */
		teamStamp?: number;
		/** The team was already removed/replaced at shutdown; discard recovery and restore in-mode even if no stamp changed. */
		staleTeam?: boolean;
		tasks: ReloadTask[];
		inMode: boolean;
		focus?: string;
		plan: PlanEntry;
		viewOpen?: boolean;
		bossTiming?: { totalActiveMs: number; lastEventAt: number; priorRunMs: number };
		/** Boss follow-up entries not yet delivered when the gate closed. */
		bossBuffer?: QueuedFollowUp[];
		/** Waiting members and active wait barriers preserved across `/reload` so waiting roles are not woken up. */
		waitState?: ReloadWaitState;
		/** Talk-only wake retry records (`name -> generation`) preserved across `/reload` so a failed resume stays retryable. */
		retryMembers?: Array<[string, number]>;
		/** Boss foreground wait timer snapshot preserved across `/reload`. */
		bossWait?: {
			remainingMs: number;
			barrier: boolean;
			idleTimeoutMs?: number;
			tasks?: string[];
		};
	};
};

const inRackState = globalThis as typeof globalThis & { __piOrdonInRack?: boolean };

/**
 * Settle the snapshot for a `message_end` event.
 *
 * Pi emits the extension `message_end` event BEFORE `sessionManager.appendMessage` persists the message
 * (`agent-session.js`), so the cached `getEntries()` snapshot does not yet contain the just-finished message.
 * Add only that single message's usage to the cached entries snapshot (O(1) instead of re-summarizing the whole
 * session); when a caller already persisted the message, the cached snapshot is reused as-is so it is never counted twice.
 */
function bossUsageWithEndedMessage(
	entries: readonly unknown[] | undefined,
	message: unknown,
	modelRegistry: import("../rack/model-cost.js").ModelCostRegistry | undefined,
	cached: { usage: import("../team/types.js").MemberUsage; cost: number } | undefined,
): { usage: import("../team/types.js").MemberUsage; cost: number } | undefined {
	if (!message || typeof message !== "object") return cached;
	const list = Array.isArray(entries) ? entries : [];
	// Compare the trailing message entry by value, not object identity: a rehydrated/cloned entries array can hold an
	// equivalent copy of the just-persisted turn. Only the latest message entry is compared so an identical earlier
	// turn cannot mask a new assistant message that Pi has not persisted yet.
	let alreadyIncluded = false;
	for (let index = list.length - 1; index >= 0; index -= 1) {
		const entry = list[index];
		if (!entry || typeof entry !== "object") continue;
		const record = entry as { type?: unknown; message?: unknown };
		if (record.type !== "message") continue;
		alreadyIncluded = isDeepStrictEqual(record.message, message);
		break;
	}
	if (alreadyIncluded) return cached;
	const single = extractSessionUsage([{ type: "message", message }], modelRegistry);
	if (!single) return cached;
	if (!cached) return single;
	return { usage: sumUsage(cached.usage, single.usage), cost: cached.cost + single.cost };
}

export default function (pi: ExtensionAPI) {
	// Skip ordon itself when the rack child process loads the user's global extensions, to prevent recursive nested loading.
	if (inRackState.__piOrdonInRack === true || process.env.PI_ORDON_IN_RACK === "1") return;
	let runtime: OrdonRuntime | undefined;
	let runtimeSessionId: string | undefined;
	/** Team name bound to the current session (multiple terminals of one project can each run a different team; switched only by a user command). */
	let activeTeamName: string | undefined;
	let activeTeamCwd: string | undefined;
	let ui: OrdonUI | undefined;
	let lastCtx: ExtensionContext | undefined;

	/**
	 * Current language: follows `runtime.config.language` (`"en"` when unset/uninitialised).
	 * Class A (model-visible text) is always English only and never goes through here; class B (human-visible) goes through `t()`, which returns `{en, zh}`.
	 */
	const lang = (): OrdonLanguage => currentLang(runtime?.config);
	const t = (en: string, zh: string, language: OrdonLanguage = lang()): string =>
		pickLang(language, { en, zh });
	/**
	 * Language for command handlers: `/ordon -h` must answer help before the runtime exists,
	 * so use `runtime.config` when a runtime exists, otherwise read the language from disk and fall back to `en` when it cannot be read.
	 */
	const langForHelp = (helpCtx: ExtensionContext): OrdonLanguage => {
		if (runtime) return currentLang(runtime.config);
		try {
			return currentLang(loadConfig(ordonPaths(helpCtx.cwd, resolveSessionTeam(helpCtx.cwd))));
		} catch {
			return "en";
		}
	};

	const resolveSessionTeam = (cwd: string): string => {
		if (activeTeamName && activeTeamCwd === cwd) {
			if (activeTeamName === DEFAULT_TEAM || teamExists(cwd, activeTeamName)) {
				return activeTeamName;
			}
			activeTeamName = DEFAULT_TEAM;
			return activeTeamName;
		}
		activeTeamCwd = cwd;
		activeTeamName = resolveTeamName(cwd);
		return activeTeamName;
	};
	let bossWait:
		| {
				deadline: number;
				barrier?: boolean;
				idleTimeoutMs?: number;
				tasks?: string[];
				bgTasks?: string[];
				timer?: ReturnType<typeof setTimeout>;
				stallTimer?: ReturnType<typeof setInterval>;
		  }
		| undefined;
	/** Whether the boss opened a talk this round that has not been retracted (allowing wait right after in the same turn, avoiding the race where the member has not reported agent_start yet). */
	let bossAwaitingReply = false;
	let lastBossAssistantOutcome: { stopReason?: string; errorMessage?: string } | undefined;
	let activatedBossCodemode = false;
	let rebindStaleRuntime: ((ctx: ExtensionContext) => void) | undefined;
	const viewFeed = new ViewFeed();
	let viewController: OrdonViewController | undefined;
	let unregisterDialogGuard: (() => void) | undefined;
	let costController: CostOverlayController | undefined;
	let unregisterCostDialogGuard: (() => void) | undefined;
	let bgController: BgOverlayController | undefined;
	let unregisterBgDialogGuard: (() => void) | undefined;
	const bossTrace = new SessionTraceTracker();
	const bossPlanReminder = new PlanReminderTracker();
	let bossTraceSessionKey: string | undefined;
	/** Throttle for "trace lock over budget, record dropped" warnings: prompt only when the cumulative count changes, at most once per 30s, to avoid flooding. */
	let seenTraceAppendTimeouts = 0;
	let lastTraceTimeoutNoticeAt = 0;

	const emitBossTrace = (ctx: ExtensionContext | undefined, payload: TurnTracePayload): void => {
		if (ctx) rebindStaleRuntime?.(ctx);
		if (!ui?.inMode && !runtime) return;
		const paths = runtime?.paths ?? (ctx?.cwd ? ordonPaths(ctx.cwd, resolveSessionTeam(ctx.cwd)) : undefined);
		if (!paths) return;
		const written = appendTokenTrace(paths, {
			version: 1,
			agent: { name: "boss", codename: "boss", role: "boss", department: "" },
			...payload,
		});
		if (written) {
			viewFeed.poke();
			return;
		}
		// The lock was held too long and this record was dropped: the count is already accumulated in tokenTraceLockStats(), and this adds a throttled warning
		// so "traces silently missing records" is visible in the host UI instead of just one missing line in the cost view.
		const { appendTimeouts } = tokenTraceLockStats();
		if (appendTimeouts <= seenTraceAppendTimeouts) return;
		seenTraceAppendTimeouts = appendTimeouts;
		const now = Date.now();
		if (now - lastTraceTimeoutNoticeAt < 30_000) return;
		lastTraceTimeoutNoticeAt = now;
		(lastCtx ?? ctx)?.ui?.notify(
			t(
				`token-trace: trace lock held past budget; this record was dropped (${appendTimeouts} times so far)`,
				`token-trace：追踪锁占用超预算，本次记录已丢弃（累计 ${appendTimeouts} 次）`,
			),
			"warning",
		);
	};

	const cancelBossWait = (): void => {
		clearTimeout(bossWait?.timer);
		clearInterval(bossWait?.stallTimer);
		bossWait = undefined;
	};

	let bossProviderRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let bossProviderRetryAttempt = 0;
	const cancelBossProviderRetry = (resetCount = true): void => {
		if (bossProviderRetryTimer) {
			clearTimeout(bossProviderRetryTimer);
			bossProviderRetryTimer = undefined;
		}
		if (resetCount) bossProviderRetryAttempt = 0;
	};

	let bossWakingTimer: ReturnType<typeof setTimeout> | undefined;
	const clearBossWakingGuard = (): void => {
		if (bossWakingTimer) {
			clearTimeout(bossWakingTimer);
			bossWakingTimer = undefined;
		}
	};
	/**
	 * Immediately mark boss as running when a wake-up/steer delivery is handed to Pi, closing the async preflight
	 * window before `before_agent_start` / `turn_start` so subsequent reports enter `steerBatcher` instead of
	 * bypassing into Pi's one-at-a-time steering queue. A 3s unref'd safety net recovers back to idle if Pi ever
	 * rejects `sendUserMessage` asynchronously before starting a run.
	 */
	const markBossWaking = (): void => {
		cancelBossWait();
		runtime?.setBossState("running");
		clearBossWakingGuard();
		bossWakingTimer = setTimeout(() => {
			bossWakingTimer = undefined;
			if (lastCtx?.isIdle?.() && !lastCtx?.hasPendingMessages?.()) {
				runtime?.setBossState("idle");
				runtime?.flushFollowUps("boss");
			}
		}, 3_000);
		bossWakingTimer.unref();
	};

	// Stat-cached per-team readers for `/ordon view`: `getSource()` rebuilds the SnapshotSource wrapper every frame, so caches must outlive it.
	const workflowReaders = new Map<string, ReturnType<typeof createWorkflowViewReader>>();
	const workflowReaderOf = (rt: OrdonRuntime) => {
		let reader = workflowReaders.get(rt.paths.workflows);
		if (!reader) {
			reader = createWorkflowViewReader(rt.paths);
			workflowReaders.set(rt.paths.workflows, reader);
		}
		return reader;
	};
	const worktreeBranchReaders = new Map<string, ReturnType<typeof createWorktreeBranchesViewReader>>();
	const worktreeBranchReaderOf = (rt: OrdonRuntime) => {
		let reader = worktreeBranchReaders.get(rt.paths.root);
		if (!reader) {
			reader = createWorktreeBranchesViewReader(rt.paths);
			worktreeBranchReaders.set(rt.paths.root, reader);
		}
		return reader;
	};
	const taskHistoryReaders = new Map<string, ReturnType<typeof createTaskHistoryViewReader>>();
	const taskHistoryReaderOf = (rt: OrdonRuntime) => {
		let reader = taskHistoryReaders.get(rt.paths.taskHistory);
		if (!reader) {
			reader = createTaskHistoryViewReader(rt.paths);
			taskHistoryReaders.set(rt.paths.taskHistory, reader);
		}
		return reader;
	};
	const handoverCountReaders = new Map<string, ReturnType<typeof createHandoverCountsViewReader>>();
	const handoverCountReaderOf = (rt: OrdonRuntime) => {
		let reader = handoverCountReaders.get(rt.paths.root);
		if (!reader) {
			reader = createHandoverCountsViewReader(rt.paths);
			handoverCountReaders.set(rt.paths.root, reader);
		}
		return reader;
	};
	const bossSessionUsageCache = createSessionUsageCache();

	const snapshotSourceOf = (rt: OrdonRuntime): SnapshotSource => ({
		cwd: rt.cwd,
		teamRoot: rt.paths.root,
		get team() {
			return rt.team;
		},
		get currentTask() {
			return rt.currentTask;
		},
		bossActivePlan: () => rt.bossActivePlan(),
		pendingApproval: () => rt.pendingApproval(),
		statuses: () => new Map(rt.tracker.all().map((st) => [st.name, st])),
		handoverCounts: () => handoverCountReaderOf(rt)(rt.team.departments),
		worktreeBranches: () => worktreeBranchReaderOf(rt)(),
		pendingTasks: () => rt.pendingTaskSummaries(),
		inFlightTasks: (worktreeBranches) => rt.inFlightTasks(worktreeBranches),
		taskHistory: () => taskHistoryReaderOf(rt)(),
		workflows: () => workflowReaderOf(rt)(),
		gateStates: () => rt.gateStates(),
		waitingTargets: () => rt.waitingTargetsMap(),
		resolveMemberModel: (member) => rt.resolvedModelOf(member),
		memberSessionPath: (name) => {
			const live = rt.pool.sessionOf(name);
			if (live) return live;
			const member = rt.team.members[name];
			if (!member) return undefined;
			try {
				return memberSessionFile(rt.paths, rt.team, member.name, member.generation ?? 1, member.sessionFile);
			} catch {
				return undefined;
			}
		},
		reload: () => {
			rt.reload();
		},
	});

	const resolveBossUsage = (ctxOverride?: ExtensionContext) => {
		const target = ctxOverride ?? lastCtx;
		if (target) rebindStaleRuntime?.(target);
		const raw = bossSessionUsageCache(target?.sessionManager?.getEntries?.(), target?.modelRegistry);
		// When the ID is missing, only fall back for display: faking the current session with the previous runtimeSessionId would record another session's usage under it.
		const sid = liveSessionId(target);
		return runtime ? runtime.syncBossUsage(sid, raw) : raw;
	};

	const ensureView = (): OrdonViewController => {
		if (!viewController) {
			viewController = new OrdonViewController(viewFeed, {
				getCtx: () => lastCtx,
				getSource: () => (runtime ? snapshotSourceOf(runtime) : undefined),
				isInMode: () => Boolean(ui?.inMode),
				getBossUsage: () => {
					const synced = resolveBossUsage();
					return {
						cost: synced?.cost ?? 0,
						tokens: synced?.usage.total ?? 0,
						...(synced?.usage ? { usage: synced.usage } : {}),
					};
				},
				getViewConfig: () =>
					({ ...runtime?.config.view, language: runtime?.config.language ?? "en" }) as ViewConfig,
				setWatchedStreamMembers: (members) => {
					runtime?.setWatchedStreamMembers(members);
				},
			});
			unregisterDialogGuard = registerDialogGuard({
				before: () => viewController?.suspend(),
				after: () => viewController?.resume(),
			});
		}
		return viewController;
	};

	const ensureCost = (): CostOverlayController => {
		if (!costController) {
			// The optional `CostHostBridge.getLanguage?()` signature is being added by the UI department at `src/tui/cost/controller.ts:21-26`;
			// this branch's baseline does not have that field yet: wire it with an intersection type so no rework is needed once the controller lands, and it still falls back to "en" by default.
			const bridge: CostHostBridge & { getLanguage: () => OrdonLanguage } = {
				getCtx: () => lastCtx,
				getSnapshotInput: () => {
					const synced = resolveBossUsage();
					return {
						...(synced ? { boss: synced } : {}),
						members: runtime?.costReport() ?? [],
						metrics: runtime?.taskMetrics() ?? [],
						traces: runtime?.tokenTracesReadonly?.() ?? runtime?.tokenTraces() ?? [],
						tasks: runtime?.inFlightTasks() ?? [],
						taskHistory: runtime?.taskHistory() ?? [],
						workflows: runtime?.liveWorkflows?.() ?? [],
						workflowHistory: runtime?.workflowHistory?.() ?? [],
						roster: runtime?.costRoster?.() ?? [],
						verifications: runtime?.taskVerifications?.() ?? [],
						profiles: runtime?.memberProfiles?.() ?? {},
						...(runtime?.opsCounters ? { opsCounters: runtime.opsCounters() } : {}),
					};
				},
				getViewConfig: () =>
					({ ...runtime?.config.view, language: runtime?.config.language ?? "en" }) as ViewConfig,
				getLanguage: () => runtime?.config.language ?? "en",
				getProjectRoot: () => runtime?.cwd,
				getTeamRoot: () => runtime?.paths.root,
				subscribe: (onChange) => viewFeed.onUpdate(onChange),
			};
			costController = new CostOverlayController(bridge);
			unregisterCostDialogGuard = registerDialogGuard({
				before: () => costController?.suspend(),
				after: () => costController?.resume(),
			});
		}
		return costController;
	};

	const ensureBg = (): BgOverlayController => {
		if (!bgController) {
			const bridge: BgOverlayHostBridge = {
				getCtx: () => lastCtx,
				getTasks: () => runtime?.listOverlayBgTasks?.() ?? runtime?.bgTasks.allTasks() ?? [],
				getQueueSnapshot: () => runtime?.gateQueue.snapshot(),
				readOutput: (id, maxLines) =>
					runtime?.readOverlayBgOutput?.(id, maxLines) ??
					runtime?.bgTasks.readOutputLines(id, maxLines) ?? { lines: [], totalLines: 0, truncated: false },
				ownerLabel: (owner) => (owner === "boss" ? "boss" : runtime?.codenameOf(owner) ?? owner),
				getViewConfig: () => runtime?.config.view,
				getLanguage: () => currentLang(runtime?.config),
				subscribe: (onChange) => viewFeed.onUpdate(onChange),
			};
			bgController = new BgOverlayController(bridge);
			unregisterBgDialogGuard = registerDialogGuard({
				before: () => bgController?.suspend(),
				after: () => bgController?.resume(),
			});
		}
		return bgController;
	};

	let bossToolNames: readonly string[] = [];
	const bossToolNameSet = new Set<string>();

	/**
	 * Synchronize foreground Boss tool activation with Ordon mode:
	 * - Inside Ordon mode: activate all registered Ordon boss tools, plus `codemode` when enabled in config.
	 * - Outside Ordon mode: deactivate all Ordon boss tools (including any restored from a previous session
	 *   transcript via `pi --continue`), and only revoke `codemode` if Ordon itself activated it.
	 */
	const syncBossTools = (inMode: boolean, wantCodemode = false): void => {
		try {
			const active = pi.getActiveTools?.();
			if (!Array.isArray(active)) return;
			const all = pi.getAllTools?.();
			const registered = Array.isArray(all) ? new Set(all.map((tool) => tool.name)) : undefined;
			// Preserve `codemode` whenever another extension/MCP server exposes `exposure: "codemode"` tools.
			const mcpNeedsCodemode =
				Array.isArray(all) &&
				all.some((tool) => (tool as { exposure?: unknown }).exposure === "codemode");
			const next = [...active];
			let changed = false;

			if (inMode) {
				for (const name of bossToolNames) {
					if (registered && !registered.has(name)) continue;
					if (!next.includes(name)) {
						next.push(name);
						changed = true;
					}
				}
				if (wantCodemode) {
					if (registered?.has("codemode") && !next.includes("codemode")) {
						next.push("codemode");
						if (!mcpNeedsCodemode) activatedBossCodemode = true;
						changed = true;
					}
				} else if (activatedBossCodemode) {
					activatedBossCodemode = false;
					if (!mcpNeedsCodemode) {
						const idx = next.indexOf("codemode");
						if (idx !== -1) {
							next.splice(idx, 1);
							changed = true;
						}
					}
				}
			} else {
				for (let i = next.length - 1; i >= 0; i -= 1) {
					const name = next[i];
					if (name !== undefined && bossToolNameSet.has(name)) {
						next.splice(i, 1);
						changed = true;
					}
				}
				if (activatedBossCodemode) {
					activatedBossCodemode = false;
					if (!mcpNeedsCodemode) {
						const idx = next.indexOf("codemode");
						if (idx !== -1) {
							next.splice(idx, 1);
							changed = true;
						}
					}
				}
			}

			if (changed) {
				pi.setActiveTools?.(next);
			}
		} catch {
			// Test doubles may not fully implement getAllTools/setActiveTools.
		}
	};

	const createOrdonUi = (active: OrdonRuntime): OrdonUI =>
		new OrdonUI(
			pi,
			active,
			() => lastCtx,
			(inMode) => {
				if (!inMode) {
					cancelBossProviderRetry();
					cancelBossWait();
				}
				syncBossTools(inMode, inMode && active.config.codemode !== false);
			},
			() => Boolean(viewController?.isOpen || costController?.isOpen || bgController?.isOpen),
		);

	/** Release the old instance's references and restore the UI. Stopping the old instance is wrapped up by the caller after detach returns (including its failure diagnostics). */
	const detachRuntime = (options?: { quiet?: boolean }): OrdonRuntime | undefined => {
		const previous = runtime;
		const previousSessionId = runtimeSessionId;
		const previousCwd = previous?.cwd;
		// Capture the language before `runtime` is cleared: the cleanup diagnostics below are human-visible and must keep the user's configured language.
		const previousLang = currentLang(previous?.config);
		cancelBossWait();
		cancelBossProviderRetry();
		clearBossWakingGuard();
		syncBossTools(false, false);
		const previousView = viewController;
		const previousCost = costController;
		const previousBg = bgController;
		const previousUi = ui;
		// Release references before tearing down the UI: if UI cleanup throws, later handoff must never hit the old instance (otherwise it would bind the wrong identity and skip shutdown).
		viewController = undefined;
		costController = undefined;
		bgController = undefined;
		ui = undefined;
		runtime = undefined;
		runtimeSessionId = undefined;
		unregisterDialogGuard?.();
		unregisterDialogGuard = undefined;
		unregisterCostDialogGuard?.();
		unregisterCostDialogGuard = undefined;
		unregisterBgDialogGuard?.();
		unregisterBgDialogGuard = undefined;
		// This function does only two things: release references, tear down the UI. A UI teardown failure only affects display, so leave an independent diagnostic and return
		// previous as usual; shutdown is done by the caller next (its success or failure is judged by the caller's diagnostics), and must never be announced here.
		const uiFailures: unknown[] = [];
		try {
			previousView?.close();
		} catch (error) {
			uiFailures.push(error);
		}
		try {
			previousCost?.close();
		} catch (error) {
			uiFailures.push(error);
		}
		try {
			previousBg?.close();
		} catch (error) {
			uiFailures.push(error);
		}
		try {
			previousUi?.exit();
		} catch (error) {
			uiFailures.push(error);
		}
		if (uiFailures.length > 0 && previous && !options?.quiet) {
			logRuntimeWarning(
				previous.paths,
				t(
					"Failed to clean up the old runtime's UI; the old instance reference is released.",
					"旧运行实例界面清理失败，已释放旧实例引用。",
					previousLang,
				),
				{
					detail: t(
						`Old session: ${previousSessionId ?? "(not recorded)"}; old cwd: ${previousCwd ?? "(not recorded)"}`,
						`旧会话：${previousSessionId ?? "(未记录)"}；旧目录：${previousCwd ?? "(未记录)"}`,
						previousLang,
					),
					error: uiFailures[0],
				},
			);
		}
		return previous;
	};
	const resetAll = (): void => {
		lastBossAssistantOutcome = undefined;
		detachRuntime()?.stop();
		viewFeed.clearHistory();
	};

	/**
	 * Probe the on-disk task ledger for resumable tasks belonging to `sessionId` when no runtime has been initialised yet.
	 * Mirrors `OrdonRuntime.resumableDiskTasks()`: a corrupt `tasks.json` degrades cleanly with a warning instead of
	 * throwing out of `session_start` or `"continue"` resume hooks.
	 */
	const hasSessionTasksOnDisk = (teamPaths: OrdonPaths, sessionId: string | undefined, ctx: ExtensionContext): boolean => {
		if (!sessionId) return false;
		try {
			return readTasks(teamPaths).some((task) => task.sessionId === sessionId);
		} catch (error) {
			const notice = t(
				`Task ledger unreadable; treating it as no tasks awaiting recovery: ${(error as Error).message}`,
				`任务账本不可读，暂按无待恢复任务处理：${(error as Error).message}`,
			);
			logRuntimeWarning(teamPaths, notice);
			if (ctx.hasUI) notify(ctx, notice, "warning");
			return false;
		}
	};

	const savedSessionId = (ctx: ExtensionContext): string | undefined => {
		return ctx.sessionManager?.getSessionFile?.() ? ctx.sessionManager.getSessionId() : undefined;
	};

	const bossModelOf = (ctx?: ExtensionContext): { model?: string; thinkingLevel?: ThinkingLevel } => {
		const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		let thinkingLevel: ThinkingLevel | undefined;
		try {
			const level = pi.getThinkingLevel?.();
			if (isThinkingLevel(level)) thinkingLevel = level;
		} catch {
			// Test doubles may not provide getThinkingLevel.
		}
		return {
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		};
	};

	const runtimeBoundStamps = new WeakMap<OrdonRuntime, number>();
	const staleRuntimeTeam = (active: OrdonRuntime): boolean => {
		// `default` always satisfies teamExists(), but wipeOrdonState(default) still removes its team directory and
		// advances the roster watermark; the stamp catches both default and named team replacement without flagging normal roster growth.
		if (active.paths.teamName !== DEFAULT_TEAM && !teamExists(active.cwd, active.paths.teamName)) return true;
		const boundStamp = runtimeBoundStamps.get(active);
		return boundStamp !== undefined && rosterStampRevision(active.cwd, active.paths.teamName) > boundStamp;
	};

	const ensureRuntime = (ctx: ExtensionContext): OrdonRuntime => {
		const stale = runtime && staleRuntimeTeam(runtime);
		const staleTeamName = stale ? runtime!.paths.teamName : undefined;
		const staleWasInMode = Boolean(stale && ui?.inMode);
		if (stale) {
			// The bound team directory was deleted while this session still held its runtime: drop it without persisting so
			// timers/queues cannot recreate the old team directory, then bind a fresh runtime to the resolved surviving team.
			// Forget this session's cached team choice too: a same-name team recreated after delete has a different identity,
			// so resolution must fall back to the surviving active team on disk instead of reusing the stale name.
			if (activeTeamCwd === ctx.cwd) {
				activeTeamName = undefined;
				activeTeamCwd = undefined;
			}
			detachRuntime({ quiet: true })?.stop({ persist: false });
		}
		if (!runtime) {
			const teamName = resolveSessionTeam(ctx.cwd);
			// Capture the identity watermark before construction: if a wipe lands while the constructor is reading the roster,
			// the newly built runtime must still look stale on the next check instead of binding itself to the post-wipe stamp.
			const boundStamp = rosterStampRevision(ctx.cwd, teamName);
			runtimeSessionId = savedSessionId(ctx);
			seedBossSessionBaselineOnSessionBind(
				ctx.cwd,
				teamName,
				liveSessionId(ctx),
				bossSessionUsageCache(ctx.sessionManager?.getEntries?.(), ctx.modelRegistry),
			);
			// Warnings may fire during construction (e.g. a corrupt ledger): paths must be prepared ahead of time, not only once runtime is assigned.
			const warnPaths = ordonPaths(ctx.cwd, teamName);
			runtime = new OrdonRuntime({
				cwd: ctx.cwd,
				teamName,
				sessionId: runtimeSessionId,
				defaultModel: bossModelOf(ctx),
				getLiveToolRegistry: () => readPiToolRegistry(pi),
				requestHireApproval: (request, signal) =>
					hireApprovalDialog(lastCtx ?? ctx, request, signal, runtime?.config.language ?? "en"),
				idleCoalesceMs: IDLE_COALESCE_MS,
				idleCoalesceMaxMs: IDLE_COALESCE_MAX_MS,
				useConfigNotifyCoalesce: true,
				usageFlushMs: 2_000,
				deliverToBoss: (text, delivery: BossDelivery = "auto") => {
					// Pi's queued-message banner (`Follow-up:` / `Steering:`) uses `TruncatedText`, which shows only the first line
					// before `\n`. Strip any leading blank lines so a queued message never renders as a blank `Follow-up:` row.
					const normalized = text.replace(/^(?:[ \t]*\r?\n)+/, "");
					if (!normalized.trim()) return false;
					// Land in the boss session as role:"user" instead of inventing a custom message — the boss can keep working next turn.
					// sendUserMessage delivers synchronously and throws by itself when the session has been swapped; catching the exception here is enough.
					try {
						// steer = insert into the current turn immediately; queue/auto wait for this turn to end by default (the runtime switches to steer for urgent cases).
						pi.sendUserMessage(normalized, { deliverAs: delivery === "steer" ? "steer" : "followUp" });
					} catch {
						// No recipient (session closed/switched): do not pretend it was delivered — the runtime puts it back into the buffer accordingly and retries when delivery is possible.
						return false;
					}
					// Synchronously flip bossState="running" so back-to-back reports arriving during Pi's async sendUserMessage preflight
					// are buffered into steerBatcher instead of bypassing into separate one-at-a-time steers.
					markBossWaking();
					return true;
				},
				onChange: () => {
					ui?.refresh();
					viewFeed.poke();
				},
				onStreamChange: (member) => {
					ui?.refreshStream(member);
					viewFeed.pokeStream(member);
				},
				onViz: (event) => {
					viewFeed.ingestVizEvent(event, (id) => runtime?.codenameOf(id) ?? id);
				},
				onWarning: (message) => {
					logRuntimeWarning(warnPaths, message);
					if (lastCtx?.hasUI) notify(lastCtx, message, "warning");
				},
				onProviderFaultPause: ({ codename, fault, retries, result }) => {
					cancelBossWait();
					cancelBossProviderRetry();
					clearBossWakingGuard();
					runtime?.releaseWaitBarrier("boss", "interrupted", true);
					if (lastCtx && typeof lastCtx.isIdle === "function" && lastCtx.isIdle() === false) {
						try {
							lastCtx.abort?.();
						} catch {
							// Best-effort abort of an active foreground Boss turn when a member's provider fault pauses the team.
						}
					}
					runtime?.setBossState("idle", { skipTailWake: true });
					if (lastCtx) live.requestReanchor(sessionKey(lastCtx));
					ui?.refresh();
					const activeLang = currentLang(runtime?.config);
					const faultLabel = formatBossFaultLabel(fault, activeLang);
					const cleanWho = sanitizeCellText(codename);
					const notice = pickLang(activeLang, {
						en: `Member ${cleanWho} hit ${faultLabel} after ${retries} retries; team auto-paused (${result.pausedTasks} task(s) saved). Fix quota/model and run /ordon resume to continue everyone together.`,
						zh: `成员 ${cleanWho} 连续重试 ${retries} 次仍遇 ${faultLabel}，团队已自动暂停（保留 ${result.pausedTasks} 项在途任务）。恢复额度或切换模型后运行 /ordon resume 即可全员一起恢复。`,
					});
					viewFeed.pushMessage({
						from: "system",
						to: "boss",
						kind: "system",
						summary: notice,
					});
					if (lastCtx) notify(lastCtx, notice, "warning");
				},
				getBossSessionEntries: () => bossCloneEntries((lastCtx ?? ctx).sessionManager),
				getBossSessionFile: () => (lastCtx ?? ctx).sessionManager?.getSessionFile?.(),
				getBossUsage: () => {
					const synced = resolveBossUsage();
					if (!synced) return undefined;
					const model = bossModelOf(lastCtx ?? ctx).model;
					return {
						usage: synced.usage,
						cost: synced.cost,
						...(model ? { model } : {}),
					};
				},
			});
			runtimeBoundStamps.set(runtime, boundStamp);
			// The feed's UI language drives human-visible tool summaries (`describeTool`): the view only injects it at render time, so push the configured language right after the runtime loads it — before the first hydration and before any closed-view tool event.
			viewFeed.setLanguage(currentLang(runtime.config));
			viewFeed.attachTimeline(runtime.paths.timeline, legacyLogFile(runtime.paths, "timeline.jsonl"));
			viewFeed.hydrateBossFromEntries(ctx.sessionManager?.getEntries?.());
			viewFeed.hydrateBossTiming(runtime.bossTiming());
			runtime.start();
			if (staleWasInMode) {
				ui = createOrdonUi(runtime);
				ui.attach();
			}
			if (stale && staleTeamName && ctx.hasUI) {
				notify(ctx,
					t(
						`Team "${staleTeamName}" was removed or replaced while this session was active; rebinding to "${runtime.paths.teamName}".`,
						`团队「${staleTeamName}」在当前会话期间已被移除或替换，已重新绑定到「${runtime.paths.teamName}」。`,
					),
					"warning",
				);
			}
			// Keep starting when reading the global config fails, and record one degraded warning.
			const configNotice = runtime.configNotice;
			if (configNotice) {
				const notice = t(
					`Failed to read global config ${configNotice.path} (${configNotice.message}); global config ignored, started with project config. Fix the file or set PI_ORDON_GLOBAL_CONFIG=none to silence this notice.`,
					`全局配置 ${configNotice.path} 读取失败（${configNotice.message}），本次已忽略全局配置、按项目配置启动；修好该文件或设 PI_ORDON_GLOBAL_CONFIG=none 可消除此提示。`,
				);
				logRuntimeWarning(runtime.paths, notice);
				if (ctx.hasUI) notify(ctx, notice, "warning");
			}
		}
		return runtime;
	};

	rebindStaleRuntime = (ctx: ExtensionContext): void => {
		if (!runtime || !staleRuntimeTeam(runtime)) return;
		ensureRuntime(ctx);
	};

	const switchTeam = async (
		targetTeam: string,
		ctx: ExtensionContext,
		options?: { skipPause?: boolean },
	): Promise<{ ok: boolean; message: string }> => {
		// Capture mode before stale rebinding detaches the old UI; the rebind preserves it too, but the switch must restore
		// mode for the final target runtime even if the intermediate rebind could not attach a UI.
		const wasInMode = Boolean(ui?.inMode);
		rebindStaleRuntime?.(ctx);
		let normalized: string;
		try {
			normalized = normalizeTeamName(targetTeam);
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		if (!teamExists(ctx.cwd, normalized)) {
			return {
				ok: false,
				message: t(
					`Team "${normalized}" does not exist; create it first with /ordon team create ${normalized}`,
					`团队「${normalized}」不存在，可先用 /ordon team create ${normalized} 创建`,
				),
			};
		}
		const prevTeam = resolveSessionTeam(ctx.cwd);
		if (prevTeam === normalized) {
			return {
				ok: true,
				message: t(
					`Already on team "${normalized}" (log dir: ${ordonPaths(ctx.cwd, normalized).logs})`,
					`当前已在团队「${normalized}」（日志目录：${ordonPaths(ctx.cwd, normalized).logs}）`,
				),
			};
		}
		// Settle the outgoing team's share of the foreground session and seed the incoming team's watermark at the same
		// snapshot before pausing or detaching: a busy state lock refuses the switch with zero side effects on either team
		// (the original team stays unpaused and its background tasks keep running), instead of silently losing the watermark.
		const outgoing = runtime;
		const bossUsageSnapshot = bossSessionUsageCache(ctx.sessionManager?.getEntries?.(), ctx.modelRegistry);
		const bossSessionId = liveSessionId(ctx);
		if (outgoing) {
			try {
				outgoing.syncBossUsage(bossSessionId, bossUsageSnapshot, { throwOnBusy: true });
				seedBossSessionBaseline(ordonPaths(ctx.cwd, normalized), bossSessionId, bossUsageSnapshot);
			} catch (error) {
				if (!(error instanceof ProjectBusyError)) throw error;
				return {
					ok: false,
					message: t(
						`State is busy; could not settle usage before switching to team "${normalized}". Try again.`,
						`状态锁繁忙，无法在切换到团队「${normalized}」前结算用量，请重试。`,
					),
				};
			}
		}
		let pausedNote = "";
		if (!options?.skipPause && runtime) {
			cancelBossWait();
			try {
				// Class A: persisted pause reasons are injected verbatim into the Boss `[ORDON ACTIVE]` block, so keep them English-only.
				const paused = await runtime.pauseWork(`Auto-paused by team switch (${prevTeam} -> ${normalized})`);
				if (paused.ok && (paused.pausedTasks > 0 || paused.pausedMembers.length > 0)) {
					pausedNote = t(
						`; auto-paused ${paused.pausedTasks} task(s) of previous team "${prevTeam}" (${paused.pausedMembers.length} working member(s)); /ordon resume restores them after switching back`,
						`；已自动暂停原团队「${prevTeam}」的 ${paused.pausedTasks} 项任务（${paused.pausedMembers.length} 名工作成员），切回后可 /ordon resume 恢复`,
					);
				}
			} catch {
				// A pause exception does not block the team switch; the shutdown below wraps it up as a fallback.
			}
		}
		// No outgoing runtime means no team has booked this session yet, so the incoming team will count it in full.
		const bossTiming = viewFeed.flushBossTiming();
		runtime?.persistBossTiming(bossTiming);
		// Persist undelivered boss buffered receipts before switching teams, so they are restored and replayed automatically when switching back.
		runtime?.persistBossBuffer();
		const previous = detachRuntime();
		const previousLang = currentLang(previous?.config);
		try {
			await previous?.stopAndWait();
		} catch (error) {
			// A shutdown timeout does not block the team switch, but leave a warning with context so a stuck old instance can be located afterwards.
			if (previous) {
				logRuntimeWarning(
					previous.paths,
					t(
						`Old runtime failed to stop; switching to team "${normalized}" continues.`,
						`旧运行实例停机失败，已继续切换团队「${normalized}」。`,
						previousLang,
					),
					{
						detail: t(
							`Team before switch: ${prevTeam}; target team: ${normalized}`,
							`切换前团队：${prevTeam}；目标团队：${normalized}`,
							previousLang,
						),
						error,
					},
				);
			}
		}
		viewFeed.clearHistory();
		activeTeamName = normalized;
		activeTeamCwd = ctx.cwd;
		writeActiveTeam(ctx.cwd, normalized);
		live.clear();
		live.requestReanchor(sessionKey(ctx));
		bossTrace.seedSeenUsageEntries(ctx.sessionManager?.getEntries?.());
		const nextRuntime = ensureRuntime(ctx);
		restoreSessionPlan(ctx);
		if (wasInMode) {
			ui = createOrdonUi(nextRuntime);
			ui.attach();
		}
		if (!nextRuntime.isPaused) {
			queueMicrotask(() => {
				try {
					if (!nextRuntime.isPaused) nextRuntime.flushReplayedBoss();
				} catch {
					// A delivery failure after the switch stays in the replay queue awaiting the next chance.
				}
			});
		}
		const resumeHint = nextRuntime.isPaused || nextRuntime.hasPausedTasks()
			? t("; this team has paused work; run /ordon resume to continue", "；该团队有待恢复任务，可 /ordon resume 继续")
			: "";
		return {
			ok: true,
			message:
			t(
				`Switched to team "${normalized}" (${nextRuntime.members().length} member(s), log dir: ${nextRuntime.paths.logs})`,
				`已切换到团队「${normalized}」（${nextRuntime.members().length} 名成员，日志目录：${nextRuntime.paths.logs}）`,
			) +
			pausedNote +
			resumeHint,
		};
	};

	const reviewPendingHire = async (activeRuntime: OrdonRuntime, ctx: ExtensionContext): Promise<void> => {
		const result = await activeRuntime.reviewHireApproval();
		if (!result) return;
		notify(ctx, result.message, result.ok ? "info" : "warning");
		if (
			activeRuntime === runtime &&
			ui?.inMode &&
			(Object.keys(activeRuntime.team.members).length > 0 || Boolean(bossWait))
		) {
			activeRuntime.announceToBoss(messageFrom("ordon", `[Hire approval] ${result.message}`), false, {
				eventType: "approval",
				guard: { category: "system", emittedAt: Date.now() },
			});
		}
	};

	const restoreSessionPlan = (ctx: ExtensionContext): void => {
		const teamName = resolveSessionTeam(ctx.cwd);
		const restored = readPlanEntry(ctx, teamName);
		// A branch with no matching snapshot must reset an existing runtime too; only skip creating a fresh runtime when there is nothing to restore.
		if (restored || runtime) {
			ensureRuntime(ctx).restoreBossBranchPlan(restored);
		}
	};

	pi.on("session_start", async (event, ctx) => {
		lastBossAssistantOutcome = undefined;
		const sessionId = savedSessionId(ctx);
		const traceSessKey = ctx.sessionManager?.getSessionId?.() ?? ctx.cwd;
		if (event?.reason !== "reload" && bossTraceSessionKey !== traceSessKey) {
			bossTrace.reset();
			bossPlanReminder.reset();
		}
		bossTraceSessionKey = traceSessKey;
		bossTrace.seedSeenUsageEntries(ctx.sessionManager?.getEntries?.());
		const staleTeam = Boolean(runtime && staleRuntimeTeam(runtime));
		const staleTeamName = staleTeam ? runtime!.paths.teamName : undefined;
		const staleWasInMode = Boolean(staleTeam && ui?.inMode);
		if (staleTeam && activeTeamCwd === ctx.cwd) {
			activeTeamName = undefined;
			activeTeamCwd = undefined;
		}
		if (runtime && (runtime.cwd !== ctx.cwd || runtimeSessionId !== sessionId || staleTeam)) {
			// Detaching the instance clears runtimeSessionId/cwd: both the context and the old instance must be snapshotted first.
			// detachRuntime already folds UI-cleanup exceptions into an independent diagnostic (no longer rethrows); what is caught here is the old instance's
			// `stopAndWait()` rejection (rack did not confirm exit) — the two failures each keep their own report and never swallow each other.
			const staleSessionId = runtimeSessionId;
			const staleCwd = runtime.cwd;
			const stale = runtime;
			const staleLang = currentLang(stale.config);
			try {
				detachRuntime({ quiet: staleTeam });
				await stale?.stopAndWait({ persist: !staleTeam });
			} catch (error) {
				// UI detachment is already handled separately by detachRuntime; only the unconfirmed shutdown remains here.
				if (stale && !staleTeam) {
					logRuntimeWarning(stale.paths, t("Failed to clean up the old runtime on session/cwd switch; handoff continues.", "切换会话或目录时清理旧运行实例失败，已继续会话交接。", staleLang), {
						detail: t(`Old session: ${staleSessionId ?? "(not recorded)"}; new session: ${sessionId ?? "(not recorded)"}; old cwd: ${staleCwd ?? "(not recorded)"}`, `旧会话：${staleSessionId ?? "(未记录)"}；新会话：${sessionId ?? "(未记录)"}；旧目录：${staleCwd ?? "(未记录)"}`, staleLang),
						error,
					});
				}
			}
		}
		if (activeTeamCwd && activeTeamCwd !== ctx.cwd) {
			activeTeamName = undefined;
			activeTeamCwd = undefined;
		}
		lastCtx = ctx;
		// The hit test must come before detaching: any non-matching foreground (another session / another cwd) would swallow the whole
		// handoff package on `session_start`, and when the original session returns there is nothing left to take (in-flight task snapshots and the boss's pending buffer lost for good).
		// So a mismatch is always **preserved as-is**, awaiting its real owner; only "same cwd + same sessionId" consumes it.
		//
		// Why it cannot deliver twice: there is no `await` between `const handoff` → the check → `delete` → the whole backfill below (the
		// `await detachRuntime()` outside the critical section has already settled above), and JS is single-threaded, so a second start resuming reads
		// `undefined` necessarily and lands in the else branch. `withStateLock` is deliberately not used here (`src/project/lock.ts:41`): it is a
		// cross-process file lock, and wrapping it in the middle introduces exactly the new await gap that must be avoided.
		const storedHandoff = reloadState.__piOrdonReload;
		const handoff =
			event?.reason === "reload" &&
			storedHandoff &&
			storedHandoff.cwd === ctx.cwd &&
			storedHandoff.sessionId === ctx.sessionManager?.getSessionId?.()
				? storedHandoff
				: undefined;
		const handoffTeamStampStale =
			handoff !== undefined &&
			(handoff.staleTeam === true ||
				(handoff.teamStamp !== undefined &&
					rosterStampRevision(ctx.cwd, handoff.teamName ?? DEFAULT_TEAM) !== handoff.teamStamp));
		if (handoff) delete reloadState.__piOrdonReload;
		if (handoff && !handoffTeamStampStale) {
			if (handoff.teamName) {
				activeTeamName = handoff.teamName;
				activeTeamCwd = ctx.cwd;
			}
			const active = ensureRuntime(ctx);
			active.restoreBossBranchPlan(handoff.plan);
			active.restoreReloadRetryMembers(handoff.retryMembers);
			if (handoff.inMode) {
				ui = createOrdonUi(active);
				if (handoff.focus) active.focusOn(handoff.focus);
				ui.attach();
			}
			// If the team was explicitly paused before reload (pause-state.json restored), never auto-resume tasks on our own.
			// When the ledger is corrupt, recovery can only degrade: warn and still backfill the boss buffer, so one bad ledger does not interrupt the whole reload.
			if (!active.isPaused) {
				try {
					active.resumeTasks(handoff.tasks, handoff.waitState);
				} catch (error) {
					const notice = t(`Task ledger unreadable; interrupted-work recovery skipped: ${(error as Error).message}`, `任务账本不可读，中断恢复已跳过：${(error as Error).message}`);
					logRuntimeWarning(active.paths, notice);
					if (ctx.hasUI) notify(ctx, notice, "warning");
				}
				// Restore Boss's pre-reload `wait` state without waking Boss if awaited work is still in flight.
				if (handoff.bossWait) {
					const stillWaiting =
						active.hasWaitBarrier("boss") ||
						active.checkBossWait({ tasks: handoff.bossWait.tasks }, false).allowed;
					if (stillWaiting) {
						const remainingMs = Math.max(1_000, handoff.bossWait.remainingMs);
						bossWait = {
							deadline: performance.now() + remainingMs,
							barrier: active.hasWaitBarrier("boss"),
							...(handoff.bossWait.idleTimeoutMs !== undefined ? { idleTimeoutMs: handoff.bossWait.idleTimeoutMs } : {}),
							...(handoff.bossWait.tasks?.length ? { tasks: [...handoff.bossWait.tasks] } : {}),
						};
						active.setBossState("waiting");
						viewFeed.onBossWait(Date.now() + remainingMs);
						armBossWaitTimers(ctx);
					} else if (active.hasWaitBarrier("boss")) {
						active.releaseWaitBarrier("boss", "interrupted", true);
					}
				}
			}
			// The backfill must come after resumeTasks: restore tasks first to decide whether receipts need topping up, otherwise a receipt may reach the boss before the task really resumes.
			active.restoreBossBuffer(handoff.bossBuffer ?? []);
			if (handoff.bossTiming) {
				viewFeed.hydrateBossTiming(handoff.bossTiming);
			}
			if (handoff.viewOpen && ctx.hasUI) {
				// Reload restores the old reminder: still uses notify (not stderr in print), and on failure emits one warning at a time.
				if (ensureView().open(ctx) === false) notify(ctx, pickLang(lang(), VIEW_UNAVAILABLE_MESSAGE), "warning");
			}
		} else {
			if (handoff && handoffTeamStampStale) {
				// The old team identity is gone; forget any in-process team cache so rebinding resolves the surviving
				// active-team choice on disk instead of a same-name directory recreated during the reload.
				if (activeTeamCwd === ctx.cwd) {
					activeTeamName = undefined;
					activeTeamCwd = undefined;
				}
				const active = ensureRuntime(ctx);
				if (handoff.inMode) {
					ui = createOrdonUi(active);
					ui.attach();
				}
				if (ctx.hasUI) {
					const staleHandoffTeam = handoff.teamName ?? DEFAULT_TEAM;
					notify(ctx,
						handoff.staleTeam
							? t(
								`Team "${staleHandoffTeam}" was removed or replaced while this session was active; rebinding to "${active.paths.teamName}".`,
								`团队「${staleHandoffTeam}」在当前会话期间已被移除或替换，已重新绑定到「${active.paths.teamName}」。`,
							)
							: t(
								`Team "${staleHandoffTeam}" changed while the session was reloading; interrupted-task recovery was discarded.`,
								`团队「${staleHandoffTeam}」在会话重载期间已变化，已丢弃中断任务恢复。`,
							),
						"warning",
					);
				}
			}
			restoreSessionPlan(ctx);
			// On a cold restart without a PlanEntry, if an unreleased pause-state.json or an undelivered boss-buffer.json exists on disk,
			// the runtime must still be initialised, to restore the pause prompt, replay buffered receipts and answer a bare "continue".
			const coldPaths = runtime?.paths ?? ordonPaths(ctx.cwd, resolveSessionTeam(ctx.cwd));
			// The session-bound shutdown buffer (written per original session on a non-reload exit) must also trigger a cold start, otherwise nobody picks it up when the original session returns.
			const coldOwnerBuffer = sessionId ? bossBufferOwnerFile(coldPaths, sessionId) : undefined;
			if (
				!runtime &&
				(existsSync(pauseStateFile(coldPaths)) ||
					existsSync(bossBufferFile(coldPaths)) ||
					Boolean(coldOwnerBuffer && existsSync(coldOwnerBuffer)))
			) {
				ensureRuntime(ctx);
			}
		}
		if (staleTeam) {
			const active = runtime ?? (staleWasInMode ? ensureRuntime(ctx) : undefined);
			if (active && staleWasInMode && !ui?.inMode) {
				ui = createOrdonUi(active);
				ui.attach();
			}
			if (active && staleTeamName && ctx.hasUI) {
				notify(ctx,
					t(
						`Team "${staleTeamName}" was removed or replaced while this session was active; rebinding to "${active.paths.teamName}".`,
						`团队「${staleTeamName}」在当前会话期间已被移除或替换，已重新绑定到「${active.paths.teamName}」。`,
					),
					"warning",
				);
			}
		}
		const bossModel = bossModelOf(ctx);
		runtime?.setDefaultModel(bossModel);
		viewFeed.setBossModel(bossModel.model, bossModel.thinkingLevel);
		const inModeNow = Boolean(ui?.inMode);
		// Only activate tools at `session_start` when already in Ordon mode (adding tools preserves Pi's `_pendingToolNames`).
		// Outside Ordon mode, defer stripping stale restored Ordon tools until `before_agent_start` so `pi --continue`
		// never clears `_pendingToolNames` while async MCP servers are still connecting.
		if (inModeNow) {
			syncBossTools(true, runtime?.config.codemode !== false);
		}
		const teamPaths = runtime?.paths ?? ordonPaths(ctx.cwd, resolveSessionTeam(ctx.cwd));
		const hasPaused =
			runtime?.isPaused ||
			(runtime?.hasPausedTasks() ??
				(existsSync(pauseStateFile(teamPaths)) || hasSessionTasksOnDisk(teamPaths, sessionId, ctx)));
		if (ctx.hasUI && hasPaused) {
			notify(ctx, t("This session still has paused work. Say \"continue\" to boss to resume.", "本会话还有暂停的任务。对 boss 说「继续」即可恢复。"), "info");
		}
		const isLiveReload = Boolean(handoff && !handoffTeamStampStale);
		if (runtime && !runtime.isPaused && (!hasPaused || isLiveReload)) {
			const active = runtime;
			queueMicrotask(() => {
				try {
					if (!active.isPaused) active.flushReplayedBoss();
				} catch {
					// A delivery failure stays in the replay queue awaiting the next chance.
				}
			});
		}
		if (ctx.hasUI && loadApproval(teamPaths)?.status === "pending") {
			void reviewPendingHire(ensureRuntime(ctx), ctx).catch((error) => {
				notify(ctx, t(`Failed to open hire approval: ${(error as Error).message}`, `打开雇佣审批失败：${(error as Error).message}`), "error");
			});
		}
	});

	// The boss has every permission (the user is the only authority), but "acting personally" must be split into two cases:
	// - draft period (no user confirmation yet) → **hard-block file writes**: modifying the repository before the plan is approved skips "investigate before planning";
	//   but investigation itself goes through bash (git log / rg / pnpm typecheck), and those read-only commands must be let through;
	// - plan confirmed → the boss may execute the steps personally, which is normal division of labour.
	// The third case where nobody has permission: cancelled (the user cancelled) also blocks writes.
	pi.on("tool_call", async (event, ctx) => {
		if (ctx) rebindStaleRuntime?.(ctx);
		if (!ui?.inMode) return;
		// Leave no loophole with `as`: if pi ever renames `input`, this will simply fail to compile (the audit caught this once).
		const record: ToolCallRecord = event;
		const name = record.toolName ?? "";
		const bashBlocked = bossBashGuard(record);
		if (bashBlocked) return bashBlocked;
		// First team build on an empty roster: a strict allowlist hard-blocks file writes and every non-allowlisted third-party/MCP tool, while read-only shell runs inside a sandbox;
		// the verdict logic lives in `draftToolGate()` (exported for unit tests, so the hook itself is not left untested).
		const blocked = runtime?.blockedFromEditing();
		if (blocked) {
			// A sandbox is only meaningful for bash and bg_task (`bwrap … -- sh -c`): powershell runs on Windows,
			// which has neither bwrap nor a posix shell, so only the allowlist tier applies there.
			const gate = draftToolGate(record, {
				blocked,
				cwd: runtime?.cwd,
				shellGate: (command) => runtime?.shellGate(command, (name === "bash" || name === "bg_task") && runtime.sandboxed) ?? { allow: false },
			});
			if (gate) return gate;
			return undefined;
		}
		if (runtime && (name === "write" || name === "edit")) {
			const activeRuntime = runtime;
			const activeWorktrees = activeRuntime.worktreeList().filter((wt) => !isScratchWorktree(wt) && !isSnapshotWorktree(wt));
			const wtBlocked = bossActiveWorktreeEditGuard(record, {
				cwd: activeRuntime.cwd,
				activeWorktrees,
				hasRootConflict: () => hasActiveGitMergeConflict(activeRuntime.cwd),
			});
			if (wtBlocked) return wtBlocked;
		}
		if (!SELF_EDIT_TOOLS.has(name)) return undefined;
		const path = toolArgsPath(toolCallArgs(record));
		// Record stray edits that happened without a confirmed plan, for the boss's run state.
		if (runtime?.shouldWarnSelfEdit()) runtime.noteSelfEdit(name, path);
		return undefined;
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (ctx) lastCtx = ctx;
		const staleTeam = Boolean(runtime && staleRuntimeTeam(runtime));
		if (staleTeam && runtime) {
			const staleRuntime = runtime;
			const staleWasInMode = Boolean(ui?.inMode);
			const staleSessionId = event?.reason === "reload" ? ctx?.sessionManager?.getSessionId?.() : undefined;
			// Preserve the minimal handoff across `/reload`; without it session_start cold-starts and silently drops
			// the stale-team warning and in-mode UI even though the team vanished while this session was active.
			if (staleSessionId) {
				reloadState.__piOrdonReload = {
					cwd: staleRuntime.cwd,
					sessionId: staleSessionId,
					teamName: staleRuntime.paths.teamName,
					teamStamp: runtimeBoundStamps.get(staleRuntime) ?? rosterStampRevision(staleRuntime.cwd, staleRuntime.paths.teamName),
					staleTeam: true,
					tasks: [],
					inMode: staleWasInMode,
					plan: { teamName: staleRuntime.paths.teamName, ...(staleRuntime.currentTask ? { task: staleRuntime.currentTask } : {}) },
				};
			}
			// Discard a runtime whose team directory was deleted without flushing buffers, metrics, handoff or warnings back into it.
			const stale = detachRuntime({ quiet: true });
			try {
				await stale?.stopAndWait({ persist: false });
			} catch {
				// The deleted team has nowhere safe to record a cleanup warning; continue shutdown.
			}
			return;
		}
		runtime?.flushPendingBossMetrics();
		// Final settlement before the runtime detaches: catch any assistant usage that never reached message_end
		// (for example an aborted turn or a reload mid-stream) so the last message cannot stay unbilled.
		if (runtime) {
			try {
				const rawBoss = bossSessionUsageCache(ctx?.sessionManager?.getEntries?.(), ctx?.modelRegistry);
				runtime.syncBossUsage(liveSessionId(ctx), rawBoss);
			} catch (error) {
				logRuntimeWarning(runtime.paths, t("Failed to settle Boss usage on session shutdown.", "会话关闭时结算 Boss 用量失败。"), { error });
			}
		}
		const sessionId = event?.reason === "reload" ? ctx?.sessionManager?.getSessionId?.() : undefined;
		const bossTiming = viewFeed.flushBossTiming();
		runtime?.persistBossTiming(bossTiming);
		const bossActive = runtime?.bossActivePlan();
		const bossWaitSnap =
			bossWait !== undefined
				? {
						remainingMs: Math.max(1_000, bossWait.deadline - performance.now()),
						barrier: Boolean(bossWait.barrier),
						...(bossWait.idleTimeoutMs !== undefined ? { idleTimeoutMs: bossWait.idleTimeoutMs } : {}),
						...(bossWait.tasks?.length ? { tasks: [...bossWait.tasks] } : {}),
					}
				: undefined;
		const waitState = runtime && sessionId ? runtime.snapshotReloadWaitState() : undefined;
		const handoff = runtime && sessionId ? {
			cwd: runtime.cwd, sessionId, teamName: runtime.paths.teamName, teamStamp: runtimeBoundStamps.get(runtime) ?? rosterStampRevision(runtime.cwd, runtime.paths.teamName), tasks: runtime.snapshotReloadTasks(), inMode: ui?.inMode === true,
			retryMembers: runtime.snapshotReloadRetryMembers(),
			focus: runtime.focus,
			plan: {
				teamName: runtime.paths.teamName,
				task: runtime.currentTask,
				...(bossActive ? { taskId: bossActive.taskId, bossPlan: bossActive.plan } : {}),
			},
			viewOpen: Boolean(viewController?.isOpen),
			bossTiming,
			// Follow-ups not yet delivered in the buffer: take them out and clear (no flush), and backfill by original entry when the same session is rebuilt,
			// so "the boss's buffer after the gate closes" does not evaporate with the runtime.
			// When Boss is in `wait`, keep Boss's wait barrier out of `bossBuffer` so buffered `mode="all"` receipts do not wake Boss on reload.
			bossBuffer: runtime.takeBossBuffer({ keepBarrier: Boolean(bossWaitSnap) }),
			...(waitState ? { waitState } : {}),
			...(bossWaitSnap ? { bossWait: bossWaitSnap } : {}),
		} : undefined;
		// A non-reload exit (e.g. process shutdown) likewise writes the undelivered boss buffer to this team's directory, so it survives a restart.
		if (runtime && !handoff) {
			runtime.persistBossBuffer();
		}
		const previous = detachRuntime();
		const previousLang = currentLang(previous?.config);
		lastCtx = undefined;
		// Write the handoff to disk before shutting down: `stopAndWait()` rejects when rack does not confirm exit within 4s,
		// and doing it after would lose the whole snapshot (in-flight tasks, paused plans, boss pending buffer) with the reload.
		if (handoff) reloadState.__piOrdonReload = handoff;
		try {
			await previous?.stopAndWait();
		} catch (error) {
			// Same as above: an unconfirmed shutdown only affects process reclamation and must not block session close/reload; but it must not be silent either.
			if (previous) {
				logRuntimeWarning(previous.paths, t("Runtime failed to stop; session close and reload continue.", "运行实例停机失败，会话关闭与 reload 继续。", previousLang), {
					detail: t(`Close reason: ${event?.reason ?? "unknown"}; session: ${sessionId ?? ctx?.sessionManager?.getSessionId?.() ?? "(not recorded)"}`, `关闭原因：${event?.reason ?? "unknown"}；会话：${sessionId ?? ctx?.sessionManager?.getSessionId?.() ?? "(未记录)"}`, previousLang),
					error,
				});
			}
		}
	});

	pi.registerCommand("ordon", {
		// The static description lives in command-help.ts next to the `-h` table so both command lists stay in sync.
		description: ORDON_COMMAND_DESCRIPTION,
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const help = resolveCommandHelp(args, langForHelp(ctx));
			if (help) {
				notify(ctx, help.text, help.level);
				return;
			}
			let runtime: OrdonRuntime;
			let degradedError: Error | undefined;
			try {
				runtime = ensureRuntime(ctx);
			} catch (error) {
				// Recovery lane: only the recovery-class team subcommands survive an unreadable state (corrupt `team.json` or project config).
				// They build an empty-roster runtime that reads neither file, which is the one path that can then delete/clear/switch the broken
				// team. Every other command — and every tool, which calls `ensureRuntime` itself — still rethrows, so writes stay fail-closed.
				if (!isRecoveryTeamCommand(args)) throw error;
				degradedError = error as Error;
				runtime = new OrdonRuntime({
					cwd: ctx.cwd,
					teamName: resolveSessionTeam(ctx.cwd),
					recovery: true,
					// A recovery runtime never runs a turn, so there is nothing to deliver back to the boss.
					deliverToBoss: () => false,
				});
				const notice = t(
					`Team state is unreadable (${degradedError.message}): right now only /ordon team list|use|delete|clear work. Fix or delete the broken team, then retry.`,
					`团队状态无法读取（${degradedError.message}）：当前仅 /ordon team list|use|delete|clear 可用。请修复或删除该团队后重试。`,
				);
				logRuntimeWarning(runtime.paths, notice);
				notify(ctx, notice, "warning");
			}
			// Never bind the session-level `ui` to a short-lived recovery runtime that is stopped in `finally`:
			// otherwise subsequent normal commands (after manual repair or `/ordon team list`) stay stuck on the dead empty-roster runtime.
			const commandUi = degradedError ? createOrdonUi(runtime) : (ui ??= createOrdonUi(runtime));
			try {
				await runOrdonCommand(args, {
					runtime,
					ui: commandUi,
					ctx,
					bossUsageCache: bossSessionUsageCache,
					resetAll,
					reviewPendingHire: () => reviewPendingHire(runtime, ctx),
					onPause: () => {
						const bossActive =
							Boolean(bossWait) ||
							Boolean(bossProviderRetryTimer) ||
							runtime.bossState === "running" ||
							runtime.bossState === "waiting" ||
							(typeof ctx.isIdle === "function" && ctx.isIdle() === false);
						cancelBossWait();
						cancelBossProviderRetry();
						runtime.releaseWaitBarrier("boss", "interrupted", true);
						if (typeof ctx.isIdle === "function" && ctx.isIdle() === false) {
							try {
								ctx.abort?.();
							} catch {
								// Best-effort abort of an active foreground turn.
							}
						}
						runtime.setBossState("idle", { skipTailWake: true });
						runtime.persistBossTiming(viewFeed.onBossSettled(Date.now(), { forceIdle: true }));
						return bossActive || runtime.hasActiveWorkToPause();
					},
					onResume: (info) => {
						cancelBossProviderRetry();
						commandUi.refresh();
						if (runtime.flushFollowUps("boss")) return;
						const shouldWakeBoss =
							info.bossPaused ||
							Boolean(info.bossFault) ||
							info.resumedTasks > 0 ||
							info.resumedMembers.length > 0;
						if (!shouldWakeBoss) return;
						if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
						if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;
						const faultNote = info.bossFault ? ` after boss interruption (${info.bossFault.en})` : "";
						const memberNote =
							info.resumedMembers.length > 0 || info.resumedTasks > 0
								? ` Resumed ${info.resumedMembers.length} member(s) and ${info.resumedTasks} in-flight task(s).`
								: "";
						const capacityFooter = runtime.formatCapacityFooter("boss", { forceFull: true });
						// Model-facing wake-up body: Class A, English only.
						const wakeMsg = `[ordon] Team resumed${faultNote}.${memberNote} Continue from where you left off.${capacityFooter}`;
						markBossWaking();
						pi.sendMessage(
							{ customType: "ordon-resume", content: wakeMsg, display: true },
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					},
					openView: (initialTab) => {
						costController?.close();
						bgController?.close();
						const bossModel = bossModelOf(ctx);
						viewFeed.setBossModel(bossModel.model, bossModel.thinkingLevel);
						return ensureView().open(ctx, initialTab);
					},
					openCost: (tab) => {
						viewController?.close();
						bgController?.close();
						return ensureCost().open(ctx, tab);
					},
					openBg: (initialTaskId) => {
						viewController?.close();
						costController?.close();
						return ensureBg().open(ctx, initialTaskId);
					},
					writePlanEntry: (entry) => writePlanEntry(pi, { ...entry, teamName: entry.teamName ?? resolveSessionTeam(ctx.cwd) }),
					onExternalStateChange: () => live.requestReanchor(sessionKey(ctx)),
					onConfigUpdated: ({ codemodeChanged }) => {
						if (codemodeChanged) {
							const inModeNow = Boolean(commandUi.inMode);
							syncBossTools(inModeNow, inModeNow && runtime.config.codemode !== false);
						}
						// `/ordon settings` can hot-switch `config.language`; keep the feed in sync so closed-view tool summaries follow it too.
						viewFeed.setLanguage(currentLang(runtime.config));
						commandUi.refresh();
					},
					currentTeam: () => resolveSessionTeam(ctx.cwd),
					switchTeam: (teamName, options) => switchTeam(teamName, ctx, options),
					getAvailableSkills: () => collectAvailableSkills(pi.getCommands()),
					onFocusChange: (focus) => {
						if (focus) cancelBossProviderRetry();
					},
				});
			} finally {
				// The recovery runtime is local (never registered as the session runtime): close its pool so a degraded command leaves nothing latched behind.
				if (degradedError) await runtime.stopAndWait().catch(() => {});
			}
		},
	});

	bossToolNames = registerBossTools(
		pi,
		(ctx) => {
			lastCtx ??= ctx;
			return ensureRuntime(ctx);
		},
		(entry) => writePlanEntry(pi, { ...entry, teamName: entry.teamName ?? (runtime?.paths.teamName ?? (lastCtx ? resolveSessionTeam(lastCtx.cwd) : DEFAULT_TEAM)) }),
		(request, ctx) => {
			cancelBossWait();
			const active = ctx ? ensureRuntime(ctx) : runtime;
			const verdict = active?.checkBossWait(request, bossAwaitingReply);
			if (verdict && !verdict.allowed) {
				return { skipped: true, reason: verdict.reason };
			}
			const needsBarrier =
				request.mode === "all" ||
				Boolean(request.events && request.events.length > 0) ||
				Boolean(request.tasks && request.tasks.length > 0) ||
				Boolean(request.bgTasks && request.bgTasks.length > 0);
			if (needsBarrier) {
				const outcome = active?.armWaitBarrier("boss", request);
				if (outcome?.skipped) return { skipped: true };
				bossWait = {
					deadline: performance.now() + request.seconds * 1000,
					barrier: Boolean(outcome?.armed),
					...(request.idleTimeoutMs !== undefined ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
					...(request.tasks?.length ? { tasks: request.tasks } : {}),
					...(request.bgTasks?.length ? { bgTasks: request.bgTasks } : {}),
				};
				viewFeed.onBossWait(Date.now() + request.seconds * 1000);
				// bossState does not switch to "waiting" early inside a tool execution (the turn is not settled yet, and an early switch is easily mistaken for an orphan idle-wait),
				// it is switched to "waiting" uniformly by agent_settled below once the turn has really settled.
				return outcome?.armed && request.mode === "all" && outcome.tracking.length > 0
					? { tracking: outcome.tracking }
					: undefined;
			}
			runtime?.releaseWaitBarrier("boss", "interrupted", true);
			bossWait = {
				deadline: performance.now() + request.seconds * 1000,
				...(request.idleTimeoutMs !== undefined ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
				...(request.tasks?.length ? { tasks: request.tasks } : {}),
				...(request.bgTasks?.length ? { bgTasks: request.bgTasks } : {}),
			};
			viewFeed.onBossWait(Date.now() + request.seconds * 1000);
			return undefined;
		},
		cancelBossWait,
	);
	for (const name of bossToolNames) bossToolNameSet.add(name);

	// After entering ordon mode, the boss control prompt (including permanent org axioms) is injected through Pi 1.6 structured sections; it is removed together with the diff on exit.
	pi.on("before_agent_start", async (event, ctx) => {
		rebindStaleRuntime?.(ctx);
		cancelBossWait();
		cancelBossProviderRetry(false);
		clearBossWakingGuard();
		bossAwaitingReply = false;
		runtime?.setBossState("running");
		const activeInMode = Boolean(ui?.inMode);
		syncBossTools(activeInMode, activeInMode && runtime?.config.codemode !== false);
		if (!activeInMode) return;
		const paths = runtime?.paths ?? ordonPaths(ctx.cwd, resolveSessionTeam(ctx.cwd));
		const extra = buildBossPrompt(paths, {
			directSpanRemindThreshold: runtime?.config.directSpanRemindThreshold,
		});
		return applyBossSystemPrompt(event, extra);
	});

	/**
	 * Hidden state block (modelled on pi-goal-x's one block / one position).
	 *
	 * After first anchoring at the history tail, the block freezes in place and is reused across turns to preserve the GPT/OpenAI prefix cache;
	 * strongly consistent scope (first-build switch/approval/stall warnings) and external `/ordon` commands (`requestReanchor`) re-anchor immediately,
	 * while weakly consistent lazyScope (headcount/board/root-task/pause/closure wrap-up changes caused by the Boss's own tools) re-anchors piggybacked/fallback after explicit compaction, TTL expiry,
	 * history rewrites (`session_compact` / `session_tree`) or reaching 33 turns after the first drift.
	 */
	const live = new LiveContext();
	const sessionKey = (ctx: { sessionManager?: { getSessionId?: () => string } }): string => {
		// With no session id it degrades to a single key: the block is still correct, only re-anchored more often.
		try {
			return ctx.sessionManager?.getSessionId?.() ?? "unidentified";
		} catch {
			return "unidentified";
		}
	};
	pi.on("context_with_system", (event, ctx) => {
		const key = sessionKey(ctx);
		if (!ui?.inMode || !runtime) {
			live.clear();
			bossTrace.onContext(event.messages, false);
			return;
		}
		const baseMessages = overrideSystemPreambleSections(
			compactMalformedToolArgErrors(event.messages as Array<Record<string, unknown>>),
			ROLE_PREAMBLES.boss,
		) as typeof event.messages;
		const fresh = runtime.ordonState() ?? null;
		const messages = live.apply(key, baseMessages, fresh);
		bossTrace.onContext(messages, live.didReanchor(key));
		return { messages };
	});

	/**
	 * When the focus is a member, the user's words go straight to that person and never enter the boss session.
	 *
	 * `{ action: "handled" }` removes this input from pi's default flow — without it, it would also
	 * trigger a boss turn and the user would see "the same sentence answered by two people".
	 */
	pi.on("input", async (event, ctx) => {
		// Receipts and reports come from the extension and go straight to the boss, avoiding triggering recovery or being forwarded to the focused member.
		if (event.source !== "interactive" && event.source !== "rpc") return;
		cancelBossProviderRetry();
		rebindStaleRuntime?.(ctx);
		// README "Talking to a member directly": while a focused member can take work, every sentence (including a bare "continue") is ordinary talk to that member;
		// the natural-language resume trigger belongs to the boss focus, otherwise resume would silently reset the focus and wake an unrelated paused task.
		const focusedMemberOwnsInput =
			event.source === "interactive" &&
			Boolean(ui?.inMode) &&
			Boolean(runtime?.focus) &&
			Boolean(runtime?.canTakeUserInput());
		if (!focusedMemberOwnsInput && (event.text.trim() === "继续" || event.text.trim().toLowerCase() === "continue")) {
			const sessionId = savedSessionId(ctx);
			const teamName = resolveSessionTeam(ctx.cwd);
			const teamPaths = runtime?.paths ?? ordonPaths(ctx.cwd, teamName);
			const plan = readPlanEntry(ctx, teamName);
			const paused =
				runtime?.isPaused ||
				(runtime?.hasPausedTasks() ??
					(existsSync(pauseStateFile(teamPaths)) || hasSessionTasksOnDisk(teamPaths, sessionId, ctx)));
			const bossHasTask = Boolean(plan?.task || plan?.taskId || runtime?.assignedTasksOf("boss").length);
			if (paused || (!ui?.inMode && bossHasTask)) {
				try {
					lastCtx = ctx;
					const active = ensureRuntime(ctx);
					if (!ui?.inMode) restoreSessionPlan(ctx);
					let resumedCount = 0;
					// With only members/tasks awaiting retry, `isPaused` is already false, but a bare "continue" must still go through resumeWork.
					const pausedNow = active.isPaused || active.hasPausedTasks();
					if (pausedNow) {
						const res = await active.resumeWork();
						if (!res.ok) {
							// A failed resume (e.g. the shared pause file could not be removed) must surface the backend reason and swallow the line instead of forwarding "continue" to boss as if work had resumed.
							notify(ctx, pickLang(lang(), { en: res.message, zh: res.messageZh ?? res.message }), "error");
							return { action: "handled" };
						}
						resumedCount = res.resumedTasks || res.resumedMembers.length;
					} else {
						resumedCount = active.resumeTasks();
					}
					ui ??= createOrdonUi(active);
					ui.attach();
					active.focusOn(undefined);
					live.requestReanchor(sessionKey(ctx));
					const note = resumedCount ? `\n\n[ordon] Resumed ${resumedCount} paused work item(s).` : "";
					return { action: "transform", text: `${messageFrom("user", event.text)}${note}` };
				} catch (error) {
					notify(ctx, t(`Failed to resume work: ${(error as Error).message}`, `恢复任务失败：${(error as Error).message}`), "error");
					return { action: "handled" };
				}
			}
		}
		// A focused member only redirects input from the interactive editor.
		if (event.source !== "interactive" || !ui?.inMode) return;
		const focus = runtime?.focus;
		if (!focus) {
			// Pi runs extension commands first, and remaining / input expands skills and prompt templates after this hook.
			if (event.text.startsWith("/")) return;
			viewFeed.pushMessage({
				from: "user",
				fromLabel: t("you", "你"),
				to: "boss",
				toLabel: "boss",
				kind: "user",
				summary: event.text,
			});
			return { action: "transform", text: messageFrom("user", event.text) };
		}
		// When the focused member is no longer available, send this sentence back to the boss.
		if (runtime && !runtime.canTakeUserInput()) {
			void (async () => {
				try {
					await runtime.forwardToBoss(event.text);
					notify(ctx, t("No member can take work right now (wrapping up or not running); this line was forwarded to boss", "当前没有可接活的成员（在收尾或没在跑），这条已转给 boss"), "warning");
				} catch (error) {
					notify(ctx, t(`Failed to forward to boss: ${(error as Error).message}`, `转给 boss 失败：${(error as Error).message}`), "error");
				}
			})();
			return { action: "handled" as const };
		}
		void (async () => {
			try {
				const result = await runtime!.sayFocused(event.text);
				// `ui.notify` renders straight into the terminal (pi wraps it in ThemedText, but the message body is not re-sanitized):
				// a forged codename must not reach it as a live ESC/OSC sequence.
				const who = sanitizeCellText(runtime!.codenameOf(focus));
				notify(ctx, t(`Delivered to ${who} (taskId=${result.taskId}); the report will come back when done`, `已送给 ${who}（taskId=${result.taskId}），完工后报告会回来`), "info");
			} catch (error) {
				notify(ctx, t(`Failed to assign to ${focus}: ${(error as Error).message}`, `派给 ${focus} 失败：${(error as Error).message}`), "error");
			}
		})();
		return { action: "handled" as const };
	});

	// Panel data must be fresh, but no timers may be started at the top level (background resources are forbidden during the extension factory phase).
	pi.on("tool_execution_start", (event) => {
		const rawArgs = event.args ?? (event as { input?: unknown }).input;
		viewFeed.onBossToolStart(event.toolName, rawArgs);
	});
	pi.on("tool_execution_end", (event) => {
		if ((event.toolName === "talk" || event.toolName === "create_wf") && !event.isError) bossAwaitingReply = true;
		viewFeed.onBossToolEnd();
		ui?.refresh();
	});
	pi.on("turn_start", (_event, ctx) => {
		if (ctx) rebindStaleRuntime?.(ctx);
		lastBossAssistantOutcome = undefined;
		bossTrace.onTurnStart(false);
		bossPlanReminder.onTurnStart();
		cancelBossWait();
		cancelBossProviderRetry(false);
		clearBossWakingGuard();
		runtime?.clearBossFault();
		runtime?.releaseWaitBarrier("boss", "interrupted", true);
		runtime?.setBossState("running");
		viewFeed.onBossTurnStart();
		ui?.refresh();
	});
	pi.on("turn_end", async (event, ctx) => {
		if (ctx) rebindStaleRuntime?.(ctx);
		if (event?.outcome === "aborted") return;
		const msg = event?.message as { stopReason?: unknown } | undefined;
		if (msg?.stopReason === "aborted") return;
		if (ui?.inMode) bossPlanReminder.onTurnEnd();
		// Steers arriving concurrently while a boss turn is running are merged into one injection at the turn_end boundary;
		// pi.sendUserMessage runs async input-hook preflight before pushing into agent.steeringQueue, so wait (bounded)
		// until Pi reports a pending message so the immediately following getSteeringMessages() picks up this merged steer.
		if (runtime?.flushSteers("boss")) {
			const checkPending = ctx?.hasPendingMessages;
			if (typeof checkPending === "function") {
				const deadline = Date.now() + 50;
				for (let i = 0; i < 16; i += 1) {
					await new Promise<void>((resolve) => setImmediate(resolve));
					if (checkPending.call(ctx) || Date.now() >= deadline) break;
				}
			} else {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		}
	});
	pi.on("tool_result", (event, ctx) => {
		if (ctx) rebindStaleRuntime?.(ctx);
		const trace = bossTrace.onToolResult(event);
		if (trace) {
			trace.sessionId = ctx?.sessionManager?.getSessionId?.();
			emitBossTrace(ctx, trace);
		}
		// Refresh the skeleton only after the disk write has taken effect; the write has not happened yet during `tool_call`, so it must not be refreshed there.
		// The written path is passed as a hint so plain content edits inside the throttle window skip the full rebuild.
		if (ui?.inMode && !event.isError && (event.toolName === "write" || event.toolName === "edit")) {
			const raw = event as { args?: unknown; input?: unknown };
			runtime?.refreshRepoMap(toolArgsPath((raw.args ?? raw.input) as Record<string, unknown> | undefined));
		}
		if (ui?.inMode && !event.isError && event.toolName === "compress") {
			runtime?.resetFooterDelta("boss");
		}
		if (ui?.inMode && runtime) {
			const activeRuntime = runtime;
			const reminderEvent = {
				toolName: event.toolName,
				parentToolCallId: event.parentToolCallId,
				isError: event.isError,
				content: event.content,
			};
			const reminder =
				bossPlanReminder.maybeBuildReminder(reminderEvent, () => {
					const bossTasks = activeRuntime
						.assignedTasksOf("boss")
						.filter((t) => t.state === "active" || t.state === "queued");
					return selectUnfinishedPlanTask(bossTasks);
				}) ??
				bossPlanReminder.maybeBuildMissingPlanReminder(reminderEvent, () => {
					const bossTasks = activeRuntime
						.assignedTasksOf("boss")
						.filter((t) => t.state === "active" || t.state === "queued");
					const activeRoot = bossTasks.find((t) => t.state === "active") ?? bossTasks[0];
					if (!activeRoot) return undefined;
					const rootId = activeRoot.rootTaskId ?? activeRoot.taskId;
					let subtaskCount = 0;
					for (const rec of activeRuntime.assignedTasks.values()) {
						if (rec.target === "boss" || rec.taskId === activeRoot.taskId) continue;
						if ((rec.rootTaskId ?? rec.parentTaskId) === rootId) subtaskCount += 1;
					}
					return {
						rootTaskId: rootId,
						hasPlan: Boolean(activeRoot.plan && activeRoot.plan.steps.length > 0),
						subtaskCount,
					};
				});
			if (reminder) {
				return {
					content: appendTextToToolResultContent(event.content, reminder),
					...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
				};
			}
		}
		return undefined;
	});
	pi.on("agent_settled", async (event, ctx) => {
		lastCtx = ctx;
		if (ctx) rebindStaleRuntime?.(ctx);
		const settledOutcome = lastBossAssistantOutcome;
		lastBossAssistantOutcome = undefined;
		runtime?.flushPendingBossMetrics();
		bossAwaitingReply = false;
		ui?.refresh();
		const bossTiming = viewFeed.onBossSettled(undefined, event.aborted ? { forceIdle: true } : undefined);
		runtime?.persistBossTiming(bossTiming);
		// Do not live.clear() unconditionally in agent_settled: the state block holds only slow-changing structure, and freezing in place across turns preserves the prefix cache;
		// re-anchor only when scope changes, on a warning reanchor, on compaction or on a session-tree switch.
		clearBossWakingGuard();
		// Handle interruptions / queued input / buffered receipts first, and switch bossState="waiting" only once waiting is really the next state,
		// avoiding setting waiting synchronously and tripping checkWaitStalls() as a false orphan, or leaving a waiting state behind when aborted/pending hits.
		if (event.aborted) {
			cancelBossWait();
			cancelBossProviderRetry();
			runtime?.releaseWaitBarrier("boss", "interrupted", true);
			// User aborted the foreground turn: stay idle rather than letting a due `[Tail-alert]` immediately auto-wake boss.
			runtime?.setBossState("idle", { skipTailWake: true });
			return;
		}
		if (ctx.hasPendingMessages?.()) {
			cancelBossWait();
			cancelBossProviderRetry(false);
			runtime?.releaseWaitBarrier("boss", "interrupted", true);
			// Pi already has a pending message and is starting the next turn immediately: keep bossState="running" so arriving
			// steers merge in steerBatcher instead of bypassing into separate one-at-a-time steers.
			markBossWaking();
			return;
		}
		// Abnormal boss stop (e.g. 402 insufficient_balance, 429 rate limit, network failure, provider 5xx):
		// - Pi's AgentSession already retries 429/5xx/network, so those pause immediately once exhausted;
		// - For auth/quota errors (402/401/403) that Pi does not auto-retry, retry up to 3 times with exponential
		//   backoff (2s -> 4s -> 8s) before auto-pausing the team so transient billing/proxy hiccups self-heal.
		if (settledOutcome?.stopReason === "error" && ui?.inMode && runtime && !runtime.isClosing) {
			const fault = classifyBossFault(settledOutcome.errorMessage);
			const lang = currentLang(runtime.config);
			const faultLabel = formatBossFaultLabel(fault, lang);
			cancelBossWait();
			runtime.releaseWaitBarrier("boss", "interrupted", true);
			runtime.setBossState("idle", { skipTailWake: true });
			runtime.setBossFault(fault);
			ui?.refresh();
			if (
				fault.kind === "auth_quota" &&
				!runtime.isPaused &&
				!runtime.focus &&
				bossProviderRetryAttempt < DEFAULT_PROVIDER_RETRY_DELAYS_MS.length
			) {
				const delayMs = DEFAULT_PROVIDER_RETRY_DELAYS_MS[bossProviderRetryAttempt] ?? 2_000;
				bossProviderRetryAttempt += 1;
				const attemptNow = bossProviderRetryAttempt;
				const maxAttempts = DEFAULT_PROVIDER_RETRY_DELAYS_MS.length;
				const retryNotice = pickLang(lang, {
					en: `Boss hit ${faultLabel}; retrying (${attemptNow}/${maxAttempts}) in ${Math.round(delayMs / 1000)}s...`,
					zh: `boss 遇到 ${faultLabel}，将在 ${Math.round(delayMs / 1000)}s 后自动重试（${attemptNow}/${maxAttempts}）…`,
				});
				viewFeed.pushMessage({
					from: "system",
					to: "boss",
					kind: "system",
					summary: retryNotice,
				});
				notify(ctx, retryNotice, "warning");
				cancelBossProviderRetry(false);
				bossProviderRetryTimer = setTimeout(() => {
					bossProviderRetryTimer = undefined;
					if (!ui?.inMode || !runtime || runtime.isClosing || runtime.isPaused || runtime.focus) return;
					if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
					if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;
					markBossWaking();
					pi.sendMessage(
						{
							customType: "ordon-retry",
							content: "[ordon] Previous API request failed; continue from where you left off.",
							display: false,
						},
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}, delayMs);
				bossProviderRetryTimer.unref();
				return;
			}
			cancelBossProviderRetry();
			if (runtime.hasActiveWorkToPause()) {
				const pauseRes = await runtime.pauseWork(formatBossFaultPauseReason(fault), {
					pauseBoss: true,
					bossFault: fault,
				});
				if (pauseRes.ok) live.requestReanchor(sessionKey(ctx));
				ui?.refresh();
				const notice = pickLang(lang, {
					en: `Boss interrupted (${faultLabel}); team auto-paused. Run /ordon resume to continue.`,
					zh: `boss 异常中断（${faultLabel}），团队已自动暂停。恢复请运行 /ordon resume。`,
				});
				viewFeed.pushMessage({
					from: "system",
					to: "boss",
					kind: "system",
					summary: notice,
				});
				notify(ctx, notice, "warning");
			} else {
				const notice = pickLang(lang, {
					en: `Boss interrupted (${faultLabel}). Send a message or run /ordon resume to continue.`,
					zh: `boss 异常中断（${faultLabel}）。恢复后发消息或运行 /ordon resume 继续。`,
				});
				viewFeed.pushMessage({
					from: "system",
					to: "boss",
					kind: "system",
					summary: notice,
				});
				notify(ctx, notice, "warning");
			}
			return;
		}
		cancelBossProviderRetry();
		if (runtime?.isPaused) {
			cancelBossWait();
			runtime.setBossState("idle", { skipTailWake: true });
			return;
		}
		// Multiple follow-ups staged while the boss is running are merged and delivered in one go when this turn settles (the display format is unchanged).
		// Replay entries brought back by reload are already folded into the same `flushFollowUps`, so there is only one delivery path here.
		if (runtime?.flushFollowUps("boss")) {
			cancelBossWait();
			runtime.releaseWaitBarrier("boss", "interrupted", true);
			// flushFollowUps already triggered deliverToBoss → markBossWaking() which keeps bossState="running" until the new turn starts.
			return;
		}
		runtime?.setBossState(bossWait ? "waiting" : "idle");
		armBossWaitTimers(ctx);
	});

	function armBossWaitTimers(ctx: ExtensionContext): void {
		const wait = bossWait;
		if (!wait || wait.timer) return;
		wait.timer = setTimeout(() => {
			if (bossWait !== wait) return;
			cancelBossWait();
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
			const flushed = runtime?.releaseWaitBarrier("boss", "timeout", true);
			// `parked` means an in-memory batcher owns the released batch and flushes it on the next idle: sending the fallback timeout wake as well would
			// wake the boss twice for one closeout (the reviewer's real chain: park → fallback wake → parked copy steered).
			if (flushed?.delivered || flushed?.parked) return;
			const enSuffix = flushed?.remaining.length ? ` (still in flight: ${flushed.remaining.join(", ")})` : "";
			const uiSuffix = flushed?.remaining.length
				? t(
						` (still in flight: ${flushed.remaining.join(", ")})`,
						`（仍在途：${flushed.remaining.join("、")}）`,
					)
				: "";
			const progress = runtime?.formatActiveProgress("boss") ?? "";
			const capacityFooter = runtime?.formatCapacityFooter("boss", { forceFull: true }) ?? "";
			// The wake-up body goes into the boss context: class A, English only.
			const wakeMsg = progress
				? `[ordon] Wait timeout${enSuffix}. Current in-flight progress:\n${progress}\nSync progress with the user, adjust assignments, or keep waiting as needed.${capacityFooter}`
				: `[ordon] Wait timeout${enSuffix}. Check current progress and continue.${capacityFooter}`;
			viewFeed.pushMessage({
				from: "system",
				to: "boss",
				kind: "system",
				summary: `${t("Wait timeout", "等待到期")}${uiSuffix}`,
			});
			markBossWaking();
			pi.sendMessage(
				{ customType: "ordon-wait", content: wakeMsg, display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}, Math.max(0, wait.deadline - performance.now()));
		wait.timer.unref();
		// Only poll member-task stalls when the wait is not scoped exclusively to `bg_task` IDs (passing `tasks: undefined`
		// to `findIdleStalledTargets` would otherwise scan all unrelated member tasks and prematurely wake a bg-only wait).
		const bgOnlyWait = Boolean(wait.bgTasks?.length && !wait.tasks?.length);
		if (wait.idleTimeoutMs !== undefined && !wait.stallTimer && !bgOnlyWait) {
			const idleMs = wait.idleTimeoutMs;
			const pollMs = Math.min(5_000, Math.max(500, Math.floor(idleMs / 4)));
			wait.stallTimer = setInterval(() => {
				if (bossWait !== wait) return;
				if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
				const stalled = runtime?.findIdleStalledTargets("boss", {
					idleTimeoutMs: idleMs,
					...(wait.tasks?.length ? { tasks: wait.tasks } : {}),
				});
				if (!stalled || stalled.targets.length === 0) return;
				cancelBossWait();
				const flushed = runtime?.releaseWaitBarrier("boss", "interrupted", true);
				// A released barrier batch (delivered or parked) already owns the boss wake: sending the stall card as well would wake the boss twice for one stall.
				if (flushed?.delivered || flushed?.parked) return;
				const capacityFooter = runtime?.formatCapacityFooter("boss", { forceFull: true }) ?? "";
				const wakeMsg = `${stalled.text}${capacityFooter}`;
				viewFeed.pushMessage({
					from: "system",
					to: "boss",
					kind: "system",
					summary: `${t("Stall wakeup", "无活动超时唤醒")} (${stalled.targets.map((s) => s.codename).join(", ")})`,
				});
				markBossWaking();
				pi.sendMessage(
					{ customType: "ordon-wait", content: wakeMsg, display: true },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			}, pollMs);
			wait.stallTimer.unref();
		}
	}
	// After the history is rewritten (compaction / session-tree switch) the old anchor is invalid and is dropped outright.
	pi.on("session_compact", (event, ctx) => {
		if (ctx) rebindStaleRuntime?.(ctx);
		live.clear(sessionKey(ctx));
		bossPlanReminder.onCompacted();
		runtime?.resetFooterDelta("boss");
		const trace = bossTrace.onCompaction(event?.compactionEntry, {
			sessionId: ctx?.sessionManager?.getSessionId?.(),
		});
		if (trace) emitBossTrace(ctx, trace);
	});
	pi.on("session_tree", (event, ctx) => {
		if (ctx) rebindStaleRuntime?.(ctx);
		lastBossAssistantOutcome = undefined;
		cancelBossWait();
		cancelBossProviderRetry();
		runtime?.releaseWaitBarrier("boss", "interrupted", true);
		clearBossWakingGuard();
		live.clear(sessionKey(ctx));
		bossPlanReminder.reset();
		runtime?.resetFooterDelta("boss");
		lastCtx = ctx;
		restoreSessionPlan(ctx);
		const inModeNow = Boolean(ui?.inMode);
		if (inModeNow) {
			syncBossTools(true, runtime?.config.codemode !== false);
		}
		const trace = bossTrace.onBranchSummary(event?.summaryEntry, {
			sessionId: ctx?.sessionManager?.getSessionId?.(),
		});
		if (trace) emitBossTrace(ctx, trace);
	});
	// Feed the boss live stream to the visualisation view (Pi itself renders the foreground boss stream, so avoid redundant panel redraws on every token).
	pi.on("message_update", (event) => {
		if (event.message.role === "assistant") {
			bossTrace.onDelta();
			const delta = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined;
			if ((delta?.type === "text_delta" || delta?.type === "thinking_delta") && typeof delta.delta === "string") {
				viewFeed.onBossTextDelta(delta.delta, undefined, delta.type === "thinking_delta");
			}
		}
	});
	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "assistant") {
			lastCtx = ctx;
			rebindStaleRuntime?.(ctx);
			const msg = event.message as { stopReason?: unknown; errorMessage?: unknown };
			lastBossAssistantOutcome = {
				stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
				errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
			};
			// Pi emits message_end before appendMessage, so add this event's message usage to the cached entries snapshot
			// (reusing bossSessionUsageCache instead of re-summarizing the whole session on every message).
			const entries = ctx.sessionManager?.getEntries?.();
			const raw = bossUsageWithEndedMessage(
				entries,
				event.message,
				ctx.modelRegistry,
				bossSessionUsageCache(entries, ctx.modelRegistry),
			);
			const sid = liveSessionId(ctx);
			runtime?.syncBossUsage(sid, raw);
			const trace = bossTrace.onAssistantMessageEnd(event.message, {
				sessionId: sid,
				thinkingLevel: bossModelOf(ctx).thinkingLevel,
				modelRegistry: ctx.modelRegistry,
			});
			if (trace) emitBossTrace(ctx, trace);
			for (const side of bossTrace.drainNewUsageEntries(ctx?.sessionManager?.getEntries?.(), {
				sessionId: sid,
				modelRegistry: ctx.modelRegistry,
			})) {
				emitBossTrace(ctx, side);
			}
			viewFeed.poke();
			ui?.refresh();
		}
	});
	// When the boss switches model or thinking level, sync it to the runtime; members without their own model config follow automatically.
	pi.on("model_select", (event, ctx) => {
		lastCtx = ctx;
		if (ctx) rebindStaleRuntime?.(ctx);
		const model = `${event.model.provider}/${event.model.id}`;
		const thinkingLevel = bossModelOf(ctx).thinkingLevel;
		runtime?.setDefaultModel({ model, thinkingLevel });
		viewFeed.setBossModel(model, thinkingLevel);
	});
	pi.on("thinking_level_select", (event, ctx) => {
		lastCtx = ctx;
		if (ctx) rebindStaleRuntime?.(ctx);
		const model = bossModelOf(ctx).model;
		runtime?.setDefaultModel({ model, thinkingLevel: event.level });
		viewFeed.setBossModel(model, event.level);
	});
}
