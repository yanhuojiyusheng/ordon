import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { statusFile, ordonPaths, type OrdonPaths } from "../../src/project/paths.ts";
import { ensureDirs, getStatus, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StatusTracker } from "../../src/workflow/status.ts";

describe("status-tool-update-persist", () => {
	const dirs: string[] = [];

	function freshTracker(tag: string): { file: string; paths: OrdonPaths; tracker: StatusTracker } {
		const dir = mkdtempSync(join(tmpdir(), `ordon-heartbeat-${tag}-`));
		dirs.push(dir);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
		return { file: statusFile(paths, "w1"), paths, tracker };
	}

	/** Atomic status writes replace the file, so the inode changes on every real disk write. */
	function writeCount(file: string, previousInode: number): number {
		const inode = statSync(file).ino;
		return inode === previousInode ? 0 : 1;
	}

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("status tool_update heartbeat: refreshes the in-memory timestamp but stops rewriting status/<name>.json on every beat", () => {
		let clock = 1_000_000;
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const { file, paths, tracker } = freshTracker("throttle");
		try {
			tracker.begin("w1", "t-1");
			expect(existsSync(file), "begin must persist the round start").toBe(true);
			clock += 1_000;
			tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "pnpm check" } });
			let inode = statSync(file).ino;
			const diskAfterStart = getStatus(paths, "w1");
			const revisionBefore = tracker.revisionCount;

			// 12 heartbeats 5s apart: the in-memory liveness clock moves on every one, the disk file must not.
			const writes: number[] = [];
			const memorySamples: number[] = [];
			for (let i = 1; i <= 12; i += 1) {
				clock += 5_000;
				tracker.observe("w1", { kind: "tool_update", tool: "bash" });
				writes.push(writeCount(file, inode));
				if (writes.at(-1)) inode = statSync(file).ino;
				memorySamples.push(tracker.get("w1")?.lastEventAt ?? 0);
				expect(tracker.revisionCount, "a heartbeat never bumps the revision").toBe(revisionBefore);
			}
			expect(Math.max(...memorySamples), "the in-memory liveness timestamp must move on every beat").toBe(clock);
			const diskWrites = writes.reduce((sum, hit) => sum + hit, 0);
			expect(diskWrites, `12 heartbeats must not produce 12 atomic writes (got ${diskWrites})`).toBeLessThanOrEqual(2);
			expect(diskWrites, "the throttle must still let a heartbeat through so a remote reader sees a fresh timestamp").toBeGreaterThanOrEqual(1);
			const persisted = getStatus(paths, "w1");
			expect(persisted?.state, "a remote reader still sees the member as running").toBe(diskAfterStart?.state ?? "running");
			expect(persisted?.currentToolName, "a remote reader still sees which tool is running").toBe("bash");
			expect(persisted?.lastEventAt ?? 0, "the throttled write still carries a recent liveness timestamp").toBeLessThanOrEqual(clock);

			// Mid-run tool_end stays throttled within the 2s write window to avoid 10+ concurrent tool loops stalling the foreground,
			// and persists as soon as the 2s throttle window elapses (or immediately on a state transition like waiting/settled).
			clock += 2_000;
			inode = statSync(file).ino;
			tracker.observe("w1", { kind: "tool_end", tool: "bash", isError: false });
			expect(writeCount(file, inode), "ending the tool after the throttle window must write the fresh state").toBe(1);
			expect(getStatus(paths, "w1")?.currentToolName).toBeUndefined();
		} finally {
			nowSpy.mockRestore();
		}
	});
});

describe("status-waiting-prior-run", () => {
	const dirs: string[] = [];

	function freshTracker(tag: string): { paths: OrdonPaths; tracker: StatusTracker } {
		const dir = mkdtempSync(join(tmpdir(), `ordon-waiting-prior-${tag}-`));
		dirs.push(dir);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
		return { paths, tracker };
	}

	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("status waiting: pause -> resume -> wait -> interrupt preserves the prior run total", () => {
		const now = Date.now;
		let clock = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		try {
			const { paths, tracker } = freshTracker("interrupt");
			tracker.begin("w1", "T-1");
			clock += 90_000;
			const paused = tracker.markPaused("w1", "T-1");
			expect(paused.priorRunMs, `pause keeps 90s: ${JSON.stringify(paused)}`).toBe(90_000);
			clock += 20_000;
			const resumed = tracker.begin("w1", "T-1", { resuming: true });
			expect(resumed.priorRunMs, `resume keeps 90s: ${JSON.stringify(resumed)}`).toBe(90_000);
			clock += 10_000;
			tracker.observe("w1", { kind: "waiting" });
			expect(tracker.get("w1")?.priorRunMs, `waiting keeps 100s: ${JSON.stringify(tracker.get("w1"))}`).toBe(100_000);
			clock += 25_000;
			const interrupted = tracker.markPaused("w1", "T-1");
			expect(interrupted.priorRunMs, `interrupting while waiting keeps all 125s without duplicating: ${JSON.stringify(interrupted)}`).toBe(125_000);
			expect(interrupted.totalActiveMs, `total matches prior exactly once: ${JSON.stringify(interrupted)}`).toBe(125_000);
			expect(getStatus(paths, "w1")?.priorRunMs, "persisted status keeps the same prior").toBe(125_000);
		} finally {
			Date.now = now;
		}
	});

	it("status waiting: waiting -> active continuation keeps prior and adds later segments once", () => {
		const now = Date.now;
		let clock = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		try {
			const { paths, tracker } = freshTracker("continue");
			tracker.begin("w1", "T-1");
			clock += 90_000;
			tracker.markPaused("w1", "T-1");
			clock += 20_000;
			tracker.begin("w1", "T-1", { resuming: true });
			clock += 10_000;
			tracker.observe("w1", { kind: "waiting" });
			expect(tracker.get("w1")?.priorRunMs, `waiting keeps 100s: ${JSON.stringify(tracker.get("w1"))}`).toBe(100_000);
			clock += 25_000;
			tracker.observe("w1", { kind: "request_start" });
			const running = tracker.get("w1");
			expect(running?.state, "activity resumes running").toBe("running");
			expect(running?.priorRunMs, `waiting -> running keeps 125s: ${JSON.stringify(running)}`).toBe(125_000);
			expect(running?.totalActiveMs, `waiting -> running adds wait once: ${JSON.stringify(running)}`).toBe(125_000);
			clock += 15_000;
			const interrupted = tracker.markPaused("w1", "T-1");
			expect(interrupted.priorRunMs, `next interrupt equals 140s with no duplicate timing: ${JSON.stringify(interrupted)}`).toBe(140_000);
			expect(interrupted.totalActiveMs, `total also equals 140s: ${JSON.stringify(interrupted)}`).toBe(140_000);
			expect(getStatus(paths, "w1")?.priorRunMs, "persisted status keeps 140s").toBe(140_000);
		} finally {
			Date.now = now;
		}
	});
});
