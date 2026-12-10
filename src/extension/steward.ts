import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync } from "node:fs";
import {
	agentFile,
	bossBufferFile,
	bossBufferOwnerFile,
	DEFAULT_TEAM,
	legacyLogFile,
	normalizeTeamName,
	pauseStateFile,
	resolveTeamName,
	stewardPaths,
	type StewardPaths,
	teamExists,
	writeActiveTeam,
} from "../project/paths.js";
import { liveSessionId } from "./session-id.js";
import { appendCrashLog, clearCrashLog, formatErrorDetail, readCrashLogTail } from "../project/crash-log.js";
import { loadConfig } from "../project/config.js";
import { overrideSystemPreambleSections, ROLE_PREAMBLES } from "../rack/member-cwd.js";
import { BOSS_CUSTOM_TEMPLATE, buildBossPrompt, buildTaskStaffingPrompt } from "../prompts/boss.js";
import { describeRequest, loadApproval, type HireRequest } from "../team/approval.js";
import { writeTextAtomicIfAbsent } from "../team/team.js";
import { isThinkingLevel, type BossDelivery, type Role, type StewardLanguage, type ThinkingLevel } from "../team/types.js";
import { hireApprovalDialog, registerDialogGuard } from "../tui/dialog.js";
import { buildCostGoalRows, CostOverlayController, parseCostArgs, renderGoalTreePlain, type CostHostBridge, type CostTab } from "../tui/cost/index.js";
import { StewardViewController, ViewFeed, type SnapshotSource, type TasksTab, type ViewConfig } from "../tui/view/index.js";
import { extractSessionUsage, renderCostReport, type CostReportRow, type TaskMetricRecord } from "../workflow/metrics.js";
import { appendTokenTrace, SessionTraceTracker, type TokenTraceRecord, type TurnTracePayload, tokenTraceLockStats } from "../workflow/token-trace.js";
import { shellJoin } from "../workflow/readonly.js";
import { clipText, redactCommandSecrets } from "../workflow/report.js";
import { messageFrom, StewardRuntime, type PauseResult, type ReloadTask, type ResumeResult } from "../workflow/runtime.js";
import type { QueuedFollowUp } from "../workflow/followup-batch.js";
import { readTasks } from "../workflow/task-journal.js";
import { registerBossTools } from "../tools/boss/index.js";
import {
	handleClearCommand,
	handleDeliveryCommand,
	handleDeptCommand,
	handleRecallCommand,
	handleSettingsCommand,
	handleSwitchCommand,
	handleTeamClearCommand,
	handleTeamCommand,
	handleWorktreeCommand,
	hireUsage,
	parseHireArgs,
	renderRoster,
} from "./commands.js";
import {
	formatAllCommandsHelp,
	formatSubcommandHelp,
	isSubcommandHelpRequest,
	type StewardSubcommand,
} from "./command-help.js";
import { pickLang, type BilingualText } from "../i18n/index.js";
import { readPlanEntry, writePlanEntry, type PlanEntry } from "./plan-entry.js";
import { LiveContext } from "./retention.js";
import { StewardUI } from "../tui/ui.js";

export const VERSION = "0.5.0";

/**
 * 运行期告警落盘：复用全局崩溃日志的 `appendCrashLog`（自带 2 MiB 轮转、短锁互斥与异常隔离，
 * 由 `/steward logs` 查看/清理，`PI_STEWARD_CRASH_LOG` 可改路径或设 `none` 关闭）。
 * 每条带项目目录与团队名，summary/detail/异常栈全部先过 M13 脱敏；
 * 写盘失败只丢本条日志（返回 undefined，不抛），绝不打断恢复、回放与会话关闭。
 */
export function logRuntimeWarning(
	paths: Pick<StewardPaths, "projectRoot" | "teamName">,
	message: string,
	extra: { detail?: string; error?: unknown; path?: string; maxBytes?: number } = {},
): string | undefined {
	// 先脱敏再限长折行：先 clip 会把 URL 凭据截在 `@` 前、把 quoted 值截成裸片段，
	// 脱敏正则再也认不出来，反而把凭据前缀留在日志里。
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

/** `/steward` 的子命令白名单：首词命中才当子命令，否则整串当任务。 */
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
	"recall",
	"plan",
	"worktree",
	"view",
	"logs",
	"team",
	"help",
]);

/** 草案期会改仓库的三类工具（shell 另走沙箱判定）。 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SELF_EDIT_TOOLS = new Set(["write", "edit", "bash", "powershell"]);

/**
 * 空团队首建期严格白名单：仅放行只读调研、Steward 团队控制、`codemode`（内部子调用仍会重进 `tool_call`）
 * 以及上下文管理工具；任何未列明的外部/第三方工具（不论是否以 `mcp__` 命名，如 `apply_patch`、`github_push`）
 * 在首批成员入册前一律拦截。
 */
const FIRST_BATCH_ALLOWED_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"codemode",
	"create_task",
	"update_task",
	"get_task",
	"finish_task",
	"rework_task",
	"plan",
	"hire",
	"fire",
	"dept",
	"talk",
	"wait",
	"pause",
	"resume",
	"board",
	"note",
	"worktree",
	"compress",
	"decompress",
	"search_context",
	"acp_status",
	"acp_cache",
	"acp_read_original_image",
	"acp_rule",
]);

/** `tool_call` 事件里我们用到的最小形状（pi 的输入是 mutable 的，钩子会就地改写命令）。 */
export interface ToolCallRecord {
	toolName?: string;
	/** pi 的 `ToolCallEvent.input`：**可变**，就地改就能改掉这次调用的参数。 */
	input?: Record<string, unknown>;
	/** 老版本/测试桩用的别名，只在 `input` 缺失时兜底。 */
	args?: Record<string, unknown>;
}

/** 草案期门禁的判定输入；抽成参数是为了让单测能打到真钩子的同一段逻辑。 */
export interface DraftGateDeps {
	/** 非空 = 现在处在草案期/取消后，要拦改文件。 */
	blocked?: string;
	/** 这条 shell 命令能不能跑（`runtime.shellGate()`）；undefined 表示没接运行时。 */
	shellGate?: (command: string | undefined) => { allow: boolean; argv?: string[] };
}

/**
 * 空团队首建期的 `tool_call` 门禁：返回 `{ block: true, reason }` 就拦，返回 `undefined` 就放行。
 *
 * 三种结局：
 * - `write` / `edit` → 拦（返回 block，模型看到原因后会先调 `hire` 组建团队）；
 * - `bash` / `powershell` → 交给 `shellGate()`：沙箱可用时把命令改写成沙箱版本（就地改
 *   `record.args.command`）再放行；沙箱不可用时只有白名单命令放行；
 * - 团队已入册（或尚无任务） → 不拦（零散自改由调用方按 `shouldWarnSelfEdit()` 记录）。
 */
export function draftToolGate(record: ToolCallRecord, deps: DraftGateDeps): { block: true; reason: string } | undefined {
	if (!deps.blocked) return undefined;
	const name = record.toolName ?? "";
	if (FIRST_BATCH_ALLOWED_TOOLS.has(name)) return undefined;
	const args = toolCallArgs(record);
	if (SHELL_TOOLS.has(name)) {
		const command = typeof args?.command === "string" ? args.command : undefined;
		const gate = deps.shellGate?.(command) ?? { allow: false };
		if (gate.allow) {
			if (gate.argv && args) {
				// 改写参数：模型写的命令不变，只是套进沙箱里跑（每个 argv 都单独转义，
				// 否则命令里的引号/空格会被外层 shell 再解释一遍）。
				args.command = shellJoin(gate.argv);
			}
			return undefined;
		}
		return { block: true, reason: deps.blocked };
	}
	if (SELF_EDIT_TOOLS.has(name)) {
		return { block: true, reason: deps.blocked };
	}
	return {
		block: true,
		reason: `${deps.blocked}\n\n(Only read-only research and Steward team-control tools are allowed before the first team is hired; calling external tool ${name || "(unknown)"} — directly or via codemode — is blocked. Hire a team first.)`,
	};
}

/**
 * 将 Boss 硬规则与人设注入 Pi 1.6 结构化系统提示词：
 * - 优先写入 `event.systemPromptOptions.sections["steward-boss"]`，避免返回 `{ systemPrompt }`
 *   触发 `forceSystemPrompt` 将全部结构化 section diff 折叠回 `messages[0]`；
 * - 仅在不含 `systemPromptOptions` 的旧宿主/测试桩上回退返回 `{ systemPrompt }`。
 */
export function applyBossSystemPrompt(
	event: { systemPrompt?: string; systemPromptOptions?: { forceSystemPrompt?: string; sections?: Record<string, string> } },
	extra: string,
): { systemPrompt: string } | undefined {
	const options = event.systemPromptOptions;
	if (options && typeof options === "object") {
		// 若前置第三方扩展已返回 `{ systemPrompt }` 置位了 `forceSystemPrompt`，
		// Pi SDK 会完全忽略 `sections`；此时必须将 `<steward-boss>` 追加到 `forceSystemPrompt`，防止 Boss 硬规则被静默吞掉。
		if (options.forceSystemPrompt !== undefined) {
			const next = `${options.forceSystemPrompt}\n\n<steward-boss>\n${extra}\n</steward-boss>`;
			options.forceSystemPrompt = next;
			return { systemPrompt: next };
		}
		if (!options.sections || typeof options.sections !== "object") {
			options.sections = {};
		}
		options.sections["steward-boss"] = extra;
		return undefined;
	}
	return {
		systemPrompt: `${event.systemPrompt ?? ""}\n\n<steward-boss>\n${extra}\n</steward-boss>`,
	};
}

/** `tool_call` 事件里那个可变的参数对象：pi 1.6 起叫 `input`，老桩子可能是 `args`。 */
export function toolCallArgs(record: ToolCallRecord): Record<string, unknown> | undefined {
	return record.input ?? record.args;
}

/**
 * `/steward` 的全部子命令（报告 M12 之后抽出来，便于单测直接调）。
 *
 * 为什么不是写在 handler 里：`attach / delivery / switch` 这三条的毛病
 * （改写标题、只取一个字符、不认代号）都是「解析参数」的问题，必须能直接测。
 * 这里只依赖一个很窄的接口（runtime + ui + ctx），生产与单测共用同一份代码。
 */
export interface StewardCommandDeps {
	runtime: {
		members(): string[];
		lines(): Array<{ name: string; codename: string; role: string; department: string; state: string; currentTool?: string }>;
		costReport(): CostReportRow[];
		syncBossUsage?(
			sessionId: string | undefined,
			sessionStats: { usage: import("../team/types.js").MemberUsage; cost: number } | undefined,
		): { usage: import("../team/types.js").MemberUsage; cost: number } | undefined;
		taskMetrics?(): TaskMetricRecord[];
		tokenTraces?(): TokenTraceRecord[];
		focus: string | undefined;
		focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string };
		config: { bossDelivery: string } & Partial<import("../team/types.js").StewardConfig>;
		paths: { config: string; projectConfig?: string; plan: string; planDraft: string; root: string; teamName?: string };
		updateConfig?(
			patch: import("../project/config.js").ConfigPatch,
			options?: { scope?: import("../project/config.js").ConfigScope; globalConfigPath?: string },
		): {
			config: import("../team/types.js").StewardConfig;
			path: string;
			scope: import("../project/config.js").ConfigScope;
			dirtyMembers: number;
			codemodeChanged: boolean;
		};
		blockedByDraft(): string | undefined;
		hireBlock(): string | undefined;
		getTaskText?(options?: { taskId?: string; section?: "all" | "plan" | "assigned" }): string;
		setTask(task: string | undefined): void;
		hire(
			inputs: Array<{ name: string; codename?: string; role: Role; department?: string }>,
			applicant?: undefined,
			options?: { notifyDirectSpan?: boolean },
		): Promise<{ ok: boolean; message: string }>;
		fire(names: string[]): Promise<{ ok: boolean; message: string }>;
		stopWork(target: string): Promise<{ ok: boolean; message: string }>;
		pauseWork?(reason?: string): Promise<PauseResult>;
		resumeWork?(): Promise<ResumeResult>;
		compactWork?(target: string, instructions?: string): Promise<{ ok: boolean; message: string }>;
		pendingApproval(): HireRequest | undefined;
		// 部门：boss 建部/子部门、调动成员、换部长（部长必须已在岗）。
		createDepartment(
			name: string,
			manager: string,
			options?: { parent?: string; members?: string[] },
		): Promise<{ ok: boolean; message: string }>;
		moveMembers?(department: string, members: string[]): Promise<{ ok: boolean; message: string; moved?: string[] }>;
		appointManager(department: string, manager: string): Promise<{ ok: boolean; message: string }>;
		departmentLines(): Array<{ name: string; parent?: string; depth?: number; manager: string; members: string[]; vacancy: boolean }>;
		// 暂离与召回：解散部门返回归档路径，召回只校验在岗硬上限。
		suspendDepartment(department: string, note?: string): Promise<{ ok: boolean; message: string; archive?: string }>;
		recall(target: string, options?: { department?: boolean }): Promise<{ ok: boolean; message: string }>;
		recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }>;
		directMembers(): string[];
		codenameOf(name: string): string;
		stopAndWait(): Promise<void>;
		// 并行写任务的隔离 checkout（list / show / merge / drop / prune）。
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
		settleAllWorktrees?(options?: { force?: boolean }): Promise<{ ok: boolean; dropped: number; failed: string[]; message: string }>;
		discardAllWorktrees(options?: { force?: boolean }): { ok: boolean; dropped: number; failed: string[]; message: string };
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
		/** TUI/RPC 为 true；print（`-p`）与 JSON 模式为 false，此时 `ui.notify` 是 no-op。 */
		hasUI?: boolean;
		ui: { notify(text: string, level: "info" | "warning" | "error"): void; confirm(title: string, message: string): Promise<boolean> };
		sessionManager?: { getEntries?: () => readonly unknown[]; getSessionFile?: () => string | undefined; getSessionId?: () => string };
		modelRegistry?: import("../rack/model-cost.js").ModelCostRegistry;
	};
	resetAll(): void;
	reviewPendingHire(): Promise<void>;
	/** 暂停工作前取消 boss 侧等待定时器。 */
	onPause?(): void;
	/** 打开终端全屏团队可视化视图（可指定初始进入任务窗口页签，成功打开返回 true）。 */
	openView?(initialTab?: TasksTab): boolean | void;
	/** 打开终端全屏成本分析窗口；非交互环境返回 false 以便回退纯文本报表。 */
	openCost?(tab?: CostTab): boolean;
	/** 把计划状态记录到当前会话分支。 */
	writePlanEntry?(entry: PlanEntry): void;
	/** 用户通过 `/steward` 子命令直接改写外部状态时通知 Boss 下轮立即重锚。 */
	onExternalStateChange?(): void;
	/** `/steward settings` 热更新配置后通知宿主同步前台 Boss 工具集与 UI 状态。 */
	onConfigUpdated?(info: { codemodeChanged: boolean }): void;
	/** 用户经 `/steward <任务>` 或 `/steward start <任务>` 显式下发任务时，排定下轮单次注入团队招募/编制评估指引。 */
	queueTaskStaffing?(): void;
	/** 返回当前会话激活的团队名（默认 `"default"`）。 */
	currentTeam?(): string;
	/** 仅由用户命令触发的热切换团队（对 Boss 完全透明，自动暂停原团队运行中任务并重锚动态状态块）。 */
	switchTeam?(teamName: string, options?: { skipPause?: boolean }): Promise<{ ok: boolean; message: string }>;
}

/**
 * 拆 `/steward` 的一句话。
 *
 * - 首词命中子命令 → `{ sub, restText }`
 * - 否则整串当任务（`{ sub: "", task }`）
 */
export function parseStewardCommand(raw: string): { sub: string; rest: string[]; restText: string; task: string } {
	const text = raw.trim();
	const [first = "", ...rest] = text.split(/\s+/);
	if (first === "-h" || first === "--help") {
		return { sub: "help", rest, restText: rest.join(" ").trim(), task: text };
	}
	const sub = SUBCOMMANDS.has(first as StewardSubcommand) ? first : "";
	return { sub, rest, restText: rest.join(" ").trim(), task: text };
}

/** 当前语种：与 `commands.ts` 的 `langOf` 同口径，未配置即英文（`language ?? "en"`）。 */
export function currentLang(config: { language?: StewardLanguage } | undefined): StewardLanguage {
	return config?.language === "zh" ? "zh" : "en";
}

/** 若整条 `/steward` 输入是在请求 `-h` / `--help` / `help`，返回应展示的帮助文本与级别。 */
export function resolveCommandHelp(
	raw: string,
	lang: StewardLanguage = "en",
): { text: string; level: "info" | "warning" } | undefined {
	const [first = ""] = raw.trim().split(/\s+/);
	const { sub, rest } = parseStewardCommand(raw);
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

/** 视图无法打开时的统一文案：由三个真实调用口按各自边界决定是否/如何提示。 */
const VIEW_UNAVAILABLE_MESSAGE: BilingualText = {
	en: "The visual view needs an interactive terminal (drop -p)",
	zh: "可视化视图需要交互终端（去掉 -p）",
};

/**
 * 报表类命令（`plan` / `cost`）的统一出口：TUI/RPC 走 `ui.notify`（RPC 会转成 JSON 协议通知）；
 * print（`-p`）与 JSON 模式 `hasUI === false`、`notify` 是 no-op，报表正文必须显式写 stderr。
 * Pi 在非交互模式已把扩展 stdout 重定向到 stderr（`core/output-guard.ts` 的 takeOverStdout），
 * 这里显式用 stderr 而不是 stdout：即使宿主没接管也绝不污染 JSON 事件流（stdout 只归宿主/机器读流）。
 */
function notifyReport(
	ctx: StewardCommandDeps["ctx"],
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	ctx.ui.notify(text, level);
	if (ctx.hasUI === false) process.stderr.write(`${text}\n`);
}

/**
 * 语言透传垫片：界面部在 `src/tui/**` 的新签名（`renderGoalTreePlain` / `hireApprovalDialog` 的 `language?`
 * 参数与 `ViewConfig.language`）尚未合入本部门分支，这里先按可选参扩展接线，合流后收口。
 */
const renderGoalTreePlainWithLang = renderGoalTreePlain as unknown as (
	rows: Parameters<typeof renderGoalTreePlain>[0],
	language?: StewardLanguage,
) => ReturnType<typeof renderGoalTreePlain>;
const hireApprovalDialogWithLang = hireApprovalDialog as unknown as (
	ctx: Parameters<typeof hireApprovalDialog>[0],
	request: Parameters<typeof hireApprovalDialog>[1],
	signal: Parameters<typeof hireApprovalDialog>[2],
	language?: StewardLanguage,
) => ReturnType<typeof hireApprovalDialog>;

export async function runStewardCommand(args: string, deps: StewardCommandDeps): Promise<void> {
	const { runtime, ui, ctx } = deps;
	const lang = currentLang(runtime.config);
	const t = (en: string, zh: string): string => pickLang(lang, { en, zh });
	const help = resolveCommandHelp(args, lang);
	if (help) {
		ctx.ui.notify(help.text, help.level);
		return;
	}
	const { sub, rest, restText, task } = parseStewardCommand(args);
	switch (sub) {
		case "attach": {
			// 报告 M12：attach 是「挂上已有的界面」，不该顺手把任务标题清掉
			// （以前它先 setTask(undefined)，attach 一下标题就没了）。
			ui.attach();
			ctx.ui.notify(
				t(
					`steward: ${runtime.members().length} member(s) online; your input goes straight to boss`,
					`steward: ${runtime.members().length} 名成员在线；输入直接给 boss`,
				),
				"info",
			);
			return;
		}
		case "": {
			if (!task.trim()) {
				// 不带任务的 /steward 清空当前任务，attach 则保留。
				runtime.setTask(undefined);
				deps.writePlanEntry?.({ task: undefined });
				ui.attach();
				ctx.ui.notify(
					t(
						`steward: ${runtime.members().length} member(s) online; usage /steward <task>`,
						`steward: ${runtime.members().length} 名成员在线；用法 /steward <任务>`,
					),
					"info",
				);
				return;
			}
			// 整串当任务：进入模式并把这句话交给 boss（焦点先回到 boss，
			// 否则任务会被送进上次 switch 的那个成员）。
			runtime.focusOn(undefined);
			runtime.setTask(task);
			deps.writePlanEntry?.({ task });
			deps.onExternalStateChange?.();
			deps.queueTaskStaffing?.();
			ui.enter(task);
			return;
		}
		case "start": {
			runtime.focusOn(undefined);
			const task = restText || undefined;
			runtime.setTask(task);
			deps.writePlanEntry?.({ task });
			deps.onExternalStateChange?.();
			if (task) deps.queueTaskStaffing?.();
			ui.enter(task);
			return;
		}
		case "init": {
			const teamName = deps.currentTeam?.() ?? runtime.paths.teamName;
			const paths = stewardPaths(ctx.cwd, teamName);
			mkdirSync(paths.agents, { recursive: true });
			const file = agentFile(paths, "boss");
			if (!writeTextAtomicIfAbsent(file, `${BOSS_CUSTOM_TEMPLATE}\n`)) {
				ctx.ui.notify(t(`Already exists: ${file} — not overwritten`, `已存在 ${file}，没有覆盖`), "warning");
				return;
			}
			ctx.ui.notify(t(`Wrote ${file}`, `写入 ${file}`), "info");
			return;
		}
		case "exit": {
			ui.exit();
			return;
		}
		case "status": {
			await deps.reviewPendingHire();
			const pending = runtime.pendingApproval();
			if (pending) ctx.ui.notify(t(`Pending approval: ${describeRequest(pending)}`, `待审批：${describeRequest(pending)}`), "warning");
			const rows = runtime.lines();
			if (rows.length === 0) {
				if (!pending) ctx.ui.notify(t("Team is empty", "团队为空"), "info");
				return;
			}
			ctx.ui.notify(renderRoster(rows, undefined, runtime.departmentLines?.()).join("\n"), "info");
			return;
		}
		case "dept":
			await handleDeptCommand(rest, deps);
			deps.onExternalStateChange?.();
			return;
		case "recall":
			await handleRecallCommand(rest, restText, deps);
			deps.onExternalStateChange?.();
			return;
		case "hire": {
			if (!rest[0]) {
				ctx.ui.notify(hireUsage(lang), "warning");
				return;
			}
			// 参数写错（例如部门名带空格被拆成别人的名字）要在招人之前就拦住：
			// 抛给 runtime.hire 只会得到一句难读的 `invalid member name`，花名册已经脏了。
			// usage 只有 commands.ts 里那一份常量，这里不重复写。
			let inputs: ReturnType<typeof parseHireArgs>;
			try {
				inputs = parseHireArgs(rest);
			} catch (error) {
				ctx.ui.notify(`${(error as Error).message}\n${hireUsage(lang)}`, "warning");
				return;
			}
			const result = await runtime.hire(inputs, undefined, { notifyDirectSpan: false });
			if (result.ok) deps.onExternalStateChange?.();
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
			return;
		}
		case "delivery": {
			// 让用户能当场切换「回执是插进当前回合还是排队」。写进 config.json，重启也有效。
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
		case "plan": {
			const wantPlain = restText === "--plain" || restText === "plain";
			const opened = wantPlain ? undefined : deps.openView?.("plans");
			if (opened === true) {
				return;
			}
			// 保留原有提示边界：视图拒绝时只在有通知能力处补一条 warning，print 仍只落计划正文。
			if (opened === false) ctx.ui.notify(pickLang(lang, VIEW_UNAVAILABLE_MESSAGE), "warning");
			const text = runtime.getTaskText?.({ section: "plan" }) ?? t("No active execution plan.", "当前没有活跃的执行计划。");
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
			const rawBoss = extractSessionUsage(ctx.sessionManager?.getEntries?.(), ctx.modelRegistry);
			const sid = liveSessionId(ctx);
			const boss = runtime.syncBossUsage ? runtime.syncBossUsage(sid, rawBoss) : rawBoss;
			const metrics = runtime.taskMetrics?.() ?? [];
			const tasks = runtime.inFlightTasks?.() ?? [];
			const taskHistory = runtime.taskHistory?.() ?? [];
			if (parsed.tab === "goals") {
				const { rows: goalRows } = buildCostGoalRows({ metrics, tasks, taskHistory });
				const goalLines = renderGoalTreePlainWithLang(goalRows, runtime.config.language ?? "en");
				notifyReport(
					ctx,
					goalLines.length > 0
						? goalLines.join("\n")
						: t("No task records to aggregate under goals yet.", "暂无可按目标树统计的任务记录"),
					"info",
				);
				return;
			}
			const lines = renderCostReport({ boss, members: rows, metrics, detail: parsed.detail });
			if (parsed.detail) {
				const { rows: goalRows } = buildCostGoalRows({ metrics, tasks, taskHistory });
				const goalLines = renderGoalTreePlainWithLang(goalRows, runtime.config.language ?? "en");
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
				ctx.ui.notify(
					cleared ? t(`Crash log cleared: ${cleared}`, `已清空崩溃日志：${cleared}`) : t("No crash log to clear", "当前没有崩溃日志可清空"),
					"info",
				);
				return;
			}
			const parsedLines = rest[0] ? Number.parseInt(rest[0], 10) : 60;
			const maxLines = Number.isFinite(parsedLines) && parsedLines > 0 ? Math.min(parsedLines, 500) : 60;
			const tail = readCrashLogTail(maxLines);
			if (!tail.path) {
				ctx.ui.notify(
					t("Global crash log disabled (PI_STEWARD_CRASH_LOG=none)", "全局崩溃日志已禁用（PI_STEWARD_CRASH_LOG=none）"),
					"warning",
				);
				return;
			}
			if (!tail.text) {
				ctx.ui.notify(t(`No crash log yet (path: ${tail.path})`, `暂无崩溃日志（路径：${tail.path}）`), "info");
				return;
			}
			ctx.ui.notify(
				t(
					`Crash log (${tail.path}, last ${maxLines} line(s)):\n${tail.text}`,
					`崩溃日志（${tail.path}，最近 ${maxLines} 行）：\n${tail.text}`,
				),
				"info",
			);
			return;
		}
		case "pause": {
			if (!runtime.pauseWork) {
				ctx.ui.notify(t("Current runtime does not support pause", "当前运行时不支持 pause"), "error");
				return;
			}
			deps.onPause?.();
			const result = await runtime.pauseWork(restText || undefined);
			if (result.ok) deps.onExternalStateChange?.();
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
			return;
		}
		case "resume": {
			if (!runtime.resumeWork) {
				ctx.ui.notify(t("Current runtime does not support resume", "当前运行时不支持 resume"), "error");
				return;
			}
			const result = await runtime.resumeWork();
			if (result.ok) deps.onExternalStateChange?.();
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
			return;
		}
		case "stop": {
			if (!restText) {
				ctx.ui.notify(t("Usage: /steward stop <name|codename|all>", "用法：/steward stop <成员名|代号|all>"), "warning");
				return;
			}
			const result = await runtime.stopWork(restText);
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
			return;
		}
		case "compact": {
			const target = rest[0]?.trim();
			if (!target) {
				ctx.ui.notify(
					t(
						"Usage: /steward compact <name|codename|all> [compaction instructions]",
						"用法：/steward compact <成员名|代号|all> [压缩说明]",
					),
					"warning",
				);
				return;
			}
			if (!runtime.compactWork) {
				ctx.ui.notify(t("Current runtime does not support compact", "当前运行时不支持 compact"), "error");
				return;
			}
			const instructions = rest.slice(1).join(" ").trim() || undefined;
			const result = await runtime.compactWork(target, instructions);
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
			return;
		}
		case "fire": {
			// 未知开关不能静默丢弃：`fire --force` 会让人以为「强制离职」已生效，实际只做了普通暂离。
			const flags = rest.filter((tok) => tok.startsWith("--"));
			if (flags.length > 0) {
				ctx.ui.notify(
					t(
						`fire does not accept flags ${flags.join(" ")}; no member was changed.\nUsage: /steward fire <name> [name ...]`,
						`fire 不支持开关 ${flags.join(" ")}，未改动任何成员。\n用法：/steward fire <name> [name ...]`,
					),
					"warning",
				);
				return;
			}
			if (!rest[0]) {
				ctx.ui.notify(t("Usage: /steward fire <name> [name ...]", "用法：/steward fire <name> [name ...]"), "warning");
				return;
			}
			const result = await runtime.fire(rest);
			if (result.ok) deps.onExternalStateChange?.();
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
			return;
		}
		case "view": {
			if (!deps.openView) {
				notifyReport(ctx, t("The current environment does not support the visual view", "当前环境不支持可视化视图"), "warning");
				return;
			}
			// print/无 UI 宿主的 notify 是 no-op，失败回执必须走 notifyReport 落 stderr；成功则不多提示。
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
	__piStewardReload?: {
		cwd: string;
		sessionId: string;
		teamName?: string;
		tasks: ReloadTask[];
		inMode: boolean;
		focus?: string;
		plan: PlanEntry;
		viewOpen?: boolean;
		bossTiming?: { totalActiveMs: number; lastEventAt: number; priorRunMs: number };
		/** 关闸时还没投出的 boss follow-up 原始条目。 */
		bossBuffer?: QueuedFollowUp[];
	};
};

const inRackState = globalThis as typeof globalThis & { __piStewardInRack?: boolean };

export default function (pi: ExtensionAPI) {
	// rack 子进程加载用户全局扩展时跳过 pi-steward 自身，防止递归嵌套加载。
	if (inRackState.__piStewardInRack === true || process.env.PI_STEWARD_IN_RACK === "1") return;
	let runtime: StewardRuntime | undefined;
	let runtimeSessionId: string | undefined;
	/** 当前会话绑定的团队名（支持同项目多终端各自跑不同团队，仅由用户命令切换）。 */
	let activeTeamName: string | undefined;
	let activeTeamCwd: string | undefined;
	let ui: StewardUI | undefined;
	let lastCtx: ExtensionContext | undefined;

	/**
	 * 当前语种：跟随 `runtime.config.language`（未配置/未初始化时按 `"en"`）。
	 * A 类（模型可见文案）一律英文单语、不走这里；B 类（人类可见）经 `t()` 取 `{en, zh}`。
	 */
	const lang = (): StewardLanguage => currentLang(runtime?.config);
	const t = (en: string, zh: string): string => pickLang(lang(), { en, zh });
	/**
	 * 命令 handler 的语种：`/steward -h` 在 runtime 建立前就要回帮助，
	 * 故有 runtime 时直取 `runtime.config`，否则读盘取语种，读不到按 `en` 兜底。
	 */
	const langForHelp = (helpCtx: ExtensionContext): StewardLanguage => {
		if (runtime) return currentLang(runtime.config);
		try {
			return currentLang(loadConfig(stewardPaths(helpCtx.cwd, resolveSessionTeam(helpCtx.cwd))));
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
	let bossWait: { deadline: number; barrier?: boolean; timer?: ReturnType<typeof setTimeout> } | undefined;
	/** boss 本轮是否发出了尚未收回的 talk（允许同轮紧接 wait，避免成员尚未上报 agent_start 的竞态）。 */
	let bossAwaitingReply = false;
	/** 用户刚通过 `/steward <任务>` 或 `/steward start <任务>` 下发任务，待下轮 `before_agent_start` 单次注入建制指引。 */
	let pendingTaskStaffing = false;
	let activatedBossCodemode = false;
	const viewFeed = new ViewFeed();
	let viewController: StewardViewController | undefined;
	let unregisterDialogGuard: (() => void) | undefined;
	let costController: CostOverlayController | undefined;
	let unregisterCostDialogGuard: (() => void) | undefined;
	const bossTrace = new SessionTraceTracker();
	let bossTraceSessionKey: string | undefined;
	/** 追踪锁超预算丢弃的告警节流：累计计数变化时才提示，且最多 30s 一次，避免刷屏。 */
	let seenTraceAppendTimeouts = 0;
	let lastTraceTimeoutNoticeAt = 0;

	const emitBossTrace = (ctx: ExtensionContext | undefined, payload: TurnTracePayload): void => {
		if (!ui?.inMode && !runtime) return;
		const paths = runtime?.paths ?? (ctx?.cwd ? stewardPaths(ctx.cwd, resolveSessionTeam(ctx.cwd)) : undefined);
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
		// 锁被长时间占用导致本次记录被丢弃：计数已累计在 tokenTraceLockStats()，这里再加节流告警，
		// 让「追踪静默缺记录」在宿主界面可见，而不是只在 cost 视图里少一行。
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
		bossWait = undefined;
	};

	const snapshotSourceOf = (rt: StewardRuntime): SnapshotSource => ({
		cwd: rt.cwd,
		get team() {
			return rt.team;
		},
		get currentTask() {
			return rt.currentTask;
		},
		bossActivePlan: () => rt.bossActivePlan(),
		pendingApproval: () => rt.pendingApproval(),
		statuses: () => new Map(rt.tracker.all().map((st) => [st.name, st])),
		handoverCounts: () => new Map(rt.handoverBacklog().map((entry) => [entry.department, entry.count])),
		recalls: () => rt.recalls(),
		worktreeBranches: () => new Map(rt.worktreeList().map((rec) => [rec.taskId, rec.branch])),
		pendingTasks: () => rt.pendingTaskSummaries(),
		inFlightTasks: (worktreeBranches) => rt.inFlightTasks(worktreeBranches),
		taskHistory: () => rt.taskHistory(),
		waitingTargets: () => rt.waitingTargetsMap(),
		resolveMemberModel: (member) => rt.resolvedModelOf(member),
		reload: () => {
			rt.reload();
		},
	});

	const resolveBossUsage = (ctxOverride?: ExtensionContext) => {
		const target = ctxOverride ?? lastCtx;
		const raw = extractSessionUsage(target?.sessionManager?.getEntries?.(), target?.modelRegistry);
		// 缺 ID 时只回退展示：拿上一次的 runtimeSessionId 冒充当前会话，会把别的会话的用量记到它名下。
		const sid = liveSessionId(target);
		return runtime ? runtime.syncBossUsage(sid, raw) : raw;
	};

	const ensureView = (): StewardViewController => {
		if (!viewController) {
			viewController = new StewardViewController(viewFeed, {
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
			// `CostHostBridge.getLanguage?()` 的可选签名正由界面部在 `src/tui/cost/controller.ts:21-26` 补齐，
			// 本分支基线尚未含该字段：先用交类型承接接线，控制器侧落地后无需返工，缺省仍由它 "en" 兜底。
			const bridge: CostHostBridge & { getLanguage: () => StewardLanguage } = {
				getCtx: () => lastCtx,
				getSnapshotInput: () => {
					const synced = resolveBossUsage();
					return {
						...(synced ? { boss: synced } : {}),
						members: runtime?.costReport() ?? [],
						metrics: runtime?.taskMetrics() ?? [],
						traces: runtime?.tokenTraces() ?? [],
						tasks: runtime?.inFlightTasks() ?? [],
						taskHistory: runtime?.taskHistory() ?? [],
					};
				},
				getViewConfig: () =>
					({ ...runtime?.config.view, language: runtime?.config.language ?? "en" }) as ViewConfig,
				getLanguage: () => runtime?.config.language ?? "en",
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

	/** 进入 steward 模式且配置允许时为前台 boss 激活 codemode；退出或关闭时恢复原激活集合。 */
	const syncBossCodemode = (wantActive: boolean): void => {
		try {
			const active = pi.getActiveTools?.();
			if (!Array.isArray(active)) return;
			if (wantActive) {
				const all = pi.getAllTools?.();
				const registered = Array.isArray(all) && all.some((tool) => tool.name === "codemode");
				if (registered && !active.includes("codemode")) {
					pi.setActiveTools?.([...active, "codemode"]);
					activatedBossCodemode = true;
				}
			} else if (activatedBossCodemode) {
				activatedBossCodemode = false;
				if (active.includes("codemode")) {
					pi.setActiveTools?.(active.filter((name) => name !== "codemode"));
				}
			}
		} catch {
			// 测试桩可能未完整实现 getAllTools/setActiveTools。
		}
	};

	const createStewardUi = (active: StewardRuntime): StewardUI =>
		new StewardUI(pi, active, () => lastCtx, (inMode) => {
			syncBossCodemode(inMode && active.config.codemode !== false);
		});

	/** 释放旧实例引用并恢复界面。旧实例停机由调用方在 detach 返回后收尾（含其失败诊断）。 */
	const detachRuntime = (): StewardRuntime | undefined => {
		const previous = runtime;
		const previousSessionId = runtimeSessionId;
		const previousCwd = previous?.cwd;
		cancelBossWait();
		pendingTaskStaffing = false;
		syncBossCodemode(false);
		const previousView = viewController;
		const previousCost = costController;
		const previousUi = ui;
		// 先释放引用再拆界面：界面清理抛错时后续交接绝不能命中旧实例（否则会错绑身份、跳过停机）。
		viewController = undefined;
		costController = undefined;
		ui = undefined;
		runtime = undefined;
		runtimeSessionId = undefined;
		unregisterDialogGuard?.();
		unregisterDialogGuard = undefined;
		unregisterCostDialogGuard?.();
		unregisterCostDialogGuard = undefined;
		// 本函数只做两步：释放引用、拆界面。界面拆除失败只影响显示，留一条独立诊断后照常返回
		// previous；停机由调用方接着做（成功与否由调用方的诊断决定），绝不能在这里预告。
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
			previousUi?.exit();
		} catch (error) {
			uiFailures.push(error);
		}
		if (uiFailures.length > 0 && previous) {
			logRuntimeWarning(
				previous.paths,
				t(
					"Failed to clean up the old runtime's UI; the old instance reference is released.",
					"旧运行实例界面清理失败，已释放旧实例引用。",
				),
				{
					detail: t(
						`Old session: ${previousSessionId ?? "(not recorded)"}; old cwd: ${previousCwd ?? "(not recorded)"}`,
						`旧会话：${previousSessionId ?? "(未记录)"}；旧目录：${previousCwd ?? "(未记录)"}`,
					),
					error: uiFailures[0],
				},
			);
		}
		return previous;
	};
	const resetAll = (): void => {
		detachRuntime()?.stop();
		viewFeed.clearHistory();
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
			// 测试桩可能未提供 getThinkingLevel。
		}
		return {
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		};
	};

	const ensureRuntime = (ctx: ExtensionContext): StewardRuntime => {
		if (!runtime) {
			const teamName = resolveSessionTeam(ctx.cwd);
			runtimeSessionId = savedSessionId(ctx);
			// 构造期就可能发告警（账本读坏等）：路径必须提前备好，不能等 runtime 赋值。
			const warnPaths = stewardPaths(ctx.cwd, teamName);
			runtime = new StewardRuntime({
				cwd: ctx.cwd,
				teamName,
				sessionId: runtimeSessionId,
				defaultModel: bossModelOf(ctx),
				requestHireApproval: (request, signal) =>
					hireApprovalDialogWithLang(lastCtx ?? ctx, request, signal, runtime?.config.language ?? "en"),
				deliverToBoss: (text, delivery: BossDelivery = "auto") => {
					// 以 role:"user" 落进 boss 会话，而不是自造一条 custom 消息——boss 下一轮就能接着干活。
					// sendUserMessage 是同步投递；会话已换掉时它自己会抛，这里兜住异常即可。
					try {
						// steer = 立即插进当前回合；queue/auto 默认等本轮结束再给（紧急情况由运行时切 steer）。
						pi.sendUserMessage(text, { deliverAs: delivery === "steer" ? "steer" : "followUp" });
					} catch {
						// 没有收件人（会话已关闭/切换）：不假装投出——运行时据此把这条退回缓冲，等下次能投时再试。
						return false;
					}
					return true;
				},
				onChange: () => {
					ui?.refresh();
					viewFeed.poke();
				},
				onViz: (event) => {
					viewFeed.ingestVizEvent(event, (id) => runtime?.codenameOf(id) ?? id);
				},
				onWarning: (message) => {
					logRuntimeWarning(warnPaths, message);
					if (lastCtx?.hasUI) lastCtx.ui.notify(message, "warning");
				},
				getBossSessionEntries: () => (lastCtx ?? ctx).sessionManager?.getEntries?.() ?? [],
				getBossSessionFile: () => (lastCtx ?? ctx).sessionManager?.getSessionFile?.(),
			});
			viewFeed.attachTimeline(runtime.paths.timeline, legacyLogFile(runtime.paths, "timeline.jsonl"));
			viewFeed.hydrateBossFromEntries(ctx.sessionManager?.getEntries?.());
			viewFeed.hydrateBossTiming(runtime.bossTiming());
			runtime.start();
			// 全局配置读失败时继续启动，记录一次降级告警。
			const configNotice = runtime.configNotice;
			if (configNotice) {
				const notice = t(
					`Failed to read global config ${configNotice.path} (${configNotice.message}); global config ignored, started with project config. Fix the file or set PI_STEWARD_GLOBAL_CONFIG=none to silence this notice.`,
					`全局配置 ${configNotice.path} 读取失败（${configNotice.message}），本次已忽略全局配置、按项目配置启动；修好该文件或设 PI_STEWARD_GLOBAL_CONFIG=none 可消除此提示。`,
				);
				logRuntimeWarning(runtime.paths, notice);
				if (ctx.hasUI) ctx.ui.notify(notice, "warning");
			}
		}
		return runtime;
	};

	const switchTeam = async (
		targetTeam: string,
		ctx: ExtensionContext,
		options?: { skipPause?: boolean },
	): Promise<{ ok: boolean; message: string }> => {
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
					`Team "${normalized}" does not exist; create it first with /steward team create ${normalized}`,
					`团队「${normalized}」不存在，可先用 /steward team create ${normalized} 创建`,
				),
			};
		}
		const prevTeam = resolveSessionTeam(ctx.cwd);
		if (prevTeam === normalized) {
			return {
				ok: true,
				message: t(
					`Already on team "${normalized}" (log dir: ${stewardPaths(ctx.cwd, normalized).logs})`,
					`当前已在团队「${normalized}」（日志目录：${stewardPaths(ctx.cwd, normalized).logs}）`,
				),
			};
		}
		const wasInMode = Boolean(ui?.inMode);
		let pausedNote = "";
		if (!options?.skipPause && runtime) {
			cancelBossWait();
			try {
				const paused = await runtime.pauseWork(t(`Auto-paused by team switch (${prevTeam} -> ${normalized})`, `切换团队（${prevTeam} -> ${normalized}）自动暂停`));
				if (paused.ok && (paused.pausedTasks > 0 || paused.pausedMembers.length > 0)) {
					pausedNote = t(
						`; auto-paused ${paused.pausedTasks} task(s) of previous team "${prevTeam}" (${paused.pausedMembers.length} working member(s)); /steward resume restores them after switching back`,
						`；已自动暂停原团队「${prevTeam}」的 ${paused.pausedTasks} 项任务（${paused.pausedMembers.length} 名工作成员），切回后可 /steward resume 恢复`,
					);
				}
			} catch {
				// 暂停异常不阻断切团队，下面停机兜底收尾。
			}
		}
		const bossTiming = viewFeed.flushBossTiming();
		runtime?.persistBossTiming(bossTiming);
		// 切换团队前持久化尚未投出的 boss 缓冲回执，切回原团队时自动恢复重放。
		runtime?.persistBossBuffer();
		const previous = detachRuntime();
		try {
			await previous?.stopAndWait();
		} catch (error) {
			// 停机超时不阻断切团队，但要留一条带上下文的告警，便于事后定位卡在哪个旧实例。
			if (previous) {
				logRuntimeWarning(
					previous.paths,
					t(`Old runtime failed to stop; switching to team "${normalized}" continues.`, `旧运行实例停机失败，已继续切换团队「${normalized}」。`),
					{
						detail: t(
							`Team before switch: ${prevTeam}; target team: ${normalized}`,
							`切换前团队：${prevTeam}；目标团队：${normalized}`,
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
			ui = createStewardUi(nextRuntime);
			ui.attach();
		}
		queueMicrotask(() => {
			try {
				nextRuntime.flushReplayedBoss();
			} catch {
				// 切队后投递失败留在重放队列等待下次机会。
			}
		});
		const resumeHint = nextRuntime.isPaused || nextRuntime.hasPausedTasks()
			? t("; this team has paused work; run /steward resume to continue", "；该团队有待恢复任务，可 /steward resume 继续")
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

	const reviewPendingHire = async (activeRuntime: StewardRuntime, ctx: ExtensionContext): Promise<void> => {
		const result = await activeRuntime.reviewHireApproval();
		if (!result) return;
		ctx.ui.notify(result.message, result.ok ? "info" : "warning");
		if (activeRuntime === runtime && ui?.inMode && Object.keys(activeRuntime.team.members).length > 0) {
			activeRuntime.announceToBoss(messageFrom("steward", `[Hire approval] ${result.message}`));
		}
	};

	const restoreSessionPlan = (ctx: ExtensionContext): void => {
		const teamName = resolveSessionTeam(ctx.cwd);
		const restored = readPlanEntry(ctx, teamName);
		if (restored) {
			ensureRuntime(ctx).restoreBossBranchPlan(restored);
		}
	};

	pi.on("session_start", async (event, ctx) => {
		const sessionId = savedSessionId(ctx);
		const traceSessKey = ctx.sessionManager?.getSessionId?.() ?? ctx.cwd;
		if (event?.reason !== "reload" && bossTraceSessionKey !== traceSessKey) {
			bossTrace.reset();
		}
		bossTraceSessionKey = traceSessKey;
		bossTrace.seedSeenUsageEntries(ctx.sessionManager?.getEntries?.());
		if (runtime && (runtime.cwd !== ctx.cwd || runtimeSessionId !== sessionId)) {
			// 摘实例会把 runtimeSessionId/cwd 清空：上下文与旧实例都必须先快照。
			// detachRuntime 已把界面清理异常收口成独立诊断（不再外抛）；这里 catch 的是旧实例
			// `stopAndWait()` 拒绝（rack 未确认退出），两类失败各自留报告、互不吞并。
			const staleSessionId = runtimeSessionId;
			const staleCwd = runtime.cwd;
			const stale = runtime;
			try {
				detachRuntime();
				await stale?.stopAndWait();
			} catch (error) {
				// 摘离界面已由 detachRuntime 单独收口；这里只剩停机未确认退出。
				if (stale) {
					logRuntimeWarning(stale.paths, t("Failed to clean up the old runtime on session/cwd switch; handoff continues.", "切换会话或目录时清理旧运行实例失败，已继续会话交接。"), {
						detail: t(`Old session: ${staleSessionId ?? "(not recorded)"}; new session: ${sessionId ?? "(not recorded)"}; old cwd: ${staleCwd ?? "(not recorded)"}`, `旧会话：${staleSessionId ?? "(未记录)"}；新会话：${sessionId ?? "(未记录)"}；旧目录：${staleCwd ?? "(未记录)"}`),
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
		// 命中判定必须排在摘走之前：不匹配的前台（另一会话 / 另一 cwd）只要 `session_start` 就会把整包
		// handoff 喝掉，原会话回来时已无东西可拿（在途任务快照与 boss 待投缓冲一起永久丢失）。
		// 所以错配一律**原样保留**，等真正的主人回来；只有「同 cwd + 同 sessionId」这一种命中才消费。
		//
		// 为什么不会双投：`const handoff` → 判定 → `delete` → 下面整段回灌之间没有任何 `await`（临界区
		// 之外的 `await detachRuntime()` 在上方已结算），而 JS 是单线程的，第二个 start 恢复执行时读到的
		// 必然是 `undefined`，落进 else 分支。这里刻意不用 `withStateLock`（`src/project/lock.ts:41`）：它是
		// 跨进程文件锁，包在中间反而引入新的 await 缝隙，正是要避免的东西。
		const handoff = reloadState.__piStewardReload;
		if (
			event?.reason === "reload" &&
			handoff &&
			handoff.cwd === ctx.cwd &&
			handoff.sessionId === ctx.sessionManager?.getSessionId?.()
		) {
			delete reloadState.__piStewardReload;
			if (handoff.teamName) {
				activeTeamName = handoff.teamName;
				activeTeamCwd = ctx.cwd;
			}
			const active = ensureRuntime(ctx);
			active.restoreBossBranchPlan(handoff.plan);
			if (handoff.inMode) {
				ui = createStewardUi(active);
				if (handoff.focus) active.focusOn(handoff.focus);
				ui.attach();
			}
			// 若 reload 前团队处于显式暂停态（pause-state.json 已恢复），绝不擅自自动续跑任务。
			// 账本损坏时恢复只能降级：告警后继续回灌 boss 缓冲，别让一条坏账本把整轮 reload 打断。
			if (!active.isPaused) {
				try {
					active.resumeTasks(handoff.tasks);
				} catch (error) {
					const notice = t(`Task ledger unreadable; interrupted-work recovery skipped: ${(error as Error).message}`, `任务账本不可读，中断恢复已跳过：${(error as Error).message}`);
					logRuntimeWarning(active.paths, notice);
					if (ctx.hasUI) ctx.ui.notify(notice, "warning");
				}
			}
			// 回灌必须在 resumeTasks 之后：先恢复任务才决定要不要再补回执，否则回执可能在任务真正恢复前就投给 boss。
			active.restoreBossBuffer(handoff.bossBuffer ?? []);
			// reload 之后不会再有任何外部事件来触发结算，重放只能由扩展自己排一次：
			// `queueMicrotask` 排在本轮钩子（含 resumeTasks 的回执写入）之后，不依赖外部再发
			// 消息，也不用 `setTimeout` 那种不确定延迟（后者还会拖住单测进程）。
			queueMicrotask(() => {
				try {
					active.flushReplayedBoss();
				} catch {
					// 会话正被拆掉时投递失败属正常，条目仍在重放队列里等下一次机会。
				}
			});
			if (handoff.bossTiming) {
				viewFeed.hydrateBossTiming(handoff.bossTiming);
			}
			if (handoff.viewOpen && ctx.hasUI) {
				// reload 恢复旧提醒：仍用 notify（不在 print 落 stderr），失败时每次仅一条 warning。
				if (ensureView().open(ctx) === false) ctx.ui.notify(pickLang(lang(), VIEW_UNAVAILABLE_MESSAGE), "warning");
			}
		} else {
			restoreSessionPlan(ctx);
			// 冷重启且没有 PlanEntry 时，若磁盘存在未解除的 pause-state.json 或未投出的 boss-buffer.json，
			// 仍必须初始化 runtime，确保恢复暂停提示、重放缓冲回执以及响应裸「继续」。
			const coldPaths = runtime?.paths ?? stewardPaths(ctx.cwd, resolveSessionTeam(ctx.cwd));
			// 会话归属的停机缓冲（非 reload 退出时按原会话落盘）也要能触发冷启动，否则原会话回来时无人接住。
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
		const bossModel = bossModelOf(ctx);
		runtime?.setDefaultModel(bossModel);
		viewFeed.setBossModel(bossModel.model, bossModel.thinkingLevel);
		const teamPaths = runtime?.paths ?? stewardPaths(ctx.cwd, resolveSessionTeam(ctx.cwd));
		const hasPaused =
			runtime?.isPaused ||
			(runtime?.hasPausedTasks() ??
				(existsSync(pauseStateFile(teamPaths)) ||
					Boolean(sessionId && readTasks(teamPaths).some((task) => task.sessionId === sessionId))));
		if (ctx.hasUI && hasPaused) {
			ctx.ui.notify(t("This session still has paused work. Say \"continue\" to boss to resume.", "本会话还有暂停的任务。对 boss 说「继续」即可恢复。"), "info");
		}
		if (runtime) {
			const active = runtime;
			queueMicrotask(() => {
				try {
					active.flushReplayedBoss();
				} catch {
					// 投递失败留在重放队列等待下次机会。
				}
			});
		}
		if (ctx.hasUI && loadApproval(teamPaths)?.status === "pending") {
			void reviewPendingHire(ensureRuntime(ctx), ctx).catch((error) => {
				ctx.ui.notify(t(`Failed to open hire approval: ${(error as Error).message}`, `打开雇佣审批失败：${(error as Error).message}`), "error");
			});
		}
	});

	// boss 有全部的权限（用户才是唯一权威），但「亲自动手」必须分两种情况：
	// - 草案期（还没拿到用户确认）→ **硬拦写文件**：计划都没点头就改仓库，等于跳过了「先调研再计划」；
	//   但调研本身走 bash（git log / rg / pnpm typecheck），那些只读命令要放行；
	// - 计划已确认 → boss 可以亲自执行步骤，属于正常分工。
	// 没人有权限的第三种：cancelled（用户取消了）同样拦写。
	pi.on("tool_call", async (event) => {
		if (!ui?.inMode) return;
		// 不给 `as` 留口子：pi 哪天把 `input` 改名，这里直接编译不过（审计抓到过一次）。
		const record: ToolCallRecord = event;
		const name = record.toolName ?? "";
		// 空团队首建期：采用严格白名单，硬拦写文件与所有非白名单第三方/MCP 工具，只读 shell 套沙箱放行；
		// 判定逻辑在 `draftToolGate()`（导出给单测，免得钩子本身没人测）。
		const blocked = runtime?.blockedFromEditing();
		if (blocked) {
			// 沙箱只对 bash 有意义（`bwrap … -- sh -c`）：powershell 在 Windows 上，
			// 那边既没 bwrap 也不能套 posix shell，所以只走白名单那一档。
			const gate = draftToolGate(record, {
				blocked,
				shellGate: (command) => runtime?.shellGate(command, name === "bash" && runtime.sandboxed) ?? { allow: false },
			});
			if (gate) return gate;
			return undefined;
		}
		if (!SELF_EDIT_TOOLS.has(name)) return undefined;
		const fileArgs = toolCallArgs(record);
		const path =
			typeof fileArgs?.path === "string"
				? fileArgs.path
				: typeof fileArgs?.file_path === "string"
					? fileArgs.file_path
					: undefined;
		// 记录没有已确认计划时发生的零散修改，供 boss 的运行状态使用。
		if (runtime?.shouldWarnSelfEdit()) runtime.noteSelfEdit(name, path);
		return undefined;
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const sessionId = event?.reason === "reload" ? ctx?.sessionManager?.getSessionId?.() : undefined;
		const bossTiming = viewFeed.flushBossTiming();
		runtime?.persistBossTiming(bossTiming);
		const bossActive = runtime?.bossActivePlan();
		const handoff = runtime && sessionId ? {
			cwd: runtime.cwd, sessionId, teamName: runtime.paths.teamName, tasks: runtime.snapshotReloadTasks(), inMode: ui?.inMode === true,
			focus: runtime.focus,
			plan: {
				teamName: runtime.paths.teamName,
				task: runtime.currentTask,
				...(bossActive ? { taskId: bossActive.taskId, bossPlan: bossActive.plan } : {}),
			},
			viewOpen: Boolean(viewController?.isOpen),
			bossTiming,
			// 缓冲里还没投出的 follow-up：取走并置空（不 flush），同会话重建时按原条目回灌，
			// 这样「关闸后 boss 的缓冲」不会随 runtime 一起蒸发。
			bossBuffer: runtime.takeBossBuffer(),
		} : undefined;
		// 非 reload 退出（如进程关闭）同样将未投出的 boss 缓冲落盘至本团队目录，避免重启丢失。
		if (runtime && !handoff) {
			runtime.persistBossBuffer();
		}
		const previous = detachRuntime();
		lastCtx = undefined;
		// handoff 先落盘再停机：`stopAndWait()` 在 rack 4s 未确认退出时会 reject，
		// 放在后面会让整包快照（在途任务、暂停计划、boss 待投缓冲）随 reload 一起丢掉。
		if (handoff) reloadState.__piStewardReload = handoff;
		try {
			await previous?.stopAndWait();
		} catch (error) {
			// 同上：停机未确认退出只影响进程回收，不该阻断会话关闭与 reload；但不能静默失声。
			if (previous) {
				logRuntimeWarning(previous.paths, t("Runtime failed to stop; session close and reload continue.", "运行实例停机失败，会话关闭与 reload 继续。"), {
					detail: t(`Close reason: ${event?.reason ?? "unknown"}; session: ${sessionId ?? ctx?.sessionManager?.getSessionId?.() ?? "(not recorded)"}`, `关闭原因：${event?.reason ?? "unknown"}；会话：${sessionId ?? ctx?.sessionManager?.getSessionId?.() ?? "(未记录)"}`),
					error,
				});
			}
		}
	});

	pi.registerCommand("steward", {
		description:
			// 注册期没有 runtime 可读语种（命令描述是静态字符串）：英中并列，zh 逐字保留，明细语种以 `/steward -h` 为准。
			"Enter steward mode / manage teams (-h for full usage): start|init|attach|exit|status|view|team|dept|recall|hire|fire|pause|resume|stop|compact|cost|delivery|settings|switch|plan|worktree|logs|clear|help; any other text is taken as the task" +
			" · 进入 steward 模式 / 管理团队（-h 查看全部用法）：start|init|attach|exit|status|view|team|dept|recall|hire|fire|pause|resume|stop|compact|cost|delivery|settings|switch|plan|worktree|logs|clear|help；其余文字整串当任务",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const help = resolveCommandHelp(args, langForHelp(ctx));
			if (help) {
				ctx.ui.notify(help.text, help.level);
				return;
			}
			const runtime = ensureRuntime(ctx);
			ui ??= createStewardUi(runtime);
			await runStewardCommand(args, {
				runtime,
				ui,
				ctx,
				resetAll,
				reviewPendingHire: () => reviewPendingHire(runtime, ctx),
				onPause: cancelBossWait,
				openView: (initialTab) => {
					costController?.close();
					const bossModel = bossModelOf(ctx);
					viewFeed.setBossModel(bossModel.model, bossModel.thinkingLevel);
					return ensureView().open(ctx, initialTab);
				},
				openCost: (tab) => {
					viewController?.close();
					return ensureCost().open(ctx, tab);
				},
				writePlanEntry: (entry) => writePlanEntry(pi, { ...entry, teamName: resolveSessionTeam(ctx.cwd) }),
				onExternalStateChange: () => live.requestReanchor(sessionKey(ctx)),
				onConfigUpdated: ({ codemodeChanged }) => {
					if (codemodeChanged) syncBossCodemode(Boolean(ui?.inMode) && runtime.config.codemode !== false);
					ui?.refresh();
				},
				queueTaskStaffing: () => {
					pendingTaskStaffing = true;
				},
				currentTeam: () => resolveSessionTeam(ctx.cwd),
				switchTeam: (teamName, options) => switchTeam(teamName, ctx, options),
			});
		},
	});

	registerBossTools(
		pi,
		(ctx) => {
			lastCtx ??= ctx;
			return ensureRuntime(ctx);
		},
		(entry) => writePlanEntry(pi, { ...entry, teamName: runtime?.paths.teamName ?? (lastCtx ? resolveSessionTeam(lastCtx.cwd) : DEFAULT_TEAM) }),
		(request, ctx) => {
			cancelBossWait();
			const active = ctx ? ensureRuntime(ctx) : runtime;
			const verdict = active?.checkBossWait(request, bossAwaitingReply);
			if (verdict && !verdict.allowed) {
				return { skipped: true, reason: verdict.reason };
			}
			if (request.mode === "all") {
				const outcome = active?.armWaitBarrier("boss", request);
				if (outcome?.skipped) return { skipped: true };
				bossWait = { deadline: performance.now() + request.seconds * 1000, barrier: Boolean(outcome?.armed) };
				viewFeed.onBossWait(Date.now() + request.seconds * 1000);
				// bossState 不在工具执行期内提前切 "waiting"（回合尚未结算，提前切换易被误判成 orphan 空等），
				// 统一由下方 agent_settled 在回合真正结算后再切 "waiting"。
				return outcome?.armed ? { tracking: outcome.tracking } : undefined;
			}
			runtime?.releaseWaitBarrier("boss", "interrupted", true);
			bossWait = { deadline: performance.now() + request.seconds * 1000 };
			viewFeed.onBossWait(Date.now() + request.seconds * 1000);
			return undefined;
		},
		cancelBossWait,
	);

	// 进入 steward 模式后，通过 Pi 1.6 结构化 section 注入 boss 控制提示词；退出即随 diff 移除。
	// 若用户刚通过 `/steward <任务>` 显式下发任务，则在当轮以隐藏 custom 消息单次注入招募/编制评估指引（不扰动系统提示词缓存）。
	pi.on("before_agent_start", async (event, ctx) => {
		cancelBossWait();
		bossAwaitingReply = false;
		runtime?.setBossState("running");
		const activeInMode = Boolean(ui?.inMode);
		syncBossCodemode(activeInMode && runtime?.config.codemode !== false);
		if (!activeInMode) return;
		const paths = runtime?.paths ?? stewardPaths(ctx.cwd, resolveSessionTeam(ctx.cwd));
		const extra = buildBossPrompt(paths);
		const promptResult = applyBossSystemPrompt(event, extra);
		const isUserTurn = !("messageType" in event) || event.messageType === "user";
		const userPrompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
		const isExplicitUserMessage = isUserTurn && (!userPrompt || userPrompt.startsWith("[from user]\n"));
		if (pendingTaskStaffing && isExplicitUserMessage && runtime) {
			pendingTaskStaffing = false;
			const staffing = buildTaskStaffingPrompt(runtime.reload(), {
				directSpanRemindThreshold: runtime.config.directSpanRemindThreshold,
			});
			return {
				...(promptResult ?? {}),
				message: {
					customType: "steward-staffing",
					content: staffing,
					display: false,
				},
			};
		}
		return promptResult;
	});

	/**
	 * 隐藏状态块（仿 pi-goal-x 的 one block / one position）。
	 *
	 * 块在首次锚定于历史尾部后保持原地冻结，跨轮继续复用以保住 GPT/OpenAI 前缀缓存；
	 * 强一致 scope（首建切换/审批/卡死告警）与外部 `/steward` 命令（`requestReanchor`）立刻重锚，
	 * 弱一致 lazyScope（Boss 自身工具引发的编制/黑板/根单/暂停/结单收尾变更）在显式压缩、TTL 过期、
	 * 历史改写（`session_compact` / `session_tree`）或首次漂移后满 33 轮时搭便车/兜底重锚。
	 */
	const live = new LiveContext();
	const sessionKey = (ctx: { sessionManager?: { getSessionId?: () => string } }): string => {
		// 没有 session id 时退化成单键：块照样正确，只是重锚更频繁。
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
			event.messages as Array<Record<string, unknown>>,
			ROLE_PREAMBLES.boss,
		) as typeof event.messages;
		const fresh = runtime.stewardState() ?? null;
		const messages = live.apply(key, baseMessages, fresh);
		bossTrace.onContext(baseMessages, live.didReanchor(key));
		return { messages };
	});

	/**
	 * 焦点是成员时，用户的话直接投给那个人，不进 boss 会话。
	 *
	 * `{ action: "handled" }` 会把这条输入从 pi 的默认流程里摘掉——不摘的话它同时
	 * 触发 boss 一轮，用户会看到「同一句话被两个人回答」。
	 */
	pi.on("input", async (event, ctx) => {
		// 回执和报告来自扩展，直接交给 boss，避免触发恢复或被转发给聚焦成员。
		if (event.source !== "interactive" && event.source !== "rpc") return;
		if (event.text.trim() === "继续") {
			const sessionId = savedSessionId(ctx);
			const teamName = resolveSessionTeam(ctx.cwd);
			const teamPaths = runtime?.paths ?? stewardPaths(ctx.cwd, teamName);
			const plan = readPlanEntry(ctx, teamName);
			const paused =
				runtime?.isPaused ||
				(runtime?.hasPausedTasks() ??
					(existsSync(pauseStateFile(teamPaths)) ||
						Boolean(sessionId && readTasks(teamPaths).some((task) => task.sessionId === sessionId))));
			const bossHasTask = Boolean(plan?.task || plan?.taskId || runtime?.assignedTasksOf("boss").length);
			if (paused || (!ui?.inMode && bossHasTask)) {
				try {
					lastCtx = ctx;
					const active = ensureRuntime(ctx);
					if (!ui?.inMode) restoreSessionPlan(ctx);
					let resumedCount = 0;
					// 只剩待重试的成员/任务时 `isPaused` 已是 false，但裸「继续」仍必须走 resumeWork。
					const pausedNow = active.isPaused || active.hasPausedTasks();
					if (pausedNow) {
						const res = await active.resumeWork();
						resumedCount = res.resumedTasks || res.resumedMembers.length;
					} else {
						resumedCount = active.resumeTasks();
					}
					ui ??= createStewardUi(active);
					ui.attach();
					active.focusOn(undefined);
					live.requestReanchor(sessionKey(ctx));
					const note = resumedCount ? `\n\n[steward] Resumed ${resumedCount} paused work item(s).` : "";
					return { action: "transform", text: `${messageFrom("user", event.text)}${note}` };
				} catch (error) {
					ctx.ui.notify(t(`Failed to resume work: ${(error as Error).message}`, `恢复任务失败：${(error as Error).message}`), "error");
					return { action: "handled" };
				}
			}
		}
		// 聚焦成员只重定向交互编辑器的输入。
		if (event.source !== "interactive" || !ui?.inMode) return;
		const focus = runtime?.focus;
		if (!focus) {
			// Pi 先执行扩展命令，剩下的 / 输入在此钩子之后展开技能和提示词模板。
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
		// 聚焦成员已不可用时，让这句话回到 boss。
		if (runtime && !runtime.canTakeUserInput()) {
			void (async () => {
				try {
					await runtime.forwardToBoss(event.text);
					ctx.ui.notify(t("No member can take work right now (wrapping up or not running); this line was forwarded to boss", "当前没有可接活的成员（在收尾或没在跑），这条已转给 boss"), "warning");
				} catch (error) {
					ctx.ui.notify(t(`Failed to forward to boss: ${(error as Error).message}`, `转给 boss 失败：${(error as Error).message}`), "error");
				}
			})();
			return { action: "handled" as const };
		}
		void (async () => {
			try {
				const result = await runtime!.sayFocused(event.text);
				ctx.ui.notify(t(`Delivered to ${runtime!.codenameOf(focus)} (taskId=${result.taskId}); the report will come back when done`, `已送给 ${runtime!.codenameOf(focus)}（taskId=${result.taskId}），完工后报告会回来`), "info");
			} catch (error) {
				ctx.ui.notify(t(`Failed to assign to ${focus}: ${(error as Error).message}`, `派给 ${focus} 失败：${(error as Error).message}`), "error");
			}
		})();
		return { action: "handled" as const };
	});

	// 面板数据要新鲜，但顶层不能开定时器（扩展工厂阶段禁止启动后台资源）。
	pi.on("tool_execution_start", (event) => {
		const rawArgs = event.args ?? (event as { input?: unknown }).input;
		viewFeed.onBossToolStart(event.toolName, rawArgs);
	});
	pi.on("tool_execution_end", (event) => {
		if ((event.toolName === "talk" || event.toolName === "rework_task") && !event.isError) bossAwaitingReply = true;
		viewFeed.onBossToolEnd();
		ui?.refresh();
	});
	pi.on("turn_start", () => {
		bossTrace.onTurnStart(false);
		cancelBossWait();
		runtime?.releaseWaitBarrier("boss", "interrupted", true);
		runtime?.setBossState("running");
		viewFeed.onBossTurnStart();
	});
	pi.on("turn_end", async (event) => {
		if (event?.outcome === "aborted") return;
		const msg = event?.message as { stopReason?: unknown } | undefined;
		if (msg?.stopReason === "aborted") return;
		// boss 回合进行中多路并发到达的 steer 统一在 turn_end 边界合并为一条注入；
		// pi.sendUserMessage 内部走异步输入钩子再入 agent.steeringQueue，让出一拍确保 Pi 随后紧接的
		// getSteeringMessages() 立刻读到这条合并后的 steer。
		if (runtime?.flushSteers("boss")) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	});
	pi.on("tool_result", (event, ctx) => {
		const trace = bossTrace.onToolResult(event);
		if (trace) {
			trace.sessionId = ctx?.sessionManager?.getSessionId?.();
			emitBossTrace(ctx, trace);
		}
		// 写盘已生效后再刷骨架；`tool_call` 阶段写盘尚未发生，不能在那里刷。
		if (ui?.inMode && !event.isError && (event.toolName === "write" || event.toolName === "edit")) runtime?.refreshRepoMap();
	});
	pi.on("agent_settled", (event, ctx) => {
		bossAwaitingReply = false;
		ui?.refresh();
		const bossTiming = viewFeed.onBossSettled();
		runtime?.persistBossTiming(bossTiming);
		// 不在 agent_settled 无条件 live.clear()：状态块只含慢变结构，跨轮原地冻结保住前缀缓存；
		// 仅在 scope 变化、告警 reanchor、压缩或切换会话树时才重锚。
		// 先处理中断 / 待发输入 / 已缓冲回执，确认真正要进入等待态后再切 bossState="waiting"，
		// 避免先置 waiting 同步触发 checkWaitStalls() 误判 orphan，或 aborted/pending 命中时遗留 waiting 态。
		if (event.aborted || ctx.hasPendingMessages?.()) {
			cancelBossWait();
			runtime?.releaseWaitBarrier("boss", "interrupted", true);
			runtime?.setBossState("idle");
			if (event.aborted) return;
		}
		// boss 运行期间暂存的多条 follow-up 在本轮结算时一次性合并投递（显示格式保持不变）。
		// reload 带回来的重放条目已并在同一次 `flushFollowUps` 里，这里只有一条投递路径。
		if (!event.aborted && runtime?.flushFollowUps("boss")) {
			cancelBossWait();
			runtime.releaseWaitBarrier("boss", "interrupted", true);
			runtime.setBossState("idle");
			return;
		}
		runtime?.setBossState(bossWait ? "waiting" : "idle");
		const wait = bossWait;
		if (!wait || wait.timer) return;
		wait.timer = setTimeout(() => {
			if (bossWait !== wait) return;
			cancelBossWait();
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
			const flushed = runtime?.releaseWaitBarrier("boss", "timeout", true);
			if (flushed?.delivered) return;
			const suffix = flushed?.remaining.length
				? t(
						` (still in flight: ${flushed.remaining.join(", ")})`,
						`（仍在途：${flushed.remaining.join("、")}）`,
					)
				: "";
			const progress = runtime?.formatActiveProgress("boss") ?? "";
			// 唤醒正文进 boss 上下文：A 类英文单语。
			const wakeMsg = progress
				? `[steward] Wait timeout${suffix}. Current in-flight progress:\n${progress}\nSync progress with the user, adjust assignments, or keep waiting as needed.`
				: `[steward] Wait timeout${suffix}. Check current progress and continue.`;
			viewFeed.pushMessage({
				from: "system",
				to: "boss",
				kind: "system",
				summary: `${t("Wait timeout", "等待到期")}${suffix}`,
			});
			pi.sendMessage(
				{ customType: "steward-wait", content: wakeMsg, display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}, Math.max(0, wait.deadline - performance.now()));
		wait.timer.unref();
	});
	// 历史被改写（压缩 / 切换会话树）后旧锚点失效，直接丢掉。
	pi.on("session_compact", (event, ctx) => {
		live.clear(sessionKey(ctx));
		const trace = bossTrace.onCompaction(event?.compactionEntry, {
			sessionId: ctx?.sessionManager?.getSessionId?.(),
		});
		if (trace) emitBossTrace(ctx, trace);
	});
	pi.on("session_tree", (event, ctx) => {
		cancelBossWait();
		live.clear(sessionKey(ctx));
		lastCtx = ctx;
		restoreSessionPlan(ctx);
		const trace = bossTrace.onBranchSummary(event?.summaryEntry, {
			sessionId: ctx?.sessionManager?.getSessionId?.(),
		});
		if (trace) emitBossTrace(ctx, trace);
	});
	// 成员吐字时面板右边的「虚影」要动，同时把 boss 实时流喂给可视化视图。
	pi.on("message_update", (event) => {
		if (event.message.role === "assistant") {
			bossTrace.onDelta();
			ui?.refresh();
			const delta = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined;
			if ((delta?.type === "text_delta" || delta?.type === "thinking_delta") && typeof delta.delta === "string") {
				viewFeed.onBossTextDelta(delta.delta);
			}
		}
	});
	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "assistant") {
			lastCtx = ctx;
			const raw = extractSessionUsage(ctx.sessionManager?.getEntries?.(), ctx.modelRegistry);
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
	// boss 切换模型或思考强度时同步给运行时，未单独配置模型的成员自动跟随。
	pi.on("model_select", (event, ctx) => {
		lastCtx = ctx;
		const model = `${event.model.provider}/${event.model.id}`;
		const thinkingLevel = bossModelOf(ctx).thinkingLevel;
		runtime?.setDefaultModel({ model, thinkingLevel });
		viewFeed.setBossModel(model, thinkingLevel);
	});
	pi.on("thinking_level_select", (event, ctx) => {
		lastCtx = ctx;
		const model = bossModelOf(ctx).model;
		runtime?.setDefaultModel({ model, thinkingLevel: event.level });
		viewFeed.setBossModel(model, event.level);
	});
}
