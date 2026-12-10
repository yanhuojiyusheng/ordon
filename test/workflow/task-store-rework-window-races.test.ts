/**
 * Domain B (`task-ledger-persist`): window races: dual foreground, reactivation and takeover.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	expectDefined,
	fenceSyncMemberContext,
	freshGitProject,
	ledgerIds,
	liveRoundPending,
	mustGet,
	observeDelivery,
	observeDirs,
	poolInternals,
	reworkPromptReaches,
	runtimeInternals,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E16(R5 窗口)-成员就在那条 worktree 里但目录未就绪：判 defer、正文落 run.reworkPrompt、一条 insert 都不许有", async () => {
	const fixture = freshGitProject("ledger-window-r5");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-r5",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"R5 窗口正文",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		const seededRun = {
			sessionId: "sess-window-r5",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: { path: wtRec.path, createdAt: wtRec.createdAt },
			},
			reworkPrompt: "[talk from boss]\n旧指令",
		};
		row.state = "active";
		row.reportedDone = false;
		row.generation = 1;
		row.run = JSON.parse(JSON.stringify(seededRun));
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		// Zhou Ning's real binding order: inside `setMemberDir` the `memberDirs.set` has already run (`memberDir === wt.path`),
		// but `executeTaskBody` has not reached the point where `dirReady` is set — that is exactly the R5 window (the member is already inside that worktree).
		poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: seededRun.reworkPrompt,
		});
		rt.pending.set(taskId, pendingEntry);
		// Same as above: only observe the delivery made inside the window.
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const text = `窗口里的正文：${taskId} 不许 insert`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`R5 窗口内的追加必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		// Judges defer: not a single insert is allowed (Zhou Ning measured that the old rule inserted one but the body never reached the prompt = silently lost).
		expect(
			observations.inserts.length,
			`R5 窗口判 defer，绝不许 insert：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBe(0);
		expect(
			observations.prompts.length,
			`R5 窗口也不许另起回合：${observations.prompts.length}`,
		).toBe(0);
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("不许 insert") &&
				after?.run?.reworkPrompt?.includes("旧指令"),
			`R5 窗口的正文必须落进 run.reworkPrompt（崩溃边界）：${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			JSON.stringify(after?.run?.started),
			`窗口只动 reworkPrompt：started 必须原样：${JSON.stringify(after?.run?.started)}`,
		).toBe(JSON.stringify(seededRun.started));
		expect(
			after?.state,
			`R5 窗口不得改行状态：${JSON.stringify(after?.state)}`,
		).toBe("active");
		expect(
			expectDefined(
				pendingEntry.reworkPrompt,
				"前置：pendingEntry 必须存在",
			).includes("不许 insert"),
			`正文必须并进内存 pending（那一轮 compose 才读得到）：${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		// The same request resubmitted within the window under a new number or retry: idempotent append, never two copies.
		const retry = await rt.reworkTask("boss", taskId, text);
		expect(
			retry.ok,
			`窗口内重试必须成功：${JSON.stringify(retry)}`,
		).toBeTruthy();
		const afterRetry = readTaskLedger(fixture.paths).get(taskId);
		expect(
			expectDefined(
				pendingEntry.reworkPrompt,
				"前置：pendingEntry 必须存在",
			).split(text).length - 1,
			`窗口内重试不得把同一段正文追加两遍：${pendingEntry.reworkPrompt}`,
		).toBe(1);
		expect(
			expectDefined(
				expectDefined(afterRetry, "前置：afterRetry 必须存在").run
					?.reworkPrompt,
				"前置：run.reworkPrompt 必须存在",
			).split(text).length - 1,
			`窗口内重试不得把同一段正文写两遍进 run：${JSON.stringify(afterRetry?.run?.reworkPrompt)}`,
		).toBe(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E12(窗口真实 barrier)-talk 落在 setMemberDir 之前：本轮提示词必须带上这段正文、主会话零 insert", async () => {
	const fixture = freshGitProject("ledger-window-barrier");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-barrier",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
	let taskId = "";
	let windowTalk: Promise<unknown> | undefined;
	rt.pool.setMemberDir = async (...args) => {
		// A real barrier: `setMemberDir` has not returned yet (`memberDirs` unchanged, `dirReady` unset) and a reworkTask is sent back right now.
		// This round's combined prompt must be built after the directory switch, or that body only lands in the session and never reaches the prompt.
		if (taskId && windowTalk === undefined && args[1] !== undefined) {
			windowTalk = rt.reworkTask("boss", taskId, windowText);
		}
		await realSetMemberDir(...args);
	};
	const windowText = "窗口 barrier 里的正文";
	try {
		const created = await rt.createTask(
			"w1",
			"窗口 barrier 单",
			undefined,
			undefined,
			{ isolate: true },
		);
		const createdId = created.taskId;
		await rt.settlePending(5000);
		taskId = createdId;
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：首轮先进入 pending_review",
		).toBe("pending_review");
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		windowTalk = undefined;
		// Send one back: this round will switch back to that worktree, and the hook appends another talk inside `setMemberDir` (= inside the window).
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`打回：${taskId} 切目录前的追加`,
		);
		expect(talk.ok, `打回必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		if (windowTalk) await windowTalk;
		await rt.settlePending(8000);
		const carriers = observations.prompts;
		expect(
			carriers.length,
			`窗口里的正文必须由这一轮读到且只读一次：${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 60)))}`,
		).toBe(1);
		expect(
			reworkPromptReaches(
				expectDefined(carriers[0], "前置：carriers[0] 必须存在").text,
				readTaskLedger(fixture.paths).get(taskId),
				windowText,
			),
			`起跑提示必须指向最新契约、正文不得重复：${JSON.stringify(expectDefined(carriers[0], "前置：carriers[0] 必须存在").text)}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`窗口内不许 insert（正文只能进这一轮的提示词）：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBe(0);
		expect(
			expectDefined(carriers[0], "前置：carriers[0] 必须存在").dir,
			`正文必须在 worktree 目录里：${JSON.stringify(expectDefined(carriers[0], "前置：carriers[0] 必须存在").dir)}`,
		).toBe(wtRec.path);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E17-竞态一：登记后入队前的 await 窗口里再打回一条，两条正文合成一轮、各一次、目录正确", async () => {
	const fixture = freshGitProject("ledger-race-window");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-window",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	// The rework round is wedged: after it starts, reading the ledger shows whether the `run` snapshot holds two bodies.
	const runGate = Promise.withResolvers();
	// The prompt must be recorded **before entering the gate**: a round wedged inside the gate already counts as started, so recording after the gate opens would miss "how many rounds started".
	const roundPrompts: ObservedInsert[] = [];
	const recordedRun = rt.pool.runTask.bind(rt.pool);
	rt.pool.runTask = async (name, text, ...rest) => {
		roundPrompts.push({ name, text, dir: rt.pool.memberDir(name) });
		// With the start prompt now pointing at the latest contract, the body is no longer pasted into the prompt; the gate identifies the round by "this is a rework turn".
		if (text.includes("Rework task")) await runGate.promise;
		return recordedRun(name, text, ...rest);
	};
	const firstText = "打回：第一条指令";
	const secondText = "加入第二条指令";
	try {
		const created = await rt.createTask(
			"w1",
			"竞态一的单",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：首轮必须先进入 pending_review",
		).toBe("pending_review");
		expect(
			!rt.taskPromises.has(taskId),
			"前置：本进程不能已经排着这条工单的回合",
		).toBeTruthy();
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		// The `createTask` round is also a `runTask`, so clear it first and count only the rework round.
		roundPrompts.length = 0;
		const fence = fenceSyncMemberContext(rt);
		// The first one: after activation it is wedged on `syncMemberContext` (registered, not yet enqueued).
		const firstTalk = rt.reworkTask(
			"boss",
			taskId,
			`${firstText}（${taskId}）`,
		);
		await fence.entered;
		// The second one: the ledger is already active now, and memory must already hold the pending registered by the first.
		const secondTalk = await rt.reworkTask(
			"boss",
			taskId,
			`${secondText}（${taskId}）`,
		);
		fence.release();
		const firstResult = await firstTalk;
		expect(
			firstResult.ok,
			`第一条 talk 必须成功：${JSON.stringify(firstResult)}`,
		).toBeTruthy();
		expect(
			secondTalk.ok,
			`第二条 talk 必须成功：${JSON.stringify(secondTalk)}`,
		).toBeTruthy();
		// Wait for the rework round to really start (it is wedged on runGate, which makes the ledger easy to read).
		for (let i = 0; i < 400 && roundPrompts.length === 0; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(
			roundPrompts.length,
			`两条 talk 必须只起一轮驱动（起 ${roundPrompts.length} 轮：${JSON.stringify(roundPrompts.map((item) => item.text.slice(0, 40)))}）`,
		).toBe(1);
		const prompt = expectDefined(
			roundPrompts[0],
			"前置：roundPrompts[0] 必须存在",
		).text;
		const row17 = readTaskLedger(fixture.paths).get(taskId);
		expect(
			prompt.includes(firstText),
			`第一条正文不得双投：${prompt}`,
		).not.toBe(Boolean(row17?.lastReworkText?.includes(firstText)));
		expect(
			reworkPromptReaches(prompt, row17, secondText),
			`第二条正文必须由账本承载且提示词指向契约：${prompt}`,
		).toBeTruthy();
		expect(
			prompt.includes("get_task"),
			`起跑提示必须带 get_task 指引：${prompt}`,
		).toBeTruthy();
		expect(
			expectDefined(roundPrompts[0], "前置：roundPrompts[0] 必须存在").dir,
			`返工回合必须在任务 worktree 里跑：${JSON.stringify(expectDefined(roundPrompts[0], "前置：roundPrompts[0] 必须存在").dir)}`,
		).toBe(wtRec.path);
		expect(
			observations.inserts.length,
			`隔离返工一律 insert 驱动：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(0);
		const ledgerRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledgerRow?.run?.reworkPrompt?.includes(firstText) === true &&
				ledgerRow?.run?.reworkPrompt?.includes(secondText) === true,
			`账本 run 必须是两条正文合并后的那一份：${JSON.stringify(ledgerRow?.run?.reworkPrompt)}`,
		).toBeTruthy();
		runGate.resolve();
		await rt.settlePending(8000);
	} finally {
		runGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E18-竞态二(投递前取消)：激活到 insert 之间被 finishTask 取消 → ok:false「未发出」、零 insert、无 pending/concurrent 残留", async () => {
	const fixture = freshProject("ledger-race-cancel-before");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-cancel-before",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	// The target member must be a **non-write** role (Lao Zhou is a manager): only queued rework in a non-write member's hands takes the "insert to drive" branch
	// (`mainSchedule`'s else branch goes straight to `startRework`, where `requireExistingRow` already blocks cancellation).
	const headGate = Promise.withResolvers();
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		await headGate.promise;
		return doneOutcome("完成");
	};
	const taskId = "t-20261203140000-race-cancel";
	try {
		await rt.insert("m_fix", "先跑的单", {
			taskId: "t-20261203140000-race-head",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"前置：成员手里必须有一条在途队列",
		).toBeTruthy();
		// `rt.insert` itself also goes through `pool.insert`: assert only on the delivery caused by this talk.
		observations.inserts.length = 0;
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "返工取消竞态",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 2,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const fence = fenceSyncMemberContext(rt);
		const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试`);
		await fence.entered;
		const cancelled = await rt.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`取消必须成功：${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(taskId),
			"取消必须先从账本删掉这一行",
		).toBeTruthy();
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`取消后返工不得报成功（旧正文会送到已取消的工单上）：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`失败文案必须带 taskId：${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`失败文案必须写清未发出：${result.message}`,
		).toBeTruthy();
		// Cancellation itself notifies the member (`[steward] task ... was cancelled by boss`), which is a legitimate side effect of cancelling;
		// here only "not one body of this talk was delivered" is required.
		const talkInserts = observations.inserts.filter((item) =>
			item.text?.includes("请补测试"),
		);
		expect(
			talkInserts.length,
			`取消后 talk 正文一条都不许有：${JSON.stringify(talkInserts.map((item) => item.name))}`,
		).toBe(0);
		expect(!rt.pending.has(taskId), "取消后不得留 pending 残留").toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"取消后不得留 concurrentTasks 残留",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"盘上也不得留下这一行",
		).toBeTruthy();
		// (4a): after the cancellation the already-enqueued round must judge itself "no longer active" and no-op — `active()` is
		// `!stopped && !cancellation.signal.aborted && pending.get(id) === pending`, and a cancellation breaks all three.
		// Release the head order occupying the member's queue, then check whether the cancelled rework secretly ran.
		headGate.resolve();
		await rt.settlePending(8000);
		expect(runs, `取消后那条回合不得再跑（只该空跑早退）：runs=${runs}`).toBe(
			1,
		);
	} finally {
		headGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E19-竞态二(投递中取消)：insert 已开始、还在等回执时取消 → 不复活、不谎报成功（ok:false），无 pending/concurrent 残留", async () => {
	const fixture = freshProject("ledger-race-cancel-during");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-cancel-during",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const headGate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		await headGate.promise;
		return doneOutcome("完成");
	};
	const inserts: ObservedInsert[] = [];
	const insertEntered = Promise.withResolvers();
	const insertRelease = Promise.withResolvers();
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		insertEntered.resolve();
		await insertRelease.promise;
		return "";
	};
	const taskId = "t-20261203140000-race-cancel-during";
	try {
		await rt.insert("m_fix", "先跑的单", {
			taskId: "t-20261203140000-race-head-2",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"前置：成员手里必须有一条在途队列",
		).toBeTruthy();
		inserts.length = 0;
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "返工投递中取消",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 3,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请补断言`);
		await insertEntered.promise;
		const cancelled = await rt.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`取消必须成功：${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		insertRelease.resolve();
		const result = await talk;
		expect(
			!result.ok,
			`投递中被取消不得对外报旧返工成功：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`失败文案必须带 taskId：${result.message}`,
		).toBeTruthy();
		// The second of the three states: the body is already delivered, so the copy must say "delivered", never "not sent".
		expect(
			result.message.includes("body was delivered") && !result.message.includes("was not sent"),
			`已投出后被取消，文案不能说「未发出」：${result.message}`,
		).toBeTruthy();
		expect(!rt.pending.has(taskId), "取消后不得把 pending 挂回来").toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"取消后不得留 concurrentTasks 残留",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(taskId),
			"账本行必须已删（不得复活）",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"盘上也不得复活这一行",
		).toBeTruthy();
	} finally {
		insertRelease.resolve();
		headGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E22-join(R3 steer) 的 insert 也要复核：投递中被取消 → 不复活、不谎报成功、文案说「已送达」", async () => {
	const fixture = freshProject("ledger-join-cancel");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-join-cancel",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const insertEntered = Promise.withResolvers();
	const insertRelease = Promise.withResolvers();
	rt.pool.insert = async (name, text) => {
		observations.inserts.push({ name, text });
		insertEntered.resolve();
		await insertRelease.promise;
		return "";
	};
	try {
		const created = await rt.createTask("m_fix", "join 取消单");
		const taskId = created.taskId;
		await rt.settlePending(5000);
		// R3 scene: the original round is "already started with the directory ready", so sending it back can only steer (`join`).
		rt.pending.set(taskId, {
			taskId,
			target: "m_fix",
			assigner: "boss",
			text: "join 取消单",
			generation: 1,
			cancellation: new AbortController(),
			started: { at: Date.now() },
			dirReady: true,
		});
		mustGet(rt.pending, taskId, "前置：rt.pending 必须存在").dirReady = true;
		observations.inserts.length = 0;
		const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试`);
		await insertEntered.promise;
		const cancelled = await rt.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`取消必须成功：${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		insertRelease.resolve();
		const result = await talk;
		expect(
			!result.ok,
			`join 投递中被取消不得谎报成功：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId) &&
				result.message.includes("body was delivered") &&
				!result.message.includes("was not sent"),
			`join 的路上正文已经交出去了，文案必须说「已送达」：${result.message}`,
		).toBeTruthy();
		expect(!rt.pending.has(taskId), "取消后不得把 pending 挂回来").toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"取消后不得留 concurrentTasks 残留",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"盘上不得复活这一行",
		).toBeTruthy();
	} finally {
		insertRelease.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E21b-隔离早排现场（pending 无 reworkPrompt、run 是旧快照、未 started）：追加正文必须补进 run.reworkPrompt 与内存 pending", async () => {
	const fixture = freshGitProject("ledger-isolated-early-queue");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-early-queue",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const appendText = "早排之后补的正文";
	try {
		const created = await rt.createTask(
			"w1",
			"隔离早排单",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		const acceptedAt = 1700000000000;
		// Copy the scene from `createTask(..., {isolate:true})`'s early-enqueue slot: pending has only `text`, **no** `reworkPrompt`;
		// the ledger run is the old snapshot written by `queueTask`, equally without `reworkPrompt`.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").state = "active";
		expectDefined(row, "前置：row 必须存在").reportedDone = false;
		expectDefined(row, "前置：row 必须存在").run = {
			sessionId: "sess-isolated-early-queue",
			sender: "boss",
			generation: 1,
			acceptedAt,
			reworkWorktree: wtRec,
		};
		const generationBefore = row.generation;
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		rt.pending.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "隔离早排单",
			generation: 1,
			cancellation: new AbortController(),
			reworkWorktree: wtRec,
		});
		rt.taskPromises.set(taskId, Promise.resolve());
		rt.pool.memberDir = () => wtRec.path;
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`再补一句：${taskId} ${appendText}`,
			);
			expect(
				talk.ok,
				`早排现场的同目录追加必须成功：${JSON.stringify(talk)}`,
			).toBeTruthy();
			const recorded = readTaskLedger(fixture.paths).get(taskId);
			expect(
				recorded?.run?.reworkPrompt,
				`账本 run.reworkPrompt 必须正好是本次正文（不得有伪造旧段）：${JSON.stringify(recorded?.run?.reworkPrompt)}`,
			).toBe(`[rework from boss]\n再补一句：${taskId} ${appendText}`);
			expect(
				recorded?.state === "active" &&
					recorded?.reportedDone === false &&
					recorded?.generation === generationBefore,
				`追加不得改状态/代数：${JSON.stringify({
					state: recorded?.state,
					reportedDone: recorded?.reportedDone,
					generation: recorded?.generation,
				})}`,
			).toBeTruthy();
			expect(
				recorded?.run?.acceptedAt,
				`活的恢复凭据 acceptedAt 不许动：${recorded?.run?.acceptedAt}`,
			).toBe(acceptedAt);
			expect(
				rt.pending.get(taskId)?.reworkPrompt,
				`内存 pending 也要补上同一段正文：${JSON.stringify(rt.pending.get(taskId)?.reworkPrompt)}`,
			).toBe(`[rework from boss]\n再补一句：${taskId} ${appendText}`);
			expect(
				observations.inserts.length === 0 && observations.prompts.length === 0,
				`判 defer 的追加不许提前投递：inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
			).toBeTruthy();
		} finally {
			rt.taskPromises.delete(taskId);
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E21-隔离工单已有活队列、成员就在该 worktree、尚未 started：追加正文必须落进账本 run.reworkPrompt", async () => {
	const fixture = freshGitProject("ledger-isolated-append");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-append",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const firstText = "[talk from boss]\n第一次返工";
	const secondText = "第二条追加正文";
	try {
		const created = await rt.createTask(
			"w1",
			"隔离追加单",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		// Build the "already enqueued, not started" scene: `taskPromises` has a chain (decideDelivery judges defer) and `started` is unset.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").state = "active";
		expectDefined(row, "前置：row 必须存在").reportedDone = false;
		row.run = {
			sessionId: "sess-isolated-append",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkPrompt: firstText,
			reworkWorktree: wtRec,
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		rt.pending.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "隔离追加单",
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: firstText,
			reworkWorktree: wtRec,
		});
		const parked = Promise.resolve();
		rt.taskPromises.set(taskId, parked);
		// "The member is already inside that worktree right now": this is exactly the cell where the old needsLedgerWrite rule judged false.
		rt.pool.memberDir = () => wtRec.path;
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`再补一句：${taskId} ${secondText}`,
			);
			const recorded = readTaskLedger(fixture.paths).get(taskId);
			expect(
				talk.ok,
				`同目录追加必须成功：${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				recorded?.run?.reworkPrompt?.includes(firstText) === true &&
					recorded?.run?.reworkPrompt?.includes(secondText) === true,
				`账本 run.reworkPrompt 必须含两段正文（崩溃恢复才不丢）：${JSON.stringify(recorded?.run?.reworkPrompt)}`,
			).toBeTruthy();
			expect(
				recorded?.state === "active" && recorded?.reportedDone === false,
				`追加不得改变行状态：${JSON.stringify({ state: recorded?.state, reportedDone: recorded?.reportedDone })}`,
			).toBeTruthy();
			expect(
				observations.inserts.length === 0 && observations.prompts.length === 0,
				`判 defer 的追加不许提前投递：inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
			).toBeTruthy();
			expect(
				rt.pending.get(taskId),
				"追加后内存 pending 必须还在（它是正文载体）",
			).not.toBe(undefined);
		} finally {
			rt.taskPromises.delete(taskId);
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E20-驱动权接管：占位者已不在途时后来的 talk 必须接手驱动（恰好入队一次、正文不丢）", async () => {
	const fixture = freshGitProject("ledger-driver-takeover");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-driver-takeover",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	let runs = 0;
	const recordedRun = rt.pool.runTask.bind(rt.pool);
	rt.pool.runTask = async (name, text, ...rest) => {
		runs += 1;
		return recordedRun(name, text, ...rest);
	};
	const oldText = "[talk from boss]\n第一次返工";
	const newText = "接管后追加的正文";
	try {
		const created = await rt.createTask(
			"w1",
			"驱动权接管单",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = rt.worktreeOf(taskId);
		expect(wtRec, "前置：隔离任务必须留下 worktree").not.toBe(undefined);
		expect(
			!rt.taskPromises.has(taskId),
			"前置：不能还挂着这条工单的回合",
		).toBeTruthy();
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").state = "active";
		expectDefined(row, "前置：row 必须存在").reportedDone = false;
		row.run = {
			sessionId: "sess-driver-takeover",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkPrompt: oldText,
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "正文",
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: oldText,
			reworkWorktree: wtRec,
			// Nobody drives it (no `started`, no chain in `taskPromises`): a later talk must be able to take over and drive it.
		};
		rt.pending.set(taskId, pendingEntry);
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const runsBefore = runs;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`再补一句：${taskId} ${newText}`,
		);
		expect(talk.ok, `接管驱动必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		for (let i = 0; i < 400 && runs === runsBefore; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(
			runs,
			`接管后必须恰好入队跑一次：runs=${runs}（before=${runsBefore}）`,
		).toBe(runsBefore + 1);
		expect(
			observations.prompts.length === 1 &&
				expectDefined(
					observations.prompts[0],
					"前置：observations.prompts[0] 必须存在",
				).text.includes(oldText) &&
				reworkPromptReaches(
					expectDefined(
						observations.prompts[0],
						"前置：observations.prompts[0] 必须存在",
					).text,
					readTaskLedger(fixture.paths).get(taskId),
					newText,
				),
			`那一轮必须读到合并后的正文：${JSON.stringify(observations.prompts.map((item) => item.text))}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`接管走入队、不许 insert：${observations.inserts.length}`,
		).toBe(0);
		await rt.settlePending(8000);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E23-join(R3 steer) 的 insert 抛错：必须显式报「未发出」，不许谎报成功、不复活内存占位", async () => {
	const fixture = freshProject("ledger-join-insert-throws");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-join-insert-throws",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	try {
		const created = await rt.createTask("m_fix", "join 失败单");
		const taskId = created.taskId;
		await rt.settlePending(5000);
		// R3 scene: the original round is "already started with the directory ready" -> sending it back can only steer (`join`).
		const liveRound = {
			taskId,
			target: "m_fix",
			assigner: "boss",
			text: "join 失败单",
			generation: 1,
			cancellation: new AbortController(),
			started: { at: Date.now() },
			dirReady: true,
		};
		rt.pending.set(taskId, liveRound);
		observations.inserts.length = 0;
		rt.pool.insert = async () => {
			throw new Error("rack down");
		};
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`打回：${taskId} 请补测试`,
		);
		expect(
			!talk.ok,
			`join 投递失败必须显式失败：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			talk.message.includes(taskId),
			`失败文案必须带 taskId：${talk.message}`,
		).toBeTruthy();
		expect(
			talk.message.includes("was not sent"),
			`失败文案必须说「未发出」：${talk.message}`,
		).toBeTruthy();
		expect(
			!talk.message.includes("body was delivered"),
			`没投出去就不许说「已送达」：${talk.message}`,
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"投递失败的登记不得进 concurrentTasks",
		).toBeTruthy();
		expect(
			rt.pending.get(taskId) === undefined ||
				rt.pending.get(taskId) === liveRound,
			"投递失败不得换掉那条在跑回合的 pending（登记对象必须原样或撤掉）",
		).toBeTruthy();
		// This R3 registration has already persisted (active/unsettled); the failure is in delivery, so the ledger must keep exactly this one registration,
		// neither rolling back to pending_review nor producing a second/deleted row.
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after !== undefined &&
				after.state === "active" &&
				after.reportedDone === false,
			`投递失败后账本只能保留那次登记：${JSON.stringify({ state: after?.state, reportedDone: after?.reportedDone })}`,
		).toBeTruthy();
		expect(ledgerIds(fixture.paths).length, "投递失败不得凭空多出账本行").toBe(
			1,
		);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
