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
	rewriteWorktreeSandboxBashToolCall,
	sandboxAvailable,
	sandboxCommand,
	worktreeSandboxCommand,
} from "../../workflow/readonly.ts";
import {
	checkWorktreeToolCall,
	guardReadOnlyRoleBashCall,
	guardReadOnlyTaskBashCall,
} from "./tool-guard.ts";
import {
	isIsolatedWorktreeDir,
	managerNeedsReadOnlyBash,
	rewriteWorktreeBashEnv,
	worktreeTaskIdFromCwd,
} from "./path-policy.ts";

export interface ExecutionTaskSnapshot {
	taskId: string;
	target?: string;
	worktreeId?: string;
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
	if (input.actor.kind === "member" && frozenIds.size > 0) {
		const matchedRows = input.openTasks.filter(
			(row) =>
				frozenIds.has(row.taskId) ||
				(row.worktreeId !== undefined && frozenIds.has(row.worktreeId)),
		);
		if (matchedRows.length > 0) {
			deliveredFrozen = matchedRows.some(
				(row) =>
					row.state === "pending_review" ||
					(row.reportedDone === true && row.state !== "active" && row.state !== "queued"),
			);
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
 * Single authorization + command-preparation chokepoint for Pi tool calls (`write`, `edit`, `bash`, `powershell`).
 * Enforces the exact canonical order:
 *   1) hard worktree / frozen / writeScope / cross-worktree / git-mutate checks;
 *   2) read-only task or read-only role bash sandboxing / allowlist fallback (which appends worktree env prefix afterwards);
 *   3) normal worktree pnpm/PATH env prefix injection.
 */
export function authorizeExecutionToolCall(
	policy: ExecutionPolicy,
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
): ToolCallAuthResult {
	if (policy.actor.kind === "boss") return undefined;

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
		if (policy.readOnlyTask) {
			return guardReadOnlyTaskBashCall(record, policy.cwd, {
				isolated: policy.isolated,
				enableReadonlySandbox: policy.enableReadonlySandbox,
				...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
				...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
			});
		}
		if (policy.readOnlyRole) {
			return guardReadOnlyRoleBashCall(record, policy.cwd, {
				role: policy.actor.role,
				isolated: policy.isolated,
				enableReadonlySandbox: policy.enableReadonlySandbox,
				...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
				...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
			});
		}
		if (policy.mode === "worktree_isolated" && policy.enableWorktreeSandbox && record.toolName === "bash") {
			rewriteWorktreeSandboxBashToolCall(record, policy.cwd, {
				enabled: true,
				...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
				...(policy.repoRoot ? { projectRoot: policy.repoRoot } : {}),
			});
		}
		rewriteWorktreeBashEnv(record, policy.cwd, {
			isolated: policy.isolated,
			...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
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
	const blocked = checkWorktreeToolCall(guardRecord, policy.cwd, {
		isolated: policy.isolated,
		role: policy.actor.role,
		...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
		...(policy.ownWorktreesDir ? { ownWorktreesDir: policy.ownWorktreesDir } : {}),
		readOnlyTask: policy.readOnlyTask,
		deliveredFrozen: policy.deliveredFrozen,
		...(policy.taskWorktreeId ? { taskWorktreeId: policy.taskWorktreeId } : {}),
		worktreePath: policy.cwd,
	});
	if (blocked) {
		return { allow: false, reason: blocked.reason };
	}
	if (policy.readOnlyTask) {
		const roBlocked = guardReadOnlyTaskBashCall(guardRecord, policy.cwd, {
			isolated: policy.isolated,
			enableReadonlySandbox: policy.enableReadonlySandbox,
			...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
			...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
		});
		if (roBlocked) return { allow: false, reason: roBlocked.reason };
		const nextCmd = typeof guardRecord.input.command === "string" ? guardRecord.input.command : command;
		return { allow: true, command: options.applyEnvPrefix === false ? command : nextCmd };
	}
	if (policy.readOnlyRole) {
		const roleBlocked = guardReadOnlyRoleBashCall(guardRecord, policy.cwd, {
			role: policy.actor.role,
			isolated: policy.isolated,
			enableReadonlySandbox: policy.enableReadonlySandbox,
			...(policy.sandboxAvailable ? { sandboxAvailable: policy.sandboxAvailable } : {}),
			...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
		});
		if (roleBlocked) return { allow: false, reason: roleBlocked.reason };
		const nextCmd = typeof guardRecord.input.command === "string" ? guardRecord.input.command : command;
		return { allow: true, command: options.applyEnvPrefix === false ? command : nextCmd };
	}
	if (options.applyEnvPrefix !== false) {
		rewriteWorktreeBashEnv(guardRecord, policy.cwd, {
			isolated: policy.isolated,
			...(policy.repoRoot ? { repoRoot: policy.repoRoot } : {}),
		});
	}
	const nextCmd = typeof guardRecord.input.command === "string" ? guardRecord.input.command : command;
	let sandboxArgv: string[] | undefined;
	const checkSandbox = policy.sandboxAvailable ?? sandboxAvailable;
	if (policy.mode === "worktree_isolated" && policy.enableWorktreeSandbox && checkSandbox(policy.cwd)) {
		sandboxArgv = worktreeSandboxCommand(nextCmd, policy.cwd, {
			...(policy.repoRoot ? { projectRoot: policy.repoRoot } : {}),
		});
	} else if (policy.mode === "readonly_sandbox" && policy.enableReadonlySandbox && checkSandbox(policy.cwd)) {
		sandboxArgv = sandboxCommand(nextCmd, policy.cwd, {
			...(policy.repoRoot ? { projectRoot: policy.repoRoot } : {}),
		});
	}
	return { allow: true, command: nextCmd, ...(sandboxArgv ? { sandboxArgv } : {}) };
}
