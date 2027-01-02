import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { safeHostGitEnv } from "../project/git-env.ts";
import { LEGACY_ORDON_DIR, ORDON_DIR, ORDON_LOCK_DIR } from "../project/paths.js";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../rack/rack-protocol.js";
import { normalizeLiteralPath } from "./brief.js";
import { clipText, redactCommandSecrets } from "./report.js";
import { pendingState, verifyLinkedWorktreeGitIntegrity } from "./worktree-git-state.js";
import {
	currentBranch,
	git,
	repoRoot,
	reviewBaseOf,
	type BilingualMessage,
	type GitOutcome,
	type WorktreeRecord,
} from "./worktree.js";

const STATE_PATHS = [ORDON_DIR, ORDON_LOCK_DIR, LEGACY_ORDON_DIR];
const PROJECT_PATHS = [
	".",
	...STATE_PATHS.flatMap((path) => [`:(top,exclude,glob)**/${path}`, `:(top,exclude,glob)**/${path}/**`]),
];

function stripFinalNewline(text: string): string {
	return text.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
}

function splitNul(text: string): string[] {
	return text.split("\0").filter(Boolean);
}

/** Convenience: task name → worktree directory (used by unit tests and `/ordon worktrees`). */
export function worktreeName(path: string): string {
	return basename(path);
}

const PREVIEW_LIMIT = 4000;

function clipPreview(value: string, lang = "en"): string {
	return value.length <= PREVIEW_LIMIT
		? value
		: `${clipText(value, PREVIEW_LIMIT, "")}${
			lang === "zh" ? "\n… 预览已截断，完整 diff 见工作树。" : "\n… preview truncated; see the worktree for the full diff."
		}`;
}

/**
 * Run one bounded read-only git command (for best-effort receipt previews like `formatDeliverWorktreeDiff`):
 * never hangs or buffers megabytes on huge/binary diffs.
 */
function gitBounded(
	cwd: string,
	args: string[],
	options: { timeoutMs?: number; maxBuffer?: number } = {},
): GitOutcome {
	const integrity = verifyLinkedWorktreeGitIntegrity(cwd, { requireBackPointer: false });
	if (!integrity.ok) {
		return { ok: false, stdout: "", stderr: integrity.reason };
	}
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: safeHostGitEnv(process.env, {
				GIT_EDITOR: "true",
				GIT_SEQUENCE_EDITOR: "true",
				GIT_TERMINAL_PROMPT: "0",
			}),
			timeout: options.timeoutMs ?? 2_000,
			maxBuffer: options.maxBuffer ?? 256 * 1024,
		});
		return { ok: true, stdout: stripFinalNewline(stdout), stderr: "" };
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string; message?: string; status?: number | null; code?: string };
		return {
			ok: false,
			stdout: stripFinalNewline(e.stdout ?? ""),
			stderr: (e.stderr ?? e.message ?? "").trim(),
			status: typeof e.status === "number" ? e.status : undefined,
			errorCode: typeof e.code === "string" ? e.code : undefined,
		};
	}
}

/**
 * Maximum UTF-8 byte size for auto-inlining a full unified `git diff` directly inside a superior's `deliver` receipt.
 * Larger patches still include `--stat` + untracked file names without bloating the superior's context.
 */
export const DELIVER_INLINE_DIFF_MAX_BYTES = 4096;

/** Per-category net diff breakdown (`source` / `tests` / `config` / `docs` / `other`) for at-a-glance `[ACCEPT]` cards. */
export interface DeliverWorktreeDiffCategoryStat {
	category: WorktreeFileCategory;
	files: number;
	added: number;
	deleted: number;
	binary?: number;
}

/** Lightweight net diff summary returned alongside a `deliver` receipt preview and cached on the task ledger for `[READY]`. */
export interface DeliverWorktreeDiffStat {
	files: number;
	added: number;
	deleted: number;
	binary?: number;
	byCategory?: DeliverWorktreeDiffCategoryStat[];
}

function buildDiffCategoryStats(
	entries: ReadonlyArray<{ path: string; added: number; deleted: number; binary?: boolean; category?: WorktreeFileCategory }>,
): DeliverWorktreeDiffCategoryStat[] | undefined {
	const buckets = new Map<WorktreeFileCategory, { files: number; added: number; deleted: number; binary: number }>();
	for (const entry of entries) {
		const cat = entry.category ?? classifyWorktreeFile(entry.path);
		let bucket = buckets.get(cat);
		if (!bucket) {
			bucket = { files: 0, added: 0, deleted: 0, binary: 0 };
			buckets.set(cat, bucket);
		}
		bucket.files += 1;
		bucket.added += Math.max(0, entry.added);
		bucket.deleted += Math.max(0, entry.deleted);
		if (entry.binary) bucket.binary += 1;
	}
	const result: DeliverWorktreeDiffCategoryStat[] = [];
	for (const cat of WORKTREE_FILE_CATEGORIES) {
		const bucket = buckets.get(cat);
		if (!bucket || bucket.files === 0) continue;
		result.push({
			category: cat,
			files: bucket.files,
			added: bucket.added,
			deleted: bucket.deleted,
			...(bucket.binary > 0 ? { binary: bucket.binary } : {}),
		});
	}
	return result.length > 0 ? result : undefined;
}

export interface DeliverWorktreeDiffResult {
	text: string;
	stat?: DeliverWorktreeDiffStat;
	/** Repo-relative modified/untracked file paths relative to worktree baseline (leading `./` stripped; other characters kept literal). */
	touchedFiles?: string[];
}

function summarizeWorktreeDiffStat(
	dir: string,
	ref: string,
	untracked: readonly string[],
): { stat: DeliverWorktreeDiffStat; touchedFiles: string[] } | undefined {
	const numstat = gitBounded(
		dir,
		["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", ref, "--", ...PROJECT_PATHS],
		{ timeoutMs: 2_000, maxBuffer: 2 * 1024 * 1024 },
	);
	if (!numstat.ok && untracked.length === 0) return undefined;
	const seen = new Set<string>();
	const catEntries: Array<{ path: string; added: number; deleted: number; binary: boolean }> = [];
	let added = 0;
	let deleted = 0;
	let binary = 0;
	if (numstat.ok && numstat.stdout) {
		for (const token of numstat.stdout.split("\0")) {
			if (!token) continue;
			const parts = token.split("\t");
			if (parts.length < 3) continue;
			const addedRaw = parts[0] ?? "";
			const deletedRaw = parts[1] ?? "";
			const filePath = normalizeLiteralPath(parts.slice(2).join("\t"));
			if (!filePath || seen.has(filePath)) continue;
			seen.add(filePath);
			if (addedRaw === "-" || deletedRaw === "-") {
				binary += 1;
				catEntries.push({ path: filePath, added: 0, deleted: 0, binary: true });
			} else {
				const a = Math.max(0, Number.parseInt(addedRaw, 10) || 0);
				const d = Math.max(0, Number.parseInt(deletedRaw, 10) || 0);
				added += a;
				deleted += d;
				catEntries.push({ path: filePath, added: a, deleted: d, binary: false });
			}
		}
	}
	for (const rawFilePath of untracked) {
		const filePath = normalizeLiteralPath(rawFilePath);
		if (!filePath || seen.has(filePath)) continue;
		seen.add(filePath);
		const info = inspectUntrackedFileStats(dir, rawFilePath);
		if (info.binary) {
			binary += 1;
			catEntries.push({ path: filePath, added: 0, deleted: 0, binary: true });
		} else {
			added += info.added;
			catEntries.push({ path: filePath, added: info.added, deleted: 0, binary: false });
		}
	}
	const byCategory = buildDiffCategoryStats(catEntries);
	return {
		stat: {
			files: seen.size,
			added,
			deleted,
			...(binary > 0 ? { binary } : {}),
			...(byCategory ? { byCategory } : {}),
		},
		touchedFiles: [...seen],
	};
}

/**
 * Lightweight stat-only diff summary for settlement overview (`get_wf({ section: "ready" | "decisions" })`),
 * skipping unused `symbolic-ref`, `--stat`, and full unified patch rendering.
 */
export function summarizeDeliverWorktreeDiff(
	record: WorktreeRecord,
	options?: {
		/** Pre-resolved review base SHA/ref (e.g. shared merge-base) to skip redundant `show-ref` / `merge-base`. */
		baseRef?: string;
		/** Caller already confirmed zero untracked/unstaged changes; skips redundant `git status`. */
		cleanWorkingTree?: boolean;
	},
): { stat: DeliverWorktreeDiffStat; touchedFiles: string[] } | undefined {
	if (!record.path || !existsSync(record.path)) return undefined;
	const ref = options?.baseRef || reviewBaseOf(record) || "HEAD";
	let untracked: string[] = [];
	if (options?.cleanWorkingTree !== true) {
		const status = gitBounded(record.path, [
			"status",
			"--porcelain",
			"-z",
			"--no-renames",
			"--untracked-files=all",
			"--",
			...PROJECT_PATHS,
		]);
		if (!status.ok) return summarizeWorktreeDiffStat(record.path, ref, []);
		untracked = status.stdout
			.split("\0")
			.filter((item) => item.startsWith("?? "))
			.map((item) => item.slice(3));
	}
	return summarizeWorktreeDiffStat(record.path, ref, untracked);
}

/**
 * Build a concise, M13-redacted git diff block plus a structured net diff stat for an isolated task worktree
 * (run strictly outside `withStateLock`). Always includes `--stat` (covering committed, staged, unstaged, and
 * untracked changes relative to creation baseline), and inlines the full unified diff when `<= maxInlineBytes` (4 KB).
 */
export function formatDeliverWorktreeDiffDetailed(
	record: WorktreeRecord,
	maxInlineBytes = DELIVER_INLINE_DIFF_MAX_BYTES,
): DeliverWorktreeDiffResult | undefined {
	if (!record.path || !existsSync(record.path)) return undefined;
	const base = reviewBaseOf(record);
	const ref = base || "HEAD";
	const liveBranch = currentBranch(record.path);
	const branchLabel =
		liveBranch && record.branch && liveBranch !== record.branch
			? `${liveBranch} (recorded ${record.branch}, base ${record.base || "unknown"})`
			: `${liveBranch || record.branch} (base ${record.base || "unknown"})`;

	const stat = gitBounded(record.path, ["diff", "--no-ext-diff", "--no-textconv", "--stat", ref, "--", ...PROJECT_PATHS]);
	const status = gitBounded(record.path, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS]);
	if (!stat.ok && !status.ok) return undefined;

	const untracked = status.ok
		? status.stdout.split("\0").filter((item) => item.startsWith("?? ")).map((item) => item.slice(3))
		: [];
	const statText = stat.ok ? stat.stdout.trim() : "";
	const header = `[git diff · ${record.taskId} · ${branchLabel}]`;
	if (!statText && untracked.length === 0) {
		return {
			text: `${header}\n(no working-tree changes relative to ${ref})`,
			stat: { files: 0, added: 0, deleted: 0 },
			touchedFiles: [],
		};
	}

	const statParts: string[] = [];
	if (statText) statParts.push(clipText(redactCommandSecrets(statText), 1_500));
	if (untracked.length > 0) {
		const preview = untracked.slice(0, 20).join(", ");
		const more = untracked.length > 20 ? ` (+${untracked.length - 20} more)` : "";
		statParts.push(`untracked (${untracked.length}): ${redactCommandSecrets(preview)}${more}`);
	}

	const patchRes = gitBounded(
		record.path,
		["diff", "--no-ext-diff", "--no-textconv", ref, "--", ...PROJECT_PATHS],
		{ timeoutMs: 2_000, maxBuffer: Math.max(64 * 1024, maxInlineBytes * 16) },
	);
	let overCap = patchRes.errorCode === "ENOBUFS";
	const patchParts: string[] = [];
	let totalBytes = 0;

	if (!overCap && patchRes.ok && patchRes.stdout) {
		const cleanTracked = redactCommandSecrets(patchRes.stdout);
		totalBytes = Buffer.byteLength(cleanTracked, "utf8");
		if (totalBytes > maxInlineBytes) {
			overCap = true;
		} else {
			patchParts.push(cleanTracked);
		}
	}

	if (!overCap && untracked.length > 0) {
		for (const file of untracked) {
			const u = gitBounded(
				record.path,
				["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", file],
				{ timeoutMs: 1_000, maxBuffer: Math.max(64 * 1024, maxInlineBytes * 4) },
			);
			if (u.errorCode === "ENOBUFS") {
				overCap = true;
				break;
			}
			if (u.stdout) {
				const cleanU = redactCommandSecrets(u.stdout);
				const added = Buffer.byteLength(cleanU, "utf8") + (patchParts.length > 0 ? 1 : 0);
				if (totalBytes + added > maxInlineBytes) {
					overCap = true;
					break;
				}
				totalBytes += added;
				patchParts.push(cleanU);
			}
		}
	}

	if (!overCap && patchParts.length > 0) {
		const fullPatch = patchParts.join("\n");
		const fence = fullPatch.includes("```") ? "````" : "```";
		const summary = summarizeWorktreeDiffStat(record.path, ref, untracked);
		return {
			text: `${header}\n${statParts.join("\n")}\n\n${fence}diff\n${fullPatch}\n${fence}`,
			...(summary ? { stat: summary.stat, touchedFiles: summary.touchedFiles } : {}),
		};
	}
	if (overCap) {
		const inventory = collectWorktreeChangeInventory(record.path, base);
		const grouped = formatGroupedInventoryLines(inventory.files, "en");
		const hasSource = inventory.files.some((f) => f.category === "source");
		const drillHint = hasSource
			? `worktree({ action: "show", id: "${record.taskId}", include: ["source"] })`
			: `worktree({ action: "show", id: "${record.taskId}", detail: "summary" })`;
		const bodyParts = grouped.length > 0
			? [
					`${inventory.files.length} file(s) · +${inventory.totalAdded} -${inventory.totalDeleted}`,
					...grouped,
					...(untracked.length > 0 ? [statParts[statParts.length - 1]!] : []),
				]
			: statParts;
		const binary = inventory.files.filter((f) => f.binary).length;
		const fallbackSummary = inventory.error ? summarizeWorktreeDiffStat(record.path, ref, untracked) : undefined;
		const invByCategory = inventory.error ? undefined : buildDiffCategoryStats(inventory.files);
		const invStat: DeliverWorktreeDiffStat | undefined = inventory.error
			? fallbackSummary?.stat
			: {
					files: inventory.files.length,
					added: inventory.totalAdded,
					deleted: inventory.totalDeleted,
					...(binary > 0 ? { binary } : {}),
					...(invByCategory ? { byCategory: invByCategory } : {}),
				};
		const touchedFiles = inventory.error
			? fallbackSummary?.touchedFiles
			: [...new Set([
					...inventory.files.map((f) => normalizeLiteralPath(f.path)),
					...untracked.map((f) => normalizeLiteralPath(f)),
				].filter(Boolean))];
		return {
			text: `${header}\n${bodyParts.join("\n")}\n(full diff exceeds ${maxInlineBytes} B inline cap; inspect with ${drillHint} or assign a reviewer)`,
			...(invStat ? { stat: invStat } : {}),
			...(touchedFiles ? { touchedFiles } : {}),
		};
	}
	const summary = summarizeWorktreeDiffStat(record.path, ref, untracked);
	return {
		text: `${header}\n${statParts.join("\n")}`,
		...(summary ? { stat: summary.stat, touchedFiles: summary.touchedFiles } : {}),
	};
}

/**
 * Build a concise, M13-redacted git diff block for an isolated task worktree to auto-inline into the superior's `deliver`
 * receipt (run strictly outside `withStateLock`). Always includes `--stat` (covering committed, staged, unstaged, and
 * untracked changes relative to creation baseline), and inlines the full unified diff when `<= maxInlineBytes` (4 KB).
 */
export function formatDeliverWorktreeDiff(
	record: WorktreeRecord,
	maxInlineBytes = DELIVER_INLINE_DIFF_MAX_BYTES,
): string | undefined {
	return formatDeliverWorktreeDiffDetailed(record, maxInlineBytes)?.text;
}

/** Default number of diff lines returned per page by `worktree({ action: "show" })`. */
export const WORKTREE_SHOW_DEFAULT_LIMIT = 200;
/** Hard upper bound on `limit` per `worktree({ action: "show" })` call. */
export const WORKTREE_SHOW_MAX_LIMIT = 500;
/** Character safety cap per `worktree({ action: "show" })` page so huge single lines cannot flood model context. */
export const WORKTREE_SHOW_MAX_CHARS = 16_000;
/** Max characters rendered for a single diff line in default/multi-file views before per-line clipping kicks in. */
export const WORKTREE_SHOW_MAX_LINE_CHARS = 500;
/** Max characters rendered for a single diff line when the caller explicitly drills down with `files`. */
export const WORKTREE_SHOW_EXPLICIT_FILE_LINE_CHARS = 4_000;

export interface WorktreeShowOptions {
	detail?: "summary" | "full";
	/** Repo-relative file paths (or directory prefixes) to filter `show` output to. */
	files?: readonly string[];
	/** Categories to include (`source`, `tests`, `config`, `docs`, `other`). Defaults to all in priority order. */
	include?: readonly WorktreeFileCategory[];
	/** 0-indexed diff line offset for pagination (default 0). */
	offset?: number;
	/** Max diff lines to return per page (default 200, max 500). */
	limit?: number;
	/** Optional taskId used in continuation hints. */
	taskId?: string;
}

export interface WorktreeChangedFileEntry {
	path: string;
	category: WorktreeFileCategory;
	added: number;
	deleted: number;
	binary: boolean;
	untracked: boolean;
}

export interface WorktreeChangeInventory {
	files: WorktreeChangedFileEntry[];
	totalAdded: number;
	totalDeleted: number;
	commits: number;
	staged: number;
	unstaged: number;
	untracked: number;
	hasBase: boolean;
	error?: string;
}

const CATEGORY_LABELS: Record<WorktreeFileCategory, { en: string; zh: string }> = {
	source: { en: "SOURCE", zh: "源码" },
	tests: { en: "TESTS", zh: "测试" },
	config: { en: "CONFIG", zh: "配置" },
	docs: { en: "DOCS", zh: "文档" },
	other: { en: "OTHER", zh: "其他" },
};

const DOC_BASENAMES = new Set(["readme", "changelog", "license", "licence", "authors", "contributing", "history", "agents.md", "claude.md"]);
const CONFIG_BASENAMES = new Set([
	"package.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"cargo.toml",
	"cargo.lock",
	"go.mod",
	"go.sum",
	"pyproject.toml",
	"poetry.lock",
	"requirements.txt",
	"makefile",
	"dockerfile",
	"docker-compose.yml",
	"docker-compose.yaml",
	"biome.json",
	"biome.jsonc",
	"tsconfig.json",
]);
const SOURCE_EXTENSIONS = new Set([
	".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
	".py", ".go", ".rs", ".java", ".kt", ".kts", ".scala",
	".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".cs",
	".rb", ".php", ".swift", ".m", ".mm", ".dart", ".zig", ".nim",
	".lua", ".ex", ".exs", ".erl", ".hs", ".ml", ".clj", ".r",
	".sh", ".bash", ".zsh", ".fish", ".ps1",
	".sql", ".graphql", ".gql", ".proto",
	".css", ".scss", ".sass", ".less", ".html", ".htm", ".vue", ".svelte", ".astro",
]);
const DOC_EXTENSIONS = new Set([".md", ".mdx", ".rst", ".adoc"]);
const CONFIG_EXTENSIONS = new Set([".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf"]);

function extOfLower(lowerBase: string): string {
	const dot = lowerBase.lastIndexOf(".");
	return dot > 0 ? lowerBase.slice(dot) : "";
}

/** Classify a repo-relative file path into `source | tests | config | docs | other` for layered review views. */
export function classifyWorktreeFile(filePath: string): WorktreeFileCategory {
	const clean = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
	const lower = clean.toLowerCase();
	const base = basename(lower);
	const ext = extOfLower(base);

	// 1) Explicit documentation paths and standard root/guide filenames (e.g. README.md, AGENTS.md, docs/**).
	if (
		lower.startsWith("docs/") ||
		lower.includes("/docs/") ||
		DOC_BASENAMES.has(base) ||
		base.startsWith("readme.") ||
		base.startsWith("changelog.") ||
		base.startsWith("license.") ||
		base.startsWith("licence.")
	) {
		return "docs";
	}

	// 2) Explicit build/tooling/CI configs and dotfiles (before generic `*.test.*` so `tsconfig.test.json` stays `config`).
	if (
		CONFIG_BASENAMES.has(base) ||
		/^tsconfig\.[^/]+\.json$/.test(base) ||
		/\.config\.[^/]+$/.test(base) ||
		base.startsWith("dockerfile.") ||
		lower.startsWith(".github/") ||
		lower.startsWith(".gitlab/") ||
		lower.startsWith(".vscode/") ||
		lower.startsWith(".husky/") ||
		base.startsWith(".")
	) {
		return "config";
	}

	// 3) Test directories and test file naming patterns.
	if (
		/(^|\/)(test|tests|__tests__|spec|specs|e2e)\//.test(lower) ||
		/\.(test|spec)\.[^/]+$/.test(base) ||
		/_(test|spec)\.[^/]+$/.test(base) ||
		/^test_[^/]+$/.test(base)
	) {
		return "tests";
	}

	// 4) Markdown / reStructuredText outside `src/` (files like `src/prompts/boss.md` stay under `source`).
	if (DOC_EXTENSIONS.has(ext) && !lower.startsWith("src/") && !lower.includes("/src/")) {
		return "docs";
	}

	// 5) Generic config formats outside primary source directories.
	const inSourceDir =
		/^(src|lib|app|pkg|cmd|internal|scripts|bin)\//.test(lower) ||
		/\/(src|lib|app)\//.test(lower);
	if (CONFIG_EXTENSIONS.has(ext) && !inSourceDir) {
		return "config";
	}

	// 6) Source directories or code file extensions.
	if (inSourceDir || SOURCE_EXTENSIONS.has(ext)) {
		return "source";
	}

	return "other";
}

/** Validate and normalize caller-provided `files` entries for `worktree({ action: "show" })`. */
export function normalizeWorktreeShowFiles(
	files: readonly string[],
): { ok: true; files: string[] } | { ok: false; message: string; messageZh: string } {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of files) {
		const trimmed = String(raw ?? "").trim();
		if (!trimmed) {
			return {
				ok: false,
				message: "Refused: worktree show files must not contain empty paths.",
				messageZh: "已拒绝：worktree show 的 files 不能包含空路径。",
			};
		}
		if (trimmed.includes("\0") || isAbsolute(trimmed) || trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
			return {
				ok: false,
				message: `Refused: invalid file path "${trimmed}" in worktree show files (must be a clean repo-relative path).`,
				messageZh: `已拒绝：worktree show 的文件路径 "${trimmed}" 无效（必须是干净的仓库相对路径）。`,
			};
		}
		const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
		const segments = normalized.split("/");
		if (!normalized || segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
			return {
				ok: false,
				message: `Refused: invalid file path "${trimmed}" in worktree show files (path traversal is not allowed).`,
				messageZh: `已拒绝：worktree show 的文件路径 "${trimmed}" 无效（不允许路径越界）。`,
			};
		}
		if (
			segments.some((seg) => seg === ".ordon") ||
			normalized === ".pi/ordon" ||
			normalized.startsWith(".pi/ordon/") ||
			normalized.includes("/.pi/ordon/") ||
			normalized === ".pi/ordon-locks" ||
			normalized.startsWith(".pi/ordon-locks/") ||
			normalized.includes("/.pi/ordon-locks/")
		) {
			return {
				ok: false,
				message: `Refused: "${trimmed}" points inside Ordon's internal state directory.`,
				messageZh: `已拒绝："${trimmed}" 指向 Ordon 内部状态目录。`,
			};
		}
		if (!seen.has(normalized)) {
			seen.add(normalized);
			out.push(normalized);
		}
	}
	return { ok: true, files: out };
}

/** Validate and normalize caller-provided `include` categories while preserving requested order. */
export function normalizeWorktreeShowInclude(
	include: readonly string[],
): { ok: true; categories: WorktreeFileCategory[] } | { ok: false; message: string; messageZh: string } {
	const valid = new Set<string>(WORKTREE_FILE_CATEGORIES);
	const out: WorktreeFileCategory[] = [];
	const seen = new Set<WorktreeFileCategory>();
	for (const raw of include) {
		const clean = String(raw ?? "").trim().toLowerCase();
		if (!valid.has(clean)) {
			return {
				ok: false,
				message: `Refused: invalid worktree show include category "${raw}" (allowed: ${WORKTREE_FILE_CATEGORIES.join(", ")}).`,
				messageZh: `已拒绝：worktree show 的 include 分类 "${raw}" 无效（仅支持：${WORKTREE_FILE_CATEGORIES.join("、")}）。`,
			};
		}
		const cat = clean as WorktreeFileCategory;
		if (!seen.has(cat)) {
			seen.add(cat);
			out.push(cat);
		}
	}
	if (out.length === 0) {
		return {
			ok: false,
			message: `Refused: worktree show include must contain at least one category (${WORKTREE_FILE_CATEGORIES.join(", ")}).`,
			messageZh: `已拒绝：worktree show 的 include 至少需要一个分类（${WORKTREE_FILE_CATEGORIES.join("、")}）。`,
		};
	}
	return { ok: true, categories: out };
}

function inspectUntrackedFileStats(dir: string, relPath: string): { added: number; binary: boolean } {
	try {
		const abs = join(dir, relPath);
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) return { added: 1, binary: false };
		if (!st.isFile()) return { added: 0, binary: false };
		if (st.size === 0) return { added: 0, binary: false };
		// Bound disk read for untracked line-counting to 256 KB so multi-MB binaries never stall `worktree show`.
		if (st.size > 256 * 1024) return { added: 0, binary: true };
		const buf = readFileSync(abs);
		if (buf.includes(0)) return { added: 0, binary: true };
		const text = buf.toString("utf8");
		const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
		return { added: lines, binary: false };
	} catch {
		return { added: 0, binary: false };
	}
}

/** Collect the unified net change inventory (`base -> working tree`, plus untracked files and dirty/commit counts). */
export function collectWorktreeChangeInventory(dir: string, base?: string): WorktreeChangeInventory {
	const ref = base || "HEAD";
	const files: WorktreeChangedFileEntry[] = [];
	const seen = new Set<string>();
	let error: string | undefined;

	const numstat = gitBounded(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", ref, "--", ...PROJECT_PATHS], {
		timeoutMs: 3_000,
		maxBuffer: 2 * 1024 * 1024,
	});
	if (!numstat.ok) {
		error = numstat.stderr || "cannot read git diff";
	} else if (numstat.stdout) {
		for (const token of numstat.stdout.split("\0")) {
			if (!token) continue;
			const parts = token.split("\t");
			if (parts.length < 3) continue;
			const addedRaw = parts[0] ?? "";
			const deletedRaw = parts[1] ?? "";
			const filePath = parts.slice(2).join("\t");
			if (!filePath || seen.has(filePath)) continue;
			seen.add(filePath);
			const binary = addedRaw === "-" || deletedRaw === "-";
			const added = binary ? 0 : Math.max(0, Number.parseInt(addedRaw, 10) || 0);
			const deleted = binary ? 0 : Math.max(0, Number.parseInt(deletedRaw, 10) || 0);
			files.push({
				path: filePath,
				category: classifyWorktreeFile(filePath),
				added,
				deleted,
				binary,
				untracked: false,
			});
		}
	}

	const status = gitBounded(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS], {
		timeoutMs: 3_000,
		maxBuffer: 2 * 1024 * 1024,
	});
	let staged = 0;
	let unstaged = 0;
	let untracked = 0;
	if (!status.ok && !error) {
		error = status.stderr || "cannot read git status";
	} else if (status.ok && status.stdout) {
		for (const entry of status.stdout.split("\0")) {
			if (entry.length < 4) continue;
			const x = entry[0] ?? " ";
			const y = entry[1] ?? " ";
			const filePath = entry.slice(3);
			if (!filePath) continue;
			if (x === "?" && y === "?") {
				untracked += 1;
				if (!seen.has(filePath)) {
					seen.add(filePath);
					const stats = inspectUntrackedFileStats(dir, filePath);
					files.push({
						path: filePath,
						category: classifyWorktreeFile(filePath),
						added: stats.added,
						deleted: 0,
						binary: stats.binary,
						untracked: true,
					});
				}
			} else {
				if (x !== " ") staged += 1;
				if (y !== " ") unstaged += 1;
			}
		}
	}

	let commits = 0;
	if (base) {
		const revCount = gitBounded(dir, ["rev-list", "--count", `${base}..HEAD`], { timeoutMs: 2_000 });
		if (revCount.ok) commits = Math.max(0, Number.parseInt(revCount.stdout.trim(), 10) || 0);
	}

	const categoryRank = new Map<WorktreeFileCategory, number>(WORKTREE_FILE_CATEGORIES.map((c, idx) => [c, idx]));
	files.sort((a, b) => {
		const diff = (categoryRank.get(a.category) ?? 99) - (categoryRank.get(b.category) ?? 99);
		return diff !== 0 ? diff : a.path.localeCompare(b.path);
	});

	let totalAdded = 0;
	let totalDeleted = 0;
	for (const file of files) {
		totalAdded += file.added;
		totalDeleted += file.deleted;
	}

	return {
		files,
		totalAdded,
		totalDeleted,
		commits,
		staged,
		unstaged,
		untracked,
		hasBase: Boolean(base),
		...(error ? { error } : {}),
	};
}

function formatGroupedInventoryLines(
	files: readonly WorktreeChangedFileEntry[],
	lang: "en" | "zh",
	categoryOrder: readonly WorktreeFileCategory[] = WORKTREE_FILE_CATEGORIES,
): string[] {
	if (files.length === 0) return [];
	const byCat = new Map<WorktreeFileCategory, WorktreeChangedFileEntry[]>();
	for (const entry of files) {
		const list = byCat.get(entry.category) ?? [];
		list.push(entry);
		byCat.set(entry.category, list);
	}
	const maxPathLen = Math.min(56, Math.max(16, ...files.map((f) => f.path.length)));
	const lines: string[] = [];
	for (const cat of categoryOrder) {
		const list = byCat.get(cat);
		if (!list || list.length === 0) continue;
		if (lines.length > 0) lines.push("");
		lines.push(`${CATEGORY_LABELS[cat][lang]} (${list.length})`);
		for (const entry of list) {
			const cleanPath = redactCommandSecrets(entry.path);
			const pad = " ".repeat(Math.max(2, maxPathLen - cleanPath.length + 2));
			const statStr = entry.binary
				? lang === "zh"
					? "二进制"
					: "binary"
				: `+${entry.added} -${entry.deleted}`;
			const tag = entry.untracked ? (lang === "zh" ? " [未跟踪]" : " [new]") : "";
			lines.push(`  ${cleanPath}${pad}${statStr}${tag}`);
		}
	}
	return lines;
}

function matchExplicitFiles(
	inventory: readonly WorktreeChangedFileEntry[],
	explicitFiles: readonly string[],
): { matched: WorktreeChangedFileEntry[]; missing: string[] } {
	const matched: WorktreeChangedFileEntry[] = [];
	const matchedSet = new Set<string>();
	const missing: string[] = [];
	for (const target of explicitFiles) {
		const prefix = `${target}/`;
		const hits = inventory.filter((entry) => entry.path === target || entry.path.startsWith(prefix));
		if (hits.length === 0) {
			missing.push(target);
			continue;
		}
		for (const hit of hits) {
			if (matchedSet.has(hit.path)) continue;
			matchedSet.add(hit.path);
			matched.push(hit);
		}
	}
	return { matched, missing };
}

function readSingleFilePatch(dir: string, ref: string, entry: WorktreeChangedFileEntry): string {
	if (entry.binary) {
		return `diff --git a/${entry.path} b/${entry.path}\n${entry.untracked ? "new " : ""}Binary file ${entry.path} (not shown)`;
	}
	if (entry.untracked) {
		const abs = join(dir, entry.path);
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) {
				const target = readlinkSync(abs);
				return `diff --git a/${entry.path} b/${entry.path}\nnew symlink ${entry.path} -> ${redactCommandSecrets(target)}`;
			}
			if (st.isFile() && st.size === 0) {
				return `diff --git a/${entry.path} b/${entry.path}\nnew empty file ${entry.path}`;
			}
		} catch {
			// Fall through to git diff --no-index
		}
		const patch = gitBounded(dir, ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", entry.path], {
			timeoutMs: 2_000,
			maxBuffer: 512 * 1024,
		});
		if (patch.stdout) return redactCommandSecrets(patch.stdout);
		return `diff --git a/${entry.path} b/${entry.path}\n${entry.path} (no text patch to show)`;
	}
	const patch = gitBounded(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", ref, "--", entry.path], {
		timeoutMs: 2_000,
		maxBuffer: 512 * 1024,
	});
	if (patch.ok && patch.stdout) return redactCommandSecrets(patch.stdout);
	if (patch.errorCode === "ENOBUFS") {
		return `diff --git a/${entry.path} b/${entry.path}\n(${entry.path} patch exceeds buffer limit; inspect directly in worktree)`;
	}
	return "";
}

function clipDiffLine(line: string, maxChars: number, filePath: string, explicitFiles: boolean): string {
	if (line.length <= maxChars) return line;
	const omitted = line.length - maxChars;
	const hint = explicitFiles
		? `… preview truncated (+${omitted} chars on this line)`
		: `… preview truncated (+${omitted} chars; pass files: [${JSON.stringify(filePath)}] to inspect longer line)`;
	return `${line.slice(0, maxChars)} ${hint}`;
}

/**
 * Layered, priority-ordered, paginated worktree review builder powering `worktree({ action: "show" })`.
 *
 * - Groups all net changes (`base -> working tree` + untracked) into `SOURCE -> TESTS -> CONFIG -> DOCS -> OTHER`.
 * - Supports `detail: "summary" | "full"`, `files`, `include`, `offset`, and `limit`.
 * - Clips abnormally long single lines in default multi-file views so a single README paragraph never starves source diffs.
 */
export function renderWorktreeReview(
	dir: string,
	base: string | undefined,
	options: WorktreeShowOptions = {},
): {
	summary: string;
	summaryZh: string;
	diff: string;
	totalLines: number;
	shownRange?: { start: number; end: number };
	truncated: boolean;
} {
	const inventory = collectWorktreeChangeInventory(dir, base);
	const categoryOrder: readonly WorktreeFileCategory[] = options.include?.length
		? options.include
		: WORKTREE_FILE_CATEGORIES;
	const explicitFiles = options.files && options.files.length > 0 ? options.files : undefined;
	const includeSet = options.include?.length ? new Set<WorktreeFileCategory>(options.include) : undefined;

	let selected = inventory.files;
	let missingFiles: string[] = [];
	if (explicitFiles) {
		const res = matchExplicitFiles(selected, explicitFiles);
		selected = res.matched;
		missingFiles = res.missing;
	}
	if (includeSet) {
		selected = selected.filter((entry) => includeSet.has(entry.category));
	}
	// Respect explicit `include` category order when provided; otherwise keep canonical `WORKTREE_FILE_CATEGORIES` order.
	if (options.include?.length) {
		const rank = new Map<WorktreeFileCategory, number>(categoryOrder.map((c, idx) => [c, idx]));
		selected = [...selected].sort((a, b) => {
			const diff = (rank.get(a.category) ?? 99) - (rank.get(b.category) ?? 99);
			return diff !== 0 ? diff : a.path.localeCompare(b.path);
		});
	}

	const filtered = Boolean(explicitFiles || includeSet);
	const filterParts: string[] = [];
	if (includeSet) filterParts.push(`include=${categoryOrder.join(",")}`);
	if (explicitFiles) filterParts.push(`files=${explicitFiles.length}`);
	const filterTag = filterParts.length > 0 ? ` (${filterParts.join("; ")})` : "";
	const stateMetaEn = `commits: ${inventory.commits} · staged: ${inventory.staged} · unstaged: ${inventory.unstaged} · untracked: ${inventory.untracked}`;
	const stateMetaZh = `提交: ${inventory.commits} · 暂存: ${inventory.staged} · 未暂存: ${inventory.unstaged} · 未跟踪: ${inventory.untracked}`;

	let selectedAdded = 0;
	let selectedDeleted = 0;
	for (const entry of selected) {
		selectedAdded += entry.added;
		selectedDeleted += entry.deleted;
	}

	const buildSummary = (lang: "en" | "zh"): string => {
		const prefix = lang === "zh" ? "改动：" : "changes: ";
		if (inventory.error && inventory.files.length === 0) {
			return lang === "zh"
				? `${prefix}无法读取（${inventory.error}）`
				: `${prefix}cannot read (${inventory.error})`;
		}
		if (inventory.files.length === 0) {
			const baseNote = !inventory.hasBase
				? lang === "zh"
					? "（缺少创建基线，仅对比 HEAD）"
					: " (no creation baseline; compared against HEAD)"
				: "";
			return lang === "zh" ? `${prefix}(没有改动)${baseNote}` : `${prefix}(no changes)${baseNote}`;
		}
		const countHeader = filtered
			? lang === "zh"
				? `${selected.length}/${inventory.files.length} 个文件匹配${filterTag} · +${selectedAdded} -${selectedDeleted}（${stateMetaZh}）`
				: `${selected.length}/${inventory.files.length} file(s) matched${filterTag} · +${selectedAdded} -${selectedDeleted} (${stateMetaEn})`
			: lang === "zh"
				? `${inventory.files.length} 个文件 · +${inventory.totalAdded} -${inventory.totalDeleted}（${stateMetaZh}）`
				: `${inventory.files.length} file(s) · +${inventory.totalAdded} -${inventory.totalDeleted} (${stateMetaEn})`;
		const lines: string[] = [`${prefix}${countHeader}`];
		if (!inventory.hasBase) {
			lines.push(
				lang === "zh"
					? "（提示：缺少创建基线，以下为相对 HEAD 的改动）"
					: "(note: no creation baseline; showing working tree relative to HEAD)",
			);
		}
		const grouped = formatGroupedInventoryLines(selected, lang, categoryOrder);
		if (grouped.length > 0) {
			lines.push("", ...grouped);
		} else if (filtered) {
			lines.push(
				lang === "zh"
					? "（当前过滤条件下没有匹配的改动文件）"
					: "(no changed files matched the requested filter)",
			);
		}
		if (missingFiles.length > 0) {
			lines.push(
				lang === "zh"
					? `（本工作树未修改：${missingFiles.join("、")}）`
					: `(not modified in this worktree: ${missingFiles.join(", ")})`,
			);
		}
		return lines.join("\n");
	};

	const summary = buildSummary("en");
	const summaryZh = buildSummary("zh");
	const includeDiff = options.detail !== "summary";
	if (!includeDiff || selected.length === 0) {
		return { summary, summaryZh, diff: "", totalLines: 0, truncated: false };
	}

	const ref = base || "HEAD";
	const maxLineChars = explicitFiles ? WORKTREE_SHOW_EXPLICIT_FILE_LINE_CHARS : WORKTREE_SHOW_MAX_LINE_CHARS;
	const numberedLines: Array<{ file: string; text: string }> = [];
	for (const entry of selected) {
		const rawPatch = readSingleFilePatch(dir, ref, entry);
		if (!rawPatch) continue;
		const patchLines = rawPatch.split("\n");
		for (const line of patchLines) {
			numberedLines.push({
				file: entry.path,
				text: clipDiffLine(line, maxLineChars, entry.path, Boolean(explicitFiles)),
			});
		}
	}

	const totalLines = numberedLines.length;
	if (totalLines === 0) {
		return { summary, summaryZh, diff: "", totalLines: 0, truncated: false };
	}

	const offset = Math.max(0, Math.floor(options.offset ?? 0));
	const limit = Math.min(
		WORKTREE_SHOW_MAX_LIMIT,
		Math.max(1, Math.floor(options.limit ?? WORKTREE_SHOW_DEFAULT_LIMIT)),
	);
	if (offset >= totalLines) {
		return {
			summary,
			summaryZh,
			diff: `(offset ${offset} is past the end of the diff; total ${totalLines} line(s))`,
			totalLines,
			truncated: false,
		};
	}

	const pageLines: string[] = [];
	const shownFiles = new Set<string>();
	let chars = 0;
	let end = offset;
	while (end < totalLines && end - offset < limit) {
		const item = numberedLines[end]!;
		const nextChars = chars + item.text.length + (pageLines.length > 0 ? 1 : 0);
		if (pageLines.length > 0 && nextChars > WORKTREE_SHOW_MAX_CHARS) break;
		pageLines.push(item.text);
		shownFiles.add(item.file);
		chars = nextChars;
		end += 1;
	}

	const truncated = end < totalLines;
	const remainingLines = totalLines - end;
	const trailingFiles = new Set<string>();
	for (let i = end; i < totalLines; i += 1) {
		trailingFiles.add(numberedLines[i]!.file);
	}
	const omittedOnly = [...trailingFiles].filter((f) => !shownFiles.has(f));
	const partialFiles = [...trailingFiles].filter((f) => shownFiles.has(f));

	let diff = pageLines.join("\n");
	if (truncated) {
		const omittedParts: string[] = [];
		if (partialFiles.length > 0) omittedParts.push(`partial: ${partialFiles.slice(0, 4).join(", ")}`);
		if (omittedOnly.length > 0) {
			const sample = omittedOnly.slice(0, 6).join(", ");
			const more = omittedOnly.length > 6 ? `, +${omittedOnly.length - 6} more` : "";
			omittedParts.push(`not yet shown: ${sample}${more}`);
		}
		const omittedNote = omittedParts.length > 0 ? `; ${omittedParts.join("; ")}` : "";
		const hintArgs: string[] = ['action: "show"'];
		if (options.taskId) hintArgs.push(`id: ${JSON.stringify(options.taskId)}`);
		if (explicitFiles) hintArgs.push(`files: ${JSON.stringify(explicitFiles)}`);
		if (includeSet) hintArgs.push(`include: ${JSON.stringify(categoryOrder)}`);
		hintArgs.push(`offset: ${end}`, `limit: ${limit}`);
		diff = `${diff}\n… preview truncated (showing lines ${offset + 1}-${end} of ${totalLines}; ${remainingLines} more line(s)${omittedNote}). Next: worktree({ ${hintArgs.join(", ")} })`;
	} else if (offset > 0) {
		diff = `${diff}\n[showing lines ${offset + 1}-${end} of ${totalLines} · end of diff]`;
	}

	return {
		summary,
		summaryZh,
		diff,
		totalLines,
		shownRange: { start: offset + 1, end },
		truncated,
	};
}

/** Preview committed, staged, unstaged and untracked content separately (English summary for the model, `summaryZh` keeps the pre-migration Chinese original). */
export function mergeStat(
	dir: string,
	base?: string,
	options?: { includeDiff?: boolean },
): { summary: string; summaryZh: string; diff: string } {
	const includeDiff = options?.includeDiff !== false;
	const summaries: string[] = [];
	const summariesZh: string[] = [];
	const patches: string[] = [];
	const compare = (title: BilingualMessage, args: string[]) => {
		const stat = git(dir, ["diff", "--no-ext-diff", "--no-textconv", "--stat", ...args, "--", ...PROJECT_PATHS]);
		if (!stat.ok) {
			summaries.push(`${title.en}: cannot read (${stat.stderr})`);
			summariesZh.push(`${title.zh}：无法读取（${stat.stderr}）`);
		}
		if (stat.stdout) {
			summaries.push(`${title.en}:\n${stat.stdout}`);
			summariesZh.push(`${title.zh}：\n${stat.stdout}`);
		}
		if (includeDiff) {
			const patch = git(dir, ["diff", "--no-ext-diff", "--no-textconv", ...args, "--", ...PROJECT_PATHS]);
			if (patch.stdout) patches.push(`${title.en}:\n${clipPreview(patch.stdout)}`);
		}
	};
	if (base) compare({ en: "committed", zh: "已提交" }, [base, "HEAD"]);
	else {
		summaries.push("committed: no creation baseline, cannot compute.");
		summariesZh.push("已提交：缺少创建基线，无法计算。");
	}
	compare({ en: "staged", zh: "已暂存" }, ["--cached"]);
	compare({ en: "unstaged", zh: "未暂存" }, []);
	const status = git(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS]);
	const untracked = status.stdout.split("\0").filter((item) => item.startsWith("?? ")).map((item) => item.slice(3));
	if (!status.ok) {
		summaries.push(`untracked: cannot read (${status.stderr})`);
		summariesZh.push(`未跟踪：无法读取（${status.stderr}）`);
	}
	if (untracked.length) {
		summaries.push(`untracked:\n${untracked.join("\n")}`);
		summariesZh.push(`未跟踪：\n${untracked.join("\n")}`);
		if (includeDiff) {
			patches.push("untracked:");
			let remaining = PREVIEW_LIMIT;
			for (const name of untracked) {
				const patch = git(dir, ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", name]);
				const text = patch.stdout || `${name} (no text patch to show)`;
				patches.push(clipPreview(text));
				remaining -= text.length;
				if (remaining <= 0) break;
			}
		}
	}
	return {
		summary: `changes:\n${clipPreview(summaries.join("\n") || "(no changes)")}`,
		summaryZh: `改动：\n${clipPreview(summariesZh.join("\n") || "(没有改动)", "zh")}`,
		diff: includeDiff ? clipPreview(patches.join("\n")) : "",
	};
}

/** List every actual change relative to baseRef (default HEAD) plus untracked files under the directory, automatically excluding Ordon state directories. */
export function listChangedFiles(dir: string, baseRef?: string): string[] {
	const found = new Set<string>();
	// Always `-z`: without NUL git octal-escapes a non-ASCII name such as `naïve.ts` into `"\\344\\270\\255..."` with quotes,
	// and splitting by line then trimming also eats the leading/trailing spaces of ` leading.js `.
	// `--no-renames` keeps both sides of a rename visible so writeScope cannot be bypassed by `git mv outside.ts inside.ts`.
	const diff = git(dir, ["diff", "--name-only", "--no-renames", "-z", ...(baseRef ? [baseRef] : ["HEAD"]), "--", ...PROJECT_PATHS]);
	if (diff.ok && diff.stdout) {
		for (const file of splitNul(diff.stdout)) found.add(file);
	}
	// `--full-name` keeps untracked paths repo-root-relative so they match `git diff --name-only` even when `dir` is a monorepo subdirectory.
	const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...PROJECT_PATHS]);
	if (untracked.ok && untracked.stdout) {
		for (const file of splitNul(untracked.stdout)) found.add(file);
	}
	return [...found].sort((a, b) => a.localeCompare(b));
}

/**
 * Compute the clean auto-merge tree of the in-progress sync merge (`HEAD` + `MERGE_HEAD`) using the read-only
 * `git merge-tree --write-tree` porcelain (never mutates the working tree or index). Returns `undefined` when the
 * probe cannot produce a tree OID so callers fail closed to a conservative diff.
 */
function autoMergeTreeForCommits(dir: string, leftRef: string, rightRef: string): string | undefined {
	// `merge-tree --write-tree` exits 0 for a clean merge and 1 for a conflicted merge; in both cases the auto-merged
	// tree OID is the first stdout line (conflict stage and message lines follow it). Any other exit is a probe failure.
	// No `--no-renames` flag exists on `merge-tree` (`-X no-renames` would diverge from the real `git merge` index), so
	// rely on the default strategy matching the merge that produced the pending state.
	const probe = git(dir, ["merge-tree", "--write-tree", leftRef, rightRef]);
	if (!probe.ok && probe.status !== 1) return undefined;
	const firstLine = probe.stdout.split("\n", 1)[0]?.trim() ?? "";
	return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(firstLine) ? firstLine : undefined;
}

function autoMergeTreeOid(dir: string): string | undefined {
	return autoMergeTreeForCommits(dir, "HEAD", "MERGE_HEAD");
}

export interface WriteScopeInspectOptions {
	/** Declared upstream baseline branch of the worktree (e.g. `master` or `ordon-team/<team>/dept-<name>`). */
	upstreamBaseBranch?: string;
	/** Canonical root checkout directory so fast-forwarded root `HEAD` commits are also recognized as trusted upstream baseline. */
	rootDir?: string;
}

function resolveTrustedUpstreamCommits(dir: string, options?: WriteScopeInspectOptions): string[] {
	if (!options) return [];
	const out = new Set<string>();
	const hexRe = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
	if (options.upstreamBaseBranch?.trim()) {
		const b = options.upstreamBaseBranch.trim();
		const ref = b.startsWith("refs/") ? b : `refs/heads/${b}`;
		const res = git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		const sha = res.ok ? res.stdout.trim() : "";
		if (hexRe.test(sha)) out.add(sha);
	}
	if (options.rootDir?.trim()) {
		const res = git(options.rootDir.trim(), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		const sha = res.ok ? res.stdout.trim() : "";
		if (hexRe.test(sha)) out.add(sha);
	}
	return [...out];
}

function advanceStartThroughUpstreamBaseline(
	dir: string,
	baseRef: string,
	trustedUpstreamCommits: readonly string[],
): string {
	if (trustedUpstreamCommits.length === 0) return baseRef;
	const baseRes = git(dir, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
	const baseOid = baseRes.ok ? baseRes.stdout.trim() : "";
	if (!baseOid) return baseRef;
	let current = baseOid;
	for (const upOid of trustedUpstreamCommits) {
		const mbRes = git(dir, ["merge-base", "HEAD", upOid]);
		const mb = mbRes.ok ? mbRes.stdout.trim() : "";
		if (!mb || mb === current) continue;
		if (git(dir, ["merge-base", "--is-ancestor", current, mb]).ok) {
			current = mb;
		}
	}
	return current;
}

function collectCommittedWriteScopeFiles(
	dir: string,
	startRef: string,
	trustedUpstreamCommits: readonly string[],
	found: Set<string>,
): { ok: true } | { ok: false; reason: string } {
	if (trustedUpstreamCommits.length > 0) {
		const revList = git(dir, ["rev-list", "--parents", `${startRef}..HEAD`, "--not", ...trustedUpstreamCommits]);
		if (!revList.ok) {
			return {
				ok: false,
				reason: `git rev-list ${startRef}..HEAD failed: ${revList.stderr || revList.errorCode || "unknown error"}`,
			};
		}
		const lines = revList.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const hasMergeCommit = lines.some((l) => l.split(/\s+/).length >= 3);
		if (hasMergeCommit) {
			const isTrustedUpstream = (oid: string): boolean =>
				trustedUpstreamCommits.some((up) => oid === up || git(dir, ["merge-base", "--is-ancestor", oid, up]).ok);
			for (const line of lines) {
				const parts = line.split(/\s+/);
				const sha = parts[0]!;
				const parents = parts.slice(1);
				if (parents.length === 0) continue;
				const p1 = parents[0]!;
				let compareBase = p1;
				if (parents.length === 2 && isTrustedUpstream(parents[1]!)) {
					const autoTree = autoMergeTreeForCommits(dir, p1, parents[1]!);
					if (autoTree) compareBase = autoTree;
				}
				const dt = git(dir, [
					"diff-tree",
					"-r",
					"--name-only",
					"--no-commit-id",
					"--no-renames",
					"-z",
					compareBase,
					sha,
					"--",
					...PROJECT_PATHS,
				]);
				if (!dt.ok) {
					return {
						ok: false,
						reason: `git diff-tree ${compareBase}..${sha} failed: ${dt.stderr || dt.errorCode || "unknown error"}`,
					};
				}
				if (dt.stdout) {
					for (const file of splitNul(dt.stdout)) found.add(file);
				}
			}
			return { ok: true };
		}
	}
	const committedDiff = git(dir, ["diff", "--name-only", "--no-renames", "-z", startRef, "HEAD", "--", ...PROJECT_PATHS]);
	if (!committedDiff.ok) {
		return {
			ok: false,
			reason: `git diff ${startRef}..HEAD failed: ${committedDiff.stderr || committedDiff.errorCode || "unknown error"}`,
		};
	}
	if (committedDiff.stdout) {
		for (const file of splitNul(committedDiff.stdout)) found.add(file);
	}
	return { ok: true };
}

/**
 * Fail-closed probe of files modified by the current workflow step for `writeScope` validation.
 *
 * - Normal state: combines committed step changes (`effectiveBase..HEAD`, excluding pure upstream baseline fast-forwards
 *   and cleanly auto-merged upstream sync commits) + working-tree/staged diffs (`HEAD`) + untracked files; fails closed
 *   (`ok: false`) if any git probe errors.
 * - In-progress sync merge (`MERGE_HEAD`): includes unmerged conflicts, unstaged working-tree edits, untracked files,
 *   prior step commits (`effectiveBase..HEAD`), AND staged (`git add`) content that differs from the auto-merged tree of
 *   `HEAD` + `MERGE_HEAD` (catching conflict resolutions and out-of-scope staged edits while excluding files that git
 *   cleanly auto-merged, even when both sides changed non-adjacent lines before `baseRef`). If the auto-merge probe
 *   fails it falls back to the conservative staged-vs-both-sides intersection so staged edits are never missed.
 */
export function inspectStepChangedFilesForWriteScope(
	dir: string,
	baseRef?: string,
	options?: WriteScopeInspectOptions,
): { ok: true; files: string[] } | { ok: false; reason: string } {
	const trustedUpstream = baseRef ? resolveTrustedUpstreamCommits(dir, options) : [];
	const effectiveBase = baseRef ? advanceStartThroughUpstreamBaseline(dir, baseRef, trustedUpstream) : undefined;
	const pending = pendingState(dir);
	if (pending?.kind !== "merge") {
		const found = new Set<string>();
		if (effectiveBase) {
			const committedRes = collectCommittedWriteScopeFiles(dir, effectiveBase, trustedUpstream, found);
			if (!committedRes.ok) return committedRes;
			const headDiff = git(dir, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", ...PROJECT_PATHS]);
			if (!headDiff.ok) {
				return { ok: false, reason: `git diff failed: ${headDiff.stderr || headDiff.errorCode || "unknown error"}` };
			}
			if (headDiff.stdout) {
				for (const file of splitNul(headDiff.stdout)) found.add(file);
			}
		} else {
			const diff = git(dir, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", ...PROJECT_PATHS]);
			if (!diff.ok) {
				return { ok: false, reason: `git diff failed: ${diff.stderr || diff.errorCode || "unknown error"}` };
			}
			if (diff.stdout) {
				for (const file of splitNul(diff.stdout)) found.add(file);
			}
		}
		// `--full-name` keeps untracked paths repo-root-relative so they match `git diff --name-only` even when `dir` is a monorepo subdirectory.
		const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...PROJECT_PATHS]);
		if (!untracked.ok) {
			return { ok: false, reason: `git ls-files failed: ${untracked.stderr || untracked.errorCode || "unknown error"}` };
		}
		if (untracked.stdout) {
			for (const file of splitNul(untracked.stdout)) found.add(file);
		}
		return { ok: true, files: [...found].sort((a, b) => a.localeCompare(b)) };
	}

	const found = new Set<string>(pending.conflicting);
	if (effectiveBase) {
		const committedRes = collectCommittedWriteScopeFiles(dir, effectiveBase, trustedUpstream, found);
		if (!committedRes.ok) return committedRes;
	}
	const wtDiff = git(dir, ["diff", "--name-only", "--no-renames", "-z", "--", ...PROJECT_PATHS]);
	if (!wtDiff.ok) {
		return { ok: false, reason: `git diff failed: ${wtDiff.stderr || wtDiff.errorCode || "unknown error"}` };
	}
	if (wtDiff.stdout) {
		for (const file of splitNul(wtDiff.stdout)) found.add(file);
	}
	const autoMergeTree = autoMergeTreeOid(dir);
	if (autoMergeTree) {
		const stagedVsAutoMerge = git(dir, [
			"diff",
			"--cached",
			"--name-only",
			"--no-renames",
			"-z",
			autoMergeTree,
			"--",
			...PROJECT_PATHS,
		]);
		if (!stagedVsAutoMerge.ok) {
			return {
				ok: false,
				reason: `git diff --cached ${autoMergeTree} failed: ${stagedVsAutoMerge.stderr || stagedVsAutoMerge.errorCode || "unknown error"}`,
			};
		}
		if (stagedVsAutoMerge.stdout) {
			for (const file of splitNul(stagedVsAutoMerge.stdout)) found.add(file);
		}
	} else {
		// Fail-closed fallback when the auto-merge tree probe fails: keep the conservative staged-vs-both-sides
		// intersection so a real staged edit is never missed (may over-attribute clean auto-merges).
		const stagedVsHead = git(dir, ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--", ...PROJECT_PATHS]);
		if (!stagedVsHead.ok) {
			return {
				ok: false,
				reason: `git diff --cached HEAD failed: ${stagedVsHead.stderr || stagedVsHead.errorCode || "unknown error"}`,
			};
		}
		const stagedVsMerge = git(dir, ["diff", "--cached", "--name-only", "--no-renames", "-z", "MERGE_HEAD", "--", ...PROJECT_PATHS]);
		if (!stagedVsMerge.ok) {
			return {
				ok: false,
				reason: `git diff --cached MERGE_HEAD failed: ${stagedVsMerge.stderr || stagedVsMerge.errorCode || "unknown error"}`,
			};
		}
		if (stagedVsHead.stdout && stagedVsMerge.stdout) {
			const headSet = new Set(splitNul(stagedVsHead.stdout));
			for (const file of splitNul(stagedVsMerge.stdout)) {
				if (headSet.has(file)) found.add(file);
			}
		}
	}
	// `--full-name` keeps untracked paths repo-root-relative so they match `git diff --name-only` even when `dir` is a monorepo subdirectory.
	const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...PROJECT_PATHS]);
	if (!untracked.ok) {
		return { ok: false, reason: `git ls-files failed: ${untracked.stderr || untracked.errorCode || "unknown error"}` };
	}
	if (untracked.stdout) {
		for (const file of splitNul(untracked.stdout)) found.add(file);
	}
	return { ok: true, files: [...found].sort((a, b) => a.localeCompare(b)) };
}

/**
 * List files modified by the current workflow step for `writeScope` validation.
 * Callers enforcing security boundaries should prefer `inspectStepChangedFilesForWriteScope` to fail closed on git errors.
 */
export function listStepChangedFilesForWriteScope(dir: string, baseRef?: string): string[] {
	const inspected = inspectStepChangedFilesForWriteScope(dir, baseRef);
	return inspected.ok ? inspected.files : [];
}

export interface WorkingTreeSnapshot {
	head?: string;
	files: Set<string>;
	/** Per-file working-tree status + content fingerprint so edits to files already dirty before the task are still detected. */
	fingerprints?: Map<string, string>;
}

function changedFileStatuses(dir: string): Map<string, string> {
	const status = git(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS]);
	const statuses = new Map<string, string>();
	if (!status.ok || !status.stdout) return statuses;
	for (const entry of status.stdout.split("\0")) {
		if (entry.length < 4) continue;
		const filePath = entry.slice(3);
		if (!filePath) continue;
		statuses.set(filePath, entry.slice(0, 2));
	}
	return statuses;
}

function changedFileFingerprints(dir: string, files: readonly string[]): Map<string, string> {
	const statuses = changedFileStatuses(dir);
	const fingerprints = new Map<string, string>();
	for (const file of files) {
		let content: string;
		try {
			const abs = join(dir, file);
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) content = `link:${readlinkSync(abs)}`;
			else if (st.isFile()) content = `file:${createHash("sha256").update(readFileSync(abs)).digest("hex")}`;
			else content = `other:${st.mode}`;
		} catch {
			content = "missing";
		}
		fingerprints.set(file, `${statuses.get(file) ?? ""}\0${content}`);
	}
	return fingerprints;
}

/** Take a lightweight git snapshot of the main directory before a task starts, used to compute the files changed by this task afterwards. */
export function snapshotWorkingTree(dir: string): WorkingTreeSnapshot | undefined {
	if (!repoRoot(dir)) return undefined;
	const headRes = git(dir, ["rev-parse", "HEAD"]);
	const files = listChangedFiles(dir);
	return {
		head: headRes.ok && headRes.stdout ? headRes.stdout : undefined,
		files: new Set(files),
		fingerprints: changedFileFingerprints(dir, files),
	};
}

/** Compare the main directory's git snapshots before and after the task, returning project files newly committed or changed/added in this round. */
export function diffWorkingTreeSnapshot(dir: string, before: WorkingTreeSnapshot): string[] {
	const changed = new Set<string>();
	const afterHead = git(dir, ["rev-parse", "HEAD"]);
	if (before.head && afterHead.ok && afterHead.stdout && before.head !== afterHead.stdout) {
		const committed = git(dir, ["diff", "--name-only", "--no-renames", "-z", before.head, afterHead.stdout, "--", ...PROJECT_PATHS]);
		if (committed.ok && committed.stdout) {
			for (const file of splitNul(committed.stdout)) changed.add(file);
		}
	}
	const afterFiles = listChangedFiles(dir);
	const afterFingerprints = changedFileFingerprints(dir, afterFiles);
	for (const file of afterFiles) {
		if (!before.files.has(file)) {
			changed.add(file);
			continue;
		}
		// Files already dirty before the task still count when their content or git status changed during the task.
		if (before.fingerprints && before.fingerprints.get(file) !== afterFingerprints.get(file)) changed.add(file);
	}
	return [...changed].sort((a, b) => a.localeCompare(b));
}
