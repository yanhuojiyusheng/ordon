import { existsSync } from "node:fs";
import type { StewardPaths } from "../../project/paths.js";
import type { RackPool } from "../../rack/host.js";
import { computeWorktreeContentDigest, computeWorktreeContentFingerprint } from "../acceptance-runner.js";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowLedgerDegraded, readWorkflowLedgerStrict } from "../graph-store.js";
import { isDeliveredAwaitingReview } from "../task-journal.js";
import { readTaskLedger } from "../task-store.js";
import { rebindVerificationEntriesAfterCheckpoint } from "../verification-store.js";
import {
	checkpointWorktreeCommit,
	inspectWorktreeDeliveryState,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	type BilingualMessage,
	type MergeTargetPlan,
	type WorktreeListResult,
	type WorktreeProbeFailure,
	type WorktreeRecord,
} from "../worktree.js";
import type { DeliveryTreeProvenance } from "../tree-provenance.js";
import type { IntegrationPreviewResult } from "../worktree-integration-preview.js";

/**
 * Whether the workflow engine still awaits this task's delivery for `workflowNodeId`.
 *
 * Mirrors `onWorkflowTaskDeliveredForHost()`'s routing gate: replay/recovery checkpoint commits must run only for the
 * delivery that really advances the DAG. A repeated replay after the node already advanced must never commit a later
 * step's in-progress files under this step's checkpoint message.
 */
export function workflowStepAwaitingDelivery(
	host: { paths: Pick<StewardPaths, "workflows"> },
	workflowId: string | undefined,
	workflowNodeId: string | undefined,
	taskId: string,
): boolean {
	if (!workflowId || !workflowNodeId) return false;
	const wfRead = readWorkflowLedgerDegraded(host.paths);
	const wf = wfRead.ok ? ownWorkflow(wfRead.ledger, workflowId) : undefined;
	if (!wf || wf.status !== "running") return false;
	const node = Object.hasOwn(wf.nodes, workflowNodeId) ? wf.nodes[workflowNodeId] : undefined;
	if (!node || node.kind !== "agent" || node.state !== "running") return false;
	if (node.historyTaskIds?.includes(taskId)) return false;
	if (node.taskId !== undefined && node.taskId !== taskId) return false;
	return true;
}

/**
 * Checkpoint-commit a shared pipeline worktree before a workflow step advances the DAG (identical to the live
 * deliver path): stages/commits only PROJECT_PATHS so sequential write steps observe a matching `worktreeStartCommit`.
 * Skipped for read-only steps, 0-token eval steps, department worktrees and missing directories; a failed commit is
 * reported as a warning instead of aborting the advance.
 */
export function checkpointSharedWorktreeForStep(input: {
	host: {
		worktreeOf(taskId: string): WorktreeRecord | undefined;
		onWarning(message: string): void;
		paths?: Pick<StewardPaths, "workflows" | "locks"> & Partial<Pick<StewardPaths, "root">>;
	};
	worktreeId: string | undefined;
	workflowId: string | undefined;
	workflowNodeId: string | undefined;
	workflowNodeKind: "work" | "gate" | "eval" | undefined;
	taskId: string | undefined;
	senderName: string;
	readOnly: boolean | undefined;
}): void {
	const { host, worktreeId, workflowId, workflowNodeId, workflowNodeKind, taskId, senderName, readOnly } = input;
	if (!worktreeId || readOnly || workflowNodeKind === "eval") return;
	const sharedWt = host.worktreeOf(worktreeId);
	if (!sharedWt || isDepartmentWorktree(sharedWt) || !existsSync(sharedWt.path)) return;
	const preFingerprint = computeWorktreeContentFingerprint(sharedWt.path);
	const preDigest = computeWorktreeContentDigest(sharedWt.path);
	const cp = checkpointWorktreeCommit(
		sharedWt.path,
		`steward(${workflowId ?? worktreeId}/${workflowNodeId ?? taskId ?? "step"}): ${senderName} checkpoint`,
	);
	if (!cp.ok) {
		host.onWarning(`Workflow ${workflowId ?? worktreeId} step checkpoint commit failed: ${cp.reason}`);
		return;
	}
	if (cp.committed && host.paths?.root && (preFingerprint || preDigest)) {
		const postFingerprint = computeWorktreeContentFingerprint(sharedWt.path);
		const postDigest = computeWorktreeContentDigest(sharedWt.path);
		const targetTaskIds = [taskId, workflowId].filter((id): id is string => Boolean(id?.trim()));
		if (targetTaskIds.length > 0 && (postFingerprint || postDigest)) {
			rebindVerificationEntriesAfterCheckpoint(
				{ root: host.paths.root, locks: host.paths.locks },
				targetTaskIds,
				{
					...(preFingerprint ? { preFingerprint } : {}),
					...(postFingerprint ? { postFingerprint } : {}),
					...(preDigest ? { preDigest } : {}),
					...(postDigest ? { postDigest } : {}),
				},
			);
		}
	}
	if (cp.mergeCompleted && workflowId && host.paths) {
		refreshWorkflowBaseSyncAfterMergeCompletion(host.paths, [workflowId], cp.head, host.onWarning);
	}
}

/**
 * Refresh a workflow's `baseSync` metadata once a pending sync merge completes inside the current round. Shared by the
 * deliver-path checkpoint commit and the explicit `worktree commit` path: clearing `conflictPending` / `conflicting` and
 * moving the recorded commit to the merge commit marks this round's gates as fresh again (settlement summaries stop
 * reporting CONFLICT PENDING). Workflow ids without a `baseSync` are ignored; a ledger write failure only warns.
 */
export function refreshWorkflowBaseSyncAfterMergeCompletion(
	paths: Pick<StewardPaths, "workflows" | "locks">,
	workflowIds: readonly string[],
	head: string | undefined,
	onWarning: (message: string) => void,
): void {
	const ids = [...new Set(workflowIds.filter((id) => Boolean(id?.trim())))];
	if (ids.length === 0) return;
	try {
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			const now = Date.now();
			for (const workflowId of ids) {
				const wf = ownWorkflow(ledger, workflowId);
				if (!wf?.baseSync) continue;
				wf.baseSync = {
					branch: wf.baseSync.branch,
					commit: head ? head.slice(0, 8) : wf.baseSync.commit,
					at: now,
					// Merge completed inside the current round before any downstream gates run, so gates in this round are fresh.
					afterRound: Math.min(wf.baseSync.afterRound, Math.max(0, wf.round - 1)),
				};
				wf.updatedAt = now;
				markDirty();
			}
		});
	} catch (error) {
		onWarning(
			`Workflow ${ids.join(", ")} baseSync metadata update after merge completion failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Concurrency window for lazy department main-branch creation: `git worktree add` usually takes a few hundred milliseconds; leave enough time for another front-end to land the directory and registration. */
export const DEPARTMENT_CREATE_WAIT_MS = 4_000;
export const DEPARTMENT_CREATE_POLL_MS = 150;
/** Per-task cap on employee-created experimental scratch worktrees. */
export const MAX_SCRATCH_WORKTREES_PER_TASK = 2;
/** Per-member total cap on experimental scratch worktrees across all open tasks. */
export const MAX_SCRATCH_WORKTREES_PER_MEMBER = 4;
/** Maximum concurrent disposable integration verification snapshots (`snap-*`) per owner (boss or manager). */
export const MAX_SNAPSHOT_WORKTREES_PER_OWNER = 3;

export interface CreateIntegrationSnapshotResult {
	ok: boolean;
	record?: WorktreeRecord;
	preview: IntegrationPreviewResult;
	evictedSnapshotId?: string;
	message: string;
	messageZh?: string;
}

/** Options for syncing a workflow (`wf-*`) or department (`dept-*`) worktree against its upstream baseline branch. */
export interface SyncWorktreeOptions {
	fromBranch?: string;
	/** Conflict handling: `"abort"` rolls back cleanly (default for `wf-*`), `"keep"` leaves conflict markers in the worktree (default for `dept-*`). */
	onConflict?: "abort" | "keep";
	/** When true, cleanly abort an in-progress sync merge (`MERGE_HEAD`) and restore the pre-sync checkpoint. */
	abort?: boolean;
}

/** Result of `WorktreeCoordinator.syncWorktree` / `StewardRuntime.syncWorktree`. */
export interface SyncWorktreeResult {
	ok: boolean;
	alreadyUpToDate?: boolean;
	aborted?: boolean;
	conflictAborted?: boolean;
	conflictKept?: boolean;
	conflicting?: string[];
	commit?: string;
	fromBranch?: string;
	fromCommit?: string;
	checkpointed?: boolean;
	message: string;
	messageZh?: string;
}

/** Result of `WorktreeCoordinator.commitWorktree` / `StewardRuntime.commitWorktree`. */
export interface CommitWorktreeResult {
	ok: boolean;
	taskId?: string;
	branch?: string;
	commit?: string;
	fullCommit?: string;
	filesCommitted?: string[];
	remainingDirty?: string[];
	remainingMore?: number;
	mergeCompleted?: boolean;
	message: string;
	messageZh?: string;
}

/** One receipt: `message` for the model (English), `messageZh` is the verbatim pre-migration Chinese original (command path only). */
export type WorktreeReply = {
	ok: boolean;
	cleanupIncomplete?: boolean;
	provenance?: DeliveryTreeProvenance;
	message: string;
	messageZh?: string;
};

export interface CoordinatorBinding {
	release: () => void;
	dir: string;
}

export interface CoordinatorState {
	readonly cwd: string;
	readonly paths: StewardPaths;
	readonly pool: RackPool;
	readonly writers: Map<string, string>;
	readonly boundWorktrees: Map<string, CoordinatorBinding>;
	readonly orphanedLocks: Set<() => void>;
	readonly displacedBindings: Map<string, CoordinatorBinding>;
	releaseOnce(binding: { release: () => void }): void;
	holdersOf(dir: string): string[];
	worktreeListDetailed(): WorktreeListResult;
	worktreeList(): WorktreeRecord[];
	worktreeOf(taskId: string): WorktreeRecord | undefined;
	departmentWorktreeOf(department: string): WorktreeRecord | undefined;
	releaseWorktree(member: string, options?: { requireConfirmed?: boolean }): Promise<string | undefined>;
}

/** Sync nap: lazy creation is a synchronous entry point, so a cross-process wait can only be a blocking poll (short window, failure path only, never on the hot path). */
export function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function msg(message: string, messageZh: string): { message: string; messageZh: string } {
	return { message, messageZh };
}

/**
 * Append the conflicting-file list only when the underlying reason does not already carry it: pending-state reasons embed the
 * same list, so appending unconditionally would print it twice in both English and Chinese.
 */
export function withConflictingFiles(reason: string, conflicting: readonly string[] | undefined, lang: "en" | "zh"): string {
	if (!conflicting?.length) return reason;
	const block = `${lang === "en" ? "\nconflicting files:" : "\n冲突文件："}\n${conflicting.map((file) => `- ${file}`).join("\n")}`;
	return reason.includes(block) ? reason : `${reason}${block}`;
}

/** Record failed Git probes as failed items: a batch whose worktree list could not be verified must never report itself as clean. */
export function appendListProbeFailures(
	failed: string[],
	failedZh: string[],
	failures: readonly WorktreeProbeFailure[],
	subject: string,
	subjectZh: string,
): void {
	for (const failure of failures) {
		const head = failure.subject ? `${failure.subject}: ` : `${subject}: `;
		const headZh = failure.subject ? `${failure.subject}：` : `${subjectZh}：`;
		failed.push(`${head}${failure.detail}`);
		failedZh.push(`${headZh}${failure.detailZh ?? failure.detail}`);
	}
}

/** The merge/drop verb, one per text set. */
export const MERGE_VERB: BilingualMessage = { en: "merge", zh: "合并" };
export const DROP_VERB: BilingualMessage = { en: "drop", zh: "丢弃" };

/** Members currently bound (resident) in the given directory. */
export function holdersOfDir(state: Pick<CoordinatorState, "boundWorktrees" | "pool">, dir: string): string[] {
	const holders: string[] = [];
	for (const [member, bound] of state.boundWorktrees) {
		if (bound.dir === dir) holders.push(member);
	}
	// A timed-out cwd switch can leave the child holding the shared lock while the in-memory binding was rolled back: the pool registration is
	// the remaining evidence of that residency, so it joins the holder set instead of letting the ghost lock block merge/drop forever.
	for (const [member, registered] of state.pool.memberDirRegistrations()) {
		if (registered === dir && !holders.includes(member)) holders.push(member);
	}
	return holders;
}

/** Registered directory of a member whose in-memory binding was rolled back, but still owned by a known worktree record. */
export function ghostDirOf(state: CoordinatorState, member: string): string | undefined {
	const dir = state.pool.memberDir(member);
	if (!dir || dir === state.cwd) return undefined;
	// Only a directory a worktree record still claims counts: resetting a stray registration in the main directory would drop an unrelated live session.
	return state.worktreeList().some((record) => record.path === dir) ? dir : undefined;
}

/** Whether the member is bound to, or still registered at, the given directory (ghost registrations included); `dir` defaults to any binding/registration. */
export function hasRegisteredDir(state: CoordinatorState, member: string, dir?: string): boolean {
	const bound = state.boundWorktrees.get(member)?.dir;
	const registered = state.pool.memberDir(member);
	if (dir === undefined) return bound !== undefined || registered !== undefined;
	return bound === dir || registered === dir;
}

/**
 * Subordinate worktrees targeting the given worktree as integration target (`parentTaskId` / `parentPath`): child department main branches or subordinate task isolation directories.
 * Once the parent worktree is merged away or dropped, these subordinates lose both baseline branch and merge target, so the subordinates must be wrapped up first.
 */
export function dependentWorktrees(
	state: CoordinatorState,
	taskId: string,
	records: WorktreeRecord[] = state.worktreeList(),
): WorktreeRecord[] {
	const record = records.find((entry) => entry.taskId === taskId);
	if (!record) return [];
	return records.filter(
		(entry) =>
			entry.taskId !== taskId &&
			!isSnapshotWorktree(entry) &&
			(entry.parentTaskId === taskId || (entry.parentPath !== undefined && entry.parentPath === record.path)),
	);
}

/**
 * Subordinate records rebuilt after an index loss carry only taskId and branch: `base` and `parentTaskId` are gone. They **may** still be
 * subordinates of that department branch, but no field proves it; and once the department branch is deleted these records permanently lose
 * their merge target (`mergeWorktree` refuses records without a baseline and never guesses a target). Refusing beats trading a guess for a "looks successful" cleanup.
 */
function unknownBaselineRefusal(
	state: CoordinatorState,
	record: WorktreeRecord | undefined,
	verb: BilingualMessage,
	records: readonly WorktreeRecord[],
): BilingualMessage | undefined {
	if (!record || !isDepartmentWorktree(record)) return undefined;
	const stateOf = (entry: WorktreeRecord) => entry.stateRoot ?? state.cwd;
	const unknowns = records.filter(
		(entry) =>
			entry.taskId !== record.taskId &&
			!isScratchWorktree(entry) &&
			!isSnapshotWorktree(entry) &&
			entry.base === "" &&
			stateOf(entry) === stateOf(record),
	);
	if (unknowns.length === 0) return undefined;
	const ids = unknowns.map((entry) => entry.taskId).join(", ");
	const idsZh = unknowns.map((entry) => entry.taskId).join("、");
	return {
		en: `refusing to ${verb.en} ${record.taskId}: ${unknowns.length} worktree record(s) in the same state directory are missing their baseline (${ids}), so it cannot be confirmed whether they depend on this department branch as dependents. Restore the worktree index first (or review and handle them one by one), otherwise those dependents permanently lose their baseline branch and merge target.`,
		zh: `拒绝${verb.zh} ${record.taskId}：同一状态目录还有 ${unknowns.length} 项工作树缺少基线记录（${idsZh}），无法确认它们是否以下级身份依赖该部门分支；请先恢复 worktree 索引（或逐项核对后单独处理），否则这些下级会永久失去基线分支与合并目标。`,
	};
}

export function dependentsRefusal(
	state: CoordinatorState,
	taskId: string,
	verb: BilingualMessage,
	records?: WorktreeRecord[],
): BilingualMessage | undefined {
	const list = records ?? state.worktreeList();
	const dependents = dependentWorktrees(state, taskId, list);
	if (dependents.length > 0) {
		const ids = dependents.map((entry) => entry.taskId).join(", ");
		const idsZh = dependents.map((entry) => entry.taskId).join("、");
		return {
			en: `refusing to ${verb.en} ${taskId}: ${dependents.length} dependent worktree(s) still use it as baseline and merge target (${ids}). Merge or drop those dependents first, otherwise they lose their baseline branch and can never be merged again.`,
			zh: `拒绝${verb.zh} ${taskId}：仍有 ${dependents.length} 个下级工作树以它为基线与合并目标（${idsZh}）。请先将这些下级合入或丢弃，否则它们会失去基线分支、再也无法合并。`,
		};
	}
	return unknownBaselineRefusal(state, list.find((entry) => entry.taskId === taskId), verb, list);
}

/**
 * Execution credential: an unsettled run snapshot still attached to the ledger row (`run` — in flight/queued/rework registration), or the directory
 * claim `worktreeClaim` written by a rework registration without a sessionId. Both are landing spots of the same credential, cleared together by
 * `clearTaskRun` on report/failure/stop/finish/recovery cleanup. prune / merge / drop share this single criterion: an old `active` row without a credential
 * (e.g. a failed task from an older version) must no longer block acceptance and cleanup.
 *
 * A row already reported for review (`pending_review` with `reportedDone`) is not a credential: delivery registration and wrap-up are two steps, and skipping
 * either leaves a residual `run` behind (e.g. `report(done)` arriving before the rework round starts); treating it as a credential would refuse acceptance forever.
 */
export function executionClaimRefusal(state: CoordinatorState, taskId: string): BilingualMessage | undefined {
	const ledger = readTaskLedger(state.paths);
	const directRow = ledger.get(taskId);
	const candidateRows = directRow
		? [directRow]
		: [...ledger.values()].filter((r) => r.worktreeId === taskId);
	for (const row of candidateRows) {
		if (isDeliveredAwaitingReview(state.paths, row)) continue;
		if (!row.run && !row.worktreeClaim) continue;
		const where = row.run?.reworkWorktree?.path ?? row.run?.started?.worktree?.path ?? row.worktreeClaim?.path;
		// The delivery registration is on disk (pending review / reportedDone) while the run remains: `settleDeliveredReport`'s wrap-up (renaming the report, detaching the run)
		// may be under way in another front-end or about to happen. This is not "still executing" but a publication window that ends momentarily, so the wording must be retryable.
		if (row.reportedDone === true || row.state === "pending_review") {
			return {
				en: `the delivery report for task ${row.taskId} is being published${where ? ` (the execution claim still holds ${where})` : ""}; this window usually ends instantly. Retry the review/clean-up shortly; if it persists, check with worktree show and the task state whether the report and the submission actually landed.`,
				zh: `任务 ${row.taskId} 的交付报告正在发布${where ? `（执行凭据仍占用 ${where}）` : ""}，该窗口通常瞬间结束。请稍后重试验收/清理；若持续存在，先用 worktree show 与任务状态核对报告与交卷是否已落盘。`,
			};
		}
		return {
			en: `task ${row.taskId} is not finished yet${where ? ` (the execution claim still holds ${where})` : ""}. Resume the original session to continue the task, or stop it first.`,
			zh: `任务 ${row.taskId} 还未完成${where ? `（执行凭据仍占用 ${where}）` : ""}。请恢复原会话继续任务，或先停止该任务。`,
		};
	}
	// Shared pipeline worktrees (`wf-*`) remain claimed while any node in the owning workflow is actively running.
	try {
		const wfLedger = readWorkflowLedgerStrict(state.paths);
		const wf = ownWorkflow(wfLedger, taskId);
		if (wf && Object.values(wf.nodes).some((n) => n.state === "running")) {
			return {
				en: `workflow ${wf.id} still has running step(s) using this worktree. Wait for it to return or cancel it via finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }) first.`,
				zh: `流水线 ${wf.id} 仍有正在运行的步骤占用此工作树。请等待其返回，或先用 finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }) 取消。`,
			};
		}
	} catch (error) {
		if (taskId.startsWith("wf-")) {
			const msg = error instanceof Error ? error.message : String(error);
			return {
				en: `workflow ledger could not be read to verify whether ${taskId} is still running (${msg}); fix workflows.json first.`,
				zh: `无法读取工作流账本以确认 ${taskId} 是否仍在运行（${msg}）；请先修复 workflows.json。`,
			};
		}
	}
	return undefined;
}

export function discardDeliveryRefusal(record: WorktreeRecord): BilingualMessage | undefined {
	const delivery = inspectWorktreeDeliveryState(record);
	if (delivery.safeToDrop) return undefined;
	// "Missing baseline record" means **cannot determine**, not "really has unmerged content": saying the latter implies the only way out is a forced delete.
	const unknownBaseline = record.base === "" || delivery.unknownBaseline === true;
	const whyEn = unknownBaseline
		? `cannot confirm whether this directory still holds unmerged content (${delivery.reason}); restore the baseline record to re-evaluate`
		: delivery.state === "partial"
			? `the isolation directory is only partially landed (${delivery.reason})`
			: delivery.blocker === "ignored_artifacts"
				? `the isolation directory still holds ignored deliverables (${delivery.reason})`
				: delivery.state === "unknown"
					? `cannot confirm the delivery state (${delivery.reason})`
					: `the isolation directory still holds valid unmerged content (${delivery.reason})`;
	const whyZh = unknownBaseline
		? `无法确认该目录是否还有未合入内容（${delivery.reasonZh}），恢复基线记录后可重新判定`
		: delivery.state === "partial"
			? `隔离目录仅部分合入（${delivery.reasonZh}）`
			: delivery.blocker === "ignored_artifacts"
				? `隔离目录仍保留未入库的被忽略交付物（${delivery.reasonZh}）`
				: delivery.state === "unknown"
					? `无法确认交付状态（${delivery.reasonZh}）`
					: `隔离目录仍有未合入有效内容（${delivery.reasonZh}）`;
	return {
		en: `refusing to drop ${record.taskId}: ${whyEn}. Check it with worktree show first; to really discard it, boss must pass force: true (or run /steward worktree drop ${record.taskId} --force).`,
		zh: `拒绝丢弃 ${record.taskId}：${whyZh}。请先用 worktree show 核对；确认废弃需由 boss 传 force: true（或 /steward worktree drop ${record.taskId} --force）强制丢弃。`,
	};
}

export function mainWriterRefusal(isNested: boolean, options: { mainWriter?: string }): BilingualMessage | undefined {
	// Whether something merged into the root main branch must be judged by the canonical target shared with the actual merge:
	// an old record whose `parentPath` points at a root alias (duplicate separators, symlinks) is still a root target and must not be mistaken for a nested department to skip the main-directory writer mutex.
	if (isNested || !options.mainWriter) return undefined;
	return {
		en: `member ${options.mainWriter} is running a write task in the main directory; concurrent worktree merges are forbidden (they would destroy that working state or pollute change attribution). Wait for that task to finish before merging.`,
		zh: `成员 ${options.mainWriter} 正在主目录执行写任务，禁止并发合并 worktree（以免破坏其工作区现场或污染改动归因）；请等该任务完成后再合并。`,
	};
}

/** Unified wording for a resident member in flight: shared between the source record and the record at targetDir, keeping merge/drop criteria single-sourced. */
export function residentHoldersNote(activeHolders: string[], verb: BilingualMessage): BilingualMessage {
	return {
		en: `resident member(s) ${activeHolders.join(", ")} are still running or waiting. Wait until they are idle before ${verb.en}, to avoid interrupting live sessions.`,
		zh: `驻留成员 ${activeHolders.join("、")} 仍在执行或等待中。请等其空闲（idle）后再${verb.zh}，避免中断在途会话。`,
	};
}

/** Find the managed worktree corresponding to the merge target (undefined when merging into the root repository). */
export function targetWorktreeFor(
	state: CoordinatorState,
	record: WorktreeRecord,
	plan: MergeTargetPlan,
	explicitTarget: boolean,
): WorktreeRecord | undefined {
	// Lock only the canonical target actually in effect. A root target (including a parentPath pointing at a root alias) has
	// no managed worktree, but mergeWorktree still takes the root-level git write mutex below.
	if (!plan.isNested) return undefined;
	const records = state.worktreeList();
	// Record paths are already canonicalDir-normalized at creation; compare with the normalized target directly, avoiding a second realpath jitter.
	const byDir = records.find((entry) => entry.path === plan.targetDir);
	if (byDir) return byDir;
	// When the merge target was explicitly overridden, never fall back to the original parent task/parent directory: that would lock an unrelated directory (possibly on the wrong git lock).
	if (explicitTarget) return undefined;
	if (record.parentTaskId) {
		const byId = records.find((entry) => entry.taskId === record.parentTaskId);
		if (byId) return byId;
	}
	return undefined;
}

/**
 * Sort for safe batch drop/cleanup:
 * 1. All non-department leaf task worktrees first (including index-less `base === ""` orphans whose true parent depth is unknown),
 *    because task worktrees are never baselines for other worktrees and clearing them first prevents `unknownBaselineRefusal`
 *    deadlocks on parent department branches;
 * 2. Department worktrees afterwards, deepest first (`b.depth - a.depth`), with index-less `base === ""` departments before
 *    indexed peers at the same depth so unknown-parent sub-departments clear before top-level department branches.
 */
export function deepestFirst(records: WorktreeRecord[]): WorktreeRecord[] {
	const byId = new Map(records.map((record) => [record.taskId, record]));
	const byPath = new Map(records.map((record) => [record.path, record]));
	const depthOf = (record: WorktreeRecord): number => {
		let depth = 0;
		const seen = new Set<string>([record.taskId]);
		let current: WorktreeRecord | undefined = record;
		while (current) {
			const parent: WorktreeRecord | undefined =
				(current.parentTaskId ? byId.get(current.parentTaskId) : undefined) ??
				(current.parentPath ? byPath.get(current.parentPath) : undefined);
			if (!parent || seen.has(parent.taskId)) break;
			seen.add(parent.taskId);
			depth++;
			current = parent;
		}
		return depth;
	};
	return records
		.map((record, index) => ({
			record,
			index,
			depth: depthOf(record),
			isDept: isDepartmentWorktree(record) ? 1 : 0,
			knownBase: record.base === "" ? 0 : 1,
		}))
		.sort((a, b) => a.isDept - b.isDept || b.depth - a.depth || a.knownBase - b.knownBase || a.index - b.index)
		.map((entry) => entry.record);
}
