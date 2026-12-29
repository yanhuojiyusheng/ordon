/** Canvas drawing of the `k` pane Workflows graph (`src/tui/view/wf-draw.ts`). */

import { describe, expect, it } from "vitest";
import { Canvas } from "../../src/tui/view/canvas.js";
import { createPalette } from "../../src/tui/view/palette.js";
import type { ViewWorkflow } from "../../src/tui/view/types.js";
import { drawWfLegend, drawWorkflowGraph, routeCells, wfClock, wfNodeVisual } from "../../src/tui/view/wf-draw.js";
import { drawWorkflowsOverview } from "../../src/tui/view/wf-overview.js";
import { layoutWorkflowGraph, type WfDensity } from "../../src/tui/view/wf-layout.js";
import { fakeTheme } from "./_view-helpers.js";
import { sampleWorkflow, wfEdge, wfNode } from "./_wf-fixtures.js";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+$/, "");
const NOW = 1_700_000_900_000;

function drawSingleCard(id: string) {
	const wf = sampleWorkflow({ nodes: [wfNode(id, { state: "done", label: "x" })], edges: [] });
	const layout = layoutWorkflowGraph(wf, "card");
	const canvas = new Canvas(layout.width + 2, layout.height + 2);
	const palette = createPalette(fakeTheme(), false, "en");
	drawWorkflowGraph(canvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
		palette,
		lang: "en",
		now: NOW,
		motion: false,
	});
	return { lines: canvas.toLines().map(strip), layout };
}

function draw(density: WfDensity, ascii = false, motion = false) {
	const wf = sampleWorkflow({
		nodes: sampleWorkflow().nodes.map((n) => (n.id === "impl" ? { ...n, startedAt: NOW - 252_000 } : n)),
	});
	const layout = layoutWorkflowGraph(wf, density);
	const canvas = new Canvas(layout.width + 2, layout.height + 2);
	const palette = createPalette(fakeTheme(), ascii, "en");
	drawWorkflowGraph(canvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
		palette,
		lang: "en",
		now: NOW,
		motion,
		selectedId: "impl",
	});
	return { lines: canvas.toLines().map(strip), raw: canvas.toLines(), layout, wf };
}

describe("workflow graph drawing", () => {
	it("draws state-coded cards, outcome labels, joints, entry/exit markers and the bottom loop lane", () => {
		const { lines } = draw("card");
		const text = lines.join("\n");
		expect(text).toContain("╭ ✓ scan-a");
		expect(text).toContain("┏ ● impl"); // running → heavy border
		expect(text).toContain("┌ ○ test"); // run node → square corners
		expect(text).toContain("╭ ○ review"); // waiting agent node keeps rounded corners
		expect(text).toContain("$ pnpm check");
		expect(text).toContain("04:12 ×2"); // running clock + activations
		expect(text).toContain("✓▶"); // pass edge label right before the arrow
		expect(text).toContain("↺ 1/3"); // loop counter on the lane
		expect(text).toContain("▲"); // upward loop entry arrow under impl
		expect(text).toContain("╎✗"); // fail label under review
		expect(text).toContain("├─▶┃"); // pixel-aligned external exit tail on terminal output node
		expect(text).toContain("▸│ xiaozhou"); // entry marker left of layer-0 entry node
		expect(text).toMatch(/ro ├─╮/); // fork joint on the source border
		expect(text).toMatch(/├─▶│ laoxu/); // fan-in joins into one arrow
	});

	it("renders full node ids at 7 and 9 columns and with wide CJK glyphs without ellipsis", () => {
		for (const [id, expectedW] of [
			["abcdefg", 13],
			["implement", 15],
			["审查节点", 14],
		] as const) {
			const { lines, layout } = drawSingleCard(id);
			expect(layout.boxes.get(id)!.w).toBe(expectedW);
			expect(lines.join("\n")).toContain(`╭ ✓ ${id} ╮`);
			expect(lines.join("\n")).not.toContain("…");
		}
	});

	it("draws a self-loop (b -> b) with its loop counter and outcome label inside the canvas", () => {
		for (const density of ["card", "pill"] as const) {
			const wf = sampleWorkflow({
				nodes: [wfNode("b", { state: "failed", label: "builder" })],
				edges: [wfEdge("b", "b", { when: "fail", back: true, max: 2, runs: 1 })],
			});
			const layout = layoutWorkflowGraph(wf, density);
			const route = layout.routes[0]!;
			const canvas = new Canvas(layout.width, layout.height);
			const palette = createPalette(fakeTheme(), false, "en");
			drawWorkflowGraph(canvas, wf, layout, { x: 0, y: 0, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
			});
			const text = canvas.toLines().map(strip).join("\n");
			expect(text).toContain("↺ 1/2");
			expect(canvas.getChar(route.label!.x, route.label!.y)).toBe("✗");
			expect(canvas.getChar(route.arrow.x, route.arrow.y)).toBe("▶");
			// Route cells and the loop label fit entirely within the canvas.
			for (const c of routeCells(route)) {
				expect(c.x).toBeGreaterThanOrEqual(0);
				expect(c.x).toBeLessThan(layout.width);
				expect(c.y).toBeGreaterThanOrEqual(0);
				expect(c.y).toBeLessThan(layout.height);
			}
		}
	});

	it("draws distinct outcome labels for pass and fail self-loops on the same node", () => {
		for (const density of ["card", "pill"] as const) {
			const wf = sampleWorkflow({
				nodes: [wfNode("a", { state: "failed", label: "builder" })],
				edges: [
					wfEdge("a", "a", { when: "pass", back: true, max: 1, runs: 1 }),
					wfEdge("a", "a", { when: "fail", back: true, max: 2, runs: 1 }),
				],
			});
			const layout = layoutWorkflowGraph(wf, density);
			const passRoute = layout.routes.find((r) => wf.edges[r.edge]!.when === "pass")!;
			const failRoute = layout.routes.find((r) => wf.edges[r.edge]!.when === "fail")!;
			expect(passRoute.label).toBeDefined();
			expect(failRoute.label).toBeDefined();
			expect(passRoute.label).not.toEqual(failRoute.label);
			const box = layout.boxes.get("a")!;
			for (const route of [passRoute, failRoute]) {
				const label = route.label!;
				expect(label.x).toBeGreaterThanOrEqual(0);
				expect(label.x).toBeLessThan(layout.width);
				expect(label.y).toBeGreaterThanOrEqual(0);
				expect(label.y).toBeLessThan(layout.height);
				expect(label.x >= box.x + box.w || label.x < box.x || label.y < box.y || label.y >= box.y + box.h).toBe(true);
			}

			const canvas = new Canvas(layout.width, layout.height);
			const palette = createPalette(fakeTheme(), false, "en");
			drawWorkflowGraph(canvas, wf, layout, { x: 0, y: 0, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
			});
			const text = canvas.toLines().map(strip).join("\n");
			expect(text).toContain("✓");
			expect(text).toContain("✗");
			expect(canvas.getChar(passRoute.label!.x, passRoute.label!.y)).toBe("✓");
			expect(canvas.getChar(failRoute.label!.x, failRoute.label!.y)).toBe("✗");
		}
	});

	it("renders a one-row pill density", () => {
		const { lines } = draw("pill");
		const text = lines.join("\n");
		expect(text).toContain("├─▶⟨✓plan⟩");
		expect(text).toContain("⟨●impl ×2⟩");
		expect(text).toContain("⟨○$test⟩─✓▶⟨○review⇥⟩");
		expect(text).toContain("↺ 1/3");
		expect(text).toContain("▲");
	});

	it("stays pure ASCII when the view runs in ascii mode", () => {
		for (const density of ["card", "pill"] as const) {
			const { lines } = draw(density, true);
			for (const line of lines) expect(line).toMatch(/^[\x20-\x7e]*$/);
		}
	});

	it("highlights the selected node title and animates a flow dot only with motion on", () => {
		const still = draw("card");
		expect(still.raw.join("\n")).toContain("\x1b[7m"); // inverse title on the selected node
		expect(still.lines.join("\n")).not.toContain("•");
		const moving = draw("card", false, true);
		expect(moving.lines.join("\n")).toContain("•");
	});

	it("clips to the viewport and honours the pan offset", () => {
		const wf = sampleWorkflow();
		const layout = layoutWorkflowGraph(wf, "card");
		const canvas = new Canvas(30, 6);
		const palette = createPalette(fakeTheme(), false, "en");
		drawWorkflowGraph(canvas, wf, layout, { x: 2, y: 1, w: 20, h: 4 }, { x: layout.boxes.get("impl")!.x, y: 0 }, {
			palette,
			lang: "en",
			now: NOW,
			motion: false,
		});
		const lines = canvas.toLines().map(strip);
		expect(lines[0]).toBe("");
		expect(lines[5]).toBe("");
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(22);
		expect(lines.join("\n")).toContain("impl");
	});

	it("walks route cells from the source exit up to (not including) the arrow", () => {
		const { layout } = draw("card");
		for (const route of layout.routes) {
			const cells = routeCells(route);
			expect(cells[0]).toEqual(route.points[0]);
			expect(cells.some((c) => c.x === route.arrow.x && c.y === route.arrow.y)).toBe(false);
		}
		expect(wfClock(252_000)).toBe("04:12");
		expect(wfClock(3_725_000)).toBe("1:02:05");
	});

	it("widens adjacent-layer gutters so every forward max-bounded edge renders its runs/max label", () => {
		const renderText = (wf: ReturnType<typeof sampleWorkflow>, density: "card" | "pill" = "card") => {
			const layout = layoutWorkflowGraph(wf, density);
			const canvas = new Canvas(layout.width + 2, layout.height + 2);
			const palette = createPalette(fakeTheme(), false, "en");
			drawWorkflowGraph(canvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
			});
			return canvas.toLines().map(strip).join("\n");
		};

		// Overlapping dual-loop graph: both the long-span `test -> fix (0/3)` and the adjacent-layer `review -> fix (1/2)` must show their bounds.
		const dualLoop = sampleWorkflow({
			nodes: [
				wfNode("work", { state: "done", isEntry: true }),
				wfNode("test", { kind: "run", state: "passed", label: "$ node --test" }),
				wfNode("review", { state: "failed", readOnly: true, label: "wen", isOutput: true }),
				wfNode("fix", { state: "running", label: "kai" }),
			],
			edges: [
				wfEdge("work", "test"),
				wfEdge("test", "review", { when: "pass" }),
				wfEdge("test", "fix", { when: "fail", max: 3, runs: 0 }),
				wfEdge("review", "fix", { when: "fail", max: 2, runs: 1 }),
				wfEdge("fix", "test", { when: "always", back: true, runs: 1 }),
			],
		});
		for (const density of ["card", "pill"] as const) {
			const text = renderText(dualLoop, density);
			expect(text, `${density}: long-span test -> fix bound must render`).toContain("0/3");
			expect(text, `${density}: adjacent-layer review -> fix bound must render`).toContain("1/2");
		}

		// Straight single-hop forward bounded edge (`test -> fix (fail, max=3)`).
		const straightLoop = sampleWorkflow({
			nodes: [
				wfNode("test", { kind: "run", state: "failed", label: "$ test", isEntry: true }),
				wfNode("fix", { state: "waiting", label: "kai" }),
			],
			edges: [
				wfEdge("test", "fix", { when: "fail", max: 3, runs: 1 }),
				wfEdge("fix", "test", { when: "always", back: true, runs: 1 }),
			],
		});
		expect(renderText(straightLoop)).toContain("1/3");

		// Fan-out adjacent-layer forward bounded edge (`test` splits directly into `review` and `fix`).
		const fanOutLoop = sampleWorkflow({
			nodes: [
				wfNode("test", { kind: "run", state: "failed", label: "$ test", isEntry: true }),
				wfNode("review", { state: "waiting", readOnly: true, label: "wen", isOutput: true }),
				wfNode("fix", { state: "waiting", label: "kai" }),
			],
			edges: [
				wfEdge("test", "review", { when: "pass" }),
				wfEdge("test", "fix", { when: "fail", max: 4, runs: 2 }),
				wfEdge("fix", "test", { when: "always", back: true, runs: 2 }),
			],
		});
		expect(renderText(fanOutLoop)).toContain("2/4");
	});

	it("highlights queued gates in warning dashed style with live queue position and wait timer, and shows running gate clock", () => {
		const queuedWf = sampleWorkflow({
			nodes: [
				wfNode("work", { state: "done", isEntry: true }),
				wfNode("test", {
					kind: "run",
					state: "running",
					label: "$ pnpm unit",
					gateQueuePos: 1,
					gateQueuedAt: NOW - 65_000,
				}),
			],
			edges: [wfEdge("work", "test", { token: "fired", runs: 1 })],
		});
		const qVis = wfNodeVisual(queuedWf.nodes[1]!);
		expect(qVis).toEqual({ color: "warning", bold: true, dim: false, border: "dashed" });

		const layout = layoutWorkflowGraph(queuedWf, "card");
		const canvasZh = new Canvas(layout.width + 2, layout.height + 2);
		drawWorkflowGraph(canvasZh, queuedWf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "zh"),
			lang: "zh",
			now: NOW,
			motion: true,
		});
		const zhText = canvasZh.toLines().map(strip).join("\n");
		expect(zhText).toContain("◌ test");
		expect(zhText).toContain("排队#1 01:05");

		const canvasEn = new Canvas(layout.width + 2, layout.height + 2);
		drawWorkflowGraph(canvasEn, queuedWf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "en"),
			lang: "en",
			now: NOW,
			motion: false,
		});
		expect(canvasEn.toLines().map(strip).join("\n")).toContain("Q#1 01:05");

		// Pill density shows queued icon + FIFO slot number.
		const pillLayout = layoutWorkflowGraph(queuedWf, "pill");
		const canvasPill = new Canvas(pillLayout.width + 2, pillLayout.height + 2);
		drawWorkflowGraph(canvasPill, queuedWf, pillLayout, { x: 1, y: 1, w: pillLayout.width, h: pillLayout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "zh"),
			lang: "zh",
			now: NOW,
			motion: false,
		});
		expect(canvasPill.toLines().map(strip).join("\n")).toContain("⟨◌$test #1⟩");

		// Actively running gate shows live mm:ss execution clock.
		const runningGateWf = sampleWorkflow({
			nodes: [
				wfNode("work", { state: "done", isEntry: true }),
				wfNode("test", {
					kind: "run",
					state: "running",
					label: "$ pnpm unit",
					startedAt: NOW - 125_000,
				}),
			],
			edges: [wfEdge("work", "test", { token: "fired", runs: 1 })],
		});
		const runLayout = layoutWorkflowGraph(runningGateWf, "card");
		const canvasRun = new Canvas(runLayout.width + 2, runLayout.height + 2);
		drawWorkflowGraph(canvasRun, runningGateWf, runLayout, { x: 1, y: 1, w: runLayout.width, h: runLayout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "zh"),
			lang: "zh",
			now: NOW,
			motion: false,
		});
		expect(canvasRun.toLines().map(strip).join("\n")).toContain("02:05");
	});

	it("animates ONLY the triggering loop back-edge (and never stale left forward edges or other back-edges) on loop re-entry", () => {
		const wf = sampleWorkflow({
			nodes: [
				wfNode("rows", { state: "done", readOnly: true, label: "luca", isEntry: true }),
				wfNode("cost", { state: "done", readOnly: true, label: "Evan", isEntry: true }),
				wfNode("fix", {
					state: "running",
					label: "Min",
					activations: 3,
					startedAt: NOW - 110_000,
					enteredVia: "verdict",
					enteredViaEdgeId: "e-verdict-fix",
				}),
				wfNode("gate", { kind: "run", state: "waiting", label: "$ pnpm check", activations: 2 }),
				wfNode("ui", { state: "waiting", readOnly: true, label: "finalcheck", activations: 2 }),
				wfNode("verdict", { state: "waiting", readOnly: true, label: "finalcheck", activations: 2, isOutput: true }),
			],
			edges: [
				wfEdge("rows", "fix", { id: "e-rows-fix", token: "fired", runs: 1 }),
				wfEdge("cost", "fix", { id: "e-cost-fix", token: "fired", runs: 1 }),
				wfEdge("fix", "gate", { id: "e-fix-gate", token: "none", runs: 2 }),
				wfEdge("gate", "ui", { id: "e-gate-ui", when: "pass", token: "none", runs: 2 }),
				// Earlier back-edge still marked fired from a previous iteration must NOT animate when verdict triggered this run.
				wfEdge("gate", "fix", { id: "e-gate-fix", when: "fail", back: true, max: 3, token: "fired", runs: 1 }),
				wfEdge("ui", "verdict", { id: "e-ui-verdict", token: "none", runs: 2 }),
				wfEdge("verdict", "fix", { id: "e-verdict-fix", when: "fail", back: true, max: 3, token: "fired", runs: 2 }),
			],
		});
		const layout = layoutWorkflowGraph(wf, "card");
		const fwdCellKeys = new Set<string>();
		const gateBackKeys = new Set<string>();
		const verdictBackKeys = new Set<string>();
		for (const route of layout.routes) {
			const edge = wf.edges[route.edge]!;
			const target =
				edge.id === "e-verdict-fix"
					? verdictBackKeys
					: edge.id === "e-gate-fix"
						? gateBackKeys
						: !route.back && edge.to === "fix"
							? fwdCellKeys
							: undefined;
			if (!target) continue;
			for (const c of routeCells(route)) target.add(`${c.x},${c.y}`);
		}

		expect(gateBackKeys.size).toBeGreaterThan(0);
		expect(verdictBackKeys.size).toBeGreaterThan(24);
		// Sample across a full pulse stride to verify dots ONLY ever land on `verdict -> fix` and never clobber `↺ 2/3`.
		let sawBackDot = false;
		for (let step = 0; step < 24; step += 1) {
			const canvas = new Canvas(layout.width + 2, layout.height + 2);
			drawWorkflowGraph(canvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette: createPalette(fakeTheme(), false, "en"),
				lang: "en",
				now: NOW + step * 90,
				motion: true,
			});
			const rendered = canvas.toLines().map(strip).join("\n");
			expect(rendered).toContain("↺ 2/3");
			for (let y = 0; y < layout.height; y += 1) {
				for (let x = 0; x < layout.width; x += 1) {
					if (canvas.getChar(x + 1, y + 1) !== "•") continue;
					const k = `${x},${y}`;
					expect(fwdCellKeys.has(k), `stale forward edge must not pulse at ${k}`).toBe(false);
					expect(verdictBackKeys.has(k), `dot at ${k} must lie on triggering verdict -> fix back-edge`).toBe(true);
					sawBackDot = true;
				}
			}
		}
		expect(sawBackDot).toBe(true);
	});

	it("converges stacked terminal output nodes into one shared exit collector (─╮ / ├─▶┃ / ─╯) clear of upper back-edges", () => {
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
		const canvas = new Canvas(layout.width + 2, layout.height + 2);
		drawWorkflowGraph(canvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "en"),
			lang: "en",
			now: NOW,
			motion: false,
		});
		const rendered = canvas.toLines().map(strip).join("\n");
		const tipMatches = rendered.match(/├─▶┃/g) ?? [];
		expect(tipMatches.length, `listingFinal and costFinal must converge into one shared ├─▶┃ exit bus:\n${rendered}`).toBe(1);
		expect(rendered, rendered).toContain("├─╮");
		expect(rendered, rendered).toContain("├─╯");
		expect(rendered, rendered).not.toContain("──⇥");
	});

	it("renders pool nodes with distinct double-line frames (╔═╗/║/╚═╝), ⊞ pool badges, double-border edge joints, queued timers, and pill markers", () => {
		const wf = sampleWorkflow({
			nodes: [
				wfNode("work", { state: "done", label: "Min", isEntry: true }),
				wfNode("queuedPool", {
					state: "running",
					label: "finalcheck",
					pool: "finalcheck",
					poolQueued: true,
					poolQueuedAt: NOW - 45_000,
					readOnly: true,
				}),
				wfNode("claimedPool", {
					state: "running",
					label: "Evan",
					pool: "finalcheck",
					executor: "exp1",
					startedAt: NOW - 70_000,
					readOnly: true,
					isOutput: true,
				}),
				wfNode("waitPool", {
					state: "waiting",
					label: "finalcheck",
					pool: "finalcheck",
					readOnly: true,
					isOutput: true,
				}),
			],
			edges: [
				wfEdge("work", "queuedPool", { token: "fired", runs: 1 }),
				wfEdge("work", "claimedPool", { token: "fired", runs: 1 }),
				wfEdge("queuedPool", "waitPool", { when: "pass" }),
				wfEdge("waitPool", "work", { when: "fail", back: true, max: 3, runs: 0 }),
			],
		});

		// All pool states use the distinct `double` border (never collapsing into ordinary rounded/dashed/heavy cards).
		expect(wfNodeVisual(wf.nodes[1]!)).toEqual({ color: "warning", bold: true, dim: false, border: "double" });
		expect(wfNodeVisual(wf.nodes[2]!)).toEqual({ color: "accent", bold: true, dim: false, border: "double" });
		expect(wfNodeVisual(wf.nodes[3]!)).toEqual({ color: "muted", bold: false, dim: false, border: "double" });

		const layout = layoutWorkflowGraph(wf, "card");
		const canvasZh = new Canvas(layout.width + 2, layout.height + 2);
		drawWorkflowGraph(canvasZh, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "zh"),
			lang: "zh",
			now: NOW,
			motion: false,
		});
		const zhRendered = canvasZh.toLines().map(strip).join("\n");
		// Double-line corners & sides distinguish pool nodes from single-member `╭─╮` cards.
		expect(zhRendered).toContain("╔");
		expect(zhRendered).toContain("╗");
		expect(zhRendered).toContain("╚");
		expect(zhRendered).toContain("╝");
		expect(zhRendered).toContain("║");
		// Double-line right/bottom edge joints (`╟` on exit / forward edge, `╤` on bottom back-edge).
		expect(zhRendered).toContain("╟─▶┃");
		expect(zhRendered).toContain("╤");
		// Pool icon `⊞` appears on both unclaimed (`finalcheck`) and claimed (`Evan`) pool cards.
		expect(zhRendered).toContain("⊞ finalcheck");
		expect(zhRendered).toContain("⊞ Evan");
		// Queued pool shows amber queued icon + live wait clock; claimed pool shows execution clock.
		expect(zhRendered).toContain("◌ queuedPool");
		expect(zhRendered).toContain("排队 00:45");
		expect(zhRendered).toContain("01:10");

		// Pill density prefixes pool nodes with `⊞` (`⟨◌⊞queuedPool⟩`, `⟨●⊞claimedPool⇥⟩`, `⟨○⊞waitPool⇥⟩`).
		const pillLayout = layoutWorkflowGraph(wf, "pill");
		const pillCanvas = new Canvas(pillLayout.width + 2, pillLayout.height + 2);
		drawWorkflowGraph(pillCanvas, wf, pillLayout, { x: 1, y: 1, w: pillLayout.width, h: pillLayout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "en"),
			lang: "en",
			now: NOW,
			motion: false,
		});
		const pillRendered = pillCanvas.toLines().map(strip).join("\n");
		expect(pillRendered).toContain("⟨◌⊞queuedPool⟩");
		expect(pillRendered).toContain("⟨●⊞claimedPool⇥⟩");
		expect(pillRendered).toContain("⟨○⊞waitPool⇥⟩");

		// ASCII mode stays strictly pure ASCII with `[P]` pool badge.
		const asciiCanvas = new Canvas(layout.width + 2, layout.height + 2);
		drawWorkflowGraph(asciiCanvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), true, "en"),
			lang: "en",
			now: NOW,
			motion: false,
		});
		const asciiLines = asciiCanvas.toLines().map(strip);
		expect(asciiLines.join("\n")).toContain("[P] finalch.");
		expect(asciiLines.join("\n")).toContain("[P] Evan");
		for (const line of asciiLines) {
			expect(line).toMatch(/^[\x20-\x7e]*$/);
		}
	});

	it("renders running manager/member nodes in waiting state and waiting manager hubs with gray dashed 900ms blinking matching downstream waiting nodes", () => {
		const waitingMgrNode = {
			id: "step",
			kind: "agent" as const,
			state: "running" as const,
			label: "ning",
			executor: "ning",
			role: "manager",
			activations: 1,
			startedAt: 0,
			memberWaiting: true,
			memberWaitSince: 0,
			isEntry: true,
			isOutput: true,
		};
		expect(wfNodeVisual(waitingMgrNode)).toEqual({ color: "muted", bold: false, dim: false, border: "dashed" });

		const wf: ViewWorkflow = {
			id: "wf-mgr",
			name: "Dept work",
			owner: "boss",
			ownerLabel: "boss",
			ownerDepartment: "",
			status: "running",
			live: true,
			round: 1,
			reworkCount: 0,
			contributors: [],
			nodes: [waitingMgrNode],
			edges: [],
			hasTopology: true,
			createdAt: 0,
			updatedAt: 0,
		};
		const layout = layoutWorkflowGraph(wf, "card");
		const palette = createPalette(fakeTheme(), false, "zh");
		const drawAt = (now: number) => {
			const c = new Canvas(layout.width + 2, layout.height + 2);
			drawWorkflowGraph(c, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "zh",
				now,
				motion: true,
			});
			return c;
		};
		const c0 = drawAt(0);
		const c900 = drawAt(900);
		const plain0 = c0.toLines().map(strip).join("\n");
		expect(plain0).toContain("○ step");
		expect(plain0).toContain("等待");
		expect(plain0).not.toContain("…");
		expect(plain0).toContain("╭");
		expect(plain0).toContain("┄");
		// Border style is muted gray, blinking dim off at t=0 and dim on at t=900ms.
		const box = layout.boxes.get("step")!;
		expect(c0.getStyle(1 + box.x, 1 + box.y)?.fg).toBe(palette.style("muted").fg);
		expect(c0.getStyle(1 + box.x, 1 + box.y)?.dim).toBeFalsy();
		expect(c900.getStyle(1 + box.x, 1 + box.y)?.fg).toBe(palette.style("muted").fg);
		expect(c900.getStyle(1 + box.x, 1 + box.y)?.dim).toBe(true);

		// Global overview `manager_hub` (standalone manager-owned running workflow) also blinks in gray dashed when waiting,
		// and switches back to active accent solid when the manager is actively running.
		const subWf: ViewWorkflow = {
			id: "wf-sub",
			name: "Sub work",
			owner: "yuan",
			ownerLabel: "yuan",
			ownerDepartment: "history",
			status: "running",
			live: true,
			round: 1,
			reworkCount: 0,
			contributors: [],
			nodes: [
				{
					id: "work",
					kind: "agent",
					state: "running",
					label: "kai",
					executor: "kai",
					role: "worker",
					activations: 1,
					startedAt: 0,
					isEntry: true,
					isOutput: true,
				},
			],
			edges: [],
			hasTopology: true,
			createdAt: 0,
			updatedAt: 0,
		};
		const renderOverview = (now: number, yuanState: "waiting" | "running") => {
			const c = new Canvas(100, 14);
			drawWorkflowsOverview(c, [subWf], { x: 0, y: 0, w: 100, h: 14 }, {
				palette,
				lang: "zh",
				now,
				motion: true,
				state: { cursor: 0, focus: "graph", overview: true },
				memberStates: new Map([["yuan", yuanState], ["kai", "running"]]),
			});
			return c;
		};
		const ovWait0 = renderOverview(0, "waiting");
		const ovWait900 = renderOverview(900, "waiting");
		const ovRun0 = renderOverview(0, "running");
		expect(ovWait0.toLines().map(strip).join("\n")).toContain("○ yuan");
		expect(ovRun0.toLines().map(strip).join("\n")).toContain("● yuan");
		// Locate the `yuan` hub box top-left corner (`╭`) on the row containing `yuan`.
		const findYuanBorder = (c: Canvas) => {
			const lines = c.toLines().map(strip);
			const y = lines.findIndex((l) => l.includes("yuan"));
			const x = lines[y]!.indexOf("╭");
			return c.getStyle(x, y);
		};
		expect(findYuanBorder(ovWait0)?.fg).toBe(palette.style("muted").fg);
		expect(findYuanBorder(ovWait0)?.dim).toBeFalsy();
		expect(findYuanBorder(ovWait900)?.fg).toBe(palette.style("muted").fg);
		expect(findYuanBorder(ovWait900)?.dim).toBe(true);
		expect(findYuanBorder(ovRun0)?.fg).toBe(palette.style("accent").fg);
	});

	it("draws a border joint where global-overview connectors leave the Boss root card", () => {
		for (const ascii of [false, true]) {
			const palette = createPalette(fakeTheme(), ascii, "en");
			const c = new Canvas(140, 16);
			drawWorkflowsOverview(c, [sampleWorkflow()], { x: 0, y: 0, w: 140, h: 16 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
				state: { cursor: 0, focus: "graph", overview: true },
			});
			const lines = c.toLines().map(strip);
			const y0 = lines.findIndex((l) => l.includes("BOSS"));
			expect(y0, lines.join("\n")).toBeGreaterThanOrEqual(0);
			const x0 = lines[y0]!.indexOf(ascii ? "+" : "╭");
			const x1 = lines[y0]!.indexOf(ascii ? "+" : "╮", x0 + 1);
			// The Boss card exits on its subtitle row (exitY = 2): `│──` must become `├──`.
			expect(c.getChar(x1, y0 + 2), lines.join("\n")).toBe(ascii ? "+" : "├");
			expect(c.getChar(x1 + 1, y0 + 2)).toBe(ascii ? "-" : "─");
		}
	});

	it("highlights workflow exit nodes prominently on both external tails and inline mid-graph exits", () => {
		const wf: ViewWorkflow = {
			id: "wf-exits",
			name: "Complex DAG",
			owner: "boss",
			ownerLabel: "boss",
			ownerDepartment: "",
			status: "running",
			live: true,
			round: 1,
			reworkCount: 0,
			contributors: [],
			nodes: [
				{
					id: "mid_exit_node",
					kind: "agent",
					state: "waiting",
					label: "ada",
					activations: 0,
					isEntry: true,
					isOutput: true,
				},
				{
					id: "final_exit_node",
					kind: "agent",
					state: "waiting",
					label: "bo",
					activations: 0,
					isOutput: true,
				},
			],
			edges: [{ from: "mid_exit_node", to: "final_exit_node", when: "always", back: false, token: "none", runs: 0 }],
			hasTopology: true,
			createdAt: 0,
			updatedAt: 0,
		};
		const palette = createPalette(fakeTheme(), false, "zh");
		const layout = layoutWorkflowGraph(wf, "card");
		const canvas = new Canvas(layout.width + 2, layout.height + 2);
		drawWorkflowGraph(canvas, wf, layout, { x: 1, y: 1, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette,
			lang: "zh",
			now: 0,
			motion: false,
		});
		const rendered = canvas.toLines().map(strip).join("\n");
		// Terminal exit draws a pixel-aligned green `─▶┃` tail (no inverse block, no repeated exit word on the card border).
		expect(rendered).toContain("─▶┃");
		expect(rendered).not.toContain("出口");
		const finalBox = layout.boxes.get("final_exit_node")!;
		const tailTipStyle = canvas.getStyle(1 + finalBox.x + finalBox.w + 2, 1 + finalBox.y + 1);
		expect(canvas.getChar(1 + finalBox.x + finalBox.w + 2, 1 + finalBox.y + 1)).toBe("┃");
		expect(tailTipStyle?.fg).toBe(palette.style("success").fg);
		expect(tailTipStyle?.inverse).toBeFalsy();
		const tailArrowStyle = canvas.getStyle(1 + finalBox.x + finalBox.w + 1, 1 + finalBox.y + 1);
		expect(canvas.getChar(1 + finalBox.x + finalBox.w + 1, 1 + finalBox.y + 1)).toBe("▶");
		expect(tailArrowStyle?.fg).toBe(palette.style("success").fg);

		// Mid-graph exit (has outgoing forward edge, so `inlineExit = true`) renders a plain bold green `⇥` on its bottom border.
		const midBox = layout.boxes.get("mid_exit_node")!;
		const midBottomY = 1 + midBox.y + midBox.h - 1;
		let foundInline = false;
		for (let cx = 1 + midBox.x; cx < 1 + midBox.x + midBox.w; cx += 1) {
			if (canvas.getChar(cx, midBottomY) === "⇥") {
				const st = canvas.getStyle(cx, midBottomY);
				if (st && st.fg === palette.style("success").fg && st.bold && !st.inverse) {
					foundInline = true;
				}
			}
		}
		expect(foundInline, `mid-graph exit node must render a plain bold green ⇥ on its bottom border:\n${rendered}`).toBe(true);
	});

	it("draws unrelated crossings as bridges while same-net fan-out / fan-in buses keep real junctions", () => {
		const wf = sampleWorkflow({
			nodes: [
				wfNode("plan", { state: "done", isEntry: true }),
				wfNode("pa", { state: "running" }),
				wfNode("pb", { state: "waiting" }),
				wfNode("pc", { state: "waiting" }),
				wfNode("bench", { kind: "run", state: "waiting", label: "$ bench", run: ["bench"] }),
			],
			edges: [
				wfEdge("plan", "pa", { token: "fired", runs: 1 }),
				wfEdge("plan", "pb", { token: "fired", runs: 1 }),
				wfEdge("plan", "pc", { token: "fired", runs: 1 }),
				wfEdge("pa", "bench"),
				wfEdge("pb", "bench"),
				wfEdge("pc", "bench"),
				wfEdge("bench", "pa", { when: "fail", back: true, max: 2 }),
			],
		});
		for (const density of ["card", "pill"] as const) {
			const layout = layoutWorkflowGraph(wf, density);
			const canvas = new Canvas(layout.width, layout.height);
			const palette = createPalette(fakeTheme(), false, "en");
			drawWorkflowGraph(canvas, wf, layout, { x: 0, y: 0, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
			});
			const text = canvas.toLines().map(strip).join("\n");
			// The plan fan-out reaching `pb` / `pc` crosses the dashed loop-return trunk into `pa`: a bridge, not `┼`.
			for (const id of ["pb", "pc"]) {
				const box = layout.boxes.get(id)!;
				const row = canvas.toLines().map(strip)[box.portY] ?? "";
				const into = row.slice(0, box.x);
				expect(into, `${density} ${id} row:\n${text}`).toMatch(/───▶$/);
			}
			// The three-way fan-in into `bench` still merges into a real junction.
			expect(text, text).toMatch(/─┼─▶/);
		}
		// Two parallel back-edges sharing the same target also bridge cleanly where one's horizontal stub crosses the
		// other's vertical drop (instead of rendering a false `┼`).
		const tri = sampleWorkflow({
			nodes: [
				wfNode("work", { state: "done", isEntry: true }),
				wfNode("revA", { state: "passed", readOnly: true, isOutput: true }),
				wfNode("revB", { state: "passed", readOnly: true, isOutput: true }),
				wfNode("gate", { kind: "run", state: "passed", label: "$ check", run: ["check"], isOutput: true }),
			],
			edges: [
				wfEdge("work", "revA", { token: "fired", runs: 1 }),
				wfEdge("work", "revB", { token: "fired", runs: 1 }),
				wfEdge("work", "gate", { token: "fired", runs: 1 }),
				wfEdge("revA", "work", { when: "fail", back: true, max: 2 }),
				wfEdge("revB", "work", { when: "fail", back: true, max: 2 }),
				wfEdge("gate", "work", { when: "fail", back: true, max: 2 }),
			],
		});
		const triLayout = layoutWorkflowGraph(tri, "card");
		const triCanvas = new Canvas(triLayout.width, triLayout.height);
		drawWorkflowGraph(triCanvas, tri, triLayout, { x: 0, y: 0, w: triLayout.width, h: triLayout.height }, { x: 0, y: 0 }, {
			palette: createPalette(fakeTheme(), false, "en"),
			lang: "en",
			now: NOW,
			motion: false,
		});
		const triText = triCanvas.toLines().map(strip).join("\n");
		// Back-edge stubs bridge cleanly (no false `┼` on dashed rows), while the 3-way exit collector draws one real `├─┼─▶┃`.
		expect(triText, triText).toContain("├─┼─▶┃");
		for (const line of triCanvas.toLines().map(strip)) {
			if (line.includes("╌")) expect(line, triText).not.toContain("┼");
		}
	});

	it("converges 3 terminal exits into a single bus (Unicode + ASCII) and highlights the shared exit only once all branches pass", () => {
		const makeTri = (allPassed: boolean) =>
			sampleWorkflow({
				nodes: [
					wfNode("fix", { state: "done", label: "kai", isEntry: true }),
					wfNode("gate", { kind: "run", state: "passed", label: "$ check", run: ["check"], isOutput: true }),
					wfNode("reviewLan", {
						state: allPassed ? "passed" : "running",
						label: "lan",
						readOnly: true,
						isOutput: true,
					}),
					wfNode("reviewQiu", {
						state: allPassed ? "passed" : "waiting",
						label: "qiu",
						readOnly: true,
						isOutput: true,
					}),
				],
				edges: [
					wfEdge("fix", "gate", { token: "fired", runs: 1 }),
					wfEdge("fix", "reviewLan", { token: "fired", runs: 1 }),
					wfEdge("fix", "reviewQiu", { token: "fired", runs: 1 }),
					wfEdge("gate", "fix", { when: "fail", back: true, max: 2 }),
					wfEdge("reviewLan", "fix", { when: "fail", back: true, max: 2 }),
					wfEdge("reviewQiu", "fix", { when: "fail", back: true, max: 2 }),
				],
			});

		for (const ascii of [false, true]) {
			const wf = makeTri(true);
			const layout = layoutWorkflowGraph(wf, "card");
			const canvas = new Canvas(layout.width, layout.height);
			const palette = createPalette(fakeTheme(), ascii, "en");
			drawWorkflowGraph(canvas, wf, layout, { x: 0, y: 0, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
			});
			const text = canvas.toLines().map(strip).join("\n");
			expect(text, text).toContain(ascii ? "+-+->|" : "├─┼─▶┃");
			// Exactly one exit stop bar on the middle exit row (not on the top/bottom exits).
			const gate = layout.boxes.get("gate")!;
			const lan = layout.boxes.get("reviewLan")!;
			const qiu = layout.boxes.get("reviewQiu")!;
			expect(canvas.getChar(lan.x + lan.w + 3, lan.portY)).toBe(ascii ? ">" : "▶");
			expect(canvas.getChar(lan.x + lan.w + 4, lan.portY)).toBe(ascii ? "|" : "┃");
			expect(canvas.getChar(gate.x + gate.w + 3, gate.portY)).not.toBe(ascii ? ">" : "▶");
			expect(canvas.getChar(qiu.x + qiu.w + 3, qiu.portY)).not.toBe(ascii ? ">" : "▶");
			const tipStyle = canvas.getStyle(lan.x + lan.w + 4, lan.portY);
			expect(tipStyle?.fg).toBe(palette.style("success").fg);
			expect(tipStyle?.bold).toBe(true);
		}

		// Partial completion: `gate` passed (bright green stub), while the converged stem stays dimmed until all 3 pass.
		const partial = makeTri(false);
		const pLayout = layoutWorkflowGraph(partial, "card");
		const pCanvas = new Canvas(pLayout.width, pLayout.height);
		const pPalette = createPalette(fakeTheme(), false, "en");
		drawWorkflowGraph(pCanvas, partial, pLayout, { x: 0, y: 0, w: pLayout.width, h: pLayout.height }, { x: 0, y: 0 }, {
			palette: pPalette,
			lang: "en",
			now: NOW,
			motion: false,
		});
		const gateBox = pLayout.boxes.get("gate")!;
		const lanBox = pLayout.boxes.get("reviewLan")!;
		expect(pCanvas.getStyle(gateBox.x + gateBox.w, gateBox.portY)?.dim).toBeFalsy();
		expect(pCanvas.getStyle(lanBox.x + lanBox.w, lanBox.portY)?.dim).toBe(true);
		expect(pCanvas.getStyle(lanBox.x + lanBox.w + 2, lanBox.portY)?.dim).toBe(true);
		expect(pCanvas.getStyle(lanBox.x + lanBox.w + 3, lanBox.portY)?.dim).toBe(true);
	});

	it("attaches bottom loop ports on a clean border cell with a joint and never overwrites the state text (Unicode + ASCII)", () => {
		for (const ascii of [false, true]) {
			const wf = sampleWorkflow();
			const layout = layoutWorkflowGraph(wf, "card");
			const canvas = new Canvas(layout.width, layout.height);
			const palette = createPalette(fakeTheme(), ascii, "en");
			drawWorkflowGraph(canvas, wf, layout, { x: 0, y: 0, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
				palette,
				lang: "en",
				now: NOW,
				motion: false,
			});
			const lines = canvas.toLines().map(strip);
			const review = layout.boxes.get("review")!;
			const bottom = lines[review.y + review.h - 1]!.slice(review.x, review.x + review.w);
			expect(bottom, lines.join("\n")).toContain("waiting");
			expect(bottom.at(-2), lines.join("\n")).toBe(ascii ? "+" : "┬");
		}
	});

	it("leads the eye with colour: live edge in accent, traversed edges muted, settled card frames dimmed with bright titles", () => {
		const wf = sampleWorkflow();
		const layout = layoutWorkflowGraph(wf, "card");
		const canvas = new Canvas(layout.width, layout.height);
		const palette = createPalette(fakeTheme(), false, "en");
		drawWorkflowGraph(canvas, wf, layout, { x: 0, y: 0, w: layout.width, h: layout.height }, { x: 0, y: 0 }, {
			palette,
			lang: "en",
			now: NOW,
			motion: false,
		});
		const arrowOf = (from: string, to: string) => {
			const idx = wf.edges.findIndex((e) => e.from === from && e.to === to);
			const r = layout.routes.find((x) => x.edge === idx)!;
			return canvas.getStyle(r.arrow.x, r.arrow.y);
		};
		// plan → impl feeds the running node: accent + bold.
		expect(arrowOf("plan", "impl")?.fg).toBe(palette.style("accent").fg);
		expect(arrowOf("plan", "impl")?.bold).toBe(true);
		// scan-a → plan already fired into a settled node: muted, no longer the brightest `text` colour.
		expect(arrowOf("scan-a", "plan")?.fg).toBe(palette.style("muted").fg);
		// impl → test is idle.
		expect(arrowOf("impl", "test")?.fg).toBe(palette.style("borderMuted").fg);
		// Done card: dim frame corner, full-colour `✓ plan` title.
		const plan = layout.boxes.get("plan")!;
		expect(canvas.getStyle(plan.x, plan.y)?.fg).toBe(palette.style("success").fg);
		expect(canvas.getStyle(plan.x, plan.y)?.dim).toBe(true);
		expect(canvas.getChar(plan.x + 2, plan.y)).toBe("✓");
		expect(canvas.getStyle(plan.x + 2, plan.y)?.dim).toBeFalsy();
		// Running card frame stays vivid.
		const impl = layout.boxes.get("impl")!;
		expect(canvas.getStyle(impl.x, impl.y)?.fg).toBe(palette.style("accent").fg);
		expect(canvas.getStyle(impl.x, impl.y)?.dim).toBeFalsy();
	});

	it("draws a colour-keyed legend and drops whole trailing groups instead of clipping mid-item", () => {
		for (const ascii of [false, true]) {
			const palette = createPalette(fakeTheme(), ascii, "en");
			const wide = new Canvas(140, 1);
			const used = drawWfLegend(wide, 0, 0, 140, palette, "en");
			const line = strip(wide.toLines()[0]!);
			expect(line).toBe(
				ascii
					? "* run o wait v ok x fail - skip | - always -v pass .x fail @ loop | $ run [P] pool w write # exit"
					: "● run ○ wait ✓ ok ✗ fail ⊘ skip │ ─ always ─✓ pass ╌✗ fail ↺ loop │ $ run ⊞ pool ✎ write ⇥ exit",
			);
			expect(used).toBe(line.length);
			// Glyphs wear the graph colours; labels stay dim.
			expect(wide.getStyle(0, 0)?.fg).toBe(palette.style("accent").fg);
			expect(wide.getStyle(line.indexOf(ascii ? "v ok" : "✓ ok"), 0)?.fg).toBe(palette.style("success").fg);
			expect(wide.getStyle(2, 0)?.fg).toBe(palette.style("dim").fg);
			// Narrow: the kinds group is dropped whole, never `$ …`.
			const narrow = new Canvas(80, 1);
			drawWfLegend(narrow, 0, 0, 80, palette, "en");
			const short = strip(narrow.toLines()[0]!);
			expect(short.endsWith(ascii ? "@ loop" : "↺ loop"), short).toBe(true);
			expect(short).not.toContain("…");
		}
	});
});
