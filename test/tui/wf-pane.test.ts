/** End-to-end interaction & rendering tests for the `k` pane `[5] Workflows` tab (`wf-pane.ts` + `view.ts`). */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { Team } from "../../src/team/types.js";
import {
	buildViewSnapshot,
	Canvas,
	computeLayout,
	createPalette,
	drawWorkflowCodePane,
	renderViewLines,
	OrdonViewComponent,
	ViewFeed,
	type SnapshotSource,
	type ViewHostBridge,
} from "../../src/tui/view/index.js";
import { fill, TXT } from "../../src/tui/view/text.js";
import { buildWorkflowCodeLines } from "../../src/tui/view/wf-code.js";
import type { WfPaneGeometry, WfPaneState } from "../../src/tui/view/wf-pane.js";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../src/workflow/graph-model.js";
import { archivedTopologyOf } from "../../src/workflow/graph-model.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type TUI } from "./_view-helpers.js";
import { sampleWorkflow, wfEdge, wfNode } from "./_wf-fixtures.js";

const NOW = 1_700_000_900_000;

interface WfInternals {
	tasksOpen: boolean;
	tasksTab: string;
	tasksDetailOpen: boolean;
	wfDetailMode: string;
	wfDetailEnteredViaTask: boolean;
	wfState: WfPaneState;
	wfOut: { geometry?: WfPaneGeometry };
}

function makeRawWorkflows(): { live: GraphWorkflowRecord[]; history: GraphWorkflowHistoryRecord[] } {
	const live: GraphWorkflowRecord = {
		version: 3,
		id: "wf-alpha",
		name: "cache-refactor",
		owner: "boss",
		ownerDepartment: "",
		round: 2,
		reworkCount: 1,
		contributors: ["m1"],
		worktreeId: "wf-alpha",
		entryNodes: ["plan"],
		outputNodes: ["review"],
		status: "running",
		nodes: {
			plan: { id: "plan", kind: "agent", state: "done", pipe: "summary", target: "m1", title: "Plan", activations: 1, taskId: "t-plan", updatedAt: NOW - 300_000 },
			impl: {
				id: "impl",
				kind: "agent",
				state: "running",
				pipe: "summary",
				target: "m2",
				goal: "Rewrite LRU cache",
				writeScope: ["src/cache/**"],
				activations: 2,
				taskId: "t-impl",
				enteredVia: "e3",
				updatedAt: NOW - 60_000,
			},
			test: { id: "test", kind: "run", state: "waiting", pipe: "summary", run: ["pnpm check"], activations: 0, updatedAt: NOW - 60_000 },
			review: { id: "review", kind: "agent", state: "waiting", pipe: "summary", target: "m3", readOnly: true, activations: 0, updatedAt: NOW - 60_000 },
		},
		nodeOrder: ["plan", "impl", "test", "review"],
		edges: [
			{ id: "e1", from: "plan", to: "impl", when: "always", back: false },
			{ id: "e2", from: "impl", to: "test", when: "always", back: false },
			{ id: "e3", from: "review", to: "impl", when: "fail", max: 3, back: true },
			{ id: "e4", from: "test", to: "review", when: "pass", back: false },
		],
		edgeStates: {
			e1: { token: "fired", runs: 1 },
			e2: { token: "none", runs: 1 },
			e3: { token: "fired", runs: 1 },
			e4: { token: "none", runs: 0 },
		},
		edgeSeq: 4,
		activitySeq: 0,
		createdAt: NOW - 600_000,
		roundStartedAt: NOW - 60_000,
		updatedAt: NOW - 10_000,
	};
	const archivedWithTopo: GraphWorkflowHistoryRecord = {
		version: 3,
		id: "wf-done",
		name: "audit-pass",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		status: "completed",
		nodeCount: 4,
		edgeCount: 4,
		createdAt: NOW - 900_000,
		finishedAt: NOW - 700_000,
		nodeSummary: [
			{ id: "plan", kind: "agent", state: "done", assignedMember: "m1", activations: 1 },
			{ id: "impl", kind: "agent", state: "done", assignedMember: "m2", activations: 1 },
			{ id: "test", kind: "run", state: "passed", activations: 1 },
			{ id: "review", kind: "agent", state: "passed", assignedMember: "m3", verdict: "pass", activations: 1 },
		],
		topology: archivedTopologyOf(live),
	};
	const archivedLegacy: GraphWorkflowHistoryRecord = {
		version: 3,
		id: "wf-legacy",
		name: "old-run",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		status: "cancelled",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: NOW - 1_000_000,
		finishedAt: NOW - 950_000,
		reason: "replaced by wf-alpha",
		nodeSummary: [{ id: "step", kind: "agent", state: "cancelled", assignedMember: "m1", activations: 1 }],
	};
	return { live: [live], history: [archivedLegacy, archivedWithTopo] };
}

function makeComponent(
	opts: {
		empty?: boolean;
		lang?: "en" | "zh";
		ascii?: boolean;
		rows?: number;
		raw?: { live: GraphWorkflowRecord[]; history: GraphWorkflowHistoryRecord[] };
	} = {},
) {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	const raw = opts.raw ?? (opts.empty ? { live: [], history: [] } : makeRawWorkflows());
	const source: SnapshotSource = {
		...makeSnapshotSource(team, {
			pendingTasks: new Map([["t-impl", { target: "m2", text: "Rewrite LRU cache with segmented buckets", assigner: "boss" }]]),
		}),
		workflows: () => raw,
	};
	let renders = 0;
	let closed = false;
	const tui = dev<TUI>({
		terminal: { rows: opts.rows ?? 36, columns: 130 },
		requestRender: () => {
			renders += 1;
		},
	});
	const bridge: ViewHostBridge = {
		getCtx: () => undefined,
		getSource: () => source,
		isInMode: () => true,
		getBossUsage: () => ({ cost: 0.12, tokens: 3200 }),
		getViewConfig: () => ({ motion: "off", ascii: Boolean(opts.ascii), language: opts.lang ?? "en" }),
	};
	const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {
		closed = true;
	});
	const plain = (w = 130) => comp.render(w).map((l) => stripTerminalSequences(l)).join("\n");
	return { comp, internals: peek<WfInternals>(comp), plain, isClosed: () => closed, renders: () => renders };
}

describe("k pane [5] Workflows tab", () => {
	it("splits the node inspector into an identity/state row and an indented metadata row on tall panes", () => {
		const { comp, plain } = makeComponent();
		comp.render(130);
		comp.handleInput("w");
		comp.handleInput("\r");
		const lines = plain(130).split("\n");
		const headIdx = lines.findIndex((l) => l.includes("▸ ● impl · running"));
		expect(headIdx, lines.join("\n")).toBeGreaterThan(0);
		expect(lines[headIdx]).toContain("↺ review✗ 1/3");
		expect(lines[headIdx]).not.toContain("src/cache/**");
		expect(lines[headIdx + 1]).toMatch(/│ {3}agent · ✎ src\/cache\/\*\* · .+ · t-impl · ×2 · via /);
		expect(lines[headIdx + 2]).toContain("goal  Rewrite LRU cache");
		comp.dispose();
	});

	it("opens via `w` (and toggles off), or via `k` + `5`, and cycles through all 5 tabs", () => {
		const { comp, internals, plain } = makeComponent();
		comp.render(130);
		comp.handleInput("w");
		expect(internals.tasksOpen).toBe(true);
		expect(internals.tasksTab).toBe("workflows");
		const screen = plain(130);
		expect(screen).toContain("Workflows · 1 live · 2 archived");
		expect(screen).toContain("wf-alpha");
		expect(screen).toContain("Rewrite LRU cache");
		expect(screen).toContain("↺ 1/3");

		// Pressing `w` again from the workflows tab closes the pane.
		comp.handleInput("w");
		expect(internals.tasksOpen).toBe(false);

		// `k` opens the pane, `5` jumps straight to workflows, `Tab` wraps back to inflight.
		comp.handleInput("k");
		comp.handleInput("5");
		expect(internals.tasksTab).toBe("workflows");
		comp.handleInput("\t");
		expect(internals.tasksTab).toBe("inflight");
		comp.dispose();
	});

	it("navigates list → graph → bound task detail and steps back cleanly on Esc", () => {
		const { comp, internals, plain } = makeComponent();
		comp.handleInput("w");
		plain(130);

		// Down moves to wf-done, then legacy wf-legacy (shows no-topology banner), then back up to wf-alpha.
		comp.handleInput("\x1b[B"); // down
		expect(internals.wfState.cursor).toBe(1);
		comp.handleInput("\x1b[B"); // down to wf-legacy
		expect(plain(130)).toContain("topology not archived");
		comp.handleInput("g"); // home → back to wf-alpha
		expect(internals.wfState.cursor).toBe(0);
		plain(130);

		// Enter enters graph focus (default node = running `impl`).
		comp.handleInput("\r");
		expect(internals.wfState.focus).toBe("graph");
		expect(internals.wfState.nodeId).toBe("impl");
		expect(plain(130)).toContain("Esc list");

		// Spatial arrow navigation moves right to `test`, then back left to `impl`.
		comp.handleInput("\x1b[C"); // right
		expect(internals.wfState.nodeId).toBe("test");
		expect(plain(130)).toContain("pnpm check");
		comp.handleInput("\x1b[D"); // left
		expect(internals.wfState.nodeId).toBe("impl");

		// `z` toggles card ↔ pill density.
		expect(internals.wfOut.geometry?.density).toBe("card");
		comp.handleInput("z");
		expect(internals.wfState.density).toBe("pill");
		expect(plain(130)).toContain("⟨●impl ×2⟩");
		comp.handleInput("z");
		expect(internals.wfState.density).toBe("card");

		// Enter on `impl` opens the existing task detail page for `t-impl`.
		comp.handleInput("\r");
		expect(internals.tasksDetailOpen).toBe(true);
		expect(plain(130)).toContain("Rewrite LRU cache with segmented buckets");

		// Esc steps back: detail → graph → list → main view (without closing the view).
		comp.handleInput("\x1b");
		expect(internals.tasksDetailOpen).toBe(false);
		expect(internals.wfState.focus).toBe("graph");
		comp.handleInput("\x1b");
		expect(internals.wfState.focus).toBe("list");
		expect(internals.tasksOpen).toBe(true);
		comp.handleInput("\x1b");
		expect(internals.tasksOpen).toBe(false);
		comp.dispose();
	});

	it("labels the Esc/q back hint by the real return target: graph-opened task → graph, output-opened task → output", () => {
		const { comp, internals, plain } = makeComponent();
		comp.handleInput("w");
		plain(130);
		comp.handleInput("\r"); // list -> graph focus (default node `impl`)
		expect(internals.wfState.focus).toBe("graph");

		// `t` straight from graph focus: Esc returns to the graph, so the hint/corner title must not promise the output view.
		comp.handleInput("t");
		expect(internals.tasksDetailOpen).toBe(true);
		expect(internals.wfDetailMode).toBe("task");
		expect(internals.wfDetailEnteredViaTask).toBe(true);
		const fromGraph = plain(130);
		expect(fromGraph).toContain("Esc/q back");
		expect(fromGraph).not.toContain("back to output");
		// Return behaviour is unchanged: Esc lands on graph focus.
		comp.handleInput("\x1b");
		expect(internals.tasksDetailOpen).toBe(false);
		expect(internals.wfState.focus).toBe("graph");

		// output → `t`: Esc goes back to output, so the hint keeps saying "back to output".
		comp.handleInput("\r");
		comp.handleInput("t");
		expect(internals.wfDetailMode).toBe("task");
		expect(internals.wfDetailEnteredViaTask).toBe(false);
		const fromOutput = plain(130);
		expect(fromOutput).toContain("Esc/q back to output");
		expect(fromOutput).not.toContain("Esc/q back ·");
		comp.dispose();
	});

	it("supports mouse click on list rows, node cards, double-click to open task, and wheel scroll", () => {
		const { comp, internals, plain } = makeComponent();
		comp.handleInput("w");
		plain(130);
		const geo = internals.wfOut.geometry!;
		expect(geo.listRows.length).toBeGreaterThan(0);

		// Click the second workflow row in the left list.
		const row1 = geo.listRows.find((r) => r.index === 1)!;
		comp.handleMouse(dev<TuiMouseEvent>({ type: "click", button: "left", x: row1.x + 1, y: row1.y, clickCount: 1 }));
		expect(internals.wfState.cursor).toBe(1);

		// Wheel up moves back to workflow 0.
		comp.handleMouse(dev<TuiMouseEvent>({ type: "wheel", wheelDelta: -1, x: row1.x + 1, y: row1.y }));
		expect(internals.wfState.cursor).toBe(0);
		plain(130);

		// Click the `impl` card to focus it, double-click to open its task detail.
		const geo0 = internals.wfOut.geometry!;
		const implBox = geo0.layout!.boxes.get("impl")!;
		const cx = geo0.viewport!.x + implBox.x - geo0.offset.x + 2;
		const cy = geo0.viewport!.y + implBox.y - geo0.offset.y + 1;
		comp.handleMouse(dev<TuiMouseEvent>({ type: "click", button: "left", x: cx, y: cy, clickCount: 1 }));
		expect(internals.wfState.focus).toBe("graph");
		expect(internals.wfState.nodeId).toBe("impl");

		comp.handleMouse(dev<TuiMouseEvent>({ type: "click", button: "left", x: cx, y: cy, clickCount: 2 }));
		expect(internals.tasksDetailOpen).toBe(true);
		comp.dispose();
	});

	it("renders empty state, Chinese UI, ASCII mode, and <60-col text topology fallback without overflowing width", () => {
		const empty = makeComponent({ empty: true });
		empty.comp.handleInput("w");
		expect(empty.plain(120)).toContain("No workflows yet");
		empty.comp.dispose();

		const zh = makeComponent({ lang: "zh" });
		zh.comp.handleInput("w");
		const zhScreen = zh.plain(130);
		expect(zhScreen).toContain(fill("zh", TXT.wf.paneTitle, { live: 1, archived: 2 }).trim());
		expect(zhScreen).toContain(fill("zh", TXT.wf.round, { round: 2, rework: 1 }));
		zh.comp.dispose();

		const asc = makeComponent({ ascii: true });
		asc.comp.handleInput("w");
		const ascScreen = asc.plain(120);
		expect(ascScreen).toContain("@ 1/3");
		expect(ascScreen).toContain("wt:wf-alpha");
		expect(ascScreen).not.toMatch(/[╭╮╰╯┏┓┗┛┌┐└┘─│━┃┄┆╌╎▰▱●○✓✗⊘↺✎⎇⏱▸▶▲⇥]/);
		asc.comp.dispose();

		// Narrow (< 60 columns) falls back to the compact text topology.
		const team = makeTeamFixture(1, 2);
		const snap = buildViewSnapshot(makeSnapshotSource(team), new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: NOW });
		snap.workflows = [sampleWorkflow()];
		const layout = computeLayout(snap, 54, 22, { page: 0, scrollY: 0, timelineMode: "hidden" });
		const lines = renderViewLines(snap, layout, createPalette(fakeTheme(), false, "en"), {
			now: NOW,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab: "workflows",
			tasksCursor: 0,
			tasksDetailOpen: false,
			wf: { cursor: 0, focus: "graph", nodeId: "impl" },
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		}).map((l) => stripTerminalSequences(l));
		expect(lines.join("\n")).toContain("└─pass→ review");
	});

	it("opens member output on Enter, toggles bound task with `t`, and opens live/completed Gate output with containment and M13 redaction", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "ordon-wf-view-detail-"));
		const teamRoot = join(rootDir, ".pi", "ordon", "teams", "default");
		const acceptanceDir = join(teamRoot, "logs", "acceptance");
		const memberDir = join(teamRoot, "members", "m2");
		mkdirSync(acceptanceDir, { recursive: true });
		mkdirSync(memberDir, { recursive: true });

		try {
			// Member session transcript for `m2` (includes a secret to verify M13 redaction)
			const m2SessionPath = join(memberDir, "session.jsonl");
			writeFileSync(
				m2SessionPath,
				[
					JSON.stringify({
						type: "message",
						timestamp: NOW - 30_000,
						message: {
							role: "assistant",
							content: [
								{ type: "text", text: "Implemented segmented LRU bucket eviction cleanly." },
								{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo token=ghp_1234567890abcdef1234567890abcdef1234" } },
							],
						},
					}),
					JSON.stringify({
						type: "message",
						timestamp: NOW - 25_000,
						message: {
							role: "toolResult",
							toolCallId: "tc1",
							toolName: "bash",
							content: [{ type: "text", text: "ok: 14 tests passed" }],
						},
					}),
				].join("\n") + "\n",
				"utf8",
			);

			// Completed gate log file + live streaming gate log file (single wf- prefix) + out-of-bounds secret file
			const completedGateLog = join(acceptanceDir, "wf-alpha-test-v2-gate-check1.log");
			writeFileSync(
				completedGateLog,
				"# acceptance check\n# cmd: pnpm check\nFAIL test/cache.test.ts: expected 42 got 0 (TOKEN=sk-ant-api03-1234567890abcdef1234567890)\n",
				"utf8",
			);
			const liveGateLog = join(acceptanceDir, "wf-livegate-gate-v1-gate-check1.log");
			writeFileSync(
				liveGateLog,
				"# acceptance check\n# cmd: pnpm unit\nSTREAMING_GATE_LINE_42\n",
				"utf8",
			);
			const outsideSecret = join(rootDir, "outside-secret.log");
			writeFileSync(outsideSecret, "OUTSIDE_GATE_SECRET_LEAK\n", "utf8");

			const raw = makeRawWorkflows();
			// Attach completed gateResults to wf-alpha/test (with both valid logPath and an escaping logPath)
			raw.live[0]!.nodes.test!.state = "failed";
			raw.live[0]!.nodes.test!.gateResults = [
				{
					command: "pnpm check",
					ok: false,
					exitCode: 1,
					durationMs: 2400,
					errorSnippet: "FAIL test/cache.test.ts",
					logPath: ".pi/ordon/teams/default/logs/acceptance/wf-alpha-test-v2-gate-check1.log",
				},
				{
					command: "cat outside",
					ok: false,
					exitCode: 1,
					durationMs: 100,
					logPath: "outside-secret.log",
				},
			];
			// Add a second live workflow with a currently-running `{ run }` gate (no gateResults yet, live log file on disk)
			raw.live.push({
				version: 3,
				id: "wf-livegate",
				name: "live-gate",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["gate"],
				outputNodes: ["gate"],
				status: "running",
				nodes: {
					gate: {
						id: "gate",
						kind: "run",
						state: "running",
						pipe: "none",
						run: ["pnpm unit"],
						activations: 1,
						updatedAt: NOW - 5_000,
					},
				},
				nodeOrder: ["gate"],
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: NOW - 25_000,
				roundStartedAt: NOW - 25_000,
				updatedAt: NOW - 20_000,
			});

			const team = makeTeamFixture(2, 2);
			const feed = new ViewFeed();
			const source: SnapshotSource = {
				...makeSnapshotSource(team, {
					pendingTasks: new Map([
						["t-impl", { target: "m2", text: "Rewrite LRU cache with segmented buckets", assigner: "boss" }],
					]),
				}),
				cwd: rootDir,
				teamRoot,
				memberSessionPath: (name) => (name === "m2" ? m2SessionPath : undefined),
				workflows: () => raw,
			};
			const tui = dev<TUI>({ terminal: { rows: 36, columns: 130 }, requestRender: () => {} });
			const bridge: ViewHostBridge = {
				getCtx: () => undefined,
				getSource: () => source,
				isInMode: () => true,
				getBossUsage: () => ({ cost: 0.12, tokens: 3200 }),
				getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
			};
			const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
			const internals = peek<WfInternals & { wfDetailMode: string }>(comp);
			const plain = (w = 130) => comp.render(w).map((l) => stripTerminalSequences(l)).join("\n");

			// Open workflows tab -> enter graph -> default node is `impl` (agent m2)
			comp.handleInput("w");
			plain();
			comp.handleInput("\r");
			expect(internals.wfState.focus).toBe("graph");
			expect(internals.wfState.nodeId).toBe("impl");

			// 1) Enter on `impl` opens member OUTPUT (consistent with main view) with M13 redaction!
			comp.handleInput("\r");
			expect(internals.tasksDetailOpen).toBe(true);
			expect(internals.wfDetailMode).toBe("output");
			const outScreen = plain();
			expect(outScreen).toContain("wf-alpha / impl · Output");
			expect(outScreen).toContain("Implemented segmented LRU bucket eviction cleanly.");
			expect(outScreen).toContain("ok: 14 tests passed");
			expect(outScreen).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
			expect(outScreen).toContain("t task");

			// 2) `t` toggles to bound step TASK detail; `t` toggles back to OUTPUT!
			comp.handleInput("t");
			expect(internals.wfDetailMode).toBe("task");
			const taskScreen = plain();
			expect(taskScreen).toContain("wf-alpha / impl · Task");
			expect(taskScreen).toContain("Rewrite LRU cache with segmented buckets");
			expect(taskScreen).toContain("t output");

			comp.handleInput("t");
			expect(internals.wfDetailMode).toBe("output");
			expect(plain()).toContain("Implemented segmented LRU bucket eviction cleanly.");

			// Esc closes output back to graph; pressing `t` directly on graph node opens task, Esc returns straight to graph!
			comp.handleInput("\x1b");
			expect(internals.tasksDetailOpen).toBe(false);
			expect(internals.wfState.focus).toBe("graph");
			comp.handleInput("t");
			expect(internals.tasksDetailOpen).toBe(true);
			expect(internals.wfDetailMode).toBe("task");
			comp.handleInput("\x1b");
			expect(internals.tasksDetailOpen).toBe(false);
			expect(internals.wfState.focus).toBe("graph");

			// 3) Move right to `{ run }` Gate node `test` -> Enter opens Gate output (contained & redacted)!
			comp.handleInput("\x1b[C");
			expect(internals.wfState.nodeId).toBe("test");
			comp.handleInput("\r");
			expect(internals.tasksDetailOpen).toBe(true);
			const gateScreen = plain();
			expect(gateScreen).toContain("wf-alpha / test · Gate Output");
			expect(gateScreen).toContain("$ pnpm check (exit 1");
			expect(gateScreen).toContain("FAIL test/cache.test.ts: expected 42 got 0");
			expect(gateScreen).not.toContain("sk-ant-api03-1234567890abcdef1234567890");
			// Containment: escaping `outside-secret.log` must NOT be read!
			expect(gateScreen).not.toContain("OUTSIDE_GATE_SECRET_LEAK");
			// `t` on a gate node is a clean no-op
			comp.handleInput("t");
			expect(internals.wfDetailMode).toBe("output");

			// 4) Switch to `wf-livegate` (running gate without gateResults yet) -> reads LIVE streaming log file!
			comp.handleInput("\x1b"); // back to graph
			comp.handleInput("\x1b"); // back to list
			comp.handleInput("\x1b[B"); // down to wf-livegate (index 1, both are live!)
			expect(internals.wfState.cursor).toBe(1);
			comp.handleInput("\r"); // enter graph -> node `gate`
			comp.handleInput("\r"); // enter gate output
			const liveGateScreen = plain();
			expect(liveGateScreen).toContain("wf-livegate / gate · Gate Output");
			expect(liveGateScreen).toContain("STREAMING_GATE_LINE_42");

			comp.dispose();
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("surfaces forward-edge loop bounds (`runs/max`) on both the graph canvas and the node inspector even when the back edge itself has no max", () => {
		const team = makeTeamFixture(1, 2);
		const wf: GraphWorkflowRecord = {
			version: 3,
			id: "wf-fwdmax",
			name: "fwd-bounded-loop",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["m1"],
			worktreeId: "wf-fwdmax",
			entryNodes: ["apply"],
			outputNodes: ["review"],
			status: "running",
			nodes: {
				apply: { id: "apply", kind: "run", state: "passed", pipe: "none", run: ["git diff b79d"], activations: 1, updatedAt: NOW - 120_000 },
				verify: { id: "verify", kind: "run", state: "passed", pipe: "none", run: ["node --test"], activations: 1, updatedAt: NOW - 90_000 },
				review: { id: "review", kind: "agent", state: "passed", pipe: "summary", target: "m1", readOnly: true, verdict: "pass", activations: 1, updatedAt: NOW - 60_000 },
				fix: {
					id: "fix",
					kind: "agent",
					state: "skipped",
					pipe: "summary",
					target: "m2",
					goal: "Fix failures reported by verify or review",
					writeScope: ["src/cli.ts", "src/local-fetch.ts", "src/service.ts", "src/very-long-module-name-for-clipping-check.ts"],
					activations: 0,
					updatedAt: NOW - 30_000,
				},
			},
			nodeOrder: ["apply", "verify", "review", "fix"],
			edges: [
				{ id: "e1", from: "apply", to: "verify", when: "pass", back: false },
				{ id: "e2", from: "verify", to: "review", when: "pass", back: false },
				{ id: "e3", from: "verify", to: "fix", when: "fail", max: 2, back: false },
				{ id: "e4", from: "review", to: "fix", when: "fail", max: 2, back: false },
				{ id: "e5", from: "fix", to: "verify", when: "always", back: true },
			],
			edgeStates: {
				e1: { token: "fired", runs: 1 },
				e2: { token: "fired", runs: 1 },
				e3: { token: "none", runs: 0 },
				e4: { token: "none", runs: 0 },
				e5: { token: "none", runs: 0 },
			},
			edgeSeq: 5,
			activitySeq: 0,
			createdAt: NOW - 150_000,
			roundStartedAt: NOW - 150_000,
			updatedAt: NOW - 30_000,
		};
		const feed = new ViewFeed();
		const source: SnapshotSource = {
			...makeSnapshotSource(team),
			workflows: () => ({ live: [wf], history: [] }),
		};
		const tui = dev<TUI>({ terminal: { rows: 36, columns: 130 }, requestRender: () => {} });
		const bridge: ViewHostBridge = {
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		};
		const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
		const plain = () => comp.render(130).map((l) => stripTerminalSequences(l)).join("\n");

		comp.render(130);
		comp.handleInput("w");
		comp.handleInput("\r"); // enter graph -> `apply`
		// Canvas draws `0/2` directly on the long horizontal span of `verify -> fix (fail, max=2)`
		const onApply = plain();
		expect(onApply).toContain("↺ ×0");
		expect(onApply).toContain("0/2");

		// Navigate right: apply -> verify -> review -> fix
		comp.handleInput("\x1b[C");
		expect(plain()).toContain("↺ →fix✗ 0/2");
		comp.handleInput("\x1b[C");
		expect(plain()).toContain("↺ →fix✗ 0/2");
		comp.handleInput("\x1b[C");
		// Even with a long `writeScope` list, the inspector shows both incoming `max=2` bounds before `writeScope` clips!
		const onFix = plain();
		expect(onFix).toContain("↺ verify✗ 0/2, review✗ 0/2");
		comp.dispose();
	});

	it("shows live elapsed timers on running gates and queue-wait timers on queued gates across card, inspector, and detail view", () => {
		const team = makeTeamFixture(1, 1);
		const now = Date.now();
		const runningWf: GraphWorkflowRecord = {
			version: 3,
			id: "wf-rungate",
			name: "running-gate-clock",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			worktreeId: "wf-rungate",
			entryNodes: ["check"],
			outputNodes: ["check"],
			status: "running",
			nodes: {
				check: { id: "check", kind: "run", state: "running", pipe: "none", run: ["pnpm test"], activations: 1, updatedAt: now - 90_000 },
			},
			nodeOrder: ["check"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 0,
			createdAt: now - 120_000,
			roundStartedAt: now - 120_000,
			updatedAt: now - 90_000,
		};
		const queuedWf: GraphWorkflowRecord = {
			...runningWf,
			id: "wf-qgate",
			name: "queued-gate-clock",
			worktreeId: "wf-qgate",
			nodes: {
				check: { id: "check", kind: "run", state: "running", pipe: "none", run: ["pnpm test"], activations: 1, updatedAt: now - 45_000 },
			},
		};
		const feed = new ViewFeed();
		const source: SnapshotSource = {
			...makeSnapshotSource(team),
			workflows: () => ({ live: [runningWf, queuedWf], history: [] }),
			gateStates: () =>
				new Map([
					["wf:wf-rungate:check", { status: "running", sinceAt: now - 90_000 }],
					["wf:wf-qgate:check", { status: "queued", position: 2, sinceAt: now - 45_000 }],
				]),
		};
		const tui = dev<TUI>({ terminal: { rows: 36, columns: 130 }, requestRender: () => {} });
		const bridge: ViewHostBridge = {
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		};
		const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
		const plain = () => comp.render(130).map((l) => stripTerminalSequences(l)).join("\n");

		comp.render(130);
		comp.handleInput("w");
		comp.handleInput("\r"); // enter wf-rungate graph -> `check`
		const runGraph = plain();
		expect(runGraph).toMatch(/● check · running 01:3[0-5]/);

		comp.handleInput("\r"); // enter wf-rungate gate detail
		const runDetail = plain();
		expect(runDetail).toMatch(/● check · running 01:3[0-5]/);
		expect(runDetail).toMatch(/● \$ pnpm test \(01:3[0-5]\)/);

		comp.handleInput("\x1b"); // back to graph
		comp.handleInput("\x1b"); // back to list
		comp.handleInput("\x1b[B"); // select wf-qgate
		comp.handleInput("\r"); // enter wf-qgate graph -> `check`
		const qGraph = plain();
		expect(qGraph).toMatch(/Q#2 00:4[5-9]/);
		expect(qGraph).toMatch(/◌ check · queued #2 \(00:4[5-9]\)/);

		comp.handleInput("\r"); // enter wf-qgate gate detail
		const qDetail = plain();
		expect(qDetail).toMatch(/◌ check · queued #2 \(00:4[5-9]\)/);
		expect(qDetail).toMatch(/Queued for gate slot #2 · waiting 00:4[5-9]…/);
		expect(qDetail).toContain("○ $ pnpm test");
		comp.dispose();
	});

	it("opens Boss-rooted global running-workflows overview on `a`, expands manager sub-workflows, filters non-running flows, pans with arrows, and returns on Esc", () => {
		const team = makeTeamFixture(2, 2);
		const memberNames = Object.keys(team.members);
		const mgrName = memberNames.find((n) => team.members[n]?.role === "manager") ?? memberNames[0]!;
		const workers = memberNames.filter((n) => n !== mgrName);
		const w1 = workers[0] ?? mgrName;
		const w2 = workers[1] ?? w1;
		const now = Date.now();

		const bossRootWf: GraphWorkflowRecord = {
			version: 3,
			id: "wf-boss-root",
			name: "Global Q4 Release",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["root"],
			outputNodes: ["root"],
			status: "running",
			nodes: {
				root: { id: "root", kind: "agent", state: "running", pipe: "summary", target: "boss", assignedMember: "boss", activations: 1, updatedAt: now - 180_000 },
			},
			nodeOrder: ["root"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 0,
			createdAt: now - 180_000,
			roundStartedAt: now - 180_000,
			updatedAt: now - 180_000,
		};
		const bossToMgrWf: GraphWorkflowRecord = {
			...bossRootWf,
			id: "wf-boss-mgr",
			name: "Core Fixes",
			nodes: {
				lead: { id: "lead", kind: "agent", state: "running", pipe: "summary", target: mgrName, assignedMember: mgrName, activations: 1, taskId: "t-mgr-lead", updatedAt: now - 120_000 },
			},
			nodeOrder: ["lead"],
			entryNodes: ["lead"],
			outputNodes: ["lead"],
		};
		const mgrSubWf1: GraphWorkflowRecord = {
			...bossRootWf,
			id: "wf-sub-1",
			name: "SubPipeline Alpha",
			owner: mgrName,
			ownerDepartment: team.members[mgrName]?.department ?? "",
			nodes: {
				work: { id: "work", kind: "agent", state: "running", pipe: "summary", target: w1, assignedMember: w1, activations: 1, updatedAt: now - 60_000 },
				check: { id: "check", kind: "run", state: "waiting", pipe: "none", run: ["pnpm test"], activations: 0, updatedAt: now - 60_000 },
				review: { id: "review", kind: "agent", state: "waiting", pipe: "summary", target: w2, assignedMember: w2, readOnly: true, activations: 0, updatedAt: now - 60_000 },
				verify: { id: "verify", kind: "agent", state: "waiting", pipe: "summary", target: w1, assignedMember: w1, readOnly: true, activations: 0, updatedAt: now - 60_000 },
			},
			nodeOrder: ["work", "check", "review", "verify"],
			entryNodes: ["work"],
			outputNodes: ["verify"],
			edges: [
				{ id: "e1", from: "work", to: "check", when: "always", back: false },
				{ id: "e2", from: "check", to: "review", when: "pass", back: false },
				{ id: "e3", from: "review", to: "verify", when: "pass", back: false },
			],
			edgeStates: { e1: { token: "none", runs: 0 }, e2: { token: "none", runs: 0 }, e3: { token: "none", runs: 0 } },
			edgeSeq: 3,
		};
		const mgrSubWf2: GraphWorkflowRecord = {
			...mgrSubWf1,
			id: "wf-sub-2",
			name: "SubPipeline Beta",
			nodes: {
				work2: { id: "work2", kind: "agent", state: "running", pipe: "summary", target: w2, assignedMember: w2, activations: 1, updatedAt: now - 50_000 },
			},
			nodeOrder: ["work2"],
			entryNodes: ["work2"],
			outputNodes: ["work2"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
		};
		const settledWf: GraphWorkflowRecord = {
			...bossRootWf,
			id: "wf-ready-not-running",
			name: "ShouldNotShowInRunningOverview",
			status: "awaiting_settlement",
			nodes: {
				doneStep: { id: "doneStep", kind: "agent", state: "done", pipe: "summary", target: w1, assignedMember: w1, activations: 1, updatedAt: now - 20_000 },
			},
			nodeOrder: ["doneStep"],
			entryNodes: ["doneStep"],
			outputNodes: ["doneStep"],
		};

		const feed = new ViewFeed();
		const source: SnapshotSource = {
			...makeSnapshotSource(team),
			workflows: () => ({ live: [bossRootWf, bossToMgrWf, mgrSubWf1, mgrSubWf2, settledWf], history: [] }),
		};
		const tui = dev<TUI>({ terminal: { rows: 28, columns: 124 }, requestRender: () => {} });
		const bridge: ViewHostBridge = {
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		};
		const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
		const internals = peek<WfInternals>(comp);
		const plain = () => comp.render(124).map((l) => stripTerminalSequences(l)).join("\n");

		comp.render(124);
		comp.handleInput("w"); // open Workflows tab
		expect(plain()).toContain("wf-ready-not-running");

		// Press `a` -> enter full-area global running-workflows overview rooted at Boss
		comp.handleInput("a");
		expect(internals.wfState.overview).toBe(true);
		const overview0 = plain();
		// Boss's own root task (`wf-boss-root`) is NOT counted as a delegated running workflow; Boss card shows `1 issued` (`wf-boss-mgr`).
		expect(overview0).toContain("Global Running Workflows (3)");
		expect(overview0).toContain("BOSS");
		expect(overview0).toContain("Global Q4 Release");
		expect(overview0).toContain("1 issued");
		expect(overview0).toContain("wf-boss-mgr");
		// Selected node starts on `wf-boss-mgr/lead` with its 1-line summary bar and Enter hint
		expect(internals.wfOut.geometry?.overviewSelected?.wfId).toBe("wf-boss-mgr");
		expect(internals.wfOut.geometry?.overviewSelected?.nodeId).toBe("lead");
		expect(overview0).toContain("Enter detail");
		// Non-running (`awaiting_settlement`) workflow is filtered out, and normal tab bar is hidden to maximize canvas space
		expect(overview0).not.toContain("wf-ready-not-running");
		expect(overview0).not.toContain("[1] Tasks");

		// Arrow keys move node selection spatially across workflows and auto-follow the viewport!
		// `lead` (wf-boss-mgr) -> `work` -> `check` -> `review` -> `verify` (wf-sub-1)
		const visited: string[] = [];
		for (let i = 0; i < 4; i += 1) {
			comp.handleInput("\x1b[C");
			plain();
			const sel = internals.wfOut.geometry?.overviewSelected;
			visited.push(`${sel?.wfId}/${sel?.nodeId}`);
		}
		expect(visited).toEqual(["wf-sub-1/work", "wf-sub-1/check", "wf-sub-1/review", "wf-sub-1/verify"]);
		expect((internals.wfOut.geometry?.offset.x ?? 0)).toBeGreaterThan(0);
		const pannedRight = plain();
		expect(pannedRight).toContain("wf-sub-1");
		expect(pannedRight).toContain("verify");

		// Press Enter on `wf-sub-1/verify` -> opens node output detail; Esc returns right back to global overview!
		comp.handleInput("\r");
		expect(internals.tasksDetailOpen).toBe(true);
		expect(internals.wfDetailMode).toBe("output");
		expect(internals.wfState.overview).toBe(true);
		expect(plain()).toContain("verify");
		comp.handleInput("\x1b");
		expect(internals.tasksDetailOpen).toBe(false);
		expect(internals.wfState.overview).toBe(true);
		expect(internals.wfState.nodeId).toBe("verify");

		// Press `t` on agent node -> opens bound task detail; Esc returns right back to global overview!
		comp.handleInput("t");
		expect(internals.tasksDetailOpen).toBe(true);
		expect(internals.wfDetailMode).toBe("task");
		comp.handleInput("\x1b");
		expect(internals.tasksDetailOpen).toBe(false);
		expect(internals.wfState.overview).toBe(true);

		// Move back left to `work`, then ↓ into sibling sub-workflow `wf-sub-2/work2`, then ← back to `wf-boss-mgr/lead`
		for (let i = 0; i < 3; i += 1) {
			comp.handleInput("\x1b[D");
			plain();
		}
		expect(internals.wfOut.geometry?.overviewSelected?.nodeId).toBe("work");
		comp.handleInput("\x1b[B");
		plain();
		expect(internals.wfOut.geometry?.overviewSelected?.wfId).toBe("wf-sub-2");
		expect(internals.wfOut.geometry?.overviewSelected?.nodeId).toBe("work2");
		comp.handleInput("\x1b[D");
		plain();
		expect(internals.wfOut.geometry?.overviewSelected?.wfId).toBe("wf-boss-mgr");
		expect(internals.wfOut.geometry?.overviewSelected?.nodeId).toBe("lead");
		expect(internals.wfOut.geometry?.offset.x).toBe(0);
		expect(plain()).toContain("BOSS");

		// `z` toggles density inside overview
		comp.handleInput("z");
		expect(internals.wfState.density).toBe("pill");

		// `Esc` returns cleanly to normal Workflows view without closing the `k` panel!
		comp.handleInput("\x1b");
		expect(internals.wfState.overview).toBe(false);
		expect(internals.tasksOpen).toBe(true);
		expect(plain()).toContain("wf-ready-not-running");

		// Re-enter overview, then close via outside left click (top bar row y=0): must clear `wfState.overview`!
		comp.handleInput("a");
		expect(internals.wfState.overview).toBe(true);
		comp.handleMouse(dev<TuiMouseEvent>({ type: "click", button: "left", x: 1, y: 0 }));
		expect(internals.tasksOpen).toBe(false);
		expect(internals.wfState.overview).toBe(false);

		// Re-enter overview, then call `openTasksTab("inflight")`: must also clear `wfState.overview`!
		comp.handleInput("w");
		comp.handleInput("a");
		expect(internals.wfState.overview).toBe(true);
		comp.openTasksTab("inflight");
		expect(internals.wfState.overview).toBe(false);

		// Help overlay (`h`) advertises the `a` / `c` / `z` workflows shortcuts.
		comp.handleInput("\x1b");
		comp.handleInput("h");
		const helpText = plain();
		expect(helpText).toContain("a overview / c code / z density");

		comp.dispose();
	});

	it("keeps wide workflows in card density by default instead of auto-downgrading only wide flows to pill", () => {
		const wideWf = sampleWorkflow({
			id: "wf-wide",
			nodes: [
				wfNode("n1", { state: "done", isEntry: true, label: "worker-1" }),
				wfNode("n2", { state: "done", label: "worker-2" }),
				wfNode("n3", { state: "done", label: "worker-3" }),
				wfNode("n4", { state: "running", label: "worker-4" }),
				wfNode("n5", { state: "waiting", label: "worker-5" }),
				wfNode("n6", { state: "waiting", label: "worker-6", isOutput: true }),
			],
			edges: [
				wfEdge("n1", "n2"),
				wfEdge("n2", "n3"),
				wfEdge("n3", "n4"),
				wfEdge("n4", "n5"),
				wfEdge("n5", "n6"),
			],
		});
		const shortWf = sampleWorkflow({
			id: "wf-short",
			nodes: [wfNode("only", { state: "done", isEntry: true, isOutput: true, label: "worker-1" })],
			edges: [],
		});
		const team = makeTeamFixture(1, 2);
		const snap = buildViewSnapshot(makeSnapshotSource(team), new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: NOW });
		snap.workflows = [wideWf, shortWf];
		const layout = computeLayout(snap, 76, 24, { page: 0, scrollY: 0, timelineMode: "hidden" });
		const wfOut: { geometry?: WfPaneGeometry } = {};
		renderViewLines(snap, layout, createPalette(fakeTheme(), false, "en"), {
			now: NOW,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab: "workflows",
			tasksCursor: 0,
			tasksDetailOpen: false,
			wf: { cursor: 0, focus: "graph", nodeId: "n4" },
			wfOut,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		});
		expect(wfOut.geometry?.density).toBe("card");
		expect(wfOut.geometry?.layout?.width ?? 0).toBeGreaterThan(Math.floor((wfOut.geometry?.viewport?.w ?? 80) * 1.25));
		// Explicit `density: "pill"` override still switches to compact pill mode on demand.
		const pillOut: { geometry?: WfPaneGeometry } = {};
		renderViewLines(snap, layout, createPalette(fakeTheme(), false, "en"), {
			now: NOW,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab: "workflows",
			tasksCursor: 0,
			tasksDetailOpen: false,
			wf: { cursor: 0, focus: "graph", nodeId: "n4", density: "pill" },
			wfOut: pillOut,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		});
		expect(pillOut.geometry?.density).toBe("pill");
	});

	it("toggles syntax-highlighted create_wf code view via c in Workflows and Global Overview with scrolling, M13 redaction, and ASCII safety", () => {
		const raw = makeRawWorkflows();
		// Inject a secret into the live workflow's run command and goal to verify M13 redaction in code view.
		const secretToken = "sk-proj-secret1234567890abcdefghij";
		raw.live[0]!.nodes.impl!.goal = `Rewrite LRU cache using token=${secretToken}`;
		raw.live[0]!.nodes.test!.run = [`API_KEY=${secretToken} pnpm check`];
		const { comp, internals, plain } = makeComponent({ raw, rows: 24 });

		// Open [5] Workflows directly (`w`) and toggle `c` into code view.
		comp.handleInput("w");
		plain(130);
		expect(internals.tasksTab).toBe("workflows");
		expect(internals.wfState.codeMode).toBeFalsy();

		comp.handleInput("c");
		expect(internals.wfState.codeMode).toBe(true);
		expect(internals.wfState.focus).toBe("graph");
		const codeTop = plain(130);
		expect(codeTop).toContain("create_wf({");
		expect(codeTop).toContain('"name": "cache-refactor"');
		expect(codeTop).toContain('"nodes": {');
		expect(codeTop).toContain('▸  9│     "impl": {');
		expect(codeTop).not.toContain(secretToken);

		// Scrolling down (`↓` / `PgDn`) moves through `impl` properties and shows M13-redacted secrets + `writeScope`.
		const maxScroll = internals.wfOut.geometry?.codeMaxScroll ?? 0;
		expect(maxScroll).toBeGreaterThan(0);
		comp.handleInput("\x1b[B");
		expect(internals.wfState.codeScroll).toBe(1);
		comp.handleInput("\x1b[6~"); // PageDown
		const codeMid = plain(130);
		expect(codeMid).toContain('"writeScope": ["src/cache/**"]');
		expect(codeMid).toContain("[REDACTED]");
		expect(codeMid).not.toContain(secretToken);

		// Scroll down to bottom (`G`) to inspect `edges`, inline loop/fired comments, and `output`.
		comp.handleInput("G");
		expect(internals.wfState.codeScroll).toBe(maxScroll);
		const codeBottom = plain(130);
		expect(codeBottom).toContain('"edges": [');
		expect(codeBottom).toContain('"review -> impl (fail, max=3)"');
		expect(codeBottom).toContain("↺ 1/3");
		expect(codeBottom).toContain("✓ fired");
		expect(codeBottom).toContain('"output": "review"');
		expect(codeBottom).toContain("});");

		// Mouse wheel scrolls code view up and `g` jumps back to line 1.
		comp.handleMouse(dev<TuiMouseEvent>({ type: "wheel", wheelDelta: -1, x: 50, y: 10 }));
		expect(internals.wfState.codeScroll).toBeLessThan(maxScroll);
		comp.handleInput("g");
		expect(internals.wfState.codeScroll).toBe(0);

		// Moving focus back to list (`←`) and pressing `↓` switches workflows and resets codeScroll.
		comp.handleInput("G");
		expect(internals.wfState.codeScroll).toBeGreaterThan(0);
		comp.handleInput("\x1b[D");
		expect(internals.wfState.focus).toBe("list");
		comp.handleInput("\x1b[B");
		expect(internals.wfState.cursor).toBe(1);
		expect(internals.wfState.codeScroll).toBe(0);
		expect(plain(130)).toContain("wf-done");

		// `Esc` exits code view back to normal Workflows graph without closing the panel.
		comp.handleInput("\x1b");
		expect(internals.wfState.codeMode).toBe(false);
		expect(internals.tasksOpen).toBe(true);

		// `c` toggles on and off cleanly too.
		comp.handleInput("c");
		expect(internals.wfState.codeMode).toBe(true);
		comp.handleInput("c");
		expect(internals.wfState.codeMode).toBe(false);

		comp.dispose();

		// Global Overview (`a`) + immediate `c` opens the selected RUNNING workflow (not an earlier non-running one),
		// and `Esc` returns straight back to Global Overview.
		const nonRunning: GraphWorkflowRecord = {
			...raw.live[0]!,
			id: "wf-awaiting",
			name: "awaiting-merge",
			status: "awaiting_settlement",
		};
		const runningWf: GraphWorkflowRecord = {
			...raw.live[0]!,
			id: "wf-active-run",
			name: "active-pipeline",
			status: "running",
		};
		const { comp: ovComp, internals: ovInternals } = makeComponent({
			raw: { live: [nonRunning, runningWf], history: [] },
			ascii: true,
			rows: 24,
		});
		ovComp.handleInput("w");
		ovComp.handleInput("a");
		ovComp.render(120);
		expect(ovInternals.wfState.overview).toBe(true);
		// Press `c` immediately before moving arrows: must sync to overviewSelected (`wf-active-run`).
		ovComp.handleInput("c");
		expect(ovInternals.wfState.overview).toBe(true);
		expect(ovInternals.wfState.codeMode).toBe(true);
		const asciiLines = ovComp.render(120).map((l) => stripTerminalSequences(l));
		const asciiText = asciiLines.join("\n");
		expect(asciiText).toContain("wf-active-run");
		expect(asciiText).toContain("create_wf({");
		expect(asciiText).not.toContain("wf-awaiting");
		// Verify `drawWorkflowCodePane` itself emits strictly pure ASCII (`^[\x20-\x7e]*$`) when `ascii: true`.
		const asciiSnap = buildViewSnapshot(
			{ ...makeSnapshotSource(makeTeamFixture(2, 2)), workflows: () => ({ live: [runningWf], history: [] }) },
			new ViewFeed(),
			{ inMode: true, bossCost: 0, bossTokens: 0, now: NOW },
		);
		const asciiCanvas = new Canvas(100, 40);
		drawWorkflowCodePane(asciiCanvas, asciiSnap.workflows![0]!, { x: 0, y: 0, w: 100, h: 40 }, {
			palette: createPalette(fakeTheme(), true, "en"),
			lang: "en",
			now: NOW,
			selectedNodeId: "impl",
			scroll: 0,
		});
		const rawAsciiCode = asciiCanvas.toLines().map((l) => stripTerminalSequences(l));
		expect(rawAsciiCode.join("\n")).toContain("@ 1/3");
		expect(rawAsciiCode.join("\n")).toContain("v fired");
		for (const line of rawAsciiCode) {
			expect(line).toMatch(/^[\x20-\x7e]*$/);
		}
		// `Esc` returns directly back to Global Overview.
		ovComp.handleInput("\x1b");
		expect(ovInternals.wfState.codeMode).toBe(false);
		expect(ovInternals.wfState.overview).toBe(true);
		expect(ovInternals.tasksOpen).toBe(true);

		ovComp.dispose();
	});

	it("renders pendingLoopReentries waiting-siblings annotations in Code View, Graph, and Inspector (Unicode and ASCII)", () => {
		const raw = makeRawWorkflows();
		const wfPending: GraphWorkflowRecord = {
			...raw.live[0]!,
			id: "wf-drain",
			name: "parallel-drain",
			nodes: {
				repair: { id: "repair", kind: "agent", state: "done", pipe: "summary", target: "m1", activations: 1, updatedAt: NOW - 30_000 },
				a: { id: "a", kind: "agent", state: "failed", verdict: "fail", pipe: "summary", target: "m2", readOnly: true, activations: 1, updatedAt: NOW - 5_000 },
				b: { id: "b", kind: "agent", state: "running", pipe: "summary", target: "m3", readOnly: true, activations: 1, taskId: "t-b", updatedAt: NOW - 10_000 },
			},
			nodeOrder: ["repair", "a", "b"],
			entryNodes: ["repair"],
			outputNodes: ["a", "b"],
			edges: [
				{ id: "e1", from: "repair", to: "a", when: "always", back: false },
				{ id: "e2", from: "repair", to: "b", when: "always", back: false },
				{ id: "e3", from: "a", to: "repair", when: "fail", max: 3, back: true },
				{ id: "e4", from: "b", to: "repair", when: "fail", max: 3, back: true },
			],
			edgeStates: {
				e1: { token: "fired", runs: 1 },
				e2: { token: "fired", runs: 1 },
				e3: { token: "none", runs: 0 },
				e4: { token: "none", runs: 0 },
			},
			pendingLoopReentries: {
				repair: {
					targetNodeId: "repair",
					sinceAt: NOW - 5_000,
					entries: [{ edgeId: "e3", fromNodeId: "a", feedback: "A failed", at: NOW - 5_000 }],
				},
			},
		};
		const { comp, plain } = makeComponent({ raw: { live: [wfPending], history: [] }, rows: 32 });
		comp.handleInput("w");
		const graphText = plain(130);
		expect(graphText).toContain("↺ 0/3 ⏳");

		// Select `repair` node in graph to verify the inspector shows queued re-entry waiting on siblings.
		comp.handleInput("\r");
		comp.handleInput("\x1b[D");
		expect(plain(130)).toContain("⏳ waiting siblings (a)");

		// Toggle Code View (`c`): verify inline `⏳ waiting siblings` on both `repair` and `a -> repair`.
		comp.handleInput("c");
		const codeTop = plain(130);
		expect(codeTop).toContain("⏳ waiting siblings");
		comp.handleInput("G");
		const codeBottom = plain(130);
		expect(codeBottom).toContain('"a -> repair (fail, max=3)"');
		expect(codeBottom).toContain("↺ 0/3 · ⏳ waiting siblings");
		comp.dispose();

		// Verify ASCII Code View stays strictly pure ASCII.
		const snap = buildViewSnapshot(
			{ ...makeSnapshotSource(makeTeamFixture(2, 2)), workflows: () => ({ live: [wfPending], history: [] }) },
			new ViewFeed(),
			{ inMode: true, bossCost: 0, bossTokens: 0, now: NOW },
		);
		const asciiCanvas = new Canvas(100, 32);
		drawWorkflowCodePane(asciiCanvas, snap.workflows![0]!, { x: 0, y: 0, w: 100, h: 32 }, {
			palette: createPalette(fakeTheme(), true, "en"),
			lang: "en",
			now: NOW,
			scroll: 0,
		});
		const asciiLines = asciiCanvas.toLines().map((l) => stripTerminalSequences(l));
		expect(asciiLines.join("\n")).toContain("@ 0/3 | ~ waiting siblings");
		for (const line of asciiLines) {
			expect(line).toMatch(/^[\x20-\x7e]*$/);
		}
	});

	it("renders pool nodes with distinct pool kind/assignee labels in graph inspector, global overview, code view, and unclaimed node detail", () => {
		const baseTeam = makeTeamFixture(1, 2);
		const team: Team = {
			...baseTeam,
			pools: [
				{
					name: "finalcheck",
					role: "explorer",
					department: "",
					members: ["m1", "m2"],
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
			members: {
				...baseTeam.members,
				m1: { ...baseTeam.members.m1!, codename: "Evan", role: "explorer", department: "", pool: "finalcheck" },
				m2: { ...baseTeam.members.m2!, codename: "Ken", role: "explorer", department: "", pool: "finalcheck" },
			},
		};
		const wfPool: GraphWorkflowRecord = {
			version: 3,
			id: "wf-pool-ui",
			name: "pool-verify",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["checkWait", "checkClaimed"],
			outputNodes: ["checkWait", "checkClaimed"],
			status: "running",
			nodes: {
				checkWait: {
					id: "checkWait",
					kind: "agent",
					state: "waiting",
					pipe: "none",
					target: "finalcheck",
					readOnly: true,
					goal: "Blind verify billing snapshot",
					activations: 0,
					updatedAt: NOW - 10_000,
				},
				checkClaimed: {
					id: "checkClaimed",
					kind: "agent",
					state: "running",
					pipe: "none",
					target: "finalcheck",
					assignedMember: "m1",
					readOnly: true,
					goal: "Blind verify listing rows",
					taskId: "t-claimed",
					activations: 1,
					updatedAt: NOW - 5_000,
				},
			},
			nodeOrder: ["checkWait", "checkClaimed"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: NOW - 20_000,
			roundStartedAt: NOW - 20_000,
			updatedAt: NOW - 5_000,
		};

		const source: SnapshotSource = {
			...makeSnapshotSource(team),
			workflows: () => ({ live: [wfPool], history: [] }),
		};
		const feed = new ViewFeed();
		const tui = dev<TUI>({ terminal: { rows: 34, columns: 132 }, requestRender: () => {} });
		const bridge: ViewHostBridge = {
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		};
		const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
		const plain = (w = 132) => comp.render(w).map((l) => stripTerminalSequences(l)).join("\n");

		comp.handleInput("w");
		const graphText = plain();
		// Legend documents `⊞ pool`, double-line borders render for both pool nodes, default selected running node shows `⊞ finalcheck → Evan`.
		expect(graphText).toContain("⊞ pool");
		expect(graphText).toContain("╔");
		expect(graphText).toContain("⊞ Evan");
		expect(graphText).toContain("⊞ finalcheck");
		expect(graphText).toContain("⊞ finalcheck → Evan (explorer)");

		// Code view inline comments distinguish pool target and claimed member.
		comp.handleInput("c");
		const codeText = plain();
		expect(codeText).toContain("⊞ finalcheck (explorer)");
		expect(codeText).toContain("⊞ finalcheck → Evan (explorer)");
		comp.handleInput("c");

		// Global overview selected strip also displays `⊞ finalcheck → Evan`.
		comp.handleInput("a");
		const overviewText = plain();
		expect(overviewText).toContain("╔");
		expect(overviewText).toContain("⊞ finalcheck → Evan");
		comp.handleInput("\x1b");

		// Exiting global overview returns to graph view on `checkClaimed`; Enter opens the claimed member's detail with pool provenance.
		comp.handleInput("\r");
		expect(plain()).toContain("⊞ finalcheck → Evan (Explorer) · t-claimed");
		comp.handleInput("\x1b");

		// Move up to unclaimed pool node `checkWait` and press Enter to open its detail view:
		// must show live pool queue/member summary + unclaimed hint (never trying to open a nonexistent `finalcheck` session).
		comp.handleInput("\x1b[A");
		expect(plain()).toContain("⊞ finalcheck (explorer)");
		comp.handleInput("\r");
		const detailText = plain();
		expect(detailText).toContain("⊞ finalcheck (Explorer)");
		expect(detailText).toContain("Members: Evan");
		expect(detailText).toContain("Waiting for an idle member in pool finalcheck to claim this step");
		comp.dispose();
	});

	it("wraps long goal/context line 1 inside contentWidth without truncation, keeps empty overview Enter/t inert, and anchors code/detail view by wfId across background re-sorts", () => {
		const team = makeTeamFixture(1, 2);
		const longGoal =
			"ALPHA_START_001 verify billing ledger reconciliation across multi-source deletion restore snapshots and emit exact reproduction steps OMEGA_END_999";
		const wfATime = NOW - 30_000;
		let wfBTime = NOW - 60_000;

		const makeWf = (id: string, name: string, status: GraphWorkflowRecord["status"], goal: string, updatedAt: number): GraphWorkflowRecord => ({
			version: 3,
			id,
			name,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			status,
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					state: status === "running" ? "running" : "done",
					pipe: "none",
					target: "m1",
					assignedMember: "m1",
					readOnly: true,
					goal,
					activations: 1,
					updatedAt,
				},
			},
			nodeOrder: ["step"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: NOW - 120_000,
			roundStartedAt: NOW - 120_000,
			updatedAt,
		});

		let liveList: GraphWorkflowRecord[] = [
			makeWf("wf-first", "first-wf", "awaiting_settlement", longGoal, wfATime),
			makeWf("wf-second", "second-wf", "awaiting_settlement", "SECOND_WF_GOAL_MARKER", wfBTime),
		];
		const source: SnapshotSource = {
			...makeSnapshotSource(team),
			workflows: () => ({ live: liveList, history: [] }),
		};
		const feed = new ViewFeed();
		const tui = dev<TUI>({ terminal: { rows: 34, columns: 96 }, requestRender: () => {} });
		const bridge: ViewHostBridge = {
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		};
		const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
		const plain = (w = 96) => comp.render(w).map((l) => stripTerminalSequences(l)).join("\n");

		// 1. Code view (`c`) on a narrow 96-col terminal must wrap line 1 of `goal` cleanly with zero dropped/ellipsized characters.
		comp.handleInput("w");
		plain(96);
		comp.handleInput("c");
		const codeOut = plain(96);
		expect(codeOut).toContain("ALPHA_START_001");
		expect(codeOut).toContain("OMEGA_END_999");
		// Every word of `longGoal` must survive intact across the wrapped lines (no `…` dropping characters off line 1).
		for (const token of ["reconciliation", "multi-source", "reproduction", "snapshots"]) {
			expect(codeOut, `code view must preserve "${token}" without truncating line 1`).toContain(token);
		}

		// 2. Background re-sort: while viewing `wf-first` in code mode, `wf-second` gets a newer `updatedAt` and moves to index 0.
		// Selection MUST stay anchored on `wf-first` (via `wfId`) instead of jumping to `wf-second`!
		wfBTime = NOW - 1_000;
		liveList = [
			makeWf("wf-second", "second-wf", "awaiting_settlement", "SECOND_WF_GOAL_MARKER", wfBTime),
			makeWf("wf-first", "first-wf", "awaiting_settlement", longGoal, wfATime),
		];
		const afterResort = plain(96);
		expect(afterResort).toContain("first-wf");
		expect(afterResort).toContain("ALPHA_START_001");
		expect(afterResort).not.toContain("SECOND_WF_GOAL_MARKER");

		// Exit code mode back to list/graph, then enter empty Global Overview (`a`) while zero running workflows exist.
		comp.handleInput("c");
		comp.handleInput("a");
		const emptyOverview = plain(96);
		expect(emptyOverview).toContain("No running workflows");

		// 3. Pressing Enter or `t` in empty Global Overview must NOT open an archived/awaiting workflow's detail view.
		comp.handleInput("\r");
		expect(plain(96)).toContain("No running workflows");
		comp.handleInput("t");
		expect(plain(96)).toContain("No running workflows");
		comp.dispose();
	});

	it("wf-code escapes long string-array items (e.g. run commands with quotes and backslashes) before wrapping so no tail chars are truncated", () => {
		const cmdWithEscapes =
			'node -e "const a = \\"alpha\\\\beta\\"; const b = \\"gamma\\\\delta\\"; console.log(\\"epsilon\\\\zeta\\", \\"TAIL_MARKER_999\\");"';
		const wf = sampleWorkflow({
			id: "wf-escaped-run",
			name: "escaped-run",
			definition: {
				name: "escaped-run",
				nodes: {
					gate: { run: [cmdWithEscapes, "echo ok"] },
				},
			},
			nodes: [
				wfNode("gate", {
					kind: "run",
					label: "$ node -e ...",
					run: [cmdWithEscapes, "echo ok"],
					state: "waiting",
				}),
			],
			edges: [],
		});
		const palette = createPalette(fakeTheme(), false, "en");
		const contentWidth = 54;
		const codeLines = buildWorkflowCodeLines(wf, contentWidth, { palette, lang: "en", now: NOW });
		// Collect the wrapped `"run": [ ... ]` lines belonging to `cmdWithEscapes`.
		const runStart = codeLines.findIndex((row) => row.segs.map(([t]) => t).join("").includes('"run": ['));
		expect(runStart).toBeGreaterThan(-1);
		const itemRows: string[] = [];
		for (let i = runStart + 1; i < codeLines.length; i += 1) {
			const text = codeLines[i]!.segs.map(([t]) => t).join("");
			if (text.includes('"echo ok"')) break;
			itemRows.push(text);
		}
		expect(itemRows.length, "long escaped run command should wrap onto multiple lines").toBeGreaterThan(1);
		// Every wrapped line must fit strictly inside `contentWidth`, and reconstructing the JSON string literal
		// across the wrapped chunks (stripping only leading indent, keeping trailing spaces before wraps) must
		// parse back to the exact original command with zero split `\"`/`\\` or dropped characters.
		let joinedLiteral = "";
		for (const rowText of itemRows) {
			expect(rowText.length).toBeLessThanOrEqual(contentWidth);
			joinedLiteral += rowText.replace(/^\s+/, "");
		}
		// Strip trailing array comma and parse the reconstructed JSON string literal.
		expect(joinedLiteral.endsWith(",")).toBe(true);
		expect(JSON.parse(joinedLiteral.slice(0, -1))).toBe(cmdWithEscapes);

		// Render onto a real Canvas of matching width (`gutterW = 6` + `contentWidth = 54` + `1` scrollbar = 61 cols)
		// and verify zero ellipsis truncation (`…`) occurs on the wrapped command lines.
		const canvas = new Canvas(61, 30);
		drawWorkflowCodePane(canvas, wf, { x: 0, y: 0, w: 61, h: 30 }, { palette, lang: "en", now: NOW, scroll: 0 });
		const rendered = canvas.toLines().map((l) => stripTerminalSequences(l));
		const runRendered = rendered.filter((l) => l.includes("alpha") || l.includes("gamma") || l.includes("epsilon") || l.includes("TAIL_MARKER_999"));
		expect(runRendered.length).toBeGreaterThan(0);
		for (const line of runRendered) {
			expect(line, `wrapped run line must not overflow into ellipsis: ${line}`).not.toContain("…");
		}
		expect(rendered.join("\n")).toContain("TAIL_MARKER_999");
	});

	it("surfaces cooperative handoff badges (handingOffTo), binding version vN, and multi-attempt lineage across graph cards, inspector, code view, and node detail", () => {
		const team: Team = {
			version: 1,
			createdAt: new Date(NOW - 200_000).toISOString(),
			root: "/tmp/wf-handoff",
			members: {
				m1: { name: "m1", codename: "Min", role: "worker", department: "", sessionFile: "", hiredAt: new Date(NOW - 100_000).toISOString(), generation: 1 },
				m2: { name: "m2", codename: "Kai", role: "worker", department: "", sessionFile: "", hiredAt: new Date(NOW - 100_000).toISOString(), generation: 1 },
			},
			departments: [],
			recalls: [],
			tombstones: {},
			retired: {},
		};
		const liveWf: GraphWorkflowRecord = {
			version: 3,
			id: "wf-handoff",
			name: "handoff-demo",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["m1"],
			worktreeId: "wf-handoff",
			entryNodes: ["repair"],
			outputNodes: ["repair"],
			status: "running",
			nodes: {
				repair: {
					id: "repair",
					kind: "agent",
					state: "running",
					pipe: "summary",
					target: "m2",
					assignedMember: "m1",
					bindingVersion: 2,
					goal: "Finish migration",
					activations: 2,
					taskId: "t-att-1",
					pendingHandoff: {
						fromTaskId: "t-att-1",
						fromExecutor: "m1",
						toTarget: "m2",
						toBindingVersion: 2,
						requestedAt: NOW - 5_000,
					},
					attempts: [
						{
							attempt: 1,
							taskId: "t-att-1",
							bindingVersion: 1,
							boundTarget: "m1",
							executor: "m1",
							status: "handing_off",
							startedAt: NOW - 60_000,
						},
					],
					updatedAt: NOW - 5_000,
				},
			},
			nodeOrder: ["repair"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 0,
			createdAt: NOW - 60_000,
			roundStartedAt: NOW - 60_000,
			updatedAt: NOW - 5_000,
		};
		const source: SnapshotSource = {
			...makeSnapshotSource(team),
			workflows: () => ({ live: [liveWf], history: [] }),
		};
		const feed = new ViewFeed();
		const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: NOW });
		const wfView = snap.workflows!.find((w) => w.id === "wf-handoff")!;
		const nodeView = wfView.nodes.find((n) => n.id === "repair")!;
		expect(nodeView.bindingVersion).toBe(2);
		expect(nodeView.handingOffTo).toBe("Kai");
		expect(nodeView.attempts).toEqual([
			{ attempt: 1, bindingVersion: 1, executorLabel: "Min", status: "handing_off" },
		]);

		const palette = createPalette(fakeTheme(), false, "en");
		const codeLines = buildWorkflowCodeLines(wfView, 80, { palette, lang: "en", now: NOW });
		const codeText = codeLines.map((l) => l.segs.map(([t]) => t).join("")).join("\n");
		expect(codeText).toContain("handing off -> Kai");
		expect(codeText).toContain("v2");

		const tui = dev<TUI>({ terminal: { rows: 30, columns: 112 }, requestRender: () => {} });
		const bridge: ViewHostBridge = {
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		};
		const comp = new OrdonViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
		comp.handleInput("w"); // open Workflows tab directly
		comp.render(112);
		comp.handleInput("\r"); // enter graph
		const graphText = stripTerminalSequences(comp.render(112).join("\n"));
		expect(graphText).toContain("-> Kai");
		expect(graphText).toContain("handing off -> Kai");
		expect(graphText).toContain("#1 Min(handing_off)");

		comp.handleInput("\r"); // open node output detail
		const detailText = stripTerminalSequences(comp.render(112).join("\n"));
		expect(detailText).toContain("handing off -> Kai");
		expect(detailText).toContain("v2");
		expect(detailText).toContain("attempts: #1 Min(handing_off)");
		comp.dispose();
	});
});
