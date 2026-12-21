/**
 * Regression for Tess T6: when the handover book cannot take a manager-directed receipt (no department, or the write throws),
 * `queueHandover` falls back to announcing the receipt text to boss. That boss fallback is the durable sink, so it must carry
 * the same versioned settlement metadata as any other receipt and clear the ledger's "receipt not routed" marker plus the
 * durable routing ledger; otherwise `recoverPendingReceipts` announces the very same deliverable receipt a second time on
 * the next startup. Only a fallback that never left the process may be recovered once on restart.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { handoverFile } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import type { WaitBarrierManager } from "../../src/workflow/wait-barrier.ts";

type Paths = ReturnType<typeof stewardPaths>;

const barriers = (runtime: StewardRuntime): WaitBarrierManager =>
	(runtime as unknown as { waitBarriers: WaitBarrierManager }).waitBarriers;

const seedTask = (
	paths: Paths,
	row: Partial<UnifiedTaskRecord> & { taskId: string; target: string; assigner: string },
): UnifiedTaskRecord => {
	const record: UnifiedTaskRecord = {
		assignerLabel: "Mia",
		assignerDepartment: "",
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

const deliverPayload = (taskId: string, body: string, expectedVersion = 1) => ({
	kind: "deliver" as const,
	generation: 1,
	taskId,
	fields: { summary: body },
	body,
	expectedVersion,
});

const pendingMarker = (paths: Paths, taskId: string) =>
	readTaskLedger(paths).get(taskId)?.deliverableReceiptPending;

const routedPairs = (paths: Paths): string[] => {
	try {
		const parsed = JSON.parse(readFileSync(join(paths.root, "receipt-routes.json"), "utf8")) as {
			routes?: { taskId?: string; version?: number }[];
		};
		return (parsed.routes ?? []).flatMap((route) =>
			route.taskId && typeof route.version === "number" ? [`${route.taskId}@${route.version}`] : [],
		);
	} catch {
		return [];
	}
};

interface Harness {
	readonly dir: string;
	readonly paths: Paths;
	readonly bossMsgs: string[];
	readonly inserts: { name: string; text: string }[];
	readonly make: (sessionId: string) => StewardRuntime;
	readonly dispose: () => void;
}

function makeHarness(tag: string, members: Array<{ name: string; codename: string; role: "manager" | "worker"; department: string }>): Harness {
	const dir = mkdtempSync(join(tmpdir(), `steward-handover-fallback-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, members);
	alignDepartments(team);
	saveTeam(paths, team);
	const bossMsgs: string[] = [];
	const inserts: { name: string; text: string }[] = [];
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
	return { dir, paths, bossMsgs, inserts, make, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A manager was fired after assigning a task: the ledger still names it, no member receives the receipt, and its department is gone. */
function fireManagerBeforeDelivery(h: Harness, name: string): void {
	const team = loadTeam(h.paths);
	fireMembers(team, h.paths, [name]);
	saveTeam(h.paths, team);
}

it("handover fallback: an empty department hands the receipt to boss durably and a restart does not resend it", async () => {
	// Red/green: the fallback announced the receipt text without taskId/receiptVersion and returned false, so the marker stayed set and the
	// restarted runtime's `recoverPendingReceipts` announced the same deliverable receipt a second time.
	const h = makeHarness("empty-dept", [
		{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
		{ name: "w1", codename: "Wendy", role: "worker", department: "" },
	]);
	try {
		fireManagerBeforeDelivery(h, "m1");
		const taskId = seedTask(h.paths, { taskId: "t-hf-empty", target: "w1", assigner: "m1", assignerDepartment: "" }).taskId;
		const rt = h.make("sess-hf-empty-1");
		let rt2: StewardRuntime | undefined;
		try {
			const res = await rt.handleMemberRpc("w1", { ...deliverPayload(taskId, "empty-dept submission body"), requestId: "hf-empty-1" });
			expect(res.ok, res.text).toBe(true);
			expect(h.bossMsgs.length, `the fallback receipt must reach boss once: ${JSON.stringify(h.bossMsgs)}`).toBe(1);
			expect(h.bossMsgs[0]).toContain("empty-dept submission body");
			expect(h.bossMsgs[0]).toContain("[handover] Recipient currently unavailable");
			expect(pendingMarker(h.paths, taskId), "the durable boss fallback settles the receipt marker").toBeUndefined();
			expect(routedPairs(h.paths), "the durable boss fallback records the receipt route").toContain(`${taskId}@1`);
		} finally {
			rt.stop();
		}
		rt2 = h.make("sess-hf-empty-2");
		try {
			expect(h.bossMsgs.length, `a restart must not resend the settled receipt: ${JSON.stringify(h.bossMsgs)}`).toBe(1);
			expect(h.bossMsgs.some((text) => text.includes("receipt recovered after an interrupted session"))).toBe(false);
			expect(pendingMarker(h.paths, taskId)).toBeUndefined();
		} finally {
			rt2.stop();
		}
	} finally {
		h.dispose();
	}
});

it("handover fallback: a throwing handover-book write still hands the receipt to boss durably and a restart does not resend it", async () => {
	const h = makeHarness("book-throws", [
		{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
		{ name: "w1", codename: "Wendy", role: "worker", department: "docs" },
	]);
	try {
		fireManagerBeforeDelivery(h, "m1");
		const taskId = seedTask(h.paths, {
			taskId: "t-hf-throw",
			target: "w1",
			assigner: "m1",
			assignerDepartment: "docs",
		}).taskId;
		const rt = h.make("sess-hf-throw-1");
		let rt2: StewardRuntime | undefined;
		try {
			// A corrupt handover book makes pushHandover throw inside queueHandover (state-lock contention takes the same branch).
			writeFileSync(handoverFile(h.paths), "{broken", "utf8");
			const res = await rt.handleMemberRpc("w1", { ...deliverPayload(taskId, "book-throws submission body"), requestId: "hf-throw-1" });
			expect(res.ok, res.text).toBe(true);
			expect(h.bossMsgs.length, `the fallback receipt must reach boss once: ${JSON.stringify(h.bossMsgs)}`).toBe(1);
			expect(h.bossMsgs[0]).toContain("book-throws submission body");
			expect(h.bossMsgs[0]).toContain('The handover box of "docs" is temporarily unavailable');
			expect(pendingMarker(h.paths, taskId), "the durable boss fallback settles the receipt marker").toBeUndefined();
			expect(routedPairs(h.paths)).toContain(`${taskId}@1`);
		} finally {
			rt.stop();
		}
		rt2 = h.make("sess-hf-throw-2");
		try {
			expect(h.bossMsgs.length, `a restart must not resend the settled receipt: ${JSON.stringify(h.bossMsgs)}`).toBe(1);
			expect(h.bossMsgs.some((text) => text.includes("receipt recovered after an interrupted session"))).toBe(false);
		} finally {
			rt2.stop();
		}
	} finally {
		h.dispose();
	}
});

it("handover fallback: a fallback that never left the process keeps its marker and is recovered exactly once on restart", async () => {
	// The complement of the durable path: a boss barrier parks the fallback in memory, so nothing reached the boss before the stop. The marker must
	// stay set, and the restarted runtime recovers the notice once (a third start adds nothing).
	const h = makeHarness("not-durable", [
		{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
		{ name: "w1", codename: "Wendy", role: "worker", department: "" },
	]);
	try {
		fireManagerBeforeDelivery(h, "m1");
		const taskId = seedTask(h.paths, { taskId: "t-hf-parked", target: "w1", assigner: "m1", assignerDepartment: "" }).taskId;
		const rt = h.make("sess-hf-parked-1");
		try {
			// Two awaited targets: collecting this receipt settles only one of them, so the barrier buffers it in memory instead of flushing.
			barriers(rt).arm("boss", [taskId, "t-hf-parked-other"]);
			const res = await rt.handleMemberRpc("w1", { ...deliverPayload(taskId, "parked submission body"), requestId: "hf-parked-1" });
			expect(res.ok, res.text).toBe(true);
			expect(h.bossMsgs.length, `a buffered fallback has not reached boss yet: ${JSON.stringify(h.bossMsgs)}`).toBe(0);
			expect(pendingMarker(h.paths, taskId), "a fallback parked in memory must keep its durable marker").toBe(true);
			expect(routedPairs(h.paths), "nothing durable may be recorded for a parked fallback").not.toContain(`${taskId}@1`);
		} finally {
			rt.stop();
		}
		const rt2 = h.make("sess-hf-parked-2");
		try {
			expect(h.bossMsgs.length, `the lost notice must be recovered exactly once: ${JSON.stringify(h.bossMsgs)}`).toBe(1);
			expect(h.bossMsgs[0]).toContain("receipt recovered after an interrupted session");
			expect(h.bossMsgs[0]).toContain("parked submission body");
			expect(pendingMarker(h.paths, taskId), "the routed recovery settles the marker").toBeUndefined();
			const rt3 = h.make("sess-hf-parked-3");
			try {
				expect(h.bossMsgs.length, `a settled marker adds no second recovery: ${JSON.stringify(h.bossMsgs)}`).toBe(1);
			} finally {
				rt3.stop();
			}
		} finally {
			rt2.stop();
		}
	} finally {
		h.dispose();
	}
});
