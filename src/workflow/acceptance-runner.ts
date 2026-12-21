/**
 * Asynchronous host-side verification check runner, worktree content fingerprinting,
 * and live base-branch Drift computation for the configurable acceptance pipeline.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { sanitizedGitEnv } from "../project/git-env.ts";
import type { StewardPaths } from "../project/paths.js";
import type { Member } from "../team/types.js";
import type { AcceptanceCheckResult, IntegrationDriftReport } from "./acceptance.js";
import { extractBgCheckSummary } from "./bg-tasks.js";
import { matchesWriteScope, normalizeScopePath, type WriteScopeEntry, writeScopeEntryPath } from "./brief.js";
import { clipText, redactCommandSecrets } from "./report.js";
import type { RuntimeHost } from "./runtime-types.js";
import {
	findReusableVerificationPass,
	isTrustworthyVerificationCommand,
	type VerificationSource,
	type WorktreeVerificationEntry,
} from "./verification.js";
import { recordTaskVerification } from "./verification-store.js";
import { isDepartmentWorktree, projectWorktreeNodeModules, type WorktreeRecord } from "./worktree.js";

const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;
const GIT_EXEC_TIMEOUT_MS = 10_000;
const FINGERPRINT_HASH_CHUNK_BYTES = 64 * 1024;
const MAX_LOCKFILE_HASH_BYTES = 2 * 1024 * 1024;
const MAX_CHECK_LOG_BYTES = 1024 * 1024;
const MAX_SUMMARY_BUFFER_CHARS = 64 * 1024;
const ERROR_SNIPPET_MAX_CHARS = 280;

const LOCKFILE_CANDIDATES = [
	"package.json",
	"pnpm-lock.yaml",
	"package-lock.json",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"go.sum",
	"poetry.lock",
	"uv.lock",
] as const;

const STATE_PATHSPECS = [
	":(exclude).pi/steward",
	":(exclude).pi/steward/**",
	":(exclude).pi/steward-locks",
	":(exclude).pi/steward-locks/**",
	":(exclude).steward",
	":(exclude).steward/**",
];

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const WIN32_PATH_RE = /^(?:[A-Za-z]:|\\)/;

/**
 * Whether `candidate` is `root` itself or lies inside `root` (lexical containment check).
 *
 * Uses normalized `path.relative()` semantics instead of `${root}/` string prefix checks, which fail on
 * win32 where `resolve()` emits backslash-separated paths. Win32-shaped paths are detected explicitly so
 * the same helper can be exercised with win32 paths from POSIX test hosts.
 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
	const useWin32 = WIN32_PATH_RE.test(root) || WIN32_PATH_RE.test(candidate) || root.includes("\\") || candidate.includes("\\");
	const rel = useWin32 ? win32.relative(root, candidate) : relative(root, candidate);
	if (rel === "") return true;
	if (useWin32 ? win32.isAbsolute(rel) : isAbsolute(rel)) return false;
	return rel !== ".." && !rel.startsWith(`..${useWin32 ? win32.sep : sep}`);
}

function runGitText(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): string | undefined {
	try {
		return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			encoding: "utf8",
			timeout: GIT_EXEC_TIMEOUT_MS,
			maxBuffer,
			stdio: ["ignore", "pipe", "ignore"],
			env: sanitizedGitEnv(),
		});
	} catch {
		return undefined;
	}
}

/** Split `git ... -z` output into raw paths, preserving trailing spaces and special characters. */
function splitGitNulPaths(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw.split("\0").filter((entry) => entry.length > 0);
}

/**
 * Matching keys for a repo-relative path that preserve literal backslashes and `:digits` suffixes.
 * Git already reports POSIX paths, so only add a `/`-separated variant for scopes authored with
 * Windows separators; callers keep the raw spelling for display and git invocations.
 */
function gitPathMatchKeys(raw: string): string[] {
	const posix = raw.replace(/\\/g, "/");
	return posix === raw ? [raw] : [raw, posix];
}

function hashFileContentInto(hash: ReturnType<typeof createHash>, absPath: string): void {
	const fd = openSync(absPath, "r");
	try {
		const buffer = Buffer.allocUnsafe(FINGERPRINT_HASH_CHUNK_BYTES);
		while (true) {
			const read = readSync(fd, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
}

/**
 * Run git with stdout redirected straight to a temp file, then stream that file into `hash` in fixed-size chunks.
 * Unlike `execFileSync` with a pipe, this never applies `maxBuffer` to the captured output and preserves exact
 * failure status, so a large diff cannot silently fold into an empty string.
 */
function hashGitOutputInto(cwd: string, args: string[], hash: ReturnType<typeof createHash>): boolean {
	let tempDir: string | undefined;
	let outFd: number | undefined;
	try {
		tempDir = mkdtempSync(join(tmpdir(), "steward-git-hash-"));
		const outPath = join(tempDir, "output");
		outFd = openSync(outPath, "w");
		const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			timeout: GIT_EXEC_TIMEOUT_MS,
			stdio: ["ignore", outFd, "ignore"],
			env: sanitizedGitEnv(),
		});
		closeSync(outFd);
		outFd = undefined;
		if (result.error || result.status !== 0 || result.signal) return false;
		hashFileContentInto(hash, outPath);
		return true;
	} catch {
		return false;
	} finally {
		if (outFd !== undefined) {
			try {
				closeSync(outFd);
			} catch {
				// Ignore close failure while unwinding.
			}
		}
		if (tempDir !== undefined) {
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// Ignore temp cleanup failure.
			}
		}
	}
}

/**
 * Compute a deterministic SHA-256 fingerprint for a worktree binding:
 * 1) HEAD SHA
 * 2) Staged diff (`git diff --cached`), unstaged diff (`git diff`), and `git status --porcelain=v1`
 * 3) Untracked file contents (sorted, symlink-safe, streamed in full)
 * 4) Dependency lockfiles / package manifest present in the worktree
 * 5) Runtime environment signature (`node`, `platform`, `arch`)
 */
export function computeWorktreeContentFingerprint(worktreePath: string): string | undefined {
	if (!existsSync(worktreePath)) return undefined;
	const head = runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
	if (!head) return undefined;
	const status = runGitText(worktreePath, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...STATE_PATHSPECS]);
	if (status === undefined) return undefined;
	const untrackedRaw = runGitText(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...STATE_PATHSPECS]);
	if (untrackedRaw === undefined) return undefined;

	const hash = createHash("sha256");
	hash.update(`ENV:${process.version}:${process.platform}:${process.arch}\n`);
	hash.update(`HEAD:${head}\n`);
	hash.update(`STATUS:${status}\n`);
	hash.update("STAGED:");
	if (!hashGitOutputInto(worktreePath, ["diff", "--cached", "--", ...STATE_PATHSPECS], hash)) return undefined;
	hash.update("\nUNSTAGED:");
	if (!hashGitOutputInto(worktreePath, ["diff", "--", ...STATE_PATHSPECS], hash)) return undefined;
	hash.update("\n");

	const canonicalRoot = resolve(worktreePath);
	for (const lockName of LOCKFILE_CANDIDATES) {
		const abs = resolve(canonicalRoot, lockName);
		if (!isPathWithinRoot(canonicalRoot, abs)) continue;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			hash.update(`LOCK:${lockName}:${st.size}\n`);
			if (st.size > 0 && st.size <= MAX_LOCKFILE_HASH_BYTES) {
				hash.update(readFileSync(abs));
			} else if (st.size > MAX_LOCKFILE_HASH_BYTES) {
				hash.update(`MTIME:${Math.floor(st.mtimeMs)}\n`);
			}
		} catch {
			// Lockfile absent or unreadable.
		}
	}

	for (const rel of splitGitNulPaths(untrackedRaw).sort()) {
		hash.update(`UNTRACKED:${rel}\n`);
		const abs = resolve(canonicalRoot, rel);
		if (!isPathWithinRoot(canonicalRoot, abs)) continue;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) {
				let target: string | undefined;
				try {
					target = readlinkSync(abs);
				} catch {
					target = undefined;
				}
				hash.update(target === undefined ? "SYMLINK:unreadable\n" : `SYMLINK:${target.length}:${target}\n`);
				continue;
			}
			if (!st.isFile()) continue;
			hash.update(`SIZE:${st.size}\n`);
			if (st.size > 0) hashFileContentInto(hash, abs);
		} catch {
			// Best effort: skip unreadable ephemeral file.
		}
	}

	return hash.digest("hex");
}

function hashWorktreeContent(worktreePath: string): string | undefined {
	return computeWorktreeContentFingerprint(worktreePath);
}

export interface WorktreeFingerprintSnapshot {
	contentFingerprint?: string;
	baseHeadSha?: string;
	baseBranch?: string;
}

function runGitBuffer(cwd: string, args: string[], maxBuffer = 16 * 1024 * 1024): Buffer | undefined {
	try {
		return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			timeout: GIT_EXEC_TIMEOUT_MS,
			maxBuffer,
			stdio: ["ignore", "pipe", "ignore"],
			env: sanitizedGitEnv(),
		});
	} catch {
		return undefined;
	}
}

function isGitAncestor(cwd: string, ancestorSha: string, descendantSha: string): boolean {
	try {
		execFileSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
			cwd,
			timeout: GIT_EXEC_TIMEOUT_MS,
			stdio: ["ignore", "ignore", "ignore"],
			env: sanitizedGitEnv(),
		});
		return true;
	} catch {
		return false;
	}
}

const SYMBOL_KEYWORDS = new Set([
	"if",
	"else",
	"for",
	"while",
	"do",
	"switch",
	"case",
	"catch",
	"try",
	"finally",
	"return",
	"throw",
	"new",
	"typeof",
	"instanceof",
	"await",
	"yield",
	"import",
	"export",
	"from",
	"default",
	"constructor",
	"super",
	"this",
	"function",
	"class",
	"interface",
	"type",
	"enum",
	"const",
	"let",
	"var",
	"async",
	"public",
	"private",
	"protected",
	"static",
	"readonly",
	"abstract",
	"true",
	"false",
	"null",
	"undefined",
	"void",
	"def",
	"func",
	"fn",
	"struct",
	"impl",
	"pub",
	"get",
	"set",
]);

const SYMBOL_DECL_PATTERNS: readonly RegExp[] = [
	/\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
	/\b(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
	/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)\s*=>|function\b)/,
	/^\s*(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}()]+>)?\s*\([^)]*\)\s*(?::|\{)/,
	/\bdef\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
	/\bfunc\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
	/\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\(/,
];

function extractSymbolFromCodeLine(line: string): string | undefined {
	for (const re of SYMBOL_DECL_PATTERNS) {
		const m = re.exec(line);
		const name = m?.[1];
		if (name && name.length >= 2 && !SYMBOL_KEYWORDS.has(name)) {
			return name;
		}
	}
	return undefined;
}

/**
 * Extract changed/touched symbol names from `git diff -U0` output (hunk headers + changed declaration lines),
 * grouped by file path so overlapping files can be prioritized over related sibling modules.
 */
function extractSymbolsByFileFromDiff(diffText: string): Map<string, string[]> {
	const byFile = new Map<string, string[]>();
	let currentFile = "";
	let lastOldFile = "";
	let inHeader = false;
	const push = (file: string, sym: string): void => {
		if (!file || !sym) return;
		let list = byFile.get(file);
		if (!list) {
			list = [];
			byFile.set(file, list);
		}
		if (!list.includes(sym)) list.push(sym);
	};

	for (const line of diffText.split(/\r?\n/)) {
		if (line.startsWith("diff --git ")) {
			inHeader = true;
			lastOldFile = "";
			continue;
		}
		if (inHeader) {
			if (line.startsWith("--- a/")) {
				lastOldFile = normalizeScopePath(line.slice(6));
				continue;
			}
			if (line.startsWith("+++ b/")) {
				currentFile = normalizeScopePath(line.slice(6));
				inHeader = false;
				continue;
			}
			if (line.startsWith("+++ /dev/null")) {
				// Deleted file: attribute removals to the old path so upstream deletions/renames keep their symbols.
				currentFile = lastOldFile;
				inHeader = false;
				continue;
			}
			if (!line.startsWith("@@ ")) continue;
			inHeader = false;
		}
		if (line.startsWith("--- ") || line.startsWith("+++ ")) continue;
		if (line.startsWith("@@ ")) {
			const markerEnd = line.indexOf(" @@", 3);
			if (markerEnd > 0) {
				const ctx = line.slice(markerEnd + 3).trim();
				if (ctx) {
					const sym = extractSymbolFromCodeLine(ctx);
					if (sym) push(currentFile, sym);
				}
			}
			continue;
		}
		if ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---")) {
			const sym = extractSymbolFromCodeLine(line.slice(1));
			if (sym) push(currentFile, sym);
		}
	}
	return byFile;
}

function hasFileLikeExtension(lastSegment: string): boolean {
	if (!lastSegment) return false;
	const stem = lastSegment.startsWith(".") ? lastSegment.slice(1) : lastSegment;
	const dot = stem.lastIndexOf(".");
	if (dot <= 0 || dot === stem.length - 1) return false;
	return /[A-Za-z]/.test(stem.slice(dot + 1));
}

/** Whether a writeScope entry names a directory prefix (mirrors `brief.ts` directory-like detection). */
function isDirectoryLikeWriteScopeEntry(entry: WriteScopeEntry): boolean {
	if (typeof entry === "string") {
		const trimmed = entry.trim();
		if (trimmed.startsWith("file:")) return false;
		if (trimmed.startsWith("dir:")) return true;
		if (/[\\/]+$/.test(trimmed)) return true;
		const norm = normalizeScopePath(trimmed);
		if (!norm) return false;
		return !hasFileLikeExtension(norm.slice(norm.lastIndexOf("/") + 1));
	}
	if (entry && typeof entry === "object") {
		if (typeof entry.dir === "string") return true;
		if (typeof entry.file === "string") return false;
		if (entry.symbols && entry.symbols.length > 0) return false;
		if (typeof entry.path === "string") {
			if (/[\\/]+$/.test(entry.path.trim())) return true;
			const norm = normalizeScopePath(entry.path);
			if (!norm) return false;
			return !hasFileLikeExtension(norm.slice(norm.lastIndexOf("/") + 1));
		}
	}
	return false;
}

function collectDeclaredWriteScopeSymbols(writeScope: readonly WriteScopeEntry[] | undefined): Set<string> {
	const out = new Set<string>();
	if (!writeScope) return out;
	for (const entry of writeScope) {
		if (typeof entry === "string" || !entry.symbols) continue;
		for (const raw of entry.symbols) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			out.add(trimmed);
			const dotIdx = trimmed.lastIndexOf(".");
			if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
				out.add(trimmed.slice(dotIdx + 1));
			}
		}
	}
	return out;
}

function readTaskReferenceCorpus(worktreePath: string, baseSha: string): string {
	const chunks: string[] = [];
	const diff = runGitText(worktreePath, ["diff", "-U0", "--no-renames", baseSha, "--", ...STATE_PATHSPECS], 2 * 1024 * 1024);
	if (diff) chunks.push(diff);
	const untrackedRaw = runGitText(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...STATE_PATHSPECS]);
	if (untrackedRaw) {
		const canonicalRoot = resolve(worktreePath);
		let budget = 128 * 1024;
		for (const rel of splitGitNulPaths(untrackedRaw)) {
			if (budget <= 0) break;
			const abs = resolve(canonicalRoot, rel);
			if (!isPathWithinRoot(canonicalRoot, abs)) continue;
			try {
				const st = lstatSync(abs);
				if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
				const content = readFileSync(abs, "utf8");
				const slice = content.length > budget ? content.slice(0, budget) : content;
				chunks.push(slice);
				budget -= slice.length;
			} catch {
				// Ignore unreadable untracked file.
			}
		}
	}
	return chunks.join("\n");
}

function symbolAppearsInText(symbol: string, corpus: string): boolean {
	if (!corpus || !symbol) return false;
	const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(corpus);
}

/**
 * Capture a deterministic snapshot of the frozen worktree's content + its true ancestor on the target
 * base branch (`git merge-base <wtHead> <baseRef>`) at `deliver` time so Integration Drift detects
 * commits merged both while the worker was coding and after `deliver`.
 */
export function captureWorktreeFingerprint(
	worktreePath: string | undefined,
	targetDir: string,
	baseBranch?: string,
): WorktreeFingerprintSnapshot {
	const resolvedBranch =
		baseBranch?.trim() || runGitText(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const currentBaseSha = runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim();
	let baseHeadSha = currentBaseSha;
	if (worktreePath && existsSync(worktreePath) && currentBaseSha) {
		const wtHead = runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
		if (wtHead) {
			const mergeBase = runGitText(targetDir, ["merge-base", wtHead, currentBaseSha])?.trim();
			if (mergeBase) baseHeadSha = mergeBase;
		}
	}
	const contentFingerprint = worktreePath ? hashWorktreeContent(worktreePath) : undefined;
	return {
		...(contentFingerprint ? { contentFingerprint } : {}),
		...(baseHeadSha ? { baseHeadSha } : {}),
		...(resolvedBranch && resolvedBranch !== "HEAD" ? { baseBranch: resolvedBranch } : {}),
	};
}

export interface IntegrationDriftBaseline {
	contentFingerprint?: string;
	baseHeadSha?: string;
	baseBranch?: string;
	checks?: AcceptanceCheckResult[];
	integrationStatus?: "not_needed" | "passed" | "conflict" | "failed";
	integrationBaseSha?: string;
	integrationConflictFiles?: string[];
}

export interface ComputeIntegrationDriftOptions {
	worktreePath?: string;
	targetDir: string;
	state?: IntegrationDriftBaseline;
	/** Explicit base branch fallback (e.g. `worktree.base`). */
	baseBranch?: string;
	/** Known files touched by this task (e.g. `deliverableTouchedFiles`). */
	taskFiles?: readonly string[];
	/** Declared structured writeScope entries on the task brief. */
	writeScope?: readonly WriteScopeEntry[];
	/** Hint that integrated verification has not run yet. */
	integrationPending?: boolean;
}

function splitPathSegments(normalizedPath: string): string[] {
	return normalizedPath.split("/").filter(Boolean);
}

function isSegmentPrefix(prefix: readonly string[], full: readonly string[]): boolean {
	if (prefix.length === 0 || prefix.length > full.length) return false;
	for (let i = 0; i < prefix.length; i += 1) {
		if (prefix[i] !== full[i]) return false;
	}
	return true;
}

interface WriteScopeLiteralPath {
	segments: string[];
	hasGlob: boolean;
	isDir: boolean;
}

function collectWriteScopeLiteralPaths(writeScope: readonly WriteScopeEntry[]): WriteScopeLiteralPath[] {
	const out: WriteScopeLiteralPath[] = [];
	for (const entry of writeScope) {
		const rawPath = writeScopeEntryPath(entry);
		const norm = rawPath ? normalizeScopePath(rawPath) : "";
		if (!norm) continue;
		const segments = splitPathSegments(norm);
		if (segments.length === 0) continue;
		const firstGlobIdx = segments.findIndex((seg) => /[*?[]/.test(seg));
		out.push(
			firstGlobIdx === -1
				? { segments, hasGlob: false, isDir: isDirectoryLikeWriteScopeEntry(entry) }
				: { segments: segments.slice(0, firstGlobIdx), hasGlob: true, isDir: false },
		);
	}
	return out;
}

function hasFileDirectoryAncestorCollision(
	baseSegments: readonly string[],
	taskTouchedSegments: readonly (readonly string[])[],
	scopeLiterals: readonly WriteScopeLiteralPath[],
): boolean {
	for (const taskSegments of taskTouchedSegments) {
		if (isSegmentPrefix(baseSegments, taskSegments) || isSegmentPrefix(taskSegments, baseSegments)) {
			return true;
		}
	}
	for (const scope of scopeLiterals) {
		if (scope.hasGlob || scope.isDir) {
			// A directory/glob pattern expects a directory tree rooted at its literal prefix; a base file occupying
			// the prefix itself or one of its ancestors is a file<->directory collision, while sibling files beneath it are not.
			if (isSegmentPrefix(baseSegments, scope.segments)) return true;
		} else if (isSegmentPrefix(baseSegments, scope.segments) || isSegmentPrefix(scope.segments, baseSegments)) {
			return true;
		}
	}
	return false;
}

/**
 * Compute structured `[Integration Drift]` comparing a task worktree against the current target base branch:
 * - True commit advancement since the worktree's git `merge-base` (not just post-deliver drift)
 * - Exact file overlaps with the task's touched files & declared `writeScope`
 * - Related module files modified in the same directory on the base branch
 * - Potentially affected symbols extracted from upstream diff hunks & declaration signatures
 * - Verification status notes distinguishing old-base worker checks from latest-base candidate checks
 */
export function computeIntegrationDrift(options: ComputeIntegrationDriftOptions): IntegrationDriftReport {
	const { worktreePath, targetDir, state } = options;
	const resolvedBranch =
		state?.baseBranch?.trim() ||
		options.baseBranch?.trim() ||
		runGitText(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() ||
		undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const baseLabel = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : undefined;
	const currentBaseSha = runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim();

	let wtHead: string | undefined;
	let wtMergeBase: string | undefined;
	let diverged = false;
	if (worktreePath && existsSync(worktreePath)) {
		wtHead = runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
		if (wtHead && currentBaseSha) {
			wtMergeBase = runGitText(targetDir, ["merge-base", wtHead, currentBaseSha])?.trim();
			if (!wtMergeBase) {
				diverged = true;
			}
		}
	}

	// Choose the earlier ancestor between `wtMergeBase` and `state.baseHeadSha` so neither
	// pre-deliver nor post-deliver base commits can slip through.
	let effectiveBaseSha: string | undefined;
	if (wtMergeBase && state?.baseHeadSha) {
		if (wtMergeBase === state.baseHeadSha) {
			effectiveBaseSha = wtMergeBase;
		} else if (isGitAncestor(targetDir, state.baseHeadSha, wtMergeBase)) {
			effectiveBaseSha = state.baseHeadSha;
		} else {
			effectiveBaseSha = wtMergeBase;
		}
	} else {
		effectiveBaseSha = wtMergeBase ?? state?.baseHeadSha;
	}

	let aheadCommits = 0;
	if (!diverged && effectiveBaseSha && currentBaseSha && effectiveBaseSha !== currentBaseSha) {
		if (isGitAncestor(targetDir, effectiveBaseSha, currentBaseSha)) {
			const countText = runGitText(targetDir, ["rev-list", "--count", `${effectiveBaseSha}..${currentBaseSha}`])?.trim();
			const parsed = Number.parseInt(countText ?? "", 10);
			aheadCommits = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
		} else {
			diverged = true;
		}
	}

	let worktreeModifiedAfterDeliver = false;
	if (worktreePath && state?.contentFingerprint && existsSync(worktreePath)) {
		const liveFingerprint = hashWorktreeContent(worktreePath);
		if (liveFingerprint && liveFingerprint !== state.contentFingerprint) {
			worktreeModifiedAfterDeliver = true;
		}
	}

	const overlappingFiles: string[] = [];
	const relatedModuleFiles: string[] = [];
	const affectedSymbols: string[] = [];

	if ((aheadCommits > 0 || diverged) && effectiveBaseSha && currentBaseSha) {
		const baseChangedRaw = runGitText(targetDir, [
			"diff",
			"--name-only",
			"-z",
			"--no-renames",
			`${effectiveBaseSha}..${currentBaseSha}`,
			"--",
			...STATE_PATHSPECS,
		]);
		const baseChangedFiles = [...new Set(splitGitNulPaths(baseChangedRaw))].sort();

		if (baseChangedFiles.length > 0) {
			const taskTouched = new Set<string>();
			let hasConcreteTouchedFiles = false;
			const addTouched = (raw: string): void => {
				for (const key of gitPathMatchKeys(raw)) taskTouched.add(key);
				const norm = normalizeScopePath(raw);
				if (norm) taskTouched.add(norm);
			};
			for (const f of options.taskFiles ?? []) {
				const norm = normalizeScopePath(f);
				if (norm) {
					addTouched(f);
					hasConcreteTouchedFiles = true;
				}
			}
			for (const entry of options.writeScope ?? []) {
				if (isDirectoryLikeWriteScopeEntry(entry)) continue;
				const rawPath = writeScopeEntryPath(entry);
				if (rawPath && !/[*?]/.test(rawPath)) {
					const norm = normalizeScopePath(rawPath);
					if (norm) addTouched(rawPath);
				}
			}
			if (worktreePath && existsSync(worktreePath)) {
				const wtChangedRaw = runGitText(worktreePath, [
					"diff",
					"--name-only",
					"-z",
					"--no-renames",
					effectiveBaseSha,
					"--",
					...STATE_PATHSPECS,
				]);
				for (const rel of splitGitNulPaths(wtChangedRaw)) {
					addTouched(rel);
					hasConcreteTouchedFiles = true;
				}
				const wtUntrackedRaw = runGitText(worktreePath, [
					"ls-files",
					"--others",
					"--exclude-standard",
					"-z",
					"--",
					...STATE_PATHSPECS,
				]);
				for (const rel of splitGitNulPaths(wtUntrackedRaw)) {
					addTouched(rel);
					hasConcreteTouchedFiles = true;
				}
			}

			const taskDirs = new Set<string>();
			for (const f of taskTouched) {
				const dir = dirname(f);
				if (dir && dir !== ".") taskDirs.add(dir);
			}

			const scopeList = options.writeScope ?? [];
			// Once concrete files touched by the task are known (worktree diff/untracked or `taskFiles`), broad
			// directory-like writeScope entries (`test/workflow/`, `{ dir: "docs" }`) classify untouched base siblings
			// as `relatedModuleFiles` instead of drowning out real same-file conflicts. Before any file is touched,
			// the declared directory scope remains the only overlap signal.
			const exactScopeList = scopeList.filter((entry) => !isDirectoryLikeWriteScopeEntry(entry));
			const broadDirScopeList = scopeList.filter((entry) => isDirectoryLikeWriteScopeEntry(entry));
			const overlapScopeList = hasConcreteTouchedFiles ? exactScopeList : scopeList;
			const taskTouchedSegments = [...taskTouched].map((f) => splitPathSegments(f));
			const scopeLiteralPaths = collectWriteScopeLiteralPaths(scopeList);
			for (const baseFile of baseChangedFiles) {
				const overlaps =
					gitPathMatchKeys(baseFile).some((key) => taskTouched.has(key)) ||
					(overlapScopeList.length > 0 && matchesWriteScope(baseFile, overlapScopeList)) ||
					hasFileDirectoryAncestorCollision(splitPathSegments(baseFile), taskTouchedSegments, scopeLiteralPaths);
				if (overlaps) {
					overlappingFiles.push(baseFile);
					continue;
				}
				const dir = dirname(baseFile);
				if (
					(dir && dir !== "." && taskDirs.has(dir)) ||
					(hasConcreteTouchedFiles && broadDirScopeList.length > 0 && matchesWriteScope(baseFile, broadDirScopeList))
				) {
					relatedModuleFiles.push(baseFile);
				}
			}

			const inspectFiles = [...overlappingFiles, ...relatedModuleFiles].slice(0, 20);
			if (inspectFiles.length > 0) {
				const upstreamDiff = runGitText(
					targetDir,
					["diff", "-U0", "--no-renames", `${effectiveBaseSha}..${currentBaseSha}`, "--", ...inspectFiles],
					2 * 1024 * 1024,
				);
				if (upstreamDiff) {
					const symbolsByFile = extractSymbolsByFileFromDiff(upstreamDiff);
					const declaredSymbols = collectDeclaredWriteScopeSymbols(options.writeScope);
					const taskCorpus =
						worktreePath && existsSync(worktreePath) ? readTaskReferenceCorpus(worktreePath, effectiveBaseSha) : "";
					const overlappingSet = new Set(overlappingFiles);
					const prioritized: string[] = [];
					const secondary: string[] = [];

					for (const [file, syms] of symbolsByFile.entries()) {
						const isDirectOverlap = overlappingSet.has(file);
						for (const sym of syms) {
							const referenced = declaredSymbols.has(sym) || symbolAppearsInText(sym, taskCorpus);
							if (referenced) {
								if (!prioritized.includes(sym)) prioritized.push(sym);
							} else if (isDirectOverlap) {
								if (!secondary.includes(sym)) secondary.push(sym);
							}
						}
					}

					for (const sym of [...prioritized, ...secondary]) {
						if (affectedSymbols.length >= 8) break;
						if (!affectedSymbols.includes(sym)) affectedSymbols.push(sym);
					}
				}
			}
		}
	}

	const verificationNotes: string[] = [];
	if (aheadCommits > 0 || diverged) {
		if (state?.checks && state.checks.length > 0) {
			verificationNotes.push(
				state.checks.every((c) => c.ok) ? "Worker checks passed on old base" : "Worker checks failed on old base",
			);
		}
		if (state?.integrationStatus === "passed") {
			const shortSha = state.integrationBaseSha ? state.integrationBaseSha.slice(0, 8) : undefined;
			if (state.integrationBaseSha && currentBaseSha && state.integrationBaseSha !== currentBaseSha) {
				verificationNotes.push(
					`Integrated check passed on earlier base (${shortSha}); base advanced again`,
				);
			} else {
				verificationNotes.push(
					shortSha ? `Integrated checks passed on ${shortSha}` : "Integrated checks passed on latest base",
				);
			}
		} else if (state?.integrationStatus === "failed") {
			const shortSha = state.integrationBaseSha ? state.integrationBaseSha.slice(0, 8) : undefined;
			verificationNotes.push(
				shortSha ? `Integrated checks failed on ${shortSha}` : "Integrated checks failed on latest base",
			);
		} else if (state?.integrationStatus === "conflict") {
			const conflictPart = state.integrationConflictFiles?.length
				? ` (${state.integrationConflictFiles.slice(0, 4).join(", ")})`
				: "";
			verificationNotes.push(`Trial merge conflicted${conflictPart}`);
		} else if (options.integrationPending || overlappingFiles.length > 0 || relatedModuleFiles.length > 0) {
			verificationNotes.push("Integrated verification pending");
		}
	}

	const parts: string[] = [];
	if (diverged) {
		parts.push(`diverged on ${baseRef}`);
	} else if (aheadCommits > 0) {
		let driftPart = `+${aheadCommits} commit${aheadCommits === 1 ? "" : "s"} on ${baseRef}`;
		if (overlappingFiles.length > 0) {
			driftPart += ` (${overlappingFiles.length} overlapping file${overlappingFiles.length === 1 ? "" : "s"})`;
		} else if (relatedModuleFiles.length > 0) {
			driftPart += ` (${relatedModuleFiles.length} related module file${relatedModuleFiles.length === 1 ? "" : "s"})`;
		}
		parts.push(driftPart);
	}
	if (worktreeModifiedAfterDeliver) {
		parts.push("worktree modified after deliver");
	}

	return {
		summary: parts.length > 0 ? parts.join("; ") : "none",
		...(baseLabel ? { baseBranch: baseLabel } : {}),
		...(effectiveBaseSha ? { baseMergeBaseSha: effectiveBaseSha } : {}),
		...(currentBaseSha ? { currentBaseSha } : {}),
		aheadCommits,
		diverged,
		worktreeModifiedAfterDeliver,
		overlappingFiles,
		relatedModuleFiles,
		affectedSymbols,
		verificationNotes,
	};
}

/**
 * Compute compact live Drift string relative to the snapshot captured at `deliver` time.
 */
export function computeWorktreeDrift(
	worktreePath: string | undefined,
	targetDir: string,
	state: IntegrationDriftBaseline,
): string {
	return computeIntegrationDrift({ worktreePath, targetDir, state }).summary;
}

const STDIO_CLOSE_GRACE_MS = 300;

function killProcessGroup(pid: number | undefined): void {
	if (!pid || pid <= 0) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			return;
		}
	}
	const timer = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already exited.
			}
		}
	}, 500);
	timer.unref();
}

function extractErrorSnippet(rawOutput: string, exitCode: number | null, timedOut: boolean): string {
	if (timedOut) return "check timed out";
	const clean = rawOutput.replace(ANSI_ESCAPE_RE, "");
	const lines = clean
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length === 0) {
		return `exited with code ${exitCode ?? "?"}`;
	}
	const salient =
		lines.find((l) => /\berror\b|\bFAIL\b|\bAssertionError\b|TS\d+:|SyntaxError|TypeError|ReferenceError/i.test(l)) ??
		lines[lines.length - 1]!;
	return clipText(redactCommandSecrets(salient), ERROR_SNIPPET_MAX_CHARS);
}

function safeFileSegment(raw: string): string {
	return raw.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "task";
}

export interface RunAcceptanceChecksOptions {
	paths: StewardPaths;
	taskId: string;
	version: number;
	owner: string;
	cwd: string;
	checks: readonly string[];
	timeoutMs?: number;
	/** Live SHA-256 worktree content fingerprint used to reuse already-verified passes without re-running identical checks. */
	liveFingerprint?: string;
	/** Previously observed trustworthy verification entries for this task's worktree. */
	reusableEntries?: readonly WorktreeVerificationEntry[];
	/** Optional tag inserted into check log filenames (e.g. `"integration"`). */
	logTag?: string;
	/** Optional OS-level sandbox command wrapper returning an executable argv (`[bwrap, ...]`) for each check command. */
	sandboxWrap?: (command: string, cwd: string) => string[] | undefined;
	/** Optional callback invoked after each freshly executed check finishes (used to populate the shared verification ledger). */
	onCheckCompleted?: (result: AcceptanceCheckResult) => void;
}

export interface RunAcceptanceChecksResult {
	aborted: boolean;
	ok: boolean;
	results: AcceptanceCheckResult[];
	firstFailure?: AcceptanceCheckResult;
}

interface ActiveAcceptanceRun {
	controller: AbortController;
	owner: string;
	activePid?: number;
}

/**
 * Manages asynchronous acceptance check runs owned by `StewardRuntime`.
 * Supports cancellation on rework / finish / pause / shutdown and exposes running state for `wait()`.
 */
export class AcceptanceRunner {
	private readonly active = new Map<string, ActiveAcceptanceRun>();

	isRunning(taskId: string): boolean {
		return this.active.has(taskId);
	}

	hasRunningForOwner(owner?: string): boolean {
		if (!owner) return this.active.size > 0;
		for (const run of this.active.values()) {
			if (run.owner === owner) return true;
		}
		return false;
	}

	listRunningTaskIds(owner?: string): string[] {
		const out: string[] = [];
		for (const [taskId, run] of this.active.entries()) {
			if (!owner || run.owner === owner) out.push(taskId);
		}
		return out;
	}

	cancel(taskId: string): boolean {
		const existing = this.active.get(taskId);
		if (!existing) return false;
		this.active.delete(taskId);
		existing.controller.abort();
		killProcessGroup(existing.activePid);
		return true;
	}

	cancelAll(): void {
		for (const taskId of [...this.active.keys()]) {
			this.cancel(taskId);
		}
	}

	async runChecks(options: RunAcceptanceChecksOptions): Promise<RunAcceptanceChecksResult> {
		this.cancel(options.taskId);
		const controller = new AbortController();
		const entry: ActiveAcceptanceRun = { controller, owner: options.owner };
		this.active.set(options.taskId, entry);

		const results: AcceptanceCheckResult[] = [];
		const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
		const logDir = join(options.paths.logs, "acceptance");
		try {
			mkdirSync(logDir, { recursive: true });
		} catch {
			// Best effort; individual check still runs even if log dir cannot be created.
		}

		try {
			for (const [idx, command] of options.checks.entries()) {
				if (controller.signal.aborted) {
					return { aborted: true, ok: false, results };
				}
				const reusable = findReusableVerificationPass(options.reusableEntries, command, options.liveFingerprint, ".");
				if (reusable) {
					results.push({
						command: redactCommandSecrets(command),
						ok: true,
						exitCode: 0,
						durationMs: 0,
						...(reusable.summary?.length ? { summary: reusable.summary } : {}),
						cached: true,
						cachedFrom: reusable.source,
						cachedAt: reusable.at,
					});
					continue;
				}
				const tagPart = options.logTag ? `-${safeFileSegment(options.logTag)}` : "";
				const logFileName = `${safeFileSegment(options.taskId)}-v${options.version}${tagPart}-check${idx + 1}.log`;
				const logAbsPath = join(logDir, logFileName);
				const logRelPath = relative(options.paths.projectRoot, logAbsPath).replace(/\\/g, "/");
				const result = await this.runSingleCheck(
					entry,
					command,
					options.cwd,
					logAbsPath,
					logRelPath,
					timeoutMs,
					options.sandboxWrap,
				);
				if (controller.signal.aborted) {
					return { aborted: true, ok: false, results };
				}
				results.push(result);
				options.onCheckCompleted?.(result);
				if (!result.ok) {
					return { aborted: false, ok: false, results, firstFailure: result };
				}
			}
			return { aborted: false, ok: true, results };
		} finally {
			if (this.active.get(options.taskId) === entry) {
				this.active.delete(options.taskId);
			}
		}
	}

	private runSingleCheck(
		run: ActiveAcceptanceRun,
		command: string,
		cwd: string,
		logAbsPath: string,
		logRelPath: string,
		timeoutMs: number,
		sandboxWrap?: (command: string, cwd: string) => string[] | undefined,
	): Promise<AcceptanceCheckResult> {
		const startedAt = Date.now();
		return new Promise((resolveResult) => {
			let logFd: number | undefined;
			let logBytes = 0;
			let logTruncated = false;
			try {
				logFd = openSync(logAbsPath, "w");
				const header = redactCommandSecrets(`# acceptance check\n# cmd: ${command}\n# cwd: ${cwd}\n\n`);
				const headerBuf = Buffer.from(header, "utf8");
				writeSync(logFd, headerBuf);
				logBytes += headerBuf.length;
			} catch {
				logFd = undefined;
			}

			const closeLog = (): void => {
				if (logFd !== undefined) {
					try {
						closeSync(logFd);
					} catch {
						// Ignore close failure.
					}
					logFd = undefined;
				}
			};

			let outputBuffer = "";
			let timedOut = false;
			let settled = false;
			let exitCode: number | null = null;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined;

			const wrappedArgv = sandboxWrap?.(command, cwd);
			const spawnBin = wrappedArgv && wrappedArgv.length > 0 ? wrappedArgv[0]! : "bash";
			const spawnArgs = wrappedArgv && wrappedArgv.length > 0 ? wrappedArgv.slice(1) : ["-lc", command];
			const child = spawn(spawnBin, spawnArgs, {
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: sanitizedGitEnv(process.env, {
					GIT_EDITOR: "true",
					GIT_SEQUENCE_EDITOR: "true",
					GIT_TERMINAL_PROMPT: "0",
					CI: process.env.CI ?? "1",
				}),
			});
			run.activePid = child.pid;

			const appendChunk = (chunk: Buffer | string): void => {
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				const redacted = redactCommandSecrets(text);
				outputBuffer += redacted;
				if (outputBuffer.length > MAX_SUMMARY_BUFFER_CHARS) {
					outputBuffer = outputBuffer.slice(-MAX_SUMMARY_BUFFER_CHARS);
				}
				if (logFd !== undefined && !logTruncated) {
					const buf = Buffer.from(redacted, "utf8");
					if (logBytes + buf.length <= MAX_CHECK_LOG_BYTES) {
						try {
							writeSync(logFd, buf);
							logBytes += buf.length;
						} catch {
							logTruncated = true;
						}
					} else {
						const remain = MAX_CHECK_LOG_BYTES - logBytes;
						if (remain > 0) {
							try {
								writeSync(logFd, buf.subarray(0, remain));
								writeSync(logFd, Buffer.from("\n... [log truncated at 1 MiB]\n", "utf8"));
							} catch {
								// Ignore.
							}
						}
						logTruncated = true;
					}
				}
			};

			child.stdout?.on("data", appendChunk);
			child.stderr?.on("data", appendChunk);

			const destroyChildStreams = (): void => {
				for (const stream of [child.stdout, child.stderr]) {
					if (!stream || stream.destroyed) continue;
					try {
						stream.destroy();
					} catch {
						// Ignore stream cleanup failure.
					}
				}
			};

			const clearTimers = (): void => {
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				if (closeFallbackTimer) {
					clearTimeout(closeFallbackTimer);
					closeFallbackTimer = undefined;
				}
			};

			const finalize = (code: number | null, spawnErr?: Error): void => {
				if (settled) return;
				settled = true;
				clearTimers();
				run.controller.signal.removeEventListener("abort", onAbort);
				if (run.activePid === child.pid) run.activePid = undefined;
				if (spawnErr) {
					appendChunk(`\n[spawn error] ${spawnErr.message}\n`);
				}
				closeLog();
				const durationMs = Math.max(0, Date.now() - startedAt);
				const ok = !timedOut && !spawnErr && !run.controller.signal.aborted && code === 0;
				const summary = extractBgCheckSummary(`${command}\n${outputBuffer}`, code);
				resolveResult({
					command: redactCommandSecrets(command),
					ok,
					exitCode: code,
					durationMs,
					...(summary.length > 0 ? { summary } : {}),
					...(!ok ? { errorSnippet: extractErrorSnippet(outputBuffer, code, timedOut) } : {}),
					...(existsSync(logAbsPath) ? { logPath: logRelPath } : {}),
				});
			};

			// `close` waits for stdio EOF, which an escaped descendant can hold forever. Give it a short grace period
			// after timeout/cancel/exit, then destroy the pipes and settle deterministically.
			const scheduleCloseFallback = (getCode: () => number | null): void => {
				if (settled || closeFallbackTimer) return;
				closeFallbackTimer = setTimeout(() => {
					closeFallbackTimer = undefined;
					if (settled) return;
					destroyChildStreams();
					finalize(getCode());
				}, STDIO_CLOSE_GRACE_MS);
				closeFallbackTimer.unref();
			};

			const onAbort = (): void => {
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				killProcessGroup(child.pid);
				scheduleCloseFallback(() => null);
			};

			timer = setTimeout(() => {
				if (settled) return;
				timedOut = true;
				killProcessGroup(child.pid);
				scheduleCloseFallback(() => null);
			}, timeoutMs);
			timer.unref();

			if (run.controller.signal.aborted) {
				onAbort();
			} else {
				run.controller.signal.addEventListener("abort", onAbort, { once: true });
			}

			child.on("error", (err) => finalize(null, err));
			child.on("exit", (code) => {
				exitCode = code;
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				scheduleCloseFallback(() => exitCode);
			});
			child.on("close", (code) => finalize(code));
		});
	}
}

export interface RunIntegrationCandidateOptions {
	paths: StewardPaths;
	taskId: string;
	version: number;
	owner: string;
	worktreePath: string;
	targetDir: string;
	baseBranch?: string;
	checks: readonly string[];
	runner: AcceptanceRunner;
	timeoutMs?: number;
}

export interface RunIntegrationCandidateResult {
	aborted: boolean;
	status: "passed" | "conflict" | "failed";
	baseSha?: string;
	results: AcceptanceCheckResult[];
	firstFailure?: AcceptanceCheckResult;
	conflictFiles?: string[];
	errorMessage?: string;
}

function extractConflictFilesFromGitError(cwd: string, err: unknown): string[] {
	const unmerged = runGitText(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]);
	const unmergedFiles = [...new Set(splitGitNulPaths(unmerged))];
	// The NUL-delimited unmerged index is authoritative and preserves quoted/escaped/newline paths
	// verbatim; only fall back to parsing human-readable git error text when no unmerged entries exist.
	if (unmergedFiles.length > 0) return unmergedFiles.sort();
	const files = new Set<string>();
	const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
	const combined = [
		typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "",
		typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : "",
		e.message ?? "",
	].join("\n");
	for (const line of combined.split(/\r?\n/)) {
		const mPatch = /error:\s+patch failed:\s+([^:\n]+?)(?::\d+|$)/i.exec(line);
		if (mPatch?.[1]) {
			const norm = normalizeScopePath(mPatch[1]);
			if (norm) files.add(norm);
			continue;
		}
		const mExists = /error:\s+([^:\n]+?):\s+(?:already exists|patch does not apply|does not exist)/i.exec(line);
		if (mExists?.[1]) {
			const norm = normalizeScopePath(mExists[1]);
			if (norm) files.add(norm);
			continue;
		}
		const mConflict = /CONFLICT \([^)]*\):.*?\bin\s+([^\s]+)\s*$/i.exec(line);
		if (mConflict?.[1]) {
			const norm = normalizeScopePath(mConflict[1]);
			if (norm) files.add(norm);
		}
	}
	return [...files].sort();
}

const OVERLAY_PATH_CONFLICT_CODES = new Set(["EEXIST", "ENOTDIR", "EISDIR"]);

/**
 * Whether writing to `dst` would require replacing an existing non-directory (file or symlink)
 * ancestor inside `root` with a directory (a file↔directory path conflict).
 */
function overlayPathHasNonDirectoryAncestor(root: string, dst: string): boolean {
	let current = dirname(dst);
	while (current !== root && isPathWithinRoot(root, current)) {
		try {
			if (!lstatSync(current).isDirectory()) return true;
		} catch {
			// Missing intermediate ancestor: keep checking higher segments.
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return false;
}

function isOverlayPathConflictError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && OVERLAY_PATH_CONFLICT_CODES.has(code);
}

/**
 * Create an ephemeral detached worktree at the latest target base HEAD, trial-merge the frozen
 * task worktree's committed + uncommitted + untracked changes without mutating either the main
 * repository or the worker's worktree, execute `checks` on the integrated candidate, and always
 * remove the temporary worktree in `finally`.
 */
export async function runIntegrationCandidateChecks(
	options: RunIntegrationCandidateOptions,
): Promise<RunIntegrationCandidateResult> {
	const resolvedBranch =
		options.baseBranch?.trim() || runGitText(options.targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const currentBaseSha = runGitText(options.targetDir, ["rev-parse", "--verify", baseRef])?.trim();
	const wtHead = existsSync(options.worktreePath)
		? runGitText(options.worktreePath, ["rev-parse", "HEAD"])?.trim()
		: undefined;
	if (!currentBaseSha || !wtHead) {
		return {
			aborted: false,
			status: "failed",
			results: [],
			errorMessage: "unable to resolve git HEAD for integration candidate",
		};
	}
	const mergeBase = runGitText(options.targetDir, ["merge-base", wtHead, currentBaseSha])?.trim();
	const tmpRoot = join(options.paths.root, "tmp");
	mkdirSync(tmpRoot, { recursive: true });
	const tmpDir = join(tmpRoot, `integration-${safeFileSegment(options.taskId)}-${randomBytes(4).toString("hex")}`);

	const gitEnv = sanitizedGitEnv(process.env, {
		GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "steward",
		GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "steward@local",
		GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "steward",
		GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "steward@local",
		GIT_TERMINAL_PROMPT: "0",
	});

	try {
		execFileSync("git", ["worktree", "add", "--detach", tmpDir, currentBaseSha], {
			cwd: options.targetDir,
			timeout: GIT_EXEC_TIMEOUT_MS * 3,
			stdio: ["ignore", "pipe", "pipe"],
			env: gitEnv,
		});
	} catch (err) {
		try {
			if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best effort.
		}
		return {
			aborted: false,
			status: "failed",
			baseSha: currentBaseSha,
			results: [],
			errorMessage: clipText(redactCommandSecrets(`failed to create integration worktree: ${(err as Error).message}`), ERROR_SNIPPET_MAX_CHARS),
		};
	}

	try {
		try {
			projectWorktreeNodeModules(options.targetDir, tmpDir);
		} catch {
			// Non-fatal: repositories without node_modules still run integration checks normally.
		}

		// Step 1: Trial-merge committed changes on the worker branch (if any).
		if (!mergeBase || wtHead !== mergeBase) {
			try {
				execFileSync("git", ["merge", "--no-commit", "--no-ff", wtHead], {
					cwd: tmpDir,
					timeout: GIT_EXEC_TIMEOUT_MS * 3,
					stdio: ["ignore", "pipe", "pipe"],
					env: gitEnv,
				});
			} catch (err) {
				const conflictFiles = extractConflictFilesFromGitError(tmpDir, err);
				return {
					aborted: false,
					status: "conflict",
					baseSha: currentBaseSha,
					results: [],
					...(conflictFiles.length > 0 ? { conflictFiles } : {}),
				};
			}
		}

		// Step 2: Apply uncommitted tracked changes (staged + unstaged) from the frozen worker worktree via 3-way apply.
		const uncommittedPatch = runGitBuffer(options.worktreePath, ["diff", "--binary", wtHead, "--", ...STATE_PATHSPECS]);
		if (uncommittedPatch && uncommittedPatch.length > 0) {
			try {
				execFileSync("git", ["apply", "--3way", "--whitespace=nowarn"], {
					cwd: tmpDir,
					input: uncommittedPatch,
					timeout: GIT_EXEC_TIMEOUT_MS * 3,
					stdio: ["pipe", "pipe", "pipe"],
					env: gitEnv,
				});
			} catch (err) {
				const conflictFiles = extractConflictFilesFromGitError(tmpDir, err);
				return {
					aborted: false,
					status: "conflict",
					baseSha: currentBaseSha,
					results: [],
					...(conflictFiles.length > 0 ? { conflictFiles } : {}),
				};
			}
		}

		// Step 3: Overlay untracked non-state files from the frozen worker worktree.
		const untrackedRaw = runGitText(options.worktreePath, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			"--",
			...STATE_PATHSPECS,
		]);
		if (untrackedRaw) {
			const srcRoot = resolve(options.worktreePath);
			const dstRoot = resolve(tmpDir);
			const conflicts: string[] = [];
			for (const rel of splitGitNulPaths(untrackedRaw)) {
				const src = resolve(srcRoot, rel);
				const dst = resolve(dstRoot, rel);
				if (!isPathWithinRoot(srcRoot, src) || !isPathWithinRoot(dstRoot, dst)) continue;
				try {
					const st = lstatSync(src);
					if (st.isSymbolicLink()) {
						const linkTarget = readlinkSync(src);
						let dstStat: ReturnType<typeof lstatSync> | undefined;
						try {
							dstStat = lstatSync(dst);
						} catch {
							dstStat = undefined;
						}
						if (dstStat) {
							if (!dstStat.isSymbolicLink() || readlinkSync(dst) !== linkTarget) {
								conflicts.push(rel);
							}
						} else if (overlayPathHasNonDirectoryAncestor(dstRoot, dst)) {
							conflicts.push(rel);
						} else {
							mkdirSync(dirname(dst), { recursive: true });
							symlinkSync(linkTarget, dst);
						}
						continue;
					}
					if (!st.isFile()) continue;
					let dstStat: ReturnType<typeof lstatSync> | undefined;
					try {
						dstStat = lstatSync(dst);
					} catch {
						dstStat = undefined;
					}
					if (dstStat) {
						if (!dstStat.isFile() || !readFileSync(dst).equals(readFileSync(src))) {
							conflicts.push(rel);
							continue;
						}
					} else if (overlayPathHasNonDirectoryAncestor(dstRoot, dst)) {
						conflicts.push(rel);
					} else {
						mkdirSync(dirname(dst), { recursive: true });
						copyFileSync(src, dst);
					}
				} catch (err) {
					if (isOverlayPathConflictError(err)) conflicts.push(rel);
					// Ignore unreadable ephemeral files.
				}
			}
			if (conflicts.length > 0) {
				return {
					aborted: false,
					status: "conflict",
					baseSha: currentBaseSha,
					results: [],
					conflictFiles: conflicts.sort(),
				};
			}
		}

		if (options.checks.length === 0) {
			return {
				aborted: false,
				status: "passed",
				baseSha: currentBaseSha,
				results: [],
			};
		}

		// Step 4: Execute acceptance checks inside the integrated candidate worktree (never reusing old-base passes).
		const run = await options.runner.runChecks({
			paths: options.paths,
			taskId: options.taskId,
			version: options.version,
			owner: options.owner,
			cwd: tmpDir,
			checks: options.checks,
			logTag: "integration",
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		});
		if (run.aborted) {
			return {
				aborted: true,
				status: "failed",
				baseSha: currentBaseSha,
				results: run.results,
			};
		}
		if (!run.ok) {
			return {
				aborted: false,
				status: "failed",
				baseSha: currentBaseSha,
				results: run.results,
				...(run.firstFailure ? { firstFailure: run.firstFailure } : {}),
			};
		}
		return {
			aborted: false,
			status: "passed",
			baseSha: currentBaseSha,
			results: run.results,
		};
	} finally {
		try {
			execFileSync("git", ["worktree", "remove", "--force", tmpDir], {
				cwd: options.targetDir,
				timeout: GIT_EXEC_TIMEOUT_MS * 2,
				stdio: ["ignore", "ignore", "ignore"],
				env: gitEnv,
			});
		} catch {
			try {
				rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// Best effort.
			}
			try {
				execFileSync("git", ["worktree", "prune"], {
					cwd: options.targetDir,
					timeout: GIT_EXEC_TIMEOUT_MS,
					stdio: ["ignore", "ignore", "ignore"],
					env: gitEnv,
				});
			} catch {
				// Best effort.
			}
		}
		try {
			if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best effort.
		}
	}
}

export interface TaskDeliveryWorktree {
	/** Directory actually holding the delivered content (isolated worktree, department manager worktree, or cwd). */
	root: string;
	/** Backing worktree record when one exists (isolated worktree or the manager's department main-branch worktree). */
	record?: WorktreeRecord;
	/** True only for an isolated worktree (the branch settled with `merge: true`). */
	isolated: boolean;
	/** Repository/base directory used for base-branch drift checks. */
	targetDir: string;
	baseBranch?: string;
}

/**
 * Resolve the directory where a task or workflow's delivered content really lives. Department managers have no
 * isolated per-task worktree; their delivery is the department main-branch worktree, so checks, verification
 * fingerprints, and drift comparisons use that worktree instead of the root cwd.
 */
export function resolveTaskDeliveryWorktree(
	host: RuntimeHost,
	taskId: string,
	member?: string,
): TaskDeliveryWorktree {
	const wt = host.worktreeOf(taskId);
	if (wt && !isDepartmentWorktree(wt)) {
		const deptName = host.resolveWorktreeDepartment(wt);
		const deptWt = deptName ? host.departmentWorktreeOf(deptName) : undefined;
		const targetDir = deptWt && existsSync(deptWt.path) ? deptWt.path : host.cwd;
		const root = existsSync(wt.path) ? wt.path : targetDir;
		return {
			root,
			record: wt,
			isolated: true,
			targetDir,
			...(wt.base ? { baseBranch: wt.base } : {}),
		};
	}
	const target = member ?? host.assignedTasks.get(taskId)?.target;
	const home = target ? host.homeWorktreeOf(target) : undefined;
	if (home && existsSync(home.path)) {
		return {
			root: home.path,
			record: home,
			isolated: false,
			targetDir: host.cwd,
			...(home.base ? { baseBranch: home.base } : {}),
		};
	}
	return { root: host.cwd, isolated: false, targetDir: host.cwd };
}

/** Record a trustworthy verification command observed from a member's bash execution onto the worktree verification cache. */
export function observeMemberVerificationForHost(
	host: RuntimeHost,
	member: string,
	active: Member,
	event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
): void {
	if (host.closing || host.stopped) return;
	if (!isTrustworthyVerificationCommand(event.command)) return;
	const trackedTaskId = host.tracker.get(member)?.taskId;
	let rec = trackedTaskId ? host.assignedTasks.get(trackedTaskId) : undefined;
	if (!rec || rec.target !== member) {
		const activeOwn = host.assignedTasksOf(member).filter(
			(r) => !r.waitingDependency && (r.state === "active" || r.state === "queued"),
		);
		if (activeOwn.length === 1) rec = activeOwn[0];
	}
	if (!rec) return;
	const worktreeTaskId = rec.workflowId ?? rec.reviewOf ?? rec.taskId;
	const ledgerTaskId = rec.reviewOf ?? rec.taskId;
	const source: VerificationSource =
		rec.reviewOf || active.role === "reviewer" ? "reviewer" : "worker";
	const targetRec = rec.reviewOf ? host.assignedTasks.get(rec.reviewOf) : rec;
	const baseRoot = resolveTaskDeliveryWorktree(host, worktreeTaskId, targetRec?.target ?? active.name).root;
	const canonicalBase = resolve(baseRoot);
	const canonicalCwd = resolve(event.cwd || baseRoot);
	if (!isPathWithinRoot(canonicalBase, canonicalCwd)) {
		return;
	}
	const relCwd = canonicalCwd === canonicalBase ? "." : relative(canonicalBase, canonicalCwd).replace(/\\/g, "/");
	const fingerprint = computeWorktreeContentFingerprint(canonicalBase);
	if (!fingerprint) return;
	const exitCode = event.ok ? 0 : 1;
	const summary = extractBgCheckSummary(`${event.command}\n${event.outputTail ?? ""}`, exitCode);
	recordTaskVerification(host.paths, ledgerTaskId, {
		command: event.command,
		relCwd,
		fingerprint,
		ok: event.ok,
		exitCode,
		durationMs: event.durationMs,
		source,
		actor: member,
		...(summary.length > 0 ? { summary } : {}),
		at: Date.now(),
	});
}
