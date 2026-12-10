import { expect, it } from "vitest";
import { buildSampleTeam, deferred, drainPending, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load0 from "../../src/extension/plan-entry.ts";
import * as __load1 from "../../src/project/lock.ts";
import * as __load3 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as __load2 from "../../src/workflow/task-journal.ts";

import { existsSync, mkdtempSync, readFileSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/r2-1-cross-foreground-cancel：跨前台取消在跑工单应被拒；若被异端移除账本，原回合结算不得覆写报告或补发回执", async () => {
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
			return { status: "done", text: "A 正常完工" };
		};
		const t1 = await rtA.createTask("w1", "A 前台执行中的任务");
		await enteredA.promise;

		const cancelFromB = await rtB.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "B 尝试跨前台取消" });
		expect(!cancelFromB.ok && cancelFromB.message.includes("another live front-end session"), `在线跨前台取消应被拒绝：${JSON.stringify(cancelFromB)}`).toBeTruthy();
		expect(rtA.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId), "被拒后账本不应被破坏").toBeTruthy();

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
			return { status: "done", text: "A 晚到的完工正文" };
		};
		const t2 = await rtA.createTask("w1", "一次性会话任务");
		await enteredA.promise;

		const cancelledByB = await rtB.finishTask("boss", t2.taskId, { outcome: "cancelled", summary: "B 已取消" });
		expect(cancelledByB.ok, `B 取消应成功：${JSON.stringify(cancelledByB)}`).toBeTruthy();
		const reportAfterCancel = readFileSync(t2.reportPath, "utf8");
		expect(reportAfterCancel.includes("- status: failed") && reportAfterCancel.includes("error: cancelled"), `取消报告应为 failed：\n${reportAfterCancel}`).toBeTruthy();

		// Release A's original round: it must not overwrite failed with done, nor send a receipt to boss.
		holdA.resolve();
		await rtA.settlePending(2000);
		const reportAfterA = readFileSync(t2.reportPath, "utf8");
		expect(reportAfterA.includes("- status: failed") && !reportAfterA.includes("A 晚到的完工正文"), `A 晚到结算不得覆写已取消报告：\n${reportAfterA}`).toBeTruthy();
		expect(bossMsgsA.length, `A 不得为已取消工单补发完工回执：${JSON.stringify(bossMsgsA)}`).toBe(0);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

it("task-model/r2-2-branch-switch-plan-immutability：推进 Plan 步骤后切回旧分支，PlanEntry 深拷贝不可变且准确回滚", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { writePlanEntry, readPlanEntry } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-2-"));
	try {
		buildSampleTeam(dir);
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType: string, data?: unknown) => sm.appendCustomEntry(customType, data) };
		const fakeCtx = { sessionManager: sm };

		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const rootTask = await rt.createTask("boss", "分支回滚不可变性验证");
		rt.updatePlan("boss", {
			note: "阶段一",
			steps: [
				{ title: "步骤一", status: "in_progress" },
				{ title: "步骤二", status: "pending" },
			],
		});
		const snapV1 = rt.bossActivePlan()!.plan;
		writePlanEntry(fakePi as unknown as ExtensionAPI, { taskId: rootTask.taskId, task: rt.currentTask, bossPlan: snapV1 });
		const leafBeforeDone = sm.getLeafId();
		expect(leafBeforeDone, "写入首版 Plan 后应有会话叶子节点").toBeTruthy();

		// Try to tamper with the caller's reference in place: the session entry snapshot must not be polluted
		snapV1!.steps[0]!.status = "done";

		// Advance to step two and write a record for the new branch
		rt.updatePlan("boss", {
			note: "阶段二",
			steps: [
				{ title: "步骤一", status: "done" },
				{ title: "步骤二", status: "in_progress" },
			],
		});
		writePlanEntry(fakePi as unknown as ExtensionAPI, { taskId: rootTask.taskId, task: rt.currentTask, bossPlan: rt.bossActivePlan()?.plan ?? null });
		expect(rt.bossActivePlan()?.plan.steps[1]!.status, "新分支游标应指向步骤二").toBe("in_progress");

		// Switch back to the old branch from before completion and restore
		sm.branch(leafBeforeDone!);
		const restored = readPlanEntry(fakeCtx as unknown as ExtensionContext);
		expect(restored?.bossPlan, "切回旧分支应读回旧 Plan 快照").toBeTruthy();
		expect(restored!.bossPlan!.steps[0]!.status, `旧分支快照的 step-1 绝不能被原地改成 done：${JSON.stringify(restored!.bossPlan!.steps)}`).toBe("in_progress");
		rt.restoreBossBranchPlan(restored!);
		expect(rt.bossActivePlan()?.plan.steps[0]!.status === "in_progress" && rt.bossActivePlan()?.plan.note === "阶段一", "恢复后账本回到旧分支快照").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-2-per-task-plan-isolation：并行多任务角色必须显式指定 taskId，且各工单 Plan 互不串扰", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-2-multi-plan-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.pool.runTask = () => new Promise(() => {});
		const tA = await rt.createTask("m_fix", "修复模块 A");
		const tB = await rt.createTask("m_fix", "修复模块 B");

		// m_fix holds two active tasks: calling updatePlan without taskId must be rejected with a hint to name one explicitly
		const ambiguous = rt.updatePlan("m_fix", {
			steps: [
				{ title: "拆解", status: "in_progress" },
				{ title: "汇总", status: "pending" },
			],
		});
		expect(!ambiguous.ok && ambiguous.message.includes(tA.taskId) && ambiguous.message.includes(tB.taskId), `多活跃任务省略 taskId 应拒绝：${JSON.stringify(ambiguous)}`).toBeTruthy();

		const planA = rt.updatePlan("m_fix", {
			taskId: tA.taskId,
			note: "A 计划",
			steps: [
				{ title: "A-1", status: "in_progress" },
				{ title: "A-2", status: "pending" },
			],
		});
		const planB = rt.updatePlan("m_fix", {
			taskId: tB.taskId,
			note: "B 计划",
			steps: [
				{ title: "B-1", status: "done" },
				{ title: "B-2", status: "in_progress" },
			],
		});
		expect(planA.ok && planB.ok, "显式指定 taskId 后两条任务各自维护独立 Plan").toBeTruthy();
		expect(rt.getTaskText({ taskId: tA.taskId }).includes("A-1") && !rt.getTaskText({ taskId: tA.taskId }).includes("B-1"), "两条工单的 Plan 互不覆盖").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-3-finish-task-lock-conflict：项目锁冲突时结单必须报错，不写验收报告，重启后仍为 pending_review", async () => {
	const { acquireProjectLock } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-3-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-3", deliverToBoss: () => {} }));
		rt1.pool.runTask = async () => ({ status: "done", text: "首轮初稿" });
		const t1 = await rt1.createTask("w1", "修复任务");
		await rt1.settlePending(2000);
		expect(rt1.assignedTasksOf("w1")[0]?.state, "t1 应进入 pending_review").toBe("pending_review");

		// Hold the project state lock to simulate a cross-process SQLite lock conflict
		const releaseLock = acquireProjectLock(join(paths.locks, "state.sqlite"), "exclusive");
		try {
			const res = await rt1.finishTask("boss", t1.taskId, { outcome: "done", summary: "锁冲突时的验收结论" });
			expect(!res.ok && res.message.includes("could not write the task ledger"), `锁冲突时结单必须返回失败：${JSON.stringify(res)}`).toBeTruthy();
		} finally {
			releaseLock();
		}
		expect(rt1.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId && r.state === "pending_review"), "失败后内存账本不应提前删除工单").toBeTruthy();
		expect(!readFileSync(t1.reportPath, "utf8").includes("锁冲突时的验收结论"), "锁冲突失败时不应把验收结论写入报告").toBeTruthy();
		await rt1.stopAndWait();

		// Restart after the lock is released; closing still works normally
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-3", deliverToBoss: () => {} }));
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		const fin = await rt2.finishTask("boss", t1.taskId, { outcome: "done", summary: "锁释放后验收通过" });
		expect(fin.ok, `锁释放后结单应成功：${JSON.stringify(fin)}`).toBeTruthy();
		expect(rt2.assignedTasksOf("w1").length, "成功结单后应移除工单").toBe(0);
		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-4-normal-rework-recovery：普通（非隔离）工单返工中断后，重启与 /reload 均能恢复并更新报告", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-4-"));
	try {
		buildSampleTeam(dir);
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-4", deliverToBoss: () => {} }));
		const enteredRework = deferred<void>();
		let round = 0;
		rt1.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round === 1) return { status: "done", text: "普通任务初稿正文" };
			enteredRework.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "interrupted" };
		};

		const t1 = await rt1.createTask("w1", "普通非隔离任务");
		await rt1.settlePending(2000);
		expect(readFileSync(t1.reportPath, "utf8").includes("普通任务初稿正文"), "首轮应写出初稿报告").toBeTruthy();

		const talked = await rt1.reworkTask("boss", t1.taskId, "请把初稿改成终稿");
		expect(talked.ok, `打回返工应成功：${talked.message}`).toBeTruthy();
		await enteredRework.promise;
		await rt1.stopAndWait();

		// Reopen the same session: normal task rework must be recoverable and the final report overwritten
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-4", deliverToBoss: () => {} }));
		const prompts: string[] = [];
		rt2.pool.runTask = async (_name, prompt) => {
			prompts.push(prompt);
			return { status: "done", text: "普通任务返工终稿正文" };
		};
		expect(rt2.hasPausedTasks(), "重启后应检测到中断的普通工单返工").toBeTruthy();
		const resumed = rt2.resumeTasks();
		expect(resumed, `重启应恢复 1 条普通返工任务，实际 ${resumed}`).toBe(1);
		await rt2.settlePending(2000);

		expect(prompts.length === 1 && prompts[0]!.includes("get_task") && !prompts[0]!.includes("请把初稿改成终稿"), `恢复返工起跑提示必须指向最新契约、不再重贴旧指令：${JSON.stringify(prompts)}`).toBeTruthy();
		expect(rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.lastReworkText?.includes("请把初稿改成终稿") === true ||
				readFileSync(t1.reportPath, "utf8").includes("终稿"), "原返工指令必须仍在账本（[TASKS]/get_task 可读）").toBeTruthy();
		const reportFinal = readFileSync(t1.reportPath, "utf8");
		expect(reportFinal.includes("普通任务返工终稿正文"), `返工完成后报告应更新为终稿：\n${reportFinal}`).toBeTruthy();
		expect(rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "恢复完成后应回到 pending_review").toBe("pending_review");
		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-5-multi-nonwrite-rework-busy：非写成员忙时一次性打回多张待验收工单，全部重新入队、各自收到触发并回到 pending_review", async () => {
	const { readTasks } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-multi-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-5-multi", deliverToBoss: () => {} }));
		const inserts: string[] = [];
		let pendingAtInsert: string[] | null = null;
		let storedAtInsert: string[] | null = null;
		rt.pool.insert = async (_name, text) => {
			inserts.push(text);
			// At insert time (before the await returns), every reworked task must already be in pending and in the snapshot.
			pendingAtInsert = rt.snapshotReloadTasks().map((item) => item.taskId);
			storedAtInsert = readTasks(paths).map((item) => item.taskId);
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		let round = 0;
		const enteredRunning = deferred<void>();
		const holdRunning = deferred<void>();
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round <= 2) return { status: "done", text: `第 ${round} 条审查初稿` };
			enteredRunning.resolve();
			await holdRunning.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "第三条审查完成" };
		};

		// r1 is a non-write (reviewer): build up two pending_review tasks first, then dispatch a third to keep the member busy.
		const t1 = await rt.createTask("r1", "审查模块 A");
		await rt.settlePending(3000);
		const t2 = await rt.createTask("r1", "审查模块 B");
		await rt.settlePending(3000);
		const statesBefore = rt.assignedTasksOf("r1").map((r) => `${r.taskId}:${r.state}`).sort();
		expect(t1.taskId, "两条任务应各有独立 taskId").not.toBe(t2.taskId);
		expect(statesBefore.every((s) => s.endsWith(":pending_review")), `开局两条均应为 pending_review：${statesBefore}`).toBeTruthy();

		const t3 = await rt.createTask("r1", "审查模块 C");
		await enteredRunning.promise;

		// Explicitly reworkTask per task: the two pending_review tasks are reworked separately.
		const rw1 = await rt.reworkTask("boss", t1.taskId, "第一份初稿请补充边界测试后重提");
		expect(rw1.ok, `打回返工 t1 应成功：${rw1.message}`).toBeTruthy();
		const rw2 = await rt.reworkTask("boss", t2.taskId, "第二份初稿请补充边界测试后重提");
		expect(rw2.ok, `打回返工 t2 应成功：${rw2.message}`).toBeTruthy();

		// 1) Every reworked task must enter pending, be persisted to tasks.json, and each receives a trigger message.
		const reactivatedIds = [t1.taskId, t2.taskId];
		const inMemory = rt.snapshotReloadTasks().filter((item) => reactivatedIds.includes(item.taskId));
		expect(inMemory.length, `两条被打回工单应全部在内存 pending：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBe(2);
		for (const item of inMemory) {
			expect(item.reworkPrompt?.includes("补充边界测试"), `任务 ${item.taskId} 的 pending 应携带 reworkPrompt`).toBeTruthy();
			expect(Boolean(item.priorReportKey), `任务 ${item.taskId} 的 pending 应携带 priorReportKey 以覆写原报告`).toBeTruthy();
		}
		const storedAll = readTasks(paths).filter((item) => reactivatedIds.includes(item.taskId));
		expect(storedAll.length, `磁盘 tasks.json 应持久化两条返工任务：${JSON.stringify(readTasks(paths).map((i) => i.taskId))}`).toBe(2);
		for (const item of storedAll) {
			expect(item.reworkPrompt?.includes("补充边界测试") && Boolean(item.priorReportKey), `tasks.json 条目 ${item.taskId} 应带 reworkPrompt 与 priorReportKey`).toBeTruthy();
		}
		expect(inserts.length, `两条 rework_task 各插入一次，实际 ${inserts.length} 条：${JSON.stringify(inserts)}`).toBe(2);
		expect(inserts.every((text) => text.includes("补充边界测试")), `插入的触发消息应含打回内容：${JSON.stringify(inserts)}`).toBeTruthy();
		// At the moment of insertion (before any async wake-up completes) both tasks must already be persisted and recoverable.
		expect(pendingAtInsert !== null && reactivatedIds.every((id) => pendingAtInsert!.includes(id)), `第二条插入发生时两条返工都必须已在内存 pending：${JSON.stringify(pendingAtInsert)}`).toBeTruthy();
		expect(storedAtInsert !== null && reactivatedIds.every((id) => storedAtInsert!.includes(id)), `第二条插入发生时两条返工都必须已落盘 tasks.json：${JSON.stringify(storedAtInsert)}`).toBeTruthy();
		expect(t3.taskId !== t1.taskId && t3.taskId !== t2.taskId, "忙碌中的第三条任务不应被误打回").toBeTruthy();

		// 2) After the busy round ends both reworks return to pending_review, leaving no active orphan.
		//    These two rode along: there is no attributable formal reply, so each continues one round after the turn ends; hence draining to the end.
		holdRunning.resolve();
		expect((await drainPending(rt)), `返工续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBe(0);
		const afterReview = rt.assignedTasksOf("r1");
		for (const id of [t1.taskId, t2.taskId, t3.taskId]) {
			const rec = afterReview.find((r) => r.taskId === id);
			expect(rec?.state, `任务 ${id} 完成后应回到 pending_review：${JSON.stringify(afterReview.map((r) => `${r.taskId}:${r.state}`))}`).toBe("pending_review");
		}
		const leftover = rt.snapshotReloadTasks().map((item) => item.taskId);
		expect(!leftover.includes(t1.taskId) && !leftover.includes(t2.taskId), `返工完成后退回 pending 队列：${JSON.stringify(leftover)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-5-multi-nonwrite-rework-insert-fails：忙碌非写成员一次打回多张时插入触发失败，两条返工改走串行队列并全部执行完回到 pending_review", async () => {
	const { readTasks } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-insert-fail-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-5-insert-fail", deliverToBoss: () => {} }));
		const inserts: string[] = [];
		let pendingAtInsert: string[] | null = null;
		let storedAtInsert: string[] | null = null;
		rt.pool.insert = async (_name, text) => {
			inserts.push(text);
			pendingAtInsert = rt.snapshotReloadTasks().map((item) => item.taskId);
			storedAtInsert = readTasks(paths).map((item) => item.taskId);
			throw new Error("插入失败：成员会话已关闭");
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		const reworks: string[] = [];
		let round = 0;
		const enteredRunning = deferred<void>();
		const holdRunning = deferred<void>();
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round <= 2) return { status: "done", text: `第 ${round} 条审查初稿` };
			if (round === 3) {
				enteredRunning.resolve();
				await holdRunning.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
				return { status: "done", text: "第三条审查完成" };
			}
			reworks.push(`返工回合 ${round}`);
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "已补齐边界测试" };
		};

		const t1 = await rt.createTask("r1", "审查模块 A");
		await rt.settlePending(3000);
		const t2 = await rt.createTask("r1", "审查模块 B");
		await rt.settlePending(3000);
		const t3 = await rt.createTask("r1", "审查模块 C");
		await enteredRunning.promise;

		const rw1 = await rt.reworkTask("boss", t1.taskId, "初稿 1 请补充边界测试后重提");
		expect(rw1.ok, `触发插入失败不应让 reworkTask t1 整体失败：${rw1.message}`).toBeTruthy();
		const rw2 = await rt.reworkTask("boss", t2.taskId, "初稿 2 请补充边界测试后重提");
		expect(rw2.ok, `触发插入失败不应让 reworkTask t2 整体失败：${rw2.message}`).toBeTruthy();
		expect(inserts.length, `两条 rework_task 各尝试插入一次，实际 ${inserts.length} 条`).toBe(2);
		// On insert failure the fallback is not "skip": both reworks stay in pending and the snapshot, waiting for the serial queue.
		expect(pendingAtInsert !== null && [t1.taskId, t2.taskId].every((id) => pendingAtInsert!.includes(id)), `插入失败后两条返工都应仍在内存 pending：${JSON.stringify(pendingAtInsert)}`).toBeTruthy();
		expect(storedAtInsert !== null && [t1.taskId, t2.taskId].every((id) => storedAtInsert!.includes(id)), `插入失败后两条返工都应仍在 tasks.json：${JSON.stringify(storedAtInsert)}`).toBeTruthy();

		holdRunning.resolve();
		expect((await drainPending(rt)), `返工续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBe(0);
		expect(reworks.length, `两条返工都应被串行队列执行，实际 ${reworks.length} 条：${JSON.stringify(reworks)}`).toBe(2);
		const after = rt.assignedTasksOf("r1");
		for (const id of [t1.taskId, t2.taskId, t3.taskId]) {
			const rec = after.find((r) => r.taskId === id);
			expect(rec?.state, `任务 ${id} 完成后应回到 pending_review：${JSON.stringify(after.map((r) => `${r.taskId}:${r.state}`))}`).toBe("pending_review");
		}
		const leftover = rt.snapshotReloadTasks().map((item) => item.taskId);
		expect(!leftover.includes(t1.taskId) && !leftover.includes(t2.taskId), `返工完成后退回 pending 队列：${JSON.stringify(leftover)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-5-multi-nonwrite-rework-cancel-during-insert：插入触发期间被取消的那条返工不挂并行、不再执行，其余照常执行完回到 pending_review", async () => {
	const { readTasks } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-cancel-insert-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r2-5-cancel-insert", deliverToBoss: () => {} }));
		const inserts: string[] = [];
		let cancelledId = "";
		rt.pool.insert = async (_name, text) => {
			inserts.push(text);
			// Simulate the supervisor cancelling one of the reworks while the member handles the trigger message.
			await rt.finishTask("boss", cancelledId, { outcome: "cancelled", summary: "插入期间取消" });
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		const reworks: string[] = [];
		let round = 0;
		const enteredRunning = deferred<void>();
		const holdRunning = deferred<void>();
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round <= 2) return { status: "done", text: `第 ${round} 条审查初稿` };
			if (round === 3) {
				enteredRunning.resolve();
				await holdRunning.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
				return { status: "done", text: "第三条审查完成" };
			}
			reworks.push(`返工回合 ${round}`);
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "已补齐边界测试" };
		};

		const t1 = await rt.createTask("r1", "审查模块 A");
		await rt.settlePending(3000);
		const t2 = await rt.createTask("r1", "审查模块 B");
		await rt.settlePending(3000);
		const t3 = await rt.createTask("r1", "审查模块 C");
		await enteredRunning.promise;

		cancelledId = t1.taskId;
		const rw1 = await rt.reworkTask("boss", t1.taskId, "初稿 1 请补充边界测试后重提");
		expect(!rw1.ok, `插入期间被取消的单条返工应显式失败：${JSON.stringify(rw1)}`).toBeTruthy();
		const rw2 = await rt.reworkTask("boss", t2.taskId, "初稿 2 请补充边界测试后重提");
		expect(rw2.ok, `未取消的返工 t2 应成功：${rw2.message}`).toBeTruthy();
		// finish_task cancellation also inserts a notice for the member, so only the two rework-trigger messages are counted.
		expect(inserts.filter((text) => text.includes("补充边界测试")).length, `两条返工应各插入一次，实际 ${JSON.stringify(inserts)}`).toBe(2);
		expect(!rt.snapshotReloadTasks().some((item) => item.taskId === cancelledId), `被取消的返工不应再留在 pending：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBeTruthy();
		expect(!readTasks(paths).some((item) => item.taskId === cancelledId), `被取消的返工不应再留在 tasks.json：${JSON.stringify(readTasks(paths).map((i) => i.taskId))}`).toBeTruthy();

		holdRunning.resolve();
		expect((await drainPending(rt)), `返工续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBe(0);
		// The uncancelled one first piggybacks on the current round (a successful insert puts it in concurrentTasks without starting a parallel round);
		// But it has no formal reply of its own to attribute, so per F8 it continues one round after the main turn ends instead of reusing that turn's body.
		expect(reworks.length, `未被取消的返工应在主回合结束后续跑一轮，实际 ${reworks.length} 条：${JSON.stringify(reworks)}`).toBe(1);
		const after = rt.assignedTasksOf("r1");
		expect(!after.some((r) => r.taskId === cancelledId), `被取消的返工不应留在账本：${JSON.stringify(after.map((r) => r.taskId))}`).toBeTruthy();
		for (const id of [t2.taskId, t3.taskId]) {
			const rec = after.find((r) => r.taskId === id);
			expect(rec?.state, `任务 ${id} 完成后应回到 pending_review：${JSON.stringify(after.map((r) => `${r.taskId}:${r.state}`))}`).toBe("pending_review");
		}
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r2-5-truncated-goal-get-task：草案生成前新任务目标超长被截断时，get_task() 应返回完整目标全文", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const tailMarker = "末尾关键要求：必须保留全部兼容接口并输出回滚脚本";
		const longGoal = `${"前置背景描述与上下文细节。".repeat(30)}${tailMarker}`;
		rt.setTask(longGoal);

		const state = rt.stewardState()?.state ?? "";
		expect(state.includes("full goal: get_task()") && !state.includes(tailMarker), `超长目标应在 [GOAL] 截断并提示 get_task()：\n${state}`).toBeTruthy();
		const full = rt.getTaskText();
		expect(full.includes("[GOAL]") && full.includes(tailMarker), `草案尚未生成时 get_task() 必须返回完整目标：\n${full}`).toBeTruthy();
		const byGoalId = rt.getTaskText({ taskId: "goal" });
		expect(byGoalId.includes(tailMarker), `get_task({ taskId: "goal" }) 也应返回完整目标：\n${byGoalId}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/empty-body：空/纯空白正文不得建单或写笔记，非空正文原样落盘", async () => {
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
		expect(rejected.includes("task text cannot be empty"), `空白正文应被可读拒绝，实际 ${JSON.stringify(rejected)}`).toBeTruthy();
		expect(ledgerCount(), `空白正文不得进账本，实际 ${before} -> ${ledgerCount()}`).toBe(before);
		expect(diskTaskIds().length, `空白正文不得落盘，实际 ${JSON.stringify(diskTaskIds())}`).toBe(0);

		// 2) The focused-member direct-chat entry point goes through the same validation.
		rt.focusOn("w1");
		let sayRejected = "";
		try {
			await rt.sayFocused("\t  \n");
		} catch (error) {
			sayRejected = (error as Error).message;
		}
		expect(sayRejected.includes("task text cannot be empty"), `sayFocused 空白正文应被拒，实际 ${JSON.stringify(sayRejected)}`).toBeTruthy();
		expect(ledgerCount(), `sayFocused 空白正文不得进账本，实际 ${before} -> ${ledgerCount()}`).toBe(before);
		expect(diskTaskIds().length, `sayFocused 空白正文不得落盘，实际 ${JSON.stringify(diskTaskIds())}`).toBe(0);

		// 3) A whitespace-only note writes nothing, overwrites nothing, and creates no empty file.
		let noteRejected = "";
		try {
			rt.writeNotes("w1", "   ");
		} catch (error) {
			noteRejected = (error as Error).message;
		}
		expect(noteRejected.includes("note content cannot be empty"), `空白笔记应被拒，实际 ${JSON.stringify(noteRejected)}`).toBeTruthy();
		const notePath = join(paths.notes, "w1.md");
		expect(!existsSync(notePath), `空白笔记不得产生文件：${notePath}`).toBeTruthy();
		rt.writeNotes("w1", "交接笔记：先看 src/index.ts");
		expect(readFileSync(notePath, "utf8"), "正常笔记应原样落盘").toBe("交接笔记：先看 src/index.ts");
		try {
			rt.writeNotes("w1", "  \n \t ");
		} catch {
			// The rejection copy is already asserted; this only verifies nothing was overwritten.
		}
		expect(readFileSync(notePath, "utf8"), `空白笔记不得覆盖已有内容，实际 ${JSON.stringify(readFileSync(notePath, "utf8"))}`).toBe("交接笔记：先看 src/index.ts");

		// 4) Control: leading/trailing whitespace with non-empty content is still accepted and the persisted body equals the input byte for byte.
		const body = "  改 A  边界测试  ";
		const task = await rt.createTask("w1", body);
		const stored = rt.assignedTasksOf("w1").find((t) => t.taskId === task.taskId);
		expect(task.taskId !== undefined && stored !== undefined, "非空正文应正常建单").toBeTruthy();
		expect(stored!.text, `落盘正文必须原样保留（不做 trim），实际 ${JSON.stringify(stored?.text)}`).toBe(body);
		expect(diskTaskIds().includes(task.taskId), "非空正文应进任务账本").toBeTruthy();

		// 5) Blank body + dispatch contract: the contract must not "rescue" a blank body into a task. `formatTaskBrief()` produces a non-empty payload
		//    as soon as one contract field exists, so the emptiness check must come before assembling it. Both entry points, boss dispatch and
		//    member delegation, must reject it with zero new ledger and tasks.json rows; a legitimate body's contract is still assembled in full.
		const beforeBrief = ledgerCount();
		const idsBefore = diskTaskIds();
		const blankBrief = {
			files: ["src/index.ts"],
			context: "已核实入口在 createTask",
			boundaries: "只改 src/workflow/runtime.ts",
			verify: "pnpm unit",
		};
		for (const blank of ["   ", "\t\n", " \n\t "]) {
			let briefRejected = "";
			try {
				await rt.createTask("w1", blank, undefined, undefined, blankBrief);
			} catch (error) {
				briefRejected = (error as Error).message;
			}
			expect(briefRejected.includes("task text cannot be empty"), `空白正文带契约必须被拒，实际 ${JSON.stringify(briefRejected)}于 ${JSON.stringify(blank)}`).toBeTruthy();
			expect(ledgerCount(), `空白正文带契约不得进账本，实际 ${beforeBrief} -> ${ledgerCount()}`).toBe(beforeBrief);
			expect(JSON.stringify(diskTaskIds()), `空白正文带契约不得落盘，实际 ${JSON.stringify(diskTaskIds())}`).toBe(JSON.stringify(idsBefore));
		}

		// 5b) The member delegation entry point (a manager's delegate event) rejects it too, creating no task and writing no ledger row.
		const delegateReplies: string[] = [];
		rt.pool.insert = async (_name, message) => {
			delegateReplies.push(String(message ?? ""));
			return "";
		};
		await rt.handleDelegate({ name: "m_fix", generation: 1 }, { kind: "delegate", requestId: "dlg-blank", generation: 1, task: "  ", target: "w1", ...blankBrief });
		expect(ledgerCount(), `委派空白正文不得进账本，实际 ${beforeBrief} -> ${ledgerCount()}`).toBe(beforeBrief);
		expect(JSON.stringify(diskTaskIds()), `委派空白正文不得落盘，实际 ${JSON.stringify(diskTaskIds())}`).toBe(JSON.stringify(idsBefore));
		expect(delegateReplies.some((text) => text.includes("task text cannot be empty")), `委派空白正文应回执可读错误，实际 ${JSON.stringify(delegateReplies)}`).toBeTruthy();

		// 5c) Control: a legitimate body plus a contract — the contract must be assembled in full and the body kept as is.
		const briefTask = await rt.createTask("w1", "修 createTask 判空顺序", undefined, undefined, blankBrief);
		const briefStored = rt.assignedTasksOf("w1").find((t) => t.taskId === briefTask.taskId);
		expect(briefStored, "合法正文带契约应正常建单").not.toBe(undefined);
		expect(briefStored!.text.startsWith("修 createTask 判空顺序"), `正文应保留在最前，实际 ${JSON.stringify(briefStored!.text.slice(0, 40))}`).toBeTruthy();
		for (const line of ["- files: src/index.ts", "- context: 已核实入口在 createTask", "- boundaries: 只改 src/workflow/runtime.ts", "- verify: pnpm unit"]) {
			expect(briefStored!.text.includes(line), `契约缺少「${line}」：${briefStored!.text}`).toBeTruthy();
		}

		// 6) Note cap and lock: an over-long single note must keep the leading signature; writeNotes and member note appends share one path lock.
		const { appendBoundedNote, MAX_NOTES_CHARS, notesLockName } = __load3;
		const { ProjectBusyError, acquireProjectLock } = __load1;
		const heading = "—— 阿岩 · 2026-12-04T00:00:00.000Z";
		appendBoundedNote(notePath, `${heading}\n${"A".repeat(MAX_NOTES_CHARS + 500)}`, MAX_NOTES_CHARS, paths.locks);
		const clipped = readFileSync(notePath, "utf8");
		expect(clipped.length, `笔记总长应受限，实际 ${clipped.length}`).toBeLessThanOrEqual(MAX_NOTES_CHARS);
		expect(clipped.includes(heading), `超长笔记必须保留头部署名，实际开头 ${JSON.stringify(clipped.slice(0, 60))}`).toBeTruthy();
		expect(clipped.includes("this note is too long"), "超长笔记应显式标注中间省略").toBeTruthy();
		const release = acquireProjectLock(join(paths.locks, notesLockName(notePath)), "exclusive");
		try {
			let writeError;
			try {
				rt.writeNotes("w1", "boss 整份覆盖");
			} catch (error) {
				writeError = error;
			}
			expect(writeError instanceof ProjectBusyError, `锁被占时 writeNotes 应报 ProjectBusyError，实际 ${String(writeError)}`).toBeTruthy();
			let appendError;
			try {
				appendBoundedNote(notePath, "成员追加一条", MAX_NOTES_CHARS, paths.locks);
			} catch (error) {
				appendError = error;
			}
			expect(appendError instanceof ProjectBusyError, `锁被占时成员笔记追加应报 ProjectBusyError，实际 ${String(appendError)}`).toBeTruthy();
		} finally {
			release();
		}
		expect(readFileSync(notePath, "utf8"), "锁冲突期间两条路径都不得改写文件").toBe(clipped);
		rt.writeNotes("w1", "new body");
		expect(readFileSync(notePath, "utf8"), "writeNotes 应整份覆盖").toBe("new body");
		appendBoundedNote(notePath, "追加", MAX_NOTES_CHARS, paths.locks);
		expect(readFileSync(notePath, "utf8").includes("追加"), "释放锁后追加应生效").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
