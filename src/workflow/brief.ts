import type { ContextMode } from "../rack/rack-protocol.js";
import type { TaskDependency } from "./task-deps.js";

/** Maximum characters of a short task title (used by task trees, waiting trees, stats and member/superior hints). */
export const TASK_TITLE_MAX_CHARS = 20;

/** Normalize a short task title of ≤20 characters: flatten whitespace and truncate safely by code point; keep an ellipsis on overflow so callers and board readers do not mistake it for the full title. Blank input returns undefined. */
export function normalizeTaskTitle(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = raw.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	const chars = [...clean];
	if (chars.length <= TASK_TITLE_MAX_CHARS) return clean;
	return `${chars.slice(0, TASK_TITLE_MAX_CHARS - 1).join("")}…`;
}

/** Structured `writeScope` item supporting explicit `file` / `dir` disambiguation and advisory `symbols` intent. */
export interface WriteScopeSpec {
	/** Explicit exact repository file path (never expanded as a directory prefix; e.g. `{ file: ".gitignore" }`). */
	file?: string;
	/** Explicit repository directory prefix (always matches `dir` and `dir/**`; e.g. `{ dir: ".github" }`). */
	dir?: string;
	/** Shorthand file/directory/glob path (equivalent to `file` when `symbols` is supplied). */
	path?: string;
	/** Advisory symbol/method/section intents within this file (used to downgrade disjoint same-file edits from overlap warnings). */
	symbols?: string[];
}

export type WriteScopeEntry = string | WriteScopeSpec;

const WRITE_SCOPE_GLOB_CHARS_RE = /[*?[\]]/;

/**
 * Parse compact string-shorthand `writeScope` entries into canonical `WriteScopeEntry[]`:
 * - Trailing `/` (e.g. `"src/team/"`, `".github/"`) -> `{ dir: "src/team" }`
 * - `"dir:..."` -> `{ dir: "..." }`
 * - `"file:..."` -> `{ file: "..." }` (supports optional `#symA,symB`)
 * - `"src/foo.ts#fnA,fnB"` -> `{ path: "src/foo.ts", symbols: ["fnA", "fnB"] }`
 * - Everything else -> plain path / glob string
 */
export function parseWriteScopeShorthand(entries: readonly string[] | undefined): WriteScopeEntry[] | undefined {
	if (entries === undefined) return undefined;
	const out: WriteScopeEntry[] = [];
	for (const raw of entries) {
		const trimmed = String(raw ?? "").trim();
		if (!trimmed) continue;
		if (trimmed.startsWith("dir:")) {
			const dirPath = trimmed.slice(4).trim().replace(/\/+$/, "");
			if (!dirPath) throw new Error('writeScope "dir:" entry requires a non-empty directory path.');
			if (dirPath.includes("#")) {
				throw new Error(`writeScope directory "${trimmed}" cannot specify #symbols.`);
			}
			out.push({ dir: dirPath });
			continue;
		}
		const isExplicitFile = trimmed.startsWith("file:");
		const body = isExplicitFile ? trimmed.slice(5).trim() : trimmed;
		if (!body) {
			throw new Error('writeScope "file:" entry requires a non-empty file path.');
		}
		const hashIdx = body.indexOf("#");
		if (hashIdx >= 0) {
			const pathPart = body.slice(0, hashIdx).trim();
			const rawSyms = body.slice(hashIdx + 1).trim();
			if (!pathPart) {
				throw new Error(`writeScope entry "${trimmed}" is missing a file path before "#".`);
			}
			if (pathPart.endsWith("/") || pathPart.endsWith("\\")) {
				throw new Error(`writeScope directory "${pathPart}" cannot specify #symbols.`);
			}
			if (WRITE_SCOPE_GLOB_CHARS_RE.test(pathPart)) {
				throw new Error(`writeScope glob "${pathPart}" cannot specify #symbols.`);
			}
			const symbols = [
				...new Set(
					rawSyms
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean),
				),
			];
			if (symbols.length === 0) {
				throw new Error(`writeScope entry "${trimmed}" must list at least one symbol after "#".`);
			}
			out.push(isExplicitFile ? { file: pathPart, symbols } : { path: pathPart, symbols });
			continue;
		}
		if (isExplicitFile) {
			out.push({ file: body });
			continue;
		}
		if ((body.endsWith("/") || body.endsWith("\\")) && !WRITE_SCOPE_GLOB_CHARS_RE.test(body)) {
			const dirPath = body.replace(/[\\/]+$/, "");
			if (!dirPath) throw new Error(`writeScope directory "${trimmed}" cannot be empty.`);
			out.push({ dir: dirPath });
			continue;
		}
		out.push(body);
	}
	return out;
}

/** One finding from a review/analysis task intentionally dismissed rather than converted into a fix task. */
export interface DismissedFinding {
	/** Short finding identifier or label (e.g. `"#3"`, `"P2-legacy"`). */
	ref: string;
	/** Concise rationale for not acting on this finding. */
	reason: string;
	/** Optional epoch ms when recorded. */
	at?: number;
}

const MAX_FINDING_REF_CHARS = 48;
const MAX_DISMISSED_FINDINGS = 32;
const MAX_DISMISSED_REASON_CHARS = 240;

/** Normalize a short finding reference label (e.g. `"#1"`, `"P1-auth"`). */
export function normalizeFindingRef(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = raw.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	return clean.length > MAX_FINDING_REF_CHARS ? clean.slice(0, MAX_FINDING_REF_CHARS).trim() : clean;
}

/** Strict validation of `dismissedFindings` at tool/runtime entry points. */
export function normalizeDismissedFindingsStrict(raw: unknown, redact?: (s: string) => string): DismissedFinding[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!Array.isArray(raw)) {
		throw new Error("dismissedFindings must be an array of { ref, reason } objects.");
	}
	if (raw.length === 0) return undefined;
	if (raw.length > MAX_DISMISSED_FINDINGS) {
		throw new Error(`dismissedFindings cannot contain more than ${MAX_DISMISSED_FINDINGS} entries.`);
	}
	const out: DismissedFinding[] = [];
	const seen = new Set<string>();
	const now = Date.now();
	for (const [idx, item] of raw.entries()) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new Error(`dismissedFindings[${idx}] must be an object with non-empty ref and reason.`);
		}
		const obj = item as { ref?: unknown; reason?: unknown; at?: unknown };
		const ref = normalizeFindingRef(typeof obj.ref === "string" && redact ? redact(obj.ref) : obj.ref);
		if (!ref) {
			throw new Error(`dismissedFindings[${idx}].ref must be a non-empty string.`);
		}
		const rawReason = typeof obj.reason === "string" ? (redact ? redact(obj.reason) : obj.reason) : "";
		const reason = rawReason.replace(/\s+/g, " ").trim();
		if (!reason) {
			throw new Error(`dismissedFindings[${idx}].reason must be a non-empty string.`);
		}
		const key = ref.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const clippedReason = reason.length > MAX_DISMISSED_REASON_CHARS ? `${reason.slice(0, MAX_DISMISSED_REASON_CHARS - 1).trim()}…` : reason;
		const at = typeof obj.at === "number" && Number.isFinite(obj.at) && obj.at > 0 ? Math.floor(obj.at) : now;
		out.push({ ref, reason: clippedReason, at });
	}
	return out.length > 0 ? out : undefined;
}

/** Lenient normalization of persisted `dismissedFindings` (ignores corrupt entries when reading JSON/JSONL). */
export function normalizeDismissedFindingsLenient(raw: unknown): DismissedFinding[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: DismissedFinding[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const obj = item as { ref?: unknown; reason?: unknown; at?: unknown };
		const ref = normalizeFindingRef(obj.ref);
		const reason = typeof obj.reason === "string" ? obj.reason.replace(/\s+/g, " ").trim() : "";
		if (!ref || !reason) continue;
		const key = ref.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const clippedReason = reason.length > MAX_DISMISSED_REASON_CHARS ? `${reason.slice(0, MAX_DISMISSED_REASON_CHARS - 1).trim()}…` : reason;
		out.push({
			ref,
			reason: clippedReason,
			...(typeof obj.at === "number" && Number.isFinite(obj.at) && obj.at > 0 ? { at: Math.floor(obj.at) } : {}),
		});
		if (out.length >= MAX_DISMISSED_FINDINGS) break;
	}
	return out.length > 0 ? out : undefined;
}

/** Merge two `dismissedFindings` lists (updating existing `ref` reasons, bounded to 32 entries). */
export function mergeDismissedFindings(
	existing: readonly DismissedFinding[] | undefined,
	incoming: readonly DismissedFinding[] | undefined,
): DismissedFinding[] | undefined {
	const byKey = new Map<string, DismissedFinding>();
	for (const item of existing ?? []) {
		byKey.set(item.ref.toLowerCase(), item);
	}
	const incomingKeys = new Set<string>();
	for (const item of incoming ?? []) {
		const key = item.ref.toLowerCase();
		incomingKeys.add(key);
		byKey.set(key, item);
	}
	if (byKey.size > MAX_DISMISSED_FINDINGS) {
		// Keep every newly supplied ref when possible; when the bound is hit, evict the oldest unpinned entry first so a
		// new finding is never silently dropped just because the existing list was already full.
		const overflow = byKey.size - MAX_DISMISSED_FINDINGS;
		const candidates = [...byKey.entries()]
			.map(([key, item], index) => ({ key, item, index }))
			.filter((entry) => !incomingKeys.has(entry.key))
			.sort((a, b) => (a.item.at ?? 0) - (b.item.at ?? 0) || a.index - b.index);
		for (const entry of candidates.slice(0, overflow)) byKey.delete(entry.key);
		// If `incoming` itself exceeds the cap, evict the oldest remaining entries so the list stays strictly bounded.
		if (byKey.size > MAX_DISMISSED_FINDINGS) {
			const remainingOverflow = byKey.size - MAX_DISMISSED_FINDINGS;
			const remaining = [...byKey.entries()]
				.map(([key, item], index) => ({ key, item, index }))
				.sort((a, b) => (a.item.at ?? 0) - (b.item.at ?? 0) || a.index - b.index);
			for (const entry of remaining.slice(0, remainingOverflow)) byKey.delete(entry.key);
		}
	}
	const merged = [...byKey.values()];
	return merged.length > 0 ? merged : undefined;
}

/**
 * Extract high-signal context (Summary, Problem, Verification / repro steps, Risks) from a source review/analysis
 * deliverable or report document for `followUpOf` inheritance, stripping metadata headers and `## Plan`.
 */
export function extractFollowUpReportExcerpt(rawDocument: string | undefined, maxChars = 1_200): string {
	if (!rawDocument || !rawDocument.trim()) return "";
	const text = rawDocument.replace(/\r\n/g, "\n").trim();
	if (!text) return "";
	const sections = new Map<string, string>();
	let currentHeading: string | undefined;
	let buf: string[] = [];
	const flush = () => {
		if (!currentHeading) return;
		const body = buf.join("\n").trim();
		if (body) sections.set(currentHeading, body);
		buf = [];
	};
	for (const line of text.split("\n")) {
		const m = /^##\s+(.+?)\s*$/.exec(line);
		if (m) {
			flush();
			currentHeading = m[1]!.trim().toLowerCase();
			continue;
		}
		if (currentHeading) buf.push(line);
	}
	flush();

	const wantedOrder: Array<{ key: string; label: string }> = [
		{ key: "summary", label: "Summary" },
		{ key: "problem", label: "Problem" },
		{ key: "verification", label: "Verification" },
		{ key: "risks", label: "Risks" },
		{ key: "changes", label: "Findings / Changes" },
	];
	const picked: string[] = [];
	for (const { key, label } of wantedOrder) {
		const content = sections.get(key);
		if (content) picked.push(`${label}: ${content}`);
	}
	let combined = picked.join("\n\n");
	if (!combined) {
		// Fallback for legacy non-structured reports: strip leading `# Deliverable:` / `- Key:` metadata lines.
		const bodyLines = text.split("\n").filter((line) => !/^#\s+Deliverable:/i.test(line) && !/^- (?:Task|Version|Author|Worktree \/ Branch|Created|Digest):/i.test(line));
		combined = bodyLines.join("\n").trim();
	}
	if (!combined) return "";
	if (combined.length <= maxChars) return combined;
	return `${combined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Structured contract at dispatch time: all fields optional and blank by default, cutting cross-field repetition and context bloat. */
export interface TaskBrief {
	/** Short title of ≤20 characters (used by task trees, waiting trees, stats and member/superior summaries). */
	title?: string;
	/** Superior task's taskId (defaults to hanging under the dispatcher's currently active task; pass explicitly for parallel tickets). */
	parentTaskId?: string;
	/** Formal review linkage: taskId of the submitted `pending_review` task being reviewed (`create_task({ reviewOf })`). Always read-only and auto-closes on deliver. */
	reviewOf?: string;
	/** Follow-up conversion linkage: taskId of an upstream review/analysis task (open `pending_review` or archived `done`) whose report, files, and context are auto-inherited. */
	followUpOf?: string;
	/** Optional short finding label (e.g. `"#1"`, `"P1-auth"`) linking this follow-up fix task to a specific finding from `followUpOf`. */
	findingRef?: string;
	/** Optional: when `true` with `followUpOf`, auto-closes the source task (`outcome: "done"`) if it is still open in `pending_review` without an unmerged worktree. */
	closeSource?: boolean;
	/** Explicit upstream execution dependencies (`delivered` / `accepted` / `merged`) that must be satisfied before dispatching this task. */
	dependsOn?: TaskDependency[];
	/** Entry files, file:line or worktree paths (read-only reference pointers; never triggers write-overlap warnings). */
	files?: string[];
	/** Declared expected write scope (strings, `{ file, symbols? }`, `{ dir }`, or `{ path, symbols? }`). Used for write-overlap warnings and member edit enforcement. */
	writeScope?: WriteScopeEntry[];
	/** Only prerequisite facts the recipient does not already know. */
	context?: string;
	/** Off-limits ranges and boundary conditions that must hold (short item list; also accepts the legacy single string). */
	boundaries?: readonly string[] | string;
	/** Acceptance commands or criteria. */
	verify?: string;
	/** When true, a write task is force-assigned an isolated git worktree so interleaved dispatch does not wait for the main-dir writer. */
	isolate?: boolean;
	/** When true, declare a read-only analysis task: skip worktree isolation and the main write lock, and apply the read-only guard at runtime (only `.pi/ordon/tmp/` may be written). Mutually exclusive with `isolate: true`. */
	readOnly?: boolean;
	/** When true (explorer only), run a clean-room independent acceptance pass: forces `readOnly: true`, forbids `reviewOf`/`followUpOf`/`isolate`/`writeScope`, and auto-injects the root task's original requirement and acceptance criteria without prior review verdicts or fix suggestions. */
	independent?: boolean;
	/** Orthogonal Context strategy: `"continue"` (keep session history), `"fresh"` (reset onto a clean root branch), or `"distilled"` (reset with distilled project knowledge). Defaults to role policy (`explorer: "distilled"`, others `"continue"`). */
	contextMode?: ContextMode;
}

/**
 * Structured optional task contract persisted as an independent JSON object (never reverse-parsed from Markdown `text`).
 * `goal` lives beside it as its own attribute so contract fields and goal text never collide.
 */
export type TaskContract = Omit<
	TaskBrief,
	"isolate" | "readOnly" | "independent" | "title" | "parentTaskId" | "reviewOf" | "followUpOf" | "findingRef" | "closeSource" | "acceptance"
>;

/**
 * Structured contract snapshot (`TaskContract` plus optional `goal` for backward compatibility with existing `brief` fields).
 */
export interface StoredBrief extends TaskContract {
	/**
	 * The verbatim goal at project creation. Stored separately so goals carrying newlines or field-shaped lines
	 * never rely on reverse-parsing rendered text.
	 */
	goal?: string;
}

export interface ActiveFileScope {
	taskId: string;
	target: string;
	codename: string;
	files: string[];
}

export interface FileOverlap {
	taskId: string;
	target: string;
	codename: string;
	paths: string[];
}

export interface ActiveWriteScope {
	taskId: string;
	target: string;
	codename: string;
	department?: string;
	state: string;
	/** Explicit declared writeScope entries (never read-only `files`). */
	writeScope: WriteScopeEntry[];
	/** Actual files modified in an unmerged worktree (cached at `deliver` time). */
	touchedFiles?: string[];
	/** True when this task is in `pending_review` with an unmerged isolated worktree. */
	unmergedWorktree?: boolean;
}

export interface WriteScopeOverlapHit {
	incomingPattern: string;
	otherPath: string;
	source: "writeScope" | "touched";
	relation: "conflict" | "directory_overlap" | "disjoint_symbols";
	incomingSymbols?: string[];
	otherSymbols?: string[];
	sharedSymbols?: string[];
}

export interface WriteScopeOverlap {
	taskId: string;
	target: string;
	codename: string;
	department?: string;
	state: string;
	unmergedWorktree?: boolean;
	severity: "conflict" | "directory_overlap" | "disjoint_symbols";
	hits: WriteScopeOverlapHit[];
}

const GLOB_CHAR_RE = /[*?[]/;
const ORDON_TMP_PATH_RE = /^\.(?:pi\/)?ordon\/(?:tmp|teams\/[^/]+\/tmp)(?:\/|$)/;

function stripTrailingSlashes(text: string): string {
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
	return end === text.length ? text : text.slice(0, end);
}

interface ParsedWriteScope {
	kind: "file" | "dir" | "glob" | "auto";
	path: string;
	raw: string;
	symbols: string[];
}

function normalizeSymbolList(raw: unknown, strict = false): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		if (strict) throw new Error("writeScope[].symbols must be an array of non-empty symbol names.");
		return [];
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string" || !item.trim()) {
			if (strict) throw new Error("writeScope[].symbols entries must be non-empty strings.");
			continue;
		}
		const clean = item.trim();
		if (!seen.has(clean)) {
			seen.add(clean);
			out.push(clean);
		}
	}
	return out;
}

function parseWriteScopeEntry(entry: WriteScopeEntry, strict = false): ParsedWriteScope | undefined {
	if (typeof entry === "string") {
		let trimmed = entry.trim();
		if (!trimmed) return undefined;
		let symbols: string[] = [];
		if (trimmed.endsWith("]")) {
			const symIdx = trimmed.lastIndexOf("[symbols:");
			if (symIdx > 0 && /\s/.test(trimmed[symIdx - 1]!)) {
				const rawSymbols = trimmed.slice(symIdx + "[symbols:".length, -1).trim();
				if (rawSymbols.length > 0 && !rawSymbols.includes("]")) {
					trimmed = trimmed.slice(0, symIdx).trim();
					symbols = rawSymbols
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean);
				}
			}
		}
		if (trimmed.startsWith("dir:")) {
			const rawPath = trimmed.slice(4).trim();
			const norm = normalizeScopePath(rawPath);
			if (!norm) return undefined;
			return { kind: "dir", path: norm, raw: rawPath, symbols: [] };
		}
		if (trimmed.startsWith("file:")) {
			const rawPath = trimmed.slice(5).trim();
			const hashIdx = symbols.length === 0 ? rawPath.indexOf("#") : -1;
			if (hashIdx >= 0) {
				const filePart = rawPath.slice(0, hashIdx).trim();
				const symPart = rawPath.slice(hashIdx + 1).trim();
				const parsedSyms = symPart.split(",").map((s) => s.trim()).filter(Boolean);
				if (strict && (!filePart || parsedSyms.length === 0)) {
					throw new Error(`Invalid writeScope symbol shorthand "${trimmed}".`);
				}
				const norm = normalizeScopePath(filePart);
				if (!norm) return undefined;
				return { kind: "file", path: norm, raw: filePart, symbols: parsedSyms };
			}
			const norm = normalizeScopePath(rawPath);
			if (!norm) return undefined;
			return { kind: "file", path: norm, raw: rawPath, symbols };
		}
		if (symbols.length === 0 && trimmed.includes("#")) {
			const hashIdx = trimmed.indexOf("#");
			const filePart = trimmed.slice(0, hashIdx).trim();
			const symPart = trimmed.slice(hashIdx + 1).trim();
			const parsedSyms = symPart.split(",").map((s) => s.trim()).filter(Boolean);
			if (strict && (!filePart || parsedSyms.length === 0)) {
				throw new Error(`Invalid writeScope symbol shorthand "${trimmed}".`);
			}
			const norm = normalizeScopePath(filePart);
			if (!norm) return undefined;
			if (hasGlobChars(norm)) {
				if (strict) throw new Error(`writeScope glob "${filePart}" cannot specify #symbols.`);
				return { kind: "glob", path: norm, raw: filePart, symbols: [] };
			}
			if (parsedSyms.length > 0) return { kind: "file", path: norm, raw: filePart, symbols: parsedSyms };
		}
		const norm = normalizeScopePath(trimmed);
		if (!norm) return undefined;
		if (hasGlobChars(norm)) return { kind: "glob", path: norm, raw: trimmed, symbols: [] };
		if (symbols.length > 0) return { kind: "file", path: norm, raw: trimmed, symbols };
		return { kind: "auto", path: norm, raw: trimmed, symbols: [] };
	}
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		if (strict) throw new Error("Each writeScope entry must be a string or an object ({ file, dir, path, symbols }).");
		return undefined;
	}
	const obj = entry as WriteScopeSpec;
	const hasFile = obj.file !== undefined;
	const hasDir = obj.dir !== undefined;
	const hasPath = obj.path !== undefined;
	const count = Number(hasFile) + Number(hasDir) + Number(hasPath);
	if (count === 0) {
		if (strict) throw new Error("Structured writeScope entry must specify exactly one of file, dir, or path.");
		return undefined;
	}
	if (count > 1) {
		if (strict) throw new Error("Structured writeScope entry cannot combine file, dir, and path in the same item.");
		return undefined;
	}
	const symbols = normalizeSymbolList(obj.symbols, strict);
	if (hasDir) {
		if (typeof obj.dir !== "string" || !obj.dir.trim()) {
			if (strict) throw new Error("writeScope[].dir must be a non-empty directory path.");
			return undefined;
		}
		if (symbols.length > 0) {
			if (strict) throw new Error("writeScope[].symbols cannot be combined with dir (declare symbols on a file/path entry).");
		}
		const norm = normalizeScopePath(obj.dir);
		if (!norm) {
			if (strict) throw new Error("writeScope[].dir must be a non-empty directory path.");
			return undefined;
		}
		if (hasGlobChars(norm)) {
			if (strict) throw new Error("writeScope[].dir cannot contain glob characters; use a plain glob string instead.");
			return { kind: "glob", path: norm, raw: obj.dir.trim(), symbols: [] };
		}
		return { kind: "dir", path: norm, raw: obj.dir.trim(), symbols: [] };
	}
	const rawStr = hasFile ? obj.file : obj.path;
	if (typeof rawStr !== "string" || !rawStr.trim()) {
		if (strict) throw new Error(`writeScope[].${hasFile ? "file" : "path"} must be a non-empty string.`);
		return undefined;
	}
	const norm = normalizeScopePath(rawStr);
	if (!norm) {
		if (strict) throw new Error(`writeScope[].${hasFile ? "file" : "path"} must be a non-empty string.`);
		return undefined;
	}
	if (hasGlobChars(norm)) {
		if (hasFile && strict) {
			throw new Error("writeScope[].file cannot contain glob characters; use a plain glob string instead.");
		}
		if (symbols.length > 0 && strict) {
			throw new Error("writeScope[].symbols cannot be combined with a glob pattern.");
		}
		return { kind: "glob", path: norm, raw: rawStr.trim(), symbols: [] };
	}
	const kind = hasFile || symbols.length > 0 ? "file" : isDirectoryLikePattern(rawStr, norm) ? "dir" : "auto";
	if (kind === "dir" && symbols.length > 0 && strict) {
		throw new Error("writeScope[].symbols cannot be set on a directory.");
	}
	return { kind, path: norm, raw: rawStr.trim(), symbols: kind === "dir" ? [] : symbols };
}

function canonicalEntryFromParsed(p: ParsedWriteScope, original: WriteScopeEntry): WriteScopeEntry {
	if (typeof original === "string") {
		if (p.symbols.length > 0) {
			return { path: p.path, symbols: p.symbols };
		}
		if (original.trim().startsWith("dir:")) return { dir: p.path };
		if (original.trim().startsWith("file:")) return { file: p.path };
		return original.trim();
	}
	if (p.kind === "dir") return { dir: p.path };
	if (p.kind === "file") {
		if (original.file !== undefined) {
			return p.symbols.length > 0 ? { file: p.path, symbols: p.symbols } : { file: p.path };
		}
		return p.symbols.length > 0 ? { path: p.path, symbols: p.symbols } : p.path;
	}
	return p.raw;
}

/** Extract the underlying normalized path string of one `WriteScopeEntry` (for module attribution, previews, etc.). */
export function writeScopeEntryPath(entry: WriteScopeEntry): string | undefined {
	return parseWriteScopeEntry(entry)?.path;
}

/** Whether a raw `writeScope` array contains at least one non-empty entry (string or structured spec). */
export function hasWriteScopeEntries(raw: readonly unknown[] | undefined): boolean {
	if (!Array.isArray(raw) || raw.length === 0) return false;
	for (const entry of raw) {
		if (typeof entry === "string") {
			if (entry.trim().length > 0) return true;
		} else if (typeof entry === "object" && entry !== null) {
			return true;
		}
	}
	return false;
}

/** Format one `WriteScopeEntry` into compact, human-readable text (used in `- writeScope:`, overlap messages, and edit guards). */
export function formatWriteScopeEntry(entry: WriteScopeEntry): string {
	const parsed = parseWriteScopeEntry(entry);
	if (!parsed) return typeof entry === "string" ? entry.trim() : "";
	if (parsed.kind === "dir" && typeof entry !== "string") {
		return `dir:${parsed.path}`;
	}
	if (parsed.kind === "file" && typeof entry !== "string") {
		const base = entry.file !== undefined ? `file:${parsed.path}` : parsed.path;
		return parsed.symbols.length > 0 ? `${base} [symbols: ${parsed.symbols.join(", ")}]` : base;
	}
	return parsed.symbols.length > 0 ? `${parsed.path} [symbols: ${parsed.symbols.join(", ")}]` : parsed.raw;
}

function writeScopeDedupeKey(p: ParsedWriteScope): string {
	const effectiveKind = p.kind === "auto" ? (isDirectoryLikePattern(p.raw, p.path) ? "dir" : "file") : p.kind;
	return `${effectiveKind}\0${p.path}`;
}

/** Strict `writeScope` normalization used at `create_task` / `update_task` entry points (throws descriptive errors on invalid structured items). */
export function normalizeWriteScopeStrict(raw: readonly WriteScopeEntry[] | undefined): WriteScopeEntry[] {
	if (!raw?.length) return [];
	const out: WriteScopeEntry[] = [];
	const indexByKey = new Map<string, number>();
	for (const entry of raw) {
		const parsed = parseWriteScopeEntry(entry, true);
		if (!parsed) continue;
		const key = writeScopeDedupeKey(parsed);
		const existingIdx = indexByKey.get(key);
		if (existingIdx !== undefined) {
			const prev = parseWriteScopeEntry(out[existingIdx]!);
			if (prev) {
				// Whole-file entry (no symbols) subsumes symbol-scoped entries on the same file.
				const merged = prev.symbols.length === 0 || parsed.symbols.length === 0
					? []
					: [...new Set([...prev.symbols, ...parsed.symbols])];
				out[existingIdx] = canonicalEntryFromParsed({ ...prev, symbols: merged }, out[existingIdx]!);
			}
			continue;
		}
		indexByKey.set(key, out.length);
		out.push(canonicalEntryFromParsed(parsed, entry));
	}
	return out;
}

/** Lenient normalization of `writeScope` entries (strings or structured specs; trims, drops invalid/empty items, deduplicates preserving order). */
export function normalizeWriteScopeList(raw: readonly unknown[] | undefined): WriteScopeEntry[] {
	if (!raw?.length) return [];
	const out: WriteScopeEntry[] = [];
	const indexByKey = new Map<string, number>();
	for (const entry of raw) {
		const parsed = parseWriteScopeEntry(entry as WriteScopeEntry, false);
		if (!parsed) continue;
		const key = writeScopeDedupeKey(parsed);
		const existingIdx = indexByKey.get(key);
		if (existingIdx !== undefined) {
			const prev = parseWriteScopeEntry(out[existingIdx]!);
			if (prev) {
				const merged = prev.symbols.length === 0 || parsed.symbols.length === 0
					? []
					: [...new Set([...prev.symbols, ...parsed.symbols])];
				out[existingIdx] = canonicalEntryFromParsed({ ...prev, symbols: merged }, out[existingIdx]!);
			}
			continue;
		}
		indexByKey.set(key, out.length);
		out.push(canonicalEntryFromParsed(parsed, entry as WriteScopeEntry));
	}
	return out;
}

/**
 * Normalize paths for conflict-intersection checks:
 * - unify forward slashes;
 * - strip trailing `#L10-L20` or `:120` / `:120-150` / `:120:4` line locators (keeping Windows drive prefixes `C:/`);
 * - remove leading `./` and a trailing `/`.
 */
export function normalizeScopePath(raw: string): string {
	return stripTrailingSlashes(
		raw
			.trim()
			.replace(/\\/g, "/")
			.replace(/#L\d+(?:-L?\d+)?$/i, "")
			.replace(/(?<=[^:]):(?!\/)\d+(?:[-:]\d+)*$/, "")
			.replace(/^\.\/+/, ""),
	);
}

/**
 * Normalize an actual repo-relative file path reported by git/disk without reinterpreting filename characters:
 * strips only leading `./` segments. Never rewrites POSIX backslashes to `/` and never strips `:digits` or
 * `#Ldigits` suffixes (a file may literally be named `foo.ts:12`), unlike `normalizeScopePath` for model-declared patterns.
 */
export function normalizeLiteralPath(raw: string): string {
	return raw.replace(/^(?:\.\/)+/, "");
}

function hasGlobChars(pattern: string): boolean {
	return GLOB_CHAR_RE.test(pattern);
}

/** Whether the final segment carries a file-like extension (letter-bearing suffix after a non-leading dot; hidden extensionless names and version-like suffixes such as `v1.2` stay directory-like). */
function hasLikelyFileExtension(lastSeg: string): boolean {
	const stem = lastSeg.startsWith(".") ? lastSeg.slice(1) : lastSeg;
	const dot = stem.lastIndexOf(".");
	if (dot <= 0 || dot === stem.length - 1) return false;
	return /[A-Za-z]/.test(stem.slice(dot + 1));
}

/** True when a concrete (non-glob) pattern likely names a directory (explicit trailing `/`, or a final segment without a file-like extension). */
function isDirectoryLikePattern(raw: string, normalized: string): boolean {
	if (!normalized || hasGlobChars(normalized)) return false;
	const trimmedRaw = raw.trim();
	if (trimmedRaw.endsWith("/") || trimmedRaw.endsWith("\\")) return true;
	const lastSeg = normalized.slice(normalized.lastIndexOf("/") + 1);
	if (!lastSeg) return false;
	// Hidden names like `.github` and dotted version dirs like `docs/v1.2` are directory-like; extension-bearing files (`approval.ts`, `.env.local`) are not.
	return !hasLikelyFileExtension(lastSeg);
}

type SegToken =
	| { kind: "star" }
	| { kind: "any" }
	| { kind: "lit"; ch: string }
	| { kind: "class"; negated: boolean; chars: Set<string>; ranges: Array<[number, number]> };

function tokenizeSegment(seg: string): SegToken[] {
	const tokens: SegToken[] = [];
	for (let i = 0; i < seg.length; i += 1) {
		const ch = seg[i]!;
		if (ch === "*") {
			if (tokens[tokens.length - 1]?.kind !== "star") tokens.push({ kind: "star" });
			continue;
		}
		if (ch === "?") {
			tokens.push({ kind: "any" });
			continue;
		}
		if (ch === "[") {
			const close = seg.indexOf("]", i + 1);
			if (close > i + 1) {
				let body = seg.slice(i + 1, close);
				let negated = false;
				if (body.startsWith("!") || body.startsWith("^")) {
					negated = true;
					body = body.slice(1);
				}
				const chars = new Set<string>();
				const ranges: Array<[number, number]> = [];
				for (let j = 0; j < body.length; j += 1) {
					if (j + 2 < body.length && body[j + 1] === "-") {
						const start = body.charCodeAt(j);
						const end = body.charCodeAt(j + 2);
						ranges.push(start <= end ? [start, end] : [end, start]);
						j += 2;
					} else {
						chars.add(body[j]!);
					}
				}
				tokens.push({ kind: "class", negated, chars, ranges });
				i = close;
				continue;
			}
		}
		tokens.push({ kind: "lit", ch });
	}
	return tokens;
}

function classMatchesChar(tok: Extract<SegToken, { kind: "class" }>, ch: string): boolean {
	if (ch === "/") return false;
	const code = ch.charCodeAt(0);
	let hit = tok.chars.has(ch);
	if (!hit) {
		for (const [lo, hi] of tok.ranges) {
			if (code >= lo && code <= hi) {
				hit = true;
				break;
			}
		}
	}
	return tok.negated ? !hit : hit;
}

type CodeUnitInterval = [number, number];

const SLASH_CODE_UNIT = "/".charCodeAt(0);
// A single path segment can never contain `/`, and character classes never match it (see `classMatchesChar`).
const SEGMENT_CHAR_DOMAIN: readonly CodeUnitInterval[] = [
	[0, SLASH_CODE_UNIT - 1],
	[SLASH_CODE_UNIT + 1, 0xffff],
];

function mergeCodeUnitIntervals(intervals: readonly CodeUnitInterval[]): CodeUnitInterval[] {
	const sorted = intervals
		.filter(([lo, hi]) => lo <= hi)
		.map(([lo, hi]): CodeUnitInterval => [lo, hi])
		.sort((a, b) => a[0] - b[0]);
	const merged: CodeUnitInterval[] = [];
	for (const [lo, hi] of sorted) {
		const last = merged[merged.length - 1];
		if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
		else merged.push([lo, hi]);
	}
	return merged;
}

function intersectCodeUnitIntervals(a: readonly CodeUnitInterval[], b: readonly CodeUnitInterval[]): CodeUnitInterval[] {
	const out: CodeUnitInterval[] = [];
	for (const [aLo, aHi] of a) {
		for (const [bLo, bHi] of b) {
			const lo = Math.max(aLo, bLo);
			const hi = Math.min(aHi, bHi);
			if (lo <= hi) out.push([lo, hi]);
		}
	}
	return mergeCodeUnitIntervals(out);
}

function subtractCodeUnitIntervals(base: readonly CodeUnitInterval[], remove: readonly CodeUnitInterval[]): CodeUnitInterval[] {
	let result = base.map(([lo, hi]): CodeUnitInterval => [lo, hi]);
	for (const [rLo, rHi] of remove) {
		const next: CodeUnitInterval[] = [];
		for (const [lo, hi] of result) {
			if (rHi < lo || rLo > hi) {
				next.push([lo, hi]);
				continue;
			}
			if (lo < rLo) next.push([lo, rLo - 1]);
			if (rHi < hi) next.push([rHi + 1, hi]);
		}
		result = next;
	}
	return result;
}

function classExplicitIntervals(tok: Extract<SegToken, { kind: "class" }>): CodeUnitInterval[] {
	return mergeCodeUnitIntervals([
		...tok.ranges.map(([lo, hi]): CodeUnitInterval => [lo, hi]),
		...[...tok.chars].map((ch): CodeUnitInterval => {
			const code = ch.charCodeAt(0);
			return [code, code];
		}),
	]);
}

/** Set of path-segment code units matched by a single-character token (the same semantics as `classMatchesChar`). */
function tokenCharIntervals(tok: Exclude<SegToken, { kind: "star" }>): CodeUnitInterval[] {
	if (tok.kind === "any") return SEGMENT_CHAR_DOMAIN.map(([lo, hi]): CodeUnitInterval => [lo, hi]);
	if (tok.kind === "lit") {
		const code = tok.ch.charCodeAt(0);
		return intersectCodeUnitIntervals([[code, code]], SEGMENT_CHAR_DOMAIN);
	}
	const explicit = classExplicitIntervals(tok);
	return tok.negated
		? subtractCodeUnitIntervals(SEGMENT_CHAR_DOMAIN, explicit)
		: intersectCodeUnitIntervals(SEGMENT_CHAR_DOMAIN, explicit);
}

function singleCharTokensOverlap(a: Exclude<SegToken, { kind: "star" }>, b: Exclude<SegToken, { kind: "star" }>): boolean {
	return intersectCodeUnitIntervals(tokenCharIntervals(a), tokenCharIntervals(b)).length > 0;
}

function segmentPatternsIntersect(segA: string, segB: string): boolean {
	const tokA = tokenizeSegment(segA);
	const tokB = tokenizeSegment(segB);
	const m = tokA.length;
	const n = tokB.length;
	const dp: boolean[][] = Array.from({ length: m + 1 }, () => Array<boolean>(n + 1).fill(false));
	dp[m]![n] = true;
	for (let i = m; i >= 0; i -= 1) {
		for (let j = n; j >= 0; j -= 1) {
			if (i === m && j === n) continue;
			const a = i < m ? tokA[i] : undefined;
			const b = j < n ? tokB[j] : undefined;
			if (a?.kind === "star") {
				dp[i]![j] = dp[i + 1]![j]! || (j < n && dp[i]![j + 1]!);
			} else if (b?.kind === "star") {
				dp[i]![j] = dp[i]![j + 1]! || (i < m && dp[i + 1]![j]!);
			} else if (a && b) {
				dp[i]![j] = singleCharTokensOverlap(a, b) && dp[i + 1]![j + 1]!;
			}
		}
	}
	return dp[0]![0]!;
}

function segmentMatchesPattern(seg: string, patSeg: string): boolean {
	const tokP = tokenizeSegment(patSeg);
	const m = seg.length;
	const n = tokP.length;
	const dp: boolean[][] = Array.from({ length: m + 1 }, () => Array<boolean>(n + 1).fill(false));
	dp[m]![n] = true;
	for (let i = m; i >= 0; i -= 1) {
		for (let j = n - 1; j >= 0; j -= 1) {
			const tok = tokP[j]!;
			if (tok.kind === "star") {
				dp[i]![j] = dp[i]![j + 1]! || (i < m && dp[i + 1]![j]!);
			} else if (i < m) {
				const ch = seg[i]!;
				const ok = tok.kind === "any" || (tok.kind === "lit" ? tok.ch === ch : classMatchesChar(tok, ch));
				dp[i]![j] = ok && dp[i + 1]![j + 1]!;
			}
		}
	}
	return dp[0]![0]!;
}

function segListsIntersect(segsA: readonly string[], segsB: readonly string[]): boolean {
	const m = segsA.length;
	const n = segsB.length;
	const dp: boolean[][] = Array.from({ length: m + 1 }, () => Array<boolean>(n + 1).fill(false));
	dp[m]![n] = true;
	for (let i = m; i >= 0; i -= 1) {
		for (let j = n; j >= 0; j -= 1) {
			if (i === m && j === n) continue;
			const a = i < m ? segsA[i] : undefined;
			const b = j < n ? segsB[j] : undefined;
			if (a === "**") {
				dp[i]![j] = dp[i + 1]![j]! || (j < n && dp[i]![j + 1]!);
			} else if (b === "**") {
				dp[i]![j] = dp[i]![j + 1]! || (i < m && dp[i + 1]![j]!);
			} else if (a !== undefined && b !== undefined) {
				dp[i]![j] = segmentPatternsIntersect(a, b) && dp[i + 1]![j + 1]!;
			}
		}
	}
	return dp[0]![0]!;
}

/** Whether a concrete repo-relative file path matches one `writeScope` entry (string, `{ file }`, `{ dir }`, `{ path, symbols? }`, or glob). */
export function matchesScopePattern(filePathRaw: string, patternRaw: WriteScopeEntry): boolean {
	const file = normalizeLiteralPath(filePathRaw);
	const parsed = parseWriteScopeEntry(patternRaw);
	if (!file || !parsed) return false;
	const pat = parsed.path;
	if (parsed.kind === "file") {
		return file === pat;
	}
	if (parsed.kind === "dir") {
		return file === pat || file.startsWith(`${pat}/`);
	}
	if (parsed.kind === "auto") {
		return file === pat || file.startsWith(`${pat}/`);
	}
	const fileSegs = file.split("/");
	const patSegs = pat.split("/");
	const m = fileSegs.length;
	const n = patSegs.length;
	const dp: boolean[][] = Array.from({ length: m + 1 }, () => Array<boolean>(n + 1).fill(false));
	dp[m]![n] = true;
	for (let i = m; i >= 0; i -= 1) {
		for (let j = n - 1; j >= 0; j -= 1) {
			const p = patSegs[j]!;
			if (p === "**") {
				dp[i]![j] = dp[i]![j + 1]! || (i < m && dp[i + 1]![j]!);
			} else if (i < m) {
				dp[i]![j] = segmentMatchesPattern(fileSegs[i]!, p) && dp[i + 1]![j + 1]!;
			}
		}
	}
	return dp[0]![0]!;
}

/** Whether a concrete repo-relative file path is covered by at least one entry in `writeScope` (or sits under `.pi/ordon/tmp/`). */
export function matchesWriteScope(filePathRaw: string, writeScope: readonly WriteScopeEntry[]): boolean {
	const file = normalizeLiteralPath(filePathRaw);
	if (!file) return false;
	if (ORDON_TMP_PATH_RE.test(file)) return true;
	return writeScope.some((pattern) => matchesScopePattern(file, pattern));
}

/** Return the subset of repo-relative touched files that fall outside `writeScope` (always exempting `.pi/ordon/tmp/**`). */
export function findOutOfScopePaths(touchedFiles: readonly string[], writeScope: readonly WriteScopeEntry[]): string[] {
	if (writeScope.length === 0 || touchedFiles.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of touchedFiles) {
		const norm = normalizeLiteralPath(raw);
		if (!norm || seen.has(norm)) continue;
		if (!matchesWriteScope(norm, writeScope)) {
			seen.add(norm);
			out.push(norm);
		}
	}
	return out;
}

/** Whether two `writeScope` entries (explicit `file`/`dir`, concrete paths, or glob patterns) can match a common file. */
export function scopePatternsOverlap(aRaw: WriteScopeEntry, bRaw: WriteScopeEntry): boolean {
	const aParsed = parseWriteScopeEntry(aRaw);
	const bParsed = parseWriteScopeEntry(bRaw);
	if (!aParsed || !bParsed) return false;
	const a = aParsed.path;
	const b = bParsed.path;
	const aGlob = aParsed.kind === "glob";
	const bGlob = bParsed.kind === "glob";
	if (!aGlob && !bGlob) {
		if (a === b) return true;
		if (a.startsWith(`${b}/`) && bParsed.kind !== "file") return true;
		if (b.startsWith(`${a}/`) && aParsed.kind !== "file") return true;
		return false;
	}
	const aSegs = a.split("/");
	const bSegs = b.split("/");
	// Auto entries (bare strings) match both the exact path and any descendant in matchesScopePattern,
	// so they must always contribute their file and directory (`/**`) variants here as well.
	const aExpandsDir = aParsed.kind === "dir" || aParsed.kind === "auto";
	const bExpandsDir = bParsed.kind === "dir" || bParsed.kind === "auto";
	const aVariants: string[][] = aExpandsDir ? [aSegs, [...aSegs, "**"]] : [aSegs];
	const bVariants: string[][] = bExpandsDir ? [bSegs, [...bSegs, "**"]] : [bSegs];
	for (const va of aVariants) {
		for (const vb of bVariants) {
			if (segListsIntersect(va, vb)) return true;
		}
	}
	return false;
}

function symbolTailMatches(a: string, b: string): boolean {
	if (a === b) return true;
	const aParts = a.split(/\.|::|#/).filter(Boolean);
	const bParts = b.split(/\.|::|#/).filter(Boolean);
	if (aParts.length === 0 || bParts.length === 0) return false;
	const minLen = Math.min(aParts.length, bParts.length);
	for (let i = 1; i <= minLen; i += 1) {
		if (aParts[aParts.length - i] !== bParts[bParts.length - i]) return false;
	}
	return true;
}

/** Return overlapping symbols between two symbol lists (matching exact names and qualified class/module method suffixes). */
export function findSymbolIntersections(aSymbols: readonly string[], bSymbols: readonly string[]): string[] {
	if (aSymbols.length === 0 || bSymbols.length === 0) return [];
	const shared: string[] = [];
	const seen = new Set<string>();
	for (const a of aSymbols) {
		for (const b of bSymbols) {
			if (symbolTailMatches(a, b)) {
				const label = a.length <= b.length ? a : b;
				if (!seen.has(label)) {
					seen.add(label);
					shared.push(label);
				}
			}
		}
	}
	return shared;
}

function isDirectoryParsedScope(parsed: ParsedWriteScope): boolean {
	return parsed.kind === "dir" || (parsed.kind === "auto" && isDirectoryLikePattern(parsed.raw, parsed.path));
}

/** Detect overlaps between an incoming write task's explicit `writeScope` and all active/unmerged write scopes + real touched files across the repository. */
export function findWriteScopeOverlaps(
	incomingWriteScope: readonly WriteScopeEntry[] | undefined,
	activeScopes: Iterable<ActiveWriteScope>,
	incomingTarget: string,
	options?: { excludeTaskId?: string },
): WriteScopeOverlap[] {
	const incoming = normalizeWriteScopeList(incomingWriteScope);
	if (incoming.length === 0) return [];
	const overlaps: WriteScopeOverlap[] = [];
	for (const scope of activeScopes) {
		if (options?.excludeTaskId && scope.taskId === options.excludeTaskId) continue;
		// Same member's active/queued tasks execute serially; still warn when they have an unmerged `pending_review` worktree that hasn't landed yet.
		if (scope.target === incomingTarget && !scope.unmergedWorktree) continue;
		const hits: WriteScopeOverlapHit[] = [];
		const seenHit = new Set<string>();
		const declared = normalizeWriteScopeList(scope.writeScope);
		const touched = (scope.touchedFiles ?? [])
			.filter((p): p is string => typeof p === "string")
			.map(normalizeScopePath)
			.filter((p) => Boolean(p) && !ORDON_TMP_PATH_RE.test(p));
		for (const candidate of incoming) {
			const candParsed = parseWriteScopeEntry(candidate);
			if (!candParsed) continue;
			const candIsDir = isDirectoryParsedScope(candParsed);
			for (const other of declared) {
				const otherParsed = parseWriteScopeEntry(other);
				if (!otherParsed) continue;
				if (scopePatternsOverlap(candidate, other)) {
					const key = `w\0${candParsed.path}\0${otherParsed.path}`;
					if (!seenHit.has(key)) {
						seenHit.add(key);
						const bothHaveSymbols = candParsed.symbols.length > 0 && otherParsed.symbols.length > 0;
						const sharedSymbols = bothHaveSymbols
							? findSymbolIntersections(candParsed.symbols, otherParsed.symbols)
							: [];
						const bothDirectories = candIsDir && isDirectoryParsedScope(otherParsed);
						const relation: WriteScopeOverlapHit["relation"] =
							bothHaveSymbols && sharedSymbols.length === 0
								? "disjoint_symbols"
								: bothDirectories
									? "directory_overlap"
									: "conflict";
						hits.push({
							incomingPattern: candParsed.path,
							otherPath: otherParsed.path,
							source: "writeScope",
							relation,
							...(candParsed.symbols.length > 0 ? { incomingSymbols: candParsed.symbols } : {}),
							...(otherParsed.symbols.length > 0 ? { otherSymbols: otherParsed.symbols } : {}),
							...(sharedSymbols.length > 0 ? { sharedSymbols } : {}),
						});
					}
				}
			}
			for (const file of touched) {
				if (scopePatternsOverlap(candidate, { file })) {
					const key = `t\0${candParsed.path}\0${file}`;
					if (!seenHit.has(key)) {
						seenHit.add(key);
						hits.push({
							incomingPattern: candParsed.path,
							otherPath: file,
							source: "touched",
							// A broad directory scope hitting sibling touched files is a soft directory overlap; an exact
							// file/glob match against a touched file remains a hard conflict.
							relation: candIsDir ? "directory_overlap" : "conflict",
							...(candParsed.symbols.length > 0 ? { incomingSymbols: candParsed.symbols } : {}),
						});
					}
				}
			}
		}
		if (hits.length > 0) {
			const severity: WriteScopeOverlap["severity"] = hits.some((h) => h.relation === "conflict")
				? "conflict"
				: hits.every((h) => h.relation === "disjoint_symbols")
					? "disjoint_symbols"
					: "directory_overlap";
			overlaps.push({
				taskId: scope.taskId,
				target: scope.target,
				codename: scope.codename,
				...(scope.department ? { department: scope.department } : {}),
				state: scope.state,
				...(scope.unmergedWorktree ? { unmergedWorktree: true } : {}),
				severity,
				hits,
			});
		}
	}
	return overlaps;
}

/** Detect whether the entry paths of a newly dispatched write task overlap files or directories of another member's in-flight write task. */
export function findFileOverlaps(
	incomingFiles: readonly string[] | undefined,
	activeScopes: Iterable<ActiveFileScope>,
	incomingTarget: string,
): FileOverlap[] {
	const incoming = [...new Set((incomingFiles ?? []).map(normalizeScopePath).filter(Boolean))];
	if (incoming.length === 0) return [];
	const overlaps: FileOverlap[] = [];
	for (const scope of activeScopes) {
		if (scope.target === incomingTarget) continue;
		const active = [...new Set(scope.files.map(normalizeScopePath).filter(Boolean))];
		if (active.length === 0) continue;
		const hits: string[] = [];
		for (const candidate of incoming) {
			if (active.some((other) => scopePatternsOverlap(candidate, other))) hits.push(candidate);
		}
		if (hits.length > 0) {
			overlaps.push({
				taskId: scope.taskId,
				target: scope.target,
				codename: scope.codename,
				paths: hits,
			});
		}
	}
	return overlaps;
}

/**
 * Boundary item normalization: accepts the legacy single string and guards hand-edited persisted values (`boundaries: {}` /
 * `[1]` have both been seen — a plain `.map`/`.trim` would throw right at ledger reading and turn the whole update_task
 * into an error).
 */
function normalizeBoundaries(raw: unknown): string[] {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed ? [trimmed] : [];
	}
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

/** Field-line start (such as `- files:` or `- writeScope:`). */
const BRIEF_FIELD_HEAD_SOURCE = "- (files|writeScope|context|boundaries|verify):";
const BRIEF_FIELD_HEAD_RE = new RegExp(`^${BRIEF_FIELD_HEAD_SOURCE}`);

/** Legacy section markers, with the same bracket whitespace tolerance as `BRIEF_TAIL_START_RE`. */
const BRIEF_LEGACY_SECTION_SOURCE = String.raw`\[\s*(?:派活契约|Task brief)\]|<ordon-map>`;
const BRIEF_LEGACY_SECTION_HEAD_RE = new RegExp(`^(?:${BRIEF_LEGACY_SECTION_SOURCE})`);

/**
 * Contract-section start markers: new-format field lines and old-format section markers (the Chinese contract marker /
 * `[Task brief]` / `<ordon-map>`). A leading newline is required, so line 0 always counts as body — the goal always
 * keeps at least one line; otherwise `update_task` would eat the whole body as contract.
 * Exported because the fact summary (`facts.ts` normalizeGoal) must cut the goal at exactly the same marker; a copied
 * literal would drift as soon as this format changes.
 */
export const BRIEF_TAIL_START_RE = new RegExp(`\\n(?:${BRIEF_FIELD_HEAD_SOURCE}|${BRIEF_LEGACY_SECTION_SOURCE})`);

/**
 * Lines that would start a new contract field (or legacy section) if left unescaped inside a multi-line field value.
 * Escaping only such continuation lines keeps the normal formatted body byte-for-byte unchanged.
 */
function isBriefMarkerLine(line: string): boolean {
	return BRIEF_FIELD_HEAD_RE.test(line) || BRIEF_LEGACY_SECTION_HEAD_RE.test(line);
}

/**
 * Escape continuation lines that `parseTaskBrief` would otherwise misread as a new field/section marker. Lines that
 * already start with backslash(es) before the marker are escaped again so the original content survives round-trip;
 * ordinary backslash-leading prose is left byte-for-byte untouched.
 */
function escapeBriefContinuationLines(value: string): string {
	const lines = value.split("\n");
	return lines
		.map((line, index) => {
			if (index === 0) return line;
			let start = 0;
			while (line[start] === "\\") start += 1;
			return isBriefMarkerLine(line.slice(start)) ? `\\${line}` : line;
		})
		.join("\n");
}

/** Inverse of `escapeBriefContinuationLines`: only marker-shaped lines carrying our leading escape(s) are decoded. */
function isEscapedBriefContinuation(line: string): boolean {
	if (!line.startsWith("\\")) return false;
	let start = 0;
	while (line[start] === "\\") start += 1;
	return isBriefMarkerLine(line.slice(start));
}

/** Inverse of `escapeBriefContinuationLines` for goal bodies: decode marker-shaped continuation lines only. */
function decodeBriefContinuationLines(value: string): string {
	return value
		.split("\n")
		.map((line, index) => (index > 0 && isEscapedBriefContinuation(line) ? line.slice(1) : line))
		.join("\n");
}

/**
 * Assemble `goal` plus non-empty optional contract fields into a compact ticket body (no `<ordon-map>` symbol table
 * appended anymore). Goal continuation lines that look like contract fields are escaped so parsing never truncates the
 * goal; with no effective optional field only that escaping is applied, keeping ordinary goals byte-for-byte unchanged.
 */
export function formatTaskBrief(goal: string, brief: TaskBrief | undefined, _root?: string): string {
	const formattedGoal = escapeBriefContinuationLines(goal);
	if (!brief) return formattedGoal;
	const files = (brief.files ?? []).map((f) => f.trim()).filter(Boolean);
	const writeScope = normalizeWriteScopeList(brief.writeScope);
	const context = brief.context?.trim();
	const boundaries = normalizeBoundaries(brief.boundaries);
	const verify = brief.verify?.trim();

	const meta: string[] = [];
	if (files.length > 0) meta.push(`- files: ${escapeBriefContinuationLines(files.join(", "))}`);
	if (writeScope.length > 0)
		meta.push(`- writeScope: ${escapeBriefContinuationLines(writeScope.map(formatWriteScopeEntry).join(", "))}`);
	if (context) meta.push(`- context: ${escapeBriefContinuationLines(context)}`);
	if (boundaries.length > 0) meta.push(`- boundaries: ${escapeBriefContinuationLines(boundaries.join(" | "))}`);
	if (verify) meta.push(`- verify: ${escapeBriefContinuationLines(verify)}`);
	if (meta.length === 0) return formattedGoal;

	return `${formattedGoal.trimEnd()}\n${meta.join("\n")}`;
}

/**
 * Rework-section marker: the injection block (`inject.ts`), `getTaskText` details (`runtime-tasks.ts`) and member-on-disk
 * reads (`rack/member-tasks.ts`) all share this literal, so changing one changes all three.
 */
export const REWORK_SECTION_MARKER = "LATEST REWORK";

/**
 * Split the ticket body once: `goal` plus the contract section from the marker line to the end.
 *
 * It only locates the cut; field merging is `parseTaskBrief`'s job — field values may span lines.
 */
function splitBriefTail(taskText: string): { goal: string; tail: string } {
	const decodeGoal = (value: string): string => decodeBriefContinuationLines(value).trim();
	const match = BRIEF_TAIL_START_RE.exec(taskText);
	if (!match) return { goal: decodeGoal(taskText), tail: "" };
	const head = taskText.slice(0, match.index);
	return { goal: head.trim() ? decodeGoal(head) : taskText.trim(), tail: taskText.slice(match.index + 1) };
}

/** One-way renderer from structured `(goal, contract)` to display text for prompts, `[TASKS]`, and reports. */
export function renderTaskDisplayText(goal: string, contract?: TaskContract): string {
	return formatTaskBrief(goal, contract);
}

/**
 * Resolve the pure task goal from structured persistence (`goal` / `brief.goal`), falling back to legacy
 * `splitBriefTail(text)` ONLY for pre-migration records that lack structured fields.
 */
export function resolveTaskGoal(record: { goal?: unknown; brief?: unknown; text?: unknown } | undefined): string {
	if (!record) return "";
	if (typeof record.goal === "string" && record.goal.trim()) return record.goal.trim();
	const brief = record.brief && typeof record.brief === "object" && !Array.isArray(record.brief)
		? (record.brief as { goal?: unknown })
		: undefined;
	if (typeof brief?.goal === "string" && brief.goal.trim()) return brief.goal.trim();
	return typeof record.text === "string" ? extractTaskGoal(record.text) : "";
}

/**
 * Resolve the structured task contract (`files`/`writeScope`/`context`/`boundaries`/`verify`) from persisted JSON
 * (`contract` / `brief`), falling back to legacy `parseTaskBrief(text)` ONLY when neither structured attribute exists.
 */
export function resolveTaskContract(record: { contract?: unknown; brief?: unknown; text?: unknown } | undefined): TaskContract {
	if (!record) return {};
	if (record.contract !== undefined) return toTaskContract(record.contract) ?? {};
	if (record.brief !== undefined) return toTaskContract(record.brief) ?? {};
	return typeof record.text === "string" ? (toTaskContract(parseTaskBrief(record.text).brief) ?? {}) : {};
}

/** Extract the pure `goal` section from legacy concatenated ticket text (prefer `resolveTaskGoal` on task records). */
export function extractTaskGoal(taskText: string): string {
	return splitBriefTail(taskText).goal;
}

/** Auto-derive a ≤20-character title for a ticket without an explicit `title` (an explicit `title` wins, its overflow already carries an ellipsis). */
export function deriveTaskTitle(title: string | undefined, taskText: string): string {
	const explicit = normalizeTaskTitle(title);
	if (explicit) return explicit;
	const firstLine = extractTaskGoal(taskText)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean) ?? "";
	const clean = firstLine.replace(/\s+/g, " ").trim();
	const chars = [...clean];
	if (chars.length <= TASK_TITLE_MAX_CHARS) return clean;
	return `${chars.slice(0, TASK_TITLE_MAX_CHARS - 1).join("")}…`;
}

/**
 * Display title for UI lists/details:
 * - when the ticket has an explicit `title` (≤20 characters), show it directly;
 * - when no `title` was passed (e.g. legacy tickets), keep the whole first line of `goal` and let the TUI truncate it
 *   dynamically to the actual column width, avoiding a hard 20-character cut that leaves padding on wide screens.
 */
export function taskDisplayTitle(title: string | undefined, taskText: string): string {
	const explicit = normalizeTaskTitle(title);
	if (explicit) return explicit;
	const firstLine = extractTaskGoal(taskText)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean) ?? "";
	return firstLine.replace(/\s+/g, " ").trim();
}

export interface TaskPatchInput {
	title?: string;
	goal?: string;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	context?: string;
	boundaries?: readonly string[] | string;
	verify?: string;
}

/** Split an assembled ticket body back into `goal` and optional contract fields, for `update_task`'s partial-override merge. */
export function parseTaskBrief(taskText: string): { goal: string; brief: Omit<TaskBrief, "isolate" | "readOnly" | "title" | "parentTaskId"> } {
	const { goal, tail } = splitBriefTail(taskText);
	if (!tail) return { goal, brief: {} };
	const brief: Omit<TaskBrief, "isolate" | "title" | "parentTaskId"> = {};
	// Field values may span lines (context/verify carry newlines themselves, and legacy ledgers may be hand-wrapped): lines
	// after a field line and before the next field line all continue that field. Continuation lines may contain anything —
	// blank lines, indentation, bodies starting with `[`/`<` — kept verbatim, only stripping trailing `\r`; otherwise an
	// update_task that only changes the goal would silently drop these lines.
	let field: "files" | "writeScope" | "context" | "boundaries" | "verify" | undefined;
	let lines: string[] = [];
	const flush = (): void => {
		if (field && lines.length > 0) {
			if (field === "context" || field === "verify") {
				const value = lines.join("\n").trimEnd();
				if (value) brief[field] = value;
			} else if (field === "writeScope") {
				const rawItems = lines.flatMap((line) => splitListLine("writeScope", line));
				const normalized = normalizeWriteScopeList(rawItems);
				if (normalized.length > 0) brief.writeScope = normalized;
			} else {
				const items = lines.flatMap((line) => splitListLine(field as "files" | "boundaries", line));
				if (items.length > 0) brief[field] = items;
			}
		}
		lines = [];
	};
	for (const raw of tail.split("\n")) {
		const line = raw.replace(/\r$/, "");
		// Decode an escaped continuation line before marker matching so field-shaped content stays inside its field.
		if (field && isEscapedBriefContinuation(line)) {
			lines.push(line.slice(1));
			continue;
		}
		const head = BRIEF_FIELD_HEAD_RE.exec(line);
		if (head) {
			flush();
			field = head[1] as typeof field;
			// Eat only that one space after `- label:` (the one `formatTaskBrief` joins); further indentation belongs to the content.
			lines.push(line.slice(head[0].length).replace(/^ /, ""));
			continue;
		}
		if (BRIEF_LEGACY_SECTION_HEAD_RE.test(line)) {
			// Legacy section marker: it continues no field, and the following old-style Chinese field names are out of parsing
			// scope too (legacy-ledger compatibility only needs to not damage the body).
			flush();
			field = undefined;
			continue;
		}
		if (field) lines.push(line);
	}
	flush();
	return { goal, brief };
}

/**
 * Split list fields into items. The separator rule is best-effort: it must split the multiple items `formatTaskBrief`
 * joined, while keeping single items containing separators as intact as possible —
 * - `files` splits only on "comma + whitespace", so `src/a,b.ts` stays intact (cost: a hand-written `a,b` is not split);
 * - `boundaries` splits on the pipe, so a `|` inside an item (e.g. `grep a | b`) is split — a known ambiguity with no
 *   lossless round trip.
 */
function splitListLine(field: "files" | "writeScope" | "boundaries", line: string): string[] {
	if (field === "writeScope") {
		const out: string[] = [];
		let bracketDepth = 0;
		let start = 0;
		for (let i = 0; i < line.length; i += 1) {
			const ch = line[i]!;
			if (ch === "[") bracketDepth += 1;
			else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
			else if (ch === "," && bracketDepth === 0 && i + 1 < line.length && /\s/.test(line[i + 1]!)) {
				const part = line.slice(start, i).trim();
				if (part) out.push(part);
				start = i + 1;
			}
		}
		const tail = line.slice(start).trim();
		if (tail) out.push(tail);
		return out;
	}
	return line
		.split(field === "boundaries" ? "|" : /,\s+/)
		.map((item) => item.trim())
		.filter(Boolean);
}

/**
 * Normalize an unknown contract object into structured `TaskContract` (excluding `goal`).
 * Returns `undefined` when no contract fields are present.
 */
export function toTaskContract(rawContract: unknown): TaskContract | undefined {
	if (!rawContract || typeof rawContract !== "object" || Array.isArray(rawContract)) return undefined;
	const raw = rawContract as Record<string, unknown>;
	const files = Array.isArray(raw.files)
		? raw.files.filter((f): f is string => typeof f === "string").map((f) => f.trim()).filter(Boolean)
		: [];
	const writeScope = Array.isArray(raw.writeScope) ? normalizeWriteScopeList(raw.writeScope) : [];
	const context = typeof raw.context === "string" ? raw.context.trim() : "";
	const boundaries = normalizeBoundaries(raw.boundaries);
	const verify = typeof raw.verify === "string" ? raw.verify.trim() : "";
	const contract: TaskContract = {
		...(files.length > 0 ? { files } : {}),
		...(writeScope.length > 0 ? { writeScope } : {}),
		...(context ? { context } : {}),
		...(boundaries.length > 0 ? { boundaries } : {}),
		...(verify ? { verify } : {}),
	};
	return Object.keys(contract).length > 0 ? contract : undefined;
}

/**
 * Normalize a contract "possibly from persisted JSON" into a structured contract (drop isolate, empty items and leading/
 * trailing whitespace).
 *
 * The input is treated as **unknown**: this is also the ledger read boundary, where a hand-edited `tasks.json` can contain
 * anything (`boundaries: {}`, `files: [1]`, `goal: 42`), and one throwing field would fail the entire read/update.
 */
export function toStoredBrief(brief: unknown): StoredBrief | undefined {
	if (!brief || typeof brief !== "object" || Array.isArray(brief)) return undefined;
	const raw = brief as Record<string, unknown>;
	const goal = typeof raw.goal === "string" ? raw.goal.trim() : "";
	const contract = toTaskContract(raw) ?? {};
	const stored: StoredBrief = {
		...(goal ? { goal } : {}),
		...contract,
	};
	return Object.keys(stored).length > 0 ? stored : undefined;
}

/**
 * Build the on-disk contract at project creation: **including goal**, so even a ticket with no optional item still carries
 * a structured snapshot (otherwise newlines/field-shaped lines in the goal could only be reverse-parsed from the body and
 * would be truncated by local updates).
 */
export function makeStoredBrief(goal: string, brief: unknown): StoredBrief {
	const contract = toTaskContract(brief) ?? {};
	const trimmed = goal.trim();
	return { ...contract, ...(trimmed ? { goal: trimmed } : {}) };
}

/** Merge `update_task`'s partial fields into an existing ticket, preferring structured `(storedGoal, stored)` without reverse-parsing `currentText`. */
export function mergeTaskBrief(
	currentText: string,
	patch: TaskPatchInput,
	/** Structured contract (`rec.contract ?? rec.brief`) from the ledger; `currentText` is only parsed when no structured state exists. */
	stored?: unknown,
	/** Standalone persisted `rec.goal` from the ledger (wins over legacy text parsing). */
	storedGoal?: string,
): { goal: string; contract?: TaskContract; text: string; files: string[]; writeScope: WriteScopeEntry[]; brief: StoredBrief } {
	const normalizedStored = toStoredBrief(stored);
	const cleanStoredGoal = typeof storedGoal === "string" && storedGoal.trim() ? storedGoal.trim() : undefined;
	const hasStructuredState = normalizedStored !== undefined || cleanStoredGoal !== undefined || (stored !== undefined && stored !== null);
	// Only fall back to legacy Markdown tail reverse-parsing when the record carries neither `goal` nor structured contract/brief.
	const legacyParsed = hasStructuredState ? undefined : parseTaskBrief(currentText);
	const base: StoredBrief = normalizedStored ?? toStoredBrief(legacyParsed?.brief) ?? {};
	const nextGoal =
		patch.goal !== undefined
			? patch.goal.trim()
			: (cleanStoredGoal ?? base.goal ?? (legacyParsed ? legacyParsed.goal : currentText.trim()));
	const nextFiles =
		patch.files !== undefined
			? patch.files.map((f) => f.trim()).filter(Boolean)
			: (base.files ?? []);
	const nextWriteScope =
		patch.writeScope !== undefined
			? normalizeWriteScopeList(patch.writeScope)
			: normalizeWriteScopeList(base.writeScope);
	const nextContext =
		patch.context !== undefined
			? patch.context.trim() || undefined
			: base.context;
	const nextBoundaries =
		patch.boundaries !== undefined
			? normalizeBoundaries(patch.boundaries)
			: normalizeBoundaries(base.boundaries);
	const nextVerify =
		patch.verify !== undefined
			? patch.verify.trim() || undefined
			: base.verify;

	const contract = toTaskContract({
		files: nextFiles,
		writeScope: nextWriteScope,
		context: nextContext,
		boundaries: nextBoundaries,
		verify: nextVerify,
	});
	const brief = makeStoredBrief(nextGoal, contract);
	const text = renderTaskDisplayText(nextGoal, contract);
	return { goal: nextGoal, ...(contract ? { contract } : {}), text, files: nextFiles, writeScope: nextWriteScope, brief };
}
