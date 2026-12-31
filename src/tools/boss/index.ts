import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { OrdonRuntime } from "../../workflow/runtime.js";
import { createWaitTool, type WaitRequest, type WaitStartOutcome } from "../wait.js";
import { createBgTaskTool } from "./bg-task.js";
import { createBoardTool } from "./board.js";
import { createCreateWfTool } from "./create-wf.js";
import { createDeptTool } from "./dept.js";
import { createFinishWfTool } from "./finish-wf.js";
import { createFireTool } from "./fire.js";
import { createGetWfTool } from "./get-wf.js";
import { createHireTool } from "./hire.js";
import { createNoteTool } from "./note.js";
import { createPauseTool } from "./pause.js";
import { createPlanTool } from "./plan.js";
import { createPoolTool } from "./pool.js";
import { createResumeTool } from "./resume.js";
import { createTalkTool } from "./talk.js";
import { createUpdateWfTool } from "./update-wf.js";
import { createWorktreeTool } from "./worktree.js";

/**
 * Register all foreground Boss tools with `defaultActive: false` so plain Pi sessions outside
 * Ordon mode pay zero tool-schema tokens and cannot accidentally invoke Ordon tools. Returns the
 * registered tool names so the extension host can activate/deactivate them atomically on mode transitions.
 */
export function registerBossTools(
	pi: ExtensionAPI,
	getRuntime: (ctx: ExtensionContext) => OrdonRuntime,
	writePlanEntry: (entry: PlanEntry) => void,
	startWait: (request: WaitRequest, ctx?: ExtensionContext) => WaitStartOutcome | undefined | void,
	onPause?: () => void,
): string[] {
	// biome-ignore lint/suspicious/noExplicitAny: ToolDefinition uses contravariant/invariant params across heterogeneous tool schemas.
	const tools: Array<ToolDefinition<any, any, any>> = [
		createWaitTool("boss", startWait, (ctx) => {
			if (!ctx) return undefined;
			try {
				return getRuntime(ctx).config.waitTimeoutMs;
			} catch {
				return undefined;
			}
		}),
		createPauseTool(getRuntime, onPause),
		createResumeTool(getRuntime),
		createHireTool(getRuntime),
		createFireTool(getRuntime),
		createDeptTool(getRuntime),
		createPoolTool(getRuntime),
		createNoteTool(getRuntime),
		createBoardTool(getRuntime),
		createCreateWfTool(getRuntime),
		createUpdateWfTool(getRuntime),
		createGetWfTool(getRuntime),
		createFinishWfTool(getRuntime, writePlanEntry),
		createPlanTool(getRuntime, writePlanEntry),
		createTalkTool(getRuntime),
		createWorktreeTool(getRuntime),
		createBgTaskTool(getRuntime),
	];
	for (const tool of tools) {
		pi.registerTool({ ...tool, defaultActive: false });
	}
	return tools.map((tool) => tool.name);
}
