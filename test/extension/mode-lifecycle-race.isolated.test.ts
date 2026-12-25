import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { NOTE_PAUSED, NOTE_STOPPED } from "../../src/workflow/status.ts";
import type { TaskController } from "../../src/workflow/runtime-tasks.ts";
import { expect, it } from "vitest";
import { reportFile, statusFile, stewardPaths } from "../../src/project/paths.ts";
import { locate } from "../../src/team/authz.ts";
import { updateTasks } from "../../src/workflow/task-journal.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mustOwn, WaitSignal } from "./_receipt-fixture.ts";
import { fireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { MemberMessage, ReanchorRecord, deferred, hireStaff, internals, mustGet, waitSignal } from "./_receipt-fixture.ts";


it("C10: a member fired and rehired under the same name while the pause latch is held must not be written as interrupted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10-generation-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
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

		const t1 = await runtime.createTask("w1", "write module one");
		const t2 = await runtime.createTask("w2", "write module two");
		await Promise.all([mustGet(started, "w1", "w1 start signal").promise, mustGet(started, "w2", "w2 start signal").promise]);

		// Start the pause: it parks on the w1 gate of `Promise.allSettled([...taskTargets].map(abort))`.
		const pausing = runtime.pauseWork("generation swap while the latch is held");
		await entered.promise;

		// While latched: fire w1 and rehire generation 2 under the same name (the generation derives from retired in hireMember; the in-memory generation must not be edited).
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `w1 should be fired while the latch is held: ${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "Nova", role: "worker", department: "core" }]);
		saveTeam(paths, disk);

		release.resolve();
		const paused = await pausing;

		// The generation really changed (otherwise the assertions below only test the old generation, i.e. a vacuous test).
		expect(runtime.team.members.w1?.generation, `w1 should be generation 2 while the latch is held, actual ${JSON.stringify(runtime.team.members.w1?.generation)}`).toBe(2);
		// The new generation must not inherit the previous one's interrupted state: it is not the working member that was paused.
		expect(runtime.tracker.get("w1")?.state, `w1 must not be written as interrupted after a generation swap, actual ${JSON.stringify(runtime.tracker.get("w1"))}`).not.toBe("interrupted");
		// The summary shares its source with "the set that really wrote markPaused": skipped members must disappear with it.
		expect(!paused.pausedMembers.includes("w1"), `pausedMembers must not contain the swapped w1: ${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "w2", `only w2 should pause, actual ${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		// The same-generation normal path loses nothing: another member actually running is still paused, so the pause itself is not broken.
		expect(runtime.tracker.get("w2")?.state, `same-generation w2 should pause normally, actual ${JSON.stringify(runtime.tracker.get("w2"))}`).toBe("interrupted");
		expect(runtime.tracker.get("w2")?.taskId, `w2 should keep its own in-flight taskId, actual ${JSON.stringify(runtime.tracker.get("w2")?.taskId)}`).toBe(t2.taskId);
		expect(paused.pausedTasks, `the task snapshot is unaffected by the swap and should still hold 2, actual ${JSON.stringify(paused.pausedTasks)}`).toBe(2);
		expect(runtime.hasPausedTasks(), "the paused state must still hold (a swap must not void it wholesale)").toBe(true);
		expect(paused.message.includes("Paused 1 working member(s)"), `the count in the summary should match reality: ${paused.message}`).toBeTruthy();
		expect(t1.taskId !== t2.taskId && abortCalls.includes("w2") && worktreeCalls.includes("w1"), `setup check: both tasks and the abort/release paths should be exercised: ${JSON.stringify({ abortCalls, worktreeCalls })}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("C10-b route B: a generation swap inside the pause/resume window must not write the new generation as interrupted nor leave the old generation's retry and pause snapshots", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-b-"));
	// Every gate is registered and then released in `finally`: a mid-assertion throw must not leave a dangling promise.
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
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
			expect(status === undefined || status.state !== "interrupted" || !String(status.note ?? "").includes(pauseNote), `${label}: the new generation must not carry the paused-interrupted state, actual ${JSON.stringify(status)}`).toBeTruthy();
			expect(status === undefined || status.state !== "running", `${label}: the new generation must not be written as running, actual ${JSON.stringify(status)}`).toBeTruthy();
			expect(internals(runtime).retryMembers.get("w1"), `${label}: no old-generation retry record for w1 may remain, actual ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(undefined);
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
		const pausing = runtime.pauseWork("generation swap while the latch is held");
		await pauseEntered.promise;
		const fired = await runtime.fire(["w1"]);
		expect(fired.ok, `w1 should be fired while the latch is held: ${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "Nova", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		pauseGate.resolve();
		const paused = await pausing;
		expect(paused.ok, `pausing should succeed: ${JSON.stringify(paused)}`).toBeTruthy();
		expect(runtime.team.members.w1?.generation, `w1 should be generation 2 while the latch is held, actual ${JSON.stringify(runtime.team.members.w1?.generation)}`).toBe(2);
		assertNoPauseTrace("pause with generation swap");
		expect(!internals(runtime).pausedTalkMembers.includes("w1"), `the old generation's pause snapshot must be fully cleared, actual ${JSON.stringify(internals(runtime).pausedTalkMembers)}`).toBeTruthy();
		expect(!internals(runtime).pausedTasks.some((task) => task.target === "w1"), `no old-generation task snapshot may remain: ${JSON.stringify(internals(runtime).pausedTasks)}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `no resumable items should remain after the old generation is replaced, actual ${runtime.hasPausedTasks()}`).toBe(false);
		// The next resume must not report "awaiting retry": the old generation's retry record must not exist.
		const emptyResume = await runtime.resumeWork();
		expect(!emptyResume.message.includes("awaiting retry") && !emptyResume.message.includes("failed to wake"), `after a generation swap no pending retry may be reported out of nowhere: ${emptyResume.message}`).toBeTruthy();

		// ---- Phase 2: the generation had already changed at the moment recovery failed (generation re-check in the catch branch) ----
		runtime.pool.abort = async () => {};
		runtime.tracker.begin("w1");
		expect(runtime.tracker.get("w1")?.state, "second leg setup: w1 (generation 2) should be running").toBe("running");
		const paused2 = await runtime.pauseWork("second pause");
		expect(paused2.ok && paused2.pausedMembers.includes("w1"), `the second leg should pause w1: ${JSON.stringify(paused2)}`).toBeTruthy();
		const insertEntered = deferred();
		const insertGate = deferred();
		gates.push(insertGate);
		runtime.pool.insert = async (name, text) => {
			if (name !== "w1" || !text.includes("Work resumed; continue")) return "";
			insertEntered.resolve();
			await insertGate.promise;
			throw new Error("rack session not registered");
		};
		const resuming = runtime.resumeWork();
		await insertEntered.promise;
		const fired2 = await runtime.fire(["w1"]);
		expect(fired2.ok, `w1 should be fired during the second latch window: ${JSON.stringify(fired2)}`).toBeTruthy();
		const disk2 = loadTeam(paths);
		hireStaff(disk2, paths, [{ name: "w1", codename: "Nova Again", role: "worker", department: "core" }]);
		saveTeam(paths, disk2);
		insertGate.resolve();
		const resumed2 = await resuming;
		expect(runtime.team.members.w1?.generation === 3 || loadTeam(paths).members.w1?.generation === 3, `w1 should swap generation again during the second latch window, actual ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`).toBeTruthy();
		// The failure happened after the generation change: the new generation must not be painted interrupted, no old-generation retry may be recorded, and no noisy warning may be emitted.
		assertNoPauseTrace("resume failure with generation swap");
		expect(!resumed2.resumedMembers.includes("w1"), `on failure with a generation swap, waking w1 must not be falsely reported: ${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `a failure caused by a generation swap must not alert the boss, actual ${JSON.stringify(warnings)}`).toBeTruthy();
		// Side evidence of "no stale entry left": the next resume reports no retry and no dangling pending-recovery item remains.
		const again = await runtime.resumeWork();
		expect(!again.message.includes("awaiting retry") && !again.message.includes("failed to wake"), `after a generation swap no pending retry may be reported out of nowhere: ${again.message}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `second leg: no resumable items should remain after wrap-up, actual ${runtime.hasPausedTasks()}`).toBe(false);

		// ---- Phase 3: the member had already left the roster when the recovery failed (fire does not rehire) ----
		// On roster departure `undefined ?? 1` matches the old generation 1, so the old code wrote an interrupted entry plus a retry record plus a
		// warning for someone no longer enrolled. This guards the `!current` branch.
		runtime.tracker.begin("w1");
		const paused3 = await runtime.pauseWork("third pause");
		expect(paused3.ok && paused3.pausedMembers.includes("w1"), `the third leg should pause w1: ${JSON.stringify(paused3)}`).toBeTruthy();
		const departedEntered = deferred();
		const departedGate = deferred();
		gates.push(departedGate);
		runtime.pool.insert = async (name, text) => {
			if (name !== "w1" || !text.includes("Work resumed; continue")) return "";
			departedEntered.resolve();
			await departedGate.promise;
			throw new Error("rack session not registered");
		};
		const resuming3 = runtime.resumeWork();
		await departedEntered.promise;
		const fired3 = await runtime.fire(["w1"]);
		expect(fired3.ok, `w1 should be fired during the third latch window: ${JSON.stringify(fired3)}`).toBeTruthy();
		expect(!loadTeam(paths).members.w1, `③ third leg: w1 should have left the roster, actual ${JSON.stringify(loadTeam(paths).members.w1?.name)}`).toBeTruthy();
		departedGate.resolve();
		const resumed3 = await resuming3;
		const gone = runtime.tracker.get("w1");
		expect(gone === null || gone === undefined, `after leaving the roster w1 must get no tracker entry (especially not interrupted), actual ${JSON.stringify(gone)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.size, `after leaving the roster no retry record may remain, actual ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(0);
		expect(!resumed3.resumedMembers.includes("w1"), `leaving the roster must not falsely report waking w1: ${JSON.stringify(resumed3.resumedMembers)}`).toBeTruthy();
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `a failure caused by leaving the roster must not alert the boss, actual ${JSON.stringify(warnings)}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `③ third leg: no resumable items should remain after wrap-up, actual ${runtime.hasPausedTasks()}`).toBe(false);
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("C10-b route A: a generation swap while awaiting the wake must not deliver the old wakePrompt to the new generation, nor falsely report a wake or write a tracker entry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-a-"));
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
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
		expect(paused.ok && paused.pausedMembers.includes("w1"), `setup: w1, running a talk conversation, should be paused, actual ${JSON.stringify(paused)}`).toBeTruthy();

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
		expect(fired.ok, `w1 should be fired inside the wake window: ${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "Nova Again", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		gate.resolve();
		const resumed = await resuming;

		expect(runtime.team.members.w1?.generation === 2 || loadTeam(paths).members.w1?.generation === 2, `w1 should swap generation inside the wake window, actual ${JSON.stringify({ memory: runtime.team.members.w1?.generation, disk: loadTeam(paths).members.w1?.generation })}`).toBeTruthy();
		// The wake request does not belong to the new generation: the old generation's wakePrompt must not be delivered.
		expect(!inserts.some((one) => one.name === "w1" && one.text.includes("Work resumed; continue what was in progress")), `after a generation swap the old wake must not be delivered to the new generation: ${JSON.stringify(inserts)}`).toBeTruthy();
		// And it must not falsely claim that "re-injecting the status block woke w1".
		expect(!resumed.resumedMembers.includes("w1"), `resumedMembers must not contain w1 after a generation swap: ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
		expect(!resumed.message.includes("Nova Again(w1)"), `the summary must not claim the new generation was woken: ${resumed.message}`).toBeTruthy();
		// The generation-change branch leaves no trace: `fire`'s `drop()` already removed the entry, so no idle write is allowed here, nor running/paused state.
		// Assert explicitly that there is no entry: `null` also satisfies `!== "interrupted"`, so a state-word-only assertion would miss this path.
		const status = runtime.tracker.get("w1");
		expect(status === null || status === undefined, `after the swap the new generation must have no tracker entry (fire already dropped it; do not backfill), actual ${JSON.stringify(status)}`).toBeTruthy();
		expect(status === undefined || status.state !== "running", `the new generation must not be written as running: ${JSON.stringify(status)}`).toBeTruthy();
		expect(status === undefined || !String(status.note ?? "").includes(NOTE_PAUSED), `the new generation must not carry the pause note: ${JSON.stringify(status)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.get("w1"), `no old-generation retry record for w1 may remain: ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(undefined);
		// The new generation may only use its own session file and must not fall back to the old generation's.
		const newSession = loadTeam(paths).members.w1?.sessionFile;
		expect(Boolean(newSession) && newSession !== oldSession, `the new generation should have its own session file, actual ${JSON.stringify({ oldSession, newSession })}`).toBeTruthy();
		// The old generation's status block must not be pushed to the new one (the block in `syncMemberContext` was snapshotted before the change and only fits the old generation).
		expect(!contexts.some((one) => one.name === "w1" && !one.reanchor && (one.state ?? "").includes("Alex")), `the old generation's state block must not be pushed to the new generation: ${JSON.stringify(contexts)}`).toBeTruthy();
		// Close out without dangling pending-recovery items and without spurious warnings.
		expect(runtime.hasPausedTasks(), `no resumable items should remain after wrap-up, actual ${runtime.hasPausedTasks()}`).toBe(false);
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `a generation swap is not a failure and must not alert: ${JSON.stringify(warnings)}`).toBeTruthy();
		runtime.stop();
	} finally {
		for (const gate of gates) gate.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("C10-b route C: a generation swap before `pool.insert` returns must not record 'resumed' against the new generation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-c10b-c-"));
	const gates = [];
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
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
		const paused1 = await runtime.pauseWork("control pause");
		expect(paused1.ok && paused1.pausedMembers.includes("w1"), `the control leg should pause w1: ${JSON.stringify(paused1)}`).toBeTruthy();
		const resumed1 = await runtime.resumeWork();
		expect(JSON.stringify(resumed1.resumedMembers), `control: without a swap, "w1 resumed" must be recorded as usual, actual ${JSON.stringify(resumed1.resumedMembers)}`).toBe('["w1"]');
		expect(runtime.tracker.get("w1")?.state, `control: without a swap the wake should leave it running, actual ${JSON.stringify(runtime.tracker.get("w1"))}`).toBe("running");
		expect(resumed1.message.includes("re-injected the latest state block to wake 1 previously working member(s)"), `control: without a swap the wake should be announced as successful, actual ${resumed1.message}`).toBeTruthy();

		// ---- Case under test: the generation had already changed when `pool.insert` returned success ----
		runtime.tracker.begin("w1");
		expect(runtime.tracker.get("w1")?.state, "subject setup: w1 should be running").toBe("running");
		const paused2 = await runtime.pauseWork("insert-returns window");
		expect(paused2.ok && paused2.pausedMembers.includes("w1"), `the subject leg should pause w1: ${JSON.stringify(paused2)}`).toBeTruthy();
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
		expect(fired.ok, `w1 should be fired inside the insert window: ${JSON.stringify(fired)}`).toBeTruthy();
		const disk = loadTeam(paths);
		hireStaff(disk, paths, [{ name: "w1", codename: "Nova Again", role: "worker", department: "core" }]);
		saveTeam(paths, disk);
		// Release: the old generation's insert returns success, which is precisely the defect condition.
		gate.resolve();
		const resumed2 = await resuming;

		expect(loadTeam(paths).members.w1?.generation, `w1 should swap generation inside the insert window, actual ${JSON.stringify(loadTeam(paths).members.w1?.generation)}`).toBe(2);
		expect(inserts.some((one) => one.name === "w1" && one.text.includes("Work resumed; continue what was in progress")), `setup: the old generation's wake must really have been delivered, actual ${JSON.stringify(inserts)}`).toBeTruthy();
		// The wake went to an old generation that no longer exists: "recovered" must not be recorded against the current one.
		expect(resumed2.resumedMembers.length, `inside a generation-swap window a successful insert must not record resumed, actual ${JSON.stringify(resumed2.resumedMembers)}`).toBe(0);
		expect(resumed2.resumedTasks, `no task should be resumed, actual ${resumed2.resumedTasks}`).toBe(0);
		expect(!resumed2.message.includes("re-injected the latest state block to wake"), `the wake must not be announced as successful: ${resumed2.message}`).toBeTruthy();
		const status = runtime.tracker.get("w1");
		expect(status === null || status === undefined || (status.state !== "running" && status.state !== "interrupted"), `the new generation must not be written as running/interrupted, actual ${JSON.stringify(status)}`).toBeTruthy();
		expect(internals(runtime).retryMembers.size, `no pending-retry record may remain, actual ${JSON.stringify([...internals(runtime).retryMembers])}`).toBe(0);
		expect(!warnings.some((message) => message.includes("Restoring member w1 failed")), `a generation-swap window is not a failure and must not alert: ${JSON.stringify(warnings)}`).toBeTruthy();
		expect(runtime.hasPausedTasks(), `no resumable items should remain after wrap-up, actual ${runtime.hasPausedTasks()}`).toBe(false);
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
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		{ name: "w3", codename: "Cory", role: "worker", department: "core" },
		{ name: "m1", codename: "Ada", role: "manager", department: "core" },
	]);
	saveTeam(paths, team);
	const inserts: MemberMessage[] = [];
	const warnings: string[] = [];
	const started = new Map<string, WaitSignal>([
		["w1", waitSignal()],
		["w2", waitSignal()],
		["w3", waitSignal()],
	]);
	const runtime = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-e-${tag}`,
		deliverToBoss: () => {},
		onWarning: (message) => {
			warnings.push(message);
		},
	});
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
	return { paths, runtime, inserts, warnings, started, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

it("E: after /steward stop in the paused state, reset relies on the pause snapshot (5 positive / 9 negative cases, no blanket interrupted clearing)", async () => {
	// Positive (1): a formal task is paused -> stop w1 -> idle plus "stopped" plus a cleared taskId.
	{
		const s = eStopScenario("pos1");
		try {
			const task = await s.runtime.createTask("w1", "write module one");
			await mustGet(s.started, "w1", "w1 start signal").promise;
			const paused = await s.runtime.pauseWork("E positive 1");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `① setup: w1 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, `① setup: w1 should be interrupted: ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `① stop w1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("w1");
			expect(after?.state, `① after stop w1 must reset to idle, actual ${JSON.stringify(after)}`).toBe("idle");
			expect(after?.note, `① the note should be stopped, actual ${JSON.stringify(after?.note)}`).toBe(NOTE_STOPPED);
			expect(after && !("taskId" in after), `① taskId must be cleared, actual ${JSON.stringify(after?.taskId)}`).toBeTruthy();
			expect(task.taskId.length, "① setup: the ticket should be registered").toBeGreaterThan(0);
			expect(s.runtime.hasPausedTasks(), "① after stopping, it must not report paused tasks again").toBe(false);
		} finally {
			s.cleanup();
		}
	}

	// Positive (2): a talk-only pause (only the session runs, no task) -> stop m1 -> as above.
	{
		const s = eStopScenario("pos2");
		try {
			s.runtime.tracker.begin("m1");
			const paused = await s.runtime.pauseWork("E positive 2");
			expect(paused.ok && paused.pausedMembers.includes("m1"), `② setup: m1 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("m1")?.state, "② setup: m1 should be interrupted").toBe("interrupted");

			const stopped = await s.runtime.stopWork("m1");
			expect(stopped.ok, `② stop m1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("m1");
			expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `② a talk-only stop should leave idle + stopped, actual ${JSON.stringify(after)}`).toBeTruthy();
			expect(after && !("taskId" in after), `② taskId must be cleared, actual ${JSON.stringify(after?.taskId)}`).toBeTruthy();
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
			const paused = await s.runtime.pauseWork("E positive 3");
			expect(paused.ok && paused.pausedMembers.includes("m1"), `③ setup: m1 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();

			await s.runtime.resumeWork();
			expect(internals(s.runtime).retryMembers.get("m1"), `③ setup: a pending-retry record for m1 should exist (generation 1), actual ${JSON.stringify([...internals(s.runtime).retryMembers])}`).toBe(1);
			expect(s.runtime.tracker.get("m1")?.state, `③ setup: m1 should still be interrupted after the wake failure: ${JSON.stringify(s.runtime.tracker.get("m1"))}`).toBe("interrupted");

			const stopped = await s.runtime.stopWork("m1");
			expect(stopped.ok, `③ stop m1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("m1");
			expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `③ a pending-retry member should be idle + stopped after stopping, actual ${JSON.stringify(after)}`).toBeTruthy();
			expect(internals(s.runtime).retryMembers.size, `③ the pending-retry record must be cleared after stopping, actual ${JSON.stringify([...internals(s.runtime).retryMembers])}`).toBe(0);
		} finally {
			s.cleanup();
		}
	}

	// Positive (4): stop all while paused -> everyone idle and all three pause snapshots cleared.
	{
		const s = eStopScenario("pos4");
		try {
			await s.runtime.createTask("w1", "write module one");
			await s.runtime.createTask("w2", "write module two");
			await Promise.all([mustGet(s.started, "w1", "w1 start signal").promise, mustGet(s.started, "w2", "w2 start signal").promise]);
			const paused = await s.runtime.pauseWork("E positive 4");
			expect(paused.ok && paused.pausedMembers.length === 2, `④ setup: both w1/w2 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();

			const stopped = await s.runtime.stopWork("all");
			expect(stopped.ok, `④ stop all should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			for (const name of ["w1", "w2"]) {
				const after = s.runtime.tracker.get(name);
				expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `④ after stop all ${name} should be idle + stopped, actual ${JSON.stringify(after)}`).toBeTruthy();
				expect(after && !("taskId" in after), `④ ${name} taskId must be cleared, actual ${JSON.stringify(after?.taskId)}`).toBeTruthy();
			}
			// stop all takes a different branch (it skips prunePausedMembers), so the close-out must not be missed.
			expect(internals(s.runtime).pausedTasks.length === 0 && internals(s.runtime).pausedTalkMembers.length === 0 && internals(s.runtime).retryMembers.size === 0, `④ after stop all the three pause snapshots must be empty, actual ${JSON.stringify({ tasks: internals(s.runtime).pausedTasks.length, talk: internals(s.runtime).pausedTalkMembers.length, retry: internals(s.runtime).retryMembers.size })}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	// Positive (5): a resume after stopping must not wake anyone spuriously (insert count is 0).
	{
		const s = eStopScenario("pos5");
		try {
			await s.runtime.createTask("w1", "write module one");
			await mustGet(s.started, "w1", "w1 start signal").promise;
			const paused = await s.runtime.pauseWork("E positive 5");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑤ setup: pausing should work: ${JSON.stringify(paused)}`).toBeTruthy();
			await s.runtime.stopWork("w1");
			s.inserts.length = 0;

			const resumed = await s.runtime.resumeWork();
			expect(resumed.ok, `⑤ resume should succeed: ${JSON.stringify(resumed)}`).toBeTruthy();
			expect(s.inserts.length, `⑤ after stopping, resume must not insert any wake (expected 0), actual ${s.inserts.length}: ${JSON.stringify(s.inserts)}`).toBe(0);
			expect(resumed.resumedMembers.length, `⑤ no woken members should be reported: ${JSON.stringify(resumed.resumedMembers)}`).toBe(0);
			expect(s.runtime.tracker.get("w1")?.state, `⑤ resume must not start stopped members, actual ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("idle");
		} finally {
			s.cleanup();
		}
	}

	// Negative (6): historical interrupted only (a process restart cannot reconcile), no ledger, no pause snapshot from this run -> still interrupted after stop.
	{
		const s = eStopScenario("neg6");
		try {
			// Build the leftover state of "the previous process was killed": write interrupted to disk and hydrate it back into memory through the restart path.
			const legacy = { name: "w1", state: "interrupted", note: "previous run interrupted (process restart, cannot reconcile)", lastEventAt: Date.now() };
			const w1StatusPath = statusFile(s.paths, "w1");
			mkdirSync(dirname(w1StatusPath), { recursive: true });
			writeFileSync(w1StatusPath, JSON.stringify(legacy));
			s.runtime.tracker.drop("w1");
			s.runtime.tracker.hydrate();
			expect(s.runtime.tracker.get("w1")?.state, `⑥ setup: w1 should inherit the historical interrupted state from disk: ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
			expect(internals(s.runtime).pausedTasks.length === 0 && internals(s.runtime).pausedTalkMembers.length === 0 && internals(s.runtime).retryMembers.size === 0, "⑥ setup: all pause snapshots should be empty this round").toBeTruthy();

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `⑥ stop w1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("w1");
			expect(after?.state, `⑥ a member with only a historical interrupted state must not be broadly reset, actual ${JSON.stringify(after)}`).toBe("interrupted");
			expect(after?.note, `⑥ the diagnostic note must be kept verbatim, actual ${JSON.stringify(after?.note)}`).toBe("previous run interrupted (process restart, cannot reconcile)");
		} finally {
			s.cleanup();
		}
	}

	// Negative (7): stop only w2 of the batch; w1, which still owns in-flight work, must stay interrupted and come back after resume.
	{
		const s = eStopScenario("neg7");
		try {
			const t1 = await s.runtime.createTask("w1", "write module one");
			const t2 = await s.runtime.createTask("w2", "write module two");
			await Promise.all([mustGet(s.started, "w1", "w1 start signal").promise, mustGet(s.started, "w2", "w2 start signal").promise]);
			const paused = await s.runtime.pauseWork("E negative 7");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑦ setup: both w1/w2 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();

			const stopped = await s.runtime.stopWork("w2");
			expect(stopped.ok, `⑦ stop w2 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			const w2 = s.runtime.tracker.get("w2");
			expect(w2?.state === "idle" && w2?.note === NOTE_STOPPED, `⑦ the stopped w2 should reset, actual ${JSON.stringify(w2)}`).toBeTruthy();
			// A stopped task's report is removed (the same happens on a superior's cancellation): a report left on disk reads as "settled",
			// and this step is the real precondition for a restarted session to reconcile, so skipping it lets w2's leftovers block w1's recovery.
			rmSync(s.runtime.worktreeOf(t2.taskId)?.path ?? join(tmpdir(), "none"), { recursive: true, force: true });
			updateTasks(s.paths, (tasks) => tasks.filter((task) => task.taskId !== t2.taskId));
			rmSync(reportFile(s.paths, t2.taskId), { force: true });
			internals(s.runtime).pending.delete(t2.taskId);
			// w1 is also in the pause snapshot but still owns other in-flight work (this stop cleared only w2's), so it must not be judged "idle".
			expect(s.runtime.tracker.get("w1")?.state, `⑦ w1, which still has in-flight ledger records, must not be reset, actual ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
			// The close-out may only touch "the members really stopped this time": w1's pause snapshot must stay verbatim so the next resume can wake it.
			expect(internals(s.runtime).pausedTasks.some((task) => task.target === "w1"), `⑦ setup: w2's stop must not take w1's pause snapshot down with it, actual ${JSON.stringify(internals(s.runtime).pausedTasks.map((task) => task.target))}`).toBeTruthy();

			// Recovery uses the same pause snapshot: w1 must be queued back into a round while w2 is already stopped and must not start.
			s.started.set("w1", waitSignal());
			const resumed = await s.runtime.resumeWork();
			expect(resumed.ok, `⑦ resume should succeed: ${JSON.stringify(resumed)}`).toBeTruthy();
			await mustGet(s.started, "w1", "w1 start signal").promise;
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state, `⑦ after resume w1 must start working again, actual ${JSON.stringify(w1After)}`).toBe("running");
			expect(w1After?.taskId, `⑦ after resume w1 should carry its own taskId, actual ${JSON.stringify(w1After?.taskId)}`).toBe(t1.taskId);
			expect(s.runtime.tracker.get("w2")?.state, `⑦ the stopped w2 must not be started by the same resume, actual ${JSON.stringify(s.runtime.tracker.get("w2"))}`).toBe("idle");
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
			await s.runtime.createTask("w1", "write module one");
			await mustGet(s.started, "w1", "w1 start signal").promise;
			const paused = await s.runtime.pauseWork("E negative 7b");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑦b setup: w1 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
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
					assignerDepartment: "core",
					assignerGeneration: 1,
					text: "another job dispatched before the crash",
					state: "queued",
					reportPath: reportFile(s.paths, "t-20261202132829-000000000000"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			gate.resolve();
			const stopped = await stopping;
			expect(stopped.ok, `⑦b stop w1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			expect(s.runtime.assignedTasksOf("w1").some((rec) => rec.state === "active" || rec.state === "queued"), `⑦b setup: the leftover ledger records should still exist, actual ${JSON.stringify(s.runtime.assignedTasksOf("w1"))}`).toBeTruthy();
			// Still owning work this stop did not stop: resetting to idle would make the panel say "idle" while a task is still attached.
			expect(s.runtime.tracker.get("w1")?.state, `⑦b a member whose ledger still has in-flight records must not be reset, actual ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("interrupted");
		} finally {
			s.cleanup();
		}
	}

	// Negative (8): the retry record belongs to the old generation (gen1) while the member is already gen2 -> the old record must not reset the new generation.
	{
		const s = eStopScenario("neg8");
		try {
			const fired = await s.runtime.fire(["m1"]);
			expect(fired.ok, `⑧ setup: m1 should leave the roster: ${JSON.stringify(fired)}`).toBeTruthy();
			const disk = loadTeam(s.paths);
			hireStaff(disk, s.paths, [{ name: "m1", codename: "Nova", role: "manager", department: "core" }]);
			saveTeam(s.paths, disk);
			s.runtime.reload();
			expect(s.runtime.team.members.m1?.generation, `⑧ setup: m1 should be generation 2, actual ${JSON.stringify(s.runtime.team.members.m1?.generation)}`).toBe(2);
			// The old generation's retry record (value 1) disagrees with the current new generation (2): that is not "the new generation was paused".
			internals(s.runtime).retryMembers.set("m1", 1);
			s.runtime.tracker.markPaused("m1");
			expect(s.runtime.tracker.get("m1")?.state, "⑧ setup: m1 should be interrupted").toBe("interrupted");

			const stopped = await s.runtime.stopWork("m1");
			expect(stopped.ok, `⑧ stop m1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			expect(s.runtime.tracker.get("m1")?.state, `⑧ an old-generation retry record must not reset the new generation, actual ${JSON.stringify(s.runtime.tracker.get("m1"))}`).toBe("interrupted");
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
			await s.runtime.createTask("w1", "write module one");
			await mustGet(s.started, "w1", "w1 start signal").promise;
			expect(s.runtime.tracker.get("w1")?.state, `⑨ setup: w1 should be running, actual ${JSON.stringify(s.runtime.tracker.get("w1"))}`).toBe("running");

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `⑨ stop w1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			const after = s.runtime.tracker.get("w1");
			expect(after?.state, `⑨ a normal in-flight stop should return to idle, actual ${JSON.stringify(after)}`).toBe("idle");
			expect(after?.note, `⑨ a member that was never paused must not keep a pause note, actual ${JSON.stringify(after?.note)}`).not.toBe(NOTE_PAUSED);
			expect(after && !("taskId" in after), `⑨ taskId must be cleared, actual ${JSON.stringify(after?.taskId)}`).toBeTruthy();
			expect(s.runtime.hasPausedTasks(), "⑨ a normal stop must not create a pause snapshot").toBe(false);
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
			const paused = await s.runtime.pauseWork("E negative 12");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑫ setup: both w1/w2 should be paused (talk-only): ${JSON.stringify(paused)}`).toBeTruthy();
			expect(internals(s.runtime).pausedTasks.length, `⑫ setup: there should be no in-flight task snapshot this round: ${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBe(0);
			expect(internals(s.runtime).pausedTalkMembers.length, `⑫ setup: both should be in the talk-only snapshot: ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBe(2);
			expect(locate(s.runtime.team, "Alex")?.name, `⑫ setup: the codename ${"Alex"} should point at w1 here`).toBe("w1");

			// The gate hangs on the roster's stop of w1: the roster already resolved "stop w1 this time" from the roster at request time.
			const halt = holdAbort(s.runtime, "w1");
			const stopping = s.runtime.stopWork("Alex");
			expect(await halt.reached(), "⑫ setup: the stop should pause at w1's abort call").toBeTruthy();
			// Another foreground swaps the two codenames in the same window: from then on locate('a-yi') points at w2.
			const disk = loadTeam(s.paths);
			mustOwn(disk.members, "w1", "member w1").codename = "Blair";
			mustOwn(disk.members, "w2", "member w2").codename = "Alex";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑫ stop Alex should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(locate(s.runtime.team, "Alex")?.name, `⑫ setup: after the await the codename should point at w2, actual ${JSON.stringify(locate(s.runtime.team, "Alex")?.name)}`).toBe("w2");

			// The stopped w1 is reset to idle and removed from the talk-only pause list.
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state === "idle" && w1After?.note === NOTE_STOPPED, `⑫ the stopped w1 should reset, actual ${JSON.stringify(w1After)}`).toBeTruthy();
			expect(!internals(s.runtime).pausedTalkMembers.includes("w1"), `⑫ w1 should be removed from the pause list, actual ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			// The codename's new owner w2 was never stopped: it must stay paused verbatim and remain in the list, otherwise the next resume cannot wake it.
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state, `⑫ w2 was not stopped and must not be reset, actual ${JSON.stringify(w2After)}`).toBe("interrupted");
			expect(w2After?.note, `⑫ w2's pause note must stay unchanged, actual ${JSON.stringify(w2After?.note)}`).toBe(NOTE_PAUSED);
			expect(internals(s.runtime).pausedTalkMembers.includes("w2"), `⑫ w2 must still be in the pause list, actual ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			const resumed = await s.runtime.resumeWork();
			expect(resumed.resumedMembers.includes("w2"), `⑫ the next resume must still pick w2 up, actual ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
			expect(s.inserts.some((call) => call.name === "w2"), `⑫ the next resume must insert a wake message for w2, actual ${JSON.stringify(s.inserts.map((c) => c.name))}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	// Negative (10): mid-stop another foreground fires w1 and rehires it under the same name as generation 2 -> the new generation must not be claimed by this stop.
	{
		const s = eStopScenario("neg10");
		try {
			await s.runtime.createTask("w1", "write module one");
			await s.runtime.createTask("w2", "write module two");
			await Promise.all([mustGet(s.started, "w1", "w1 start signal").promise, mustGet(s.started, "w2", "w2 start signal").promise]);
			const paused = await s.runtime.pauseWork("E negative 10");
			expect(paused.ok && paused.pausedMembers.length === 2, `⑩ setup: both w1/w2 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, "⑩ setup: w1 should be interrupted").toBe("interrupted");

			// The gate hangs after the roster re-check and before ledger cleanup (the last disk read before the roster commit): exactly
			// the window where "the stop already ran inside the lock and the runtime has not begun its close-out", matching real concurrent generation changes.
			const halt = holdAssignedTaskWrite(s.runtime);
			const stopping = s.runtime.stopWork("w1");
			expect(await halt.reached(), "⑩ setup: the stop should pause inside the work lock step").toBeTruthy();
			// Another foreground fires w1 and rehires under the same name: the on-disk generation becomes 2 while this process's memory still says 1.
			const before = loadTeam(s.paths);
			fireMembers(before, s.paths, ["w1"]);
			saveTeam(s.paths, before);
			const after = loadTeam(s.paths);
			hireStaff(after, s.paths, [{ name: "w1", codename: "Nova", role: "worker", department: "core" }]);
			saveTeam(s.paths, after);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑩ stop w1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();

			// The new generation really exists (otherwise the assertions below only test the old one, i.e. a vacuous test).
			expect(s.runtime.team.members.w1?.generation, `⑩ setup: w1 should be generation 2, actual ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(2);
			// The new generation was never paused: it must not be written interrupted, nor "stopped" by the old generation's stop.
			const w1After = s.runtime.tracker.get("w1");
			expect(w1After?.state, `⑩ the swapped w1 must not be reset to idle by this stop, actual ${JSON.stringify(w1After)}`).not.toBe("idle");
			expect(w1After?.note, `⑩ the swapped w1 must not be written as stopped, actual ${JSON.stringify(w1After?.note)}`).not.toBe(NOTE_STOPPED);
			// Note: `interrupted` itself lands on the status file keyed by name, so after a generation change the new generation still reads the old name's transient state — that is another
			// existing name-keyed reuse semantic (the C10 domain), not this ticket; here we only pin "this stop must not claim the new generation as stopped".
			// The member of the same batch that was neither named nor regenerated must stay paused verbatim (stop only affects the named member).
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state === "interrupted" && w2After?.note === NOTE_PAUSED, `⑩ w2 should stay paused, actual ${JSON.stringify(w2After)}`).toBeTruthy();
			// The old generation's snapshot must still be marked generation 1: rewriting it to 2 would claim the new generation as "paused",
			// and the next resume would wake someone who never was paused.
			const w1Snap = internals(s.runtime).pausedTasks.find((task) => task.target === "w1");
			expect(w1Snap?.generation, `⑩ the old-generation snapshot must keep generation 1, actual ${JSON.stringify(w1Snap && [w1Snap.target, w1Snap.generation])}`).toBe(1);
			const resumed = await s.runtime.resumeWork();
			expect(!resumed.resumedMembers.includes("w1"), `⑩ the next resume must not wake the swapped w1, actual ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
			expect(!s.inserts.some((call) => call.name === "w1"), `⑩ the next resume must not insert a wake message for w1, actual ${JSON.stringify(s.inserts.map((c) => c.name))}`).toBeTruthy();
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
			const paused = await s.runtime.pauseWork("E negative 13");
			expect(paused.ok && paused.pausedMembers.includes("w1"), `⑬ setup: w1 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
			expect(s.runtime.tracker.get("w1")?.state, "⑬ setup: w1 should be interrupted").toBe("interrupted");
			expect(internals(s.runtime).pausedTalkMembers.includes("w1"), `⑬ setup: w1 should be in the talk-only snapshot: ${JSON.stringify(internals(s.runtime).pausedTalkMembers)}`).toBeTruthy();
			// Another foreground (this process never reloaded) fires w1 and rehires it as generation 2, keeping the codename "a-yi".
			const disk = loadTeam(s.paths);
			fireMembers(disk, s.paths, ["w1"]);
			saveTeam(s.paths, disk);
			const next = loadTeam(s.paths);
			hireStaff(next, s.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
			saveTeam(s.paths, next);
			expect(s.runtime.team.members.w1?.generation, `⑬ setup: in-process memory should still be generation 1, actual ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(1);

			const stopped = await s.runtime.stopWork("w1");
			expect(stopped.ok, `⑬ stop w1 should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(s.runtime.team.members.w1?.generation, `⑬ setup: w1 on disk should be generation 2, actual ${JSON.stringify(s.runtime.team.members.w1?.generation)}`).toBe(2);
			const fresh = s.runtime.tracker.get("w1");
			expect(fresh?.state, `⑬ the same-named generation 2 w1 must not be reset to idle by the old generation's pause snapshot, actual ${JSON.stringify(fresh)}`).not.toBe("idle");
			expect(fresh?.note, `⑬ the same-named generation 2 w1 must not be written as stopped, actual ${JSON.stringify(fresh?.note)}`).not.toBe(NOTE_STOPPED);
		} finally {
			s.cleanup();
		}
	}

	// Negative (11): the request names a codename and the codename is reassigned to someone else mid-stop -> the close-out must follow the member the roster actually stopped,
	// never prune by the codename re-resolved after the await (that would delete someone else's pause snapshot still awaiting resume).
	{
		const s = eStopScenario("neg11");
		try {
			await s.runtime.createTask("w1", "write module one");
			await s.runtime.createTask("w2", "write module two");
			await s.runtime.createTask("w3", "write module three");
			await Promise.all([mustGet(s.started, "w1", "w1 start signal").promise, mustGet(s.started, "w2", "w2 start signal").promise, mustGet(s.started, "w3", "w3 start signal").promise]);
			const paused = await s.runtime.pauseWork("E negative 11");
			expect(paused.ok && paused.pausedMembers.length === 3, `⑪ setup: all of w1/w2/w3 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
			// The request uses the codename "a-er", which the roster currently resolves to w2.
			expect(locate(s.runtime.team, "Blair")?.name, `⑪ setup: the codename ${"Blair"} should point at w2 here`).toBe("w2");

			// The gate hangs on the roster's stop of w2: the roster already resolved "stop w2 this time" and this process has not finished the await.
			const halt = holdAbort(s.runtime, "w2");
			const stopping = s.runtime.stopWork("Blair");
			expect(await halt.reached(), "⑪ setup: the stop should pause at w2's abort call").toBeTruthy();
			// Another foreground only changes codenames: "a-er" moves off w2 and onto w3 (neither generation changes).
			const disk = loadTeam(s.paths);
			mustOwn(disk.members, "w2", "member w2").codename = "Blair Jr";
			mustOwn(disk.members, "w3", "member w3").codename = "Blair";
			saveTeam(s.paths, disk);
			halt.release();
			const stopped = await stopping;
			expect(stopped.ok, `⑪ stop Blair should succeed: ${JSON.stringify(stopped)}`).toBeTruthy();
			s.runtime.reload();
			expect(locate(s.runtime.team, "Blair")?.name, `⑪ setup: after the await the codename should point at w3, actual ${JSON.stringify(locate(s.runtime.team, "Blair")?.name)}`).toBe("w3");

			// The one really stopped is w2: it must be reset to idle plus "stopped", and its pause snapshot removed.
			const w2After = s.runtime.tracker.get("w2");
			expect(w2After?.state === "idle" && w2After?.note === NOTE_STOPPED, `⑪ the stopped w2 should reset, actual ${JSON.stringify(w2After)}`).toBeTruthy();
			expect(!internals(s.runtime).pausedTasks.some((task) => task.target === "w2"), `⑪ w2's pause snapshot should be removed, actual ${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBeTruthy();
			// The codename's new owner w3 was never touched by this stop: its state and snapshot must stay verbatim, otherwise the next resume cannot wake it.
			const w3After = s.runtime.tracker.get("w3");
			expect(w3After?.state, `⑪ w3, the codename's new owner, must not be reset by mistake, actual ${JSON.stringify(w3After)}`).toBe("interrupted");
			expect(w3After?.note, `⑪ w3's pause note must stay unchanged, actual ${JSON.stringify(w3After?.note)}`).toBe(NOTE_PAUSED);
			expect(internals(s.runtime).pausedTasks.some((task) => task.target === "w3"), `⑪ w3's pause snapshot must not be removed, actual ${JSON.stringify(internals(s.runtime).pausedTasks.map((t) => t.target))}`).toBeTruthy();
			const resumed = await s.runtime.resumeWork();
			expect(resumed.resumedMembers.includes("w3"), `⑪ the next resume must still pick w3 up, actual ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();
		} finally {
			s.cleanup();
		}
	}

	}
});

it("E-corrupt-ledger: stop must settle a paused member and prune the pause snapshot even when tasks.json becomes unreadable mid-stop", async () => {
	const s = eStopScenario("corrupt-ledger");
	try {
		// Talk-only pause: the stop has no ledger rows to clear, so the roster's own stop succeeds and the pause snapshot is the only state left to prune.
		s.runtime.tracker.begin("w1");
		const paused = await s.runtime.pauseWork("E corrupt ledger");
		expect(paused.ok && paused.pausedMembers.includes("w1"), `setup: w1 should be paused: ${JSON.stringify(paused)}`).toBeTruthy();
		expect(s.runtime.tracker.get("w1")?.state, "setup: w1 should be interrupted").toBe("interrupted");

		// The ledger turns unreadable inside the stop window (after the roster's own ledger snapshot, before the close-out reads it):
		// `settlePausedAfterStop` used to throw out of `stopWork` here, cancelling pause snapshot pruning after the stop already succeeded.
		const realAbort = s.runtime.pool.abort.bind(s.runtime.pool);
		s.runtime.pool.abort = async (member: string) => {
			writeFileSync(s.paths.tasks, "{corrupt-json", "utf8");
			return realAbort(member);
		};

		const stopped = await s.runtime.stopWork("w1");
		expect(stopped.ok, `stop w1 must succeed (degrade, not throw) with an unreadable ledger: ${JSON.stringify(stopped)}`).toBeTruthy();
		const after = s.runtime.tracker.get("w1");
		expect(after?.state === "idle" && after?.note === NOTE_STOPPED, `w1 must still settle to idle + stopped, actual ${JSON.stringify(after)}`).toBeTruthy();
		expect(
			internals(s.runtime).pausedTalkMembers.length === 0 && internals(s.runtime).pausedTasks.length === 0 && internals(s.runtime).retryMembers.size === 0,
			`the pause snapshot must be pruned despite the unreadable ledger, actual ${JSON.stringify({ talk: internals(s.runtime).pausedTalkMembers, tasks: internals(s.runtime).pausedTasks.length, retry: internals(s.runtime).retryMembers.size })}`,
		).toBeTruthy();
		expect(s.runtime.hasPausedTasks(), "stop must not leave resumable paused work behind").toBe(false);
		expect(
			s.warnings.some((message) => message.includes("settling stop without the ledger generation gate")),
			`the degraded settle must warn through onWarning, actual ${JSON.stringify(s.warnings)}`,
		).toBeTruthy();
	} finally {
		s.cleanup();
	}
});
