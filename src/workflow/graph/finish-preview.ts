/**
 * Zero-side-effect dry-run preview renderer for `finish_wf({ ..., preview: true })`.
 *
 * Works uniformly for ordinary isolated pipeline worktrees (`wt/<wfId>`), standing department
 * main branches (`dept-*`), nested departments, verified integration snapshots (`snap-*`), and
 * non-worktree / Boss root workflows. Strictly read-only and domain-agnostic: omits verification
 * or evaluator rows that do not exist for the workflow rather than prescribing domain rituals.
 *
 * Parity with real settlement: merge-only department blockers (dirty standing dept worktree,
 * sibling units, upstream blockers) apply ONLY when `merge: true`; a plain settle leaves the
 * standing dept worktree untouched. For a non-merge settle of an isolated pipeline worktree, the
 * preview reuses `inspectNonMergeWorktreeBlocker` from `finish-merge-plan.ts` so dirty / unknown /
 * ignored-deliverable scenes that the real drop refuses are never reported READY. For `merge: true`
 * it likewise blocks when ignored deliverables will keep the worktree and leave the workflow
 * awaiting_settlement. A deterministic squash no-op (merged project tree matches the baseline while
 * the branch still carries unique commits or a dirty snapshot committed before merging) also keeps
 * the worktree in real settlement, so the preview blocks it as well. Merge previews reuse the real
 * target-checkout preconditions (missing directory, pending Git operation, wrong branch, dirty
 * project files), the source-worktree pending/branch checks, and the Ordon-state commit guard for
 * branches whose real merge counts whole-branch history; a tracked-but-missing worktree record stays READY with an explicit no-re-merge recovery
 * note because real settlement archives it on retry. Batch previews evaluate every item independently
 * against current state (never simulating earlier items' merges) and say so explicitly. Preview is a
 * point-in-time dry run: it cannot predict cross-session dynamic refusals (ownership changes,
 * concurrent Git writes, cleanup or archive failures once work begins), and the cancel preview states
 * that limitation.
 */

import { existsSync } from "node:fs";
import type { WorktreeFileCategory } from "../../rack/rack-protocol.js";
import { findMember } from "../../team/team.js";
import type { AcceptanceCheckSummaryEntry } from "../acceptance.js";
import { gitTrim, runGit } from "../dept-unit-inspect.js";
import { nodeRequiresExplicitVerdict } from "../graph-model.js";
import { ownNode, ownWorkflow, readWorkflowHistoryMap, readWorkflowLedgerStrict } from "../graph-store.js";
import type { GraphWorkflowRecord } from "../graph-types.js";
import { clipText, redactCommandSecrets } from "../report.js";
import type { RuntimeHost } from "../runtime-types.js";
import { collectWorkflowVerificationIds } from "../settlement-summary.js";
import { isTrustworthyVerificationCommand, normalizeVerificationCommand, type WorktreeVerificationEntry } from "../verification.js";
import { readTaskVerification } from "../verification-store.js";
import { computeActorReadScope } from "../wf-read-model.js";
import {
	PROJECT_PATHS,
	checkMergeTargetBranch,
	git,
	pendingGitState,
	validateExportBranchName,
	type BilingualMessage,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
} from "../worktree.js";
import { resolveWorktreeBranchIdentity } from "../worktree/git-ops.js";
import { STATE_PATHSPECS } from "../worktree/types.js";
import {
	inspectIntegrationCheckoutPrecondition,
	simulateCommitSequence,
	type IntegrationCheckVerdict,
} from "../worktree-integration-preview.js";
import {
	classifyWorktreeFile,
	summarizeDeliverWorktreeDiff,
	type DeliverWorktreeDiffCategoryStat,
	type DeliverWorktreeDiffStat,
} from "../worktree-show.js";
import {
	inspectNonMergeWorktreeBlocker,
	inspectWorktreeIgnoredDeliverables,
	resolveFinishMergePlan,
	type FinishMergePlan,
} from "./finish-merge-plan.js";
import { terminalArchiveBlockedBy } from "./reconcile.js";
import type { FinishWfItemResult, FinishWfResult } from "./types.js";
import { classifyOrphanWorkflowStepTask } from "./orphan-tasks.js";

export interface FinishPreviewEntry {
	wfId: string;
	outcome: "done" | "cancelled";
	merge?: boolean;
	exportBranch?: string;
	dropIgnored?: boolean;
	strategy?: WorktreeMergeStrategy;
	message?: string;
	summary?: string;
}

interface PreviewCheckRow {
	label: string;
	ok: boolean;
	detail?: string;
}

interface PreviewEvalRow {
	who: string;
	verdict: "pass" | "fail" | "pending";
}

function summarizeNumstatAgainstTree(
	cwd: string,
	leftRef: string,
	rightRef: string,
): DeliverWorktreeDiffStat | undefined {
	const res = runGit(cwd, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-renames",
		"--numstat",
		"-z",
		leftRef,
		rightRef,
		"--",
		...PROJECT_PATHS,
	]);
	if (res.status !== 0) return undefined;
	const buckets = new Map<WorktreeFileCategory, { files: number; added: number; deleted: number; binary: number }>();
	let files = 0;
	let added = 0;
	let deleted = 0;
	let binary = 0;
	for (const token of res.stdout.split("\0")) {
		if (!token) continue;
		const parts = token.split("\t");
		if (parts.length < 3) continue;
		const aRaw = parts[0] ?? "";
		const dRaw = parts[1] ?? "";
		const filePath = parts.slice(2).join("\t").replace(/^\.\//, "");
		if (!filePath) continue;
		const cat = classifyWorktreeFile(filePath);
		let b = buckets.get(cat);
		if (!b) {
			b = { files: 0, added: 0, deleted: 0, binary: 0 };
			buckets.set(cat, b);
		}
		files += 1;
		b.files += 1;
		if (aRaw === "-" || dRaw === "-") {
			binary += 1;
			b.binary += 1;
		} else {
			const a = Math.max(0, Number.parseInt(aRaw, 10) || 0);
			const d = Math.max(0, Number.parseInt(dRaw, 10) || 0);
			added += a;
			deleted += d;
			b.added += a;
			b.deleted += d;
		}
	}
	const order: WorktreeFileCategory[] = ["source", "tests", "config", "docs", "other"];
	const byCategory: DeliverWorktreeDiffCategoryStat[] = [];
	for (const cat of order) {
		const b = buckets.get(cat);
		if (!b || b.files === 0) continue;
		byCategory.push({
			category: cat,
			files: b.files,
			added: b.added,
			deleted: b.deleted,
			...(b.binary > 0 ? { binary: b.binary } : {}),
		});
	}
	return {
		files,
		added,
		deleted,
		...(binary > 0 ? { binary } : {}),
		...(byCategory.length > 0 ? { byCategory } : {}),
	};
}

function fallbackDeptUnitsDiffStat(plan: FinishMergePlan): DeliverWorktreeDiffStat | undefined {
	const units = plan.ownedUnits ?? [];
	if (units.length === 0) return undefined;
	const targetDir = plan.targetDir;
	if (!targetDir) {
		const files = new Set<string>();
		let added = 0;
		let deleted = 0;
		for (const u of units) {
			for (const f of u.touchedFiles) files.add(f);
			added += u.added;
			deleted += u.deleted;
		}
		return { files: files.size, added, deleted };
	}
	const perFile = new Map<string, { added: number; deleted: number; binary: boolean }>();
	for (const u of units) {
		const res = runGit(targetDir, [
			"diff",
			"--no-ext-diff",
			"--no-textconv",
			"--no-renames",
			"--numstat",
			"-z",
			u.parent1,
			u.sha,
			"--",
			...PROJECT_PATHS,
		]);
		if (res.status !== 0) continue;
		for (const token of res.stdout.split("\0")) {
			if (!token) continue;
			const parts = token.split("\t");
			if (parts.length < 3) continue;
			const filePath = parts.slice(2).join("\t").replace(/^\.\//, "");
			if (!filePath) continue;
			const isBin = parts[0] === "-" || parts[1] === "-";
			const a = isBin ? 0 : Math.max(0, Number.parseInt(parts[0] ?? "0", 10) || 0);
			const d = isBin ? 0 : Math.max(0, Number.parseInt(parts[1] ?? "0", 10) || 0);
			const prev = perFile.get(filePath);
			if (prev) {
				prev.added += a;
				prev.deleted += d;
				if (isBin) prev.binary = true;
			} else {
				perFile.set(filePath, { added: a, deleted: d, binary: isBin });
			}
		}
	}
	const buckets = new Map<WorktreeFileCategory, { files: number; added: number; deleted: number; binary: number }>();
	let added = 0;
	let deleted = 0;
	let binary = 0;
	for (const [filePath, info] of perFile) {
		const cat = classifyWorktreeFile(filePath);
		let b = buckets.get(cat);
		if (!b) {
			b = { files: 0, added: 0, deleted: 0, binary: 0 };
			buckets.set(cat, b);
		}
		b.files += 1;
		b.added += info.added;
		b.deleted += info.deleted;
		added += info.added;
		deleted += info.deleted;
		if (info.binary) {
			binary += 1;
			b.binary += 1;
		}
	}
	const order: WorktreeFileCategory[] = ["source", "tests", "config", "docs", "other"];
	const byCategory: DeliverWorktreeDiffCategoryStat[] = [];
	for (const cat of order) {
		const b = buckets.get(cat);
		if (!b || b.files === 0) continue;
		byCategory.push({
			category: cat,
			files: b.files,
			added: b.added,
			deleted: b.deleted,
			...(b.binary > 0 ? { binary: b.binary } : {}),
		});
	}
	return {
		files: perFile.size,
		added,
		deleted,
		...(binary > 0 ? { binary } : {}),
		...(byCategory.length > 0 ? { byCategory } : {}),
	};
}

function collectEvalRows(host: RuntimeHost, wf: GraphWorkflowRecord, plan: FinishMergePlan): PreviewEvalRow[] {
	const out: PreviewEvalRow[] = [];
	const seen = new Set<string>();
	const pushEval = (who: string, verdict: "pass" | "fail" | "pending"): void => {
		const key = `${who}\0${verdict}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ who, verdict });
	};

	const inspectWf = (rec: GraphWorkflowRecord): void => {
		for (const id of rec.nodeOrder) {
			const node = ownNode(rec, id);
			if (!node || node.kind !== "agent" || node.state === "skipped") continue;
			const isEval = node.verdict !== undefined || nodeRequiresExplicitVerdict(rec, node);
			if (!isEval) continue;
			const who = node.assignedMember ?? node.target ?? node.id;
			if (node.verdict === "pass" || node.state === "passed") pushEval(who, "pass");
			else if (node.verdict === "fail" || node.state === "failed") pushEval(who, "fail");
			else if (node.state !== "done") pushEval(who, "pending");
		}
	};

	inspectWf(wf);
	if (plan.ownedWfIds && plan.ownedWfIds.length > 1) {
		const liveLedger = readWorkflowLedgerStrict(host.paths);
		const hist = readWorkflowHistoryMap(host.paths);
		for (const childId of plan.ownedWfIds) {
			if (childId === wf.id) continue;
			const liveChild = ownWorkflow(liveLedger, childId);
			if (liveChild) {
				inspectWf(liveChild);
				continue;
			}
			const h = hist.get(childId);
			if (!h) continue;
			for (const ns of h.nodeSummary ?? []) {
				if (ns.verdict === "pass" || ns.state === "passed") {
					pushEval(ns.assignedMember ?? ns.id, "pass");
				} else if (ns.verdict === "fail" || ns.state === "failed") {
					pushEval(ns.assignedMember ?? ns.id, "fail");
				}
			}
		}
	}

	// Include any review attestations from a matching verified integration snapshot.
	for (const v of plan.matchedSnapshot?.provenance?.verifications ?? []) {
		if (v.kind === "review") {
			pushEval(v.actor ?? v.id, v.status);
		}
	}

	return out;
}

function formatSummaryLabel(entry: AcceptanceCheckSummaryEntry, parentOk: boolean): PreviewCheckRow {
	const name = entry.name.charAt(0).toUpperCase() + entry.name.slice(1);
	const status = entry.status.trim();
	const failed = /\b(?:fail|failed|error|err)\b/i.test(status);
	const ok = failed ? false : parentOk || /\b(?:pass|passed|ok)\b/i.test(status);
	const detail = /^(?:pass|ok)$/i.test(status) ? undefined : status;
	return { label: name, ok, ...(detail ? { detail } : {}) };
}

function collectCheckRows(host: RuntimeHost, wf: GraphWorkflowRecord, plan: FinishMergePlan): PreviewCheckRow[] {
	const rows: PreviewCheckRow[] = [];
	const seen = new Set<string>();
	const addRow = (row: PreviewCheckRow): void => {
		const key = `${row.label.toLowerCase()}\0${row.ok}`;
		if (seen.has(key)) return;
		seen.add(key);
		rows.push(row);
	};

	const ingestSummaryOrCmd = (
		command: string,
		ok: boolean,
		summary?: readonly AcceptanceCheckSummaryEntry[],
	): void => {
		if (summary && summary.length > 0) {
			for (const s of summary) addRow(formatSummaryLabel(s, ok));
			return;
		}
		const clean = clipText(normalizeVerificationCommand(redactCommandSecrets(command)), 40, "…");
		if (clean) addRow({ label: clean, ok });
	};

	for (const id of wf.nodeOrder) {
		const node = ownNode(wf, id);
		if (!node || node.kind !== "run" || !node.gateResults?.length) continue;
		for (const r of node.gateResults) {
			ingestSummaryOrCmd(r.command, r.ok, r.summary);
		}
	}

	const subjectIds = new Set<string>(collectWorkflowVerificationIds(wf));
	for (const ownedId of plan.ownedWfIds ?? []) subjectIds.add(ownedId);
	if (plan.matchedSnapshot) subjectIds.add(plan.matchedSnapshot.snapshotId);

	const latestByCmd = new Map<string, WorktreeVerificationEntry>();
	for (const sid of subjectIds) {
		const ledger = readTaskVerification(host.paths, sid);
		for (const e of ledger.entries) {
			if (!isTrustworthyVerificationCommand(e.command)) continue;
			const key = `${e.relCwd}\0${e.normalizedCommand}`;
			const prev = latestByCmd.get(key);
			if (!prev || e.at >= prev.at) latestByCmd.set(key, e);
		}
	}
	for (const e of latestByCmd.values()) {
		ingestSummaryOrCmd(e.command, e.ok, e.summary);
	}

	return rows;
}

function formatCategoryLabelEn(cat: WorktreeFileCategory): string {
	switch (cat) {
		case "source":
			return "Source diff";
		case "tests":
			return "Tests diff";
		case "config":
			return "Config diff";
		case "docs":
			return "Docs diff";
		case "other":
			return "Other diff";
	}
}

function formatCategoryLabelZh(cat: WorktreeFileCategory): string {
	switch (cat) {
		case "source":
			return "源码变化";
		case "tests":
			return "测试变化";
		case "config":
			return "配置变化";
		case "docs":
			return "文档变化";
		case "other":
			return "其他变化";
	}
}

function padEn(label: string): string {
	return label.padEnd(18, " ");
}

function padZh(label: string): string {
	// CJK chars occupy ~2 terminal columns; pad gently for clean visual alignment.
	const colWidth = [...label].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0);
	return `${label}${" ".repeat(Math.max(2, 14 - colWidth))}`;
}

/** Mirror the real merge target-checkout preconditions in the order `mergeWorktree`/linear merge apply them. */
function previewMergeTargetBlocker(
	targetDir: string,
	expectedBase: string,
	isNestedTarget: boolean,
): BilingualMessage | undefined {
	const targetLabel = isNestedTarget ? "the parent department worktree" : "the main directory";
	const targetLabelZh = isNestedTarget ? "上级部门工作树" : "主目录";
	if (!existsSync(targetDir)) {
		return {
			en: `${targetLabel} does not exist (${targetDir}); cannot merge back into ${expectedBase}.`,
			zh: `${targetLabelZh}不存在（${targetDir}），无法合并回 ${expectedBase}。`,
		};
	}
	const precondition = inspectIntegrationCheckoutPrecondition(targetDir);
	if (precondition.pendingGitKind) {
		return {
			en: `${targetLabel} has an unfinished Git operation (${precondition.pendingGitKind}); merge refused. Finish or abort it before merging.`,
			zh: `${targetLabelZh}存在未完成的 Git 操作（${precondition.pendingGitKind}），已拒绝合并；请先完成或中止该操作后再合并。`,
		};
	}
	const branchRefusal = checkMergeTargetBranch(targetDir, expectedBase, isNestedTarget);
	if (branchRefusal) return branchRefusal;
	if (precondition.unreadable) {
		return {
			en: `cannot read the working tree status of ${targetLabel}; merge aborted to avoid destroying uncommitted changes.`,
			zh: `读不到${targetLabelZh}工作区状态，为避免破坏未提交改动已中止合并。`,
		};
	}
	const total = precondition.uncommittedFiles ?? 0;
	if (total > 0) {
		return {
			en: `${targetLabel} has uncommitted changes (${total} files); merge refused to avoid destroying the worktree or polluting change attribution. Commit, stash or clean up in ${targetLabel} first, then retry.`,
			zh: `${targetLabelZh}存在未提交的改动（共 ${total} 个文件），为避免破坏工作区或污染改动归因，已拒绝合并。请先在${targetLabelZh}提交、暂存或清理后再重试。`,
		};
	}
	return undefined;
}

/** Mirror the real merge source-worktree preconditions before the state-history guard. */
function previewSourceWorktreeBlocker(
	worktree: WorktreeRecord,
	wfId: string,
): BilingualMessage | undefined {
	const pending = pendingGitState(worktree.path);
	if (pending) {
		return {
			en: `the isolation directory has an unfinished Git operation (${pending.kind}); workflow "${wfId}" merge would be refused and the worktree kept.`,
			zh: `隔离目录存在未完成的 Git 操作（${pending.kind}）；工作流 "${wfId}" 实际合入会被拒绝并保留工作树。`,
		};
	}
	const identity = resolveWorktreeBranchIdentity(worktree);
	if (!identity.ok) {
		return {
			en: `the isolation directory branch is not mergeable; workflow "${wfId}" merge would be refused and the worktree kept: ${identity.reason}`,
			zh: `隔离目录当前分支不可合入；工作流 "${wfId}" 实际合入会被拒绝并保留工作树：${identity.reasonZh}`,
		};
	}
	return undefined;
}

/** Mirror the real merge's Ordon-state history guard for whole-branch (pipeline / department no-ff) merges. */
function previewStateCommitBlocker(
	root: string,
	range: string,
	wfId: string,
	kind: "worktree" | "department",
): BilingualMessage | undefined {
	const history = git(root, ["log", "--full-history", "-m", "-1", "--format=%H", range, "--", ...STATE_PATHSPECS]);
	if (!history.ok) {
		const detail = history.stderr.trim() || "git log failed";
		return kind === "worktree"
			? {
					en: `cannot read the worktree commit history (${detail}); workflow "${wfId}" merge would refuse and keep the worktree.`,
					zh: `读不到 worktree 提交历史（${detail}）；工作流 "${wfId}" 实际合入会拒绝并保留工作树。`,
				}
			: {
					en: `cannot read the department commit history (${detail}); workflow "${wfId}" merge would refuse and keep the scene.`,
					zh: `读不到部门提交历史（${detail}）；工作流 "${wfId}" 实际合入会拒绝并保留现场。`,
				};
	}
	if (!history.stdout.trim()) return undefined;
	return kind === "worktree"
		? {
				en: `the branch contains commits that touch Ordon state; workflow "${wfId}" merge would be refused and the worktree kept. Handle those commits before merging.`,
				zh: `分支含有 Ordon 状态的提交；工作流 "${wfId}" 实际合入会被拒绝并保留工作树。请处理这些提交后再合并。`,
			}
		: {
				en: `the selected department commits touch Ordon state; workflow "${wfId}" merge would be refused. Handle those commits before merging.`,
				zh: `待合入的部门提交含有 Ordon 状态文件；工作流 "${wfId}" 实际合入会被拒绝。请先处理这些提交后再合并。`,
			};
}

function previewSingleWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	entry: FinishPreviewEntry,
): FinishWfItemResult {
	if (wf.status === "completed" || wf.status === "cancelled") {
		const blockedBy = terminalArchiveBlockedBy(host, wf);
		return {
			wfId: wf.id,
			ok: !blockedBy,
			outcome: entry.outcome,
			message: blockedBy
				? `[FINISH PREVIEW] Settle workflow ${wf.id}\n${padEn("Readiness")}BLOCKED — terminal row cannot be archived yet: ${blockedBy}.`
				: `[FINISH PREVIEW] Settle workflow ${wf.id}\n${padEn("Status")}READY — already ${wf.status}; will archive (dry-run; no state modified)`,
			messageZh: blockedBy
				? `[合入预览] 结算工作流 ${wf.id}\n${padZh("建议操作")}暂不可归档 — ${blockedBy}。`
				: `[合入预览] 结算工作流 ${wf.id}\n${padZh("建议操作")}已处于 ${wf.status}，将补写归档（预览模式，未修改任何状态）`,
		};
	}

	if (entry.outcome === "cancelled") {
		const wtNote = wf.worktreeId ? ` (drops worktree ${wf.worktreeId})` : "";
		return {
			wfId: wf.id,
			ok: true,
			outcome: "cancelled",
			message: `[FINISH PREVIEW] Cancel ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${wtNote}\n${padEn("Status")}READY to cancel (dry-run; no state modified)\n${padEn("Limit")}Preview only checks current state; cancellation may still be refused by cross-session task ownership, child workflow, or worktree cleanup conditions.`,
			messageZh: `[合入预览] 即将取消 ${wf.id}${wf.name ? ` · ${wf.name}` : ""}\n${padZh("建议操作")}确认取消（预览模式，未修改任何状态）\n${padZh("限制")}预览仅检查当前状态；实际取消仍可能因跨会话任务归属、子工作流或工作树清理条件被拒绝。`,
		};
	}

	const wantMerge = entry.merge === true;
	const wantExportBranch = entry.exportBranch?.trim() || undefined;
	const dropIgnored = entry.dropIgnored === true;
	const plan = resolveFinishMergePlan(host, wf, {
		...(entry.strategy ? { strategy: entry.strategy } : {}),
	});
	// A missing worktree record while `worktreeId` is still set is the crash-recovery window after a
	// successful merge/drop; real settlement archives it on retry without merging again.
	const missingRecordRecovery =
		wantMerge && plan.kind === "none" && Boolean(wf.worktreeId) && !host.worktreeOf(wf.worktreeId!);
	let recoveryNoteEn = "";
	let recoveryNoteZh = "";

	const blockedEn: string[] = [];
	const blockedZh: string[] = [];
	if (wf.status === "running") {
		blockedEn.push(`Workflow "${wf.id}" is still running; wait for it to return before settling.`);
		blockedZh.push(`工作流 "${wf.id}" 仍在运行中，需等待返回后再结算。`);
	}
	if (wantExportBranch) {
		if (plan.kind !== "worktree" || !plan.worktree || !existsSync(plan.worktree.path)) {
			blockedEn.push(`Workflow "${wf.id}" has no live isolated pipeline worktree (wt/<wfId>) to export onto branch "${wantExportBranch}".`);
			blockedZh.push(`工作流 "${wf.id}" 没有可导出到分支「${wantExportBranch}」的隔离流水线工作树（wt/<wfId>）。`);
		} else {
			const branchCheck = validateExportBranchName(plan.worktree.root, wantExportBranch);
			if (!branchCheck.ok) {
				blockedEn.push(branchCheck.reason);
				blockedZh.push(branchCheck.reasonZh);
			}
			const sourceBlocker = previewSourceWorktreeBlocker(plan.worktree, wf.id);
			if (sourceBlocker) {
				blockedEn.push(sourceBlocker.en);
				blockedZh.push(sourceBlocker.zh);
			}
			if (!dropIgnored) {
				const ignored = inspectWorktreeIgnoredDeliverables(plan.worktree);
				if (ignored) {
					blockedEn.push(
						`workflow "${wf.id}" has ignored deliverables that never entered a commit${ignored.listedEn} in worktree ${plan.worktree.branch}; refusing to export and clean up. Pass dropIgnored: true if these are disposable build outputs (e.g. dist/).`,
					);
					blockedZh.push(
						`工作流 "${wf.id}" 在工作树 ${plan.worktree.branch} 中有未纳入提交的被忽略文件${ignored.listedZh}；若这些只是临时构建产物（如 dist/），请传 dropIgnored: true 忽略并导出结单。`,
					);
				}
			}
			if (!sourceBlocker && (plan.worktree.baseCommit || plan.worktree.base)) {
				const baseRef = plan.worktree.baseCommit || `refs/heads/${plan.worktree.base}`;
				const stateBlocker = previewStateCommitBlocker(
					plan.worktree.path,
					`${baseRef}..HEAD`,
					wf.id,
					"worktree",
				);
				if (stateBlocker) {
					blockedEn.push(stateBlocker.en);
					blockedZh.push(stateBlocker.zh);
				}
			}
		}
	} else if (wantMerge) {
		blockedEn.push(...plan.blockedReasons);
		blockedZh.push(...plan.blockedReasonsZh);
		if (plan.kind === "none") {
			if (missingRecordRecovery) {
				recoveryNoteEn = `Worktree record "${wf.worktreeId}" is no longer tracked (recovery after merge/drop); this merge: true retry only archives the workflow and will not merge again. Any branch commits already handled stay untouched.`;
				recoveryNoteZh = `工作树记录 "${wf.worktreeId}" 已不存在（合入/丢弃后的恢复窗口）；本次 merge: true 重试只会归档工作流，不会再次合入。已处理的任何分支提交保持原状。`;
			} else {
				blockedEn.push(`Workflow "${wf.id}" has no isolated pipeline worktree or standing department worktree to merge.`);
				blockedZh.push(`工作流 "${wf.id}" 没有可合入的隔离工作树或部门主分支。`);
			}
		}
		// A pipeline merge can land yet keep the worktree when ignored deliverables never entered the commit;
		// finish_wf then reports a kept scene and stays awaiting_settlement, so the preview must block too
		// (unless `dropIgnored: true` explicitly discards disposable build outputs).
		if (!dropIgnored && plan.kind === "worktree" && plan.worktree && existsSync(plan.worktree.path)) {
			const ignored = inspectWorktreeIgnoredDeliverables(plan.worktree);
			if (ignored) {
				blockedEn.push(
					`workflow "${wf.id}" has ignored deliverables that never entered a commit${ignored.listedEn} in worktree ${plan.worktree.branch}; a merge landing the tracked changes will still keep the worktree (the workflow stays awaiting_settlement). Pass dropIgnored: true if these are disposable build outputs (e.g. dist/), move the files out and retry, or settle with outcome: "cancelled" to discard.`,
				);
				blockedZh.push(
					`工作流 "${wf.id}" 在工作树 ${plan.worktree.branch} 中有被忽略、从未进入提交的交付文件${ignored.listedZh}；合入已跟踪改动后仍会保留工作树（工作流保持 awaiting_settlement）。若这些只是临时构建产物（如 dist/），请传 dropIgnored: true 忽略并结单，或移走这些文件后重试，或传 outcome: "cancelled" 丢弃。`,
				);
			}
		}
		if (plan.kind === "worktree" && plan.worktree && existsSync(plan.worktree.path) && plan.targetDir) {
			const targetBlocker = previewMergeTargetBlocker(
				plan.targetDir,
				plan.baseBranch ?? plan.worktree.base,
				plan.isNested,
			);
			if (targetBlocker) {
				blockedEn.push(targetBlocker.en);
				blockedZh.push(targetBlocker.zh);
			}
			const sourceBlocker = previewSourceWorktreeBlocker(plan.worktree, wf.id);
			if (sourceBlocker) {
				blockedEn.push(sourceBlocker.en);
				blockedZh.push(sourceBlocker.zh);
			}
			if (!sourceBlocker && plan.worktree.base && plan.worktree.branch) {
				const stateBlocker = previewStateCommitBlocker(
					plan.worktree.path,
					`refs/heads/${plan.worktree.base}..HEAD`,
					wf.id,
					"worktree",
				);
				if (stateBlocker) {
					blockedEn.push(stateBlocker.en);
					blockedZh.push(stateBlocker.zh);
				}
			}
		}
		if (plan.kind === "department" && plan.targetDir && (plan.ownedUnits?.length ?? 0) > 0 && plan.deptWorktree) {
			const targetBlocker = previewMergeTargetBlocker(
				plan.targetDir,
				plan.deptWorktree.base,
				plan.isNested,
			);
			if (targetBlocker) {
				blockedEn.push(targetBlocker.en);
				blockedZh.push(targetBlocker.zh);
			}
			// Department squash/linear replay only selected units and never inspect the whole branch;
			// no-ff keeps the worktree and merges the whole branch, so the state-history guard applies there.
			if (plan.strategy === "no-ff" && plan.deptWorktree.base && plan.deptWorktree.branch) {
				const stateBlocker = previewStateCommitBlocker(
					plan.deptWorktree.root,
					`refs/heads/${plan.deptWorktree.base}..refs/heads/${plan.deptWorktree.branch}`,
					wf.id,
					"department",
				);
				if (stateBlocker) {
					blockedEn.push(stateBlocker.en);
					blockedZh.push(stateBlocker.zh);
				}
			}
		}
	} else if (plan.kind === "worktree" && plan.worktree) {
		// Non-merge settlement drops the isolated pipeline worktree; share the real settlement's
		// fail-closed checks (missing directory, dirty/unknown Git state, ignored deliverables).
		// Standing department worktrees are left untouched by a plain settle, so its merge-only
		// blockers (dirty dept worktree, sibling units, snapshots) intentionally do not apply here.
		if (!existsSync(plan.worktree.path)) {
			blockedEn.push(...plan.blockedReasons);
			blockedZh.push(...plan.blockedReasonsZh);
		} else {
			const blocker = inspectNonMergeWorktreeBlocker(wf.id, plan.worktree, {
				...(dropIgnored ? { dropIgnored: true } : {}),
			});
			if (blocker) {
				blockedEn.push(blocker.en);
				blockedZh.push(blocker.zh);
			}
		}
	}

	let diffStat: DeliverWorktreeDiffStat | undefined;
	let baseDriftCommits = 0;
	let baseDriftUnknown = false;
	let conflictVerdict: IntegrationCheckVerdict | "n/a" = "n/a";
	let conflictFiles: string[] = [];
	let conflictError: string | undefined;
	let squashNoOpAhead: number | undefined;
	let squashNoOpDirty = false;

	if (plan.kind === "department" && plan.report?.ok && plan.targetDir && plan.report.baseHead && plan.report.deptHead) {
		const mergeBase = gitTrim(plan.targetDir, ["merge-base", plan.report.baseHead, plan.report.deptHead]);
		if (mergeBase) {
			const aheadStr = gitTrim(plan.targetDir, ["rev-list", "--count", `${mergeBase}..${plan.report.baseHead}`]);
			const aheadNum = aheadStr ? Number.parseInt(aheadStr, 10) : Number.NaN;
			if (Number.isFinite(aheadNum)) baseDriftCommits = aheadNum;
			else baseDriftUnknown = true;
		} else {
			baseDriftUnknown = true;
		}

		const ownedUnits = plan.ownedUnits ?? [];
		if (wantMerge && ownedUnits.length > 0) {
			const sim = simulateCommitSequence({
				targetDir: plan.targetDir,
				baseCommit: plan.report.baseHead,
				baseLabel: `${plan.baseBranch ?? "base"}@${plan.report.baseHead.slice(0, 8)}`,
				steps: ownedUnits.map((u) => ({
					id: u.unitId,
					commit: u.sha,
					mergeBase: u.parent1,
					touchedFiles: u.touchedFiles,
				})),
				mode: plan.strategy === "no-ff" ? "no-ff" : "linear",
				continueOnFailure: false,
				includeFirstStep: true,
			});
			conflictVerdict = sim.verdict;
			if (sim.verdict === "clean" && sim.finalTreeSha) {
				diffStat = summarizeNumstatAgainstTree(plan.targetDir, plan.report.baseHead, sim.finalTreeSha);
			} else {
				if (sim.firstFailure) {
					conflictFiles = sim.firstFailure.conflictingFiles;
					conflictError = sim.firstFailure.error;
				}
				diffStat = fallbackDeptUnitsDiffStat(plan);
			}
		} else if (ownedUnits.length > 0) {
			diffStat = fallbackDeptUnitsDiffStat(plan);
		}
	} else if (plan.kind === "worktree" && plan.worktree && existsSync(plan.worktree.path)) {
		diffStat = summarizeDeliverWorktreeDiff(plan.worktree)?.stat;
		if (wantMerge) {
			let baseHead: string | undefined;
			let wtHead: string | undefined;
			if (plan.targetDir && plan.worktree.branch) {
				baseHead = gitTrim(plan.targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
				wtHead = gitTrim(plan.worktree.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
				if (baseHead && wtHead) {
					const mb = gitTrim(plan.targetDir, ["merge-base", baseHead, wtHead]);
					if (mb) {
						const aheadStr = gitTrim(plan.targetDir, ["rev-list", "--count", `${mb}..${baseHead}`]);
						const aheadNum = aheadStr ? Number.parseInt(aheadStr, 10) : Number.NaN;
						if (Number.isFinite(aheadNum)) baseDriftCommits = aheadNum;
						else baseDriftUnknown = true;
					} else {
						baseDriftUnknown = true;
					}
				}
			}
			const integ = host.previewWorktreeIntegration([plan.worktree.taskId], { strategy: plan.strategy });
			const first = integ.individual[0];
			if (first) {
				conflictVerdict = first.status;
				conflictFiles = first.conflictingFiles;
				conflictError = first.error;
			} else {
				conflictVerdict = integ.verdict;
				conflictError = integ.error;
			}
			// Deterministic squash no-op: when the simulated merge adds no project-file difference to the
			// baseline, the real `git merge --squash` makes no commit (`newCommit: false`), yet the branch
			// history (or a dirty worktree auto-committed before merging) still leaves unique commits
			// unmerged, so settlement keeps the worktree and leaves the workflow awaiting_settlement.
			if (plan.strategy === "squash" && conflictVerdict === "clean" && integ.finalTreeSha && plan.targetDir && baseHead) {
				const projectDiff = runGit(plan.targetDir, [
					"diff",
					"--quiet",
					"--no-ext-diff",
					"--no-textconv",
					baseHead,
					integ.finalTreeSha,
					"--",
					...PROJECT_PATHS,
				]);
				if (projectDiff.status === 0) {
					const aheadStr = wtHead
						? gitTrim(plan.targetDir, ["rev-list", "--count", `${baseHead}..${wtHead}`])
						: undefined;
					const aheadNum = aheadStr ? Number.parseInt(aheadStr, 10) : Number.NaN;
					const dirty = first?.dirty === true;
					if ((Number.isFinite(aheadNum) && aheadNum > 0) || dirty) {
						squashNoOpAhead = Number.isFinite(aheadNum) ? aheadNum : undefined;
						squashNoOpDirty = dirty;
					}
				}
			}
		}
	}

	if (wantMerge && conflictVerdict === "conflict") {
		const sample = conflictFiles.slice(0, 5).join(", ");
		blockedEn.push(`Merge conflict detected${sample ? ` (${sample})` : ""}.`);
		blockedZh.push(`存在合并冲突${sample ? `（${sample}）` : ""}。`);
	} else if (wantMerge && conflictVerdict === "unknown") {
		blockedEn.push(`Merge simulation could not complete (${conflictError ?? "unknown git error"}).`);
		blockedZh.push(`合并模拟未完成（${conflictError ?? "未知 Git 错误"}）。`);
	} else if (wantMerge && plan.kind === "worktree" && (squashNoOpAhead !== undefined || squashNoOpDirty)) {
		const baseLabel = plan.baseBranch ?? "base";
		const reasonEn = [
			squashNoOpAhead && squashNoOpAhead > 0
				? `the branch still has ${squashNoOpAhead} commit(s) not in ${baseLabel}`
				: undefined,
			squashNoOpDirty ? "the dirty worktree would be auto-committed before merging" : undefined,
		]
			.filter(Boolean)
			.join(" and ");
		const reasonZh = [
			squashNoOpAhead && squashNoOpAhead > 0
				? `该分支仍有 ${squashNoOpAhead} 个提交不在 ${baseLabel} 中`
				: undefined,
			squashNoOpDirty ? "工作树存在未提交改动，合入前会自动提交" : undefined,
		]
			.filter(Boolean)
			.join("，且");
		blockedEn.push(
			`workflow "${wf.id}" would produce no project-file diff from a squash merge, but ${reasonEn}; the real merge keeps the worktree and branch (workflow stays awaiting_settlement). Use strategy: "no-ff" to preserve that history, or settle with outcome: "cancelled" to discard.`,
		);
		blockedZh.push(
			`工作流 "${wf.id}" 使用 squash 合入不会产生项目文件差异，但${reasonZh}；实际合入会保留工作树与分支（工作流保持 awaiting_settlement）。请改用 strategy: "no-ff" 保留该历史，或传 outcome: "cancelled" 丢弃。`,
		);
	}

	const evalRows = collectEvalRows(host, wf, plan);
	const checkRows = collectCheckRows(host, wf, plan);
	const ready = blockedEn.length === 0;

	const headerTargetEn =
		plan.kind === "department" && plan.deptName
			? `${wantMerge ? "Merge" : "Settle"} ${plan.deptName} department delivery (${wf.id} · ${plan.deptWorktree?.taskId})`
			: plan.kind === "worktree" && plan.worktree
				? `${wantMerge ? "Merge" : "Settle"} pipeline worktree (${wf.id} · ${plan.worktree.branch})`
				: `Settle workflow ${wf.id}`;
	const headerTargetZh =
		plan.kind === "department" && plan.deptName
			? `${wantMerge ? "即将合入" : "即将结算"} ${plan.deptName} 部门交付（${wf.id}）`
			: plan.kind === "worktree"
				? `${wantMerge ? "即将合入" : "即将结算"}工作流 ${wf.id}`
				: `即将结算工作流 ${wf.id}`;

	const enLines: string[] = [`[FINISH PREVIEW] ${headerTargetEn}`, ""];
	const zhLines: string[] = [headerTargetZh, ""];

	if (recoveryNoteEn) {
		enLines.push(`${padEn("Recovery")}${recoveryNoteEn}`);
		zhLines.push(`${padZh("恢复说明")}${recoveryNoteZh}`);
	}

	if (wantMerge && plan.kind !== "none") {
		const baseLabel = plan.baseBranch ?? "base";
		const nestedTagEn = plan.isNested ? " (nested dept)" : "";
		const nestedTagZh = plan.isNested ? "（嵌套部门）" : "";
		enLines.push(`${padEn("Strategy")}${plan.strategy} -> ${baseLabel}${nestedTagEn}`);
		zhLines.push(`${padZh("合入策略")}${plan.strategy} -> ${baseLabel}${nestedTagZh}`);
	}

	if (diffStat) {
		enLines.push(`${padEn("Modified files")}${diffStat.files}`);
		zhLines.push(`${padZh("修改文件")}${diffStat.files}`);
		if (diffStat.byCategory && diffStat.byCategory.length > 0) {
			for (const cat of diffStat.byCategory) {
				const binNote = cat.binary ? ` (${cat.binary} bin)` : "";
				enLines.push(`${padEn(formatCategoryLabelEn(cat.category))}+${cat.added} -${cat.deleted}${binNote}`);
				zhLines.push(`${padZh(formatCategoryLabelZh(cat.category))}+${cat.added} -${cat.deleted}${binNote}`);
			}
		} else if (diffStat.files > 0) {
			enLines.push(`${padEn("Net diff")}+${diffStat.added} -${diffStat.deleted}`);
			zhLines.push(`${padZh("净改动")}+${diffStat.added} -${diffStat.deleted}`);
		}
	} else if (plan.kind === "department" && plan.alreadyUpToDate) {
		enLines.push(`${padEn("Modified files")}0 (already up to date on ${plan.baseBranch ?? "base"})`);
		zhLines.push(`${padZh("修改文件")}0（已与 ${plan.baseBranch ?? "基线"} 同步）`);
	}

	if (evalRows.length > 0 || checkRows.length > 0 || plan.matchedSnapshot) {
		enLines.push("");
		zhLines.push("");
	}
	if (evalRows.length > 0) {
		const evalStr = evalRows
			.map((e) => `${e.verdict === "pass" ? "✓" : e.verdict === "fail" ? "✗" : "…"} ${e.who}`)
			.join(", ");
		enLines.push(`${padEn("Reviewer")}${evalStr}`);
		zhLines.push(`${padZh("Reviewer")}${evalStr}`);
	}
	for (const c of checkRows.slice(0, 6)) {
		const mark = c.ok ? "✓" : "✗";
		const tail = c.detail ? ` ${c.detail}` : "";
		enLines.push(`${padEn(c.label)}${mark}${tail}`);
		zhLines.push(`${padZh(c.label)}${mark}${tail}`);
	}
	if (plan.matchedSnapshot) {
		enLines.push(`${padEn("Verified snap")}✓ ${plan.matchedSnapshot.snapshotId} (tree ${plan.matchedSnapshot.treeSha.slice(0, 12)})`);
		zhLines.push(`${padZh("已验快照")}✓ ${plan.matchedSnapshot.snapshotId}（tree ${plan.matchedSnapshot.treeSha.slice(0, 12)}）`);
	}

	if (wantMerge && plan.kind !== "none") {
		enLines.push("");
		zhLines.push("");
		const driftEn = baseDriftUnknown
			? "unknown"
			: baseDriftCommits === 0
				? "none"
				: `+${baseDriftCommits} commit(s) ahead on ${plan.baseBranch ?? "base"}`;
		const driftZh = baseDriftUnknown
			? "未知"
			: baseDriftCommits === 0
				? "无"
				: `基线领先 ${baseDriftCommits} 个提交`;
		enLines.push(`${padEn("Base drift")}${driftEn}`);
		zhLines.push(`${padZh("基线漂移")}${driftZh}`);

		const conflictEn =
			conflictVerdict === "clean"
				? "none"
				: conflictVerdict === "conflict"
					? `CONFLICT (${conflictFiles.slice(0, 5).join(", ")}${conflictFiles.length > 5 ? `, +${conflictFiles.length - 5}` : ""})`
					: conflictVerdict === "unknown"
						? `unknown (${conflictError ?? "simulation failed"})`
						: "none";
		const conflictZh =
			conflictVerdict === "clean"
				? "无"
				: conflictVerdict === "conflict"
					? `有冲突（${conflictFiles.slice(0, 5).join("、")}${conflictFiles.length > 5 ? ` 等 ${conflictFiles.length} 个文件` : ""}）`
					: conflictVerdict === "unknown"
						? `未知（${conflictError ?? "预检失败"}）`
						: "无";
		enLines.push(`${padEn("Merge conflict")}${conflictEn}`);
		zhLines.push(`${padZh("合并冲突")}${conflictZh}`);

		if (plan.kind === "department") {
			const ownedCount = plan.ownedUnits?.length ?? 0;
			if (ownedCount > 0) {
				enLines.push(`${padEn("Delivery units")}${plan.ownedUnits!.map((u) => u.unitId).join(", ")}`);
				zhLines.push(`${padZh("本次提交单元")}${plan.ownedUnits!.map((u) => u.unitId).join("、")}`);
			}
			const otherUnits = plan.otherUnits ?? [];
			const otherEn =
				otherUnits.length === 0
					? "excluded (none on branch)"
					: `excluded (${otherUnits.length} held on ${plan.deptWorktree?.taskId}: ${otherUnits.map((u) => u.unitId).join(", ")})`;
			const otherZh =
				otherUnits.length === 0
					? "不包含"
					: `不包含（${otherUnits.length} 个暂留分支：${otherUnits.map((u) => u.unitId).join("、")}）`;
			enLines.push(`${padEn("Other deliveries")}${otherEn}`);
			zhLines.push(`${padZh("其他交付")}${otherZh}`);

			const downstream = plan.downstreamDependents ?? [];
			if (downstream.length > 0) {
				enLines.push(`${padEn("Downstream deps")}unblocks ${downstream.map((d) => d.unitId).join(", ")}`);
				zhLines.push(`${padZh("下游依赖交付")}合入后解除阻塞：${downstream.map((d) => d.unitId).join("、")}`);
			}
			enLines.push(`${padEn("Dept worktree")}kept open (${plan.deptWorktree?.taskId})`);
			zhLines.push(`${padZh("部门工作树")}保留开启（${plan.deptWorktree?.taskId}）`);
		}
	}

	if (wantExportBranch) {
		enLines.push(`${padEn("Export branch")}${wantExportBranch} (root branch untouched; strategy: ${entry.strategy ?? "squash"})`);
		zhLines.push(`${padZh("导出独立分支")}${wantExportBranch}（不动主分支；策略：${entry.strategy ?? "squash"}）`);
	}
	enLines.push("");
	zhLines.push("");
	if (ready) {
		const readyEn = missingRecordRecovery
			? "archive only (worktree record gone; no merge will run)"
			: wantExportBranch
				? `export to branch "${wantExportBranch}" and settle`
				: wantMerge
					? "accept and merge"
					: "settle";
		const readyZh = missingRecordRecovery
			? "归档（工作树记录已不存在，不会再次合入）"
			: wantExportBranch
				? `导出到独立分支「${wantExportBranch}」并结算`
				: wantMerge
					? "接受并合入"
					: "直接结算";
		enLines.push(`${padEn("Readiness")}READY — ${readyEn} (dry-run; no state modified)`);
		zhLines.push(`${padZh("建议操作")}${readyZh}（预览模式，未修改任何状态）`);
	} else {
		enLines.push(`${padEn("Readiness")}BLOCKED — ${blockedEn.join(" ")}`);
		zhLines.push(`${padZh("建议操作")}暂不可合入 — ${blockedZh.join(" ")}`);
	}

	return {
		wfId: wf.id,
		ok: ready,
		outcome: entry.outcome,
		message: enLines.join("\n"),
		messageZh: zhLines.join("\n"),
	};
}

/**
 * Execute read-only dry-run preview for one or more `finish_wf` entries.
 */
export function previewFinishWfForHost(
	host: RuntimeHost,
	actor: string,
	outcome: "done" | "cancelled",
	entries: readonly FinishPreviewEntry[],
): FinishWfResult {
	const team = host.reload();
	const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
	const ledger = readWorkflowLedgerStrict(host.paths);
	let workflowHistory: ReturnType<typeof readWorkflowHistoryMap> | undefined;
	const getWorkflowHistory = (): ReturnType<typeof readWorkflowHistoryMap> =>
		(workflowHistory ??= readWorkflowHistoryMap(host.paths));
	const results: FinishWfItemResult[] = [];

	for (const entry of entries) {
		const wf = ownWorkflow(ledger, entry.wfId);
		if (wf) {
			if (!actorReadScope.canOwnWorkflow(wf)) {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entry.outcome,
					message: `Refused: workflow "${entry.wfId}" belongs to ${wf.owner}.`,
					messageZh: `拒绝：工作流 "${entry.wfId}" 归属 ${wf.owner}。`,
				});
				continue;
			}
			results.push(previewSingleWorkflow(host, wf, entry));
			continue;
		}

		const row = host.assignedTasks.get(entry.wfId);
		if (row?.workflowId) {
			const owningLive = Object.hasOwn(ledger.workflows, row.workflowId) ? ledger.workflows[row.workflowId] : undefined;
			const owningArchived = owningLive ? undefined : getWorkflowHistory().get(row.workflowId);
			const inScope = owningLive
				? actorReadScope.canOwnWorkflow(owningLive)
				: owningArchived
					? actorReadScope.canViewArchivedWorkflow(owningArchived)
					: actorReadScope.isBoss || row.target === actor || row.assigner === actor;
			if (!inScope) {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entry.outcome,
					message: `Workflow "${entry.wfId}" not found.`,
					messageZh: `未找到工作流 "${entry.wfId}"。`,
				});
				continue;
			}
			const cls = classifyOrphanWorkflowStepTask(host, row, ledger.workflows, getWorkflowHistory(), {
				allowReportedInFlight: true,
			});
			if (cls && !("manualMissing" in cls)) {
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: entry.outcome,
					message: `[FINISH PREVIEW] Settle step task ${entry.wfId}\n\n${padEn("Readiness")}READY — reconcile orphaned step task "${row.taskId}" (${cls.reason} on ${row.workflowId}); close as ${cls.outcome} (dry-run; no state modified)`,
					messageZh: `[合入预览] 即将收尾步骤任务 ${entry.wfId}\n\n${padZh("建议操作")}可直接收尾 — 协调关闭滞留步骤任务 "${row.taskId}"（${cls.reason}，所属 ${row.workflowId}），以 ${cls.outcome} 关闭（预览模式，未修改任何状态）`,
				});
			} else {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entry.outcome,
					message: `[FINISH PREVIEW] Settle step task ${entry.wfId}\n\n${padEn("Readiness")}BLOCKED — "${entry.wfId}" is a step task of workflow "${row.workflowId}". Call finish_wf({ wfId: "${row.workflowId}", ... }) to settle the workflow instead. (dry-run; no state modified)`,
					messageZh: `[合入预览] 即将收尾步骤任务 ${entry.wfId}\n\n${padZh("建议操作")}暂不可直接收尾 — "${entry.wfId}" 是工作流 "${row.workflowId}" 的步骤任务，请改为对工作流调用 finish_wf({ wfId: "${row.workflowId}", ... })。（预览模式，未修改任何状态）`,
				});
			}
			continue;
		}
		if (row && row.target === "boss") {
			const openWfs = Object.values(ledger.workflows).filter(
				(w) => w.status === "running" || w.status === "awaiting_settlement" || w.status === "blocked",
			);
			const blocked = entry.outcome === "done" && openWfs.length > 0;
			results.push({
				wfId: entry.wfId,
				ok: !blocked,
				outcome: entry.outcome,
				message: blocked
					? `[FINISH PREVIEW] Boss root ${entry.wfId}\n${padEn("Readiness")}BLOCKED — ${openWfs.length} open workflow(s) remain: ${openWfs.map((w) => `${w.id}(${w.status})`).join(", ")}.`
					: `[FINISH PREVIEW] Boss root ${entry.wfId}\n${padEn("Readiness")}READY to ${entry.outcome === "cancelled" ? "cancel" : "close"} (dry-run; no state modified)`,
				messageZh: blocked
					? `[合入预览] Boss 根任务 ${entry.wfId}\n${padZh("建议操作")}暂不可关闭 — 仍有 ${openWfs.length} 个未结清工作流。`
					: `[合入预览] Boss 根任务 ${entry.wfId}\n${padZh("建议操作")}${entry.outcome === "cancelled" ? "可取消" : "可关闭"}（预览模式，未修改任何状态）`,
			});
			continue;
		}
		if (row) {
			const assignerDept = (row.assignerDepartment ?? "").trim();
			const canSeeDirectTask =
				actorReadScope.isBoss ||
				row.target === actor ||
				row.assigner === actor ||
				(assignerDept !== "" &&
					(assignerDept === actorReadScope.ownerDept || actorReadScope.actingVacantDepts.has(assignerDept)));
			results.push({
				wfId: entry.wfId,
				ok: false,
				outcome: entry.outcome,
				message: canSeeDirectTask
					? `[FINISH PREVIEW] Direct task ${entry.wfId}\n\n${padEn("Readiness")}UNSUPPORTED — direct task settlement preview is not supported (legacy API); run finish_wf without preview or inspect the task directly. (dry-run; no state modified)`
					: `Workflow "${entry.wfId}" not found.`,
				messageZh: canSeeDirectTask
					? `[合入预览] 直接任务 ${entry.wfId}\n\n${padZh("建议操作")}不支持直接任务预览（旧 API），请直接调用 finish_wf 或查看任务详情。（预览模式，未修改任何状态）`
					: `未找到工作流 "${entry.wfId}"。`,
			});
			continue;
		}

		const archived = getWorkflowHistory().get(entry.wfId);
		if (archived) {
			if (!actorReadScope.canViewArchivedWorkflow(archived)) {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entry.outcome,
					message: `Refused: workflow "${entry.wfId}" belongs to ${archived.owner}.`,
					messageZh: `拒绝：工作流 "${entry.wfId}" 归属 ${archived.owner}。`,
				});
				continue;
			}
			const orphanTaskIds: string[] = [];
			for (const rec of host.assignedTasks.values()) {
				if (rec.workflowId !== entry.wfId) continue;
				const cls = classifyOrphanWorkflowStepTask(host, rec, ledger.workflows, getWorkflowHistory(), {
					allowReportedInFlight: true,
				});
				if (cls && !("manualMissing" in cls)) orphanTaskIds.push(rec.taskId);
			}
			if (orphanTaskIds.length > 0) {
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: entry.outcome,
					message: `[FINISH PREVIEW] Settle workflow ${entry.wfId}\n\n${padEn("Readiness")}READY — workflow is already ${archived.status} and archived; reconcile and close ${orphanTaskIds.length} orphaned step task(s): ${orphanTaskIds.join(", ")} (dry-run; no state modified)`,
					messageZh: `[合入预览] 即将结算工作流 ${entry.wfId}\n\n${padZh("建议操作")}可直接收尾 — 工作流已 ${archived.status} 并归档，协调关闭 ${orphanTaskIds.length} 个滞留步骤任务：${orphanTaskIds.join("、")}（预览模式，未修改任何状态）`,
				});
			} else {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entry.outcome,
					message: `[FINISH PREVIEW] Settle workflow ${entry.wfId}\n\n${padEn("Readiness")}BLOCKED — workflow "${entry.wfId}" is already ${archived.status} and archived (no finish_wf needed). (dry-run; no state modified)`,
					messageZh: `[合入预览] 即将结算工作流 ${entry.wfId}\n\n${padZh("建议操作")}暂不可收尾 — 工作流 "${entry.wfId}" 已 ${archived.status} 并归档，无需再次 finish_wf。（预览模式，未修改任何状态）`,
				});
			}
			continue;
		}

		results.push({
			wfId: entry.wfId,
			ok: false,
			outcome: entry.outcome,
			message: `Workflow "${entry.wfId}" not found.`,
			messageZh: `未找到工作流 "${entry.wfId}"。`,
		});
	}

	const batchNoteEn =
		entries.length > 1
			? "Note: batch preview evaluates each item independently against the current state; it does not simulate earlier items' merges or state changes. When executing the batch, order prerequisite items before dependents."
			: "";
	const batchNoteZh =
		entries.length > 1
			? "说明：批量预览基于当前状态逐项独立判断，不模拟前序条目的合入或状态变更；实际执行批量时请先处理前置工作流，再处理依赖它的工作流。"
			: "";
	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.length - succeeded;
	const message = [...results.map((r) => r.message), ...(batchNoteEn ? [batchNoteEn] : [])].join("\n\n---\n\n");
	const zhParts = [...results.map((r) => r.messageZh ?? r.message), ...(batchNoteZh ? [batchNoteZh] : [])];
	const messageZh = zhParts.join("\n\n---\n\n");
	return {
		ok: failed === 0,
		outcome,
		preview: true,
		results,
		succeeded,
		failed,
		message,
		messageZh,
	};
}
