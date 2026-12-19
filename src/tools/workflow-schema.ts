/**
 * Shared TypeBox schema for the unified `workflow` tool (Boss and sitting Manager isomorphic).
 *
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import { Type, type Static } from "typebox";
import { END_BRANCH, MAX_LOOP_BOUND, MAX_RUN_COMMANDS, OWNER_NODE } from "../workflow/graph-model.ts";
import { writeScopeShorthandSchema } from "./create-task-schema.ts";

export { GRAPH_BADGE_LEGEND, renderWorkflowGraph } from "../workflow/graph-render.ts";

const pipeSchema = Type.Union([Type.Literal("summary"), Type.Literal("full"), Type.Literal("none")], {
	description: 'Upstream output piping: "summary" (default), "full", or "none"',
});

export const workflowNodeInputSchema = Type.Object({
	target: Type.Optional(
		Type.String({ minLength: 1, description: "Agent node: member, department manager, or in-scope pool" }),
	),
	goal: Type.Optional(Type.String({ minLength: 1, description: "Agent: objective (required); checkpoint: decision note" })),
	run: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			maxItems: MAX_RUN_COMMANDS,
			description: "Run node: shell commands in the inherited upstream worktree (0 tokens; pass/fail; no git push)",
		}),
	),
	owner: Type.Optional(Type.Literal(true, { description: "Checkpoint node: pause and wake the owner until resume" })),
	title: Type.Optional(Type.String({ description: "Agent: short title (<=20 chars)" })),
	context: Type.Optional(Type.String({ description: "Agent: extra context not in [BOARD] or upstream pipe" })),
	files: Type.Optional(Type.Array(Type.String(), { description: "Agent: read-only reference paths" })),
	writeScope: Type.Optional(writeScopeShorthandSchema),
	readOnly: Type.Optional(
		Type.Boolean({ description: "Agent: read-only pass/fail evaluation (auto for reviewer/explorer/independent)" }),
	),
	isolate: Type.Optional(Type.Boolean({ description: "Agent: git worktree isolation (write nodes default true)" })),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description: "Agent: session context policy",
		}),
	),
	independent: Type.Optional(Type.Boolean({ description: "Agent: clean-room read-only run (pipe none)" })),
	pipe: Type.Optional(pipeSchema),
	integration: Type.Optional(
		Type.Union([Type.Literal("on-overlap"), Type.Literal("always"), Type.Literal("never")], {
			description: "Run: trial-merge check when the base branch advanced",
		}),
	),
});

export const workflowEdgeObjectSchema = Type.Object({
	from: Type.String({ minLength: 1, description: 'Source node id, "owner", or external taskId' }),
	to: Type.String({ minLength: 1, description: 'Target node id or "owner"' }),
	when: Type.Optional(
		Type.String({ minLength: 1, description: '"always" | "pass" | "fail" | checkpoint branch label' }),
	),
	max: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LOOP_BOUND, description: "Loop bound on a loop-closing edge" })),
	pipe: Type.Optional(pipeSchema),
	ref: Type.Optional(Type.String({ minLength: 1, description: "Slice label within the source output" })),
});

export const workflowEdgeInputSchema = Type.Union([
	Type.String({
		minLength: 1,
		description: 'Arrow chain, e.g. "fix -> check -> verify", "check -> fix (fail, max=2)", "audit#F1 -> fix (fail)"',
	}),
	workflowEdgeObjectSchema,
]);

export const workflowParametersSchema = Type.Object({
	action: Type.Union(
		[
			Type.Literal("create"),
			Type.Literal("resume"),
			Type.Literal("add"),
			Type.Literal("status"),
			Type.Literal("retry"),
			Type.Literal("cancel"),
		],
		{
			description:
				"create: start a graph; resume: continue past a paused checkpoint; add: extend an active graph; status: show topology; retry: re-run blocked nodes; cancel: cancel a graph or nodes.",
		},
	),
	workflowId: Type.Optional(
		Type.String({ minLength: 1, description: "Workflow id (resume/add/retry/cancel; optional for status)" }),
	),
	name: Type.Optional(Type.String({ minLength: 1, description: "create: short label (<=48 chars)" })),
	parentTaskId: Type.Optional(Type.String({ minLength: 1, description: "create: explicit parent taskId" })),
	nodes: Type.Optional(
		Type.Record(Type.String(), workflowNodeInputSchema, {
			description:
				`create/add: node id -> { target, goal } | { run: [...] } | { owner: true }. "${OWNER_NODE}" is the reserved start/end boundary.`,
		}),
	),
	edges: Type.Optional(
		Type.Array(workflowEdgeInputSchema, {
			description:
				"create/add: arrows between node ids. Nodes without incoming/outgoing edges connect to owner. Loops need max=N or a checkpoint.",
		}),
	),
	nodeId: Type.Optional(Type.String({ minLength: 1, description: "resume: paused checkpoint id (optional if only one)" })),
	branch: Type.Optional(
		Type.String({ minLength: 1, description: `resume: outgoing branch label, or "${END_BRANCH}" to stop at this checkpoint` }),
	),
	note: Type.Optional(Type.String({ description: "resume: instruction piped to the next nodes" })),
	nodeIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "retry/cancel: subset of node ids" }),
	),
	closeSources: Type.Optional(
		Type.Boolean({ description: "add (default true): close read-only delivered external source tasks it consumes" }),
	),
	resetRounds: Type.Optional(Type.Boolean({ description: "retry: reset loop counters on the retried nodes" })),
	reason: Type.Optional(Type.String({ description: "cancel: reason note" })),
});

export type WorkflowNodeInput = Static<typeof workflowNodeInputSchema>;
export type WorkflowEdgeObjectInput = Static<typeof workflowEdgeObjectSchema>;
export type WorkflowEdgeInput = Static<typeof workflowEdgeInputSchema>;
export type WorkflowToolParams = Static<typeof workflowParametersSchema>;
