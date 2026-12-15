import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, getStatus, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StatusTracker } from "../../src/workflow/status.ts";

const dirs: string[] = [];

function freshTracker(tag: string): { paths: StewardPaths; tracker: StatusTracker } {
	const dir = mkdtempSync(join(tmpdir(), `steward-waiting-prior-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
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
