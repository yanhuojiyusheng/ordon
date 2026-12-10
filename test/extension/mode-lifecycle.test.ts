import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/retention.ts";
import * as __load4 from "../../src/extension/steward.ts";
import * as __load2 from "../../src/tools/boss/pause.ts";
import * as __load3 from "../../src/tools/boss/resume.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { ContextSync, MemberMessage, NoticeRecord, PhaseCall, RunRecord, TOOL_CTX, deferred, errorMessage, hireStaff, internals, mustOwn, taskInternals, toolText, type WaitSignal } from "./_receipt-fixture.ts";
import type { ReloadTask } from "../../src/workflow/runtime-types.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";


it("pause / resume：暂停保存任务与 worktree 状态、不动 idle；恢复重锚状态块唤醒原工作成员，idle 保持 idle", async () => {
	const { execFileSync } = await import("node:child_process");
	const { LiveContext, STEWARD_CONTEXT_TYPE } = __load0;
	const { readTasks } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-resume-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "a.txt"), "init\n", "utf8");
		execFileSync("git", ["add", "a.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "r1", codename: "阿审", role: "reviewer", department: "core" },
			{ name: "w2", codename: "阿闲", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-pause-1", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const abortedMembers: string[] = [];
		const contextSyncs: ContextSync[] = [];
		const runCalls: RunRecord[] = [];
		const insertCalls: MemberMessage[] = [];
		const liveByMember = new Map();
		const appliedMessagesByMember = new Map();
		let phase = "first";
		const firstStarted = { w1: deferred(), r1: deferred() };
		const resumeGates = { w1: deferred(), r1: deferred() };

		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async (name) => {
			abortedMembers.push(name);
		};
		runtime.pool.setContext = async (name, ctx) => {
			contextSyncs.push({ name, ctx });
		};
		runtime.pool.insert = async (name, text) => {
			insertCalls.push({ name, text });
			return "";
		};
		runtime.pool.runTask = async (name, prompt, _timeout, signal) => {
			runCalls.push({ phase, name, prompt });
			// 模拟 rack 侧 LiveContext：每次 run 把最新 context 块应用到历史消息，验证旧块被清除、新块锚在尾部。
			const latestCtx = [...contextSyncs].reverse().find((item) => item.name === name)?.ctx ?? null;
			const live = liveByMember.get(name) ?? new LiveContext();
			liveByMember.set(name, live);
			const baseHistory = phase === "first"
				? [{ role: "user", content: prompt }]
				: [
					{ role: "user", content: "old turn" },
					{ role: "assistant", content: "working..." },
					{ role: "user", content: prompt },
				];
			const applied = live.apply(name, baseHistory, latestCtx);
			appliedMessagesByMember.set(`${phase}:${name}`, applied);

			if (phase === "first") {
				mustOwn(firstStarted, name, "成员起跑信号").resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			await mustOwn(resumeGates, name, "成员恢复闸门").promise;
			return { status: "done", text: `${name} 恢复后完工` };
		};

		const t1 = await runtime.createTask("w1", "在 worktree 里改造模块", undefined, undefined, { isolate: true });
		const t2 = await runtime.createTask("r1", "审查核心接口");
		await Promise.all([firstStarted.w1.promise, firstStarted.r1.promise]);

		const wtBefore = runtime.worktreeOf(t1.taskId);
		if (!wtBefore) throw new Error("暂停前应已创建 w1 的隔离 worktree");
		expect(wtBefore && existsSync(wtBefore.path), "暂停前应已创建 w1 的隔离 worktree").toBeTruthy();
		expect(runtime.tracker.get("w2")?.state, "前置条件：w2 应为 idle").toBe("idle");
		const bossBefore = runtime.stewardState();

		// 1) 调用 pauseWork：暂停 w1 与 r1，不动 w2，保留 tasks.json / assigned-tasks.json / worktree。
		const paused = await runtime.pauseWork("临时切换事务");
		expect(paused.ok && runtime.isPaused, `pauseWork 应成功进入暂停态：${JSON.stringify(paused)}`).toBeTruthy();
		expect(paused.pausedTasks, `应保存 2 条在途任务，实际 ${paused.pausedTasks}`).toBe(2);
		expect(paused.pausedMembers.includes("w1") && paused.pausedMembers.includes("r1") && !paused.pausedMembers.includes("w2"), `pausedMembers 应仅含原工作成员，不含 idle 的 w2：${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(!abortedMembers.includes("w2"), `不应 abort 空闲成员 w2：${JSON.stringify(abortedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, `w1 应标为 interrupted，实际 ${runtime.tracker.get("w1")?.state}`).toBe("interrupted");
		expect(runtime.tracker.get("r1")?.state, `r1 应标为 interrupted，实际 ${runtime.tracker.get("r1")?.state}`).toBe("interrupted");
		expect(runtime.tracker.get("w2")?.state, `idle 成员 w2 应保持 idle，实际 ${runtime.tracker.get("w2")?.state}`).toBe("idle");
		expect(existsSync(wtBefore.path), "暂停后原 worktree 现场必须完整保留").toBeTruthy();
		const diskTasks = readTasks(paths);
		expect(diskTasks.length === 2 && diskTasks.some((t) => t.taskId === t1.taskId) && diskTasks.some((t) => t.taskId === t2.taskId), `暂停后 tasks.json 必须保留原 2 条任务，实际 ${JSON.stringify(diskTasks.map((t) => t.taskId))}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w1").length === 1 && runtime.assignedTasksOf("r1").length === 1, "暂停后任务账本必须保留").toBeTruthy();

		// 暂停期间：禁止派活、禁止向成员 talk、禁止 wait；Boss 状态块切到 paused scope。
		let createBlocked = false;
		try {
			await runtime.createTask("w2", "暂停期间派活");
		} catch (error) {
			createBlocked = errorMessage(error).includes("is paused");
		}
		expect(createBlocked, "暂停期间 createTask 应被拒绝").toBeTruthy();
		const talkBlocked = await runtime.sendTalk("boss", "w2", "暂停期间发消息");
		expect(!talkBlocked.ok && talkBlocked.message.includes("is paused"), `暂停期间 sendTalk 应被拒绝：${JSON.stringify(talkBlocked)}`).toBeTruthy();
		const waitBlocked = runtime.checkBossWait({ mode: "any" }, false);
		expect(!waitBlocked.allowed && waitBlocked.reason.includes("is paused"), `暂停期间 wait 应被拒绝：${JSON.stringify(waitBlocked)}`).toBeTruthy();
		const bossPaused = runtime.stewardState();
		if (!bossPaused) throw new Error("暂停后 boss 状态块应存在");
		expect(bossPaused && bossPaused.state.includes("paused=yes") && bossPaused.lazyScope !== bossBefore?.lazyScope, `暂停后 boss 状态块应标明 paused=yes 并变更 lazyScope：${JSON.stringify(bossPaused)}`).toBeTruthy();

		// 2) 调用 resumeWork：仅唤醒 w1 与 r1（reanchor=true 清除旧块并在尾部重新注入），w2 零唤醒保持 idle。
		phase = "resumed";
		contextSyncs.length = 0;
		runCalls.length = 0;
		insertCalls.length = 0;

		const resumed = await runtime.resumeWork();
		expect(resumed.ok && !runtime.isPaused, `resumeWork 应成功恢复：${JSON.stringify(resumed)}`).toBeTruthy();
		expect(resumed.resumedTasks, `应恢复 2 条任务，实际 ${resumed.resumedTasks}`).toBe(2);
		expect(resumed.resumedMembers.includes("w1") && resumed.resumedMembers.includes("r1") && !resumed.resumedMembers.includes("w2"), `应仅恢复 w1/r1，不唤醒 w2：${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();

		// 等待恢复后的两个任务完成结算。
		resumeGates.w1.resolve();
		resumeGates.r1.resolve();
		await runtime.settlePending(5000);

		expect(runCalls.map((c) => c.name).sort().join(","), `应仅重新跑 r1/w1：${JSON.stringify(runCalls)}`).toBe("r1,w1");
		expect(contextSyncs.some((c) => c.name === "w1" && c.ctx?.reanchor === true) &&
			contextSyncs.some((c) => c.name === "r1" && c.ctx?.reanchor === true), `恢复时应以 reanchor=true 重新注入 w1/r1 的状态块：${JSON.stringify(contextSyncs)}`).toBeTruthy();
		expect(!contextSyncs.some((c) => c.name === "w2" && c.ctx?.reanchor === true), `idle 成员 w2 不应被 reanchor=true 唤醒：${JSON.stringify(contextSyncs)}`).toBeTruthy();
		expect(insertCalls.length, `任务型恢复走 runTask，不应多余 insert：${JSON.stringify(insertCalls)}`).toBe(0);
		expect(runtime.tracker.get("w2")?.state, "恢复后 w2 仍应保持 idle").toBe("idle");
		expect(runtime.worktreeOf(t1.taskId)?.path, "恢复后 w1 应复用暂停前的同一个 worktree").toBe(wtBefore.path);

		// 验证 LiveContext 确实清掉了老状态块，只在最新尾部保留 1 份新块。
		for (const member of ["w1", "r1"]) {
			const msgs = appliedMessagesByMember.get(`resumed:${member}`) ?? [];
			const blocks = msgs.filter((m: { customType?: string }) => m.customType === STEWARD_CONTEXT_TYPE);
			expect(blocks.length, `${member} 恢复后应只有 1 份最新状态块（旧块已清除），实际 ${blocks.length}`).toBe(1);
			expect(msgs.at(-1)?.customType, `${member} 恢复后的状态块应重新锚定在最新尾部`).toBe(STEWARD_CONTEXT_TYPE);
		}

		const bossResumed = runtime.stewardState();
		expect(bossResumed && !bossResumed.state.includes("paused=yes") && bossResumed.lazyScope !== bossPaused.lazyScope, "恢复后 boss 状态块应切回活跃态").toBeTruthy();
		runtime.stop();

		// 3) 生命周期门闩（FIFO）：pause 与 resume 进同一条串行队列，后到者必须等前一个落定才开跑。
		//    确定性门闩：桩一撞到闸门就 resolve `entered`，用例 await 它再断言；放行只靠 `release.resolve()`，
		//    用 setImmediate 让出一轮宏任务来判「后序还没完成」，不用定时轮询或竞速。
		/** FIFO 门闩夹具：一个独立运行时 + 事件顺序表 + 「已撞闸/可放行」两道闸门。 */
	interface Fifo {
		rt: StewardRuntime;
		seq: string[];
		at(event: string): number;
		entered: WaitSignal;
		release: WaitSignal;
		cleanup(): void;
	}
	const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
		// 事件只记发生顺序（`abort:`/`release:`/`markPaused:`/`insert:`），断言只看下标，谁先谁后由真实实现决定。
		const makeFifo = (tag: string, gate: string): Fifo => {
			const repo = mkdtempSync(join(tmpdir(), `steward-fifo-${tag}-`));
			const fifoPaths = stewardPaths(repo);
			const fifoTeam = loadTeam(fifoPaths);
			hireStaff(fifoTeam, fifoPaths, [{ name: "m1", codename: "阿话", role: "manager", department: "core" }]);
			saveTeam(fifoPaths, fifoTeam);
			const rt = new StewardRuntime({ cwd: repo, sessionId: `sess-fifo-${tag}`, deliverToBoss: () => {} });
			rt.tracker.hydrate();
			const seq: string[] = [];
			const at = (event: string) => seq.indexOf(event);
			const entered = deferred();
			const release = deferred();
			const hitGate = async () => {
				entered.resolve();
				await release.promise;
			};
			rt.pool.setMemberDir = async () => {};
			rt.pool.releaseMemberDir = async () => {};
			rt.pool.setContext = async () => {};
			rt.pool.runTask = async () => ({ status: "done", text: "完工" }) as TaskOutcome;
			rt.pool.abort = async (name) => {
				seq.push(`abort:${name}`);
			};
			rt.pool.insert = async (name) => {
				seq.push(`insert:${name}`);
				if (gate === "insert") await hitGate();
				return "";
			};
			// m1 假装绑着隔离目录：只验 pause 里「先复位成员目录、再标 interrupted」的时序，不建真 worktree。
			let bound = true;
			internals(rt).worktrees.isBound = () => bound;
			internals(rt).worktrees.releaseWorktree = async (name: string) => {
				bound = false;
				seq.push(`release:${name}`);
				if (gate === "release") await hitGate();
				return undefined;
			};
			const markPaused = rt.tracker.markPaused.bind(rt.tracker);
			rt.tracker.markPaused = (name, taskId) => {
				seq.push(`markPaused:${name}`);
				return markPaused(name, taskId);
			};
			return { rt, seq, at, entered, release, cleanup: () => {
				rt.stop();
				rmSync(repo, { recursive: true, force: true });
			} };
		};
		// 起 first、再起 second（后者到就排队）：确定性等到 first 撞上闸门，断言 second 还没完成，再放行取最终状态。
		const collide = async <A, B>(fifo: Fifo, first: () => Promise<A>, second: () => Promise<B>, notYet: string, during?: (fifo: Fifo) => void) => {
			fifo.seq.length = 0;
			let secondDone = false;
			const p1 = first();
			const p2 = second().then((value: B) => {
				secondDone = true;
				return value;
			});
			await fifo.entered.promise;
			await tick();
			expect(!secondDone, `${notYet}：${JSON.stringify(fifo.seq)}`).toBeTruthy();
			during?.(fifo);
			fifo.release.resolve();
			const [r1, r2] = await Promise.all([p1, p2]);
			return { r1, r2, seq: fifo.seq };
		};
		const withFifo = async <T>(tag: string, gate: string, run: (fifo: Fifo) => Promise<T>): Promise<T> => {
			const fifo = makeFifo(tag, gate);
			try {
				return await run(fifo);
			} finally {
				fifo.release.resolve();
				fifo.cleanup();
			}
		};
		const inserts = (seq: string[]) => seq.filter((event) => event.startsWith("insert:")).length;

		// ① 先 resume 后 pause：resume 的 insert 必须先落地，pause 才 abort。
		await withFifo("a", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			expect(before.ok && before.pausedMembers.includes("m1"), `① 前置：应已暂停 talk 成员 m1：${JSON.stringify(before)}`).toBeTruthy();
			const { r1, r2 } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.pauseWork(), "① resume 的 insert 未放行时 pause 不得提前完成", (f) => {
				expect(f.at("insert:m1") >= 0 && f.at("abort:m1") < 0, `① resume 应先落在 insert 闸门、pause 还没开始 abort：${JSON.stringify(f.seq)}`).toBeTruthy();
			});
			expect(fifo.at("insert:m1") >= 0 && fifo.at("abort:m1") > fifo.at("insert:m1"), `① 先 resume 后 pause：insert 必须先落地、pause 才 abort（insert@${fifo.at("insert:m1")} < abort@${fifo.at("abort:m1")}）：${JSON.stringify(fifo.seq)}`).toBeTruthy();
			expect(r1.resumedMembers.includes("m1") && r2.ok && fifo.rt.isPaused, `① 终态应为暂停且 resume 已唤醒 m1：${JSON.stringify({ r1, r2 })}`).toBeTruthy();
		});

		// ② 先 pause 后 resume：后到的 resume 必须等 pause 全部收尾（abort → releaseWorktree → markPaused → insert）。
		await withFifo("b", "release", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const { r1, r2 } = await collide(fifo, () => fifo.rt.pauseWork(), () => fifo.rt.resumeWork(), "② pause 还在复位成员目录时 resume 不得提前完成", (f) => {
				expect(f.at("abort:m1") >= 0 && f.at("release:m1") >= 0, `② pause 应已 abort 并进入复位成员目录阶段：${JSON.stringify(f.seq)}`).toBeTruthy();
			});
			const [abortAt = -1, releaseAt = -1, markAt = -1, insertAt = -1] = ["abort:m1", "release:m1", "markPaused:m1", "insert:m1"].map((event) => fifo.at(event));
			expect(abortAt >= 0 && releaseAt > abortAt && markAt > releaseAt && insertAt > markAt, `② 先 pause 后 resume：应 abort < releaseWorktree < markPaused < insert（${abortAt}/${releaseAt}/${markAt}/${insertAt}）：${JSON.stringify(fifo.seq)}`).toBeTruthy();
			expect(r1.ok && r2.ok && r2.resumedMembers.includes("m1"), `② 两侧都应成功：${JSON.stringify({ r1, r2 })}`).toBeTruthy();
		});

		// ③ resume 卡在 insert 门闩时收到 pause：pause 必须仍 pending，放行后才 abort 并进入暂停态。
		await withFifo("c", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			expect(before.ok && before.pausedMembers.includes("m1"), `③ 前置：应已暂停 talk 成员 m1：${JSON.stringify(before)}`).toBeTruthy();
			const { r1, r2, seq } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.pauseWork(), "③ insert 门闩未放行时 pause 不得提前返回", (f) => {
				expect(f.rt.isPaused, "③ pause 放行前团队不应已进入暂停态").toBe(false);
			});
			expect(inserts(seq), `③ resume 只应唤醒一次，实际 insertCalls=${inserts(seq)}`).toBe(1);
			expect(seq.lastIndexOf("abort:m1"), `③ 后到的 pause 必须在 resume 的 insert 之后才 abort（insert@${fifo.at("insert:m1")} < 末次 abort@${fifo.seq.lastIndexOf("abort:m1")}）：${JSON.stringify(fifo.seq)}`).toBeGreaterThan(fifo.at("insert:m1"));
			expect(r1.ok && r1.resumedMembers.includes("m1"), `③ resume 应已唤醒 m1：${JSON.stringify(r1)}`).toBeTruthy();
			expect(r2.ok && fifo.rt.isPaused === true, `③ 放行后 pause 才执行并进入暂停态（不得出现 ok:true + resumedMembers 含成员 + isPaused:true 三者并存）：${JSON.stringify(r2)}`).toBeTruthy();
		});

		// ④ 两次并发 resume：第一次 insert 恰好 1 次；第二次在放行前必须仍 pending，放行后才回早退文案。
		await withFifo("d", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			expect(before.ok && before.pausedMembers.includes("m1"), `④ 前置：应已暂停 talk 成员 m1：${JSON.stringify(before)}`).toBeTruthy();
			const { r1, r2, seq } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.resumeWork(), "④ 第二次 resume 在放行前必须仍 pending（不得提前回早退文案）", (f) => {
				expect(inserts(f.seq), `④ 第一次 resume 应已卡在 insert 闸门，实际 insertCalls=${inserts(f.seq)}`).toBe(1);
			});
			expect(inserts(seq), `④ 第一次成功时 insertCalls 必须恰好 1，实际 ${inserts(seq)}`).toBe(1);
			expect(r1.resumedMembers.includes("m1"), `④ 第一次应已唤醒 m1：${JSON.stringify(r1)}`).toBeTruthy();
			expect(r2.message.includes("Nothing paused needs resuming"), `④ 第二次应在排队后回早退文案：${r2.message}`).toBeTruthy();
		});

		// ⑤ talk 成员唤醒失败必须留下可重试记录：状态仍是 interrupted + 暂停文案，不得落成「已停止」。
		const retryRepo = mkdtempSync(join(tmpdir(), "steward-retry-talk-"));
		try {
			const retryPaths = stewardPaths(retryRepo);
			const retryTeam = loadTeam(retryPaths);
			hireStaff(retryTeam, retryPaths, [{ name: "m1", codename: "阿话", role: "manager", department: "core" }]);
			saveTeam(retryPaths, retryTeam);
			const retryWarnings: string[] = [];
			const retryRt = new StewardRuntime({
				cwd: retryRepo,
				sessionId: "sess-retry-talk",
				deliverToBoss: () => {},
				onWarning: (msg) => retryWarnings.push(msg),
			});
			retryRt.tracker.hydrate();
			const retryInserts: MemberMessage[] = [];
			let failInserts = 2;
			retryRt.pool.setMemberDir = async () => {};
			retryRt.pool.releaseMemberDir = async () => {};
			retryRt.pool.setContext = async () => {};
			retryRt.pool.abort = async () => {};
			retryRt.pool.runTask = async () => ({ status: "done", text: "完工" });
			retryRt.pool.insert = async (name, text) => {
				retryInserts.push({ name, text });
				if (failInserts > 0) {
					failInserts -= 1;
					throw new Error("temporary rack failure");
				}
				return "";
			};
			retryRt.tracker.begin("m1");
			const retryPause = await retryRt.pauseWork("唤醒失败重试");
			expect(retryPause.ok && retryPause.pausedMembers.includes("m1"), `⑤ 前置：应已暂停 talk 成员 m1：${JSON.stringify(retryPause)}`).toBeTruthy();

			const firstResume = await retryRt.resumeWork();
			const failedState = retryRt.tracker.get("m1");
			expect(failedState?.state, `⑤ 首次唤醒失败后 m1 必须仍是 interrupted 等重试，实际 ${JSON.stringify(failedState)}`).toBe("interrupted");
			expect(failedState?.note, `⑤ 失败后应保留暂停文案，实际 ${JSON.stringify(failedState?.note)}`).toBe("paused（waiting for resume）");
			expect(failedState?.note, "⑤ 反向断言：失败待重试不得写成 last task failed").not.toBe("last task failed");
			expect(internals(retryRt).retryMembers.has("m1"), `⑤ 失败后必须留下可重试记录，实际 ${JSON.stringify([...internals(retryRt).retryMembers.keys()])}`).toBeTruthy();
			expect(internals(retryRt).retryMembers.get("m1"), `⑤ 可重试记录必须带上失败当时的成员代次，实际 ${JSON.stringify(internals(retryRt).retryMembers.get("m1"))} / ${mustOwn(retryTeam.members, "m1", "重试成员 m1").generation}`).toBe(mustOwn(retryTeam.members, "m1", "重试成员 m1").generation);
			expect(retryRt.hasPausedTasks(), "⑤ 失败待重试时 hasPausedTasks 必须仍为 true").toBe(true);
			expect(firstResume.resumedMembers.length, `⑤ 首次失败不应计入 resumedMembers：${JSON.stringify(firstResume)}`).toBe(0);
			expect(firstResume.message.includes("awaiting retry"), `⑤ message 必须如实报出待重试：${firstResume.message}`).toBeTruthy();
			expect(retryWarnings.some((msg) => msg.includes("kept for retry")), `⑤ 应发出保留待重试的告警：${JSON.stringify(retryWarnings)}`).toBeTruthy();

			// ⑥ 第二次 resume 不得回早退文案，且必须真的再插一次。
			const secondResume = await retryRt.resumeWork();
			expect(!secondResume.message.includes("Nothing paused needs resuming"), `⑥ 有待重试记录时不得回早退文案：${secondResume.message}`).toBeTruthy();
			expect(retryInserts.length, `⑥ 第二次 resume 必须真的再试一次，实际 insertCalls=${retryInserts.length}`).toBe(2);
			expect(retryInserts.every((call) => call.text.includes("Work resumed")), `⑥ 重试应沿用原唤醒文案：${JSON.stringify(retryInserts)}`).toBeTruthy();
			expect(internals(retryRt).retryMembers.has("m1") && retryRt.hasPausedTasks() === true, "⑥ 第二次仍失败时记录与 hasPausedTasks 都要保留").toBeTruthy();

			// ⑦ 第三次成功：running + note 清 + 记录清空；负对照：无暂停时 hasPausedTasks 为假。
			const thirdResume = await retryRt.resumeWork();
			const resumedState = retryRt.tracker.get("m1");
			expect(retryInserts.length, `⑦ 第三次应补唤醒一次，实际 insertCalls=${retryInserts.length}`).toBe(3);
			expect(thirdResume.resumedMembers.includes("m1"), `⑦ 第三次应把 m1 计入已唤醒：${JSON.stringify(thirdResume)}`).toBeTruthy();
			expect(resumedState?.state === "running" && resumedState?.note === undefined, `⑦ 重试成功后应 running 且清掉暂停文案，实际 ${JSON.stringify(resumedState)}`).toBeTruthy();
			expect(internals(retryRt).retryMembers.has("m1"), "⑦ 成功后必须清掉可重试记录").toBe(false);
			expect(retryRt.hasPausedTasks(), "⑦ 重试成功后 hasPausedTasks 必须为 false").toBe(false);
		} finally {
			rmSync(retryRepo, { recursive: true, force: true });
		}

		// ⑧ 无 sessionId：任务恢复失败时盘上没有快照，必须留在内存等待下一次 resume 重试。
		const noSessRepo = mkdtempSync(join(tmpdir(), "steward-retry-nosess-"));
		try {
			const noSessPaths = stewardPaths(noSessRepo);
			const noSessTeam = loadTeam(noSessPaths);
			hireStaff(noSessTeam, noSessPaths, [{ name: "w5", codename: "阿无", role: "worker", department: "core" }]);
			saveTeam(noSessPaths, noSessTeam);
			const noSessWarnings: string[] = [];
			const noSessRt = new StewardRuntime({
				cwd: noSessRepo,
				deliverToBoss: () => {},
				onWarning: (msg) => noSessWarnings.push(msg),
			});
			noSessRt.tracker.hydrate();
			const noSessRuns: RunRecord[] = [];
			const firstRunStarted = deferred();
			const secondRunStarted = deferred();
			const noSessGate = deferred();
			noSessRt.pool.setMemberDir = async () => {};
			noSessRt.pool.releaseMemberDir = async () => {};
			noSessRt.pool.setContext = async () => {};
			noSessRt.pool.insert = async () => "";
			noSessRt.pool.abort = async () => {};
			noSessRt.pool.runTask = async (name, _prompt, _timeout, signal) => {
				noSessRuns.push({ name, prompt: _prompt });
				if (noSessRuns.length === 1) {
					firstRunStarted.resolve();
					await new Promise<void>((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				secondRunStarted.resolve();
				await noSessGate.promise;
				return { status: "done", text: "无会话任务恢复后完工" };
			};
			const noSessTask = await noSessRt.createTask("w5", "无会话在途任务");
			await firstRunStarted.promise;
			const noSessPause = await noSessRt.pauseWork("无会话暂停");
			expect(noSessPause.ok && noSessPause.pausedTasks === 1, `⑧ 前置：应暂停 1 条无会话任务：${JSON.stringify(noSessPause)}`).toBeTruthy();
			const originalRegister = taskInternals(internals(noSessRt).tasks).registerTask;
			taskInternals(internals(noSessRt).tasks).registerTask = () => {
				throw new Error("tasks.json 写不进盘");
			};
			const noSessFirst = await noSessRt.resumeWork();
			expect(noSessFirst.resumedTasks, `⑧ 首轮失败应恢复 0 条：${JSON.stringify(noSessFirst)}`).toBe(0);
			expect(internals(noSessRt).pausedTasks.length === 1 && internals(noSessRt).pausedTasks[0]?.taskId === noSessTask.taskId, `⑧ 无会话恢复失败必须把任务写回暂停快照等重试，实际 ${JSON.stringify(internals(noSessRt).pausedTasks)}`).toBeTruthy();
			expect(noSessRt.hasPausedTasks(), "⑧ 有待重试任务时 hasPausedTasks 必须仍为 true").toBe(true);
			expect(noSessFirst.message.includes("awaiting retry"), `⑧ 首轮 message 必须如实报出待重试：${noSessFirst.message}`).toBeTruthy();
			expect(noSessWarnings.some((msg) => msg.includes("the task snapshot is preserved for a retry")), `⑧ 应发出保留快照的告警：${JSON.stringify(noSessWarnings)}`).toBeTruthy();
			taskInternals(internals(noSessRt).tasks).registerTask = originalRegister;
			const noSessSecond = await noSessRt.resumeWork();
			expect(noSessSecond.resumedTasks, `⑧ 第二次 resume 应真正续跑 1 条，实际 ${JSON.stringify(noSessSecond)}`).toBe(1);
			expect(noSessSecond.resumedMembers.includes("w5"), `⑧ 第二次应唤醒 w5：${JSON.stringify(noSessSecond)}`).toBeTruthy();
			expect(internals(noSessRt).pausedTasks.length, `⑧ 重试成功应清空待重试快照，实际 ${JSON.stringify(internals(noSessRt).pausedTasks)}`).toBe(0);
			await secondRunStarted.promise;
			expect(noSessRuns.length, `⑧ 续跑的 runTask 应真的再跑一次，实际 ${JSON.stringify(noSessRuns)}`).toBe(2);
			noSessGate.resolve();
			await noSessRt.settlePending(5000);
		} finally {
			rmSync(noSessRepo, { recursive: true, force: true });
		}

		// ⑨ 快照并集（boss 19:25 实证的边界）：A 已恢复正常在跑、B 恢复登记失败留在待重试，
		// 再次 pause 不能把 B 整体覆盖掉 —— 第二次 resume 必须把 A、B 两条都起起来。
		const carryRepo = mkdtempSync(join(tmpdir(), "steward-carry-"));
		try {
			const carryPaths = stewardPaths(carryRepo);
			const carryTeam = loadTeam(carryPaths);
			hireStaff(carryTeam, carryPaths, [{ name: "w6", codename: "阿六", role: "worker", department: "core" }]);
			saveTeam(carryPaths, carryTeam);
			const carryRt = new StewardRuntime({ cwd: carryRepo, sessionId: "sess-carry-1", deliverToBoss: () => {}, onWarning: () => {} });
			carryRt.tracker.hydrate();
			const carryRuns: RunRecord[] = [];
			const carryAborts: PhaseCall[] = [];
			const carryReleases: PhaseCall[] = [];
			let carryPhase = "first";
			let carryRunNo = 0;
			const aStarted = deferred();
			carryRt.pool.setMemberDir = async () => {};
			carryRt.pool.releaseMemberDir = async () => {};
			carryRt.pool.setContext = async () => {};
			carryRt.pool.insert = async () => "";
			carryRt.pool.abort = async (name) => {
				carryAborts.push({ phase: carryPhase, name });
			};
			internals(carryRt).worktrees.isBound = () => true;
			internals(carryRt).worktrees.releaseWorktree = async (name) => {
				carryReleases.push({ phase: carryPhase, name });
				return name;
			};
			carryRt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
				carryRunNo += 1;
				if (carryPhase !== "again") {
					if (carryRunNo === 1) aStarted.resolve();
					await new Promise<void>((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				carryRuns.push({ phase: carryPhase, name: _name });
				return { status: "done", text: `${_name} 完工` };
			};

			const taskA = await carryRt.createTask("w6", "任务甲");
			await aStarted.promise;
			const taskB = await carryRt.createTask("w6", "任务乙");
			expect(carryRt.assignedTasksOf("w6").find((rec) => rec.taskId === taskB.taskId)?.state, "⑨ 前置：任务乙应排队等同成员空闲").toBe("queued");
			const carryPause1 = await carryRt.pauseWork("第一次暂停");
			expect(carryPause1.pausedTasks, `⑨ 前置：应暂停 2 条：${JSON.stringify(carryPause1)}`).toBe(2);

			// 让「任务乙」的登记失败：它进不了 pending，只能留在暂停快照里等重试。
			const carryRegister = taskInternals(internals(carryRt).tasks).registerTask;
			taskInternals(internals(carryRt).tasks).registerTask = function (taskId, ...args) {
				if (taskId === taskB.taskId) throw new Error("temporary registration failure for queued task");
				return carryRegister.call(this, taskId, ...args);
			};
			carryPhase = "resumed";
			const carryResume1 = await carryRt.resumeWork();
			taskInternals(internals(carryRt).tasks).registerTask = carryRegister;
			expect(carryResume1.resumedTasks, `⑨ 首轮只应恢复 1 条（乙登记失败）：${JSON.stringify(carryResume1)}`).toBe(1);
			// 有 sessionId 时失败项留在盘上（`resumeOne` 已保住快照），内存快照不再写回 —— 两处都断言。
			expect(internals(carryRt).pausedTasks.length === 0 ||
					(internals(carryRt).pausedTasks.length === 1 && internals(carryRt).pausedTasks[0]?.taskId === taskB.taskId), `⑨ 登记失败的任务必须留在可重试位置，实际内存快照 ${JSON.stringify(internals(carryRt).pausedTasks.map((t) => t.taskId))}`).toBeTruthy();
			expect(internals(carryRt).resumableDiskTasks().some((t) => t.taskId === taskB.taskId), `⑨ 有 sessionId 时失败项必须留在 tasks.json 等重试，实际 ${JSON.stringify(internals(carryRt).resumableDiskTasks().map((t) => t.taskId))}`).toBeTruthy();
			expect(carryRt.hasPausedTasks(), "⑨ 有待重试任务时 hasPausedTasks 必须仍为 true").toBe(true);

			// 第二次 pause：乙不在 pending 里（它只是遗留快照），不能被当成「在跑」再 abort 一次。
			const abortBefore = carryAborts.length;
			const releaseBefore = carryReleases.length;
			const carryPause2 = await carryRt.pauseWork("第二次暂停");
			const pause2Aborts = carryAborts.slice(abortBefore);
			const pause2Releases = carryReleases.slice(releaseBefore);
			expect(internals(carryRt).pausedTasks.some((task) => task.taskId === taskA.taskId) &&
					internals(carryRt).pausedTasks.some((task) => task.taskId === taskB.taskId), `⑨ 第二次暂停必须把「本轮在途 + 遗留待重试」按 taskId 取并集，实际 ${JSON.stringify(internals(carryRt).pausedTasks.map((t) => t.taskId))}`).toBeTruthy();
			expect(carryPause2.pausedTasks, `⑨ 摘要里的任务数必须含遗留待重试那条：${JSON.stringify(carryPause2)}`).toBe(2);
			expect(pause2Aborts.length === 1 && pause2Aborts.every((call) => call.name === "w6"), `⑨ 第二次暂停对该成员应恰好 abort 一次（乙不是当前在途），实际 ${JSON.stringify(pause2Aborts)}`).toBeTruthy();
			expect(pause2Releases.length === 1 && pause2Releases.every((call) => call.name === "w6"), `⑨ 第二次暂停对该成员应恰好 releaseWorktree 一次，实际 ${JSON.stringify(pause2Releases)}`).toBeTruthy();

			// 第二次 resume：甲、乙都必须起跑。
			carryPhase = "again";
			const carryResume2 = await carryRt.resumeWork();
			expect(carryResume2.resumedTasks, `⑨ 第二次 resume 必须把甲、乙两条都续跑，实际 ${JSON.stringify(carryResume2)}`).toBe(2);
			await carryRt.settlePending(5000);
			expect(carryRuns.length === 2 && carryRuns.every((call) => call.phase === "again"), `⑨ 第二次 resume 的 runTask 次数应为 2，实际 ${JSON.stringify(carryRuns)}`).toBeTruthy();
			expect(internals(carryRt).pausedTasks.length, `⑨ 两条都续跑后不应残留暂停快照：${JSON.stringify(internals(carryRt).pausedTasks)}`).toBe(0);
		} finally {
			rmSync(carryRepo, { recursive: true, force: true });
		}

		// ⑨b 负对照：乙换成另一个成员（不同 target）—— 它不在第二次 pause 的在途集合里，
		// 所以既不该被 abort、也不该被 releaseWorktree，但第二次 resume 仍要把它起起来。
		const crossRepo = mkdtempSync(join(tmpdir(), "steward-carry-cross-"));
		try {
			const crossPaths = stewardPaths(crossRepo);
			const crossTeam = loadTeam(crossPaths);
			hireStaff(crossTeam, crossPaths, [
				{ name: "w6", codename: "阿六", role: "worker", department: "core" },
				{ name: "w7", codename: "阿七", role: "worker", department: "core" },
			]);
			saveTeam(crossPaths, crossTeam);
			const crossRt = new StewardRuntime({ cwd: crossRepo, sessionId: "sess-carry-2", deliverToBoss: () => {}, onWarning: () => {} });
			crossRt.tracker.hydrate();
			const crossRuns: RunRecord[] = [];
			const crossAborts: PhaseCall[] = [];
			const crossReleases: PhaseCall[] = [];
			let crossPhase = "first";
			let crossRunNo = 0;
			const crossStarted = deferred();
			crossRt.pool.setMemberDir = async () => {};
			crossRt.pool.releaseMemberDir = async () => {};
			crossRt.pool.setContext = async () => {};
			crossRt.pool.insert = async () => "";
			crossRt.pool.abort = async (name) => {
				crossAborts.push({ phase: crossPhase, name });
			};
			internals(crossRt).worktrees.isBound = () => true;
			internals(crossRt).worktrees.releaseWorktree = async (name) => {
				crossReleases.push({ phase: crossPhase, name });
				return name;
			};
			crossRt.pool.runTask = async (name, _prompt, _timeout, signal) => {
				crossRunNo += 1;
				if (crossPhase !== "again") {
					if (crossRunNo === 1) crossStarted.resolve();
					await new Promise<void>((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				crossRuns.push({ phase: crossPhase, name });
				return { status: "done", text: `${name} 完工` };
			};

			const crossA = await crossRt.createTask("w6", "任务甲");
			await crossStarted.promise;
			const crossB = await crossRt.createTask("w7", "任务乙");
			const crossPause1 = await crossRt.pauseWork("第一次暂停");
			expect(crossPause1.ok && crossPause1.pausedTasks === 2, `⑨b 前置：应暂停 2 条：${JSON.stringify(crossPause1)}`).toBeTruthy();
			const crossRegister = taskInternals(internals(crossRt).tasks).registerTask;
			taskInternals(internals(crossRt).tasks).registerTask = function (taskId, ...args) {
				if (taskId === crossB.taskId) throw new Error("temporary registration failure for queued task");
				return crossRegister.call(this, taskId, ...args);
			};
			crossPhase = "resumed";
			const crossResume1 = await crossRt.resumeWork();
			taskInternals(internals(crossRt).tasks).registerTask = crossRegister;
			expect(crossResume1.resumedTasks, `⑨b 首轮只应恢复甲：${JSON.stringify(crossResume1)}`).toBe(1);
			const abortBefore = crossAborts.length;
			const releaseBefore = crossReleases.length;
			const crossPause2 = await crossRt.pauseWork("第二次暂停");
			const pause2Aborts = crossAborts.slice(abortBefore);
			const pause2Releases = crossReleases.slice(releaseBefore);
			expect(crossPause2.pausedTasks, `⑨b 第二次暂停仍应保留两条：${JSON.stringify(crossPause2)}`).toBe(2);
			expect(internals(crossRt).pausedTasks.some((task) => task.taskId === crossA.taskId), `⑨b 甲必须留在暂停快照里：${JSON.stringify(internals(crossRt).pausedTasks.map((task) => task.taskId))}`).toBeTruthy();
			expect(pause2Aborts.length === 1 && pause2Aborts.every((call) => call.name === "w6"), `⑨b 遗留快照的成员不在跑，不得被 abort：${JSON.stringify(pause2Aborts)}`).toBeTruthy();
			expect(pause2Releases.length === 1 && pause2Releases.every((call) => call.name === "w6"), `⑨b 遗留快照的成员不得被 releaseWorktree：${JSON.stringify(pause2Releases)}`).toBeTruthy();
			crossPhase = "again";
			const crossResume2 = await crossRt.resumeWork();
			expect(crossResume2.resumedTasks, `⑨b 第二次 resume 仍必须把两条都起起来：${JSON.stringify(crossResume2)}`).toBe(2);
			await crossRt.settlePending(5000);
			expect(crossRuns.length, `⑨b 第二次 resume 的 runTask 次数应为 2，实际 ${JSON.stringify(crossRuns)}`).toBe(2);
			expect(internals(crossRt).pausedTasks.length, `⑨b 两条都续跑后不应残留暂停快照：${JSON.stringify(internals(crossRt).pausedTasks)}`).toBe(0);
		} finally {
			rmSync(crossRepo, { recursive: true, force: true });
		}

		// ⑨c 早退边界：只剩「遗留待重试项」、没有任何 running 时再 pause，不能回「无需暂停」把快照丢掉。
		// （`retry-queued-repause` 的第二次 pause 时 A 仍在跑，命中不到这条分支，必须另造真实夹具。）
		const idleRetryRepo = mkdtempSync(join(tmpdir(), "steward-retry-idle-"));
		try {
			const idlePaths = stewardPaths(idleRetryRepo);
			const idleTeam = loadTeam(idlePaths);
			hireStaff(idleTeam, idlePaths, [{ name: "w8", codename: "阿八", role: "worker", department: "core" }]);
			saveTeam(idlePaths, idleTeam);
			const idleRt = new StewardRuntime({ cwd: idleRetryRepo, sessionId: "sess-idle-retry", deliverToBoss: () => {}, onWarning: () => {} });
			idleRt.tracker.hydrate();
			let idlePhase = "first";
			let idleRunNo = 0;
			const idleFirstStarted = deferred();
			idleRt.pool.setMemberDir = async () => {};
			idleRt.pool.releaseMemberDir = async () => {};
			idleRt.pool.setContext = async () => {};
			idleRt.pool.insert = async () => "";
			idleRt.pool.abort = async () => {};
			idleRt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
				idleRunNo += 1;
				if (idlePhase === "first") {
					idleFirstStarted.resolve();
					await new Promise<void>((resolve) => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return { status: "failed", text: "", error: "cancelled" };
				}
				// 「resumed」段让甲自然完工（不 abort），「again」段是乙的续跑。
				return { status: "done", text: `${_name} 完工` };
			};

			const taskA = await idleRt.createTask("w8", "任务甲");
			await idleFirstStarted.promise;
			const taskB = await idleRt.createTask("w8", "任务乙");
			const idlePause1 = await idleRt.pauseWork("第一次暂停");
			expect(idlePause1.ok && idlePause1.pausedTasks === 2, `⑨c 前置：应暂停 2 条：${JSON.stringify(idlePause1)}`).toBeTruthy();
			const idleRegister = taskInternals(internals(idleRt).tasks).registerTask;
			taskInternals(internals(idleRt).tasks).registerTask = function (taskId, ...args) {
				if (taskId === taskB.taskId) throw new Error("temporary registration failure for queued task");
				return idleRegister.call(this, taskId, ...args);
			};
			idlePhase = "resumed";
			const idleResume1 = await idleRt.resumeWork();
			taskInternals(internals(idleRt).tasks).registerTask = idleRegister;
			expect(idleResume1.resumedTasks, `⑨c 首轮只应恢复甲：${JSON.stringify(idleResume1)}`).toBe(1);
			await idleRt.settlePending(5000);
			expect(idleRt.tracker.get("w8")?.state, `⑨c 前置：甲应已自然完工回到 idle，实际 ${JSON.stringify(idleRt.tracker.get("w8"))}`).toBe("idle");
			expect(!internals(idleRt).pausedTasks.some((task) => task.taskId === taskA.taskId), `⑨c 甲已结束，不得留在暂停快照：${JSON.stringify(internals(idleRt).pausedTasks.map((task) => task.taskId))}`).toBeTruthy();
			// 有 sessionId 时失败项只留在 tasks.json：它仍必须算作「待重试」，否则下面的早退边界验不到。
			expect(internals(idleRt).pausedTasks.some((task) => task.taskId === taskB.taskId) ||
					internals(idleRt).resumableDiskTasks().some((task) => task.taskId === taskB.taskId), `⑨c 前置：此时只剩乙的遗留快照，实际 ${JSON.stringify({
					mem: internals(idleRt).pausedTasks.map((task) => task.taskId),
					disk: internals(idleRt).resumableDiskTasks().map((task) => task.taskId),
				})}`).toBeTruthy();

			// 没有 running、只有遗留待重试项：必须走完整流程，不能回「无需暂停」。
			const idlePause2 = await idleRt.pauseWork("只剩遗留待重试");
			expect(!idlePause2.message.includes("nothing to pause"), `⑨c 只剩遗留待重试项时不得回早退文案：${idlePause2.message}`).toBeTruthy();
			expect(idlePause2.pausedTasks, `⑨c 摘要任务数必须等于遗留快照数（1），实际 ${JSON.stringify(idlePause2)}`).toBe(1);
			// 遗留条目的成员此刻已经 idle（甲跑完回 idle、乙还没起），所以不会被重新标 interrupted：
			// 摘要如实报 0 名工作成员，但任务数与「有待重试」必须明说。
			expect(idlePause2.pausedMembers.length, `⑨c 遗留条目的成员已 idle，不该再标暂停：${JSON.stringify(idlePause2.pausedMembers)}`).toBe(0);
			expect(internals(idleRt).pausedTasks.some((task) => task.taskId === taskB.taskId), `⑨c 早退不得丢快照，实际 ${JSON.stringify(internals(idleRt).pausedTasks.map((t) => t.taskId))}`).toBeTruthy();

			idlePhase = "again";
			const idleResume2 = await idleRt.resumeWork();
			expect(idleResume2.resumedTasks, `⑨c 后续 resume 必须把乙起起来：${JSON.stringify(idleResume2)}`).toBe(1);
			await idleRt.settlePending(5000);
			expect(internals(idleRt).pausedTasks.length, `⑨c 续跑后不应残留快照：${JSON.stringify(internals(idleRt).pausedTasks)}`).toBe(0);
			expect(idleRunNo, `⑨c runTask 总次数应为 3（甲首次+甲续跑+乙续跑），实际 ${idleRunNo}`).toBe(3);
			expect(idleRt.assignedTasksOf("w8").find((rec) => rec.taskId === taskB.taskId)?.state, `⑨c 乙必须真的跑起来并落回执，实际 ${JSON.stringify(idleRt.assignedTasksOf("w8").map((rec) => [rec.taskId, rec.state]))}`).not.toBe("queued");
		} finally {
			rmSync(idleRetryRepo, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume：仅在跑 talk 对话的工作成员暂停后按重锚状态块唤醒，idle 成员保持 idle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-talk-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w2", codename: "阿闲", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		const events: string[] = [];
		runtime.pool.abort = async (name) => {
			events.push(`abort:${name}`);
		};
		runtime.pool.setContext = async (name, ctx) => {
			events.push(`context:${name}:reanchor=${Boolean(ctx?.reanchor)}`);
		};
		runtime.pool.insert = async (name, text) => {
			events.push(`insert:${name}:${text}`);
			return "";
		};

		// 模拟 m1 正在处理一条普通 talk（无 pending 工单），w2 空闲。
		runtime.tracker.begin("m1");
		expect(runtime.tracker.get("m1")?.state === "running" && runtime.tracker.get("w2")?.state === "idle", "前置状态核对").toBeTruthy();

		const paused = await runtime.pauseWork();
		expect(paused.ok && paused.pausedTasks === 0, `应成功暂停无工单工作成员：${JSON.stringify(paused)}`).toBeTruthy();
		expect(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "m1", `只应暂停 m1：${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(events.includes("abort:m1") && !events.includes("abort:w2"), `只应 abort m1：${JSON.stringify(events)}`).toBeTruthy();
		expect(runtime.tracker.get("m1")?.state === "interrupted" && runtime.tracker.get("w2")?.state === "idle", "暂停后 m1 interrupted、w2 idle").toBeTruthy();

		events.length = 0;
		const resumed = await runtime.resumeWork();
		expect(resumed.ok && resumed.resumedMembers.length === 1 && resumed.resumedMembers[0] === "m1", `应仅恢复 m1：${JSON.stringify(resumed)}`).toBeTruthy();
		const ctxIdx = events.indexOf("context:m1:reanchor=true");
		const insertIdx = events.findIndex((e) => e.startsWith("insert:m1:"));
		expect(ctxIdx >= 0 && insertIdx > ctxIdx, `应先以 reanchor=true 清除旧块重注状态块，再唤醒 m1：${JSON.stringify(events)}`).toBeTruthy();
		expect(!events.some((e) => e.includes(":w2")), `不应触碰 idle 成员 w2：${JSON.stringify(events)}`).toBeTruthy();
		expect(runtime.tracker.get("w2")?.state, "w2 应保持 idle").toBe("idle");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume：暂停期间 finish_task 结单/取消后只复位已无在途工作的成员，正常续跑成员不受影响（F1）", async () => {
	const { readTasks } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-settle-"));
	try {
		const paths = stewardPaths(dir);
		// 直读原始 tasks.json：`readTasks()` 本身会过滤掉已结算报告，用它看不出被结单那条到底有没有被清。
		const rawTasksOf = () => JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
			{ name: "w3", codename: "阿话", role: "worker", department: "core" },
			{ name: "w4", codename: "阿审", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-pause-settle", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const abortedMembers: string[] = [];
		const runCalls: RunRecord[] = [];
		const runDone: PhaseCall[] = [];
		const insertCalls: MemberMessage[] = [];
		const sayCalls = [];
		let phase = "first";
		// `started[phase][name]` 在 runTask 真正开跑时兑现；`holds[phase][name]` 用来把续跑回合挂住，
		// 让断言能在「正在跑」这一刻看到 running。
		interface Gate {
			readonly promise: Promise<void>;
			resolve(value?: void): void;
		}
		const started: Record<string, Record<string, Gate>> = {
			first: { w1: deferred(), w2: deferred() },
			resumed: { w2: deferred() },
			again: { w2: deferred() },
		};
		const holds: Record<string, Record<string, Gate>> = { resumed: { w2: deferred() } };
		// 第三段（pending_review 对照）专用：w4 第一次 runTask 立刻交卷进 pending_review，
		// 第二次 runTask 挂闸门等在途，用 `w4SecondStart` 等它真的跑起来。
		const w4SecondStart = deferred();
		let w4Runs = 0;

		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async (name) => {
			abortedMembers.push(name);
		};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			insertCalls.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			sayCalls.push({ name, text });
		};
		runtime.pool.runTask = async (name, _prompt, _timeout, signal) => {
			runCalls.push({ phase, name });
			started[phase]?.[name]?.resolve();
			if (phase === "review" && name === "w4") {
				w4Runs += 1;
				if (w4Runs === 1) {
					runDone.push({ phase, name });
					return { status: "done", text: "第一条先交卷等验收" };
				}
				w4SecondStart.resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			if (phase === "first" || phase === "again") {
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			await holds[phase]?.[name]?.promise;
			runDone.push({ phase, name });
			return { status: "done", text: `${name} 完工` };
		};

		const t1 = await runtime.createTask("w1", "写任务一");
		const t2 = await runtime.createTask("w2", "写任务二");
		// 第三名成员只在跑普通 talk（无工单），用来证明 resume 仍然正常唤醒它。
		runtime.tracker.begin("w3");
		await Promise.all([mustOwn(mustOwn(started, "first", "first 阶段信号"), "w1", "w1 起跑信号").promise, mustOwn(mustOwn(started, "first", "first 阶段信号"), "w2", "w2 起跑信号").promise]);

		// —— 段 1：暂停期间只结单 w1，w2 必须照常续跑（对照组） ——
		const paused1 = await runtime.pauseWork("临时暂停");
		expect(paused1.ok && paused1.pausedTasks === 2, `应暂停 2 条在途任务：${JSON.stringify(paused1)}`).toBeTruthy();
		expect(paused1.pausedMembers.includes("w1") && paused1.pausedMembers.includes("w2"), `应暂停 w1/w2：${JSON.stringify(paused1.pausedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, `w1 应标为 interrupted，实际 ${runtime.tracker.get("w1")?.state}`).toBe("interrupted");
		expect(runtime.tracker.get("w2")?.state, `w2 应标为 interrupted，实际 ${runtime.tracker.get("w2")?.state}`).toBe("interrupted");

		const doneRes = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "暂停期间验收" });
		expect(doneRes.ok, `暂停期间 finishTask(done) 应成功：${JSON.stringify(doneRes)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w1").length, "结单后 w1 账本应为空").toBe(0);
		expect(runtime.assignedTasksOf("w2").length, `对照组 w2 账本应保留 1 条在途任务：${JSON.stringify(runtime.assignedTasksOf("w2"))}`).toBe(1);
		// 直读原始 tasks.json：`readTasks()` 本身会过滤掉已结算报告，用它看不出 done 那条到底有没有被清。
		const rawAfterDone = rawTasksOf();
		expect(rawAfterDone.length === 1 && rawAfterDone[0]?.taskId === t2.taskId, `结单后 tasks.json 应只剩 w2 的在途快照，实际 ${JSON.stringify(rawAfterDone.map((t: ReloadTask) => t.taskId))}`).toBeTruthy();

		// 只统计 resume 阶段：暂停期间 finishTask 会走 pool.say 通知中断成员。
		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumed";
		const beforeResume1 = Date.now();

		const resumed1 = await runtime.resumeWork();
		expect(resumed1.ok && !runtime.isPaused, `resumeWork 应成功：${JSON.stringify(resumed1)}`).toBeTruthy();
		expect(resumed1.resumedTasks, `应只续跑 w2 那条在途任务，实际 ${resumed1.resumedTasks}`).toBe(1);
		expect(resumed1.resumedMembers.includes("w2") && resumed1.resumedMembers.includes("w3") && !resumed1.resumedMembers.includes("w1"), `应唤醒 w2/w3 而不含 w1：${JSON.stringify(resumed1.resumedMembers)}`).toBeTruthy();

		// 对照组硬断言：w2 正常续跑 —— 回到 running、拿回自己的 taskId、runStartedAt 是恢复后的新时间戳。
		await mustOwn(mustOwn(started, "resumed", "resumed 阶段信号"), "w2", "w2 续跑信号").promise;
		const w2Resumed = runtime.tracker.get("w2");
		expect(w2Resumed?.state, `续跑的 w2 应为 running，实际 ${JSON.stringify(w2Resumed)}`).toBe("running");
		expect(w2Resumed?.taskId, `续跑的 w2 应带回自己的 taskId，实际 ${JSON.stringify(w2Resumed?.taskId)}`).toBe(t2.taskId);
		expect(typeof w2Resumed?.runStartedAt === "number" && w2Resumed.runStartedAt >= beforeResume1, `续跑的 w2 应带恢复后的新 runStartedAt（≥${beforeResume1}），实际 ${JSON.stringify(w2Resumed?.runStartedAt)}`).toBeTruthy();
		expect(runCalls.some((c) => c.phase === "resumed" && c.name === "w2"), `续跑的 w2 必须真的跑起来：${JSON.stringify(runCalls)}`).toBeTruthy();

		// 复位侧：w1 已无在途工作，只复位成 idle，不产生任何唤醒。
		const w1Status = runtime.tracker.get("w1");
		expect(w1Status?.state, `恢复后 w1 应复位 idle，实际 ${JSON.stringify(w1Status)}`).toBe("idle");
		expect(w1Status?.taskId, `恢复后 w1 的 taskId 应清空，实际 ${JSON.stringify(w1Status?.taskId)}`).toBe(undefined);
		expect(!w1Status?.note?.includes("is paused"), `恢复后 w1 的 note 不应残留暂停提示，实际 ${JSON.stringify(w1Status?.note)}`).toBeTruthy();
		expect(!resumed1.resumedMembers.includes("w1"), "w1 不应出现在 resumedMembers").toBeTruthy();
		expect(!runCalls.some((c) => c.name === "w1"), `resume 阶段不应再跑 w1：${JSON.stringify(runCalls)}`).toBeTruthy();
		expect(!insertCalls.some((c) => c.name === "w1"), `resume 阶段不应 insert w1：${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(!abortedMembers.includes("w1"), `resume 阶段不应 abort w1：${JSON.stringify(abortedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w3")?.state, `w3 应被唤醒为 running，实际 ${runtime.tracker.get("w3")?.state}`).toBe("running");
		expect(insertCalls.some((c) => c.name === "w3"), `w3 应收到唤醒插入：${JSON.stringify(insertCalls)}`).toBeTruthy();

		// —— 段 2：放行 w2 的续跑回合，结算轨迹回到 idle；随后在同一成员上再派一条任务，验证暂停期取消后同样只复位不唤醒 ——
		mustOwn(mustOwn(holds, "resumed", "resumed 门闩"), "w2", "w2 门闩").resolve();
		await runtime.settlePending(5000);
		expect(runtime.tracker.get("w2")?.state, `w2 续跑回合结束后应回到 idle，实际 ${JSON.stringify(runtime.tracker.get("w2"))}`).toBe("idle");
		// 交付对照：一条续跑回合必须同时留下 runTask-start 与 runTask-done 两条轨迹。
		expect(runCalls.some((c) => c.phase === "resumed" && c.name === "w2") && runDone.some((c) => c.phase === "resumed" && c.name === "w2"), `续跑回合应同时有 start 与 done：start=${JSON.stringify(runCalls)} done=${JSON.stringify(runDone)}`).toBeTruthy();
		// 续跑回合自然结束只落报告：账本仍是 pending_review、tasks.json 里那条快照也还在，`createTask` 会因
		// 「还有未结单任务」拒绝派新活。验收属既有产品语义（报告留在 pending_review 等上级 finish_task），
		// 这里由 boss 收口后再派 t3。
		const t2Done = await runtime.finishTask("boss", t2.taskId, { outcome: "done", summary: "续跑完工验收" });
		expect(t2Done.ok, `续跑完工后 finishTask 应成功：${JSON.stringify(t2Done)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w2").length, "w2 结单后账本应为空").toBe(0);
		expect(readTasks(paths).length, `w2 结单后不应残留任务：${JSON.stringify(readTasks(paths).map((t) => t.taskId))}`).toBe(0);

		phase = "again";
		const t3 = await runtime.createTask("w2", "写任务三");
		await mustOwn(mustOwn(started, "again", "again 阶段信号"), "w2", "w2 再次起跑信号").promise;
		const paused2 = await runtime.pauseWork("再次暂停");
		expect(paused2.ok && paused2.pausedTasks === 1, `应暂停 1 条在途任务：${JSON.stringify(paused2)}`).toBeTruthy();
		expect(paused2.pausedMembers.includes("w2"), `应暂停 w2：${JSON.stringify(paused2.pausedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w2")?.state, `w2 应再次标为 interrupted，实际 ${runtime.tracker.get("w2")?.state}`).toBe("interrupted");

		const cancelRes = await runtime.finishTask("boss", t3.taskId, { outcome: "cancelled", summary: "暂停期间取消" });
		expect(cancelRes.ok, `暂停期间 finishTask(cancelled) 应成功：${JSON.stringify(cancelRes)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w2").length, "取消后 w2 账本应为空").toBe(0);
		// cancelled 在暂停态走 `!pendingJob` 分支：删账本 + `updateTasks` 过滤，必须把在途快照一并清掉。
		const rawAfterCancel = rawTasksOf();
		expect(rawAfterCancel.length, `取消后 tasks.json 应为空，实际 ${JSON.stringify(rawAfterCancel.map((t: ReloadTask) => t.taskId))}`).toBe(0);

		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumedCancel";
		const resumed2 = await runtime.resumeWork();
		expect(resumed2.ok && !runtime.isPaused, `resumeWork 应成功：${JSON.stringify(resumed2)}`).toBeTruthy();
		expect(resumed2.resumedTasks, `已取消的任务不应再续跑，实际 ${resumed2.resumedTasks}`).toBe(0);
		expect(!resumed2.resumedMembers.includes("w2"), `已取消的 w2 不应出现在 resumedMembers：${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();
		expect(resumed2.resumedMembers.includes("w3"), `仍在跑 talk 的 w3 应被唤醒：${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();

		const w2Cancelled = runtime.tracker.get("w2");
		expect(w2Cancelled?.state, `取消后恢复 w2 应复位 idle，实际 ${JSON.stringify(w2Cancelled)}`).toBe("idle");
		expect(w2Cancelled?.taskId, `取消后恢复 w2 的 taskId 应清空，实际 ${JSON.stringify(w2Cancelled?.taskId)}`).toBe(undefined);
		expect(!w2Cancelled?.note?.includes("is paused"), `取消后恢复 w2 的 note 不应残留暂停提示，实际 ${JSON.stringify(w2Cancelled?.note)}`).toBeTruthy();
		expect(!runCalls.some((c) => c.name === "w2"), `resume 阶段不应再跑 w2：${JSON.stringify(runCalls)}`).toBeTruthy();
		expect(!insertCalls.some((c) => c.name === "w2"), `resume 阶段不应 insert w2：${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(!abortedMembers.includes("w2"), `resume 阶段不应 abort w2：${JSON.stringify(abortedMembers)}`).toBeTruthy();
		// 复位只动状态：已结单/取消的任务一条都不应被复活。
		expect(readTasks(paths).length, `恢复后不应复活已结单任务：${JSON.stringify(readTasks(paths).map((t) => t.taskId))}`).toBe(0);

		// —— 段 3：pending_review（已交卷待验收）不算在途 ——
		// 账本里同时挂着 tA(pending_review) 与 tB(active 在途) 时暂停，「在途」判据只认 tB：
		// 暂停期结掉 tB 后恢复，w4 必须回 idle，而 tA 那条待验收记录一个字段都不许动。
		phase = "review";
		const tA = await runtime.createTask("w4", "写任务四甲");
		const tB = await runtime.createTask("w4", "写任务四乙");
		await w4SecondStart.promise;

		const paused3 = await runtime.pauseWork("待验收期间暂停");
		expect(paused3.ok && paused3.pausedTasks === 1, `应暂停 1 条在途任务（tB），实际 ${JSON.stringify(paused3)}`).toBeTruthy();
		expect(paused3.pausedMembers.includes("w4"), `应暂停 w4：${JSON.stringify(paused3.pausedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w4")?.state, `w4 应标为 interrupted，实际 ${JSON.stringify(runtime.tracker.get("w4"))}`).toBe("interrupted");
		const w4AtPause = runtime.assignedTasksOf("w4");
		expect(w4AtPause.length === 2 && w4AtPause.some((rec) => rec.taskId === tA.taskId && rec.state === "pending_review"), `暂停那一刻 w4 账本应恰 2 条且含 tA 的 pending_review：${JSON.stringify(w4AtPause)}`).toBeTruthy();

		const doneTb = await runtime.finishTask("boss", tB.taskId, { outcome: "done", summary: "暂停期间验收" });
		expect(doneTb.ok, `暂停期间 finishTask(done) 应成功：${JSON.stringify(doneTb)}`).toBeTruthy();

		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumedReview";
		const resumed3 = await runtime.resumeWork();
		expect(resumed3.ok && !runtime.isPaused, `resumeWork 应成功：${JSON.stringify(resumed3)}`).toBeTruthy();
		expect(!resumed3.resumedMembers.includes("w4"), `w4 不应出现在 resumedMembers：${JSON.stringify(resumed3.resumedMembers)}`).toBeTruthy();

		const w4After = runtime.tracker.get("w4");
		expect(w4After?.state, `恢复后 w4 应为 idle，实际 ${JSON.stringify(w4After)}`).toBe("idle");
		expect(w4After?.taskId, `恢复后 w4 的 taskId 应清空，实际 ${JSON.stringify(w4After?.taskId)}`).toBe(undefined);
		expect(!w4After?.note?.includes("is paused"), `恢复后 w4 的 note 不应残留暂停提示，实际 ${JSON.stringify(w4After?.note)}`).toBeTruthy();
		// 复位只改状态：待验收的那条原样留在账本里，state 仍是 pending_review。
		const w4Ledger = runtime.assignedTasksOf("w4");
		expect(w4Ledger.length === 1 && w4Ledger[0]?.taskId === tA.taskId && w4Ledger[0]?.state === "pending_review", `恢复后 w4 账本应只剩 tA 且仍为 pending_review：${JSON.stringify(w4Ledger)}`).toBeTruthy();
		expect(!runCalls.some((c) => c.name === "w4"), `resume 阶段不应再跑 w4：${JSON.stringify(runCalls)}`).toBeTruthy();
		expect(!insertCalls.some((c) => c.name === "w4"), `resume 阶段不应 insert w4：${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(!abortedMembers.includes("w4"), `resume 阶段不应 abort w4：${JSON.stringify(abortedMembers)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume 工具与 /steward pause|resume 子命令端到端", async () => {
	const { createPauseTool } = __load2;
	const { createResumeTool } = __load3;
	const { runStewardCommand } = __load4;
	const dir = mkdtempSync(join(tmpdir(), "steward-pause-tools-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		runtime.pool.abort = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		let cancelledBossWait = 0;
		const pauseTool = createPauseTool(() => runtime, () => { cancelledBossWait += 1; });
		const resumeTool = createResumeTool(() => runtime);
		expect(pauseTool.exposure === "model-only" && resumeTool.exposure === "model-only", "pause/resume 工具应为 model-only").toBeTruthy();

		// 1) 全员 idle 时调用 pause 工具：提示无需暂停且不锁进暂停态。
		const idleRes = await pauseTool.execute("c1", {}, undefined, undefined, TOOL_CTX);
		const idleText = toolText(idleRes, "pause 工具提示");
		expect(cancelledBossWait, "pause 工具应先取消 boss wait").toBe(1);
		expect(idleText.includes("nothing to pause") && !runtime.isPaused, `全员 idle 时不应锁进暂停态：${idleText}`).toBeTruthy();

		// 2) w1 工作中时用工具暂停，再通过工具恢复。
		runtime.tracker.begin("w1");
		const pauseRes = await pauseTool.execute("c2", { reason: "先开个会" }, undefined, undefined, TOOL_CTX);
		const pauseText = toolText(pauseRes, "pause 工具提示");
		expect(runtime.isPaused && pauseText.includes("先开个会"), `pause 工具应暂停并带原因：${pauseText}`).toBeTruthy();
		const resumeRes = await resumeTool.execute("c3", {}, undefined, undefined, TOOL_CTX);
		const resumeText = toolText(resumeRes, "resume 工具提示");
		expect(!runtime.isPaused && resumeText.includes("阿一"), `resume 工具应恢复原工作成员：${resumeText}`).toBeTruthy();

		// 3) /steward pause 与 /steward resume 子命令端到端。
		const notices: NoticeRecord[] = [];
		let cmdCancelWait = 0;
		const deps = {
			runtime,
			ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level: string) => notices.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
			onPause: () => { cmdCancelWait += 1; },
		};
		runtime.tracker.begin("w1");
		await runStewardCommand("pause 午休一下", deps);
		expect(cmdCancelWait === 1 && runtime.isPaused, "/steward pause 应取消 boss wait 并暂停工作").toBeTruthy();
		expect(notices.at(-1)?.text.includes("午休一下"), `/steward pause 应通知原因：${JSON.stringify(notices)}`).toBeTruthy();

		await runStewardCommand("resume", deps);
		expect(!runtime.isPaused && notices.at(-1)?.text.includes("Work resumed"), `/steward resume 应恢复工作：${JSON.stringify(notices)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
