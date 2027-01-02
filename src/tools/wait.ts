import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { stringEnum } from "./string-enum.ts";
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
		targets: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description:
					role === "boss"
						? 'Active wfId / bg_task ids to watch (e.g. ["wf-1", "bg-1"]); omit to watch all your in-flight work (converges all when mode="all")'
						: 'Active bg_task ids (all roles) or subordinate wfIds (managers only, e.g. ["wf-1", "bg-1"]); omit to watch all in-flight work (converges all when mode="all")',
			}),
		),
		events: Type.Optional(
			Type.Array(stringEnum([...WAIT_EVENT_TYPES]), {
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
			stringEnum(["any", "all"], {
				description:
					"any (default: wake on first meaningful event to advance incrementally) or all (barrier only when the next step strictly requires every watched target)",
			}),
		),
	});
}

type WaitParameters = ReturnType<typeof makeWaitParameters>;

/** Pre-validation shim for `wait`: coerces scalar string `targets` / `events` into single-element arrays before TypeBox validation. */
export function prepareWaitArguments(args: unknown): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return (args ?? {}) as Record<string, unknown>;
	}
	const raw = args as Record<string, unknown>;
	let out: Record<string, unknown> | undefined;
	if (typeof raw.targets === "string") {
		const trimmed = raw.targets.trim();
		out = { ...raw };
		if (trimmed) out.targets = [trimmed];
		else delete out.targets;
	}
	if (typeof raw.events === "string") {
		const trimmed = raw.events.trim();
		out = out ?? { ...raw };
		if (trimmed) out.events = [trimmed];
		else delete out.events;
	}
	return out ?? raw;
}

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
				? "[model-only] Call alone. Suspend turn until a meaningful event (delivery, blocker, bg_task, approval, user message) or built-in fallback timeout wakes you."
				: "[model-only] Call alone. Suspend turn and keep current task until an in-flight task, bg_task, reply, matching event, or fallback timeout wakes you.",
		promptSnippet: "Suspend turn until tasks, bg_tasks, approvals, or matching events wake you.",
		parameters,
		prepareArguments: prepareWaitArguments,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort returns the shared cancelled result instead of throwing a bare `AbortError`, matching the other tools.
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "wait cancelled." }],
					details: { status: "blocked", ok: false },
					isError: true,
				};
			}
			const legacy = params as {
				tasks?: unknown;
				bgTasks?: unknown;
				wfId?: unknown;
				workflowId?: unknown;
			};
			const collectStrings = (value: unknown): string[] => {
				if (typeof value === "string") {
					const trimmed = value.trim();
					return trimmed ? [trimmed] : [];
				}
				if (Array.isArray(value)) {
					return value
						.filter((item): item is string => typeof item === "string")
						.map((item) => item.trim())
						.filter(Boolean);
				}
				return [];
			};
			// Prefix-based auto-routing: `bg-*` goes to bgTasks, everything else (`wf-*` / `t-*`) goes to tasks.
			// Silently merges any undeclared legacy `tasks` / `bgTasks` / `wfId` / `workflowId` keys for zero-break migration.
			const allTargets = [
				...new Set([
					...collectStrings(params.targets),
					...collectStrings(legacy.tasks),
					...collectStrings(legacy.bgTasks),
					...collectStrings(legacy.wfId),
					...collectStrings(legacy.workflowId),
				]),
			];
			const bgTasks = allTargets.filter((id) => id.startsWith("bg-"));
			const tasks = allTargets.filter((id) => !id.startsWith("bg-"));
			const validEvents = params.events?.filter((ev): ev is WaitEventType =>
				(WAIT_EVENT_TYPES as readonly string[]).includes(ev),
			);
			const events = validEvents?.length ? [...new Set(validEvents)] : undefined;
			const mode = resolveWaitMode({
				...(tasks.length ? { tasks } : {}),
				...(bgTasks.length ? { bgTasks } : {}),
				mode: params.mode,
			});
			const seconds = resolveWaitSeconds(getDefaultTimeoutMs?.(ctx));
			const idleTimeoutMs = resolveWaitIdleTimeoutMs({ events, idleTimeoutMs: params.idleTimeoutMs });
			const fallbackLabel = formatWaitFallbackWindow(seconds);
			const idleNote = idleTimeoutMs ? ` · idle stall wakeup: ${formatWaitFallbackWindow(idleTimeoutMs / 1_000)}` : "";
			const request: WaitRequest = {
				seconds,
				...(tasks.length ? { tasks } : {}),
				...(bgTasks.length ? { bgTasks } : {}),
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
						...(allTargets.length ? { targets: allTargets } : {}),
						...(events?.length ? { events } : {}),
						...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
						seconds,
					},
					terminate: true,
				};
			}
			const targetNote = allTargets.length ? ` on [${allTargets.join(", ")}]` : "";
			return {
				content: [
					{
						type: "text",
						text: mode === "all"
							? `Barrier wait started${idleNote}; you continue after all target tasks/background tasks finish, a critical alert arrives, or the ${fallbackLabel} fallback expires.`
							: events?.length
								? `Waiting for events [${events.join(", ")}]${targetNote}${idleNote}; non-matching routine updates buffer without waking early, while matching events, urgent alerts, or user messages wake you immediately (built-in ${fallbackLabel} fallback wake).`
								: allTargets.length
									? `Waiting${targetNote}${idleNote}; routine updates from other tasks buffer without waking early, while watched target completion, urgent alerts, or user messages wake you immediately (built-in ${fallbackLabel} fallback wake).`
									: `Waiting for messages${idleNote}; any task delivery, blocker, background task completion/failure, approval, or incoming message wakes you immediately (built-in ${fallbackLabel} fallback wake).`,
					},
				],
				details: {
					mode,
					seconds,
					...(allTargets.length ? { targets: allTargets } : {}),
					...(tasks.length ? { tasks } : {}),
					...(bgTasks.length ? { bgTasks } : {}),
					...(events?.length ? { events } : {}),
					...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
				},
				terminate: true,
			};
		},
	};
}
