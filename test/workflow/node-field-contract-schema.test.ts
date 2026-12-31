import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	cloneArchivedWorkflowDefinitionNodes,
	cloneLiveWorkflowDefinitionNodes,
	mergePartialWorkflowNodes,
} from "../../src/workflow/graph/context.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../src/workflow/graph-types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { serializeArchivedWorkflowDefinition, serializeLiveWorkflowDefinition } from "../../src/workflow/wf-snapshot.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

const schemaA = {
	type: "object",
	additionalProperties: false,
	required: ["ok"],
	properties: { ok: { type: "boolean" } },
} as const;
const schemaB = {
	type: "object",
	additionalProperties: false,
	required: ["note"],
	properties: { note: { type: "string" } },
} as const;
const schemaC = {
	type: "object",
	additionalProperties: false,
	required: ["count"],
	properties: { count: { type: "integer" } },
} as const;

function makeLiveRecord(): GraphWorkflowRecord {
	const now = Date.now();
	return {
		version: 3,
		id: "wf-schema-live",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["work"],
		outputNodes: ["work"],
		status: "blocked",
		nodes: {
			work: {
				id: "work",
				kind: "agent",
				state: "blocked",
				pipe: "summary",
				target: "w1",
				goal: "Do work",
				outputSchema: schemaA,
				activations: 1,
				updatedAt: now,
			},
		},
		nodeOrder: ["work"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 1,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
}

function makeArchivedRecord(): GraphWorkflowHistoryRecord {
	const now = Date.now();
	return {
		version: 3,
		id: "wf-schema-archived",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now,
		finishedAt: now,
		nodeSummary: [],
		topology: {
			entryNodes: ["work"],
			outputNodes: ["work"],
			nodes: { work: { target: "w1", goal: "Do work", outputSchema: schemaA } },
			edges: [],
		},
	};
}

function makeRuntime(tag: string): { dir: string; paths: ReturnType<typeof ordonPaths>; rt: OrdonRuntime } {
	const dir = freshTemplateRepo(tag, {
		branch: "master",
		files: { "a.ts": "export const a = 1;\n" },
		userName: "Test",
		userEmail: "test@example.com",
	});
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Lin", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (_member, _prompt, _timeoutMs, signal) =>
		await new Promise((resolve) => {
			const abort = () => resolve({ status: "failed" as const, text: "", error: "aborted" });
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
		});
	return { dir, paths, rt };
}

describe("workflow node field contract (outputSchema + gate)", () => {
	it("preserves and clones outputSchema through live/archived serialization, cloning, and partial merges", () => {
		const live = makeLiveRecord();
		const liveDef = serializeLiveWorkflowDefinition(live);
		expect(liveDef.definition.nodes.work?.outputSchema).toEqual(schemaA);
		expect(liveDef.definition.nodes.work?.outputSchema).not.toBe(schemaA);

		const clonedLive = cloneLiveWorkflowDefinitionNodes(live);
		expect(clonedLive.nodes.work?.outputSchema).toEqual(schemaA);
		expect(clonedLive.nodes.work?.outputSchema).not.toBe(schemaA);

		const archived = makeArchivedRecord();
		const archivedDef = serializeArchivedWorkflowDefinition(archived);
		expect(archivedDef.definition.nodes.work?.outputSchema).toEqual(schemaA);
		expect(archivedDef.definition.nodes.work?.outputSchema).not.toBe(schemaA);
		const clonedArchived = cloneArchivedWorkflowDefinitionNodes(archived);
		expect(clonedArchived.ok).toBe(true);
		if (clonedArchived.ok) {
			expect(clonedArchived.nodes.work?.outputSchema).toEqual(schemaA);
			expect(clonedArchived.nodes.work?.outputSchema).not.toBe(schemaA);
		}

		const base = { work: { target: "w1", goal: "Do work", outputSchema: schemaA } };
		const inherited = mergePartialWorkflowNodes(base, { work: { context: "Keep it concise" } });
		expect(inherited.work?.outputSchema).toEqual(schemaA);
		expect(inherited.work?.outputSchema).not.toBe(schemaA);

		const overridden = mergePartialWorkflowNodes(base, {
			work: { outputSchema: schemaB, gate: ["npm test"] },
		});
		expect(overridden.work?.outputSchema).toEqual(schemaB);
		expect(overridden.work?.outputSchema).not.toBe(schemaB);
		expect(overridden.work?.gate).toEqual(["npm test"]);

		const added = mergePartialWorkflowNodes(
			{},
			{
				check: { run: ["npm test"], gate: ["echo bad"], outputSchema: schemaC },
			},
		);
		expect(added.check?.gate).toEqual(["echo bad"]);
		expect(added.check?.outputSchema).toEqual(schemaC);
	});

	it("preserves outputSchema in update_wf graph edits, supports top-level clone override, rejects update_wf gate, and expands partial-rework gate", async () => {
		const { paths, rt } = makeRuntime("node-field-contract");
		const created = await rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Do work", writeScope: ["a.ts"], outputSchema: schemaA },
				review: { target: "r1", goal: "Review work", readOnly: true },
			},
			edges: ["work -> review"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		expect(readWorkflowLedger(paths).workflows[wfId]!.nodes.work!.outputSchema).toEqual(schemaA);

		const definition = JSON.parse(rt.getWfText("boss", { wfId, format: "definition" })) as {
			definition: { nodes: Record<string, { outputSchema?: unknown }> };
		};
		expect(definition.definition.nodes.work?.outputSchema).toEqual(schemaA);

		const updated = await rt.updateWf("boss", { wfId, nodes: { review: { outputSchema: schemaB } } });
		expect(updated.ok, updated.message).toBe(true);
		const afterUpdate = readWorkflowLedger(paths).workflows[wfId]!;
		expect(afterUpdate.nodes.work!.outputSchema).toEqual(schemaA);
		expect(afterUpdate.nodes.review!.outputSchema).toEqual(schemaB);

		const gateRejected = await rt.updateWf(
			"boss",
			{ wfId, nodes: { review: { gate: ["echo ok"] } } } as unknown as Parameters<OrdonRuntime["updateWf"]>[1],
		);
		expect(gateRejected.ok).toBe(false);
		expect(gateRejected.message).toMatch(/gate/i);

		const cloned = await rt.createWf("boss", { fromWfId: wfId, outputSchema: schemaC });
		expect(cloned.ok, cloned.message).toBe(true);
		const clonedWf = readWorkflowLedger(paths).workflows[cloned.wfId!]!;
		expect(clonedWf.nodes.work!.outputSchema).toEqual(schemaC);
		expect(clonedWf.nodes.review!.outputSchema).toEqual(schemaB);

		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId]!.status = "blocked";
			markDirty();
		});
		const preview = await rt.createWf("boss", {
			wfId,
			nodes: { review: { gate: ["echo ok"], outputSchema: schemaB } },
			preview: true,
		});
		expect(preview.ok, preview.message).toBe(true);
		expect(preview.message).toContain("review_gate");
	});

	it("rejects partial-rework gate replacement on an already-expanded gate without touching other nodes, while allowing direct run-node updates", async () => {
		const { paths, rt } = makeRuntime("node-field-contract-gate-rework");
		const created = await rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Do work", writeScope: ["a.ts"] },
				review: { target: "r1", goal: "Review work", readOnly: true, gate: ["echo old"] },
			},
			edges: ["work -> review"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const initial = readWorkflowLedger(paths).workflows[wfId]!;
		expect(initial.nodes.review_gate?.run).toEqual(["echo old"]);
		expect(initial.nodes.review_gate2).toBeUndefined();
		expect("gate" in (initial.nodes.review ?? {})).toBe(false);

		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId]!.status = "blocked";
			markDirty();
		});

		const replaced = await rt.createWf("boss", {
			wfId,
			nodes: {
				work: { title: "Should not be applied" },
				review: { gate: ["echo new"] },
			},
		});
		expect(replaced.ok).toBe(false);
		expect(replaced.message).toContain("already-expanded gate node");
		expect(replaced.message).toContain("review_gate");
		expect(replaced.message).toMatch(/update the existing \{ run \} node directly/i);

		const afterRejected = readWorkflowLedger(paths).workflows[wfId]!;
		expect(afterRejected.nodes.review_gate?.run).toEqual(["echo old"]);
		expect(afterRejected.nodes.review_gate2).toBeUndefined();
		expect(afterRejected.nodes.work?.title).toBeUndefined();

		const direct = await rt.createWf("boss", {
			wfId,
			nodes: { review_gate: { run: ["echo new"] } },
			preview: true,
		});
		expect(direct.ok, direct.message).toBe(true);
		expect(direct.message).toContain("review_gate");
		const directMerged = mergePartialWorkflowNodes(cloneLiveWorkflowDefinitionNodes(initial).nodes, {
			review_gate: { run: ["echo new"] },
		});
		expect(directMerged.review_gate?.run).toEqual(["echo new"]);
	});
});
