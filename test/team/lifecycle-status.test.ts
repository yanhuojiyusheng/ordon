import type { MemberStatus } from "../../src/team/types.js";
import type { StewardCommandDeps } from "../../src/extension/steward.js";
import { expect, it, vi } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import * as __load0 from "../../src/project/config.js";
import * as __load1 from "../../src/project/paths.js";
import * as hostModule from "../../src/rack/host.js";
import { getStatus, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as uiModule from "../../src/tui/ui.js";
import { buildStewardState } from "../../src/workflow/inject.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import * as statusModule from "../../src/workflow/status.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	join,
} from "node:path";

/**
 * The old `lifecycle-status.mjs` patched in place via `(await import("node:fs")).default` + `syncBuiltinESMExports()`
 * to inject read/stat failures. After the migration this is uniformly a file-local `vi.mock("node:fs")`:
 * only these few cases need failure injection, and the boundaries forbid touching shared helpers / vitest.config.ts, so it stays self-contained here.
 */
const fsFaults = vi.hoisted(() => ({
	reads: [] as string[],
	beforeRead: null as ((path: string) => void) | null,
	afterRead: null as ((path: string) => void) | null,
	statFault: null as ((path: string) => "ENOENT" | "EACCES" | undefined) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const fsError = (code: string) => Object.assign(new Error(code), { code });
	return {
		...real,
		readFileSync: ((target: string, ...rest: unknown[]) => {
			const path = String(target);
			fsFaults.reads.push(path);
			fsFaults.beforeRead?.(path);
			const result = (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
			fsFaults.afterRead?.(path);
			return result;
		}) as unknown as typeof real.readFileSync,
		statSync: ((target: string, ...rest: unknown[]) => {
			const fault = fsFaults.statFault?.(String(target));
			if (fault !== undefined) throw fsError(fault);
			return (real.statSync as (...args: unknown[]) => unknown)(target, ...rest);
		}) as unknown as typeof real.statSync,
	};
});

const requireOne = <T>(value: T | undefined, what: string): T => {
	if (value === undefined) throw new Error(`期望存在：${what}`);
	return value;
};
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

/** `rackFor()` is async in the real implementation and `send()` is an instance method; this only pins the structure the case actually uses. */
type LooseRack = {
	listeners: Array<(name: string, event: unknown) => void>;
	send: (cmd: { type?: string; promptId?: string }) => Promise<{ queued?: boolean; pid?: number }>;
};
const rackFor = (pool: unknown, name: string): Promise<LooseRack> => (pool as { rackFor(n: string): Promise<LooseRack> }).rackFor(name);

/** Count `readFileSync` calls on one specific file during `body` (replacing the old global `countReads` patch). */
const countReads = async (target: string, body: () => void | Promise<void>): Promise<number> => {
	const count = () => fsFaults.reads.filter((one) => one === target).length;
	const before = count();
	await body();
	return count() - before;
};


// ---- H4 / M2 / M3: terminal states and the lifecycle ----
it("H4：报告三态 —— failed 有 error、unknown 不写 done、done 才算完成", async () => {
	const { renderReport } = runtimeModule;
	expect(typeof renderReport, "runtime 应导出 renderReport").toBe("function");
	const base = {
		taskId: "t1",
		member: "w1",
		task: "做点事",
		startedAt: 1_000,
		finishedAt: 2_000,
		sessionFile: "/tmp/x.jsonl",
		selfEdits: 0,
	};
	const failed = renderReport({ ...base, reply: "", error: "boom", outcome: { status: "failed", text: "", error: "boom" } });
	expect(/- status: failed/.test(failed), "失败必须写 status: failed").toBeTruthy();
	expect(/error: boom/.test(failed), "失败要带 error 文本").toBeTruthy();
	expect(!/- status: done/.test(failed), "失败不能写成 done").toBeTruthy();
	expect(!/\(no text returned\)/.test(failed), "失败不能落成「没返回文本=成功」的旧兜底").toBeTruthy();

	const unknown = renderReport({ ...base, reply: "", outcome: { status: "unknown", text: "" } });
	expect(/- status: unknown/.test(unknown), "跑完但没正文应记 unknown").toBeTruthy();
	expect(!/- status: done/.test(unknown), "unknown 不能写成 done").toBeTruthy();

	const done = renderReport({ ...base, reply: "好了", outcome: { status: "done", text: "好了" } });
	expect(/- status: done/.test(done), "有正文才算 done").toBeTruthy();
	expect(/好了/.test(done), "done 要带上正文").toBeTruthy();
});

it("H4：宿主把「超时 / 报错 / 没正文」翻成三种结局（不折叠成 done）", async () => {
	const { RackPool: Pool } = hostModule;
	expect(typeof Pool, "host 应导出 RackPool").toBe("function");
// No real process started: verify runTask's decision logic directly (ensureMember and prompt replaced).
	const pool = Object.create(Pool.prototype);
	pool.ensureMember = async () => ({ name: "rack-1", send: async () => ({}) });
	pool.nextPromptId = () => "p1";
	pool.waiterRack = new Map();
	pool.promptWaiters = new Map();
// (1) timeout
	pool.waitPrompt = async () => ({ timedOut: true });
	let out = await pool.runTask("w1", "x");
	expect(out.status, `超时应判 failed，实际 ${out.status}`).toBe("failed");
	expect(/no settle/.test(out.error ?? ""), "超时要说明原因").toBeTruthy();
// (2) rack error
	pool.waitPrompt = async () => ({ error: "model exploded" });
	out = await pool.runTask("w1", "x");
	expect(out.status === "failed" && out.error === "model exploded", "rack 报错要原样带出来").toBeTruthy();
// (3) finished but no body
	pool.waitPrompt = async () => ({ text: "   " });
	out = await pool.runTask("w1", "x");
	expect(out.status, `没正文应判 unknown，实际 ${out.status}`).toBe("unknown");
	expect(out.text, "unknown 不带正文").toBe("");
// (4) it really produced a body
	pool.waitPrompt = async () => ({ text: "做好了" });
	out = await pool.runTask("w1", "x");
	expect(out.status === "done" && out.text === "做好了", "有正文才算 done").toBeTruthy();
});

it("M3：重启后遗留的 running 标成 interrupted，不再被判 stuck", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("interrupt");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0); // hireMembers only touches memory; persisting is the caller's job
// Fake a "running" left behind by a previous generation's process.
	setStatus(paths, { name: "w1", state: "running", lastEventAt: Date.now() - 600_000, runStartedAt: Date.now() - 600_000, currentTool: "bash" });
	const tracker = new StatusTracker(
		paths,
		{ ...DEFAULT_CONFIG, rackSize: 1, maxTeamSize: 30, growthApprovalThreshold: 0.3, absoluteApprovalThreshold: 8, stallTimeoutMs: 60_000, bossDelivery: "steer" },
		() => {},
		() => {},
	);
	tracker.hydrate();
	const state = tracker.all().find((s) => s.name === "w1");
	expect(state?.state, `遗留 running 应变 interrupted，实际 ${state?.state}`).toBe("interrupted");
	expect((getStatus(paths, "w1")?.state ?? ""), "修正后的状态要写回磁盘").toBe("interrupted");
// Run tick once more: an interrupted member must not be judged stuck (M3's acceptance point).
	const stuck = tracker.tick(Date.now() + 10_000_000);
	expect(stuck.length, `interrupted 不该被报 stuck，实际 ${stuck.map((s) => s.name).join(",")}`).toBe(0);
});

it("卡死：慢网络下请求仍开着不算卡死，请求结束后的静默才判", () => {
	const { paths } = freshProject("stall-stream");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team);
	const warnings: unknown[] = [];
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, (status) => warnings.push(status));
	tracker.begin("w1", "t-slow");
	tracker.observe("w1", { kind: "request_start" });
	const start = requireOne(tracker.get("w1"), "w1").lastEventAt;
// A model request is still open (just sent, no first packet yet): exceeding the silence threshold still does not count as stuck.
	let stuck = tracker.tick(start + DEFAULT_CONFIG.stallTimeoutMs + 1);
	expect(stuck.length === 0 && warnings.length === 0, "请求还在开时不能报卡死").toBeTruthy();
	expect(requireOne(tracker.get("w1"), "w1").state, "请求开着仍应显示运行中").toBe("running");
	tracker.observe("w1", { kind: "text_delta", text: "先想一想。" });
// Only real silence after the request ends is handed to the silence clock.
	tracker.observe("w1", { kind: "request_end" });
	const done = requireOne(tracker.get("w1"), "w1").lastEventAt;
	stuck = tracker.tick(done + DEFAULT_CONFIG.stallTimeoutMs + 1);
	expect(stuck.length === 1 && warnings.length === 1, "请求结束后的静默应判卡死并告警").toBeTruthy();
	expect(requireOne(tracker.get("w1"), "w1").state, "判卡死后状态应为 stuck").toBe("stuck");
});

it("tracker：后台会话结算前一直显示在工作", () => {
	const { paths } = freshProject("background-running");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1", "t-previous");
	tracker.finish("w1");
	tracker.observe("w1", { kind: "agent_start" });
	expect(requireOne(tracker.get("w1"), "w1").state, "无任务编号的后台会话启动时也要显示运行").toBe("running");
	tracker.observe("w1", { kind: "text_delta", text: "收到回执" });
	tracker.observe("w1", { kind: "agent_end" });
	tracker.observe("w1", { kind: "settled", id: "earlier-prompt" });
	tracker.finish("w1");
	expect(requireOne(tracker.get("w1"), "w1").state, "单条任务结束不该覆盖仍在运行的会话").toBe("running");
	tracker.observe("w1", { kind: "settled" });
	expect(requireOne(tracker.get("w1"), "w1").state, "整个会话结算后才显示空闲").toBe("idle");
});

it("M2：clear 取消在跑和排队的任务，等 rack 退出再清理", async () => {
	const { paths, dir } = freshProject("clear-running");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => {
			receipts.push(text);
		} });
	const lateReply = deferred<void>();
	const allowExit = deferred<void>();
	const launch = deferred<AbortSignal | undefined>();
	const tasks: Array<Promise<unknown>> = [];
	let clear: Promise<unknown> | undefined;
	let launches = 0;
	let stopping = false;
	const closeRacks = runtime.pool.shutdownAndWait?.bind(runtime.pool);
	runtime.pool.shutdownAndWait = async () => {
		stopping = true;
		await allowExit.promise;
		await closeRacks?.();
	};
	runtime.pool.runTask = async (_name, _text, _timeout, signal) => {
		launches += 1;
		launch.resolve(signal);
		await lateReply.promise;
		return { status: "done", text: "迟到的答复" };
	};
	try {
		runtime.start();
		const rack = await runtime.pool.ensureMember("w1");
		const { pid } = await rack.send({ type: "hello" });
		tasks.push(runtime.executeTask("t-running", "w1", "慢活", join(paths.reports, "t-running.md")));
		const signal = requireOne(await launch.promise, "abort signal");
		tasks.push(runtime.executeTask("t-queued", "w1", "排队的活", join(paths.reports, "t-queued.md")));
		clear = runStewardCommand("team clear", {
			runtime,
			ctx: { cwd: dir, ui: { notify() {}, confirm: async () => true } },
			resetAll() {},
		} as unknown as StewardCommandDeps);
		await new Promise((resolve) => setImmediate(resolve));
		expect(stopping && signal.aborted && runtime.isClosing, "clear 应立即取消任务并开始停 rack").toBeTruthy();
		expect(existsSync(paths.root), "rack 尚未退出时必须保留状态目录").toBeTruthy();
		let refused = false;
		try {
			await runtime.talk("w1", "关闸后不许再派");
		} catch (error) {
			refused = /is clearing/.test((error as Error).message);
		}
		expect(refused, "清理期间不再接活").toBeTruthy();
		allowExit.resolve();
		await clear;
		expect(!existsSync(paths.root), "rack 退出后应清除状态").toBeTruthy();
		let exited = false;
		try { process.kill(Number(pid), 0); } catch (error) { exited = (error as { code?: string }).code === "ESRCH"; }
		expect(exited, "clear 返回时真实 rack 必须已经退出").toBeTruthy();
		lateReply.resolve();
		await Promise.all(tasks);
		expect(launches === 1 && receipts.length === 0 && !existsSync(paths.root), "排队任务和迟到的答复都不能重建目录或投递回执").toBeTruthy();
	} finally {
		allowExit.resolve();
		lateReply.resolve();
		await Promise.allSettled([...tasks, clear]);
		runtime.stop();
	}
});

/**
 * State semantics: a failure is "this round's business", dead means "this person is gone now".
 *
 * Both guard the same user-visible symptom: after repeated report-edit timeouts the panel keeps a red x,
 * work can no longer be dispatched (canTakeUserInput rejects dead) and a restart does not clear it either
 * (hydrate only rewrites running/stuck/waiting).
 */
it("状态：一轮失败之后成员回 idle（不是 dead），失败原因留在 note 里", async () => {
	const { StewardRuntime: Runtime } = runtimeModule;
	const { paths, dir } = freshProject("fail-idle");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0);
	const runtime = new Runtime({ cwd: dir, deliverToBoss: () => {} });
// Timeouts and rack errors both take this path: runTask returns failed instead of throwing.
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: "no settle within 900s" });
// On the production path begin() is called by talk()/insert(); calling executeTask directly here means opening the round first.
	runtime.tracker.begin("w1", "t-fail");
	await runtime.executeTask("t-fail", "w1", "慢活", join(paths.reports, "t-fail.md"));
	const state = runtime.tracker.get("w1");
	expect(state?.state, `失败后应回 idle，实际 ${state?.state}`).toBe("idle");
	expect(/last task failed: no settle within 900s/.test(state?.note ?? ""), `失败原因应进 note，实际 ${state?.note}`).toBeTruthy();
// A member that failed once can still take work (previously dead bounced the user's words back to boss).
	runtime.focusOn("w1");
	expect(runtime.canTakeUserInput(), "失败过的成员应能继续接活（dead 才该拒）").toBeTruthy();

	const diagnostic = "raw diagnostic from the rack";
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: diagnostic });
	await runtime.executeTask("t-other-fail", "w1", "另一单", join(paths.reports, "t-other-fail.md"));
	expect(!getStatus(paths, "w1")?.note?.includes(diagnostic), "原始错误正文不能写进状态文件").toBeTruthy();
	expect(!runtime.tracker.get("w1")?.note?.includes(diagnostic), "面板状态只能保留安全的失败摘要").toBeTruthy();
	expect(readFileSync(join(paths.reports, "t-other-fail.md"), "utf8").includes(diagnostic), "报告仍保留诊断细节").toBeTruthy();
	const legacyStatus = { ...runtime.tracker.get("w1"), note: diagnostic };
	expect(!buildStewardState({ team: team0, statuses: [legacyStatus as unknown as MemberStatus] })?.state.includes(diagnostic), "旧状态的原文也不能进入 boss 状态块").toBeTruthy();
	runtime.stop();
});

it("状态：重启后遗留的 dead 归成 interrupted，不会一直挂着 ×", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("dead-hydrate");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0);
// Fake the x left behind when a previous generation's process died.
	setStatus(paths, { name: "w1", state: "dead", lastEventAt: Date.now() - 600_000, note: "rack rack-1 exited (code=null, signal=SIGKILL)" });
	const tracker = new StatusTracker(
		paths,
		{ ...DEFAULT_CONFIG, rackSize: 1, maxTeamSize: 30, growthApprovalThreshold: 0.3, absoluteApprovalThreshold: 8, stallTimeoutMs: 60_000, bossDelivery: "steer" },
		() => {},
		() => {},
	);
	tracker.hydrate();
	const state = tracker.all().find((s) => s.name === "w1");
	expect(state?.state, `遗留 dead 应变 interrupted，实际 ${state?.state}`).toBe("interrupted");
	expect((getStatus(paths, "w1")?.state ?? ""), "修正后的状态要写回磁盘").toBe("interrupted");
});

it("超时续期：成员持续产生事件会刷新无活动计时，不因超过 taskTimeoutMs 被误杀", async () => {
	const { RackPool } = hostModule;
	const { dir } = freshProject("timeout-renew");
	const pool = new RackPool({ cwd: dir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	let lastPromptId = "";
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	rack.send = async (cmd) => {
		if (cmd.type === "prompt") lastPromptId = String(cmd.promptId ?? "");
		return { queued: true };
	};
	try {
		const task = pool.runTask("w1", "长任务", 120);
		for (const event of [
			{ kind: "agent_start" },
			{ kind: "text_delta", text: "思考中" },
			{ kind: "tool_start", tool: "bash" },
			{ kind: "tool_end", tool: "bash", isError: false },
			{ kind: "text_delta", text: "收尾中" },
		]) {
			await new Promise((resolve) => setTimeout(resolve, 45));
			emit(event);
		}
// Running for ~225ms cumulatively, clearly above the 120ms single-idle threshold, but continuous activity means no timeout.
		emit({ kind: "settled", id: lastPromptId, text: "长任务圆满完成" });
		const outcome = await task;
		expect(outcome.status === "done" && outcome.text === "长任务圆满完成", `持续活动时不应被误杀：${JSON.stringify(outcome)}`).toBeTruthy();
	} finally {
		pool.shutdown();
	}
});

it("超时兜底：无活动或超过 maxTaskDurationMs 时判失败并主动 abort 后台会话，taskTimeoutMs=0 可关闭空闲超时", async () => {
	const { RackPool } = hostModule;
	const { safeStatusNote } = statusModule;
	
	const { pickConfig } = __load0;
	const { dir } = freshProject("timeout-abort");
	const pool = new RackPool({ cwd: dir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	const aborted: string[] = [];
	let lastPromptId = "";
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	pool.abort = async (name) => { aborted.push(name); };
	rack.send = async (cmd) => {
		if (cmd.type === "prompt") lastPromptId = String(cmd.promptId ?? "");
		return { queued: true };
	};
	try {
// 1. Truly no activity beyond the idle threshold -> judge an idle timeout and abort the background session proactively.
		const idleOut = await pool.runTask("w1", "卡死任务", 70);
		expect(idleOut.status === "failed" && /no settle \(idle /.test(idleOut.error ?? ""), `应报 idle 超时：${JSON.stringify(idleOut)}`).toBeTruthy();
		expect(aborted.length === 1 && aborted[0] === "w1", `超时必须主动 abort 后台会话：${JSON.stringify(aborted)}`).toBeTruthy();

// 2. Continuous activity but past the maxTaskDurationMs hard cap -> judge a max-duration timeout and abort.
		const cappedTask = pool.runTask("w1", "无限循环任务", 120, undefined, 150);
		const ticker = setInterval(() => emit({ kind: "text_delta", text: "loop" }), 35);
		let cappedOut;
		try {
			cappedOut = await cappedTask;
		} finally {
			clearInterval(ticker);
		}
		expect(cappedOut.status === "failed" && /no settle \(max duration /.test(cappedOut.error ?? ""), `应触发总时长上限：${JSON.stringify(cappedOut)}`).toBeTruthy();
		expect(aborted.length, "超过总时长上限同样应 abort 后台会话").toBe(2);

// 3. taskTimeoutMs=0 disables the idle timeout; config parsing also accepts 0 together with maxTaskDurationMs.
		const cfg = pickConfig({ taskTimeoutMs: 0, maxTaskDurationMs: 3_600_000 }, "config.json");
		expect(cfg.taskTimeoutMs === 0 && cfg.maxTaskDurationMs === 3_600_000, `配置应支持 0 与 maxTaskDurationMs：${JSON.stringify(cfg)}`).toBeTruthy();
		const quietTask = pool.runTask("w1", "关闭空闲超时", 0);
		await new Promise((resolve) => setTimeout(resolve, 90));
		emit({ kind: "settled", id: lastPromptId, text: "慢但完成了" });
		const quietOut = await quietTask;
		expect(quietOut.status === "done" && quietOut.text === "慢但完成了", `taskTimeoutMs=0 不应触发空闲超时：${JSON.stringify(quietOut)}`).toBeTruthy();

// 4. safeStatusNote lets both the new and old timeout summaries through.
		expect(safeStatusNote("last task failed: no settle (idle 900s)"), "应放行 idle 超时摘要").toBe("last task failed: no settle (idle 900s)");
		expect(safeStatusNote("last task failed: no settle (max duration 3600s)"), "应放行总时长上限摘要").toBe("last task failed: no settle (max duration 3600s)");
		expect(safeStatusNote("last task failed: no settle within 900s"), "应兼容旧格式摘要").toBe("last task failed: no settle within 900s");
	} finally {
		pool.shutdown();
	}
});

it("超时现场：abort 前抓拍卡住的工具与脱敏命令，失败回执、报告与下轮派单自动附带现场且按代次仅消费一次", async () => {
	const { RackPool, formatTimeoutDiagnostic, redactCommandSecrets } = hostModule;
	

// 1) Secret redaction keeps test paths and ordinary env vars while masking sensitive tokens, passwords and credentials.
	const redacted = redactCommandSecrets(
		"export API_TOKEN=sk-secret-999 PASSWORD='abc 123' STEWARD_UNIT_BUILD=/tmp/b26 && curl -H 'Authorization: Bearer eyJhbGci1234' https://alice:pass99@example.com/api && node scripts/unit.mjs worktree",
	);
	expect(!redacted.includes("sk-secret-999") && !redacted.includes("abc 123") && !redacted.includes("eyJhbGci1234") && !redacted.includes("pass99"), `密钥/密码/令牌必须脱敏：${redacted}`).toBeTruthy();
	expect(redacted.includes("STEWARD_UNIT_BUILD=/tmp/b26") && redacted.includes("node scripts/unit.mjs worktree"), `普通路径与测试环境变量应保留：${redacted}`).toBeTruthy();

// 2) RackPool snapshots the executing tool and command summary before abort() clears the state (stripping the worktree pnpm env prefix).
	const { dir: poolDir } = freshProject("timeout-diag-pool");
	const pool = new RackPool({ cwd: poolDir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	pool.abort = async () => {
// Simulate a real abort firing tool_end + settled immediately, clearing the running state.
		emit({ kind: "tool_end", tool: "bash" });
		emit({ kind: "settled", id: "aborted", text: "" });
	};
	rack.send = async () => ({ queued: true });
	try {
		const stuckCmd =
			"export pnpm_config_verify_deps_before_run=false\n" +
			"export TOKEN=sk-secret-888 && cd /repo/.pi/steward/worktrees/t-1 && STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build 2>&1 | tail -30";
		const p1 = pool.runTask("w1", "跑单测", 80);
		setTimeout(() => emit({ kind: "tool_start", tool: "bash", args: { command: stuckCmd } }), 15);
		const out1 = await p1;
		expect(out1.status === "failed" && /no settle \(idle /.test(out1.error ?? ""), `应报 idle 超时：${JSON.stringify(out1)}`).toBeTruthy();
		expect(out1.timeoutContext?.toolName === "bash" && out1.timeoutContext.toolActive === true, `超时前应抓到运行中工具：${JSON.stringify(out1.timeoutContext)}`).toBeTruthy();
		const summary1 = requireOne(out1.timeoutContext, "out1.timeoutContext").toolSummary ?? "";
		expect(summary1.includes("node scripts/unit.mjs worktree --skip-build") &&
				!summary1.includes("sk-secret-888") &&
				!summary1.includes("pnpm_config_verify_deps_before_run") &&
				summary1.includes("[REDACTED]"), `命令摘要应保留真实命令、剥离注入前缀并遮蔽密钥：${summary1}`).toBeTruthy();
		const line1 = formatTimeoutDiagnostic(requireOne(out1.timeoutContext, "out1.timeoutContext"));
		expect(line1.includes("Timeout scene: stuck in bash:") && line1.includes("do not rerun the same command unchanged"), `运行中工具诊断文案不符：${line1}`).toBeTruthy();

// Idle timeout only after the tool ended: toolActive must be false and the note mentions the last executed tool.
		const p2 = pool.runTask("w1", "工具后挂起", 80);
		setTimeout(() => {
			emit({ kind: "tool_start", tool: "read", args: { path: "src/workflow/worktree.ts" } });
			emit({ kind: "tool_end", tool: "read" });
		}, 10);
		const out2 = await p2;
		expect(out2.timeoutContext?.toolActive === false && out2.timeoutContext.toolName === "read", `工具结束后超时应标 toolActive=false：${JSON.stringify(out2.timeoutContext)}`).toBeTruthy();
		expect(formatTimeoutDiagnostic(requireOne(out2.timeoutContext, "out2.timeoutContext")).includes("Timeout scene: last executed tool was read: src/workflow/worktree.ts"), "工具后挂起文案不符").toBeTruthy();

// Timeout without ever calling a tool: state explicitly that no tool was executing.
		const out3 = await pool.runTask("w1", "纯等待超时", 60);
		expect(out3.timeoutContext && out3.timeoutContext.toolName === undefined, `无工具超时不应伪造工具名：${JSON.stringify(out3.timeoutContext)}`).toBeTruthy();
		expect(formatTimeoutDiagnostic(requireOne(out3.timeoutContext, "out3.timeoutContext")).includes("Timeout scene: no tool was running"), "无工具超时文案不符").toBeTruthy();
	} finally {
		pool.shutdown();
	}

// 3) StewardRuntime end to end: failure receipts, reports and the next-round resume hints all carry the timeout scene, consumed once and never leaking across generations.
	const { dir } = freshProject("timeout-diag-rt");
	const delivered: string[] = [];
	const capturedPrompts: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => { delivered.push(text); },
	});
	try {
		await hireApproved(runtime, [{ name: "w1", codename: "霍然", role: "worker" }]);
		runtime.syncMemberContext = async () => {};
		let runSeq = 0;
		runtime.pool.runTask = async (_name, prompt) => {
			runSeq += 1;
			capturedPrompts.push(prompt);
			if (runSeq === 1 || runSeq === 4) {
				return {
					status: "failed",
					text: "",
					error: "no settle (idle 900s)",
					timeoutContext: {
						kind: "idle",
						elapsedSeconds: 900,
						toolName: "bash",
						toolSummary: "bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build",
						toolActive: true,
						toolRunningSeconds: 900,
					},
				};
			}
			return { status: "done", text: `第 ${runSeq} 轮完成` };
		};

// First order times out: both the receipt and the report carry the stuck-command scene, and status.json still honours M13 (no bare commands).
		const t1 = await runtime.createTask("w1", "收口 R-24/25");
		expect(t1.taskId, `第 1 单应派活成功：${JSON.stringify(t1)}`).toBeTruthy();
		await runtime.settlePending();
		const receipt1 = delivered.find((msg) => msg.includes(t1.taskId)) ?? "";
		expect(receipt1.includes(`[task ${t1.taskId} failed] no settle (idle 900s)`) &&
				receipt1.includes("Timeout scene: stuck in bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build"), `失败回执必须带上超时现场：${receipt1}`).toBeTruthy();
		const report1 = readFileSync(join(runtime.paths.reports, `${t1.taskId}.md`), "utf8");
		expect(report1.includes("error: no settle (idle 900s)") &&
				report1.includes("Timeout scene: stuck in bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build"), `任务报告必须记录超时现场：${report1}`).toBeTruthy();
		const diskStatus = getStatus(runtime.paths, "w1");
		expect(diskStatus?.note === "last task failed: no settle (idle 900s)" && !diskStatus.currentTool, `落盘 status.json 仍应遵守 M13 脱敏：${JSON.stringify(diskStatus)}`).toBeTruthy();

// The second order resumes on the same member: the prompt automatically carries the previous timeout scene, preventing the same deadlocking command from being rerun blindly.
		const t2 = await runtime.createTask("w1", "收口上一轮 WIP");
		expect(t2.taskId, `第 2 单应派活成功：${JSON.stringify(t2)}`).toBeTruthy();
		await runtime.settlePending();
		expect(capturedPrompts[1]?.includes("[Previous-round timeout]") &&
				capturedPrompts[1]?.includes(t1.taskId) &&
				capturedPrompts[1]?.includes("node scripts/unit.mjs worktree --skip-build"), `续跑第 2 单必须自动附上上一轮超时现场：${capturedPrompts[1]}`).toBeTruthy();

// Third order (the previous one completed normally): the timeout reminder is consumed once and no longer pollutes later rounds.
		const t3 = await runtime.createTask("w1", "正常新任务");
		expect(t3.taskId, `第 3 单应派活成功：${JSON.stringify(t3)}`).toBeTruthy();
		await runtime.settlePending();
		expect(!capturedPrompts[2]?.includes("[Previous-round timeout]"), `超时现场消费一次后不应重复注入：${capturedPrompts[2]}`).toBeTruthy();

// A fourth timeout, then the generation advances (simulating fire + rehire with generation+1): the newcomer must not inherit the old generation's timeout scene.
		const t4 = await runtime.createTask("w1", "再次超时");
		expect(t4.taskId, `第 4 单应派活成功：${JSON.stringify(t4)}`).toBeTruthy();
		await runtime.settlePending();
		requireOne(runtime.team.members.w1, "members.w1").generation = (requireOne(runtime.team.members.w1, "members.w1").generation ?? 1) + 1;
		saveTeam(runtime.paths, runtime.team);
		const t5 = await runtime.createTask("w1", "新代次首单");
		expect(t5.taskId, `第 5 单应派活成功：${JSON.stringify(t5)}`).toBeTruthy();
		await runtime.settlePending();
		expect(!capturedPrompts[4]?.includes("[Previous-round timeout]"), `新代次成员不应继承旧代次的超时现场：${capturedPrompts[4]}`).toBeTruthy();
	} finally {
		await runtime.stop();
	}
});

/**
 * Members enrolled mid-session do **not** enter the local status table, and repeated panel renders must not re-read the status file.
 *
 * Symptom: `hydrate()` only runs once in `start()`, and `fire()` goes through `drop()` which removes the entry entirely, so a member
 * hired/recalled/written into the roster by another foreground mid-session has no in-memory entry -> `get()` falls back to `getStatus()`
 * every frame, reading `status/<name>.json` (measured: 100 renders right after `hire()` in this process meant 100 disk reads).
 *
 * Fix: the `get()` fallback branch reads a **remote display snapshot** invalidated by the status file's signature, kept strictly apart
 * from the local `states` (never enters the table, never ticks, never persists), leaving `markAlive()`/`ensureIdle()` semantics untouched.
 * This drives the **real entry points** (`start()` -> `hire()`/external roster write -> `lines()`/panel `render()`), counts reads of that
 * member's status file, and checks the boundary between the display snapshot and the local lifecycle.
 */
it("状态：会话内新入册的空闲成员不进本地表，面板重复渲染不再读 status 文件", async () => {
	const { paths, dir } = freshProject("hire-status-cache");
// One member is in office before startup: `hydrate()` builds his entry, serving as the control group.
	const seeded = loadTeam(paths);
	hireMembers(seeded, paths, [{ name: "old", codename: "老周", role: "worker", department: "复核" }]);
	saveTeam(paths, seeded);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { statusFile } = __load1;
	const { StewardPanel } = uiModule;
	const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };

	try {
		runtime.start();
		const hired = await hireApproved(runtime, [{ name: "fresh", codename: "小柯", role: "worker", department: "复核" }]);
		expect(hired.ok, `招人应成功：${JSON.stringify(hired)}`).toBeTruthy();
// Enrolling in this process does not change `markAlive()`'s existing semantics (it only acts when an entry exists); here it only proves reads are stopped by the cache.
		expect(!runtime.tracker.all().some((s) => s.name === "fresh"), "入册不得凭空写本地条目（保留 markAlive 原语义）").toBeTruthy();

		const freshFile = statusFile(runtime.paths, "fresh");
		const oldFile = statusFile(runtime.paths, "old");
// Take one snapshot on the first frame (afterwards invalidation follows the file signature, with no re-reads).
		runtime.lines();
		const freshHits = await countReads(freshFile, () => {
// The panel hangs off the per-frame render chain: `lines()` plus the real panel `render()` for 50 frames each.
			const panel = new StewardPanel(runtime, theme as unknown as ConstructorParameters<typeof StewardPanel>[1], () => false, () => "zh");
			for (let i = 0; i < 50; i += 1) {
				runtime.lines();
				panel.render(120);
			}
		});
		const oldHits = await countReads(oldFile, () => {
			for (let i = 0; i < 50; i += 1) runtime.lines();
		});
		expect(freshHits, `新入册成员渲染 100 帧不得读 state 文件，实际 ${freshHits} 次：${freshFile}`).toBe(0);
		expect(oldHits, `启动前已有的成员同样不得重复读，实际 ${oldHits} 次：${oldFile}`).toBe(0);
// `markAlive()` keeps its semantics: enrolling in this process writes no status file (no entry means nothing is persisted),
// but the "file does not exist yet" case must be cached too, or every frame costs an empty read.
		expect(!existsSync(freshFile), "保留原语义：本进程入册不凭空落盘").toBeTruthy();
		const row = runtime.lines().find((r) => r.name === "fresh");
		expect(row?.state, `面板行应为 idle，实际 ${JSON.stringify(row)}`).toBe("idle");
		expect(runtime.lines().find((r) => r.name === "fresh")?.codename, "面板行必须来自当前花名册").toBe("小柯");

// ---- Rehire generation: after a recall, generation 2 of the same name must still enter the table immediately and not inherit traces of the previous generation ----
		const fired = await runtime.fire(["fresh"]);
		expect(fired.ok, `暂离应成功：${JSON.stringify(fired)}`).toBeTruthy();
		const rehired = await hireApproved(runtime, [{ name: "fresh", codename: "小柯", role: "worker", department: "复核" }]);
		expect(rehired.ok, `重招应成功：${JSON.stringify(rehired)}`).toBeTruthy();
		expect((runtime.team.members.fresh?.generation ?? 0), "重招应是第 2 代").toBe(2);
		const rehiredRow = runtime.lines().find((r) => r.name === "fresh");
		expect(rehiredRow?.state, `重招成员应立即入表并显示 idle，实际 ${JSON.stringify(rehiredRow)}`).toBe("idle");

// ---- Another foreground is running him: the on-disk running state must not be rewritten as idle by us ----
		setStatus(runtime.paths, { name: "fresh", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now(), currentTool: "bash" });
		runtime.tracker.drop("fresh");
		runtime.tracker.markAlive("fresh");
		const adopted = runtime.lines().find((r) => r.name === "fresh");
		expect(adopted?.state, `盘上正在跑的实时状态不得被改写为 idle，实际 ${JSON.stringify(adopted)}`).toBe("running");
		expect(adopted?.currentTool, `读入的盘上状态仍须脱敏（不得带 currentTool），实际 ${JSON.stringify(adopted)}`).toBe(undefined);

// ---- Another foreground enrolls him mid-session: it only changes disk, never this process's memory ----
		const external = loadTeam(runtime.paths);
		hireMembers(external, runtime.paths, [{ name: "outside", codename: "小季", role: "worker", department: "复核" }]);
		saveTeam(runtime.paths, external);
		runtime.lines();
		const outsideFile = statusFile(runtime.paths, "outside");
		const outsideHits = await countReads(outsideFile, () => {
			for (let i = 0; i < 50; i += 1) runtime.lines();
		});
		expect(outsideHits, `外部入册的成员首帧之后不得再读 state 文件，实际 ${outsideHits} 次：${outsideFile}`).toBe(0);
		expect(runtime.lines().find((r) => r.name === "outside")?.codename, "外部入册的成员必须出现在面板行里").toBe("小季");
// A display cache must not enter the local status table: once it does, tick treats it as work this process is running.
		expect(!runtime.tracker.all().some((s) => s.name === "outside"), "远端展示快照不得混进本地状态表").toBeTruthy();

// ---- Regression 1: an external member is idle first, then turns running on disk, and the panel must follow ----
		setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now(), currentTool: "bash" });
		const busy = runtime.tracker.get("outside");
		expect(busy?.state, `状态文件改成 running 后面板必须显示 running，实际 ${JSON.stringify(busy)}`).toBe("running");
		expect(busy?.currentTool, "远端展示快照仍须脱敏（不得带 currentTool 原文）").toBe(undefined);
		expect(busy?.currentToolName, "远端展示快照不得带工具参数细节").toBe(undefined);

// ---- Regression 2: an external snapshot is stale and the other side has resumed; tick must not raise a false alarm nor write stuck into shared state ----
		const staleAt = Date.now() - 600_000;
		const stale = { name: "outside", state: "running", lastEventAt: staleAt, runStartedAt: staleAt - 100_000 };
		setStatus(runtime.paths, stale as unknown as MemberStatus);
		const viewed = runtime.tracker.get("outside");
		expect(viewed?.state, "前置：偏旧的快照也要按 running 展示").toBe("running");
// The panel must see the **new** snapshot in the file first: a display cache short-circuited by the local table would stay on the previous one.
		expect(viewed?.lastEventAt, `面板必须跟上状态文件的新内容，实际 ${viewed?.lastEventAt}`).toBe(staleAt);
		const stuck = runtime.tracker.tick(Date.now());
		expect(!stuck.some((one) => one.name === "outside"), `远端快照不得被判卡死，实际 ${JSON.stringify(stuck)}`).toBeTruthy();
		const onDisk = getStatus(runtime.paths, "outside");
		expect(onDisk?.state, `远端展示缓存不得写回共享状态，实际 ${JSON.stringify(onDisk)}`).toBe("running");
		expect(onDisk?.lastEventAt, `远端展示缓存不得改共享状态时间戳，实际 ${onDisk?.lastEventAt}`).toBe(stale.lastEventAt);

// ---- Regression 3: a transient read failure must not pin this process into "invisible" forever ----
// Signing on ino/mtime/size alone means one failed read is reused indefinitely: the file did not change and the content is fine,
// yet the panel never sees the person again. This targets "read failure under an unchanged signature" directly: first make the read throw, then let it recover.
		const failReads = (on: boolean) => {
			fsFaults.beforeRead = on
				? (path) => {
						if (path === outsideFile) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
					}
				: null;
		};
// Drop the existing snapshot to simulate "the first read of this file at this moment".
		runtime.tracker.drop("outside");
		try {
			failReads(true);
// Neither the file nor the signature changed; only this read fails: it must fall back to no entry and not throw.
			expect(runtime.tracker.get("outside"), "读不出状态文件时应回落到无条目，而不是抛错").toBe(undefined);
		} finally {
			failReads(false);
		}
// Signature unchanged (inode/mtime/size all untouched) and reads recovered: running must be read again immediately.
		expect(runtime.tracker.get("outside")?.state, `读取恢复后必须重新显示 running，实际 ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe("running");
// Permission-bit changes are the same fault shape (only mode changes, inode/mtime/size do not):
// with a running snapshot already held and mode missing from the signature, it keeps being treated as "unchanged" and displayed.
		if (typeof process.getuid !== "function" || process.getuid() !== 0) {
			chmodSync(outsideFile, 0o000);
			try {
				expect(runtime.tracker.get("outside"), "权限被收回时必须停止展示那份陈旧快照").toBe(undefined);
			} finally {
				chmodSync(outsideFile, 0o600);
			}
			expect(runtime.tracker.get("outside")?.state, "权限恢复后必须重新读到 running").toBe("running");
		}

// ---- Regression 4: stat sees ENOENT first and another foreground then publishes content (read succeeds) — that must not poison the negative cache ----
// Interleaving detail: at this moment stat reports "file absent" while `getStatus()` does read running.
// Recording that running under the `missing` key means the signature stays missing after the file is really deleted,
// so the panel would forever show a running member that no longer exists.
		{
// Prepare the file and its content first, then install the stat fake covering only this `get()`.
			rmSync(outsideFile);
			setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
			runtime.tracker.drop("outside");
			let statMisses = 1;
			fsFaults.statFault = (path) => {
				if (path === outsideFile && statMisses > 0) {
					statMisses -= 1;
					return "ENOENT";
				}
				return undefined;
			};
			try {
// The file really exists and its content is running: one ENOENT must not make the person disappear.
				expect(runtime.tracker.get("outside")?.state, "stat 见 ENOENT 但读到内容时必须照常展示").toBe("running");
			} finally {
				fsFaults.statFault = null;
			}
		}
// ---- Regression 5: a non-ENOENT stat error (e.g. EACCES) must not be cached as "file does not exist" ----
// One transient stat failure must not pin a member as invisible: the file is still there and must reappear once permissions recover.
		setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
		runtime.tracker.drop("outside");
		{
			fsFaults.statFault = (path) => (path === outsideFile ? "EACCES" : undefined);
			try {
// The content itself reads fine: display as usual, but "signature untrustworthy" must not be cached into any lasting verdict.
				expect(runtime.tracker.get("outside")?.state, "stat 报 EACCES 但内容可读时仍须展示 running").toBe("running");
				const hits = await countReads(outsideFile, () => {
					for (let i = 0; i < 5; i += 1) runtime.lines();
				});
				expect(hits, `stat 故障期间不得把结果缓存成持久判定，实际 ${hits} 次读`).toBeGreaterThanOrEqual(1);
			} finally {
				fsFaults.statFault = null;
			}
		}
		expect(runtime.tracker.get("outside")?.state, "stat 故障恢复后必须重新读到 running").toBe("running");

// ---- Regression 6: after reading old-inode content, an atomic replacement to a new inode lands before the post-read stat ----
// The publish order is A (pre-read stat) -> read returns A's content -> B lands atomically -> post-read stat sees B.
// Checking only "the file still exists after the read" records A's content under B's key, and since B never changes again A's stale content is shown forever.
		{
			setStatus(runtime.paths, { name: "outside", state: "idle", lastEventAt: Date.now() });
			runtime.tracker.drop("outside");
			let replaced = false;
			fsFaults.afterRead = (path) => {
				if (path === outsideFile && !replaced) {
					replaced = true;
// The read already returned the old content; now another foreground publishes B atomically (a new inode).
// Go through the real atomic publish path (temp file + rename, yielding a new inode).
					setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
				}
			};
			let firstRead;
			try {
				firstRead = runtime.tracker.get("outside");
			} finally {
				fsFaults.afterRead = null;
			}
// This read returned A's content (the old inode's idle), which is allowed: callers only see what this read really got.
			expect(firstRead?.state, `A→B 交错当次应返回 A 的 idle，实际 ${JSON.stringify(firstRead)}`).toBe("idle");
// But it must never be cached as B's content: the next get must see B.
			expect(replaced, "前置：读取期间必须真的发生 A→B 替换").toBeTruthy();
			const seen = runtime.tracker.get("outside");
			expect(seen?.state, `A→B 交错后不得把旧内容缓存到新签名上，下一个 get 必须看到 B 的 running，实际 ${JSON.stringify(seen)}`).toBe("running");
		}

// Now the file is really deleted: the panel must stop showing that running state at once (no polluted snapshot reuse).
		rmSync(outsideFile);
		expect(runtime.tracker.get("outside"), `文件删除后不得继续显示旧的 running，实际 ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe(undefined);

// ---- The negative cache for a genuinely missing file must still hit hot (see the 100-frame/0-read `fresh` case at the top) ----
// ---- The external state changes again (the other side finishes and goes idle), and the panel must follow as well ----
		setStatus(runtime.paths, { name: "outside", state: "idle", lastEventAt: Date.now() });
		expect(runtime.tracker.get("outside")?.state, `状态文件回 idle 后面板必须显示 idle，实际 ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe("idle");

// ---- Only once this process really starts running him does the local lifecycle take over ----
		runtime.tracker.begin("outside");
		expect(runtime.tracker.all().some((s) => s.name === "outside"), "本进程接手后必须进本地状态表").toBeTruthy();
		const afterOwn = runtime.tracker.tick(Date.now());
		expect(!afterOwn.some((one) => one.name === "outside"), "刚接手的人此刻不该被判卡死").toBeTruthy();

// ---- An existing entry is never overwritten: both the latest output and the current state are kept ----
		runtime.tracker.observe("old", { kind: "text_delta", text: "上一句回复", generation: 1 });
		const beforeAlive = runtime.tracker.get("old");
		expect(beforeAlive?.lastText?.includes("上一句回复"), "前置：事件应写进最近输出").toBeTruthy();
		runtime.tracker.markAlive("old");
		const afterAlive = runtime.tracker.get("old");
		expect(afterAlive?.lastText?.includes("上一句回复"), `已有条目的最近输出不得被清掉，实际 ${JSON.stringify(afterAlive)}`).toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("P1 回归：stop() 关停前真正将运行中成员 totalActiveMs 落盘，且跨代同名成员不会被旧代活跃时长污染", async () => {
	const { dir, paths } = freshProject("stop-flush-activems");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "core" }]);
	saveTeam(paths, team0);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
// Put w1 into the running state and shift the start time 2 seconds earlier
	const st = runtime.tracker.begin("w1", "t-run");
	st.runStartedAt = Date.now() - 2_000;
	runtime.stop();

	const afterStop = loadTeam(paths);
	expect((afterStop.members.w1?.totalActiveMs ?? 0), `stop() 应在 closing 置位前结算并落盘 totalActiveMs，实际 ${afterStop.members.w1?.totalActiveMs}`).toBeGreaterThanOrEqual(1_500);

// Cross-generation check: if w1 on disk has been swapped to generation=2 (totalActiveMs=0), the old generation=1's delayed persist must not pollute the new one.
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const diskTeam = loadTeam(paths);
		requireOne(diskTeam.members.w1, "members.w1").generation = 2;
		requireOne(diskTeam.members.w1, "members.w1").totalActiveMs = 0;
		saveTeam(paths, diskTeam);
// runtime2 still holds generation=1 in memory: persisting the old generation's high duration must be blocked by the generation guard.
		const st2 = runtime2.tracker.begin("w1", "t-stale");
		st2.runStartedAt = Date.now() - 5_000;
		runtime2.tracker.flushActiveDurations();
		const diskAfter = loadTeam(paths);
		expect((diskAfter.members.w1?.totalActiveMs ?? 0), `旧代 generation=1 不得污染新代 generation=2 的 totalActiveMs，实际 ${diskAfter.members.w1?.totalActiveMs}`).toBe(0);
	} finally {
		runtime2.stop();
	}
});

// Settling during closing (done / cancelled acceptance) must not report "settled/persisted" outwards:
// TaskStore's closing branch only changes memory without persisting, so reporting success as usual revives the task after a restart and tears reports/history away from the ledger.
async function closingFinishBody(outcome: "done" | "cancelled") {
	{
		const { dir, paths } = freshProject(`closing-finish-${outcome}`);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" }]);
		saveTeam(paths, team);
		const buildRuntime = () => {
			const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
// Dispatch never settles: the order stays pending/active and finish_task works directly.
			rt.pool.runTask = async () => await new Promise(() => {});
			rt.start();
			return rt;
		};
		const ledgerRows = () => {
			try {
				const data = JSON.parse(readFileSync(paths.tasks, "utf8"));
				return (data.tasks ?? []).map((row: { taskId?: string }) => row.taskId);
			} catch {
				return [];
			}
		};
		const reports = () => {
			try {
				return readdirSync(paths.reports).sort();
			} catch {
				return [];
			}
		};
		const rt = buildRuntime();
		try {
			const task = await rt.createTask("w1", "改钩子防抖");
			expect(ledgerRows().includes(task.taskId), `建单后盘上必须有活行：${JSON.stringify(ledgerRows())}`).toBeTruthy();
			const beforeReports = reports();
// Enter the exit window (equivalent to stop() setting the flag): nothing may be persisted from now on.
			(rt as unknown as { closing: boolean }).closing = true;
			const result = await rt.finishTask("boss", task.taskId, { outcome, summary: "退出窗口结单" });
			console.log(`[closing-finish ${outcome}] ok=${result.ok} ledger=${JSON.stringify(ledgerRows())} report=${existsSync(task.reportPath)} reports=${JSON.stringify(reports())}`);
			expect(!result.ok, `closing 期结单不得对外回成功（账本没落盘）：${JSON.stringify(result)}`).toBeTruthy();
			expect(result.message.includes("shutting down") || result.message.includes("not written"), `回执要明说退出期未落盘：${result.message}`).toBeTruthy();
			expect(ledgerRows().includes(task.taskId), `closing 期结单不得改变盘上账本：${JSON.stringify(ledgerRows())}`).toBeTruthy();
			expect(!existsSync(task.reportPath), `closing 期结单不得落盘终版报告：${task.reportPath}`).toBeTruthy();
			expect(JSON.stringify(reports()), `closing 期结单不得在报告目录留残留：${JSON.stringify(beforeReports)} → ${JSON.stringify(reports())}`).toBe(JSON.stringify(beforeReports));
// Restart equivalence: a new runtime reading the same ledger still finds the task (no phantom settling).
			const rt2 = buildRuntime();
			try {
				expect(rt2.assignedTasks.get(task.taskId), `重启后任务必须仍在：${JSON.stringify([...rt2.assignedTasks.keys()])}`).toBeTruthy();
			} finally {
				rt2.stop();
			}
		} finally {
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

it("closing-finish：closing 期 done 结单不得对外回成功（账本/报告不落盘、重启后任务仍在）", () => closingFinishBody("done"));
it("closing-finish：closing 期 cancelled 结单不得对外回成功（账本/报告不落盘、重启后任务仍在）", () => closingFinishBody("cancelled"));

// ---------------------------------------------------------------- startup directory degradation
it("startup-dirs：status/reports 被普通文件占用时构造期通过 onWarning 报路径与原因，正常目录不告警", () => {
	const { dir, paths } = freshProject("startup-dirs-");
	const normal: string[] = [];
	const clean = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => normal.push(message) });
	try {
		expect(normal.length, `正常目录不得在构造期告警：${JSON.stringify(normal)}`).toBe(0);
	} finally {
		clean.stop();
	}
// Synthesize a broken environment: replace the status / reports directories with plain files to simulate a single component failing to initialize.
	for (const subdir of [paths.status, paths.reports]) {
		rmSync(subdir, { recursive: true, force: true });
		writeFileSync(subdir, "occupied", "utf8");
	}
	const degraded: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => degraded.push(message) });
	try {
		expect(degraded.length, `两条目录降级都必须上报：${JSON.stringify(degraded)}`).toBeGreaterThanOrEqual(2);
		expect(degraded.some((message) => message.includes("member status directory unusable") && message.includes(paths.status)), `状态目录告警必须带路径：${JSON.stringify(degraded)}`).toBeTruthy();
		expect(degraded.some((message) => message.includes("task reports directory unusable") && message.includes(paths.reports)), `报告目录告警必须带路径：${JSON.stringify(degraded)}`).toBeTruthy();
	} finally {
		rt.stop();
	}
// A throwing callback only loses its notification; the whole constructor must not fail (one bad callback would otherwise shut steward out entirely).
	const throwing = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: () => {
			throw new Error("warning callback exploded");
		},
	});
	try {
		expect(throwing.paths.root, "回调抛错时构造仍须完成").toBe(paths.root);
		expect(throwing.members().length, "回调抛错时团队读取仍须可用").toBe(0);
	} finally {
		throwing.stop();
	}
});

it("startup-dirs：根看板被目录占用时构造期报明确路径与原因，启动照旧可用", () => {
	const { dir, paths } = freshProject("startup-board-dir-");
// Replace the empty board created at init with a directory to simulate something else occupying that path.
	rmSync(paths.board, { force: true });
	mkdirSync(paths.board, { recursive: true });
	const warned: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => warned.push(message) });
	try {
		expect(warned.length, `看板被目录占用必须报一条降级：${JSON.stringify(warned)}`).toBe(1);
		expect(warned[0]?.includes("shared board unusable") && warned[0]?.includes(paths.board) && warned[0]?.includes("directory"), `告警须同时带「共享黑板不可用」、真实路径与占用原因：${warned[0]}`).toBeTruthy();
// Degrade only: an occupied directory neither blocks startup nor roster reads, and must not be cleaned up either.
		expect(rt.paths.root, "看板降级时构造仍须完成").toBe(paths.root);
		expect(rt.members().length, "看板降级时团队读取仍须可用").toBe(0);
		expect(lstatSync(paths.board).isDirectory(), "初始化不得删除或覆写占用看板路径的目录").toBeTruthy();
	} finally {
		rt.stop();
	}
});

it("M13：失败回合 reportMd 的 error 段落盘前必须脱敏（幂等），真实原因与栈保留", () => {
	const { renderReport } = runtimeModule;
	const bearer = "ghp_abcdefghij1234567890";
	const err = `upstream failed: Authorization: Bearer ${bearer}\n    at fetchUpstream (/srv/app/x.ts:12)`;
	const base = { taskId: "t-redact", member: "w1", task: "调上游", startedAt: 1_000, finishedAt: 2_000, sessionFile: "/tmp/x.jsonl", selfEdits: 0 };
	const md = renderReport({ ...base, reply: "", error: err, outcome: { status: "failed", text: "", error: err } });
	expect(!md.includes(bearer), `报告 error 段不得带原文凭据：${md}`).toBeTruthy();
	expect(md.includes("[REDACTED]"), `凭据位置应留脱敏标记：${md}`).toBeTruthy();
	expect(md.includes("upstream failed") && md.includes("at fetchUpstream (/srv/app/x.ts:12)"), `真实原因与栈必须原样保留：${md}`).toBeTruthy();
// Idempotent: an already-redacted text must not be transformed twice.
	const twice = renderReport({ ...base, reply: "", error: md.match(/error: .*$/m)?.[0] ?? err, outcome: { status: "failed", text: "", error: md.match(/error: .*$/m)?.[0] ?? err } });
	expect(twice.includes("[REDACTED]") && !twice.includes("[[REDACTED]]"), `二次脱敏应保持原样：${twice}`).toBeTruthy();
});
