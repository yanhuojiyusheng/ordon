import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { readPlanEntry, writePlanEntry } from "../../src/extension/plan-entry.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

describe("plan-entry", () => {
	/** A session branch is only read via `sessionManager.getBranch()`; a stub is enough to drive `readPlanEntry`. */
	function contextWithBranch(branch: Array<{ type: string; customType?: string; data?: unknown }>): ExtensionContext {
		return { sessionManager: { getBranch: () => branch } } as unknown as ExtensionContext;
	}

	it("plan-entry: an unknown snapshot version is skipped, and an older valid v2 snapshot on the same branch is still restored", () => {
		// A newer host may write a version this build does not know. Stopping there would hide an older valid snapshot, so the
		// walk must continue to the next entry. The other-team entry confirms the team filter still runs first.
		const branch = [
			{ type: "custom" as const, customType: "steward-plan", data: { version: 2, teamName: "alpha", taskId: "t-old", task: "older valid" } },
			{ type: "custom" as const, customType: "steward-plan", data: { version: 3, teamName: "alpha", task: "future format" } },
			{ type: "custom" as const, customType: "steward-plan", data: { version: 2, teamName: "beta", task: "other team" } },
		];
		const restored = readPlanEntry(contextWithBranch(branch), "alpha");
		expect(restored?.task, `an older same-team snapshot must still be restored: ${restored?.task}`).toBe("older valid");
		expect(restored?.taskId, "the restored snapshot keeps its bound task id").toBe("t-old");
	});

	it("plan-entry: a branch holding only unknown versions yields no snapshot instead of a wrong one", () => {
		const branch = [
			{ type: "custom" as const, customType: "steward-plan", data: { version: 4, teamName: "alpha", task: "future only" } },
			{ type: "other" as const, customType: "steward-plan", data: { version: 2, task: "not a custom entry" } },
		];
		expect(readPlanEntry(contextWithBranch(branch), "alpha"), "unknown versions must not be misread as a snapshot").toBe(undefined);
	});
});

describe("plan-entry-clear", () => {
	const asApi = (api: object): ExtensionAPI => api as unknown as ExtensionAPI;
	const asCtx = (ctx: object): ExtensionContext => ctx as unknown as ExtensionContext;

	it("plan-entry: a branch with no matching snapshot or an explicit clear resets the stale currentTask", async () => {
		const { dir, paths, team } = freshProject("plan-entry-clear-task");
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
		saveTeam(paths, team);
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType: string, data?: unknown) => sm.appendCustomEntry(customType, data) };
		const ctx = { sessionManager: sm };
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const baseLeaf = sm.appendCustomEntry("steward-other", {});
			runtime.setTask("branch task title");
			writePlanEntry(asApi(fakePi), { teamName: "default", task: runtime.currentTask });
			const taskLeaf = sm.getLeafId();
			if (!taskLeaf) throw new Error("expected a task branch leaf");
			writePlanEntry(asApi(fakePi), { teamName: "default", task: undefined });
			const clearLeaf = sm.getLeafId();
			if (!clearLeaf) throw new Error("expected a clear branch leaf");

			const clearRaw = sm.getBranch().at(-1) as { data?: { task?: unknown } } | undefined;
			expect(clearRaw?.data?.task, "writePlanEntry(task undefined) must persist an explicit clear marker").toBeNull();

			const clearEntry = readPlanEntry(asCtx(ctx), "default");
			expect(clearEntry?.cleared, "reading an explicit clear branch must surface the clear marker").toBe(true);
			expect(clearEntry?.task).toBeUndefined();
			runtime.restoreBossBranchPlan(clearEntry);
			expect(runtime.currentTask, "rolling back to the clear branch must not retain the old currentTask").toBeUndefined();

			sm.branch(taskLeaf);
			const taskEntry = readPlanEntry(asCtx(ctx), "default");
			expect(taskEntry?.task).toBe("branch task title");
			runtime.restoreBossBranchPlan(taskEntry);
			expect(runtime.currentTask, "a branch with a saved task must still roll back normally").toBe("branch task title");

			sm.branch(baseLeaf);
			const missingEntry = readPlanEntry(asCtx(ctx), "default");
			expect(missingEntry, "a branch with no matching snapshot reads as undefined").toBeUndefined();
			runtime.restoreBossBranchPlan(missingEntry);
			expect(runtime.currentTask, "no matching snapshot must reset the stale currentTask").toBeUndefined();
		} finally {
			runtime.stop();
		}
	});

	it("plan-entry: clear and missing-snapshot branches reset the boss plan while a task branch still restores its snapshot", async () => {
		const { dir, paths, team } = freshProject("plan-entry-clear-plan");
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
		saveTeam(paths, team);
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType: string, data?: unknown) => sm.appendCustomEntry(customType, data) };
		const ctx = { sessionManager: sm };
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const baseLeaf = sm.appendCustomEntry("steward-other", {});
			const rootTask = await runtime.createTask("boss", "root task on plan branch");
			runtime.updatePlan("boss", {
				note: "phase one",
				steps: [
					{ title: "step one", status: "in_progress" },
					{ title: "step two", status: "pending" },
				],
			});
			writePlanEntry(asApi(fakePi), {
				teamName: "default",
				taskId: rootTask.taskId,
				task: runtime.currentTask,
				bossPlan: runtime.bossActivePlan()?.plan ?? null,
			});
			const planLeaf = sm.getLeafId();
			if (!planLeaf) throw new Error("expected a plan branch leaf");
			writePlanEntry(asApi(fakePi), { teamName: "default", task: undefined });
			const clearLeaf = sm.getLeafId();
			if (!clearLeaf) throw new Error("expected a clear branch leaf");

			// Rolling back to the explicit clear branch resets the plan that was still present on the plan branch.
			const clearEntry = readPlanEntry(asCtx(ctx), "default");
			expect(clearEntry?.cleared).toBe(true);
			runtime.restoreBossBranchPlan(clearEntry);
			expect(runtime.bossActivePlan(), "an explicit clear marker must reset the restored boss plan").toBeUndefined();

			// The task branch still restores its plan snapshot normally.
			sm.branch(planLeaf);
			const restoredPlan = readPlanEntry(asCtx(ctx), "default");
			expect(restoredPlan?.bossPlan?.note).toBe("phase one");
			runtime.restoreBossBranchPlan(restoredPlan);
			expect(runtime.bossActivePlan()?.plan.note, "a branch with a saved plan must still roll back normally").toBe("phase one");
			expect(runtime.bossActivePlan()?.plan.steps[0]?.status).toBe("in_progress");

			// Switching from the plan branch back to the clear branch resets the plan again.
			sm.branch(clearLeaf);
			runtime.restoreBossBranchPlan(readPlanEntry(asCtx(ctx), "default"));
			expect(runtime.bossActivePlan(), "rolling back from a plan branch to the clear branch must reset the plan").toBeUndefined();

			// A branch with no matching snapshot also resets the plan instead of keeping it.
			sm.branch(baseLeaf);
			const missingEntry = readPlanEntry(asCtx(ctx), "default");
			expect(missingEntry).toBeUndefined();
			runtime.restoreBossBranchPlan(missingEntry);
			expect(runtime.bossActivePlan(), "no matching snapshot must reset the stale boss plan").toBeUndefined();
		} finally {
			runtime.stop();
		}
	});
});
