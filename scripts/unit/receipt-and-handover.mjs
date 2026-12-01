import {
	mkdtempSync,
	rmSync,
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
		await report.execute("call", { text: "结果", to: "boss" });
		await report.execute("call", { text: "结果" });
		assert(events[0]?.escalate === (role === "reviewer" || role === "planner"), `${role} 越级权限不符`);
		assert(events[1]?.escalate === false, `${role} 默认应逐级上报`);
	}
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

// ---- 暂离与召回：解雇 = 暂离，30 分钟窗口，整部门解散 ----
