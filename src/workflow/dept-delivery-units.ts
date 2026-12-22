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
import { dirtyProjectFiles, pendingGitState, PROJECT_PATHS, type WorktreeRecord } from "./worktree.js";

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

function runMergeTreeWithBase(
	repoDir: string,
	mergeBase: string,
	targetCommit: string,
	unitCommit: string,
): { ok: true; clean: boolean; treeSha: string; conflictingFiles: string[] } | { ok: false; error: string } {
	const res = runGit(repoDir, [
		"merge-tree",
		"--write-tree",
		`--merge-base=${mergeBase}`,
		"--name-only",
		"--no-messages",
		"-z",
		targetCommit,
		unitCommit,
	]);
	if (res.error) return { ok: false, error: res.error.message };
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
			cleanOnBase: true,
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
		dependencies.push({ from, to, reason });
	};

	const readyByWfId = new Map<string, DepartmentDeliveryUnit>();
	for (const u of readyUnits) {
		if (u.wfId) readyByWfId.set(u.wfId, u);
	}

	// Infer explicit workflow edges + real Git patch-applicability dependencies.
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

		const solo = runMergeTreeWithBase(targetDir, u.parent1, baseHead, u.sha);
		if (!solo.ok) {
			u.cleanOnBase = false;
			continue;
		}
		if (solo.clean) {
			u.cleanOnBase = true;
			continue;
		}

		// Solo cherry-pick onto baseHead conflicted: check whether earlier ready units sharing files unlock it!
		u.cleanOnBase = false;
		const conflictSet = new Set(solo.conflictingFiles);
		const unitFileSet = new Set(u.touchedFiles);
		const candidates = readyUnits
			.slice(0, k)
			.filter((prev) => prev.touchedFiles.some((f) => conflictSet.has(f) || unitFileSet.has(f)));

		if (candidates.length > 0) {
			let simAcc = baseHead;
			const applied: DepartmentDeliveryUnit[] = [];
			for (const prev of candidates) {
				const step = runMergeTreeWithBase(targetDir, prev.parent1, simAcc, prev.sha);
				if (!step.ok || !step.clean) continue;
				const nextCommit = gitTrim(targetDir, ["commit-tree", step.treeSha, "-p", simAcc, "-m", `dep-probe:${prev.unitId}`]);
				if (!nextCommit) break;
				simAcc = nextCommit;
				applied.push(prev);
			}
			if (applied.length > 0) {
				const afterDeps = runMergeTreeWithBase(targetDir, u.parent1, simAcc, u.sha);
				if (afterDeps.ok && afterDeps.clean) {
					for (const dep of applied) {
						addDep(dep.unitId, u.unitId, "patch");
						if (!u.requires.includes(dep.unitId)) u.requires.push(dep.unitId);
					}
					continue;
				}
				if (afterDeps.ok) {
					u.conflictsWithBase = afterDeps.conflictingFiles;
					continue;
				}
			}
		}
		u.conflictsWithBase = solo.conflictingFiles;
	}

	const connected = new Set<string>();
	for (const d of dependencies) {
		connected.add(d.from);
		connected.add(d.to);
	}
	const independentUnits = readyUnits.filter((u) => !connected.has(u.unitId)).map((u) => u.unitId);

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
		if (u.requires.length > 0 && !u.cleanOnBase) {
			statusTag = `[requires ${u.requires.join(", ")}]`;
		} else if (u.conflictsWithBase.length > 0) {
			statusTag = `[conflicts on ${report.baseBranch}: ${u.conflictsWithBase.slice(0, 2).join(", ")}]`;
		} else if (u.requires.length > 0) {
			statusTag = `[clean on ${report.baseBranch}; after ${u.requires.join(", ")}]`;
		} else {
			statusTag = `[clean on ${report.baseBranch}]`;
		}
		lines.push(`  ${idLabel}${shaTag}  ${title}  ·  ${diff}  ${statusTag}`);
	}

	if (report.dependencies.length > 0 || report.independentUnits.length > 0) {
		lines.push("", "Dependencies:");
		for (const dep of report.dependencies) {
			lines.push(`  ${dep.from} → ${dep.to}`);
		}
		if (report.independentUnits.length > 0) {
			lines.push(`  ${report.independentUnits.join(", ")} independent`);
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

	const report = inspectDepartmentDeliveryUnits({ targetDir, deptRecord, departmentName, wfHistory });
	if (!report.ok || !report.baseHead || !report.deptHead) {
		const err = report.error ?? "failed to inspect department delivery units";
		return fail(`Linear merge failed for ${deptRecord.taskId}: ${err}`, `${deptRecord.taskId} 的 linear 合并失败：${err}`);
	}
	if (report.readyUnits.length === 0) {
		return {
			ok: true,
			landedUnits: [],
			heldBackUnits: [],
			keepWorktree: options.keepWorktree === true,
			diffEmptyAfterMerge: true,
			message: `Department ${departmentName} (${deptRecord.taskId}) has no unlanded delivery units; already up to date on ${report.baseBranch}.`,
			messageZh: `部门 ${departmentName}（${deptRecord.taskId}）没有未合入的交付单元，已与 ${report.baseBranch} 同步。`,
		};
	}

	let selected: DepartmentDeliveryUnit[];
	if (options.units !== undefined) {
		const tokens = options.units.map((t) => t.trim()).filter(Boolean);
		if (tokens.length === 0) {
			return fail(
				"Refused: linear merge units must contain at least one non-empty unit id or commit SHA.",
				"拒绝：linear 合并的 units 至少需要包含一个非空的单元 ID 或提交 SHA。",
			);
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
					return fail(
						`Refused: unit "${token}" (${alreadyLanded.unitId}) is already landed on ${report.baseBranch}.`,
						`拒绝：单元 "${token}"（${alreadyLanded.unitId}）已合入 ${report.baseBranch}。`,
					);
				}
				return fail(
					`Refused: unknown delivery unit "${token}" on ${deptRecord.taskId}. Ready units: ${report.readyUnits.map((u) => u.unitId).join(", ")}.`,
					`拒绝：在 ${deptRecord.taskId} 上找不到交付单元 "${token}"。当前就绪单元：${report.readyUnits.map((u) => u.unitId).join("、")}。`,
				);
			}
			if (matchReady.length > 1) {
				return fail(
					`Refused: unit prefix "${token}" is ambiguous (${matchReady.map((u) => u.unitId).join(", ")}); specify a full unit id or longer SHA.`,
					`拒绝：单元前缀 "${token}" 存在歧义（${matchReady.map((u) => u.unitId).join("、")}），请提供完整单元 ID 或更长的 SHA。`,
				);
			}
			const found = matchReady[0]!;
			if (pickedIds.has(found.unitId)) {
				return fail(
					`Refused: duplicate unit "${found.unitId}" in linear merge units list.`,
					`拒绝：linear 合并的 units 列表中重复指定了 "${found.unitId}"。`,
				);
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
	const effectiveKeepWorktree = options.keepWorktree === true || heldBackUnits.length > 0;

	// Zero-side-effect atomic preflight across the entire requested sequence BEFORE touching targetDir!
	let simAcc = report.baseHead;
	const simulatedIds = new Set<string>();
	for (const unit of selected) {
		const check = runMergeTreeWithBase(targetDir, unit.parent1, simAcc, unit.sha);
		if (!check.ok) {
			return fail(
				`Linear merge preflight failed on unit ${unit.unitId}: ${check.error}`,
				`单元 ${unit.unitId} 的 linear 合并预检失败：${check.error}`,
			);
		}
		if (!check.clean) {
			const missingDeps = unit.requires.filter((dep) => !simulatedIds.has(dep));
			const depHint =
				missingDeps.length > 0
					? ` (depends on ${missingDeps.join(", ")}, which must land before ${unit.unitId})`
					: "";
			const depHintZh =
				missingDeps.length > 0
					? `（依赖 ${missingDeps.join("、")}，需先于 ${unit.unitId} 合入）`
					: "";
			const filesBlock = check.conflictingFiles.map((f) => `- ${f}`).join("\n");
			return fail(
				`Linear merge preflight conflict at unit ${unit.unitId} (${unit.shortSha})${depHint}; target ${report.baseBranch} was NOT modified:\nconflicting files:\n${filesBlock}`,
				`linear 合并预检在单元 ${unit.unitId}（${unit.shortSha}）发生冲突${depHintZh}，目标分支 ${report.baseBranch} 未作任何修改：\n冲突文件：\n${filesBlock}`,
			);
		}
		const nextSim = gitTrim(targetDir, ["commit-tree", check.treeSha, "-p", simAcc, "-m", `preflight:${unit.unitId}`]);
		if (!nextSim) {
			return fail(
				`Linear merge preflight could not build virtual commit for ${unit.unitId}.`,
				`linear 合并预检无法为单元 ${unit.unitId} 构建虚拟提交。`,
			);
		}
		simAcc = nextSim;
		simulatedIds.add(unit.unitId);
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
			: effectiveKeepWorktree
				? ` Department worktree ${deptRecord.taskId} kept open.`
				: "";
	const heldNoteZh =
		heldBackUnits.length > 0
			? ` 以下单元暂留在 ${deptRecord.taskId}（工作树保持开启）：${heldBackUnits.join("、")}。`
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
