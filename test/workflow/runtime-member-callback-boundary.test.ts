import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { RackEvent } from "../../src/rack/rack-protocol.js";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];
const originalCrashLog = process.env.PI_STEWARD_CRASH_LOG;

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	while (tmpDirs.length > 0) {
		rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
	if (originalCrashLog === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
	else process.env.PI_STEWARD_CRASH_LOG = originalCrashLog;
});

function setup(warnings: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "steward-cb-boundary-"));
	tmpDirs.push(dir);
	const crashLog = join(dir, "crash.log");
	process.env.PI_STEWARD_CRASH_LOG = crashLog;
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-cb-boundary",
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
		onChange: () => {},
	});
	runtimes.push(rt);

	let memberHandler: ((member: string, event: RackEvent) => void) | undefined;
	const originalMemberEvent = rt.pool.onMemberEvent.bind(rt.pool);
	rt.pool.onMemberEvent = (handler) => {
		memberHandler = handler;
		originalMemberEvent(handler);
	};
	let recoveredHandler: ((member: string) => void) | undefined;
	const originalRecovered = rt.pool.onMemberRecovered.bind(rt.pool);
	rt.pool.onMemberRecovered = (handler) => {
		recoveredHandler = handler;
		originalRecovered(handler);
	};
	rt.start();
	warnings.length = 0;
	return {
		rt,
		paths,
		crashLog,
		memberHandler: (): ((member: string, event: RackEvent) => void) => {
			if (!memberHandler) throw new Error("member event handler was not registered");
			return memberHandler;
		},
		recoveredHandler: (): ((member: string) => void) => {
			if (!recoveredHandler) throw new Error("recovered handler was not registered");
			return recoveredHandler;
		},
	};
}

it("member event callback contains sync throws and rejected async handlers with redacted warnings and crash log", async () => {
	const warnings: string[] = [];
	const ctx = setup(warnings);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		const originalReload = ctx.rt.reload.bind(ctx.rt);
		ctx.rt.reload = () => {
			throw new Error("sync boom Authorization: Bearer sync-secret-token");
		};
		const reportEvent: RackEvent = { kind: "report", generation: 1, text: "hello", escalate: false };
		expect(() => ctx.memberHandler()("w1", reportEvent)).not.toThrow();
		ctx.rt.reload = originalReload;

		const internals = ctx.rt as unknown as {
			delivery: { handleMemberTalk: (actor: unknown, event: RackEvent) => Promise<void> };
		};
		const originalTalk = internals.delivery.handleMemberTalk;
		internals.delivery.handleMemberTalk = async () => {
			throw new Error("async boom Bearer async-secret-token");
		};
		const talkEvent: RackEvent = { kind: "talk", requestId: "req-1", generation: 1, target: "boss", text: "hello" };
		expect(() => ctx.memberHandler()("w1", talkEvent)).not.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 25));
		internals.delivery.handleMemberTalk = originalTalk;

		expect(unhandled).toEqual([]);
		expect(warnings).toHaveLength(2);
		expect(warnings.join("\n")).toContain("runtime-member-event callback failed for w1");
		expect(warnings.join("\n")).toContain("[REDACTED]");
		expect(warnings.join("\n")).not.toContain("sync-secret-token");
		expect(warnings.join("\n")).not.toContain("async-secret-token");
		const log = readFileSync(ctx.crashLog, "utf8");
		expect(log).toContain("[runtime-member-event]");
		expect(log).toContain("callback failed for w1");
		expect(log).not.toContain("sync-secret-token");
		expect(log).not.toContain("async-secret-token");
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("member recovered callback contains sync throws and rejected async handovers", async () => {
	const warnings: string[] = [];
	const ctx = setup(warnings);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		const tracker = ctx.rt.tracker as unknown as { markAlive: (member: string) => void };
		const originalMarkAlive = tracker.markAlive;
		tracker.markAlive = () => {
			throw new Error("recover sync Bearer recover-sync-secret");
		};
		expect(() => ctx.recoveredHandler()("w1")).not.toThrow();
		tracker.markAlive = originalMarkAlive;

		ctx.rt.team.members.w1!.department = "old-dept";
		const roster = ctx.rt as unknown as {
			roster: { deliverHandover: (department: string) => Promise<unknown> };
		};
		const originalHandover = roster.roster.deliverHandover;
		roster.roster.deliverHandover = async () => {
			throw new Error("recover async Bearer recover-async-secret");
		};
		const diskTeam = loadTeam(ctx.paths);
		diskTeam.departments.push({ name: "ops", manager: "", members: ["w1"] });
		diskTeam.members.w1!.department = "ops";
		saveTeam(ctx.paths, diskTeam);
		expect(() => ctx.recoveredHandler()("w1")).not.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 25));
		roster.roster.deliverHandover = originalHandover;

		expect(unhandled).toEqual([]);
		expect(warnings).toHaveLength(2);
		expect(warnings.join("\n")).toContain("runtime-member-recovered callback failed for w1");
		expect(warnings.join("\n")).toContain("[REDACTED]");
		expect(warnings.join("\n")).not.toContain("recover-sync-secret");
		expect(warnings.join("\n")).not.toContain("recover-async-secret");
		const log = readFileSync(ctx.crashLog, "utf8");
		expect(log).toContain("[runtime-member-recovered]");
		expect(log).toContain("callback failed for w1");
		expect(log).not.toContain("recover-sync-secret");
		expect(log).not.toContain("recover-async-secret");
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("member recovered callback reloads the roster before delivering handover to the current department", () => {
	const warnings: string[] = [];
	const ctx = setup(warnings);
	const roster = ctx.rt as unknown as {
		roster: { deliverHandover: (department: string) => Promise<unknown> };
	};
	const originalHandover = roster.roster.deliverHandover;
	const delivered: string[] = [];
	roster.roster.deliverHandover = async (department) => {
		delivered.push(department);
		return 0;
	};
	try {
		ctx.rt.team.members.w1!.department = "old-dept";
		const moved = loadTeam(ctx.paths);
		moved.departments.push({ name: "new-dept", manager: "", members: ["w1"] });
		moved.members.w1!.department = "new-dept";
		saveTeam(ctx.paths, moved);
		ctx.recoveredHandler()("w1");
		expect(delivered, "must use the freshly reloaded department, not the stale in-memory one").toEqual(["new-dept"]);

		ctx.rt.team.members.w1!.department = "stale-dept";
		const fired = loadTeam(ctx.paths);
		fired.members.w1!.department = "";
		saveTeam(ctx.paths, fired);
		ctx.recoveredHandler()("w1");
		expect(delivered, "a member fired from the old department must not receive its stale handover").toEqual(["new-dept"]);
	} finally {
		roster.roster.deliverHandover = originalHandover;
	}
});
