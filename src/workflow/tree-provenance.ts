/**
 * Content-addressed delivery-to-verification provenance resolver.
 *
 * Joins task/workflow/department/snapshot identifiers (primary human/model index) with exact
 * Git tree SHAs (`git:<treeSha>`, cryptographic content anchor) across all persisted verification
 * ledgers (`bg_task`, `{ run }` gates, and `reviewer`/`explorer` tree attestations).
 *
 * Purely objective and strictly strip-types safe (zero heavy dependencies; `.ts` relative imports):
 * never prescribes merge policy or blocks merges — only reports whether the exact content being
 * inspected or merged matches previously recorded verifications (`current` / `stale` / `unverified` / `unknown`).
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { VERIFICATION_DIR_NAME } from "../project/state-paths.ts";
import { clipText, readRegularFileSync, redactCommandSecrets } from "./report.ts";
import {
	isReviewTreeAttestationEntry,
	isTrustworthyVerificationCommand,
	normalizeVerificationLedgerLenient,
	type WorktreeVerificationEntry,
	type WorktreeVerificationLedger,
} from "./verification.ts";

export type TreeVerificationKind = "bg_task" | "run_gate" | "review";
export type TreeVerificationFreshness = "current" | "stale" | "unverified" | "unknown";

export interface TreeVerificationRef {
	id: string;
	kind: TreeVerificationKind;
	status: "pass" | "fail";
	actor?: string;
	label?: string;
	subjectId: string;
	scope: "git_tree" | "working_dir";
	at: number;
}

export interface DeliveryTreeProvenance {
	baseRevision?: string;
	sourceRevision?: string;
	resultTree?: string;
	subjectIds?: string[];
	freshness: TreeVerificationFreshness;
	verifications: TreeVerificationRef[];
	verificationIds: string[];
	staleFrom?: {
		verifiedTree: string;
		verificationIds: string[];
		reason: string;
	};
	unknownReason?: string;
}

export interface ResolveDeliveryTreeProvenanceInput {
	stewardRoot: string;
	/** Exact 40-char Git tree SHA or `"git:<treeSha>"` digest of the content being inspected/merged. */
	resultTree?: string;
	baseRevision?: string;
	sourceRevision?: string;
	/** Associated task/workflow/department/snapshot IDs used to detect `stale` prior verifications when the tree moved. */
	subjectIds?: readonly string[];
	staleReason?: string;
	unknownReason?: string;
	/** Optional pre-loaded verification ledgers to avoid redundant directory scans in batch queries. */
	ledgers?: readonly WorktreeVerificationLedger[];
}

function extractGitTreeSha(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const stripped = trimmed.startsWith("git:") ? trimmed.slice(4).trim() : trimmed;
	return /^[0-9a-f]{7,64}$/i.test(stripped) ? stripped.toLowerCase() : undefined;
}

/** Non-blocking, strip-types-safe read of all persisted verification ledgers under `<stewardRoot>/verification/`. */
export function readAllDiskVerifications(stewardRoot: string): WorktreeVerificationLedger[] {
	const dir = join(stewardRoot, VERIFICATION_DIR_NAME);
	if (!existsSync(dir)) return [];
	let files: string[];
	try {
		files = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort();
	} catch {
		return [];
	}
	const out: WorktreeVerificationLedger[] = [];
	for (const name of files) {
		const text = readRegularFileSync(join(dir, name));
		if (text === undefined) continue;
		try {
			const parsed = normalizeVerificationLedgerLenient(JSON.parse(text) as unknown, name.slice(0, -5));
			if (parsed) out.push(parsed);
		} catch {
			// Skip corrupt/unreadable verification files.
		}
	}
	return out;
}

function classifyVerificationKind(entry: WorktreeVerificationEntry): TreeVerificationKind {
	if (entry.source === "reviewer") return "review";
	if (entry.source === "bg") return "bg_task";
	return "run_gate";
}

function deriveVerificationRef(ledger: WorktreeVerificationLedger, entry: WorktreeVerificationEntry): TreeVerificationRef {
	const kind = classifyVerificationKind(entry);
	const cleanCmd = redactCommandSecrets(entry.command).trim();
	const label =
		kind === "review"
			? clipText(cleanCmd.replace(/^review:\s*/i, "").trim(), 64, "…")
			: clipText(cleanCmd, 64, "…");
	const fallbackId =
		kind === "review"
			? `${ledger.taskId}/review`
			: `${ledger.taskId}:${clipText(entry.normalizedCommand || cleanCmd, 28, "…")}`;
	const id = entry.verificationId?.trim() || fallbackId;
	return {
		id,
		kind,
		status: entry.ok ? "pass" : "fail",
		...(entry.actor ? { actor: entry.actor } : {}),
		...(label ? { label } : {}),
		subjectId: ledger.taskId,
		scope: entry.verificationScope ?? "git_tree",
		at: entry.at,
	};
}

function entryVerifiedTreeSha(
	ledger: WorktreeVerificationLedger,
	entry: WorktreeVerificationEntry,
): string | undefined {
	// Never attribute dirty / unconfirmed working-directory runs to a clean Git tree.
	if (entry.verificationScope === "working_dir") return undefined;
	const isReview = isReviewTreeAttestationEntry(entry);
	if (!isReview && !isTrustworthyVerificationCommand(entry.command)) return undefined;
	if (entry.contentDigest?.startsWith("git:")) {
		return extractGitTreeSha(entry.contentDigest);
	}
	if (entry.verificationScope === "git_tree" && ledger.snapshot?.treeSha) {
		return extractGitTreeSha(ledger.snapshot.treeSha);
	}
	return undefined;
}

function ledgerMatchesSubjects(
	ledger: WorktreeVerificationLedger,
	subjectSet: ReadonlySet<string>,
): boolean {
	if (subjectSet.size === 0) return false;
	if (subjectSet.has(ledger.taskId)) return true;
	const snap = ledger.snapshot;
	if (!snap) return false;
	if (snap.subjectId && subjectSet.has(snap.subjectId)) return true;
	if (snap.inputs.some((item) => subjectSet.has(item.id))) return true;
	if (snap.units?.some((u) => subjectSet.has(u))) return true;
	return false;
}

/**
 * Resolve objective verification provenance for one candidate or landed Git tree (`resultTree`),
 * aggregating all matching `bg_task`, `{ run }` gate, and `reviewer`/`explorer` tree attestations.
 */
export function resolveDeliveryTreeProvenance(
	input: ResolveDeliveryTreeProvenanceInput,
): DeliveryTreeProvenance {
	const subjectIds = [...new Set((input.subjectIds ?? []).map((s) => s.trim()).filter(Boolean))];
	const subjectSet = new Set(subjectIds);
	const treeSha = extractGitTreeSha(input.resultTree);
	const baseFields = {
		...(input.baseRevision ? { baseRevision: redactCommandSecrets(input.baseRevision) } : {}),
		...(input.sourceRevision ? { sourceRevision: redactCommandSecrets(input.sourceRevision) } : {}),
		...(treeSha ? { resultTree: treeSha } : {}),
		...(subjectIds.length > 0 ? { subjectIds } : {}),
	};

	if (input.unknownReason || !treeSha) {
		return {
			...baseFields,
			freshness: "unknown",
			verifications: [],
			verificationIds: [],
			...(input.unknownReason ? { unknownReason: redactCommandSecrets(input.unknownReason) } : {}),
		};
	}

	const ledgers = input.ledgers ?? readAllDiskVerifications(input.stewardRoot);
	const currentByKey = new Map<string, TreeVerificationRef>();
	const priorByTree = new Map<string, { latestAt: number; ids: Set<string> }>();

	for (const ledger of ledgers) {
		const linkedToSubject = ledgerMatchesSubjects(ledger, subjectSet);
		for (const entry of ledger.entries) {
			const entryTree = entryVerifiedTreeSha(ledger, entry);
			if (!entryTree) continue;
			const ref = deriveVerificationRef(ledger, entry);
			if (entryTree === treeSha) {
				const dedupKey = `${ref.kind}\0${ref.id}\0${ref.subjectId}`;
				const prev = currentByKey.get(dedupKey);
				if (!prev || ref.at >= prev.at) {
					currentByKey.set(dedupKey, ref);
				}
			} else if (linkedToSubject) {
				let bucket = priorByTree.get(entryTree);
				if (!bucket) {
					bucket = { latestAt: ref.at, ids: new Set() };
					priorByTree.set(entryTree, bucket);
				}
				if (ref.at > bucket.latestAt) bucket.latestAt = ref.at;
				bucket.ids.add(ref.id);
			}
		}
	}

	const verifications = [...currentByKey.values()].sort(
		(a, b) => b.at - a.at || a.id.localeCompare(b.id),
	);
	if (verifications.length > 0) {
		const verificationIds = [...new Set(verifications.map((v) => v.id))];
		return {
			...baseFields,
			freshness: "current",
			verifications,
			verificationIds,
		};
	}

	if (priorByTree.size > 0) {
		let newestTree = "";
		let newestBucket: { latestAt: number; ids: Set<string> } | undefined;
		for (const [prevTree, bucket] of priorByTree) {
			if (!newestBucket || bucket.latestAt > newestBucket.latestAt) {
				newestTree = prevTree;
				newestBucket = bucket;
			}
		}
		return {
			...baseFields,
			freshness: "stale",
			verifications: [],
			verificationIds: [],
			staleFrom: {
				verifiedTree: newestTree,
				verificationIds: [...newestBucket!.ids].sort(),
				reason: redactCommandSecrets(
					input.staleReason?.trim() || "result tree differs from last verified tree",
				),
			},
		};
	}

	return {
		...baseFields,
		freshness: "unverified",
		verifications: [],
		verificationIds: [],
	};
}

/**
 * Render concise, purely objective provenance lines for `worktree show`, `[INTEGRATION PREVIEW]`,
 * and `worktree merge` receipts. Zero prescriptive language.
 */
export function formatDeliveryTreeProvenanceLines(prov: DeliveryTreeProvenance): string[] {
	const lines: string[] = [];
	if (prov.resultTree) {
		const metaParts: string[] = [];
		if (prov.baseRevision) metaParts.push(`base ${prov.baseRevision}`);
		if (prov.sourceRevision) metaParts.push(`source ${prov.sourceRevision}`);
		const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
		lines.push(`Result tree: ${prov.resultTree.slice(0, 12)}${metaSuffix}`);
	}

	if (prov.freshness === "current") {
		const passCount = prov.verifications.filter((v) => v.status === "pass").length;
		const failCount = prov.verifications.length - passCount;
		const countParts: string[] = [];
		if (passCount > 0) countParts.push(`${passCount} pass`);
		if (failCount > 0) countParts.push(`${failCount} fail`);
		const sample = prov.verifications
			.slice(0, 5)
			.map((v) => {
				const kindTag = v.kind === "bg_task" ? "bg" : v.kind === "run_gate" ? "run" : "review";
				const actorPart = v.kind === "review" && v.actor ? `/${v.actor}` : "";
				return `${v.id} [${kindTag}${actorPart}:${v.status}]`;
			})
			.join(", ");
		const extra = prov.verifications.length > 5 ? `, +${prov.verifications.length - 5} more` : "";
		lines.push(`Verification: current — ${countParts.join(", ")} (${sample}${extra})`);
	} else if (prov.freshness === "stale" && prov.staleFrom) {
		const ids = prov.staleFrom.verificationIds.slice(0, 4).join(", ");
		const extra =
			prov.staleFrom.verificationIds.length > 4
				? `, +${prov.staleFrom.verificationIds.length - 4} more`
				: "";
		lines.push(
			`Verification: stale — last verified tree ${prov.staleFrom.verifiedTree.slice(0, 12)} (${ids}${extra}; ${prov.staleFrom.reason})`,
		);
	} else if (prov.freshness === "unverified") {
		const treeTag = prov.resultTree ? ` for ${prov.resultTree.slice(0, 12)}` : "";
		lines.push(`Verification: unverified — no git_tree verification recorded${treeTag}`);
	} else {
		lines.push(`Verification: unknown${prov.unknownReason ? ` — ${prov.unknownReason}` : ""}`);
	}
	return lines;
}
