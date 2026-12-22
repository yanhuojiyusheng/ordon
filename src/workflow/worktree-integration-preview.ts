/**
 * Zero-side-effect Git integration conflict preview (`git merge-tree --write-tree`) for single
 * and ordered batches of worktrees.
 *
 * Never modifies any working tree, index, or branch ref:
 * - Dirty worktrees are snapshotted via a temporary `GIT_INDEX_FILE` + `git write-tree` +
 *   unreferenced `git commit-tree` (cleaned up immediately on exit).
 * - Individual checks test each worktree against the target base `HEAD` and report exact
 *   overlapping-file counts when a merge succeeds cleanly despite file overlap.
 * - Combined sequential simulation chains `git merge-tree --write-tree` in the caller's exact
 *   order (`wf-1 -> wf-2 -> wf-3`), continuing from the last clean accumulated tree if a middle
 *   item conflicts so the caller sees both the conflicting step and the clean mergeable subset.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizedGitEnv } from "../project/git-env.js";
import { redactCommandSecrets } from "./report.js";
import { PROJECT_PATHS, type WorktreeMergeStrategy, type WorktreeRecord } from "./worktree.js";

const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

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

interface MergeTreeAttempt {
	ok: true;
	clean: boolean;
	treeSha: string;
	conflictingFiles: string[];
}

function runGitMergeTree(
	repoDir: string,
	baseCommit: string,
	branchCommit: string,
): MergeTreeAttempt | { ok: false; error: string } {
	const res = runGit(repoDir, [
		"merge-tree",
		"--write-tree",
		"--name-only",
		"--no-messages",
		"-z",
		baseCommit,
		branchCommit,
	]);
	if (res.error) {
		return { ok: false, error: res.error.message };
	}
	if (res.status === 0) {
		const treeSha = res.stdout.split("\0")[0]?.trim() ?? "";
		if (!treeSha) return { ok: false, error: "git merge-tree returned an empty tree OID" };
		return { ok: true, clean: true, treeSha, conflictingFiles: [] };
	}
	if (res.status === 1) {
		const parts = res.stdout.split("\0");
		const treeSha = parts[0]?.trim() ?? "";
		const conflictingFiles = [...new Set(parts.slice(1).map((s) => s.trim()).filter(Boolean))];
		return { ok: true, clean: false, treeSha, conflictingFiles };
	}
	const detail = res.stderr.trim() || res.stdout.trim() || `git merge-tree exited with status ${String(res.status)}`;
	return { ok: false, error: redactCommandSecrets(detail) };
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
	status: "clean" | "conflict" | "error";
	overlappingFiles: string[];
	conflictingFiles: string[];
	dirty?: boolean;
	error?: string;
}

export interface CombinedIntegrationStep {
	fromLabel: string;
	toId: string;
	status: "clean" | "conflict" | "error";
	overlappingFiles: string[];
	conflictingFiles: string[];
	error?: string;
}

export interface IntegrationPreviewResult {
	ok: boolean;
	baseBranch: string;
	baseHead?: string;
	baseDirty: boolean;
	individual: IndividualIntegrationResult[];
	combined: CombinedIntegrationStep[];
	cleanOrder: string[];
	heldBack: string[];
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
	const baseHead = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const baseBranch = gitTrim(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "HEAD";
	if (!baseHead) {
		const error = `Cannot resolve HEAD commit in target directory ${targetDir}.`;
		return {
			ok: false,
			baseBranch,
			baseDirty: false,
			individual: [],
			combined: [],
			cleanOrder: [],
			heldBack: items.map((i) => i.id),
			error,
			text: `[INTEGRATION PREVIEW]\nERROR: ${error}`,
		};
	}

	const baseStatus = runGit(targetDir, ["status", "--porcelain=v1", "-z", "--", ...PROJECT_PATHS]);
	const baseDirty = baseStatus.status === 0 && baseStatus.stdout.length > 0;

	interface ResolvedSnapshot {
		id: string;
		commit?: string;
		touchedFiles: Set<string>;
		individual: IndividualIntegrationResult;
		firstTreeSha?: string;
	}

	const resolved: ResolvedSnapshot[] = [];

	// Phase 1: individual trial merges against baseHead
	for (const item of items) {
		if (item.error) {
			resolved.push({
				id: item.id,
				touchedFiles: new Set(),
				individual: { id: item.id, status: "error", overlappingFiles: [], conflictingFiles: [], error: item.error },
			});
			continue;
		}
		if (!item.record) {
			resolved.push({
				id: item.id,
				touchedFiles: new Set(),
				individual: {
					id: item.id,
					status: "error",
					overlappingFiles: [],
					conflictingFiles: [],
					error: `worktree not found: ${item.id}`,
				},
			});
			continue;
		}

		const snap = snapshotWorktreeCommit(targetDir, item.record);
		if (!snap.ok) {
			resolved.push({
				id: item.id,
				touchedFiles: new Set(),
				individual: {
					id: item.id,
					status: "error",
					overlappingFiles: [],
					conflictingFiles: [],
					error: snap.error,
				},
			});
			continue;
		}

		const mergeBase = gitTrim(targetDir, ["merge-base", baseHead, snap.commit]);
		const wtFiles = mergeBase ? listChangedFilesBetween(targetDir, mergeBase, snap.commit) : [];
		const baseFiles = mergeBase ? new Set(listChangedFilesBetween(targetDir, mergeBase, baseHead)) : new Set<string>();
		const overlappingFiles = wtFiles.filter((f) => baseFiles.has(f));

		const attempt = runGitMergeTree(targetDir, baseHead, snap.commit);
		if (!attempt.ok) {
			resolved.push({
				id: item.id,
				commit: snap.commit,
				touchedFiles: new Set(wtFiles),
				individual: {
					id: item.id,
					status: "error",
					overlappingFiles,
					conflictingFiles: [],
					dirty: snap.dirty,
					error: attempt.error,
				},
			});
			continue;
		}

		resolved.push({
			id: item.id,
			commit: snap.commit,
			touchedFiles: new Set(wtFiles),
			...(attempt.clean ? { firstTreeSha: attempt.treeSha } : {}),
			individual: {
				id: item.id,
				status: attempt.clean ? "clean" : "conflict",
				overlappingFiles,
				conflictingFiles: attempt.conflictingFiles,
				dirty: snap.dirty,
			},
		});
	}

	const individual = resolved.map((r) => r.individual);
	const combined: CombinedIntegrationStep[] = [];
	const cleanOrder: string[] = [];
	const heldBack: string[] = [];

	// Phase 2: sequential chained integration in exact `items` order
	if (resolved.length === 1) {
		const only = resolved[0]!;
		if (only.individual.status === "clean") cleanOrder.push(only.id);
		else heldBack.push(only.id);
	} else if (resolved.length >= 2) {
		let accCommit = baseHead;
		let lastCleanId: string | undefined;
		const accTouched = new Set<string>();

		const advanceAccumulatedCommit = (treeSha: string, parentCommit: string, tipCommit: string, id: string): string | undefined => {
			const args =
				strategy === "no-ff"
					? ["commit-tree", treeSha, "-p", parentCommit, "-p", tipCommit, "-m", `steward-preview:${id}`]
					: ["commit-tree", treeSha, "-p", parentCommit, "-m", `steward-preview:${id}`];
			return gitTrim(targetDir, args);
		};

		for (let i = 0; i < resolved.length; i += 1) {
			const cur = resolved[i]!;
			if (!cur.commit || cur.individual.status === "error") {
				heldBack.push(cur.id);
				if (i > 0) {
					combined.push({
						fromLabel: lastCleanId ?? baseBranch,
						toId: cur.id,
						status: "error",
						overlappingFiles: [],
						conflictingFiles: [],
						error: cur.individual.error ?? "unavailable",
					});
				}
				continue;
			}

			// First clean anchor onto baseHead: reuse Phase 1's merge-tree result directly without redundant git spawn.
			if (!lastCleanId) {
				if (cur.individual.status === "clean" && cur.firstTreeSha) {
					const nextAcc = advanceAccumulatedCommit(cur.firstTreeSha, baseHead, cur.commit, cur.id);
					if (nextAcc) {
						accCommit = nextAcc;
						lastCleanId = cur.id;
						cleanOrder.push(cur.id);
						for (const f of cur.touchedFiles) accTouched.add(f);
						if (i > 0) {
							combined.push({
								fromLabel: baseBranch,
								toId: cur.id,
								status: "clean",
								overlappingFiles: cur.individual.overlappingFiles,
								conflictingFiles: [],
							});
						}
					} else {
						heldBack.push(cur.id);
						if (i > 0) {
							combined.push({
								fromLabel: baseBranch,
								toId: cur.id,
								status: "error",
								overlappingFiles: [],
								conflictingFiles: [],
								error: "git commit-tree failed while advancing simulated base",
							});
						}
					}
				} else {
					heldBack.push(cur.id);
					if (i > 0) {
						combined.push({
							fromLabel: baseBranch,
							toId: cur.id,
							status: "conflict",
							overlappingFiles: cur.individual.overlappingFiles,
							conflictingFiles: cur.individual.conflictingFiles,
						});
					}
				}
				continue;
			}

			const stepOverlaps = [...cur.touchedFiles].filter((f) => accTouched.has(f));
			const attempt = runGitMergeTree(targetDir, accCommit, cur.commit);
			if (!attempt.ok) {
				heldBack.push(cur.id);
				combined.push({
					fromLabel: lastCleanId,
					toId: cur.id,
					status: "error",
					overlappingFiles: stepOverlaps,
					conflictingFiles: [],
					error: attempt.error,
				});
				continue;
			}
			if (attempt.clean) {
				const nextAcc = advanceAccumulatedCommit(attempt.treeSha, accCommit, cur.commit, cur.id);
				if (!nextAcc) {
					heldBack.push(cur.id);
					combined.push({
						fromLabel: lastCleanId,
						toId: cur.id,
						status: "error",
						overlappingFiles: stepOverlaps,
						conflictingFiles: [],
						error: "git commit-tree failed while advancing simulated base",
					});
					continue;
				}
				combined.push({
					fromLabel: lastCleanId,
					toId: cur.id,
					status: "clean",
					overlappingFiles: stepOverlaps,
					conflictingFiles: [],
				});
				accCommit = nextAcc;
				lastCleanId = cur.id;
				cleanOrder.push(cur.id);
				for (const f of cur.touchedFiles) accTouched.add(f);
			} else {
				heldBack.push(cur.id);
				combined.push({
					fromLabel: lastCleanId,
					toId: cur.id,
					status: "conflict",
					overlappingFiles: stepOverlaps,
					conflictingFiles: attempt.conflictingFiles,
				});
			}
		}
	}

	const hasFatalError = individual.some((r) => r.status === "error") || combined.some((s) => s.status === "error");
	const result: IntegrationPreviewResult = {
		ok: !hasFatalError,
		baseBranch,
		baseHead,
		baseDirty,
		individual,
		combined,
		cleanOrder,
		heldBack,
		text: "",
	};
	result.text = formatIntegrationPreview(result);
	return result;
}

export function formatIntegrationPreview(result: Omit<IntegrationPreviewResult, "text">): string {
	const lines: string[] = [`[INTEGRATION PREVIEW · base: ${result.baseBranch}]`];
	if (result.baseDirty) {
		lines.push("(note: target checkout has uncommitted changes; preview compares against HEAD)");
	}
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
			lines.push(`${padId}  ERROR: ${item.error ?? "unknown error"}`);
		}
	}

	if (result.combined.length > 0) {
		lines.push("", "Combined integration:");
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
				lines.push(`  ${label}  CONFLICT`);
				for (const file of step.conflictingFiles) {
					lines.push(`  ${" ".repeat(stepWidth + 2)}${file}`);
				}
			} else {
				lines.push(`  ${label}  ERROR: ${step.error ?? "unknown error"}`);
			}
		}

		if (result.heldBack.length === 0 && result.cleanOrder.length >= 2) {
			lines.push("", `All ${result.cleanOrder.length} clean in order: ${result.cleanOrder.join(" → ")}`);
		} else if (result.cleanOrder.length > 0 && result.heldBack.length > 0) {
			lines.push("", `Clean subset in order: ${result.cleanOrder.join(" → ")} (hold back: ${result.heldBack.join(", ")})`);
		}
	}

	return lines.join("\n");
}
