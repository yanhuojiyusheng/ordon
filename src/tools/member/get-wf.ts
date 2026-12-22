import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, MEMBER_TASK_NOT_FOUND_PREFIX } from "../../rack/member-tasks.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.ts";
import { WF_DEFINITION_REFUSED_PREFIX } from "../../workflow/wf-snapshot.ts";
import { getWfToolDocs, memberGetWfParametersSchema } from "../wf-schema.ts";

export function createMemberGetWfTool(
	readWorkflows: (
		wfId?: string,
		section?: "all" | "ready" | "decisions" | "profiles",
		filter?: { member?: string; module?: string },
		format?: "text" | "json" | "definition",
	) => string,
): ToolDefinition<typeof memberGetWfParametersSchema> {
	const docs = getWfToolDocs("member");
	return {
		name: "get_wf",
		label: "Get Workflow",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberGetWfParametersSchema,
		async execute(_id, params) {
			const wfId = params.wfId?.trim() || undefined;
			const filter =
				params.member?.trim() || params.module?.trim()
					? {
							...(params.member?.trim() ? { member: params.member.trim() } : {}),
							...(params.module?.trim() ? { module: params.module.trim() } : {}),
						}
					: undefined;
			const effectiveFormat = params.format ?? "text";
			const text = readWorkflows(wfId, params.section, filter, effectiveFormat);
			const missing =
				(Boolean(wfId) && (text.startsWith("Workflow not found:") || text.startsWith(MEMBER_TASK_NOT_FOUND_PREFIX))) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX) ||
				text.startsWith(WF_DEFINITION_REFUSED_PREFIX);
			const unreadable = text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				!wfId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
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
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(wfId ? { wfId } : {}),
					...(filter?.member ? { member: filter.member } : {}),
					...(filter?.module ? { module: filter.module } : {}),
					section: effectiveSection,
					format: effectiveFormat,
					...(parsedData !== undefined ? { data: parsedData } : {}),
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
