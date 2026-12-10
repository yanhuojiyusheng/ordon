/**
 * Domain B (`task-ledger-persist`): rework enqueueing, tail merging and isolated-directory switching.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim. Shared fixtures live in `_ledger-fixture.ts`,
 * cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	holdLockElsewhere,
	ledgerBytes,
	observeDelivery,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/D9-原地追加（R5）：成员已在该 worktree 里跑，账本被别的进程占着也必须 ok:true 并投递", async () => {
	const fixture = freshGitProject("ledger-isolate-inplace-talk");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolate-inplace-talk",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	let dirDuringTalk;
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	try {
		const created = await rt.createTask(
			"w1",
			"隔离单原地追加",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须带 worktree").not.toBe(undefined);
		expect(
			rt.pool.memberDir("w1"),
			`前置：成员必须已经在这个 worktree 里跑：${rt.pool.memberDir("w1")} vs ${expectDefined(wtRec, "前置：wtRec 必须存在").path}`,
		).toBe(expectDefined(wtRec, "前置：wtRec 必须存在").path);
		let mutateCalls = 0;
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		rt.tasks.mutateAssignedTasks = (fn, opts) => {
			mutateCalls += 1;
			return realMutate(fn, opts);
		};
		const before = ledgerBytes(fixture.paths);
		observations.inserts.length = 0;
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`追加 ${taskId}：顺手把日志也补上`,
			);
			dirDuringTalk = rt.pool.memberDir("w1");
			expect(
				talk.ok,
				`原地追加不写基础事务，锁忙也必须成功：${JSON.stringify(talk)}`,
			).toBeTruthy();
			// After delivery R5 makes exactly one single-transaction attempt at "rewriting the rework body": the foreign lock is still held, so that attempt can only fail,
			// and its failure must never roll back the delivery (that would mean a busy unrelated lock rejects the latest instruction of a member already running): mutateCalls stays 1.
			expect(
				mutateCalls,
				`原地追加只允许一次不拦投递的尽力补写：mutateCalls=${mutateCalls}`,
			).toBe(1);
			expect(
				observations.inserts.length === 1 &&
					expectDefined(
						observations.inserts[0],
						"前置：observations.inserts[0] 必须存在",
					).name === "w1",
				`原地追加必须立刻投递一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			).toBeTruthy();
			expect(
				expectDefined(
					observations.inserts[0],
					"前置：observations.inserts[0] 必须存在",
				).text.includes("顺手把日志也补上"),
				`投递正文必须是这次追加：${expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text}`,
			).toBeTruthy();
			expect(
				sameBytes(before, ledgerBytes(fixture.paths)),
				"原地追加不得改动账本字节",
			).toBeTruthy();
			expect(
				dirDuringTalk,
				`投递时成员仍应在该 worktree：${dirDuringTalk}`,
			).toBe(wtRec.path);
			// The delivery must not be dragged down by a busy lock, but the caller must see "delivered, rewrite not recorded (lock busy)".
			expect(
				talk.message.includes("body delivered") &&
					talk.message.includes("ledger write-back was not registered") &&
					talk.message.includes("holds the project lock"),
				`锁忙补写失败必须回到回执里：${talk.message}`,
			).toBeTruthy();
		} finally {
			await lock.release();
		}
		holdTurn.resolve();
		await rt.settlePending(5000);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D10-待启动返工追加（R2/R2b）：R2 真激活并刷 run、R2b 只翻状态，都不重复入队", async () => {
	const fixture = freshProject("ledger-rework-merge");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-merge",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("不该被跑到");
	};
	const withRunId = "t-20261203170000-merge-run";
	const noRunId = "t-20261203170000-merge-norun";
	const baseRow = (taskId: string) => ({
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: `${taskId} 的正文`,
		state: "pending_review",
		reportedDone: false,
		reportPath: reportFile(fixture.paths, taskId),
		createdAt: Date.now(),
		generation: 1,
	});
	seedLedger(fixture.paths, [
		{
			...baseRow(withRunId),
			run: {
				sessionId: "sess-rework-merge",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\n第一次返工",
			},
		},
		baseRow(noRunId),
	]);
	rt.tasks.reloadAssignedTasks();
	const withRunPending = {
		taskId: withRunId,
		target: "w1",
		assigner: "boss",
		text: "正文",
		cancellation: new AbortController(),
		reworkPrompt: "[talk from boss]\n第一次返工",
	};
	const noRunPending = {
		taskId: noRunId,
		target: "w1",
		assigner: "boss",
		text: "正文",
		cancellation: new AbortController(),
	};
	rt.pending.set(withRunId, withRunPending);
	rt.pending.set(noRunId, noRunPending);
	// Both pending entries already sit on independent turns (`taskPromises` has a chain) so the delivery mode is `defer`: pending bodies deliver it, nothing is inserted again.
	rt.taskPromises.set(withRunId, Promise.resolve());
	rt.taskPromises.set(noRunId, Promise.resolve());
	try {
		// R2: the row has run => merge the body into the run snapshot only.
		const talkR2 = await rt.reworkTask(
			"boss",
			withRunId,
			`再补一句：${withRunId} 加断言`,
		);
		expect(
			talkR2.ok,
			`R2 追加必须成功：${JSON.stringify(talkR2)}`,
		).toBeTruthy();
		const r2Row = readTaskLedger(fixture.paths).get(withRunId);
		expect(
			r2Row?.run?.reworkPrompt?.includes("加断言") &&
				r2Row?.run?.reworkPrompt?.includes("第一次返工"),
			`R2 必须把新正文并进 run.reworkPrompt：${JSON.stringify(r2Row?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			r2Row?.state === "active" && r2Row?.reportedDone === false,
			`R2 必须真激活（否则成员跑完会被当成已报告过、整轮不结算）：${JSON.stringify(r2Row)}`,
		).toBeTruthy();
		expect(
			rt.pending.get(withRunId) === withRunPending &&
				withRunPending.reworkPrompt.includes("加断言"),
			`R2 必须回写内存 pending.reworkPrompt：${withRunPending.reworkPrompt}`,
		).toBeTruthy();
		// The same request resubmitted by a retry on a pending row about to start: keep exactly one copy, never append twice.
		const r2Retry = await rt.reworkTask(
			"boss",
			withRunId,
			`再补一句：${withRunId} 加断言`,
		);
		expect(
			r2Retry.ok,
			`R2 重试必须成功：${JSON.stringify(r2Retry)}`,
		).toBeTruthy();
		const r2RetryRow = readTaskLedger(fixture.paths).get(withRunId);
		expect(
			withRunPending.reworkPrompt.split(`再补一句：${withRunId} 加断言`)
				.length - 1,
			`R2 重试不得把同一段正文追加两遍：${withRunPending.reworkPrompt}`,
		).toBe(1);
		expect(
			expectDefined(
				expectDefined(r2RetryRow, "前置：r2RetryRow 必须存在").run
					?.reworkPrompt,
				"前置：run.reworkPrompt 必须存在",
			).split(`再补一句：${withRunId} 加断言`).length - 1,
			`R2 重试不得把同一段正文写两遍进 run：${JSON.stringify(r2RetryRow?.run?.reworkPrompt)}`,
		).toBe(1);
		// R2b: the row has no run => flip the state only, create no run and enqueue nothing.
		const talkR2b = await rt.reworkTask(
			"boss",
			noRunId,
			`再补一句：${noRunId} 加断言`,
		);
		expect(
			talkR2b.ok,
			`R2b 追加必须成功：${JSON.stringify(talkR2b)}`,
		).toBeTruthy();
		const r2bRow = readTaskLedger(fixture.paths).get(noRunId);
		expect(
			r2bRow?.state === "active" && r2bRow?.reportedDone === false,
			`R2b 必须翻回 active：${JSON.stringify(r2bRow)}`,
		).toBeTruthy();
		expect(
			r2bRow?.run,
			`R2b 不得凭空造 run：${JSON.stringify(r2bRow?.run)}`,
		).toBe(undefined);
		expect(
			expectDefined(
				rt.pending.get(noRunId),
				"前置：pending 必须存在",
			).reworkPrompt?.includes("加断言"),
			`R2b 必须把正文回写到内存 pending：${expectDefined(rt.pending.get(noRunId), "前置：pending 必须存在").reworkPrompt}`,
		).toBeTruthy();
		expect(runs, `R2/R2b 都不许另起回合：runs=${runs}`).toBe(0);
		expect(
			observations.inserts.length,
			`已有驱动者的 pending 只靠 pending.reworkPrompt 送达，不许再 insert（否则同一正文投两次）：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(0);
	} finally {
		rt.taskPromises.delete(withRunId);
		rt.taskPromises.delete(noRunId);
		await rt.stopAndWait();
		rt.stop();
	}
});
