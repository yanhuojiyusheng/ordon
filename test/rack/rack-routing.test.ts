import { expect, it } from "vitest";
import { execFileSync, type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import registerSteward from "../../src/extension/steward.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { ENV_HINT_BUILD } from "../../src/rack/host.ts";
import {
	ALL_RACK_EVENT_KINDS,
	isRackEvent,
	memberLanguageOf,
	memberRpcCancelReply,
	memberRpcNotSentReply,
	memberRpcTimeoutReply,
	resolveConfiguredModelForMember,
} from "../../src/rack/rack-protocol.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StatusTracker } from "../../src/workflow/status.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { dispatchMemberRequest } from "../../src/tools/member/request.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { type FakeTimer, poolState, rackState, runtimeState } from "./_rack-internals.ts";
import { isProcessAlive } from "../helpers/process-tree.ts";
import { compileRackInto } from "./compile-rack.ts";

/** Project root (this file lives in `<root>/test/rack/`), the `root` constant of the same name from the old domain. */
const root = fileURLToPath(new URL("../..", import.meta.url));

// The rack process's "go offline / respawn" routing: a spawn failure must report dead and back off to respawn, exactly like a crash.
//
// The defect measured earlier: calling `RackProcess.send()` with a nonexistent cwd makes node emit only error + close
// (exitCode=-2, never exit), so the layer above never sees a single crash, the child stays in the pool, and the respawn backoff
// never kicks in either (every send spawns once more). All three outcomes are pinned here:
// cannot start, started then SIGKILLed, and an explicit shutdown.
const { RackProcess, rackRuntime, typeScriptEnvironmentHint } = hostModule;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Generous handshake budget for spawning real Node child processes under heavy host CPU load (resolves immediately on reply). */
const RACK_HANDSHAKE_MS = 20_000;

/** The result of `Array.find` must be readable directly: a missing one means the fixture never reached the expected branch, and blowing up exposes it earlier than an assertion. */
const must = <T>(value: T | undefined, what: string): T => {
	if (!value) throw new Error(`fixture is missing ${what}`);
	return value;
};

/** The private `child` only exists once the child process is up: crash/signal cases assert it is there first. */
const childOf = (rack: InstanceType<typeof hostModule.RackProcess>) => {
	const child = rackState(rack).child;
	if (!child) throw new Error("the rack child process must be up");
	return child;
};

/** These cases use a virtual clock instead of the real `setTimeout`: taking over the globalThis timers means working around the Timeout overload types. */
const timerHost = globalThis as unknown as { setTimeout: unknown; clearTimeout: unknown };
/** The global marker the extension entry point uses to block same-process recursive loading (not part of the standard global types). */
const flagHost = globalThis as { __piStewardInRack?: boolean };

/** `server.address()` is a string for a unix socket: only TCP is listened on here, so the assertion takes the port directly. */
const portOf = (server: ReturnType<typeof createServer>): number => {
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error(`the model stub must listen on TCP: ${address}`);
	return address.port;
};

/** Wait until `predicate()` is true, at most `timeoutMs`; returns whether it got there. */
async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

/** Each case gets its own crash log, which also isolates the host's ~/.pi/steward. */
function crashScope() {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-routing-"));
	trackTempDir(dir);
	const file = join(dir, "crash.log");
	const saved = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = file;
	return {
		file,
		entries: (source?: string): string[] => {
			if (!existsSync(file)) return [];
			const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.startsWith("====="));
			return source ? lines.filter((line) => line.includes(`[${source}]`)) : lines;
		},
		restore: () => {
			// The host may never have set this variable at all: assigning would leave the string "undefined" behind.
			if (saved === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
			else process.env.PI_STEWARD_CRASH_LOG = saved;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

it("rack-routing: a spawn failure (missing cwd) must report offline, back off and respawn, and one failure emits exactly one event", async () => {
	const scope = crashScope();
	const missing = join(tmpdir(), `steward-rack-missing-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-spawn-fail", missing);
	const crashes: Array<{ reason: string; members: string[] }> = [];
	rack.onCrash((reason, members) => crashes.push({ reason, members }));
	try {
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		// Leave enough of a window to observe later respawns: once the backoff is broken, this sees hundreds instead of a few.
		await sleep(1400);
		expect(crashes.length, `a spawn failure must report offline and really respawn: ${crashes.length} actually`).toBeGreaterThanOrEqual(2);
		expect(crashes.length, `respawns must follow the backoff (200ms→5s cap, at most 5), so 1.4s must not exhaust it: ${crashes.length} actually`).toBeLessThanOrEqual(6);
		expect(crashes.every(
				(item) => item.reason.includes("spawn failed") && item.reason.includes("ENOENT") && item.reason.includes(missing),
			), `the offline reason must point at the spawn failure itself with the cwd, not "exited (code=-2)": ${crashes[0]?.reason}`).toBeTruthy();
		// "One failure emits exactly one event": the spawn-failure crash log is written by the error handler, and the
		// settle handler must reuse it; if both handlers reported, this would double.
		const spawnErrors = scope.entries("rack-spawn-error");
		expect(spawnErrors.length, `each spawn failure yields exactly one log line and one offline notice: ${spawnErrors.length} logs vs ${crashes.length} notices`).toBe(crashes.length);
		expect(scope.entries("rack-exit").length, "a spawn failure must not be logged as rack-exit").toBe(0);
		const pool = rack;
		expect(rackState(pool).dead, "settling must report this generation dead outward").toBe(true);
		expect(rackState(pool).child, "no unstartable child may stay attached to the pool after settling").toBe(undefined);
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
	}
});

it("rack-routing: retrying immediately after an await rejects still reports each generation offline once (edge)", async () => {
	const scope = crashScope();
	const missing = join(tmpdir(), `steward-rack-retry-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-retry", missing);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		// The first generation's close often arrives after "the second spawn already replaced this.child":
		// settling only on close would let the reference guard drop this offline notice as a stale process.
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		// Key: by the moment the await rejects the offline notice is already sent (settling happened in error),
		// without waiting for that close which a newer generation may preempt. The old implementation saw 0 here.
		const afterFirst = crashes.length;
		expect(afterFirst, `the offline notice must already be sent when the await rejects (without waiting for close): ${afterFirst} actually`).toBeGreaterThanOrEqual(1);
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		await sleep(200);
		expect(crashes.length, `the retried generation must report offline as well: ${afterFirst} → ${crashes.length}`).toBeGreaterThan(afterFirst);
		// The background backoff spawns a few more generations, so the log count must match the notification count one to one (one failure, one event).
		expect(scope.entries("rack-spawn-error").length, `each failure yields exactly one log line and one notice: ${scope.entries("rack-spawn-error").length} logs vs ${crashes.length} notices`).toBe(crashes.length);
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
	}
});

it("rack-routing: fixing the cwd after a spawn failure brings the next dispatch back online", async () => {
	const scope = crashScope();
	const dir = join(tmpdir(), `steward-rack-recover-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-recover", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		await rack.send({ type: "ping" }, 1500).catch(() => undefined);
		expect(await until(() => crashes.length > 0, 1500), "a missing cwd must report offline first").toBeTruthy();
		expect(rack.isUp, "generations that cannot start are never online").toBe(false);
		// With cwd fixed: the previous generation is dead, and a real dispatch must not be blocked by the backoff (ensure only voids the old timer).
		mkdirSync(dir, { recursive: true });
		const crashedBefore = crashes.length;
		// `isUp` alone is not enough: only a real reply from the child counts as "really alive".
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, `after fixing the cwd, hello should return a real pid: ${JSON.stringify(hello)}`).toBe("number");
		await sleep(300);
		expect(crashes.length, `no extra offline notices after a successful start: ${crashes.length - crashedBefore} spurious`).toBe(crashedBefore);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: a SIGKILL after a normal start still reports one crash and respawns (no exit-path regression)", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-kill-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-kill", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, RACK_HANDSHAKE_MS).catch(() => undefined);
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "the rack child process should start normally").toBeTruthy();
		const pool = rack;
		childOf(pool).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "a kill must report offline").toBeTruthy();
		await sleep(300);
		expect(crashes.length, `both exit and close arrive but must settle once: ${crashes.length} actually`).toBe(1);
		expect(crashes[0]?.includes("signal=SIGKILL"), `the offline reason must carry the signal: ${crashes[0]}`).toBeTruthy();
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "the first crash respawns immediately, without waiting for the backoff").toBeTruthy();
		expect(scope.entries("rack-exit").length, "a normal exit writes exactly one crash log line").toBe(1);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: an abnormal rack exit group-kills and reaps the grandchild, so no orphan keeps writing to the worktree", async (ctx) => {
	if (process.platform === "win32") {
		ctx.skip("Windows has no POSIX process-group semantics, so the negative-PID group kill cannot be tested");
		return;
	}
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-orphan-"));
	trackTempDir(dir);
	const heartbeat = join(dir, "grandchild.hb");
	const leaderClaim = join(dir, "leader.claim");
	const entry = join(dir, "probe-rack.mjs");
	// Probe: the first-generation leader starts a grandchild that appends bytes to heartbeat every 100ms (simulating an orphan bash inside a worktree);
	// the new leader after a respawn sees the claim already exists and does not start the grandchild, so the heartbeat count is not polluted.
	writeFileSync(
		entry,
		[
			'import { spawn } from "node:child_process";',
			'import { appendFileSync, writeFileSync } from "node:fs";',
			`const heartbeat = ${JSON.stringify(heartbeat)};`,
			`const heartbeatPid = ${JSON.stringify(`${heartbeat}.pid`)};`,
			`const claim = ${JSON.stringify(leaderClaim)};`,
			"let first = false;",
			'try { writeFileSync(claim, "1", { flag: "wx" }); first = true; } catch { first = false; }',
			"if (first) {",
			"\tconst code = `const fs = require(\"node:fs\"); fs.writeFileSync(${JSON.stringify(heartbeatPid)}, String(process.pid)); setInterval(() => fs.appendFileSync(${JSON.stringify(heartbeat)}, \"x\"), 100); setInterval(() => {}, 1000);`;",
			'\tspawn(process.execPath, ["-e", code], { stdio: "ignore" });',
			"}",
			'process.stdin.resume();',
			'process.stdin.on("data", () => {});',
			"setInterval(() => {}, 1000);",
		].join("\n"),
	);
	const rack = new RackProcess("rack-orphan", dir, true, undefined, true, { entry });
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, 500).catch(() => undefined);
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "the probe rack should start").toBeTruthy();
		const pidFile = `${heartbeat}.pid`;
		expect(await until(() => existsSync(pidFile) && existsSync(heartbeat), RACK_HANDSHAKE_MS), "the grandchild should write its pid and heartbeat").toBeTruthy();
		const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
		expect(Number.isInteger(grandchildPid) && grandchildPid > 0, `invalid grandchild pid: ${grandchildPid}`).toBeTruthy();
		await sleep(300);
		// Kill only the leader (not the process group): the old implementation settled without a group kill, so the grandchild kept writing to the same worktree.
		childOf(rack).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, RACK_HANDSHAKE_MS), "the leader should exit first and settle once").toBeTruthy();
		const before = readFileSync(heartbeat, "utf8").length;
		await sleep(800);
		const after = existsSync(heartbeat) ? readFileSync(heartbeat, "utf8").length : 0;
		const alive = isProcessAlive(grandchildPid);
		expect(after === before && !alive, `the group kill on settling must reap the grandchild and stop writes: before=${before} after=${after} alive=${alive}`).toBeTruthy();
	} finally {
		const pidFile = `${heartbeat}.pid`;
		if (existsSync(pidFile)) {
			try {
				process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
			} catch {
				// Already reclaimed by the group kill.
			}
		}
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: an error received while the process is already running is not passed off as a spawn failure, and the later exit log stays clean", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-live-error-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-live-error", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, "the rack should start normally first").toBe("number");
		// An error carrying a pid (a failed kill, say) is not "never started", so it must not rewrite the settlement reason.
		childOf(rack).emit?.("error", new Error("boom-while-running"));
		childOf(rack).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "a kill must still report offline").toBeTruthy();
		await sleep(200);
		expect(crashes.length, `one exit reports once: ${crashes.length} actually`).toBe(1);
		expect(!crashes[0]?.includes("spawn failed"), `an error carrying a pid must not rewrite the exit as spawn failed: ${crashes[0]}`).toBeTruthy();
		expect(crashes[0]?.includes("signal=SIGKILL"), `exit settlement must keep the real signal: ${crashes[0]}`).toBeTruthy();
		expect(scope.entries("rack-exit").length, `exit should write its own crash log line: ${scope.entries("rack-exit").length}`).toBe(1);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: a respawn after a crash that again hits a spawn failure must not drop not-yet-reattached members (real regression)", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-pending-"));
	trackTempDir(dir);
	const moved = `${dir}-moved`;
	const rack = new RackProcess("rack-pending", dir);
	const crashes: string[] = [];
	const recovered = [];
	rack.onCrash((reason) => crashes.push(reason));
	rack.onRecover((name) => recovered.push(name));
	// Impersonate "w1 ran in this generation": exit settlement accounts by spawned.
	rackState(rack).spawned.add("w1");
	rack.rememberSession("w1", join(dir, "w1.jsonl"));
	rack.rememberRole("w1", "worker", "You are a worker");
	const sent: Array<Record<string, unknown>> = [];
	const originalSend = rack.send.bind(rack);
	rack.send = (cmd, timeoutMs) => {
		sent.push({ type: cmd.type, name: cmd.name });
		return originalSend(cmd, timeoutMs);
	};
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, `the rack should start normally first: ${JSON.stringify(hello)}`).toBe("number");
		const pool = rack;
		// Lao Chen's site: the rack's cwd is renamed -> SIGKILL -> the first respawn hits ENOENT -> then the directory is renamed back.
		renameSync(dir, moved);
		childOf(pool).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "a kill must report offline").toBeTruthy();
		expect(await until(() => crashes.some((reason) => reason.includes("spawn failed")), 4000), "with an unusable cwd the respawn itself must fail and report spawn failed").toBeTruthy();
		// Key: the generation whose spawn failed never spawned anyone, so an empty roster must not overwrite "members not yet reattached".
		expect(rackState(pool).pendingRecover.has("w1"), "after a respawn spawn failure the pending-recovery list must not be emptied").toBeTruthy();
		renameSync(moved, dir);
		const again = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof again.pid, `hello should work once the cwd is back: ${JSON.stringify(again)}`).toBe("number");
		expect(await until(() => sent.some((frame) => frame.type === "spawn" && frame.name === "w1"), 5000), `the w1 session must be replayed after recovery, otherwise the member is stuck at "process alive, session gone": ${JSON.stringify(sent.slice(-6))}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(moved, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: an explicit shutdown reports no crash and never respawns", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-shutdown-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-shutdown", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, RACK_HANDSHAKE_MS).catch(() => undefined);
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "the rack child process should start normally").toBeTruthy();
		await rack.shutdown();
		await sleep(300);
		expect(crashes.length, `an explicit shutdown is not a crash: ${crashes.length} reported`).toBe(0);
		const pool = rack;
		expect(rackState(pool).child === undefined && rackState(pool).respawnTimer === undefined, "no child or backoff timer may remain after shutdown").toBeTruthy();
		expect(rack.isUp, "shutdown must report offline").toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

// ---- TypeScript erase support: source startup diagnostics on a distribution Node (Amaro disabled at build time) ----
//
// The review department measured `process.config.variables.node_use_amaro === false` on /usr/bin/node v22.22.1:
// a source rack fails with `ERR_NO_TYPESCRIPT` as soon as it starts. This used to be treated as an ordinary crash: 5 backoff respawns and 5 crash
// log lines, with the user only seeing "exited (code=1)" and learning neither that the environment is incompatible nor that another Node is needed. Pinned here:
// 1) an incompatible environment gets an actionable hint, with no spawn, no respawn scheduled and no crash noise;
// 2) capability is judged only by the build-time node_use_amaro; the parent's `--no-experimental-strip-types` does not count as missing capability;
// 3) the compiled rack.js still says hello on a distribution Node.

const TS_STRIP_FLAG = "--experimental-strip-types";
const DISTRO_NODE = "/usr/bin/node";
/** Node's own full line when "this machine was not compiled with TS erase" (verbatim from a distribution v22.22.1). */
const NO_TYPESCRIPT_LINE = "Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support";
const NO_TYPESCRIPT_STDERR = `${NO_TYPESCRIPT_LINE}\n`;

/** Run one minimal child process: only "non-zero exit + Node's full error line" counts as "erase disabled at build time on this machine". */
function probeTypeScriptStrip(bin = process.execPath, flags = [TS_STRIP_FLAG]) {
	const result = spawnSync(bin, [...flags, "-e", "const answer: number = 1; console.log(answer)"], { encoding: "utf8", timeout: 15_000 });
	const stderr = result.stderr ?? "";
	const unsupported = result.status !== 0 && stderr.split("\n").some((line) => line.trimEnd() === NO_TYPESCRIPT_LINE);
	return { ok: result.status === 0, unsupported, stderr };
}

const localStrip = probeTypeScriptStrip();
if (!localStrip.unsupported && !localStrip.ok) {
	// No erase capability and no ERR_NO_TYPESCRIPT either: the environment has some other problem, so do not mix the conclusion into these two cases.
	process.stderr.write(`rack-routing: this machine's Node cannot run the TS probe（${localStrip.stderr.split("\n")[0]}）\n`);
}

it("rack-routing: the capability verdict reads only the build-time node_use_amaro, and a parent with strip-types disabled does not count as missing capability", () => {
	// With the official parent Node running --no-experimental-strip-types, process.features.typescript becomes false,
	// yet a child explicitly passing --experimental-strip-types still runs; judging by features would misread a healthy environment as incompatible.
	expect(rackRuntime.typescriptSupported({ variables: { node_use_amaro: true } }), "with Amaro enabled at build time it must be judged supported (regardless of the parent's --no-experimental-strip-types)").toBeTruthy();
	expect(!rackRuntime.typescriptSupported({ variables: { node_use_amaro: false } }), "with Amaro disabled at build time it must be judged unsupported").toBeTruthy();
	expect(rackRuntime.typescriptSupported({ variables: {} }) && rackRuntime.typescriptSupported({}), "a missing build field must not pre-reject (let the child report it, so newer Node versions are not misjudged)").toBeTruthy();
	const hint = typeScriptEnvironmentHint();
	for (const word of ["22.19.0", "rack.js"]) {
		expect(hint.includes(word), `the fix hint must be actionable (missing "${word}"): ${hint}`).toBeTruthy();
	}
	// A child's error line only proves "this Node cannot run it directly"; the field may never have been read, so the hint must not invent its value.
	expect(!hint.includes("node_use_amaro"), `a hint derived from the child's criterion must not claim the node_use_amaro value: ${hint}`).toBeTruthy();
	// The field value may only be named outright when the build-time field really read false.
	const buildHint = typeScriptEnvironmentHint(ENV_HINT_BUILD);
	expect(buildHint.includes("node_use_amaro=false"), `a hint for a build-time false field must state the cause: ${buildHint}`).toBeTruthy();
});

it("rack-routing: the source-entry verdict looks at whether rack.ts sits in the same directory", () => {
	// Vitest loads `src/rack/host.ts` directly: the no-arg verdict looks at the module's own directory, and rack.ts sits right next to that source.
	// (The old runner ran from the tsc output directory, which has no rack.ts, so the old assertion was false.)
	expect(rackRuntime.isSourceEntry(), "Vitest runs the source directly, so the module's own entry verdict must be source-direct").toBe(true);
	const sourceDir = mkdtempSync(join(tmpdir(), "steward-rack-src-"));
	trackTempDir(sourceDir);
	try {
		expect(!rackRuntime.isSourceEntry(sourceDir), "an empty directory is not a source entry").toBeTruthy();
		writeFileSync(join(sourceDir, "rack.ts"), "export {};\n");
		expect(rackRuntime.isSourceEntry(sourceDir), "rack.ts in the same directory means source-direct (only source needs erase capability)").toBeTruthy();
	} finally {
		rmSync(sourceDir, { recursive: true, force: true });
	}
});

it("rack-routing: when Node lacks TypeScript erase, starting a source rack gives an actionable hint with no pointless respawns", async () => {
	// The capability verdict is taken over by the stand-in below, so the "missing capability" branch can be produced on any machine and no longer needs a capability-based skip.
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-nots-"));
	trackTempDir(dir);
	// Only the capability verdict is swapped: `node_use_amaro` is a build-time constant and cannot be changed on this machine; everything else runs the real ensure/settle.
	const original = { isSourceEntry: rackRuntime.isSourceEntry, typescriptSupported: rackRuntime.typescriptSupported };
	rackRuntime.isSourceEntry = () => true;
	rackRuntime.typescriptSupported = () => false;
	const rack = new RackProcess("rack-no-ts", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const error = await rack.send({ type: "hello" }, 3000).catch((err) => err);
		// The precheck branch really read `node_use_amaro === false`, so the field value may be named here.
		const hint = typeScriptEnvironmentHint(ENV_HINT_BUILD);
		expect(error instanceof Error && error.message.includes(hint), `a source rack that cannot start must give an actionable hint synchronously: ${error?.message ?? error}`).toBeTruthy();
		expect((error as Error).message.includes("node_use_amaro=false"), `the precheck branch may state that the build-time field is false: ${(error as Error).message}`).toBeTruthy();
		expect(rackState(rack).child, "an incompatible environment must not spawn (that only adds one more ERR_NO_TYPESCRIPT crash)").toBe(undefined);
		expect(rackState(rack).respawnTimer, "an incompatible environment must not schedule a backoff respawn").toBe(undefined);
		// Dispatch again: same hint, no fresh spawn, no repeated crash noise.
		const again = await rack.send({ type: "hello" }, 3000).catch((err) => err);
		expect(again instanceof Error && again.message.includes(hint), `a repeated dispatch gives the same hint: ${again?.message ?? again}`).toBeTruthy();
		await sleep(400);
		expect(crashes.length, `an incompatible environment is not a crash and must not report offline: ${crashes.length}`).toBe(0);
		expect(scope.entries("rack-exit").length, "an incompatible environment must not write a rack-exit crash log").toBe(0);
	} finally {
		rackRuntime.isSourceEntry = original.isSourceEntry;
		rackRuntime.typescriptSupported = original.typescriptSupported;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: with only strip-types disabled in the parent, a child still says hello (the verdict does not misjudge healthy environments)", async (ctx) => {
	if (!localStrip.ok || localStrip.unsupported) {
		ctx.skip("this machine's Node lacks TypeScript erase, so this positive control cannot run");
		return;
	}
	const off = spawnSync(process.execPath, ["--no-experimental-strip-types", "-e", "console.log(JSON.stringify(process.features.typescript))"], {
		encoding: "utf8",
		timeout: 15_000,
	});
	// Premise check: this flag only disables erasing in this process (features become false); build-time capability is still supported.
	expect(off.status === 0 && off.stdout.trim() === "false", `--no-experimental-strip-types should only affect this process itself (features.typescript=false): ${off.stdout}${off.stderr}`).toBeTruthy();
	expect(rackRuntime.typescriptSupported(), "a parent with strip-types disabled must not affect the build-time capability verdict, or healthy environments get misjudged").toBeTruthy();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-parent-flag-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-parent-flag", dir);
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, `with erase explicitly enabled the child must start: ${JSON.stringify(hello)}`).toBe("number");
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * A cross-platform fake node: `spawn(process.execPath, [driver])`, which swallows the first frame, writes the given text to stderr and exits 1.
 *
 * No `#!/bin/sh` shebang fixture: Windows cannot run shebangs and the whole domain would turn platform-dependent red.
 */
function writeFakeNode(dir: string, stderrText: string, exitAfterMs = 0, exitCode = 1): string {
	const file = join(dir, "fake-node.mjs");
	writeFileSync(
		file,
		// read one frame first, then exit: otherwise an EPIPE on stdin races ahead of exit and turns the wait into a stdin error, never reaching settle.
		// stderr is written through the callback before exiting: `process.exit()` truncates unflushed writes on the pipe,
		// so the host could see empty stderr at exit and the criterion became a lottery (observed intermittently).
		// exitAfterMs is the exit fallback for "the generation that got no work after a respawn": without it that generation hangs on stdin silently
		// and only the first crash is visible, so "respawns as usual" cannot be measured.
		`const die = () => process.stderr.write(${JSON.stringify(stderrText)}, () => process.exit(${exitCode}));\nif (${exitAfterMs} > 0) setTimeout(die, ${exitAfterMs});\nlet line = "";\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (chunk) => {\n  line += chunk;\n  if (line.includes("\\n")) die();\n});\n`,
	);
	return file;
}

it("rack-routing: after the precheck passes, a child reporting ERR_NO_TYPESCRIPT settles once and never respawns", async () => {
	// Deterministic fixture: make the precheck pass, then let the child report ERR_NO_TYPESCRIPT itself (verbatim output of a source rack
	// on a distribution Node), specifically to watch the two `environmentFailure` stop-respawn guards in settle / respawn.
	// Negative-control measurement: the two guards are redundant belt and braces (each alone prevents the respawn), and only deleting **both** turns this case red
	// (measured crashes=2); otherwise the hole "the precheck branch is covered but stopping the respawn is not" would persist forever.
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-errnots-"));
	trackTempDir(dir);
	// The fake node is the official Node running a script: cross-platform and independent of whether a distro Node exists.
	const driver = writeFakeNode(dir, NO_TYPESCRIPT_STDERR);
	const rack = new RackProcess("rack-err-nots", dir, true, undefined, true, { execPath: process.execPath, entry: driver });
	const original = { isSourceEntry: rackRuntime.isSourceEntry, typescriptSupported: rackRuntime.typescriptSupported };
	rackRuntime.isSourceEntry = () => true;
	rackRuntime.typescriptSupported = () => true;
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const error = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS).catch((err) => err as Error);
		const hint = typeScriptEnvironmentHint();
		expect(error instanceof Error, `send must reject after the child reports an error: ${error}`).toBeTruthy();
		expect((error as Error).message.includes(hint), `the first failure must carry the actionable fix: ${(error as Error).message}`).toBeTruthy();
		expect(rackState(rack).child, "no child may remain after exit").toBe(undefined);
		expect(rackState(rack).respawnTimer, "ERR_NO_TYPESCRIPT is not a flaky crash and must not schedule a backoff respawn").toBe(undefined);
		await sleep(600);
		expect(crashes.length, `this generation settles exactly one crash (no respawn means no second): ${crashes.length}`).toBe(1);
		expect(crashes[0]?.includes(hint), `the crash reason must carry the actionable fix: ${crashes[0]}`).toBeTruthy();
		expect(scope.entries("rack-exit").length, `exactly one rack-exit crash log line is written: ${scope.entries("rack-exit").length}`).toBe(1);
		// Next dispatch: the same fix hint, and no pointless extra generation just because "it crashed last time".
		const again = await rack.send({ type: "hello" }, 5000).catch((err) => err as Error);
		expect(again instanceof Error && again.message.includes(hint), `the next send must give the same fix: ${again?.message ?? again}`).toBeTruthy();
		expect(rackState(rack).respawnTimer, "a retry must not schedule a respawn either").toBe(undefined);
		await sleep(400);
		expect(crashes.length, `a retry must not report another crash: ${crashes.length}`).toBe(1);
		expect(scope.entries("rack-exit").length, `a retry must not write another crash log line: ${scope.entries("rack-exit").length}`).toBe(1);
	} finally {
		rackRuntime.isSourceEntry = original.isSourceEntry;
		rackRuntime.typescriptSupported = original.typescriptSupported;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: an ERR_NO_TYPESCRIPT marker that is not source-direct + non-zero exit + Node's full error line must still respawn as usual", async () => {
	// Reply boundary (measured /tmp/steward-rack-marker.*, /tmp/steward-rack-exit0.*): mistaking an **ordinary runtime error**
	// for "this machine lacks erase support" stops respawns for good — turning a one-restart-away flake into something that never comes up.
	// Each of the three halves guards a different way to get it wrong, and each can be reddened by a negative control on its own:
	//   compiled build: the child really prints Node's full error line, but a compiled artifact must not stop for environment capability -> deleting `this.sourceEntry &&` goes red;
	//   source + ordinary bracketed log: looking only at the fragment (`[ERR_NO_TYPESCRIPT]`) instead of the whole line -> relaxing the criterion to `includes` goes red;
	//   source + native shape but exit=0: looking only at stderr without checking the exit code -> dropping the non-zero-exit precondition goes red.
	const plainBracketStderr = "test harness: [ERR_NO_TYPESCRIPT] ignored\n";
	const plainWordStderr = "Error: ENOENT: no such file or directory, open '/tmp/rack/ERR_NO_TYPESCRIPT'\n";
	const hint = typeScriptEnvironmentHint();
	const matrix: Array<{ label: string; sourceEntry: boolean; stderr: string; exitCode: number }> = [
		{ label: "compiled build (Node's error shape)", sourceEntry: false, stderr: NO_TYPESCRIPT_STDERR, exitCode: 1 },
		{ label: "source build (ordinary bracketed log, not the report line)", sourceEntry: true, stderr: plainBracketStderr, exitCode: 1 },
		{ label: "source build (word only, not the report shape)", sourceEntry: true, stderr: plainWordStderr, exitCode: 1 },
		{ label: "source build (native shape but exit=0)", sourceEntry: true, stderr: NO_TYPESCRIPT_STDERR, exitCode: 0 },
	];
	for (const { label, sourceEntry, stderr, exitCode } of matrix) {
		const scope = crashScope();
		const dir = mkdtempSync(join(tmpdir(), "steward-rack-marker-"));
		trackTempDir(dir);
		// exitAfterMs: the generation started by the respawn gets no work, so it must time itself out for the second crash to be observable.
		const driver = writeFakeNode(dir, stderr, 400, exitCode);
		const rack = new RackProcess(`rack-marker-${sourceEntry ? "src" : "bin"}`, dir, true, undefined, true, {
			execPath: process.execPath,
			entry: driver,
		});
		const original = { isSourceEntry: rackRuntime.isSourceEntry, typescriptSupported: rackRuntime.typescriptSupported };
		// The source variant must let the precheck pass, or the precheck branch is tested again and settle's criterion is never reached.
		rackRuntime.isSourceEntry = () => sourceEntry;
		rackRuntime.typescriptSupported = () => true;
		const crashes: string[] = [];
		rack.onCrash((reason) => {
			crashes.push(reason);
			// Recovery must come through a respawn: stop after enough attempts, and do not let the backoff loop stretch the case.
			if (crashes.length >= 3) void rack.shutdown().catch(() => undefined);
		});
		try {
			const error = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS).catch((err) => err as Error);
			expect(error instanceof Error, `${label}: send must reject after the child reports an ordinary error: ${error}`).toBeTruthy();
			expect(!(error as Error).message.includes(hint), `${label}: an ordinary error must not carry the environment-incompatible fix: ${(error as Error).message}`).toBeTruthy();
			expect(await until(() => crashes.length >= 2, RACK_HANDSHAKE_MS), `${label}: it must respawn as usual (measured ${crashes.length} crashes)`).toBeTruthy();
			expect(rackState(rack).environmentFailure, `${label}: an ordinary error must not be flagged as an incompatible environment: ${rackState(rack).environmentFailure}`).toBe(undefined);
			expect(crashes.every((reason) => !reason.includes("cannot start")), `${label}: the crash reason must not claim an incompatible environment: ${JSON.stringify(crashes.slice(0, 2))}`).toBeTruthy();
			expect(scope.entries("rack-exit").length, `${label}: each crash should have a rack-exit log line: ${scope.entries("rack-exit").length}`).toBeGreaterThanOrEqual(2);
		} finally {
			rackRuntime.isSourceEntry = original.isSourceEntry;
			rackRuntime.typescriptSupported = original.typescriptSupported;
			await rack.shutdown().catch(() => undefined);
			rmSync(dir, { recursive: true, force: true });
			scope.restore();
		}
	}
});

it("rack-routing: the compiled rack still says hello successfully on a distribution Node", async (ctx) => {
	// The distribution Node lacks erase support, but the compiled rack.js does not need it: environment incompatibility may only block running sources, never the compiled build.
	const probe = existsSync(DISTRO_NODE) ? probeTypeScriptStrip(DISTRO_NODE) : undefined;
	if (!probe?.unsupported) {
		ctx.skip(`this machine has no distribution Node lacking erase capability (${DISTRO_NODE})`);
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-distro-"));
	trackTempDir(dir);
	// Really run the child process with that binary instead of trusting the capability verdict; rack.js in the build cache is the tsc artifact.
	const compiled = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-distro-build-")));
	compileRackInto(compiled, root);
	const rack = new RackProcess("rack-distro", dir, true, undefined, true, {
		execPath: DISTRO_NODE,
		entry: join(compiled, "rack", "rack.js"),
	});
	try {
		// Under a full parallel run the machine is busy and a distribution Node starts processes (SQLite warnings included) slower than the official one, so leave ample margin.
		const hello = await rack.send({ type: "hello" }, 30_000);
		expect(typeof hello.pid, `the compiled rack must start on a distribution Node: ${JSON.stringify(hello)}`).toBe("number");
		expect(rackState(rack).child?.exitCode === null, "the distribution Node child must still be alive (starting then exiting means the compiled build needs erase capability too)").toBeTruthy();
		expect(rackState(rack).environmentFailure, `the compiled build must not be blocked by the capability verdict: ${rackState(rack).environmentFailure}`).toBe(undefined);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a mid-run crash (crash:true) self-heals and reruns once, an ordinary failure is not retried, and a release-dir timeout hard-kills a zombie rack", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-crash-retry-"));
	trackTempDir(dir);
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Mira", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		try {
			// 1) The first round returns crash: true (simulating the rack dying mid-run) -> it must rerun once automatically and succeed (metrics records retries=1)
			let calls = 0;
			rt.pool.runTask = async () => {
				calls += 1;
				if (calls === 1) return { status: "failed", text: "", error: "rack rack-1 exited (code=137)", crash: true };
				return { status: "done", text: "Conclusion: the rerun after the crash succeeded" };
			};
			const t1 = await rt.createTask("w1", "verify the crash self-heal rerun", "boss");
			await rt.settlePending(3000);
			expect(calls, `a rack crash (crash:true) must trigger one automatic rerun: ${calls} calls actually`).toBe(2);
			const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
			expect(m1 && m1.status === "done" && m1.retries === 1, `metrics must record done + retries=1: ${JSON.stringify(m1)}`).toBeTruthy();

			// 2) A non-crash failure (an ordinary timeout/model error, no crash:true) does not trigger a rerun by mistake (retries=0)
			let normalCalls = 0;
			rt.pool.runTask = async () => {
				normalCalls += 1;
				return { status: "failed", text: "", error: "no settle (idle 120s)" };
			};
			const t2 = await rt.createTask("w1", "verify an ordinary timeout is not rerun", "boss");
			await rt.settlePending(3000);
			expect(normalCalls, `a non-crash failure must not trigger a rerun: ${normalCalls} calls actually`).toBe(1);
			const m2 = readTaskMetrics(paths).find((m) => m.taskId === t2.taskId);
			expect(m2 && m2.status === "failed" && m2.retries === 0, `a non-crash failure must record retries=0: ${JSON.stringify(m2)}`).toBeTruthy();

			// 3) RackPool.releaseMemberDir on `timeout on release-dir` hard-kills the zombie rack and returns confirmed: true
			const killed: string[] = [];
			const fakeRack = {
				name: "rack-hung",
				isUp: true,
				releaseDir: async () => { throw new Error("rack rack-hung: timeout on release-dir after 15s"); },
				reportCrashBeforeDeath: (n: string) => { killed.push(n); (fakeRack as { isUp: boolean }).isUp = false; },
				forgetDir: () => {},
				shutdown: async () => {},
			} as unknown as InstanceType<typeof hostModule.RackProcess>;
			poolState(rt.pool).racks.set("rack-hung", fakeRack);
			poolState(rt.pool).memberRack.set("w1", "rack-hung");
			poolState(rt.pool).memberDirs.set("w1", { cwd: "/tmp/wt-hung" });
			const rel = await rt.pool.releaseMemberDir("w1", "/tmp/wt-hung");
			expect(killed.includes("rack-hung"), "a release-dir timeout must hard-kill a zombie rack").toBeTruthy();
			expect(rel?.confirmed, `after hard-killing a zombie rack it must return confirmed:true: ${JSON.stringify(rel)}`).toBe(true);
			expect(!poolState(rt.pool).memberDirs.has("w1"), "a hard kill must clean up the memberDirs entry").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: PI_STEWARD_IN_RACK blocks recursive loading, and a corrupt protocol frame writes a crash log instead of being swallowed silently", async () => {
	const { rackSpawnEnv } = hostModule;

	// 1) rackSpawnEnv injects PI_STEWARD_IN_RACK=1 automatically, and the extension entry point exits early on it instead of registering recursively
	const env = rackSpawnEnv(6, {});
	expect(env.PI_STEWARD_IN_RACK, `rackSpawnEnv must inject PI_STEWARD_IN_RACK=1: ${JSON.stringify(env)}`).toBe("1");
	const prev = process.env.PI_STEWARD_IN_RACK;
	let registered = 0;
	process.env.PI_STEWARD_IN_RACK = "1";
	try {
		const api = {
			registerCommand: () => { registered += 1; },
			registerTool: () => { registered += 1; },
			on: () => { registered += 1; },
		} as unknown as Parameters<typeof registerSteward>[0];
		registerSteward(api);
	} finally {
		if (prev === undefined) delete process.env.PI_STEWARD_IN_RACK;
		else process.env.PI_STEWARD_IN_RACK = prev;
	}
	expect(registered, `with PI_STEWARD_IN_RACK=1 the extension must not register any command/tool/hook recursively: ${registered} actually`).toBe(0);

	// 1a) At rack startup PI_STEWARD_IN_RACK is turned into the flagHost.__piStewardInRack flag and then cleared from process.env at once,
	//     which keeps blocking same-process recursive loading while preventing member bash children from inheriting a polluted variable
	const prevFlag = flagHost.__piStewardInRack;
	flagHost.__piStewardInRack = true;
	delete process.env.PI_STEWARD_IN_RACK;
	try {
		const api = {
			registerCommand: () => { registered += 1; },
			registerTool: () => { registered += 1; },
			on: () => { registered += 1; },
		} as unknown as Parameters<typeof registerSteward>[0];
		registerSteward(api);
	} finally {
		if (prevFlag === undefined) delete flagHost.__piStewardInRack;
		else flagHost.__piStewardInRack = prevFlag;
		if (prev !== undefined) process.env.PI_STEWARD_IN_RACK = prev;
	}
	expect(registered, `with __piStewardInRack=true (and process.env already cleaned) the extension must not register recursively either: ${registered} actually`).toBe(0);

	// 1b) When the outer process carries PI_STEWARD_IN_RACK=1 (a member running pnpm test inside a Rack),
	//     Vitest's global setup clears it before any case runs, so the extension entry point cannot exit early and cause a false red.
	expect(process.env.PI_STEWARD_IN_RACK, `the Vitest global setup must clear the inherited PI_STEWARD_IN_RACK before any case runs: ${process.env.PI_STEWARD_IN_RACK}`).toBe(undefined);
	const probeDir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-in-rack-probe-")));
	const probeScript = join(probeDir, "in-rack-probe.ts");
	const setupUrl = pathToFileURL(join(root, "test/helpers/setup.ts")).href;
	const stewardUrl = pathToFileURL(join(root, "src/extension/steward.ts")).href;
	writeFileSync(
		probeScript,
		[
			`import ${JSON.stringify(setupUrl)};`,
			`import registerSteward from ${JSON.stringify(stewardUrl)};`,
			"let registered = 0;",
			"const api = {",
			"\tregisterCommand: () => { registered += 1; },",
			"\tregisterTool: () => { registered += 1; },",
			"\ton: () => { registered += 1; },",
			"};",
			"registerSteward(api);",
			"process.stdout.write(JSON.stringify({ registered, inRack: process.env.PI_STEWARD_IN_RACK ?? null }));",
		].join("\n"),
	);
	const polluted = await spawnProbe(probeScript, { env: { PI_STEWARD_IN_RACK: "1" } }).done;
	expect(polluted.code, `the probe under a polluted environment must exit cleanly: ${polluted.stderr}`).toBe(0);
	const probeReport = JSON.parse(polluted.stdout || "{}");
	expect(probeReport.inRack, `setup must clear the inherited PI_STEWARD_IN_RACK: ${polluted.stdout}`).toBe(null);
	expect(probeReport.registered, `with PI_STEWARD_IN_RACK=1 the extension must still register as usual (otherwise a whole run turns falsely red): ${polluted.stdout}`).toBeGreaterThan(0);

	// 2) On a corrupt protocol frame RackProcess must write a rack-protocol-corrupt crash log instead of swallowing it silently
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-corrupt-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-corrupt", dir);
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(hello.envClean, `a real rack child must clear PI_STEWARD_IN_RACK from process.env right after starting: ${JSON.stringify(hello)}`).toBe(true);
		rackState(rack).handleLine("not-valid-json-from-rogue-extension");
		const entries = scope.entries("rack-protocol-corrupt");
		expect(entries.length === 1 && readFileSync(scope.file, "utf8").includes("not-valid-json"), `a corrupt frame must be recorded in the crash log: ${JSON.stringify(entries)}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("P1 regression: cross-session rework from another process triggers the ownershipOfRow refusal, and deliverReport steers an urgent blocker into a running manager", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-g3-"));
	trackTempDir(dir);
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Alex", role: "manager", department: "core" },
			{ name: "w1", codename: "Sam", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-old", deliverToBoss: () => {} });
		const calls: Array<{ who: string; text: string; streaming?: string }> = [];
		try {
			const refused = runtimeState(rt).tasks.ownershipOfRow(
				{
					taskId: "t-x",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "x",
					state: "active",
					reportPath: join(paths.members, "w1", "deliverables", "t-x.md"),
					createdAt: 1,
					run: { sessionId: "sess-new", taskId: "t-x", target: "w1", text: "x", generation: 1, acceptedAt: 1, sender: "boss", started: { at: 200 } },
				},
				{ target: "w1", generation: 1, text: "x", sender: "boss", acceptedAt: 1, cancellation: new AbortController() },
				["active", "pending_review"],
				100,
			);
			expect(refused && refused.includes("sess-new"), `after another session takes over, ownershipOfRow must refuse the old session overwriting it: ${refused}`).toBeTruthy();

			rt.tracker.begin("m1", "t-m1-run");
			rt.pool.insert = async (
				who: string,
				text: string,
				_id?: string,
				streaming?: "steer" | "followUp",
			): Promise<string> => {
				calls.push({ who, text, streaming });
				return "";
			};
			runtimeState(rt).delivery.deliverReport(
				rt.team.members.w1!,
				{ kind: "report", generation: 1, reportKind: "blocker", text: "blocked on the database migration", escalate: false },
			);
			expect(calls.some((c) => c.who === "m1" && c.streaming === "steer" && c.text.includes("blocked on the database migration")), `an urgent blocker report to a running manager must be delivered as steer: ${JSON.stringify(calls)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: RackProcess handles member_rpc frames both ways and writes member_rpc_reply back through stdin", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-mrpc-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-mrpc", dir);
	try {
		await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		const written: string[] = [];
		const child = childOf(rack);
		const origWrite = child.stdin.write.bind(child.stdin);
		(child.stdin as { write: (chunk: string, ...rest: unknown[]) => unknown }).write = (chunk: string, ...rest: unknown[]) => {
			written.push(String(chunk));
			return origWrite(chunk, ...rest);
		};
		rack.onMemberRpc(async (session, request) => ({
			ok: true,
			text: `handled:${session}:${request.kind}`,
			details: { taskId: "t-rpc-ok" },
		}));
		rackState(rack).handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-42",
				name: "m1",
				request: { kind: "board", requestId: "board-1", generation: 1 },
			}),
		);
		expect(await until(() => written.some((line) => line.includes('"member_rpc_reply"')), 2000), `RackProcess must write member_rpc_reply back to the child stdin: ${JSON.stringify(written)}`).toBeTruthy();
		const replyFrame = JSON.parse(written.find((line) => line.includes('"member_rpc_reply"'))?.trim() ?? "{}");
		expect(replyFrame.rpcId === "mrpc-42" &&
				replyFrame.ok === true &&
				replyFrame.text === "handled:m1:board" &&
				replyFrame.details?.taskId === "t-rpc-ok", `the written frame must match completely: ${JSON.stringify(replyFrame)}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: when an in-flight member refuses release-dir, the concrete reason is passed back to the host and the session and directory registration are kept", async () => {
	// Defect site: the rack used to stuff rejection reasons into `data.error` while the host only read `frame.error`,
	// so "the member still has an in-flight task" collapsed into `rack error` and the reset hint plus the report lost the reason entirely.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-release-busy-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	// The model request deliberately gets no reply: the member stays busy, so release-dir must refuse without touching the session or directory.
	const server = createServer(async (request, response) => {
		for await (const _chunk of request) {
			// Keep the connection open without responding after reading the request.
		}
		void response;
	});
	const workdir = join(dir, "wt-1");
	mkdirSync(workdir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions") });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${portOf(server)}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "hang", reasoning: false }],
				},
			},
		}));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/hang", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "long task", promptId: "busy-1" }, 10_000);
		expect(ack.queued, `tracked dispatch must acknowledge immediately: ${JSON.stringify(ack)}`).toBe(true);
		// Look directly at the failure frame the rack sent back: the reason must be in the protocol's `error` field, not `data.error`.
		let frameError: string | undefined;
		try {
			await rack.send({ type: "release-dir", name: "w1" }, 10_000);
		} catch (error) {
			frameError = (error as Error).message;
		}
		expect(frameError?.includes("refusing to release the directory") && frameError?.includes("in-flight tasks"), `the release-dir failure frame must carry the concrete reason: ${JSON.stringify(frameError)}`).toBeTruthy();
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel && rel.confirmed === false && /refusing to release the directory/.test(rel.reason ?? ""), `the refusal reason must reach the host verbatim: ${JSON.stringify(rel)}`).toBeTruthy();
		expect(rack.spawnedNames.includes("w1") && rack.dirOf("w1") === workdir, "a refusal keeps the member session and directory registration").toBeTruthy();
	} finally {
		await pool.abort("w1").catch(() => undefined);
		pool.shutdown();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a failed stdin write drops the pending entry immediately and clears the timer, and a normal reply or a failure settles exactly once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-write-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-write", dir);
	// dispatch only reads child.stdin and isUp only reads exitCode/signalCode: a fake child controls the write outcome precisely,
	// without starting a real process and gambling on pipe timing.
	const fakeChild = (write: (chunk: string, callback: (error?: Error | null) => void) => boolean | void) => ({
		exitCode: null,
		signalCode: null,
		kill: () => true,
		stdin: { write },
	});
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const created: NodeJS.Timeout[] = [];
	const cleared: NodeJS.Timeout[] = [];
	timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]): NodeJS.Timeout => {
		const timer = realSetTimeout(fn, ms, ...rest);
		created.push(timer);
		return timer;
	}) as unknown;
	timerHost.clearTimeout = ((timer?: NodeJS.Timeout): void => {
		if (timer) cleared.push(timer);
		realClearTimeout(timer);
	}) as unknown;
	try {
		// 1) A synchronous throw (the stream is destroyed): write throws outright, so it must reject at once with the original error, unregister and clear the timer.
		const syncError = new Error("EPIPE (sync)");
		created.length = 0;
		cleared.length = 0;
		rackState(rack).child = fakeChild(() => {
			throw syncError;
		});
		const rejected = await rack.send({ type: "hello" }, 60_000).then(
			() => null,
			(error) => error,
		);
		expect(rejected, `a synchronous write error must reject verbatim: ${rejected} actually`).toBe(syncError);
		expect(rackState(rack).pending.size, `a failed synchronous write must leave no pending entry: ${rackState(rack).pending.size}`).toBe(0);
		expect(created.length > 0 && created.every((timer) => cleared.includes(timer)), `a failed synchronous write must clear the timeout timer: created=${created.length} cleared=${cleared.length}`).toBeTruthy();

		// 2) An async write error: an error delivered through the write callback must reject immediately too, never waiting out the timeout.
		const asyncError = new Error("EPIPE (async)");
		let asyncCallback: ((error?: Error | null) => void) | undefined;
		rackState(rack).child = fakeChild((_line, cb) => {
			asyncCallback = cb;
		});
		const writeError = rack.send({ type: "hello" }, 60_000);
		asyncCallback?.(asyncError);
		const asyncRejected = await writeError.then(
			() => null,
			(error) => error,
		);
		expect(asyncRejected, `an asynchronous write error must reject verbatim: ${asyncRejected} actually`).toBe(asyncError);
		expect(rackState(rack).pending.size, `an asynchronous write error must leave no pending entry: ${rackState(rack).pending.size}`).toBe(0);

		// 3) A normal reply arrives first: a late or duplicate write-failure callback must not reject an already successful request.
		let lateCallback: ((error?: Error | null) => void) | undefined;
		rackState(rack).child = fakeChild((_line, cb) => {
			lateCallback = cb;
		});
		const okPending = rack.send({ type: "hello" }, 60_000);
		const okId = [...rackState(rack).pending.keys()][0];
		rackState(rack).handleLine(JSON.stringify({ id: okId!, type: "reply", ok: true, data: { pid: 7 } }));
		expect((await okPending).pid, "a normal reply frame must settle success first").toBe(7);
		lateCallback?.(new Error("late EPIPE"));
		await sleep(10);
		expect(rackState(rack).pending.size, `a late write-failure callback must not recreate a pending entry: ${rackState(rack).pending.size}`).toBe(0);

		// 4) Concurrent requests: only the failed one is cleared, the other still gets its reply normally.
		const callbacks = new Map<string, (error?: Error | null) => void>();
		rackState(rack).child = fakeChild((line, cb) => {
			callbacks.set(JSON.parse(line).id, cb);
		});
		const first = rack.send({ type: "hello" }, 60_000);
		const second = rack.send({ type: "hello" }, 60_000);
		const ids = [...rackState(rack).pending.keys()];
		expect(ids.length, `both in-flight requests should be registered: ${ids.length}`).toBe(2);
		callbacks.get(ids[0]!)?.(new Error("first EPIPE"));
		const firstError = await first.then(
			() => null,
			(error) => error,
		);
		expect(firstError?.message, `the first should reject with its own write error: ${firstError?.message}`).toBe("first EPIPE");
		expect(rackState(rack).pending.size, `of concurrent requests only the failed one is cleared: ${rackState(rack).pending.size}`).toBe(1);
		rackState(rack).handleLine(JSON.stringify({ id: ids[1], type: "reply", ok: true, data: { pid: 8 } }));
		expect((await second).pid, "the other, un-failed request settles as usual").toBe(8);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a member RPC wait timeout must reply status:unknown + requestId, distinct from an explicit refusal and a pre-send failure", async () => {
	// The timeout receipt's shape is produced uniformly by the protocol side: the host may still be running or may already have persisted after 30s, so it must never collapse into a plain error.
	expect(typeof memberRpcTimeoutReply, "the protocol side must export memberRpcTimeoutReply").toBe("function");
	const timeoutReply = memberRpcTimeoutReply(30_000, "board-timeout-1");
	expect(timeoutReply.ok, `the timeout receipt must be a failure state: ${JSON.stringify(timeoutReply)}`).toBe(false);
	expect(timeoutReply.details?.status, `a timeout must carry status:unknown: ${JSON.stringify(timeoutReply)}`).toBe("unknown");
	expect(timeoutReply.details?.timeoutMs, `the timeout receipt must keep the limit: ${JSON.stringify(timeoutReply)}`).toBe(30_000);
	expect(timeoutReply.text.includes("result unknown") && timeoutReply.text.includes("may still be running") && timeoutReply.text.includes("board-timeout-1"), `the timeout text must state the result is unknown and the host may still be running, and keep the original request id: ${timeoutReply.text}`).toBeTruthy();
	const fallback = {
		disconnectedText: "The front desk did not pick up this request (connection lost); try again when it is back.",
		submittedText: "Submitted.",
		submittedDetails: {},
	};
	const emit = () => false;
	const request = { kind: "board", requestId: "board-timeout-1", generation: 1 } as const;
	const timedOut = await dispatchMemberRequest(request, emit, async () => timeoutReply, fallback);
	expect(timedOut.isError, "a timeout is still an error receipt (it must not pretend success)").toBe(true);
	expect(timedOut.details?.status, `the tool result must keep the unknown-result semantics: ${JSON.stringify(timedOut.details)}`).toBe("unknown");
	expect(timedOut.details?.requestId, "the tool result must keep the request id").toBe("board-timeout-1");
	expect(timedOut.content[0]?.text.includes("result unknown") &&
			timedOut.content[0]?.text.includes("retrying") &&
			timedOut.content[0]?.text.includes("board-timeout-1"), `the timeout text must remind to check the status first instead of blindly retrying, and the model-visible text must keep the request id: ${timedOut.content[0]?.text}`).toBeTruthy();

	// An explicit rejection and a send-time failure keep the plain error receipt, so they are not confused with the unknown result a timeout implies.
	const refusedReply = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "not allowed to perform this operation" }), fallback);
	expect(refusedReply.details?.status === "error" && refusedReply.isError === true, "an explicit refusal keeps status:error").toBeTruthy();
	expect(refusedReply.details?.requestId, "an explicit refusal keeps the request id").toBe("board-timeout-1");
	const unsent = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "The front desk connection is closed; the request was not executed." }), fallback);
	expect(unsent.details?.status === "error" && unsent.isError === true, "a pre-send failure keeps status:error").toBeTruthy();

	// Still a pending success state while under review (subsequent approval receipts keep their semantics).
	const pendingReply = await dispatchMemberRequest(
		request,
		emit,
		async () => ({ ok: false, text: "Submitted for approval", details: { status: "pending", requestId: "appr-1" } }),
		fallback,
	);
	expect(pendingReply.details?.status === "pending" && pendingReply.details?.ok === true, "a pending approval keeps the pending success state").toBeTruthy();
	// Review in progress keeps the existing receipt semantics: details.requestId is the request id (reply.details overrides the fallback); do not change it.
	expect(pendingReply.details?.requestId, "a pending approval keeps the existing approval-id semantics").toBe("appr-1");
});

it("rack-routing: a throwing abort must reset busy first, so a member reconnecting after the failure is not misjudged in-flight (release-dir is allowed)", async () => {
	// Defect site: `abortMember` only set `entry.busy = false` after the await, so when abort itself threw (broken pipe,
	// session already released) the reset was skipped and deliveries to that member after a reconnect queued forever as "still has an in-flight task".
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-abort-broken-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	// The model request deliberately gets no reply: the member is busy after dispatch, and only abort can take it down.
	const server = createServer(async (request, response) => {
		for await (const _chunk of request) {
			// Keep the connection open without responding after reading the request.
		}
		void response;
	});
	const workdir = join(dir, "wt-1");
	mkdirSync(workdir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedAbortHook = process.env.PI_STEWARD_DEBUG_ABORT_BROKEN;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions") });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${portOf(server)}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "hang", reasoning: false }],
				},
			},
		}));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		// Inject an abort failure: it must happen before ensureMember (children inherit the spawn-time environment).
		process.env.PI_STEWARD_DEBUG_ABORT_BROKEN = "1";
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/hang", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "long task", promptId: "abort-broken-1" }, 10_000);
		expect(ack.queued, `tracked dispatch must acknowledge immediately: ${JSON.stringify(ack)}`).toBe(true);

		let abortError: string | undefined;
		try {
			await rack.send({ type: "abort", name: "w1" }, 10_000);
		} catch (error) {
			abortError = (error as Error).message;
		}
		expect(abortError?.includes("simulated abort failure"), `a throwing abort must reach the host verbatim: ${abortError}`).toBeTruthy();

		// busy must be reset by now: otherwise release-dir refuses with "member w1 still has an in-flight task or awaits one".
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel?.confirmed, `after a failed abort busy must already be reset and release-dir must be allowed: ${JSON.stringify(rel)}`).toBe(true);
	} finally {
		// Remove the abort fault hook before wrapping up: otherwise the abort in finally throws too and the child never gets to exit.
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedAbortHook === undefined) delete process.env.PI_STEWARD_DEBUG_ABORT_BROKEN;
		else process.env.PI_STEWARD_DEBUG_ABORT_BROKEN = savedAbortHook;
		await pool.abort("w1").catch(() => undefined);
		// The temp directory may only be removed once the child process really exited: `shutdown()` merely initiates closing, and while the child is still writing
		// `rmSync` intermittently hits ENOTEMPTY (which made this case flaky).
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("rack-routing: with a busy member's remaining round >60s the handover is not a false failure and persists exactly once; a real deadlock still fails at 900s", async () => {
	// Defect site: `receiveHandover` awaited `waitForIdle()` before persisting and only then acked, while the host only allows 60s; with a busy member holding >60s
	// the handover was misjudged as timed out, the message then persisted as usual, and the handover book re-delivered thinking it never arrived.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-handover-budget-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const sessionFile = join(dir, "sessions", "w1.jsonl");
	const markerCount = (deliveryId: string): number => {
		if (!existsSync(sessionFile)) return 0;
		return (readFileSync(sessionFile, "utf8").match(new RegExp(`\\[steward-handover ${deliveryId}\\]`, "g")) ?? []).length;
	};
	// Model stub: gated by default with no reply, the turn ends only after `release()`, and the virtual clock treats it as "a slow round with >60s left".
	let holding = true;
	let waiters: Array<(value?: unknown) => void> = [];
	const requests: string[] = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const content = body.messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		requests.push(typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n"));
		if (holding) await new Promise((resolve) => waiters.push(resolve));
		const frame = (data: Record<string, unknown>, finishReason: string | null): string => `data: ${JSON.stringify({ id: "handover-probe", object: "chat.completion.chunk", model: "handover-probe", choices: [{ index: 0, delta: data, finish_reason: finishReason }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", content: "turn complete" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});
	const release = () => {
		holding = false;
		const queued = waiters;
		waiters = [];
		for (const fn of queued) fn();
	};
	const workdir = join(dir, "wt-1");
	mkdirSync(workdir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: { stub: { baseUrl: `http://127.0.0.1:${portOf(server)}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "gated", reasoning: false }] } },
		}));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", sessionFile);
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/gated", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "long task", promptId: "handover-slow-1" }, 10_000);
		expect(ack.queued, `tracked dispatch must acknowledge immediately: ${JSON.stringify(ack)}`).toBe(true);
		expect(await until(() => requests.length === 1, 10_000), "the model stub must have received the first turn request (the member is busy)").toBeTruthy();
		// Controllable clock: only RPC timers are recorded; advancing it 61 virtual seconds equals "the remaining round >60s and still not over".
		const timers: FakeTimer[] = [];
		timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]): FakeTimer => {
			const timer: FakeTimer = { fn, ms, args, cleared: false, unref: () => timer, hasRef: () => false, _idleTimeout: ms };
			timers.push(timer);
			return timer;
		}) as unknown;
		timerHost.clearTimeout = ((timer?: unknown): void => {
			if (timer && typeof timer === "object") (timer as FakeTimer).cleared = true;
			else realClearTimeout(timer as NodeJS.Timeout);
		}) as unknown;
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		const advance = (ms: number): void => {
			for (const timer of timers) {
				if (timer.cleared || (timer.ms ?? 0) > ms) continue;
				timer.cleared = true;
				timer.fn?.(...(timer.args ?? []));
			}
		};
		// Real-time bounded poll (P1, review 7): the 900s write-budget timer only appears once the handover's IPC round-trip lands,
		// which under a 12-fork full `pnpm unit` run costs real milliseconds, while a bare `setImmediate` loop waits ≈0ms (run1/3 red
		// at the assertions below). Poll on the real clock with a ≤5s deadline and return as soon as the timer shows up (never sleeps
		// the whole budget, so the happy path stays fast), without weakening the assertion. `realSetTimeout` is the unpatched timer.
		const waitForHandoverTimer = async () => {
			const deadline = Date.now() + 5_000;
			for (;;) {
				const entry = [...rackState(rack).pending.values()].find((pending) => (pending.timer?.ms ?? pending.timer?._idleTimeout) === 900_000);
				if (entry) return entry;
				if (Date.now() >= deadline) return undefined;
				await new Promise((resolve) => realSetTimeout(resolve, 5));
			}
		};

		let outcome;
		const first = pool.insert("w1", "handover body one", "slow-d1");
		first.then(() => { outcome = "resolved"; }, (error) => { outcome = `rejected:${(error as Error).message}`; });
		expect(await waitForHandoverTimer(), "the handover must attach its own write-budget timer").toBeTruthy();
		advance(61_000);
		await tick();
		expect(outcome, `with a busy member's remaining round >60s the handover must not be a false failure: ${outcome}`).toBe(undefined);
		release();
		expect((await first), "the ack should return normally once the handover is persisted").toBe("");
		expect(outcome, "the handover ack must settle normally").toBe("resolved");
		expect(markerCount("slow-d1"), `a slow-round handover must persist exactly once: ${markerCount("slow-d1")} actually`).toBe(1);

		// The <60s idle path is unchanged: the member is idle, so the handover should persist quickly and still exactly once.
		expect((await pool.insert("w1", "handover body two", "slow-d2")), "an idle handover should acknowledge normally").toBe("");
		expect(markerCount("slow-d2"), `an idle handover must persist exactly once: ${markerCount("slow-d2")} actually`).toBe(1);

		// A real deadlock: gate one more round, run the virtual clock a full 900s, and the handover must fail on time with a receipt naming the entry and the cap.
		holding = true;
		const before = requests.length;
		const ack2 = await rack.send({ type: "prompt", name: "w1", text: "long task two", promptId: "handover-slow-2" }, 10_000);
		expect(ack2.queued, `the second dispatch must acknowledge immediately too: ${JSON.stringify(ack2)}`).toBe(true);
		for (let i = 0; i < 200 && requests.length === before; i += 1) {
			await new Promise((resolve) => realSetTimeout(resolve, 25));
		}
		expect(requests.length, "the second turn must have reached the model stub").toBeGreaterThan(before);
		const stuck = pool.insert("w1", "handover body three", "slow-d3");
		stuck.catch(() => undefined);
		expect(await waitForHandoverTimer(), "a deadlocked handover must attach its write-budget timer too").toBeTruthy();
		advance(900_000);
		const stuckError = await stuck.catch((error) => error);
		expect(stuckError instanceof Error, `a real deadlock must make the handover time out on schedule: ${stuckError}`).toBeTruthy();
		expect(stuckError.message.includes("timeout on sendPrompt(handover)"), `the timeout receipt must name the entry: ${stuckError.message}`).toBeTruthy();
		expect(stuckError.message.includes("after 900s"), `the timeout receipt must state the current limit: ${stuckError.message}`).toBeTruthy();
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		release();
		await pool.abort("w1").catch(() => undefined);
		// The temp directory may only be removed once the child process really exited (`shutdown()` merely initiates closing).
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

// P3: session entry RPCs no longer share the 900s default limit, a timeout receipt must name the entry and the current cap, and RPC timeout timers must not hold the process open.
/** A fake child: reads stdin only, never replies, and exits when it sees `shutdown`. */
const silentEntry = "process.stdin.setEncoding('utf8');\nprocess.stdin.on('data', (chunk) => { if (chunk.includes('shutdown')) process.exit(0); });\nprocess.stdin.resume();\n";

async function silentRack(label: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${label}-`));
	trackTempDir(dir);
	const driver = join(dir, "entry-stub.mjs");
	writeFileSync(driver, silentEntry);
	const rack = new RackProcess(`rack-${label}`, dir, true, undefined, true, { execPath: process.execPath, entry: driver });
	return { rack, dir };
}

it("rack-routing: setDir/updateBinding/spawn each tighten their own limit, and a timeout receipt names the entry with the current cap", async () => {
	const { rack, dir } = await silentRack("entry-timeouts");
	const seen: Array<{ type?: string; timeoutMs?: number; timeoutLabel?: string }> = [];
	const realSend = rack.send.bind(rack);
	// Only the delivery arguments are hijacked; no frame is really sent, since all three entries' limits and labels are fixed in `send`'s arguments.
	rack.send = ((cmd: { type: string }, timeoutMs?: number, timeoutLabel?: string) => {
		seen.push({ type: cmd.type, timeoutMs, timeoutLabel });
		return Promise.resolve({});
	}) as unknown as typeof rack.send;
	try {
		await rack.spawnMember("m-entry");
		await rack.setDir("m-entry", join(dir, "wt"));
		await rack.updateBinding("m-entry");
		const pick = (type: string) => seen.find((entry) => entry.type === type);
		const spawn = must(pick("spawn"), "spawn frame");
		const cwd = must(pick("cwd"), "cwd frame");
		const rebind = must(pick("rebind"), "rebind frame");
		expect(spawn, "the spawn frame must be sent").toBeTruthy();
		expect(spawn.timeoutLabel, `a spawn timeout receipt must identify the entry: ${spawn.timeoutLabel}`).toBe("spawnMember(spawn)");
		expect(typeof spawn.timeoutMs === "number" && spawn.timeoutMs <= 60_000, `the spawn limit must be tightened to ≤60s: ${spawn.timeoutMs}`).toBeTruthy();
		expect(cwd.timeoutLabel, `a cwd timeout receipt must identify the entry: ${cwd.timeoutLabel}`).toBe("setDir(cwd)");
		expect(typeof cwd.timeoutMs === "number" && cwd.timeoutMs <= 30_000, `the setDir limit must be tightened to ≤30s: ${cwd.timeoutMs}`).toBeTruthy();
		expect(rebind.timeoutLabel, `a rebind timeout receipt must identify the entry: ${rebind.timeoutLabel}`).toBe("updateBinding(rebind)");
		expect(typeof rebind.timeoutMs === "number" && rebind.timeoutMs <= 15_000, `the updateBinding limit must be tightened to ≤15s: ${rebind.timeoutMs}`).toBeTruthy();
	} finally {
		rack.send = realSend;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a sendPrompt delivery timeout receipt names the entry and states the current limit", async () => {
	const { rack, dir } = await silentRack("prompt-timeout");
	try {
		const error = await rack.send({ type: "hello" }, 1200, "sendPrompt(prompt result)").catch((err) => err);
		expect(error instanceof Error, `a fake child that never replies must time out: ${error}`).toBeTruthy();
		expect((error as Error).message.includes("timeout on sendPrompt(prompt result)"), `the receipt must name the entry: ${(error as Error).message}`).toBeTruthy();
		expect((error as Error).message.includes("(limit 1200ms)"), `the receipt must state the current limit: ${(error as Error).message}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: an ordinary prompt keeps the result budget, insert keeps the short budget, and the handover gives its write-through a separate long budget", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-budget-"));
	trackTempDir(dir);
	const { RackPool } = hostModule;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	const seen: Array<{ type?: string; timeoutMs?: number; timeoutLabel?: string }> = [];
	// Only the delivery arguments are captured; no frame is really sent, since all three entries' limits and labels are fixed in the send arguments.
	pool.ensureMember = (async () => ({
		send: (cmd: { type: string }, timeoutMs?: number, timeoutLabel?: string) => {
			seen.push({ type: cmd.type, timeoutMs, timeoutLabel });
			return Promise.resolve({ text: `${cmd.type}-ok` });
		},
	})) as unknown as typeof pool.ensureMember;
	try {
		expect((await pool.prompt("m", "await the result")), "an ordinary prompt should return the whole turn text").toBe("prompt-ok");
		expect((await pool.insert("m", "insert", undefined)), "insert should return the delivery acknowledge receipt").toBe("prompt-ok");
		expect((await pool.insert("m", "handover", "d1")), "the handover should return the ack").toBe("handover-ok");
		const result = must(seen.find((entry) => entry.type === "prompt" && entry.timeoutLabel === "sendPrompt(prompt result)"), "prompt result-budget frame");
		expect(result, `an ordinary prompt must carry the result-budget label: ${JSON.stringify(seen)}`).toBeTruthy();
		expect(result.timeoutMs, `the ordinary prompt result budget must stay 900s: ${result.timeoutMs}`).toBe(900_000);
		const insert = must(seen.find((entry) => entry.type === "prompt" && entry.timeoutLabel === "sendPrompt(insert)"), "insert delivery-ack frame");
		expect(insert, `insert must carry the delivery-ack label: ${JSON.stringify(seen)}`).toBeTruthy();
		expect(insert.timeoutMs, `the insert delivery ack must still be 60s: ${insert.timeoutMs}`).toBe(60_000);
		const handover = must(seen.find((entry) => entry.type === "handover"), "handover frame");
		expect(handover?.timeoutLabel, `the handover must carry the write-through label: ${JSON.stringify(handover)}`).toBe("sendPrompt(handover)");
		// The handover ack waits for the member to go idle before persisting, and a busy member's remaining round can exceed 60s: 60s would misjudge a legitimate handover as a false failure.
		expect(handover.timeoutMs, `the handover write budget must be on the same 900s scale as the insertAndWait wait: ${handover.timeoutMs}`).toBe(900_000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: an ordinary prompt still gets the whole turn result after 90 virtual seconds", async () => {
	const { rack, dir } = await silentRack("prompt-long-turn");
	const { RackPool } = hostModule;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	pool.ensureMember = async () => rack;
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const timers: FakeTimer[] = [];
	try {
		// Controllable clock: only RPC timers are recorded and it never advances with real time; the budget is checked with a virtual 90s since the last call.
		timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]): FakeTimer => {
			const timer: FakeTimer = { fn, ms, args, cleared: false, unref: () => timer, hasRef: () => false, _idleTimeout: ms };
			timers.push(timer);
			return timer;
		}) as unknown;
		timerHost.clearTimeout = ((timer?: unknown): void => {
			if (timer && typeof timer === "object") (timer as FakeTimer).cleared = true;
			else realClearTimeout(timer as NodeJS.Timeout);
		}) as unknown;
		const promise = pool.prompt("m", "long turn");
		// With the red proof (the old 60s budget) this rejects; catch it first so shutdown does not surface it as an unhandled rejection masking the assertion.
		promise.catch(() => undefined);
		// ensure() starts the child only in send's microtask: let the delivery really attach to the RPC first, then inspect the timer.
		for (let tick = 0; tick < 20 && rackState(rack).pending.size === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
		const promptEntry = [...rackState(rack).pending.entries()].find(([, pending]) => pending.timer?.ms === 900_000 || pending.timer?._idleTimeout === 900_000);
		if (!promptEntry) throw new Error("an ordinary prompt must attach the 900s result timer");
		const [promptId, promptPending] = promptEntry;
		const promptBudget = promptPending.timer?.ms ?? promptPending.timer?._idleTimeout ?? 0;
		expect(promptEntry, `an ordinary prompt must attach the 900s result timer: ${JSON.stringify([...rackState(rack).pending.values()].map((p) => p.timer?.ms ?? p.timer?._idleTimeout))}`).toBeTruthy();
		expect(promptBudget, "an ordinary prompt must not be judged by the 60s delivery budget: it must not expire within 90 virtual seconds").toBeGreaterThan(90_000);
		// The virtual clock does not follow real time: run the recorded time budget past 90 seconds before delivering one more frame.
		const elapsedVirtual = 90_000;
		for (const timer of timers) {
			if (timer.cleared || (timer.ms ?? 0) > elapsedVirtual) continue;
			// Settle only this round's prompt timer; the spawn RPC timer from the same send stays untouched so spawn is not judged timed out early.
			if (timer.ms !== promptBudget) continue;
			timer.fn?.(...(timer.args ?? []));
		}
		expect(rackState(rack).pending.has(promptId), "after 90 virtual seconds the ordinary prompt RPC must not be judged timed out").toBeTruthy();
		rackState(rack).handleLine(JSON.stringify({ type: "reply", id: promptId, ok: true, data: { text: "late but valid" } }));
		expect((await promise), `a long-turn result should come back verbatim: ${await promise}`).toBe("late but valid");
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: the RPC timeout timer is unref'd so it no longer keeps the process alive for a dispatch", async () => {
	const { rack, dir } = await silentRack("timer-unref");
	try {
		// A 900s dispatch: under the old code this timer was ref'd, so the process could not exit until it fired.
		const send = rack.send({ type: "hello" }, 900_000, "sendPrompt(prompt)");
		// Attach a handler for the possible rejection first: shutdown -> failAll rejects it synchronously, and an unhandled one would become an unhandled rejection.
		const settled = send.catch(() => undefined);
		const pending = [...rackState(rack).pending.values()].at(-1);
		expect(pending, "send must leave one pending entry").toBeTruthy();
		expect(pending?.timer?.hasRef?.(), "the RPC timeout timer must be unref'd, otherwise a dispatch nobody answers drags the foreground process to its timeout").toBe(false);
		await rack.shutdown();
		await settled;
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a lost member-registered directory must warn explicitly and refuse to start a session in the root main directory, and rebuilds recover automatically", async () => {
	// Defect site: `ensureBoundMember` dropped a member from the Map as soon as its registered directory was missing, `memberDirOf` fell back to `options.cwd`,
	// and the member silently started a session in the **root main directory** — the next write/bash changed the root main branch, while the front desk only saw "fell back".
	// After the fix: keep the registration, warn naming the missing directory and the root main directory, and throw a rejection; `setMemberDir` to a new worktree restores it.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-stale-dir-"));
	trackTempDir(dir);
	// A real git repo: a member writing in the root main directory leaves a detectable dirty file, and the "not a git directory" branch can be compared against a real repository too.
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "the temporary repo must init").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "the temporary repo needs one commit").toBe(0);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const stale = join(dir, "wt-stale");
	mkdirSync(stale, { recursive: true });
	// The model answers with a single bash file-write call: where it really lands is visible at a glance.
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const content = messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");
		const writing = text.includes("write into the directory");
		const delta = writing
			? { tool_calls: [{ index: 0, id: "stale-cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf stale > who.txt" }) } }] }
			: { content: "write complete" };
		const frame = (data: Record<string, unknown>, finish: string | null): string => `data: ${JSON.stringify({ id: "stale-probe", object: "chat.completion.chunk", model: "stale-probe", choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, writing ? "tool_calls" : "stop") + "data: [DONE]\n\n");
	});
	const warnings: string[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions"), onWarning: (message) => warnings.push(message) });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${portOf(server)}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "stale-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stale-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/stale-probe", thinkingLevel: "low" });
		// The rack opens worktreeLock as SQLite (the shared-checkout release probe), so this must be a real database file.
		const makeLock = (name: string): string => {
			const file = join(dir, name);
			new DatabaseSync(file).close();
			return file;
		};
		const lockFile = makeLock("wt-stale.lock");
		await pool.setMemberDir("w1", stale, lockFile);
		rmSync(stale, { recursive: true, force: true });
		// 1. The dispatch must fail and name the problem: it must never quietly land in the root main directory.
		const refused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(refused instanceof Error, `a lost directory must fail the dispatch: ${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `the refusal reason must name the safety semantics: ${refused.message}`).toBeTruthy();
		expect(refused.message.includes(stale), `the refusal reason must point at the lost directory: ${refused.message}`).toBeTruthy();
		expect(refused.message.includes(dir), `the refusal reason must point at the project main directory: ${refused.message}`).toBeTruthy();
		// The warning must really reach the host (it is silent only when RackPool injects no onWarning).
		expect(warnings.some((message) => message.includes(stale) && message.includes("refusing")), `a warning must be emitted explicitly: ${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "no file written by a member may appear in the root main directory").toBeTruthy();
		expect(git("status", "--porcelain", "--untracked-files=no").stdout.trim(), "the root main directory must stay clean (no tracked file was miswritten)").toBe("");
		// 2. The same dispatch is still refused before the registration is updated (not a one-off flake).
		const stillRefused = await pool.ensureMember("w1").catch((error) => error);
		expect(stillRefused instanceof Error && stillRefused.message.includes("refusing to fall back to the project root"), `it must keep refusing until the registration is updated: ${stillRefused}`).toBeTruthy();
		// 3. A registered directory that exists but is not a git worktree is refused the same way (otherwise edits land in a detached directory and are lost just the same).
		const fakeWt = join(dir, "wt-not-git");
		mkdirSync(fakeWt, { recursive: true });
		const fakeLock = makeLock("wt-not-git.lock");
		await pool.setMemberDir("w1", fakeWt, fakeLock);
		const notGit = await pool.ensureMember("w1").catch((error) => error);
		expect(notGit instanceof Error && notGit.message.includes("git worktree metadata is stale"), `a non-git directory must be refused: ${notGit}`).toBeTruthy();
		// 4. After rebuilding the worktree and registering it again, dispatch recovers, with traces only in the isolated directory.
		const wt = join(dir, "wt-rebuilt");
		expect(git("worktree", "add", "-q", "-b", "steward/stale-rebuilt", wt).status, "rebuilding the worktree must succeed").toBe(0);
		const rebuiltLock = makeLock("wt-rebuilt.lock");
		await pool.setMemberDir("w1", wt, rebuiltLock);
		const reply = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof reply, `dispatch must recover after the rebuild: ${reply instanceof Error ? reply.message : reply}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "this write must land in the newly built worktree").toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "no file written by a member may appear in the root main directory either").toBeTruthy();
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("rack-routing: a directory that still exists but whose git worktree metadata is stale must refuse the dispatch (never write a scene that cannot be merged)", async () => {
	// Defect site: after `git worktree prune` or deletion of the parent repo's `.git/worktrees/<name>`, the worktree directory and its `.git`
	// pointer file still exist and `existsSync(.git)` is true -> the pool lets it through, members write into a directory git no longer recognizes,
	// and only the merge reports "not a git repository". After the fix liveness is judged in three steps (pointer -> gitdir -> commondir), failing closed once broken.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-git-meta-"));
	trackTempDir(dir);
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "the temporary repo must init").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "the temporary repo needs one commit").toBe(0);
	const wt = join(dir, "wt-meta");
	expect(git("worktree", "add", "-q", "-b", "steward/meta", wt).status, "the worktree must build").toBe(0);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const content = messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");
		const writing = text.includes("write into the directory");
		const delta = writing
			? { tool_calls: [{ index: 0, id: "meta-cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf meta > who.txt" }) } }] }
			: { content: "write complete" };
		const frame = (data: Record<string, unknown>, finish: string | null): string => `data: ${JSON.stringify({ id: "meta-probe", object: "chat.completion.chunk", model: "meta-probe", choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, writing ? "tool_calls" : "stop") + "data: [DONE]\n\n");
	});
	const warnings: string[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const lockFile = join(dir, "wt-meta.lock");
	new DatabaseSync(lockFile).close();
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions"), onWarning: (message) => warnings.push(message) });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${portOf(server)}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "meta-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "meta-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/meta-probe", thinkingLevel: "low" });
		// 1. A healthy worktree must still be allowed (no false rejection).
		await pool.setMemberDir("w1", wt, lockFile);
		const ok = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof ok, `a healthy worktree must still accept dispatches: ${ok instanceof Error ? ok.message : ok}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "the write must land in the worktree").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 2. Delete only `commondir` first: a linked worktree's gitdir depends on it by design, and git itself no longer recognizes the directory without it.
		const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: wt, encoding: "utf8" }).stdout.trim();
		expect(gitDir.includes(".git/worktrees/"), `the worktree gitdir must be locatable: ${gitDir}`).toBeTruthy();
		const commonFile = join(gitDir, "commondir");
		const commonText = readFileSync(commonFile, "utf8");
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "git must recognize this worktree before commondir is deleted").toBe(0);
		rmSync(commonFile, { force: true });
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "git itself must refuse this directory after commondir is deleted (evidence)").not.toBe(0);
		const noCommon = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(noCommon instanceof Error && noCommon.message.includes("git worktree metadata is stale"), `a stale commondir must be refused: ${noCommon}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "no write may happen while commondir is stale").toBeTruthy();
		// Once commondir is restored no re-registration is needed (every dispatch revalidates).
		writeFileSync(commonFile, commonText);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "git must recognize this worktree again once commondir is written back").toBe(0);
		const healed = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof healed, `it must be allowed again once commondir is written back: ${healed instanceof Error ? healed.message : healed}`).toBe("string");
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. A `.git` pointer occupied by a FIFO: it must be judged invalid at once, without blocking the front desk on a read (the old existsSync did not block; this is the regression guard).
		const pointerFile = join(wt, ".git");
		const pointerText = readFileSync(pointerFile, "utf8");
		rmSync(pointerFile, { force: true });
		const fifo = spawnSync("mkfifo", [pointerFile], { encoding: "utf8" });
		if (fifo.status === 0) {
			const started = Date.now();
			const fifoRefused = await pool.prompt("w1", "write into the directory").catch((error) => error);
			const elapsed = Date.now() - started;
			expect(fifoRefused instanceof Error && fifoRefused.message.includes("git worktree metadata is stale"), `a FIFO in place of the pointer must be refused: ${fifoRefused}`).toBeTruthy();
			expect(elapsed, `a FIFO pointer must not block the dispatch (took ${elapsed}ms)`).toBeLessThan(5_000);
			expect(!existsSync(join(wt, "who.txt")), "no write may happen while a FIFO occupies the pointer").toBeTruthy();
			rmSync(pointerFile, { force: true });
		}
		writeFileSync(pointerFile, pointerText);
		// 4. The whole gitdir is deleted (directory and `.git` pointer file both left behind) — the exact site of the previous regression.
		rmSync(gitDir, { recursive: true, force: true });
		expect(existsSync(join(wt, ".git")), "the `.git` pointer file must still exist (this is the real defect scene)").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. The dispatch must be refused, naming the invalid metadata.
		const refused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(refused instanceof Error, `stale metadata must fail the dispatch: ${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `the refusal reason must name the safety semantics: ${refused.message}`).toBeTruthy();
		expect(refused.message.includes("git worktree metadata is stale"), `the refusal reason must point at the stale metadata: ${refused.message}`).toBeTruthy();
		expect(warnings.some((message) => message.includes("git worktree metadata is stale")), `a warning must be emitted explicitly: ${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "no member write may happen in a directory with stale metadata").toBeTruthy();
		// 4. The registration is kept: the same dispatch keeps being refused (not a one-off flake), and recovery comes from re-registering.
		const again = await pool.ensureMember("w1").catch((error) => error);
		expect(again instanceof Error && again.message.includes("git worktree metadata is stale"), `it must keep refusing until the registration is updated: ${again}`).toBeTruthy();
		// 5. Rebuilding and re-registering restores it.
		git("worktree", "prune");
		const wt2 = join(dir, "wt-meta-2");
		expect(git("worktree", "add", "-q", "-b", "steward/meta-2", wt2).status, "rebuilding the worktree must succeed").toBe(0);
		const lock2 = join(dir, "wt-meta-2.lock");
		new DatabaseSync(lock2).close();
		await pool.setMemberDir("w1", wt2, lock2);
		const recovered = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof recovered, `re-registering must recover it: ${recovered instanceof Error ? recovered.message : recovered}`).toBe("string");
		expect(existsSync(join(wt2, "who.txt")), "after recovery the write must land in the new worktree").toBeTruthy();
		// 6. A legitimate symlink: with `.git` symlinked to a gitfile or a repository directory git works as usual (rc=0), so the gate must follow and not falsely refuse.
		const soft = join(dir, "wt-soft");
		expect(git("worktree", "add", "-q", "-b", "steward/soft", soft).status, "the symlink case worktree must build").toBe(0);
		const softLock = join(dir, "wt-soft.lock");
		new DatabaseSync(softLock).close();
		const softPointer = readFileSync(join(soft, ".git"), "utf8");
		const softLink = join(dir, "wt-soft.gitfile");
		writeFileSync(softLink, softPointer);
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(softLink, join(soft, ".git"));
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: soft, encoding: "utf8" }).status, "git itself must accept a symlink to a gitfile (rc=0)").toBe(0);
		await pool.setMemberDir("w1", soft, softLock);
		const viaLink = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof viaLink, `a legitimate gitfile symlink must be allowed: ${viaLink instanceof Error ? viaLink.message : viaLink}`).toBe("string");
		expect(existsSync(join(soft, "who.txt")), "a symlinked worktree must accept writes").toBeTruthy();
		// A broken (dangling) link must be refused, citing git rc=128 as evidence.
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(join(dir, "does-not-exist"), join(soft, ".git"));
		// Git searches upward for a parent repository: the temp repo is itself a repository, so a ceiling is required to see "dangling link = unusable".
		const ceiling = { cwd: soft, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } };
		expect(spawnSync("git", ["status", "--porcelain"], ceiling).status, "git must refuse a dangling symlink (evidence)").not.toBe(0);
		const dangling = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(dangling instanceof Error && dangling.message.includes("git worktree metadata is stale"), `a dangling symlink must be refused: ${dangling}`).toBeTruthy();
		// 7. An unborn branch (HEAD pointing at a ref that does not exist yet) is a legitimate live repository: it must not be refused just because "the ref is missing".
		const unborn = join(dir, "wt-unborn");
		expect(git("worktree", "add", "-q", "-b", "steward/unborn-base", unborn).status, "the unborn-branch worktree must build").toBe(0);
		expect(spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/brand-new"], { cwd: unborn, encoding: "utf8" }).status, "HEAD must point at the unborn branch").toBe(0);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: unborn, encoding: "utf8" }).status, "git status must be rc=0 under an unborn branch (evidence)").toBe(0);
		const unbornLock = join(dir, "wt-unborn.lock");
		new DatabaseSync(unbornLock).close();
		await pool.setMemberDir("w1", unborn, unbornLock);
		const unbornOk = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof unbornOk, `an unborn branch must be allowed: ${unbornOk instanceof Error ? unbornOk.message : unbornOk}`).toBe("string");
		// 8. A "half gitdir" with HEAD+objects but no refs/: the structural criterion must refuse it consistently with git (evidence rc=128).
		const half = join(dir, "wt-half");
		mkdirSync(half, { recursive: true });
		const halfGitDir = join(dir, "half-gitdir");
		mkdirSync(halfGitDir, { recursive: true });
		writeFileSync(join(halfGitDir, "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(join(halfGitDir, "objects"), { recursive: true });
		writeFileSync(join(half, ".git"), `gitdir: ${halfGitDir}\n`);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: half, encoding: "utf8" }).status, "git must report not a git repository under a half gitdir (evidence)").not.toBe(0);
		const halfLock = join(dir, "wt-half.lock");
		new DatabaseSync(halfLock).close();
		await pool.setMemberDir("w1", half, halfLock);
		const halfRefused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(halfRefused instanceof Error && halfRefused.message.includes("git worktree metadata is stale"), `a half gitdir must be refused: ${halfRefused}`).toBeTruthy();
		expect(!existsSync(join(half, "who.txt")), "no write may happen in a half gitdir").toBeTruthy();
		// 9. A file-clean `git init` (the pointer-directory entry): when `.git` is a directory its metadata directory is itself, and it must be allowed as usual.
		const fresh = join(dir, "wt-fresh");
		expect(git("init", "-q", "-b", "main", fresh).status === 0 && !existsSync(join(fresh, ".git", "refs", "heads", "main")), "the fresh repo must not have birthed any branch yet").toBeTruthy();
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: fresh, encoding: "utf8" }).status, "git must accept an empty git init directory (evidence)").toBe(0);
		const freshLock = join(dir, "wt-fresh.lock");
		new DatabaseSync(freshLock).close();
		await pool.setMemberDir("w1", fresh, freshLock);
		const freshOk = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof freshOk, `an empty git init directory must be allowed: ${freshOk instanceof Error ? freshOk.message : freshOk}`).toBe("string");
		expect(existsSync(join(fresh, "who.txt")), "the write must land in that directory").toBeTruthy();
		// 10. `.git` symlinked to another repository's metadata directory: git rc=0, so the gate must follow and allow it.
		const metaRepo = join(dir, "meta-repo");
		expect(git("init", "-q", "-b", "main", metaRepo).status, "the target repo must init").toBe(0);
		const linkDir = join(dir, "wt-linkdir");
		mkdirSync(linkDir, { recursive: true });
		symlinkSync(join(metaRepo, ".git"), join(linkDir, ".git"));
		const ceilingOf = (target: string): SpawnSyncOptionsWithStringEncoding => ({ cwd: target, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } });
		expect(spawnSync("git", ["status", "--porcelain"], ceilingOf(linkDir)).status, "git must accept a symlink to a metadata directory (evidence)").toBe(0);
		const linkLock = join(dir, "wt-linkdir.lock");
		new DatabaseSync(linkLock).close();
		await pool.setMemberDir("w1", linkDir, linkLock);
		const linkOk = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof linkOk, `a symlinked directory must be allowed: ${linkOk instanceof Error ? linkOk.message : linkOk}`).toBe("string");
		// 11. A symlink cycle (ELOOP): refused without throwing an uncaught exception and without blocking.
		const loopDir = join(dir, "wt-loop");
		mkdirSync(loopDir, { recursive: true });
		symlinkSync(join(loopDir, ".git"), join(loopDir, ".git"));
		const loopLock = join(dir, "wt-loop.lock");
		new DatabaseSync(loopLock).close();
		// Switching directories may itself be blocked first by the rack's fail-closed check (`worktree is gone`), so the error must be visible rather than thrown through the host.
		const loopSet = await pool.setMemberDir("w1", loopDir, loopLock).then(() => undefined, (error) => error);
		const loopRefused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		const loopMessage = `${loopSet instanceof Error ? loopSet.message : ""}${loopRefused instanceof Error ? loopRefused.message : ""}`;
		expect(loopMessage.includes("worktree missing") || loopMessage.includes("git worktree metadata is stale"), `a symlink cycle must be refused visibly: ${loopMessage || "no error at all"}`).toBeTruthy();
		expect(!existsSync(join(loopDir, "who.txt")), "no write may happen in a symlink-cycle directory").toBeTruthy();
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("member model-degradation warnings echo the on-disk config language: a zh team config replies in Chinese, en contains no CJK", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-lang-"));
	trackTempDir(dir);
	const stewardRoot = join(dir, ".pi", "steward", "teams", "default");
	mkdirSync(stewardRoot, { recursive: true });
	const cjk = /[\u4e00-\u9fff]/;
	// This hits the very wrapper the real call site in rack.ts uses: the language is read from the member's own steward root, defaulting to en when unreadable.
	const resolve = () =>
		resolveConfiguredModelForMember("nope/missing", undefined, [], () => false, stewardRoot);

	// 1) No config: English by default, and no Chinese may leak.
	expect(memberLanguageOf(stewardRoot), "with no config the language defaults to en").toBe("en");
	expect(cjk.test(resolve().warning ?? ""), `an en warning must not contain Chinese: ${resolve().warning}`).toBe(false);

	// 2) With zh in the team config: both the language and the warnings the real call site gets must be Chinese (the historical Chinese shape kept verbatim).
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "the team config language must be read first").toBe("zh");
	const zh = resolve().warning ?? "";
	expect(zh.includes("模型配置回退"), `a degradation warning under a zh config must reply in Chinese: ${zh}`).toBe(true);

	// 3) A project-level config (with no language under the team) works too; an explicit en on the team overrides the project's zh.
	rmSync(join(stewardRoot, "config.json"), { force: true });
	writeFileSync(join(dir, ".pi", "steward", "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "the project-level config language must be read too").toBe("zh");
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
	const en = resolve().warning ?? "";
	expect(memberLanguageOf(stewardRoot), "the team en must override the project zh").toBe("en");
	expect(cjk.test(en), `an en warning must not contain Chinese: ${en}`).toBe(false);
	expect(en).not.toBe(zh);

	// 4) Global fallback: when neither team nor project sets language, read the global config PI_STEWARD_GLOBAL_CONFIG points at; the team still wins.
	const savedGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	try {
		const globalConfig = join(dir, "global-config.json");
		for (const stale of [join(stewardRoot, "config.json"), join(dir, ".pi", "steward", "config.json")]) {
			rmSync(stale, { force: true });
		}
		writeFileSync(globalConfig, JSON.stringify({ language: "zh" }), "utf8");
		process.env.PI_STEWARD_GLOBAL_CONFIG = globalConfig;
		expect(memberLanguageOf(stewardRoot), "the global config language must be read too").toBe("zh");
		expect((resolve().warning ?? "").includes("模型配置回退"), "the degradation warning under a global zh config should reply in Chinese").toBe(true);
		writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
		expect(memberLanguageOf(stewardRoot), "the team en must override the global zh").toBe("en");
	} finally {
		if (savedGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = savedGlobal;
	}
});

it("memberLanguageOf reads the project-level config only for a teams/<name> steward root", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-lang-root-layout-"));
	trackTempDir(dir);
	const projectRoot = join(dir, ".pi", "steward");
	const teamRoot = join(projectRoot, "teams", "default");
	mkdirSync(teamRoot, { recursive: true });
	// A stray <repo>/config.json (a plain repo config) must never be read as the project steward config.
	writeFileSync(join(dir, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	const savedGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	try {
		process.env.PI_STEWARD_GLOBAL_CONFIG = "none";
		expect(memberLanguageOf(projectRoot), "a project-level steward root ignores <repo>/config.json").toBe("en");
		expect(memberLanguageOf(teamRoot), "a teams/<name> root ignores <repo>/config.json too").toBe("en");
		// The project's own .pi/steward/config.json still applies to both layouts.
		writeFileSync(join(projectRoot, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
		expect(memberLanguageOf(projectRoot), "the project steward config itself is read").toBe("zh");
		expect(memberLanguageOf(teamRoot), "a teams/<name> root reads the project-level config two levels up").toBe("zh");
	} finally {
		if (savedGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = savedGlobal;
	}
});

it("tool_update heartbeat: accepted by protocol, refreshes idle watchdog without tripping no-settle, and keeps StatusTracker fresh without bumping revision", async () => {
	// 1) Protocol IPC boundary accepts lightweight `tool_update`
	expect(isRackEvent({ kind: "tool_update", tool: "bash", generation: 1 })).toBe(true);

	// 2) StatusTracker updates lastEventAt without bumping revisionCount (zero prompt-cache churn)
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-tool-update-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.markAlive("w1");
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "pnpm check" } });
	const revBefore = tracker.revisionCount;
	const tsBefore = tracker.get("w1")?.lastEventAt ?? 0;
	await sleep(15);
	tracker.observe("w1", { kind: "tool_update", tool: "bash" });
	expect(tracker.revisionCount).toBe(revBefore);
	expect(tracker.get("w1")?.lastEventAt ?? 0).toBeGreaterThanOrEqual(tsBefore);

	// 3) RackPool idle watchdog renews on `tool_update`: heartbeats spaced 30 virtual ms apart across 180 virtual ms,
	//    with a 110ms idle timeout — the task must survive and settle cleanly instead of hitting `no settle (idle)`.
	const pool = new hostModule.RackPool({
		rackSize: 2,
		cwd: dir,
		sessionsDir: paths.members,
		stewardRoot: paths.root,
	});
	const allocated = (pool as unknown as { rackFor(member: string): InstanceType<typeof hostModule.RackProcess> }).rackFor("w1");
	let activePromptId = "";
	allocated.send = (async (cmd: Record<string, unknown>) => {
		if (cmd.type === "prompt") {
			activePromptId = String(cmd.promptId ?? "");
			return { queued: true };
		}
		return { ok: true };
	}) as unknown as typeof allocated.send;
	pool.ensureMember = (async () => allocated) as unknown as typeof pool.ensureMember;

	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const perfHost = performance as unknown as { now: () => number };
	const realPerfNow = performance.now.bind(performance);
	type ClockTimer = FakeTimer & { dueAt: number };
	let virtualNow = 0;
	const virtualTimers: ClockTimer[] = [];
	const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
	// Controllable clock: the idle watchdog arms setTimeout only; time is advanced explicitly, so the test never races a real 110ms wall-clock window.
	timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): ClockTimer => {
		const timer: ClockTimer = { fn, ms, args, cleared: false, dueAt: virtualNow + Number(ms ?? 0), unref: () => timer, hasRef: () => false, _idleTimeout: ms };
		virtualTimers.push(timer);
		return timer;
	}) as unknown;
	timerHost.clearTimeout = ((timer?: unknown): void => {
		if (timer && typeof timer === "object" && "dueAt" in timer) (timer as ClockTimer).cleared = true;
		else realClearTimeout(timer as NodeJS.Timeout);
	}) as unknown;
	perfHost.now = () => virtualNow;

	try {
		const runPromise = pool.runTask("w1", "run long check", 110, undefined, 0);
		for (let i = 0; i < 200 && activePromptId.length === 0; i += 1) await realSleep(5);
		expect(activePromptId.length, "the dispatch must be acknowledged before the clock is driven").toBeGreaterThan(0);
		const pushEvent = (event: Record<string, unknown>) => {
			rackState(allocated).handleLine(JSON.stringify({ type: "event", name: "w1", event }));
		};
		const idleTimers = () => virtualTimers.filter((timer) => timer.ms === 110);
		const liveIdleTimer = () => idleTimers().find((timer) => !timer.cleared);

		pushEvent({ kind: "tool_start", tool: "bash" });
		expect(liveIdleTimer(), "tool_start must arm the idle watchdog").toBeTruthy();
		for (let i = 0; i < 6; i += 1) {
			virtualNow += 30;
			pushEvent({ kind: "tool_update", tool: "bash" });
			const live = liveIdleTimer();
			expect(live, `heartbeat ${i + 1} must keep exactly one idle timer armed`).toBeTruthy();
			expect((live?.dueAt ?? 0) > virtualNow, `heartbeat ${i + 1} must rearm the watchdog: due ${live?.dueAt} vs now ${virtualNow} virtual ms`).toBe(true);
		}
		// Six heartbeats span 180 virtual ms > the 110ms cap, so surviving proves the timer was renewed; the initial timer must have been replaced, not fired.
		expect(virtualNow, "the heartbeats must span longer than the idle timeout").toBeGreaterThan(110);
		expect(idleTimers().length, "the initial arm plus one rearm per heartbeat").toBe(7);
		expect(idleTimers().filter((timer) => !timer.cleared).length, "stale idle timers must be cleared on rearm, only the newest stays live").toBe(1);
		pushEvent({ kind: "tool_end", tool: "bash", isError: false });
		pushEvent({ kind: "settled", id: activePromptId, text: "heartbeat-ok" });

		const outcome = await runPromise;
		expect(outcome.status, `tool_update heartbeats should prevent idle timeout: ${JSON.stringify(outcome)}`).toBe("done");
		expect(outcome.text).toBe("heartbeat-ok");
		expect(idleTimers().filter((timer) => !timer.cleared).length, "settling must clear the last idle timer").toBe(0);
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		perfHost.now = realPerfNow;
		await pool.shutdownAndWait().catch(() => undefined);
	}
});

it("resolveHostCodingAgentEntry forwards the host pi SDK entry via PI_STEWARD_HOST_SDK and model_info updates StatusTracker", () => {
	const { resolveHostCodingAgentEntry, rackSpawnEnv } = hostModule;
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-host-sdk-")));
	try {
		const pkgRoot = join(dir, "pi-host", "packages", "coding-agent");
		const cliPath = join(pkgRoot, "dist", "bundle", "cli.js");
		const indexPath = join(pkgRoot, "dist", "index.js");
		const binDir = join(dir, "bin");
		const symlinkBin = join(binDir, "pi");
		mkdirSync(join(pkgRoot, "dist", "bundle"), { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFileSync(
			join(pkgRoot, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				version: "1.9.0",
				exports: { ".": { import: "./dist/index.js" } },
			}),
			"utf8",
		);
		writeFileSync(cliPath, "// cli\n", "utf8");
		writeFileSync(indexPath, "export {};\n", "utf8");
		symlinkSync(cliPath, symlinkBin);

		const expectedHref = pathToFileURL(indexPath).href;
		expect(resolveHostCodingAgentEntry(symlinkBin, {})).toBe(expectedHref);
		expect(rackSpawnEnv(4, {}, symlinkBin).PI_STEWARD_HOST_SDK).toBe(expectedHref);
		expect(resolveHostCodingAgentEntry(symlinkBin, { PI_STEWARD_HOST_SDK: "file:///override/index.js" })).toBe(
			"file:///override/index.js",
		);
		expect(rackSpawnEnv(4, {}, symlinkBin).NODE_USE_ENV_PROXY).toBeUndefined();
		const proxiedEnv = rackSpawnEnv(4, { HTTPS_PROXY: "http://127.0.0.1:10810", NO_PROXY: "127.*,localhost" }, symlinkBin);
		expect(proxiedEnv.NODE_USE_ENV_PROXY).toBe("1");
		expect(proxiedEnv.NO_PROXY?.split(",")).toContain("127.0.0.1");
		expect(proxiedEnv.no_proxy?.split(",")).toContain("127.0.0.1");
		expect(rackSpawnEnv(4, { https_proxy: "http://127.0.0.1:10810", NODE_USE_ENV_PROXY: "0" }, symlinkBin).NODE_USE_ENV_PROXY).toBe("0");

		// Headless rack children always get non-interactive git defaults even when the host shell exported an interactive editor.
		const gitEnv = rackSpawnEnv(4, { GIT_EDITOR: "vim", GIT_SEQUENCE_EDITOR: "vim", GIT_TERMINAL_PROMPT: "1" }, symlinkBin);
		expect(gitEnv.GIT_EDITOR).toBe("true");
		expect(gitEnv.GIT_SEQUENCE_EDITOR).toBe("true");
		expect(gitEnv.GIT_TERMINAL_PROMPT).toBe("0");
		const rebaseRepo = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-git-editor-")));
		execFileSync("git", ["init", "-q"], { cwd: rebaseRepo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: rebaseRepo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: rebaseRepo });
		// Configure a deliberately blocking core.editor to prove rackSpawnEnv prevents git rebase --continue from invoking it.
		execFileSync("git", ["config", "core.editor", "exit 42"], { cwd: rebaseRepo });
		writeFileSync(join(rebaseRepo, "f.txt"), "base\n", "utf8");
		execFileSync("git", ["add", "f.txt"], { cwd: rebaseRepo });
		execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: rebaseRepo });
		const baseBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: rebaseRepo, encoding: "utf8" }).trim();
		execFileSync("git", ["checkout", "-q", "-b", "feat"], { cwd: rebaseRepo });
		writeFileSync(join(rebaseRepo, "f.txt"), "feat\n", "utf8");
		execFileSync("git", ["commit", "-q", "-am", "feat change"], { cwd: rebaseRepo });
		execFileSync("git", ["checkout", "-q", baseBranch], { cwd: rebaseRepo });
		writeFileSync(join(rebaseRepo, "f.txt"), "main\n", "utf8");
		execFileSync("git", ["commit", "-q", "-am", "main change"], { cwd: rebaseRepo });
		execFileSync("git", ["checkout", "-q", "feat"], { cwd: rebaseRepo });
		const conflict = spawnSync("git", ["rebase", baseBranch], { cwd: rebaseRepo, env: { ...process.env, ...gitEnv }, encoding: "utf8" });
		expect(conflict.status).not.toBe(0);
		writeFileSync(join(rebaseRepo, "f.txt"), "resolved\n", "utf8");
		execFileSync("git", ["add", "f.txt"], { cwd: rebaseRepo });
		const continued = spawnSync("git", ["rebase", "--continue"], { cwd: rebaseRepo, env: { ...process.env, ...gitEnv }, encoding: "utf8" });
		expect(continued.status, `git rebase --continue should succeed without invoking core.editor: ${continued.stderr}`).toBe(0);

		const unrelatedScript = join(dir, "other.js");
		writeFileSync(unrelatedScript, "// unrelated\n", "utf8");
		expect(resolveHostCodingAgentEntry(unrelatedScript, {})).toBeUndefined();

		// model_info is a valid RackEvent and updates StatusTracker without altering idle state or being wiped by begin().
		expect(isRackEvent({ kind: "model_info", model: "magpie/group/general", thinkingLevel: "high", fallback: true })).toBe(true);
		const projDir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-actual-model-")));
		const paths = stewardPaths(projDir);
		ensureDirs(paths);
		const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
		tracker.ensureIdle("ning");
		tracker.setActualModel("ning", { model: "magpie/group/general", thinkingLevel: "medium", fallback: true });
		expect(tracker.get("ning")?.state).toBe("idle");
		expect(tracker.get("ning")?.actualModel).toBe("magpie/group/general");
		expect(tracker.get("ning")?.actualThinkingLevel).toBe("medium");
		expect(tracker.get("ning")?.modelFallback).toBe(true);
		tracker.begin("ning", "t-1");
		expect(tracker.get("ning")?.actualModel).toBe("magpie/group/general");
		expect(tracker.get("ning")?.modelFallback).toBe(true);
		tracker.clearActualModel("ning");
		expect(tracker.get("ning")?.actualModel).toBeUndefined();
		expect(tracker.get("ning")?.modelFallback).toBeUndefined();
		rmSync(projDir, { recursive: true, force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol: a cancelled in-flight request is 'unknown' and a pre-send refusal is 'not-sent' — never a bare rejection that invites a blind retry", () => {
	// The mirror of the rack's three cancel sites: an entry only sits in `pendingHostRpcs` after `send()` accepted it, so a cancellation there
	// always means "already sent, outcome unknown"; the early return and the send failure never left this process and stay retryable.
	const cancelled = memberRpcCancelReply("The member session was aborted.", "mrpc-7");
	expect(cancelled.ok).toBe(false);
	expect(cancelled.details?.status, "a cancelled in-flight request must be flagged unknown").toBe("unknown");
	expect(cancelled.text).toContain("already been sent");
	expect(cancelled.text).toContain("outcome is unknown");
	expect(cancelled.text).toContain("Check the task state first instead of retrying directly");
	expect(cancelled.text).toContain("mrpc-7");

	const notSent = memberRpcNotSentReply("The foreground connection is closed or the rack is shutting down.", "mrpc-8");
	expect(notSent.ok).toBe(false);
	expect(notSent.details?.status, "a never-sent request stays retryable").toBe("not-sent");
	expect(notSent.text).toContain("never reached the foreground");
	expect(notSent.text, "a pre-send refusal must not claim an unknown outcome").not.toContain("outcome is unknown");

	const timedOut = memberRpcTimeoutReply(30_000, "mrpc-9");
	expect(timedOut.details?.status, "a wait timeout keeps the unknown semantics").toBe("unknown");
});

it("rack-routing: real RackProcess IPC forwards `deliver` frames end-to-end into `<taskId>.v1.md` without falling back to `## Result` `<taskId>.md`", async () => {
	// Every compile-time RackEvent kind (including `deliver`) must pass `isRackEvent` at the IPC boundary.
	expect(ALL_RACK_EVENT_KINDS).toContain("deliver");
	for (const kind of ALL_RACK_EVENT_KINDS) {
		expect(isRackEvent({ kind }), `RackEvent kind "${kind}" must be accepted by isRackEvent`).toBe(true);
	}

	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-deliver-ipc-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossReceipts: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deliver-ipc",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossReceipts.push(text);
			return true;
		},
	});
	await rt.start();

	const probeEntry = join(dir, "probe-deliver-rack.mjs");
	writeFileSync(
		probeEntry,
		[
			'import { createInterface } from "node:readline";',
			"const rl = createInterface({ input: process.stdin });",
			'const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
			'rl.on("line", (line) => {',
			"\tconst cmd = JSON.parse(line);",
			'\tif (cmd.type === "hello") { emit({ id: cmd.id, type: "reply", ok: true, data: {} }); return; }',
			'\tif (cmd.type === "deliver-probe") {',
			'\t\temit({ id: cmd.id, type: "reply", ok: true, data: {} });',
			"\t\temit({",
			'\t\t\ttype: "event",',
			'\t\t\tname: "w1",',
			"\t\t\tevent: {",
			'\t\t\t\tkind: "deliver",',
			"\t\t\t\tgeneration: 1,",
			"\t\t\t\ttaskId: cmd.taskId,",
			"\t\t\t\tfields: {",
			'\t\t\t\t\tsummary: "Path escape containment fixed and verified.",',
			'\t\t\t\t\tapproach: "Added realpath boundary check at memberDir exit.",',
			'\t\t\t\t\tchanges: "- src/project/paths.ts:593-604 realpath containment",',
			'\t\t\t\t\tverification: "- npx vitest run 4/4 green",',
			'\t\t\t\t\trisks: "- None in scope",',
			"\t\t\t\t},",
			'\t\t\t\tbody: "## Summary\\n\\nPath escape containment fixed and verified.\\n\\n## Approach\\n\\nAdded realpath boundary check at memberDir exit.\\n\\n## Changes\\n\\n- src/project/paths.ts:593-604 realpath containment\\n\\n## Verification\\n\\n- npx vitest run 4/4 green\\n\\n## Risks\\n\\n- None in scope",',
			"\t\t\t\texpectedVersion: 1,",
			"\t\t\t},",
			"\t\t});",
			"\t\treturn;",
			"\t}",
			'\temit({ id: cmd.id, type: "reply", ok: true, data: {} });',
			"});",
		].join("\n"),
		"utf8",
	);

	const rack = new RackProcess("rack-deliver-probe", dir, true, undefined, false, { entry: probeEntry });
	try {
		// Wire real RackProcess stdout events straight into StewardRuntime's pool event listeners (exercising `RackProcess.handleLine` -> `isRackEvent` -> `StewardRuntime`).
		const listeners = poolState(rt.pool).eventHandlers;
		rack.onEvent((member, event) => {
			for (const fn of listeners) fn(member, event);
		});

		let finishRunTask!: (res: { status: "done"; text: string }) => void;
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.runTask = () =>
			new Promise((resolve) => {
				finishRunTask = resolve;
			});

		const created = await rt.createTask("w1", "Fix path containment");
		expect(created.taskId).toBeTruthy();
		const taskId = created.taskId;

		await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		await rack.send({ type: "deliver-probe", taskId }, RACK_HANDSHAKE_MS);

		const delivDir = join(paths.members, "worker-Aria-w1", "deliverables");
		const v1Path = join(delivDir, `${taskId}.v1.md`);
		const fallbackPath = join(delivDir, `${taskId}.md`);
		expect(await until(() => existsSync(v1Path), 5_000), "real IPC deliver frame must write <taskId>.v1.md").toBe(true);

		// Settle the member's closing turn text ("Closing line after deliver.") and verify `settleTaskOutcome` does NOT overwrite or write fallback `<taskId>.md` (`## Result`).
		finishRunTask({ status: "done", text: "Closing line after deliver." });
		await rt.settlePending(3000);
		const v1Doc = readFileSync(v1Path, "utf8");
		expect(v1Doc).toContain(`# Deliverable: ${taskId} (v1)`);
		expect(v1Doc).toContain("## Summary\n\nPath escape containment fixed and verified.");
		expect(v1Doc).toContain("## Approach\n\nAdded realpath boundary check at memberDir exit.");
		expect(v1Doc).toContain("## Changes\n\n- src/project/paths.ts:593-604 realpath containment");
		expect(v1Doc).toContain("## Verification\n\n- npx vitest run 4/4 green");
		expect(v1Doc).toContain("## Risks\n\n- None in scope");
		expect(v1Doc).not.toContain("## Result");
		expect(existsSync(fallbackPath)).toBe(false);
		expect(bossReceipts.some((r) => r.includes("[deliver v1 from Aria]"))).toBe(true);

		const closed = await rt.finishTask("boss", taskId, { outcome: "done" });
		expect(closed.ok).toBe(true);
		expect(existsSync(v1Path)).toBe(true);
		expect(existsSync(fallbackPath)).toBe(false);
	} finally {
		await rack.shutdown().catch(() => undefined);
		await rt.stopAndWait().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});
