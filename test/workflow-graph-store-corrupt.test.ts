/**
 * Corrupt `workflows.json` must fail closed, never look like "no workflows".
 *
 * `readLedgerUnlocked` used to swallow parse/validation errors and return an empty ledger, so the next dirty
 * `mutateWorkflowLedger` atomically overwrote the file and permanently destroyed every active workflow.
 * These cases stage broken ledgers by hand and assert a named refusal with the original bytes intact.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StewardPaths } from "../src/project/paths.ts";
import type { GraphWorkflowRecord } from "../src/workflow/graph-model.ts";
import {
	appendWorkflowHistory,
	createWorkflowViewReader,
	mutateWorkflowLedger,
	readWorkflowHistory,
	readWorkflowLedger,
	readWorkflowLedgerDegraded,
	readWorkflowLedgerStrict,
	workflowLedgerReadFault,
	WorkflowLedgerCorruptError,
} from "../src/workflow/graph-store.ts";
import { StewardRuntime } from "../src/workflow/runtime.ts";
import { hireMembers, saveTeam } from "../src/team/team.ts";
import { freshProject, trackRuntime } from "./helpers/fixture.ts";
import { sha256 } from "./workflow/_ledger-fixture.ts";

function workflowRecord(id: string): GraphWorkflowRecord {
	const now = 1_700_000_000_000;
	return {
		version: 3,
		id,
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: [],
		outputNodes: [],
		status: "running",
		nodes: {},
		nodeOrder: [],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
}

function expectDegradedCorruptRead(paths: StewardPaths, pattern: RegExp, label: string): void {
	const before = sha256(paths.workflows);
	const warnings: string[] = [];
	expect(readWorkflowLedger(paths, { onFault: (message) => warnings.push(message) }), label).toEqual({
		version: 3,
		workflows: {},
	});
	expect(warnings, label).toHaveLength(1);
	expect(warnings[0], label).toMatch(pattern);
	expect(workflowLedgerReadFault(paths), label).toBeInstanceOf(WorkflowLedgerCorruptError);
	expect(() => readWorkflowLedger(paths, { strict: true }), label).toThrow(WorkflowLedgerCorruptError);
	expect(() => readWorkflowLedger(paths, { strict: true }), label).toThrow(pattern);
	expect(() => mutateWorkflowLedger(paths, (_ledger, markDirty) => markDirty()), label).toThrow(
		WorkflowLedgerCorruptError,
	);
	expect(sha256(paths.workflows), label).toBe(before);
}

it("returns an empty ledger only when workflows.json is absent, and a dirty mutation then persists", () => {
	const { paths } = freshProject("wf-missing");
	expect(readWorkflowLedger(paths)).toEqual({ version: 3, workflows: {} });

	const result = mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-new"] = workflowRecord("wf-new");
		markDirty();
		return "written";
	});
	expect(result).toBe("written");
	expect(readWorkflowLedger(paths).workflows["wf-new"]?.owner).toBe("boss");
});

it("degrades broken JSON on reads, refuses dirty mutations, and leaves the corrupt bytes untouched", () => {
	const { paths } = freshProject("wf-broken-json");
	const corrupt = '{"version":3,"workflows":{"wf-1":{"version":3,"id":"wf-1"';
	writeFileSync(paths.workflows, corrupt);
	const before = sha256(paths.workflows);

	expectDegradedCorruptRead(paths, /JSON parse failed/, "broken JSON");

	let called = false;
	expect(() =>
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			called = true;
			ledger.workflows["wf-2"] = workflowRecord("wf-2");
			markDirty();
		}),
	).toThrow(WorkflowLedgerCorruptError);
	expect(called, "the mutation callback must not run against a corrupt ledger").toBe(false);
	expect(sha256(paths.workflows), "a refused mutation keeps the original bytes for manual repair").toBe(before);
	expect(readFileSync(paths.workflows, "utf8")).toBe(corrupt);
});

it("treats a 0-byte or whitespace-only existing file as corruption instead of an empty first-run ledger", () => {
	for (const [tag, bytes] of [
		["empty", ""],
		["blank", "  \n\t"],
	] as const) {
		const { paths } = freshProject(`wf-${tag}`);
		writeFileSync(paths.workflows, bytes);
		expectDegradedCorruptRead(paths, /0 bytes/, tag);
		expect(readFileSync(paths.workflows, "utf8")).toBe(bytes);
	}
});

it("rejects invalid top-level structures without rewriting the file", () => {
	const cases: Array<[string, string, RegExp]> = [
		["array", "[]", /must be an object/],
		["empty-object", "{}", /version must be 3/],
		["wrong-version", JSON.stringify({ version: 4, workflows: {} }), /version must be 3/],
		["workflows-array", JSON.stringify({ version: 3, workflows: [] }), /workflows must be an object/],
		["workflows-missing", JSON.stringify({ version: 3 }), /workflows must be an object/],
	];
	for (const [tag, raw, pattern] of cases) {
		const { paths } = freshProject(`wf-top-${tag}`);
		writeFileSync(paths.workflows, raw);
		expectDegradedCorruptRead(paths, pattern, tag);
	}
});

it("rejects malformed workflow records, nodes, and edges without dropping them silently", () => {
	const cases: Array<[string, unknown, RegExp]> = [
		["non-object workflow", 42, /workflow "wf-1" is not an object/],
		[
			"missing owner",
			{ version: 3, id: "wf-1", owner: "", nodes: {}, edges: [] },
			/workflow "wf-1" is missing owner/,
		],
		[
			"id mismatch",
			{ version: 3, id: "wf-other", owner: "boss", nodes: {}, edges: [] },
			/does not match its key/,
		],
		[
			"invalid node kind",
			{ version: 3, id: "wf-1", owner: "boss", nodes: { n1: { id: "n1", kind: "bogus" } }, edges: [] },
			/invalid kind: bogus/,
		],
		[
			"node id mismatch",
			{ version: 3, id: "wf-1", owner: "boss", nodes: { n1: { id: "other", kind: "agent" } }, edges: [] },
			/node "n1" has a missing or mismatched id/,
		],
		[
			"edge missing fields",
			{ version: 3, id: "wf-1", owner: "boss", nodes: {}, edges: [{ id: "e1" }] },
			/missing id\/from\/to\/when/,
		],
		[
			"edge targets unknown node",
			{
				version: 3,
				id: "wf-1",
				owner: "boss",
				nodes: {},
				edges: [{ id: "e1", from: "n1", to: "ghost", when: "always" }],
			},
			/edge "e1" targets unknown node "ghost"/,
		],
	];
	for (const [tag, record, pattern] of cases) {
		const { paths } = freshProject(`wf-bad-${tag.replace(/\W+/g, "-")}`);
		const bytes = JSON.stringify({ version: 3, workflows: { "wf-1": record } });
		writeFileSync(paths.workflows, bytes);
		expectDegradedCorruptRead(paths, pattern, tag);
		expect(readFileSync(paths.workflows, "utf8"), tag).toBe(bytes);
	}
});

it("keeps dropping legacy version-1 and version-2 ledgers and records on load", () => {
	const legacyLedger = freshProject("wf-legacy-ledger");
	writeFileSync(
		legacyLedger.paths.workflows,
		JSON.stringify({
			version: 2,
			workflows: { "wf-old": { version: 2, id: "wf-old", owner: "boss", nodes: {}, edges: [] } },
		}),
	);
	expect(readWorkflowLedger(legacyLedger.paths)).toEqual({ version: 3, workflows: {} });

	const legacyRecord = freshProject("wf-legacy-record");
	writeFileSync(
		legacyRecord.paths.workflows,
		JSON.stringify({
			version: 3,
			workflows: {
				"wf-old": { version: 2, id: "wf-old", owner: "boss", nodes: {}, edges: [] },
				"wf-1": workflowRecord("wf-1"),
			},
		}),
	);
	expect(Object.keys(readWorkflowLedger(legacyRecord.paths).workflows)).toEqual(["wf-1"]);
});

it("round-trips a valid v3 ledger and persists dirty mutations", () => {
	const { paths } = freshProject("wf-valid");
	writeFileSync(
		paths.workflows,
		JSON.stringify({ version: 3, workflows: { "wf-1": workflowRecord("wf-1") } }),
	);
	expect(readWorkflowLedger(paths).workflows["wf-1"]).toMatchObject({ id: "wf-1", owner: "boss", status: "running" });

	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-2"] = workflowRecord("wf-2");
		markDirty();
	});
	expect(Object.keys(readWorkflowLedger(paths).workflows).sort()).toEqual(["wf-1", "wf-2"]);
});


it("reports a corrupt ledger once per distinct file state and clears the fault after repair", () => {
	const { paths } = freshProject("wf-warn-dedupe");
	const warnings: string[] = [];
	writeFileSync(paths.workflows, "{broken");
	for (let i = 0; i < 2; i++) {
		expect(readWorkflowLedger(paths, { onFault: (message) => warnings.push(message) })).toEqual({
			version: 3,
			workflows: {},
		});
	}
	expect(warnings).toHaveLength(1);
	expect(warnings[0]).toMatch(/JSON parse failed/);

	// A different corrupt payload (new size/mtime) is a new incident and warns again.
	writeFileSync(paths.workflows, '{"version":3,"workflows":');
	expect(readWorkflowLedger(paths, { onFault: (message) => warnings.push(message) })).toEqual({
		version: 3,
		workflows: {},
	});
	expect(warnings).toHaveLength(2);

	writeFileSync(paths.workflows, JSON.stringify({ version: 3, workflows: { "wf-1": workflowRecord("wf-1") } }));
	expect(readWorkflowLedger(paths).workflows["wf-1"]?.id).toBe("wf-1");
	expect(workflowLedgerReadFault(paths)).toBeUndefined();
});

it("warns through console.warn by default when a corrupt ledger is read without an onFault sink", () => {
	const { paths } = freshProject("wf-warn-default");
	writeFileSync(paths.workflows, "{broken");
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(readWorkflowLedger(paths)).toEqual({ version: 3, workflows: {} });
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toMatch(/\[pi-steward\] Workflow ledger is corrupt/);
	} finally {
		warn.mockRestore();
	}
});

it("runtime.start() degrades on a corrupt workflows.json without throwing or overwriting the file", () => {
	const { dir, paths } = freshProject("wf-runtime-start");
	writeFileSync(paths.workflows, '{"version":3,"workflows":');
	const before = sha256(paths.workflows);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		expect(() => rt.start()).not.toThrow();
		expect(workflowLedgerReadFault(paths)).toBeInstanceOf(WorkflowLedgerCorruptError);
		expect(warn).toHaveBeenCalled();
	} finally {
		warn.mockRestore();
	}
	expect(sha256(paths.workflows), "startup must not overwrite the corrupt ledger").toBe(before);
});

it("a member deliver event on a workflow task degrades instead of throwing on a corrupt workflows.json", async () => {
	const { dir, paths, team } = freshProject("wf-deliver-corrupt");
	execFileSync("git", ["init", "-b", "master"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	execFileSync("git", ["add", "app.ts"], { cwd: dir });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const gates = new Map<string, () => void>();
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done"; text: string }>((resolve) => {
			gates.set(member, () => resolve({ status: "done", text: "ok" }));
		});

	const created = await rt.createWf("boss", {
		nodes: { step: { target: "w1", goal: "Do the work" } },
		edges: [],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline && !readWorkflowLedger(paths).workflows[wfId]?.nodes.step?.taskId) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	const taskId = readWorkflowLedger(paths).workflows[wfId]?.nodes.step?.taskId;
	expect(taskId, "workflow dispatch must assign a task").toBeTruthy();
	const stepTaskId = taskId!;
	const gateDeadline = Date.now() + 8_000;
	while (Date.now() < gateDeadline && !gates.has("w1")) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	expect(gates.has("w1"), "workflow dispatch must reach the member run").toBe(true);

	const corrupt = '{"version":3,"workflows":';
	writeFileSync(paths.workflows, corrupt);
	const before = sha256(paths.workflows);
	const sender = rt.reload().members.w1!;
	const nextVer = (rt.assignedTasks.get(stepTaskId)?.deliverableVersion ?? 0) + 1;
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const deliveredHook = vi.spyOn(rt, "onWorkflowTaskDelivered");
	let out: { ok: boolean; text?: string };
	let hookCalls = 0;
	let warnCalls = 0;
	try {
		out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId: stepTaskId,
			expectedVersion: nextVer,
			fields: { summary: "Finished the work" },
		});
		hookCalls = deliveredHook.mock.calls.length;
		warnCalls = warn.mock.calls.length;
	} finally {
		deliveredHook.mockRestore();
		warn.mockRestore();
	}
	const done = gates.get("w1");
	if (done) {
		gates.delete("w1");
		done();
	}
	expect(out.ok, out.text).toBe(true);
	expect(hookCalls, "the delivery must reach the workflow hook").toBe(1);
	expect(warnCalls, "deliver must still warn about the corrupt ledger").toBe(1);
	expect(sha256(paths.workflows), "deliver must not overwrite the corrupt ledger").toBe(before);
	expect(readFileSync(paths.workflows, "utf8")).toBe(corrupt);
});

it("skips malformed workflow-history records instead of accepting partial JSON rows", () => {
	const { paths } = freshProject("wf-history-corrupt");
	const base = (id: string): Record<string, unknown> => ({
		version: 3,
		id,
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
		nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
	});
	const without = (id: string, key: string): Record<string, unknown> => {
		const rec = base(id);
		delete rec[key];
		return rec;
	};
	const lines = [
		JSON.stringify(base("wf-valid-1")),
		JSON.stringify({ version: 3, id: "wf-missing-node-summary", status: "completed" }),
		JSON.stringify({ ...base("wf-node-summary-not-array"), nodeSummary: { id: "step" } }),
		JSON.stringify({ ...base("wf-invalid-node-summary"), nodeSummary: [{ id: "step", kind: "bogus", state: "done", activations: 1 }] }),
		JSON.stringify(without("wf-missing-status", "status")),
		JSON.stringify({ ...base("wf-invalid-status"), status: "running" }),
		JSON.stringify(without("wf-missing-owner", "owner")),
		JSON.stringify({ ...base("wf-owner-wrong-type"), owner: 42 }),
		JSON.stringify(without("wf-missing-timestamps", "finishedAt")),
		JSON.stringify({ ...base("wf-invalid-topology"), topology: { entryNodes: [], edges: [] } }),
		"{broken json",
		JSON.stringify({ ...base("wf-valid-2"), reason: "legacy record without topology" }),
	];
	writeFileSync(paths.workflowHistory, `${lines.join("\n")}\n`);

	const records = readWorkflowHistory(paths);
	expect(records.map((r) => r.id)).toEqual(["wf-valid-1", "wf-valid-2"]);
	expect(records[0]?.nodeSummary[0]).toMatchObject({ id: "step", kind: "agent", state: "done", activations: 1 });
	expect(records[1]?.reason).toBe("legacy record without topology");
	expect(records[1]?.topology).toBeUndefined();
});

it("redacts edge.ref credentials on durable ledger writes while keeping ordinary refs and other edge fields intact", () => {
	const { paths } = freshProject("wf-edge-ref-redact");
	const record = workflowRecord("wf-edge-ref");
	const node = (id: string): GraphWorkflowRecord["nodes"][string] => ({
		id,
		kind: "run",
		state: "waiting",
		pipe: "summary",
		activations: 0,
		updatedAt: record.createdAt,
	});
	record.nodes = { n1: node("n1"), n2: node("n2") };
	record.nodeOrder = ["n1", "n2"];
	record.edges = [
		{
			id: "e1",
			from: "n1",
			to: "n2",
			when: "always",
			pipe: "full",
			max: 2,
			ref: "API_KEY=graph_ref_secret_9f8e7d",
			back: false,
		},
		{ id: "e2", from: "n1", to: "n2", when: "pass", ref: "ordinary-ref/value", back: false },
	];

	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-edge-ref"] = record;
		markDirty();
	});

	const raw = readFileSync(paths.workflows, "utf8");
	expect(raw).not.toContain("graph_ref_secret_9f8e7d");
	expect(raw).toContain("[REDACTED]");
	const persisted = (JSON.parse(raw) as { workflows: Record<string, GraphWorkflowRecord> }).workflows["wf-edge-ref"];
	expect(persisted?.edges[0]).toEqual({
		id: "e1",
		from: "n1",
		to: "n2",
		when: "always",
		pipe: "full",
		max: 2,
		ref: "API_KEY=[REDACTED]",
		back: false,
	});
	expect(persisted?.edges[1]).toEqual({
		id: "e2",
		from: "n1",
		to: "n2",
		when: "pass",
		ref: "ordinary-ref/value",
		back: false,
	});
});

it("uses null-prototype workflow maps that still serialize to JSON", () => {
	const { paths } = freshProject("wf-null-proto-maps");
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-1"] = workflowRecord("wf-1");
		markDirty();
	});
	const ledger = readWorkflowLedger(paths);
	expect(Object.getPrototypeOf(ledger.workflows)).toBeNull();
	const wf = ledger.workflows["wf-1"]!;
	expect(Object.getPrototypeOf(wf.nodes)).toBeNull();
	expect(Object.getPrototypeOf(wf.edgeStates)).toBeNull();
	expect(JSON.parse(JSON.stringify(ledger))).toMatchObject({ version: 3, workflows: { "wf-1": { id: "wf-1" } } });
});

it("rejects prototype-dangerous workflow/node/edge keys in workflows.json without polluting prototypes", () => {
	const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort();
	const cases: Array<[string, () => string]> = [
		[
			"workflow key __proto__",
			() => {
				const workflows = Object.create(null) as Record<string, unknown>;
				workflows["__proto__"] = workflowRecord("__proto__");
				return JSON.stringify({ version: 3, workflows });
			},
		],
		[
			"node key __proto__",
			() => {
				const record = workflowRecord("wf-1");
				Object.defineProperty(record.nodes, "__proto__", {
					value: { id: "__proto__", kind: "agent" },
					enumerable: true,
					configurable: true,
					writable: true,
				});
				return JSON.stringify({ version: 3, workflows: { "wf-1": record } });
			},
		],
		[
			"edge id constructor",
			() => {
				const record = workflowRecord("wf-1");
				record.nodes.n1 = { id: "n1", kind: "agent" } as GraphWorkflowRecord["nodes"][string];
				record.edges = [{ id: "constructor", from: "n1", to: "n1", when: "always", back: false }];
				return JSON.stringify({ version: 3, workflows: { "wf-1": record } });
			},
		],
		[
			"edgeStates key __proto__",
			() => {
				const record = workflowRecord("wf-1");
				Object.defineProperty(record.edgeStates, "__proto__", {
					value: { token: "none", runs: 0 },
					enumerable: true,
					configurable: true,
					writable: true,
				});
				return JSON.stringify({ version: 3, workflows: { "wf-1": record } });
			},
		],
	];

	for (const [tag, makeBytes] of cases) {
		const { paths } = freshProject(`wf-unsafe-${tag.replace(/\W+/g, "-")}`);
		writeFileSync(paths.workflows, makeBytes());
		expectDegradedCorruptRead(paths, /reserved JavaScript prototype property name/, tag);
	}
	expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(protoBefore);
});

it("rejects archived topology containing prototype-dangerous node keys", () => {
	const { paths } = freshProject("wf-history-proto-node");
	const nodes = {} as Record<string, unknown>;
	Object.defineProperty(nodes, "__proto__", {
		value: {},
		enumerable: true,
		configurable: true,
		writable: true,
	});
	const entry = {
		version: 3,
		id: "wf-h",
		owner: "boss",
		ownerDepartment: "",
		status: "completed",
		round: 1,
		reworkCount: 0,
		nodeCount: 1,
		edgeCount: 0,
		createdAt: 1,
		finishedAt: 2,
		contributors: [],
		nodeSummary: [],
		topology: { entryNodes: ["__proto__"], outputNodes: [], nodes, edges: [] },
	};
	writeFileSync(paths.workflowHistory, `${JSON.stringify(entry)}\n`);
	expect(readWorkflowHistory(paths)).toEqual([]);
});

it("readWorkflowLedgerStrict throws on corruption while readWorkflowLedgerDegraded returns an explicit { ok, ledger, fault } union and protects history compaction", () => {
	const { paths } = freshProject("wf-strict-vs-degraded");

	// Missing file -> both strict and degraded return clean empty ledger with ok: true.
	expect(readWorkflowLedgerStrict(paths)).toEqual({ version: 3, workflows: {} });
	const cleanMissing = readWorkflowLedgerDegraded(paths);
	expect(cleanMissing.ok).toBe(true);
	expect(cleanMissing.fault).toBeUndefined();
	expect(cleanMissing.ledger).toEqual({ version: 3, workflows: {} });

	// Corrupt file -> strict throws, degraded returns `{ ok: false, ledger, fault }`, view reader exposes `fault`,
	// and history compaction does not prune existing records while live references cannot be verified.
	writeFileSync(paths.workflows, "{ broken", "utf8");
	expect(() => readWorkflowLedgerStrict(paths)).toThrow(WorkflowLedgerCorruptError);
	const warnings: string[] = [];
	const degraded = readWorkflowLedgerDegraded(paths, { onFault: (msg) => warnings.push(msg) });
	expect(degraded.ok).toBe(false);
	if (!degraded.ok) {
		expect(degraded.fault).toBeInstanceOf(WorkflowLedgerCorruptError);
	}
	expect(degraded.ledger).toEqual({ version: 3, workflows: {} });
	expect(warnings).toHaveLength(1);

	const viewReader = createWorkflowViewReader(paths);
	const view = viewReader();
	expect(view.live).toEqual([]);
	expect(view.fault).toBeInstanceOf(WorkflowLedgerCorruptError);

	const mkHist = (id: string, seq: number) => ({
		version: 3 as const,
		id,
		owner: "boss",
		ownerDepartment: "",
		status: "completed" as const,
		round: 1,
		reworkCount: 0,
		nodeCount: 1,
		edgeCount: 0,
		createdAt: 100 + seq,
		finishedAt: 200 + seq,
		contributors: [],
		nodeSummary: [],
	});
	appendWorkflowHistory(paths, mkHist("wf-old-1", 1), { maxEntries: 1 });
	appendWorkflowHistory(paths, mkHist("wf-old-2", 2), { maxEntries: 1 });
	// Because workflows.json is corrupt, compaction was skipped rather than dropping wf-old-1!
	expect(readWorkflowHistory(paths).map((r) => r.id)).toEqual(["wf-old-1", "wf-old-2"]);
});
