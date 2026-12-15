import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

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
					"start launches a detached background command (default when command is provided) in your department worktree (or a subordinate taskId worktree) and returns immediately with id, branch, commit, and log path; list lists your running/recent background tasks with live HEAD drift; status shows live status, commit drift, and redacted log tail for id; cancel kills the background task's process group",
			},
		),
	),
	command: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Required for start: shell command to run asynchronously in the background (e.g. \"pnpm test\", \"pnpm check\"); never runs git push or pure sleep",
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
			description: "Optional for start: short human-readable label shown in receipts and [Capacity]",
		}),
	),
	taskId: Type.Optional(
		Type.String({
			description: "Optional for start: run inside a subordinate or sub-department worktree instead of your department worktree",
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

export function createMemberBgTaskTool(
	generation: number,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "bg_task",
		label: "Background Task",
		exposure: "model-only",
		description:
			"Run long-running build, typecheck, lint, or test commands asynchronously in the background without blocking department coordination (up to 2 concurrent; defaults to your department worktree, or read-only root if your department has no worktree yet; never git push). Start returns immediately with id, branch, commit SHA, and log path; continue managing reports or call wait() and you will be notified automatically with [BG TASK COMPLETE] / [BG TASK FAILED], extracted summaries, and commit-drift warnings (including mid-run merge tainting).",
		promptSnippet: "Run long build/test commands asynchronously in the background (start/list/status/cancel) with commit-drift tracking and automatic completion wake-up.",
		parameters,
		async execute(_id, params) {
			const action = params.action ?? (params.command?.trim() ? "start" : "list");
			if (action === "start" && !params.command?.trim()) {
				return refused("bg_task start requires a non-empty command.");
			}
			if ((action === "status" || action === "cancel") && !params.id?.trim()) {
				return refused(`bg_task ${action} requires id.`);
			}
			const requestId = nextRequestId("bg_task");
			return dispatchMemberRequest(
				{
					kind: "bg_task",
					requestId,
					generation,
					action,
					...(params.command !== undefined ? { command: params.command.trim() } : {}),
					...(params.id !== undefined ? { id: params.id.trim() } : {}),
					...(params.label?.trim() ? { label: params.label.trim() } : {}),
					...(params.taskId?.trim() ? { taskId: params.taskId.trim() } : {}),
					...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
					...(params.tailLines !== undefined ? { tailLines: params.tailLines } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: `bg_task ${action} was not sent (host connection unavailable).`,
					submittedText: `Submitted bg_task ${action} request (${requestId})`,
					submittedDetails: { bgTaskAction: action },
				},
			);
		},
	});
}
