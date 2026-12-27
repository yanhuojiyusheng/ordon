import { describe, expect, it } from "vitest";
import { compileWorkflowGraph } from "../../src/workflow/graph-compiler.ts";
import type { GraphNodeInput, GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { loopBlockedEdgesOfNode, resolveExtendCyclesPlan } from "../../src/workflow/graph/update-wf-helpers.ts";

function makeWf(count: number, grouped = false): GraphWorkflowRecord {
	const ids = Array.from({ length: count }, (_, i) => `s${i + 1}`);
	const nodes: Record<string, GraphNodeInput> = { r: { run: ["true"] } };
	for (const id of ids) nodes[id] = { target: id, goal: `Review ${id}`, readOnly: true };
	const comp = compileWorkflowGraph(
		{
			nodes,
			edges: grouped
				? [`r -> {${ids.join(", ")}} (pass)`, `{${ids.join(", ")}} -> r (fail, max=1)`]
				: [`r -> {${ids.join(", ")}} (pass)`, ...ids.map((id) => `${id} -> r (fail, max=1)`)],
			output: ids,
		},
		{ now: 1, isReadOnlyTarget: () => true },
	);
	const now = 1_700_000_000_000;
	const edgeStates: GraphWorkflowRecord["edgeStates"] = {};
	for (const e of comp.edges) edgeStates[e.id] = { token: "none", runs: 0 };
	return {
		version: 3,
		id: "wf-ceiling-unlock",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: comp.entryNodes,
		outputNodes: comp.outputNodes,
		status: "blocked",
		nodes: comp.nodes,
		nodeOrder: comp.nodeOrder,
		edges: comp.edges,
		edgeStates,
		edgeSeq: comp.edgeSeq,
		activitySeq: 1,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
}

function blockNodes(wf: GraphWorkflowRecord, ids: string[], reason = "loop limit reached"): Map<string, ReturnType<typeof loopBlockedEdgesOfNode>> {
	const byNode = new Map<string, ReturnType<typeof loopBlockedEdgesOfNode>>();
	for (const id of ids) {
		const node = wf.nodes[id]!;
		node.state = "blocked";
		node.blockReason = reason;
		const edges = wf.edges.filter((e) => e.from === id && e.max !== undefined);
		node.blockedLoopEdges = edges.map((e) => e.id);
		byNode.set(id, loopBlockedEdgesOfNode(wf, node));
	}
	return byNode;
}

describe("blocked round-ceiling unlock", () => {
	it("refuses an unlock whose required retries plus spent runs exceed MAX_TOTAL_LOOP_RUNS", () => {
		const wf = makeWf(2);
		for (const id of ["s1", "s2"]) {
			const e = wf.edges.find((edge) => edge.from === id && edge.to === "r")!;
			wf.edgeStates[e.id]!.runs = 1;
		}
		wf.retiredLoopRuns = 17; // 17 + 1 + 1 = 19 spent; 2 required retries project to 21 > 20.
		const blocked = blockNodes(wf, ["s1", "s2"]);
		const res = resolveExtendCyclesPlan(wf, { "s1 -> r": 1, "s2 -> r": 1 }, blocked);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.status).toBe("blocked");
			expect(res.message).toContain("21");
			expect(res.message).toContain("20");
		}
		// Refusal must not touch edge budgets.
		for (const id of ["s1", "s2"]) {
			const e = wf.edges.find((edge) => edge.from === id && edge.to === "r")!;
			expect(wf.edgeStates[e.id]!.extraMax).toBeUndefined();
		}
	});

	it("allows an unlock when the required retries still fit the remaining round budget", () => {
		const wf = makeWf(2);
		for (const id of ["s1", "s2"]) {
			const e = wf.edges.find((edge) => edge.from === id && edge.to === "r")!;
			wf.edgeStates[e.id]!.runs = 1;
		}
		wf.retiredLoopRuns = 16; // 16 + 1 + 1 = 18 spent; 2 required retries project to 20 <= 20.
		const blocked = blockNodes(wf, ["s1", "s2"]);
		const res = resolveExtendCyclesPlan(wf, { "s1 -> r": 1, "s2 -> r": 1 }, blocked);
		expect(res.ok, res.ok ? "" : res.message).toBe(true);
		if (res.ok) expect(res.plan).toHaveLength(2);
	});

	it("counts shared loopGroup blocking edges once when projecting required retries", () => {
		const wf = makeWf(2, true);
		wf.loopGroupStates = { g1: { runs: 1 } };
		wf.retiredLoopRuns = 18; // 18 + 1 group run = 19 spent; the shared group needs only 1 retry unit -> 20 <= 20.
		const blocked = blockNodes(wf, ["s1", "s2"]);
		const res = resolveExtendCyclesPlan(wf, { "group:g1": 1 }, blocked);
		expect(res.ok, res.ok ? "" : res.message).toBe(true);
		if (res.ok) expect(res.plan).toHaveLength(1);
	});

	it("still refuses a shared loopGroup unlock when even its single deduped retry unit exceeds the ceiling", () => {
		const wf = makeWf(2, true);
		wf.loopGroupStates = { g1: { runs: 1 } };
		wf.retiredLoopRuns = 19; // 19 + 1 group run = 20 spent; 1 required retry unit -> 21 > 20.
		const blocked = blockNodes(wf, ["s1", "s2"]);
		const res = resolveExtendCyclesPlan(wf, { "group:g1": 1 }, blocked);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.status).toBe("blocked");
			expect(res.message).toContain("21");
			expect(res.message).toContain("20");
		}
	});
});
