/**
 * Unified, domain-agnostic cross-ledger state doctor & idempotent reconciler (`src/workflow/state-reconcile.ts`).
 *
 * Enforces lifecycle invariants across `tasks.json`, `workflows.json`, `workflow-history.jsonl`,
 * `task-history.jsonl`, and `worktree-index/`:
 * 1. Single authoritative owner: workflow step tasks (`rec.workflowId`) belong strictly to their workflow.
 * 2. Idempotent terminal propagation: archiving a workflow (`completed` | `cancelled`) leaves zero
 *    orphaned `pending_review` / `active` / `queued` step tasks blocking Boss root closure.
 * 3. Plan-then-apply preview: `inspectRuntimeStateForHost()` is 100% read-only; `reconcileRuntimeStateForHost()`
 *    defaults to preview (`apply: false`) and executes only safe deterministic repairs idempotently when
 *    `apply: true` is passed (never silently deleting worktrees/branches that may hold unmerged commits).
 * 4. Lock discipline: every history/worktree/FS scan runs strictly OUTSIDE `withStateLock`.
 */

import { existsSync } from "node:fs";
import type { OrdonLanguage } from "../i18n/index.js";
import { appendCrashLog } from "../project/crash-log.js";
import type { Team } from "../team/types.js";
import { isWorkflowQuiescent, type GraphWorkflowRecord } from "./graph-model.js";
import { ownWorkflow, readWorkflowHistoryMap, readWorkflowLedgerStrict } from "./graph-store.js";
import { hasPendingExternal, resolveWorkflowEffectiveActor } from "./graph/context.js";
import { executeEffects } from "./graph/effects.js";
import {
	classifyOrphanWorkflowStepTask,
	closeOrphanedWorkflowStepTasksForHost,
	flushUnsettledUsageMetric,
	recordReconciledTaskHistory,
	type CloseOrphanedWorkflowTasksResult,
} from "./graph/orphan-tasks.js";
import {
	reconcileGhostAgentNodesForHost,
	reconcileRunningWorkflowEdgesForHost,
	reconcileTerminalWorkflowForHost,
	terminalArchiveBlockedBy,
} from "./graph/reconcile.js";
import { newEffects } from "./graph/transitions.js";
import type { WorkflowEngineHooks } from "./graph/types.js";
import type { AssignedTaskRecord, RuntimeHost } from "./runtime-types.js";
import { readTaskHistoryMap } from "./task-history.js";
import { clearTaskRun } from "./task-journal.js";
import { readTaskLedger } from "./task-store.js";
import { claimOwnerAlive } from "./tasks/recovery.js";
import { isCommitAncestorOf, isDepartmentWorktree, retargetWorktreeRecord } from "./worktree.js";

export { closeOrphanedWorkflowStepTasksForHost, type CloseOrphanedWorkflowTasksResult };

export type StateReconcileFindingCode =
	| "WORKFLOW_LEDGER_CORRUPT"
	| "ORPHAN_ARCHIVED_WF_TASK"
	| "SUPERSEDED_WF_STEP_TASK"
	| "ORPHAN_MISSING_WF_TASK"
	| "TERMINAL_UNARCHIVED_WF"
	| "QUIESCENT_RUNNING_WF"
	| "GHOST_RUNNING_NODE"
	| "STALE_DELIVERED_AUTO_CLOSE_TASK"
	| "ORPHAN_WORKTREE_CLAIM"
	| "WORKTREE_MISSING_DIR"
	| "WORKFLOW_OWNERSHIP_DRIFT"
	| "ROOT_BLOCKED_BY_ORPHANS";

export interface StateReconcileFinding {
	code: StateReconcileFindingCode;
	severity: "error" | "warn";
	autoFixable: boolean;
	subjectKind: "task" | "workflow" | "worktree";
	subjectId: string;
	workflowId?: string;
	summary: string;
	summaryZh: string;
	plannedChange: string;
	plannedChangeZh: string;
}

export interface StateReconcileReport {
	checkedAt: number;
	findings: StateReconcileFinding[];
	counts: {
		total: number;
		autoFixable: number;
		manual: number;
	};
}

export interface StateReconcileResult {
	applied: boolean;
	before: StateReconcileReport;
	after: StateReconcileReport;
	appliedCount: number;
	actions: Array<{ en: string; zh: string }>;
}

/**
 * Resolve the authoritative current department-manager owner for cross-ledger drift checks.
 * Uses `resolveWorkflowEffectiveActor` so normal manager replacement (`m1 -> m2`) keeps tasks and worktrees
 * bound to the sitting manager `m2` instead of reverting them to historical `wf.owner` (`m1`).
 * Returns `undefined` when the workflow is root-owned or when `wf.ownerDepartment` is currently vacant
 * (vacant departments route via acting-superior handover rather than rewriting task assigners).
 */
function resolveExpectedWorkflowOwnership(
	team: Team,
	wf: Pick<GraphWorkflowRecord, "owner" | "ownerDepartment">,
): { owner: string; department: string } | undefined {
	const dept = (wf.ownerDepartment ?? "").trim();
	if (wf.owner === "boss" || !dept) return undefined;
	const effectiveOwner = resolveWorkflowEffectiveActor(team, wf);
	if (effectiveOwner === "boss") return undefined;
	const member = team.members[effectiveOwner];
	if (!member || (member.department ?? "").trim() !== dept) return undefined;
	return { owner: effectiveOwner, department: dept };
}

/**
 * Pure read-only inspection across `tasks.json`, `workflows.json`, `workflow-history.jsonl`,
 * `task-history.jsonl`, and `worktree-index/`. Never mutates any file or lock-protected state.
 */
export function inspectRuntimeStateForHost(host: RuntimeHost): StateReconcileReport {
	const checkedAt = Date.now();
	const findings: StateReconcileFinding[] = [];
	host.reloadAssignedTasks();

	let liveTasks: Map<string, AssignedTaskRecord>;
	try {
		liveTasks = readTaskLedger(host.paths);
	} catch (error) {
		findings.push({
			code: "ORPHAN_MISSING_WF_TASK",
			severity: "error",
			autoFixable: false,
			subjectKind: "task",
			subjectId: "tasks.json",
			summary: `Task ledger unreadable: ${(error as Error).message}`,
			summaryZh: `任务账本无法读取：${(error as Error).message}`,
			plannedChange: "Manual repair required before reconciliation",
			plannedChangeZh: "需先手动修复账本文件后再执行协调",
		});
		return {
			checkedAt,
			findings,
			counts: { total: findings.length, autoFixable: 0, manual: findings.length },
		};
	}

	let wfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
	try {
		wfLedger = readWorkflowLedgerStrict(host.paths);
	} catch (error) {
		findings.push({
			code: "WORKFLOW_LEDGER_CORRUPT",
			severity: "error",
			autoFixable: false,
			subjectKind: "workflow",
			subjectId: "workflows.json",
			summary: `Workflow ledger unreadable: ${(error as Error).message}`,
			summaryZh: `工作流账本无法读取：${(error as Error).message}`,
			plannedChange: "Manual repair required before reconciliation",
			plannedChangeZh: "需先手动修复工作流账本文件后再执行协调",
		});
		return {
			checkedAt,
			findings,
			counts: { total: findings.length, autoFixable: 0, manual: findings.length },
		};
	}
	const wfHistory = readWorkflowHistoryMap(host.paths);
	const taskHistory = (() => {
		try {
			return readTaskHistoryMap(host.paths, true);
		} catch {
			return new Map();
		}
	})();

	const autoFixableOrphanTaskIds = new Set<string>();

	// 1. Inspect `tasks.json` rows for orphaned/superseded workflow steps, stale delivered auto-close rows, and dead worktree claims.
	for (const rec of liveTasks.values()) {
		if (rec.workflowId) {
			const cls = classifyOrphanWorkflowStepTask(host, rec, wfLedger.workflows, wfHistory, {
				allowReportedInFlight: true,
			});
			if (cls && "manualMissing" in cls) {
				findings.push({
					code: "ORPHAN_MISSING_WF_TASK",
					severity: "warn",
					autoFixable: false,
					subjectKind: "task",
					subjectId: rec.taskId,
					workflowId: rec.workflowId,
					summary: `Task ${rec.taskId} (${rec.state}) references workflow ${rec.workflowId}, which is absent from both workflows.json and workflow-history.jsonl`,
					summaryZh: `任务 ${rec.taskId}（${rec.state}）引用的工作流 ${rec.workflowId} 在在途账本和归档历史中均不存在`,
					plannedChange: "Manual inspection required (undelivered task with unknown workflow)",
					plannedChangeZh: "需人工核对（未交付且所属工作流缺失）",
				});
			} else if (cls) {
				autoFixableOrphanTaskIds.add(rec.taskId);
				const code: StateReconcileFindingCode =
					cls.reason === "archived_workflow"
						? "ORPHAN_ARCHIVED_WF_TASK"
						: cls.reason === "superseded_step"
							? "SUPERSEDED_WF_STEP_TASK"
							: "ORPHAN_MISSING_WF_TASK";
				findings.push({
					code,
					severity: "error",
					autoFixable: true,
					subjectKind: "task",
					subjectId: rec.taskId,
					workflowId: rec.workflowId,
					summary: cls.detail,
					summaryZh: cls.detailZh,
					plannedChange: `tasks.json: close ${rec.taskId} (${rec.state}) -> task-history.jsonl (${cls.outcome})`,
					plannedChangeZh: `tasks.json：关闭 ${rec.taskId}（${rec.state}）并幂等归档至 task-history.jsonl（${cls.outcome}）`,
				});
			}
			continue;
		}

		// Non-workflow delivered explorer / reviewOf task stranded in tasks.json after crash/reload.
		const member = host.team.members[rec.target];
		const shouldAutoCloseDelivered =
			rec.reportedDone === true &&
			!host.pending.has(rec.taskId) &&
			(member?.role === "explorer" || Boolean(rec.reviewOf));
		if (shouldAutoCloseDelivered) {
			findings.push({
				code: "STALE_DELIVERED_AUTO_CLOSE_TASK",
				severity: "warn",
				autoFixable: true,
				subjectKind: "task",
				subjectId: rec.taskId,
				summary: `Delivered ${member?.role === "explorer" ? "explorer" : "review"} task ${rec.taskId} remained open (${rec.state}) without an active turn`,
				summaryZh: `已交付的${member?.role === "explorer" ? "探索" : "审查"}任务 ${rec.taskId} 在回合结束后仍滞留为 ${rec.state}`,
				plannedChange: `tasks.json: archive ${rec.taskId} -> task-history.jsonl (done) and remove`,
				plannedChangeZh: `tasks.json：将 ${rec.taskId} 归档至 task-history.jsonl（done）并移除`,
			});
		}

		// Dead worktreeClaim without active run.
		if (
			rec.worktreeClaim &&
			!rec.run &&
			!host.pending.has(rec.taskId) &&
			!claimOwnerAlive(rec.worktreeClaim, host.instanceId)
		) {
			findings.push({
				code: "ORPHAN_WORKTREE_CLAIM",
				severity: "warn",
				autoFixable: true,
				subjectKind: "task",
				subjectId: rec.taskId,
				summary: `Task ${rec.taskId} holds a stale worktreeClaim from dead process/instance`,
				summaryZh: `任务 ${rec.taskId} 仍持有已退出进程/实例遗留的 worktreeClaim 占用`,
				plannedChange: `tasks.json: clear stale worktreeClaim on ${rec.taskId}`,
				plannedChangeZh: `tasks.json：清理 ${rec.taskId} 上失效的 worktreeClaim`,
			});
		}
	}

	// Highlight if any Boss root task is currently blocked by auto-fixable orphan workflow steps.
	const bossRoots = [...liveTasks.values()].filter((r) => r.target === "boss");
	if (bossRoots.length > 0 && autoFixableOrphanTaskIds.size > 0) {
		for (const root of bossRoots) {
			const blockingOrphans = [...liveTasks.values()].filter(
				(r) =>
					autoFixableOrphanTaskIds.has(r.taskId) &&
					(r.rootTaskId === root.taskId ||
						r.parentTaskId === root.taskId ||
						(bossRoots.length === 1 && !r.rootTaskId && !r.parentTaskId)),
			);
			if (blockingOrphans.length > 0) {
				const ids = blockingOrphans.map((r) => r.taskId).join(", ");
				findings.push({
					code: "ROOT_BLOCKED_BY_ORPHANS",
					severity: "error",
					autoFixable: true,
					subjectKind: "task",
					subjectId: root.taskId,
					summary: `Boss root task ${root.taskId} is blocked from closing by ${blockingOrphans.length} orphaned workflow step(s): ${ids}`,
					summaryZh: `Boss 根任务 ${root.taskId} 被 ${blockingOrphans.length} 个已归档/过时工作流残留子任务阻塞结单：${ids}`,
					plannedChange: `unblock ${root.taskId} automatically once orphan step row(s) are closed`,
					plannedChangeZh: `清理上述残留子任务后自动解除根任务 ${root.taskId} 的结单阻塞`,
				});
			}
		}
	}

	// 2. Inspect `workflows.json` for terminal-but-unarchived rows, quiescent running rows, ghost running nodes, and missing worktrees.
	const teamForInspect = host.reload();
	for (const wf of Object.values(wfLedger.workflows)) {
		if (wf.status === "completed" || wf.status === "cancelled") {
			const blockedBy = terminalArchiveBlockedBy(host, wf);
			findings.push({
				code: "TERMINAL_UNARCHIVED_WF",
				severity: "warn",
				autoFixable: true,
				subjectKind: "workflow",
				subjectId: wf.id,
				workflowId: wf.id,
				summary: blockedBy
					? `Workflow ${wf.id} is ${wf.status} in workflows.json but cannot archive yet (${blockedBy})`
					: `Workflow ${wf.id} is ${wf.status} in workflows.json but not yet archived to workflow-history.jsonl`,
				summaryZh: blockedBy
					? `工作流 ${wf.id} 已标记 ${wf.status} 但尚不能归档（${blockedBy}）`
					: `工作流 ${wf.id} 已处于终态 ${wf.status} 但尚未归档至 workflow-history.jsonl`,
				plannedChange: blockedBy
					? `workflows.json: reset ${wf.id} to awaiting_settlement for safe retry`
					: `workflows.json -> workflow-history.jsonl: archive ${wf.id} (${wf.status})`,
				plannedChangeZh: blockedBy
					? `workflows.json：将 ${wf.id} 回退为 awaiting_settlement 以便安全重试`
					: `workflows.json -> workflow-history.jsonl：归档 ${wf.id}（${wf.status}）`,
			});
			continue;
		}

		const expectedOwnership = resolveExpectedWorkflowOwnership(teamForInspect, wf);
		if (wf.worktreeId) {
			const wt = host.worktreeOf(wf.worktreeId);
			if (wt && !isDepartmentWorktree(wt) && !existsSync(wt.path)) {
				findings.push({
					code: "WORKTREE_MISSING_DIR",
					severity: "error",
					autoFixable: false,
					subjectKind: "worktree",
					subjectId: wf.worktreeId,
					workflowId: wf.id,
					summary: `Workflow ${wf.id} tracks pipeline worktree ${wf.worktreeId}, but directory ${wt.path} is missing on disk`,
					summaryZh: `工作流 ${wf.id} 绑定的流水线工作树 ${wf.worktreeId} 目录已丢失（${wt.path}）`,
					plannedChange:
						'Manual action required: restore worktree or cancel with finish_wf({ outcome: "cancelled" })',
					plannedChangeZh: '需手动处理：恢复工作树目录，或用 finish_wf({ outcome: "cancelled" }) 明确废弃',
				});
			} else if (wt && !isDepartmentWorktree(wt) && expectedOwnership) {
				const deptWt = host.worktrees.departmentWorktreeOf(expectedOwnership.department);
				if (
					deptWt &&
					existsSync(deptWt.path) &&
					(wt.department !== expectedOwnership.department ||
						wt.parentTaskId !== deptWt.taskId ||
						wt.base !== deptWt.branch)
				) {
					const ancOk =
						!wt.baseCommit || isCommitAncestorOf(wt.root, wt.baseCommit, deptWt.branch) === "yes";
					findings.push({
						code: "WORKFLOW_OWNERSHIP_DRIFT",
						severity: "warn",
						autoFixable: ancOk,
						subjectKind: "worktree",
						subjectId: wt.taskId,
						workflowId: wf.id,
						summary: `Workflow ${wf.id} belongs to ${expectedOwnership.owner} (${expectedOwnership.department}) but worktree ${wt.taskId} still targets ${wt.parentTaskId ?? "root"} (${wt.base || "unknown"})`,
						summaryZh: `工作流 ${wf.id} 已归属 ${expectedOwnership.owner}（${expectedOwnership.department}），但工作树 ${wt.taskId} 仍指向 ${wt.parentTaskId ?? "主仓"}（${wt.base || "未知"}）`,
						plannedChange: ancOk
							? `worktree-index: retarget ${wt.taskId} -> ${deptWt.taskId} (${deptWt.branch})`
							: `Manual action required: sync ${deptWt.taskId} before retargeting ${wt.taskId}`,
						plannedChangeZh: ancOk
							? `worktree-index：将 ${wt.taskId} 合并目标对齐至 ${deptWt.taskId}（${deptWt.branch}）`
							: `需先同步 ${deptWt.taskId} 后再对齐 ${wt.taskId} 归属`,
					});
				}
			}
		}

		if (expectedOwnership) {
			for (const rec of liveTasks.values()) {
				if (rec.workflowId !== wf.id || rec.target === expectedOwnership.owner) continue;
				if (rec.assigner !== expectedOwnership.owner || rec.assignerDepartment !== expectedOwnership.department) {
					findings.push({
						code: "WORKFLOW_OWNERSHIP_DRIFT",
						severity: "warn",
						autoFixable: true,
						subjectKind: "task",
						subjectId: rec.taskId,
						workflowId: wf.id,
						summary: `Step task ${rec.taskId} of ${wf.id} still lists assigner=${rec.assigner} (${rec.assignerDepartment || "root"}) instead of ${expectedOwnership.owner} (${expectedOwnership.department})`,
						summaryZh: `工作流 ${wf.id} 的步骤任务 ${rec.taskId} 仍记录派发方为 ${rec.assigner}（${rec.assignerDepartment || "主仓"}），与当前归属 ${expectedOwnership.owner}（${expectedOwnership.department}）不一致`,
						plannedChange: `tasks.json: rebind ${rec.taskId} assigner -> ${expectedOwnership.owner} (${expectedOwnership.department})`,
						plannedChangeZh: `tasks.json：将 ${rec.taskId} 派发方重绑至 ${expectedOwnership.owner}（${expectedOwnership.department}）`,
					});
				}
			}
		}

		if (wf.status !== "running") continue;

		for (const node of Object.values(wf.nodes)) {
			if (node.kind === "agent" && node.state === "running") {
				// A paused-deferred dispatch has no bound task by design; `/ordon resume` dispatches it.
				if (!node.taskId && node.pausedDispatch) continue;
				const tid = node.taskId;
				const liveRow = tid ? liveTasks.get(tid) : undefined;
				const inPending = Boolean(tid && host.pending.has(tid));
				if (!liveRow && !inPending) {
					const matchingRow = [...liveTasks.values()].find(
						(r) =>
							r.workflowId === wf.id &&
							r.workflowNodeId === node.id &&
							!node.historyTaskIds?.includes(r.taskId) &&
							!wf.drainingTasks?.some((d) => d.taskId === r.taskId),
					);
					const hist = tid ? taskHistory.get(tid) : undefined;
					findings.push({
						code: "GHOST_RUNNING_NODE",
						severity: "error",
						autoFixable: true,
						subjectKind: "workflow",
						subjectId: `${wf.id}/${node.id}`,
						workflowId: wf.id,
						summary: matchingRow
							? `Node ${wf.id}/${node.id} points to missing task ${tid ?? "(none)"} while live row ${matchingRow.taskId} exists`
							: hist
								? `Node ${wf.id}/${node.id} is still running, but its step task ${tid} already closed in task-history (${hist.outcome})`
								: `Node ${wf.id}/${node.id} is still running, but its step task ${tid ?? "(unbound)"} is missing`,
						summaryZh: matchingRow
							? `节点 ${wf.id}/${node.id} 指向缺失任务 ${tid ?? "（空）"}，但账本存在同节点任务 ${matchingRow.taskId}`
							: hist
								? `节点 ${wf.id}/${node.id} 仍为 running，但其步骤任务 ${tid} 已在 task-history 中关闭（${hist.outcome}）`
								: `节点 ${wf.id}/${node.id} 仍为 running，但其步骤任务 ${tid ?? "（未绑定）"} 已丢失`,
						plannedChange: matchingRow
							? `workflows.json: rebind ${wf.id}/${node.id}.taskId -> ${matchingRow.taskId}`
							: hist?.outcome === "done"
								? `workflows.json: replay done settlement for ${wf.id}/${node.id}`
								: `workflows.json: mark ${wf.id}/${node.id} blocked with diagnostic reason`,
						plannedChangeZh: matchingRow
							? `workflows.json：将 ${wf.id}/${node.id}.taskId 重绑至 ${matchingRow.taskId}`
							: hist?.outcome === "done"
								? `workflows.json：重放 ${wf.id}/${node.id} 的 done 交付推进`
								: `workflows.json：将 ${wf.id}/${node.id} 标记为 blocked 并附带原因`,
					});
				}
			}
		}

		if (
			isWorkflowQuiescent(wf) &&
			!hasPendingExternal(host, wf, { liveLedger: wfLedger, wfHist: wfHistory, taskHist: taskHistory })
		) {
			findings.push({
				code: "QUIESCENT_RUNNING_WF",
				severity: "error",
				autoFixable: true,
				subjectKind: "workflow",
				subjectId: wf.id,
				workflowId: wf.id,
				summary: `Workflow ${wf.id} is still "running" even though all nodes are terminal and no external dependencies remain`,
				summaryZh: `工作流 ${wf.id} 所有节点均已到达终态且无外部依赖，但工作流状态仍卡在 running`,
				plannedChange: `workflows.json: settle quiescence for ${wf.id} (awaiting_settlement / completed / blocked)`,
				plannedChangeZh: `workflows.json：为 ${wf.id} 补跑静默结算（转为 awaiting_settlement / completed / blocked）`,
			});
		}
	}

	const autoFixable = findings.filter((f) => f.autoFixable).length;
	return {
		checkedAt,
		findings,
		counts: {
			total: findings.length,
			autoFixable,
			manual: findings.length - autoFixable,
		},
	};
}

/**
 * Preview (`apply: false`, default) or apply (`apply: true`) all safe deterministic state reconciliations
 * idempotently across `tasks.json`, `workflows.json`, and history archives.
 */
export async function reconcileRuntimeStateForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	options: { apply?: boolean } = {},
): Promise<StateReconcileResult> {
	const before = inspectRuntimeStateForHost(host);
	if (options.apply !== true || before.counts.autoFixable === 0) {
		return {
			applied: false,
			before,
			after: before,
			appliedCount: 0,
			actions: [],
		};
	}

	const actions: Array<{ en: string; zh: string }> = [];

	// 1. Close orphaned / superseded workflow step tasks in `tasks.json`.
	const orphanClose = closeOrphanedWorkflowStepTasksForHost(host, { allowReportedInFlight: true });
	for (const item of orphanClose.closed) {
		actions.push({
			en: `Closed orphan step task ${item.taskId} (${item.workflowId} · ${item.reason}) -> task-history.jsonl (${item.outcome})`,
			zh: `已关闭孤立步骤任务 ${item.taskId}（${item.workflowId} · ${item.reason}）并归档至 task-history.jsonl（${item.outcome}）`,
		});
	}

	// 2. Close stranded delivered auto-close tasks (explorer / reviewOf) and clear dead worktreeClaim locks.
	let existingTaskHistory: ReadonlyMap<string, unknown>;
	try {
		existingTaskHistory = readTaskHistoryMap(host.paths, true);
	} catch {
		existingTaskHistory = new Map();
	}
	const deliveredAutoClosed: AssignedTaskRecord[] = [];
	const clearedClaims: string[] = [];
	try {
		host.mutateAssignedTasks((tasks, markDirty) => {
			for (const rec of [...tasks.values()]) {
				if (rec.workflowId || host.pending.has(rec.taskId)) continue;
				const member = host.team.members[rec.target];
				if (rec.reportedDone === true && (member?.role === "explorer" || Boolean(rec.reviewOf))) {
					deliveredAutoClosed.push({ ...rec });
					tasks.delete(rec.taskId);
					markDirty();
					continue;
				}
				if (rec.worktreeClaim && !rec.run && !claimOwnerAlive(rec.worktreeClaim, host.instanceId)) {
					clearTaskRun(rec);
					clearedClaims.push(rec.taskId);
					markDirty();
				}
			}
		});
	} catch (error) {
		host.onWarning(`State reconcile task-ledger pass skipped: ${(error as Error).message}`);
	}
	for (const rec of deliveredAutoClosed) {
		flushUnsettledUsageMetric(host, rec, "done");
		recordReconciledTaskHistory(host, rec, "done", existingTaskHistory, "Reconciled delivered auto-close task");
		void host.syncMemberContext(rec.target, false).catch(() => {});
		actions.push({
			en: `Archived stranded delivered task ${rec.taskId} -> task-history.jsonl (done)`,
			zh: `已归档滞留的已交付任务 ${rec.taskId} 至 task-history.jsonl（done）`,
		});
	}
	for (const tid of clearedClaims) {
		actions.push({
			en: `Cleared dead worktreeClaim on ${tid}`,
			zh: `已清理 ${tid} 上失效的 worktreeClaim`,
		});
	}

	// 3. Reconcile workflow ledger rows (terminal unarchived, ghost running nodes, external edges, quiescent running).
	let wfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
	try {
		wfLedger = readWorkflowLedgerStrict(host.paths);
	} catch (error) {
		host.onWarning(`State reconcile workflow-ledger pass skipped: ${(error as Error).message}`);
		const after = inspectRuntimeStateForHost(host);
		return {
			applied: actions.length > 0,
			before,
			after,
			appliedCount: actions.length,
			actions,
		};
	}
	for (const wf of Object.values(wfLedger.workflows)) {
		if (wf.status === "completed" || wf.status === "cancelled") {
			const archived = reconcileTerminalWorkflowForHost(host, hooks, wf);
			actions.push({
				en: archived
					? `Archived terminal workflow ${wf.id} (${wf.status}) -> workflow-history.jsonl`
					: `Reset incomplete terminal workflow ${wf.id} to awaiting_settlement`,
				zh: archived
					? `已将终态工作流 ${wf.id}（${wf.status}）归档至 workflow-history.jsonl`
					: `已将未完成清理的终态工作流 ${wf.id} 重置为 awaiting_settlement`,
			});
			continue;
		}
		if (wf.status !== "running") continue;

		const hadGhost = before.findings.some((f) => f.code === "GHOST_RUNNING_NODE" && f.workflowId === wf.id);
		if (hadGhost) {
			reconcileGhostAgentNodesForHost(host, hooks, wf);
			reconcileRunningWorkflowEdgesForHost(host, hooks, wf.id);
			actions.push({
				en: `Reconciled ghost running node(s) on ${wf.id}`,
				zh: `已协调工作流 ${wf.id} 上的幽灵运行节点`,
			});
		}

		let liveWf: ReturnType<typeof ownWorkflow>;
		try {
			liveWf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wf.id);
		} catch (error) {
			host.onWarning(`State reconcile skipped quiescence check for ${wf.id}: ${(error as Error).message}`);
			continue;
		}
		if (liveWf && liveWf.status === "running" && isWorkflowQuiescent(liveWf) && !hasPendingExternal(host, liveWf)) {
			try {
				host.markWorkflowEffectInFlight?.(wf.id, liveWf.owner, true);
				await executeEffects(host, hooks, wf.id, newEffects());
				actions.push({
					en: `Settled quiescent running workflow ${wf.id}`,
					zh: `已为静默卡住的工作流 ${wf.id} 补跑结算`,
				});
			} catch (error) {
				appendCrashLog({
					source: "state-reconcile",
					cwd: host.cwd,
					summary: `quiescence reconcile failed for ${wf.id}: ${(error as Error).message}`,
					error,
				});
			} finally {
				host.markWorkflowEffectInFlight?.(wf.id, liveWf.owner, false);
			}
		}
	}

	// 3b. Repair any cross-ledger ownership drift left by an interrupted department transfer.
	const teamForDrift = host.reload();
	const stepRebinds: Array<{ taskId: string; wfId: string; owner: string; dept: string; label: string; gen: number }> = [];
	for (const wf of Object.values(wfLedger.workflows)) {
		if (wf.status === "completed" || wf.status === "cancelled") continue;
		const expectedOwnership = resolveExpectedWorkflowOwnership(teamForDrift, wf);
		if (!expectedOwnership) continue;
		if (wf.worktreeId) {
			const wt = host.worktreeOf(wf.worktreeId);
			const deptWt = host.worktrees.departmentWorktreeOf(expectedOwnership.department);
			if (
				wt &&
				!isDepartmentWorktree(wt) &&
				existsSync(wt.path) &&
				deptWt &&
				existsSync(deptWt.path) &&
				(wt.department !== expectedOwnership.department ||
					wt.parentTaskId !== deptWt.taskId ||
					wt.base !== deptWt.branch) &&
				(!wt.baseCommit || isCommitAncestorOf(wt.root, wt.baseCommit, deptWt.branch) === "yes")
			) {
				const updated = retargetWorktreeRecord(
					wt,
					{
						department: expectedOwnership.department,
						assigner: expectedOwnership.owner,
						base: deptWt.branch,
						parentPath: deptWt.path,
						parentTaskId: deptWt.taskId,
					},
					{ teamName: host.paths.teamName },
				);
				if (updated) {
					actions.push({
						en: `Retargeted worktree ${wt.taskId} -> ${deptWt.taskId} (${deptWt.branch}) to match ${wf.id} ownership`,
						zh: `已将工作树 ${wt.taskId} 合并目标对齐至 ${deptWt.taskId}（${deptWt.branch}），与 ${wf.id} 归属一致`,
					});
				}
			}
		}
		const ownerMember = teamForDrift.members[expectedOwnership.owner];
		const ownerLabel = ownerMember?.codename ?? expectedOwnership.owner;
		const ownerGen = ownerMember?.generation ?? 1;
		for (const rec of host.assignedTasks.values()) {
			if (rec.workflowId !== wf.id || rec.target === expectedOwnership.owner) continue;
			if (rec.assigner !== expectedOwnership.owner || rec.assignerDepartment !== expectedOwnership.department) {
				stepRebinds.push({
					taskId: rec.taskId,
					wfId: wf.id,
					owner: expectedOwnership.owner,
					dept: expectedOwnership.department,
					label: ownerLabel,
					gen: ownerGen,
				});
			}
		}
	}
	if (stepRebinds.length > 0) {
		const rebindByTask = new Map(stepRebinds.map((item) => [item.taskId, item]));
		host.mutateAssignedTasks((tasks, markDirty) => {
			for (const [tid, item] of rebindByTask) {
				const rec = tasks.get(tid);
				if (!rec) continue;
				rec.assigner = item.owner;
				rec.assignerLabel = item.label;
				rec.assignerDepartment = item.dept;
				rec.assignerGeneration = item.gen;
				if (rec.run) rec.run.sender = item.label;
				host.rebindPendingAssigner(tid, {
					assigner: item.owner,
					sender: item.label,
					assignerDepartment: item.dept,
					assignerGeneration: item.gen,
				});
				markDirty();
			}
		});
		for (const item of stepRebinds) {
			actions.push({
				en: `Rebound step task ${item.taskId} (${item.wfId}) assigner -> ${item.owner} (${item.dept})`,
				zh: `已将步骤任务 ${item.taskId}（${item.wfId}）派发方重绑至 ${item.owner}（${item.dept}）`,
			});
		}
	}

	// Re-sweep in case archiving/settling a workflow just exposed any newly-archived step rows.
	const secondSweep = closeOrphanedWorkflowStepTasksForHost(host, { allowReportedInFlight: true });
	for (const item of secondSweep.closed) {
		actions.push({
			en: `Closed orphan step task ${item.taskId} (${item.workflowId} · ${item.reason}) -> task-history.jsonl (${item.outcome})`,
			zh: `已关闭孤立步骤任务 ${item.taskId}（${item.workflowId} · ${item.reason}）并归档至 task-history.jsonl（${item.outcome}）`,
		});
	}

	if (actions.length > 0) {
		hooks.onChange();
	}
	const after = inspectRuntimeStateForHost(host);
	return {
		applied: true,
		before,
		after,
		appliedCount: actions.length,
		actions,
	};
}

/** Format a bilingual human-readable report for `/ordon doctor` and `/ordon reconcile [--apply]`. */
export function formatStateReconcileReport(
	result: StateReconcileResult,
	lang: OrdonLanguage,
): string {
	const zh = lang === "zh";
	if (!result.applied) {
		const r = result.before;
		if (r.counts.total === 0) {
			return zh
				? "✓ Ordon 状态一致性检查通过：未发现异常（tasks.json / workflows.json / history / worktree 全部一致）。"
				: "✓ Ordon state doctor: all clear (0 issues across tasks.json, workflows.json, history, and worktrees).";
		}
		const lines: string[] = [
			zh
				? `Ordon 状态诊断（预览，未修改磁盘）：发现 ${r.counts.total} 项问题（${r.counts.autoFixable} 项可自动安全修复，${r.counts.manual} 项需人工处理）`
				: `Ordon state doctor (preview only, no files modified): ${r.counts.total} issue(s) (${r.counts.autoFixable} auto-fixable, ${r.counts.manual} manual)`,
		];
		for (const f of r.findings) {
			const tag = f.autoFixable ? (zh ? "[可修复]" : "[auto-fix]") : zh ? "[需人工]" : "[manual]";
			lines.push(`- ${tag} ${f.code} (${f.subjectId}): ${zh ? f.summaryZh : f.summary}`);
			lines.push(`  ${zh ? "预计变更" : "Planned"}: ${zh ? f.plannedChangeZh : f.plannedChange}`);
		}
		if (r.counts.autoFixable > 0) {
			lines.push(
				zh
					? "提示：确认以上预览变更无误后，执行 /ordon doctor --fix（或 /ordon reconcile --apply）执行幂等修复。"
					: "Hint: run /ordon doctor --fix (or /ordon reconcile --apply) to apply the safe auto-fixable changes above idempotently.",
			);
		}
		return lines.join("\n");
	}

	const lines: string[] = [
		zh
			? `Ordon 状态协调完成：执行 ${result.appliedCount} 项安全修复（修复前 ${result.before.counts.total} 项 -> 修复后剩余 ${result.after.counts.total} 项）`
			: `Ordon state reconcile complete: applied ${result.appliedCount} safe repair(s) (${result.before.counts.total} issue(s) before -> ${result.after.counts.total} remaining)`,
	];
	for (const a of result.actions) {
		lines.push(`  ✓ ${zh ? a.zh : a.en}`);
	}
	if (result.after.counts.total > 0) {
		lines.push(zh ? "剩余未自动处理项：" : "Remaining manual/unresolved item(s):");
		for (const f of result.after.findings) {
			lines.push(`  ! ${f.code} (${f.subjectId}): ${zh ? f.summaryZh : f.summary}`);
			lines.push(`    ${zh ? "建议" : "Next"}: ${zh ? f.plannedChangeZh : f.plannedChange}`);
		}
	}
	return lines.join("\n");
}
