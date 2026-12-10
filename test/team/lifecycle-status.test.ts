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
 * 旧 `lifecycle-status.mjs` 用 `(await import("node:fs")).default` + `syncBuiltinESMExports()`
 * 现场打补丁来注入读/stat 故障。迁移后统一改成文件内 `vi.mock("node:fs")`：
 * 只有这几个用例需要故障注入，且边界不允许改共享 helpers / vitest.config.ts，故自包含在本文件。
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

/** `rackFor()` 在真实实现里是异步的，且 `send()` 是实例方法；这里只钉住用例实际用到的结构。 */
type LooseRack = {
	listeners: Array<(name: string, event: unknown) => void>;
	send: (cmd: { type?: string; promptId?: string }) => Promise<{ queued?: boolean; pid?: number }>;
};
const rackFor = (pool: unknown, name: string): Promise<LooseRack> => (pool as { rackFor(n: string): Promise<LooseRack> }).rackFor(name);

/** 统计某个具体文件在 `body` 期间的 `readFileSync` 次数（替换旧的 `countReads` 全局打补丁）。 */
const countReads = async (target: string, body: () => void | Promise<void>): Promise<number> => {
	const count = () => fsFaults.reads.filter((one) => one === target).length;
	const before = count();
	await body();
	return count() - before;
};


// ---- H4 / M2 / M3：终态与生命周期 ----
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
	// 不真起进程：直接验 runTask 的判定逻辑（把 ensureMember 与 prompt 换掉）。
	const pool = Object.create(Pool.prototype);
	pool.ensureMember = async () => ({ name: "rack-1", send: async () => ({}) });
	pool.nextPromptId = () => "p1";
	pool.waiterRack = new Map();
	pool.promptWaiters = new Map();
	// ① 超时
	pool.waitPrompt = async () => ({ timedOut: true });
	let out = await pool.runTask("w1", "x");
	expect(out.status, `超时应判 failed，实际 ${out.status}`).toBe("failed");
	expect(/no settle/.test(out.error ?? ""), "超时要说明原因").toBeTruthy();
	// ② rack 报错
	pool.waitPrompt = async () => ({ error: "model exploded" });
	out = await pool.runTask("w1", "x");
	expect(out.status === "failed" && out.error === "model exploded", "rack 报错要原样带出来").toBeTruthy();
	// ③ 跑完但没正文
	pool.waitPrompt = async () => ({ text: "   " });
	out = await pool.runTask("w1", "x");
	expect(out.status, `没正文应判 unknown，实际 ${out.status}`).toBe("unknown");
	expect(out.text, "unknown 不带正文").toBe("");
	// ④ 真有正文
	pool.waitPrompt = async () => ({ text: "做好了" });
	out = await pool.runTask("w1", "x");
	expect(out.status === "done" && out.text === "做好了", "有正文才算 done").toBeTruthy();
});

it("M3：重启后遗留的 running 标成 interrupted，不再被判 stuck", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("interrupt");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0); // hireMembers 只改内存，落盘是调用方的事
	// 伪造「上一代进程留下的 running」。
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
	// 再跑一次 tick：interrupted 不该被判 stuck（M3 的验收点）。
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
	// 模型请求还开着（刚发请求、首包还没到）：超过静默阈值也不算卡死。
	let stuck = tracker.tick(start + DEFAULT_CONFIG.stallTimeoutMs + 1);
	expect(stuck.length === 0 && warnings.length === 0, "请求还在开时不能报卡死").toBeTruthy();
	expect(requireOne(tracker.get("w1"), "w1").state, "请求开着仍应显示运行中").toBe("running");
	tracker.observe("w1", { kind: "text_delta", text: "先想一想。" });
	// 请求结束后的真静默才交给静默时钟。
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
 * 状态语义：失败是「这一轮的事」，死是「这个人现在没了」。
 *
 * 这两条守的是同一个用户可见现象：报告编辑连续超时后，面板上挂着红色 ×，
 * 既不能派活（canTakeUserInput 见 dead 就拒），重启也擦不掉（hydrate 只改
 * running/stuck/waiting）。
 */
it("状态：一轮失败之后成员回 idle（不是 dead），失败原因留在 note 里", async () => {
	const { StewardRuntime: Runtime } = runtimeModule;
	const { paths, dir } = freshProject("fail-idle");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0);
	const runtime = new Runtime({ cwd: dir, deliverToBoss: () => {} });
	// 超时 / rack 报错都走这条：runTask 返回 failed，而不是抛。
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: "no settle within 900s" });
	// 生产路径上 begin() 由 talk()/insert() 打；这里直接调 executeTask，得自己先开这一轮。
	runtime.tracker.begin("w1", "t-fail");
	await runtime.executeTask("t-fail", "w1", "慢活", join(paths.reports, "t-fail.md"));
	const state = runtime.tracker.get("w1");
	expect(state?.state, `失败后应回 idle，实际 ${state?.state}`).toBe("idle");
	expect(/last task failed: no settle within 900s/.test(state?.note ?? ""), `失败原因应进 note，实际 ${state?.note}`).toBeTruthy();
	// 失败过的成员还能继续接活（以前 dead 会把用户的话退回 boss）。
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
	// 伪造「上一代进程死时留下的 ×」。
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
		// 累计已运行 ~225ms，明显超过 120ms 的单次空闲阈值，但因持续活动不应超时。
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
		// 1. 真正无活动超过空闲阈值 -> 判 idle 超时并主动 abort 后台会话。
		const idleOut = await pool.runTask("w1", "卡死任务", 70);
		expect(idleOut.status === "failed" && /no settle \(idle /.test(idleOut.error ?? ""), `应报 idle 超时：${JSON.stringify(idleOut)}`).toBeTruthy();
		expect(aborted.length === 1 && aborted[0] === "w1", `超时必须主动 abort 后台会话：${JSON.stringify(aborted)}`).toBeTruthy();

		// 2. 持续活动但超过 maxTaskDurationMs 硬上限 -> 判 max duration 超时并 abort。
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

		// 3. taskTimeoutMs=0 关闭空闲超时，配置解析也支持 0 与 maxTaskDurationMs。
		const cfg = pickConfig({ taskTimeoutMs: 0, maxTaskDurationMs: 3_600_000 }, "config.json");
		expect(cfg.taskTimeoutMs === 0 && cfg.maxTaskDurationMs === 3_600_000, `配置应支持 0 与 maxTaskDurationMs：${JSON.stringify(cfg)}`).toBeTruthy();
		const quietTask = pool.runTask("w1", "关闭空闲超时", 0);
		await new Promise((resolve) => setTimeout(resolve, 90));
		emit({ kind: "settled", id: lastPromptId, text: "慢但完成了" });
		const quietOut = await quietTask;
		expect(quietOut.status === "done" && quietOut.text === "慢但完成了", `taskTimeoutMs=0 不应触发空闲超时：${JSON.stringify(quietOut)}`).toBeTruthy();

		// 4. safeStatusNote 放行新旧超时摘要。
		expect(safeStatusNote("last task failed: no settle (idle 900s)"), "应放行 idle 超时摘要").toBe("last task failed: no settle (idle 900s)");
		expect(safeStatusNote("last task failed: no settle (max duration 3600s)"), "应放行总时长上限摘要").toBe("last task failed: no settle (max duration 3600s)");
		expect(safeStatusNote("last task failed: no settle within 900s"), "应兼容旧格式摘要").toBe("last task failed: no settle within 900s");
	} finally {
		pool.shutdown();
	}
});

it("超时现场：abort 前抓拍卡住的工具与脱敏命令，失败回执、报告与下轮派单自动附带现场且按代次仅消费一次", async () => {
	const { RackPool, formatTimeoutDiagnostic, redactCommandSecrets } = hostModule;
	

	// 1) 密钥脱敏保留测试路径与常规环境变量，遮蔽敏感令牌/密码/URL 凭据。
	const redacted = redactCommandSecrets(
		"export API_TOKEN=sk-secret-999 PASSWORD='abc 123' STEWARD_UNIT_BUILD=/tmp/b26 && curl -H 'Authorization: Bearer eyJhbGci1234' https://alice:pass99@example.com/api && node scripts/unit.mjs worktree",
	);
	expect(!redacted.includes("sk-secret-999") && !redacted.includes("abc 123") && !redacted.includes("eyJhbGci1234") && !redacted.includes("pass99"), `密钥/密码/令牌必须脱敏：${redacted}`).toBeTruthy();
	expect(redacted.includes("STEWARD_UNIT_BUILD=/tmp/b26") && redacted.includes("node scripts/unit.mjs worktree"), `普通路径与测试环境变量应保留：${redacted}`).toBeTruthy();

	// 2) RackPool 在 abort() 清空状态前先抓拍正在执行的工具与命令摘要（剥离 worktree pnpm env 前缀）。
	const { dir: poolDir } = freshProject("timeout-diag-pool");
	const pool = new RackPool({ cwd: poolDir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	pool.abort = async () => {
		// 模拟真实 abort 立刻触发 tool_end + settled 清空运行中状态。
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

		// 工具结束后才无活动超时：应标 toolActive=false 并提示「最后执行的工具为」。
		const p2 = pool.runTask("w1", "工具后挂起", 80);
		setTimeout(() => {
			emit({ kind: "tool_start", tool: "read", args: { path: "src/workflow/worktree.ts" } });
			emit({ kind: "tool_end", tool: "read" });
		}, 10);
		const out2 = await p2;
		expect(out2.timeoutContext?.toolActive === false && out2.timeoutContext.toolName === "read", `工具结束后超时应标 toolActive=false：${JSON.stringify(out2.timeoutContext)}`).toBeTruthy();
		expect(formatTimeoutDiagnostic(requireOne(out2.timeoutContext, "out2.timeoutContext")).includes("Timeout scene: last executed tool was read: src/workflow/worktree.ts"), "工具后挂起文案不符").toBeTruthy();

		// 从未调用工具就超时：明确说明未在执行工具。
		const out3 = await pool.runTask("w1", "纯等待超时", 60);
		expect(out3.timeoutContext && out3.timeoutContext.toolName === undefined, `无工具超时不应伪造工具名：${JSON.stringify(out3.timeoutContext)}`).toBeTruthy();
		expect(formatTimeoutDiagnostic(requireOne(out3.timeoutContext, "out3.timeoutContext")).includes("Timeout scene: no tool was running"), "无工具超时文案不符").toBeTruthy();
	} finally {
		pool.shutdown();
	}

	// 3) StewardRuntime 端到端：失败回执、报告与下轮续跑提示都带超时现场，消费一次即清且跨代次不串。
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

		// 第 1 单超时失败：回执和报告都应带上卡住的命令现场，status.json 仍遵守 M13 不泄裸命令。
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

		// 第 2 单续跑给同一成员：提示词自动附带上一轮超时现场，防止傻傻重跑同一死锁命令。
		const t2 = await runtime.createTask("w1", "收口上一轮 WIP");
		expect(t2.taskId, `第 2 单应派活成功：${JSON.stringify(t2)}`).toBeTruthy();
		await runtime.settlePending();
		expect(capturedPrompts[1]?.includes("[Previous-round timeout]") &&
				capturedPrompts[1]?.includes(t1.taskId) &&
				capturedPrompts[1]?.includes("node scripts/unit.mjs worktree --skip-build"), `续跑第 2 单必须自动附上上一轮超时现场：${capturedPrompts[1]}`).toBeTruthy();

		// 第 3 单（前单已正常完成）：超时提醒仅消费一次，不再污染后续轮次。
		const t3 = await runtime.createTask("w1", "正常新任务");
		expect(t3.taskId, `第 3 单应派活成功：${JSON.stringify(t3)}`).toBeTruthy();
		await runtime.settlePending();
		expect(!capturedPrompts[2]?.includes("[Previous-round timeout]"), `超时现场消费一次后不应重复注入：${capturedPrompts[2]}`).toBeTruthy();

		// 第 4 单再次超时后换代次（模拟解雇重聘 generation+1）：新人不得继承旧代次的超时现场。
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
 * 会话内新入册的成员**不进**本地状态表，面板重复渲染也不得反复读 status 文件。
 *
 * 现象：`hydrate()` 只在 `start()` 跑一次，`fire()` 又走 `drop()` 把条目删干净，于是会话中
 * 新招/召回/被另一个前台写进花名册的人没有内存条目 → `get()` 每帧回落 `getStatus()`
 * 读 `status/<name>.json`（实测本进程 `hire()` 后渲染 100 帧就是 100 次盘读）。
 *
 * 修法：`get()` 回落分支改读一份按状态文件签名失效的**远端展示快照**，与本地 `states`
 * 严格隔开（不进表、不参与 tick、不落盘），`markAlive()`/`ensureIdle()` 原语义不动。
 * 这里用**真实入口**（`start()` → `hire()`/外部写花名册 → `lines()`/面板 `render()`）
 * 统计该成员状态文件的读次数，并核对展示快照与本地生命周期的边界。
 */
it("状态：会话内新入册的空闲成员不进本地表，面板重复渲染不再读 status 文件", async () => {
	const { paths, dir } = freshProject("hire-status-cache");
	// 启动前就有一位在岗成员：他的条目由 `hydrate()` 建好，用作对照组。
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
		// 本进程入册不改 `markAlive()` 的既有语义（有条目才动），这里只保证读盘被缓存挡住。
		expect(!runtime.tracker.all().some((s) => s.name === "fresh"), "入册不得凭空写本地条目（保留 markAlive 原语义）").toBeTruthy();

		const freshFile = statusFile(runtime.paths, "fresh");
		const oldFile = statusFile(runtime.paths, "old");
		// 首帧取一次快照（之后按文件签名失效，不再重读）。
		runtime.lines();
		const freshHits = await countReads(freshFile, () => {
			// 面板挂在每帧渲染链上：`lines()` + 真面板 `render()` 各跑 50 帧。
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
		// `markAlive()` 原语义不改：本进程入册不写状态文件（没有条目就不落盘），
		// 但「文件还不存在」这一情形同样要缓存住，否则每帧一次空读。
		expect(!existsSync(freshFile), "保留原语义：本进程入册不凭空落盘").toBeTruthy();
		const row = runtime.lines().find((r) => r.name === "fresh");
		expect(row?.state, `面板行应为 idle，实际 ${JSON.stringify(row)}`).toBe("idle");
		expect(runtime.lines().find((r) => r.name === "fresh")?.codename, "面板行必须来自当前花名册").toBe("小柯");

		// ---- 重聘代次：暂离后重招同名第 2 代，仍须立即入表、且不继承上一代痕迹 ----
		const fired = await runtime.fire(["fresh"]);
		expect(fired.ok, `暂离应成功：${JSON.stringify(fired)}`).toBeTruthy();
		const rehired = await hireApproved(runtime, [{ name: "fresh", codename: "小柯", role: "worker", department: "复核" }]);
		expect(rehired.ok, `重招应成功：${JSON.stringify(rehired)}`).toBeTruthy();
		expect((runtime.team.members.fresh?.generation ?? 0), "重招应是第 2 代").toBe(2);
		const rehiredRow = runtime.lines().find((r) => r.name === "fresh");
		expect(rehiredRow?.state, `重招成员应立即入表并显示 idle，实际 ${JSON.stringify(rehiredRow)}`).toBe("idle");

		// ---- 另一个前台正在带他跑：盘上 running 不得被我们改写成 idle ----
		setStatus(runtime.paths, { name: "fresh", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now(), currentTool: "bash" });
		runtime.tracker.drop("fresh");
		runtime.tracker.markAlive("fresh");
		const adopted = runtime.lines().find((r) => r.name === "fresh");
		expect(adopted?.state, `盘上正在跑的实时状态不得被改写为 idle，实际 ${JSON.stringify(adopted)}`).toBe("running");
		expect(adopted?.currentTool, `读入的盘上状态仍须脱敏（不得带 currentTool），实际 ${JSON.stringify(adopted)}`).toBe(undefined);

		// ---- 另一个前台在会话中入册：只改磁盘、不动本进程内存 ----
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
		// 展示缓存不得进本地状态表：进表就会被 tick 当成自己带的活在跑。
		expect(!runtime.tracker.all().some((s) => s.name === "outside"), "远端展示快照不得混进本地状态表").toBeTruthy();

		// ---- 回归1：外部成员先 idle，随后盘上变 running，面板必须跟上 ----
		setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now(), currentTool: "bash" });
		const busy = runtime.tracker.get("outside");
		expect(busy?.state, `状态文件改成 running 后面板必须显示 running，实际 ${JSON.stringify(busy)}`).toBe("running");
		expect(busy?.currentTool, "远端展示快照仍须脱敏（不得带 currentTool 原文）").toBe(undefined);
		expect(busy?.currentToolName, "远端展示快照不得带工具参数细节").toBe(undefined);

		// ---- 回归2：外部快照偏旧、对方其实已续跑，tick 不得误告警、不得把共享状态写成 stuck ----
		const staleAt = Date.now() - 600_000;
		const stale = { name: "outside", state: "running", lastEventAt: staleAt, runStartedAt: staleAt - 100_000 };
		setStatus(runtime.paths, stale as unknown as MemberStatus);
		const viewed = runtime.tracker.get("outside");
		expect(viewed?.state, "前置：偏旧的快照也要按 running 展示").toBe("running");
		// 面板必须先看到文件里的**新**快照：展示缓存被本地状态表短路就会停在上一份。
		expect(viewed?.lastEventAt, `面板必须跟上状态文件的新内容，实际 ${viewed?.lastEventAt}`).toBe(staleAt);
		const stuck = runtime.tracker.tick(Date.now());
		expect(!stuck.some((one) => one.name === "outside"), `远端快照不得被判卡死，实际 ${JSON.stringify(stuck)}`).toBeTruthy();
		const onDisk = getStatus(runtime.paths, "outside");
		expect(onDisk?.state, `远端展示缓存不得写回共享状态，实际 ${JSON.stringify(onDisk)}`).toBe("running");
		expect(onDisk?.lastEventAt, `远端展示缓存不得改共享状态时间戳，实际 ${onDisk?.lastEventAt}`).toBe(stale.lastEventAt);

		// ---- 回归3：瞬时读失败不得把自己永久钉成「看不见」 ----
		// 只靠 ino/mtime/size 三项做签名时，一次读失败会被一直复用：文件其实没变、内容也早就好了，
		// 面板却永远看不到这个人。这里用「同签名下的读失败」直接打靶：先让读取抛错，再让它恢复。
		const failReads = (on: boolean) => {
			fsFaults.beforeRead = on
				? (path) => {
						if (path === outsideFile) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
					}
				: null;
		};
		// 清掉已有快照，模拟「这一刻第一次读到这个文件」。
		runtime.tracker.drop("outside");
		try {
			failReads(true);
			// 文件与签名都没变，只是这一刻读不出来：必须回落到无条目，且不抛错。
			expect(runtime.tracker.get("outside"), "读不出状态文件时应回落到无条目，而不是抛错").toBe(undefined);
		} finally {
			failReads(false);
		}
		// 签名未变（inode/mtime/size 全都没动）、读取已恢复：必须立刻重新读到 running。
		expect(runtime.tracker.get("outside")?.state, `读取恢复后必须重新显示 running，实际 ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe("running");
		// 权限位变化同样是「只改 mode、不动 inode/mtime/size」的故障：
		// 此时手上已有 running 快照，签名不含 mode 就会一直拿它当「没变」继续展示。
		if (typeof process.getuid !== "function" || process.getuid() !== 0) {
			chmodSync(outsideFile, 0o000);
			try {
				expect(runtime.tracker.get("outside"), "权限被收回时必须停止展示那份陈旧快照").toBe(undefined);
			} finally {
				chmodSync(outsideFile, 0o600);
			}
			expect(runtime.tracker.get("outside")?.state, "权限恢复后必须重新读到 running").toBe("running");
		}

		// ---- 回归4：stat 先见 ENOENT、随后别的前台发布内容（读成功）不得污染负缓存 ----
		// 交错细节：这一刻 stat 报「文件不在」，同一刻 `getStatus()` 却读到了 running。
		// 若把这份 running 记到 `missing` 键上，等文件真被删掉后签名仍是 missing，
		// 面板就会永远显示一个已经不存在的 running。
		{
			// 先把文件与内容准备好，再装 stat 假件，只覆盖这一次 `get()`。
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
				// 文件其实在、内容也是 running：不能因为一次 ENOENT 就把人弄丢。
				expect(runtime.tracker.get("outside")?.state, "stat 见 ENOENT 但读到内容时必须照常展示").toBe("running");
			} finally {
				fsFaults.statFault = null;
			}
		}
		// ---- 回归5：stat 报非 ENOENT 的错误（如 EACCES）不得当成「文件不存在」负缓存 ----
		// 一次瞬时 stat 故障不该把成员永久钉成看不见：文件还在、权限恢复后必须重新显示。
		setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
		runtime.tracker.drop("outside");
		{
			fsFaults.statFault = (path) => (path === outsideFile ? "EACCES" : undefined);
			try {
				// 内容本身读得到：照常展示，但「签名不可信」不得被缓存成任何持久判定。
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

		// ---- 回归6：读到旧 inode 内容后、读后 stat 前被原子替换为新 inode ----
		// 发版顺序是 A(读前 stat) → read 返回 A 的内容 → B 原子落位 → 读后 stat 见到 B。
		// 只校「读后文件仍在」就会把 A 的内容记到 B 的键上，此后 B 不再变就一直显示 A 的陈旧内容。
		{
			setStatus(runtime.paths, { name: "outside", state: "idle", lastEventAt: Date.now() });
			runtime.tracker.drop("outside");
			let replaced = false;
			fsFaults.afterRead = (path) => {
				if (path === outsideFile && !replaced) {
					replaced = true;
					// 读已返回旧内容，此刻别的前台把 B 原子落位（新 inode）。
					// 走真实的原子发布路径（临时文件 + rename，换新 inode）。
					setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
				}
			};
			let firstRead;
			try {
				firstRead = runtime.tracker.get("outside");
			} finally {
				fsFaults.afterRead = null;
			}
			// 本次读取返回的是 A 的内容（旧 inode 的那份 idle），这是允许的：调用方只看当次真实读到的。
			expect(firstRead?.state, `A→B 交错当次应返回 A 的 idle，实际 ${JSON.stringify(firstRead)}`).toBe("idle");
			// 但绝不能把它缓存成 B 的内容：下一个 get 必须看到 B。
			expect(replaced, "前置：读取期间必须真的发生 A→B 替换").toBeTruthy();
			const seen = runtime.tracker.get("outside");
			expect(seen?.state, `A→B 交错后不得把旧内容缓存到新签名上，下一个 get 必须看到 B 的 running，实际 ${JSON.stringify(seen)}`).toBe("running");
		}

		// 现在文件被真删掉：面板必须立刻停止显示那个 running（不能复用被污染的快照）。
		rmSync(outsideFile);
		expect(runtime.tracker.get("outside"), `文件删除后不得继续显示旧的 running，实际 ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe(undefined);

		// ---- 真缺文件的负缓存仍要热命中（见开头 `fresh` 没有状态文件时的 100 帧 0 读） ----
		// ---- 外部状态再变（对方收工回 idle），面板同样必须跟上 ----
		setStatus(runtime.paths, { name: "outside", state: "idle", lastEventAt: Date.now() });
		expect(runtime.tracker.get("outside")?.state, `状态文件回 idle 后面板必须显示 idle，实际 ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe("idle");

		// ---- 本进程真的开始带他跑之后，才轮到本地生命周期管他 ----
		runtime.tracker.begin("outside");
		expect(runtime.tracker.all().some((s) => s.name === "outside"), "本进程接手后必须进本地状态表").toBeTruthy();
		const afterOwn = runtime.tracker.tick(Date.now());
		expect(!afterOwn.some((one) => one.name === "outside"), "刚接手的人此刻不该被判卡死").toBeTruthy();

		// ---- 已有条目绝不被覆盖：最近输出与当前状态都要留着 ----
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
	// 让 w1 处于运行态并把起始时间拨早 2 秒
	const st = runtime.tracker.begin("w1", "t-run");
	st.runStartedAt = Date.now() - 2_000;
	runtime.stop();

	const afterStop = loadTeam(paths);
	expect((afterStop.members.w1?.totalActiveMs ?? 0), `stop() 应在 closing 置位前结算并落盘 totalActiveMs，实际 ${afterStop.members.w1?.totalActiveMs}`).toBeGreaterThanOrEqual(1_500);

	// 跨代校验：若磁盘上 w1 已被换代为 generation=2（totalActiveMs=0），旧代 generation=1 的延迟持久化不得污染新代。
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const diskTeam = loadTeam(paths);
		requireOne(diskTeam.members.w1, "members.w1").generation = 2;
		requireOne(diskTeam.members.w1, "members.w1").totalActiveMs = 0;
		saveTeam(paths, diskTeam);
		// runtime2 内存里仍是 generation=1：尝试持久化旧代高时长必须被 generation 守卫拦截。
		const st2 = runtime2.tracker.begin("w1", "t-stale");
		st2.runStartedAt = Date.now() - 5_000;
		runtime2.tracker.flushActiveDurations();
		const diskAfter = loadTeam(paths);
		expect((diskAfter.members.w1?.totalActiveMs ?? 0), `旧代 generation=1 不得污染新代 generation=2 的 totalActiveMs，实际 ${diskAfter.members.w1?.totalActiveMs}`).toBe(0);
	} finally {
		runtime2.stop();
	}
});

// closing 期结单（验收 done / 取消 cancelled）不得对外回「已结单/已持久化」：
// TaskStore 的 closing 分支只改内存不落盘，若照常返回成功，重启后任务复活、报告/历史与账本撕开。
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
			// 派活永不落定：工单停在 pending/active，可直接走 finish_task。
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
			// 进入退出窗口（等价 stop() 置位）：此后任何状态都不该再落盘。
			(rt as unknown as { closing: boolean }).closing = true;
			const result = await rt.finishTask("boss", task.taskId, { outcome, summary: "退出窗口结单" });
			console.log(`[closing-finish ${outcome}] ok=${result.ok} ledger=${JSON.stringify(ledgerRows())} report=${existsSync(task.reportPath)} reports=${JSON.stringify(reports())}`);
			expect(!result.ok, `closing 期结单不得对外回成功（账本没落盘）：${JSON.stringify(result)}`).toBeTruthy();
			expect(result.message.includes("shutting down") || result.message.includes("not written"), `回执要明说退出期未落盘：${result.message}`).toBeTruthy();
			expect(ledgerRows().includes(task.taskId), `closing 期结单不得改变盘上账本：${JSON.stringify(ledgerRows())}`).toBeTruthy();
			expect(!existsSync(task.reportPath), `closing 期结单不得落盘终版报告：${task.reportPath}`).toBeTruthy();
			expect(JSON.stringify(reports()), `closing 期结单不得在报告目录留残留：${JSON.stringify(beforeReports)} → ${JSON.stringify(reports())}`).toBe(JSON.stringify(beforeReports));
			// 重启等价：新 runtime 读到同一账本，任务仍在（不得假结单蒸发）。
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

// ---------------------------------------------------------------- 启动目录降级
it("startup-dirs：status/reports 被普通文件占用时构造期通过 onWarning 报路径与原因，正常目录不告警", () => {
	const { dir, paths } = freshProject("startup-dirs-");
	const normal: string[] = [];
	const clean = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => normal.push(message) });
	try {
		expect(normal.length, `正常目录不得在构造期告警：${JSON.stringify(normal)}`).toBe(0);
	} finally {
		clean.stop();
	}
	// 合成坏环境：把 status / reports 目录换成普通文件，模拟单项初始化失败。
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
	// 回调自己抛错只丢提示，不得让整个构造失败（否则一条坏回调就能把 steward 挡在门外）。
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
	// 先把初始化建好的空看板换成目录占位，模拟用户/别的东西把路径占错。
	rmSync(paths.board, { force: true });
	mkdirSync(paths.board, { recursive: true });
	const warned: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => warned.push(message) });
	try {
		expect(warned.length, `看板被目录占用必须报一条降级：${JSON.stringify(warned)}`).toBe(1);
		expect(warned[0]?.includes("shared board unusable") && warned[0]?.includes(paths.board) && warned[0]?.includes("directory"), `告警须同时带「共享黑板不可用」、真实路径与占用原因：${warned[0]}`).toBeTruthy();
		// 只降级：目录被占不影响启动与团队读取，占用目录本身也不得被清理。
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
	// 幂等：已脱敏文本再过一遍不得二次变形。
	const twice = renderReport({ ...base, reply: "", error: md.match(/error: .*$/m)?.[0] ?? err, outcome: { status: "failed", text: "", error: md.match(/error: .*$/m)?.[0] ?? err } });
	expect(twice.includes("[REDACTED]") && !twice.includes("[[REDACTED]]"), `二次脱敏应保持原样：${twice}`).toBeTruthy();
});
