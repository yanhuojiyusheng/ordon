/**
 * Single Security Chokepoint for Host & Rack command/tool execution authorization.
 *
 * Callers MUST NOT hand-assemble derived boolean flags (`isolated`, `readOnlyTask`, `deliveredFrozen`,
 * `readOnlyRole`). Instead, every execution surface (Rack `tool_call`, Host `bg_task`, Host workflow
 * `run` nodes) passes actor identity + target cwd + live open-task snapshot into `deriveExecutionPolicy`,
 * then calls `authorizeExecutionToolCall` / `authorizeShellCommand` so all surfaces enforce identical
 * isolation, read-only, delivered-frozen, and write-scope invariants in one canonical order.
 *
 * Strip-types safe: imports only `.ts` sibling/workflow modules and zero external dependencies.
 */
import type { WriteScopeEntry } from "../../workflow/brief.ts";
import {
	isReadOnlyCommand,
	rewriteReadOnlyBashToolCall,
	sandboxAvailable,
	sandboxCommand,
	shellJoin,
	worktreeSandboxCommand,
} from "../../workflow/readonly.ts";
import {
	checkWorktreeToolCall,
	guardReadOnlyRoleBashCall,
	guardReadOnlyTaskBashCall,
} from "./tool-guard.ts";
import {
	findNearestGitRoot,
	isIsolatedWorktreeDir,
	managerNeedsReadOnlyBash,
	resolveWorktreeMainRoot,
	rewriteWorktreeBashEnv,
	worktreeTaskIdFromCwd,
} from "./path-policy.ts";
import {
	BASH_CLOSE_STDIN_PREFIX,
	BASH_NON_INTERACTIVE_ENV_PREFIX,
	DEFAULT_MEMBER_BASH_TIMEOUT_SECONDS,
	DEFAULT_READONLY_BASH_TIMEOUT_SECONDS,
	MANAGER_ROOT_BASH_BLOCK_REASON,
	PWSH_NON_INTERACTIVE_ENV_PREFIX,
	READONLY_ROLE_BASH_BLOCK_REASON,
	READONLY_TASK_BASH_BLOCK_REASON,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
} from "./reasons.ts";

export interface ExecutionTaskSnapshot {
	taskId: string;
	target?: string;
	worktreeId?: string;
	workflowId?: string;
	state?: string;
	readOnly?: boolean;
	reportedDone?: boolean;
	waitingDependency?: boolean;
	generation?: number;
}

export interface ExecutionActor {
	kind: "boss" | "member";
	name: string;
	role: string;
	generation?: number;
}

export interface ExecutionPolicyInput {
	actor: ExecutionActor;
	cwd: string;
	repoRoot?: string;
	/** Active team name used to scope `.pi/steward/sandbox-cache/<team>/<member>` cleanly across teams. */
	teamName?: string;
	/** Explicit worktree-lock / isolation-directory flag known by the host/session (e.g. Rack `worktreeLock`, bg_task bound to a worktree). */
	hasWorktreeLock?: boolean;
	/** Explicit task id bound to this execution (e.g. `bg_task({ taskId })`). */
	boundTaskId?: string;
	/** Explicit worktree id bound to this execution (e.g. workflow `wf.worktreeId`). */
	boundWorktreeId?: string;
	/** Member's own scratch worktrees directory (`members/<dir>/worktrees`) for scratch-worktree awareness. */
	ownWorktreesDir?: string;
	/** Live open tasks from the task ledger (authoritative source for `readOnlyTask` and `deliveredFrozen`). */
	openTasks: readonly ExecutionTaskSnapshot[];
	/** Active writeScope for `write`/`edit` checks. */
	writeScope?: readonly WriteScopeEntry[];
	/** In-memory session read-only latch (Rack side while ledger syncs). */
	sessionReadOnlyTask?: boolean;
	/** In-memory session delivered-frozen worktree latch (Rack fallback only when no ledger row matches). */
	sessionDeliveredFrozenWorktreeId?: string;
	/** True when the live task ledger could not be read (enables Rack's fallback latch without failing open). */
	ledgerUnreadable?: boolean;
	/** Force read-only mode (e.g. non-boss `bg_task` targeting root repository without a department worktree). */
	forceReadOnlyRoot?: boolean;
	/**
	 * True for Host-executed workflow `{ run }` gate nodes (`graph-engine.ts`): these gates are triggered *by* an
	 * upstream step's `deliver()` while the upstream step row briefly sits in `pending_review` awaiting turn-end
	 * auto-close, so they must not be blocked by `deliveredFrozen` (all other isolation, cross-worktree, stash,
	 * dep-install, readOnlyTask, and sandbox constraints remain strictly enforced).
	 */
	workflowRunGate?: boolean;
	/** Whether OS-level read-only sandbox wrapping is enabled for bash commands on this surface. */
	enableReadonlySandbox?: boolean;
	/** Whether OS-level Linux `bwrap` write-boundary sandboxing is enabled for isolated worktree bash commands (defaults to `enableReadonlySandbox !== false`). */
	enableWorktreeSandbox?: boolean;
	/** Optional override for sandbox availability probe (used in tests). */
	sandboxAvailable?: (dir: string) => boolean;
}

export type ExecutionMode = "direct" | "readonly_sandbox" | "worktree_isolated" | "main_write";

export interface ExecutionPolicy {
	actor: ExecutionActor;
	cwd: string;
	repoRoot?: string;
	teamName?: string;
	isolated: boolean;
	taskWorktreeId?: string;
	ownWorktreesDir?: string;
	writeScope?: readonly WriteScopeEntry[];
	readOnlyRole: boolean;
	readOnlyTask: boolean;
	deliveredFrozen: boolean;
	enableReadonlySandbox: boolean;
	enableWorktreeSandbox: boolean;
	sandboxAvailable?: (dir: string) => boolean;
	mode: ExecutionMode;
}

export type ToolCallAuthResult = { block: true; reason: string } | undefined;

export type ShellCommandAuthResult =
	| { allow: false; reason: string }
	| { allow: true; command: string; sandboxArgv?: string[] };

/**
 * Atomically derive all security flags (`isolated`, `readOnlyRole`, `readOnlyTask`, `deliveredFrozen`,
 * `taskWorktreeId`, `mode`) from actor identity, cwd, and the live task ledger snapshot.
 */
export function deriveExecutionPolicy(input: ExecutionPolicyInput): ExecutionPolicy {
	const hasLock = input.hasWorktreeLock === true;
	const isolated =
		input.actor.kind === "member" &&
		(isIsolatedWorktreeDir(input.cwd, hasLock, input.repoRoot) || Boolean(input.boundWorktreeId));

	const cwdTaskWorktreeId = isolated ? worktreeTaskIdFromCwd(input.cwd) : undefined;
	const taskWorktreeId = input.boundWorktreeId ?? input.boundTaskId ?? cwdTaskWorktreeId;

	const readOnlyRole =
		input.actor.kind === "member" &&
		(input.actor.role === "reviewer" ||
			input.actor.role === "explorer" ||
			(input.actor.role === "manager" && managerNeedsReadOnlyBash(input.cwd, hasLock, input.repoRoot)) ||
			input.forceReadOnlyRoot === true);

	const memberGen = input.actor.generation;
	const ownOpenTasks = input.openTasks.filter((row) => {
		if (row.target !== undefined && row.target !== input.actor.name) return false;
		if (memberGen !== undefined && row.generation !== undefined && row.generation !== memberGen) return false;
		return true;
	});

	const activeReadOnly = ownOpenTasks.some(
		(row) => row.state === "active" && row.readOnly === true && row.waitingDependency !== true,
	);
	const boundTask = input.boundTaskId
		? input.openTasks.find((row) => row.taskId === input.boundTaskId)
		: undefined;
	const readOnlyTask =
		input.actor.kind === "member" &&
		(input.sessionReadOnlyTask === true ||
			activeReadOnly ||
			boundTask?.readOnly === true ||
			input.forceReadOnlyRoot === true);

	const frozenIds = new Set<string>();
	if (taskWorktreeId) frozenIds.add(taskWorktreeId);
	if (boundTask?.worktreeId) frozenIds.add(boundTask.worktreeId);

	let deliveredFrozen = false;
	if (input.actor.kind === "member" && !input.workflowRunGate && frozenIds.size > 0) {
		const matchedRows = input.openTasks.filter(
			(row) =>
				frozenIds.has(row.taskId) ||
				(row.worktreeId !== undefined && frozenIds.has(row.worktreeId)),
		);
		if (matchedRows.length > 0) {
			const actorHasActiveWriteHandoff = matchedRows.some(
				(row) =>
					row.state === "active" &&
					row.waitingDependency !== true &&
					row.target === input.actor.name &&
					(memberGen === undefined || row.generation === undefined || row.generation === memberGen),
			);
			deliveredFrozen = matchedRows.some((row) => {
				const isDeliveredState =
					row.state === "pending_review" ||
					(row.reportedDone === true && row.state !== "active" && row.state !== "queued");
				if (!isDeliveredState) return false;
				// A just-delivered upstream workflow step waiting briefly for turn-end auto-close must not freeze
				// a downstream writer that already holds an active handoff step on the same pipeline worktree
				// (the upstream writer itself remains frozen until its turn exits).
				if (actorHasActiveWriteHandoff && row.workflowId && row.target !== input.actor.name) {
					return false;
				}
				return true;
			});
		} else {
			// No live ledger row matches (e.g. ledger unreadable or row auto-closed while session still sits in that worktree):
			// preserve the in-memory delivered latch fail-closed.
			deliveredFrozen = Boolean(
				input.sessionDeliveredFrozenWorktreeId && frozenIds.has(input.sessionDeliveredFrozenWorktreeId),
			);
		}
	}

	const mode: ExecutionMode =
		input.actor.kind === "boss"
			? "direct"
			: readOnlyRole || readOnlyTask || deliveredFrozen
				? "readonly_sandbox"
				: isolated
					? "worktree_isolated"
					: "main_write";

	return {
		actor: input.actor,
		cwd: input.cwd,
		...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
		...(input.teamName ? { teamName: input.teamName } : {}),
		isolated,
		...(taskWorktreeId ? { taskWorktreeId } : {}),
		...(input.ownWorktreesDir ? { ownWorktreesDir: input.ownWorktreesDir } : {}),
		...(input.writeScope ? { writeScope: input.writeScope } : {}),
		readOnlyRole,
		readOnlyTask,
		deliveredFrozen,
		enableReadonlySandbox: input.enableReadonlySandbox !== false,
		enableWorktreeSandbox: input.enableWorktreeSandbox ?? input.enableReadonlySandbox !== false,
		...(input.sandboxAvailable ? { sandboxAvailable: input.sandboxAvailable } : {}),
		mode,
	};
}

/**
 * Harden member shell tool calls against interactive hangs (e.g. `less`/`more`/`git log` pagers or stdin prompts):
 * - prepends non-interactive environment variables (`PAGER=cat`, `GIT_PAGER=cat`, `MANPAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `CI=1`, `DEBIAN_FRONTEND=noninteractive`);
 * - closes stdin (`exec </dev/null`) for read-only roles/tasks so interactive commands hit immediate EOF instead of blocking forever;
 * - assigns a default hard `timeout` (in seconds) whenever the caller did not specify an explicit positive timeout.
 */
export function applyNonInteractiveShellGuard(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	options: { closeStdin?: boolean; defaultTimeoutSeconds?: number } = {},
): boolean {
	if (record.toolName !== "bash" && record.toolName !== "powershell") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	let mutated = false;
	let nextCommand = command;
	if (record.toolName === "bash") {
		if (options.closeStdin && !nextCommand.includes(BASH_CLOSE_STDIN_PREFIX)) {
			nextCommand = `${BASH_CLOSE_STDIN_PREFIX}${nextCommand}`;
			mutated = true;
		}
		if (!nextCommand.includes(BASH_NON_INTERACTIVE_ENV_PREFIX)) {
			nextCommand = `${BASH_NON_INTERACTIVE_ENV_PREFIX}${nextCommand}`;
			mutated = true;
		}
	} else {
		if (!nextCommand.includes(PWSH_NON_INTERACTIVE_ENV_PREFIX)) {
			nextCommand = `${PWSH_NON_INTERACTIVE_ENV_PREFIX}${nextCommand}`;
			mutated = true;
		}
	}
	if (mutated) args.command = nextCommand;
	const defaultTimeout = options.defaultTimeoutSeconds;
	if (
		defaultTimeout !== undefined &&
		defaultTimeout > 0 &&
		(typeof args.timeout !== "number" || !Number.isFinite(args.timeout) || args.timeout <= 0)
	) {
		args.timeout = defaultTimeout;
		mutated = true;
	}
	return mutated;
}

/**
 * Single authorization + command-preparation chokepoint for Pi tool calls (`write`, `edit`, `bash`, `powershell`).
 * Enforces the exact canonical order:
 *   1) hard worktree / frozen / writeScope / cross-worktree / git-mutate checks;
 *   2) read-only task or read-only role bash sandboxing / allowlist fallback (which appends worktree env prefix afterwards);
 *   2b) delivered-frozen (`readonly_sandbox` mode) bash sandboxing with the same kernel read-only `bwrap` wrapper as `authorizeShellCommand`;
 *   3) normal worktree sandbox + pnpm/PATH env prefix injection;
 *   4) non-interactive env + read-only stdin EOF + default hard timeout hardening.
 */
export function authorizeExecutionToolCall(
	policy: ExecutionPolicy,
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
): ToolCallAuthResult {
	if (policy.actor.kind === "boss") return undefined;

	const toolArgs = record.input ?? record.args;
	const rawBashCommand =
		record.toolName === "bash" && typeof toolArgs?.command === "string" ? toolArgs.command : undefined;
	const cacheKey = policy.actor.kind === "member" ? policy.actor.name : "boss";
	const teamOpt = policy.teamName ? { teamName: policy.teamName } : {};
	const checkSandbox = policy.sandboxAvailable ?? sandboxAvailable;
	const projectRoot = policy.repoRoot ?? resolveWorktreeMainRoot(policy.cwd) ?? findNearestGitRoot(policy.cwd) ?? policy.cwd;
	// Pre-build the Linux `bwrap` worktree sandbox argv once when active: guarantees zero-TOCTOU kernel
	// enforcement so `checkWorktreeToolCall` can delegate foreign-path file isolation to the kernel mount
	// namespace while keeping focused static checks for shared `.git/commondir`, `git stash`, and dep installs.
	const worktreeSandboxArgv =
		policy.mode === "worktree_isolated" &&
		policy.enableWorktreeSandbox &&
		rawBashCommand?.trim() &&
		checkSandbox(policy.cwd)
			? worktreeSandboxCommand(rawBashCommand, policy.cwd, {
					projectRoot,
					...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
					cacheKey,
					...teamOpt,
				})
			: undefined;

	const blocked = checkWorktreeToolCall(
		record,
		policy.cwd,
		policy.isolated
			? {
					isolated: true,
					role: policy.actor.role,
					...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
					readOnlyTask: policy.readOnlyTask,
					deliveredFrozen: policy.deliveredFrozen,
					...(policy.writeScope ? { writeScope: policy.writeScope } : {}),
					...(policy.taskWorktreeId ? { taskWorktreeId: policy.taskWorktreeId } : {}),
					worktreePath: policy.cwd,
					...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
					...(worktreeSandboxArgv ? { kernelWorktreeSandbox: true } : {}),
				}
			: {
					role: policy.actor.role,
					...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
					readOnlyTask: policy.readOnlyTask,
					deliveredFrozen: policy.deliveredFrozen,
					...(policy.writeScope ? { writeScope: policy.writeScope } : {}),
					...(policy.taskWorktreeId ? { taskWorktreeId: policy.taskWorktreeId } : {}),
					...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
				},
	);
	if (blocked) return blocked;

	if (record.toolName === "bash" || record.toolName === "powershell") {
		const isReadOnlySurface = policy.readOnlyTask || policy.readOnlyRole || policy.deliveredFrozen;
		const defaultTimeoutSeconds = isReadOnlySurface
			? DEFAULT_READONLY_BASH_TIMEOUT_SECONDS
			: DEFAULT_MEMBER_BASH_TIMEOUT_SECONDS;
		if (policy.readOnlyTask) {
			const roBlocked = guardReadOnlyTaskBashCall(record, policy.cwd, {
				isolated: policy.isolated,
				enableReadonlySandbox: policy.enableReadonlySandbox,
				...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
				...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
				cacheKey,
				...teamOpt,
			});
			if (roBlocked) return roBlocked;
			applyNonInteractiveShellGuard(record, { closeStdin: true, defaultTimeoutSeconds });
			return undefined;
		}
		if (policy.readOnlyRole) {
			const roleBlocked = guardReadOnlyRoleBashCall(record, policy.cwd, {
				role: policy.actor.role,
				isolated: policy.isolated,
				enableReadonlySandbox: policy.enableReadonlySandbox,
				...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
				...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
				cacheKey,
				...teamOpt,
			});
			if (roleBlocked) return roleBlocked;
			applyNonInteractiveShellGuard(record, { closeStdin: true, defaultTimeoutSeconds });
			return undefined;
		}
		if ((policy.deliveredFrozen || policy.mode === "readonly_sandbox") && record.toolName === "bash") {
			// Delivered-frozen worktrees get the same kernel read-only sandbox as host-side shell execution:
			// the static read-only allowlist alone lets member-controlled scripts (`pnpm test` -> package.json) write files.
			rewriteReadOnlyBashToolCall(record, policy.cwd, {
				enabled: policy.enableReadonlySandbox,
				...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
				...(policy.repoRoot ? { projectRoot: policy.repoRoot } : {}),
				cacheKey,
				...teamOpt,
			});
		} else if (worktreeSandboxArgv && toolArgs) {
			toolArgs.command = shellJoin(worktreeSandboxArgv);
		}
		rewriteWorktreeBashEnv(record, policy.cwd, {
			isolated: policy.isolated,
			...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
		});
		applyNonInteractiveShellGuard(record, {
			closeStdin: isReadOnlySurface,
			defaultTimeoutSeconds,
		});
	}
	return undefined;
}

/**
 * Single authorization + preparation chokepoint for host-side shell execution (`bg_task`, workflow `run` nodes).
 */
export function authorizeShellCommand(
	policy: ExecutionPolicy,
	command: string,
	options: { applyEnvPrefix?: boolean } = {},
): ShellCommandAuthResult {
	if (policy.actor.kind === "boss") return { allow: true, command };
	const guardRecord: { toolName: string; input: Record<string, unknown> } = {
		toolName: "bash",
		input: { command },
	};
	const cacheKey = policy.actor.kind === "member" ? policy.actor.name : "boss";
	const teamOpt = policy.teamName ? { teamName: policy.teamName } : {};
	const checkSandbox = policy.sandboxAvailable ?? sandboxAvailable;
	const projectRoot = policy.repoRoot ?? resolveWorktreeMainRoot(policy.cwd) ?? findNearestGitRoot(policy.cwd) ?? policy.cwd;
	const prebuiltWorktreeSandboxArgv =
		policy.mode === "worktree_isolated" &&
		policy.enableWorktreeSandbox &&
		command.trim() &&
		checkSandbox(policy.cwd)
			? worktreeSandboxCommand(command, policy.cwd, {
					projectRoot,
					...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
					cacheKey,
					...teamOpt,
				})
			: undefined;
	const canKernelWorktreeSandbox = Boolean(prebuiltWorktreeSandboxArgv);
	const blocked = checkWorktreeToolCall(guardRecord, policy.cwd, {
		isolated: policy.isolated,
		role: policy.actor.role,
		...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
		...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
		readOnlyTask: policy.readOnlyTask,
		deliveredFrozen: policy.deliveredFrozen,
		...(policy.taskWorktreeId ? { taskWorktreeId: policy.taskWorktreeId } : {}),
		worktreePath: policy.cwd,
		...(canKernelWorktreeSandbox ? { kernelWorktreeSandbox: true } : {}),
	});
	if (blocked) {
		return { allow: false, reason: blocked.reason };
	}
	if (policy.readOnlyTask || policy.readOnlyRole) {
		const blockReason = policy.readOnlyTask
			? READONLY_TASK_BASH_BLOCK_REASON
			: policy.actor.role === "manager"
				? MANAGER_ROOT_BASH_BLOCK_REASON
				: READONLY_ROLE_BASH_BLOCK_REASON;
		// Verify sandbox availability BEFORE env rewriting; if the kernel read-only sandbox cannot wrap this command
		// (disabled, unavailable, or non-Linux), fall back fail-closed to the static read-only allowlist.
		const canReadOnlySandbox =
			policy.enableReadonlySandbox &&
			checkSandbox(policy.cwd) &&
			Boolean(sandboxCommand(command, policy.cwd, { projectRoot, cacheKey, ...teamOpt }));
		if (!canReadOnlySandbox && command.trim() && !isReadOnlyCommand(command, policy.cwd)) {
			return { allow: false, reason: blockReason };
		}
	}
	if (options.applyEnvPrefix !== false) {
		rewriteWorktreeBashEnv(guardRecord, policy.cwd, {
			isolated: policy.isolated,
			repoRoot: projectRoot,
		});
	}
	const nextCmd = typeof guardRecord.input.command === "string" ? guardRecord.input.command : command;
	let sandboxArgv: string[] | undefined;
	if (policy.mode === "worktree_isolated" && policy.enableWorktreeSandbox && checkSandbox(policy.cwd)) {
		sandboxArgv =
			nextCmd === command && prebuiltWorktreeSandboxArgv
				? prebuiltWorktreeSandboxArgv
				: worktreeSandboxCommand(nextCmd, policy.cwd, {
						projectRoot,
						...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
						cacheKey,
						...teamOpt,
					});
		if (canKernelWorktreeSandbox && !sandboxArgv) {
			return { allow: false, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON };
		}
	} else if (policy.mode === "readonly_sandbox" && policy.enableReadonlySandbox && checkSandbox(policy.cwd)) {
		sandboxArgv = sandboxCommand(nextCmd, policy.cwd, {
			projectRoot,
			cacheKey,
			...teamOpt,
		});
	}
	return { allow: true, command: nextCmd, ...(sandboxArgv ? { sandboxArgv } : {}) };
}
