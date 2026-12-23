import { expect, it } from "vitest";
import { extractAssistantAction } from "../../src/rack/trace-extract.js";

it("rack/trace-extract batch finish calls: finish_wf items, legacy finish_task items, and legacy id arrays all keep taskId", () => {
	const action = extractAssistantAction({
		role: "assistant",
		content: [
			{
				type: "toolCall",
				name: "finish_wf",
				arguments: { items: [{ wfId: "wf-1", summary: "secret-summary" }, { wfId: "wf-2", merge: true }], merge: true },
			},
			{
				type: "toolCall",
				name: "finish_task",
				arguments: { items: [{ taskId: "t-1", summary: "secret-legacy-body" }, { taskId: "t-2" }] },
			},
			{
				type: "toolCall",
				name: "finish_task",
				arguments: { items: [{ taskId: "t-3", merge: true }] },
			},
			{ type: "toolCall", name: "finish_task", arguments: { taskIds: ["t-4", "t-5"] } },
			{ type: "toolCall", name: "finish_wf", arguments: { wfIds: ["wf-3", "wf-4"] } },
			{ type: "toolCall", name: "finish_task", arguments: { taskId: "t-6" } },
		],
	});

	expect(action.toolCalls[0]).toMatchObject({ name: "finish_wf", subAction: "merge", taskId: "wf-1,wf-2" });
	expect(action.toolCalls[1]).toMatchObject({ name: "finish_task", subAction: "batch", taskId: "t-1,t-2" });
	expect(action.toolCalls[2]).toMatchObject({ name: "finish_task", subAction: "batch_merge", taskId: "t-3" });
	expect(action.toolCalls[3]).toMatchObject({ name: "finish_task", subAction: "batch", taskId: "t-4,t-5" });
	expect(action.toolCalls[4]).toMatchObject({ name: "finish_wf", subAction: "batch", taskId: "wf-3,wf-4" });
	expect(action.toolCalls[5]).toMatchObject({ name: "finish_task", taskId: "t-6" });

	// Only redacted ids/labels may be persisted: raw summaries and item payloads never leak into the trace.
	const serialized = JSON.stringify(action);
	expect(serialized).not.toContain("secret-summary");
	expect(serialized).not.toContain("secret-legacy-body");
});
