/**
 * Pure, strip-types-safe base-branch `[Integration Drift]` probe shared by Host
 * (`acceptance-runner.ts`, `graph-query.ts`, `graph-engine.ts`, `worktree-coordinator.ts`)
 * and Rack disk queries (`src/rack/member-tasks.ts`).
 *
 * Uses canonical `PROJECT_PATHS` so nested/legacy Steward state directories are excluded
 * identically across both processes. Relative value imports keep the `.ts` suffix for Node
 * `--experimental-strip-types`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SAFE_HOST_GIT_CONFIG_ARGS, sanitizedGitEnv } from "../project/git-env.ts";
import type { AcceptanceCheckResult, IntegrationDriftReport } from "./acceptance.ts";
import { matchesWriteScope, normalizeScopePath, writeScopeEntryPath, type WriteScopeEntry } from "./brief.ts";
import { computeWorktreeContentFingerprint, isPathWithinRoot } from "./worktree-fingerprint.ts";
import { PROJECT_PATHS, verifyLinkedWorktreeGitIntegrity } from "./worktree-git-state.ts";

const GIT_EXEC_TIMEOUT_MS = 10_000;

function runGitText(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): string | undefined {
	if (!verifyLinkedWorktreeGitIntegrity(cwd).ok) return undefined;
	try {
		return execFileSync("git", [...SAFE_HOST_GIT_CONFIG_ARGS, "-c", "core.quotePath=false", ...args], {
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

function isGitAncestor(cwd: string, ancestorSha: string, descendantSha: string): boolean {
	if (!verifyLinkedWorktreeGitIntegrity(cwd).ok) return false;
	try {
		execFileSync("git", [...SAFE_HOST_GIT_CONFIG_ARGS, "merge-base", "--is-ancestor", ancestorSha, descendantSha], {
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
	const diff = runGitText(worktreePath, ["diff", "-U0", "--no-renames", baseSha, "--", ...PROJECT_PATHS], 2 * 1024 * 1024);
	if (diff) chunks.push(diff);
	const untrackedRaw = runGitText(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...PROJECT_PATHS]);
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
	/** Optional pre-probed git SHAs / changed-file list shared across a batch query to avoid redundant git subprocesses. */
	precomputed?: {
		resolvedBranch?: string;
		currentBaseSha?: string;
		wtHead?: string;
		wtMergeBase?: string;
		/** Optional callback/cache for `git diff --name-only <effectiveBaseSha>..currentBaseSha` shared across sibling workflows. */
		getBaseChangedFiles?: (effectiveBaseSha: string, currentBaseSha: string) => readonly string[] | undefined;
	};
}

export interface SettlementDriftBatchCache {
	resolveBase(targetDir: string, baseBranch?: string): { resolvedBranch?: string; currentBaseSha?: string };
	mergeBase(targetDir: string, wtHead: string, currentBaseSha: string): string | undefined;
	getBaseChangedFiles(targetDir: string, effectiveBaseSha: string, currentBaseSha: string): readonly string[] | undefined;
}

/**
 * Per-query git lookup cache shared across all workflows inspected in one `get_wf` call:
 * resolves target branch HEAD once per `(targetDir, baseBranch)` and base changed files once per
 * `(targetDir, effectiveBaseSha, currentBaseSha)` instead of repeating them per workflow.
 */
export function createSettlementDriftBatchCache(): SettlementDriftBatchCache {
	const baseCache = new Map<string, { resolvedBranch?: string; currentBaseSha?: string }>();
	const baseFilesCache = new Map<string, readonly string[] | undefined>();
	return {
		resolveBase(targetDir: string, baseBranch?: string) {
			const cleanBranch = baseBranch?.trim() || "";
			const key = `${targetDir}\0${cleanBranch}`;
			const hit = baseCache.get(key);
			if (hit) return hit;
			const resolvedBranch =
				cleanBranch ||
				runGitText(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() ||
				undefined;
			const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
			const currentBaseSha = runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim() || undefined;
			const val = {
				...(resolvedBranch ? { resolvedBranch } : {}),
				...(currentBaseSha ? { currentBaseSha } : {}),
			};
			baseCache.set(key, val);
			return val;
		},
		mergeBase(targetDir: string, wtHead: string, currentBaseSha: string): string | undefined {
			if (!wtHead || !currentBaseSha) return undefined;
			if (wtHead === currentBaseSha) return wtHead;
			return runGitText(targetDir, ["merge-base", wtHead, currentBaseSha])?.trim() || undefined;
		},
		getBaseChangedFiles(targetDir: string, effectiveBaseSha: string, currentBaseSha: string): readonly string[] | undefined {
			const key = `${targetDir}\0${effectiveBaseSha}\0${currentBaseSha}`;
			if (baseFilesCache.has(key)) return baseFilesCache.get(key);
			const raw = runGitText(targetDir, [
				"diff",
				"--name-only",
				"-z",
				"--no-renames",
				`${effectiveBaseSha}..${currentBaseSha}`,
				"--",
				...PROJECT_PATHS,
			]);
			const files = raw === undefined ? undefined : [...new Set(splitGitNulPaths(raw))].sort();
			baseFilesCache.set(key, files);
			return files;
		},
	};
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
	const { worktreePath, targetDir, state, precomputed } = options;
	const resolvedBranch =
		precomputed?.resolvedBranch?.trim() ||
		state?.baseBranch?.trim() ||
		options.baseBranch?.trim() ||
		runGitText(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() ||
		undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const baseLabel = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : undefined;
	const currentBaseSha =
		precomputed?.currentBaseSha?.trim() || runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim();

	let wtHead: string | undefined;
	let wtMergeBase: string | undefined;
	let diverged = false;
	if (worktreePath && existsSync(worktreePath)) {
		wtHead = precomputed?.wtHead?.trim() || runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
		if (wtHead && currentBaseSha) {
			wtMergeBase =
				precomputed?.wtMergeBase?.trim() ||
				runGitText(targetDir, ["merge-base", wtHead, currentBaseSha])?.trim();
			if (!wtMergeBase) {
				diverged = true;
			}
		}
	}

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
		const liveFingerprint = computeWorktreeContentFingerprint(worktreePath);
		if (liveFingerprint && liveFingerprint !== state.contentFingerprint) {
			worktreeModifiedAfterDeliver = true;
		}
	}

	const overlappingFiles: string[] = [];
	const relatedModuleFiles: string[] = [];
	const affectedSymbols: string[] = [];

	if ((aheadCommits > 0 || diverged) && effectiveBaseSha && currentBaseSha) {
		const cachedBaseFiles = precomputed?.getBaseChangedFiles?.(effectiveBaseSha, currentBaseSha);
		const baseChangedFiles = cachedBaseFiles
			? [...cachedBaseFiles]
			: [
					...new Set(
						splitGitNulPaths(
							runGitText(targetDir, [
								"diff",
								"--name-only",
								"-z",
								"--no-renames",
								`${effectiveBaseSha}..${currentBaseSha}`,
								"--",
								...PROJECT_PATHS,
							]),
						),
					),
				].sort();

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
					...PROJECT_PATHS,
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
					...PROJECT_PATHS,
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
				verificationNotes.push(`Integrated check passed on earlier base (${shortSha}); base advanced again`);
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
