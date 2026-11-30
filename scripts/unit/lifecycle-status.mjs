import {
	existsSync,
	readFileSync,
} from "node:fs";
import {
	join,
} from "node:path";
import {
	DEFAULT_CONFIG,
	StewardRuntime,
	assert,
	buildStewardState,
	check,
	freshProject,
	getStatus,
	hireMembers,
	hostModule,
	loadTeam,
	runStewardCommand,
	runtimeModule,
	saveTeam,
	setStatus,
	statusModule,
} from "./lib/context.mjs";

// ---- H4 / M2 / M3：终态与生命周期 ----
await check("H4：报告三态 —— failed 有 error、unknown 不写 done、done 才算完成", async () => {
	const { renderReport } = runtimeModule;
	assert(typeof renderReport === "function", "runtime 应导出 renderReport");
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
	assert(/- status: failed/.test(failed), "失败必须写 status: failed");
	assert(/error: boom/.test(failed), "失败要带 error 文本");
	assert(!/- status: done/.test(failed), "失败不能写成 done");
	assert(!/\(no text returned\)/.test(failed), "失败不能落成「没返回文本=成功」的旧兜底");

	const unknown = renderReport({ ...base, reply: "", outcome: { status: "unknown", text: "" } });
	assert(/- status: unknown/.test(unknown), "跑完但没正文应记 unknown");
	assert(!/- status: done/.test(unknown), "unknown 不能写成 done");

	const done = renderReport({ ...base, reply: "好了", outcome: { status: "done", text: "好了" } });
	assert(/- status: done/.test(done), "有正文才算 done");
	assert(/好了/.test(done), "done 要带上正文");
});

await check("H4：宿主把「超时 / 报错 / 没正文」翻成三种结局（不折叠成 done）", async () => {
	const { RackPool: Pool } = hostModule;
	assert(typeof Pool === "function", "host 应导出 RackPool");
	// 不真起进程：直接验 runTask 的判定逻辑（把 ensureMember 与 prompt 换掉）。
	const pool = Object.create(Pool.prototype);
	pool.ensureMember = async () => ({ name: "rack-1", send: async () => ({}) });
	pool.nextPromptId = () => "p1";
	pool.waiterRack = new Map();
	pool.promptWaiters = new Map();
	// ① 超时
	pool.waitPrompt = async () => ({ timedOut: true });
	let out = await pool.runTask("w1", "x");
	assert(out.status === "failed", `超时应判 failed，实际 ${out.status}`);
	assert(/no settle/.test(out.error ?? ""), "超时要说明原因");
	// ② rack 报错
	pool.waitPrompt = async () => ({ error: "model exploded" });
	out = await pool.runTask("w1", "x");
	assert(out.status === "failed" && out.error === "model exploded", "rack 报错要原样带出来");
	// ③ 跑完但没正文
	pool.waitPrompt = async () => ({ text: "   " });
	out = await pool.runTask("w1", "x");
	assert(out.status === "unknown", `没正文应判 unknown，实际 ${out.status}`);
	assert(out.text === "", "unknown 不带正文");
	// ④ 真有正文
	pool.waitPrompt = async () => ({ text: "做好了" });
	out = await pool.runTask("w1", "x");
	assert(out.status === "done" && out.text === "做好了", "有正文才算 done");
});

await check("M3：重启后遗留的 running 标成 interrupted，不再被判 stuck", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("interrupt");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0); // hireMembers 只改内存，落盘是调用方的事
	// 伪造「上一代进程留下的 running」。
	setStatus(paths, { name: "w1", state: "running", lastEventAt: Date.now() - 600_000, runStartedAt: Date.now() - 600_000, currentTool: "bash" });
	const tracker = new StatusTracker(
		paths,
		{ rackSize: 1, maxTeamSize: 30, growthApprovalThreshold: 0.3, absoluteApprovalThreshold: 8, stallTimeoutMs: 60_000, bossDelivery: "steer" },
		() => {},
		() => {},
	);
	tracker.hydrate();
	const state = tracker.all().find((s) => s.name === "w1");
	assert(state?.state === "interrupted", `遗留 running 应变 interrupted，实际 ${state?.state}`);
	assert((getStatus(paths, "w1")?.state ?? "") === "interrupted", "修正后的状态要写回磁盘");
	// 再跑一次 tick：interrupted 不该被判 stuck（M3 的验收点）。
	const stuck = tracker.tick(Date.now() + 10_000_000);
	assert(stuck.length === 0, `interrupted 不该被报 stuck，实际 ${stuck.map((s) => s.name).join(",")}`);
});

await check("卡死：慢网络下请求仍开着不算卡死，请求结束后的静默才判", () => {
	const { paths } = freshProject("stall-stream");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team);
	const warnings = [];
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, (status) => warnings.push(status));
	tracker.begin("w1", "t-slow");
	tracker.observe("w1", { kind: "request_start" });
	const start = tracker.get("w1").lastEventAt;
	// 模型请求还开着（刚发请求、首包还没到）：超过静默阈值也不算卡死。
	let stuck = tracker.tick(start + DEFAULT_CONFIG.stallTimeoutMs + 1);
	assert(stuck.length === 0 && warnings.length === 0, "请求还在开时不能报卡死");
	assert(tracker.get("w1").state === "running", "请求开着仍应显示运行中");
	tracker.observe("w1", { kind: "text_delta", text: "先想一想。" });
	// 请求结束后的真静默才交给静默时钟。
	tracker.observe("w1", { kind: "request_end" });
	const done = tracker.get("w1").lastEventAt;
	stuck = tracker.tick(done + DEFAULT_CONFIG.stallTimeoutMs + 1);
	assert(stuck.length === 1 && warnings.length === 1, "请求结束后的静默应判卡死并告警");
	assert(tracker.get("w1").state === "stuck", "判卡死后状态应为 stuck");
});

await check("tracker：后台会话结算前一直显示在工作", () => {
	const { paths } = freshProject("background-running");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1", "t-previous");
	tracker.finish("w1");
	tracker.observe("w1", { kind: "agent_start" });
	assert(tracker.get("w1").state === "running", "无任务编号的后台会话启动时也要显示运行");
	tracker.observe("w1", { kind: "text_delta", text: "收到回执" });
	tracker.observe("w1", { kind: "agent_end" });
	tracker.observe("w1", { kind: "settled", id: "earlier-prompt" });
	tracker.finish("w1");
	assert(tracker.get("w1").state === "running", "单条任务结束不该覆盖仍在运行的会话");
	tracker.observe("w1", { kind: "settled" });
	assert(tracker.get("w1").state === "idle", "整个会话结算后才显示空闲");
});

await check("M2：clear 取消在跑和排队的任务，等 rack 退出再清理", async () => {
	const { paths, dir } = freshProject("clear-running");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker" }]);
	saveTeam(paths, team);
	const receipts = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => receipts.push(text) });
	const lateReply = Promise.withResolvers();
	const allowExit = Promise.withResolvers();
	const launch = Promise.withResolvers();
	const tasks = [];
	let clear;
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
		const signal = await launch.promise;
		tasks.push(runtime.executeTask("t-queued", "w1", "排队的活", join(paths.reports, "t-queued.md")));
		clear = runStewardCommand("clear", {
			runtime,
			ctx: { cwd: dir, ui: { notify() {}, confirm: async () => true } },
			resetAll() {},
		});
		await new Promise((resolve) => setImmediate(resolve));
		assert(stopping && signal.aborted && runtime.isClosing, "clear 应立即取消任务并开始停 rack");
		assert(existsSync(paths.root), "rack 尚未退出时必须保留状态目录");
		let refused = false;
		try {
			await runtime.talk("w1", "关闸后不许再派");
		} catch (error) {
			refused = /正在清理/.test(error.message);
		}
		assert(refused, "清理期间不再接活");
		allowExit.resolve();
		await clear;
		assert(!existsSync(paths.root), "rack 退出后应清除状态");
		let exited = false;
		try { process.kill(pid, 0); } catch (error) { exited = error.code === "ESRCH"; }
		assert(exited, "clear 返回时真实 rack 必须已经退出");
		lateReply.resolve();
		await Promise.all(tasks);
		assert(launches === 1 && receipts.length === 0 && !existsSync(paths.root), "排队任务和迟到的答复都不能重建目录或投递回执");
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
await check("状态：一轮失败之后成员回 idle（不是 dead），失败原因留在 note 里", async () => {
	const { StewardRuntime: Runtime } = runtimeModule;
	const { paths, dir } = freshProject("fail-idle");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0);
	const runtime = new Runtime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	// 超时 / rack 报错都走这条：runTask 返回 failed，而不是抛。
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: "no settle within 900s" });
	// 生产路径上 begin() 由 talk()/insert() 打；这里直接调 executeTask，得自己先开这一轮。
	runtime.tracker.begin("w1", "t-fail");
	await runtime.executeTask("t-fail", "w1", "慢活", join(paths.reports, "t-fail.md"));
	const state = runtime.tracker.get("w1");
	assert(state?.state === "idle", `失败后应回 idle，实际 ${state?.state}`);
	assert(/last task failed: no settle within 900s/.test(state?.note ?? ""), `失败原因应进 note，实际 ${state?.note}`);
	// 失败过的成员还能继续接活（以前 dead 会把用户的话退回 boss）。
	runtime.focusOn("w1");
	assert(runtime.canTakeUserInput(), "失败过的成员应能继续接活（dead 才该拒）");

	const diagnostic = "raw diagnostic from the rack";
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: diagnostic });
	await runtime.executeTask("t-other-fail", "w1", "另一单", join(paths.reports, "t-other-fail.md"));
	assert(!getStatus(paths, "w1")?.note?.includes(diagnostic), "原始错误正文不能写进状态文件");
	assert(!runtime.tracker.get("w1")?.note?.includes(diagnostic), "面板状态只能保留安全的失败摘要");
	assert(readFileSync(join(paths.reports, "t-other-fail.md"), "utf8").includes(diagnostic), "报告仍保留诊断细节");
	const legacyStatus = { ...runtime.tracker.get("w1"), note: diagnostic };
	assert(!buildStewardState({ team: team0, statuses: [legacyStatus] })?.state.includes(diagnostic), "旧状态的原文也不能进入 boss 状态块");
	runtime.stop();
});

await check("状态：重启后遗留的 dead 归成 interrupted，不会一直挂着 ×", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("dead-hydrate");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复" }]);
	saveTeam(paths, team0);
	// 伪造「上一代进程死时留下的 ×」。
	setStatus(paths, { name: "w1", state: "dead", lastEventAt: Date.now() - 600_000, note: "rack rack-1 exited (code=null, signal=SIGKILL)" });
	const tracker = new StatusTracker(
		paths,
		{ rackSize: 1, maxTeamSize: 30, growthApprovalThreshold: 0.3, absoluteApprovalThreshold: 8, stallTimeoutMs: 60_000, bossDelivery: "steer" },
		() => {},
		() => {},
	);
	tracker.hydrate();
	const state = tracker.all().find((s) => s.name === "w1");
	assert(state?.state === "interrupted", `遗留 dead 应变 interrupted，实际 ${state?.state}`);
	assert((getStatus(paths, "w1")?.state ?? "") === "interrupted", "修正后的状态要写回磁盘");
});

await check("超时续期：成员持续产生事件会刷新无活动计时，不因超过 taskTimeoutMs 被误杀", async () => {
	const { RackPool } = hostModule;
	const { dir } = freshProject("timeout-renew");
	const pool = new RackPool({ cwd: dir, rackSize: 4 });
	const rack = pool.rackFor("w1");
	const emit = (event) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	let lastPromptId = "";
	pool.ensureMember = async () => rack;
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
		assert(outcome.status === "done" && outcome.text === "长任务圆满完成", `持续活动时不应被误杀：${JSON.stringify(outcome)}`);
	} finally {
		pool.shutdown();
	}
});

await check("超时兜底：无活动或超过 maxTaskDurationMs 时判失败并主动 abort 后台会话，taskTimeoutMs=0 可关闭空闲超时", async () => {
	const { RackPool } = hostModule;
	const { safeStatusNote } = statusModule;
	const { load } = await import("./lib/context.mjs");
	const { pickConfig } = await load("project/config.js");
	const { dir } = freshProject("timeout-abort");
	const pool = new RackPool({ cwd: dir, rackSize: 4 });
	const rack = pool.rackFor("w1");
	const emit = (event) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	const aborted = [];
	let lastPromptId = "";
	pool.ensureMember = async () => rack;
	pool.abort = async (name) => { aborted.push(name); };
	rack.send = async (cmd) => {
		if (cmd.type === "prompt") lastPromptId = String(cmd.promptId ?? "");
		return { queued: true };
	};
	try {
		// 1. 真正无活动超过空闲阈值 -> 判 idle 超时并主动 abort 后台会话。
		const idleOut = await pool.runTask("w1", "卡死任务", 70);
		assert(idleOut.status === "failed" && /no settle \(idle /.test(idleOut.error ?? ""), `应报 idle 超时：${JSON.stringify(idleOut)}`);
		assert(aborted.length === 1 && aborted[0] === "w1", `超时必须主动 abort 后台会话：${JSON.stringify(aborted)}`);

		// 2. 持续活动但超过 maxTaskDurationMs 硬上限 -> 判 max duration 超时并 abort。
		const cappedTask = pool.runTask("w1", "无限循环任务", 120, undefined, 150);
		const ticker = setInterval(() => emit({ kind: "text_delta", text: "loop" }), 35);
		let cappedOut;
		try {
			cappedOut = await cappedTask;
		} finally {
			clearInterval(ticker);
		}
		assert(cappedOut.status === "failed" && /no settle \(max duration /.test(cappedOut.error ?? ""), `应触发总时长上限：${JSON.stringify(cappedOut)}`);
		assert(aborted.length === 2, "超过总时长上限同样应 abort 后台会话");

		// 3. taskTimeoutMs=0 关闭空闲超时，配置解析也支持 0 与 maxTaskDurationMs。
		const cfg = pickConfig({ taskTimeoutMs: 0, maxTaskDurationMs: 3_600_000 }, "config.json");
		assert(cfg.taskTimeoutMs === 0 && cfg.maxTaskDurationMs === 3_600_000, `配置应支持 0 与 maxTaskDurationMs：${JSON.stringify(cfg)}`);
		const quietTask = pool.runTask("w1", "关闭空闲超时", 0);
		await new Promise((resolve) => setTimeout(resolve, 90));
		emit({ kind: "settled", id: lastPromptId, text: "慢但完成了" });
		const quietOut = await quietTask;
		assert(quietOut.status === "done" && quietOut.text === "慢但完成了", `taskTimeoutMs=0 不应触发空闲超时：${JSON.stringify(quietOut)}`);

		// 4. safeStatusNote 放行新旧超时摘要。
		assert(safeStatusNote("last task failed: no settle (idle 900s)") === "last task failed: no settle (idle 900s)", "应放行 idle 超时摘要");
		assert(safeStatusNote("last task failed: no settle (max duration 3600s)") === "last task failed: no settle (max duration 3600s)", "应放行总时长上限摘要");
		assert(safeStatusNote("last task failed: no settle within 900s") === "last task failed: no settle within 900s", "应兼容旧格式摘要");
	} finally {
		pool.shutdown();
	}
});
