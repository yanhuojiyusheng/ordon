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
		// Only hold "the first abort(w1) of the pause itself": a same-name fire aborts once more and that call must return immediately,
		// otherwise fire blocks on the same gate and the rehire never gets queued.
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

		// Start the pause: it parks on the w1 gate of `Promise.allSettled([...taskTargets].map(abort))`.
		const pausing = runtime.pauseWork("门闩期间换代");
		await entered.promise;

		// While latched: fire w1 and rehire generation 2 under the same name (the generation derives from retired in hireMember; the in-memory generation must not be edited).
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `门闩期间应能解雇 w1：${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "阿新", role: "worker", department: "core" }]);
		saveTeam(paths, disk);

		release.resolve();
		const paused = await pausing;

		// The generation really changed (otherwise the assertions below only test the old generation, i.e. a vacuous test).
		expect(runtime.team.members.w1?.generation, `门闩期间 w1 应为第 2 代，实际 ${JSON.stringify(runtime.team.members.w1?.generation)}`).toBe(2);
		// The new generation must not inherit the previous one's interrupted state: it is not the working member that was paused.
		expect(runtime.tracker.get("w1")?.state, `换代后的 w1 不得被写成 interrupted，实际 ${JSON.stringify(runtime.tracker.get("w1"))}`).not.toBe("interrupted");
		// The summary shares its source with "the set that really wrote markPaused": skipped members must disappear with it.
		expect(!paused.pausedMembers.includes("w1"), `pausedMembers 不得含已换代的 w1：${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "w2", `应只暂停 w2，实际 ${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		// The same-generation normal path loses nothing: another member actually running is still paused, so the pause itself is not broken.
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
	// Every gate is registered and then released in `finally`: a mid-assertion throw must not leave a dangling promise.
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
			// `fire`'s `drop()` already removed the entry, and the generation-change branch contract is "leave no trace": no interrupted write,
			// and no running or other terminal state either (whether it is visible is up to the enrolment flow).
			expect(status === undefined || status.state !== "interrupted" || !String(status.note ?? "").includes(pauseNote), `${label}：新代不得带暂停中断态，实际 ${JSON.stringify(status)}`).toBeTruthy();
			expect(status === undefined || status.state !== "running", `${label}：新代不得被写成 running，实际 ${JSON.stringify(status)}`).toBeTruthy();
			expect(internals(runtime).retryMembers.get("w1"), `${label}：不得留 w1 的旧代重试记录，实际 ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(undefined);
		};

		// ---- Phase 1: generation change while the pause gate is held (C10 already guarantees no trace on the pause side; this guards regressions) ----
		let w1Aborts = 0;
		const pauseEntered = deferred();
		const pauseGate = deferred();
		gates.push(pauseGate);
		runtime.pool.abort = async (name) => {
			if (name !== "w1") return;
			w1Aborts += 1;
			// `fire` aborts once more and that call must return immediately, otherwise fire blocks on the same gate.
			if (w1Aborts > 1) return;
			pauseEntered.resolve();
			await pauseGate.promise;
		};
		// Simulate w1 handling an ordinary talk (no pending task) while w2 is idle.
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
		// The next resume must not report "awaiting retry": the old generation's retry record must not exist.
		const emptyResume = await runtime.resumeWork();
		expect(!emptyResume.message.includes("awaiting retry") && !emptyResume.message.includes("failed to wake"), `换代后不得凭空报待重试：${emptyResume.message}`).toBeTruthy();

		// ---- Phase 2: the generation had already changed at the moment recovery failed (generation re-check in the catch branch) ----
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
		// The failure happened after the generation change: the new generation must not be painted interrupted, no old-generation retry may be recorded, and no noisy warning may be emitted.
		assertNoPauseTrace("恢复失败换代");
		expect(!resumed2.resumedMembers.includes("w1"), `失败且换代时不得谎报唤醒了 w1：${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `换代导致的失败不该向 boss 告警，实际 ${JSON.stringify(warnings)}`).toBeTruthy();
		// Side evidence of "no stale entry left": the next resume reports no retry and no dangling pending-recovery item remains.
		const again = await runtime.resumeWork();
		expect(!again.message.includes("awaiting retry") && !again.message.includes("failed to wake"), `换代后不得凭空报待重试：${again.message}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `第二段收尾后不应再有待恢复项，实际 ${runtime.hasPausedTasks()}`).toBe(false);

		// ---- Phase 3: the member had already left the roster when the recovery failed (fire does not rehire) ----
		// On roster departure `undefined ?? 1` matches the old generation 1, so the old code wrote an interrupted entry plus a retry record plus a
		// warning for someone no longer enrolled. This guards the `!current` branch.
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

		// `syncMemberContext(name, true)` is the only signature of the wake path: the re-anchor gate can only hang there.
		// Hanging it on `pool.insert` would be hit early by the pre-start insert and never exercise this window.
		const entered = deferred();
		const gate = deferred();
		gates.push(gate);
		// Only hold the wake path's first re-anchor: `fire` also re-anchors w1's context once, and that call must return immediately,
		// otherwise fire blocks on the same gate and the rehire never gets queued.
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
		// Change the generation inside the window between the wake request being sent and it reaching insert.
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `唤醒窗口里应能解雇 w1：${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "阿再", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		gate.resolve();
		const resumed = await resuming;

		expect(runtime.team.members.w1?.generation === 2 || loadTeam(paths).members.w1?.generation === 2, `唤醒窗口里 w1 应换代，实际 ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`).toBeTruthy();
		// The wake request does not belong to the new generation: the old generation's wakePrompt must not be delivered.
		expect(!inserts.some((one) => one.name === "w1" && one.text.includes("Work resumed; continue what was in progress")), `换代后不得向新代投递旧代唤醒：${JSON.stringify(inserts)}`).toBeTruthy();
		// And it must not falsely claim that "re-injecting the status block woke w1".
		expect(!resumed.resumedMembers.includes("w1"), `resumedMembers 不得含已换代的 w1：${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
		expect(!resumed.message.includes("阿再(w1)"), `摘要不得声称唤醒了新代：${resumed.message}`).toBeTruthy();
		// The generation-change branch leaves no trace: `fire`'s `drop()` already removed the entry, so no idle write is allowed here, nor running/paused state.
		// Assert explicitly that there is no entry: `null` also satisfies `!== "interrupted"`, so a state-word-only assertion would miss this path.
		const status = runtime.tracker.get("w1");
		expect(status === null || status === undefined, `换代后新代在 tracker 里不得有条目（fire 已 drop，不得替他补），实际 ${JSON.stringify(status)}`).toBeTruthy();
		expect(status === undefined || status.state !== "running", `新代不得被写成 running：${JSON.stringify(status)}`).toBeTruthy();
		expect(status === undefined || !String(status.note ?? "").includes(NOTE_PAUSED), `新代不得带暂停 note：${JSON.stringify(status)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.get("w1"), `不得留 w1 的旧代重试记录：${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(undefined);
		// The new generation may only use its own session file and must not fall back to the old generation's.
		const newSession = loadTeam(paths).members.w1?.sessionFile;
		expect(Boolean(newSession) && newSession !== oldSession, `新代应有自己的会话文件，实际 ${JSON.stringify({ oldSession, newSession })}`).toBeTruthy();
		// The old generation's status block must not be pushed to the new one (the block in `syncMemberContext` was snapshotted before the change and only fits the old generation).
		expect(!contexts.some((one) => one.name === "w1" && !one.reanchor && (one.state ?? "").includes("阿一")), `不得把旧代状态块推给新代：${JSON.stringify(contexts)}`).toBeTruthy();
		// Close out without dangling pending-recovery items and without spurious warnings.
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

		// ---- Control group: without a generation change the same path must still record "recovered", proving this gate only fires in the change window ----
		runtime.tracker.begin("w1");
		const paused1 = await runtime.pauseWork("对照暂停");
		expect(paused1.ok && paused1.pausedMembers.includes("w1"), `对照组应暂停 w1：${JSON.stringify(paused1)}`).toBeTruthy();
		const resumed1 = await runtime.resumeWork();
		expect(JSON.stringify(resumed1.resumedMembers), `对照组：未换代时必须照常记「已恢复 w1」，实际 ${JSON.stringify(resumed1.resumedMembers)}`).toBe('["w1"]');
		expect(runtime.tracker.get("w1")?.state, `对照组：未换代时唤醒后应为 running，实际 ${JSON.stringify(runtime.tracker.get("w1"))}`).toBe("running");
		expect(resumed1.message.includes("re-injected the latest state block to wake 1 previously working member(s)"), `对照组：未换代时应播报唤醒成功，实际 ${resumed1.message}`).toBeTruthy();

		// ---- Case under test: the generation had already changed when `pool.insert` returned success ----
		runtime.tracker.begin("w1");
		expect(runtime.tracker.get("w1")?.state, "被测段前置：w1 应在 running").toBe("running");
		const paused2 = await runtime.pauseWork("insert 成功返回窗口");
		expect(paused2.ok && paused2.pausedMembers.includes("w1"), `被测段应暂停 w1：${JSON.stringify(paused2)}`).toBeTruthy();
		const entered = deferred();
		const gate = deferred();
		gates.push(gate);
		const inserts: MemberMessage[] = [];
		// Hang the gate on `pool.insert`: this defect's window is exactly "the old-generation wake was delivered and has not returned yet".
		// Hold only the first wake; the rehire broadcast insert after `fire` must return immediately.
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
		// Release: the old generation's insert returns success, which is precisely the defect condition.
		gate.resolve();
		const resumed2 = await resuming;

		expect(loadTeam(paths).members.w1?.generation, `insert 窗口里 w1 应换代，实际 ${JSON.stringify(loadTeam(paths).members.w1?.generation)}`).toBe(2);
		expect(inserts.some((one) => one.name === "w1" && one.text.includes("Work resumed; continue what was in progress")), `前置：旧代的 wake 必须真的投递出去了，实际 ${JSON.stringify(inserts)}`).toBeTruthy();
		// The wake went to an old generation that no longer exists: "recovered" must not be recorded against the current one.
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
	// The production signature is synchronous while the stub here awaits a gate, so the return type is widened once at the injection point.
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
	// The task stays in flight waiting for abort: runTask only returns once it is really stopped/paused.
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
	// Positive (1): a formal task is paused -> stop w1 -> idle plus "stopped" plus a cleared taskId.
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

	// Positive (2): a talk-only pause (only the session runs, no task) -> stop m1 -> as above.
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

	// Positive (3): the first wake failed (leaving a retry record) -> stop -> reset with the retry record removed.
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

	// Positive (4): stop all while paused -> everyone idle and all three pause snapshots cleared.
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
			// stop all takes a different branch (it skips prunePausedMembers), so the close-out must not be missed.
			expect(internals(s.runtime).pausedTasks.length === 0 && internals(s.runtime).pausedTalkMembers.length === 0 && internals(s.runtime).retryMembers.size === 0, `④ stop all 后三份暂停快照必须清空，实际 ${JSON.stringify({ tasks: internals(s.runtime).pausedTasks.length, talk: internals(s.runtime).pausedTalkMembers.length, retry: internals(s.runtime).retryMembers.size })}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	// Positive (5): a resume after stopping must not wake anyone spuriously (insert count is 0).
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

	// Negative (6): historical interrupted only (a process restart cannot reconcile), no ledger, no pause snapshot from this run -> still interrupted after stop.
	{
		const s = eStopScenario("neg6");
		try {
			// Build the leftover state of "the previous process was killed": write interrupted to disk and hydrate it back into memory through the restart path.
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

	// Negative (7): stop only w2 of the batch; w1, which still owns in-flight work, must stay interrupted and come back after resume.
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
			// A stopped task's report is removed (the same happens on a superior's cancellation): a report left on disk reads as "settled",
			// and this step is the real precondition for a restarted session to reconcile, so skipping it lets w2's leftovers block w1's recovery.
			rmSync(s.runtime.worktreeOf(t2.taskId)?.path ?? join(tmpdir(), "none"), { recursive: true, force: true });
			updateTasks(s.paths, (tasks) => tasks.filter((task) => task.taskId !== t2.taskId));
			rmSync(reportFile(s.paths, t2.taskId), { force: true });
			internals(s.runtime).pending.delete(t2.taskId);
			// w1 is also in the pause snapshot but still owns other in-flight work (this stop cleared only w2's), so it must not be judged "idle".
			expect(s.runtime.tracker.get("w1")?.state, `⑦ 仍有在途账本的 w1 不得被复位，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
			// The close-out may only touch "the members really stopped this time": w1's pause snapshot must stay verbatim so the next resume can wake it.
			expect(internals(s.runtime).pausedTasks.some((task) => task.target === "w1"), `⑦ 前置：w1 的暂停快照不得被 w2 的 stop 顺带摘掉，实际 ${JSON.stringify(internals(s.runtime).pausedTasks.map((task) => task.target))}`).toBeTruthy();

			// Recovery uses the same pause snapshot: w1 must be queued back into a round while w2 is already stopped and must not start.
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

	// Negative (7b): the member stopped in this batch still holds an in-flight ledger record this stop did not cover -> no reset.
	// Construction: inside the window where the stop already aborted but the ledger is not cleared, add one "crash leftover" ledger record (absent from tasks.json and pending),
	// which is not in the stop snapshot and therefore survives the "delete by exact identity" — it stays attached after the stop.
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
			// Still owning work this stop did not stop: resetting to idle would make the panel say "idle" while a task is still attached.
			expect(s.runtime.tracker.get("w1")?.state, `⑦b 账本仍有在途记录的成员不得被复位，实际 ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
		} finally {
			s.cleanup();
		}
	}

	// Negative (8): the retry record belongs to the old generation (gen1) while the member is already gen2 -> the old record must not reset the new generation.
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
			// The old generation's retry record (value 1) disagrees with the current new generation (2): that is not "the new generation was paused".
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

	// Negative (9): a normal in-flight stop with no pause must not regress: still "stopped + idle", never written as paused.
	// The note copy belongs to the stop-triggering task's settle (`last task failed: cancelled` or "stopped", whoever writes last),
	// so this only pins the two stable facts: the state returns to idle, and no pause marker may appear on a member never paused.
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

	// Negative (12): two talk-only paused members with zero ledger entries swap codenames mid-stop — only the one **actually stopped** may be reset,
	// the other must stay in the pause list verbatim. This pins "substituting absence for the real target": both pass the "nothing to recover"
	// gate, and a post-hoc `locate` union would prune both of them.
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

			// The gate hangs on the roster's stop of w1: the roster already resolved "stop w1 this time" from the roster at request time.
			const halt = holdAbort(s.runtime, "w1");
			const stopping = s.runtime.stopWork("阿一");
			expect(await halt.reached(), "⑫ 前置：应能停在停 w1 的那次 abort 上").toBeTruthy();
			// Another foreground swaps the two codenames in the same window: from then on locate('a-yi') points at w2.
			const disk = loadTeam(s.paths);
			mustOwn(disk.members, "w1", "成员 w1").codename = "阿二";
			mustOwn(disk.members, "w2", "成员 w2").codename = "阿一";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑫ stop 阿一 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(locate(s.runtime.team, "阿一")?.name, `⑫ 前置：await 之后代号应已指向 w2，实际 ${JSON.stringify(locate(s.runtime.team, "阿一")?.name)}`).toBe("w2");

			// The stopped w1 is reset to idle and removed from the talk-only pause list.
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state === "idle" && w1After?.note === NOTE_STOPPED, `⑫ 被停掉的 w1 应复位，实际 ${JSON.stringify(w1After)}`).toBeTruthy();
			expect(!internals(s.runtime).pausedTalkMembers.includes("w1"), `⑫ w1 应被摘出暂停名单，实际 ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			// The codename's new owner w2 was never stopped: it must stay paused verbatim and remain in the list, otherwise the next resume cannot wake it.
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
	// Negative (10): mid-stop another foreground fires w1 and rehires it under the same name as generation 2 -> the new generation must not be claimed by this stop.
	{
		const s = eStopScenario("neg10");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await Promise.all([mustGet(s.started, "w1", "w1 起跑信号").promise, mustGet(s.started, "w2", "w2 起跑信号").promise]);
			const paused = await s.runtime.pauseWork("E 反例⑩");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑩ 前置：w1/w2 都应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, "⑩ 前置：w1 应为 interrupted").toBe("interrupted");

			// The gate hangs after the roster re-check and before ledger cleanup (the last disk read before the roster commit): exactly
			// the window where "the stop already ran inside the lock and the runtime has not begun its close-out", matching real concurrent generation changes.
			const halt = holdAssignedTaskWrite(s.runtime);
			const stopping = s.runtime.stopWork("w1");
			expect(await halt.reached(), "⑩ 前置：应能停在停活锁内那一步").toBeTruthy();
			// Another foreground fires w1 and rehires under the same name: the on-disk generation becomes 2 while this process's memory still says 1.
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

			// The new generation really exists (otherwise the assertions below only test the old one, i.e. a vacuous test).
			expect(s.runtime.team.members.w1?.generation, `⑩ 前置：w1 应为第 2 代，实际 ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(2);
			// The new generation was never paused: it must not be written interrupted, nor "stopped" by the old generation's stop.
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state, `⑩ 换代后的 w1 不得被这次 stop 复位成 idle，实际 ${JSON.stringify(w1After)}`).not.toBe("idle");
			expect(w1After?.note, `⑩ 换代后的 w1 不得被写成「已停止」，实际 ${JSON.stringify(w1After?.note)}`).not.toBe(NOTE_STOPPED);
			// Note: `interrupted` itself lands on the status file keyed by name, so after a generation change the new generation still reads the old name's transient state — that is another
			// existing name-keyed reuse semantic (the C10 domain), not this ticket; here we only pin "this stop must not claim the new generation as stopped".
			// The member of the same batch that was neither named nor regenerated must stay paused verbatim (stop only affects the named member).
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state === "interrupted" && w2After?.note === NOTE_PAUSED, `⑩ w2 应保持暂停态，实际 ${JSON.stringify(w2After)}`).toBeTruthy();
			// The old generation's snapshot must still be marked generation 1: rewriting it to 2 would claim the new generation as "paused",
			// and the next resume would wake someone who never was paused.
			const w1Snap = internals(s.runtime).pausedTasks.find((task) => task.target === "w1");
			expect(w1Snap?.generation, `⑩ 旧代快照的代次必须保持 1，实际 ${JSON.stringify(w1Snap && [w1Snap.target, w1Snap.generation])}`).toBe(1);
			const resumed = await s.runtime.resumeWork();
			expect(!resumed.resumedMembers.includes("w1"), `⑩ 下一次 resume 不得唤醒换代后的 w1，实际 ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
			expect(!s.inserts.some((call) => call.name === "w1"), `⑩ 下一次 resume 不得给 w1 插入唤醒消息，实际 ${JSON.stringify(s.inserts.map((c) => c.name))}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	// Negative (13): the pause snapshot belongs to generation 1 while the stop request lands on the same-named generation 2 (another foreground fired and rehired it) —
	// the intersection must compare generations, so the new generation must not be claimed as "stopped" by the old snapshot.
	{
		const s = eStopScenario("neg13");
		try {
			s.runtime.tracker.begin("w1");
			const paused = await s.runtime.pauseWork("E 反例⑬");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑬ 前置：w1 应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, "⑬ 前置：w1 应为 interrupted").toBe("interrupted");
			expect(internals(s.runtime).pausedTalkMembers.includes("w1"), `⑬ 前置：w1 应在 talk-only 快照里：${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			// Another foreground (this process never reloaded) fires w1 and rehires it as generation 2, keeping the codename "a-yi".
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

	// Negative (11): the request names a codename and the codename is reassigned to someone else mid-stop -> the close-out must follow the member the roster actually stopped,
	// never prune by the codename re-resolved after the await (that would delete someone else's pause snapshot still awaiting resume).
	{
		const s = eStopScenario("neg11");
		try {
			await s.runtime.createTask("w1", "写模块一");
			await s.runtime.createTask("w2", "写模块二");
			await s.runtime.createTask("w3", "写模块三");
			await Promise.all([mustGet(s.started, "w1", "w1 起跑信号").promise, mustGet(s.started, "w2", "w2 起跑信号").promise, mustGet(s.started, "w3", "w3 起跑信号").promise]);
			const paused = await s.runtime.pauseWork("E 反例⑪");
			expect(paused.ok && paused.pausedMembers.length === 3, `⑪ 前置：w1/w2/w3 都应被暂停：${JSON.stringify(paused)}`).toBeTruthy();
			// The request uses the codename "a-er", which the roster currently resolves to w2.
			expect(locate(s.runtime.team, "阿二")?.name, "⑪ 前置：代号「阿二」此刻应指向 w2").toBe("w2");

			// The gate hangs on the roster's stop of w2: the roster already resolved "stop w2 this time" and this process has not finished the await.
			const halt = holdAbort(s.runtime, "w2");
			const stopping = s.runtime.stopWork("阿二");
			expect(await halt.reached(), "⑪ 前置：应能停在停 w2 的那次 abort 上").toBeTruthy();
			// Another foreground only changes codenames: "a-er" moves off w2 and onto w3 (neither generation changes).
			const disk = loadTeam(s.paths);
			mustOwn(disk.members, "w2", "成员 w2").codename = "阿二汤";
			mustOwn(disk.members, "w3", "成员 w3").codename = "阿二";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑪ stop 阿二 应成功：${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(locate(s.runtime.team, "阿二")?.name, `⑪ 前置：await 之后代号应已指向 w3，实际 ${JSON.stringify(locate(s.runtime.team, "阿二")?.name)}`).toBe("w3");

			// The one really stopped is w2: it must be reset to idle plus "stopped", and its pause snapshot removed.
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state === "idle" && w2After?.note === NOTE_STOPPED, `⑪ 被停掉的 w2 应复位，实际 ${JSON.stringify(w2After)}`).toBeTruthy();
			expect(!internals(s.runtime).pausedTasks.some((task) => task.target === "w2"), `⑪ w2 的暂停快照应被摘掉，实际 ${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBeTruthy();
			// The codename's new owner w3 was never touched by this stop: its state and snapshot must stay verbatim, otherwise the next resume cannot wake it.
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
