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

		// 先建出 worktrees/ 目录，后面「未新建 worktree」的断言才有意义。
		mkdirSync(join(paths.root, "worktrees"), { recursive: true });
		mkdtempSync(join(paths.root, "worktrees", "probe-"));
		const wtBefore = worktrees();

		// 前置：盘上留一条「暂停的当前任务」（不在本运行时 pending 里、代次与成员一致）。
		writeJournal([{ taskId: makeTaskId(), target: "w1", text: "改 A", generation: 1, sessionId: "sess-r1-ghost-async-old", createdAt: Date.now() }]);

		// 注入：第 1 次 hasPausedTask（insert 的预检）放行，第 2 次（registerTask 的校验）拒绝，
		// 复现「预检之后、写 tasks.json 之前被别的会话抢跑」。只换这一处实现，不改生产代码。
		const realHasPausedTask = rt.hasPausedTask.bind(rt);
		let asked = 0;
		rt.hasPausedTask = (target, tasks) => {
			asked += 1;
			return asked === 1 ? false : realHasPausedTask(target, tasks);
		};

		const ghostId = makeTaskId();
		const before = ledger().map((task) => task.taskId);
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;
		// 硬断言：第二轮校验拒绝必须 reject 到调用方，绝不 return 成功形状。
		await assertRejects(() => rt.insert("w1", "改 B", { taskId: ghostId }), /still has a paused task/);
		expect(asked, `注入应恰好被调用两次（预检 + 校验）：${asked}`).toBe(2);

		// (a) 账本零新增
		const after = ledger().map((task) => task.taskId);
		expect(after.length, `账本条数应不变：${before.length} -> ${after.length}`).toBe(before.length);
		expect(!after.includes(ghostId), `第二轮校验拒绝后账本必须零新增：${JSON.stringify(after)}`).toBeTruthy();
		// (b) 无 pending、无 tasks.json 快照
		expect(!rt.pending.has(ghostId), "被拒工单不得留在 pending 里").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "被拒工单不得留在 tasks.json 里").toBeTruthy();
		// (c) 未新建 worktree
		expect(worktrees().length, `不得为被拒的工单新建 worktree：${JSON.stringify(wtBefore)} -> ${JSON.stringify(worktrees())}`).toBe(wtBefore.length);
		// (d) 超长正文文件不存在（被拒的正文不落盘）
		const longBody = `改 B 超长正文 ${"x".repeat(2000)}`;
		await assertRejects(() => rt.insert("w1", longBody, { taskId: ghostId }), /still has a paused task/);
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `被拒派活不得留下正文文件：tasks/${ghostId}.md`).toBeTruthy();
		// (e) 没有 assign 型 viz 事件
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === ghostId).length, `被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === ghostId))}`).toBe(0);
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length, "被拒派活不得新增任何 assign 事件").toBe(vizBefore);

		// (f) 清掉暂停任务后正常派活仍然成功（不是永久拒绝）
		writeJournal([]);
		rt.reload();
		const ok = await rt.insert("w1", "改 F", { taskId: makeTaskId() });
		await rt.settlePending(3000);
		expect(ledger().some((task) => task.taskId === ok.taskId), `恢复后正常派活必须入账：${ok.taskId}`).toBeTruthy();

		// (g) 保留语义：taskId 已在统一账本里（真在跑），再派 → 拒绝，但账本那条不能被删。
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
	// 挂起回合的放行开关放到 try 外，finally 里才够得着（断言失败也必须放行，否则收尾 settlePending 会卡死）。
	const hold = deferred<void>();
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async-ok", deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// 显式进入信号：`deferred()` 没有 `settled` 字段，只能靠 entered 自报开工。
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
		// 断言通过后再放行挂起回合，否则 settlePending 会等到超时（finally 里还会再放一次，幂等）。
		hold.resolve();
		if (startedInTime) await rt.settlePending(3000);
		expect(rt.assignedTasksOf("w1").some((task) => task.state === "pending_review"), "跑完后应进入 pending_review").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		// 任何断言失败都要先把 runTask 的挂起回合放行，否则收尾的 settlePending 会被卡死。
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

		// 先挂一条真任务在跑：这样 `taskQueues` 里已经有该成员的链，能验证回滚不会把既有队尾一起摘掉。
		const keepId = "t-20261201000000-qorder-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await Promise.race([new Promise((resolve) => setTimeout(resolve, 800)), Promise.resolve()]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues（否则后面对照没有意义）").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		expect(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里").toBeTruthy();

		// 第 1 次账本写入之后，注入失败只作用在下面那次幽灵派活上。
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

		// (a) 本次派活零残留：账本、pending、tasks.json 快照、超长正文
		expect(!ledgerIds().includes(ghostId), `账本不得留下这条：${JSON.stringify(ledgerIds())}`).toBeTruthy();
		expect(ledgerIds().length, `账本条数应回到原样：${before.length} -> ${ledgerIds().length}`).toBe(before.length);
		expect(!rt.pending.has(ghostId), "失败后不得留下已登记的 pending（幽灵）").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "失败后不得留下回合 promise").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "失败后不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "失败后不得留下超长正文文件").toBeTruthy();

		// (b) 任务未启动：pool.runTask 只跑过既有那条
		expect(entered.length === 1 && entered[0] === "w1", `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`).toBeTruthy();

		// (c) 既有队尾不被误伤：队列链还是原来那条，既有任务仍在 pending 里
		expect(rt.taskQueues.get("w1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(rt.pending.has(keep.taskId), "既有任务不得被回滚带走").toBeTruthy();

		// 修好注入后正常派活仍要成功（且不阻塞：insert 立即返回、pending 已登记）。
		rt.tasks.mutateAssignedTasks = realMutate;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "改 N", { taskId: "t-20261201000000-qorder-ok" });
		expect(rt.pending.has(next.taskId), "恢复后派活必须真的登记上").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		// 任何断言失败都要放行挂起回合，否则收尾会卡死。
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

		// 先挂一条真任务，让 taskQueues 里已存在该成员的链（用于验证「不误伤既有队尾」）。
		const keepId = "t-20261201000000-assignfail-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里").toBeTruthy();

		// 账本写入：①insert 自己那次（注入失败）②catch 里的撤回（放行）。
		const real = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let calls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			calls += 1;
			if (calls === 1) throw new Error("账本写失败（注入）");
			return real(mutate, options);
		};
		const ghostId = "t-20261201000000-assignfail";
		// 用超长正文触发 `tasks/<id>.md` 落盘，验证回滚把正文也清掉。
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
		// 任务未启动：pool.runTask 只在既有那条上跑过
		expect(entered.length, `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`).toBe(enteredBefore);
		// 不误伤既有队尾
		expect(rt.taskQueues.get("w1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(rt.pending.has(keep.taskId), "既有任务不得被回滚带走").toBeTruthy();

		// 修好注入后正常派活仍成功。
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

		// 先挂一条真任务在跑：让该成员的 taskQueues 里已有链，才能验证回滚不会摘掉既有队尾。
		const keepId = "t-20261201000000-qsync-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues（否则后面对照没有意义）").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		expect(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里").toBeTruthy();
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;

		// 边界：排回合这一步同步抛错（`queueTask` 是 insert 的 try 里最后一个副作用）。
		// 只让下一次调用抛，之后换回真实实现 —— 这样「之后可以派活」的断言才有意义。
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
		// 注入点必须真的被执行到（否则这条断言没有意义）：失败标志被消费掉了。
		expect(failNext, "注入点必须真的被执行到").toBe(false);

		// (a) 账本零新增：本次派活那一行必须撤回，条数回到原样
		expect(!ledgerIds().includes(ghostId), `账本那一行必须被撤回：${JSON.stringify(ledgerIds())}`).toBeTruthy();
		expect(ledgerIds().length, `账本条数应回到原样：${before.length} -> ${ledgerIds().length}`).toBe(before.length);
		expect(!rt.assignedTasks.has(ghostId), "内存账本也不许留下这条").toBeTruthy();
		// (b) 登记与队列不留半条单
		expect(!rt.pending.has(ghostId), "被回滚的工单不得留在 pending").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "被回滚的工单不得留下回合 promise").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "被回滚的工单不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `被回滚的派活不得留下正文文件：tasks/${ghostId}.md`).toBeTruthy();
		// (c) 事件必须一个都没发（发布已挪到 try 之外，这里根本走不到）
		expect(viz.filter((event) => event.kind === "message" && event.taskId === ghostId).length, `被回滚的派活不得留下该 taskId 的界面事件：${JSON.stringify(viz.filter((e) => e.kind === "message" && e.taskId === ghostId))}`).toBe(0);
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length, "被回滚的派活不得新增任何 assign 事件").toBe(vizBefore);
		// (d) 既有队尾不被误伤，幽灵任务绝不进入执行
		expect(rt.taskQueues.get("w1"), "回滚不得摘掉该成员既有的队尾").toBe(chainBefore);
		expect(entered.length, `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`).toBe(enteredBefore);
		// (e) 之后的真实派活仍成功，且成功路径确实会发 assign 事件（事件没被挪丢）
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
			// 真实隔离边界的观察者异常：emitViz 内部有 try/catch，界面异常绝不能污染主流程。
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
		// 观察者抛错不影响派活：调用方拿到成功回执，账本入账，回合已排上。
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
		// 触发点换成真实边界：排回合这一步同步抛错（事件发布已经挪到 try 之外，不再能触发回滚）。
		// 只让下一次调用抛，之后恢复真实实现 —— 这样「之后该成员还能正常派活」的断言才有意义。
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：派活排回合失败");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		// 第 1 次（insert 自己那次账本写入）放行，第 2 次（catch 里的撤回）失败 → 走非严格兜底分支。
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let mutateCalls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			mutateCalls += 1;
			if (mutateCalls === 2) throw new Error("注入：账本回滚写盘失败");
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-rbthrow";
		failNext = true;
		// 原始错误必须是「派活排回合失败」，不能被回滚时抛出的「账本回滚写盘失败」盖住。
		await assertRejects(
			() => rt.insert("w1", "改 L", { taskId: ghostId }),
			/注入：派活排回合失败/,
			"连回滚都失败时，调用方必须看到原始错误",
		);
		// 三次：①insert 自己那次（成功）②catch 里的 strict 撤回（被注入打断）③strict 失败后的非严格兜底（成功）。
		expect(mutateCalls, `应为「写账本 → strict 撤回 → 非严格兜底」三次：mutateCalls=${mutateCalls}`).toBe(3);
		// 非严格兜底至少把本进程内存态对齐
		expect(!rt.assignedTasks.has(ghostId), "回滚写盘失败后内存账本也不许留下这条").toBeTruthy();
		expect(!rt.pending.has(ghostId), "回滚写盘失败后不得留在 pending").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "回滚写盘失败后不得留下回合 promise").toBeTruthy();
		expect(entered.length, `回滚写盘失败后绝不能进入执行：${JSON.stringify(entered)}`).toBe(0);
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "回滚写盘失败后不得留在 tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "回滚写盘失败后不得留下正文文件").toBeTruthy();
		// 之后该成员还能正常派活：回滚没有把成员或队列搞坏。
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
		// 12 轮：两个会话在同一 tick 向同一成员派活，第二个必然撞上「登记时发现另一会话已写了同一条记录」
		// 或「成员还有暂停任务」的拒绝。旧实现里这条拒绝被 fire-and-forget 吞掉，账本里留下幽灵。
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
