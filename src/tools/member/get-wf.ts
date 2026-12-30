import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	MEMBER_TASK_NOT_FOUND_PREFIX,
	MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX,
} from "../../rack/member-tasks.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.ts";
import { WF_DEFINITION_REFUSED_PREFIX } from "../../workflow/wf-snapshot.ts";
import {
	getWfOutputSchema,
	getWfToolDocs,
	leafGetWfParametersSchema,
	memberGetWfParametersSchema,
	prepareGetWfArguments,
	type GetWfDetailLevel,
	type GetWfIncludeItem,
	type MemberGetWfParams,
} from "../wf-schema.ts";

type ToolStructuredContent = NonNullable<Awaited<ReturnType<ToolDefinition["execute"]>>["structuredContent"]>;

export function createMemberGetWfTool(
	readWorkflows: (
		wfId?: string,
		section?: "all" | "changes" | "ready" | "decisions" | "profiles" | "capabilities" | "templates",
		filter?: { member?: string; module?: string },
		format?: "text" | "json" | "definition",
		include?: readonly GetWfIncludeItem[],
		wfIds?: readonly string[],
		detail?: GetWfDetailLevel,
		maxChars?: number,
	) => string | Promise<string>,
	role?: string,
): ToolDefinition<typeof memberGetWfParametersSchema | typeof leafGetWfParametersSchema> {
	const isLeaf = Boolean(role && role !== "manager");
	const docs = getWfToolDocs(isLeaf ? "leaf" : "member");
	return {
		name: "get_wf",
		label: "Get Workflow",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: isLeaf ? leafGetWfParametersSchema : memberGetWfParametersSchema,
		prepareArguments: (args) => prepareGetWfArguments(args, { leaf: isLeaf }),
		outputSchema: getWfOutputSchema,
		async execute(_id, rawParams) {
			const params = rawParams as MemberGetWfParams;
			const wfId = params.wfId?.trim() || undefined;
			const wfIds = params.wfIds?.map((id) => id.trim()).filter(Boolean);
			const filter =
				params.member?.trim() || params.module?.trim()
					? {
							...(params.member?.trim() ? { member: params.member.trim() } : {}),
							...(params.module?.trim() ? { module: params.module.trim() } : {}),
						}
					: undefined;
			const effectiveFormat = params.format ?? "text";
			const mergedInclude: GetWfIncludeItem[] | undefined =
				params.deliverables === true
					? [...new Set<GetWfIncludeItem>([...(params.include ?? []), "deliverables"])]
					: params.include;
			const rawSection = params.section === "assigned" || params.section === "plan" ? undefined : params.section;
			const text = await readWorkflows(
				wfId,
				rawSection,
				filter,
				effectiveFormat,
				mergedInclude,
				wfIds,
				params.detail,
				params.maxChars,
			);
			const missing =
				((Boolean(wfId) || Boolean(wfIds?.length)) &&
					(text.startsWith("Workflow not found:") || text.startsWith(MEMBER_TASK_NOT_FOUND_PREFIX))) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX) ||
				text.startsWith(WF_DEFINITION_REFUSED_PREFIX);
			const unreadable =
				text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX) ||
				text.startsWith(MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				wfIds?.length
					? "batch"
					: !wfId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
						? "profiles"
						: (params.section ?? "all");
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
					...(filter?.member ? { member: filter.member } : {}),
					...(filter?.module ? { module: filter.module } : {}),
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
