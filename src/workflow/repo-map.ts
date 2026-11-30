import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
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

/** 从源码中按语言提取轻量顶层符号与行号（不依赖外部解析器）。 */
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
		for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
			const match = /^(?:async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(lines[i] ?? "");
			if (match) push(i + 1, match[0]);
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
		for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
			const match = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+[A-Za-z_][A-Za-z0-9_:<>\s]*/.exec(lines[i] ?? "");
			if (match) push(i + 1, match[0].replace(/\{.*$/, "").trim());
		}
		return out;
	}

	// TS / JS / MJS / CJS
	for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
		const line = lines[i] ?? "";
		const match = /^(export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const)|(?:async\s+)?function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
		if (match) {
			const kind = match[1]?.replace(/\s+/g, " ").trim() ?? "";
			const name = match[2] ?? "";
			push(i + 1, `${kind} ${name}`);
		}
	}
	return out;
}

function collectFiles(
	root: string,
	dir: string,
	depth: number,
	maxDepth: number,
	maxFiles: number,
	out: string[],
): void {
	if (depth > maxDepth || out.length >= maxFiles) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	const dirs: string[] = [];
	for (const entry of entries) {
		if (out.length >= maxFiles) break;
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) {
			if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
				dirs.push(join(dir, entry.name));
			}
			continue;
		}
		if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name).toLowerCase())) {
			out.push(relative(root, join(dir, entry.name)).replaceAll("\\", "/"));
		}
	}
	for (const sub of dirs) {
		if (out.length >= maxFiles) break;
		collectFiles(root, sub, depth + 1, maxDepth, maxFiles, out);
	}
}

/**
 * 生成紧凑仓库骨架（目录 + 文件 + 关键导出符号名），零模型 token 消耗。
 */
export function buildRepoSkeleton(
	root: string,
	options: { maxFiles?: number; maxDepth?: number; maxChars?: number } = {},
): string {
	const maxFiles = options.maxFiles ?? 200;
	const maxDepth = options.maxDepth ?? 6;
	const maxChars = options.maxChars ?? 3000;
	const files: string[] = [];
	collectFiles(root, root, 0, maxDepth, maxFiles, files);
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
		if (total + line.length + 1 > maxChars) {
			lines.push("…（仓库骨架已按上限截断，请用 rg/ls 查看其余目录）");
			break;
		}
		lines.push(line);
		total += line.length + 1;
	}
	return lines.join("\n");
}

/** 将全局仓库骨架写入 `.pi/steward/map.md`，失败静默降级返回 undefined。 */
export function writeRepoSkeleton(paths: StewardPaths): string | undefined {
	try {
		const skeleton = buildRepoSkeleton(paths.projectRoot);
		if (!skeleton) return undefined;
		mkdirSync(paths.root, { recursive: true });
		const body = [
			"# 仓库代码骨架（自动生成）",
			"",
			"先按此骨架定位目录与导出符号，再针对性读取文件；无需全仓泛读。",
			"",
			"```",
			skeleton,
			"```",
			"",
		].join("\n");
		writeFileSync(join(paths.root, "map.md"), body, "utf8");
		return join(paths.root, "map.md");
	} catch {
		return undefined;
	}
}

/**
 * 提取派活目标路径（文件或目录）的局部符号轮廓与行号。
 */
export function extractFileOutlines(
	root: string,
	targets: readonly string[],
	options: { maxFiles?: number; maxSymbolsPerFile?: number; maxChars?: number } = {},
): string {
	const maxFiles = options.maxFiles ?? 16;
	const maxSymbols = options.maxSymbolsPerFile ?? 12;
	const maxChars = options.maxChars ?? 1800;
	const resolvedFiles: string[] = [];
	const seen = new Set<string>();

	const addRel = (rel: string) => {
		const clean = rel.replaceAll("\\", "/");
		if (!clean || seen.has(clean) || resolvedFiles.length >= maxFiles) return;
		seen.add(clean);
		resolvedFiles.push(clean);
	};

	for (const rawTarget of targets) {
		if (resolvedFiles.length >= maxFiles) break;
		const trimmed = rawTarget.trim();
		if (!trimmed) continue;
		const abs = resolve(root, trimmed);
		const rel = relative(root, abs);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
		try {
			const stat = statSync(abs);
			if (stat.isFile()) {
				addRel(rel);
			} else if (stat.isDirectory()) {
				const nested: string[] = [];
				collectFiles(root, abs, 0, 2, maxFiles - resolvedFiles.length, nested);
				for (const item of nested) addRel(item);
			}
		} catch {
			// 目标文件尚未创建或不存在：跳过轮廓提取，保留路径在契约里。
		}
	}

	if (resolvedFiles.length === 0) return "";
	const lines: string[] = [];
	let total = 0;
	for (const rel of resolvedFiles) {
		const content = readTextBounded(join(root, rel));
		if (!content) continue;
		const lineCount = content.trimEnd() ? content.trimEnd().split(/\r?\n/).length : 0;
		const symbols = extractSymbols(rel, content, maxSymbols);
		const summary = symbols.length
			? symbols.map((s) => `L${s.line} ${s.label}`).join(" | ")
			: "（无顶层符号）";
		const row = `- ${rel} (${lineCount} 行): ${summary}`;
		if (total + row.length + 1 > maxChars) break;
		lines.push(row);
		total += row.length + 1;
	}
	return lines.join("\n");
}
