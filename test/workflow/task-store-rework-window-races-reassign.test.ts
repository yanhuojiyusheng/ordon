/**
 * Domain B (`task-ledger-persist`): window races: dual foregrounds, reactivation and takeover.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim. Shared fixtures live in `_ledger-fixture.ts`,
 * cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	looseQueuedTask,
	observeDirs,
	runtimeInternals,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E25-隔离活 pending（未 started、无 taskPromise、成员已在该目录）：必须锁内 append 后真入队，绝不用主目录 insert 驱动", async () => {
	const fixture = freshGitProject("ledger-isolated-live-no-promise");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-live",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const roundGate = Promise.withResolvers();
	const text = "隔离活 pending 的追加正文";
	try {
		const created = await rt.createTask(
			"w1",
			"隔离活单",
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
		expectDefined(row, "前置：row 必须存在").reportedDone = false;
		row.run = {
			sessionId: "sess-isolated-live",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkWorktree: wtRec,
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		rt.pending.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "隔离活单",
			generation: 1,
			cancellation: new AbortController(),
			reworkWorktree: wtRec,
		});
		rt.pool.memberDir = () => wtRec.path;
		rt.pool.runTask = async () => {
			await roundGate.promise;
			return doneOutcome("完成");
		};
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`再补一句：${taskId} ${text}`,
		);
		expect(
			talk.ok,
			`隔离活 pending 的追加必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		const recorded = readTaskLedger(fixture.paths).get(taskId);
		expect(
			recorded?.run?.reworkPrompt?.includes(text),
			`隔离活 pending 的正文必须落在 run.reworkPrompt 上（重启才不丢）：${JSON.stringify(recorded?.run?.reworkPrompt)}`,
		).toBe(true);
		expect(
			observations.inserts.length,
			`隔离活 pending 不许用主目录 insert 驱动（正文会进错目录）：${JSON.stringify(observations.inserts)}`,
		).toBe(0);
		expect(
			rt.taskPromises.has(taskId),
			"隔离活 pending 的追加必须真入队一次（同步建驱动链）",
		).toBeTruthy();
		// Simulate a restart: the new runtime restores from the ledger only, and the body must still be on run.reworkPrompt.
		const reborn = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-isolated-live-reborn",
				deliverToBoss: () => {},
			}),
		);
		try {
			expect(
				reborn.assignedTasks.get(taskId)?.run?.reworkPrompt?.includes(text),
				`重启后账本里正文必须还在：${JSON.stringify(reborn.assignedTasks.get(taskId)?.run?.reworkPrompt)}`,
			).toBe(true);
		} finally {
			reborn.stop();
		}
	} finally {
		roundGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E24c-起跑前（prepare 副作用前）发现盘上已改派：盘上 run 逐字段不变、零 writer、零 runTask、告警恰一条", async () => {
	const fixture = freshGitProject("ledger-prepare-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-prepare-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	const taskId = "t-20261203180000-prepare-reassign";
	const reworkText = "[talk from boss]\n打回：请继续改";
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "排队后被改派的单",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 5,
				reportedDone: false,
				run: {
					sessionId: "sess-prepare-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 5,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// Another foreground reassigns inside the lock while this process has not started the round yet, replacing run with its own snapshot.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").target = "w2";
		expectDefined(row, "前置：row 必须存在").assigner = "m_fix";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 6,
			started: { at: 7 },
		};
		writeTaskLedger(fixture.paths, ledger);
		const reassigned = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId),
		);
		const writersBefore = rt.worktrees.writers.size;
		const boundBefore = rt.worktrees.isBound("w1");
		warnings.length = 0;
		observations.prompts.length = 0;
		await rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "排队后被改派的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: reworkText,
			}),
			reportFile(fixture.paths, taskId),
		);
		await rt.settlePending(8000);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(finalRow),
			`这一行必须逐字段等于别台写入的那版：${reassigned} vs ${JSON.stringify(finalRow)}`,
		).toBe(reassigned);
		expect(
			rt.worktrees.writers.size,
			`不得占用 writer 位：${rt.worktrees.writers.size}`,
		).toBe(writersBefore);
		expect(rt.worktrees.isBound("w1"), "不得新建 worktree").toBe(boundBefore);
		expect(
			observations.prompts.filter((item) =>
				item.text?.includes("打回：请继续改"),
			).length,
			`旧成员绝不许开跑：${JSON.stringify(observations.prompts.map((item) => item.text?.slice(0, 40)))}`,
		).toBe(0);
		expect(warnings.length, `必须恰一条告警：${JSON.stringify(warnings)}`).toBe(
			1,
		);
		expect(
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
				taskId,
			) &&
				expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
					"reassigned",
				),
			`告警必须带 id 与原因：${warnings[0]}`,
		).toBeTruthy();
	} finally {
		rt.stop();
	}
});
it("task-ledger-persist/E24d-runTask 进入后被改派：旧回合收尾零写入、无报告、无回执、告警恰一条", async () => {
	const fixture = freshGitProject("ledger-round-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-round-reassign",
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
	const taskId = "t-20261203180000-round-reassign";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "跑起来后被改派的单",
				state: "active",
				reportPath,
				createdAt: 13,
				reportedDone: false,
				run: {
					sessionId: "sess-round-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 13,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		rt.pool.runTask = async () => {
			roundEntered.resolve();
			await holdRound.promise;
			return doneOutcome("旧回合的产出正文");
		};
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "跑起来后被改派的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\n打回：跑起来后被改派",
			}),
			reportPath,
		);
		await roundEntered.promise;
		// Delivery already happened (`runTask` is running): another foreground reassigns inside the lock right now and flips the state back to awaiting review.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expectDefined(row, "前置：row 必须存在").target = "w2";
		expectDefined(row, "前置：row 必须存在").assigner = "m_fix";
		expectDefined(row, "前置：row 必须存在").state = "pending_review";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 14,
			started: { at: 15 },
		};
		writeTaskLedger(fixture.paths, ledger);
		const reassigned = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId),
		);
		warnings.length = 0;
		releaseRound();
		await rt.settlePending(8000);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(finalRow),
			`旧回合收尾必须零写入（不许推状态/写 lastReportText/清别人 run）：${reassigned} vs ${JSON.stringify(finalRow)}`,
		).toBe(reassigned);
		expect(!existsSync(reportPath), "旧回合收尾不得写报告").toBeTruthy();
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
it("task-ledger-persist/E29-首轮 runTask 抛错、重试前发现已改派：第二次绝不许再投递旧正文", async () => {
	const fixture = freshGitProject("ledger-retry-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-retry-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const taskId = "t-20261203180000-retry-reassign";
	const reportPath = reportFile(fixture.paths, taskId);
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "首轮抛错后被改派的单",
				state: "active",
				reportPath,
				createdAt: 16,
				reportedDone: false,
				run: {
					sessionId: "sess-retry-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 16,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		let attempts = 0;
		rt.pool.runTask = async () => {
			attempts += 1;
			// First round: throw first, then reassign the ledger from the catch; the authoritative read before the retry must see that result.
			if (attempts === 1) {
				const ledger = readTaskLedger(fixture.paths);
				const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
				expectDefined(row, "前置：row 必须存在").target = "w2";
				row.run = {
					sessionId: "sess-other",
					sender: "boss",
					generation: 1,
					acceptedAt: 17,
					started: { at: 18 },
				};
				writeTaskLedger(fixture.paths, ledger);
				throw new Error("首轮失败");
			}
			return doneOutcome("不该发生的第二轮");
		};
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "首轮抛错后被改派的单",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\n打回：首轮抛错",
			}),
			reportPath,
		);
		await rt.settlePending(8000);
		expect(
			attempts,
			`首轮抛错后重试前已改派，不得再投一次：attempts=${attempts}`,
		).toBe(1);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			finalRow?.target,
			`盘上必须保持别台写入的 w2：${finalRow?.target}`,
		).toBe("w2");
		expect(
			finalRow?.run?.started?.at,
			`别台 run 快照必须逐字段不变：${JSON.stringify(finalRow?.run)}`,
		).toBe(18);
		expect(!existsSync(reportPath), "这一轮不得写报告").toBeTruthy();
		expect(warnings.length, `必须恰一条告警：${JSON.stringify(warnings)}`).toBe(
			1,
		);
		expect(
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
				taskId,
			) &&
				expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
					"reassigned",
				),
			`告警必须带 id 与原因：${warnings[0]}`,
		).toBeTruthy();
		expect(attempts, "前置：首轮必须真的投过一次").toBeGreaterThanOrEqual(1);
	} finally {
		rt.stop();
	}
});
