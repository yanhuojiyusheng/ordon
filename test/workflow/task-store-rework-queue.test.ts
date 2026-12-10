/**
 * Domain B (`task-ledger-persist`): rework enqueueing, queue-tail merging and isolated dir switching.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type {
	InterceptRecord,
	LedgerRow,
	ObservedAnnouncement,
	VizEvent,
} from "./_ledger-fixture.ts";
import {
	appendLedger,
	assertTalkDelivered,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	holdLockElsewhere,
	ledgerBytes,
	ledgerIds,
	NO_RETRY,
	noopRow,
	observeDelivery,
	runOf,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/I5-成功路径回归：登记落盘时 header 仍是「提交验收」、正文无未登记说明、settlesTask=true", async () => {
	const fixture = freshProject("ledger-report-settled");
	buildTeam(fixture);
	const taskId = "t-20261203141000-report-settled";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "正常交卷",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: {
				sender: "w1",
				generation: 1,
				sessionId: "sess-report-settled",
				acceptedAt: Date.now(),
			},
		},
	]);
	const warnings: string[] = [];
	const announced: ObservedAnnouncement[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-settled",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	rt.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
	};
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	try {
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I5 正常交卷正文",
		});
		expect(
			announced.length,
			`boss 侧必须恰好收到一条消息：${JSON.stringify(announced)}`,
		).toBe(1);
		const { text, opts } = expectDefined(
			announced[0],
			"前置：boss 必须收到一条消息",
		);
		expect(
			text.includes("submitted for acceptance to boss"),
			`成功路径 header 必须仍是「提交验收」：${text}`,
		).toBeTruthy();
		expect(
			text.includes("finish_task({ taskId:") && text.includes(taskId),
			`成功路径必须有 doneHint：${text}`,
		).toBeTruthy();
		expect(
			!text.includes("not settled") && !text.includes("正文仅为交付内容"),
			`成功路径一个字都不许加：${text}`,
		).toBeTruthy();
		expect(
			opts?.settlesTask,
			`成功路径 must settlesTask=true：${JSON.stringify(opts)}`,
		).toBe(true);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"登记必须真落盘",
		).toBe("pending_review");
		expect(
			!warnings.some((w) => w.includes("未登记") || w.includes("not settled")),
			`成功路径不得告警：${JSON.stringify(warnings)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/F1-自检：TaskStore 直连的锁忙降级不重放回调（回调只可能在成功那次执行一次）", async () => {
	const fixture = freshProject("ledger-store-once");
	const paths = stewardPaths(fixture.dir);
	// Write one real order first so the store's initial in-memory state is not empty.
	seedLedger(paths, [
		{
			taskId: "t-seed",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "种子",
			state: "active",
			reportPath: reportFile(paths, "t-seed"),
			createdAt: 1,
		},
	]);
	let calls = 0;
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		retry: NO_RETRY,
		onUnpersisted: (message) => warnings.push(message),
	});
	store.load();
	const lock = await holdLockElsewhere(paths);
	expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
	try {
		store.mutate((tasks, markDirty) => {
			calls += 1;
			tasks.delete("t-seed");
			markDirty();
			return "done";
		});
		expect(calls, `锁忙时回调必须一次都不执行：${calls}`).toBe(0);
		expect(store.records.has("t-seed"), "锁忙降级时内存不得前进").toBeTruthy();
		expect(
			readTaskLedger(paths).has("t-seed"),
			"锁忙降级时盘不得前进",
		).toBeTruthy();
		expect(
			warnings.some((text) => text.includes("nothing was persisted this time")),
			`必须告警未落盘：${JSON.stringify(warnings)}`,
		).toBeTruthy();
	} finally {
		await lock.release();
	}
	// After releasing the lock the next mutate runs once and persists; memory and disk converge.
	store.mutate((tasks, markDirty) => {
		calls += 1;
		tasks.delete("t-seed");
		markDirty();
	});
	expect(calls, `锁释放后回调必须恰好执行一次：${calls}`).toBe(1);
	expect(
		!readTaskLedger(paths).has("t-seed"),
		"锁释放后删除必须落盘",
	).toBeTruthy();
	expect(!store.records.has("t-seed"), "内存必须与盘一致").toBeTruthy();
	// Reload immediately: it still reads the disk state (no ghost task, and no erasure that cannot be rolled back).
	store.reload(true);
	expect(
		!store.records.has("t-seed") && readTaskLedger(paths).size === 0,
		"reload 后内存与磁盘一致",
	).toBeTruthy();
});
// ---------------------------------------------------------------- D4/D5. rework under a real write failure (isolated / non-isolated)

it("task-ledger-persist/D4-隔离返工真写失败：talk 显式失败、不切 worktree 也不起回合，恢复后同 taskId 重试才落盘并投递", async () => {
	const fixture = freshGitProject("ledger-rework-writefail-wt");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-writefail-wt",
			deliverToBoss: () => {},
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
	try {
		const created = await rt.createTask(
			"w1",
			"隔离返工写失败",
			undefined,
			undefined,
			{
				isolate: true,
			},
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：先进入 pending_review",
		).toBe("pending_review");
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(
			wtRec !== undefined && existsSync(wtRec.path),
			`前置：隔离任务必须带真 worktree（否则走不到切回 worktree 的返工路径）：${JSON.stringify(wtRec)}`,
		).toBeTruthy();
		const runsBefore = runs;
		const before = ledgerBytes(fixture.paths);
		const cleanup = breakLedgerWrite(fixture.paths);
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`打回：${taskId} 请继续改`,
			);
			expect(
				!talk.ok,
				`写盘失败时返工必须显式失败：${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				talk.message.includes(taskId) && talk.message.includes("ledger was not persisted"),
				`失败文案必须带 taskId 与「账本未落盘」：${talk.message}`,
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
				"未落盘时不得挂内存 pending（否则就是没落盘的返工在排队）",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				"写盘失败时账本字节必须一字不动",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"盘上状态不得被推进",
			).toBe("pending_review");
		} finally {
			cleanup();
		}
		// Only a retry of the same taskId after recovery may rework.
		const again = await rt.reworkTask(
			"boss",
			taskId,
			`打回：${taskId} 请继续改（已恢复）`,
		);
		expect(
			again.ok,
			`恢复后返工必须成功：${JSON.stringify(again)}`,
		).toBeTruthy();
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`返工必须落成 active：${JSON.stringify(ledged)}`,
		).toBe("active");
		expect(
			ledged?.run?.reworkWorktree?.path,
			`返工 run 快照必须带上原 worktree：${JSON.stringify(ledged?.run)}`,
		).toBe(wtRec.path);
		expect(
			typeof ledged?.run?.priorReportKey,
			`返工 run 快照必须带 priorReportKey：${JSON.stringify(ledged?.run)}`,
		).toBe("string");
		expect(
			ledged?.run?.reworkPrompt?.includes("已恢复"),
			`返工正文必须随 run 快照一起落盘：${JSON.stringify(ledged?.run?.reworkPrompt)}`,
		).toBe(true);
		assertTalkDelivered(observations, "恢复后的隔离返工");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D5-非隔离返工真写失败：talk 显式失败、不入队不投递，恢复后同 taskId 重试才落盘并投递", async () => {
	const fixture = freshProject("ledger-rework-writefail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-writefail",
			deliverToBoss: () => {},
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
	try {
		const created = await rt.createTask("w1", "非隔离返工写失败");
		const taskId = created.taskId;
		await rt.settlePending(5000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：先进入 pending_review",
		).toBe("pending_review");
		const runsBefore = runs;
		const before = ledgerBytes(fixture.paths);
		const cleanup = breakLedgerWrite(fixture.paths);
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`打回：${taskId} 请补测试`,
			);
			expect(
				!talk.ok,
				`写盘失败时返工必须显式失败：${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				talk.message.includes(taskId) && talk.message.includes("ledger was not persisted"),
				`失败文案必须带 taskId 与「账本未落盘」：${talk.message}`,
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
				sameBytes(ledgerBytes(fixture.paths), before),
				"写盘失败时账本字节必须一字不动",
			).toBeTruthy();
		} finally {
			cleanup();
		}
		const again = await rt.reworkTask(
			"boss",
			taskId,
			`打回：${taskId} 请补测试（已恢复）`,
		);
		expect(
			again.ok,
			`恢复后返工必须成功：${JSON.stringify(again)}`,
		).toBeTruthy();
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`返工必须落成 active：${JSON.stringify(ledged)}`,
		).toBe("active");
		expect(
			typeof ledged?.run?.priorReportKey,
			`返工 run 快照必须带 priorReportKey：${JSON.stringify(ledged?.run)}`,
		).toBe("string");
		expect(
			ledged?.run?.reworkPrompt?.includes("已恢复"),
			`返工正文必须随 run 快照一起落盘：${JSON.stringify(ledged?.run?.reworkPrompt)}`,
		).toBe(true);
		assertTalkDelivered(observations, "恢复后的非隔离返工");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- A3. race between activation and enqueue

it("task-ledger-persist/A3-竞态：insert 等待期间该行被他台结单 → talk 显式失败、绝不重建行、已投出的那条不再说「未发出」", async () => {
	const fixture = freshProject("ledger-queue-race");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queue-race",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	// The enqueue of isolated rework is already synced to the in-lock commit instant (before the first `await`), so that window only leaves the "insert to drive it" path:
	// a non-write member's queued rework inserts a row first and another foreground settles during the insert — the re-check must fail explicitly and must not rebuild the row.
	const headGate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		await headGate.promise;
		return doneOutcome("完成");
	};
	const insertEntered = Promise.withResolvers();
	const insertRelease = Promise.withResolvers();
	rt.pool.insert = async (name, text) => {
		observations.inserts.push({ name, text });
		insertEntered.resolve();
		await insertRelease.promise;
		return "";
	};
	const taskId = "t-20261203130000-race-row-gone";
	try {
		await rt.insert("m_fix", "先跑的单", {
			taskId: "t-20261203130000-race-row-gone-head",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"前置：成员手里必须有一条在途队列",
		).toBeTruthy();
		observations.inserts.length = 0;
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "竞态返工",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 3,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改`);
		await insertEntered.promise;
		// Another foreground settles: swap the whole ledger empty (that is what deleting this row from another foreground looks like).
		writeTaskLedger(fixture.paths, new Map());
		insertRelease.resolve();
		const result = await talk;
		expect(
			!result.ok,
			`行在他台消失时必须显式失败，不许谎报成功：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`失败文案必须带 taskId：${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("body was delivered") && !result.message.includes("was not sent"),
			`这条正文确实投出去了，文案不能说「未发出」：${result.message}`,
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"绝不拿旧快照把已被他台结单的工单重建回账本",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(taskId),
			"内存也不得留下这条幽灵行",
		).toBeTruthy();
		expect(!rt.pending.has(taskId), "落空的登记必须撤掉 pending").toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"落空的登记不得进 concurrentTasks",
		).toBeTruthy();
	} finally {
		headGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I6b-锁内改派：reload 看到的旧派活人不作数，只投递锁内新派活人并把屏障结算给他", async () => {
	const fixture = freshProject("ledger-assigner-swap");
	buildTeam(fixture);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m_rev", codename: "林清", role: "manager", department: "审查部" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203160000-assigner-swap";
	// At reload time the disk holds the old dispatcher m_fix (= upOf(w1)); the difference can only come from that in-lock rewrite.
	seedLedger(fixture.paths, [
		noopRow(fixture.paths, {
			taskId,
			target: "w1",
			assigner: "m_fix",
			department: "修复部",
		}),
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-assigner-swap",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const intercepted: InterceptRecord[] = [];
	const realIntercept = rt.waitBarriers.intercept.bind(rt.waitBarriers);
	rt.waitBarriers.intercept = (owner, opts) => {
		intercepted.push({ owner, opts });
		return realIntercept(owner, opts);
	};
	const realReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
	let reloads = 0;
	rt.tasks.reloadAssignedTasks = (force) => {
		realReload(force);
		if (reloads++ === 0) {
			// Another foreground reassigns this order to the review department inside the lock: the reload afterwards therefore shows the new dispatcher.
			seedLedger(fixture.paths, [
				noopRow(fixture.paths, {
					taskId,
					target: "w1",
					assigner: "m_rev",
					department: "审查部",
				}),
			]);
		}
	};
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	try {
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "改派后的交卷正文",
		});
		expect(
			reloads,
			`必须走过真实 reload：reloads=${reloads}`,
		).toBeGreaterThanOrEqual(1);
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.assigner === "m_rev" && ledged?.state === "pending_review",
			`盘上必须是锁内读到的那行（m_rev 待验收）：${JSON.stringify(ledged)}`,
		).toBeTruthy();
		expect(
			observations.announced.length,
			`派活人不是 boss，不得直投 boss：${JSON.stringify(observations.announced.map((a) => a.text))}`,
		).toBe(0);
		const doneInserts = observations.inserts.filter((i) =>
			i.text.includes("[report/done"),
		);
		expect(
			doneInserts.length,
			`done 回执必须恰好一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			expectDefined(doneInserts[0], "前置：doneInserts[0] 必须存在").name,
			`必须投给锁内的新派活人 m_rev，而不是 reload 时的旧派活人：${expectDefined(doneInserts[0], "前置：doneInserts[0] 必须存在").name}`,
		).toBe("m_rev");
		expect(
			!observations.inserts.some((i) => i.name === "m_fix"),
			`旧派活人一条都不能收到：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		const doneIntercepts = intercepted.filter((i) => i.opts?.taskId === taskId);
		expect(
			doneIntercepts.length === 1 &&
				expectDefined(doneIntercepts[0], "前置：doneIntercepts[0] 必须存在")
					.owner === "m_rev",
			`屏障必须记在新派活人身上：${JSON.stringify(doneIntercepts.map((i) => i.owner))}`,
		).toBeTruthy();
		expect(
			expectDefined(doneIntercepts[0], "前置：doneIntercepts[0] 必须存在").opts
				.settlesTask,
			`登记成功就该结算（settlesTask 必须为 true）：${JSON.stringify(expectDefined(doneIntercepts[0], "前置：doneIntercepts[0] 必须存在").opts)}`,
		).toBe(true);
		expect(
			expectDefined(
				doneInserts[0],
				"前置：doneInserts[0] 必须存在",
			).text.includes("submitted for acceptance"),
			`登记成功时 header 仍要宣称「提交验收」：${expectDefined(doneInserts[0], "前置：doneInserts[0] 必须存在").text}`,
		).toBeTruthy();
		expect(
			expectDefined(
				doneInserts[0],
				"前置：doneInserts[0] 必须存在",
			).text.includes("finish_task({ taskId:"),
			`登记成功必须带 doneHint：${expectDefined(doneInserts[0], "前置：doneInserts[0] 必须存在").text}`,
		).toBeTruthy();
	} finally {
		rt.stop();
	}
});
it("task-ledger-persist/D6-纯对话：无返工可激活时照旧 ok:true 并投递（旧行为不回退）", async () => {
	const fixture = freshProject("ledger-plain-talk");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-plain-talk",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	try {
		const talk = await rt.sendTalk("boss", "w1", "先别急着改，聊聊思路");
		expect(talk.ok, `纯对话必须照旧成功：${JSON.stringify(talk)}`).toBeTruthy();
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"前置：observations.inserts[0] 必须存在",
				).name === "w1",
			`纯对话必须照常投递一条给成员：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).text.includes("先别急着改"),
			`投递正文必须是这句对话：${expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text}`,
		).toBeTruthy();
		expect(ledgerIds(fixture.paths).length, "纯对话不得凭空写账本").toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/A4-返工失败时不动成员上下文也不 emitViz：只把 ok:false 回给派活人", async () => {
	const fixture = freshProject("ledger-rework-fail-quiet");
	buildTeam(fixture);
	const viz: VizEvent[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-fail-quiet",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let syncCalls = 0;
	const realSync = rt.syncMemberContext.bind(rt);
	rt.syncMemberContext = async (name, force) => {
		syncCalls += 1;
		return realSync(name, force);
	};
	const taskId = "t-20261203170000-rework-fail-quiet";
	try {
		await rt.insert("w1", "返工静默失败", { taskId });
		await rt.settlePending(3000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"前置：先进入 pending_review",
		).toBe("pending_review");
		syncCalls = 0;
		viz.length = 0;
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`打回：${taskId} 补测试`,
			);
			expect(
				!talk.ok,
				`锁忙返工必须显式失败：${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				syncCalls,
				`未生效的返工不得重锚成员上下文（syncCalls=${syncCalls}）`,
			).toBe(0);
			expect(
				!viz.some(
					(event) => event.kind === "message" && event.messageKind === "talk",
				),
				`未生效的返工不得 emitViz 出一条对话消息：${JSON.stringify(viz.map((e) => (e.kind === "message" ? e.messageKind : e.kind)))}`,
			).toBeTruthy();
			expect(observations.inserts.length, "未生效的返工不得投递").toBe(0);
		} finally {
			await lock.release();
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D7-原轮仍在跑时打回：只改 state/reportedDone，generation 与 run 快照逐字段不变，消息进当前回合", async () => {
	const fixture = freshProject("ledger-rework-inflight");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-inflight",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers<TaskOutcome>();
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		started.resolve();
		return holdTurn.promise;
	};
	try {
		const created = await rt.createTask("w1", "回合未结束先交卷");
		const taskId = created.taskId;
		await started.promise;
		expect(
			rt.pending.has(taskId),
			"前置：原回合必须还在本进程 pending 里",
		).toBeTruthy();
		// The member calls report(done) while the round has not ended: the ledger goes to pending_review, pending still exists and is already started.
		const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "先交卷，但还没收尾",
		});
		const before = readTaskLedger(fixture.paths).get(taskId);
		expect(
			before?.state,
			`前置：账本应进待验收：${JSON.stringify(before)}`,
		).toBe("pending_review");
		expect(
			rt.pending.get(taskId)?.started,
			"前置：原轮的 pending 必须已 started",
		).not.toBe(undefined);
		observations.inserts.length = 0;
		const runsBefore = runs;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`打回：${taskId} 先把收尾做完`,
		);
		expect(
			talk.ok,
			`原轮仍在跑时的打回必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`打回后账本必须回到 active：${JSON.stringify(after)}`,
		).toBe("active");
		expect(after?.reportedDone, "打回后 reportedDone 必须清掉").toBe(false);
		expect(
			after?.generation,
			`原轮还在跑，generation 不许被换成新 pending 的：${before?.generation} → ${after?.generation}`,
		).toBe(before?.generation);
		expect(
			JSON.stringify(after?.run),
			`原轮还在跑，run 快照必须逐字段不变（尤其不能凭空多出 priorReportKey）：${JSON.stringify(before?.run)} → ${JSON.stringify(after?.run)}`,
		).toBe(JSON.stringify(before?.run));
		expect(
			after?.run?.priorReportKey,
			`不得凭空造出 priorReportKey：${JSON.stringify(after?.run)}`,
		).toBe(undefined);
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"前置：observations.inserts[0] 必须存在",
				).name === "w1",
			`消息必须进当前回合（insert 恰 1 条）：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).text.includes("先把收尾做完"),
			`投递正文必须是这次打回：${expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").text}`,
		).toBeTruthy();
		expect(
			runs,
			`不得为原轮还在跑的工单另起回合：runs ${runsBefore} → ${runs}`,
		).toBe(runsBefore);
		holdTurn.resolve(doneOutcome("收尾完成"));
		await rt.settlePending(5000);
	} finally {
		holdTurn.resolve(doneOutcome("收尾完成"));
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D8-真 active 的隔离工单追加指令：仍进该任务 worktree，账本 state/generation/run 一律不动", async () => {
	const fixture = freshGitProject("ledger-isolate-active-talk");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolate-active-talk",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const observedDirs: Array<{ runs: number; memberDir: string | undefined }> =
		[];
	const firstRun = Promise.withResolvers();
	const secondRun = Promise.withResolvers();
	const holdSecond = Promise.withResolvers<TaskOutcome>();
	let runs = 0;
	rt.pool.runTask = async (name) => {
		runs += 1;
		observedDirs.push({ runs, memberDir: rt.pool.memberDir(name) });
		if (runs === 1) {
			firstRun.resolve();
			return doneOutcome("首轮完成");
		}
		secondRun.resolve();
		return holdSecond.promise;
	};
	try {
		const created = await rt.createTask(
			"w1",
			"隔离单追加指令",
			undefined,
			undefined,
			{
				isolate: true,
			},
		);
		const taskId = created.taskId;
		await firstRun.promise;
		await rt.settlePending(5000);
		const wtRec = expectDefined(rt.worktreeOf(taskId), "前置：wtRec 必须存在");
		expect(
			wtRec !== undefined && existsSync(wtRec.path),
			`前置：隔离任务必须带真 worktree：${JSON.stringify(wtRec)}`,
		).toBeTruthy();
		expect(rt.pool.memberDir("w1"), "前置：首轮结束后成员应已复位主目录").toBe(
			undefined,
		);
		// Fake "another foreground is still running this real active isolated order": the ledger returns to active (carrying that side's run snapshot) while this process has no pending for it.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(taskId), "前置：row 必须存在");
		expect(row, "前置：账本里应有这条").not.toBe(undefined);
		const foreignRun = {
			sessionId: "sess-other-front",
			sender: "boss",
			generation: 7,
			acceptedAt: 1700000000000,
		};
		row.state = "active";
		row.generation = 7;
		row.run = foreignRun;
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		expect(
			!rt.pending.has(taskId),
			"前置：本进程不能有它的 pending（等价另一前台在跑）",
		).toBeTruthy();
		// Capture one frame right after this talk's own mutate: a new round may legitimately rewrite run when taking over,
		// so "talk may not change run/generation/state" can only be verified on its own mutation.
		const talkSnapshots: LedgerRow[] = [];
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		rt.tasks.mutateAssignedTasks = (fn, opts) => {
			const result = realMutate(fn, opts);
			const snapshot = rt.assignedTasks.get(taskId);
			if (snapshot) talkSnapshots.push(JSON.parse(JSON.stringify(snapshot)));
			return result;
		};
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`追加 ${taskId}：把日志也补上`,
		);
		await secondRun.promise;
		expect(
			talk.ok,
			`真 active 隔离单追加指令必须成功：${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(runs, `必须为该 worktree 起一轮返工：runs=${runs}`).toBe(2);
		expect(
			observedDirs[1]?.memberDir,
			`追加指令必须进该任务的 worktree：期望 ${expectDefined(wtRec, "前置：wtRec 必须存在").path}，实际 ${JSON.stringify(observedDirs)}`,
		).toBe(expectDefined(wtRec, "前置：wtRec 必须存在").path);
		const ownMutation = expectDefined(
			talkSnapshots[0],
			"前置：ownMutation 必须存在",
		);
		expect(
			ownMutation,
			`talk 必须至少落一次账本 mutate：${JSON.stringify(talkSnapshots)}`,
		).not.toBe(undefined);
		// R4: align run to the round about to run before switching back to the worktree (otherwise it leaves "ledger says active but no run").
		expect(
			expectDefined(ownMutation, "前置：ownMutation 必须存在").state,
			`切目录返工后账本必须仍是 active：${JSON.stringify(ownMutation)}`,
		).toBe("active");
		expect(
			expectDefined(ownMutation, "前置：ownMutation 必须存在").run
				?.reworkWorktree?.path,
			`run.reworkWorktree 必须指向该任务 worktree：${JSON.stringify(expectDefined(ownMutation, "前置：ownMutation 必须存在").run)}`,
		).toBe(wtRec.path);
		expect(
			typeof expectDefined(ownMutation, "前置：ownMutation 必须存在").run
				?.reworkPrompt === "string" &&
				expectDefined(
					runOf(ownMutation).reworkPrompt,
					"前置：run.reworkPrompt 必须存在",
				).includes("把日志也补上"),
			`run.reworkPrompt 必须带上这次追加的正文：${JSON.stringify(expectDefined(ownMutation, "前置：ownMutation 必须存在").run?.reworkPrompt)}`,
		).toBeTruthy();
		// E4: R4 non-merge (new pending switching directory) must take `schedule`, with this talk as the run body, never degrading to defer.
		expect(
			expectDefined(ownMutation, "前置：ownMutation 必须存在").run
				?.reworkPrompt,
			`R4 非 merge 的 run 正文必须就是本次 talk：${JSON.stringify(expectDefined(ownMutation, "前置：ownMutation 必须存在").run?.reworkPrompt)}`,
		).toBe(`[rework from boss]\n追加 ${taskId}：把日志也补上`);
		expect(
			expectDefined(ownMutation, "前置：ownMutation 必须存在").run
				?.priorReportKey,
			`run 必须带上 priorReportKey 才能判断这一轮是否结算：${JSON.stringify(ownMutation.run)}`,
		).not.toBe(undefined);
		expect(
			observations.inserts.length,
			`隔离追加指令不该再往主目录投一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(0);
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`账本 state 必须停在 active：${JSON.stringify(after)}`,
		).toBe("active");
		holdSecond.resolve(doneOutcome("追加指令完成"));
		await rt.settlePending(5000);
	} finally {
		holdSecond.resolve(doneOutcome("追加指令完成"));
		await rt.stopAndWait();
		rt.stop();
	}
});
