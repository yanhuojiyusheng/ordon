import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const VERSION = "0.1.0";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("steward", {
		description: "Show pi-steward status",
		handler: async (_args, ctx) => {
			ctx.ui.notify(`pi-steward ${VERSION} — skeleton, no dispatch yet`, "info");
		},
	});

	// Placeholder surface: v0.2 will actually spawn/delegate to a child agent.
	pi.registerTool({
		name: "steward",
		label: "Steward",
		description: "Delegate a task to a specialized agent. Not implemented yet.",
		parameters: Type.Object({
			agent: Type.String({ description: "Agent role to run the task" }),
			task: Type.String({ description: "Task for that agent" }),
		}),
		async execute(_toolCallId, params) {
			return {
				content: [
					{
						type: "text",
						text: `steward: delegation is not implemented yet (agent=${params.agent}, task=${params.task})`,
					},
				],
				details: {},
			};
		},
	});
}
