/**
 * Host-side `bg_task` execution and worktree/workflow target resolution extracted from `runtime.ts`.
 *
 * Enforces role authorization, department-scope worktree ownership, empty-team / root-repo read-only sandboxing,
 * shared `exec-policy` chokepoint checks, Git content-fingerprint capture, and barrier settlement on cancellation.
 */

import { existsSync } from "node:fs";
import { memberWorktreesDir, type OrdonPaths } from "../project/paths.js";
import { authorizeShellCommand, deriveExecutionPolicy } from "../rack/worktree-guard.js";
import { actingSuperiorOfDepartment, isSameOrDirectChildDepartment } from "../team/department.js";
import type { Member, Team } from "../team/types.js";
import {
	BG_TASK_MAX_CONCURRENT_LEAF,
	BG_TASK_MAX_CONCURRENT_PER_OWNER,
	captureBgGitSnapshot,
	type BgTaskActionResult,
	type BgTaskManager,
} from "./bg-tasks.js";
import { ownWorkflow, readWorkflowLedgerDegraded } from "./graph-store.js";
import type { AssignedTaskRecord, BgTaskRequestParams } from "./runtime-types.js";
import type { BufferedReceipt, WaitBarrierManager } from "./wait-barrier.js";
import { isDepartmentWorktree, isSnapshotWorktree, type WorktreeRecord } from "./worktree.js";
import { computeWorktreeContentFingerprint } from "./worktree-fingerprint.js";

export interface BgTaskExecHost {
	readonly cwd: string;
	readonly paths: OrdonPaths;
	readonly team: Team;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	readonly closing: boolean;
	readonly stopped: boolean;
	readonly isPaused: boolean;
	readonly sandboxed: boolean;
	readonly bgTasks: BgTaskManager;
	readonly waitBarriers: WaitBarrierManager;
	reload(): Team;
	reloadAssignedTasks(): void;
	worktreeOf(id: string): WorktreeRecord | undefined;
	departmentWorktreeOf(department: string): WorktreeRecord | undefined;
	resolveWorktreeDepartment(wt: WorktreeRecord): string | undefined;
	memberDirOf?(member: string): string | undefined;
	blockedFromEditing(): string | undefined;
	shellGate(command: string, sandboxed?: boolean): { allow: boolean; argv?: string[] };
	noteAcknowledgedBgTask(bgTaskId: string): void;
	deliverBarrierRelease(
		entry: { owner: string; text: string | undefined; collected: readonly BufferedReceipt[] },
		triggerId: string,
	): void;
	onChange(): void;
	checkWaitStalls(skipOwners?: ReadonlySet<string>): void;
	retryDeferredTemporaryReleases(owner: string): Promise<unknown>;
}

/**
 * Resolve a `bg_task` `wfId` / `taskId` reference to its live worktree:
 * 1) direct worktree lookup (`wf-*`, `dept-*`, or legacy `t-*`);
 * 2) active workflow's `worktreeId` in `workflows.json`;
 * 3) running step task's `worktreeId ?? workflowId` reverse-lookup in `tasks.json`.
 */
export function resolveBgTaskWorktree(
	host: Pick<BgTaskExecHost, "paths" | "assignedTasks" | "worktreeOf" | "reloadAssignedTasks">,
	ref: string,
): WorktreeRecord | undefined {
	const direct = host.worktreeOf(ref);
	if (direct) return direct;
	const wfRead = readWorkflowLedgerDegraded(host.paths);
	const wf = wfRead.ok ? ownWorkflow(wfRead.ledger, ref) : undefined;
	if (wf?.worktreeId) {
		const byWf = host.worktreeOf(wf.worktreeId);
		if (byWf) return byWf;
	}
	host.reloadAssignedTasks();
	const rec = host.assignedTasks.get(ref);
	const linkedId = rec?.worktreeId ?? rec?.workflowId;
	if (linkedId) {
		const byStep = host.worktreeOf(linkedId);
		if (byStep) return byStep;
	}
	return undefined;
}

/** Execute a managed asynchronous background command (`bg_task`) for Boss, Managers, or leaf members. */
export function runBgTaskForHost(
	host: BgTaskExecHost,
	owner: string,
	params: BgTaskRequestParams,
	actorGeneration?: number,
): BgTaskActionResult {
	if (host.closing || host.stopped) {
		return { ok: false, text: "ordon is shut down" };
	}
	host.reload();
	const isBoss = owner === "boss";
	let member: Member | undefined;
	if (!isBoss) {
		member = host.team.members[owner];
		if (!member) {
			return { ok: false, text: `Refused: unknown member "${owner}".` };
		}
		if (actorGeneration !== undefined && (member.generation ?? 1) !== actorGeneration) {
			return { ok: false, text: "Member session has expired or its generation is stale." };
		}
	}
	const isLeaf = Boolean(member && member.role !== "manager");

	const action = params.action ?? (params.command?.trim() ? "start" : isLeaf ? "status" : "list");
	if (action === "list") {
		return host.bgTasks.list(owner);
	}
	if (action === "status") {
		const targetId = params.id?.trim() || (isLeaf ? host.bgTasks.latestIdOf(owner) : undefined);
		if (!targetId) {
			return isLeaf
				? { ok: true, text: "[BG TASKS]\nNo running or recent background tasks.", runningIds: [] }
				: { ok: false, text: 'Refused: bg_task status requires id (call bg_task({ action: "list" }) to see ids).' };
		}
		const res = host.bgTasks.status(owner, targetId, params.tailLines);
		if (res.ok && res.task && res.task.status !== "running" && res.task.status !== "queued") {
			host.noteAcknowledgedBgTask(res.task.id);
		}
		return res;
	}
	if (action === "cancel") {
		const targetId = params.id?.trim() || (isLeaf ? host.bgTasks.runningIdsOf(owner)[0] : undefined);
		if (!targetId) {
			return isLeaf
				? { ok: false, text: "No active background task to cancel.", runningIds: [] }
				: { ok: false, text: "Refused: bg_task cancel requires id." };
		}
		const res = host.bgTasks.cancel(owner, targetId);
		if (res.ok) {
			host.noteAcknowledgedBgTask(targetId);
			const wokenOwners = new Set<string>();
			for (const entry of host.waitBarriers.settle(new Set([targetId]), "cancelled")) {
				wokenOwners.add(entry.owner);
				host.deliverBarrierRelease(entry, targetId);
			}
			host.onChange();
			host.checkWaitStalls(wokenOwners);
			// Cancelled tasks never emit onComplete, so retry any temporary release they were holding.
			void host.retryDeferredTemporaryReleases(owner);
		}
		return res;
	}

	if (host.isPaused) {
		return { ok: false, code: "PAUSED", text: "The team is paused; call resume (or /ordon resume) before starting a background task." };
	}
	const command = params.command?.trim() ?? "";
	if (!command) {
		return { ok: false, text: "Refused: bg_task start requires a non-empty command." };
	}

	let targetDir = host.cwd;
	let dirLabel = "root";
	let boundTaskId: string | undefined;
	let sandboxArgv: string[] | undefined;
	let execCommand: string | undefined;

	const cleanSnapshotId = params.snapshotId?.trim() || undefined;
	const cleanRef = params.wfId?.trim() || params.taskId?.trim() || undefined;
	if (cleanSnapshotId && cleanRef && cleanSnapshotId !== cleanRef) {
		return { ok: false, text: "Refused: pass either snapshotId or wfId, not both." };
	}
	const resolveLabel = (wt: WorktreeRecord, fallback: string): string =>
		isSnapshotWorktree(wt)
			? `snap:${wt.taskId}`
			: isDepartmentWorktree(wt)
				? `dept:${wt.department ?? fallback}`
				: wt.taskId.startsWith("wf-")
					? `wf:${wt.taskId}`
					: `task:${wt.taskId}`;

	if (isBoss) {
		if (cleanSnapshotId) {
			const wt = host.worktreeOf(cleanSnapshotId);
			if (!wt || !existsSync(wt.path)) {
				return { ok: false, text: `Refused: integration snapshot "${cleanSnapshotId}" does not exist.` };
			}
			if (!isSnapshotWorktree(wt)) {
				return {
					ok: false,
					text: `Refused: "${cleanSnapshotId}" is not an integration snapshot (pass wfId for workflow or department worktrees).`,
				};
			}
			targetDir = wt.path;
			dirLabel = `snap:${wt.taskId}`;
			boundTaskId = wt.taskId;
		} else if (cleanRef) {
			const wt = resolveBgTaskWorktree(host, cleanRef);
			if (!wt || !existsSync(wt.path)) {
				return { ok: false, text: `Refused: worktree for "${cleanRef}" does not exist.` };
			}
			targetDir = wt.path;
			dirLabel = resolveLabel(wt, cleanRef);
			boundTaskId = wt.taskId;
		}
		const blocked = host.blockedFromEditing();
		if (blocked) {
			const gate = host.shellGate(command, host.sandboxed);
			if (!gate.allow) {
				return { ok: false, code: "EMPTY_TEAM_BOOTSTRAP", text: blocked };
			}
			sandboxArgv = gate.argv;
			if (dirLabel === "root") dirLabel = "root (read-only)";
		}
	} else {
		if (isLeaf) {
			if (cleanSnapshotId || cleanRef) {
				return {
					ok: false,
					text: "Refused: leaf roles cannot pass wfId or snapshotId to bg_task; commands always run in your current bound workspace.",
				};
			}
			host.reloadAssignedTasks();
			const ownOpen = [...host.assignedTasks.values()]
				.filter((rec) => rec.target === member!.name && (rec.state === "active" || rec.state === "pending_review"))
				.sort((a, b) => (a.state === "active" ? 0 : 1) - (b.state === "active" ? 0 : 1));
			const current = ownOpen[0];
			const wtRef = current?.worktreeId ?? current?.workflowId;
			const boundWt = wtRef ? host.worktreeOf(wtRef) : undefined;
			if (boundWt && existsSync(boundWt.path)) {
				targetDir = boundWt.path;
				dirLabel = resolveLabel(boundWt, wtRef ?? member!.name);
				boundTaskId = boundWt.taskId;
			} else {
				const liveDir = host.memberDirOf?.(member!.name);
				if (liveDir && liveDir !== host.cwd && existsSync(liveDir)) {
					targetDir = liveDir;
					dirLabel = `workspace:${member!.name}`;
				} else if (
					member!.role === "reviewer" ||
					member!.role === "explorer" ||
					current?.readOnly === true ||
					!current ||
					current.state !== "active"
				) {
					dirLabel = "root (read-only)";
				}
			}
		} else {
			const mgr = member!;
			const mgrDept = (mgr.department ?? "").trim();
			if (cleanSnapshotId) {
				const wt = host.worktreeOf(cleanSnapshotId);
				if (!wt || !existsSync(wt.path)) {
					return { ok: false, text: `Refused: integration snapshot "${cleanSnapshotId}" does not exist.` };
				}
				if (!isSnapshotWorktree(wt)) {
					return {
						ok: false,
						text: `Refused: "${cleanSnapshotId}" is not an integration snapshot (pass wfId for workflow or department worktrees).`,
					};
				}
				const wtDept = host.resolveWorktreeDepartment(wt) ?? "";
				const authorized = wt.owner === mgr.name || Boolean(mgrDept && wtDept && wtDept === mgrDept);
				if (!authorized) {
					return { ok: false, text: `Refused: integration snapshot "${cleanSnapshotId}" is outside your department's scope.` };
				}
				targetDir = wt.path;
				dirLabel = `snap:${wt.taskId}`;
				boundTaskId = wt.taskId;
			} else if (cleanRef) {
				const wt = resolveBgTaskWorktree(host, cleanRef);
				if (!wt || !existsSync(wt.path)) {
					return { ok: false, text: `Refused: worktree for "${cleanRef}" does not exist.` };
				}
				const wtDept = host.resolveWorktreeDepartment(wt) ?? "";
				const inDeptScope = Boolean(
					mgrDept &&
						wtDept &&
						(wtDept === mgrDept ||
							isSameOrDirectChildDepartment(host.team, wtDept, mgrDept) ||
							actingSuperiorOfDepartment(host.team, wtDept) === mgr.name),
				);
				const authorized = wt.assigner === mgr.name || wt.owner === mgr.name || inDeptScope;
				if (!authorized) {
					return { ok: false, text: `Refused: worktree "${cleanRef}" is outside your department's scope.` };
				}
				targetDir = wt.path;
				dirLabel = resolveLabel(wt, wtDept || mgrDept);
				boundTaskId = wt.taskId;
			} else {
				const deptWt = mgrDept ? host.departmentWorktreeOf(mgrDept) : undefined;
				if (deptWt && existsSync(deptWt.path)) {
					targetDir = deptWt.path;
					dirLabel = `dept:${mgrDept}`;
					boundTaskId = deptWt.taskId;
				} else if (captureBgGitSnapshot(host.cwd).isGit) {
					const gate = host.shellGate(command, host.sandboxed);
					if (!gate.allow) {
						return {
							ok: false,
							text: 'Refused: your department has no active worktree yet, so running potentially mutating commands in the root repository is blocked. Call worktree({ action: "init" }) first, or run a read-only command.',
						};
					}
					sandboxArgv = gate.argv;
					dirLabel = "root (read-only)";
				}
			}
		}
		// `bg_task` runs host-side in `targetDir`, bypassing the member's `tool_call` guard. Route through the
		// shared execution policy chokepoint so isolation, read-only, and delivered-frozen invariants are derived
		// atomically from the live task ledger identically to Rack `tool_call`.
		const ownWorktreesDir = memberWorktreesDir(host.paths, member!.name, member!.generation ?? 1, member!.sessionFile);
		const policy = deriveExecutionPolicy({
			actor: { kind: "member", name: member!.name, role: member!.role, generation: member!.generation ?? 1 },
			cwd: targetDir,
			repoRoot: host.cwd,
			teamName: host.paths.teamName,
			hasWorktreeLock: true,
			...(boundTaskId ? { boundTaskId } : {}),
			ownWorktreesDir,
			openTasks: [...host.assignedTasks.values()],
			forceReadOnlyRoot: dirLabel === "root (read-only)",
			// Always honor `host.sandboxed` for read-only modes (pre-worktree root, active readOnly task, and
			// delivered-frozen worktrees) so tests / read-only scripts run inside the kernel bwrap sandbox with
			// credential masks instead of executing unsandboxed on the host.
			enableReadonlySandbox: host.sandboxed,
			enableWorktreeSandbox: host.sandboxed,
		});
		const auth = authorizeShellCommand(policy, command, { applyEnvPrefix: true });
		if (!auth.allow) {
			return { ok: false, text: auth.reason };
		}
		if (auth.command !== command) {
			execCommand = auth.command;
		}
		if (auth.sandboxArgv) {
			sandboxArgv = auth.sandboxArgv;
		}
	}

	const computeFingerprint = boundTaskId ? () => computeWorktreeContentFingerprint(targetDir) : undefined;
	const startFingerprint = computeFingerprint?.();
	const started = host.bgTasks.start({
		owner,
		...(member?.department ? { ownerDepartment: member.department } : {}),
		...(member ? { ownerGeneration: member.generation ?? 1 } : {}),
		command,
		...(execCommand ? { execCommand } : {}),
		...(params.label?.trim() ? { label: params.label.trim() } : {}),
		dir: targetDir,
		dirLabel,
		...(boundTaskId ? { taskId: boundTaskId } : {}),
		...(startFingerprint ? { startFingerprint } : {}),
		...(computeFingerprint ? { computeFingerprint } : {}),
		maxConcurrent: isLeaf ? BG_TASK_MAX_CONCURRENT_LEAF : BG_TASK_MAX_CONCURRENT_PER_OWNER,
		...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
		...(sandboxArgv ? { sandboxArgv } : {}),
	});
	if (started.ok) host.onChange();
	return started;
}
