import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { RackPool, RackProcess } from "../../src/rack/host.js";
import { clearDiskTaskLedgerCache, readDiskTaskLedger } from "../../src/rack/member-tasks-disk.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { ADAPTIVE_STREAM_FOCUSED_ENTER, ADAPTIVE_STREAM_FOCUSED_EXIT } from "../../src/workflow/runtime.js";
import { StatusTracker } from "../../src/workflow/status.js";

describe("readDiskTaskLedger stat-validated cache", () => {
	it("caches identical v2 reads, returns defensive copies, and invalidates immediately on rewrite or corruption", () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-ledger-cache-"));
		try {
			clearDiskTaskLedgerCache();
			const tasksFile = join(dir, "tasks.json");
			writeFileSync(
				tasksFile,
				JSON.stringify({
					version: 2,
					tasks: [{ taskId: "t-1", target: "w1", state: "active", title: "initial" }],
				}),
				"utf8",
			);

			const r1 = readDiskTaskLedger(dir);
			expect(r1.ok).toBe(true);
			if (!r1.ok) return;
			expect(r1.tasks).toHaveLength(1);
			expect(r1.tasks[0]?.title).toBe("initial");

			// Mutating caller's returned object must not pollute the cached snapshot.
			r1.tasks[0]!.title = "mutated-by-caller";
			const r2 = readDiskTaskLedger(dir);
			expect(r2.ok).toBe(true);
			if (!r2.ok) return;
			expect(r2.tasks[0]?.title).toBe("initial");

			// Updating tasks.json must invalidate the cache immediately.
			writeFileSync(
				tasksFile,
				JSON.stringify({
					version: 2,
					tasks: [
						{ taskId: "t-1", target: "w1", state: "active", title: "updated" },
						{ taskId: "t-2", target: "w2", state: "queued", title: "second" },
					],
				}),
				"utf8",
			);
			const r3 = readDiskTaskLedger(dir);
			expect(r3.ok).toBe(true);
			if (!r3.ok) return;
			expect(r3.tasks).toHaveLength(2);
			expect(r3.tasks[0]?.title).toBe("updated");

			// Corrupt file must fail closed (never returning stale cached ok result).
			writeFileSync(tasksFile, "{not valid json", "utf8");
			const r4 = readDiskTaskLedger(dir);
			expect(r4.ok).toBe(false);

			// Recovery after corruption must be observed immediately.
			writeFileSync(
				tasksFile,
				JSON.stringify({
					version: 2,
					tasks: [{ taskId: "t-3", target: "w1", state: "active", title: "recovered" }],
				}),
				"utf8",
			);
			const r5 = readDiskTaskLedger(dir);
			expect(r5.ok).toBe(true);
			if (!r5.ok) return;
			expect(r5.tasks[0]?.taskId).toBe("t-3");
		} finally {
			clearDiskTaskLedgerCache();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("adaptive stream_heartbeat & RackProcess/RackPool stream mode", () => {
	it("updates activityPhase, lastOperation, and stream callback on stream_heartbeat without persisting to disk", () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-status-hb-"));
		try {
			const streamNotified: string[] = [];
			let fullChanges = 0;
			const tracker = new StatusTracker(
				ordonPaths(dir),
				DEFAULT_CONFIG,
				() => {
					fullChanges += 1;
				},
				() => {},
				undefined,
				undefined,
				(member) => streamNotified.push(member),
			);

			tracker.observe("w1", { kind: "agent_start", generation: 1 });
			const changesAfterStart = fullChanges;

			tracker.observe("w1", { kind: "stream_heartbeat", phase: "reasoning", generation: 1 });
			expect(tracker.get("w1")?.activityPhase).toBe("reasoning");
			expect(tracker.get("w1")?.lastOperation).toBe("reasoning");
			expect(streamNotified).toEqual(["w1"]);
			expect(fullChanges).toBe(changesAfterStart);

			tracker.observe("w1", { kind: "stream_heartbeat", phase: "working", generation: 1 });
			expect(tracker.get("w1")?.activityPhase).toBe("working");
			expect(tracker.get("w1")?.lastOperation).toBe("streaming response");
			expect(streamNotified).toEqual(["w1", "w1"]);
			expect(fullChanges).toBe(changesAfterStart);

			tracker.stop();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("deduplicates setStreamMode IPC dispatches on RackProcess and filters watched members per rack in RackPool", () => {
		const rack = new RackProcess("rack-test", process.cwd());
		const sent: Array<Record<string, unknown>> = [];
		const internal = rack as unknown as {
			child?: unknown;
			dispatch(cmd: Record<string, unknown>, timeoutMs: number, label?: string): Promise<Record<string, unknown>>;
		};
		internal.child = { pid: 999, killed: false, exitCode: null, signalCode: null };
		internal.dispatch = async (cmd) => {
			sent.push(cmd);
			return { ok: true };
		};

		// Default is "all" -> calling setStreamMode("all", []) is a no-op.
		rack.setStreamMode("all", []);
		expect(sent).toHaveLength(0);

		// Switching to focused dispatches once, then identical call deduplicates.
		rack.setStreamMode("focused", ["w1"]);
		rack.setStreamMode("focused", ["w1"]);
		expect(sent).toEqual([{ type: "set-stream-mode", mode: "focused", watched: ["w1"] }]);

		// Changing watched set dispatches once.
		rack.setStreamMode("focused", ["w2"]);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toEqual({ type: "set-stream-mode", mode: "focused", watched: ["w2"] });

		// Returning to "all" clears watched list.
		rack.setStreamMode("all", ["w2"]);
		expect(sent).toHaveLength(3);
		expect(sent[2]).toEqual({ type: "set-stream-mode", mode: "all", watched: [] });

		// Hysteresis constants stay strictly ordered (`exit < enter`).
		expect(ADAPTIVE_STREAM_FOCUSED_EXIT).toBeLessThan(ADAPTIVE_STREAM_FOCUSED_ENTER);
	});

	it("routes per-rack watched subsets cleanly from RackPool.setStreamMode", () => {
		const pool = new RackPool({ cwd: process.cwd(), rackSize: 2, sessionsDir: tmpdir() });
		const calls: Array<{ rack: string; mode: string; watched: readonly string[] }> = [];
		const fakeRack = (name: string) => ({
			name,
			setStreamMode(mode: "all" | "focused", watched: readonly string[]) {
				calls.push({ rack: name, mode, watched: [...watched] });
			},
		});
		const internal = pool as unknown as {
			racks: Map<string, unknown>;
			memberRack: Map<string, string>;
		};
		internal.racks.set("rack-1", fakeRack("rack-1"));
		internal.racks.set("rack-2", fakeRack("rack-2"));
		internal.memberRack.set("w1", "rack-1");
		internal.memberRack.set("w2", "rack-2");

		pool.setStreamMode("focused", ["w2"]);
		expect(calls).toEqual([
			{ rack: "rack-1", mode: "focused", watched: [] },
			{ rack: "rack-2", mode: "focused", watched: ["w2"] },
		]);
	});
});
