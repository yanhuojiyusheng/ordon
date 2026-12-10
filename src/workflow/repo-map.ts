import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { StewardPaths } from "../project/paths.js";

const IGNORED_DIRS = new Set([
	".git",
	".pi",
	".steward",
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

/** Breadth-first ordering: shallower first, source before docs, same depth sorted lexicographically by path. */
function sortFilesBreadthFirst(files: string[]): string[] {
	return [...files].sort((a, b) => {
		const depthA = a.split("/").length;
		const depthB = b.split("/").length;
		if (depthA !== depthB) return depthA - depthB;
		const mdA = extname(a).toLowerCase() === ".md" ? 1 : 0;
		const mdB = extname(b).toLowerCase() === ".md" ? 1 : 0;
		if (mdA !== mdB) return mdA - mdB;
		return a.localeCompare(b);
	});
}

function collectGitFiles(root: string, maxDepth: number, maxFiles: number): string[] | undefined {
	try {
		// -z uses NUL separators and disables core.quotepath's C escaping, giving native byte paths;
		// so do not trim or replace backslashes: leading spaces and `\` inside file names are both legal POSIX name characters.
		const stdout = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2_000,
		});
		const filtered = stdout
			.split("\0")
			.filter((rel) => rel && !isIgnoredRelPath(rel, maxDepth));
		return sortFilesBreadthFirst(filtered).slice(0, maxFiles);
	} catch {
		return undefined;
	}
}

function collectFiles(
	root: string,
	startDir: string,
	maxDepth: number,
	maxFiles: number,
	out: string[],
): void {
	// Non-git directories fall back to filesystem BFS, so a single deep directory cannot exhaust the maxFiles quota early.
	const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }];
	while (queue.length > 0 && out.length < maxFiles) {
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
			if (out.length >= maxFiles) break;
			out.push(rel);
		}
	}
}

/**
 * Build a compact repository skeleton (directories + files + key exported symbol names) at zero model token cost.
 */
export function buildRepoSkeleton(
	root: string,
	options: { maxFiles?: number; maxDepth?: number; maxChars?: number } = {},
): string {
	const maxFiles = options.maxFiles ?? 200;
	const maxDepth = options.maxDepth ?? 6;
	const maxChars = options.maxChars ?? 3000;
	const gitFiles = collectGitFiles(root, maxDepth, maxFiles);
	const files = gitFiles ?? (() => {
		const collected: string[] = [];
		collectFiles(root, root, maxDepth, maxFiles, collected);
		return collected;
	})();
	if (files.length === 0) return "";

	const byDir = new Map<string, string[]>();
	for (const rel of files) {
		const slash = rel.lastIndexOf("/");
		const dir = slash >= 0 ? rel.slice(0, slash) : ".";
		const name = slash >= 0 ? rel.slice(slash + 1) : rel;
		const content = readTextBounded(join(root, rel));
		const symbols = content
			? extractSymbols(rel, content, 5).map((s) => s.label.split(/\s+/).at(-1) ?? s.label)
			: [];
		const item = symbols.length ? `${name} (${symbols.join(", ")})` : name;
		const group = byDir.get(dir);
		if (group) group.push(item);
		else byDir.set(dir, [item]);
	}

	const lines: string[] = [];
	let total = 0;
	for (const [dir, items] of byDir) {
		const line = `${dir}/: ${items.join(" | ")}`;
		const remaining = maxChars - total;
		if (line.length > remaining) {
			const notice = "… (repo skeleton truncated at size limit; use rg/ls for the remaining directories)";
			if (remaining >= 1) lines.push(remaining >= notice.length ? notice : "…");
			break;
		}
		lines.push(line);
		total += line.length + 1;
	}
	return lines.join("\n");
}

/** Write the global repository skeleton to the state root `map.md` (default team `.pi/steward/`, named team `teams/<name>/`); degrade silently to undefined on failure. `root` lets nested departments refresh against the actual merged directory. */
export function writeRepoSkeleton(paths: StewardPaths, root = paths.projectRoot): string | undefined {
	try {
		const skeleton = buildRepoSkeleton(root);
		if (!skeleton) return undefined;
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
		return target;
	} catch {
		return undefined;
	}
}
