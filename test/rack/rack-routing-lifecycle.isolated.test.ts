import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { ENV_HINT_BUILD } from "../../src/rack/host.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState, rackState, } from "./_rack-internals.ts";
import { isProcessAlive } from "../helpers/process-tree.ts";
import { compileRackInto } from "./compile-rack.ts";
import { RACK_HANDSHAKE_MS, childOf, crashScope, root, sleep, until } from "./_rack-routing-fixture.ts";

const { RackProcess, rackRuntime, typeScriptEnvironmentHint } = hostModule;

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
	process.stderr.write(`rack-routing: this machine's Node cannot run the TS probe (${localStrip.stderr.split("\n")[0]})\n`);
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
	const original = {
		isSourceEntry: rackRuntime.isSourceEntry,
		distEntry: rackRuntime.distEntry,
		typescriptSupported: rackRuntime.typescriptSupported,
	};
	rackRuntime.isSourceEntry = () => true;
	rackRuntime.distEntry = () => undefined;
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
		rackRuntime.distEntry = original.distEntry;
		rackRuntime.typescriptSupported = original.typescriptSupported;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing: when Node lacks TypeScript erase but dist/rack/rack.js exists, RackProcess automatically falls back to the compiled JS entry without --experimental-strip-types", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-dist-fallback-"));
	trackTempDir(dir);
	const fakeDistRack = join(dir, "dist-rack.mjs");
	writeFileSync(
		fakeDistRack,
		[
			'import { createInterface } from "node:readline";',
			'const rl = createInterface({ input: process.stdin });',
			'rl.on("line", (line) => {',
			'  const msg = JSON.parse(line);',
			'  if (msg.type === "hello") {',
			'    process.stdout.write(JSON.stringify({ id: msg.id, type: "reply", ok: true, data: { pid: process.pid, execArgv: process.execArgv } }) + "\\n");',
			'  }',
			'});',
		].join("\n"),
		"utf8",
	);
	const original = {
		isSourceEntry: rackRuntime.isSourceEntry,
		distEntry: rackRuntime.distEntry,
		typescriptSupported: rackRuntime.typescriptSupported,
	};
	rackRuntime.isSourceEntry = () => true;
	rackRuntime.distEntry = () => fakeDistRack;
	rackRuntime.typescriptSupported = () => false;
	const rack = new RackProcess("rack-dist-fallback", dir);
	try {
		const hello = (await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS)) as { pid?: number; execArgv?: string[] };
		expect(typeof hello.pid).toBe("number");
		expect(hello.execArgv ?? []).not.toContain("--experimental-strip-types");
		expect((rack as unknown as { sourceEntry?: boolean }).sourceEntry).toBe(false);
	} finally {
		rackRuntime.isSourceEntry = original.isSourceEntry;
		rackRuntime.distEntry = original.distEntry;
		rackRuntime.typescriptSupported = original.typescriptSupported;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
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

