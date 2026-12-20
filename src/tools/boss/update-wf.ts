import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { cardLang, setCardLang } from "../card-lang.js";
import { bossUpdateWfParametersSchema } from "../wf-schema.js";

type UpdateWfDetails = {
	ok: boolean;
	wfId?: string;
	nodeId?: string;
	taskId?: string;
	target?: string;
	codename?: string;
	status?: "blocked" | "error";
};

export function createUpdateWfTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossUpdateWfParametersSchema, UpdateWfDetails> {
	return {
		name: "update_wf",
		label: "Update Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: "Amend the contract of a running workflow node (or Boss root) in-flight; use create_wf({ wfId, ... }) for returned workflows.",
		promptSnippet: "Amend a running workflow node contract or Boss root in-flight.",
		parameters: bossUpdateWfParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const res = await runtime.updateWf("boss", params);
			const warnBlock =
				res.ok && res.warnings?.length
					? `\n[Potential write overlap]\n${res.warnings.map((w) => `- ${w}`).join("\n")}`
					: "";
			const parallelBlock =
				res.ok && res.parallelNotes?.length
					? `\n[Same-file parallel (disjoint symbols)]\n${res.parallelNotes.map((n) => `- ${n}`).join("\n")}`
					: "";
			return {
				content: [{ type: "text", text: `${res.message}${warnBlock}${parallelBlock}` }],
				details: {
					ok: res.ok,
					...(res.wfId ? { wfId: res.wfId } : {}),
					...(res.nodeId ? { nodeId: res.nodeId } : {}),
					...(res.taskId ? { taskId: res.taskId } : {}),
					...(res.target ? { target: res.target } : {}),
					...(res.codename ? { codename: res.codename } : {}),
					...(res.status ? { status: res.status } : {}),
				},
				...(res.ok ? {} : { isError: true }),
			};
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			if (expanded) {
				return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
			}
			const d = result.details;
			const head = text.split("\n")[0] ?? "";
			const ok = d?.ok !== false && !result.isError;
			const badge = ok
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 契约已更新", en: "✓ Workflow updated" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 更新失败", en: "✗ update_wf failed" }));
			return new Text(head ? `${badge} · ${theme.fg("dim", head)}` : badge, outputPad, 0);
		},
	};
}
