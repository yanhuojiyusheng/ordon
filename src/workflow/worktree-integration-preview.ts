/**
 * Single-source-of-truth zero-side-effect Git integration preflight engine (`git merge-tree --write-tree`).
 *
 * Shared by:
 * - `worktree({ action: "show", id / ids, integration: true })` (whole-branch/worktree preview)
 * - `worktree({ action: "show", id: "dept-*", integration: true, strategy: "linear", units?: [...] })` (linear unit preview)
 * - `worktree({ action: "merge", id: "dept-*", strategy: "linear", units?: [...] })` (linear merge preflight)
 * - Department delivery-unit base-cleanliness & dependency-inference probing (`dept-delivery-units.ts`)
 *
 * Unified tri-state semantics (never conflates unverifiable checks with CLEAN):
 * - `clean`    (`CLEAN`)    — verified conflict-free via `git merge-tree --write-tree`
 * - `conflict` (`CONFLICT`) — verified merge/replay conflict (lists conflicting paths)
 * - `unknown`  (`UNKNOWN`)  — verification could not complete (missing ref/worktree, auth error, or git failure)
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizedGitEnv } from "../project/git-env.ts";
import { markManagedTempDir } from "../project/tmp-owner.ts";
import { redactCommandSecrets } from "./report.ts";
import { dirtyProjectFiles, pendingGitState, PROJECT_PATHS } from "./worktree-git-state.ts";
import type { WorktreeMergeStrategy, WorktreeRecord } from "./worktree.ts";

const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

export type IntegrationCheckVerdict = "clean" | "conflict" | "unknown";
export type IntegrationPreviewMode = WorktreeMergeStrategy | "linear";

export type MergeTreeSimulationOutcome =
	| { verdict: "clean"; treeSha: string; conflictingFiles: [] }
	| { verdict: "conflict"; treeSha: string; conflictingFiles: string[] }
	| { verdict: "unknown"; error: string; conflictingFiles: [] };

interface GitRunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

function runGit(cwd: string, args: readonly string[], extraEnv?: Record<string, string>): GitRunResult {
	const env = extraEnv ? { ...sanitizedGitEnv(), ...extraEnv } : sanitizedGitEnv();
	const res = spawnSync("git", args, {
		cwd,
		env,
		encoding: "utf8",
		maxBuffer: GIT_MAX_BUFFER,
		timeout: GIT_TIMEOUT_MS,
	});
	return {
		status: res.status,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		...(res.error ? { error: res.error } : {}),
	};
}

function gitTrim(cwd: string, args: readonly string[], extraEnv?: Record<string, string>): string | undefined {
	const res = runGit(cwd, args, extraEnv);
	if (res.status !== 0) return undefined;
	const out = res.stdout.trim();
	return out || undefined;
}

function parseNulList(stdout: string): string[] {
	return [...new Set(stdout.split("\0").map((s) => s.trim()).filter(Boolean))];
}

function formatVerdictUpper(verdict: IntegrationCheckVerdict): "CLEAN" | "CONFLICT" | "UNKNOWN" {
	if (verdict === "clean") return "CLEAN";
	if (verdict === "conflict") return "CONFLICT";
	return "UNKNOWN";
}

function shortCommitRef(branch: string, head?: string): string {
	return head ? `${branch}@${head.slice(0, 8)}` : branch;
}

/**
 * Single low-level `git merge-tree --write-tree` probe shared by whole-branch previews,
 * linear unit previews, linear merge preflights, and department dependency inference.
 *
 * When `mergeBase` is provided, simulates a three-way cherry-pick/replay of `mergeBase..rightCommit`
 * onto `leftCommit` (`--merge-base <mergeBase>`). Otherwise uses Git's natural merge-base between
 * `leftCommit` and `rightCommit`.
 */
export function simulateGitMergeTree(
	repoDir: string,
	leftCommit: string,
	rightCommit: string,
	mergeBase?: string,
): MergeTreeSimulationOutcome {
	const args = mergeBase
		? [
				"merge-tree",
				"--write-tree",
				`--merge-base=${mergeBase}`,
				"--name-only",
				"--no-messages",
				"-z",
				leftCommit,
				rightCommit,
			]
		: ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", leftCommit, rightCommit];

	const res = runGit(repoDir, args);
	if (res.error) {
		return { verdict: "unknown", error: redactCommandSecrets(res.error.message), conflictingFiles: [] };
	}
	if (res.status === 0) {
		const treeSha = res.stdout.split("\0")[0]?.trim() ?? "";
		if (!treeSha) {
			return { verdict: "unknown", error: "git merge-tree returned an empty tree OID", conflictingFiles: [] };
		}
		return { verdict: "clean", treeSha, conflictingFiles: [] };
	}
	if (res.status === 1) {
		const parts = res.stdout.split("\0");
		const treeSha = parts[0]?.trim() ?? "";
		const conflictingFiles = [...new Set(parts.slice(1).map((s) => s.trim()).filter(Boolean))];
		return { verdict: "conflict", treeSha, conflictingFiles };
	}
	const detail = res.stderr.trim() || res.stdout.trim() || `git merge-tree exited with status ${String(res.status)}`;
	return { verdict: "unknown", error: redactCommandSecrets(detail), conflictingFiles: [] };
}

export interface SequentialSimulationStepInput {
	id: string;
	commit?: string;
	/** Explicit three-way base for cherry-pick/linear replay (`--merge-base`). Omit for whole-branch merge. */
	mergeBase?: string;
	/** Optional pre-computed touched files for overlap reporting. */
	touchedFiles?: readonly string[];
	/** Optional pre-resolved verification error (marks step `unknown` without invoking git). */
	error?: string;
	/** Optional pre-computed first-step result on `baseCommit` (avoids redundant git spawn on the first anchor). */
	precomputedOnBase?: {
		verdict: IntegrationCheckVerdict;
		treeSha?: string;
		overlappingFiles?: readonly string[];
		conflictingFiles?: readonly string[];
		error?: string;
	};
}

export interface SequentialSimulationStepResult {
	fromLabel: string;
	toId: string;
	verdict: IntegrationCheckVerdict;
	overlappingFiles: string[];
	conflictingFiles: string[];
	error?: string;
}

export interface SequentialSimulationResult {
	verdict: IntegrationCheckVerdict;
	steps: SequentialSimulationStepResult[];
	cleanOrder: string[];
	heldBack: string[];
	/** Combined Git tree SHA after the final clean step (present when `verdict === "clean"` and at least one step ran). */
	finalTreeSha?: string;
	/** First non-clean step (when `verdict !== "clean"`). */
	firstFailure?: SequentialSimulationStepResult;
}

/**
 * Shared ordered sequential integration simulator (`git merge-tree --write-tree` + virtual `git commit-tree`).
 *
 * Used identically by:
 * - whole-branch batch preview (`mode: "squash" | "no-ff"`, `continueOnFailure: true`, `includeFirstStep: false`)
 * - department linear unit preview (`mode: "linear"`, `continueOnFailure: false`, `includeFirstStep: true`)
 * - actual `strategy: "linear"` merge preflight (`mode: "linear"`, `continueOnFailure: false`, `includeFirstStep: true`)
 */
export function simulateCommitSequence(options: {
	targetDir: string;
	baseCommit: string;
	baseLabel: string;
	steps: readonly SequentialSimulationStepInput[];
	mode: IntegrationPreviewMode;
	continueOnFailure?: boolean;
	includeFirstStep?: boolean;
}): SequentialSimulationResult {
	const { targetDir, baseCommit, baseLabel, steps, mode } = options;
	const continueOnFailure = options.continueOnFailure === true;
	const includeFirstStep = options.includeFirstStep !== false;

	const results: SequentialSimulationStepResult[] = [];
	const cleanOrder: string[] = [];
	const heldBack: string[] = [];
	let firstFailure: SequentialSimulationStepResult | undefined;

	let accCommit = baseCommit;
	let lastCleanTreeSha: string | undefined;
	let lastCleanLabel = baseLabel;
	let hasAppliedAny = false;
	const accTouched = new Set<string>();

	const advanceAccumulatedCommit = (treeSha: string, parentCommit: string, tipCommit: string, id: string): string | undefined => {
		const args =
			mode === "no-ff"
				? ["commit-tree", treeSha, "-p", parentCommit, "-p", tipCommit, "-m", `steward-preview:${id}`]
				: ["commit-tree", treeSha, "-p", parentCommit, "-m", `steward-preview:${id}`];
		return gitTrim(targetDir, args);
	};

	const recordStep = (stepRes: SequentialSimulationStepResult, index: number): void => {
		if (includeFirstStep || index > 0) results.push(stepRes);
		if (stepRes.verdict !== "clean" && !firstFailure) firstFailure = stepRes;
	};

	for (let i = 0; i < steps.length; i += 1) {
		const cur = steps[i]!;
		const touched = cur.touchedFiles ?? [];
		const stepOverlaps = hasAppliedAny
			? touched.filter((f) => accTouched.has(f))
			: [...(cur.precomputedOnBase?.overlappingFiles ?? [])];

		if (cur.error || !cur.commit) {
			const stepRes: SequentialSimulationStepResult = {
				fromLabel: lastCleanLabel,
				toId: cur.id,
				verdict: "unknown",
				overlappingFiles: [],
				conflictingFiles: [],
				error: cur.error ?? "missing commit for simulation",
			};
			heldBack.push(cur.id);
			recordStep(stepRes, i);
			if (!continueOnFailure) {
				for (let j = i + 1; j < steps.length; j += 1) heldBack.push(steps[j]!.id);
				break;
			}
			continue;
		}

		let outcome: MergeTreeSimulationOutcome;
		if (!hasAppliedAny && cur.precomputedOnBase) {
			if (cur.precomputedOnBase.verdict === "clean" && cur.precomputedOnBase.treeSha) {
				outcome = { verdict: "clean", treeSha: cur.precomputedOnBase.treeSha, conflictingFiles: [] };
			} else if (cur.precomputedOnBase.verdict === "conflict") {
				outcome = {
					verdict: "conflict",
					treeSha: cur.precomputedOnBase.treeSha ?? "",
					conflictingFiles: [...(cur.precomputedOnBase.conflictingFiles ?? [])],
				};
			} else {
				outcome = {
					verdict: "unknown",
					error: cur.precomputedOnBase.error ?? "verification could not complete",
					conflictingFiles: [],
				};
			}
		} else {
			outcome = simulateGitMergeTree(targetDir, accCommit, cur.commit, cur.mergeBase);
		}

		if (outcome.verdict === "unknown") {
			const stepRes: SequentialSimulationStepResult = {
				fromLabel: lastCleanLabel,
				toId: cur.id,
				verdict: "unknown",
				overlappingFiles: stepOverlaps,
				conflictingFiles: [],
				error: outcome.error,
			};
			heldBack.push(cur.id);
			recordStep(stepRes, i);
			if (!continueOnFailure) {
				for (let j = i + 1; j < steps.length; j += 1) heldBack.push(steps[j]!.id);
				break;
			}
			continue;
		}

		if (outcome.verdict === "conflict") {
			const stepRes: SequentialSimulationStepResult = {
				fromLabel: lastCleanLabel,
				toId: cur.id,
				verdict: "conflict",
				overlappingFiles: stepOverlaps,
				conflictingFiles: outcome.conflictingFiles,
			};
			heldBack.push(cur.id);
			recordStep(stepRes, i);
			if (!continueOnFailure) {
				for (let j = i + 1; j < steps.length; j += 1) heldBack.push(steps[j]!.id);
				break;
			}
			continue;
		}

		// Clean step! Only need virtual commit-tree if another step follows.
		if (i < steps.length - 1) {
			const nextAcc = advanceAccumulatedCommit(outcome.treeSha, accCommit, cur.commit, cur.id);
			if (!nextAcc) {
				const stepRes: SequentialSimulationStepResult = {
					fromLabel: lastCleanLabel,
					toId: cur.id,
					verdict: "unknown",
					overlappingFiles: stepOverlaps,
					conflictingFiles: [],
					error: "git commit-tree failed while advancing simulated base",
				};
				heldBack.push(cur.id);
				recordStep(stepRes, i);
				if (!continueOnFailure) {
					for (let j = i + 1; j < steps.length; j += 1) heldBack.push(steps[j]!.id);
					break;
				}
				continue;
			}
			accCommit = nextAcc;
		}

		lastCleanTreeSha = outcome.treeSha;
		const stepRes: SequentialSimulationStepResult = {
			fromLabel: lastCleanLabel,
			toId: cur.id,
			verdict: "clean",
			overlappingFiles: stepOverlaps,
			conflictingFiles: [],
		};
		recordStep(stepRes, i);
		cleanOrder.push(cur.id);
		lastCleanLabel = cur.id;
		hasAppliedAny = true;
		for (const f of touched) accTouched.add(f);
	}

	let overall: IntegrationCheckVerdict = "clean";
	if (results.some((s) => s.verdict === "unknown") || firstFailure?.verdict === "unknown") {
		overall = "unknown";
	} else if (results.some((s) => s.verdict === "conflict") || firstFailure?.verdict === "conflict") {
		overall = "conflict";
	}

	return {
		verdict: overall,
		steps: results,
		cleanOrder,
		heldBack,
		...(overall === "clean" && lastCleanTreeSha ? { finalTreeSha: lastCleanTreeSha } : {}),
		...(firstFailure ? { firstFailure } : {}),
	};
}

/**
 * Resolve a commit SHA representing the live state of `record` (committed history plus any
 * uncommitted tracked/untracked edits in `record.path`), without mutating `record.path` or any ref.
 */
function snapshotWorktreeCommit(
	targetDir: string,
	record: WorktreeRecord,
): { ok: true; commit: string; dirty: boolean } | { ok: false; error: string } {
	if (existsSync(record.path)) {
		const head = gitTrim(record.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
		if (!head) {
			return { ok: false, error: `cannot resolve HEAD commit in worktree ${record.path}` };
		}
		const statusRes = runGit(record.path, ["status", "--porcelain=v1", "-uall", "-z", "--", ...PROJECT_PATHS]);
		if (statusRes.status !== 0) {
			return { ok: false, error: statusRes.stderr.trim() || "git status failed in worktree" };
		}
		if (statusRes.stdout.length === 0) {
			return { ok: true, commit: head, dirty: false };
		}
		// Build a virtual tree from a temporary index file so the real worktree index stays untouched.
		const tmpDir = mkdtempSync(join(tmpdir(), "steward-preview-idx-"));
		// Stamp the ownership marker right after creation so a crash/SIGKILL leftover is reclaimable by
		// `sweepStaleTempDirs` once idle; an unmarked same-prefix directory is never swept. Best-effort:
		// a marker failure must not break the snapshot (the unmarked leftover is kept, never mis-deleted).
		try {
			markManagedTempDir(tmpDir);
		} catch {
			// Only automatic reclaim is forfeited.
		}
		const tmpIndex = join(tmpDir, "index");
		try {
			const readTree = runGit(record.path, ["read-tree", head], { GIT_INDEX_FILE: tmpIndex });
			if (readTree.status !== 0) {
				return { ok: false, error: readTree.stderr.trim() || "git read-tree failed" };
			}
			const addAll = runGit(record.path, ["add", "-A", "--", ...PROJECT_PATHS], { GIT_INDEX_FILE: tmpIndex });
			if (addAll.status !== 0) {
				return { ok: false, error: addAll.stderr.trim() || "git add -A failed on temp index" };
			}
			const treeSha = gitTrim(record.path, ["write-tree"], { GIT_INDEX_FILE: tmpIndex });
			if (!treeSha) {
				return { ok: false, error: "git write-tree failed on temp index" };
			}
			const virtualCommit = gitTrim(record.path, [
				"commit-tree",
				treeSha,
				"-p",
				head,
				"-m",
				`steward-preview-snapshot:${record.taskId}`,
			]);
			if (!virtualCommit) {
				return { ok: false, error: "git commit-tree failed for dirty worktree snapshot" };
			}
			return { ok: true, commit: virtualCommit, dirty: true };
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	if (record.branch) {
		const branchCommit = gitTrim(targetDir, ["rev-parse", "--verify", `${record.branch}^{commit}`]);
		if (branchCommit) return { ok: true, commit: branchCommit, dirty: false };
	}
	return { ok: false, error: `worktree checkout missing at ${record.path}` };
}

function listChangedFilesBetween(repoDir: string, fromCommit: string, toCommit: string): string[] {
	if (fromCommit === toCommit) return [];
	const res = runGit(repoDir, ["diff", "--name-only", "-z", fromCommit, toCommit]);
	if (res.status !== 0) return [];
	return parseNulList(res.stdout);
}

export interface IntegrationPreviewItemInput {
	id: string;
	record?: WorktreeRecord;
	/** Optional pre-resolved refusal/missing reason (e.g. authorization error or missing worktree). */
	error?: string;
}

export interface IndividualIntegrationResult {
	id: string;
	status: IntegrationCheckVerdict;
	overlappingFiles: string[];
	conflictingFiles: string[];
	dirty?: boolean;
	error?: string;
}

export interface CombinedIntegrationStep {
	fromLabel: string;
	toId: string;
	status: IntegrationCheckVerdict;
	overlappingFiles: string[];
	conflictingFiles: string[];
	error?: string;
	/** Optional dependency hint when a linear unit conflicts because a prerequisite unit was omitted/ordered later. */
	dependencyHint?: string;
}

export interface IntegrationCheckoutPrecondition {
	status: "clean" | "blocked" | "unknown";
	pendingGitKind?: string;
	uncommittedFiles?: number;
	unreadable?: boolean;
	summary: string;
}

/**
 * Inspect whether a Git checkout meets the execution preconditions for landing a merge/linear replay
 * (no unfinished Git operation, working tree status readable, and zero uncommitted project files).
 * Strictly read-only, independent of patch-compatibility simulation (`Result: CLEAN | CONFLICT | UNKNOWN`).
 */
export function inspectIntegrationCheckoutPrecondition(dir: string): IntegrationCheckoutPrecondition {
	const pending = pendingGitState(dir);
	const dirty = dirtyProjectFiles(dir);
	const uncommittedCount = dirty.ok ? dirty.files.length + dirty.more : undefined;
	const parts: string[] = [];
	if (pending) parts.push(`pending ${pending.kind}`);
	if (!dirty.ok) parts.push("working tree status unreadable");
	else if (uncommittedCount && uncommittedCount > 0) {
		parts.push(`${uncommittedCount} uncommitted ${uncommittedCount === 1 ? "file" : "files"}`);
	}
	if (parts.length === 0) {
		return { status: "clean", summary: "clean" };
	}
	const status: IntegrationCheckoutPrecondition["status"] =
		!dirty.ok && !pending && !uncommittedCount ? "unknown" : "blocked";
	return {
		status,
		...(pending ? { pendingGitKind: pending.kind } : {}),
		...(uncommittedCount && uncommittedCount > 0 ? { uncommittedFiles: uncommittedCount } : {}),
		...(!dirty.ok ? { unreadable: true } : {}),
		summary: parts.join("; "),
	};
}

export interface IntegrationPreviewResult {
	/** `true` when verification completed (CLEAN or CONFLICT); `false` when any check ended in UNKNOWN. */
	ok: boolean;
	/** Unified tri-state outcome across all simulated items/steps: `clean` | `conflict` | `unknown`. */
	verdict: IntegrationCheckVerdict;
	/** Simulation mode (`squash` / `no-ff` whole-branch merge, or `linear` unit replay). */
	mode: IntegrationPreviewMode;
	/** Subject label when previewing linear units of a single department branch (e.g. `dept-runtime`). */
	subjectId?: string;
	baseBranch: string;
	baseHead?: string;
	baseDirty: boolean;
	/** Target checkout execution precondition (pending rebase/merge, uncommitted files, unreadable status, or clean). */
	targetPrecondition?: IntegrationCheckoutPrecondition;
	/** Optional source department worktree precondition for `linear` previews. */
	sourcePrecondition?: IntegrationCheckoutPrecondition;
	/** Exact sequence of target worktree IDs or linear unit IDs simulated. */
	sequence: string[];
	individual: IndividualIntegrationResult[];
	combined: CombinedIntegrationStep[];
	cleanOrder: string[];
	heldBack: string[];
	/** Combined Git tree SHA when `verdict === "clean"` and at least one input was simulated (used by `worktree snapshot`). */
	finalTreeSha?: string;
	/** Exact resolved input commits used during simulation (`id` + snapshot commit SHA). */
	resolvedInputs?: Array<{ id: string; commit: string }>;
	error?: string;
	text: string;
}

export function previewWorktreeIntegration(options: {
	targetDir: string;
	items: readonly IntegrationPreviewItemInput[];
	strategy?: WorktreeMergeStrategy;
}): IntegrationPreviewResult {
	const { targetDir, items } = options;
	const strategy: WorktreeMergeStrategy = options.strategy ?? "squash";
	const sequence = items.map((i) => i.id);
	const baseHead = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const baseBranch = gitTrim(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "HEAD";
	if (!baseHead) {
		const error = `Cannot resolve HEAD commit in target directory ${targetDir}.`;
		const failed: Omit<IntegrationPreviewResult, "text"> = {
			ok: false,
			verdict: "unknown",
			mode: strategy,
			baseBranch,
			baseDirty: false,
			sequence,
			individual: [],
			combined: [],
			cleanOrder: [],
			heldBack: [...sequence],
			error,
		};
		return {
			...failed,
			text: [
				"[INTEGRATION PREVIEW]",
				`Preview: branch (${strategy})`,
				`Base: ${baseBranch}`,
				...(sequence.length > 0 ? [`Targets: ${sequence.join(" → ")}`] : []),
				"Result: UNKNOWN",
				`UNKNOWN: ${error}`,
			].join("\n"),
		};
	}

	const targetPrecondition = inspectIntegrationCheckoutPrecondition(targetDir);
	const baseDirty = (targetPrecondition.uncommittedFiles ?? 0) > 0;

	const individual: IndividualIntegrationResult[] = [];
	const seqInputs: SequentialSimulationStepInput[] = [];

	// Phase 1: individual trial merges against baseHead
	for (const item of items) {
		if (item.error) {
			individual.push({ id: item.id, status: "unknown", overlappingFiles: [], conflictingFiles: [], error: item.error });
			seqInputs.push({ id: item.id, error: item.error });
			continue;
		}
		if (!item.record) {
			const error = `worktree not found: ${item.id}`;
			individual.push({ id: item.id, status: "unknown", overlappingFiles: [], conflictingFiles: [], error });
			seqInputs.push({ id: item.id, error });
			continue;
		}

		const snap = snapshotWorktreeCommit(targetDir, item.record);
		if (!snap.ok) {
			individual.push({ id: item.id, status: "unknown", overlappingFiles: [], conflictingFiles: [], error: snap.error });
			seqInputs.push({ id: item.id, error: snap.error });
			continue;
		}

		const mergeBase = gitTrim(targetDir, ["merge-base", baseHead, snap.commit]);
		const wtFiles = mergeBase ? listChangedFilesBetween(targetDir, mergeBase, snap.commit) : [];
		const baseFiles = mergeBase ? new Set(listChangedFilesBetween(targetDir, mergeBase, baseHead)) : new Set<string>();
		const overlappingFiles = wtFiles.filter((f) => baseFiles.has(f));

		const attempt = simulateGitMergeTree(targetDir, baseHead, snap.commit);
		if (attempt.verdict === "unknown") {
			individual.push({
				id: item.id,
				status: "unknown",
				overlappingFiles,
				conflictingFiles: [],
				dirty: snap.dirty,
				error: attempt.error,
			});
			seqInputs.push({
				id: item.id,
				commit: snap.commit,
				touchedFiles: wtFiles,
				precomputedOnBase: { verdict: "unknown", overlappingFiles, error: attempt.error },
			});
			continue;
		}

		individual.push({
			id: item.id,
			status: attempt.verdict,
			overlappingFiles,
			conflictingFiles: attempt.conflictingFiles,
			dirty: snap.dirty,
		});
		seqInputs.push({
			id: item.id,
			commit: snap.commit,
			touchedFiles: wtFiles,
			precomputedOnBase: {
				verdict: attempt.verdict,
				treeSha: attempt.treeSha,
				overlappingFiles,
				conflictingFiles: attempt.conflictingFiles,
			},
		});
	}

	// Phase 2: sequential chained integration using the shared simulator
	let combined: CombinedIntegrationStep[] = [];
	let cleanOrder: string[] = [];
	let heldBack: string[] = [];
	let finalTreeSha: string | undefined;

	if (seqInputs.length === 1) {
		const only = individual[0]!;
		if (only.status === "clean") {
			cleanOrder = [only.id];
			finalTreeSha = seqInputs[0]!.precomputedOnBase?.treeSha;
		} else {
			heldBack = [only.id];
		}
	} else if (seqInputs.length >= 2) {
		const sim = simulateCommitSequence({
			targetDir,
			baseCommit: baseHead,
			baseLabel: baseBranch,
			steps: seqInputs,
			mode: strategy,
			continueOnFailure: true,
			includeFirstStep: false,
		});
		combined = sim.steps.map((s) => ({
			fromLabel: s.fromLabel,
			toId: s.toId,
			status: s.verdict,
			overlappingFiles: s.overlappingFiles,
			conflictingFiles: s.conflictingFiles,
			...(s.error ? { error: s.error } : {}),
		}));
		cleanOrder = sim.cleanOrder;
		heldBack = sim.heldBack;
		finalTreeSha = sim.finalTreeSha;
	}

	let verdict: IntegrationCheckVerdict = "clean";
	if (individual.some((r) => r.status === "unknown") || combined.some((s) => s.status === "unknown")) {
		verdict = "unknown";
	} else if (individual.some((r) => r.status === "conflict") || combined.some((s) => s.status === "conflict")) {
		verdict = "conflict";
	}

	const resolvedInputs = seqInputs
		.filter((s): s is SequentialSimulationStepInput & { commit: string } => typeof s.commit === "string" && s.commit.length > 0)
		.map((s) => ({ id: s.id, commit: s.commit }));

	const result: IntegrationPreviewResult = {
		ok: verdict !== "unknown",
		verdict,
		mode: strategy,
		baseBranch,
		baseHead,
		baseDirty,
		targetPrecondition,
		sequence,
		individual,
		combined,
		cleanOrder,
		heldBack,
		...(verdict === "clean" && finalTreeSha ? { finalTreeSha } : {}),
		...(resolvedInputs.length > 0 ? { resolvedInputs } : {}),
		text: "",
	};
	result.text = formatIntegrationPreview(result);
	return result;
}

export function formatIntegrationPreview(result: Omit<IntegrationPreviewResult, "text">): string {
	const baseRef = shortCommitRef(result.baseBranch, result.baseHead);
	const isLinear = result.mode === "linear";
	const previewLabel = isLinear
		? `linear${result.subjectId ? ` (${result.subjectId})` : ""}`
		: `branch (${result.mode})`;
	const seqHeader = isLinear ? "Units" : "Targets";

	const lines: string[] = [
		"[INTEGRATION PREVIEW]",
		`Preview: ${previewLabel}`,
		`Base: ${baseRef}`,
		...(result.sequence.length > 0 ? [`${seqHeader}: ${result.sequence.join(" → ")}`] : []),
		`Result: ${formatVerdictUpper(result.verdict)}`,
	];
	if (result.targetPrecondition) {
		lines.push(
			result.targetPrecondition.status === "clean"
				? "Target: clean"
				: `Target: ${result.targetPrecondition.summary} (merge precondition not met; preview compares against HEAD)`,
		);
	} else if (result.baseDirty) {
		lines.push("Target: uncommitted changes (merge precondition not met; preview compares against HEAD)");
	}
	if (result.sourcePrecondition && result.sourcePrecondition.status !== "clean") {
		lines.push(
			`Source (${result.subjectId ?? "dept"}): ${result.sourcePrecondition.summary} (linear merge requires a clean department working tree)`,
		);
	}
	if (result.error && result.individual.length === 0 && result.combined.length === 0) {
		lines.push("", `UNKNOWN: ${result.error}`);
		return lines.join("\n");
	}

	if (result.individual.length > 0) {
		lines.push("");
		const idWidth = Math.max(8, ...result.individual.map((r) => r.id.length));
		for (const item of result.individual) {
			const padId = item.id.padEnd(idWidth);
			if (item.status === "clean") {
				const overlapNote =
					item.overlappingFiles.length > 0
						? ` (${item.overlappingFiles.length} overlapping ${item.overlappingFiles.length === 1 ? "file" : "files"})`
						: "";
				lines.push(`${padId}  CLEAN${overlapNote}`);
			} else if (item.status === "conflict") {
				lines.push(`${padId}  CONFLICT`);
				for (const file of item.conflictingFiles) {
					lines.push(`${" ".repeat(idWidth + 2)}${file}`);
				}
			} else {
				lines.push(`${padId}  UNKNOWN: ${item.error ?? "verification could not complete"}`);
			}
		}
	}

	if (result.combined.length > 0) {
		lines.push("", isLinear ? "Linear replay simulation:" : "Combined integration:");
		const stepLabels = result.combined.map((s) => `${s.fromLabel} → ${s.toId}`);
		const stepWidth = Math.max(16, ...stepLabels.map((l) => l.length));
		for (let i = 0; i < result.combined.length; i += 1) {
			const step = result.combined[i]!;
			const label = stepLabels[i]!.padEnd(stepWidth);
			if (step.status === "clean") {
				const overlapNote =
					step.overlappingFiles.length > 0
						? ` (${step.overlappingFiles.length} overlapping ${step.overlappingFiles.length === 1 ? "file" : "files"})`
						: "";
				lines.push(`  ${label}  CLEAN${overlapNote}`);
			} else if (step.status === "conflict") {
				const depNote = step.dependencyHint ? ` (${step.dependencyHint})` : "";
				lines.push(`  ${label}  CONFLICT${depNote}`);
				for (const file of step.conflictingFiles) {
					lines.push(`  ${" ".repeat(stepWidth + 2)}${file}`);
				}
			} else {
				lines.push(`  ${label}  UNKNOWN: ${step.error ?? "verification could not complete"}`);
			}
		}

		if (!isLinear) {
			if (result.heldBack.length === 0 && result.cleanOrder.length >= 2) {
				lines.push("", `All ${result.cleanOrder.length} clean in order: ${result.cleanOrder.join(" → ")}`);
			} else if (result.cleanOrder.length > 0 && result.heldBack.length > 0) {
				lines.push("", `Clean subset in order: ${result.cleanOrder.join(" → ")} (hold back: ${result.heldBack.join(", ")})`);
			}
		}
	}

	return lines.join("\n");
}
