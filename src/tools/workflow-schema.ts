/**
 * Shared TypeBox schema for the unified `workflow` tool (Boss and sitting Manager isomorphic).
 *
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import { Type, type Static } from "typebox";
import { writeScopeShorthandSchema } from "./create-task-schema.ts";

export const workflowEdgeObjectSchema = Type.Object({
	from: Type.String({
		minLength: 1,
		description: "Upstream node id in this workflow, or an external taskId (e.g. t-123)",
	}),
	condition: Type.Optional(
		Type.Union(
			[
				Type.Literal("delivered"),
				Type.Literal("passed"),
				Type.Literal("accepted"),
				Type.Literal("merged"),
			],
			{
				description:
					'When the edge satisfies: "delivered" | "passed" | "accepted" | "merged" (defaults: gate/eval -> "passed", readOnly work -> "delivered", write work -> "merged")',
			},
		),
	),
	when: Type.Optional(
		Type.Union([Type.Literal("always"), Type.Literal("pass"), Type.Literal("fail")], {
			description:
				'Outcome branch filter: "always" | "pass" | "fail" (defaults: gate/eval -> "pass", work -> "always")',
		}),
	),
	ref: Type.Optional(
		Type.String({
			minLength: 1,
			description: 'Optional anchor/slice label within upstream output (e.g. "F1")',
		}),
	),
});

export const workflowEdgeInputSchema = Type.Union([
	Type.String({
		minLength: 1,
		description:
			'Edge shorthand: "nodeId", "nodeId:delivered", "nodeId:passed", "nodeId:merged", "nodeId:fail", "nodeId#ref", or "nodeId#ref:delivered"',
	}),
	workflowEdgeObjectSchema,
]);

export const workflowReworkLoopSchema = Type.Object({
	rework: Type.String({
		minLength: 1,
		description: "Ancestor work node id to rework automatically on fail",
	}),
	maxRounds: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 5,
			description: "Max automatic rework rounds before blocking (1..5, default 2)",
		}),
	),
});

export const workflowInlineEvalSchema = Type.Object({
	target: Type.String({
		minLength: 1,
		description: "Evaluator target (reviewer/explorer member, department manager, or reviewer pool)",
	}),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional evaluation criteria / prompt override",
		}),
	),
	independent: Type.Optional(
		Type.Boolean({
			description: "Clean-room evaluation without upstream pipe or history",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description: 'Session context policy ("continue" | "fresh" | "distilled")',
		}),
	),
});

export const workflowNodeInputSchema = Type.Object({
	id: Type.String({
		minLength: 1,
		description: "Unique node id within this workflow (1..48 chars: A-Z a-z 0-9 . _ -; no ':' or '#')",
	}),
	kind: Type.Optional(
		Type.Union([Type.Literal("work"), Type.Literal("gate"), Type.Literal("eval")], {
			description:
				'Node kind: "work" (default, dispatches task), "gate" (host shell commands, 0 LLM tokens), or "eval" (read-only evaluation emitting pass/fail)',
		}),
	),
	target: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Target member, department manager, or in-scope pool (required for work and eval)",
		}),
	),
	subject: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Subject work node id or external taskId inspected by a gate or eval node",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Task objective / evaluation criteria (required for work; optional for eval)",
		}),
	),
	title: Type.Optional(
		Type.String({
			description: "Optional short title (<=20 chars; auto-derived from goal when omitted)",
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "Optional prerequisite context not already in [BOARD] or upstream pipe",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "Read-only reference paths",
		}),
	),
	writeScope: Type.Optional(writeScopeShorthandSchema),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "Force read-only task (auto-true for eval, reviewer/explorer targets, and independent)",
		}),
	),
	isolate: Type.Optional(
		Type.Boolean({
			description: "Override git worktree isolation (write work nodes default to true)",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description: 'Session context policy at idle boundary ("continue" | "fresh" | "distilled")',
		}),
	),
	independent: Type.Optional(
		Type.Boolean({
			description: "Clean-room read-only run (forces readOnly: true and pipe: none by default)",
		}),
	),
	commands: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			maxItems: 8,
			description: "Shell verification commands for a gate node (max 8; git push forbidden)",
		}),
	),
	integration: Type.Optional(
		Type.Union([Type.Literal("on-overlap"), Type.Literal("always"), Type.Literal("never")], {
			description: "Optional trial-merge integration policy on a gate node when base branch advances",
		}),
	),
	after: Type.Optional(
		Type.Array(workflowEdgeInputSchema, {
			description: "Upstream dependency edges (string shorthand or { from, condition?, when?, ref? })",
		}),
	),
	pipe: Type.Optional(
		Type.Union([Type.Literal("summary"), Type.Literal("full"), Type.Literal("none")], {
			description: 'Upstream output piping mode ("summary" default, "full", or "none")',
		}),
	),
	onFail: Type.Optional(workflowReworkLoopSchema),
	gate: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			maxItems: 8,
			description: "Inline shorthand on a work node: expands to a post-delivery gate node (<id>__gate)",
		}),
	),
	eval: Type.Optional(workflowInlineEvalSchema),
	maxRework: Type.Optional(
		Type.Union([Type.Literal(false), Type.Integer({ minimum: 0, maximum: 5 })], {
			description: "Max auto-rework rounds for inline gate/eval shorthand (0 or false disables; default 2)",
		}),
	),
});

export const workflowParametersSchema = Type.Object({
	action: Type.Union(
		[
			Type.Literal("create"),
			Type.Literal("add"),
			Type.Literal("status"),
			Type.Literal("retry"),
			Type.Literal("cancel"),
		],
		{
			description:
				"create: launch a live DAG workflow; add: expand an active workflow with new downstream nodes (new wave); status: inspect active workflows or one workflow DAG; retry: retry failed/blocked nodes; cancel: cancel a workflow or selected nodes and their downstream dependents.",
		},
	),
	workflowId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Workflow id (required for add/retry/cancel; optional filter for status)",
		}),
	),
	name: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional short label for create (<=48 chars)",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional explicit parent taskId for create",
		}),
	),
	nodes: Type.Optional(
		Type.Array(workflowNodeInputSchema, {
			minItems: 1,
			description: "Node definitions for create or add",
		}),
	),
	nodeIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description: "Optional subset of node ids for retry or cancel",
		}),
	),
	closeSources: Type.Optional(
		Type.Boolean({
			description:
				"For add (default true): automatically close read-only pending_review upstream source tasks referenced by new nodes",
		}),
	),
	resetRounds: Type.Optional(
		Type.Boolean({
			description: "For retry (default false): reset reworkRoundsUsed to 0 on the retried/target work node",
		}),
	),
	reason: Type.Optional(
		Type.String({
			description: "Optional reason note for cancel",
		}),
	),
});

export type WorkflowEdgeObjectInput = Static<typeof workflowEdgeObjectSchema>;
export type WorkflowEdgeInput = Static<typeof workflowEdgeInputSchema>;
export type WorkflowReworkLoopInput = Static<typeof workflowReworkLoopSchema>;
export type WorkflowInlineEvalInput = Static<typeof workflowInlineEvalSchema>;
export type WorkflowNodeInput = Static<typeof workflowNodeInputSchema>;
export type WorkflowToolParams = Static<typeof workflowParametersSchema>;
