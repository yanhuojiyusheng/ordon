import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readDiskWorkflows } from "../../src/rack/member-tasks.ts";
import {
	clearWorkflowLedgerCache,
	mutateWorkflowLedger,
	readWorkflowLedger,
	readWorkflowLedgerStrict,
	WorkflowLedgerCorruptError,
} from "../../src/workflow/graph-store.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";
import { redactTaskText } from "../../src/workflow/task-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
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

	const rt = new OrdonRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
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

	const rt = new OrdonRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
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

it("stat-validated workflow ledger caches preserve null-prototype maps, isolate caller mutations, invalidate on external edits, and memoize M13 redaction safely", () => {
	const fixture = freshProject("wf-ledger-cache-");
	const ctorKey: string = "constructor";
	const protoKey: string = "prototype";
	const notes = Object.create(null) as Record<string, string[]>;
	notes[ctorKey] = ["keep constructor member note; token=ghp_1234567890abcdef1234567890abcdef1234"];
	const routes = Object.create(null) as Record<string, string>;
	routes[protoKey] = "worker-a";

	mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
		ledger.workflows["wf-cache"] = workflowRecord({
			id: "wf-cache",
			notes,
			poolRoutes: routes,
			roundsHistory: [validRound, { ...validRound, status: "bogus" }],
		}) as unknown as (typeof ledger.workflows)[string];
		markDirty();
	});

	// 1) Cache hit preserves null-prototype maps, M13 redaction, and exact disk-JSON property parity (no `undefined` own keys) across both Host and Rack readers.
	const firstRead = readWorkflowLedgerStrict(fixture.paths);
	const roundNodeFromWriteThrough = firstRead.workflows["wf-cache"]?.roundsHistory?.[0]?.nodeSummary?.[0];
	expect(roundNodeFromWriteThrough).toBeDefined();
	expect(roundNodeFromWriteThrough && "deliverableBrief" in roundNodeFromWriteThrough).toBe(false);
	clearWorkflowLedgerCache();
	const coldDiskRead = readWorkflowLedgerStrict(fixture.paths);
	expect(firstRead).toEqual(coldDiskRead);
	expect(Object.getPrototypeOf(firstRead.workflows)).toBeNull();
	expect(Object.getPrototypeOf(firstRead.workflows["wf-cache"]?.notes)).toBeNull();
	expect(Object.getPrototypeOf(firstRead.workflows["wf-cache"]?.poolRoutes)).toBeNull();
	expect(firstRead.workflows["wf-cache"]?.notes?.[ctorKey]?.[0]).toContain("[REDACTED]");
	expect(firstRead.workflows["wf-cache"]?.poolRoutes?.[protoKey]).toBe("worker-a");

	// Mutating the returned object in memory MUST NOT poison subsequent cached reads.
	firstRead.workflows["wf-cache"]!.name = "mutated-in-caller-memory";
	firstRead.workflows["wf-cache"]!.notes![ctorKey]![0] = "poisoned";
	const secondRead = readWorkflowLedgerStrict(fixture.paths);
	expect(secondRead.workflows["wf-cache"]?.name).not.toBe("mutated-in-caller-memory");
	expect(secondRead.workflows["wf-cache"]?.notes?.[ctorKey]?.[0]).not.toBe("poisoned");

	const rackFirst = readDiskWorkflows(fixture.paths.root);
	expect(Object.getPrototypeOf(rackFirst["wf-cache"]?.notes)).toBeNull();
	rackFirst["wf-cache"]!.name = "mutated-in-rack-caller";
	const rackSecond = readDiskWorkflows(fixture.paths.root);
	expect(rackSecond["wf-cache"]?.name).not.toBe("mutated-in-rack-caller");

	// 2) Truncating to 0 bytes externally must invalidate both caches immediately and fail closed.
	writeFileSync(fixture.paths.workflows, "", "utf8");
	expect(() => readWorkflowLedgerStrict(fixture.paths)).toThrow(WorkflowLedgerCorruptError);
	expect(readDiskWorkflows(fixture.paths.root)).toEqual({});

	// 3) Memoized M13 redaction returns identical output on misses and hits.
	const secretLine = "curl -H 'Authorization: Bearer sk-secret-9999999999' https://user:hunter2@api.example.com/v1";
	const taskBody = `${secretLine}\n- files: src/workflow/graph-store.ts\n- writeScope: src/workflow/token=root/a.ts`;
	const expectedCmd = redactCommandSecrets(secretLine);
	expect(expectedCmd).not.toContain("sk-secret");
	expect(expectedCmd).not.toContain("hunter2");
	expect(redactCommandSecrets(secretLine)).toBe(expectedCmd);
	expect(redactCommandSecrets(expectedCmd)).toBe(expectedCmd);

	const expectedBody = redactTaskText(taskBody);
	expect(expectedBody).not.toContain("hunter2");
	expect(expectedBody).toContain("- writeScope: src/workflow/token=root/a.ts");
	expect(redactTaskText(taskBody)).toBe(expectedBody);
	expect(redactTaskText(expectedBody)).toBe(expectedBody);
});
