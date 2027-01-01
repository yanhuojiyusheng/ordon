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
					tasks: [
						{
							taskId: "t-1",
							target: "w1",
							state: "active",
							title: "initial",
							dependsOn: [{ taskId: "t-0", gate: "delivered" }],
							dependencyBlock: { pending: ["t-0"], reason: "waiting" },
						},
					],
				}),
				"utf8",
			);

			const r1 = readDiskTaskLedger(dir);
			expect(r1.ok).toBe(true);
			if (!r1.ok) return;
			expect(r1.tasks).toHaveLength(1);
			expect(r1.tasks[0]?.title).toBe("initial");

			// Mutating both top-level and nested objects/arrays must not pollute the cached snapshot.
			r1.tasks[0]!.title = "mutated-by-caller";
			r1.tasks[0]!.dependsOn![0]!.taskId = "t-corrupted";
			r1.tasks[0]!.dependencyBlock!.reason = "corrupted";
			const r2 = readDiskTaskLedger(dir);
			expect(r2.ok).toBe(true);
			if (!r2.ok) return;
			expect(r2.tasks[0]?.title).toBe("initial");
			expect(r2.tasks[0]?.dependsOn?.[0]?.taskId).toBe("t-0");
			expect(r2.tasks[0]?.dependencyBlock?.reason).toBe("waiting");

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

	it("deduplicates confirmed setStreamMode IPC dispatches, retries after failure, and clears watched members on unassign", async () => {
		const rack = new RackProcess("rack-test", process.cwd());
		const sent: Array<Record<string, unknown>> = [];
		let failNext = false;
		const internal = rack as unknown as {
			child?: unknown;
			dispatch(cmd: Record<string, unknown>, timeoutMs: number, label?: string): Promise<Record<string, unknown>>;
		};
		internal.child = { pid: 999, killed: false, exitCode: null, signalCode: null };
		internal.dispatch = async (cmd) => {
			sent.push(cmd);
			if (failNext) {
				failNext = false;
				throw new Error("simulated rpc timeout");
			}
			return { ok: true };
		};

		// Default is "all" -> calling setStreamMode("all", []) is a no-op.
		rack.setStreamMode("all", []);
		expect(sent).toHaveLength(0);

		// Failed dispatch must NOT mark the desired state as applied -> identical retry must fire again.
		failNext = true;
		rack.setStreamMode("focused", ["w1"]);
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toEqual([{ type: "set-stream-mode", mode: "focused", watched: ["w1"] }]);

		rack.setStreamMode("focused", ["w1"]);
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toHaveLength(2);

		// Once confirmed applied, identical call deduplicates.
		rack.setStreamMode("focused", ["w1"]);
		expect(sent).toHaveLength(2);

		// Unassigning a watched member immediately updates the old rack's watched list.
		rack.assign("w1");
		rack.unassign("w1");
		await Promise.resolve();
		await Promise.resolve();
		expect(sent[2]).toEqual({ type: "set-stream-mode", mode: "focused", watched: [] });

		// Returning to "all" clears watched list.
		rack.setStreamMode("all", ["w2"]);
		await Promise.resolve();
		await Promise.resolve();
		expect(sent[3]).toEqual({ type: "set-stream-mode", mode: "all", watched: [] });

		// Hysteresis constants stay strictly ordered (`exit < enter`).
		expect(ADAPTIVE_STREAM_FOCUSED_EXIT).toBeLessThan(ADAPTIVE_STREAM_FOCUSED_ENTER);
	});

	it("handles rapid A -> B -> A stream mode flips while req1 is still in flight without leaving the child stuck in B", async () => {
		const rack = new RackProcess("rack-race", process.cwd());
		const dispatches: Array<{
			cmd: Record<string, unknown>;
			resolve: (v: Record<string, unknown>) => void;
			reject: (err: Error) => void;
		}> = [];
		const internal = rack as unknown as {
			child?: unknown;
			dispatch(cmd: Record<string, unknown>, timeoutMs: number, label?: string): Promise<Record<string, unknown>>;
		};
		internal.child = { pid: 1000, killed: false, exitCode: null, signalCode: null };
		internal.dispatch = (cmd) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				dispatches.push({ cmd, resolve, reject });
			});

		// 1) Initial applied state is "all|". Flip to focused("w1") -> req1 is in flight.
		rack.setStreamMode("focused", ["w1"]);
		expect(dispatches).toHaveLength(1);
		expect(dispatches[0]!.cmd).toEqual({ type: "set-stream-mode", mode: "focused", watched: ["w1"] });

		// 2) Before req1 resolves, immediately flip back to "all" -> MUST dispatch req2 instead of early-returning.
		rack.setStreamMode("all", []);
		expect(dispatches).toHaveLength(2);
		expect(dispatches[1]!.cmd).toEqual({ type: "set-stream-mode", mode: "all", watched: [] });

		// 3) req1 resolves first while req2 fails -> appliedStreamKey reflects "focused|w1", so a retry of "all" dispatches req3.
		dispatches[0]!.resolve({ ok: true });
		await Promise.resolve();
		await Promise.resolve();
		dispatches[1]!.reject(new Error("transient timeout"));
		await Promise.resolve();
		await Promise.resolve();

		rack.setStreamMode("all", []);
		expect(dispatches).toHaveLength(3);
		expect(dispatches[2]!.cmd).toEqual({ type: "set-stream-mode", mode: "all", watched: [] });

		dispatches[2]!.resolve({ ok: true });
		await Promise.resolve();
		await Promise.resolve();

		// 4) Once converged to "all", duplicate call deduplicates.
		rack.setStreamMode("all", []);
		expect(dispatches).toHaveLength(3);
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
