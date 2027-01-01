import { existsSync } from "node:fs";
import { ProjectBusyError } from "../../project/lock.js";
import { linearMergeDepartmentUnits, type LinearDepartmentMergeResult } from "../dept-delivery-units.js";
import { ownWorkflow, readWorkflowHistoryMap, readWorkflowLedgerStrict } from "../graph-store.js";
import { readTaskLedger } from "../task-store.js";
import {
	acquireWorktreeLock,
	inspectSnapshotDrift,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	mergeWorktree as mergeWorktreeBranch,
	recordWorktreeLandings,
	removeWorktree,
	resolveMergeTarget,
	rootWorktreeGitLockFile,
	shouldKeepWorktree,
	worktreeGitLockFile,
	worktreeLockFile,
	type BilingualMessage,
	type SnapshotMergeVerification,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
} from "../worktree.js";
import { cleanupScratchWorktrees } from "./coordinator-cleanup.js";
import { bindMemberWorktree, reviewWorktree } from "./coordinator-locks.js";
import {
	DROP_VERB,
	MERGE_VERB,
	dependentsRefusal,
	discardDeliveryRefusal,
	executionClaimRefusal,
	mainWriterRefusal,
	msg,
	residentHoldersNote,
	targetWorktreeFor,
	withConflictingFiles,
	type CoordinatorState,
	type WorktreeReply,
} from "./coordinator-shared.js";

/**
 * Read-only precheck for merge / drop: reject a doomed operation **before** releasing any member directory binding,
 * avoiding the pointless side effect "kick an in-flight member out of the isolated directory, then reject because the task is unfinished".
 */
export function precheckSettle(
	state: CoordinatorState,
	taskId: string,
	action: "merge" | "drop",
	options: {
		force?: boolean;
		mainWriter?: string;
		targetDir?: string;
		strategy?: WorktreeMergeStrategy;
		isMemberActive?: (member: string) => boolean;
		/** Read-only roles (`explorer`/`reviewer`) never mutate a merge target worktree and do not block target-branch merges. */
		isReadOnlyResident?: (member: string) => boolean;
		/**
		 * The **verified member identity** of this operation's initiator, limited to entries where "that member's session synchronously waits for the receipt"
		 * (`runtime-delivery`'s member RPC: roster generation already verified).
		 *
		 * The residency criterion of the target department tree must distinguish "initiator merging itself" from "someone else resident": a manager merging a subordinate's
		 * branch inside its own turn always has `isMemberActive(manager)` true, and without the distinction the department main flow would be blocked by its own
		 * in-flight state. When the initiator really is the resident of that directory, this merge is issued synchronously by it and its own session is blocked waiting
		 * for the receipt, so no other copy of itself writes that directory concurrently — allowed; every other resident is still refused.
		 *
		 * **CLI / boss tools must not pass it**: the front-end has no verifiable member identity, `focus` and similar UI state is not an
		 * actor, and filling requester with it would let anyone impersonate the resident manager by focus; omitting it fails closed.
		 */
		requester?: string;
		/** Non-destructive incremental merge of a department main branch (keeps worktree/branch/residents/child worktrees intact). */
		keepWorktree?: boolean;
		/**
		 * Linear per-unit replay (`strategy: "linear"` / `units`): like an incremental merge it only reads the source
		 * department branch and never mutates or removes its worktree, so source residents/claims/dependents are not
		 * checked here; the target checkout residency and main-directory writer mutex still apply because replay rewrites target.
		 */
		linear?: boolean;
		/** Verified ancestor commit SHA/ref on a department branch to promote incrementally (implies `keepWorktree: true`). */
		commit?: string;
		/** Snapshot worktree IDs currently in use (running `bg_task` or workflow node/drain task) and refused on `drop`. */
		busySnapshotIds?: ReadonlySet<string>;
		/** Subset of `busySnapshotIds` held by a running workflow node or detached draining task; selects workflow-specific refusal wording. */
		workflowSnapshotIds?: ReadonlySet<string>;
	} = {},
): BilingualMessage | undefined {
	const record = state.worktreeOf(taskId);
	if (!record) return undefined;
	if (action === "merge" && isScratchWorktree(record)) {
		return {
			en: `refusing to merge experimental scratch worktree ${taskId}: scratch worktrees are disposable experiments and cannot be merged directly. Cherry-pick or apply desired changes into the task worktree, or drop the scratch worktree.`,
			zh: `拒绝直接合并实验性 scratch 工作树 ${taskId}：实验工作树仅用于临时尝试，不能直接合入主干或部门分支；请将有效改动 cherry-pick / 迁移到任务工作树，或直接 drop 清理该实验工作树。`,
		};
	}
	if (isSnapshotWorktree(record)) {
		if (action === "merge") {
			return {
				en: `refusing to merge integration snapshot ${taskId}: snapshots are disposable detached verification checkouts and cannot be merged directly. Merge the source workflows via finish_wf({ items: [...] }) or worktree({ action: "merge" }), then drop ${taskId}.`,
				zh: `拒绝直接合并集成快照 ${taskId}：快照是一次性分离验证目录，不能直接合入；请通过 finish_wf 或 worktree merge 合入源工作流后，再 drop 清理 ${taskId}。`,
			};
		}
		if (action === "drop" && options.busySnapshotIds?.has(taskId)) {
			if (options.workflowSnapshotIds?.has(taskId)) {
				return {
					en: `refusing to drop integration snapshot ${taskId}: a running workflow node or draining task is still using it. Wait for that step to finish (or finish/cancel the workflow) first.`,
					zh: `拒绝丢弃集成快照 ${taskId}：仍有运行中的 workflow 节点或排空（drain）任务在使用它，请等待该步骤结束（或 finish/cancel 该 workflow）后再清理。`,
				};
			}
			return {
				en: `refusing to drop integration snapshot ${taskId}: a background command (bg_task) is still running inside it. Wait for it to finish or cancel it via bg_task({ action: "cancel" }) first.`,
				zh: `拒绝丢弃集成快照 ${taskId}：其中仍有正在运行的后台任务（bg_task），请等待结束或先取消后再清理。`,
			};
		}
	}
	const requestedCommit = action === "merge" ? options.commit?.trim() || undefined : undefined;
	const incremental =
		action === "merge" && (options.keepWorktree === true || requestedCommit !== undefined || options.linear === true);
	if (incremental && !isDepartmentWorktree(record)) {
		return {
			en: `refusing to merge ${taskId}: incremental merge (keepWorktree/commit) is only supported for department main-branch worktrees.`,
			zh: `拒绝合并 ${taskId}：增量保留合并（keepWorktree/commit）仅支持部门主分支工作树。`,
		};
	}
	if (requestedCommit?.startsWith("-")) {
		return {
			en: `refusing to merge ${taskId}: invalid commit ref "${requestedCommit}".`,
			zh: `拒绝合并 ${taskId}：无效的提交引用 "${requestedCommit}"。`,
		};
	}
	let resolved: ReturnType<typeof resolveMergeTarget> | undefined;
	let targetRecord: WorktreeRecord | undefined;
	if (action === "merge") {
		// Strategy/target parameter conflicts must be rejected before the confirmation dialog, release-dir or any other change (same judgement as mergeWorktree).
		resolved = resolveMergeTarget(record, {
			...(options.targetDir ? { targetDir: options.targetDir } : {}),
			...(options.strategy ? { strategy: options.strategy } : {}),
		});
		if (!resolved.ok) return { en: resolved.reason, zh: resolved.reasonZh ?? resolved.reason };
		const writer = mainWriterRefusal(resolved.plan.isNested, options);
		if (writer) return writer;
		// A nested merge rewrites targetDir in place; if the target is a managed department worktree, the same residency criterion as drop applies:
		// merging while its resident manager is still executing/waiting writes straight into its live directory (merge only holds the shared lock, which residency allows),
		// so residency protection must cover both the source record and the target record, not just block tree deletion without blocking rewrites.
		targetRecord = targetWorktreeFor(state, record, resolved.plan, options.targetDir !== undefined);
	}
	if (!incremental && (action === "merge" || !options.force)) {
		const claim = executionClaimRefusal(state, taskId);
		if (claim) return claim;
	}
	if (options.isMemberActive) {
		const activeHoldersOf = (dir: string): string[] =>
			state.holdersOf(dir).filter((member) => options.isMemberActive!(member));
		// Non-destructive incremental merge reads strictly from committed git refs and never mutates or removes `record.path`,
		// so active resident managers inside the source department worktree are safe and do not block Land-and-Split promotion.
		if (!incremental && isDepartmentWorktree(record)) {
			const activeHolders = activeHoldersOf(record.path);
			if (activeHolders.length > 0) {
				const verb = action === "merge" ? MERGE_VERB : DROP_VERB;
				const note = residentHoldersNote(activeHolders, verb);
				return { en: `refusing to ${verb.en} ${taskId}: ${note.en}`, zh: `拒绝${verb.zh} ${taskId}：${note.zh}` };
			}
		}
		if (!incremental && action === "merge" && !isDepartmentWorktree(record)) {
			const ledgerRow = readTaskLedger(state.paths).get(taskId);
			let delivered = Boolean(ledgerRow && (ledgerRow.state === "pending_review" || ledgerRow.reportedDone === true));
			if (!delivered) {
				try {
					const wf = ownWorkflow(readWorkflowLedgerStrict(state.paths), taskId);
					if (wf && wf.status === "awaiting_settlement" && !Object.values(wf.nodes).some((n) => n.state === "running")) {
						delivered = true;
					}
				} catch {
					// Best-effort workflow state check.
				}
			}
			if (!delivered) {
				const activeHolders = activeHoldersOf(record.path);
				if (activeHolders.length > 0) {
					return {
						en: `refusing to merge ${taskId}: task ${taskId} is not finished yet (${activeHolders.join(", ")} is still actively working in ${record.path}); wait for deliver before merging.`,
						zh: `拒绝合并 ${taskId}：任务 ${taskId} 还未完成（${activeHolders.join("、")} 仍在 ${record.path} 中执行该任务），请等成员 deliver 交付后再合并。`,
					};
				}
			}
		}
		if (
			action === "merge" &&
			targetRecord &&
			targetRecord.taskId !== record.taskId &&
			(isDepartmentWorktree(targetRecord) || (!isScratchWorktree(targetRecord) && !isSnapshotWorktree(targetRecord)))
		) {
			// The initiator itself is not an "other resident": a manager merging a subordinate workflow into its
			// department branch or inherited parent pipeline worktree issues it synchronously and waits for the receipt,
			// never writing the directory concurrently; read-only residents (`explorer`/`reviewer`) never mutate the target
			// checkout either; every other active writable holder is still refused.
			const otherHolders = activeHoldersOf(targetRecord.path).filter(
				(member) => member !== options.requester && !options.isReadOnlyResident?.(member),
			);
			if (otherHolders.length > 0) {
				const note = residentHoldersNote(otherHolders, MERGE_VERB);
				return {
					en: `refusing to merge ${taskId}: the merge target ${targetRecord.taskId} (${targetRecord.path}) ${note.en}`,
					zh: `拒绝合并 ${taskId}：合并目标 ${targetRecord.taskId}（${targetRecord.path}）${note.zh}`,
				};
			}
		}
	}
	if (!incremental) {
		const dependents = dependentsRefusal(state, taskId, action === "merge" ? MERGE_VERB : DROP_VERB);
		if (dependents) return dependents;
	}
	if (action === "drop" && !options.force && !isScratchWorktree(record) && !isSnapshotWorktree(record)) {
		return discardDeliveryRefusal(record);
	}
	return undefined;
}

/** After a failed operation, rebind still-eligible resident members to the worktree that still exists; returns a note to append for the caller (empty string on success). */
async function rebindHolders(
	state: CoordinatorState,
	members: string[],
	taskId: string,
	shouldRebind?: (member: string, record: WorktreeRecord) => boolean,
): Promise<BilingualMessage> {
	if (members.length === 0) return { en: "", zh: "" };
	const record = state.worktreeOf(taskId);
	if (!record || !existsSync(record.path)) return { en: "", zh: "" };
	const warnings: string[] = [];
	for (const member of members) {
		if (state.boundWorktrees.has(member)) continue;
		if (shouldRebind && !shouldRebind(member, record)) continue;
		const warn = await bindMemberWorktree(state, member, record);
		if (warn) warnings.push(`${member}：${warn}`);
	}
	return warnings.length > 0
		? {
				en: `\n[note] could not restore the resident members to ${record.path}; they need to call worktree({ action: "init" }) again:\n${warnings.join("\n")}`,
				zh: `\n[提示] 未能把驻留成员恢复到 ${record.path}，需其重新调 worktree({ action: "init" })：\n${warnings.join("\n")}`,
			}
		: { en: "", zh: "" };
}

export async function executeSettleWorktree(
	state: CoordinatorState,
	taskId: string,
	action: "merge" | "drop",
	run: () => WorktreeReply,
	options: {
		force?: boolean;
		mainWriter?: string;
		targetDir?: string;
		strategy?: WorktreeMergeStrategy;
		isMemberActive?: (member: string) => boolean;
		isReadOnlyResident?: (member: string) => boolean;
		requester?: string;
		keepWorktree?: boolean;
		commit?: string;
		busySnapshotIds?: ReadonlySet<string>;
		workflowSnapshotIds?: ReadonlySet<string>;
		shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
	} = {},
): Promise<WorktreeReply> {
	const refusal = precheckSettle(state, taskId, action, options);
	if (refusal) return { ok: false, message: refusal.en, messageZh: refusal.zh };
	const record = state.worktreeOf(taskId);
	const incremental = action === "merge" && (options.keepWorktree === true || Boolean(options.commit?.trim()));
	// Incremental merge keeps the department worktree intact and never evicts active resident managers.
	const holders = !incremental && record && isDepartmentWorktree(record) ? state.holdersOf(record.path) : [];
	const released: string[] = [];
	for (const member of holders) {
		const warn = await state.releaseWorktree(member);
		if (warn) {
			const restore = record
				? await rebindHolders(state, released, taskId, options.shouldRebind)
				: { en: "", zh: "" };
			const verb = action === "merge" ? MERGE_VERB : DROP_VERB;
			return {
				ok: false,
				message: `failed to release the worktree claim before ${verb.en}: ${warn}${restore.en}`,
				messageZh: `${verb.zh}前释放工作树占用失败：${warn}${restore.zh}`,
			};
		}
		released.push(member);
	}
	const result = run();
	if (result.ok && record && !isDepartmentWorktree(record) && !isScratchWorktree(record) && !isSnapshotWorktree(record)) {
		// Task settled (merged or dropped): unconditionally reclaim any experimental scratch worktrees created for it.
		cleanupScratchWorktrees(state, (entry) => entry.ownerTaskId === taskId);
	}
	if (released.length === 0) return result;
	const restore = await rebindHolders(state, released, taskId, options.shouldRebind);
	// Success does not mean the scene is cleaned: zero-commit squash, ignored deliverables and `strategy: "no-ff"` keeping history all leave directory and branch behind.
	// Silently moving the manager back to the main directory then leaves it unable to work (manager guard blocks direct writes in the root repo), and the receipt must state ownership.
	const rebound = released.filter((member) => state.boundWorktrees.has(member));
	const reboundEn = rebound.length > 0 ? `\nThe worktree was kept and the resident members were rebound: ${rebound.join(", ")}` : "";
	const reboundZh = rebound.length > 0 ? `\n现场保留，驻留成员已重新绑定：${rebound.join("、")}` : "";
	const messageZh = `${result.messageZh ?? ""}${reboundZh}${restore.zh}`;
	return {
		...result,
		message: `${result.message}${reboundEn}${restore.en}`,
		...(messageZh === "" ? {} : { messageZh }),
	};
}

export type DepartmentSnapshotMergePlan =
	| {
			ok: true;
			snapRecord: WorktreeRecord;
			deptRecord: WorktreeRecord;
			mode: "squash" | "no-ff" | "linear";
			units?: string[];
			snapshotVerification: SnapshotMergeVerification;
	  }
	| { ok: false; message: string; messageZh: string };

/**
 * Validate and resolve an integration snapshot (`snap-*`) into an atomic CAS merge plan for its
 * originating department worktree (`dept-*`). Strictly refuses busy snapshots, workflow-combination
 * snapshots (which must settle through `finish_wf`), dirty-captured snapshots, and any drifted
 * baseline or source input.
 */
export function resolveDepartmentSnapshotMergePlan(
	state: CoordinatorState,
	snapshotId: string,
	options: {
		busySnapshotIds?: ReadonlySet<string>;
		workflowSnapshotIds?: ReadonlySet<string>;
	} = {},
): DepartmentSnapshotMergePlan {
	const fail = (message: string, messageZh: string): DepartmentSnapshotMergePlan => ({
		ok: false,
		message,
		messageZh,
	});
	const snapRecord = state.worktreeOf(snapshotId);
	if (!snapRecord) {
		return fail(
			`Refused: integration snapshot ${snapshotId} does not exist (use worktree({ action: "list" }) to see active snapshots).`,
			`拒绝：集成快照 ${snapshotId} 不存在（请先用 worktree({ action: "list" }) 查看活跃快照）。`,
		);
	}
	if (!isSnapshotWorktree(snapRecord) || !snapRecord.snapshotMeta) {
		return fail(
			`Refused: ${snapshotId} is not an integration snapshot worktree.`,
			`拒绝：${snapshotId} 不是集成验证快照工作树。`,
		);
	}
	if (options.busySnapshotIds?.has(snapshotId)) {
		if (options.workflowSnapshotIds?.has(snapshotId)) {
			return fail(
				`Refused: integration snapshot ${snapshotId} is currently in use by a running workflow step or draining task; wait for it to finish before merging.`,
				`拒绝：集成快照 ${snapshotId} 正被运行中的工作流步骤或排空任务使用，请等待完成后再合入。`,
			);
		}
		return fail(
			`Refused: integration snapshot ${snapshotId} still has a running bg_task; wait for verification to finish before merging.`,
			`拒绝：集成快照 ${snapshotId} 中仍有运行中的后台任务（bg_task），请等待验证完成后再合入。`,
		);
	}
	const meta = snapRecord.snapshotMeta;
	if (!snapRecord.baseCommit || !meta.treeSha) {
		return fail(
			`Refused: snapshot ${snapshotId} is missing baseCommit or treeSha metadata and cannot be merged atomically; recreate the snapshot and retry.`,
			`拒绝：快照 ${snapshotId} 缺少基线提交或结果树元数据，无法原子合入；请重新生成快照后重试。`,
		);
	}

	let sourceDeptId: string | undefined;
	if (meta.mode === "linear") {
		sourceDeptId = meta.subjectId;
	} else if (meta.inputs.length === 1) {
		const candidate = state.worktreeOf(meta.inputs[0]!.id);
		if (candidate && isDepartmentWorktree(candidate)) {
			sourceDeptId = candidate.taskId;
		}
	}
	if (!sourceDeptId) {
		return fail(
			`Refused: integration snapshot ${snapshotId} combines workflow worktree(s) rather than a standing department branch; settle/merge those workflows via finish_wf({ items: [...], merge: true }) and drop ${snapshotId}.`,
			`拒绝：集成快照 ${snapshotId} 对应的是工作流工作树组合而非部门主分支；请通过 finish_wf({ items: [...], merge: true }) 结算合入源工作流，再 drop 清理 ${snapshotId}。`,
		);
	}
	const deptRecord = state.worktreeOf(sourceDeptId);
	if (!deptRecord || !isDepartmentWorktree(deptRecord)) {
		return fail(
			`Refused: source department worktree ${sourceDeptId} for snapshot ${snapshotId} is gone or no longer a department branch.`,
			`拒绝：快照 ${snapshotId} 对应的源部门工作树 ${sourceDeptId} 已不存在或不再是部门分支。`,
		);
	}
	if (meta.mode !== "linear" && meta.inputs[0]?.treeOid) {
		return fail(
			`Refused: snapshot ${snapshotId} captured uncommitted changes in ${sourceDeptId}; commit/settle them in ${sourceDeptId} and recreate the snapshot before merging via snapshotId.`,
			`拒绝：快照 ${snapshotId} 捕获了 ${sourceDeptId} 中的未提交改动；请先在 ${sourceDeptId} 提交收口并重新生成快照后再凭快照合入。`,
		);
	}
	if (meta.mode === "linear" && meta.inputs.length === 0) {
		return fail(
			`Refused: linear snapshot ${snapshotId} has no recorded delivery units to replay.`,
			`拒绝：linear 快照 ${snapshotId} 未记录可重放的交付单元。`,
		);
	}

	const drift = inspectSnapshotDrift(snapRecord, (id) => state.worktreeOf(id));
	if (!drift.exact) {
		return fail(
			`Refused: snapshot ${snapshotId} is no longer an exact match (${drift.summary}). Recreate the snapshot with worktree({ action: "snapshot", id: "${sourceDeptId}"${meta.mode === "linear" ? `, strategy: "linear", units: ${JSON.stringify(meta.inputs.map((i) => i.id))}` : ""} }) and re-verify before merging.`,
			`拒绝：快照 ${snapshotId} 已与当前状态漂移（${drift.summary}），请重新生成快照并复验后再合入。`,
		);
	}

	const snapshotVerification: SnapshotMergeVerification = {
		snapshotId,
		expectedBaseCommit: snapRecord.baseCommit,
		expectedFinalTreeSha: meta.treeSha,
		...(meta.mode === "linear"
			? {
					...(meta.subjectCommit ? { expectedSourceCommit: meta.subjectCommit } : {}),
					expectedUnitShas: meta.inputs.map((i) => ({ unitId: i.id, sha: i.commit })),
				}
			: { expectedSourceCommit: meta.inputs[0]!.commit }),
	};
	return {
		ok: true,
		snapRecord,
		deptRecord,
		mode: meta.mode,
		...(meta.mode === "linear" ? { units: meta.inputs.map((i) => i.id) } : {}),
		snapshotVerification,
	};
}

export function linearMergeDepartmentWorktree(
	state: CoordinatorState,
	taskId: string,
	options: {
		targetDir?: string;
		units?: readonly string[];
		mode?: "linear" | "squash";
		message?: string;
		keepWorktree?: boolean;
		requester?: string;
		mainWriter?: string;
		isMemberActive?: (member: string) => boolean;
		isReadOnlyResident?: (member: string) => boolean;
		snapshotVerification?: SnapshotMergeVerification;
	} = {},
): LinearDepartmentMergeResult & { record?: WorktreeRecord; targetDir?: string } {
	const record = state.worktreeOf(taskId);
	if (!record) {
		return {
			ok: false,
			landedUnits: [],
			heldBackUnits: [],
			keepWorktree: true,
			diffEmptyAfterMerge: false,
			message: `task ${taskId} has no isolated checkout`,
			messageZh: `任务 ${taskId} 没有隔离 checkout`,
		};
	}
	const fail = (message: string, messageZh: string): LinearDepartmentMergeResult & { record?: WorktreeRecord; targetDir?: string } => ({
		ok: false,
		landedUnits: [],
		heldBackUnits: [],
		keepWorktree: true,
		diffEmptyAfterMerge: false,
		message,
		messageZh,
	});
	if (!isDepartmentWorktree(record) || !record.department) {
		return fail(
			`Refused: strategy="linear" / units is only supported for standing department main-branch worktrees (dept-*); ${taskId} is not a department worktree.`,
			`拒绝：strategy="linear" / units 仅支持常驻部门主分支工作树（dept-*）；${taskId} 不是部门工作树。`,
		);
	}
	// Shared read-only preflight with `settleWorktree`: linear replay leaves the source worktree/branch intact
	// (like incremental merge) but rewrites the target checkout, so target residency and the root main-writer mutex apply.
	const precheck = precheckSettle(state, taskId, "merge", {
		...(options.targetDir ? { targetDir: options.targetDir } : {}),
		linear: true,
		...(options.requester ? { requester: options.requester } : {}),
		...(options.mainWriter ? { mainWriter: options.mainWriter } : {}),
		...(options.isMemberActive ? { isMemberActive: options.isMemberActive } : {}),
		...(options.isReadOnlyResident ? { isReadOnlyResident: options.isReadOnlyResident } : {}),
	});
	if (precheck) return fail(precheck.en, precheck.zh);
	const resolved = resolveMergeTarget(record, {
		...(options.targetDir ? { targetDir: options.targetDir } : {}),
	});
	if (!resolved.ok) return fail(resolved.reason, resolved.reasonZh);
	const targetDir = resolved.plan.targetDir;
	const targetRecord = targetWorktreeFor(state, record, resolved.plan, Boolean(options.targetDir));
	const wfHistory = readWorkflowHistoryMap(state.paths);
	const sourceLockPath = worktreeLockFile(record.stateRoot ?? state.cwd, record.taskId, state.paths.teamName);
	let releaseSource: (() => void) | undefined;
	let releaseTarget: (() => void) | undefined;
	let releaseTargetGit: (() => void) | undefined;
	try {
		releaseSource = acquireWorktreeLock(sourceLockPath, "shared");
		if (targetRecord) {
			const targetLockPath = worktreeLockFile(
				targetRecord.stateRoot ?? state.cwd,
				targetRecord.taskId,
				state.paths.teamName,
			);
			const targetGitLockPath = worktreeGitLockFile(
				targetRecord.stateRoot ?? state.cwd,
				targetRecord.taskId,
				state.paths.teamName,
			);
			releaseTarget = acquireWorktreeLock(targetLockPath, "shared");
			releaseTargetGit = acquireWorktreeLock(targetGitLockPath, "exclusive");
		} else {
			releaseTargetGit = acquireWorktreeLock(rootWorktreeGitLockFile(record.root), "exclusive");
		}
	} catch (error) {
		releaseTargetGit?.();
		releaseTarget?.();
		releaseSource?.();
		const msgText = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			landedUnits: [],
			heldBackUnits: [],
			keepWorktree: true,
			diffEmptyAfterMerge: false,
			message: msgText,
			messageZh: msgText,
		};
	}
	try {
		const result = linearMergeDepartmentUnits({
			targetDir,
			deptRecord: record,
			departmentName: record.department,
			...(options.units !== undefined ? { units: options.units } : {}),
			...(options.mode ? { mode: options.mode } : {}),
			...(options.message !== undefined ? { message: options.message } : {}),
			...(options.keepWorktree === true ? { keepWorktree: true } : {}),
			...(options.snapshotVerification ? { snapshotVerification: options.snapshotVerification } : {}),
			teamName: state.paths.teamName,
			wfHistory,
		});
		return { ...result, record, targetDir };
	} finally {
		releaseTargetGit?.();
		releaseTarget?.();
		releaseSource?.();
	}
}

export function mergeWorktree(
	state: CoordinatorState,
	taskId: string,
	options: {
		mainWriter?: string;
		targetDir?: string;
		strategy?: WorktreeMergeStrategy;
		message?: string;
		keepWorktree?: boolean;
		commit?: string;
		abortOnConflict?: boolean;
		snapshotVerification?: SnapshotMergeVerification;
		dropIgnored?: boolean;
	} = {},
): { ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string } {
	const record = state.worktreeOf(taskId);
	// With no record, say plainly that there is no isolated checkout instead of falling back to the old "has targetDir/parentPath" classification to judge the target.
	if (!record) return { ok: false, ...msg(`task ${taskId} has no isolated checkout`, `任务 ${taskId} 没有隔离 checkout`) };
	const requestedCommit = options.commit?.trim() || undefined;
	const incremental = options.keepWorktree === true || requestedCommit !== undefined;
	if (incremental && !isDepartmentWorktree(record)) {
		return {
			ok: false,
			...msg(
				`incremental merge (keepWorktree/commit) is only supported for department main-branch worktrees; ${taskId} is a task worktree.`,
				`增量保留合并（keepWorktree/commit）仅支持部门主分支工作树；${taskId} 是普通任务工作树。`,
			),
		};
	}
	const resolved = resolveMergeTarget(record, {
		...(options.targetDir ? { targetDir: options.targetDir } : {}),
		...(options.strategy ? { strategy: options.strategy } : {}),
	});
	if (!resolved.ok) return { ok: false, ...msg(resolved.reason, resolved.reasonZh) };
	const writer = mainWriterRefusal(resolved.plan.isNested, options);
	if (writer) return { ok: false, ...msg(writer.en, writer.zh) };
	return reviewWorktree(
		state,
		taskId,
		MERGE_VERB,
		(record) => {
			// During a nested merge (e.g. sub-task/child department → parent department main branch) add one more shared lock on the target worktree:
			// - compatible with the shared lock of the manager resident in that directory;
			// - excludes a superior or another process doing exclusive merge/drop/prune on the target worktree, so the target is not deleted mid-merge.
			const targetRecord = targetWorktreeFor(state, record, resolved.plan, options.targetDir !== undefined);
			let releaseTarget: (() => void) | undefined;
			let releaseTargetGit: (() => void) | undefined;
			if (targetRecord && targetRecord.taskId !== record.taskId) {
				const targetLockPath = worktreeLockFile(targetRecord.stateRoot ?? state.cwd, targetRecord.taskId, state.paths.teamName);
				const targetGitLockPath = worktreeGitLockFile(targetRecord.stateRoot ?? state.cwd, targetRecord.taskId, state.paths.teamName);
				try {
					releaseTarget = acquireWorktreeLock(targetLockPath, "shared");
					releaseTargetGit = acquireWorktreeLock(targetGitLockPath, "exclusive");
				} catch (error) {
					releaseTarget?.();
					if (error instanceof ProjectBusyError) {
						return {
							ok: false,
							...msg(
								`the merge target worktree ${targetRecord.taskId} is being reviewed/merged, synced or cleaned up; retry later.`,
								`合并目标工作树 ${targetRecord.taskId} 正在被验收合并、同步或清理，稍后再试。`,
							),
						};
					}
					throw error;
				}
				const liveTarget = state.worktreeOf(targetRecord.taskId);
				if (!liveTarget || liveTarget.path !== targetRecord.path) {
					releaseTargetGit();
					releaseTarget();
					return {
						ok: false,
						...msg(
							`the merge target worktree ${targetRecord.taskId} record has changed or was cleaned up; refresh and retry.`,
							`合并目标工作树 ${targetRecord.taskId} 记录已变化或已清理，请刷新后重试。`,
						),
					};
				}
			} else {
				// Root target: no managed worktree exists, so concurrent front-ends merging into the same root main directory
				// would otherwise run `git add`/`commit`/`merge` and cleanup at the same time (index.lock collisions or staging
				// from the wrong scene). One project-level git write mutex serializes them across teams and processes. It is acquired
				// after the source worktree's exclusive lock, keeps the existing source → target git-write lock order, and is
				// non-blocking: a competing merge reports a friendly retry instead of waiting (so no cross-process deadlock).
				try {
					releaseTargetGit = acquireWorktreeLock(rootWorktreeGitLockFile(record.root), "exclusive");
				} catch (error) {
					if (error instanceof ProjectBusyError) {
						return {
							ok: false,
							...msg(
								"the root main directory is busy: another process is merging, syncing or cleaning it up; retry later.",
								"根主目录正被另一进程合并、同步或清理，稍后再试。",
							),
						};
					}
					throw error;
				}
			}
			try {
				const merged = mergeWorktreeBranch(record, {
					...(options.targetDir ? { targetDir: options.targetDir } : {}),
					...(options.strategy ? { strategy: options.strategy } : {}),
					...(options.message ? { message: options.message } : {}),
					...(options.keepWorktree ? { keepWorktree: true } : {}),
					...(requestedCommit ? { commit: requestedCommit } : {}),
					...(options.abortOnConflict ? { abortOnConflict: true } : {}),
					...(options.snapshotVerification ? { snapshotVerification: options.snapshotVerification } : {}),
					...(options.dropIgnored ? { dropIgnored: true } : {}),
				});
				const mergeDestination = resolved.plan.targetDir;
				if (!merged.ok) {
					const mergedReason = withConflictingFiles(merged.reason ?? "unknown reason", merged.conflicting, "en");
					const mergedReasonZh = withConflictingFiles(merged.reasonZh ?? merged.reason ?? "未知原因", merged.conflicting, "zh");
					if (merged.conflictAborted) {
						return {
							ok: false,
							conflictAborted: true,
							...msg(
								`merge conflict rolled back on ${mergeDestination}; task branch ${record.branch} and worktree ${record.path} kept open:\n${mergedReason}`,
								`已在 ${mergeDestination} 回滚本次合并冲突，任务分支 ${record.branch} 与 worktree ${record.path} 保持开启：\n${mergedReasonZh}`,
							),
						};
					}
					return {
						ok: false,
						...msg(
							`merge failed; the worktree is kept at ${mergeDestination} (branch ${record.branch}, worktree ${record.path}):\n${mergedReason}`,
							`合并失败，现场保留在 ${mergeDestination}（分支 ${record.branch}，worktree ${record.path}）：\n${mergedReasonZh}`,
						),
					};
				}
				const persistBranchLanding = (): void => {
					if (merged.newCommit !== true || !merged.sourceCommit || !merged.targetCommit) return;
					try {
						recordWorktreeLandings(
							record,
							[
								{
									unitId: record.taskId,
									sourceCommit: merged.sourceCommit,
									targetBranch: merged.targetBranch ?? record.base,
									targetCommit: merged.targetCommit,
									...(merged.targetTree ? { targetTree: merged.targetTree } : {}),
									strategy: merged.strategy ?? resolved.plan.strategy,
									scope: "branch",
									at: Date.now(),
								},
							],
							{ teamName: state.paths.teamName },
						);
					} catch {
						// Best-effort provenance persistence after commit already landed on target.
					}
				};
				if (incremental) {
					persistBranchLanding();
					const sourceDesc = requestedCommit
						? `commit ${merged.resolvedCommit ?? requestedCommit} of ${record.branch}`
						: record.branch;
					const sourceDescZh = requestedCommit
						? `${record.branch} 的提交 ${merged.resolvedCommit ?? requestedCommit}`
						: record.branch;
					if (merged.newCommit === true) {
						return {
							ok: true,
							...msg(
								`incrementally merged ${sourceDesc} into ${record.base} (${merged.commit ?? "?"}); kept department worktree ${record.path} and branch ${record.branch} intact.`,
								`已增量合入 ${sourceDescZh} 到 ${record.base}（${merged.commit ?? "?"}）；部门工作树 ${record.path} 与分支 ${record.branch} 保持不变。`,
							),
						};
					}
					if (merged.newCommit === false) {
						return {
							ok: true,
							...msg(
								`no new commit was created when incrementally merging ${sourceDesc} into ${record.base} (target HEAD ${merged.commit ?? "?"}); department worktree ${record.path} kept intact.`,
								`增量合入 ${sourceDescZh} 到 ${record.base} 未产生新提交（目标 HEAD ${merged.commit ?? "?"}）；部门工作树 ${record.path} 保持不变。`,
							),
						};
					}
					return {
						ok: true,
						...msg(
							`incrementally merged ${sourceDesc} into ${record.base} (target HEAD ${merged.commit ?? "unknown"}); kept department worktree ${record.path} intact.`,
							`已增量合入 ${sourceDescZh} 到 ${record.base}（目标 HEAD ${merged.commit ?? "未知"}）；部门工作树 ${record.path} 保持不变。`,
						),
					};
				}
				// Zero commits and unknown must never be written as "merged back (SHA)", or the caller would take the old HEAD as this run's new commit.
				// Neutral wording: only say "no new commit this time"; identical tree content or no new commit proves nothing about the branch history being merged.
				const mergeOutcome: BilingualMessage =
					merged.newCommit === true
						? {
								en: `merged back into ${record.base} (${merged.commit ?? "?"})`,
								zh: `已合并回 ${record.base}（${merged.commit ?? "?"}）`,
							}
						: merged.newCommit === false
							? {
									en: `no new commit was created this time (target HEAD ${merged.commit ?? "?"}); this does not prove the branch history was merged into ${record.base}`,
									zh: `本次没有创建新提交（目标 HEAD ${merged.commit ?? "?"}），不能证明该分支历史已合入 ${record.base}`,
								}
							: {
									en: `cannot confirm whether a new commit was created this time (target HEAD ${merged.commit ?? "unknown"})`,
									zh: `无法确认本次是否创建新提交（目标 HEAD ${merged.commit ?? "未知"}）`,
								};
				// A zero-commit merge "succeeds" but does not mean the branch's unique history entered the baseline: empty commits, net-zero changes or a manual squash
				// all leave squash with no staged difference while `base..HEAD` still holds unmerged commits. The scene must be kept.
				// A successful no-ff (an already-ancestor case included) has zero unique commits and is cleaned normally; an unknown state with an unreadable OID is cleaned as a genuine credential of a completed merge.
				const unmergedCommits = merged.unmergedCommits;
				const keepsUnmergedHistory = merged.newCommit === false && (unmergedCommits === undefined || unmergedCommits > 0);
				// Unified wording for ignored deliverables: even a failed detection must state the list is incomplete rather than decide "none" for the user.
				const ignoredDelivery = (): BilingualMessage => {
					const files = merged.ignored ?? [];
					if (merged.ignoredOk === false) {
						return {
							en: "cannot detect ignored deliverables; the worktree is kept — the information below is not a complete delivery list.",
							zh: "无法检测被忽略的交付物，已保留现场：以下信息不代表完整交付清单。",
						};
					}
					const listed = files.map((file) => `- ${file}`).join("\n");
					const more = merged.ignoredMore ? ` (${merged.ignoredMore} more not listed)` : "";
					const moreZh = merged.ignoredMore ? `，另有 ${merged.ignoredMore} 项未列出` : "";
					return {
						en: `these files are under ignored paths and did not enter the merge commit (${files.length} in total${more}):${listed ? `\n${listed}` : ""}`,
						zh: `以下文件在被忽略的路径下，没有进入合并提交（共 ${files.length} 项${moreZh}）：${listed ? `\n${listed}` : ""}`,
					};
				};
				if (keepsUnmergedHistory) {
					const basis: BilingualMessage =
						unmergedCommits === undefined
							? {
									en: "cannot confirm whether the branch still has unmerged commits (missing trusted baseline or query failed); kept conservatively. ",
									zh: "无法确认该分支是否仍有未合入提交（缺可信基线或查询失败），已保守保留",
								}
							: {
									en: `the branch still has ${unmergedCommits} commits that are not in ${record.base} (a zero-commit squash does not carry this unique history); kept. `,
									zh: `该分支仍有 ${unmergedCommits} 个提交不在 ${record.base} 里（squash 零提交不会带入这些独有历史），已保留`,
								};
					// Keeping the scene also blocks retrieving deliverables: the ignored files must be named, or force drop deletes the results along with it.
					const hasIgnored = shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] });
					const delivery = hasIgnored ? ignoredDelivery() : undefined;
					return {
						ok: true,
						...msg(
							`${mergeOutcome.en}.\n${basis.en}worktree and branch: ${record.path} (branch ${record.branch}).${delivery ? `\n${delivery.en}\nthese deliverables entered no commit; dropping with force: true deletes them too — move them out of the isolation directory first.` : ""}\nNext: to keep this history use strategy: "no-ff"; once these commits can be discarded, drop with force: true.`,
							`${mergeOutcome.zh}。\n${basis.zh}工作树与分支：${record.path}（分支 ${record.branch}）。${delivery ? `\n${delivery.zh}\n这些交付物没有进入任何提交，drop 传 force: true 会连同它们一起删除；要取回请先从隔离目录移走。` : ""}\n下一步：要保留这段历史可改用 strategy: "no-ff" 合入；确认这些提交可废弃后再 drop 并传 force: true。`,
						),
					};
				}
				// With unmerged deliverables or an unconfirmed list, leave it for the user to retrieve from the isolated directory.
				if (shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] })) {
					persistBranchLanding();
					const delivery = ignoredDelivery();
					const branchAhead = unmergedCommits !== undefined && unmergedCommits > 0;
					const recovery: BilingualMessage = branchAhead
						? {
								en: `Move the files you need out, then retry merge — but a plain retry merge cannot clean up this kept worktree while the branch still has ${unmergedCommits} commit(s) not merged into ${record.base}: retry with strategy: "no-ff" to absorb that history, pass dropIgnored: true on finish_wf if these are disposable build outputs (e.g. dist/), or pass force: true to drop the worktree and branch (this also deletes any remaining ignored files).`,
								zh: `移走需保留的文件后重试 merge——但该分支仍有 ${unmergedCommits} 个提交不在 ${record.base} 里，直接重试 merge 无法清理这个保留的工作树：请改用 strategy: "no-ff" 吸收该历史；若这些只是临时构建产物（如 dist/），可在 finish_wf 传 dropIgnored: true 直接清理结单，或传 force: true 丢弃工作树与分支（会连同剩余被忽略文件一起删除）。`,
							}
						: {
								en: `Move the files you need out, then retry merge; it cleans up once the retry succeeds and nothing is left to retrieve (not guaranteed after the baseline or branch state changes). If these are disposable build outputs (e.g. dist/), pass dropIgnored: true on finish_wf to discard them and complete settlement; if the branch still carries unmerged commits (for example after a squash merge already landed), use strategy: "no-ff" to absorb that history, or pass force: true once these commits can be discarded.`,
								zh: `移走需保留的文件后可重试 merge；重试成功且没有待取回文件时会清理（基线或分支状态变化后不保证成功）。若这些只是临时构建产物（如 dist/），可在 finish_wf 传 dropIgnored: true 忽略清理并完成结单；若分支仍带未合入提交（例如 squash 已落地），要保留历史请改用 strategy: "no-ff" 吸收该历史，确认可废弃后再传 force: true。`,
							};
					return {
						ok: true,
						...msg(
							`${mergeOutcome.en}.\n${delivery.en}\nthe isolation directory is kept: ${record.path} (branch ${record.branch}). ${recovery.en}`,
							`${mergeOutcome.zh}。\n${delivery.zh}\n隔离目录已保留：${record.path}（分支 ${record.branch}）。${recovery.zh}`,
						),
					};
				}
				const cleaned = removeWorktree(record, { teamName: state.paths.teamName });
				return {
					// The merge already landed: a failed cleanup is a warning about leftover records, never a merge failure.
					ok: true,
					...(cleaned.ok ? {} : { cleanupIncomplete: true }),
					...msg(
						cleaned.ok
							? `${mergeOutcome.en}; the worktree and branch are cleaned up.`
							: `${mergeOutcome.en}; the merge is already applied, but cleanup was incomplete: ${cleaned.reason ?? "unknown"}. The task can still close as merged; clean up the leftover worktree record later with worktree({ action: "drop", taskId: "${record.taskId}", force: true }) (or worktree({ action: "prune" }) when its branch has no unmerged commits).`,
						cleaned.ok
							? `${mergeOutcome.zh}，worktree 与分支已清理。`
							: `${mergeOutcome.zh}；合并已生效，但清理没干净：${cleaned.reasonZh ?? cleaned.reason ?? "未知"}。任务仍可按已合入结单；残留的工作树记录可稍后用 worktree({ action: "drop", taskId: "${record.taskId}", force: true })（或在分支无未合入提交时用 worktree({ action: "prune" })）清理。`,
					),
				};
			} finally {
				releaseTargetGit?.();
				releaseTarget?.();
			}
		},
		{ incremental },
	);
}
