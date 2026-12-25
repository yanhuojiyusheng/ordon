/**
 * Archived workflow topology (`archivedTopologyOf` + `appendWorkflowHistory` redaction): archived
 * workflows keep enough static graph shape for `/steward view` to draw them after the live ledger drops them.
 */

import { describe, expect, it } from "vitest";
import { archivedTopologyOf, type GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { appendWorkflowHistory, mutateWorkflowLedger, readWorkflowHistory } from "../../src/workflow/graph-store.ts";
import { freshProject } from "../helpers/fixture.ts";

function sampleWorkflow(): GraphWorkflowRecord {
	const now = 1_700_000_000_000;
	return {
		version: 3,
		id: "wf-topo",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["impl"],
		outputNodes: ["review"],
		status: "completed",
		nodes: {
			impl: { id: "impl", kind: "agent", state: "done", pipe: "summary", target: "w1", title: "Impl", activations: 2, updatedAt: now },
			test: {
				id: "test",
				kind: "run",
				state: "passed",
				pipe: "summary",
				run: ["curl -H 'Authorization: Bearer ghp_1234567890abcdef1234567890abcdef1234' https://x"],
				activations: 1,
				updatedAt: now,
			},
			review: { id: "review", kind: "agent", state: "passed", pipe: "summary", target: "r1", readOnly: true, activations: 1, updatedAt: now },
		},
		nodeOrder: ["impl", "test", "review"],
		edges: [
			{ id: "e1", from: "impl", to: "test", when: "always", back: false },
			{ id: "e2", from: "test", to: "review", when: "pass", back: false },
			{ id: "e3", from: "review", to: "impl", when: "fail", max: 3, back: true },
		],
		edgeStates: {
			e1: { token: "fired", runs: 2 },
			e2: { token: "fired", runs: 1 },
			e3: { token: "skipped", runs: 1 },
		},
		edgeSeq: 3,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
}

describe("archived workflow topology", () => {
	it("captures entry/output nodes, per-node descriptors, and edge counters", () => {
		const topo = archivedTopologyOf(sampleWorkflow());
		expect(topo.entryNodes).toEqual(["impl"]);
		expect(topo.outputNodes).toEqual(["review"]);
		expect(topo.nodes.impl).toEqual({ target: "w1", title: "Impl" });
		expect(topo.nodes.review).toEqual({ target: "r1", readOnly: true });
		expect(topo.edges).toEqual([
			{ from: "impl", to: "test", when: "always", back: false, token: "fired", runs: 2 },
			{ from: "test", to: "review", when: "pass", back: false, token: "fired", runs: 1 },
			{ from: "review", to: "impl", when: "fail", back: true, max: 3, token: "skipped", runs: 1 },
		]);
	});

	it("persists the topology through workflow-history.jsonl with M13 redaction", () => {
		const { paths } = freshProject("wf-topo-archive");
		const wf = sampleWorkflow();
		appendWorkflowHistory(paths, {
			version: 3,
			id: wf.id,
			owner: wf.owner,
			ownerDepartment: wf.ownerDepartment,
			round: 1,
			reworkCount: 0,
			contributors: [],
			status: "completed",
			nodeCount: 3,
			edgeCount: 3,
			createdAt: wf.createdAt,
			finishedAt: wf.createdAt + 1,
			nodeSummary: [],
			topology: archivedTopologyOf(wf),
		});
		const [record] = readWorkflowHistory(paths);
		expect(record?.topology?.edges).toHaveLength(3);
		const run = record?.topology?.nodes.test?.run?.[0] ?? "";
		expect(run).not.toContain("ghp_1234567890abcdef");
		expect(run).toContain("curl");
	});

	it("auto-compacts workflow-history.jsonl by entry count and byte cap while pinning IDs referenced by live workflows", () => {
		const { paths } = freshProject("wf-history-compact");
		const base = sampleWorkflow();

		// Pin `wf-1` via a live workflow's external edge so compaction preserves it beyond the recent window.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-live"] = {
				...base,
				id: "wf-live",
				status: "running",
				edges: [...base.edges, { id: "e-ext", from: "wf-1", to: "impl", when: "pass", back: false }],
			};
			markDirty();
		});

		for (let i = 1; i <= 8; i += 1) {
			appendWorkflowHistory(
				paths,
				{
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
					createdAt: base.createdAt + i,
					finishedAt: base.createdAt + i + 1,
					nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1, outputSummary: `done ${i}` }],
				},
				{ maxEntries: 3 },
			);
		}

		const kept = readWorkflowHistory(paths).map((r) => r.id);
		expect(kept).toEqual(["wf-1", "wf-6", "wf-7", "wf-8"]);

		// Byte cap trims oldest entries even when count is small, always keeping at least the newest record.
		appendWorkflowHistory(
			paths,
			{
				version: 3,
				id: "wf-big",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				status: "completed",
				nodeCount: 1,
				edgeCount: 0,
				createdAt: base.createdAt + 100,
				finishedAt: base.createdAt + 101,
				nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1, outputSummary: "x".repeat(400) }],
			},
			{ maxEntries: 100, maxBytes: 700 },
		);
		const afterByteCap = readWorkflowHistory(paths).map((r) => r.id);
		expect(afterByteCap).toEqual(["wf-big"]);
	});
});
