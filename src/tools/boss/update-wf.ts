import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import type { UpdateWfItemResult } from "../../workflow/graph-engine.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import type { StewardErrorCode } from "../../workflow/wf-snapshot.js";
import { cardLang, setCardLang } from "../card-lang.js";
import { bossUpdateWfParametersSchema, updateWfToolDocs } from "../wf-schema.js";

type UpdateWfDetails = {
	ok: boolean;
	wfId?: string;
	nodeId?: string;
	taskId?: string;
	target?: string;
	codename?: string;
	status?: "blocked" | "error";
	code?: StewardErrorCode;
	succeeded?: number;
	failed?: number;
	results?: UpdateWfItemResult[];
};

export function createUpdateWfTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossUpdateWfParametersSchema, UpdateWfDetails> {
	const docs = updateWfToolDocs("boss");
	return {
		name: "update_wf",
		label: "Update Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossUpdateWfParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const res = await runtime.updateWf("boss", params);
			const errorCode: StewardErrorCode | undefined = !res.ok && runtime.isPaused && res.code === "PAUSED"
				? "PAUSED"
				: undefined;
			// The runtime embeds these blocks in `message` on some paths (in-flight topology patch, loop-unlock resume) and
			// reports them only through `warnings`/`parallelNotes` on others (running-node contract patch, batch). Append just
			// the lines missing from the message so every warning is shown exactly once and never dropped.
			const messageLines = new Set(res.message.split("\n"));
			const missingWarnings = (res.warnings ?? []).filter((w) => !messageLines.has(`- ${w}`));
			const missingParallel = (res.parallelNotes ?? []).filter((n) => !messageLines.has(`- ${n}`));
			const warnBlock = missingWarnings.length
				? `\n[Potential write overlap]\n${missingWarnings.map((w) => `- ${w}`).join("\n")}`
				: "";
			const parallelBlock = missingParallel.length
				? `\n[Same-file parallel (disjoint symbols)]\n${missingParallel.map((n) => `- ${n}`).join("\n")}`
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
					...(errorCode ? { code: errorCode } : {}),
					...(res.succeeded !== undefined ? { succeeded: res.succeeded } : {}),
					...(res.failed !== undefined ? { failed: res.failed } : {}),
					...(res.results ? { results: res.results } : {}),
				},
				...(res.ok ? {} : { isError: true }),
			};
		},
		renderResult(result, { expanded }, theme, { outputPad, isError }) {
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			if (expanded) {
				return new Text(isError ? theme.fg("error", text) : text, outputPad, 0);
			}
			const d = result.details;
			const head = text.split("\n")[0] ?? "";
			const ok = d?.ok !== false && !isError;
			const badge = ok
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 契约已更新", en: "✓ Workflow updated" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 更新失败", en: "✗ update_wf failed" }));
			return new Text(head ? `${badge} · ${theme.fg("dim", head)}` : badge, outputPad, 0);
		},
	};
}
