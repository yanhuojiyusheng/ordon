import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TEAM, legacyLogFile, STEWARD_DIR, type StewardPaths } from "../../project/paths.js";
import type { ModelCostRegistry } from "../../rack/model-cost.js";
import type { Department, MemberUsage } from "../../team/types.js";
import { backlog as readHandoverBacklog, handoverFile } from "../../workflow/handover.js";
import { extractSessionUsage } from "../../workflow/metrics.js";
import { readRegularFileSync } from "../../workflow/safe-read-file.js";
import { MAX_TASK_HISTORY, readTaskHistory, type TaskHistoryRecord } from "../../workflow/task-history.js";
import { worktreeBranch } from "../../workflow/worktree.js";

const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function worktreeIndexSlug(taskId: string): string {
	const cleaned = taskId.replace(/[^A-Za-z0-9._-]/g, "-");
	return cleaned.replace(/^[-.]+/, "").slice(0, 64) || "task";
}

function statFileStamp(filePath: string): string {
	try {
		const st = statSync(filePath);
		return st.isFile() ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` : "non-file";
	} catch {
		return "missing";
	}
}

function statDirStamp(dirPath: string): string {
	try {
		const st = statSync(dirPath);
		return st.isDirectory() ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}` : "missing";
	} catch {
		return "missing";
	}
}

interface WorktreeIndexEntryCache {
	fileStamp: string;
	taskId?: string;
	branch?: string;
}

interface WorktreeIndexDirState {
	dir: string;
	dirStamp: string;
	files: string[];
	entries: Map<string, WorktreeIndexEntryCache>;
}

/**
 * Stat-cached, subprocess-free reader of `worktree-index/*.json` for `/steward view`.
 *
 * Unlike `loadWorktreesDetailed()` (which spawns `git rev-parse` and `git worktree list --porcelain -z` on every call),
 * this reader reads only the persisted worktree index files and re-parses an entry only when its `(ino, mtimeMs, ctimeMs, size)`
 * changes. When nothing changed, it returns the previously built `Map<taskId, branch>` reference directly.
 */
export function createWorktreeBranchesViewReader(
	paths: Pick<StewardPaths, "root" | "projectRoot" | "teamName">,
): () => Map<string, string> {
	const dirs: string[] = [];
	const activeIndexDir = join(paths.root, "worktree-index");
	if (paths.teamName === DEFAULT_TEAM) {
		const legacyIndexDir = join(paths.projectRoot, STEWARD_DIR, "worktree-index");
		if (legacyIndexDir !== activeIndexDir) dirs.push(legacyIndexDir);
	}
	dirs.push(activeIndexDir);

	const states: WorktreeIndexDirState[] = dirs.map((dir) => ({
		dir,
		dirStamp: "",
		files: [],
		entries: new Map(),
	}));
	let cached: Map<string, string> | undefined;

	return () => {
		let dirty = !cached;
		for (const state of states) {
			const nextDirStamp = statDirStamp(state.dir);
			if (nextDirStamp === "missing") {
				if (state.dirStamp !== "missing") {
					if (state.entries.size > 0) dirty = true;
					state.dirStamp = "missing";
					state.files = [];
					state.entries.clear();
				}
				continue;
			}
			if (nextDirStamp !== state.dirStamp) {
				state.dirStamp = nextDirStamp;
				let nextFiles: string[] = [];
				try {
					nextFiles = readdirSync(state.dir).filter((name) => name.endsWith(".json"));
				} catch {
					nextFiles = [];
				}
				state.files = nextFiles;
				const keep = new Set(nextFiles);
				for (const existing of state.entries.keys()) {
					if (!keep.has(existing)) {
						state.entries.delete(existing);
						dirty = true;
					}
				}
			}
			for (const file of state.files) {
				const filePath = join(state.dir, file);
				const nextFileStamp = statFileStamp(filePath);
				const prev = state.entries.get(file);
				if (prev && prev.fileStamp === nextFileStamp) continue;
				dirty = true;
				if (nextFileStamp === "missing" || nextFileStamp === "non-file") {
					state.entries.delete(file);
					continue;
				}
				let taskId: string | undefined;
				let branch: string | undefined;
				try {
					const text = readRegularFileSync(filePath);
					if (text !== undefined) {
						const stored = JSON.parse(text) as Record<string, unknown>;
						const rawTaskId = stored.taskId;
						const rawBase = stored.base;
						const rawBaseCommit = stored.baseCommit;
						const rawCreatedAt = stored.createdAt;
						const rawBranch = stored.branch;
						const rawKind = stored.kind;
						if (
							typeof rawTaskId === "string" &&
							`${worktreeIndexSlug(rawTaskId)}.json` === file &&
							typeof rawBase === "string" &&
							typeof rawBaseCommit === "string" &&
							COMMIT_SHA_RE.test(rawBaseCommit) &&
							typeof rawCreatedAt === "number"
						) {
							taskId = rawTaskId;
							branch =
								rawKind === "snapshot"
									? ""
									: typeof rawBranch === "string" && rawBranch
										? rawBranch
										: worktreeBranch(rawTaskId, paths.teamName);
						}
					}
				} catch {
					// Corrupt index file: cache negative entry until its stat stamp changes.
				}
				state.entries.set(file, { fileStamp: nextFileStamp, taskId, branch });
			}
		}
		if (!dirty && cached) return cached;
		const next = new Map<string, string>();
		for (const state of states) {
			for (const entry of state.entries.values()) {
				if (entry.taskId !== undefined && entry.branch !== undefined) {
					next.set(entry.taskId, entry.branch);
				}
			}
		}
		cached = next;
		return next;
	};
}

/**
 * Stat-cached view reader for `logs/task-history.jsonl` (and its legacy sibling).
 *
 * Avoids cloning, slicing, and reversing up to `MAX_TASK_HISTORY` (5,000) history records on every render frame when
 * neither file changed, and preserves the returned array reference so downstream history-tree memoization hits in O(1).
 */
export function createTaskHistoryViewReader(
	paths: Pick<StewardPaths, "root" | "taskHistory">,
	limit = MAX_TASK_HISTORY,
): () => TaskHistoryRecord[] {
	const legacyPath = legacyLogFile(paths, "task-history.jsonl");
	const checkLegacy = legacyPath !== paths.taskHistory;
	let lastStamp = "";
	let cached: TaskHistoryRecord[] = [];
	return () => {
		const stamp = checkLegacy
			? `${statFileStamp(legacyPath)}|${statFileStamp(paths.taskHistory)}`
			: statFileStamp(paths.taskHistory);
		if (stamp === lastStamp) return cached;
		lastStamp = stamp;
		cached = readTaskHistory(paths, limit).reverse();
		return cached;
	};
}

/**
 * Stat-cached view reader for `handover.json` department backlog counts.
 *
 * Re-parses `handover.json` only when its stat stamp changes, and rebuilds the filtered `Map<department, count>` only
 * when either the file or the set of vacant departments changes.
 */
export function createHandoverCountsViewReader(
	paths: StewardPaths,
): (departments: readonly Pick<Department, "name" | "manager">[]) => Map<string, number> {
	const file = handoverFile(paths);
	let lastFileStamp = "";
	let rawEntries: Array<{ department: string; count: number; vacated: string[] }> = [];
	let lastVacantKey = "";
	let cached: Map<string, number> | undefined;

	return (departments) => {
		const fileStamp = statFileStamp(file);
		let fileChanged = false;
		if (fileStamp !== lastFileStamp) {
			lastFileStamp = fileStamp;
			fileChanged = true;
			if (fileStamp === "missing" || fileStamp === "non-file") {
				rawEntries = [];
			} else {
				rawEntries = readHandoverBacklog(paths);
			}
		}
		let vacantKey = "";
		for (const dept of departments) {
			if (!dept.manager) {
				vacantKey = vacantKey ? `${vacantKey}\0${dept.name}` : dept.name;
			}
		}
		if (!fileChanged && cached && vacantKey === lastVacantKey) return cached;
		lastVacantKey = vacantKey;
		if (rawEntries.length === 0) {
			cached = new Map();
			return cached;
		}
		const vacantSet = new Set<string>();
		for (const dept of departments) {
			if (!dept.manager) vacantSet.add(dept.name);
		}
		const out = new Map<string, number>();
		for (const entry of rawEntries) {
			if (entry.count > 0 || vacantSet.has(entry.department)) {
				out.set(entry.department, entry.count);
			}
		}
		cached = out;
		return out;
	};
}

function tailUsageSignature(entry: unknown): string {
	if (!entry || typeof entry !== "object") return "";
	const rec = entry as Record<string, unknown>;
	const rawUsage =
		rec.usage ??
		(rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>).usage : undefined);
	if (!rawUsage || typeof rawUsage !== "object") return "";
	const u = rawUsage as Record<string, unknown>;
	const cost = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>).total : u.cost;
	return `${String(u.input ?? "")}:${String(u.output ?? "")}:${String(u.cacheRead ?? "")}:${String(u.cacheWrite ?? "")}:${String(u.totalTokens ?? u.total ?? "")}:${String(cost ?? "")}`;
}

/**
 * Memoizes `extractSessionUsage(entries, modelRegistry)` across frames when the session entry array has not grown,
 * switched branches, or updated its trailing usage counters.
 */
export function createSessionUsageCache(): (
	entries: readonly unknown[] | undefined,
	modelRegistry?: ModelCostRegistry,
) => { usage: MemberUsage; cost: number } | undefined {
	let hasCache = false;
	let lastLength = -1;
	let lastFirst: unknown;
	let lastTail: unknown;
	let lastTailSig = "";
	let lastRegistry: ModelCostRegistry | undefined;
	let lastResult: { usage: MemberUsage; cost: number } | undefined;

	return (entries, modelRegistry) => {
		if (!Array.isArray(entries) || entries.length === 0) {
			hasCache = true;
			lastLength = 0;
			lastFirst = undefined;
			lastTail = undefined;
			lastTailSig = "";
			lastRegistry = modelRegistry;
			lastResult = undefined;
			return undefined;
		}
		const len = entries.length;
		const first = entries[0];
		const tail = entries[len - 1];
		const tailSig = tailUsageSignature(tail);
		if (
			hasCache &&
			len === lastLength &&
			first === lastFirst &&
			tail === lastTail &&
			tailSig === lastTailSig &&
			modelRegistry === lastRegistry
		) {
			return lastResult;
		}
		const computed = extractSessionUsage(entries, modelRegistry);
		hasCache = true;
		lastLength = len;
		lastFirst = first;
		lastTail = tail;
		lastTailSig = tailSig;
		lastRegistry = modelRegistry;
		lastResult = computed;
		return computed;
	};
}
