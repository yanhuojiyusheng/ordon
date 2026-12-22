/**
 * Department delivery-unit inspection, deterministic dependency inference, and atomic linear
 * per-unit merge (`strategy: "linear"`, optional `units: [...]`) onto a superior baseline branch.
 *
 * Zero extra Manager ceremony: every subordinate `finish_wf({ merge: true })` landed onto a
 * department branch (`--no-ff`) forms one atomic first-parent commit carrying `Steward-Unit: <wfId>`,
 * and direct Manager commits appear as regular single-parent units. Dependencies are inferred
 * mechanically from explicit workflow edges and zero-side-effect `git merge-tree --merge-base`
 * patch-applicability checks; `strategy: "linear"` preflights the entire selected sequence before
 * touching the target checkout and automatically keeps the department worktree open whenever any
 * unit is held back.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { sanitizedGitEnv } from "../project/git-env.js";
import type { GraphWorkflowHistoryRecord } from "./graph-model.js";
import { clipText, redactCommandSecrets } from "./report.js";
import {
	dirtyProjectFiles,
	ignoredArtifacts,
	pendingGitState,
	PROJECT_PATHS,
	shouldKeepWorktree,
	type WorktreeRecord,
} from "./worktree.js";
import {
	formatIntegrationPreview,
	inspectIntegrationCheckoutPrecondition,
	simulateCommitSequence,
	simulateGitMergeTree,
	type CombinedIntegrationStep,
	type IntegrationCheckVerdict,
	type IntegrationPreviewResult,
} from "./worktree-integration-preview.js";

const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
export const STEWARD_UNIT_TRAILER = "Steward-Unit";
const STEWARD_UNIT_LINE_RE = /^Steward-Unit:\s*(\S+)\s*$/gim;
const WF_ID_RE = /\b(wf-[0-9a-f]{6,})\b/i;

interface GitResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

function runGit(cwd: string, args: readonly string[], input?: string): GitResult {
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
}

function gitTrim(cwd: string, args: readonly string[]): string | undefined {
	const res = runGit(cwd, args);
	if (res.status !== 0) return undefined;
	const out = res.stdout.trim();
	return out || undefined;
}

function extractUnitTrailers(text: string): string[] {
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

function collectBaseLandedPatchIds(cwd: string, mergeBase: string, baseHead: string): Set<string> {
	const out = new Set<string>();
	if (mergeBase === baseHead) return out;
	const logRes = runGit(cwd, [
		"log",
		"--patch",
		"--first-parent",
		"--format=commit %H",
		"-n",
		"200",
		`${mergeBase}..${baseHead}`,
		"--",
		...PROJECT_PATHS,
	]);
	if (logRes.status !== 0 || !logRes.stdout.trim()) return out;
	const pidRes = runGit(cwd, ["patch-id", "--stable"], logRes.stdout);
	if (pidRes.status !== 0) return out;
	for (const line of pidRes.stdout.split(/\r?\n/)) {
		const pid = line.trim().split(/\s+/)[0]?.trim();
		if (pid) out.add(pid);
	}
	return out;
}

function parseNumstatZ(stdout: string): { files: number; added: number; deleted: number; touchedFiles: string[] } {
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

export function inspectDepartmentDeliveryUnits(options: {
	targetDir: string;
	deptRecord: WorktreeRecord;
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

	const mergeBase = gitTrim(targetDir, ["merge-base", baseHead, deptHead]);
	const landedUnitIds = new Set<string>();
	if (mergeBase && mergeBase !== baseHead) {
		const baseBodies = runGit(targetDir, ["log", "--format=%B", "-n", "200", `${mergeBase}..${baseHead}`]);
		if (baseBodies.status === 0) {
			for (const id of extractUnitTrailers(baseBodies.stdout)) {
				landedUnitIds.add(id);
			}
		}
	}
	const landedPatchIds = mergeBase ? collectBaseLandedPatchIds(targetDir, mergeBase, baseHead) : new Set<string>();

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

		const trailers = extractUnitTrailers(body);
		const subjectWf = WF_ID_RE.exec(subject)?.[1];
		const rawUnitId = trailers[0] ?? subjectWf ?? shortSha;
		// Guarantee unique unitId even if two commits share a workflow label (fall back to shortSha on collision).
		const unitId = usedUnitIds.has(rawUnitId) ? shortSha : rawUnitId;
		usedUnitIds.add(unitId);

		const wfId = rawUnitId.startsWith("wf-") ? rawUnitId : undefined;
		const hist = wfId ? wfHistory?.get(wfId) : undefined;
		const title = redactCommandSecrets(hist?.name?.trim() || stripDefaultStewardSubject(subject));
		const contributors = hist?.contributors ? [...hist.contributors] : [];

		const numstatRes = runGit(targetDir, ["diff", "--numstat", "-z", parent1, sha, "--", ...PROJECT_PATHS]);
		const stat = numstatRes.status === 0 ? parseNumstatZ(numstatRes.stdout) : { files: 0, added: 0, deleted: 0, touchedFiles: [] };
		// Skip pure empty/sync-only merge commits that introduced zero project-file delta relative to parent1.
		if (stat.files === 0 && !trailers.length && !wfId) continue;

		let landed = landedUnitIds.has(unitId) || landedUnitIds.has(sha) || landedUnitIds.has(shortSha);
		if (!landed && landedPatchIds.size > 0 && stat.files > 0) {
			const diffRes = runGit(targetDir, ["diff", parent1, sha, "--", ...PROJECT_PATHS]);
			if (diffRes.status === 0) {
				const pid = computePatchId(targetDir, diffRes.stdout);
				if (pid && landedPatchIds.has(pid)) landed = true;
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

	// Infer explicit workflow edges + real Git patch-applicability dependencies via the shared merge-tree simulator.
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

		// Solo cherry-pick onto baseHead conflicted: check whether earlier ready units (expanded transitively through
		// already-computed `requires`) unlock it! Prefer conflict-file seeds first so unrelated shared files (e.g. README.md)
		// do not get misattributed as dependencies.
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

export interface LinearDepartmentMergeResult {
	ok: boolean;
	landedUnits: Array<{ unitId: string; title: string; commit: string }>;
	heldBackUnits: string[];
	keepWorktree: boolean;
	diffEmptyAfterMerge: boolean;
	message: string;
	messageZh: string;
}

function buildLinearCommitMessage(unit: DepartmentDeliveryUnit): string {
	const cleanSubject = redactCommandSecrets(unit.title || unit.subject || `steward: ${unit.unitId}`).trim();
	const bodyLines: string[] = [];
	if (unit.body.trim()) {
		bodyLines.push(unit.body.trim());
	}
	const hasTrailer = extractUnitTrailers(unit.body).includes(unit.unitId);
	if (!hasTrailer) {
		bodyLines.push(`${STEWARD_UNIT_TRAILER}: ${unit.unitId}`);
	}
	return bodyLines.length > 0 ? `${cleanSubject}\n\n${bodyLines.join("\n\n")}` : cleanSubject;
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
	const report = inspectDepartmentDeliveryUnits({ targetDir, deptRecord, departmentName, wfHistory });
	const targetPrecondition = inspectIntegrationCheckoutPrecondition(targetDir);
	const sourcePrecondition = existsSync(deptRecord.path)
		? inspectIntegrationCheckoutPrecondition(deptRecord.path)
		: undefined;
	const baseDirty = (targetPrecondition.uncommittedFiles ?? 0) > 0;
	const baseShort = report.baseHead ? `${report.baseBranch}@${report.baseHead.slice(0, 8)}` : report.baseBranch;

	if (!report.ok || !report.baseHead) {
		const error = report.error ?? "failed to inspect department delivery units";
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
	keepWorktree?: boolean;
	allowDirtyMain?: boolean;
	wfHistory?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
}): LinearDepartmentMergeResult {
	const { targetDir, deptRecord, departmentName, wfHistory } = options;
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
			`Target directory ${targetDir} has an unfinished Git ${pending.kind}; resolve it before linear merge.`,
			`目标目录 ${targetDir} 存在未完成的 Git ${pending.kind}，请先处理后再执行 linear 合并。`,
		);
	}
	if (!options.allowDirtyMain) {
		const dirty = dirtyProjectFiles(targetDir);
		if (!dirty.ok) {
			return fail(
				`Cannot read working tree status of ${targetDir}; linear merge refused.`,
				`无法读取 ${targetDir} 的工作区状态，已拒绝 linear 合并。`,
			);
		}
		if (dirty.files.length > 0) {
			return fail(
				`Target directory ${targetDir} has uncommitted changes (${dirty.files.length + dirty.more} file(s)); commit or stash before linear merge.`,
				`目标目录 ${targetDir} 存在未提交改动（共 ${dirty.files.length + dirty.more} 个文件），请先提交或暂存后再执行 linear 合并。`,
			);
		}
	}

	let deptHasIgnoredArtifacts = false;
	if (existsSync(deptRecord.path)) {
		const deptPending = pendingGitState(deptRecord.path);
		if (deptPending) {
			return fail(
				`Refused: department worktree ${deptRecord.taskId} (${deptRecord.path}) has an unfinished Git ${deptPending.kind}; resolve it in the department branch or use a whole squash/no-ff merge.`,
				`拒绝：部门工作树 ${deptRecord.taskId}（${deptRecord.path}）存在未完成的 Git ${deptPending.kind}；请先在部门分支内处理收口，或改用常规全量 squash/no-ff 合入。`,
			);
		}
		const deptDirty = dirtyProjectFiles(deptRecord.path);
		if (!deptDirty.ok) {
			return fail(
				`Refused: cannot read working tree status of department worktree ${deptRecord.taskId} (${deptRecord.path}); linear merge aborted to protect uncommitted work.`,
				`拒绝：无法读取部门工作树 ${deptRecord.taskId}（${deptRecord.path}）的工作区状态；为保护未提交改动，已拒绝 linear 合入。`,
			);
		}
		if (deptDirty.files.length > 0) {
			const count = deptDirty.files.length + deptDirty.more;
			const sample = deptDirty.files.slice(0, 5).join(", ");
			const moreSuffix = deptDirty.more > 0 ? ` (+${deptDirty.more} more)` : "";
			return fail(
				`Refused: department worktree ${deptRecord.taskId} has uncommitted changes (${count} file(s): ${sample}${moreSuffix}). Linear merge only replays committed units; commit/settle them in the department branch or use a whole squash/no-ff merge.`,
				`拒绝：部门工作树 ${deptRecord.taskId} 存在未提交改动（共 ${count} 个文件：${sample}${moreSuffix}）。linear 合并仅重放已提交单元；请先在部门分支提交/收口，或改用常规全量 squash/no-ff 合入。`,
			);
		}
		deptHasIgnoredArtifacts = shouldKeepWorktree(ignoredArtifacts(deptRecord.path));
	}

	const report = inspectDepartmentDeliveryUnits({ targetDir, deptRecord, departmentName, wfHistory });
	if (!report.ok || !report.baseHead || !report.deptHead) {
		const err = report.error ?? "failed to inspect department delivery units";
		return fail(`Linear merge failed for ${deptRecord.taskId}: ${err}`, `${deptRecord.taskId} 的 linear 合并失败：${err}`);
	}
	if (report.readyUnits.length === 0) {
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

	const resolved = resolveSelectedDepartmentUnits(report, deptRecord.taskId, options.units);
	if (!resolved.ok) return fail(resolved.message, resolved.messageZh);
	const { selected, heldBackUnits } = resolved;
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

	// Execute sequential linear commits with atomic rollback on any unexpected error.
	const headBefore = report.baseHead;
	const rollback = (): void => {
		runGit(targetDir, ["cherry-pick", "--abort"]);
		runGit(targetDir, ["reset", "--hard", headBefore]);
	};

	const landed: Array<{ unitId: string; title: string; commit: string }> = [];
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
		const stagedDiff = runGit(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]);
		if (stagedDiff.status === 0) {
			// Empty net delta (already equivalent on base); clear any CHERRY_PICK_HEAD cleanly and continue.
			runGit(targetDir, ["reset", "--mixed", "HEAD"]);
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
		const newSha = gitTrim(targetDir, ["rev-parse", "--short", "HEAD"]) ?? "";
		landed.push({ unitId: unit.unitId, title: unit.title, commit: newSha });
	}

	const remainingDiff = runGit(targetDir, ["diff", "--quiet", "HEAD", report.deptHead, "--", ...PROJECT_PATHS]);
	const diffEmptyAfterMerge = remainingDiff.status === 0;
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

	return {
		ok: true,
		landedUnits: landed,
		heldBackUnits,
		keepWorktree: effectiveKeepWorktree,
		diffEmptyAfterMerge,
		message: `Linearly merged ${landed.length} unit(s) from ${departmentName} (${deptRecord.taskId}) onto ${report.baseBranch}: ${landedSummary}.${heldNote}`,
		messageZh: `已将部门 ${departmentName}（${deptRecord.taskId}）的 ${landed.length} 个交付单元线性合入 ${report.baseBranch}：${landedSummary}。${heldNoteZh}`,
	};
}
