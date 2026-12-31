import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sanitizedGitEnv } from "../project/git-env.ts";
import type { OrdonPaths } from "../project/paths.js";

const IGNORED_DIRS = new Set([
	".git",
	".pi",
	".ordon",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
	".next",
	".nuxt",
	"target",
	"vendor",
]);

const SOURCE_EXTS = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".py",
	".go",
	".rs",
	".md",
]);

interface SymbolEntry {
	line: number;
	label: string;
}

const MAX_READ_BYTES = 128 * 1024;

function readTextBounded(file: string): string | undefined {
	try {
		const stat = statSync(file);
		if (!stat.isFile() || stat.size > MAX_READ_BYTES) return undefined;
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

const JS_CONTROL_KEYWORDS = new Set([
	"if",
	"else",
	"for",
	"while",
	"do",
	"switch",
	"catch",
	"try",
	"finally",
	"return",
	"throw",
	"with",
	"new",
	"super",
	"typeof",
	"delete",
	"void",
	"await",
	"function",
	"class",
	"constructor",
]);

/** Extract lightweight top-level symbols and class/impl method line numbers from source by language (no external parser). */
export function extractSymbols(filePath: string, content: string, maxSymbols = 12): SymbolEntry[] {
	const ext = extname(filePath).toLowerCase();
	const lines = content.split(/\r?\n/);
	const out: SymbolEntry[] = [];
	const push = (line: number, label: string) => {
		if (out.length >= maxSymbols) return;
		const clean = label.replace(/\s+/g, " ").trim();
		if (clean) out.push({ line, label: clean });
	};

	if (ext === ".md") {
		for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
			const match = /^(#{1,2})\s+(.+)$/.exec(lines[i] ?? "");
			if (match) push(i + 1, `${match[1]} ${match[2]}`);
		}
		return out;
	}

	if (ext === ".py") {
		let currentClass: string | undefined;
		for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
			const line = lines[i] ?? "";
			const top = /^(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
			if (top) {
				currentClass = top[1] === "class" ? top[2] : undefined;
				push(i + 1, top[0]);
				continue;
			}
			if (line.trim() && !/^\s/.test(line) && !line.startsWith("#")) {
				currentClass = undefined;
				continue;
			}
			if (currentClass) {
				const method = /^[ \t]{1,4}(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
				if (method?.[1] && !method[1].startsWith("__")) {
					push(i + 1, `def ${currentClass}.${method[1]}`);
				}
			}
		}
		return out;
	}

	if (ext === ".go") {
		for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
			const match = /^(?:func(?:\s*\([^)]+\))?\s+[A-Za-z_][A-Za-z0-9_]*|type\s+[A-Za-z_][A-Za-z0-9_]*\s+(?:struct|interface))/.exec(lines[i] ?? "");
			if (match) push(i + 1, match[0]);
		}
		return out;
	}

	if (ext === ".rs") {
		let currentImpl: string | undefined;
		for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
			const line = lines[i] ?? "";
			if (/^\}/.test(line)) {
				currentImpl = undefined;
				continue;
			}
			const implMatch = /^impl(?:<[^>]*>)?\s+(?:[A-Za-z_][A-Za-z0-9_:<>]*\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
			if (implMatch) {
				currentImpl = implMatch[1];
				push(i + 1, line.replace(/\{.*$/, "").trim());
				continue;
			}
			const top = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+[A-Za-z_][A-Za-z0-9_:<>\s]*/.exec(line);
			if (top) {
				push(i + 1, top[0].replace(/\{.*$/, "").trim());
				continue;
			}
			if (currentImpl) {
				const method = /^[ \t]{1,4}(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
				if (method?.[1]) push(i + 1, `fn ${currentImpl}::${method[1]}`);
			}
		}
		return out;
	}

	// TS / JS / MJS / CJS: extract top-level declarations plus methods inside class bodies.
	let currentClass: string | undefined;
	for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
		const line = lines[i] ?? "";
		if (/^\}/.test(line)) {
			currentClass = undefined;
			continue;
		}
		const match = /^(export\s+(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function|class|interface|type|enum|const)|(?:async\s+)?function|(?:abstract\s+)?class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
		if (match) {
			const kind = match[1]?.replace(/\s+/g, " ").trim() ?? "";
			const name = match[2] ?? "";
			if (/\bclass$/.test(kind)) currentClass = name;
			else if (!/^\s/.test(line)) currentClass = undefined;
			push(i + 1, `${kind} ${name}`);
			continue;
		}
		if (currentClass) {
			const method = /^[ \t]{1,4}(?:(?:public|private|protected|static|readonly|override|abstract|async)\s+)*(?:get\s+|set\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}\n]*>)?\s*\([^)]*\)\s*(?::[^{=\n]+)?\{/.exec(line);
			const name = method?.[1];
			if (name && !JS_CONTROL_KEYWORDS.has(name)) {
				push(i + 1, `${currentClass}.${name}`);
			}
		}
	}
	return out;
}

function isIgnoredRelPath(rel: string, maxDepth: number): boolean {
	const parts = rel.split("/");
	if (parts.length - 1 > maxDepth) return true;
	for (let i = 0; i < parts.length - 1; i++) {
		const seg = parts[i]!;
		if (IGNORED_DIRS.has(seg) || seg.startsWith(".")) return true;
	}
	const file = parts.at(-1) ?? "";
	if (!file || file.startsWith(".")) return true;
	return !SOURCE_EXTS.has(extname(file).toLowerCase());
}

const PRIMARY_SOURCE_TOP_DIRS = new Set([
	"src",
	"app",
	"lib",
	"core",
	"server",
	"client",
	"web",
	"ui",
	"api",
	"cmd",
	"internal",
	"pkg",
	"packages",
	"crates",
	"modules",
]);

const TEST_TOP_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e"]);

const SECONDARY_TOP_DIRS = new Set([
	"bin",
	"scripts",
	"extensions",
	"docs",
	"doc",
	"examples",
	"example",
	"samples",
	"fixtures",
	"benchmarks",
]);

function topDirOf(relOrDir: string): string {
	if (!relOrDir || relOrDir === ".") return ".";
	const slash = relOrDir.indexOf("/");
	return slash >= 0 ? relOrDir.slice(0, slash) : relOrDir;
}

function dirPriorityTier(dir: string): number {
	const top = topDirOf(dir).toLowerCase();
	if (PRIMARY_SOURCE_TOP_DIRS.has(top)) return 0;
	if (TEST_TOP_DIRS.has(top)) return 1;
	if (SECONDARY_TOP_DIRS.has(top)) return 3;
	return 2;
}

function compareDirOrder(dirA: string, dirB: string): number {
	const tierA = dirPriorityTier(dirA);
	const tierB = dirPriorityTier(dirB);
	if (tierA !== tierB) return tierA - tierB;
	const depthA = dirA === "." ? 0 : dirA.split("/").length;
	const depthB = dirB === "." ? 0 : dirB.split("/").length;
	if (depthA !== depthB) return depthA - depthB;
	return dirA.localeCompare(dirB);
}

/** Priority-aware breadth-first ordering: primary source roots (`src/`, `web/`, `lib/`, …) first, then tests, then root/other, then auxiliary dirs; within a tier, shallower and code before docs. */
function sortFilesBreadthFirst(files: string[]): string[] {
	return [...files].sort((a, b) => {
		const dirA = a.includes("/") ? a.slice(0, a.lastIndexOf("/")) : ".";
		const dirB = b.includes("/") ? b.slice(0, b.lastIndexOf("/")) : ".";
		const tierA = dirPriorityTier(dirA);
		const tierB = dirPriorityTier(dirB);
		if (tierA !== tierB) return tierA - tierB;
		const depthA = a.split("/").length;
		const depthB = b.split("/").length;
		if (depthA !== depthB) return depthA - depthB;
		const mdA = extname(a).toLowerCase() === ".md" ? 1 : 0;
		const mdB = extname(b).toLowerCase() === ".md" ? 1 : 0;
		if (mdA !== mdB) return mdA - mdB;
		return a.localeCompare(b);
	});
}

function collectGitFiles(root: string, maxDepth: number, maxFiles?: number): string[] | undefined {
	try {
		// -z uses NUL separators and disables core.quotepath's C escaping, giving native byte paths;
		// so do not trim or replace backslashes: leading spaces and `\` inside file names are both legal POSIX name characters.
		const stdout = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2_000,
			env: sanitizedGitEnv(),
		});
		const filtered = stdout
			.split("\0")
			.filter((rel) => rel && !isIgnoredRelPath(rel, maxDepth));
		const sorted = sortFilesBreadthFirst(filtered);
		return maxFiles === undefined ? sorted : sorted.slice(0, maxFiles);
	} catch {
		return undefined;
	}
}

function collectFiles(
	root: string,
	startDir: string,
	maxDepth: number,
	maxFiles: number | undefined,
	out: string[],
): void {
	// Non-git directories fall back to filesystem BFS, so a single deep directory cannot exhaust the maxFiles quota early.
	const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }];
	while (queue.length > 0 && (maxFiles === undefined || out.length < maxFiles)) {
		const current = queue.shift()!;
		if (current.depth > maxDepth) continue;
		let entries;
		try {
			entries = readdirSync(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		const codeFiles: string[] = [];
		const docFiles: string[] = [];
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				if (current.depth < maxDepth && !IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
					queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
				}
				continue;
			}
			if (entry.isFile()) {
				const ext = extname(entry.name).toLowerCase();
				if (!SOURCE_EXTS.has(ext)) continue;
				const rel = relative(root, join(current.dir, entry.name)).split(sep).join("/");
				if (ext === ".md") docFiles.push(rel);
				else codeFiles.push(rel);
			}
		}
		for (const rel of [...codeFiles, ...docFiles]) {
			if (maxFiles !== undefined && out.length >= maxFiles) break;
			out.push(rel);
		}
	}
}

const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_CHARS = 3000;
const SKELETON_SYMBOL_LIMIT = 5;

/** Minimum interval between throttled rebuilds for plain content edits; structural changes always rebuild immediately. */
export const DEFAULT_REPO_MAP_THROTTLE_MS = 2_000;

interface RepoSkeletonSnapshot {
	text: string;
	files: string[];
	symbols: Map<string, string[]>;
}

interface RepoMapCache {
	root: string;
	files: Set<string>;
	allFiles: Set<string>;
	symbols: Map<string, string[]>;
	builtAt: number;
}

/** Last written skeleton per `map.md` target, so a write/edit that cannot change the map skips the full rebuild. */
const repoMapCache = new Map<string, RepoMapCache>();

function collectSkeletonFiles(root: string, maxDepth: number, maxFiles?: number): string[] {
	const gitFiles = collectGitFiles(root, maxDepth, maxFiles);
	if (gitFiles) return gitFiles;
	const collected: string[] = [];
	collectFiles(root, root, maxDepth, undefined, collected);
	const sorted = sortFilesBreadthFirst(collected);
	return maxFiles === undefined ? sorted : sorted.slice(0, maxFiles);
}

function skeletonSymbols(rel: string, content: string): string[] {
	return extractSymbols(rel, content, SKELETON_SYMBOL_LIMIT).map((s) => s.label.split(/\s+/).at(-1) ?? s.label);
}

function formatTopLevelDirSummary(allFiles: readonly string[]): string {
	const counts = new Map<string, number>();
	for (const rel of allFiles) {
		const top = rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : ".";
		counts.set(top, (counts.get(top) ?? 0) + 1);
	}
	const ordered = [...counts.entries()].sort((a, b) => compareDirOrder(a[0], b[0]));
	return `[dirs] ${ordered.map(([d, n]) => `${d}/ (${n})`).join(", ")}`;
}

/** Render the skeleton text and remember each file's symbol labels, so a later hint can detect a symbol-skeleton change without re-listing the repo. */
function compileSkeleton(
	root: string,
	files: string[],
	maxChars: number,
	allFilesForSummary: readonly string[] = files,
): RepoSkeletonSnapshot {
	const byDir = new Map<string, string[]>();
	const symbolsByFile = new Map<string, string[]>();
	for (const rel of files) {
		const slash = rel.lastIndexOf("/");
		const dir = slash >= 0 ? rel.slice(0, slash) : ".";
		const name = slash >= 0 ? rel.slice(slash + 1) : rel;
		const content = readTextBounded(join(root, rel));
		const symbols = content ? skeletonSymbols(rel, content) : [];
		symbolsByFile.set(rel, symbols);
		const item = symbols.length ? `${name} (${symbols.join(", ")})` : name;
		const group = byDir.get(dir);
		if (group) group.push(item);
		else byDir.set(dir, [item]);
	}

	const orderedDirs = [...byDir.entries()].sort((a, b) => compareDirOrder(a[0], b[0]));
	const dirLines = orderedDirs.map(([dir, items]) => `${dir}/: ${items.join(" | ")}`);
	const fullLength = dirLines.reduce((acc, line, idx) => acc + line.length + (idx > 0 ? 1 : 0), 0);

	const lines: string[] = [];
	let total = 0;
	// When the skeleton will truncate across multiple top-level directories, lead with a compact 1-line top-level
	// directory inventory so every top-level directory (`src/`, `web/`, `tests/`, `scripts/`, …) is always visible.
	if (fullLength > maxChars && maxChars > 0) {
		const topDirs = new Set(allFilesForSummary.map((rel) => (rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : ".")));
		if (topDirs.size > 1) {
			const summaryLine = formatTopLevelDirSummary(allFilesForSummary);
			if (summaryLine.length + 2 < maxChars) {
				lines.push(summaryLine);
				total += summaryLine.length + 1;
			}
		}
	}

	for (const [dir, items] of orderedDirs) {
		const line = `${dir}/: ${items.join(" | ")}`;
		const remaining = maxChars - total;
		if (line.length > remaining) {
			const prefix = `${dir}/: `;
			const ellipsis = " | …";
			// If a single large directory (e.g. a flat `src/` with dozens of files) exceeds the remaining budget,
			// include as many leading file entries as fit instead of dropping the whole directory silently.
			if (remaining > prefix.length + ellipsis.length) {
				let partial = prefix;
				let included = 0;
				for (const item of items) {
					const piece = included === 0 ? item : ` | ${item}`;
					if (partial.length + piece.length + ellipsis.length > remaining) break;
					partial += piece;
					included += 1;
				}
				if (included > 0) {
					lines.push(`${partial}${ellipsis}`);
					total += partial.length + ellipsis.length + 1;
					const afterRemaining = maxChars - total;
					const notice = "… (repo skeleton truncated at size limit; use rg/ls for the remaining directories)";
					if (afterRemaining >= notice.length) lines.push(notice);
					break;
				}
			}
			const notice = "… (repo skeleton truncated at size limit; use rg/ls for the remaining directories)";
			if (remaining >= 1) lines.push(remaining >= notice.length ? notice : "…");
			break;
		}
		lines.push(line);
		total += line.length + 1;
	}
	return { text: lines.join("\n"), files, symbols: symbolsByFile };
}

/**
 * Build a compact repository skeleton (directories + files + key exported symbol names) at zero model token cost.
 */
export function buildRepoSkeleton(
	root: string,
	options: { maxFiles?: number; maxDepth?: number; maxChars?: number } = {},
): string {
	const allFiles = collectSkeletonFiles(root, options.maxDepth ?? DEFAULT_MAX_DEPTH);
	if (allFiles.length === 0) return "";
	const files = allFiles.slice(0, options.maxFiles ?? DEFAULT_MAX_FILES);
	return compileSkeleton(root, files, options.maxChars ?? DEFAULT_MAX_CHARS, allFiles).text;
}

/** Write the global repository skeleton to the state root `map.md` (default team `.pi/ordon/`, named team `teams/<name>/`); degrade silently to undefined on failure. `root` lets nested departments refresh against the actual merged directory. */
export function writeRepoSkeleton(paths: OrdonPaths, root = paths.projectRoot): string | undefined {
	try {
		const allFiles = collectSkeletonFiles(root, DEFAULT_MAX_DEPTH);
		if (allFiles.length === 0) {
			repoMapCache.delete(join(paths.root, "map.md"));
			return undefined;
		}
		const files = allFiles.slice(0, DEFAULT_MAX_FILES);
		const snapshot = compileSkeleton(root, files, DEFAULT_MAX_CHARS, allFiles);
		const skeleton = snapshot.text;
		mkdirSync(paths.root, { recursive: true });
		const body = [
			"# Repository code skeleton (auto-generated)",
			"",
			"Locate directories and exported symbols in this skeleton first, then read files selectively; no need to scan the whole repo.",
			"",
			"```",
			skeleton,
			"```",
			"",
		].join("\n");
		const target = join(paths.root, "map.md");
		const tmp = `${target}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, body, "utf8");
			renameSync(tmp, target);
		} catch (error) {
			try {
				unlinkSync(tmp);
			} catch {
				// The temp file may not exist yet; a cleanup failure does not change the degradation semantics.
			}
			throw error;
		}
		repoMapCache.set(target, {
			root,
			files: new Set(files),
			allFiles: new Set(allFiles),
			symbols: snapshot.symbols,
			builtAt: Date.now(),
		});
		return target;
	} catch {
		return undefined;
	}
}

/** Map a written path back to a repo-relative source path; undefined means the write cannot affect the skeleton (outside the root or an ignored path). */
/** @internal Exported for path-containment regression tests. */
export function toRepoRelevantPath(root: string, hintPath: string): string | undefined {
	const abs = isAbsolute(hintPath) ? hintPath : resolve(root, hintPath);
	const rel = relative(root, abs).split(sep).join("/");
	if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return undefined;
	if (isIgnoredRelPath(rel, DEFAULT_MAX_DEPTH)) return undefined;
	return rel;
}

/**
 * Refresh `map.md` only when a write/edit can actually change it: a new or deleted file, a changed symbol skeleton,
 * or a plain content edit past the throttle window. Content-only churn inside the window is skipped instead of
 * re-running `git ls-files` plus the per-file scan on every single tool result.
 */
export function refreshRepoSkeleton(
	paths: OrdonPaths,
	root = paths.projectRoot,
	options: { hintPath?: string; now?: number; throttleMs?: number } = {},
): string | undefined {
	const throttleMs = options.throttleMs ?? DEFAULT_REPO_MAP_THROTTLE_MS;
	const now = options.now ?? Date.now();
	const target = join(paths.root, "map.md");
	const rel = options.hintPath === undefined ? undefined : toRepoRelevantPath(root, options.hintPath);
	if (options.hintPath !== undefined && rel === undefined) return undefined;
	const cached = repoMapCache.get(target);
	if (cached && cached.root === root) {
		if (rel !== undefined) {
			const file = join(root, rel);
			if (!cached.allFiles.has(rel)) {
				// The tool_call hook runs before the write: a not-yet-created path is deferred to the post-write refresh.
				if (!existsSync(file)) return undefined;
				return writeRepoSkeleton(paths, root);
			}
			if (!existsSync(file)) {
				// Only a real deletion is structural: an oversized or unreadable file still exists and is subject to the throttle.
				return writeRepoSkeleton(paths, root);
			}
			if (cached.files.has(rel)) {
				const content = readTextBounded(file);
				const symbols = content === undefined ? undefined : skeletonSymbols(rel, content);
				const previous = cached.symbols.get(rel) ?? [];
				if (symbols !== undefined && (symbols.length !== previous.length || symbols.some((label, i) => label !== previous[i]))) {
					return writeRepoSkeleton(paths, root);
				}
			}
		}
		if (now - cached.builtAt < throttleMs) return undefined;
	}
	return writeRepoSkeleton(paths, root);
}
