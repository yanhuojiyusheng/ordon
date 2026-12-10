import { expect, it, type TestContext } from "vitest";
import { buildSampleTeam, deferred, drainPending, initGitRepo, root, rtOf, typeScriptStripUnsupported, type TestRuntime } from "./_task-model-fixture.ts";
import * as hostModule from "../../src/rack/host.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";

import { spawn, } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/rack-strip-types：src/rack/rack.ts 在 Node --experimental-strip-types 模式下能直接启动并应答 hello", async (ctx: TestContext) => {
	// A distribution Node without erase support: this is not a regression, the environment simply cannot run it, so it counts as a formal skip instead of reddening the whole domain.
	const unsupportedReason = typeScriptStripUnsupported();
	if (unsupportedReason) ctx.skip(`本机 Node ${process.version} ${unsupportedReason}，直跑源码 rack 必然失败`);
	const child = spawn(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")],
		{ cwd: root, stdio: ["pipe", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	try {
		const reply = await new Promise<{ ok?: boolean; data?: { pid?: number } }>((resolve, reject) => {
			let buf = "";
			const timer = setTimeout(() => reject(new Error(`rack hello timeout; stderr=${stderr}`)), 10_000);
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk) => {
				buf += chunk;
				const idx = buf.indexOf("\n");
				if (idx >= 0) {
					clearTimeout(timer);
					try { resolve(JSON.parse(buf.slice(0, idx))); } catch (err) { reject(err); }
				}
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				reject(new Error(`rack exited early (code=${code}, signal=${signal}); stderr=${stderr}`));
			});
			child.stdin.write(`${JSON.stringify({ id: "h1", type: "hello" })}\n`);
		});
		expect(reply.ok === true && typeof reply.data?.pid === "number", `rack hello 应返回有效 pid：${JSON.stringify(reply)}`).toBeTruthy();
	} finally {
		child.kill("SIGTERM");
	}
});

it("task-model/bug1-cancel-abort：finish_task(cancelled) 立即中止后台回合、触发 Rack abort 并释放主目录写锁", async () => {
	// 1) Test RackPool.runTask directly: signal.abort() during the wait must release it at once and call abort(name).
	const dirPool = mkdtempSync(join(tmpdir(), "steward-bug1-pool-"));
	const pool = new hostModule.RackPool({ cwd: dirPool, rackSize: 2, sessionsDir: join(dirPool, "sessions") });
	try {
		const abortedMembers: string[] = [];
		pool.ensureMember = (async () => ({ name: "rack-1", send: async () => ({}) })) as unknown as typeof pool.ensureMember;
		pool.abort = async (name) => { abortedMembers.push(name); };
		const ctrl = new AbortController();
		const running = pool.runTask("w1", "长时间任务", 60_000, ctrl.signal);
		await new Promise((resolve) => setTimeout(resolve, 15));
		ctrl.abort();
		const outcome = await running;
		expect(outcome.status === "failed" && outcome.error === "cancelled", `AbortSignal 应立刻以 cancelled 结束 runTask：${JSON.stringify(outcome)}`).toBeTruthy();
		expect(abortedMembers.includes("w1"), `runTask 中止时必须调用 pool.abort(w1)：${JSON.stringify(abortedMembers)}`).toBeTruthy();
	} finally {
		pool.shutdown();
		rmSync(dirPool, { recursive: true, force: true });
	}

	// 2) End-to-end runtime: after cancelling a main-directory write task the member round ends immediately and later writers are no longer stuck on the main-directory write lock.
	const dir = initGitRepo("steward-bug1-rt-");
	try {
		buildSampleTeam(dir);
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const enteredW1 = deferred<void>();
		const enteredW2 = deferred<void>();
		const abortCalls: string[] = [];
		runtime.pool.abort = async (name) => { abortCalls.push(name); };
		runtime.pool.insert = async () => "";
		runtime.pool.say = async () => {};
		runtime.pool.runTask = async (name, _text, _timeout, signal) => {
			if (name === "w1") {
				enteredW1.resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			enteredW2.resolve();
			return { status: "done", text: "w2 已完成" };
		};

		const t1 = await runtime.createTask("w1", "主目录长写任务");
		await enteredW1.promise;
		expect(runtime.tracker.get("w1")?.state, "w1 应正在主目录运行").toBe("running");

		const cancelled = await runtime.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "取消不再需要" });
		expect(cancelled.ok, `finishTask(cancelled) 应成功：${JSON.stringify(cancelled)}`).toBeTruthy();
		expect(abortCalls.includes("w1"), "取消在跑任务必须显式调用 pool.abort(w1)").toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, `取消返回时 w1 应已退出 running，实际 ${runtime.tracker.get("w1")?.state}`).toBe("idle");

		// The main-directory write lock is released: dispatching a main-directory write task to w2 must start at once and never deadlock.
		await runtime.createTask("w2", "接棒写主目录");
		const w2Started = await Promise.race([
			enteredW2.promise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(w2Started, "取消 w1 后主目录写锁必须释放，w2 应立即开工").toBeTruthy();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug2-worktree-rework：隔离任务被 talk 打回返工时重新切回原 worktree，绝不写进主目录", async () => {
	const dir = initGitRepo("steward-bug2-wt-");
	try {
		buildSampleTeam(dir);
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const observedDirs: Array<{ round: number; memberDir: string | undefined; prompt: string }> = [];
		const reworkDone = deferred<void>();
		let round = 0;
		runtime.pool.runTask = async (name, prompt) => {
			round += 1;
			const memberDir = runtime.pool.memberDir(name);
			observedDirs.push({ round, memberDir, prompt });
			const targetDir = memberDir ?? dir;
			if (round === 1) {
				writeFileSync(join(targetDir, "round1.txt"), "v1\n", "utf8");
				return { status: "done", text: "首轮完成" };
			}
			writeFileSync(join(targetDir, "round2.txt"), "v2\n", "utf8");
			reworkDone.resolve();
			return { status: "done", text: "返工完成" };
		};

		// First round runs isolated
		const t1 = await runtime.createTask("w1", "隔离修改功能", undefined, undefined, { isolate: true });
		await runtime.settlePending(3000);
		const wt = runtime.worktreeOf(t1.taskId);
		expect(wt && observedDirs[0]?.memberDir === wt!.path, `首轮应在 worktree 执行：${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(runtime.pool.memberDir("w1"), "首轮结束后应复位主目录以便 boss 检查").toBe(undefined);
		expect(existsSync(join(wt!.path, "round1.txt")) && !existsSync(join(dir, "round1.txt")), "首轮改动只在 worktree").toBeTruthy();

		// The supervisor explicitly reworks it through rework_task
		const talked = await runtime.reworkTask("boss", t1.taskId, "请补写 round2.txt");
		expect(talked.ok, `rework_task 打回应成功：${talked.message}`).toBeTruthy();
		await reworkDone.promise;
		await runtime.settlePending(3000);

		expect(observedDirs.length === 2 && observedDirs[1]?.memberDir === wt!.path, `返工必须切回原 worktree 执行，实际：${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(existsSync(join(wt!.path, "round2.txt")), "返工改动必须落在原 worktree 内").toBeTruthy();
		expect(!existsSync(join(dir, "round2.txt")), "返工改动绝不能写进主目录").toBeTruthy();
		expect(runtime.pool.memberDir("w1"), "返工结束后应再次释放 worktree 锁以便合并").toBe(undefined);

		const merged = runtime.mergeWorktree(t1.taskId);
		expect(merged.ok, `返工完成后应可正常合并 worktree：${merged.message}`).toBeTruthy();
		expect(existsSync(join(dir, "round1.txt")) && existsSync(join(dir, "round2.txt")), "合并后主目录应包含首轮与返工全部改动").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug3-restart-pending-review：待验收任务持久落盘，重开同一会话后仍可 finish_task 结单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug3-restart-"));
	try {
		buildSampleTeam(dir);
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} }));
		rt1.pool.runTask = async () => ({ status: "done", text: "结论：已修完等待验收" });
		const t1 = await rt1.createTask("w1", "修复接口边界");
		await rt1.settlePending(2000);
		expect(existsSync(t1.reportPath!), "首轮完成应写出报告文件").toBeTruthy();
		expect(rt1.assignedTasksOf("w1")[0]?.state, "首轮完成应进入 pending_review").toBe("pending_review");
		await rt1.stopAndWait();

		// Simulate restarting the same session: a brand-new StewardRuntime instance.
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} }));
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		const restored = rt2.assignedTasksOf("w1");
		expect(restored.length === 1 && restored[0]?.taskId === t1.taskId && restored[0]?.state === "pending_review", `重启后应恢复 pending_review 任务：${JSON.stringify(restored)}`).toBeTruthy();
		expect(rt2.memberContextOf("w1")?.state?.includes(t1.taskId), "重启后成员状态块仍应展示待验收任务").toBeTruthy();

		const fin = await rt2.finishTask("boss", t1.taskId, { outcome: "done", summary: "重启后验收通过" });
		expect(fin.ok, `重启后应可正常 finish_task 结单：${JSON.stringify(fin)}`).toBeTruthy();
		expect(rt2.assignedTasksOf("w1").length, "结单后内存账本应清除该任务").toBe(0);
		await rt2.stopAndWait();

		// Restart again: a closed task must not come back to life.
		const rt3: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} }));
		expect(rt3.assignedTasksOf("w1").length, "结单后再次重启不应复活已结单任务").toBe(0);
		rt3.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug4-concurrent-reviewer：忙碌审查员的第二条并行任务纳入 pending/wait/重载与兜底回执", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-bug4-conc-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const holdR1 = deferred<void>();
		const enteredR1 = deferred<void>();
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug4", deliverToBoss: (text: string) => {
			bossMsgs.push(text);
		} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// A piggyback task (t2 inserted while r1 was busy) has no output of its own, so it now continues as an independent round:
		// round 0 is t1's turn and round 1 is t2's own, so the two bodies must differ for attribution to be recognizable.
		const roundTexts: [string, string] = ["结论：主任务 A 自己的正文", "结论：搭乘任务 B 续跑后的正文"];
		let rounds = 0;
		rt.pool.runTask = async () => {
			const index = rounds;
			rounds += 1;
			if (index === 0) enteredR1.resolve();
			await holdR1.promise;
			return { status: "done", text: roundTexts[Math.min(index, roundTexts.length - 1)] ?? "" };
		};

		const t1 = await rt.createTask("r1", "审查模块 A");
		await enteredR1.promise;
		// Dispatch a second task t2 while r1 is busy (taking the concurrentNonWrite branch).
		const t2 = await rt.createTask("r1", "审查模块 B");

		// 1) wait(mode="all") must track both t1 and t2, never skipping the second.
		const barrier = rt.armWaitBarrier("boss", { mode: "all", tasks: [t1.taskId, t2.taskId] });
		expect(barrier.armed && barrier.tracking.includes(t1.taskId) && barrier.tracking.includes(t2.taskId), `wait 屏障必须包含两条并行任务：${JSON.stringify(barrier)}`).toBeTruthy();

		// 2) The reload snapshot and the on-disk tasks.json must both contain t2.
		const reloadIds = rt.snapshotReloadTasks().map((item) => item.taskId);
		expect(reloadIds.includes(t1.taskId) && reloadIds.includes(t2.taskId), `reload 快照应包含两条任务：${JSON.stringify(reloadIds)}`).toBeTruthy();
		const storedIds = readTasks(paths).map((item) => item.taskId);
		expect(storedIds.includes(t1.taskId) && storedIds.includes(t2.taskId), `tasks.json 应持久化第二条并行任务：${JSON.stringify(storedIds)}`).toBeTruthy();

		// 3) A third piggyback task submits its own body with report(done) inside the turn: `deliverReport` removes it from
		//    concurrentTasks + pending right there => the piggyback loop at the end of the main turn never sees it at all.
		//    So S3 ("an already-reported piggyback task does not run another round") is unreachable, and the product adds no branch for it (only observation here).
		const t3 = await rt.createTask("r1", "审查模块 C");
		rt.start();
		rt.pool.eventHandlers[0]?.("r1", {
			kind: "report",
			generation: 1,
			taskId: t3.taskId,
			reportKind: "done",
			escalate: false,
			text: "结论：C 自己的交付正文",
		});
		expect(!rt.concurrentTasks.has(t3.taskId), "已 report(done) 的搭乘单必须当场摘出 concurrentTasks").toBeTruthy();
		expect(!rt.pending.has(t3.taskId), "已 report(done) 的搭乘单必须当场摘出 pending").toBeTruthy();

		// 4) When the reviewer ends the turn naturally without calling report(done), t2 must continue one round by itself and produce a report **of its own**.
		holdR1.resolve();
		expect((await drainPending(rt)), `续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`).toBe(0);
		expect(existsSync(t1.reportPath!) && existsSync(t2.reportPath!), "两条任务均应生成报告文件").toBeTruthy();
		const reportA = readFileSync(t1.reportPath!, "utf8");
		const reportB = readFileSync(t2.reportPath!, "utf8");
		expect(reportA.includes(roundTexts[0]), `A 的报告应含 A 自己那一轮的正文：${reportA.slice(0, 200)}`).toBeTruthy();
		expect(reportB.includes(roundTexts[1]), `B 的报告应含 B 续跑那一轮的正文：${reportB.slice(0, 200)}`).toBeTruthy();
		expect(!reportB.includes(roundTexts[0]), "搭乘单的报告不得复制主回合正文").toBeTruthy();
		expect(reportA, "主单与搭乘单的报告正文不得逐字节相同").not.toBe(reportB);
		expect(rounds, `搭乘单必须续跑一轮（runTask 共 2 次），实际 ${rounds}`).toBe(2);
		expect(rt.assignedTasksOf("r1").every((item) => item.state === "pending_review"), `两条任务均应进入 pending_review：${JSON.stringify(rt.assignedTasksOf("r1"))}`).toBeTruthy();
		const allBossText = bossMsgs.join("\n");
		expect(allBossText.includes(t1.taskId) && allBossText.includes(t2.taskId), `boss 应收到包含两条任务的回执：${allBossText}`).toBeTruthy();
		expect(allBossText.includes(roundTexts[0]) && allBossText.includes(roundTexts[1]), `两条回执正文应各不相同：${allBossText}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug5-finish-before-turn-end：原回合结束前已验收结单时，事后普通回复不得覆写报告或补发重复回执", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug5-finish-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const entered = deferred<void>();
		const holdTurn = deferred<void>();
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug5", deliverToBoss: (text: string) => {
			bossMsgs.push(text);
		} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await holdTurn.promise;
			return { status: "done", text: "好的，已提交完毕，请查收" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "修复主题切换闪烁");
		await entered.promise;

		// 1) The member submits its formal delivered body with report(done) inside the turn.
		handler?.("w1", {
			kind: "report",
			generation: 1,
			taskId: t1.taskId,
			reportKind: "done",
			escalate: false,
			text: "正式交付正文：已修复 palette 缓存失效问题并补齐单测",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const msgCountBeforeFinish = bossMsgs.length;

		// 2) The supervisor calls finish_task(done) to accept and close it before the original turn has exited.
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "验收通过，改动准确" });
		expect(fin.ok, `提前结单应成功：${JSON.stringify(fin)}`).toBeTruthy();

		// 3) The original turn then ends naturally, returning a plain wrap-up line.
		holdTurn.resolve();
		await rt.settlePending(2000);

		const reportBody = readFileSync(t1.reportPath!, "utf8");
		expect(reportBody.includes("正式交付正文：已修复 palette 缓存失效问题") && reportBody.includes("验收通过，改动准确"), `报告应保留正式交付正文与验收摘要：\n${reportBody}`).toBeTruthy();
		expect(!reportBody.includes("好的，已提交完毕，请查收"), `原回合末尾普通回复不得覆写已验收报告：\n${reportBody}`).toBeTruthy();
		expect(bossMsgs.length, `已验收任务不得在原回合结束时补发重复回执：${JSON.stringify(bossMsgs.slice(msgCountBeforeFinish))}`).toBe(msgCountBeforeFinish);
		expect(rt.tracker.get("w1")?.state, `原回合结束后成员应回到 idle，实际 ${rt.tracker.get("w1")?.state}`).toBe("idle");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug6-lock-conflict-mainwriter：prepareTaskWorkspace 账本更新抛错时自动回滚内存主目录写锁，不卡死后续写任务", async () => {
	const dir = initGitRepo("steward-bug6-lock-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug6", deliverToBoss: () => {} }));
		const enteredW2 = deferred<void>();
		rt.pool.runTask = async (name) => {
			if (name === "w2") enteredW2.resolve();
			return { status: "done", text: `${name} done` };
		};

		// Dispatch to w1: right after acceptTask has written tasks.json, break it into invalid JSON
		// so prepareTaskWorkspace throws when it calls updateTasks after acquiring the mainWriter lock.
		const t1 = await rt.createTask("w1", "首单主目录写任务");
		writeFileSync(paths.tasks, "{corrupt-json", "utf8");
		await rt.settlePending(2000);
		// A corrupt ledger read => this delivery is not settled: not one byte of the formal report is written (an unsettled turn must no longer overwrite an existing report);
		// what this case really guards is the mainWriter rollback below.
		expect(!existsSync(t1.reportPath!), "账本读坏时本轮不得写正式报告（未结算）").toBeTruthy();

		// Restore tasks.json and dispatch to w2 at once: without the mainWriter rollback, w2 would deadlock forever.
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [] }), "utf8");
		await rt.createTask("w2", "第二单主目录写任务");
		const w2Started = await Promise.race([
			enteredW2.promise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(w2Started, "前单账本更新抛错后必须释放 mainWriter，后续主目录写任务不能卡死").toBeTruthy();
		await rt.settlePending(2000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/bug7-stop-clears-tasks：/steward stop 清除已取消的 active/queued 任务并重锚 [TASKS]，同时保留已交卷的 pending_review", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug7-stop-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-bug7", deliverToBoss: () => {} }));
		const pushed: Array<{ name: string; state: string }> = [];
		const origSetContext = rt.pool.setContext.bind(rt.pool);
		rt.pool.setContext = async (name, ctx) => {
			pushed.push({ name, state: ctx?.state ?? "" });
			return origSetContext(name, ctx);
		};
		rt.pool.abort = async () => {};

		let blockNext = false;
		const entered = deferred<string>();
		rt.pool.runTask = async (name, _text, _timeout, signal) => {
			if (!blockNext) return { status: "done", text: "已交卷待验收" };
			entered.resolve(name);
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "cancelled" };
		};

		// 1) w1 first completes one task t0 (entering pending_review).
		const t0 = await rt.createTask("w1", "已完工等待验收的任务");
		await rt.settlePending(2000);
		expect(rt.assignedTasksOf("w1")[0]?.state, "t0 应处于 pending_review").toBe("pending_review");

		// 2) Then dispatch two more to w1 (t1 active + t2 queued) and two to w2 (just active + queued).
		blockNext = true;
		const t1 = await rt.createTask("w1", "正在跑的任务");
		const t2 = await rt.createTask("w1", "排队中的任务");
		const t3 = await rt.createTask("w2", "w2 正在跑");
		const t4 = await rt.createTask("w2", "w2 排队中");
		await entered.promise;

		// 3) stop w1: t1/t2 should be cleared, t0 (pending_review) kept, and w1's [TASKS] re-anchored.
		const stopW1 = await rt.stopWork("w1");
		expect(stopW1.ok, `stop w1 应成功：${stopW1.message}`).toBeTruthy();
		const w1Tasks = rt.assignedTasksOf("w1");
		expect(w1Tasks.length === 1 && w1Tasks[0]?.taskId === t0.taskId && w1Tasks[0]?.state === "pending_review", `stop w1 应只保留 pending_review 的 t0，清除 t1/t2：${JSON.stringify(w1Tasks)}`).toBeTruthy();
		const w1State = rt.memberContextOf("w1")?.state ?? "";
		expect(!w1State.includes(t1.taskId) && !w1State.includes(t2.taskId) && w1State.includes(t0.taskId), `w1 状态块 [TASKS] 不应残留已取消任务：\n${w1State}`).toBeTruthy();

		// 4) stop w2: with no pending_review, the re-anchor should restore "No tasks for now; you may stay idle.".
		const stopW2 = await rt.stopWork("w2");
		expect(stopW2.ok, `stop w2 应成功：${stopW2.message}`).toBeTruthy();
		expect(rt.assignedTasksOf("w2").length, "w2 所有取消任务应清空").toBe(0);
		const w2State = rt.memberContextOf("w2")?.state ?? "";
		expect(!w2State.includes(t3.taskId) && !w2State.includes(t4.taskId) && w2State.includes("No tasks for now; you may stay idle."), `w2 停止后状态块应恢复空闲提示：\n${w2State}`).toBeTruthy();
		expect(pushed.some((p) => p.name === "w2" && p.state.includes("No tasks for now; you may stay idle.")), "stop 应主动重锚并推送最新状态块给成员").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
