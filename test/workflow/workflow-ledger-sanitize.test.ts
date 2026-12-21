import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readDiskWorkflows } from "../../src/rack/member-tasks.ts";
import { readWorkflowLedger, WorkflowLedgerCorruptError } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

function workflowRecord(overrides: Record<string, unknown> = {}) {
	return {
		version: 3,
		id: "wf-sanitize",
		owner: "boss",
		ownerDepartment: "",
		round: 2,
		reworkCount: 1,
		contributors: [],
		entryNodes: ["step"],
		outputNodes: ["step"],
		status: "awaiting_settlement",
		nodes: {
			step: {
				id: "step",
				kind: "agent",
				state: "done",
				pipe: "summary",
				activations: 1,
				updatedAt: 1,
				target: "w1",
			},
		},
		nodeOrder: ["step"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: 1,
		roundStartedAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

const validRound = {
	round: 1,
	startedAt: 1,
	endedAt: 2,
	status: "awaiting_settlement",
	nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
};

it("workflow ledger filters invalid roundsHistory entries and keeps valid ones without crashing get_wf/finish_wf", async () => {
	const fixture = freshProject("wf-ledger-rounds-history-");
	const wf = workflowRecord({
		roundsHistory: [{}, { round: "bad" }, validRound],
	});
	writeFileSync(fixture.paths.workflows, JSON.stringify({ version: 3, workflows: { "wf-sanitize": wf } }), "utf8");

	const loaded = readWorkflowLedger(fixture.paths).workflows["wf-sanitize"];
	expect(loaded?.roundsHistory, "invalid round archives must be filtered out").toEqual([validRound]);

	const rt = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
	trackRuntime(rt);
	try {
		const text = rt.getWfText("boss", { wfId: "wf-sanitize" });
		expect(text, "get_wf must not throw on malformed roundsHistory").toContain("wf-sanitize");
		expect(text).toContain("Previous rounds: #1");
		const fin = await rt.finishWf("boss", { wfId: "wf-sanitize", outcome: "cancelled" });
		expect(fin.ok, `finish_wf must not throw on malformed roundsHistory: ${fin.message}`).toBe(true);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}

	// Invalid-only roundsHistory is dropped while the workflow itself stays usable.
	writeFileSync(
		fixture.paths.workflows,
		JSON.stringify({ version: 3, workflows: { "wf-sanitize": workflowRecord({ roundsHistory: [{}] }) } }),
		"utf8",
	);
	const loadedOnlyInvalid = readWorkflowLedger(fixture.paths).workflows["wf-sanitize"];
	expect(loadedOnlyInvalid?.roundsHistory).toBeUndefined();
});

it("workflow ledger validates node optional fields and member readDiskWorkflows reuses the same sanitizer", async () => {
	const fixture = freshProject("wf-ledger-node-fields-");
	const wf = workflowRecord({
		roundsHistory: [{}, validRound],
		nodes: {
			step: {
				id: "step",
				kind: "agent",
				state: "done",
				pipe: "summary",
				activations: 1,
				updatedAt: 1,
				target: "w1",
				outputSummary: "valid summary",
				outputPath: 789,
				taskId: 123,
				historyTaskIds: "not-an-array",
				blockReason: 456,
				files: "not-an-array",
				writeScope: [{ file: "src/a.ts", symbols: [1, "fn"] }, { dir: 5 }],
				gateResults: [{ command: "pnpm test", ok: true, durationMs: 12 }, { command: 5, ok: true }],
				contextMode: "invalid-mode",
				verdict: "bogus",
				run: [123, "echo ok"],
			},
		},
	});
	writeFileSync(fixture.paths.workflows, JSON.stringify({ version: 3, workflows: { "wf-sanitize": wf } }), "utf8");

	const loaded = readWorkflowLedger(fixture.paths).workflows["wf-sanitize"];
	const node = loaded?.nodes.step;
	expect(node?.outputSummary).toBe("valid summary");
	expect(node?.outputPath, "non-string outputPath must be dropped").toBeUndefined();
	expect(node?.taskId, "non-string taskId must be dropped").toBeUndefined();
	expect(node?.historyTaskIds, "non-array historyTaskIds must be dropped").toBeUndefined();
	expect(node?.blockReason, "non-string blockReason must be dropped").toBeUndefined();
	expect(node?.files).toBeUndefined();
	expect(node?.writeScope, "writeScope entries are normalized and invalid entries dropped").toEqual([
		{ file: "src/a.ts", symbols: ["fn"] },
	]);
	expect(node?.gateResults, "invalid gateResults entries are filtered").toEqual([
		{ command: "pnpm test", ok: true, durationMs: 12 },
	]);
	expect(node?.contextMode).toBeUndefined();
	expect(node?.verdict).toBeUndefined();
	expect(node?.run).toEqual(["echo ok"]);
	expect(loaded?.roundsHistory).toEqual([validRound]);

	// Member-side rack reader must produce the same sanitized record (no raw cast).
	const disk = readDiskWorkflows(fixture.paths.root);
	expect(disk["wf-sanitize"]?.nodes.step?.outputPath).toBeUndefined();
	expect(disk["wf-sanitize"]?.nodes.step?.taskId).toBeUndefined();
	expect(disk["wf-sanitize"]?.nodes.step?.gateResults).toEqual([{ command: "pnpm test", ok: true, durationMs: 12 }]);
	expect(disk["wf-sanitize"]?.roundsHistory).toEqual([validRound]);

	const rt = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
	trackRuntime(rt);
	try {
		const text = rt.getWfText("boss", { wfId: "wf-sanitize" });
		expect(text).toContain("wf-sanitize");
		expect(text).toContain("valid summary");
		const fin = await rt.finishWf("boss", { wfId: "wf-sanitize", outcome: "cancelled" });
		expect(fin.ok, fin.message).toBe(true);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});

it("workflow ledger still rejects structurally corrupt workflows with WorkflowLedgerCorruptError", () => {
	const fixture = freshProject("wf-ledger-still-corrupt-");
	const wf = workflowRecord({
		nodes: { step: { id: "step", kind: "bogus-kind", state: "done", pipe: "summary", activations: 1, updatedAt: 1 } },
	});
	writeFileSync(fixture.paths.workflows, JSON.stringify({ version: 3, workflows: { "wf-sanitize": wf } }), "utf8");
	expect(() => readWorkflowLedger(fixture.paths, { strict: true })).toThrow(WorkflowLedgerCorruptError);
});
