/** Deterministic layered layout of the `k` pane Workflows graph (`src/tui/view/wf-layout.ts`). */

import { describe, expect, it } from "vitest";
import { layoutWorkflowGraph, WF_CARD_H, WF_CARD_MIN_W, wfNavigate } from "../../src/tui/view/wf-layout.js";
import { sampleWorkflow, wfEdge, wfNode } from "./_wf-fixtures.js";

const rectsOverlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
	a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("workflow graph layout", () => {
	it("ranks nodes left → right by longest forward path and ignores back edges", () => {
		const layout = layoutWorkflowGraph(sampleWorkflow(), "card");
		expect(layout.layers).toEqual([["scan-a", "scan-b"], ["plan"], ["impl"], ["test"], ["review"]]);
		const xs = ["scan-a", "plan", "impl", "test", "review"].map((id) => layout.boxes.get(id)!.x);
		expect([...xs].sort((a, b) => a - b)).toEqual(xs);
		expect(layout.cardW).toBeGreaterThanOrEqual(WF_CARD_MIN_W);
		for (const box of layout.boxes.values()) expect(box.h).toBe(WF_CARD_H);
	});

	it("centres a fan-in node between its predecessors and never overlaps cards", () => {
		const layout = layoutWorkflowGraph(sampleWorkflow(), "card");
		const a = layout.boxes.get("scan-a")!;
		const b = layout.boxes.get("scan-b")!;
		const plan = layout.boxes.get("plan")!;
		expect(plan.portY).toBe(Math.round((a.portY + b.portY) / 2));
		const boxes = [...layout.boxes.values()];
		for (let i = 0; i < boxes.length; i += 1) {
			for (let j = i + 1; j < boxes.length; j += 1) expect(rectsOverlap(boxes[i]!, boxes[j]!)).toBe(false);
		}
	});

	it("routes forward edges orthogonally into the target's left port and never through a card", () => {
		const layout = layoutWorkflowGraph(sampleWorkflow(), "card");
		for (const route of layout.routes) {
			for (let i = 1; i < route.points.length; i += 1) {
				const p = route.points[i - 1]!;
				const q = route.points[i]!;
				expect(p.x === q.x || p.y === q.y).toBe(true);
				// Every cell of the segment stays outside every card.
				const x0 = Math.min(p.x, q.x);
				const y0 = Math.min(p.y, q.y);
				const seg = { x: x0, y: y0, w: Math.abs(p.x - q.x) + 1, h: Math.abs(p.y - q.y) + 1 };
				for (const box of layout.boxes.values()) expect(rectsOverlap(seg, box)).toBe(false);
			}
			if (!route.back) {
				const edge = sampleWorkflow().edges[route.edge]!;
				const target = layout.boxes.get(edge.to)!;
				expect(route.arrow).toEqual({ x: target.x - 1, y: target.portY, dir: "right" });
			}
		}
	});

	it("attaches loop edges to bottom borders under the spanned layers and labels pass/fail edges", () => {
		const wf = sampleWorkflow();
		const layout = layoutWorkflowGraph(wf, "card");
		const loop = layout.routes.find((r) => r.back)!;
		const impl = layout.boxes.get("impl")!;
		const review = layout.boxes.get("review")!;
		// Both impl and review are bottom-most in their layers, so the loop drops under them and points up into impl.
		// Card ports sit on the clear right end of the bottom border (`w-2`), never inside the left-aligned state text.
		expect(loop.startDir).toBe("down");
		expect(loop.points[0]).toEqual({ x: review.x + review.w - 2, y: review.y + review.h });
		expect(loop.arrow).toEqual({ x: impl.x + impl.w - 2, y: impl.y + impl.h, dir: "up" });
		expect(loop.loopLabel?.y).toBe(impl.y + impl.h + 1);
		expect(loop.label).toEqual({ x: review.x + review.w - 1, y: review.y + review.h });
		// Pill density keeps centred bottom ports.
		const pill = layoutWorkflowGraph(wf, "pill");
		const pillLoop = pill.routes.find((r) => r.back)!;
		const pillImpl = pill.boxes.get("impl")!;
		expect(pillLoop.arrow.x).toBe(pillImpl.x + Math.floor(pillImpl.w / 2));
		const passRoute = layout.routes.find((r) => wf.edges[r.edge]!.when === "pass")!;
		expect(passRoute.label).toEqual({ x: passRoute.arrow.x - 1, y: passRoute.arrow.y });
		expect(layout.routes.find((r) => wf.edges[r.edge]!.when === "always")!.label).toBeUndefined();
	});

	it("falls back to side gutters when a loop endpoint has another node beneath it in the same layer", () => {
		const wf = sampleWorkflow({
			nodes: [wfNode("a1"), wfNode("a2"), wfNode("b1"), wfNode("b2")],
			edges: [
				wfEdge("a1", "b1"),
				wfEdge("a2", "b2"),
				wfEdge("b1", "a1", { when: "fail", back: true, max: 2 }),
			],
		});
		const layout = layoutWorkflowGraph(wf, "card");
		const loop = layout.routes.find((r) => r.back)!;
		const a1 = layout.boxes.get("a1")!;
		expect(loop.startDir).toBe("right");
		expect(loop.arrow).toEqual({ x: a1.x - 1, y: a1.y + a1.h - 1, dir: "right" });
		// Verify the side-routed loop still avoids every card.
		for (let i = 1; i < loop.points.length; i += 1) {
			const p = loop.points[i - 1]!;
			const q = loop.points[i]!;
			const seg = { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(p.x - q.x) + 1, h: Math.abs(p.y - q.y) + 1 };
			for (const box of layout.boxes.values()) expect(rectsOverlap(seg, box)).toBe(false);
		}
	});

	it("inserts waypoints for long edges so they bypass intermediate layers", () => {
		const wf = sampleWorkflow({
			nodes: [wfNode("a"), wfNode("b"), wfNode("c"), wfNode("d")],
			edges: [wfEdge("a", "b"), wfEdge("b", "c"), wfEdge("c", "d"), wfEdge("a", "d")],
		});
		const layout = layoutWorkflowGraph(wf, "card");
		expect(layout.layers).toEqual([["a"], ["b"], ["c"], ["d"]]);
		const skip = layout.routes.find((r) => wf.edges[r.edge]!.from === "a" && wf.edges[r.edge]!.to === "d")!;
		const d = layout.boxes.get("d")!;
		expect(skip.arrow.x).toBe(d.x - 1);
		// The skip edge must not share the main chain's row (it detours through its own slot).
		expect(skip.points.some((p) => p.y !== layout.boxes.get("a")!.portY)).toBe(true);
	});

	it("is deterministic and supports the compact pill density", () => {
		const a = layoutWorkflowGraph(sampleWorkflow(), "pill");
		const b = layoutWorkflowGraph(sampleWorkflow(), "pill");
		expect(JSON.stringify([...a.boxes.entries()])).toBe(JSON.stringify([...b.boxes.entries()]));
		expect(JSON.stringify(a.routes)).toBe(JSON.stringify(b.routes));
		for (const box of a.boxes.values()) expect(box.h).toBe(1);
		expect(a.width).toBeLessThan(layoutWorkflowGraph(sampleWorkflow(), "card").width);
	});

	it("keeps self-loop back edges (b -> b) as routed lanes in card and pill densities", () => {
		const wf = sampleWorkflow({
			nodes: [wfNode("b", { state: "failed", label: "builder" })],
			edges: [wfEdge("b", "b", { when: "fail", back: true, max: 2, runs: 1 })],
		});
		for (const density of ["card", "pill"] as const) {
			const layout = layoutWorkflowGraph(wf, density);
			expect(layout.routes).toHaveLength(1);
			const route = layout.routes[0]!;
			expect(route.back).toBe(true);
			expect(route.startDir).toBe("right");
			expect(route.label).toBeDefined();
			expect(route.loopLabel).toBeDefined();
			// Every segment, arrow and label anchor stays inside the reported canvas.
			const cells = [...route.points, route.arrow, ...(route.label ? [route.label] : []), ...(route.loopLabel ? [route.loopLabel] : [])];
			for (const c of cells) {
				expect(c.x).toBeGreaterThanOrEqual(0);
				expect(c.x).toBeLessThan(layout.width);
				expect(c.y).toBeGreaterThanOrEqual(0);
				expect(c.y).toBeLessThan(layout.height);
			}
			// The loop route never crosses the node card.
			for (let i = 1; i < route.points.length; i += 1) {
				const p = route.points[i - 1]!;
				const q = route.points[i]!;
				const seg = { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(p.x - q.x) + 1, h: Math.abs(p.y - q.y) + 1 };
				for (const box of layout.boxes.values()) expect(rectsOverlap(seg, box)).toBe(false);
			}
		}
	});

	it("treats a self-loop as a back edge even when the record omits back", () => {
		const wf = sampleWorkflow({
			nodes: [wfNode("b")],
			edges: [wfEdge("b", "b", { when: "fail", max: 2 })],
		});
		const layout = layoutWorkflowGraph(wf, "card");
		expect(layout.routes).toHaveLength(1);
		expect(layout.routes[0]!.back).toBe(true);
	});

	it("lays out isolated nodes and archived records without edges", () => {
		const layout = layoutWorkflowGraph(sampleWorkflow({ edges: [], hasTopology: false }), "card");
		expect(layout.layers).toEqual([["scan-a", "scan-b", "plan", "impl", "test", "review"]]);
		expect(layout.routes).toEqual([]);
	});

	it("navigates spatially across layers and within a layer", () => {
		const layout = layoutWorkflowGraph(sampleWorkflow(), "card");
		expect(wfNavigate(layout, undefined, "right")).toBe("scan-a");
		expect(wfNavigate(layout, "scan-a", "down")).toBe("scan-b");
		expect(wfNavigate(layout, "scan-b", "down")).toBe("scan-b");
		expect(wfNavigate(layout, "scan-b", "right")).toBe("plan");
		expect(wfNavigate(layout, "plan", "right")).toBe("impl");
		expect(wfNavigate(layout, "review", "right")).toBe("review");
		expect(wfNavigate(layout, "impl", "left")).toBe("plan");
	});

	it("memoizes layout results per (workflow, density) across frames", () => {
		const wf = sampleWorkflow();
		const card1 = layoutWorkflowGraph(wf, "card");
		const card2 = layoutWorkflowGraph(wf, "card");
		const pill1 = layoutWorkflowGraph(wf, "pill");
		const pill2 = layoutWorkflowGraph(wf, "pill");
		expect(card2).toBe(card1);
		expect(pill2).toBe(pill1);
		expect(pill1).not.toBe(card1);
	});

	it("orders bottom loop ports concentrically (0 crossing), shares one left return trunk per target, separates mixed gutters, and clears right exit tails", () => {
		const wf = sampleWorkflow({
			nodes: [
				wfNode("repair", { state: "running", label: "Min", isEntry: true }),
				wfNode("checks", { kind: "run", state: "waiting", label: "$ pnpm typecheck" }),
				wfNode("rows", { state: "waiting", readOnly: true, label: "Mira" }),
				wfNode("cost", { state: "waiting", readOnly: true, label: "Felix" }),
				wfNode("listingFinal", { state: "waiting", readOnly: true, label: "finalcheck", isOutput: true }),
				wfNode("costFinal", { state: "waiting", readOnly: true, label: "finalcheck", isOutput: true }),
			],
			edges: [
				wfEdge("repair", "checks"),
				wfEdge("checks", "repair", { when: "fail", back: true, max: 3, runs: 0 }),
				wfEdge("checks", "rows", { when: "pass" }),
				wfEdge("checks", "cost", { when: "pass" }),
				wfEdge("rows", "repair", { when: "fail", back: true, max: 5, runs: 0 }),
				wfEdge("cost", "repair", { when: "fail", back: true, max: 5, runs: 0 }),
				wfEdge("rows", "listingFinal", { when: "pass" }),
				wfEdge("rows", "costFinal", { when: "pass" }),
				wfEdge("cost", "listingFinal", { when: "pass" }),
				wfEdge("cost", "costFinal", { when: "pass" }),
				wfEdge("listingFinal", "repair", { when: "fail", back: true, max: 5, runs: 0 }),
				wfEdge("costFinal", "repair", { when: "fail", back: true, max: 5, runs: 0 }),
			],
		});
		const layout = layoutWorkflowGraph(wf, "card");
		const routeOf = (from: string, to: string) =>
			layout.routes.find((r) => wf.edges[r.edge]!.from === from && wf.edges[r.edge]!.to === to)!;

		// 1) Bottom incoming ports on `repair`: bottom-dropping `cost -> repair` (span 2) claims the inner lane and
		// second bottom port ahead of upper `rows -> repair`, sitting strictly left of `checks -> repair` (0 crossing).
		const checksBack = routeOf("checks", "repair");
		const costBack = routeOf("cost", "repair");
		expect(checksBack.arrow.dir).toBe("up");
		expect(costBack.arrow.dir).toBe("up");
		expect(costBack.loopLabel!.y).toBeGreaterThan(checksBack.loopLabel!.y);
		expect(costBack.arrow.x).toBeLessThan(checksBack.arrow.x);

		// 2) Overflowing left-side returns (`rows`, `listingFinal`, `costFinal` -> `repair`) share one single vertical trunk X
		const rowsBack = routeOf("rows", "repair");
		const listingBack = routeOf("listingFinal", "repair");
		const costFinalBack = routeOf("costFinal", "repair");
		expect(rowsBack.arrow.dir).toBe("right");
		const leftTrunkXs = new Set([
			rowsBack.points.at(-2)!.x,
			listingBack.points.at(-2)!.x,
			costFinalBack.points.at(-2)!.x,
		]);
		expect(leftTrunkXs.size).toBe(1);

		// 3) `listingFinal -> repair` vertical drop clears the 5-col converging exit collector (`─╮` / `├─▶┃` / `─╯`)
		const costFinalBox = layout.boxes.get("costFinal")!;
		const listingDropX = listingBack.points[1]!.x;
		expect(listingDropX).toBeGreaterThanOrEqual(costFinalBox.x + costFinalBox.w + 6);

		// 4) `rows -> repair` drop channel in the mixed gutter sits at least 2 columns right of the rightmost forward trunk
		const fwdRowsToCostFinal = routeOf("rows", "costFinal");
		const fwdCostToListingFinal = routeOf("cost", "listingFinal");
		const maxFwdTrunkX = Math.max(fwdRowsToCostFinal.points[1]!.x, fwdCostToListingFinal.points[1]!.x);
		const rowsDropX = rowsBack.points[1]!.x;
		expect(rowsDropX - maxFwdTrunkX).toBeGreaterThanOrEqual(2);
	});

	it("stacks bottom-dropping loop lanes inside equal-span side-gutter loops so drops and ✗ labels never cross another lane", () => {
		const wf = sampleWorkflow({
			nodes: [
				wfNode("work", { state: "done", label: "kai", isEntry: true }),
				wfNode("reviewQiu", { state: "passed", label: "qiu", readOnly: true, isOutput: true }),
				wfNode("reviewLan", { state: "passed", label: "lan", readOnly: true, isOutput: true }),
				wfNode("gate", { kind: "run", state: "passed", label: "$ node check.mjs", run: ["node check.mjs"], isOutput: true }),
			],
			edges: [
				wfEdge("work", "reviewQiu", { token: "fired", runs: 1 }),
				wfEdge("work", "reviewLan", { token: "fired", runs: 1 }),
				wfEdge("work", "gate", { token: "fired", runs: 1 }),
				wfEdge("reviewQiu", "work", { when: "fail", back: true, max: 2 }),
				wfEdge("reviewLan", "work", { when: "fail", back: true, max: 2 }),
				wfEdge("gate", "work", { when: "fail", back: true, max: 2 }),
			],
		});
		const layout = layoutWorkflowGraph(wf, "card");
		const routeOf = (from: string, to: string) =>
			layout.routes.find((r) => wf.edges[r.edge]!.from === from && wf.edges[r.edge]!.to === to)!;
		const gateBack = routeOf("gate", "work");
		const qiuBack = routeOf("reviewQiu", "work");
		const lanBack = routeOf("reviewLan", "work");
		// Bottom-most `gate` drops directly from its bottom border into the innermost lane; `reviewQiu` and `reviewLan`
		// stack strictly outward beneath it so none of their horizontal lanes cut across `gate`'s drop or `✗` label.
		expect(gateBack.startDir).toBe("down");
		expect(gateBack.loopLabel!.y).toBeLessThan(qiuBack.loopLabel!.y);
		expect(qiuBack.loopLabel!.y).toBeLessThan(lanBack.loopLabel!.y);
		expect(gateBack.label!.y).toBeLessThan(gateBack.loopLabel!.y);
	});
});
