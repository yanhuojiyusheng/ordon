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
import { memberLanguageOf, memberRpcTimeoutReply, resolveConfiguredModelForMember } from "../../src/rack/rack-protocol.ts";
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

/** 项目根目录（本文件在 `<root>/test/rack/`），旧域里的 `root` 同名常量。 */
const root = fileURLToPath(new URL("../..", import.meta.url));

// rack 进程的「下线 / 重拉」路由：spawn 失败也必须跟崩溃一样报死并退避重拉。
//
// 老陈实测的缺陷：以不存在的 cwd 调 `RackProcess.send()`，node 只发 error + close
// （exitCode=-2，从不发 exit），上层一次 crash 都收不到、child 还挂在池子里，重拉退避
// 也永远不生效（每次 send 重 spawn 一次）。这里把三种结局都钉住：
// 拉不起来、拉起来后被 SIGKILL、主动 shutdown。
const { RackProcess, rackRuntime, typeScriptEnvironmentHint } = hostModule;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `Array.find` 的结果要能直接深读：缺失说明夹具没走到预期分支，直接炸掉比断言更早暴露。 */
const must = <T>(value: T | undefined, what: string): T => {
	if (!value) throw new Error(`夹具缺少 ${what}`);
	return value;
};

/** 私有 `child` 只在子进程已起来后才存在：崩溃/信号用例先断言它在。 */
const childOf = (rack: InstanceType<typeof hostModule.RackProcess>) => {
	const child = rackState(rack).child;
	if (!child) throw new Error("rack 子进程必须已起来");
	return child;
};

/** 这些用例用虚拟时钟替代真实 `setTimeout`：接管 globalThis 计时器需要绕开 Timeout 重载类型。 */
const timerHost = globalThis as unknown as { setTimeout: unknown; clearTimeout: unknown };
/** 扩展入口用来拦截同进程递归加载的全局标记（不在标准全局类型里）。 */
const flagHost = globalThis as { __piStewardInRack?: boolean };

/** `server.address()` 在 unix socket 下是 string：这里只监听 TCP，断言直接取端口。 */
const portOf = (server: ReturnType<typeof createServer>): number => {
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error(`模型桩必须监听 TCP：${address}`);
	return address.port;
};

/** 等到 `predicate()` 为真，最多等 `timeoutMs`；返回是否等到。 */
async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

/** 每个用例各自一份崩溃日志，顺便隔离宿主机的 ~/.pi/steward。 */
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
			// 宿主可能压根没设过这个变量：用赋值会留下字符串 "undefined"。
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
		// 留够窗口观察后续重拉：一旦退避失效，这里会看到上百次而不是几次。
		await sleep(1400);
		expect(crashes.length, `spawn 失败必须报下线、并且真的重拉过：实际 ${crashes.length} 次`).toBeGreaterThanOrEqual(2);
		expect(crashes.length, `重拉必须按退避走（200ms→5s 封顶、上限 5 次），1.4s 内不该打满：实际 ${crashes.length} 次`).toBeLessThanOrEqual(6);
		expect(crashes.every(
				(item) => item.reason.includes("spawn failed") && item.reason.includes("ENOENT") && item.reason.includes(missing),
			), `下线原因要指到 spawn 失败本身并带上 cwd，而不是「exited (code=-2)」：${crashes[0]?.reason}`).toBeTruthy();
		// 「一次失败只发一次事件」：spawn 失败的崩溃日志由 error 处理器写一份，
		// 结算处理器必须复用它；反过来若两个处理器各报一次，这里会翻倍。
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
		// 第一代失败的 close 往往在「第二次 spawn 已换掉 this.child」之后才送达：
		// 若只在 close 结算，这条下线通知会被引用守卫当成旧进程直接去掉。
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		// 关键：await 到拒绝的那一刻，下线通知就已经发出（结算在 error 里做完），
		// 不等那条可能被新一代抢先的 close。旧实现这里是 0 次。
		const afterFirst = crashes.length;
		expect(afterFirst, `await 到拒绝时下线通知应该已经发出（不等 close）：实际 ${afterFirst} 次`).toBeGreaterThanOrEqual(1);
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		await sleep(200);
		expect(crashes.length, `重试的那一代也要各报一次下线：${afterFirst} → ${crashes.length} 次`).toBeGreaterThan(afterFirst);
		// 后台退避还会再起几代，日志条数必须与通知次数一一对应（一次失败只发一次事件）。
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
		// 修好 cwd：上一代已死，真实派活不该被退避挡住（ensure 只作废旧定时器）。
		mkdirSync(dir, { recursive: true });
		const crashedBefore = crashes.length;
		// 不能只看 isUp：要拿到子进程真实回包才算「真的活了」。
		const hello = await rack.send({ type: "hello" }, 8000);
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
		void rack.send({ type: "hello" }, 8000).catch(() => undefined);
		expect(await until(() => rack.isUp, 8000), "rack 子进程应当能正常拉起").toBeTruthy();
		const pool = rack;
		childOf(pool).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "被杀后要报下线").toBeTruthy();
		await sleep(300);
		expect(crashes.length, `exit 与 close 都会送达，但只该结算一次：实际 ${crashes.length} 次`).toBe(1);
		expect(crashes[0]?.includes("signal=SIGKILL"), `下线原因要带上信号：${crashes[0]}`).toBeTruthy();
		expect(await until(() => rack.isUp, 8000), "第一次崩溃应当立刻重拉，不等退避").toBeTruthy();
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
	// 探针：第一代 leader 拉起孙进程每 100ms 往 heartbeat 追字节（模拟 worktree 内的孤儿 bash）；
	// 重拉后的新 leader 看到 claim 已存在就不再拉孙进程，免得污染心跳计数。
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
		expect(await until(() => rack.isUp, 8000), "探针 rack 应当能拉起").toBeTruthy();
		const pidFile = `${heartbeat}.pid`;
		expect(await until(() => existsSync(pidFile) && existsSync(heartbeat), 8000), "孙进程应当写出 pid 与心跳").toBeTruthy();
		const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
		expect(Number.isInteger(grandchildPid) && grandchildPid > 0, `孙进程 pid 非法：${grandchildPid}`).toBeTruthy();
		await sleep(300);
		// 只杀 leader（不碰进程组）：旧实现 settle 不组杀，孙进程会继续写同一个 worktree。
		childOf(rack).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 8000), "leader 应当先退出并结算一次").toBeTruthy();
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
				// 已被组杀回收。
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
		const hello = await rack.send({ type: "hello" }, 8000);
		expect(typeof hello.pid, "rack 应当先正常起来").toBe("number");
		// 进程有 pid 的 error（例如 kill 失败）不是「没起来」，不能改写结算原因。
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
	// 冒充「这一代里跑过 w1」：exit 结算是按 spawned 记账的。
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
		const hello = await rack.send({ type: "hello" }, 8000);
		expect(typeof hello.pid, `rack 应当先正常起来：${JSON.stringify(hello)}`).toBe("number");
		const pool = rack;
		// 老陈的现场：rack 的 cwd 被重命名 → SIGKILL → 首次重拉 ENOENT → 再把目录改回来。
		renameSync(dir, moved);
		childOf(pool).kill("SIGKILL");
		expect(await until(() => crashes.length > 0, 4000), "被杀后要报下线").toBeTruthy();
		expect(await until(() => crashes.some((reason) => reason.includes("spawn failed")), 4000), "cwd 不可用时重拉本身就该失败并报 spawn failed").toBeTruthy();
		// 关键：spawn 失败的那一代没 spawn 出任何人，不能用空名单覆盖「尚未接回的成员」。
		expect(rackState(pool).pendingRecover.has("w1"), "重拉遇 spawn 失败后，待恢复名单不能被清空").toBeTruthy();
		renameSync(moved, dir);
		const again = await rack.send({ type: "hello" }, 8000);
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
		void rack.send({ type: "hello" }, 8000).catch(() => undefined);
		expect(await until(() => rack.isUp, 8000), "rack 子进程应当能正常拉起").toBeTruthy();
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

// ---- TypeScript 擦除能力：发行版 Node（编译期关掉 Amaro）上的源码启动诊断 ----
//
// 审查部实测 /usr/bin/node v22.22.1 的 `process.config.variables.node_use_amaro === false`，
// 源码 rack 一起来就 `ERR_NO_TYPESCRIPT`。这以前被当成普通崩溃：退避重拉 5 次、刷 5 条崩溃
// 日志，用户只看到 "exited (code=1)"，既不知道是环境不兼容，也不知道该换 Node。这里钉住：
// 1) 环境不兼容时给出可操作提示，不 spawn、不排重拉、不刷崩溃噪声；
// 2) 能力判定只看构建期 node_use_amaro，父进程 `--no-experimental-strip-types` 不算缺能力；
// 3) 编译版 rack.js 在发行版 Node 上照旧能 hello。

const TS_STRIP_FLAG = "--experimental-strip-types";
const DISTRO_NODE = "/usr/bin/node";
/** Node 自己报「本机没编译 TS 擦除」时的完整一行（发行版 v22.22.1 实测原文）。 */
const NO_TYPESCRIPT_LINE = "Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support";
const NO_TYPESCRIPT_STDERR = `${NO_TYPESCRIPT_LINE}\n`;

/** 跑一条最小子进程：只有「非零退出 + Node 完整报错行」才当「本机编译期没开擦除」。 */
function probeTypeScriptStrip(bin = process.execPath, flags = [TS_STRIP_FLAG]) {
	const result = spawnSync(bin, [...flags, "-e", "const answer: number = 1; console.log(answer)"], { encoding: "utf8", timeout: 15_000 });
	const stderr = result.stderr ?? "";
	const unsupported = result.status !== 0 && stderr.split("\n").some((line) => line.trimEnd() === NO_TYPESCRIPT_LINE);
	return { ok: result.status === 0, unsupported, stderr };
}

const localStrip = probeTypeScriptStrip();
if (!localStrip.unsupported && !localStrip.ok) {
	// 既没擦除能力、又不报 ERR_NO_TYPESCRIPT：环境本身有别的问题，别把结论混进这两条用例。
	process.stderr.write(`rack-routing: 本机 Node 跑不了 TS 探针（${localStrip.stderr.split("\n")[0]}）\n`);
}

it("rack-routing：能力判定只看构建期 node_use_amaro，父进程禁用 strip-types 不算缺能力", () => {
	// 官方 Node 父进程带 --no-experimental-strip-types 时 process.features.typescript 会变 false，
	// 但子进程显式加 --experimental-strip-types 照样能跑；按 features 判会把正常环境误判成不兼容。
	expect(rackRuntime.typescriptSupported({ variables: { node_use_amaro: true } }), "构建期启用 Amaro 时必须判定为支持（与父进程的 --no-experimental-strip-types 无关）").toBeTruthy();
	expect(!rackRuntime.typescriptSupported({ variables: { node_use_amaro: false } }), "构建期关闭 Amaro 时必须判定为不支持").toBeTruthy();
	expect(rackRuntime.typescriptSupported({ variables: {} }) && rackRuntime.typescriptSupported({}), "拿不到构建字段时不能预先拒绝（交给子进程自己报错，别误伤新版本 Node）").toBeTruthy();
	const hint = typeScriptEnvironmentHint();
	for (const word of ["22.19.0", "rack.js"]) {
		expect(hint.includes(word), `修复提示必须能照做（缺「${word}」）：${hint}`).toBeTruthy();
	}
	// 子进程报错行只能证明「这个 Node 直跑不了」，字段可能压根没读到：提示里不得编造它的值。
	expect(!hint.includes("node_use_amaro"), `子进程判据的提示不得宣称 node_use_amaro 的取值：${hint}`).toBeTruthy();
	// 只有构建期字段真读到 false 时才能指名道姓说出字段值。
	const buildHint = typeScriptEnvironmentHint(ENV_HINT_BUILD);
	expect(buildHint.includes("node_use_amaro=false"), `构建期字段为 false 时提示应说清原因：${buildHint}`).toBeTruthy();
});

it("rack-routing：源码入口判定看同目录有没有 rack.ts", () => {
	// Vitest 直接加载 `src/rack/host.ts`：无参判定看模块自身所在目录，源码旁就有 rack.ts。
	// （旧 runner 跑的是 tsc 产物目录，那里没有 rack.ts，所以旧断言是 false。）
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
	// 能力判定已被下面的替身接管，本机支不支持都能造出「缺能力」分支，不必再按本机能力 skip。
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-nots-"));
	trackTempDir(dir);
	// 只换能力判定：`node_use_amaro` 是编译期常量，本机改不了；其余流程走真实的 ensure/settle。
	const original = { isSourceEntry: rackRuntime.isSourceEntry, typescriptSupported: rackRuntime.typescriptSupported };
	rackRuntime.isSourceEntry = () => true;
	rackRuntime.typescriptSupported = () => false;
	const rack = new RackProcess("rack-no-ts", dir);
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const error = await rack.send({ type: "hello" }, 3000).catch((err) => err);
		// 预检分支是真读到了 `node_use_amaro === false`，这里可以说出字段值。
		const hint = typeScriptEnvironmentHint(ENV_HINT_BUILD);
		expect(error instanceof Error && error.message.includes(hint), `源码起不来时必须同步给出可操作提示：${error?.message ?? error}`).toBeTruthy();
		expect((error as Error).message.includes("node_use_amaro=false"), `预检分支可说明是因为构建期字段为 false：${(error as Error).message}`).toBeTruthy();
		expect(rackState(rack).child, "环境不兼容时不该 spawn（否则只会多刷一条 ERR_NO_TYPESCRIPT 崩溃）").toBe(undefined);
		expect(rackState(rack).respawnTimer, "环境不兼容时不得排退避重拉").toBe(undefined);
		// 再派一次活：同一条提示，不重新 spawn、不重复刷崩溃。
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
	// 前提核对：这个 flag 只关掉本次进程自身的擦除（features 变 false），构建期能力仍是支持的。
	expect(off.status === 0 && off.stdout.trim() === "false", `--no-experimental-strip-types 应只影响本进程自身（features.typescript=false）：${off.stdout}${off.stderr}`).toBeTruthy();
	expect(rackRuntime.typescriptSupported(), "父进程禁用 strip-types 不得影响构建期能力判定，否则会误伤正常环境").toBeTruthy();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-parent-flag-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-parent-flag", dir);
	try {
		const hello = await rack.send({ type: "hello" }, 8000);
		expect(typeof hello.pid, `子进程显式启用擦除后必须能起来：${JSON.stringify(hello)}`).toBe("number");
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 跨平台假 node：`spawn(process.execPath, [driver])`，吃掉第一帧后往 stderr 写指定文本再 exit 1。
 *
 * 不用 `#!/bin/sh` shebang 夹具：Windows 跑不了 shebang，整个域会变成平台相关的红。
 */
function writeFakeNode(dir: string, stderrText: string, exitAfterMs = 0, exitCode = 1): string {
	const file = join(dir, "fake-node.mjs");
	writeFileSync(
		file,
		// 先 read 掉一帧再退出：否则 stdin 侧 EPIPE 会抢在 exit 前把等待打成 stdin error，测不到 settle。
		// stderr 的写入走回调再退出：`process.exit()` 会截断管道上还没 flush 的写入，
		// 那样 host 侧在 exit 时可能看到空 stderr，判据就变成了抽奖（实测偶发）。
		// exitAfterMs 是给「重拉后没人派活的那一代」的退出兜底：没这行它会挂在 stdin 上不出错，
		// 只能看到第一次崩溃，测不出「照常重拉」。
		`const die = () => process.stderr.write(${JSON.stringify(stderrText)}, () => process.exit(${exitCode}));\nif (${exitAfterMs} > 0) setTimeout(die, ${exitAfterMs});\nlet line = "";\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (chunk) => {\n  line += chunk;\n  if (line.includes("\\n")) die();\n});\n`,
	);
	return file;
}

it("rack-routing：预检放行后子进程报 ERR_NO_TYPESCRIPT，只结算一次且不再重拉", async () => {
	// 确定性夹具：把预检改成「放行」，再让子进程自己报 ERR_NO_TYPESCRIPT（发行版 Node 上源码 rack
	// 的原样输出），专门盯 settle / respawn 里两道 `environmentFailure` 停止重拉守卫。
	// 负控实测：两道守卫是冗余的双保险（各自单独保留时都不会重拉），**同时**删掉才会让本用例变红
	// （实测 crashes=2）；否则「预检分支有覆盖、停止重拉根本没有」的洞会一直存在。
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-errnots-"));
	trackTempDir(dir);
	// 假 node 就是官方 Node 跑一个脚本：跨平台，且不依赖发行版 Node 是否存在。
	const driver = writeFakeNode(dir, NO_TYPESCRIPT_STDERR);
	const rack = new RackProcess("rack-err-nots", dir, true, undefined, true, { execPath: process.execPath, entry: driver });
	const original = { isSourceEntry: rackRuntime.isSourceEntry, typescriptSupported: rackRuntime.typescriptSupported };
	rackRuntime.isSourceEntry = () => true;
	rackRuntime.typescriptSupported = () => true;
	const crashes: string[] = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const error = await rack.send({ type: "hello" }, 8000).catch((err) => err as Error);
		const hint = typeScriptEnvironmentHint();
		expect(error instanceof Error, `子进程报错后 send 必须 reject：${error}`).toBeTruthy();
		expect((error as Error).message.includes(hint), `首次失败就要带可操作修法：${(error as Error).message}`).toBeTruthy();
		expect(rackState(rack).child, "退出后不该留着 child").toBe(undefined);
		expect(rackState(rack).respawnTimer, "ERR_NO_TYPESCRIPT 不是偶发崩溃，不得排退避重拉").toBe(undefined);
		await sleep(600);
		expect(crashes.length, `这一代只结算一次崩溃（没重拉就不会有第二次）：${crashes.length} 次`).toBe(1);
		expect(crashes[0]?.includes(hint), `崩溃原因要带可操作修法：${crashes[0]}`).toBeTruthy();
		expect(scope.entries("rack-exit").length, `只该写一条 rack-exit 崩溃日志：${scope.entries("rack-exit").length} 条`).toBe(1);
		// 下一次派活：同一条修法，且不会因为「上次崩过」而无谓再起一代。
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
	// 回复边界（实测 /tmp/steward-rack-marker.*、/tmp/steward-rack-exit0.*）：误把**普通运行错误**
	// 当成「本机缺擦除能力」，就会永久停掉重拉 —— 那会把「重启一次就好」的偶发失败变成再也起不来。
	// 三半各盯一个写错的方向，都能单独被负控打红：
	//   编译版：子进程真打出 Node 的完整报错行，但编译产物不该因环境能力停手 → 删 `this.sourceEntry &&` 变红；
	//   源码＋普通方括号日志：只看片段（`[ERR_NO_TYPESCRIPT]`）不看整行 → 把判据放宽成 `includes` 变红；
	//   源码＋原生形态但 exit=0：只看 stderr 不核退出码 → 去掉非零退出前置变红。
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
		// exitAfterMs：重拉起来的那一代没人派活，靠定时自己退，才能观察到第二次崩溃。
		const driver = writeFakeNode(dir, stderr, 400, exitCode);
		const rack = new RackProcess(`rack-marker-${sourceEntry ? "src" : "bin"}`, dir, true, undefined, true, {
			execPath: process.execPath,
			entry: driver,
		});
		const original = { isSourceEntry: rackRuntime.isSourceEntry, typescriptSupported: rackRuntime.typescriptSupported };
		// 源码版必须让预检放行，否则测的又是预检分支、走不到 settle 的判据。
		rackRuntime.isSourceEntry = () => sourceEntry;
		rackRuntime.typescriptSupported = () => true;
		const crashes: string[] = [];
		rack.onCrash((reason) => {
			crashes.push(reason);
			// 必须靠重拉恢复：撞够几次就收手，别让退避循环把用例拖长。
			if (crashes.length >= 3) void rack.shutdown().catch(() => undefined);
		});
		try {
			const error = await rack.send({ type: "hello" }, 8000).catch((err) => err as Error);
			expect(error instanceof Error, `${label}：子进程报普通错误后 send 必须 reject：${error}`).toBeTruthy();
			expect(!(error as Error).message.includes(hint), `${label}：普通错误不得带环境不兼容修法：${(error as Error).message}`).toBeTruthy();
			expect(await until(() => crashes.length >= 2, 8000), `${label}：必须照常重拉（实测 ${crashes.length} 次崩溃）`).toBeTruthy();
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
	// 发行版 Node 缺擦除能力，但编译产物 rack.js 不需要它：环境不兼容只能拦住源码直跑，不能连累编译版。
	const probe = existsSync(DISTRO_NODE) ? probeTypeScriptStrip(DISTRO_NODE) : undefined;
	if (!probe?.unsupported) {
		ctx.skip(`本机没有缺擦除能力的发行版 Node（${DISTRO_NODE}）`);
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-distro-"));
	trackTempDir(dir);
	// 真用那个二进制跑子进程，而不是 trust 能力判定；构建缓存里的 rack.js 就是 tsc 产物。
	const compiled = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-distro-build-")));
	compileRackInto(compiled, root);
	const rack = new RackProcess("rack-distro", dir, true, undefined, true, {
		execPath: DISTRO_NODE,
		entry: join(compiled, "rack", "rack.js"),
	});
	try {
		// 全量并行跑时机器很忙，发行版 Node 起进程（含 SQLite 警告）比官方 Node 慢，给足余量。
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
			// 1) 首轮返回 crash: true（模拟 rack 盘中崩溃）→ 必须自动重跑 1 次并成功（metrics 记录 retries=1）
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

			// 2) 非崩溃失败（普通超时/模型错误，无 crash:true）不误触发重跑（retries=0）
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

			// 3) RackPool.releaseMemberDir 遇 `timeout on release-dir` 时强杀僵死 rack 并返回 confirmed: true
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

	// 1) rackSpawnEnv 自动注入 PI_STEWARD_IN_RACK=1，扩展入口据此早退不递归注册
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

	// 1a) rack 启动把 PI_STEWARD_IN_RACK 转为 flagHost.__piStewardInRack 后立即清掉 process.env，
	//     既继续拦截同进程递归加载，又避免员工 bash 子进程继承污染变量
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

	// 1b) 外层进程携带 PI_STEWARD_IN_RACK=1（成员在 Rack 内跑 pnpm test）时，
	//     Vitest 全局 setup 会在任何用例执行前清掉它，扩展入口不会静默早退造成假红。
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

	// 2) RackProcess 收到破损协议帧时必须写入 rack-protocol-corrupt 崩溃日志，不再静默吞掉
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-corrupt-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-corrupt", dir);
	try {
		const hello = await rack.send({ type: "hello" }, 8000);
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
		await rack.send({ type: "hello" }, 8000);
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
	// 缺陷现场：rack 以前把拒绝原因塞进 `data.error`，宿主只读 `frame.error`，
	// 于是「成员仍有在途任务」被折叠成 `rack error`，上层复位提示与报告全丢了原因。
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-release-busy-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	// 模型请求故意不回包：成员会一直 busy，release-dir 必须拒绝且不能碰会话与目录。
	const server = createServer(async (request, response) => {
		for await (const _chunk of request) {
			// 读完请求后保持连接不回响应。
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
		// 直接看 rack 回的失败帧：原因必须在协议 `error` 字段，而不是 `data.error`。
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
	// dispatch 只认 child.stdin，isUp 只读 exitCode/signalCode：用假 child 精确控制写入结局，
	// 不必拉真进程去赌管道时序。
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
		// 1) 同步抛错（流已销毁）：write 直接 throw，必须当场以原错误拒绝并撤销登记、清计时器。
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

		// 2) 异步写入错误：从 write 回调送达的错误也必须立刻拒绝，不能白等到超时。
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

		// 3) 正常答复先到：迟到/重复的写失败回调不得把已成功请求再拒一次。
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

		// 4) 并发请求：只清失败的那一项，另一项照常收答复。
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
	// 超时回执的形状由协议侧统一生产：宿主 30 秒后仍可能继续执行或已落盘，绝不能塌成普通 error。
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

	// 明确拒绝与发送前失败保持普通 error 回执，避免与超时引起的结果未知混淆。
	const refusedReply = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "无权限执行该操作" }), fallback);
	expect(refusedReply.details?.status === "error" && refusedReply.isError === true, "明确拒绝保持 status:error").toBeTruthy();
	expect(refusedReply.details?.requestId, "明确拒绝保留请求编号").toBe("board-timeout-1");
	const unsent = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "前台连接已断开，请求未执行。" }), fallback);
	expect(unsent.details?.status === "error" && unsent.isError === true, "发送前失败保持 status:error").toBeTruthy();

	// 审批中仍是 pending 成功态（不改后续审批回执语义）。
	const pendingReply = await dispatchMemberRequest(
		request,
		emit,
		async () => ({ ok: false, text: "已提交审批", details: { status: "pending", requestId: "appr-1" } }),
		fallback,
	);
	expect(pendingReply.details?.status === "pending" && pendingReply.details?.ok === true, "审批中保持 pending 成功态").toBeTruthy();
	// 审批中沿用既有回执语义：details.requestId 是审批编号（reply.details 覆盖 fallback），不改它。
	expect(pendingReply.details?.requestId, "审批中保持既有审批编号语义").toBe("appr-1");
});

it("rack-routing：abort 抛错必须先复位 busy，失败后重连不被误判在途（release-dir 可放行）", async () => {
	// 缺陷现场：`abortMember` 只在 await 之后才 `entry.busy = false`，abort 自身抛错（管道断、
	// 会话已释放）就跳过复位，重连后向该成员投递会被当成「仍有在途任务」永远排队。
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-abort-broken-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	// 模型请求故意不回包：成员在派活后处于 busy，只有 abort 才能把它摘下来。
	const server = createServer(async (request, response) => {
		for await (const _chunk of request) {
			// 读完请求后保持连接不回响应。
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
		// 注入 abort 失败：必须早于 ensureMember（子进程继承 spawn 时的环境）。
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

		// busy 必须已复位：否则 release-dir 会以「成员 w1 仍有在途任务或等待态」拒绝。
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel?.confirmed, `abort 失败后 busy 必须已复位、release-dir 应放行：${JSON.stringify(rel)}`).toBe(true);
	} finally {
		// 先撤掉 abort 故障钩子再收尾：否则 finally 里这次 abort 也会抛错，子进程来不及退出。
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedAbortHook === undefined) delete process.env.PI_STEWARD_DEBUG_ABORT_BROKEN;
		else process.env.PI_STEWARD_DEBUG_ABORT_BROKEN = savedAbortHook;
		await pool.abort("w1").catch(() => undefined);
		// 必须等子进程真的退出再删临时目录：`shutdown()` 只是发起关闭，子进程还在写文件时
		// `rmSync` 会偶发 ENOTEMPTY（本用例曾因此间歇性红）。
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("rack-routing：忙成员剩的回合 >60s 时交接不报假失败、落盘恰一次；真卡死仍按 900s 报错", async () => {
	// 缺陷现场：`receiveHandover` 先 `waitForIdle()` 再写盘才回 ack，宿主却只给 60s；成员忙且剩 >60s
	// 时交接被误判超时，随后消息照常落盘，交接簿以为没送到而重复投递。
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
	// 模型桩：默认闸住不回，`release()` 后才结束回合，用虚拟时钟把它当作「剩 >60s 的慢回合」。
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
		// 可控时钟：只记录 RPC 计时器；虚拟推进 61 秒即等价于「剩的回合 >60s 还没结束」。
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

		// <60s 空闲路径照常：成员已空闲，交接应很快落盘且仍恰一次。
		expect((await pool.insert("w1", "交接正文二", "slow-d2")), "空闲交接应正常回执").toBe("");
		expect(markerCount("slow-d2"), `空闲交接必须恰好落盘一次，实际 ${markerCount("slow-d2")} 条`).toBe(1);

		// 真卡死：再闸住一个回合，虚拟跑满 900s 后交接必须按时报错且回执点名入口与上限。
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
		// 必须等子进程真的退出再删临时目录（`shutdown()` 只是发起关闭）。
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

// P3：会话入口 RPC 不再共用 900s 默认时限，超时回执要说清入口与当前上限；RPC 超时计时器不得挂住进程退出。
/** 假子进程：只读 stdin、永不回帧，收到 `shutdown` 字样才退。 */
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
	// 只劫持投递参数，不真发帧：三个入口的时限与 label 都定死在 `send` 的入参上。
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
	// 只截投递参数，不真发帧：三条入口的时限与 label 都定死在 send 入参上。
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
		// 交接 ack 要等成员空闲后真正落盘，忙成员剩的回合可能 >60s：60s 会把合法交接误判成假失败。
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
		// 可控时钟：只记录 RPC 计时器，不随真实时间推进；用“距上次调用过了 90s”的虚拟额度验预算。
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
		// 红证（旧码 60s 预算）时这条会拒；先接住，免得 shutdown 时冒成 unhandled rejection 掩盖断言。
		promise.catch(() => undefined);
		// ensure() 在 send 的微任务里才拉起子进程：先让投递真正挂上 RPC，再查计时器。
		for (let tick = 0; tick < 20 && rackState(rack).pending.size === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
		const promptEntry = [...rackState(rack).pending.entries()].find(([, pending]) => pending.timer?.ms === 900_000 || pending.timer?._idleTimeout === 900_000);
		if (!promptEntry) throw new Error("普通 prompt 必须挂起 900s 结果计时器");
		const [promptId, promptPending] = promptEntry;
		const promptBudget = promptPending.timer?.ms ?? promptPending.timer?._idleTimeout ?? 0;
		expect(promptEntry, `普通 prompt 必须挂起 900s 结果计时器：${JSON.stringify([...rackState(rack).pending.values()].map((p) => p.timer?.ms ?? p.timer?._idleTimeout))}`).toBeTruthy();
		expect(promptBudget, "普通 prompt 不能被 60s 投递预算盯上：虚拟 90 秒内不得到期").toBeGreaterThan(90_000);
		// 虚拟时钟不随真实时间走：让计时器记录的时间额度跑过 90 秒再补一帧答复。
		const elapsedVirtual = 90_000;
		for (const timer of timers) {
			if (timer.cleared || (timer.ms ?? 0) > elapsedVirtual) continue;
			// 只结算本轮 prompt 的计时器；同一次 send 里的 spawn RPC 计时器不动，避免把 spawn 提前判超时。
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
		// 900s 派活：旧码这个计时器是 ref 的，进程要退也得被它拖住。
		const send = rack.send({ type: "hello" }, 900_000, "sendPrompt(prompt)");
		// 先把可能的拒绝挂上处理器：shutdown → failAll 会同步拒掉它，不接会变成 unhandled rejection。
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
	// 缺陷现场：`ensureBoundMember` 见登记目录不存在就把它从 Map 删掉，`memberDirOf` 回落 `options.cwd`，
	// 成员于是悄悄在**根主目录**起会话——下一次 write/bash 直接改到根主分支，前台只看到一句「已回落」。
	// 修复后：保留登记、告警点名失联目录与根主目录、抛出拒绝；重新 `setMemberDir` 到新 worktree 即恢复。
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-stale-dir-"));
	trackTempDir(dir);
	// 真 git 仓：成员在根主目录写入会留下可检测的脏文件，并且「非 git 目录」分支也要能用真实仓库对照。
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "临时仓要能初始化").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "临时仓要有一个提交").toBe(0);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const stale = join(dir, "wt-stale");
	mkdirSync(stale, { recursive: true });
	// 模型只回一个 bash 写文件调用：真的落到哪儿一眼能看出来。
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
		// rack 把 worktreeLock 当 SQLite 打开（共享 checkout 释放探针），这里必须是真库文件。
		const makeLock = (name: string): string => {
			const file = join(dir, name);
			new DatabaseSync(file).close();
			return file;
		};
		const lockFile = makeLock("wt-stale.lock");
		await pool.setMemberDir("w1", stale, lockFile);
		rmSync(stale, { recursive: true, force: true });
		// 1. 派活必须失败并点名：不能悄悄落到根主目录。
		const refused = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(refused instanceof Error, `目录失联时派活必须失败：${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `拒绝理由要点名安全语义：${refused.message}`).toBeTruthy();
		expect(refused.message.includes(stale), `拒绝理由要点到失联目录：${refused.message}`).toBeTruthy();
		expect(refused.message.includes(dir), `拒绝理由要点到项目主目录：${refused.message}`).toBeTruthy();
		// 告警必须真的走到宿主（RackPool 不注入 onWarning 时才是静默的）。
		expect(warnings.some((message) => message.includes(stale) && message.includes("refusing")), `必须显式告警：${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "根主目录里不能出现成员写的文件").toBeTruthy();
		expect(git("status", "--porcelain", "--untracked-files=no").stdout.trim(), "根主目录必须保持干净（已跟踪文件没有被误写）").toBe("");
		// 2. 同一条派活在登记未更新前仍拒绝（不是一次性偶发）。
		const stillRefused = await pool.ensureMember("w1").catch((error) => error);
		expect(stillRefused instanceof Error && stillRefused.message.includes("refusing to fall back to the project root"), `登记未更新前必须持续拒绝：${stillRefused}`).toBeTruthy();
		// 3. 存在但不是 git worktree 的登记目录同样拒绝（否则写进一个游离目录，同样丢改动）。
		const fakeWt = join(dir, "wt-not-git");
		mkdirSync(fakeWt, { recursive: true });
		const fakeLock = makeLock("wt-not-git.lock");
		await pool.setMemberDir("w1", fakeWt, fakeLock);
		const notGit = await pool.ensureMember("w1").catch((error) => error);
		expect(notGit instanceof Error && notGit.message.includes("git worktree metadata is stale"), `非 git 目录必须拒绝：${notGit}`).toBeTruthy();
		// 4. 重建 worktree 后重新登记即恢复，痕迹只在隔离目录里。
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
	// 缺陷现场：`git worktree prune` / 父仓 `.git/worktrees/<name>` 被删后，worktree 目录与它的 `.git`
	// 指针文件都还在，`existsSync(.git)` 为真 → 池照旧放行，成员把改动写进一个 git 已完全不认的目录，
	// 直到 merge 才报「不是 git 仓库」。修复后按指针 → gitdir → commondir 三段判活，失效即 fail-closed。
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
		// 1. 良好 worktree 必须照常放行（不误拒）。
		await pool.setMemberDir("w1", wt, lockFile);
		const ok = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof ok, `良好 worktree 必须照常派活：${ok instanceof Error ? ok.message : ok}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "写入必须落在 worktree 里").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 2. 先只删 `commondir`：linked worktree 的 gitdir 建模上依赖它，删后 git 自己也不认这个目录。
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
		// 恢复 commondir 后无需重新登记即可放行（每次派活都重新校验）。
		writeFileSync(commonFile, commonText);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "写回 commondir 后 git 必须重新认识该 worktree").toBe(0);
		const healed = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof healed, `写回 commondir 后必须放行：${healed instanceof Error ? healed.message : healed}`).toBe("string");
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. `.git` 指针被 FIFO 占位：必须立即判失效，不能把前台阻塞在读上（原 existsSync 不阻塞，这是回归防线）。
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
		// 4. 整份 gitdir 被删（目录与 `.git` 指针文件都留着）——上一轮回归的原现场。
		rmSync(gitDir, { recursive: true, force: true });
		expect(existsSync(join(wt, ".git")), "`.git` 指针文件必须还在（这才是真正的缺陷现场）").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. 派活必须被拒绝，并点名元数据失效。
		const refused = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(refused instanceof Error, `元数据失效时派活必须失败：${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `拒绝理由要点名安全语义：${refused.message}`).toBeTruthy();
		expect(refused.message.includes("git worktree metadata is stale"), `拒绝理由要点到元数据失效：${refused.message}`).toBeTruthy();
		expect(warnings.some((message) => message.includes("git worktree metadata is stale")), `必须显式告警：${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "元数据失效的目录里不能再有成员写入").toBeTruthy();
		// 4. 登记保留：同一条派活继续拒绝（不是一次性偶发），恢复靠重新登记。
		const again = await pool.ensureMember("w1").catch((error) => error);
		expect(again instanceof Error && again.message.includes("git worktree metadata is stale"), `登记未更新前必须持续拒绝：${again}`).toBeTruthy();
		// 5. 重建并重新登记后恢复。
		git("worktree", "prune");
		const wt2 = join(dir, "wt-meta-2");
		expect(git("worktree", "add", "-q", "-b", "steward/meta-2", wt2).status, "重建 worktree 要成功").toBe(0);
		const lock2 = join(dir, "wt-meta-2.lock");
		new DatabaseSync(lock2).close();
		await pool.setMemberDir("w1", wt2, lock2);
		const recovered = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof recovered, `重新登记后必须恢复：${recovered instanceof Error ? recovered.message : recovered}`).toBe("string");
		expect(existsSync(join(wt2, "who.txt")), "恢复后写入必须落在新 worktree 里").toBeTruthy();
		// 6. 合法软链：`.git` 软链到 gitfile / 仓库目录时 Git 照常工作（rc=0），门禁必须跟随，不能误拒。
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
		// 坏链（悬垂）必须拒绝，并以 Git rc=128 为实据。
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(join(dir, "does-not-exist"), join(soft, ".git"));
		// Git 会向上找父仓：临时仓本身是仓库，必须用 ceiling 拦住向上回退才看得到「悬垂链=不可用」。
		const ceiling = { cwd: soft, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } };
		expect(spawnSync("git", ["status", "--porcelain"], ceiling).status, "悬垂软链时 Git 必须拒绝（实据）").not.toBe(0);
		const dangling = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(dangling instanceof Error && dangling.message.includes("git worktree metadata is stale"), `悬垂软链必须拒绝：${dangling}`).toBeTruthy();
		// 7. 未出生分支（HEAD 指向尚不存在的引用）是合法 live 仓库：不能因为「引用不存在」被误拒。
		const unborn = join(dir, "wt-unborn");
		expect(git("worktree", "add", "-q", "-b", "steward/unborn-base", unborn).status, "未出生分支 worktree 要能建出来").toBe(0);
		expect(spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/brand-new"], { cwd: unborn, encoding: "utf8" }).status, "要把 HEAD 指到未出生分支").toBe(0);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: unborn, encoding: "utf8" }).status, "未出生分支下 Git status 必须 rc=0（实据）").toBe(0);
		const unbornLock = join(dir, "wt-unborn.lock");
		new DatabaseSync(unbornLock).close();
		await pool.setMemberDir("w1", unborn, unbornLock);
		const unbornOk = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof unbornOk, `未出生分支必须放行：${unbornOk instanceof Error ? unbornOk.message : unbornOk}`).toBe("string");
		// 8. HEAD+objects 但缺 refs/ 的「半截 gitdir」：结构判据必须与 Git 一致地拒绝（实据 rc=128）。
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
		// 9. 无文件污染的 `git init`（指针目录入口）：`.git` 是目录时元数据目录就是它本身，必须照常放行。
		const fresh = join(dir, "wt-fresh");
		expect(git("init", "-q", "-b", "main", fresh).status === 0 && !existsSync(join(fresh, ".git", "refs", "heads", "main")), "fresh 仓必须还没出生任何分支").toBeTruthy();
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: fresh, encoding: "utf8" }).status, "空 git init 目录 Git 必须认（实据）").toBe(0);
		const freshLock = join(dir, "wt-fresh.lock");
		new DatabaseSync(freshLock).close();
		await pool.setMemberDir("w1", fresh, freshLock);
		const freshOk = await pool.prompt("w1", "在目录里写").catch((error) => error);
		expect(typeof freshOk, `空 git init 目录必须放行：${freshOk instanceof Error ? freshOk.message : freshOk}`).toBe("string");
		expect(existsSync(join(fresh, "who.txt")), "写入必须落在该目录").toBeTruthy();
		// 10. `.git` 软链到另一个仓库的元数据目录：Git rc=0，门禁必须跟随放行。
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
		// 11. 软链成环（ELOOP）：拒绝且不抛未捕获异常、不阻塞。
		const loopDir = join(dir, "wt-loop");
		mkdirSync(loopDir, { recursive: true });
		symlinkSync(join(loopDir, ".git"), join(loopDir, ".git"));
		const loopLock = join(dir, "wt-loop.lock");
		new DatabaseSync(loopLock).close();
		// 换目录本身就可能先被 rack 侧 fail-closed 拦下（`worktree 不见了`），错误必须可见而不是抛穿宿主。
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
	// 打的正是 rack.ts 真实调用点用的那个包装：语种从成员自己的 steward 根读，读不到按 en。
	const resolve = () =>
		resolveConfiguredModelForMember("nope/missing", undefined, [], () => false, stewardRoot);

	// 1) 无配置：默认英文，且不得漏中文。
	expect(memberLanguageOf(stewardRoot), "没有 config 时语种按 en").toBe("en");
	expect(cjk.test(resolve().warning ?? ""), `en 告警不得含中文：${resolve().warning}`).toBe(false);

	// 2) 团队 config 写 zh：真实调用点拿到的语种与告警都必须是中文（历史中文形态逐字保留）。
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "团队 config 的 language 必须先被读到").toBe("zh");
	const zh = resolve().warning ?? "";
	expect(zh.includes("模型配置回退"), `zh 配置下降级告警必须回中文：${zh}`).toBe(true);

	// 3) 项目级 config（团队下没有 language）同样生效；团队显式 en 则压过项目 zh。
	rmSync(join(stewardRoot, "config.json"), { force: true });
	writeFileSync(join(dir, ".pi", "steward", "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "项目级 config 的 language 也要被读到").toBe("zh");
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
	const en = resolve().warning ?? "";
	expect(memberLanguageOf(stewardRoot), "团队 en 应压过项目 zh").toBe("en");
	expect(cjk.test(en), `en 告警不得含中文：${en}`).toBe(false);
	expect(en).not.toBe(zh);

	// 4) 全局层兜底：团队/项目都没 language 时读 PI_STEWARD_GLOBAL_CONFIG 指向的全局配置；团队仍最优先。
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
