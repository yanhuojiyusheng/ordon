import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WF_NOT_FOUND_PREFIX } from "../../workflow/graph-engine.js";
import { WORKFLOW_LEDGER_UNREADABLE_PREFIX } from "../../workflow/graph-store.js";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.js";
import type { OrdonRuntime } from "../../workflow/runtime.js";
import { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX } from "../../workflow/runtime-tasks.js";
import { WF_DEFINITION_REFUSED_PREFIX } from "../../workflow/wf-snapshot.js";
import {
	bossGetWfParametersSchema,
	getWfOutputSchema,
	getWfToolDocs,
	prepareGetWfArguments,
	type BossGetWfParams,
	type GetWfIncludeItem,
} from "../wf-schema.js";

type ToolStructuredContent = NonNullable<Awaited<ReturnType<ToolDefinition["execute"]>>["structuredContent"]>;

export function createGetWfTool(
	getRuntime: (ctx: ExtensionContext) => OrdonRuntime,
): ToolDefinition<typeof bossGetWfParametersSchema> {
	const docs = getWfToolDocs("boss");
	return {
		name: "get_wf",
		label: "Get Workflow",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossGetWfParametersSchema,
		prepareArguments: (args) => prepareGetWfArguments(args, { leaf: false }),
		outputSchema: getWfOutputSchema,
		async execute(_id, rawParams, _signal, _onUpdate, ctx) {
			const params = rawParams as BossGetWfParams;
			const runtime = getRuntime(ctx);
			const wfId = params.wfId?.trim();
			const wfIds = params.wfIds?.map((id) => id.trim()).filter(Boolean);
			const mergedInclude: GetWfIncludeItem[] | undefined =
				params.deliverables === true
					? [...new Set<GetWfIncludeItem>([...(params.include ?? []), "deliverables"])]
					: params.include;
			const effectiveParams: BossGetWfParams = {
				...params,
				...(mergedInclude?.length ? { include: mergedInclude } : {}),
			};
			const text =
				typeof runtime.getWfTextAsync === "function"
					? await runtime.getWfTextAsync("boss", effectiveParams)
					: runtime.getWfText("boss", effectiveParams);
			const missing =
				((Boolean(wfId) || Boolean(wfIds?.length)) &&
					(text.startsWith(WF_NOT_FOUND_PREFIX) || text.startsWith(TASK_NOT_FOUND_PREFIX))) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX) ||
				text.startsWith(WF_DEFINITION_REFUSED_PREFIX);
			const unreadable =
				text.startsWith(TASK_LEDGER_UNREADABLE_PREFIX) || text.startsWith(WORKFLOW_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				wfIds?.length
					? "batch"
					: !wfId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
						? "profiles"
						: (params.section ?? "assigned");
			const effectiveFormat = params.format ?? "text";
			let parsedData: unknown;
			if ((effectiveFormat === "json" || effectiveFormat === "definition") && !missing && !unreadable) {
				try {
					parsedData = JSON.parse(text);
				} catch {
					// Keep text-only fallback if error or non-JSON text was returned.
				}
			}
			const isErr = missing || unreadable;
			const structuredContent: ToolStructuredContent | undefined = isErr
				? undefined
				: parsedData !== undefined
					? (parsedData as ToolStructuredContent)
					: text;
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !isErr,
					...(wfId ? { wfId } : {}),
					...(wfIds?.length ? { wfIds } : {}),
					...(params.member ? { member: params.member } : {}),
					...(params.module ? { module: params.module } : {}),
					section: effectiveSection,
					format: effectiveFormat,
					...(parsedData !== undefined ? { data: parsedData } : {}),
				},
				...(structuredContent !== undefined ? { structuredContent } : {}),
				...(isErr ? { isError: true } : {}),
			};
		},
	};
}
