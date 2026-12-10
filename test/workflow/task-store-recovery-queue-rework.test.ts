/**
 * Domain B (`task-ledger-persist`): restart recovery, queueing and dir claiming.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { RunRecord } from "./_ledger-fixture.ts";
import {
	asError,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	okResult,
	parkCompletedAAndBusyB,
	probeScript,
	reworkPromptReaches,
	runtimeInternals,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/D11-update_task 打回排队：成员在 B 的 worktree 时 A 只落 queued、回执不谎报 active，B 收尾后 A 才在 A 的 worktree 运行并交卷", async () => {
	const fixture = freshGitProject("ledger-requeue-update");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-requeue-update",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-requeue-update-a";
	const bId = "t-20261207140001-requeue-update-b";
	let bGate;
	let wtA: WorktreeRecord | undefined;
	const dirChecks: Array<{ state: string | undefined; dirReady: boolean }> = [];
	const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
	// Stuck exactly at the dir-switch step: the old code wrote the ledger to active first, whereas the fixed version must still be queued.
	rt.pool.setMemberDir = async (...args) => {
		if (wtA && args[1] === wtA.path) {
			const row = expectDefined(
				readTaskLedger(fixture.paths).get(aId),
				"前置：row 必须存在",
			);
			dirChecks.push({
				state: row?.state,
				dirReady: rt.pending.get(aId)?.dirReady === true,
			});
		}
		await realSetMemberDir(...args);
	};
	try {
		const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
		bGate = parked.bGate;
		wtA = parked.wtA;
		// Real entry 1: a contract amendment on a task awaiting review goes through rework, and it can only queue while the member is busy.
		const updated = await rt.updateTask("boss", aId, {
			goal: "任务 A：修订后的目标",
		});
		expect(
			updated.ok,
			`update_task 必须成功：${JSON.stringify(updated)}`,
		).toBeTruthy();
		expect(
			okResult(updated, "update_task 必须成功").state,
			`回执必须按账本真实状态写 queued：${JSON.stringify(updated)}`,
		).toBe("queued");
		expect(
			updated.message.includes("queued") && !updated.message.includes("active"),
			`update_task 不得在成员还在 B 的 worktree 时谎报 active：${updated.message}`,
		).toBeTruthy();
		const rowA = readTaskLedger(fixture.paths).get(aId);
		expect(
			rowA?.state === "queued" && rowA?.reportedDone === false,
			`账本必须落 queued 并清 reportedDone：${JSON.stringify(rowA)}`,
		).toBeTruthy();
		expect(
			rowA?.run?.reworkWorktree?.path,
			`排队行必须仍挂原 A 的 worktree：${JSON.stringify(rowA?.run?.reworkWorktree)}`,
		).toBe(expectDefined(parked.wtA, "前置：parked 必须存在").path);
		expect(
			rowA?.run?.reworkPrompt?.includes("contract of task"),
			`返工正文必须随排队行落盘（重启恢复的凭据）：${JSON.stringify(rowA?.run?.reworkPrompt)}`,
		).toBe(true);
		expect(
			rt.pending.get(aId)?.started,
			"排队中的 A 不得提前标记 started",
		).toBe(undefined);
		expect(
			parked.runs.length,
			`A 排队期间不得起第三个回合：${JSON.stringify(parked.runs.map((r) => r.index))}`,
		).toBe(2);
		const snapshot = expectDefined(
			rt.memberContextOf("w1", true),
			"前置：snapshot 必须存在",
		);
		expect(
			snapshot?.state.includes("queued=1") &&
				snapshot.state.includes("[TASKS active=1 queued=1]") &&
				snapshot.state.includes(`${aId} [queued]`),
			`成员快照必须明确把 A 标成 queued（B 仍 active）：\n${snapshot?.state}`,
		).toBeTruthy();
		expect(
			snapshot.state.includes("修订后的目标"),
			"成员快照必须带最新契约正文",
		).toBeTruthy();
		// Change the contract once more while queued: the receipt must still say queued.
		const refined = await rt.updateTask("boss", aId, {
			context: "补一条排队期的上下文",
		});
		expect(
			refined.ok && refined.state === "queued",
			`排队期二次修订仍须如实标 queued：${JSON.stringify(refined)}`,
		).toBeTruthy();
		expect(
			!refined.message.includes("active"),
			`排队期二次修订不得谎报 active：${refined.message}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths).get(aId)?.state,
			"二次修订不得把排队中的 A 提前写成 active",
		).toBe("queued");
		expect(
			readTaskLedger(fixture.paths)
				.get(aId)
				?.text.includes("补一条排队期的上下文"),
			"排队期的契约修订必须落到账本正文（重启恢复不丢）：" +
				JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.text),
		).toBe(true);
		// A only gets its turn after B wraps up: the directory must be A's worktree, and the ledger was already active at the run start.
		bGate.resolve();
		await parked.aEntered.promise;
		expect(
			dirChecks.length,
			`A 起跑必须真的走到 setMemberDir：${JSON.stringify(dirChecks)}`,
		).toBeGreaterThanOrEqual(1);
		expect(
			dirChecks.every(
				(item) => item.state === "queued" && item.dirReady === false,
			),
			`切目录完成前账本必须仍是 queued、dirReady 为 false：${JSON.stringify(dirChecks)}`,
		).toBeTruthy();
		const aRun = expectDefined(parked.runs[2], "前置：aRun 必须存在");
		expect(
			aRun &&
				aRun.index === 3 &&
				aRun.dir === expectDefined(parked.wtA, "前置：parked 必须存在").path,
			`A 必须在轮到自己后切回原 worktree 运行：${JSON.stringify(aRun)}`,
		).toBeTruthy();
		expect(
			aRun.state,
			`轮到 A 运行时账本才可为 active：${JSON.stringify(aRun.state)}`,
		).toBe("active");
		// The start prompt points at the latest contract only ([TASKS] / get_task) and no longer re-pastes the stale rework body saved at enqueue time.
		expect(
			aRun.prompt.includes("[TASKS]") &&
				aRun.prompt.includes(aId) &&
				aRun.prompt.includes("get_task"),
			`排队返工起跑提示必须指向最新契约与 get_task：${aRun.prompt}`,
		).toBeTruthy();
		expect(
			!aRun.prompt.includes("契约已更新"),
			`排队返工起跑提示不得再粘贴旧 reworkPrompt 全文：${aRun.prompt}`,
		).toBeTruthy();
		expect(
			parked.runs.length,
			`同一任务正文不得误投成额外回合：${JSON.stringify(parked.runs.map((r) => r.index))}`,
		).toBe(3);
		await rt.settlePending(5000);
		const finalA = readTaskLedger(fixture.paths).get(aId);
		expect(
			finalA?.state === "pending_review" &&
				finalA?.lastReportText?.includes("A 返工完成") === true,
			`A 在正确目录跑完必须正常交卷：${JSON.stringify(finalA)}`,
		).toBeTruthy();
	} finally {
		bGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D12-rework_task 排队 + 重启恢复：有 sessionId 的 queued 行在重启后回到原 A 的 worktree 执行，且不误恢复已交卷的 B", async () => {
	const fixture = freshGitProject("ledger-requeue-restart");
	buildTeam(fixture);
	const sessionId = "sess-requeue-restart";
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId,
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-requeue-restart-a";
	const bId = "t-20261207140001-requeue-restart-b";
	let bGate;
	let wtA: WorktreeRecord | undefined;
	try {
		const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
		bGate = parked.bGate;
		wtA = parked.wtA;
		const talk = await rt.reworkTask("boss", aId, "打回：补 A 的重启回归");
		expect(
			talk.ok,
			`rework_task 必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			okResult(talk, "rework_task 必须成功").state,
			`rework_task 回执必须是 queued：${JSON.stringify(talk)}`,
		).toBe("queued");
		expect(
			talk.message.includes("queued") && !talk.message.includes("active"),
			`rework_task 不得谎报 active：${talk.message}`,
		).toBeTruthy();
		const rowA = readTaskLedger(fixture.paths).get(aId);
		expect(
			rowA?.state === "queued" &&
				rowA?.run?.reworkPrompt?.includes("重启回归") === true,
			`排队行必须落 queued 与返工正文：${JSON.stringify(rowA)}`,
		).toBeTruthy();
		expect(parked.runs.length, "排队期间不得起 A 的回合").toBe(2);
		// Simulate a crash: interrupted while A is still at the queue tail; B wraps up normally and the process stops; the ledger keeps the queued row as recovery evidence.
		rt.pending.get(aId)?.cancellation.abort();
		bGate.resolve();
		await rt.settlePending(5000);
	} finally {
		bGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
	const rt2 = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId,
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt2);
	const resumedRuns: RunRecord[] = [];
	const dirChecks: Array<{ state: string | undefined; dirReady: boolean }> = [];
	const realSetMemberDir = rt2.pool.setMemberDir.bind(rt2.pool);
	// The recovery entry must also stay queued until it really switches directory; the old code wrote active early inside queueTask.
	rt2.pool.setMemberDir = async (...args) => {
		if (args[1] === wtA.path) {
			const row = readTaskLedger(fixture.paths).get(aId);
			dirChecks.push({
				state: row?.state,
				dirReady: rt2.pending.get(aId)?.dirReady === true,
			});
		}
		await realSetMemberDir(...args);
	};
	rt2.pool.runTask = async (name, prompt) => {
		resumedRuns.push({
			name,
			prompt,
			dir: rt2.pool.memberDir(name),
			state: readTaskLedger(fixture.paths).get(aId)?.state,
		});
		return doneOutcome("重启后完成");
	};
	try {
		const resumed = rt2.tasks.resumeTasks();
		expect(
			resumed,
			`有 sessionId 的 queued 行必须恢复且不拖上已交卷的 B：resumed=${resumed}`,
		).toBe(1);
		await rt2.settlePending(5000);
		expect(
			resumedRuns.length,
			`恢复后只应跑 A 一轮：${resumedRuns.length}`,
		).toBe(1);
		expect(
			dirChecks.length,
			`恢复的 A 必须真的走到 setMemberDir：${JSON.stringify(dirChecks)}`,
		).toBeGreaterThanOrEqual(1);
		expect(
			dirChecks.every(
				(item) => item.state === "queued" && item.dirReady === false,
			),
			`恢复切目录完成前账本必须仍是 queued、dirReady 为 false：${JSON.stringify(dirChecks)}`,
		).toBeTruthy();
		const run = expectDefined(resumedRuns[0], "前置：run 必须存在");
		expect(
			expectDefined(run, "前置：run 必须存在").dir,
			`恢复的 A 必须回到原 worktree：${expectDefined(run, "前置：run 必须存在").dir} vs ${wtA.path}`,
		).toBe(wtA.path);
		expect(
			expectDefined(run, "前置：run 必须存在").state,
			`恢复运行起点账本才可为 active：${expectDefined(run, "前置：run 必须存在").state}`,
		).toBe("active");
		expect(
			expectDefined(run.prompt, "前置：run 必须存在").includes("[TASKS]") &&
				expectDefined(run.prompt, "前置：run 必须存在").includes("get_task"),
			`重启恢复的返工起跑提示必须指向最新契约：${expectDefined(run, "前置：run 必须存在").prompt}`,
		).toBeTruthy();
		expect(
			!expectDefined(run.prompt, "前置：run 必须存在").includes("重启回归"),
			`重启恢复的起跑提示不得重贴旧 reworkPrompt 全文：${run.prompt}`,
		).toBeTruthy();
		const rowA = readTaskLedger(fixture.paths).get(aId);
		expect(
			rowA?.state === "pending_review" &&
				rowA?.lastReportText?.includes("重启后完成") === true,
			`恢复后跑完必须正常交卷：${JSON.stringify(rowA)}`,
		).toBeTruthy();
	} finally {
		await rt2.stopAndWait();
		rt2.stop();
	}
});
it("task-ledger-persist/D13-隔离返工启动切目录失败：切目录前账本仍 queued，失败不写 active 也不投递", async () => {
	const fixture = freshGitProject("ledger-requeue-start-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-requeue-start-fail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-requeue-start-fail-a";
	const bId = "t-20261207140001-requeue-start-fail-b";
	let bGate;
	let failedAt: { state: string | undefined; dirReady: boolean } | undefined;
	try {
		const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
		bGate = parked.bGate;
		const talk = await rt.reworkTask("boss", aId, "打回：启动失败闸门");
		expect(
			talk.ok && talk.state === "queued",
			`前置：A 必须先排队：${JSON.stringify(talk)}`,
		).toBeTruthy();
		const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
		rt.pool.setMemberDir = async (...args) => {
			if (args[1] === expectDefined(parked.wtA, "前置：parked 必须存在").path) {
				const row = readTaskLedger(fixture.paths).get(aId);
				failedAt = {
					state: row?.state,
					dirReady: rt.pending.get(aId)?.dirReady === true,
				};
				throw new Error("D13 故意切目录失败");
			}
			await realSetMemberDir(...args);
		};
		bGate.resolve();
		await rt.settlePending(5000);
		expect(failedAt, "A 起跑必须真的走到 setMemberDir").not.toBe(undefined);
		expect(
			expectDefined(failedAt, "前置：failedAt 必须存在").state === "queued" &&
				expectDefined(failedAt, "前置：failedAt 必须存在").dirReady === false,
			`切目录失败时账本不得已写 active：${JSON.stringify(failedAt)}`,
		).toBeTruthy();
		expect(
			parked.runs.length,
			`切目录失败不得调用 runTask：${JSON.stringify(parked.runs.map((r) => r.index))}`,
		).toBe(2);
	} finally {
		bGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D14-自己的队尾：连发第二次返工只并入本轮排队正文，账本保持 queued 直到切目录，不丢第二段", async () => {
	const fixture = freshGitProject("ledger-own-tail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-own-tail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-own-tail-a";
	const runs: RunRecord[] = [];
	const runDone = Promise.withResolvers();
	let releaseGate;
	rt.pool.runTask = async (name, prompt) => {
		runs.push({
			name,
			prompt,
			dir: rt.pool.memberDir(name),
			state: readTaskLedger(fixture.paths).get(aId)?.state,
		});
		runDone.resolve();
		return doneOutcome("D14 完成");
	};
	try {
		const created = await rt.insert("w1", "任务 A：首轮正文", {
			taskId: aId,
			isolate: true,
		});
		expect(created.taskId, `前置：A 建单成功：${JSON.stringify(created)}`).toBe(
			aId,
		);
		await rt.settlePending(5000);
		runs.length = 0;
		const wtA = expectDefined(rt.worktreeOf(aId), "前置：wtA 必须存在");
		expect(
			wtA && readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
			"前置：A 必须已交卷待验收并保留原 worktree",
		).toBeTruthy();
		// Wedged before the real executeTaskBody: queueTask has attached A to the tail of that member's own queue, but started is still undefined.
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		releaseGate = release;
		const realExecute = tasksInternals(rt.tasks).executeTaskBody.bind(rt.tasks);
		tasksInternals(rt.tasks).executeTaskBody = async (...args) => {
			entered.resolve();
			await release.promise;
			return realExecute(...args);
		};
		const first = await rt.reworkTask("boss", aId, "打回：第一段");
		expect(
			first.ok && first.state === "active",
			`前置：首次返工应 active：${JSON.stringify(first)}`,
		).toBeTruthy();
		await entered.promise;
		expect(
			rt.pending.get(aId)?.started,
			"前置：第一段返工必须还没真正起跑",
		).toBe(undefined);
		expect(
			rt.taskQueues.get("w1"),
			"前置：该成员的队尾必须就是这张 A 自己的任务（自己的队尾）",
		).toBe(rt.taskPromises.get(aId));
		const second = await rt.reworkTask("boss", aId, "打回：第二段");
		expect(
			second.ok,
			`第二次返工必须成功：${JSON.stringify(second)}`,
		).toBeTruthy();
		expect(
			okResult(second, "第二次返工必须成功").state === "queued" &&
				readTaskLedger(fixture.paths).get(aId)?.state === "queued",
			`自己的队尾未起跑时必须保持 queued，不能提前 active：${JSON.stringify(second)}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths)
				.get(aId)
				?.run?.reworkPrompt?.includes("第二段"),
			`第二段必须并入同一 pending 的落盘正文：${JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.run?.reworkPrompt)}`,
		).toBe(true);
		expect(runs.length, `排队期不得起任何回合：${runs.length}`).toBe(0);
		release.resolve();
		await runDone.promise;
		await rt.settlePending(5000);
		expect(
			runs.length,
			`自己的队尾只能触发一轮而不是额外一轮：${runs.length}`,
		).toBe(1);
		expect(
			expectDefined(runs[0], "前置：runs[0] 必须存在").dir,
			`必须切回 A 的原 worktree：${expectDefined(runs[0], "前置：runs[0] 必须存在").dir} vs ${wtA.path}`,
		).toBe(wtA.path);
		expect(
			expectDefined(runs[0], "前置：runs[0] 必须存在").state,
			`真正 runTask 前账本才可为 active：${expectDefined(runs[0], "前置：runs[0] 必须存在").state}`,
		).toBe("active");
		expect(
			expectDefined(runs[0], "前置：runs[0] 必须存在").prompt.includes(
				"第一段",
			) &&
				!expectDefined(runs[0], "前置：runs[0] 必须存在").prompt.includes(
					"第二段",
				) &&
				reworkPromptReaches(
					expectDefined(runs[0], "前置：runs[0] 必须存在").prompt,
					readTaskLedger(fixture.paths).get(aId),
					"第二段",
				),
			`早期段随提示词、最新段由账本承载且指向 get_task：${expectDefined(runs[0], "前置：runs[0] 必须存在").prompt}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths).get(aId)?.state,
			"D14 跑完必须正常交卷",
		).toBe("pending_review");
	} finally {
		releaseGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/update-task-cross-process：锁外合并不得覆盖另一进程已写入的契约字段", async () => {
	// Real child process + real SQLite lock: the child takes the state.sqlite exclusive lock and blocks; the parent reads the snapshot outside the lock, merges,
	// then grabs the lock; if the merge came from a stale snapshot and writes blindly inside the lock, the child's already-written context/files get wiped.
	const untilFile = async (path: string, timeoutMs = 3000) => {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (existsSync(path)) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return false;
	};

	const failures = [];
	for (const mode of ["goal", "title"]) {
		const fixture = freshProject(`update-cross-${mode}`);
		buildTeam(fixture);

		const rt = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: `sess-update-cross-${mode}`,
				deliverToBoss: () => {},
			}),
		);
		rt.pool.insert = async () => "";
		const task = await rt.createTask(
			"w1",
			`初始目标 ${mode}\n- context: 父进程待更新`,
			"m_fix",
		);
		expect(typeof task.taskId, `应建立成员工单：${JSON.stringify(task)}`).toBe(
			"string",
		);
		const readyFile = join(fixture.dir, `ready-${mode}`);
		const doneFile = join(fixture.dir, `done-${mode}`);
		const probe = spawnProbe(
			probeScript("update-task-cross-process.probe.ts"),
			{
				args: [fixture.dir, task.taskId, mode, readyFile, doneFile],
				cwd: fixture.dir,
			},
		);
		const child = probe.child;
		let failure;
		try {
			expect(
				await untilFile(readyFile),
				`子进程未拿到真 SQLite 锁（ready 文件缺失）：${mode}`,
			).toBeTruthy();
			const res = await rt.updateTask(
				"boss",
				task.taskId,
				mode === "goal"
					? { goal: "父进程的新目标" }
					: { title: "父进程的新标题" },
			);
			expect(
				res.ok,
				`父进程 update_task 应成功：${JSON.stringify(res)}`,
			).toBeTruthy();
			expect(
				await untilFile(doneFile),
				`子进程写入未完成（done 文件缺失）：${mode}`,
			).toBeTruthy();
			const row = expectDefined(
				readTaskLedger(fixture.paths).get(task.taskId),
				"前置：row 必须存在",
			);
			expect(row, `账本行应存在：${mode}`).not.toBe(undefined);
			if (mode === "goal") {
				expect(
					expectDefined(row.text, "前置：row 必须存在").includes(
						"父进程的新目标",
					) &&
						expectDefined(row.text, "前置：row 必须存在").includes(
							"子进程补充的上下文",
						),
					`goal-only 更新必须保留子进程先写入的 context：${expectDefined(row, "前置：row 必须存在").text}`,
				).toBeTruthy();
			} else {
				expect(
					expectDefined(row, "前置：row 必须存在").title,
					`title 应已更新：${expectDefined(row, "前置：row 必须存在").title}`,
				).toBe("父进程的新标题");
				expect(
					expectDefined(row, "前置：row 必须存在").brief?.files?.includes(
						"src/child-file.ts",
					),
					`title-only 更新必须保留子进程先写入的 files：${JSON.stringify(expectDefined(row, "前置：row 必须存在").brief)}`,
				).toBeTruthy();
				expect(
					expectDefined(row, "前置：row 必须存在").run?.files?.includes(
						"src/child-file.ts",
					),
					`patch.files 未传时不得改写 run.files：${JSON.stringify(row.run?.files)}`,
				).toBeTruthy();
			}
		} catch (error) {
			failure = error;
		} finally {
			// The child may have exited long ago: check exitCode/signalCode first, or the exit listener attached afterwards waits forever (case timeout).
			if (child.exitCode === null && child.signalCode === null) {
				await new Promise((resolve) => {
					child.once("exit", resolve);
					child.kill("SIGKILL");
				});
			}
			await probe.done.catch(() => undefined);
			await rt.stopAndWait();
			rt.stop();
		}
		if (failure) failures.push(`${mode}: ${asError(failure).message}`);
	}
	// Run both modes and then aggregate failures, so an old-code regression shows at once whether goal-only and title-only each dropped the other's write.
	expect(failures.length, failures.join("\n")).toBe(0);
});
