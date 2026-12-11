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

/** Structured contract at dispatch time: all fields optional and blank by default, cutting cross-field repetition and context bloat. */
export interface TaskBrief {
	/** Short title of ≤20 characters (used by task trees, waiting trees, stats and member/superior summaries). */
	title?: string;
	/** Superior task's taskId (defaults to hanging under the dispatcher's currently active task; pass explicitly for parallel tickets). */
	parentTaskId?: string;
	/** Entry files, file:line or worktree paths. */
	files?: string[];
	/** Only prerequisite facts the recipient does not already know. */
	context?: string;
	/** Off-limits ranges and boundary conditions that must hold (short item list; also accepts the legacy single string). */
	boundaries?: readonly string[] | string;
	/** Acceptance commands or criteria. */
	verify?: string;
	/** When true, a write task is force-assigned an isolated git worktree so interleaved dispatch does not wait for the main-dir writer. */
	isolate?: boolean;
	/** When true, declare a read-only analysis task: skip worktree isolation and the main write lock, and apply the read-only guard at runtime (only `.pi/steward/tmp/` may be written). Mutually exclusive with `isolate: true`. */
	readOnly?: boolean;
}

/**
 * Structured contract as persisted (`TaskBrief` minus the dispatch-time `isolate`/`readOnly` semantics): a new ticket keeps
 * both copies in the ledger — the compact display body `text` plus these structured fields.
 *
 * Why store it separately: the body is a flat human-facing format rehydrated from separators (`, `/` | `) and leading
 * field names, which is inherently lossy — `src/part, draft.ts` would be read as two files, and a line like
 * `- verify: literal example` in context would be taken as a new field. Local updates (`update_task`) merge from the
 * structured fields and `formatTaskBrief` joins them once for display, so nothing is ever lost; only legacy ledgers
 * (without these fields) fall back to parsing the body.
 */
export interface StoredBrief extends Omit<TaskBrief, "isolate" | "readOnly" | "title" | "parentTaskId"> {
	/**
	 * The verbatim goal at project creation. It must be stored separately: a goal may carry its own newlines, even lines
	 * shaped like `- verify:` fields, and `parseTaskBrief` splitting by body alone cannot tell them apart from the contract
	 * section, so a local update would silently truncate the goal.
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

/**
 * Normalize paths for conflict-intersection checks:
 * - unify forward slashes;
 * - strip trailing `#L10-L20` or `:120` / `:120-150` / `:120:4` line locators (keeping Windows drive prefixes `C:/`);
 * - remove leading `./` and a trailing `/`.
 */
export function normalizeScopePath(raw: string): string {
	return raw
		.trim()
		.replace(/\\/g, "/")
		.replace(/#L\d+(?:-L?\d+)?$/i, "")
		.replace(/(?<=[^:]):(?!\/)\d+(?:[-:]\d+)*$/, "")
		.replace(/^\.\/+/, "")
		.replace(/\/+$/, "");
}

function pathsOverlap(a: string, b: string): boolean {
	if (!a || !b) return false;
	if (a === b) return true;
	return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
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
			if (active.some((other) => pathsOverlap(candidate, other))) hits.push(candidate);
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

/**
 * Assemble `goal` plus non-empty optional contract fields into a compact ticket body (no `<steward-map>` symbol table
 * appended anymore). With no effective optional field it returns `goal` verbatim, keeping the first/last bytes
 * compatible with existing behavior.
 */
export function formatTaskBrief(goal: string, brief: TaskBrief | undefined, _root?: string): string {
	if (!brief) return goal;
	const files = (brief.files ?? []).map((f) => f.trim()).filter(Boolean);
	const context = brief.context?.trim();
	const boundaries = normalizeBoundaries(brief.boundaries);
	const verify = brief.verify?.trim();

	const meta: string[] = [];
	if (files.length > 0) meta.push(`- files: ${files.join(", ")}`);
	if (context) meta.push(`- context: ${context}`);
	if (boundaries.length > 0) meta.push(`- boundaries: ${boundaries.join(" | ")}`);
	if (verify) meta.push(`- verify: ${verify}`);
	if (meta.length === 0) return goal;

	return `${goal.trimEnd()}\n${meta.join("\n")}`;
}

/**
 * Contract-section start markers: new-format field lines and old-format section markers (the Chinese contract marker /
 * `[Task brief]` / `<steward-map>`). A leading newline is required, so line 0 always counts as body — the goal always
 * keeps at least one line; otherwise `update_task` would eat the whole body as contract.
 * Exported because the fact summary (`facts.ts` normalizeGoal) must cut the goal at exactly the same marker; a copied
 * literal would drift as soon as this format changes.
 */
export const BRIEF_TAIL_START_RE = /\n(?:- (?:files|context|boundaries|verify):|\[\s*(?:派活契约|Task brief)\]|<steward-map>)/;

/**
 * Rework-section marker: the injection block (`inject.ts`), `getTaskText` details (`runtime-tasks.ts`) and member-on-disk
 * reads (`rack/member-tasks.ts`) all share this literal, so changing one changes all three.
 */
export const REWORK_SECTION_MARKER = "LATEST REWORK";

/** Field-line start (such as `- files:`). */
const BRIEF_FIELD_HEAD_RE = /^- (files|context|boundaries|verify):/;

/**
 * Split the ticket body once: `goal` plus the contract section from the marker line to the end.
 *
 * It only locates the cut; field merging is `parseTaskBrief`'s job — field values may span lines.
 */
function splitBriefTail(taskText: string): { goal: string; tail: string } {
	const match = BRIEF_TAIL_START_RE.exec(taskText);
	if (!match) return { goal: taskText.trim(), tail: "" };
	const head = taskText.slice(0, match.index).trim();
	return { goal: head || taskText.trim(), tail: taskText.slice(match.index + 1) };
}

/** Extract the pure `goal` section from the ticket body (stripping trailing contract fields and legacy contract blocks), for one-line list summaries. */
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
	let field: "files" | "context" | "boundaries" | "verify" | undefined;
	let lines: string[] = [];
	const flush = (): void => {
		if (field && lines.length > 0) {
			if (field === "context" || field === "verify") {
				const value = lines.join("\n").trimEnd();
				if (value) brief[field] = value;
			} else {
				const items = lines.flatMap((line) => splitListLine(field as "files" | "boundaries", line));
				if (items.length > 0) brief[field] = items;
			}
		}
		lines = [];
	};
	for (const raw of tail.split("\n")) {
		const line = raw.replace(/\r$/, "");
		const head = BRIEF_FIELD_HEAD_RE.exec(line);
		if (head) {
			flush();
			field = head[1] as typeof field;
			// Eat only that one space after `- label:` (the one `formatTaskBrief` joins); further indentation belongs to the content.
			lines.push(line.slice(head[0].length).replace(/^ /, ""));
			continue;
		}
		if (line.startsWith("[派活契约]") || line.startsWith("[Task brief]") || line.startsWith("<steward-map>")) {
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
function splitListLine(field: "files" | "boundaries", line: string): string[] {
	return line
		.split(field === "files" ? /,\s+/ : "|")
		.map((item) => item.trim())
		.filter(Boolean);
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
	const files = Array.isArray(raw.files)
		? raw.files.filter((f): f is string => typeof f === "string").map((f) => f.trim()).filter(Boolean)
		: [];
	const context = typeof raw.context === "string" ? raw.context.trim() : "";
	const boundaries = normalizeBoundaries(raw.boundaries);
	const verify = typeof raw.verify === "string" ? raw.verify.trim() : "";
	const stored: StoredBrief = {
		...(goal ? { goal } : {}),
		...(files.length > 0 ? { files } : {}),
		...(context ? { context } : {}),
		...(boundaries.length > 0 ? { boundaries } : {}),
		...(verify ? { verify } : {}),
	};
	return Object.keys(stored).length > 0 ? stored : undefined;
}

/**
 * Build the on-disk contract at project creation: **including goal**, so even a ticket with no optional item still carries
 * a structured snapshot (otherwise newlines/field-shaped lines in the goal could only be reverse-parsed from the body and
 * would be truncated by local updates).
 */
export function makeStoredBrief(goal: string, brief: unknown): StoredBrief {
	const { goal: _ignored, ...optional } = toStoredBrief(brief) ?? {};
	const trimmed = goal.trim();
	return { ...optional, ...(trimmed ? { goal: trimmed } : {}) };
}

/** Merge `update_task`'s partial fields into an existing ticket body, returning the newly assembled body and the latest `files` list. */
export function mergeTaskBrief(
	currentText: string,
	patch: TaskPatchInput,
	/** Structured contract from the ledger; only when absent (legacy ledger) is it parsed from the body. */
	stored?: unknown,
): { text: string; files: string[]; brief: StoredBrief } {
	const parsed = parseTaskBrief(currentText);
	// Structured fields win: `files: ['src/part, draft.ts']` would become two items when parsed from the body, and is lossless only when stored.
	const base: StoredBrief = toStoredBrief(stored) ?? toStoredBrief(parsed.brief) ?? {};
	const nextGoal = patch.goal !== undefined ? patch.goal.trim() : (base.goal ?? parsed.goal);
	const nextFiles =
		patch.files !== undefined
			? patch.files.map((f) => f.trim()).filter(Boolean)
			: (base.files ?? []);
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

	const brief = makeStoredBrief(nextGoal, {
		files: nextFiles,
		context: nextContext,
		boundaries: nextBoundaries,
		verify: nextVerify,
	});
	const text = formatTaskBrief(nextGoal, brief);
	return { text, files: nextFiles, brief };
}
