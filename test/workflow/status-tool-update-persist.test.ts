import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { statusFile, stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, getStatus, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StatusTracker } from "../../src/workflow/status.ts";

const dirs: string[] = [];

function freshTracker(tag: string): { file: string; paths: StewardPaths; tracker: StatusTracker } {
	const dir = mkdtempSync(join(tmpdir(), `steward-heartbeat-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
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

		// A real state event always writes immediately, even right after a suppressed heartbeat.
		clock += 1_000;
		inode = statSync(file).ino;
		tracker.observe("w1", { kind: "tool_end", tool: "bash", isError: false });
		expect(writeCount(file, inode), "ending the tool must write the fresh state at once").toBe(1);
		expect(getStatus(paths, "w1")?.currentToolName).toBeUndefined();
	} finally {
		nowSpy.mockRestore();
	}
});
