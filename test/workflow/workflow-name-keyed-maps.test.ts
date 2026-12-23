import { expect, it } from "vitest";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

/**
 * Member and pool names are validated by the same ASCII-name regex as other ids, so legal names may collide with
 * inherited `Object.prototype` properties (`constructor`, `prototype`, `toString`, …). Workflow `notes` (keyed by
 * member name) and `poolRoutes` (keyed by pool name / `"<pool>:<nodeId>"`) must keep those legal names: the maps are
 * null-prototype records, so rejecting or filtering the key silently drops a real member's note or rework affinity.
 */
function lookup<T>(table: Record<string, T> | undefined, key: string): T | undefined {
	return table ? (table as Record<string, T | undefined>)[key] : undefined;
}

function workflowRecord(overrides: Record<string, unknown> = {}) {
	const now = 1_700_000_000_000;
	return {
		version: 3,
		id: "wf-name-keyed",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["step"],
		outputNodes: ["step"],
		status: "running",
		nodes: {
			step: {
				id: "step",
				kind: "agent",
				state: "running",
				pipe: "summary",
				activations: 1,
				updatedAt: now,
				target: "constructor",
			},
		},
		nodeOrder: ["step"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
		...overrides,
	};
}

it("workflow ledger preserves notes and poolRoutes keyed by legal prototype-property member/pool names", () => {
	const { paths } = freshProject("wf-name-keyed-roundtrip");
	const wfId = "wf-name-keyed";
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = workflowRecord({
			notes: {
				constructor: ["Keep the constructor path stable"],
				prototype: ["Check prototype handling"],
			},
			poolRoutes: {
				constructor: "constructor",
				"constructor:step": "constructor",
				prototype: "prototype",
			},
		}) as never;
		markDirty();
	});
	const loaded = readWorkflowLedger(paths).workflows[wfId];
	expect(lookup(loaded?.notes, "constructor")).toEqual(["Keep the constructor path stable"]);
	expect(lookup(loaded?.notes, "prototype")).toEqual(["Check prototype handling"]);
	expect(lookup(loaded?.poolRoutes, "constructor")).toBe("constructor");
	expect(lookup(loaded?.poolRoutes, "constructor:step")).toBe("constructor");
	expect(lookup(loaded?.poolRoutes, "prototype")).toBe("prototype");
	expect(Object.getPrototypeOf(loaded?.notes), "notes stays a null-prototype name-keyed map").toBeNull();
	expect(Object.getPrototypeOf(loaded?.poolRoutes), "poolRoutes stays a null-prototype name-keyed map").toBeNull();
});

it("runtime workflow-scoped note for a legal member named 'constructor' survives persistence and shows in get_wf", async () => {
	const { dir, paths } = freshProject("wf-name-keyed-note");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	const hired = await runtime.hire([{ name: "constructor", codename: "Ct", role: "worker" }]);
	expect(hired.ok && hired.status === "admitted", `hiring constructor must succeed: ${hired.message}`).toBe(true);
	const wfId = "wf-name-keyed";
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = workflowRecord({ id: wfId }) as never;
		markDirty();
	});
	const dest = runtime.prependNotes("constructor", "Keep the constructor path stable", "boss", wfId);
	expect(dest).toBe(`wf:${wfId}`);
	const loaded = readWorkflowLedger(paths).workflows[wfId];
	expect(lookup(loaded?.notes, "constructor")?.join("\n")).toContain("Keep the constructor path stable");
	const text = runtime.getWfText("boss", { wfId });
	expect(text).toContain("[WORKFLOW NOTES]");
	expect(text).toContain("Keep the constructor path stable");
});
