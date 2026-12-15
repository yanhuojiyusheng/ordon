import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	formatWaitFallbackWindow,
	resolveWaitMode,
	resolveWaitSeconds,
	type WaitMode,
	type WaitRequest,
} from "../workflow/wait-barrier.ts";

export type { WaitMode, WaitRequest };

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
						? 'Optional: taskId list of in-flight tasks to watch — only waits for all of them with an explicit mode="all"; with the default mode="any" it only verifies the listed tasks are still in flight'
						: 'Optional (only applies to managers): taskId list of subordinate tasks to watch — only waits for all of them with an explicit mode="all"; with the default mode="any" it only verifies they are still in flight; non-manager roles that pass it are ignored',
			}),
		),
		mode: Type.Optional(
			Type.Enum(["any", "all"], {
				description:
					"Wait strategy: any (default and recommended: wake immediately when any member finishes, reports a milestone or raises an alert); all (only for very short batches that must be fully complete, buffering regular completion receipts until everything ends or the fallback timeout expires)",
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
			? "Call it alone. Suspends the current turn, default mode=\"any\" (wakes immediately on any task return, alert or user message); pass mode=\"all\" explicitly only for very short batches that must be fully complete. A configurable fallback wake-up (waitTimeoutMs, 60m default) is built in."
			: "Call it alone. Suspends the current turn and keeps the current task, default mode=\"any\" (wakes as soon as any in-flight task returns or a reply arrives); pass mode=\"all\" explicitly only for very short batches that must be fully complete. A configurable fallback wake-up (waitTimeoutMs, 60m default) is built in.",
		promptSnippet: "Suspend the current turn until in-flight tasks return or a message wakes you (default mode=\"any\", configurable fallback timeout built in).",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const tasks = params.tasks?.map((id) => id.trim()).filter(Boolean);
			const mode = resolveWaitMode({ tasks, mode: params.mode });
			const seconds = resolveWaitSeconds(getDefaultTimeoutMs?.(ctx));
			const fallbackLabel = formatWaitFallbackWindow(seconds);
			const request: WaitRequest = {
				seconds,
				...(tasks?.length ? { tasks } : {}),
				mode,
			};
			const outcome = startWait(request, ctx);
			if (outcome?.skipped) {
				return {
					content: [{ type: "text", text: outcome.reason || "The specified tasks have all ended or none are in flight; no need to wait." }],
					details: { mode, skipped: true },
				};
			}
			if (outcome?.tracking?.length) {
				return {
					content: [
						{
							type: "text",
							text: `Barrier wait started (${outcome.tracking.length} task(s): ${outcome.tracking.join(", ")}); routine completions are batched, failures or blockers wake you immediately (built-in ${fallbackLabel} fallback wake).`,
						},
					],
					details: { mode: "all", tracking: outcome.tracking, seconds },
					terminate: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: mode === "all"
							? `Barrier wait started; you continue after all target tasks finish, a critical alert arrives, or the ${fallbackLabel} fallback expires.`
							: `Waiting for messages; any task return, progress report or incoming message wakes you immediately (built-in ${fallbackLabel} fallback wake).`,
					},
				],
				details: { mode, seconds, ...(tasks?.length ? { tasks } : {}) },
				terminate: true,
			};
		},
	};
}
