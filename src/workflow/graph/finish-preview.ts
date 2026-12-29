/**
 * Zero-side-effect dry-run preview renderer for `finish_wf({ ..., preview: true })`.
 *
 * Works uniformly for ordinary isolated pipeline worktrees (`wt/<wfId>`), standing department
 * main branches (`dept-*`), nested departments, verified integration snapshots (`snap-*`), and
 * non-worktree / Boss root workflows. Strictly read-only and domain-agnostic: omits verification
 * or evaluator rows that do not exist for the workflow rather than prescribing domain rituals.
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
	type WorktreeMergeStrategy,
} from "../worktree.js";
import {
	simulateCommitSequence,
	type IntegrationCheckVerdict,
} from "../worktree-integration-preview.js";
import {
	classifyWorktreeFile,
	summarizeDeliverWorktreeDiff,
	type DeliverWorktreeDiffCategoryStat,
	type DeliverWorktreeDiffStat,
} from "../worktree-show.js";
import { resolveFinishMergePlan, type FinishMergePlan } from "./finish-merge-plan.js";
import type { FinishWfItemResult, FinishWfResult } from "./types.js";

export interface FinishPreviewEntry {
	wfId: string;
	outcome: "done" | "cancelled";
	merge?: boolean;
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

function previewSingleWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	entry: FinishPreviewEntry,
): FinishWfItemResult {
	if (entry.outcome === "cancelled") {
		const wtNote = wf.worktreeId ? ` (drops worktree ${wf.worktreeId})` : "";
		return {
			wfId: wf.id,
			ok: true,
			outcome: "cancelled",
			message: `[FINISH PREVIEW] Cancel ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${wtNote}\n${padEn("Status")}READY to cancel (dry-run; no state modified)`,
			messageZh: `[合入预览] 即将取消 ${wf.id}${wf.name ? ` · ${wf.name}` : ""}\n${padZh("建议操作")}确认取消（预览模式，未修改任何状态）`,
		};
	}

	const wantMerge = entry.merge === true;
	const plan = resolveFinishMergePlan(host, wf, {
		...(entry.strategy ? { strategy: entry.strategy } : {}),
	});

	const blockedEn = [...plan.blockedReasons];
	const blockedZh = [...plan.blockedReasonsZh];
	if (wf.status === "running") {
		blockedEn.unshift(`Workflow "${wf.id}" is still running; wait for it to return before settling.`);
		blockedZh.unshift(`工作流 "${wf.id}" 仍在运行中，需等待返回后再结算。`);
	}
	if (wantMerge && plan.kind === "none") {
		blockedEn.push(`Workflow "${wf.id}" has no isolated pipeline worktree or standing department worktree to merge.`);
		blockedZh.push(`工作流 "${wf.id}" 没有可合入的隔离工作树或部门主分支。`);
	}

	let diffStat: DeliverWorktreeDiffStat | undefined;
	let baseDriftCommits = 0;
	let baseDriftUnknown = false;
	let conflictVerdict: IntegrationCheckVerdict | "n/a" = "n/a";
	let conflictFiles: string[] = [];
	let conflictError: string | undefined;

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
			if (plan.targetDir && plan.worktree.branch) {
				const baseHead = gitTrim(plan.targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
				const wtHead = gitTrim(plan.worktree.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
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
		}
	}

	if (wantMerge && conflictVerdict === "conflict") {
		const sample = conflictFiles.slice(0, 5).join(", ");
		blockedEn.push(`Merge conflict detected${sample ? ` (${sample})` : ""}.`);
		blockedZh.push(`存在合并冲突${sample ? `（${sample}）` : ""}。`);
	} else if (wantMerge && conflictVerdict === "unknown") {
		blockedEn.push(`Merge simulation could not complete (${conflictError ?? "unknown git error"}).`);
		blockedZh.push(`合并模拟未完成（${conflictError ?? "未知 Git 错误"}）。`);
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

	enLines.push("");
	zhLines.push("");
	if (ready) {
		enLines.push(`${padEn("Readiness")}READY — ${wantMerge ? "accept and merge" : "settle"} (dry-run; no state modified)`);
		zhLines.push(`${padZh("建议操作")}${wantMerge ? "接受并合入" : "直接结算"}（预览模式，未修改任何状态）`);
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
		results.push({
			wfId: entry.wfId,
			ok: false,
			outcome: entry.outcome,
			message: `Workflow "${entry.wfId}" not found.`,
			messageZh: `未找到工作流 "${entry.wfId}"。`,
		});
	}

	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.length - succeeded;
	const message = results.map((r) => r.message).join("\n\n---\n\n");
	const zhParts = results.map((r) => r.messageZh ?? r.message);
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
