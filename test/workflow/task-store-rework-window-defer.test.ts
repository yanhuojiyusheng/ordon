/**
 * 域 B（`task-ledger-persist`）：started 但目录未就绪的窗口与 R4 覆写活 run。
 *
 * 拆分自原 `scripts/unit/task-ledger-persist.mjs`，用例标题逐字保留；共享夹具见 `_ledger-fixture.ts`，
 * 跨进程探针见 `_ledger-probes/*.probe.ts`。
 */

import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import {
	appendLedger,
	buildTeam,
	expectDefined,
	freshGitProject,
	liveRoundPending,
	looseQueuedTask,
	observeDelivery,
	observeDirs,
	queuedTaskOf,
	reworkPromptReaches,
	runtimeInternals,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E10f(R5 stale)-投递等待期活工单迁移部门/发送人：归属按投递前快照比对，不得仍声称同一归属", async () => {
	const fixture = freshGitProject("ledger-r5-owner");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-owner",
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
			"换派活人后归属必须重核",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		observations.inserts.length = 0;
		// 模拟 runtime-roster 的活工单迁移：投递等待期换了归属部门与 run 发送人镜像（派活人本身未变，投递闸门查不到）。
		// 旧实现只比对目标/轮次/旧正文，会把新归属的登记算到旧派活人头上并声称成功。
		rt.pool.insert = async (name, body) => {
			const current = expectDefined(
				readTaskLedger(fixture.paths).get(taskId),
				"前置：current 必须存在",
			);
			expect(current, "前置：投递期间账本仍可读").not.toBe(undefined);
			appendLedger(fixture.paths, [
				{
					...current,
					assignerDepartment: "migrated-dept",
					assignerGeneration: 7,
					run: {
						...expectDefined(
							expectDefined(current, "前置：current 必须存在").run,
							"前置：run 快照必须存在",
						),
						sender: "阿岚",
					},
				},
			]);
			injected = true;
			return realInsert(name, body);
		};
		const text = `再补一句 ${taskId}：换派活人期间的正文`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`投递已成功，返工不得失败：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(injected, "前置：投递期间必须真的换了归属").toBeTruthy();
		expect(
			observations.inserts.length,
			`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") && talk.message.includes("owner"),
			`换派活人后补写必须按旧快照拒写并说明归属已变：${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.assignerDepartment,
			`迁移后的归属字段不得被补写回滚：${JSON.stringify(after?.assignerDepartment)}`,
		).toBe("migrated-dept");
		expect(
			after?.lastReworkText,
			`归属已变时不得把本条正文登记成新归属的要求：${JSON.stringify(after?.lastReworkText)}`,
		).not.toBe(text);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E11(barrier)-隔离返工正文只在 setMemberDir 之后进成员会话：主目录零投递、恰一条、在 worktree 目录", async () => {
	const fixture = freshGitProject("ledger-dir-barrier");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-dir-barrier",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const dirSwitches: Array<{ carriersBefore: number; to: string | undefined }> =
		[];
	const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
	rt.pool.setMemberDir = async (...args) => {
		// 切目录这一刻：本次 talk 的正文一次都还没进过成员会话（这条是直接证据，不靠时序推断）。
		const carriersBefore = [
			...observations.inserts,
			...observations.prompts,
		].filter((item) => item.text.includes("切目录之后的追加"));
		dirSwitches.push({ carriersBefore: carriersBefore.length, to: args[1] });
		await realSetMemberDir(...args);
	};
	try {
		const created = await rt.createTask(
			"w1",
			"隔离单切换目录",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(
			wtRec !== undefined && existsSync(wtRec.path),
			`前置：隔离任务必须带真 worktree：${JSON.stringify(wtRec)}`,
		).toBeTruthy();
		expect(rt.pool.memberDir("w1"), "前置：首轮结束后成员应已复位主目录").toBe(
			undefined,
		);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：先进入 pending_review",
		).toBe("pending_review");
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const text = `追加：${taskId} 切目录之后的追加`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(talk.ok, `隔离返工必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		await rt.settlePending(8000);
		// 只认「这一轮返工」的切目录：窗口内可能因为别的回合也切一次，所以按「切到该 worktree」筛。
		const mine = dirSwitches.filter(
			(item) => item.to === expectDefined(wtRec, "前置：wtRec 必须存在").path,
		);
		expect(
			mine.length,
			`返工必须真的把成员切回该 worktree：${JSON.stringify(dirSwitches)}`,
		).toBeGreaterThanOrEqual(1);
		expect(
			mine.every((item) => item.carriersBefore === 0),
			`setMemberDir 之前不得有任何本次正文的投递：${JSON.stringify(dirSwitches)}`,
		).toBeTruthy();
		// 本次正文只交给那一轮起跑提示，不 insert、不双投。
		expect(
			observations.inserts.length === 0 && observations.prompts.length === 1,
			`本次正文必须恰好交付一次（insert 与 prompt 不许双投）：${JSON.stringify([...observations.inserts, ...observations.prompts].map((c) => c.name))}`,
		).toBeTruthy();
		expect(
			reworkPromptReaches(
				expectDefined(
					observations.prompts[0],
					"前置：observations.prompts[0] 必须存在",
				).text,
				readTaskLedger(fixture.paths).get(taskId),
				"切目录之后的追加",
			),
			`起跑提示必须指向最新契约、正文不得双投：${JSON.stringify(expectDefined(observations.prompts[0], "前置：observations.prompts[0] 必须存在").text)}`,
		).toBeTruthy();
		const carriers = observations.prompts;
		expect(
			expectDefined(carriers[0], "前置：carriers[0] 必须存在").dir,
			`本次正文必须投在 worktree 目录里：期望 ${expectDefined(wtRec, "前置：wtRec 必须存在").path}，实际 ${JSON.stringify(carriers[0])}`,
		).toBe(expectDefined(wtRec, "前置：wtRec 必须存在").path);
		expect(
			expectDefined(carriers[0], "前置：carriers[0] 必须存在").text.includes(
				"[TASKS]",
			) &&
				expectDefined(carriers[0], "前置：carriers[0] 必须存在").text.includes(
					"get_task",
				),
			`投递的正文必须是本次 talk 全文：${JSON.stringify(expectDefined(carriers[0], "前置：carriers[0] 必须存在").text)}`,
		).toBeTruthy();
		// 主目录会话里一条都不能有。
		expect(
			observations.inserts.every((item) => item.dir === wtRec.path),
			`主目录里不得出现本次正文：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		0;
	}
});
it("task-ledger-persist/E13(窗口)-R4 started 但目录未就绪：正文并进 reworkPrompt、defer 不 insert、run/generation 不动，开跑时读一次", async () => {
	const fixture = freshGitProject("ledger-window-r4");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-r4",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	// 只能在 `stubPool` 之后包一次观察层：再覆盖 `pool.runTask` 会把这一层打掉（prompts 永远收不到）。
	const observations = observeDirs(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"窗口内的隔离返工",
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
			sessionId: "sess-window-r4",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: {
					path: expectDefined(wtRec, "前置：wtRec 必须存在").path,
					createdAt: expectDefined(wtRec, "前置：wtRec 必须存在").createdAt,
				},
			},
			reworkPrompt: "[talk from boss]\n第一次返工",
			priorReportKey: "k-2",
		};
		expectDefined(row, "前置：row 必须存在").state = "active";
		expectDefined(row, "前置：row 必须存在").reportedDone = false;
		expectDefined(row, "前置：row 必须存在").generation = 1;
		row.run = JSON.parse(JSON.stringify(seededRun));
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		// 窗口：`prepareTaskWorkspace` 已置 `started`，但目录还没切好（没有 `dirReady`）。
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: seededRun.reworkPrompt,
		});
		rt.pending.set(taskId, pendingEntry);
		const text = `窗口里的追加：${taskId} 补一句`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`窗口内的追加必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		// 窗口不投递：正文交给开跑的那一轮（`composeTaskPrompt` 会读它）。
		expect(
			observations.inserts.length,
			`窗口内不得 insert：${JSON.stringify(observations.inserts)}`,
		).toBe(0);
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify({ ...after?.run, reworkPrompt: seededRun.reworkPrompt }),
			`窗口内只允许改 run.reworkPrompt，其它凭据（started/generation/acceptedAt/priorReportKey）必须原样：${JSON.stringify(after?.run)}`,
		).toBe(JSON.stringify(seededRun));
		expect(
			after?.run?.reworkPrompt?.includes("补一句") &&
				after?.run?.reworkPrompt?.includes("第一次返工"),
			`窗口内的正文必须落进 run.reworkPrompt（崩溃后要靠它恢复）：${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			after?.generation,
			`窗口内不得改 generation：${after?.generation}`,
		).toBe(1);
		expect(
			expectDefined(
				pendingEntry.reworkPrompt,
				"前置：pendingEntry 必须存在",
			).includes("补一句") &&
				expectDefined(
					pendingEntry.reworkPrompt,
					"前置：pendingEntry 必须存在",
				).includes("第一次返工"),
			`窗口内的正文必须累加进 reworkPrompt（不许覆盖旧指令）：${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		// 目录就绪后那一轮开跑：正文恰好被读到一次，且只在正确目录里。
		observations.prompts.length = 0;
		pendingEntry.dirReady = true;
		pendingEntry.reworkPrompt = ("[talk from boss]\n第一次返工\n\n" +
			expectDefined(
				expectDefined(pendingEntry, "前置：pendingEntry 必须存在").reworkPrompt,
				"前置：pendingEntry.reworkPrompt 必须存在",
			)
				.split("\n\n")
				.pop()) as string;
		await rt.tasks.queueTask(
			taskId,
			queuedTaskOf(pendingEntry),
			reportFile(fixture.paths, taskId),
		);
		await rt.settlePending(8000);
		const carriers = observations.prompts.filter(
			(item) => item.text.includes("补一句") || item.text.includes("get_task"),
		);
		expect(
			carriers.length,
			`窗口里的正文必须被那一轮读到且只读一次：${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 40)))}`,
		).toBe(1);
		expect(
			reworkPromptReaches(
				expectDefined(carriers[0], "前置：carriers[0] 必须存在").text,
				readTaskLedger(fixture.paths).get(taskId),
				"补一句",
			),
			`最新正文由账本承载、提示词只指向契约（不得重复）：${JSON.stringify(expectDefined(carriers[0], "前置：carriers[0] 必须存在").text)}`,
		).toBeTruthy();
		expect(
			expectDefined(carriers[0], "前置：carriers[0] 必须存在").dir,
			`正文必须在 worktree 目录里：${JSON.stringify(carriers[0])}`,
		).toBe(wtRec.path);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E14(窗口)-同一窗口连发两条 talk：正文累加成一条，两段都在且各出现一次，不 insert、不多起回合", async () => {
	const fixture = freshGitProject("ledger-window-twice");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-twice",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	// 同上：不覆盖 `pool.runTask`，否则观察层被打掉。
	const observations = observeDirs(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"窗口内连发两条",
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
		expectDefined(row, "前置：row 必须存在").state = "active";
		expectDefined(row, "前置：row 必须存在").generation = 1;
		row.run = {
			sessionId: "sess-window-twice",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: {
					path: expectDefined(wtRec, "前置：wtRec 必须存在").path,
					createdAt: wtRec.createdAt,
				},
			},
			reworkPrompt: "[talk from boss]\n旧指令",
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: "[talk from boss]\n旧指令",
		});
		rt.pending.set(taskId, pendingEntry);
		const talkA = await rt.reworkTask("boss", taskId, `第一段：${taskId} 甲`);
		const talkB = await rt.reworkTask("boss", taskId, `第二段：${taskId} 乙`);
		expect(
			talkA.ok && talkB.ok,
			`窗口内两次 talk 都必须成功：${JSON.stringify([talkA.ok, talkB.ok])}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`窗口内不得 insert：${JSON.stringify(observations.inserts)}`,
		).toBe(0);
		const body = expectDefined(
			pendingEntry.reworkPrompt,
			"前置：body 必须存在",
		);
		expect(
			body.split("甲").length - 1 === 1 && body.split("乙").length - 1 === 1,
			`两段正文必须都在且各一次（累加而不是覆盖）：${body}`,
		).toBeTruthy();
		// 窗口结束后那一轮就绪开跑：正文只由这一轮读一次。
		pendingEntry.dirReady = true;
		observations.prompts.length = 0;
		await rt.tasks.queueTask(
			taskId,
			queuedTaskOf(pendingEntry),
			reportFile(fixture.paths, taskId),
		);
		await rt.settlePending(8000);
		const carriers = observations.prompts.filter(
			(item) => item.text.includes("甲") || item.text.includes("get_task"),
		);
		expect(
			carriers.length,
			`合并后的正文必须只投一次：${JSON.stringify(observations.prompts.length)}`,
		).toBe(1);
		const row14 = readTaskLedger(fixture.paths).get(taskId);
		expect(
			expectDefined(carriers[0], "前置：carriers[0] 必须存在").text.split("甲")
				.length -
				1 ===
				1 &&
				!expectDefined(carriers[0], "前置：carriers[0] 必须存在").text.includes(
					"乙",
				),
			`早期段随提示词一次、最新段不重贴：${JSON.stringify(expectDefined(carriers[0], "前置：carriers[0] 必须存在").text)}`,
		).toBeTruthy();
		expect(
			reworkPromptReaches(
				expectDefined(carriers[0], "前置：carriers[0] 必须存在").text,
				row14,
				"乙",
			),
			`最新段必须由账本承载：${JSON.stringify(row14?.lastReworkText)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E15–E16. 窗口崩溃恢复 + R5 窗口（周宁真实 barrier 结论）

it("task-ledger-persist/E15(崩溃恢复)-窗口内正文必须落进 run.reworkPrompt：新 runtime 恢复出的 pending 带着它，compose 时恰好读一次", async () => {
	const fixture = freshGitProject("ledger-window-recover");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-recover",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	try {
		// `worktreeOf` 从盘上 load 记录：必须用真隔离任务造出 worktree，否则 `liveWorktree` 不认、R4 根本不进候选。
		const created = await rt.createTask(
			"w1",
			"窗口崩溃恢复的正文",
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
			sessionId: "sess-window-recover",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: {
					path: expectDefined(wtRec, "前置：wtRec 必须存在").path,
					createdAt: wtRec.createdAt,
				},
			},
			reworkPrompt: "[talk from boss]\n旧指令",
			// 必须是当前报告的 stat：否则 `isTaskReportSettled` 会判这一轮已结算，重启后 `readTasks` 直接把它滤掉。
			priorReportKey: journal.reportStatKey(reportFile(fixture.paths, taskId)),
		};
		expectDefined(row, "前置：row 必须存在").state = "active";
		expectDefined(row, "前置：row 必须存在").reportedDone = false;
		expectDefined(row, "前置：row 必须存在").generation = 1;
		row.run = JSON.parse(JSON.stringify(seededRun));
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		// 窗口：`prepareTaskWorkspace` 已置 `started`，目录还没就绪（没有 `dirReady`）。
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: seededRun.reworkPrompt,
		});
		rt.pending.set(taskId, pendingEntry);
		// 建单那一轮的回合/投递也在这一层观察里，投递断言只看窗口这一次。
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const text = `窗口里的正文：${taskId} 崩溃前必落盘`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`窗口内的追加必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		// ① 锁内必须把它写进 run.reworkPrompt（崩溃前唯一的盘上载体）。
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("崩溃前必落盘") &&
				after?.run?.reworkPrompt?.includes("旧指令"),
			`窗口内正文必须累加进 run.reworkPrompt：${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		// ② 其它凭据一字不动：活回合靠它们恢复。
		expect(
			JSON.stringify(after?.run?.started),
			`窗口持久化只许动 reworkPrompt：started 必须原样：${JSON.stringify(after?.run?.started)}`,
		).toBe(JSON.stringify(seededRun.started));
		expect(
			after?.run?.generation === seededRun.generation &&
				after?.run?.acceptedAt === seededRun.acceptedAt &&
				after?.run?.sender === seededRun.sender &&
				after?.run?.priorReportKey === seededRun.priorReportKey,
			`generation/acceptedAt/sender/priorReportKey 必须原样：${JSON.stringify({ ...after?.run, reworkPrompt: undefined, started: undefined })}`,
		).toBeTruthy();
		// ③ 窗口不投递。
		expect(
			observations.inserts.length === 0 && observations.prompts.length === 0,
			`窗口内不得投递：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBeTruthy();
		await rt.stopAndWait();
		rt.stop();
		// ④ 新进程（模拟 compose 前崩溃）：`readTasks` 从 run 还原出的 pending 必须带着这段正文。
		const restored = journal
			.readTasks(fixture.paths)
			.find((item) => item.taskId === taskId);
		expect(
			restored?.reworkPrompt?.includes("崩溃前必落盘") &&
				restored?.reworkPrompt?.includes("旧指令"),
			`恢复出来的 pending 必须带着这段正文：${JSON.stringify(restored?.reworkPrompt)}`,
		).toBeTruthy();
		// ⑤ 那一轮 compose 出来的提示词里恰好一次。
		const rt2 = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-window-recover",
				deliverToBoss: () => {},
			}),
		);
		stubPool(rt2);
		const observed2 = observeDirs(rt2);
		try {
			rt2.tasks.reloadAssignedTasks();
			const restoredPending = {
				...restored,
				cancellation: new AbortController(),
				resuming: true,
			};
			await rt2.tasks.queueTask(
				taskId,
				looseQueuedTask<QueuedTask>(restoredPending),
				reportFile(fixture.paths, taskId),
			);
			await rt2.settlePending(8000);
			const carriers = observed2.prompts;
			expect(
				carriers.length,
				`恢复后的那一轮必须恰好读到一次：${JSON.stringify(observed2.prompts.map((p) => p.text.slice(0, 60)))}`,
			).toBe(1);
			expect(
				reworkPromptReaches(
					expectDefined(carriers[0], "前置：carriers[0] 必须存在").text,
					readTaskLedger(fixture.paths).get(taskId),
					"崩溃前必落盘",
				),
				`恢复后的起跑提示必须指向最新契约且旧正文不重贴：${JSON.stringify(expectDefined(carriers[0], "前置：carriers[0] 必须存在").text)}`,
			).toBeTruthy();
		} finally {
			await rt2.stopAndWait();
			rt2.stop();
		}
	} finally {
		await rt.stopAndWait().catch(() => {});
		rt.stop();
	}
});
