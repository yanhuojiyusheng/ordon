/**
 * Shared TypeBox schemas and strict normalizers for the unified `wf-*` toolset
 * (`create_wf`, `update_wf`, `finish_wf`, `get_wf`), isomorphic across Boss and sitting Managers.
 *
 * Zero heavy dependencies so strip-types rack modules can import it directly.
 */

import { Type, type Static } from "typebox";
import type { ContextMode } from "../rack/rack-protocol.ts";
import { parseWriteScopeShorthand } from "../workflow/brief.ts";
import {
	MAX_LOOP_BOUND,
	MAX_RUN_COMMANDS,
	type GraphEdgeInput,
	type GraphNodeInput,
	type GraphPipeMode,
} from "../workflow/graph-model.ts";

export { parseWriteScopeShorthand };

/** Compact string-shorthand writeScope schema shared by `create_wf` and `update_wf`. */
export const writeScopeShorthandSchema = Type.Array(Type.String({ minLength: 1 }), {
	description: 'Write scope: "src/dir/", "src/a.ts#fnA,fnB", "file:.gitignore", or globs',
});

const pipeSchema = Type.Union([Type.Literal("summary"), Type.Literal("full"), Type.Literal("none")], {
	description: 'Upstream output piping: "summary" (default), "full", or "none"',
});

const contextModeSchema = Type.Union(
	[Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")],
	{
		description: 'Session context policy at idle boundary ("continue" | "fresh" | "distilled")',
	},
);

export const wfNodeInputSchema = Type.Object({
	target: Type.Optional(
		Type.String({ minLength: 1, description: "Agent node: member, department manager, or in-scope pool" }),
	),
	goal: Type.Optional(
		Type.String({ minLength: 1, description: "Agent node: core objective (required except when independent: true)" }),
	),
	run: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			maxItems: MAX_RUN_COMMANDS,
			description: "Run node: 0-token shell commands in the pipeline worktree (pass/fail; never git push)",
		}),
	),
	title: Type.Optional(Type.String({ description: "Agent: short title (<=20 chars)" })),
	context: Type.Optional(Type.String({ description: "Agent: extra context not in [BOARD] or upstream pipe" })),
	files: Type.Optional(Type.Array(Type.String(), { description: "Agent: read-only reference paths" })),
	writeScope: Type.Optional(writeScopeShorthandSchema),
	readOnly: Type.Optional(
		Type.Boolean({ description: "Agent: read-only pass/fail evaluation (auto for reviewer/explorer/independent)" }),
	),
	isolate: Type.Optional(Type.Boolean({ description: "Agent: git worktree isolation (write nodes default true)" })),
	contextMode: Type.Optional(contextModeSchema),
	independent: Type.Optional(Type.Boolean({ description: "Agent: explorer-only clean-room read-only run (pipe none)" })),
	pipe: Type.Optional(pipeSchema),
	integration: Type.Optional(
		Type.Union([Type.Literal("on-overlap"), Type.Literal("always"), Type.Literal("never")], {
			description: "Run: trial-merge check when the base branch advanced",
		}),
	),
});

export const wfEdgeObjectSchema = Type.Object({
	from: Type.String({ minLength: 1, description: "Source node id or external wfId (never 'owner')" }),
	to: Type.String({ minLength: 1, description: "Target node id (never 'owner')" }),
	when: Type.Optional(
		Type.Union([Type.Literal("always"), Type.Literal("pass"), Type.Literal("fail")], {
			description: 'Edge trigger: "always" | "pass" | "fail" (defaults to pass for verdict nodes, always for write nodes)',
		}),
	),
	max: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_LOOP_BOUND,
			description: "Cycle bound (1..5): required on at least one edge of every cycle",
		}),
	),
	pipe: Type.Optional(pipeSchema),
	ref: Type.Optional(Type.String({ minLength: 1, description: "Optional slice label within the source output" })),
});

export const wfEdgeInputSchema = Type.Union([
	Type.String({
		minLength: 1,
		description: 'Arrow chain between node ids, e.g. "fix -> check -> verify", "audit -> fix (fail, max=2)"',
	}),
	wfEdgeObjectSchema,
]);

const baseItemOptionsProps = {
	title: Type.Optional(Type.String({ description: "Short title (<=20 chars; auto-derived from goal when omitted)" })),
	context: Type.Optional(Type.String({ description: "Prerequisite facts not already in [BOARD] or session history" })),
	parentWfId: Type.Optional(Type.String({ description: "Explicit parent wfId when multiple active parents exist" })),
	independent: Type.Optional(Type.Boolean({ description: "Explorer-only clean-room run (forces readOnly & clean context)" })),
	contextMode: Type.Optional(contextModeSchema),
	isolate: Type.Optional(Type.Boolean({ description: "Override git worktree isolation (write workflows default to true)" })),
};

export const memberWfOptionsSchema = Type.Object(baseItemOptionsProps, {
	description: "Optional overrides (title, context, parentWfId, isolate, contextMode, independent)",
});

export const bossWfOptionsSchema = Type.Object(
	{
		...baseItemOptionsProps,
		overrideManager: Type.Optional(
			Type.Boolean({ description: "Emergency bypass of a sitting manager's direct-chain gate" }),
		),
	},
	{
		description: "Optional overrides (title, context, parentWfId, isolate, contextMode, independent, overrideManager)",
	},
);

function singleShortcutProps(mode: "boss" | "member") {
	return {
		goal: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Core objective and change points (optional only with options.independent: true)",
			}),
		),
		files: Type.Optional(Type.Array(Type.String(), { description: "Read-only reference pointers (paths or file:line)" })),
		writeScope: Type.Optional(writeScopeShorthandSchema),
		readOnly: Type.Optional(
			Type.Boolean({
				description: "Read-only workflow (auto-true for independent, reviewer/explorer members, and reviewer pools)",
			}),
		),
		options: Type.Optional(mode === "boss" ? bossWfOptionsSchema : memberWfOptionsSchema),
	};
}

export const bossWfItemSchema = Type.Object({
	target: Type.String({
		description: 'Recipient: member/department-manager name/codename, or in-scope pool name',
	}),
	...singleShortcutProps("boss"),
});

export const memberWfItemSchema = Type.Object({
	target: Type.String({
		description: "Recipient: direct subordinate, sub-manager, peer member name/codename, or department pool name",
	}),
	...singleShortcutProps("member"),
});

const outputSchema = Type.Union([
	Type.String({ minLength: 1 }),
	Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
], {
	description: "Optional explicit normal-exit node id(s); inferred automatically from unhandled pass/always outcomes when omitted",
});

const commonCreateWfProps = {
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional existing returned/blocked wfId to start rework round N+1 on the same pipeline & worktree",
		}),
	),
	name: Type.Optional(Type.String({ minLength: 1, description: "Optional short label (<=48 chars)" })),
	parentWfId: Type.Optional(Type.String({ minLength: 1, description: "Optional explicit parent wfId" })),
	nodes: Type.Optional(
		Type.Record(Type.String(), wfNodeInputSchema, {
			description:
				"[graph] Map of nodeId -> { target, goal } | { run: [...] }. Disjoint connected components run as independent pipelines.",
		}),
	),
	edges: Type.Optional(
		Type.Array(wfEdgeInputSchema, {
			description:
				"[graph] Directed arrows between nodeIds (never include 'owner'). Every cycle requires max=N (1..5) on at least one edge.",
		}),
	),
	output: Type.Optional(outputSchema),
};

export const bossCreateWfParametersSchema = Type.Object({
	...commonCreateWfProps,
	target: Type.Optional(
		Type.String({
			description: '[single] Recipient: "boss" for root objective, member/department-manager, or in-scope pool',
		}),
	),
	...singleShortcutProps("boss"),
	items: Type.Optional(
		Type.Array(bossWfItemSchema, {
			minItems: 1,
			description: "[batch] Launch multiple independent parallel 1-node workflows (each returns immediately on completion)",
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({ description: "Emergency bypass of a sitting manager's direct-chain gate" }),
	),
});

export const memberCreateWfParametersSchema = Type.Object({
	...commonCreateWfProps,
	target: Type.Optional(
		Type.String({
			description: "[single] Direct subordinate, sub-manager, peer member, or department pool",
		}),
	),
	...singleShortcutProps("member"),
	items: Type.Optional(
		Type.Array(memberWfItemSchema, {
			minItems: 1,
			description: "[batch] Launch multiple independent parallel 1-node workflows (each returns immediately on completion)",
		}),
	),
});

export type BossWfOptionsInput = Static<typeof bossWfOptionsSchema>;
export type MemberWfOptionsInput = Static<typeof memberWfOptionsSchema>;
export type BossWfItemRaw = Static<typeof bossWfItemSchema>;
export type MemberWfItemRaw = Static<typeof memberWfItemSchema>;
export type BossCreateWfParams = Static<typeof bossCreateWfParametersSchema>;
export type MemberCreateWfParams = Static<typeof memberCreateWfParametersSchema>;
export type WfNodeInput = Static<typeof wfNodeInputSchema>;
export type WfEdgeObjectInput = Static<typeof wfEdgeObjectSchema>;
export type WfEdgeInput = Static<typeof wfEdgeInputSchema>;

// ---------------------------------------------------------------------------
// update_wf / finish_wf / get_wf schemas
// ---------------------------------------------------------------------------

const commonUpdateWfProps = {
	nodeId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional running node id within wfId (auto-binds when only one agent node is running)",
		}),
	),
	title: Type.Optional(Type.String({ description: "Updated short title <=20 chars (empty string clears)" })),
	goal: Type.Optional(Type.String({ minLength: 1, description: "Updated core objective" })),
	files: Type.Optional(Type.Array(Type.String(), { description: "Updated read-only reference pointers ([] clears)" })),
	writeScope: Type.Optional(writeScopeShorthandSchema),
	context: Type.Optional(Type.String({ description: "Updated prerequisite facts (empty string clears)" })),
	boundaries: Type.Optional(Type.Array(Type.String(), { description: "Updated boundary conditions ([] clears)" })),
	verify: Type.Optional(Type.String({ description: "Updated verification command or criterion (empty string clears)" })),
};

export const bossUpdateWfParametersSchema = Type.Object({
	wfId: Type.String({
		minLength: 1,
		description:
			"Running wfId (or Boss root wfId) to amend in-flight. Already-returned workflows must use create_wf({ wfId, ... }) instead.",
	}),
	...commonUpdateWfProps,
	overrideManager: Type.Optional(
		Type.Boolean({ description: "Emergency bypass of a sitting manager's direct-chain gate" }),
	),
});

export const memberUpdateWfParametersSchema = Type.Object({
	wfId: Type.String({
		minLength: 1,
		description:
			"Running wfId you own to amend in-flight. Already-returned workflows must use create_wf({ wfId, ... }) instead.",
	}),
	...commonUpdateWfProps,
});
export type BossUpdateWfParams = Static<typeof bossUpdateWfParametersSchema>;
export type MemberUpdateWfParams = Static<typeof memberUpdateWfParametersSchema>;

const finishItemBossSchema = Type.Object({
	wfId: Type.String({ minLength: 1, description: "Workflow id to settle or cancel" }),
	summary: Type.Optional(Type.String({ description: "Optional per-item summary / cancellation reason" })),
	merge: Type.Optional(Type.Boolean({ description: 'Per-item merge override (only with outcome="done")' })),
	strategy: Type.Optional(Type.Enum(["squash", "no-ff"], { description: "Per-item merge strategy override" })),
	message: Type.Optional(Type.String({ description: "Per-item custom commit message on root main branch merge" })),
});

const finishItemMemberSchema = Type.Object({
	wfId: Type.String({ minLength: 1, description: "Workflow id to settle or cancel" }),
	summary: Type.Optional(Type.String({ description: "Optional per-item summary / cancellation reason" })),
	merge: Type.Optional(Type.Boolean({ description: 'Per-item merge override (only with outcome="done")' })),
});

export const bossFinishWfParametersSchema = Type.Object({
	wfId: Type.Optional(Type.String({ description: "Single workflow id (or Boss root wfId) to settle or cancel" })),
	wfIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "Batch of workflow ids to settle or cancel (subordinate workflows settle before Boss root)",
		}),
	),
	items: Type.Optional(
		Type.Array(finishItemBossSchema, {
			minItems: 1,
			description: "Batch finish items with per-item commit message / strategy / summary / merge overrides",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: 'Close status: "done" (default: accept/merge) or "cancelled" (abort running steps and drop worktree)',
		}),
	),
	summary: Type.Optional(Type.String({ description: 'Optional cancellation reason or closing summary' })),
	merge: Type.Optional(
		Type.Boolean({
			description: 'With outcome="done": atomically merge each workflow worktree into the base branch and clean it up',
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: 'With merge=true: root main branch defaults to "squash" (1 linear commit); pass "no-ff" explicitly to keep merge topology',
		}),
	),
	message: Type.Optional(Type.String({ description: "With merge=true: custom commit message on root main branch" })),
});

export const memberFinishWfParametersSchema = Type.Object({
	wfId: Type.Optional(Type.String({ description: "Single workflow id you own to settle or cancel" })),
	wfIds: Type.Optional(Type.Array(Type.String(), { description: "Batch of workflow ids you own to settle or cancel" })),
	items: Type.Optional(
		Type.Array(finishItemMemberSchema, {
			minItems: 1,
			description: "Batch finish items with per-item summary / merge overrides",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: 'Close status: "done" (default) or "cancelled" (abort running steps and drop worktree)',
		}),
	),
	summary: Type.Optional(Type.String({ description: "Optional cancellation reason or closing summary" })),
	merge: Type.Optional(
		Type.Boolean({
			description: 'With outcome="done": atomically merge each workflow worktree into your department main branch (--no-ff) and clean up',
		}),
	),
});

export type BossFinishWfParams = Static<typeof bossFinishWfParametersSchema>;
export type MemberFinishWfParams = Static<typeof memberFinishWfParametersSchema>;

export const bossGetWfParametersSchema = Type.Object({
	wfId: Type.Optional(
		Type.String({
			description: "Optional: inspect one workflow's topology, round/rework count, contributors, worktree diff, and step outputs (or a live step/root id)",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "plan", "assigned", "ready", "decisions", "profiles"], {
			description:
				'Optional without wfId: assigned (default: root + live workflows + busy/idle), ready ([READY] triage + [Capacity]), decisions (batchable [DECISIONS] queue), plan (team plan trees), profiles (objective member capability records), all',
		}),
	),
	member: Type.Optional(Type.String({ description: 'With section="profiles" (or alone): inspect one visible member profile' })),
	module: Type.Optional(Type.String({ description: 'With section="profiles" (or alone): filter members familiar with this module' })),
});

export const memberGetWfParametersSchema = Type.Object({
	wfId: Type.Optional(
		Type.String({
			description: "Optional: inspect one workflow you own, one of your active step assignments, or the direct parent of your assignment",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "ready", "decisions", "profiles"], {
			description:
				'Optional without wfId: all (default: your active assignments + owned workflows), ready (managers: [READY] triage), decisions (managers: [DECISIONS] batch queue), profiles (objective member profiles)',
		}),
	),
	member: Type.Optional(Type.String({ description: 'With section="profiles" (or alone): inspect one visible member profile' })),
	module: Type.Optional(Type.String({ description: 'With section="profiles" (or alone): filter visible members familiar with this module' })),
});

export type BossGetWfParams = Static<typeof bossGetWfParametersSchema>;
export type MemberGetWfParams = Static<typeof memberGetWfParametersSchema>;

// ---------------------------------------------------------------------------
// Strict forbidden legacy/unknown parameter rejection
// ---------------------------------------------------------------------------

const FORBIDDEN_CREATE_WF_KEYS: Readonly<Record<string, string>> = {
	acceptance: 'Legacy "acceptance" is removed; express checks or review as nodes + edges in create_wf({ nodes, edges }).',
	reviewOf: 'Legacy "reviewOf" is removed; chain review directly in create_wf({ nodes: { work, review }, edges: ["work -> review"] }) or pass the existing wfId to create_wf({ wfId, ... }).',
	dependsOn: 'Legacy "dependsOn" is removed; connect steps with edges in create_wf({ nodes, edges }) (or reference an upstream wfId as an edge source).',
	followUpOf: 'Legacy "followUpOf" is removed; pass files/context or reference an upstream wfId in create_wf({ nodes, edges }).',
	findingRef: 'Legacy "findingRef" is removed; include finding references directly in goal/context or edge source "#ref".',
	closeSource: 'Legacy "closeSource" is removed; read-only workflows auto-complete automatically.',
	action: 'Legacy "action" is removed; use create_wf, update_wf, finish_wf, or get_wf directly.',
	branch: 'Legacy "branch" checkpoints are removed; workflows run one-shot and return automatically.',
	nodeId: 'create_wf does not accept "nodeId"; use update_wf({ wfId, nodeId, ... }) to amend a running node.',
	owner: '"owner" is forbidden in workflow definitions; workflows start at entry nodes and return to you automatically.',
	workflowId: 'Use "wfId" instead of "workflowId".',
	tasks: 'Use "items" (parallel 1-node batch) or "nodes" (graph) instead of legacy "tasks".',
	parentTaskId: 'Use "parentWfId" instead of "parentTaskId".',
	taskId: 'Use "wfId" instead of "taskId".',
	taskIds: 'Use "wfIds" instead of "taskIds".',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Fail-closed guard rejecting legacy/unknown keys in `create_wf` input (top-level, `options`, `items[]`, and `nodes{}`). */
export function assertNoForbiddenCreateWfParams(raw: unknown): void {
	if (!isPlainObject(raw)) return;
	for (const key of Object.keys(raw)) {
		const hint = FORBIDDEN_CREATE_WF_KEYS[key];
		if (hint) throw new Error(`Invalid create_wf parameter "${key}": ${hint}`);
	}
	if (isPlainObject(raw.options)) {
		for (const key of Object.keys(raw.options)) {
			const hint = FORBIDDEN_CREATE_WF_KEYS[key];
			if (hint) throw new Error(`Invalid create_wf options.${key}: ${hint}`);
		}
	}
	if (Array.isArray(raw.items)) {
		raw.items.forEach((item, idx) => {
			if (!isPlainObject(item)) return;
			for (const key of Object.keys(item)) {
				const hint = FORBIDDEN_CREATE_WF_KEYS[key];
				if (hint) throw new Error(`Invalid create_wf items[${idx}].${key}: ${hint}`);
			}
			if (isPlainObject(item.options)) {
				for (const key of Object.keys(item.options)) {
					const hint = FORBIDDEN_CREATE_WF_KEYS[key];
					if (hint) throw new Error(`Invalid create_wf items[${idx}].options.${key}: ${hint}`);
				}
			}
		});
	}
	if (isPlainObject(raw.nodes)) {
		for (const [nodeId, def] of Object.entries(raw.nodes)) {
			if (nodeId.trim() === "owner") {
				throw new Error('Node id "owner" is forbidden; workflows start at entry nodes and return to you automatically.');
			}
			if (!isPlainObject(def)) continue;
			for (const key of Object.keys(def)) {
				if (key === "owner") {
					throw new Error(
						`Node "${nodeId}": { owner: true } checkpoints are removed; workflows run one-shot and return automatically. To continue after reviewing results, call create_wf({ wfId, ... }).`,
					);
				}
				const hint = FORBIDDEN_CREATE_WF_KEYS[key];
				if (hint) throw new Error(`Invalid create_wf nodes.${nodeId}.${key}: ${hint}`);
			}
		}
	}
}

export interface ParsedWfShortcutItem {
	target: string;
	goal: string;
	title?: string;
	parentWfId?: string;
	files?: string[];
	writeScope?: string[];
	context?: string;
	isolate?: boolean;
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: ContextMode;
	overrideManager?: boolean;
}

export type NormalizedCreateWfRequest =
	| {
			mode: "boss_root";
			goal: string;
			title?: string;
			files?: string[];
			context?: string;
	  }
	| {
			mode: "graph";
			wfId?: string;
			name?: string;
			parentWfId?: string;
			nodes: Record<string, GraphNodeInput>;
			edges?: GraphEdgeInput[];
			output?: string[];
			overrideManager?: boolean;
			/** True when normalized from the 1-node shortcut (controls crisp receipt formatting). */
			isSingleShortcut?: boolean;
	  }
	| {
			mode: "batch";
			parentWfId?: string;
			items: ParsedWfShortcutItem[];
	  };

function parseShortcutItem(raw: BossWfItemRaw | MemberWfItemRaw): ParsedWfShortcutItem {
	const opts = (raw.options ?? {}) as BossWfOptionsInput;
	return {
		target: String(raw.target ?? "").trim(),
		goal: String(raw.goal ?? "").trim(),
		...(opts.title !== undefined ? { title: opts.title } : {}),
		...(opts.parentWfId?.trim() ? { parentWfId: opts.parentWfId.trim() } : {}),
		...(raw.files !== undefined ? { files: raw.files } : {}),
		...(raw.writeScope !== undefined ? { writeScope: raw.writeScope } : {}),
		...(opts.context !== undefined ? { context: opts.context } : {}),
		...(opts.isolate !== undefined ? { isolate: opts.isolate } : {}),
		...(raw.readOnly === true ? { readOnly: true } : {}),
		...(opts.independent === true ? { independent: true } : {}),
		...(opts.contextMode !== undefined ? { contextMode: opts.contextMode } : {}),
		...(opts.overrideManager === true ? { overrideManager: true } : {}),
	};
}

function shortcutItemToNode(item: ParsedWfShortcutItem): GraphNodeInput {
	return {
		target: item.target,
		...(item.goal ? { goal: item.goal } : {}),
		...(item.title ? { title: item.title } : {}),
		...(item.context ? { context: item.context } : {}),
		...(item.files?.length ? { files: item.files } : {}),
		...(item.writeScope?.length ? { writeScope: item.writeScope } : {}),
		...(item.readOnly ? { readOnly: true } : {}),
		...(item.isolate !== undefined ? { isolate: item.isolate } : {}),
		...(item.contextMode ? { contextMode: item.contextMode } : {}),
		...(item.independent ? { independent: true } : {}),
	};
}

/**
 * Validate and normalize any `create_wf` payload into one of three canonical shapes:
 * `boss_root`, `graph` (covering single shortcut, multi-step graph, and same-`wfId` rework), or `batch`.
 */
export function normalizeCreateWfRequest(
	raw: BossCreateWfParams | MemberCreateWfParams,
	options: { allowBossRoot: boolean },
): NormalizedCreateWfRequest {
	assertNoForbiddenCreateWfParams(raw);
	const wfId = raw.wfId?.trim() || undefined;
	const name = raw.name?.trim() || undefined;
	const parentWfId = raw.parentWfId?.trim() || (raw.options as BossWfOptionsInput | undefined)?.parentWfId?.trim() || undefined;
	const hasTarget = Boolean(raw.target?.trim());
	const hasItems = raw.items !== undefined;
	const hasNodes = raw.nodes !== undefined;
	const forms = [hasTarget, hasItems, hasNodes].filter(Boolean).length;
	if (forms === 0) {
		throw new Error('create_wf requires one of: target+goal (single), items (parallel batch), or nodes (workflow graph).');
	}
	if (forms > 1) {
		throw new Error("create_wf cannot mix target, items, and nodes in the same call; choose one form.");
	}

	if (hasItems) {
		if (wfId) {
			throw new Error("create_wf cannot combine wfId (rework round) with items batch; pass target+goal or nodes+edges for a single wfId.");
		}
		if (raw.edges?.length || raw.output !== undefined) {
			throw new Error("create_wf cannot combine items with edges or output; use nodes+edges for a graph.");
		}
		if (!raw.items || raw.items.length === 0) {
			throw new Error("create_wf items must be a non-empty array.");
		}
		const items = raw.items.map((entry, idx) => {
			const parsed = parseShortcutItem(entry);
			if (!parsed.target) throw new Error(`create_wf items[${idx}] requires a non-empty target.`);
			if (["boss", "self", "me"].includes(parsed.target.toLowerCase())) {
				throw new Error(`create_wf items[${idx}] cannot target "boss"; create a boss root objective in a single call.`);
			}
			if (!parsed.goal && !parsed.independent) {
				throw new Error(`create_wf items[${idx}] requires a non-empty goal (unless options.independent: true).`);
			}
			return parsed;
		});
		return { mode: "batch", ...(parentWfId ? { parentWfId } : {}), items };
	}

	if (hasTarget) {
		if (raw.edges?.length || raw.output !== undefined) {
			throw new Error("create_wf cannot combine single target shortcut with edges or output; use nodes+edges for multi-step workflows.");
		}
		const item = parseShortcutItem({
			target: raw.target!,
			...(raw.goal !== undefined ? { goal: raw.goal } : {}),
			...(raw.files !== undefined ? { files: raw.files } : {}),
			...(raw.writeScope !== undefined ? { writeScope: raw.writeScope } : {}),
			...(raw.readOnly !== undefined ? { readOnly: raw.readOnly } : {}),
			...(raw.options !== undefined ? { options: raw.options } : {}),
		} as BossWfItemRaw);
		const isBossSelf = ["boss", "self", "me"].includes(item.target.toLowerCase());
		if (isBossSelf) {
			if (!options.allowBossRoot) {
				throw new Error('Refused: members cannot create a boss root workflow; use report to brief a superior.');
			}
			if (wfId) {
				throw new Error("create_wf cannot pass wfId when creating a boss root objective; use update_wf to amend it.");
			}
			if (!item.goal) throw new Error('create_wf({ target: "boss" }) requires a non-empty goal.');
			if (item.writeScope?.length || item.readOnly || item.isolate !== undefined || item.independent) {
				throw new Error('create_wf({ target: "boss" }) only accepts goal, files, and options.title / options.context.');
			}
			return {
				mode: "boss_root",
				goal: item.goal,
				...(item.title ? { title: item.title } : {}),
				...(item.files?.length ? { files: item.files } : {}),
				...(item.context ? { context: item.context } : {}),
			};
		}
		if (!item.goal && !item.independent) {
			throw new Error("create_wf requires a non-empty goal (unless options.independent: true).");
		}
		const topOverride = (raw as BossCreateWfParams).overrideManager === true || item.overrideManager === true;
		return {
			mode: "graph",
			...(wfId ? { wfId } : {}),
			...(name ? { name } : item.title ? { name: item.title } : {}),
			...(parentWfId ? { parentWfId } : {}),
			nodes: { step: shortcutItemToNode(item) },
			...(topOverride ? { overrideManager: true } : {}),
			isSingleShortcut: true,
		};
	}

	// Graph mode (`nodes` + optional `edges` / `output`)
	const rawNodes = raw.nodes ?? {};
	if (Object.keys(rawNodes).length === 0) {
		throw new Error("create_wf nodes must contain at least one node.");
	}
	const output =
		raw.output === undefined
			? undefined
			: Array.isArray(raw.output)
				? raw.output.map((s) => s.trim()).filter(Boolean)
				: [raw.output.trim()].filter(Boolean);
	if (raw.output !== undefined && (!output || output.length === 0)) {
		throw new Error("create_wf output must name at least one node id.");
	}
	const topOverride = (raw as BossCreateWfParams).overrideManager === true;
	const nodes: Record<string, GraphNodeInput> = {};
	for (const [id, def] of Object.entries(rawNodes)) {
		nodes[id] = {
			...(def.target !== undefined ? { target: def.target } : {}),
			...(def.goal !== undefined ? { goal: def.goal } : {}),
			...(def.run !== undefined ? { run: def.run } : {}),
			...(def.title !== undefined ? { title: def.title } : {}),
			...(def.context !== undefined ? { context: def.context } : {}),
			...(def.files !== undefined ? { files: def.files } : {}),
			...(def.writeScope !== undefined ? { writeScope: def.writeScope } : {}),
			...(def.readOnly !== undefined ? { readOnly: def.readOnly } : {}),
			...(def.isolate !== undefined ? { isolate: def.isolate } : {}),
			...(def.contextMode !== undefined ? { contextMode: def.contextMode } : {}),
			...(def.independent !== undefined ? { independent: def.independent } : {}),
			...(def.pipe !== undefined ? { pipe: def.pipe as GraphPipeMode } : {}),
			...(def.integration !== undefined ? { integration: def.integration } : {}),
		};
	}
	return {
		mode: "graph",
		...(wfId ? { wfId } : {}),
		...(name ? { name } : {}),
		...(parentWfId ? { parentWfId } : {}),
		nodes,
		...(raw.edges?.length ? { edges: raw.edges as GraphEdgeInput[] } : {}),
		...(output?.length ? { output } : {}),
		...(topOverride ? { overrideManager: true } : {}),
	};
}
