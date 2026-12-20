import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	formatWaitFallbackWindow,
	resolveWaitIdleTimeoutMs,
	resolveWaitMode,
	resolveWaitSeconds,
	WAIT_EVENT_TYPES,
	type WaitEventType,
	type WaitMode,
	type WaitRequest,
} from "../workflow/wait-barrier.ts";

export type { WaitEventType, WaitMode, WaitRequest };

export interface WaitStartOutcome {
	/** When true, there are no in-flight tasks or pending items to wait for, so return directly without ending the turn. */
	skipped?: boolean;
	/** The concrete rejection/skip reason returned to the model when skipped. */
	reason?: string;
	/** Task ids being aggregated for the wait. */
	tracking?: string[];
}

function makeWaitParameters(role: "boss" | "member") {
	return Type.Object({
		tasks: Type.Optional(
			Type.Array(Type.String(), {
				description:
					role === "boss"
						? 'Task/workflow ids to watch (converges all when mode="all")'
						: 'Subordinate task/workflow ids to watch (only applies to managers; converges all when mode="all")',
			}),
		),
		bgTasks: Type.Optional(
			Type.Array(Type.String(), {
				description:
					role === "boss"
						? 'Running bg_task ids (e.g. ["bg-2"]) to watch alongside tasks'
						: 'Running bg_task ids to watch (only applies to managers)',
			}),
		),
		wfId: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Active wfId to wait on until it returns or blocks",
			}),
		),
		events: Type.Optional(
			Type.Array(Type.Enum([...WAIT_EVENT_TYPES]), {
				description: "Event filter; non-matching routine updates buffer without waking early",
			}),
		),
		idleTimeoutMs: Type.Optional(
			Type.Number({
				minimum: 1_000,
				description: 'Activity-stall wakeup threshold in ms (defaults to 300000 when events includes "stalled")',
			}),
		),
		mode: Type.Optional(
			Type.Enum(["any", "all"], {
				description: "any (default: wake on first meaningful event) or all (converge all watched targets)",
			}),
		),
	});
}

type WaitParameters = ReturnType<typeof makeWaitParameters>;

export function createWaitTool(
	role: "boss" | "member",
	startWait: (request: WaitRequest, ctx?: ExtensionContext) => WaitStartOutcome | undefined | void,
	getDefaultTimeoutMs?: (ctx?: ExtensionContext) => number | undefined,
): ToolDefinition<WaitParameters> {
	const parameters = makeWaitParameters(role);
	return {
		name: "wait",
		label: "Wait",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			role === "boss"
				? "Call alone. Suspend turn until a meaningful event (delivery, blocker, bg_task, approval, user message) or built-in fallback timeout wakes you."
				: "Call alone. Suspend turn and keep current task until an in-flight task, bg_task, reply, matching event, or fallback timeout wakes you.",
		promptSnippet: "Suspend turn until tasks, bg_tasks, approvals, or matching events wake you.",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort returns the shared cancelled result instead of throwing a bare `AbortError`, matching the other tools.
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "wait cancelled." }],
					details: { status: "blocked", ok: false },
					isError: true,
				};
			}
			const tasks = params.tasks?.map((id) => id.trim()).filter(Boolean);
			const bgTasks = params.bgTasks?.map((id) => id.trim()).filter(Boolean);
			const legacyWorkflowId = (params as { workflowId?: string }).workflowId;
			const workflowId = params.wfId?.trim() || legacyWorkflowId?.trim() || undefined;
			const validEvents = params.events?.filter((ev): ev is WaitEventType =>
				(WAIT_EVENT_TYPES as readonly string[]).includes(ev),
			);
			const events = validEvents?.length ? [...new Set(validEvents)] : undefined;
			const mode = resolveWaitMode({ tasks, bgTasks, mode: params.mode });
			const seconds = resolveWaitSeconds(getDefaultTimeoutMs?.(ctx));
			const idleTimeoutMs = resolveWaitIdleTimeoutMs({ events, idleTimeoutMs: params.idleTimeoutMs });
			const fallbackLabel = formatWaitFallbackWindow(seconds);
			const idleNote = idleTimeoutMs ? ` · idle stall wakeup: ${formatWaitFallbackWindow(idleTimeoutMs / 1_000)}` : "";
			const request: WaitRequest = {
				seconds,
				...(tasks?.length ? { tasks } : {}),
				...(bgTasks?.length ? { bgTasks } : {}),
				...(workflowId ? { workflowId } : {}),
				...(events?.length ? { events } : {}),
				...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
				mode,
			};
			const outcome = startWait(request, ctx);
			if (outcome?.skipped) {
				return {
					content: [{ type: "text", text: outcome.reason || "The specified tasks or background tasks have all ended or none are in flight; no need to wait." }],
					details: { mode, skipped: true },
				};
			}
			if (outcome?.tracking?.length) {
				const eventNote = events?.length ? ` · events: ${events.join(", ")}` : "";
				return {
					content: [
						{
							type: "text",
							text: `Barrier wait started (${outcome.tracking.length} target(s): ${outcome.tracking.join(", ")}${eventNote}${idleNote}); routine completions are batched, failures or blockers wake you immediately (built-in ${fallbackLabel} fallback wake).`,
						},
					],
					details: {
						mode: "all",
						tracking: outcome.tracking,
						...(events?.length ? { events } : {}),
						...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
						seconds,
					},
					terminate: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: mode === "all"
							? `Barrier wait started${idleNote}; you continue after all target tasks/background tasks finish, a critical alert arrives, or the ${fallbackLabel} fallback expires.`
							: events?.length
								? `Waiting for events [${events.join(", ")}]${idleNote}; non-matching routine updates buffer without waking early, while matching events, urgent alerts, or user messages wake you immediately (built-in ${fallbackLabel} fallback wake).`
								: `Waiting for messages${idleNote}; any task delivery, blocker, background task completion/failure, approval, or incoming message wakes you immediately (built-in ${fallbackLabel} fallback wake).`,
					},
				],
				details: {
					mode,
					seconds,
					...(tasks?.length ? { tasks } : {}),
					...(bgTasks?.length ? { bgTasks } : {}),
					...(events?.length ? { events } : {}),
					...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
				},
				terminate: true,
			};
		},
	};
}
