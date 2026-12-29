import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import { appendCompactCapacityLine } from "../../workflow/capacity.js";
import type { OrdonRuntime } from "../../workflow/runtime.js";
import type { OrdonErrorCode } from "../../workflow/wf-snapshot.js";
import { cardLang, setCardLang } from "../card-lang.js";
import {
	bossCreateWfParametersSchema,
	createWfToolDocs,
	prepareCreateWfArguments,
	type BossCreateWfParams,
} from "../wf-schema.js";

const SELF_TARGETS = new Set(["boss", "self", "me"]);

type CreateWfDetails = {
	ok: boolean;
	preview?: boolean;
	wfId?: string;
	wfIds?: string[];
	round?: number;
	isBossRoot?: boolean;
	warnings?: string[];
	parallelNotes?: string[];
	status?: "blocked" | "error";
	code?: OrdonErrorCode;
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
	getRuntime: (ctx: ExtensionContext) => OrdonRuntime,
): ToolDefinition<typeof bossCreateWfParametersSchema, CreateWfDetails> {
	const docs = createWfToolDocs("boss");
	return {
		name: "create_wf",
		label: "Create Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossCreateWfParametersSchema,
		prepareArguments: (args) => prepareCreateWfArguments<BossCreateWfParams>(args),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			if (!isBossRootCall(params)) {
				const blocked = runtime.blockedByDraft?.() ?? runtime.firstBatchBlock?.();
				if (blocked) {
					return {
						content: [{ type: "text", text: blocked }],
						details: { ok: false, status: "blocked", code: "EMPTY_TEAM_BOOTSTRAP" },
						isError: true,
					};
				}
			}
			const res = await runtime.createWf("boss", params);
			const errorCode: OrdonErrorCode | undefined = !res.ok ? res.code : undefined;
			const text =
				res.ok && !res.preview
					? appendCompactCapacityLine(res.message, runtime.formatCapacityLine?.("boss") ?? "")
					: res.message;
			return {
				content: [{ type: "text", text }],
				details: {
					ok: res.ok,
					...(res.preview ? { preview: true } : {}),
					...(res.wfId ? { wfId: res.wfId } : {}),
					...(res.wfIds ? { wfIds: res.wfIds } : {}),
					...(res.round !== undefined ? { round: res.round } : {}),
					...(res.isBossRoot ? { isBossRoot: true } : {}),
					...(res.warnings?.length ? { warnings: res.warnings } : {}),
					...(res.parallelNotes?.length ? { parallelNotes: res.parallelNotes } : {}),
					...(!res.ok ? { status: "error" as const } : {}),
					...(errorCode ? { code: errorCode } : {}),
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
				? d?.preview
					? theme.fg("success", pickLang(cardLang(), { zh: "✓ 工作流预览", en: "✓ Workflow preview" }))
					: theme.fg("success", pickLang(cardLang(), { zh: "✓ 工作流已创建", en: "✓ Workflow launched" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 创建工作流失败", en: "✗ create_wf failed" }));
			return new Text(head ? `${badge} · ${theme.fg("dim", head)}` : badge, outputPad, 0);
		},
	};
}
