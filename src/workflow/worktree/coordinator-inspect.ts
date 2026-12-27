import { existsSync } from "node:fs";
import { formatIntegrationDriftBlock } from "../acceptance.js";
import { computeIntegrationDrift } from "../acceptance-runner.js";
import {
	formatDepartmentDeliveryUnits,
	inspectDepartmentDeliveryUnits,
	previewDepartmentLinearUnits,
} from "../dept-delivery-units.js";
import { ownWorkflow, readWorkflowHistoryMap, readWorkflowLedgerDegraded } from "../graph-store.js";
import { collectWorkflowVerificationIds } from "../settlement-summary.js";
import { readTaskLedger } from "../task-store.js";
import {
	formatDeliveryTreeProvenanceLines,
	resolveDeliveryTreeProvenance,
	type DeliveryTreeProvenance,
} from "../tree-provenance.js";
import {
	acquireWorktreeLock,
	createSnapshotWorktree,
	currentBranch,
	headCommitOf,
	headTreeOf,
	inspectSnapshotDrift,
	inspectWorkingTreeDirtiness,
	inspectWorktreeDeliveryState,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	makeSnapshotWorktreeId,
	normalizeWorktreeShowFiles,
	normalizeWorktreeShowInclude,
	removeHeldLockFile,
	removeWorktree,
	renderWorktreeReview,
	resolveMergeTarget,
	reviewBaseOf,
	worktreeLockFile,
	type WorktreeMergeStrategy,
	type WorktreeShowOptions,
} from "../worktree.js";
import {
	formatIntegrationPreview,
	previewWorktreeIntegration,
	resolveIntegrationPreviewPlan,
	resolveIntegrationTargetDir,
	unknownIntegrationPreview,
	type IntegrationPreviewMode,
	type IntegrationPreviewResult,
} from "../worktree-integration-preview.js";
import {
	MAX_SNAPSHOT_WORKTREES_PER_OWNER,
	msg,
	type CoordinatorState,
	type CreateIntegrationSnapshotResult,
} from "./coordinator-shared.js";

/**
 * Verification-ledger subject ids for a non-snapshot worktree. Workflow pipeline worktrees (`wf-*`) record member shell
 * verifications under the step taskId, so they join `get_wf`'s workflow verification ids to detect stale trees.
 */
function worktreeProvenanceSubjectIds(state: CoordinatorState, taskId: string): string[] {
	const ids = new Set<string>([taskId]);
	try {
		const wf = ownWorkflow(readWorkflowLedgerDegraded(state.paths).ledger, taskId);
		if (wf) {
			for (const id of collectWorkflowVerificationIds(wf)) ids.add(id);
		}
	} catch {
		// Best-effort: fall back to the worktree id alone.
	}
	return [...ids];
}

export function inspectWorktree(
	state: CoordinatorState,
	taskId: string,
	options?: WorktreeShowOptions,
): { ok: boolean; message: string; messageZh?: string; diff?: string } {
	const record = state.worktreeOf(taskId);
	if (!record) {
		return {
			ok: false,
			...msg(`task ${taskId} has no isolated checkout (it may be running in the main directory)`, `任务 ${taskId} 没有隔离 checkout（它可能就在主目录跑的）`),
		};
	}
	if (!existsSync(record.path)) {
		return {
			ok: false,
			...msg(
				`the checkout is gone from ${record.path}; the remaining branch ${record.branch} can be inspected or dropped separately.`,
				`checkout 已不在 ${record.path}，剩余分支 ${record.branch} 可以单独检查或丢弃。`,
			),
		};
	}
	const detail = options?.detail ?? "full";
	if (detail === "summary" && (options?.offset !== undefined || options?.limit !== undefined)) {
		return {
			ok: false,
			...msg(
				'Refused: worktree show cannot combine detail="summary" with offset or limit (omit detail or pass detail="full" to paginate diff lines).',
				'已拒绝：worktree show 不能把 detail="summary" 与 offset 或 limit 混用（请省略 detail 或传 detail="full" 进行 diff 分页）。',
			),
		};
	}
	let files: string[] | undefined;
	if (options?.files !== undefined) {
		if (options.files.length === 0) {
			return {
				ok: false,
				...msg("Refused: worktree show files must contain at least one path.", "已拒绝：worktree show 的 files 至少需要一个文件路径。"),
			};
		}
		const checkedFiles = normalizeWorktreeShowFiles(options.files);
		if (!checkedFiles.ok) {
			return { ok: false, ...msg(checkedFiles.message, checkedFiles.messageZh) };
		}
		files = checkedFiles.files;
	}
	let include: WorktreeShowOptions["include"];
	if (options?.include !== undefined) {
		const checkedInclude = normalizeWorktreeShowInclude(options.include);
		if (!checkedInclude.ok) {
			return { ok: false, ...msg(checkedInclude.message, checkedInclude.messageZh) };
		}
		include = checkedInclude.categories;
	}
	if (options?.offset !== undefined && (!Number.isFinite(options.offset) || options.offset < 0 || !Number.isInteger(options.offset))) {
		return {
			ok: false,
			...msg("Refused: worktree show offset must be a non-negative integer.", "已拒绝：worktree show 的 offset 必须是非负整数。"),
		};
	}
	if (options?.limit !== undefined && (!Number.isFinite(options.limit) || options.limit < 1 || !Number.isInteger(options.limit))) {
		return {
			ok: false,
			...msg("Refused: worktree show limit must be a positive integer.", "已拒绝：worktree show 的 limit 必须是正整数。"),
		};
	}

	const includeDiff = detail !== "summary";
	const review = renderWorktreeReview(record.path, reviewBaseOf(record), {
		detail,
		...(files ? { files } : {}),
		...(include ? { include } : {}),
		...(options?.offset !== undefined ? { offset: options.offset } : {}),
		...(options?.limit !== undefined ? { limit: options.limit } : {}),
		taskId,
	});
	const liveBranch = currentBranch(record.path);
	const isSnapshot = isSnapshotWorktree(record);
	const branchLabel = isSnapshot
		? `(detached snapshot, baseline ${record.base || "unknown"}@${record.baseCommit?.slice(0, 8) ?? "?"})`
		: liveBranch && record.branch && liveBranch !== record.branch
			? `${liveBranch} (recorded ${record.branch}, baseline ${record.base || "unknown"})`
			: `${liveBranch || record.branch} (baseline ${record.base || "unknown"})`;
	const branchLabelZh = isSnapshot
		? `（分离快照，基线 ${record.base || "未知"}@${record.baseCommit?.slice(0, 8) ?? "?"}）`
		: liveBranch && record.branch && liveBranch !== record.branch
			? `${liveBranch}（记录为 ${record.branch}，基线 ${record.base || "未知"}）`
			: `${liveBranch || record.branch}（基线 ${record.base || "未知"}）`;
	const tag = isSnapshot
		? " [integration snapshot]"
		: isDepartmentWorktree(record) && record.department
			? ` [department main branch: ${record.department}]`
			: "";
	const tagZh = isSnapshot
		? " [集成快照]"
		: isDepartmentWorktree(record) && record.department
			? ` [部门主分支: ${record.department}]`
			: "";
	let driftSection = "";
	let provenance: DeliveryTreeProvenance | undefined;
	if (isSnapshot) {
		try {
			const meta = record.snapshotMeta;
			const drift = inspectSnapshotDrift(record, (id) => state.worktreeOf(id));
			const inputsText = meta?.inputs.map((item) => `${item.id}@${item.commit.slice(0, 8)}`).join(", ") || "(none)";
			const baseRev = record.baseCommit ? `${record.base}@${record.baseCommit.slice(0, 8)}` : record.base;
			const subjectIds = [
				record.taskId,
				...(meta?.subjectId ? [meta.subjectId] : []),
				...(meta?.inputs.map((item) => item.id) ?? []),
			];
			const snapDirtiness = existsSync(record.path) ? inspectWorkingTreeDirtiness(record.path) : undefined;
			const liveSnapTree = existsSync(record.path) ? headTreeOf(record.path) : undefined;
			const dirtyUnknown =
				snapDirtiness && !snapDirtiness.ok
					? "snapshot working tree status unreadable"
					: snapDirtiness && snapDirtiness.count > 0
						? `${snapDirtiness.count} uncommitted file(s) in snapshot checkout`
						: meta?.treeSha && liveSnapTree && liveSnapTree !== meta.treeSha
							? `snapshot HEAD tree (${liveSnapTree.slice(0, 12)}) differs from captured tree (${meta.treeSha.slice(0, 12)})`
							: undefined;
			provenance = resolveDeliveryTreeProvenance({
				stewardRoot: state.paths.root,
				resultTree: meta?.treeSha,
				baseRevision: baseRev,
				sourceRevision: inputsText,
				subjectIds,
				...(drift.exact ? {} : { staleReason: drift.summary }),
				...(dirtyUnknown ? { unknownReason: dirtyUnknown } : {}),
			});
			const lines = [
				`Snapshot: mode=${meta?.mode ?? "squash"} · tree=${meta?.treeSha?.slice(0, 12) ?? "?"} · owner=${record.owner ?? "boss"}`,
				`Inputs (${meta?.inputs.length ?? 0}): ${inputsText}`,
				`Freshness: ${drift.summary}`,
				...formatDeliveryTreeProvenanceLines(provenance),
			];
			driftSection = `\n\n${lines.join("\n")}`;
		} catch {
			// Best effort: never fail worktree show on snapshot drift inspection errors.
		}
	} else if (isDepartmentWorktree(record) && record.department) {
		try {
			const resolved = resolveMergeTarget(record);
			const targetDir = resolved.ok ? resolved.plan.targetDir : state.cwd;
			const wfHistory = readWorkflowHistoryMap(state.paths);
			const report = inspectDepartmentDeliveryUnits({
				targetDir,
				deptRecord: record,
				departmentName: record.department,
				wfHistory,
			});
			if (report.ok && (report.readyUnits.length > 0 || report.landedUnits.length > 0)) {
				driftSection = `\n\n${formatDepartmentDeliveryUnits(report)}`;
			}
		} catch {
			// Best effort: never fail worktree show if unit inspection hits an unusual git layout.
		}
	} else if (!isDepartmentWorktree(record)) {
		try {
			const resolved = resolveMergeTarget(record);
			const driftTargetDir = resolved.ok ? resolved.plan.targetDir : state.cwd;
			const ledgerRec = readTaskLedger(state.paths).get(taskId);
			const drift = computeIntegrationDrift({
				worktreePath: record.path,
				targetDir: driftTargetDir,
				...(record.base ? { baseBranch: record.base } : {}),
				...(ledgerRec?.deliverableTouchedFiles ? { taskFiles: ledgerRec.deliverableTouchedFiles } : {}),
				...(ledgerRec?.brief?.writeScope ? { writeScope: ledgerRec.brief.writeScope } : {}),
			});
			if (drift.aheadCommits > 0 || drift.diverged || drift.worktreeModifiedAfterDeliver) {
				const block = formatIntegrationDriftBlock(drift);
				if (block) driftSection = `\n\n${block}`;
			}
		} catch {
			// Best effort: never fail worktree show if drift inspection hits an unusual git layout.
		}
	}
	if (!isSnapshot && existsSync(record.path)) {
		try {
			const dirtiness = inspectWorkingTreeDirtiness(record.path);
			const liveTree = headTreeOf(record.path);
			const liveHead = headCommitOf(record.path);
			const baseRev = record.baseCommit ? `${record.base}@${record.baseCommit.slice(0, 8)}` : record.base;
			const sourceRev = liveHead ? `${record.taskId}@${liveHead.slice(0, 8)}` : record.taskId;
			provenance = resolveDeliveryTreeProvenance({
				stewardRoot: state.paths.root,
				resultTree: liveTree,
				baseRevision: baseRev,
				sourceRevision: sourceRev,
				subjectIds: worktreeProvenanceSubjectIds(state, record.taskId),
				...(!dirtiness.ok
					? { unknownReason: "working tree status unreadable" }
					: dirtiness.count > 0
						? { unknownReason: `${dirtiness.count} uncommitted file(s) in working tree` }
						: {}),
			});
			if (provenance.freshness === "current" || provenance.freshness === "stale") {
				driftSection = `${driftSection}\n\n${formatDeliveryTreeProvenanceLines(provenance).join("\n")}`;
			}
		} catch {
			// Best effort: never fail worktree show on provenance inspection.
		}
	}
	const delivery = inspectWorktreeDeliveryState(record);
	return {
		ok: true,
		...(provenance ? { provenance } : {}),
		...msg(
			`worktree: ${record.path}${tag}\nbranch: ${branchLabel}\ndelivery: ${delivery.badge}\n${review.summary}${driftSection}`,
			`worktree: ${record.path}${tagZh}\n分支: ${branchLabelZh}\n交付状态: ${delivery.badgeZh}\n${review.summaryZh}${driftSection}`,
		),
		...(includeDiff ? { diff: review.diff } : {}),
	};
}

function attachPreviewTreeProvenance(
	stewardRoot: string,
	preview: IntegrationPreviewResult,
	extraSubjectIds: readonly string[],
): IntegrationPreviewResult {
	if (preview.verdict !== "clean" || !preview.finalTreeSha) return preview;
	const baseRev = preview.baseHead ? `${preview.baseBranch}@${preview.baseHead.slice(0, 8)}` : preview.baseBranch;
	const sourceRev =
		preview.resolvedInputs && preview.resolvedInputs.length > 0
			? preview.resolvedInputs.map((i) => `${i.id}@${i.commit.slice(0, 8)}`).join(", ")
			: preview.subjectId;
	const subjectIds = [
		...extraSubjectIds,
		...(preview.subjectId ? [preview.subjectId] : []),
		...preview.sequence,
		...(preview.resolvedInputs?.map((i) => i.id) ?? []),
	];
	const provenance = resolveDeliveryTreeProvenance({
		stewardRoot,
		resultTree: preview.finalTreeSha,
		baseRevision: baseRev,
		sourceRevision: sourceRev,
		subjectIds,
	});
	const next: IntegrationPreviewResult = { ...preview, provenance };
	next.text = formatIntegrationPreview(next);
	return next;
}

export function previewIntegration(
	state: CoordinatorState,
	ids: readonly string[],
	options: {
		targetDir?: string;
		strategy?: IntegrationPreviewMode;
		units?: readonly string[];
		errors?: ReadonlyMap<string, string>;
	} = {},
): IntegrationPreviewResult {
	const wantsLinear = options.strategy === "linear" || options.units !== undefined;
	if (wantsLinear) {
		const makeUnknown = (subjectId: string | undefined, error: string): IntegrationPreviewResult =>
			unknownIntegrationPreview({
				mode: "linear",
				sequence: options.units ?? [],
				heldBack: options.units ?? [],
				...(subjectId ? { subjectId } : {}),
				error,
			});
		if (ids.length !== 1) {
			return makeUnknown(
				undefined,
				'Refused: linear integration preview (strategy="linear" or units) requires a single department worktree id.',
			);
		}
		const onlyId = ids[0]!;
		const preError = options.errors?.get(onlyId);
		if (preError) return makeUnknown(onlyId, preError);
		const record = state.worktreeOf(onlyId);
		if (!record) return makeUnknown(onlyId, `task ${onlyId} has no isolated checkout`);
		if (!isDepartmentWorktree(record) || !record.department) {
			return makeUnknown(
				onlyId,
				`Refused: linear integration preview (strategy="linear" or units) only applies to department worktrees (got ${onlyId}).`,
			);
		}
		const targetRes = resolveIntegrationTargetDir([{ id: onlyId, record }], options.targetDir, state.cwd);
		const wfHistory = readWorkflowHistoryMap(state.paths);
		const linearPreview = previewDepartmentLinearUnits({
			targetDir: targetRes.ok ? targetRes.targetDir : state.cwd,
			deptRecord: record,
			departmentName: record.department,
			...(options.units !== undefined ? { units: options.units } : {}),
			wfHistory,
		});
		return attachPreviewTreeProvenance(state.paths.root, linearPreview, [onlyId]);
	}

	const items = ids.map((id) => {
		const preError = options.errors?.get(id);
		if (preError) return { id, error: preError };
		const record = state.worktreeOf(id);
		if (!record) return { id, error: `task ${id} has no isolated checkout` };
		return { id, record };
	});
	const requestedStrategy: WorktreeMergeStrategy | undefined =
		options.strategy === "squash" || options.strategy === "no-ff" ? options.strategy : undefined;
	const makeUnknownBranch = (error: string): IntegrationPreviewResult =>
		unknownIntegrationPreview({ mode: requestedStrategy, sequence: ids, error });
	// Target/strategy follow the real merge judgement shared with finish_wf: nested targets switch to no-ff, mixed
	// targets fail closed, and an explicit squash on a nested target is refused instead of silently previewed.
	const plan = resolveIntegrationPreviewPlan({
		items,
		...(options.targetDir !== undefined ? { targetDir: options.targetDir } : {}),
		...(requestedStrategy ? { strategy: requestedStrategy } : {}),
		fallbackTargetDir: state.cwd,
	});
	if (!plan.ok) return makeUnknownBranch(plan.error);
	const branchPreview = previewWorktreeIntegration({
		targetDir: plan.targetDir,
		items,
		...(plan.strategy ? { strategy: plan.strategy } : {}),
	});
	return attachPreviewTreeProvenance(state.paths.root, branchPreview, ids);
}

/**
 * Materialize a clean simulated integration combination into a disposable detached worktree (`snap-*`) without creating
 * any git branch or touching the target trunk/department branch. Fail-closed on conflict or unknown status; enforces
 * a per-owner cap (`MAX_SNAPSHOT_WORKTREES_PER_OWNER`) by evicting the oldest idle snapshot.
 */
export function createIntegrationSnapshot(
	state: CoordinatorState,
	ids: readonly string[],
	options: {
		owner: string;
		department?: string;
		targetDir?: string;
		strategy?: IntegrationPreviewMode;
		units?: readonly string[];
		errors?: ReadonlyMap<string, string>;
		busySnapshotIds?: ReadonlySet<string>;
		workflowSnapshotIds?: ReadonlySet<string>;
	},
): CreateIntegrationSnapshotResult {
	const targetResolution = resolveIntegrationTargetDir(
		ids.map((id) => ({ id, record: state.worktreeOf(id) })),
		options.targetDir,
		state.cwd,
	);
	const owner = options.owner.trim() || "boss";
	const mergedErrors = new Map<string, string>(options.errors ?? []);
	for (const id of ids) {
		if (mergedErrors.has(id)) continue;
		const rec = state.worktreeOf(id);
		if (rec && isSnapshotWorktree(rec)) {
			mergedErrors.set(id, `${id} is already an integration snapshot and cannot be used as a snapshot input`);
		} else if (rec && isScratchWorktree(rec)) {
			mergedErrors.set(id, `${id} is an experimental scratch worktree and cannot be used as a snapshot input`);
		}
	}
	if (!targetResolution.ok) {
		const preview = previewIntegration(state, ids, {
			...(options.strategy ? { strategy: options.strategy } : {}),
			...(options.units !== undefined ? { units: options.units } : {}),
			...(mergedErrors.size > 0 ? { errors: mergedErrors } : {}),
		});
		return {
			ok: false,
			preview,
			message: `Snapshot not created (integration verdict: ${preview.verdict}).\n${preview.text}`,
		};
	}
	const targetDir = targetResolution.targetDir;
	if (ids.length === 0) {
		const emptyPreview = previewIntegration(state, [], {
			targetDir,
			...(options.strategy ? { strategy: options.strategy } : {}),
			...(options.units !== undefined ? { units: options.units } : {}),
		});
		return {
			ok: false,
			preview: emptyPreview,
			message: 'Refused: worktree({ action: "snapshot" }) requires at least one id (pass id or ids).',
		};
	}
	const preview = previewIntegration(state, ids, {
		targetDir,
		...(options.strategy ? { strategy: options.strategy } : {}),
		...(options.units !== undefined ? { units: options.units } : {}),
		...(mergedErrors.size > 0 ? { errors: mergedErrors } : {}),
	});
	if (!preview.ok || preview.verdict !== "clean") {
		return {
			ok: false,
			preview,
			message: `Snapshot not created (integration verdict: ${preview.verdict}).\n${preview.text}`,
		};
	}
	if (!preview.finalTreeSha || !preview.baseHead || !preview.resolvedInputs || preview.resolvedInputs.length === 0) {
		return {
			ok: false,
			preview,
			message: `Snapshot not created: integration preview produced no materializable commit tree.\n${preview.text}`,
		};
	}

	const busy = options.busySnapshotIds ?? new Set<string>();
	const workflowBusy = options.workflowSnapshotIds ?? new Set<string>();
	const existingOwnerSnaps = state
		.worktreeList()
		.filter((entry) => isSnapshotWorktree(entry) && Boolean(entry.snapshotMeta) && (entry.owner ?? "boss") === owner)
		.sort((a, b) => a.createdAt - b.createdAt);
	let evictedSnapshotId: string | undefined;
	if (existingOwnerSnaps.length >= MAX_SNAPSHOT_WORKTREES_PER_OWNER) {
		let remaining = existingOwnerSnaps.length;
		for (const candidate of existingOwnerSnaps) {
			if (remaining < MAX_SNAPSHOT_WORKTREES_PER_OWNER) break;
			if (busy.has(candidate.taskId)) continue;
			const lockPath = worktreeLockFile(candidate.stateRoot ?? state.cwd, candidate.taskId, state.paths.teamName);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				const fresh = state.worktreeOf(candidate.taskId);
				if (!fresh || !isSnapshotWorktree(fresh)) {
					remaining -= 1;
					continue;
				}
				const cleaned = removeWorktree(fresh, { force: true, teamName: state.paths.teamName });
				if (cleaned.ok) {
					evictedSnapshotId = fresh.taskId;
					remaining -= 1;
					removeHeldLockFile(lockPath, release);
					release = undefined;
				}
			} catch {
				// Busy in another process — try the next oldest snapshot.
			} finally {
				release?.();
			}
		}
		if (remaining >= MAX_SNAPSHOT_WORKTREES_PER_OWNER) {
			const busySnaps = existingOwnerSnaps.filter((s) => busy.has(s.taskId));
			const idsList = existingOwnerSnaps
				.map(
					(s) =>
						`${s.taskId}${busy.has(s.taskId) ? (workflowBusy.has(s.taskId) ? " (in use by running workflow)" : " (running bg_task)") : ""}`,
				)
				.join(", ");
			const bgBusy = busySnaps.some((s) => !workflowBusy.has(s.taskId));
			const workflowBusyFound = busySnaps.some((s) => workflowBusy.has(s.taskId));
			const waitHint =
				bgBusy && workflowBusyFound
					? "Wait for the running workflow step and bg_task to finish, or drop a snapshot first."
					: workflowBusyFound
						? "Wait for the running workflow step (or draining task) to finish, or drop a snapshot first."
						: "Wait for a running bg_task to finish or drop a snapshot first.";
			return {
				ok: false,
				preview,
				message: `Refused: ${owner} already has ${remaining} active integration snapshot(s) (${idsList}), reaching the limit of ${MAX_SNAPSHOT_WORKTREES_PER_OWNER}, and none are idle to evict. ${waitHint}`,
			};
		}
	}

	const snapshotId = makeSnapshotWorktreeId();
	const subjectWorktree = preview.subjectId ? state.worktreeOf(preview.subjectId) : undefined;
	const subjectCommit = subjectWorktree ? headCommitOf(subjectWorktree.path) : undefined;
	try {
		const record = createSnapshotWorktree({
			root: state.cwd,
			stateRoot: state.cwd,
			teamName: state.paths.teamName,
			snapshotId,
			targetDir,
			baseBranch: preview.baseBranch,
			baseCommit: preview.baseHead,
			treeSha: preview.finalTreeSha,
			mode: preview.mode,
			inputs: preview.resolvedInputs,
			owner,
			...(options.department !== undefined ? { department: options.department } : {}),
			...(preview.subjectId ? { subjectId: preview.subjectId } : {}),
			...(subjectCommit ? { subjectCommit } : {}),
		});
		const inputList = preview.resolvedInputs.map((item) => `${item.id}@${item.commit.slice(0, 8)}`).join(", ");
		const evictedNote = evictedSnapshotId ? `\nevicted oldest idle snapshot: ${evictedSnapshotId}` : "";
		const dirtyBaseNote = preview.baseDirty ? " (target has uncommitted changes; snapshot uses committed HEAD)" : "";
		const commitsCount = preview.mode === "linear" ? preview.resolvedInputs.length : 1;
		const singleInputRecord =
			preview.mode !== "linear" && preview.resolvedInputs.length === 1 && !preview.resolvedInputs[0]?.treeOid
				? state.worktreeOf(preview.resolvedInputs[0]!.id)
				: undefined;
		const isDeptDeliverySnapshot =
			(preview.mode === "linear" && Boolean(subjectWorktree && isDepartmentWorktree(subjectWorktree))) ||
			Boolean(singleInputRecord && isDepartmentWorktree(singleInputRecord));
		const nextHint = isDeptDeliverySnapshot
			? `Next: run bg_task({ snapshotId: "${record.taskId}", command: "..." }) to verify without touching ${preview.baseBranch}; then land atomically with worktree({ action: "merge", snapshotId: "${record.taskId}" }) (or discard with worktree({ action: "drop", id: "${record.taskId}" })).`
			: `Next: run bg_task({ snapshotId: "${record.taskId}", command: "..." }) to verify the combined result without touching ${preview.baseBranch}; clean up with worktree({ action: "drop", id: "${record.taskId}" }) or worktree({ action: "prune" }) when done.`;
		const message = [
			`Created integration snapshot ${record.taskId} (${preview.mode}, detached HEAD — no git branch created)`,
			`path: ${record.path}`,
			`base: ${preview.baseBranch}@${preview.baseHead.slice(0, 8)}${dirtyBaseNote}`,
			`inputs (${preview.resolvedInputs.length}): ${inputList}`,
			`commits: ${commitsCount} · tree: ${preview.finalTreeSha.slice(0, 12)}`,
			`${nextHint}${evictedNote}`,
		].join("\n");
		return {
			ok: true,
			record,
			preview,
			...(evictedSnapshotId ? { evictedSnapshotId } : {}),
			message,
		};
	} catch (error) {
		return {
			ok: false,
			preview,
			message: `Failed to materialize integration snapshot: ${(error as Error).message}`,
		};
	}
}
