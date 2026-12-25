import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { acquireProjectLock, ProjectBusyError } from "../../src/project/lock.ts";
import { reportFile } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { queuedTaskOf, runSnapshot, runtimeInternals, seedLedger, tasksInternals } from "./_ledger-fixture.ts";

const probe = vi.hoisted(() => ({
	onAppend: undefined as ((paths: { locks: string }) => void) | undefined,
}));

vi.mock("../../src/workflow/task-history.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/workflow/task-history.ts")>();
	return {
		...actual,
		appendTaskHistory: (
			paths: Parameters<typeof actual.appendTaskHistory>[0],
			record: Parameters<typeof actual.appendTaskHistory>[1],
		) => {
			probe.onAppend?.(paths);
			return actual.appendTaskHistory(paths, record);
		},
	};
});

function setup(tag: string) {
	const fixture = freshProject(tag);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "core" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "core" },
	]);
	saveTeam(fixture.paths, fixture.team);
	return fixture;
}

function makeRuntime(fixture: ReturnType<typeof setup>, sessionId: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: fixture.dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false });
	return rt;
}

function installProbe(): Array<{ stateHeld: boolean }> {
	const events: Array<{ stateHeld: boolean }> = [];
	probe.onAppend = (paths) => {
		let stateHeld = false;
		try {
			const release = acquireProjectLock(join(paths.locks, "state.sqlite"), "exclusive", 0);
			release();
		} catch (error) {
			if (error instanceof ProjectBusyError) stateHeld = true;
			else throw error;
		}
		events.push({ stateHeld });
	};
	return events;
}

it("lock order: standalone submission auto-close appends history after releasing state lock", async () => {
	const fixture = setup("lock-order-submission");
	const rt = makeRuntime(fixture, "sess-lock-submission");
	rt.start();
	try {
		const taskId = "t-lock-submit";
		const internals = runtimeInternals(rt);
		internals.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(taskId, {
				taskId,
				target: "e1",
				assigner: "m1",
				assignerLabel: "Mia",
				assignerDepartment: "core",
				text: "Explore lock order",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: Date.now() - 1_000,
			});
			markDirty();
		});
		const events = installProbe();
		const sender = fixture.team.members["e1"]!;
		internals.delivery.deliverReport(sender, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "done",
			taskId,
			text: "Conclusion: done",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(events.length, "standalone auto-close must append task history").toBeGreaterThan(0);
		expect(events.every((event) => !event.stateHeld), "appendTaskHistory must run after state.sqlite is released").toBe(true);
		expect(readTaskHistory(fixture.paths).some((row) => row.taskId === taskId)).toBe(true);
	} finally {
		rt.stop();
	}
});

it("lock order: live delivered-report auto-close appends history after releasing state lock", () => {
	const fixture = setup("lock-order-delivered");
	const taskId = "t-lock-delivered";
	const sessionId = "sess-lock-delivered";
	const startedAt = Date.now() - 1_000;
	const reportPath = reportFile(fixture.paths, taskId, "e1");
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "e1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Explore lock order",
			state: "active",
			reportedDone: true,
			lastReportText: "Conclusion: done",
			reportPath,
			generation: 1,
			createdAt: startedAt - 500,
			startedAt,
			run: runSnapshot({ sessionId, generation: 1, acceptedAt: startedAt, started: { at: startedAt } }),
		},
	]);
	const rt = makeRuntime(fixture, sessionId);
	const events = installProbe();
	const pending = queuedTaskOf({
		taskId,
		target: "e1",
		assigner: "boss",
		text: "Explore lock order",
		cancellation: new AbortController(),
		generation: 1,
		acceptedAt: startedAt,
		started: { at: startedAt },
	});
	tasksInternals(runtimeInternals(rt).tasks).settleDeliveredReport({
		taskId,
		pending,
		reportPath,
		startedAt,
		cleanupWarning: undefined,
	});
	expect(events.length, "live delivered-report auto-close must append task history").toBeGreaterThan(0);
	expect(events.every((event) => !event.stateHeld), "appendTaskHistory must run after state.sqlite is released").toBe(true);
	expect(readTaskLedger(fixture.paths).get(taskId)).toBeUndefined();
	expect(readTaskHistory(fixture.paths).some((row) => row.taskId === taskId)).toBe(true);
});

it("lock order: turn-end auto-close appends history after releasing state lock", () => {
	const fixture = setup("lock-order-outcome");
	const taskId = "t-lock-outcome";
	const sessionId = "sess-lock-outcome";
	const startedAt = Date.now() - 1_000;
	const reportPath = reportFile(fixture.paths, taskId, "e1");
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "e1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Explore lock order",
			state: "active",
			generation: 1,
			createdAt: startedAt - 500,
			startedAt,
			run: runSnapshot({ sessionId, generation: 1, acceptedAt: startedAt, started: { at: startedAt } }),
		},
	]);
	const rt = makeRuntime(fixture, sessionId);
	const events = installProbe();
	const pending = queuedTaskOf({
		taskId,
		target: "e1",
		assigner: "boss",
		text: "Explore lock order",
		cancellation: new AbortController(),
		generation: 1,
		acceptedAt: startedAt,
		started: { at: startedAt },
	});
	runtimeInternals(rt).tasks.settleTaskOutcome({
		taskId,
		pending,
		reportPath,
		startedAt,
		memberRole: "explorer",
		memberDepartment: "core",
		memberModel: undefined,
		beforeUsage: {
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
		},
		isolation: { isolation: false, reason: "not isolated" },
		beforeMainTree: undefined,
		outcome: { status: "done", text: "Conclusion: done" },
		cleanupWarning: undefined,
		retries: 0,
	});
	expect(events.length, "turn-end auto-close must append task history").toBeGreaterThan(0);
	expect(events.every((event) => !event.stateHeld), "appendTaskHistory must run after state.sqlite is released").toBe(true);
	expect(readTaskLedger(fixture.paths).get(taskId)).toBeUndefined();
	expect(readTaskHistory(fixture.paths).some((row) => row.taskId === taskId)).toBe(true);
});

it("lock order: restart recovery auto-close appends history after releasing state lock", () => {
	const fixture = setup("lock-order-recovery");
	const taskId = "t-lock-recovery";
	const sessionId = "sess-lock-recovery";
	const startedAt = Date.now() - 5_000;
	const reportPath = reportFile(fixture.paths, taskId, "e1");
	mkdirSync(dirname(reportPath), { recursive: true });
	writeFileSync(reportPath, "published report", "utf8");
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "e1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Explore lock order",
			state: "active",
			reportedDone: true,
			lastReportText: "Conclusion: done",
			reportPath,
			generation: 1,
			createdAt: startedAt - 1_000,
			startedAt,
			run: runSnapshot({ sessionId, generation: 1, acceptedAt: startedAt, started: { at: startedAt } }),
		},
	]);
	const rt = makeRuntime(fixture, sessionId);
	const events = installProbe();
	expect(rt.resumeTasks(), "published explorer report must not be re-dispatched").toBe(0);
	expect(events.length, "restart recovery auto-close must append task history").toBeGreaterThan(0);
	expect(events.every((event) => !event.stateHeld), "appendTaskHistory must run after state.sqlite is released").toBe(true);
	expect(readTaskLedger(fixture.paths).get(taskId)).toBeUndefined();
	expect(readTaskHistory(fixture.paths).some((row) => row.taskId === taskId)).toBe(true);
});
