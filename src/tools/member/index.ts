import { createWaitTool, type WaitRequest } from "../wait.ts";
import { createFireTool } from "./fire.ts";
import { createHireTool } from "./hire.ts";
import { createNoteTool } from "./note.ts";
import { createReportTool } from "./report.ts";
import type { EmitMemberEvent } from "./request.ts";
import { createTalkTool } from "./talk.ts";

export function createMemberTools(
	tools: string[],
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
	startWait: (request: WaitRequest) => void,
) {
	const managerTools = tools.includes("talk")
		? [
			createTalkTool(generation, emit),
			createHireTool(generation, emit),
			createFireTool(generation, emit),
			createNoteTool(generation, emit),
		]
		: [];
	return [
		...managerTools,
		...(tools.includes("wait") ? [createWaitTool("member", startWait)] : []),
		...(tools.includes("report") ? [createReportTool(generation, role, emit)] : []),
	];
}
