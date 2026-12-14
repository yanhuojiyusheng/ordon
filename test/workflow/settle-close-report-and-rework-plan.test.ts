/**
 * Settlement/rework ledger gaps found by the audit:
 *
 * 1. A close report that cannot be persisted (the report path is occupied by a directory, a rename fails) used to be swallowed by an empty `catch`:
 *    no `onWarning`, and the successful receipt still printed `report: <path>` for a file that was never written.
 * 2. A rework reactivated a ticket but kept the previous round's `plan` snapshot, so the member's status block kept showing stale checklist progress.
 */

import { mkdirSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";
import type { TaskPlanSnapshot } from "../../src/workflow/task-plan.ts";
import { type PendingEntry, buildTeam, expectDefined, freshGitProject, poolInternals, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

/** The previous round's two-step checklist, half of which the member already finished. */
const previousRoundPlan = {
	steps: [
		{ title: "survey the parser", status: "done" as const },
		{ title: "write the fix", status: "done" as const },
	],
	updatedAt: 2,
	revision: 3,
};

function statusOf(rt: ReturnType<typeof runtimeInternals>, name: string) {
	return rt.tracker.all().find((status) => status.name === name);
}

/** A live `active` round for `w1` carrying the previous checklist, with the status counters seeded from it. */
function activeRoundWithPlan(label: string) {
	const fixture = freshGitProject(label);
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: `sess-${label}`, deliverToBoss: () => {} }));
	stubPool(rt);
	const taskId = `t-${label}`;
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "m_fix",
			assignerDepartment: "Fix section",
			state: "active",
			text: "round one: fix the parser",
			plan: previousRoundPlan,
		},
	]);
	rt.tasks.reloadAssignedTasks();
	// The row is `active`, so the tracker derives the counters exactly like a previous round's `plan` call did.
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);
	return { fixture, rt, taskId };
}

/** A round already running this ticket in its worktree: `dirReady: true` makes the rework append in place (`join`). */
function runningPending(taskId: string, dirReady: boolean): PendingEntry {
	return {
		taskId,
		target: "w1",
		assigner: "m_fix",
		text: "round one: fix the parser",
		cancellation: new AbortController(),
		generation: 1,
		sender: "m_fix",
		acceptedAt: Date.now() - 2_000,
		...(dirReady ? { started: { at: Date.now() - 1_000 }, dirReady: true } : {}),
		reworkPrompt: "[rework from Lao Zhou]\nround one",
	};
}

it("finish_task: a close report that cannot be written warns and never reports the unwritten path", async () => {
	const fixture = freshGitProject("close-report-fail");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-close-report",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-close-report";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			reportedDone: true,
			lastReportText: "delivered the fix",
			text: "fix the parser",
		},
	]);
	rt.tasks.reloadAssignedTasks();
	// A directory squatting on the report path makes the atomic tmp-rename fail exactly like an occupied path in production.
	const closePath = reportFile(fixture.paths, taskId, "w1", 1, fixture.team.members.w1?.sessionFile);
	mkdirSync(closePath, { recursive: true });

	const finished = await rt.finishTask("boss", taskId, { outcome: "done", summary: "accepted" });
	expect(finished.ok, `settlement itself must still succeed (a missing report never blocks the close): ${finished.message}`).toBe(true);
	expect(warnings.some((message) => message.includes(taskId)), `a failed close-report persist must reach onWarning: ${JSON.stringify(warnings)}`).toBe(
		true,
	);
	expect(finished.ok && finished.reportPath, `no report path may be reported when the file was never written: ${finished.message}`).toBeUndefined();
	expect(finished.message.includes(`report: ${closePath}`), `the receipt must not claim a saved report: ${finished.message}`).toBe(false);
	expect(
		readdirSync(dirname(closePath)).some((name) => name.endsWith(".tmp")),
		"the half-written tmp file must be cleaned up after a failed persist",
	).toBe(false);
	expect(readTaskLedger(fixture.paths).has(taskId), "the settled row must be removed from the ledger").toBe(false);
});

it("finish_task: a normal close still reports the saved report path and stays silent", async () => {
	const fixture = freshGitProject("close-report-ok");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-close-report-ok",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-close-report-ok";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			reportedDone: true,
			lastReportText: "delivered the fix",
			text: "fix the parser",
		},
	]);
	rt.tasks.reloadAssignedTasks();

	const finished = await rt.finishTask("boss", taskId, { outcome: "done", summary: "accepted" });
	expect(finished.ok && typeof finished.reportPath === "string", `a persisted close report must be reported: ${finished.message}`).toBe(true);
	expect(warnings.length, `a successful close must not warn: ${JSON.stringify(warnings)}`).toBe(0);
});

it("rework_task: reactivating a delivered ticket clears the previous round's plan snapshot", async () => {
	const fixture = freshGitProject("rework-plan-reset");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-plan-reset",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-plan-reset";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "m_fix",
			assignerDepartment: "Fix section",
			state: "pending_review",
			reportedDone: true,
			text: "round one: fix the parser",
			plan: previousRoundPlan,
		},
	]);
	rt.tasks.reloadAssignedTasks();
	// A `pending_review` row is not an active plan source, so stage the counters the member carried over from the previous round.
	rt.tracker.setPlan("w1", { done: 2, total: 2 });
	expect(statusOf(rt, "w1")?.planTotal, "precondition: the previous round's counters are persisted on the status tracker").toBe(2);

	const rework = await rt.reworkTask("m_fix", taskId, "round two: the fix regressed");
	expect(rework.ok, `the rework must be accepted: ${rework.message}`).toBe(true);
	const row = readTaskLedger(fixture.paths).get(taskId);
	expect(row?.plan, `the previous round's checklist must not survive into the new round: ${JSON.stringify(row?.plan)}`).toBeUndefined();
	expect(statusOf(rt, "w1")?.planTotal, "the persisted status counters must be cleared together with the plan").toBeUndefined();
});

it("rework_task: a start-window deferred round clears the plan and never leaves stale status counters", async () => {
	const fixture = freshGitProject("rework-plan-window");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-window", deliverToBoss: () => {} }));
	stubPool(rt);
	const taskId = "t-plan-window";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "m_fix",
			assignerDepartment: "Fix section",
			state: "active",
			text: "round one: fix the parser",
			plan: previousRoundPlan,
		},
	]);
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);
	// The member's round already started but its directory/context is not ready yet: this rework can only merge into `reworkPrompt` (the R5 window).
	const pending: PendingEntry = {
		taskId,
		target: "w1",
		assigner: "m_fix",
		text: "round one: fix the parser",
		cancellation: new AbortController(),
		generation: 1,
		sender: "m_fix",
		acceptedAt: Date.now() - 2_000,
		started: { at: Date.now() - 1_000 },
		dirReady: false,
		reworkPrompt: "[rework from Lao Zhou]\nround one",
	};
	rt.pending.set(taskId, pending);

	const rework = await rt.reworkTask("m_fix", taskId, "round two: the fix regressed");
	expect(rework.ok, `the deferred rework must be accepted: ${rework.message}`).toBe(true);
	expect(rt.pending.get(taskId)?.reworkPrompt, "the window body must merge into the running prompt").toContain("round two: the fix regressed");
	const row = readTaskLedger(fixture.paths).get(taskId);
	expect(row?.plan, `a deferred round must clear the previous checklist like every other rework branch: ${JSON.stringify(row?.plan)}`).toBeUndefined();
	expect(statusOf(rt, "w1")?.planTotal, "the status block must not fall back to the previous round's counters").toBeUndefined();
});

it("rework_task: an in-place appended round clears the plan after the body is delivered", async () => {
	const fixture = freshGitProject("rework-plan-append");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-append", deliverToBoss: () => {} }));
	stubPool(rt);
	const taskId = "t-plan-append";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "m_fix",
			assignerDepartment: "Fix section",
			state: "active",
			text: "round one: fix the parser",
			plan: previousRoundPlan,
		},
	]);
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);
	// A round is already running this ticket in the right directory, so this rework only appends to the in-flight prompt (no base ledger transaction).
	const pending: PendingEntry = {
		taskId,
		target: "w1",
		assigner: "m_fix",
		text: "round one: fix the parser",
		cancellation: new AbortController(),
		generation: 1,
		sender: "m_fix",
		acceptedAt: Date.now() - 2_000,
		started: { at: Date.now() - 1_000 },
		dirReady: true,
		reworkPrompt: "[rework from Lao Zhou]\nround one",
	};
	rt.pending.set(taskId, pending);

	const rework = await rt.reworkTask("m_fix", taskId, "round two: the fix regressed");
	expect(rework.ok, `the appended rework must be accepted: ${rework.message}`).toBe(true);
	const row = readTaskLedger(fixture.paths).get(taskId);
	expect(row?.plan, `an appended round must clear the previous checklist too: ${JSON.stringify(row?.plan)}`).toBeUndefined();
	expect(statusOf(rt, "w1")?.planTotal, "the appended round must clear the persisted status counters").toBeUndefined();
});

it("rework_task: an isolated round that must switch directories (R4) clears the plan and its counters", async () => {
	const fixture = freshGitProject("rework-plan-r4");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-r4", deliverToBoss: () => {} }));
	stubPool(rt);
	const created = await rt.createTask("w1", "Isolated order that returned to its main directory", undefined, undefined, { isolate: true });
	const taskId = created.taskId;
	await rt.settlePending(5000);
	const wtRec = expectDefined(rt.worktreeOf(taskId), "precondition: an isolated task leaves a worktree behind");
	expect(rt.pool.memberDir("w1"), "precondition: the member is back in its main directory").not.toBe(wtRec.path);
	rt.pending.delete(taskId);
	const ledger = readTaskLedger(fixture.paths);
	const row = expectDefined(ledger.get(taskId), "precondition: the round is still on the ledger");
	row.state = "active";
	row.reportedDone = false;
	row.plan = previousRoundPlan;
	writeTaskLedger(fixture.paths, ledger);
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);

	const rework = await rt.reworkTask("boss", taskId, "round two: stay on the isolated directory");
	expect(rework.ok, `the R4 rework must be accepted: ${rework.message}`).toBe(true);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `R4 must drop the previous checklist like every other branch: ${JSON.stringify(after?.plan)}`).toBeUndefined();
	expect(statusOf(rt, "w1")?.planTotal, "R4 must also drop the persisted status counters").toBeUndefined();
});

it("rework_task: an in-place delivery that fails keeps the plan and its counters", async () => {
	const { fixture, rt, taskId } = activeRoundWithPlan("rework-plan-append-fail");
	rt.pool.insert = async () => {
		throw new Error("member session unavailable");
	};
	rt.pending.set(taskId, runningPending(taskId, true));

	const rework = await rt.reworkTask("m_fix", taskId, "round two: the fix regressed");
	expect(rework.ok, `a body that never landed must be reported as a failure: ${rework.message}`).toBe(false);
	expect(readTaskLedger(fixture.paths).get(taskId)?.plan, "a rework that could not be delivered must keep the checklist").toBeDefined();
	expect(statusOf(rt, "w1")?.planTotal, "the counters must stay while the round did not actually change").toBe(2);
});

it("rework_task: a plan written while the body is in flight survives the rework clear", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-race-new");
	// The member keeps working during the handover and writes a *new* round's checklist: it is the live round's own plan, not the
	// previous one the rework is meant to replace.
	const newPlan: TaskPlanSnapshot = { steps: [{ title: "round two: rewrite the parser", status: "in_progress" }, { title: "add regression tests", status: "pending" }], updatedAt: 9, revision: 4 };
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	rt.pool.insert = async () => {
		writePlanDuringDelivery(fixture.paths, taskId, newPlan);
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: keep the plan you just wrote");
	expect(rework.ok, `the in-place rework must be accepted: ${rework.message}`).toBe(true);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `a plan written during the handover must survive: ${JSON.stringify(after?.plan)}`).toEqual(newPlan);
	expect(rework.message, `the receipt must not claim a cleared checklist: ${rework.message}`).toMatch(/kept/);
	expect(statusOf(rt, "w1")?.planTotal, "the counters must follow the surviving plan").toBe(2);
});

it("rework_task: an in-place append keeps a plan written while the body is in flight", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-race-append");
	// Stage the live round inside its worktree: the rework then appends in place (R5), whose single accepted-text transaction also carries the clear.
	poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
	const newPlan: TaskPlanSnapshot = { steps: [{ title: "round two: the plan I just wrote", status: "in_progress" }, { title: "wrap up", status: "pending" }], updatedAt: 9, revision: 4 };
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	rt.pool.insert = async () => {
		writePlanDuringDelivery(fixture.paths, taskId, newPlan);
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: append only");
	expect(rework.ok, `the in-place append must be accepted: ${rework.message}`).toBe(true);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `the append path must not delete a plan written during the handover: ${JSON.stringify(after?.plan)}`).toEqual(newPlan);
});

it("rework_task: the same checklist content in a new round is still kept", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-race-same");
	// Identical content, but the member's rewrite bumped `revision`/`updatedAt`: a new round, so it must not be treated as the old one.
	const rewrittenPlan: TaskPlanSnapshot = { ...previousRoundPlan, updatedAt: 9, revision: previousRoundPlan.revision + 1 };
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	rt.pool.insert = async () => {
		writePlanDuringDelivery(fixture.paths, taskId, rewrittenPlan);
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: same steps, new round");
	expect(rework.ok, `the in-place rework must be accepted: ${rework.message}`).toBe(true);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `a same-content rewrite in a new round must survive: ${JSON.stringify(after?.plan)}`).toEqual(rewrittenPlan);
});

it("rework_task: a cleaning transaction that never persisted is reported, not claimed as cleared", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-clear-unpersisted");
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
	let failNextClear = false;
	rt.tasks.mutateAssignedTasks = ((mutate, options) => {
		if (failNextClear) {
			failNextClear = false;
			return { applied: false, reason: "write" } as never;
		}
		return realMutate(mutate, options);
	}) as typeof rt.tasks.mutateAssignedTasks;
	rt.pool.insert = async () => {
		// Delivery succeeded, so the clearing transaction is the very next ledger write; make it fail at the disk.
		failNextClear = true;
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: the ledger is busy when cleaning");
	expect(rework.ok, `the delivered rework must still be reported as sent: ${rework.message}`).toBe(true);
	expect(rework.message, `an unpersisted clear must be stated, never claimed: ${rework.message}`).toMatch(/not be cleared|not cleared/);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `a failed clearing write must leave the old checklist in place: ${JSON.stringify(after?.plan)}`).toEqual(previousRoundPlan);
	expect(statusOf(rt, "w1")?.planTotal, "the counters must stay consistent with the retained plan").toBe(2);
});

it("rework_task: the same checklist content in a new round after a clear is still kept", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-aba");
	// A legacy-shaped round whose revision is already 1: after the clear the same steps are written again as revision 1 too,
	// so content and revision are identical to the snapshot and only a per-write identity can tell the two rounds apart.
	writePlanDuringDelivery(fixture.paths, taskId, { ...previousRoundPlan, revision: 1 });
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	rt.pool.insert = async () => {
		// The member really clears and rewrites its checklist during the handover: `revision` restarts at 1.
		const cleared = rt.updatePlan("w1", { taskId, steps: [] });
		expect(cleared.ok, `precondition: the member clears its checklist: ${cleared.message}`).toBe(true);
		const rewritten = rt.updatePlan("w1", { taskId, steps: previousRoundPlan.steps.map((step) => ({ ...step })) });
		expect(rewritten.ok, `precondition: the member rewrites the same steps: ${rewritten.message}`).toBe(true);
		expect(rewritten.ok && rewritten.plan?.revision, "precondition: the rewrite is revision 1 again").toBe(1);
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: the same steps as the cleared round");
	expect(rework.ok, `the in-place rework must be accepted: ${rework.message}`).toBe(true);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan?.steps, `a same-content, revision-restarted rewrite must survive: ${JSON.stringify(after?.plan)}`).toEqual(previousRoundPlan.steps);
	expect(rework.message, `the receipt must state that the checklist was kept: ${rework.message}`).toMatch(/kept/);
});

it("rework_task: an accepted-text transaction that fails after its callback still reports the plan as uncleared", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-clear-backfill");
	poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
	let failAfterCallback = false;
	rt.tasks.mutateAssignedTasks = ((mutate, options) => {
		if (!failAfterCallback) return realMutate(mutate, options);
		failAfterCallback = false;
		// The callback really runs on a throwaway copy (it marks the old checklist as dropped), then the disk write fails: nothing persisted.
		mutate(structuredClone(readTaskLedger(fixture.paths)), () => {});
		return { applied: false, reason: "write" } as never;
	}) as typeof rt.tasks.mutateAssignedTasks;
	rt.pool.insert = async () => {
		// Delivery succeeded, so the accepted-text transaction is the very next ledger write; make it fail after its callback ran.
		failAfterCallback = true;
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: the accepted-text write fails");
	expect(rework.ok, `the delivered rework must still be reported as sent: ${rework.message}`).toBe(true);
	expect(rework.message, `a clear that never persisted must be stated, never claimed: ${rework.message}`).toMatch(/could not be cleared/);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `the failed write must leave the old checklist in place: ${JSON.stringify(after?.plan)}`).toEqual(previousRoundPlan);
	expect(statusOf(rt, "w1")?.planTotal, "the counters must stay consistent with the retained plan").toBe(2);
});

it("rework_task: a concurrent registration conflict keeps the previous checklist", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-cas-conflict");
	poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	rt.pool.insert = async () => {
		// Another front-end registers a different accepted requirement while this body is in flight: this write must lose the CAS.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "precondition: the row exists while the body is in flight");
		row.lastReworkText = "another accepted requirement registered first";
		writeTaskLedger(fixture.paths, ledger);
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, "round two: this round loses the registration race");
	expect(rework.ok, `the delivered rework must still be reported as sent: ${rework.message}`).toBe(true);
	expect(rework.message, `the receipt must state the write-back conflict: ${rework.message}`).toMatch(/not registered/);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `a losing CAS must never delete the checklist: ${JSON.stringify(after?.plan)}`).toEqual(previousRoundPlan);
	expect(statusOf(rt, "w1")?.planTotal, "the counters must stay consistent with the retained plan").toBe(2);
});

it("rework_task: an already-registered identical requirement keeps the previous checklist", async () => {
	const { fixture, rt, taskId, wtRec } = await stagedIsolatedReapply("rework-plan-cas-unchanged");
	const sameText = "round two: the same requirement registered first";
	poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	rt.pool.insert = async () => {
		// Another front-end already registered this very requirement while the body was in flight: nothing left to write, nothing to clear.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "precondition: the row exists while the body is in flight");
		row.lastReworkText = sameText;
		writeTaskLedger(fixture.paths, ledger);
		return "delivery-1";
	};
	const rework = await rt.reworkTask("boss", taskId, sameText);
	expect(rework.ok, `the delivered rework must still be reported as sent: ${rework.message}`).toBe(true);
	expect(rework.message, `an unchanged registration must not be reported as a conflict: ${rework.message}`).not.toMatch(/not registered/);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `an unchanged registration must not delete the checklist: ${JSON.stringify(after?.plan)}`).toEqual(previousRoundPlan);
});

it("runtime restore: a boss checklist restore advances the per-row write identity", async () => {
	const fixture = freshGitProject("rework-plan-restore-epoch");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-restore-epoch", deliverToBoss: () => {} }));
	stubPool(rt);
	const taskId = "t-boss-restore";
	seedLedger(fixture.paths, [{ taskId, target: "boss", state: "active", text: "root task", plan: { ...previousRoundPlan, revision: 1 } }]);
	rt.tasks.reloadAssignedTasks();
	const restored = { ...previousRoundPlan, revision: 1 };
	const epochOf = () => (readTaskLedger(fixture.paths).get(taskId) as unknown as { planEpoch?: number } | undefined)?.planEpoch;
	rt.restoreBossBranchPlan({ taskId, task: taskId, bossPlan: restored });
	expect(epochOf(), "a real plan write must stamp the write identity").toBe(1);
	rt.restoreBossBranchPlan({ taskId, task: taskId, bossPlan: restored });
	expect(epochOf(), "an identical restore must still advance the identity, so a stale snapshot can never match again").toBe(2);
	expect(readTaskLedger(fixture.paths).get(taskId)?.plan?.steps, "the restored checklist itself must stay intact").toEqual(previousRoundPlan.steps);
});

it("rework_task: an in-place rework inside the same worktree clears the plan once the body was delivered", async () => {
	const fixture = freshGitProject("rework-plan-wt-append");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-wt-append", deliverToBoss: () => {} }));
	stubPool(rt);
	const created = await rt.createTask("w1", "Isolated order that keeps its directory", undefined, undefined, { isolate: true });
	const taskId = created.taskId;
	await rt.settlePending(5000);
	const wtRec = expectDefined(rt.worktreeOf(taskId), "precondition: an isolated task leaves a worktree behind");
	// Stage the live round *inside* its worktree: the rework then appends in place instead of switching directories (R5, not R4).
	poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
	rt.pending.delete(taskId);
	const ledger = readTaskLedger(fixture.paths);
	const row = expectDefined(ledger.get(taskId), "precondition: the round is still on the ledger");
	row.state = "active";
	row.reportedDone = false;
	row.plan = previousRoundPlan;
	writeTaskLedger(fixture.paths, ledger);
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);

	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	const rework = await rt.reworkTask("boss", taskId, "round two: keep going in the worktree");
	expect(rework.ok, `the in-place worktree rework must be accepted: ${rework.message}`).toBe(true);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `a delivered in-place rework must clear the previous checklist: ${JSON.stringify(after?.plan)}`).toBeUndefined();
	expect(statusOf(rt, "w1")?.planTotal, "the delivered in-place rework must clear the persisted counters").toBeUndefined();
});

/** An isolated `active` round whose member sits back in its main directory (R4), with the worktree kept and the counters seeded. */
async function stagedIsolatedReapply(label: string) {
	const fixture = freshGitProject(label);
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: `sess-${label}`, deliverToBoss: () => {} }));
	stubPool(rt);
	const created = await rt.createTask("w1", "Isolated order that gets a rework", undefined, undefined, { isolate: true });
	const taskId = created.taskId;
	await rt.settlePending(5000);
	const wtRec = expectDefined(rt.worktreeOf(taskId), "precondition: an isolated task leaves a worktree behind");
	rt.pending.delete(taskId);
	const ledger = readTaskLedger(fixture.paths);
	const row = expectDefined(ledger.get(taskId), "precondition: the round is still on the ledger");
	row.state = "active";
	row.reportedDone = false;
	row.plan = previousRoundPlan;
	writeTaskLedger(fixture.paths, ledger);
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);
	return { fixture, rt, taskId, wtRec };
}

/** Overwrite the ledger row's `plan` the way a member session's own `plan` call would, while the rework body is in flight. */
function writePlanDuringDelivery(paths: Parameters<typeof readTaskLedger>[0], taskId: string, plan: TaskPlanSnapshot) {
	const ledger = readTaskLedger(paths);
	const row = expectDefined(ledger.get(taskId), "precondition: the row exists while the body is in flight");
	row.plan = plan;
	writeTaskLedger(paths, ledger);
}

it("rework_task: a worktree round whose in-place delivery fails keeps the plan and its counters", async () => {
	const fixture = freshGitProject("rework-plan-wt-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-wt-fail", deliverToBoss: () => {} }));
	stubPool(rt);
	const created = await rt.createTask("w1", "Isolated order that stays isolated", undefined, undefined, { isolate: true });
	const taskId = created.taskId;
	await rt.settlePending(5000);
	const wtRec = expectDefined(rt.worktreeOf(taskId), "precondition: an isolated task leaves a worktree behind");
	expect(rt.pool.memberDir("w1"), "precondition: the member is back in its main directory").not.toBe(wtRec.path);
	rt.pending.delete(taskId);
	const ledger = readTaskLedger(fixture.paths);
	const row = expectDefined(ledger.get(taskId), "precondition: the round is still on the ledger");
	row.state = "active";
	row.reportedDone = false;
	row.plan = previousRoundPlan;
	writeTaskLedger(fixture.paths, ledger);
	rt.tasks.reloadAssignedTasks();
	rt.refreshMemberPlanStatus("w1");
	expect(statusOf(rt, "w1")?.planTotal, "precondition: counters seeded from the ledger plan").toBe(2);

	// A round already running in that worktree with its directory ready => the rework has to append in place (`join`), so the
	// failure injection below happens *after* the activation transaction committed.
	rt.pending.set(taskId, { ...runningPending(taskId, true), assigner: "boss", sender: "boss", reworkWorktree: wtRec });
	let insertAttempts = 0;
	rt.pool.insert = async () => {
		insertAttempts += 1;
		throw new Error("member session unavailable");
	};

	const rework = await rt.reworkTask("boss", taskId, "round two: stay on the isolated directory");
	expect(insertAttempts, "the failure must come from the real handover attempt, not from an ownership refusal before it").toBe(1);
	expect(rework.message, `the failure must be reported as a delivery failure: ${rework.message}`).toMatch(/could not be delivered/);
	expect(rework.ok, `a body that never landed must be reported as a failure: ${rework.message}`).toBe(false);
	const after = readTaskLedger(fixture.paths).get(taskId);
	expect(after?.plan, `a failed worktree delivery must keep the previous checklist: ${JSON.stringify(after?.plan)}`).toEqual(previousRoundPlan);
	expect(statusOf(rt, "w1")?.planTotal, "the counters must stay while the delivery never landed").toBe(2);
});

it("rework_task: the append-only schedule path clears the plan only after the round was handed over", async () => {
	const { fixture, rt, taskId } = activeRoundWithPlan("rework-plan-append-schedule");
	rt.pending.set(taskId, runningPending(taskId, false));

	const rework = await rt.reworkTask("m_fix", taskId, "round two: the fix regressed");
	expect(rework.ok, `the scheduled rework must be accepted: ${rework.message}`).toBe(true);
	expect(rt.pending.get(taskId)?.reworkPrompt, "the body must merge into the pending round").toContain("round two: the fix regressed");
	const row = readTaskLedger(fixture.paths).get(taskId);
	expect(row?.plan, `the scheduled round must drop the previous checklist: ${JSON.stringify(row?.plan)}`).toBeUndefined();
	expect(statusOf(rt, "w1")?.planTotal, "the scheduled round must drop the persisted status counters").toBeUndefined();
});
