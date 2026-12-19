import { expect, it } from "vitest";
import { describeTool } from "../../src/workflow/status.ts";

it("describeTool(workflow): counts v2 object-map nodes for create and add", () => {
	expect(
		describeTool("workflow", {
			action: "create",
			name: "bugfix-loop",
			nodes: {
				fix: { target: "w1", goal: "patch bug" },
				check: { run: ["pnpm test"] },
				gate: { owner: true },
			},
		}),
		"v2 nodes map must report the key count alongside action and name",
	).toBe("workflow create bugfix-loop 3 nodes");
	expect(
		describeTool("workflow", {
			action: "create",
			nodes: {
				fix: { target: "w1", goal: "patch bug" },
				verify: { target: "r1", goal: "audit fix" },
			},
		}),
		"unnamed v2 workflow create still shows the node count",
	).toBe("workflow create 2 nodes");
	expect(
		describeTool("workflow", {
			action: "add",
			workflowId: "wf-1",
			nodes: {
				audit: { target: "r1", goal: "verify merged branch" },
			},
		}),
		"workflow add counts the newly added nodes map",
	).toBe("workflow add wf-1 1 nodes");
	expect(
		describeTool("workflow", {
			action: "create",
			name: "empty",
			nodes: {},
		}),
		"empty nodes object omits the 0-node suffix",
	).toBe("workflow create empty");
});

it("describeTool(workflow): renders resume checkpoint/branch and preserves legacy array fallback", () => {
	expect(
		describeTool("workflow", {
			action: "resume",
			workflowId: "wf-1",
			nodeId: "gate",
			branch: "ship",
		}),
		"resume displays workflowId, checkpoint nodeId, and selected branch",
	).toBe("workflow resume wf-1 gate (ship)");
	expect(
		describeTool("workflow", {
			action: "resume",
			workflowId: "wf-1",
			branch: "end",
		}),
		"single-checkpoint resume without nodeId still displays the branch",
	).toBe("workflow resume wf-1 (end)");
	expect(
		describeTool("workflow", {
			action: "status",
			workflowId: "wf-1",
		}),
		"status action renders action and workflowId cleanly",
	).toBe("workflow status wf-1");
	expect(
		describeTool("workflow", {
			action: "create",
			name: "legacy",
			nodes: [{ id: "a" }, { id: "b" }],
		}),
		"legacy array nodes input continues to report array length",
	).toBe("workflow create legacy 2 nodes");
	expect(describeTool("workflow", {}), "empty args render bare tool name").toBe("workflow");
});
