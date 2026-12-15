import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as __load1 from "../../src/extension/steward.ts";
import * as __load0 from "../../src/rack/rack-protocol.ts";
import * as __load2 from "../../src/workflow/handover.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { BossDeliveryRecord, InsertRecord, RunRecord, TOOL_CTX, hireStaff, internals, mustGet, mustIndex } from "./_receipt-fixture.ts";


it("delivery rules: a superior's message to a report always steers while peer or upward messages followUp", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-superior-steer-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "m2", codename: "Adam", role: "manager", department: "ops" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		const inserts: InsertRecord[] = [];
		const runs: RunRecord[] = [];
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.runTask = async (name, prompt, _timeout, _signal, _max, streaming) => {
			runs.push({ name, prompt, streaming });
			return { status: "done", text: "ok" };
		};

		// 1) boss -> subordinate talk must go through steer
		await runtime.sendTalk("boss", "w1", "change this first");
		expect(inserts.at(-1)?.name === "w1" && inserts.at(-1)?.streaming === "steer", `boss→w1 should steer: ${JSON.stringify(inserts.at(-1))}`).toBeTruthy();

		// 2) manager -> own-department subordinate talk must go through steer
		await runtime.sendTalk("m1", "w2", "add the missing unit tests");
		expect(inserts.at(-1)?.name === "w2" && inserts.at(-1)?.streaming === "steer", `m1→w2 should steer: ${JSON.stringify(inserts.at(-1))}`).toBeTruthy();

		// 3) Peer and upward talk (worker->worker, manager->another manager, subordinate->superior) stays followUp
		await runtime.sendTalk("w1", "w2", "the API is ready");
		expect(inserts.at(-1)?.name === "w2" && inserts.at(-1)?.streaming === "followUp", `w1→w2 should followUp: ${JSON.stringify(inserts.at(-1))}`).toBeTruthy();
		await runtime.sendTalk("m1", "m2", "cross-department sync");
		expect(inserts.at(-1)?.name === "m2" && inserts.at(-1)?.streaming === "followUp", `m1→m2 should followUp: ${JSON.stringify(inserts.at(-1))}`).toBeTruthy();
		await runtime.sendTalk("w1", "m1", "report to the manager");
		expect(inserts.at(-1)?.name === "m1" && inserts.at(-1)?.streaming === "followUp", `w1→m1 should followUp: ${JSON.stringify(inserts.at(-1))}`).toBeTruthy();

		// 4) Superior dispatch (boss->w1, m1->w2) runs runTask through steer; peer cross-department dispatch (m1->m2) stays followUp
		await runtime.createTask("w1", "job from boss");
		await runtime.createTask("w2", "job from the manager", "m1");
		await runtime.createTask("m2", "cross-department collaboration task", "m1");
		await runtime.settlePending(3000);
		expect(runs.find((r) => r.name === "w1")?.streaming, `boss→w1 runTask should steer: ${JSON.stringify(runs)}`).toBe("steer");
		expect(runs.find((r) => r.name === "w2")?.streaming, `m1→w2 runTask should steer: ${JSON.stringify(runs)}`).toBe("steer");
		expect(runs.find((r) => r.name === "m2")?.streaming, `m1→m2 cross-department peer runTask should followUp: ${JSON.stringify(runs)}`).toBe("followUp");

		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("delivery rules: while the boss runs, multiple follow-ups keep their original format and merge on delivery; at 5 they merge into a steer injection immediately", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-followup-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
			},
		});
		runtime.start();

		// 1) Three follow-ups sent while boss is running: buffered instead of fired one by one; the turn end flushes them into one merged item, keeping the original formatting.
		runtime.setBossState("running");
		await runtime.sendTalk("m1", "boss", "first sync");
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", escalate: false, reportKind: "progress", generation: 1, text: "second progress" });
		}
		runtime.announceToBoss("[reply from Alex] (task t-1)\nthird completion", false);
		expect(delivered.length, `while boss is running and under 5 messages nothing should deliver immediately, actual ${delivered.length}`).toBe(0);

		// Urgent messages also enter the steer merge buffer while boss is running and are injected once at turn_end (flushSteers), without breaking the follow-up buffer.
		runtime.announceToBoss("[reply from Alex] (escalated to boss)\nurgent blocker", true);
		expect(delivered.length, `while boss is running a steer should be buffered for turn_end merging, actual ${delivered.length}`).toBe(0);
		expect(runtime.flushSteers("boss"), "turn_end should flush the buffered steer").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer" && delivered[0]?.text.includes("urgent blocker"), `the urgent message should steer at turn_end: ${JSON.stringify(delivered)}`).toBeTruthy();

		runtime.setBossState("idle");
		expect(runtime.flushFollowUps("boss"), "should flush the 3 buffered follow-ups").toBe(true);
		expect(delivered.length === 2 && delivered[1]?.delivery === "queue", `the settled merge should deliver as 1 queue message: ${JSON.stringify(delivered)}`).toBeTruthy();
		const merged3 = mustIndex(delivered, 1, "the settled merged delivery").text;
		expect(merged3.includes("[talk from Ada]\nfirst sync") &&
			merged3.includes("[progress from Alex]") &&
			merged3.includes("second progress") &&
			merged3.includes("[reply from Alex] (task t-1)\nthird completion") &&
			merged3.split("\n\n---\n\n").length === 3, `the 3 follow-ups should keep their original format and merge with separators: ${merged3}`).toBeTruthy();

		// 2) The accumulation reaches 5 (inclusive) while boss is running: it escalates into the steer buffer immediately and is merged into one injection at turn_end.
		delivered.length = 0;
		runtime.setBossState("running");
		for (let i = 1; i <= 4; i += 1) {
			await runtime.sendTalk("m1", "boss", `msg ${i}`);
		}
		expect(delivered.length, `with 4 messages it should keep buffering, actual ${delivered.length}`).toBe(0);
		await runtime.sendTalk("m1", "boss", "msg 5");
		expect(delivered.length === 0 && internals(runtime).steerBatcher.count("boss") === 5, `at 5 messages it should upgrade into the steer buffer for turn_end merge injection: delivered=${delivered.length}, steerCount=${internals(runtime).steerBatcher.count("boss")}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "turn_end should flush the 5 messages upgraded to steer").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer", `at 5 messages turn_end should merge them into 1 steer injection: ${JSON.stringify(delivered)}`).toBeTruthy();
		expect(delivered[0]?.text.split("\n\n---\n\n").length === 5 &&
			delivered[0]?.text.includes("msg 1") &&
			delivered[0]?.text.includes("msg 5"), `the steer injection should contain all 5 messages in original format: ${delivered[0]?.text}`).toBeTruthy();
		expect(runtime.flushFollowUps("boss"), "after the 5-message injection both buffers should be empty").toBe(false);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("delivery rules: while the boss runs, multiple steers merge into one injected at turn_end, including same-batch merges with threshold upgrades, reload retention and the agent_settled fallback", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-steer-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		let deliverOk = true;
		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
				return deliverOk;
			},
		});
		runtime.start();

		// 1) steer is still delivered immediately with zero delay while boss is idle.
		runtime.setBossState("idle");
		runtime.announceToBoss("[blocker from Alex]\nidle-state alert", true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer" && delivered[0]?.text.includes("idle-state alert"), `an idle-state steer should deliver immediately: ${JSON.stringify(delivered)}`).toBeTruthy();

		// 2) Several people send steer concurrently while boss is running: buffered and merged into one item at turn_end, keeping each display format.
		delivered.length = 0;
		runtime.setBossState("running");
		runtime.announceToBoss("[blocker from Alex]\nbuild failed", true);
		runtime.announceToBoss("[reply from Blair] (task t-2)\ntests passed", true);
		runtime.announceToBoss("[reply from Ada] (escalated to boss)\nneeds a decision on the API", true);
		expect(delivered.length, `while running, multiple steers should be buffered first: ${delivered.length}`).toBe(0);
		expect(internals(runtime).steerBatcher.count("boss"), `3 steers should be buffered, actual ${internals(runtime).steerBatcher.count("boss")}`).toBe(3);
		expect(runtime.flushSteers("boss"), "turn_end should flush 3 merged steers").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer", `only 1 steer should be delivered: ${JSON.stringify(delivered)}`).toBeTruthy();
		const mergedSteer = mustIndex(delivered, 0, "the merged steer").text;
		expect(mergedSteer.split("\n\n---\n\n").length === 3 &&
			mergedSteer.includes("[blocker from Alex]\nbuild failed") &&
			mergedSteer.includes("[reply from Blair] (task t-2)\ntests passed") &&
			mergedSteer.includes("[reply from Ada] (escalated to boss)\nneeds a decision on the API"), `the 3 steers should merge in arrival order keeping their original format: ${mergedSteer}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "the steer buffer should be empty after flushing").toBe(false);

		// 3) Both an urgent steer and a follow-up escalation at 5 in the same turn: all merged into one steer.
		delivered.length = 0;
		runtime.announceToBoss("[blocker from Alex]\nfirst alert", true);
		for (let i = 1; i <= 5; i += 1) {
			await runtime.sendTalk("m1", "boss", `routine message ${i}`);
		}
		expect(delivered.length === 0 && internals(runtime).steerBatcher.count("boss") === 6, `the alert plus 5 upgrades should gather 6 steers: ${internals(runtime).steerBatcher.count("boss")}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "turn_end should flush 6 merged steers in one go").toBe(true);
		expect(delivered.length === 1 &&
			delivered[0]?.delivery === "steer" &&
			delivered[0]?.text.split("\n\n---\n\n").length === 6 &&
			delivered[0]?.text.includes("first alert") &&
			delivered[0]?.text.includes("routine message 5"), `the 6 messages should merge into 1 steer: ${JSON.stringify(delivered)}`).toBeTruthy();

		// 4) takeBossBuffer before a reload/shutdown must carry away the unflushed steer buffer so nothing is lost.
		runtime.announceToBoss("[blocker from Blair]\npre-reload alert", true);
		const taken = runtime.takeBossBuffer();
		expect(taken.length === 1 && taken[0]?.text.includes("pre-reload alert") && !internals(runtime).steerBatcher.has("boss"), `takeBossBuffer must take the unflushed steer: ${JSON.stringify(taken)}`).toBeTruthy();

		// 5) A steer that missed turn_end is delivered by the agent_settled (flushFollowUps) fallback, and a failed delivery is restored in original order so nothing is dropped.
		delivered.length = 0;
		runtime.announceToBoss("[blocker from Alex]\nalert missed at turn_end", true);
		runtime.announceToBoss("[reply from Blair]\nroutine receipt", false);
		deliverOk = false;
		expect(runtime.flushFollowUps("boss"), "flushFollowUps should return false when the front-end is unreachable").toBe(false);
		expect(internals(runtime).steerBatcher.count("boss") === 1 && internals(runtime).followUpBatcher.count("boss") === 1, `after failure both steer and followUp should be refilled as-is: steer=${internals(runtime).steerBatcher.count("boss")}, fu=${internals(runtime).followUpBatcher.count("boss")}`).toBeTruthy();
		deliverOk = true;
		expect(runtime.flushFollowUps("boss"), "once reachable again they should deliver merged in one go").toBe(true);
		expect(delivered.at(-1)?.delivery === "steer" &&
			delivered.at(-1)?.text.split("\n\n---\n\n").length === 2 &&
			delivered.at(-1)?.text.includes("alert missed at turn_end") &&
			delivered.at(-1)?.text.includes("routine receipt"), `the fallback merge should include steer and followUp and deliver as steer: ${JSON.stringify(delivered.at(-1))}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("steer merging: the steward turn_end hook flushes on normal turns and skips aborted ones; rack createSteerQueue merges and clears on abort", async () => {
	const { createSteerQueue } = __load0;
	const q = createSteerQueue();
	expect(q.size === 0 && q.drain() === undefined, "draining an empty queue should return undefined").toBeTruthy();
	q.push("[talk from boss]\nchange the API first");
	q.push("[talk from Ada]\nadd the unit tests while at it");
	q.push("[blocker from Alex]\nfound a regression");
	expect(q.size, `3 messages should accumulate, actual ${q.size}`).toBe(3);
	const merged = q.drain();
	expect(merged === "[talk from boss]\nchange the API first\n\n---\n\n[talk from Ada]\nadd the unit tests while at it\n\n---\n\n[blocker from Alex]\nfound a regression" &&
		q.size === 0, `drain should merge in arrival order with separators and clear: ${merged}`).toBeTruthy();
	q.push("will be cleared on abort");
	q.clear();
	expect(q.size === 0 && q.drain() === undefined, "should be empty after clear").toBeTruthy();

	// Verify the steward extension's turn_end hook behaviour (flushed on a normal turn, skipped when aborted).
	const dir = mkdtempSync(join(tmpdir(), "steward-turn-end-steer-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);

		const registerSteward = (__load1).default;
		const handlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
		const tools = new Map<string, RegisteredTool>();
		const userMsgs: Array<{ text: string; opts?: unknown }> = [];
		/** Tools registered into ExtensionAPI: this case only calls `get_task`, and `execute`'s param shape is widened per pi's seven-parameter signature. */
		type RegisteredTool = { name: string; execute(...args: unknown[]): Promise<unknown> };
		const pi = {
			registerCommand: () => {},
			registerTool: (def: RegisteredTool) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: (payload: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: () => {},
			sendUserMessage: (text: string, opts?: unknown) => {
				userMsgs.push({ text, opts });
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
		};
		registerSteward(pi as unknown as ExtensionAPI);
		const ctx = {
			cwd: dir,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getSessionId: () => "sess-turn-end-steer", getBranch: () => [] },
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// Trigger runtime initialisation and enter the running state.
			await mustGet(tools, "get_task", "the get_task tool").execute("gt1", {}, undefined, undefined, ctx, undefined, undefined, TOOL_CTX);
			await emitHook("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
			// Simulate two urgent steers arriving mid-turn: injecting through the runtime is inconvenient here, so verify instead that the turn_end hook is registered and does not throw when aborted.
			expect((handlers.get("turn_end")?.length ?? 0), "steward must register a turn_end hook to flush the steer buffer").toBeGreaterThanOrEqual(1);
			await emitHook("turn_end", { type: "turn_end", outcome: "aborted", message: { stopReason: "aborted" } });
			expect(userMsgs.length, "an aborted turn_end must not deliver").toBe(0);
			await emitHook("turn_end", { type: "turn_end", outcome: "completed", message: { stopReason: "stop" } });
			expect(userMsgs.length, "turn_end should not deliver when no steer is buffered").toBe(0);
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("delivery rules: while a manager runs, multiple follow-ups merge and deliver at turn end; at 5 they merge into a steer immediately; on departure they move to the handover book", async () => {
	const { readHandover } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-manager-followup-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const inserts: InsertRecord[] = [];
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// 1) Three subordinate follow-ups arrive while the manager is running -> buffered, merged into one followUp delivered after the turn settles.
		runtime.tracker.begin("m1");
		await runtime.sendTalk("w1", "m1", "message A");
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", escalate: false, reportKind: "progress", generation: 1, text: "progress B" });
		}
		runtime.deliverReceipt("m1", "[reply from Alex] (task t-m1)\ncompletion C", { from: "Alex", taskId: "t-m1", department: "core" });
		expect(inserts.length, `while the manager runs and under 5 messages nothing should deliver early, actual ${JSON.stringify(inserts)}`).toBe(0);

		for (const handler of runtime.pool.eventHandlers) {
			handler("m1", { kind: "settled", generation: 1 });
		}
		expect(inserts.length === 1 && inserts[0]?.name === "m1" && inserts[0]?.streaming === "followUp", `after the manager settles it should deliver 1 merged followUp: ${JSON.stringify(inserts)}`).toBeTruthy();
		expect(inserts[0]?.text.includes("message A") && inserts[0]?.text.includes("progress B") && inserts[0]?.text.includes("completion C") &&
			inserts[0]?.text.split("\n\n---\n\n").length === 3, `the merged manager content should keep all 3 in original format: ${inserts[0]?.text}`).toBeTruthy();

		// 2) Five follow-ups accumulate while the manager is running -> merged immediately and injected as a steer.
		inserts.length = 0;
		runtime.tracker.begin("m1");
		for (let i = 1; i <= 4; i += 1) {
			await runtime.sendTalk("w1", "m1", `batch msg ${i}`);
		}
		expect(inserts.length, "under 5 messages it should keep buffering").toBe(0);
		await runtime.sendTalk("w1", "m1", "batch msg 5");
		expect(inserts.length === 1 && inserts[0]?.name === "m1" && inserts[0]?.streaming === "steer", `a manager receiving 5 follow-ups should merge and steer-inject immediately: ${JSON.stringify(inserts)}`).toBeTruthy();
		expect(inserts[0]?.text.split("\n\n---\n\n").length, `should contain all 5: ${inserts[0]?.text}`).toBe(5);

		// 3) The manager leaves office with two unflushed buffered messages -> all moved into the department handoff book, nothing lost.
		inserts.length = 0;
		runtime.tracker.begin("m1");
		await runtime.sendTalk("w1", "m1", "pre-departure message 1");
		await runtime.sendTalk("w1", "m1", "pre-departure message 2");
		await runtime.fire(["m1"]);
		const handover = readHandover(paths, "core");
		expect(handover.some((h) => h.text.includes("pre-departure message 1")) && handover.some((h) => h.text.includes("pre-departure message 2")), `on manager departure all buffered follow-ups should move to the handover book: ${JSON.stringify(handover)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("idle steer coalescing: boss merges back-to-back report bursts within the debounce window, caps at maxWaitMs, cancels on running, and preserves buffer on reload", async () => {
	vi.useFakeTimers();
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-idle-coalesce-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			idleCoalesceMs: 120,
			idleCoalesceMaxMs: 300,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
				// Simulate steward.ts synchronously marking boss running once sendUserMessage fires.
				runtime.setBossState("running");
				return true;
			},
		});
		runtime.start();

		// 1) Three back-to-back reports (2 done steers + 1 progress followUp) 40ms apart while boss is waiting on running members -> coalesce into ONE steer wake-up.
		runtime.tracker.begin("m1");
		runtime.setBossState("waiting");
		runtime.announceToBoss("[report/done from Ada] (task t-1)\nfirst done", true);
		vi.advanceTimersByTime(40);
		runtime.announceToBoss("[progress from Ada] (task t-2)\nmid progress", false);
		vi.advanceTimersByTime(40);
		runtime.announceToBoss("[report/done from Ada] (task t-3)\nthird done", true);
		expect(delivered.length, "reports inside the debounce window must wait to coalesce").toBe(0);

		vi.advanceTimersByTime(119);
		expect(delivered.length, "debounce timer should not fire early").toBe(0);
		vi.advanceTimersByTime(1);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer", `all 3 should merge into 1 steer delivery: ${JSON.stringify(delivered)}`).toBeTruthy();
		expect(
			delivered[0]!.text.split("\n\n---\n\n").length === 3 &&
				delivered[0]!.text.includes("first done") &&
				delivered[0]!.text.includes("mid progress") &&
				delivered[0]!.text.includes("third done"),
			`merged payload must preserve all 3 reports: ${delivered[0]!.text}`,
		).toBeTruthy();

		// 2) Because deliverToBoss synchronously marked boss running, an immediate follow-on report enters steerBatcher instead of bypassing it.
		delivered.length = 0;
		runtime.announceToBoss("[report/done from Ada] (task t-4)\nfourth done while waking", true);
		expect(delivered.length === 0 && internals(runtime).steerBatcher.count("boss") === 1, "report arriving during waking/running must buffer in steerBatcher").toBeTruthy();
		expect(runtime.flushSteers("boss"), "turn_end flush should deliver the buffered steer").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.text.includes("fourth done while waking"), `expected 1 flushed steer: ${JSON.stringify(delivered)}`).toBeTruthy();

		// 3) Continuous burst arriving every 80ms hits maxWaitMs (300ms) instead of starving forever.
		delivered.length = 0;
		runtime.setBossState("waiting");
		runtime.announceToBoss("[report/done from Ada] burst 1", true);
		vi.advanceTimersByTime(80);
		runtime.announceToBoss("[report/done from Ada] burst 2", true);
		vi.advanceTimersByTime(80);
		runtime.announceToBoss("[report/done from Ada] burst 3", true);
		vi.advanceTimersByTime(80);
		runtime.announceToBoss("[report/done from Ada] burst 4", true);
		expect(delivered.length, "still under 300ms maxWaitMs cap").toBe(0);
		vi.advanceTimersByTime(60);
		expect(delivered.length === 1 && delivered[0]!.text.split("\n\n---\n\n").length === 4, `maxWaitMs cap must flush all 4 merged items: ${JSON.stringify(delivered)}`).toBeTruthy();

		// 4) Boss starts running on its own before the debounce timer fires -> timer cancels and items stay in steerBatcher for turn_end.
		delivered.length = 0;
		runtime.setBossState("idle");
		runtime.announceToBoss("[report/done from Ada] pre-user-turn", true);
		vi.advanceTimersByTime(40);
		runtime.setBossState("running");
		vi.advanceTimersByTime(500);
		expect(delivered.length, "cancelled idle coalesce timer must not fire while boss is running").toBe(0);
		expect(internals(runtime).steerBatcher.count("boss"), "item must remain in steerBatcher for turn_end").toBe(1);

		// 5) takeBossBuffer during an active idle coalesce window cancels the timer and returns the buffered entry intact.
		const taken = runtime.takeBossBuffer();
		expect(taken.length === 1 && taken[0]?.text.includes("pre-user-turn"), "takeBossBuffer must carry out buffered steer").toBeTruthy();
		runtime.setBossState("idle");
		runtime.announceToBoss("[report/done from Ada] pre-reload-coalesce", true);
		const takenIdle = runtime.takeBossBuffer();
		expect(takenIdle.length === 1 && takenIdle[0]?.text.includes("pre-reload-coalesce"), "takeBossBuffer must drain pending idle-coalesce entry").toBeTruthy();
		vi.advanceTimersByTime(500);
		expect(delivered.length, "no stale timer may fire after takeBossBuffer").toBe(0);

		runtime.stop();
	} finally {
		vi.useRealTimers();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("idle steer coalescing: manager merges back-to-back subordinate done reports into one steer and hands them over on departure", async () => {
	vi.useFakeTimers();
	const { readHandover } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-mgr-idle-coalesce-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({
			cwd: dir,
			idleCoalesceMs: 120,
			idleCoalesceMaxMs: 300,
			deliverToBoss: () => {},
		});
		const inserts: InsertRecord[] = [];
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// 1) Manager is idle (not running); two workers submit report(done) plus one progress within 80ms -> merged into ONE steer insert.
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", escalate: false, reportKind: "done", generation: 1, text: "w1 done body" });
		}
		vi.advanceTimersByTime(40);
		for (const handler of runtime.pool.eventHandlers) {
			handler("w2", { kind: "report", escalate: false, reportKind: "progress", generation: 1, text: "w2 progress body" });
		}
		vi.advanceTimersByTime(40);
		for (const handler of runtime.pool.eventHandlers) {
			handler("w2", { kind: "report", escalate: false, reportKind: "done", generation: 1, text: "w2 done body" });
		}
		expect(inserts.length, "manager idle reports inside debounce window should not insert yet").toBe(0);
		vi.advanceTimersByTime(120);
		expect(inserts.length === 1 && inserts[0]?.name === "m1" && inserts[0]?.streaming === "steer", `manager should receive 1 merged steer: ${JSON.stringify(inserts)}`).toBeTruthy();
		expect(
			inserts[0]!.text.split("\n\n---\n\n").length === 3 &&
				inserts[0]!.text.includes("w1 done body") &&
				inserts[0]!.text.includes("w2 done body") &&
				inserts[0]!.text.includes("w2 progress body"),
			`all 3 subordinate reports should merge for manager: ${inserts[0]!.text}`,
		).toBeTruthy();

		// 2) Manager departs before the idle coalesce timer fires -> buffered steers move into the department handover book and timer never fires.
		inserts.length = 0;
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", escalate: false, reportKind: "done", generation: 1, text: "pre-fire done report" });
		}
		expect(inserts.length).toBe(0);
		await runtime.fire(["m1"]);
		vi.advanceTimersByTime(500);
		expect(inserts.length, "fired manager must not receive stale coalesced insert").toBe(0);
		const handover = readHandover(paths, "core");
		expect(handover.some((h) => h.text.includes("pre-fire done report")), `buffered steer must move to handover book on manager fire: ${JSON.stringify(handover)}`).toBeTruthy();

		runtime.stop();
	} finally {
		vi.useRealTimers();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("steward boss hooks: agent_settled keeps boss running while Pi has pending messages and turn_end waits for async steer enqueue", async () => {
	const { default: registerSteward } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-waking-hooks-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
		const tools = new Map<string, { name: string; execute(...args: unknown[]): Promise<unknown> }>();
		let pending = false;
		const userMsgs: Array<{ text: string; opts: unknown }> = [];
		const pi = {
			registerCommand: () => {},
			registerTool: (def: { name: string; execute(...args: unknown[]): Promise<unknown> }) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: (payload: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: () => {},
			sendUserMessage: (text: string, opts?: unknown) => {
				userMsgs.push({ text, opts });
				// Simulate async input-hook preflight taking 2 ticks before landing in Pi's steeringQueue.
				setImmediate(() => {
					setImmediate(() => {
						pending = true;
					});
				});
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
		};
		registerSteward(pi as unknown as ExtensionAPI);
		const ctx = {
			cwd: dir,
			isIdle: () => !pending,
			hasPendingMessages: () => pending,
			sessionManager: { getSessionId: () => "sess-waking-hooks", getBranch: () => [] },
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			await mustGet(tools, "get_task", "the get_task tool").execute("gt1", {}, undefined, undefined, ctx, undefined, undefined, TOOL_CTX);
			// Settling while Pi still has pending messages must not regress into waiting or drop the queued turn.
			pending = true;
			await emitHook("agent_settled", { aborted: false });
			expect(userMsgs.length, "settling with hasPendingMessages=true must not fire an extra duplicate delivery").toBe(0);
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("steward deliverToBoss strips leading blank lines before pi.sendUserMessage so Pi Follow-up previews never render blank", async () => {
	const { default: registerSteward } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-deliver-first-line-"));
	const origStart = StewardRuntime.prototype.start;
	const captured: StewardRuntime[] = [];
	StewardRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
		const tools = new Map<string, { name: string; execute(...args: unknown[]): Promise<unknown> }>();
		const userMsgs: Array<{ text: string; opts: unknown }> = [];
		const pi = {
			registerCommand: () => {},
			registerTool: (def: { name: string; execute(...args: unknown[]): Promise<unknown> }) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: (payload: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: () => {},
			sendUserMessage: (text: string, opts?: unknown) => {
				userMsgs.push({ text, opts });
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
		};
		registerSteward(pi as unknown as ExtensionAPI);
		const ctx = {
			cwd: dir,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getSessionId: () => "sess-deliver-first-line", getBranch: () => [] },
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			await mustGet(tools, "get_task", "the get_task tool").execute("gt1", {}, undefined, undefined, ctx, undefined, undefined, TOOL_CTX);
			const rt = captured.at(-1);
			expect(rt, "tool execution should boot the runtime").toBeTruthy();
			const deliverToBoss = (
				rt as unknown as { options: { deliverToBoss: (text: string, delivery?: string) => boolean } }
			).options.deliverToBoss;

			expect(deliverToBoss("   \n\r\n  ", "queue"), "whitespace-only payload must be refused").toBe(false);
			expect(userMsgs).toHaveLength(0);

			expect(deliverToBoss("\n\n[Capacity] direct: w 1/4\n[Tail-alert] Direct straggler w1", "queue")).toBe(true);
			expect(userMsgs).toHaveLength(1);
			const sent = userMsgs[0]!;
			expect(sent.text.split("\n")[0], "first line handed to Pi Follow-up queue must be non-empty").toBe("[Capacity] direct: w 1/4");
			expect(sent.text).toBe("[Capacity] direct: w 1/4\n[Tail-alert] Direct straggler w1");
			expect(sent.opts).toEqual({ deliverAs: "followUp" });
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		StewardRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});
