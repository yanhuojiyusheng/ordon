/**
 * Objective per-member capability & completion profiles (`.pi/steward/teams/<name>/member-profiles.json`).
 *
 * Records only verifiable facts — familiar modules (derived from real modified/reviewed paths), completed task counts,
 * first-pass acceptance counts, cumulative rework counts, and recent completed task titles — with zero subjective scoring.
 *
 * Strip-types safe: loaded directly by Node `--experimental-strip-types` through `src/rack/member-tasks.ts`, so every
 * relative value import keeps its `.ts` suffix and pulls no heavy dependencies.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import { withPathLock } from "../project/lock.ts";
import { deriveTaskTitle, parseTaskBrief, writeScopeEntryPath } from "./brief.ts";
import { clipText, redactCommandSecrets } from "./report.ts";

export const MEMBER_PROFILES_FILENAME = "member-profiles.json";
export const PROFILE_NOT_FOUND_PREFIX = "Member profile not found: ";
export const PROFILE_DIRECT_CHAIN_PREFIX = "Direct-chain boundary: ";
const MEMBER_PROFILES_LOCK_FILE = "member-profiles.sqlite";
const MAX_STORED_MODULES = 32;
const MAX_STORED_RECENT_TASKS = 10;
const MAX_RECENT_TITLE_CHARS = 64;
const CONTAINER_DIRS = new Set(["src", "test", "tests", "lib", "app", "apps", "packages", "pkg", "modules", "internal", "cmd"]);
const IGNORED_PATH_PREFIXES = [".pi/steward", ".steward", "node_modules", ".git"];
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;
const ROOT_CONFIG_RE = /\.(?:json|ya?ml|toml|ini|lock|cjs|mjs|config\.[A-Za-z0-9]+)$/i;

export interface MemberModuleStat {
	count: number;
	lastAt: number;
}

export interface MemberRecentWork {
	taskId: string;
	title: string;
	finishedAt: number;
	reworked?: boolean;
	modules?: string[];
}

export interface MemberProfileRecord {
	name: string;
	generation: number;
	doneCount: number;
	firstPassCount: number;
	reworkCount: number;
	modules: Record<string, MemberModuleStat>;
	recentTasks: MemberRecentWork[];
	updatedAt: number;
}

export interface MemberProfilesStore {
	version: 1;
	/** Keyed by `${name}#${generation}` so rehired same-name generations never inherit a predecessor's profile. */
	profiles: Record<string, MemberProfileRecord>;
}

export interface ProfileCompletionInput {
	taskId: string;
	target: string;
	generation: number;
	title?: string;
	text?: string;
	finishedAt: number;
	reworkCount: number;
	touchedFiles?: readonly string[];
	fallbackPaths?: readonly string[];
}

export interface MemberProfileStoragePaths {
	profilesPath: string;
	lockDir: string;
	historyPaths?: readonly string[];
}

export function profileStorageOf(paths: {
	memberProfiles: string;
	locks: string;
	taskHistory: string;
	root: string;
}): MemberProfileStoragePaths {
	return {
		profilesPath: paths.memberProfiles,
		lockDir: paths.locks,
		historyPaths: [paths.taskHistory, join(paths.root, "task-history.jsonl")],
	};
}

export function profileKey(name: string, generation = 1): string {
	const cleanGen = Number.isFinite(generation) && generation >= 1 ? Math.floor(generation) : 1;
	return `${name.trim()}#${cleanGen}`;
}

function emptyStore(): MemberProfilesStore {
	return { version: 1, profiles: {} };
}

function stripLineLocator(raw: string): string {
	return raw.trim().replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/i, "");
}

/**
 * Derive a compact module name from a repo-relative path or glob pattern (e.g., `src/team/approval.ts` -> `team`,
 * `test/workflow/write-scope.test.ts` -> `workflow`, `packages/core/index.ts` -> `core`, `docs/DESIGN.md` -> `docs`).
 */
export function extractModuleFromPath(rawPath: string): string | undefined {
	const cleaned = stripLineLocator(rawPath)
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	if (!cleaned) return undefined;
	for (const ignored of IGNORED_PATH_PREFIXES) {
		if (cleaned === ignored || cleaned.startsWith(`${ignored}/`)) return undefined;
	}
	const segments = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
	if (segments.length === 0 || segments.includes("..")) return undefined;
	const first = segments[0]!;
	if (/[*?[\]]/.test(first)) return undefined;
	if (segments.length === 1) {
		if (/\.md$/i.test(first)) return "docs";
		if (ROOT_CONFIG_RE.test(first)) return "config";
		if (FILE_EXT_RE.test(first)) return "root";
		return first;
	}
	if (CONTAINER_DIRS.has(first.toLowerCase())) {
		const second = segments[1]!;
		if (/[*?[\]]/.test(second)) return first;
		// `src/index.ts` (file directly inside `src/`) -> `src`; `src/team/` or `src/team/approval.ts` -> `team`.
		if (segments.length === 2 && FILE_EXT_RE.test(second)) return first;
		return second;
	}
	return first;
}

/** Extract deduplicated module labels touched by a single task (capped at 12 per task). */
export function extractModulesFromPaths(paths: readonly string[] | undefined): string[] {
	if (!paths || paths.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of paths) {
		if (typeof raw !== "string") continue;
		const mod = extractModuleFromPath(raw);
		if (!mod) continue;
		const key = mod.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(mod);
		if (out.length >= 12) break;
	}
	return out;
}

function sanitizeModuleMap(raw: unknown): Record<string, MemberModuleStat> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const entries: Array<[string, MemberModuleStat]> = [];
	for (const [mod, stat] of Object.entries(raw as Record<string, unknown>)) {
		const cleanMod = mod.trim();
		if (!cleanMod || !stat || typeof stat !== "object" || Array.isArray(stat)) continue;
		const countRaw = (stat as { count?: unknown }).count;
		const lastAtRaw = (stat as { lastAt?: unknown }).lastAt;
		const count = typeof countRaw === "number" && Number.isFinite(countRaw) && countRaw >= 1 ? Math.floor(countRaw) : 0;
		const lastAt = typeof lastAtRaw === "number" && Number.isFinite(lastAtRaw) && lastAtRaw >= 0 ? Math.floor(lastAtRaw) : 0;
		if (count > 0) entries.push([cleanMod, { count, lastAt }]);
	}
	entries.sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]));
	const bounded: Record<string, MemberModuleStat> = {};
	for (const [mod, stat] of entries.slice(0, MAX_STORED_MODULES)) {
		bounded[mod] = stat;
	}
	return bounded;
}

function sanitizeRecentTasks(raw: unknown): MemberRecentWork[] {
	if (!Array.isArray(raw)) return [];
	const out: MemberRecentWork[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const title = typeof rec.title === "string" ? rec.title.trim() : "";
		const finishedAt = typeof rec.finishedAt === "number" && Number.isFinite(rec.finishedAt) && rec.finishedAt >= 0
			? Math.floor(rec.finishedAt)
			: 0;
		if (!taskId || !title) continue;
		const modules = Array.isArray(rec.modules)
			? rec.modules.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim()).slice(0, 6)
			: undefined;
		out.push({
			taskId,
			title: clipText(redactCommandSecrets(title), MAX_RECENT_TITLE_CHARS),
			finishedAt,
			...(rec.reworked === true ? { reworked: true } : {}),
			...(modules && modules.length > 0 ? { modules } : {}),
		});
		if (out.length >= MAX_STORED_RECENT_TASKS) break;
	}
	return out;
}

function sanitizeProfileRecord(raw: unknown): MemberProfileRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const name = typeof obj.name === "string" ? obj.name.trim() : "";
	if (!name || name === "boss") return undefined;
	const generation = typeof obj.generation === "number" && Number.isFinite(obj.generation) && obj.generation >= 1
		? Math.floor(obj.generation)
		: 1;
	const doneCount = typeof obj.doneCount === "number" && Number.isFinite(obj.doneCount) && obj.doneCount >= 0
		? Math.floor(obj.doneCount)
		: 0;
	const firstPassCount = typeof obj.firstPassCount === "number" && Number.isFinite(obj.firstPassCount) && obj.firstPassCount >= 0
		? Math.min(doneCount, Math.floor(obj.firstPassCount))
		: 0;
	const reworkCount = typeof obj.reworkCount === "number" && Number.isFinite(obj.reworkCount) && obj.reworkCount >= 0
		? Math.floor(obj.reworkCount)
		: 0;
	const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
		? Math.floor(obj.updatedAt)
		: 0;
	return {
		name,
		generation,
		doneCount,
		firstPassCount,
		reworkCount,
		modules: sanitizeModuleMap(obj.modules),
		recentTasks: sanitizeRecentTasks(obj.recentTasks),
		updatedAt,
	};
}

export type MemberProfilesStoreErrorReason = "corrupt" | "unsupported-version";

export class MemberProfilesStoreError extends Error {
	readonly reason: MemberProfilesStoreErrorReason;

	constructor(reason: MemberProfilesStoreErrorReason, message: string) {
		super(message);
		this.name = "MemberProfilesStoreError";
		this.reason = reason;
	}
}

type ParsedStore =
	| { ok: true; store: MemberProfilesStore }
	| { ok: false; reason: MemberProfilesStoreErrorReason; message: string };

function parseStoreJson(rawText: string, profilesPath: string): ParsedStore {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		return {
			ok: false,
			reason: "corrupt",
			message: `Cannot parse member profiles ${profilesPath}: ${(error as Error).message}`,
		};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, reason: "corrupt", message: `Invalid member profiles format: ${profilesPath}` };
	}
	const raw = parsed as { version?: unknown; profiles?: unknown };
	if (raw.version !== 1) {
		if (typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version > 1) {
			return {
				ok: false,
				reason: "unsupported-version",
				message: `Unsupported member profiles version ${raw.version} in ${profilesPath}; refusing to overwrite`,
			};
		}
		return { ok: false, reason: "corrupt", message: `Invalid member profiles format: ${profilesPath}` };
	}
	if (!raw.profiles || typeof raw.profiles !== "object" || Array.isArray(raw.profiles)) {
		return { ok: false, reason: "corrupt", message: `Invalid member profiles format: ${profilesPath}` };
	}
	const profiles: Record<string, MemberProfileRecord> = {};
	for (const value of Object.values(raw.profiles as Record<string, unknown>)) {
		const clean = sanitizeProfileRecord(value);
		if (!clean) continue;
		profiles[profileKey(clean.name, clean.generation)] = clean;
	}
	return { ok: true, store: { version: 1, profiles } };
}

function applyCompletionToStore(store: MemberProfilesStore, input: ProfileCompletionInput): void {
	const name = input.target.trim();
	const taskId = input.taskId.trim();
	if (!name || name === "boss" || !taskId) return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	const key = profileKey(name, generation);
	const finishedAt = Number.isFinite(input.finishedAt) && input.finishedAt >= 0 ? Math.floor(input.finishedAt) : Date.now();
	const reworkCount = Number.isFinite(input.reworkCount) && input.reworkCount > 0 ? Math.floor(input.reworkCount) : 0;
	const existing = store.profiles[key] ?? {
		name,
		generation,
		doneCount: 0,
		firstPassCount: 0,
		reworkCount: 0,
		modules: {},
		recentTasks: [],
		updatedAt: 0,
	};
	// Duplicate suppression is intentionally bounded to recentTasks (10): production callers record once after ledger commit;
	// replaying an older completion beyond this window is not supported rather than keeping an unbounded task-id set.
	if (existing.recentTasks.some((item) => item.taskId === taskId)) {
		store.profiles[key] = existing;
		return;
	}
	existing.doneCount += 1;
	if (reworkCount === 0) existing.firstPassCount += 1;
	existing.reworkCount += reworkCount;
	existing.updatedAt = Math.max(existing.updatedAt, finishedAt);

	const sourcePaths =
		input.touchedFiles && input.touchedFiles.length > 0
			? input.touchedFiles
			: input.fallbackPaths && input.fallbackPaths.length > 0
				? input.fallbackPaths
				: [];
	const modules = extractModulesFromPaths(sourcePaths);
	for (const mod of modules) {
		const prev = existing.modules[mod];
		existing.modules[mod] = {
			count: (prev?.count ?? 0) + 1,
			lastAt: Math.max(prev?.lastAt ?? 0, finishedAt),
		};
	}
	existing.modules = sanitizeModuleMap(existing.modules);

	const rawTitle = deriveTaskTitle(input.title, input.text ?? "") || input.taskId;
	const cleanTitle = clipText(redactCommandSecrets(rawTitle).replace(/\s+/g, " ").trim(), MAX_RECENT_TITLE_CHARS);
	const recentEntry: MemberRecentWork = {
		taskId: input.taskId.trim(),
		title: cleanTitle || input.taskId.trim(),
		finishedAt,
		...(reworkCount > 0 ? { reworked: true } : {}),
		...(modules.length > 0 ? { modules: modules.slice(0, 4) } : {}),
	};
	const deduped = [recentEntry, ...existing.recentTasks.filter((item) => item.taskId !== recentEntry.taskId)];
	deduped.sort((a, b) => b.finishedAt - a.finishedAt);
	existing.recentTasks = deduped.slice(0, MAX_STORED_RECENT_TASKS);
	store.profiles[key] = existing;
}

/**
 * One-time cold-start backfill from `task-history.jsonl` when `member-profiles.json` does not exist yet.
 * Once `member-profiles.json` exists on disk (even empty after a user reset), backfill never runs again.
 */
function backfillFromHistoryPaths(
	historyPaths: readonly string[] | undefined,
	excludeTaskId?: string,
): MemberProfilesStore {
	const store = emptyStore();
	if (!historyPaths || historyPaths.length === 0) return store;
	const seenTaskIds = new Set<string>(excludeTaskId ? [excludeTaskId.trim()] : []);
	const parsedRows: ProfileCompletionInput[] = [];
	for (const file of historyPaths) {
		if (!file || !existsSync(file)) continue;
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of content.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const rec = JSON.parse(line) as Record<string, unknown>;
				if (rec.outcome !== "done") continue;
				const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
				const target = typeof rec.target === "string" ? rec.target.trim() : "";
				if (!taskId || !target || target === "boss" || seenTaskIds.has(taskId)) continue;
				seenTaskIds.add(taskId);
				const generation =
					typeof rec.targetGeneration === "number" && Number.isFinite(rec.targetGeneration) && rec.targetGeneration >= 1
						? Math.floor(rec.targetGeneration)
						: 1;
				const finishedAt =
					typeof rec.finishedAt === "number" && Number.isFinite(rec.finishedAt) && rec.finishedAt >= 0
						? Math.floor(rec.finishedAt)
						: 0;
				const explicitRework =
					typeof rec.reworkCount === "number" && Number.isFinite(rec.reworkCount) && rec.reworkCount >= 0
						? Math.floor(rec.reworkCount)
						: undefined;
				const delVer =
					typeof rec.deliverableVersion === "number" && Number.isFinite(rec.deliverableVersion) && rec.deliverableVersion >= 1
						? Math.floor(rec.deliverableVersion)
						: 1;
				const reworkCount = explicitRework ?? Math.max(0, delVer - 1);
				const touchedFiles = Array.isArray(rec.touchedFiles)
					? rec.touchedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
					: undefined;
				const text = typeof rec.text === "string" ? rec.text : "";
				let fallbackPaths: string[] | undefined;
				if (!touchedFiles?.length && text) {
					const parsed = parseTaskBrief(text);
					const scopePaths = (parsed.brief.writeScope ?? [])
						.map(writeScopeEntryPath)
						.filter((p): p is string => Boolean(p));
					const combined = [...scopePaths, ...(parsed.brief.files ?? [])];
					if (combined.length > 0) fallbackPaths = combined;
				}
				parsedRows.push({
					taskId,
					target,
					generation,
					...(typeof rec.title === "string" ? { title: rec.title } : {}),
					text,
					finishedAt,
					reworkCount,
					...(touchedFiles?.length ? { touchedFiles } : {}),
					...(fallbackPaths?.length ? { fallbackPaths } : {}),
				});
			} catch {
				// Skip corrupt JSONL line.
			}
		}
	}
	parsedRows.sort((a, b) => a.finishedAt - b.finishedAt);
	for (const row of parsedRows) applyCompletionToStore(store, row);
	return store;
}

/** Read the member profile store (falling back to one-time history backfill only when `member-profiles.json` does not exist yet). */
export function readMemberProfiles(
	profilesPath: string,
	historyPaths?: readonly string[],
	options?: { excludeBackfillTaskId?: string },
): MemberProfilesStore {
	let rawText: string;
	try {
		rawText = readFileSync(profilesPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return backfillFromHistoryPaths(historyPaths, options?.excludeBackfillTaskId);
		}
		return emptyStore();
	}
	const parsed = parseStoreJson(rawText, profilesPath);
	return parsed.ok ? parsed.store : emptyStore();
}

/** Strict read used by write paths: a corrupt or future-version store must fail closed instead of being overwritten. */
function readStoreForMutation(
	profilesPath: string,
	historyPaths?: readonly string[],
	options?: { excludeBackfillTaskId?: string },
): MemberProfilesStore {
	let rawText: string;
	try {
		rawText = readFileSync(profilesPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return backfillFromHistoryPaths(historyPaths, options?.excludeBackfillTaskId);
		}
		throw new MemberProfilesStoreError(
			"corrupt",
			`Cannot read member profiles ${profilesPath}: ${(error as Error).message}`,
		);
	}
	const parsed = parseStoreJson(rawText, profilesPath);
	if (!parsed.ok) throw new MemberProfilesStoreError(parsed.reason, parsed.message);
	return parsed.store;
}

/** Convenience helper to read member profiles straight from a team state root (used by both foreground and rack subprocess). */
export function readMemberProfilesFromRoot(stewardRoot: string): MemberProfilesStore {
	return readMemberProfiles(
		join(stewardRoot, MEMBER_PROFILES_FILENAME),
		[join(stewardRoot, "logs", "task-history.jsonl"), join(stewardRoot, "task-history.jsonl")],
	);
}

/** Atomically record one completed (`outcome === "done"`) task into `member-profiles.json`. */
export function recordMemberTaskCompletion(
	storage: MemberProfileStoragePaths,
	input: ProfileCompletionInput,
): void {
	if (!input.target.trim() || input.target.trim() === "boss") return;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		// Exclude `input.taskId` from any one-time cold-start history backfill: `appendTaskHistory` runs right before this call,
		// so reading the just-appended row and then applying `input` would otherwise double-count the first completion.
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			excludeBackfillTaskId: input.taskId,
		});
		applyCompletionToStore(store, input);
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
	});
}

/**
 * Reset/clear member profiles (`target === "all"` wipes all profiles; otherwise clears every generation of that member name).
 * Leaves `task-history.jsonl` and cost metrics completely intact, and writes the JSON file so backfilled history never resurrects.
 */
export function resetMemberProfiles(
	storage: MemberProfileStoragePaths,
	target: "all" | string,
): { clearedCount: number } {
	return withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths);
		let clearedCount = 0;
		if (target === "all") {
			clearedCount = Object.keys(store.profiles).length;
			store.profiles = {};
		} else {
			const prefix = `${target.trim()}#`;
			for (const key of Object.keys(store.profiles)) {
				if (key.startsWith(prefix)) {
					delete store.profiles[key];
					clearedCount += 1;
				}
			}
		}
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
		return { clearedCount };
	});
}

export interface ProfileSubject {
	name: string;
	codename: string;
	role: string;
	department?: string;
	generation: number;
	temporary?: boolean;
	/** Optional live availability tag (`idle` / `busy` / `waiting` / `offline`). */
	liveStatus?: string;
	/** For sitting managers: aggregated module counts across all on-duty members in this department subtree (names never exposed). */
	deptModules?: Record<string, MemberModuleStat>;
}

export function topModulesList(
	modules: Record<string, MemberModuleStat> | undefined,
	limit = 4,
): Array<{ name: string; count: number; lastAt: number }> {
	if (!modules) return [];
	return Object.entries(modules)
		.filter(([, stat]) => stat.count > 0)
		.sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]))
		.slice(0, limit)
		.map(([name, stat]) => ({ name, count: stat.count, lastAt: stat.lastAt }));
}

/** Aggregate module stats across a list of `(name, generation)` members in a department subtree. */
export function aggregateDepartmentModules(
	store: MemberProfilesStore,
	members: ReadonlyArray<{ name: string; generation: number }>,
): Record<string, MemberModuleStat> {
	const totals: Record<string, MemberModuleStat> = {};
	for (const m of members) {
		const rec = store.profiles[profileKey(m.name, m.generation)];
		if (!rec) continue;
		for (const [mod, stat] of Object.entries(rec.modules)) {
			const prev = totals[mod];
			totals[mod] = {
				count: (prev?.count ?? 0) + stat.count,
				lastAt: Math.max(prev?.lastAt ?? 0, stat.lastAt),
			};
		}
	}
	return totals;
}

function moduleScore(modules: Record<string, MemberModuleStat> | undefined, queryLower: string): { count: number; lastAt: number } | undefined {
	if (!modules) return undefined;
	let bestCount = 0;
	let bestLastAt = 0;
	for (const [mod, stat] of Object.entries(modules)) {
		const lower = mod.toLowerCase();
		if (lower === queryLower || lower.includes(queryLower)) {
			bestCount += stat.count;
			if (stat.lastAt > bestLastAt) bestLastAt = stat.lastAt;
		}
	}
	return bestCount > 0 ? { count: bestCount, lastAt: bestLastAt } : undefined;
}

export interface FormatProfilesOptions {
	/** Optional module filter (matches member's own modules OR manager's `deptModules`). */
	moduleFilter?: string;
	/** Detailed single-member view (shows more modules and recent tasks). */
	detailed?: boolean;
	/** Language for CLI human output (`en` default for model-facing `get_task`). */
	lang?: "en" | "zh";
}

export function formatMemberProfilesView(
	subjects: readonly ProfileSubject[],
	store: MemberProfilesStore,
	options: FormatProfilesOptions = {},
): string {
	const lang = options.lang ?? "en";
	const detailed = options.detailed === true;
	const modQuery = options.moduleFilter?.trim();
	const modLower = modQuery?.toLowerCase();

	type Row = {
		subject: ProfileSubject;
		profile?: MemberProfileRecord;
		matchScore: number;
		matchLastAt: number;
	};
	const rows: Row[] = [];
	for (const subject of subjects) {
		const profile = store.profiles[profileKey(subject.name, subject.generation)];
		if (modLower) {
			const ownMatch = moduleScore(profile?.modules, modLower);
			const deptMatch = moduleScore(subject.deptModules, modLower);
			if (!ownMatch && !deptMatch) continue;
			rows.push({
				subject,
				profile,
				matchScore: (ownMatch?.count ?? 0) + (deptMatch?.count ?? 0),
				matchLastAt: Math.max(ownMatch?.lastAt ?? 0, deptMatch?.lastAt ?? 0),
			});
		} else {
			rows.push({
				subject,
				profile,
				matchScore: profile?.doneCount ?? 0,
				matchLastAt: profile?.updatedAt ?? 0,
			});
		}
	}

	if (modLower) {
		rows.sort((a, b) => b.matchScore - a.matchScore || b.matchLastAt - a.matchLastAt || a.subject.name.localeCompare(b.subject.name));
	}

	const header = modQuery
		? lang === "zh"
			? `[成员履历 · 模块 "${modQuery}"]`
			: `[MEMBER PROFILES · module "${modQuery}"]`
		: lang === "zh"
			? "[成员履历]"
			: "[MEMBER PROFILES]";

	if (rows.length === 0) {
		const empty = modQuery
			? lang === "zh"
				? `暂无匹配模块 "${modQuery}" 的成员完成记录。`
				: `No member profiles match module "${modQuery}".`
			: lang === "zh"
				? "暂无可查看的成员履历。"
				: "No member profiles available.";
		return `${header}\n${empty}`;
	}

	const blocks: string[] = [header];
	const modLimit = detailed ? 8 : 4;
	const recentLimit = detailed ? 5 : 1;

	for (const { subject, profile } of rows) {
		const nameTag = subject.codename && subject.codename !== subject.name
			? `${subject.name} (${subject.codename})`
			: subject.name;
		const deptTag = subject.department ? ` [dept: ${subject.department}]` : "";
		const tempTag = subject.temporary ? (lang === "zh" ? " · 临时" : " · temp") : "";
		const liveTag = subject.liveStatus ? ` · ${subject.liveStatus}` : "";
		const lines = [`${nameTag} · ${subject.role}${deptTag}${tempTag}${liveTag}`];

		const ownMods = topModulesList(profile?.modules, modLimit);
		const deptMods = subject.role === "manager" ? topModulesList(subject.deptModules, modLimit) : [];
		if (ownMods.length > 0) {
			const label = lang === "zh" ? "熟悉模块" : "modules";
			lines.push(`  ${label}: ${ownMods.map((m) => `${m.name} (${m.count})`).join(", ")}`);
		}
		if (deptMods.length > 0) {
			const label = lang === "zh" ? "部门熟悉模块" : "dept modules";
			lines.push(`  ${label}: ${deptMods.map((m) => `${m.name} (${m.count})`).join(", ")}`);
		}
		if (!profile || profile.doneCount === 0) {
			lines.push(lang === "zh" ? "  暂无已完成任务记录" : "  no completed tasks recorded yet");
		} else {
			if (lang === "zh") {
				lines.push(`  已完成: ${profile.doneCount} · 首次验收通过: ${profile.firstPassCount} · 返工次数: ${profile.reworkCount}`);
			} else {
				lines.push(`  done: ${profile.doneCount} · first-pass: ${profile.firstPassCount} · reworks: ${profile.reworkCount}`);
			}
			const recents = profile.recentTasks.slice(0, recentLimit);
			if (recents.length === 1 && !detailed) {
				const r = recents[0]!;
				const label = lang === "zh" ? "最近工作" : "recent";
				lines.push(`  ${label}: ${r.title}`);
			} else if (recents.length > 0) {
				lines.push(lang === "zh" ? "  最近工作:" : "  recent:");
				for (const r of recents) {
					const badge = r.reworked
						? lang === "zh" ? " [返工]" : " [reworked]"
						: lang === "zh" ? " [一次过]" : " [first-pass]";
					const modSuffix = r.modules?.length ? ` (${r.modules.join(", ")})` : "";
					lines.push(`    - ${r.taskId}: ${r.title}${badge}${modSuffix}`);
				}
			}
		}
		blocks.push(lines.join("\n"));
	}

	return blocks.join("\n\n");
}
