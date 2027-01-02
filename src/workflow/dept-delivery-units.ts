/**
 * Department delivery-unit inspection, deterministic dependency inference, and atomic linear
 * per-unit merge (`strategy: "linear"`, optional `units: [...]`) onto a superior baseline branch.
 *
 * Zero extra Manager ceremony: every subordinate `finish_wf({ merge: true })` landed onto a
 * department branch (`--no-ff`) forms one atomic first-parent commit carrying `Ordon-Unit: <wfId>`,
 * and direct Manager commits appear as regular single-parent units. Dependencies are inferred
 * mechanically from explicit workflow edges and zero-side-effect `git merge-tree --merge-base`
 * patch-applicability checks; `strategy: "linear"` preflights the entire selected sequence before
 * touching the target checkout and automatically keeps the department worktree open whenever any
 * unit is held back.
 */

import { existsSync } from "node:fs";
import { STATE_PATHS } from "../project/state-paths.js";
import {
	deliveryEvidenceOf,
	extractUnitTrailers,
	formatDepartmentDeliveryUnits,
	formatDepartmentOutputsForReady,
	gitTrim,
	inspectDepartmentDeliveryUnits,
	runGit,
	serializeDepartmentUnitsForJson,
	ORDON_UNIT_TRAILER,
	type DeliveryEvidenceConfidence,
	type DeliveryEvidenceSource,
	type DeliveryUnitEvidence,
	type DepartmentDeliveryReport,
	type DepartmentDeliveryUnit,
	type DepartmentDependencyEdge,
	type SerializedDepartmentUnit,
} from "./dept-unit-inspect.js";
import type { GraphWorkflowHistoryRecord } from "./graph-model.js";
import { redactCommandSecrets } from "./report.js";

export {
	deliveryEvidenceOf,
	formatDepartmentDeliveryUnits,
	formatDepartmentOutputsForReady,
	gitTrim,
	inspectDepartmentDeliveryUnits,
	serializeDepartmentUnitsForJson,
	ORDON_UNIT_TRAILER,
	type DeliveryEvidenceConfidence,
	type DeliveryEvidenceSource,
	type DeliveryUnitEvidence,
	type DepartmentDeliveryReport,
	type DepartmentDeliveryUnit,
	type DepartmentDependencyEdge,
	type SerializedDepartmentUnit,
};
import {
	canonicalDir,
	checkMergeTargetBranch,
	dirtyProjectFiles,
	headTreeOf,
	ignoredArtifacts,
	pendingGitState,
	probeBranchTreeEquivalence,
	PROJECT_PATHS,
	recordWorktreeLandings,
	shouldKeepWorktree,
	type SnapshotMergeVerification,
	type WorktreeLandingRecord,
	type WorktreeRecord,
} from "./worktree.js";
import {
	formatIntegrationPreview,
	inspectIntegrationCheckoutPrecondition,
	simulateCommitSequence,
	type CombinedIntegrationStep,
	type IntegrationPreviewResult,
} from "./worktree-integration-preview.js";

export interface LinearDepartmentMergeResult {
	ok: boolean;
	landedUnits: Array<{ unitId: string; title: string; commit: string }>;
	heldBackUnits: string[];
	keepWorktree: boolean;
	diffEmptyAfterMerge: boolean;
	baseHead?: string;
	resultTree?: string;
	message: string;
	messageZh: string;
}

function isNestedDepartmentTarget(targetDir: string, deptRecord: WorktreeRecord): boolean {
	return canonicalDir(targetDir) !== canonicalDir(deptRecord.root);
}

function buildLinearCommitMessage(unit: DepartmentDeliveryUnit): string {
	const cleanSubject = redactCommandSecrets(unit.title || unit.subject || `ordon: ${unit.unitId}`).trim();
	const bodyLines: string[] = [];
	if (unit.body.trim()) {
		bodyLines.push(unit.body.trim());
	}
	const hasTrailer = extractUnitTrailers(unit.body).includes(unit.unitId);
	if (!hasTrailer) {
		bodyLines.push(`${ORDON_UNIT_TRAILER}: ${unit.unitId}`);
	}
	return bodyLines.length > 0 ? `${cleanSubject}\n\n${bodyLines.join("\n\n")}` : cleanSubject;
}

function buildSquashUnitsCommitMessage(
	selected: readonly DepartmentDeliveryUnit[],
	customMessage: string | undefined,
	departmentName: string,
): string {
	const fallbackSubject =
		selected.length === 1
			? selected[0]!.title || selected[0]!.subject || `ordon: ${selected[0]!.unitId}`
			: `ordon(${departmentName}): merge ${selected.map((u) => u.unitId).join(", ")}`;
	const cleanBase = redactCommandSecrets(customMessage?.trim() || fallbackSubject).trim();
	const existingTrailers = new Set(extractUnitTrailers(cleanBase));
	const trailerLines: string[] = [];
	for (const unit of selected) {
		for (const id of [unit.unitId, ...(unit.wfId && unit.wfId !== unit.unitId ? [unit.wfId] : [])]) {
			if (!existingTrailers.has(id)) {
				existingTrailers.add(id);
				trailerLines.push(`${ORDON_UNIT_TRAILER}: ${id}`);
			}
		}
	}
	return trailerLines.length > 0 ? `${cleanBase}\n\n${trailerLines.join("\n")}` : cleanBase;
}

/** Shared unit selection & validation used by both `previewDepartmentLinearUnits` and `linearMergeDepartmentUnits`. */
function resolveSelectedDepartmentUnits(
	report: DepartmentDeliveryReport,
	deptWorktreeId: string,
	units?: readonly string[],
):
	| { ok: true; selected: DepartmentDeliveryUnit[]; heldBackUnits: string[] }
	| { ok: false; message: string; messageZh: string } {
	let selected: DepartmentDeliveryUnit[];
	if (units !== undefined) {
		const tokens = units.map((t) => t.trim()).filter(Boolean);
		if (tokens.length === 0) {
			return {
				ok: false,
				message: "Refused: linear unit list must contain at least one non-empty unit id or commit SHA.",
				messageZh: "拒绝：linear 单元列表至少需要包含一个非空的单元 ID 或提交 SHA。",
			};
		}
		const picked: DepartmentDeliveryUnit[] = [];
		const pickedIds = new Set<string>();
		for (const token of tokens) {
			const matchReady = report.readyUnits.filter(
				(u) =>
					u.unitId === token ||
					u.wfId === token ||
					u.sha === token ||
					(token.length >= 4 && u.sha.startsWith(token)),
			);
			if (matchReady.length === 0) {
				const alreadyLanded = report.landedUnits.find(
					(u) =>
						u.unitId === token ||
						u.wfId === token ||
						u.sha === token ||
						(token.length >= 4 && u.sha.startsWith(token)),
				);
				if (alreadyLanded) {
					return {
						ok: false,
						message: `Refused: unit "${token}" (${alreadyLanded.unitId}) is already landed on ${report.baseBranch}.`,
						messageZh: `拒绝：单元 "${token}"（${alreadyLanded.unitId}）已合入 ${report.baseBranch}。`,
					};
				}
				return {
					ok: false,
					message: `Refused: unknown delivery unit "${token}" on ${deptWorktreeId}. Ready units: ${report.readyUnits.map((u) => u.unitId).join(", ") || "(none)"}.`,
					messageZh: `拒绝：在 ${deptWorktreeId} 上找不到交付单元 "${token}"。当前就绪单元：${report.readyUnits.map((u) => u.unitId).join("、") || "（无）"}。`,
				};
			}
			if (matchReady.length > 1) {
				return {
					ok: false,
					message: `Refused: unit prefix "${token}" is ambiguous (${matchReady.map((u) => u.unitId).join(", ")}); specify a full unit id or longer SHA.`,
					messageZh: `拒绝：单元前缀 "${token}" 存在歧义（${matchReady.map((u) => u.unitId).join("、")}），请提供完整单元 ID 或更长的 SHA。`,
				};
			}
			const found = matchReady[0]!;
			if (pickedIds.has(found.unitId)) {
				return {
					ok: false,
					message: `Refused: duplicate unit "${found.unitId}" in linear units list.`,
					messageZh: `拒绝：linear 单元列表中重复指定了 "${found.unitId}"。`,
				};
			}
			pickedIds.add(found.unitId);
			picked.push(found);
		}
		selected = picked;
	} else {
		selected = [...report.readyUnits];
	}
	// One consolidated guard for both explicit selections and the default full selection: an unknown unit must never be
	// auto-replayed (preview reports unknown and linear merge fails without touching the target).
	const unknownUnit = selected.find((u) => u.baseCheckStatus === "unknown");
	if (unknownUnit) {
		const reason = unknownUnit.baseCheckError ?? "base verification is unknown";
		return {
			ok: false,
			message: `Refused: unit "${unknownUnit.unitId}" (${unknownUnit.shortSha}) cannot be auto-replayed on ${report.baseBranch}: ${reason}.`,
			messageZh: `拒绝：单元 "${unknownUnit.unitId}"（${unknownUnit.shortSha}）在 ${report.baseBranch} 上无法自动重放：${reason}。`,
		};
	}
	const selectedSet = new Set(selected.map((u) => u.unitId));
	const heldBackUnits = report.readyUnits.filter((u) => !selectedSet.has(u.unitId)).map((u) => u.unitId);
	return { ok: true, selected, heldBackUnits };
}

/**
 * Zero-side-effect linear unit-sequence integration preview (`worktree({ action: "show", id: "dept-*", integration: true, strategy: "linear", units })`).
 * Executes the EXACT same `simulateCommitSequence(..., mode: "linear")` preflight as `linearMergeDepartmentUnits`.
 */
export function previewDepartmentLinearUnits(options: {
	targetDir: string;
	deptRecord: WorktreeRecord;
	departmentName: string;
	units?: readonly string[];
	wfHistory?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
}): IntegrationPreviewResult {
	const { targetDir, deptRecord, departmentName, wfHistory } = options;
	// An unfinished Git operation (e.g. a rebase) leaves the target on a detached HEAD. The preview reports that state
	// through `targetPrecondition` and the linear merge refuses it first, so skip the derived branch refusal here;
	// otherwise the preview would emit a misleading "switch back to <branch>" hint.
	const pending = pendingGitState(targetDir);
	const branchRefusal = pending
		? undefined
		: checkMergeTargetBranch(
			targetDir,
			deptRecord.base,
			isNestedDepartmentTarget(targetDir, deptRecord),
		);
	const report = inspectDepartmentDeliveryUnits({ targetDir, deptRecord, departmentName, wfHistory });
	const targetPrecondition = inspectIntegrationCheckoutPrecondition(targetDir);
	const sourcePrecondition = existsSync(deptRecord.path)
		? inspectIntegrationCheckoutPrecondition(deptRecord.path)
		: undefined;
	const baseDirty = (targetPrecondition.uncommittedFiles ?? 0) > 0;
	const baseShort = report.baseHead ? `${report.baseBranch}@${report.baseHead.slice(0, 8)}` : report.baseBranch;

	if (!report.ok || !report.baseHead || branchRefusal) {
		const error = branchRefusal?.en ?? report.error ?? "failed to inspect department delivery units";
		const out: IntegrationPreviewResult = {
			ok: false,
			verdict: "unknown",
			mode: "linear",
			subjectId: deptRecord.taskId,
			baseBranch: report.baseBranch,
			...(report.baseHead ? { baseHead: report.baseHead } : {}),
			baseDirty,
			targetPrecondition,
			...(sourcePrecondition ? { sourcePrecondition } : {}),
			sequence: [...(options.units ?? [])],
			individual: [],
			combined: [],
			cleanOrder: [],
			heldBack: [...(options.units ?? [])],
			error,
			text: "",
		};
		out.text = formatIntegrationPreview(out);
		return out;
	}

	const resolved = resolveSelectedDepartmentUnits(report, deptRecord.taskId, options.units);
	if (!resolved.ok) {
		const out: IntegrationPreviewResult = {
			ok: false,
			verdict: "unknown",
			mode: "linear",
			subjectId: deptRecord.taskId,
			baseBranch: report.baseBranch,
			baseHead: report.baseHead,
			baseDirty,
			targetPrecondition,
			...(sourcePrecondition ? { sourcePrecondition } : {}),
			sequence: [...(options.units ?? [])],
			individual: [],
			combined: [],
			cleanOrder: [],
			heldBack: [...(options.units ?? [])],
			error: resolved.message,
			text: "",
		};
		out.text = formatIntegrationPreview(out);
		return out;
	}

	if (report.readyUnits.length === 0) {
		const out: IntegrationPreviewResult = {
			ok: true,
			verdict: "clean",
			mode: "linear",
			subjectId: deptRecord.taskId,
			baseBranch: report.baseBranch,
			baseHead: report.baseHead,
			baseDirty,
			targetPrecondition,
			...(sourcePrecondition ? { sourcePrecondition } : {}),
			sequence: [],
			individual: [],
			combined: [],
			cleanOrder: [],
			heldBack: [],
			text: "",
		};
		out.text = `${formatIntegrationPreview(out)}\n\n(no unlanded delivery units on ${deptRecord.taskId}; already up to date on ${baseShort})`;
		return out;
	}

	const { selected } = resolved;
	const unitById = new Map(selected.map((u) => [u.unitId, u] as const));
	const sim = simulateCommitSequence({
		targetDir,
		baseCommit: report.baseHead,
		baseLabel: baseShort,
		steps: selected.map((u) => ({
			id: u.unitId,
			commit: u.sha,
			mergeBase: u.parent1,
			touchedFiles: u.touchedFiles,
		})),
		mode: "linear",
		continueOnFailure: false,
		includeFirstStep: true,
	});

	const appliedSoFar = new Set<string>();
	const combined: CombinedIntegrationStep[] = sim.steps.map((s) => {
		const unit = unitById.get(s.toId);
		let dependencyHint: string | undefined;
		if (s.verdict === "conflict" && unit) {
			const missingDeps = unit.requires.filter((dep) => !appliedSoFar.has(dep));
			if (missingDeps.length > 0) dependencyHint = `requires ${missingDeps.join(", ")}`;
		}
		if (s.verdict === "clean") appliedSoFar.add(s.toId);
		return {
			fromLabel: s.fromLabel,
			toId: s.toId,
			status: s.verdict,
			overlappingFiles: s.overlappingFiles,
			conflictingFiles: s.conflictingFiles,
			...(s.error ? { error: s.error } : {}),
			...(dependencyHint ? { dependencyHint } : {}),
		};
	});

	const out: IntegrationPreviewResult = {
		ok: sim.verdict !== "unknown",
		verdict: sim.verdict,
		mode: "linear",
		subjectId: deptRecord.taskId,
		baseBranch: report.baseBranch,
		baseHead: report.baseHead,
		baseDirty,
		targetPrecondition,
		...(sourcePrecondition ? { sourcePrecondition } : {}),
		sequence: selected.map((u) => u.unitId),
		individual: [],
		combined,
		cleanOrder: sim.cleanOrder,
		heldBack: sim.heldBack,
		...(sim.verdict === "clean" && sim.finalTreeSha ? { finalTreeSha: sim.finalTreeSha } : {}),
		...(selected.length > 0 ? { resolvedInputs: selected.map((u) => ({ id: u.unitId, commit: u.sha })) } : {}),
		...(sim.firstFailure?.verdict === "unknown" && sim.firstFailure.error ? { error: sim.firstFailure.error } : {}),
		text: "",
	};
	out.text = formatIntegrationPreview(out);
	return out;
}

export function linearMergeDepartmentUnits(options: {
	targetDir: string;
	deptRecord: WorktreeRecord;
	departmentName: string;
	units?: readonly string[];
	mode?: "linear" | "squash";
	message?: string;
	keepWorktree?: boolean;
	allowDirtyMain?: boolean;
	teamName?: string;
	wfHistory?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
	snapshotVerification?: SnapshotMergeVerification;
}): LinearDepartmentMergeResult {
	const { targetDir, deptRecord, departmentName, wfHistory, snapshotVerification } = options;
	const mergeMode: "linear" | "squash" = options.mode === "squash" ? "squash" : "linear";
	const modeLabelEn = mergeMode === "squash" ? "selective squash merge" : "linear merge";
	const modeLabelZh = mergeMode === "squash" ? "选择性 squash 合并" : "linear 合并";
	const fail = (message: string, messageZh: string): LinearDepartmentMergeResult => ({
		ok: false,
		landedUnits: [],
		heldBackUnits: [],
		keepWorktree: true,
		diffEmptyAfterMerge: false,
		message,
		messageZh,
	});

	const pending = pendingGitState(targetDir);
	if (pending) {
		return fail(
			`Target directory ${targetDir} has an unfinished Git ${pending.kind}; resolve it before ${modeLabelEn}.`,
			`目标目录 ${targetDir} 存在未完成的 Git ${pending.kind}，请先处理后再执行${modeLabelZh}。`,
		);
	}
	const branchRefusal = checkMergeTargetBranch(
		targetDir,
		deptRecord.base,
		isNestedDepartmentTarget(targetDir, deptRecord),
	);
	if (branchRefusal) return fail(branchRefusal.en, branchRefusal.zh);
	if (!options.allowDirtyMain) {
		const dirty = dirtyProjectFiles(targetDir);
		if (!dirty.ok) {
			return fail(
				`Cannot read working tree status of ${targetDir}; ${modeLabelEn} refused.`,
				`无法读取 ${targetDir} 的工作区状态，已拒绝${modeLabelZh}。`,
			);
		}
		if (dirty.files.length > 0) {
			return fail(
				`Target directory ${targetDir} has uncommitted changes (${dirty.files.length + dirty.more} file(s)); commit or stash before ${modeLabelEn}.`,
				`目标目录 ${targetDir} 存在未提交改动（共 ${dirty.files.length + dirty.more} 个文件），请先提交或暂存后再执行${modeLabelZh}。`,
			);
		}
	}

	let deptHasIgnoredArtifacts = false;
	if (existsSync(deptRecord.path)) {
		const deptPending = pendingGitState(deptRecord.path);
		if (deptPending) {
			return fail(
				`Refused: department worktree ${deptRecord.taskId} (${deptRecord.path}) has an unfinished Git ${deptPending.kind}; resolve it in the department branch before merging.`,
				`拒绝：部门工作树 ${deptRecord.taskId}（${deptRecord.path}）存在未完成的 Git ${deptPending.kind}；请先在部门分支内处理收口后再合入。`,
			);
		}
		const deptDirty = dirtyProjectFiles(deptRecord.path);
		if (!deptDirty.ok) {
			return fail(
				`Refused: cannot read working tree status of department worktree ${deptRecord.taskId} (${deptRecord.path}); ${modeLabelEn} aborted to protect uncommitted work.`,
				`拒绝：无法读取部门工作树 ${deptRecord.taskId}（${deptRecord.path}）的工作区状态；为保护未提交改动，已拒绝${modeLabelZh}。`,
			);
		}
		if (deptDirty.files.length > 0) {
			const count = deptDirty.files.length + deptDirty.more;
			const sample = deptDirty.files.slice(0, 5).join(", ");
			const moreSuffix = deptDirty.more > 0 ? ` (+${deptDirty.more} more)` : "";
			return fail(
				`Refused: department worktree ${deptRecord.taskId} has uncommitted changes (${count} file(s): ${sample}${moreSuffix}). ${mergeMode === "squash" ? "Selective squash merge" : "Linear merge"} only replays committed units; commit/settle them in the department branch before merging.`,
				`拒绝：部门工作树 ${deptRecord.taskId} 存在未提交改动（共 ${count} 个文件：${sample}${moreSuffix}）。${modeLabelZh}仅重放已提交单元；请先在部门分支提交或清理后再合入。`,
			);
		}
		deptHasIgnoredArtifacts = shouldKeepWorktree(ignoredArtifacts(deptRecord.path));
	}

	const report = inspectDepartmentDeliveryUnits({ targetDir, deptRecord, departmentName, wfHistory });
	if (!report.ok || !report.baseHead || !report.deptHead) {
		const err = report.error ?? "failed to inspect department delivery units";
		return fail(`Linear merge failed for ${deptRecord.taskId}: ${err}`, `${deptRecord.taskId} 的 linear 合并失败：${err}`);
	}
	if (snapshotVerification) {
		if (report.baseHead !== snapshotVerification.expectedBaseCommit) {
			return fail(
				`Refused: snapshot ${snapshotVerification.snapshotId} is stale — target ${report.baseBranch} moved (${snapshotVerification.expectedBaseCommit.slice(0, 8)} → ${report.baseHead.slice(0, 8)}). Recreate the snapshot and re-verify before merging.`,
				`拒绝：快照 ${snapshotVerification.snapshotId} 已过期——目标分支 ${report.baseBranch} 已变化（${snapshotVerification.expectedBaseCommit.slice(0, 8)} → ${report.baseHead.slice(0, 8)}），请重新生成快照并验证后再合入。`,
			);
		}
		if (snapshotVerification.expectedSourceCommit && report.deptHead !== snapshotVerification.expectedSourceCommit) {
			return fail(
				`Refused: snapshot ${snapshotVerification.snapshotId} is stale — department branch ${deptRecord.taskId} moved (${snapshotVerification.expectedSourceCommit.slice(0, 8)} → ${report.deptHead.slice(0, 8)}). Recreate the snapshot and re-verify before merging.`,
				`拒绝：快照 ${snapshotVerification.snapshotId} 已过期——部门分支 ${deptRecord.taskId} 已变化（${snapshotVerification.expectedSourceCommit.slice(0, 8)} → ${report.deptHead.slice(0, 8)}），请重新生成快照并验证后再合入。`,
			);
		}
	}
	const resolved = resolveSelectedDepartmentUnits(report, deptRecord.taskId, options.units);
	if (!resolved.ok) return fail(resolved.message, resolved.messageZh);
	if (report.readyUnits.length === 0) {
		if (snapshotVerification) {
			return fail(
				`Refused: snapshot ${snapshotVerification.snapshotId} no longer has pending units to replay on ${deptRecord.taskId} (units may have already landed).`,
				`拒绝：快照 ${snapshotVerification.snapshotId} 在 ${deptRecord.taskId} 上已无待重放单元（可能已合入）。`,
			);
		}
		const keepOpen = options.keepWorktree === true || deptHasIgnoredArtifacts;
		const ignoredNote = deptHasIgnoredArtifacts
			? " Ignored deliverables detected; department worktree kept open."
			: "";
		const ignoredNoteZh = deptHasIgnoredArtifacts
			? " 检测到未入库的被忽略交付物，部门工作树已保留。"
			: "";
		return {
			ok: true,
			landedUnits: [],
			heldBackUnits: [],
			keepWorktree: keepOpen,
			diffEmptyAfterMerge: true,
			message: `Department ${departmentName} (${deptRecord.taskId}) has no unlanded delivery units; already up to date on ${report.baseBranch}.${ignoredNote}`,
			messageZh: `部门 ${departmentName}（${deptRecord.taskId}）没有未合入的交付单元，已与 ${report.baseBranch} 同步。${ignoredNoteZh}`,
		};
	}
	const { selected, heldBackUnits } = resolved;
	if (snapshotVerification?.expectedUnitShas) {
		const expectedUnits = snapshotVerification.expectedUnitShas;
		const mismatch =
			selected.length !== expectedUnits.length ||
			selected.some((u, idx) => u.unitId !== expectedUnits[idx]!.unitId || u.sha !== expectedUnits[idx]!.sha);
		if (mismatch) {
			return fail(
				`Refused: snapshot ${snapshotVerification.snapshotId} is stale — selected units on ${deptRecord.taskId} no longer match the snapshotted commits. Recreate the snapshot and re-verify before merging.`,
				`拒绝：快照 ${snapshotVerification.snapshotId} 已过期——${deptRecord.taskId} 上选定单元与快照记录的提交不再一致，请重新生成快照并验证后再合入。`,
			);
		}
	}
	const effectiveKeepWorktree = options.keepWorktree === true || heldBackUnits.length > 0 || deptHasIgnoredArtifacts;

	// Zero-side-effect atomic preflight using the EXACT SAME shared sequential simulator as `worktree show --integration`!
	const preflight = simulateCommitSequence({
		targetDir,
		baseCommit: report.baseHead,
		baseLabel: `${report.baseBranch}@${report.baseHead.slice(0, 8)}`,
		steps: selected.map((u) => ({
			id: u.unitId,
			commit: u.sha,
			mergeBase: u.parent1,
			touchedFiles: u.touchedFiles,
		})),
		mode: "linear",
		continueOnFailure: false,
		includeFirstStep: true,
	});
	if (preflight.verdict !== "clean") {
		const failure = preflight.firstFailure;
		const failedUnit = selected.find((u) => u.unitId === failure?.toId);
		if (preflight.verdict === "unknown" || !failure || !failedUnit) {
			const detail = failure?.error ?? "git merge-tree preflight could not complete";
			return fail(
				`Linear merge preflight UNKNOWN on unit ${failure?.toId ?? "(unknown)"}: ${detail}`,
				`单元 ${failure?.toId ?? "（未知）"} 的 linear 合并预检无法完成（UNKNOWN）：${detail}`,
			);
		}
		const simulatedIds = new Set(preflight.cleanOrder);
		const missingDeps = failedUnit.requires.filter((dep) => !simulatedIds.has(dep));
		const depHint =
			missingDeps.length > 0
				? ` (depends on ${missingDeps.join(", ")}, which must land before ${failedUnit.unitId})`
				: "";
		const depHintZh =
			missingDeps.length > 0
				? `（依赖 ${missingDeps.join("、")}，需先于 ${failedUnit.unitId} 合入）`
				: "";
		const filesBlock = failure.conflictingFiles.map((f) => `- ${f}`).join("\n");
		return fail(
			`Linear merge preflight conflict at unit ${failedUnit.unitId} (${failedUnit.shortSha})${depHint}; target ${report.baseBranch} was NOT modified:\nconflicting files:\n${filesBlock}`,
			`linear 合并预检在单元 ${failedUnit.unitId}（${failedUnit.shortSha}）发生冲突${depHintZh}，目标分支 ${report.baseBranch} 未作任何修改：\n冲突文件：\n${filesBlock}`,
		);
	}

	if (snapshotVerification && preflight.finalTreeSha !== snapshotVerification.expectedFinalTreeSha) {
		return fail(
			`Refused: preflight tree (${preflight.finalTreeSha?.slice(0, 12) ?? "unknown"}) does not match verified snapshot ${snapshotVerification.snapshotId} tree (${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}); target ${report.baseBranch} was NOT modified.`,
			`拒绝：预检结果树（${preflight.finalTreeSha?.slice(0, 12) ?? "未知"}）与已验证快照 ${snapshotVerification.snapshotId} 的树（${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}）不一致，目标分支 ${report.baseBranch} 未作任何修改。`,
		);
	}

	// Execute sequential linear commits with atomic rollback on any unexpected error.
	const headBefore = report.baseHead;
	const rollback = (): void => {
		runGit(targetDir, ["cherry-pick", "--abort"]);
		runGit(targetDir, ["reset", "--hard", headBefore]);
	};

	const landed: Array<{ unitId: string; title: string; commit: string }> = [];
	const landingRecords: WorktreeLandingRecord[] = [];
	const landedAt = Date.now();
	let squashCommitShort = "";
	let squashCommitCreated = false;

	const unstageStatePaths = (): void => {
		// Strip any `.pi/ordon/**` / `.ordon/**` entries staged by `cherry-pick --no-commit` without touching live working-tree state files.
		runGit(targetDir, ["reset", "HEAD", "--", ...STATE_PATHS]);
	};

	if (mergeMode === "squash") {
		// Replay every selected unit sequentially onto `headBefore` (so stacked edits across multiple units touch
		// the same files cleanly without index conflicts), then collapse into ONE single squash commit carrying
		// `Ordon-Unit:` trailers for every unit in `selected`.
		let anyChange = false;
		for (const unit of selected) {
			const cpArgs = unit.isMergeCommit
				? ["cherry-pick", "--no-commit", "-m", "1", unit.sha]
				: ["cherry-pick", "--no-commit", unit.sha];
			const cp = runGit(targetDir, cpArgs);
			if (cp.status !== 0) {
				rollback();
				const detail = redactCommandSecrets((cp.stderr || cp.stdout || "cherry-pick failed").trim());
				return fail(
					`Selective squash merge failed while replaying unit ${unit.unitId} (${unit.shortSha}); rolled back ${report.baseBranch} cleanly to ${headBefore.slice(0, 7)}:\n${detail}`,
					`选择性 squash 合并在重放单元 ${unit.unitId}（${unit.shortSha}）时失败，已将 ${report.baseBranch} 干净回滚至 ${headBefore.slice(0, 7)}：\n${detail}`,
				);
			}
			unstageStatePaths();
			const stagedDiff = runGit(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]);
			if (stagedDiff.status === 0) {
				runGit(targetDir, ["reset", "--mixed", "HEAD"]);
				continue;
			}
			anyChange = true;
			const stepCommit = runGit(targetDir, ["commit", "--only", "-m", `ordon-replay: ${unit.unitId}`, "--", ...PROJECT_PATHS]);
			if (stepCommit.status !== 0) {
				rollback();
				const detail = redactCommandSecrets((stepCommit.stderr || stepCommit.stdout || "intermediate commit failed").trim());
				return fail(
					`Selective squash merge failed while staging unit ${unit.unitId}; rolled back ${report.baseBranch} cleanly to ${headBefore.slice(0, 7)}:\n${detail}`,
					`选择性 squash 合并在暂存单元 ${unit.unitId} 时失败，已将 ${report.baseBranch} 干净回滚至 ${headBefore.slice(0, 7)}：\n${detail}`,
				);
			}
			unstageStatePaths();
		}

		if (anyChange) {
			const resetSoft = runGit(targetDir, ["reset", "--soft", headBefore]);
			if (resetSoft.status !== 0) {
				rollback();
				const detail = redactCommandSecrets((resetSoft.stderr || resetSoft.stdout || "git reset --soft failed").trim());
				return fail(
					`Selective squash merge failed while collapsing commits; rolled back ${report.baseBranch} cleanly to ${headBefore.slice(0, 7)}:\n${detail}`,
					`选择性 squash 合并在折叠提交时失败，已将 ${report.baseBranch} 干净回滚至 ${headBefore.slice(0, 7)}：\n${detail}`,
				);
			}
			const netDiff = runGit(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]);
			if (netDiff.status !== 0) {
				const squashMsg = buildSquashUnitsCommitMessage(selected, options.message, departmentName);
				const committed = runGit(targetDir, ["commit", "--only", "-m", squashMsg, "--", ...PROJECT_PATHS]);
				if (committed.status !== 0) {
					rollback();
					const detail = redactCommandSecrets((committed.stderr || committed.stdout || "squash commit failed").trim());
					return fail(
						`Selective squash merge failed while committing onto ${report.baseBranch}; rolled back cleanly to ${headBefore.slice(0, 7)}:\n${detail}`,
						`选择性 squash 合并在提交到 ${report.baseBranch} 时失败，已干净回滚至 ${headBefore.slice(0, 7)}：\n${detail}`,
					);
				}
				squashCommitCreated = true;
				squashCommitShort = gitTrim(targetDir, ["rev-parse", "--short", "HEAD"]) ?? "";
			}
		}

		// Two intentional zero-commit paths must be distinguished:
		// (a) `anyChange === false`: every selected unit's staged delta was already empty on base, so the content
		//     is genuinely present on base. Writing landing receipts here is deliberate and mirrors the linear
		//     empty-delta receipt below.
		// (b) `anyChange === true` but the net delta cancelled out (`netDiff.status === 0`): the units replayed
		//     against each other and no squash commit was created (`squashCommitCreated === false`). Writing
		//     confirmed landing receipts here would falsely point `targetCommit` at `headBefore` and make
		//     `inspectDepartmentDeliveryUnits` report landed/confirmed for commits that never landed, contradicting
		//     the empty `landedUnits` returned below. Record landings only when an actual squash commit landed or
		//     for branch (a).
		const recordSquashLandings = squashCommitCreated || !anyChange;
		const currentTargetHead = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
		const targetTree = headTreeOf(targetDir);
		if (recordSquashLandings) {
			for (const unit of selected) {
				if (currentTargetHead) {
					landingRecords.push({
						unitId: unit.unitId,
						sourceCommit: unit.sha,
						targetBranch: report.baseBranch,
						targetCommit: currentTargetHead,
						...(targetTree ? { targetTree } : {}),
						strategy: "squash",
						scope: "unit",
						at: landedAt,
					});
				}
				if (squashCommitShort) {
					landed.push({ unitId: unit.unitId, title: unit.title, commit: squashCommitShort });
				}
			}
		}
	} else {
		for (const unit of selected) {
			const cpArgs = unit.isMergeCommit
				? ["cherry-pick", "--no-commit", "-m", "1", unit.sha]
				: ["cherry-pick", "--no-commit", unit.sha];
			const cp = runGit(targetDir, cpArgs);
			if (cp.status !== 0) {
				rollback();
				const detail = redactCommandSecrets((cp.stderr || cp.stdout || "cherry-pick failed").trim());
				return fail(
					`Linear merge failed while replaying unit ${unit.unitId} (${unit.shortSha}); rolled back ${report.baseBranch} cleanly to ${headBefore.slice(0, 7)}:\n${detail}`,
					`重放单元 ${unit.unitId}（${unit.shortSha}）时失败，已将 ${report.baseBranch} 干净回滚至 ${headBefore.slice(0, 7)}：\n${detail}`,
				);
			}
			unstageStatePaths();
			const stagedDiff = runGit(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]);
			if (stagedDiff.status === 0) {
				// Empty net delta (already equivalent on base); clear any CHERRY_PICK_HEAD cleanly and continue.
				runGit(targetDir, ["reset", "--mixed", "HEAD"]);
				const currentTargetHead = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
				if (currentTargetHead) {
					const targetTree = headTreeOf(targetDir);
					landingRecords.push({
						unitId: unit.unitId,
						sourceCommit: unit.sha,
						targetBranch: report.baseBranch,
						targetCommit: currentTargetHead,
						...(targetTree ? { targetTree } : {}),
						strategy: "linear",
						scope: "unit",
						at: landedAt,
					});
				}
				continue;
			}
			const msg = buildLinearCommitMessage(unit);
			const committed = runGit(targetDir, ["commit", "--only", "-m", msg, "--", ...PROJECT_PATHS]);
			if (committed.status !== 0) {
				rollback();
				const detail = redactCommandSecrets((committed.stderr || committed.stdout || "commit failed").trim());
				return fail(
					`Linear merge failed while committing unit ${unit.unitId}; rolled back ${report.baseBranch} cleanly to ${headBefore.slice(0, 7)}:\n${detail}`,
					`提交单元 ${unit.unitId} 时失败，已将 ${report.baseBranch} 干净回滚至 ${headBefore.slice(0, 7)}：\n${detail}`,
				);
			}
			unstageStatePaths();
			const newSha = gitTrim(targetDir, ["rev-parse", "--short", "HEAD"]) ?? "";
			const fullSha = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
			if (fullSha) {
				const targetTree = headTreeOf(targetDir);
				landingRecords.push({
					unitId: unit.unitId,
					sourceCommit: unit.sha,
					targetBranch: report.baseBranch,
					targetCommit: fullSha,
					...(targetTree ? { targetTree } : {}),
					strategy: "linear",
					scope: "unit",
					at: landedAt,
				});
			}
			landed.push({ unitId: unit.unitId, title: unit.title, commit: newSha });
		}
	}

	const finalTree = headTreeOf(targetDir);
	if (snapshotVerification && (!finalTree || finalTree !== snapshotVerification.expectedFinalTreeSha)) {
		rollback();
		return fail(
			`Refused: landed tree (${finalTree?.slice(0, 12) ?? "unknown"}) diverged from verified snapshot ${snapshotVerification.snapshotId} tree (${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}); rolled back ${report.baseBranch} cleanly to ${headBefore.slice(0, 7)} without updating delivery records.`,
			`拒绝：实际落地树（${finalTree?.slice(0, 12) ?? "未知"}）与已验证快照 ${snapshotVerification.snapshotId} 的树（${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}）不一致；已将 ${report.baseBranch} 干净回滚至 ${headBefore.slice(0, 7)}，未更新交付记录。`,
		);
	}

	if (landingRecords.length > 0) {
		try {
			recordWorktreeLandings(deptRecord, landingRecords, {
				...(options.teamName ? { teamName: options.teamName } : {}),
			});
		} catch {
			// Best-effort provenance persistence after commits already landed on target.
		}
	}

	const currentHeadFull = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const remainingDiff = runGit(targetDir, ["diff", "--quiet", "HEAD", report.deptHead, "--", ...PROJECT_PATHS]);
	const diffEmptyAfterMerge =
		remainingDiff.status === 0 ||
		(heldBackUnits.length === 0 &&
			Boolean(currentHeadFull) &&
			probeBranchTreeEquivalence(targetDir, currentHeadFull!, report.deptHead) === "equivalent");
	const landedSummary = landed.map((l) => `${l.unitId} (${l.commit})`).join(" → ");
	const heldNote =
		heldBackUnits.length > 0
			? ` Held back on ${deptRecord.taskId} (worktree kept open): ${heldBackUnits.join(", ")}.`
			: deptHasIgnoredArtifacts
				? ` Ignored deliverables detected in ${deptRecord.taskId}; worktree kept open.`
				: effectiveKeepWorktree
					? ` Department worktree ${deptRecord.taskId} kept open.`
					: "";
	const heldNoteZh =
		heldBackUnits.length > 0
			? ` 以下单元暂留在 ${deptRecord.taskId}（工作树保持开启）：${heldBackUnits.join("、")}。`
			: deptHasIgnoredArtifacts
				? ` 在 ${deptRecord.taskId} 中检测到未入库的被忽略交付物，工作树保持开启。`
				: effectiveKeepWorktree
					? ` 部门工作树 ${deptRecord.taskId} 保持开启。`
					: "";

	const summaryEn =
		mergeMode === "squash"
			? squashCommitShort
				? `Squashed ${landed.length} unit(s) from ${departmentName} (${deptRecord.taskId}) onto ${report.baseBranch} (${squashCommitShort}): ${landed.map((l) => l.unitId).join(", ")}.${heldNote}`
				: `Department ${departmentName} (${deptRecord.taskId}) selected unit(s) had no net diff on ${report.baseBranch}.${heldNote}`
			: `Linearly merged ${landed.length} unit(s) from ${departmentName} (${deptRecord.taskId}) onto ${report.baseBranch}: ${landedSummary}.${heldNote}`;
	const summaryZh =
		mergeMode === "squash"
			? squashCommitShort
				? `已将部门 ${departmentName}（${deptRecord.taskId}）的 ${landed.length} 个交付单元压缩合入 ${report.baseBranch}（${squashCommitShort}）：${landed.map((l) => l.unitId).join("、")}。${heldNoteZh}`
				: `部门 ${departmentName}（${deptRecord.taskId}）所选交付单元在 ${report.baseBranch} 上无净改动。${heldNoteZh}`
			: `已将部门 ${departmentName}（${deptRecord.taskId}）的 ${landed.length} 个交付单元线性合入 ${report.baseBranch}：${landedSummary}。${heldNoteZh}`;

	return {
		ok: true,
		landedUnits: landed,
		heldBackUnits,
		keepWorktree: effectiveKeepWorktree,
		diffEmptyAfterMerge,
		baseHead: headBefore,
		...(finalTree ? { resultTree: finalTree } : {}),
		message: summaryEn,
		messageZh: summaryZh,
	};
}
