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
	MAX_GRAPH_NODES,
	MAX_LOOP_BOUND,
	MAX_RUN_COMMANDS,
	MAX_WORKFLOW_REFS,
	type GraphEdgeInput,
	type GraphJoinOnFailMode,
	type GraphJoinPolicy,
	type GraphNodeInput,
	type GraphPipeMode,
} from "../workflow/graph-model.ts";

export { parseWriteScopeShorthand };

/** Compact string-shorthand writeScope schema shared by `create_wf` and `update_wf`. */
export const writeScopeShorthandSchema = Type.Array(Type.String({ minLength: 1 }), {
	description: 'Write scope (enforces edit boundary & overlap checks; set on parallel writers): "src/dir/", "src/a.ts#fnA,fnB", "file:.gitignore", or globs',
});
const bareWriteScopeSchema = Type.Array(Type.String({ minLength: 1 }));

const pipeSchema = Type.Enum(["summary", "full", "none"], {
	description: 'Upstream output piping (default "summary")',
});
const barePipeSchema = Type.Enum(["summary", "full", "none"]);

const contextModeSchema = Type.Enum(["continue", "fresh", "distilled"], {
	description: "Session context policy at idle boundary",
});
const bareContextModeSchema = Type.Enum(["continue", "fresh", "distilled"]);

// Shared Agent fields (11 total, 100% isomorphic between `nodes[nodeId]` and top-level 1-node shortcut).
// Documented once inside `wfNodeInputSchema` (`describe=true`) so graph mode carries primary schema weight;
// top-level shortcut fields stay bare (`describe=false`) aside from a concise `[single]` target hint.
function makeAgentStepProps(describe: boolean, targetDescription?: string) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		target: Type.Optional(
			Type.String({
				minLength: 1,
				...(targetDescription ? { description: targetDescription } : {}),
			}),
		),
		goal: Type.Optional(
			Type.String({
				minLength: 1,
				...d("Core objective (required unless independent=true)"),
			}),
		),
		title: Type.Optional(Type.String(d("Short step title (<=20 chars)"))),
		files: Type.Optional(Type.Array(Type.String(), d("Read-only reference paths or file:line"))),
		writeScope: Type.Optional(describe ? writeScopeShorthandSchema : bareWriteScopeSchema),
		readOnly: Type.Optional(
			Type.Boolean(d("Read-only step (no file writes; auto-true for reviewer/explorer/independent)")),
		),
		context: Type.Optional(Type.String(d("Extra facts not in [BOARD] or upstream pipe"))),
		refs: Type.Optional(
			Type.Array(
				Type.String({ minLength: 1 }),
				d('Cross-workflow deliverable refs: "<wfId>[/<nodeId>][@<round>][:<brief|risks|full>]" (default: brief; forbidden on independent nodes)'),
			),
		),
		isolate: Type.Optional(Type.Boolean(d("Git worktree isolation (write default: true)"))),
		contextMode: Type.Optional(describe ? contextModeSchema : bareContextModeSchema),
		independent: Type.Optional(
			Type.Boolean(d('Explorer clean-room read-only run (forces pipe="none" and context reset)')),
		),
	};
}

const runCommandsSchema = Type.Union(
	[
		Type.String({ minLength: 1 }),
		Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_RUN_COMMANDS }),
	],
	{
		description:
			"0-token shell command(s) in pipeline worktree (pass/fail; prefer one command per array item for per-step failure attribution; no git push)",
	},
);

const joinPolicySchema = Type.Union(
	[
		Type.Enum(["all", "any"]),
		Type.Integer({ minimum: 1, maximum: MAX_GRAPH_NODES }),
	],
	{
		description:
			'Multi-input join policy: "all" (every incoming branch must fire), "any" (1-of-N), or integer K (K-of-N quorum). Omit target & run for a 0-token barrier/quorum gate.',
	},
);

export const wfNodeInputSchema = Type.Object(
	{
		...makeAgentStepProps(
			true,
			'Member, in-scope pool, or department (first-class composite node: its manager can plan, run internal sub-workflows, and integrate inside shared wt/<wfId>; no "owner"/"boss")',
		),
		run: Type.Optional(runCommandsSchema),
		integration: Type.Optional(
			Type.Enum(["on-overlap", "always", "never"], {
				description: "[run] Trial-merge check if base branch advanced",
			}),
		),
		join: Type.Optional(joinPolicySchema),
		cancelRest: Type.Optional(
			Type.Boolean({
				description:
					"With join: cancel remaining in-flight upstream branches as soon as join passes (race/quorum) or fails (fail-fast)",
			}),
		),
		onFail: Type.Optional(
			Type.Enum(["collect", "cancel", "drain"], {
				description:
					'With join: failure handling while siblings are still running — "collect" (wait for all), "cancel" (abort remaining), or "drain" (re-enter rework immediately while remaining finish on pinned @cN snapshot and steer late findings)',
			}),
		),
		pipe: Type.Optional(pipeSchema),
	},
	{
		description:
			'An Agent step ({ target, goal, ... }), a host 0-token shell gate ({ run: string | string[], integration? }), or a 0-token barrier/quorum/race gate ({ join: "all" | "any" | K, cancelRest? }).',
	},
);

export const wfEdgeObjectSchema = Type.Object({
	from: Type.String({ minLength: 1 }),
	to: Type.String({ minLength: 1 }),
	when: Type.Optional(
		Type.Enum(["always", "pass", "fail"], {
			description: "Default: pass for verdict nodes, always for writers",
		}),
	),
	max: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_LOOP_BOUND,
			description: "Cycle bound",
		}),
	),
	pipe: Type.Optional(barePipeSchema),
	ref: Type.Optional(Type.String({ minLength: 1, description: "Source output slice label" })),
	failFast: Type.Optional(
		Type.Boolean({
			description: "Cycle edge: cancel running parallel loop siblings and re-enter immediately on fail",
		}),
	),
	drain: Type.Optional(
		Type.Boolean({
			description:
				"Cycle edge: re-enter rework immediately on fail while running read-only siblings finish on a pinned @cN snapshot and steer late findings into the rework step",
		}),
	),
	group: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Shared cycle budget group id across multiple loop edges (auto-shared on \"{a, b} -> fix (fail, max=N)\")",
		}),
	),
});

export const wfEdgeInputSchema = Type.Union([
	Type.String({
		minLength: 1,
		description:
			'Arrow DSL: "a -> b -> c", set fan-out/in "{a, b} -> {c, d}", or "{g1, g2} -> fix (fail, max=1..5, failFast|drain, pipe=summary|full|none)" (from = nodeId or upstream <wfId>[/<nodeId>]; grouped max=N shares one loop budget)',
	}),
	wfEdgeObjectSchema,
]);

const outputSchema = Type.Union(
	[Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })],
	{ description: "[graph] Explicit exit node id(s) (auto-inferred when omitted)" },
);

const commonCreateWfProps = {
	nodes: Type.Optional(
		Type.Record(Type.String(), wfNodeInputSchema, {
			description:
				"[graph] Map of nodeId -> Agent step | { run } gate. Disconnected subgraphs launch parallel independent workflows; connected read-only branches run in parallel, while connected writers share one wt/<wfId> serially or on opposite pass/fail branches.",
		}),
	),
	edges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				'[graph] Directed edge(s) (string or array; no "owner"). Multiple incoming edges form a join barrier piping upstream outputs; default guard is pass from { run }/readOnly (including read-only upstream wfId/task; use (always) to join regardless of verdict) and always from writers; cycles require max=1..5.',
		}),
	),
	output: Type.Optional(outputSchema),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Returned/blocked wfId to run or reshape rework round N+1 on its existing wt/<wfId> (omit edges to partial-patch existing nodes and inherit edges)",
		}),
	),
	fromWfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Existing live or archived wfId to clone as template into a new independent workflow (mutually exclusive with wfId; inherits edges/output and unmentioned nodes)",
		}),
	),
	name: Type.Optional(Type.String({ minLength: 1, description: "Workflow label (<=48 chars)" })),
	parentWfId: Type.Optional(
		Type.String({ minLength: 1, description: "Explicit parent wfId (required if multiple active parents)" }),
	),
	includeDeptChanges: Type.Optional(
		Type.Boolean({
			description:
				"For department-owned write workflows: auto-checkpoint uncommitted changes on the department/parent worktree before branching so subordinate branches inherit them cleanly without merge conflicts (defaults to config.deptAutoCheckpoint, true; set false to branch from committed HEAD only)",
		}),
	),
	preview: Type.Optional(
		Type.Boolean({
			description: "Dry-run compile & validate without creating workflows, worktrees, or dispatching tasks",
		}),
	),
};

export const bossCreateWfParametersSchema = Type.Object({
	...commonCreateWfProps,
	...makeAgentStepProps(
		false,
		'[single] "boss" (root goal), member, department, or pool (1-hop shortcut; accepts same step fields as nodes[id])',
	),
	overrideManager: Type.Optional(
		Type.Boolean({ description: "Emergency bypass of sitting manager's direct-chain gate" }),
	),
});

export const memberCreateWfParametersSchema = Type.Object({
	...commonCreateWfProps,
	...makeAgentStepProps(
		false,
		"[single] Direct subordinate, dept, peer, or pool (1-hop shortcut; accepts same step fields as nodes[id])",
	),
});

export type BossCreateWfParams = Static<typeof bossCreateWfParametersSchema>;
export type MemberCreateWfParams = Static<typeof memberCreateWfParametersSchema>;
export type WfNodeInput = Static<typeof wfNodeInputSchema>;
export type WfEdgeObjectInput = Static<typeof wfEdgeObjectSchema>;
export type WfEdgeInput = Static<typeof wfEdgeInputSchema>;

// ---------------------------------------------------------------------------
// update_wf / finish_wf / get_wf schemas
// ---------------------------------------------------------------------------

export const REBIND_EFFECTIVE_MODES = ["handoff", "next_attempt", "now"] as const;
export type RebindEffectiveMode = (typeof REBIND_EFFECTIVE_MODES)[number];

const commonUpdateWfProps = {
	nodeId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Agent node id to amend or rebind (auto-binds to sole node / sole running node / sole unlocked loop target)",
		}),
	),
	target: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Rebind this agent node to a new executor (member id/codename, in-scope pool, or department) without rebuilding the workflow. Works on waiting, running, done, failed, or blocked nodes (non-loop failure recovery included).",
		}),
	),
	effective: Type.Optional(
		Type.Enum([...REBIND_EFFECTIVE_MODES], {
			description:
				'When target rebinding takes effect on a running node (default "handoff"): "handoff" steers the current executor to wrap up and deliver partial progress then cuts over in place (auto-falls back to checkpoint cutover on failure); "next_attempt" lets the current attempt finish and switches on the next activation; "now" immediately stops the current attempt, checkpoints worktree edits, and transfers execution to the new target.',
		}),
	),
	handoffNote: Type.Optional(
		Type.String({
			description: "Optional concise handoff note passed alongside target rebinding to guide the outgoing and incoming executors",
		}),
	),
	title: Type.Optional(Type.String({ description: "New title <=20 chars (empty clears)" })),
	goal: Type.Optional(Type.String({ minLength: 1, description: "New core objective" })),
	files: Type.Optional(Type.Array(Type.String(), { description: "New read-only paths ([] clears)" })),
	writeScope: Type.Optional(writeScopeShorthandSchema),
	context: Type.Optional(Type.String({ description: "New extra facts (empty clears)" })),
	refs: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			maxItems: MAX_WORKFLOW_REFS,
			description:
				'Cross-workflow deliverable refs to attach: "<wfId>[/<nodeId>][@<round>][:<brief|risks|full>]" ([] clears; forbidden on independent nodes)',
		}),
	),
	extendCycles: Type.Optional(
		Type.Union(
			[
				Type.Integer({ minimum: 1, maximum: MAX_LOOP_BOUND }),
				Type.Record(
					Type.String({ minLength: 1 }),
					Type.Integer({ minimum: 1, maximum: MAX_LOOP_BOUND }),
				),
			],
			{
				description:
					'Add 1..5 extra loop iterations (integer extends exhausted/sole loop edge(s); or map { "from -> to": 1..5 }). Auto-resumes loop-blocked workflows.',
			},
		),
	),
	nodes: Type.Optional(
		Type.Record(Type.String(), Type.Union([wfNodeInputSchema, Type.Null()]), {
			description:
				"[in-flight graph edit, single wfId only] Merge future topology nodes on a running workflow: new key adds a waiting node; existing waiting node partial-patches/replaces it; null deletes a waiting node. Completed/running nodes are immutable.",
		}),
	),
	edges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				"[in-flight graph edit, single wfId only] Full revised edge list (same DSL as create_wf; mutually exclusive with addEdges/removeEdges; omit to inherit existing edges when only patching waiting nodes). Already-fired/traversed edges may be removed or rewired as long as the workflow stays one connected component.",
		}),
	),
	addEdges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				"[in-flight graph edit, single wfId only] Incrementally add edge(s) (supports set-arrow DSL like \"draft -> {revA, revB}\"; mutually exclusive with full edges replacement).",
		}),
	),
	removeEdges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				'[in-flight graph edit, single wfId only] Incrementally remove existing edge(s) matching "from -> to" or "{a, b} -> c [(when)]" (mutually exclusive with full edges replacement).',
		}),
	),
	output: Type.Optional(outputSchema),
	preview: Type.Optional(
		Type.Boolean({
			description: "[in-flight graph edit] Dry-run validate and preview the revised graph without mutating state or dispatching tasks",
		}),
	),
};

const updateWfTargetSchema = (description: string) =>
	Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })], {
		description,
	});

export const bossUpdateWfParametersSchema = Type.Object({
	wfId: updateWfTargetSchema(
		'Running or loop-blocked wfId (or Boss root wfId), or an array of wfIds to apply the same patch/refs/extendCycles in batch. Supports "<wfId>/<nodeId>" (or "#<nodeId>") to target a specific node per entry.',
	),
	...commonUpdateWfProps,
	overrideManager: Type.Optional(
		Type.Boolean({ description: "Emergency bypass of sitting manager's direct-chain gate" }),
	),
});

export const memberUpdateWfParametersSchema = Type.Object({
	wfId: updateWfTargetSchema(
		'Running or loop-blocked wfId you own, or an array of wfIds to apply the same patch/refs/extendCycles in batch. Supports "<wfId>/<nodeId>" (or "#<nodeId>") to target a specific node per entry.',
	),
	...commonUpdateWfProps,
});
export type BossUpdateWfParams = Static<typeof bossUpdateWfParametersSchema>;
export type MemberUpdateWfParams = Static<typeof memberUpdateWfParametersSchema>;

const finishItemBossSchema = Type.Object({
	wfId: Type.String({ minLength: 1 }),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "Per-item outcome (overrides top-level outcome for this entry)",
		}),
	),
	summary: Type.Optional(Type.String()),
	merge: Type.Optional(Type.Boolean()),
	strategy: Type.Optional(Type.Enum(["squash", "no-ff"])),
	message: Type.Optional(Type.String()),
});

const finishItemMemberSchema = Type.Object({
	wfId: Type.String({ minLength: 1 }),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "Per-item outcome (overrides top-level outcome for this entry)",
		}),
	),
	summary: Type.Optional(Type.String()),
	merge: Type.Optional(Type.Boolean()),
});

export const bossFinishWfParametersSchema = Type.Object({
	wfId: Type.Optional(Type.String({ description: "Single wfId (or Boss root wfId)" })),
	items: Type.Optional(
		Type.Array(finishItemBossSchema, {
			minItems: 1,
			description: "Batch entries with per-item outcome/summary/merge/strategy/message (subordinates settle before Boss root)",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "done (default: accept/merge) or cancelled (abort and drop worktree)",
		}),
	),
	summary: Type.Optional(Type.String({ description: "Closing summary or cancellation reason" })),
	merge: Type.Optional(Type.Boolean({ description: "done: merge each worktree into base branch and clean up" })),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "merge: root defaults to squash, nested dept is no-ff",
		}),
	),
	message: Type.Optional(Type.String({ description: "merge: custom commit message on root branch" })),
});

export const memberFinishWfParametersSchema = Type.Object({
	wfId: Type.Optional(Type.String({ description: "Single wfId you own" })),
	items: Type.Optional(
		Type.Array(finishItemMemberSchema, {
			minItems: 1,
			description: "Batch entries with per-item outcome/summary/merge",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "done (default) or cancelled (abort and drop worktree)",
		}),
	),
	summary: Type.Optional(Type.String({ description: "Closing summary or cancellation reason" })),
	merge: Type.Optional(Type.Boolean({ description: "done: merge each worktree into dept branch (--no-ff) and clean up" })),
});

export type BossFinishWfParams = Static<typeof bossFinishWfParametersSchema>;
export type MemberFinishWfParams = Static<typeof memberFinishWfParametersSchema>;

export const GET_WF_INCLUDE_VALUES = ["deliverables", "diff", "integration"] as const;
export type GetWfIncludeItem = (typeof GET_WF_INCLUDE_VALUES)[number];

export const GET_WF_DETAIL_VALUES = ["compact", "standard", "full"] as const;
export type GetWfDetailLevel = (typeof GET_WF_DETAIL_VALUES)[number];

export const GET_WF_MIN_MAX_CHARS = 400;
export const GET_WF_MAX_MAX_CHARS = 32_000;

export const bossGetWfParametersSchema = Type.Object({
	wfId: Type.Optional(
		Type.String({
			description:
				'Inspect one workflow ("wf-xxxx") or a single node ("wf-xxxx/<nodeId>" / "wf-xxxx#<nodeId>") for targeted triage',
		}),
	),
	wfIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description:
				'Ordered batch lookup of live or archived workflow IDs (mutually exclusive with wfId; plain reads report unknown/inaccessible IDs in `missing`, while include=["integration"] stays strict fail-closed; ideal in codemode with format="json" and include=["deliverables","diff","integration"])',
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "assigned", "changes", "plan", "ready", "decisions", "profiles", "capabilities"], {
			description:
				"Without wfId: assigned (default), changes (incremental diff since last overview/changes check; initializes baseline on first call), ready/decisions (batch settlement dossiers: diff, runtime vs reported checks, eval, drift & overlaps), plan, profiles, capabilities (live tool exposure & dynamic restrictions), or all",
		}),
	),
	member: Type.Optional(Type.String({ description: "profiles: inspect one visible member" })),
	module: Type.Optional(Type.String({ description: "profiles: filter by familiar module" })),
	format: Type.Optional(
		Type.Enum(["text", "json", "definition"], {
			description:
				'Output format: "text" (default, string), "json" (structured scoped snapshot; resolves directly to an object in codemode), or "definition" (owner-only static create_wf definition for wfId; resolves to an object in codemode)',
		}),
	),
	detail: Type.Optional(
		Type.Enum([...GET_WF_DETAIL_VALUES], {
			description:
				'Output verbosity: "compact" (1-line triage summary / flat JSON without node lists), "standard" (default: deduplicated, folds long boards/notes/stale checks), or "full" (expands boards, notes, full node briefs, and all verification rows)',
		}),
	),
	maxChars: Type.Optional(
		Type.Integer({
			minimum: GET_WF_MIN_MAX_CHARS,
			maximum: GET_WF_MAX_MAX_CHARS,
			description:
				"Optional output budget (400..32000 chars): text truncates cleanly by section priority; json degrades structurally (strips bodies -> rosters -> node details) while staying 100% valid JSON",
		}),
	),
	include: Type.Optional(
		Type.Array(Type.Enum([...GET_WF_INCLUDE_VALUES]), {
			description:
				'Opt-in read-only enrichments: "deliverables" (deliverable bodies + structured fields), "diff" (worktree diff & drift stats across all live workflows), "integration" (zero-side-effect git merge-tree conflict preview)',
		}),
	),
});

export const memberGetWfParametersSchema = Type.Object({
	wfId: Type.Optional(
		Type.String({
			description:
				'Inspect one owned workflow ("wf-xxxx"), single node ("wf-xxxx/<nodeId>"), step assignment, or direct parent',
		}),
	),
	wfIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description:
				'Ordered batch lookup of visible live or archived workflow IDs (mutually exclusive with wfId; plain reads report unknown/inaccessible IDs in `missing`, while include=["integration"] stays strict fail-closed; ideal in codemode with format="json" and include=["deliverables","diff","integration"])',
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "changes", "ready", "decisions", "profiles", "capabilities"], {
			description:
				"Without wfId: all (default), changes (incremental diff since last all/changes check; initializes baseline on first call), ready/decisions (managers: batch settlement dossiers), profiles, or capabilities (live tool exposure & dynamic restrictions)",
		}),
	),
	member: Type.Optional(Type.String({ description: "profiles: inspect one visible member" })),
	module: Type.Optional(Type.String({ description: "profiles: filter by familiar module" })),
	format: Type.Optional(
		Type.Enum(["text", "json", "definition"], {
			description:
				'Output format: "text" (default, string), "json" (structured scoped snapshot; resolves directly to an object in codemode), or "definition" (owner-only static create_wf definition for wfId; resolves to an object in codemode)',
		}),
	),
	detail: Type.Optional(
		Type.Enum([...GET_WF_DETAIL_VALUES], {
			description:
				'Output verbosity: "compact" (1-line triage summary / flat JSON without node lists), "standard" (default: deduplicated, folds long boards/notes/stale checks), or "full" (expands boards, notes, full node briefs, and all verification rows)',
		}),
	),
	maxChars: Type.Optional(
		Type.Integer({
			minimum: GET_WF_MIN_MAX_CHARS,
			maximum: GET_WF_MAX_MAX_CHARS,
			description:
				"Optional output budget (400..32000 chars): text truncates cleanly by section priority; json degrades structurally while staying 100% valid JSON",
		}),
	),
	include: Type.Optional(
		Type.Array(Type.Enum([...GET_WF_INCLUDE_VALUES]), {
			description:
				'Opt-in read-only enrichments: "deliverables" (deliverable bodies + structured fields), "diff" (worktree diff & drift stats across all live workflows), "integration" (zero-side-effect git merge-tree conflict preview)',
		}),
	),
});

export type BossGetWfParams = Static<typeof bossGetWfParametersSchema>;
export type MemberGetWfParams = Static<typeof memberGetWfParametersSchema>;

/**
 * Codemode programmatic output schema for `get_wf`:
 * - `format: "text"` resolves to a string
 * - `format: "json"` / `"definition"` resolves directly to the parsed JSON object (no `JSON.parse` needed in codemode)
 * Direct model calls continue to receive `content: [{ type: "text", text }]` unchanged.
 */
export const getWfOutputSchema = Type.Union([
	Type.String(),
	Type.Record(Type.String(), Type.Unknown()),
]);

// ---------------------------------------------------------------------------
// Single-source tool descriptions for wf-* tools (Boss & Manager isomorphic)
// ---------------------------------------------------------------------------

export type WfToolScope = "boss" | "member";

export function createWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	const noun = scope === "boss" ? "one-shot workflow(s)" : "department workflow(s)";
	const shortcutNote =
		scope === "boss"
			? 'for root (target="boss") or standalone 1-hop dispatch'
			: "for standalone 1-hop dispatch (direct report/department/peer/pool)";
	const snippetPrefix = scope === "boss" ? "Launch/rework workflows" : "Launch/rework department workflows";
	const snippetTail = scope === "boss" ? " (target='boss' for root)" : "";
	return {
		description: `[model-only] Launch ${noun} or rework/reshape a returned wfId (round N+1 on its wt/<wfId>). Two exclusive forms: (1) graph workspace { nodes, edges?, output? } (no "owner"/"boss" nodes) — disconnected subgraphs run as parallel independent workflows (own wfId & lazy wt/<wfId>; use disconnected nodes for parallel write departments), while connected graphs (serial stages, multi-input joins, pass/fail branches, 0-token { run } gates, and max=1..5 bounded cycles) share one wt/<wfId> with 0 superior wake-ups. Any node target may be a member, pool, or whole department whose manager sub-orchestrates inside wt/<wfId>, e.g. { nodes: { produce: { target: "department-a", goal: "Produce and integrate the requested result." }, evaluate: { target: "evaluation-pool", goal: "Independently evaluate the result.", independent: true } }, edges: ["produce -> evaluate", "evaluate -> produce (fail, max=2)"] }; (2) 1-node shortcut { target, goal, ... } ${shortcutNote}.`,
		promptSnippet: `${snippetPrefix}: { nodes, edges } graph (parallel subgraphs, composite dept nodes, joins, branches, { run } gates & bounded loops) or { target, goal } shortcut${snippetTail}.`,
	};
}

export function updateWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	return scope === "boss"
		? {
				description:
					'[model-only] Amend running workflow node(s) (or Boss root) in-flight, rebind an agent node to a new executor (target + effective: "handoff" | "next_attempt" | "now", preserving worktree & attempt history), edit future graph topology (nodes/edges/output/preview), or extend bounded loop budgets via extendCycles (auto-resuming loop-blocked workflows). Pass wfId as a single id or array of ids (supporting "<wfId>/<nodeId>") to broadcast patches/refs/extendCycles; use create_wf({ wfId, ... }) for round N+1 rework.',
				promptSnippet: "Amend running node(s)/Boss root, rebind a node target (handoff/next_attempt/now), edit future topology, or extend loop cycles.",
			}
		: {
				description:
					'[model-only] Amend running workflow node(s) you own in-flight, rebind an agent node to a new executor (target + effective: "handoff" | "next_attempt" | "now", preserving worktree & attempt history), edit future graph topology (nodes/edges/output/preview), or extend bounded loop budgets via extendCycles (auto-resuming loop-blocked workflows). Pass wfId as a single id or array of ids (supporting "<wfId>/<nodeId>") to broadcast patches/refs/extendCycles; use create_wf({ wfId, ... }) for round N+1 rework.',
				promptSnippet: "Amend running node(s), rebind a node target (handoff/next_attempt/now), edit future topology, or extend loop cycles you own.",
			};
}

export function finishWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	return scope === "boss"
		? {
				description: "[model-only] Settle/merge returned workflows, cancel running/blocked workflows, or close Boss root.",
				promptSnippet: "Settle/merge, cancel workflows, or close Boss root.",
			}
		: {
				description: "[model-only] Settle/merge returned workflows into your department branch, or cancel workflows you own.",
				promptSnippet: "Settle/merge or cancel workflows you own.",
			};
}

export function getWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	return scope === "boss"
		? {
				description: "[model + codemode] Inspect live workflows, queues, team plans, capabilities, or member profiles (codemode: tools.getWf(...)).",
				promptSnippet: "Inspect workflows, queues, plans, capabilities, or member profiles.",
			}
		: {
				description: "[model + codemode] Inspect your assignments, owned workflows, queues, capabilities, or visible member profiles (codemode: tools.getWf(...)).",
				promptSnippet: "Inspect assignments, owned workflows, queues, capabilities, or visible member profiles.",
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
	"goal",
	"title",
	"files",
	"writeScope",
	"readOnly",
	"context",
	"refs",
	"isolate",
	"contextMode",
	"independent",
] as const;

const BOSS_SELF_TARGETS = new Set(["boss", "self", "me"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Fail-closed guard rejecting legacy/unknown keys in `create_wf` input (top-level and `nodes{}`). */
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
			edges?: GraphEdgeInput[];
			hasExplicitEdges?: boolean;
			output?: string[];
			title?: string;
			goal?: string;
			files?: string[];
			writeScope?: string[];
			context?: string;
			refs?: string[];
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
	const name = raw.name?.trim() || undefined;
	const parentWfId = raw.parentWfId?.trim() || undefined;
	const hasNodes = raw.nodes !== undefined;
	const hasTargetField = raw.target !== undefined;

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
			const nodes: Record<string, GraphNodeInput> = {};
			for (const [id, def] of Object.entries(rawNodes)) {
				const nodeTarget = def.target?.trim();
				if (nodeTarget && BOSS_SELF_TARGETS.has(nodeTarget.toLowerCase())) {
					throw new Error(
						`Node "${id}": Target "boss" is only valid as a top-level root objective: create_wf({ target: "boss", goal }); never include "boss" inside nodes.`,
					);
				}
				const coercedRun = typeof def.run === "string" ? [def.run] : def.run;
				nodes[id] = {
					...(def.target !== undefined ? { target: def.target } : {}),
					...(def.goal !== undefined ? { goal: def.goal } : {}),
					...(coercedRun !== undefined ? { run: coercedRun } : {}),
					...(def.title !== undefined ? { title: def.title } : {}),
					...(def.context !== undefined ? { context: def.context } : {}),
					...(def.refs !== undefined ? { refs: def.refs } : {}),
					...(def.files !== undefined ? { files: def.files } : {}),
					...(def.writeScope !== undefined ? { writeScope: def.writeScope } : {}),
					...(def.readOnly !== undefined ? { readOnly: def.readOnly } : {}),
					...(def.isolate !== undefined ? { isolate: def.isolate } : {}),
					...(def.contextMode !== undefined ? { contextMode: def.contextMode } : {}),
					...(def.independent !== undefined ? { independent: def.independent } : {}),
					...(def.pipe !== undefined ? { pipe: def.pipe as GraphPipeMode } : {}),
					...(def.integration !== undefined ? { integration: def.integration } : {}),
					...(def.join !== undefined ? { join: def.join as GraphJoinPolicy } : {}),
					...(def.cancelRest !== undefined ? { cancelRest: def.cancelRest } : {}),
					...(def.onFail !== undefined ? { onFail: def.onFail as GraphJoinOnFailMode } : {}),
				};
			}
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
				nodes,
				...(coercedEdges.length ? { edges: coercedEdges } : {}),
				...(raw.edges !== undefined ? { hasExplicitEdges: true } : {}),
				...(output?.length ? { output } : {}),
				...(topOverride ? { overrideManager: true } : {}),
				...(raw.preview === true ? { preview: true } : {}),
			};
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
			raw.independent !== undefined
		) {
			throw new Error(
				"create_wf({ fromWfId, ... }) without nodes only accepts name, parentWfId, title, goal, files, writeScope, context, preview, and overrideManager; pass nodes to change execution mode.",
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
		const nodes: Record<string, GraphNodeInput> = {};
		for (const [id, def] of Object.entries(rawNodes)) {
			const nodeTarget = def.target?.trim();
			if (nodeTarget && BOSS_SELF_TARGETS.has(nodeTarget.toLowerCase())) {
				throw new Error(
					`Node "${id}": Target "boss" is only valid as a top-level root objective: create_wf({ target: "boss", goal }); never include "boss" inside nodes.`,
				);
			}
			const coercedRun = typeof def.run === "string" ? [def.run] : def.run;
			nodes[id] = {
				...(def.target !== undefined ? { target: def.target } : {}),
				...(def.goal !== undefined ? { goal: def.goal } : {}),
				...(coercedRun !== undefined ? { run: coercedRun } : {}),
				...(def.title !== undefined ? { title: def.title } : {}),
				...(def.context !== undefined ? { context: def.context } : {}),
				...(def.refs !== undefined ? { refs: def.refs } : {}),
				...(def.files !== undefined ? { files: def.files } : {}),
				...(def.writeScope !== undefined ? { writeScope: def.writeScope } : {}),
				...(def.readOnly !== undefined ? { readOnly: def.readOnly } : {}),
				...(def.isolate !== undefined ? { isolate: def.isolate } : {}),
				...(def.contextMode !== undefined ? { contextMode: def.contextMode } : {}),
				...(def.independent !== undefined ? { independent: def.independent } : {}),
				...(def.pipe !== undefined ? { pipe: def.pipe as GraphPipeMode } : {}),
				...(def.integration !== undefined ? { integration: def.integration } : {}),
				...(def.join !== undefined ? { join: def.join as GraphJoinPolicy } : {}),
				...(def.cancelRest !== undefined ? { cancelRest: def.cancelRest } : {}),
				...(def.onFail !== undefined ? { onFail: def.onFail as GraphJoinOnFailMode } : {}),
			};
		}
		const coercedEdges: GraphEdgeInput[] =
			typeof raw.edges === "string"
				? raw.edges.trim()
					? [raw.edges]
					: []
				: Array.isArray(raw.edges)
					? (raw.edges as GraphEdgeInput[])
					: [];
		return {
			mode: "graph",
			...(wfId ? { wfId } : {}),
			...(name ? { name } : {}),
			...(parentWfId ? { parentWfId } : {}),
			nodes,
			...(coercedEdges.length ? { edges: coercedEdges } : {}),
			...(raw.edges !== undefined ? { hasExplicitEdges: true } : {}),
			...(output?.length ? { output } : {}),
			...(topOverride ? { overrideManager: true } : {}),
			...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
			...(raw.preview === true ? { preview: true } : {}),
		};
	}

	if (!hasTargetField) {
		if (wfId) {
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
				raw.independent !== undefined
			) {
				throw new Error(
					"create_wf({ wfId, ... }) topology-clone rework only accepts name, title, goal, files, writeScope, context, preview, and overrideManager; pass nodes explicitly to change topology or execution mode.",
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
				...(topOverride ? { overrideManager: true } : {}),
				...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
				...(raw.preview === true ? { preview: true } : {}),
			};
		}
		throw new Error(
			"create_wf requires either { nodes, edges?, output? } (graph workspace) or { target, goal, ... } (1-node shortcut).",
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
			raw.contextMode !== undefined ||
			raw.independent !== undefined ||
			raw.refs !== undefined
		) {
			throw new Error(
				'create_wf({ target: "boss" }) only accepts goal, title (or name), files, and context (forbids wfId, parentWfId, writeScope, readOnly, isolate, contextMode, independent, refs).',
			);
		}
		if (!goal) throw new Error('create_wf({ target: "boss" }) requires a non-empty goal.');
		const rootTitle = title || name;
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
		...(raw.contextMode !== undefined ? { contextMode: raw.contextMode as ContextMode } : {}),
		...(independent ? { independent: true } : {}),
	};
	return {
		mode: "graph",
		...(wfId ? { wfId } : {}),
		...(name ? { name } : title ? { name: title } : {}),
		...(parentWfId ? { parentWfId } : {}),
		nodes: { step: stepNode },
		...(topOverride ? { overrideManager: true } : {}),
		...(raw.includeDeptChanges !== undefined ? { includeDeptChanges: raw.includeDeptChanges } : {}),
		...(raw.preview === true ? { preview: true } : {}),
		isSingleShortcut: true,
	};
}
