import { expect, it, } from "vitest";
import type { VizEvent } from "../../src/tui/view/types.js";
import { assertRejects, buildSampleTeam, deferred, rtOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load2 from "../../src/project/paths.ts";
import * as __load3 from "../../src/team/types.ts";
import * as injectModule from "../../src/workflow/inject.ts";

const { MEMBER_TASK_MAX_CHARS } = injectModule;
import * as __load1 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/r1-ghost-zero-side-effects：被拒派活不得在磁盘上新增任何文件、也不得发 assign 事件", async () => {
	const { readTasks } = __load0;
	const { makeTaskId } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-diskdiff-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const { readdirSync: readDir, statSync } = await import("node:fs");
		const tree = (rootDir: string): Record<string, string> => {
			const out: Record<string, string> = {};
			const walk = (current: string) => {
				for (const entry of readDir(current, { withFileTypes: true })) {
					const full = join(current, entry.name);
					if (entry.isDirectory()) walk(full);
					else {
						const body = readFileSync(full, "utf8").replace(/\d{13}/g, "<ts>");
						out[full.slice(rootDir.length)] = `${statSync(full).size}:${body.length}`;
					}
				}
			};
			walk(rootDir);
			return out;
		};

		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskdiff", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			await new Promise((resolve) => setTimeout(resolve, 4000));
			return { status: "done", text: "x" };
		};
		rt.start();
		// 先跑一条长任务，让 w1 进入「有在途工单」的状态，再制造暂停任务。
		await rt.insert("w1", "A 的长跑");
		await new Promise((resolve) => setTimeout(resolve, 100));
		rt.stop();
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({ version: 1, tasks: [{ taskId: makeTaskId(), target: "w1", text: "改 A", generation: 1, sessionId: "sess-r1-ghost-diskdiff-old", createdAt: Date.now() }] }, null, 2)}\n`,
			"utf8",
		);

		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskdiff-b", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rtB.pool.insert = async () => "";
		rtB.pool.say = async () => {};
		rtB.pool.runTask = async () => ({ status: "done", text: "ok" });
		rtB.start();
		// 起点快照放在新会话完全起来之后，只比较「被拒派活这一次」造成的磁盘差异。
		await new Promise((resolve) => setTimeout(resolve, 200));
		const before = tree(paths.root);
		const longBody = `被拒派活（长正文）${"z".repeat(9000)}`;
		const refusedId = "t-20261201000000-diskdiff";
		await assertRejects(() => rtB.insert("w1", longBody, { taskId: refusedId }), /still has a paused task/);
		await new Promise((resolve) => setTimeout(resolve, 800));

		const after = tree(paths.root);
		const added = Object.keys(after).filter((key) => !(key in before));
		const removed = Object.keys(before).filter((key) => !(key in after));
		const changed = Object.keys(after).filter((key) => key in before && before[key] !== after[key]);
		expect(added.length, `被拒派活不得在 steward 目录下新增任何文件：${JSON.stringify(added)}`).toBe(0);
		expect(removed.length, `被拒派活不得删掉既有文件：${JSON.stringify(removed)}`).toBe(0);
		expect(changed.length, `被拒派活不得改动既有文件：${JSON.stringify(changed)}`).toBe(0);
		expect(!existsSync(join(paths.root, "tasks", `${refusedId}.md`)), `被拒派活不得留下正文文件：tasks/${refusedId}.md`).toBeTruthy();
		expect(!rtB.pending.has(refusedId), "被拒派活不得留在 pending").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === refusedId), "被拒派活不得留在 tasks.json").toBeTruthy();
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === refusedId).length, `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === refusedId))}`).toBe(0);
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-ledger-disk-fails：账本真写不进盘（rename 失败）时 insert 必须 reject，不许返回成功形状", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-diskfail-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskfail", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			return { status: "done", text: "完成" };
		};
		rt.start();
		// 真实写盘失败：账本路径变成目录，writeJsonAtomic 的临时文件 rename 必失败（EISDIR/ENOTEMPTY/EEXIST），
		// 而 mutateAssignedTasks 默认会吞掉这种异常并保留内存态 —— 必须靠 strict 才能 reject 到调用方。
		const ledgerBackup = existsSync(paths.tasks) ? readFileSync(paths.tasks, "utf8") : undefined;
		rmSync(paths.tasks, { force: true });
		mkdirSync(paths.tasks, { recursive: true });
		const before = ledgerBackup === undefined ? [] : ((JSON.parse(ledgerBackup).tasks ?? []) as LedgerTask[]).map((task) => task.taskId);
		const blockedId = "t-20261201000000-ledgerdisk";
		let outcome = "RESOLVED";
		try {
			await rt.insert("w1", "改 J", { taskId: blockedId });
		} catch {
			outcome = "REJECTED";
		}
		expect(outcome, `账本写不进盘时 insert 必须 reject，实际 ${outcome}`).toBe("REJECTED");
		// 回滚后绝不能有「内存有、盘上无」的半条单，也绝不能真的跑起来。
		expect(!rt.pending.has(blockedId), "账本写失败后不得留在 pending").toBeTruthy();
		expect(!rt.taskPromises.has(blockedId), "账本写失败后不得留下回合 promise").toBeTruthy();
		expect(!rt.taskQueues.has("w1"), `账本写失败后不得把回合排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		expect(entered.length, `账本写失败后绝不能进入执行：${JSON.stringify(entered)}`).toBe(0);
		expect(!existsSync(join(paths.root, "tasks", `${blockedId}.md`)), `账本写失败后不得留下正文文件：tasks/${blockedId}.md`).toBeTruthy();
		rmSync(paths.tasks, { recursive: true, force: true });
		if (ledgerBackup !== undefined) writeFileSync(paths.tasks, ledgerBackup, "utf8");
		expect(!readTasks(paths).some((task) => task.taskId === blockedId), "账本写失败后不得留在 tasks.json").toBeTruthy();
		expect((ledgerBackup === undefined ? [] : ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.taskId)).length, "账本条数应回到原样").toBe(before.length);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-context-reject：忙碌非写成员的上下文推送失败时，派活必须 reject 且账本/快照/正文/assign 零残留、既有队尾不变", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-ctxreject-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerRows = (): LedgerTask[] =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : [];
		const ids = (rows: LedgerTask[]) => rows.map((row) => row.taskId).sort();
		const tasksDirOf = () => (existsSync(join(paths.root, "tasks")) ? readdirSync(join(paths.root, "tasks")) : []);
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-ctxreject",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		// 前置：r1 是 reviewer（非写任务），先让它挂一条正在跑的工单 —— 再派活就走「忙碌非写成员」分支。
		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		const chainBefore = rt.taskQueues.get("r1");
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// 注入：向忙碌的 r1 推送上下文时同步抛出（等价于真实 pool.setContext 被拒）。
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let rejectCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (rejectCtx && name === "r1") throw new Error("注入：上下文推送失败");
			return realSetContext(name, ctx);
		};

		const ghostText = `审查任务二（上下文推送必失败）${"y".repeat(MEMBER_TASK_MAX_CHARS)}`;
		expect(ghostText.length, "正文必须超过落盘阈值，才能验证正文文件也被清掉").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		// 真实入口：rt.createTask 走到忙碌非写分支并 await 上下文推送。
		await assertRejects(
			() => rt.createTask("r1", ghostText),
			/注入：上下文推送失败/,
			"忙碌成员上下文推送失败必须 reject 到调用方，不能被吞成成功回执",
		);
		rejectCtx = false;

		// (a) 本次派活零残留：账本、pending、tasks.json 快照、超长正文
		expect(JSON.stringify(ids(ledgerRows())), `账本不得留下这条：${JSON.stringify(ids(ledgerRows()))}`).toBe(JSON.stringify(ledgerBefore));
		expect(ledgerRows().length, `账本条数应回到原样：${ledgerBefore.length} -> ${ledgerRows().length}`).toBe(ledgerBefore.length);
		const journalAfter = ids(readTasks(paths));
		expect(journalAfter.every((id) => journalBefore.includes(id)), `tasks.json 不得新增任何登记：${JSON.stringify(journalAfter)} 不在 ${JSON.stringify(journalBefore)}`).toBeTruthy();
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		expect(extraPending.length, `pending 不得留下本次登记：${JSON.stringify(extraPending)}`).toBe(0);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		expect(extraPromises.length, `不得留下本次回合 promise：${JSON.stringify(extraPromises)}`).toBe(0);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		expect(extraFiles.length, `被拒派活不得留下正文文件：${JSON.stringify(extraFiles)}`).toBe(0);

		// (b) 拒绝路径一条 assign 都不许发（事件必须等真实交付/排队成功之后）
		expect(!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId), `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId !== first.taskId))}`).toBeTruthy();
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === first.taskId).length, "成功派活仍应发出自己的 assign 事件").toBe(1);

		// (c) 既有队尾不被误伤：链还是原来那条，第一条仍在 pending 里并能正常结算
		expect(rt.taskQueues.get("r1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(rt.pending.has(first.taskId), "既有任务不得被回滚带走").toBeTruthy();
		hold.resolve();
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "第一条应正常结算为待验收").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-queue-throw：忙碌非写分支上下文推送期间队尾已结束时，回退排队同步抛错必须 reject 原错且零残留", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-busythrow-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerRows = (): LedgerTask[] =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).slice() : [];
		const ids = (rows: LedgerTask[]) => rows.map((row) => row.taskId).sort();
		const tasksDirOf = () => (existsSync(join(paths.root, "tasks")) ? readdirSync(join(paths.root, "tasks")) : []);
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-busythrow",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// 注入：上下文推送期间第一条正好结束（队尾链被自己摘掉），推送返回后必然走「回退独立排队」分支。
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let endFirstDuringCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (endFirstDuringCtx && name === "r1" && rt.pending.size > 1) {
				endFirstDuringCtx = false;
				hold.resolve();
				await new Promise((resolve) => setTimeout(resolve, 120));
			}
			return realSetContext(name, ctx);
		};
		// 注入：回退排队同步抛出（真实场景是 queueTask 里的账本写/入队准备失败）。
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let throwQueue = true;
		rt.tasks.queueTask = (...args) => {
			if (throwQueue) {
				hold.resolve();
				throw new Error("注入：回退排队失败");
			}
			return realQueueTask(...args);
		};

		await assertRejects(
			() => rt.createTask("r1", "审查任务二"),
			/注入：回退排队失败/,
			"回退排队同步抛错必须 reject 原错到调用方",
		);
		throwQueue = false;

		// (a) 本次派活零残留：账本、pending、tasks.json 快照
		expect(JSON.stringify(ids(ledgerRows())), `账本不得留下这条：${JSON.stringify(ids(ledgerRows()))}`).toBe(JSON.stringify(ledgerBefore));
		const journalAfter = ids(readTasks(paths));
		expect(journalAfter.every((id) => journalBefore.includes(id)), `tasks.json 不得新增任何登记：${JSON.stringify(journalAfter)} 不在 ${JSON.stringify(journalBefore)}`).toBeTruthy();
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		expect(extraPending.length, `失败后不得留在 pending：${JSON.stringify(extraPending)}`).toBe(0);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		expect(extraPromises.length, `失败后不得留下回合 promise：${JSON.stringify(extraPromises)}`).toBe(0);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		expect(extraFiles.length, `失败后不得留下正文文件：${JSON.stringify(extraFiles)}`).toBe(0);

		// (b) 拒绝路径不许发 assign
		expect(!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId), `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId !== first.taskId))}`).toBeTruthy();

		// (c) 既有任务不被回滚带走：第一条已正常结算为待验收、报告真的写出来了
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "既有任务应正常结算为待验收").toBeTruthy();
		expect(existsSync(rt.assignedTasksOf("r1").find((rec) => rec.taskId === first.taskId)?.reportPath ?? ""), "既有任务的报告必须真的写出").toBeTruthy();

		// 回滚后该成员仍能正常接活（回滚没有把队列/成员搞坏）
		rt.tasks.queueTask = realQueueTask;
		rt.pool.runTask = async () => ({ status: "done", text: "第三条审查结论" });
		const after = await rt.createTask("r1", "审查任务三");
		expect(rt.pending.has(after.taskId), "回滚失败后该成员必须仍能正常接活").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-success-assign：忙碌非写分支真实交付成功后工单入账、加入并发集合并发出 assign 事件", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-busyok-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		buildSampleTeam(dir);
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-busyok",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		const second = await rt.createTask("r1", "审查任务二");
		const rec = rt.assignedTasksOf("r1").find((row) => row.taskId === second.taskId);
		expect(rec?.state, `真实交付成功后应入账为 active：${JSON.stringify(rec)}`).toBe("active");
		expect(rt.concurrentTasks.has(second.taskId), "真实交付成功后应加入 concurrentTasks").toBeTruthy();
		expect(viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === second.taskId), `成功交付必须发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === second.taskId))}`).toBeTruthy();
		expect(rt.pending.has(first.taskId), "第一条不受影响").toBeTruthy();
		hold.resolve();
		rt.stop();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-keep-settled：忙碌分支失败回滚不得抹掉别处已合法结算的记录", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-keepsettled-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-keepsettled", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();

		// 注入：派活推上下文期间，别处把这条记录结算成 pending_review（等价于成员已合法交卷），
		// 随后上下文推送才失败 —— 回滚必须保留这条已被别人处理过的记录。
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let settledId = "";
		rt.pool.setContext = async (name, ctx) => {
			if (!settledId && name === "r1") {
				rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
					for (const rec of tasks.values()) {
						if (rec.target === "r1" && rec.state === "active" && rec.taskId !== first.taskId) {
							rec.state = "pending_review";
							rec.reportedDone = true;
							settledId = rec.taskId;
							markDirty();
						}
					}
				});
				throw new Error("注入：上下文推送失败");
			}
			return realSetContext(name, ctx);
		};
		await assertRejects(() => rt.createTask("r1", "审查任务二"), /注入：上下文推送失败/, "上下文推送失败必须 reject");

		// 已被别处结算的记录必须原样留在账本里，不能被这次失败回滚抹掉。
		const kept = rt.assignedTasksOf("r1").find((rec) => rec.taskId === settledId);
		expect(kept, `已结算记录不得被回滚删除：${JSON.stringify(rt.assignedTasksOf("r1"))}`).not.toBe(undefined);
		expect(kept?.state === "pending_review" && kept?.reportedDone === true, `已结算状态必须保留：${JSON.stringify(kept)}`).toBeTruthy();
		const onDisk: LedgerTask[] = JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		expect(onDisk.some((rec: LedgerTask) => rec.taskId === settledId && rec.state === "pending_review"), `盘上账本也要保留该记录：${JSON.stringify(onDisk)}`).toBeTruthy();
		// 但本次派活的登记与回合必须撤干净。
		const extraPending = [...rt.pending.keys()].filter((id) => id !== first.taskId);
		expect(extraPending.length, `本次登记仍须撤掉：${JSON.stringify(extraPending)}`).toBe(0);

		hold.resolve();
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "既有任务应正常结算").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 把统一账本 `tasks.json` 的原子写临时文件做成目录，让独占创建（`O_EXCL`）报真 `EEXIST`
 * （旧实现的 `writeFileSync` 报 `EISDIR`）。
 * （别用 chmod：`renameSync` 会绕过权限位。）
 */
function injectLedgerWriteFailure(paths: { tasks: string }) {
	const tmp = `${paths.tasks}.${process.pid}.tmp`;
	mkdirSync(tmp, { recursive: true });
	return () => rmSync(tmp, { recursive: true, force: true });
}

it("task-model/resume-ledger-fails：真写盘失败时恢复不得执行、不得删快照、计数如实为 0；修好故障后重试成功且每条只跑一次", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-resume-ledger-"));
		const hold = deferred<void>();
		try {
			const { paths } = buildSampleTeam(dir);
			const diskTasks = (): LedgerTask[] => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
			const diskIds = () => diskTasks().map((task) => task.taskId);
			const ledgerIds = () => diskTasks().map((task) => task.taskId);
			const reports = () => (existsSync(paths.reports) ? readdirSync(paths.reports) : []);

			let runs = 0;
			const first: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-resume-ledger", deliverToBoss: () => {} }));
			first.pool.insert = async () => "";
			first.pool.say = async () => {};
			first.pool.runTask = async () => {
				runs += 1;
				await hold.promise;
				return { status: "done", text: "跑完" };
			};
			first.start();
			const idA = "t-20261201000000-resume-a";
			const idB = "t-20261201000000-resume-b";
			await first.insert("w1", "改 A", { taskId: idA });
			await first.insert("w1", "改 B", { taskId: idB });
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(diskIds().join(","), `前置：两条工单快照应已落盘，实际 ${JSON.stringify(diskIds())}`).toBe([idA, idB].join(","));
			const journalBefore = readFileSync(paths.tasks, "utf8");
			first.stop();
			hold.resolve();
			await new Promise((resolve) => setTimeout(resolve, 200));
			runs = 0;

			const warnings: string[] = [];
			const receipts: string[] = [];
			const second: TestRuntime = rtOf(new StewardRuntime({
				cwd: dir,
				sessionId: "sess-resume-ledger",
				deliverToBoss: (text: string) => {
				receipts.push(text);
			},
				onWarning: (message) => warnings.push(message),
			}));
			second.pool.insert = async () => "";
			second.pool.say = async () => {};
			second.pool.runTask = async () => {
				runs += 1;
				return { status: "done", text: "恢复后跑完" };
			};
			second.start();

			const restoreFault = injectLedgerWriteFailure(paths);
			let resumed;
			try {
				resumed = second.resumeTasks();
			} finally {
				restoreFault();
			}
			await new Promise((resolve) => setTimeout(resolve, 800));

			// 契约 5：写盘失败不许计入成功。
			expect(resumed, `账本写不进盘时恢复计数必须为 0，实际 ${resumed}（${JSON.stringify(warnings)}）`).toBe(0);
			expect(warnings.length, `两条失败都应各报一次，实际 ${JSON.stringify(warnings)}`).toBe(2);
			expect(warnings.every((text) => text.includes("the task snapshot is preserved for a retry")), `告警文案要点明可重试：${JSON.stringify(warnings)}`).toBeTruthy();
			// 契约 1：一条都不许真的跑起来。
			expect(runs, `账本写不进盘时不得执行任何一条，实际 runTask ${runs} 次`).toBe(0);
			// 契约 2：无回执、无报告。
			expect(receipts.length, `失败恢复不得发回执，实际 ${receipts.length} 条`).toBe(0);
			expect(reports().length, `失败恢复不得写报告，实际 ${JSON.stringify(reports())}`).toBe(0);
			// 契约 3：快照原样留着（逐字节，含 sessionId 等字段）。
			expect(readFileSync(paths.tasks, "utf8"), `失败恢复不得改动 tasks.json 快照：${readFileSync(paths.tasks, "utf8")}`).toBe(journalBefore);
			expect(diskIds().join(","), `快照两条都必须留着：${JSON.stringify(diskIds())}`).toBe([idA, idB].join(","));
			// 契约 4：不留已 abort、无人驱动的僵尸。
			expect(!second.pending.has(idA) && !second.pending.has(idB), `失败后不得留下僵尸 pending：${JSON.stringify([...second.pending.keys()])}`).toBeTruthy();
			expect(ledgerIds().join(","), `失败后统一账本原快照应保持原样：${JSON.stringify(ledgerIds())}`).toBe([idA, idB].join(","));

			// 契约 6：移除故障后同会话重试成功，且每条只跑一次。
			const retried = second.resumeTasks();
			expect(retried, `修好故障后应恢复 2 条，实际 ${retried}`).toBe(2);
			await second.settlePending(5000);
			expect(runs, `重试后每条只跑一次，实际 runTask ${runs} 次`).toBe(2);
			expect(second.assignedTasksOf("w1").length, `重试后两条都应进账本：${JSON.stringify(second.assignedTasksOf("w1"))}`).toBe(2);
			expect(second.assignedTasksOf("w1").every((rec) => rec.state === "pending_review"), `重试后应全部回到 pending_review：${JSON.stringify(second.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`).toBeTruthy();
			expect(reports().length, `重试后应写出两份报告：${JSON.stringify(reports())}`).toBe(2);
			expect(ledgerIds().join(","), `重试后账本应如实记两条：${JSON.stringify(ledgerIds())}`).toBe([idA, idB].join(","));
			expect(second.resumeTasks(), "已经恢复完的任务不得被重复拾起").toBe(0);
			await second.stopAndWait();
		} finally {
			hold.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	});

it("task-model/resume-partial-ledger-fails：部分工单写盘失败时计数与告警按条如实，失败那条仍可重试", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-resume-partial-"));
		const hold = deferred<void>();
		try {
			const { paths } = buildSampleTeam(dir);
			const diskTasks = (): LedgerTask[] => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
			const first: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-resume-partial", deliverToBoss: () => {} }));
			first.pool.insert = async () => "";
			first.pool.say = async () => {};
			first.pool.runTask = async () => {
				await hold.promise;
				return { status: "done", text: "跑完" };
			};
			first.start();
			const idA = "t-20261201000000-partial-a";
			const idB = "t-20261201000000-partial-b";
			await first.insert("w1", "改 A", { taskId: idA });
			await first.insert("w1", "改 B", { taskId: idB });
			await new Promise((resolve) => setTimeout(resolve, 200));
			first.stop();
			hold.resolve();
			await new Promise((resolve) => setTimeout(resolve, 200));

			const warnings: string[] = [];
			const ran: string[] = [];
			const second: TestRuntime = rtOf(new StewardRuntime({
				cwd: dir,
				sessionId: "sess-resume-partial",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			}));
			second.pool.insert = async () => "";
			second.pool.say = async () => {};
			second.pool.runTask = async (_name, prompt) => {
				ran.push(String(prompt ?? ""));
				return { status: "done", text: "恢复后跑完" };
			};
			second.start();

			// 只让第二次账本写入失败：A 成功、B 失败。
			const realMutate = second.tasks.mutateAssignedTasks.bind(second.tasks);
			let calls = 0;
			second.tasks.mutateAssignedTasks = (mutate, options) => {
				calls += 1;
				if (calls === 2) throw new Error("注入：第 2 条账本写盘失败");
				return realMutate(mutate, options);
			};
			let resumed;
			try {
				resumed = second.resumeTasks();
			} finally {
				second.tasks.mutateAssignedTasks = realMutate;
			}
			await new Promise((resolve) => setTimeout(resolve, 800));

			expect(resumed, `A 成功 B 失败时应计 1 条，实际 ${resumed}（${JSON.stringify(warnings)}）`).toBe(1);
			expect(warnings.length === 1 && warnings[0]?.includes(idB), `错误信息必须指到失败的那条 B：${JSON.stringify(warnings)}`).toBeTruthy();
			expect(!ran.some((prompt) => prompt.includes("改 B")), `B 没开工，不能有它的回合：${JSON.stringify(ran)}`).toBeTruthy();
			// A 已正常跑完并结算，它自己的待验收工单已清掉 run 快照；这里校验 B 的待恢复 run 快照仍在而 A 的 run 快照已清。
			const activeRunIds = diskTasks().filter((task) => Boolean(task.run?.sessionId)).map((task) => task.taskId);
			expect(activeRunIds.join(","), `B 未开工，其快照必须原样留着：${JSON.stringify(activeRunIds)}`).toBe(idB);

			// 移除故障后只补恢复 B 一条。
			const retried = second.resumeTasks();
			expect(retried, `修好故障后只需恢复 B 一条，实际 ${retried}`).toBe(1);
			await second.settlePending(5000);
			expect(second.assignedTasksOf("w1").filter((rec) => rec.state === "pending_review").length, `两条最终都应 pending_review：${JSON.stringify(second.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`).toBe(2);
			await second.stopAndWait();
		} finally {
			hold.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	});

it("task-model/execute-task-ledger-fails：executeTask 账本写失败必须如实 reject 且零残留，移除故障后同一 taskId 可重试", async () => {
		const { reportFile } = __load2;
		const dir = mkdtempSync(join(tmpdir(), "steward-execute-ledger-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const ledgerIds = () =>
				existsSync(paths.tasks) ? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.taskId) : [];
			const diskIds = () =>
				existsSync(paths.tasks) ? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.taskId) : [];
			const reports = () => (existsSync(paths.reports) ? readdirSync(paths.reports) : []);

			const ran: string[] = [];
			const receipts: string[] = [];
			const rt: TestRuntime = rtOf(new StewardRuntime({
				cwd: dir,
				sessionId: "sess-execute-ledger",
				deliverToBoss: (text: string) => {
				receipts.push(text);
			},
			}));
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.runTask = async (_name, prompt) => {
				ran.push(String(prompt ?? ""));
				return { status: "done", text: "跑完" };
			};
			rt.start();
			const taskId = "t-20261201000000-execute-ledger";

			const restoreFault = injectLedgerWriteFailure(paths);
			try {
				await assertRejects(
					() => rt.executeTask(taskId, "w1", "改 E", reportFile(paths, taskId)),
					/EEXIST|EISDIR/,
					"账本写不进盘时 executeTask 必须 reject 真因",
				);
			} finally {
				restoreFault();
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
			// 契约 7：一处都不许留。
			expect(!rt.pending.has(taskId), `失败后不得留下 pending：${JSON.stringify([...rt.pending.keys()])}`).toBeTruthy();
			expect(!rt.taskPromises.has(taskId) && !rt.taskQueues.has("w1"), "失败后不得留下回合或队列").toBeTruthy();
			expect(diskIds().join(","), `失败后 tasks.json 不得留下该条：${JSON.stringify(diskIds())}`).toBe("");
			expect(ledgerIds().join(","), `失败后账本不得留下该条：${JSON.stringify(ledgerIds())}`).toBe("");
			expect(reports().length, `失败后不得写报告：${JSON.stringify(reports())}`).toBe(0);
			expect(ran.length, `失败后不得执行：${JSON.stringify(ran)}`).toBe(0);
			expect(receipts.length, `失败后不得发回执：${JSON.stringify(receipts)}`).toBe(0);
			// 撤回得干净，同一个 taskId 不能撞「任务已存在」。
			await rt.executeTask(taskId, "w1", "改 E", reportFile(paths, taskId));
			await rt.settlePending(5000);
			expect(ran.length, `重试后应恰好执行一次：${JSON.stringify(ran)}`).toBe(1);
			expect(ledgerIds().join(","), `重试后账本应如实记一条：${JSON.stringify(ledgerIds())}`).toBe(taskId);
			expect(reports().includes(`${taskId}.md`), `重试后应写出报告：${JSON.stringify(reports())}`).toBeTruthy();
			expect(rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId && rec.state === "pending_review"), `重试后应回到 pending_review：${JSON.stringify(rt.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`).toBeTruthy();
			await rt.stopAndWait();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
it("task-model/settle-keeps-foreign-pending：结算只摘自己那次登记，别把正在等恢复的同 id 快照摘掉", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-settle-foreign-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const { ZERO_USAGE } = __load3;
			const { reportFile } = __load2;
			const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-settle-foreign", deliverToBoss: () => {} }));
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.start();
			const taskId = "t-20261201000000-settle-foreign";
			const member = rt.team.members.w1;
			// 结算入口真正的 pending：这条工单的登记没能落账本，任务快照还在盘上（等恢复）。
			const settled = rt.tasks.newPendingTask("w1", "改 F", undefined, undefined);
			// 内存里同 id 的这一份是另一路径（例如恢复路线）重新登记的，结算不许动它。
			const ownerless = { ...rt.tasks.newPendingTask("w1", "改 F", undefined, undefined) };
			rt.pending.set(taskId, ownerless);
			rt.tasks.settleTaskOutcome({
				taskId,
				pending: settled,
				reportPath: reportFile(paths, taskId),
				startedAt: Date.now() - 1000,
				memberRole: member!.role,
				memberDepartment: member!.department,
				memberModel: undefined,
				beforeUsage: { usage: ZERO_USAGE, cost: 0 },
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome: { status: "failed", text: "", error: "账本没写成" },
				cleanupWarning: undefined,
				retries: 0,
			});
			expect(rt.pending.get(taskId), "结算把别人登记的那条 pending 摘掉了（恢复快照因此丢失）").toBe(ownerless);
			// 反向：结算自己的那条必须真的被摘掉，否则同一 id 之后重试会撞「任务已存在」。
			rt.pending.set(taskId, settled);
			rt.tasks.settleTaskOutcome({
				taskId,
				pending: settled,
				reportPath: reportFile(paths, taskId),
				startedAt: Date.now() - 1000,
				memberRole: member!.role,
				memberDepartment: member!.department,
				memberModel: undefined,
				beforeUsage: { usage: ZERO_USAGE, cost: 0 },
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome: { status: "failed", text: "", error: "账本没写成" },
				cleanupWarning: undefined,
				retries: 0,
			});
			expect(!rt.pending.has(taskId), "结算没摘掉自己那次登记，同一 id 重试会撞「任务已存在」").toBeTruthy();
			await rt.stopAndWait();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
