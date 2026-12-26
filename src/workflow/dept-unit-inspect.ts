/**
 * Read-only, strip-types-safe department delivery-unit inspection & provenance-tagged formatting.
 *
 * Shared by both Host (`dept-delivery-units.ts`, `graph-query.ts`) and Rack disk queries
 * (`src/rack/member-tasks.ts`) so both sides compute identical `readyUnits`, `unknownUnits`,
 * and workflow/patch `dependencies` with canonical `PROJECT_PATHS` exclusions.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { sanitizedGitEnv } from "../project/git-env.ts";
import type { GraphWorkflowHistoryRecord } from "./graph-model.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import { dirtyProjectFiles, pendingGitState, PROJECT_PATHS } from "./worktree-git-state.ts";
import type { WorktreeRecord } from "./worktree.ts";
import { simulateGitMergeTree, type IntegrationCheckVerdict } from "./worktree-integration-preview.ts";

const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
/** Upper bound for the base-side landed-evidence scans (fork point..baseHead; never an unbounded full-history walk). */
const BASE_LANDED_SCAN_LIMIT = 200;
export const STEWARD_UNIT_TRAILER = "Steward-Unit";
const STEWARD_UNIT_LINE_RE = /^Steward-Unit:\s*(\S+)\s*$/gim;
const WF_ID_RE = /\b(wf-[0-9a-f]{6,})\b/i;

export interface UnitGitResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

export function runGit(cwd: string, args: readonly string[], input?: string): UnitGitResult {
	try {
		const res = spawnSync("git", args, {
			cwd,
			env: sanitizedGitEnv(),
			encoding: "utf8",
			maxBuffer: GIT_MAX_BUFFER,
			timeout: GIT_TIMEOUT_MS,
			...(input !== undefined ? { input } : {}),
		});
		return {
			status: res.status,
			stdout: res.stdout ?? "",
			stderr: res.stderr ?? "",
			...(res.error ? { error: res.error } : {}),
		};
	} catch (error) {
		return {
			status: null,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
			...(error instanceof Error ? { error } : {}),
		};
	}
}

export function gitTrim(cwd: string, args: readonly string[]): string | undefined {
	const res = runGit(cwd, args);
	if (res.status !== 0) return undefined;
	const out = res.stdout.trim();
	return out || undefined;
}

export function extractUnitTrailers(text: string): string[] {
	const ids: string[] = [];
	STEWARD_UNIT_LINE_RE.lastIndex = 0;
	let match = STEWARD_UNIT_LINE_RE.exec(text);
	while (match) {
		const id = match[1]?.trim();
		if (id) ids.push(id);
		match = STEWARD_UNIT_LINE_RE.exec(text);
	}
	return ids;
}

function computePatchId(cwd: string, diffText: string): string | undefined {
	if (!diffText.trim()) return undefined;
	const res = runGit(cwd, ["patch-id", "--stable"], diffText);
	if (res.status !== 0) return undefined;
	const firstToken = res.stdout.trim().split(/\s+/)[0]?.trim();
	return firstToken || undefined;
}

/**
 * Patch-id → most recent occurrence index (smaller = newer, since `git log --patch` emits newest first and
 * `git patch-id --stable` preserves that order) among the bounded `scanFrom..baseHead` first-parent commits.
 */
function collectBaseLandedPatchRecency(cwd: string, scanFrom: string, baseHead: string): Map<string, number> {
	const out = new Map<string, number>();
	if (scanFrom === baseHead) return out;
	const logRes = runGit(cwd, [
		"log",
		"--patch",
		"--first-parent",
		"--format=commit %H",
		"-n",
		String(BASE_LANDED_SCAN_LIMIT),
		`${scanFrom}..${baseHead}`,
		"--",
		...PROJECT_PATHS,
	]);
	if (logRes.status !== 0 || !logRes.stdout.trim()) return out;
	const pidRes = runGit(cwd, ["patch-id", "--stable"], logRes.stdout);
	if (pidRes.status !== 0) return out;
	let index = -1;
	for (const line of pidRes.stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		index += 1;
		const pid = trimmed.split(/\s+/)[0]?.trim();
		// Keep only the first (newest) occurrence of each patch-id.
		if (pid && !out.has(pid)) out.set(pid, index);
	}
	return out;
}

export function parseNumstatZ(stdout: string): { files: number; added: number; deleted: number; touchedFiles: string[] } {
	const tokens = stdout.split("\0");
	let files = 0;
	let added = 0;
	let deleted = 0;
	const touchedFiles: string[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const entry = tokens[i];
		if (!entry) continue;
		const parts = entry.split("\t");
		if (parts.length < 3) continue;
		const a = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10);
		const d = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10);
		if (Number.isFinite(a)) added += a;
		if (Number.isFinite(d)) deleted += d;
		files += 1;
		// With `-z`, rename entries have an empty 3rd tab field followed by `oldPath\0newPath\0`.
		let filePath = parts.slice(2).join("\t");
		if (!filePath && i + 2 < tokens.length) {
			const oldPath = tokens[i + 1] ?? "";
			const newPath = tokens[i + 2] ?? "";
			i += 2;
			filePath = newPath || oldPath;
		}
		if (filePath) touchedFiles.push(filePath);
	}
	return { files, added, deleted, touchedFiles: [...new Set(touchedFiles)] };
}

function stripDefaultStewardSubject(subject: string): string {
	const cleaned = subject.trim();
	const m = /^steward(?:\([^)]+\))?:\s*(?:merge\s+)?(.*)$/i.exec(cleaned);
	return (m?.[1]?.trim() || cleaned).trim();
}

export interface DepartmentDeliveryUnit {
	/** Stable identifier (`wf-*` when tagged/merged from a workflow, otherwise short commit SHA). */
	unitId: string;
	wfId?: string;
	sha: string;
	shortSha: string;
	parent1: string;
	isMergeCommit: boolean;
	subject: string;
	body: string;
	title: string;
	contributors: string[];
	files: number;
	added: number;
	deleted: number;
	touchedFiles: string[];
	landed: boolean;
	/** Unified tri-state base verification outcome (`clean` | `conflict` | `unknown`). */
	baseCheckStatus: IntegrationCheckVerdict;
	/** Reason when `baseCheckStatus === "unknown"` (verification could not complete). */
	baseCheckError?: string;
	/** Convenience mirror of `baseCheckStatus === "clean"`. */
	cleanOnBase: boolean;
	/** Earlier ready unit IDs that must precede this unit (explicit workflow edge or patch applicability). */
	requires: string[];
	/** Files conflicting against `baseHead` even after applying prerequisite units. */
	conflictsWithBase: string[];
}

export interface DepartmentDependencyEdge {
	from: string;
	to: string;
	reason: "workflow" | "patch";
	/** `"observed"` for authored workflow topology edges; `"derived"` for git merge-tree patch-conflict probes. */
	provenance: "observed" | "derived";
}

export interface DepartmentDeliveryReport {
	ok: boolean;
	department: string;
	deptWorktreeId: string;
	deptBranch: string;
	baseBranch: string;
	baseHead?: string;
	deptHead?: string;
	readyUnits: DepartmentDeliveryUnit[];
	landedUnits: DepartmentDeliveryUnit[];
	dependencies: DepartmentDependencyEdge[];
	independentUnits: string[];
	/** Ready units whose base/dependency probe could not complete (`baseCheckStatus === "unknown"`). */
	unknownUnits?: string[];
	/** Present when the department worktree directory has uncommitted changes or an unfinished Git operation. */
	dirtyWorkingTree?: {
		pendingGitKind?: string;
		files: string[];
		more: number;
		unreadable?: boolean;
	};
	error?: string;
}

/**
 * Whether `sha` (with its `parents`) is a clean base-sync merge commit: a sync-style merge (at least one non-first
 * parent is an ancestor of the target baseline `baseHead`) whose tree equals that base-side parent's tree verbatim or
 * the parents' automatic `git merge-tree --write-tree` result. Such a merge resolved no conflicts and delivered no
 * department content of its own, so it is never a delivery unit (neither ready nor an uncovered unmerged commit).
 * A conflict-resolving sync (tree != automatic merge tree) stays a real unit, and any failed probe conservatively
 * returns `false` so the commit is kept. Shared by department unit inspection and worktree delivery-state coverage
 * (`src/workflow/worktree/inspect.ts`) so both judge sync merges identically.
 */
export function isCleanSyncMergeCommit(
	targetDir: string,
	sha: string,
	parents: readonly string[],
	baseHead: string,
): boolean {
	if (parents.length < 2) return false;
	const baseSideParents = parents
		.slice(1)
		.filter((p) => runGit(targetDir, ["merge-base", "--is-ancestor", p, baseHead]).status === 0);
	if (baseSideParents.length === 0) return false;
	const syncTree = gitTrim(targetDir, ["rev-parse", "--verify", `${sha}^{tree}`]);
	if (!syncTree) return false;
	const parent1 = parents[0]!;
	for (const baseParent of baseSideParents) {
		const baseParentTree = gitTrim(targetDir, ["rev-parse", "--verify", `${baseParent}^{tree}`]);
		if (baseParentTree && syncTree === baseParentTree) return true;
		const autoMerge = simulateGitMergeTree(targetDir, parent1, baseParent);
		if (autoMerge.verdict === "clean" && autoMerge.treeSha === syncTree) return true;
	}
	return false;
}

export function inspectDepartmentDeliveryUnits(options: {
	targetDir: string;
	deptRecord: Pick<WorktreeRecord, "taskId" | "path" | "branch" | "landings">;
	departmentName: string;
	wfHistory?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
}): DepartmentDeliveryReport {
	const { targetDir, deptRecord, departmentName, wfHistory } = options;
	const baseBranch = gitTrim(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "HEAD";
	const baseHead = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const deptRef = deptRecord.branch ? `refs/heads/${deptRecord.branch}` : undefined;
	const deptHead =
		(deptRef ? gitTrim(targetDir, ["rev-parse", "--verify", `${deptRef}^{commit}`]) : undefined) ??
		(existsSync(deptRecord.path) ? gitTrim(deptRecord.path, ["rev-parse", "--verify", "HEAD^{commit}"]) : undefined);

	if (!baseHead || !deptHead) {
		return {
			ok: false,
			department: departmentName,
			deptWorktreeId: deptRecord.taskId,
			deptBranch: deptRecord.branch,
			baseBranch,
			readyUnits: [],
			landedUnits: [],
			dependencies: [],
			independentUnits: [],
			error: !baseHead
				? `cannot resolve HEAD in ${targetDir}`
				: `cannot resolve department branch ${deptRecord.branch}`,
		};
	}

	const landedUnitIds = new Set<string>();
	const verifiedLandedSourceCommits = new Set<string>();
	const verifiedBranchLandingCommits: string[] = [];
	if (Array.isArray(deptRecord.landings) && deptRecord.landings.length > 0) {
		const ancestorCache = new Map<string, boolean>();
		for (const landing of deptRecord.landings) {
			if (!landing?.targetCommit || !landing.sourceCommit) continue;
			let stillOnBase = ancestorCache.get(landing.targetCommit);
			if (stillOnBase === undefined) {
				stillOnBase = runGit(targetDir, ["merge-base", "--is-ancestor", landing.targetCommit, baseHead]).status === 0;
				ancestorCache.set(landing.targetCommit, stillOnBase);
			}
			if (!stillOnBase) continue;
			verifiedLandedSourceCommits.add(landing.sourceCommit);
			if (landing.unitId && landing.scope !== "branch") {
				landedUnitIds.add(landing.unitId);
			}
			if (landing.scope === "branch") {
				verifiedBranchLandingCommits.push(landing.sourceCommit);
			}
		}
	}
	// Landed-evidence scan range: from the department first-parent fork point (the first candidate commit's parent1 on
	// `baseHead..deptHead`) up to baseHead, bounded to the most recent 200 base commits in that range. Using the fork point
	// instead of `mergeBase(baseHead, deptHead)` keeps already-landed recognition working after a department sync (where
	// that merge base collapses to baseHead and the range would be empty), while staying narrow enough that patches
	// added and then reverted on base before the fork point are never mistaken for landed department units.
	// Trailer evidence scans all reachable commits in the range (no `--first-parent`), so a unit landed via a
	// `--no-ff` merged parent branch is still recognized; the patch-id scan keeps its `--first-parent` baseline.
	// With no department first-parent commit in range, fall back to the existing merge-base logic.
	let baseScanFrom: string | undefined;
	const deptFirstParent = runGit(targetDir, ["rev-list", "--first-parent", `${baseHead}..${deptHead}`]);
	if (deptFirstParent.status === 0 && deptFirstParent.stdout.trim()) {
		const ordered = deptFirstParent.stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
		const earliest = ordered[ordered.length - 1];
		if (earliest) baseScanFrom = gitTrim(targetDir, ["rev-parse", "--verify", `${earliest}^1`]);
	} else {
		const mergeBase = gitTrim(targetDir, ["merge-base", baseHead, deptHead]);
		if (mergeBase && mergeBase !== baseHead) baseScanFrom = mergeBase;
	}
	if (baseScanFrom && baseScanFrom !== baseHead) {
		const baseBodies = runGit(targetDir, [
			"log",
			"--format=%B",
			"-n",
			String(BASE_LANDED_SCAN_LIMIT),
			`${baseScanFrom}..${baseHead}`,
		]);
		if (baseBodies.status === 0) {
			for (const id of extractUnitTrailers(baseBodies.stdout)) {
				landedUnitIds.add(id);
			}
		}
	}
	const landedPatchIds = baseScanFrom ? collectBaseLandedPatchRecency(targetDir, baseScanFrom, baseHead) : new Map<string, number>();
	const baseHeadTree = gitTrim(targetDir, ["rev-parse", "--verify", `${baseHead}^{tree}`]);

	const logRes = runGit(targetDir, [
		"log",
		"--first-parent",
		"--reverse",
		"--format=%H%x1f%P%x1f%s%x1f%b%x1e",
		`${baseHead}..${deptHead}`,
	]);
	if (logRes.status !== 0) {
		return {
			ok: false,
			department: departmentName,
			deptWorktreeId: deptRecord.taskId,
			deptBranch: deptRecord.branch,
			baseBranch,
			baseHead,
			deptHead,
			readyUnits: [],
			landedUnits: [],
			dependencies: [],
			independentUnits: [],
			error: logRes.stderr.trim() || "git log failed",
		};
	}

	const allUnits: DepartmentDeliveryUnit[] = [];
	const usedUnitIds = new Set<string>();
	const records = logRes.stdout.split("\x1e");
	for (const raw of records) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const fields = trimmed.split("\x1f");
		const sha = fields[0]?.trim() ?? "";
		const parents = (fields[1] ?? "").trim().split(/\s+/).filter(Boolean);
		const subject = (fields[2] ?? "").trim();
		const body = (fields[3] ?? "").trim();
		if (!sha || parents.length === 0) continue;
		const parent1 = parents[0]!;
		const shortSha = sha.slice(0, 7);
		const isMergeCommit = parents.length >= 2;
		// Clean sync merge: drop it entirely (neither ready nor landed, never a false CONFLICT). A failed probe
		// conservatively keeps the commit, and a conflict-resolving sync (tree != automatic merge tree) stays.
		if (isCleanSyncMergeCommit(targetDir, sha, parents, baseHead)) continue;

		const trailers = extractUnitTrailers(body);
		const subjectWf = WF_ID_RE.exec(subject)?.[1];
		const rawUnitId = trailers[0] ?? subjectWf ?? shortSha;
		const unitId = usedUnitIds.has(rawUnitId) ? shortSha : rawUnitId;
		usedUnitIds.add(unitId);

		const wfId = rawUnitId.startsWith("wf-") ? rawUnitId : undefined;
		const hist = wfId ? wfHistory?.get(wfId) : undefined;
		const title = redactCommandSecrets(hist?.name?.trim() || stripDefaultStewardSubject(subject));
		const contributors = hist?.contributors ? [...hist.contributors] : [];

		const numstatRes = runGit(targetDir, ["diff", "--numstat", "-z", parent1, sha, "--", ...PROJECT_PATHS]);
		const stat = numstatRes.status === 0 ? parseNumstatZ(numstatRes.stdout) : { files: 0, added: 0, deleted: 0, touchedFiles: [] };
		if (stat.files === 0 && !trailers.length && !wfId) continue;

		let landed =
			verifiedLandedSourceCommits.has(sha) ||
			landedUnitIds.has(unitId) ||
			landedUnitIds.has(sha) ||
			landedUnitIds.has(shortSha);
		if (!landed && verifiedBranchLandingCommits.length > 0) {
			for (const branchCommit of verifiedBranchLandingCommits) {
				if (runGit(targetDir, ["merge-base", "--is-ancestor", sha, branchCommit]).status === 0) {
					landed = true;
					break;
				}
			}
		}
		if (!landed && landedPatchIds.size > 0 && stat.files > 0) {
			const diffRes = runGit(targetDir, ["diff", parent1, sha, "--", ...PROJECT_PATHS]);
			if (diffRes.status === 0) {
				const pid = computePatchId(targetDir, diffRes.stdout);
				const forwardIndex = pid ? landedPatchIds.get(pid) : undefined;
				if (forwardIndex !== undefined) {
					// Patch-ID is content evidence only (no trailer/landing identity): an identical patch may have been added and
					// then reverted on base, so confirm its effect is currently absent by replaying the unit with its parent1
					// three-way base. A missing effect (clean replay that would change baseHead's tree) is only downgraded to a
					// ready unit when the bounded base patch-id scan also holds the unit patch's inverse NEWER than the most recent
					// forward match (a later re-add of the same patch wins over an older revert); a rename/move of the landed
					// content changes the tree too but leaves no inverse patch, so it stays landed. Clean-and-identical,
					// conflict/unknown or stale/absent inverse evidence keeps the conservative landed verdict.
					const replay = simulateGitMergeTree(targetDir, baseHead, sha, parent1);
					const replayChangesBase =
						replay.verdict === "clean" && Boolean(baseHeadTree) && replay.treeSha !== baseHeadTree;
					let revertedOnBase = false;
					if (replayChangesBase) {
						// Inverse patch of the unit: `diff sha parent1` produces the canonical a/b orientation a revert commit has
						// (`diff -R` swaps the a/b header prefixes and would never match a real base revert/removal patch-id).
						const inverseDiff = runGit(targetDir, ["diff", sha, parent1, "--", ...PROJECT_PATHS]);
						const inversePid = inverseDiff.status === 0 ? computePatchId(targetDir, inverseDiff.stdout) : undefined;
						const inverseIndex = inversePid ? landedPatchIds.get(inversePid) : undefined;
						revertedOnBase = inverseIndex !== undefined && inverseIndex < forwardIndex;
					}
					if (!revertedOnBase) landed = true;
				}
			}
		}

		allUnits.push({
			unitId,
			...(wfId ? { wfId } : {}),
			sha,
			shortSha,
			parent1,
			isMergeCommit,
			subject: redactCommandSecrets(subject),
			body: redactCommandSecrets(body),
			title,
			contributors,
			files: stat.files,
			added: stat.added,
			deleted: stat.deleted,
			touchedFiles: stat.touchedFiles,
			landed,
			baseCheckStatus: landed ? "clean" : "unknown",
			cleanOnBase: landed,
			requires: [],
			conflictsWithBase: [],
		});
	}

	const readyUnits = allUnits.filter((u) => !u.landed);
	const landedUnits = allUnits.filter((u) => u.landed);
	const dependencies: DepartmentDependencyEdge[] = [];
	const depKeySet = new Set<string>();
	const addDep = (from: string, to: string, reason: "workflow" | "patch"): void => {
		const key = `${from}\0${to}`;
		if (depKeySet.has(key) || from === to) return;
		depKeySet.add(key);
		dependencies.push({ from, to, reason, provenance: reason === "workflow" ? "observed" : "derived" });
	};

	const readyByWfId = new Map<string, DepartmentDeliveryUnit>();
	for (const u of readyUnits) {
		if (u.wfId) readyByWfId.set(u.wfId, u);
	}

	for (let k = 0; k < readyUnits.length; k += 1) {
		const u = readyUnits[k]!;
		const hist = u.wfId ? wfHistory?.get(u.wfId) : undefined;
		if (hist?.topology?.edges) {
			for (const edge of hist.topology.edges) {
				const upstream = readyByWfId.get(edge.from);
				if (upstream && readyUnits.indexOf(upstream) < k) {
					addDep(upstream.unitId, u.unitId, "workflow");
					if (!u.requires.includes(upstream.unitId)) u.requires.push(upstream.unitId);
				}
			}
		}

		const solo = simulateGitMergeTree(targetDir, baseHead, u.sha, u.parent1);
		if (solo.verdict === "unknown") {
			u.baseCheckStatus = "unknown";
			u.baseCheckError = solo.error;
			u.cleanOnBase = false;
			continue;
		}
		if (solo.verdict === "clean") {
			u.baseCheckStatus = "clean";
			u.cleanOnBase = true;
			continue;
		}

		u.baseCheckStatus = "conflict";
		u.cleanOnBase = false;
		const conflictSet = new Set(solo.conflictingFiles);
		const unitFileSet = new Set(u.touchedFiles);
		const prefix = readyUnits.slice(0, k);
		const prefixById = new Map(prefix.map((p) => [p.unitId, p] as const));
		const expandTransitiveCandidates = (seeds: readonly DepartmentDeliveryUnit[]): DepartmentDeliveryUnit[] => {
			const needed = new Set<string>();
			const stack = seeds.map((s) => s.unitId);
			while (stack.length > 0) {
				const id = stack.pop()!;
				if (needed.has(id)) continue;
				needed.add(id);
				const rec = prefixById.get(id);
				if (!rec) continue;
				for (const reqId of rec.requires) {
					if (!needed.has(reqId) && prefixById.has(reqId)) stack.push(reqId);
				}
			}
			return prefix.filter((p) => needed.has(p.unitId));
		};
		const minimalDirectDeps = (applied: readonly DepartmentDeliveryUnit[]): DepartmentDeliveryUnit[] => {
			const transitiveOf = new Map<string, Set<string>>();
			const collectTransitive = (id: string): Set<string> => {
				const cached = transitiveOf.get(id);
				if (cached) return cached;
				const set = new Set<string>();
				const rec = prefixById.get(id);
				if (rec) {
					for (const reqId of rec.requires) {
						if (!prefixById.has(reqId) || set.has(reqId)) continue;
						set.add(reqId);
						for (const sub of collectTransitive(reqId)) set.add(sub);
					}
				}
				transitiveOf.set(id, set);
				return set;
			};
			const coveredByOther = new Set<string>();
			for (const dep of applied) {
				for (const sub of collectTransitive(dep.unitId)) coveredByOther.add(sub);
			}
			return applied.filter((dep) => !coveredByOther.has(dep.unitId));
		};
		const tryCandidateSet = (
			candidates: readonly DepartmentDeliveryUnit[],
		): { status: "unlocked" } | { status: "unknown"; error: string } | { status: "conflict"; files: string[] } | { status: "none" } => {
			if (candidates.length === 0) return { status: "none" };
			let simAcc = baseHead;
			const applied: DepartmentDeliveryUnit[] = [];
			for (const prev of candidates) {
				const step = simulateGitMergeTree(targetDir, simAcc, prev.sha, prev.parent1);
				if (step.verdict !== "clean") continue;
				const nextCommit = gitTrim(targetDir, ["commit-tree", step.treeSha, "-p", simAcc, "-m", `dep-probe:${prev.unitId}`]);
				if (!nextCommit) break;
				simAcc = nextCommit;
				applied.push(prev);
			}
			if (applied.length === 0) return { status: "none" };
			const afterDeps = simulateGitMergeTree(targetDir, simAcc, u.sha, u.parent1);
			if (afterDeps.verdict === "clean") {
				for (const dep of minimalDirectDeps(applied)) {
					addDep(dep.unitId, u.unitId, "patch");
					if (!u.requires.includes(dep.unitId)) u.requires.push(dep.unitId);
				}
				return { status: "unlocked" };
			}
			if (afterDeps.verdict === "unknown") {
				return { status: "unknown", error: afterDeps.error };
			}
			return { status: "conflict", files: afterDeps.conflictingFiles };
		};

		const phase1Candidates = expandTransitiveCandidates(
			prefix.filter((prev) => prev.touchedFiles.some((f) => conflictSet.has(f))),
		);
		const phase1 = tryCandidateSet(phase1Candidates);
		if (phase1.status === "unlocked") continue;
		if (phase1.status === "unknown") {
			u.baseCheckStatus = "unknown";
			u.baseCheckError = phase1.error;
			continue;
		}
		const phase2Candidates = expandTransitiveCandidates(
			prefix.filter((prev) => prev.touchedFiles.some((f) => conflictSet.has(f) || unitFileSet.has(f))),
		);
		const phase1Key = phase1Candidates.map((c) => c.unitId).join("\0");
		const phase2Key = phase2Candidates.map((c) => c.unitId).join("\0");
		const phase2 = phase2Key !== phase1Key ? tryCandidateSet(phase2Candidates) : phase1;
		if (phase2.status === "unlocked") continue;
		if (phase2.status === "unknown") {
			u.baseCheckStatus = "unknown";
			u.baseCheckError = phase2.error;
			continue;
		}
		u.conflictsWithBase =
			phase2.status === "conflict"
				? phase2.files
				: phase1.status === "conflict"
					? phase1.files
					: solo.conflictingFiles;
	}

	const connected = new Set<string>();
	for (const d of dependencies) {
		connected.add(d.from);
		connected.add(d.to);
	}
	const unknownUnits = readyUnits.filter((u) => u.baseCheckStatus === "unknown").map((u) => u.unitId);
	const independentUnits = readyUnits
		.filter((u) => u.baseCheckStatus !== "unknown" && !connected.has(u.unitId))
		.map((u) => u.unitId);

	const dirtyWorkingTree = (() => {
		if (!existsSync(deptRecord.path)) return undefined;
		const deptPending = pendingGitState(deptRecord.path);
		const deptDirty = dirtyProjectFiles(deptRecord.path);
		if (!deptPending && deptDirty.ok && deptDirty.files.length === 0) return undefined;
		return {
			...(deptPending ? { pendingGitKind: deptPending.kind } : {}),
			files: deptDirty.ok ? deptDirty.files : [],
			more: deptDirty.ok ? deptDirty.more : 0,
			...(!deptDirty.ok ? { unreadable: true } : {}),
		};
	})();

	return {
		ok: true,
		department: departmentName,
		deptWorktreeId: deptRecord.taskId,
		deptBranch: deptRecord.branch,
		baseBranch,
		baseHead,
		deptHead,
		readyUnits,
		landedUnits,
		dependencies,
		independentUnits,
		...(unknownUnits.length > 0 ? { unknownUnits } : {}),
		...(dirtyWorkingTree ? { dirtyWorkingTree } : {}),
	};
}

export function formatDepartmentDeliveryUnits(report: DepartmentDeliveryReport, options: { compact?: boolean } = {}): string {
	if (!report.ok) {
		return `[Department: ${report.department} (${report.deptWorktreeId})]\nERROR: ${report.error ?? "inspection failed"}`;
	}
	const landedNote = report.landedUnits.length > 0 ? ` (${report.landedUnits.length} landed)` : "";
	const lines: string[] = [
		`[Department: ${report.department} (${report.deptWorktreeId})] · base: ${report.baseBranch} · ${report.readyUnits.length} ready ${report.readyUnits.length === 1 ? "unit" : "units"}${landedNote}`,
	];
	if (report.dirtyWorkingTree) {
		const dt = report.dirtyWorkingTree;
		const parts: string[] = [];
		if (dt.pendingGitKind) parts.push(`unfinished Git ${dt.pendingGitKind}`);
		if (dt.unreadable) parts.push("working tree status unreadable");
		else if (dt.files.length > 0) parts.push(`${dt.files.length + dt.more} uncommitted file(s)`);
		lines.push(
			`  [!] dirty working tree: ${parts.join(", ") || "uncommitted changes"} (commit/settle in department worktree or use whole merge)`,
		);
	}
	if (report.readyUnits.length === 0) {
		lines.push("Ready outputs: (none — all commits are already landed on base)");
		return lines.join("\n");
	}

	lines.push("", "Ready outputs:");
	const idWidth = Math.max(8, ...report.readyUnits.map((u) => u.unitId.length));
	for (const u of report.readyUnits) {
		const idLabel = u.unitId.padEnd(idWidth);
		const shaTag = u.unitId === u.shortSha ? "" : ` (${u.shortSha})`;
		const title = clipText(u.title, 44, "…");
		const diff = `${u.files} ${u.files === 1 ? "file" : "files"} +${u.added}/-${u.deleted}`;
		let statusTag: string;
		if (u.baseCheckStatus === "unknown") {
			const detail = u.baseCheckError ? `: ${clipText(u.baseCheckError, 60, "…")}` : "";
			statusTag = `[check UNKNOWN on ${report.baseBranch}${detail}]`;
		} else if (u.requires.length > 0 && u.baseCheckStatus !== "clean") {
			statusTag = `[requires ${u.requires.join(", ")}]`;
		} else if (u.baseCheckStatus === "conflict" || u.conflictsWithBase.length > 0) {
			const files = u.conflictsWithBase.length > 0 ? `: ${u.conflictsWithBase.slice(0, 2).join(", ")}` : "";
			statusTag = `[conflicts on ${report.baseBranch}${files}]`;
		} else if (u.requires.length > 0) {
			statusTag = `[clean on ${report.baseBranch}; after ${u.requires.join(", ")}]`;
		} else {
			statusTag = `[clean on ${report.baseBranch}]`;
		}
		lines.push(`  ${idLabel}${shaTag}  ${title}  ·  ${diff}  ${statusTag}`);
	}

	const unknownIdSet = new Set<string>([
		...(report.unknownUnits ?? []),
		...report.readyUnits.filter((u) => u.baseCheckStatus === "unknown").map((u) => u.unitId),
	]);
	const independentDisplay = report.independentUnits.filter((id) => !unknownIdSet.has(id));
	const unknownDisplay = [...unknownIdSet];
	if (report.dependencies.length > 0 || independentDisplay.length > 0 || unknownDisplay.length > 0) {
		lines.push("", "Dependencies:");
		for (const dep of report.dependencies) {
			const provenance = dep.provenance ?? (dep.reason === "workflow" ? "observed" : "derived");
			lines.push(`  ${dep.from} → ${dep.to} [${provenance}: ${dep.reason}]`);
		}
		if (independentDisplay.length > 0) {
			lines.push(`  ${independentDisplay.join(", ")} independent [derived]`);
		}
		if (unknownDisplay.length > 0) {
			lines.push(`  ${unknownDisplay.join(", ")} dependency unknown [unknown]`);
		}
	}

	if (!options.compact) {
		const id = report.deptWorktreeId;
		const sampleUnits = report.readyUnits
			.slice(0, 3)
			.map((u) => `"${u.unitId}"`)
			.join(", ");
		lines.push(
			"",
			"Merge options:",
			`  - Whole squash:      worktree({ action: "merge", id: "${id}", strategy: "squash" })`,
			`  - Preserve history:  worktree({ action: "merge", id: "${id}", strategy: "no-ff" })`,
			`  - Linear per-unit:   worktree({ action: "merge", id: "${id}", strategy: "linear" })`,
			`  - Selective linear:  worktree({ action: "merge", id: "${id}", strategy: "linear", units: [${sampleUnits}] })`,
		);
	}
	return lines.join("\n");
}

export function formatDepartmentOutputsForReady(reports: readonly DepartmentDeliveryReport[]): string {
	const active = reports.filter((r) => r.ok && r.readyUnits.length > 0);
	if (active.length === 0) return "";
	const blocks = active.map((r) => formatDepartmentDeliveryUnits(r, { compact: false }));
	return `[DEPARTMENT OUTPUTS (${active.length})]\n${blocks.join("\n\n")}`;
}
