import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { PlanEntry } from "../../extension/plan-entry.js";
import { pickLang } from "../../i18n/index.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import { bossFinishWfParametersSchema } from "../wf-schema.js";

type FinishWfDetails = {
	ok: boolean;
	outcome: "done" | "cancelled";
	wfIds: string[];
	succeeded: number;
	failed: number;
	messageZh?: string;
};

export function createFinishWfTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry?: (entry: PlanEntry) => void,
): ToolDefinition<typeof bossFinishWfParametersSchema, FinishWfDetails> {
	return {
		name: "finish_wf",
		label: "Finish Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			'Settle or cancel one or more workflows (wfId, wfIds, or per-item items). With outcome="done" (default), pass merge: true to squash-merge (default on root main branch; pass strategy: "no-ff" to preserve merge topology) each workflow worktree and clean it up. With outcome="cancelled", aborts running steps/commands and discards the workflow worktree. Subordinate workflows settle before Boss root automatically; Boss root refuses to close while any workflow remains open.',
		promptSnippet:
			"Settle/merge returned write workflows (wfId, wfIds, or items with merge=true), cancel running/blocked workflows, or close Boss root.",
		parameters: bossFinishWfParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			// Snapshot which requested ids are Boss root rows before closing so we clear Boss's persisted PlanEntry cleanly.
			const bossRootIds = new Set<string>();
			for (const rec of runtime.assignedTasks.values()) {
				if (rec.target === "boss") bossRootIds.add(rec.taskId);
			}
			const res = await runtime.finishWf("boss", params);
			for (const item of res.results) {
				if (item.ok && bossRootIds.has(item.wfId)) {
					writePlanEntry?.({
						taskId: item.wfId,
						task: runtime.currentTask,
						bossPlan: null,
					});
				}
			}
			return {
				content: [{ type: "text", text: res.message }],
				details: {
					ok: res.ok,
					outcome: res.outcome,
					wfIds: res.results.map((r) => r.wfId),
					succeeded: res.succeeded,
					failed: res.failed,
					...(res.messageZh ? { messageZh: res.messageZh } : {}),
				},
				...(res.ok ? {} : { isError: true }),
			};
		},
		renderCall(args, theme) {
			const count = args.items?.length ?? args.wfIds?.length ?? (args.wfId ? 1 : 0);
			const label = args.wfId ?? (count > 0 ? `${count} wf(s)` : "");
			const tag = args.outcome === "cancelled" ? "cancel" : args.merge ? "merge" : "done";
			return new Text(theme.fg("toolTitle", theme.bold(`finish_wf ${tag}${label ? ` ${label}` : ""}`)), 0, 0);
		},
		renderResult(result, _opts, theme) {
			const d = result.details;
			const first = result.content[0]?.type === "text" ? result.content[0].text : "";
			const head = first.split("\n")[0] ?? "";
			const ok = d?.ok !== false;
			const badge = ok
				? theme.fg(
						"success",
						pickLang(cardLang(), {
							zh: d?.outcome === "cancelled" ? "✓ 工作流已取消" : "✓ 工作流已收尾",
							en: d?.outcome === "cancelled" ? "✓ Workflow cancelled" : "✓ Workflow settled",
						}),
					)
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 工作流收尾失败", en: "✗ finish_wf failed" }));
			return new Text(cardJoin([badge, theme.fg("dim", head)]), 0, 0);
		},
	};
}
