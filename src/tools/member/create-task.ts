import { defineTool } from "@earendil-works/pi-coding-agent";
import type { DelegateTaskItem } from "../../rack/rack-protocol.ts";
import {
	memberCreateTaskParametersSchema,
	parseCreateTaskItem,
	type MemberCreateTaskParams,
	type ParsedCreateTaskItem,
} from "../create-task-schema.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

function hasSingleModeFields(params: MemberCreateTaskParams): boolean {
	return (
		params.target !== undefined ||
		params.goal !== undefined ||
		params.files !== undefined ||
		params.writeScope !== undefined ||
		params.readOnly !== undefined ||
		params.options !== undefined
	);
}

function toDelegateItem(parsed: ParsedCreateTaskItem): DelegateTaskItem {
	return {
		target: parsed.target,
		task: parsed.goal,
		goal: parsed.goal,
		applyDefaults: true,
		...(parsed.title !== undefined ? { title: parsed.title } : {}),
		...(parsed.parentTaskId ? { parentTaskId: parsed.parentTaskId } : {}),
		...(parsed.files !== undefined ? { files: parsed.files } : {}),
		...(parsed.writeScope !== undefined ? { writeScope: parsed.writeScope } : {}),
		...(parsed.context !== undefined ? { context: parsed.context } : {}),
		...(parsed.isolate !== undefined ? { isolate: parsed.isolate } : {}),
		...(parsed.readOnly ? { readOnly: true } : {}),
		...(parsed.independent ? { independent: true } : {}),
		...(parsed.contextMode ? { contextMode: parsed.contextMode } : {}),
	};
}

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof memberCreateTaskParametersSchema, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			"Create an atomic task or flat parallel batch (target+goal, or tasks: [...]) for direct subordinates, sub-managers, peers, or a department pool. Write tasks default to an isolated worktree; reviewer/explorer tasks default to readOnly. Use workflow for multi-step DAGs, shell gates, evals, and bounded auto-rework loops. Never assign to boss.",
		promptSnippet: "Dispatch atomic tasks to direct subordinates, sub-managers, peers, or a department pool.",
		parameters: memberCreateTaskParametersSchema,
		async execute(_id, params) {
			if (params.tasks !== undefined) {
				if (hasSingleModeFields(params)) {
					return refused("create_task cannot combine tasks with top-level target/goal/task fields; put every field inside tasks[] or omit tasks for a single task.");
				}
				if (params.tasks.length === 0) {
					return refused("create_task tasks must be a non-empty array.");
				}
				let items: DelegateTaskItem[];
				try {
					items = params.tasks.map((raw) => toDelegateItem(parseCreateTaskItem(raw)));
				} catch (error) {
					return refused(`create_task failed: ${(error as Error).message}`);
				}
				const requestId = nextRequestId("create_task");
				const targetSummary = items.map((i) => i.target).join(", ");
				return dispatchMemberRequest(
					{
						kind: "delegate",
						requestId,
						generation,
						target: "",
						task: "",
						tasks: items,
					},
					emit,
					callHost,
					{
						disconnectedText: "The front-end did not pick up this create_task batch (connection closed); try again when it is back.",
						submittedText: `Submitted to the front-end (request ${requestId}): create ${items.length} task(s) (${targetSummary}). Results and taskIds will be sent back to your session.`,
						submittedDetails: { target: targetSummary },
					},
				);
			}

			let parsed: ParsedCreateTaskItem;
			try {
				parsed = parseCreateTaskItem({
					target: params.target ?? "",
					goal: params.goal,
					files: params.files,
					writeScope: params.writeScope,
					readOnly: params.readOnly,
					options: params.options,
				});
			} catch (error) {
				return refused(`create_task failed: ${(error as Error).message}`);
			}

			if (!parsed.target || (!parsed.goal.trim() && !parsed.independent)) {
				return refused("create_task requires target and goal (or options.independent: true, or a non-empty tasks array for batch dispatch).");
			}
			const item = toDelegateItem(parsed);
			const requestId = nextRequestId("create_task");
			return dispatchMemberRequest(
				{
					kind: "delegate",
					requestId,
					generation,
					...item,
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this create_task (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): create a task for ${item.target}. The acceptance result and taskId will be sent back to your session.`,
					submittedDetails: { target: item.target },
				},
			);
		},
	});
}
