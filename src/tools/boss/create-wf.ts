import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import { bossCreateWfParametersSchema, type BossCreateWfParams } from "../wf-schema.js";

const SELF_TARGETS = new Set(["boss", "self", "me"]);

type CreateWfDetails = {
	ok: boolean;
	wfId?: string;
	wfIds?: string[];
	round?: number;
	isBossRoot?: boolean;
	warnings?: string[];
	parallelNotes?: string[];
	status?: "blocked" | "error";
};

function isBossRootCall(params: BossCreateWfParams): boolean {
	return Boolean(
		params.target &&
			SELF_TARGETS.has(params.target.trim().toLowerCase()) &&
			params.items === undefined &&
			params.nodes === undefined,
	);
}

export function createCreateWfTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossCreateWfParametersSchema, CreateWfDetails> {
	return {
		name: "create_wf",
		label: "Create Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			'Launch one-shot workflow(s) or rework an existing wfId (round N+1). Exclusive forms: (1) root: { target: "boss", goal }; (2) single: { target, goal, ... }; (3) parallel batch: { items: [...] }; (4) graph: { nodes, edges?, output? } (no "owner" nodes).',
		promptSnippet: "Launch or rework workflows: boss root, single, parallel items, or nodes+edges graph.",
		parameters: bossCreateWfParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			if (!isBossRootCall(params)) {
				const blocked = runtime.blockedByDraft?.() ?? runtime.firstBatchBlock?.();
				if (blocked) {
					return {
						content: [{ type: "text", text: blocked }],
						details: { ok: false, status: "blocked" },
						isError: true,
					};
				}
			}
			const res = await runtime.createWf("boss", params);
			return {
				content: [{ type: "text", text: res.message }],
				details: {
					ok: res.ok,
					...(res.wfId ? { wfId: res.wfId } : {}),
					...(res.wfIds ? { wfIds: res.wfIds } : {}),
					...(res.round !== undefined ? { round: res.round } : {}),
					...(res.isBossRoot ? { isBossRoot: true } : {}),
					...(res.warnings?.length ? { warnings: res.warnings } : {}),
					...(res.parallelNotes?.length ? { parallelNotes: res.parallelNotes } : {}),
					...(!res.ok ? { status: "error" as const } : {}),
				},
				...(res.ok ? {} : { isError: true }),
			};
		},
		renderCall(args, theme) {
			const tag = args.wfId
				? `rework ${args.wfId}`
				: args.items?.length
					? `${args.items.length} items`
					: args.nodes
						? `${Object.keys(args.nodes).length} nodes`
						: args.target
							? args.target
							: "";
			return new Text(theme.fg("toolTitle", theme.bold(`create_wf${tag ? ` ${tag}` : ""}`)), 0, 0);
		},
		renderResult(result, _opts, theme) {
			const d = result.details;
			const first = result.content[0]?.type === "text" ? result.content[0].text : "";
			const head = first.split("\n")[0] ?? "";
			const ok = d?.ok !== false;
			const badge = ok
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 工作流已创建", en: "✓ Workflow launched" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 创建工作流失败", en: "✗ create_wf failed" }));
			return new Text(cardJoin([badge, theme.fg("dim", head)]), 0, 0);
		},
	};
}
