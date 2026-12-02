import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { createWaitTool, type WaitRequest, type WaitStartOutcome } from "../wait.js";
import { createBoardTool } from "./board.js";
import { createCreateTaskTool } from "./create-task.js";
import { createFinishTaskTool } from "./finish-task.js";
import { createFinishTool } from "./finish.js";
import { createFireTool } from "./fire.js";
import { createGetTaskTool } from "./get-task.js";
import { createHireTool } from "./hire.js";
import { createNoteTool } from "./note.js";
import { createPauseTool } from "./pause.js";
import { createProposePlanTool } from "./propose-plan.js";
import { createResumeTool } from "./resume.js";
import { createTalkTool } from "./talk.js";
import { createWorktreeTool } from "./worktree.js";

export function registerBossTools(
	pi: ExtensionAPI,
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry: (entry: PlanEntry) => void,
	startWait: (request: WaitRequest, ctx?: ExtensionContext) => WaitStartOutcome | undefined | void,
	onPause?: () => void,
): void {
	pi.registerTool(createWaitTool("boss", startWait));
	pi.registerTool(createPauseTool(getRuntime, onPause));
	pi.registerTool(createResumeTool(getRuntime));
	pi.registerTool(createHireTool(getRuntime));
	pi.registerTool(createFireTool(getRuntime));
	pi.registerTool(createNoteTool(getRuntime));
	pi.registerTool(createBoardTool(getRuntime));
	pi.registerTool(createProposePlanTool(getRuntime, writePlanEntry));
	pi.registerTool(createCreateTaskTool(getRuntime));
	pi.registerTool(createGetTaskTool(getRuntime));
	pi.registerTool(createFinishTaskTool(getRuntime, writePlanEntry));
	pi.registerTool(createTalkTool(getRuntime));
	pi.registerTool(createWorktreeTool(getRuntime));
	pi.registerTool(createFinishTool(getRuntime));
}
