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
			"Manage homogeneous worker/reviewer/explorer pools of seated members in the boss direct tier (create/add/remove/dissolve/list; to hire new members into a pool, use hire({ pools })). Workflows targeting a pool via create_wf auto-claim an idle member or queue FIFO.",
		promptSnippet: "Manage seated homogeneous pools (create/add/remove/dissolve/list; use hire({ pools }) to hire).",
		parameters: poolParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			if ((params as Record<string, unknown>).hire !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: pool only manages seated members and no longer accepts "hire"; use hire({ pools: [{ name, role, temporary?, members: [...], existingMembers?: [...] }] }) to hire and bind a pool atomically.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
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
