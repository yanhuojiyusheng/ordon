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

await check("超时现场：abort 前抓拍卡住的工具与脱敏命令，失败回执、报告与下轮派单自动附带现场且按代次仅消费一次", async () => {
	const { RackPool, formatTimeoutDiagnostic, redactCommandSecrets } = hostModule;
	const { hireApproved } = await import("./lib/context.mjs");

	// 1) 密钥脱敏保留测试路径与常规环境变量，遮蔽敏感令牌/密码/URL 凭据。
	const redacted = redactCommandSecrets(
		"export API_TOKEN=sk-secret-999 PASSWORD='abc 123' STEWARD_UNIT_BUILD=/tmp/b26 && curl -H 'Authorization: Bearer eyJhbGci1234' https://alice:pass99@example.com/api && node scripts/unit.mjs worktree",
	);
	assert(!redacted.includes("sk-secret-999") && !redacted.includes("abc 123") && !redacted.includes("eyJhbGci1234") && !redacted.includes("pass99"), `密钥/密码/令牌必须脱敏：${redacted}`);
	assert(redacted.includes("STEWARD_UNIT_BUILD=/tmp/b26") && redacted.includes("node scripts/unit.mjs worktree"), `普通路径与测试环境变量应保留：${redacted}`);

	// 2) RackPool 在 abort() 清空状态前先抓拍正在执行的工具与命令摘要（剥离 worktree pnpm env 前缀）。
	const { dir: poolDir } = freshProject("timeout-diag-pool");
	const pool = new RackPool({ cwd: poolDir, rackSize: 4 });
	const rack = pool.rackFor("w1");
	const emit = (event) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	pool.ensureMember = async () => rack;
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
		assert(out1.status === "failed" && /no settle \(idle /.test(out1.error ?? ""), `应报 idle 超时：${JSON.stringify(out1)}`);
		assert(out1.timeoutContext?.toolName === "bash" && out1.timeoutContext.toolActive === true, `超时前应抓到运行中工具：${JSON.stringify(out1.timeoutContext)}`);
		const summary1 = out1.timeoutContext.toolSummary ?? "";
		assert(
			summary1.includes("node scripts/unit.mjs worktree --skip-build") &&
				!summary1.includes("sk-secret-888") &&
				!summary1.includes("pnpm_config_verify_deps_before_run") &&
				summary1.includes("[REDACTED]"),
			`命令摘要应保留真实命令、剥离注入前缀并遮蔽密钥：${summary1}`,
		);
		const line1 = formatTimeoutDiagnostic(out1.timeoutContext);
		assert(line1.includes("超时现场：卡在 bash:") && line1.includes("勿原样重跑同一命令"), `运行中工具诊断文案不符：${line1}`);

		// 工具结束后才无活动超时：应标 toolActive=false 并提示「最后执行的工具为」。
		const p2 = pool.runTask("w1", "工具后挂起", 80);
		setTimeout(() => {
			emit({ kind: "tool_start", tool: "read", args: { path: "src/workflow/worktree.ts" } });
			emit({ kind: "tool_end", tool: "read" });
		}, 10);
		const out2 = await p2;
		assert(out2.timeoutContext?.toolActive === false && out2.timeoutContext.toolName === "read", `工具结束后超时应标 toolActive=false：${JSON.stringify(out2.timeoutContext)}`);
		assert(formatTimeoutDiagnostic(out2.timeoutContext).includes("最后执行的工具为 read: src/workflow/worktree.ts"), "工具后挂起文案不符");

		// 从未调用工具就超时：明确说明未在执行工具。
		const out3 = await pool.runTask("w1", "纯等待超时", 60);
		assert(out3.timeoutContext && out3.timeoutContext.toolName === undefined, `无工具超时不应伪造工具名：${JSON.stringify(out3.timeoutContext)}`);
		assert(formatTimeoutDiagnostic(out3.timeoutContext).includes("当时未在执行工具"), "无工具超时文案不符");
	} finally {
		pool.shutdown();
	}

	// 3) StewardRuntime 端到端：失败回执、报告与下轮续跑提示都带超时现场，消费一次即清且跨代次不串。
	const { dir } = freshProject("timeout-diag-rt");
	const delivered = [];
	const capturedPrompts = [];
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
		assert(t1.taskId, `第 1 单应派活成功：${JSON.stringify(t1)}`);
		await runtime.settlePending();
		const receipt1 = delivered.find((msg) => msg.includes(t1.taskId)) ?? "";
		assert(
			receipt1.includes(`[task ${t1.taskId} failed] no settle (idle 900s)`) &&
				receipt1.includes("超时现场：卡在 bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build"),
			`失败回执必须带上超时现场：${receipt1}`,
		);
		const report1 = readFileSync(join(dir, ".pi/steward/reports", `${t1.taskId}.md`), "utf8");
		assert(
			report1.includes("error: no settle (idle 900s)") &&
				report1.includes("超时现场：卡在 bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build"),
			`任务报告必须记录超时现场：${report1}`,
		);
		const diskStatus = getStatus(runtime.paths, "w1");
		assert(diskStatus?.note === "last task failed: no settle (idle 900s)" && !diskStatus.currentTool, `落盘 status.json 仍应遵守 M13 脱敏：${JSON.stringify(diskStatus)}`);

		// 第 2 单续跑给同一成员：提示词自动附带上一轮超时现场，防止傻傻重跑同一死锁命令。
		const t2 = await runtime.createTask("w1", "收口上一轮 WIP");
		assert(t2.taskId, `第 2 单应派活成功：${JSON.stringify(t2)}`);
		await runtime.settlePending();
		assert(
			capturedPrompts[1]?.includes("[上一轮超时现场]") &&
				capturedPrompts[1]?.includes(t1.taskId) &&
				capturedPrompts[1]?.includes("node scripts/unit.mjs worktree --skip-build"),
			`续跑第 2 单必须自动附上上一轮超时现场：${capturedPrompts[1]}`,
		);

		// 第 3 单（前单已正常完成）：超时提醒仅消费一次，不再污染后续轮次。
		const t3 = await runtime.createTask("w1", "正常新任务");
		assert(t3.taskId, `第 3 单应派活成功：${JSON.stringify(t3)}`);
		await runtime.settlePending();
		assert(!capturedPrompts[2]?.includes("[上一轮超时现场]"), `超时现场消费一次后不应重复注入：${capturedPrompts[2]}`);

		// 第 4 单再次超时后换代次（模拟解雇重聘 generation+1）：新人不得继承旧代次的超时现场。
		const t4 = await runtime.createTask("w1", "再次超时");
		assert(t4.taskId, `第 4 单应派活成功：${JSON.stringify(t4)}`);
		await runtime.settlePending();
		runtime.team.members.w1.generation = (runtime.team.members.w1.generation ?? 1) + 1;
		saveTeam(runtime.paths, runtime.team);
		const t5 = await runtime.createTask("w1", "新代次首单");
		assert(t5.taskId, `第 5 单应派活成功：${JSON.stringify(t5)}`);
		await runtime.settlePending();
		assert(!capturedPrompts[4]?.includes("[上一轮超时现场]"), `新代次成员不应继承旧代次的超时现场：${capturedPrompts[4]}`);
	} finally {
		await runtime.stop();
	}
});
