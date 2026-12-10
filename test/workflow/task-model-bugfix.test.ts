import { expect, it, type TestContext } from "vitest";
import { buildSampleTeam, deferred, drainPending, initGitRepo, root, rtOf, typeScriptStripUnsupported, type TestRuntime } from "./_task-model-fixture.ts";
import * as hostModule from "../../src/rack/host.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";

import { spawn, } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/rack-strip-types: src/rack/rack.ts launches directly and answers hello under Node --experimental-strip-types", async (ctx: TestContext) => {
	// A distribution Node without erase support: this is not a regression, the environment simply cannot run it, so it counts as a formal skip instead of reddening the whole domain.
	const unsupportedReason = typeScriptStripUnsupported();
	if (unsupportedReason) ctx.skip(`local Node ${process.version} ${unsupportedReason}, so running the rack from source is bound to fail`);
	const child = spawn(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")],
		{ cwd: root, stdio: ["pipe", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	try {
		const reply = await new Promise<{ ok?: boolean; data?: { pid?: number } }>((resolve, reject) => {
			let buf = "";
			const timer = setTimeout(() => reject(new Error(`rack hello timeout; stderr=${stderr}`)), 10_000);
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk) => {
				buf += chunk;
				const idx = buf.indexOf("\n");
				if (idx >= 0) {
					clearTimeout(timer);
					try { resolve(JSON.parse(buf.slice(0, idx))); } catch (err) { reject(err); }
				}
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				reject(new Error(`rack exited early (code=${code}, signal=${signal}); stderr=${stderr}`));
			});
			child.stdin.write(`${JSON.stringify({ id: "h1", type: "hello" })}\n`);
		});
		expect(reply.ok === true && typeof reply.data?.pid === "number", `rack hello should return a valid pid: ${JSON.stringify(reply)}`).toBeTruthy();
	} finally {
		child.kill("SIGTERM");
	}
});

it("task-model/bug1-cancel-abort: finish_task(cancelled) immediately aborts the background turn, triggers Rack abort and releases the main-directory write lock", async () => {
	// 1) Test RackPool.runTask directly: signal.abort() during the wait must release it at once and call abort(name).
	const dirPool = mkdtempSync(join(tmpdir(), "steward-bug1-pool-"));
	const pool = new hostModule.RackPool({ cwd: dirPool, rackSize: 2, sessionsDir: join(dirPool, "sessions") });
	try {
		const abortedMembers: string[] = [];
		pool.ensureMember = (async () => ({ name: "rack-1", send: async () => ({}) })) as unknown as typeof pool.ensureMember;
		pool.abort = async (name) => { abortedMembers.push(name); };
		const ctrl = new AbortController();
		const running = pool.runTask("w1", "long-running task", 60_000, ctrl.signal);
		await new Promise((resolve) => setTimeout(resolve, 15));
		ctrl.abort();
		const outcome = await running;
		expect(outcome.status === "failed" && outcome.error === "cancelled", `an AbortSignal should end runTask as cancelled right away: ${JSON.stringify(outcome)}`).toBeTruthy();
		expect(abortedMembers.includes("w1"), `aborting runTask must call pool.abort(w1): ${JSON.stringify(abortedMembers)}`).toBeTruthy();
	} finally {
		pool.shutdown();
		rmSync(dirPool, { recursive: true, force: true });
	}

	// 2) End-to-end runtime: after cancelling a main-directory write task the member round ends immediately and later writers are no longer stuck on the main-directory write lock.
	const dir = initGitRepo("steward-bug1-rt-");
	try {
		buildSampleTeam(dir);
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const enteredW1 = deferred<void>();
		const enteredW2 = deferred<void>();
		const abortCalls: string[] = [];
		runtime.pool.abort = async (name) => { abortCalls.push(name); };
		runtime.pool.insert = async () => "";
		runtime.pool.say = async () => {};
		runtime.pool.runTask = async (name, _text, _timeout, signal) => {
			if (name === "w1") {
				enteredW1.resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			enteredW2.resolve();
			return { status: "done", text: "w2 finished" };
		};

		const t1 = await runtime.createTask("w1", "long main-directory write task");
		await enteredW1.promise;
		expect(runtime.tracker.get("w1")?.state, "w1 should be running in the main directory").toBe("running");

		const cancelled = await runtime.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "cancelled as no longer needed" });
		expect(cancelled.ok, `finishTask(cancelled) should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();
		expect(abortCalls.includes("w1"), "cancelling a running task must explicitly call pool.abort(w1)").toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, `when cancel returns, w1 should already have left running, actual ${runtime.tracker.get("w1")?.state}`).toBe("idle");

		// The main-directory write lock is released: dispatching a main-directory write task to w2 must start at once and never deadlock.
		await runtime.createTask("w2", "take over the main-directory write");
		const w2Started = await Promise.race([
			enteredW2.promise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(w2Started, "after cancelling w1 the main-directory write lock must be released and w2 must start immediately").toBeTruthy();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug2-worktree-rework: an isolated task sent back for rework via talk switches back to its original worktree and never writes into the main directory", async () => {
	const dir = initGitRepo("steward-bug2-wt-");
	try {
		buildSampleTeam(dir);
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const observedDirs: Array<{ round: number; memberDir: string | undefined; prompt: string }> = [];
		const reworkDone = deferred<void>();
		let round = 0;
		runtime.pool.runTask = async (name, prompt) => {
			round += 1;
			const memberDir = runtime.pool.memberDir(name);
			observedDirs.push({ round, memberDir, prompt });
			const targetDir = memberDir ?? dir;
			if (round === 1) {
				writeFileSync(join(targetDir, "round1.txt"), "v1\n", "utf8");
				return { status: "done", text: "first round done" };
			}
			writeFileSync(join(targetDir, "round2.txt"), "v2\n", "utf8");
			reworkDone.resolve();
			return { status: "done", text: "rework done" };
		};

		// First round runs isolated
		const t1 = await runtime.createTask("w1", "isolated feature change", undefined, undefined, { isolate: true });
		await runtime.settlePending(3000);
		const wt = runtime.worktreeOf(t1.taskId);
		expect(wt && observedDirs[0]?.memberDir === wt!.path, `the first round should run in the worktree: ${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(runtime.pool.memberDir("w1"), "the main directory should be restored after the first round so the boss can inspect").toBe(undefined);
		expect(existsSync(join(wt!.path, "round1.txt")) && !existsSync(join(dir, "round1.txt")), "first-round changes live only in the worktree").toBeTruthy();

		// The supervisor explicitly reworks it through rework_task
		const talked = await runtime.reworkTask("boss", t1.taskId, "please also write round2.txt");
		expect(talked.ok, `rework_task should be accepted: ${talked.message}`).toBeTruthy();
		await reworkDone.promise;
		await runtime.settlePending(3000);

		expect(observedDirs.length === 2 && observedDirs[1]?.memberDir === wt!.path, `rework must switch back to the original worktree, actual: ${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(existsSync(join(wt!.path, "round2.txt")), "rework changes must land inside the original worktree").toBeTruthy();
		expect(!existsSync(join(dir, "round2.txt")), "rework changes must never be written into the main directory").toBeTruthy();
		expect(runtime.pool.memberDir("w1"), "the worktree lock should be released again after rework so it can be merged").toBe(undefined);

		const merged = runtime.mergeWorktree(t1.taskId);
		expect(merged.ok, `the worktree should merge normally after rework: ${merged.message}`).toBeTruthy();
		expect(existsSync(join(dir, "round1.txt")) && existsSync(join(dir, "round2.txt")), "after merging the main directory should contain all first-round and rework changes").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug3-restart-pending-review: a task awaiting acceptance persists to disk and can still be closed via finish_task after reopening the same session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug3-restart-"));
	try {
		buildSampleTeam(dir);
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} }));
		rt1.pool.runTask = async () => ({ status: "done", text: "Conclusion: fixed, awaiting acceptance" });
		const t1 = await rt1.createTask("w1", "fix the API boundary");
		await rt1.settlePending(2000);
		expect(existsSync(t1.reportPath!), "a completed first round should write a report file").toBeTruthy();
		expect(rt1.assignedTasksOf("w1")[0]?.state, "a completed first round should enter pending_review").toBe("pending_review");
		await rt1.stopAndWait();

		// Simulate restarting the same session: a brand-new StewardRuntime instance.
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} }));
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		const restored = rt2.assignedTasksOf("w1");
		expect(restored.length === 1 && restored[0]?.taskId === t1.taskId && restored[0]?.state === "pending_review", `pending_review tasks should be restored after restart: ${JSON.stringify(restored)}`).toBeTruthy();
		expect(rt2.memberContextOf("w1")?.state?.includes(t1.taskId), "the member state block should still show the pending_review task after restart").toBeTruthy();

		const fin = await rt2.finishTask("boss", t1.taskId, { outcome: "done", summary: "accepted after restart" });
		expect(fin.ok, `finish_task should close it normally after restart: ${JSON.stringify(fin)}`).toBeTruthy();
		expect(rt2.assignedTasksOf("w1").length, "the in-memory ledger should drop the task after closing it").toBe(0);
		await rt2.stopAndWait();

		// Restart again: a closed task must not come back to life.
		const rt3: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} }));
		expect(rt3.assignedTasksOf("w1").length, "a closed task must not come back after another restart").toBe(0);
		rt3.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug4-concurrent-reviewer: a busy reviewer's second parallel task joins pending/wait/reload and gets a fallback receipt", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-bug4-conc-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const holdR1 = deferred<void>();
		const enteredR1 = deferred<void>();
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug4", deliverToBoss: (text: string) => {
			bossMsgs.push(text);
		} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// A piggyback task (t2 inserted while r1 was busy) has no output of its own, so it now continues as an independent round:
		// round 0 is t1's turn and round 1 is t2's own, so the two bodies must differ for attribution to be recognizable.
		const roundTexts: [string, string] = ["Conclusion: the main task A's own body", "Conclusion: the body from the piggyback task B's follow-up round"];
		let rounds = 0;
		rt.pool.runTask = async () => {
			const index = rounds;
			rounds += 1;
			if (index === 0) enteredR1.resolve();
			await holdR1.promise;
			return { status: "done", text: roundTexts[Math.min(index, roundTexts.length - 1)] ?? "" };
		};

		const t1 = await rt.createTask("r1", "review module A");
		await enteredR1.promise;
		// Dispatch a second task t2 while r1 is busy (taking the concurrentNonWrite branch).
		const t2 = await rt.createTask("r1", "review module B");

		// 1) wait(mode="all") must track both t1 and t2, never skipping the second.
		const barrier = rt.armWaitBarrier("boss", { mode: "all", tasks: [t1.taskId, t2.taskId] });
		expect(barrier.armed && barrier.tracking.includes(t1.taskId) && barrier.tracking.includes(t2.taskId), `the wait barrier must include both parallel tasks: ${JSON.stringify(barrier)}`).toBeTruthy();

		// 2) The reload snapshot and the on-disk tasks.json must both contain t2.
		const reloadIds = rt.snapshotReloadTasks().map((item) => item.taskId);
		expect(reloadIds.includes(t1.taskId) && reloadIds.includes(t2.taskId), `the reload snapshot should include both tasks: ${JSON.stringify(reloadIds)}`).toBeTruthy();
		const storedIds = readTasks(paths).map((item) => item.taskId);
		expect(storedIds.includes(t1.taskId) && storedIds.includes(t2.taskId), `tasks.json should persist the second parallel task: ${JSON.stringify(storedIds)}`).toBeTruthy();

		// 3) A third piggyback task submits its own body with report(done) inside the turn: `deliverReport` removes it from
		//    concurrentTasks + pending right there => the piggyback loop at the end of the main turn never sees it at all.
		//    So S3 ("an already-reported piggyback task does not run another round") is unreachable, and the product adds no branch for it (only observation here).
		const t3 = await rt.createTask("r1", "review module C");
		rt.start();
		rt.pool.eventHandlers[0]?.("r1", {
			kind: "report",
			generation: 1,
			taskId: t3.taskId,
			reportKind: "done",
			escalate: false,
			text: "Conclusion: C's own delivery body",
		});
		expect(!rt.concurrentTasks.has(t3.taskId), "a piggyback ticket that reported done must be pulled out of concurrentTasks immediately").toBeTruthy();
		expect(!rt.pending.has(t3.taskId), "a piggyback ticket that reported done must be pulled out of pending immediately").toBeTruthy();

		// 4) When the reviewer ends the turn naturally without calling report(done), t2 must continue one round by itself and produce a report **of its own**.
		holdR1.resolve();
		expect((await drainPending(rt)), `no to-dos should remain after the follow-up round: ${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBe(0);
		expect(existsSync(t1.reportPath!) && existsSync(t2.reportPath!), "both tasks should produce a report file").toBeTruthy();
		const reportA = readFileSync(t1.reportPath!, "utf8");
		const reportB = readFileSync(t2.reportPath!, "utf8");
		expect(reportA.includes(roundTexts[0]), `A's report should contain A's own round body: ${reportA.slice(0, 200)}`).toBeTruthy();
		expect(reportB.includes(roundTexts[1]), `B's report should contain the body from B's follow-up round: ${reportB.slice(0, 200)}`).toBeTruthy();
		expect(!reportB.includes(roundTexts[0]), "a piggyback ticket's report must not copy the main round body").toBeTruthy();
		expect(reportA, "the main and piggyback reports must not be byte-identical").not.toBe(reportB);
		expect(rounds, `the piggyback ticket must run one follow-up round (runTask twice total), actual ${rounds}`).toBe(2);
		expect(rt.assignedTasksOf("r1").every((item) => item.state === "pending_review"), `both tasks should enter pending_review: ${JSON.stringify(rt.assignedTasksOf("r1"))}`).toBeTruthy();
		const allBossText = bossMsgs.join("\n");
		expect(allBossText.includes(t1.taskId) && allBossText.includes(t2.taskId), `the boss should receive a receipt covering both tasks: ${allBossText}`).toBeTruthy();
		expect(allBossText.includes(roundTexts[0]) && allBossText.includes(roundTexts[1]), `the two receipt bodies should differ: ${allBossText}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug5-finish-before-turn-end: when a task is accepted before the original turn ends, a later plain reply must not overwrite the report or resend a duplicate receipt", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug5-finish-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const entered = deferred<void>();
		const holdTurn = deferred<void>();
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug5", deliverToBoss: (text: string) => {
			bossMsgs.push(text);
		} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await holdTurn.promise;
			return { status: "done", text: "Alright, submitted, please check" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "fix theme-switch flicker");
		await entered.promise;

		// 1) The member submits its formal delivered body with report(done) inside the turn.
		handler?.("w1", {
			kind: "report",
			generation: 1,
			taskId: t1.taskId,
			reportKind: "done",
			escalate: false,
			text: "Formal delivery body: fixed the invalidated palette cache and added unit tests",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const msgCountBeforeFinish = bossMsgs.length;

		// 2) The supervisor calls finish_task(done) to accept and close it before the original turn has exited.
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "accepted, changes are accurate" });
		expect(fin.ok, `closing early should succeed: ${JSON.stringify(fin)}`).toBeTruthy();

		// 3) The original turn then ends naturally, returning a plain wrap-up line.
		holdTurn.resolve();
		await rt.settlePending(2000);

		const reportBody = readFileSync(t1.reportPath!, "utf8");
		expect(reportBody.includes("Formal delivery body: fixed the invalidated palette cache") && reportBody.includes("accepted, changes are accurate"), `the report should keep the formal delivery body and the acceptance summary:\n${reportBody}`).toBeTruthy();
		expect(!reportBody.includes("Alright, submitted, please check"), `a plain reply at the end of the original turn must not overwrite an accepted report:\n${reportBody}`).toBeTruthy();
		expect(bossMsgs.length, `an accepted task must not resend a duplicate receipt at the end of the original turn: ${JSON.stringify(bossMsgs.slice(msgCountBeforeFinish))}`).toBe(msgCountBeforeFinish);
		expect(rt.tracker.get("w1")?.state, `the member should return to idle after the original turn, actual ${rt.tracker.get("w1")?.state}`).toBe("idle");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug6-lock-conflict-mainwriter: when the prepareTaskWorkspace ledger update throws, the in-memory main-directory write lock rolls back automatically and later write tasks are not stuck", async () => {
	const dir = initGitRepo("steward-bug6-lock-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug6", deliverToBoss: () => {} }));
		const enteredW2 = deferred<void>();
		rt.pool.runTask = async (name) => {
			if (name === "w2") enteredW2.resolve();
			return { status: "done", text: `${name} done` };
		};

		// Dispatch to w1: right after acceptTask has written tasks.json, break it into invalid JSON
		// so prepareTaskWorkspace throws when it calls updateTasks after acquiring the mainWriter lock.
		const t1 = await rt.createTask("w1", "first main-directory write task");
		writeFileSync(paths.tasks, "{corrupt-json", "utf8");
		await rt.settlePending(2000);
		// A corrupt ledger read => this delivery is not settled: not one byte of the formal report is written (an unsettled turn must no longer overwrite an existing report);
		// what this case really guards is the mainWriter rollback below.
		expect(!existsSync(t1.reportPath!), "a broken ledger read must not write a formal report this round (unsettled)").toBeTruthy();

		// Restore tasks.json and dispatch to w2 at once: without the mainWriter rollback, w2 would deadlock forever.
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [] }), "utf8");
		await rt.createTask("w2", "second main-directory write task");
		const w2Started = await Promise.race([
			enteredW2.promise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(w2Started, "mainWriter must be released after the earlier ledger update throws, so later main-directory write tasks do not hang").toBeTruthy();
		await rt.settlePending(2000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug7-stop-clears-tasks: /steward stop clears cancelled active/queued tasks and re-anchors [TASKS] while keeping submitted pending_review tasks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug7-stop-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug7", deliverToBoss: () => {} }));
		const pushed: Array<{ name: string; state: string }> = [];
		const origSetContext = rt.pool.setContext.bind(rt.pool);
		rt.pool.setContext = async (name, ctx) => {
			pushed.push({ name, state: ctx?.state ?? "" });
			return origSetContext(name, ctx);
		};
		rt.pool.abort = async () => {};

		let blockNext = false;
		const entered = deferred<string>();
		rt.pool.runTask = async (name, _text, _timeout, signal) => {
			if (!blockNext) return { status: "done", text: "submitted, awaiting acceptance" };
			entered.resolve(name);
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "cancelled" };
		};

		// 1) w1 first completes one task t0 (entering pending_review).
		const t0 = await rt.createTask("w1", "a finished task awaiting acceptance");
		await rt.settlePending(2000);
		expect(rt.assignedTasksOf("w1")[0]?.state, "t0 should be in pending_review").toBe("pending_review");

		// 2) Then dispatch two more to w1 (t1 active + t2 queued) and two to w2 (just active + queued).
		blockNext = true;
		const t1 = await rt.createTask("w1", "a running task");
		const t2 = await rt.createTask("w1", "a queued task");
		const t3 = await rt.createTask("w2", "w2 running");
		const t4 = await rt.createTask("w2", "w2 queued");
		await entered.promise;

		// 3) stop w1: t1/t2 should be cleared, t0 (pending_review) kept, and w1's [TASKS] re-anchored.
		const stopW1 = await rt.stopWork("w1");
		expect(stopW1.ok, `stop w1 should succeed: ${stopW1.message}`).toBeTruthy();
		const w1Tasks = rt.assignedTasksOf("w1");
		expect(w1Tasks.length === 1 && w1Tasks[0]?.taskId === t0.taskId && w1Tasks[0]?.state === "pending_review", `stop w1 should keep only the pending_review t0 and clear t1/t2: ${JSON.stringify(w1Tasks)}`).toBeTruthy();
		const w1State = rt.memberContextOf("w1")?.state ?? "";
		expect(!w1State.includes(t1.taskId) && !w1State.includes(t2.taskId) && w1State.includes(t0.taskId), `the w1 [TASKS] block should not keep cancelled tasks:\n${w1State}`).toBeTruthy();

		// 4) stop w2: with no pending_review, the re-anchor should restore "No tasks for now; you may stay idle.".
		const stopW2 = await rt.stopWork("w2");
		expect(stopW2.ok, `stop w2 should succeed: ${stopW2.message}`).toBeTruthy();
		expect(rt.assignedTasksOf("w2").length, "all of w2's cancelled tasks should be cleared").toBe(0);
		const w2State = rt.memberContextOf("w2")?.state ?? "";
		expect(!w2State.includes(t3.taskId) && !w2State.includes(t4.taskId) && w2State.includes("No tasks for now; you may stay idle."), `the w2 state block should show the idle hint again after stopping:\n${w2State}`).toBeTruthy();
		expect(pushed.some((p) => p.name === "w2" && p.state.includes("No tasks for now; you may stay idle.")), "stop should proactively re-anchor and push the latest state block to the member").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
