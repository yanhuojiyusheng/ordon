import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load0 from "../../src/rack/rack-protocol.ts";
import * as __load1 from "../../src/workflow/metrics.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RackPool } from "../../src/rack/host.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { type MemberMessage, deferred, hireStaff, internals, mustGet } from "./_receipt-fixture.ts";
import { lastMessage, sseReply, startStubModel } from "../workflow/_worktree-fixture.ts";


it("rack settlement slicing: an assistant stopReason=error passes the real error through (never disguised as unknown), auto-retry recovery yields a normal done, and untracked user notices are skipped", async () => {
	const { sliceInflightAnswers } = __load0;

	// 1) Replays 89ee8b: after several tool calls the last assistant message errors with upstream_stream_interrupted and has no body.
	const interruptedMessages = [
		{ role: "user", content: [{ type: "text", text: "review the settlement race fix" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "check" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "ok" }] },
		{
			role: "assistant",
			stopReason: "error",
			errorMessage: "[code=upstream_stream_interrupted] The response was interrupted. Please retry.",
			content: [{ type: "toolCall", name: "bash" }],
		},
	];
	const [r1] = sliceInflightAnswers(interruptedMessages, [["p1", { text: "review the settlement race fix", from: 0 }]]);
	expect(r1?.id, `should return p1: ${JSON.stringify(r1)}`).toBe("p1");
	expect(r1?.text, `text should be empty when the turn errored with no body: ${JSON.stringify(r1)}`).toBe("");
	expect(r1?.error, `the last assistant stopReason=error must pass errorMessage through, never leaving it empty and disguised as unknown: ${JSON.stringify(r1)}`).toBe("[code=upstream_stream_interrupted] The response was interrupted. Please retry.");

	// 2) Transitional text exists in between but the last assistant message has stopReason=error: it must still report error, never treat half-written text as done.
	const partialErrorMessages = [
		{ role: "user", content: [{ type: "text", text: "task B" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "run the tests first" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "pass" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "", content: [] },
	];
	const [r2] = sliceInflightAnswers(partialErrorMessages, [["p2", { text: "task B", from: 0 }]]);
	expect(r2?.error, `an empty errorMessage should fall back to a generic error: ${JSON.stringify(r2)}`).toBe("assistant response error");

	// 3) The mid-stream error was retried successfully (last assistant message stopReason=stop): the body returns normally with no error.
	const recoveredMessages = [
		{ role: "user", content: [{ type: "text", text: "task C" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "transient 503", content: [] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "all checks passed" }] },
	];
	const [r3] = sliceInflightAnswers(recoveredMessages, [["p3", { text: "task C", from: 0 }]]);
	expect(r3?.error === undefined && r3?.text === "all checks passed", `auto-retry recovery should yield a normal done: ${JSON.stringify(r3)}`).toBeTruthy();

	// 4) An untracked user notification is mixed in at the start offset: align to the user turn matching job.text so the answer is not misattributed.
	const interleavedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] old task already settled" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "received the old-task settlement notice" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] run 6c65ff" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "6c65ff completed" }] },
	];
	const [r4] = sliceInflightAnswers(interleavedMessages, [["p4", { text: "[task from boss] run 6c65ff", from: 0 }]]);
	expect(r4?.error === undefined && r4?.text === "6c65ff completed", `untracked notices should be skipped and the target task answer sliced out: ${JSON.stringify(r4)}`).toBeTruthy();

	// 5) Tracked, but the conversation has no matching user turn (history rebuilt by compaction / template expansion rewrote the body / cleared before delivery):
	//    the reply of an adjacent untracked notification must not count as that task's result; the cursor does not advance and later alignment still works.
	const unmatchedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] old task already settled" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "received the old-task settlement notice" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] run bbbb" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "bbbb completed" }] },
	];
	const [lost, kept] = sliceInflightAnswers(unmatchedMessages, [
		["lost", { text: "[task from boss] run aaaa", from: 0 }],
		["kept", { text: "[task from boss] run bbbb", from: 2 }],
	]);
	expect(lost?.text === "" && lost?.error === undefined, `an unmatched task must not borrow another task's answer: ${JSON.stringify(lost)}`).toBeTruthy();
	expect(kept?.error === undefined && kept?.text === "bbbb completed", `a task after an unmatched one still needs accurate attribution: ${JSON.stringify(kept)}`).toBeTruthy();

	// 6) A formal empty-text sentinel (a task registered by wait-settled) has no body to match, so the existing range semantics stand.
	const sentinelMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] old task already settled" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "received the old-task settlement notice" }] },
	];
	const [s1] = sliceInflightAnswers(sentinelMessages, [["wait1", { text: "", from: 0 }]]);
	expect(s1?.error === undefined && s1?.text === "received the old-task settlement notice", `an empty-text sentinel must not be treated as unmatched: ${JSON.stringify(s1)}`).toBeTruthy();

	// 7) Consecutive tasks with identical text: each slices its own range; equal text must not merge the segments.
	const repeatedMessages = [
		{ role: "user", content: [{ type: "text", text: "rerun" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "first result" }] },
		{ role: "user", content: [{ type: "text", text: "rerun" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "second result" }] },
	];
	const [k1, k2] = sliceInflightAnswers(repeatedMessages, [
		["k1", { text: "rerun", from: 0 }],
		["k2", { text: "rerun", from: 2 }],
	]);
	expect(k1?.text === "first result" && k2?.text === "second result", `consecutive tasks with identical text should each be attributed correctly: ${JSON.stringify([k1, k2])}`).toBeTruthy();

	// 8) An empty-body sentinel whose `from` is later than the previous job's range must start at its own `from`, never
	//    slice the reply of an earlier user turn that happens to sit between the cursor and that offset.
	const laterSentinelMessages = [
		{ role: "user", content: [{ type: "text", text: "task alpha" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "alpha result" }] },
		{ role: "user", content: [{ type: "text", text: "untracked notice" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "notice result" }] },
	];
	const [alpha, sentinel] = sliceInflightAnswers(laterSentinelMessages, [
		["alpha", { text: "task alpha", from: 0 }],
		["sentinel", { text: "", from: 3 }],
	]);
	expect(alpha?.text === "alpha result", `the first job still slices its own range: ${JSON.stringify(alpha)}`).toBeTruthy();
	expect(sentinel?.text === "" && sentinel?.error === undefined, `a later empty-body sentinel must not borrow the preceding reply: ${JSON.stringify(sentinel)}`).toBeTruthy();

	// 9) A resume-wait sentinel (registered by `resume-wait` while the member waits) is woken by a custom `steward-receipt`
	//    message: the member's plain-text reply after that custom message must be sliced out, never dropped as empty.
	const resumeWaitMessages = [
		{ role: "user", content: [{ type: "text", text: "initial task" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "initial reply" }] },
		{ role: "custom", customType: "steward-receipt", content: [{ type: "text", text: "[steward] receipt: subordinate delivered" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Got it, I will review and continue." }] },
	];
	const [wokeAtCustom] = sliceInflightAnswers(resumeWaitMessages, [["p1", { text: "", from: 2, resumeWait: true }]]);
	expect(
		wokeAtCustom?.error === undefined && wokeAtCustom?.text === "Got it, I will review and continue.",
		`a resume-wait sentinel woken by a custom receipt must collect the assistant reply after it: ${JSON.stringify(wokeAtCustom)}`,
	).toBeTruthy();
	const [wokeAfterCustom] = sliceInflightAnswers(resumeWaitMessages, [["p1", { text: "", from: 3, resumeWait: true }]]);
	expect(
		wokeAfterCustom?.error === undefined && wokeAfterCustom?.text === "Got it, I will review and continue.",
		`a resume-wait sentinel registered after the receipt must still collect the reply that follows it: ${JSON.stringify(wokeAfterCustom)}`,
	).toBeTruthy();

	// 10) A resume-wait sentinel must stop before the next user turn: a task dispatched right after the wait was restored
	//     still gets its own reply (never judged empty because the sentinel consumed its user turn).
	const nextTaskMessages = [
		{ role: "user", content: [{ type: "text", text: "initial task" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "initial reply" }] },
		{ role: "custom", customType: "steward-receipt", content: [{ type: "text", text: "[steward] receipt: subordinate delivered" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] new task" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "new task result" }] },
	];
	const [waiter, nextTask] = sliceInflightAnswers(nextTaskMessages, [
		["p1", { text: "", from: 3, resumeWait: true }],
		["p2", { text: "[task from boss] new task", from: 3 }],
	]);
	expect(waiter?.text === "", `a resume-wait sentinel must not claim the next user turn's reply: ${JSON.stringify(waiter)}`).toBeTruthy();
	expect(
		nextTask?.error === undefined && nextTask?.text === "new task result",
		`the task dispatched after the restored wait must still get its own reply: ${JSON.stringify(nextTask)}`,
	).toBeTruthy();

	// 11) A legacy empty-text sentinel (wait-settled) must not steal a user turn whose reply belongs to another tracked job.
	const [legacyWaiter, legacyNextTask] = sliceInflightAnswers(nextTaskMessages, [
		["p1", { text: "", from: 3 }],
		["p2", { text: "[task from boss] new task", from: 3 }],
	]);
	expect(legacyWaiter?.text === "", `a wait-settled sentinel must not steal a tracked task's user turn reply: ${JSON.stringify(legacyWaiter)}`).toBeTruthy();
	expect(
		legacyNextTask?.error === undefined && legacyNextTask?.text === "new task result",
		`the tracked task after a wait-settled sentinel must still be attributed its reply: ${JSON.stringify(legacyNextTask)}`,
	).toBeTruthy();
});

it("rack resume-wait end to end: a restored wait woken by a receipt custom message settles with the member's plain-text reply", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-resume-wait-"));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const stub = await startStubModel(async (request, response) => {
		const last = await lastMessage(request);
		sseReply(response, "resume-wait", { content: last.text.includes("receipt") ? "PLAIN REPLY TO RECEIPT" : "PLAIN REPLY TO TASK" }, "stop");
	});
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	try {
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: { stub: { baseUrl: stub.baseUrl, api: "openai-completions", apiKey: "[REDACTED]", models: [{ id: "probe", reasoning: false }] } },
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		const rack = await pool.ensureMember("w1");

		// Baseline: a normal task settles with the member's plain-text reply.
		const normal = await pool.runTask("w1", "initial task", 20_000);
		expect(normal.status, `normal task baseline should settle done: ${JSON.stringify(normal)}`).toBe("done");
		expect(normal.text, `normal task baseline body: ${JSON.stringify(normal)}`).toContain("PLAIN REPLY TO TASK");

		// Restored wait (/reload or rack crash path): arm resume-wait, then wake the member with a receipt custom message.
		const resumed = pool.resumeWait("w1", 600, true, 20_000);
		let waiting = false;
		const deadline = Date.now() + 5_000;
		while (!waiting && Date.now() < deadline) {
			const status = await rack.send({ type: "status", name: "w1" }, 5_000);
			waiting = status.waiting === true;
			if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(waiting, "resume-wait must arm the restored wait").toBe(true);
		await pool.insert("w1", "[steward] receipt: subordinate delivered", undefined, "followUp");
		const outcome = await resumed;
		expect(outcome.status, `resume-wait woken by a receipt must settle with the reply, never unknown: ${JSON.stringify(outcome)}`).toBe("done");
		expect(outcome.text, `resume-wait receipt wake body: ${JSON.stringify(outcome)}`).toContain("PLAIN REPLY TO RECEIPT");
	} finally {
		await pool.shutdownAndWait().catch(() => undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await stub.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("rack preflight gating: concurrent prompts pass preflight serially so they never hit _startRun and trigger already processing; the gate never deadlocks after an exception", async () => {
	const { createPromptGate } = __load0;
	const gate = createPromptGate();

	// Only explicit phase synchronisation throughout, no wall-clock timers: the old case paired a 15ms pre-check with a 40ms occupancy window, so under
	// heavy-load scheduling jitter or a slightly slow pre-check (>25ms) the third path legitimately started after the first round ended while the assertion
	// still demanded queued, producing a false red (once observed: notice:started,6c65ff:queued,628aca:started).
	const preparations = deferred(); // the async `_preparePrompt` pre-check is released only after all three paths have queued
	const releaseWindow = deferred(); // the first round's occupancy window closes only after the other two are judged queued
	const done = new Map();
	const entered: string[] = [];
	const dispositions: string[] = [];
	let isStreaming = false;
	let activeStarts = 0;
	let concurrentStarts = 0;
	let preflightsInFlight = 0;

	const fakePrompt = (label: string) => {
		const finished = deferred();
		done.set(label, finished);
		return gate.enqueue(async (release) => {
			entered.push(label);
			preflightsInFlight += 1;
			// Simulate an async `_preparePrompt` (input hook / auth), where isStreaming has not been set true by this call yet.
			await preparations.promise;
			preflightsInFlight -= 1;
			if (isStreaming) {
				// The first round still owns the slot, so this path is released as queued and never enters `_startRun`.
				dispositions.push(`${label}:queued`);
				release();
				finished.resolve();
				return;
			}
			isStreaming = true;
			activeStarts += 1;
			if (preflightsInFlight > 0) concurrentStarts += 1;
			dispositions.push(`${label}:started`);
			// Enter `_startRun`, take activeRun synchronously and then open the gate, without blocking the whole LLM round.
			release();
			if (label === "notice") await releaseWindow.promise;
			isStreaming = false;
			activeStarts -= 1;
			finished.resolve();
		});
	};

	const prompts = [fakePrompt("notice"), fakePrompt("6c65ff"), fakePrompt("628aca")];
	// After all three paths have queued, drain microtasks only: with correct gating only the first round reaches the pre-check while the other two still hang on the prev chain.
	for (let i = 0; i < 4; i += 1) await Promise.resolve();
	expect(entered.join(","), `preflight must be serial: the latter two must not enter before the first lands: ${entered.join(",")}`).toBe("notice");
	expect(gate.pending.size, `all three should be pending: ${gate.pending.size}`).toBe(3);

	preparations.resolve();
	await Promise.all([mustGet(done, "6c65ff", "done").promise, mustGet(done, "628aca", "done").promise]);
	expect(concurrentStarts, `no concurrent entry into _startRun is allowed, actual ${concurrentStarts}`).toBe(0);
	expect(dispositions.join(","), `the latter two must be released as queued while the first occupies the gate: ${dispositions.join(",")}`).toBe("notice:started,6c65ff:queued,628aca:queued");
	expect(activeStarts, `only one _startRun may run while the first occupies the gate: ${activeStarts}`).toBe(1);

	releaseWindow.resolve();
	await Promise.all(prompts);
	expect(gate.pending.size, `pending should be empty once everything lands: ${gate.pending.size}`).toBe(0);

	// Error path: a failing pre-check is released by the gate's finally; later submissions must not deadlock.
	const failing = gate.enqueue(async () => {
		throw new Error("auth failed");
	});
	const next = gate.enqueue(async (release) => {
		release();
		return "ok";
	});
	const err = await failing.catch((e) => e);
	expect(err instanceof Error && err.message === "auth failed", `the first should pass the exception through: ${err}`).toBeTruthy();
	expect((await next), "subsequent submissions must be released after the first throws").toBe("ok");
	expect(gate.pending.size, `pending must also be empty after an exception exits: ${gate.pending.size}`).toBe(0);
});

it("finishTask aborting a waiting main task and rescheduling a concurrent one sends the settlement notice via say, never an insert that jumps the new turn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-finish-requeue-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "lead", codename: "Mira", role: "manager", department: "Fix Division" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-finish-requeue", deliverToBoss: () => {} });
		const inserts: MemberMessage[] = [];
		const says: MemberMessage[] = [];
		let releaseT2: (() => void) | undefined;
		let runCount = 0;
		const t2Started = new Promise((resolve) => {
			runtime.pool.runTask = async (name, text, _timeout, signal) => {
				runCount += 1;
				if (runCount === 1) {
					// Simulate the main task entering waiting, awaiting finishTask to trigger abort.
					runtime.tracker.observe(name, { kind: "waiting" });
					return await new Promise((resolveTask) => {
						signal?.addEventListener("abort", () => resolveTask({ status: "failed", text: "", error: "cancelled" }), { once: true });
					});
				}
				resolve(text);
				await new Promise<void>((settle) => {
					// Wait for finishTask's abort/reorder path to finish before reporting, so the case does not end early.
					releaseT2 = () => {
						settle();
					};
				});
				return { status: "done", text: "6c65ff delivered formally" };
			};
		});
		runtime.pool.abort = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			says.push({ name, text });
		};
		runtime.pool.setContext = async () => {};

		try {
			const t1 = await runtime.createTask("lead", "main task e8e821");
			// Wait for t1 to enter waiting.
			for (let i = 0; i < 40 && runtime.tracker.get("lead")?.state !== "waiting"; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(runtime.tracker.get("lead")?.state, `setup: the main task should be waiting, actual t1=${JSON.stringify(t1)} tracker=${JSON.stringify(runtime.tracker.get("lead"))}`).toBe("waiting");

			// Attach the second concurrent non-writing task 6c65ff (createTask takes the concurrent + insert path while a manager is in flight).
			const t2 = await runtime.createTask("lead", "concurrent task 6c65ff");
			inserts.length = 0; // clear the notifications from creating the concurrent task so only finishTask-phase calls are observed.

			const fin = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "e8e821 accepted" });
			expect(fin.ok, `finishTask should succeed: ${JSON.stringify(fin)}`).toBeTruthy();
			await t2Started;

			const finishInserts = inserts.filter((item) => item.text.includes(t1.taskId));
			const finishSays = says.filter((item) => item.text.includes(t1.taskId));
			expect(finishInserts.length, `after finishTask aborts the old turn and reschedules the concurrent task, pool.insert must not jump the turn, actual ${JSON.stringify(finishInserts)}`).toBe(0);
			expect(finishSays.length, `the finishTask settlement notice should go through pool.say into history silently, actual ${JSON.stringify(finishSays)}`).toBe(1);

			releaseT2?.();
			await internals(runtime).taskPromises.get(t2.taskId);
			const { readTaskMetrics } = __load1;
			const rows = readTaskMetrics(paths);
			const t2Rows = rows.filter((row) => row.taskId === t2.taskId);
			const t2Row = t2Rows[0];
			expect(t2Rows.length === 1 && t2Row?.status === "done", `the rescheduled concurrent task should settle as done, never unknown: ${JSON.stringify(t2Rows)}`).toBeTruthy();
		} finally {
			releaseT2?.();
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
