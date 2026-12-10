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
		// Run one long task first so w1 reaches "has an in-flight task", then create the paused task.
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
		// The baseline snapshot is taken once the new session is fully up, so only the disk delta of "this rejected dispatch" is compared.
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
		// A real write failure: the ledger path becomes a directory, so writeJsonAtomic's temp-file rename must fail (EISDIR/ENOTEMPTY/EEXIST),
		// while mutateAssignedTasks swallows such exceptions and keeps the in-memory state by default — only strict makes it reject to the caller.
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
		// After the rollback there must be no "in memory but not on disk" half task, and it must never really run.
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

		// Precondition: r1 is a reviewer (not a writing task); hang one running task on it first — the next dispatch then takes the "busy non-writer" branch.
		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		const chainBefore = rt.taskQueues.get("r1");
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// Injection: pushing context to the busy r1 throws synchronously (equivalent to the real pool.setContext being rejected).
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let rejectCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (rejectCtx && name === "r1") throw new Error("注入：上下文推送失败");
			return realSetContext(name, ctx);
		};

		const ghostText = `审查任务二（上下文推送必失败）${"y".repeat(MEMBER_TASK_MAX_CHARS)}`;
		expect(ghostText.length, "正文必须超过落盘阈值，才能验证正文文件也被清掉").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		// Real entry point: rt.createTask reaches the busy non-writer branch and awaits the context push.
		await assertRejects(
			() => rt.createTask("r1", ghostText),
			/注入：上下文推送失败/,
			"忙碌成员上下文推送失败必须 reject 到调用方，不能被吞成成功回执",
		);
		rejectCtx = false;

		// (a) zero residue from this dispatch: ledger, pending, tasks.json snapshot, long body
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

		// (b) a rejection path may not emit a single assign (events must wait until delivery/queueing really succeeded)
		expect(!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId), `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId !== first.taskId))}`).toBeTruthy();
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === first.taskId).length, "成功派活仍应发出自己的 assign 事件").toBe(1);

		// (c) the existing tail is untouched: the chain is still the original and the first task is still pending and settles normally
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

		// Injection: the first task finishes exactly during the context push (the tail detaches itself), so once the push returns the "fall back to standalone queueing" branch must run.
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
		// Injection: the fallback queueing throws synchronously (in reality a ledger write or enqueue preparation failure inside queueTask).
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

		// (a) zero residue from this dispatch: ledger, pending, tasks.json snapshot
		expect(JSON.stringify(ids(ledgerRows())), `账本不得留下这条：${JSON.stringify(ids(ledgerRows()))}`).toBe(JSON.stringify(ledgerBefore));
		const journalAfter = ids(readTasks(paths));
		expect(journalAfter.every((id) => journalBefore.includes(id)), `tasks.json 不得新增任何登记：${JSON.stringify(journalAfter)} 不在 ${JSON.stringify(journalBefore)}`).toBeTruthy();
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		expect(extraPending.length, `失败后不得留在 pending：${JSON.stringify(extraPending)}`).toBe(0);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		expect(extraPromises.length, `失败后不得留下回合 promise：${JSON.stringify(extraPromises)}`).toBe(0);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		expect(extraFiles.length, `失败后不得留下正文文件：${JSON.stringify(extraFiles)}`).toBe(0);

		// (b) a rejection path may not emit an assign
		expect(!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId), `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId !== first.taskId))}`).toBeTruthy();

		// (c) the existing task must not be dragged away by the rollback: the first task settled normally into pending review and its report really was written
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "既有任务应正常结算为待验收").toBeTruthy();
		expect(existsSync(rt.assignedTasksOf("r1").find((rec) => rec.taskId === first.taskId)?.reportPath ?? ""), "既有任务的报告必须真的写出").toBeTruthy();

		// After the rollback the member can still take work (the rollback did not break the queue or the member)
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

		// Injection: while the dispatch pushes context, something else settles this record into pending_review (equivalent to the member having legitimately submitted),
		// and only then the context push fails — the rollback must keep this record someone else already handled.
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

		// A record settled elsewhere must stay in the ledger as is and must not be wiped by this failure's rollback.
		const kept = rt.assignedTasksOf("r1").find((rec) => rec.taskId === settledId);
		expect(kept, `已结算记录不得被回滚删除：${JSON.stringify(rt.assignedTasksOf("r1"))}`).not.toBe(undefined);
		expect(kept?.state === "pending_review" && kept?.reportedDone === true, `已结算状态必须保留：${JSON.stringify(kept)}`).toBeTruthy();
		const onDisk: LedgerTask[] = JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		expect(onDisk.some((rec: LedgerTask) => rec.taskId === settledId && rec.state === "pending_review"), `盘上账本也要保留该记录：${JSON.stringify(onDisk)}`).toBeTruthy();
		// But this dispatch's registration and round must be withdrawn cleanly.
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
 * Turn the atomic-write temp file of the unified `tasks.json` ledger into a directory so exclusive creation (`O_EXCL`) really reports `EEXIST`
 * (the old implementation's `writeFileSync` reported `EISDIR`).
 * (Do not use chmod: `renameSync` bypasses permission bits.)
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

			// Contract 5: a failed disk write must never count as success.
			expect(resumed, `账本写不进盘时恢复计数必须为 0，实际 ${resumed}（${JSON.stringify(warnings)}）`).toBe(0);
			expect(warnings.length, `两条失败都应各报一次，实际 ${JSON.stringify(warnings)}`).toBe(2);
			expect(warnings.every((text) => text.includes("the task snapshot is preserved for a retry")), `告警文案要点明可重试：${JSON.stringify(warnings)}`).toBeTruthy();
			// Contract 1: none of them may really run.
			expect(runs, `账本写不进盘时不得执行任何一条，实际 runTask ${runs} 次`).toBe(0);
			// Contract 2: no receipt, no report.
			expect(receipts.length, `失败恢复不得发回执，实际 ${receipts.length} 条`).toBe(0);
			expect(reports().length, `失败恢复不得写报告，实际 ${JSON.stringify(reports())}`).toBe(0);
			// Contract 3: the snapshot is kept as is (byte for byte, sessionId and friends included).
			expect(readFileSync(paths.tasks, "utf8"), `失败恢复不得改动 tasks.json 快照：${readFileSync(paths.tasks, "utf8")}`).toBe(journalBefore);
			expect(diskIds().join(","), `快照两条都必须留着：${JSON.stringify(diskIds())}`).toBe([idA, idB].join(","));
			// Contract 4: no aborted zombie left with nobody driving it.
			expect(!second.pending.has(idA) && !second.pending.has(idB), `失败后不得留下僵尸 pending：${JSON.stringify([...second.pending.keys()])}`).toBeTruthy();
			expect(ledgerIds().join(","), `失败后统一账本原快照应保持原样：${JSON.stringify(ledgerIds())}`).toBe([idA, idB].join(","));

			// Contract 6: after removing the fault, a retry in the same session succeeds and each task runs exactly once.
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

			// Fail only the second ledger write: A succeeds, B fails.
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
			// A already ran and settled normally, so its pending-review task had its run snapshot cleared; this checks B's recoverable run snapshot is still there while A's is gone.
			const activeRunIds = diskTasks().filter((task) => Boolean(task.run?.sessionId)).map((task) => task.taskId);
			expect(activeRunIds.join(","), `B 未开工，其快照必须原样留着：${JSON.stringify(activeRunIds)}`).toBe(idB);

			// Once the fault is removed only B is restored.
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
			// Contract 7: nothing may be left behind anywhere.
			expect(!rt.pending.has(taskId), `失败后不得留下 pending：${JSON.stringify([...rt.pending.keys()])}`).toBeTruthy();
			expect(!rt.taskPromises.has(taskId) && !rt.taskQueues.has("w1"), "失败后不得留下回合或队列").toBeTruthy();
			expect(diskIds().join(","), `失败后 tasks.json 不得留下该条：${JSON.stringify(diskIds())}`).toBe("");
			expect(ledgerIds().join(","), `失败后账本不得留下该条：${JSON.stringify(ledgerIds())}`).toBe("");
			expect(reports().length, `失败后不得写报告：${JSON.stringify(reports())}`).toBe(0);
			expect(ran.length, `失败后不得执行：${JSON.stringify(ran)}`).toBe(0);
			expect(receipts.length, `失败后不得发回执：${JSON.stringify(receipts)}`).toBe(0);
			// The withdrawal must be clean, so the same taskId never trips "task already exists".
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
			// The settlement entry point's real pending: this task's registration never made it into the ledger, its task snapshot is still on disk (awaiting recovery).
			const settled = rt.tasks.newPendingTask("w1", "改 F", undefined, undefined);
			// The in-memory entry with the same id was registered again by another path (the recovery route, say); settlement must not touch it.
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
			// The reverse: settlement must really strip its own entry, or a later retry with the same id trips "task already exists".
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
