/**
 * Read-only, strip-types-safe department delivery-unit inspection & provenance-tagged formatting.
 *
 * Shared by both Host (`dept-delivery-units.ts`, `graph-query.ts`) and Rack disk queries
 * (`src/rack/member-tasks.ts`) so both sides compute identical `readyUnits`, `unknownUnits`,
 * and workflow/patch `dependencies` with canonical `PROJECT_PATHS` exclusions.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { safeHostGitEnv } from "../project/git-env.ts";
import type { GraphWorkflowHistoryRecord } from "./graph-model.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import { dirtyProjectFiles, pendingGitState, PROJECT_PATHS, verifyLinkedWorktreeGitIntegrity } from "./worktree-git-state.ts";
import type { WorktreeRecord } from "./worktree.ts";
import { simulateGitMergeTree, type IntegrationCheckVerdict } from "./worktree-integration-preview.ts";

const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
/** Upper bound for the base-side landed-evidence scans (fork point..baseHead; never an unbounded full-history walk). */
const BASE_LANDED_SCAN_LIMIT = 200;
export const ORDON_UNIT_TRAILER = "Ordon-Unit";
const ORDON_UNIT_LINE_RE = /^Ordon-Unit:\s*(\S+)\s*$/gim;
const WF_ID_RE = /\b(wf-[0-9a-f]{6,})\b/i;
const HEX_COMMIT_OID_RE = /^[0-9a-f]{40,64}$/;
const MAX_COMMIT_FACT_CACHE_ENTRIES = 4_096;
const MAX_DEPT_COMMIT_GRAPH_CACHE_ENTRIES = 128;

function getLruEntry<K, V>(map: Map<K, V>, key: K): V | undefined {
	const val = map.get(key);
	if (val === undefined) return undefined;
	map.delete(key);
	map.set(key, val);
	return val;
}

function setLruEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
	if (map.has(key)) map.delete(key);
	map.set(key, value);
	while (map.size > maxEntries) {
		const oldest = map.keys().next();
		if (oldest.done) break;
		map.delete(oldest.value);
	}
}

export interface UnitGitResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

export function runGit(
	cwd: string,
	args: readonly string[],
	input?: string,
	extraEnv?: NodeJS.ProcessEnv,
): UnitGitResult {
	const integrity = verifyLinkedWorktreeGitIntegrity(cwd);
	if (!integrity.ok) {
		return { status: null, stdout: "", stderr: integrity.reason };
	}
	try {
		const res = spawnSync("git", args, {
			cwd,
			env: safeHostGitEnv(process.env, extraEnv),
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
	ORDON_UNIT_LINE_RE.lastIndex = 0;
	let match = ORDON_UNIT_LINE_RE.exec(text);
	while (match) {
		const id = match[1]?.trim();
		if (id) ids.push(id);
		match = ORDON_UNIT_LINE_RE.exec(text);
	}
	return ids;
}

/** Canonical NUL-separated `--raw -z` output (`raw-line\0path\0...`); every mode/OID/path byte matters. */
function canonicalRawDiffZ(stdout: string): string | undefined {
	const tokens = stdout.split("\0").filter(Boolean);
	if (tokens.length === 0 || tokens.length % 2 !== 0) return undefined;
	const entries: string[] = [];
	for (let i = 0; i < tokens.length; i += 2) {
		const rawLine = (tokens[i] ?? "").replace(/^\n/, "");
		const path = tokens[i + 1] ?? "";
		if (!rawLine.startsWith(":") || !path) return undefined;
		entries.push(rawLine, path);
	}
	return entries.join("\0");
}

/** Exact raw diff of one unit commit against its first parent, plus the touched paths for path-scoped fallback. */
interface UnitRawDiffInfo {
	key: string;
	paths: string[];
}

const UNIT_RAW_DIFF_CACHE = new Map<string, { hit: UnitRawDiffInfo | undefined }>();

function unitRawDiffInfo(cwd: string, parent1: string, sha: string): UnitRawDiffInfo | undefined {
	const cacheable = HEX_COMMIT_OID_RE.test(parent1) && HEX_COMMIT_OID_RE.test(sha);
	const cacheKey = cacheable ? `${cwd}\0${parent1}\0${sha}` : "";
	if (cacheable) {
		const cached = getLruEntry(UNIT_RAW_DIFF_CACHE, cacheKey);
		if (cached !== undefined) {
			return cached.hit ? { key: cached.hit.key, paths: [...cached.hit.paths] } : undefined;
		}
	}
	const res = runGit(cwd, [
		"diff-tree",
		"-r",
		"--raw",
		"--no-renames",
		"--no-abbrev",
		"--no-commit-id",
		"-z",
		parent1,
		sha,
		"--",
		...PROJECT_PATHS,
	]);
	if (res.status !== 0) return undefined;
	const key = canonicalRawDiffZ(res.stdout);
	const entries = parseRawDiffZ(res.stdout);
	const result = !key || !entries ? undefined : { key, paths: [...new Set(entries.map((entry) => entry.path))] };
	if (cacheable) {
		setLruEntry(
			UNIT_RAW_DIFF_CACHE,
			cacheKey,
			{ hit: result ? { key: result.key, paths: [...result.paths] } : undefined },
			MAX_COMMIT_FACT_CACHE_ENTRIES,
		);
	}
	return result;
}

type Multiset = Map<string, number>;

function addToMultiset(map: Multiset, key: string): void {
	map.set(key, (map.get(key) ?? 0) + 1);
}

interface BaseLandedScan {
	diffRecency: Map<string, string>;
	pathRecency: Map<string, { sha: string; order: number }>;
}

/**
 * Exact raw-diff key -> newest forward landing commit SHA on base within the bounded `scanFrom..baseHead`
 * first-parent scan, plus the newest commit per touched path. `git patch-id` is intentionally avoided because it
 * ignores whitespace-only differences; the canonical raw diff compares modes, blob OIDs and NUL-separated paths
 * exactly. The path map lets a unit whose exact commit diff does not match (because the landing commit also changed
 * unrelated lines in the same file) still be replayed and adjudicated against `baseHead`.
 */
function collectBaseLandedScan(cwd: string, scanFrom: string, baseHead: string): BaseLandedScan {
	const out: BaseLandedScan = { diffRecency: new Map(), pathRecency: new Map() };
	if (scanFrom === baseHead) return out;
	const logRes = runGit(cwd, [
		"log",
		"--raw",
		"--no-renames",
		"--no-abbrev",
		"-z",
		"--first-parent",
		"--format=COMMIT:%H",
		"-n",
		String(BASE_LANDED_SCAN_LIMIT),
		`${scanFrom}..${baseHead}`,
		"--",
		...PROJECT_PATHS,
	]);
	if (logRes.status !== 0 || !logRes.stdout.trim()) return out;
	let pending: string[] | undefined;
	let pendingSha: string | undefined;
	let commitOrder = -1;
	let expectPath = false;
	let malformed = false;
	const flush = (): void => {
		if (pending && pendingSha && pending.length > 0) {
			const key = pending.join("\0");
			if (!out.diffRecency.has(key)) out.diffRecency.set(key, pendingSha);
		}
	};
	for (const token of logRes.stdout.split("\0").filter(Boolean)) {
		if (expectPath) {
			if (!pending || !pendingSha || !token) {
				malformed = true;
				break;
			}
			pending.push(token);
			if (!out.pathRecency.has(token)) out.pathRecency.set(token, { sha: pendingSha, order: commitOrder });
			expectPath = false;
			continue;
		}
		if (token.startsWith("COMMIT:")) {
			const sha = token.slice("COMMIT:".length).trim();
			if (!sha) {
				malformed = true;
				break;
			}
			flush();
			pending = [];
			pendingSha = sha;
			commitOrder += 1;
			continue;
		}
		const rawLine = token.startsWith("\n") ? token.slice(1) : token;
		if (!rawLine.startsWith(":") || !pending) {
			malformed = true;
			break;
		}
		pending.push(rawLine);
		expectPath = true;
	}
	flush();
	// A malformed scan is discarded entirely rather than risking a false whitespace-insensitive match.
	return malformed || expectPath ? { diffRecency: new Map(), pathRecency: new Map() } : out;
}

interface RawDiffEntry {
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	status: string;
	path: string;
	/** Destination path for `R`/`C` entries (old path stays in `path`). */
	renameTo?: string;
}

/** Parse `git diff --raw -z` (`:oldmode newmode oldoid newoid status\0path[\0newpath]\0`); exact NUL paths, renames keep the old path. */
function parseRawDiffZ(stdout: string): RawDiffEntry[] | undefined {
	const tokens = stdout.split("\u0000");
	const entries: RawDiffEntry[] = [];
	for (let i = 0; i < tokens.length; ) {
		const header = tokens[i] ?? "";
		i += 1;
		if (!header) continue;
		if (!header.startsWith(":")) return undefined;
		const fields = header.slice(1).split(" ");
		if (fields.length < 5) return undefined;
		const [oldMode = "", newMode = "", oldOid = "", newOid = "", status = ""] = fields;
		const path = tokens[i] ?? "";
		i += 1;
		if (!path) return undefined;
		let renameTo: string | undefined;
		if (status.startsWith("R") || status.startsWith("C")) {
			renameTo = tokens[i] ?? undefined;
			i += 1;
		}
		entries.push({ oldMode, newMode, oldOid, newOid, status, path, ...(renameTo ? { renameTo } : {}) });
	}
	return entries;
}

interface DiffSection {
	path: string;
	renameTo?: string;
	status: string;
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	added: string[];
	removed: string[];
	hasText: boolean;
}

/**
 * Parse a `--full-index -U0` patch into contiguous +/- blocks and pair them by file order with `--raw -z` entries.
 * Paths, modes and OIDs come only from the NUL-separated raw output (never parsed from `diff --git` headers, so
 * quoted, tab or `core.noPrefix` paths stay exact). Returns undefined when the two outputs cannot be paired.
 */
export function parseDiffSections(patchText: string, rawText: string): DiffSection[] | undefined {
	const raw = parseRawDiffZ(rawText);
	if (!raw) return undefined;
	const blocks: Array<{ added: string[]; removed: string[]; hasText: boolean }> = [];
	let current: { added: string[]; removed: string[]; hasText: boolean } | undefined;
	let inHunk = false;
	let sign = "";
	let lines: string[] = [];
	const flush = (): void => {
		if (current && sign && lines.length > 0) (sign === "+" ? current.added : current.removed).push(lines.join("\n"));
		sign = "";
		lines = [];
	};
	for (const line of patchText.split("\n")) {
		if (line.startsWith("diff --git ")) {
			flush();
			inHunk = false;
			current = { added: [], removed: [], hasText: false };
			blocks.push(current);
			continue;
		}
		if (!current) continue;
		if (line.startsWith("@@")) {
			flush();
			inHunk = true;
			continue;
		}
		if (!inHunk) continue;
		if (line.startsWith("+") || line.startsWith("-")) {
			const currentSign = line[0]!;
			if (sign && sign !== currentSign) flush();
			sign = currentSign;
			lines.push(line.slice(1));
			current.hasText = true;
		}
	}
	flush();
	if (blocks.length !== raw.length) return undefined;
	return raw.map((entry, index) => {
		const block = blocks[index]!;
		return {
			path: entry.path,
			...(entry.renameTo ? { renameTo: entry.renameTo } : {}),
			status: entry.status,
			oldMode: entry.oldMode,
			newMode: entry.newMode,
			oldOid: entry.oldOid,
			newOid: entry.newOid,
			added: block.added,
			removed: block.removed,
			hasText: block.hasText,
		};
	});
}

function rawModeOidKey(mode: string, oid: string): string | undefined {
	return oid && !/^0+$/.test(oid) ? `${mode}:${oid}` : undefined;
}

function blockLines(block: string): Multiset {
	const lines: Multiset = new Map();
	for (const line of block.split("\n")) addToMultiset(lines, line);
	return lines;
}

function addLinesToFilePool(pools: Map<string, Multiset>, path: string, block: string): void {
	let pool = pools.get(path);
	if (!pool) {
		pool = new Map();
		pools.set(path, pool);
	}
	for (const line of block.split("\n")) addToMultiset(pool, line);
}

interface MoveAssessment {
	status: "moved" | "missing" | "mixed" | "unknown";
	error?: string;
}

/**
 * Consume one required replay block from the best-covering base path line pool: only a pool with strictly more
 * than half of the block's lines (>50% multiset overlap) qualifies, choosing the highest ratio, and its matched line
 * counts are deducted (`min(needed, poolCount)`) so one moved copy cannot cover duplicate replay blocks.
 */
function consumeBlockFromPools(requiredBlock: string, pools: ReadonlyMap<string, Multiset>): boolean {
	const required = blockLines(requiredBlock);
	let total = 0;
	for (const count of required.values()) total += count;
	let bestPool: Multiset | undefined;
	let bestMatched: Multiset | undefined;
	let bestRatio = 0.5;
	for (const pool of pools.values()) {
		let matchedCount = 0;
		const matched: Multiset = new Map();
		for (const [line, count] of required) {
			const take = Math.min(count, pool.get(line) ?? 0);
			if (take > 0) {
				matched.set(line, take);
				matchedCount += take;
			}
		}
		const ratio = total > 0 ? matchedCount / total : 0;
		if (ratio > bestRatio) {
			bestPool = pool;
			bestMatched = matched;
			bestRatio = ratio;
		}
	}
	if (!bestPool || !bestMatched) return false;
	for (const [line, take] of bestMatched) {
		const remaining = (bestPool.get(line) ?? 0) - take;
		if (remaining > 0) bestPool.set(line, remaining);
		else bestPool.delete(line);
	}
	return true;
}

/** Whether a line pool covers a block with strict-majority multiset overlap (>50%). */
function poolCoversMajority(requiredBlock: string, pool: Multiset | undefined): boolean {
	if (!pool) return false;
	const required = blockLines(requiredBlock);
	let total = 0;
	let matched = 0;
	for (const [line, count] of required) {
		total += count;
		matched += Math.min(count, pool.get(line) ?? 0);
	}
	return total > 0 && matched / total > 0.5;
}

/**
 * Three-state "missing vs moved" assessment for a clean `parent1` replay that would still change `baseHead`.
 *
 * - Renames detected by `-M` (`R`/`C` raw entries) contribute source paths only: a whole new-file replay section at
 *   a renamed-away source path is filtered out (moved); renamed files never contribute raw mode+OID evidence, and
 *   their edit hunks/paths are normalized to the destination path. Any other whole new file is never covered by
 *   coincidental lines added elsewhere.
 * - Remaining replay blocks are covered purely by content: one per-path added/removed line-count pool of
 *   base-touched files (cross-hunk) with >50% line overlap; the best pool wins and its matched counts are consumed,
 *   so one moved copy cannot cover duplicate replay blocks. Replay raw blob/mode entries (binary or pure mode files)
 *   must match base-side raw mode+OID entries. Whole-file content is never read.
 * - An uncovered block is only a confident revert (missing -> clean ready) when the same path's reverse pool covers
 *   it with strict-majority overlap (added block vs base removed lines, removed block vs base added lines); without
 *   that reverse evidence the block is uncertain (unknown/mixed -> ready but blocks automatic replay), because a
 *   same-file diff anchor shift can hide a moved block's add/remove lines.
 * - All replay changes explained (and some evidence exists) -> moved; all confidently reverted -> missing; any
 *   uncertain block or a mix of moved/reverted -> mixed/unknown (blocks auto replay); any probe or parse failure ->
 *   unknown (blocks auto replay).
 */
function assessReplayMoves(cwd: string, forwardSha: string, baseHead: string, replayTree: string): MoveAssessment {
	const patchArgs = ["-c", "core.quotePath=false", "diff", "--full-index", "-U0"];
	const rawArgs = ["-c", "core.quotePath=false", "diff", "--raw", "-z", "--abbrev=40"];
	const replayPatch = runGit(cwd, [...patchArgs, "--no-renames", baseHead, replayTree, "--", ...PROJECT_PATHS]);
	const replayRaw = runGit(cwd, [...rawArgs, "--no-renames", baseHead, replayTree, "--", ...PROJECT_PATHS]);
	const basePatch = runGit(cwd, [...patchArgs, "-M", forwardSha, baseHead, "--", ...PROJECT_PATHS]);
	const baseRaw = runGit(cwd, [...rawArgs, "-M", forwardSha, baseHead, "--", ...PROJECT_PATHS]);
	if (replayPatch.status !== 0 || replayRaw.status !== 0 || basePatch.status !== 0 || baseRaw.status !== 0) {
		return { status: "unknown", error: "move assessment probe failed" };
	}
	const replaySections = parseDiffSections(replayPatch.stdout, replayRaw.stdout);
	const baseSections = parseDiffSections(basePatch.stdout, baseRaw.stdout);
	if (!replaySections || !baseSections) {
		return { status: "unknown", error: "move assessment parse failed: patch and raw entries do not pair" };
	}

	const renameSources = new Set<string>();
	const renamePaths = new Map<string, string>();
	const baseSpecialNew: Multiset = new Map();
	const baseSpecialOld: Multiset = new Map();
	const baseAddedLinesByPath = new Map<string, Multiset>();
	const baseRemovedLinesByPath = new Map<string, Multiset>();
	for (const section of baseSections) {
		const isRename = section.status.startsWith("R") || section.status.startsWith("C");
		if (isRename) {
			renameSources.add(section.path);
			if (section.renameTo) renamePaths.set(section.path, section.renameTo);
		}
		// Edit hunks of renamed files are normalized to the destination path; only non-renamed files contribute raw keys.
		const poolPath = section.renameTo ?? section.path;
		for (const block of section.added) addLinesToFilePool(baseAddedLinesByPath, poolPath, block);
		for (const block of section.removed) addLinesToFilePool(baseRemovedLinesByPath, poolPath, block);
		if (isRename || section.hasText) continue;
		const newKey = rawModeOidKey(section.newMode, section.newOid);
		const oldKey = rawModeOidKey(section.oldMode, section.oldOid);
		if (newKey) addToMultiset(baseSpecialNew, newKey);
		if (oldKey) addToMultiset(baseSpecialOld, oldKey);
	}

	const requiredAdded: Array<{ path: string; block: string }> = [];
	const requiredRemoved: Array<{ path: string; block: string }> = [];
	const requiredSpecialNew: Multiset = new Map();
	const requiredSpecialOld: Multiset = new Map();
	let filteredRenameCount = 0;
	let unmatchedNewFileCount = 0;
	for (const section of replaySections) {
		if (section.status === "A") {
			if (renameSources.has(section.path)) filteredRenameCount += 1;
			else unmatchedNewFileCount += 1;
			continue;
		}
		const path = renamePaths.get(section.path) ?? section.path;
		for (const block of section.added) requiredAdded.push({ path, block });
		for (const block of section.removed) requiredRemoved.push({ path, block });
		if (section.hasText) continue;
		const newKey = rawModeOidKey(section.newMode, section.newOid);
		const oldKey = rawModeOidKey(section.oldMode, section.oldOid);
		if (newKey) addToMultiset(requiredSpecialNew, newKey);
		if (oldKey) addToMultiset(requiredSpecialOld, oldKey);
	}

	let movedItems = filteredRenameCount;
	let missingItems = unmatchedNewFileCount;
	let uncertainItems = 0;
	for (const required of requiredAdded) {
		if (consumeBlockFromPools(required.block, baseAddedLinesByPath)) {
			movedItems += 1;
		} else if (poolCoversMajority(required.block, baseRemovedLinesByPath.get(required.path))) {
			missingItems += 1;
		} else {
			uncertainItems += 1;
		}
	}
	for (const required of requiredRemoved) {
		if (consumeBlockFromPools(required.block, baseRemovedLinesByPath)) {
			movedItems += 1;
		} else if (poolCoversMajority(required.block, baseAddedLinesByPath.get(required.path))) {
			missingItems += 1;
		} else {
			uncertainItems += 1;
		}
	}
	for (const [key, count] of requiredSpecialNew) {
		const covered = Math.min(count, baseSpecialNew.get(key) ?? 0);
		movedItems += covered;
		missingItems += count - covered;
	}
	for (const [key, count] of requiredSpecialOld) {
		const covered = Math.min(count, baseSpecialOld.get(key) ?? 0);
		movedItems += covered;
		missingItems += count - covered;
	}
	if (movedItems === 0 && missingItems === 0 && uncertainItems === 0) {
		return { status: "unknown", error: "move assessment found no replay evidence" };
	}
	if (uncertainItems > 0) {
		if (movedItems > 0 || missingItems > 0) {
			return { status: "mixed", error: "partially moved on base; automatic replay may duplicate moved content" };
		}
		return {
			status: "unknown",
			error: "base changes could not be confirmed as a revert; automatic replay may duplicate moved content",
		};
	}
	if (missingItems === 0) return { status: "moved" };
	if (movedItems === 0) return { status: "missing" };
	return { status: "mixed", error: "partially moved on base; automatic replay may duplicate moved content" };
}

export function parseNumstatZ(stdout: string): { files: number; added: number; deleted: number; touchedFiles: string[] } {
	const tokens = stdout.split("\u0000");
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

function stripDefaultOrdonSubject(subject: string): string {
	const cleaned = subject.trim();
	const m = /^ordon(?:\([^)]+\))?:\s*(?:merge\s+)?(.*)$/i.exec(cleaned);
	return (m?.[1]?.trim() || cleaned).trim();
}

export type DeliveryEvidenceConfidence = "confirmed" | "inferred" | "pending" | "unknown" | "stale";

export type DeliveryEvidenceSource =
	| "landing-receipt"
	| "branch-landing-receipt"
	| "ordon-unit-trailer"
	| "git-patch-id"
	| "git-patch-id-moved"
	| "git-log"
	| "git-merge-tree"
	| "git-patch-id-replay";

export interface DeliveryUnitEvidence {
	confidence: DeliveryEvidenceConfidence;
	source: DeliveryEvidenceSource;
	/** Relevant commit SHA (targetCommit for landed/stale evidence, or unit SHA for pending/unknown). */
	commit?: string;
	/** True when positively verified (`confirmed`, `inferred`, or confirmed `pending`); false for `stale` or `unknown`. */
	verified: boolean;
	/** Objective reason when evidence is `stale` or `unknown`. */
	reason?: string;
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
	/** Explicit delivery evidence classification and provenance (`confirmed` / `inferred` / `pending` / `unknown` / `stale`). */
	evidence?: DeliveryUnitEvidence;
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
const UNIT_NUMSTAT_CACHE = new Map<string, { files: number; added: number; deleted: number; touchedFiles: string[] }>();
const MERGE_TREE_SIM_CACHE = new Map<string, ReturnType<typeof simulateGitMergeTree>>();

function cachedUnitNumstat(
	targetDir: string,
	parent1: string,
	sha: string,
): { files: number; added: number; deleted: number; touchedFiles: string[] } {
	const cacheable = HEX_COMMIT_OID_RE.test(parent1) && HEX_COMMIT_OID_RE.test(sha);
	const cacheKey = cacheable ? `${targetDir}\0${parent1}\0${sha}` : "";
	if (cacheable) {
		const cached = getLruEntry(UNIT_NUMSTAT_CACHE, cacheKey);
		if (cached) return { ...cached, touchedFiles: [...cached.touchedFiles] };
	}
	const numstatRes = runGit(targetDir, ["diff", "--numstat", "-z", parent1, sha, "--", ...PROJECT_PATHS]);
	if (numstatRes.status !== 0) {
		return { files: 0, added: 0, deleted: 0, touchedFiles: [] };
	}
	const parsed = parseNumstatZ(numstatRes.stdout);
	if (cacheable) {
		setLruEntry(
			UNIT_NUMSTAT_CACHE,
			cacheKey,
			{ ...parsed, touchedFiles: [...parsed.touchedFiles] },
			MAX_COMMIT_FACT_CACHE_ENTRIES,
		);
	}
	return parsed;
}

function cachedSimulateGitMergeTree(
	targetDir: string,
	baseCommit: string,
	branchCommit: string,
	mergeBase?: string,
): ReturnType<typeof simulateGitMergeTree> {
	const cacheable =
		HEX_COMMIT_OID_RE.test(baseCommit) &&
		HEX_COMMIT_OID_RE.test(branchCommit) &&
		(mergeBase === undefined || HEX_COMMIT_OID_RE.test(mergeBase));
	const cacheKey = cacheable ? `${targetDir}\0${baseCommit}\0${branchCommit}\0${mergeBase ?? ""}` : "";
	if (cacheable) {
		const cached = getLruEntry(MERGE_TREE_SIM_CACHE, cacheKey);
		if (cached) {
			return cached.verdict === "conflict"
				? { ...cached, conflictingFiles: [...cached.conflictingFiles] }
				: { ...cached };
		}
	}
	const sim = simulateGitMergeTree(targetDir, baseCommit, branchCommit, mergeBase);
	if (cacheable && sim.verdict !== "unknown") {
		setLruEntry(
			MERGE_TREE_SIM_CACHE,
			cacheKey,
			sim.verdict === "conflict"
				? { ...sim, conflictingFiles: [...sim.conflictingFiles] }
				: { ...sim },
			MAX_COMMIT_FACT_CACHE_ENTRIES,
		);
	}
	return sim;
}

export interface CachedDeptCommitGraphEntry {
	wfSnapshots: Array<[string, string]>;
	readyUnits: DepartmentDeliveryUnit[];
	landedUnits: DepartmentDeliveryUnit[];
	dependencies: DepartmentDependencyEdge[];
	independentUnits: string[];
	unknownUnits?: string[];
}

export interface PrimedDepartmentInspectEntry {
	commitGraphKey: string;
	summaryOnly: boolean;
	graph: CachedDeptCommitGraphEntry;
	deptPath: string;
	baseHead: string;
	deptHead: string;
	dirtyWorkingTree?: DepartmentDeliveryReport["dirtyWorkingTree"];
}

const DEPT_COMMIT_GRAPH_CACHE = new Map<string, CachedDeptCommitGraphEntry>();
const DEPT_SUMMARY_CACHE = new Map<string, CachedDeptCommitGraphEntry>();
const PROBE_COMMIT_TREE_CACHE = new Map<string, string>();
const RECENT_DIRTY_MEMO_TTL_MS = 250;
const RECENT_DIRTY_WORKING_TREE_CACHE = new Map<
	string,
	{
		baseHead: string;
		deptHead: string;
		sampledAtMs: number;
		value: DepartmentDeliveryReport["dirtyWorkingTree"] | undefined;
	}
>();

const DETERMINISTIC_PROBE_GIT_ENV: NodeJS.ProcessEnv = {
	GIT_AUTHOR_NAME: "ordon",
	GIT_AUTHOR_EMAIL: "ordon@local",
	GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
	GIT_COMMITTER_NAME: "ordon",
	GIT_COMMITTER_EMAIL: "ordon@local",
	GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
};

function cachedProbeCommitTree(
	targetDir: string,
	treeSha: string,
	parentCommit: string,
	unitId: string,
): string | undefined {
	const cacheable = HEX_COMMIT_OID_RE.test(treeSha) && HEX_COMMIT_OID_RE.test(parentCommit);
	const cacheKey = cacheable ? `${targetDir}\0${treeSha}\0${parentCommit}\0${unitId}` : "";
	if (cacheable) {
		const hit = getLruEntry(PROBE_COMMIT_TREE_CACHE, cacheKey);
		if (hit) return hit;
	}
	const res = runGit(
		targetDir,
		["commit-tree", treeSha, "-p", parentCommit, "-m", `dep-probe:${unitId}`],
		undefined,
		DETERMINISTIC_PROBE_GIT_ENV,
	);
	const oid = res.status === 0 ? res.stdout.trim() : "";
	if (!oid) return undefined;
	if (cacheable && HEX_COMMIT_OID_RE.test(oid)) {
		setLruEntry(PROBE_COMMIT_TREE_CACHE, cacheKey, oid, MAX_COMMIT_FACT_CACHE_ENTRIES);
	}
	return oid;
}

const BATCH_COMMIT_HEADER_RE = /^(?:\r?\n)*COMMIT:([0-9a-f]{40,64})$/;

interface ParsedFirstParentCommit {
	sha: string;
	parents: string[];
	parent1: string;
	subject: string;
	body: string;
}

function batchPrepopulateDepartmentFacts(
	targetDir: string,
	baseHead: string,
	deptHead: string,
	records: readonly ParsedFirstParentCommit[],
	needRawDiff: boolean,
): Map<string, boolean> {
	const baseAncestors = new Map<string, boolean>();
	if (records.length === 0) return baseAncestors;

	const parentBySha = new Map<string, string>();
	let missingNumstat = 0;
	let missingRawDiff = 0;
	const nonFirstParents = new Set<string>();
	for (const rec of records) {
		for (let i = 1; i < rec.parents.length; i += 1) {
			const p = rec.parents[i]!;
			if (HEX_COMMIT_OID_RE.test(p)) nonFirstParents.add(p);
		}
		if (HEX_COMMIT_OID_RE.test(rec.parent1) && HEX_COMMIT_OID_RE.test(rec.sha)) {
			parentBySha.set(rec.sha, rec.parent1);
			const key = `${targetDir}\0${rec.parent1}\0${rec.sha}`;
			if (!UNIT_NUMSTAT_CACHE.has(key)) missingNumstat += 1;
			if (needRawDiff && !UNIT_RAW_DIFF_CACHE.has(key)) missingRawDiff += 1;
		}
	}

	if (nonFirstParents.size >= 2) {
		const candidateList = [...nonFirstParents];
		const revRes = runGit(targetDir, ["rev-list", "--no-walk", ...candidateList, "--not", baseHead]);
		if (revRes.status === 0) {
			const notAncestors = new Set(
				revRes.stdout
					.trim()
					.split(/\r?\n/)
					.map((s) => s.trim())
					.filter(Boolean),
			);
			for (const p of candidateList) {
				baseAncestors.set(p, !notAncestors.has(p));
			}
		}
	}

	if (missingNumstat >= 2) {
		const numRes = runGit(targetDir, [
			"log",
			"--first-parent",
			"-m",
			"--numstat",
			"-z",
			"--format=COMMIT:%H",
			`${baseHead}..${deptHead}`,
			"--",
			...PROJECT_PATHS,
		]);
		if (numRes.status === 0) {
			const seenShas = new Set<string>();
			let currentSha: string | undefined;
			let currentTokens: string[] = [];
			const flushNum = (): void => {
				if (!currentSha) return;
				const p1 = parentBySha.get(currentSha);
				if (p1) {
					seenShas.add(currentSha);
					const parsed = currentTokens.length > 0
						? parseNumstatZ(`${currentTokens.join("\0")}\0`)
						: { files: 0, added: 0, deleted: 0, touchedFiles: [] };
					setLruEntry(
						UNIT_NUMSTAT_CACHE,
						`${targetDir}\0${p1}\0${currentSha}`,
						{ ...parsed, touchedFiles: [...parsed.touchedFiles] },
						MAX_COMMIT_FACT_CACHE_ENTRIES,
					);
				}
			};
			for (const tok of numRes.stdout.split("\0")) {
				if (!tok) continue;
				const m = BATCH_COMMIT_HEADER_RE.exec(tok);
				if (m) {
					flushNum();
					currentSha = m[1]!;
					currentTokens = [];
					continue;
				}
				if (currentSha) {
					currentTokens.push(currentTokens.length === 0 ? tok.replace(/^\r?\n/, "") : tok);
				}
			}
			flushNum();
			for (const [sha, p1] of parentBySha) {
				const key = `${targetDir}\0${p1}\0${sha}`;
				if (!seenShas.has(sha) && !UNIT_NUMSTAT_CACHE.has(key)) {
					setLruEntry(
						UNIT_NUMSTAT_CACHE,
						key,
						{ files: 0, added: 0, deleted: 0, touchedFiles: [] },
						MAX_COMMIT_FACT_CACHE_ENTRIES,
					);
				}
			}
		}
	}

	if (needRawDiff && missingRawDiff >= 2) {
		const rawRes = runGit(targetDir, [
			"log",
			"--first-parent",
			"-m",
			"--raw",
			"--no-renames",
			"--no-abbrev",
			"-z",
			"--format=COMMIT:%H",
			`${baseHead}..${deptHead}`,
			"--",
			...PROJECT_PATHS,
		]);
		if (rawRes.status === 0) {
			const seenShas = new Set<string>();
			let currentSha: string | undefined;
			let currentTokens: string[] = [];
			const flushRaw = (): void => {
				if (!currentSha) return;
				const p1 = parentBySha.get(currentSha);
				if (p1) {
					seenShas.add(currentSha);
					const joined = currentTokens.length > 0 ? `${currentTokens.join("\0")}\0` : "";
					const key = joined ? canonicalRawDiffZ(joined) : undefined;
					const entries = joined ? parseRawDiffZ(joined) : undefined;
					const hit =
						key && entries
							? { key, paths: [...new Set(entries.map((entry) => entry.path))] }
							: undefined;
					setLruEntry(
						UNIT_RAW_DIFF_CACHE,
						`${targetDir}\0${p1}\0${currentSha}`,
						{ hit },
						MAX_COMMIT_FACT_CACHE_ENTRIES,
					);
				}
			};
			for (const tok of rawRes.stdout.split("\0")) {
				if (!tok) continue;
				const m = BATCH_COMMIT_HEADER_RE.exec(tok);
				if (m) {
					flushRaw();
					currentSha = m[1]!;
					currentTokens = [];
					continue;
				}
				if (currentSha) {
					currentTokens.push(currentTokens.length === 0 ? tok.replace(/^\r?\n/, "") : tok);
				}
			}
			flushRaw();
			for (const [sha, p1] of parentBySha) {
				const key = `${targetDir}\0${p1}\0${sha}`;
				if (!seenShas.has(sha) && !UNIT_RAW_DIFF_CACHE.has(key)) {
					setLruEntry(UNIT_RAW_DIFF_CACHE, key, { hit: undefined }, MAX_COMMIT_FACT_CACHE_ENTRIES);
				}
			}
		}
	}

	return baseAncestors;
}

function cloneDeliveryUnit(u: DepartmentDeliveryUnit): DepartmentDeliveryUnit {
	return {
		...u,
		contributors: [...u.contributors],
		touchedFiles: [...u.touchedFiles],
		...(u.evidence ? { evidence: { ...u.evidence } } : {}),
		requires: [...u.requires],
		conflictsWithBase: [...u.conflictsWithBase],
	};
}

function fingerprintDepartmentLandings(landings: WorktreeRecord["landings"]): string {
	if (!Array.isArray(landings) || landings.length === 0) return "";
	return landings
		.map((l) =>
			l
				? `${l.unitId ?? ""}\x1f${l.sourceCommit ?? ""}\x1f${l.targetCommit ?? ""}\x1f${l.scope ?? ""}`
				: "",
		)
		.join("\x1e");
}

function snapshotWfHistoryRecord(hist: GraphWorkflowHistoryRecord | undefined): string {
	if (!hist) return "none";
	const edges = hist.topology?.edges ? hist.topology.edges.map((e) => `${e.from}->${e.to}`) : [];
	return JSON.stringify([hist.name ?? "", hist.contributors ?? [], edges]);
}

function inspectDepartmentDirtyWorkingTree(
	deptPath: string,
): DepartmentDeliveryReport["dirtyWorkingTree"] | undefined {
	if (!existsSync(deptPath)) return undefined;
	const deptPending = pendingGitState(deptPath);
	const deptDirty = dirtyProjectFiles(deptPath);
	if (!deptPending && deptDirty.ok && deptDirty.files.length === 0) return undefined;
	return {
		...(deptPending ? { pendingGitKind: deptPending.kind } : {}),
		files: deptDirty.ok ? deptDirty.files : [],
		more: deptDirty.ok ? deptDirty.more : 0,
		...(!deptDirty.ok ? { unreadable: true } : {}),
	};
}

export function isCleanSyncMergeCommit(
	targetDir: string,
	sha: string,
	parents: readonly string[],
	baseHead: string,
	precomputedBaseAncestors?: ReadonlyMap<string, boolean>,
): boolean {
	if (parents.length < 2) return false;
	const baseSideParents = parents
		.slice(1)
		.filter((p) => {
			const cached = precomputedBaseAncestors?.get(p);
			if (cached !== undefined) return cached;
			return runGit(targetDir, ["merge-base", "--is-ancestor", p, baseHead]).status === 0;
		});
	if (baseSideParents.length === 0) return false;
	const syncTree = gitTrim(targetDir, ["rev-parse", "--verify", `${sha}^{tree}`]);
	if (!syncTree) return false;
	const parent1 = parents[0]!;
	for (const baseParent of baseSideParents) {
		const baseParentTree = gitTrim(targetDir, ["rev-parse", "--verify", `${baseParent}^{tree}`]);
		if (baseParentTree && syncTree === baseParentTree) return true;
		const autoMerge = cachedSimulateGitMergeTree(targetDir, parent1, baseParent);
		if (autoMerge.verdict === "clean" && autoMerge.treeSha === syncTree) return true;
	}
	return false;
}

export function resolveDepartmentInspectRefs(
	targetDir: string,
	deptRecord: Pick<WorktreeRecord, "path" | "branch">,
): { baseBranch: string; baseHead?: string; deptHead?: string; combinedProbeHit: boolean } {
	const deptRef = deptRecord.branch ? `refs/heads/${deptRecord.branch}` : undefined;
	let baseBranch: string | undefined;
	let baseHead: string | undefined;
	let deptHead: string | undefined;
	let combinedProbeHit = false;
	if (deptRef) {
		// `--abbrev-ref` in `git rev-parse` affects every subsequent revision argument (turning peeled `^{commit}` specs into empty lines),
		// so commit-peeled OIDs must precede `--abbrev-ref HEAD`.
		const combined = runGit(targetDir, ["rev-parse", "HEAD^{commit}", `${deptRef}^{commit}`, "--abbrev-ref", "HEAD"]);
		if (combined.status === 0) {
			const lines = combined.stdout.trim().split(/\r?\n/).map((line) => line.trim());
			if (
				lines.length === 3 &&
				HEX_COMMIT_OID_RE.test(lines[0] ?? "") &&
				HEX_COMMIT_OID_RE.test(lines[1] ?? "") &&
				Boolean(lines[2])
			) {
				baseHead = lines[0];
				deptHead = lines[1];
				baseBranch = lines[2];
				combinedProbeHit = true;
			}
		}
	}
	if (!baseBranch) {
		baseBranch = gitTrim(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "HEAD";
	}
	if (!baseHead) {
		baseHead = gitTrim(targetDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
	}
	if (!deptHead) {
		deptHead =
			(deptRef ? gitTrim(targetDir, ["rev-parse", "--verify", `${deptRef}^{commit}`]) : undefined) ??
			(existsSync(deptRecord.path) ? gitTrim(deptRecord.path, ["rev-parse", "--verify", "HEAD^{commit}"]) : undefined);
	}
	return { baseBranch, baseHead, deptHead, combinedProbeHit };
}

export function inspectDepartmentDeliveryUnits(options: {
	targetDir: string;
	deptRecord: Pick<WorktreeRecord, "taskId" | "path" | "branch" | "landings">;
	departmentName: string;
	wfHistory?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
	/** Skip pairwise `git merge-tree` / `commit-tree` patch-dependency solving when caller only needs unit counts/IDs. */
	skipDependencyProbe?: boolean;
}): DepartmentDeliveryReport {
	const { targetDir, deptRecord, departmentName, wfHistory, skipDependencyProbe = false } = options;
	const { baseBranch, baseHead, deptHead } = resolveDepartmentInspectRefs(targetDir, deptRecord);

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

	const commitGraphKey = buildDepartmentCommitGraphKey(
		targetDir,
		departmentName,
		deptRecord,
		baseBranch,
		baseHead,
		deptHead,
	);
	const cachedFull = getLruEntry(DEPT_COMMIT_GRAPH_CACHE, commitGraphKey);
	const cachedGraph =
		cachedFull ?? (skipDependencyProbe ? getLruEntry(DEPT_SUMMARY_CACHE, commitGraphKey) : undefined);
	if (
		cachedGraph &&
		cachedGraph.wfSnapshots.every(([wfId, snap]) => snapshotWfHistoryRecord(wfHistory?.get(wfId)) === snap)
	) {
		const dirtyMemo = RECENT_DIRTY_WORKING_TREE_CACHE.get(deptRecord.path);
		let dirtyWorkingTree: DepartmentDeliveryReport["dirtyWorkingTree"] | undefined;
		if (
			dirtyMemo &&
			dirtyMemo.baseHead === baseHead &&
			dirtyMemo.deptHead === deptHead &&
			Date.now() - dirtyMemo.sampledAtMs <= RECENT_DIRTY_MEMO_TTL_MS
		) {
			RECENT_DIRTY_WORKING_TREE_CACHE.delete(deptRecord.path);
			dirtyWorkingTree = dirtyMemo.value
				? { ...dirtyMemo.value, files: [...dirtyMemo.value.files] }
				: undefined;
		} else {
			if (dirtyMemo) RECENT_DIRTY_WORKING_TREE_CACHE.delete(deptRecord.path);
			dirtyWorkingTree = inspectDepartmentDirtyWorkingTree(deptRecord.path);
		}
		return {
			ok: true,
			department: departmentName,
			deptWorktreeId: deptRecord.taskId,
			deptBranch: deptRecord.branch,
			baseBranch,
			baseHead,
			deptHead,
			readyUnits: cachedGraph.readyUnits.map(cloneDeliveryUnit),
			landedUnits: cachedGraph.landedUnits.map(cloneDeliveryUnit),
			dependencies: cachedGraph.dependencies.map((d) => ({ ...d })),
			independentUnits: [...cachedGraph.independentUnits],
			...(cachedGraph.unknownUnits && cachedGraph.unknownUnits.length > 0
				? { unknownUnits: [...cachedGraph.unknownUnits] }
				: {}),
			...(dirtyWorkingTree ? { dirtyWorkingTree } : {}),
		};
	}

	const verifiedLandingsByUnitId = new Map<string, Array<{ sourceCommit: string; targetCommit: string }>>();
	const verifiedLandedBySourceCommit = new Map<string, string>();
	const verifiedSourcesByTargetCommit = new Map<string, Set<string>>();
	const verifiedBranchLandings: Array<{ sourceCommit: string; targetCommit: string }> = [];
	const staleLandingByUnitId = new Map<string, string>();
	const staleLandingBySourceCommit = new Map<string, string>();
	if (Array.isArray(deptRecord.landings) && deptRecord.landings.length > 0) {
		const ancestorCache = new Map<string, boolean>();
		for (const landing of deptRecord.landings) {
			if (!landing?.targetCommit || !landing.sourceCommit) continue;
			let stillOnBase = ancestorCache.get(landing.targetCommit);
			if (stillOnBase === undefined) {
				stillOnBase = runGit(targetDir, ["merge-base", "--is-ancestor", landing.targetCommit, baseHead]).status === 0;
				ancestorCache.set(landing.targetCommit, stillOnBase);
			}
			if (!stillOnBase) {
				staleLandingBySourceCommit.set(landing.sourceCommit, landing.targetCommit);
				if (landing.unitId && landing.scope !== "branch") {
					staleLandingByUnitId.set(landing.unitId, landing.targetCommit);
				}
				continue;
			}
			verifiedLandedBySourceCommit.set(landing.sourceCommit, landing.targetCommit);
			let targetSources = verifiedSourcesByTargetCommit.get(landing.targetCommit);
			if (!targetSources) {
				targetSources = new Set<string>();
				verifiedSourcesByTargetCommit.set(landing.targetCommit, targetSources);
			}
			targetSources.add(landing.sourceCommit);
			if (landing.unitId && landing.scope !== "branch") {
				const list = verifiedLandingsByUnitId.get(landing.unitId) ?? [];
				list.push({ sourceCommit: landing.sourceCommit, targetCommit: landing.targetCommit });
				verifiedLandingsByUnitId.set(landing.unitId, list);
			}
			if (landing.scope === "branch") {
				verifiedBranchLandings.push({ sourceCommit: landing.sourceCommit, targetCommit: landing.targetCommit });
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
	const trailerLandedByUnitId = new Map<string, string[]>();
	if (baseScanFrom && baseScanFrom !== baseHead) {
		const baseBodies = runGit(targetDir, [
			"log",
			"--format=%H%x1f%B%x1e",
			"-n",
			String(BASE_LANDED_SCAN_LIMIT),
			`${baseScanFrom}..${baseHead}`,
		]);
		if (baseBodies.status === 0) {
			for (const entry of baseBodies.stdout.split("\x1e")) {
				const trimmed = entry.trim();
				if (!trimmed) continue;
				const sepIdx = trimmed.indexOf("\x1f");
				if (sepIdx <= 0) continue;
				const commitSha = trimmed.slice(0, sepIdx).trim();
				const msgBody = trimmed.slice(sepIdx + 1);
				if (!commitSha) continue;
				for (const id of extractUnitTrailers(msgBody)) {
					const list = trailerLandedByUnitId.get(id) ?? [];
					if (!list.includes(commitSha)) list.push(commitSha);
					trailerLandedByUnitId.set(id, list);
				}
			}
		}
	}
	const baseLandedScan = baseScanFrom
		? collectBaseLandedScan(targetDir, baseScanFrom, baseHead)
		: { diffRecency: new Map<string, string>(), pathRecency: new Map<string, { sha: string; order: number }>() };
	const commitTreeCache = new Map<string, string | null>();
	const resolveCommitTree = (commitSha: string): string | undefined => {
		if (commitTreeCache.has(commitSha)) return commitTreeCache.get(commitSha) ?? undefined;
		const tree = gitTrim(targetDir, ["rev-parse", "--verify", `${commitSha}^{tree}`]);
		commitTreeCache.set(commitSha, tree ?? null);
		return tree;
	};
	const baseHeadTree = resolveCommitTree(baseHead);
	const isAncestorCommit = (maybeAncestor: string, descendant: string): boolean =>
		runGit(targetDir, ["merge-base", "--is-ancestor", maybeAncestor, descendant]).status === 0;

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
	const referencedWfIds = new Set<string>();
	let hasTransientProbeFailure = false;
	const parsedRecords: ParsedFirstParentCommit[] = [];
	for (const raw of logRes.stdout.split("\x1e")) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const fields = trimmed.split("\x1f");
		const sha = fields[0]?.trim() ?? "";
		const parents = (fields[1] ?? "").trim().split(/\s+/).filter(Boolean);
		const subject = (fields[2] ?? "").trim();
		const body = (fields[3] ?? "").trim();
		if (!sha || parents.length === 0) continue;
		parsedRecords.push({ sha, parents, parent1: parents[0]!, subject, body });
	}
	const needRawDiff = baseLandedScan.diffRecency.size > 0 || baseLandedScan.pathRecency.size > 0;
	const precomputedBaseAncestors = batchPrepopulateDepartmentFacts(
		targetDir,
		baseHead,
		deptHead,
		parsedRecords,
		needRawDiff,
	);
	for (const rec of parsedRecords) {
		const { sha, parents, parent1, subject, body } = rec;
		const shortSha = sha.slice(0, 7);
		const isMergeCommit = parents.length >= 2;
		// Clean sync merge: drop it entirely (neither ready nor landed, never a false CONFLICT). A failed probe
		// conservatively keeps the commit, and a conflict-resolving sync (tree != automatic merge tree) stays.
		if (isCleanSyncMergeCommit(targetDir, sha, parents, baseHead, precomputedBaseAncestors)) continue;

		const trailers = extractUnitTrailers(body);
		const subjectWf = WF_ID_RE.exec(subject)?.[1];
		const rawUnitId = trailers[0] ?? subjectWf ?? shortSha;
		const unitId = usedUnitIds.has(rawUnitId) ? shortSha : rawUnitId;
		usedUnitIds.add(unitId);

		const wfId = rawUnitId.startsWith("wf-") ? rawUnitId : undefined;
		if (wfId) referencedWfIds.add(wfId);
		const hist = wfId ? wfHistory?.get(wfId) : undefined;
		const title = redactCommandSecrets(hist?.name?.trim() || stripDefaultOrdonSubject(subject));
		const contributors = hist?.contributors ? [...hist.contributors] : [];

		const stat = cachedUnitNumstat(targetDir, parent1, sha);
		if (stat.files === 0 && !trailers.length && !wfId) continue;

		let moveUnknownReason: string | undefined;
		let landed = false;
		let evidence: DeliveryUnitEvidence | undefined;

		// Verify whether `sha`'s tree delta is already contained in a candidate target commit (or `baseHead`).
		// Used when a landing receipt or trailer matches by `unitId` alone with a different commit SHA so round-2
		// rework commits reusing the same `wfId` are never mistakenly marked as already landed.
		const coverageCache = new Map<string, boolean>();
		const isUnitDeltaCoveredBy = (candidateCommit: string): boolean => {
			const cached = coverageCache.get(candidateCommit);
			if (cached !== undefined) return cached;
			const commitTree = resolveCommitTree(candidateCommit);
			if (!commitTree) {
				coverageCache.set(candidateCommit, false);
				return false;
			}
			const sim = cachedSimulateGitMergeTree(targetDir, candidateCommit, sha, parent1);
			const covered = sim.verdict === "clean" && sim.treeSha === commitTree;
			coverageCache.set(candidateCommit, covered);
			return covered;
		};

		const exactReceiptTarget = verifiedLandedBySourceCommit.get(sha);
		if (exactReceiptTarget) {
			landed = true;
			evidence = {
				confidence: "confirmed",
				source: "landing-receipt",
				commit: exactReceiptTarget,
				verified: true,
			};
		}
		if (!landed) {
			const exactKeyReceipts = verifiedLandingsByUnitId.get(sha) ?? verifiedLandingsByUnitId.get(shortSha);
			let unitReceiptTarget = exactKeyReceipts?.[0]?.targetCommit;
			if (!unitReceiptTarget) {
				for (const receipt of verifiedLandingsByUnitId.get(unitId) ?? []) {
					if (receipt.sourceCommit === sha) {
						unitReceiptTarget = receipt.targetCommit;
						break;
					}
					if (isAncestorCommit(receipt.targetCommit, sha)) {
						// `sha` was committed after `receipt.targetCommit` was synced in; only treat as landed if no-op on base.
						if (isUnitDeltaCoveredBy(baseHead)) {
							unitReceiptTarget = receipt.targetCommit;
							break;
						}
						continue;
					}
					if (
						isAncestorCommit(sha, receipt.sourceCommit) ||
						isUnitDeltaCoveredBy(receipt.targetCommit) ||
						isUnitDeltaCoveredBy(baseHead)
					) {
						unitReceiptTarget = receipt.targetCommit;
						break;
					}
				}
			}
			if (unitReceiptTarget) {
				landed = true;
				evidence = {
					confidence: "confirmed",
					source: "landing-receipt",
					commit: unitReceiptTarget,
					verified: true,
				};
			}
		}
		if (!landed) {
			const exactTrailerTargets = trailerLandedByUnitId.get(sha) ?? trailerLandedByUnitId.get(shortSha);
			let trailerTarget = exactTrailerTargets?.[0];
			if (!trailerTarget) {
				for (const candidateTarget of trailerLandedByUnitId.get(unitId) ?? []) {
					// A commit created strictly after `candidateTarget` was merged/synced into the department branch
					// (e.g. round-2 rework reusing the same `Ordon-Unit` trailer) cannot have been landed by its own ancestor.
					if (isAncestorCommit(candidateTarget, sha)) {
						if (isUnitDeltaCoveredBy(baseHead)) {
							trailerTarget = candidateTarget;
							break;
						}
						continue;
					}
					// If landing receipts already record which source commit(s) produced `candidateTarget`, require `sha`
					// to match/precede one of those source commits or have its tree delta covered by `candidateTarget`/`baseHead`.
					const knownSources = verifiedSourcesByTargetCommit.get(candidateTarget);
					if (knownSources) {
						let matchesReceipt = knownSources.has(sha);
						if (!matchesReceipt) {
							for (const src of knownSources) {
								if (isAncestorCommit(sha, src)) {
									matchesReceipt = true;
									break;
								}
							}
						}
						if (matchesReceipt || isUnitDeltaCoveredBy(candidateTarget) || isUnitDeltaCoveredBy(baseHead)) {
							trailerTarget = candidateTarget;
							break;
						}
						continue;
					}
					trailerTarget = candidateTarget;
					break;
				}
			}
			if (trailerTarget) {
				landed = true;
				evidence = {
					confidence: "confirmed",
					source: "ordon-unit-trailer",
					commit: trailerTarget,
					verified: true,
				};
			}
		}
		if (!landed && verifiedBranchLandings.length > 0) {
			for (const branchLanding of verifiedBranchLandings) {
				if (runGit(targetDir, ["merge-base", "--is-ancestor", sha, branchLanding.sourceCommit]).status === 0) {
					landed = true;
					evidence = {
						confidence: "confirmed",
						source: "branch-landing-receipt",
						commit: branchLanding.targetCommit,
						verified: true,
					};
					break;
				}
			}
		}
		if (!landed && (baseLandedScan.diffRecency.size > 0 || baseLandedScan.pathRecency.size > 0) && stat.files > 0) {
			const unitDiff = unitRawDiffInfo(targetDir, parent1, sha);
			const exactSha = unitDiff ? baseLandedScan.diffRecency.get(unitDiff.key) : undefined;
			let pathMatch: { sha: string; order: number } | undefined;
			if (unitDiff && !exactSha) {
				for (const path of unitDiff.paths) {
					const hit = baseLandedScan.pathRecency.get(path);
					if (hit && (!pathMatch || hit.order < pathMatch.order)) pathMatch = hit;
				}
			}
			const forwardSha = exactSha ?? pathMatch?.sha;
			if (unitDiff && forwardSha) {
				// Exact raw-diff or path-scoped evidence only (no trailer/landing identity): the same patch bytes may have
				// landed on base and later been reverted, moved, or committed together with unrelated same-file lines. Replay
				// the unit with its parent1 three-way base (one replay per unit, never a git call per historical path change):
				// - clean replay identical to baseHead -> landed (inferred);
				// - clean replay that would change baseHead -> assess missing vs moved: all moved keeps landed (inferred),
				//   all reverted/missing stays ready (normal auto-merge), uncertainty blocks auto-replay as unknown;
				// - conflict/unknown replay -> NOT landed: the landing copy was later modified (or cannot be verified), so the
				//   unit stays ready/unknown and automatic replay is blocked instead of silently dropping its content.
				const replay = cachedSimulateGitMergeTree(targetDir, baseHead, sha, parent1);
				if (replay.verdict === "clean") {
					if (!baseHeadTree) {
						hasTransientProbeFailure = true;
						moveUnknownReason = "cannot resolve base tree for replay comparison";
						evidence = {
							confidence: "unknown",
							source: "git-patch-id-replay",
							commit: forwardSha,
							verified: false,
							reason: moveUnknownReason,
						};
					} else if (replay.treeSha !== baseHeadTree) {
						if (exactSha) {
							const assessment = assessReplayMoves(targetDir, exactSha, baseHead, replay.treeSha);
							if (assessment.status === "moved") {
								landed = true;
								evidence = {
									confidence: "inferred",
									source: "git-patch-id-moved",
									commit: exactSha,
									verified: true,
								};
							} else if (assessment.status === "mixed" || assessment.status === "unknown") {
								if (assessment.error === "move assessment probe failed") {
									hasTransientProbeFailure = true;
								}
								moveUnknownReason = assessment.error ?? "move assessment blocks automatic replay";
								evidence = {
									confidence: "unknown",
									source: "git-patch-id-replay",
									commit: exactSha,
									verified: false,
									reason: moveUnknownReason,
								};
							}
							// All replay changes were confidently reverted on base: the unit is genuinely missing (ready).
						} else {
							// Path-scoped fallback (no exact raw-diff match): a clean replay that still changes baseHead means the
							// unit's content is not fully present yet. Keep it a normal ready unit so unrelated same-file base
							// changes never turn it into unknown/blocked; only a replay conflict below is treated as unsafe.
						}
					} else {
						landed = true;
						evidence = {
							confidence: "inferred",
							source: "git-patch-id",
							commit: forwardSha,
							verified: true,
						};
					}
				} else {
					if (replay.verdict === "unknown") {
						hasTransientProbeFailure = true;
					}
					moveUnknownReason =
						replay.verdict === "conflict"
							? "the landed patch was modified on base; replay conflicts and must not be treated as landed"
							: replay.error ?? "replay could not be verified on base";
					evidence = {
						confidence: "unknown",
						source: "git-patch-id-replay",
						commit: forwardSha,
						verified: false,
						reason: moveUnknownReason,
					};
				}
			}
		}
		if (!evidence) {
			const staleTarget =
				staleLandingBySourceCommit.get(sha) ??
				staleLandingByUnitId.get(unitId) ??
				staleLandingByUnitId.get(sha) ??
				staleLandingByUnitId.get(shortSha);
			if (staleTarget) {
				evidence = {
					confidence: "stale",
					source: "landing-receipt",
					commit: staleTarget,
					verified: false,
					reason: `previous landing commit ${staleTarget.slice(0, 7)} is no longer an ancestor of ${baseBranch}`,
				};
			} else {
				evidence = {
					confidence: "pending",
					source: "git-log",
					commit: sha,
					verified: true,
				};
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
			evidence,
			baseCheckStatus: landed ? "clean" : "unknown",
			...(moveUnknownReason ? { baseCheckError: moveUnknownReason } : {}),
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

	for (let k = 0; !skipDependencyProbe && k < readyUnits.length; k += 1) {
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
		// Observed workflow dependencies are still recorded above for units blocked by a mixed/failed move assessment;
		// only the base verification below is skipped so their unknown status is never downgraded to clean/conflict.
		if (u.baseCheckStatus === "unknown" && u.baseCheckError) continue;

		const solo = cachedSimulateGitMergeTree(targetDir, baseHead, u.sha, u.parent1);
		if (solo.verdict === "unknown") {
			hasTransientProbeFailure = true;
			u.baseCheckStatus = "unknown";
			u.baseCheckError = solo.error;
			u.cleanOnBase = false;
			if (!u.evidence || u.evidence.confidence === "pending") {
				u.evidence = {
					confidence: "unknown",
					source: "git-merge-tree",
					commit: u.sha,
					verified: false,
					...(solo.error ? { reason: solo.error } : {}),
				};
			}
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
				const step = cachedSimulateGitMergeTree(targetDir, simAcc, prev.sha, prev.parent1);
				if (step.verdict !== "clean") continue;
				const nextCommit = cachedProbeCommitTree(targetDir, step.treeSha, simAcc, prev.unitId);
				if (!nextCommit) break;
				simAcc = nextCommit;
				applied.push(prev);
			}
			if (applied.length === 0) return { status: "none" };
			const afterDeps = cachedSimulateGitMergeTree(targetDir, simAcc, u.sha, u.parent1);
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
			hasTransientProbeFailure = true;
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
			hasTransientProbeFailure = true;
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
	const unknownUnits = skipDependencyProbe
		? []
		: readyUnits.filter((u) => u.baseCheckStatus === "unknown").map((u) => u.unitId);
	const independentUnits = skipDependencyProbe
		? []
		: readyUnits.filter((u) => u.baseCheckStatus !== "unknown" && !connected.has(u.unitId)).map((u) => u.unitId);

	if (!hasTransientProbeFailure) {
		setLruEntry(
			skipDependencyProbe ? DEPT_SUMMARY_CACHE : DEPT_COMMIT_GRAPH_CACHE,
			commitGraphKey,
			{
				wfSnapshots: [...referencedWfIds].map((id) => [id, snapshotWfHistoryRecord(wfHistory?.get(id))] as [string, string]),
				readyUnits: readyUnits.map(cloneDeliveryUnit),
				landedUnits: landedUnits.map(cloneDeliveryUnit),
				dependencies: dependencies.map((d) => ({ ...d })),
				independentUnits: [...independentUnits],
				...(unknownUnits.length > 0 ? { unknownUnits: [...unknownUnits] } : {}),
			},
			MAX_DEPT_COMMIT_GRAPH_CACHE_ENTRIES,
		);
	}

	const dirtyWorkingTree = inspectDepartmentDirtyWorkingTree(deptRecord.path);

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

function buildDepartmentCommitGraphKey(
	targetDir: string,
	departmentName: string,
	deptRecord: Pick<WorktreeRecord, "taskId" | "branch" | "landings">,
	baseBranch: string,
	baseHead: string,
	deptHead: string,
): string {
	return [
		targetDir,
		departmentName,
		deptRecord.taskId,
		deptRecord.branch ?? "",
		baseBranch,
		baseHead,
		deptHead,
		fingerprintDepartmentLandings(deptRecord.landings),
	].join("\0");
}

function cloneCachedDeptCommitGraphEntry(entry: CachedDeptCommitGraphEntry): CachedDeptCommitGraphEntry {
	return {
		wfSnapshots: entry.wfSnapshots.map(([id, snap]) => [id, snap] as [string, string]),
		readyUnits: entry.readyUnits.map(cloneDeliveryUnit),
		landedUnits: entry.landedUnits.map(cloneDeliveryUnit),
		dependencies: entry.dependencies.map((d) => ({ ...d })),
		independentUnits: [...entry.independentUnits],
		...(entry.unknownUnits && entry.unknownUnits.length > 0 ? { unknownUnits: [...entry.unknownUnits] } : {}),
	};
}

/**
 * Compute a department's delivery-unit report and extract its cacheable commit-graph payload
 * for cross-thread cache priming (used by `dept-unit-inspect-worker.ts`).
 */
export function computeDepartmentInspectCacheEntry(options: {
	targetDir: string;
	deptRecord: Pick<WorktreeRecord, "taskId" | "path" | "branch" | "landings">;
	departmentName: string;
	wfHistory?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
	skipDependencyProbe?: boolean;
}): PrimedDepartmentInspectEntry | undefined {
	const summaryOnly = Boolean(options.skipDependencyProbe);
	const report = inspectDepartmentDeliveryUnits(options);
	if (!report.ok || !report.baseHead || !report.deptHead) return undefined;
	const commitGraphKey = buildDepartmentCommitGraphKey(
		options.targetDir,
		options.departmentName,
		options.deptRecord,
		report.baseBranch,
		report.baseHead,
		report.deptHead,
	);
	const fullHit = DEPT_COMMIT_GRAPH_CACHE.get(commitGraphKey);
	const summaryHit = summaryOnly ? DEPT_SUMMARY_CACHE.get(commitGraphKey) : undefined;
	const graph = fullHit ?? summaryHit;
	if (!graph) return undefined;
	return {
		commitGraphKey,
		summaryOnly: !fullHit && summaryOnly,
		graph: cloneCachedDeptCommitGraphEntry(graph),
		deptPath: options.deptRecord.path,
		baseHead: report.baseHead,
		deptHead: report.deptHead,
		...(report.dirtyWorkingTree
			? {
					dirtyWorkingTree: {
						...report.dirtyWorkingTree,
						files: [...report.dirtyWorkingTree.files],
					},
				}
			: {}),
	};
}

/**
 * Prime the current thread's `DEPT_COMMIT_GRAPH_CACHE` / `DEPT_SUMMARY_CACHE` from a worker-computed payload.
 * When `primeDirtyMemo` is true (read-only `get_wf` / `worktree show` only), also arms a single-use 250ms
 * `dirtyWorkingTree` memo guarded by matching `(baseHead, deptHead)`.
 */
export function primeDepartmentInspectCacheEntry(
	entry: PrimedDepartmentInspectEntry,
	options?: { primeDirtyMemo?: boolean },
): void {
	setLruEntry(
		entry.summaryOnly ? DEPT_SUMMARY_CACHE : DEPT_COMMIT_GRAPH_CACHE,
		entry.commitGraphKey,
		cloneCachedDeptCommitGraphEntry(entry.graph),
		MAX_DEPT_COMMIT_GRAPH_CACHE_ENTRIES,
	);
	if (options?.primeDirtyMemo) {
		RECENT_DIRTY_WORKING_TREE_CACHE.set(entry.deptPath, {
			baseHead: entry.baseHead,
			deptHead: entry.deptHead,
			sampledAtMs: Date.now(),
			value: entry.dirtyWorkingTree
				? { ...entry.dirtyWorkingTree, files: [...entry.dirtyWorkingTree.files] }
				: undefined,
		});
	}
}

/** Clear short-lived single-use working-tree dirtiness memos (called on worktree mutations and cache resets). */
export function clearDepartmentInspectShortMemos(): void {
	RECENT_DIRTY_WORKING_TREE_CACHE.clear();
}

export function deliveryEvidenceOf(unit: DepartmentDeliveryUnit): DeliveryUnitEvidence {
	if (unit.evidence) return unit.evidence;
	if (unit.landed) {
		return { confidence: "inferred", source: "git-log", commit: unit.sha, verified: true };
	}
	if (unit.baseCheckStatus === "unknown") {
		return {
			confidence: "unknown",
			source: "git-merge-tree",
			commit: unit.sha,
			verified: false,
			...(unit.baseCheckError ? { reason: unit.baseCheckError } : {}),
		};
	}
	return { confidence: "pending", source: "git-log", commit: unit.sha, verified: true };
}

export interface SerializedDepartmentUnit {
	unit: string;
	status: "landed" | "ready";
	confidence: DeliveryEvidenceConfidence;
	evidence: {
		source: DeliveryEvidenceSource;
		commit?: string;
		verified: boolean;
		reason?: string;
	};
}

/** Shared Host/Rack JSON serializer for department delivery-unit evidence provenance. */
export function serializeDepartmentUnitsForJson(report: DepartmentDeliveryReport): SerializedDepartmentUnit[] {
	const out: SerializedDepartmentUnit[] = [];
	const push = (u: DepartmentDeliveryUnit, status: "landed" | "ready"): void => {
		const ev = deliveryEvidenceOf(u);
		out.push({
			unit: u.unitId,
			status,
			confidence: ev.confidence,
			evidence: {
				source: ev.source,
				...(ev.commit ? { commit: ev.commit } : {}),
				verified: ev.verified,
				...(ev.reason ? { reason: ev.reason } : {}),
			},
		});
	};
	for (const u of report.readyUnits) push(u, "ready");
	for (const u of report.landedUnits) push(u, "landed");
	return out;
}

function formatLandedEvidenceLines(landedUnits: readonly DepartmentDeliveryUnit[]): string[] {
	if (landedUnits.length === 0) return [];
	const confirmed = landedUnits.filter((u) => deliveryEvidenceOf(u).confidence === "confirmed").length;
	const inferred = landedUnits.length - confirmed;
	const breakdown: string[] = [];
	if (confirmed > 0) breakdown.push(`${confirmed} confirmed`);
	if (inferred > 0) breakdown.push(`${inferred} inferred`);
	const lines = [`Landed (${breakdown.join(", ")}):`];
	const visible = landedUnits.slice(0, 8);
	const idWidth = Math.max(8, ...visible.map((u) => u.unitId.length));
	for (const u of visible) {
		const ev = deliveryEvidenceOf(u);
		const commitTag = ev.commit ? `@${ev.commit.slice(0, 7)}` : "";
		lines.push(`  ${u.unitId.padEnd(idWidth)}  [${ev.confidence}: ${ev.source}${commitTag}]`);
	}
	if (landedUnits.length > visible.length) {
		lines.push(`  ... (+${landedUnits.length - visible.length} more landed)`);
	}
	return lines;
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
		const landedLines = formatLandedEvidenceLines(report.landedUnits);
		if (landedLines.length > 0) lines.push("", ...landedLines);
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
		const ev = deliveryEvidenceOf(u);
		const evidenceTag =
			ev.confidence === "stale"
				? ` [stale: ${ev.source}${ev.commit ? `@${ev.commit.slice(0, 7)}` : ""}]`
				: ev.confidence === "pending"
					? " [pending]"
					: "";
		lines.push(`  ${idLabel}${shaTag}  ${title}  ·  ${diff}  ${statusTag}${evidenceTag}`);
	}

	const landedLines = formatLandedEvidenceLines(report.landedUnits);
	if (landedLines.length > 0) lines.push("", ...landedLines);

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
