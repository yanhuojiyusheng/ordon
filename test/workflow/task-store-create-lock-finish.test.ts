/**
 * Domain B (`task-ledger-persist`): normal and racing paths for lock busy / finish / rework / receipts.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ProjectBusyError } from "../../src/project/lock.ts";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskLedgerUnpersistedError,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	assertTalkDelivered,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	failureOf,
	failureOfSync,
	holdLockElsewhere,
	ledgerBytes,
	ledgerIds,
	NO_RETRY,
	observeDelivery,
	runSnapshot,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
	unpersistedReason,
} from "./_ledger-fixture.ts";

// ---------------------------------------------------------------- A. Normal path

it("task-ledger-persist/A1-正常：无竞争时建单成功、盘与内存一致，且不产生任何未落盘告警", async () => {
	const fixture = freshProject("ledger-ok");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ok",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		const created = await rt.createTask("w1", "正常建单");
		const taskId = created.taskId;
		expect(
			warnings.length,
			`正常路径不得告警：${JSON.stringify(warnings)}`,
		).toBe(0);
		expect(
			ledgerIds(fixture.paths).includes(taskId),
			`盘上必须真写进这条：${JSON.stringify(ledgerIds(fixture.paths))}`,
		).toBeTruthy();
		expect(rt.assignedTasks.has(taskId), "内存账本必须与盘一致").toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/A2-正常：锁释放后下一次调用自然成功，写盘成功前内存不前进", async () => {
	const fixture = freshProject("ledger-ok-retry");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{
			taskId: "t-keep-normal",
			target: "w2",
			assigner: "boss",
			assignerLabel: "boss",
			text: "他人工单",
			state: "pending_review",
			reportPath: reportFile(fixture.paths, "t-keep-normal"),
			createdAt: 1,
			lastReportText: "他人工单的交卷正文",
			reportedDone: true,
		},
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ok-retry",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const lock = await holdLockElsewhere(fixture.paths);
	expect(
		lock.ok,
		"前置：子进程必须真的占住项目锁（否则本用例什么也没测到）",
	).toBeTruthy();
	try {
		// A non-strict mutate degrades when the lock is busy (callback not run, disk untouched, memory untouched).
		let ran = 0;
		const degraded = rt.tasks.mutateAssignedTasks(
			(tasks, markDirty) => {
				ran += 1;
				tasks.set("t-should-not-appear", {
					taskId: "t-should-not-appear",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "锁忙时不该落地的变更",
					state: "active",
					reportPath: reportFile(fixture.paths, "t-should-not-appear"),
					createdAt: 2,
				});
				markDirty();
				return "applied";
			},
			{ retry: NO_RETRY },
		);
		expect(
			degraded.applied,
			`锁忙降级必须显式返回 applied:false：${JSON.stringify(degraded)}`,
		).toBe(false);
		expect(
			unpersistedReason(degraded),
			`锁忙降级原因必须是 busy：${JSON.stringify(degraded)}`,
		).toBe("busy");
		expect(ran, `锁忙降级时回调不得执行（实际执行 ${ran} 次）`).toBe(0);
		expect(
			!rt.assignedTasks.has("t-should-not-appear"),
			"锁忙时内存也不得前进（否则就是幽灵任务）",
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes("t-should-not-appear"),
			"锁忙时盘上也不得有这条",
		).toBeTruthy();
		expect(
			warnings.some((text) => text.includes("nothing was persisted this time")),
			`锁忙必须告警「未落盘」：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		// A foreign order survives field by field (neither a write failure nor a busy lock may overwrite someone else's whole ledger).
		const keep = readTaskLedger(fixture.paths).get("t-keep-normal");
		expect(
			keep?.lastReportText,
			`他人工单正文必须原样：${JSON.stringify(keep)}`,
		).toBe("他人工单的交卷正文");
	} finally {
		await lock.release();
	}
	// After the lock is released the same change really lands on disk.
	const now = rt.tasks.mutateAssignedTasks(
		(tasks, markDirty) => {
			tasks.set("t-now-applied", {
				taskId: "t-now-applied",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "锁释放后落地",
				state: "active",
				reportPath: reportFile(fixture.paths, "t-now-applied"),
				createdAt: 3,
			});
			markDirty();
			return "applied";
		},
		{ retry: NO_RETRY },
	);
	expect(
		now.applied,
		`锁释放后必须真的执行回调并落盘：${JSON.stringify(now)}`,
	).toBe(true);
	expect(
		now.applied === true && now.value === "applied",
		`成功分支必须带回回调结果：${JSON.stringify(now)}`,
	).toBeTruthy();
	expect(
		ledgerIds(fixture.paths).includes("t-now-applied"),
		"锁释放后该变更必须写进盘",
	).toBeTruthy();
	expect(
		ledgerIds(fixture.paths).includes("t-keep-normal"),
		"他人工单不得被整份覆盖掉",
	).toBeTruthy();
	rt.stop();
});
// ---------------------------------------------------------------- B. real entry points: strict task creation

it("task-ledger-persist/B1-锁忙建单：createTask 抛可重试错误，盘上无该 id、内存无残留、无 pending/worktree 泄漏", async () => {
	const fixture = freshProject("ledger-create-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-create-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const lock = await holdLockElsewhere(fixture.paths);
	expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
	const before = ledgerBytes(fixture.paths);
	const taskId = "t-20261203120000-create-busy";
	try {
		const error = await failureOf(async () => {
			await rt.createTask("w1", "锁忙建单", "boss", undefined, undefined);
		}, "预期必抛");
		expect(error, "锁忙时建单必须失败（不能返回成功回执掩盖没落盘）").not.toBe(
			undefined,
		);
		expect(
			error instanceof TaskLedgerUnpersistedError,
			`建单必须抛可重试的账本错误：${error?.name}: ${error?.message}`,
		).toBeTruthy();
		expect(
			unpersistedReason(error),
			`原因应为锁忙：${unpersistedReason(error)}`,
		).toBe("busy");
		expect(
			error.message.includes("nothing was persisted this time") && error.message.includes("please retry later"),
			`文案要写清未落盘与可重试：${error.message}`,
		).toBeTruthy();
		expect(
			error.cause instanceof ProjectBusyError,
			`必须保留 ProjectBusyError 作为 cause：${error.cause}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(taskId),
			"盘上不得出现该 taskId",
		).toBeTruthy();
		expect(ledgerBytes(fixture.paths), "盘上账本必须逐字节不变").toBe(before);
		expect(
			rt.pending.size,
			`不得留下 pending 残留：${JSON.stringify([...rt.pending.keys()])}`,
		).toBe(0);
		expect(
			rt.taskPromises.size === 0 && rt.taskQueues.size === 0,
			"不得留下回合/队列残留",
		).toBeTruthy();
		expect(
			rt.assignedTasks.size,
			`内存账本不得留下这条：${JSON.stringify([...rt.assignedTasks.keys()])}`,
		).toBe(0);
	} finally {
		await lock.release();
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- C. real entry points: settling

it("task-ledger-persist/C1-锁忙结单：finishTask 不谎报 done，盘上行仍在、内存一致，释放后重试成功", async () => {
	const fixture = freshProject("ledger-finish-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "初稿" });
	const taskId = "t-20261203120000-finish-busy";
	try {
		await rt.insert("w1", "结单锁忙", { taskId });
		await rt.settlePending(3000);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			const res = await rt.finishTask("boss", taskId, {
				outcome: "done",
				summary: "锁忙时的验收",
			});
			expect(
				!res.ok,
				`锁忙时结单不得报成功：${JSON.stringify(res)}`,
			).toBeTruthy();
			expect(
				res.ok === true && res.outcome === "done",
				`不得返回 done 成功语义：${JSON.stringify(res)}`,
			).toBe(false);
			expect(
				res.message.includes("nothing was persisted this time"),
				`失败文案要写清未落盘：${res.message}`,
			).toBeTruthy();
			expect(
				warnings.some((text) => text.includes("nothing was persisted this time")),
				`结单失败必须同时告警：${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				ledgerIds(fixture.paths).includes(taskId),
				"盘上该行必须仍在（不得谎报已结单）",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"盘上状态不得被推进",
			).toBe("pending_review");
			expect(
				rt.assignedTasks.get(taskId)?.state,
				"内存账本必须与盘一致（不得先删后写）",
			).toBe("pending_review");
			expect(
				rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId),
				"成员 [TASKS] 中该任务必须仍在",
			).toBeTruthy();
			expect(
				!existsSync(reportFile(fixture.paths, taskId)) ||
					!readFileSync(reportFile(fixture.paths, taskId), "utf8").includes(
						"锁忙时的验收",
					),
				"锁忙失败不得把验收结论写进报告",
			).toBeTruthy();
		} finally {
			await lock.release();
		}
		const retried = await rt.finishTask("boss", taskId, {
			outcome: "done",
			summary: "锁释放后验收通过",
		});
		expect(
			retried.ok,
			`锁释放后结单必须成功：${JSON.stringify(retried)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(taskId),
			"锁释放后该行必须真的从盘上删除",
		).toBeTruthy();
		expect(rt.assignedTasksOf("w1").length, "内存账本也必须同步删除").toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- C2. reactivated by another foreground while settling waits

it("task-ledger-persist/C2-结单等待期另一前台打回重激活：锁内行指纹不符就不删行、不写报告", async () => {
	const fixture = freshProject("ledger-finish-reactivated");
	buildTeam(fixture);
	const taskId = "t-20261207160000-finish-reactivated";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "等待期被重新激活",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: runSnapshot({
				sessionId: "sess-finish-reactivated",
				acceptedAt: 1,
				started: { at: 2 },
			}),
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-reactivated",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "等待期被重新激活",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.writers.set(taskId, "w1");
	let abortCalled = false;
	// Phase 1's 5s abort wait is exactly the two-foreground window: let "another foreground" complete rework_task's ledger reactivation here.
	// The old implementation only re-checked "is the row still there" inside the lock, so it deleted this freshly reactivated row as if it were the old one.
	rt.pool.abort = async () => {
		abortCalled = true;
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		row.state = "active";
		row.reportedDone = false;
		row.lastReworkText = "打回：请补测试";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 3,
			started: { at: 4 },
		};
		writeTaskLedger(fixture.paths, ledger);
	};
	try {
		const res = await rt.finishTask("boss", taskId, { outcome: "cancelled" });
		expect(abortCalled, "前置：结单必须真的经过中止窗口").toBeTruthy();
		expect(
			!res.ok,
			`等待期被重激活后结单不得报成功：${JSON.stringify(res)}`,
		).toBeTruthy();
		expect(
			res.message.includes("sent back for rework") && res.message.includes("reactivated"),
			`拒绝文案必须点明行已被另一前台改过：${res.message}`,
		).toBeTruthy();
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.lastReworkText,
			`刚重激活的行不得被旧快照删掉：${JSON.stringify(row)}`,
		).toBe("打回：请补测试");
		expect(
			!existsSync(reportFile(fixture.paths, taskId)),
			"冲突结单不得写报告（报告会把刚重激活的一轮当成已结单）",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- D. real entry points: rework / receipts / roster

it("task-ledger-persist/D1-锁忙返工：sendTalk 显式失败（不投递/不入队/盘不动），释放后返工真正落盘并投递", async () => {
	const fixture = freshProject("ledger-rework-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const prompts: string[] = [];
	let runs = 0;
	rt.pool.runTask = async (_name, prompt) => {
		runs += 1;
		prompts.push(prompt);
		return doneOutcome("完成");
	};
	observations.prompts = prompts;
	const taskId = "t-20261203120000-rework-busy";
	try {
		await rt.insert("w1", "返工锁忙", { taskId });
		await rt.settlePending(3000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：先进入 pending_review",
		).toBe("pending_review");
		const runsBefore = runs;
		const before = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			// Real entry: a manager sends it back. The rework activation and the run snapshot must persist in one go; if they cannot, it must fail explicitly.
			const talk = await rt.reworkTask("boss", taskId, "打回：请补测试");
			expect(
				!talk.ok,
				`锁忙时返工必须显式失败（不能返回成功却只把消息发出去）：${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				talk.message.includes(taskId),
				`失败文案必须带 taskId：${talk.message}`,
			).toBeTruthy();
			expect(
				talk.message.includes("ledger was not persisted"),
				`失败文案必须写清账本未落盘：${talk.message}`,
			).toBeTruthy();
			expect(
				talk.message.includes("was not sent"),
				`失败文案必须写清消息未发出：${talk.message}`,
			).toBeTruthy();
			expect(
				!/reason=/.test(talk.message),
				`不得把英文 reason 码甩给调用方：${talk.message}`,
			).toBeTruthy();
			expect(
				observations.inserts.length,
				`未落盘时一条消息都不能投递：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			).toBe(0);
			expect(runs, `未落盘时不得起返工回合：runs ${runsBefore} → ${runs}`).toBe(
				runsBefore,
			);
			expect(
				!rt.pending.has(taskId),
				"未落盘时不得挂内存 pending",
			).toBeTruthy();
			expect(
				!rt.concurrentTasks.has(taskId),
				"未落盘时不得占并发槽",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				"盘上字节必须一字不动",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"盘上状态不得被推进",
			).toBe("pending_review");
			expect(rt.assignedTasks.get(taskId)?.state, "内存必须与盘一致").toBe(
				"pending_review",
			);
		} finally {
			await lock.release();
		}
		// After the lock is released the same rework action really lands on disk, and only then may delivery happen.
		const again = await rt.reworkTask(
			"boss",
			taskId,
			"打回：请补测试（锁已释放）",
		);
		expect(
			again.ok,
			`锁释放后打回必须成功：${JSON.stringify(again)}`,
		).toBeTruthy();
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`返工必须落成 active：${JSON.stringify(ledged)}`,
		).toBe("active");
		expect(ledged?.reportedDone, "返工必须把 reportedDone 清掉").not.toBe(true);
		expect(
			typeof ledged?.run?.priorReportKey,
			`返工 run 快照必须带 priorReportKey 并已落盘：${JSON.stringify(ledged?.run)}`,
		).toBe("string");
		expect(
			ledged?.run?.reworkPrompt?.includes("锁已释放"),
			`返工正文必须随 run 快照一起落盘：${JSON.stringify(ledged?.run?.reworkPrompt)}`,
		).toBe(true);
		assertTalkDelivered(observations, "锁释放后的返工");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D2-锁忙回执：deliverReport 落库不抛错、告警未落盘、盘字节不变，释放后落盘", async () => {
	const fixture = freshProject("ledger-report-busy");
	buildTeam(fixture);
	// Seed one in-flight order directly in ledger format (no dispatch, no round started) to keep concurrent interference off the receipt path.
	seedLedger(fixture.paths, [
		{
			taskId: "t-20261203120000-report-busy",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "回执锁忙",
			state: "active",
			reportPath: reportFile(fixture.paths, "t-20261203120000-report-busy"),
			createdAt: 1,
			generation: 1,
		},
	]);
	const taskId = "t-20261203120000-report-busy";
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	const report = (text: string) =>
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text,
		});
	try {
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：盘上是 active",
		).toBe("active");
		const beforeBytes = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			// Real entry: the member's delivery receipt (the non-strict mutate at runtime-delivery.ts:423).
			report("锁忙时的交卷正文");
			expect(
				warnings.some((text) => text.includes("nothing was persisted this time")),
				`回执落库失败必须告警未落盘：${JSON.stringify(warnings)}`,
			).toBeTruthy();
			const disk = readTaskLedger(fixture.paths).get(taskId);
			expect(
				disk?.state,
				`盘上状态不得被推进成 pending_review：${JSON.stringify(disk)}`,
			).toBe("active");
			expect(disk?.lastReportText, "盘上不得出现未落盘的交卷正文").toBe(
				undefined,
			);
			expect(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"锁忙时账本必须逐字节不变",
			).toBeTruthy();
			expect(
				rt.assignedTasks.get(taskId)?.state,
				"内存必须与盘一致（不得先写内存）",
			).toBe("active");
			expect(
				rt.assignedTasks.get(taskId)?.lastReportText,
				"未落盘正文不得进内存",
			).toBe(undefined);
		} finally {
			await lock.release();
		}
		report("锁释放后的交卷正文");
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`回执必须真的落成 pending_review：${JSON.stringify(after)}`,
		).toBe("pending_review");
		expect(
			after?.lastReportText,
			`交卷正文必须写进盘：${JSON.stringify(after)}`,
		).toBe("锁释放后的交卷正文");
		expect(
			rt.assignedTasks.get(taskId)?.lastReportText,
			"内存必须同步到落盘结果",
		).toBe("锁释放后的交卷正文");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D3-锁忙花名册：fire 显式失败（不谎报暂离）、盘上花名册与账本均不变，释放后一次成功且账本清干净", async () => {
	const fixture = freshProject("ledger-roster-busy");
	buildTeam(fixture);
	// Before the fire the disk holds one in-flight record for w2: the successful cleanup definitely passes through runtime-roster.ts:634.
	seedLedger(fixture.paths, [
		{
			taskId: "t-roster-busy",
			target: "w2",
			assigner: "boss",
			assignerLabel: "boss",
			text: "在途的活",
			state: "active",
			reportPath: reportFile(fixture.paths, "t-roster-busy"),
			createdAt: 1,
		},
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-roster-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		let blocked;
		try {
			blocked = await rt.fire(["w2"]);
		} finally {
			await lock.release();
		}
		// The roster commit also needs the project lock: a busy lock must fail the whole fire explicitly, never report "away" while the person is still on disk.
		expect(
			!blocked.ok,
			`锁忙时 fire 必须显式失败：${JSON.stringify(blocked)}`,
		).toBeTruthy();
		expect(
			blocked.message.includes("Another Steward process"),
			`失败文案要点明锁忙：${blocked.message}`,
		).toBeTruthy();
		expect(
			loadTeam(fixture.paths).members.w2,
			"盘上 w2 必须仍在（不得谎报暂离）",
		).not.toBe(undefined);
		expect(rt.team.members.w2, "内存花名册必须与盘一致").not.toBe(undefined);
		expect(
			ledgerIds(fixture.paths).includes("t-roster-busy"),
			"锁忙时账本行必须仍在",
		).toBeTruthy();
		expect(
			rt.assignedTasks.has("t-roster-busy"),
			"内存账本必须与盘一致",
		).toBeTruthy();
		// After release the same fire really lands on disk: the member is away and the ledger row is deleted.
		const fired = await rt.fire(["w2"]);
		expect(
			fired.ok,
			`锁释放后 fire 必须成功：${JSON.stringify(fired)}`,
		).toBeTruthy();
		expect(loadTeam(fixture.paths).members.w2, "盘上 w2 必须已暂离").toBe(
			undefined,
		);
		expect(
			!ledgerIds(fixture.paths).includes("t-roster-busy"),
			"账本行必须真的删除",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has("t-roster-busy"),
			"内存账本也必须同步删除",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E. bad reads / bad writes fail closed

it("task-ledger-persist/E1-读坏：账本变坏 JSON 后 fail-closed，字节完全不动、非 strict 不抛到主链、告警「损坏」", async () => {
	const fixture = freshProject("ledger-corrupt");
	buildTeam(fixture);
	// First write a foreign order through the real writeTaskLedger (with a body, so "nobody else's bytes changed" can be asserted).
	const keep = {
		taskId: "t-keep-corrupt",
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "他人工单",
		state: "active",
		reportPath: reportFile(fixture.paths, "t-keep-corrupt"),
		createdAt: 1,
		lastReportText: "他人工单正文",
	};
	seedLedger(fixture.paths, [keep]);
	const good = readFileSync(fixture.paths.tasks, "utf8");
	expect(
		readTaskLedger(fixture.paths).get(keep.taskId)?.lastReportText,
		"前置：正常账本可读",
	).toBe(keep.lastReportText);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-corrupt",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		// The order is already loaded in memory, then the on-disk bytes are corrupted into unparseable JSON.
		expect(
			rt.assignedTasks.get(keep.taskId)?.state,
			"前置：内存已加载该工单",
		).toBe("active");
		writeFileSync(fixture.paths.tasks, good.slice(0, good.length - 40), "utf8");
		const brokenBytes = ledgerBytes(fixture.paths);
		// Real entry: the member's delivery receipt (the only write point of a non-strict mutate) must not rewrite the broken ledger wholesale here.
		const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId: keep.taskId,
			text: "坏账本时的交卷",
		});
		expect(
			sameBytes(ledgerBytes(fixture.paths), brokenBytes),
			"坏账本必须逐字节不变（不得由内存重写整份文件）",
		).toBeTruthy();
		expect(
			warnings.some((text) => text.includes("Task ledger is corrupt") && text.includes("nothing was persisted this time")),
			`必须告警「Task ledger is corrupt；本次未落盘」：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			rt.assignedTasks.get(keep.taskId)?.lastReportText,
			"内存必须保持原样（不得在坏账本上推进）",
		).toBe(keep.lastReportText);
		expect(
			rt.assignedTasks.get(keep.taskId)?.state,
			"内存状态不得被推进成 pending_review",
		).toBe("active");
		// Real entry: strict creation must raise a retryable error on the same broken ledger instead of pretending success.
		const error = await failureOf(async () => {
			await rt.createTask("w1", "坏账本建单");
		}, "预期必抛");

		// Creation's first disk read (the `readTasks()` precheck in `insert()`, runtime-tasks.ts:270) throws before the ledger mutate;
		// that path raises the raw read error text, so here only "fails explicitly, no fake success" is required. The ledger-level fail-closed contract
		// is pinned assertion by assertion by the `TaskStore.mutate` calls directly below.
		expect(error, "坏账本时建单不得假装成功").not.toBe(undefined);
		expect(
			error instanceof TaskLedgerUnpersistedError
				? error.reason === "read"
				: error.message.includes("Task ledger is corrupt and cannot be read"),
			`坏账本时建单必须抛出读盘失败：${error?.name}: ${error?.message}`,
		).toBeTruthy();
		// Straight to the store: a strict bad read must throw `TaskLedgerUnpersistedError("read")` — recognizable and retryable.
		const directStore = new TaskStore(stewardPaths(fixture.dir), {
			retry: NO_RETRY,
		});
		const readError = failureOfSync(() => {
			directStore.mutate(() => "never", { strict: true });
		}, "预期必抛");
		expect(
			readError instanceof TaskLedgerUnpersistedError,
			`strict 读坏必须抛账本错误：${readError?.name}: ${readError?.message}`,
		).toBeTruthy();
		expect(
			unpersistedReason(readError),
			`原因应为 read：${unpersistedReason(readError)}`,
		).toBe("read");
		expect(
			readError.message.includes("Task ledger is corrupt") &&
				readError.message.includes("nothing was persisted this time"),
			`文案要写清损坏与未落盘：${readError.message}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), brokenBytes),
			"直连 strict 读坏后坏字节也必须原样",
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), brokenBytes),
			"坏账本必须仍然逐字节不变",
		).toBeTruthy();
		expect(
			[...rt.assignedTasks.keys()].join(","),
			`不得在坏账本上留下新工单：${JSON.stringify([...rt.assignedTasks.keys()])}`,
		).toBe(keep.taskId);
		expect(
			rt.pending.size,
			`不得留下 pending 残留：${JSON.stringify([...rt.pending.keys()])}`,
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E2-写坏：写盘失败时非 strict 不改内存、告警未落盘、盘上他人工单完整，成员 [TASKS] 未摘", async () => {
	const fixture = freshProject("ledger-writefail");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-writefail",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	let runs = 0;
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("初稿");
	};
	const taskId = "t-20261203120000-writefail";
	// Another foreign order sits on disk first, proving a failed write neither overwrites the whole ledger nor loses someone else's work.
	const other = {
		taskId: "t-keep-writefail",
		target: "w2",
		assigner: "boss",
		assignerLabel: "boss",
		text: "他人工单",
		state: "pending_review",
		reportPath: reportFile(fixture.paths, "t-keep-writefail"),
		createdAt: 1,
		lastReportText: "他人工单正文",
		reportedDone: true,
	};
	seedLedger(fixture.paths, [other]);
	try {
		await rt.insert("w1", "写坏结单", { taskId });
		await rt.settlePending(3000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：先进入 pending_review",
		).toBe("pending_review");
		const beforeBytes = ledgerBytes(fixture.paths);
		const beforeIds = ledgerIds(fixture.paths);
		// A real write failure: make the `writeJsonAtomic` tmp path a directory — writing the temp file must fail while ledger reads still work.
		const repairLedger = breakLedgerWrite(fixture.paths);
		// Non-strict entry: the member's delivery receipt moving it to pending_review in the same mutate now fails to write.
		const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "写盘失败时的交卷",
		});
		expect(
			warnings.some((text) => text.includes("nothing was persisted this time")),
			`写盘失败必须告警未落盘：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"写盘失败期间盘上一个字节都没变",
		).toBeTruthy();
		// Memory must not delete/advance first: the in-memory state still equals the last successfully read disk state.
		expect(
			rt.assignedTasks.get(taskId)?.state,
			"写盘失败时内存不得前进（避免盘上还在、内存已删）",
		).toBe("pending_review");
		expect(
			rt.assignedTasks.get(other.taskId)?.lastReportText,
			"他人工单的内存副本也必须原样",
		).toBe(other.lastReportText);
		expect(
			rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId),
			"成员 [TASKS] 中该任务必须仍在（可重试）",
		).toBeTruthy();
		expect(
			rt.assignedTasks.get(taskId)?.lastReportText,
			"未落盘的交卷正文不得进内存",
		).not.toBe("写盘失败时的交卷");
		// Once writing works again the next mutate must really persist (that is what "retryable" means).
		repairLedger();
		expect(
			ledgerIds(fixture.paths).join(","),
			"前置：恢复的账本与失败前同一条",
		).toBe(beforeIds.join(","));
		const retried = await rt.finishTask("boss", taskId, {
			outcome: "done",
			summary: "写盘恢复后验收",
		});
		expect(
			retried.ok,
			`账本恢复后结单必须成功：${JSON.stringify(retried)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(taskId),
			"重试成功后该行必须真的删除",
		).toBeTruthy();
		expect(
			ledgerIds(fixture.paths).includes(other.taskId),
			"他人工单不得被抹掉",
		).toBeTruthy();
		expect(runs, "前置：本用例确实跑过一次成员回合").toBeGreaterThanOrEqual(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- G. ledger not persisted = not settled

it("task-ledger-persist/G1-锁忙收尾：正式报告不写、告警未结算、账本行仍 active 且 run 未摘，释放后可结单（不留幽灵）", async () => {
	const fixture = freshProject("ledger-settle-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const delivered: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-busy",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	// Let the round finish only after the lock is already held, so the wrapping-up step really hits a busy lock.
	const runsGate = Promise.withResolvers();
	rt.pool.say = async () => {};
	rt.pool.insert = async (_name, text) => {
		delivered.push(text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => {
		await runsGate.promise;
		return doneOutcome("完成");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"锁忙收尾",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		const reportPath = created.reportPath;
		expect(
			readTaskLedger(fixture.paths).get(id)?.state,
			"前置：盘上 active",
		).toBe("active");
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			// The round finished and wrapped up, but this ledger step found the lock busy: this delivery is **not settled** and no formal report or receipt may appear.
			runsGate.resolve();
			await rt.settlePending(8000);
			// In a busy-lock window every ledger step may degrade after the retry budget is spent: the generic busy notice (task-store) and the "not settled"
			// closing notice (runtime-tasks) belong to two classes. Assert per class with an upper bound; never turn "exactly one of this kind here"
			// into "exactly one globally" — the latter jitters with busy-lock timing.
			const settleWarnings = warnings.filter((text) => text.includes("not settled"));
			const busyWarnings = warnings.filter(
				(text) => text.startsWith("task ledger") && !text.includes("not settled"),
			);
			expect(
				busyWarnings.length,
				`账本忙降级最多一条（同类告警 5 秒内去重）：${JSON.stringify(warnings)}`,
			).toBeLessThanOrEqual(1);
			expect(
				settleWarnings.length,
				`告警必须恰一条写明「未结算」：${JSON.stringify(warnings)}`,
			).toBe(1);
			expect(
				busyWarnings.length + settleWarnings.length,
				`不得出现两个类别之外的告警：${JSON.stringify(warnings)}`,
			).toBe(warnings.length);
			expect(
				expectDefined(
					settleWarnings[0],
					"前置：settleWarnings[0] 必须存在",
				).includes("Task " + id),
				`告警要指名工单：${settleWarnings[0]}`,
			).toBeTruthy();
			expect(
				!existsSync(reportPath),
				"未结算时正式报告不得写入（字节为零）",
			).toBeTruthy();
			expect(
				!delivered.some((text) => text.includes("[reply from")),
				`未结算不得发 [reply from 回执：${JSON.stringify(delivered)}`,
			).toBeTruthy();
			const disk = readTaskLedger(fixture.paths).get(id);
			expect(
				disk?.state,
				`账本不得在未落盘时假装结算：${JSON.stringify(disk)}`,
			).toBe("active");
			expect(disk?.run, "run 快照不得被摘（那正是恢复/重试的凭据）").not.toBe(
				undefined,
			);
			expect(
				rt.assignedTasks.get(id)?.state,
				"内存与盘保持一致（不制造盘上没有的状态）",
			).toBe("active");
			expect(
				rt.assignedTasksOf("w1").some((rec) => rec.taskId === id),
				"成员 [TASKS] 中该任务仍在（可重试）",
			).toBeTruthy();
		} finally {
			await lock.release();
		}
		// The report is persisted => `isTaskReportSettled` is true => neither a restart nor a recovery reruns this order.
		// The member still being in the ledger is the legitimate "retryable" shape; the next entry point that persists successfully (settling) cleans it up.
		const finished = await rt.finishTask("boss", id, {
			outcome: "done",
			summary: "锁释放后验收",
		});
		expect(
			finished.ok,
			`锁释放后必须能结单：${JSON.stringify(finished)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(id),
			"结单后账本行必须真的消失（没有幽灵）",
		).toBeTruthy();
		expect(rt.assignedTasksOf("w1").length, "成员 [TASKS] 必须清空").toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
