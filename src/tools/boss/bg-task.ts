import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Optional(
		Type.Union(
			[
				Type.Literal("start"),
				Type.Literal("list"),
				Type.Literal("status"),
				Type.Literal("cancel"),
			],
			{
				description:
					"start launches a detached background command (default when command is provided) and returns immediately with id, branch, commit, and log path; list lists your running/recent background tasks with live HEAD drift; status shows live status, commit drift, and redacted log tail for id; cancel kills the background task's process group",
			},
		),
	),
	command: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Required for start: shell command to run asynchronously in the background (e.g. \"pnpm check\", \"cargo test\"); never runs git push or pure sleep",
		}),
	),
	id: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Required for status / cancel: background task id (e.g. \"bg-1\")",
		}),
	),
	label: Type.Optional(
		Type.String({
			description: "Optional for start: short human-readable label (e.g. \"full check\") shown in receipts and [Capacity]",
		}),
	),
	taskId: Type.Optional(
		Type.String({
			description: "Optional for start: run inside an existing task/department worktree instead of the root repository",
		}),
	),
	timeoutSeconds: Type.Optional(
		Type.Integer({
			minimum: 10,
			maximum: 1800,
			description: "Optional for start: timeout in seconds (10-1800, default 600)",
		}),
	),
	tailLines: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 200,
			description: "Optional for status: number of redacted tail lines to return (1-200, default 40)",
		}),
	),
});

export function createBgTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "bg_task",
		label: "Background Task",
		exposure: "model-only",
		description:
			"Run long-running build, typecheck, lint, or test commands asynchronously in the background without blocking team orchestration (up to 2 concurrent per owner; never git push). Start returns immediately with id, branch, commit SHA, and log path; continue reviewing/dispatching or call wait() and you will be notified automatically with [BG TASK COMPLETE] / [BG TASK FAILED], extracted check summaries, and verified-vs-current commit drift (including mid-run merge tainting). Use action=\"list\" / \"status\" / \"cancel\" to inspect or stop background tasks.",
		promptSnippet: "Run long build/test commands asynchronously in the background (start/list/status/cancel) with commit-drift tracking and automatic completion wake-up.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const result = runtime.runBgTask("boss", {
				...(params.action ? { action: params.action } : {}),
				...(params.command !== undefined ? { command: params.command } : {}),
				...(params.id !== undefined ? { id: params.id } : {}),
				...(params.label !== undefined ? { label: params.label } : {}),
				...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
				...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
				...(params.tailLines !== undefined ? { tailLines: params.tailLines } : {}),
			});
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					ok: result.ok,
					...(result.task ? { id: result.task.id, status: result.task.status } : {}),
					...(result.runningIds ? { runningIds: result.runningIds } : {}),
				},
				...(result.ok ? {} : { isError: true }),
			};
		},
	};
}
