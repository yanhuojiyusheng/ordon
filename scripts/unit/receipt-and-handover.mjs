import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	alignDepartments,
	assert,
	check,
	ensureDirs,
	handoverModule,
	hireApproved,
	hireMembers,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

// ---------------------------------------------------------------- 逐级回执：谁派的活先回给谁
await check("回执路由：manager 派的回 manager，boss 派的回 boss，派活人没了退回 boss", () => {
	const { replyRoute } = runtimeModule;
	const team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "docs", manager: "m1" }],
		members: {
			m1: { name: "m1", codename: "阿管", role: "manager", department: "docs" },
			w1: { name: "w1", codename: "阿一", role: "worker", department: "docs" },
		},
	};
	// boss 直接派的：没记派活人 / 明确记 boss。
	assert(replyRoute({ target: "w1", text: "a" }, team) === "boss", "没记派活人时应回 boss");
	assert(replyRoute({ target: "w1", text: "a", assigner: "boss" }, team) === "boss", "boss 派的应回 boss");
	// manager 派的：回 manager（name，不是代号）。
	assert(replyRoute({ target: "w1", text: "a", assigner: "m1" }, team) === "m1", "manager 派的应回给该 manager");
	// 派活人中途被开除：不留悬空回执。
	assert(replyRoute({ target: "w1", text: "a", assigner: "gone" }, team) === "boss", "派活人不在花名册时应退回 boss");
});

await check("回执路由：manager 派出的活完工后回执进主管会话，不进 boss 对话", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-route-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const toBoss = [];
	const toMember = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: (text) => toBoss.push(text),
		onChange: () => {},
	});
	const underway = Promise.withResolvers();
	const completion = Promise.withResolvers();
	runtime.pool.runTask = async (_name, text) => {
		underway.resolve(text);
		return completion.promise;
	};
	// 回执走 insert（followUp，会让空闲主管醒来汇总），不是只写不醒的 say。
	runtime.pool.insert = async (name, text) => {
		toMember.push({ name, text });
		return "";
	};
	// manager 派活（handleDelegate 会给 createTask 带上派活人）。
	const sent = [];
	const originalCreateTask = runtime.createTask.bind(runtime);
	runtime.createTask = async (target, text, assigner, source, brief) => {
		sent.push({ target, assigner });
		return originalCreateTask(target, text, assigner, source, brief);
	};
	await runtime.handleDelegate({ name: "m1", generation: 1 }, { kind: "delegate", requestId: "create_task-7", target: "w1", task: "改 README" });
	assert(sent.length === 1 && sent[0].assigner === "m1", `manager 派活应带上派活人 m1：${JSON.stringify(sent)}`);

	const prompt = await underway.promise;
	const { lastEventAt, taskId } = runtime.tracker.get("w1");
	const checkAt = lastEventAt + runtime.config.stallTimeoutMs + 1;
	try {
		assert(prompt.startsWith(`[from 阿管]\n新增任务 ${taskId}`), `主管派活用主管的代号作消息前缀：${prompt}`);
		assert(runtime.memberContextOf("w1").state.includes("改 README"), "成员状态块应带上主管派活原文");
		runtime.tracker.tick(checkAt);
		runtime.tracker.tick(checkAt + 5_000);
		const alerts = toMember.filter((r) => r.name === "m1" && r.text.includes("可能卡住") && r.text.includes(taskId));
		assert(alerts.length === 1, "卡住时应只发一条能唤醒派活主管的消息");
	} finally {
		completion.resolve({ status: "done", text: "改完了，diff 一行" });
		await runtime.settlePending();
	}
	assert(toBoss.length === 0, `manager 派的活不该直报 boss：${JSON.stringify(toBoss)}`);
	const receipt = toMember.find((r) => r.name === "m1" && r.text.startsWith("[reply from 阿一]"));
	assert(receipt, `回执应进主管会话：${JSON.stringify(toMember)}`);
	assert(/汇总后上报 boss/.test(receipt.text), "回执头行要提醒主管汇总上报；不越过它");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("回执路由：boss 派的活走 boss 对话；收件人没了退回 boss", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-route2-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const toBoss = [];
	const toMember = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: (text) => toBoss.push(text),
		onChange: () => {},
	});
	runtime.pool.runTask = async () => ({ status: "done", text: "做完了" });
	// 回执走 insert（followUp，会让空闲主管醒来汇总），不是只写不醒的 say。
	runtime.pool.insert = async (name, text) => {
		toMember.push({ name, text });
		return "";
	};
	await runtime.executeTask("t-boss-1", "w1", "查一下 README", join(paths.reports, "t-boss-1.md"));
	assert(toBoss.some((t) => /^\[reply from 阿一\] \(task t-boss-1, report /.test(t)), `boss 派的活应落在 boss 对话：${JSON.stringify(toBoss)}`);
	assert(toMember.length === 0, "boss 派的活不该往成员会话里塞回执");
	toBoss.length = 0;
	const { lastEventAt } = runtime.tracker.begin("w1", "t-stuck-boss");
	runtime.tracker.tick(lastEventAt + runtime.config.stallTimeoutMs + 1);
	assert(toBoss.length === 1 && toBoss[0].includes("阿一") && toBoss[0].includes("t-stuck-boss"), "告警应作为消息推到 boss 对话");
	// 收件人（派活的主管）已经被开除：deliverReceipt 退回 boss，不静默丢掉。
	toBoss.length = 0;
	runtime.deliverReceipt("gone", "[reply from 阿一]\n做完了");
	assert(toBoss.length === 1, `收件人不在且没有部门可交接时应退回 boss：${JSON.stringify(toBoss)}`);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("越级上报：只有 reviewer / planner 能直达 boss，worker 填 to:\"boss\" 也照逐级走", async () => {
	const { createReportTool } = await load("tools/member/report.js");
	for (const role of ["manager", "worker", "reviewer", "planner"]) {
		const events = [];
		const report = createReportTool(1, role, (event) => {
			events.push(event);
			return true;
		});
		await report.execute("call", { text: "结果", kind: "blocker", to: "boss" });
		await report.execute("call", { text: "结果", kind: "blocker" });
		assert(events[0]?.escalate === (role === "reviewer" || role === "planner"), `${role} 越级权限不符`);
		assert(events[1]?.escalate === false, `${role} 默认应逐级上报`);
	}
	// 带部门的部长传 to:"boss"：不经 serving 静默受理（既没有越级标，也没直投），必须显式拒绝并说清怎么发（R-11）。
	const managerEvents = [];
	const managerReport = createReportTool(1, "manager", "docs", (event) => {
		managerEvents.push(event);
		return true;
	});
	const managerRes = await managerReport.execute("call", { text: "结果", kind: "blocker", to: "boss" });
	assert(managerEvents.length === 0, `部长带 to:"boss" 不应落事件，实际 ${JSON.stringify(managerEvents)}`);
	assert(managerRes.isError === true, `部长带 to:"boss" 应拒绝，实际 ${JSON.stringify(managerRes)}`);
	assert(/无需传/.test(managerRes.content?.[0]?.text ?? ""), `拒绝文案应指明怎么发，实际 ${JSON.stringify(managerRes.content)}`);
	const managerText = managerRes.content?.[0]?.text ?? "";
	// 本分支先 return：文案不能再承诺 severity/reason 路径，否则部长会带 critical 重试还是被拒。
	assert(!/severity|reason/.test(managerText), `部长拒绝文案不得承诺 severity/reason 路径，实际 ${JSON.stringify(managerText)}`);
	const managerRetry = await managerReport.execute("call", { text: "结果", kind: "blocker", to: "boss", severity: "critical", reason: "部长失联" });
	assert(managerRetry.isError === true && managerEvents.length === 0, "带 critical+reason 重试仍应被同一分支拒掉（文案不得误导）");
	const managerDefault = await managerReport.execute("call", { text: "结果", kind: "blocker" });
	assert(managerEvents.length === 1 && managerEvents[0]?.escalate === false, "部长不带 to 的常规汇报应照常逐级报送");
	assert(managerDefault.isError !== true, "部长不带 to 的常规汇报不得被拒");
});

await check("交接：部长离任后，发给它部门的回执与汇报先落盘，不丢", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		],
		hireMembers,
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const toBoss = [];
	const toMember = [];
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: (t) => toBoss.push(t), onChange: () => {} });
	runtime.pool.insert = async (name, text) => {
		toMember.push({ name, text });
		return "";
	};
	// 部长离任：交接本上记下 docs 部门的部长是 m1。
	await runtime.fire(["m1"]);
	assert(runtime.members().join(",") === "w1", "部长应已离任");
	const vacated = handoverModule.loadHandover(paths).departments["docs"];
	assert(vacated && Object.hasOwn(vacated.vacated, "m1"), `docs 应记下 m1 离任：${JSON.stringify(vacated)}`);
	// 发给原部长的回执：不丢，落进 docs 的交接档。
	runtime.deliverReceipt("m1", "[reply from 阿一] (task t-1, report t-1.md)\n改完了", { from: "阿一", taskId: "t-1", department: "docs" });
	const items = handoverModule.loadHandover(paths).departments["docs"].items;
	assert(items.length === 1, `回执应落进交接档，实际 ${items.length} 条`);
	assert(items[0].kind === "receipt" && items[0].taskId === "t-1", "落盘内容应带 kind 与 taskId");
	assert(toBoss.some((t) => /交接/.test(t)), "boss 那边要收到「先存着」的说明，不能无声无息");
	// 成员主动汇报也一样。
	runtime.pool.onMemberEvent(() => {});
	assert(handoverModule.backlog(paths).some((b) => b.department === "docs" && b.count === 1), "积压统计应看到 1 条");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("交接：补任部长后按到达顺序交付，跨重启仍有效", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
			{ name: "m2", codename: "阿贰", role: "manager", department: "docs" },
		],
		hireMembers,
	);
	alignDepartments(team);
	saveTeam(paths, team);
	// 第一条：模拟上一个进程里部长离任 + 攒下两条消息（时间戳手动错开，验证顺序）。
	handoverModule.vacate(paths, "docs", "m1");
	const first = handoverModule.push(paths, "docs", { kind: "report", from: "阿一", to: "m1", text: "第一件事做完了" });
	await new Promise((r) => setTimeout(r, 5));
	const second = handoverModule.push(paths, "docs", { kind: "receipt", from: "阿一", to: "m1", taskId: "t-2", text: "第二件事的回执" });
	assert(first && second && first.at <= second.at, "两条消息应有先后");
	// 「重启」：全新 runtime 读同一份状态。
	const toMember = [];
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.insert = async (name, text) => {
		toMember.push({ name, text });
		return "";
	};
	// 补任：m2 接手，攒下的消息按序进它的会话。
	runtime.pool.rebindRole = async () => {};
	const deliver = runtime.pool.insert;
	runtime.pool.insert = async () => { throw new Error("rack 暂不可用"); };
	const firstAttempt = await runtime.appointManager("docs", "m2");
	assert(firstAttempt.ok && /待交接/.test(firstAttempt.message), `应保留补任并报告仍待交接：${firstAttempt.message}`);
	assert(runtime.handoverBacklog()[0]?.count === 2, "失败的投递必须留在交接簿");
	runtime.pool.insert = deliver;
	const result = await runtime.appointManager("docs", "m2");
	assert(result.ok, `补任应成功：${result.message}`);
	assert(/已交接 2 条/.test(result.message), `回话要报数量：${result.message}`);
	assert(toMember.length === 2, `两条都应交出去，实际 ${toMember.length}`);
	assert(toMember.every((m) => m.name === "m2"), "交给人应是新部长");
	assert(toMember[0].text.includes("第一件事做完了"), `顺序被打乱：${toMember.map((m) => m.text).join(" | ")}`);
	assert(toMember[1].text.includes("第二件事的回执"), "第二条顺序不对");
	assert(/补任交接/.test(toMember[0].text), "交接消息要说明它是补任交接来的");
	// 交完即清，不重复投递。
	assert(handoverModule.loadHandover(paths).departments["docs"].items.length === 0, "交付后应清空");
	assert(runtime.handoverBacklog().length === 0, "交付完不该还有积压");
	assert(runtime.departmentLines().find((d) => d.name === "docs")?.vacancy === false, "补任后不应再是空缺");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("交接：部长离任后成员汇报进交接档，不是掉进空洞", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho3-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		],
		hireMembers,
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const toBoss = [];
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: (t) => toBoss.push(t), onChange: () => {} });
	runtime.pool.insert = async () => "";
	await runtime.fire(["m1"]);
	runtime.start();
	// 走真事件通道：start() 里订阅了 pool 的事件（事件 → deliverReport）。
	const handler = runtime.pool.eventHandlers.find((fn) => typeof fn === "function" && fn.length >= 2);
	assert(handler, "runtime 应已订阅成员事件");
	handler("w1", { kind: "report", generation: 1, from: "阿一", to: "m1", text: "我这边卡住了", escalate: false, department: "docs" });
	await new Promise((r) => setTimeout(r, 20));
	const items = handoverModule.loadHandover(paths).departments["docs"].items;
	assert(items.length === 1, `汇报应落进交接档，实际 ${items.length}：${JSON.stringify(items)}`);
	assert(items[0].kind === "report", "类型应是 report");
	assert(toBoss.some((t) => /交接/.test(t)), "boss 那边也要看到「先存着」");
	const recipients = [];
	runtime.pool.rebindRole = async () => {};
	runtime.pool.insert = async (name, text) => { recipients.push({ name, text }); return ""; };
	assert((await runtime.appointManager("docs", "w1")).ok, "补任应成功");
	assert((await hireApproved(runtime, [{ name: "w2", role: "worker", department: "docs" }])).ok, "应招入新成员");
	handler("w2", { kind: "report", generation: 1, from: "旧代号", to: "m1", text: "新的汇报", escalate: false });
	await new Promise((r) => setImmediate(r));
	assert(recipients.some(({ name, text }) => name === "w1" && text.includes("新的汇报")), "汇报去向应随现任部长变化");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 关机期 follow-up 缓冲：存储与回放分离（F 单）
await check("F：关机时部长缓冲落进真部门交接簿，boss 缓冲只随同会话 reload 回放且不丢不重", async () => {
	const { StewardRuntime } = runtimeModule;
	const install = (await load("extension/steward.js")).default;
	// 重放与常规条目共用同一次合并交付，断言直接复用产品的合并函数（而不是手写拼接串）。
	const { mergeFollowUpTexts } = await load("workflow/followup-batch.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-f-buffer-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(
			team,
			paths,
			[
				{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
				{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
			],
			hireMembers,
		);
		alignDepartments(team);
		saveTeam(paths, team);

		// 抓扩展内部造出来的运行时实例：ensureRuntime 只在命令/工具路径触发，光 session_start 拿不到。
		const started = [];
		const originalStart = StewardRuntime.prototype.start;
		StewardRuntime.prototype.start = function patched(...args) {
			started.push(this);
			return originalStart.apply(this, args);
		};

		const ctxFor = (sessionId) => ({
			cwd: dir,
			hasUI: false,
			ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c, t) => t } },
			sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
		});
		// 造一个只注册钩子的假 pi；`dead` 时 sendUserMessage 抛错 = 前台不可达。
		// 等待扩展自己排的两级 microtask 结算（`queueMicrotask` 里还会 await 投递）。
		const microtaskBoundary = async () => {
			for (let round = 0; round < 3; round += 1) await new Promise((r) => setImmediate(r));
		};
		const makePi = (sent, dead) => {
			const handlers = new Map();
			const pi = {
				on: (name, fn) => handlers.set(name, fn),
				registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
				registerTool: (def) => handlers.set(`tool:${def.name}`, def),
				registerShortcut: () => {},
				appendEntry: () => {},
				sendUserMessage: (text) => {
					if (dead.value) throw new Error("no active session");
					sent.push(text);
				},
			};
			return { handlers, pi };
		};

		try {
			// ---- 1) 部长缓冲：停机时原样落进 docs 交接簿，且不得趁机投递 ----
			// @segment-1
			const sent1 = [];
			const { handlers: h1, pi: pi1 } = makePi(sent1, { value: false });
			install(pi1);
			await h1.get("session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await h1.get("cmd:steward")("status", ctxFor("sess-f"));
			const rt1 = started.at(-1);
			assert(rt1, "应能拿到扩展内部的运行时实例");
			rt1.followUpBatcher.enqueue("m1", { text: "给部长的待办回执", kind: "receipt", from: "阿一", to: "m1" });
			await h1.get("session_shutdown")({ reason: "quit" }, ctxFor("sess-f"));
			const docsItems = handoverModule.loadHandover(paths).departments["docs"]?.items ?? [];
			assert(docsItems.length === 1, `停机时部长缓冲必须落进 docs 交接簿，实际 ${docsItems.length}`);
			assert(docsItems[0].text === "给部长的待办回执", `落盘正文必须原样：${JSON.stringify(docsItems[0].text)}`);
			assert(docsItems[0].to === "m1" && docsItems[0].from === "阿一", `落盘要保留收发双方：${JSON.stringify(docsItems[0])}`);
			assert(sent1.length === 0, `落盘期间不得投递任何消息：${JSON.stringify(sent1)}`);

			// ---- 2) boss 缓冲：只随同会话 reload 走 handoff，不落交接簿 ----
			// @segment-2
			const sent2 = [];
			const { handlers: h2, pi: pi2 } = makePi(sent2, { value: false });
			install(pi2);
			await h2.get("session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await h2.get("cmd:steward")("status", ctxFor("sess-f"));
			const rt2 = started.at(-1);
			rt2.followUpBatcher.enqueue("boss", { text: "待投回执：w1 已完成" });
			rt2.followUpBatcher.enqueue("boss", { text: "待投回执：w2 已完成" });
			assert(rt2.followUpBatcher.count("boss") === 2, "boss 缓冲应先压着 2 条");
			await h2.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-f"));
			const handoff = globalThis.__piStewardReload;
			assert(handoff && Array.isArray(handoff.bossBuffer) && handoff.bossBuffer.length === 2, `reload handoff 应带上 boss 缓冲：${JSON.stringify(handoff?.bossBuffer)}`);
			assert(handoff.bossBuffer.map((item) => item.text).join("|") === "待投回执：w1 已完成|待投回执：w2 已完成", "handoff 里的正文必须原样且保序");
			assert(!(handoverModule.loadHandover(paths).departments["@boss"]?.items.length ?? 0), "boss 缓冲不得落进交接簿");

			// ---- 3) 同会话重建：只靠真实 reload，无任何后续事件也投出一次（B）----
			// @segment-3
			const sent3 = [];
			const { handlers: h3, pi: pi3 } = makePi(sent3, { value: false });
			install(pi3);
			await h3.get("session_start")({ reason: "reload" }, ctxFor("sess-f"));
			// 只等扩展自己排的那次 microtask 结算；**不**调 agent_settled、不喂任何 input。
			await microtaskBoundary();
			const rt3 = started.at(-1);
			assert(sent3.length === 1, `reload 后无后续事件也必须投出恰好一次，实际 ${sent3.length}：${JSON.stringify(sent3)}`);
			// 重放条目与常规条目走同一次合并交付（`followup-batch.ts` 的既有合并契约）。
			assert(sent3[0] === mergeFollowUpTexts([{ text: "待投回执：w1 已完成" }, { text: "待投回执：w2 已完成" }]), `重放必须按合并契约投原文：${JSON.stringify(sent3[0])}`);
			assert(!/补任交接|原部长离任|发件人\s*[?？]/.test(sent3[0]), "boss 回放不得套用交接渲染头行");
			assert(rt3.followUpBatcher.count("boss") === 0, "投出后常规缓冲应清空");
			assert(rt3.takeReplayedBoss().length === 0, "投出后重放队列应清空");
			// 再补一次真实结算：两支队列都空就必须返回 false，不得重复投第二遍。
			await h3.get("agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await microtaskBoundary();
			assert(sent3.length === 1, `结算时两支队列皆空，不得重复投递，实际 ${sent3.length}`);

			// ---- 2b) 重放队列必须活到 `session_shutdown` 的 takeBossBuffer：不能被 stopScheduling 清掉 ----
			// @segment-2b
			const sent2b = [];
			const { handlers: h2b, pi: pi2b } = makePi(sent2b, { value: false });
			install(pi2b);
			await h2b.get("session_start")({ reason: "startup" }, ctxFor("sess-f-2b"));
			await h2b.get("cmd:steward")("status", ctxFor("sess-f-2b"));
			const rt2b = started.at(-1);
			rt2b.followUpBatcher.enqueue("boss", { text: "常规待投甲" });
			rt2b.followUpBatcher.enqueue("boss", { text: "常规待投乙" });
			rt2b.restoreBossBuffer([{ text: "重放待投" }]);
			// 模拟「重放那次 queueMicrotask 还没跑 / 投递失败」：条目仍在重放队列里。
			assert(rt2b.takeReplayedBoss().length === 1, "前置：重放队列应有 1 条");
			rt2b.restoreBossBuffer([{ text: "重放待投" }]);
			await h2b.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-f-2b"));
			const handoff2b = globalThis.__piStewardReload;
			assert(handoff2b && Array.isArray(handoff2b.bossBuffer), `2b reload handoff 应带 bossBuffer：${JSON.stringify(handoff2b?.bossBuffer)}`);
			// 顺序：重放队列在时间上更早，`takeBossBuffer()` 把它排在常规缓冲之前。
			assert(handoff2b.bossBuffer.map((item) => item.text).join("|") === "重放待投|常规待投甲|常规待投乙", `2b stopScheduling 不得清掉重放队列，实际 ${JSON.stringify(handoff2b.bossBuffer.map((item) => item.text))}`);
			assert(sent2b.length === 0, `2b 停机期间不得投递：${JSON.stringify(sent2b)}`);
			delete globalThis.__piStewardReload;

			// ---- 4) 前台不可达：条目必须退回缓冲等下次，不许静默丢弃 ----
			// @segment-4
			const dead = { value: true };
			const wait = () => new Promise((r) => setTimeout(r, 30));
			const { handlers: h5, pi: pi5 } = makePi(sent3, dead);
			install(pi5);
			await h5.get("session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await h5.get("cmd:steward")("status", ctxFor("sess-f"));
			const rt5 = started.at(-1);
			rt5.followUpBatcher.enqueue("boss", { text: "投不出去的回执" });
			await h5.get("agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await wait();
			assert(rt5.followUpBatcher.count("boss") === 1, `投递失败时条目必须留在缓冲，实际 ${rt5.followUpBatcher.count("boss")}`);
			dead.value = false;
			await h5.get("agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await wait();
			// 第 3 段已投出 1 条（合并后），这里补投的那条是第 2 条。
			assert(rt5.followUpBatcher.count("boss") === 0 && sent3.length === 2, `恢复可达后应补投成功：缓冲 ${rt5.followUpBatcher.count("boss")} / 已收 ${sent3.length}`);

			// ---- 5) 异 session 的同 cwd reload 不得消费别人的缓冲 ----
			// @segment-5
			rt5.followUpBatcher.enqueue("boss", { text: "不该被别的会话吃掉" });
			await h5.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-f"));
			delete globalThis.__piStewardReload;
			const sent4 = [];
			const { handlers: h6, pi: pi6 } = makePi(sent4, { value: false });
			install(pi6);
			await h6.get("session_start")({ reason: "reload" }, ctxFor("sess-f-other"));
			await h6.get("cmd:steward")("status", ctxFor("sess-f-other"));
			const rt6 = started.at(-1);
			await h6.get("agent_settled")({ aborted: false }, ctxFor("sess-f-other"));
			await wait();
			assert(rt6.followUpBatcher.count("boss") === 0, `异会话不得消费别人的缓冲，实际 ${rt6.followUpBatcher.count("boss")}`);
			assert(sent4.length === 0, `异会话不该收到任何回放，实际 ${JSON.stringify(sent4)}`);

			// ---- 5b) 错配先 delete 的回归：别的会话先 start 不得吃掉 handoff，原会话回来仍要拿到 ----
			// @segment-5b
			const sentOwnerBefore = [];
			const { handlers: hA1, pi: piA1 } = makePi(sentOwnerBefore, { value: false });
			install(piA1);
			await hA1.get("session_start")({ reason: "startup" }, ctxFor("sess-owner"));
			await hA1.get("cmd:steward")("status", ctxFor("sess-owner"));
			const rtOwner = started.at(-1);
			rtOwner.followUpBatcher.enqueue("boss", { text: "保序甲" });
			rtOwner.followUpBatcher.enqueue("boss", { text: "保序乙" });
			await hA1.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-owner"));
			assert(globalThis.__piStewardReload?.sessionId === "sess-owner", `前置：reload 必须写出本会话的 handoff，实际 ${JSON.stringify(globalThis.__piStewardReload?.sessionId)}`);

			// 同 cwd、异 sessionId 的前台先 start：不得消费（修前这里会把整包删掉）。
			const sentIntruder = [];
			const { handlers: hB1, pi: piB1 } = makePi(sentIntruder, { value: false });
			install(piB1);
			await hB1.get("session_start")({ reason: "reload" }, ctxFor("sess-intruder"));
			await hB1.get("cmd:steward")("status", ctxFor("sess-intruder"));
			await microtaskBoundary();
			assert(
				globalThis.__piStewardReload?.sessionId === "sess-owner",
				`异会话 start 不得吃掉别人的 handoff（错配必须原样保留），实际 ${JSON.stringify(globalThis.__piStewardReload?.sessionId)}`,
			);
			assert(sentIntruder.length === 0, `异会话不得收到回放，实际 ${JSON.stringify(sentIntruder)}`);

			// 原会话回来：恰好投一次，按合并契约且保序。
			const sentOwner = [];
			const { handlers: hA2, pi: piA2 } = makePi(sentOwner, { value: false });
			install(piA2);
			await hA2.get("session_start")({ reason: "reload" }, ctxFor("sess-owner"));
			await microtaskBoundary();
			assert(sentOwner.length === 1, `原会话回来必须恰好投一次，实际 ${sentOwner.length}：${JSON.stringify(sentOwner)}`);
			assert(
				sentOwner[0] === mergeFollowUpTexts([{ text: "保序甲" }, { text: "保序乙" }]),
				`回放必须按合并契约保序：${JSON.stringify(sentOwner[0])}`,
			);
			assert(globalThis.__piStewardReload === undefined, "命中并投出后 handoff 必须被消费掉");

			// 再 start 一次（同会话）：不得双投。
			const sentOwnerAgain = [];
			const { handlers: hA3, pi: piA3 } = makePi(sentOwnerAgain, { value: false });
			install(piA3);
			await hA3.get("session_start")({ reason: "reload" }, ctxFor("sess-owner"));
			await microtaskBoundary();
			assert(sentOwnerAgain.length === 0, `handoff 已消费，重复 start 不得再投，实际 ${JSON.stringify(sentOwnerAgain)}`);

			// ---- 5c) 并发 start：两个实例同时收到同一会话的 reload ⇒ 合计只投一次 ----
			// @segment-5c
			const { handlers: hR0, pi: piR0 } = makePi([], { value: false });
			install(piR0);
			await hR0.get("session_start")({ reason: "startup" }, ctxFor("sess-race"));
			await hR0.get("cmd:steward")("status", ctxFor("sess-race"));
			started.at(-1).followUpBatcher.enqueue("boss", { text: "并发只一次" });
			await hR0.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-race"));
			assert(globalThis.__piStewardReload?.sessionId === "sess-race", "前置：race 场景的 handoff 应已写出");
			const sentRaceX = [];
			const sentRaceY = [];
			const { handlers: hRX, pi: piRX } = makePi(sentRaceX, { value: false });
			const { handlers: hRY, pi: piRY } = makePi(sentRaceY, { value: false });
			install(piRX);
			install(piRY);
			// 两个实例同时收到同一会话的 reload：不 await 第一个，让它们真正交错。
			await Promise.all([
				hRX.get("session_start")({ reason: "reload" }, ctxFor("sess-race")),
				hRY.get("session_start")({ reason: "reload" }, ctxFor("sess-race")),
			]);
			await microtaskBoundary();
			assert(
				sentRaceX.length + sentRaceY.length === 1,
				`并发 start 合计只许投一次，实际 ${sentRaceX.length + sentRaceY.length}：${JSON.stringify([...sentRaceX, ...sentRaceY])}`,
			);
			delete globalThis.__piStewardReload;
			// ---- 6) 重放条目必须并进常规队列的**同一次**合并交付，不得按条拆投 ----
			// @segment-6
			const sent6 = [];
			const { handlers: h7, pi: pi7 } = makePi(sent6, { value: false });
			install(pi7);
			await h7.get("session_start")({ reason: "startup" }, ctxFor("sess-f-merge"));
			await h7.get("cmd:steward")("status", ctxFor("sess-f-merge"));
			const rt7 = started.at(-1);
			rt7.restoreBossBuffer([{ text: "重放一" }, { text: "重放二" }]);
			rt7.followUpBatcher.enqueue("boss", { text: "常规三" });
			assert(rt7.flushFollowUps("boss") === true, "重放与常规都有条目时应投出并返回 true");
			await wait();
			assert(sent6.length === 1, `重放与常规必须合成一次交付，实际 ${sent6.length}：${JSON.stringify(sent6)}`);
			assert(sent6[0] === mergeFollowUpTexts([{ text: "重放一" }, { text: "重放二" }, { text: "常规三" }]), `必须按原序合并：${JSON.stringify(sent6[0])}`);
			assert(rt7.followUpBatcher.count("boss") === 0 && rt7.takeReplayedBoss().length === 0, "投出后两支队列都要清空");

			// 6b) 前台不可达时两支队列必须各自按原序回填，恢复后仍是一次合并交付。
			const deadMerge = { value: true };
			const { handlers: h8, pi: pi8 } = makePi(sent6, deadMerge);
			install(pi8);
			await h8.get("session_start")({ reason: "startup" }, ctxFor("sess-f-merge"));
			await h8.get("cmd:steward")("status", ctxFor("sess-f-merge"));
			const rt8 = started.at(-1);
			rt8.restoreBossBuffer([{ text: "重放甲" }, { text: "重放乙" }]);
			rt8.followUpBatcher.enqueue("boss", { text: "常规丙" });
			assert(rt8.flushFollowUps("boss") === false, "前台不可达时必须返回 false");
			assert(rt8.takeReplayedBoss().length === 2 && rt8.followUpBatcher.count("boss") === 1, "失败后两支队列都要回填");
			rt8.restoreBossBuffer([{ text: "重放甲" }, { text: "重放乙" }]);
			deadMerge.value = false;
			const sent6Before = sent6.length;
			assert(rt8.flushFollowUps("boss") === true, "恢复可达后应投出");
			await wait();
			assert(sent6.length === sent6Before + 1, `恢复可达后应只补投一次，实际 +${sent6.length - sent6Before}`);
			assert(sent6.at(-1) === mergeFollowUpTexts([{ text: "重放甲" }, { text: "重放乙" }, { text: "常规丙" }]), `回填后必须保序合并：${JSON.stringify(sent6.at(-1))}`);
			// ---- 7) 合并投递：常规 3 条 + 重放 2 条只投一次；失败重填不互相污染 ----
			// 用 `deliverToBoss` 桩计数真实调用，断言「只调一次」而不是只看正文。
			const delivered7 = [];
			const sent7 = [];
			const dead7 = { value: true };
			const { handlers: h9, pi: pi9 } = makePi(sent7, dead7);
			install(pi9);
			await h9.get("session_start")({ reason: "startup" }, ctxFor("sess-f-ratio"));
			await h9.get("cmd:steward")("status", ctxFor("sess-f-ratio"));
			const rt9 = started.at(-1);
			const countDeliver = () => {
				const original = rt9.options.deliverToBoss;
				let calls = 0;
				rt9.options.deliverToBoss = (text, delivery) => {
					calls += 1;
					delivered7.push(text);
					return dead7.value ? false : original.call(rt9.options, text, delivery);
				};
				return () => calls;
			};
			const readCalls = countDeliver();
			const regular7 = [{ text: "常规一" }, { text: "常规二" }, { text: "常规三" }];
			const replayed7 = [{ text: "重放一" }, { text: "重放二" }];
			rt9.restoreBossBuffer(replayed7);
			for (const item of regular7) rt9.followUpBatcher.enqueue("boss", item);
			const payload7 = mergeFollowUpTexts([...replayed7, ...regular7]);
			assert(rt9.flushFollowUps("boss") === false, "前台不可达时必须返回 false");
			assert(readCalls() === 1, `两条来源必须只调一次 deliverToBoss，实际 ${readCalls()}`);
			assert(delivered7[0] === payload7, `payload 必须重放在前、常规在后并按 --- 连接：${JSON.stringify(delivered7[0])}`);
			assert(delivered7[0].split("\n\n---\n\n").length === 5, "payload 应是 5 条正文");
			// 失败重填：重放条回重放队列、常规条回常规队列，各自保序。
			// （`takeReplayedBoss` 会清空，所以只取一次存下来再断言。）
			const keptReplayed7 = rt9.takeReplayedBoss();
			assert(keptReplayed7.length === 2 && rt9.followUpBatcher.count("boss") === 3, `失败后两支队列必须各自回填：重放 ${keptReplayed7.length} / 常规 ${rt9.followUpBatcher.count("boss")}`);
			assert(keptReplayed7.map((item) => item.text).join("|") === "重放一|重放二", `重放条必须原序回填：${JSON.stringify(keptReplayed7.map((item) => item.text))}`);
			rt9.restoreReplayedBoss(keptReplayed7);
			dead7.value = false;
			assert(rt9.flushFollowUps("boss") === true, "恢复可达后应投出");
			assert(readCalls() === 2, `恢复后应只再调一次，实际 ${readCalls()}`);
			assert(delivered7[1] === delivered7[0], `重填后 payload 必须与失败那次逐字相同：${JSON.stringify(delivered7[1])}`);
			assert(rt9.followUpBatcher.count("boss") === 0 && rt9.takeReplayedBoss().length === 0, "投出后两支队列都要清空");
		} finally {
			// 每个装出来的运行时都带定时器（状态心跳/poll），一个不停就会吊住整条单测进程不退。
			for (const rt of started) {
				try { rt.stop(); } catch { /* 已停过就算了 */ }
			}
			StewardRuntime.prototype.start = originalStart;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 损坏账本：reload 恢复只降级，不阻断缓冲回放
await check("reload：账本损坏时中断恢复只告警，boss 缓冲回放照常完成", async () => {
	const { StewardRuntime } = runtimeModule;
	const registerSteward = (await load("extension/steward.js")).default;
	const { mergeFollowUpTexts } = await load("workflow/followup-batch.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-reload-corrupt-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	alignDepartments(team);
	saveTeam(paths, team);
	ensureDirs(paths);
	const notices = [];
	const started = [];
	const originalStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patched(...args) {
		started.push(this);
		return originalStart.apply(this, args);
	};
	const ctxFor = (sessionId) => ({
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color, text) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const makePi = (sent) => {
		const handlers = new Map();
		const pi = {
			on: (name, fn) => handlers.set(name, fn),
			registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
			registerTool: (def) => handlers.set(`tool:${def.name}`, def),
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text) => sent.push(text),
		};
		return { handlers, pi };
	};
	const microtaskBoundary = async () => {
		for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		const sent = [];
		const { handlers: h1, pi: pi1 } = makePi(sent);
		registerSteward(pi1);
		await h1.get("session_start")({ reason: "startup" }, ctxFor("sess-corrupt-reload"));
		await h1.get("cmd:steward")("status", ctxFor("sess-corrupt-reload"));
		const rt1 = started.at(-1);
		assert(rt1, "应能拿到扩展内部的运行时实例");
		rt1.followUpBatcher.enqueue("boss", { text: "待投回执：账本坏了也要到达" });
		await h1.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-corrupt-reload"));
		const handoff = globalThis.__piStewardReload;
		assert(
			handoff && handoff.sessionId === "sess-corrupt-reload" && handoff.bossBuffer?.length === 1,
			`reload handoff 应带本会话与 1 条 boss 缓冲：${JSON.stringify(handoff)}`,
		);
		// 崩溃窗口：账本被写坏成 0 字节，旧码在 resumeTasks 里抛错 → 后面的缓冲回放整段断掉。
		writeFileSync(paths.tasks, "", "utf8");
		notices.length = 0;
		const { handlers: h2, pi: pi2 } = makePi(sent);
		registerSteward(pi2);
		await h2.get("session_start")({ reason: "reload" }, ctxFor("sess-corrupt-reload"));
		await microtaskBoundary();
		assert(sent.length === 1, `坏账本不得阻断 boss 缓冲回放，实际收到 ${sent.length} 条：${JSON.stringify(sent)}`);
		assert(
			sent[0] === mergeFollowUpTexts([{ text: "待投回执：账本坏了也要到达" }]),
			`回放正文必须原样：${JSON.stringify(sent[0])}`,
		);
		assert(
			notices.some((notice) => notice.level === "warning" && notice.text.includes("账本") && notice.text.includes("不可读")),
			`坏账本必须向用户告警恢复已降级：${JSON.stringify(notices)}`,
		);
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		delete globalThis.__piStewardReload;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- headless：坏账本告警不依赖 UI
await check("headless：坏账本 reload 告警必须落盘可查且脱敏，UI 只提示一次，缓冲仍回放一次", async () => {
	const { StewardRuntime } = runtimeModule;
	const extension = await load("extension/steward.js");
	const registerSteward = extension.default;
	const { logRuntimeWarning } = extension;
	const { clearCrashLog } = await load("project/crash-log.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-headless-warn-"));
	const paths = stewardPaths(dir);
	const crashFile = join(dir, "crash", "crash.log");
	// 单测默认把全局崩溃日志设为 none（见 lib/context.mjs）：这里显式指到临时目录，走生产同一条环境配置。
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	alignDepartments(team);
	saveTeam(paths, team);
	ensureDirs(paths);
	const started = [];
	const originalStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patched(...args) {
		started.push(this);
		return originalStart.apply(this, args);
	};
	const makePi = (sent) => {
		const handlers = new Map();
		const pi = {
			on: (name, fn) => handlers.set(name, fn),
			registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
			registerTool: (def) => handlers.set(`tool:${def.name}`, def),
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text) => sent.push(text),
		};
		return { handlers, pi };
	};
	const ctxFor = (sessionId, hasUI, notices) => ({
		cwd: dir,
		hasUI,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color, text) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	// 崩溃日志按 `===== <ts> [source]` 分块：只取本任务写的 runtime-warning 块，并解析出团队上下文。
	const warningBlocks = (file = crashFile) => {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"))
			.map((block) => ({
				raw: `===== ${block}`,
				cwd: /^cwd: (.*)$/m.exec(block)?.[1] ?? "",
				summary: /^summary: (.*)$/m.exec(block)?.[1] ?? "",
			}));
	};
	const microtaskBoundary = async () => {
		for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		// ---- 阶段 1：有 UI 的前台只 toast 一次，正文必须同时已经落盘 ----
		const uiNotices = [];
		const sent = [];
		const { handlers: h1, pi: pi1 } = makePi(sent);
		registerSteward(pi1);
		await h1.get("session_start")({ reason: "startup" }, ctxFor("sess-headless-warn", true, uiNotices));
		await h1.get("cmd:steward")("status", ctxFor("sess-headless-warn", true, uiNotices));
		const rt1 = started.at(-1);
		assert(rt1, "应能拿到扩展内部的运行时实例");
		rt1.followUpBatcher.enqueue("boss", { text: "回放恰好一次" });
		await h1.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		writeFileSync(paths.tasks, "", "utf8");
		uiNotices.length = 0;
		const { handlers: h2, pi: pi2 } = makePi(sent);
		registerSteward(pi2);
		await h2.get("session_start")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		await microtaskBoundary();
		assert(sent.length === 1, `坏账本不得阻断回放，实际投出 ${sent.length} 条`);
		const uiLedger = uiNotices.filter((notice) => notice.text.includes("任务账本"));
		const loggedLedger = warningBlocks().filter((block) => block.summary.includes("任务账本"));
		assert(uiLedger.length > 0, `坏账本必须先向 UI 告警：${JSON.stringify(uiNotices)}`);
		assert(
			loggedLedger.length === uiLedger.length,
			`每条 UI 告警恰好落盘一次、日志不得反过来增加 toast：ui=${uiLedger.length}, log=${loggedLedger.length}`,
		);
		assert(
			uiLedger.length === new Set(uiLedger.map((notice) => notice.text)).size,
			`UI 不得重复弹同一告警：${JSON.stringify(uiNotices)}`,
		);
		assert(
			loggedLedger.some((block) => block.summary.includes("中断恢复已跳过") || block.summary.includes("暂按无待恢复任务处理")),
			`恢复入口的降级必须可在 logs 定位：${JSON.stringify(warningBlocks())}`,
		);
		assert(
			loggedLedger.every((block) => block.cwd === dir && block.summary.startsWith("[team:default] ")),
			`告警必须带项目和团队上下文：${JSON.stringify(warningBlocks())}`,
		);

		// ---- 阶段 2：同一恢复入口换成 headless 前台，只靠落盘可定位 ----
		started.at(-1).followUpBatcher.enqueue("boss", { text: "headless 回放恰好一次" });
		await h2.get("session_shutdown")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		sent.length = 0;
		const headlessNotices = [];
		const beforeHeadless = warningBlocks().length;
		const { handlers: h3, pi: pi3 } = makePi(sent);
		registerSteward(pi3);
		await h3.get("session_start")({ reason: "reload" }, ctxFor("sess-headless-warn", false, headlessNotices));
		await microtaskBoundary();
		assert(sent.length === 1, `headless 下缓冲仍必须恰好回放一次，实际 ${sent.length} 条`);
		assert(headlessNotices.length === 0, `headless 不得尝试 toast：${JSON.stringify(headlessNotices)}`);
		const headlessBlocks = warningBlocks().slice(beforeHeadless);
		assert(
			headlessBlocks.some((block) => block.summary.includes("任务账本")),
			`headless 的恢复告警必须能从 logs 读到：${JSON.stringify(warningBlocks())}`,
		);
		assert(
			headlessBlocks.every((block) => block.cwd === dir && block.summary.startsWith("[team:default] ")),
			`headless 告警也必须可定位到项目与团队：${JSON.stringify(headlessBlocks)}`,
		);

		// ---- 阶段 3：扭转到崩溃日志的既有轮转/清理，并验证脱敏与失败隔离 ----
		// 令牌在运行时拼接：源码里不存完整形态，避免测试桩自身成为泄漏点。
		const secret = ["sk", "abcdefgh", "12345678"].join("-");
		const rotating = join(dir, "rotating", "crash.log");
		const padding = "x".repeat(400);
		// 小阈值合成环境：第二条必须把第一条轮转到 `.1`（appendCrashLog 自带 2 MiB 轮转同一实现）。
		logRuntimeWarning(paths, `轮转甲 ${secret}`, { path: rotating, maxBytes: 300, detail: padding });
		logRuntimeWarning(paths, `轮转乙 ${secret}`, { path: rotating, maxBytes: 300, detail: padding });
		assert(existsSync(`${rotating}.1`), "超过 maxBytes 必须轮转出 .1，避免日志无界增长");
		for (const file of [rotating, `${rotating}.1`]) {
			const text = readFileSync(file, "utf8");
			assert(!text.includes(secret), `${file} 不得落盘原始令牌`);
			assert(text.includes("[REDACTED]"), `${file} 必须保留脱敏标记`);
		}
		// ---- 边界回归：脱敏必须先于限长，截断点落在凭据中间也不能漏前缀 ----
		const boundary = join(dir, "boundary", "crash.log");
		// summary 900：让截断边正好落在 URL 密码中段（clip-first 会留下 `https://user:s3`）。
		logRuntimeWarning(paths, `${"A".repeat(860)} https://user:s3cr3tpass@host/x`, {
			path: boundary,
			maxBytes: 64 * 1024 * 1024,
		});
		// detail 8000：让截断边落在 `token=` 赋值的中段（clip-first 会留下裸值片段）。
		logRuntimeWarning(paths, "边界 detail 脱敏", {
			path: boundary,
			maxBytes: 64 * 1024 * 1024,
			detail: `${"B".repeat(7980)} token=s3cr3tvalue1234567890 and more padding here`,
		});
		const boundaryText = readFileSync(boundary, "utf8");
		// 截断点落在凭据中段：只有「先脱敏」时，截出来的才是 [REDACTED] 的前缀而不是裸凭据。
		assert(
			boundaryText.includes("https://[REDACTED]@hos") && !boundaryText.includes("https://user:"),
			`URL 凭据截断处必须已替换成 [REDACTED]：${boundaryText.match(/https:\/\/[^…]*/) ?? "(无)"}`,
		);
		assert(
			boundaryText.includes("token=[REDACTED] ") && !boundaryText.includes("token=s3cr3tvalue1234567890"),
			`token= 赋值截断处必须已替换成 [REDACTED]：${boundaryText.match(/token=[^ ]*/) ?? "(无)"}`,
		);

		// 失败隔离：禁用（none）与路径不可写都只返回 undefined，绝不抛错。
		process.env.PI_STEWARD_CRASH_LOG = "none";
		assert(logRuntimeWarning(paths, `禁用配置 ${secret}`) === undefined, "PI_STEWARD_CRASH_LOG=none 时必须静默跳过");
		process.env.PI_STEWARD_CRASH_LOG = crashFile;
		const blocked = join(dir, "blocked");
		mkdirSync(blocked, { recursive: true });
		// 把 path 指向目录：appendFileSync 必败（EISDIR），走既有异常隔离返回 undefined。
		assert(logRuntimeWarning(paths, "不可写路径", { path: blocked }) === undefined, "日志落盘失败必须静默隔离");
		// 既有清理：/steward logs clear 同款 clearCrashLog 能清掉主文件与轮转备份。
		assert(clearCrashLog(crashFile) !== undefined, "既有清理入口应能清空崩溃日志");
		assert(!existsSync(crashFile), "清理后主日志必须消失");
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		delete globalThis.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- stopAndWait：停机失败的告警缺口
await check("stopAndWait：会话切换/切团队/关闭的停机失败必须留脱敏告警并继续收尾，正常启停不刷日志", async () => {
	const { StewardRuntime } = runtimeModule;
	const { createTeamDir, teamExists } = await load("project/paths.js");
	const extension = await load("extension/steward.js");
	const registerSteward = extension.default;
	const dir = mkdtempSync(join(tmpdir(), "steward-stop-warn-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	// 令牌在运行时拼接：源码里不存完整形态，避免测试桩自身成为泄漏点。
	const leak = ["sk", "deadbeef", "cafe"].join("-");
	const originalStart = StewardRuntime.prototype.start;
	const originalStopAndWait = StewardRuntime.prototype.stopAndWait;
	const started = [];
	let rejectStop = false;
	StewardRuntime.prototype.start = function patched(...args) {
		started.push(this);
		return originalStart.apply(this, args);
	};
	StewardRuntime.prototype.stopAndWait = function patched(...args) {
		if (rejectStop) return Promise.reject(new Error(`rack 4s 未确认退出，残留 token=${leak}`));
		return originalStopAndWait.apply(this, args);
	};
	const makePi = (sent) => {
		const handlers = new Map();
		const pi = {
			on: (name, fn) => handlers.set(name, fn),
			registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
			registerTool: (def) => handlers.set(`tool:${def.name}`, def),
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text) => sent.push(text),
		};
		return { handlers, pi };
	};
	const notices = [];
	const ctxFor = (sessionId, reason = "startup") => ({
		reason,
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color, text) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		const sent = [];
		const { handlers: h, pi } = makePi(sent);
		registerSteward(pi);
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-stop-a"));
		await h.get("cmd:steward")("status", ctxFor("sess-stop-a"));
		assert(started.at(-1), "前置：应先启动实例");

		// ---- 1) session_start 摘旧实例（同 cwd 换 session）停机失败：继续恢复链路 ----
		rejectStop = true;
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-stop-b"));
		const afterDetach = warningBlocks();
		assert(
			afterDetach.some((block) => block.includes("切换会话或目录时清理旧运行实例失败")),
			`会话切换停机失败必须留告警：${JSON.stringify(afterDetach)}`,
		);
		const detachBlock = afterDetach.find((block) => block.includes("切换会话或目录时清理旧运行实例失败"));
		assert(detachBlock?.includes("旧会话：sess-stop-a") && detachBlock?.includes("新会话：sess-stop-b"),
			`告警必须带会话上下文：${detachBlock}`);
		assert(detachBlock?.includes("[REDACTED]") && !detachBlock?.includes(leak),
			`停机失败告警必须走 M13 脱敏：${detachBlock}`);

		// ---- 2) 切团队停机失败：切队照常完成 ----
		createTeamDir(dir, "beta");
		assert(teamExists(dir, "beta"), "前置：命名团队必须已建好");
		await h.get("cmd:steward")("status", ctxFor("sess-stop-b"));
		notices.length = 0;
		await h.get("cmd:steward")("team use beta", ctxFor("sess-stop-b"));
		assert(
			notices.some((notice) => notice.text.includes("已切换到团队「beta」")),
			`停机失败不得阻断切团队：${JSON.stringify(notices)}`,
		);
		const switchBlock = warningBlocks().find((block) => block.includes("已继续切换团队「beta」"));
		assert(switchBlock, `切团队停机失败必须留告警：${JSON.stringify(warningBlocks())}`);
		assert(switchBlock.includes("切换前团队：default") && switchBlock.includes("目标团队：beta"),
			`切团队告警必须带前后团队：${switchBlock}`);

		// ---- 3) 会话关闭停机失败：关闭与 reload 快照照常完成 ----
		rejectStop = true;
		const beforeClose = warningBlocks().length;
		await h.get("session_shutdown")({ reason: "shutdown" }, ctxFor("sess-stop-b"));
		const closeBlock = warningBlocks().slice(beforeClose).find((block) => block.includes("会话关闭与 reload 继续"));
		assert(closeBlock, `关闭期停机失败必须留告警：${JSON.stringify(warningBlocks().slice(beforeClose))}`);
		assert(closeBlock.includes("关闭原因：shutdown") && closeBlock.includes("会话：sess-stop-b"),
			`关闭告警必须带原因与会话：${closeBlock}`);

		// ---- 3b) detach 本身抛错（UI 清理异常）：必须留在保护域内，且旧实例仍要停机、后续恢复不被截断 ----
		// 测试桩的 ctx.ui 没有 setEditorComponent：attach 后 detachRuntime 的 ui.exit 必抛。
		rejectStop = false;
		await h.get("cmd:steward")("attach", ctxFor("sess-stop-b"));
		const beforeDetachThrow = warningBlocks().length;
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-stop-e"));
		const detachBlocks = warningBlocks().slice(beforeDetachThrow);
		const detachThrowBlock = detachBlocks.find((block) => block.includes("旧运行实例界面清理失败"));
		assert(detachThrowBlock, `detach 清理异常必须留告警：${JSON.stringify(detachBlocks)}`);
		assert(
			detachThrowBlock.includes("setEditorComponent") || detachThrowBlock.includes("is not a function"),
			`detach 异常必须带真实错误：${detachThrowBlock}`,
		);
		assert(
			detachThrowBlock.includes("旧会话：sess-stop-b") && detachThrowBlock.includes("旧目录："),
			`界面清理告警必须带旧会话/旧目录：${detachThrowBlock}`,
		);
		assert(
			!detachBlocks.some((block) => block.includes("切换会话或目录时清理旧运行实例失败")),
			`停机本身成功时不得误报停机失败：${JSON.stringify(detachBlocks)}`,
		);
		notices.length = 0;
		await h.get("cmd:steward")("status", ctxFor("sess-stop-e"));
		assert(
			notices.some((notice) => notice.text.includes("团队为空") || notice.text.includes("成员在线") || notice.text.includes("steward")),
			`detach 抛错后恢复链路必须还能继续：${JSON.stringify(notices)}`,
		);

		// ---- 4) 正常重复启停：不得平白刷告警（只有真实失败才落盘）----
		rejectStop = false;
		const beforeNormal = warningBlocks().length;
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-stop-c"));
		await h.get("session_shutdown")({ reason: "shutdown" }, ctxFor("sess-stop-c"));
		assert(warningBlocks().length === beforeNormal, `正常启停不得新增停机告警：${JSON.stringify(warningBlocks().slice(beforeNormal))}`);
	} finally {
		rejectStop = false;
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		StewardRuntime.prototype.stopAndWait = originalStopAndWait;
		delete globalThis.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});


// ---------------------------------------------------------------- detach 异常：界面清理抛错不能留下旧实例
await check("detach 异常：界面清理抛错仍须释放旧实例、恰停机一次，交接后绑定新会话身份", async () => {
	const { StewardRuntime } = runtimeModule;
	const extension = await load("extension/steward.js");
	const registerSteward = extension.default;
	const dir = mkdtempSync(join(tmpdir(), "steward-detach-ui-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	const originalStart = StewardRuntime.prototype.start;
	const originalStopAndWait = StewardRuntime.prototype.stopAndWait;
	const started = [];
	const stopped = [];
	let stopStub = "off";
	StewardRuntime.prototype.start = function patched(...args) {
		started.push(this);
		return originalStart.apply(this, args);
	};
	StewardRuntime.prototype.stopAndWait = function patched(...args) {
		if (stopStub !== "off") {
			stopped.push(this);
			return stopStub === "reject" ? Promise.reject(new Error("rack 未确认退出")) : Promise.resolve();
		}
		return originalStopAndWait.apply(this, args);
	};
	const makePi = (sent) => {
		const handlers = new Map();
		const pi = {
			on: (name, fn) => handlers.set(name, fn),
			registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
			registerTool: (def) => handlers.set(`tool:${def.name}`, def),
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text) => sent.push(text),
		};
		return { handlers, pi };
	};
	const notices = [];
	// 测试桩故意不带 setEditorComponent：attach 能进模式，ui.exit 还原编辑器时必抛。
	const ctxFor = (sessionId) => ({
		reason: "startup",
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color, text) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		const sent = [];
		const { handlers: h, pi } = makePi(sent);
		registerSteward(pi);
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-ui-old"));
		await h.get("cmd:steward")("attach", ctxFor("sess-ui-old"));
		const old = started.at(-1);
		assert(old, "前置：attach 应先启动旧实例");
		stopStub = "resolve";
		const before = warningBlocks().length;
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-ui-new"));
		const blocks = warningBlocks().slice(before);
		assert(stopped.length === 1 && stopped[0] === old, `界面清理抛错后旧实例必须恰停一次：${stopped.length} 次`);
		const uiBlock = blocks.find((block) => block.includes("界面清理失败"));
		assert(uiBlock, `界面清理异常必须单独留诊断：${JSON.stringify(blocks)}`);
		assert(
			uiBlock.includes("setEditorComponent") || uiBlock.includes("is not a function"),
			`界面诊断必须带真实错误：${uiBlock}`,
		);
		assert(
			!blocks.some((block) => block.includes("切换会话或目录时清理旧运行实例失败")),
			`停机成功时不得报停机失败：${JSON.stringify(blocks)}`,
		);
		// 交接后必须绑新身份：旧实例不得被 ensureRuntime 复用。
		await h.get("cmd:steward")("status", ctxFor("sess-ui-new"));
		assert(started.at(-1) !== old, "旧实例被复用：交接后仍命中旧 runtime");
		assert(started.at(-1).options.sessionId === "sess-ui-new", `新实例必须绑新会话：${started.at(-1).options.sessionId}`);
		assert(stopped.length === 1, `交接后不得再停旧实例：${stopped.length} 次`);

		// 双失败：界面清理抛错 + stopAndWait 拒绝。两类诊断必须各一条，界面日志不得预告停机结果。
		await h.get("cmd:steward")("attach", ctxFor("sess-ui-new"));
		const old2 = started.at(-1);
		stopStub = "reject";
		const beforeDouble = warningBlocks().length;
		await h.get("session_start")({ reason: "startup" }, ctxFor("sess-ui-new2"));
		const doubleBlocks = warningBlocks().slice(beforeDouble);
		const uiOnly = doubleBlocks.find((block) => block.includes("旧运行实例界面清理失败"));
		const stopOnly = doubleBlocks.find((block) => block.includes("切换会话或目录时清理旧运行实例失败"));
		assert(uiOnly && stopOnly, `双失败必须两类诊断各一条：${JSON.stringify(doubleBlocks)}`);
		assert(!uiOnly.includes("停机"), `界面日志不得预告停机结果：${uiOnly}`);
		assert(
			stopOnly.includes("旧会话：sess-ui-new") && stopOnly.includes("新会话：sess-ui-new2"),
			`停机失败诊断必须带新旧会话：${stopOnly}`,
		);
		assert(stopped.length === 2 && stopped.at(-1) === old2, `双失败下旧实例仍须恰停一次：${stopped.length} 次`);
		await h.get("cmd:steward")("status", ctxFor("sess-ui-new2"));
		assert(started.at(-1).options.sessionId === "sess-ui-new2", `双失败后交接仍须绑新会话：${started.at(-1)?.options.sessionId}`);
	} finally {
		stopStub = "off";
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		StewardRuntime.prototype.stopAndWait = originalStopAndWait;
		delete globalThis.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});


// ---------------------------------------------------------------- boss 直投失败：三处都不能吞掉回执
await check("deliverBossDirect：前台投递失败时三处都必须把回执留在缓冲里，恢复后按原序合成一次投出", async () => {
	const { StewardRuntime } = runtimeModule;
	const { mergeFollowUpTexts } = await load("workflow/followup-batch.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-direct-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const sent = [];
	const dead = { value: false };
	const runtime = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-direct",
		deliverToBoss: (text, delivery) => {
			sent.push({ text, delivery });
			return dead.value ? false : true;
		},
	});
	try {
		const segments = (text) => text.split("\n\n---\n\n");

		// A) boss 空闲 + 缓冲已有 2 条 + 投递失败：整段（含本次）留在缓冲里，顺序不变。
		runtime.config.bossDelivery = "queue";
		runtime.followUpBatcher.enqueue("boss", { text: "甲" });
		runtime.followUpBatcher.enqueue("boss", { text: "乙" });
		const mergedABC = mergeFollowUpTexts([{ text: "甲" }, { text: "乙" }, { text: "丙" }]);
		dead.value = true;
		runtime.delivery.deliverBossDirect("丙", false);
		assert(sent.length === 1 && sent.at(-1).text === mergedABC, `失败那次应按「已有 + 本次」合并投一次：${JSON.stringify(sent)}`);
		assert(runtime.followUpBatcher.count("boss") === 1, `失败后缓冲里应剩一条合成载荷，实际 ${runtime.followUpBatcher.count("boss")}`);

		// B) 恢复可达后 flush：一条合成载荷原样投出，且不会叠出双 `---`。
		dead.value = false;
		assert(runtime.flushFollowUps("boss") === true, "恢复可达后应投出并返回 true");
		assert(sent.length === 2, `恢复后应只补投一次，实际 ${sent.length}：${JSON.stringify(sent)}`);
		assert(sent.at(-1).text === mergedABC, `回填后正文必须与失败那次逐字相同：${JSON.stringify(sent.at(-1).text)}`);
		assert(segments(sent.at(-1).text).length === 3, `回填不得叠出多余分隔符：${JSON.stringify(sent.at(-1).text)}`);
		assert(runtime.followUpBatcher.count("boss") === 0, "投出后缓冲应清空");

		// C-1) 配置成 steer 时投不出去：降级留在缓冲，不丢（宁可下轮走 queue）。
		runtime.config.bossDelivery = "steer";
		dead.value = true;
		runtime.delivery.deliverBossDirect("急件一", false);
		assert(sent.at(-1).delivery === "steer", `应先按 steer 尝试：${JSON.stringify(sent.at(-1))}`);
		assert(runtime.followUpBatcher.count("boss") === 1, `steer 失败后必须降级留在缓冲，实际 ${runtime.followUpBatcher.count("boss")}`);
		dead.value = false;
		assert(runtime.flushFollowUps("boss") === true, "降级条目恢复可达后应能投出");
		assert(sent.at(-1).text === "急件一" && sent.at(-1).delivery === "queue", `降级条目应走 queue 投原文：${JSON.stringify(sent.at(-1))}`);
		assert(runtime.followUpBatcher.count("boss") === 0, "降级条目投出后缓冲应清空");

		// C-2) boss 在跑 + 连发到阈值：`enqueue` 交出的整段转入 steerBatcher，turn_end 刷出时投不出去必须整段回填。
		runtime.config.bossDelivery = "auto";
		runtime.setBossState("running");
		dead.value = true;
		const five = ["凑数一", "凑数二", "凑数三", "凑数四", "凑数五"];
		for (const text of five.slice(0, 4)) runtime.delivery.deliverBossDirect(text, false);
		assert(runtime.followUpBatcher.count("boss") === 4, `未到阈值应照常缓冲，实际 ${runtime.followUpBatcher.count("boss")}`);
		const mergedFive = mergeFollowUpTexts(five.map((text) => ({ text })));
		runtime.delivery.deliverBossDirect(five.at(-1), false);
		assert(runtime.followUpBatcher.count("boss") === 0 && runtime.steerBatcher.count("boss") === 5,
			`第 5 条应整段转入 steerBatcher 待 turn_end 合并注入：fu=${runtime.followUpBatcher.count("boss")}, steer=${runtime.steerBatcher.count("boss")}`);
		assert(runtime.flushSteers("boss") === false, "前台不可达时 flushSteers 应返回 false");
		assert(sent.at(-1).text === mergedFive && sent.at(-1).delivery === "steer", `turn_end 应尝试一次 steer 投递：${JSON.stringify(sent.at(-1))}`);
		assert(runtime.followUpBatcher.count("boss") === 1 && runtime.steerBatcher.count("boss") === 0,
			`steer 失败后必须整段回填一条至 followUpBatcher：fu=${runtime.followUpBatcher.count("boss")}, steer=${runtime.steerBatcher.count("boss")}`);
		dead.value = false;
		runtime.setBossState("idle");
		assert(runtime.flushFollowUps("boss") === true, "恢复可达后应投出");
		assert(sent.at(-1).text === mergedFive, `回填后 5 条必须原序保真：${JSON.stringify(sent.at(-1).text)}`);
		assert(segments(sent.at(-1).text).length === 5, "回填后仍是 5 条正文");
		assert(runtime.followUpBatcher.count("boss") === 0, "投出后缓冲应清空");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 暂离与召回：解雇 = 暂离，30 分钟窗口，整部门解散 ----
