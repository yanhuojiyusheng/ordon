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
	DEFAULT_CONFIG,
	StewardRuntime,
	assert,
	check,
	freshProject,
	hireMembers,
	load,
	loadConfig,
	loadTeam,
	runStewardCommand,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

await check("M4：先校验再落盘 —— 非法 plan 输入不污染账本，合法 plan 更新并随结单归档报告", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m4-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	try {
		// 未建根任务前调 plan 直接报错，不产生脏记录
		const noRoot = runtime.updatePlan("boss", {
			steps: [
				{ title: "步骤一", status: "pending" },
				{ title: "步骤二", status: "pending" },
			],
		});
		assert(!noRoot.ok && /没有激活的根任务/.test(noRoot.message), `无根任务时应拒绝：${JSON.stringify(noRoot)}`);

		const rootTask = await runtime.createTask("boss", "重构计划系统", undefined, undefined, {
			files: ["src/workflow/task-plan.ts"],
			verify: "pnpm unit",
		});

		// 非法 plan（双 in_progress）不污染原快照
		const bad = runtime.updatePlan("boss", {
			steps: [
				{ title: "步骤一", status: "in_progress" },
				{ title: "步骤二", status: "in_progress" },
			],
		});
		assert(!bad.ok && runtime.bossActivePlan() === undefined, "非法 plan 不得污染账本");

		// 合法 plan 写入账本且不因漏打勾阻断结单，结单时自动将 ## Plan 写入报告
		const good = runtime.updatePlan("boss", {
			note: "核心改造完成",
			steps: [
				{ title: "梳理依赖", status: "done" },
				{ title: "迁移单测", status: "in_progress" },
			],
		});
		assert(good.ok && runtime.bossActivePlan()?.plan.steps.length === 2, `合法 plan 应生效：${JSON.stringify(good)}`);

		const closed = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done", summary: "全量完成" });
		assert(closed.ok && runtime.bossActivePlan() === undefined, `根任务结单应清空活跃 Plan：${JSON.stringify(closed)}`);
		assert(existsSync(closed.reportPath), "根任务结单应落盘报告");
		const reportText = readFileSync(closed.reportPath, "utf8");
		assert(
			reportText.includes("## Plan") &&
				reportText.includes("- [x] 梳理依赖") &&
				reportText.includes("- [-] 迁移单测") &&
				reportText.indexOf("## Plan") < reportText.indexOf("## Result"),
			`报告应在 ## Result 前归档最终 Plan 快照：\n${reportText}`,
		);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("M4：切树回退与 reload 恢复 Boss PlanEntry（兼容旧版 version:1 会话记录）", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { writePlanEntry, readPlanEntry } = await load("extension/plan-entry.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-m4b-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	try {
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType, data) => sm.appendCustomEntry(customType, data) };
		const fakeCtx = { sessionManager: sm };

		const rootTask = await runtime.createTask("boss", "分支回退测试");
		runtime.updatePlan("boss", {
			note: "初版",
			steps: [
				{ title: "第一步", status: "in_progress" },
				{ title: "第二步", status: "pending" },
			],
		});
		writePlanEntry(fakePi, {
			taskId: rootTask.taskId,
			task: runtime.currentTask,
			bossPlan: runtime.bossActivePlan()?.plan ?? null,
		});
		const leafV1 = sm.getLeafId();

		// 推进到第二步并记入新分支节点
		runtime.updatePlan("boss", {
			note: "二版",
			steps: [
				{ title: "第一步", status: "done" },
				{ title: "第二步", status: "in_progress" },
			],
		});
		writePlanEntry(fakePi, {
			taskId: rootTask.taskId,
			task: runtime.currentTask,
			bossPlan: runtime.bossActivePlan()?.plan ?? null,
		});
		assert(runtime.bossActivePlan()?.plan.steps[0].status === "done", "新分支首步已 done");

		// /tree 切回旧叶子节点：Boss 的 Plan 快照随之回滚到初版
		sm.branch(leafV1);
		const restored = readPlanEntry(fakeCtx);
		runtime.restoreBossBranchPlan(restored);
		const afterRollback = runtime.bossActivePlan()?.plan;
		assert(
			afterRollback?.note === "初版" && afterRollback.steps[0].status === "in_progress",
			`切树回滚后应恢复旧分支的 Plan 快照：${JSON.stringify(afterRollback)}`,
		);

		// 兼容旧版 version:1 entry：只读提取 task，不抛错
		const smLegacy = SessionManager.inMemory(dir);
		smLegacy.appendCustomEntry("steward-plan", { version: 1, phase: "confirmed", draft: { task: "旧会话遗留任务" } });
		const legacyRestored = readPlanEntry({ sessionManager: smLegacy });
		assert(legacyRestored?.task === "旧会话遗留任务" && legacyRestored.bossPlan === undefined, `旧 version:1 应平滑提取 task：${JSON.stringify(legacyRestored)}`);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("M10：/steward plan 优先打开视图「执行计划」页签，非交互或 --plain 回退完整纯文本步骤树", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m10-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	try {
		await runtime.createTask("boss", "多步架构升级");
		runtime.updatePlan("boss", {
			note: "推进中",
			steps: Array.from({ length: 8 }, (_, i) => ({
				title: `第 ${i + 1} 步关键动作`,
				status: i === 0 ? "done" : i === 1 ? "in_progress" : "pending",
			})),
		});

		const openedTabs = [];
		const notes = [];
		await runStewardCommand("plan", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: (tab) => {
				openedTabs.push(tab);
				return true;
			},
		});
		assert(openedTabs.length === 1 && openedTabs[0] === "plans" && notes.length === 0, `/steward plan 交互环境应直达视图 plans 页签：${JSON.stringify({ openedTabs, notes })}`);

		// 显式传 --plain 或非交互环境（openView 返回 false）输出完整步骤树文本
		await runStewardCommand("plan --plain", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: () => true,
		});
		assert(notes.length === 1 && notes[0].includes("1/8 steps · 推进中") && notes[0].includes("第 8 步关键动作"), `--plain 应输出完整 8 步计划树：\n${notes[0]}`);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("L2：旧配置里的 approvalTimeoutMs 仍能读，且不再出现在当前配置结构里", async () => {
	const { paths } = freshProject("config-legacy");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ approvalTimeoutMs: 1000, rackSize: 2 }), "utf8");
	assert(loadConfig(paths).rackSize === 2, "旧配置里的有效字段仍要读出来");
	assert(!("approvalTimeoutMs" in DEFAULT_CONFIG), "审批没有时限，配置结构里不该再留这个字段");
});

await check("真实扩展钩子：Boss create_task + plan + update_task + reload 后完整保留根任务与步骤树", async () => {
	const { default: install } = await load("extension/steward.js");
	const handlers = new Map();
	const branch = [];
	const notes = [];
	const fakePi = {
		on: (name, fn) => handlers.set(name, fn),
		registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def) => handlers.set(`tool:${def.name}`, def),
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(fakePi);
	assert(!handlers.has("tool:propose_plan") && !handlers.has("tool:finish"), "已彻底移除 propose_plan 与 finish 工具");
	assert(handlers.has("tool:plan") && handlers.has("tool:update_task"), "应注册 plan 与 update_task 工具");

	const dir = mkdtempSync(join(tmpdir(), "steward-ext-plan-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: (text) => notes.push(text),
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c, t) => t, bold: (t) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-plan", getEntries: () => branch },
	};
	try {
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
		await handlers.get("cmd:steward")("start 登录改造", ctx);

		const createTaskTool = handlers.get("tool:create_task");
		const planTool = handlers.get("tool:plan");
		const updateTaskTool = handlers.get("tool:update_task");
		const finishTaskTool = handlers.get("tool:finish_task");

		const created = await createTaskTool.execute("c1", { target: "boss", goal: "完成登录改造 v1", verify: "pnpm unit" }, undefined, undefined, ctx);
		assert(!created.isError && created.details?.target === "boss", `Boss 自建根任务应成功：${JSON.stringify(created)}`);
		const rootId = created.details.taskId;

		const planned = await planTool.execute("p1", {
			note: "先改后端鉴权",
			steps: [
				{ title: "核查鉴权中间件", status: "done" },
				{ title: "调整需求契约", status: "in_progress" },
				{ title: "验收收尾", status: "pending" },
			],
		}, undefined, undefined, ctx);
		assert(!planned.isError && planned.content[0].text === "Plan updated", `plan 工具应返回零 Token 常量回执：${JSON.stringify(planned)}`);

		const patched = await updateTaskTool.execute("u1", { taskId: rootId, goal: "完成登录改造 v2（支持 SSO）" }, undefined, undefined, ctx);
		assert(!patched.isError && /已更新(?:根)?任务/.test(patched.content[0].text), `update_task 应成功修订根任务：${JSON.stringify(patched)}`);

		// 触发 session reload：根任务与步骤树均不丢失
		await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await handlers.get("session_start")({ type: "session_start", reason: "reload" }, ctx);
		notes.length = 0;
		await handlers.get("cmd:steward")("plan --plain", ctx);
		assert(
			notes[0].includes("完成登录改造 v2（支持 SSO）") && notes[0].includes("1/3 steps · 先改后端鉴权"),
			`reload 后应保留更新后的根任务标题与 Plan 树：\n${notes[0]}`,
		);

		const finished = await finishTaskTool.execute("f1", { taskId: rootId, outcome: "done" }, undefined, undefined, ctx);
		assert(!finished.isError, `finish_task 应能结掉自身根任务：${JSON.stringify(finished)}`);
	} finally {
		await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});
