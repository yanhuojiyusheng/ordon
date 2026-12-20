import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, MEMBER_TASK_NOT_FOUND_PREFIX } from "../../rack/member-tasks.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.ts";
import { memberGetWfParametersSchema } from "../wf-schema.ts";

export function createMemberGetWfTool(
	readWorkflows: (
		wfId?: string,
		section?: "all" | "ready" | "decisions" | "profiles",
		filter?: { member?: string; module?: string },
	) => string,
): ToolDefinition<typeof memberGetWfParametersSchema> {
	return {
		name: "get_wf",
		label: "Get Workflow",
		description: "Inspect your assignments, owned workflows, queues, or visible member profiles (codemode: tools.getWf(...)).",
		promptSnippet: "Inspect assignments, owned workflows, queues, or member profiles.",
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
			const text = readWorkflows(wfId, params.section, filter);
			const missing =
				(Boolean(wfId) && (text.startsWith("Workflow not found:") || text.startsWith(MEMBER_TASK_NOT_FOUND_PREFIX))) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX);
			const unreadable = text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				!wfId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
					? "profiles"
					: (params.section ?? "all");
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(wfId ? { wfId } : {}),
					...(filter?.member ? { member: filter.member } : {}),
					...(filter?.module ? { module: filter.module } : {}),
					section: effectiveSection,
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
