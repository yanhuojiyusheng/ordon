/**
 * Domain B (`task-ledger-persist`): ownership checks, cancellation and cross-level receipts.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	appendLedger,
	buildTeam,
	expectDefined,
	failedOutcome,
	fenceSyncMemberContext,
	freshGitProject,
	holdLockElsewhere,
	ledgerBytes,
	looseQueuedTask,
	memberOf,
	observeDirs,
	poolInternals,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E30-已交卷后回合被 abort、且这一单已在盘上被别台改派：报告文件字节逐字节不变、w2 行零改动、无回执、告警恰一条", async () => {
	const fixture = freshGitProject("ledger-settle-report-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-report-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const inserts: ObservedInsert[] = [];
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	rt.pool.say = async () => {};
	const taskId = "t-20261203180000-report-reassign";
	const reworkText = "[talk from boss]\n打回：请继续改";
	let releaseRound: (() => void) | undefined;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "已交卷后改派的单",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 10,
				reportedDone: false,
				run: {
					sessionId: "sess-settle-report-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 10,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// The rework turn: let the member "hand in" first, then block waiting for an external abort (exactly the entry condition of `settleDeliveredReport`).
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			// Hand-in: goes through the real event channel, and the ledger records `reportedDone` + `lastReportText`.
			expectDefined(
				poolInternals(rt.pool).eventHandlers?.[0],
				"前置：pool 必须先 start",
			)("w1", {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "结论：交付正文 v1",
			});
			await holdRound.promise;
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve("aborted");
				signal?.addEventListener("abort", () => resolve("aborted"), {
					once: true,
				});
			});
			return failedOutcome("cancelled");
		};
		// Kick off (without awaiting the whole turn): this turn only winds down after we abort it from outside.
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "已交卷后改派的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: reworkText,
			}),
			reportFile(fixture.paths, taskId),
		);
		await roundEntered.promise;
		// The report does not exist yet at this point (`report(done)` only records in the ledger; the write happens during teardown).
		const reportPath = reportFile(fixture.paths, taskId);
		expect(
			!existsSync(reportPath),
			"前置：收尾之前报告文件还不该存在",
		).toBeTruthy();
		const placeHolder = "别台结算写入的报告正文";
		writeFileSync(reportPath, placeHolder, "utf8");
		const bytesBefore = readFileSync(reportPath);
		// The other foreground reassigns under the lock (target/assigner/run all swapped), and only then does this process enter `settleDeliveredReport` because of the abort.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		row.target = "w2";
		row.assigner = "m_fix";
		row.state = "pending_review";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 11,
			started: { at: 12 },
		};
		writeTaskLedger(fixture.paths, ledger);
		const reassigned = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId),
		);
		warnings.length = 0;
		inserts.length = 0;
		await rt.pauseWork("E30 暂停");
		releaseRound();
		await rt.settlePending(8000);
		expect(
			sameBytes(bytesBefore, readFileSync(reportPath)),
			`报告文件必须逐字节不变（绝不许覆盖别台结算那一版）：${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
		).toBeTruthy();
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(finalRow),
			`w2 那一行必须逐字段零改动：${reassigned} vs ${JSON.stringify(finalRow)}`,
		).toBe(reassigned);
		expect(
			inserts.filter((item) => item.text?.includes("[reply from")).length,
			`不得补发回执：${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
		).toBe(0);
		expect(warnings.length, `必须恰一条告警：${JSON.stringify(warnings)}`).toBe(
			1,
		);
		expect(
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(taskId),
			`告警必须带任务 id：${warnings[0]}`,
		).toBeTruthy();
	} finally {
		releaseRound?.();
		rt.stop();
	}
});
it("task-ledger-persist/E31-结账时锁忙（另一前台真持 BEGIN EXCLUSIVE）：绝不发布旧报告、w2 行零改动、告警恰一条", async () => {
	const fixture = freshGitProject("ledger-settle-busy");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-busy",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const inserts: ObservedInsert[] = [];
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	const taskId = "t-20261203180000-settle-busy";
	const reworkText = "[talk from boss]\n打回：请继续改";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound: (() => void) | undefined;
	let holder;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "结账时锁忙的单",
				state: "active",
				reportPath,
				createdAt: 20,
				reportedDone: false,
				run: {
					sessionId: "sess-settle-busy",
					sender: "boss",
					generation: 1,
					acceptedAt: 20,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		const cancel = new AbortController();
		// pauseWork aborts the current task synchronously first and then waits for the running promise to land; release as soon as abort arrives so the 10s fallback timeout is not exhausted.
		cancel.signal.addEventListener(
			"abort",
			() => expectDefined(releaseRound, "前置：releaseRound 必须已赋值")(),
			{
				once: true,
			},
		);
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			// Delivery goes through the real entry point `delivery.deliverReport` (`pool.eventHandlers` only exists after `start()`).
			rt.delivery.deliverReport(memberOf(rt.team, "w1"), {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "结论：交付正文 v1",
			});
			await holdRound.promise;
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve("aborted");
				signal?.addEventListener("abort", () => resolve("aborted"), {
					once: true,
				});
			});
			return failedOutcome("cancelled");
		};
		// Start (without awaiting the whole round): this round wraps up only after we hold the project lock.
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "结账时锁忙的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: cancel,
				reworkPrompt: reworkText,
			}),
			reportPath,
		);
		await roundEntered.promise;
		expect(
			!existsSync(reportPath),
			"前置：收尾之前报告文件还不该存在",
		).toBeTruthy();
		writeFileSync(reportPath, "别台结算写入的报告正文", "utf8");
		const bytesBefore = readFileSync(reportPath);
		// Another foreground really holds `state.sqlite`'s EXCLUSIVE lock: this process's settle mutate retries until the budget is spent.
		holder = await holdLockElsewhere(fixture.paths);
		expect(holder.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		const rowBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
		warnings.length = 0;
		inserts.length = 0;
		// Pause this round through `pauseWork` (the same entry as E30): only after the abort does wrapping up reach `settleDeliveredReport`.
		await rt.pauseWork("E31 暂停");
		releaseRound();
		await rt.settlePending(12000);
		expect(
			sameBytes(bytesBefore, readFileSync(reportPath)),
			`锁忙时绝不许发布旧报告：${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
		).toBeTruthy();
		expect(
			JSON.stringify(readTaskLedger(fixture.paths).get(taskId)),
			"账本一行都不许改（锁忙时本进程根本没拿到写权）",
		).toBe(rowBefore);
		expect(warnings.length, `必须恰一条告警：${JSON.stringify(warnings)}`).toBe(
			1,
		);
		expect(
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
				taskId,
			) &&
				expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
					"not settled",
				),
			`告警必须写清任务 id 与未结算：${warnings[0]}`,
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.text?.includes("[reply from")).length,
			`未结算不得补发回执：${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
		).toBe(0);
	} finally {
		releaseRound?.();
		await holder?.release();
		rt.stop();
	}
});
it("task-ledger-persist/E32-结账取锁前被别台改派：不发布报告、w2 行零改动、告警恰一条", async () => {
	const fixture = freshGitProject("ledger-settle-pre-lock-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-pre-lock-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const taskId = "t-20261203180000-settle-pre-lock";
	const reworkText = "[talk from boss]\n打回：请继续改";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound;
	let reassigned;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "取锁前被改派的单",
				state: "active",
				reportPath,
				createdAt: 21,
				reportedDone: false,
				run: {
					sessionId: "sess-settle-pre-lock-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 21,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			rt.delivery.deliverReport(memberOf(rt.team, "w1"), {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "结论：交付正文 v1",
			});
			// Wait for an external abort (or test teardown): `pauseWork` aborts this round, and it must be woken by that abort,
			// otherwise `pauseWork` waits for the round to wrap up while the round waits for the test to open the gate — a deadlock.
			await Promise.race([
				holdRound.promise,
				new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), {
						once: true,
					});
				}),
			]);
			// The window is right here: the round is aborted but the wrapping-up mutate has not run yet — another foreground reassigns inside the lock now.
			// `writeTaskLedger` is synchronous, so the "before taking the lock" instant can be pinned inside the same tick.
			const ledger = readTaskLedger(fixture.paths);
			const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
			expectDefined(row, "前置：row 必须存在").target = "w2";
			expectDefined(row, "前置：row 必须存在").assigner = "m_fix";
			expectDefined(row, "前置：row 必须存在").state = "pending_review";
			row.run = {
				sessionId: "sess-other",
				sender: "boss",
				generation: 1,
				acceptedAt: 22,
				started: { at: 23 },
			};
			writeTaskLedger(fixture.paths, ledger);
			reassigned = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			return failedOutcome("cancelled");
		};
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "取锁前被改派的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: reworkText,
			}),
			reportPath,
		);
		await roundEntered.promise;
		expect(
			!existsSync(reportPath),
			"前置：收尾之前报告文件还不该存在",
		).toBeTruthy();
		writeFileSync(reportPath, "别台结算写入的报告正文", "utf8");
		const bytesBefore = readFileSync(reportPath);
		warnings.length = 0;
		await rt.pauseWork("E32 暂停");
		releaseRound();
		await rt.settlePending(12000);
		expect(reassigned, "前置：结账取锁前必须已经改派").not.toBe(undefined);
		expect(
			sameBytes(bytesBefore, readFileSync(reportPath)),
			`改派后绝不许发布旧报告：${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
		).toBeTruthy();
		expect(
			JSON.stringify(readTaskLedger(fixture.paths).get(taskId)),
			`w2 那一行必须逐字段零改动：${reassigned} vs ${JSON.stringify(readTaskLedger(fixture.paths).get(taskId))}`,
		).toBe(reassigned);
		expect(warnings.length, `必须恰一条告警：${JSON.stringify(warnings)}`).toBe(
			1,
		);
		expect(
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(taskId),
			`告警必须带任务 id：${warnings[0]}`,
		).toBeTruthy();
	} finally {
		releaseRound?.();
		rt.stop();
	}
});
it("task-ledger-persist/E24-执行期改派：开跑前发现盘上已改派 → 不跑旧正文、不补写活、告警恰一条、无残留", async () => {
	const fixture = freshGitProject("ledger-exec-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-exec-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	const reworkText = "[talk from boss]\n打回：请继续改";
	try {
		const created = await rt.createTask(
			"w1",
			"执行期改派单",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const reportBytes = readFileSync(reportFile(fixture.paths, taskId));
		observations.prompts.length = 0;
		warnings.length = 0;
		const fence = fenceSyncMemberContext(rt);
		const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改`);
		await fence.entered;
		// Execution-time window: another foreground reassigns this order to w2 inside the lock (and flips the state back to awaiting review).
		const beforeText = readTaskLedger(fixture.paths).get(
			taskId,
		)?.lastReportText;
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").target = "w2";
		row.state = "pending_review";
		writeTaskLedger(fixture.paths, ledger);
		fence.release();
		expect(
			(await talk).ok,
			"投递那一刻账本还没变，这次 talk 必须成功",
		).toBeTruthy();
		await rt.settlePending(8000);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			finalRow?.target,
			`盘上归属必须保持别台写入的 w2：${finalRow?.target}`,
		).toBe("w2");
		expect(
			finalRow?.state,
			`撤销后不许把行强行改回 active：${JSON.stringify({ state: finalRow?.state, target: finalRow?.target })}`,
		).toBe("pending_review");
		expect(
			finalRow?.lastReportText,
			`撤销后不许写旧回执正文：${JSON.stringify({ before: beforeText, after: finalRow?.lastReportText })}`,
		).toBe(beforeText);
		expect(
			observations.prompts.filter((item) => item.text?.includes(reworkText))
				.length,
			`旧成员这一轮绝不许开跑：${JSON.stringify(observations.prompts.map((item) => item.text?.slice(0, 20)))}`,
		).toBe(0);
		expect(
			warnings.length,
			`必须恰一条告警（未执行/已改派）：${JSON.stringify(warnings)}`,
		).toBe(1);
		expect(
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
				taskId,
			) &&
				expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
					"reassigned",
				),
			`告警必须带任务 id 与原因：${warnings[0]}`,
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"落空的这一轮不得把 pending 挂回来",
		).toBeTruthy();
		expect(
			!rt.taskPromises.has(taskId),
			"落空的这一轮不得把 taskPromises 挂回来",
		).toBeTruthy();
		expect(
			sameBytes(reportBytes, readFileSync(reportFile(fixture.paths, taskId))),
			"撤销后不许写旧报告",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E24e-正常取消（finishTask cancelled）不得冒归属告警：早/晚两处 skipped 都走静默收尾", async () => {
	const fixture = freshGitProject("ledger-cancel-quiet");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-cancel-quiet",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	try {
		// Early stage: cancel while the `syncMemberContext` barrier is still active (`prepareTaskWorkspace` has not finished its side effects).
		const earlyId = "t-20261203180000-cancel-early";
		appendLedger(fixture.paths, [
			{
				taskId: earlyId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "早处取消的单",
				state: "active",
				reportPath: reportFile(fixture.paths, earlyId),
				createdAt: 8,
				reportedDone: false,
				run: {
					sessionId: "sess-cancel-quiet",
					sender: "boss",
					generation: 1,
					acceptedAt: 8,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		warnings.length = 0;
		const fence = fenceSyncMemberContext(rt);
		const earlyCancel = new AbortController();
		// finishTask(cancelled) rewrites the ledger and aborts synchronously first, then waits for the in-flight promise; release the barrier on abort to avoid the 5s fallback wait.
		earlyCancel.signal.addEventListener("abort", () => fence.release(), {
			once: true,
		});
		// No await: `queueTask` returns the chain that wraps up the whole round, and this round is currently stuck at the barrier below — awaiting would self-lock.
		void rt.tasks.queueTask(
			earlyId,
			looseQueuedTask<QueuedTask>({
				taskId: earlyId,
				target: "w1",
				assigner: "boss",
				text: "早处取消的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: earlyCancel,
				reworkPrompt: "[talk from boss]\n打回：早处取消",
			}),
			reportFile(fixture.paths, earlyId),
		);
		await fence.entered;
		const cancelledEarly = await rt.finishTask("boss", earlyId, {
			outcome: "cancelled",
		});
		expect(
			cancelledEarly.ok,
			`取消必须成功：${JSON.stringify(cancelledEarly)}`,
		).toBeTruthy();
		fence.release();
		await rt.settlePending(8000);

		expect(
			warnings.length,
			`正常取消不得冒归属告警：${JSON.stringify(warnings)}`,
		).toBe(0);

		// Late stage: start first (the window after `setMemberDir`), cancel afterwards.
		const lateId = "t-20261203180000-cancel-late";
		const runGate = Promise.withResolvers();
		const lateCancel = new AbortController();
		lateCancel.signal.addEventListener("abort", () => runGate.resolve(), {
			once: true,
		});
		rt.pool.runTask = async (name, text) => {
			observations.prompts.push({ name, text, dir: rt.pool.memberDir(name) });
			await runGate.promise;
			return failedOutcome("cancelled");
		};
		appendLedger(fixture.paths, [
			{
				taskId: lateId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "晚处取消的单",
				state: "active",
				reportPath: reportFile(fixture.paths, lateId),
				createdAt: 9,
				reportedDone: false,
				run: {
					sessionId: "sess-cancel-quiet",
					sender: "boss",
					generation: 1,
					acceptedAt: 9,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		warnings.length = 0;
		observations.prompts.length = 0;
		void rt.tasks.queueTask(
			lateId,
			looseQueuedTask<QueuedTask>({
				taskId: lateId,
				target: "w1",
				assigner: "boss",
				text: "晚处取消的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: lateCancel,
				reworkPrompt: "[talk from boss]\n打回：晚处取消",
			}),
			reportFile(fixture.paths, lateId),
		);
		const deadline = Date.now() + 5000;
		while (observations.prompts.length === 0 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const cancelledLate = await rt.finishTask("boss", lateId, {
			outcome: "cancelled",
		});
		expect(
			cancelledLate.ok,
			`取消必须成功：${JSON.stringify(cancelledLate)}`,
		).toBeTruthy();
		runGate.resolve();
		await rt.settlePending(8000);

		expect(
			warnings.length,
			`正常取消不得冒归属告警：${JSON.stringify(warnings)}`,
		).toBe(0);
	} finally {
		rt.stop();
	}
});
it("task-ledger-persist/E24b-反向兼容：普通 createTask 与 resume 恢复不受执行期归属拦截影响", async () => {
	const fixture = freshProject("ledger-exec-compat");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-exec-compat",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	try {
		const fence = fenceSyncMemberContext(rt);
		const createdPromise = rt.createTask("w1", "普通首跑单");
		await fence.entered;
		fence.release();
		const created = await createdPromise;
		await rt.settlePending(5000);
		expect(
			warnings.length,
			`普通首跑不许有归属告警：${JSON.stringify(warnings)}`,
		).toBe(0);
		expect(
			observations.prompts.length,
			`普通首跑必须真跑一轮：${observations.prompts.length}`,
		).toBe(1);
		expect(
			readTaskLedger(fixture.paths).get(created.taskId)?.state,
			"普通首跑必须正常结算",
		).toBe("pending_review");
		// Resume path: pending without `reworkPrompt` (a resume is not rework) is always delivered.
		const resumeId = "t-20261203130000-resume-compat";
		seedLedger(fixture.paths, [
			{
				taskId: resumeId,
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "恢复单",
				state: "active",
				reportPath: reportFile(fixture.paths, resumeId),
				createdAt: 4,
				reportedDone: false,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		observations.prompts.length = 0;
		await rt.tasks.queueTask(
			resumeId,
			looseQueuedTask<QueuedTask>({
				taskId: resumeId,
				target: "w2",
				assigner: "boss",
				text: "恢复单",
				generation: rt.team.members.w2?.generation ?? 1,
				cancellation: new AbortController(),
				resuming: true,
			}),
			reportFile(fixture.paths, resumeId),
		);
		await rt.settlePending(5000);
		expect(
			warnings.length,
			`恢复路径不许被归属拦截：${JSON.stringify(warnings)}`,
		).toBe(0);
		expect(
			observations.prompts.length,
			`恢复路径必须真跑一轮：${observations.prompts.length}`,
		).toBe(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E26-返工权威读失败（账本坏了）：fail closed —— 零投递、ok:false 说「未发出」、账本字节不变", async () => {
	const fixture = freshProject("ledger-authoritative-read-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-authoritative-read-fail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const taskId = "t-20261203130000-authoritative-read-fail";
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "权威读失败单",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 5,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// Truncate the ledger into broken JSON: `reloadAssignedTasks()` reuses the in-memory snapshot, so only an authoritative read notices.
		const good = readFileSync(fixture.paths.tasks);
		writeFileSync(fixture.paths.tasks, good.subarray(0, good.length - 40));
		const broken = ledgerBytes(fixture.paths);
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`打回：${taskId} 请继续改`,
		);
		expect(
			!talk.ok,
			`账本读失败必须显式失败：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			talk.message.includes("was not sent"),
			`文案必须说「未发出」：${talk.message}`,
		).toBeTruthy();
		expect(
			observations.inserts.length === 0 && observations.prompts.length === 0,
			`读不到权威行就不许投递：inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
		).toBeTruthy();
		expect(
			sameBytes(broken, ledgerBytes(fixture.paths)),
			"读失败不得改动账本字节",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E33/E34. misdelivery across `await syncMemberContext` (the authoritative ledger must be re-read before delivery)
