import { expect, it } from "vitest";
import { buildSampleTeam, deferred, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load0 from "../../src/extension/plan-entry.ts";
import * as __load1 from "../../src/project/lock.ts";
import * as __load3 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { notesFile } from "../../src/project/paths.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/r2-1-cross-foreground-cancel: a cross-front desk cancel of a running task should be rejected; if the row was removed elsewhere the original round's settlement must not overwrite the report or emit a receipt", async () => {
	// A) Two persistent front desks (different sessionIds): with A running, B's cancel attempt must be rejected rather than falsely reported as success
	const dir1 = mkdtempSync(join(tmpdir(), "steward-r2-1a-"));
	try {
		buildSampleTeam(dir1);
		const holdA = deferred<void>();
		const enteredA = deferred<void>();
		const rtA: TestRuntime = rtOf(new StewardRuntime({ cwd: dir1, sessionId: "sess-r2-a", deliverToBoss: () => {} }));
		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir1, sessionId: "sess-r2-b", deliverToBoss: () => {} }));
		rtA.pool.runTask = async () => {
			enteredA.resolve();
			await holdA.promise;
			return { status: "done", text: "A finished normally" };
		};
		const t1 = await rtA.createTask("w1", "front desk A's running task");
		await enteredA.promise;

		const cancelFromB = await rtB.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "B tries a cross-front cancel" });
		expect(!cancelFromB.ok && cancelFromB.message.includes("another live front-end session"), `a live cross-front desk cancel should be rejected: ${JSON.stringify(cancelFromB)}`).toBeTruthy();
		expect(rtA.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId), "a rejected cancel must not corrupt the ledger").toBeTruthy();

		holdA.resolve();
		await rtA.settlePending(2000);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// B) Two one-shot front desks without sessionId: once B has cancelled early and written a failed report, A's completion must not overwrite the report as done nor send an extra receipt
	const dir2 = mkdtempSync(join(tmpdir(), "steward-r2-1b-"));
	try {
		buildSampleTeam(dir2);
		const bossMsgsA: string[] = [];
		const holdA = deferred<void>();
		const enteredA = deferred<void>();
		const rtA: TestRuntime = rtOf(new StewardRuntime({ cwd: dir2, deliverToBoss: (text: string) => {
				bossMsgsA.push(text);
			} }));
		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir2, deliverToBoss: () => {} }));
		rtB.pool.say = async () => {};
		rtB.pool.insert = async () => "";
		rtA.pool.runTask = async () => {
			enteredA.resolve();
			await holdA.promise;
			return { status: "done", text: "A's late completion body" };
		};
		const t2 = await rtA.createTask("w1", "one-shot session task");
		await enteredA.promise;

		const cancelledByB = await rtB.finishTask("boss", t2.taskId, { outcome: "cancelled", summary: "B cancelled" });
		expect(cancelledByB.ok, `B's cancel should succeed：${JSON.stringify(cancelledByB)}`).toBeTruthy();
		const reportAfterCancel = readFileSync(t2.reportPath, "utf8");
		expect(reportAfterCancel.includes("- status: failed") && reportAfterCancel.includes("error: cancelled"), `the cancel report should be failed: \n${reportAfterCancel}`).toBeTruthy();

		// Release A's original round: it must not overwrite failed with done, nor send a receipt to boss.
		holdA.resolve();
		await rtA.settlePending(2000);
		const reportAfterA = readFileSync(t2.reportPath, "utf8");
		expect(reportAfterA.includes("- status: failed") && !reportAfterA.includes("A's late completion body"), `A's late settlement must not overwrite the cancelled report：\n${reportAfterA}`).toBeTruthy();
		expect(bossMsgsA.length, `A must not emit a completion receipt for the cancelled task：${JSON.stringify(bossMsgsA)}`).toBe(0);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

it("task-model/r2-2-branch-switch-plan-immutability: after advancing a plan step and switching back to the old branch, the PlanEntry deep copy is immutable and rolls back accurately", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { writePlanEntry, readPlanEntry } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-2-"));
	try {
		buildSampleTeam(dir);
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType: string, data?: unknown) => sm.appendCustomEntry(customType, data) };
		const fakeCtx = { sessionManager: sm };

		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const rootTask = await rt.createTask("boss", "branch rollback immutability check");
		rt.updatePlan("boss", {
			note: "phase one",
			steps: [
				{ title: "step one", status: "in_progress" },
				{ title: "step two", status: "pending" },
			],
		});
		const snapV1 = rt.bossActivePlan()!.plan;
		writePlanEntry(fakePi as unknown as ExtensionAPI, { taskId: rootTask.taskId, task: rt.currentTask, bossPlan: snapV1 });
		const leafBeforeDone = sm.getLeafId();
		expect(leafBeforeDone, "the first plan write should leave a session leaf").toBeTruthy();

		// Try to tamper with the caller's reference in place: the session entry snapshot must not be polluted
		snapV1!.steps[0]!.status = "done";

		// Advance to step two and write a record for the new branch
		rt.updatePlan("boss", {
			note: "phase two",
			steps: [
				{ title: "step one", status: "done" },
				{ title: "step two", status: "in_progress" },
			],
		});
		writePlanEntry(fakePi as unknown as ExtensionAPI, { taskId: rootTask.taskId, task: rt.currentTask, bossPlan: rt.bossActivePlan()?.plan ?? null });
		expect(rt.bossActivePlan()?.plan.steps[1]!.status, "the new branch cursor should point at step two").toBe("in_progress");

		// Switch back to the old branch from before completion and restore
		sm.branch(leafBeforeDone!);
		const restored = readPlanEntry(fakeCtx as unknown as ExtensionContext);
		expect(restored?.bossPlan, "switching back should reload the old plan snapshot").toBeTruthy();
		expect(restored!.bossPlan!.steps[0]!.status, `the old branch's step-1 must never be mutated to done in place：${JSON.stringify(restored!.bossPlan!.steps)}`).toBe("in_progress");
		rt.restoreBossBranchPlan(restored!);
		expect(rt.bossActivePlan()?.plan.steps[0]!.status === "in_progress" && rt.bossActivePlan()?.plan.note === "phase one", "after restore the ledger is back to the old branch snapshot").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-2-per-task-plan-isolation: a role with parallel tasks must pass taskId explicitly, and each task's plan stays isolated", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-2-multi-plan-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.pool.runTask = () => new Promise(() => {});
		const tA = await rt.createTask("m_fix", "fix module A");
		const tB = await rt.createTask("m_fix", "fix module B");

		// m_fix holds two active tasks: calling updatePlan without taskId must be rejected with a hint to name one explicitly
		const ambiguous = rt.updatePlan("m_fix", {
			steps: [
				{ title: "breakdown", status: "in_progress" },
				{ title: "aggregate", status: "pending" },
			],
		});
		expect(!ambiguous.ok && ambiguous.message.includes(tA.taskId) && ambiguous.message.includes(tB.taskId), `omitting taskId with multiple active tasks should be rejected：${JSON.stringify(ambiguous)}`).toBeTruthy();

		const planA = rt.updatePlan("m_fix", {
			taskId: tA.taskId,
			note: "A plan",
			steps: [
				{ title: "A-1", status: "in_progress" },
				{ title: "A-2", status: "pending" },
			],
		});
		const planB = rt.updatePlan("m_fix", {
			taskId: tB.taskId,
			note: "B plan",
			steps: [
				{ title: "B-1", status: "done" },
				{ title: "B-2", status: "in_progress" },
			],
		});
		expect(planA.ok && planB.ok, "with explicit taskId both tasks keep independent plans").toBeTruthy();
		expect(rt.getTaskText({ taskId: tA.taskId }).includes("A-1") && !rt.getTaskText({ taskId: tA.taskId }).includes("B-1"), "the two tasks' plans do not overwrite each other").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-3-finish-task-lock-conflict: on a project-lock conflict closing must error without writing the acceptance report, and after restart it stays pending_review", async () => {
	const { acquireProjectLock } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-3-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-3", deliverToBoss: () => {} }));
		rt1.pool.runTask = async () => ({ status: "done", text: "first-round draft" });
		const t1 = await rt1.createTask("w1", "fix task");
		await rt1.settlePending(2000);
		expect(rt1.assignedTasksOf("w1")[0]?.state, "t1 should enter pending_review").toBe("pending_review");

		// Hold the project state lock to simulate a cross-process SQLite lock conflict
		const releaseLock = acquireProjectLock(join(paths.locks, "state.sqlite"), "exclusive");
		try {
			const res = await rt1.finishTask("boss", t1.taskId, { outcome: "done", summary: "acceptance conclusion during the lock conflict" });
			expect(!res.ok && res.message.includes("could not write the task ledger"), `closing must fail during a lock conflict：${JSON.stringify(res)}`).toBeTruthy();
		} finally {
			releaseLock();
		}
		expect(rt1.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId && r.state === "pending_review"), "a failure must not drop the task from the in-memory ledger early").toBeTruthy();
		expect(!readFileSync(t1.reportPath, "utf8").includes("acceptance conclusion during the lock conflict"), "a lock-conflict failure must not write the acceptance conclusion into the report").toBeTruthy();
		await rt1.stopAndWait();

		// Restart after the lock is released; closing still works normally
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-3", deliverToBoss: () => {} }));
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		const fin = await rt2.finishTask("boss", t1.taskId, { outcome: "done", summary: "accepted after the lock was released" });
		expect(fin.ok, `closing should succeed once the lock is released：${JSON.stringify(fin)}`).toBeTruthy();
		expect(rt2.assignedTasksOf("w1").length, "a successful close should remove the task").toBe(0);
		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-5-truncated-goal-get-task: when a new task's overlong goal is truncated before a draft exists, get_task() should return the full goal text", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const tailMarker = "final key requirement: keep every compatible interface and emit a rollback script";
		const longGoal = `${"background context and details.".repeat(30)}${tailMarker}`;
		rt.setTask(longGoal);

		const state = rt.stewardState()?.state ?? "";
		expect(state.includes("full goal: get_task()") && !state.includes(tailMarker), `the overlong goal should be truncated in [GOAL] with a get_task() hint：\n${state}`).toBeTruthy();
		const full = rt.getTaskText();
		expect(full.includes("[GOAL]") && full.includes(tailMarker), `get_task() must return the full goal while no draft exists：\n${full}`).toBeTruthy();
		const byGoalId = rt.getTaskText({ taskId: "goal" });
		expect(byGoalId.includes(tailMarker), `get_task({ taskId: "goal" }) should also return the full goal：\n${byGoalId}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/empty-body: empty or whitespace-only bodies must not create tasks or write notes, and non-empty bodies persist verbatim", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-empty-body-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.start();
		const ledgerCount = () => rt.assignedTasksOf("w1").length;
		const diskTaskIds = () => {
			if (!existsSync(paths.tasks)) return [];
			return (JSON.parse(readFileSync(paths.tasks, "utf8")) as { tasks: Array<{ taskId: string }> }).tasks.map((t) => t.taskId);
		};

		// 1) boss dispatch with a whitespace-only body: must be rejected readably, with zero new ledger and tasks.json rows.
		const before = ledgerCount();
		let rejected = "";
		try {
			await rt.createTask("w1", "   ");
		} catch (error) {
			rejected = (error as Error).message;
		}
		expect(rejected.includes("task text cannot be empty"), `a blank body should be rejected with a readable error , actual ${JSON.stringify(rejected)}`).toBeTruthy();
		expect(ledgerCount(), `a blank body must not enter the ledger, actual ${before} -> ${ledgerCount()}`).toBe(before);
		expect(diskTaskIds().length, `a blank body must not persist, actual ${JSON.stringify(diskTaskIds())}`).toBe(0);

		// 2) The focused-member direct-chat entry point goes through the same validation.
		rt.focusOn("w1");
		let sayRejected = "";
		try {
			await rt.sayFocused("\t  \n");
		} catch (error) {
			sayRejected = (error as Error).message;
		}
		expect(sayRejected.includes("task text cannot be empty"), `sayFocused with a blank body should be rejected , actual ${JSON.stringify(sayRejected)}`).toBeTruthy();
		expect(ledgerCount(), `sayFocused a blank body must not enter the ledger, actual ${before} -> ${ledgerCount()}`).toBe(before);
		expect(diskTaskIds().length, `sayFocused a blank body must not persist, actual ${JSON.stringify(diskTaskIds())}`).toBe(0);

		// 3) A whitespace-only note writes nothing, overwrites nothing, and creates no empty file.
		let noteRejected = "";
		try {
			rt.writeNotes("w1", "   ");
		} catch (error) {
			noteRejected = (error as Error).message;
		}
		expect(noteRejected.includes("note content cannot be empty"), `a blank note should be rejected , actual ${JSON.stringify(noteRejected)}`).toBeTruthy();
		const notePath = notesFile(paths, "w1");
		expect(!existsSync(notePath), `a blank note must not create a file：${notePath}`).toBeTruthy();
		rt.writeNotes("w1", "handover note: start with src/index.ts");
		expect(readFileSync(notePath, "utf8"), "a normal note should persist verbatim").toBe("handover note: start with src/index.ts");
		try {
			rt.writeNotes("w1", "  \n \t ");
		} catch {
			// The rejection copy is already asserted; this only verifies nothing was overwritten.
		}
		expect(readFileSync(notePath, "utf8"), `a blank note must not overwrite existing content, actual ${JSON.stringify(readFileSync(notePath, "utf8"))}`).toBe("handover note: start with src/index.ts");

		// 4) Control: leading/trailing whitespace with non-empty content is still accepted and the persisted body equals the input byte for byte.
		const body = "  edit A  boundary tests  ";
		const task = await rt.createTask("w1", body);
		const stored = rt.assignedTasksOf("w1").find((t) => t.taskId === task.taskId);
		expect(task.taskId !== undefined && stored !== undefined, "a non-empty body should create a task").toBeTruthy();
		expect(stored!.text, `the persisted body must stay verbatim (no trim), actual ${JSON.stringify(stored?.text)}`).toBe(body);
		expect(diskTaskIds().includes(task.taskId), "a non-empty body should enter the task ledger").toBeTruthy();

		// 5) Blank body + dispatch contract: the contract must not "rescue" a blank body into a task. `formatTaskBrief()` produces a non-empty payload
		//    as soon as one contract field exists, so the emptiness check must come before assembling it. Both entry points, boss dispatch and
		//    member delegation, must reject it with zero new ledger and tasks.json rows; a legitimate body's contract is still assembled in full.
		const beforeBrief = ledgerCount();
		const idsBefore = diskTaskIds();
		const blankBrief = {
			files: ["src/index.ts"],
			context: "verified the entry point is createTask",
			boundaries: "only touch src/workflow/runtime.ts",
			verify: "pnpm unit",
		};
		for (const blank of ["   ", "\t\n", " \n\t "]) {
			let briefRejected = "";
			try {
				await rt.createTask("w1", blank, undefined, undefined, blankBrief);
			} catch (error) {
				briefRejected = (error as Error).message;
			}
			expect(briefRejected.includes("task text cannot be empty"), `a blank body with a contract must be rejected , actual ${JSON.stringify(briefRejected)} , got ${JSON.stringify(blank)}`).toBeTruthy();
			expect(ledgerCount(), `a blank body with a contract must not enter the ledger, actual ${beforeBrief} -> ${ledgerCount()}`).toBe(beforeBrief);
			expect(JSON.stringify(diskTaskIds()), `a blank body with a contract must not persist, actual ${JSON.stringify(diskTaskIds())}`).toBe(JSON.stringify(idsBefore));
		}

		// 5b) The member create_wf RPC rejects a blank goal too, creating no task and writing no ledger row.
		const blankRpcRes = await (rt as unknown as {
			handleMemberRpc(member: string, payload: unknown): Promise<{ ok: boolean; text: string }>;
		}).handleMemberRpc("m_fix", { kind: "create_wf", requestId: "wf-blank", generation: 1, goal: "  ", target: "w1", files: blankBrief.files, options: { context: blankBrief.context, boundaries: blankBrief.boundaries, verify: blankBrief.verify } });
		expect(ledgerCount(), `a blank create_wf must not enter the ledger, actual ${beforeBrief} -> ${ledgerCount()}`).toBe(beforeBrief);
		expect(JSON.stringify(diskTaskIds()), `a blank create_wf must not persist, actual ${JSON.stringify(diskTaskIds())}`).toBe(JSON.stringify(idsBefore));
		expect(!blankRpcRes.ok && /goal|empty/i.test(blankRpcRes.text), `a blank create_wf should return a readable error, actual ${JSON.stringify(blankRpcRes)}`).toBeTruthy();

		// 5c) Control: a legitimate body plus a contract — the contract must be assembled in full and the body kept as is.
		const briefTask = await rt.createTask("w1", "fix createTask's empty-check order", undefined, undefined, blankBrief);
		const briefStored = rt.assignedTasksOf("w1").find((t) => t.taskId === briefTask.taskId);
		expect(briefStored, "a valid body with a contract should create a task").not.toBe(undefined);
		expect(briefStored!.text.startsWith("fix createTask's empty-check order"), `the body should stay first, actual ${JSON.stringify(briefStored!.text.slice(0, 40))}`).toBeTruthy();
		for (const line of ["- files: src/index.ts", "- context: verified the entry point is createTask", "- boundaries: only touch src/workflow/runtime.ts", "- verify: pnpm unit"]) {
			expect(briefStored!.text.includes(line), `contract is missing "${line}」：${briefStored!.text}`).toBeTruthy();
		}

		// 6) Note cap and lock: an over-long single note must keep the leading signature; writeNotes and member note prepends share one path lock.
		const { prependBoundedNote, MAX_NOTES_CHARS, notesLockName } = __load3;
		const { ProjectBusyError, acquireProjectLock } = __load1;
		expect(MAX_NOTES_CHARS, "MAX_NOTES_CHARS must be tightened to 4000").toBe(4_000);
		const heading = "[Ash] check entry";
		prependBoundedNote(notePath, `${heading}\n${"A".repeat(MAX_NOTES_CHARS + 500)}`, MAX_NOTES_CHARS, paths.locks);
		const clipped = readFileSync(notePath, "utf8");
		expect(clipped.length, `the note length should be bounded, actual ${clipped.length}`).toBeLessThanOrEqual(MAX_NOTES_CHARS);
		expect(clipped.startsWith(`1. ${heading}`), `an overlong note must keep the leading numbered heading, actual head ${JSON.stringify(clipped.slice(0, 60))}`).toBeTruthy();
		expect(clipped.includes("this note is too long"), "an overlong note should mark the middle as elided").toBeTruthy();
		const release = acquireProjectLock(join(paths.locks, notesLockName(notePath)), "exclusive");
		try {
			let writeError;
			try {
				rt.writeNotes("w1", "boss full overwrite");
			} catch (error) {
				writeError = error;
			}
			expect(writeError instanceof ProjectBusyError, `writeNotes should throw ProjectBusyError when the lock is held, actual ${String(writeError)}`).toBeTruthy();
			let prependError;
			try {
				prependBoundedNote(notePath, "a member prepends one note", MAX_NOTES_CHARS, paths.locks);
			} catch (error) {
				prependError = error;
			}
			expect(prependError instanceof ProjectBusyError, `the member note prepend should throw ProjectBusyError when the lock is held, actual ${String(prependError)}`).toBeTruthy();
		} finally {
			release();
		}
		expect(readFileSync(notePath, "utf8"), "neither path may rewrite the file during a lock conflict").toBe(clipped);
		rt.writeNotes("w1", "new body");
		expect(readFileSync(notePath, "utf8"), "writeNotes should overwrite the whole file").toBe("new body");
		prependBoundedNote(notePath, "prepended tip", MAX_NOTES_CHARS, paths.locks);
		const afterPrepend = readFileSync(notePath, "utf8");
		expect(afterPrepend.startsWith("1. prepended tip\n2. new body"), `prepend should become 1. ahead of existing body: ${JSON.stringify(afterPrepend)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
