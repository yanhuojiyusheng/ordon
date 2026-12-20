/** Shared fixtures for the `k` pane Workflows graph tests. */

import type { ViewWfEdge, ViewWfNode, ViewWorkflow } from "../../src/tui/view/types.js";

export function wfNode(id: string, patch: Partial<ViewWfNode> = {}): ViewWfNode {
	return { id, kind: "agent", state: "waiting", label: id, activations: 1, ...patch };
}

export function wfEdge(from: string, to: string, patch: Partial<ViewWfEdge> = {}): ViewWfEdge {
	return { from, to, when: "always", back: false, token: "none", runs: 0, ...patch };
}

/** scan-a, scan-b → plan → impl → test($) → review; review ✗fail ↺ impl (max 3), review is the exit. */
export function sampleWorkflow(patch: Partial<ViewWorkflow> = {}): ViewWorkflow {
	return {
		id: "wf-3a9c",
		name: "cache-refactor",
		owner: "boss",
		ownerLabel: "boss",
		ownerDepartment: "",
		status: "running",
		live: true,
		round: 2,
		reworkCount: 1,
		contributors: ["aqing"],
		worktreeId: "wf-3a9c",
		hasTopology: true,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_600_000,
		nodes: [
			wfNode("scan-a", { state: "done", label: "xiaozhou", readOnly: true, isEntry: true }),
			wfNode("scan-b", { state: "done", label: "xiaolin", readOnly: true, isEntry: true }),
			wfNode("plan", { state: "done", label: "laoxu" }),
			wfNode("impl", { state: "running", label: "aqing", activations: 2, taskId: "t-impl" }),
			wfNode("test", { kind: "run", state: "waiting", label: "$ pnpm check", run: ["pnpm check"] }),
			wfNode("review", { state: "waiting", label: "linman", readOnly: true, isOutput: true }),
		],
		edges: [
			wfEdge("scan-a", "plan", { token: "fired", runs: 1 }),
			wfEdge("scan-b", "plan", { token: "fired", runs: 1 }),
			wfEdge("plan", "impl", { token: "fired", runs: 1 }),
			wfEdge("impl", "test"),
			wfEdge("test", "review", { when: "pass" }),
			wfEdge("review", "impl", { when: "fail", back: true, max: 3, runs: 1 }),
		],
		...patch,
	};
}
