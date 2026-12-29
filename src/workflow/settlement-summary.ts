/**
 * Compact batch-settlement dossier renderer shared by Boss (`graph-engine.ts`) and Manager
 * (`rack/member-tasks.ts`) `get_wf({ section: "ready" | "decisions" })` views.
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix)
 * and domain-agnostic: aggregates diff stats, base-branch drift, cross-workflow file overlaps,
 * runtime-executed verification (fresh vs STALE) separated from member self-reported verification,
 * evaluator verdicts, and deliverable summaries in one scan.
 */

import type { AcceptanceCheckSummaryEntry } from "./acceptance.ts";
import { formatDeliverableItemsIndex } from "./deliverable.ts";
import {
	evaluateNodeContentFreshness,
	formatContentRev,
	isWorkflowVerificationStaleAfterSync,
	latestWorkflowContentRevision,
	lookupWorkflowContentRev,
	nodeRequiresExplicitVerdict,
	type GraphNodeRecord,
	type GraphWorkflowRecord,
} from "./graph-model.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import {
	formatDeliveryTreeProvenanceLines,
	type DeliveryTreeProvenance,
} from "./tree-provenance.ts";
import {
	isTrustworthyVerificationCommand,
	normalizeVerificationCommand,
	type WorktreeVerificationEntry,
} from "./verification.ts";
import {
	describeWorkflowSettlementMechanics,
	relOutputPath as projectRelativePath,
	type DescribeWorkflowSettlementOptions,
} from "./wf-snapshot.ts";
import { shortContentDigest } from "./worktree-fingerprint.ts";

export interface SettlementDiffInfo {
	files: number;
	added: number;
	deleted: number;
	binary?: number;
	touchedFiles?: readonly string[];
}

export interface SettlementDriftInfo {
	aheadCommits: number;
	diverged: boolean;
	overlappingFiles: readonly string[];
	summary?: string;
}

export interface SettlementWorkflowInput {
	wf: GraphWorkflowRecord;
	/** Display formatter for a member name (defaults to the raw member name). */
	formatMember?: (name: string) => string;
	/** Project root for relativizing `outputPath`. */
	projectRoot?: string;
	/** Live worktree diff stats + touched files (when a worktree exists). */
	diff?: SettlementDiffInfo;
	/** Live base-branch integration drift (when a worktree exists). */
	drift?: SettlementDriftInfo;
	/** Aggregated host/worker/bg/reviewer verification ledger entries for this workflow. */
	verificationEntries?: readonly WorktreeVerificationEntry[];
	/** Live worktree content fingerprint (distinguishes fresh vs STALE ledger entries). */
	liveFingerprint?: string;
	/** Live workflow content digest (`git:<treeSha>`, `dirty:<sha256>`, or `artifact:<sha256>`). */
	liveContentDigest?: string;
	/** True when a worktree-backed workflow's live content could not be read (fail-closed `unknown`). */
	contentDigestUnreadable?: boolean;
	/** Optional live standing department worktree ID fallback (`dept-*`) when `wf.workspace` was not persisted. */
	departmentWorktreeId?: string;
	/** Optional runtime environment context (`inGitRepo`, manager predicate, `runBaseCwd`) for live settlement prediction. */
	settlementPrediction?: DescribeWorkflowSettlementOptions;
	/** Optional content-addressed tree verification provenance (matching bg_task / run_gate / review attestations). */
	provenance?: DeliveryTreeProvenance;
}

const ownNodeOf = (wf: GraphWorkflowRecord, id: string): GraphNodeRecord | undefined =>
	Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;

function shortCheckCommand(command: string): string {
	const norm = normalizeVerificationCommand(redactCommandSecrets(command));
	return norm.length > 36 ? `${norm.slice(0, 35)}…` : norm;
}

function formatSummaryEntries(summary: readonly AcceptanceCheckSummaryEntry[]): string {
	return summary
		.slice(0, 2)
		.map((s) => `${s.name}: ${s.status}`)
		.join(", ");
}

function formatDiffLine(diff: SettlementDiffInfo): string {
	const unit = diff.files === 1 ? "file" : "files";
	const bin = diff.binary && diff.binary > 0 ? `, ${diff.binary} bin` : "";
	const touched = (diff.touchedFiles ?? []).filter(Boolean);
	const filePreview =
		touched.length > 0
			? ` (${touched.slice(0, 3).join(", ")}${touched.length > 3 ? `, +${touched.length - 3}` : ""})`
			: "";
	return `${diff.files} ${unit} +${diff.added}/-${diff.deleted}${bin}${filePreview}`;
}

function formatRuntimeChecks(
	wf: GraphWorkflowRecord,
	entries: readonly WorktreeVerificationEntry[] | undefined,
	liveFingerprint: string | undefined,
	liveContentDigest: string | undefined,
	contentDigestUnreadable: boolean | undefined,
): string {
	const freshItems: Array<{ ok: boolean; text: string }> = [];
	const coveredRunCommands = new Set<string>();
	const roundChecksStale = isWorkflowVerificationStaleAfterSync(wf);
	const liveDigest = liveContentDigest?.trim() || undefined;
	const currentRev = lookupWorkflowContentRev(wf, liveDigest) ?? latestWorkflowContentRevision(wf)?.rev;
	const currentLabel = formatContentRev(currentRev) ?? (liveDigest ? shortContentDigest(liveDigest) : undefined);
	let staleCount = 0;
	let unknownCount = 0;
	const staleDetails: string[] = [];

	for (const id of wf.nodeOrder) {
		const node = ownNodeOf(wf, id);
		if (!node || node.kind !== "run" || !node.gateResults?.length) continue;
		const hasDigestStamp = Boolean(node.artifactDigest || node.artifactStaleOnComplete);
		const runFreshness = contentDigestUnreadable
			? "unknown"
			: roundChecksStale
				? "stale"
				: hasDigestStamp
					? evaluateNodeContentFreshness(wf, node, liveDigest)
					: "fresh";
		for (const r of node.gateResults) {
			if (runFreshness === "unknown") {
				unknownCount += 1;
				continue;
			}
			if (runFreshness === "stale") {
				staleCount += 1;
				const revLabel = formatContentRev(node.artifactRev);
				const tag = revLabel ? `${node.id} @${revLabel}` : node.id;
				if (!staleDetails.includes(tag)) staleDetails.push(tag);
				continue;
			}
			const normCmd = normalizeVerificationCommand(r.command);
			if (normCmd) coveredRunCommands.add(normCmd);
			const icon = r.ok ? "✓" : "✗";
			const label = r.summary?.length
				? formatSummaryEntries(r.summary)
				: `${shortCheckCommand(r.command)} (${(r.durationMs / 1000).toFixed(1)}s)`;
			const src = r.cached && r.cachedFrom ? `run·cached:${r.cachedFrom}` : "run";
			freshItems.push({ ok: r.ok, text: `${icon} ${label} [${src}]` });
		}
	}

	const liveFp = liveFingerprint?.trim() || undefined;
	const latestByKey = new Map<string, WorktreeVerificationEntry>();
	for (const entry of entries ?? []) {
		if (!isTrustworthyVerificationCommand(entry.command)) continue;
		const key = `${entry.relCwd}\0${entry.normalizedCommand}`;
		const prev = latestByKey.get(key);
		if (!prev || entry.at >= prev.at) latestByKey.set(key, entry);
	}

	const ledgerFresh: WorktreeVerificationEntry[] = [];
	for (const entry of latestByKey.values()) {
		if (contentDigestUnreadable) {
			unknownCount += 1;
			continue;
		}
		let freshness: "fresh" | "stale" | "unknown";
		if (liveDigest && entry.contentDigest) {
			freshness = entry.contentDigest === liveDigest ? "fresh" : "stale";
		} else if (liveFp) {
			freshness = entry.fingerprint === liveFp ? "fresh" : "stale";
		} else if (wf.worktreeId) {
			freshness = "unknown";
		} else {
			freshness = liveDigest ? "unknown" : "fresh";
		}
		if (freshness === "unknown") {
			unknownCount += 1;
			continue;
		}
		if (freshness === "stale") {
			staleCount += 1;
			continue;
		}
		if (coveredRunCommands.has(entry.normalizedCommand)) continue;
		ledgerFresh.push(entry);
	}
	ledgerFresh.sort((a, b) => {
		if (a.ok !== b.ok) return a.ok ? 1 : -1;
		return b.at - a.at;
	});

	for (const entry of ledgerFresh) {
		const icon = entry.ok ? "✓" : "✗";
		const label = entry.summary?.length ? formatSummaryEntries(entry.summary) : shortCheckCommand(entry.command);
		freshItems.push({ ok: entry.ok, text: `${icon} ${label} [${entry.source}]` });
	}

	// Surface failures before passes so failed runtime verification is never buried by "+N".
	freshItems.sort((a, b) => (a.ok === b.ok ? 0 : a.ok ? 1 : -1));

	if (freshItems.length === 0) {
		if (staleCount > 0) {
			if (staleDetails.length > 0 && currentLabel) {
				const detailText = `${staleDetails.slice(0, 2).join(", ")}${staleDetails.length > 2 ? `, +${staleDetails.length - 2}` : ""}`;
				return `stale (${detailText}, current ${currentLabel})`;
			}
			return `stale (${staleCount} prior ${staleCount === 1 ? "run" : "runs"})`;
		}
		if (unknownCount > 0) {
			return `unknown (${unknownCount} ${unknownCount === 1 ? "run" : "runs"}, content unreadable)`;
		}
		return "none";
	}

	const shown = freshItems.slice(0, 3).map((item) => item.text);
	const overflow = freshItems.length > 3 ? ` +${freshItems.length - 3}` : "";
	const staleTail = staleCount > 0 ? ` (+${staleCount} stale)` : "";
	const unknownTail = unknownCount > 0 ? ` (+${unknownCount} unknown)` : "";
	return `${shown.join(" · ")}${overflow}${staleTail}${unknownTail}`;
}

function formatSelfReportedChecks(wf: GraphWorkflowRecord): string {
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const id of wf.nodeOrder) {
		const node = ownNodeOf(wf, id);
		if (!node || node.kind !== "agent" || node.state === "skipped") continue;
		const text = node.selfVerifySummary?.trim();
		if (!text || seen.has(text)) continue;
		seen.add(text);
		parts.push(text);
		if (parts.length >= 2) break;
	}
	if (parts.length === 0) return "none";
	return clipText(redactCommandSecrets(parts.join(" ; ")), 140, "…");
}

function formatEvalStatus(
	wf: GraphWorkflowRecord,
	formatMember: (name: string) => string,
	liveContentDigest: string | undefined,
	contentDigestUnreadable: boolean | undefined,
): { text: string; hasReportedVerdict: boolean } {
	const parts: string[] = [];
	let hasReportedVerdict = false;
	const liveDigest = liveContentDigest?.trim() || undefined;
	const currentRev = lookupWorkflowContentRev(wf, liveDigest) ?? latestWorkflowContentRevision(wf)?.rev;
	const currentLabel = formatContentRev(currentRev) ?? (liveDigest ? shortContentDigest(liveDigest) : undefined);

	const staleSuffixOf = (node: GraphNodeRecord): string => {
		if (node.artifactStaleOnComplete) {
			return currentLabel ? ` · STALE, mutated during eval, current ${currentLabel}` : " · STALE, mutated during eval";
		}
		if (!node.artifactDigest) return "";
		if (contentDigestUnreadable) {
			const rev = formatContentRev(node.artifactRev);
			return rev ? ` @${rev} · freshness unknown` : " · freshness unknown";
		}
		if (!liveDigest) return "";
		if (node.artifactDigest === liveDigest) return "";
		const rev = formatContentRev(node.artifactRev);
		const atPart = rev ? ` @${rev}` : "";
		return `${atPart} · STALE${currentLabel ? `, current ${currentLabel}` : ""}`;
	};

	for (const id of wf.nodeOrder) {
		const node = ownNodeOf(wf, id);
		if (!node || node.kind !== "agent" || node.state === "skipped") continue;
		const isEval = node.verdict !== undefined || nodeRequiresExplicitVerdict(wf, node);
		if (!isEval) continue;
		const who = node.assignedMember ? formatMember(node.assignedMember) : (node.target ?? node.id);
		if (node.verdict === "pass" || node.state === "passed") {
			hasReportedVerdict = true;
			parts.push(`pass (${who}${staleSuffixOf(node)})`);
		} else if (node.verdict === "fail" || node.state === "failed") {
			hasReportedVerdict = true;
			parts.push(`fail (${who}${staleSuffixOf(node)})`);
		} else if (node.state === "blocked") {
			parts.push(`blocked (${node.id})`);
		} else if (node.state !== "done") {
			parts.push(`pending (${node.id})`);
		}
	}
	return { text: parts.length > 0 ? parts.slice(0, 3).join(", ") : "none", hasReportedVerdict };
}

function formatDriftStatus(drift: SettlementDriftInfo): string {
	if (drift.overlappingFiles.length > 0) {
		const shown = drift.overlappingFiles.slice(0, 4).join(", ");
		const extra = drift.overlappingFiles.length > 4 ? `, +${drift.overlappingFiles.length - 4}` : "";
		return `OVERLAP (${shown}${extra})`;
	}
	if (drift.aheadCommits > 0 || drift.diverged) {
		return drift.summary?.trim() || `+${drift.aheadCommits} commits`;
	}
	return "clean";
}

function computeSiblingOverlaps(inputs: readonly SettlementWorkflowInput[]): Map<string, string> {
	const out = new Map<string, string>();
	if (inputs.length < 2) return out;
	const fileSets = inputs.map((item) => new Set((item.diff?.touchedFiles ?? []).filter(Boolean)));
	for (let i = 0; i < inputs.length; i += 1) {
		const mine = fileSets[i]!;
		if (mine.size === 0) continue;
		const overlaps: string[] = [];
		for (let j = 0; j < inputs.length; j += 1) {
			if (i === j) continue;
			const theirs = fileSets[j]!;
			if (theirs.size === 0) continue;
			const shared: string[] = [];
			for (const file of mine) {
				if (theirs.has(file)) shared.push(file);
			}
			if (shared.length === 0) continue;
			const preview = shared.slice(0, 2).join(", ") + (shared.length > 2 ? `, +${shared.length - 2}` : "");
			overlaps.push(`${inputs[j]!.wf.id} (${preview})`);
		}
		if (overlaps.length > 0) {
			const preview = overlaps.slice(0, 2).join(", ") + (overlaps.length > 2 ? `, +${overlaps.length - 2}` : "");
			out.set(inputs[i]!.wf.id, preview);
		}
	}
	return out;
}

function formatPrimarySummaryLine(wf: GraphWorkflowRecord, projectRoot: string | undefined): string | undefined {
	const rawOutputNodes = wf.outputNodes
		.map((id) => ownNodeOf(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.state !== "skipped" && n.state !== "waiting"));
	const outputNodes: GraphNodeRecord[] = [];
	const pushExpanded = (n: GraphNodeRecord, visited: Set<string>): void => {
		if (n.kind === "join" && !visited.has(n.id)) {
			const nextVisited = new Set(visited);
			nextVisited.add(n.id);
			let expandedAny = false;
			for (const e of wf.edges) {
				if (e.back || e.to !== n.id || wf.edgeStates[e.id]?.token !== "fired") continue;
				const src = ownNodeOf(wf, e.from);
				if (src && src.state !== "skipped" && src.state !== "waiting") {
					pushExpanded(src, nextVisited);
					expandedAny = true;
				}
			}
			if (expandedAny) {
				outputNodes.push(n);
				return;
			}
		}
		outputNodes.push(n);
	};
	for (const n of rawOutputNodes) pushExpanded(n, new Set());
	const candidates =
		outputNodes.length > 0
			? outputNodes
			: wf.nodeOrder
					.map((id) => ownNodeOf(wf, id))
					.filter((n): n is GraphNodeRecord => Boolean(n && (n.outputSummary || n.outputPath)));
	const primary =
		[...candidates].reverse().find((n) => n.kind === "agent" && (n.outputSummary || n.outputPath)) ??
		candidates[candidates.length - 1];

	let totalRisks = 0;
	for (const id of wf.nodeOrder) {
		const n = ownNodeOf(wf, id);
		if (n && n.state !== "skipped" && n.risksCount && n.risksCount > 0) {
			totalRisks += n.risksCount;
		}
	}

	const summaryText = primary?.outputSummary?.trim()
		? clipText(redactCommandSecrets(primary.outputSummary.trim()), 160, "…")
		: undefined;
	const relPath = projectRelativePath(primary?.outputPath, projectRoot);
	const riskTag = totalRisks > 0 ? ` (${totalRisks} ${totalRisks === 1 ? "risk" : "risks"})` : "";

	if (!summaryText && !relPath && !riskTag) return undefined;
	const body = summaryText ?? (relPath ? "(deliverable)" : "");
	const itemsIdx = formatDeliverableItemsIndex(primary?.deliverableBrief?.items, 6);
	const itemsLine = itemsIdx ? `\n    Items: ${clipText(itemsIdx, 180, "…")}` : "";
	return `    Summary: ${body}${riskTag}${relPath ? ` · ${relPath}` : ""}${itemsLine}`;
}

/**
 * Render the neutral `AWAITING SETTLEMENT (N)` dossier for a batch of `awaiting_settlement`
 * workflows: output diff + touched files, runtime vs self-reported checks, evaluation verdict,
 * base-branch drift, cross-workflow sibling overlaps, and deliverable summary/path.
 *
 * Intentionally omits any prescriptive `merge: true` action snippet: awaiting settlement is a
 * factual state, not an implicit recommendation to merge every deliverable (e.g. competing
 * prototypes, research experiments, or mixed-result batches).
 */
export function renderAwaitingSettlementWorkflowsBlock(inputs: readonly SettlementWorkflowInput[]): string[] {
	if (inputs.length === 0) return [];
	const siblingOverlaps = computeSiblingOverlaps(inputs);
	const lines: string[] = [`AWAITING SETTLEMENT (${inputs.length})`];

	for (let i = 0; i < inputs.length; i += 1) {
		const item = inputs[i]!;
		const { wf } = item;
		const formatMember = item.formatMember ?? ((name: string) => name);
		const titlePart = wf.name ? ` · ${redactCommandSecrets(wf.name)}` : "";
		const roundPart = wf.round > 1 ? ` (r${wf.round})` : "";
		lines.push(`  ${wf.id}${titlePart}${roundPart}`);

		const writers =
			wf.contributors.length > 0 ? wf.contributors.map(formatMember).join(", ") : formatMember(wf.owner);
		const outputPart = item.diff
			? ` · Output: ${formatDiffLine(item.diff)}`
			: wf.worktreeId
				? " · Output: unknown (worktree unreadable)"
				: "";
		lines.push(`    Writers: ${writers}${outputPart}`);

		const mech = describeWorkflowSettlementMechanics(
			wf,
			item.settlementPrediction || item.departmentWorktreeId
				? {
						...(item.settlementPrediction ?? {}),
						...(item.departmentWorktreeId ? { departmentWorktreeId: item.departmentWorktreeId } : {}),
					}
				: undefined,
		);
		const deptWtId =
			(wf.workspace?.kind === "department" ? wf.workspace.worktreeId?.trim() : undefined) ||
			item.departmentWorktreeId?.trim();
		if (mech.mergeMode === "finish_wf" && wf.worktreeId) {
			lines.push(`    Workspace: pipeline ${wf.worktreeId} (merge/settle: finish_wf({ wfId: "${wf.id}" }))`);
		} else if (mech.mergeMode === "finish_wf" && deptWtId) {
			lines.push(`    Workspace: department ${deptWtId} (merge/settle: finish_wf({ wfId: "${wf.id}" }))`);
		} else if (mech.mergeMode === "worktree_then_finish_wf" && mech.mergeId) {
			lines.push(
				`    Workspace: department ${mech.mergeId} (merge: worktree({ action: "merge", id: "${mech.mergeId}" }), settle: finish_wf({ wfId: "${wf.id}" }))`,
			);
		}

		const observedChecks = formatRuntimeChecks(
			wf,
			item.verificationEntries,
			item.liveFingerprint,
			item.liveContentDigest,
			item.contentDigestUnreadable,
		);
		const reportedChecks = formatSelfReportedChecks(wf);
		lines.push(`    Observed: ${observedChecks} · Reported: ${reportedChecks}`);

		const evalInfo = formatEvalStatus(wf, formatMember, item.liveContentDigest, item.contentDigestUnreadable);
		const evalLabel = evalInfo.hasReportedVerdict ? "Evaluation [reported]" : "Evaluation";
		const driftPart = item.drift ? ` · Base drift: ${formatDriftStatus(item.drift)}` : "";
		const syncPart = wf.baseSync?.conflictPending
			? ` · Base sync: CONFLICT PENDING (${wf.baseSync.branch}@${wf.baseSync.commit})`
			: isWorkflowVerificationStaleAfterSync(wf) && wf.baseSync
				? ` · Base sync: ${wf.baseSync.branch}@${wf.baseSync.commit} (after r${wf.baseSync.afterRound}, prior checks stale)`
				: "";
		const sibling = siblingOverlaps.get(wf.id);
		const siblingPart = sibling ? ` · Sibling overlap [derived]: ${sibling}` : "";
		lines.push(`    ${evalLabel}: ${evalInfo.text}${driftPart}${syncPart}${siblingPart}`);
		if (item.provenance && (item.provenance.freshness === "current" || item.provenance.freshness === "stale")) {
			for (const pLine of formatDeliveryTreeProvenanceLines(item.provenance)) {
				lines.push(`    ${pLine}`);
			}
		}

		const summaryLine = formatPrimarySummaryLine(wf, item.projectRoot);
		if (summaryLine) lines.push(summaryLine);
		if (i < inputs.length - 1) lines.push("");
	}

	return lines;
}

/** Collect every verification ledger id associated with a workflow (wfId, worktreeId, live & historical steps). */
export function collectWorkflowVerificationIds(wf: GraphWorkflowRecord): string[] {
	const ids = new Set<string>([wf.id]);
	if (wf.worktreeId) ids.add(wf.worktreeId);
	for (const node of Object.values(wf.nodes)) {
		if (node.taskId) ids.add(node.taskId);
		for (const hid of node.historyTaskIds ?? []) ids.add(hid);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) ids.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) ids.add(hid);
		}
	}
	return [...ids];
}
