/**
 * Domain B (`task-ledger-persist`): reworks merged into the batch-insert message.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim. Shared fixtures live in `_ledger-fixture.ts`,
 * cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	observeDelivery,
	reworkPromptReaches,
	runtimeInternals,
	seedLedger,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E5(R2)-已排队的 pending（taskPromises 驱动）再追加：只并正文不 insert，账本真激活", async () => {
	const fixture = freshProject("ledger-r2-driven");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-driven",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const sleep = (ms: number) =>
		new Promise((resolve) => setTimeout(resolve, ms));
	const waitFor = async (predicate: () => boolean, label: string) => {
		for (let i = 0; i < 400; i += 1) {
			if (predicate()) return;
			await sleep(10);
		}
		expect(false, label).toBeTruthy();
	};
	let runs = 0;
	const gate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		runs += 1;
		await gate.promise;
		return doneOutcome("长任务完成");
	};
	const taskId = "t-20261203180000-r2-driven";
	try {
		// First occupy the member queue with one long task: only then does the following rework pending stop at "chained (taskPromises holds it) but not started yet".
		// Order matters: `insert`'s `hasPausedTask` treats ledger rows still awaiting acceptance without a report yet as "a paused task", so the task must be created before the seed lands or it gets blocked.
		await rt.createTask("w1", "占住队列的长任务");
		await waitFor(() => runs === 1, "前置：占位长任务必须已经开始跑");
	} catch (error) {
		gate.resolve();
		await rt.stopAndWait();
		rt.stop();
		throw error;
	}
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `${taskId} 的正文`,
			state: "pending_review",
			reportedDone: true,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: Date.now(),
			generation: 1,
			run: {
				sessionId: "sess-r2-driven",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\n第一次返工",
			},
		},
	]);
	rt.tasks.reloadAssignedTasks();
	try {
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "正文",
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\n第一次返工",
		};
		const notQueued = tasksInternals(rt.tasks).startRework(
			taskId,
			{
				pending: pendingEntry,
				prompt: pendingEntry.reworkPrompt,
				merge: false,
				reportPath: reportFile(fixture.paths, taskId),
			},
			reportFile(fixture.paths, taskId),
		);
		expect(notQueued, `前置：返工 pending 必须真入队：${notQueued}`).toBe(
			undefined,
		);
		expect(
			rt.taskPromises.has(taskId),
			"前置：入队后 taskPromises 必须有这条链（驱动者）",
		).toBeTruthy();
		expect(
			rt.pending.get(taskId)?.started,
			"前置：被长任务挡着，这条 pending 还没开跑",
		).toBe(undefined);
		const runsBefore = runs;
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`再补一句：${taskId} 加断言`,
		);
		expect(talk.ok, `R2 追加必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		const row = expectDefined(
			readTaskLedger(fixture.paths).get(taskId),
			"前置：row 必须存在",
		);
		expect(
			row?.state === "active" && row?.reportedDone === false,
			`R2 必须把账本翻回 active/reportedDone=false（否则结算走 alreadyReportedDone）：${JSON.stringify(row)}`,
		).toBeTruthy();
		expect(
			row?.run?.reworkPrompt?.includes("加断言") &&
				row?.run?.reworkPrompt?.includes("第一次返工"),
			`R2 的 run 正文必须同时含旧正文与新正文：${JSON.stringify(row?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			rt.pending.get(taskId) === pendingEntry &&
				pendingEntry.reworkPrompt.includes("加断言"),
			`R2 必须回写内存 pending.reworkPrompt：${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`已排队的 pending 不许再 insert（会把同一正文投两次）：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(0);
		expect(
			runs,
			`已排队的 pending 不许再起回合：runs=${runs}（before=${runsBefore}）`,
		).toBe(runsBefore);
	} finally {
		gate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E6(R2)-无驱动者的 pending 必须真入队（schedule）：run 记下 worktree、那一轮 prompt 带新正文、不 insert", async () => {
	const fixture = freshGitProject("ledger-r2-defer");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-defer",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const prompts: Array<{ text: string }> = [];
	let runs = 0;
	// The rework round is wedged at the gate: reading the ledger after it starts but before it wraps up is the only way to see the `run` snapshot.
	const runGate = Promise.withResolvers();
	rt.pool.runTask = async (_name, text) => {
		runs += 1;
		prompts.push({ text });
		if (runs > 1) await runGate.promise;
		return doneOutcome("完成");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"未驱动 pending 追加",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		expect(
			rt.pool.memberDir("w1"),
			`前置：成员必须已回到主目录：${rt.pool.memberDir("w1")}`,
		).not.toBe(wtRec.path);
		rt.pending.delete(taskId);
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").state = "pending_review";
		expectDefined(row, "前置：row 必须存在").reportedDone = true;
		row.run = {
			sessionId: "sess-r2-defer",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkPrompt: "[talk from boss]\n第一次返工",
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "正文",
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\n第一次返工",
			reworkWorktree: wtRec,
		};
		rt.pending.set(taskId, pendingEntry);
		const runsBefore = runs;
		observations.inserts.length = 0;
		prompts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`再补一句：${taskId} 加断言`,
		);
		expect(
			talk.ok,
			`未驱动 pending 必须真入队，ok:true：${JSON.stringify(talk)}`,
		).toBeTruthy();
		// Nobody drives it, so `schedule` applies: this round must enqueue itself into pending and run, or the body is silently lost.
		for (let i = 0; i < 400 && runs === runsBefore; i += 1)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(
			observations.inserts.length,
			`schedule 不许再 insert（入队已经能送出正文）：${observations.inserts.length}`,
		).toBe(0);
		expect(
			runs,
			`未驱动 pending 必须恰好入队跑一次：runs=${runs}（before=${runsBefore}）`,
		).toBe(runsBefore + 1);
		expect(
			prompts.length === 1 &&
				reworkPromptReaches(
					expectDefined(prompts[0], "前置：prompts[0] 必须存在").text,
					readTaskLedger(fixture.paths).get(taskId),
					"加断言",
				),
			`起跑提示必须指向最新契约且新正文不丢（prompt 或账本恰一处）：${JSON.stringify(prompts.map((item) => item.text))}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("加断言") &&
				after?.run?.reworkPrompt?.includes("第一次返工"),
			`那一轮开跑时账本 run 必须是合并正文：${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			after?.run?.reworkWorktree?.path,
			`那一轮开跑时账本 run 必须记着 pending 绑的 worktree：${JSON.stringify(after?.run?.reworkWorktree)}`,
		).toBe(wtRec.path);
		expect(
			pendingEntry.reworkPrompt.includes("加断言"),
			`正文必须并进内存 pending 才能被那一轮读到：${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		expect(
			after?.state === "active" && after?.reportedDone === false,
			`R2 必须真激活：${JSON.stringify(after)}`,
		).toBeTruthy();
	} finally {
		runGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
