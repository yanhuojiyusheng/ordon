/**
 * Unit tests for the unified v3 workflow graph compiler (`src/workflow/graph-model.ts`),
 * schema normalizer (`src/tools/wf-schema.ts`), and ASCII topology renderer (`src/workflow/graph-render.ts`).
 */

import { describe, expect, it } from "vitest";
import {
	assertNoForbiddenCreateWfParams,
	normalizeCreateWfRequest,
	parseWriteScopeShorthand,
} from "../../src/tools/wf-schema.ts";
import {
	compileWorkflowComponents,
	type GraphWorkflowRecord,
} from "../../src/workflow/graph-model.ts";
import { renderWorkflowGraph } from "../../src/workflow/graph-render.ts";

const READ_ONLY_TARGETS = new Set(["r1", "r2", "e1", "review-pool"]);
const compileOpts = () => ({
	now: 1_700_000_000_000,
	isReadOnlyTarget: (t: string) => READ_ONLY_TARGETS.has(t),
});

describe("v3 workflow schema & forbidden parameter guards", () => {
	it("rejects all retired legacy keys and forbidden owner fields fail-closed", () => {
		const forbiddenTop = [
			"acceptance",
			"reviewOf",
			"dependsOn",
			"followUpOf",
			"findingRef",
			"closeSource",
			"action",
			"branch",
			"nodeId",
			"owner",
			"workflowId",
			"tasks",
			"parentTaskId",
			"taskId",
			"taskIds",
		];
		for (const key of forbiddenTop) {
			expect(() => assertNoForbiddenCreateWfParams({ [key]: "x" }), key).toThrow(
				new RegExp(`Invalid create_wf parameter "${key}"`),
			);
		}
		expect(() =>
			assertNoForbiddenCreateWfParams({ nodes: { owner: { target: "w1", goal: "x" } } }),
		).toThrow(/Node id "owner" is forbidden/);
		expect(() =>
			assertNoForbiddenCreateWfParams({ nodes: { gate: { owner: true } } }),
		).toThrow(/\{ owner: true \} checkpoints are removed/);
		expect(() =>
			assertNoForbiddenCreateWfParams({ items: [{ target: "w1", goal: "x", reviewOf: "t-1" }] }),
		).toThrow(/items\[0\]\.reviewOf/);
	});

	it("normalizes boss root, single shortcut, parallel items batch, and graph requests", () => {
		const root = normalizeCreateWfRequest(
			{ target: "boss", goal: "Ship v3", options: { title: "v3" } },
			{ allowBossRoot: true },
		);
		expect(root).toEqual({ mode: "boss_root", goal: "Ship v3", title: "v3" });

		expect(() =>
			normalizeCreateWfRequest({ target: "boss", goal: "nope" }, { allowBossRoot: false }),
		).toThrow(/cannot create a boss root/);

		const single = normalizeCreateWfRequest(
			{ target: "w1", goal: "Fix parser", writeScope: ["src/a.ts#foo,bar", "test/"] },
			{ allowBossRoot: true },
		);
		expect(single.mode).toBe("graph");
		if (single.mode === "graph") {
			expect(single.isSingleShortcut).toBe(true);
			expect(Object.keys(single.nodes)).toEqual(["step"]);
		}

		const batch = normalizeCreateWfRequest(
			{ items: [{ target: "w1", goal: "A" }, { target: "r1", goal: "B" }] },
			{ allowBossRoot: true },
		);
		expect(batch.mode).toBe("batch");
		if (batch.mode === "batch") expect(batch.items).toHaveLength(2);

		expect(parseWriteScopeShorthand(["src/dir/", "src/a.ts#fnA,fnB", "file:.gitignore", "dir:.github"])).toEqual([
			{ dir: "src/dir" },
			{ path: "src/a.ts", symbols: ["fnA", "fnB"] },
			{ file: ".gitignore" },
			{ dir: ".github" },
		]);
	});
});

describe("v3 edge parser & connected component compiler", () => {
	it("forbids 'owner' in arrow strings, edge objects, and explicit output", () => {
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { fix: { target: "w1", goal: "x" } }, edges: ["owner -> fix"] },
				compileOpts(),
			),
		).toThrow(/"owner" is forbidden/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { fix: { target: "w1", goal: "x" } }, edges: ["fix -> owner"] },
				compileOpts(),
			),
		).toThrow(/"owner" is forbidden/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { fix: { target: "w1", goal: "x" } }, edges: [{ from: "fix", to: "owner" }] },
				compileOpts(),
			),
		).toThrow(/"owner" is forbidden/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { fix: { target: "w1", goal: "x" } }, output: ["owner"] },
				compileOpts(),
			),
		).toThrow(/"owner" cannot appear in output/);
	});

	it("rejects prototype-polluting node ids and edge endpoints with clear validation errors", () => {
		for (const reservedId of ["__proto__", "constructor", "prototype"]) {
			let error: unknown;
			try {
				compileWorkflowComponents({ nodes: { [reservedId]: { run: ["echo ok"] } } }, compileOpts());
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			const message = (error as Error).message;
			expect(message).toMatch(new RegExp(`Invalid node id "${reservedId}"`));
			expect(message).toMatch(/reserved/);
			expect(message).not.toMatch(/Duplicate node id|TypeError/);
		}

		for (const edges of ["a -> __proto__", { from: "a", to: "__proto__" }, "a -> constructor", "prototype -> a"] as const) {
			let error: unknown;
			try {
				compileWorkflowComponents({ nodes: { a: { run: ["echo ok"] } }, edges: [edges] }, compileOpts());
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			const message = (error as Error).message;
			expect(message).toMatch(/Invalid node id/);
			expect(message).toMatch(/reserved/);
			expect(message).not.toMatch(/Duplicate node id|TypeError/);
		}

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { run: ["echo ok"] } }, output: ["__proto__"] },
				compileOpts(),
			),
		).toThrow(/Invalid node id "__proto__".*reserved/);
	});

	it("splits disjoint connected components into independent pipelines in declaration order", () => {
		const comps = compileWorkflowComponents(
			{
				nodes: {
					a1: { target: "w1", goal: "Work A" },
					a2: { target: "r1", goal: "Review A" },
					b1: { target: "w2", goal: "Work B" },
					b2: { run: ["echo ok"] },
				},
				edges: ["a1 -> a2", "b1 -> b2"],
			},
			compileOpts(),
		);
		expect(comps).toHaveLength(2);
		expect(comps[0]?.nodeOrder).toEqual(["a1", "a2"]);
		expect(comps[0]?.entryNodes).toEqual(["a1"]);
		expect(comps[0]?.outputNodes).toEqual(["a2"]);
		expect(comps[1]?.nodeOrder).toEqual(["b1", "b2"]);
		expect(comps[1]?.entryNodes).toEqual(["b1"]);
		expect(comps[1]?.outputNodes).toEqual(["b2"]);
	});

	it("compiles the canonical audit -> fix -> check -> audit nested loop with exact cycle bounds and output inference", () => {
		const comps = compileWorkflowComponents(
			{
				nodes: {
					audit: { target: "r1", goal: "Audit codebase" },
					fix: { target: "w1", goal: "Fix issues" },
					check: { run: ["echo test"] },
				},
				edges: [
					"audit -> fix (fail, max=2)",
					"fix -> check",
					"check -> fix (fail, max=2)",
					"check -> audit (pass)",
				],
			},
			compileOpts(),
		);
		expect(comps).toHaveLength(1);
		const comp = comps[0]!;
		expect(comp.entryNodes).toEqual(["audit"]);
		expect(comp.outputNodes).toEqual(["audit"]);
		expect(comp.edges.find((e) => e.from === "audit" && e.to === "fix")?.max).toBe(2);
		expect(comp.edges.find((e) => e.from === "check" && e.to === "fix")?.max).toBe(2);
		expect(comp.edges.find((e) => e.from === "check" && e.to === "audit")?.back).toBe(true);
	});

	it("enforces exact arbitrary-edge cycle bounds: rejects unbounded cycles, missing inner bounds, and non-cycle max", () => {
		// Unbounded simple cycle
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						audit: { target: "r1", goal: "Audit" },
						fix: { target: "w1", goal: "Fix" },
					},
					edges: ["audit -> fix (fail)", "fix -> audit"],
				},
				compileOpts(),
			),
		).toThrow(/Unbounded cycle/);

		// Outer cycle has max=2, but inner cycle check -> fix has NO max -> must reject!
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						audit: { target: "r1", goal: "Audit" },
						fix: { target: "w1", goal: "Fix" },
						check: { run: ["echo ok"] },
					},
					edges: [
						"audit -> fix (fail, max=2)",
						"fix -> check",
						"check -> fix (fail)",
						"check -> audit (pass)",
					],
				},
				compileOpts(),
			),
		).toThrow(/Unbounded cycle/);

		// max=2 on a non-cycle forward edge -> must reject!
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						fix: { target: "w1", goal: "Fix" },
						review: { target: "r1", goal: "Review" },
					},
					edges: ["fix -> review (max=2)"],
				},
				compileOpts(),
			),
		).toThrow(/not part of any cycle/);
	});

	it("enforces static serial-write discipline inside one component while allowing sequential & mutually exclusive writes", () => {
		// Concurrent parallel writes inside one component -> refused!
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						audit: { target: "r1", goal: "Audit" },
						fixA: { target: "w1", goal: "Fix A" },
						fixB: { target: "w2", goal: "Fix B" },
					},
					edges: ["audit -> fixA (fail)", "audit -> fixB (fail)"],
				},
				compileOpts(),
			),
		).toThrow(/Concurrent write nodes "fixA" and "fixB"/);

		// Two independent write entry nodes feeding one shared check -> refused!
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						wA: { target: "w1", goal: "Write A" },
						wB: { target: "w2", goal: "Write B" },
						check: { run: ["echo ok"] },
					},
					edges: ["wA -> check", "wB -> check"],
				},
				compileOpts(),
			),
		).toThrow(/Concurrent write nodes "wA" and "wB"/);

		// Sequential writes -> allowed!
		const seq = compileWorkflowComponents(
			{
				nodes: {
					writeA: { target: "w1", goal: "Write A", writeScope: ["a.ts"] },
					writeB: { target: "w2", goal: "Write B", writeScope: ["b.ts"] },
				},
				edges: ["writeA -> writeB"],
			},
			compileOpts(),
		);
		expect(seq).toHaveLength(1);
		expect(seq[0]?.nodeOrder).toEqual(["writeA", "writeB"]);

		// Mutually exclusive writes guarded by pass vs fail of the same verdict node -> allowed!
		const excl = compileWorkflowComponents(
			{
				nodes: {
					probe: { target: "r1", goal: "Probe" },
					fixPass: { target: "w1", goal: "On pass" },
					fixFail: { target: "w2", goal: "On fail" },
				},
				edges: ["probe -> fixPass (pass)", "probe -> fixFail (fail)"],
			},
			compileOpts(),
		);
		expect(excl).toHaveLength(1);
	});

	it("rejects a loop re-entry that can reactivate a write while a downstream write outside the loop body is still running", () => {
		// u -> r and u -> v fire concurrently; when r fails, re-enterLoop(r -> u) reactivates u
		// while v (outside loopBody(u, r)) is not cancelled/reset.
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						u: { target: "w1", goal: "edit a" },
						v: { target: "w2", goal: "edit b" },
						r: { run: ["exit 1"] },
					},
					edges: ["u -> r", "u -> v", "r -> u (fail, max=3)"],
				},
				compileOpts(),
			),
		).toThrow(/Concurrent write nodes "u" and "v"/);

		// Legal serial loop: v only runs on r pass, while r fail re-enters u.
		const legal = compileWorkflowComponents(
			{
				nodes: {
					u: { target: "w1", goal: "edit a" },
					r: { run: ["test -f ok"] },
					v: { target: "w2", goal: "edit b" },
				},
				edges: ["u -> r", "r -> u (fail, max=3)", "r -> v (pass)"],
			},
			compileOpts(),
		);
		expect(legal).toHaveLength(1);
	});

	it("treats pass edges from non-verdict nodes as handled normal exits in output inference, validation, and rendering", () => {
		const comps = compileWorkflowComponents(
			{
				nodes: {
					w: { target: "w1", goal: "Write" },
					x: { target: "r1", goal: "Review" },
				},
				edges: ["w -> x (pass)"],
			},
			compileOpts(),
		);
		expect(comps).toHaveLength(1);
		const comp = comps[0]!;
		expect(comp.outputNodes).toEqual(["x"]);

		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						w: { target: "w1", goal: "Write" },
						x: { target: "r1", goal: "Review" },
					},
					edges: ["w -> x (pass)"],
					output: ["w"],
				},
				compileOpts(),
			),
		).toThrow(/already forwards its normal outcome to "x"/);

		const rendered = renderWorkflowGraph({
			version: 3,
			id: "wf-pass-exit",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: comp.entryNodes,
			outputNodes: ["w"],
			status: "running",
			nodes: comp.nodes,
			nodeOrder: comp.nodeOrder,
			edges: comp.edges,
			edgeStates: Object.fromEntries(comp.edges.map((e) => [e.id, { token: "none" as const, runs: 0 }])),
			edgeSeq: comp.edgeSeq,
			activitySeq: 1,
			createdAt: 1,
			roundStartedAt: 2,
			updatedAt: 3,
		});
		expect(rendered).not.toContain("──→ return");
	});

	it("rejects git push in run nodes, readOnly+writeScope conflicts, and invalid explicit output", () => {
		expect(() =>
			compileWorkflowComponents({ nodes: { push: { run: ["git push origin master"] } } }, compileOpts()),
		).toThrow(/git push/);

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { rev: { target: "r1", goal: "Review", writeScope: ["a.ts"] } } },
				compileOpts(),
			),
		).toThrow(/read-only.*cannot declare writeScope/);

		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						a: { target: "w1", goal: "A" },
						b: { target: "r1", goal: "B" },
					},
					edges: ["a -> b"],
					output: ["a"],
				},
				compileOpts(),
			),
		).toThrow(/already forwards its normal outcome/);
	});

	it("renders compact single-node shortcuts and full multi-step topology with round, worktree, writers, and edge counters", () => {
		const [comp] = compileWorkflowComponents(
			{
				nodes: {
					audit: { target: "r1", goal: "Audit" },
					fix: { target: "w1", goal: "Fix" },
				},
				edges: ["audit -> fix (fail, max=2)", "fix -> audit"],
			},
			compileOpts(),
		);
		const wf: GraphWorkflowRecord = {
			version: 3,
			id: "wf-demo1",
			name: "Bug Hunt",
			owner: "boss",
			ownerDepartment: "",
			round: 2,
			reworkCount: 1,
			contributors: ["w1"],
			worktreeId: "wf-demo1",
			entryNodes: comp!.entryNodes,
			outputNodes: comp!.outputNodes,
			status: "awaiting_settlement",
			nodes: comp!.nodes,
			nodeOrder: comp!.nodeOrder,
			edges: comp!.edges,
			edgeStates: Object.fromEntries(comp!.edges.map((e) => [e.id, { token: "none" as const, runs: e.max ? 1 : 0 }])),
			edgeSeq: comp!.edgeSeq,
			activitySeq: 4,
			createdAt: 1,
			roundStartedAt: 2,
			updatedAt: 3,
		};
		const rendered = renderWorkflowGraph(wf);
		expect(rendered).toContain("wf-demo1 · Bug Hunt");
		expect(rendered).toContain("round #2 (1 rework)");
		expect(rendered).toContain("wt:wf-demo1");
		expect(rendered).toContain("writers: w1");
		expect(rendered).toContain("1/2");
		expect(rendered).toContain("exit");

		const [singleComp] = compileWorkflowComponents(
			{ nodes: { step: { target: "w1", goal: "One shot" } } },
			compileOpts(),
		);
		const singleWf: GraphWorkflowRecord = {
			...wf,
			id: "wf-single1",
			name: undefined,
			round: 1,
			reworkCount: 0,
			nodes: singleComp!.nodes,
			nodeOrder: singleComp!.nodeOrder,
			edges: [],
			edgeStates: {},
			entryNodes: ["step"],
			outputNodes: ["step"],
			isSingleShortcut: true,
		};
		const compact = renderWorkflowGraph(singleWf, { compactSingle: true });
		expect(compact.split("\n")).toHaveLength(1);
		expect(compact).toContain("wf-single1");
	});
});
