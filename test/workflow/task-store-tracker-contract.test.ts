/**
 * Contract cover for `TaskStore.mutate` write-through tracking (review round 4, observation O5).
 *
 * Every mutation below happens inside the callback **without ever calling `markDirty`**: nested array pushes, nested object field
 * updates, `Map.delete` / `Map.clear` and a spread `set` rewrite must all reach `tasks.json`, a throwing callback must persist
 * nothing, and the rows handed back (in-memory or read from disk) must be plain data rather than a tracking proxy.
 *
 * The assertions stay on the public boundary (`mutate` result, `store.records`, `readTaskLedger`) so they hold both on the
 * manual-`markDirty` baseline and after a `LedgerChangeTracker` replaces it: no internal proxy detail is pinned.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { types } from "node:util";
import { expect, it } from "vitest";
import { acquireProjectLock, ProjectBusyError } from "../../src/project/lock.ts";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { createPlanTool } from "../../src/tools/boss/plan.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskStore,
	type UnifiedTaskRecord,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { ledgerBytes, NO_RETRY, sameBytes } from "./_ledger-fixture.ts";

/** A legal ledger row carrying every nested shape the tracker must follow (notes array, plan.steps array, run object). */
function buildRecord(paths: ReturnType<typeof stewardPaths>, taskId: string): UnifiedTaskRecord {
	return {
		taskId,
		target: "wang",
		assigner: "zhou",
		assignerLabel: "zhou",
		text: `contract ${taskId}`,
		state: "active",
		reportPath: reportFile(paths, taskId),
		createdAt: 1,
		notes: ["seed note"],
		plan: { steps: [{ title: "inspect store", status: "in_progress" }], updatedAt: 1, revision: 1 },
		run: { sender: "zhou", generation: 1, acceptedAt: 1 },
	};
}

function seedLedger(paths: ReturnType<typeof stewardPaths>, records: UnifiedTaskRecord[]): void {
	writeTaskLedger(paths, new Map(records.map((rec) => [rec.taskId, rec])));
}

it("task-store-tracker/C1: nested array pushes (notes / plan.steps) persist even when `markDirty` is never called", () => {
	const fixture = freshProject("store-tracker-nested-array");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		const result = store.mutate((tasks) => {
			const rec = tasks.get("t-1")!;
			rec.notes!.push("pushed note");
			rec.plan!.steps.push({ title: "write contract test", status: "pending" });
			return "pushed";
		});
		expect(result.applied, `a nested-array-only mutation must commit: ${JSON.stringify(result)}`).toBe(true);

		const disk = readTaskLedger(paths).get("t-1")!;
		expect(disk.notes, `notes.push must reach disk: ${JSON.stringify(disk.notes)}`).toEqual(["seed note", "pushed note"]);
		expect(
			disk.plan?.steps.map((step) => `${step.title}:${step.status}`),
			`plan.steps.push must reach disk: ${JSON.stringify(disk.plan?.steps)}`,
		).toEqual(["inspect store:in_progress", "write contract test:pending"]);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C2: nested object field updates (run.sender / run.generation / run.started) persist without `markDirty`", () => {
	const fixture = freshProject("store-tracker-nested-object");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		const result = store.mutate((tasks) => {
			const rec = tasks.get("t-1")!;
			rec.run!.sender = "li";
			rec.run!.generation = 2;
			rec.run!.started = { at: 2 };
			return "updated";
		});
		expect(result.applied, `a nested-object-only mutation must commit: ${JSON.stringify(result)}`).toBe(true);

		const disk = readTaskLedger(paths).get("t-1")!;
		expect(disk.run?.sender, "run.sender must reach disk").toBe("li");
		expect(disk.run?.generation, "run.generation must reach disk").toBe(2);
		expect(disk.run?.started, "run.started must reach disk").toEqual({ at: 2 });
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C3: `Map.delete` inside `mutate` persists without `markDirty` and leaves the other rows intact", () => {
	const fixture = freshProject("store-tracker-delete");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1"), buildRecord(paths, "t-2")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		store.mutate((tasks) => {
			tasks.delete("t-1");
		});

		const disk = readTaskLedger(paths);
		expect(disk.has("t-1"), `a deleted row must not come back on disk: ${JSON.stringify([...disk.keys()])}`).toBe(false);
		expect(disk.has("t-2"), "a neighbouring row must survive the delete").toBe(true);
		expect(disk.get("t-2")?.notes, "the surviving row keeps its nested data").toEqual(["seed note"]);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C4: `Map.clear` inside `mutate` persists an empty ledger without `markDirty`", () => {
	const fixture = freshProject("store-tracker-clear");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1"), buildRecord(paths, "t-2")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		store.mutate((tasks) => {
			tasks.clear();
		});

		const disk = readTaskLedger(paths);
		expect(disk.size, `clear() must empty the ledger on disk: ${JSON.stringify([...disk.keys()])}`).toBe(0);
		expect(store.records.size, "memory must clear in step with disk").toBe(0);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C5: a spread `set` rewrite persists field updates without `markDirty` while keeping untouched nested data", () => {
	const fixture = freshProject("store-tracker-spread-set");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		const result = store.mutate((tasks) => {
			const rec = tasks.get("t-1")!;
			tasks.set("t-1", { ...rec, state: "pending_review", lastReportText: "done body" });
			return "rewritten";
		});
		expect(result.applied, `a spread rewrite must commit: ${JSON.stringify(result)}`).toBe(true);

		const disk = readTaskLedger(paths).get("t-1")!;
		expect(disk.state, "the rewritten state must reach disk").toBe("pending_review");
		expect(disk.lastReportText, "the rewritten text must reach disk").toBe("done body");
		expect(disk.notes, "the spread copy still carries the untouched nested data").toEqual(["seed note"]);
		expect(disk.plan?.steps.map((step) => step.title), "plan steps survive a spread rewrite").toEqual(["inspect store"]);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C6: memory rows and disk reads stay plain data (no tracking proxy leaks out)", () => {
	const fixture = freshProject("store-tracker-no-proxy");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		store.mutate((tasks) => {
			const rec = tasks.get("t-1")!;
			rec.notes!.push("tracked note");
			rec.plan!.steps.push({ title: "write contract test", status: "done" });
		});

		const memory = store.records.get("t-1")!;
		const disk = readTaskLedger(paths).get("t-1")!;
		expect(types.isProxy(memory), "the in-memory row must be the data itself, never the write-through tracker").toBe(false);
		expect(types.isProxy(memory.notes), "the nested notes array must not be a proxy either").toBe(false);
		expect(types.isProxy(memory.plan), "the nested plan object must not be a proxy").toBe(false);
		expect(types.isProxy(memory.run), "the nested run object must not be a proxy").toBe(false);
		expect(types.isProxy(disk), "a disk read hands out plain parsed data").toBe(false);
		expect(
			JSON.parse(JSON.stringify(memory)),
			`the in-memory row must serialize like plain data: ${JSON.stringify(memory)}`,
		).toEqual(disk);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C7: a throwing callback propagates its error and persists nothing, even after a nested push", () => {
	const fixture = freshProject("store-tracker-throw");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });
		const before = ledgerBytes(paths);

		let thrown: unknown;
		try {
			store.mutate((tasks) => {
				tasks.get("t-1")!.notes!.push("must never be written");
				throw new Error("contract boom");
			});
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error | undefined)?.message, `the original error must propagate: ${JSON.stringify(thrown)}`).toBe(
			"contract boom",
		);
		expect(sameBytes(before, ledgerBytes(paths)), "a throwing callback must leave the ledger bytes untouched").toBe(true);
		expect(
			(store.all().find((rec) => rec.taskId === "t-1")?.notes),
			`memory must not advance past disk: ${JSON.stringify(store.all())}`,
		).toEqual(["seed note"]);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C8: spread set rewrites and returned tracked objects/spreads never leak proxies into memory, afterWrite, or mutation.value", () => {
	const fixture = freshProject("store-tracker-untrack-deep");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		let afterWriteSnapshot: { record: UnifiedTaskRecord; plan: UnifiedTaskRecord["plan"] } | undefined;
		const res = store.mutate(
			(tasks) => {
				const rec = tasks.get("t-1")!;
				// Shallow spread back into the map used to leave nested proxies (`plan`, `notes`, `run`) inside disk/store.records.
				tasks.set("t-1", { ...rec, state: "pending_review" });
				return { record: { ...rec }, plan: rec.plan };
			},
			{
				afterWrite: (val) => {
					afterWriteSnapshot = val;
				},
			},
		);

		expect(res.applied).toBe(true);
		if (!res.applied) return;

		const memory = store.records.get("t-1")!;
		expect(types.isProxy(memory)).toBe(false);
		expect(types.isProxy(memory.plan)).toBe(false);
		expect(types.isProxy(memory.notes)).toBe(false);
		expect(types.isProxy(memory.run)).toBe(false);
		expect(() => structuredClone(memory)).not.toThrow();

		expect(afterWriteSnapshot).toBeDefined();
		expect(types.isProxy(afterWriteSnapshot!.record.plan)).toBe(false);
		expect(types.isProxy(afterWriteSnapshot!.plan)).toBe(false);
		expect(() => structuredClone(afterWriteSnapshot)).not.toThrow();

		expect(types.isProxy(res.value.record.plan)).toBe(false);
		expect(types.isProxy(res.value.plan)).toBe(false);
		expect(() => structuredClone(res.value)).not.toThrow();
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C9: repeated unchanged boss plan calls return structuredClone-able details (regression for DataCloneError in Pi emitContext)", async () => {
	const fixture = freshProject("store-tracker-plan-unchanged-clone");
	const runtime = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-plan-clone", deliverToBoss: () => {} });
	try {
		runtime.start();
		const root = await runtime.createTask("boss", "Audit and fix proxy leaks");
		expect(root.taskId).toBeTruthy();

		const planEntries: Array<Record<string, unknown>> = [];
		const planTool = createPlanTool(
			() => runtime,
			(entry) => {
				// Mirrors `writePlanEntry`'s `structuredClone(entry.bossPlan)` without swallowing errors.
				planEntries.push(structuredClone(entry) as Record<string, unknown>);
			},
		);

		const steps = [
			{ title: "Reproduce proxy leak", status: "done" as const },
			{ title: "Unwrap tracked values", status: "in_progress" as const },
			{ title: "Verify structuredClone", status: "pending" as const },
		];
		const first = await planTool.execute("call-1", { steps }, undefined, undefined, {} as never);
		expect(first.isError).toBeFalsy();
		expect(() => structuredClone(first.details)).not.toThrow();

		// Second identical call hits the `unchanged` branch in `updatePlan` — must not leak a tracking Proxy into `details.plan`.
		const second = await planTool.execute("call-2", { steps }, undefined, undefined, {} as never);
		expect(second.isError).toBeFalsy();
		expect(types.isProxy(second.details && "plan" in second.details ? second.details.plan : undefined)).toBe(false);
		expect(() => structuredClone(second.details)).not.toThrow();
		expect(planEntries.length).toBe(2);
	} finally {
		runtime.stop();
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-tracker/C10: afterWrite runs after releasing state.sqlite lock so companion persistence never nests inside withStateLock", () => {
	const fixture = freshProject("store-tracker-afterwrite-unlocked");
	try {
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [buildRecord(paths, "t-lock-1")]);
		const store = new TaskStore(paths, { retry: NO_RETRY });

		const stateLockPath = join(paths.locks, "state.sqlite");
		let lockHeldInMutate = false;
		let lockFreeInAfterWrite = false;
		const res = store.mutate(
			(tasks) => {
				try {
					const release = acquireProjectLock(stateLockPath, "exclusive", 0);
					release();
				} catch (err) {
					if (err instanceof ProjectBusyError) lockHeldInMutate = true;
				}
				const rec = tasks.get("t-lock-1")!;
				rec.state = "pending_review";
				return rec.taskId;
			},
			{
				afterWrite: () => {
					const release = acquireProjectLock(stateLockPath, "exclusive", 0);
					release();
					lockFreeInAfterWrite = true;
				},
			},
		);

		expect(res.applied).toBe(true);
		expect(lockHeldInMutate, "state lock must be held while mutating the ledger").toBe(true);
		expect(lockFreeInAfterWrite, "state lock must be released BEFORE afterWrite runs metrics/profile/report persistence").toBe(true);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
