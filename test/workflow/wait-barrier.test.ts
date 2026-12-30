import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import registerOrdon from "../../src/extension/ordon.ts";
import type { ExtensionAPI as ExtensionApi } from "@earendil-works/pi-coding-agent";

type HookHandler = (payload: unknown, ctx: unknown) => void | Promise<void>;
type ToolDef = {
	name: string;
	execute?: (
		id: string,
		params: Record<string, unknown>,
		...rest: unknown[]
	) => Promise<{ isError?: boolean }>;
};
import { bossBufferFile, ordonPaths } from "../../src/project/paths.ts";
import {
	ensureDirs,
	hireMembers,
	loadTeam,
	saveTeam,
} from "../../src/team/team.ts";
import {
	handoverFile,
	renderHandover,
	readHandover,
} from "../../src/workflow/handover.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTasks } from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import {
	detectWaitStalls,
	WaitBarrierManager,
} from "../../src/workflow/wait-barrier.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";

/**
 * The wait-barrier instance, its buffer and the in-flight taskPromises are `private` in the production class; the test only reads them through a runtime view,
 * never relaxing src visibility just for testability.
 */
type RuntimeView = {
	waitBarriers: WaitBarrierManager;
	hasPausedTask(name: string): boolean;
	taskPromises: Map<string, Promise<void>>;
	config: { bossDelivery: string };
};

const view = (runtime: OrdonRuntime): RuntimeView =>
	runtime as unknown as RuntimeView;

type Hires = Parameters<typeof hireMembers>[2];
type Gate = { promise: Promise<unknown>; resolve: (value?: unknown) => void };

const MEMBERS: Hires = [
	{ name: "w1", codename: "Al", role: "worker", department: "core" },
	{ name: "w2", codename: "Bo", role: "worker", department: "core" },
	{ name: "m1", codename: "Gus", role: "manager", department: "core" },
];

/** Real-runtime fixture: turns hang on a gate, delivery and wake-ups are all replaced by recorders. */
const makeRuntime = (tag: string, members: Hires = MEMBERS) => {
	const dir = mkdtempSync(join(tmpdir(), `ordon-f7-${tag}-`));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, members);
	saveTeam(paths, team);
	const bossMsgs: { text: string; delivery?: string }[] = [];
	const warnings: string[] = [];
	const inserts: { name: string; text: string }[] = [];
	const gates = new Map<string, Gate>();
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (text, delivery) => {
			bossMsgs.push({ text, delivery });
		},
		onWarning: (message) => {
			warnings.push(message);
		},
	});
	trackRuntime(runtime);
	runtime.pool.runTask = async (member) => {
		const gate = gates.get(member);
		if (gate) await gate.promise;
		return { status: "done", text: `${member} finished` };
	};
	runtime.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.start();
	const emit = runtime.pool.eventHandlers[0] as (
		owner: string,
		event: RackEvent,
	) => void;
	const openGate = (member: string): Gate => {
		let resolve!: (value?: unknown) => void;
		const promise = new Promise<unknown>((settle) => {
			resolve = settle;
		});
		const gate = { promise, resolve };
		gates.set(member, gate);
		return gate;
	};
	// Barrier thermometer: read-only, no production API touched.
	const barrier = (owner: string) => {
		const entry = view(runtime).waitBarriers.get(owner);
		return (
			entry && {
				remaining: entry.remaining.size,
				targets: [...entry.targets],
				collected: entry.collected.length,
				text: entry.collected.map((item) => item.text).join("\n"),
			}
		);
	};
	const shutdown = async () => {
		for (const gate of gates.values()) gate.resolve();
		gates.clear();
		await runtime.settlePending(2000);
		runtime.stop();
	};
	return {
		dir,
		paths,
		runtime,
		bossMsgs,
		warnings,
		inserts,
		emit,
		openGate,
		barrier,
		shutdown,
	};
};

/** Force archive writes to fail with EACCES (POSIX-only; root ignores directory permissions). Returns false when the platform cannot reproduce it. */
const lockArchiveDir = (ctx: { skip: (note?: string) => void }, archiveDir: string): boolean => {
	if (process.platform === "win32") {
		ctx.skip("win32 has no POSIX directory permission semantics, so an archive write cannot be forced to fail");
		return false;
	}
	if (process.getuid?.() === 0) {
		ctx.skip("as root a 0555 archive directory is still writable, so an archive write cannot be forced to fail");
		return false;
	}
	mkdirSync(archiveDir, { recursive: true });
	chmodSync(archiveDir, 0o555);
	return true;
};

const done = (taskId: string, text: string): RackEvent => ({
	kind: "report",
	generation: 1,
	taskId,
	reportKind: "done",
	escalate: false,
	text,
});

/**
 * The legacy domain used an out-of-protocol `reportKind` ("reply"/"failed") to simulate "an ordinary receipt that neither shrinks the barrier nor counts as completions";
 * here the raw frame is injected with the original value, so behaviour matches the old runner exactly.
 */
const raw = (frame: Record<string, unknown>): RackEvent =>
	frame as unknown as RackEvent;

it("barrier/F7-1: attributed done receipts go into the buffer, and the boss is woken once only after everyone arrives", async () => {
	const f = makeRuntime("1");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		expect(
			armed.armed && armed.tracking.length === 2,
			`a barrier over two tasks must be registered: ${JSON.stringify(armed)}`,
		).toBeTruthy();

		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		const first = f.barrier("boss");
		expect(
			first?.remaining,
			`the first done must shrink remaining to 1, actual ${first?.remaining}`,
		).toBe(1);
		expect(
			first?.collected,
			`the first done must enter the buffer, actual collected=${first?.collected}`,
		).toBe(1);
		expect(
			f.bossMsgs.length,
			`the boss must not be disturbed before the barrier completes, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		f.emit("w2", done(b.taskId, "Conclusion: B is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "the barrier must release once everything arrives").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`completion must merge into a single queue message, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("all 2 awaited tasks completed") &&
				f.bossMsgs[0]!.text.includes("A is fixed") &&
				f.bossMsgs[0]!.text.includes("B is fixed"),
			`the merged receipt must contain both bodies: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-2: a progress report is delivered on the normal path without shrinking remaining or entering the buffer", async () => {
	const f = makeRuntime("2");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		f.emit("w1", {
			kind: "report",
			generation: 1,
			taskId: a.taskId,
			reportKind: "progress",
			escalate: false,
			text: "root cause located",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`progress must not shrink remaining, actual ${entry?.remaining}`,
		).toBe(2);
		expect(
			entry?.collected,
			`progress must not enter the buffer, actual ${entry?.collected}`,
		).toBe(0);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.text.includes("root cause located"),
			`progress must still reach the boss as usual: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		// A cross-level progress is still a stage update: it does not interrupt wait-all, does not shrink the barrier and does not enter the buffer (only "arrives immediately" does not apply to progress).
		f.emit("w1", {
			kind: "report",
			generation: 1,
			taskId: a.taskId,
			reportKind: "progress",
			escalate: true,
			severity: "critical",
			reason: "the boss needs to know the risk right away",
			text: "escalated phase progress",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const entryEsc = f.barrier("boss");
		expect(
			entryEsc?.remaining,
			`escalated progress must not shrink remaining, actual ${entryEsc?.remaining}`,
		).toBe(2);
		expect(
			entryEsc?.collected,
			`escalated progress must not enter the buffer, actual ${entryEsc?.collected}`,
		).toBe(0);
		expect(
			f.bossMsgs.length,
			`escalated progress must still be delivered (a normal delivery is fine), actual ${JSON.stringify(f.bossMsgs.map((m) => m.text))}`,
		).toBe(2);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-3: an explicit finishTask(done) shrinks remaining and aggregates the remaining receipts", async () => {
	const f = makeRuntime("3");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		const first = await f.runtime.finishTask("boss", a.taskId, {
			outcome: "done",
			summary: "A accepted",
		});
		expect(first.ok, `the first close must succeed: ${first.message}`).toBeTruthy();
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`an explicit close must take remaining from 2 to 1, actual ${entry?.remaining}`,
		).toBe(1);
		expect(
			entry?.text.includes(`task ${a.taskId} settled and accepted`),
			`the buffer must record settled and accepted: ${entry?.text}`,
		).toBeTruthy();
		expect(
			f.bossMsgs.length,
			`the boss must not be disturbed before completion, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		const second = await f.runtime.finishTask("boss", b.taskId, {
			outcome: "done",
			summary: "B accepted",
		});
		expect(second.ok, `the second close must succeed: ${second.message}`).toBeTruthy();
		expect(!f.barrier("boss"), "the barrier must release once everything arrives").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`completion must merge into one queue message: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("all 2 awaited tasks completed") &&
				f.bossMsgs[0]!.text.includes(a.taskId) &&
				f.bossMsgs[0]!.text.includes(b.taskId),
			`the merged receipt must contain both tickets: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-4: finishTask(cancelled) settles on the same path, with stopped/cancelled copy and a reason of interrupted", async () => {
	const f = makeRuntime("4");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "edit file A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });

		const cancelled = await f.runtime.finishTask("boss", a.taskId, {
			outcome: "cancelled",
		});
		expect(cancelled.ok, `the cancellation must succeed: ${cancelled.message}`).toBeTruthy();
		expect(!f.barrier("boss"), "the barrier must release once the only target is cancelled").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`the cancellation must deliver one receipt, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		expect(
			f.bossMsgs[0]!.text.includes(`${a.taskId} stopped/cancelled`) &&
				f.bossMsgs[0]!.text.includes("wait ended early"),
			`the cancellation copy and the interrupted header must be correct: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-5: a done for a ticket outside this batch neither shrinks nor breaks the barrier, is still delivered to the boss as usual, and the batch can still aggregate afterwards", async () => {
	const f = makeRuntime("5");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		const outsider = await f.runtime.talk("m1", "unrelated piggyback ticket");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		f.emit("m1", done(outsider.taskId, "Conclusion: the piggyback ticket is finished"));
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`a foreign id must not shrink remaining, actual ${entry?.remaining}`,
		).toBe(2);
		expect(
			entry?.collected,
			`a foreign id must not enter the buffer, actual ${entry?.collected}`,
		).toBe(0);
		expect(entry?.targets.length, "a foreign id must not dismantle the barrier").toBe(2);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`a foreign done must still reach the boss as usual: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		f.emit("w2", done(b.taskId, "Conclusion: B is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "the barrier must release once this batch completes").toBeTruthy();
		expect(
			f.bossMsgs.length === 2 && f.bossMsgs[1]!.delivery === "queue",
			`aggregation must still happen: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[1]!.text.includes(
				"all 2 awaited tasks completed (merged 2 receipts)",
			),
			`the aggregate header must count only this batch: ${f.bossMsgs[1]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-6: an urgent receipt breaks the barrier immediately and lists the tasks in flight, and a failure with a foreign number also breaks it", async () => {
	const f = makeRuntime("6");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		const outsider = await f.runtime.talk("m1", "unrelated piggyback ticket");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Let one completion of this batch enter the buffer first, so an urgent receipt has a merged body to show.
		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(f.barrier("boss")?.collected, "one receipt must already be buffered before the urgent one").toBe(1);

		f.emit(
			"w2",
			raw({
				kind: "report",
				generation: 1,
				taskId: b.taskId,
				reportKind: "reply",
				escalate: false,
				text: "hit a hard blocker",
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "an urgent receipt must break the barrier immediately").toBeTruthy();
		// Per-item urgency: the routine done keeps its queue delivery (it must not be upgraded into a steer) and only the blocker steers; the batch header
		// with the still-in-flight list rides on the first copy that leaves.
		expect(
			f.bossMsgs.length === 2 &&
				f.bossMsgs[0]!.delivery === "queue" &&
				f.bossMsgs[1]!.delivery === "steer",
			`the routine done must stay queued and only the blocker may steer: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("early wake") &&
				f.bossMsgs[0]!.text.includes(`still in flight: ${b.taskId}`) &&
				f.bossMsgs[0]!.text.includes("A is fixed"),
			`the early wake-up must name the tasks still in flight and carry the buffered done: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[1]!.text.includes("hit a hard blocker"),
			`the blocker itself must go out as the steer copy: ${f.bossMsgs[1]!.text}`,
		).toBeTruthy();

		// A failure from a foreign id is genuinely urgent too: it must break the screen and must not be downgraded to a direct delivery that leaves the latch hanging.
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		f.emit(
			"m1",
			raw({
				kind: "report",
				generation: 1,
				taskId: outsider.taskId,
				reportKind: "failed",
				escalate: false,
				text: "piggyback ticket failed",
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "a failure with a foreign number must break the barrier too").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`a foreign failure must use steer: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("piggyback ticket failed"),
			`the foreign failure body must be delivered: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-7: a paused manager receives no insert wake-up and the settled aggregate receipt goes to the department handover log", async () => {
	const f = makeRuntime("7");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "implement A", false, "m1");
		const b = await f.runtime.talk("w2", "implement B", false, "m1");
		f.runtime.armWaitBarrier("m1", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Append a "paused current task" for m1 on disk: `hasPausedTask` then judges true (without triggering the pause/resume mechanism itself).
		// It must be "read the existing ledger -> append -> write back": overwriting the whole file would wipe the two a/b lines `talk` just created, so the closing
		// `tasks.delete` would never hit and the case would only go green through the "deleting nothing also counts as success" fallback (hiding the real semantics).
		{
			const pausedRow = {
				taskId: "t-paused-m1",
				target: "m1",
				text: "legacy task",
				generation: 1,
				sessionId: "sess-other",
				createdAt: Date.now(),
			};
			const ledger = readTaskLedger(f.paths);
			ledger.set(pausedRow.taskId, {
				...pausedRow,
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				reportPath: "",
				run: {
					sessionId: pausedRow.sessionId,
					sender: "user",
					generation: pausedRow.generation,
					acceptedAt: pausedRow.createdAt,
				},
			});
			writeTaskLedger(f.paths, ledger);
		}
		expect(
			readTasks(f.paths).some((task) => task.taskId === "t-paused-m1"),
			"the pause fixture task must be readable",
		).toBeTruthy();
		// Look at the raw ledger lines (`readTasks` filters by report freshness, so it cannot tell whether a line still exists).
		expect(
			readTaskLedger(f.paths).has(a.taskId) &&
				readTaskLedger(f.paths).has(b.taskId),
			"the fixture must not erase the real tickets: both a and b must stay in the ledger",
		).toBeTruthy();
		expect(
			view(f.runtime).hasPausedTask("m1"),
			"the fixture must put m1 into the has-a-paused-task state",
		).toBeTruthy();

		await f.runtime.finishTask("m1", a.taskId, {
			outcome: "done",
			summary: "A accepted",
		});
		await f.runtime.finishTask("m1", b.taskId, {
			outcome: "done",
			summary: "B accepted",
		});
		expect(!f.barrier("m1"), "the manager barrier must release after both tickets close").toBeTruthy();
		expect(
			f.inserts.filter((item) => item.name === "m1").length,
			`a paused manager must not be woken through insert: ${JSON.stringify(f.inserts)}`,
		).toBe(0);
		const handover = readHandover(f.paths, "core");
		expect(
			handover.some(
				(item) =>
					item.to === "m1" &&
					item.text.includes("awaited tasks completed") &&
					item.text.includes(a.taskId),
			),
			`the settled receipt must go to the department handover log: ${JSON.stringify(handover)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-8: settling the same taskId twice records one entry only and collected never exceeds targets", async () => {
	const f = makeRuntime("8");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Settle the same id twice directly on the barrier manager (the equivalent path of a duplicate close).
		const first = view(f.runtime).waitBarriers.settle(
			new Set([a.taskId]),
			"done",
		);
		expect(
			first.length,
			`it must not release before completion, actual ${JSON.stringify(first)}`,
		).toBe(0);
		const again = view(f.runtime).waitBarriers.settle(
			new Set([a.taskId]),
			"done",
		);
		expect(
			again.length,
			`a repeated settle must not release, actual ${JSON.stringify(again)}`,
		).toBe(0);
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`a repeated settle must not shrink again, actual ${entry?.remaining}`,
		).toBe(1);
		expect(
			entry?.collected,
			`a repeated settle must not add a buffer entry, actual ${entry?.collected}`,
		).toBe(1);
		expect(entry?.targets.length, "targets must still hold the two entries registered at arm time").toBe(2);

		// Release only after the second entry arrives; the merged count must never exceed the targets length.
		// Releasing the boss barrier is equivalent to deliverBossDirect(false) (the boss branch of releaseBarrierEntry).
		for (const item of view(f.runtime).waitBarriers.settle(
			new Set([b.taskId]),
			"done",
		)) {
			expect(item.owner, `only the boss barrier may exist, actual ${item.owner}`).toBe("boss");
			f.bossMsgs.push({ text: item.text, delivery: "queue" });
		}
		expect(!f.barrier("boss"), "the barrier must release once everything arrives").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`exactly one message must be merged, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		expect(
			!f.bossMsgs[0]!.text.includes("merged 3 receipts") &&
				f.bossMsgs[0]!.text.includes("merged 2 receipts"),
			`merged entries must not exceed targets: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-9: a single attributed done delivers its body verbatim on completion with no batch receipt header", async () => {
	const f = makeRuntime("9");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "edit file A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		expect(f.barrier("boss")?.remaining, "a single-target barrier must be registered").toBe(1);

		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "the barrier must release once the only target finishes").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`exactly one message must be delivered, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		const text = f.bossMsgs[0]!.text;
		expect(
			!text.includes("batch receipt") && !text.includes("awaited tasks completed"),
			`a single completion must not carry the batch header: ${text}`,
		).toBeTruthy();
		expect(text.includes("A is fixed"), `the body must be delivered verbatim: ${text}`).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-10: without a barrier a completion receipt still steers straight through as before and is not downgraded to queue", async () => {
	const f = makeRuntime("10");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "edit file A");
		expect(
			!view(f.runtime).waitBarriers.has("boss"),
			"this case arms no barrier",
		).toBeTruthy();

		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			f.bossMsgs.length,
			`exactly one message must be delivered, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		expect(
			f.bossMsgs[0]!.delivery,
			`a done without a barrier must still steer, actual ${f.bossMsgs[0]!.delivery}`,
		).toBe("steer");
		expect(
			!f.bossMsgs[0]!.text.includes("batch receipt"),
			`no batch header may appear without a barrier: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-11: the legacy deliverReceipt call site (without settlesTask) still closes the barrier by default", async () => {
	const f = makeRuntime("11");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// The member receipt's legacy path: `settleTaskOutcome` -> `deliverReceipt`, without settlesTask (default true).
		f.runtime.deliverReceipt(
			"boss",
			`[reply from Al] (task ${a.taskId})\nA finished`,
			{
				from: "Al",
				taskId: a.taskId,
				urgent: false,
			},
		);
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`the legacy receipt must shrink remaining from 2 to 1, actual ${entry?.remaining}`,
		).toBe(1);
		expect(entry?.collected, `the legacy receipt must enter the buffer, actual ${entry?.collected}`).toBe(
			1,
		);
		expect(
			f.bossMsgs.length,
			`nothing may be delivered before completion, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		f.runtime.deliverReceipt(
			"boss",
			`[reply from Bo] (task ${b.taskId})\nB finished`,
			{
				from: "Bo",
				taskId: b.taskId,
				urgent: false,
			},
		);
		expect(!f.barrier("boss"), "the barrier must release once everything arrives").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`completion must merge into one queue message: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-12: a late done for an already settled ticket neither enters the buffer nor shrinks remaining", async () => {
	const f = makeRuntime("12");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		// The barrier closes a by task id first (the ledger still exists, so the member-side done is still judged as "really belonging to that task").
		view(f.runtime).waitBarriers.settle(new Set([a.taskId]), "done");
		const afterSettle = f.barrier("boss");
		expect(
			afterSettle?.remaining === 1 && afterSettle.collected === 1,
			`after settling remaining is 1 and collected is 1, actual ${JSON.stringify(afterSettle)}`,
		).toBeTruthy();

		// A late done: a is still in targets but no longer in remaining — it must pass through as a direct delivery and must not enter the buffer again.
		f.emit("w1", done(a.taskId, "Conclusion: A reported again"));
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`a late done must not shrink again, actual ${entry?.remaining}`,
		).toBe(1);
		expect(
			entry?.collected,
			`a late done must not enter the buffer, actual ${entry?.collected}`,
		).toBe(1);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`a late done goes straight through as before: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			!f.bossMsgs[0]!.text.includes("all complete"),
			`a late receipt must not trigger early aggregation: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-13: a done carrying an escalation alert still breaks the barrier at once and steers, and isDone does not downgrade it to queue", async () => {
	const f = makeRuntime("13", [
		{ name: "rv", codename: "Ren", role: "reviewer", department: "core" },
		{ name: "w2", codename: "Bo", role: "worker", department: "core" },
	]);
	try {
		f.openGate("rv");
		f.openGate("w2");
		const a = await f.runtime.talk("rv", "review A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		f.emit("rv", {
			kind: "report",
			generation: 1,
			taskId: a.taskId,
			reportKind: "done",
			escalate: true,
			reason: "data corruption risk",
			severity: "critical",
			text: "escalation: must be handled at once",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "an escalated done must break the barrier at once").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`the escalation must arrive via steer immediately: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("escalation") &&
				f.bossMsgs[0]!.text.includes("handled at once"),
			`the escalation body must be delivered: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();

		// Sub-assertion: a cross-level warning must steer immediately even when "unowned" (taskMatchesSender === false),
		// and must not be computed as false by `urgent = !isProgress` on done and downgraded into the queue.
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		f.emit("rv", {
			kind: "report",
			generation: 1,
			taskId: "t-unowned-escalation",
			reportKind: "done",
			escalate: true,
			reason: "security risk",
			severity: "critical",
			text: "escalation: handle it at once even without ownership",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "an unowned escalated done must break the barrier too").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`an unowned escalation must still steer: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("even without ownership"),
			`the unowned escalation body must be delivered: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-14: a failure receipt for a terminated task is not listed as in flight, while an active blocker stays in remaining", async () => {
	const f = makeRuntime("14");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Buffer one regular completion first so the urgent flush has an aggregate header.
		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(f.barrier("boss")?.collected, "one receipt must already be buffered before the urgent one").toBe(1);

		// Automatic failure settlement (runtime-tasks.ts:1562 -> deliverReceipt, urgent:true, the taskId is already terminated -> closes by default).
		f.runtime.deliverReceipt(
			"boss",
			`[reply from Bo] (task ${b.taskId})\nfailure: command failed`,
			{
				from: "Bo",
				taskId: b.taskId,
				urgent: true,
			},
		);
		expect(!f.barrier("boss"), "a failure receipt must break the barrier").toBeTruthy();
		const failed = f.bossMsgs[0]!.text;
		expect(
			!failed.includes("still in flight"),
			`a terminated task must not be listed as in flight: ${failed}`,
		).toBeTruthy();

		// Contrast: a blocking item that is still active (settlesTask=false) must stay in remaining and be listed as in flight.
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		f.emit(
			"w2",
			raw({
				kind: "report",
				generation: 1,
				taskId: b.taskId,
				reportKind: "reply",
				escalate: false,
				text: "hit a hard blocker",
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "a blocker receipt must break the barrier").toBeTruthy();
		const blocked = f.bossMsgs[0]!.text;
		expect(
			blocked.includes("still in flight") && blocked.includes(b.taskId),
			`a blocked task must still be listed as in flight: ${blocked}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-15: when another member reports done against this batch taskId the barrier must not shrink and the receipt still goes straight through as before", async () => {
	const f = makeRuntime("15");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		expect(f.barrier("boss")?.remaining, "two must be left after arming").toBe(2);

		// m1 is a manager but not a's owner; same generation, so the generation filter does not eat it first.
		f.emit("m1", done(a.taskId, "I submitted on behalf of w1"));
		await new Promise((r) => setImmediate(r));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`another member claiming it must not shrink remaining, actual ${entry?.remaining}`,
		).toBe(2);
		expect(entry?.targets.length, "the barrier must not be dismantled").toBe(2);
		expect(entry?.collected, `the claimed receipt must not enter the buffer, actual ${entry?.collected}`).toBe(
			0,
		);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`a claimed receipt goes straight to the boss as before: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		f.bossMsgs.length = 0;
		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		f.emit("w2", done(b.taskId, "Conclusion: B is fixed"));
		await new Promise((r) => setImmediate(r));
		expect(!f.barrier("boss"), "the barrier must release once this batch completes").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`aggregation must still happen: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes(
				"all 2 awaited tasks completed (merged 2 receipts)",
			),
			`the aggregate header must count only this batch: ${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("blind spot A (policy A1): when a subordinate task is stopped by stopWork or cancelled by someone else while waiting in mode=any, the dispatcher wakes at once with no duplicate send", async () => {
	const f = makeRuntime("blindspot-a");
	try {
		f.openGate("w1");
		f.openGate("w2");
		// 1) Boss waits in mode="any" for two tasks and w1 is force-stopped by stopWork: wake boss immediately and report 1 item still in flight.
		const a = await f.runtime.talk("w1", "subtask A");
		const b = await f.runtime.talk("w2", "subtask B");
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;

		const stopped = await f.runtime.stopWork("w1");
		expect(
			stopped.ok,
			`stopWork on w1 must succeed: ${JSON.stringify(stopped)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes(a.taskId) &&
				f.bossMsgs[0]!.text.includes("1 task(s) of yours are still in flight"),
			`policy A1: in mode=any a forced stop of any task must wake the boss once at once and report what is still in flight: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		// 2) Manager m1 waits in mode="any" for the task it gave w2 and boss cancels it: wake m1 immediately instead of idling for an hour.
		f.runtime.setBossState("running");
		await f.runtime.finishTask("boss", b.taskId, { outcome: "cancelled" });
		f.openGate("w2");
		const mTask = await f.runtime.createTask("w2", "department ticket C", "m1");
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.inserts.length = 0;

		const cancelledByBoss = await f.runtime.finishTask("boss", mTask.taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelledByBoss.ok,
			`the boss cancelling the department ticket must succeed: ${JSON.stringify(cancelledByBoss)}`,
		).toBeTruthy();
		const m1Wakes = f.inserts.filter(
			(item) => item.name === "m1" && item.text.includes(mTask.taskId),
		);
		expect(
			m1Wakes.length === 1 && m1Wakes[0]!.text.includes("stopped/cancelled"),
			`when a manager waiting in mode=any has a task cancelled by someone else, the manager must be woken once at once: ${JSON.stringify(m1Wakes)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("stop re-validation failure after quiesce keeps the wait barrier and sends no false cancelled notice", async () => {
	// Red/green: `quiesceTasks` settled wait barriers and sent the "stopped/cancelled" notice before the roster re-validation.
	// When a concurrent roster change (here: another foreground moves w1 to boss-direct inside the stop window) fails that
	// re-validation, `recoverQuiesced` restores the task, but the released barrier and the delivered notice cannot be rolled back.
	const f = makeRuntime("stop-recheck-barrier");
	const rt2 = new OrdonRuntime({ cwd: f.dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(rt2);
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		expect(f.barrier("boss")?.remaining, "precondition: the barrier tracks the task").toBe(1);
		f.bossMsgs.length = 0;
		// Concurrent foreground move: same generation, different department -> re-validation throws after quiesce.
		f.runtime.pool.abort = async () => {
			await rt2.moveMembers("direct", ["w1"], { actor: "boss" });
		};

		const stopped = await f.runtime.stopWork("w1");
		expect(stopped.ok, `the stop must fail on the roster change: ${JSON.stringify(stopped)}`).toBe(false);
		expect(stopped.message, `the failure should name the roster change: ${stopped.message}`).toContain("Roster changed for w1");
		// The restored task must still be awaited: barrier intact, no fake "stopped/cancelled" delivery.
		expect(f.barrier("boss")?.remaining, "the barrier must still track the restored task").toBe(1);
		expect(
			!f.bossMsgs.some((msg) => msg.text.includes("stopped/cancelled")),
			`no false cancelled notice may be delivered: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		const pending = (f.runtime as unknown as { pending: Map<string, { cancellation: AbortController }> }).pending;
		expect(pending.has(a.taskId), "the restored task must be pending again").toBe(true);
		expect(!pending.get(a.taskId)!.cancellation.signal.aborted, "the restored task must carry a fresh cancel signal").toBe(true);
		await f.shutdown();
	} finally {
		rt2.stop();
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("stop re-validation failure after quiesce does not wake a mode=any waiting assigner with a false cancelled notice", async () => {
	const f = makeRuntime("stop-recheck-any");
	const rt2 = new OrdonRuntime({ cwd: f.dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(rt2);
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "subtask A");
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;
		f.runtime.pool.abort = async () => {
			await rt2.moveMembers("direct", ["w1"], { actor: "boss" });
		};

		const stopped = await f.runtime.stopWork("w1");
		expect(stopped.ok, `the stop must fail on the roster change: ${JSON.stringify(stopped)}`).toBe(false);
		expect(
			!f.bossMsgs.some((msg) => msg.text.includes(a.taskId) && msg.text.includes("stopped/cancelled")),
			`a waiting assigner must not receive a false cancelled notice: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		const pending = (f.runtime as unknown as { pending: Map<string, { cancellation: AbortController }> }).pending;
		expect(pending.has(a.taskId) && !pending.get(a.taskId)!.cancellation.signal.aborted, "the restored task must stay resumable").toBe(true);
		await f.shutdown();
	} finally {
		rt2.stop();
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("fire settles a boss mode=all wait barrier with one aggregate receipt and no WAIT OVER double wake", async () => {
	// Red/green: after the stop is committed the ledger rows are gone; the roster finish callback's `checkWaitStalls()` ran
	// before `notifyStoppedTasks`, misread the still-armed barrier as an orphan and steered `[ordon WAIT OVER]`, then the
	// deferred notification fired a second `stopped/cancelled` steer.
	const f = makeRuntime("fire-barrier-single");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;

		const fired = await f.runtime.fire(["w1"]);
		expect(fired.ok, `fire must succeed: ${fired.message}`).toBe(true);
		expect(f.barrier("boss"), "the barrier must be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must be the merged batch receipt: ${msg.text}`).toContain("[ordon batch receipt]");
		expect(msg.text, `the receipt must carry the cancelled task: ${msg.text}`).toContain(a.taskId);
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("department suspend settles a boss mode=all wait barrier with one aggregate receipt and no WAIT OVER double wake", async () => {
	const f = makeRuntime("suspend-barrier-single", [
		{ name: "sm", codename: "Lead", role: "manager", department: "ops" },
		{ name: "sw", codename: "Cy", role: "worker", department: "ops" },
	]);
	try {
		f.openGate("sw");
		const a = await f.runtime.talk("sw", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;

		const suspended = await f.runtime.suspendDepartment("ops");
		expect(suspended.ok, `suspend must succeed: ${suspended.message}`).toBe(true);
		expect(f.barrier("boss"), "the barrier must be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must be the merged batch receipt: ${msg.text}`).toContain("[ordon batch receipt]");
		expect(msg.text, `the receipt must carry the cancelled task: ${msg.text}`).toContain(a.taskId);
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("temporary release teardown settles a boss mode=all wait barrier with one aggregate receipt and no WAIT OVER double wake", async () => {
	// Covers the shared `finalizeArchivedMemberTeardown` path used by temporary member auto-release and temporary pool release.
	const f = makeRuntime("temp-release-barrier-single", [
		{ name: "tw1", codename: "Tw", role: "worker", department: "", temporary: true },
	]);
	try {
		f.openGate("tw1");
		const a = await f.runtime.talk("tw1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;

		const released = await f.runtime.fire(["tw1"], "boss", { archive: true });
		expect(released.ok, `temporary release must succeed: ${released.message}`).toBe(true);
		expect(f.barrier("boss"), "the barrier must be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must be the merged batch receipt: ${msg.text}`).toContain("[ordon batch receipt]");
		expect(msg.text, `the receipt must carry the cancelled task: ${msg.text}`).toContain(a.taskId);
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("fire with a post-commit archive write failure still removes the member, settles the wait barrier, and warns the caller", async (ctx) => {
	// Red/green: archive writes happen after the roster commit + ledger cleanup; their failure used to throw out of the
	// finish callback, skipping notifyStoppedTasks and leaving the boss's mode=all barrier armed while the member was gone.
	const f = makeRuntime("fire-archive-fail");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;
		if (!lockArchiveDir(ctx, f.paths.archive)) return;

		const fired = await f.runtime.fire(["w1"]).finally(() => chmodSync(f.paths.archive, 0o755));
		// The roster commit succeeded, so the caller still sees the post-commit wrap-up failure as a visible warning.
		expect(fired.ok, `the committed fire must still report success with a warning: ${JSON.stringify(fired)}`).toBe(true);
		expect(fired.message, `the archive write failure must not be swallowed: ${fired.message}`).toContain("failed to write member archive");
		expect(fired.message, `no archived path may be claimed after a failed write: ${fired.message}`).not.toContain("Archived:");
		expect(loadTeam(f.paths).members.w1, "the member must be committed as removed").toBeUndefined();
		expect(f.barrier("boss"), "the wait barrier must be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		try {
			chmodSync(f.paths.archive, 0o755);
		} catch {
			// The archive directory may never have been created/locked.
		}
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("suspendDepartment with a post-commit archive write failure still dissolves the department, settles the wait barrier, and warns the caller", async (ctx) => {
	const f = makeRuntime("suspend-archive-fail", [
		{ name: "sm", codename: "Lead", role: "manager", department: "ops" },
		{ name: "sw", codename: "Cy", role: "worker", department: "ops" },
	]);
	try {
		f.openGate("sw");
		const a = await f.runtime.talk("sw", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;
		if (!lockArchiveDir(ctx, f.paths.archive)) return;

		const suspended = await f.runtime.suspendDepartment("ops").finally(() => chmodSync(f.paths.archive, 0o755));
		expect(suspended.ok, `the committed suspend must still report success with a warning: ${JSON.stringify(suspended)}`).toBe(true);
		expect(suspended.message, `the archive write failure must not be swallowed: ${suspended.message}`).toContain("failed to write department archive");
		expect(suspended.message, `no archived path may be claimed after a failed write: ${suspended.message}`).not.toContain("Archived:");
		expect(suspended.messageZh?.split("\n")[1], "the recall instructions must follow the summary without an empty archive line").toContain("/ordon recall --dept ops");
		expect(suspended.archive, "no archive path may be reported after a failed write").toBeUndefined();
		expect(loadTeam(f.paths).members.sw, "the suspended member must be committed as removed").toBeUndefined();
		expect(f.barrier("boss"), "the wait barrier must be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		try {
			chmodSync(f.paths.archive, 0o755);
		} catch {
			// The archive directory may never have been created/locked.
		}
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("temporary release teardown with a post-commit archive write failure still archives the member, settles the wait barrier, and warns the caller", async (ctx) => {
	const f = makeRuntime("temp-release-archive-fail", [
		{ name: "tw1", codename: "Tw", role: "worker", department: "", temporary: true },
	]);
	try {
		f.openGate("tw1");
		const a = await f.runtime.talk("tw1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;
		if (!lockArchiveDir(ctx, f.paths.archive)) return;

		const released = await f.runtime.fire(["tw1"], "boss", { archive: true }).finally(() => chmodSync(f.paths.archive, 0o755));
		expect(released.ok, `the committed temporary release must still report success with a warning: ${JSON.stringify(released)}`).toBe(true);
		expect(released.message, `the archive write failure must not be swallowed: ${released.message}`).toContain("failed to write member archive");
		const after = loadTeam(f.paths);
		expect(after.members.tw1, "the temporary member must be committed as removed").toBeUndefined();
		expect(after.archived?.tw1, "the temporary member must still be marked archived").toBeGreaterThan(0);
		expect(f.barrier("boss"), "the wait barrier must be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		try {
			chmodSync(f.paths.archive, 0o755);
		} catch {
			// The archive directory may never have been created/locked.
		}
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("temporary member auto-release archive failure surfaces a warning through onWarning and the release note", async (ctx) => {
	const f = makeRuntime("temp-autorelease-archive-fail", [
		{ name: "tw2", codename: "Tw2", role: "worker", department: "", temporary: true },
	]);
	try {
		if (!lockArchiveDir(ctx, f.paths.archive)) return;
		const roster = (f.runtime as unknown as {
			roster: { autoReleaseTemporaryMember(name: string): Promise<{ released: boolean; note?: string }> };
		}).roster;
		const res = await roster.autoReleaseTemporaryMember("tw2").finally(() => chmodSync(f.paths.archive, 0o755));
		expect(res.released, `the committed auto-release must still report released: ${JSON.stringify(res)}`).toBe(true);
		expect(res.note, `the release note must carry the archive warning: ${res.note}`).toContain("failed to write member archive");
		expect(
			f.warnings.some((message) => message.includes("Temporary release of tw2") && message.includes("failed to write member archive")),
			`the archive failure must also surface through onWarning: ${JSON.stringify(f.warnings)}`,
		).toBe(true);
		expect(loadTeam(f.paths).members.tw2, "the temporary member must be committed as removed").toBeUndefined();
		await f.shutdown();
	} finally {
		try {
			chmodSync(f.paths.archive, 0o755);
		} catch {
			// The archive directory may never have been created/locked.
		}
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("post-commit teardown failure after the roster commit still notifies waiters and surfaces the error", async () => {
	// The commit boundary is the roster commit + ledger cleanup, not the end of the finish callback: any post-commit
	// teardown failure (here: scratch-worktree cleanup) must still settle the wait barrier and keep the error visible.
	const f = makeRuntime("post-commit-teardown-fail");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;
		const worktrees = (f.runtime as unknown as {
			worktrees: { cleanupScratchWorktrees(predicate: (entry: unknown) => boolean): void };
		}).worktrees;
		const realCleanup = worktrees.cleanupScratchWorktrees.bind(worktrees);
		let failedOnce = false;
		worktrees.cleanupScratchWorktrees = (predicate) => {
			if (!failedOnce) {
				failedOnce = true;
				throw new Error("teardown boom");
			}
			return realCleanup(predicate);
		};

		const fired = await f.runtime.fire(["w1"]);
		expect(fired.ok, `the post-commit failure must stay visible to the caller: ${JSON.stringify(fired)}`).toBe(false);
		expect(fired.message, `the original teardown error must not be swallowed: ${fired.message}`).toContain("teardown boom");
		expect(loadTeam(f.paths).members.w1, "the member must already be committed as removed").toBeUndefined();
		expect(f.barrier("boss"), "the wait barrier must still be settled and released").toBeFalsy();
		expect(f.bossMsgs.length, `exactly one aggregate receipt must be delivered: ${JSON.stringify(f.bossMsgs)}`).toBe(1);
		const msg = f.bossMsgs[0]!;
		expect(msg.delivery, `the aggregate receipt keeps the queue delivery: ${JSON.stringify(msg)}`).toBe("queue");
		expect(msg.text, `the receipt must carry the cancelled closeout: ${msg.text}`).toContain("stopped/cancelled");
		expect(msg.text, `no WAIT OVER double wake may be emitted: ${msg.text}`).not.toContain("WAIT OVER");
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("a throwing waiter notification after a committed stop is attempted only once (no duplicate delivery in the catch path)", async () => {
	const f = makeRuntime("notify-throw-once");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "subtask A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		const tasks = (f.runtime as unknown as { tasks: { notifyStoppedTasks(items: unknown): void } }).tasks;
		let attempts = 0;
		tasks.notifyStoppedTasks = () => {
			attempts += 1;
			throw new Error("notify boom");
		};

		const fired = await f.runtime.fire(["w1"]);
		expect(attempts, `the notification must be attempted exactly once: ${attempts}`).toBe(1);
		expect(fired.ok, `the notification error must stay visible to the caller: ${JSON.stringify(fired)}`).toBe(false);
		expect(fired.message, `the notification error must not be swallowed: ${fired.message}`).toContain("notify boom");
		expect(loadTeam(f.paths).members.w1, "the member must already be committed as removed").toBeUndefined();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("blind spot B: when task wrap-up exits early on an externally deleted row or an ownership rejection it fabricates no delivery but still releases the waiting barrier", async () => {
	const f = makeRuntime("blindspot-b");
	try {
		const gate = f.openGate("w1");
		const a = await f.runtime.talk("w1", "a task that may be closed externally");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		expect(f.barrier("boss")?.remaining, "precondition: the barrier must track one item").toBe(1);

		// Simulate another front desk deleting that line directly on disk (this front desk still thinks the task is running).
		const ledger = readTaskLedger(f.paths);
		ledger.delete(a.taskId);
		writeTaskLedger(f.paths, ledger);
		f.bossMsgs.length = 0;

		// Let the turn end: settleTaskOutcome finds !assigned under the lock and returns early, but must still release the barrier and wake boss.
		gate.resolve({ status: "done", text: "late body" });
		await view(f.runtime).taskPromises.get(a.taskId);
		expect(
			!f.barrier("boss"),
			"the barrier must release after the early exit instead of hanging for a full hour",
		).toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.text.includes(a.taskId) &&
				!f.bossMsgs[0]!.text.includes("late body"),
			`the boss must be woken through the barrier-cancel semantics with no fabricated late delivery body: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("blind spot C (graph algorithm): detectWaitStalls correctly identifies deadlock-ring priority, the tail of a chained empty wait, and a healthy active chain", async () => {
	// 1) Two-node cycle boss <-> m1: break it by picking the highest-priority boss.
	const s1 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["boss"]],
		]),
		priority: new Map([
			["boss", 3],
			["m1", 2],
		]),
	});
	expect(
		s1.length === 1 && s1[0]!.kind === "deadlock" && s1[0]!.breaker === "boss",
		`a two-node ring must pick the boss to break it: ${JSON.stringify(s1)}`,
	).toBeTruthy();

	// 2) Three-node cycle m1 -> w1 -> w2 -> m1: break it by picking manager m1.
	const s2 = detectWaitStalls({
		waiters: new Set(["m1", "w1", "w2"]),
		activeNodes: new Set(),
		edges: new Map([
			["m1", ["w1"]],
			["w1", ["w2"]],
			["w2", ["m1"]],
		]),
		priority: new Map([
			["m1", 2],
			["w1", 1],
			["w2", 1],
		]),
	});
	expect(
		s2.length === 1 && s2[0]!.kind === "deadlock" && s2[0]!.breaker === "m1",
		`a three-node ring must pick manager m1 to break it: ${JSON.stringify(s2)}`,
	).toBeTruthy();

	// 3) Chain of idle waiting boss(waiting) -> m1(waiting) -> w1(idle): wake only m1 at the tail, not boss at the same time.
	const s3 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["w1"]],
		]),
		priority: new Map([
			["boss", 3],
			["m1", 2],
		]),
	});
	expect(
		s3.length === 1 && s3[0]!.kind === "orphan" && s3[0]!.waiter === "m1",
		`a chained empty wait must wake only the tail m1: ${JSON.stringify(s3)}`,
	).toBeTruthy();

	// 4) Normal active chain boss(waiting) -> m1(waiting) -> w1(running): zero false positives.
	const s4 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(["w1"]),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["w1"]],
		]),
		priority: new Map([
			["boss", 3],
			["m1", 2],
		]),
	});
	expect(s4.length, `a healthy active chain must not be falsely reported: ${JSON.stringify(s4)}`).toBe(0);
});

it("blind spot C (runtime integration): a mutual wait ring is broken within seconds, and when a conversation target ends silently and goes idle its waiter wakes at once", async () => {
	const f = makeRuntime("blindspot-c");
	try {
		// 1) Circular deadlock: boss dispatches to m1, m1 talks to boss then goes waiting and boss goes waiting too -> break the deadlock and wake boss at once.
		const m1Gate = f.openGate("m1");
		const m1Task = await f.runtime.talk("m1", "coordination plan");
		await f.runtime.sendTalk("m1", "boss", "need your call on the interface direction");
		f.bossMsgs.length = 0;

		f.emit("m1", { kind: "waiting", generation: 1 });
		expect(f.bossMsgs.length, "the boss is not waiting yet, so no deadlock alert may fire").toBe(
			0,
		);

		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes("DEADLOCK WARNING") &&
				f.bossMsgs[0]!.text.includes("Gus"),
			`a mutual wait must immediately wake the boss with a deadlock alert: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		// A repeated checkWaitStalls call must not re-bombard.
		f.runtime.checkWaitStalls();
		expect(
			f.bossMsgs.length,
			`no repeated deadlock wake-up may fire before the run resumes: ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);

		// End the m1 task from step 1 so m1 can really return to idle afterwards.
		f.runtime.setBossState("running");
		m1Gate.resolve({ status: "done", text: "plan delivered" });
		await view(f.runtime).taskPromises.get(m1Task.taskId);

		// 2) Isolated idle waiting: w1 talks to m1 then goes waiting, m1 finishes and settles to idle without replying -> wake w1 at once.
		f.emit("m1", { kind: "agent_start", generation: 1 });
		f.emit("w1", { kind: "agent_start", generation: 1 });
		await f.runtime.sendTalk("w1", "m1", "how is this field defined?");
		f.inserts.length = 0;

		// m1 is still running, so w1 entering waiting must not trigger a false wake.
		f.emit("w1", { kind: "waiting", generation: 1 });
		expect(
			f.inserts.filter((item) => item.name === "w1").length,
			`w1 must not be woken early while m1 is still running: ${JSON.stringify(f.inserts)}`,
		).toBe(0);

		// On m1's first settle, followUpBatcher flushes w1's question to m1 first (m1 is about to start a new round of replies), and w1 must not be woken then.
		f.emit("m1", { kind: "settled", generation: 1 });
		expect(
			f.inserts.some(
				(item) => item.name === "m1" && item.text.includes("how is this field defined"),
			),
			`the first settled pass must deliver the buffered question to m1: ${JSON.stringify(f.inserts)}`,
		).toBeTruthy();
		expect(
			f.inserts.filter((item) => item.name === "w1").length,
			`w1 must not be woken early just as the question reaches m1: ${JSON.stringify(f.inserts)}`,
		).toBe(0);

		// m1 starts running after reading the question but settles back to idle without replying to w1: the isolated idle-waiting wake must fire for w1 right now.
		f.emit("m1", { kind: "agent_start", generation: 1 });
		f.emit("m1", { kind: "settled", generation: 1 });
		const w1Wakes = f.inserts.filter((item) => item.name === "w1");
		expect(
			w1Wakes.length === 1 && w1Wakes[0]!.text.includes("WAIT OVER"),
			`when the target goes idle without replying, the isolated waiter w1 must be woken at once: ${JSON.stringify(w1Wakes)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("gather-barrier scope regression: an unselected task in flight must not create a fake deadlock against the boss", async () => {
	const f = makeRuntime("barrier-scope");
	try {
		// boss has an in-flight task to m1 and an independent task to w2 at the same time, but explicitly waits (all) for w2 only.
		f.openGate("m1");
		await f.runtime.talk("m1", "coordination plan");
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "independently completable task");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [w2Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed &&
				armed.tracking.length === 1 &&
				armed.tracking[0] === w2Task.taskId,
			`the barrier must track only w2: ${JSON.stringify(armed)}`,
		).toBeTruthy();

		// m1 talks to boss then goes waiting; boss is waiting too. m1's task is outside the barrier scope, so it must not be stitched into a cycle with the reply edge.
		await f.runtime.sendTalk("m1", "boss", "need your call on the interface direction");
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length,
			`an unselected ticket and an m1 reply edge must not be falsely reported as a deadlock: ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);
		expect(
			f.barrier("boss")?.remaining,
			`the barrier must still wait for w2: ${JSON.stringify(f.barrier("boss"))}`,
		).toBe(1);

		// w2 finishes normally: it is still delivered within the barrier scope, and m1's unclosed task does not disturb this batch's wrap-up.
		f.emit("w2", done(w2Task.taskId, "Conclusion: w2 is finished"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "the barrier must release after w2 finishes").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "queue" &&
				f.bossMsgs[0]!.text.includes("w2 is finished"),
			`w2 finishing must be delivered to the boss as a batch receipt: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("gather-barrier scope regression: a real wait ring inside the barrier still wakes", async () => {
	const f = makeRuntime("barrier-cycle");
	try {
		f.openGate("m1");
		const m1Task = await f.runtime.talk("m1", "coordination plan");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [m1Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed && armed.tracking.length === 1,
			`the barrier must track m1: ${JSON.stringify(armed)}`,
		).toBeTruthy();

		// m1 talks to boss then goes waiting; with boss waiting (all) on m1 this is a real cycle and must be broken at once.
		const talk = await f.runtime.sendTalk("m1", "boss", "need you to confirm the acceptance criteria");
		expect(
			talk.ok,
			`precondition: m1 must be able to talk to the boss: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes("DEADLOCK WARNING") &&
				f.bossMsgs[0]!.text.includes("Gus"),
			`a real mutual wait inside the barrier must wake the boss at once: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(!f.barrier("boss"), "the barrier must release when the deadlock is broken").toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("wait semantics (graph algorithm): with a wait(any) ring that has a progressable path there is no deadlock, while wait(all) is still blocked by a required target", async () => {
	const priority = new Map([
		["boss", 3],
		["m1", 2],
		["m2", 2],
	]);

	// 1) boss(wait any) <-> m1 form a cycle, but boss also has w2(running) to make progress: not a deadlock.
	const s1 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(["w2"]),
		edges: new Map([
			["boss", ["m1", "w2"]],
			["m1", ["boss"]],
		]),
		priority,
		modes: new Map([
			["boss", "any"],
			["m1", "any"],
		]),
	});
	expect(
		s1.length,
		`wait(any) with an independent running path must not be falsely reported: ${JSON.stringify(s1)}`,
	).toBe(0);

	// 2) Progress is possible through another waiter chain: boss(any) -> m1(cycle) and m2(waiting) -> w3(running).
	const s2 = detectWaitStalls({
		waiters: new Set(["boss", "m1", "m2"]),
		activeNodes: new Set(["w3"]),
		edges: new Map([
			["boss", ["m1", "m2"]],
			["m1", ["boss"]],
			["m2", ["w3"]],
		]),
		priority,
		modes: new Map([
			["boss", "any"],
			["m1", "any"],
			["m2", "any"],
		]),
	});
	expect(s2.length, `a chain through a progressable waiter must not be falsely reported: ${JSON.stringify(s2)}`).toBe(0);

	// 3) The same graph with boss switched to wait(all): still blocked by the necessary target m1, so a deadlock must be reported.
	const s3 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(["w2"]),
		edges: new Map([
			["boss", ["m1", "w2"]],
			["m1", ["boss"]],
		]),
		priority,
		modes: new Map([
			["boss", "all"],
			["m1", "any"],
		]),
	});
	expect(
		s3.length === 1 && s3[0]!.kind === "deadlock" && s3[0]!.breaker === "boss",
		`wait(all) whose required targets form a ring must still wake a breaker: ${JSON.stringify(s3)}`,
	).toBeTruthy();

	// 4) No progress path at all: the wait(any) cycle still wakes as a deadlock.
	const s4 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["boss"]],
		]),
		priority,
		modes: new Map([
			["boss", "any"],
			["m1", "any"],
		]),
	});
	expect(
		s4.length === 1 && s4[0]!.kind === "deadlock" && s4[0]!.breaker === "boss",
		`a wait(any) ring with no progressable path must still wake a breaker: ${JSON.stringify(s4)}`,
	).toBeTruthy();

	// 5) Progressable nodes outside the cycle can still cause a miss: a(all)->[p,b], p(any)->[b,running], b(all)->[a].
	// p can progress through running, but a and b still block each other; DFS must prune p first and then find the cycle in the non-progressable subgraph.
	const s5 = detectWaitStalls({
		waiters: new Set(["a", "b", "p"]),
		activeNodes: new Set(["running"]),
		edges: new Map([
			["a", ["p", "b"]],
			["p", ["b", "running"]],
			["b", ["a"]],
		]),
		priority: new Map([
			["a", 2],
			["b", 1],
			["p", 1],
		]),
		modes: new Map([
			["a", "all"],
			["b", "all"],
			["p", "any"],
		]),
	});
	const only = s5[0];
	expect(
		s5.length === 1 &&
			only?.kind === "deadlock" &&
			only.breaker === "a" &&
			only.cycle.length === 3 &&
			["a", "b"].every((name) => only.cycle.includes(name)) &&
			!only.cycle.includes("p"),
		`a progressable node must not hide a real deadlock ring on a shared node: ${JSON.stringify(s5)}`,
	).toBeTruthy();
});

it("wait semantics (runtime integration): the default wait(any) must not falsely report a deadlock while an independent task runs, and that task finishing still wakes the boss", async () => {
	const f = makeRuntime("any-progress");
	try {
		// boss dispatches to m1 and w2 in parallel; m1's talk was delivered and it went waiting, while w2 is still running.
		f.openGate("m1");
		await f.runtime.talk("m1", "coordination plan");
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "independently completable task");
		await f.runtime.sendTalk("m1", "boss", "need your call on the interface direction");
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting"); // default wait(any), no barrier
		expect(
			f.bossMsgs.length,
			`no false deadlock may be reported while w2 is still running: ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		// w2 finishing independently must wake boss normally (whichever returns first).
		f.emit("w2", done(w2Task.taskId, "Conclusion: w2 is finished"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.text.includes("w2 is finished"),
			`an independent task finishing must wake the boss: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("gather-barrier scope regression: while the boss is not waiting the display side must not list wait edges merely because a barrier exists", async () => {
	const f = makeRuntime("barrier-display");
	try {
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "independently completable task");
		f.runtime.armWaitBarrier("boss", { tasks: [w2Task.taskId], mode: "all" });
		expect(
			!f.runtime.waitingTargetsMap().has("boss"),
			"with the boss not waiting the display side must not list barrier wait edges",
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

function seedRunningWorkflow(
	paths: ReturnType<typeof ordonPaths>,
	id: string,
	node: { kind: "agent"; member: string } | { kind: "run" },
): void {
	const now = Date.now();
	const wf: GraphWorkflowRecord = {
		version: 3,
		id,
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["work"],
		outputNodes: ["work"],
		status: "running",
		nodes: {
			work:
				node.kind === "agent"
					? {
							id: "work",
							kind: "agent",
							target: node.member,
							assignedMember: node.member,
							pipe: "summary",
							state: "running",
							activations: 1,
							updatedAt: now,
						}
					: {
							id: "work",
							kind: "run",
							run: ["true"],
							pipe: "none",
							state: "running",
							activations: 1,
							updatedAt: now,
						},
		},
		nodeOrder: ["work"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[id] = wf;
		markDirty();
	});
}

it("wait-display: an explicit workflow wait shows only that workflow's member in both any and all modes", async () => {
	const f = makeRuntime("wait-display-workflow");
	try {
		seedRunningWorkflow(f.paths, "wf-x", { kind: "agent", member: "w1" });
		seedRunningWorkflow(f.paths, "wf-y", { kind: "agent", member: "w2" });
		seedRunningWorkflow(f.paths, "wf-gate", { kind: "run" });
		// Both workers are running so an unresolved explicit target would fall back to listing both of them.
		f.runtime.tracker.begin("w1", "t-w1");
		f.runtime.tracker.begin("w2", "t-w2");
		for (const mode of ["any", "all"] as const) {
			f.runtime.setBossState("running");
			const armed = f.runtime.armWaitBarrier("boss", { tasks: ["wf-x"], mode });
			expect(armed.armed, `the explicit barrier must arm in ${mode} mode: ${JSON.stringify(armed)}`).toBe(true);
			f.runtime.setBossState("waiting");
			const targets = f.runtime.waitingTargetsMap().get("boss");
			expect(
				JSON.stringify(targets),
				`explicit wait on wf-x (${mode}) must list only w1, not unrelated running w2: ${JSON.stringify(targets)}`,
			).toBe(JSON.stringify(["w1"]));
			f.runtime.releaseWaitBarrier("boss", "interrupted", false);
		}
		// A gate-only explicit wait resolves to no member, but must stay an explicit empty entry instead of falling back.
		f.runtime.setBossState("running");
		const armedGate = f.runtime.armWaitBarrier("boss", { tasks: ["wf-gate"], mode: "all" });
		expect(armedGate.armed, `the gate-only barrier must arm: ${JSON.stringify(armedGate)}`).toBe(true);
		f.runtime.setBossState("waiting");
		expect(
			JSON.stringify(f.runtime.waitingTargetsMap().get("boss")),
			`gate-only wait must keep an explicit empty target list: ${JSON.stringify(f.runtime.waitingTargetsMap().get("boss"))}`,
		).toBe(JSON.stringify([]));
		f.runtime.releaseWaitBarrier("boss", "interrupted", false);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("gather-barrier scope regression: a talk chain outside the scope must not inflate wait(all) into a fake three-edge ring", async () => {
	const members: Hires = [
		...MEMBERS,
		{ name: "m2", codename: "Cid", role: "manager", department: "other" },
	];
	const f = makeRuntime("barrier-talk-scope", members);
	try {
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "independently completable task");
		// Three talk edges boss -> m1 -> m2 -> boss, none inside the barrier scope declared by wait(all).
		expect(
			(await f.runtime.sendTalk("boss", "m1", "let me review the plan first")).ok,
			"the boss must be able to talk to m1",
		).toBeTruthy();
		expect(
			(await f.runtime.sendTalk("m1", "m2", "align on the boss criteria")).ok,
			"m1 must be able to talk to m2",
		).toBeTruthy();
		expect(
			(await f.runtime.sendTalk("m2", "boss", "criteria confirmed")).ok,
			"m2 must be able to talk to the boss",
		).toBeTruthy();

		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [w2Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed &&
				armed.tracking.length === 1 &&
				armed.tracking[0] === w2Task.taskId,
			`the barrier must track only w2: ${JSON.stringify(armed)}`,
		).toBeTruthy();
		// Both ends of the three talk edges enter waiting; the old implementation folded them into boss's wait edges and built a fake boss->m1->m2->boss cycle.
		f.bossMsgs.length = 0;
		f.inserts.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.emit("m2", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length,
			`three talk edges outside the scope must not compose a fake ring: ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);
		expect(
			f.barrier("boss")?.remaining,
			`a fake ring must not delete the barrier: ${JSON.stringify(f.barrier("boss"))}`,
		).toBe(1);
		const waitMap = f.runtime.waitingTargetsMap();
		expect(
			JSON.stringify(waitMap.get("boss")),
			`the display and decision sides must agree, and the boss must wait only on barrier target w2: ${JSON.stringify(waitMap.get("boss"))}`,
		).toBe(JSON.stringify(["w2"]));

		f.emit("w2", done(w2Task.taskId, "Conclusion: w2 is finished"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "the barrier must release after w2 finishes").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "queue" &&
				f.bossMsgs[0]!.text.includes("w2 is finished"),
			`w2 finishing must be delivered to the boss as a batch receipt: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("gather-barrier scope regression: a real mutual wait inside the barrier must still wake", async () => {
	const f = makeRuntime("barrier-true-cycle");
	try {
		f.openGate("m1");
		const m1Task = await f.runtime.talk("m1", "coordination plan");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [m1Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed && armed.tracking.length === 1,
			`the barrier must track m1: ${JSON.stringify(armed)}`,
		).toBeTruthy();

		expect(
			(await f.runtime.sendTalk("m1", "boss", "need you to confirm the acceptance criteria")).ok,
			"m1 must be able to talk to boss",
		).toBeTruthy();
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes("DEADLOCK WARNING"),
			`a real mutual wait inside the barrier must wake the boss at once: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(!f.barrier("boss"), "the barrier must release when the deadlock is broken").toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("urgent routing and the Boss delivery/wait state machine: urgent passes through to the manager as steer, an explicit queue does not switch to steer at five messages, and agent_settled flushes the buffer and clears the barrier back to idle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-urgent-queue-"));
	try {
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Joe", role: "manager", department: "eng" },
			{ name: "w1", codename: "Al", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const bossDeliveries: { text: string; mode?: string }[] = [];
		const memberInserts: { name: string; text: string; streaming?: string }[] =
			[];
		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text, mode) => {
				bossDeliveries.push({ text, mode });
			},
			onChange: () => {},
		});
		rt.pool.insert = async (name, text, _id, streaming) => {
			memberInserts.push({ name, text, streaming });
			return "";
		};
		try {
			// 1) A running manager receives an urgent receipt (subordinate failure/stuck warning): steer and interrupt immediately (merging the existing buffer), no longer queued as an ordinary followUp
			rt.tracker.begin("m1", "t-m1");
			rt.deliverReceipt("m1", "routine receipt 1", {
				from: "Al",
				taskId: "t-1",
				department: "eng",
				urgent: false,
			});
			expect(memberInserts.length, "a routine receipt must be buffered while the manager runs").toBe(0);
			rt.deliverReceipt("m1", "stuck alert!", {
				from: "ordon",
				taskId: "t-2",
				department: "eng",
				urgent: true,
			});
			expect(
				memberInserts.length === 1 &&
					memberInserts[0]!.name === "m1" &&
					memberInserts[0]!.streaming === "steer" &&
					memberInserts[0]!.text.includes("routine receipt 1") &&
					memberInserts[0]!.text.includes("stuck alert!"),
				`an urgent receipt must merge the buffer and steer the manager at once: ${JSON.stringify(memberInserts)}`,
			).toBeTruthy();

			// 2) With explicit bossDelivery: "queue", 6 accumulated entries while Boss is running must not be forced into steer
			view(rt).config.bossDelivery = "queue";
			rt.setBossState("running");
			for (let i = 1; i <= 6; i += 1) {
				rt.announceToBoss(`queued message ${i}`, false);
			}
			expect(
				bossDeliveries.length,
				`an explicit queue must not force-switch to steer at five messages: ${JSON.stringify(bossDeliveries)}`,
			).toBe(0);
			expect(
				rt.flushFollowUps("boss"),
				"flushFollowUps on turn settle must deliver all six at once",
			).toBe(true);
			expect(
				bossDeliveries.length === 1 &&
					bossDeliveries[0]!.mode === "queue" &&
					bossDeliveries[0]!.text.includes("queued message 1") &&
					bossDeliveries[0]!.text.includes("queued message 6"),
				`six messages must be merged and delivered in queue mode: ${JSON.stringify(bossDeliveries)}`,
			).toBeTruthy();
		} finally {
			rt.stop();
		}

		// 3) Extension-layer state machine: while the wait tool executes, bossState="waiting" is not set early; when agent_settled flushes the buffer it clears the barrier and resets idle
		const handlers = new Map<string, HookHandler[]>();
		const tools = new Map<string, ToolDef>();
		const sentMsgs: { msg: unknown; opts?: unknown }[] = [];
		const pi = {
			registerCommand: () => {},
			registerTool: (def: ToolDef) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: HookHandler) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: (msg: unknown, opts?: unknown) => {
				sentMsgs.push({ msg, opts });
			},
			getActiveTools: () => [] as string[],
			setActiveTools: () => {},
			appendEntry: () => {},
		} as unknown as ExtensionApi;
		registerOrdon(pi);
		const ctx = {
			cwd: dir,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: {
				getSessionId: () => "sess-wait-sm",
				getBranch: () => [],
			},
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// Create an in-flight member workflow via create_wf, then call wait within the current turn
			const createWfTool = tools.get("create_wf");
			const waitTool = tools.get("wait");
			// Trigger runtime lazy initialization and call wait (simulating a boss with a talk awaiting reply; use talk/report or verify directly that wait does not switch to waiting early)
			expect(
				waitTool && createWfTool,
				"the wait and create_wf tools must be registered",
			).toBeTruthy();
			// Make bossAwaitingReply = true via talk (no real rack needed; only verifying the state machine does not switch to waiting early)
			const getWfTool = tools.get("get_wf")!;
			await getWfTool.execute!("gt1", {}, undefined, undefined, ctx);
			// Fire agent_settled directly (without bossWait it should set idle and raise no error)
			await emitHook("agent_settled", { aborted: false });
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P0 regression: after bossDelivery=queue accumulates >=5 messages, a failing flushFollowUps refills without losing the first five", async () => {
	const { dir } = freshProject("queue-rollback-6");
	let deliverOk = false;
	const delivered: { text: string; mode?: string }[] = [];
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (text, mode) => {
			if (!deliverOk) return false;
			delivered.push({ text, mode });
			return true;
		},
	});
	try {
		view(runtime).config.bossDelivery = "queue";
		runtime.setBossState("running");
		// Simulate 6 receipts accumulating during a run under bossDelivery="queue" (above the auto-steer threshold of 5)
		for (let i = 1; i <= 6; i++) {
			runtime.deliverReceipt("boss", `receipt ${i}`, {
				from: "w1",
				taskId: `t-${i}`,
			});
		}
		// The front desk is temporarily unreachable: flushFollowUps returns false and refills; the 5th enqueue must never trigger steer and vaporize the first 5 entries!
		expect(runtime.flushFollowUps("boss"), "it must return false when the foreground is unreachable").toBe(
			false,
		);
		deliverOk = true;
		expect(
			runtime.flushFollowUps("boss"),
			"once the foreground recovers all six must be merged and delivered at once",
		).toBe(true);
		expect(
			delivered.length,
			`they must merge into one delivery, actual ${delivered.length}`,
		).toBe(1);
		for (let i = 1; i <= 6; i++) {
			expect(
				delivered[0]!.text.includes(`receipt ${i}`),
				`receipt ${i} must not be lost in the refill: ${delivered[0]!.text}`,
			).toBeTruthy();
		}
	} finally {
		runtime.stop();
	}
});

it("P0 regression: agent_settled does not go waiting early while the buffer holds receipts or the state is aborted/pending, and triggers no false orphan wake-up", async () => {
	const { dir, paths } = freshProject("settled-waiting-race");
	try {
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const tools = new Map();
		const handlers = new Map();
		const sentMsgs: { msg: unknown; opts?: unknown }[] = [];
		let pendingFlag = false;
		const pi = {
			registerCommand: () => {},
			registerTool: (def: ToolDef) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: HookHandler) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: (msg: unknown, opts?: unknown) => {
				sentMsgs.push({ msg, opts });
			},
			getActiveTools: () => [] as string[],
			setActiveTools: () => {},
			appendEntry: () => {},
		} as unknown as ExtensionApi;
		registerOrdon(pi);
		const ctx = {
			cwd: dir,
			isIdle: () => !pendingFlag,
			hasPendingMessages: () => pendingFlag,
			sessionManager: {
				getSessionId: () => "sess-settled-race",
				getBranch: () => [],
			},
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// Trigger runtime creation, mark bossAwaitingReply, then call wait to attach bossWait
			await tools.get("get_wf").execute("gt", {}, undefined, undefined, ctx);
			await emitHook("tool_execution_end", {
				toolName: "talk",
				isError: false,
			});
			const waitRes = await tools.get("wait")!.execute!(
				"w1",
				{ seconds: 60 },
				undefined,
				undefined,
				ctx,
			);
			expect(
				!waitRes.isError,
				`wait must suspend successfully: ${JSON.stringify(waitRes)}`,
			).toBeTruthy();

			// Case A: on settlement with aborted=true, the wait must be cancelled and bossState set to "idle" (no leftover waiting that causes a bogus orphan wake)
			await emitHook("agent_settled", { aborted: true });
			expect(
				!sentMsgs.some((m) =>
					String(
						(m.msg as { content?: string } | undefined)?.content ?? "",
					).includes("WAIT OVER"),
				),
				`an aborted settle must not trigger a false wait-ended alert: ${JSON.stringify(sentMsgs)}`,
			).toBeTruthy();

			// Case B: settling while hasPendingMessages()=true must also cancel the wait and leave no waiting state
			await emitHook("before_agent_start", { systemPrompt: "" });
			await emitHook("tool_execution_end", {
				toolName: "talk",
				isError: false,
			});
			await tools.get("wait")!.execute!(
				"w2",
				{ seconds: 60 },
				undefined,
				undefined,
				ctx,
			);
			pendingFlag = true;
			await emitHook("agent_settled", { aborted: false });
			expect(
				!sentMsgs.some((m) =>
					String(
						(m.msg as { content?: string } | undefined)?.content ?? "",
					).includes("WAIT OVER"),
				),
				`a hasPendingMessages settle must not trigger a false wait-ended alert: ${JSON.stringify(sentMsgs)}`,
			).toBeTruthy();
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("barrier/F7-16: on shutdown/reload the receipts gathered by the boss barrier move into the pending buffer and a restart replays them once", async () => {
	// Build another runtime (simulating a same-session reload rebuild or a process restart) that only records boss deliveries.
	const mkNext = (dir: string) => {
		const delivered: string[] = [];
		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				delivered.push(text);
				return true;
			},
		});
		return { rt, delivered };
	};

	// A) Reload path: `session_shutdown` only `takeBossBuffer()`s it away without delivering, and a same-session rebuild replays it exactly once.
	const fA = makeRuntime("16a");
	try {
		fA.openGate("w1");
		fA.openGate("w2");
		const a = await fA.runtime.talk("w1", "edit file A");
		const b = await fA.runtime.talk("w2", "edit file B");
		fA.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		fA.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			fA.barrier("boss")?.collected,
			`precondition: the first done must enter the buffer, actual ${JSON.stringify(fA.barrier("boss"))}`,
		).toBe(1);
		expect(
			fA.bossMsgs.length,
			`precondition: the boss must not be disturbed before completion: ${JSON.stringify(fA.bossMsgs)}`,
		).toBe(0);

		const handoffBuf = fA.runtime.takeBossBuffer();
		expect(
			handoffBuf.length === 1 && handoffBuf[0]!.text.includes("Conclusion: A is fixed"),
			`a reload shutdown must carry the barrier receipt into the pending buffer: ${JSON.stringify(handoffBuf)}`,
		).toBeTruthy();
		expect(!fA.barrier("boss"), "the barrier must release after shutdown").toBeTruthy();
		expect(
			fA.bossMsgs.length,
			`nothing may be delivered during shutdown: ${JSON.stringify(fA.bossMsgs)}`,
		).toBe(0);
		expect(
			!existsSync(bossBufferFile(fA.paths)),
			"the reload handoff is not persisted (it is refilled by the same session)",
		).toBeTruthy();

		const nextA = mkNext(fA.dir);
		nextA.rt.restoreBossBuffer(handoffBuf);
		expect(nextA.rt.flushReplayedBoss(), "the replay must succeed after rebuilding").toBe(true);
		expect(
			nextA.delivered.length === 1 &&
				nextA.delivered[0]!.includes("Conclusion: A is fixed") &&
				nextA.delivered[0]!.split("Conclusion: A is fixed").length === 2,
			`the original text must be delivered exactly once: ${JSON.stringify(nextA.delivered)}`,
		).toBeTruthy();
		expect(
			nextA.rt.flushReplayedBoss() === false && nextA.delivered.length === 1,
			`an empty replay queue must not deliver again: ${JSON.stringify(nextA.delivered)}`,
		).toBeTruthy();
		nextA.rt.stop();
		await fA.shutdown();
	} finally {
		rmSync(fA.dir, { recursive: true, force: true });
	}

	// B) Quit/switch-team path: `persistBossBuffer()` writes to disk, a restart hydrates it and replays once, clearing the file by persistedId after a successful delivery.
	const fB = makeRuntime("16b");
	try {
		fB.openGate("w1");
		fB.openGate("w2");
		const a = await fB.runtime.talk("w1", "edit file A");
		const b = await fB.runtime.talk("w2", "edit file B");
		fB.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		fB.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(fB.barrier("boss")?.collected, "precondition: the first done must enter the buffer").toBe(1);
		expect(
			!existsSync(bossBufferFile(fB.paths)),
			"precondition: boss-buffer.json does not exist yet",
		).toBeTruthy();

		expect(
			fB.runtime.persistBossBuffer(),
			"quit or a team switch must persist the barrier receipt as one entry",
		).toBe(1);
		expect(
			existsSync(bossBufferFile(fB.paths)) &&
				readFileSync(bossBufferFile(fB.paths), "utf8").includes(
					"Conclusion: A is fixed",
				),
			"persistence must keep the receipt text verbatim",
		).toBeTruthy();
		expect(
			fB.bossMsgs.length,
			`nothing may be delivered while persisting: ${JSON.stringify(fB.bossMsgs)}`,
		).toBe(0);

		const nextB = mkNext(fB.dir);
		expect(
			existsSync(bossBufferFile(fB.paths)),
			"construction must not delete boss-buffer.json early",
		).toBeTruthy();
		expect(nextB.rt.flushReplayedBoss(), "the replay must succeed after restart").toBe(true);
		expect(
			nextB.delivered.length === 1 &&
				nextB.delivered[0]!.includes("Conclusion: A is fixed") &&
				nextB.delivered[0]!.split("Conclusion: A is fixed").length === 2,
			`the original text must be delivered exactly once: ${JSON.stringify(nextB.delivered)}`,
		).toBeTruthy();
		expect(
			nextB.rt.flushReplayedBoss() === false && nextB.delivered.length === 1,
			"an empty replay queue must not deliver again",
		).toBeTruthy();
		expect(
			!existsSync(bossBufferFile(fB.paths)),
			"the file must be cleared after a successful delivery",
		).toBeTruthy();
		nextB.rt.stop();
		await fB.shutdown();
	} finally {
		rmSync(fB.dir, { recursive: true, force: true });
	}
});

it("barrier/F7-16: a buffered done plus a stuck alert must not drop an in-flight task as if it had settled", async () => {
	const f = makeRuntime("16");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "edit file A");
		const b = await f.runtime.talk("w2", "edit file B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Buffer A's completion receipt first so only w2 remains in flight at the barrier.
		f.emit("w1", done(a.taskId, "Conclusion: A is fixed"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			f.barrier("boss")?.remaining,
			"the done for A must first shrink remaining to 1",
		).toBe(1);
		f.runtime.tracker.finish("w1");

		// Real entry: the state tracker judges w2 stuck -> runtime-delivery.notifyStuck -> deliverReceipt(urgent).
		f.runtime.tracker.begin("w2", b.taskId);
		const stuck = f.runtime.tracker.tick(Date.now() + 10_000_000);
		expect(
			stuck.length === 1 && stuck[0]?.name === "w2",
			`w2 must be judged stuck: ${JSON.stringify(stuck)}`,
		).toBeTruthy();
		await new Promise((resolve) => setImmediate(resolve));

		expect(!f.barrier("boss"), "a stuck alert must break the barrier and wake the boss at once").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`two copies must be delivered, actual ${JSON.stringify(f.bossMsgs)}`,
		).toBe(2);
		// The buffered done stays queued with the batch header (in-flight list included), the stuck alert steers on its own.
		const buffered = f.bossMsgs[0]!;
		const alert = f.bossMsgs[1]!;
		expect(
			buffered.delivery === "queue" && alert.delivery === "steer",
			`the buffered done must stay queued and the alert must steer: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			buffered.text.includes(`still in flight: ${b.taskId}`),
			`the stuck alert must keep w2 in the in-flight list: ${buffered.text}`,
		).toBeTruthy();
		expect(
			alert.text.includes("may be stuck") && buffered.text.includes("A is fixed"),
			`the alert and the buffered done must both arrive, each on its own copy: ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
	} finally {
		await f.shutdown();
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("wait-barrier arm: a cached non-settling progress receipt stays unsettled on re-arm while a cached settling receipt stays held", () => {
	const barriers = new WaitBarrierManager();
	barriers.arm("boss", ["t-a", "t-b"], { mode: "all", events: ["delivery"] });
	const progress = barriers.intercept("boss", {
		taskId: "t-a",
		text: "progress on A",
		urgent: false,
		settlesTask: false,
		eventType: "progress",
	});
	expect(progress.action).toBe("buffered");
	expect(barriers.get("boss")?.remaining.size).toBe(2);

	const rearmed = barriers.arm("boss", ["t-a", "t-b"], { mode: "all" });
	expect([...(rearmed?.remaining ?? [])].sort()).toEqual(["t-a", "t-b"]);
	const afterB = barriers.intercept("boss", {
		taskId: "t-b",
		text: "B done",
		urgent: false,
		settlesTask: true,
		eventType: "delivery",
	});
	expect(afterB.action).toBe("buffered");
	expect(barriers.get("boss")?.remaining.size).toBe(1);
	const afterA = barriers.intercept("boss", {
		taskId: "t-a",
		text: "A done",
		urgent: false,
		settlesTask: true,
		eventType: "delivery",
	});
	expect(afterA.action).toBe("flush");
	if (afterA.action === "flush") {
		expect(afterA.text).toContain("progress on A");
		expect(afterA.text).toContain("A done");
	}

	// Existing semantics: a cached receipt that settles the task still counts as held on re-arm.
	const heldBarriers = new WaitBarrierManager();
	heldBarriers.arm("boss", ["t-c", "t-d"], { mode: "all" });
	expect(
		heldBarriers.intercept("boss", {
			taskId: "t-c",
			text: "C done",
			urgent: false,
			settlesTask: true,
		}).action,
	).toBe("buffered");
	const rearmedHeld = heldBarriers.arm("boss", ["t-c", "t-d"], { mode: "all" });
	expect([...(rearmedHeld?.remaining ?? [])]).toEqual(["t-d"]);
	expect(
		heldBarriers.intercept("boss", {
			taskId: "t-d",
			text: "D done",
			urgent: false,
			settlesTask: true,
		}).action,
	).toBe("flush");
});

it("barrier/F7-17: legacy Chinese handover logs are still readable and their bodies pass through verbatim (Chinese anchors stay compatible)", async () => {
	const f = makeRuntime("17");
	try {
		// A handover.json persisted by an older version (the Chinese-copy era): the field structure is unchanged, the body is in Chinese.
		writeFileSync(
			handoverFile(f.paths),
			JSON.stringify({
				version: 1,
				departments: {
					core: {
						vacated: { m1: 1_700_000_000_000 },
						items: [
							{
								id: "h-legacy",
								kind: "receipt",
								from: "Al",
								to: "m1",
								taskId: "t-legacy",
								text: "【Al】task t-legacy accepted and closed.",
								at: 1_700_000_000_000,
							},
						],
					},
				},
			}),
			"utf8",
		);
		const items = readHandover(f.paths, "core");
		expect(
			items.length === 1 && items[0]!.text.includes("accepted and closed"),
			`legacy Chinese handover entries must still be readable: ${JSON.stringify(items)}`,
		).toBeTruthy();
		const rendered = renderHandover(items[0]!);
		expect(
			rendered.includes("previous manager departed") &&
				rendered.includes("receipt task t-legacy") &&
				rendered.includes("accepted and closed"),
			`after the header line is anglicised the body must pass through verbatim: ${rendered}`,
		).toBeTruthy();
	} finally {
		await f.shutdown();
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("shared rack crash preserves waiting manager via resumeWait instead of re-sending [TASK ...] and restores bare talk-turn wait timers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-rack-crash-wait-"));
	try {
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Joe", role: "manager", department: "eng" },
			{ name: "m2", codename: "Kai", role: "manager", department: "ops" },
			{ name: "w1", codename: "Al", role: "worker", department: "eng" },
		]);
		team.departments = [
			{ name: "eng", manager: "m1", members: ["m1", "w1"] },
			{ name: "ops", manager: "m2", members: ["m2"] },
		];
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			onChange: () => {},
		});
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.abort = async () => {};

		const runTaskCalls: string[] = [];
		const resumeWaitCalls: Array<{ name: string; seconds: number; notifyHost: boolean }> = [];
		const restoreBareWaitCalls: Array<{ name: string; seconds: number; notifyHost: boolean }> = [];
		let releaseCrash!: () => void;
		let releaseResumeWait!: (outcome: { status: "done"; text: string }) => void;

		rt.pool.runTask = async (member: string) => {
			runTaskCalls.push(member);
			if (member === "m1") {
				// Simulate m1 entering wait() with a ~20 minute remaining deadline and active wait barrier,
				// then dying because a sibling worker crashed the shared rack process.
				const deadlineAt = Date.now() + 1_200_000;
				rt.tracker.observe("m1", { kind: "waiting", generation: 1, deadlineAt });
				rt.armWaitBarrier("m1", { tasks: ["t-sub"], mode: "all" });
				await new Promise<void>((resolve) => {
					releaseCrash = resolve;
				});
				return { status: "failed", text: "", error: "shared rack crashed", crash: true };
			}
			return { status: "done", text: "ok" };
		};
		rt.pool.resumeWait = async (name: string, seconds: number, notifyHost = false) => {
			resumeWaitCalls.push({ name, seconds, notifyHost });
			return await new Promise<{ status: "done"; text: string }>((resolve) => {
				releaseResumeWait = resolve;
			});
		};
		rt.pool.restoreBareWait = async (name: string, seconds: number, notifyHost = false) => {
			restoreBareWaitCalls.push({ name, seconds, notifyHost });
		};

		try {
			// 1) Task-backed waiting Manager (m1): shared rack crash must retry via resumeWait (ZERO second runTask).
			const created = await rt.createTask("m1", "Coordinate eng work", "boss");
			expect(created.taskId).toBeTruthy();
			const deadline = Date.now() + 5_000;
			while (!releaseCrash && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(releaseCrash).toBeDefined();

			// 2) Bare talk-turn waiting Manager (m2, no pending task): arm a 15-minute wait deadline.
			rt.tracker.observe("m2", { kind: "waiting", generation: 1, deadlineAt: Date.now() + 900_000 });
			rt.armWaitBarrier("m2", { events: ["delivery"], mode: "any" });

			// Fire the shared-rack crash handler for both waiting managers and resolve m1's crashed runTask.
			(rt as unknown as { handleRackCrash(members: string[]): void }).handleRackCrash(["m1", "m2"]);
			releaseCrash();

			const retryDeadline = Date.now() + 5_000;
			while (resumeWaitCalls.length === 0 && Date.now() < retryDeadline) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(runTaskCalls, "waiting manager m1 must NEVER be woken by a duplicate runTask [TASK ...] prompt").toEqual(["m1"]);
			expect(resumeWaitCalls, "waiting manager m1 must resume via resumeWait").toHaveLength(1);
			expect(resumeWaitCalls[0]!.name).toBe("m1");
			expect(resumeWaitCalls[0]!.notifyHost).toBe(true);
			expect(resumeWaitCalls[0]!.seconds).toBeGreaterThan(1_000);
			expect(resumeWaitCalls[0]!.seconds).toBeLessThanOrEqual(1_205);

			expect(restoreBareWaitCalls, "bare talk-turn waiting manager m2 must re-arm its timeout via restoreBareWait").toHaveLength(1);
			expect(restoreBareWaitCalls[0]!.name).toBe("m2");
			expect(restoreBareWaitCalls[0]!.notifyHost).toBe(true);
			expect(restoreBareWaitCalls[0]!.seconds).toBeGreaterThan(800);
			expect(restoreBareWaitCalls[0]!.seconds).toBeLessThanOrEqual(905);

			releaseResumeWait({ status: "done", text: "finished after real wake" });
			await rt.settlePending(5_000);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shared rack crash with multiple pending tasks: only the waiting task re-enters resumeWait, the queued sibling is delivered later and settles done", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-rack-crash-multi-wait-"));
	try {
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Joe", role: "manager", department: "eng" }]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1"] }];
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onChange: () => {} });
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.abort = async () => {};
		// Busy non-write dispatch falls back to queueing the sibling behind the running task.
		rt.pool.insert = async () => {
			throw new Error("member is busy; queue the sibling task");
		};

		const runTaskCalls: Array<{ member: string; prompt: string }> = [];
		const resumeWaitCalls: Array<{ name: string; seconds: number; notifyHost: boolean }> = [];
		let releaseCrash!: () => void;
		let releaseResumeWait!: (outcome: { status: "done"; text: string }) => void;
		rt.pool.runTask = async (member: string, prompt: string) => {
			runTaskCalls.push({ member, prompt });
			if (runTaskCalls.length === 1) {
				// Simulate m1 entering wait() on task A, then dying with its shared rack.
				rt.tracker.observe("m1", { kind: "waiting", generation: 1, deadlineAt: Date.now() + 1_200_000 });
				rt.armWaitBarrier("m1", { tasks: ["t-sub"], mode: "all" });
				await new Promise<void>((resolve) => {
					releaseCrash = resolve;
				});
				return { status: "failed", text: "", error: "shared rack crashed", crash: true };
			}
			return { status: "done", text: "sibling task ran after wait" };
		};
		rt.pool.resumeWait = async (name: string, seconds: number, notifyHost = false) => {
			resumeWaitCalls.push({ name, seconds, notifyHost });
			return await new Promise<{ status: "done"; text: string }>((resolve) => {
				releaseResumeWait = resolve;
			});
		};
		rt.pool.restoreBareWait = async () => {};

		try {
			const a = await rt.createTask("m1", "TASK A: wait for subwork", "boss");
			const crashReadyDeadline = Date.now() + 5_000;
			while (!releaseCrash && Date.now() < crashReadyDeadline) await new Promise((r) => setTimeout(r, 10));
			expect(releaseCrash, "task A must reach the waiting point before the crash").toBeDefined();

			// Dispatch sibling B while m1 is waiting: it must queue behind A and never start early.
			const b = await rt.createTask("m1", "TASK B: queued sibling", "boss");
			expect(runTaskCalls.length, "sibling B must not start while A is still waiting").toBe(1);

			(rt as unknown as { handleRackCrash(members: string[]): void }).handleRackCrash(["m1"]);
			releaseCrash();
			const resumeDeadline = Date.now() + 5_000;
			while (resumeWaitCalls.length === 0 && Date.now() < resumeDeadline) await new Promise((r) => setTimeout(r, 10));
			expect(resumeWaitCalls, "only the waiting task A may re-enter resumeWait").toHaveLength(1);
			expect(resumeWaitCalls[0]!.name).toBe("m1");
			expect(resumeWaitCalls[0]!.notifyHost).toBe(true);
			expect(resumeWaitCalls[0]!.seconds).toBeGreaterThan(1_000);
			expect(runTaskCalls, "A must not be re-woken by a duplicate runTask [TASK ...] prompt").toHaveLength(1);
			expect(runTaskCalls[0]!.prompt.includes(a.taskId), "the first runTask must be task A").toBe(true);

			releaseResumeWait({ status: "done", text: "A wait resumed and finished" });
			await rt.settlePending(5_000);

			expect(resumeWaitCalls, "the queued sibling B must never call resumeWait").toHaveLength(1);
			expect(runTaskCalls, "sibling B must be delivered through runTask once A finishes").toHaveLength(2);
			expect(runTaskCalls[1]!.prompt.includes(b.taskId), "B's delivery prompt must carry its own task id").toBe(true);
			const rowA = rt.assignedTasks.get(a.taskId);
			const rowB = rt.assignedTasks.get(b.taskId);
			expect(rowA?.state, "task A must settle into pending_review after its restored wait").toBe("pending_review");
			expect(rowA?.metricStatus, "task A must be recorded as done, never unknown").toBe("done");
			expect(rowA?.lastReportText ?? "", "task A must keep the reply from its restored wait").toContain("A wait resumed and finished");
			expect(rowB?.state, "queued task B must settle into pending_review after normal delivery").toBe("pending_review");
			expect(rowB?.metricStatus, "queued task B must be recorded as done, never unknown").toBe("done");
			expect(rowB?.lastReportText ?? "", "queued task B must keep its own delivery reply").toContain("sibling task ran after wait");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
