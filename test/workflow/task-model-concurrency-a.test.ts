import { expect, it, } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load2 from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load1 from "../../src/workflow/task-history.ts";
import * as __load0 from "../../src/workflow/task-store.ts";

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/p1-1-concurrent-sync-race：第一条审查在第二条推送上下文时结束，不得提前结算第二条或丢失触发", async () => {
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
				return { status: "done", text: "第一条审查结论" };
			}
			t2RunStarted.resolve();
			return { status: "done", text: "第二条独立审查结论" };
		};

		const t1 = await rt.createTask("r1", "审查任务一");
		await enteredT1.promise;

		// The second dispatch gets stuck in syncMemberContext, and at that moment the first one is allowed to finish.
		blockNextR1Ctx = true;
		const t2Promise = rt.createTask("r1", "审查任务二");
		await ctxEnteredT2.promise;
		holdT1.resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));

		// The first task has finished but the second has not been delivered yet; it must never be settled or reported by mistake on the first one's behalf.
		const t1Rec = rt.assignedTasksOf("r1").find((r) => r.taskId === t1.taskId);
		const t2RecMid = rt.assignedTasksOf("r1").find((r) => r.taskId !== t1.taskId);
		expect(t1Rec?.state, `第一条应已待验收：${JSON.stringify(t1Rec)}`).toBe("pending_review");
		expect(t2RecMid && t2RecMid.state === "active", `第二条尚未送达不应被标为待验收：${JSON.stringify(t2RecMid)}`).toBeTruthy();
		expect(!existsSync(t2RecMid!.reportPath), "第二条尚未送达不应写出报告文件").toBeTruthy();

		// Release the context push: the second task should automatically run as its own round and write its own report.
		releaseCtxT2.resolve();
		const t2 = await t2Promise;
		await t2RunStarted.promise;
		await rt.settlePending(2000);

		expect(runCount, `第二条应实际启动独立回合，runCount=${runCount}`).toBe(2);
		expect(runPrompts[1]?.includes(t2.taskId), `第二条独立回合应带自身编号：${JSON.stringify(runPrompts)}`).toBeTruthy();
		expect(insertPrompts.length, `第一条已结束时不应再往旧回合 insert：${JSON.stringify(insertPrompts)}`).toBe(0);
		const report2 = readFileSync(t2.reportPath, "utf8");
		expect(report2.includes("第二条独立审查结论") && !report2.includes("第一条审查结论"), `第二条报告应只包含自身结论：\n${report2}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p1-2-multi-foreground-ledger：两个前台并发派活不互相覆盖 assigned-tasks.json，重启后可正常结单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p1-2-"));
	try {
		buildSampleTeam(dir);
		// Both front desks start at the same time (both see an empty ledger at startup).
		const rtA: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-fg-a", deliverToBoss: () => {} }));
		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-fg-b", deliverToBoss: () => {} }));
		rtA.pool.runTask = async () => ({ status: "done", text: "前台 A 完工" });
		rtB.pool.runTask = async () => ({ status: "done", text: "前台 B 完工" });

		// Front desk A dispatches to w1 and the task enters pending_review.
		const tA = await rtA.createTask("w1", "前台 A 的任务");
		await rtA.settlePending(2000);
		expect(rtA.assignedTasksOf("w1").some((r) => r.taskId === tA.taskId && r.state === "pending_review"), "前台 A 的任务应待验收").toBeTruthy();

		// Front desk B (which has no tA in memory) dispatches to w2 and completes: it must not overwrite front desk A's record.
		const tB = await rtB.createTask("w2", "前台 B 的任务");
		await rtB.settlePending(2000);

		await rtA.stopAndWait();
		// Reopen front desk A: tA is still visible and can be closed with finish_task, without damaging front desk B's tB.
		const rtA2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-fg-a", deliverToBoss: () => {} }));
		rtA2.pool.say = async () => {};
		rtA2.pool.insert = async () => "";
		const restoredA = rtA2.assignedTasksOf("w1");
		expect(restoredA.some((r) => r.taskId === tA.taskId && r.state === "pending_review"), `重开 A 后 tA 应仍在账本中：${JSON.stringify(restoredA)}`).toBeTruthy();
		const finA = await rtA2.finishTask("boss", tA.taskId, { outcome: "done", summary: "A 验收通过" });
		expect(finA.ok, `重开 A 后应可正常结单 tA：${JSON.stringify(finA)}`).toBeTruthy();

		// Front desk B's tB must be intact.
		const remainB = rtB.assignedTasksOf("w2");
		expect(remainB.length === 1 && remainB[0]!.taskId === tB.taskId && remainB[0]!.state === "pending_review", `A 结单后不应覆盖 B 的待验收任务：${JSON.stringify(remainB)}`).toBeTruthy();
		await rtA2.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/finish-race-claim：账本行已被另一前台删掉、报告尚未落盘时，本前台结单必须明确失败且不写历史/报告", async () => {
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
			return { status: "done", text: "A 晚到的完工正文" };
		};
		// Not awaited: the round hangs on the gate, so A is the side with "a local in-flight task whose round has not ended".
		const runA = rtA.executeTask(taskId, "w1", "A 的在途单", reportPath);
		await enteredA.promise;
		expect(readTaskLedger(paths).has(taskId), "A 派活后账本应有一行").toBeTruthy();

		// B: another front desk really closes the task (deletes the ledger row + writes the report + writes history).
		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-race-b", deliverToBoss: () => {} }));
		rtB.pool.say = async () => {};
		rtB.pool.insert = async () => "";
		const win = await rtB.finishTask("boss", taskId, { outcome: "done", summary: "B winner" });
		expect(win.ok, `B 应先结单成功：${JSON.stringify(win)}`).toBeTruthy();
		expect(!readTaskLedger(paths).has(taskId), "B 结单后账本上不应再有该工单").toBeTruthy();

		// The other half of the window: between B deleting the ledger row and writing the report — the report is not on disk yet.
		rmSync(reportPath, { force: true });
		expect(!existsSync(reportPath), "夹具应复刻「B 尚未写报告」的窗口").toBeTruthy();

		const a = await rtA.finishTask("boss", taskId, { outcome: "done", summary: "A loser" });
		expect(a.ok, `账本行已被删掉时 A 必须明确失败，不能二次成功：${JSON.stringify(a)}`).toBe(false);
		expect(/already settled or cancelled by another front-end/.test(a.message), `A 的失败文案应指明已被别人结单：${a.message}`).toBeTruthy();
		const rows = readTaskHistory(paths).filter((r) => r.taskId === taskId);
		expect(rows.length === 1 && rows[0]!.summary === "B winner", `历史必须恰一条且属 B：${JSON.stringify(rows.map((r) => r.summary))}`).toBeTruthy();
		expect(!existsSync(reportPath), "A 不得替 B 写报告：窗口内报告缺失也不能补一份 loser 报告").toBeTruthy();

		// Another slice of the window: the report was already written by B and the ledger row is gone. A must fail here too — and must not judge credit theft by "is the report there".
		writeFileSync(reportPath, "# 报告由 B 写出\n\nB winner\n", "utf8");
		const a2 = await rtA.finishTask("boss", taskId, { outcome: "done", summary: "A loser 2" });
		expect(a2.ok === false && /already settled or cancelled by another front-end/.test(a2.message), `报告已在盘上时 A 也必须明确失败：${JSON.stringify(a2)}`).toBeTruthy();
		const rows2 = readTaskHistory(paths).filter((r) => r.taskId === taskId);
		expect(rows2.length === 1 && rows2[0]!.summary === "B winner", `A 的第二次尝试也不得写历史：${JSON.stringify(rows2.map((r) => r.summary))}`).toBeTruthy();

		holdA.resolve();
		await runA.catch(() => {});
		await rtA.settlePending(2000);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p1-3-multi-worktree-rework-target：同一成员多个隔离任务时，按 talk 中的 taskId 精准激活并切进对应 worktree", async () => {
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
			return { status: "done", text: `第 ${round} 轮完成` };
		};

		// Dispatch two isolated tasks in a row to the same w1; both enter pending_review.
		const t1 = await rt.createTask("w1", "隔离任务 1", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const t2 = await rt.createTask("w1", "隔离任务 2", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt1 = rt.worktreeOf(t1.taskId);
		const wt2 = rt.worktreeOf(t2.taskId);
		expect(wt1 && wt2 && wt1!.path !== wt2!.path, "两条任务应各自拥有独立 worktree").toBeTruthy();

		// 1) A pure talk (even without taskId or a body mention) never triggers rework by mistake; both tasks stay pending_review.
		const talkInserts = [];
		rt.pool.insert = async (name, text) => {
			talkInserts.push({ name, text });
			return "";
		};
		const pureTalk = await rt.sendTalk("boss", "w1", "顺便问一句，刚才的边界测试覆盖了哪些分支？");
		expect(pureTalk.ok, `纯 talk 询问事实应成功：${JSON.stringify(pureTalk)}`).toBeTruthy();
		expect(talkInserts.length === 1 && observed.length === 2, "纯 talk 不得触发新的返工回合").toBeTruthy();
		expect(rt.assignedTasksOf("w1").every((r) => r.state === "pending_review"), "纯 talk 后两条待验收任务均应保持 pending_review").toBeTruthy();

		// 2) Naming the second task id through reworkTask: only t2 is reactivated and runs inside wt2.
		const rework = await rt.reworkTask("boss", t2.taskId, "请补写 round3.txt");
		expect(rework.ok, `指定 t2 编号的返工应成功：${JSON.stringify(rework)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "t1 不应被误激活").toBe("pending_review");
		await rt.settlePending(3000);

		expect(observed.length === 3 && observed[2]!.memberDir === wt2!.path, `返工必须切入 wt2，实际：${JSON.stringify(observed)}`).toBeTruthy();
		expect(existsSync(join(wt2!.path, "round3.txt")), "返工改动必须落在 wt2").toBeTruthy();
		expect(!existsSync(join(wt1!.path, "round3.txt")), "返工改动绝不能写进 wt1").toBeTruthy();
		expect(!existsSync(join(dir, "round3.txt")), "返工改动绝不能写进主目录").toBeTruthy();

		// 3) Verify that a talk with a mismatched taskId is blocked, that reworkTask refuses a nonexistent task, and that explicitly reworking t1 runs it in wt1.
		const wrongTarget = await rt.sendTalk("boss", "w2", "顺手问一下", t1.taskId);
		expect(!wrongTarget.ok && wrongTarget.message.includes("w1"), `显式 taskId 与 target 不符应拒绝：${JSON.stringify(wrongTarget)}`).toBeTruthy();
		const missingId = await rt.reworkTask("boss", "t-missing-999", "返工已不存在的工单");
		expect(!missingId.ok && missingId.message.includes("t-missing-999"), `不存在或已结单的 taskId 应拒绝：${JSON.stringify(missingId)}`).toBeTruthy();

		const explicitRework = await rt.reworkTask("boss", t1.taskId, "补写 round4.txt");
		expect(explicitRework.ok, `显式返工 t1 应成功：${JSON.stringify(explicitRework)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t2.taskId)?.state, "显式返工 t1 时 t2 应保持 pending_review").toBe("pending_review");
		await rt.settlePending(3000);
		expect(observed.length === 4 &&
				observed[3]!.memberDir === wt1!.path &&
				observed[3]!.prompt.includes(t1.taskId) &&
				observed[3]!.prompt.includes("get_task"), `显式 taskId 返工必须切入 wt1，起跑提示须带 taskId 与 get_task 指引：${JSON.stringify(observed[3])}`).toBeTruthy();
		expect(existsSync(join(wt1!.path, "round4.txt")) && !existsSync(join(wt2!.path, "round4.txt")), "显式返工改动必须只落在 wt1").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p2-4-cancel-first-concurrent-reviewer：取消第一条并行审查后，第二条自动重排到独立回合执行完毕", async () => {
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
			return { status: "done", text: "结论：第二条审查独立完成" };
		};

		const t1 = await rt.createTask("r1", "并行审查 1");
		await enteredT1.promise;
		const t2 = await rt.createTask("r1", "并行审查 2");

		// Cancel the first task: the second must not linger in active with nobody running it.
		const cancelled = await rt.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "取消第一条" });
		expect(cancelled.ok, `取消第一条应成功：${JSON.stringify(cancelled)}`).toBeTruthy();

		const t2Started = await Promise.race([
			enteredT2.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(t2Started, "取消第一条后，第二条并行任务必须自动切入独立回合继续执行").toBeTruthy();
		await rt.settlePending(2000);

		const t2Rec = rt.assignedTasksOf("r1").find((r) => r.taskId === t2.taskId);
		expect(t2Rec?.state, `第二条完成后应进入 pending_review：${JSON.stringify(t2Rec)}`).toBe("pending_review");
		expect(existsSync(t2.reportPath) && readFileSync(t2.reportPath, "utf8").includes("第二条审查独立完成"), "第二条应写出独立报告").toBeTruthy();
		expect(bossMsgs.some((m) => m.includes(t2.taskId)), `boss 应收到第二条回执：${JSON.stringify(bossMsgs)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p2-5-rework-recovery-restart-and-reload：隔离返工中断后，重启与 /reload 均能恢复并继续在原 worktree 执行", async () => {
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
				return { status: "done", text: "首轮完成" };
			}
			enteredRework.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "interrupted" };
		};

		const t1 = await rt1.createTask("w1", "隔离任务", undefined, undefined, { isolate: true });
		await rt1.settlePending(3000);
		const wt1 = rt1.worktreeOf(t1.taskId);
		expect(wt1 && existsSync(t1.reportPath), "首轮应建出 worktree 并写出报告").toBeTruthy();

		const talked = await rt1.reworkTask("boss", t1.taskId, "请补写 r2.txt");
		expect(talked.ok, `发起返工应成功：${talked.message}`).toBeTruthy();
		await enteredRework.promise;
		await rt1.stopAndWait();

		// Reopen the same session: the unfinished rework must be recognized and restored to its original worktree.
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dirRestart, sessionId: "sess-p2-5", deliverToBoss: () => {} }));
		const resumedDirs: Array<{ memberDir: string | undefined; prompt: string }> = [];
		rt2.pool.runTask = async (name, prompt) => {
			const memberDir = rt2.pool.memberDir(name);
			resumedDirs.push({ memberDir, prompt });
			writeFileSync(join(memberDir ?? dirRestart, "r2.txt"), "v2\n", "utf8");
			return { status: "done", text: "重启后返工完成" };
		};
		expect(rt2.hasPausedTasks(), "重启后 hasPausedTasks 应检测到中断的隔离返工").toBeTruthy();
		const resumedCount = rt2.resumeTasks();
		expect(resumedCount, `重启后应恢复 1 条返工任务，实际 ${resumedCount}`).toBe(1);
		await rt2.settlePending(3000);

		expect(resumedDirs.length === 1 && resumedDirs[0]!.memberDir === wt1!.path, `重启恢复的返工必须在原 worktree 执行：${JSON.stringify(resumedDirs)}`).toBeTruthy();
		expect(existsSync(join(wt1!.path, "r2.txt")) && !existsSync(join(dirRestart, "r2.txt")), "返工改动应只落在 wt1").toBeTruthy();
		expect(rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "恢复完成后应回到 pending_review").toBe("pending_review");
		expect(rt2.mergeWorktree(t1.taskId).ok, "恢复返工完成后应可正常合并 worktree").toBeTruthy();
		expect(existsSync(join(dirRestart, "r1.txt")) && existsSync(join(dirRestart, "r2.txt")), "合并后主目录应含首轮与返工改动").toBeTruthy();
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
				return { status: "done", text: "首轮完成" };
			}
			enteredRework.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "reloading" };
		};

		const t2 = await rt3.createTask("w1", "隔离任务 reload", undefined, undefined, { isolate: true });
		await rt3.settlePending(3000);
		const wt2 = rt3.worktreeOf(t2.taskId);
		const talked = await rt3.reworkTask("boss", t2.taskId, "请补写 reload.txt");
		expect(talked.ok, `发起返工应成功：${talked.message}`).toBeTruthy();
		await enteredRework.promise;
		const snapshot = rt3.snapshotReloadTasks();
		expect(snapshot.some((item) => item.taskId === t2.taskId), `reload 快照应包含返工任务：${JSON.stringify(snapshot)}`).toBeTruthy();
		await rt3.stopAndWait();

		const rt4: TestRuntime = rtOf(new StewardRuntime({ cwd: dirReload, deliverToBoss: () => {} }));
		const reloadDirs: Array<string | undefined> = [];
		rt4.pool.runTask = async (name) => {
			const memberDir = rt4.pool.memberDir(name);
			reloadDirs.push(memberDir);
			writeFileSync(join(memberDir ?? dirReload, "reload.txt"), "ok\n", "utf8");
			return { status: "done", text: "reload 后返工完成" };
		};
		const reloadedCount = rt4.resumeTasks(snapshot);
		expect(reloadedCount, `/reload 应恢复 1 条返工任务，实际 ${reloadedCount}`).toBe(1);
		await rt4.settlePending(3000);

		expect(reloadDirs.length === 1 && reloadDirs[0]! === wt2!.path, `/reload 恢复的返工必须在原 worktree 执行：${JSON.stringify(reloadDirs)}`).toBeTruthy();
		expect(existsSync(join(wt2!.path, "reload.txt")) && !existsSync(join(dirReload, "reload.txt")), "/reload 返工改动应只落在原 worktree").toBeTruthy();
		await rt4.stopAndWait();
	} finally {
		rmSync(dirReload, { recursive: true, force: true });
	}
});

it("task-model/compact-state-and-get-task：精简纯 [SECTION] 状态块、Current/Next 游标、finish_task 推进步骤与 get_task 拉全量", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-compact-state-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-compact", deliverToBoss: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "完工提交验收" });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";

		// 1) Boss creates its own root task and maintains a Plan: the state block is a pure [SECTION], [TEAM] keeps only names plus full role names, and updating the Plan re-anchors nothing so the cache holds
		rt.setTask("完成状态块精简与游标改造");
		const rootTask = await rt.createTask("boss", "完成状态块精简与游标改造", undefined, undefined, {
			boundaries: ["永不 push", "不碰 node_modules/"],
			verify: "pnpm check",
		});
		const s1 = rt.stewardState();
		expect(s1, "应生成 boss 状态块").toBeTruthy();
		expect(!s1!.state.includes("<objective>") && !s1!.state.includes("</PLAN>") && !s1!.state.includes("<board>"), `状态块不应含 XML 标签：\n${s1!.state}`).toBeTruthy();
		expect(s1!.state.includes(`[TASKS active=1]\nCurrent: ${rootTask.taskId}`) && s1!.state.includes("完成状态块精简与游标改造"), `应包含自身根任务 [TASKS]：\n${s1!.state}`).toBeTruthy();
		expect(s1!.state.includes("- boundaries: 永不 push | 不碰 node_modules/"), "应保留紧凑边界").toBeTruthy();
		expect(s1!.state.includes("老周(manager)") && !s1!.state.includes("(m_fix)"), `TEAM 应只留姓名+完整角色名：\n${s1!.state}`).toBeTruthy();

		// 2) Boss calls updatePlan to update the four-step tri-state list: scope is unchanged (no re-anchor), but the newly generated state snapshot carries the tree structure for injection on re-anchor
		const pRes = rt.updatePlan("boss", {
			note: "分步推进",
			steps: [
				{ title: "实现游标", status: "done" },
				{ title: "补齐 get_task", status: "in_progress" },
				{ title: "精简 TEAM", status: "pending" },
				{ title: "全量单测", status: "pending" },
			],
		});
		expect(pRes.ok && pRes.message === "Plan updated", `updatePlan 应成功并返回零 Token 回执：${JSON.stringify(pRes)}`).toBeTruthy();
		const s2 = rt.stewardState();
		expect(s2!.scope === s1!.scope && s2!.lazyScope === s1!.lazyScope, "更新 Plan 绝不能改变 scope 或 lazyScope 触发重锚").toBeTruthy();
		expect(s2!.state.includes("1/4 steps · 分步推进") && s2!.state.includes("● 补齐 get_task"), `state 快照应携带树形结构：\n${s2!.state}`).toBeTruthy();

		// 3) Dispatch a member task with an optional contract; the member syncs its Plan and finishes into pending_review: the boss state block stays cache-stable (no re-anchor)
		const t1 = await rt.createTask("阿岩", "检查边界条件", undefined, undefined, { files: ["src/index.ts:12"], verify: "pnpm unit" });
		const wPlan = rt.updatePlan("w1", {
			note: "阅读边界",
			steps: [
				{ title: "扫描入口", status: "done" },
				{ title: "核对断言", status: "in_progress" },
			],
		});
		expect(wPlan.ok && wPlan.taskId === t1.taskId, `成员 updatePlan 应自动绑定单活跃工单：${JSON.stringify(wPlan)}`).toBeTruthy();
		const assignedWhileActive = rt.getTaskText();
		expect(assignedWhileActive.includes("1/2 · 核对断言"), `get_task() 应实时透视成员 k/N 进度与当前步：\n${assignedWhileActive}`).toBeTruthy();

		await rt.settlePending(2000);
		const s3 = rt.stewardState();
		expect(s3!.scope, `成员工单进入 pending_review 不应击穿 boss 状态块缓存：\n${s3!.state}`).toBe(s2!.scope);

		// 4) get_task() defaults to assigned (everyone's live state + goal-only task summaries); section="plan"/"all" pulls the full plan, and a taskId fetches full details
		const defaultAssigned = rt.getTaskText();
		expect(defaultAssigned.includes("[TEAM STATUS]") && defaultAssigned.includes(`pending_review: ${t1.taskId}`), `get_task() 默认应返回全员实时状态与待验收工单：\n${defaultAssigned}`).toBeTruthy();
		expect(!defaultAssigned.includes("[ACTIVE PLANS") && defaultAssigned.includes('get_task({ section: "plan" })')
				&& defaultAssigned.includes("检查边界条件") && !defaultAssigned.includes("- files:") && !defaultAssigned.includes("- verify:"), `get_task() 默认不应刷出整份计划树，且列表摘要只保留纯 goal：\n${defaultAssigned}`).toBeTruthy();
		const fullAll = rt.getTaskText({ section: "all" });
		expect(fullAll.includes("✓ 实现游标") && fullAll.includes("○ 全量单测") && fullAll.includes(t1.taskId), `get_task({ section: "all" }) 应返回完整步骤树与成员工单：\n${fullAll}`).toBeTruthy();
		const planOnly = rt.getTaskText({ section: "plan" });
		expect(planOnly.includes("✓ 实现游标") && !planOnly.includes("[ASSIGNED TASKS"), `get_task({ section: "plan" }) 应仅返回活跃计划树：\n${planOnly}`).toBeTruthy();
		const bossRootDetail = rt.getTaskText({ taskId: rootTask.taskId });
		expect(bossRootDetail.includes(`[TASK ${rootTask.taskId}]`) && bossRootDetail.includes("● 补齐 get_task"), `get_task(rootTaskId) 应返回根任务与步骤树：\n${bossRootDetail}`).toBeTruthy();
		const memberTaskDetail = rt.getTaskText({ taskId: t1.taskId });
		expect(memberTaskDetail.includes(`[TASK ${t1.taskId}]`) && memberTaskDetail.includes("检查边界条件")
				&& memberTaskDetail.includes("- files: src/index.ts:12") && memberTaskDetail.includes("- verify: pnpm unit"), `get_task(t1) 单条详情仍应保留完整契约字段：\n${memberTaskDetail}`).toBeTruthy();

		// 4b) update_task: revising a pending_review member task reactivates it to active automatically
		const updatedT1 = await rt.updateTask("boss", t1.taskId, { goal: "补充检查异常分支", verify: "pnpm check" });
		expect(updatedT1.ok && updatedT1.reactivated === true, `update_task 修改 pending_review 工单应自动重激活：${JSON.stringify(updatedT1)}`).toBeTruthy();
		await rt.settlePending(2000);
		expect(rt.getTaskText({ taskId: t1.taskId }).includes("补充检查异常分支"), "update_task 后详情应更新为新 goal").toBeTruthy();

		// 5) Lookup by name (codename): passing a Chinese name straight to writeNotes and fire works
		const notePath = rt.writeNotes("阿岩", "交接笔记内容");
		expect(notePath.endsWith("w1.md") && rt.readNotes("w1")?.includes("交接笔记内容"), `writeNotes 应支持传中文姓名：${notePath}`).toBeTruthy();
		const fired = await rt.fire(["阿青"]);
		expect(fired.ok && !rt.members().includes("w2"), `fire 应支持传中文姓名：${JSON.stringify(fired)}`).toBeTruthy();

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
