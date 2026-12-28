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
	levenshtein,
	type GraphEdgeInput,
	type GraphJoinOnFailMode,
	type GraphJoinPolicy,
	type GraphNodeInput,
	type GraphPipeMode,
} from "../workflow/graph-model.ts";

export { parseWriteScopeShorthand };

export const MAX_GRAPH_PRESETS = 32;
export const PRESET_NAME_RE = /^[A-Za-z0-9._-]{1,48}$/;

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
				d('Cross-workflow deliverable refs: "<wfId>[/<nodeId>][@<round>][#<itemId>][:<brief|risks|full>]" (use #<itemId> to inject a single named deliverable fragment; default: brief; forbidden on independent nodes)'),
			),
		),
		isolate: Type.Optional(Type.Boolean(d("Git worktree isolation (write default: true)"))),
		snapshotId: Type.Optional(
			Type.String({
				minLength: 1,
				...d(
					'Bind an existing integration snapshot ("snap-*") directly to this read-only Agent or { run } step: mounts session [CWD] read-only on the snapshot, holds it against drop/eviction/merge until completion, verifies Git tree integrity before & after, and records verdict/check attestation into the snapshot\'s Tree Provenance',
				),
			}),
		),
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

const wfNodeInputProps = {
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
};

export const wfNodeInputSchema = Type.Object(wfNodeInputProps, {
	description:
		'An Agent step ({ target, goal, ... }), a host 0-token shell gate ({ run: string | string[], integration? }), or a 0-token barrier/quorum/race gate ({ join: "all" | "any" | K, cancelRest? }).',
});

export const wfPresetSchema = Type.Object(
	{
		target: Type.Optional(
			Type.String({
				minLength: 1,
				description: 'Default executor (member, in-scope pool, or department; no "boss"/"owner")',
			}),
		),
		instructions: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"Static creation-time shared requirements prepended to referencing nodes' context as [SHARED REQUIREMENTS] (dispatcher-authored only; safe with independent: true, never pulls [BOARD]/[FACTS] or upstream outputs)",
			}),
		),
		context: Type.Optional(
			Type.String({
				description: "Additional static shared facts prepended before referencing nodes' own context",
			}),
		),
		files: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Shared read-only reference paths prepended and deduplicated before the node's effective files (in clones/rework, a non-empty node.files replaces template files before preset prepend; omit node.files to keep template files; pass [] to clear all)",
			}),
		),
		refs: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				maxItems: MAX_WORKFLOW_REFS,
				description:
					"Shared cross-workflow deliverable refs prepended and deduplicated before the node's effective refs (in clones/rework, a non-empty node.refs replaces template refs before preset prepend; omit node.refs to keep template refs; pass [] to clear all; forbidden if preset or referencing node has independent: true)",
			}),
		),
		readOnly: Type.Optional(Type.Boolean({ description: "Default readOnly flag" })),
		independent: Type.Optional(
			Type.Boolean({
				description: 'Default clean-room independent flag (forces pipe="none" and strips [BOARD]/[FACTS])',
			}),
		),
		contextMode: Type.Optional(contextModeSchema),
		pipe: Type.Optional(pipeSchema),
		isolate: Type.Optional(Type.Boolean({ description: "Default worktree isolation flag" })),
		snapshotId: Type.Optional(
			Type.String({
				minLength: 1,
				description: 'Default integration snapshot ("snap-*") bound read-only to referencing Agent nodes',
			}),
		),
	},
	{
		description:
			'Named reusable Agent step preset referenced by nodes via use: "<presetName>". Compile-time expanded into each referencing node; never accepts writeScope, goal, title, run, join, or nested use.',
	},
);

export const wfCreateNodeInputSchema = Type.Object(
	{
		use: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					'Preset name from top-level presets to inherit Agent defaults, shared instructions, and files from (Agent steps only; scalars follow node > preset > cloned base; instructions prepend to node\'s effective context; preset files/refs prepend before node.files/refs — or cloned base when omitted — while non-empty node patches replace cloned base; context:"" clears inherited template context while keeping preset instructions/context, whereas files:[]/refs:[] clear both preset and inherited lists)',
			}),
		),
		...wfNodeInputProps,
	},
	{
		description:
			'An Agent step ({ target, goal, use?, ... }), a host 0-token shell gate ({ run: string | string[], integration? }), or a 0-token barrier/quorum/race gate ({ join: "all" | "any" | K, cancelRest? }).',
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
		Type.Record(Type.String(), wfCreateNodeInputSchema, {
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
	presets: Type.Optional(
		Type.Record(Type.String(), wfPresetSchema, {
			description:
				'[graph] Named reusable Agent step presets referenced explicitly via nodes[id].use (compile-time expanded; works in fresh graphs, rework, and fromWfId clones; skips unreferenced { run }/{ join }/other nodes cleanly; forbids writeScope/goal/title/run/join).',
		}),
	),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Returned/blocked wfId to run or reshape rework round N+1 on its existing wt/<wfId> (omit edges to partial-patch existing nodes and inherit edges)",
		}),
	),
	fromWfId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				'Existing live or archived wfId to clone as template into a new independent workflow (browse recent reusable topologies via get_wf({ section: "templates" }); mutually exclusive with wfId; inherits edges/output and unmentioned nodes)',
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
export type WfCreateNodeInput = Static<typeof wfCreateNodeInputSchema>;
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
				'[graph edit, single wfId only] Merge/append topology nodes on a running or awaiting_settlement workflow (1-node shortcuts use node id "step"): new key adds a waiting node continuing from existing outputs/worktree; existing waiting node partial-patches/replaces it; null deletes a waiting node. Completed/running nodes stay intact without re-running.',
		}),
	),
	edges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				"[graph edit, single wfId only] Full revised edge list (same DSL as create_wf; mutually exclusive with addEdges/removeEdges; omit to inherit existing edges when only patching waiting nodes). Already-fired/traversed edges may be removed or rewired as long as the workflow stays one connected component.",
		}),
	),
	addEdges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				'[graph edit, single wfId only] Incrementally add edge(s) on a running or awaiting_settlement workflow (e.g. ["step -> check", "check -> inspect (pass)", "inspect -> step (fail, max=2)"]; mutually exclusive with full edges replacement).',
		}),
	),
	removeEdges: Type.Optional(
		Type.Union([Type.String({ minLength: 1 }), Type.Array(wfEdgeInputSchema)], {
			description:
				'[graph edit, single wfId only] Incrementally remove existing edge(s) matching "from -> to" or "{a, b} -> c [(when)]" (mutually exclusive with full edges replacement).',
		}),
	),
	output: Type.Optional(outputSchema),
	preview: Type.Optional(
		Type.Boolean({
			description: "[graph edit] Dry-run validate and preview the revised graph (including preserved nodes and invalidated/superseded outputs or verifications) without mutating state or dispatching tasks",
		}),
	),
};

const updateWfTargetSchema = (description: string) =>
	Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })], {
		description,
	});

export const bossUpdateWfParametersSchema = Type.Object({
	wfId: updateWfTargetSchema(
		'Running, awaiting_settlement (for graph extension via nodes/addEdges), or loop-blocked wfId (or Boss root wfId), or an array of wfIds to apply the same patch/refs/extendCycles in batch. Supports "<wfId>/<nodeId>" (or "#<nodeId>") to target a specific node per entry.',
	),
	...commonUpdateWfProps,
	overrideManager: Type.Optional(
		Type.Boolean({ description: "Emergency bypass of sitting manager's direct-chain gate" }),
	),
});

export const memberUpdateWfParametersSchema = Type.Object({
	wfId: updateWfTargetSchema(
		'Running, awaiting_settlement (for graph extension via nodes/addEdges), or loop-blocked wfId you own, or an array of wfIds to apply the same patch/refs/extendCycles in batch. Supports "<wfId>/<nodeId>" (or "#<nodeId>") to target a specific node per entry.',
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
	strategy: Type.Optional(Type.Enum(["squash", "no-ff", "linear"])),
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
		Type.Enum(["squash", "no-ff", "linear"], {
			description: "merge: root defaults to squash (or linear to replay atomic commits linearly, or no-ff); nested dept is no-ff",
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
		Type.Enum(["all", "assigned", "changes", "plan", "ready", "decisions", "profiles", "capabilities", "templates"], {
			description:
				'Without wfId: assigned (default), changes (incremental diff since last overview/decisions/changes check; initializes baseline on first call), ready (settlement dossiers: diff, runtime vs reported checks, eval, drift & overlaps), decisions (one-shot objective dashboard: TEAM, REQUIRES ATTENTION, all-dept DELIVERY, VERIFICATION bg_tasks, ACTIVE members & CHANGES SINCE LAST VIEW; pass detail="compact" for concise view), templates (deduplicated recent reusable workflow topologies with flow, live target rebind checks & fromWfId override hints), plan, profiles, capabilities (live tool exposure & dynamic restrictions), or all',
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
		Type.Enum(["all", "changes", "ready", "decisions", "profiles", "capabilities", "templates"], {
			description:
				'Without wfId: all (default), changes (incremental diff since last all/decisions/changes check; initializes baseline on first call), ready (managers: settlement dossiers), decisions (managers: one-shot objective dashboard covering TEAM, REQUIRES ATTENTION, sub-dept DELIVERY, VERIFICATION, ACTIVE & CHANGES SINCE LAST VIEW; pass detail="compact" for concise view), templates (deduplicated recent reusable workflow topologies in scope with live target rebind checks & fromWfId override hints), profiles, or capabilities (live tool exposure & dynamic restrictions)',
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
			? 'root (target="boss") or standalone 1-hop dispatch'
			: "standalone 1-hop dispatch (direct report/department/peer/pool)";
	const snippetPrefix = scope === "boss" ? "Launch/rework workflows" : "Launch/rework department workflows";
	const snippetTail = scope === "boss" ? " (target='boss' for root)" : "";
	return {
		description:
			`[model-only] Launch ${noun} as a { nodes, edges?, output?, presets? } graph (default; no "owner"/"boss" nodes; connected nodes share one wt/<wfId> with 0 superior wake-ups; amend mid-flight via update_wf without rebuilding) or rework a returned wfId (round N+1 on wt/<wfId>). ` +
			`Patterns: ` +
			`(1) work -> check ({ run } gate): { nodes: { work: { target: "A", goal: "..." }, check: { run: "..." } }, edges: "work -> check" }; ` +
			`(2) work -> evaluate & (3) fail-back loop (any node target may be a member, pool, or whole department sub-orchestrating inside wt/<wfId>): { nodes: { produce: { target: "department-a", goal: "Produce and integrate the requested result." }, evaluate: { target: "evaluation-pool", goal: "Independently evaluate the result.", independent: true } }, edges: ["produce -> evaluate", "evaluate -> produce (fail, max=2)"] }; ` +
			`(4) parallel & join: disjoint subgraphs run as parallel independent workflows (own wfId & lazy wt/<wfId>; use for parallel write departments), or fan-in via "{a, b} -> merge" / { join: "all"|"any"|K, cancelRest?, onFail? }; ` +
			`(5) 1-node shortcut { target, goal, ... } only for ${shortcutNote}; ` +
			`(6) advanced: bounded loops (max=1..5, failFast/drain), presets + nodes[id].use (works with fresh graphs, rework, and fromWfId clones without affecting { run }/{ join } or other nodes), refs ("wf-xxx#id"), and preview: true.`,
		promptSnippet: `${snippetPrefix}: default { nodes, edges } graph (work->check { run }, work->eval, fail-back loops, parallel/join, composite depts, presets) or 1-node { target, goal } shortcut${snippetTail}; adapt mid-flight via update_wf.`,
	};
}

export function updateWfToolDocs(scope: WfToolScope): { description: string; promptSnippet: string } {
	return scope === "boss"
		? {
				description:
					'[model-only] Amend running workflow node(s) (or Boss root) in-flight, rebind an agent node to a new executor (target + effective: "handoff" | "next_attempt" | "now", preserving worktree & attempt history), evolve/append graph topology on running or awaiting_settlement workflows via nodes/addEdges/removeEdges/edges/output/preview (preserving completed nodes, verifications, and wt/<wfId> without rewriting the whole graph; 1-node shortcuts use node id "step"), or extend bounded loop budgets via extendCycles (auto-resuming loop-blocked workflows). Pass wfId as a single id or array of ids (supporting "<wfId>/<nodeId>") to broadcast patches/refs/extendCycles; use create_wf({ wfId, ... }) for round N+1 rework.',
				promptSnippet: "Amend running node(s)/Boss root, rebind a node target (handoff/next_attempt/now), evolve running or awaiting_settlement topology, or extend loop cycles.",
			}
		: {
				description:
					'[model-only] Amend running workflow node(s) you own in-flight, rebind an agent node to a new executor (target + effective: "handoff" | "next_attempt" | "now", preserving worktree & attempt history), evolve/append graph topology on running or awaiting_settlement workflows via nodes/addEdges/removeEdges/edges/output/preview (preserving completed nodes, verifications, and wt/<wfId> without rewriting the whole graph; 1-node shortcuts use node id "step"), or extend bounded loop budgets via extendCycles (auto-resuming loop-blocked workflows). Pass wfId as a single id or array of ids (supporting "<wfId>/<nodeId>") to broadcast patches/refs/extendCycles; use create_wf({ wfId, ... }) for round N+1 rework.',
				promptSnippet: "Amend running node(s), rebind a node target (handoff/next_attempt/now), evolve running or awaiting_settlement topology, or extend loop cycles you own.",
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
	"snapshotId",
	"contextMode",
	"independent",
] as const;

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
		const nodeInput: GraphNodeInput = {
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
			...(def.snapshotId !== undefined ? { snapshotId: def.snapshotId } : {}),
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
	const name = raw.name?.trim() || undefined;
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
			raw.independent !== undefined
		) {
			throw new Error(
				"create_wf({ fromWfId, ... }) without nodes only accepts name, parentWfId, title, goal, files, writeScope, context, refs, snapshotId, preview, and overrideManager; pass nodes to change execution mode.",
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
			nodes: parsed.nodes,
			...(parsed.presets ? { presets: parsed.presets } : {}),
			...(parsed.nodeUses ? { nodeUses: parsed.nodeUses } : {}),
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
				raw.independent !== undefined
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
			raw.refs !== undefined
		) {
			throw new Error(
				'create_wf({ target: "boss" }) only accepts goal, title (or name), files, and context (forbids wfId, parentWfId, writeScope, readOnly, isolate, snapshotId, contextMode, independent, refs).',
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
		...(raw.snapshotId !== undefined ? { snapshotId: raw.snapshotId } : {}),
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
