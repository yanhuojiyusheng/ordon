/**
 * Regression: a member's plan counters (`planDone` / `planTotal` / `planCurrent`) and the step tree appended to the
 * focus log (`recent`) must always describe the same task, and an idempotent (unchanged) `plan` write must not append
 * the tree again.
 *
 * Root cause: `refreshMemberPlanStatus` picks the counters from the first active (else queued) task holding a plan,
 * while `updatePlanForHost` handed it tree lines rendered from the plan just written — an explicit `taskId` pointing at
 * another task produced counters from task A beside a step tree from task B, and the `unchanged` branch
 * (`changed=false`, no ledger write) still appended the same tree on every call.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const deferred = <T = void>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

async function setupTwoActiveTasks() {
	const dir = mkdtempSync(join(tmpdir(), "steward-member-plan-status-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "reviewer", department: "docs" }]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	const entered = deferred<void>();
	const hold = deferred<void>();
	let calls = 0;
	rt.pool.runTask = async () => {
		calls += 1;
		if (calls === 1) entered.resolve();
		await hold.promise;
		return { status: "failed", text: "" };
	};
	const first = await rt.createTask("w1", "task one");
	await entered.promise;
	const second = await rt.createTask("w1", "task two");
	// Dispatch is asynchronous: wait until the second turn has actually started so both rows are active at once.
	for (let i = 0; i < 200 && calls < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	const states = rt
		.assignedTasksOf("w1")
		.filter((rec) => rec.taskId === first.taskId || rec.taskId === second.taskId)
		.map((rec) => rec.state);
	expect(
		states.filter((state) => state === "active").length,
		`two concurrent non-writing tasks of one member must both be active: ${states.join(",")}`,
	).toBe(2);
	expect(rt.assignedTasksOf("w1")[0]?.taskId, "the counters task is the first active task holding a plan").toBe(
		first.taskId,
	);
	return { rt, firstId: first.taskId, secondId: second.taskId, hold };
}

it("plan counters and the appended step tree never come from two different tasks, and an unchanged write appends nothing", async () => {
	const { rt, firstId, secondId, hold } = await setupTwoActiveTasks();
	try {
		const planOne = [
			{ title: "one-alpha", status: "done" },
			{ title: "one-beta", status: "in_progress" },
			{ title: "one-gamma", status: "pending" },
		] as const;
		const planTwo = [
			{ title: "two-alpha", status: "in_progress" },
			{ title: "two-beta", status: "pending" },
		] as const;

		const writOne = rt.updatePlan("w1", { taskId: firstId, steps: [...planOne] });
		expect(writOne.ok, `first plan write must succeed: ${JSON.stringify(writOne)}`).toBe(true);
		let status = rt.tracker.get("w1");
		expect(`${status?.planDone}/${status?.planTotal}`, "counters follow the first task's plan").toBe("1/3");
		expect(status?.planCurrent, "current step follows the first task's plan").toBe("one-beta");
		expect((status?.recent ?? []).join("\n"), "the written task's own step tree is appended to the focus log").toContain(
			"one-alpha",
		);

		// Writing a plan to the *other* active task (explicit taskId) must never append its step tree beside counters
		// computed from the first task (the old code appended "two-alpha" while showing 1/3 of task one).
		const beforeSecond = (rt.tracker.get("w1")?.recent ?? []).length;
		const writTwo = rt.updatePlan("w1", { taskId: secondId, steps: [...planTwo] });
		expect(writTwo.ok, `second plan write must succeed: ${JSON.stringify(writTwo)}`).toBe(true);
		status = rt.tracker.get("w1");
		expect(`${status?.planDone}/${status?.planTotal}`, "counters still describe the first task").toBe("1/3");
		expect(status?.planCurrent, "current step still describes the first task").toBe("one-beta");
		const appendedBySecond = (status?.recent ?? []).slice(beforeSecond).join("\n");
		expect(
			appendedBySecond,
			`a plan write to another task must not append that task's tree beside the first task's counters: ${appendedBySecond}`,
		).not.toContain("two-alpha");

		// A real change on the counters task appends the tree rendered from that same plan.
		const beforeAdvance = (rt.tracker.get("w1")?.recent ?? []).length;
		const advanced = rt.updatePlan("w1", {
			taskId: firstId,
			steps: [
				{ title: "one-alpha", status: "done" },
				{ title: "one-beta", status: "done" },
				{ title: "one-gamma", status: "in_progress" },
			],
		});
		expect(advanced.ok, `advancing the first task must succeed: ${JSON.stringify(advanced)}`).toBe(true);
		status = rt.tracker.get("w1");
		expect(`${status?.planDone}/${status?.planTotal}`, "counters follow the updated first task").toBe("2/3");
		expect(status?.planCurrent, "current step follows the updated first task").toBe("one-gamma");
		const appendedByAdvance = (status?.recent ?? []).slice(beforeAdvance).join("\n");
		expect(appendedByAdvance, "the appended tree belongs to the same task as the counters").toContain("one-gamma");

		// Repeating the identical plan is an idempotent no-op write: no tree is appended a second time.
		const beforeRepeat = (rt.tracker.get("w1")?.recent ?? []).length;
		const repeated = rt.updatePlan("w1", {
			taskId: firstId,
			steps: [
				{ title: "one-alpha", status: "done" },
				{ title: "one-beta", status: "done" },
				{ title: "one-gamma", status: "in_progress" },
			],
		});
		expect(repeated.ok, `an idempotent plan write must still succeed: ${JSON.stringify(repeated)}`).toBe(true);
		status = rt.tracker.get("w1");
		expect(`${status?.planDone}/${status?.planTotal}`, "counters are unchanged after the idempotent write").toBe("2/3");
		const appendedByRepeat = (status?.recent ?? []).slice(beforeRepeat);
		expect(
			appendedByRepeat.length,
			`an unchanged (idempotent) plan write must not append the step tree again: ${appendedByRepeat.join("\n")}`,
		).toBe(0);

		// Clearing the first task's plan removes its counters and leaves the second task's plan untouched.
		const cleared = rt.updatePlan("w1", { taskId: firstId, steps: [] });
		expect(cleared.ok, `clearing the first task's plan must succeed: ${JSON.stringify(cleared)}`).toBe(true);
		status = rt.tracker.get("w1");
		expect(`${status?.planDone}/${status?.planTotal}`, "counters fall back to the second task's plan").toBe("0/2");
	} finally {
		hold.resolve();
		await rt.stopAndWait();
	}
});
