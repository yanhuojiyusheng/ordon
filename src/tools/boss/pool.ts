import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardLang, setCardLang } from "../card-lang.js";
import { poolParametersSchema, type PoolToolParams } from "../pool-schema.js";

type PoolToolDetails = {
	ok: boolean;
	action: PoolToolParams["action"];
	name?: string;
	members?: string[];
};

export function createPoolTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof poolParametersSchema, PoolToolDetails> {
	return {
		name: "pool",
		label: "Pool",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Manage homogeneous worker/reviewer/explorer pools in the boss direct tier; workflows targeting a pool via create_wf auto-claim an idle member or queue FIFO.",
		promptSnippet: "Manage homogeneous worker/reviewer/explorer pools (create/add/remove/dissolve/list).",
		parameters: poolParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const res = await runtime.handlePoolAction("boss", params);
			return {
				content: [{ type: "text", text: res.message }],
				details: {
					ok: res.ok,
					action: params.action,
					...(res.name ? { name: res.name } : {}),
					...(res.members ? { members: res.members } : {}),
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
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 人员池已更新", en: "✓ Pool updated" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 人员池操作失败", en: "✗ Pool action failed" }));
			return new Text(head ? `${badge} · ${theme.fg("dim", head)}` : badge, outputPad, 0);
		},
	};
}
