import { expect, it } from "vitest";
import { withStateLock } from "../../src/project/lock.ts";
import { appointManager } from "../../src/team/department.ts";
import { hireMembers, loadTeam, saveTeam, saveTeamNow } from "../../src/team/team.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { runtimeInternals, stubPool } from "./_ledger-fixture.ts";

function seedAwaitingWorkflow(paths: Parameters<typeof mutateWorkflowLedger>[0], wfId: string): void {
	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			owner: "m1",
			ownerDepartment: "docs",
			round: 1,
			reworkCount: 0,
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
					target: "w1",
					assignedMember: "w1",
					activations: 1,
					updatedAt: now,
				},
			},
			nodeOrder: ["step"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
}

it("finish_wf batch re-checks same-generation permission changes before the next item", async () => {
	const { dir, paths, team } = freshProject("finish-batch-permission-refresh");
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
		{ name: "m2", codename: "Milo", role: "worker", department: "docs" },
		{ name: "w1", codename: "Wendy", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	seedAwaitingWorkflow(paths, "wf-batch-1");
	seedAwaitingWorkflow(paths, "wf-batch-2");

	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-finish-batch-refresh", deliverToBoss: () => {} });
	trackRuntime(rt);
	stubPool(rt);
	runtimeInternals(rt).tasks.reloadAssignedTasks();

	// First item's closeout awaits the deferred-release sweep; inside that await, the sitting manager m1 is
	// replaced by m2 (same generation: m1 is demoted to worker, not fired/rehired).
	const roster = (rt as unknown as { roster: { sweepDeferredTemporaryReleases: (options?: unknown) => Promise<string[]> } }).roster;
	let mutated = false;
	roster.sweepDeferredTemporaryReleases = async () => {
		if (!mutated) {
			mutated = true;
			withStateLock(paths, () => {
				const disk = loadTeam(paths);
				const appointed = appointManager(disk, paths, "docs", "m2");
				expect(appointed.previous).toBe("m1");
				saveTeamNow(paths, disk);
			});
		}
		return [];
	};

	const result = await rt.finishWf("m1", {
		items: [{ wfId: "wf-batch-1" }, { wfId: "wf-batch-2" }],
		outcome: "done",
	});
	expect(mutated, "the first item's await must have applied the demotion").toBe(true);
	expect(result.results[0]?.ok, `first item should settle before the demotion: ${result.results[0]?.message}`).toBe(true);
	expect(result.results[1]?.ok, "the second item must be refused after the same-generation demotion").toBe(false);
	expect(result.results[1]?.message).toMatch(/not the serving department manager/);
	const remaining = readWorkflowLedger(paths).workflows["wf-batch-2"];
	expect(remaining?.status, "the second workflow must stay awaiting_settlement").toBe("awaiting_settlement");
	expect(readWorkflowHistory(paths).some((entry) => entry.id === "wf-batch-2")).toBe(false);
});
