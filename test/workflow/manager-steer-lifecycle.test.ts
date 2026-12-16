import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, loadTeam, saveTeam } from "../../src/team/team.ts";
import { loadHandover } from "../../src/workflow/handover.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { hireStaff, internals } from "../extension/_receipt-fixture.ts";
import type { InsertRecord } from "../extension/_receipt-fixture.ts";

type Handler = (...args: unknown[]) => unknown;

// The report channel is the real pool event channel the runtime subscribes to at `start()`; the sender is resolved by codename.
const eventHandlerOf = (runtime: StewardRuntime): Handler => {
	const handler = runtime.pool.eventHandlers.find((fn) => typeof fn === "function" && fn.length >= 2);
	if (!handler) throw new Error("runtime should subscribe to member events");
	return handler as Handler;
};

const sendReport = (handler: Handler, reportKind: "blocker" | "progress", text: string): void => {
	handler("w1", {
		kind: "report",
		generation: 1,
		from: "Alex",
		to: "m1",
		text,
		escalate: false,
		department: "docs",
		reportKind,
	});
};

const pendingInDocs = (paths: ReturnType<typeof stewardPaths>): Array<{ text: string; kind?: string; from?: string; to?: string }> => {
	const book = loadHandover(paths);
	return book?.departments.docs?.items ?? [];
};

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- Shutdown: the idle coalesce window must not drop a manager steer
it("shutdown: an idle manager's buffered steer and follow-up both land in the department handover book and replay exactly once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-steer-shutdown-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);

		const inserts: InsertRecord[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, idleCoalesceMs: 120 });
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text } as InsertRecord);
			return "";
		};
		runtime.start();
		const handler = eventHandlerOf(runtime);

		// An idle manager first gets an urgent blocker: it enters the steer batch and starts the idle coalesce timer.
		sendReport(handler, "blocker", "urgent blocker");
		await tick();
		// A second message inside the same window goes to the follow-up batch (steering is disabled while coalescing).
		sendReport(handler, "progress", "progress note");
		await tick();
		expect(internals(runtime).steerBatcher.count("m1"), "the blocker should sit in the steer batch").toBe(1);
		expect(internals(runtime).followUpBatcher.count("m1"), "the progress should sit in the follow-up batch").toBe(1);

		// Shutdown before the 120ms coalesce timer fires: both queued messages must be persisted, not dropped with the timer.
		runtime.stop();
		const items = pendingInDocs(paths);
		const texts = items.map((item) => item.text);
		expect(texts.length, `both queued messages should land in the handover book, actual ${JSON.stringify(items)}`).toBe(2);
		expect(texts[0]?.includes("urgent blocker"), `the steer must be preserved first: ${JSON.stringify(items)}`).toBeTruthy();
		expect(texts[1]?.includes("progress note"), `the follow-up must be preserved second: ${JSON.stringify(items)}`).toBeTruthy();
		expect(items[0]?.from === "Alex" && items[0]?.to === "m1", `sender and recipient must be kept: ${JSON.stringify(items[0])}`).toBeTruthy();

		// A fresh runtime replays the book exactly once to the incumbent manager.
		const replayed: InsertRecord[] = [];
		const next = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, idleCoalesceMs: 120 });
		next.tracker.hydrate();
		next.pool.setContext = async () => {};
		next.pool.insert = async (name, text) => {
			replayed.push({ name, text } as InsertRecord);
			return "";
		};
		next.start();
		await tick(50);
		const delivered = replayed.map((item) => item.text);
		expect(delivered.length, `each preserved message should be delivered once, actual ${JSON.stringify(replayed)}`).toBe(2);
		expect(delivered.filter((text) => text.includes("urgent blocker")).length, "the preserved steer should not duplicate").toBe(1);
		expect(delivered.filter((text) => text.includes("progress note")).length, "the preserved follow-up should not duplicate").toBe(1);
		expect(pendingInDocs(paths).length, "acknowledged replay should empty the handover book").toBe(0);
		next.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- Pause: a pure steer queue must be handed over, never delivered
it("pause: a manager holding only steers is handed over silently and the idle coalesce timer never wakes it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-steer-pause-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
			{ name: "w2", codename: "Blair", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);

		const inserts: InsertRecord[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, idleCoalesceMs: 120 });
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text } as InsertRecord);
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		// Another member is working, so the pause is accepted instead of short-circuiting as "nothing to pause".
		runtime.tracker.begin("w2");
		const handler = eventHandlerOf(runtime);

		sendReport(handler, "blocker", "urgent blocker");
		await tick();
		expect(internals(runtime).steerBatcher.count("m1"), "the blocker should sit in the steer batch").toBe(1);

		const paused = await runtime.pauseWork();
		expect(paused.ok, `the pause should succeed: ${JSON.stringify(paused)}`).toBeTruthy();
		expect(internals(runtime).steerBatcher.count("m1"), "the steer must leave the batch on pause").toBe(0);
		expect(pendingInDocs(paths).some((item) => item.text.includes("urgent blocker")), "the pure steer must be stored in the handover book").toBeTruthy();
		expect(inserts.some((item) => item.name === "m1"), `nothing should be delivered to the idle manager while paused: ${JSON.stringify(inserts)}`).toBe(false);

		// The cancelled coalesce timer must not fire later and wake the idle manager.
		await tick(250);
		expect(inserts.some((item) => item.name === "m1"), `the stale timer must not deliver after pause: ${JSON.stringify(inserts)}`).toBeFalsy();

		// A regular resume replays the stored steer exactly once to the manager; the message is neither lost nor duplicated.
		const resumed = await runtime.resumeWork();
		expect(resumed.ok, `the resume should succeed: ${JSON.stringify(resumed)}`).toBeTruthy();
		await tick(50);
		const toManager = inserts.filter((item) => item.name === "m1");
		expect(toManager.length, `the preserved steer should be delivered once on resume, actual ${JSON.stringify(toManager)}`).toBe(1);
		expect(toManager[0]?.text.includes("urgent blocker"), "the resumed delivery should carry the preserved steer").toBeTruthy();
		expect(pendingInDocs(paths).length, "the acknowledged resume replay should empty the handover book").toBe(0);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- Deliver: the coalesced steer must settle its receipt marker
it("deliver: a deliverable receipt parked in the idle steer batch clears its pending marker once and never recovers a second copy", async () => {
	// Red/green: the idle-coalesce branch returned right after `steerBatcher.enqueue` without clearing the durable marker, so the next identical retry
	// recovered the same submission a second time into the manager's queue (insert 1 -> 2).
	const dir = mkdtempSync(join(tmpdir(), "steward-steer-deliver-receipt-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);
		const taskId = "t-steer-receipt";
		const seeded: UnifiedTaskRecord = {
			taskId,
			target: "w1",
			assigner: "m1",
			assignerLabel: "Ada",
			assignerDepartment: "docs",
			text: "seed goal",
			state: "active",
			createdAt: Date.now(),
			generation: 1,
			reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		};
		writeTaskLedger(paths, new Map<string, UnifiedTaskRecord>([[taskId, seeded]]));
		const inserts: InsertRecord[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, idleCoalesceMs: 120 });
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text } as InsertRecord);
			return "";
		};
		runtime.start();
		const payload = { kind: "deliver" as const, generation: 1, taskId, fields: { summary: "steer receipt" }, body: "steer receipt", expectedVersion: 1 };
		const first = await runtime.handleMemberRpc("w1", { ...payload, requestId: "r-steer-1" });
		expect(first.ok, `the first deliver must commit: ${first.text}`).toBe(true);
		expect(internals(runtime).steerBatcher.count("m1"), "the idle manager's receipt should sit in the steer batch").toBe(1);
		await tick(200);
		expect(inserts.filter((item) => item.text.includes("steer receipt")).length, `the batch must land once: ${JSON.stringify(inserts)}`).toBe(1);
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "the marker must be settled once the batch went out").toBeUndefined();
		const replay = await runtime.handleMemberRpc("w1", { ...payload, requestId: "r-steer-2" });
		expect(replay.ok, replay.text).toBe(true);
		await tick(200);
		expect(inserts.filter((item) => item.text.includes("steer receipt")).length, `a replay must not recover a second copy: ${JSON.stringify(inserts)}`).toBe(1);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- Foreground: useConfigNotifyCoalesce must not disable the manager idle coalesce window
it("useConfigNotifyCoalesce: an idle manager still merges an urgent blocker and a progress note within idleCoalesceMs while boss blockers stay immediate", async () => {
	// Red/green: with `useConfigNotifyCoalesce: true` the foreground extension also sets `idleCoalesceMs: 120`, but the config branch returned
	// 0ms for every non-ordinary delivery, so the manager idle steer batch never armed and each report became its own immediate insert.
	const dir = mkdtempSync(join(tmpdir(), "steward-steer-config-coalesce-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);

		const inserts: InsertRecord[] = [];
		const bossDelivered: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossDelivered.push(text);
				return true;
			},
			idleCoalesceMs: 120,
			useConfigNotifyCoalesce: true,
		});
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text, _deliveryId, streaming) => {
			inserts.push({ name, text, streaming } as InsertRecord);
			return "";
		};
		runtime.start();
		const handler = eventHandlerOf(runtime);

		sendReport(handler, "blocker", "urgent blocker");
		sendReport(handler, "progress", "progress note");
		expect(internals(runtime).steerBatcher.count("m1"), "the blocker should sit in the steer batch").toBe(1);
		expect(internals(runtime).followUpBatcher.count("m1"), "the progress should fold into the follow-up batch").toBe(1);
		expect(inserts.filter((item) => item.name === "m1"), `nothing should be inserted before the idle window elapses: ${JSON.stringify(inserts)}`).toHaveLength(0);

		await tick(250);
		const toManager = inserts.filter((item) => item.name === "m1");
		expect(toManager.length, `the idle window must merge both messages into one insert: ${JSON.stringify(inserts)}`).toBe(1);
		expect(toManager[0]?.text).toContain("urgent blocker");
		expect(toManager[0]?.text).toContain("progress note");

		// The 120ms idle window must never leak into the boss queue: a blocker is still 0ms immediate.
		bossDelivered.length = 0;
		runtime.announceToBoss("[ACCEPT BLOCKED] t-boss-blocked conflict", true, {
			taskId: "t-boss-blocked",
			deferrable: false,
			eventType: "blocker",
		});
		expect(bossDelivered.length, "a boss blocker must stay 0ms immediate even when idleCoalesceMs is set").toBe(1);
		expect(bossDelivered[0]).toContain("t-boss-blocked");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 0 semantics: notifyCoalesceMs=0 is boss-config off, never an idleCoalesceMs fallback
it("notifyCoalesceMs 0: boss ordinary deliveries go out at 0ms while manager idle coalescing still honors idleCoalesceMs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-steer-zero-notify-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);

		const inserts: InsertRecord[] = [];
		const delivered: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				delivered.push(text);
				return true;
			},
			idleCoalesceMs: 120,
			useConfigNotifyCoalesce: true,
		});
		runtime.updateConfig({ notifyCoalesceMs: 0 });
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text } as InsertRecord);
			return "";
		};
		runtime.start();
		const handler = eventHandlerOf(runtime);

		// 0 = off for the boss-facing config window: immediate delivery, not a silent fallback to the 120ms idleCoalesceMs.
		delivered.length = 0;
		runtime.announceToBoss("[ACCEPT] t-zero ready", false, {
			taskId: "t-zero",
			deferrable: true,
			eventType: "delivery",
		});
		expect(delivered.length, "notifyCoalesceMs = 0 must deliver ordinary boss deliveries immediately").toBe(1);
		expect(delivered[0]).toContain("t-zero");

		// The manager idle micro-batch is governed by idleCoalesceMs only, so it keeps working with the boss window off.
		sendReport(handler, "blocker", "urgent blocker");
		sendReport(handler, "progress", "progress note");
		expect(inserts.filter((item) => item.name === "m1"), "the manager batch must wait for the idle window").toHaveLength(0);
		await tick(250);
		const toManager = inserts.filter((item) => item.name === "m1");
		expect(toManager.length, `manager idle coalescing is independent of notifyCoalesceMs: ${JSON.stringify(inserts)}`).toBe(1);
		expect(toManager[0]?.text).toContain("urgent blocker");
		expect(toManager[0]?.text).toContain("progress note");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 0 semantics: idleCoalesceMs=0 disables the manager idle window
it("idleCoalesceMs 0: an idle manager's urgent blocker delivers immediately as a steer even with useConfigNotifyCoalesce", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-steer-zero-idle-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);

		const inserts: InsertRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => {},
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: true,
		});
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text, _deliveryId, streaming) => {
			inserts.push({ name, text, streaming } as InsertRecord);
			return "";
		};
		runtime.start();
		const handler = eventHandlerOf(runtime);

		sendReport(handler, "blocker", "urgent blocker");
		const toManager = inserts.filter((item) => item.name === "m1");
		expect(toManager.length, `idleCoalesceMs = 0 must deliver immediately without batching: ${JSON.stringify(inserts)}`).toBe(1);
		expect(toManager[0]?.text).toContain("urgent blocker");
		expect(toManager[0]?.streaming, "an unbatched urgent manager report steers immediately").toBe("steer");
		expect(internals(runtime).steerBatcher.count("m1"), "nothing should remain parked in the steer batch").toBe(0);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- Deliver: the marker comes from the real commit path and is recovered once
it("deliver: a receipt that never reached the superior keeps the durable marker, and the replay recovers it exactly once", async () => {
	// Red/green: the marker written inside the in-lock registration is the only thing that lets an interrupted submission's notice be recovered.
	// Deleting that line leaves the ledger "pending_review" with no trace that the superior was never told, so every replay silently loses the notice.
	const dir = mkdtempSync(join(tmpdir(), "steward-deliver-receipt-marker-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);
		const taskId = "t-receipt-marker";
		const seeded: UnifiedTaskRecord = {
			taskId,
			target: "w1",
			assigner: "m1",
			assignerLabel: "Ada",
			assignerDepartment: "docs",
			text: "seed goal",
			state: "active",
			createdAt: Date.now(),
			generation: 1,
			reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		};
		writeTaskLedger(paths, new Map<string, UnifiedTaskRecord>([[taskId, seeded]]));
		const inserts: string[] = [];
		let failNextInsert = true;
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, idleCoalesceMs: 120 });
		runtime.tracker.hydrate();
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			if (name === "m1" && failNextInsert) {
				failNextInsert = false;
				throw new Error("rack connection lost");
			}
			inserts.push(text);
			return "";
		};
		runtime.start();
		const payload = { kind: "deliver" as const, generation: 1, taskId, fields: { summary: "marker receipt" }, body: "marker receipt", expectedVersion: 1 };
		const first = await runtime.handleMemberRpc("w1", { ...payload, requestId: "r-marker-1" });
		expect(first.ok, `the first deliver must commit: ${first.text}`).toBe(true);
		expect(
			readTaskLedger(paths).get(taskId)?.deliverableReceiptPending,
			"the commit itself must record that the superior's receipt is still owed",
		).toBe(true);
		// The idle manager's steer batch flushes and that insert throws: the receipt never reached the superior.
		await tick(200);
		expect(inserts.length, "the failed insert must not count as delivered").toBe(0);
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "an unconfirmed send leaves the marker set").toBe(true);

		const replay = await runtime.handleMemberRpc("w1", { ...payload, requestId: "r-marker-2" });
		expect(replay.ok, replay.text).toBe(true);
		expect(replay.details?.replayed, "an identical retry must be recognised as a replay").toBe(true);
		// The recovered notice goes out through the manager's real routing point, so the marker may only settle once that insert succeeded.
		await tick(200);
		expect(inserts.length, `the recovered receipt must land once: ${JSON.stringify(inserts)}`).toBe(1);
		expect(inserts[0], "the recovered receipt must say why it is arriving late").toContain("receipt recovered after an interrupted session");
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "routing the recovered receipt settles the marker").toBeUndefined();

		const again = await runtime.handleMemberRpc("w1", { ...payload, requestId: "r-marker-3" });
		expect(again.ok, again.text).toBe(true);
		await tick(200);
		expect(inserts.length, `a third replay must not notify again: ${JSON.stringify(inserts)}`).toBe(1);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
