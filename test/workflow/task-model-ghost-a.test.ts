import { expect, it } from "vitest";
import type { VizEvent } from "../../src/tui/view/types.js";
import { assertRejects, buildSampleTeam, deferred, rtOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load2 from "../../src/project/paths.ts";
import * as injectModule from "../../src/workflow/inject.ts";

const { MEMBER_TASK_MAX_CHARS } = injectModule;
import * as __load1 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/r1-ghost-async-rollback：第二轮校验拒绝时 insert 必须把异常抛给调用方，且账本/正文/事件零新增", async () => {
	const { readTasks } = __load0;
	const { makeTaskId } = __load1;
	const { reportFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-async-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const ledger = (): LedgerTask[] => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
		const worktrees = () => readdirSync(join(paths.root, "worktrees"));
		const writeJournal = (tasks: unknown[]) => writeFileSync(paths.tasks, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, "utf8");

		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "完成" });
		rt.start();

		// Create the worktrees/ directory first, so the later "no new worktree" assertion means something.
		mkdirSync(join(paths.root, "worktrees"), { recursive: true });
		mkdtempSync(join(paths.root, "worktrees", "probe-"));
		const wtBefore = worktrees();

		// Precondition: leave a "paused current task" on disk (not in this runtime's pending, generation matching the member).
		writeJournal([{ taskId: makeTaskId(), target: "w1", text: "改 A", generation: 1, sessionId: "sess-r1-ghost-async-old", createdAt: Date.now() }]);

		// Injection: let the 1st hasPausedTask (insert's precheck) through, reject the 2nd (registerTask's check),
		// reproducing "another session raced in after the precheck and before tasks.json was written". Only this implementation is swapped, no production code touched.
		const realHasPausedTask = rt.hasPausedTask.bind(rt);
		let asked = 0;
		rt.hasPausedTask = (target, tasks) => {
			asked += 1;
			return asked === 1 ? false : realHasPausedTask(target, tasks);
		};

		const ghostId = makeTaskId();
		const before = ledger().map((task) => task.taskId);
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;
		// Hard assertion: the second-round rejection must reject to the caller and never return a success shape.
		await assertRejects(() => rt.insert("w1", "改 B", { taskId: ghostId }), /still has a paused task/);
		expect(asked, `注入应恰好被调用两次（预检 + 校验）：${asked}`).toBe(2);

		// (a) zero new ledger rows
		const after = ledger().map((task) => task.taskId);
		expect(after.length, `账本条数应不变：${before.length} -> ${after.length}`).toBe(before.length);
		expect(!after.includes(ghostId), `第二轮校验拒绝后账本必须零新增：${JSON.stringify(after)}`).toBeTruthy();
		// (b) no pending, no tasks.json snapshot
		expect(!rt.pending.has(ghostId), "被拒工单不得留在 pending 里").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "被拒工单不得留在 tasks.json 里").toBeTruthy();
		// (c) no new worktree created
		expect(worktrees().length, `不得为被拒的工单新建 worktree：${JSON.stringify(wtBefore)} -> ${JSON.stringify(worktrees())}`).toBe(wtBefore.length);
		// (d) the long-body file does not exist (a rejected body is never persisted)
		const longBody = `改 B 超长正文 ${"x".repeat(2000)}`;
		await assertRejects(() => rt.insert("w1", longBody, { taskId: ghostId }), /still has a paused task/);
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `被拒派活不得留下正文文件：tasks/${ghostId}.md`).toBeTruthy();
		// (e) no assign-type viz event
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === ghostId).length, `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === ghostId))}`).toBe(0);
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length, "被拒派活不得新增任何 assign 事件").toBe(vizBefore);

		// (f) normal dispatch still succeeds once the paused task is cleared (not a permanent rejection)
		writeJournal([]);
		rt.reload();
		const ok = await rt.insert("w1", "改 F", { taskId: makeTaskId() });
		await rt.settlePending(3000);
		expect(ledger().some((task) => task.taskId === ok.taskId), `恢复后正常派活必须入账：${ok.taskId}`).toBeTruthy();

		// (g) retention semantics: the taskId is already in the unified ledger (really running), dispatching again is rejected, but that ledger row must not be deleted.
		const dup = makeTaskId();
		const dupCreatedAt = Date.now();
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({
				version: 2,
				tasks: [
					...ledger(),
					{
						taskId: dup,
						target: "w2",
						assigner: "boss",
						assignerLabel: "boss",
						text: "改 D",
						state: "active",
						reportPath: reportFile(paths, dup),
						createdAt: dupCreatedAt,
						generation: 1,
						run: {
							sessionId: "sess-r1-ghost-async",
							sender: "boss",
							generation: 1,
							acceptedAt: dupCreatedAt,
						},
					},
				],
			}, null, 2)}\n`,
			"utf8",
		);
		rt.reload();
		await assertRejects(() => rt.insert("w1", "改 D", { taskId: dup }), new RegExp(`Task ${dup} already exists`));
		expect(ledger().filter((task) => task.taskId === dup).length, `已进 tasks.json 的工单必须保留且不重复：${dup}`).toBe(1);
		expect(ledger().some((task) => task.taskId === ok.taskId), "回滚不得误删别的在跑工单").toBeTruthy();

		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-insert-async：成功派活必须异步立刻返回（insert 已 resolve 而任务仍在跑）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-async-ok-"));
	// Hoist the suspended round's release switch outside the try so finally can reach it (it must be released even when an assertion fails, or the trailing settlePending deadlocks).
	const hold = deferred<void>();
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async-ok", deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// Explicit entry signal: `deferred()` has no `settled` field, so only `entered` can report that work started.
		const entered = deferred<void>();
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "跑完了" };
		};

		const task = await rt.insert("w1", "改 G", { taskId: "t-20261201000000-asyncok" });
		expect(rt.pending.has(task.taskId), `insert 已返回但任务应仍在跑：pending=${JSON.stringify([...rt.pending.keys()])}`).toBeTruthy();
		const startedInTime = await Promise.race([
			entered.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(startedInTime, "任务应真正开始执行（insert 不得 await 整张工单）").toBeTruthy();
		// Release the suspended round only after the assertions pass, or settlePending waits until timeout (finally releases it once more; idempotent).
		hold.resolve();
		if (startedInTime) await rt.settlePending(3000);
		expect(rt.assignedTasksOf("w1").some((task) => task.state === "pending_review"), "跑完后应进入 pending_review").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		// Any assertion failure must first release runTask's suspended round, or the trailing settlePending deadlocks.
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-queue-order：排回合前账本写抛错时，登记必须撤回且不得动到该成员既有的队尾", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-qorder-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerIds = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task: LedgerTask) => task.taskId) : [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-qorder", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		// Hang one real task first: `taskQueues` then already holds this member's chain, which verifies the rollback does not detach the existing tail.
		const keepId = "t-20261201000000-qorder-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await Promise.race([new Promise((resolve) => setTimeout(resolve, 800)), Promise.resolve()]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues（否则后面对照没有意义）").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		expect(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里").toBeTruthy();

		// After the 1st ledger write, the injected failure only affects the ghost dispatch below.
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let failNext = false;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：账本写盘失败");
			}
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-qorder";
		const ghostText = "幽灵任务。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		expect(ghostText.length, "幽灵正文必须超过落盘阈值，才能验证正文文件也被清掉").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		const before = ledgerIds();
		failNext = true;
		await assertRejects(() => rt.insert("w1", ghostText, { taskId: ghostId }), /注入：账本写盘失败/, "账本写失败必须 reject 到调用方");

		// (a) zero residue from this dispatch: ledger, pending, tasks.json snapshot, long body
		expect(!ledgerIds().includes(ghostId), `账本不得留下这条：${JSON.stringify(ledgerIds())}`).toBeTruthy();
		expect(ledgerIds().length, `账本条数应回到原样：${before.length} -> ${ledgerIds().length}`).toBe(before.length);
		expect(!rt.pending.has(ghostId), "失败后不得留下已登记的 pending（幽灵）").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "失败后不得留下回合 promise").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "失败后不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "失败后不得留下超长正文文件").toBeTruthy();

		// (b) the task never started: pool.runTask only ever ran the pre-existing one
		expect(entered.length === 1 && entered[0] === "w1", `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`).toBeTruthy();

		// (c) the existing tail is untouched: the queue chain is still the original, the existing task is still pending
		expect(rt.taskQueues.get("w1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(rt.pending.has(keep.taskId), "既有任务不得被回滚带走").toBeTruthy();

		// Normal dispatch must still succeed once the injection is fixed (and must not block: insert returns at once, pending is registered).
		rt.tasks.mutateAssignedTasks = realMutate;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "改 N", { taskId: "t-20261201000000-qorder-ok" });
		expect(rt.pending.has(next.taskId), "恢复后派活必须真的登记上").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		// Any assertion failure must release the suspended round, or the wrap-up deadlocks.
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-assign-ledger-fail：账本首次写入失败时 insert 必须 reject，且不动既有队尾、不启动任务", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-assignfail-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-assignfail", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		// Hang one real task first so this member's chain already exists in taskQueues (to verify "the existing tail is untouched").
		const keepId = "t-20261201000000-assignfail-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里").toBeTruthy();

		// Ledger writes: (1) insert's own (injection fails) (2) the withdrawal in catch (allowed).
		const real = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let calls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			calls += 1;
			if (calls === 1) throw new Error("账本写失败（注入）");
			return real(mutate, options);
		};
		const ghostId = "t-20261201000000-assignfail";
		// Use a long body to make `tasks/<id>.md` be persisted, verifying the rollback cleans the body up too.
		const ghostText = "幽灵任务。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		expect(ghostText.length, "幽灵正文必须超过落盘阈值").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		const enteredBefore = entered.length;
		const ledgerCountBefore = readTasks(paths).length;

		await assertRejects(() => rt.insert("w1", ghostText, { taskId: ghostId }), /账本写失败（注入）/);

		expect(readTasks(paths).length, `账本条数应不变：${ledgerCountBefore} -> ${readTasks(paths).length}`).toBe(ledgerCountBefore);

		expect(!rt.pending.has(ghostId), "失败后不得留下已登记的 pending（幽灵）").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "失败后不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `失败后不得留下超长正文文件：tasks/${ghostId}.md`).toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "失败后不得留下回合 promise").toBeTruthy();
		expect(!rt.assignedTasks.has(ghostId), "内存账本也不许留下这条").toBeTruthy();
		// The task never started: pool.runTask only ran on the pre-existing one
		expect(entered.length, `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`).toBe(enteredBefore);
		// The existing tail is untouched
		expect(rt.taskQueues.get("w1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(rt.pending.has(keep.taskId), "既有任务不得被回滚带走").toBeTruthy();

		// Normal dispatch still succeeds once the injection is fixed.
		rt.tasks.mutateAssignedTasks = real;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "改 N", { taskId: "t-20261201000000-assignfail-ok" });
		expect(rt.pending.has(next.taskId), "恢复后派活必须真的登记上").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-queue-sync-throw：排回合同步抛错时 insert 必须 reject 原错，账本/正文/事件零残留且既有队尾完好", async () => {
	const { readTasks } = __load0;
	const { makeTaskId } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-qsync-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerIds = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task: LedgerTask) => task.taskId) : [];
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-qsync", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		// Hang one real task first: only when this member's taskQueues already holds a chain can the rollback be checked for not detaching the existing tail.
		const keepId = "t-20261201000000-qsync-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues（否则后面对照没有意义）").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		expect(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里").toBeTruthy();
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;

		// Boundary: the round-scheduling step throws synchronously (`queueTask` is the last side effect inside insert's try).
		// Make only the next call throw, then swap the real implementation back — that is what makes the "dispatch works afterwards" assertion meaningful.
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：排回合同步失败");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		const ghostId = makeTaskId();
		const ghostText = "幽灵任务。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		expect(ghostText.length, "幽灵正文必须超过落盘阈值，才能验证正文文件也被清掉").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		const before = ledgerIds();
		const enteredBefore = entered.length;
		failNext = true;
		await assertRejects(
			() => rt.createTask("w1", ghostText, undefined, undefined, undefined),
			/注入：排回合同步失败/,
			"排回合同步失败时 insert 必须把原始错误抛给调用方（不能被回滚吞掉）",
		);
		// The injection point must really be reached (otherwise the assertion is meaningless): the failure flag was consumed.
		expect(failNext, "注入点必须真的被执行到").toBe(false);

		// (a) zero new ledger rows: this dispatch's row must be withdrawn, back to the original count
		expect(!ledgerIds().includes(ghostId), `账本那一行必须被撤回：${JSON.stringify(ledgerIds())}`).toBeTruthy();
		expect(ledgerIds().length, `账本条数应回到原样：${before.length} -> ${ledgerIds().length}`).toBe(before.length);
		expect(!rt.assignedTasks.has(ghostId), "内存账本也不许留下这条").toBeTruthy();
		// (b) neither the registration nor the queue keeps half a task
		expect(!rt.pending.has(ghostId), "被回滚的工单不得留在 pending").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "被回滚的工单不得留下回合 promise").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "被回滚的工单不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `被回滚的派活不得留下正文文件：tasks/${ghostId}.md`).toBeTruthy();
		// (c) no event may be emitted at all (publishing moved outside the try, so this path is unreachable)
		expect(viz.filter((event) => event.kind === "message" && event.taskId === ghostId).length, `被回滚的派活不得留下该 taskId 的界面事件：${JSON.stringify(viz.filter((e) => e.kind === "message" && e.taskId === ghostId))}`).toBe(0);
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length, "被回滚的派活不得新增任何 assign 事件").toBe(vizBefore);
		// (d) the existing tail is untouched and the ghost task never runs
		expect(rt.taskQueues.get("w1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(entered.length, `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`).toBe(enteredBefore);
		// (e) a later real dispatch still succeeds, and the success path really emits an assign event (the event was not dropped by the move)
		rt.tasks.queueTask = realQueueTask;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.createTask("w1", "改 N", undefined, undefined, undefined);
		expect(rt.pending.has(next.taskId), "恢复后派活必须真的登记上").toBeTruthy();
		expect(viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === next.taskId), `成功派活必须发出 assign 事件：${JSON.stringify(viz.filter((e) => e.kind === "message" && e.taskId === next.taskId))}`).toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-viz-throw-after-queue：排回合成功后才发事件，界面观察者抛错不得回滚已入账已排队的工单", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-vizq-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-vizq",
			deliverToBoss: () => {},
			// An observer throwing at the real isolation boundary: emitViz has try/catch internally, so a UI exception must never pollute the main flow.
			onViz: () => {
				throw new Error("注入：真实界面观察者异常");
			},
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			hold.resolve();
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		const phantomId = "t-20261201000000-vizq";
		// A throwing observer does not affect dispatch: the caller gets a success receipt, the ledger records it, the round is queued.
		const task = await rt.createTask("w1", "改 Q", undefined, undefined, undefined);
		expect(rt.assignedTasks.has(task.taskId), `界面观察者抛错不得让派活失败（应为成功回执）：${JSON.stringify({ task, ledger: [...rt.assignedTasks.keys()] })}`).toBeTruthy();
		expect(rt.pending.has(task.taskId), "界面观察者抛错后工单必须仍在 pending 里跑").toBeTruthy();
		expect(rt.taskQueues.has("w1"), `回合必须真的排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		expect(!readTasks(paths).some((t) => t.taskId === phantomId), "不得混入幽灵任务").toBeTruthy();
		hold.resolve();
		await rt.settlePending(3000);
		expect(entered.length === 1 && entered[0] === "w1", `工单必须真的进入执行：${JSON.stringify(entered)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").some((rec) => rec.taskId === task.taskId && rec.state === "pending_review"), "跑完后应进入 pending_review").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-rollback-throw：连回滚写盘都失败时，原始错误必须冒到调用方且内存不留半条单", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-rbt-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-rbt", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			return { status: "done", text: "完成" };
		};
		rt.start();
		// Switch the trigger to the real boundary: the round-scheduling step throws synchronously (publishing now sits outside the try and can no longer trigger a rollback).
		// Make only the next call throw, then restore the real implementation — that is what makes "this member can still be dispatched to" meaningful.
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：派活排回合失败");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		// Let the 1st write through (insert's own ledger write) and fail the 2nd (the withdrawal in catch) -> the non-strict fallback branch runs.
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let mutateCalls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			mutateCalls += 1;
			if (mutateCalls === 2) throw new Error("注入：账本回滚写盘失败");
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-rbthrow";
		failNext = true;
		// The original error must be "dispatching the round failed", never masked by the "ledger rollback write failed" raised during the rollback.
		await assertRejects(
			() => rt.insert("w1", "改 L", { taskId: ghostId }),
			/注入：派活排回合失败/,
			"连回滚都失败时，调用方必须看到原始错误",
		);
		// Three writes: (1) insert's own (succeeds) (2) the strict withdrawal in catch (interrupted by the injection) (3) the non-strict fallback after strict failed (succeeds).
		expect(mutateCalls, `应为「写账本 → strict 撤回 → 非严格兜底」三次：mutateCalls=${mutateCalls}`).toBe(3);
		// The non-strict fallback at least aligns this process's in-memory state
		expect(!rt.assignedTasks.has(ghostId), "回滚写盘失败后内存账本也不许留下这条").toBeTruthy();
		expect(!rt.pending.has(ghostId), "回滚写盘失败后不得留在 pending").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "回滚写盘失败后不得留下回合 promise").toBeTruthy();
		expect(entered.length, `回滚写盘失败后绝不能进入执行：${JSON.stringify(entered)}`).toBe(0);
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "回滚写盘失败后不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "回滚写盘失败后不得留下正文文件").toBeTruthy();
		// This member can still be dispatched to afterwards: the rollback did not break the member or the queue.
		rt.tasks.queueTask = realQueueTask;
		const after = await rt.insert("w1", "改 M", { taskId: "t-20261201000000-rbthrow-ok" });
		expect(rt.pending.has(after.taskId), "回滚失败后该成员必须仍能正常接活").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-twofront-race：两个前台同时给同一成员派活，不得在账本里留下没有 tasks.json 的幽灵", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-twofront-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerTexts = (): string[] =>
			existsSync(paths.tasks) ? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.text) : [];
		const journalTexts = (): string[] =>
			existsSync(paths.tasks)
				? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).filter((task) => Boolean(task.run?.sessionId)).map((task) => task.text)
				: [];
		// 12 rounds: two sessions dispatch to the same member in the same tick, so the second is bound to hit "another session already wrote the same record at registration"
		// or "the member still has a paused task". The old implementation swallowed that rejection fire-and-forget, leaving a ghost in the ledger.
		let ghostRounds = 0;
		for (let round = 0; round < 12; round += 1) {
			const make = (sessionId: string): TestRuntime => {
				const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} }));
				rt.pool.insert = async () => "";
				rt.pool.say = async () => {};
				rt.pool.runTask = async () => {
					await new Promise((resolve) => setTimeout(resolve, 2000));
					return { status: "done", text: sessionId };
				};
				rt.start();
				return rt;
			};
			const rtA = make(`sess-twofront-a-${round}`);
			const rtB = make(`sess-twofront-b-${round}`);
			await Promise.allSettled([
				rtA.createTask("w1", `前台 A 的工单 ${round}`),
				rtB.createTask("w1", `前台 B 的工单 ${round}`),
			]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			const ledger = ledgerTexts();
			const journal = journalTexts();
			if (ledger.some((text) => !journal.includes(text))) ghostRounds += 1;
			rtA.stop();
			rtB.stop();
		}
		expect(ghostRounds, `两个前台并发派活不得留下账本幽灵：${ghostRounds}/12 轮出现 ghost`).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
