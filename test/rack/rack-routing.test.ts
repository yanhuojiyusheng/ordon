import { expect, it } from "vitest";
import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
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
import { isRackEvent, memberLanguageOf, memberRpcTimeoutReply, resolveConfiguredModelForMember } from "../../src/rack/rack-protocol.ts";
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
// The defect Lao Chen measured: calling `RackProcess.send()` with a nonexistent cwd makes node emit only error + close
// (exitCode=-2, never exit), so the layer above never sees a single crash, the child stays in the pool, and the respawn backoff
// never kicks in either (every send spawns once more). All three outcomes are pinned here:
// cannot start, started then SIGKILLed, and an explicit shutdown.
const { RackProcess, rackRuntime, typeScriptEnvironmentHint } = hostModule;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Generous handshake budget for spawning real Node child processes under heavy host CPU load (resolves immediately on reply). */
const RACK_HANDSHAKE_MS = 20_000;

/** The result of `Array.find` must be readable directly: a missing one means the fixture never reached the expected branch, and blowing up exposes it earlier than an assertion. */
const must = <T>(value: T | undefined, what: string): T => {
	if (!value) throw new Error(`夹具缺少 ${what}`);
	return value;
};

/** The private `child` only exists once the child process is up: crash/signal cases assert it is there first. */
const childOf = (rack: InstanceType<typeof hostModule.RackProcess>) => {
	const child = rackState(rack).child;
	if (!child) throw new Error("rack 子进程必须已起来");
	return child;
};

/** These cases use a virtual clock instead of the real `setTimeout`: taking over the globalThis timers means working around the Timeout overload types. */
const timerHost = globalThis as unknown as { setTimeout: unknown; clearTimeout: unknown };
/** The global marker the extension entry point uses to block same-process recursive loading (not part of the standard global types). */
const flagHost = globalThis as { __piStewardInRack?: boolean };

/** `server.address()` is a string for a unix socket: only TCP is listened on here, so the assertion takes the port directly. */
const portOf = (server: ReturnType<typeof createServer>): number => {
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error(`模型桩必须监听 TCP：${address}`);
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

it("rack-routing：spawn 失败（cwd 不存在）要报下线并退避重拉，一次失败只发一次事件", async () => {
	const scope = crashScope();
	const missing = join(tmpdir(), `steward-rack-missing-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-spawn-fail", missing);
	const crashes: Array<{ reason: string; members: string[] }> = [];
	rack.onCrash((reason, members) => crashes.push({ reason, members }));
	try {
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		// Leave enough of a window to observe later respawns: once the backoff is broken, this sees hundreds instead of a few.
		await sleep(1400);
		expect(crashes.length, `spawn 失败必须报下线、并且真的重拉过：实际 ${crashes.length} 次`).toBeGreaterThanOrEqual(2);
		expect(crashes.length, `重拉必须按退避走（200ms→5s 封顶、上限 5 次），1.4s 内不该打满：实际 ${crashes.length} 次`).toBeLessThanOrEqual(6);
		expect(crashes.every(
				(item) => item.reason.includes("spawn failed") && item.reason.includes("ENOENT") && item.reason.includes(missing),
			), `下线原因要指到 spawn 失败本身并带上 cwd，而不是「exited (code=-2)」：${crashes[0]?.reason}`).toBeTruthy();
		// "One failure emits exactly one event": the spawn-failure crash log is written by the error handler, and the
		// settle handler must reuse it; if both handlers reported, this would double.
		const spawnErrors = scope.entries("rack-spawn-error");
		expect(spawnErrors.length, `每次 spawn 失败应恰好一条日志与一次下线通知：日志 ${spawnErrors.length} 条 vs 通知 ${crashes.length} 次`).toBe(crashes.length);
		expect(scope.entries("rack-exit").length, "spawn 失败不该被记成 rack-exit").toBe(0);
		const pool = rack;
		expect(rackState(pool).dead, "结算后必须对外报「本代已死」").toBe(true);
		expect(rackState(pool).child, "结算后池子里不能还挂着那个起不来的 child").toBe(undefined);
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
	}
});

it("rack-routing：await 到失败后立即重试，两代各自都要报一次下线（临界）", async () => {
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
		expect(afterFirst, `await 到拒绝时下线通知应该已经发出（不等 close）：实际 ${afterFirst} 次`).toBeGreaterThanOrEqual(1);
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		await sleep(200);
		expect(crashes.length, `重试的那一代也要各报一次下线：${afterFirst} → ${crashes.length} 次`).toBeGreaterThan(afterFirst);
		// The background backoff spawns a few more generations, so the log count must match the notification count one to one (one failure, one event).
		expect(scope.entries("rack-spawn-error").length, `每次失败应恰好一条日志与一次通知：日志 ${scope.entries("rack-spawn-error").length} 条 vs 通知 ${crashes.length} 次`).toBe(crashes.length);
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
	}
});

it("rack-routing：spawn 失败之后把 cwd 修好，下一次派活能重新上线", async () => {
	const scope = crashScope();
	const dir = join(tmpdir(), `steward-rack-recover-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-recover", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		await rack.send({ type: "ping" }, 1500).catch(() => undefined);
		expect(await until(() => crashes.length > 0, 1500), "cwd 不存在时应当先报一次下线").toBeTruthy();
		expect(rack.isUp, "起不来的那几代都不该算在线").toBe(false);
		// With cwd fixed: the previous generation is dead, and a real dispatch must not be blocked by the backoff (ensure only voids the old timer).
		mkdirSync(dir, { recursive: true });
		const crashedBefore = crashes.length;
		// `isUp` alone is not enough: only a real reply from the child counts as "really alive".
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, `修好 cwd 后 hello 应回真实 pid：${JSON.stringify(hello)}`).toBe("number");
		await sleep(300);
		expect(crashes.length, `成功拉起后不该再报下线：${crashes.length - crashedBefore} 次多余`).toBe(crashedBefore);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing：正常启动后被 SIGKILL 仍只报一次崩溃并重拉（exit 路径无回归）", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-kill-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-kill", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, RACK_HANDSHAKE_MS).catch(() => undefined);
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "rack 子进程应当能正常拉起").toBeTruthy();
		const pool = rack;
		childOf(pool).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "被杀后要报下线").toBeTruthy();
		await sleep(300);
		expect(crashes.length, `exit 与 close 都会送达，但只该结算一次：实际 ${crashes.length} 次`).toBe(1);
		expect(crashes[0]?.includes("signal=SIGKILL"), `下线原因要带上信号：${crashes[0]}`).toBeTruthy();
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "第一次崩溃应当立刻重拉，不等退避").toBeTruthy();
		expect(scope.entries("rack-exit").length, "正常退出的崩溃日志也只该写一条").toBe(1);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing：rack 非正常退出后组杀回收孙进程，孤儿不再继续写 worktree", async (ctx) => {
	if (process.platform === "win32") {
		ctx.skip("Windows 没有 POSIX 进程组语义，测不了负 PID 组杀");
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
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "探针 rack 应当能拉起").toBeTruthy();
		const pidFile = `${heartbeat}.pid`;
		expect(await until(() => existsSync(pidFile) && existsSync(heartbeat), RACK_HANDSHAKE_MS), "孙进程应当写出 pid 与心跳").toBeTruthy();
		const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
		expect(Number.isInteger(grandchildPid) && grandchildPid > 0, `孙进程 pid 非法：${grandchildPid}`).toBeTruthy();
		await sleep(300);
		// Kill only the leader (not the process group): the old implementation settled without a group kill, so the grandchild kept writing to the same worktree.
		childOf(rack).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, RACK_HANDSHAKE_MS), "leader 应当先退出并结算一次").toBeTruthy();
		const before = readFileSync(heartbeat, "utf8").length;
		await sleep(800);
		const after = existsSync(heartbeat) ? readFileSync(heartbeat, "utf8").length : 0;
		const alive = isProcessAlive(grandchildPid);
		expect(after === before && !alive, `结算时组杀应回收孙进程且止写：before=${before} after=${after} alive=${alive}`).toBeTruthy();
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

it("rack-routing：进程已在跑时收到的 error 不冒充 spawn 失败，随后的 exit 日志保持干净", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-live-error-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-live-error", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, "rack 应当先正常起来").toBe("number");
		// An error carrying a pid (a failed kill, say) is not "never started", so it must not rewrite the settlement reason.
		childOf(rack).emit?.("error", new Error("boom-while-running"));
		childOf(rack).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "被杀后仍要报下线").toBeTruthy();
		await sleep(200);
		expect(crashes.length, `一次退出只报一次：实际 ${crashes.length} 次`).toBe(1);
		expect(!crashes[0]?.includes("spawn failed"), `有 pid 的 error 不能把退出写成 spawn failed：${crashes[0]}`).toBeTruthy();
		expect(crashes[0]?.includes("signal=SIGKILL"), `exit 结算要保留真实信号：${crashes[0]}`).toBeTruthy();
		expect(scope.entries("rack-exit").length, `exit 应自己写一条崩溃日志：${scope.entries("rack-exit").length} 条`).toBe(1);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing：崩溃后重拉又遇 spawn 失败，也不能丢掉尚未接回的成员（真实回归）", async () => {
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
	rack.rememberRole("w1", "worker", "你是工人");
	const sent: Array<Record<string, unknown>> = [];
	const originalSend = rack.send.bind(rack);
	rack.send = (cmd, timeoutMs) => {
		sent.push({ type: cmd.type, name: cmd.name });
		return originalSend(cmd, timeoutMs);
	};
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, `rack 应当先正常起来：${JSON.stringify(hello)}`).toBe("number");
		const pool = rack;
		// Lao Chen's site: the rack's cwd is renamed -> SIGKILL -> the first respawn hits ENOENT -> then the directory is renamed back.
		renameSync(dir, moved);
		childOf(pool).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "被杀后要报下线").toBeTruthy();
		expect(await until(() => crashes.some((reason) => reason.includes("spawn failed")), 4000), "cwd 不可用时重拉本身就该失败并报 spawn failed").toBeTruthy();
		// Key: the generation whose spawn failed never spawned anyone, so an empty roster must not overwrite "members not yet reattached".
		expect(rackState(pool).pendingRecover.has("w1"), "重拉遇 spawn 失败后，待恢复名单不能被清空").toBeTruthy();
		renameSync(moved, dir);
		const again = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof again.pid, `cwd 恢复后 hello 应正常：${JSON.stringify(again)}`).toBe("number");
		expect(await until(() => sent.some((frame) => frame.type === "spawn" && frame.name === "w1"), 5000), `恢复后必须重放 w1 的会话，否则成员停在「进程活了、会话没了」：${JSON.stringify(sent.slice(-6))}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(moved, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing：主动 shutdown 不报崩溃、也不重拉", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-shutdown-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-shutdown", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, RACK_HANDSHAKE_MS).catch(() => undefined);
		expect(await until(() => rack.isUp, RACK_HANDSHAKE_MS), "rack 子进程应当能正常拉起").toBeTruthy();
		await rack.shutdown();
		await sleep(300);
		expect(crashes.length, `主动关闭不算崩溃：实际报了 ${crashes.length} 次`).toBe(0);
		const pool = rack;
		expect(rackState(pool).child === undefined && rackState(pool).respawnTimer === undefined, "关闭后不该留着 child 或退避定时器").toBeTruthy();
		expect(rack.isUp, "关闭后必须报「不在线」").toBe(false);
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
	process.stderr.write(`rack-routing: 本机 Node 跑不了 TS 探针（${localStrip.stderr.split("\n")[0]}）\n`);
}

it("rack-routing：能力判定只看构建期 node_use_amaro，父进程禁用 strip-types 不算缺能力", () => {
	// With the official parent Node running --no-experimental-strip-types, process.features.typescript becomes false,
	// yet a child explicitly passing --experimental-strip-types still runs; judging by features would misread a healthy environment as incompatible.
	expect(rackRuntime.typescriptSupported({ variables: { node_use_amaro: true } }), "构建期启用 Amaro 时必须判定为支持（与父进程的 --no-experimental-strip-types 无关）").toBeTruthy();
	expect(!rackRuntime.typescriptSupported({ variables: { node_use_amaro: false } }), "构建期关闭 Amaro 时必须判定为不支持").toBeTruthy();
	expect(rackRuntime.typescriptSupported({ variables: {} }) && rackRuntime.typescriptSupported({}), "拿不到构建字段时不能预先拒绝（交给子进程自己报错，别误伤新版本 Node）").toBeTruthy();
	const hint = typeScriptEnvironmentHint();
	for (const word of ["22.19.0", "rack.js"]) {
		expect(hint.includes(word), `修复提示必须能照做（缺「${word}」）：${hint}`).toBeTruthy();
	}
	// A child's error line only proves "this Node cannot run it directly"; the field may never have been read, so the hint must not invent its value.
	expect(!hint.includes("node_use_amaro"), `子进程判据的提示不得宣称 node_use_amaro 的取值：${hint}`).toBeTruthy();
	// The field value may only be named outright when the build-time field really read false.
	const buildHint = typeScriptEnvironmentHint(ENV_HINT_BUILD);
	expect(buildHint.includes("node_use_amaro=false"), `构建期字段为 false 时提示应说清原因：${buildHint}`).toBeTruthy();
});

it("rack-routing：源码入口判定看同目录有没有 rack.ts", () => {
	// Vitest loads `src/rack/host.ts` directly: the no-arg verdict looks at the module's own directory, and rack.ts sits right next to that source.
	// (The old runner ran from the tsc output directory, which has no rack.ts, so the old assertion was false.)
	expect(rackRuntime.isSourceEntry(), "Vitest 直跑源码，模块自身的入口判定必须认成源码直跑").toBe(true);
	const sourceDir = mkdtempSync(join(tmpdir(), "steward-rack-src-"));
	trackTempDir(sourceDir);
	try {
		expect(!rackRuntime.isSourceEntry(sourceDir), "空目录不是源码入口").toBeTruthy();
		writeFileSync(join(sourceDir, "rack.ts"), "export {};\n");
		expect(rackRuntime.isSourceEntry(sourceDir), "同目录有 rack.ts 就是源码直跑（只有源码才需要擦除能力）").toBeTruthy();
	} finally {
		rmSync(sourceDir, { recursive: true, force: true });
	}
});

it("rack-routing：Node 缺 TypeScript 擦除时源码启动给可操作提示，且不空转重拉", async () => {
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
		expect(error instanceof Error && error.message.includes(hint), `源码起不来时必须同步给出可操作提示：${error?.message ?? error}`).toBeTruthy();
		expect((error as Error).message.includes("node_use_amaro=false"), `预检分支可说明是因为构建期字段为 false：${(error as Error).message}`).toBeTruthy();
		expect(rackState(rack).child, "环境不兼容时不该 spawn（否则只会多刷一条 ERR_NO_TYPESCRIPT 崩溃）").toBe(undefined);
		expect(rackState(rack).respawnTimer, "环境不兼容时不得排退避重拉").toBe(undefined);
		// Dispatch again: same hint, no fresh spawn, no repeated crash noise.
		const again = await rack.send({ type: "hello" }, 3000).catch((err) => err);
		expect(again instanceof Error && again.message.includes(hint), `重复派活要给同一条提示：${again?.message ?? again}`).toBeTruthy();
		await sleep(400);
		expect(crashes.length, `环境不兼容不是崩溃，不该上报下线：${crashes.length} 次`).toBe(0);
		expect(scope.entries("rack-exit").length, "环境不兼容不该写 rack-exit 崩溃日志").toBe(0);
	} finally {
		rackRuntime.isSourceEntry = original.isSourceEntry;
		rackRuntime.typescriptSupported = original.typescriptSupported;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing：父进程仅禁用 strip-types 时子进程仍能 hello（能力判定不误伤正常环境）", async (ctx) => {
	if (!localStrip.ok || localStrip.unsupported) {
		ctx.skip("本机 Node 缺少 TypeScript 擦除，跑不了这条正向对照");
		return;
	}
	const off = spawnSync(process.execPath, ["--no-experimental-strip-types", "-e", "console.log(JSON.stringify(process.features.typescript))"], {
		encoding: "utf8",
		timeout: 15_000,
	});
	// Premise check: this flag only disables erasing in this process (features become false); build-time capability is still supported.
	expect(off.status === 0 && off.stdout.trim() === "false", `--no-experimental-strip-types 应只影响本进程自身（features.typescript=false）：${off.stdout}${off.stderr}`).toBeTruthy();
	expect(rackRuntime.typescriptSupported(), "父进程禁用 strip-types 不得影响构建期能力判定，否则会误伤正常环境").toBeTruthy();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-parent-flag-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-parent-flag", dir);
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(typeof hello.pid, `子进程显式启用擦除后必须能起来：${JSON.stringify(hello)}`).toBe("number");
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

it("rack-routing：预检放行后子进程报 ERR_NO_TYPESCRIPT，只结算一次且不再重拉", async () => {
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
		expect(error instanceof Error, `子进程报错后 send 必须 reject：${error}`).toBeTruthy();
		expect((error as Error).message.includes(hint), `首次失败就要带可操作修法：${(error as Error).message}`).toBeTruthy();
		expect(rackState(rack).child, "退出后不该留着 child").toBe(undefined);
		expect(rackState(rack).respawnTimer, "ERR_NO_TYPESCRIPT 不是偶发崩溃，不得排退避重拉").toBe(undefined);
		await sleep(600);
		expect(crashes.length, `这一代只结算一次崩溃（没重拉就不会有第二次）：${crashes.length} 次`).toBe(1);
		expect(crashes[0]?.includes(hint), `崩溃原因要带可操作修法：${crashes[0]}`).toBeTruthy();
		expect(scope.entries("rack-exit").length, `只该写一条 rack-exit 崩溃日志：${scope.entries("rack-exit").length} 条`).toBe(1);
		// Next dispatch: the same fix hint, and no pointless extra generation just because "it crashed last time".
		const again = await rack.send({ type: "hello" }, 5000).catch((err) => err as Error);
		expect(again instanceof Error && again.message.includes(hint), `下一次 send 必须给同一修法：${again?.message ?? again}`).toBeTruthy();
		expect(rackState(rack).respawnTimer, "重试后同样不得排重拉").toBe(undefined);
		await sleep(400);
		expect(crashes.length, `重试也不该再报崩溃：${crashes.length} 次`).toBe(1);
		expect(scope.entries("rack-exit").length, `重试也不该再写崩溃日志：${scope.entries("rack-exit").length} 条`).toBe(1);
	} finally {
		rackRuntime.isSourceEntry = original.isSourceEntry;
		rackRuntime.typescriptSupported = original.typescriptSupported;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("rack-routing：非「源码直跑＋非零退出＋Node 完整报错行」的 ERR_NO_TYPESCRIPT 字样都必须照常重拉", async () => {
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
		{ label: "编译版（Node 报错形态）", sourceEntry: false, stderr: NO_TYPESCRIPT_STDERR, exitCode: 1 },
		{ label: "源码版（普通方括号日志，非报告行）", sourceEntry: true, stderr: plainBracketStderr, exitCode: 1 },
		{ label: "源码版（只有词，非报告形态）", sourceEntry: true, stderr: plainWordStderr, exitCode: 1 },
		{ label: "源码版（原生形态但 exit=0）", sourceEntry: true, stderr: NO_TYPESCRIPT_STDERR, exitCode: 0 },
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
			expect(error instanceof Error, `${label}：子进程报普通错误后 send 必须 reject：${error}`).toBeTruthy();
			expect(!(error as Error).message.includes(hint), `${label}：普通错误不得带环境不兼容修法：${(error as Error).message}`).toBeTruthy();
			expect(await until(() => crashes.length >= 2, RACK_HANDSHAKE_MS), `${label}：必须照常重拉（实测 ${crashes.length} 次崩溃）`).toBeTruthy();
			expect(rackState(rack).environmentFailure, `${label}：普通错误不得被标成环境不兼容：${rackState(rack).environmentFailure}`).toBe(undefined);
			expect(crashes.every((reason) => !reason.includes("无法启动")), `${label}：崩溃原因不得写成环境不兼容：${JSON.stringify(crashes.slice(0, 2))}`).toBeTruthy();
			expect(scope.entries("rack-exit").length, `${label}：每次崩溃都该有 rack-exit 日志：${scope.entries("rack-exit").length} 条`).toBeGreaterThanOrEqual(2);
		} finally {
			rackRuntime.isSourceEntry = original.isSourceEntry;
			rackRuntime.typescriptSupported = original.typescriptSupported;
			await rack.shutdown().catch(() => undefined);
			rmSync(dir, { recursive: true, force: true });
			scope.restore();
		}
	}
});

it("rack-routing：编译版 rack 在发行版 Node 上继续成功 hello", async (ctx) => {
	// The distribution Node lacks erase support, but the compiled rack.js does not need it: environment incompatibility may only block running sources, never the compiled build.
	const probe = existsSync(DISTRO_NODE) ? probeTypeScriptStrip(DISTRO_NODE) : undefined;
	if (!probe?.unsupported) {
		ctx.skip(`本机没有缺擦除能力的发行版 Node（${DISTRO_NODE}）`);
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
		expect(typeof hello.pid, `编译版 rack 在发行版 Node 上必须能起来：${JSON.stringify(hello)}`).toBe("number");
		expect(rackState(rack).child?.exitCode === null, "发行版 Node 的子进程必须还活着（起来就退出说明编译版也要擦除能力）").toBeTruthy();
		expect(rackState(rack).environmentFailure, `编译版不该被环境能力判定拦住：${rackState(rack).environmentFailure}`).toBe(undefined);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：盘中崩溃（crash:true）自动自愈重跑 1 次，普通失败不重试，release-dir 超时强杀僵死 rack", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-crash-retry-"));
	trackTempDir(dir);
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "小满", role: "worker", department: "" }]);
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
				return { status: "done", text: "结论：崩溃后自愈重跑成功" };
			};
			const t1 = await rt.createTask("w1", "验证崩溃自愈重跑", "boss");
			await rt.settlePending(3000);
			expect(calls, `rack 崩溃（crash:true）必须触发一次自动重跑，实际调用 ${calls} 次`).toBe(2);
			const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
			expect(m1 && m1.status === "done" && m1.retries === 1, `指标应记录 done + retries=1：${JSON.stringify(m1)}`).toBeTruthy();

			// 2) A non-crash failure (an ordinary timeout/model error, no crash:true) does not trigger a rerun by mistake (retries=0)
			let normalCalls = 0;
			rt.pool.runTask = async () => {
				normalCalls += 1;
				return { status: "failed", text: "", error: "no settle (idle 120s)" };
			};
			const t2 = await rt.createTask("w1", "验证普通超时不重跑", "boss");
			await rt.settlePending(3000);
			expect(normalCalls, `非崩溃失败不应自动重跑，实际调用 ${normalCalls} 次`).toBe(1);
			const m2 = readTaskMetrics(paths).find((m) => m.taskId === t2.taskId);
			expect(m2 && m2.status === "failed" && m2.retries === 0, `非崩溃失败应记 retries=0：${JSON.stringify(m2)}`).toBeTruthy();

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
			expect(killed.includes("rack-hung"), "release-dir 超时必须强杀僵死 rack").toBeTruthy();
			expect(rel?.confirmed, `强杀僵死 rack 后应返回 confirmed:true：${JSON.stringify(rel)}`).toBe(true);
			expect(!poolState(rt.pool).memberDirs.has("w1"), "强杀后应清理 memberDirs 登记").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：PI_STEWARD_IN_RACK 防递归加载、破损协议帧记崩溃日志而非静默吞掉", async () => {
	const { rackSpawnEnv } = hostModule;

	// 1) rackSpawnEnv injects PI_STEWARD_IN_RACK=1 automatically, and the extension entry point exits early on it instead of registering recursively
	const env = rackSpawnEnv(6, {});
	expect(env.PI_STEWARD_IN_RACK, `rackSpawnEnv 必须注入 PI_STEWARD_IN_RACK=1：${JSON.stringify(env)}`).toBe("1");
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
	expect(registered, `PI_STEWARD_IN_RACK=1 时扩展不得递归注册任何命令/工具/钩子，实际 ${registered}`).toBe(0);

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
	expect(registered, `__piStewardInRack=true（且 process.env 已净化）时扩展仍不得递归注册，实际 ${registered}`).toBe(0);

	// 1b) When the outer process carries PI_STEWARD_IN_RACK=1 (a member running pnpm test inside a Rack),
	//     Vitest's global setup clears it before any case runs, so the extension entry point cannot exit early and cause a false red.
	expect(process.env.PI_STEWARD_IN_RACK, `Vitest 全局 setup 必须先于用例清除继承来的 PI_STEWARD_IN_RACK：${process.env.PI_STEWARD_IN_RACK}`).toBe(undefined);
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
	expect(polluted.code, `污染环境下的探针必须正常退出：${polluted.stderr}`).toBe(0);
	const probeReport = JSON.parse(polluted.stdout || "{}");
	expect(probeReport.inRack, `setup 必须清掉继承来的 PI_STEWARD_IN_RACK：${polluted.stdout}`).toBe(null);
	expect(probeReport.registered, `PI_STEWARD_IN_RACK=1 下扩展仍必须照常注册（否则整轮假红）：${polluted.stdout}`).toBeGreaterThan(0);

	// 2) On a corrupt protocol frame RackProcess must write a rack-protocol-corrupt crash log instead of swallowing it silently
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-corrupt-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-corrupt", dir);
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(hello.envClean, `真实 rack 子进程启动后必须立即从 process.env 清除 PI_STEWARD_IN_RACK：${JSON.stringify(hello)}`).toBe(true);
		rackState(rack).handleLine("not-valid-json-from-rogue-extension");
		const entries = scope.entries("rack-protocol-corrupt");
		expect(entries.length === 1 && readFileSync(scope.file, "utf8").includes("not-valid-json"), `破损帧应记入崩溃日志：${JSON.stringify(entries)}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("P1 回归：异会话跨进程返工触发 ownershipOfRow 拒绝、deliverReport 紧急 blocker 向运行中部长传 steer", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-g3-"));
	trackTempDir(dir);
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "老周", role: "manager", department: "core" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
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
					reportPath: join(paths.reports, "t-x.md"),
					createdAt: 1,
					run: { sessionId: "sess-new", taskId: "t-x", target: "w1", text: "x", generation: 1, acceptedAt: 1, sender: "boss", started: { at: 200 } },
				},
				{ target: "w1", generation: 1, text: "x", sender: "boss", acceptedAt: 1, cancellation: new AbortController() },
				["active", "pending_review"],
				100,
			);
			expect(refused && refused.includes("sess-new"), `异会话接管后 ownershipOfRow 必须拒绝旧会话覆盖：${refused}`).toBeTruthy();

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
				{ kind: "report", generation: 1, reportKind: "blocker", text: "数据库迁移阻塞", escalate: false },
			);
			expect(calls.some((c) => c.who === "m1" && c.streaming === "steer" && c.text.includes("数据库迁移阻塞")), `向运行中部长发紧急 blocker 汇报必须传 steer：${JSON.stringify(calls)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：RackProcess 双向处理 member_rpc 帧并通过 stdin 回写 member_rpc_reply", async () => {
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
		expect(await until(() => written.some((line) => line.includes('"member_rpc_reply"')), 2000), `RackProcess 应向子进程 stdin 回写 member_rpc_reply：${JSON.stringify(written)}`).toBeTruthy();
		const replyFrame = JSON.parse(written.find((line) => line.includes('"member_rpc_reply"'))?.trim() ?? "{}");
		expect(replyFrame.rpcId === "mrpc-42" &&
				replyFrame.ok === true &&
				replyFrame.text === "handled:m1:board" &&
				replyFrame.details?.taskId === "t-rpc-ok", `回写帧内容必须完整匹配：${JSON.stringify(replyFrame)}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：release-dir 被在途成员拒绝时把具体原因回传宿主，并保留会话与目录登记", async () => {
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
		pool.bindRole("w1", "worker", undefined, { codename: "阿一", model: "stub/hang", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "长任务", promptId: "busy-1" }, 10_000);
		expect(ack.queued, `跟踪式派活应立刻回执：${JSON.stringify(ack)}`).toBe(true);
		// Look directly at the failure frame the rack sent back: the reason must be in the protocol's `error` field, not `data.error`.
		let frameError: string | undefined;
		try {
			await rack.send({ type: "release-dir", name: "w1" }, 10_000);
		} catch (error) {
			frameError = (error as Error).message;
		}
		expect(frameError?.includes("refusing to release the directory") && frameError?.includes("in-flight tasks"), `release-dir 失败帧必须带具体原因：${JSON.stringify(frameError)}`).toBeTruthy();
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel && rel.confirmed === false && /refusing to release the directory/.test(rel.reason ?? ""), `拒绝原因必须原样到达宿主：${JSON.stringify(rel)}`).toBeTruthy();
		expect(rack.spawnedNames.includes("w1") && rack.dirOf("w1") === workdir, "拒绝后必须保留成员会话与目录登记").toBeTruthy();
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

it("rack-routing：stdin 写入失败立即撤销 pending 并清计时器，正常答复与失败只结算一次", async () => {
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
		expect(rejected, `同步写入错误必须原样拒绝：实际 ${rejected}`).toBe(syncError);
		expect(rackState(rack).pending.size, `同步写入失败后不得留下 pending：${rackState(rack).pending.size} 项`).toBe(0);
		expect(created.length > 0 && created.every((timer) => cleared.includes(timer)), `同步写入失败必须清掉超时计时器：created=${created.length} cleared=${cleared.length}`).toBeTruthy();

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
		expect(asyncRejected, `异步写入错误必须原样拒绝：实际 ${asyncRejected}`).toBe(asyncError);
		expect(rackState(rack).pending.size, `异步写入错误后不得留下 pending：${rackState(rack).pending.size} 项`).toBe(0);

		// 3) A normal reply arrives first: a late or duplicate write-failure callback must not reject an already successful request.
		let lateCallback: ((error?: Error | null) => void) | undefined;
		rackState(rack).child = fakeChild((_line, cb) => {
			lateCallback = cb;
		});
		const okPending = rack.send({ type: "hello" }, 60_000);
		const okId = [...rackState(rack).pending.keys()][0];
		rackState(rack).handleLine(JSON.stringify({ id: okId!, type: "reply", ok: true, data: { pid: 7 } }));
		expect((await okPending).pid, "正常 reply 帧必须先结算成功").toBe(7);
		lateCallback?.(new Error("late EPIPE"));
		await sleep(10);
		expect(rackState(rack).pending.size, `迟到的写失败回调不得重建 pending：${rackState(rack).pending.size} 项`).toBe(0);

		// 4) Concurrent requests: only the failed one is cleared, the other still gets its reply normally.
		const callbacks = new Map<string, (error?: Error | null) => void>();
		rackState(rack).child = fakeChild((line, cb) => {
			callbacks.set(JSON.parse(line).id, cb);
		});
		const first = rack.send({ type: "hello" }, 60_000);
		const second = rack.send({ type: "hello" }, 60_000);
		const ids = [...rackState(rack).pending.keys()];
		expect(ids.length, `两个在途请求都应在册：${ids.length}`).toBe(2);
		callbacks.get(ids[0]!)?.(new Error("first EPIPE"));
		const firstError = await first.then(
			() => null,
			(error) => error,
		);
		expect(firstError?.message, `第一项应以自身写入错误拒绝：${firstError?.message}`).toBe("first EPIPE");
		expect(rackState(rack).pending.size, `并发请求只清失败的那一项：${rackState(rack).pending.size} 项`).toBe(1);
		rackState(rack).handleLine(JSON.stringify({ id: ids[1], type: "reply", ok: true, data: { pid: 8 } }));
		expect((await second).pid, "未失败的另一项应照常结算").toBe(8);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：成员 RPC 等待超时必须回 status:unknown + requestId，区别于明确拒绝与发送前失败", async () => {
	// The timeout receipt's shape is produced uniformly by the protocol side: the host may still be running or may already have persisted after 30s, so it must never collapse into a plain error.
	expect(typeof memberRpcTimeoutReply, "协议侧必须导出 memberRpcTimeoutReply").toBe("function");
	const timeoutReply = memberRpcTimeoutReply(30_000, "board-timeout-1");
	expect(timeoutReply.ok, `超时回执必须是失败态：${JSON.stringify(timeoutReply)}`).toBe(false);
	expect(timeoutReply.details?.status, `超时必须带 status:unknown：${JSON.stringify(timeoutReply)}`).toBe("unknown");
	expect(timeoutReply.details?.timeoutMs, `超时回执必须保留时限：${JSON.stringify(timeoutReply)}`).toBe(30_000);
	expect(timeoutReply.text.includes("result unknown") && timeoutReply.text.includes("may still be running") && timeoutReply.text.includes("board-timeout-1"), `超时正文必须讲清结果未知、宿主可能仍在执行，并带上原请求编号：${timeoutReply.text}`).toBeTruthy();
	const fallback = {
		disconnectedText: "前台没接住这条请求（连接已断），等它回来再试。",
		submittedText: "已提交。",
		submittedDetails: {},
	};
	const emit = () => false;
	const request = { kind: "board", requestId: "board-timeout-1", generation: 1 } as const;
	const timedOut = await dispatchMemberRequest(request, emit, async () => timeoutReply, fallback);
	expect(timedOut.isError, "超时仍是错误回执（不能假装成功）").toBe(true);
	expect(timedOut.details?.status, `tool result 必须保留结果未知语义：${JSON.stringify(timedOut.details)}`).toBe("unknown");
	expect(timedOut.details?.requestId, "tool result 必须保留请求编号").toBe("board-timeout-1");
	expect(timedOut.content[0]?.text.includes("result unknown") &&
			timedOut.content[0]?.text.includes("retrying") &&
			timedOut.content[0]?.text.includes("board-timeout-1"), `超时正文必须提醒先核对状态、勿盲目重试，且模型可见正文也要带上请求编号：${timedOut.content[0]?.text}`).toBeTruthy();

	// An explicit rejection and a send-time failure keep the plain error receipt, so they are not confused with the unknown result a timeout implies.
	const refusedReply = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "无权限执行该操作" }), fallback);
	expect(refusedReply.details?.status === "error" && refusedReply.isError === true, "明确拒绝保持 status:error").toBeTruthy();
	expect(refusedReply.details?.requestId, "明确拒绝保留请求编号").toBe("board-timeout-1");
	const unsent = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "前台连接已断开，请求未执行。" }), fallback);
	expect(unsent.details?.status === "error" && unsent.isError === true, "发送前失败保持 status:error").toBeTruthy();

	// Still a pending success state while under review (subsequent approval receipts keep their semantics).
	const pendingReply = await dispatchMemberRequest(
		request,
		emit,
		async () => ({ ok: false, text: "已提交审批", details: { status: "pending", requestId: "appr-1" } }),
		fallback,
	);
	expect(pendingReply.details?.status === "pending" && pendingReply.details?.ok === true, "审批中保持 pending 成功态").toBeTruthy();
	// Review in progress keeps the existing receipt semantics: details.requestId is the request id (reply.details overrides the fallback); do not change it.
	expect(pendingReply.details?.requestId, "审批中保持既有审批编号语义").toBe("appr-1");
});

it("rack-routing：abort 抛错必须先复位 busy，失败后重连不被误判在途（release-dir 可放行）", async () => {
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
		pool.bindRole("w1", "worker", undefined, { codename: "阿一", model: "stub/hang", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "长任务", promptId: "abort-broken-1" }, 10_000);
		expect(ack.queued, `跟踪式派活应立刻回执：${JSON.stringify(ack)}`).toBe(true);

		let abortError: string | undefined;
		try {
			await rack.send({ type: "abort", name: "w1" }, 10_000);
		} catch (error) {
			abortError = (error as Error).message;
		}
		expect(abortError?.includes("simulated abort failure"), `abort 抛错必须原样回到宿主：${abortError}`).toBeTruthy();

		// busy must be reset by now: otherwise release-dir refuses with "member w1 still has an in-flight task or awaits one".
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel?.confirmed, `abort 失败后 busy 必须已复位、release-dir 应放行：${JSON.stringify(rel)}`).toBe(true);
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

it("rack-routing：忙成员剩的回合 >60s 时交接不报假失败、落盘恰一次；真卡死仍按 900s 报错", async () => {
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
		response.end(frame({ role: "assistant", content: "回合完成" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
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
		pool.bindRole("w1", "worker", undefined, { codename: "阿一", model: "stub/gated", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "长任务", promptId: "handover-slow-1" }, 10_000);
		expect(ack.queued, `跟踪式派活应立刻回执：${JSON.stringify(ack)}`).toBe(true);
		expect(await until(() => requests.length === 1, 10_000), "模型桩必须已收到首个回合请求（成员处于 busy）").toBeTruthy();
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
		const waitForHandoverTimer = async () => {
			for (let i = 0; i < 200; i += 1) {
				const entry = [...rackState(rack).pending.values()].find((pending) => (pending.timer?.ms ?? pending.timer?._idleTimeout) === 900_000);
				if (entry) return entry;
				await tick();
			}
			return undefined;
		};

		let outcome;
		const first = pool.insert("w1", "交接正文一", "slow-d1");
		first.then(() => { outcome = "resolved"; }, (error) => { outcome = `rejected:${(error as Error).message}`; });
		expect(await waitForHandoverTimer(), "交接必须挂上单列的写盘预算计时器").toBeTruthy();
		advance(61_000);
		await tick();
		expect(outcome, `忙成员剩的回合 >60s 时交接不得报假失败：${outcome}`).toBe(undefined);
		release();
		expect((await first), "交接写完盘后 ack 应正常返回").toBe("");
		expect(outcome, "交接 ack 必须正常结算").toBe("resolved");
		expect(markerCount("slow-d1"), `慢回合交接必须恰好落盘一次，实际 ${markerCount("slow-d1")} 条`).toBe(1);

		// The <60s idle path is unchanged: the member is idle, so the handover should persist quickly and still exactly once.
		expect((await pool.insert("w1", "交接正文二", "slow-d2")), "空闲交接应正常回执").toBe("");
		expect(markerCount("slow-d2"), `空闲交接必须恰好落盘一次，实际 ${markerCount("slow-d2")} 条`).toBe(1);

		// A real deadlock: gate one more round, run the virtual clock a full 900s, and the handover must fail on time with a receipt naming the entry and the cap.
		holding = true;
		const before = requests.length;
		const ack2 = await rack.send({ type: "prompt", name: "w1", text: "长任务二", promptId: "handover-slow-2" }, 10_000);
		expect(ack2.queued, `第二次派活也应立刻回执：${JSON.stringify(ack2)}`).toBe(true);
		for (let i = 0; i < 200 && requests.length === before; i += 1) {
			await new Promise((resolve) => realSetTimeout(resolve, 25));
		}
		expect(requests.length, "第二次回合必须已打到模型桩").toBeGreaterThan(before);
		const stuck = pool.insert("w1", "交接正文三", "slow-d3");
		stuck.catch(() => undefined);
		expect(await waitForHandoverTimer(), "卡死交接也必须挂上写盘预算计时器").toBeTruthy();
		advance(900_000);
		const stuckError = await stuck.catch((error) => error);
		expect(stuckError instanceof Error, `真卡死时交接必须按时超时：${stuckError}`).toBeTruthy();
		expect(stuckError.message.includes("timeout on sendPrompt(handover)"), `超时回执要点名入口：${stuckError.message}`).toBeTruthy();
		expect(stuckError.message.includes("after 900s"), `超时回执要写明当前上限：${stuckError.message}`).toBeTruthy();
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

it("rack-routing：setDir/updateBinding/spawn 各自收紧时限，超时回执带入口名与当前上限", async () => {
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
		const spawn = must(pick("spawn"), "spawn 帧");
		const cwd = must(pick("cwd"), "cwd 帧");
		const rebind = must(pick("rebind"), "rebind 帧");
		expect(spawn, "spawn 帧必须发出去").toBeTruthy();
		expect(spawn.timeoutLabel, `spawn 超时回执要能认出入口：${spawn.timeoutLabel}`).toBe("spawnMember(spawn)");
		expect(typeof spawn.timeoutMs === "number" && spawn.timeoutMs <= 60_000, `spawn 时限要收紧到 ≤60s：${spawn.timeoutMs}`).toBeTruthy();
		expect(cwd.timeoutLabel, `cwd 超时回执要能认出入口：${cwd.timeoutLabel}`).toBe("setDir(cwd)");
		expect(typeof cwd.timeoutMs === "number" && cwd.timeoutMs <= 30_000, `setDir 时限要收紧到 ≤30s：${cwd.timeoutMs}`).toBeTruthy();
		expect(rebind.timeoutLabel, `rebind 超时回执要能认出入口：${rebind.timeoutLabel}`).toBe("updateBinding(rebind)");
		expect(typeof rebind.timeoutMs === "number" && rebind.timeoutMs <= 15_000, `updateBinding 时限要收紧到 ≤15s：${rebind.timeoutMs}`).toBeTruthy();
	} finally {
		rack.send = realSend;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：sendPrompt 投递超时回执点名入口并写明当前上限", async () => {
	const { rack, dir } = await silentRack("prompt-timeout");
	try {
		const error = await rack.send({ type: "hello" }, 1200, "sendPrompt(prompt result)").catch((err) => err);
		expect(error instanceof Error, `假子进程不回帧时必须超时：${error}`).toBeTruthy();
		expect((error as Error).message.includes("timeout on sendPrompt(prompt result)"), `回执要点名入口：${(error as Error).message}`).toBeTruthy();
		expect((error as Error).message.includes("(limit 1200ms)"), `回执要写明当前上限：${(error as Error).message}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：普通 prompt 保留结果预算，insert 仍短预算，交接等写盘凭证单列长预算", async () => {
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
		expect((await pool.prompt("m", "等结果")), "普通 prompt 应取回整轮正文").toBe("prompt-ok");
		expect((await pool.insert("m", "插队", undefined)), "insert 应取回投递确认回执").toBe("prompt-ok");
		expect((await pool.insert("m", "交接", "d1")), "交接应取回 ack").toBe("handover-ok");
		const result = must(seen.find((entry) => entry.type === "prompt" && entry.timeoutLabel === "sendPrompt(prompt result)"), "prompt 结果预算帧");
		expect(result, `普通 prompt 必须带结果预算 label：${JSON.stringify(seen)}`).toBeTruthy();
		expect(result.timeoutMs, `普通 prompt 结果预算必须保留 900s：${result.timeoutMs}`).toBe(900_000);
		const insert = must(seen.find((entry) => entry.type === "prompt" && entry.timeoutLabel === "sendPrompt(insert)"), "insert 投递确认帧");
		expect(insert, `insert 必须带投递确认 label：${JSON.stringify(seen)}`).toBeTruthy();
		expect(insert.timeoutMs, `insert 投递确认必须仍是 60s：${insert.timeoutMs}`).toBe(60_000);
		const handover = must(seen.find((entry) => entry.type === "handover"), "handover 帧");
		expect(handover?.timeoutLabel, `交接必须带写盘凭证 label：${JSON.stringify(handover)}`).toBe("sendPrompt(handover)");
		// The handover ack waits for the member to go idle before persisting, and a busy member's remaining round can exceed 60s: 60s would misjudge a legitimate handover as a false failure.
		expect(handover.timeoutMs, `交接写盘预算必须与 insertAndWait/settled 的 900s 同量级：${handover.timeoutMs}`).toBe(900_000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：普通 prompt 虚拟跑过 90 秒仍取到整轮结果", async () => {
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
		const promise = pool.prompt("m", "长回合");
		// With the red proof (the old 60s budget) this rejects; catch it first so shutdown does not surface it as an unhandled rejection masking the assertion.
		promise.catch(() => undefined);
		// ensure() starts the child only in send's microtask: let the delivery really attach to the RPC first, then inspect the timer.
		for (let tick = 0; tick < 20 && rackState(rack).pending.size === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
		const promptEntry = [...rackState(rack).pending.entries()].find(([, pending]) => pending.timer?.ms === 900_000 || pending.timer?._idleTimeout === 900_000);
		if (!promptEntry) throw new Error("普通 prompt 必须挂起 900s 结果计时器");
		const [promptId, promptPending] = promptEntry;
		const promptBudget = promptPending.timer?.ms ?? promptPending.timer?._idleTimeout ?? 0;
		expect(promptEntry, `普通 prompt 必须挂起 900s 结果计时器：${JSON.stringify([...rackState(rack).pending.values()].map((p) => p.timer?.ms ?? p.timer?._idleTimeout))}`).toBeTruthy();
		expect(promptBudget, "普通 prompt 不能被 60s 投递预算盯上：虚拟 90 秒内不得到期").toBeGreaterThan(90_000);
		// The virtual clock does not follow real time: run the recorded time budget past 90 seconds before delivering one more frame.
		const elapsedVirtual = 90_000;
		for (const timer of timers) {
			if (timer.cleared || (timer.ms ?? 0) > elapsedVirtual) continue;
			// Settle only this round's prompt timer; the spawn RPC timer from the same send stays untouched so spawn is not judged timed out early.
			if (timer.ms !== promptBudget) continue;
			timer.fn?.(...(timer.args ?? []));
		}
		expect(rackState(rack).pending.has(promptId), "虚拟跑过 90 秒后普通 prompt 的 RPC 不能被判超时").toBeTruthy();
		rackState(rack).handleLine(JSON.stringify({ type: "reply", id: promptId, ok: true, data: { text: "迟到但有效" } }));
		expect((await promise), `长回合结果应原样取回：${await promise}`).toBe("迟到但有效");
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：RPC 超时计时器 unref，不再替派活守住进程退出", async () => {
	const { rack, dir } = await silentRack("timer-unref");
	try {
		// A 900s dispatch: under the old code this timer was ref'd, so the process could not exit until it fired.
		const send = rack.send({ type: "hello" }, 900_000, "sendPrompt(prompt)");
		// Attach a handler for the possible rejection first: shutdown -> failAll rejects it synchronously, and an unhandled one would become an unhandled rejection.
		const settled = send.catch(() => undefined);
		const pending = [...rackState(rack).pending.values()].at(-1);
		expect(pending, "send 必须挂起一个 pending").toBeTruthy();
		expect(pending?.timer?.hasRef?.(), "RPC 超时计时器必须 unref，否则没人回帧的派活会把前台进程拖到超时").toBe(false);
		await rack.shutdown();
		await settled;
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing：成员登记目录失联必须显式告警并拒绝在根主目录起会话，重建 worktree 后自动恢复", async () => {
	// Defect site: `ensureBoundMember` dropped a member from the Map as soon as its registered directory was missing, `memberDirOf` fell back to `options.cwd`,
	// and the member silently started a session in the **root main directory** — the next write/bash changed the root main branch, while the front desk only saw "fell back".
	// After the fix: keep the registration, warn naming the missing directory and the root main directory, and throw a rejection; `setMemberDir` to a new worktree restores it.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-stale-dir-"));
	trackTempDir(dir);
	// A real git repo: a member writing in the root main directory leaves a detectable dirty file, and the "not a git directory" branch can be compared against a real repository too.
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "临时仓要能初始化").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "临时仓要有一个提交").toBe(0);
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
		const writing = text.includes("在目录里写");
		const delta = writing
			? { tool_calls: [{ index: 0, id: "stale-cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf stale > who.txt" }) } }] }
			: { content: "写入完成" };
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
		pool.bindRole("w1", "worker", undefined, { codename: "阿一", model: "stub/stale-probe", thinkingLevel: "low" });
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
		const refused = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(refused instanceof Error, `目录失联时派活必须失败：${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `拒绝理由要点名安全语义：${refused.message}`).toBeTruthy();
		expect(refused.message.includes(stale), `拒绝理由要点到失联目录：${refused.message}`).toBeTruthy();
		expect(refused.message.includes(dir), `拒绝理由要点到项目主目录：${refused.message}`).toBeTruthy();
		// The warning must really reach the host (it is silent only when RackPool injects no onWarning).
		expect(warnings.some((message) => message.includes(stale) && message.includes("refusing")), `必须显式告警：${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "根主目录里不能出现成员写的文件").toBeTruthy();
		expect(git("status", "--porcelain", "--untracked-files=no").stdout.trim(), "根主目录必须保持干净（已跟踪文件没有被误写）").toBe("");
		// 2. The same dispatch is still refused before the registration is updated (not a one-off flake).
		const stillRefused = await pool.ensureMember("w1").catch((error) => error);
		expect(stillRefused instanceof Error && stillRefused.message.includes("refusing to fall back to the project root"), `登记未更新前必须持续拒绝：${stillRefused}`).toBeTruthy();
		// 3. A registered directory that exists but is not a git worktree is refused the same way (otherwise edits land in a detached directory and are lost just the same).
		const fakeWt = join(dir, "wt-not-git");
		mkdirSync(fakeWt, { recursive: true });
		const fakeLock = makeLock("wt-not-git.lock");
		await pool.setMemberDir("w1", fakeWt, fakeLock);
		const notGit = await pool.ensureMember("w1").catch((error) => error);
		expect(notGit instanceof Error && notGit.message.includes("git worktree metadata is stale"), `非 git 目录必须拒绝：${notGit}`).toBeTruthy();
		// 4. After rebuilding the worktree and registering it again, dispatch recovers, with traces only in the isolated directory.
		const wt = join(dir, "wt-rebuilt");
		expect(git("worktree", "add", "-q", "-b", "steward/stale-rebuilt", wt).status, "重建 worktree 要成功").toBe(0);
		const rebuiltLock = makeLock("wt-rebuilt.lock");
		await pool.setMemberDir("w1", wt, rebuiltLock);
		const reply = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof reply, `重建后派活必须恢复：${reply instanceof Error ? reply.message : reply}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "本次写入必须落在新建的 worktree 里").toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "根主目录里仍不能出现成员写的文件").toBeTruthy();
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

it("rack-routing：目录还在但 git worktree 元数据失效时必须拒绝派活（不写无法合入的现场）", async () => {
	// Defect site: after `git worktree prune` or deletion of the parent repo's `.git/worktrees/<name>`, the worktree directory and its `.git`
	// pointer file still exist and `existsSync(.git)` is true -> the pool lets it through, members write into a directory git no longer recognizes,
	// and only the merge reports "not a git repository". After the fix liveness is judged in three steps (pointer -> gitdir -> commondir), failing closed once broken.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-git-meta-"));
	trackTempDir(dir);
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "临时仓要能初始化").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "临时仓要有一个提交").toBe(0);
	const wt = join(dir, "wt-meta");
	expect(git("worktree", "add", "-q", "-b", "steward/meta", wt).status, "worktree 要能建出来").toBe(0);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const content = messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");
		const writing = text.includes("在目录里写");
		const delta = writing
			? { tool_calls: [{ index: 0, id: "meta-cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf meta > who.txt" }) } }] }
			: { content: "写入完成" };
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
		pool.bindRole("w1", "worker", undefined, { codename: "阿一", model: "stub/meta-probe", thinkingLevel: "low" });
		// 1. A healthy worktree must still be allowed (no false rejection).
		await pool.setMemberDir("w1", wt, lockFile);
		const ok = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof ok, `良好 worktree 必须照常派活：${ok instanceof Error ? ok.message : ok}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "写入必须落在 worktree 里").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 2. Delete only `commondir` first: a linked worktree's gitdir depends on it by design, and git itself no longer recognizes the directory without it.
		const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: wt, encoding: "utf8" }).stdout.trim();
		expect(gitDir.includes(".git/worktrees/"), `要能定位到 worktree 的 gitdir：${gitDir}`).toBeTruthy();
		const commonFile = join(gitDir, "commondir");
		const commonText = readFileSync(commonFile, "utf8");
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "删 commondir 前 git 必须认这个 worktree").toBe(0);
		rmSync(commonFile, { force: true });
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "删 commondir 后 git 自己必须拒绝该目录（实据）").not.toBe(0);
		const noCommon = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(noCommon instanceof Error && noCommon.message.includes("git worktree metadata is stale"), `commondir 失效必须拒绝：${noCommon}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "commondir 失效时不得写入").toBeTruthy();
		// Once commondir is restored no re-registration is needed (every dispatch revalidates).
		writeFileSync(commonFile, commonText);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "写回 commondir 后 git 必须重新认识该 worktree").toBe(0);
		const healed = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof healed, `写回 commondir 后必须放行：${healed instanceof Error ? healed.message : healed}`).toBe("string");
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. A `.git` pointer occupied by a FIFO: it must be judged invalid at once, without blocking the front desk on a read (the old existsSync did not block; this is the regression guard).
		const pointerFile = join(wt, ".git");
		const pointerText = readFileSync(pointerFile, "utf8");
		rmSync(pointerFile, { force: true });
		const fifo = spawnSync("mkfifo", [pointerFile], { encoding: "utf8" });
		if (fifo.status === 0) {
			const started = Date.now();
			const fifoRefused = await pool.prompt("w1", "在目录里写").catch((error) => error);
			const elapsed = Date.now() - started;
			expect(fifoRefused instanceof Error && fifoRefused.message.includes("git worktree metadata is stale"), `FIFO 占位必须拒绝：${fifoRefused}`).toBeTruthy();
			expect(elapsed, `FIFO 占位不得把派活阻塞住（耗时 ${elapsed}ms）`).toBeLessThan(5_000);
			expect(!existsSync(join(wt, "who.txt")), "FIFO 占位时不得写入").toBeTruthy();
			rmSync(pointerFile, { force: true });
		}
		writeFileSync(pointerFile, pointerText);
		// 4. The whole gitdir is deleted (directory and `.git` pointer file both left behind) — the exact site of the previous regression.
		rmSync(gitDir, { recursive: true, force: true });
		expect(existsSync(join(wt, ".git")), "`.git` 指针文件必须还在（这才是真正的缺陷现场）").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. The dispatch must be refused, naming the invalid metadata.
		const refused = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(refused instanceof Error, `元数据失效时派活必须失败：${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `拒绝理由要点名安全语义：${refused.message}`).toBeTruthy();
		expect(refused.message.includes("git worktree metadata is stale"), `拒绝理由要点到元数据失效：${refused.message}`).toBeTruthy();
		expect(warnings.some((message) => message.includes("git worktree metadata is stale")), `必须显式告警：${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "元数据失效的目录里不能再有成员写入").toBeTruthy();
		// 4. The registration is kept: the same dispatch keeps being refused (not a one-off flake), and recovery comes from re-registering.
		const again = await pool.ensureMember("w1").catch((error) => error);
		expect(again instanceof Error && again.message.includes("git worktree metadata is stale"), `登记未更新前必须持续拒绝：${again}`).toBeTruthy();
		// 5. Rebuilding and re-registering restores it.
		git("worktree", "prune");
		const wt2 = join(dir, "wt-meta-2");
		expect(git("worktree", "add", "-q", "-b", "steward/meta-2", wt2).status, "重建 worktree 要成功").toBe(0);
		const lock2 = join(dir, "wt-meta-2.lock");
		new DatabaseSync(lock2).close();
		await pool.setMemberDir("w1", wt2, lock2);
		const recovered = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof recovered, `重新登记后必须恢复：${recovered instanceof Error ? recovered.message : recovered}`).toBe("string");
		expect(existsSync(join(wt2, "who.txt")), "恢复后写入必须落在新 worktree 里").toBeTruthy();
		// 6. A legitimate symlink: with `.git` symlinked to a gitfile or a repository directory git works as usual (rc=0), so the gate must follow and not falsely refuse.
		const soft = join(dir, "wt-soft");
		expect(git("worktree", "add", "-q", "-b", "steward/soft", soft).status, "软链用例 worktree 要能建出来").toBe(0);
		const softLock = join(dir, "wt-soft.lock");
		new DatabaseSync(softLock).close();
		const softPointer = readFileSync(join(soft, ".git"), "utf8");
		const softLink = join(dir, "wt-soft.gitfile");
		writeFileSync(softLink, softPointer);
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(softLink, join(soft, ".git"));
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: soft, encoding: "utf8" }).status, "软链到 gitfile 时 Git 自己必须认（rc=0）").toBe(0);
		await pool.setMemberDir("w1", soft, softLock);
		const viaLink = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof viaLink, `合法 gitfile 软链必须放行：${viaLink instanceof Error ? viaLink.message : viaLink}`).toBe("string");
		expect(existsSync(join(soft, "who.txt")), "软链 worktree 里必须能写入").toBeTruthy();
		// A broken (dangling) link must be refused, citing git rc=128 as evidence.
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(join(dir, "does-not-exist"), join(soft, ".git"));
		// Git searches upward for a parent repository: the temp repo is itself a repository, so a ceiling is required to see "dangling link = unusable".
		const ceiling = { cwd: soft, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } };
		expect(spawnSync("git", ["status", "--porcelain"], ceiling).status, "悬垂软链时 Git 必须拒绝（实据）").not.toBe(0);
		const dangling = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(dangling instanceof Error && dangling.message.includes("git worktree metadata is stale"), `悬垂软链必须拒绝：${dangling}`).toBeTruthy();
		// 7. An unborn branch (HEAD pointing at a ref that does not exist yet) is a legitimate live repository: it must not be refused just because "the ref is missing".
		const unborn = join(dir, "wt-unborn");
		expect(git("worktree", "add", "-q", "-b", "steward/unborn-base", unborn).status, "未出生分支 worktree 要能建出来").toBe(0);
		expect(spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/brand-new"], { cwd: unborn, encoding: "utf8" }).status, "要把 HEAD 指到未出生分支").toBe(0);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: unborn, encoding: "utf8" }).status, "未出生分支下 Git status 必须 rc=0（实据）").toBe(0);
		const unbornLock = join(dir, "wt-unborn.lock");
		new DatabaseSync(unbornLock).close();
		await pool.setMemberDir("w1", unborn, unbornLock);
		const unbornOk = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof unbornOk, `未出生分支必须放行：${unbornOk instanceof Error ? unbornOk.message : unbornOk}`).toBe("string");
		// 8. A "half gitdir" with HEAD+objects but no refs/: the structural criterion must refuse it consistently with git (evidence rc=128).
		const half = join(dir, "wt-half");
		mkdirSync(half, { recursive: true });
		const halfGitDir = join(dir, "half-gitdir");
		mkdirSync(halfGitDir, { recursive: true });
		writeFileSync(join(halfGitDir, "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(join(halfGitDir, "objects"), { recursive: true });
		writeFileSync(join(half, ".git"), `gitdir: ${halfGitDir}\n`);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: half, encoding: "utf8" }).status, "半截 gitdir 下 Git 必须报 not a git repository（实据）").not.toBe(0);
		const halfLock = join(dir, "wt-half.lock");
		new DatabaseSync(halfLock).close();
		await pool.setMemberDir("w1", half, halfLock);
		const halfRefused = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(halfRefused instanceof Error && halfRefused.message.includes("git worktree metadata is stale"), `半截 gitdir 必须拒绝：${halfRefused}`).toBeTruthy();
		expect(!existsSync(join(half, "who.txt")), "半截 gitdir 里不得写入").toBeTruthy();
		// 9. A file-clean `git init` (the pointer-directory entry): when `.git` is a directory its metadata directory is itself, and it must be allowed as usual.
		const fresh = join(dir, "wt-fresh");
		expect(git("init", "-q", "-b", "main", fresh).status === 0 && !existsSync(join(fresh, ".git", "refs", "heads", "main")), "fresh 仓必须还没出生任何分支").toBeTruthy();
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: fresh, encoding: "utf8" }).status, "空 git init 目录 Git 必须认（实据）").toBe(0);
		const freshLock = join(dir, "wt-fresh.lock");
		new DatabaseSync(freshLock).close();
		await pool.setMemberDir("w1", fresh, freshLock);
		const freshOk = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof freshOk, `空 git init 目录必须放行：${freshOk instanceof Error ? freshOk.message : freshOk}`).toBe("string");
		expect(existsSync(join(fresh, "who.txt")), "写入必须落在该目录").toBeTruthy();
		// 10. `.git` symlinked to another repository's metadata directory: git rc=0, so the gate must follow and allow it.
		const metaRepo = join(dir, "meta-repo");
		expect(git("init", "-q", "-b", "main", metaRepo).status, "目标仓要能初始化").toBe(0);
		const linkDir = join(dir, "wt-linkdir");
		mkdirSync(linkDir, { recursive: true });
		symlinkSync(join(metaRepo, ".git"), join(linkDir, ".git"));
		const ceilingOf = (target: string): SpawnSyncOptionsWithStringEncoding => ({ cwd: target, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } });
		expect(spawnSync("git", ["status", "--porcelain"], ceilingOf(linkDir)).status, "软链到元数据目录时 Git 必须认（实据）").toBe(0);
		const linkLock = join(dir, "wt-linkdir.lock");
		new DatabaseSync(linkLock).close();
		await pool.setMemberDir("w1", linkDir, linkLock);
		const linkOk = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof linkOk, `软链目录必须放行：${linkOk instanceof Error ? linkOk.message : linkOk}`).toBe("string");
		// 11. A symlink cycle (ELOOP): refused without throwing an uncaught exception and without blocking.
		const loopDir = join(dir, "wt-loop");
		mkdirSync(loopDir, { recursive: true });
		symlinkSync(join(loopDir, ".git"), join(loopDir, ".git"));
		const loopLock = join(dir, "wt-loop.lock");
		new DatabaseSync(loopLock).close();
		// Switching directories may itself be blocked first by the rack's fail-closed check (`worktree is gone`), so the error must be visible rather than thrown through the host.
		const loopSet = await pool.setMemberDir("w1", loopDir, loopLock).then(() => undefined, (error) => error);
		const loopRefused = await pool.prompt("w1", "在目录里写").catch((error) => error);
		const loopMessage = `${loopSet instanceof Error ? loopSet.message : ""}${loopRefused instanceof Error ? loopRefused.message : ""}`;
		expect(loopMessage.includes("worktree missing") || loopMessage.includes("git worktree metadata is stale"), `链环必须可见地拒绝：${loopMessage || "没有任何错误"}`).toBeTruthy();
		expect(!existsSync(join(loopDir, "who.txt")), "链环目录里不得写入").toBeTruthy();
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

it("成员模型降级告警按盘上 config 语种回显：zh 团队配置回中文，en 不含 CJK", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-lang-"));
	trackTempDir(dir);
	const stewardRoot = join(dir, ".pi", "steward", "teams", "default");
	mkdirSync(stewardRoot, { recursive: true });
	const cjk = /[\u4e00-\u9fff]/;
	// This hits the very wrapper the real call site in rack.ts uses: the language is read from the member's own steward root, defaulting to en when unreadable.
	const resolve = () =>
		resolveConfiguredModelForMember("nope/missing", undefined, [], () => false, stewardRoot);

	// 1) No config: English by default, and no Chinese may leak.
	expect(memberLanguageOf(stewardRoot), "没有 config 时语种按 en").toBe("en");
	expect(cjk.test(resolve().warning ?? ""), `en 告警不得含中文：${resolve().warning}`).toBe(false);

	// 2) With zh in the team config: both the language and the warnings the real call site gets must be Chinese (the historical Chinese shape kept verbatim).
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "团队 config 的 language 必须先被读到").toBe("zh");
	const zh = resolve().warning ?? "";
	expect(zh.includes("模型配置回退"), `zh 配置下降级告警必须回中文：${zh}`).toBe(true);

	// 3) A project-level config (with no language under the team) works too; an explicit en on the team overrides the project's zh.
	rmSync(join(stewardRoot, "config.json"), { force: true });
	writeFileSync(join(dir, ".pi", "steward", "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "项目级 config 的 language 也要被读到").toBe("zh");
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
	const en = resolve().warning ?? "";
	expect(memberLanguageOf(stewardRoot), "团队 en 应压过项目 zh").toBe("en");
	expect(cjk.test(en), `en 告警不得含中文：${en}`).toBe(false);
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
		expect(memberLanguageOf(stewardRoot), "全局层 config 的 language 也要被读到").toBe("zh");
		expect((resolve().warning ?? "").includes("模型配置回退"), "全局 zh 配置下降级告警应回中文").toBe(true);
		writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
		expect(memberLanguageOf(stewardRoot), "团队 en 应压过全局 zh").toBe("en");
	} finally {
		if (savedGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = savedGlobal;
	}
});

it("tool_update heartbeat: accepted by protocol, refreshes idle watchdog without tripping no-settle, and keeps StatusTracker fresh without bumping revision", async () => {
	// 1) Protocol IPC boundary accepts lightweight `tool_update`
	expect(isRackEvent({ kind: "tool_update", tool: "bash", generation: 1 })).toBe(true);

	// 2) StatusTracker updates lastEventAt without bumping revisionCount (zero prompt-cache churn)
	const dir = trackTempDir("steward-tool-update-");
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

	// 3) RackPool idle watchdog renews on `tool_update`: emit tool_update every 40ms across 240ms
	//    with a 110ms idle timeout — the task must survive and settle cleanly instead of hitting `no settle (idle)`.
	const pool = new hostModule.RackPool({
		rackSize: 2,
		cwd: dir,
		sessionsDir: paths.sessions,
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

	try {
		const runPromise = pool.runTask("w1", "run long check", 110, undefined, 0);
		expect(await until(() => activePromptId.length > 0, 2_000)).toBe(true);
		const pushEvent = (event: Record<string, unknown>) => {
			rackState(allocated).handleLine(JSON.stringify({ type: "event", name: "w1", event }));
		};
		pushEvent({ kind: "tool_start", tool: "bash" });
		for (let i = 0; i < 6; i += 1) {
			await sleep(40);
			pushEvent({ kind: "tool_update", tool: "bash" });
		}
		pushEvent({ kind: "tool_end", tool: "bash", isError: false });
		pushEvent({ kind: "settled", id: activePromptId, text: "heartbeat-ok" });

		const outcome = await runPromise;
		expect(outcome.status, `tool_update heartbeats should prevent idle timeout: ${JSON.stringify(outcome)}`).toBe("done");
		expect(outcome.text).toBe("heartbeat-ok");
	} finally {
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
