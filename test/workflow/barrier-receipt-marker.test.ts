import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, loadTeam, saveTeam, hireMembers } from "../../src/team/team.ts";
import { loadHandover } from "../../src/workflow/handover.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { WaitBarrierManager } from "../../src/workflow/wait-barrier.ts";

/** The barrier manager is private on the runtime; the test only reads/arms it, never relaxing production visibility for testability. */
const barriers = (runtime: StewardRuntime): WaitBarrierManager =>
	(runtime as unknown as { waitBarriers: WaitBarrierManager }).waitBarriers;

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
	make: (sessionId: string) => StewardRuntime;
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
	const make = (sessionId: string): StewardRuntime => {
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId,
			deliverToBoss: (text: string) => {
				bossMsgs.push(text);
			},
			idleCoalesceMs: 0,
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

const deliverPayload = (taskId: string, body: string, expectedVersion = 1) =>
	({ kind: "deliver" as const, generation: 1, taskId, fields: { summary: body }, body, expectedVersion });

const pendingMarker = (paths: ReturnType<typeof stewardPaths>, taskId: string) =>
	readTaskLedger(paths).get(taskId)?.deliverableReceiptPending;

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
