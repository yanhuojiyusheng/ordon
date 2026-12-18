import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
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
			"Manage homogeneous leaf-member pools (worker or reviewer only; no manager, no sub-departments) in the boss direct tier. Tasks dispatched to a pool via create_task or workflow automatically go to an idle member or wait in the pool's shared FIFO queue until any member frees up; once claimed, rework sticks to that member's worktree and context. Actions: create, add, remove, dissolve, list.",
		promptSnippet:
			"Create/manage homogeneous worker or reviewer pools with shared idle-claim queues (create/add/remove/dissolve/list).",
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
		renderCall(args, theme) {
			const act = args.action ?? "list";
			const namePart = args.name ? ` ${args.name}` : "";
			const rolePart = args.role ? ` (${args.role})` : "";
			return new Text(theme.fg("toolTitle", theme.bold(`pool ${act}${namePart}${rolePart}`)), 0, 0);
		},
		renderResult(result, _opts, theme) {
			const d = result.details;
			const first = result.content[0]?.type === "text" ? result.content[0].text : "";
			const head = first.split("\n")[0] ?? "";
			const ok = d?.ok !== false;
			const badge = ok
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 人员池已更新", en: "✓ Pool updated" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 人员池操作失败", en: "✗ Pool action failed" }));
			return new Text(cardJoin([badge, theme.fg("dim", head)]), 0, 0);
		},
	};
}
