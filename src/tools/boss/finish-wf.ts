import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { PlanEntry } from "../../extension/plan-entry.js";
import { pickLang } from "../../i18n/index.js";
import type { ContentIdentityReport } from "../../workflow/graph-engine.js";
import type { OrdonRuntime } from "../../workflow/runtime.js";
import { cardLang, setCardLang } from "../card-lang.js";
import { bossFinishWfParametersSchema, finishWfToolDocs } from "../wf-schema.js";

type FinishWfDetails = {
	ok: boolean;
	outcome: "done" | "cancelled";
	preview?: boolean;
	wfIds: string[];
	succeeded: number;
	failed: number;
	messageZh?: string;
	contentIdentity?: ContentIdentityReport;
};

export function createFinishWfTool(
	getRuntime: (ctx: ExtensionContext) => OrdonRuntime,
	writePlanEntry?: (entry: PlanEntry) => void,
): ToolDefinition<typeof bossFinishWfParametersSchema, FinishWfDetails> {
	const docs = finishWfToolDocs("boss");
	return {
		name: "finish_wf",
		label: "Finish Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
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
			if (res.preview !== true) {
				for (const item of res.results) {
					if (item.ok && bossRootIds.has(item.wfId)) {
						writePlanEntry?.({
							taskId: item.wfId,
							task: runtime.currentTask,
							bossPlan: null,
						});
					}
				}
			}
			return {
				content: [{ type: "text", text: res.message }],
				details: {
					ok: res.ok,
					outcome: res.outcome,
					...(res.preview ? { preview: true } : {}),
					wfIds: res.results.map((r) => r.wfId),
					succeeded: res.succeeded,
					failed: res.failed,
					...(res.messageZh ? { messageZh: res.messageZh } : {}),
					...(res.contentIdentity ? { contentIdentity: res.contentIdentity } : {}),
				},
				...(res.ok ? {} : { isError: true }),
			};
		},
		renderResult(result, { expanded }, theme, { outputPad, isError }) {
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			const d = result.details;
			const displayText = d?.preview && cardLang() === "zh" && d.messageZh ? d.messageZh : text;
			if (expanded) {
				return new Text(isError ? theme.fg("error", displayText) : displayText, outputPad, 0);
			}
			const head = displayText.split("\n")[0] ?? "";
			const ok = d?.ok !== false && !isError;
			const badge = d?.preview
				? ok
					? theme.fg("accent", pickLang(cardLang(), { zh: "◎ 预览合入就绪", en: "◎ Merge preview ready" }))
					: theme.fg("warning", pickLang(cardLang(), { zh: "◎ 预览发现阻塞", en: "◎ Merge preview blocked" }))
				: ok
					? theme.fg(
							"success",
							pickLang(cardLang(), {
								zh: d?.outcome === "cancelled" ? "✓ 工作流已取消" : "✓ 工作流已收尾",
								en: d?.outcome === "cancelled" ? "✓ Workflow cancelled" : "✓ Workflow settled",
							}),
						)
					: theme.fg("error", pickLang(cardLang(), { zh: "✗ 工作流收尾失败", en: "✗ finish_wf failed" }));
			return new Text(head ? `${badge} · ${theme.fg("dim", head)}` : badge, outputPad, 0);
		},
	};
}
