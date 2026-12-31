/**
 * Unit tests for the unified v3 workflow graph compiler (`src/workflow/graph-model.ts`),
 * schema normalizer (`src/tools/wf-schema.ts`), and ASCII topology renderer (`src/workflow/graph-render.ts`).
 */

import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	applyPresetToNode,
	assertNoForbiddenCreateWfParams,
	bossCreateWfParametersSchema,
	memberCreateWfParametersSchema,
	normalizeCreateWfRequest,
	parseWriteScopeShorthand,
	prepareCreateWfArguments,
} from "../../src/tools/wf-schema.ts";
import {
	compileWorkflowComponents,
	nodeRequiresExplicitVerdict,
	type GraphNodeInput,
	type GraphWorkflowRecord,
} from "../../src/workflow/graph-model.ts";
import { renderWorkflowGraph, renderWorkflowSummaryLine } from "../../src/workflow/graph-render.ts";

const READ_ONLY_TARGETS = new Set(["r1", "r2", "e1", "review-pool"]);
const compileOpts = () => ({
	now: 1_700_000_000_000,
	isReadOnlyTarget: (t: string) => READ_ONLY_TARGETS.has(t),
});

/** All declaration orders of `ids` (deterministic, used to pin declaration-order-independent entry rules). */
function permutations(ids: readonly string[]): string[][] {
	if (ids.length <= 1) return [[...ids]];
	const out: string[][] = [];
	ids.forEach((id, index) => {
		for (const rest of permutations([...ids.slice(0, index), ...ids.slice(index + 1)])) {
			out.push([id, ...rest]);
		}
	});
	return out;
}

describe("v3.1 workflow schema & forbidden parameter guards", () => {
	it("rejects all retired legacy keys (including items & options) and forbidden owner/boss fields fail-closed", () => {
		const forbiddenTop = [
			"items",
			"options",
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
		expect(() => assertNoForbiddenCreateWfParams({ items: [{ target: "w1", goal: "x" }] })).toThrow(/nodes/);
		expect(() => assertNoForbiddenCreateWfParams({ options: { title: "x" } })).toThrow(/removed/);
		expect(() =>
			assertNoForbiddenCreateWfParams({ nodes: { owner: { target: "w1", goal: "x" } } }),
		).toThrow(/Node id "owner" is forbidden/);
		expect(() =>
			assertNoForbiddenCreateWfParams({ nodes: { gate: { owner: true } } }),
		).toThrow(/\{ owner: true \} checkpoints are removed/);
		expect(() =>
			assertNoForbiddenCreateWfParams({ nodes: { a: { target: "w1", goal: "x", options: { title: "x" } } } }),
		).toThrow(/nodes\.a\.options/);
	});

	it("normalizes boss root (with title/name fallback), flat single shortcut, and graph requests, and enforces strict mutual exclusion", () => {
		const root = normalizeCreateWfRequest(
			{ target: "boss", goal: "Ship v3.1", title: "v3.1", context: "flat params" },
			{ allowBossRoot: true },
		);
		expect(root).toEqual({ mode: "boss_root", goal: "Ship v3.1", title: "v3.1", context: "flat params" });

		// Top-level `name` falls back to boss root title when `title` is omitted.
		const rootWithName = normalizeCreateWfRequest(
			{ target: "boss", goal: "Ship v3.1", name: "Contract v3.1" },
			{ allowBossRoot: true },
		);
		expect(rootWithName).toEqual({ mode: "boss_root", goal: "Ship v3.1", title: "Contract v3.1" });

		expect(() =>
			normalizeCreateWfRequest({ target: "boss", goal: "nope" }, { allowBossRoot: false }),
		).toThrow(/cannot create a boss root/);

		// Boss root rejects worker-only fields and parentWfId.
		expect(() =>
			normalizeCreateWfRequest({ target: "boss", goal: "x", parentWfId: "wf-1" }, { allowBossRoot: true }),
		).toThrow(/only accepts goal, title \(or name\), files, and context/);
		expect(() =>
			normalizeCreateWfRequest({ target: "boss", goal: "x", contextMode: "fresh" }, { allowBossRoot: true }),
		).toThrow(/only accepts goal, title \(or name\), files, and context/);

		// Flat single-node shortcut
		const single = normalizeCreateWfRequest(
			{
				target: "w1",
				goal: "Fix parser",
				title: "Parser",
				context: "repro in parser.test.ts",
				writeScope: ["src/a.ts#foo,bar", "test/"],
				contextMode: "fresh",
			},
			{ allowBossRoot: true },
		);
		expect(single.mode).toBe("graph");
		if (single.mode === "graph") {
			expect(single.isSingleShortcut).toBe(true);
			expect(single.name).toBe("Parser");
			expect(Object.keys(single.nodes)).toEqual(["step"]);
			expect(single.nodes.step?.context).toBe("repro in parser.test.ts");
			expect(single.nodes.step?.contextMode).toBe("fresh");
		}

		// Graph workspace with disconnected nodes
		const graph = normalizeCreateWfRequest(
			{ nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } } },
			{ allowBossRoot: true },
		);
		expect(graph.mode).toBe("graph");
		if (graph.mode === "graph") expect(Object.keys(graph.nodes)).toEqual(["a", "b"]);

		// Unified top-level `title`, `goal`, and `context` work naturally in graph mode:
		// - `goal` is prepended with the overall-reference header to ALL agent nodes (including independent clean-room nodes);
		// - `context` is prepended ONLY to non-independent agent nodes;
		// - `{ run }` and `{ join }` nodes remain untouched.
		const sharedGraph = normalizeCreateWfRequest(
			{
				title: "Cost fixes",
				goal: "Fix cost accounting defects D1 and D2 with regression tests.",
				context: "Run targeted vitest only; do not edit CHANGELOG.md.",
				presets: {
					base: { instructions: "Verify edge cases carefully." },
				},
				nodes: {
					work: { target: "w1", goal: "Fix D1+D2 in src/workflow/metrics.ts", use: "base", context: "Own note" },
					check: { run: ["pnpm vitest run test/a.test.ts"], title: "Unit gate" },
					blind: { target: "e1", independent: true },
					done: { join: "all", title: "All checks" },
				},
				edges: ["work -> check -> blind -> done"],
			},
			{ allowBossRoot: true },
		);
		expect(sharedGraph.mode).toBe("graph");
		if (sharedGraph.mode === "graph") {
			expect(sharedGraph.name).toBe("Cost fixes");
			expect(sharedGraph.nodes.work?.goal).toBe("Fix D1+D2 in src/workflow/metrics.ts");
			expect(sharedGraph.nodes.work?.context).toContain("[WORKFLOW GOAL — overall objective for reference; complete only your assigned step goal]");
			expect(sharedGraph.nodes.work?.context).toContain("Fix cost accounting defects D1 and D2");
			expect(sharedGraph.nodes.work?.context).toContain("Run targeted vitest only");
			expect(sharedGraph.nodes.work?.context).toContain("[SHARED REQUIREMENTS]\nVerify edge cases carefully.");
			expect(sharedGraph.nodes.work?.context).toContain("Own note");
			// Order: [WORKFLOW GOAL] -> top context -> preset instructions -> own context.
			const workCtx = sharedGraph.nodes.work?.context ?? "";
			expect(workCtx.indexOf("[WORKFLOW GOAL")).toBeLessThan(workCtx.indexOf("Run targeted vitest only"));
			expect(workCtx.indexOf("Run targeted vitest only")).toBeLessThan(workCtx.indexOf("[SHARED REQUIREMENTS]"));
			expect(workCtx.indexOf("[SHARED REQUIREMENTS]")).toBeLessThan(workCtx.indexOf("Own note"));
			// Independent clean-room node sees overall workflow goal reference, NEVER shared implementation context.
			expect(sharedGraph.nodes.blind?.context).toContain("[WORKFLOW GOAL");
			expect(sharedGraph.nodes.blind?.context).toContain("Fix cost accounting defects D1 and D2");
			expect(sharedGraph.nodes.blind?.context).not.toContain("Run targeted vitest only");
			// Run and join nodes stay untouched and compile cleanly.
			expect(sharedGraph.nodes.check?.context).toBeUndefined();
			expect(sharedGraph.nodes.done?.context).toBeUndefined();
			const compiled = compileWorkflowComponents({ nodes: sharedGraph.nodes, edges: sharedGraph.edges }, compileOpts());
			expect(compiled).toHaveLength(1);
			expect(compiled[0]?.nodes.check?.title).toBe("Unit gate");
		}

		// Legacy `name` stays silently compatible as top-level fallback.
		const legacyNamedGraph = normalizeCreateWfRequest(
			{ nodes: { a: { target: "w1", goal: "A" } }, name: "Legacy workflow name" },
			{ allowBossRoot: true },
		);
		expect(legacyNamedGraph.mode).toBe("graph");
		if (legacyNamedGraph.mode === "graph") expect(legacyNamedGraph.name).toBe("Legacy workflow name");

		// Single-node shortcut: top-level `title` wins over legacy `name`, matching graph mode.
		const titleBeatsLegacyName = normalizeCreateWfRequest(
			{ target: "w1", goal: "g", name: "Legacy name", title: "New title" },
			{ allowBossRoot: true },
		);
		expect(titleBeatsLegacyName.mode).toBe("graph");
		if (titleBeatsLegacyName.mode === "graph") {
			expect(titleBeatsLegacyName.name).toBe("New title");
			const legacyNameOnly = normalizeCreateWfRequest(
				{ target: "w1", goal: "g", name: "Legacy name" },
				{ allowBossRoot: true },
			);
			expect(legacyNameOnly.mode).toBe("graph");
			if (legacyNameOnly.mode === "graph") expect(legacyNameOnly.name).toBe("Legacy name");
		}

		// Mutual exclusion: nodes + single-only top-level fields must fail closed (never silently dropped).
		expect(() =>
			normalizeCreateWfRequest(
				{ nodes: { a: { target: "w1", goal: "A" } }, files: ["a.ts"], isolate: false },
				{ allowBossRoot: true },
			),
		).toThrow(/cannot combine nodes with top-level single-node field\(s\) \(files, isolate\)/);
		expect(() =>
			normalizeCreateWfRequest(
				{ target: "w1", goal: "A", edges: ["a -> b"] },
				{ allowBossRoot: true },
			),
		).toThrow(/cannot combine single target shortcut with edges or output/);

		// Targeting "boss" inside `nodes` gives a clear top-level root hint (both in normalizer and graph compiler).
		expect(() =>
			normalizeCreateWfRequest({ nodes: { root: { target: "boss", goal: "Nope" } } }, { allowBossRoot: true }),
		).toThrow(/only valid as a top-level root objective/);
		expect(() =>
			compileWorkflowComponents({ nodes: { root: { target: "boss", goal: "Nope" } } }, compileOpts()),
		).toThrow(/only valid as a top-level root objective/);

		expect(parseWriteScopeShorthand(["src/dir/", "src/a.ts#fnA,fnB", "file:.gitignore", "dir:.github"])).toEqual([
			{ dir: "src/dir" },
			{ path: "src/a.ts", symbols: ["fnA", "fnB"] },
			{ file: ".gitignore" },
			{ dir: ".github" },
		]);
	});

	it("coerces bare string run and edges inputs across prepareArguments, TypeBox schema, normalizer, and graph compiler", () => {
		const payload = {
			nodes: {
				work: { target: "w1", goal: "Implement fix", writeScope: ["src/a.ts"] },
				gate: { run: "pnpm vitest run test/a.test.ts" },
			},
			edges: "work -> gate",
		};
		const prepared = prepareCreateWfArguments(payload);
		expect(prepared.edges).toEqual(["work -> gate"]);
		expect(prepared.nodes?.gate?.run).toEqual(["pnpm vitest run test/a.test.ts"]);
		expect(Value.Check(bossCreateWfParametersSchema, prepared)).toBe(true);
		expect(Value.Check(memberCreateWfParametersSchema, prepared)).toBe(true);

		const norm = normalizeCreateWfRequest(payload, { allowBossRoot: true });
		expect(norm.mode).toBe("graph");
		if (norm.mode === "graph") {
			expect(norm.nodes.gate?.run).toEqual(["pnpm vitest run test/a.test.ts"]);
			expect(norm.edges).toEqual(["work -> gate"]);
		}

		const comps = compileWorkflowComponents(payload, compileOpts());
		expect(comps).toHaveLength(1);
		expect(comps[0]?.nodes.gate?.run).toEqual(["pnpm vitest run test/a.test.ts"]);
		expect(comps[0]?.edges.map((e) => `${e.from} -> ${e.to}`)).toEqual(["work -> gate"]);
	});

	it("returns self-healing 1-line examples on common graph authoring mistakes", () => {
		expect(() =>
			normalizeCreateWfRequest(
				{ nodes: { a: { target: "w1", goal: "A" } }, target: "w1" },
				{ allowBossRoot: true },
			),
		).toThrow(/edges: \["work -> gate"\]/);

		expect(() =>
			normalizeCreateWfRequest({ target: "w1", goal: "A", edges: ["a -> b"] }, { allowBossRoot: true }),
		).toThrow(/nodes: \{ work:/);

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { work: { target: "w1", goal: "A" }, gate: { run: ["echo ok"] } }, edges: ["work gate"] },
				compileOpts(),
			),
		).toThrow(/e\.g\. "work -> gate"/);

		expect(() =>
			compileWorkflowComponents({ nodes: { empty: {} } }, compileOpts()),
		).toThrow(/e\.g\. \{ target: "w1", goal: "\.\.\." \} or \{ run: \["\.\.\."\] \}/);

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { both: { target: "w1", goal: "A", run: ["echo ok"] } } },
				compileOpts(),
			),
		).toThrow(/split into two nodes linked by edges/);

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { gate: { run: ["echo ok"], goal: "Verify" } } },
				compileOpts(),
			),
		).toThrow(/put agent fields on a separate target node/);

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { work: { target: "w1", goal: "A" }, rev: { target: "r1", goal: "B" } }, edges: ["work -> rev (max=2)"] },
				compileOpts(),
			),
		).toThrow(/add a back-edge like "rev -> work \(fail, max=2\)"/);
	});

	it("allows optional title and harmless readOnly: true on run nodes while rejecting readOnly: false and agent-only fields", () => {
		for (const stray of [{ context: "extra facts" }, { pipe: "full" as const }, { readOnly: false }]) {
			expect(() =>
				compileWorkflowComponents({ nodes: { gate: { run: ["echo ok"], ...stray } } }, compileOpts()),
			).toThrow(/Run node "gate" only accepts run, integration, snapshotId, and title \(got (context|pipe|readOnly)\)/);
		}

		// Valid run nodes (bare string or array run + integration + optional title + harmless readOnly: true) compile cleanly.
		const [gate] = compileWorkflowComponents(
			{ nodes: { gate: { run: "pnpm test", integration: "always", title: "Unit test gate", readOnly: true } } },
			compileOpts(),
		);
		expect(gate?.nodes.gate?.kind).toBe("run");
		expect(gate?.nodes.gate?.integration).toBe("always");
		expect(gate?.nodes.gate?.title).toBe("Unit test gate");
		expect(gate?.nodes.gate?.pipe).toBe("none");

		// Agent nodes keep accepting context and pipe.
		const [agent] = compileWorkflowComponents(
			{ nodes: { work: { target: "w1", goal: "Write", context: "notes", pipe: "full" } } },
			compileOpts(),
		);
		expect(agent?.nodes.work?.context).toBe("notes");
		expect(agent?.nodes.work?.pipe).toBe("full");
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

	it("defaults external upstream edges to pass for read-only sources and always for write sources", () => {
		const resolveExternalWf = (id: string) =>
			id === "wf-review" ? { readOnly: true } : id === "wf-work" ? { readOnly: false } : undefined;
		const comps = compileWorkflowComponents(
			{
				nodes: {
					afterReview: { target: "w1", goal: "Act on review" },
					afterWork: { target: "w2", goal: "Continue work" },
				},
				edges: ["wf-review -> afterReview", "wf-work -> afterWork"],
			},
			{ ...compileOpts(), resolveExternalWf },
		);
		expect(comps).toHaveLength(2);
		expect(comps[0]?.edges[0]?.when).toBe("pass");
		expect(comps[1]?.edges[0]?.when).toBe("always");

		// Explicit annotations still win over the source-kind default.
		const [override] = compileWorkflowComponents(
			{ nodes: { afterReview: { target: "w1", goal: "Act on review" } }, edges: ["wf-review -> afterReview (always)"] },
			{ ...compileOpts(), resolveExternalWf },
		);
		expect(override?.edges[0]?.when).toBe("always");
	});

	it("keeps distinct external #ref edges apart, dedupes exact duplicates idempotently, and rejects conflicting annotations", () => {
		const resolveExternalWf = (id: string) => (id === "wf-up" ? { readOnly: true } : undefined);
		const [comp] = compileWorkflowComponents(
			{
				nodes: { fix: { target: "w1", goal: "Fix findings" } },
				edges: ["wf-up#scan -> fix", "wf-up#tests -> fix"],
			},
			{ ...compileOpts(), resolveExternalWf },
		);
		expect(comp?.edges.map((e) => `${e.from}#${e.ref ?? ""} -> ${e.to}:${e.when}`)).toEqual([
			"wf-up#scan -> fix:pass",
			"wf-up#tests -> fix:pass",
		]);
		expect(comp?.entryNodes).toEqual([]);
		expect(comp?.externalRefs).toEqual(["wf-up"]);

		// Repeating an identical edge (including an equivalent default annotation) stays idempotent.
		const [deduped] = compileWorkflowComponents(
			{
				nodes: { fix: { target: "w1", goal: "Fix findings" } },
				edges: ["wf-up#scan -> fix", "wf-up#scan -> fix (pass)", "wf-up#scan -> fix (pass, pipe=summary)"],
			},
			{ ...compileOpts(), resolveExternalWf },
		);
		expect(deduped?.edges).toHaveLength(1);
		expect(deduped?.edges[0]?.ref).toBe("scan");

		// Same (from, to, when, ref) with different annotations is an explicit conflict, never a silent drop.
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } },
					edges: ["a -> b", "a -> b (pipe=full)"],
				},
				compileOpts(),
			),
		).toThrow(/conflicting annotations \(none vs pipe=full\)/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						a: { target: "w1", goal: "A", writeScope: ["src/a.ts"] },
						b: { target: "r1", goal: "B" },
					},
					edges: ["a -> b (fail, max=2)", "a -> b (fail, max=3)", "b -> a (fail, max=2)"],
				},
				compileOpts(),
			),
		).toThrow(/conflicting annotations \(max=2 vs max=3\)/);
	});

	it("renders distinct external #ref sources separately in the ASCII topology", () => {
		const resolveExternalWf = (id: string) => (id === "wf-up" ? { readOnly: true } : undefined);
		const render = (edges: string[]) => {
			const [comp] = compileWorkflowComponents(
				{ nodes: { fix: { target: "w1", goal: "Fix findings" } }, edges },
				{ ...compileOpts(), resolveExternalWf },
			);
			return renderWorkflowGraph({
				id: "wf-ref-render",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: comp!.entryNodes,
				outputNodes: comp!.outputNodes,
				status: "running",
				nodes: comp!.nodes,
				nodeOrder: comp!.nodeOrder,
				edges: comp!.edges,
				edgeStates: Object.fromEntries(comp!.edges.map((e) => [e.id, { token: "none" as const, runs: 0 }])),
			});
		};
		const rendered = render(["wf-up#scan -> fix", "wf-up#tests -> fix"]);
		expect(rendered).toContain("wf-up#scan (upstream) → (pass) fix");
		expect(rendered).toContain("wf-up#tests (upstream) → (pass) fix");
		expect(rendered).not.toContain("wf-up (upstream)");
		// External edges without a ref keep the plain upstream label.
		expect(render(["wf-up -> fix"])).toContain("wf-up (upstream) → (pass) fix");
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

	it("keeps the outer entry of a nested loop when an inner loop edge carries failFast/drain or a shared loop group", () => {
		const compileNested = (inner: string) =>
			compileWorkflowComponents(
				{
					nodes: {
						audit: { target: "r1", goal: "Audit codebase" },
						fix: { target: "w1", goal: "Fix issues" },
						check: { run: ["echo test"] },
					},
					edges: ["audit -> fix (fail, max=2)", "fix -> check", inner, "check -> audit (pass)"],
				},
				compileOpts(),
			)[0]!;
		// An inner loop marker must never pull the entry into the inner rework node or flip the outer entry edge to back.
		for (const inner of ["check -> fix (fail, max=2, failFast)", "check -> fix (fail, max=2, drain)"]) {
			const comp = compileNested(inner);
			expect(comp.entryNodes, inner).toEqual(["audit"]);
			expect(comp.edges.find((e) => e.from === "audit" && e.to === "fix")?.back, inner).toBe(false);
			expect(comp.edges.find((e) => e.from === "check" && e.to === "audit")?.back, inner).toBe(true);
		}
		// Same for a set-arrow inner loop (auto shared loop group) nested inside the outer audit loop.
		const setArrow = compileWorkflowComponents(
			{
				nodes: {
					audit: { target: "r1", goal: "Audit codebase" },
					fix: { target: "w1", goal: "Fix issues" },
					revA: { target: "r2", goal: "Review A" },
					revB: { target: "r2", goal: "Review B" },
				},
				edges: [
					"audit -> fix (fail, max=2)",
					"fix -> {revA, revB}",
					"{revA, revB} -> fix (fail, max=2)",
					"revA -> audit (pass)",
					"revB -> audit (pass)",
				],
			},
			compileOpts(),
		)[0]!;
		expect(setArrow.entryNodes).toEqual(["audit"]);
		expect(setArrow.edges.find((e) => e.from === "audit" && e.to === "fix")?.back).toBe(false);
	});

	it("keeps the marked loop target as entry for the prompt-documented gate loop in every declaration order", () => {
		const gateNodes = {
			work: { target: "w1", goal: "Work", writeScope: ["a.ts"] },
			check: { target: "r1", goal: "Check" },
			eval: { target: "r2", goal: "Eval" },
		};
		for (const suffix of ["failFast", "drain", ""]) {
			const annot = suffix ? `, ${suffix}` : "";
			for (const order of permutations(["work", "check", "eval"])) {
				const nodes = Object.fromEntries(order.map((id) => [id, gateNodes[id as keyof typeof gateNodes]]));
				const comp = compileWorkflowComponents(
					{
						nodes,
						edges: ["work -> check", "check -> eval", `{check, eval} -> work (fail, max=2${annot})`],
					},
					compileOpts(),
				)[0]!;
				const label = `${order.join(",")}${annot}`;
				expect(comp.entryNodes, label).toEqual(["work"]);
				expect(comp.edges.find((e) => e.from === "work" && e.to === "check")?.back, label).toBe(false);
				expect(comp.edges.find((e) => e.from === "check" && e.to === "work")?.back, label).toBe(true);
				expect(comp.edges.find((e) => e.from === "eval" && e.to === "work")?.back, label).toBe(true);
			}
		}
	});

	it("pins source-SCC entries across every declaration permutation (flat marked loops vs nested audit loops)", () => {
		const lib: Record<string, GraphNodeInput> = {
			audit: { target: "r1", goal: "Audit codebase" },
			fix: { target: "w1", goal: "Fix issues", writeScope: ["a.ts"] },
			checkRun: { run: ["echo test"] },
			check: { target: "r1", goal: "Check" },
			eval: { target: "r2", goal: "Eval" },
			work: { target: "w1", goal: "Work", writeScope: ["a.ts"] },
			revA: { target: "r1", goal: "Rev A" },
			revB: { target: "r2", goal: "Rev B" },
			repair: { target: "w1", goal: "Repair", writeScope: ["a.ts"] },
		};
		const entryFor = (ids: string[], edges: string[]) => {
			const rows: Record<string, string> = {};
			for (const order of permutations(ids)) {
				const nodes = Object.fromEntries(order.map((id) => [id, lib[id]!]));
				rows[order.join(",")] = compileWorkflowComponents({ nodes, edges }, compileOpts())[0]!.entryNodes.join("+");
			}
			return rows;
		};
		// 1) Flat split-fail gate loop (only `check -> work` is marked): the loop header wins in every order.
		for (const mark of ["failFast", "drain"]) {
			const rows = entryFor(
				["eval", "check", "work"],
				["work -> check", "check -> eval", `check -> work (fail, max=2, ${mark})`, "eval -> work (fail, max=2)"],
			);
			for (const [order, entry] of Object.entries(rows)) expect(entry, `${mark}:${order}`).toBe("work");
		}
		// 2) Two-stage serial review loop: the rework header wins in every order.
		{
			const rows = entryFor(
				["revB", "revA", "repair"],
				["repair -> revA", "revA -> repair (fail, max=2, failFast)", "revA -> revB (pass)", "revB -> repair (fail, max=2)"],
			);
			for (const [order, entry] of Object.entries(rows)) expect(entry, order).toBe("repair");
		}
		// 3) Nested audit loop with a run-gate inner marker: the declared-first outer head stays the entry; any other
		//    order falls back to the inner rework target (same as before the marker rule).
		for (const mark of ["failFast", "drain"]) {
			const rows = entryFor(
				["audit", "fix", "checkRun"],
				["audit -> fix (fail, max=2)", "fix -> checkRun", `checkRun -> fix (fail, max=2, ${mark})`, "checkRun -> audit (pass)"],
			);
			for (const [order, entry] of Object.entries(rows)) {
				expect(entry, `${mark}:${order}`).toBe(order.split(",")[0] === "audit" ? "audit" : "fix");
			}
		}
		// 4) Nested set-arrow inner loop (auto shared loop group): same table across all 24 orders.
		{
			const rows = entryFor(
				["audit", "fix", "revA", "revB"],
				[
					"audit -> fix (fail, max=2)",
					"fix -> {revA, revB}",
					"{revA, revB} -> fix (fail, max=2)",
					"revA -> audit (pass)",
					"revB -> audit (pass)",
				],
			);
			expect(Object.keys(rows)).toHaveLength(24);
			for (const [order, entry] of Object.entries(rows)) {
				expect(entry, order).toBe(order.split(",")[0] === "audit" ? "audit" : "fix");
			}
		}
		// 5) Regression (context-loom 1227 wf-897d2a98): alphabetical JSON key sorting puts a 0-token `run` gate
		//    (`check`) ahead of its writer (`repair`) in `nodes`, even though `edges` declares `repair -> check (always)`
		//    followed by `check -> repair (fail, max=2)`. The entry must stay `repair` with `check -> repair` as back-edge,
		//    while an explicit gate-first loop (`["check -> repair (fail, max=2)", "repair -> check"]`) still starts at `check`.
		{
			const workFirst = compileWorkflowComponents(
				{
					nodes: {
						check: { run: ["echo gate"] },
						repair: { target: "w1", goal: "Fix bugs", writeScope: ["a.ts"] },
					},
					edges: ["repair -> check (always)", "check -> repair (fail, max=2)"],
				},
				compileOpts(),
			)[0]!;
			expect(workFirst.entryNodes).toEqual(["repair"]);
			expect(workFirst.outputNodes).toEqual(["check"]);
			expect(workFirst.edges.find((e) => e.from === "repair" && e.to === "check")?.back).toBe(false);
			expect(workFirst.edges.find((e) => e.from === "check" && e.to === "repair")?.back).toBe(true);

			// 3-node work -> check (run) -> review loop with alphabetical node order `{ check, repair, review }`
			const threeNode = compileWorkflowComponents(
				{
					nodes: {
						check: { run: ["echo gate"] },
						repair: { target: "w1", goal: "Fix bugs", writeScope: ["a.ts"] },
						review: { target: "r1", goal: "Review fix" },
					},
					edges: [
						"repair -> check",
						"check -> repair (fail, max=2)",
						"check -> review (pass)",
						"review -> repair (fail, max=2)",
					],
				},
				compileOpts(),
			)[0]!;
			expect(threeNode.entryNodes).toEqual(["repair"]);
			expect(threeNode.outputNodes).toEqual(["review"]);
			expect(threeNode.edges.find((e) => e.from === "check" && e.to === "repair")?.back).toBe(true);
			expect(threeNode.edges.find((e) => e.from === "review" && e.to === "repair")?.back).toBe(true);

			// Explicit baseline-gate-first loop (`check -> repair (fail, max=2)` declared first) still starts at `check`.
			const gateFirst = compileWorkflowComponents(
				{
					nodes: {
						check: { run: ["echo baseline"] },
						repair: { target: "w1", goal: "Fix only if baseline fails", writeScope: ["a.ts"] },
					},
					edges: ["check -> repair (fail, max=2)", "repair -> check"],
				},
				compileOpts(),
			)[0]!;
			expect(gateFirst.entryNodes).toEqual(["check"]);
			expect(gateFirst.outputNodes).toEqual(["check"]);
			expect(gateFirst.edges.find((e) => e.from === "check" && e.to === "repair")?.back).toBe(false);
			expect(gateFirst.edges.find((e) => e.from === "repair" && e.to === "check")?.back).toBe(true);

			// 6) Regression (context-loom 1228 wf-749b0604): alphabetical JSON key sorting puts a 0-token `run` gate
			//    (`check`) ahead of `work` when ONLY the downstream agent review node carries `review -> work (fail, max=2)`
			//    (no `check -> work` fail edge). Every order starting with `check` or `work` must pick `work` as entry
			//    and keep `work -> check` as a forward edge (`back: false`) and `review -> work` as the back-edge (`back: true`).
			const wf749Defs: Record<string, GraphNodeInput> = {
				check: { run: ["echo test"] },
				review: { target: "r1", goal: "Review changes", readOnly: true },
				work: { target: "w1", goal: "Implement changes", writeScope: ["a.ts"] },
			};
			for (const order of [
				["check", "review", "work"],
				["check", "work", "review"],
				["work", "check", "review"],
				["work", "review", "check"],
			] as const) {
				const orderedNodes = Object.fromEntries(order.map((id) => [id, wf749Defs[id]!]));
				const compiled = compileWorkflowComponents(
					{
						nodes: orderedNodes,
						edges: ["work -> check", "check -> review (pass)", "review -> work (fail, max=2)"],
					},
					compileOpts(),
				)[0]!;
				const label = `wf749:${order.join(",")}`;
				expect(compiled.entryNodes, label).toEqual(["work"]);
				expect(compiled.outputNodes, label).toEqual(["review"]);
				expect(compiled.edges.find((e) => e.from === "work" && e.to === "check")?.back, label).toBe(false);
				expect(compiled.edges.find((e) => e.from === "review" && e.to === "work")?.back, label).toBe(true);
			}
		}
	});

	it("matches baseline explicit nested-loop entry selection across every edge declaration order", () => {
		const defs: Record<string, GraphNodeInput> = {
			audit: { target: "r1", goal: "Audit codebase" },
			fix: { target: "w1", goal: "Fix issues", writeScope: ["a.ts"] },
			check: { run: ["echo test"] },
		};
		const edges = [
			"audit -> fix (fail, max=2)",
			"fix -> check",
			"check -> fix (fail, max=2)",
			"check -> audit (pass)",
		];
		for (const nodeOrder of permutations(["audit", "fix", "check"])) {
			const nodes = Object.fromEntries(nodeOrder.map((id) => [id, defs[id]!]));
			for (const edgeOrder of permutations(edges)) {
				const head = nodeOrder[0]!;
				const expected =
					head === "audit" || head === "fix"
						? head
						: edgeOrder[0] === "check -> fix (fail, max=2)"
							? "check"
							: "fix";
				const compiled = compileWorkflowComponents({ nodes, edges: edgeOrder }, compileOpts())[0]!;
				expect(compiled.entryNodes, `${nodeOrder.join(",")}|${edgeOrder.join(";")}`).toEqual([expected]);
			}
		}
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

	it("treats a write agent node with explicit pass/fail edges as a verdict gate for serial-write exclusion and loop re-entry", () => {
		// Write node `fix` explicitly routes pass -> a and fail -> b: the two write branches are mutually exclusive.
		const branched = compileWorkflowComponents(
			{
				nodes: {
					fix: { target: "w1", goal: "Apply fix" },
					a: { target: "w2", goal: "Follow-up on pass" },
					b: { target: "w3", goal: "Follow-up on fail" },
				},
				edges: ["fix -> a (pass)", "fix -> b (fail)"],
			},
			compileOpts(),
		);
		expect(branched).toHaveLength(1);

		// Legal serial loop where the write node itself gates re-entry (fail back to u) vs downstream write (pass).
		const looped = compileWorkflowComponents(
			{
				nodes: {
					u: { target: "w1", goal: "edit a" },
					fix: { target: "w2", goal: "edit b" },
					v: { target: "w3", goal: "edit c" },
				},
				edges: ["u -> fix", "fix -> u (fail, max=3)", "fix -> v (pass)"],
			},
			compileOpts(),
		);
		expect(looped).toHaveLength(1);

		// Write node self-loop on fail while its pass branch continues: the re-entry check must not false-positive.
		const selfLoop = compileWorkflowComponents(
			{
				nodes: {
					fix: { target: "w1", goal: "retry fix" },
					v: { target: "w2", goal: "edit after pass" },
				},
				edges: ["fix -> fix (fail, max=3)", "fix -> v (pass)"],
			},
			compileOpts(),
		);
		expect(selfLoop).toHaveLength(1);

		// Genuinely concurrent writes are still refused even when a write node carries pass/fail edges.
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						fix: { target: "w1", goal: "Apply fix" },
						a: { target: "w2", goal: "Write A" },
						b: { target: "w3", goal: "Write B" },
					},
					edges: ["fix -> a (pass)", "fix -> b (pass)"],
				},
				compileOpts(),
			),
		).toThrow(/Concurrent write nodes "a" and "b"/);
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
			id: "wf-pass-exit",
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

	it("shows a compact blocker indicator in the workflow summary for a running node carrying a pool blockReason", () => {
		const [comp] = compileWorkflowComponents({ nodes: { verify: { target: "r1", goal: "Verify" } } }, compileOpts());
		const baseNode = comp!.nodes.verify!;
		const summary = renderWorkflowSummaryLine({
			id: "wf-running-block",
			name: "Blocked pool verify",
			status: "running",
			round: 1,
			reworkCount: 0,
			contributors: [],
			nodes: {
				verify: {
					...baseNode,
					state: "running",
					blockReason: 'pool "workers" has no eligible member: all 1 member(s) excluded (wa)',
				},
			},
			nodeOrder: ["verify"],
		});
		expect(summary).toContain('● verify(r1) ⚠ pool "workers" has no eligible member');

		const plain = renderWorkflowSummaryLine({
			id: "wf-running-block",
			name: "Blocked pool verify",
			status: "running",
			round: 1,
			reworkCount: 0,
			contributors: [],
			nodes: { verify: { ...baseNode, state: "running" } },
			nodeOrder: ["verify"],
		});
		expect(plain).toContain("● verify(r1)");
		expect(plain).not.toContain("⚠");
	});

	it("exempts unconditional (always) read-only fan-in nodes from mandatory pass/fail verdicts while preserving terminal and conditional gates", () => {
		// 1) Pure (always) read-only fan-in: p1/p2 feed synth unconditionally -> NO verdict required on p1/p2,
		// while terminal read-only synth (multi-node exit, outs.length === 0) still requires an explicit verdict.
		const [fanIn] = compileWorkflowComponents(
			{
				nodes: {
					p1: { target: "e1", goal: "Probe module A" },
					p2: { target: "r1", goal: "Probe module B" },
					synth: { target: "r2", goal: "Synthesize findings" },
				},
				edges: ["p1 -> synth (always)", "p2 -> synth (always)"],
			},
			compileOpts(),
		);
		expect(nodeRequiresExplicitVerdict(fanIn!, fanIn!.nodes.p1)).toBe(false);
		expect(nodeRequiresExplicitVerdict(fanIn!, fanIn!.nodes.p2)).toBe(false);
		expect(nodeRequiresExplicitVerdict(fanIn!, fanIn!.nodes.synth)).toBe(true);

		// 2) Conditional read-only edge (default pass or explicit fail) still strictly requires verdict.
		const [cond] = compileWorkflowComponents(
			{
				nodes: {
					check: { target: "r1", goal: "Check contract" },
					fix: { target: "w1", goal: "Fix if failed", writeScope: ["src/a.ts"] },
				},
				edges: ["check -> fix (fail)"],
			},
			compileOpts(),
		);
		expect(nodeRequiresExplicitVerdict(cond!, cond!.nodes.check)).toBe(true);

		// 3) Terminal read-only evaluator after a write step (fix -> review) still strictly requires verdict.
		const [terminalEval] = compileWorkflowComponents(
			{
				nodes: {
					fix: { target: "w1", goal: "Fix bug", writeScope: ["src/a.ts"] },
					review: { target: "r1", goal: "Review fix" },
				},
				edges: ["fix -> review"],
			},
			compileOpts(),
		);
		expect(nodeRequiresExplicitVerdict(terminalEval!, terminalEval!.nodes.review)).toBe(true);
	});

	it("preserves explicit empty arrays and readOnly: false on 1-node shortcut normalization", () => {
		const req = normalizeCreateWfRequest(
			{
				wfId: "wf-1234",
				target: "w1",
				goal: "Round 2 without scope restrictions",
				writeScope: [],
				files: [],
				refs: [],
				readOnly: false,
			},
			{ allowBossRoot: true },
		);
		expect(req.mode).toBe("graph");
		if (req.mode === "graph") {
			expect(req.isSingleShortcut).toBe(true);
			expect(req.nodes.step?.writeScope).toEqual([]);
			expect(req.nodes.step?.files).toEqual([]);
			expect(req.nodes.step?.refs).toEqual([]);
			expect(req.nodes.step?.readOnly).toBe(false);
		}
	});

	it("expands set-arrow edge chains ({a, b} -> {c, d}), auto-assigns shared loopGroup on grouped max=N, and validates malformed groups & failFast", () => {
		const [comp] = compileWorkflowComponents(
			{
				nodes: {
					repair: { target: "w1", goal: "Repair", writeScope: ["src/a.ts"] },
					checks: { run: ["echo ok"] },
					reviewA: { target: "r1", goal: "Review A" },
					reviewB: { target: "r2", goal: "Review B" },
					acceptanceA: { target: "e1", goal: "Accept A" },
					acceptanceB: { target: "e1", goal: "Accept B" },
				},
				edges: [
					"repair -> checks -> {reviewA, reviewB} -> {acceptanceA, acceptanceB}",
					"{checks, reviewA, reviewB, acceptanceA, acceptanceB} -> repair (fail, max=2, failFast)",
				],
			},
			compileOpts(),
		);
		expect(comp).toBeTruthy();
		expect(comp!.entryNodes).toEqual(["repair"]);
		expect(comp!.outputNodes).toEqual(["acceptanceA", "acceptanceB"]);
		expect(comp!.edges).toHaveLength(12);

		const fwdPairs = comp!.edges.filter((e) => !e.back).map((e) => `${e.from}->${e.to}:${e.when}`);
		expect(fwdPairs).toEqual([
			"repair->checks:always",
			"checks->reviewA:pass",
			"checks->reviewB:pass",
			"reviewA->acceptanceA:pass",
			"reviewA->acceptanceB:pass",
			"reviewB->acceptanceA:pass",
			"reviewB->acceptanceB:pass",
		]);

		const backEdges = comp!.edges.filter((e) => e.back);
		expect(backEdges).toHaveLength(5);
		for (const b of backEdges) {
			expect(b.to).toBe("repair");
			expect(b.when).toBe("fail");
			expect(b.max).toBe(2);
			expect(b.failFast).toBe(true);
			expect(b.loopGroup).toBe("g1");
		}

		// Syntax and semantic guardrails
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } }, edges: ["{} -> b"] },
				compileOpts(),
			),
		).toThrow(/empty endpoint group/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } }, edges: ["{a, a} -> b"] },
				compileOpts(),
			),
		).toThrow(/duplicate endpoint "a"/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } }, edges: ["{a, b -> b"] },
				compileOpts(),
			),
		).toThrow(/unmatched "\{"/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } }, edges: ["a -> {b#r1}"] },
				compileOpts(),
			),
		).toThrow(/"#ref" is only allowed on a source endpoint/);
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { target: "r1", goal: "A" }, b: { target: "r2", goal: "B" } }, edges: ["a -> b (pass, failFast)"] },
				compileOpts(),
			),
		).toThrow(/failFast outside a cycle/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						fix: { target: "w1", goal: "Fix", writeScope: ["src/a.ts"] },
						r1: { target: "r1", goal: "R1" },
						r2: { target: "r2", goal: "R2" },
					},
					edges: ["fix -> {r1, r2}", "r1 -> fix (fail, max=2, group=shared)", "r2 -> fix (fail, max=3, group=shared)"],
				},
				compileOpts(),
			),
		).toThrow(/conflicting max bounds \(2 vs 3\)/);
	});

	it("compiles 0-token join/quorum/race barrier nodes and validates join cardinality & cancelRest invariants", () => {
		const [comp] = compileWorkflowComponents(
			{
				nodes: {
					repair: { target: "w1", goal: "Repair", writeScope: ["src/a.ts"] },
					r1: { target: "r1", goal: "Review 1" },
					r2: { target: "r2", goal: "Review 2" },
					r3: { target: "e1", goal: "Review 3" },
					quorumGate: { join: 2, cancelRest: true, title: "2-of-3 quorum" },
					finalGate: { run: ["echo ok"], join: "all" },
				},
				edges: [
					"repair -> {r1, r2, r3} -> quorumGate -> finalGate",
					"{quorumGate, finalGate} -> repair (fail, max=2)",
				],
			},
			compileOpts(),
		);
		expect(comp).toBeTruthy();
		expect(comp!.nodes.quorumGate?.kind).toBe("join");
		expect(comp!.nodes.quorumGate?.join).toBe(2);
		expect(comp!.nodes.quorumGate?.cancelRest).toBe(true);
		expect(comp!.nodes.finalGate?.kind).toBe("run");
		expect(comp!.nodes.finalGate?.join).toBe("all");
		expect(comp!.outputNodes).toEqual(["finalGate"]);

		// Fail-closed validation checks
		expect(() =>
			compileWorkflowComponents(
				{ nodes: { orphan: { join: "all" } } },
				compileOpts(),
			),
		).toThrow(/requires at least one incoming forward edge/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						a: { target: "r1", goal: "A" },
						b: { target: "r2", goal: "B" },
						q: { join: 3 },
					},
					edges: ["{a, b} -> q"],
				},
				compileOpts(),
			),
		).toThrow(/declares quorum join=3, which exceeds its 2 incoming forward edge/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						a: { target: "r1", goal: "A" },
						b: { target: "r2", goal: "B", cancelRest: true },
					},
					edges: ["a -> b"],
				},
				compileOpts(),
			),
		).toThrow(/cancelRest requires an explicit join policy/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						a: { target: "r1", goal: "A" },
						bad: { join: "any", writeScope: ["src/a.ts"] },
					},
					edges: ["a -> bad"],
				},
				compileOpts(),
			),
		).toThrow(/Join node "bad" only accepts join, cancelRest, onFail, title, and pipe/);

		// `onFail: "drain"` on join nodes and `drain` on loop edges
		const [drainComp] = compileWorkflowComponents(
			{
				nodes: {
					fix: { target: "w1", goal: "Fix", writeScope: ["src/a.ts"] },
					r1: { target: "r1", goal: "R1" },
					r2: { target: "r2", goal: "R2" },
					gate: { join: "all", onFail: "drain" },
				},
				edges: ["fix -> {r1, r2} -> gate", "gate -> fix (fail, max=2)"],
			},
			compileOpts(),
		);
		expect(drainComp?.nodes.gate?.onFail).toBe("drain");

		const [edgeDrainComp] = compileWorkflowComponents(
			{
				nodes: {
					fix: { target: "w1", goal: "Fix", writeScope: ["src/a.ts"] },
					r1: { target: "r1", goal: "R1" },
					r2: { target: "r2", goal: "R2" },
				},
				edges: ["fix -> {r1, r2}", "{r1, r2} -> fix (fail, max=2, drain)"],
			},
			compileOpts(),
		);
		expect(edgeDrainComp?.edges.filter((e) => e.back).every((e) => e.drain === true && e.loopGroup === "g1")).toBe(true);

		expect(() =>
			compileWorkflowComponents(
				{
					nodes: { fix: { target: "w1", goal: "Fix" }, r1: { target: "r1", goal: "R1" } },
					edges: ["fix -> r1", "r1 -> fix (fail, max=2, failFast, drain)"],
				},
				compileOpts(),
			),
		).toThrow(/cannot combine failFast.*and drain/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: { a: { target: "r1", goal: "A" }, b: { target: "r2", goal: "B" } },
					edges: ["a -> b (pass, drain)"],
				},
				compileOpts(),
			),
		).toThrow(/drain outside a cycle/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: { a: { target: "r1", goal: "A", onFail: "drain" } },
				},
				compileOpts(),
			),
		).toThrow(/onFail requires an explicit join policy/);
		expect(() =>
			compileWorkflowComponents(
				{
					nodes: {
						a: { target: "r1", goal: "A" },
						b: { target: "r2", goal: "B" },
						g: { join: "all", cancelRest: true, onFail: "collect" },
					},
					edges: ["{a, b} -> g"],
				},
				compileOpts(),
			),
		).toThrow(/cannot combine cancelRest: true with onFail: "collect"/);
	});

	it("expands named presets via nodes[id].use at compile time without contaminating writer, run, join, or collector nodes", () => {
		const payload = {
			presets: {
				blind: {
					target: "review-pool",
					independent: true,
					instructions: "Report only reproducible findings with exact file:line evidence.",
					context: "Check against baseline spec.",
					files: ["docs/spec.md", "docs/rubric.md"],
				},
				review: {
					target: "r1",
					readOnly: true,
					refs: ["wf-spec:brief"],
					files: ["docs/spec.md"],
				},
			},
			nodes: {
				fix: { target: "w1", goal: "Implement fix", writeScope: ["src/a.ts"] },
				checks: { run: ["node -e 'process.exit(0)'"] },
				graph: { use: "blind", goal: "Audit graph engine", files: ["docs/spec.md", "src/graph.ts"], context: "Focus on lock timeout." },
				rack: { use: "blind", goal: "Audit rack", files: [] },
				style: { use: "review", goal: "Review style", refs: ["wf-spec:brief", "wf-notes:risks"], target: "r2" },
				barrier: { join: "all" as const },
				collect: { target: "r1", goal: "Synthesize findings" },
			},
			edges: ["fix -> checks -> {graph, rack, style} -> barrier -> collect"],
		};

		expect(Value.Check(bossCreateWfParametersSchema, payload)).toBe(true);
		expect(Value.Check(memberCreateWfParametersSchema, payload)).toBe(true);

		const norm = normalizeCreateWfRequest(payload, { allowBossRoot: true });
		expect(norm.mode).toBe("graph");
		if (norm.mode !== "graph") return;

		// Preset-backed nodes get expanded cleanly; unreferenced nodes stay completely untouched.
		expect(norm.nodes.fix).toEqual({ target: "w1", goal: "Implement fix", writeScope: ["src/a.ts"] });
		expect(norm.nodes.checks).toEqual({ run: ["node -e 'process.exit(0)'"] });
		expect(norm.nodes.barrier).toEqual({ join: "all" });
		expect(norm.nodes.collect).toEqual({ target: "r1", goal: "Synthesize findings" });

		expect(norm.nodes.graph).toEqual({
			target: "review-pool",
			goal: "Audit graph engine",
			independent: true,
			files: ["docs/spec.md", "docs/rubric.md", "src/graph.ts"],
			context:
				"[SHARED REQUIREMENTS]\nReport only reproducible findings with exact file:line evidence.\n\nCheck against baseline spec.\n\nFocus on lock timeout.",
		});
		// Explicit `files: []` clears preset files cleanly.
		expect(norm.nodes.rack?.files).toEqual([]);
		expect(norm.nodes.rack?.target).toBe("review-pool");
		expect(norm.nodes.rack?.independent).toBe(true);
		// Node scalar `target` overrides preset `target`; `refs` merge & deduplicate.
		expect(norm.nodes.style?.target).toBe("r2");
		expect(norm.nodes.style?.readOnly).toBe(true);
		expect(norm.nodes.style?.refs).toEqual(["wf-spec:brief", "wf-notes:risks"]);

		const [comp] = compileWorkflowComponents({ nodes: norm.nodes, edges: norm.edges }, compileOpts());
		expect(comp?.nodes.graph?.independent).toBe(true);
		expect(comp?.nodes.graph?.pipe).toBe("none");
		expect(comp?.nodes.collect?.independent).toBeUndefined();
		expect(comp?.nodes.collect?.pipe).toBe("summary");
		expect(comp?.nodes.checks?.kind).toBe("run");
		expect(comp?.nodes.barrier?.kind).toBe("join");
	});

	it("fails closed on forbidden preset fields, unused/unknown presets, non-agent preset use, and clean-room independent violations", () => {
		// Forbidden fields inside presets
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { w: { target: "w1", writeScope: ["src/a.ts"] } as never },
					nodes: { a: { use: "w", goal: "Edit" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/cannot declare writeScope/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { w: { target: "w1", goal: "Fixed" } as never },
					nodes: { a: { use: "w", goal: "Edit" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/cannot declare goal/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { w: { target: "w1", instruction: "typo" } as never },
					nodes: { a: { use: "w", goal: "Edit" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/unknown field "instruction"/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { w: { target: "boss" } },
					nodes: { a: { use: "w", goal: "Edit" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/forbidden inside presets/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { a: { target: "r1" }, b: { use: "a" } as never },
					nodes: { n: { use: "b", goal: "Run" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/cannot nest "use"/);

		// Unused preset, unknown preset with typo suggestion, and missing top-level presets
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { blind: { target: "e1", independent: true } },
					nodes: { a: { target: "r1", goal: "Forgot use" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/Unused preset.*"blind"/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { blind: { target: "e1", independent: true } },
					nodes: { a: { use: "blnd", goal: "Typo" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/unknown preset "blnd".*did you mean "blind"/);
		expect(() =>
			normalizeCreateWfRequest(
				{ nodes: { a: { use: "blind", goal: "No presets" } } },
				{ allowBossRoot: true },
			),
		).toThrow(/requires top-level presets/);

		// Non-agent nodes cannot use presets
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { blind: { target: "e1", independent: true } },
					nodes: { c: { use: "blind", run: ["echo ok"] } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/cannot combine run with use/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { shared: { instructions: "Common rule" } },
					nodes: { j: { use: "shared", join: "all" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/requires an Agent target.*pure 0-token join nodes cannot use presets/);

		// Clean-room `independent: true` guards (preset-level, node+preset merge, and direct compileNode)
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { bad: { target: "e1", independent: true, refs: ["wf-1"] } },
					nodes: { a: { use: "bad", goal: "Check" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/independent: true clean-room presets cannot declare refs/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { bad: { target: "e1", independent: true, pipe: "full" } },
					nodes: { a: { use: "bad", goal: "Check" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/independent: true clean-room presets require pipe="none"/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { rev: { target: "r1", refs: ["wf-1"], pipe: "full" } },
					nodes: { a: { use: "rev", independent: true, goal: "Check" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/cannot inherit pipe="full" from preset "rev"/);
		expect(() =>
			normalizeCreateWfRequest(
				{
					presets: { rev: { target: "r1", refs: ["wf-1"] } },
					nodes: { a: { use: "rev", independent: true, goal: "Check" } },
				},
				{ allowBossRoot: true },
			),
		).toThrow(/cannot inherit refs from preset "rev"/);
		// Explicit `refs: []` opts out of preset refs cleanly.
		const clearedRefs = normalizeCreateWfRequest(
			{
				presets: { rev: { target: "e1", refs: ["wf-1"], instructions: "Stay factual." } },
				nodes: { a: { use: "rev", independent: true, refs: [], goal: "Check" } },
			},
			{ allowBossRoot: true },
		);
		expect(clearedRefs.mode).toBe("graph");
		if (clearedRefs.mode === "graph") expect(clearedRefs.nodes.a?.refs).toEqual([]);

		expect(() =>
			compileWorkflowComponents(
				{ nodes: { a: { target: "e1", independent: true, pipe: "full" } } },
				compileOpts(),
			),
		).toThrow(/independent: true clean-room nodes require pipe="none"/);

		// Presets forbidden without nodes (single shortcut, boss root, fromWfId/wfId without nodes)
		expect(() =>
			normalizeCreateWfRequest(
				{ target: "w1", goal: "One", presets: { p: { instructions: "Rule" } } },
				{ allowBossRoot: true },
			),
		).toThrow(/only supported with nodes/);
		expect(() =>
			normalizeCreateWfRequest(
				{ fromWfId: "wf-old", presets: { p: { instructions: "Rule" } } },
				{ allowBossRoot: true },
			),
		).toThrow(/requires nodes/);
		expect(() =>
			normalizeCreateWfRequest(
				{ wfId: "wf-old", presets: { p: { instructions: "Rule" } } },
				{ allowBossRoot: true },
			),
		).toThrow(/requires nodes/);
	});

	it("applies the documented 3-way files/refs merge matrix cleanly (patch replaces cloned base before preset prepend; omitted inherits base; [] clears all; duplicates collapse)", () => {
		const baseNode: GraphNodeInput = {
			target: "r1",
			goal: "Audit module A",
			files: ["src/a.ts"],
			refs: ["wf-base:brief"],
		};
		const preset = {
			files: ["docs/rubric.md"],
			refs: ["wf-preset:brief"],
		};

		// 1) base + preset + non-empty patch -> patch replaces base, preset prepends (cloning Module A -> Module B without leaking src/a.ts)
		const replaced = applyPresetToNode(
			"scan",
			{ goal: "Audit module B", files: ["src/b.ts"], refs: ["wf-patch:brief"] },
			"r2",
			preset,
			baseNode,
		);
		expect(replaced.files).toEqual(["docs/rubric.md", "src/b.ts"]);
		expect(replaced.refs).toEqual(["wf-preset:brief", "wf-patch:brief"]);

		// 2) base + preset + omitted patch -> inherits base, preset prepends
		const inherited = applyPresetToNode("scan", {}, "r2", preset, baseNode);
		expect(inherited.files).toEqual(["docs/rubric.md", "src/a.ts"]);
		expect(inherited.refs).toEqual(["wf-preset:brief", "wf-base:brief"]);

		// 3) base + preset + explicit [] -> clears both base and preset
		const cleared = applyPresetToNode("scan", { files: [], refs: [] }, "r2", preset, baseNode);
		expect(cleared.files).toEqual([]);
		expect(cleared.refs).toEqual([]);

		// 4) duplicate entries across base / preset / patch collapse preserving first-seen order
		const dedupedPatch = applyPresetToNode(
			"scan",
			{ files: ["src/a.ts", "docs/rubric.md"], refs: ["wf-base:brief", "wf-base:brief"] },
			"r2",
			{ files: ["src/a.ts"], refs: ["wf-base:brief"] },
			baseNode,
		);
		expect(dedupedPatch.files).toEqual(["src/a.ts", "docs/rubric.md"]);
		expect(dedupedPatch.refs).toEqual(["wf-base:brief"]);

		const dedupedInherit = applyPresetToNode(
			"scan",
			{},
			"r2",
			{ files: ["src/a.ts"], refs: ["wf-base:brief"] },
			baseNode,
		);
		expect(dedupedInherit.files).toEqual(["src/a.ts"]);
		expect(dedupedInherit.refs).toEqual(["wf-base:brief"]);
	});

	it("slims create_wf model schema below 4.5k chars while keeping legacy hidden fields compatible", () => {
		const bossLen = JSON.stringify(bossCreateWfParametersSchema).length;
		const memberLen = JSON.stringify(memberCreateWfParametersSchema).length;
		expect(bossLen).toBeLessThanOrEqual(4500);
		expect(memberLen).toBeLessThanOrEqual(4500);

		const topProps = Object.keys(bossCreateWfParametersSchema.properties);
		for (const hidden of ["presets", "output", "includeDeptChanges", "overrideManager", "isolate", "contextMode"]) {
			expect(topProps).not.toContain(hidden);
		}
		const nodeProps = Object.keys(
			((bossCreateWfParametersSchema.properties.nodes as unknown as { additionalProperties: { properties: Record<string, unknown> } })
				.additionalProperties.properties),
		);
		for (const hidden of ["use", "isolate", "contextMode", "integration", "cancelRest", "onFail"]) {
			expect(nodeProps).not.toContain(hidden);
		}
		expect(nodeProps).toContain("gate");

		// Hidden legacy fields still validate and normalize cleanly.
		const legacy = normalizeCreateWfRequest(
			{
				nodes: { a: { target: "w1", goal: "Fix", isolate: false } },
				output: ["a"],
				includeDeptChanges: false,
				overrideManager: true,
			},
			{ allowBossRoot: true },
		);
		expect(legacy.mode).toBe("graph");
		if (legacy.mode === "graph") {
			expect(legacy.output).toEqual(["a"]);
			expect(legacy.includeDeptChanges).toBe(false);
			expect(legacy.overrideManager).toBe(true);
			expect(legacy.nodes.a?.isolate).toBe(false);
		}
	});

	it("inherits top-level goal onto a sole Agent node when its goal is omitted, and sinks top-level step fields in prepareCreateWfArguments", () => {
		// 1) Sole Agent node + { run } gate inherits top-level goal cleanly without duplicating into context.
		const prepared = prepareCreateWfArguments({
			goal: "Fix auth token refresh",
			writeScope: ["src/auth.ts"],
			files: ["src/auth.test.ts"],
			nodes: {
				work: { target: "w1" },
				check: { run: "pnpm test" },
			},
			edges: ["work -> check", "check -> work (fail, max=2)"],
		});
		expect(Value.Check(bossCreateWfParametersSchema, prepared)).toBe(true);
		const norm = normalizeCreateWfRequest(prepared, { allowBossRoot: true });
		expect(norm.mode).toBe("graph");
		if (norm.mode !== "graph") return;
		expect(norm.nodes.work).toEqual({
			target: "w1",
			goal: "Fix auth token refresh",
			writeScope: ["src/auth.ts"],
			files: ["src/auth.test.ts"],
		});
		expect(norm.nodes.check).toEqual({ run: ["pnpm test"] });

		// 2) Multi-Agent graph does NOT sink ambiguous top-level writeScope and still fails closed.
		const multiPrepared = prepareCreateWfArguments({
			writeScope: ["src/auth.ts"],
			nodes: {
				work: { target: "w1", goal: "Fix" },
				review: { target: "r1", goal: "Review" },
			},
			edges: ["work -> review"],
		});
		expect(() => normalizeCreateWfRequest(multiPrepared, { allowBossRoot: true })).toThrow(
			/cannot combine nodes with top-level single-node field\(s\) \(writeScope\)/,
		);
	});

	it("expands gate shorthand on single-node shortcuts and Agent graph nodes, rewiring downstream edges", () => {
		// 1) Single-node shortcut with bare string gate -> step + step_gate + max=2 fail-back loop
		const singlePrepared = prepareCreateWfArguments({
			target: "w1",
			goal: "Fix parser bug",
			writeScope: ["src/parser.ts"],
			gate: "pnpm test",
		});
		expect(Value.Check(bossCreateWfParametersSchema, singlePrepared)).toBe(true);
		const singleNorm = normalizeCreateWfRequest(singlePrepared, { allowBossRoot: true });
		expect(singleNorm.mode).toBe("graph");
		if (singleNorm.mode !== "graph") return;
		expect(singleNorm.isSingleShortcut).toBeUndefined();
		expect(singleNorm.nodes.step).toEqual({
			target: "w1",
			goal: "Fix parser bug",
			writeScope: ["src/parser.ts"],
		});
		expect(singleNorm.nodes.step_gate).toEqual({ run: ["pnpm test"] });
		expect(singleNorm.edges).toEqual([
			{ from: "step", to: "step_gate", gateShorthand: true },
			{ from: "step_gate", to: "step", when: "fail", max: 2, gateShorthand: true },
		]);

		// 2) Multi-node graph with gate rewires downstream non-fail edges from work -> review to work_gate -> review
		const multiNorm = normalizeCreateWfRequest(
			{
				nodes: {
					work: { target: "w1", goal: "Implement feature", gate: ["pnpm typecheck", "pnpm test"] },
					review: { target: "r1", goal: "Review feature" },
				},
				edges: ["work -> review", "review -> work (fail, max=2)"],
			},
			{ allowBossRoot: true },
		);
		expect(multiNorm.mode).toBe("graph");
		if (multiNorm.mode !== "graph") return;
		expect(multiNorm.nodes.work).toEqual({ target: "w1", goal: "Implement feature" });
		expect(multiNorm.nodes.work_gate).toEqual({ run: ["pnpm typecheck", "pnpm test"] });
		expect(multiNorm.edges).toEqual([
			"work_gate -> review",
			"review -> work (fail, max=2)",
			{ from: "work", to: "work_gate", gateShorthand: true },
			{ from: "work_gate", to: "work", when: "fail", max: 2, gateShorthand: true },
		]);
		const compiled = compileWorkflowComponents(
			{ nodes: multiNorm.nodes, edges: multiNorm.edges ?? [] },
			compileOpts(),
		);
		expect(compiled).toHaveLength(1);
		expect(compiled[0]!.entryNodes).toEqual(["work"]);
		expect(compiled[0]!.outputNodes).toEqual(["review"]);
		// An unconditional ordinary writer must not gain a verdict requirement from gate expansion.
		expect(nodeRequiresExplicitVerdict(compiled[0]!, compiled[0]!.nodes.work)).toBe(false);
		const workToGate = compiled[0]!.edges.find((e) => e.from === "work" && e.to === "work_gate");
		expect(workToGate?.when).toBe("always");
		expect(workToGate?.whenInferred).toBe(true);
		expect("gateShorthand" in workToGate!).toBe(false);

		// 3) Rejects gate on target: "boss", { run }, and { join }
		expect(() =>
			normalizeCreateWfRequest({ target: "boss", goal: "Ship", gate: ["pnpm test"] }, { allowBossRoot: true }),
		).toThrow(/forbids.*gate/);
		expect(() =>
			normalizeCreateWfRequest({ nodes: { check: { run: ["echo ok"], gate: ["echo 2"] } } }, { allowBossRoot: true }),
		).toThrow(/cannot set gate on a \{ run \} node/);
		expect(() =>
			normalizeCreateWfRequest({ nodes: { j: { join: "all", gate: ["echo 2"] } } }, { allowBossRoot: true }),
		).toThrow(/cannot set gate on a \{ join \} node/);
	});

	it("preserves explicit pass/fail routing when expanding gate shorthand on a writer", () => {
		const norm = normalizeCreateWfRequest(
			{
				nodes: {
					build: { target: "w1", goal: "Build", gate: ["echo ok"] },
					success: { target: "r1", goal: "Success" },
					failure: { target: "r2", goal: "Failure" },
				},
				edges: ["build -> success (pass)", "build -> failure (fail)"],
			},
			{ allowBossRoot: true },
		);
		expect(norm.mode).toBe("graph");
		if (norm.mode !== "graph") return;
		expect(norm.edges).toEqual([
			"build_gate -> success (pass)",
			"build -> failure (fail)",
			{ from: "build", to: "build_gate", when: "pass", gateShorthand: true },
			{ from: "build_gate", to: "build", when: "fail", max: 2, gateShorthand: true },
		]);

		const [compiled] = compileWorkflowComponents(
			{ nodes: norm.nodes, edges: norm.edges ?? [] },
			compileOpts(),
		);
		expect(compiled).toBeDefined();
		const buildToGate = compiled!.edges.find((e) => e.from === "build" && e.to === "build_gate");
		expect(buildToGate?.when).toBe("pass");
		expect(buildToGate?.whenInferred).toBeUndefined();
		const buildToFailure = compiled!.edges.find((e) => e.from === "build" && e.to === "failure");
		expect(buildToFailure?.when).toBe("fail");
		expect(nodeRequiresExplicitVerdict(compiled!, compiled!.nodes.build)).toBe(true);
	});

	it("keeps writer verdict semantics when only an explicit pass edge exists", () => {
		const norm = normalizeCreateWfRequest(
			{
				nodes: {
					build: { target: "w1", goal: "Build", gate: ["echo ok"] },
					success: { target: "r1", goal: "Success" },
				},
				edges: ["build -> success (pass)"],
			},
			{ allowBossRoot: true },
		);
		expect(norm.mode).toBe("graph");
		if (norm.mode !== "graph") return;
		const [compiled] = compileWorkflowComponents(
			{ nodes: norm.nodes, edges: norm.edges ?? [] },
			compileOpts(),
		);
		expect(compiled).toBeDefined();
		const buildToGate = compiled!.edges.find((e) => e.from === "build" && e.to === "build_gate");
		expect(buildToGate?.when).toBe("pass");
		expect(nodeRequiresExplicitVerdict(compiled!, compiled!.nodes.build)).toBe(true);
	});

	it("rejects gated source-slice #ref edges that gate shorthand would retarget", () => {
		for (const edge of ["audit#F1 -> fix", { from: "audit", to: "fix", ref: "F1" }] as const) {
			expect(() =>
				normalizeCreateWfRequest(
					{
						nodes: {
							audit: { target: "r1", goal: "Audit", gate: ["echo ok"] },
							fix: { target: "w1", goal: "Fix" },
						},
						edges: [edge],
					},
					{ allowBossRoot: true },
				),
			).toThrow(/would invalidate source reference "#F1"/);
		}
	});

	it("preserves implicit shared max loop-group budget when rewriting grouped set-arrow edges", () => {
		const norm = normalizeCreateWfRequest(
			{
				nodes: {
					build: { target: "w1", goal: "Build", gate: ["echo ok"] },
					r1: { target: "r1", goal: "Review 1" },
					r2: { target: "r2", goal: "Review 2" },
				},
				edges: ["build -> {r1, r2} (max=2)", "{r1, r2} -> build (fail, max=2)"],
			},
			{ allowBossRoot: true },
		);
		expect(norm.mode).toBe("graph");
		if (norm.mode !== "graph") return;
		const [compiled] = compileWorkflowComponents(
			{ nodes: norm.nodes, edges: norm.edges ?? [] },
			compileOpts(),
		);
		expect(compiled).toBeDefined();
		const gateEdges = compiled!.edges.filter(
			(e) => e.from === "build_gate" && (e.to === "r1" || e.to === "r2"),
		);
		expect(gateEdges).toHaveLength(2);
		expect(gateEdges[0]!.loopGroup).toBeDefined();
		expect(gateEdges[1]!.loopGroup).toBe(gateEdges[0]!.loopGroup);
		expect(gateEdges.every((e) => e.max === 2 && e.when === "pass")).toBe(true);
		const backEdges = compiled!.edges.filter((e) => e.to === "build" && (e.from === "r1" || e.from === "r2"));
		expect(backEdges).toHaveLength(2);
		expect(backEdges[0]!.loopGroup).toBeDefined();
		expect(backEdges[1]!.loopGroup).toBe(backEdges[0]!.loopGroup);
		expect(backEdges.every((e) => e.max === 2 && e.when === "fail")).toBe(true);
		expect(gateEdges[0]!.loopGroup).not.toBe(backEdges[0]!.loopGroup);
	});

	it("keeps duplicate and overlapping grouped max rules idempotent after gate expansion", () => {
		const compile = (edges: string[]) => {
			const norm = normalizeCreateWfRequest(
				{
					nodes: {
						build: { target: "w1", goal: "Build", gate: ["echo ok"] },
						r1: { target: "r1", goal: "Review 1" },
						r2: { target: "r2", goal: "Review 2" },
						r3: { target: "e1", goal: "Review 3" },
					},
					edges,
				},
				{ allowBossRoot: true },
			);
			expect(norm.mode).toBe("graph");
			if (norm.mode !== "graph") throw new Error("expected graph mode");
			const [compiled] = compileWorkflowComponents(
				{ nodes: norm.nodes, edges: norm.edges ?? [] },
				compileOpts(),
			);
			expect(compiled).toBeDefined();
			return compiled!;
		};

		// Duplicate grouped rule: the duplicate is dropped and the surviving gate hops still share one budget.
		const duplicated = compile([
			"build -> {r1, r2} (max=2)",
			"build -> {r1, r2} (max=2)",
			"{r1, r2} -> build (fail, max=2)",
		]);
		const dupGateEdges = duplicated.edges.filter(
			(e) => e.from === "build_gate" && (e.to === "r1" || e.to === "r2"),
		);
		expect(dupGateEdges).toHaveLength(2);
		expect(dupGateEdges[0]!.loopGroup).toBeDefined();
		expect(dupGateEdges[1]!.loopGroup).toBe(dupGateEdges[0]!.loopGroup);
		expect(dupGateEdges.every((e) => e.max === 2 && e.when === "pass")).toBe(true);
		const dupBackEdges = duplicated.edges.filter(
			(e) => e.to === "build" && (e.from === "r1" || e.from === "r2"),
		);
		expect(dupBackEdges).toHaveLength(2);
		expect(dupBackEdges[0]!.loopGroup).toBe(dupBackEdges[1]!.loopGroup);
		expect(dupGateEdges[0]!.loopGroup).not.toBe(dupBackEdges[0]!.loopGroup);

		// Overlapping grouped rules: shared hop r2 is deduped, r1/r2 keep one shared group, lone r3 gets none.
		const overlapped = compile([
			"build -> {r1, r2} (max=2)",
			"build -> {r2, r3} (max=2)",
			"{r1, r2, r3} -> build (fail, max=2)",
		]);
		const overlapGateEdges = overlapped.edges.filter((e) => e.from === "build_gate" && e.to !== "build");
		expect(overlapGateEdges.map((e) => e.to).sort()).toEqual(["r1", "r2", "r3"]);
		const overlapR1 = overlapGateEdges.find((e) => e.to === "r1")!;
		const overlapR2 = overlapGateEdges.find((e) => e.to === "r2")!;
		const overlapR3 = overlapGateEdges.find((e) => e.to === "r3")!;
		expect(overlapR1.loopGroup).toBeDefined();
		expect(overlapR2.loopGroup).toBe(overlapR1.loopGroup);
		expect(overlapR3.loopGroup).toBeUndefined();
		expect(overlapR3.max).toBe(2);
		const overlapBackEdges = overlapped.edges.filter(
			(e) => e.to === "build" && (e.from === "r1" || e.from === "r2" || e.from === "r3"),
		);
		expect(overlapBackEdges).toHaveLength(3);
		expect(new Set(overlapBackEdges.map((e) => e.loopGroup)).size).toBe(1);
		expect(overlapBackEdges[0]!.loopGroup).not.toBe(overlapR1.loopGroup);
	});

	it("keeps explicit always cleanup edges on the agent when gate expansion is conditional", () => {
		const norm = normalizeCreateWfRequest(
			{
				nodes: {
					build: { target: "w1", goal: "Build", gate: ["echo ok"] },
					audit: { target: "r1", goal: "Audit" },
					s: { target: "r2", goal: "Success" },
					f: { target: "r2", goal: "Failure" },
				},
				edges: ["build -> audit (always)", "build -> s (pass)", "build -> f (fail)"],
			},
			{ allowBossRoot: true },
		);
		expect(norm.mode).toBe("graph");
		if (norm.mode !== "graph") return;
		expect(norm.edges).toContain("build -> audit (always)");
		expect(norm.edges).not.toContain("build_gate -> audit (always)");

		const [compiled] = compileWorkflowComponents(
			{ nodes: norm.nodes, edges: norm.edges ?? [] },
			compileOpts(),
		);
		expect(compiled).toBeDefined();
		const buildToAudit = compiled!.edges.find((e) => e.from === "build" && e.to === "audit");
		expect(buildToAudit?.when).toBe("always");
		expect(buildToAudit?.whenInferred).toBeUndefined();
		expect(compiled!.edges.some((e) => e.from === "build_gate" && e.to === "audit")).toBe(false);
		const buildToGate = compiled!.edges.find((e) => e.from === "build" && e.to === "build_gate");
		expect(buildToGate?.when).toBe("pass");
		const gateToSuccess = compiled!.edges.find((e) => e.from === "build_gate" && e.to === "s");
		expect(gateToSuccess?.when).toBe("pass");
		expect(compiled!.edges.find((e) => e.from === "build" && e.to === "f")?.when).toBe("fail");
	});
});
