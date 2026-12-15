import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	formatWaitFallbackWindow,
	resolveWaitMode,
	resolveWaitSeconds,
	validateExplicitWaitSeconds,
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
		seconds: Type.Optional(
			Type.Number({
				description:
					"Optional custom wake-up timeout in seconds (5s up to configured waitTimeoutMs). Omit by default for teammate/task waits (receipts wake you immediately); pass only for a short timed check or external wait instead of shell sleep",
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
			? "Call it alone. Suspends the current turn, default mode=\"any\" (wakes immediately on any task return, alert or user message); pass mode=\"all\" explicitly only for very short batches that must be fully complete. Omit seconds unless waiting for a short timed/external event instead of shell sleep (default uses configured waitTimeoutMs, 60m default)."
			: "Call it alone. Suspends the current turn and keeps the current task, default mode=\"any\" (wakes as soon as any in-flight task returns or a reply arrives); pass mode=\"all\" explicitly only for very short batches that must be fully complete. Omit seconds unless waiting for a short timed/external event while your task is active (never after deliver; default uses configured waitTimeoutMs, 60m default).",
		promptSnippet: "Suspend the current turn until tasks/messages wake you (default mode=\"any\"; omit seconds unless doing a short timed wait instead of shell sleep).",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const tasks = params.tasks?.map((id) => id.trim()).filter(Boolean);
			const mode = resolveWaitMode({ tasks, mode: params.mode });
			const configuredMs = getDefaultTimeoutMs?.(ctx);
			let seconds: number;
			let explicitSeconds = false;
			if (params.seconds !== undefined) {
				const validated = validateExplicitWaitSeconds(params.seconds, configuredMs);
				if (!validated.ok) {
					return {
						content: [{ type: "text", text: validated.reason }],
						details: { mode, invalid: true },
						isError: true,
					};
				}
				seconds = validated.seconds;
				explicitSeconds = true;
			} else {
				seconds = resolveWaitSeconds(configuredMs);
			}
			const fallbackLabel = formatWaitFallbackWindow(seconds);
			const request: WaitRequest = {
				seconds,
				...(explicitSeconds ? { explicitSeconds: true } : {}),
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
							text: `Barrier wait started (${outcome.tracking.length} task(s): ${outcome.tracking.join(", ")}); routine completions are batched, failures or blockers wake you immediately (${explicitSeconds ? `${fallbackLabel} timer` : `built-in ${fallbackLabel} fallback wake`}).`,
						},
					],
					details: { mode: "all", tracking: outcome.tracking, seconds, ...(explicitSeconds ? { explicitSeconds: true } : {}) },
					terminate: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: mode === "all"
							? `Barrier wait started; you continue after all target tasks finish, a critical alert arrives, or the ${fallbackLabel} fallback expires.`
							: explicitSeconds
								? `Timed wait started (${fallbackLabel}); any task return, progress report or incoming message still wakes you immediately.`
								: `Waiting for messages; any task return, progress report or incoming message wakes you immediately (built-in ${fallbackLabel} fallback wake).`,
					},
				],
				details: { mode, seconds, ...(explicitSeconds ? { explicitSeconds: true } : {}), ...(tasks?.length ? { tasks } : {}) },
				terminate: true,
			};
		},
	};
}
