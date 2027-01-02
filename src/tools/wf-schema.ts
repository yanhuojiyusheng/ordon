/**
 * Shared TypeBox schemas and strict normalizers for the unified `wf-*` toolset
 * (`create_wf`, `update_wf`, `finish_wf`, `get_wf`), isomorphic across Boss and sitting Managers.
 *
 * Zero heavy dependencies so strip-types rack modules can import it directly.
 */

import { Type, type Static, type TRecord, type TSchema } from "typebox";
import type { ContextMode } from "../rack/rack-protocol.ts";
import { stringEnum } from "./string-enum.ts";
import { parseWriteScopeShorthand } from "../workflow/brief.ts";
import {
	MAX_GRAPH_NODES,
	MAX_LOOP_BOUND,
	MAX_RUN_COMMANDS,
	MAX_WORKFLOW_REFS,
	levenshtein,
	parseGraphEdge,
	type GraphEdgeInput,
	type GraphJoinOnFailMode,
	type GraphJoinPolicy,
	type GraphNodeInput,
	type GraphPipeMode,
	type ParsedEdge,
} from "../workflow/graph-model.ts";

export { parseWriteScopeShorthand };

export const MAX_GRAPH_PRESETS = 32;
export const PRESET_NAME_RE = /^[A-Za-z0-9._-]{1,48}$/;

/** Shared SSOT cross-workflow deliverable reference grammar (`create_wf` and `update_wf`). */
export const WF_REF_GRAMMAR = '"<wfId>[/<nodeId>][@<round>][#<itemId>][:<brief|risks|full>]"';

/** Shared SSOT Arrow DSL grammar for directed workflow edges. */
export const EDGE_DSL_GRAMMAR =
	'Arrow DSL: "a -> b -> c", "{a, b} -> c", "a -> b (pass|fail|always, max=1..5)", or "<wfId> -> b"';

/**
 * Standard JSON Schema string-keyed map (`{ type: "object", additionalProperties: value }`).
 *
 * Avoids TypeBox `Type.Record(Type.String(), ...)` emitting `patternProperties: { "^.*$": ... }`,
 * which many LLM providers and OpenAPI gateways fail to expand (collapsing `nodes`/`presets` to
 * opaque `object`/`any`), while keeping identical `Static<TRecord<TString, T>>` typing and
 * `pi-schema` / TypeBox runtime validation.
 */
function stringMapSchema<T extends TSchema>(
	value: T,
	options?: { description?: string },
): TRecord<"^.*$", T> {
	return {
		type: "object",
		additionalProperties: value,
		...(options?.description ? { description: options.description } : {}),
	} as unknown as TRecord<"^.*$", T>;
}

/** Compact string-shorthand writeScope schema shared by `create_wf` and `update_wf`. */
export const writeScopeShorthandSchema = Type.Array(Type.String({ minLength: 1 }), {
	description: 'Write boundary (set on parallel writers): "src/dir/", "src/a.ts#fn1,fn2", "file:.gitignore", or globs',
});
const bareWriteScopeSchema = Type.Array(Type.String({ minLength: 1 }));

const pipeSchema = stringEnum(["summary", "full", "none"], {
	description: 'Upstream output piping (default "summary")',
});
const barePipeSchema = stringEnum(["summary", "full", "none"]);

const bareContextModeSchema = stringEnum(["continue", "fresh", "distilled"]);

const gateCommandsSchema = Type.Unsafe<string | string[]>(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: MAX_RUN_COMMANDS,
		description: "Auto-expands to 0-token { run } gate with max=2 fail-back loop on this Agent step",
	}),
);
const bareGateCommandsSchema = Type.Unsafe<string | string[]>(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: MAX_RUN_COMMANDS,
	}),
);

// Shared Agent fields (isomorphic between `nodes[nodeId]` and top-level 1-node shortcut).
// Documented once inside `wfNodeInputSchema` (`describe=true`) so graph mode carries primary schema weight;
// top-level shortcut fields stay bare (`describe=false`) aside from a concise `[single]` target hint.
function makeAgentStepBaseProps(describe: boolean, targetDescription?: string) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		target: Type.Optional(
			Type.String({
				minLength: 1,
				...(targetDescription ? { description: targetDescription } : {}),
			}),
		),
		files: Type.Optional(Type.Array(Type.String(), d("Read-only reference paths or file:line"))),
		writeScope: Type.Optional(describe ? writeScopeShorthandSchema : bareWriteScopeSchema),
		readOnly: Type.Optional(
			Type.Boolean(d("Read-only step (auto-true for reviewer/explorer/independent)")),
		),
		refs: Type.Optional(
			Type.Array(
				Type.String({ minLength: 1 }),
				d(`Cross-wf deliverable refs: ${WF_REF_GRAMMAR} (default :brief; no independent)`),
			),
		),
		snapshotId: Type.Optional(
			Type.String({
				minLength: 1,
				...d('Bind "snap-*" snapshot to read-only Agent or { run } step'),
			}),
		),
		independent: Type.Optional(
			Type.Boolean(d('Clean-room read-only run: strips [BOARD]/refs, forces pipe="none" & fresh context')),
		),
		outputSchema: Type.Optional(
			stringMapSchema(
				Type.Unknown(),
				d('JSON Schema (object root) validated on deliver({ data })'),
			),
		),
	};
}

function makeAgentStepProps(describe: boolean, targetDescription?: string) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		...makeAgentStepBaseProps(describe, targetDescription),
		goal: Type.Optional(
			Type.String({
				minLength: 1,
				...d("Core objective (required unless independent=true)"),
			}),
		),
		title: Type.Optional(Type.String(d("Short step title (<=20 chars)"))),
		context: Type.Optional(Type.String(d("Extra facts not in [BOARD] or upstream pipe"))),
	};
}

const runCommandsSchema = Type.Unsafe<string | string[]>(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: MAX_RUN_COMMANDS,
		description: "0-token shell gate command(s) in wt/<wfId> (pass/fail; one command per item; no git push)",
	}),
);

const joinPolicySchema = Type.Union(
	[
		stringEnum(["all", "any", "settle"]),
		Type.Integer({ minimum: 1, maximum: MAX_GRAPH_NODES }),
	],
	{
		description:
			'Join policy: "all", "any", "settle" (wait all, >=1 pass), or K quorum; omit target & run for 0-token join',
	},
);

const wfNodeInputProps = {
	...makeAgentStepProps(
		true,
		'Member, pool, or department (composite node: manager runs internal sub-workflows in wt/<wfId>; no "owner"/"boss")',
	),
	run: Type.Optional(runCommandsSchema),
	join: Type.Optional(joinPolicySchema),
	pipe: Type.Optional(pipeSchema),
};

const wfCreateNodeInputProps = {
	...makeAgentStepProps(
		true,
		'Member, pool, or department (composite node: manager runs internal sub-workflows in wt/<wfId>; no "owner"/"boss")',
	),
	gate: Type.Optional(gateCommandsSchema),
	run: Type.Optional(runCommandsSchema),
	join: Type.Optional(joinPolicySchema),
	pipe: Type.Optional(pipeSchema),
};

type HiddenWfNodeCompat = {
	isolate?: boolean;
	contextMode?: ContextMode;
	integration?: "on-overlap" | "always" | "never";
	cancelRest?: boolean;
	onFail?: GraphJoinOnFailMode;
};

type HiddenWfCreateNodeCompat = HiddenWfNodeCompat & {
	use?: string;
};

const _wfNodeInputRawSchema = Type.Object(wfNodeInputProps, {
	description: 'Agent step ({ target, goal, ... }), 0-token shell gate ({ run }), or join gate ({ join }).',
});
export const wfNodeInputSchema = Type.Unsafe<WfNodeInput>(_wfNodeInputRawSchema) as ReturnType<
	typeof Type.Unsafe<WfNodeInput>
> & { properties: typeof _wfNodeInputRawSchema.properties };

// Preset fields inherit the exact same Agent step types as `nodes[id]` without repeating 10 field descriptions.
export const wfPresetSchema = Type.Object(
	{
		target: Type.Optional(Type.String({ minLength: 1 })),
		instructions: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Shared requirements prepended as [SHARED REQUIREMENTS] (kept on independent=true)",
			}),
		),
		context: Type.Optional(Type.String()),
		files: Type.Optional(Type.Array(Type.String())),
		refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_WORKFLOW_REFS })),
		readOnly: Type.Optional(Type.Boolean()),
		independent: Type.Optional(Type.Boolean()),
		contextMode: Type.Optional(bareContextModeSchema),
		pipe: Type.Optional(barePipeSchema),
		isolate: Type.Optional(Type.Boolean()),
		snapshotId: Type.Optional(Type.String({ minLength: 1 })),
		outputSchema: Type.Optional(stringMapSchema(Type.Unknown())),
	},
	{
		description: "Reusable Agent preset for nodes[id].use (no writeScope/run)",
	},
);

const _wfCreateNodeInputRawSchema = Type.Object(wfCreateNodeInputProps, {
	description: 'Agent step ({ target, goal, gate?, ... }), 0-token shell gate ({ run }), or join gate ({ join }).',
});
export const wfCreateNodeInputSchema = Type.Unsafe<WfCreateNodeInput>(_wfCreateNodeInputRawSchema) as ReturnType<
	typeof Type.Unsafe<WfCreateNodeInput>
> & { properties: typeof _wfCreateNodeInputRawSchema.properties };

const _wfUpdateNodeInputRawSchema = Type.Object(
	{
		delete: Type.Optional(
			Type.Boolean({
				description: "Set true to delete this waiting node from the workflow graph",
			}),
		),
		...wfNodeInputProps,
	},
	{
		description: 'Waiting node to add/patch ({ target, goal, ... } | { run } | { join }), or { delete: true } to remove.',
	},
);
export const wfUpdateNodeInputSchema = Type.Unsafe<WfUpdateNodeInput>(_wfUpdateNodeInputRawSchema) as ReturnType<
	typeof Type.Unsafe<WfUpdateNodeInput>
> & { properties: typeof _wfUpdateNodeInputRawSchema.properties };

export const wfEdgeObjectSchema = Type.Object({
	from: Type.String({ minLength: 1 }),
	to: Type.String({ minLength: 1 }),
	when: Type.Optional(
		stringEnum(["always", "pass", "fail"], {
			description: "Default: pass for verdict nodes, always for writers",
		}),
	),
	max: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_LOOP_BOUND,
			description: "Cycle bound (1..5)",
		}),
	),
	pipe: Type.Optional(barePipeSchema),
	ref: Type.Optional(Type.String({ minLength: 1, description: "Source output slice label" })),
	failFast: Type.Optional(
		Type.Boolean({
			description: "Cycle edge: cancel parallel siblings and re-enter immediately on fail",
		}),
	),
	drain: Type.Optional(
		Type.Boolean({
			description: "Cycle edge: re-enter rework on fail while read-only siblings finish and steer late findings",
		}),
	),
	group: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Shared cycle budget group id across loop edges",
		}),
	),
});

export const wfEdgeInputSchema = Type.Union([
	Type.String({
		minLength: 1,
		description: EDGE_DSL_GRAMMAR,
	}),
	wfEdgeObjectSchema,
]);

function flatEdgesSchema(description: string, describeItems = false) {
	return Type.Unsafe<string | Static<typeof wfEdgeInputSchema>[]>(
		Type.Array(
			Type.String({
				minLength: 1,
				...(describeItems ? { description: EDGE_DSL_GRAMMAR } : {}),
			}),
			{ description },
		),
	);
}

const outputSchema = Type.Unsafe<string | string[]>(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		description: "[graph] Explicit exit node id(s) (auto-inferred when omitted)",
	}),
);

const commonCreateWfProps = {
	nodes: Type.Optional(
		stringMapSchema(wfCreateNodeInputSchema, {
			description:
				"[graph] nodeId -> Agent | { run } | { join }. Disjoint subgraphs launch parallel wfs; connected steps share wt/<wfId> (writers serial or pass/fail-exclusive).",
		}),
	),
	edges: Type.Optional(
		flatEdgesSchema(
			'[graph] Directed edges (no "owner"). Default guard: pass from { run }/readOnly (use (always) to override), always from writers; cycles need max=1..5.',
			true,
		),
	),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Returned/blocked wfId for rework round N+1 on wt/<wfId> (omit edges to partial-patch)",
		}),
	),
	// TODO(evaluate): Mode 5 (`fromWfId` template cloning) is temporarily commented out from the model-facing schema
	// while we evaluate whether to re-introduce or remove it (0 uses observed in full runs).
	// fromWfId: Type.Optional(
	// 	Type.String({
	// 		minLength: 1,
	// 		description: 'Clone live/archived wfId as template into a new workflow (see get_wf section="templates")',
	// 	}),
	// ),
	title: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Workflow title (<=48 chars; on 1-node shortcut also sets the step title)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Workflow goal (graph: overall reference for all agents; 1-node shortcut: step goal)",
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "Shared context (graph: prepended to non-independent agents; 1-node: extra facts)",
		}),
	),
	parentWfId: Type.Optional(
		Type.String({ minLength: 1, description: "Explicit parent wfId (required if multiple active parents)" }),
	),
	preview: Type.Optional(
		Type.Boolean({
			description: "Dry-run compile & validate without creating workflows, worktrees, or dispatching tasks",
		}),
	),
};

type HiddenCreateWfTopCompat = {
	/** Explicit exit node id(s); auto-inferred from zero-out-degree nodes when omitted. */
	output?: string | string[];
	/** Reusable Agent presets referenced via `nodes[id].use` (kept for backward compatibility). */
	presets?: Record<string, WfPresetInput>;
	/** Auto-checkpoint uncommitted dept worktree changes before branching. */
	includeDeptChanges?: boolean;
	/** Git worktree isolation override for 1-node shortcut (write default: true). */
	isolate?: boolean;
	/** Session context policy override at idle boundary. */
	contextMode?: ContextMode;
	/** Temporarily hidden from model-facing schema — evaluate whether to re-introduce Mode 5 (`fromWfId`). */
	fromWfId?: string;
	/** Legacy alias for top-level `title` (kept silently for backwards compatibility). */
	name?: string;
};

const _bossCreateWfRawSchema = Type.Object({
	...commonCreateWfProps,
	...makeAgentStepBaseProps(
		false,
		'[single] "boss" (root goal), member, department, or pool (1-hop shortcut; accepts same step fields as nodes[id])',
	),
	gate: Type.Optional(bareGateCommandsSchema),
});
export const bossCreateWfParametersSchema = Type.Unsafe<BossCreateWfParams>(_bossCreateWfRawSchema) as ReturnType<
	typeof Type.Unsafe<BossCreateWfParams>
> & { properties: typeof _bossCreateWfRawSchema.properties };

const _memberCreateWfRawSchema = Type.Object({
	...commonCreateWfProps,
	...makeAgentStepBaseProps(
		false,
		"[single] Direct subordinate, dept, peer, or pool (1-hop shortcut; accepts same step fields as nodes[id])",
	),
	gate: Type.Optional(bareGateCommandsSchema),
});
export const memberCreateWfParametersSchema = Type.Unsafe<MemberCreateWfParams>(_memberCreateWfRawSchema) as ReturnType<
	typeof Type.Unsafe<MemberCreateWfParams>
> & { properties: typeof _memberCreateWfRawSchema.properties };

export type BossCreateWfParams = Omit<Static<typeof _bossCreateWfRawSchema>, "nodes"> & {
	nodes?: Record<string, WfCreateNodeInput>;
	/** Emergency bypass of sitting manager's direct-chain gate (kept for internal/legacy callers). */
	overrideManager?: boolean;
} & HiddenCreateWfTopCompat;
export type MemberCreateWfParams = Omit<Static<typeof _memberCreateWfRawSchema>, "nodes"> & {
	nodes?: Record<string, WfCreateNodeInput>;
} & HiddenCreateWfTopCompat;
export type WfNodeInput = Static<typeof _wfNodeInputRawSchema> & HiddenWfNodeCompat;
export type WfCreateNodeInput = Static<typeof _wfCreateNodeInputRawSchema> & HiddenWfCreateNodeCompat;
export type WfUpdateNodeInput = Static<typeof _wfUpdateNodeInputRawSchema> & HiddenWfNodeCompat;
export type WfPresetInput = Static<typeof wfPresetSchema>;
export type WfEdgeObjectInput = Static<typeof wfEdgeObjectSchema>;
export type WfEdgeInput = Static<typeof wfEdgeInputSchema>;

/** Validated, compile-time Agent preset ready to expand into referencing nodes. */
export interface NormalizedWfPreset {
	target?: string;
	instructions?: string;
	context?: string;
	files?: string[];
	refs?: string[];
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: ContextMode;
	pipe?: GraphPipeMode;
	isolate?: boolean;
	snapshotId?: string;
	outputSchema?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// update_wf / finish_wf / get_wf schemas
// ---------------------------------------------------------------------------

export const REBIND_EFFECTIVE_MODES = ["handoff", "next_attempt", "now"] as const;
export type RebindEffectiveMode = (typeof REBIND_EFFECTIVE_MODES)[number];

const commonUpdateWfProps = {
	nodeId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Agent node id to amend or rebind (auto-binds when unambiguous)",
		}),
	),
	target: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Rebind agent node to a new executor (member, pool, or department) in place (waiting/running/failed/blocked/done)",
		}),
	),
	effective: Type.Optional(
		stringEnum([...REBIND_EFFECTIVE_MODES], {
			description:
				'Rebind timing on running node: "handoff"=graceful wrap-up (default), "next_attempt"=after current run, "now"=immediate cutover',
		}),
	),
	handoffNote: Type.Optional(
		Type.String({
			description: "Concise handoff note for outgoing and incoming executors on target rebind",
		}),
	),
	title: Type.Optional(
		Type.String({ description: "New step title <=20 chars, or workflow title <=48 chars in graph edit (empty clears)" }),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "New core objective (in graph edit with nodes, shown as [WORKFLOW GOAL] to added/patched agent nodes)",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "New read-only paths ([] clears)" })),
	writeScope: Type.Optional(writeScopeShorthandSchema),
	context: Type.Optional(
		Type.String({
			description:
				"New extra facts (in graph edit with nodes, prepended to added/patched non-independent agent nodes; empty clears on single-node edit)",
		}),
	),
	refs: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			maxItems: MAX_WORKFLOW_REFS,
			description: `Cross-wf deliverable refs: ${WF_REF_GRAMMAR} (default :brief; [] clears; no independent)`,
		}),
	),
	extendCycles: Type.Optional(
		Type.Union(
			[
				Type.Integer({ minimum: 1, maximum: MAX_LOOP_BOUND }),
				stringMapSchema(Type.Integer({ minimum: 1, maximum: MAX_LOOP_BOUND })),
			],
			{
				description: 'Add 1..5 extra loop iterations (integer or { "from -> to": 1..5 }); auto-resumes loop-blocked wf',
			},
		),
	),
	nodes: Type.Optional(
		Type.Unsafe<Record<string, WfUpdateNodeInput | null>>(
			stringMapSchema(wfUpdateNodeInputSchema, {
				description:
					'[graph edit, single wfId] Add/patch waiting nodes or set { delete: true } to remove (1-node shortcut id is "step"; running/done stay intact)',
			}),
		),
	),
	edges: Type.Optional(
		flatEdgesSchema(
			"[graph edit, single wfId] Full revised Arrow DSL edge list (same grammar as create_wf.edges; mutually exclusive with addEdges/removeEdges)",
		),
	),
	addEdges: Type.Optional(
		flatEdgesSchema(
			'[graph edit, single wfId] Incrementally add Arrow DSL edge(s) (e.g. ["step -> check", "check -> step (fail, max=2)"])',
		),
	),
	removeEdges: Type.Optional(
		flatEdgesSchema('[graph edit, single wfId] Incrementally remove existing edge(s) matching "from -> to [(when)]"'),
	),
	output: Type.Optional(outputSchema),
	preview: Type.Optional(
		Type.Boolean({
			description: "[graph edit] Dry-run validate & preview revised graph without mutating state",
		}),
	),
};

const updateWfTargetSchema = (description: string) =>
	Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })], {
		description,
	});

export const bossUpdateWfParametersSchema = Type.Object({
	wfId: updateWfTargetSchema(
		'Running, awaiting_settlement, or loop-blocked wfId (or Boss root / "<wfId>/<nodeId>" / array for batch patch)',
	),
	...commonUpdateWfProps,
	overrideManager: Type.Optional(
		Type.Boolean({ description: "Emergency bypass of sitting manager's direct-chain gate" }),
	),
});

export const memberUpdateWfParametersSchema = Type.Object({
	wfId: updateWfTargetSchema(
		'Running, awaiting_settlement, or loop-blocked wfId you own (or "<wfId>/<nodeId>" / array for batch patch)',
	),
	...commonUpdateWfProps,
});
export type BossUpdateWfParams = Static<typeof bossUpdateWfParametersSchema>;
export type MemberUpdateWfParams = Static<typeof memberUpdateWfParametersSchema>;

const finishItemBossSchema = Type.Object({
	wfId: Type.String({ minLength: 1 }),
	outcome: Type.Optional(
		stringEnum(["done", "cancelled"], {
			description: "Per-item outcome (overrides top-level outcome for this entry)",
		}),
	),
	summary: Type.Optional(Type.String()),
	merge: Type.Optional(Type.Boolean()),
	exportBranch: Type.Optional(
		Type.String({
			description: "Export accepted pipeline worktree onto a new standalone local branch without touching root HEAD (mutually exclusive with merge: true)",
		}),
	),
	dropIgnored: Type.Optional(
		Type.Boolean({
			description: "Discard gitignored build artifacts (e.g. dist/) in the worktree during cleanup",
		}),
	),
	strategy: Type.Optional(stringEnum(["squash", "no-ff", "linear"])),
	message: Type.Optional(Type.String()),
});

const finishItemMemberSchema = Type.Object({
	wfId: Type.String({ minLength: 1 }),
	outcome: Type.Optional(
		stringEnum(["done", "cancelled"], {
			description: "Per-item outcome (overrides top-level outcome for this entry)",
		}),
	),
	summary: Type.Optional(Type.String()),
	merge: Type.Optional(Type.Boolean()),
	dropIgnored: Type.Optional(
		Type.Boolean({
			description: "Discard gitignored build artifacts (e.g. dist/) in the worktree during cleanup",
		}),
	),
});

export const bossFinishWfParametersSchema = Type.Object({
	wfId: Type.Optional(Type.String({ description: "Single wfId (or Boss root wfId)" })),
	items: Type.Optional(
		Type.Array(finishItemBossSchema, {
			minItems: 1,
			description: "Batch entries with per-item outcome/summary/merge/exportBranch/dropIgnored/strategy/message (subordinates settle before Boss root)",
		}),
	),
	outcome: Type.Optional(
		stringEnum(["done", "cancelled"], {
			description: "done (default: accept/merge/export) or cancelled (abort and drop worktree)",
		}),
	),
	summary: Type.Optional(Type.String({ description: "Closing summary or cancellation reason" })),
	merge: Type.Optional(
		Type.Boolean({
			description: "done: merge pipeline worktree (wt/<wfId>) or exact department delivery units (dept-*, keeping dept worktree open)",
		}),
	),
	exportBranch: Type.Optional(
		Type.String({
			description: "done: export accepted pipeline worktree commits onto a new standalone local branch (e.g. 'feat/topic-slug') based on its baseline without modifying the current root branch, then clean up the worktree and settle as completed (mutually exclusive with merge: true; ideal for isolated 1-task-1-branch deliveries)",
		}),
	),
	dropIgnored: Type.Optional(
		Type.Boolean({
			description: "done: discard gitignored build artifacts (e.g. dist/ created by build gates) in the worktree during merge/export/settle cleanup instead of keeping the worktree for them",
		}),
	),
	strategy: Type.Optional(
		stringEnum(["squash", "no-ff", "linear"], {
			description: "merge/exportBranch: root defaults to squash (or linear to keep commits linearly, or no-ff when no other dept units coexist); nested dept defaults to no-ff (or linear when other units coexist)",
		}),
	),
	message: Type.Optional(Type.String({ description: "merge/exportBranch: custom commit message" })),
	preview: Type.Optional(
		Type.Boolean({
			description: "Dry-run read-only settlement, merge, or exportBranch preview (layered diff stats, verification/reviewer checks, base drift, conflict simulation, excluded dept deliveries) without mutating Git or workflow state",
		}),
	),
});

export const memberFinishWfParametersSchema = Type.Object({
	wfId: Type.Optional(Type.String({ description: "Single wfId you own" })),
	items: Type.Optional(
		Type.Array(finishItemMemberSchema, {
			minItems: 1,
			description: "Batch entries with per-item outcome/summary/merge/dropIgnored",
		}),
	),
	outcome: Type.Optional(
		stringEnum(["done", "cancelled"], {
			description: "done (default) or cancelled (abort and drop worktree)",
		}),
	),
	summary: Type.Optional(Type.String({ description: "Closing summary or cancellation reason" })),
	merge: Type.Optional(
		Type.Boolean({
			description: "done: merge each pipeline worktree or nested child-department delivery into your dept branch",
		}),
	),
	dropIgnored: Type.Optional(
		Type.Boolean({
			description: "done: discard gitignored build artifacts (e.g. dist/ created by build gates) in the worktree during merge/settle cleanup instead of keeping the worktree for them",
		}),
	),
	preview: Type.Optional(
		Type.Boolean({
			description: "Dry-run read-only settlement & merge preview without mutating Git or workflow state",
		}),
	),
});

export type BossFinishWfParams = Static<typeof bossFinishWfParametersSchema>;
export type MemberFinishWfParams = Static<typeof memberFinishWfParametersSchema>;

export const GET_WF_INCLUDE_VALUES = ["deliverables", "diff", "integration"] as const;
export type GetWfIncludeItem = (typeof GET_WF_INCLUDE_VALUES)[number];

export const GET_WF_DETAIL_VALUES = ["compact", "standard", "full"] as const;
export type GetWfDetailLevel = (typeof GET_WF_DETAIL_VALUES)[number];

export const GET_WF_MIN_MAX_CHARS = 400;
export const GET_WF_MAX_MAX_CHARS = 32_000;

export type GetWfSection =
	| "all"
	| "assigned"
	| "changes"
	| "plan"
	| "ready"
	| "decisions"
	| "profiles"
	| "capabilities"
	| "templates";

/** Minimal 4-param `get_wf` schema for leaf roles (`worker` / `reviewer` / `explorer`). */
const _leafGetWfRawSchema = Type.Object({
	wfId: Type.Optional(
		Type.String({
			description: 'Inspect one visible workflow ("wf-xxxx") or single node ("wf-xxxx/<nodeId>"); omit to list your current/queued tasks',
		}),
	),
	detail: Type.Optional(
		stringEnum([...GET_WF_DETAIL_VALUES], {
			description: 'Verbosity: "compact", "standard" (default), or "full"',
		}),
	),
	deliverables: Type.Optional(
		Type.Boolean({
			description: "Include deliverable bodies and structured fields",
		}),
	),
	format: Type.Optional(
		stringEnum(["text", "json"], {
			description: 'Output format: "text" (default) or "json" (structured object in codemode)',
		}),
	),
});

export const leafGetWfParametersSchema = Type.Unsafe<MemberGetWfParams>(_leafGetWfRawSchema) as ReturnType<
	typeof Type.Unsafe<MemberGetWfParams>
> & { properties: typeof _leafGetWfRawSchema.properties };

const _ownerGetWfRawSchema = Type.Object({
	wfId: Type.Optional(
		Type.String({
			description: 'Inspect one workflow ("wf-xxxx") or single node ("wf-xxxx/<nodeId>"); omit for overview',
		}),
	),
	section: Type.Optional(
		stringEnum(["decisions", "profiles"], {
			description:
				'Without wfId: omit for active workflow list, "decisions" (triage dashboard: capacity, blockers, ready deliveries, recent changes), or "profiles" (member history & familiar modules; detail="full" expands)',
		}),
	),
	detail: Type.Optional(
		stringEnum([...GET_WF_DETAIL_VALUES], {
			description: 'Verbosity: "compact", "standard" (default), or "full"',
		}),
	),
	deliverables: Type.Optional(
		Type.Boolean({
			description: "Include deliverable bodies and structured fields",
		}),
	),
	format: Type.Optional(
		stringEnum(["text", "json"], {
			description: 'Output format: "text" (default) or "json" (structured object in codemode)',
		}),
	),
});

/** Isomorphic 5-param `get_wf` schema for orchestrators (`boss` and sitting `manager`). */
export const ownerGetWfParametersSchema = Type.Unsafe<BossGetWfParams>(_ownerGetWfRawSchema) as ReturnType<
	typeof Type.Unsafe<BossGetWfParams>
> & { properties: typeof _ownerGetWfRawSchema.properties };

export const bossGetWfParametersSchema = ownerGetWfParametersSchema;
export const memberGetWfParametersSchema = ownerGetWfParametersSchema;

/**
 * Full internal parameter shape accepted by `OrdonRuntime.getWfText` and disk readers (retains legacy internal
 * fields alongside the slimmed model-facing `ownerGetWfParametersSchema` / `leafGetWfParametersSchema`).
 */
export interface BossGetWfParams {
	wfId?: string;
	wfIds?: string[];
	section?: GetWfSection;
	member?: string;
	module?: string;
	format?: "text" | "json" | "definition";
	detail?: GetWfDetailLevel;
	maxChars?: number;
	include?: GetWfIncludeItem[];
	deliverables?: boolean;
}
export type MemberGetWfParams = BossGetWfParams;

/**
 * Pre-validation compatibility & self-healing shim for `get_wf`:
 * - self-heals `detail: "json"` -> `format: "json"` and `detail: "definition"` -> `detail: "full"`;
 * - maps legacy `include: ["deliverables"]` -> `deliverables: true`;
 * - maps legacy `section: "assigned" | "all"` -> omitted default overview, and `section: "ready" | "changes"` -> `"decisions"`.
 */
export function prepareGetWfArguments(
	args: unknown,
	options: { leaf?: boolean } = {},
): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return args as Record<string, unknown>;
	}
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	if (typeof out.detail === "string") {
		const d = out.detail.trim().toLowerCase();
		if (d === "json") {
			if (out.format === undefined) out.format = "json";
			delete out.detail;
		} else if (d === "definition") {
			out.detail = "full";
		}
	}
	if (Array.isArray(out.include)) {
		if (out.include.includes("deliverables") && out.deliverables === undefined) {
			out.deliverables = true;
		}
		const nonDeliverables = out.include.filter((item) => item !== "deliverables");
		if (nonDeliverables.length === 0) delete out.include;
	}
	if (typeof out.section === "string") {
		const sec = out.section.trim().toLowerCase();
		if (sec === "assigned" || sec === "all") {
			delete out.section;
		} else if (sec === "plan") {
			delete out.section;
			if (!options.leaf && out.detail === undefined) out.detail = "full";
		} else if (sec === "ready" || sec === "changes") {
			if (options.leaf) delete out.section;
			else out.section = "decisions";
		} else if (options.leaf) {
			delete out.section;
		}
	}
	return out;
}

/**
 * Codemode programmatic output schema for `get_wf`:
 * - `format: "text"` resolves to a string
 * - `format: "json"` / `"definition"` resolves directly to the parsed JSON object (no `JSON.parse` needed in codemode)
 * Direct model calls continue to receive `content: [{ type: "text", text }]` unchanged.
 */
export const getWfOutputSchema = Type.Union([
	Type.String(),
	stringMapSchema(Type.Unknown()),
]);

// ---------------------------------------------------------------------------
// Single-source tool descriptions for wf-* tools (Boss & Manager isomorphic)
// ---------------------------------------------------------------------------

export type WfToolScope = "boss" | "member";

export function createWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	const noun = scope === "boss" ? "one-shot workflow(s)" : "department workflow(s)";
	const shortcutNote =
		scope === "boss"
			? 'root goal (target="boss") or standalone 1-hop dispatch'
			: "standalone 1-hop dispatch (direct report/department/peer/pool)";
	const snippetPrefix = scope === "boss" ? "Launch/rework workflows" : "Launch/rework department workflows";
	const snippetTail = scope === "boss" ? " (target='boss' for root)" : "";
	return {
		description:
			`[model-only] Launch ${noun}: default { nodes, edges? } graph (no "owner"/"boss" nodes; connected steps share one wt/<wfId> with 0 superior wake-ups, disjoint subgraphs launch parallel workflows; targets may be member, pool, or composite department; pass gate: [...] on an Agent step for an auto max=2 check loop; amend mid-flight via update_wf), rework a returned/blocked wfId on wt/<wfId>, or use the 1-node shortcut { target, goal, ... } only for ${shortcutNote} needing no downstream check or review.`,
		promptSnippet: `${snippetPrefix}: default { nodes, edges } graph (gate: [...] shorthand, work->check { run }, work->eval, fail-back loops, parallel/join, composite depts) or 1-node { target, goal } shortcut${snippetTail}; adapt mid-flight via update_wf.`,
	};
}

// ---------------------------------------------------------------------------
// Pre-validation argument shims (`prepareArguments`) for flat array/object schemas
// ---------------------------------------------------------------------------

const ALLOWED_EDGE_OBJECT_KEYS = new Set([
	"from",
	"to",
	"when",
	"max",
	"pipe",
	"ref",
	"failFast",
	"drain",
	"group",
	"loopGroup",
]);
const VALID_EDGE_OUTCOMES = new Set(["always", "pass", "fail"]);

function edgeObjectToArrowDsl(raw: Record<string, unknown>): string | undefined {
	for (const k of Object.keys(raw)) {
		if (!ALLOWED_EDGE_OBJECT_KEYS.has(k)) return undefined;
	}
	if (typeof raw.from !== "string" || !raw.from.trim()) return undefined;
	if (typeof raw.to !== "string" || !raw.to.trim()) return undefined;
	if (raw.when !== undefined && (typeof raw.when !== "string" || !VALID_EDGE_OUTCOMES.has(raw.when.trim()))) {
		return undefined;
	}
	if (
		raw.max !== undefined &&
		(typeof raw.max !== "number" || !Number.isInteger(raw.max) || raw.max < 1 || raw.max > MAX_LOOP_BOUND)
	) {
		return undefined;
	}
	if (raw.pipe !== undefined && (typeof raw.pipe !== "string" || !VALID_PIPE_MODES.has(raw.pipe))) {
		return undefined;
	}
	if (raw.ref !== undefined && (typeof raw.ref !== "string" || !raw.ref.trim())) return undefined;
	if (raw.failFast !== undefined && typeof raw.failFast !== "boolean") return undefined;
	if (raw.drain !== undefined && typeof raw.drain !== "boolean") return undefined;
	if (raw.group !== undefined && raw.loopGroup !== undefined && raw.group !== raw.loopGroup) {
		return undefined;
	}
	const rawGroup = raw.group ?? raw.loopGroup;
	if (rawGroup !== undefined && (typeof rawGroup !== "string" || !rawGroup.trim())) return undefined;

	let fromExpr = raw.from.trim();
	const cleanRef = typeof raw.ref === "string" ? raw.ref.trim() : "";
	if (cleanRef) {
		if (fromExpr.startsWith("{") && fromExpr.endsWith("}")) {
			const parts = fromExpr
				.slice(1, -1)
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
				.map((ep) => (ep.includes("#") || ep.includes("/") ? ep : `${ep}#${cleanRef}`));
			fromExpr = `{${parts.join(", ")}}`;
		} else if (!fromExpr.includes("#") && !fromExpr.includes("/")) {
			fromExpr = `${fromExpr}#${cleanRef}`;
		}
	}

	const mods: string[] = [];
	if (typeof raw.when === "string" && raw.when.trim()) mods.push(raw.when.trim());
	if (typeof raw.max === "number") mods.push(`max=${raw.max}`);
	if (typeof raw.pipe === "string") mods.push(`pipe=${raw.pipe}`);
	if (raw.failFast === true) mods.push("failFast");
	else if (raw.failFast === false) mods.push("failFast=false");
	if (raw.drain === true) mods.push("drain");
	else if (raw.drain === false) mods.push("drain=false");
	if (typeof rawGroup === "string" && rawGroup.trim()) mods.push(`group=${rawGroup.trim()}`);

	const suffix = mods.length > 0 ? ` (${mods.join(", ")})` : "";
	return `${fromExpr} -> ${raw.to.trim()}${suffix}`;
}

function normalizeEdgeInputForSchema(raw: unknown): unknown {
	if (typeof raw === "string") {
		return [raw];
	}
	if (!Array.isArray(raw)) return raw;
	let changed = false;
	const next = raw.map((item) => {
		if (item && typeof item === "object" && !Array.isArray(item)) {
			const dsl = edgeObjectToArrowDsl(item as Record<string, unknown>);
			if (dsl !== undefined) {
				changed = true;
				return dsl;
			}
		}
		return item;
	});
	return changed ? next : raw;
}

function normalizeNodeMapForSchema(rawNodes: unknown, convertNullToDelete: boolean): unknown {
	if (!rawNodes || typeof rawNodes !== "object" || Array.isArray(rawNodes)) return rawNodes;
	const rec = rawNodes as Record<string, unknown>;
	let changed = false;
	const next: Record<string, unknown> = {};
	for (const [nodeId, def] of Object.entries(rec)) {
		if (def === null && convertNullToDelete) {
			changed = true;
			next[nodeId] = { delete: true };
			continue;
		}
		if (def && typeof def === "object" && !Array.isArray(def)) {
			const nodeRec = def as Record<string, unknown>;
			const coerceRun = typeof nodeRec.run === "string" && nodeRec.run.length > 0;
			const coerceGate = typeof nodeRec.gate === "string" && nodeRec.gate.length > 0;
			if (coerceRun || coerceGate) {
				changed = true;
				next[nodeId] = {
					...nodeRec,
					...(coerceRun ? { run: [nodeRec.run] } : {}),
					...(coerceGate ? { gate: [nodeRec.gate] } : {}),
				};
				continue;
			}
		}
		next[nodeId] = def;
	}
	return changed ? next : rawNodes;
}

const SINGLE_AGENT_SINKABLE_KEYS = [
	"writeScope",
	"files",
	"readOnly",
	"independent",
	"refs",
	"snapshotId",
	"outputSchema",
	"gate",
] as const;

/**
 * Pre-validation shim for `create_wf` (`ToolDefinition.prepareArguments`):
 * - keeps the LLM-facing JSON Schema flat (`string[]` for `edges`/`run`/`gate`/`output`) while
 *   accepting bare-string shorthands (`edges: "a -> b"`, `run: "cmd"`, `gate: "cmd"`, `output: "end"`)
 *   and legacy edge objects (`{ from, to, ... }`);
 * - when `nodes` contains exactly one Agent step (no top-level `target`/`fromWfId`), auto-sinks
 *   unambiguous top-level step fields (`writeScope`, `files`, `readOnly`, `independent`, `refs`,
 *   `snapshotId`, `outputSchema`, `gate`) into that sole Agent node if unset there.
 */
export function prepareCreateWfArguments<T = BossCreateWfParams>(args: unknown): T {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args as T;
	const rec = args as Record<string, unknown>;
	let nodes = normalizeNodeMapForSchema(rec.nodes, false);
	const edges = rec.edges !== undefined ? normalizeEdgeInputForSchema(rec.edges) : undefined;
	const output =
		typeof rec.output === "string" && rec.output.length > 0 ? [rec.output] : rec.output;
	const topGate = typeof rec.gate === "string" && rec.gate.length > 0 ? [rec.gate] : rec.gate;

	let sunkKeys: string[] | undefined;
	if (
		nodes &&
		typeof nodes === "object" &&
		!Array.isArray(nodes) &&
		rec.target === undefined &&
		rec.fromWfId === undefined
	) {
		const nodeMap = nodes as Record<string, unknown>;
		const agentIds: string[] = [];
		for (const [id, def] of Object.entries(nodeMap)) {
			if (!def || typeof def !== "object" || Array.isArray(def)) continue;
			const d = def as Record<string, unknown>;
			const isRun = d.run !== undefined;
			const isPureJoin = d.run === undefined && d.target === undefined && d.join !== undefined;
			if (!isRun && !isPureJoin) agentIds.push(id);
		}
		if (agentIds.length === 1) {
			const soleId = agentIds[0]!;
			const soleDef = nodeMap[soleId] as Record<string, unknown>;
			const additions: Record<string, unknown> = {};
			for (const key of SINGLE_AGENT_SINKABLE_KEYS) {
				const topVal = key === "gate" ? topGate : rec[key];
				if (topVal !== undefined && soleDef[key] === undefined) {
					additions[key] = topVal;
					(sunkKeys ??= []).push(key);
				}
			}
			if (sunkKeys && sunkKeys.length > 0) {
				nodes = {
					...nodeMap,
					[soleId]: { ...soleDef, ...additions },
				};
			}
		}
	}

	if (
		nodes === rec.nodes &&
		(edges === undefined || edges === rec.edges) &&
		output === rec.output &&
		topGate === rec.gate &&
		!sunkKeys
	) {
		return args as T;
	}
	const out: Record<string, unknown> = {
		...rec,
		...(nodes !== rec.nodes ? { nodes } : {}),
		...(edges !== undefined && edges !== rec.edges ? { edges } : {}),
		...(output !== rec.output ? { output } : {}),
		...(topGate !== rec.gate ? { gate: topGate } : {}),
	};
	if (sunkKeys) {
		for (const key of sunkKeys) delete out[key];
	}
	return out as T;
}

/**
 * Pre-validation shim for `update_wf` (`ToolDefinition.prepareArguments`):
 * keeps the LLM-facing JSON Schema 100% flat (`string[]` for `edges`/`addEdges`/`removeEdges`/`output`
 * and pure `object` for `nodes[id]`) while seamlessly accepting bare strings, legacy edge objects,
 * and `nodes: { id: null }` deletions.
 */
export function prepareUpdateWfArguments<T = BossUpdateWfParams>(args: unknown): T {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args as T;
	const rec = args as Record<string, unknown>;
	const nodes = normalizeNodeMapForSchema(rec.nodes, true);
	const edges = rec.edges !== undefined ? normalizeEdgeInputForSchema(rec.edges) : undefined;
	const addEdges = rec.addEdges !== undefined ? normalizeEdgeInputForSchema(rec.addEdges) : undefined;
	const removeEdges = rec.removeEdges !== undefined ? normalizeEdgeInputForSchema(rec.removeEdges) : undefined;
	const output =
		typeof rec.output === "string" && rec.output.length > 0 ? [rec.output] : rec.output;
	if (
		nodes === rec.nodes &&
		(edges === undefined || edges === rec.edges) &&
		(addEdges === undefined || addEdges === rec.addEdges) &&
		(removeEdges === undefined || removeEdges === rec.removeEdges) &&
		output === rec.output
	) {
		return args as T;
	}
	return {
		...rec,
		...(nodes !== rec.nodes ? { nodes } : {}),
		...(edges !== undefined && edges !== rec.edges ? { edges } : {}),
		...(addEdges !== undefined && addEdges !== rec.addEdges ? { addEdges } : {}),
		...(removeEdges !== undefined && removeEdges !== rec.removeEdges ? { removeEdges } : {}),
		...(output !== rec.output ? { output } : {}),
	} as T;
}

export function updateWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	const targetOwner = scope === "boss" ? "running workflow node(s) or Boss root" : "running workflow node(s) you own";
	return {
		description:
			`[model-only] Amend ${targetOwner} in-flight without rebuilding: patch node fields/refs, rebind an agent node to a new target (preserving wt/<wfId> & history), evolve topology on running or awaiting_settlement workflows (nodes/addEdges/removeEdges), or extend loop budgets via extendCycles. Supports a single wfId, "<wfId>/<nodeId>", or an array of wfIds for batch patches; use create_wf({ wfId, ... }) for round N+1 rework.`,
		promptSnippet:
			scope === "boss"
				? "Amend running node(s)/Boss root, rebind a node target (handoff/next_attempt/now), evolve running or awaiting_settlement topology, or extend loop cycles."
				: "Amend running node(s), rebind a node target (handoff/next_attempt/now), evolve running or awaiting_settlement topology, or extend loop cycles you own.",
	};
}

export function finishWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	return scope === "boss"
		? {
				description:
					"[model-only] Settle/merge returned workflows (pipeline worktrees and standing department deliveries, auto-isolating only the target workflow's units), export a pipeline worktree to a standalone branch (exportBranch, ideal for 1-bug-1-PR), preview read-only (preview: true), cancel running/blocked workflows, or close Boss root.",
				promptSnippet: "Settle/merge/exportBranch (or preview) workflows & dept deliveries, cancel workflows, or close Boss root.",
			}
		: {
				description:
					"[model-only] Settle/merge returned workflows (including nested child-department deliveries) into your department branch, preview merges read-only (preview: true), or cancel workflows you own.",
				promptSnippet: "Settle/merge (or preview) or cancel workflows you own.",
			};
}

export function getWfToolDocs(scope: WfToolScope | "leaf"): { description: string; promptSnippet: string } {
	if (scope === "leaf") {
		return {
			description:
				"[model + codemode] Inspect your current/queued tasks or one visible workflow/node via wfId (set deliverables=true for bodies; codemode: tools.getWf(...)).",
			promptSnippet: "Inspect your tasks or one visible workflow/node (wfId, detail, deliverables, format).",
		};
	}
	return scope === "boss"
		? {
				description:
					'[model + codemode] Inspect active workflows, one wfId/node, triage dashboard (section="decisions"), or member profiles & familiar modules (section="profiles"); codemode: tools.getWf(...).',
				promptSnippet: "Inspect workflows, triage dashboard (decisions), or member profiles.",
			}
		: {
				description:
					'[model + codemode] Inspect owned/visible workflows, one wfId/node, department triage dashboard (section="decisions"), or visible member profiles (section="profiles"); codemode: tools.getWf(...).',
				promptSnippet: "Inspect department workflows, triage dashboard (decisions), or visible member profiles.",
			};
}

// ---------------------------------------------------------------------------
// Strict forbidden legacy/unknown parameter rejection
// ---------------------------------------------------------------------------

const FORBIDDEN_CREATE_WF_KEYS: Readonly<Record<string, string>> = {
	items:
		'Legacy "items" batch form is removed; use nodes: { id: { target, goal, ... } } — disconnected nodes or subgraphs automatically launch as independent parallel workflows.',
	options:
		'Legacy "options" wrapper is removed; place title, context, parentWfId, isolate, contextMode, independent, and overrideManager directly at top level or inside nodes[nodeId].',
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
	tasks: 'Use "nodes" ({ id: { target, goal, ... } }) instead of legacy "tasks".',
	parentTaskId: 'Use "parentWfId" instead of "parentTaskId".',
	taskId: 'Use "wfId" instead of "taskId".',
	taskIds: 'Use "nodes" in create_wf (or "items" in finish_wf) instead of "taskIds".',
};

const TOP_SINGLE_ONLY_KEYS = [
	"target",
	"files",
	"writeScope",
	"readOnly",
	"refs",
	"isolate",
	"snapshotId",
	"contextMode",
	"independent",
	"outputSchema",
	"gate",
] as const;

export const WORKFLOW_GOAL_HEADER =
	"[WORKFLOW GOAL — overall objective for reference; complete only your assigned step goal]";

/**
 * Layer workflow-level `goal` and `context` onto Agent nodes in a `nodes` graph:
 * - when `inheritSingleAgentGoal` is enabled and the graph has exactly 1 Agent node whose own `goal`
 *   was omitted, inherit `topGoal` directly as that sole Agent node's `goal` (without duplicating it
 *   into `context`);
 * - otherwise `goal` is prepended with `WORKFLOW_GOAL_HEADER` to ALL Agent nodes (including `independent: true`);
 * - `context` is prepended ONLY to non-`independent` Agent nodes (preserving clean-room isolation);
 * - `{ run }` and pure `{ join }` nodes are skipped untouched.
 */
export function applyWorkflowTopSharedContext(
	nodes: Record<string, GraphNodeInput>,
	shared: { goal?: string; context?: string },
	options: { inheritSingleAgentGoal?: boolean } = {},
): Record<string, GraphNodeInput> {
	const topGoal = shared.goal?.trim() || undefined;
	const topContext = shared.context?.trim() || undefined;
	if (!topGoal && !topContext) return nodes;
	const entries = Object.entries(nodes);
	let singleAgentId: string | undefined;
	if (options.inheritSingleAgentGoal && topGoal) {
		const agentIds: string[] = [];
		for (const [id, node] of entries) {
			const isRun = node.run !== undefined;
			const isPureJoin = node.run === undefined && node.target === undefined && node.join !== undefined;
			if (!isRun && !isPureJoin) agentIds.push(id);
		}
		if (agentIds.length === 1) singleAgentId = agentIds[0];
	}
	const goalBlock = topGoal ? `${WORKFLOW_GOAL_HEADER}\n${topGoal}` : undefined;
	const out: Record<string, GraphNodeInput> = Object.create(null);
	for (const [id, node] of entries) {
		const isRun = node.run !== undefined;
		const isPureJoin = node.run === undefined && node.target === undefined && node.join !== undefined;
		if (isRun || isPureJoin) {
			out[id] = node;
			continue;
		}
		const inheritedGoal = topGoal && id === singleAgentId && !node.goal?.trim() ? topGoal : undefined;
		const existing = node.context?.trim() ?? "";
		const segments: string[] = [];
		if (goalBlock && !inheritedGoal && !existing.includes(goalBlock)) segments.push(goalBlock);
		if (topContext && node.independent !== true && !existing.includes(topContext)) segments.push(topContext);
		if (existing) segments.push(existing);
		const merged = segments.join("\n\n") || undefined;
		out[id] = {
			...node,
			...(inheritedGoal ? { goal: inheritedGoal } : {}),
			...(merged !== undefined ? { context: merged } : {}),
		};
	}
	return out;
}

function normalizeGateCommands(nodeId: string, rawGate: unknown): string[] {
	const list = typeof rawGate === "string" ? [rawGate] : Array.isArray(rawGate) ? rawGate : null;
	if (!list || list.length === 0) {
		throw new Error(
			`Node "${nodeId}": gate must be a non-empty command string or array of 1..${MAX_RUN_COMMANDS} commands.`,
		);
	}
	if (list.length > MAX_RUN_COMMANDS) {
		throw new Error(`Node "${nodeId}": gate accepts at most ${MAX_RUN_COMMANDS} commands (got ${list.length}).`);
	}
	const out: string[] = [];
	for (const item of list) {
		if (typeof item !== "string" || !item.trim()) {
			throw new Error(`Node "${nodeId}": gate commands must be non-empty strings.`);
		}
		out.push(item.trim());
	}
	return out;
}

function allocateGateNodeId(baseId: string, taken: ReadonlySet<string>): string {
	const prefix = baseId.slice(0, 42);
	let cand = `${prefix}_gate`;
	if (!taken.has(cand)) return cand;
	for (let i = 2; i < 1000; i += 1) {
		cand = `${prefix.slice(0, 42 - String(i).length)}_gate${i}`;
		if (!taken.has(cand)) return cand;
	}
	return `${prefix.slice(0, 38)}_gate_${Date.now() % 1000}`;
}

/**
 * Expand `gate: string | string[]` shorthand on Agent nodes into companion 0-token `{ run }` gate nodes:
 * - creates `<nodeId>_gate: { run: commands }`;
 * - adds `<nodeId> -> <nodeId>_gate` (guarded by `pass` when `<nodeId>` already routes explicitly on `pass`/`fail`,
 *   otherwise unconditional so plain writers do not gain a verdict requirement) and
 *   `<nodeId>_gate -> <nodeId> (fail, max=2)`;
 * - rewires any existing non-`fail` outgoing edges from `<nodeId>` to depart from `<nodeId>_gate` instead
 *   (preserving implicit shared `max` loop-group budgets and updating explicit `output` references from
 *   `<nodeId>` to `<nodeId>_gate`).
 */
export function expandAgentGates(
	nodes: Record<string, GraphNodeInput>,
	edges: readonly GraphEdgeInput[],
	output?: readonly string[],
): {
	nodes: Record<string, GraphNodeInput>;
	edges: GraphEdgeInput[];
	output?: string[];
	expanded: boolean;
} {
	const entries = Object.entries(nodes);
	if (!entries.some(([, def]) => def.gate !== undefined)) {
		return {
			nodes,
			edges: [...edges],
			...(output ? { output: [...output] } : {}),
			expanded: false,
		};
	}
	const takenIds = new Set<string>(Object.keys(nodes));
	const gatedNodes = new Map<string, string>();
	const nextNodes: Record<string, GraphNodeInput> = Object.create(null);

	for (const [id, def] of entries) {
		if (def.gate === undefined) {
			nextNodes[id] = def;
			continue;
		}
		if (def.run !== undefined) {
			throw new Error(`Node "${id}": cannot set gate on a { run } node (gate is a shorthand on Agent steps).`);
		}
		if (def.target === undefined && def.join !== undefined) {
			throw new Error(`Node "${id}": cannot set gate on a { join } node (gate is a shorthand on Agent steps).`);
		}
		const commands = normalizeGateCommands(id, def.gate);
		const gateId = allocateGateNodeId(id, takenIds);
		takenIds.add(gateId);
		gatedNodes.set(id, gateId);
		const { gate: _stripped, ...rest } = def;
		nextNodes[id] = rest;
		nextNodes[gateId] = { run: commands };
	}

	// Parse once so conditional routing and existing loop-group names are visible before rewriting.
	const parsedEdges: Array<{ raw: GraphEdgeInput; parsed: ReturnType<typeof parseGraphEdge> | null }> = [];
	const usedGroups = new Set<string>();
	const conditionalGated = new Set<string>();
	edges.forEach((rawEdge, idx) => {
		let parsed: ReturnType<typeof parseGraphEdge> | null = null;
		try {
			parsed = parseGraphEdge(rawEdge, `gate_auto_${idx}`);
		} catch {
			parsed = null;
		}
		if (parsed) {
			for (const p of parsed) {
				if (p.loopGroup) usedGroups.add(p.loopGroup);
				if (gatedNodes.has(p.from) && (p.when === "pass" || p.when === "fail")) {
					conditionalGated.add(p.from);
				}
			}
		}
		parsedEdges.push({ raw: rawEdge, parsed });
	});

	let groupSeq = 1;
	const allocateGroupId = (): string => {
		while (usedGroups.has(`g${groupSeq}`)) groupSeq += 1;
		const gid = `g${groupSeq}`;
		usedGroups.add(gid);
		groupSeq += 1;
		return gid;
	};

	// Conditional gates only run on the agent's pass path; an explicit `always` edge must stay on the agent
	// so failure cleanup routing still fires when the agent returns fail.
	const shouldRewire = (p: ParsedEdge): boolean => {
		if (!gatedNodes.has(p.from) || p.when === "fail") return false;
		if (conditionalGated.has(p.from) && (p.when === "always" || p.when === undefined)) return false;
		return true;
	};
	const defaultEdgeWhen = (fromId: string, when: string | undefined): string => {
		if (when !== undefined) return when;
		const def = nextNodes[fromId];
		if (!def) return "always";
		const verdict = def.run !== undefined || def.join !== undefined || def.readOnly === true;
		return verdict ? "pass" : "always";
	};
	const annotationSig = (p: ParsedEdge): string => {
		const tokens: string[] = [];
		if (p.max !== undefined) tokens.push(`max=${p.max}`);
		if (p.pipe && p.pipe !== "summary") tokens.push(`pipe=${p.pipe}`);
		if (p.failFast === true) tokens.push("failFast");
		if (p.drain === true) tokens.push("drain");
		if (p.loopGroup) tokens.push(`group=${p.loopGroup}`);
		return tokens.join(", ");
	};

	type EdgeSlot =
		| { kind: "raw"; raw: GraphEdgeInput }
		| { kind: "rewritten"; parsed: ParsedEdge; from: string; autoKey?: string };
	const slots: EdgeSlot[] = [];
	const seenRewritten = new Map<string, string>();
	const autoKeyOrder: string[] = [];
	const autoCounts = new Map<string, number>();

	for (const { raw, parsed } of parsedEdges) {
		if (!parsed) {
			slots.push({ kind: "raw", raw });
			continue;
		}
		if (!parsed.some((p) => shouldRewire(p))) {
			slots.push({ kind: "raw", raw });
			continue;
		}
		// Splitting one grouped set-arrow rule into individual hops would drop its implicit shared max budget.
		// Dedupe rewritten hops against the compiler's duplicate rule first, then materialize explicit group ids
		// only for auto groups that still have >= 2 surviving hops (matching ungated compile semantics).
		for (const p of parsed) {
			const rewiring = shouldRewire(p);
			if (rewiring && p.ref !== undefined) {
				throw new Error(
					`Edge "${p.from}#${p.ref} -> ${p.to}": gate shorthand rewires gated node "${p.from}" to "${gatedNodes.get(p.from)!}", which would invalidate source reference "#${p.ref}"; remove #ref or use an explicit run node for the gate.`,
				);
			}
			const from = rewiring ? gatedNodes.get(p.from)! : p.from;
			const key = `${from}\0${p.to}\0${defaultEdgeWhen(from, p.when)}\0${p.ref ?? ""}`;
			const sig = annotationSig(p);
			const prevSig = seenRewritten.get(key);
			if (prevSig !== undefined && prevSig === sig) continue;
			if (prevSig === undefined) seenRewritten.set(key, sig);
			const autoKey = p.autoLoopGroupKey;
			if (autoKey) {
				autoCounts.set(autoKey, (autoCounts.get(autoKey) ?? 0) + 1);
				if (!autoKeyOrder.includes(autoKey)) autoKeyOrder.push(autoKey);
			}
			slots.push({ kind: "rewritten", parsed: p, from, ...(autoKey ? { autoKey } : {}) });
		}
	}

	const autoGroups = new Map<string, string>();
	for (const autoKey of autoKeyOrder) {
		if ((autoCounts.get(autoKey) ?? 0) >= 2) autoGroups.set(autoKey, allocateGroupId());
	}

	const nextEdges: GraphEdgeInput[] = [];
	for (const slot of slots) {
		if (slot.kind === "raw") {
			nextEdges.push(slot.raw);
			continue;
		}
		const { parsed: p, from, autoKey } = slot;
		const group = p.loopGroup ?? (autoKey ? autoGroups.get(autoKey) : undefined);
		const obj: Record<string, unknown> = {
			from,
			to: p.to,
			...(p.when !== undefined ? { when: p.when } : {}),
			...(p.max !== undefined ? { max: p.max } : {}),
			...(p.pipe !== undefined ? { pipe: p.pipe } : {}),
			...(p.ref !== undefined ? { ref: p.ref } : {}),
			...(p.failFast !== undefined ? { failFast: p.failFast } : {}),
			...(p.drain !== undefined ? { drain: p.drain } : {}),
			...(group !== undefined ? { group } : {}),
		};
		const dsl = edgeObjectToArrowDsl(obj);
		nextEdges.push(dsl ?? (obj as unknown as GraphEdgeInput));
	}

	for (const [agentId, gateId] of gatedNodes) {
		nextEdges.push({
			from: agentId,
			to: gateId,
			...(conditionalGated.has(agentId) ? { when: "pass" } : {}),
			gateShorthand: true,
		});
		nextEdges.push({ from: gateId, to: agentId, when: "fail", max: 2, gateShorthand: true });
	}

	const nextOutput = output?.map((id) => gatedNodes.get(id) ?? id);
	return {
		nodes: nextNodes,
		edges: nextEdges,
		...(nextOutput ? { output: nextOutput } : {}),
		expanded: true,
	};
}

const BOSS_SELF_TARGETS = new Set(["boss", "self", "me"]);
const RESERVED_PRESET_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_PRESET_KEYS = new Set([
	"target",
	"instructions",
	"context",
	"files",
	"refs",
	"readOnly",
	"independent",
	"contextMode",
	"pipe",
	"isolate",
	"snapshotId",
	"outputSchema",
]);
const VALID_CONTEXT_MODES = new Set<string>(["continue", "fresh", "distilled"]);
const VALID_PIPE_MODES = new Set<string>(["summary", "full", "none"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function dedupeTrimmedStrings(items: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of items) {
		const clean = String(raw).trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

/**
 * Resolve a preset-layered string list (`files` or `refs`) with the same node-patch replacement contract as
 * plain `fromWfId` / `wfId` partial patching:
 * - `patchList` omitted (`undefined`) -> keep `baseList` and prepend `presetList` (deduplicated);
 * - `patchList` non-empty -> replace `baseList` with `patchList` and prepend `presetList` (deduplicated);
 * - `patchList` explicit empty `[]` -> clear both `baseList` and `presetList`.
 */
function mergePresetStringList(
	presetList: readonly string[] | undefined,
	patchList: readonly string[] | undefined,
	baseList: readonly string[] | undefined,
): string[] | undefined {
	if (patchList !== undefined) {
		if (patchList.length === 0) return [];
		return dedupeTrimmedStrings([...(presetList ?? []), ...patchList]);
	}
	if (presetList !== undefined || baseList !== undefined) {
		return dedupeTrimmedStrings([...(presetList ?? []), ...(baseList ?? [])]);
	}
	return undefined;
}

function validateAndNormalizePresets(rawPresets: unknown): Record<string, NormalizedWfPreset> {
	if (!isPlainObject(rawPresets)) {
		throw new Error("create_wf presets must be a plain object mapping presetName -> Agent preset.");
	}
	const entries = Object.entries(rawPresets);
	if (entries.length === 0) {
		throw new Error("create_wf presets must define at least one preset when provided.");
	}
	if (entries.length > MAX_GRAPH_PRESETS) {
		throw new Error(`create_wf presets supports at most ${MAX_GRAPH_PRESETS} presets (got ${entries.length}).`);
	}
	const out: Record<string, NormalizedWfPreset> = Object.create(null);
	for (const [rawName, def] of entries) {
		const name = rawName.trim();
		if (RESERVED_PRESET_NAMES.has(name) || !PRESET_NAME_RE.test(name)) {
			throw new Error(`Invalid preset name "${rawName}": use 1..48 chars of [A-Za-z0-9._-].`);
		}
		if (Object.hasOwn(out, name)) {
			throw new Error(`Duplicate preset name "${name}" after trimming.`);
		}
		if (!isPlainObject(def)) {
			throw new Error(`Preset "${name}" must be an object.`);
		}
		const keys = Object.keys(def);
		if (keys.length === 0) {
			throw new Error(`Preset "${name}" must define at least one allowed field.`);
		}
		for (const key of keys) {
			if (key === "writeScope") {
				throw new Error(
					`Preset "${name}" cannot declare writeScope; declare disjoint writeScope per writer node to avoid overlapping edits.`,
				);
			}
			if (key === "goal" || key === "title") {
				throw new Error(`Preset "${name}" cannot declare ${key}; specify ${key} per node.`);
			}
			if (key === "use") {
				throw new Error(`Preset "${name}" cannot nest "use"; keep presets flat.`);
			}
			if (
				key === "run" ||
				key === "integration" ||
				key === "join" ||
				key === "cancelRest" ||
				key === "onFail"
			) {
				throw new Error(`Preset "${name}" is for Agent steps only and cannot declare ${key}.`);
			}
			const legacyHint = FORBIDDEN_CREATE_WF_KEYS[key];
			if (legacyHint) {
				throw new Error(`Invalid create_wf presets.${name}.${key}: ${legacyHint}`);
			}
			if (!ALLOWED_PRESET_KEYS.has(key)) {
				throw new Error(
					`Preset "${name}": unknown field "${key}" (allowed: target, instructions, context, files, refs, readOnly, independent, contextMode, pipe, isolate, snapshotId).`,
				);
			}
		}

		const preset: NormalizedWfPreset = {};
		if (def.target !== undefined) {
			if (typeof def.target !== "string" || !def.target.trim()) {
				throw new Error(`Preset "${name}": target must be a non-empty string.`);
			}
			const target = def.target.trim();
			const lower = target.toLowerCase();
			if (BOSS_SELF_TARGETS.has(lower) || lower === "owner") {
				throw new Error(
					`Preset "${name}": target "${target}" is forbidden inside presets; use a member, pool, or department.`,
				);
			}
			preset.target = target;
		}
		if (def.instructions !== undefined) {
			if (typeof def.instructions !== "string" || !def.instructions.trim()) {
				throw new Error(`Preset "${name}": instructions must be a non-empty string.`);
			}
			preset.instructions = def.instructions.trim();
		}
		if (def.context !== undefined) {
			if (typeof def.context !== "string") {
				throw new Error(`Preset "${name}": context must be a string.`);
			}
			const cleanContext = def.context.trim();
			if (cleanContext) preset.context = cleanContext;
		}
		if (def.files !== undefined) {
			if (!Array.isArray(def.files) || def.files.some((f) => typeof f !== "string")) {
				throw new Error(`Preset "${name}": files must be an array of strings.`);
			}
			preset.files = dedupeTrimmedStrings(def.files);
		}
		if (def.refs !== undefined) {
			if (!Array.isArray(def.refs) || def.refs.some((r) => typeof r !== "string" || !r.trim())) {
				throw new Error(`Preset "${name}": refs must be an array of non-empty strings.`);
			}
			const refs = dedupeTrimmedStrings(def.refs);
			if (refs.length > MAX_WORKFLOW_REFS) {
				throw new Error(`Preset "${name}": refs exceeds limit of ${MAX_WORKFLOW_REFS} (got ${refs.length}).`);
			}
			preset.refs = refs;
		}
		if (def.readOnly !== undefined) {
			if (typeof def.readOnly !== "boolean") throw new Error(`Preset "${name}": readOnly must be a boolean.`);
			preset.readOnly = def.readOnly;
		}
		if (def.independent !== undefined) {
			if (typeof def.independent !== "boolean") throw new Error(`Preset "${name}": independent must be a boolean.`);
			preset.independent = def.independent;
		}
		if (def.isolate !== undefined) {
			if (typeof def.isolate !== "boolean") throw new Error(`Preset "${name}": isolate must be a boolean.`);
			preset.isolate = def.isolate;
		}
		if (def.snapshotId !== undefined) {
			if (typeof def.snapshotId !== "string" || !def.snapshotId.trim()) {
				throw new Error(`Preset "${name}": snapshotId must be a non-empty string.`);
			}
			preset.snapshotId = def.snapshotId.trim();
		}
		if (def.outputSchema !== undefined) {
			if (!def.outputSchema || typeof def.outputSchema !== "object" || Array.isArray(def.outputSchema)) {
				throw new Error(`Preset "${name}": outputSchema must be a JSON object.`);
			}
			preset.outputSchema = def.outputSchema as Record<string, unknown>;
		}
		if (def.contextMode !== undefined) {
			if (typeof def.contextMode !== "string" || !VALID_CONTEXT_MODES.has(def.contextMode)) {
				throw new Error(`Preset "${name}": contextMode must be "continue", "fresh", or "distilled".`);
			}
			preset.contextMode = def.contextMode as ContextMode;
		}
		if (def.pipe !== undefined) {
			if (typeof def.pipe !== "string" || !VALID_PIPE_MODES.has(def.pipe)) {
				throw new Error(`Preset "${name}": pipe must be "summary", "full", or "none".`);
			}
			preset.pipe = def.pipe as GraphPipeMode;
		}

		if (preset.independent === true) {
			if (preset.contextMode === "continue") {
				throw new Error(`Preset "${name}": independent: true cannot be combined with contextMode: "continue".`);
			}
			if (preset.refs?.length) {
				throw new Error(`Preset "${name}": independent: true clean-room presets cannot declare refs.`);
			}
			if (preset.pipe !== undefined && preset.pipe !== "none") {
				throw new Error(
					`Preset "${name}": independent: true clean-room presets require pipe="none" (got "${preset.pipe}").`,
				);
			}
			if (preset.isolate === true) {
				throw new Error(`Preset "${name}": independent: true presets are read-only and cannot set isolate: true.`);
			}
		}
		if (preset.readOnly === true && preset.isolate === true) {
			throw new Error(`Preset "${name}": readOnly: true presets cannot set isolate: true.`);
		}
		if (preset.snapshotId && preset.isolate === true) {
			throw new Error(`Preset "${name}": snapshotId presets are read-only and cannot set isolate: true.`);
		}

		out[name] = preset;
	}
	return out;
}

/**
 * Compile-time expansion of a named Agent preset into a node input, optionally layered over an inherited
 * template/rework `base` node:
 * - Scalars follow `patch > preset > base`.
 * - Node-own `context` / `files` / `refs` follow standard partial-patch replacement (`patch ?? base`), with
 *   `preset.instructions` / `preset.context` / `preset.files` / `preset.refs` prepended on top (deduplicated
 *   for lists). Explicit `context: ""` clears `base.context` while keeping `preset.instructions`; explicit
 *   `files: []` / `refs: []` clears both `base` and `preset` entries.
 */
export function applyPresetToNode(
	nodeId: string,
	patch: GraphNodeInput,
	presetName: string,
	preset: NormalizedWfPreset,
	base?: GraphNodeInput,
): GraphNodeInput {
	if (patch.run !== undefined) {
		throw new Error(`Node "${nodeId}": cannot combine run with use: "${presetName}" (presets apply to Agent steps only).`);
	}
	const baseIsNonAgent = Boolean(
		base && (base.run !== undefined || (base.target === undefined && base.join !== undefined)),
	);
	let effectiveBase = base;
	if (baseIsNonAgent) {
		const explicitTarget = patch.target?.trim() || preset.target?.trim() || undefined;
		if (!explicitTarget) {
			throw new Error(
				`Node "${nodeId}": cannot apply Agent preset "${presetName}" to non-agent template node "${nodeId}" (pass target explicitly to convert it to an Agent step).`,
			);
		}
		effectiveBase = undefined;
	}

	const target = patch.target?.trim() || preset.target?.trim() || effectiveBase?.target?.trim() || undefined;
	if (!target) {
		throw new Error(
			`Node "${nodeId}": use: "${presetName}" requires an Agent target (set target in preset "${presetName}" or on node "${nodeId}"; pure 0-token join nodes cannot use presets).`,
		);
	}

	const independent =
		patch.independent !== undefined
			? patch.independent
			: preset.independent !== undefined
				? preset.independent
				: effectiveBase?.independent;
	const readOnly =
		patch.readOnly !== undefined
			? patch.readOnly
			: preset.readOnly !== undefined
				? preset.readOnly
				: effectiveBase?.readOnly;
	let isolate =
		patch.isolate !== undefined
			? patch.isolate
			: preset.isolate !== undefined
				? preset.isolate
				: effectiveBase?.isolate;
	const snapshotId =
		patch.snapshotId !== undefined
			? patch.snapshotId.trim() || undefined
			: preset.snapshotId !== undefined
				? preset.snapshotId
				: effectiveBase?.snapshotId;
	const outputSchema =
		patch.outputSchema !== undefined
			? patch.outputSchema
			: preset.outputSchema !== undefined
				? preset.outputSchema
				: effectiveBase?.outputSchema;
	let contextMode =
		patch.contextMode !== undefined
			? patch.contextMode
			: preset.contextMode !== undefined
				? preset.contextMode
				: effectiveBase?.contextMode;
	let pipe =
		patch.pipe !== undefined
			? patch.pipe
			: preset.pipe !== undefined
				? preset.pipe
				: effectiveBase?.pipe;

	const effectiveIndependent = independent === true;
	const effectiveReadOnly = readOnly === true || effectiveIndependent;

	if (effectiveIndependent) {
		if (patch.pipe !== undefined && patch.pipe !== "none") {
			throw new Error(
				`Node "${nodeId}": independent: true clean-room nodes require pipe="none" (got "${patch.pipe}").`,
			);
		}
		if (patch.pipe === undefined && preset.pipe !== undefined && preset.pipe !== "none") {
			throw new Error(
				`Node "${nodeId}": independent: true clean-room nodes cannot inherit pipe="${preset.pipe}" from preset "${presetName}" (set pipe: "none" or use a clean-room preset).`,
			);
		}
		if (patch.contextMode === "continue") {
			throw new Error(`Node "${nodeId}": independent: true cannot be combined with contextMode: "continue".`);
		}
		if (patch.contextMode === undefined && preset.contextMode === "continue") {
			throw new Error(
				`Node "${nodeId}": independent: true cannot inherit contextMode: "continue" from preset "${presetName}".`,
			);
		}
		// When upgrading a non-independent cloned template node to `independent: true` without explicit pipe/contextMode,
		// clear stale template defaults that conflict with clean-room execution.
		if (patch.pipe === undefined && preset.pipe === undefined && effectiveBase?.independent !== true && pipe && pipe !== "none") {
			pipe = "none";
		}
		if (
			patch.contextMode === undefined &&
			preset.contextMode === undefined &&
			effectiveBase?.independent !== true &&
			contextMode === "continue"
		) {
			contextMode = undefined;
		}
	}
	if (
		effectiveReadOnly &&
		patch.isolate === undefined &&
		preset.isolate === undefined &&
		effectiveBase?.readOnly !== true &&
		effectiveBase?.independent !== true &&
		isolate === true
	) {
		isolate = undefined;
	}

	const files = mergePresetStringList(preset.files, patch.files, effectiveBase?.files);
	const refs = mergePresetStringList(preset.refs, patch.refs, effectiveBase?.refs);
	if (refs && refs.length > MAX_WORKFLOW_REFS) {
		throw new Error(`Node "${nodeId}": merged refs exceed limit of ${MAX_WORKFLOW_REFS} (got ${refs.length}).`);
	}
	if (effectiveIndependent && refs?.length) {
		if (preset.refs?.length && patch.refs === undefined) {
			throw new Error(
				`Node "${nodeId}": independent: true clean-room nodes cannot inherit refs from preset "${presetName}" (pass refs: [] or use a clean-room preset).`,
			);
		}
		throw new Error(
			`Node "${nodeId}": independent: true clean-room nodes cannot declare refs (pass refs: [] to clear inherited refs).`,
		);
	}

	const ownContext = patch.context !== undefined ? patch.context.trim() : (effectiveBase?.context?.trim() ?? "");
	const contextSegments: string[] = [];
	if (preset.instructions) contextSegments.push(`[SHARED REQUIREMENTS]\n${preset.instructions}`);
	if (preset.context) contextSegments.push(preset.context);
	if (ownContext) contextSegments.push(ownContext);
	const mergedContext = contextSegments.join("\n\n") || undefined;

	const goal = patch.goal !== undefined ? patch.goal : effectiveBase?.goal;
	const title =
		patch.title !== undefined
			? patch.title.trim() || undefined
			: effectiveBase?.title;
	const writeScope =
		patch.writeScope !== undefined
			? [...patch.writeScope]
			: effectiveBase?.writeScope
				? [...effectiveBase.writeScope]
				: undefined;
	const gate = patch.gate !== undefined ? patch.gate : effectiveBase?.gate;
	const join = patch.join !== undefined ? patch.join : effectiveBase?.join;
	const cancelRest = patch.cancelRest !== undefined ? patch.cancelRest : effectiveBase?.cancelRest;
	const onFail = patch.onFail !== undefined ? patch.onFail : effectiveBase?.onFail;

	return {
		target,
		...(goal !== undefined ? { goal } : {}),
		...(title !== undefined ? { title } : {}),
		...(mergedContext !== undefined ? { context: mergedContext } : {}),
		...(files !== undefined ? { files } : {}),
		...(refs !== undefined ? { refs } : {}),
		...(writeScope !== undefined ? { writeScope } : {}),
		...(readOnly !== undefined ? { readOnly } : {}),
		...(isolate !== undefined ? { isolate } : {}),
		...(snapshotId !== undefined ? { snapshotId } : {}),
		...(outputSchema !== undefined ? { outputSchema } : {}),
		...(gate !== undefined ? { gate } : {}),
		...(contextMode !== undefined ? { contextMode } : {}),
		...(independent !== undefined ? { independent } : {}),
		...(pipe !== undefined ? { pipe } : {}),
		...(join !== undefined ? { join } : {}),
		...(cancelRest !== undefined ? { cancelRest } : {}),
		...(onFail !== undefined ? { onFail } : {}),
	};
}

/** Expand all preset references on a fresh (non-partial-patch) node map. */
export function expandNodesWithPresets(
	nodes: Record<string, GraphNodeInput>,
	presets: Record<string, NormalizedWfPreset> | undefined,
	nodeUses: Record<string, string> | undefined,
): Record<string, GraphNodeInput> {
	if (!presets || !nodeUses || Object.keys(nodeUses).length === 0) return nodes;
	const expanded: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, def] of Object.entries(nodes)) {
		const useName = Object.hasOwn(nodeUses, nid) ? nodeUses[nid] : undefined;
		if (useName) {
			const preset = Object.hasOwn(presets, useName) ? presets[useName] : undefined;
			if (!preset) throw new Error(`Node "${nid}": unknown preset "${useName}".`);
			expanded[nid] = applyPresetToNode(nid, def, useName, preset);
		} else {
			expanded[nid] = def;
		}
	}
	return expanded;
}

function closestPresetHint(unknown: string, available: readonly string[]): string {
	let best: string | undefined;
	let bestDist = 3;
	for (const cand of available) {
		const d = levenshtein(unknown.toLowerCase(), cand.toLowerCase());
		if (d < bestDist) {
			bestDist = d;
			best = cand;
		}
	}
	return best ? ` — did you mean "${best}"?` : "";
}

function parseCreateNodesWithPresets(
	rawNodes: Record<string, WfCreateNodeInput>,
	presets: Record<string, NormalizedWfPreset> | undefined,
	deferExpansion: boolean,
): {
	nodes: Record<string, GraphNodeInput>;
	presets?: Record<string, NormalizedWfPreset>;
	nodeUses?: Record<string, string>;
} {
	const nodes: Record<string, GraphNodeInput> = Object.create(null);
	const nodeUses: Record<string, string> = Object.create(null);
	const usedPresets = new Set<string>();
	const presetNames = presets ? Object.keys(presets) : [];

	for (const [id, def] of Object.entries(rawNodes)) {
		const nodeTarget = def.target?.trim();
		if (nodeTarget && BOSS_SELF_TARGETS.has(nodeTarget.toLowerCase())) {
			throw new Error(
				`Node "${id}": Target "boss" is only valid as a top-level root objective: create_wf({ target: "boss", goal }); never include "boss" inside nodes.`,
			);
		}
		const coercedRun = typeof def.run === "string" ? [def.run] : def.run;
		const coercedGate = typeof def.gate === "string" ? [def.gate] : def.gate;
		const nodeInput: GraphNodeInput = {
			...(def.target !== undefined ? { target: def.target } : {}),
			...(def.goal !== undefined ? { goal: def.goal } : {}),
			...(coercedRun !== undefined ? { run: coercedRun } : {}),
			...(coercedGate !== undefined ? { gate: coercedGate } : {}),
			...(def.title !== undefined ? { title: def.title } : {}),
			...(def.context !== undefined ? { context: def.context } : {}),
			...(def.refs !== undefined ? { refs: def.refs } : {}),
			...(def.files !== undefined ? { files: def.files } : {}),
			...(def.writeScope !== undefined ? { writeScope: def.writeScope } : {}),
			...(def.readOnly !== undefined ? { readOnly: def.readOnly } : {}),
			...(def.isolate !== undefined ? { isolate: def.isolate } : {}),
			...(def.snapshotId !== undefined ? { snapshotId: def.snapshotId } : {}),
			...(def.outputSchema !== undefined ? { outputSchema: def.outputSchema } : {}),
			...(def.contextMode !== undefined ? { contextMode: def.contextMode } : {}),
			...(def.independent !== undefined ? { independent: def.independent } : {}),
			...(def.pipe !== undefined ? { pipe: def.pipe as GraphPipeMode } : {}),
			...(def.integration !== undefined ? { integration: def.integration } : {}),
			...(def.join !== undefined ? { join: def.join as GraphJoinPolicy } : {}),
			...(def.cancelRest !== undefined ? { cancelRest: def.cancelRest } : {}),
			...(def.onFail !== undefined ? { onFail: def.onFail as GraphJoinOnFailMode } : {}),
		};

		if (def.use !== undefined) {
			if (typeof def.use !== "string" || !def.use.trim()) {
				throw new Error(`Node "${id}": use must name a non-empty preset from top-level presets.`);
			}
			const useName = def.use.trim();
			if (!presets) {
				throw new Error(
					`Node "${id}": use: "${useName}" requires top-level presets: { "${useName}": { ... } }.`,
				);
			}
			if (!Object.hasOwn(presets, useName)) {
				throw new Error(
					`Node "${id}": unknown preset "${useName}" (available: ${presetNames.join(", ")})${closestPresetHint(useName, presetNames)}.`,
				);
			}
			const preset = presets[useName]!;
			usedPresets.add(useName);
			if (nodeInput.run !== undefined) {
				throw new Error(
					`Node "${id}": cannot combine run with use: "${useName}" (presets apply to Agent steps only).`,
				);
			}
			if (!deferExpansion) {
				nodes[id] = applyPresetToNode(id, nodeInput, useName, preset);
			} else {
				// Early fail-closed checks on direct node + preset clean-room conflicts before template base lookup.
				const explicitIndependent =
					nodeInput.independent !== undefined ? nodeInput.independent : preset.independent;
				if (explicitIndependent === true) {
					if (nodeInput.pipe !== undefined && nodeInput.pipe !== "none") {
						throw new Error(
							`Node "${id}": independent: true clean-room nodes require pipe="none" (got "${nodeInput.pipe}").`,
						);
					}
					if (nodeInput.pipe === undefined && preset.pipe !== undefined && preset.pipe !== "none") {
						throw new Error(
							`Node "${id}": independent: true clean-room nodes cannot inherit pipe="${preset.pipe}" from preset "${useName}" (set pipe: "none" or use a clean-room preset).`,
						);
					}
					if (nodeInput.contextMode === "continue") {
						throw new Error(`Node "${id}": independent: true cannot be combined with contextMode: "continue".`);
					}
					if (nodeInput.contextMode === undefined && preset.contextMode === "continue") {
						throw new Error(
							`Node "${id}": independent: true cannot inherit contextMode: "continue" from preset "${useName}".`,
						);
					}
					const directRefs = mergePresetStringList(preset.refs, nodeInput.refs, undefined);
					if (directRefs?.length) {
						throw new Error(
							`Node "${id}": independent: true clean-room nodes cannot inherit refs from preset "${useName}" (pass refs: [] or use a clean-room preset).`,
						);
					}
				}
				nodes[id] = nodeInput;
				nodeUses[id] = useName;
			}
		} else {
			nodes[id] = nodeInput;
		}
	}

	if (presets) {
		const unused = presetNames.filter((p) => !usedPresets.has(p));
		if (unused.length > 0) {
			throw new Error(
				`Unused preset(s) in create_wf presets: ${unused.map((p) => `"${p}"`).join(", ")}. Reference each preset from at least one node via use: "<presetName>", or remove unused presets.`,
			);
		}
	}

	return {
		nodes,
		...(deferExpansion && presets && Object.keys(nodeUses).length > 0 ? { presets, nodeUses } : {}),
	};
}

/** Fail-closed guard rejecting legacy/unknown keys in `create_wf` input (top-level, `presets{}`, and `nodes{}`). */
export function assertNoForbiddenCreateWfParams(raw: unknown): void {
	if (!isPlainObject(raw)) return;
	for (const key of Object.keys(raw)) {
		const hint = FORBIDDEN_CREATE_WF_KEYS[key];
		if (hint) throw new Error(`Invalid create_wf parameter "${key}": ${hint}`);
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

export type NormalizedCreateWfRequest =
	| {
			mode: "boss_root";
			goal: string;
			title?: string;
			files?: string[];
			context?: string;
			preview?: boolean;
	  }
	| {
			mode: "graph";
			wfId?: string;
			name?: string;
			parentWfId?: string;
			nodes: Record<string, GraphNodeInput>;
			presets?: Record<string, NormalizedWfPreset>;
			nodeUses?: Record<string, string>;
			workflowGoal?: string;
			workflowContext?: string;
			edges?: GraphEdgeInput[];
			output?: string[];
			overrideManager?: boolean;
			includeDeptChanges?: boolean;
			preview?: boolean;
			/** True when normalized from the 1-node shortcut (controls crisp receipt formatting). */
			isSingleShortcut?: boolean;
			/** True when `edges` was explicitly passed (even as `[]`), distinguishing full reshape from partial-patch edge inheritance. */
			hasExplicitEdges?: boolean;
	  }
	| {
			mode: "rework_clone";
			wfId: string;
			name?: string;
			title?: string;
			goal?: string;
			files?: string[];
			writeScope?: string[];
			context?: string;
			refs?: string[];
			snapshotId?: string;
			overrideManager?: boolean;
			includeDeptChanges?: boolean;
			preview?: boolean;
	  }
	| {
			mode: "template_clone";
			fromWfId: string;
			name?: string;
			parentWfId?: string;
			nodes?: Record<string, GraphNodeInput>;
			presets?: Record<string, NormalizedWfPreset>;
			nodeUses?: Record<string, string>;
			edges?: GraphEdgeInput[];
			hasExplicitEdges?: boolean;
			output?: string[];
			title?: string;
			goal?: string;
			files?: string[];
			writeScope?: string[];
			context?: string;
			refs?: string[];
			snapshotId?: string;
			overrideManager?: boolean;
			includeDeptChanges?: boolean;
			preview?: boolean;
	  };

/**
 * Validate and normalize any `create_wf` payload into one of two canonical shapes:
 * `boss_root` or `graph` (covering 1-node shortcut, parallel disconnected nodes/subgraphs, multi-step pipelines, and same-`wfId` rework).
 */
export function normalizeCreateWfRequest(
	raw: BossCreateWfParams | MemberCreateWfParams,
	options: { allowBossRoot: boolean },
): NormalizedCreateWfRequest {
	assertNoForbiddenCreateWfParams(raw);
	const wfId = raw.wfId?.trim() || undefined;
	const fromWfId = raw.fromWfId?.trim() || undefined;
	const legacyName = raw.name?.trim() || undefined;
	const topTitle = raw.title?.trim() || undefined;
	const name = topTitle || legacyName;
	const parentWfId = raw.parentWfId?.trim() || undefined;
	const hasNodes = raw.nodes !== undefined;
	const hasTargetField = raw.target !== undefined;
	const hasPresets = raw.presets !== undefined;

	if (wfId && fromWfId) {
		throw new Error(
			"create_wf cannot combine wfId and fromWfId; use wfId to run round N+1 on the same worktree, or fromWfId to clone a template into a new independent workflow.",
		);
	}

	if (fromWfId) {
		if (hasTargetField) {
			throw new Error(
				"create_wf cannot combine fromWfId with top-level target; pass nodes: { nodeId: { ... } } to patch template nodes, or omit nodes to clone the template verbatim.",
			);
		}
		const topOverride = (raw as BossCreateWfParams).overrideManager === true;
		if (hasNodes) {
			const straySingle = TOP_SINGLE_ONLY_KEYS.filter((k) => raw[k] !== undefined);
			if (straySingle.length > 0) {
				throw new Error(
					`create_wf cannot combine fromWfId + nodes with top-level single-node field(s) (${straySingle.join(", ")}); place them inside nodes[nodeId].`,
				);
			}
			const rawNodes = raw.nodes ?? {};
			if (Object.keys(rawNodes).length === 0) {
				throw new Error("create_wf nodes must contain at least one node when provided (omit nodes to clone template verbatim).");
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
			const normalizedPresets = hasPresets ? validateAndNormalizePresets(raw.presets) : undefined;
			const parsed = parseCreateNodesWithPresets(rawNodes, normalizedPresets, true);
			const topGoal = raw.goal?.trim() || undefined;
			const topContext = raw.context?.trim() || undefined;
			const coercedEdges: GraphEdgeInput[] =
				typeof raw.edges === "string"
					? raw.edges.trim()
						? [raw.edges]
						: []
					: Array.isArray(raw.edges)
						? (raw.edges as GraphEdgeInput[])
						: [];
			return {
				mode: "template_clone",
				fromWfId,
				...(name ? { name } : {}),
				...(parentWfId ? { parentWfId } : {}),
				nodes: parsed.nodes,
				...(parsed.presets ? { presets: parsed.presets } : {}),
				...(parsed.nodeUses ? { nodeUses: parsed.nodeUses } : {}),
				...(topGoal ? { goal: topGoal } : {}),
				...(topContext ? { context: topContext } : {}),
				...(coercedEdges.length ? { edges: coercedEdges } : {}),
				...(raw.edges !== undefined ? { hasExplicitEdges: true } : {}),
				...(output?.length ? { output } : {}),
				...(topOverride ? { overrideManager: true } : {}),
				...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
				...(raw.preview === true ? { preview: true } : {}),
			};
		}
		if (hasPresets) {
			throw new Error(
				'create_wf({ fromWfId, presets }) requires nodes with at least one node referencing a preset via use: "<presetName>".',
			);
		}
		if (raw.edges !== undefined || raw.output !== undefined) {
			throw new Error(
				"create_wf cannot pass edges or output without nodes when cloning fromWfId; omit edges/output to inherit the template topology, or pass nodes + edges to reshape it.",
			);
		}
		if (
			raw.readOnly !== undefined ||
			raw.isolate !== undefined ||
			raw.contextMode !== undefined ||
			raw.independent !== undefined ||
			raw.gate !== undefined
		) {
			throw new Error(
				"create_wf({ fromWfId, ... }) without nodes only accepts name, parentWfId, title, goal, files, writeScope, context, refs, snapshotId, preview, and overrideManager; pass nodes to change topology or execution mode.",
			);
		}
		return {
			mode: "template_clone",
			fromWfId,
			...(name ? { name } : {}),
			...(parentWfId ? { parentWfId } : {}),
			...(raw.title !== undefined ? { title: raw.title } : {}),
			...(raw.goal !== undefined ? { goal: raw.goal } : {}),
			...(raw.files !== undefined ? { files: raw.files } : {}),
			...(raw.writeScope !== undefined ? { writeScope: raw.writeScope } : {}),
			...(raw.context !== undefined ? { context: raw.context } : {}),
			...(raw.refs !== undefined ? { refs: raw.refs } : {}),
			...(raw.snapshotId !== undefined ? { snapshotId: raw.snapshotId } : {}),
		...(raw.outputSchema !== undefined ? { outputSchema: raw.outputSchema } : {}),
			...(topOverride ? { overrideManager: true } : {}),
			...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
			...(raw.preview === true ? { preview: true } : {}),
		};
	}

	if (hasNodes) {
		const straySingle = TOP_SINGLE_ONLY_KEYS.filter((k) => raw[k] !== undefined);
		if (straySingle.length > 0) {
			throw new Error(
				`create_wf cannot combine nodes with top-level single-node field(s) (${straySingle.join(", ")}); move them inside nodes[nodeId], e.g. { nodes: { work: { target: "w1", goal: "..." }, gate: { run: ["..."] } }, edges: ["work -> gate"] }.`,
			);
		}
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
		const normalizedPresets = hasPresets ? validateAndNormalizePresets(raw.presets) : undefined;
		// Defer expansion only for `wfId` partial-patch candidates (where `edges` and `output` are omitted so existing
		// node fields can serve as base); fresh graphs and full-reshape reworks expand immediately here.
		const deferForReworkPartialPatch = Boolean(wfId && raw.edges === undefined && raw.output === undefined);
		const parsed = parseCreateNodesWithPresets(rawNodes, normalizedPresets, deferForReworkPartialPatch);
		const topGoal = raw.goal?.trim() || undefined;
		const topContext = raw.context?.trim() || undefined;
		const sharedNodes = deferForReworkPartialPatch
			? parsed.nodes
			: applyWorkflowTopSharedContext(
					parsed.nodes,
					{ goal: topGoal, context: topContext },
					{ inheritSingleAgentGoal: true },
				);
		const coercedEdges: GraphEdgeInput[] =
			typeof raw.edges === "string"
				? raw.edges.trim()
					? [raw.edges]
					: []
				: Array.isArray(raw.edges)
					? (raw.edges as GraphEdgeInput[])
					: [];
		const gateExpanded = deferForReworkPartialPatch
			? { nodes: sharedNodes, edges: coercedEdges, output, expanded: false }
			: expandAgentGates(sharedNodes, coercedEdges, output);
		return {
			mode: "graph",
			...(wfId ? { wfId } : {}),
			...(name ? { name } : {}),
			...(parentWfId ? { parentWfId } : {}),
			nodes: gateExpanded.nodes,
			...(parsed.presets ? { presets: parsed.presets } : {}),
			...(parsed.nodeUses ? { nodeUses: parsed.nodeUses } : {}),
			...(deferForReworkPartialPatch && topGoal ? { workflowGoal: topGoal } : {}),
			...(deferForReworkPartialPatch && topContext ? { workflowContext: topContext } : {}),
			...(gateExpanded.edges.length ? { edges: gateExpanded.edges } : {}),
			...(raw.edges !== undefined || gateExpanded.expanded ? { hasExplicitEdges: true } : {}),
			...(gateExpanded.output?.length ? { output: gateExpanded.output } : {}),
			...(topOverride ? { overrideManager: true } : {}),
			...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
			...(raw.preview === true ? { preview: true } : {}),
		};
	}

	if (!hasTargetField) {
		if (wfId) {
			if (hasPresets) {
				throw new Error(
					'create_wf({ wfId, presets }) requires nodes with at least one node referencing a preset via use: "<presetName>".',
				);
			}
			if (raw.edges !== undefined || raw.output !== undefined) {
				throw new Error(
					"create_wf cannot pass edges or output without nodes when cloning an existing wfId; omit edges/output to re-run the existing topology, or pass nodes + edges to reshape it.",
				);
			}
			if (
				parentWfId ||
				raw.readOnly !== undefined ||
				raw.isolate !== undefined ||
				raw.contextMode !== undefined ||
				raw.independent !== undefined ||
				raw.gate !== undefined
			) {
				throw new Error(
					"create_wf({ wfId, ... }) topology-clone rework only accepts name, title, goal, files, writeScope, context, refs, snapshotId, preview, and overrideManager; pass nodes explicitly to change topology or execution mode.",
				);
			}
			const topOverride = (raw as BossCreateWfParams).overrideManager === true;
			return {
				mode: "rework_clone",
				wfId,
				...(name ? { name } : {}),
				...(raw.title !== undefined ? { title: raw.title } : {}),
				...(raw.goal !== undefined ? { goal: raw.goal } : {}),
				...(raw.files !== undefined ? { files: raw.files } : {}),
				...(raw.writeScope !== undefined ? { writeScope: raw.writeScope } : {}),
				...(raw.context !== undefined ? { context: raw.context } : {}),
				...(raw.refs !== undefined ? { refs: raw.refs } : {}),
				...(raw.snapshotId !== undefined ? { snapshotId: raw.snapshotId } : {}),
		...(raw.outputSchema !== undefined ? { outputSchema: raw.outputSchema } : {}),
				...(topOverride ? { overrideManager: true } : {}),
				...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
				...(raw.preview === true ? { preview: true } : {}),
			};
		}
		if (hasPresets) {
			throw new Error(
				'create_wf presets requires nodes with at least one node referencing a preset via use: "<presetName>".',
			);
		}
		throw new Error(
			"create_wf requires either { nodes, edges?, output? } (graph workspace) or { target, goal, ... } (1-node shortcut).",
		);
	}
	if (hasPresets) {
		throw new Error(
			"create_wf presets is only supported with nodes (graph mode or fromWfId + nodes); omit presets on single-node shortcuts.",
		);
	}
	const target = raw.target?.trim() ?? "";
	if (!target) {
		throw new Error("create_wf target must be a non-empty string.");
	}
	if (raw.edges !== undefined || raw.output !== undefined) {
		throw new Error(
			'create_wf cannot combine single target shortcut with edges or output; use { nodes: { work: { target: "w1", goal: "..." }, gate: { run: ["..."] } }, edges: ["work -> gate"] }.',
		);
	}

	const goal = raw.goal?.trim() ?? "";
	const title = raw.title?.trim() || undefined;
	const context = raw.context?.trim() || undefined;
	const files = raw.files;
	const isBossSelf = BOSS_SELF_TARGETS.has(target.toLowerCase());
	if (isBossSelf) {
		if (!options.allowBossRoot) {
			throw new Error("Refused: members cannot create a boss root workflow; use report to brief a superior.");
		}
		if (wfId) {
			throw new Error("create_wf cannot pass wfId when creating a boss root objective; use update_wf to amend it.");
		}
		if (
			parentWfId ||
			raw.writeScope !== undefined ||
			raw.readOnly !== undefined ||
			raw.isolate !== undefined ||
			raw.snapshotId !== undefined ||
			raw.contextMode !== undefined ||
			raw.independent !== undefined ||
			raw.refs !== undefined ||
			raw.gate !== undefined
		) {
			throw new Error(
				'create_wf({ target: "boss" }) only accepts goal, title (or name), files, and context (forbids wfId, parentWfId, writeScope, readOnly, isolate, snapshotId, contextMode, independent, refs, gate).',
			);
		}
		if (!goal) throw new Error('create_wf({ target: "boss" }) requires a non-empty goal.');
		const rootTitle = topTitle || legacyName;
		return {
			mode: "boss_root",
			goal,
			...(rootTitle ? { title: rootTitle } : {}),
			...(files?.length ? { files } : {}),
			...(context ? { context } : {}),
			...(raw.preview === true ? { preview: true } : {}),
		};
	}

	const independent = raw.independent === true;
	if (!goal && !independent) {
		throw new Error("create_wf requires a non-empty goal (unless independent: true).");
	}
	const topOverride = (raw as BossCreateWfParams).overrideManager === true;
	const stepNode: GraphNodeInput = {
		target,
		...(goal ? { goal } : {}),
		...(title ? { title } : {}),
		...(context ? { context } : {}),
		...(raw.refs !== undefined ? { refs: raw.refs } : {}),
		...(files !== undefined ? { files } : {}),
		...(raw.writeScope !== undefined ? { writeScope: raw.writeScope } : {}),
		...(raw.readOnly !== undefined ? { readOnly: raw.readOnly } : {}),
		...(raw.isolate !== undefined ? { isolate: raw.isolate } : {}),
		...(raw.snapshotId !== undefined ? { snapshotId: raw.snapshotId } : {}),
		...(raw.outputSchema !== undefined ? { outputSchema: raw.outputSchema } : {}),
		...(raw.gate !== undefined ? { gate: raw.gate } : {}),
		...(raw.contextMode !== undefined ? { contextMode: raw.contextMode as ContextMode } : {}),
		...(independent ? { independent: true } : {}),
	};
	const singleWfName = title || legacyName;
	const singleGateExpanded = expandAgentGates({ step: stepNode }, []);
	return {
		mode: "graph",
		...(wfId ? { wfId } : {}),
		...(singleWfName ? { name: singleWfName } : {}),
		...(parentWfId ? { parentWfId } : {}),
		nodes: singleGateExpanded.nodes,
		...(singleGateExpanded.edges.length ? { edges: singleGateExpanded.edges } : {}),
		...(singleGateExpanded.expanded ? { hasExplicitEdges: true } : {}),
		...(topOverride ? { overrideManager: true } : {}),
		...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
		...(raw.preview === true ? { preview: true } : {}),
		...(singleGateExpanded.expanded ? {} : { isSingleShortcut: true }),
	};
}
