import { expect, it, } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load2 from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load1 from "../../src/workflow/task-history.ts";
import * as __load0 from "../../src/workflow/task-store.ts";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/p1-1-concurrent-sync-race: when the first review ends while the second is receiving context, the second must not be settled early and its trigger must not be lost", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p1-1-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-p1-1", deliverToBoss: () => {} }));
		const holdT1 = deferred<void>();
		const enteredT1 = deferred<void>();
		const ctxEnteredT2 = deferred<void>();
		const releaseCtxT2 = deferred<void>();
		const t2RunStarted = deferred<void>();
		const runPrompts: string[] = [];
		const insertPrompts: string[] = [];

		const origSetContext = rt.pool.setContext.bind(rt.pool);
		let blockNextR1Ctx = false;
		rt.pool.setContext = async (name, ctx) => {
			if (name === "r1" && blockNextR1Ctx) {
				blockNextR1Ctx = false;
				ctxEnteredT2.resolve();
				await releaseCtxT2.promise;
			}
			return origSetContext(name, ctx);
		};
		rt.pool.insert = async (_name, text) => {
			insertPrompts.push(text);
			return "";
		};
		let runCount = 0;
		rt.pool.runTask = async (_name, prompt) => {
			runCount += 1;
			runPrompts.push(prompt);
			if (runCount === 1) {
				enteredT1.resolve();
				await holdT1.promise;
				return { status: "done", text: "first review conclusion" };
			}
			t2RunStarted.resolve();
			return { status: "done", text: "second independent review conclusion" };
		};

		const t1 = await rt.createTask("r1", "review task one");
		await enteredT1.promise;

		// The second dispatch gets stuck in syncMemberContext, and at that moment the first one is allowed to finish.
		blockNextR1Ctx = true;
		const t2Promise = rt.createTask("r1", "review task two");
		await ctxEnteredT2.promise;
		holdT1.resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));

		// The first task has finished but the second has not been delivered yet; it must never be settled or reported by mistake on the first one's behalf.
		const t1Rec = rt.assignedTasksOf("r1").find((r) => r.taskId === t1.taskId);
		const t2RecMid = rt.assignedTasksOf("r1").find((r) => r.taskId !== t1.taskId);
		expect(t1Rec?.state, `the first task should already be pending_review: ${JSON.stringify(t1Rec)}`).toBe("pending_review");
		expect(t2RecMid && t2RecMid.state === "active", `the second has not been delivered yet and must not be marked pending_review: ${JSON.stringify(t2RecMid)}`).toBeTruthy();
		expect(!existsSync(t2RecMid!.reportPath), "the second has not been delivered yet, so no report file should be written").toBeTruthy();

		// Release the context push: the second task should automatically run as its own round and write its own report.
		releaseCtxT2.resolve();
		const t2 = await t2Promise;
		await t2RunStarted.promise;
		await rt.settlePending(2000);

		expect(runCount, `the second should really start its own round, runCount=${runCount}`).toBe(2);
		expect(runPrompts[1]?.includes(t2.taskId), `the second's own round should carry its own id: ${JSON.stringify(runPrompts)}`).toBeTruthy();
		expect(insertPrompts.length, `once the first ended nothing should be inserted into the old round: ${JSON.stringify(insertPrompts)}`).toBe(0);
		const report2 = readFileSync(t2.reportPath, "utf8");
		expect(report2.includes("second independent review conclusion") && !report2.includes("first review conclusion"), `the second report should contain only its own conclusion:\n${report2}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p1-2-multi-foreground-ledger: two front desks dispatching concurrently must not overwrite each other's assigned-tasks.json, and after a restart closing works normally", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p1-2-"));
	try {
		buildSampleTeam(dir);
		// Both front desks start at the same time (both see an empty ledger at startup).
		const rtA: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-fg-a", deliverToBoss: () => {} }));
		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-fg-b", deliverToBoss: () => {} }));
		rtA.pool.runTask = async () => ({ status: "done", text: "front desk A finished" });
		rtB.pool.runTask = async () => ({ status: "done", text: "front desk B finished" });

		// Front desk A dispatches to w1 and the task enters pending_review.
		const tA = await rtA.createTask("w1", "front-desk A task");
		await rtA.settlePending(2000);
		expect(rtA.assignedTasksOf("w1").some((r) => r.taskId === tA.taskId && r.state === "pending_review"), "front desk A's task should be pending_review").toBeTruthy();

		// Front desk B (which has no tA in memory) dispatches to w2 and completes: it must not overwrite front desk A's record.
		const tB = await rtB.createTask("w2", "front-desk B task");
		await rtB.settlePending(2000);

		await rtA.stopAndWait();
		// Reopen front desk A: tA is still visible and can be closed with finish_task, without damaging front desk B's tB.
		const rtA2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-fg-a", deliverToBoss: () => {} }));
		rtA2.pool.say = async () => {};
		rtA2.pool.insert = async () => "";
		const restoredA = rtA2.assignedTasksOf("w1");
		expect(restoredA.some((r) => r.taskId === tA.taskId && r.state === "pending_review"), `after reopening A, tA should still be in the ledger: ${JSON.stringify(restoredA)}`).toBeTruthy();
		const finA = await rtA2.finishTask("boss", tA.taskId, { outcome: "done", summary: "A accepted" });
		expect(finA.ok, `after reopening A, tA should close normally: ${JSON.stringify(finA)}`).toBeTruthy();

		// Front desk B's tB must be intact.
		const remainB = rtB.assignedTasksOf("w2");
		expect(remainB.length === 1 && remainB[0]!.taskId === tB.taskId && remainB[0]!.state === "pending_review", `after A closes it must not overwrite B's pending_review task: ${JSON.stringify(remainB)}`).toBeTruthy();
		await rtA2.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/finish-race-claim: when another front desk already removed the ledger row and no report is on disk yet, this front desk's close must fail explicitly without writing history or a report", async () => {
	// Replay A's window from the boss double-PID probe: after A dispatches through the real entry point it only holds a **local in-flight** task (pending),
	// while the on-disk ledger row has already been deleted by B and B's report has not landed yet. Then both `record === undefined && !existsSync(reportPath)` hold,
	// so "does the report file exist" is no reliable criterion at all — the previous version returned ok=true right here and history became [loser A, winner B].
	// The window is replayed with "disk state" rather than scheduling: after B really closes the task its report is deleted, leaving exactly that instant's state on disk,
	// independent of inter-process jitter, while the preconditions match the real double-process window item by item.
	const dir = mkdtempSync(join(tmpdir(), "steward-finish-race-claim-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const { readTaskLedger } = __load0;
		const { readTaskHistory } = __load1;
		const { reportFile } = __load2;
		const taskId = "t-race-claim";
		const reportPath = reportFile(paths, taskId);

		// A: the member round hangs on the gate -> only a local in-flight task, never settled into pending_review.
		const holdA = deferred<void>();
		const enteredA = deferred<void>();
		const rtA: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-race-a", deliverToBoss: () => {} }));
		rtA.pool.say = async () => {};
		rtA.pool.insert = async () => "";
		rtA.pool.runTask = async () => {
			enteredA.resolve();
			await holdA.promise;
			return { status: "done", text: "A's late completion body" };
		};
		// Not awaited: the round hangs on the gate, so A is the side with "a local in-flight task whose round has not ended".
		const runA = rtA.executeTask(taskId, "w1", "A's in-flight task", reportPath);
		await enteredA.promise;
		expect(readTaskLedger(paths).has(taskId), "after A dispatches the ledger should hold one row").toBeTruthy();

		// B: another front desk really closes the task (deletes the ledger row + writes the report + writes history).
		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-race-b", deliverToBoss: () => {} }));
		rtB.pool.say = async () => {};
		rtB.pool.insert = async () => "";
		const win = await rtB.finishTask("boss", taskId, { outcome: "done", summary: "B winner" });
		expect(win.ok, `B should close first: ${JSON.stringify(win)}`).toBeTruthy();
		expect(!readTaskLedger(paths).has(taskId), "after B closes the task must be gone from the ledger").toBeTruthy();

		// The other half of the window: between B deleting the ledger row and writing the report — the report is not on disk yet.
		rmSync(reportPath, { force: true });
		expect(!existsSync(reportPath), "the fixture should reproduce the \"B has not written a report yet\" window").toBeTruthy();

		const a = await rtA.finishTask("boss", taskId, { outcome: "done", summary: "A loser" });
		expect(a.ok, `after the ledger row was removed A must fail explicitly, never succeed twice: ${JSON.stringify(a)}`).toBe(false);
		expect(/already settled or cancelled by another front-end/.test(a.message), `A's failure text should say another front desk already closed it: ${a.message}`).toBeTruthy();
		const rows = readTaskHistory(paths).filter((r) => r.taskId === taskId);
		expect(rows.length === 1 && rows[0]!.summary === "B winner", `history must hold exactly one row owned by B: ${JSON.stringify(rows.map((r) => r.summary))}`).toBeTruthy();
		expect(!existsSync(reportPath), "A must not write a report for B: a missing report in the window must not be filled with a loser report").toBeTruthy();

		// Another slice of the window: the report was already written by B and the ledger row is gone. A must fail here too — and must not judge credit theft by "is the report there".
		mkdirSync(join(paths.root, "deliverables"), { recursive: true });
		writeFileSync(reportPath, "# report written by B\n\nB winner\n", "utf8");
		const a2 = await rtA.finishTask("boss", taskId, { outcome: "done", summary: "A loser 2" });
		expect(a2.ok === false && /already settled or cancelled by another front-end/.test(a2.message), `even with the report on disk A must fail explicitly: ${JSON.stringify(a2)}`).toBeTruthy();
		const rows2 = readTaskHistory(paths).filter((r) => r.taskId === taskId);
		expect(rows2.length === 1 && rows2[0]!.summary === "B winner", `A's second attempt must not write history either: ${JSON.stringify(rows2.map((r) => r.summary))}`).toBeTruthy();

		holdA.resolve();
		await runA.catch(() => {});
		await rtA.settlePending(2000);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p1-3-multi-worktree-rework-target: with multiple isolated tasks on one member, the taskId in talk precisely activates and switches into the matching worktree", async () => {
	const dir = initGitRepo("steward-p1-3-");
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-p1-3", deliverToBoss: () => {} }));
		const observed: Array<{ round: number; memberDir: string | undefined; prompt: string }> = [];
		let round = 0;
		rt.pool.runTask = async (name, prompt) => {
			round += 1;
			const memberDir = rt.pool.memberDir(name);
			observed.push({ round, memberDir, prompt });
			const targetDir = memberDir ?? dir;
			writeFileSync(join(targetDir, `round${round}.txt`), `r${round}\n`, "utf8");
			return { status: "done", text: `round ${round} complete` };
		};

		// Dispatch two isolated tasks in a row to the same w1; both enter pending_review.
		const t1 = await rt.createTask("w1", "isolated task 1", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const t2 = await rt.createTask("w1", "isolated task 2", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt1 = rt.worktreeOf(t1.taskId);
		const wt2 = rt.worktreeOf(t2.taskId);
		expect(wt1 && wt2 && wt1!.path !== wt2!.path, "the two tasks should each own an independent worktree").toBeTruthy();

		// 1) A pure talk (even without taskId or a body mention) never triggers rework by mistake; both tasks stay pending_review.
		const talkInserts = [];
		rt.pool.insert = async (name, text) => {
			talkInserts.push({ name, text });
			return "";
		};
		const pureTalk = await rt.sendTalk("boss", "w1", "quick question: which branches did the boundary tests cover?");
		expect(pureTalk.ok, `a pure talk asking a factual question should succeed: ${JSON.stringify(pureTalk)}`).toBeTruthy();
		expect(talkInserts.length === 1 && observed.length === 2, "pure talk must not trigger a new rework round").toBeTruthy();
		expect(rt.assignedTasksOf("w1").every((r) => r.state === "pending_review"), "after pure talk both pending_review tasks should stay pending_review").toBeTruthy();

		// 2) Naming the second task id through reworkTask: only t2 is reactivated and runs inside wt2.
		const rework = await rt.reworkTask("boss", t2.taskId, "please also write round3.txt");
		expect(rework.ok, `rework targeting t2 should succeed: ${JSON.stringify(rework)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "t1 must not be wrongly activated").toBe("pending_review");
		await rt.settlePending(3000);

		expect(observed.length === 3 && observed[2]!.memberDir === wt2!.path, `rework must switch into wt2, actual: ${JSON.stringify(observed)}`).toBeTruthy();
		expect(existsSync(join(wt2!.path, "round3.txt")), "the rework change must land in wt2").toBeTruthy();
		expect(!existsSync(join(wt1!.path, "round3.txt")), "the rework change must never land in wt1").toBeTruthy();
		expect(!existsSync(join(dir, "round3.txt")), "the rework change must never land in the main directory").toBeTruthy();

		// 3) Verify that a talk with a mismatched taskId is blocked, that reworkTask refuses a nonexistent task, and that explicitly reworking t1 runs it in wt1.
		const wrongTarget = await rt.sendTalk("boss", "w2", "quick side question", t1.taskId);
		expect(!wrongTarget.ok && wrongTarget.message.includes("w1"), `an explicit taskId that does not match the target should be rejected: ${JSON.stringify(wrongTarget)}`).toBeTruthy();
		const missingId = await rt.reworkTask("boss", "t-missing-999", "rework a nonexistent task");
		expect(!missingId.ok && missingId.message.includes("t-missing-999"), `a nonexistent or already closed taskId should be rejected: ${JSON.stringify(missingId)}`).toBeTruthy();

		const explicitRework = await rt.reworkTask("boss", t1.taskId, "also write round4.txt");
		expect(explicitRework.ok, `explicit rework of t1 should succeed: ${JSON.stringify(explicitRework)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t2.taskId)?.state, "when t1 is explicitly reworked t2 should stay pending_review").toBe("pending_review");
		await rt.settlePending(3000);
		expect(observed.length === 4 &&
				observed[3]!.memberDir === wt1!.path &&
				observed[3]!.prompt.includes(t1.taskId) &&
				observed[3]!.prompt.includes("get_task"), `explicit-taskId rework must switch into wt1, and the start prompt must carry the taskId and a get_task hint: ${JSON.stringify(observed[3])}`).toBeTruthy();
		expect(existsSync(join(wt1!.path, "round4.txt")) && !existsSync(join(wt2!.path, "round4.txt")), "explicit rework changes must land only in wt1").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p2-4-cancel-first-concurrent-reviewer: after cancelling the first parallel review, the second automatically requeues into its own round and runs to completion", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p2-4-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-p2-4", deliverToBoss: (text) => { bossMsgs.push(text); } }));
		const enteredT1 = deferred<void>();
		const enteredT2 = deferred<void>();
		rt.pool.abort = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};

		let runCount = 0;
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			runCount += 1;
			if (runCount === 1) {
				enteredT1.resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			enteredT2.resolve();
			return { status: "done", text: "Conclusion: the second review finished independently" };
		};

		const t1 = await rt.createTask("r1", "parallel review 1");
		await enteredT1.promise;
		const t2 = await rt.createTask("r1", "parallel review 2");

		// Cancel the first task: the second must not linger in active with nobody running it.
		const cancelled = await rt.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "cancel the first" });
		expect(cancelled.ok, `cancelling the first should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();

		const t2Started = await Promise.race([
			enteredT2.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(t2Started, "after cancelling the first, the second parallel task must automatically switch into its own round and keep running").toBeTruthy();
		await rt.settlePending(2000);

		const t2Rec = rt.assignedTasksOf("r1").find((r) => r.taskId === t2.taskId);
		expect(t2Rec?.state, `after the second finishes it should enter pending_review: ${JSON.stringify(t2Rec)}`).toBe("pending_review");
		expect(existsSync(t2.reportPath) && readFileSync(t2.reportPath, "utf8").includes("the second review finished independently"), "the second should write its own report").toBeTruthy();
		expect(bossMsgs.some((m) => m.includes(t2.taskId)), `boss should receive the second task's receipt: ${JSON.stringify(bossMsgs)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p2-5-rework-recovery-restart-and-reload: after an isolated rework is interrupted, both restart and /reload resume it in the original worktree", async () => {
	// A) Persistent-session restart recovery
	const dirRestart = initGitRepo("steward-p2-5-restart-");
	try {
		buildSampleTeam(dirRestart);
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dirRestart, sessionId: "sess-p2-5", deliverToBoss: () => {} }));
		const enteredRework = deferred<void>();
		let round = 0;
		rt1.pool.runTask = async (name, _prompt, _timeout, signal) => {
			round += 1;
			const targetDir = rt1.pool.memberDir(name) ?? dirRestart;
			if (round === 1) {
				writeFileSync(join(targetDir, "r1.txt"), "v1\n", "utf8");
				return { status: "done", text: "first round complete" };
			}
			enteredRework.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "interrupted" };
		};

		const t1 = await rt1.createTask("w1", "isolated task", undefined, undefined, { isolate: true });
		await rt1.settlePending(3000);
		const wt1 = rt1.worktreeOf(t1.taskId);
		expect(wt1 && existsSync(t1.reportPath), "the first round should create a worktree and write a report").toBeTruthy();

		const talked = await rt1.reworkTask("boss", t1.taskId, "please also write r2.txt");
		expect(talked.ok, `the rework should start: ${talked.message}`).toBeTruthy();
		await enteredRework.promise;
		await rt1.stopAndWait();

		// Reopen the same session: the unfinished rework must be recognized and restored to its original worktree.
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dirRestart, sessionId: "sess-p2-5", deliverToBoss: () => {} }));
		const resumedDirs: Array<{ memberDir: string | undefined; prompt: string }> = [];
		rt2.pool.runTask = async (name, prompt) => {
			const memberDir = rt2.pool.memberDir(name);
			resumedDirs.push({ memberDir, prompt });
			writeFileSync(join(memberDir ?? dirRestart, "r2.txt"), "v2\n", "utf8");
			return { status: "done", text: "rework complete after restart" };
		};
		expect(rt2.hasPausedTasks(), "after restart hasPausedTasks should detect the interrupted isolated rework").toBeTruthy();
		const resumedCount = rt2.resumeTasks();
		expect(resumedCount, `after restart 1 rework task should resume, actual ${resumedCount}`).toBe(1);
		await rt2.settlePending(3000);

		expect(resumedDirs.length === 1 && resumedDirs[0]!.memberDir === wt1!.path, `the resumed rework must run in the original worktree: ${JSON.stringify(resumedDirs)}`).toBeTruthy();
		expect(existsSync(join(wt1!.path, "r2.txt")) && !existsSync(join(dirRestart, "r2.txt")), "rework changes should land only in wt1").toBeTruthy();
		expect(rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "after recovery it should return to pending_review").toBe("pending_review");
		expect(rt2.mergeWorktree(t1.taskId).ok, "after the resumed rework completes the worktree should merge normally").toBeTruthy();
		expect(existsSync(join(dirRestart, "r1.txt")) && existsSync(join(dirRestart, "r2.txt")), "after the merge the main directory should contain both the first-round and rework changes").toBeTruthy();
		await rt2.stopAndWait();
	} finally {
		rmSync(dirRestart, { recursive: true, force: true });
	}

	// B) One-shot session /reload snapshot recovery (no sessionId)
	const dirReload = initGitRepo("steward-p2-5-reload-");
	try {
		buildSampleTeam(dirReload);
		const rt3: TestRuntime = rtOf(new StewardRuntime({ cwd: dirReload, deliverToBoss: () => {} }));
		const enteredRework = deferred<void>();
		let round = 0;
		rt3.pool.runTask = async (name, _prompt, _timeout, signal) => {
			round += 1;
			const targetDir = rt3.pool.memberDir(name) ?? dirReload;
			if (round === 1) {
				writeFileSync(join(targetDir, "r1.txt"), "v1\n", "utf8");
				return { status: "done", text: "first round complete" };
			}
			enteredRework.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "reloading" };
		};

		const t2 = await rt3.createTask("w1", "isolated reload task", undefined, undefined, { isolate: true });
		await rt3.settlePending(3000);
		const wt2 = rt3.worktreeOf(t2.taskId);
		const talked = await rt3.reworkTask("boss", t2.taskId, "please also write reload.txt");
		expect(talked.ok, `the rework should start: ${talked.message}`).toBeTruthy();
		await enteredRework.promise;
		const snapshot = rt3.snapshotReloadTasks();
		expect(snapshot.some((item) => item.taskId === t2.taskId), `the reload snapshot should include the rework task: ${JSON.stringify(snapshot)}`).toBeTruthy();
		await rt3.stopAndWait();

		const rt4: TestRuntime = rtOf(new StewardRuntime({ cwd: dirReload, deliverToBoss: () => {} }));
		const reloadDirs: Array<string | undefined> = [];
		rt4.pool.runTask = async (name) => {
			const memberDir = rt4.pool.memberDir(name);
			reloadDirs.push(memberDir);
			writeFileSync(join(memberDir ?? dirReload, "reload.txt"), "ok\n", "utf8");
			return { status: "done", text: "rework complete after reload" };
		};
		const reloadedCount = rt4.resumeTasks(snapshot);
		expect(reloadedCount, `/reload should resume 1 rework task, actual ${reloadedCount}`).toBe(1);
		await rt4.settlePending(3000);

		expect(reloadDirs.length === 1 && reloadDirs[0]! === wt2!.path, `the /reload-resumed rework must run in the original worktree: ${JSON.stringify(reloadDirs)}`).toBeTruthy();
		expect(existsSync(join(wt2!.path, "reload.txt")) && !existsSync(join(dirReload, "reload.txt")), "/reload rework changes should land only in the original worktree").toBeTruthy();
		await rt4.stopAndWait();
	} finally {
		rmSync(dirReload, { recursive: true, force: true });
	}
});

it("task-model/compact-state-and-get-task: compact pure-[SECTION] state blocks, Current/Next cursors, finish_task step advancement, and get_task pulling the full contract", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-compact-state-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-compact", deliverToBoss: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "finished, submitted for acceptance" });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";

		// 1) Boss creates its own root task and maintains a Plan: the state block is a pure [SECTION], [TEAM] keeps only names plus full role names, and updating the Plan re-anchors nothing so the cache holds
		rt.setTask("finish the state-block compaction and cursor rework");
		const rootTask = await rt.createTask("boss", "finish the state-block compaction and cursor rework", undefined, undefined, {
			boundaries: ["never push", "do not touch node_modules/"],
			verify: "pnpm check",
		});
		const s1 = rt.stewardState();
		expect(s1, "a boss state block should be generated").toBeTruthy();
		expect(!s1!.state.includes("<objective>") && !s1!.state.includes("</PLAN>") && !s1!.state.includes("<board>"), `the state block should not contain XML tags: \n${s1!.state}`).toBeTruthy();
		expect(s1!.state.includes(`[TASKS active=1]\nCurrent: ${rootTask.taskId}`) && s1!.state.includes("finish the state-block compaction and cursor rework"), `it should contain the root task [TASKS]: \n${s1!.state}`).toBeTruthy();
		expect(s1!.state.includes(`- boundaries: never push | do not touch node_modules/`), "compact boundaries should be preserved").toBeTruthy();
		expect(s1!.state.includes("Wade(manager)") && !s1!.state.includes("(m_fix)"), `TEAM should keep only the codename plus the full role name: \n${s1!.state}`).toBeTruthy();

		// 2) Boss calls updatePlan to update the four-step tri-state list: scope is unchanged (no re-anchor), but the newly generated state snapshot carries the tree structure for injection on re-anchor
		const pRes = rt.updatePlan("boss", {
			note: "step-by-step progress",
			steps: [
				{ title: "implement cursor", status: "done" },
				{ title: "complete get_task", status: "in_progress" },
				{ title: "compact TEAM", status: "pending" },
				{ title: "full unit tests", status: "pending" },
			],
		});
		expect(pRes.ok && pRes.message === "Plan updated", `updatePlan should succeed with a zero-token receipt: ${JSON.stringify(pRes)}`).toBeTruthy();
		const s2 = rt.stewardState();
		expect(s2!.scope === s1!.scope && s2!.lazyScope === s1!.lazyScope, "a plan update must never change scope or lazyScope and trigger a re-anchor").toBeTruthy();
		expect(s2!.state.includes("1/4 steps · step-by-step progress") && s2!.state.includes("● complete get_task"), `the state snapshot should carry the tree: \n${s2!.state}`).toBeTruthy();

		// 3) Dispatch a member task with an optional contract; the member syncs its Plan and finishes into pending_review: the boss state block stays cache-stable (no re-anchor)
		const t1 = await rt.createTask("Ash", "check the boundary condition", undefined, undefined, { files: ["src/index.ts:12"], verify: "pnpm unit" });
		const wPlan = rt.updatePlan("w1", {
			note: "reading boundaries",
			steps: [
				{ title: "scan entry points", status: "done" },
				{ title: "check assertions", status: "in_progress" },
			],
		});
		expect(wPlan.ok && wPlan.taskId === t1.taskId, `a member updatePlan should auto-bind the single active task: ${JSON.stringify(wPlan)}`).toBeTruthy();
		const assignedWhileActive = rt.getTaskText();
		expect(assignedWhileActive.includes("1/2 · check assertions"), `get_task() should show the member's live k/N progress and current step: \n${assignedWhileActive}`).toBeTruthy();

		await rt.settlePending(2000);
		const s3 = rt.stewardState();
		expect(s3!.scope, `a member task entering pending_review must not blow the boss state-block cache: \n${s3!.state}`).toBe(s2!.scope);

		// 4) get_task() defaults to assigned (everyone's live state + goal-only task summaries); section="plan"/"all" pulls the full plan, and a taskId fetches full details
		const defaultAssigned = rt.getTaskText();
		expect(defaultAssigned.includes("[TEAM STATUS]") && defaultAssigned.includes(`pending_review: ${t1.taskId}`), `get_task() by default should return every member's live status and the pending_review tasks: \n${defaultAssigned}`).toBeTruthy();
		expect(!defaultAssigned.includes("[ACTIVE PLANS") && defaultAssigned.includes('get_task({ section: "plan" })')
				&& defaultAssigned.includes("check the boundary condition") && !defaultAssigned.includes("- files:") && !defaultAssigned.includes("- verify:"), `get_task() by default should not dump the whole plan tree, and the list excerpt should keep only the pure goal: \n${defaultAssigned}`).toBeTruthy();
		const fullAll = rt.getTaskText({ section: "all" });
		expect(fullAll.includes("✓ implement cursor") && fullAll.includes("○ full unit tests") && fullAll.includes(t1.taskId), `get_task({ section: "all" }) should return the full step tree and member tasks: \n${fullAll}`).toBeTruthy();
		const planOnly = rt.getTaskText({ section: "plan" });
		expect(planOnly.includes("✓ implement cursor") && !planOnly.includes("[ASSIGNED TASKS"), `get_task({ section: "plan" }) should return only the active plan tree: \n${planOnly}`).toBeTruthy();
		const bossRootDetail = rt.getTaskText({ taskId: rootTask.taskId });
		expect(bossRootDetail.includes(`[TASK ${rootTask.taskId}]`) && bossRootDetail.includes("● complete get_task"), `get_task(rootTaskId) should return the root task and step tree: \n${bossRootDetail}`).toBeTruthy();
		const memberTaskDetail = rt.getTaskText({ taskId: t1.taskId });
		expect(memberTaskDetail.includes(`[TASK ${t1.taskId}]`) && memberTaskDetail.includes("check the boundary condition")
				&& memberTaskDetail.includes("- files: src/index.ts:12") && memberTaskDetail.includes("- verify: pnpm unit"), `the single get_task(t1) detail should still carry the full contract fields: \n${memberTaskDetail}`).toBeTruthy();

		// 4b) update_task: revising a pending_review member task reactivates it to active automatically
		const updatedT1 = await rt.updateTask("boss", t1.taskId, { goal: "add checks for the exception branch", verify: "pnpm check" });
		expect(updatedT1.ok && updatedT1.reactivated === true, `update_task on a pending_review task should auto-reactivate it: ${JSON.stringify(updatedT1)}`).toBeTruthy();
		await rt.settlePending(2000);
		expect(rt.getTaskText({ taskId: t1.taskId }).includes("add checks for the exception branch"), "after update_task the detail should show the new goal").toBeTruthy();

		// 5) Lookup by name (codename): passing a Chinese name straight to writeNotes and fire works
		const notePath = rt.writeNotes("Ash", "handover note content");
		expect(notePath.endsWith(join("w1", "notes.md")) && rt.readNotes("w1")?.includes("handover note content"), `writeNotes should accept the codename: ${notePath}`).toBeTruthy();
		const fired = await rt.fire(["Quinn"]);
		expect(fired.ok && !rt.members().includes("w2"), `fire should accept the codename: ${JSON.stringify(fired)}`).toBeTruthy();

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
