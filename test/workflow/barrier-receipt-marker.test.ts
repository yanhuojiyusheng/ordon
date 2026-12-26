import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { spawnProbe } from "../helpers/child-probe.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bossBufferOwnerFile, stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, loadTeam, saveTeam, hireMembers } from "../../src/team/team.ts";
import { FOLLOWUP_STEER_THRESHOLD } from "../../src/workflow/followup-batch.ts";
import { handoverFile, loadHandover } from "../../src/workflow/handover.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { deliverableFileHash } from "../../src/workflow/deliverable.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { WaitBarrierManager } from "../../src/workflow/wait-barrier.ts";

/** The barrier manager / status tracker / delivery controller are private on the runtime; the test only drives them, never relaxing production visibility. */
const barriers = (runtime: StewardRuntime): WaitBarrierManager =>
	(runtime as unknown as { waitBarriers: WaitBarrierManager }).waitBarriers;

/** Put the manager into `running` so its receipts land in the in-memory follow-up batch instead of an immediate insert. */
const markRunning = (runtime: StewardRuntime, name: string): void => {
	(runtime as unknown as { tracker: { begin(name: string): unknown } }).tracker.begin(name);
};

const handoverWaitBarrier = (runtime: StewardRuntime, owner: string, department: string): void => {
	(runtime as unknown as { delivery: { handoverWaitBarrier(o: string, d?: string): void } }).delivery.handoverWaitBarrier(owner, department);
};

const followUpCount = (runtime: StewardRuntime, owner: string): number =>
	(runtime as unknown as { followUpBatcher: { count(name: string): number } }).followUpBatcher.count(owner);

const steerCount = (runtime: StewardRuntime, owner: string): number =>
	(runtime as unknown as { steerBatcher: { count(name: string): number } }).steerBatcher.count(owner);

const seedTask = (
	paths: ReturnType<typeof stewardPaths>,
	row: Partial<UnifiedTaskRecord> & { taskId: string; target: string; assigner: string },
): UnifiedTaskRecord => {
	const record: UnifiedTaskRecord = {
		assignerLabel: "Ada",
		assignerDepartment: "docs",
		text: "seed goal",
		state: "active",
		createdAt: Date.now(),
		generation: 1,
		reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		...row,
	} as UnifiedTaskRecord;
	const ledger = readTaskLedger(paths);
	ledger.set(record.taskId, record);
	writeTaskLedger(paths, ledger);
	return record;
};

type Harness = {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	make: (sessionId: string, options?: { idleCoalesceMs?: number }) => StewardRuntime;
	inserts: { name: string; text: string }[];
	bossMsgs: string[];
	dispose: () => void;
};

const harness = (tag: string): Harness => {
	const dir = mkdtempSync(join(tmpdir(), `steward-barrier-marker-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
		{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		{ name: "w2", codename: "Blake", role: "worker", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const inserts: { name: string; text: string }[] = [];
	const bossMsgs: string[] = [];
	const make = (sessionId: string, options?: { idleCoalesceMs?: number }): StewardRuntime => {
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId,
			deliverToBoss: (text: string) => {
				bossMsgs.push(text);
			},
			idleCoalesceMs: options?.idleCoalesceMs ?? 0,
		});
		rt.tracker.hydrate();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async (name: string, text: string) => {
			inserts.push({ name, text });
			return "";
		};
		rt.start();
		return rt;
	};
	return { dir, paths, make, inserts, bossMsgs, dispose: () => rmSync(dir, { recursive: true, force: true }) };
};

const seedPendingReceipt = (
	paths: ReturnType<typeof stewardPaths>,
	taskId: string,
	deliverablePath: string,
	extra: Partial<UnifiedTaskRecord> = {},
): string =>
	seedTask(paths, {
		taskId,
		target: "w1",
		assigner: "boss",
		deliverablePath,
		deliverableVersion: 1,
		deliverableReceiptPending: true,
		...extra,
	}).taskId;

const deliverPayload = (taskId: string, body: string, expectedVersion = 1) =>
	({ kind: "deliver" as const, generation: 1, taskId, fields: { summary: body }, body, expectedVersion });

const pendingMarker = (paths: ReturnType<typeof stewardPaths>, taskId: string) =>
	readTaskLedger(paths).get(taskId)?.deliverableReceiptPending;

/** Mark a committed-but-unrouted receipt exactly like the deliver path does at commit time (mid-run state, so no startup sweep is involved). */
const markPending = (runtime: StewardRuntime, taskId: string, version: number, deliverablePath?: string): void => {
	(
		runtime as unknown as {
			tasks: {
				mutateAssignedTasks(fn: (tasks: Map<string, UnifiedTaskRecord>, markDirty: () => void) => void): unknown;
			};
		}
	).tasks.mutateAssignedTasks((tasks, markDirty) => {
		const rec = tasks.get(taskId);
		if (!rec) return;
		rec.deliverableVersion = version;
		rec.deliverableReceiptPending = true;
		if (deliverablePath) {
			rec.deliverablePath = deliverablePath;
			rec.deliverableFileHash = deliverableFileHash(deliverablePath);
		}
		markDirty();
	});
};

type DeliveryInternals = {
	deliverBarrierRelease(
		entry: { owner: string; text: string | undefined; collected: readonly { from: string; taskId?: string; text: string; receiptVersion?: number }[] },
		taskId: string,
	): void;
};

const deliveryOf = (runtime: StewardRuntime): DeliveryInternals =>
	(runtime as unknown as { delivery: DeliveryInternals }).delivery;

const steerBatchOf = (runtime: StewardRuntime) =>
	(runtime as unknown as { steerBatcher: { enqueue(owner: string, item: Record<string, unknown>): unknown } }).steerBatcher;

const queueHandoverFor = (
	runtime: StewardRuntime,
	department: string,
	item: { kind: "receipt" | "report"; from: string; to: string; taskId?: string; receiptVersion?: number; text: string },
): boolean =>
	(
		runtime as unknown as {
			roster: { queueHandover(dept: string, item: Record<string, unknown>, options?: { silent?: boolean }): boolean };
		}
	).roster.queueHandover(department, item);

// ---------------------------------------------------------------- Manager barrier: buffered receipts must keep their marker
it("barrier receipt: a buffered manager receipt keeps its marker and a restart replays the acceptance notice exactly once", async () => {
	// Red/green: the buffered branch used to clear `deliverableReceiptPending` although the barrier only lived in memory. `stop()` drops that barrier,
	// so the restarted runtime answered an identical retry with "already committed" and never told the manager its task was settled.
	const f = harness("restart");
	try {
		const a = seedTask(f.paths, { taskId: "t-bar-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-bar-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-barrier-1");
		barriers(rt).arm("m1", [a, b]);
		const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bar-1" });
		expect(first.ok, `the deliver must commit: ${first.text}`).toBe(true);
		expect(barriers(rt).get("m1")?.collected.length, "the receipt must be buffered, not inserted").toBe(1);
		expect(f.inserts.length, `nothing may reach the manager before the barrier flushes: ${JSON.stringify(f.inserts)}`).toBe(0);
		expect(pendingMarker(f.paths, a), "a merely buffered receipt must keep its durable marker").toBe(true);
		rt.stop();
		// Restart: the barrier is gone, only the ledger marker can still recover the notice.
		const rt2 = f.make("sess-barrier-2");
		try {
			const replay = await rt2.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bar-2" });
			expect(replay.ok, replay.text).toBe(true);
			expect(replay.details?.replayed, "the committed version is replayed, not rewritten").toBe(true);
			expect(f.inserts.length, `the interrupted notice must be recovered once: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(f.inserts[0]!.name, "the recovered notice goes to the manager").toBe("m1");
			expect(f.inserts[0]!.text, "the recovered notice must carry the submitted body").toContain("A is done");
			expect(pendingMarker(f.paths, a), "routing the recovered notice settles the marker").toBeUndefined();
			const again = await rt2.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bar-3" });
			expect(again.ok, again.text).toBe(true);
			expect(f.inserts.length, `a third replay must not notify again: ${JSON.stringify(f.inserts)}`).toBe(1);
		} finally {
			rt2.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- Boss barrier: same rule on the boss route
it("barrier receipt: a buffered boss receipt keeps its marker and a restart replays it once", async () => {
	const f = harness("boss");
	try {
		const a = seedTask(f.paths, { taskId: "t-bbar-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-bbar-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-bboss-1");
		barriers(rt).arm("boss", [a, b]);
		const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bbar-1" });
		expect(first.ok, `the deliver must commit: ${first.text}`).toBe(true);
		expect(barriers(rt).get("boss")?.collected.length, "the receipt must be buffered").toBe(1);
		expect(f.bossMsgs.length, `the boss must not hear about it yet: ${JSON.stringify(f.bossMsgs)}`).toBe(0);
		expect(pendingMarker(f.paths, a), "a merely buffered receipt must keep its durable marker").toBe(true);
		rt.stop();
		const rt2 = f.make("sess-bboss-2");
		try {
			const replay = await rt2.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bbar-2" });
			expect(replay.ok, replay.text).toBe(true);
			expect(f.bossMsgs.length, `the interrupted notice must be recovered once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]).toContain("receipt recovered after an interrupted session");
			expect(pendingMarker(f.paths, a), "the recovered notice settles the marker").toBeUndefined();
			const again = await rt2.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bbar-3" });
			expect(again.ok, again.text).toBe(true);
			expect(f.bossMsgs.length, "no duplicate notification").toBe(1);
		} finally {
			rt2.stop();
		}
		expect(b === "t-bbar-b").toBe(true);
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- A flush is the real routing point: settle every carried marker once
it("barrier receipt: the flush settles the markers of every receipt it carried, and a later replay must not duplicate it", async () => {
	// Red/green: the flush used to settle only `text`/`taskId` without the collected versions, so a member whose receipt rode the batch could be re-notified.
	const f = harness("flush");
	try {
		const a = seedTask(f.paths, { taskId: "t-fl-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-fl-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-flush-1");
		try {
			barriers(rt).arm("m1", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-fl-1" });
			expect(first.ok, first.text).toBe(true);
			expect(pendingMarker(f.paths, a), "buffered keeps the marker").toBe(true);
			expect(f.inserts.length).toBe(0);
			const second = await rt.handleMemberRpc("w2", { ...deliverPayload(b, "B is done"), requestId: "r-fl-2" });
			expect(second.ok, second.text).toBe(true);
			expect(f.inserts.length, `the flush must route the batch once: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(f.inserts[0]!.text, "the batch must carry both bodies").toContain("A is done");
			expect(f.inserts[0]!.text).toContain("B is done");
			expect(pendingMarker(f.paths, a), "the flush settles the carried markers").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the flush settles the carried markers").toBeUndefined();
			const again = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-fl-3" });
			expect(again.ok, again.text).toBe(true);
			expect(f.inserts.length, `a replay after the flush must not notify again: ${JSON.stringify(f.inserts)}`).toBe(1);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- Member flushes keep the batch header when stale receipts drop
it("member barrier flush: dropping a stale receipt from a manager's report flush keeps the batch header and counts", async () => {
	// Red/green: `deliverReportForHost` rebuilt a member-side flush that had dropped stale receipts as bare surviving bodies,
	// losing the `formatBarrierBatch` header (wait outcome and receipt counts) unlike the boss/release paths.
	const f = harness("member-flush-report");
	try {
		const a = seedTask(f.paths, { taskId: "t-mfr-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-mfr-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-mfr-1");
		try {
			barriers(rt).arm("m1", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A stale body"), requestId: "r-mfr-1" });
			expect(first.ok, first.text).toBe(true);
			expect(barriers(rt).get("m1")?.collected.length, "the first receipt is buffered").toBe(1);
			// The buffered receipt becomes stale before the flush: task A left pending_review.
			const ledger = readTaskLedger(f.paths);
			const recA = ledger.get(a);
			expect(recA, "precondition: task A exists in the ledger").toBeDefined();
			recA!.state = "active";
			writeTaskLedger(f.paths, ledger);
			(rt as unknown as { tasks: { reloadAssignedTasks(force?: boolean): void } }).tasks.reloadAssignedTasks(true);
			const second = await rt.handleMemberRpc("w2", { ...deliverPayload(b, "B live body"), requestId: "r-mfr-2" });
			expect(second.ok, second.text).toBe(true);
			expect(f.inserts.length, `the flush routes one batch: ${JSON.stringify(f.inserts)}`).toBe(1);
			const sent = f.inserts[0]!.text;
			expect(sent, "the batch header survives the stale drop").toContain("[steward batch receipt] all 2 awaited tasks completed");
			expect(sent, "the merged count survives the stale drop").toContain("merged 2 receipts");
			expect(sent, "the surviving body is delivered").toContain("B live body");
			expect(sent, "the stale body is filtered out").not.toContain("A stale body");
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("member barrier flush: dropping a stale receipt from routeReceipt keeps the early-wake header and still-in-flight list", async () => {
	// Red/green: `routeReceipt`'s member flush branch rebuilt the payload from surviving bodies only whenever a stale receipt was filtered.
	const f = harness("member-flush-route");
	try {
		const a = seedTask(f.paths, { taskId: "t-mfrr-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-mfrr-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-mfrr-1");
		try {
			barriers(rt).arm("m1", [a, b]);
			barriers(rt).get("m1")!.collected.push({
				taskId: "t-mfrr-stale",
				from: "w2",
				department: "docs",
				text: "STALE body",
				urgent: false,
				receiptVersion: 1,
				guard: { category: "deliver", taskId: "t-mfrr-stale", deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			});
			rt.deliverReceipt("m1", "FRESH body", {
				taskId: a,
				from: "steward",
				department: "docs",
				urgent: true,
				settlesTask: true,
				eventType: "delivery",
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.inserts.length, `the flush routes one batch: ${JSON.stringify(f.inserts)}`).toBe(1);
			const sent = f.inserts[0]!.text;
			expect(sent, "the early-wake header survives the stale drop").toContain("[steward batch receipt · early wake]");
			expect(sent, "the still-in-flight list survives the stale drop").toContain(`still in flight: ${b}`);
			expect(sent, "the surviving body is delivered").toContain("FRESH body");
			expect(sent, "the stale body is filtered out").not.toContain("STALE body");
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("member barrier flush: deliverSuperiorFollowUp keeps the wait-wake header after dropping a stale receipt", async () => {
	// Red/green: `deliverSuperiorFollowUp`'s member flush branch dropped the `formatBarrierBatch` header on a stale receipt drop too.
	const f = harness("member-flush-followup");
	try {
		const rt = f.make("sess-mfrf-1");
		try {
			barriers(rt).arm("m1", [], { mode: "any", events: ["talk"] });
			barriers(rt).get("m1")!.collected.push({
				taskId: "t-mfrf-stale",
				from: "w1",
				department: "docs",
				text: "STALE body",
				urgent: false,
				receiptVersion: 1,
				guard: { category: "deliver", taskId: "t-mfrf-stale", deliverableVersion: 1, reworkCount: 0, emittedAt: 1 },
			});
			(
				rt as unknown as { delivery: { deliverSuperiorFollowUp(owner: string, item: Record<string, unknown>): void } }
			).delivery.deliverSuperiorFollowUp("m1", {
				text: "TALK body",
				kind: "receipt",
				from: "Alex",
				department: "docs",
				guard: { category: "talk", emittedAt: 1 },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.inserts.length, `the flush routes one batch: ${JSON.stringify(f.inserts)}`).toBe(1);
			const sent = f.inserts[0]!.text;
			expect(sent, "the wait-wake header survives the stale drop").toContain("[steward wait wake]");
			expect(sent, "the surviving body is delivered").toContain("TALK body");
			expect(sent, "the stale body is filtered out").not.toContain("STALE body");
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- A replay while the barrier still holds the receipt must not add a copy
it("barrier receipt: an identical replay while the barrier still holds the receipt neither duplicates nor clears the marker", async () => {
	// Red/green: the replay path delivered straight to the manager although the barrier already held that receipt, so the manager got two copies.
	const f = harness("dedupe");
	try {
		const a = seedTask(f.paths, { taskId: "t-dd-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-dd-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-dedupe-1");
		try {
			barriers(rt).arm("m1", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-dd-1" });
			expect(first.ok, first.text).toBe(true);
			const replay = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-dd-2" });
			expect(replay.ok, replay.text).toBe(true);
			expect(replay.details?.replayed).toBe(true);
			expect(barriers(rt).get("m1")?.collected.length, "the barrier must not collect a second copy").toBe(1);
			expect(f.inserts.length, `the replay must not reach the manager early: ${JSON.stringify(f.inserts)}`).toBe(0);
			expect(pendingMarker(f.paths, a), "the marker stays until the real routing point").toBe(true);
			const second = await rt.handleMemberRpc("w2", { ...deliverPayload(b, "B is done"), requestId: "r-dd-3" });
			expect(second.ok, second.text).toBe(true);
			expect(f.inserts.length, "the flush routes the batch once").toBe(1);
			expect(f.inserts[0]!.text.match(/A is done/g)?.length, "A must appear exactly once in the batch").toBe(1);
			expect(pendingMarker(f.paths, a), "the flush settles it").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- Shutdown must persist member receipts instead of dropping them
it("barrier receipt: shutdown persists buffered member receipts into the department handover book and only then settles the marker", async () => {
	// Red/green: `stop()` cleared the in-memory barrier, destroying an acceptance notice whose marker had been cleared at buffer time: nothing could recover it.
	const f = harness("shutdown");
	try {
		const a = seedTask(f.paths, { taskId: "t-sd-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-sd-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-sd-1");
		try {
			barriers(rt).arm("m1", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-sd-1" });
			expect(first.ok, first.text).toBe(true);
			expect(pendingMarker(f.paths, a), "buffered keeps the marker").toBe(true);
		} finally {
			rt.stop();
		}
		const book = loadHandover(f.paths);
		const items = book?.departments.docs?.items ?? [];
		expect(items.length, `the pending notice must survive shutdown in the durable book: ${JSON.stringify(items)}`).toBe(1);
		expect(items[0]!.text, "the preserved item carries the receipt body").toContain("A is done");
		expect(items[0]!.taskId, "the preserved item carries the task id").toBe(a);
		// Only once the notice really landed in the durable handover book may the marker be settled; a lost write would leave it set for the next replay.
		expect(pendingMarker(f.paths, a), "persisting into the handover book is a real handoff, so the marker settles").toBeUndefined();
		expect(f.inserts.length, "nothing was inserted").toBe(0);
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- boss replay: a receipt the boss barrier still holds must not be sent twice
it("barrier receipt: an identical replay while the boss barrier holds the receipt neither duplicates nor clears the marker", async () => {
	// Red/green: the boss branch of the replay path lacked the manager-side barrier guard, so the first collect (which deletes `remaining`) made the replay
	// look like an out-of-batch receipt: it went straight out, cleared the marker, and the flush sent the merged copy afterwards.
	const f = harness("boss-held");
	try {
		const a = seedTask(f.paths, { taskId: "t-bh-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-bh-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-bh-1");
		try {
			barriers(rt).arm("boss", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bh-1" });
			expect(first.ok, first.text).toBe(true);
			expect(barriers(rt).get("boss")?.collected.length, "the first collect buffers the receipt").toBe(1);
			expect(f.bossMsgs.length, "nothing may reach the boss before the flush").toBe(0);
			const replay = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bh-2" });
			expect(replay.ok, replay.text).toBe(true);
			expect(replay.details?.replayed, "the retry is a replay").toBe(true);
			expect(f.bossMsgs.length, `the replay must not bypass the barrier: ${JSON.stringify(f.bossMsgs)}`).toBe(0);
			expect(barriers(rt).get("boss")?.collected.length, "no second copy may be collected").toBe(1);
			expect(pendingMarker(f.paths, a), "the marker waits for the real flush").toBe(true);
			const second = await rt.handleMemberRpc("w2", { ...deliverPayload(b, "B is done"), requestId: "r-bh-3" });
			expect(second.ok, second.text).toBe(true);
			expect(f.bossMsgs.length, `exactly one merged delivery: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.match(/A is done/g)?.length, "A appears exactly once").toBe(1);
			expect(pendingMarker(f.paths, a), "the flush settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- release: a running manager's in-memory batch is not a delivery
it("barrier receipt: a release into a running manager's in-memory batch keeps the marker until the batch really inserts", async () => {
	// Red/green: `deliverBarrierRelease` treated `deliverMemberDirect`'s "delivered" verdict as durable, but a running manager only parks the receipt in
	// `followUpBatcher`; a hard crash then lost the acceptance notice with its marker already cleared.
	const f = harness("release-running");
	try {
		const a = seedTask(f.paths, { taskId: "t-rr-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-rr-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-rr-1");
		try {
			markRunning(rt, "m1");
			// Two watched tasks keep the barrier armed after the first receipt; with a single task the collection would auto-flush.
			barriers(rt).arm("m1", [a, b]);
			// Real path: the durable marker is set at commit time (`runtime-delivery.ts:1348`); the awaiting superior's barrier then collects the receipt.
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-rr-1" });
			expect(first.ok, first.text).toBe(true);
			expect(barriers(rt).get("m1")?.collected.length, "the barrier collects the receipt").toBe(1);
			expect(pendingMarker(f.paths, a), "buffered keeps the marker").toBe(true);
			expect(followUpCount(rt, "m1"), "the barrier, not the batcher, holds the receipt").toBe(0);
			const released = rt.releaseWaitBarrier("m1", "timeout", true);
			expect(released.hadBarrier && released.delivered, `the barrier must release and hand over: ${JSON.stringify(released)}`).toBe(true);
			expect(f.inserts.length, "a running manager parks it in memory").toBe(0);
			expect(pendingMarker(f.paths, a), "an in-memory batch is not a delivery, so the marker must survive a crash").toBe(true);
			expect(followUpCount(rt, "m1"), "the released text must be parked for the manager").toBe(1);
			rt.flushFollowUps("m1");
			expect(f.inserts.length, `the real insert delivers once: ${JSON.stringify(f.inserts)}`).toBe(1);
			// `insertFollowUps` settles the carried markers in the insert's success continuation, so let that microtask run before reading the ledger.
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(pendingMarker(f.paths, a), "the insert is the settling point").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- shutdown: persisted handover settles by version, and a retry must not duplicate
it("barrier receipt: an orderly stop persists the manager's batched receipt with its version, settles the marker, and the retry stays silent", async () => {
	// Red/green: `preserveFollowUps` wrote the handover item without `receiptVersion` and never settled, so after restart the book delivered one copy
	// and the identical deliver retry recovered a second one.
	const f = harness("stop-versioned");
	try {
		const a = seedTask(f.paths, { taskId: "t-sv-a", target: "w1", assigner: "m1" }).taskId;
		// Idle manager + a coalescing window: the acceptance receipt parks in the in-memory steer batch, exactly like a running manager's follow-up batch.
		const rt = f.make("sess-sv-1", { idleCoalesceMs: 30 });
		const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-sv-1" });
		expect(first.ok, first.text).toBe(true);
		expect(steerCount(rt, "m1"), "the idle manager holds it in memory").toBe(1);
		expect(followUpCount(rt, "m1")).toBe(0);
		expect(pendingMarker(f.paths, a), "in memory still owes the notice").toBe(true);
		rt.stop();
		const items = loadHandover(f.paths)?.departments.docs?.items ?? [];
		expect(items.length, `the notice must survive the stop: ${JSON.stringify(items)}`).toBe(1);
		expect(items[0]!.taskId, "the persisted item keeps the task id").toBe(a);
		expect(items[0]!.receiptVersion, "the persisted item keeps the receipt version").toBe(1);
		expect(pendingMarker(f.paths, a), "a durable handover write settles the marker").toBeUndefined();
		// Restart: the book owns the notice now, so the identical retry must not recover a second copy.
		const rt2 = f.make("sess-sv-2");
		try {
			const replay = await rt2.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-sv-2" });
			expect(replay.ok, replay.text).toBe(true);
			expect(replay.details?.replayed, "recognised as a replay").toBe(true);
			// The book's own copy is delivered once when the manager comes back; the settled marker must never add a "recovered" second copy on top.
			expect(f.inserts.length, `exactly the book's copy may arrive: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(
				f.inserts.some((insert) => insert.text.includes("receipt recovered after an interrupted session")),
				`the marker is settled, so no recovery copy: ${JSON.stringify(f.inserts)}`,
			).toBe(false);
			// The restart delivery consumes the book entry, so the book is empty again — that consumption is still exactly one notice.
			expect((loadHandover(f.paths)?.departments.docs?.items ?? []).length, "the delivered book entry is consumed").toBe(0);
		} finally {
			rt2.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- handover write failure must never settle the marker
it("barrier receipt: a parked receipt whose handover write fails keeps its marker and is re-buffered", async () => {
	const f = harness("write-fail");
	try {
		const a = seedTask(f.paths, { taskId: "t-wf-a", target: "w1", assigner: "m1" }).taskId;
		const rt = f.make("sess-wf-1", { idleCoalesceMs: 30 });
		try {
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-wf-1" });
			expect(first.ok, first.text).toBe(true);
			expect(steerCount(rt, "m1"), "the receipt waits in the manager's batch").toBe(1);
			// Force the handover book to be unreadable (a directory at the file path makes the atomic write fail).
			mkdirSync(handoverFile(f.paths), { recursive: true });
			handoverWaitBarrier(rt, "m1", "docs");
			expect(f.inserts.length, "a failed write delivers nothing").toBe(0);
			expect(pendingMarker(f.paths, a), "a failed handover write must keep the durable marker").toBe(true);
			expect(steerCount(rt, "m1"), "the receipt must not vanish from the batch").toBe(1);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ① re-arm must not park an already collected receipt
it("barrier receipt: a re-armed barrier whose receipt was already collected still flushes instead of parking the batch forever", async () => {
	// Red/green: `arm` reset `remaining` to the whole target list while keeping `collected`, and the replay path returned on `heldByBarrier` without
	// retiring that target — the batch then waited for a copy it already held, so the superior never received the merged notice (bossMsgs stayed 0).
	const f = harness("rearm");
	try {
		const a = seedTask(f.paths, { taskId: "t-ra-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-ra-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-ra-1");
		try {
			barriers(rt).arm("boss", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-ra-1" });
			expect(first.ok, first.text).toBe(true);
			expect(barriers(rt).get("boss")?.collected.length, "the first receipt is collected").toBe(1);
			// The superior waits again after a nudge: a second `arm` over the same targets must not re-list the collected one as unsettled.
			barriers(rt).arm("boss", [a, b]);
			const replay = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-ra-2" });
			expect(replay.details?.replayed, "the retry is a replay").toBe(true);
			expect(f.bossMsgs.length, "the replay must not deliver a copy itself").toBe(0);
			const second = await rt.handleMemberRpc("w2", { ...deliverPayload(b, "B is done"), requestId: "r-ra-3" });
			expect(second.ok, second.text).toBe(true);
			expect(f.bossMsgs.length, `the batch must flush exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.match(/A is done/g)?.length, "A appears exactly once").toBe(1);
			expect(pendingMarker(f.paths, a), "the flush settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ② flushSteers success must settle its markers
it("barrier receipt: flushing the boss steer batch settles the markers of the items it really queued", async () => {
	// Red/green: `flushSteers` acknowledged the persisted buffer but never settled the versioned markers, so the identical deliver replay afterwards
	// counted as an unrecovered receipt and sent a second "recovered" copy (bossMsgs 1 -> 2).
	const f = harness("steer-settle");
	try {
		const a = seedTask(f.paths, { taskId: "t-ss-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-ss-1");
		try {
			markPending(rt, a, 1);
			steerBatchOf(rt).enqueue("boss", {
				text: `[deliver v1 from Alex] (task ${a}) (submitted for acceptance)\n## Summary\n\nA is done`,
				taskId: a,
				receiptVersion: 1,
			});
			expect(steerCount(rt, "boss"), "the steer batch holds the notice").toBe(1);
			expect(pendingMarker(f.paths, a), "an in-memory steer batch owes the notice").toBe(true);
			expect(rt.flushSteers("boss"), "the flush really queued it").toBe(true);
			expect(f.bossMsgs.length, `exactly one delivery: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the durable queue settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ③ a released aggregate may only clear its own versions
it("barrier receipt: a released aggregate never clears a newer pending marker by bare task id", async () => {
	// Red/green: `deliverBarrierRelease` passed only `taskId` and `markReceiptsDoneFor` cleared by that bare id, so releasing an older (v1) batch also
	// cleared the ledger's v2 "receipt not routed" marker and the v2 notice was lost for good.
	const f = harness("version-scope");
	try {
		const a = seedTask(f.paths, { taskId: "t-vs-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-vs-1");
		try {
			markPending(rt, a, 2);
			deliveryOf(rt).deliverBarrierRelease(
				{
					owner: "boss",
					text: `[deliver v1 from Alex] (task ${a}) (submitted for acceptance)\nA is done`,
					collected: [{ from: "steward", taskId: a, text: "A is done", receiptVersion: 1 }],
				},
				a,
			);
			expect(f.bossMsgs.length, "the released text is still delivered").toBe(1);
			expect(pendingMarker(f.paths, a), "v2's notice is still owed; a v1 batch may not clear it").toBe(true);
			// The v2 receipt itself settles it once it really goes out.
			deliveryOf(rt).deliverBarrierRelease(
				{
					owner: "boss",
					text: `[deliver v2 from Alex] (task ${a}) (submitted for acceptance)\nA is done again`,
					collected: [{ from: "steward", taskId: a, text: "A is done again", receiptVersion: 2 }],
				},
				a,
			);
			expect(f.bossMsgs.length).toBe(2);
			expect(pendingMarker(f.paths, a), "the matching version settles it").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ④ a replay must not park a second identical copy
it("barrier receipt: a replay for a receipt already parked in a manager's batch is neither queued twice nor clears the marker", async () => {
	// Red/green: after a release parked the aggregate in the running manager's batch (`heldByBarrier` is false by then), the identical deliver replay
	// was queued again, so one insert carried the text twice.
	const f = harness("batcher-dedupe");
	try {
		const a = seedTask(f.paths, { taskId: "t-bd-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-bd-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-bd-1");
		try {
			markRunning(rt, "m1");
			barriers(rt).arm("m1", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bd-1" });
			expect(first.ok, first.text).toBe(true);
			const released = rt.releaseWaitBarrier("m1", "timeout", true);
			expect(released.delivered, JSON.stringify(released)).toBe(true);
			expect(followUpCount(rt, "m1"), "the released text is parked in memory").toBe(1);
			expect(pendingMarker(f.paths, a), "parked is not delivered").toBe(true);
			const replay = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-bd-2" });
			expect(replay.details?.replayed, "the retry is a replay").toBe(true);
			expect(followUpCount(rt, "m1"), "the replay must not park a second copy").toBe(1);
			expect(pendingMarker(f.paths, a), "the parked copy still owes the notice").toBe(true);
			f.inserts.length = 0;
			rt.flushFollowUps("m1");
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.inserts.length, `exactly one insert: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(f.inserts[0]!.text.match(/A is done/g)?.length, "the text appears once").toBe(1);
			expect(pendingMarker(f.paths, a), "the insert settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑤ a delivered handover copy settles the marker after the ack
it("barrier receipt: a handover copy settles its marker only after the ack, so no recovery copy follows", async () => {
	// Red/green: `deliverHandover` acknowledged (and deleted) the book item but never settled the versioned marker, so after a restart the booking copy
	// and the recovered copy both belonged to the same task+version (2 notices for one submission).
	const f = harness("ack-settle");
	try {
		const a = seedTask(f.paths, { taskId: "t-as-a", target: "w1", assigner: "m1" }).taskId;
		const rt = f.make("sess-as-1");
		let rt2: StewardRuntime | undefined;
		try {
			markPending(rt, a, 1);
			// A book entry whose settle was lost (crash right after the durable write) still carries its version.
			expect(
				queueHandoverFor(rt, "docs", {
					kind: "receipt",
					from: "Alex",
					to: "m1",
					taskId: a,
					receiptVersion: 1,
					text: `[deliver v1 from Alex] (task ${a}) (submitted for acceptance)\nA is done`,
				}),
				"the book holds the notice",
			).toBe(true);
			expect(pendingMarker(f.paths, a), "the book alone settles nothing").toBe(true);
			// A real restart: only one process may replay the same book entry.
			rt.stop();
			rt2 = f.make("sess-as-2");
			for (let i = 0; i < 100 && (loadHandover(f.paths)?.departments.docs?.items ?? []).length > 0; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(f.inserts.length, `exactly one delivered copy: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the acked delivery settles the marker").toBeUndefined();
			const rt3 = f.make("sess-as-3");
			try {
				expect(f.inserts.length, "a settled marker adds no recovery copy").toBe(1);
				expect(
				f.inserts.some((insert) => insert.text.includes("receipt recovered after an interrupted session")),
				"no recovered copy at all",
				).toBe(false);
			} finally {
				rt3.stop();
			}
		} finally {
			if (rt2) rt2.stop();
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑥ a crash that lost the in-memory copy is recovered once
it("barrier receipt: a crash that lost the in-memory boss copy recovers the notice exactly once on restart", async () => {
	// Red/green: a SIGKILL dropped the boss barrier's collected receipt while the ledger marker stayed set, and nothing ever announced the submission
	// again (0 notices, marker permanently true). Startup now recovers each such pending marker once; a settled marker must never add a second copy.
	const f = harness("crash-recover");
	try {
		const a = seedTask(f.paths, { taskId: "t-cr-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-cr-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-cr-1");
		let rt2: StewardRuntime | undefined;
		try {
			barriers(rt).arm("boss", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-cr-1" });
			expect(first.ok, first.text).toBe(true);
			expect(barriers(rt).get("boss")?.collected.length, "only the in-memory barrier holds it").toBe(1);
			expect(f.bossMsgs.length, "nothing reached the boss yet").toBe(0);
			expect(pendingMarker(f.paths, a), "the marker stays set").toBe(true);
			// Simulate the kill: an orderly stop drops the boss barrier without persisting it, so nothing durable holds the notice.
			rt.stop();
			expect(f.bossMsgs.length).toBe(0);
			expect(pendingMarker(f.paths, a)).toBe(true);
			rt2 = f.make("sess-cr-2");
			expect(f.bossMsgs.length, `one recovered notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the recovery is labelled honestly").toContain("receipt recovered after an interrupted session");
			expect(f.bossMsgs[0]).toContain(`(task ${a})`);
			expect(pendingMarker(f.paths, a), "the delivered recovery settles the marker").toBeUndefined();
			const rt3 = f.make("sess-cr-3");
			try {
				expect(f.bossMsgs.length, "a settled marker adds no second recovery").toBe(1);
			} finally {
				rt3.stop();
			}
		} finally {
			if (rt2) rt2.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑥b the real kill: a SIGKILL'd process restarts into a notice that carries the body
it("barrier receipt: a real SIGKILL in the parked window restarts into a notice carrying the submitted body", async () => {
	// The ⑥ case above stops the runtime orderly, which is *not* the window the reviewer measured: a real SIGKILL leaves the ledger marker set with the
	// notice only in dead memory, and recovery used to announce a path pointer — the boss had to open the file to learn what had been submitted (0 real
	// bodies). The probe below delivers into a boss barrier, then kills itself, so the restarted runtime can only recover from the committed file.
	const dir = mkdtempSync(join(tmpdir(), "steward-crash-body-"));
	const probe = spawnProbe(fileURLToPath(new URL("./_ledger-probes/receipt-crash.probe.ts", import.meta.url)), {
		env: { STEWARD_PROBE_DIR: dir },
	});
	const bossMsgs: string[] = [];
	let rt: StewardRuntime | undefined;
	try {
		const result = await probe.done;
		expect(result.signal, `the probe must die by SIGKILL, not exit politely: ${probe.stderr()}`).toBe("SIGKILL");
		expect(probe.stdout(), `the probe parked its receipt: ${probe.stdout()}`).toContain("marker=true");
		const paths = stewardPaths(dir);
		const taskId = "t-crash-kill";
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "a real kill leaves the marker set").toBe(true);
		rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-after-crash",
			deliverToBoss: (text: string) => {
				bossMsgs.push(text);
			},
			idleCoalesceMs: 0,
		});
		rt.tracker.hydrate();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.start();
		expect(bossMsgs.length, `exactly one recovered notice: ${JSON.stringify(bossMsgs)}`).toBe(1);
		expect(bossMsgs[0], "the recovery is labelled honestly").toContain("receipt recovered after an interrupted session");
		expect(
			bossMsgs[0]!.includes("Recovered body: the real submission text"),
			`the recovered notice must carry the submitted body: ${bossMsgs[0]}`,
		).toBe(true);
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "the routed recovery settles the marker").toBeUndefined();
	} finally {
		rt?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- ⑦ startup recovery must verify the committed file before reading it
it("receipt recovery: a path outside the members root is refused without leaking its body and keeps the marker", () => {
	// Red/green: recovery read the ledger path directly, so a row pointing outside `members/` injected arbitrary file bytes into the boss message.
	const f = harness("recovery-outside");
	try {
		const outside = join(f.dir, "outside-secret.md");
		writeFileSync(outside, "TOPSECRET-OUTSIDE-MEMBERS-ROOT", "utf8");
		const taskId = seedPendingReceipt(f.paths, "t-rec-oob", outside);
		const rt = f.make("sess-rec-oob");
		try {
			expect(f.bossMsgs.length, `a refused recovery names the refusal: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the refusal is explicit without naming the outside path").toContain("withheld");
			expect(f.bossMsgs.some((text) => text.includes("TOPSECRET-OUTSIDE-MEMBERS-ROOT")), "no outside bytes may reach the boss").toBe(false);
			expect(pendingMarker(f.paths, taskId), "a refused recovery keeps its marker for a later valid file").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: a missing committed file fails closed and keeps the marker", () => {
	const f = harness("recovery-missing");
	try {
		const missing = join(f.paths.members, "w1", "deliverables", "t-rec-missing.v1.md");
		const taskId = seedPendingReceipt(f.paths, "t-rec-missing", missing);
		const rt = f.make("sess-rec-missing");
		try {
			expect(f.bossMsgs.length, `a missing file yields an unavailable notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the notice withholds the body instead of pointing at it").toContain("withheld");
			expect(pendingMarker(f.paths, taskId), "the marker survives until the committed file is back").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: a symbolic link is refused even when its target is a regular readable file", () => {
	const f = harness("recovery-symlink");
	try {
		const target = join(f.dir, "outside-via-link.md");
		writeFileSync(target, "TOPSECRET-VIA-SYMLINK", "utf8");
		const link = join(f.paths.members, "w1", "deliverables", "t-rec-link.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		symlinkSync(target, link);
		const taskId = seedPendingReceipt(f.paths, "t-rec-link", link);
		const rt = f.make("sess-rec-link");
		try {
			expect(f.bossMsgs.length, `a link is not a stored deliverable: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the link target is not shown").toContain("withheld");
			expect(f.bossMsgs.some((text) => text.includes("TOPSECRET-VIA-SYMLINK")), "a symlink target must never be read").toBe(false);
			expect(pendingMarker(f.paths, taskId), "the marker survives a symlink substitution").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: a missing ledger file hash fails closed even when the rewritten file keeps its Digest header", () => {
	// Red/green: the whole-file check only ran when a ledger hash existed; without one, the file's own Digest line was trusted, so a body rewrite
	// that kept that line passed and settled the marker.
	const f = harness("recovery-no-hash");
	try {
		const path = join(f.paths.members, "w1", "deliverables", "t-rec-no-hash.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		const digest = "a".repeat(64);
		writeFileSync(path, `# Deliverable: t-rec-no-hash (v1)\n\n- Digest: ${digest}\n\nORIGINAL-BODY\n`, "utf8");
		const taskId = seedPendingReceipt(f.paths, "t-rec-no-hash", path, { deliverableDigest: digest });
		writeFileSync(path, `# Deliverable: t-rec-no-hash (v1)\n\n- Digest: ${digest}\n\nTAMPERED-F2-BODY\n`, "utf8");
		const rt = f.make("sess-rec-no-hash");
		try {
			expect(f.bossMsgs.length, `a missing ledger hash yields a withheld notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the notice withholds the body").toContain("withheld");
			expect(f.bossMsgs.some((text) => text.includes("TAMPERED-F2-BODY")), "a self-asserted Digest header must not verify a rewrite").toBe(false);
			expect(pendingMarker(f.paths, taskId), "the marker survives an unverifiable file").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: a legacy row with neither file hash nor content digest fails closed", () => {
	// Explicit legacy policy: no recorded trust anchor means the body is withheld, never announced from a file that merely exists.
	const f = harness("recovery-legacy-none");
	try {
		const path = join(f.paths.members, "w1", "deliverables", "t-rec-legacy-none.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		writeFileSync(path, "LEGACY-NO-ANCHOR-BODY", "utf8");
		const taskId = seedPendingReceipt(f.paths, "t-rec-legacy-none", path);
		const rt = f.make("sess-rec-legacy-none");
		try {
			expect(f.bossMsgs.length, `a legacy row yields a withheld notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the notice withholds the body").toContain("withheld");
			expect(f.bossMsgs.some((text) => text.includes("LEGACY-NO-ANCHOR-BODY")), "a legacy row cannot verify any body").toBe(false);
			expect(pendingMarker(f.paths, taskId), "the marker survives a legacy row").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: an unreadable committed file is withheld and keeps the marker", () => {
	if (typeof process.getuid === "function" && process.getuid() === 0) return;
	const f = harness("recovery-unreadable");
	try {
		const path = join(f.paths.members, "w1", "deliverables", "t-rec-unreadable.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		writeFileSync(path, "UNREADABLE-COMMITTED-BODY", "utf8");
		const taskId = seedPendingReceipt(f.paths, "t-rec-unreadable", path, { deliverableFileHash: deliverableFileHash(path) });
		chmodSync(path, 0o000);
		const rt = f.make("sess-rec-unreadable");
		try {
			expect(f.bossMsgs.length, `an unreadable file yields a withheld notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the notice withholds the body").toContain("withheld");
			expect(f.bossMsgs.some((text) => text.includes("UNREADABLE-COMMITTED-BODY")), "unreadable bytes are never announced").toBe(false);
			expect(pendingMarker(f.paths, taskId), "the marker survives an unreadable file").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: the recovered body carries the same AKIA redaction as a normal delivery", () => {
	const f = harness("recovery-redaction");
	try {
		const path = join(f.paths.members, "w1", "deliverables", "t-rec-redact.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		writeFileSync(path, "BODY WITH AKIAABCDEFGHIJKLMNOP MUST BE REDACTED", "utf8");
		const taskId = seedPendingReceipt(f.paths, "t-rec-redact", path, { deliverableFileHash: deliverableFileHash(path) });
		const rt = f.make("sess-rec-redact");
		try {
			expect(f.bossMsgs.length, `one recovered notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the recovered body is redacted").not.toContain("AKIAABCDEFGHIJKLMNOP");
			expect(f.bossMsgs[0], "the rest of the recovered body survives").toContain("BODY WITH");
			expect(pendingMarker(f.paths, taskId), "a routed redacted recovery settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: a rewritten file whose ledger hash no longer matches is refused", () => {
	const f = harness("recovery-rewrite");
	try {
		const path = join(f.paths.members, "w1", "deliverables", "t-rec-rewrite.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		writeFileSync(path, "ORIGINAL-COMMITTED-BODY", "utf8");
		const committedHash = deliverableFileHash(path);
		const taskId = seedPendingReceipt(f.paths, "t-rec-rewrite", path, { deliverableFileHash: committedHash });
		writeFileSync(path, "TAMPERED-REWRITE-BODY", "utf8");
		const rt = f.make("sess-rec-rewrite");
		try {
			expect(f.bossMsgs.length, `a hash mismatch yields a withheld notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the rewritten body is withheld").toContain("withheld");
			expect(f.bossMsgs.some((text) => text.includes("TAMPERED-REWRITE-BODY")), "rewritten bytes must never be announced").toBe(false);
			expect(pendingMarker(f.paths, taskId), "the marker survives a tampered file").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("receipt recovery: a verified committed file still recovers its body once and settles the marker", () => {
	const f = harness("recovery-verified");
	try {
		const path = join(f.paths.members, "w1", "deliverables", "t-rec-ok.v1.md");
		mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
		writeFileSync(path, "VERIFIED-RECOVERY-BODY", "utf8");
		const taskId = seedPendingReceipt(f.paths, "t-rec-ok", path, { deliverableFileHash: deliverableFileHash(path) });
		const rt = f.make("sess-rec-ok");
		try {
			expect(f.bossMsgs.length, `one recovered notice: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0], "the verified body is carried").toContain("VERIFIED-RECOVERY-BODY");
			expect(pendingMarker(f.paths, taskId), "a routed recovery settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("wait timeout release: a parked batch is owned by a live sink, so the release reports parked and the fallback wake stays away", async () => {
	// The reviewer's real chain: the released batch parks in the boss buffer, the caller read `delivered: false` as failure and sent its own timeout wake,
	// and the parked copy flushed later — one closeout woke the boss twice. `parked` names the third state so a caller can stop while nothing settles early.
	const f = harness("release-parked");
	try {
		const a = seedTask(f.paths, { taskId: "t-rp-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-rp-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-rp-1");
		try {
			barriers(rt).arm("boss", [a, b]);
			const first = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-rp-1" });
			expect(first.ok, first.text).toBe(true);
			expect(pendingMarker(f.paths, a), "the buffered receipt owes its marker").toBe(true);
			// The boss is mid-turn, so the released aggregate parks in its own buffer instead of reaching the sink.
			rt.setBossState("running");
			const released = rt.releaseWaitBarrier("boss", "timeout", true);
			expect(released.delivered, "a parked copy was not delivered").toBe(false);
			expect(released.parked, `the release names the parked state: ${JSON.stringify(released)}`).toBe(true);
			expect(pendingMarker(f.paths, a), "nothing settled early").toBe(true);
			expect(followUpCount(rt, "boss"), "the owned copy waits in the buffer").toBe(1);
			// The single flush that follows is the only wake: the old caller's fallback wake would have added a second message on top of it.
			rt.setBossState("idle");
			expect(rt.flushFollowUps("boss"), "the parked copy flushes on the next idle").toBe(true);
			expect(f.bossMsgs.length, `one wake for one closeout: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.includes(a), "the flush still carries the receipt").toBe(true);
			expect(pendingMarker(f.paths, a), "the real flush settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑦ re-arm over an all-collected target set must release, not park until the timeout
it("barrier re-arm: a target set whose receipts were all collected releases the batch immediately", () => {
	const f = harness("rearm-all-held");
	try {
		const a = seedTask(f.paths, { taskId: "t-rah-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-rah-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-rah-1");
		try {
			barriers(rt).arm("boss", [a, b]);
			const delivered = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery.deliverReceipt("boss", "A is done", { taskId: a, receiptVersion: 1 });
			expect(delivered, "the receipt is collected into the barrier").toBe("delivered");
			expect(barriers(rt).get("boss")?.collected.length).toBe(1);
			expect(f.bossMsgs.length, "a still-open target keeps the batch parked").toBe(0);
			(
				rt as unknown as { pending: Map<string, Record<string, unknown>> }
			).pending.set(a, { taskId: a, target: "w1", assigner: "boss" });
			const armed = (
				rt as unknown as { delivery: { armWaitBarrier(owner: string, request: Record<string, unknown>): { armed: boolean } } }
			).delivery.armWaitBarrier("boss", { tasks: [a], mode: "all" });
			(
				rt as unknown as { pending: Map<string, Record<string, unknown>> }
			).pending.delete(a);
			expect(armed.armed, "nothing is left to await, so no barrier stays armed").toBe(false);
			expect(f.bossMsgs.length, `the all-held re-arm must flush immediately: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]).toContain("A is done");
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑧ an in-flight manager insert blocks a same-version replay
it("member receipt: a same-version replay cannot queue a second copy while the first insert is in flight", async () => {
	const f = harness("in-flight");
	try {
		const a = seedTask(f.paths, { taskId: "t-if-a", target: "w1", assigner: "m1" }).taskId;
		const rt = f.make("sess-if-1");
		try {
			let release: (() => void) | undefined;
			rt.pool.insert = (name: string, text: string) => {
				f.inserts.push({ name, text });
				return new Promise<string>((resolve) => {
					release = () => resolve("");
				});
			};
			markPending(rt, a, 1);
			const delivery = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery;
			delivery.deliverReceipt("m1", "A is done", { taskId: a, receiptVersion: 1 });
			expect(f.inserts.length, "the first copy is inserting").toBe(1);
			delivery.deliverReceipt("m1", "A is done", { taskId: a, receiptVersion: 1 });
			expect(f.inserts.length, `the in-flight copy must block the second insert: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the in-flight copy still owes the marker").toBe(true);
			release?.();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(pendingMarker(f.paths, a), "the settled insert clears the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑨ a failed steer flush refills one aggregate that keeps every version pair
it("steer flush: a failed delivery refills one aggregate item and still settles every marker it carried", () => {
	const f = harness("steer-refill");
	try {
		const a = seedTask(f.paths, { taskId: "t-sr-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-sr-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-sr-1");
		try {
			const options = rt as unknown as { options: { deliverToBoss?: (text: string, mode?: string) => boolean }; followUpBatcher: { items(owner: string): readonly Record<string, unknown>[] } };
			const ledger = readTaskLedger(f.paths);
			for (const [id, version] of [
				[a, 1],
				[b, 2],
			] as const) {
				const rec = ledger.get(id);
				if (rec) {
					rec.deliverableVersion = version;
					rec.deliverableReceiptPending = true;
				}
			}
			writeTaskLedger(f.paths, ledger);
			(rt as unknown as { tasks: { reloadAssignedTasks(force?: boolean): void } }).tasks.reloadAssignedTasks(true);
			rt.setBossState("running");
			steerBatchOf(rt).enqueue("boss", { text: "A is done", taskId: a, receiptVersion: 1 });
			steerBatchOf(rt).enqueue("boss", { text: "B is done", taskId: b, receiptVersion: 2 });
			const realSink = options.options.deliverToBoss;
			options.options.deliverToBoss = () => false;
			expect(rt.flushSteers("boss"), "the steer cannot reach the boss").toBe(false);

			expect(followUpCount(rt, "boss"), "the whole batch refills as one item").toBe(1);
			const parked = options.followUpBatcher.items("boss")[0] as { receiptsDone?: { taskId: string; version: number }[] };
			expect(parked.receiptsDone?.length, `both pairs travel with the aggregate: ${JSON.stringify(parked)}`).toBe(2);
			expect(pendingMarker(f.paths, a), "nothing was routed").toBe(true);
			options.options.deliverToBoss = realSink;
			rt.setBossState("idle");
			expect(rt.flushFollowUps("boss"), "the aggregate delivers once the boss is reachable").toBe(true);
			expect(f.bossMsgs.length).toBe(1);
			expect(pendingMarker(f.paths, a), "the aggregate settles A's marker").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the aggregate settles B's marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑩ a drained boss barrier keeps its receipt version
it("boss barrier drain: the projection that leaves for the durable buffer keeps the receipt version", async () => {
	const f = harness("drain-version");
	try {
		const a = seedTask(f.paths, { taskId: "t-dv-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-dv-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-dv-1");
		try {
			barriers(rt).arm("boss", [a, b]);
			const delivered = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery.deliverReceipt("boss", "A is done", { taskId: a, receiptVersion: 1 });
			expect(delivered).toBe("delivered");
			const taken = (rt as unknown as { takeBossBuffer(): { taskId?: string; receiptVersion?: number }[] }).takeBossBuffer();
			expect(taken.length, "the barrier copy is drained").toBe(1);
			expect(taken[0]?.taskId).toBe(a);
			expect(taken[0]?.receiptVersion, "a version-less projection made the marker unclearable").toBe(1);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑪ an orderly stop parks a receipt whose handover write failed
it("orderly stop: a member receipt whose handover write failed is parked durably and routed once after restart", async () => {
	const f = harness("stop-write-fail");
	try {
		const a = seedTask(f.paths, { taskId: "t-swf-a", target: "w1", assigner: "m1" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-swf-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-swf-1");
		const deferredFile = join(f.paths.root, "deferred-followups.json");
		try {
			markPending(rt, a, 1);
			markRunning(rt, "m1");
			// The notice is collected by an armed barrier that still waits for `b`: at stop `preserveWaitBarriers` releases it, fails to write the broken
			// book and re-enters it into the batcher — the re-entry exists only after that point, so parking must run afterwards to keep the original body.
			barriers(rt).arm("m1", [a, b]);
			(rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery.deliverReceipt("m1", "A is done", { taskId: a, receiptVersion: 1 });
			expect(pendingMarker(f.paths, a), "a barrier-buffered copy settles nothing").toBe(true);
			// Break the handover book: a directory where the file must be makes every write fail.
			mkdirSync(handoverFile(f.paths), { recursive: true });
			rt.stop();
			expect(existsSync(deferredFile), "the failed write is parked instead of cleared by stop").toBe(true);
			expect(pendingMarker(f.paths, a), "parking is not routing").toBe(true);
			rmSync(handoverFile(f.paths), { recursive: true, force: true });
			const rt2 = f.make("sess-swf-2");
			try {
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(f.inserts.length, `the parked notice routes once: ${JSON.stringify(f.inserts)}`).toBe(1);
				expect(f.inserts[0]!.name).toBe("m1");
				expect((f.inserts[0] as unknown as { text: string }).text, "the parked copy keeps the original body, not a generic recovery note").toContain("A is done");
				expect(pendingMarker(f.paths, a), "the routed copy settles the marker").toBeUndefined();
				expect(existsSync(deferredFile), "the deferred file is consumed").toBe(false);
			} finally {
				rt2.stop();
			}
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑫ the routing ledger stops a recovery copy when only the marker clear was lost
it("crash window: a notice confirmed by a sink is never announced again when only its marker clear was lost", () => {
	const f = harness("routed-ledger");
	try {
		const a = seedTask(f.paths, { taskId: "t-rl-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-rl-1");
		markPending(rt, a, 1);
		(rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery.deliverReceipt("boss", "A is done", { taskId: a, receiptVersion: 1 });
		expect(f.bossMsgs.length, "the notice really left").toBe(1);
		expect(pendingMarker(f.paths, a)).toBeUndefined();
		// Simulate the crash strictly between the sink's commit and the marker clear: the ledger already recorded the routing.
		markPending(rt, a, 1);
		rt.stop();
		const rt2 = f.make("sess-rl-2");
		try {
			expect(f.bossMsgs.length, `a lost marker clear must not re-announce: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the ledger lets recovery clear silently").toBeUndefined();
		} finally {
			rt2.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑬ a boss-side same-version replay must not enqueue a second copy
it("boss receipt: a same-version replay while the first copy still sits in the boss buffer is folded into it", async () => {
	// Red/green: `routeReceipt` sends the boss route straight to `deliverBossDirect`, whose running/queue branches only enqueued: a replay of the same
	// task+version put a second identical notice into the very same batch, so one flushed message carried the real text twice and still cleared the marker.
	const f = harness("boss-replay-dedupe");
	try {
		const a = seedTask(f.paths, { taskId: "t-brd-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-brd-1");
		const delivery = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery;
		try {
			markPending(rt, a, 1);
			rt.setBossState("running");
			delivery.deliverReceipt("boss", "[deliver v1 from Alex] A is done", { taskId: a, receiptVersion: 1, from: "Alex" });
			expect(followUpCount(rt, "boss"), "the first copy waits in the boss buffer").toBe(1);
			delivery.deliverReceipt("boss", "[deliver v1 from Alex] A is done", { taskId: a, receiptVersion: 1, from: "Alex" });
			expect(followUpCount(rt, "boss"), "the replay is folded into the parked copy").toBe(1);
			rt.setBossState("idle");
			rt.flushFollowUps("boss");
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.bossMsgs.length, `exactly one boss message: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.match(/A is done/g)?.length, "the real text appears once").toBe(1);
			expect(pendingMarker(f.paths, a), "the flushed copy settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- ⑭ a boss copy whose buffer write failed still survives the quit branch
it("orderly stop: a boss copy whose buffer write failed is parked and re-announced once after restart", async () => {
	// Red/green: on write failure `persistBossBuffer` restores the entries into the replay queue, which the quit branch drops; nothing else kept a copy,
	// so the acceptance notice (and its marker) vanished with the process.
	const f = harness("boss-buffer-fail");
	try {
		const a = seedTask(f.paths, { taskId: "t-bbf-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-bbf-1");
		const deferredFile = join(f.paths.root, "deferred-followups.json");
		try {
			markPending(rt, a, 1);
			rt.setBossState("running");
			(rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery.deliverReceipt(
				"boss",
				"[deliver v1 from Alex] A is done",
				{ taskId: a, receiptVersion: 1, from: "Alex" },
			);
			expect(followUpCount(rt, "boss"), "the notice waits in the boss buffer").toBe(1);
			// Break the session-owned boss buffer: a directory where the file must be makes the write fail and the entries stay in the replay queue.
			mkdirSync(bossBufferOwnerFile(f.paths, "sess-bbf-1"), { recursive: true });
			rt.stop();
			expect(existsSync(deferredFile), "the replay-queue copy is parked instead of dropped by the quit branch").toBe(true);
			expect(pendingMarker(f.paths, a), "parking is not routing").toBe(true);
			const rt2 = f.make("sess-bbf-2");
			try {
				await new Promise((resolve) => setTimeout(resolve, 0));
				rt2.setBossState("idle");
				rt2.flushFollowUps("boss");
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(f.bossMsgs.length, `exactly one boss message: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
				expect(f.bossMsgs[0]!.match(/A is done/g)?.length, "the original body survives").toBe(1);
				expect(pendingMarker(f.paths, a), "the re-announced copy settles the marker").toBeUndefined();
				expect(existsSync(deferredFile), "the deferred file is consumed").toBe(false);
			} finally {
				rt2.stop();
			}
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("pass-through inside an armed barrier: the meta travels, so a second recovery pass folds instead of queueing a second notice", () => {
	// `announceToBoss` used to hand the pass-through (and no-barrier) cases to a bare `deliverBossDirect`, dropping taskId/receiptVersion: the parked notice lost
	// its attribution, so the next recovery pass could not see it in the batch and queued the same submission a second time.
	const f = harness("meta-pass");
	try {
		const a = seedTask(f.paths, { taskId: "t-mp-a", target: "w1", assigner: "boss" }).taskId;
		const other = seedTask(f.paths, { taskId: "t-mp-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-mp-1");
		const recovery = (rt as unknown as { delivery: { recoverPendingReceipts(): void } }).delivery;
		try {
			const committed = join(f.paths.members, "w1", "deliverables", `${a}.v1.md`);
			mkdirSync(join(f.paths.members, "w1", "deliverables"), { recursive: true });
			writeFileSync(committed, "PASS-THROUGH-RECOVERY-BODY", "utf8");
			markPending(rt, a, 1, committed);
			// An armed barrier for another task makes the recovered notice take the `pass` branch: it still has to carry its marker.
			barriers(rt).arm("boss", [other]);
			rt.setBossState("running");
			recovery.recoverPendingReceipts();
			expect(followUpCount(rt, "boss"), "the recovered notice waits in the boss buffer").toBe(1);
			// A second recovery pass (another lifecycle event) must find the parked copy by task+version and fold into it.
			recovery.recoverPendingReceipts();
			expect(followUpCount(rt, "boss"), `the second pass is folded: ${followUpCount(rt, "boss")}`).toBe(1);
			rt.setBossState("idle");
			rt.flushFollowUps("boss");
			expect(f.bossMsgs.length, `one boss message: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.includes("t-mp-a"), "the notice names its task").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("memory parking never reports routed: the marker stays set while the only copy is still in memory", () => {
	// A same-version replay folds into the parked copy. Reporting `routed` for that fold let `recoverPendingReceipts` clear the marker with nothing delivered,
	// so a crash before the batcher flush lost the notice for good.
	const f = harness("park-not-routed");
	try {
		const a = seedTask(f.paths, { taskId: "t-pnr-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-pnr-1");
		const rpc = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown; recoverPendingReceipts(): void } }).delivery;
		try {
			markPending(rt, a, 1);
			rt.setBossState("running");
			rpc.deliverReceipt("boss", "[deliver v1 from Alex] A is done", { taskId: a, receiptVersion: 1, from: "Alex" });
			expect(pendingMarker(f.paths, a), "a batcher copy is not a routing").toBe(true);
			// The recovery pass finds this very task+version parked, folds into it, and must not claim it was routed.
			rpc.recoverPendingReceipts();
			expect(pendingMarker(f.paths, a), `the fold is not a routing either: ${JSON.stringify(f.bossMsgs)}`).toBe(true);
			expect(followUpCount(rt, "boss"), "the fold must not queue a second copy").toBe(1);
			rt.setBossState("idle");
			rt.flushFollowUps("boss");
			expect(f.bossMsgs.length, `one boss message: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the real routing settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("same-session restart: a recovered versioned copy wins over the generic notice, so the submission is announced once", async () => {
	// `recoverPendingReceipts` ran before `flushReplayedBoss`: it sent a generic notice, cleared the marker, and the original copy then went out too — two
	// conflicting messages about the same submission. A copy already sitting in the durable boss buffer means the notice is not lost, so recovery must skip it.
	const f = harness("recover-dedupe");
	try {
		const a = seedTask(f.paths, { taskId: "t-rd-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-rd-1");
		try {
			markPending(rt, a, 1);
			rt.restoreBossBuffer([
				{ text: "[deliver v1 from Alex] A is done", kind: "receipt", from: "Alex", taskId: a, receiptVersion: 1 },
			]);
			expect(rt.persistBossBuffer(), "the copy reaches the durable buffer").toBe(1);
		} finally {
			rt.stop();
		}
		expect(pendingMarker(f.paths, a), "the copy is parked, not routed").toBe(true);
		// Same session id: the durable copy lives in this session's own buffer file, which only the original session may replay.
		const rt2 = f.make("sess-rd-1");
		try {
			await Promise.resolve();
			expect(f.bossMsgs.some((text) => text.includes("only the notification had been lost")), "no generic notice before the original copy replays").toBe(false);
			await Promise.resolve();
			rt2.setBossState("idle");
			rt2.flushFollowUps("boss");
			await Promise.resolve();
			expect(f.bossMsgs.length, `one message per submission: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.match(/A is done/g)?.length, "the original body appears once").toBe(1);
			expect(f.bossMsgs.some((text) => text.includes("only the notification had been lost")), "no generic recovery notice next to the original").toBe(false);
			expect(pendingMarker(f.paths, a), "the original copy settles the marker").toBeUndefined();
		} finally {
			rt2.stop();
		}
	} finally {
		f.dispose();
	}
});

it("a flushed barrier batch settles every marker it carried, not just the receipt that triggered the flush", () => {
	// `routeReceipt`'s flush branch passed only its own `meta`: the collected receipts of the other tasks in the same batch kept their "not routed" marker, so the
	// next boot recovered and re-announced submissions that had already gone out inside that batch.
	const f = harness("flush-markers");
	try {
		const a = seedTask(f.paths, { taskId: "t-fm-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-fm-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-fm-1");
		const rpc = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery;
		try {
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			barriers(rt).arm("boss", [a, b]);
			rt.setBossState("running");
			rpc.deliverReceipt("boss", "[deliver v1 from Alex] A is done", { taskId: a, receiptVersion: 1, from: "Alex" });
			expect(pendingMarker(f.paths, a), "the collected copy is not routed yet").toBe(true);
			// The second receipt completes the batch: both texts leave in one message, so both markers settle here.
			rt.setBossState("idle");
			rpc.deliverReceipt("boss", "[deliver v1 from Blake] B is done", { taskId: b, receiptVersion: 1, from: "Blake" });
			expect(f.bossMsgs.length, `one flushed message: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(f.bossMsgs[0]!.includes("A is done") && f.bossMsgs[0]!.includes("B is done"), "the batch carries both bodies").toBe(true);
			expect(pendingMarker(f.paths, a), "the collected receipt's marker settles with the flush").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the triggering receipt's marker settles too").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("flush aggregate with a parked trigger: the other tasks' bodies still leave, each original copy once", () => {
	// Exact order of the reviewer probe: `a` is parked in the boss buffer with no barrier armed, then a barrier covering `a` and `b` opens, `b` is collected,
	// and a same-version `a` completes the batch. The fold in `deliverBossDirect` used to drop the *whole* aggregate because the trigger pair `a` was parked,
	// so `b`'s body never left and `b`'s marker stayed pending (a restart then announced only the generic notice). Dedupe has to work per receipt:
	// the parked copy owns `a`, while every fresh item is delivered with its own text and task+version.
	const f = harness("flush-parked");
	try {
		const a = seedTask(f.paths, { taskId: "t-fp-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-fp-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-fp-1");
		const rpc = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta: Record<string, unknown>): unknown } }).delivery;
		try {
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			rt.setBossState("running");
			// 1) `a` parks in the buffer while no barrier watches it (nothing is collected yet).
			rpc.deliverReceipt("boss", "[deliver v1 from Alex] A body", { taskId: a, receiptVersion: 1, from: "Alex" });
			expect(followUpCount(rt, "boss"), "the first copy of A is parked").toBe(1);
			// 2) A batch covering both opens; `b` is collected and waits.
			barriers(rt).arm("boss", [a, b]);
			rpc.deliverReceipt("boss", "[deliver v1 from Blake] B body", { taskId: b, receiptVersion: 1, from: "Blake" });
			expect(f.bossMsgs.length, "a partial batch delivers nothing yet").toBe(0);
			// 3) The same version of `a` arrives again and completes the batch: its pair is already parked, so only `b` is new.
			rpc.deliverReceipt("boss", "[deliver v1 from Alex] A body", { taskId: a, receiptVersion: 1, from: "Alex" });
			rt.setBossState("idle");
			rt.flushFollowUps("boss");
			const all = f.bossMsgs.join("\n");
			expect(f.bossMsgs.length, `one boss message: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("B body").length - 1, `B's body must reach the boss exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("A body").length - 1, `A's body must not be duplicated: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the parked copy settles A's marker when it leaves").toBeUndefined();
			expect(pendingMarker(f.paths, b), `the fresh item settles B's marker: ${JSON.stringify(f.bossMsgs)}`).toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("real delivery chain: two members' done reports batched by a boss barrier each reach the boss once and settle their markers", () => {
	// Same entry the runner uses at turn end (`deliverReport`), not the private `deliverReceipt` shortcut: two tasks deliver while one boss barrier covers both,
	// so the batch flush carries two bodies and two markers. Each body has to appear exactly once and both markers must settle with the batch.
	const f = harness("real-chain-batch");
	try {
		const a = seedTask(f.paths, { taskId: "t-rc-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-rc-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-rc-1");
		const delivery = (rt as unknown as { delivery: { deliverReport(sender: unknown, event: Record<string, unknown>, deliverable: unknown): void } }).delivery;
		try {
			const members = rt.team.members;
			const w1 = members.w1!;
			const w2 = members.w2!;
			barriers(rt).arm("boss", [a, b]);
			delivery.deliverReport(w1, { kind: "report", reportKind: "done", escalate: false, taskId: a, text: "A body" }, { fields: { summary: "A body" }, body: "A body", expectedVersion: 1 });
			expect(f.bossMsgs.length, "the collected receipt waits for its batch").toBe(0);
			delivery.deliverReport(w2, { kind: "report", reportKind: "done", escalate: false, taskId: b, text: "B body" }, { fields: { summary: "B body" }, body: "B body", expectedVersion: 1 });
			rt.setBossState("idle");
			rt.flushFollowUps("boss");
			const all = f.bossMsgs.join("\n");
			expect(all.split("A body").length - 1, `A body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("B body").length - 1, `B body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the collected receipt's marker settles").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the triggering receipt's marker settles").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("real delivery chain: a capacity refusal on the triggering receipt keeps its marker, and the refill settles it once", () => {
	// The trigger's own copy is the one refused while a sibling's copy already left. Claiming a routing here cleared the marker, so a crash between the
	// refusal and the refill flush lost the body and the notice; the marker must survive until the refill really leaves.
	const f = harness("real-refused-trigger");
	try {
		const a = seedTask(f.paths, { taskId: "t-rrt-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-rrt-b", target: "w2", assigner: "boss" }).taskId;
		const c = seedTask(f.paths, { taskId: "t-rrt-c", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-rrt-1");
		const api = (rt as unknown as { delivery: { deliverReport(...args: unknown[]): void } }).delivery;
		const members = rt.team.members;
		const report = (who: "w1" | "w2", taskId: string, body: string): void =>
			api.deliverReport(members[who], { kind: "report", reportKind: "done", escalate: false, taskId, text: body }, { fields: { summary: body }, body, expectedVersion: 1 });
		try {
			const options = rt as unknown as { options: { deliverToBoss?: (text: string, mode?: string) => boolean } };
			const realSink = options.options.deliverToBoss;
			// A's copy (a completion receipt) parks while the boss is running; the trigger C is refused once and then refilled.
			rt.setBossState("running");
			report("w1", a, "A body");
			expect(steerCount(rt, "boss"), "A's copy parks before the batch").toBe(1);
			options.options.deliverToBoss = (text: string, mode?: string) =>
				text.includes("C body") ? false : (realSink?.(text, mode) ?? true);
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			markPending(rt, c, 1);
			barriers(rt).arm("boss", [a, b, c]);
			rt.setBossState("idle");
			// The parked copy of A is re-collected: it stays parked while B and C are fresh, so the release has to split per receipt.
			announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1));
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", false, announcedDone(b, 1))).toBe(false);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] C body", false, announcedDone(c, 1))).toBe(false);
			const all = f.bossMsgs.join("\n");
			expect(all.split("B body").length - 1, `the sibling's copy really left: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, b), "the delivered sibling settles its marker").toBeUndefined();
			expect(all.split("C body").length - 1, `the refused trigger has not left yet: ${JSON.stringify(f.bossMsgs)}`).toBe(0);
			expect(pendingMarker(f.paths, c), "the refused trigger's marker must survive its refill").toBeDefined();
			// Crash point: the process could die here. The refill flush is the only thing that still owes C, and it settles it exactly once.
			options.options.deliverToBoss = realSink;
			rt.flushFollowUps("boss");
			rt.flushSteers("boss");
			const after = f.bossMsgs.join("\n");
			expect(after.split("C body").length - 1, `the refill delivers C exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, c), "the refill settles the trigger's marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("split flush: the batch header rides one copy only, even when the first copy parks while the boss is running", () => {
	// The header used to be attached again whenever the previous copy had not reached the sink yet, so a parked routine copy plus the urgent steer both
	// carried the same early-wake preamble and the boss read it twice.
	const f = harness("header-once");
	try {
		const a = seedTask(f.paths, { taskId: "t-ho-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-ho-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-ho-1");
		try {
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			barriers(rt).arm("boss", [a, b]);
			rt.setBossState("running");
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1))).toBe(false);
			// The urgent blocker releases the batch: A parks (queue, boss running) with the header, the blocker parks its own steer copy without it.
			expect(
				announceOf(rt).announceToBoss("[alert from Alex] B blocked", true, { taskId: b, receiptVersion: 1, settlesTask: true }),
			).toBe(false);
			rt.setBossState("idle");
			rt.flushFollowUps("boss");
			const all = f.bossMsgs.join("\n");
			expect(all.split("early wake").length - 1, `the early-wake header must appear once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("A body").length - 1, `A body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("B blocked").length - 1, `the blocker exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("releaseWaitBarrier reports the real route: a refused release keeps its markers", () => {
	const f = harness("release-route");
	try {
		const a = seedTask(f.paths, { taskId: "t-rr-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-rr-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-rr-1");
		try {
			const options = rt as unknown as { options: { deliverToBoss?: (text: string, mode?: string) => boolean } };
			const realSink = options.options.deliverToBoss;
			markPending(rt, a, 1);
			// A parks first (boss running), then is re-collected into the batch: B is still unsettled, so the barrier stays armed for the release.
			rt.setBossState("running");
			announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1));
			expect(followUpCount(rt, "boss"), "A is parked before the batch").toBe(1);
			barriers(rt).arm("boss", [a, b]);
			rt.setBossState("idle");
			announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1));
			expect(barriers(rt).has("boss"), "B keeps the barrier armed").toBe(true);
			options.options.deliverToBoss = () => false;
			const refused = rt.releaseWaitBarrier("boss", "timeout");
			expect(refused.hadBarrier, "the barrier really existed").toBe(true);
			expect(refused.delivered, "a refused release must not claim delivery").toBe(false);
			expect(pendingMarker(f.paths, a), "the notice is still owed after a refused release").toBeDefined();
			options.options.deliverToBoss = realSink;
			barriers(rt).arm("boss", [a, b]);
			announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1));
			const routed = rt.releaseWaitBarrier("boss", "timeout");
			expect(routed.delivered, "a real release reports delivery").toBe(true);
			expect(pendingMarker(f.paths, a), "the real release settles the marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("settle()'s synthetic closeout notice records its own routine urgency", () => {
	const f = harness("settle-urgent");
	try {
		const a = seedTask(f.paths, { taskId: "t-su-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-su-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-su-1");
		try {
			announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1));
			barriers(rt).arm("boss", [a, b]);
			announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1));
			const released = barriers(rt).settle(new Set([b]), "done");
			expect(released.length, "the acceptance closeout releases the batch").toBe(1);
			const synthetic = released[0]!.collected.find((item) => item.taskId === b);
			expect(synthetic?.urgent, "the synthetic closeout notice must record routine urgency").toBe(false);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("quiesce batch: each released barrier routes its own task id, not the first ended task's id", () => {
	// Red/green: `notifyWaitersTaskEnded` passed `items[0]!.taskId` to every barrier released by one quiesce batch. When boss's task and a
	// manager's task were stopped together, the manager's barrier receipt carried the boss task id into the follow-up/handover metadata.
	const f = harness("quiesce-multi-assigner");
	try {
		const a = seedTask(f.paths, { taskId: "t-qm-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-qm-b", target: "w2", assigner: "m1" }).taskId;
		const rt = f.make("sess-qm-1");
		try {
			markRunning(rt, "m1");
			barriers(rt).arm("m1", [b]);
			const internals = rt as unknown as {
				pending: Map<string, { taskId: string; target: string; assigner: string; cancellation: AbortController }>;
				tasks: {
					quiesceTasks(taskIds: ReadonlySet<string>): number;
					notifyStoppedTasks(items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>): void;
				};
			};
			internals.pending.set(a, { taskId: a, target: "w1", assigner: "boss", cancellation: new AbortController() });
			internals.pending.set(b, { taskId: b, target: "w2", assigner: "m1", cancellation: new AbortController() });
			expect(internals.tasks.quiesceTasks(new Set([a, b])), "both pending tasks were quiesced").toBe(2);
			internals.tasks.notifyStoppedTasks([
				{ taskId: a, target: "w1", assigner: "boss" },
				{ taskId: b, target: "w2", assigner: "m1" },
			]);
			const items = batchOf(rt, "m1", "queue");
			expect(items.length, `the released barrier must deliver one aggregate: ${JSON.stringify(items)}`).toBe(1);
			expect(items[0]!.taskId, "the barrier receipt must carry its own task id").toBe(b);
			expect(items[0]!.taskId, "items[0]'s boss task id must not label the manager's barrier").not.toBe(a);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

type AnnounceInternals = {
	announceToBoss(text: string, urgent: boolean, opts?: Record<string, unknown>): boolean;
};

const announceOf = (runtime: StewardRuntime): AnnounceInternals =>
	(runtime as unknown as { delivery: AnnounceInternals }).delivery;

const announcedDone = (taskId: string, version: number): Record<string, unknown> => ({
	taskId,
	receiptVersion: version,
	settlesTask: true,
	deferrable: true,
});

const batchOf = (runtime: StewardRuntime, owner: string, kind: "queue" | "steer") => {
	const internals = runtime as unknown as {
		followUpBatcher: { items(name: string): readonly Record<string, unknown>[] };
		steerBatcher: { items(name: string): readonly Record<string, unknown>[] };
	};
	return kind === "queue" ? internals.followUpBatcher.items(owner) : internals.steerBatcher.items(owner);
};

it("all-parked batch: the announce path reports not routed and keeps every marker until the parked copies flush", () => {
	// `deliverBarrierBatch` used to return `true` whenever the loop finished, even when every collected pair was parked and nothing left: the caller then
	// cleared the trigger's marker (and wrote its route) before the parked copy flushed, so a crash in that window lost both the body and the notice.
	const f = harness("all-parked");
	try {
		const a = seedTask(f.paths, { taskId: "t-ap-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-ap-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-ap-1");
		try {
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			rt.setBossState("running");
			// Both copies park in the in-memory boss batch before any barrier watches them.
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1))).toBe(false);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", false, announcedDone(b, 1))).toBe(false);
			expect(followUpCount(rt, "boss"), "both copies are parked").toBe(2);
			// A barrier covering both re-receives the same versions: nothing is fresh, so nothing may claim a routing.
			barriers(rt).arm("boss", [a, b]);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1)), "A's copy is still parked").toBe(false);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", false, announcedDone(b, 1)), "an all-parked batch delivered nothing").toBe(false);
			expect(f.bossMsgs.length, "no body left yet").toBe(0);
			expect(pendingMarker(f.paths, a), "A's marker waits for its parked copy").toBe(true);
			expect(pendingMarker(f.paths, b), "B's marker waits for its parked copy").toBe(true);
			// The parked copies flush: each body leaves once and each marker settles then, and only then.
			rt.setBossState("idle");
			expect(rt.flushFollowUps("boss")).toBe(true);
			const all = f.bossMsgs.join("\n");
			expect(all.split("A body").length - 1, `A body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("B body").length - 1, `B body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the parked copy settles A").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the parked copy settles B").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("parked trigger with a fresh sibling: both bodies leave once and settle at the sink that really took them", () => {
	// The trigger pair being parked used to fold or break the rest of the batch: the fresh sibling must still leave (here the queue merge takes the parked
	// copy along), every body appears once, and every marker settles at the sink that really accepted the payload.
	const f = harness("parked-trigger");
	try {
		const a = seedTask(f.paths, { taskId: "t-pt-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-pt-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-pt-1");
		try {
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			// Only B's copy parks first; A still has no copy anywhere.
			rt.setBossState("running");
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", false, announcedDone(b, 1))).toBe(false);
			expect(followUpCount(rt, "boss")).toBe(1);
			rt.setBossState("idle");
			barriers(rt).arm("boss", [a, b]);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1)), "A waits for its batch").toBe(false);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", false, announcedDone(b, 1)), "the trigger copy is parked, nothing to report").toBe(false);
			// A really left, and the queue merge took B's parked copy along: every body appears once and every marker settles at the sink that accepted it.
			const all = f.bossMsgs.join("\n");
			expect(all.split("A body").length - 1, `A body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("B body").length - 1, `B body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the fresh sibling settles its own marker").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the merged parked copy settles its marker too").toBeUndefined();
			expect(followUpCount(rt, "boss"), "the merge took the parked copy, nothing is left behind").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("merge of a parked v1 into v2: both markers and both routes settle, so no already-delivered v1 replay follows", () => {
	// `deliverBossDirect` merged the parked v1 copy into the v2 payload but settled only v2 (`markReceiptsDoneFor([item])`): the v1 pair never reached the
	// routing ledger, so a restart replayed a body that had already gone out.
	const f = harness("merge-versions");
	try {
		const a = seedTask(f.paths, { taskId: "t-mv-a", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-mv-1");
		try {
			markPending(rt, a, 1);
			rt.setBossState("running");
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A v1 body", false, announcedDone(a, 1))).toBe(false);
			expect(followUpCount(rt, "boss"), "v1 parks").toBe(1);
			markPending(rt, a, 2);
			rt.setBossState("idle");
			expect(announceOf(rt).announceToBoss("[deliver v2 from Alex] A v2 body", false, announcedDone(a, 2))).toBe(true);
			const all = f.bossMsgs.join("\n");
			expect(f.bossMsgs.length, `one merged payload: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("A v1 body").length - 1, "the merged v1 body went out exactly once").toBe(1);
			expect(all.split("A v2 body").length - 1).toBe(1);
			expect(pendingMarker(f.paths, a), "the current marker settles").toBeUndefined();
			const routes = JSON.parse(readFileSync(join(f.paths.root, "receipt-routes.json"), "utf8")) as {
				routes?: { taskId?: string; version?: number }[];
			};
			const versions = (routes.routes ?? []).filter((route) => route.taskId === a).map((route) => route.version).sort();
			expect(versions, `both versions are recorded as routed: ${JSON.stringify(routes)}`).toEqual([1, 2]);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("capacity failure inside a released batch: the parked copies merged into the next payload settle with it and nothing duplicates", () => {
	// A parked copy (A) plus two fresh copies: B is refused by capacity and refills, then C succeeds and its payload takes both A and B out. Settling only
	// the new item left A and B pending, so the next boot replayed bodies that had already gone out inside C's payload.
	const f = harness("capacity-merge");
	try {
		const a = seedTask(f.paths, { taskId: "t-cm-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-cm-b", target: "w2", assigner: "boss" }).taskId;
		const c = seedTask(f.paths, { taskId: "t-cm-c", target: "w1", assigner: "boss" }).taskId;
		const rt = f.make("sess-cm-1");
		const options = rt as unknown as { options: { deliverToBoss?: (text: string, mode?: string) => boolean } };
		try {
			markPending(rt, a, 1);
			markPending(rt, b, 1);
			markPending(rt, c, 1);
			// A parks while the boss is running and no barrier watches it yet.
			rt.setBossState("running");
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1))).toBe(false);
			expect(followUpCount(rt, "boss"), "A is parked").toBe(1);
			rt.setBossState("idle");
			const realSink = options.options.deliverToBoss;
			let refusals = 1;
			options.options.deliverToBoss = (text: string, mode?: string) =>
				(refusals-- > 0 ? false : (realSink?.(text, mode) ?? true));
			barriers(rt).arm("boss", [a, b, c]);
			// The parked copy of A is re-collected into the batch: it stays parked (its own copy owns the body) while B and C are fresh.
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1))).toBe(false);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", false, announcedDone(b, 1))).toBe(false);
			// B's first attempt is refused (it refills), then C really leaves and takes the refilled B (and the parked A) with it.
			expect(announceOf(rt).announceToBoss("[deliver v1 from Blake] C body", false, announcedDone(c, 1))).toBe(true);
			const all = f.bossMsgs.join("\n");
			expect(all.split("A body").length - 1, `A body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("B body").length - 1, `B body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(all.split("C body").length - 1, `C body exactly once: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
			expect(pendingMarker(f.paths, a), "the merged parked copy settles A").toBeUndefined();
			expect(pendingMarker(f.paths, b), "the merged refill settles B").toBeUndefined();
			expect(pendingMarker(f.paths, c), "C settles too").toBeUndefined();
			expect(followUpCount(rt, "boss"), "nothing was left behind in the buffer").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("per-item urgency: a routine receipt released by an urgent sibling is queued, never steered", () => {
	// Every item inherited the batch's `urgent` flag: an unrelated urgent receipt releasing the batch turned a routine closeout into a steer that interrupted
	// the boss's current turn.
	const f = harness("per-item-urgency");
	try {
		const a = seedTask(f.paths, { taskId: "t-pu-a", target: "w1", assigner: "boss" }).taskId;
		const b = seedTask(f.paths, { taskId: "t-pu-b", target: "w2", assigner: "boss" }).taskId;
		const rt = f.make("sess-pu-1");
		try {
			rt.setBossState("running");
			barriers(rt).arm("boss", [a, b]);
			expect(announceOf(rt).announceToBoss("[deliver v1 from Alex] A body", false, announcedDone(a, 1))).toBe(false);
			expect(steerCount(rt, "boss"), "the routine copy waits in the batch").toBe(0);
			// The urgent receipt breaks the batch: B steers, A must stay queued.
			expect(
				announceOf(rt).announceToBoss("[deliver v1 from Blake] B body", true, {
					...announcedDone(b, 1),
					deferrable: false,
				}),
			).toBe(false);
			const queued = batchOf(rt, "boss", "queue");
			const steered = batchOf(rt, "boss", "steer");
			expect(steered.some((item) => String(item.text ?? "").includes("B body")), `B steers: ${JSON.stringify(steered)}`).toBe(true);
			expect(queued.some((item) => String(item.text ?? "").includes("A body")), `A stays queued: ${JSON.stringify(queued)}`).toBe(true);
			expect(steered.some((item) => String(item.text ?? "").includes("A body")), "a routine receipt must never be steered").toBe(false);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- BUG-03: pending-notification migrations keep receipt markers and guards
it("BUG-03 site 1: manager follow-up drain keeps receiptVersion, receiptsDone and guard on the handover item", () => {
	const f = harness("bug03-site1");
	try {
		const rt = f.make("sess-bug03-1");
		try {
			const followUps = (
				rt as unknown as {
					followUpBatcher: {
						enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
					};
				}
			).followUpBatcher;
			const guard = { category: "deliver" as const, taskId: "t-a", emittedAt: 123 };
			const receiptsDone = [{ taskId: "t-a", version: 2 }];
			followUps.enqueue(
				"m1",
				{
					kind: "receipt",
					from: "Alex",
					taskId: "t-a",
					text: "A is done",
					receiptVersion: 2,
					receiptsDone,
					guard,
					department: "docs",
				},
				{ allowSteer: false },
			);
			const roster = (
				rt as unknown as {
					roster: { drainManagerFollowUpsToHandover(managerName: string, deptName: string): void };
				}
			).roster;
			roster.drainManagerFollowUpsToHandover("m1", "docs");
			const items = loadHandover(f.paths)?.departments.docs?.items ?? [];
			expect(items.length, "the drained follow-up must be persisted to the handover book").toBe(1);
			expect(items[0]!.receiptVersion).toBe(2);
			expect(items[0]!.receiptsDone).toEqual(receiptsDone);
			expect(items[0]!.guard).toEqual(guard);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("BUG-03 site 2: releasing a demoted manager's wait barrier keeps receiptVersion and guard in handover", () => {
	const f = harness("bug03-site2");
	try {
		const team = loadTeam(f.paths);
		hireMembers(team, f.paths, [{ name: "m2", codename: "Cy", role: "manager", department: "docs" }]);
		saveTeam(f.paths, team);
		const rt = f.make("sess-bug03-2");
		try {
			const guard = { category: "deliver" as const, taskId: "t-wb", emittedAt: 456 };
			barriers(rt).arm("m1", ["t-wb"]);
			const entry = barriers(rt).get("m1");
			expect(entry, "precondition: the previous manager holds an armed barrier").toBeDefined();
			entry!.collected.push({ from: "Alex", taskId: "t-wb", text: "barrier done", receiptVersion: 3, guard });
			const roster = (
				rt as unknown as {
					roster: {
						transferDepartmentTasks(
							disk: unknown,
							deptName: string,
							newManagerName: string,
							previousManager: string | undefined,
							transferredToNew: string[],
							transferredToSuperior: Array<{ taskId: string; to: string }>,
						): void;
					};
				}
			).roster;
			roster.transferDepartmentTasks(loadTeam(f.paths), "docs", "m2", "m1", [], []);
			const items = loadHandover(f.paths)?.departments.docs?.items ?? [];
			expect(items.length, "the released barrier receipt must land in the handover book").toBe(1);
			expect(items[0]!.receiptVersion).toBe(3);
			expect(items[0]!.guard).toEqual(guard);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

it("BUG-03 site 3: transferred follow-up drain keeps receiptVersion, receiptsDone and guard", () => {
	const f = harness("bug03-site3");
	try {
		const rt = f.make("sess-bug03-3");
		try {
			const followUps = (
				rt as unknown as {
					followUpBatcher: {
						enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
					};
				}
			).followUpBatcher;
			const guard = { category: "deliver" as const, taskId: "t-tx", emittedAt: 789 };
			const receiptsDone = [{ taskId: "t-tx", version: 1 }];
			followUps.enqueue(
				"m1",
				{
					kind: "receipt",
					from: "Alex",
					taskId: "t-tx",
					text: "tx done",
					receiptVersion: 1,
					receiptsDone,
					guard,
					department: "docs",
				},
				{ allowSteer: false },
			);
			const roster = (
				rt as unknown as {
					roster: {
						drainTransferredFollowUpsAndBarriers(
							deptName: string,
							transferred: ReadonlyArray<{ taskId: string; previousAssigner: string }>,
							skipWakeOwner?: string,
						): number;
					};
				}
			).roster;
			const drained = roster.drainTransferredFollowUpsAndBarriers("docs", [{ taskId: "t-tx", previousAssigner: "m1" }]);
			expect(drained).toBe(1);
			const items = loadHandover(f.paths)?.departments.docs?.items ?? [];
			expect(items.length, "the transferred follow-up must be persisted to the handover book").toBe(1);
			expect(items[0]!.receiptVersion).toBe(1);
			expect(items[0]!.receiptsDone).toEqual(receiptsDone);
			expect(items[0]!.guard).toEqual(guard);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- BUG-03 site 4: a transferred settle must release through the shared barrier path
const drainTransferredOf = (runtime: StewardRuntime) =>
	(
		runtime as unknown as {
			roster: {
				drainTransferredFollowUpsAndBarriers(
					deptName: string,
					transferred: ReadonlyArray<{ taskId: string; previousAssigner: string }>,
					skipWakeOwner?: string,
				): number;
			};
		}
	).roster.drainTransferredFollowUpsAndBarriers.bind((runtime as unknown as { roster: object }).roster);

it("BUG-03 site 4: a transferred wait-barrier release filters stale guards and settles the versioned markers it carried", async () => {
	const f = harness("bug03-site4");
	try {
		// The live receipt's guard stays valid (still pending_review at version 1); the stale one belongs to a task that already left pending_review.
		const live = seedTask(f.paths, {
			taskId: "t-t4-live",
			target: "w1",
			assigner: "m1",
			state: "pending_review",
			reportedDone: true,
			deliverablePath: join(f.dir, "live.md"),
			deliverableVersion: 1,
		}).taskId;
		const stale = seedTask(f.paths, {
			taskId: "t-t4-stale",
			target: "w2",
			assigner: "m1",
			deliverablePath: join(f.dir, "stale.md"),
			deliverableVersion: 1,
		}).taskId;
		const rt = f.make("sess-bug03-4");
		try {
			// Marked after start, exactly like a mid-run commit: a pre-seeded marker would trip the startup recovery sweep instead.
			markPending(rt, live, 1);
			markPending(rt, stale, 1);
			const guard = (taskId: string) => ({
				category: "deliver" as const,
				taskId,
				deliverableVersion: 1,
				reworkCount: 0,
				emittedAt: 1,
			});
			barriers(rt).arm("m1", [live, stale]);
			const entry = barriers(rt).get("m1");
			expect(entry, "precondition: the old assigner holds an armed barrier").toBeDefined();
			entry!.collected.push(
				{ from: "w1", taskId: live, department: "docs", text: "live body", receiptVersion: 1, guard: guard(live) },
				{ from: "w2", taskId: stale, department: "docs", text: "stale body", receiptVersion: 1, guard: guard(stale) },
			);
			drainTransferredOf(rt)("docs", [
				{ taskId: live, previousAssigner: "m1" },
				{ taskId: stale, previousAssigner: "m1" },
			]);
			expect(barriers(rt).has("m1"), "the settled barrier must be released").toBe(false);
			expect(pendingMarker(f.paths, stale), "a stale receipt must not leave its marker dangling").toBeUndefined();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.inserts.length, `the surviving receipt must reach the manager: ${JSON.stringify(f.inserts)}`).toBe(1);
			expect(f.inserts[0]!.name, "the release goes to the old assigner's sink").toBe("m1");
			expect(f.inserts[0]!.text, "the live body must ride the released batch").toContain("live body");
			expect(f.inserts[0]!.text, "the stale body must be filtered out, not re-announced").not.toContain("stale body");
			expect(pendingMarker(f.paths, live), "a receipt that really left settles its marker").toBeUndefined();
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- BUG-03 site 5: the skip gate suppresses the wake but never the marker settlement
it("BUG-03 site 5: skipping the org-change actor's own barrier release wakes nobody and still settles the carried markers", async () => {
	const f = harness("bug03-site5");
	try {
		const bossTask = seedTask(f.paths, {
			taskId: "t-t5-boss",
			target: "w1",
			assigner: "boss",
			deliverablePath: join(f.dir, "boss.md"),
			deliverableVersion: 1,
		}).taskId;
		const memberTask = seedTask(f.paths, {
			taskId: "t-t5-member",
			target: "w1",
			assigner: "m1",
			deliverablePath: join(f.dir, "member.md"),
			deliverableVersion: 1,
		}).taskId;
		const rt = f.make("sess-bug03-5");
		try {
			markPending(rt, bossTask, 1);
			markPending(rt, memberTask, 1);
			const drain = drainTransferredOf(rt);
			// The boss is the org-change actor and is not waiting: its released batch must not interrupt the current turn...
			barriers(rt).arm("boss", [bossTask]);
			barriers(rt).get("boss")!.collected.push({ from: "w1", taskId: bossTask, department: "docs", text: "boss body", receiptVersion: 1 });
			drain("docs", [{ taskId: bossTask, previousAssigner: "boss" }], "boss");
			expect(barriers(rt).has("boss"), "the settled barrier must still be released").toBe(false);
			expect(f.bossMsgs.length, `a non-waiting skipped actor must not be woken: ${JSON.stringify(f.bossMsgs)}`).toBe(0);
			expect(pendingMarker(f.paths, bossTask), "the suppressed batch's marker must settle, or a restart re-announces it").toBeUndefined();
			// ...and the same gate applied to a member: no wake, no dangling marker either.
			barriers(rt).arm("m1", [memberTask]);
			barriers(rt).get("m1")!.collected.push({ from: "w1", taskId: memberTask, department: "docs", text: "member body", receiptVersion: 1 });
			drain("docs", [{ taskId: memberTask, previousAssigner: "m1" }], "m1");
			expect(barriers(rt).has("m1")).toBe(false);
			expect(f.inserts.length, `a non-waiting skipped member must not be woken: ${JSON.stringify(f.inserts)}`).toBe(0);
			expect(pendingMarker(f.paths, memberTask), "the suppressed member batch must not leave a marker behind").toBeUndefined();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.inserts.length + f.bossMsgs.length, "nothing may leak out later either").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- BUG-11: preserveFollowUps refills by source with guard intact
it("BUG-11: preserveFollowUps refills failed items into their original batcher with the guard intact", () => {
	const f = harness("bug11-preserve");
	try {
		const rt = f.make("sess-bug11");
		try {
			const guard = { category: "system" as const, taskId: "t-pf", emittedAt: 55 };
			const steerBatches = (
				rt as unknown as {
					steerBatcher: {
						enqueue(owner: string, item: Record<string, unknown>): number;
						items(owner: string): readonly Record<string, unknown>[];
					};
				}
			).steerBatcher;
			const followUpBatches = (
				rt as unknown as {
					followUpBatcher: {
						enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
						items(owner: string): readonly Record<string, unknown>[];
					};
				}
			).followUpBatcher;
			steerBatches.enqueue("m1", { kind: "receipt", from: "Alex", taskId: "t-pf", text: "steer copy", guard });
			followUpBatches.enqueue(
				"m1",
				{ kind: "receipt", from: "Alex", taskId: "t-pf", text: "follow-up copy", guard },
				{ allowSteer: false },
			);
			// Make the handover book path a directory so every pushHandover throws and the refill path runs.
			mkdirSync(handoverFile(f.paths), { recursive: true });
			(rt as unknown as { roster: { preserveFollowUps(): void } }).roster.preserveFollowUps();
			const steers = steerBatches.items("m1");
			const followUps = followUpBatches.items("m1");
			expect(steers.map((item) => item.text), "a steer returns to steerBatcher").toEqual(["steer copy"]);
			expect(followUps.map((item) => item.text), "a regular follow-up returns to followUpBatcher").toEqual(["follow-up copy"]);
			expect(steers[0]?.guard).toEqual(guard);
			expect(followUps[0]?.guard).toEqual(guard);
		} finally {
			rmSync(handoverFile(f.paths), { recursive: true, force: true });
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- BUG-12: preserveFollowUps keeps >= threshold boss follow-ups buffered
it("BUG-12: preserveFollowUps keeps a full threshold of buffered boss follow-ups for takeBossBuffer", () => {
	const f = harness("bug12-boss-preserve");
	try {
		const rt = f.make("sess-bug12");
		try {
			const followUpBatches = (
				rt as unknown as {
					followUpBatcher: {
						enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
						count(owner: string): number;
					};
				}
			).followUpBatcher;
			const items = Array.from({ length: FOLLOWUP_STEER_THRESHOLD }, (_, i) => ({
				kind: "receipt",
				from: "Alex",
				text: `boss queued ${i}`,
				persistedId: `bug12-${i}`,
			}));
			for (const item of items) followUpBatches.enqueue("boss", item, { allowSteer: false });
			(rt as unknown as { roster: { preserveFollowUps(): void } }).roster.preserveFollowUps();
			expect(followUpBatches.count("boss"), "all buffered boss follow-ups must survive preserveFollowUps").toBe(items.length);
			const taken = rt.takeBossBuffer();
			expect(taken.map((item) => item.text)).toEqual(items.map((item) => item.text));
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- insert failure: an undelivered handover fallback must keep the receipt marker
it("deliver insert failure: a handover fallback that never reaches boss keeps the durable receipt marker for recovery", async () => {
	// Red/green: the insert failure callback ignored `queueHandover`'s false return (closing/stopped or a failed book write) and still cleared the
	// durable marker, so a restart had no way to recover the acceptance notice. A boss fallback that really left the process is the durable sink and
	// settles the marker instead; one parked in memory (here: a boss barrier still awaiting another target) must keep it for the next recovery.
	const f = harness("insert-handover-fail");
	try {
		const a = seedTask(f.paths, { taskId: "t-ihf-a", target: "w1", assigner: "m1" }).taskId;
		const rt = f.make("sess-ihf-1");
		try {
			// Make the handover book write fail so `queueHandover` falls back to boss after the insert rejects.
			mkdirSync(handoverFile(f.paths), { recursive: true });
			barriers(rt).arm("boss", [a, "t-ihf-other"]);
			rt.pool.insert = async () => {
				throw new Error("insert failed");
			};
			const res = await rt.handleMemberRpc("w1", { ...deliverPayload(a, "A is done"), requestId: "r-ihf-1" });
			expect(res.ok, res.text).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(f.bossMsgs.length, `the buffered fallback has not reached boss: ${JSON.stringify(f.bossMsgs)}`).toBe(0);
			expect(pendingMarker(f.paths, a), "a fallback that never reached boss must keep the receipt marker").toBe(true);
			rmSync(handoverFile(f.paths), { recursive: true, force: true });
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});

// ---------------------------------------------------------------- BUG-13: boss-direct member buffers survive preserveFollowUps + persistLeftoverMemberBuffers
it("BUG-13: a boss-direct member's buffered steer and follow-up are parked instead of lost on stop", () => {
	const f = harness("bug13-direct-preserve");
	try {
		const team = loadTeam(f.paths);
		hireMembers(team, f.paths, [{ name: "d1", codename: "Dana", role: "worker", department: "" }]);
		saveTeam(f.paths, team);
		const rt = f.make("sess-bug13");
		try {
			const guard = { category: "deliver" as const, taskId: "t-direct", emittedAt: 99 };
			const steerBatches = (
				rt as unknown as {
					steerBatcher: {
						enqueue(owner: string, item: Record<string, unknown>): number;
					};
				}
			).steerBatcher;
			const followUpBatches = (
				rt as unknown as {
					followUpBatcher: {
						enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
					};
				}
			).followUpBatcher;
			steerBatches.enqueue("d1", { kind: "receipt", from: "Alex", taskId: "t-direct", text: "direct steer", guard });
			followUpBatches.enqueue(
				"d1",
				{ kind: "receipt", from: "Alex", taskId: "t-direct", text: "direct follow-up", guard },
				{ allowSteer: false },
			);
			rt.stop();
			const deferredFile = join(f.paths.root, "deferred-followups.json");
			expect(existsSync(deferredFile), "the boss-direct member buffers are parked instead of dropped").toBe(true);
			const parsed = JSON.parse(readFileSync(deferredFile, "utf8")) as {
				entries: { owner: string; item: { text: string; guard?: unknown } }[];
			};
			const parked = parsed.entries.filter((entry) => entry.owner === "d1");
			expect(parked.map((entry) => entry.item.text), "both source batchers are reinserted in order").toEqual([
				"direct steer",
				"direct follow-up",
			]);
			expect(parked[0]?.item.guard).toEqual(guard);
			expect(parked[1]?.item.guard).toEqual(guard);
			const handoverDepartments = loadHandover(f.paths)?.departments ?? {};
			expect(Object.keys(handoverDepartments), "no handover book is created for a boss-direct member").not.toContain("");
		} finally {
			rt.stop();
		}
	} finally {
		f.dispose();
	}
});
