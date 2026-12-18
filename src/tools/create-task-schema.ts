import { Type, type Static } from "typebox";
import type { ContextMode } from "../rack/rack-protocol.ts";
import type {
	AcceptanceIntegrationMode,
	AcceptanceReviewMode,
	TaskAcceptanceSpec,
} from "../workflow/acceptance.ts";
import type { WriteScopeEntry } from "../workflow/brief.ts";
import type { TaskDependency, TaskDependencyCondition } from "../workflow/task-deps.ts";

/** Compact string-shorthand writeScope schema shared by create_task and update_task. */
export const writeScopeShorthandSchema = Type.Array(Type.String({ minLength: 1 }), {
	description: 'Write scope: "src/dir/", "src/a.ts#fnA,fnB", "file:.gitignore", or globs',
});

const baseOptionsProps = {
	title: Type.Optional(
		Type.String({
			description: "Short task title (<=20 chars; auto-derived from goal when omitted)",
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "Prerequisite facts not already in [BOARD] or session history",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({
			description: "Explicit parent taskId when multiple active parents exist",
		}),
	),
	independent: Type.Optional(
		Type.Boolean({
			description: "Explorer-only clean-room acceptance (forces readOnly & clean context)",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description: 'Session context policy at idle boundary ("continue"|"fresh"|"distilled")',
		}),
	),
	isolate: Type.Optional(
		Type.Boolean({
			description: "Override git worktree isolation (write tasks default to true)",
		}),
	),
	review: Type.Optional(
		Type.Union(
			[Type.Literal("required"), Type.Literal("auto"), Type.Literal("optional"), Type.Literal("none")],
			{
				description: 'Post-deliver review gate (write tasks default to "auto")',
			},
		),
	),
	reviewer: Type.Optional(
		Type.String({
			description: 'Pinned reviewer name/codename (implies review: "required")',
		}),
	),
	autoRework: Type.Optional(
		Type.Union(
			[
				Type.Literal(false),
				Type.Integer({ minimum: 0, maximum: 5 }),
			],
			{
				description: "Max auto-rework rounds (0..5) or false to escalate immediately",
			},
		),
	),
	integration: Type.Optional(
		Type.Union([Type.Literal("on-overlap"), Type.Literal("always"), Type.Literal("never")], {
			description: "Pre-merge integration check policy when base branch advances",
		}),
	),
	keepSourceOpen: Type.Optional(
		Type.Boolean({
			description: "With followUpOf: keep pending_review source task open after dispatch",
		}),
	),
};

export const memberTaskOptionsSchema = Type.Object(baseOptionsProps, {
	description: "Low-frequency overrides (title, context, isolate, review, autoRework, etc.)",
});

export const bossTaskOptionsSchema = Type.Object(
	{
		...baseOptionsProps,
		overrideManager: Type.Optional(
			Type.Boolean({
				description: "Emergency bypass of a sitting manager's direct-chain gate",
			}),
		),
	},
	{
		description: "Low-frequency overrides (title, context, isolate, review, autoRework, etc.)",
	},
);

export type BossTaskOptionsInput = Static<typeof bossTaskOptionsSchema>;
export type MemberTaskOptionsInput = Static<typeof memberTaskOptionsSchema>;

function coreTaskFieldProps(mode: "boss" | "member") {
	return {
		goal: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Core objective and change points (optional with reviewOf or independent)",
			}),
		),
		files: Type.Optional(
			Type.Array(Type.String(), {
				description: "Read-only reference pointers (paths, file:line, or worktree paths)",
			}),
		),
		writeScope: Type.Optional(writeScopeShorthandSchema),
		checks: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				maxItems: 8,
				description: "Verification shell commands for worker self-check and post-deliver gate",
			}),
		),
		reviewOf: Type.Optional(
			Type.String({
				description: "Open pending_review taskId to review (forces readOnly, auto-closes)",
			}),
		),
		followUpOf: Type.Optional(
			Type.String({
				description: 'Source taskId or "taskId#findingRef"; auto-closes readOnly source',
			}),
		),
		dependsOn: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description: 'Upstream taskIds/keys (default :merged, or ":delivered" / ":accepted")',
			}),
		),
		readOnly: Type.Optional(
			Type.Boolean({
				description: "Read-only task (auto-true for reviewOf, independent, reviewer, explorer)",
			}),
		),
		options: Type.Optional(mode === "boss" ? bossTaskOptionsSchema : memberTaskOptionsSchema),
	};
}

export const bossTaskItemSchema = Type.Object({
	key: Type.Optional(
		Type.String({
			description: "Batch-local alias referenced by sibling dependsOn entries",
		}),
	),
	target: Type.String({
		description: 'Recipient: "boss" for root task, or member name/codename',
	}),
	...coreTaskFieldProps("boss"),
});

export const memberTaskItemSchema = Type.Object({
	key: Type.Optional(
		Type.String({
			description: "Batch-local alias referenced by sibling dependsOn entries",
		}),
	),
	target: Type.String({
		description: "Direct subordinate or peer member name/codename",
	}),
	...coreTaskFieldProps("member"),
});

export const bossCreateTaskParametersSchema = Type.Object({
	target: Type.Optional(
		Type.String({
			description: '[single] Recipient: "boss" for root task, or member name/codename',
		}),
	),
	...coreTaskFieldProps("boss"),
	tasks: Type.Optional(
		Type.Array(bossTaskItemSchema, {
			minItems: 1,
			description: "[batch] Dispatch multiple tasks in one call (supports intra-batch DAG)",
		}),
	),
});

export const memberCreateTaskParametersSchema = Type.Object({
	target: Type.Optional(
		Type.String({
			description: "[single] Direct subordinate or peer member name/codename",
		}),
	),
	...coreTaskFieldProps("member"),
	tasks: Type.Optional(
		Type.Array(memberTaskItemSchema, {
			minItems: 1,
			description: "[batch] Dispatch multiple tasks in one call (supports intra-batch DAG)",
		}),
	),
});

export type BossTaskItemRaw = Static<typeof bossTaskItemSchema>;
export type MemberTaskItemRaw = Static<typeof memberTaskItemSchema>;
export type BossCreateTaskParams = Static<typeof bossCreateTaskParametersSchema>;
export type MemberCreateTaskParams = Static<typeof memberCreateTaskParametersSchema>;

const GLOB_CHARS_RE = /[*?[\]]/;
const VALID_DEP_CONDITIONS = new Set<TaskDependencyCondition>(["delivered", "accepted", "merged"]);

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
			if (GLOB_CHARS_RE.test(pathPart)) {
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
		if ((body.endsWith("/") || body.endsWith("\\")) && !GLOB_CHARS_RE.test(body)) {
			const dirPath = body.replace(/[\\/]+$/, "");
			if (!dirPath) throw new Error(`writeScope directory "${trimmed}" cannot be empty.`);
			out.push({ dir: dirPath });
			continue;
		}
		out.push(body);
	}
	return out;
}

/**
 * Parse compact `followUpOf` shorthand:
 * - `"t-123"` -> `{ followUpOf: "t-123" }`
 * - `"t-123#P1-auth"` -> `{ followUpOf: "t-123", findingRef: "P1-auth" }`
 * - `"t-123##1"` -> `{ followUpOf: "t-123", findingRef: "#1" }`
 */
export function parseFollowUpShorthand(raw: string | undefined): {
	followUpOf?: string;
	findingRef?: string;
} {
	if (raw === undefined) return {};
	const trimmed = raw.trim();
	if (!trimmed) return {};
	const hashIdx = trimmed.indexOf("#");
	if (hashIdx < 0) return { followUpOf: trimmed };
	const followUpOf = trimmed.slice(0, hashIdx).trim();
	const findingRef = trimmed.slice(hashIdx + 1).trim();
	if (!followUpOf) {
		throw new Error(`followUpOf "${trimmed}" is missing a source taskId before "#".`);
	}
	if (!findingRef) {
		throw new Error(`followUpOf "${trimmed}" is missing a findingRef label after "#".`);
	}
	return { followUpOf, findingRef };
}

/**
 * Parse compact `dependsOn` string array:
 * - `"step1"` / `"t-99"` -> `{ taskId: "step1", condition: "merged" }`
 * - `"step1:delivered"` / `"step1:accepted"` / `"step1:merged"` -> explicit gate condition
 */
export function parseDependsOnShorthand(entries: readonly string[] | undefined): TaskDependency[] | undefined {
	if (!entries?.length) return undefined;
	const out: TaskDependency[] = [];
	for (const raw of entries) {
		const trimmed = String(raw ?? "").trim();
		if (!trimmed) continue;
		const colonIdx = trimmed.lastIndexOf(":");
		if (colonIdx < 0) {
			out.push({ taskId: trimmed, condition: "merged" });
			continue;
		}
		const taskId = trimmed.slice(0, colonIdx).trim();
		const cond = trimmed.slice(colonIdx + 1).trim() as TaskDependencyCondition;
		if (!taskId) {
			throw new Error(`dependsOn entry "${trimmed}" is missing an upstream taskId before ":".`);
		}
		if (!VALID_DEP_CONDITIONS.has(cond)) {
			throw new Error(
				`Invalid dependsOn condition "${cond}" in "${trimmed}" (allowed: delivered, accepted, merged).`,
			);
		}
		out.push({ taskId, condition: cond });
	}
	return out.length > 0 ? out : undefined;
}

/** Normalized intermediate representation produced by boss/member create_task tool entrypoints. */
export interface ParsedCreateTaskItem {
	key?: string;
	target: string;
	goal: string;
	title?: string;
	parentTaskId?: string;
	reviewOf?: string;
	followUpOf?: string;
	findingRef?: string;
	keepSourceOpen?: boolean;
	dependsOn?: TaskDependency[];
	files?: string[];
	writeScope?: WriteScopeEntry[];
	checks?: string[];
	context?: string;
	isolate?: boolean;
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: ContextMode;
	review?: AcceptanceReviewMode;
	reviewer?: string;
	autoRework?: false | number;
	integration?: AcceptanceIntegrationMode;
	overrideManager?: boolean;
}

export function parseCreateTaskItem(
	raw: BossTaskItemRaw | MemberTaskItemRaw,
): ParsedCreateTaskItem {
	const opts = (raw.options ?? {}) as BossTaskOptionsInput;
	const { followUpOf, findingRef } = parseFollowUpShorthand(raw.followUpOf);
	const writeScope = parseWriteScopeShorthand(raw.writeScope);
	const dependsOn = parseDependsOnShorthand(raw.dependsOn);
	const checks = raw.checks?.map((c) => c.trim()).filter(Boolean);
	if (opts.keepSourceOpen && !followUpOf) {
		throw new Error("create_task options.keepSourceOpen requires followUpOf.");
	}
	return {
		...(raw.key?.trim() ? { key: raw.key.trim() } : {}),
		target: String(raw.target ?? "").trim(),
		goal: String(raw.goal ?? ""),
		...(opts.title !== undefined ? { title: opts.title } : {}),
		...(opts.parentTaskId?.trim() ? { parentTaskId: opts.parentTaskId.trim() } : {}),
		...(raw.reviewOf?.trim() ? { reviewOf: raw.reviewOf.trim() } : {}),
		...(followUpOf ? { followUpOf } : {}),
		...(findingRef ? { findingRef } : {}),
		...(opts.keepSourceOpen === true ? { keepSourceOpen: true } : {}),
		...(dependsOn?.length ? { dependsOn } : {}),
		...(raw.files !== undefined ? { files: raw.files } : {}),
		...(writeScope !== undefined ? { writeScope } : {}),
		...(checks?.length ? { checks } : {}),
		...(opts.context !== undefined ? { context: opts.context } : {}),
		...(opts.isolate !== undefined ? { isolate: opts.isolate } : {}),
		...(raw.readOnly === true ? { readOnly: true } : {}),
		...(opts.independent === true ? { independent: true } : {}),
		...(opts.contextMode !== undefined ? { contextMode: opts.contextMode } : {}),
		...(opts.review !== undefined ? { review: opts.review } : {}),
		...(opts.reviewer?.trim() ? { reviewer: opts.reviewer.trim() } : {}),
		...(opts.autoRework !== undefined ? { autoRework: opts.autoRework } : {}),
		...(opts.integration !== undefined ? { integration: opts.integration } : {}),
		...(opts.overrideManager === true ? { overrideManager: true } : {}),
	};
}

/**
 * Build `TaskAcceptanceSpec` and brief `verify` string from parsed `create_task` options,
 * applying domain-neutral defaults for regular write tasks:
 * - Regular write tasks (non-boss, non-readOnly, non-reviewOf, non-independent) default to
 *   `isolate: true` (unless `options.isolate === false`) without forcing an automated review policy
 *   (review runs only when explicitly requested via `options.review`/`options.reviewer` or project config).
 * - `checks` populates both `verify` (worker self-check guidance) and `acceptance.checks`
 *   (post-deliver frozen-worktree exit predicate).
 * - For `target="boss"` root tasks, `checks` writes only to `verify` (inherited by clean-room
 *   `independent` explorers) and never mounts an acceptance pipeline.
 */
export function resolveCreateTaskDefaults(
	item: ParsedCreateTaskItem,
	targetContext: { isBossRoot: boolean; targetRole?: string },
): {
	isolate?: boolean;
	readOnly?: boolean;
	verify?: string;
	acceptance?: TaskAcceptanceSpec;
} {
	const isRoleReadOnly = targetContext.targetRole === "reviewer" || targetContext.targetRole === "explorer";
	const implicitReadOnly = Boolean(item.reviewOf || item.independent || isRoleReadOnly);
	const effectiveReadOnly = item.readOnly === true || implicitReadOnly;

	const hasExplicitAcceptanceOverride =
		item.review !== undefined ||
		item.reviewer !== undefined ||
		item.autoRework !== undefined ||
		item.integration !== undefined;

	const checks = item.checks?.length ? item.checks : undefined;
	const verify = checks?.join(" && ");

	if (targetContext.isBossRoot) {
		if (hasExplicitAcceptanceOverride) {
			throw new Error("create_task cannot set acceptance options (review/reviewer/autoRework/integration) on a boss root task.");
		}
		return {
			...(verify ? { verify } : {}),
		};
	}

	if (effectiveReadOnly) {
		if (item.isolate === true) {
			throw new Error(
				"create_task cannot set options.isolate: true on a read-only / review / explorer task.",
			);
		}
		if (item.writeScope && item.writeScope.length > 0) {
			throw new Error(
				"create_task cannot set writeScope on a read-only / review / explorer task.",
			);
		}
		if ((item.reviewOf || item.independent) && hasExplicitAcceptanceOverride) {
			throw new Error(
				"create_task cannot combine reviewOf or independent with acceptance options (review/reviewer/autoRework/integration).",
			);
		}
		if (isRoleReadOnly && hasExplicitAcceptanceOverride) {
			throw new Error(
				`create_task cannot set acceptance options on a ${targetContext.targetRole} read-only task.`,
			);
		}
		if (hasExplicitAcceptanceOverride) {
			const autoReworkSpec: TaskAcceptanceSpec["autoRework"] =
				item.autoRework === false || item.autoRework === 0
					? false
					: typeof item.autoRework === "number"
						? { maxRounds: item.autoRework }
						: undefined;
			return {
				readOnly: true,
				...(verify ? { verify } : {}),
				acceptance: {
					...(checks ? { checks } : {}),
					...(item.review ? { review: item.review } : item.reviewer ? { review: "required" } : {}),
					...(item.reviewer ? { reviewer: item.reviewer } : {}),
					...(item.integration ? { integration: item.integration } : {}),
					...(autoReworkSpec !== undefined ? { autoRework: autoReworkSpec } : {}),
				},
			};
		}
		return {
			readOnly: true,
			...(verify ? { verify } : {}),
		};
	}

	// Regular write task: default to isolated worktree (unless explicitly disabled with options.isolate: false).
	// Mount an acceptance spec only when checks or explicit acceptance options were supplied (neutral microkernel default).
	const effectiveIsolate = item.isolate !== false;
	const autoReworkSpec: TaskAcceptanceSpec["autoRework"] =
		item.autoRework === false || item.autoRework === 0
			? false
			: typeof item.autoRework === "number"
				? { maxRounds: item.autoRework }
				: undefined;

	const hasAcceptance = Boolean(checks?.length || hasExplicitAcceptanceOverride);
	const acceptance: TaskAcceptanceSpec | undefined = hasAcceptance
		? {
				...(checks ? { checks } : {}),
				...(item.review ? { review: item.review } : item.reviewer ? { review: "required" } : {}),
				...(item.reviewer ? { reviewer: item.reviewer } : {}),
				...(item.integration ? { integration: item.integration } : {}),
				...(autoReworkSpec !== undefined ? { autoRework: autoReworkSpec } : {}),
			}
		: undefined;

	return {
		...(effectiveIsolate ? { isolate: true } : {}),
		...(verify ? { verify } : {}),
		...(acceptance ? { acceptance } : {}),
	};
}
