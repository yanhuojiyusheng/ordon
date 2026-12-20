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
						? 'Optional: taskId list of in-flight member tasks to watch — converges all listed targets when mode="all"; with default mode="any" verifies at least one listed task (or bgTasks entry) is still in flight'
						: 'Optional (only applies to managers): taskId list of subordinate tasks to watch — converges all listed targets when mode="all"; with default mode="any" verifies they are still in flight; non-manager roles that pass it are ignored',
			}),
		),
		bgTasks: Type.Optional(
			Type.Array(Type.String(), {
				description:
					role === "boss"
						? 'Optional: running bg_task id list (e.g. ["bg-2"]) to watch alongside or instead of member tasks; combines with tasks when mode="all"'
						: 'Optional (only applies to managers): running bg_task id list (e.g. ["bg-2"]) to watch alongside or instead of subordinate tasks; combines with tasks when mode="all"; ignored for non-managers',
			}),
		),
		wfId: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Optional: watch an active workflow id (waits until the pipeline returns or blocks)",
			}),
		),
		workflowId: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Alias for wfId: watch an active workflow id",
			}),
		),
		events: Type.Optional(
			Type.Array(Type.Enum([...WAIT_EVENT_TYPES]), {
				description:
					'Optional event filter (e.g. ["delivery", "blocker", "stalled"]): non-matching routine updates buffer without waking early until a matching event, urgent alert, user message, or timeout arrives. Valid values: delivery, progress, blocker, stalled, bg_complete (matches pass & fail), bg_failed, talk, approval.',
			}),
		),
		idleTimeoutMs: Type.Optional(
			Type.Number({
				minimum: 1_000,
				description:
					'Optional activity-stall wakeup threshold in ms (e.g. 300000 for 5m): wakes with a [STALLED] diagnostic card if a watched in-flight member has no runtime activity (tokens, tool updates, or scheduled retry) for this duration. Defaults to 300000 when events includes "stalled".',
			}),
		),
		mode: Type.Optional(
			Type.Enum(["any", "all"], {
				description:
					"Wait strategy: any (default and recommended: wake immediately on any meaningful event — member delivery, blocker, bg_task completion/failure, approval, or user message); all (converge every listed task/bgTask, or all own in-flight tasks + running bgTasks when omitted, buffering routine completions until everything ends or an urgent failure/blocker wakes you)",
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
		description: role === "boss"
			? "Call it alone. Suspends the current turn for any meaningful event (member delivery, blocker, bg_task completion/failure, pending approval, or user message). Supports tasks/bgTasks + mode=\"all\" convergence and events filtering. Built-in configurable fallback wake-up (waitTimeoutMs, 60m default)."
			: "Call it alone. Suspends the current turn and keeps the current task until any in-flight task, bg_task, reply, or matching event wakes you. Supports tasks/bgTasks + mode=\"all\" convergence and events filtering. Built-in configurable fallback wake-up (waitTimeoutMs, 60m default).",
		promptSnippet: "Suspend the current turn until member tasks, bg_task runs, approvals, or matching events wake you (default mode=\"any\", configurable fallback timeout built in).",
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
			const workflowId = params.wfId?.trim() || params.workflowId?.trim() || undefined;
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
