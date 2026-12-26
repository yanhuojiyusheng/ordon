/** Normalization of live + archived workflows (`src/tui/view/wf-snapshot.ts`) and stat-cached disk reads. */

import { describe, expect, it } from "vitest";
import { buildViewWorkflows, WF_HISTORY_LIMIT, wfProgress } from "../../src/tui/view/wf-snapshot.js";
import {
	archivedTopologyOf,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "../../src/workflow/graph-model.js";
import { appendWorkflowHistory, createWorkflowViewReader, mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { freshProject } from "../helpers/fixture.js";

const TEAM = {
	members: {
		w1: { name: "w1", codename: "Ada", role: "worker" as const, department: "eng", generation: 1, hiredAt: "", sessionFile: "" },
		r1: { name: "r1", codename: "Lin", role: "reviewer" as const, department: "qa", generation: 1, hiredAt: "", sessionFile: "" },
	},
};

function makeLive(id: string, patch: Partial<GraphWorkflowRecord> = {}): GraphWorkflowRecord {
	const now = 1_700_000_000_000;
	return {
		version: 3,
		id,
		name: "cache refactor",
		owner: "boss",
		ownerDepartment: "",
		round: 2,
		reworkCount: 1,
		contributors: ["w1"],
		worktreeId: id,
		entryNodes: ["impl"],
		outputNodes: ["review"],
		status: "running",
		nodes: {
			impl: {
				id: "impl",
				kind: "agent",
				state: "running",
				pipe: "summary",
				target: "pool-dev",
				assignedMember: "w1",
				goal: "Use token=ghp_1234567890abcdef1234567890abcdef1234 carefully",
				writeScope: [{ dir: "src/cache" }],
				taskId: "t-impl",
				activations: 2,
				enteredVia: "e3",
				updatedAt: now + 50,
			},
			test: {
				id: "test",
				kind: "run",
				state: "waiting",
				pipe: "summary",
				run: ["pnpm unit", "pnpm check"],
				activations: 0,
				updatedAt: now,
			},
			review: {
				id: "review",
				kind: "agent",
				state: "waiting",
				pipe: "summary",
				target: "r1",
				readOnly: true,
				activations: 0,
				updatedAt: now,
			},
		},
		nodeOrder: ["impl", "test", "review"],
		edges: [
			{ id: "e0", from: "wf-upstream", to: "impl", when: "pass", back: false },
			{ id: "e1", from: "impl", to: "test", when: "always", back: false },
			{ id: "e2", from: "test", to: "review", when: "pass", back: false },
			{ id: "e3", from: "review", to: "impl", when: "fail", max: 3, back: true },
		],
		edgeStates: {
			e0: { token: "fired", runs: 1 },
			e1: { token: "none", runs: 1 },
			e2: { token: "none", runs: 0 },
			e3: { token: "fired", runs: 1 },
		},
		edgeSeq: 4,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now + 50,
		...patch,
	};
}

describe("buildViewWorkflows", () => {
	it("resolves codenames, adds external upstream nodes, binds startedAt, redacts secrets, and sorts live before archived", () => {
		const running = makeLive("wf-run", { status: "running", updatedAt: 100 });
		const blocked = makeLive("wf-blk", { status: "blocked", updatedAt: 300 });
		const settle = makeLive("wf-set", { status: "awaiting_settlement", updatedAt: 200 });
		const archivedWithTopo: GraphWorkflowHistoryRecord = {
			version: 3,
			id: "wf-old-topo",
			name: "with topo",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["w1"],
			status: "completed",
			nodeCount: 3,
			edgeCount: 4,
			createdAt: 10,
			finishedAt: 500,
			nodeSummary: [
				{ id: "impl", kind: "agent", state: "done", assignedMember: "w1", taskId: "t-old", activations: 1 },
				{ id: "test", kind: "run", state: "passed", activations: 1 },
				{ id: "review", kind: "agent", state: "passed", assignedMember: "r1", verdict: "pass", activations: 1 },
			],
			topology: archivedTopologyOf(running),
		};
		const archivedLegacy: GraphWorkflowHistoryRecord = {
			version: 3,
			id: "wf-old-legacy",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			status: "cancelled",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: 10,
			finishedAt: 400,
			reason: "superseded",
			nodeSummary: [{ id: "step", kind: "agent", state: "cancelled", assignedMember: "r1", activations: 1 }],
		};

		const list = buildViewWorkflows(
			{ live: [settle, blocked, running], history: [archivedLegacy, archivedWithTopo] },
			TEAM,
			[{ taskId: "t-impl", startedAt: 1_700_000_000_010, createdAt: 1_700_000_000_000 }],
		);
		expect(list.map((w) => w.id)).toEqual(["wf-run", "wf-blk", "wf-set", "wf-old-topo", "wf-old-legacy"]);

		const live = list[0]!;
		expect(live.contributors).toEqual(["Ada"]);
		// External upstream ref is synthesized as an `external` node so its edge has both endpoints.
		expect(live.nodes[0]).toMatchObject({ id: "wf-upstream", kind: "external", state: "external" });
		const impl = live.nodes.find((n) => n.id === "impl")!;
		expect(impl.label).toBe("Ada");
		expect(impl.role).toBe("worker");
		expect(impl.writeScope).toEqual(["src/cache"]);
		expect(impl.startedAt).toBe(1_700_000_000_010);
		expect(impl.enteredVia).toBe("review");
		expect(impl.enteredViaEdgeId).toBe("e3");
		expect(live.edges.find((e) => e.back)?.id).toBe("e3");
		expect(impl.goal).not.toContain("ghp_1234567890abcdef");
		expect(live.nodes.find((n) => n.id === "test")?.label).toBe("$ pnpm unit (+1)");
		expect(wfProgress(live)).toEqual({ done: 0, total: 3 }); // external node excluded

		const withTopo = list[3]!;
		expect(withTopo.live).toBe(false);
		expect(withTopo.hasTopology).toBe(true);
		expect(withTopo.edges).toHaveLength(4);
		expect(wfProgress(withTopo)).toEqual({ done: 3, total: 3 });

		const legacy = list[4]!;
		expect(legacy.hasTopology).toBe(false);
		expect(legacy.edges).toEqual([]);
		expect(legacy.reason).toBe("superseded");
	});

	it("archived topology keeps node goal and writeScope like the live node", () => {
		const live = makeLive("wf-arch-fields");
		const archived: GraphWorkflowHistoryRecord = {
			version: 3,
			id: "wf-arch-fields-old",
			name: "archived fields",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["w1"],
			status: "completed",
			nodeCount: 3,
			edgeCount: 4,
			createdAt: 10,
			finishedAt: 500,
			nodeSummary: [
				{ id: "impl", kind: "agent", state: "done", assignedMember: "w1", taskId: "t-old", activations: 1 },
				{ id: "test", kind: "run", state: "passed", activations: 1 },
				{ id: "review", kind: "agent", state: "passed", assignedMember: "r1", verdict: "pass", activations: 1 },
			],
			topology: archivedTopologyOf(live),
		};
		const list = buildViewWorkflows({ live: [live], history: [archived] }, TEAM, []);
		const liveImpl = list[0]!.nodes.find((n) => n.id === "impl")!;
		const archivedImpl = list[1]!.nodes.find((n) => n.id === "impl")!;
		// The static descriptor is persisted in the archived topology; the view must surface the same goal (redacted) and scope.
		expect(archivedImpl.goal).toBe(liveImpl.goal);
		expect(archivedImpl.goal).toContain("Use token=");
		expect(archivedImpl.goal).not.toContain("ghp_1234567890abcdef");
		expect(liveImpl.writeScope).toEqual(["src/cache"]);
		expect(archivedImpl.writeScope).toEqual(["src/cache/"]);
		const archivedRun = list[1]!.nodes.find((n) => n.id === "test")!;
		expect(archivedRun.goal).toBeUndefined();
		expect(archivedRun.writeScope).toBeUndefined();
	});

	it("caps archived workflows at WF_HISTORY_LIMIT keeping the newest", () => {
		const history: GraphWorkflowHistoryRecord[] = [];
		for (let i = 0; i < WF_HISTORY_LIMIT + 10; i += 1) {
			history.push({
				version: 3,
				id: `wf-${i}`,
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				status: "completed",
				nodeCount: 1,
				edgeCount: 0,
				createdAt: i,
				finishedAt: 1_000 + i,
				nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
			});
		}
		const list = buildViewWorkflows({ live: [], history }, TEAM, []);
		expect(list).toHaveLength(WF_HISTORY_LIMIT);
		expect(list[0]?.id).toBe(`wf-${WF_HISTORY_LIMIT + 9}`);
	});

	it("createWorkflowViewReader caches unchanged files by stat and picks up disk writes", () => {
		const { paths } = freshProject("wf-view-reader");
		const read = createWorkflowViewReader(paths);
		expect(read()).toEqual({ live: [], history: [] });

		const liveWf = makeLive("wf-live-1");
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[liveWf.id] = liveWf;
			markDirty();
		});
		const first = read();
		expect(first.live.map((w) => w.id)).toEqual(["wf-live-1"]);
		// Second call with unchanged files returns the cached array reference.
		const second = read();
		expect(second.live).toBe(first.live);

		appendWorkflowHistory(paths, {
			version: 3,
			id: "wf-hist-1",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: 1,
			finishedAt: 2,
			nodeSummary: [],
		});
		const third = read();
		expect(third.history.map((h) => h.id)).toEqual(["wf-hist-1"]);
	});

	it("memoizes ViewWorkflow projections across unchanged frames and reuses archived records across live updates", () => {
		const live1 = [makeLive("wf-live-memo", { updatedAt: 100 })];
		const archivedRec: GraphWorkflowHistoryRecord = {
			version: 3,
			id: "wf-arch-memo",
			name: "archived",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["w1"],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: 10,
			finishedAt: 20,
			nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
		};
		const history = [archivedRec];
		const tasks = [{ taskId: "t-impl", startedAt: 500, createdAt: 400 }];

		const first = buildViewWorkflows({ live: live1, history }, TEAM, tasks);
		const second = buildViewWorkflows({ live: live1, history }, TEAM, tasks);
		expect(second).toBe(first);

		// When a live workflow updates (new live array), archived ViewWorkflow objects keep their cached references.
		const live2 = [makeLive("wf-live-memo", { updatedAt: 200 })];
		const third = buildViewWorkflows({ live: live2, history }, TEAM, tasks);
		expect(third).not.toBe(first);
		expect(third[1]).toBe(first[1]);

		// Changing a running task's startedAt invalidates the live projection.
		const fourth = buildViewWorkflows({ live: live2, history }, TEAM, [{ taskId: "t-impl", startedAt: 600, createdAt: 400 }]);
		expect(fourth).not.toBe(third);
		expect(fourth[0]?.nodes.find((n) => n.id === "impl")?.startedAt).toBe(600);
	});

	it("surfaces live GateQueue queued position/timer and running gate start time, invalidating cache on transitions", () => {
		const live = [
			makeLive("wf-gate-q", {
				nodes: {
					impl: { id: "impl", kind: "agent", state: "done", pipe: "summary", target: "w1", activations: 1, updatedAt: 1_000 },
					test: { id: "test", kind: "run", state: "running", pipe: "none", run: ["pnpm unit"], activations: 1, updatedAt: 2_000 },
				},
				nodeOrder: ["impl", "test"],
				edges: [{ id: "e1", from: "impl", to: "test", when: "always", back: false }],
				edgeStates: { e1: { token: "fired", runs: 1 } },
			}),
		];
		const history: GraphWorkflowHistoryRecord[] = [];
		const q1 = new Map([["wf:wf-gate-q:test", { status: "queued" as const, position: 2, sinceAt: 2_500 }]]);
		const snap1 = buildViewWorkflows({ live, history }, TEAM, [], q1);
		const gate1 = snap1[0]?.nodes.find((n) => n.id === "test");
		expect(gate1?.gateQueuePos).toBe(2);
		expect(gate1?.gateQueuedAt).toBe(2_500);
		expect(gate1?.startedAt).toBeUndefined();

		// Same gateStates hits memo cache.
		expect(buildViewWorkflows({ live, history }, TEAM, [], q1)).toBe(snap1);

		// Advancing from queued #2 -> running invalidates cache and sets startedAt.
		const q2 = new Map([["wf:wf-gate-q:test", { status: "running" as const, sinceAt: 3_500 }]]);
		const snap2 = buildViewWorkflows({ live, history }, TEAM, [], q2);
		expect(snap2).not.toBe(snap1);
		const gate2 = snap2[0]?.nodes.find((n) => n.id === "test");
		expect(gate2?.gateQueuePos).toBeUndefined();
		expect(gate2?.gateQueuedAt).toBeUndefined();
		expect(gate2?.startedAt).toBe(3_500);
	});

	it("identifies both bare-name and pool:-prefixed pool targets, clears concrete executor while unclaimed, and tracks pool FIFO queue state", () => {
		const poolTeam = {
			members: {
				...TEAM.members,
				exp1: { codename: "Evan", role: "explorer" as const, name: "exp1", department: "", hiredAt: "2026-01-01T00:00:00.000Z", sessionFile: "exp1.jsonl", generation: 1, pool: "finalcheck" },
				exp2: { codename: "Ken", role: "explorer" as const, name: "exp2", department: "", hiredAt: "2026-01-01T00:00:00.000Z", sessionFile: "exp2.jsonl", generation: 1, pool: "finalcheck" },
			},
			pools: [
				{ name: "finalcheck", role: "explorer" as const, department: "", members: ["exp1", "exp2"], createdAt: "2026-01-01T00:00:00.000Z" },
			],
		};
		const live = [
			makeLive("wf-pool-nodes", {
				nodes: {
					waitBare: { id: "waitBare", kind: "agent", state: "waiting", pipe: "none", target: "finalcheck", readOnly: true, activations: 0, updatedAt: 1_000 },
					queuedBare: { id: "queuedBare", kind: "agent", state: "running", pipe: "none", target: "finalcheck", readOnly: true, taskId: "t-q", activations: 1, updatedAt: 2_000 },
					claimedPrefixed: { id: "claimedPrefixed", kind: "agent", state: "running", pipe: "none", target: "pool:finalcheck", assignedMember: "exp1", readOnly: true, taskId: "t-run", activations: 1, updatedAt: 3_000 },
				},
				nodeOrder: ["waitBare", "queuedBare", "claimedPrefixed"],
				edges: [],
				edgeStates: {},
			}),
		];
		const tasks = [
			{ taskId: "t-q", createdAt: 1_800, waitingPool: true, poolName: "finalcheck" },
			{ taskId: "t-run", createdAt: 2_500, startedAt: 2_600, poolName: "finalcheck" },
		];
		const [wf] = buildViewWorkflows({ live, history: [] }, poolTeam, tasks);

		// Bare-name waiting pool node is recognized as pool (never mistaken for a concrete member executor).
		const waitNode = wf?.nodes.find((n) => n.id === "waitBare");
		expect(waitNode?.pool).toBe("finalcheck");
		expect(waitNode?.label).toBe("finalcheck");
		expect(waitNode?.executor).toBeUndefined();
		expect(waitNode?.role).toBe("explorer");
		expect(waitNode?.poolQueued).toBeUndefined();

		// Running but still waiting in pool FIFO queue marks `poolQueued` and omits `startedAt` in favor of `poolQueuedAt`.
		const queuedNode = wf?.nodes.find((n) => n.id === "queuedBare");
		expect(queuedNode?.pool).toBe("finalcheck");
		expect(queuedNode?.executor).toBeUndefined();
		expect(queuedNode?.poolQueued).toBe(true);
		expect(queuedNode?.poolQueuedAt).toBe(1_800);
		expect(queuedNode?.startedAt).toBeUndefined();

		// Claimed pool node keeps `pool: "finalcheck"` while surfacing the concrete member codename & executor.
		const claimedNode = wf?.nodes.find((n) => n.id === "claimedPrefixed");
		expect(claimedNode?.pool).toBe("finalcheck");
		expect(claimedNode?.label).toBe("Evan");
		expect(claimedNode?.executor).toBe("exp1");
		expect(claimedNode?.role).toBe("explorer");
		expect(claimedNode?.poolQueued).toBeUndefined();
		expect(claimedNode?.startedAt).toBe(2_600);

		// Archived workflow whose temporary pool was later dissolved still detects the pool via target != assignedMember.
		const archivedDissolved: GraphWorkflowHistoryRecord = {
			version: 3,
			id: "wf-pool-arch",
			name: "dissolved-pool",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: 10,
			finishedAt: 20,
			nodeSummary: [{ id: "audit", kind: "agent", state: "done", assignedMember: "exp1", activations: 1 }],
			topology: {
				entryNodes: ["audit"],
				outputNodes: ["audit"],
				nodes: { audit: { target: "ephemeral-audit", readOnly: true } },
				edges: [],
			},
		};
		const [archWf] = buildViewWorkflows({ live: [], history: [archivedDissolved] }, { members: poolTeam.members }, []);
		const archNode = archWf?.nodes.find((n) => n.id === "audit");
		expect(archNode?.pool).toBe("ephemeral-audit");
		expect(archNode?.label).toBe("Evan");
		expect(archNode?.executor).toBe("exp1");
	});

	it("normalizes 0-token join/quorum nodes and shared loopGroupStates edge progress across live and archived views", () => {
		const live = [
			makeLive("wf-join-loop", {
				nodes: {
					fix: { id: "fix", kind: "agent", state: "running", pipe: "summary", target: "w1", activations: 2, updatedAt: 2_000 },
					r1: { id: "r1", kind: "agent", state: "waiting", pipe: "summary", target: "r1", readOnly: true, activations: 1, updatedAt: 1_500 },
					r2: { id: "r2", kind: "agent", state: "waiting", pipe: "summary", target: "r1", readOnly: true, activations: 1, updatedAt: 1_500 },
					gate: { id: "gate", kind: "join", state: "waiting", pipe: "summary", join: 2, cancelRest: true, title: "Quorum", activations: 1, updatedAt: 1_600 },
				},
				nodeOrder: ["fix", "r1", "r2", "gate"],
				outputNodes: ["gate"],
				edges: [
					{ id: "e1", from: "fix", to: "r1", when: "always", back: false },
					{ id: "e2", from: "fix", to: "r2", when: "always", back: false },
					{ id: "e3", from: "r1", to: "gate", when: "pass", back: false },
					{ id: "e4", from: "r2", to: "gate", when: "pass", back: false },
					{ id: "e5", from: "gate", to: "fix", when: "fail", back: true, max: 2, failFast: true, loopGroup: "g1" },
				],
				edgeStates: {
					e1: { token: "none", runs: 1 },
					e2: { token: "none", runs: 1 },
					e3: { token: "none", runs: 0 },
					e4: { token: "none", runs: 0 },
					e5: { token: "fired", runs: 1 },
				},
				loopGroupStates: {
					g1: { runs: 1, extraMax: 1 },
				},
			}),
		];
		const [wf] = buildViewWorkflows({ live, history: [] }, TEAM, []);
		const joinNode = wf?.nodes.find((n) => n.id === "gate");
		expect(joinNode?.kind).toBe("join");
		expect(joinNode?.join).toBe(2);
		expect(joinNode?.cancelRest).toBe(true);
		expect(joinNode?.label).toBe("⋈ quorum 2 · fast");
		expect(wf?.definition?.nodes.gate).toEqual({ join: 2, cancelRest: true, title: "Quorum" });

		const backEdge = wf?.edges.find((e) => e.id === "e5");
		expect(backEdge?.runs).toBe(1);
		expect(backEdge?.max).toBe(3); // base 2 + extraMax 1 from loopGroupStates
	});
});
