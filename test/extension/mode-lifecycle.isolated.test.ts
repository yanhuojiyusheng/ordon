import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/retention.ts";
import * as __load4 from "../../src/extension/ordon.ts";
import * as __load2 from "../../src/tools/boss/pause.ts";
import * as __load3 from "../../src/tools/boss/resume.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ordonPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { ContextSync, MemberMessage, NoticeRecord, PhaseCall, RunRecord, TOOL_CTX, deferred, errorMessage, hireStaff, internals, mustOwn, taskInternals, toolText, type WaitSignal } from "./_receipt-fixture.ts";
import type { ReloadTask } from "../../src/workflow/runtime-types.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import { NOTE_PAUSED } from "../../src/workflow/status.ts";


it("pause / resume: pausing saves task and worktree state without touching idle members; resuming re-anchors the state block to wake the original working members, leaving idle ones idle", async () => {
	const { execFileSync } = await import("node:child_process");
	const { LiveContext, ORDON_CONTEXT_TYPE } = __load0;
	const { readTasks } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "ordon-pause-resume-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "a.txt"), "init\n", "utf8");
		execFileSync("git", ["add", "a.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "r1", codename: "Rex", role: "reviewer", department: "core" },
			{ name: "w2", codename: "Ida", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new OrdonRuntime({ cwd: dir, sessionId: "sess-pause-1", deliverToBoss: () => {} });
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
			// Simulate the rack-side LiveContext: each run applies the newest context block to the history messages, verifying the stale block is cleared and the new one is anchored at the tail.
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
				mustOwn(firstStarted, name, "member start signal").resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			await mustOwn(resumeGates, name, "member resume gate").promise;
			return { status: "done", text: `${name} finished after resume` };
		};

		const t1 = await runtime.createTask("w1", "refactor the module in the worktree", undefined, undefined, { isolate: true });
		const t2 = await runtime.createTask("r1", "review the core API");
		await Promise.all([firstStarted.w1.promise, firstStarted.r1.promise]);

		const wtBefore = runtime.worktreeOf(t1.taskId);
		if (!wtBefore) throw new Error("w1's isolated worktree should already exist before pausing");
		expect(wtBefore && existsSync(wtBefore.path), "w1's isolated worktree should already exist before pausing").toBeTruthy();
		expect(runtime.tracker.get("w2")?.state, "precondition: w2 should be idle").toBe("idle");
		const bossBefore = runtime.ordonState();

		// 1) Call pauseWork: pause w1 and r1, leave w2 alone, and keep tasks.json / assigned-tasks.json / worktree.
		const paused = await runtime.pauseWork("temporary switching work");
		expect(paused.ok && runtime.isPaused, `pauseWork should enter the paused state: ${JSON.stringify(paused)}`).toBeTruthy();
		expect(paused.pausedTasks, `should save 2 in-flight tasks, actual ${paused.pausedTasks}`).toBe(2);
		expect(paused.pausedMembers.includes("w1") && paused.pausedMembers.includes("r1") && !paused.pausedMembers.includes("w2"), `pausedMembers should only contain the original working members, not the idle w2: ${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(!abortedMembers.includes("w2"), `the idle member w2 must not be aborted: ${JSON.stringify(abortedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, `w1 should be marked interrupted, actual ${runtime.tracker.get("w1")?.state}`).toBe("interrupted");
		expect(runtime.tracker.get("r1")?.state, `r1 should be marked interrupted, actual ${runtime.tracker.get("r1")?.state}`).toBe("interrupted");
		expect(runtime.tracker.get("w2")?.state, `idle member w2 should stay idle, actual ${runtime.tracker.get("w2")?.state}`).toBe("idle");
		expect(existsSync(wtBefore.path), "the original worktree scene must stay intact after pausing").toBeTruthy();
		const diskTasks = readTasks(paths);
		expect(diskTasks.length === 2 && diskTasks.some((t) => t.taskId === t1.taskId) && diskTasks.some((t) => t.taskId === t2.taskId), `tasks.json must keep the original 2 tasks after pausing, actual ${JSON.stringify(diskTasks.map((t) => t.taskId))}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w1").length === 1 && runtime.assignedTasksOf("r1").length === 1, "the task ledger must survive pausing").toBeTruthy();

		// While paused: dispatching, member talk and wait are all refused; the Boss status block switches to the paused scope.
		let createBlocked = false;
		try {
			await runtime.createTask("w2", "dispatch work while paused");
		} catch (error) {
			createBlocked = errorMessage(error).includes("is paused");
		}
		expect(createBlocked, "createTask should be rejected while paused").toBeTruthy();
		const talkBlocked = await runtime.sendTalk("boss", "w2", "send a message while paused");
		expect(!talkBlocked.ok && talkBlocked.message.includes("is paused"), `sendTalk should be rejected while paused: ${JSON.stringify(talkBlocked)}`).toBeTruthy();
		const waitBlocked = runtime.checkBossWait({ mode: "any" }, false);
		expect(!waitBlocked.allowed && waitBlocked.reason.includes("is paused"), `wait should be rejected while paused: ${JSON.stringify(waitBlocked)}`).toBeTruthy();
		const bossPaused = runtime.ordonState();
		if (!bossPaused) throw new Error("the boss state block should exist after pausing");
		expect(bossPaused && bossPaused.state.includes("paused=yes") && bossPaused.lazyScope !== bossBefore?.lazyScope, `after pausing the boss state block should say paused=yes and change lazyScope: ${JSON.stringify(bossPaused)}`).toBeTruthy();

		// 2) Call resumeWork: wake only w1 and r1 (reanchor=true clears the stale block and re-injects it at the tail); w2 gets zero wakes and stays idle.
		phase = "resumed";
		contextSyncs.length = 0;
		runCalls.length = 0;
		insertCalls.length = 0;

		const resumed = await runtime.resumeWork();
		expect(resumed.ok && !runtime.isPaused, `resumeWork should succeed: ${JSON.stringify(resumed)}`).toBeTruthy();
		expect(resumed.resumedTasks, `should resume 2 tasks, actual ${resumed.resumedTasks}`).toBe(2);
		expect(resumed.resumedMembers.includes("w1") && resumed.resumedMembers.includes("r1") && !resumed.resumedMembers.includes("w2"), `only w1/r1 should resume, not w2: ${JSON.stringify(resumed.resumedMembers)}`).toBeTruthy();

		// Wait for the two recovered tasks to settle.
		resumeGates.w1.resolve();
		resumeGates.r1.resolve();
		await runtime.settlePending(5000);

		expect(runCalls.map((c) => c.name).sort().join(","), `only r1/w1 should be rerun: ${JSON.stringify(runCalls)}`).toBe("r1,w1");
		expect(contextSyncs.some((c) => c.name === "w1" && c.ctx?.reanchor === true) &&
			contextSyncs.some((c) => c.name === "r1" && c.ctx?.reanchor === true), `on resume w1/r1 state blocks should be re-injected with reanchor=true: ${JSON.stringify(contextSyncs)}`).toBeTruthy();
		expect(!contextSyncs.some((c) => c.name === "w2" && c.ctx?.reanchor === true), `the idle member w2 must not be woken by reanchor=true: ${JSON.stringify(contextSyncs)}`).toBeTruthy();
		expect(insertCalls.length, `task resumes go through runTask without extra inserts: ${JSON.stringify(insertCalls)}`).toBe(0);
		expect(runtime.tracker.get("w2")?.state, "w2 should still be idle after resuming").toBe("idle");
		expect(runtime.worktreeOf(t1.taskId)?.path, "after resuming w1 should reuse the same worktree from before the pause").toBe(wtBefore.path);

		// Verify LiveContext really removed the stale status block, leaving exactly one fresh block at the newest tail.
		for (const member of ["w1", "r1"]) {
			const msgs = appliedMessagesByMember.get(`resumed:${member}`) ?? [];
			const blocks = msgs.filter((m: { customType?: string }) => m.customType === ORDON_CONTEXT_TYPE);
			expect(blocks.length, `${member} should have exactly 1 current state block after resuming (the old one removed), actual ${blocks.length}`).toBe(1);
			expect(msgs.at(-1)?.customType, `${member} state block should be re-anchored at the newest tail after resuming`).toBe(ORDON_CONTEXT_TYPE);
		}

		const bossResumed = runtime.ordonState();
		expect(bossResumed && !bossResumed.state.includes("paused=yes") && bossResumed.lazyScope !== bossPaused.lazyScope, "after resuming the boss state block should switch back to active").toBeTruthy();
		runtime.stop();

		// 3) Lifecycle latch (FIFO): pause and resume enter the same serial queue, so the later one only starts once the earlier one settles.
		//    Deterministic latch: the stub resolves `entered` when it hits the gate and the test awaits it before asserting; release happens only via `release.resolve()`,
		//    and one macrotask is yielded with setImmediate to judge "the later one has not finished" instead of timed polling or racing.
		/** FIFO latch fixture: an independent runtime + an event order table + the two gates ("gate hit" / "may proceed"). */
	interface Fifo {
		rt: OrdonRuntime;
		seq: string[];
		at(event: string): number;
		entered: WaitSignal;
		release: WaitSignal;
		cleanup(): void;
	}
	const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
		// Events only record order (`abort:`, `release:`, `markPaused:`, `insert:`); assertions look at indexes, and the real implementation decides who goes first.
		const makeFifo = (tag: string, gate: string): Fifo => {
			const repo = mkdtempSync(join(tmpdir(), `ordon-fifo-${tag}-`));
			const fifoPaths = ordonPaths(repo);
			const fifoTeam = loadTeam(fifoPaths);
			hireStaff(fifoTeam, fifoPaths, [{ name: "m1", codename: "Ada", role: "manager", department: "core" }]);
			saveTeam(fifoPaths, fifoTeam);
			const rt = new OrdonRuntime({ cwd: repo, sessionId: `sess-fifo-${tag}`, deliverToBoss: () => {} });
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
			rt.pool.runTask = async () => ({ status: "done", text: "completed" }) as TaskOutcome;
			rt.pool.abort = async (name) => {
				seq.push(`abort:${name}`);
			};
			rt.pool.insert = async (name) => {
				seq.push(`insert:${name}`);
				if (gate === "insert") await hitGate();
				return "";
			};
			// m1 pretends to be bound to an isolated directory: this only verifies pause's ordering (reset the member cwd, then mark interrupted) without building a real worktree.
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
		// Start first, then second (the latter queues on arrival): deterministically wait until first hits the gate, assert second has not finished, then release and read the final state.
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
			expect(!secondDone, `${notYet}: ${JSON.stringify(fifo.seq)}`).toBeTruthy();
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

		// (1) resume before pause: resume's insert must land first, and only then may pause abort.
		await withFifo("a", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			expect(before.ok && before.pausedMembers.includes("m1"), `① setup: talk member m1 should already be paused: ${JSON.stringify(before)}`).toBeTruthy();
			const { r1, r2 } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.pauseWork(), "① pause must not finish early while resume's insert is unreleased", (f) => {
				expect(f.at("insert:m1") >= 0 && f.at("abort:m1") < 0, `① resume should land on the insert gate first, pause has not started aborting: ${JSON.stringify(f.seq)}`).toBeTruthy();
			});
			expect(fifo.at("insert:m1") >= 0 && fifo.at("abort:m1") > fifo.at("insert:m1"), `① resume then pause: the insert must land before pause aborts (insert@${fifo.at("insert:m1")} < abort@${fifo.at("abort:m1")}):${JSON.stringify(fifo.seq)}`).toBeTruthy();
			expect(r1.resumedMembers.includes("m1") && r2.ok && fifo.rt.isPaused, `① the final state should be paused with resume having woken m1: ${JSON.stringify({ r1, r2 })}`).toBeTruthy();
		});

		// (2) pause before resume: the later resume must wait for pause to finish completely (abort -> releaseWorktree -> markPaused -> insert).
		await withFifo("b", "release", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const { r1, r2 } = await collide(fifo, () => fifo.rt.pauseWork(), () => fifo.rt.resumeWork(), "② resume must not finish early while pause is still resetting the member directory", (f) => {
				expect(f.at("abort:m1") >= 0 && f.at("release:m1") >= 0, `② pause should have aborted and entered the member-directory reset stage: ${JSON.stringify(f.seq)}`).toBeTruthy();
			});
			const [abortAt = -1, releaseAt = -1, markAt = -1, insertAt = -1] = ["abort:m1", "release:m1", "markPaused:m1", "insert:m1"].map((event) => fifo.at(event));
			expect(abortAt >= 0 && releaseAt > abortAt && markAt > releaseAt && insertAt > markAt, `② pause then resume: abort < releaseWorktree < markPaused < insert (${abortAt}/${releaseAt}/${markAt}/${insertAt}):${JSON.stringify(fifo.seq)}`).toBeTruthy();
			expect(r1.ok && r2.ok && r2.resumedMembers.includes("m1"), `② both sides should succeed: ${JSON.stringify({ r1, r2 })}`).toBeTruthy();
		});

		// (3) A resume stuck on the insert gate receives pause: pause must still be pending, and only aborts into the paused state after release.
		await withFifo("c", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			expect(before.ok && before.pausedMembers.includes("m1"), `③ setup: talk member m1 should already be paused: ${JSON.stringify(before)}`).toBeTruthy();
			const { r1, r2, seq } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.pauseWork(), "③ pause must not return early while the insert latch is unreleased", (f) => {
				expect(f.rt.isPaused, "③ the team must not be paused before pause is released").toBe(false);
			});
			expect(inserts(seq), `③ resume should wake only once, actual insertCalls=${inserts(seq)}`).toBe(1);
			expect(seq.lastIndexOf("abort:m1"), `③ the later pause must abort only after resume's insert (insert@${fifo.at("insert:m1")} < last abort@${fifo.seq.lastIndexOf("abort:m1")}):${JSON.stringify(fifo.seq)}`).toBeGreaterThan(fifo.at("insert:m1"));
			expect(r1.ok && r1.resumedMembers.includes("m1"), `③ resume should have woken m1: ${JSON.stringify(r1)}`).toBeTruthy();
			expect(r2.ok && fifo.rt.isPaused === true, `③ pause should run only after release and enter the paused state (ok:true, resumedMembers containing the member and isPaused:true must never coexist): ${JSON.stringify(r2)}`).toBeTruthy();
		});

		// (4) Two concurrent resumes: the first inserts exactly once; before release the second must still be pending, and after release it returns the early-exit copy.
		await withFifo("d", "insert", async (fifo) => {
			fifo.rt.tracker.begin("m1");
			const before = await fifo.rt.pauseWork();
			expect(before.ok && before.pausedMembers.includes("m1"), `④ setup: talk member m1 should already be paused: ${JSON.stringify(before)}`).toBeTruthy();
			const { r1, r2, seq } = await collide(fifo, () => fifo.rt.resumeWork(), () => fifo.rt.resumeWork(), "④ the second resume must stay pending before release (never return the early-exit text early)", (f) => {
				expect(inserts(f.seq), `④ the first resume should be stuck at the insert gate, actual insertCalls=${inserts(f.seq)}`).toBe(1);
			});
			expect(inserts(seq), `④ on the first success insertCalls must be exactly 1, actual ${inserts(seq)}`).toBe(1);
			expect(r1.resumedMembers.includes("m1"), `④ the first should have woken m1: ${JSON.stringify(r1)}`).toBeTruthy();
			expect(r2.message.includes("Nothing paused needs resuming"), `④ the second should return the early-exit text after queueing: ${r2.message}`).toBeTruthy();
		});

		// (5) A failed wake of a talk-only member must leave a retryable record: the state stays interrupted with the pause copy and must not become "stopped".
		const retryRepo = mkdtempSync(join(tmpdir(), "ordon-retry-talk-"));
		try {
			const retryPaths = ordonPaths(retryRepo);
			const retryTeam = loadTeam(retryPaths);
			hireStaff(retryTeam, retryPaths, [{ name: "m1", codename: "Ada", role: "manager", department: "core" }]);
			saveTeam(retryPaths, retryTeam);
			const retryWarnings: string[] = [];
			const retryRt = new OrdonRuntime({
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
			retryRt.pool.runTask = async () => ({ status: "done", text: "completed" });
			retryRt.pool.insert = async (name, text) => {
				retryInserts.push({ name, text });
				if (failInserts > 0) {
					failInserts -= 1;
					throw new Error("temporary rack failure");
				}
				return "";
			};
			retryRt.tracker.begin("m1");
			const retryPause = await retryRt.pauseWork("wake failure retry");
			expect(retryPause.ok && retryPause.pausedMembers.includes("m1"), `⑤ setup: talk member m1 should already be paused: ${JSON.stringify(retryPause)}`).toBeTruthy();

			const firstResume = await retryRt.resumeWork();
			const failedState = retryRt.tracker.get("m1");
			expect(failedState?.state, `⑤ after the first wake failure m1 must stay interrupted awaiting retry, actual ${JSON.stringify(failedState)}`).toBe("interrupted");
			expect(failedState?.note, `⑤ the pause note should be kept after failure, actual ${JSON.stringify(failedState?.note)}`).toBe(NOTE_PAUSED);
			expect(failedState?.note, "⑤ inverse assertion: a failure awaiting retry must not be recorded as last task failed").not.toBe("last task failed");
			expect(internals(retryRt).retryMembers.has("m1"), `⑤ a retryable record must remain after failure, actual ${JSON.stringify([...internals(retryRt).retryMembers.keys()])}`).toBeTruthy();
			expect(internals(retryRt).retryMembers.get("m1"), `⑤ the retryable record must carry the member generation at failure time, actual ${JSON.stringify(internals(retryRt).retryMembers.get("m1"))} / ${mustOwn(retryTeam.members, "m1", "retry member m1").generation}`).toBe(mustOwn(retryTeam.members, "m1", "retry member m1").generation);
			expect(retryRt.hasPausedTasks(), "⑤ hasPausedTasks must still be true while a retry is pending").toBe(true);
			expect(firstResume.resumedMembers.length, `⑤ the first failure must not count into resumedMembers: ${JSON.stringify(firstResume)}`).toBe(0);
			expect(firstResume.message.includes("awaiting retry"), `⑤ the message must truthfully report the pending retry: ${firstResume.message}`).toBeTruthy();
			expect(retryWarnings.some((msg) => msg.includes("kept for retry")), `⑤ a warning should report that the entry is kept for retry: ${JSON.stringify(retryWarnings)}`).toBeTruthy();

			// (6) The second resume must not return the early-exit copy and must really insert once more.
			const secondResume = await retryRt.resumeWork();
			expect(!secondResume.message.includes("Nothing paused needs resuming"), `⑥ with a pending retry record the early-exit text must not be returned: ${secondResume.message}`).toBeTruthy();
			expect(retryInserts.length, `⑥ the second resume must actually retry, actual insertCalls=${retryInserts.length}`).toBe(2);
			expect(retryInserts.every((call) => call.text.includes("Work resumed")), `⑥ the retry should reuse the original wake text: ${JSON.stringify(retryInserts)}`).toBeTruthy();
			expect(internals(retryRt).retryMembers.has("m1") && retryRt.hasPausedTasks() === true, "⑥ on a second failure both the record and hasPausedTasks must remain").toBeTruthy();

			// (7) The third attempt succeeds: running, note cleared, records cleared; negative control: hasPausedTasks is false when nothing is paused.
			const thirdResume = await retryRt.resumeWork();
			const resumedState = retryRt.tracker.get("m1");
			expect(retryInserts.length, `⑦ the third should wake once more, actual insertCalls=${retryInserts.length}`).toBe(3);
			expect(thirdResume.resumedMembers.includes("m1"), `⑦ the third should count m1 as woken: ${JSON.stringify(thirdResume)}`).toBeTruthy();
			expect(resumedState?.state === "running" && resumedState?.note === undefined, `⑦ after a successful retry the state should be running with the pause note cleared, actual ${JSON.stringify(resumedState)}`).toBeTruthy();
			expect(internals(retryRt).retryMembers.has("m1"), "⑦ the retryable record must be cleared on success").toBe(false);
			expect(retryRt.hasPausedTasks(), "⑦ hasPausedTasks must be false after a successful retry").toBe(false);
		} finally {
			rmSync(retryRepo, { recursive: true, force: true });
		}

		// (8) No sessionId: when task recovery fails there is no snapshot on disk, so the entry must stay in memory for the next resume retry.
		const noSessRepo = mkdtempSync(join(tmpdir(), "ordon-retry-nosess-"));
		try {
			const noSessPaths = ordonPaths(noSessRepo);
			const noSessTeam = loadTeam(noSessPaths);
			hireStaff(noSessTeam, noSessPaths, [{ name: "w5", codename: "Nia", role: "worker", department: "core" }]);
			saveTeam(noSessPaths, noSessTeam);
			const noSessWarnings: string[] = [];
			const noSessRt = new OrdonRuntime({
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
				return { status: "done", text: "sessionless task completed after resume" };
			};
			const noSessTask = await noSessRt.createTask("w5", "sessionless in-flight task");
			await firstRunStarted.promise;
			const noSessPause = await noSessRt.pauseWork("sessionless pause");
			expect(noSessPause.ok && noSessPause.pausedTasks === 1, `⑧ setup: 1 sessionless task should be paused: ${JSON.stringify(noSessPause)}`).toBeTruthy();
			const originalRegister = taskInternals(internals(noSessRt).tasks).registerTask;
			taskInternals(internals(noSessRt).tasks).registerTask = () => {
				throw new Error("cannot write tasks.json to disk");
			};
			const noSessFirst = await noSessRt.resumeWork();
			expect(noSessFirst.resumedTasks, `⑧ the first round should resume 0 tasks on failure: ${JSON.stringify(noSessFirst)}`).toBe(0);
			expect(internals(noSessRt).pausedTasks.length === 1 && internals(noSessRt).pausedTasks[0]?.taskId === noSessTask.taskId, `⑧ a failed sessionless resume must put the task back into the paused snapshot for retry, actual ${JSON.stringify(internals(noSessRt).pausedTasks)}`).toBeTruthy();
			expect(noSessRt.hasPausedTasks(), "⑧ hasPausedTasks must still be true while a task awaits retry").toBe(true);
			expect(noSessFirst.message.includes("awaiting retry"), `⑧ the first-round message must truthfully report the pending retry: ${noSessFirst.message}`).toBeTruthy();
			expect(noSessWarnings.some((msg) => msg.includes("the task snapshot is preserved for a retry")), `⑧ a warning should report that the snapshot is kept: ${JSON.stringify(noSessWarnings)}`).toBeTruthy();
			taskInternals(internals(noSessRt).tasks).registerTask = originalRegister;
			const noSessSecond = await noSessRt.resumeWork();
			expect(noSessSecond.resumedTasks, `⑧ the second resume should actually continue 1 task, actual ${JSON.stringify(noSessSecond)}`).toBe(1);
			expect(noSessSecond.resumedMembers.includes("w5"), `⑧ the second should wake w5: ${JSON.stringify(noSessSecond)}`).toBeTruthy();
			expect(internals(noSessRt).pausedTasks.length, `⑧ a successful retry should empty the pending-retry snapshot, actual ${JSON.stringify(internals(noSessRt).pausedTasks)}`).toBe(0);
			await secondRunStarted.promise;
			expect(noSessRuns.length, `⑧ the continued runTask should run once more, actual ${JSON.stringify(noSessRuns)}`).toBe(2);
			noSessGate.resolve();
			await noSessRt.settlePending(5000);
		} finally {
			rmSync(noSessRepo, { recursive: true, force: true });
		}

		// (9) Snapshot union (an edge case boss proved at 19:25): A recovered and is running again while B's recovery registration failed and awaits a retry,
		// so another pause must not overwrite B wholesale — the second resume has to start both A and B.
		const carryRepo = mkdtempSync(join(tmpdir(), "ordon-carry-"));
		try {
			const carryPaths = ordonPaths(carryRepo);
			const carryTeam = loadTeam(carryPaths);
			hireStaff(carryTeam, carryPaths, [{ name: "w6", codename: "Lee", role: "worker", department: "core" }]);
			saveTeam(carryPaths, carryTeam);
			const carryRt = new OrdonRuntime({ cwd: carryRepo, sessionId: "sess-carry-1", deliverToBoss: () => {}, onWarning: () => {} });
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
				return { status: "done", text: `${_name} completed` };
			};

			const taskA = await carryRt.createTask("w6", "task A");
			await aStarted.promise;
			const taskB = await carryRt.createTask("w6", "task B");
			expect(carryRt.assignedTasksOf("w6").find((rec) => rec.taskId === taskB.taskId)?.state, "⑨ setup: task B should queue until the member is idle").toBe("queued");
			const carryPause1 = await carryRt.pauseWork("first pause");
			expect(carryPause1.pausedTasks, `⑨ setup: 2 tasks should be paused: ${JSON.stringify(carryPause1)}`).toBe(2);

			// Make "task B"'s registration fail: it never reaches pending and can only remain in the pause snapshot awaiting a retry.
			const carryRegister = taskInternals(internals(carryRt).tasks).registerTask;
			taskInternals(internals(carryRt).tasks).registerTask = function (taskId, ...args) {
				if (taskId === taskB.taskId) throw new Error("temporary registration failure for queued task");
				return carryRegister.call(this, taskId, ...args);
			};
			carryPhase = "resumed";
			const carryResume1 = await carryRt.resumeWork();
			taskInternals(internals(carryRt).tasks).registerTask = carryRegister;
			expect(carryResume1.resumedTasks, `⑨ the first round should resume only 1 (task B registration failed): ${JSON.stringify(carryResume1)}`).toBe(1);
			// With a sessionId a failed entry stays on disk (`resumeOne` already preserved the snapshot) and the memory snapshot is not written back — both are asserted.
			expect(internals(carryRt).pausedTasks.length === 0 ||
					(internals(carryRt).pausedTasks.length === 1 && internals(carryRt).pausedTasks[0]?.taskId === taskB.taskId), `⑨ a task that failed registration must stay retryable, actual in-memory snapshot ${JSON.stringify(internals(carryRt).pausedTasks.map((t) => t.taskId))}`).toBeTruthy();
			expect(internals(carryRt).resumableDiskTasks().some((t) => t.taskId === taskB.taskId), `⑨ failed items with a sessionId must stay in tasks.json awaiting retry, actual ${JSON.stringify(internals(carryRt).resumableDiskTasks().map((t) => t.taskId))}`).toBeTruthy();
			expect(carryRt.hasPausedTasks(), "⑨ hasPausedTasks must still be true while a task awaits retry").toBe(true);

			// Second pause: B is not in pending (it is only a leftover snapshot), so it must not be aborted again as "running".
			const abortBefore = carryAborts.length;
			const releaseBefore = carryReleases.length;
			const carryPause2 = await carryRt.pauseWork("second pause");
			const pause2Aborts = carryAborts.slice(abortBefore);
			const pause2Releases = carryReleases.slice(releaseBefore);
			expect(internals(carryRt).pausedTasks.some((task) => task.taskId === taskA.taskId) &&
					internals(carryRt).pausedTasks.some((task) => task.taskId === taskB.taskId), `⑨ the second pause must union this round's in-flight tasks with leftover pending retries by taskId, actual ${JSON.stringify(internals(carryRt).pausedTasks.map((t) => t.taskId))}`).toBeTruthy();
			expect(carryPause2.pausedTasks, `⑨ the summary task count must include the leftover pending-retry task: ${JSON.stringify(carryPause2)}`).toBe(2);
			expect(pause2Aborts.length === 1 && pause2Aborts.every((call) => call.name === "w6"), `⑨ the second pause should abort that member exactly once (task B is not in flight), actual ${JSON.stringify(pause2Aborts)}`).toBeTruthy();
			expect(pause2Releases.length === 1 && pause2Releases.every((call) => call.name === "w6"), `⑨ the second pause should releaseWorktree that member exactly once, actual ${JSON.stringify(pause2Releases)}`).toBeTruthy();

			// Second resume: both A and B must start.
			carryPhase = "again";
			const carryResume2 = await carryRt.resumeWork();
			expect(carryResume2.resumedTasks, `⑨ the second resume must continue both task A and task B, actual ${JSON.stringify(carryResume2)}`).toBe(2);
			await carryRt.settlePending(5000);
			expect(carryRuns.length === 2 && carryRuns.every((call) => call.phase === "again"), `⑨ the second resume should call runTask twice, actual ${JSON.stringify(carryRuns)}`).toBeTruthy();
			expect(internals(carryRt).pausedTasks.length, `⑨ no paused snapshot should remain after both tasks continue: ${JSON.stringify(internals(carryRt).pausedTasks)}`).toBe(0);
		} finally {
			rmSync(carryRepo, { recursive: true, force: true });
		}

		// (9b) Negative control: swap B for another member (a different target) — it is not in the second pause's in-flight set,
		// so it must be neither aborted nor released, yet the second resume still has to start it.
		const crossRepo = mkdtempSync(join(tmpdir(), "ordon-carry-cross-"));
		try {
			const crossPaths = ordonPaths(crossRepo);
			const crossTeam = loadTeam(crossPaths);
			hireStaff(crossTeam, crossPaths, [
				{ name: "w6", codename: "Lee", role: "worker", department: "core" },
				{ name: "w7", codename: "Kim", role: "worker", department: "core" },
			]);
			saveTeam(crossPaths, crossTeam);
			const crossRt = new OrdonRuntime({ cwd: crossRepo, sessionId: "sess-carry-2", deliverToBoss: () => {}, onWarning: () => {} });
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
				return { status: "done", text: `${name} completed` };
			};

			const crossA = await crossRt.createTask("w6", "task A");
			await crossStarted.promise;
			const crossB = await crossRt.createTask("w7", "task B");
			const crossPause1 = await crossRt.pauseWork("first pause");
			expect(crossPause1.ok && crossPause1.pausedTasks === 2, `⑨b setup: 2 tasks should be paused: ${JSON.stringify(crossPause1)}`).toBeTruthy();
			const crossRegister = taskInternals(internals(crossRt).tasks).registerTask;
			taskInternals(internals(crossRt).tasks).registerTask = function (taskId, ...args) {
				if (taskId === crossB.taskId) throw new Error("temporary registration failure for queued task");
				return crossRegister.call(this, taskId, ...args);
			};
			crossPhase = "resumed";
			const crossResume1 = await crossRt.resumeWork();
			taskInternals(internals(crossRt).tasks).registerTask = crossRegister;
			expect(crossResume1.resumedTasks, `⑨b the first round should resume only task A: ${JSON.stringify(crossResume1)}`).toBe(1);
			const abortBefore = crossAborts.length;
			const releaseBefore = crossReleases.length;
			const crossPause2 = await crossRt.pauseWork("second pause");
			const pause2Aborts = crossAborts.slice(abortBefore);
			const pause2Releases = crossReleases.slice(releaseBefore);
			expect(crossPause2.pausedTasks, `⑨b the second pause should still keep both tasks: ${JSON.stringify(crossPause2)}`).toBe(2);
			expect(internals(crossRt).pausedTasks.some((task) => task.taskId === crossA.taskId), `⑨b task A must stay in the paused snapshot: ${JSON.stringify(internals(crossRt).pausedTasks.map((task) => task.taskId))}`).toBeTruthy();
			expect(pause2Aborts.length === 1 && pause2Aborts.every((call) => call.name === "w6"), `⑨b a member of a leftover snapshot is not running and must not be aborted: ${JSON.stringify(pause2Aborts)}`).toBeTruthy();
			expect(pause2Releases.length === 1 && pause2Releases.every((call) => call.name === "w6"), `⑨b a member of a leftover snapshot must not be released: ${JSON.stringify(pause2Releases)}`).toBeTruthy();
			crossPhase = "again";
			const crossResume2 = await crossRt.resumeWork();
			expect(crossResume2.resumedTasks, `⑨b the second resume must still start both tasks: ${JSON.stringify(crossResume2)}`).toBe(2);
			await crossRt.settlePending(5000);
			expect(crossRuns.length, `⑨b the second resume should call runTask twice, actual ${JSON.stringify(crossRuns)}`).toBe(2);
			expect(internals(crossRt).pausedTasks.length, `⑨b no paused snapshot should remain after both tasks continue: ${JSON.stringify(internals(crossRt).pausedTasks)}`).toBe(0);
		} finally {
			rmSync(crossRepo, { recursive: true, force: true });
		}

		// (9c) Early-exit edge: pausing again when only leftover retry entries remain and nothing is running must not answer "nothing to pause" and drop the snapshot.
		// (In retry-queued-repause's second pause A is still running, so that case never reaches this branch; a dedicated fixture is required here.)
		const idleRetryRepo = mkdtempSync(join(tmpdir(), "ordon-retry-idle-"));
		try {
			const idlePaths = ordonPaths(idleRetryRepo);
			const idleTeam = loadTeam(idlePaths);
			hireStaff(idleTeam, idlePaths, [{ name: "w8", codename: "Otis", role: "worker", department: "core" }]);
			saveTeam(idlePaths, idleTeam);
			const idleRt = new OrdonRuntime({ cwd: idleRetryRepo, sessionId: "sess-idle-retry", deliverToBoss: () => {}, onWarning: () => {} });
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
				// The "resumed" phase lets A finish naturally (no abort); the "again" phase is B's continuation.
				return { status: "done", text: `${_name} completed` };
			};

			const taskA = await idleRt.createTask("w8", "task A");
			await idleFirstStarted.promise;
			const taskB = await idleRt.createTask("w8", "task B");
			const idlePause1 = await idleRt.pauseWork("first pause");
			expect(idlePause1.ok && idlePause1.pausedTasks === 2, `⑨c setup: 2 tasks should be paused: ${JSON.stringify(idlePause1)}`).toBeTruthy();
			const idleRegister = taskInternals(internals(idleRt).tasks).registerTask;
			taskInternals(internals(idleRt).tasks).registerTask = function (taskId, ...args) {
				if (taskId === taskB.taskId) throw new Error("temporary registration failure for queued task");
				return idleRegister.call(this, taskId, ...args);
			};
			idlePhase = "resumed";
			const idleResume1 = await idleRt.resumeWork();
			taskInternals(internals(idleRt).tasks).registerTask = idleRegister;
			expect(idleResume1.resumedTasks, `⑨c the first round should resume only task A: ${JSON.stringify(idleResume1)}`).toBe(1);
			await idleRt.settlePending(5000);
			expect(idleRt.tracker.get("w8")?.state, `⑨c setup: task A should have naturally completed and returned to idle, actual ${JSON.stringify(idleRt.tracker.get("w8"))}`).toBe("idle");
			expect(!internals(idleRt).pausedTasks.some((task) => task.taskId === taskA.taskId), `⑨c task A has finished and must not stay in the paused snapshot: ${JSON.stringify(internals(idleRt).pausedTasks.map((task) => task.taskId))}`).toBeTruthy();
			// With a sessionId a failed entry stays only in tasks.json: it must still count as "awaiting retry", otherwise the early-exit edge below cannot be verified.
			expect(internals(idleRt).pausedTasks.some((task) => task.taskId === taskB.taskId) ||
					internals(idleRt).resumableDiskTasks().some((task) => task.taskId === taskB.taskId), `⑨c setup: only task B's leftover snapshot remains, actual ${JSON.stringify({
					mem: internals(idleRt).pausedTasks.map((task) => task.taskId),
					disk: internals(idleRt).resumableDiskTasks().map((task) => task.taskId),
				})}`).toBeTruthy();

			// Nothing running, only leftover retry entries: the full flow must run and must not answer "nothing to pause".
			const idlePause2 = await idleRt.pauseWork("only leftovers awaiting retry");
			expect(!idlePause2.message.includes("nothing to pause"), `⑨c with only leftover retry items the early-exit text must not be returned: ${idlePause2.message}`).toBeTruthy();
			expect(idlePause2.pausedTasks, `⑨c the summary task count must equal the leftover snapshot count (1), actual ${JSON.stringify(idlePause2)}`).toBe(1);
			// The leftover entry's member is already idle here (A finished back to idle, B has not started), so it is not marked interrupted again:
			// the summary truthfully reports 0 working members, but the task count and "has retries" must be stated.
			expect(idlePause2.pausedMembers.length, `⑨c leftover entries' members are idle and must not be marked paused: ${JSON.stringify(idlePause2.pausedMembers)}`).toBe(0);
			expect(internals(idleRt).pausedTasks.some((task) => task.taskId === taskB.taskId), `⑨c the early exit must not drop the snapshot, actual ${JSON.stringify(internals(idleRt).pausedTasks.map((t) => t.taskId))}`).toBeTruthy();

			idlePhase = "again";
			const idleResume2 = await idleRt.resumeWork();
			expect(idleResume2.resumedTasks, `⑨c the following resume must start task B: ${JSON.stringify(idleResume2)}`).toBe(1);
			await idleRt.settlePending(5000);
			expect(internals(idleRt).pausedTasks.length, `⑨c no snapshot should remain after continuing: ${JSON.stringify(internals(idleRt).pausedTasks)}`).toBe(0);
			expect(idleRunNo, `⑨c total runTask calls should be 3 (task A first run + A continue + B continue), actual ${idleRunNo}`).toBe(3);
			expect(idleRt.assignedTasksOf("w8").find((rec) => rec.taskId === taskB.taskId)?.state, `⑨c task B must really run and land a receipt, actual ${JSON.stringify(idleRt.assignedTasksOf("w8").map((rec) => [rec.taskId, rec.state]))}`).not.toBe("queued");
		} finally {
			rmSync(idleRetryRepo, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume: only working members in a talk conversation pause and get woken by a re-anchored state block, while idle members stay idle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-pause-talk-"));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w2", codename: "Ida", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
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

		// Simulate m1 handling an ordinary talk (no pending task) while w2 is idle.
		runtime.tracker.begin("m1");
		expect(runtime.tracker.get("m1")?.state === "running" && runtime.tracker.get("w2")?.state === "idle", "precondition check").toBeTruthy();

		const paused = await runtime.pauseWork();
		expect(paused.ok && paused.pausedTasks === 0, `a working member with no ticket should pause successfully: ${JSON.stringify(paused)}`).toBeTruthy();
		expect(paused.pausedMembers.length === 1 && paused.pausedMembers[0] === "m1", `only m1 should pause: ${JSON.stringify(paused.pausedMembers)}`).toBeTruthy();
		expect(events.includes("abort:m1") && !events.includes("abort:w2"), `only m1 should abort: ${JSON.stringify(events)}`).toBeTruthy();
		expect(runtime.tracker.get("m1")?.state === "interrupted" && runtime.tracker.get("w2")?.state === "idle", "m1 interrupted and w2 idle after pausing").toBeTruthy();

		events.length = 0;
		const resumed = await runtime.resumeWork();
		expect(resumed.ok && resumed.resumedMembers.length === 1 && resumed.resumedMembers[0] === "m1", `only m1 should resume: ${JSON.stringify(resumed)}`).toBeTruthy();
		const ctxIdx = events.indexOf("context:m1:reanchor=true");
		const insertIdx = events.findIndex((e) => e.startsWith("insert:m1:"));
		expect(ctxIdx >= 0 && insertIdx > ctxIdx, `the old block should be cleared and the state block re-injected with reanchor=true before waking m1: ${JSON.stringify(events)}`).toBeTruthy();
		expect(!events.some((e) => e.includes(":w2")), `the idle member w2 must not be touched: ${JSON.stringify(events)}`).toBeTruthy();
		expect(runtime.tracker.get("w2")?.state, "w2 should stay idle").toBe("idle");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume: after finish_task closes or cancels work while paused, only members without in-flight work reset while normally continuing members stay unaffected (F1)", async () => {
	const { readTasks } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "ordon-pause-settle-"));
	try {
		const paths = ordonPaths(dir);
		// Read raw tasks.json: `readTasks()` itself filters out settled reports, so it cannot show whether the finished entry was cleared.
		const rawTasksOf = () => JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
			{ name: "w3", codename: "Ada", role: "worker", department: "core" },
			{ name: "w4", codename: "Rex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new OrdonRuntime({ cwd: dir, sessionId: "sess-pause-settle", deliverToBoss: () => {} });
		runtime.tracker.hydrate();

		const abortedMembers: string[] = [];
		const runCalls: RunRecord[] = [];
		const runDone: PhaseCall[] = [];
		const insertCalls: MemberMessage[] = [];
		const sayCalls = [];
		let phase = "first";
		// `started[phase][name]` resolves when runTask really starts; `holds[phase][name]` suspends the continuation round,
		// so the assertion can observe "running" at that exact moment.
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
		// For the third phase (pending_review control): w4's first runTask reports immediately into pending_review,
		// and the second runTask hangs on a gate in flight, with `w4SecondStart` waiting until it really runs.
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
					return { status: "done", text: "the first submits and awaits acceptance" };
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
			return { status: "done", text: `${name} completed` };
		};

		const t1 = await runtime.createTask("w1", "write task one");
		const t2 = await runtime.createTask("w2", "write task two");
		// The third member only runs an ordinary talk (no task), proving resume still wakes it normally.
		runtime.tracker.begin("w3");
		await Promise.all([mustOwn(mustOwn(started, "first", "first phase signal"), "w1", "w1 start signal").promise, mustOwn(mustOwn(started, "first", "first phase signal"), "w2", "w2 start signal").promise]);

		// -- Phase 1: during the pause only w1 is finished; w2 must keep running (control group) --
		const paused1 = await runtime.pauseWork("temporary pause");
		expect(paused1.ok && paused1.pausedTasks === 2, `should pause 2 in-flight tasks: ${JSON.stringify(paused1)}`).toBeTruthy();
		expect(paused1.pausedMembers.includes("w1") && paused1.pausedMembers.includes("w2"), `should pause w1/w2: ${JSON.stringify(paused1.pausedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, `w1 should be marked interrupted, actual ${runtime.tracker.get("w1")?.state}`).toBe("interrupted");
		expect(runtime.tracker.get("w2")?.state, `w2 should be marked interrupted, actual ${runtime.tracker.get("w2")?.state}`).toBe("interrupted");

		const doneRes = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "accept while paused" });
		expect(doneRes.ok, `finishTask(done) should succeed while paused: ${JSON.stringify(doneRes)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w1").length, "w1's ledger should be empty after closing").toBe(0);
		expect(runtime.assignedTasksOf("w2").length, `control member w2's ledger should keep 1 in-flight task: ${JSON.stringify(runtime.assignedTasksOf("w2"))}`).toBe(1);
		// Read raw tasks.json: `readTasks()` itself filters out settled reports, so it cannot show whether the done entry was cleared.
		const rawAfterDone = rawTasksOf();
		expect(rawAfterDone.length === 1 && rawAfterDone[0]?.taskId === t2.taskId, `after closing, tasks.json should keep only w2's in-flight snapshot, actual ${JSON.stringify(rawAfterDone.map((t: ReloadTask) => t.taskId))}`).toBeTruthy();

		// Count only the resume phase: during the pause finishTask goes through pool.say and notifies interrupted members.
		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumed";
		const beforeResume1 = Date.now();

		const resumed1 = await runtime.resumeWork();
		expect(resumed1.ok && !runtime.isPaused, `resumeWork should succeed: ${JSON.stringify(resumed1)}`).toBeTruthy();
		expect(resumed1.resumedTasks, `should continue only w2's in-flight task, actual ${resumed1.resumedTasks}`).toBe(1);
		expect(resumed1.resumedMembers.includes("w2") && resumed1.resumedMembers.includes("w3") && !resumed1.resumedMembers.includes("w1"), `w2/w3 should wake but not w1: ${JSON.stringify(resumed1.resumedMembers)}`).toBeTruthy();

		// Control-group hard assertion: w2 keeps running — back to running, regains its taskId, and runStartedAt is the post-recovery timestamp.
		await mustOwn(mustOwn(started, "resumed", "resumed phase signal"), "w2", "w2 continue signal").promise;
		const w2Resumed = runtime.tracker.get("w2");
		expect(w2Resumed?.state, `continued w2 should be running, actual ${JSON.stringify(w2Resumed)}`).toBe("running");
		expect(w2Resumed?.taskId, `continued w2 should carry its own taskId, actual ${JSON.stringify(w2Resumed?.taskId)}`).toBe(t2.taskId);
		expect(typeof w2Resumed?.runStartedAt === "number" && w2Resumed.runStartedAt >= beforeResume1, `continued w2 should carry a fresh runStartedAt after resume (≥${beforeResume1}), actual ${JSON.stringify(w2Resumed?.runStartedAt)}`).toBeTruthy();
		expect(runCalls.some((c) => c.phase === "resumed" && c.name === "w2"), `continued w2 must really start: ${JSON.stringify(runCalls)}`).toBeTruthy();

		// Reset side: w1 has no in-flight work left, so it is reset to idle and produces no wake at all.
		const w1Status = runtime.tracker.get("w1");
		expect(w1Status?.state, `after resume w1 should reset to idle, actual ${JSON.stringify(w1Status)}`).toBe("idle");
		expect(w1Status?.taskId, `w1's taskId should be cleared after resume, actual ${JSON.stringify(w1Status?.taskId)}`).toBe(undefined);
		expect(!w1Status?.note?.includes("is paused"), `w1's note should not keep the paused hint after resume, actual ${JSON.stringify(w1Status?.note)}`).toBeTruthy();
		expect(!resumed1.resumedMembers.includes("w1"), "w1 must not appear in resumedMembers").toBeTruthy();
		expect(!runCalls.some((c) => c.name === "w1"), `resume must not rerun w1: ${JSON.stringify(runCalls)}`).toBeTruthy();
		expect(!insertCalls.some((c) => c.name === "w1"), `resume must not insert w1: ${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(!abortedMembers.includes("w1"), `resume must not abort w1: ${JSON.stringify(abortedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w3")?.state, `w3 should be woken to running, actual ${runtime.tracker.get("w3")?.state}`).toBe("running");
		expect(insertCalls.some((c) => c.name === "w3"), `w3 should receive the wake insert: ${JSON.stringify(insertCalls)}`).toBeTruthy();

		// -- Phase 2: release w2's continuation round, whose settle trail returns to idle; then dispatch another task to the same member, proving cancellation during the pause also only resets without waking --
		mustOwn(mustOwn(holds, "resumed", "resumed latch"), "w2", "w2 latch").resolve();
		await runtime.settlePending(5000);
		expect(runtime.tracker.get("w2")?.state, `w2 should return to idle after the continued turn ends, actual ${JSON.stringify(runtime.tracker.get("w2"))}`).toBe("idle");
		// Delivery control: one continuation round must leave both a runTask-start and a runTask-done trail.
		expect(runCalls.some((c) => c.phase === "resumed" && c.name === "w2") && runDone.some((c) => c.phase === "resumed" && c.name === "w2"), `the continued turn should have both start and done: start=${JSON.stringify(runCalls)} done=${JSON.stringify(runDone)}`).toBeTruthy();
		// A continuation round that ends naturally only writes a report: the ledger stays pending_review, that snapshot is still in tasks.json, and `createTask` refuses
		// new work because "an unfinished task exists". That review behaviour is existing product semantics (the report waits in pending_review for the superior's finish_task),
		// so boss closes it out here before dispatching t3.
		const t2Done = await runtime.finishTask("boss", t2.taskId, { outcome: "done", summary: "accept after continued completion" });
		expect(t2Done.ok, `finishTask should succeed after the continued task completes: ${JSON.stringify(t2Done)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w2").length, "w2's ledger should be empty after closing").toBe(0);
		expect(readTasks(paths).length, `no task should remain after w2 closes: ${JSON.stringify(readTasks(paths).map((t) => t.taskId))}`).toBe(0);

		phase = "again";
		const t3 = await runtime.createTask("w2", "write task three");
		await mustOwn(mustOwn(started, "again", "again phase signal"), "w2", "w2 second start signal").promise;
		const paused2 = await runtime.pauseWork("pause again");
		expect(paused2.ok && paused2.pausedTasks === 1, `should pause 1 in-flight task: ${JSON.stringify(paused2)}`).toBeTruthy();
		expect(paused2.pausedMembers.includes("w2"), `should pause w2: ${JSON.stringify(paused2.pausedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w2")?.state, `w2 should be marked interrupted again, actual ${runtime.tracker.get("w2")?.state}`).toBe("interrupted");

		const cancelRes = await runtime.finishTask("boss", t3.taskId, { outcome: "cancelled", summary: "cancel while paused" });
		expect(cancelRes.ok, `finishTask(cancelled) should succeed while paused: ${JSON.stringify(cancelRes)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("w2").length, "w2's ledger should be empty after cancellation").toBe(0);
		// cancelled takes the `!pendingJob` branch while paused: it removes the ledger entry plus an `updateTasks` filter, so the in-flight snapshot must be cleared too.
		const rawAfterCancel = rawTasksOf();
		expect(rawAfterCancel.length, `tasks.json should be empty after cancellation, actual ${JSON.stringify(rawAfterCancel.map((t: ReloadTask) => t.taskId))}`).toBe(0);

		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumedCancel";
		const resumed2 = await runtime.resumeWork();
		expect(resumed2.ok && !runtime.isPaused, `resumeWork should succeed: ${JSON.stringify(resumed2)}`).toBeTruthy();
		expect(resumed2.resumedTasks, `cancelled tasks must not continue, actual ${resumed2.resumedTasks}`).toBe(0);
		expect(!resumed2.resumedMembers.includes("w2"), `cancelled w2 must not appear in resumedMembers: ${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();
		expect(resumed2.resumedMembers.includes("w3"), `w3, still in a talk conversation, should be woken: ${JSON.stringify(resumed2.resumedMembers)}`).toBeTruthy();

		const w2Cancelled = runtime.tracker.get("w2");
		expect(w2Cancelled?.state, `after cancel and resume w2 should reset to idle, actual ${JSON.stringify(w2Cancelled)}`).toBe("idle");
		expect(w2Cancelled?.taskId, `w2's taskId should be cleared after cancel and resume, actual ${JSON.stringify(w2Cancelled?.taskId)}`).toBe(undefined);
		expect(!w2Cancelled?.note?.includes("is paused"), `w2's note should not keep the paused hint after cancel and resume, actual ${JSON.stringify(w2Cancelled?.note)}`).toBeTruthy();
		expect(!runCalls.some((c) => c.name === "w2"), `resume must not rerun w2: ${JSON.stringify(runCalls)}`).toBeTruthy();
		expect(!insertCalls.some((c) => c.name === "w2"), `resume must not insert w2: ${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(!abortedMembers.includes("w2"), `resume must not abort w2: ${JSON.stringify(abortedMembers)}`).toBeTruthy();
		// Reset touches state only: neither settled nor cancelled tasks may be revived.
		expect(readTasks(paths).length, `resume must not revive already-closed tasks: ${JSON.stringify(readTasks(paths).map((t) => t.taskId))}`).toBe(0);

		// -- Phase 3: pending_review (reported, awaiting review) does not count as in flight --
		// When the ledger holds both tA(pending_review) and tB(active, in flight), pausing makes the "in flight" rule count only tB:
		// after tB is completed during the pause and recovery runs, w4 must be idle and tA's awaiting-review record must keep every field untouched.
		phase = "review";
		const tA = await runtime.createTask("w4", "write task four A");
		const tB = await runtime.createTask("w4", "write task four B");
		await w4SecondStart.promise;

		const paused3 = await runtime.pauseWork("pause while awaiting acceptance");
		expect(paused3.ok && paused3.pausedTasks === 1, `should pause 1 in-flight task (tB), actual ${JSON.stringify(paused3)}`).toBeTruthy();
		expect(paused3.pausedMembers.includes("w4"), `should pause w4: ${JSON.stringify(paused3.pausedMembers)}`).toBeTruthy();
		expect(runtime.tracker.get("w4")?.state, `w4 should be marked interrupted, actual ${JSON.stringify(runtime.tracker.get("w4"))}`).toBe("interrupted");
		const w4AtPause = runtime.assignedTasksOf("w4");
		expect(w4AtPause.length === 2 && w4AtPause.some((rec) => rec.taskId === tA.taskId && rec.state === "pending_review"), `at pause time w4's ledger should have exactly 2 entries including task A's pending_review: ${JSON.stringify(w4AtPause)}`).toBeTruthy();

		const doneTb = await runtime.finishTask("boss", tB.taskId, { outcome: "done", summary: "accept while paused" });
		expect(doneTb.ok, `finishTask(done) should succeed while paused: ${JSON.stringify(doneTb)}`).toBeTruthy();

		runCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		abortedMembers.length = 0;
		phase = "resumedReview";
		const resumed3 = await runtime.resumeWork();
		expect(resumed3.ok && !runtime.isPaused, `resumeWork should succeed: ${JSON.stringify(resumed3)}`).toBeTruthy();
		expect(!resumed3.resumedMembers.includes("w4"), `w4 must not appear in resumedMembers: ${JSON.stringify(resumed3.resumedMembers)}`).toBeTruthy();

		const w4After = runtime.tracker.get("w4");
		expect(w4After?.state, `w4 should be idle after resume, actual ${JSON.stringify(w4After)}`).toBe("idle");
		expect(w4After?.taskId, `w4's taskId should be cleared after resume, actual ${JSON.stringify(w4After?.taskId)}`).toBe(undefined);
		expect(!w4After?.note?.includes("is paused"), `w4's note should not keep the paused hint after resume, actual ${JSON.stringify(w4After?.note)}`).toBeTruthy();
		// Reset changes state only: the awaiting-review entry stays in the ledger verbatim and its state remains pending_review.
		const w4Ledger = runtime.assignedTasksOf("w4");
		expect(w4Ledger.length === 1 && w4Ledger[0]?.taskId === tA.taskId && w4Ledger[0]?.state === "pending_review", `after resume w4's ledger should keep only task A still in pending_review: ${JSON.stringify(w4Ledger)}`).toBeTruthy();
		expect(!runCalls.some((c) => c.name === "w4"), `resume must not rerun w4: ${JSON.stringify(runCalls)}`).toBeTruthy();
		expect(!insertCalls.some((c) => c.name === "w4"), `resume must not insert w4: ${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(!abortedMembers.includes("w4"), `resume must not abort w4: ${JSON.stringify(abortedMembers)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume tool and /ordon pause|resume subcommands end to end", async () => {
	const { createPauseTool } = __load2;
	const { createResumeTool } = __load3;
	const { runOrdonCommand } = __load4;
	const dir = mkdtempSync(join(tmpdir(), "ordon-pause-tools-"));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		runtime.pool.abort = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		let cancelledBossWait = 0;
		const pauseTool = createPauseTool(() => runtime, () => { cancelledBossWait += 1; });
		const resumeTool = createResumeTool(() => runtime);
		expect(pauseTool.exposure === "model-only" && resumeTool.exposure === "model-only", "pause/resume tools should be model-only").toBeTruthy();

		// 1) Call the pause tool with everyone idle: it reports that nothing needs pausing and does not lock into the paused state.
		const idleRes = await pauseTool.execute("c1", {}, undefined, undefined, TOOL_CTX);
		const idleText = toolText(idleRes, "pause tool text");
		expect(cancelledBossWait, "the pause tool should cancel the boss wait first").toBe(1);
		expect(idleText.includes("nothing to pause") && !runtime.isPaused, `when everyone is idle it must not lock into the paused state: ${idleText}`).toBeTruthy();

		// 2) Pause with w1 working through the tool, then resume through the tool.
		runtime.tracker.begin("w1");
		const pauseRes = await pauseTool.execute("c2", { reason: "have a meeting first" }, undefined, undefined, TOOL_CTX);
		const pauseText = toolText(pauseRes, "pause tool text");
		expect(runtime.isPaused && pauseText.includes("have a meeting first"), `the pause tool should pause and carry the reason: ${pauseText}`).toBeTruthy();
		const resumeRes = await resumeTool.execute("c3", {}, undefined, undefined, TOOL_CTX);
		const resumeText = toolText(resumeRes, "resume tool text");
		expect(!runtime.isPaused && resumeText.includes("Alex"), `the resume tool should restore the original working members: ${resumeText}`).toBeTruthy();

		// 3) End-to-end for the /ordon pause and /ordon resume subcommands.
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
		await runOrdonCommand("pause lunch break", deps);
		expect(cmdCancelWait === 1 && runtime.isPaused, "/ordon pause should cancel the boss wait and pause work").toBeTruthy();
		expect(notices.at(-1)?.text.includes("lunch break"), `/ordon pause should notify the reason: ${JSON.stringify(notices)}`).toBeTruthy();

		await runOrdonCommand("resume", deps);
		expect(!runtime.isPaused && notices.at(-1)?.text.includes("Work resumed"), `/ordon resume should restore work: ${JSON.stringify(notices)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pause / resume: reload handoff keeps a failed talk-only wake retry per member generation and does not re-wake already resumed members", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-retry-reload-"));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w2", codename: "Ida", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const m1Gen = mustOwn(team.members, "m1", "retry member m1").generation;
		const w2Gen = mustOwn(team.members, "w2", "retry member w2").generation;

		const makeRuntime = (sessionId: string) => {
			const rt = new OrdonRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} });
			rt.tracker.hydrate();
			rt.pool.setMemberDir = async () => {};
			rt.pool.releaseMemberDir = async () => {};
			rt.pool.setContext = async () => {};
			rt.pool.abort = async () => {};
			rt.pool.runTask = async () => ({ status: "done", text: "completed" });
			rt.pool.shutdownAndWait = async () => {};
			return rt;
		};

		// First runtime: pause two talk-only members, resume wakes m1 but fails for w2 (temporary rack error).
		const rt1 = makeRuntime("sess-retry-reload");
		const inserts1: string[] = [];
		rt1.pool.insert = async (name) => {
			inserts1.push(name);
			if (name === "w2") throw new Error("temporary rack failure");
			return "";
		};
		rt1.tracker.begin("m1");
		rt1.tracker.begin("w2");
		const paused = await rt1.pauseWork("reload retry");
		expect(paused.ok && paused.pausedMembers.length === 2, `setup: both talk-only members should pause: ${JSON.stringify(paused)}`).toBeTruthy();

		const first = await rt1.resumeWork();
		expect(first.resumedMembers.includes("m1") && !first.resumedMembers.includes("w2"), `only m1 should wake on the first resume: ${JSON.stringify(first)}`).toBeTruthy();
		expect(inserts1.length === 2 && inserts1.includes("m1") && inserts1.includes("w2"), `both members should be attempted once: ${JSON.stringify(inserts1)}`).toBeTruthy();
		expect(internals(rt1).retryMembers.size === 1 && internals(rt1).retryMembers.get("w2") === w2Gen, `only the failed member w2 with its generation should remain retryable: ${JSON.stringify([...internals(rt1).retryMembers.entries()])}`).toBeTruthy();
		expect(rt1.tracker.get("m1")?.state === "running", `the successfully resumed m1 should be running: ${JSON.stringify(rt1.tracker.get("m1"))}`).toBeTruthy();
		expect(rt1.tracker.get("w2")?.state === "interrupted" && rt1.tracker.get("w2")?.note === NOTE_PAUSED, `the failed w2 should stay interrupted awaiting retry: ${JSON.stringify(rt1.tracker.get("w2"))}`).toBeTruthy();

		// Simulate /reload: snapshot handoff, stop (clears in-memory retry state), then restore into a fresh runtime.
		const handoffRetry = rt1.snapshotReloadRetryMembers();
		expect(handoffRetry.length === 1 && handoffRetry[0]?.[0] === "w2" && handoffRetry[0]?.[1] === w2Gen, `handoff should carry only w2 and its generation: ${JSON.stringify(handoffRetry)}`).toBeTruthy();
		await rt1.stopAndWait();
		expect(internals(rt1).retryMembers.size === 0, "stopping must clear in-memory retry records as before").toBeTruthy();

		const rt2 = makeRuntime("sess-retry-reload");
		rt2.restoreReloadRetryMembers(handoffRetry);
		expect(internals(rt2).retryMembers.size === 1 && internals(rt2).retryMembers.get("w2") === w2Gen, `reload should restore the failed retry record: ${JSON.stringify([...internals(rt2).retryMembers.entries()])}`).toBeTruthy();
		const inserts2: string[] = [];
		rt2.pool.insert = async (name) => {
			inserts2.push(name);
			return "";
		};
		const second = await rt2.resumeWork();
		expect(inserts2.length === 1 && inserts2[0] === "w2", `after reload only the failed w2 should be woken, m1 must not be re-sent: ${JSON.stringify(inserts2)}`).toBeTruthy();
		expect(second.resumedMembers.length === 1 && second.resumedMembers[0] === "w2", `after reload resume should report w2: ${JSON.stringify(second)}`).toBeTruthy();
		expect(!second.message.includes("Nothing paused needs resuming"), `after reload resume must not take the early-exit path: ${second.message}`).toBeTruthy();
		expect(internals(rt2).retryMembers.size === 0, "a successful retry should clear the pending record").toBeTruthy();
		expect(rt2.tracker.get("w2")?.state === "running", `w2 should be running after the successful retry: ${JSON.stringify(rt2.tracker.get("w2"))}`).toBeTruthy();
		rt2.stop();

		// Generation isolation: if the member was re-created (generation bumped), the stale retry record must be dropped.
		const bumpedTeam = loadTeam(paths);
		mustOwn(bumpedTeam.members, "w2", "retry member w2").generation = w2Gen + 1;
		mustOwn(bumpedTeam.members, "m1", "retry member m1").generation = m1Gen + 1;
		saveTeam(paths, bumpedTeam);
		const rt3 = makeRuntime("sess-retry-reload");
		rt3.restoreReloadRetryMembers(handoffRetry);
		expect(internals(rt3).retryMembers.size === 0, `a stale generation retry record must not be restored: ${JSON.stringify([...internals(rt3).retryMembers.entries()])}`).toBeTruthy();
		rt3.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
