import { Type, type Static } from "typebox";
import type { ContextMode } from "../rack/rack-protocol.ts";
import type { WriteScopeEntry } from "../workflow/brief.ts";

/** Compact string-shorthand writeScope schema shared by create_task, update_task, and workflow. */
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
			description: "Explorer-only clean-room run (forces readOnly & clean context)",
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
};

export const memberTaskOptionsSchema = Type.Object(baseOptionsProps, {
	description: "Optional overrides (title, context, parentTaskId, isolate, contextMode, independent)",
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
		description: "Optional overrides (title, context, parentTaskId, isolate, contextMode, independent, overrideManager)",
	},
);

export type BossTaskOptionsInput = Static<typeof bossTaskOptionsSchema>;
export type MemberTaskOptionsInput = Static<typeof memberTaskOptionsSchema>;

function coreTaskFieldProps(mode: "boss" | "member") {
	return {
		goal: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Core objective and change points (optional only with options.independent: true)",
			}),
		),
		files: Type.Optional(
			Type.Array(Type.String(), {
				description: "Read-only reference pointers (paths, file:line, or worktree paths)",
			}),
		),
		writeScope: Type.Optional(writeScopeShorthandSchema),
		readOnly: Type.Optional(
			Type.Boolean({
				description: "Read-only task (auto-true for independent, reviewer/explorer members, and reviewer pools)",
			}),
		),
		options: Type.Optional(mode === "boss" ? bossTaskOptionsSchema : memberTaskOptionsSchema),
	};
}

export const bossTaskItemSchema = Type.Object({
	target: Type.String({
		description: 'Recipient: "boss" for root task, member/department-manager name/codename, or in-scope pool name',
	}),
	...coreTaskFieldProps("boss"),
});

export const memberTaskItemSchema = Type.Object({
	target: Type.String({
		description: "Recipient: direct subordinate, sub-manager, peer member name/codename, or department pool name",
	}),
	...coreTaskFieldProps("member"),
});

export const bossCreateTaskParametersSchema = Type.Object({
	target: Type.Optional(
		Type.String({
			description: '[single] Recipient: "boss" for root task, member/department-manager, or in-scope pool',
		}),
	),
	...coreTaskFieldProps("boss"),
	tasks: Type.Optional(
		Type.Array(bossTaskItemSchema, {
			minItems: 1,
			description: "[batch] Dispatch multiple independent parallel tasks in one call (use workflow for multi-step graphs)",
		}),
	),
});

export const memberCreateTaskParametersSchema = Type.Object({
	target: Type.Optional(
		Type.String({
			description: "[single] Direct subordinate, sub-manager, peer member, or department pool",
		}),
	),
	...coreTaskFieldProps("member"),
	tasks: Type.Optional(
		Type.Array(memberTaskItemSchema, {
			minItems: 1,
			description: "[batch] Dispatch multiple independent parallel tasks in one call (use workflow for multi-step graphs)",
		}),
	),
});

export type BossTaskItemRaw = Static<typeof bossTaskItemSchema>;
export type MemberTaskItemRaw = Static<typeof memberTaskItemSchema>;
export type BossCreateTaskParams = Static<typeof bossCreateTaskParametersSchema>;
export type MemberCreateTaskParams = Static<typeof memberCreateTaskParametersSchema>;

const GLOB_CHARS_RE = /[*?[\]]/;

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

/** Normalized atomic task representation produced by boss/member `create_task` tool entrypoints. */
export interface ParsedCreateTaskItem {
	target: string;
	goal: string;
	title?: string;
	parentTaskId?: string;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	context?: string;
	isolate?: boolean;
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: ContextMode;
	overrideManager?: boolean;
}

export function parseCreateTaskItem(
	raw: BossTaskItemRaw | MemberTaskItemRaw,
): ParsedCreateTaskItem {
	const opts = (raw.options ?? {}) as BossTaskOptionsInput;
	const writeScope = parseWriteScopeShorthand(raw.writeScope);
	return {
		target: String(raw.target ?? "").trim(),
		goal: String(raw.goal ?? ""),
		...(opts.title !== undefined ? { title: opts.title } : {}),
		...(opts.parentTaskId?.trim() ? { parentTaskId: opts.parentTaskId.trim() } : {}),
		...(raw.files !== undefined ? { files: raw.files } : {}),
		...(writeScope !== undefined ? { writeScope } : {}),
		...(opts.context !== undefined ? { context: opts.context } : {}),
		...(opts.isolate !== undefined ? { isolate: opts.isolate } : {}),
		...(raw.readOnly === true ? { readOnly: true } : {}),
		...(opts.independent === true ? { independent: true } : {}),
		...(opts.contextMode !== undefined ? { contextMode: opts.contextMode } : {}),
		...(opts.overrideManager === true ? { overrideManager: true } : {}),
	};
}

/**
 * Resolve domain-neutral defaults for an atomic `create_task` invocation:
 * - Boss root task (`target="boss"`): never isolated, never readOnly.
 * - Read-only targets (`readOnly: true`, `independent: true`, `reviewer`, `explorer`): `readOnly: true`, no worktree or `writeScope`.
 * - Department managers (`targetRole === "manager"`): work in their department worktree (`isolate: false` unless explicitly requested).
 * - Regular write workers / worker pools: default to `isolate: true` (unless `options.isolate === false`).
 */
export function resolveCreateTaskDefaults(
	item: ParsedCreateTaskItem,
	targetContext: { isBossRoot: boolean; targetRole?: string },
): {
	isolate?: boolean;
	readOnly?: boolean;
} {
	const isRoleReadOnly = targetContext.targetRole === "reviewer" || targetContext.targetRole === "explorer";
	const effectiveReadOnly = item.readOnly === true || item.independent === true || isRoleReadOnly;

	if (targetContext.isBossRoot) {
		return {};
	}

	if (effectiveReadOnly) {
		if (item.isolate === true) {
			throw new Error(
				"create_task cannot set options.isolate: true on a read-only / reviewer / explorer task.",
			);
		}
		if (item.writeScope && item.writeScope.length > 0) {
			throw new Error(
				"create_task cannot set writeScope on a read-only / reviewer / explorer task.",
			);
		}
		return { readOnly: true };
	}

	const defaultIsolate = targetContext.targetRole !== "manager";
	const effectiveIsolate = item.isolate !== undefined ? item.isolate : defaultIsolate;
	return {
		...(effectiveIsolate ? { isolate: true } : {}),
	};
}
