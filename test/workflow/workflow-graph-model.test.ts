import { expect, it } from "vitest";
import {
	classifyBackEdges,
	compileWorkflowGraph,
	edgeMatchesOutcome,
	type GraphWorkflowRecord,
	levenshtein,
	loopBody,
	parseGraphEdge,
} from "../../src/workflow/graph-model.ts";
import { renderWorkflowGraph, topologicalNodeOrder } from "../../src/workflow/graph-render.ts";

const now = 1_000;
const readOnly = (t: string) => t === "r1" || t === "reviewers";

function asRecord(compiled: ReturnType<typeof compileWorkflowGraph>): GraphWorkflowRecord {
	return {
		version: 2,
		id: "wf-test",
		owner: "boss",
		ownerDepartment: "",
		status: "active",
		nodes: compiled.nodes,
		nodeOrder: compiled.nodeOrder,
		edges: compiled.edges,
		edgeStates: Object.fromEntries(compiled.edges.map((e) => [e.id, { token: "none" as const, runs: 0 }])),
		edgeSeq: compiled.edgeSeq,
		activitySeq: 0,
		createdAt: now,
		updatedAt: now,
	};
}

it("parses chained arrows, source refs, and final-hop annotations", () => {
	expect(parseGraphEdge("fix -> check -> verify")).toEqual([
		{ from: "fix", to: "check" },
		{ from: "check", to: "verify" },
	]);
	expect(parseGraphEdge("audit#F1 -> fix (fail)")).toEqual([{ from: "audit", to: "fix", ref: "F1", when: "fail" }]);
	expect(parseGraphEdge("fix -> check -> fix (fail, max=2, pipe=full)")).toEqual([
		{ from: "fix", to: "check" },
		{ from: "check", to: "fix", when: "fail", max: 2, pipe: "full" },
	]);
	expect(parseGraphEdge("a → b")).toEqual([{ from: "a", to: "b" }]);
	expect(parseGraphEdge({ from: "land", to: "audit", when: "continue", max: 3 })).toEqual([
		{ from: "land", to: "audit", when: "continue", max: 3 },
	]);
	expect(() => parseGraphEdge("a")).toThrow(/at least two endpoints/);
	expect(() => parseGraphEdge("a -> b (max=9)")).toThrow(/max must be an integer 1\.\.5/);
	expect(() => parseGraphEdge("a -> b (pass, fail)")).toThrow(/two branch labels/);
	expect(() => parseGraphEdge("a -> b (bogus=1)")).toThrow(/unknown annotation/);
	expect(() => parseGraphEdge("a -> b#x")).toThrow(/only allowed on a source/);
});

it("infers implicit owner boundary edges so a node map alone is a parallel fan-out", () => {
	const compiled = compileWorkflowGraph(
		{ nodes: { a: { target: "w1", goal: "A" }, b: { target: "w2", goal: "B" } } },
		{ now },
	);
	const shape = compiled.edges.map((e) => `${e.from}->${e.to}${e.implicit ? "*" : ""}`);
	expect(shape).toEqual(["owner->a*", "owner->b*", "a->owner*", "b->owner*"]);
});

it("defaults edge branches by source kind and infers read-only agents", () => {
	const compiled = compileWorkflowGraph(
		{
			nodes: {
				audit: { target: "r1", goal: "Audit" },
				fix: { target: "w1", goal: "Fix", writeScope: ["src/"] },
				check: { run: ["pnpm check"] },
			},
			edges: ["audit -> fix (fail)", "fix -> check"],
		},
		{ now, isReadOnlyTarget: readOnly },
	);
	expect(compiled.nodes.audit?.readOnly).toBe(true);
	expect(compiled.nodes.fix?.readOnly).toBeUndefined();
	expect(compiled.nodes.fix?.writeScope).toEqual([{ dir: "src" }]);
	const byPair = Object.fromEntries(compiled.edges.map((e) => [`${e.from}->${e.to}`, e.when]));
	expect(byPair["audit->fix"]).toBe("fail");
	expect(byPair["fix->check"]).toBe("always");
	// check has no outgoing edge -> implicit return to owner
	expect(byPair["check->owner"]).toBe("always");
});

it("rejects typos with suggestions, mixed node kinds, and read-only write scopes", () => {
	expect(() =>
		compileWorkflowGraph({ nodes: { audit: { target: "r1", goal: "x" } }, edges: ["owner -> adit"] }, { now }),
	).toThrow(/unknown target "adit"\. Did you mean "audit"\?/);
	expect(() => compileWorkflowGraph({ nodes: { owner: { target: "w1", goal: "x" } } }, { now })).toThrow(/reserved/);
	expect(() => compileWorkflowGraph({ nodes: { a: { target: "w1", run: ["ls"], goal: "x" } } }, { now })).toThrow(
		/mixes node kinds/,
	);
	expect(() => compileWorkflowGraph({ nodes: { a: {} } }, { now })).toThrow(/exactly one of/);
	expect(() => compileWorkflowGraph({ nodes: { a: { target: "w1" } } }, { now })).toThrow(/requires goal/);
	expect(() =>
		compileWorkflowGraph({ nodes: { a: { target: "r1", goal: "x", writeScope: ["src/"] } } }, { now, isReadOnlyTarget: readOnly }),
	).toThrow(/read-only/);
	expect(() => compileWorkflowGraph({ nodes: { g: { run: ["git push origin master"] } } }, { now })).toThrow(/git push/);
	expect(() => compileWorkflowGraph({ nodes: { cp: { owner: true, target: "w1" } } }, { now })).toThrow(/mixes node kinds/);
	expect(() =>
		compileWorkflowGraph({ nodes: { a: { target: "w1", goal: "x" }, b: { target: "w1", goal: "y" } }, edges: ["a -> b (continue)"] }, { now }),
	).toThrow(/custom branch labels only leave/);
});

it("fails closed on unbounded loops, misplaced max, islands, and dead-ends", () => {
	// Unbounded loop
	expect(() =>
		compileWorkflowGraph(
			{ nodes: { fix: { target: "w1", goal: "f" }, check: { run: ["true"] } }, edges: ["fix -> check", "check -> fix (fail)"] },
			{ now },
		),
	).toThrow(/Unbounded loop "check -> fix"/);
	// max on a forward edge
	expect(() =>
		compileWorkflowGraph(
			{ nodes: { a: { target: "w1", goal: "a" }, b: { target: "w1", goal: "b" } }, edges: ["a -> b (max=2)"] },
			{ now },
		),
	).toThrow(/does not close a loop/);
	// A loop with no entry edge is entered from owner at its first declared node (never an island).
	const looped = compileWorkflowGraph(
		{
			nodes: { s: { target: "w1", goal: "s" }, a: { target: "w1", goal: "a" }, b: { run: ["true"] } },
			edges: ["a -> b", "b -> a (fail, max=2)", "s -> owner"],
		},
		{ now },
	);
	expect(looped.edges.some((e) => e.from === "owner" && e.to === "a" && e.implicit)).toBe(true);
	expect(looped.edges.find((e) => e.from === "b" && e.to === "a")?.back).toBe(true);
	// Dead-end: write agents in a closed loop never return to owner
	expect(() =>
		compileWorkflowGraph(
			{ nodes: { a: { target: "w1", goal: "a" }, b: { target: "w1", goal: "b" } }, edges: ["owner -> a", "a -> b", "b -> a (max=2)"] },
			{ now },
		),
	).toThrow(/Dead-end node\(s\)/);
});

it("accepts bounded micro loops and checkpoint-gated macro loops", () => {
	const compiled = compileWorkflowGraph(
		{
			nodes: {
				audit: { target: "reviewers", goal: "Audit module" },
				fix: { target: "w1", goal: "Fix findings" },
				check: { run: ["pnpm check"] },
				verify: { target: "r1", goal: "Verify the fix" },
				land: { owner: true, goal: "Merge and decide" },
			},
			edges: [
				"audit -> fix (fail)",
				"fix -> check -> verify -> land",
				"check -> fix (fail, max=2)",
				"verify -> fix (fail, max=2)",
				"land -> audit (continue)",
				"land -> owner (done)",
			],
		},
		{ now, isReadOnlyTarget: readOnly },
	);
	const back = compiled.edges.filter((e) => e.back).map((e) => `${e.from}->${e.to}`);
	expect(back.sort()).toEqual(["check->fix", "land->audit", "verify->fix"]);
	const wf = asRecord(compiled);
	expect([...loopBody(wf, "fix", "verify")].sort()).toEqual(["check", "fix", "verify"]);
	expect(topologicalNodeOrder(wf)).toEqual(["audit", "fix", "check", "verify", "land"]);

	const text = renderWorkflowGraph(wf, { legend: true });
	expect(text).toContain("owner → audit");
	expect(text).toContain("─fail→ fix");
	expect(text).toContain("─fail↺ fix 0/2");
	expect(text).toContain("─continue↺ audit");
	expect(text).toContain("─done→ owner");
	expect(text).toContain("⏸");
	// audit only handles fail, so the renderer surfaces the safe default return
	expect(text).toContain("─pass→ owner (default)");
});

it("merges an add batch, re-infers implicit edges, and refuses edges into activated nodes", () => {
	const first = compileWorkflowGraph({ nodes: { scan: { target: "r1", goal: "Scan" } } }, { now, isReadOnlyTarget: readOnly });
	const wf = asRecord(first);
	wf.nodes.scan!.state = "passed";
	const merged = compileWorkflowGraph(
		{ nodes: { patch: { target: "w1", goal: "Patch" } }, edges: ["scan -> patch"] },
		{ now, existing: wf, isReadOnlyTarget: readOnly },
	);
	const shape = merged.edges.map((e) => `${e.from}->${e.to}`);
	expect(shape).toContain("scan->patch");
	expect(shape).not.toContain("scan->owner");
	expect(shape).toContain("patch->owner");
	// owner -> scan keeps its original id/state
	expect(merged.edges.find((e) => e.from === "owner" && e.to === "scan")?.id).toBe(first.edges[0]?.id);
	expect(merged.addedNodes).toEqual(["patch"]);

	expect(() =>
		compileWorkflowGraph(
			{ nodes: { extra: { target: "w1", goal: "x" } }, edges: ["extra -> scan"] },
			{ now, existing: wf, isReadOnlyTarget: readOnly },
		),
	).toThrow(/already been activated/);
});

it("supports external task roots and outcome matching helpers", () => {
	const compiled = compileWorkflowGraph(
		{ nodes: { fix: { target: "w1", goal: "Fix it" } }, edges: ["t-123 -> fix"] },
		{ now, resolveExternalTask: (id) => (id === "t-123" ? { readOnly: true } : undefined) },
	);
	expect(compiled.externalRefs).toEqual(["t-123"]);
	expect(compiled.edges.some((e) => e.from === "owner")).toBe(false);

	expect(edgeMatchesOutcome({ when: "pass" }, { kind: "run", verdict: "pass" })).toBe(true);
	expect(edgeMatchesOutcome({ when: "fail" }, { kind: "run", verdict: "pass" })).toBe(false);
	expect(edgeMatchesOutcome({ when: "always" }, { kind: "owner", branch: "continue" })).toBe(true);
	expect(edgeMatchesOutcome({ when: "continue" }, { kind: "owner", branch: "continue" })).toBe(true);
	expect(edgeMatchesOutcome({ when: "always" }, { kind: "owner", branch: "end" })).toBe(false);
	expect(levenshtein("adit", "audit")).toBe(1);
	expect(classifyBackEdges(["a"], [{ from: "a", to: "a" }], ["a"])).toEqual([true]);
});
