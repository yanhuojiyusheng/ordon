import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const writeScopeEntrySchema = Type.Union([
	Type.String(),
	Type.Object({
		file: Type.Optional(
			Type.String({
				description: 'Explicit exact file path (never expanded as a directory prefix; e.g. ".gitignore")',
			}),
		),
		dir: Type.Optional(
			Type.String({
				description: 'Explicit directory prefix (matches dir and dir/**; e.g. ".github", "conf.d")',
			}),
		),
		path: Type.Optional(
			Type.String({
				description: "File, directory, or glob path (treated as an exact file when symbols is provided)",
			}),
		),
		symbols: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description: "Advisory symbol/method intents inside this file (disjoint symbols on the same file downgrade overlap warnings to parallel info notes)",
			}),
		),
	}),
]);

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Required: an unfinished taskId you assigned" }),
	title: Type.Optional(
		Type.String({
			description: "Optional: updated short task title of ≤20 characters (an empty string clears it, omitting keeps the current value)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional: updated core goal or change points (omitting it keeps the original goal)",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional: updated read-only reference pointers (entry files, file:line or worktree paths; [] clears, omitting keeps them)",
		}),
	),
	writeScope: Type.Optional(
		Type.Array(writeScopeEntrySchema, {
			description: "Optional: updated expected repository write scope: strings (paths, dir prefixes, globs) or structured items ({ file }, { dir }, { path, symbols }); [] clears restriction, omitting keeps it; synced live to the running member session",
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "Optional: updated background facts (an empty string clears, omitting keeps them)",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional: updated boundary condition items ([] clears, omitting keeps them)",
		}),
	),
	verify: Type.Optional(
		Type.String({
			description: "Optional: updated acceptance command or criterion (an empty string clears it, omitting keeps it)",
		}),
	),
});

export function createMemberUpdateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "update_task",
		label: "Update Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Partially revise task contracts you assigned that are still unfinished; the contract is written to the task ledger first, while syncing the recipient's [TASKS] block is best effort — when delivery is unconfirmed, the recipient's next turn, a reconnect or get_task can still read it (a task that was pending_review is reactivated automatically and reattached to its original worktree; the rework loop is only observed briefly and the ledger is authoritative until delivery is confirmed). Pass only the fields you want to change.",
		promptSnippet: "Partially revise contract fields of an unfinished task you assigned.",
		parameters,
		async execute(_id, params) {
			const cleanId = params.taskId.trim();
			if (!cleanId) return refused("update_task taskId cannot be empty");
			const hasAny =
				params.title !== undefined ||
				params.goal !== undefined ||
				params.files !== undefined ||
				params.writeScope !== undefined ||
				params.context !== undefined ||
				params.boundaries !== undefined ||
				params.verify !== undefined;
			if (!hasAny) {
				return refused("update_task needs at least one field to change");
			}
			const requestId = nextRequestId("update_task");
			return dispatchMemberRequest(
				{
					kind: "update_task",
					requestId,
					generation,
					taskId: cleanId,
					...(params.title !== undefined ? { title: params.title } : {}),
					...(params.goal !== undefined ? { goal: params.goal } : {}),
					...(params.files !== undefined ? { files: params.files } : {}),
					...(params.writeScope !== undefined ? { writeScope: params.writeScope } : {}),
					...(params.context !== undefined ? { context: params.context } : {}),
					...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
					...(params.verify !== undefined ? { verify: params.verify } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this update_task (connection closed); try again when it is back.",
					submittedText: `Task update submitted (request ${requestId}, taskId=${cleanId}); the result will be sent back to your session.`,
					submittedDetails: { target: cleanId },
				},
			);
		},
	});
}
