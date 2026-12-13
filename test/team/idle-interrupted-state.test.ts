import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { getStatus, setStatus } from "../../src/team/team.js";
import { writeTaskLedger } from "../../src/workflow/task-store.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";

it("handleRackCrash: idle members with no in-flight task are not marked dead; only members whose work was actually interrupted are marked", async () => {
	const { dir, paths } = freshProject("rack-crash-idle-stays-idle");
	const vizSummaries: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onViz: (event) => {
			if (event.kind === "message" && event.summary) vizSummaries.push(event.summary);
		},
	});
	try {
		await hireApproved(runtime, [
			{ name: "chen", codename: "Chen", role: "reviewer" },
			{ name: "yan", codename: "Yan", role: "worker" },
		]);
		runtime.start();
		// Lao Chen has finished its task and is idle; A-yan is running a task
		runtime.tracker.finish("chen", undefined, true);
		runtime.tracker.begin("yan", "t-yan-active");

		(runtime as unknown as { handleRackCrash(members: string[]): void }).handleRackCrash(["chen", "yan"]);

		expect(runtime.tracker.get("chen")?.state).toBe("idle");
		expect(runtime.tracker.get("chen")?.note).toBeUndefined();
		expect(getStatus(paths, "chen")?.state).toBe("idle");

		expect(runtime.tracker.get("yan")?.state).toBe("dead");
		expect(getStatus(paths, "yan")?.state).toBe("dead");
		expect(vizSummaries.some((s) => s.includes("Yan") && !s.includes("Chen"))).toBe(true);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resumeWork and resumeTasks: interrupted members left by a crash with no in-flight task are reset to idle and their interruption note cleared, while members that still have in-flight work are kept", async () => {
	const { dir, paths } = freshProject("resume-clears-idle-interrupted");
	const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(rt1, [
			{ name: "chen", codename: "Chen", role: "reviewer" },
			{ name: "lu", codename: "Lu", role: "worker" },
			{ name: "yan", codename: "Yan", role: "worker" },
		]);
	} finally {
		rt1.stop();
	}

	const now = Date.now();
	// Forge the leftover state from before a crash restart:
	// - Lao Chen: no tasks at all, state interrupted
	// - Xiao Lu: only one submitted pending_review task (not in flight), state interrupted
	// - A-yan: one active in-flight task (no sessionId bound), state interrupted
	setStatus(paths, { name: "chen", state: "interrupted", lastEventAt: now - 60_000, note: "previous run interrupted (process restart, cannot reconcile)" });
	setStatus(paths, { name: "lu", state: "interrupted", lastEventAt: now - 60_000, note: "previous run interrupted (process restart, cannot reconcile)" });
	setStatus(paths, { name: "yan", state: "interrupted", taskId: "t-yan-run", lastEventAt: now - 60_000, note: "previous run interrupted (process restart, cannot reconcile)" });

	writeTaskLedger(
		paths,
		new Map([
			[
				"t-lu-pr",
				{
					taskId: "t-lu-pr",
					target: "lu",
					assigner: "boss",
					assignerLabel: "boss",
					text: "submitted and awaiting acceptance",
					state: "pending_review",
					reportedDone: true,
					generation: 1,
					createdAt: now - 120_000,
					reportPath: `${paths.root}/deliverables/t-lu-pr.md`,
				},
			],
			[
				"t-yan-run",
				{
					taskId: "t-yan-run",
					target: "yan",
					assigner: "boss",
					assignerLabel: "boss",
					text: "still has an in-flight task",
					state: "active",
					generation: 1,
					createdAt: now - 120_000,
					reportPath: `${paths.root}/deliverables/t-yan-run.md`,
				},
			],
		]),
	);

	const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		rt2.start();
		// 1) resumeWork via the no-paused-task early-exit path: Lao Chen and Xiao Lu (no in-flight tasks) should reset to idle and clear the old interrupted copy; A-yan still has an active task and stays interrupted
		const res = await rt2.resumeWork();
		expect(res.ok).toBe(true);
		expect(res.message).toContain("reset 2 leftover interrupted member(s) with no in-flight task back to idle");

		expect(rt2.tracker.get("chen")?.state).toBe("idle");
		expect(rt2.tracker.get("chen")?.note).toBeUndefined();
		expect(getStatus(paths, "chen")?.state).toBe("idle");
		expect(getStatus(paths, "chen")?.note).toBeUndefined();

		expect(rt2.tracker.get("lu")?.state).toBe("idle");
		expect(rt2.tracker.get("lu")?.note).toBeUndefined();

		expect(rt2.tracker.get("yan")?.state).toBe("interrupted");
		expect(rt2.tracker.get("yan")?.note).toBe("previous run interrupted (process restart, cannot reconcile)");

		// 2) The resumeTasks auto-recovery path: when a member falls back into the task-less interrupted leftover again, resumeTasks should reset it to idle as well
		setStatus(paths, { name: "chen", state: "interrupted", lastEventAt: now, note: "previous run interrupted (process restart, cannot reconcile)" });
		rt2.tracker.drop("chen");
		rt2.tracker.hydrate();
		expect(rt2.tracker.get("chen")?.state).toBe("interrupted");
		rt2.resumeTasks([]);
		expect(rt2.tracker.get("chen")?.state).toBe("idle");
		expect(rt2.tracker.get("chen")?.note).toBeUndefined();
	} finally {
		rt2.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
