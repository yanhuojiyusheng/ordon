import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bossBufferOwnerFile, ordonPaths } from "../../src/project/paths.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	buildCapacityFooter,
	nextTailAlertDueAt,
	planCapacityFooter,
	stripCapacityFooter,
	TAIL_ALERT_OWNER_COOLDOWN_MS,
	TAIL_LONG_TASK_MS,
	TailAlertTracker,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import {
	isNotificationStillValid,
	pruneQueuedNotification,
	type NotificationTaskStateView,
	type QueuedFollowUp,
} from "../../src/workflow/followup-batch.ts";
import { push as pushHandover, readHandover } from "../../src/workflow/handover.ts";
import { readOpsCounters } from "../../src/workflow/ops-counters.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("notification guard: validates deliver, progress, blocker, stall, talk, and system semantics against live task revisions", () => {
	const live = new Map<string, NotificationTaskStateView>([
		[
			"t-review",
			{ state: "pending_review", reportedDone: true, stateRevision: 3, deliverableVersion: 1, reworkCount: 0 },
		],
		[
			"t-active",
			{ state: "active", reportedDone: false, stateRevision: 2, deliverableVersion: 0, reworkCount: 1 },
		],
		[
			"t-plain-upgraded",
			{ state: "pending_review", reportedDone: true, stateRevision: 4, deliverableVersion: 1, reworkCount: 0 },
		],
	]);

	// Untagged, talk, and system notifications are never dropped even if the task is gone
	expect(isNotificationStillValid(undefined, live)).toBe(true);
	expect(isNotificationStillValid({ category: "talk", taskId: "t-closed", emittedAt: 1 }, live)).toBe(true);
	expect(isNotificationStillValid({ category: "system", taskId: "t-closed", emittedAt: 1 }, live)).toBe(true);

	// deliver: valid only while still pending_review on the same deliverableVersion & reworkCount
	expect(
		isNotificationStillValid(
			{ category: "deliver", taskId: "t-review", taskRevision: 2, deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			live,
		),
	).toBe(true);
	expect(
		isNotificationStillValid(
			{ category: "deliver", taskId: "t-closed", taskRevision: 2, deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			live,
		),
	).toBe(false);
	expect(
		isNotificationStillValid(
			{ category: "deliver", taskId: "t-active", taskRevision: 1, deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			live,
		),
	).toBe(false);
	expect(
		isNotificationStillValid(
			{ category: "deliver", taskId: "t-review", taskRevision: 2, deliverableVersion: 2, reworkCount: 0, emittedAt: 1 },
			live,
		),
	).toBe(false);
	expect(
		isNotificationStillValid(
			{ category: "deliver", taskId: "t-review", taskRevision: 2, deliverableVersion: 1, reworkCount: 1, emittedAt: 1 },
			live,
		),
	).toBe(false);
	// Unversioned turn-end receipt is superseded once a formal deliverable commits at a newer revision
	expect(
		isNotificationStillValid(
			{ category: "deliver", taskId: "t-plain-upgraded", taskRevision: 2, reworkCount: 0, emittedAt: 1 },
			live,
		),
	).toBe(false);

	// progress, blocker, and stall: valid while active/queued on same reworkCount; dropped once delivered or closed
	for (const category of ["progress", "blocker", "stall"] as const) {
		expect(
			isNotificationStillValid(
				{ category, taskId: "t-active", taskRevision: 2, deliverableVersion: 0, reworkCount: 1, emittedAt: 1 },
				live,
			),
		).toBe(true);
		// Prior rework round is stale
		expect(
			isNotificationStillValid({ category, taskId: "t-active", reworkCount: 0, emittedAt: 1 }, live),
		).toBe(false);
		// Task already delivered into pending_review -> stale (including blocker!)
		expect(
			isNotificationStillValid({ category, taskId: "t-review", reworkCount: 0, emittedAt: 1 }, live),
		).toBe(false);
		// Task closed -> stale
		expect(
			isNotificationStillValid({ category, taskId: "t-closed", reworkCount: 0, emittedAt: 1 }, live),
		).toBe(false);
	}

	// Synthetic mergedItems: prunes only stale parts and rebuilds text + receiptsDone cleanly
	const synthetic: QueuedFollowUp = {
		text: "body A\n\n---\n\nbody B",
		persistedId: "p-synth",
		receiptsDone: [
			{ taskId: "t-closed", version: 1 },
			{ taskId: "t-review", version: 1 },
		],
		mergedItems: [
			{
				text: "body A\n\n[Capacity] stale footer",
				taskId: "t-closed",
				receiptVersion: 1,
				guard: { category: "deliver", taskId: "t-closed", deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			},
			{
				text: "body B\n\n[Capacity] stale footer",
				taskId: "t-review",
				receiptVersion: 1,
				guard: { category: "deliver", taskId: "t-review", deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			},
		],
	};
	const pruned = pruneQueuedNotification(synthetic, live, stripCapacityFooter);
	expect(pruned.dropped).toHaveLength(1);
	expect(pruned.dropped[0]?.taskId).toBe("t-closed");
	expect(pruned.keep?.text).toBe("body B");
	expect(pruned.keep?.receiptsDone).toEqual([{ taskId: "t-review", version: 1 }]);
	expect(pruned.keep?.persistedId).toBe("p-synth");
});

it("boss queues: finish_task eagerly evicts stale deliver notifications, skips empty wakes, and keeps live siblings + fresh [Capacity]", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-stale-boss-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "w3", codename: "Cora", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-stale-boss",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	try {
		rt.start();
		const tA = await rt.createTask("w1", "Fix task A");
		const tB = await rt.createTask("w2", "Fix task B");
		expect(readTaskLedger(paths).get(tA.taskId)?.stateRevision).toBe(1);

		// Boss is mid-turn: deliveries from w1 and w2 stage into buffers instead of firing immediately.
		rt.setBossState("running");
		bossPayloads.length = 0;

		const loaded = loadTeam(paths);
		const delivery = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
					deliverReport: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
				};
			}
		).delivery;

		// Before delivering, w1 sends both a progress update and a blocker -> both sit buffered while Boss runs.
		delivery.deliverReport(loaded.members.w1!, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "progress",
			taskId: tA.taskId,
			text: "Still investigating A",
		});
		delivery.deliverReport(loaded.members.w1!, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "blocker",
			taskId: tA.taskId,
			text: "Temporary blocker on A",
		});

		// w1 then resolves the blocker and delivers v1; w2 also delivers v1.
		delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: tA.taskId,
			fields: { summary: "Task A complete." },
			body: "## Summary\n\nTask A complete.",
			expectedVersion: 1,
		});
		delivery.deliverDeliverable(loaded.members.w2!, {
			kind: "deliver",
			generation: 1,
			taskId: tB.taskId,
			fields: { summary: "Task B complete." },
			body: "## Summary\n\nTask B complete.",
			expectedVersion: 1,
		});
		expect(readTaskLedger(paths).get(tA.taskId)?.stateRevision).toBe(2);
		expect(bossPayloads).toHaveLength(0);

		// Boss already closes task A before the turn finishes!
		const finA = await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "Accepted A" });
		expect(finA.ok, finA.message).toBe(true);

		// Flush when Boss settles: stale A (progress, blocker, AND deliver v1) are completely gone; ONLY live B arrives!
		rt.setBossState("idle", { skipTailWake: true });
		expect(rt.flushFollowUps("boss")).toBe(true);
		expect(bossPayloads).toHaveLength(1);
		const delivered = bossPayloads[0]!;
		expect(delivered).toContain(tB.taskId);
		expect(delivered).toContain("Task B complete.");
		expect(delivered).not.toContain(tA.taskId);
		expect(delivered).not.toContain("Still investigating A");
		expect(delivered).not.toContain("Temporary blocker on A");
		// Solo surviving delivery with zero other open tasks has no self-echo `[READY]` or unnecessary `[Capacity]`
		expect(delivered).not.toContain("ACCEPT (1)");
		expect(delivered).not.toContain("[Capacity]");

		// Now queue a second delivery scenario where ALL buffered items become stale before flush -> zero wakes!
		const tC = await rt.createTask("w3", "Fix task C");
		rt.setBossState("running");
		bossPayloads.length = 0;
		delivery.deliverDeliverable(loaded.members.w3!, {
			kind: "deliver",
			generation: 1,
			taskId: tC.taskId,
			fields: { summary: "Task C complete." },
			body: "## Summary\n\nTask C complete.",
			expectedVersion: 1,
		});
		const finC = await rt.finishTask("boss", tC.taskId, { outcome: "done" });
		expect(finC.ok, finC.message).toBe(true);
		rt.setBossState("idle", { skipTailWake: true });
		expect(rt.flushFollowUps("boss")).toBe(false);
		expect(bossPayloads).toHaveLength(0);
	} finally {
		await rt.stopAndWait();
	}
});

it("persisted boss-buffer and restart: stale queued receipt is dropped on replay and acknowledged on disk without resurrecting", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-stale-persist-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const sessionId = "sess-stale-persist";
	const bossMsgs1: string[] = [];
	const rt1 = new OrdonRuntime({
		cwd: dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMsgs1.push(text);
			return true;
		},
	});
	rt1.pool.say = async () => {};
	rt1.pool.insert = async () => "";
	rt1.pool.runTask = () => new Promise(() => {});

	let taskId = "";
	try {
		rt1.start();
		const created = await rt1.createTask("w1", "Persisted task");
		taskId = created.taskId;
		rt1.setBossState("running");
		const loaded = loadTeam(paths);
		(
			rt1 as unknown as {
				delivery: { deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void };
			}
		).delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId,
			fields: { summary: "Persisted deliverable" },
			body: "## Summary\n\nPersisted deliverable",
			expectedVersion: 1,
		});
		// Persist buffered boss notification to disk on shutdown before Boss ever received it
		expect(rt1.persistBossBuffer()).toBe(1);
		expect(existsSync(bossBufferOwnerFile(paths, sessionId))).toBe(true);
	} finally {
		await rt1.stopAndWait();
	}

	// Task is settled out-of-band on disk (e.g. closed in another front-end / CLI)
	const ledger = readTaskLedger(paths);
	ledger.delete(taskId);
	writeTaskLedger(paths, ledger);

	// New runtime restarts with the same sessionId and hydrates the persisted boss buffer
	const bossMsgs2: string[] = [];
	const rt2 = new OrdonRuntime({
		cwd: dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMsgs2.push(text);
			return true;
		},
	});
	rt2.pool.say = async () => {};
	rt2.pool.insert = async () => "";
	try {
		rt2.start();
		// Pre-send filter drops the stale replayed deliver, skips waking Boss, and deletes the persisted buffer file
		expect(rt2.flushFollowUps("boss")).toBe(false);
		expect(bossMsgs2).toHaveLength(0);
		expect(existsSync(bossBufferOwnerFile(paths, sessionId))).toBe(false);
	} finally {
		await rt2.stopAndWait();
	}
});

it("rework and talk semantics: rework evicts stale v1 deliver while talk and auto-closed explorer notices survive task closure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-stale-rework-talk-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-rework-talk",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	try {
		rt.start();
		const tW = await rt.createTask("w1", "Worker task");
		const tE = await rt.createTask("e1", "Explorer investigation");
		// Drop pending entry for explorer so deliverDeliverable runs standaloneExplorerAutoClose
		(rt as unknown as { pending: Map<string, unknown> }).pending.delete(tE.taskId);

		rt.setBossState("running");
		bossPayloads.length = 0;

		const loaded = loadTeam(paths);
		const delivery = (
			rt as unknown as {
				delivery: { deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void };
			}
		).delivery;

		// 1) Worker delivers v1 while Boss runs, then Boss closes it -> stale v1 must be evicted!
		delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: tW.taskId,
			fields: { summary: "Old v1 body" },
			body: "## Summary\n\nOld v1 body",
			expectedVersion: 1,
		});
		const finW = await rt.finishTask("boss", tW.taskId, { outcome: "done" });
		expect(finW.ok, finW.message).toBe(true);
		expect(readTaskLedger(paths).has(tW.taskId)).toBe(false);

		// 2) Worker sends a talk referencing tW, and explorer auto-closes tE via deliver -> BOTH must survive!
		const talkRes = await rt.sendTalk("w1", "boss", "Quick clarification question", tW.taskId);
		expect(talkRes.ok, talkRes.message).toBe(true);
		delivery.deliverDeliverable(loaded.members.e1!, {
			kind: "deliver",
			generation: 1,
			taskId: tE.taskId,
			fields: { summary: "Explorer findings ready." },
			body: "## Summary\n\nExplorer findings ready.",
			expectedVersion: 1,
		});
		// Explorer row was auto-deleted from ledger
		expect(readTaskLedger(paths).has(tE.taskId)).toBe(false);

		rt.setBossState("idle", { skipTailWake: true });
		expect(rt.flushFollowUps("boss")).toBe(true);
		expect(bossPayloads).toHaveLength(1);
		expect(bossPayloads[0]).not.toContain("Old v1 body");
		expect(bossPayloads[0]).toContain("Quick clarification question");
		expect(bossPayloads[0]).toContain("Explorer findings ready.");
	} finally {
		await rt.stopAndWait();
	}
});

it("wait barrier & manager queues & handover replay: stale receipts are pruned everywhere while live siblings deliver cleanly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-stale-mgr-barrier-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const memberInserts: { member: string; text: string }[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-stale-mgr-barrier",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async (member: string, text: string) => {
		memberInserts.push({ member, text });
		return "";
	};
	rt.pool.runTask = () => new Promise(() => {});

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Subtask 1", "dev-lead");
		const t2 = await rt.createTask("w2", "Subtask 2", "dev-lead");

		// 1) Manager running: progress reports buffer into dev-lead's followUpBatcher; t1 settles before flush -> only t2 is inserted!
		(rt as unknown as { tracker: { begin(name: string): void; finish(name: string, s: string): void } }).tracker.begin("dev-lead");
		const loaded = loadTeam(paths);
		const delivery = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
					deliverReport: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
					armWaitBarrier: (owner: string, req: { mode: "all"; tasks: string[] }) => unknown;
					releaseWaitBarrier: (owner: string, reason: "timeout" | "interrupted", deliver: boolean) => { delivered: boolean };
				};
			}
		).delivery;

		delivery.deliverReport(loaded.members.w1!, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "progress",
			taskId: t1.taskId,
			text: "Subtask 1 midpoint progress",
		});
		delivery.deliverReport(loaded.members.w2!, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "progress",
			taskId: t2.taskId,
			text: "Subtask 2 midpoint progress",
		});
		// Close t1 before dev-lead finishes its turn (also deliver t2 so it becomes pending_review for handover test below)
		const fin1 = await rt.finishTask("dev-lead", t1.taskId, { outcome: "cancelled" });
		expect(fin1.ok, fin1.message).toBe(true);

		memberInserts.length = 0;
		expect(rt.flushFollowUps("dev-lead")).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const devInserts = memberInserts.filter((m) => m.member === "dev-lead");
		expect(devInserts).toHaveLength(1);
		expect(devInserts[0]!.text).toContain("Subtask 2 midpoint progress");
		expect(devInserts[0]!.text).not.toContain("Subtask 1 midpoint progress");

		// Transition t2 to pending_review so it is a live deliverable for the handover replay test below
		delivery.deliverDeliverable(loaded.members.w2!, {
			kind: "deliver",
			generation: 1,
			taskId: t2.taskId,
			fields: { summary: "Subtask 2 done" },
			body: "## Summary\n\nSubtask 2 done",
			expectedVersion: 1,
		});

		// 2) Handover replay skips stale guarded items (closed t1) and delivers only live guarded items (pending_review t2)
		pushHandover(paths, "dev", {
			kind: "receipt",
			from: "Aria",
			to: "old-lead",
			taskId: t1.taskId,
			text: "[deliver v1 from Aria] stale handover for t1",
			guard: { category: "deliver", taskId: t1.taskId, deliverableVersion: 1, reworkCount: 0, emittedAt: Date.now() },
		});
		pushHandover(paths, "dev", {
			kind: "receipt",
			from: "Bram",
			to: "old-lead",
			taskId: t2.taskId,
			text: "[deliver v1 from Bram] live handover for t2",
			guard: { category: "deliver", taskId: t2.taskId, deliverableVersion: 1, reworkCount: 0, emittedAt: Date.now() },
		});
		memberInserts.length = 0;
		const replayedCount = await (rt as unknown as { roster: { deliverHandover(dept: string): Promise<number> } }).roster.deliverHandover("dev");
		expect(replayedCount).toBe(1);
		expect(readHandover(paths, "dev")).toHaveLength(0);
		expect(memberInserts.some((m) => m.text.includes("live handover for t2"))).toBe(true);
		expect(memberInserts.some((m) => m.text.includes("stale handover for t1"))).toBe(false);

		// 3) Boss wait barrier: tA delivers into mode=all barrier, then tA closes on disk -> releaseWaitBarrier skips stale tA!
		const tA = await rt.createTask("w1", "Barrier task A");
		const tB = await rt.createTask("w2", "Barrier task B");
		delivery.armWaitBarrier("boss", { mode: "all", tasks: [tA.taskId, tB.taskId] });
		delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: tA.taskId,
			fields: { summary: "Barrier A done" },
			body: "## Summary\n\nBarrier A done",
			expectedVersion: 1,
		});
		// Close tA directly on disk before barrier releases
		const diskLedger = readTaskLedger(paths);
		diskLedger.delete(tA.taskId);
		writeTaskLedger(paths, diskLedger);

		bossPayloads.length = 0;
		const rel = delivery.releaseWaitBarrier("boss", "timeout", true);
		expect(rel.delivered).toBe(false);
		expect(bossPayloads).toHaveLength(0);
	} finally {
		await rt.stopAndWait();
	}
});

it("narrow bg_complete eviction strips only the acknowledged bg part from a merged block and keeps live siblings", () => {
	const live = new Map<string, NotificationTaskStateView>([
		[
			"t-live",
			{ state: "pending_review", reportedDone: true, stateRevision: 2, deliverableVersion: 1, reworkCount: 0 },
		],
	]);
	const deliverPart: QueuedFollowUp = {
		text: "[deliver v1 from Aria] (task t-live) live deliverable",
		taskId: "t-live",
		receiptVersion: 1,
		guard: { category: "deliver", taskId: "t-live", deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
	};
	const bgPart: QueuedFollowUp = {
		text: "[BG TASK COMPLETE] bg-1 · check · 1s (exit 0)",
		taskId: "bg-1",
		guard: { category: "bg_complete", taskId: "bg-1", emittedAt: 2 },
	};
	const merged: QueuedFollowUp = {
		text: `${deliverPart.text}\n\n---\n\n${bgPart.text}`,
		taskId: "t-live",
		receiptVersion: 1,
		receiptsDone: [{ taskId: "t-live", version: 1 }],
		mergedItems: [deliverPart, bgPart],
	};

	// Full validation against an empty task map drops BOTH the acknowledged bg part and the live deliver part (the bug baseline).
	expect(
		pruneQueuedNotification(merged, new Map(), stripCapacityFooter, { acknowledgedBgTasks: new Set(["bg-1"]) }).keep,
	).toBeUndefined();

	// Narrow bg-only eviction keeps the live deliver sibling and rebuilds text/receiptsDone.
	const pruned = pruneQueuedNotification(merged, new Map(), stripCapacityFooter, {
		acknowledgedBgTasks: new Set(["bg-1"]),
		onlyDropCategory: "bg_complete",
	});
	expect(pruned.dropped).toHaveLength(1);
	expect(pruned.dropped[0]?.taskId).toBe("bg-1");
	expect(pruned.keep?.text).toBe(deliverPart.text);
	expect(pruned.keep?.mergedItems).toHaveLength(1);
	expect(pruned.keep?.mergedItems?.[0]?.taskId).toBe("t-live");
	expect(pruned.keep?.receiptsDone).toEqual([{ taskId: "t-live", version: 1 }]);
	// Guard sanity: a same-category unrelated bg id stays live under the narrow eviction.
	expect(
		isNotificationStillValid(
			{ category: "bg_complete", taskId: "bg-2", emittedAt: 3 },
			live,
			{ acknowledgedBgTasks: new Set(["bg-1"]), onlyDropCategory: "bg_complete" },
		),
	).toBe(true);
});

it("evicting an acknowledged bg_complete in a merged batch does not settle the sibling deliver receipt marker", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-stale-bg-merged-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-stale-bg-merged",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	try {
		rt.start();
		const tA = await rt.createTask("w1", "Deliverable task A");
		rt.setBossState("running");
		const loaded = loadTeam(paths);
		const internals = rt as unknown as {
			followUpBatcher: {
				flush(owner: string): { text: string; items: QueuedFollowUp[] } | undefined;
				enqueue(owner: string, item: QueuedFollowUp, options?: { allowSteer?: boolean }): unknown;
				items(owner: string): readonly QueuedFollowUp[];
			};
			steerBatcher: {
				flush(owner: string): { text: string; items: QueuedFollowUp[] } | undefined;
			};
			delivery: {
				deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
				evictBgCompleteNotifications(bgTaskId: string): number;
			};
		};

		internals.delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: tA.taskId,
			fields: { summary: "Task A complete." },
			body: "## Summary\n\nTask A complete.",
			expectedVersion: 1,
		});
		expect(readTaskLedger(paths).get(tA.taskId)?.deliverableReceiptPending).toBe(true);
		expect(bossPayloads).toHaveLength(0);

		// Drain the plain buffered receipt (the marker stays pending) and stage the merged batch shape a barrier refill produces.
		const drained = internals.steerBatcher.flush("boss") ?? internals.followUpBatcher.flush("boss");
		expect(drained?.items).toHaveLength(1);
		const deliverPart = drained!.items[0]!;
		const bgPart: QueuedFollowUp = {
			text: "[BG TASK COMPLETE] bg-1 · check · 1s (exit 0)",
			taskId: "bg-1",
			guard: { category: "bg_complete", taskId: "bg-1", emittedAt: Date.now() },
		};
		internals.followUpBatcher.enqueue(
			"boss",
			{
				text: `${deliverPart.text}\n\n---\n\n${bgPart.text}`,
				...(deliverPart.taskId ? { taskId: deliverPart.taskId } : {}),
				...(deliverPart.receiptVersion !== undefined ? { receiptVersion: deliverPart.receiptVersion } : {}),
				receiptsDone: [{ taskId: tA.taskId, version: 1 }],
				mergedItems: [deliverPart, bgPart],
			},
			{ allowSteer: false },
		);

		expect(internals.delivery.evictBgCompleteNotifications("bg-1")).toBe(1);
		const kept = internals.followUpBatcher.items("boss");
		expect(kept).toHaveLength(1);
		expect(kept[0]?.text).toContain("Task A complete.");
		expect(kept[0]?.text).not.toContain("[BG TASK COMPLETE]");
		expect(kept[0]?.mergedItems).toHaveLength(1);
		expect(kept[0]?.mergedItems?.[0]?.taskId).toBe(tA.taskId);
		expect(kept[0]?.receiptsDone).toEqual([{ taskId: tA.taskId, version: 1 }]);
		expect(
			readTaskLedger(paths).get(tA.taskId)?.deliverableReceiptPending,
			"evicting the bg notice must not settle the sibling deliver receipt marker",
		).toBe(true);

		// The surviving deliver goes out at the real flush and settles its marker then.
		rt.setBossState("idle", { skipTailWake: true });
		expect(rt.flushFollowUps("boss")).toBe(true);
		expect(bossPayloads).toHaveLength(1);
		expect(bossPayloads[0]).toContain("Task A complete.");
		expect(bossPayloads[0]).not.toContain("[BG TASK COMPLETE]");
		expect(
			readTaskLedger(paths).get(tA.taskId)?.deliverableReceiptPending,
			"the real delivery clears the marker",
		).toBeUndefined();
	} finally {
		await rt.stopAndWait();
	}
});

it("capacity & tail-alert coalescing: merges multi-task awaiting_acceptance into one alert and enforces 5-minute owner cooldown", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-coalesce-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "w3", codename: "Cora", role: "worker", department: "" },
		{ name: "w4", codename: "Dion", role: "worker", department: "" },
	]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "dw1", codename: "Eli", role: "worker", department: "dev" },
		{ name: "dw2", codename: "Fay", role: "worker", department: "dev" },
	]);

	const tracker = new TailAlertTracker();
	const t0 = 10_000_000;
	expect(TAIL_ALERT_OWNER_COOLDOWN_MS).toBe(5 * 60_000);

	// 1) Two reworked tasks awaiting boss acceptance coalesce into ONE concise `[Tail-alert]` line
	const twoAwaiting: CapacityTaskView[] = [
		{
			taskId: "t-a",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			reworkCount: 1,
			deliverableVersion: 2,
			createdAt: t0 - 120_000,
		},
		{
			taskId: "t-b",
			target: "w2",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			reworkCount: 2,
			deliverableVersion: 3,
			createdAt: t0 - 180_000,
		},
	];
	const planned = planCapacityFooter({ owner: "boss", team, tasks: twoAwaiting, now: t0, alertTracker: tracker });
	expect(planned.footer).toContain("[Tail-alert] 2 tasks await your acceptance (t-a, t-b)");
	expect((planned.footer.match(/\[Tail-alert\]/g) ?? []).length).toBe(1);

	// Refusal releases both edge leases and owner lease, so immediate retry keeps the merged alert
	planned.release();
	const retried = planCapacityFooter({ owner: "boss", team, tasks: twoAwaiting, now: t0 + 1_000, alertTracker: tracker });
	expect(retried.footer).toContain("[Tail-alert] 2 tasks await your acceptance (t-a, t-b)");
	retried.commit();

	// 2) Inside the 5-minute owner cooldown, even a brand-new Trigger A (t-c) or Trigger B straggler is suppressed for `boss`
	// while `[Capacity]` still renders fresh live counts, and `dev-lead` (separate owner) is completely unaffected!
	const newPendingC: CapacityTaskView = {
		taskId: "t-c",
		target: "w3",
		assigner: "boss",
		state: "pending_review",
		reportedDone: true,
		reworkCount: 1,
		deliverableVersion: 2,
		createdAt: t0 - 60_000,
	};
	const duringCd = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [newPendingC],
		now: t0 + TAIL_ALERT_OWNER_COOLDOWN_MS - 1_000,
		alertTracker: tracker,
	});
	expect(duringCd).toContain("[Capacity]");
	expect(duringCd).toContain("ACCEPT (1)");
	expect(duringCd).toContain("  t-c  w3");
	expect(duringCd).not.toContain("[Tail-alert]");

	// Scheduler defers boss's next due wake to the end of the 5-minute owner cooldown
	const stragglerForBoss: CapacityTaskView = {
		taskId: "t-strag",
		target: "w4",
		assigner: "boss",
		state: "active",
		createdAt: t0 - TAIL_LONG_TASK_MS - 60_000,
		startedAt: t0 - TAIL_LONG_TASK_MS - 60_000,
	};
	expect(
		nextTailAlertDueAt({
			owner: "boss",
			team,
			tasks: [stragglerForBoss],
			now: t0 + 60_000,
			alertTracker: tracker,
		}),
	).toBe(t0 + 1_000 + TAIL_ALERT_OWNER_COOLDOWN_MS);

	// Independent owner (`dev-lead`) is NOT blocked by `boss`'s 5-minute owner cooldown
	const devLeadAlert = buildCapacityFooter({
		owner: "dev-lead",
		team,
		tasks: [
			{
				taskId: "t-dev-1",
				target: "dw1",
				assigner: "dev-lead",
				assignerDepartment: "dev",
				state: "pending_review",
				reportedDone: true,
				reworkCount: 1,
				deliverableVersion: 2,
				createdAt: t0 - 60_000,
			},
		],
		now: t0 + 10_000,
		alertTracker: tracker,
	});
	expect(devLeadAlert).toContain("[Tail-alert] t-dev-1 awaits your acceptance");

	// 3) Once the 5-minute owner cooldown expires, `t-c` fires cleanly (while already-seen `t-a` & `t-b` stay permanently deduplicated)
	const afterCd = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [...twoAwaiting, newPendingC],
		now: t0 + 1_000 + TAIL_ALERT_OWNER_COOLDOWN_MS,
		alertTracker: tracker,
	});
	const alertLine = afterCd.split("\n").find((line) => line.startsWith("[Tail-alert]")) ?? "";
	expect(alertLine).toContain("[Tail-alert] t-c awaits your acceptance");
	expect(alertLine).not.toContain("t-a");
	expect(alertLine).not.toContain("t-b");
});

it("leaf followUps: buffers [BG TASK COMPLETE] on host while running, evicts on bg_task status & deliver, and conserves ops counters without manager footers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-leaf-bg-evict-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "exp1", codename: "Orion", role: "explorer", department: "" },
		{ name: "w1", codename: "Vega", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-leaf-bg-evict",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	const inserted: Array<{ member: string; text: string; mode?: string }> = [];
	rt.pool.insert = async (member, text, _images, mode) => {
		inserted.push({ member, text, mode });
		return "";
	};
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });

	try {
		const internals = rt as unknown as {
			tracker: { observe(member: string, event: RackEvent): void };
			followUpBatcher: { has(owner: string): boolean; items(owner: string): QueuedFollowUp[] };
			delivery: {
				deliverReceipt(route: string, text: string, meta?: Record<string, unknown>): string;
				deliverDeliverable(
					sender: ReturnType<typeof loadTeam>["members"][string],
					event: Record<string, unknown>,
				): { ok: boolean; text: string };
				flushFollowUps(owner: string): boolean;
			};
			noteAcknowledgedBgTask(id: string): void;
		};

		// 1) Explorer `exp1` is actively running a task turn when bg-24 and bg-25 complete.
		// Both must buffer in host `followUpBatcher` (never pushed straight into child rack `pool.insert`).
		const now = Date.now();
		writeTaskLedger(
			paths,
			new Map([
				[
					"t-exp-1",
					{
						taskId: "t-exp-1",
						target: "exp1",
						assigner: "boss",
						assignerLabel: "boss",
						state: "active",
						title: "Explore repo",
						text: "Inspect modules",
						reportPath: join(dir, "exp-report.md"),
						createdAt: now - 10_000,
						startedAt: now - 9_000,
						reportedDone: false,
						readOnly: true,
					},
				],
			]),
		);
		internals.tracker.observe("exp1", { kind: "agent_start" });

		internals.delivery.deliverReceipt("exp1", "[BG TASK COMPLETE] bg-24 · scan-a · 2s (exit 0)", {
			taskId: "bg-24",
			from: "ordon",
			urgent: false,
			guard: { category: "bg_complete", taskId: "bg-24", emittedAt: now },
		});
		internals.delivery.deliverReceipt("exp1", "[BG TASK COMPLETE] bg-25 · scan-b · 3s (exit 0)", {
			taskId: "bg-25",
			from: "ordon",
			urgent: false,
			guard: { category: "bg_complete", taskId: "bg-25", emittedAt: now },
		});

		expect(inserted, "running leaf member must buffer non-urgent bg completions on host").toHaveLength(0);
		expect(internals.followUpBatcher.items("exp1")).toHaveLength(2);

		// Calling `bg_task({ action: "status" })` on bg-24 evicts bg-24 from host followUpBatcher immediately.
		internals.noteAcknowledgedBgTask("bg-24");
		expect(internals.followUpBatcher.items("exp1")).toHaveLength(1);
		expect(internals.followUpBatcher.items("exp1")[0]?.taskId).toBe("bg-25");

		// Calling `deliver` evicts the remaining uninspected bg-25 notice so zero post-deliver zombie wakeups occur.
		const expMember = loadTeam(paths).members.exp1!;
		const delRes = internals.delivery.deliverDeliverable(expMember, {
			kind: "deliver",
			taskId: "t-exp-1",
			fields: { summary: "Exploration complete" },
			body: "All findings captured.",
		});
		expect(delRes.ok, delRes.text).toBe(true);
		expect(internals.followUpBatcher.has("exp1"), "deliver must evict queued leaf bg_complete notices").toBe(false);
		expect(inserted.filter((m) => m.member === "exp1"), "exp1 must receive zero post-deliver bg wakeups").toHaveLength(0);

		const afterExp = readOpsCounters(paths);
		expect(afterExp.notificationsSuppressed).toBeGreaterThanOrEqual(2);
		expect(afterExp.notificationsDelivered + afterExp.notificationsSuppressed).toBeLessThanOrEqual(
			afterExp.notificationsEmitted,
		);

		// 2) Persistent worker `w1` is idle when bg-30 completes: delivers immediately via `insertFollowUps`,
		// attaches NO manager `[Capacity]` footer, and increments `notificationsDelivered` to conserve counters.
		const beforeWorker = readOpsCounters(paths);
		internals.delivery.deliverReceipt("w1", "[BG TASK COMPLETE] bg-30 · unit-check · 4s (exit 0)", {
			taskId: "bg-30",
			from: "ordon",
			urgent: false,
			guard: { category: "bg_complete", taskId: "bg-30", emittedAt: Date.now() },
		});
		// Wait a microtask for `pool.insert(...).then(...)` to settle and record `notificationsDelivered`.
		await new Promise((r) => setTimeout(r, 20));
		const w1Notices = inserted.filter((m) => m.member === "w1");
		expect(w1Notices).toHaveLength(1);
		expect(w1Notices[0]?.text).toContain("[BG TASK COMPLETE] bg-30");
		expect(w1Notices[0]?.text, "leaf notifications must not carry manager [Capacity] footers").not.toContain("[Capacity]");

		const afterWorker = readOpsCounters(paths);
		expect(afterWorker.notificationsEmitted).toBe(beforeWorker.notificationsEmitted + 1);
		expect(afterWorker.notificationsDelivered).toBe(beforeWorker.notificationsDelivered + 1);
		expect(afterWorker.notificationsDelivered + afterWorker.notificationsSuppressed).toBeLessThanOrEqual(
			afterWorker.notificationsEmitted,
		);
	} finally {
		await rt.stop({ persist: false });
	}
});

it("leaf post-deliver late bg_task completion suppresses zombie wakeup and unblocks deferred temporary auto-release", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-leaf-late-bg-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "temp-exp", codename: "Pebble", role: "explorer", department: "", temporary: true },
	]);
	team.members["temp-exp"]!.autoReleasePending = true;
	saveTeam(paths, team);

	const bossNotices: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-leaf-late-bg",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossNotices.push(text);
			return true;
		},
	});
	const inserted: Array<{ member: string; text: string }> = [];
	rt.pool.insert = async (member, text) => {
		inserted.push({ member, text });
		return "";
	};
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });

	try {
		const internals = rt as unknown as {
			handleBgTaskComplete(event: {
				task: { id: string; owner: string; status: string; ownerDepartment?: string; ownerGeneration?: number };
				receiptText: string;
			}): void;
		};
		internals.handleBgTaskComplete({
			task: { id: "bg-99", owner: "temp-exp", status: "passed", ownerGeneration: 1 },
			receiptText: "[BG TASK COMPLETE] bg-99 · late-scan · 5s (exit 0)",
		});
		await new Promise((r) => setTimeout(r, 80));

		expect(inserted.filter((m) => m.member === "temp-exp"), "member pending auto-release must not be woken by late bg_task").toHaveLength(0);
		expect(bossNotices.some((msg) => msg.includes("[BG TASK COMPLETE]"))).toBe(false);
		expect(bossNotices.some((msg) => msg.includes("[temp released]")), "auto-release notice should reach boss").toBe(true);
		const counters = readOpsCounters(paths);
		expect(counters.notificationsDelivered + counters.notificationsSuppressed).toBe(counters.notificationsEmitted);
		expect(loadTeam(paths).members["temp-exp"], "late bg_task completion must unblock deferred temporary auto-release").toBeUndefined();
	} finally {
		await rt.stop({ persist: false });
	}
});
