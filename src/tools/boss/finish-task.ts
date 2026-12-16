import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import type { FinishTaskItemOverride } from "../../workflow/runtime-types.js";
import { pickLang } from "../../i18n/index.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";

const dismissedFindingSchema = Type.Object({
	ref: Type.String({ minLength: 1, description: 'Short finding identifier or label (e.g. "#3", "P2-legacy")' }),
	reason: Type.String({ minLength: 1, description: "Concise rationale for not turning this finding into a fix task" }),
});

const finishItemSchema = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Real task id to close" }),
	summary: Type.Optional(
		Type.String({
			description: "[optional] Per-item summary override (mainly for cancellation reason)",
		}),
	),
	merge: Type.Optional(
		Type.Boolean({
			description: "[optional] Per-item merge override (inherits top-level merge when omitted; only with outcome=\"done\")",
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "[optional] Per-item merge strategy override (only with merge=true)",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "[optional] Per-item custom commit message for the root main branch merge (only with merge=true)",
		}),
	),
	dismissedFindings: Type.Optional(
		Type.Array(dismissedFindingSchema, {
			description: "[optional] Per-item dismissed review/analysis findings (with rationale) recorded onto the task's [FOLLOW-UP TRACKING] ledger",
		}),
	),
});

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({ description: "Real task id for a single close (the t-xxx in tasks.json: a member sub-task, or boss's own root task)" }),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "Task ids to close in a batch (close several sub-tasks pending acceptance at once, or together with the root task; internally sub-tasks always close before parent/root tasks)",
		}),
	),
	items: Type.Optional(
		Type.Array(finishItemSchema, {
			minItems: 1,
			description: "Batch close items with per-item commit message / strategy / summary / merge overrides (mutually exclusive with taskId and taskIds; supports mixing isolated write tasks with non-worktree review tasks or the root task, ordered child-before-parent automatically)",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "Close status: done (default, acceptance passed/root task complete) or cancelled (cancel and void the task; automatically cascades to open descendant tasks unless cascade=false; in a batch it applies to every task in this call)",
		}),
	),
	cascade: Type.Optional(
		Type.Boolean({
			description: "[optional] Only for outcome=\"cancelled\": cascade-cancel open descendant tasks bottom-up (default true); pass false to cancel only this task",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "[optional] Only explain the cancellation reason when outcome=\"cancelled\"; for regular done acceptance the member report is archived automatically, so leave it empty",
		}),
	),
	merge: Type.Optional(
		Type.Boolean({
			description: "[optional] Only with outcome=\"done\": atomically merge each task's isolated worktree into the base branch and clean it up before closing the task (if merge fails, the task stays open; no-op when a task has no isolated worktree)",
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "[optional] Only with merge=true: root main branch defaults to squash (single clean linear commit); pass no-ff explicitly to keep merge topology",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "[optional] Only with merge=true: custom commit message for the root main branch merge (defaults to the task title; for per-item messages in a batch, use items[].message)",
		}),
	),
	dismissedFindings: Type.Optional(
		Type.Array(dismissedFindingSchema, {
			description: "[optional] Review/analysis findings intentionally not fixed (each { ref, reason }); persisted into [FOLLOW-UP TRACKING] and also works on an already-closed review/explorer taskId in task-history.jsonl",
		}),
	),
});

/** `messageZh` rides along only for the card (a zh UI shows the Chinese refusal); the model-facing content text stays English. */
type FinishTaskDetails =
	| { status: "finished"; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string }
	| { status: "batch"; taskIds: string[]; outcome: "done" | "cancelled"; succeeded: number; failed: number; messageZh?: string }
	| { status: "error"; ok: false; messageZh?: string };

function collectFinishTaskIds(taskId?: string, taskIds?: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of [...(taskId ? [taskId] : []), ...(taskIds ?? [])]) {
		const clean = String(raw ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

export function createFinishTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry?: (entry: PlanEntry) => void,
): ToolDefinition<typeof parameters, FinishTaskDetails> {
	return {
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Accept and formally close one or several real tasks (taskId for one, taskIds for a flat batch, or items for per-item commit message / strategy / summary / merge overrides; internally sub-tasks always close before parent/boss root tasks; pass merge: true with outcome=\"done\" to atomically merge each task's isolated worktree, clean it up, and close in one call; closing archives the related plan into the report and removes it from [TASKS]).",
		promptSnippet: "Accept and close one or several direct sub-tasks (taskIds or per-item items; pass merge=true to merge isolated worktrees and close in one call).",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			try {
				if (params.items !== undefined && (params.taskId !== undefined || params.taskIds !== undefined)) {
					return {
						content: [{ type: "text", text: "finish_task cannot combine items with taskId or taskIds; pick one." }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				let ids: string[];
				let itemOverrides: Map<string, FinishTaskItemOverride> | undefined;
				if (params.items !== undefined) {
					if (params.items.length === 0) {
						return {
							content: [{ type: "text", text: "finish_task items must be a non-empty array." }],
							details: { ok: false, status: "error" },
							isError: true,
						};
					}
					ids = [];
					itemOverrides = new Map<string, FinishTaskItemOverride>();
					for (const item of params.items) {
						const clean = String(item.taskId ?? "").trim();
						if (!clean) {
							return {
								content: [{ type: "text", text: "Every finish_task item requires a non-empty taskId." }],
								details: { ok: false, status: "error" },
								isError: true,
							};
						}
						if (itemOverrides.has(clean)) {
							return {
								content: [{ type: "text", text: `Refused: duplicate taskId "${clean}" in finish_task items.` }],
								details: { ok: false, status: "error" },
								isError: true,
							};
						}
						ids.push(clean);
						itemOverrides.set(clean, {
							...(item.summary !== undefined ? { summary: item.summary } : {}),
							...(item.merge !== undefined ? { merge: item.merge } : {}),
							...(item.strategy ? { strategy: item.strategy } : {}),
							...(item.message?.trim() ? { message: item.message.trim() } : {}),
							...(item.dismissedFindings?.length ? { dismissedFindings: item.dismissedFindings } : {}),
						});
					}
				} else {
					ids = collectFinishTaskIds(params.taskId, params.taskIds);
					if (ids.length === 0) {
						return {
							content: [{ type: "text", text: "finish_task requires taskId, taskIds, or a non-empty items list." }],
							details: { ok: false, status: "error" },
							isError: true,
						};
					}
				}

				const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
				const mergeOpts = {
					...(params.merge ? { merge: true } : {}),
					...(params.strategy ? { strategy: params.strategy } : {}),
					...(params.message?.trim() ? { message: params.message.trim() } : {}),
				};
				if (ids.length === 1) {
					const onlyId = ids[0]!;
					const override = itemOverrides?.get(onlyId);
					const singleMerge = override?.merge !== undefined ? override.merge : mergeOpts.merge;
					const singleStrategy = override?.strategy ?? mergeOpts.strategy;
					const singleMessage = override?.message ?? mergeOpts.message;
					const singleSummary = override?.summary !== undefined ? override.summary : params.summary;
					const singleDismissed = override?.dismissedFindings ?? params.dismissedFindings;
					const result = await runtime.finishTask("boss", onlyId, {
						outcome,
						summary: singleSummary,
						...(params.cascade !== undefined ? { cascade: params.cascade } : {}),
						...(singleMerge ? { merge: true } : {}),
						...(singleStrategy ? { strategy: singleStrategy } : {}),
						...(singleMessage ? { message: singleMessage } : {}),
						...(singleDismissed?.length ? { dismissedFindings: singleDismissed } : {}),
					});
					if (!result.ok) {
						return {
							content: [{ type: "text", text: result.message }],
							details: { ok: false, status: "error", ...(result.messageZh ? { messageZh: result.messageZh } : {}) },
							isError: true,
						};
					}
					if (result.target === "boss") {
						writePlanEntry?.({
							taskId: result.taskId,
							task: runtime.currentTask,
							bossPlan: null,
						});
					}
					return {
						content: [{ type: "text", text: result.message }],
						details: {
							status: "finished",
							taskId: result.taskId,
							target: result.target,
							codename: result.codename,
							outcome,
							...(result.reportPath ? { reportPath: result.reportPath } : {}),
						},
					};
				}

				if (params.dismissedFindings?.length) {
					return {
						content: [
							{
								type: "text",
								text: "Refused: top-level dismissedFindings cannot be attributed to a multi-task batch; attach findings per item via items[].dismissedFindings, or call finish_task per task.",
							},
						],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				const batch = await runtime.finishTasks("boss", ids, {
					outcome,
					summary: params.summary,
					...(params.cascade !== undefined ? { cascade: params.cascade } : {}),
					...mergeOpts,
					...(itemOverrides ? { itemOverrides } : {}),
				});
				for (const item of batch.results) {
					if (item.ok && item.target === "boss") {
						writePlanEntry?.({
							taskId: item.taskId,
							task: runtime.currentTask,
							bossPlan: null,
						});
					}
				}
				return {
					content: [{ type: "text", text: batch.message }],
					details: {
						status: "batch",
						taskIds: ids,
						outcome,
						succeeded: batch.succeeded,
						failed: batch.failed,
						...(batch.messageZh ? { messageZh: batch.messageZh } : {}),
					},
					...(batch.ok ? {} : { isError: true }),
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `finish_task failed: ${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "finished") {
				const label = details.outcome === "cancelled"
					? pickLang(cardLang(), { en: "Task cancelled", zh: "已取消任务" })
					: pickLang(cardLang(), { en: "Accepted & closed", zh: "已验收结单" });
				return new Text(`${theme.fg("success", label)} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			if (!expanded && details?.status === "batch") {
				const what = details.outcome === "cancelled"
					? pickLang(cardLang(), { en: `Cancelled ${details.succeeded} task(s)`, zh: `已批量取消 ${details.succeeded} 项` })
					: pickLang(cardLang(), { en: `Accepted & closed ${details.succeeded} task(s)`, zh: `已批量验收结单 ${details.succeeded} 项` });
				if (details.failed === 0) {
					return new Text(
						`${theme.fg("success", what)} · ${cardJoin(details.taskIds)}`,
						outputPad,
						0,
					);
				}
				const verb = details.outcome === "cancelled" ? "cancel" : "close";
				return new Text(
					theme.fg("error", pickLang(cardLang(), {
						en: `Batch ${verb}: ${details.succeeded} succeeded / ${details.failed} failed`,
						zh: `批量${details.outcome === "cancelled" ? "取消" : "验收结单"}：成功 ${details.succeeded} / 失败 ${details.failed}`,
					})),
					outputPad,
					0,
				);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			// A refusal that carries a Chinese original is rendered in the UI language: the model-facing content text above stays English.
			const messageZh = details && "messageZh" in details ? details.messageZh : undefined;
			const shown = result.isError ? pickLang(cardLang(), { en: text, zh: messageZh ?? text }) : text;
			return new Text(result.isError ? theme.fg("error", shown) : shown, outputPad, 0);
		},
	};
}
