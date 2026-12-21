import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { cardLang, setCardLang } from "../card-lang.js";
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
			params.nodes === undefined &&
			params.edges === undefined &&
			params.output === undefined,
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
			'Launch one-shot workflow(s) or rework an existing wfId (round N+1). Two exclusive forms: (1) 1-node shortcut { target, goal, ... } (target="boss" opens root objective; or member/dept-manager/pool); (2) graph workspace { nodes, edges?, output? } (no "owner"/"boss" nodes). Every disconnected node or subgraph in nodes launches an independent parallel workflow (own wfId & lazy wt/<wfId>, returning as soon as done); chain host 0-token { run } checks, read-only evals, and fail->fix loops (max=1..5) with edges so hops auto-retry with 0 wake-ups. Example write + 0-token host gate loop: { nodes: { work: { target: "w1", goal: "...", writeScope: ["path/a"] }, gate: { run: ["..."] } }, edges: ["work -> gate", "gate -> work (fail, max=2)"] }. Clean-room explorer acceptance (strips [BOARD]/[FACTS], resets context, inherits root goal): { target: "<explorer|explorer-pool>", independent: true }.',
		promptSnippet:
			"Launch or rework workflows: 1-node shortcut { target, goal } (target='boss' for root) or { nodes, edges } graph (disconnected subgraphs run in parallel).",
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
		renderResult(result, { expanded }, theme, { outputPad, isError }) {
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			if (expanded) {
				return new Text(isError ? theme.fg("error", text) : text, outputPad, 0);
			}
			const d = result.details;
			const head = text.split("\n")[0] ?? "";
			const ok = d?.ok !== false && !isError;
			const badge = ok
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 工作流已创建", en: "✓ Workflow launched" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 创建工作流失败", en: "✗ create_wf failed" }));
			return new Text(head ? `${badge} · ${theme.fg("dim", head)}` : badge, outputPad, 0);
		},
	};
}
