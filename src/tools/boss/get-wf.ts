import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WF_NOT_FOUND_PREFIX } from "../../workflow/graph-engine.js";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX } from "../../workflow/runtime-tasks.js";
import { bossGetWfParametersSchema } from "../wf-schema.js";

export function createGetWfTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossGetWfParametersSchema> {
	return {
		name: "get_wf",
		label: "Get Workflow",
		description:
			'Inspect live workflows, team busy/idle state, and plan progress, or pass wfId to inspect one workflow\'s topology, round/rework count, contributors, worktree diff, and step outputs (inside codemode scripts call tools.getWf(...)). Returns assigned by default; pass section="ready" or section="decisions" for actionable merge/blocked queues, section="profiles" (with optional member/module filters) for objective member capability records, or section="plan" for team plan trees.',
		promptSnippet:
			'Inspect workflows, busy/idle state, and plan progress (assigned by default), section="ready"|"decisions"|"profiles"|"plan", or pass wfId for full details.',
		parameters: bossGetWfParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const wfId = params.wfId?.trim();
			const text = runtime.getWfText("boss", params);
			const missing =
				(Boolean(wfId) && (text.startsWith(WF_NOT_FOUND_PREFIX) || text.startsWith(TASK_NOT_FOUND_PREFIX))) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX);
			const unreadable = text.startsWith(TASK_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				!wfId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
					? "profiles"
					: (params.section ?? "assigned");
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(wfId ? { wfId } : {}),
					...(params.member ? { member: params.member } : {}),
					...(params.module ? { module: params.module } : {}),
					section: effectiveSection,
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
