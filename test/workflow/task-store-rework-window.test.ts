/**
 * Domain B (`task-ledger-persist`): the window where a task is started but its dir is not ready, and R4 overwriting a live run.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { TaskRunSnapshot } from "../../src/workflow/task-store.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { createWorktree, removeWorktree } from "../../src/workflow/worktree.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	liveRoundPending,
	observeDelivery,
	runOf,
	runtimeInternals,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E7(R4)-merge 不丢正文：账本 run 用合并正文、内存 pending 已并、不重复入队也不 insert", async () => {
	const fixture = freshGitProject("ledger-r4-merge");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r4-merge",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("第一轮完成");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"隔离单切目录追加",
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
		// Build "another foreground left this active order's pending (bound to that worktree, not yet started) in this process".
		row.state = "active";
		row.reportedDone = true;
		row.run = {
			sessionId: "sess-r4-merge",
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
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\n第一次返工",
			reworkWorktree: wtRec,
		};
		rt.pending.set(taskId, pendingEntry);
		// This pending is already scheduled on a separate round (`taskPromises` has a chain) => `defer`, and the pending body delivers it.
		rt.taskPromises.set(taskId, Promise.resolve());
		const runsBefore = runs;
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`再补一句：${taskId} 加断言`,
		);
		expect(talk.ok, `R4 merge 必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("加断言"),
			`R4 merge 的 run 必须用合并后的正文（旧值会被新指令丢掉）：${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			after?.run?.reworkWorktree?.path,
			`R4 merge 的 run 必须指向该 worktree：${JSON.stringify(after?.run?.reworkWorktree)}`,
		).toBe(wtRec.path);
		expect(
			pendingEntry.reworkPrompt.includes("加断言"),
			`R4 merge 必须回写内存 pending.reworkPrompt：${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`defer 一律不 insert：${observations.inserts.length}`,
		).toBe(0);
		expect(
			runs,
			`merge 的 pending 已排过队，不得重复入队：runs=${runs}（before=${runsBefore}）`,
		).toBe(runsBefore);
		expect(
			after?.state,
			`R4 后账本必须停在 active：${JSON.stringify(after?.state)}`,
		).toBe("active");
	} finally {
		rt.taskPromises.clear();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E8(R3)-原轮在跑时打回：正文只走 steer（insert 一条全文），generation/run 逐字段不变、pending 正文不被覆盖", async () => {
	const fixture = freshProject("ledger-r3-join");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r3-join",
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
	const taskId = "t-20261203181000-r3-join";
	const seededRun = {
		sessionId: "sess-r3-join",
		sender: "boss",
		generation: 3,
		acceptedAt: 1700000000000,
		reworkPrompt: "[talk from boss]\n第一次返工",
		started: { at: 1700000001000 },
	};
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
			generation: 3,
			run: { ...seededRun },
		},
	]);
	rt.tasks.reloadAssignedTasks();
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "正文",
		generation: 3,
		cancellation: new AbortController(),
		reworkPrompt: "[talk from boss]\n第一次返工",
		started: { at: 1700000001000 },
		// R3's precondition is that the **directory is ready** (`dirReady`): `started` without readiness belongs to the "window",
		// where the body must still be folded into `reworkPrompt` (see E13) and the verdict is `defer`, not steer.
		dirReady: true,
	};
	rt.pending.set(taskId, pendingEntry);
	try {
		const text = `再补一句：${taskId} 再加点注释`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(talk.ok, `R3 打回必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		expect(
			observations.inserts.length,
			`R3 的原轮在跑，正文只能靠 steer 送一条：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(1);
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).text,
			`steer 的正文必须是本次 talk 全文：${JSON.stringify(expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text)}`,
		).toBe(`[rework from boss]\n${text}`);
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.state === "active" && row?.reportedDone === false,
			`R3 必须翻回 active/reportedDone=false：${JSON.stringify(row)}`,
		).toBeTruthy();
		expect(row?.generation, `R3 不得改 generation：${row?.generation}`).toBe(3);
		expect(
			JSON.stringify(row?.run),
			`R3 不得改 run 快照（原回合的活凭据）：${JSON.stringify(row?.run)}`,
		).toBe(JSON.stringify(seededRun));
		expect(
			pendingEntry.reworkPrompt,
			`R3 的 pending 正文不许被覆盖（那一轮提示词早已定稿）：${pendingEntry.reworkPrompt}`,
		).toBe("[talk from boss]\n第一次返工");
		expect(runs, `R3 不得另起回合：runs=${runs}`).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E9(R2)-pending 由 insert 驱动（concurrentTasks 有它）：正文只能再 insert 一条，不改队列也不入队", async () => {
	const fixture = freshProject("ledger-r2-instdriven");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-instdriven",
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
	const taskId = "t-20261203182000-r2-instdriven";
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
				sessionId: "sess-r2-instdriven",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\n第一次返工",
			},
		},
	]);
	rt.tasks.reloadAssignedTasks();
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "正文",
		generation: 1,
		cancellation: new AbortController(),
		reworkPrompt: "[talk from boss]\n第一次返工",
	};
	rt.pending.set(taskId, pendingEntry);
	// This pending's body was originally inserted into someone else's round (`concurrentTasks` has it, `taskPromises` does not):
	// no round will ever read `pending.reworkPrompt` again, so it may neither defer (lose the body) nor schedule (double execution).
	rt.concurrentTasks.add(taskId);
	try {
		const text = `再补一句：${taskId} 加断言`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`insert 驱动的 pending 追加必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`insert 驱动的 pending 只能再 insert 一条：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(1);
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).text,
			`insert 的正文必须是本次 talk 全文：${JSON.stringify(expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text)}`,
		).toBe(`[rework from boss]\n${text}`);
		expect(runs, `insert 驱动的追加不得另起回合：runs=${runs}`).toBe(0);
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.state === "active" && row?.reportedDone === false,
			`R2 必须真激活：${JSON.stringify(row)}`,
		).toBeTruthy();
		expect(
			row?.run?.reworkPrompt?.includes("加断言") &&
				row?.run?.reworkPrompt?.includes("第一次返工"),
			`R2 的 run 正文必须同时含旧正文与新正文：${JSON.stringify(row?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			pendingEntry.reworkPrompt.includes("加断言"),
			`内存 pending 也要并进新正文（同一实例）：${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
	} finally {
		rt.concurrentTasks.delete(taskId);
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10(R4 started)-活回合的 run 是它自己的凭据：本轮只 join，run/generation 逐字段不变、投递恰一条", async () => {
	const fixture = freshGitProject("ledger-r4-started");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r4-started",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	rt.pool.runTask = async () => {
		throw new Error("R4-started 不得另起回合");
	};
	const taskId = "t-20261203200000-r4-started";
	// A real worktree: while another foreground runs this order, this process never bound the member into that directory (memberDir is undefined), which is the only path to the R4 branch.
	const wtRec = createWorktree({
		root: fixture.dir,
		taskId,
		owner: "w1",
		department: "修复部",
		assigner: "boss",
	});
	const oldRework = "上一轮返工：先把旧日志删掉";
	const seededRun = {
		sessionId: "sess-r4-started",
		sender: "boss",
		generation: 5,
		acceptedAt: 1700000000000,
		started: { at: 1700000001000, worktree: { ...wtRec } },
		reworkPrompt: "[talk from boss]\n第一次返工",
		priorReportKey: "k-1",
	};
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `${taskId} 的正文`,
			state: "active",
			reportedDone: false,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: Date.now(),
			generation: 5,
			lastReworkText: oldRework,
			run: JSON.parse(JSON.stringify(seededRun)),
		},
	]);
	rt.tasks.reloadAssignedTasks();
	// A live round: started with the directory ready, but the member is not in that worktree right now (equivalent to another foreground running it while this process is asked to append instructions).
	// Note the body given here is outside `reworkPrompt`: R4's criterion is exactly "active and the member is not in that worktree".
	const pendingEntry = liveRoundPending(taskId, wtRec, {
		generation: 5,
		dirReady: true,
		prompt: seededRun.reworkPrompt,
	});
	rt.pending.set(taskId, pendingEntry);
	try {
		const text = `再补一句：${taskId} 把日志也补上`;
		const rowBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`R4-started 追加指令必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		// The body can only be steered into that round: one insert, no new round.
		expect(
			observations.inserts.length,
			`R4-started 的正文只能 steer 一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).text,
			`steer 的正文必须是本次 talk 全文：${JSON.stringify(expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text)}`,
		).toBe(`[rework from boss]\n${text}`);
		const rowAfter = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
		// The row state itself is unchanged (it is already active); what matters is that the run snapshot is field-identical — erasing `started` would make recovery treat it as "never started" and start another round.
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(after?.run),
			`R4-started 不得覆写活回合的 run 快照：期望 ${JSON.stringify(seededRun)}，实际 ${JSON.stringify(after?.run)}`,
		).toBe(JSON.stringify(seededRun));
		expect(
			after?.generation,
			`R4-started 不得改 generation：${after?.generation}`,
		).toBe(5);
		expect(
			rowBefore === rowAfter || after?.state === "active",
			`R4-started 只允许把行翻成 active：${JSON.stringify(after?.state)}`,
		).toBeTruthy();
		expect(
			pendingEntry.reworkPrompt,
			`R4-started 不得覆盖内存 pending 的正文（那一轮提示词早已定稿）：${pendingEntry.reworkPrompt}`,
		).toBe(seededRun.reworkPrompt);
		// This rework is already inside the same ledger transaction: the latest request must persist with this activation instead of leaving the previous round's text behind.
		expect(
			after?.lastReworkText,
			`R4-started 必须把最新返工要求写进账本：${JSON.stringify(after?.lastReworkText)}`,
		).toBe(text);
		const bossView = rt.getTaskText({ taskId });
		const memberView = readMemberTasksFromDisk(
			rt.paths.root,
			"w1",
			"worker",
			taskId,
		);
		expect(
			bossView.includes(`[LATEST REWORK]\n${text}`) &&
				!bossView.includes(oldRework),
			`get_task 必须展示最新返工要求：${bossView}`,
		).toBeTruthy();
		expect(
			memberView.includes(`[LATEST REWORK]\n${text}`) &&
				!memberView.includes(oldRework),
			`成员 [TASKS] 必须展示最新返工要求：${memberView}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		removeWorktree(wtRec, { force: true });
	}
});
it("task-ledger-persist/E10b(R5 started)-原地追加进已开跑的回合也必须把最新返工要求写回账本，get_task 与成员 [TASKS] 同步", async () => {
	const fixture = freshGitProject("ledger-r5-started-persist");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-started-persist",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	try {
		const created = await rt.createTask(
			"w1",
			"原地追加也要持久化",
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
		).toBe(wtRec.path);
		const oldRework = "上一轮返工：先修缓存边界";
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(row, "前置：账本必须有这条工单").not.toBe(undefined);
		appendLedger(fixture.paths, [
			{
				...expectDefined(row, "前置：账本必须有这条工单"),
				lastReworkText: oldRework,
			},
		]);
		rt.tasks.reloadAssignedTasks(true);
		const runBefore = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId)?.run,
		);
		observations.inserts.length = 0;
		const text = `再补一句 ${taskId}：把指标也补上`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(talk.ok, `原地追加必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		expect(
			!talk.message.includes("ledger write-back was not registered"),
			`无竞争时补写必须成功、回执不得带未登记附注：${talk.message}`,
		).toBeTruthy();
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"前置：observations.inserts[0] 必须存在",
				).name === "w1",
			`原地追加必须投递一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).text.includes("把指标也补上"),
			`投递正文必须是这次追加：${expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`原地追加不得改状态：${JSON.stringify(after?.state)}`,
		).toBe("active");
		expect(
			after?.lastReworkText,
			`R5-started 必须把最新返工要求写回账本：${JSON.stringify(after?.lastReworkText)}`,
		).toBe(text);
		expect(
			JSON.stringify(after?.run),
			`R5-started 不得改活回合的 run 快照：期望 ${runBefore}，实际 ${JSON.stringify(after?.run)}`,
		).toBe(runBefore);
		const bossView = rt.getTaskText({ taskId });
		const memberView = readMemberTasksFromDisk(
			rt.paths.root,
			"w1",
			"worker",
			taskId,
		);
		expect(
			bossView.includes(`[LATEST REWORK]\n${text}`) &&
				!bossView.includes(oldRework),
			`get_task 必须展示最新返工要求：${bossView}`,
		).toBeTruthy();
		expect(
			memberView.includes(`[LATEST REWORK]\n${text}`) &&
				!memberView.includes(oldRework),
			`成员 [TASKS] 必须展示最新返工要求：${memberView}`,
		).toBeTruthy();
		holdTurn.resolve();
		await rt.settlePending(5000);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10c(R5 conflict)-投递期间另一条已接受返工先登记：不覆盖先登记文本，回执报冲突", async () => {
	const fixture = freshGitProject("ledger-r5-conflict");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-conflict",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	const realInsert = rt.pool.insert;
	let injected = false;
	try {
		const created = await rt.createTask(
			"w1",
			"并发返工冲突",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		// While this one awaits insert, another accepted rework finishes its registration (run unchanged): the CAS baseline is the version from before delivery,
		// so this later arrival must see "the earlier registered text differs from the old value" and report a conflict instead of overwriting it as the old value.
		rt.pool.insert = async (name, text) => {
			const row = readTaskLedger(fixture.paths).get(taskId);
			expect(row, "前置：账本行在").not.toBe(undefined);
			appendLedger(fixture.paths, [
				{
					...expectDefined(row, "前置：账本必须有这条工单"),
					lastReworkText: "另一条先登记的正文",
				},
			]);
			injected = true;
			return realInsert(name, text);
		};
		const text = `再补一句 ${taskId}：本条后到`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`投递已成功，返工不得失败：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(injected, "前置：投递期间必须真的写入另一条登记").toBeTruthy();
		expect(
			observations.inserts.length,
			`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("first-registered") &&
				talk.message.includes("另一条先登记的正文"),
			`回执必须报冲突并给出当前已登记文本：${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.lastReworkText,
			`后到正文绝不能覆盖先登记文本：${JSON.stringify(after?.lastReworkText)}`,
		).toBe("另一条先登记的正文");
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10d(R5 stale)-投递期间工单换轮：CAS 按 run 身份拒写，回执说明以 get_task 为准", async () => {
	const fixture = freshGitProject("ledger-r5-stale");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-stale",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	const realInsert = rt.pool.insert;
	let injected = false;
	try {
		const created = await rt.createTask(
			"w1",
			"并发返工换轮",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		// The old body lands in the ledger first, and the injection only swaps the run identity while keeping the old body verbatim: this way "refuse to write" can be judged by the run-identity CAS alone,
		// never faked by "round swap" words appearing in the injected copy or by the old body already being rewritten (the receipt criterion must come from ledger facts too).
		const oldRework = "上一轮要求：先保持缓存边界";
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row !== undefined && row.run !== undefined,
			"前置：账本行与 run 快照都在",
		).toBeTruthy();
		appendLedger(fixture.paths, [
			{
				...expectDefined(row, "前置：账本必须有这条工单"),
				lastReworkText: oldRework,
			},
		]);
		rt.tasks.reloadAssignedTasks(true);
		observations.inserts.length = 0;
		rt.pool.insert = async (name, text) => {
			const current = expectDefined(
				readTaskLedger(fixture.paths).get(taskId),
				"前置：current 必须存在",
			);
			expect(
				current !== undefined && current.run !== undefined,
				"前置：投递期间账本行与 run 快照都在",
			).toBeTruthy();
			// Only the run identity (generation/acceptedAt) is swapped; lastReworkText keeps the previous round's old value.
			appendLedger(fixture.paths, [
				{
					...current,
					run: {
						...current.run,
						generation: (runOf(current).generation ?? 1) + 1,
						acceptedAt: (runOf(current).acceptedAt ?? 0) + 1000,
					} as TaskRunSnapshot,
				},
			]);
			injected = true;
			return realInsert(name, text);
		};
		const text = `再补一句 ${taskId}：跟着旧轮`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`投递已成功，返工不得失败：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(injected, "前置：投递期间必须真的换轮").toBeTruthy();
		expect(
			observations.inserts.length,
			`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("changed run, state or owner") &&
				talk.message.includes("get_task"),
			`换轮时回执必须命中明确的 stale 附注并以 get_task 为准：${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.lastReworkText,
			`换轮后的登记绝不能被旧轮正文覆盖，旧值必须保留：${JSON.stringify(after?.lastReworkText)}`,
		).toBe(oldRework);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10e(R5 CAS)-投递等待期并行登记不同正文：同文也不得事务外早退而漏报冲突", async () => {
	const fixture = freshGitProject("ledger-r5-same-base");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-same-base",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	const realInsert = rt.pool.insert;
	let injected = false;
	try {
		const created = await rt.createTask(
			"w1",
			"同文重发也必须进事务核对",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		const text = `再补一句 ${taskId}：这条正文账本里本来就有`;
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(row, "前置：账本行在").not.toBe(undefined);
		// Before delivery the ledger already holds the same body: the old implementation early-returned on `previous === text` outside the transaction,
		// so when someone wrote a different body during the delivery wait it never noticed and treated this delivery as "no change";
		// the only reliable criterion is to re-check against the pre-delivery version inside the transaction.
		appendLedger(fixture.paths, [
			{
				...expectDefined(row, "前置：账本必须有这条工单"),
				lastReworkText: text,
			},
		]);
		rt.tasks.reloadAssignedTasks(true);
		observations.inserts.length = 0;
		rt.pool.insert = async (name, body) => {
			const current = readTaskLedger(fixture.paths).get(taskId);
			expect(current, "前置：投递期间账本仍可读").not.toBe(undefined);
			appendLedger(fixture.paths, [
				{
					...expectDefined(current, "前置：current 必须存在"),
					lastReworkText: "并行写入的正文",
				},
			]);
			injected = true;
			return realInsert(name, body);
		};
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`投递已成功，返工不得失败：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(injected, "前置：投递期间必须真的写入并行正文").toBeTruthy();
		expect(
			observations.inserts.length,
			`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("并行写入的正文"),
			`同文重发也必须经事务内核对、并行写入不同正文要报冲突并给出已登记文本：${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.lastReworkText,
			`本条绝不能覆盖并行登记的正文：${JSON.stringify(after?.lastReworkText)}`,
		).toBe("并行写入的正文");
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
