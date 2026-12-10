import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { NOTE_PAUSED, NOTE_STOPPED } from "../../src/workflow/status.ts";
import type { TaskController } from "../../src/workflow/runtime-tasks.ts";
import { expect, it } from "vitest";
import { reportFile, statusFile, stewardPaths } from "../../src/project/paths.ts";
import { locate } from "../../src/team/authz.ts";
import { updateTasks } from "../../src/workflow/task-journal.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mustOwn, WaitSignal } from "./_receipt-fixture.ts";
import { fireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { MemberMessage, ReanchorRecord, deferred, hireStaff, internals, mustGet, waitSignal } from "./_receipt-fixture.ts";


it("C10：暂停门闩期间成员被解雇并同名重招，不得把新代写成 interrupted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10-generation-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-c10", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const started = new Map<string, WaitSignal>([
			["w1", waitSignal()],
			["w2", waitSignal()],
		]);
		const entered = deferred();
		const release = deferred();
		const abortCalls: string[] = [];
		const worktreeCalls: string[] = [];
		let gated = false;

		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";
		runtime.pool.runTask = async (name, _prompt, _timeout, signal) => {
			started.get(name)?.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", text: "", error: "cancelled" };
		};
		// 只把「暂停自己的第一次 abort(w1)」挂住：同名的 fire 会再 abort 一次，那次必须立刻返回，
		// 否则 fire 卡在同一个闸门上、重招永远排不到队。
		runtime.pool.abort = async (name) => {
			abortCalls.push(name);
			if (name !== "w1" || gated) return;
			gated = true;
			entered.resolve();
			await release.promise;
		};
		internals(runtime).worktrees.isBound = (name) => name === "w1";
		internals(runtime).worktrees.releaseWorktree = async (name) => {
			worktreeCalls.push(name);
			return "";
		};

		const t1 = await runtime.createTask("w1", "写模块一");
		const t2 = await runtime.createTask("w2", "写模块二");
		await Promise.all([mustGet(started, "w1", "w1 起跑信号").promise, mustGet(started, "w2", "w2 起跑信号").promise]);

		// 起暂停：它会停在 `Promise.allSettled([...taskTargets].map(abort))` 的 w1 闸门上。
		const pausing = runtime.pauseWork("门闩期间换代");
		await entered.promise;

		// 门闩期间：解雇 w1 并同名重招第 2 代（代次由 hireMember 依 retired 推导，不能改内存 generation）。
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `门闩期间应能解雇 w1：${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
		saveTeam(paths, disk);

		release.resolve();
		const paused = await pausing;

		// 换代确实发生了（否则下面的断言只是在验旧代，等于空测）。
		expect(runtime.team.members.w1?.generation, `门闩期间 w1 应为第 2 代，实际 ${JSON.stringify(runtime.team.members.w1?.generation)}`).toBe(2);
		// 新代不得继承上一代的中断态：它不是被暂停的那个工作成员。
		expect(runtime.tracker.get("w1")?.state, `换代后的 w1 不得被写成 interrupted，实际 ${JSON.stringify(runtime.tracker.get("w1"))}`).not.toBe("interrupted");
		// 摘要与「真正写了 markPaused 的集合」同源：跳过的人必须一起消失。
		expect(!paused.pausedMembers.includes("w1"), `pausedMembers 不得含已换代的 w1：${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "w2", `应只暂停 w2，实际 ${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		// 同代正常路径一分不让：另一名真在跑的成员照旧被暂停，暂停本身没被废掉。
		expect(runtime.tracker.get("w2")?.state, `同代的 w2 应被正常暂停，实际 ${JSON.stringify(runtime.tracker.get("w2"))}`).toBe("interrupted");
		expect(runtime.tracker.get("w2")?.taskId, `w2 应保留自己的在途 taskId，实际 ${JSON.stringify(runtime.tracker.get("w2")?.taskId)}`).toBe(t2.taskId);
		expect(paused.pausedTasks, `任务快照不受换代影响，应仍为 2 条，实际 ${JSON.stringify(paused.pausedTasks)}`).toBe(2);
		expect(runtime.hasPausedTasks(), "暂停态应仍然成立（不得因换代整体作废）").toBe(true);
		expect(paused.message.includes("Paused 1 working member(s)"), `摘要里的名数应与实际一致：${paused.message}`).toBeTruthy();
		expect(t1.taskId !== t2.taskId && abortCalls.includes("w2") && worktreeCalls.includes("w1"), `前置核对：两条任务与 abort/release 路径都应走到：${JSON.stringify({ abortCalls, worktreeCalls })}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("C10-b 路B：暂停/恢复窗口里换代，不得把新代写成 interrupted，也不得留旧代的重试与暂停快照", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-b-"));
	// 闸门一律登记后在 `finally` 里兜底放行：断言中途抛错时不能留下悬空 promise。
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const warnings: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-c10b-b",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		const pauseNote = NOTE_PAUSED;
		const assertNoPauseTrace = (label: string) => {
			const status = runtime.tracker.get("w1");
			// `fire` 的 `drop()` 已经把条目删了，换代分支的契约是「不留痕」：既不许写 interrupted，
			// 也不许补 running/其它终局（是否可见交给入册流程）。
			expect(status === undefined || status.state !== "interrupted" || !String(status.note ?? "").includes(pauseNote), `${label}：新代不得带暂停中断态，实际 ${JSON.stringify(status)}`).toBeTruthy();
			expect(status === undefined || status.state !== "running", `${label}：新代不得被写成 running，实际 ${JSON.stringify(status)}`).toBeTruthy();
			expect(internals(runtime).retryMembers.get("w1"), `${label}：不得留 w1 的旧代重试记录，实际 ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(undefined);
		};

		// ---- 第一段：暂停门闩期间换代（C10 已保证暂停侧不留痕，这里守回归） ----
		let w1Aborts = 0;
		const pauseEntered = deferred();
		const pauseGate = deferred();
		gates.push(pauseGate);
		runtime.pool.abort = async (name) => {
			if (name !== "w1") return;
			w1Aborts += 1;
			// `fire` 会再 abort 一次，那次必须立刻返回，否则 fire 卡在同一个闸门上。
			if (w1Aborts > 1) return;
			pauseEntered.resolve();
			await pauseGate.promise;
		};
		// 模拟 w1 正在处理一条普通 talk（无 pending 工单），w2 空闲。
		runtime.tracker.begin("w1");
		const pausing = runtime.pauseWork("门闩期间换代");
		await pauseEntered.promise;
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `门闩期间应能解雇 w1：${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		pauseGate.resolve();
		const paused = await pausing;
		expect(paused.ok, `暂停应成功：${JSON.stringify(paused)}`).toBeTruthy();
		expect(runtime.team.members.w1?.generation, `门闩期间 w1 应为第 2 代，实际 ${JSON.stringify(runtime.team.members.w1?.generation)}`).toBe(2);
		assertNoPauseTrace("暂停换代");
		expect(!internals(runtime).pausedTalkMembers.includes("w1"), `旧代的暂停快照必须清干净，实际 ${JSON.stringify(internals(runtime).pausedTalkMembers)}`).toBeTruthy();
		expect(!internals(runtime).pausedTasks.some((task) => task.target === "w1"), `旧代任务快照不得残留：${JSON.stringify(internals(runtime).pausedTasks)}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `旧代换代后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`).toBe(false);
		// 下一次 resume 不许报「待重试」：旧代的重试记录不该存在。
		const emptyResume = await runtime.resumeWork();
		expect(!emptyResume.message.includes("awaiting retry") && !emptyResume.message.includes("failed to wake"), `换代后不得凭空报待重试：${emptyResume.message}`).toBeTruthy();

		// ---- 第二段：恢复失败那一刻已经换代（catch 分支的代次复核） ----
		runtime.pool.abort = async () => {};
		runtime.tracker.begin("w1");
		expect(runtime.tracker.get("w1")?.state, "第二段前置：w1（第 2 代）应在 running").toBe("running");
		const paused2 = await runtime.pauseWork("第二次暂停");
		expect(paused2.ok && paused2.pausedMembers.includes("w1"), `第二段应暂停 w1：${JSON.stringify(paused2)}`).toBeTruthy();
		const insertEntered = deferred();
		const insertGate = deferred();
		gates.push(insertGate);
		runtime.pool.insert = async (name, text) => {
			if (name !== "w1" || !text.includes("Work resumed; continue")) return "";
			insertEntered.resolve();
			await insertGate.promise;
			throw new Error("rack 未注册会话");
		};
		const resuming = runtime.resumeWork();
		await insertEntered.promise;
		const fired2 = await runtime.fire(["w1"]);
		expect(fired2.ok, `第二段门闩期间应能解雇 w1：${JSON.stringify(fired2)}`).toBeTruthy();
		const disk2 = loadTeam(paths);
		hireStaff(disk2, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk2);
		insertGate.resolve();
		const resumed2 = await resuming;
		expect(runtime.team.members.w1?.generation === 3 || loadTeam(paths).members.w1?.generation === 3, `第二段门闩期间 w1 应再换代，实际 ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`).toBeTruthy();
		// 失败发生在换代之后：不许把新代染成 interrupted，也不许记旧代重试、发噪音告警。
		assertNoPauseTrace("恢复失败换代");
		expect(!resumed2.resumedMembers.includes("w1"), `失败且换代时不得谎报唤醒了 w1：${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `换代导致的失败不该向 boss 告警，实际 ${JSON.stringify(warnings)}`).toBeTruthy();
		// 侧证「无旧代残条」：下一次 resume 不再报待重试，且没有悬空的待恢复项。
		const again = await runtime.resumeWork();
		expect(!again.message.includes("awaiting retry") && !again.message.includes("failed to wake"), `换代后不得凭空报待重试：${again.message}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `第二段收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`).toBe(false);

		// ---- 第三段：恢复失败那一刻成员已离册（fire 不重招） ----
		// 离册时 `undefined ?? 1` 与旧代 1 会判成「同代」，老代码因此给一个已经不在册的人落
		// interrupted 条目 + 重试记录 + 告警。这里守 `!current` 那一支。
		runtime.tracker.begin("w1");
		const paused3 = await runtime.pauseWork("第三次暂停");
		expect(paused3.ok && paused3.pausedMembers.includes("w1"), `第三段应暂停 w1：${JSON.stringify(paused3)}`).toBeTruthy();
		const departedEntered = deferred();
		const departedGate = deferred();
		gates.push(departedGate);
		runtime.pool.insert = async (name, text) => {
			if (name !== "w1" || !text.includes("Work resumed; continue")) return "";
			departedEntered.resolve();
			await departedGate.promise;
			throw new Error("rack 未注册会话");
		};
		const resuming3 = runtime.resumeWork();
		await departedEntered.promise;
		const fired3 = await runtime.fire(["w1"]);
		expect(fired3.ok, `第三段门闩期间应能解雇 w1：${JSON.stringify(fired3)}`).toBeTruthy();
		expect(!loadTeam(paths).members.w1, `第三段：w1 应已离册，实际 ${JSON.stringify(loadTeam(paths).members.w1?.name)}`).toBeTruthy();
		departedGate.resolve();
		const resumed3 = await resuming3;
		const gone = runtime.tracker.get("w1");
		expect(gone === null || gone === undefined, `离册后不得给 w1 留状态条目（尤其不得是 interrupted），实际 ${JSON.stringify(gone)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.size, `离册后不得留重试记录，实际 ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(0);
		expect(!resumed3.resumedMembers.includes("w1"), `离册时不得谎报唤醒了 w1：${JSON.stringify(resumed3.resumedMembers)}`).toBeTruthy();
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `离册导致的失败不该向 boss 告警，实际 ${JSON.stringify(warnings)}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `第三段收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`).toBe(false);
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("C10-b 路A：唤醒等待期间换代，不得给新代投递旧代 wakePrompt、也不许谎报唤醒或写 tracker 条目", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-a-"));
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const oldSession = loadTeam(paths).members.w1?.sessionFile;

		const warnings: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-c10b-a",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		runtime.tracker.hydrate();
		const inserts: MemberMessage[] = [];
		const contexts: ReanchorRecord[] = [];
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};

		runtime.tracker.begin("w1");
		const paused = await runtime.pauseWork();
		expect(paused.ok && paused.pausedMembers.includes("w1"), `前置：应暂停在跑 talk 的 w1，实际 ${JSON.stringify(paused)}`).toBeTruthy();

		// `syncMemberContext(name, true)` 是唤醒路径的唯一特征：换锚闸门只能挂这里。
		// 挂在 `pool.insert` 上会被开跑前的先期 insert 提前命中，测不到这个窗口。
		const entered = deferred();
		const gate = deferred();
		gates.push(gate);
		// 只把唤醒路径的第一次重锚挂住：`fire` 内部也会对 w1 重锚一次上下文，那次必须立刻返回，
		// 否则 fire 卡在同一个闸门上、重招永远排不到队。
		let gated = false;
		runtime.pool.setContext = async (name, ctx) => {
			contexts.push({ name, reanchor: Boolean(ctx?.reanchor), state: ctx?.state ?? "" });
			if (name !== "w1" || !ctx?.reanchor || gated) return;
			gated = true;
			entered.resolve();
			await gate.promise;
		};
		const resuming = runtime.resumeWork();
		await entered.promise;
		// 唤醒请求已发出、还没落到 insert 的这段窗口里换代。
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `唤醒窗口里应能解雇 w1：${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		gate.resolve();
		const resumed = await resuming;

		expect(runtime.team.members.w1?.generation === 2 || loadTeam(paths).members.w1?.generation === 2, `唤醒窗口里 w1 应换代，实际 ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`).toBeTruthy();
		// 唤醒请求不属于新代：不许投递旧代的 wakePrompt。
		expect(!inserts.some((one) => one.name === "w1" && one.text.includes("Work resumed; continue what was in progress")), `换代后不得向新代投递旧代唤醒：${JSON.stringify(inserts)}`).toBeTruthy();
		// 也不许谎报「重新注入状态块唤醒了 w1」。
		expect(!resumed.resumedMembers.includes("w1"), `resumedMembers 不得含已换代的 w1：${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
		expect(!resumed.message.includes("阿再(w1)"), `摘要不得声称唤醒了新代：${resumed.message}`).toBeTruthy();
		// 换代分支不留痕：`fire` 的 `drop()` 已删掉条目，这里不许补 idle、也不许写 running/暂停态。
		// 必须显式断「没有条目」：`null` 也满足 `!== "interrupted"`，只用状态词断言会漏掉这条路。
		const status = runtime.tracker.get("w1");
		expect(status === null || status === undefined, `换代后新代在 tracker 里不得有条目（fire 已 drop，不得替他补），实际 ${JSON.stringify(status)}`).toBeTruthy();
		expect(status === undefined || status.state !== "running", `新代不得被写成 running：${JSON.stringify(status)}`).toBeTruthy();
		expect(status === undefined || !String(status.note ?? "").includes(NOTE_PAUSED), `新代不得带暂停 note：${JSON.stringify(status)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.get("w1"), `不得留 w1 的旧代重试记录：${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(undefined);
		// 新代只能用它自己的会话文件，不能回落到旧代那条。
		const newSession = loadTeam(paths).members.w1?.sessionFile;
		expect(Boolean(newSession) && newSession !== oldSession, `新代应有自己的会话文件，实际 ${JSON.stringify({ oldSession, newSession })}`).toBeTruthy();
		// 旧代状态块不得再推给新代（`syncMemberContext` 里那块是换代前拍的，只能用于旧代）。
		expect(!contexts.some((one) => one.name === "w1" && !one.reanchor && (one.state ?? "").includes("阿一")), `不得把旧代状态块推给新代：${JSON.stringify(contexts)}`).toBeTruthy();
		// 收尾不留悬空待恢复项，也不误发告警。
		expect(runtime.hasPausedTasks(), `收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`).toBe(false);
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `换代不是失败，不该告警：${JSON.stringify(warnings)}`).toBeTruthy();
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("C10-b 路C：`pool.insert` 成功返回前换代，不得把「已恢复」记到新代头上", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-c-"));
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const warnings: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-c10b-c",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		// ---- 对照组：不换代时同一路径必须照常记「已恢复」，证明这道闸只在换代窗口拦 ----
		runtime.tracker.begin("w1");
		const paused1 = await runtime.pauseWork("对照暂停");
		expect(paused1.ok && paused1.pausedMembers.includes("w1"), `对照组应暂停 w1：${JSON.stringify(paused1)}`).toBeTruthy();
		const resumed1 = await runtime.resumeWork();
		expect(JSON.stringify(resumed1.resumedMembers), `对照组：未换代时必须照常记「已恢复 w1」，实际 ${JSON.stringify(resumed1.resumedMembers)}`).toBe('["w1"]');
		expect(runtime.tracker.get("w1")?.state, `对照组：未换代时唤醒后应为 running，实际 ${JSON.stringify(runtime.tracker.get("w1"))}`).toBe("running");
		expect(resumed1.message.includes("re-injected the latest state block to wake 1 previously working member(s)"), `对照组：未换代时应播报唤醒成功，实际 ${resumed1.message}`).toBeTruthy();

		// ---- 被测段：`pool.insert` 成功返回的那一刻已经换代 ----
		runtime.tracker.begin("w1");
		expect(runtime.tracker.get("w1")?.state, "被测段前置：w1 应在 running").toBe("running");
		const paused2 = await runtime.pauseWork("insert 成功返回窗口");
		expect(paused2.ok && paused2.pausedMembers.includes("w1"), `被测段应暂停 w1：${JSON.stringify(paused2)}`).toBeTruthy();
		const entered = deferred();
		const gate = deferred();
		gates.push(gate);
		const inserts: MemberMessage[] = [];
		// 闸门挂 `pool.insert`：这条缺陷的窗口就在「旧代唤醒已经投递出去、还没返回」这一段。
		// 只挂第一次唤醒，`fire` 之后的重招广播 insert 必须立刻返回。
		let gated = false;
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			if (name !== "w1" || !text.includes("Work resumed; continue") || gated) return "";
			gated = true;
			entered.resolve();
			await gate.promise;
			return "";
		};
		const resuming = runtime.resumeWork();
		await entered.promise;
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `insert 窗口里应能解雇 w1：${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		// 放闸：旧代的 insert 成功返回，这正是缺陷成立的条件。
		gate.resolve();
		const resumed2 = await resuming;

		expect(loadTeam(paths).members.w1?.generation, `insert 窗口里 w1 应换代，实际 ${JSON.stringify(loadTeam(paths).members.w1?.generation)}`).toBe(2);
		expect(inserts.some((one) => one.name === "w1" && one.text.includes("Work resumed; continue what was in progress")), `前置：旧代的 wake 必须真的投递出去了，实际 ${JSON.stringify(inserts)}`).toBeTruthy();
		// 唤醒送给了已经不存在的旧代：不许把「已恢复」记到当前这代头上。
		expect(resumed2.resumedMembers.length, `换代窗口里 insert 成功返回不得记「已恢复」，实际 ${JSON.stringify(resumed2.resumedMembers)}`).toBe(0);
		expect(resumed2.resumedTasks, `不得续跑任务，实际 ${resumed2.resumedTasks}`).toBe(0);
		expect(!resumed2.message.includes("re-injected the latest state block to wake"), `不得播报唤醒成功：${resumed2.message}`).toBeTruthy();
		const status = runtime.tracker.get("w1");
		expect(status === null || status === undefined || (status.state !== "running" && status.state !== "interrupted"), `新代不得被写成 running/interrupted，实际 ${JSON.stringify(status)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.size, `不得留待重试记录，实际 ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(0);
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `换代窗口不是失败，不该告警：${JSON.stringify(warnings)}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`).toBe(false);
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

const holdAssignedTaskWrite = (runtime: StewardRuntime) => {
	const reached = deferred<boolean>();
	const gate = deferred();
	const real = internals(runtime).tasks.mutateAssignedTasks.bind(internals(runtime).tasks);
	let armed = true;
	// 生产签名是同步的，这里的桩要 await 闸门，故在注入点显式放宽一次返回类型。
	internals(runtime).tasks.mutateAssignedTasks = ((async (mutate: never, options?: never) => {
		if (!armed) return real(mutate, options);
		armed = false;
		reached.resolve(true);
		await gate.promise;
		return real(mutate, options);
	}) as never) as unknown as TaskController["mutateAssignedTasks"];
	return { reached: () => reached.promise, release: () => gate.resolve() };
};

const holdAbort = (runtime: StewardRuntime, name: string) => {
	const reached = deferred<boolean>();
	const gate = deferred();
	const real = runtime.pool.abort.bind(runtime.pool);
	let armed = true;
	runtime.pool.abort = async (member: string) => {
		if (!armed || member !== name) return real(member);
		armed = false;
		reached.resolve(true);
		await gate.promise;
		return real(member);
	};
	return { reached: () => reached.promise, release: () => gate.resolve() };
};

const eStopScenario = (tag: string) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-e-stop-${tag}-`));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireStaff(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		{ name: "w3", codename: "阿三", role: "worker", department: "core" },
		{ name: "m1", codename: "阿话", role: "manager", department: "core" },
	]);
	saveTeam(paths, team);
	const inserts: MemberMessage[] = [];
	const started = new Map<string, WaitSignal>([
		["w1", waitSignal()],
		["w2", waitSignal()],
		["w3", waitSignal()],
	]);
	const runtime = new StewardRuntime({ cwd: dir, sessionId: `sess-e-${tag}`, deliverToBoss: () => {}, onWarning: () => {} });
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	// 工单一直挂着等 abort：只有真被停掉/暂停，runTask 才回来。
	runtime.pool.runTask = async (name, _prompt, _timeout, signal) => {
		started.get(name)?.resolve();
		await new Promise<void>((resolve) => {
			if (signal?.aborted) resolve();
			else signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		return { status: "failed", text: "", error: "cancelled" };
	};
	return { paths, runtime, inserts, started, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

it("E：暂停态 /steward stop 后凭暂停快照复位（正例 5 / 反例 9，禁泛化清 interrupted）", async () => {
	// 正例①：正式工单被暂停 → stop w1 → idle + 「已停止」+ taskId 清空。
	{
		const s = eStopScenario("pos1");
		try {
			const task = await s.runtime.createTask("w1", "写模块一");
			await mustGet(s.started, "w1", "w1 起跑信号").promise;
			const paused = await s.runtime.pauseWork("E 正例①");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `① 前置：w1 应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, `① 前置：w1 应为 interrupted：${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `① stop w1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("w1");
			expect(after?.state, `① stop 后 w1 必须复位成 idle，实际 ${JSON.stringify(after)}`).toBe("idle");
			expect(after?.note, `① note 应为「已停止」，实际 ${JSON.stringify(after?.note)}`).toBe(NOTE_STOPPED);
			expect(after && !("taskId" in after), `① taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`).toBeTruthy();
			expect(task.taskId.length, "① 前置：工单应已登记").toBeGreaterThan(0);
			expect(s.runtime.hasPausedTasks(), "① 停完后不得再报「还有暂停的任务」").toBe(false);
		} finally {
			s.cleanup();
		}
	}

	// 正例②：talk-only 暂停（只有会话在跑、没有工单）→ stop m1 → 同上。
	{
		const s = eStopScenario("pos2");
		try {
			s.runtime.tracker.begin("m1");
			const paused = await s.runtime.pauseWork("E 正例②");
			expect(paused.ok && paused.pausedMembers.includes("m1"), `② 前置：m1 应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("m1")?.state, "② 前置：m1 应为 interrupted").toBe("interrupted");

			const stopped = await s.runtime.stopWork("m1");
			expect(stopped.ok, `② stop m1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("m1");
			expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `② talk-only 停后应 idle + 已停止，实际 ${JSON.stringify(after)}`).toBeTruthy();
			expect(after && !("taskId" in after), `② taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	// 正例③：首轮唤醒失败（留下待重试记录）→ stop → 复位且待重试记录已删。
	{
		const s = eStopScenario("pos3");
		try {
			let failInserts = 1;
			s.runtime.pool.insert = async (name, text) => {
				s.inserts.push({ name, text });
				if (failInserts > 0) {
					failInserts -= 1;
					throw new Error("temporary rack failure");
				}
				return "";
			};
			s.runtime.tracker.begin("m1");
			const paused = await s.runtime.pauseWork("E 正例③");
			expect(paused.ok && paused.pausedMembers.includes("m1"), `③ 前置：m1 应被暂停：${JSON.stringify(paused)}`).toBeTruthy();

			await s.runtime.resumeWork();
			expect(internals(s.runtime).retryMembers.get("m1"), `③ 前置：应留下 m1 的待重试记录（代次 1），实际 ${JSON.stringify([...internals(s.runtime).retryMembers])}`).toBe(1);
			expect(s.runtime.tracker.get("m1")?.state, `③ 前置：唤醒失败后 m1 应仍是 interrupted：${JSON.stringify(s.runtime.tracker.get("m1"))}`).toBe("interrupted");

			const stopped = await s.runtime.stopWork("m1");
			expect(stopped.ok, `③ stop m1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("m1");
			expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `③ 待重试成员停后应 idle + 已停止，实际 ${JSON.stringify(after)}`).toBeTruthy();
			expect(internals(s.runtime).retryMembers.size, `③ 停后待重试记录必须清空，实际 ${JSON.stringify([...internals(s.runtime).retryMembers])}`).toBe(0);
		} finally {
			s.cleanup();
		}
	}

	// 正例④：暂停态 stop all → 全员 idle，三份暂停快照一起清空。
	{
		const s = eStopScenario("pos4");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await Promise.all([mustGet(s.started, "w1", "w1 起跑信号").promise, mustGet(s.started, "w2", "w2 起跑信号").promise]);
			const paused = await s.runtime.pauseWork("E 正例④");
			expect(paused.ok && paused.pausedMembers.length === 2, `④ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`).toBeTruthy();

			const stopped = await s.runtime.stopWork("all");
			expect(stopped.ok, `④ stop all 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			for (const name of ["w1", "w2"]) {
				const after = s.runtime.tracker.get(name);
				expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `④ stop all 后 ${name} 应 idle + 已停止，实际 ${JSON.stringify(after)}`).toBeTruthy();
				expect(after && !("taskId" in after), `④ ${name} 的 taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`).toBeTruthy();
			}
			// stop all 走的是另一条分支（不经 prunePausedMembers），收尾不能漏。
			expect(internals(s.runtime).pausedTasks.length === 0 && internals(s.runtime).pausedTalkMembers.length === 0 && internals(s.runtime).retryMembers.size === 0, `④ stop all 后三份暂停快照必须清空，实际 ${JSON.stringify({ tasks: internals(s.runtime).pausedTasks.length, talk: internals(s.runtime).pausedTalkMembers.length, retry: internals(s.runtime).retryMembers.size })}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	// 正例⑤：停完再 resume 不得误唤醒（insert 次数 0）。
	{
		const s = eStopScenario("pos5");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await mustGet(s.started, "w1", "w1 起跑信号").promise;
			const paused = await s.runtime.pauseWork("E 正例⑤");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑤ 前置：应能暂停：${JSON.stringify(paused)}`).toBeTruthy();
			await s.runtime.stopWork("w1");
			s.inserts.length = 0;

			const resumed = await s.runtime.resumeWork();
			expect(resumed.ok, `⑤ resume 应成功：${JSON.stringify(resumed)}`).toBeTruthy();
			expect(s.inserts.length, `⑤ 停完后 resume 不得插入任何唤醒（应 0 次），实际 ${s.inserts.length}：${JSON.stringify(s.inserts)}`).toBe(0);
			expect(resumed.resumedMembers.length, `⑤ 不得报告已唤醒成员：${JSON.stringify(resumed.resumedMembers)}`).toBe(0);
			expect(s.runtime.tracker.get("w1")?.state, `⑤ resume 不得把已停止的成员拉起来，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("idle");
		} finally {
			s.cleanup();
		}
	}

	// 反例⑥：只有历史 interrupted（进程重启无法对账）、无账本、无本次暂停快照 → stop 后仍 interrupted。
	{
		const s = eStopScenario("neg6");
		try {
			// 造「上一轮进程被杀」的遗留态：盘上写 interrupted，再按重启路径 hydrate 回内存。
			const legacy = { name: "w1", state: "interrupted", note: "上一轮中断（进程重启，无法对账）", lastEventAt: Date.now() };
			writeFileSync(statusFile(s.paths, "w1"), JSON.stringify(legacy));
			s.runtime.tracker.drop("w1");
			s.runtime.tracker.hydrate();
			expect(s.runtime.tracker.get("w1")?.state, `⑥ 前置：w1 应接续盘上的历史 interrupted：${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
			expect(internals(s.runtime).pausedTasks.length === 0 && internals(s.runtime).pausedTalkMembers.length === 0 && internals(s.runtime).retryMembers.size === 0, "⑥ 前置：本次暂停快照必须全空").toBeTruthy();

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `⑥ stop w1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("w1");
			expect(after?.state, `⑥ 只有历史 interrupted 的成员不得被泛化复位，实际 ${JSON.stringify(after)}`).toBe("interrupted");
			expect(after?.note, `⑥ 诊断文案必须原样保留，实际 ${JSON.stringify(after?.note)}`).toBe("上一轮中断（进程重启，无法对账）");
		} finally {
			s.cleanup();
		}
	}

	// 反例⑦：只停同批中的 w2，手上仍有在途活的 w1 必须保持 interrupted，resume 后回升。
	{
		const s = eStopScenario("neg7");
		try {
			const t1 = await s.runtime.createTask("w1", "写模块一");
			const t2 = await s.runtime.createTask("w2", "写模块二");
			await Promise.all([mustGet(s.started, "w1", "w1 起跑信号").promise, mustGet(s.started, "w2", "w2 起跑信号").promise]);
			const paused = await s.runtime.pauseWork("E 反例⑦");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑦ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`).toBeTruthy();

			const stopped = await s.runtime.stopWork("w2");
			expect(stopped.ok, `⑦ stop w2 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			const w2 = s.runtime.tracker.get("w2");
			expect(w2?.state === "idle" && w2?.note === NOTE_STOPPED, `⑦ 被 stop 的 w2 应复位，实际 ${JSON.stringify(w2)}`).toBeTruthy();
			// 停掉的工单会把报告摘掉（被上级取消时也一样）：报告还在盘上会被读成「已结算」，
			// 这一步是重启会话来对账的真实前置，不删就等于让 w2 的残留把 w1 的恢复一起卡住。
			rmSync(s.runtime.worktreeOf(t2.taskId)?.path ?? join(tmpdir(), "none"), { recursive: true, force: true });
			updateTasks(s.paths, (tasks) => tasks.filter((task) => task.taskId !== t2.taskId));
			rmSync(reportFile(s.paths, t2.taskId), { force: true });
			internals(s.runtime).pending.delete(t2.taskId);
			// w1 也在暂停快照里，但它手上还有别的在途活（这次 stop 只清 w2 的），不得被判成「闲着」。
			expect(s.runtime.tracker.get("w1")?.state, `⑦ 仍有在途账本的 w1 不得被复位，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
			// 收尾只许动「本次真被停掉的那些人」：w1 的暂停快照必须原样留着，下一步 resume 才唤得醒他。
			expect(internals(s.runtime).pausedTasks.some((task) => task.target === "w1"), `⑦ 前置：w1 的暂停快照不得被 w2 的 stop 顺带摘掉，实际 ${JSON.stringify(internals(s.runtime).pausedTasks.map((task) => task.target))}`).toBeTruthy();

			// 恢复走的是同一份暂停快照：w1 该被排回回合，w2 已停掉不该再起。
			s.started.set("w1", waitSignal());
			const resumed = await s.runtime.resumeWork();
			expect(resumed.ok, `⑦ resume 应成功：${JSON.stringify(resumed)}`).toBeTruthy();
			await mustGet(s.started, "w1", "w1 起跑信号").promise;
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state, `⑦ 恢复后 w1 必须重新开工，实际 ${JSON.stringify(w1After)}`).toBe("running");
			expect(w1After?.taskId, `⑦ 恢复后 w1 应带回自己的 taskId，实际 ${JSON.stringify(w1After?.taskId)}`).toBe(t1.taskId);
			expect(s.runtime.tracker.get("w2")?.state, `⑦ 已停掉的 w2 不得被同一次恢复拉起来，实际 ${JSON.stringify(s.runtime.tracker.get("w2"))}`).toBe("idle");
		} finally {
			s.cleanup();
		}
	}

	// 反例⑦b：同一批里被 stop 的那位，账本上还挂着没被本次停活覆盖的在途记录 → 不得复位。
	// 造法：停活已经 abort、账本还没清的窗口里补一条「崩溃遗留」账本（不在 tasks.json、也不在 pending），
	// 它不在停活快照里，不会被「按身份精确删」带走 —— 停完仍挂在名下。
	{
		const s = eStopScenario("neg7b");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await mustGet(s.started, "w1", "w1 起跑信号").promise;
			const paused = await s.runtime.pauseWork("E 反例⑦b");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑦b 前置：w1 应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			const gate = deferred();
			const entered = deferred();
			s.runtime.pool.abort = async () => {
				entered.resolve();
				await gate.promise;
			};
			const stopping = s.runtime.stopWork("w1");
			await entered.promise;
			internals(s.runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-20261202132829-000000000000", {
					taskId: "t-20261202132829-000000000000",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					assignerDepartment: "核心",
					assignerGeneration: 1,
					text: "崩溃前派下的另一条活",
					state: "queued",
					reportPath: reportFile(s.paths, "t-20261202132829-000000000000"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			gate.resolve();
			const stopped = await stopping;
			expect(stopped.ok, `⑦b stop w1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			expect(s.runtime.assignedTasksOf("w1").some((rec) => rec.state === "active" || rec.state === "queued"), `⑦b 前置：遗留账本记录应仍在，实际 ${JSON.stringify(s.runtime.assignedTasksOf("w1"))}`).toBeTruthy();
			// 手上还有没停掉的活：复位成 idle 会让面板说「闲着」而实际还有单子挂着。
			expect(s.runtime.tracker.get("w1")?.state, `⑦b 账本仍有在途记录的成员不得被复位，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
		} finally {
			s.cleanup();
		}
	}

	// 反例⑧：待重试记录属于旧代（gen1），当前成员已是 gen2 → 不得拿旧记录复位新代。
	{
		const s = eStopScenario("neg8");
		try {
			const fired = await s.runtime.fire(["m1"]);
			expect(fired.ok, `⑧ 前置：应能暂离 m1：${JSON.stringify(fired)}`).toBeTruthy();
			const disk = loadTeam(s.paths);
			hireStaff(disk, s.paths, [{ name: "m1", codename: "阿新", role: "manager", department: "core" }]);
			saveTeam(s.paths, disk);
			s.runtime.reload();
			expect(s.runtime.team.members.m1?.generation, `⑧ 前置：m1 应为第 2 代，实际 ${JSON.stringify(s.runtime.team.members.m1?.generation)}`).toBe(2);
			// 旧代留下的待重试记录（值=1）与当前新代（2）不一致：那不是「新代被暂停过」。
			internals(s.runtime).retryMembers.set("m1", 1);
			s.runtime.tracker.markPaused("m1");
			expect(s.runtime.tracker.get("m1")?.state, "⑧ 前置：m1 应为 interrupted").toBe("interrupted");

			const stopped = await s.runtime.stopWork("m1");
			expect(stopped.ok, `⑧ stop m1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			expect(s.runtime.tracker.get("m1")?.state, `⑧ 旧代待重试记录不得让新代被复位，实际 ${JSON.stringify(s.runtime.tracker.get("m1"))}`).toBe("interrupted");
		} finally {
			s.cleanup();
		}
	}

	// 反例⑨：正常在途（无暂停）的 stop 不回归：仍是「停下 + 空闲」，不得被写成暂停态。
	// 备注文案归被停工单的结算管（`last task failed: cancelled` 或 `已停止`，看谁最后落笔），
	// 这里只钉两条不会漂的：状态回 idle、暂停标记不得出现在没被暂停过的人身上。
	{
		const s = eStopScenario("neg9");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await mustGet(s.started, "w1", "w1 起跑信号").promise;
			expect(s.runtime.tracker.get("w1")?.state, `⑨ 前置：w1 应为 running，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("running");

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `⑨ stop w1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("w1");
			expect(after?.state, `⑨ 正常在途 stop 应回 idle，实际 ${JSON.stringify(after)}`).toBe("idle");
			expect(after?.note, `⑨ 没被暂停过的成员不得留下暂停文案，实际 ${JSON.stringify(after?.note)}`).not.toBe(NOTE_PAUSED);
			expect(after && !("taskId" in after), `⑨ taskId 必须清空，实际 ${JSON.stringify(after?.taskId)}`).toBeTruthy();
			expect(s.runtime.hasPausedTasks(), "⑨ 正常 stop 不得造出暂停快照").toBe(false);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑫：两名 talk-only 暂停成员、都零账本，停活途中代号互换 —— 只有**实际被停的那位**可以复位，
	// 另一位必须原样留在暂停名单里。这一条专门钉「以无活代替实际目标」：两位都过得了「没活可恢复」那
	// 道闸，靠事后 `locate` 的并集会让两个人一起被剪掉。
	{
		const s = eStopScenario("neg12");
		try {
			s.runtime.tracker.begin("w1");
			s.runtime.tracker.begin("w2");
			const paused = await s.runtime.pauseWork("E 反例⑫");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑫ 前置：w1/w2 都应被暂停（talk-only）：${JSON.stringify(paused)}`).toBeTruthy();
			expect(internals(s.runtime).pausedTasks.length, `⑫ 前置：本轮不应有在途任务快照：${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBe(0);
			expect(internals(s.runtime).pausedTalkMembers.length, `⑫ 前置：两位都应在 talk-only 快照里：${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBe(2);
			expect(locate(s.runtime.team, "阿一")?.name, "⑫ 前置：代号「阿一」此刻应指向 w1").toBe("w1");

			// 闸门挂在 roster 对 w1 的停活上：roster 已按请求这一刻的花名册解析出「这次停 w1」。
			const halt = holdAbort(s.runtime, "w1");
			const stopping = s.runtime.stopWork("阿一");
			expect(await halt.reached(), "⑫ 前置：应能停在停 w1 的那次 abort 上").toBeTruthy();
			// 另一个前台在同一窗口里把两人的代号对调：此后 locate('阿一') 指向 w2。
			const disk = loadTeam(s.paths);
			mustOwn(disk.members, "w1", "成员 w1").codename = "阿二";
			mustOwn(disk.members, "w2", "成员 w2").codename = "阿一";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑫ stop 阿一 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(locate(s.runtime.team, "阿一")?.name, `⑫ 前置：await 之后代号应已指向 w2，实际 ${JSON.stringify(locate(s.runtime.team, "阿一")?.name)}`).toBe("w2");

			// 被停的 w1 复位成 idle，并从 talk-only 暂停名单里摘掉。
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state === "idle" && w1After?.note === NOTE_STOPPED, `⑫ 被停掉的 w1 应复位，实际 ${JSON.stringify(w1After)}`).toBeTruthy();
			expect(!internals(s.runtime).pausedTalkMembers.includes("w1"), `⑫ w1 应被摘出暂停名单，实际 ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			// 代号新主人 w2 根本没被停：必须原样停在暂停态、仍留在名单里，否则下一次 resume 唤不醒它。
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state, `⑫ 未被停的 w2 不得被误复位，实际 ${JSON.stringify(w2After)}`).toBe("interrupted");
			expect(w2After?.note, `⑫ w2 的暂停文案必须原样，实际 ${JSON.stringify(w2After?.note)}`).toBe(NOTE_PAUSED);
			expect(internals(s.runtime).pausedTalkMembers.includes("w2"), `⑫ w2 必须仍在暂停名单里，实际 ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			const resumed = await s.runtime.resumeWork();
			expect(resumed.resumedMembers.includes("w2"), `⑫ 下一次 resume 必须仍能拾起 w2，实际 ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
			expect(s.inserts.some((call) => call.name === "w2"), `⑫ 下一次 resume 必须给 w2 插唤醒消息，实际 ${JSON.stringify(s.inserts.map((c) => c.name))}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	// 反例⑩：停活途中（另一前台已把 w1 解雇并同名重招成第 2 代）→ 新代不得被这次 stop 认领。
	{
		const s = eStopScenario("neg10");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await Promise.all([mustGet(s.started, "w1", "w1 起跑信号").promise, mustGet(s.started, "w2", "w2 起跑信号").promise]);
			const paused = await s.runtime.pauseWork("E 反例⑩");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑩ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, "⑩ 前置：w1 应为 interrupted").toBe("interrupted");

			// 闸门挂在 roster 复核之后、账本清理之前（花名册提交前最后一次读盘的位置）：这里正好是
			// 「停活已在锁内跑过、runtime 还没开始收尾」的窗口，与真实并发换代的时间点一致。
			const halt = holdAssignedTaskWrite(s.runtime);
			const stopping = s.runtime.stopWork("w1");
			expect(await halt.reached(), "⑩ 前置：应能停在停活锁内那一步").toBeTruthy();
			// 另一个前台解雇 w1 并同名重招：盘上代次变 2，本进程内存仍是 1。
			const before = loadTeam(s.paths);
			fireMembers(before, s.paths, ["w1"]);
			saveTeam(s.paths, before);
			const after = loadTeam(s.paths);
			hireStaff(after, s.paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
			saveTeam(s.paths, after);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑩ stop w1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();

			// 新代确实存在（否则下面只是在验旧代，等于空测）。
			expect(s.runtime.team.members.w1?.generation, `⑩ 前置：w1 应为第 2 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(2);
			// 新代从没被暂停过：既不得被写成 interrupted，也不得被这次旧代的 stop 写成「已停止」。
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state, `⑩ 换代后的 w1 不得被这次 stop 复位成 idle，实际 ${JSON.stringify(w1After)}`).not.toBe("idle");
			expect(w1After?.note, `⑩ 换代后的 w1 不得被写成「已停止」，实际 ${JSON.stringify(w1After?.note)}`).not.toBe(NOTE_STOPPED);
			// 注：`interrupted` 本身按名字落在 status 文件上，换代后新代读到的仍是旧名的暂态 —— 那是另一条
			// 按名复用的既有语义（C10 域），不归本单；这里只钉「本次 stop 不得把新代认领成已停止」。
			// 同批里没被点名、也没被换代的那位必须原样停在暂停态（stop 只作用于被点名的成员）。
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state === "interrupted" && w2After?.note === NOTE_PAUSED, `⑩ w2 应保持暂停态，实际 ${JSON.stringify(w2After)}`).toBeTruthy();
			// 旧代那条快照必须仍标着第 1 代：被改写成第 2 代就等于把新代认领成「暂停过」，
			// 下一次 resume 会照着它去唤醒一个从没被暂停的人。
			const w1Snap = internals(s.runtime).pausedTasks.find((task) => task.target === "w1");
			expect(w1Snap?.generation, `⑩ 旧代快照的代次必须保持 1，实际 ${JSON.stringify(w1Snap && [w1Snap.target, w1Snap.generation])}`).toBe(1);
			const resumed = await s.runtime.resumeWork();
			expect(!resumed.resumedMembers.includes("w1"), `⑩ 下一次 resume 不得唤醒换代后的 w1，实际 ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
			expect(!s.inserts.some((call) => call.name === "w1"), `⑩ 下一次 resume 不得给 w1 插入唤醒消息，实际 ${JSON.stringify(s.inserts.map((c) => c.name))}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	// 反例⑬：暂停快照属第 1 代，停活请求落在同名第 2 代身上（另一前台已把它解雇并同名重招）——
	// 交集必须比代次，新代不得被旧代的暂停快照认领成「已停止」。
	{
		const s = eStopScenario("neg13");
		try {
			s.runtime.tracker.begin("w1");
			const paused = await s.runtime.pauseWork("E 反例⑬");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑬ 前置：w1 应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, "⑬ 前置：w1 应为 interrupted").toBe("interrupted");
			expect(internals(s.runtime).pausedTalkMembers.includes("w1"), `⑬ 前置：w1 应在 talk-only 快照里：${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			// 另一个前台（本进程未 reload）把 w1 解雇并同名重招成第 2 代，代号沿用「阿一」。
			const disk = loadTeam(s.paths);
			fireMembers(disk, s.paths, ["w1"]);
			saveTeam(s.paths, disk);
			const next = loadTeam(s.paths);
			hireStaff(next, s.paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
			saveTeam(s.paths, next);
			expect(s.runtime.team.members.w1?.generation, `⑬ 前置：本进程内存仍应是第 1 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(1);

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `⑬ stop w1 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(s.runtime.team.members.w1?.generation, `⑬ 前置：盘上 w1 应是第 2 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(2);
			const fresh = s.runtime.tracker.get("w1");
			expect(fresh?.state, `⑬ 同名第 2 代 w1 不得被旧代的暂停快照复位成 idle，实际 ${JSON.stringify(fresh)}`).not.toBe("idle");
			expect(fresh?.note, `⑬ 同名第 2 代 w1 不得被写成「已停止」，实际 ${JSON.stringify(fresh?.note)}`).not.toBe(NOTE_STOPPED);
		} finally {
			s.cleanup();
		}
	}

	// 反例⑪：请求写代号，停活途中代号被改派给另一个人 → 必须按 roster 实际停掉的那位收尾，
	// 不得按 await 后重解析的代号去 prune（那会删掉别人仍在等待 resume 的暂停快照）。
	{
		const s = eStopScenario("neg11");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await s.runtime.createTask("w3", "写模块三");
			await Promise.all([mustGet(s.started, "w1", "w1 起跑信号").promise, mustGet(s.started, "w2", "w2 起跑信号").promise, mustGet(s.started, "w3", "w3 起跑信号").promise]);
			const paused = await s.runtime.pauseWork("E 反例⑪");
			expect(paused.ok && paused.pausedMembers.length === 3, `⑪ 前置：w1/w2/w3 都应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			// 请求用代号「阿二」，此刻 roster 会解析到 w2。
			expect(locate(s.runtime.team, "阿二")?.name, "⑪ 前置：代号「阿二」此刻应指向 w2").toBe("w2");

			// 闸门挂在 roster 对 w2 的停活上：roster 已解析出「这次停 w2」，本进程还没走完 await。
			const halt = holdAbort(s.runtime, "w2");
			const stopping = s.runtime.stopWork("阿二");
			expect(await halt.reached(), "⑪ 前置：应能停在停 w2 的那次 abort 上").toBeTruthy();
			// 另一个前台只改代号：阿二 从 w2 名下摘走、改挂 w3（两人代次都不变）。
			const disk = loadTeam(s.paths);
			mustOwn(disk.members, "w2", "成员 w2").codename = "阿二汤";
			mustOwn(disk.members, "w3", "成员 w3").codename = "阿二";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑪ stop 阿二 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(locate(s.runtime.team, "阿二")?.name, `⑪ 前置：await 之后代号应已指向 w3，实际 ${JSON.stringify(locate(s.runtime.team, "阿二")?.name)}`).toBe("w3");

			// 真被停活的是 w2：它必须复位成 idle + 「已停止」，且它的暂停快照被摘掉。
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state === "idle" && w2After?.note === NOTE_STOPPED, `⑪ 被停掉的 w2 应复位，实际 ${JSON.stringify(w2After)}`).toBeTruthy();
			expect(!internals(s.runtime).pausedTasks.some((task) => task.target === "w2"), `⑪ w2 的暂停快照应被摘掉，实际 ${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBeTruthy();
			// 代号新主人 w3 根本没被这次停活动过：状态与快照都必须原样留着，否则下一次 resume 唤不醒它。
			const w3After = s.runtime.tracker.get("w3");
			expect(w3After?.state, `⑪ 代号新主人 w3 不得被误复位，实际 ${JSON.stringify(w3After)}`).toBe("interrupted");
			expect(w3After?.note, `⑪ w3 的暂停文案必须原样，实际 ${JSON.stringify(w3After?.note)}`).toBe(NOTE_PAUSED);
			expect(internals(s.runtime).pausedTasks.some((task) => task.target === "w3"), `⑪ w3 的暂停快照不得被删，实际 ${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBeTruthy();
			const resumed = await s.runtime.resumeWork();
			expect(resumed.resumedMembers.includes("w3"), `⑪ 下一次 resume 必须仍能拾起 w3，实际 ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	}
});
