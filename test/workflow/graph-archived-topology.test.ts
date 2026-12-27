/**
 * Archived workflow topology (`archivedTopologyOf` + `appendWorkflowHistory` redaction): archived
 * workflows keep enough static graph shape for `/steward view` to draw them after the live ledger drops them.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { archivedTopologyOf, type GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import {
	appendWorkflowHistory,
	lookupWorkflowHistoryById,
	MAX_WORKFLOW_HISTORY_ENTRIES,
	mutateWorkflowLedger,
	readWorkflowHistory,
	readWorkflowHistoryMap,
} from "../../src/workflow/graph-store.ts";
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

	it("serves O(1) cached workflow-history map lookups with incremental byte-offset appends and compaction rebuilds", () => {
		expect(MAX_WORKFLOW_HISTORY_ENTRIES).toBe(2_000);
		const { paths } = freshProject("wf-history-hash-cache");
		const base = sampleWorkflow();

		const makeRec = (id: string, seq: number) => ({
			version: 3 as const,
			id,
			owner: "m1",
			ownerDepartment: "eng",
			round: 1,
			reworkCount: 0,
			contributors: [],
			status: "completed" as const,
			nodeCount: 1,
			edgeCount: 0,
			createdAt: base.createdAt + seq,
			finishedAt: base.createdAt + seq + 1,
			nodeSummary: [{ id: "step", kind: "agent" as const, state: "done" as const, activations: 1, outputSummary: `done ${id}` }],
		});

		appendWorkflowHistory(paths, makeRec("wf-h1", 1));
		appendWorkflowHistory(paths, makeRec("wf-h2", 2));
		const map1 = readWorkflowHistoryMap(paths);
		expect(map1.size).toBe(2);
		expect(lookupWorkflowHistoryById(paths, "wf-h1")?.id).toBe("wf-h1");
		// Unchanged file returns the exact same cached Map reference (zero disk reads).
		expect(readWorkflowHistoryMap(paths)).toBe(map1);
		expect(readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-h1")).toContain("done wf-h1");

		// Incremental append picks up wf-h3 without losing wf-h1/wf-h2 and yields a fresh Map reference.
		appendWorkflowHistory(paths, makeRec("wf-h3", 3));
		const map2 = readWorkflowHistoryMap(paths);
		expect(map2).not.toBe(map1);
		expect([...map2.keys()]).toEqual(["wf-h1", "wf-h2", "wf-h3"]);
		expect(lookupWorkflowHistoryById(paths, "wf-h3")?.nodeSummary[0]?.outputSummary).toBe("done wf-h3");
		expect(readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-h3")).toContain("done wf-h3");

		// Compaction replaces the file atomically -> both Host and Rack caches rebuild and evict dropped old IDs.
		appendWorkflowHistory(paths, makeRec("wf-h4", 4), { maxEntries: 2 });
		const map3 = readWorkflowHistoryMap(paths);
		expect([...map3.keys()]).toEqual(["wf-h3", "wf-h4"]);
		expect(lookupWorkflowHistoryById(paths, "wf-h1")).toBeUndefined();
		expect(lookupWorkflowHistoryById(paths, "wf-h4")?.id).toBe("wf-h4");
		expect(readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-h4")).toContain("done wf-h4");
		expect(readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-h1")).not.toContain("done wf-h1");
	});

	it("redacts handoffContext, pendingHandoff.note, and attempts[].handoffNote on disk across workflows.json, roundsHistory, and workflow-history.jsonl (M13)", () => {
		const { paths } = freshProject("wf-handoff-redaction");
		const secret1 = "ghp_111122223333444455556666777788889999";
		const secret2 = "ghp_aaaabbbbccccddddeeeeffff000011112222";
		const secret3 = "ghp_999988887777666655554444333322221111";
		const secret4 = "ghp_fedcba9876543210fedcba9876543210abcd";
		const now = 1_700_000_000_000;

		const wf = sampleWorkflow();
		wf.id = "wf-handoff-m13";
		wf.status = "running";
		wf.nodes.impl = {
			...wf.nodes.impl!,
			handoffContext: `Continue with token ${secret1}`,
			pendingHandoff: {
				fromTaskId: "t-1",
				fromExecutor: "w1",
				toTarget: "w2",
				toBindingVersion: 2,
				requestedAt: now,
				note: `Pass Authorization: Bearer ${secret2}`,
			},
			attempts: [
				{
					attempt: 1,
					taskId: "t-1",
					bindingVersion: 1,
					boundTarget: "w1",
					executor: "w1",
					status: "handed_off",
					startedAt: now - 1000,
					finishedAt: now,
					handoffNote: `Previous attempt used ${secret3}`,
				},
			],
		};
		wf.roundsHistory = [
			{
				round: 1,
				startedAt: now - 3000,
				endedAt: now - 2000,
				status: "awaiting_settlement",
				nodeSummary: [
					{
						id: "impl",
						kind: "agent",
						state: "done",
						activations: 1,
						attempts: [
							{
								attempt: 1,
								taskId: "t-r1",
								bindingVersion: 1,
								boundTarget: "w1",
								status: "handed_off",
								startedAt: now - 3000,
								finishedAt: now - 2500,
								handoffNote: `Round 1 token ${secret4}`,
							},
						],
					},
				],
			},
		];

		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wf.id] = wf;
			markDirty();
		});
		const rawLiveDisk = readFileSync(paths.workflows, "utf8");
		for (const secret of [secret1, secret2, secret3, secret4]) {
			expect(rawLiveDisk).not.toContain(secret);
		}
		expect(rawLiveDisk).toContain("[REDACTED]");

		appendWorkflowHistory(paths, {
			version: 3,
			id: wf.id,
			owner: "boss",
			ownerDepartment: "",
			round: 2,
			reworkCount: 1,
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			contributors: ["w1", "w2"],
			createdAt: now - 5000,
			finishedAt: now,
			nodeSummary: [
				{
					id: "impl",
					kind: "agent",
					state: "done",
					activations: 2,
					attempts: wf.nodes.impl.attempts,
				},
			],
			roundsHistory: wf.roundsHistory,
		});
		const rawHistDisk = readFileSync(paths.workflowHistory, "utf8");
		for (const secret of [secret1, secret2, secret3, secret4]) {
			expect(rawHistDisk).not.toContain(secret);
		}
		expect(rawHistDisk).toContain("[REDACTED]");
	});
});
