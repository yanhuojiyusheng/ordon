import { describe, expect, it } from "vitest";
import { describeTool } from "../../src/workflow/status.ts";

describe("describe-tool-plan-advance", () => {
	it("describeTool(plan): recognizes advance instead of rendering cleared", () => {
		expect(describeTool("plan", { advance: true }), "advance: true must not render as cleared").toBe("plan advance");
		expect(describeTool("plan", { advance: true, note: "ship it" }), "advance true keeps the note").toBe("plan advance · ship it");
		expect(describeTool("plan", { advance: 2, note: "batch done" }), "numeric advance shows the count and note").toBe(
			"plan advance 2 · batch done",
		);
		expect(describeTool("plan", { advance: 8 }), "upper bound 8 is valid").toBe("plan advance 8");
	});

	it("describeTool(plan): preserves cleared and steps rendering regressions", () => {
		expect(describeTool("plan", {}), "empty args still render cleared").toBe("plan cleared");
		expect(describeTool("plan", { steps: [] }), "empty steps array still renders cleared").toBe("plan cleared");
		expect(describeTool("plan", { advance: 9 }), "out-of-range advance is not treated as advance").toBe("plan cleared");
		expect(describeTool("plan", { advance: false }), "advance: false is not treated as advance").toBe("plan cleared");
		expect(
			describeTool("plan", {
				advance: true,
				steps: [
					{ title: "Read code", status: "done" },
					{ title: "Edit logic", status: "in_progress" },
					{ title: "Run tests", status: "pending" },
				],
			}),
			"advance and steps are mutually exclusive; steps take precedence",
		).toBe("plan 1/3 · Edit logic");
		expect(
			describeTool("plan", {
				steps: [
					{ title: "Read code", status: "done" },
					{ title: "Edit logic", status: "in_progress" },
					{ title: "Run tests", status: "pending" },
				],
			}),
			"normal steps rendering regression",
		).toBe("plan 1/3 · Edit logic");
	});
});

describe("describe-tool-workflow", () => {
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
});

describe("status-describe-tool-i18n", () => {
	it("describeTool joins batch tool arguments with the language separator", () => {
		const finishArgs = { taskIds: ["t-1", "t-2"], outcome: "done", summary: "ok" };
		expect(describeTool("finish_task", finishArgs, "en")).toBe("finish_task t-1, t-2 done ok");
		expect(describeTool("finish_task", finishArgs, "zh")).toBe("finish_task t-1、t-2 done ok");

		const hireArgs = {
			members: [
				{ name: "w1", codename: "A-Yan" },
				{ name: "w2", codename: "Xiao-Man" },
			],
		};
		expect(describeTool("hire", hireArgs, "en")).toBe("hire A-Yan(w1), Xiao-Man(w2)");
		expect(describeTool("hire", hireArgs, "zh")).toBe("hire A-Yan(w1)、Xiao-Man(w2)");

		const fireArgs = { names: ["A-Yan", "Xiao-Man"] };
		expect(describeTool("fire", fireArgs, "en")).toBe("fire A-Yan, Xiao-Man");
		expect(describeTool("fire", fireArgs, "zh")).toBe("fire A-Yan、Xiao-Man");
	});

	it("describeTool keeps the legacy Chinese separator when no language is passed", () => {
		expect(describeTool("hire", { members: [{ name: "w1", codename: "Alex" }, { name: "w2", codename: "Lee" }] })).toBe(
			"hire Alex(w1)、Lee(w2)",
		);
		expect(describeTool("bash", { command: "git status --short" })).toBe("bash git status --short");
	});
});
