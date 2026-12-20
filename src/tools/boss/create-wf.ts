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
			'Create and launch one or more one-shot workflows (or start rework round N+1 on an existing wfId). Four shapes: (1) boss root: { target: "boss", goal }; (2) single shortcut: { target, goal, writeScope?, readOnly?, files?, options? }; (3) parallel batch: { items: [{ target, goal, ... }, ...] }; (4) multi-step graph: { nodes: { id: { target, goal } | { run: [cmds] } }, edges?: ["a -> b", "audit -> fix (fail, max=2)"], output? }. Never include "owner" in nodes/edges/output—workflows enter at entry nodes and return to you automatically. Disjoint connected components run as independent pipelines and return immediately without waiting on siblings. Any write pipeline lazily allocates one shared worktree (wt/<wfId>) and pauses in awaiting_settlement until finish_wf({ wfId, merge: true }), finish_wf({ wfId, outcome: "cancelled" }), or rework via create_wf({ wfId, ... }). Pure read-only pipelines auto-complete with zero finish_wf calls.',
		promptSnippet:
			'Create boss root, single shortcut, parallel batch (items), multi-step graph (nodes + edges), or same-wfId rework round N+1.',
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
