import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { withStateLock } from "../../project/lock.js";
import { DEFAULT_TEAM, memberDir, memberPathInside, stewardPaths, teamStateDirs } from "../../project/paths.js";
import { writeJsonAtomic } from "../../team/team.js";
import { readRegularFileSync } from "../safe-read-file.js";
import { git, sanitizeWorktreeLandings, type WorktreeLandingRecord } from "../worktree-git-state.js";
import { currentBranch, probeRepo } from "./git-ops.js";
import {
	canonicalDir,
	hasAnyAncestorGit,
	hasCandidateWorktreeDirForSlug,
	hasGitMetadata,
	hasRegisteredGitWorktreeForSlug,
	isClaimArtifactName,
	isWorktreeBranch,
	looksLikeDepartmentId,
	looksLikeScratchId,
	matchOwnedWorktreePath,
	pathWithinState,
	recordFile,
	slug,
	worktreeBranch,
} from "./paths.js";
import type {
	WorktreeListResult,
	WorktreeProbeFailure,
	WorktreeRecord,
	WorktreeSnapshotInput,
	WorktreeSnapshotMeta,
} from "./types.js";

function parseWorktreeIndexRecord(
	state: string,
	stateRoot: string,
	root: string,
	file: string,
	teamName: string,
	preParsed?: Record<string, unknown>,
): WorktreeRecord | undefined {
	try {
		let stored: Record<string, unknown> | undefined = preParsed;
		if (!stored) {
			// Non-blocking read: a FIFO/special placeholder in the index directory is skipped instead of hanging the load.
			const text = readRegularFileSync(join(state, "worktree-index", file));
			if (text === undefined) return undefined;
			const raw = JSON.parse(text);
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
			stored = raw as Record<string, unknown>;
		}
		const {
			taskId,
			base,
			baseCommit,
			createdAt,
			owner,
			ownerGeneration,
			department,
			assigner,
			branch,
			kind,
			ownerTaskId,
			parentPath,
			parentTaskId,
			snapshotMeta,
			landings,
		} = stored;
		if (
			typeof taskId !== "string" ||
			`${slug(taskId)}.json` !== file ||
			typeof base !== "string" ||
			typeof baseCommit !== "string" ||
			!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) ||
			typeof createdAt !== "number"
		) {
			return undefined;
		}
		const storedPath = typeof stored.path === "string" && stored.path.trim() ? canonicalDir(stored.path) : undefined;
		const derivedPath = canonicalDir(
			kind === "department" || looksLikeDepartmentId(taskId)
				? join(state, "departments", slug(taskId), "worktree")
				: kind === "snapshot"
					? join(state, "worktrees", slug(taskId))
					: typeof owner === "string" && owner
						? join(
								memberDir(
									{ root: state, members: join(state, "members") },
									owner,
									typeof ownerGeneration === "number" ? ownerGeneration : 1,
								),
								"worktrees",
								slug(taskId),
							)
						: join(state, "worktrees", slug(taskId)),
		);
		const path = storedPath && pathWithinState(state, storedPath) ? storedPath : derivedPath;
		// Member-owned scenes must also stay inside `members/` once the symlinked member directory is resolved: a rebuild
		// that adopts an outside target hands it to cleanup/prune as a deletable scene.
		if (
			typeof owner === "string" &&
			owner &&
			kind !== "snapshot" &&
			!(kind === "department" || looksLikeDepartmentId(taskId)) &&
			!memberPathInside({ root: state, members: join(state, "members") }, path)
		) {
			return undefined;
		}
		let cleanSnapshotMeta: WorktreeSnapshotMeta | undefined;
		if (kind === "snapshot" && snapshotMeta && typeof snapshotMeta === "object" && !Array.isArray(snapshotMeta)) {
			const sm = snapshotMeta as Partial<WorktreeSnapshotMeta>;
			const inputs = Array.isArray(sm.inputs)
				? sm.inputs
						.filter(
							(item): item is WorktreeSnapshotInput =>
								Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.commit === "string"),
						)
						.map((item) => ({
							id: item.id,
							commit: item.commit,
							...(typeof item.head === "string" && item.head ? { head: item.head } : {}),
							...(typeof item.treeOid === "string" && item.treeOid ? { treeOid: item.treeOid } : {}),
						}))
				: [];
			if (
				typeof sm.treeSha === "string" &&
				sm.treeSha &&
				(sm.mode === "squash" || sm.mode === "no-ff" || sm.mode === "linear")
			) {
				cleanSnapshotMeta = {
					treeSha: sm.treeSha,
					mode: sm.mode,
					inputs,
					...(typeof sm.subjectId === "string" && sm.subjectId ? { subjectId: sm.subjectId } : {}),
					...(typeof sm.subjectCommit === "string" && sm.subjectCommit ? { subjectCommit: sm.subjectCommit } : {}),
				};
			}
		}
		const cleanLandings = sanitizeWorktreeLandings(landings);
		return {
			taskId,
			root,
			stateRoot: typeof stored.stateRoot === "string" && stored.stateRoot ? stored.stateRoot : stateRoot,
			path,
			branch:
				kind === "snapshot"
					? ""
					: typeof branch === "string" && branch
						? branch
						: worktreeBranch(taskId, teamName),
			base,
			baseCommit,
			createdAt,
			...(typeof owner === "string" ? { owner } : {}),
			...(typeof ownerGeneration === "number" ? { ownerGeneration } : {}),
			...(typeof department === "string" ? { department: department.trim() } : {}),
			...(typeof assigner === "string" ? { assigner } : {}),
			...(kind === "task" || kind === "department" || kind === "scratch" || kind === "snapshot" ? { kind } : {}),
			...(typeof ownerTaskId === "string" && ownerTaskId ? { ownerTaskId } : {}),
			...(typeof parentPath === "string" && parentPath ? { parentPath: canonicalDir(parentPath) } : {}),
			...(typeof parentTaskId === "string" && parentTaskId ? { parentTaskId } : {}),
			...(cleanSnapshotMeta ? { snapshotMeta: cleanSnapshotMeta } : {}),
			...(cleanLandings.length > 0 ? { landings: cleanLandings } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Single-record lookup for `worktreeOf(taskId)`: reads `<state>/worktree-index/<slug>.json` directly
 * without spawning `git rev-parse` or `git worktree list` on the fast path, and falls back to
 * `loadWorktreesDetailed` only when an orphan checkout, corrupt/missing index, or subdirectory/nested
 * repo layout requires full Git discovery.
 */
export function loadWorktreeById(
	dir: string,
	taskId: string,
	teamName: string = DEFAULT_TEAM,
): WorktreeRecord | undefined {
	const cleanId = taskId.trim();
	if (!cleanId) return undefined;
	const anchor = canonicalDir(dir);
	const idSlug = slug(cleanId);
	const file = `${idSlug}.json`;
	const anchorStates = teamStateDirs(anchor, teamName);

	// Fast hit path: read the single `<state>/worktree-index/<slug>.json` entry directly with zero git subprocesses.
	for (const state of anchorStates) {
		const raw = readRegularFileSync(join(state, "worktree-index", file));
		if (raw === undefined) continue;
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
			const stored = parsed as Record<string, unknown>;
			if (typeof stored.root !== "string" || !stored.root.trim()) continue;
			const storedRoot = canonicalDir(stored.root);
			if (!hasGitMetadata(storedRoot)) continue;
			const record = parseWorktreeIndexRecord(state, anchor, storedRoot, file, teamName, stored);
			if (record && record.taskId === cleanId) return record;
		} catch {
			// Fall through to full scan on malformed JSON.
		}
	}

	// Fast miss path: at a standard repo root checkout (`.git` directory directly in `anchor`), if neither a
	// candidate checkout directory nor a registered `.git/worktrees/*/gitdir` points at `idSlug`, return undefined
	// without spawning git. Non-Git workspaces likewise return undefined without spawning git.
	const dotGitStat = lstatSync(join(anchor, ".git"), { throwIfNoEntry: false });
	if (dotGitStat?.isDirectory() && existsSync(join(anchor, ".git", "HEAD"))) {
		if (!hasCandidateWorktreeDirForSlug(anchorStates, idSlug) && !hasRegisteredGitWorktreeForSlug(anchor, idSlug)) {
			return undefined;
		}
	} else if (!dotGitStat && !hasAnyAncestorGit(anchor)) {
		return undefined;
	}

	return loadWorktreesDetailed(dir, teamName).records.find((record) => record.taskId === cleanId);
}

/**
 * Zero-subprocess snapshot of tracked `<state>/worktree-index/*.json` records.
 * Safe to invoke inside synchronous `withStateLock` commits (never spawns `git rev-parse` or `git worktree list`).
 */
export function listIndexedWorktrees(dir: string, teamName: string = DEFAULT_TEAM): WorktreeRecord[] {
	const anchor = canonicalDir(dir);
	const records: WorktreeRecord[] = [];
	const seen = new Set<string>();
	for (const state of teamStateDirs(anchor, teamName)) {
		const indexDir = join(state, "worktree-index");
		let files: string[];
		try {
			files = readdirSync(indexDir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".json")) continue;
			const raw = readRegularFileSync(join(indexDir, file));
			if (raw === undefined) continue;
			try {
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				const stored = parsed as Record<string, unknown>;
				if (typeof stored.root !== "string" || !stored.root.trim()) continue;
				const storedRoot = canonicalDir(stored.root);
				const record = parseWorktreeIndexRecord(state, anchor, storedRoot, file, teamName, stored);
				if (record && !seen.has(record.taskId)) {
					seen.add(record.taskId);
					records.push(record);
				}
			} catch {
				// Ignore corrupt index entries in fast lock-safe scans; full git probes report them elsewhere.
			}
		}
	}
	return records;
}

/**
 * Restore the acceptance entry point from the persisted index, tolerating old git worktrees without a baseline record.
 *
 * A failed repository/worktree-list probe is returned as a structured failure instead of silently looking like an empty list:
 * callers that gate deletion on an empty list must refuse to guess when `probeFailures` is non-empty.
 */
export function loadWorktreesDetailed(dir: string, teamName: string = DEFAULT_TEAM): WorktreeListResult {
	const repo = probeRepo(dir);
	if (repo.state === "unknown") {
		return {
			records: [],
			probeFailures: [{
				scope: "repository",
				subject: "worktree-list",
				detail: `cannot verify the Git state of ${dir}; refusing to treat the worktree list as empty (${repo.detail})`,
				detailZh: `无法确认 ${dir} 的 Git 状态，拒绝把工作树列表当作空结果（${repo.detail}）`,
			}],
		};
	}
	const root = repo.state === "repo" ? canonicalDir(repo.root) : undefined;
	if (!root) return { records: [], probeFailures: [] };
	// Reuse the already-probed root: a single load must not run `rev-parse --show-toplevel` twice (callers count probes).
	const anchor = canonicalDir(dir);
	const snapshot = { root, roots: root !== anchor ? [anchor, root] : [anchor] };
	const records = new Map<string, WorktreeRecord>();
	const probeFailures: WorktreeProbeFailure[] = [];
	const states: string[] = [];
	const stateRoots = new Map<string, string>();
	for (const r of snapshot.roots) {
		for (const state of teamStateDirs(r, teamName)) {
			if (stateRoots.has(state)) continue;
			stateRoots.set(state, r);
			states.push(state);
		}
	}
	const stateRootOf = (stateDir: string): string => stateRoots.get(stateDir) ?? root;
	for (const state of states) {
		const index = join(state, "worktree-index");
		if (!existsSync(index)) continue;
		const stateRoot = stateRootOf(state);
		for (const file of readdirSync(index)) {
			const record = parseWorktreeIndexRecord(state, stateRoot, root, file, teamName);
			if (record) records.set(record.path, record);
		}
	}
	const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
	if (!listed.ok) {
		probeFailures.push({
			scope: "repository",
			subject: "worktree-list",
			detail: `cannot verify the registered worktrees while loading the worktree list (${listed.stderr || "git worktree list failed"})`,
			detailZh: `加载工作树列表时无法确认已注册的工作树（${listed.stderr || "git worktree list 失败"}）`,
		});
	}
	for (const entry of listed.stdout.split("\0\0")) {
		const parts = entry.split("\0");
		const location = parts[0];
		if (!location?.startsWith("worktree ")) continue;
		const path = location.slice("worktree ".length);
		const matched = matchOwnedWorktreePath(states, path);
		if (records.has(path) || !matched) continue;
		const { taskId, state: matchedState, isDepartment } = matched;
		const branchLine = parts.find((line) => line.startsWith("branch refs/heads/"));
		const actualBranch = branchLine ? branchLine.slice("branch refs/heads/".length) : "";
		records.set(path, {
			taskId,
			root,
			stateRoot: stateRootOf(matchedState),
			path,
			branch: actualBranch,
			base: "",
			createdAt: 0,
			...(isDepartment ? { kind: "department" as const } : looksLikeScratchId(taskId) ? { kind: "scratch" as const } : {}),
		});
	}
	// Fallback scan: catch orphan directories not registered in git worktree or left behind by a corrupt index, so /steward clear never hangs forever unhandleable.
	const recordOrphanDir = (stateRoot: string, path: string, taskId: string, isDepartment: boolean) => {
		if (records.has(path)) return;
		const detected = currentBranch(path);
		const branch = detected && isWorktreeBranch(detected, teamName) ? detected : "";
		records.set(path, {
			taskId,
			root,
			stateRoot,
			path,
			branch,
			base: "",
			createdAt: 0,
			...(isDepartment ? { kind: "department" as const } : looksLikeScratchId(taskId) ? { kind: "scratch" as const } : {}),
		});
	};
	for (const state of states) {
		const stateRoot = stateRootOf(state);
		const scanTaskWorktreesDir = (worktreesDir: string) => {
			if (!existsSync(worktreesDir)) return;
			for (const dirent of readdirSync(worktreesDir, { withFileTypes: true })) {
				const entry = dirent.name;
				// Only real directories can be orphan worktrees: skip `.claim` artifacts and stray regular files / symlinks
				// (e.g. accidental temp files written directly into `worktrees/`), otherwise they become ghost `base: ""` records
				// that block department branch cleanup via `unknownBaselineRefusal`.
				if (isClaimArtifactName(entry) || !dirent.isDirectory()) continue;
				recordOrphanDir(stateRoot, join(worktreesDir, entry), entry, looksLikeDepartmentId(entry));
			}
		};
		scanTaskWorktreesDir(join(state, "worktrees"));
		const membersDir = join(state, "members");
		if (existsSync(membersDir)) {
			for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!memberEntry.isDirectory()) continue;
				scanTaskWorktreesDir(join(membersDir, memberEntry.name, "worktrees"));
			}
		}
		const deptsDir = join(state, "departments");
		if (existsSync(deptsDir)) {
			for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
				if (!deptEntry.isDirectory()) continue;
				const deptWt = join(deptsDir, deptEntry.name, "worktree");
				const wtStat = lstatSync(deptWt, { throwIfNoEntry: false });
				if (!wtStat?.isDirectory()) continue;
				recordOrphanDir(stateRoot, deptWt, deptEntry.name, true);
			}
		}
	}
	return { records: [...records.values()], probeFailures };
}

/** Number-only compatibility wrapper; report list-probe failures through `loadWorktreesDetailed`. */
export function loadWorktrees(dir: string, teamName: string = DEFAULT_TEAM): WorktreeRecord[] {
	return loadWorktreesDetailed(dir, teamName).records;
}

/**
 * Append deterministic landing receipts onto an existing `worktree-index/<slug>.json` record atomically.
 * Never throws if the index entry was already removed; returns the updated record when persisted.
 */
export function recordWorktreeLandings(
	record: WorktreeRecord,
	entries: readonly WorktreeLandingRecord[],
	options: { teamName?: string } = {},
): WorktreeRecord | undefined {
	const incoming = sanitizeWorktreeLandings(entries);
	if (incoming.length === 0) return undefined;
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const indexPath = recordFile(record.path, record.taskId);
	if (!existsSync(indexPath)) return undefined;
	return withStateLock(stewardPaths(record.stateRoot ?? record.root, teamName), () => {
		const raw = readRegularFileSync(indexPath);
		if (raw === undefined) return undefined;
		let stored: Record<string, unknown>;
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			stored = parsed as Record<string, unknown>;
		} catch {
			return undefined;
		}
		const existing = sanitizeWorktreeLandings(stored.landings);
		const merged = sanitizeWorktreeLandings([...existing, ...incoming]);
		const next = { ...stored, landings: merged };
		writeJsonAtomic(indexPath, next);
		return { ...record, landings: merged };
	});
}

export interface RetargetWorktreePatch {
	department: string;
	assigner: string;
	base: string;
	parentPath?: string;
	parentTaskId?: string;
}

/** Read raw `worktree-index/<slug>.json` text for rollback snapshotting (returns `undefined` if absent). */
export function readWorktreeIndexRaw(record: Pick<WorktreeRecord, "path" | "taskId">): { path: string; raw: string } | undefined {
	const indexPath = recordFile(record.path, record.taskId);
	const raw = readRegularFileSync(indexPath);
	return raw !== undefined ? { path: indexPath, raw } : undefined;
}

/** Restore a raw `worktree-index/<slug>.json` snapshot atomically (used for rollback on failed multi-store transfers). */
export function restoreWorktreeIndexRaw(snapshot: { path: string; raw: string }): void {
	writeJsonAtomic(snapshot.path, JSON.parse(snapshot.raw));
}

/**
 * Atomically retarget an existing `worktree-index/<slug>.json` record's ownership and merge target
 * without touching any Git commit, branch ref, or working directory file (preserves `baseCommit` intact).
 */
export function retargetWorktreeRecord(
	record: WorktreeRecord,
	patch: RetargetWorktreePatch,
	options: { teamName?: string } = {},
): WorktreeRecord | undefined {
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const indexPath = recordFile(record.path, record.taskId);
	if (!existsSync(indexPath)) return undefined;
	return withStateLock(stewardPaths(record.stateRoot ?? record.root, teamName), () => {
		const raw = readRegularFileSync(indexPath);
		if (raw === undefined) return undefined;
		let stored: Record<string, unknown>;
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			stored = parsed as Record<string, unknown>;
		} catch {
			return undefined;
		}
		const next: Record<string, unknown> = {
			...stored,
			department: patch.department,
			assigner: patch.assigner,
			base: patch.base,
		};
		if (patch.parentPath) next.parentPath = patch.parentPath;
		else delete next.parentPath;
		if (patch.parentTaskId) next.parentTaskId = patch.parentTaskId;
		else delete next.parentTaskId;
		writeJsonAtomic(indexPath, next);
		return {
			...record,
			department: patch.department,
			assigner: patch.assigner,
			base: patch.base,
			...(patch.parentPath ? { parentPath: patch.parentPath } : { parentPath: undefined }),
			...(patch.parentTaskId ? { parentTaskId: patch.parentTaskId } : { parentTaskId: undefined }),
		};
	});
}
