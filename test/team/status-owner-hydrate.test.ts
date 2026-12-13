import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { statusFile } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG, type MemberStatus } from "../../src/team/types.js";
import { StatusTracker } from "../../src/workflow/status.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject, trackChild, trackRuntime } from "../helpers/fixture.js";

function projectWithWorker(tag: string) {
	const fixture = freshProject(tag);
	hireMembers(fixture.team, fixture.paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
	saveTeam(fixture.paths, fixture.team);
	return fixture;
}

function readStatus(membersDir: string, name: string): MemberStatus {
	return JSON.parse(readFileSync(statusFile({ members: membersDir }, name), "utf8")) as MemberStatus;
}

it("status: hydrate keeps a run owned by another live tracker and recovers it after that tracker stops", () => {
	const { paths } = projectWithWorker("status-owner-live");
	const statusDir = paths.members;
	const tracker1 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	const tracker2 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	try {
		tracker1.begin("w1", "t-shared");
		const owned = readStatus(statusDir, "w1");
		expect(owned.state).toBe("running");

		tracker2.hydrate();
		expect(tracker2.get("w1")?.state, "a second tracker must not turn another live run into interrupted").toBe("running");
		expect(readStatus(statusDir, "w1").state, "hydrate must not rewrite a live owner's status").toBe("running");
		expect(owned.runOwner?.pid, "the open run records its owner").toBe(process.pid);
		expect(owned.runOwner?.instanceId, "the open run records a tracker identity").toBeTruthy();
		const later = Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 2;
		expect(tracker2.tick(later), "a foreign live run must not be marked stuck").toHaveLength(0);
		expect(readStatus(statusDir, "w1").state, "a foreign tick must not rewrite the owner's file").toBe("running");

		tracker1.stop();
		tracker2.tick(later + DEFAULT_CONFIG.stallTimeoutMs);
		expect(tracker2.get("w1")?.state, "the run becomes interrupted once its owner is gone").toBe("interrupted");
		expect(readStatus(statusDir, "w1").state, "the abandoned run is persisted as interrupted").toBe("interrupted");
		expect(readStatus(statusDir, "w1").runOwner, "recovered statuses clear the stale owner").toBeUndefined();
	} finally {
		tracker1.stop();
		tracker2.stop();
	}
});

it("status: tick adopts a live owner that starts after local recovery", () => {
	const { paths } = projectWithWorker("status-owner-adopt");
	const statusDir = paths.members;
	const tracker1 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	const tracker2 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	try {
		tracker1.begin("w1", "t-first");
		tracker2.hydrate();
		tracker1.stop();
		tracker2.tick(Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 2);
		expect(tracker2.get("w1")?.state).toBe("interrupted");

		tracker1.start();
		tracker1.begin("w1", "t-second");
		tracker2.tick(Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 2);
		expect(tracker2.get("w1")?.state, "a new live owner must be adopted, not overwritten").toBe("running");
		expect(readStatus(statusDir, "w1").state, "the mirror must not rewrite the live owner's status").toBe("running");
	} finally {
		tracker1.stop();
		tracker2.stop();
	}
});

it("status: flushActiveDurations skips a foreign run segment", () => {
	const { paths } = projectWithWorker("status-owner-flush");
	const tracker1 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	let activeMs: number | undefined;
	const tracker2 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {}, (_, ms) => {
		activeMs = ms;
	});
	try {
		tracker1.begin("w1", "t-shared");
		const owned = readStatus(paths.members, "w1");
		tracker2.hydrate();
		tracker2.flushActiveDurations(Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 3);
		expect(tracker2.get("w1")?.totalActiveMs, "a mirrored segment must not enter local active time").toBe(owned.totalActiveMs);
		expect(activeMs, "a mirrored segment must not be reported to team.json").toBeUndefined();
		expect(readStatus(paths.members, "w1")
			.totalActiveMs, "flush must not rewrite the owner's file").toBe(owned.totalActiveMs);
	} finally {
		tracker1.stop();
		tracker2.stop();
	}
});

it("status: a vanished owner file drops the mirrored segment instead of billing it locally", () => {
	const { paths } = projectWithWorker("status-owner-vanish");
	const tracker1 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	let activeMs: number | undefined;
	const tracker2 = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {}, (_, ms) => {
		activeMs = ms;
	});
	const now = Date.now();
	try {
		tracker1.begin("w1", "t-shared");
		const owned = readStatus(paths.members, "w1");
		tracker2.hydrate();
		expect(tracker2.get("w1")?.state, "the live owner is mirrored").toBe("running");

		unlinkSync(statusFile(paths, "w1"));
		tracker2.tick(now + DEFAULT_CONFIG.stallTimeoutMs * 3);
		expect(tracker2.get("w1")?.state, "a vanished owner file leaves no live mirrored segment").toBe("idle");

		tracker2.flushActiveDurations(now + DEFAULT_CONFIG.stallTimeoutMs * 4);
		expect(tracker2.get("w1")?.totalActiveMs, "the vanished owner's segment must not be billed locally").toBe(owned.totalActiveMs);
		expect(activeMs, "the vanished owner's segment must not be reported to team.json").toBeUndefined();
	} finally {
		tracker1.stop();
		tracker2.stop();
	}
});

it("runtime: a second runtime start preserves the first runtime's live member", () => {
	const { dir, paths } = projectWithWorker("status-owner-runtime");
	const runtime1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime1);
	trackRuntime(runtime2);
	try {
		runtime1.start();
		runtime1.tracker.begin("w1", "t-shared");
		runtime2.start();
		expect(runtime2.tracker.get("w1")?.state, "the second runtime must not interrupt the first runtime's live member").toBe("running");
		expect(readStatus(paths.members, "w1").state, "the second runtime must not rewrite the first runtime's status").toBe("running");

		runtime1.stop();
		runtime2.tracker.tick(Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 3);
		expect(runtime2.tracker.get("w1")?.state, "the member is recovered once the first runtime stops").toBe("interrupted");
	} finally {
		runtime2.stop();
	}
});

it("runtime: another runtime mirrors the owner finishing as idle", () => {
	const { dir, paths } = projectWithWorker("status-owner-finish");
	const runtime1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime1);
	trackRuntime(runtime2);
	try {
		runtime1.start();
		runtime1.tracker.begin("w1", "t-shared");
		runtime2.start();
		expect(runtime2.tracker.get("w1")?.state).toBe("running");

		runtime1.tracker.finish("w1");
		runtime2.tracker.tick(Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 3);
		expect(runtime2.tracker.get("w1")?.state, "the mirror converges to the owner's idle status").toBe("idle");
		expect(readStatus(paths.members, "w1").state, "the second runtime never writes its mirror").toBe("idle");
	} finally {
		runtime2.stop();
	}
});

it("status: hydrate still recovers a run whose real process crashed", async () => {
	const { paths } = projectWithWorker("status-owner-crash");
	const statusPath = statusFile(paths, "w1");
	mkdirSync(dirname(statusPath), { recursive: true });
	const now = Date.now() - 5000;
	const script = `
const fs = require("node:fs");
let ticks = null;
try {
  const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8");
  ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
} catch {}
fs.writeFileSync(${JSON.stringify(statusPath)}, JSON.stringify({
  name: "w1",
  state: "running",
  lastEventAt: ${now},
  runStartedAt: ${now},
  totalActiveMs: 5000,
  runOwner: { pid: process.pid, ...(Number.isFinite(ticks) ? { startTicks: ticks } : {}) }
}));
`;
	const child = trackChild(spawn(process.execPath, ["-e", script], { stdio: "ignore" }));
	const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
	expect(exitCode, "the crash-simulation child must write its status and exit").toBe(0);

	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	try {
		tracker.hydrate();
		expect(tracker.get("w1")?.state, "an owner whose process is gone is still recovered").toBe("interrupted");
		expect(readStatus(paths.members, "w1").state, "crash recovery rewrites the abandoned status").toBe("interrupted");
		expect(readStatus(paths.members, "w1").runOwner, "crash recovery clears the dead owner").toBeUndefined();
	} finally {
		tracker.stop();
	}
});

it("status: local observe(tool_start) stays running instead of being clobbered to idle when taking over a foreign mirror", () => {
	const { dir } = projectWithWorker("status-foreign-observe");
	const runtime1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime1);
	trackRuntime(runtime2);
	try {
		runtime1.start();
		runtime1.tracker.begin("w1", "t-foreign");
		runtime2.start();
		expect(runtime2.tracker.get("w1")?.state).toBe("running");
		expect(runtime2.tracker.isForeignRun("w1")).toBe(true);

		// A local observe(tool_start) without a prior agent_start must take over as running with tool info,
		// not be wiped back to idle by releaseForeign().
		runtime2.tracker.observe("w1", { kind: "tool_start", generation: 1, tool: "read", args: { path: "README.md" } });
		const after = runtime2.tracker.get("w1");
		expect(after?.state).toBe("running");
		expect(after?.currentToolName).toBe("read");
		expect(after?.runStartedAt).toBeTypeOf("number");
		expect(runtime2.tracker.isForeignRun("w1")).toBe(false);
	} finally {
		runtime2.stop();
	}
});

it("status: idle foreign member leaves foreignRuns so local persist writes succeed", () => {
	const { dir, paths } = projectWithWorker("status-foreign-idle-release");
	const runtime1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime1);
	trackRuntime(runtime2);
	try {
		runtime1.start();
		runtime1.tracker.begin("w1", "t-foreign");
		runtime2.start();
		expect(runtime2.tracker.isForeignRun("w1")).toBe(true);

		// Owner finishes normally (idle while owner process is still alive): mirror must drop foreignRuns.
		runtime1.tracker.finish("w1");
		runtime2.tracker.tick(Date.now() + DEFAULT_CONFIG.stallTimeoutMs * 3);
		expect(runtime2.tracker.get("w1")?.state).toBe("idle");
		expect(runtime2.tracker.isForeignRun("w1"), "an idle foreign member must not stay pinned in foreignRuns").toBe(false);

		// Local persist must now land on disk instead of silently returning early.
		runtime2.tracker.setPlan("w1", { done: 1, total: 2, current: "step 2" });
		const persisted = readStatus(paths.members, "w1");
		expect(persisted.planDone).toBe(1);
		expect(persisted.planTotal).toBe(2);
	} finally {
		runtime2.stop();
	}
});
