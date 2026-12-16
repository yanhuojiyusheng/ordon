import { expect, it } from "vitest";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";
import { readTasks } from "../../src/workflow/task-journal.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import { buildTeam, expectDefined, freshGitProject, stubPool, runtimeInternals, type PendingEntry } from "./_ledger-fixture.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

it("queued rework updates contextMode when merged into an unstarted pending (none→fresh, fresh→distilled) and execution resets with the final mode", async () => {
	const fixture = freshGitProject("queued-rework-context-exec");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queued-rework-context",
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
		}),
	);
	stubPool(rt);
	const resetCalls: Array<{ name: string; mode: string; reason?: string }> = [];
	const prompts: string[] = [];
	const gates: Array<ReturnType<typeof deferred<TaskOutcome>>> = [];
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetMemberContext = async (name, mode, options) => {
		resetCalls.push({ name, mode, reason: options?.reason });
		return { ok: true, mode, chars: 0 };
	};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false });
	rt.pool.runTask = async (_name, prompt) => {
		prompts.push(prompt);
		const gate = deferred<TaskOutcome>();
		gates.push(gate);
		return await gate.promise;
	};
	rt.start();
	const pendingOf = (taskId: string): QueuedTask | undefined => rt.pending.get(taskId) as QueuedTask | undefined;
	try {
		// t0 completes a first round -> pending_review.
		const t0 = await rt.createTask("w1", "Task zero", undefined, undefined, { readOnly: true });
		await waitUntil(() => gates.length === 1, 5_000, "t0 start");
		gates[0]!.resolve({ status: "done", text: "attempt one" });
		await waitUntil(() => rt.assignedTasks.get(t0.taskId)?.state === "pending_review", 5_000, "t0 pending_review");

		// A busy task keeps the worker occupied so t0's rework pending queues behind it.
		const t1 = await rt.createTask("w1", "Busy task one", undefined, undefined, { readOnly: true });
		expect(t1.taskId).not.toBe(t0.taskId);
		await waitUntil(() => gates.length === 2, 5_000, "t1 start");

		// 1) First rework without contextMode: pending queued behind t1.
		const rwNoMode = await rt.reworkTask("boss", t0.taskId, "Rework one without mode");
		expect(rwNoMode.ok, rwNoMode.message).toBe(true);
		expect(pendingOf(t0.taskId)?.started, "precondition: rework pending is queued, not started").toBeUndefined();
		expect(pendingOf(t0.taskId)?.contextMode, "precondition: no contextMode initially").toBeUndefined();

		// 2) Second rework with fresh while still queued: mergeable/fallback must update the pending AND the ledger run snapshot.
		const rwFresh = await rt.reworkTask("boss", t0.taskId, "Rework two with fresh", undefined, undefined, {
			contextMode: "fresh",
		});
		expect(rwFresh.ok, rwFresh.message).toBe(true);
		expect(rwFresh.message).toContain("[contextMode: fresh]");
		expect(pendingOf(t0.taskId)?.contextMode, "queued pending must adopt fresh").toBe("fresh");
		expect(
			readTaskLedger(fixture.paths).get(t0.taskId)?.run?.contextMode,
			"ledger run snapshot must persist fresh",
		).toBe("fresh");

		// The queued rework starts after t1 finishes and really resets with fresh.
		gates[1]!.resolve({ status: "done", text: "busy done" });
		await waitUntil(() => gates.length === 3, 5_000, "t0 fresh start");
		expect(resetCalls).toContainEqual({ name: "w1", mode: "fresh", reason: `rework:${t0.taskId}` });
		expect(prompts[2]).toContain("[Fresh context]");
		gates[2]!.resolve({ status: "done", text: "fresh attempt done" });
		await waitUntil(() => rt.assignedTasks.get(t0.taskId)?.state === "pending_review", 5_000, "t0 pending_review 2");

		// 3) fresh then distilled while queued: the later explicit mode must replace the earlier one.
		const t2 = await rt.createTask("w1", "Busy task two", undefined, undefined, { readOnly: true });
		expect(t2.taskId).not.toBe(t0.taskId);
		await waitUntil(() => gates.length === 4, 5_000, "t2 start");
		const rwFreshFirst = await rt.reworkTask("boss", t0.taskId, "Rework fresh first", undefined, undefined, {
			contextMode: "fresh",
		});
		expect(rwFreshFirst.ok, rwFreshFirst.message).toBe(true);
		expect(pendingOf(t0.taskId)?.contextMode).toBe("fresh");
		const rwDistilled = await rt.reworkTask("boss", t0.taskId, "Rework distilled second", undefined, undefined, {
			contextMode: "distilled",
		});
		expect(rwDistilled.ok, rwDistilled.message).toBe(true);
		expect(rwDistilled.message).toContain("[contextMode: distilled]");
		expect(pendingOf(t0.taskId)?.contextMode, "later distilled must overwrite earlier fresh").toBe("distilled");
		expect(
			readTaskLedger(fixture.paths).get(t0.taskId)?.run?.contextMode,
			"ledger run snapshot must persist distilled",
		).toBe("distilled");

		gates[3]!.resolve({ status: "done", text: "busy two done" });
		await waitUntil(() => gates.length === 5, 5_000, "t0 distilled start");
		const lastReset = resetCalls.filter((call) => call.name === "w1" && call.reason === `rework:${t0.taskId}`).at(-1);
		expect(lastReset?.mode, "execution must reset with the latest distilled mode").toBe("distilled");
		expect(prompts[4]).toContain("[Distilled context]");
		gates[4]!.resolve({ status: "done", text: "distilled attempt done" });
		await waitUntil(() => rt.assignedTasks.get(t0.taskId)?.state === "pending_review", 5_000, "t0 pending_review 3");

		// 4) A new round that omits contextMode must clear the previous distilled mode instead of resurrecting it.
		const reworkResetCount = resetCalls.filter((call) => call.reason === `rework:${t0.taskId}`).length;
		const rwOmitted = await rt.reworkTask("boss", t0.taskId, "Rework without contextMode");
		expect(rwOmitted.ok, rwOmitted.message).toBe(true);
		expect(rwOmitted.message).not.toContain("[contextMode:");
		expect(pendingOf(t0.taskId)?.contextMode, "new pending must not inherit the old mode").toBeUndefined();
		const omittedRow = readTaskLedger(fixture.paths).get(t0.taskId);
		expect(omittedRow?.contextMode, "new round must clear stale row contextMode").toBeUndefined();
		expect(omittedRow?.run?.contextMode, "new round run snapshot must not carry the old mode").toBeUndefined();
		expect(
			readTasks(fixture.paths).find((task) => task.taskId === t0.taskId)?.contextMode,
			"recovery view must not resurrect the old reset mode",
		).toBeUndefined();
		await waitUntil(() => gates.length === 6, 5_000, "t0 omitted-mode start");
		expect(
			resetCalls.filter((call) => call.reason === `rework:${t0.taskId}`).length,
			"omitted-mode round must not reset context",
		).toBe(reworkResetCount);
		expect(prompts[5]).not.toContain("[Fresh context]");
		expect(prompts[5]).not.toContain("[Distilled context]");
		gates[5]!.resolve({ status: "done", text: "omitted attempt done" });
		await waitUntil(() => rt.assignedTasks.get(t0.taskId)?.state === "pending_review", 5_000, "t0 pending_review 4");
	} finally {
		await rt.stopAndWait();
	}
});

it("isolated queued task keeps explicit rework rejection and rejects changing contextMode", async () => {
	const fixture = freshGitProject("queued-rework-isolated-reject");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queued-isolated-reject",
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
		}),
	);
	stubPool(rt);
	const resetCalls: Array<{ name: string; mode: string; reason?: string }> = [];
	const gates: Array<ReturnType<typeof deferred<TaskOutcome>>> = [];
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetMemberContext = async (name, mode, options) => {
		resetCalls.push({ name, mode, reason: options?.reason });
		return { ok: true, mode, chars: 0 };
	};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false });
	rt.pool.runTask = async () => {
		const gate = deferred<TaskOutcome>();
		gates.push(gate);
		return await gate.promise;
	};
	rt.start();
	try {
		const t0 = await rt.createTask("w1", "Isolated task zero", undefined, undefined, { isolate: true });
		await waitUntil(() => gates.length === 1, 5_000, "isolated t0 start");
		gates[0]!.resolve({ status: "done", text: "attempt one" });
		await waitUntil(() => rt.assignedTasks.get(t0.taskId)?.state === "pending_review", 5_000, "isolated t0 pending_review");

		const t1 = await rt.createTask("w1", "Isolated busy task", undefined, undefined, { isolate: true });
		expect(t1.taskId).not.toBe(t0.taskId);
		await waitUntil(() => gates.length === 2, 5_000, "isolated t1 start");

		const first = await rt.reworkTask("boss", t0.taskId, "Queue isolated rework");
		expect(first.ok, first.message).toBe(true);
		expect(rt.assignedTasks.get(t0.taskId)?.state, "isolated rework while busy lands queued").toBe("queued");
		const pending = rt.pending.get(t0.taskId) as QueuedTask | undefined;
		expect(pending?.started, "precondition: queued pending is not started").toBeUndefined();

		const second = await rt.reworkTask("boss", t0.taskId, "Try fresh while isolated queued", undefined, undefined, {
			contextMode: "fresh",
		});
		expect(second.ok, "a queued ledger row must keep the explicit rejection").toBe(false);
		expect(second.ok ? undefined : second.status).toBe("blocked");
		expect(second.message).toContain("state queued");
		expect(second.message).toContain("update_task");
		expect(rt.assignedTasks.get(t0.taskId)?.state, "rejected rework must not alter queued state").toBe("queued");
		expect(pending?.contextMode, "rejected contextMode must not be applied to the pending").toBeUndefined();
		const queuedRow = readTaskLedger(fixture.paths).get(t0.taskId);
		expect(queuedRow?.state).toBe("queued");
		expect(queuedRow?.contextMode).toBeUndefined();
		expect(queuedRow?.run?.contextMode).toBeUndefined();

		gates[1]!.resolve({ status: "done", text: "busy done" });
		await waitUntil(() => gates.length === 3, 5_000, "isolated t0 rework starts after busy");
		expect(resetCalls.length, "no context reset for the omitted/rejected modes").toBe(0);
		gates[2]!.resolve({ status: "done", text: "isolated rework done" });
		await waitUntil(() => rt.assignedTasks.get(t0.taskId)?.state === "pending_review", 5_000, "isolated t0 pending_review 2");
	} finally {
		await rt.stopAndWait();
	}
});

it("R4 isolated directory switch applies contextMode to the pending and the rebuilt run snapshot", async () => {
	const fixture = freshGitProject("queued-rework-context-r4");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queued-context-r4",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const created = await rt.createTask("w1", "Isolated R4 rework", undefined, undefined, { isolate: true });
	const taskId = created.taskId;
	await rt.settlePending(5_000);
	const wtRec = expectDefined(rt.worktreeOf(taskId), "precondition: worktree must exist");
	expect(rt.pool.memberDir("w1"), "precondition: member stayed in the main directory").not.toBe(wtRec.path);

	const ledger = readTaskLedger(fixture.paths);
	const row = expectDefined(ledger.get(taskId), "precondition: row must exist");
	row.state = "active";
	row.reportedDone = false;
	delete row.contextMode;
	row.run = {
		sessionId: "sess-queued-context-r4",
		sender: "boss",
		generation: 1,
		acceptedAt: 1700000000000,
		reworkPrompt: "[rework from boss]\nold instruction",
		reworkWorktree: wtRec,
	};
	writeTaskLedger(fixture.paths, ledger);
	rt.tasks.reloadAssignedTasks();
	rt.pending.delete(taskId);
	const pendingEntry: PendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Isolated R4 rework",
		generation: 1,
		cancellation: new AbortController(),
		reworkPrompt: "[rework from boss]\nold instruction",
		reworkWorktree: wtRec,
	};
	rt.pending.set(taskId, pendingEntry);
	rt.taskPromises.set(taskId, Promise.resolve());
	try {
		const res = await rt.reworkTask("boss", taskId, "Switch directory fresh", undefined, undefined, {
			contextMode: "fresh",
		});
		expect(res.ok, res.message).toBe(true);
		expect(pendingEntry.contextMode).toBe("fresh");
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(after?.contextMode).toBe("fresh");
		expect(after?.run?.contextMode).toBe("fresh");
		expect(after?.run?.reworkWorktree?.path).toBe(wtRec.path);
	} finally {
		rt.taskPromises.delete(taskId);
	}
});

it("R5 in-place append applies contextMode to the pending and the ledger row/run snapshot", async () => {
	const fixture = freshGitProject("queued-rework-context-r5");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queued-context-r5",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const created = await rt.createTask("w1", "Isolated R5 rework", undefined, undefined, { isolate: true });
	const taskId = created.taskId;
	await rt.settlePending(5_000);
	const wtRec = expectDefined(rt.worktreeOf(taskId), "precondition: worktree must exist");

	const ledger = readTaskLedger(fixture.paths);
	const row = expectDefined(ledger.get(taskId), "precondition: row must exist");
	row.state = "active";
	row.reportedDone = false;
	row.contextMode = "fresh";
	row.run = {
		sessionId: "sess-queued-context-r5",
		sender: "boss",
		generation: 1,
		acceptedAt: 1700000000000,
		contextMode: "fresh",
		reworkPrompt: "[rework from boss]\nold instruction",
		reworkWorktree: wtRec,
	};
	writeTaskLedger(fixture.paths, ledger);
	rt.tasks.reloadAssignedTasks();
	rt.pending.delete(taskId);
	const pendingEntry: PendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Isolated R5 rework",
		generation: 1,
		cancellation: new AbortController(),
		contextMode: "fresh" as const,
		reworkPrompt: "[rework from boss]\nold instruction",
		reworkWorktree: wtRec,
	};
	rt.pending.set(taskId, pendingEntry);
	rt.taskPromises.set(taskId, Promise.resolve());
	rt.pool.memberDir = () => wtRec.path;
	try {
		const res = await rt.reworkTask("boss", taskId, "Append distilled in place", undefined, undefined, {
			contextMode: "distilled",
		});
		expect(res.ok, res.message).toBe(true);
		expect(pendingEntry.contextMode).toBe("distilled");
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(after?.contextMode).toBe("distilled");
		expect(after?.run?.contextMode).toBe("distilled");
		expect(after?.run?.reworkPrompt).toContain("old instruction");
		expect(after?.run?.reworkPrompt).toContain("Append distilled in place");
	} finally {
		rt.taskPromises.delete(taskId);
	}
});
