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
	planModule,
	runStewardCommand,
	runtimeModule,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

// ---------------------------------------------------------------- M4：坏草案不污染状态
await check("M4：先校验再暂存 —— 坏草案不会把 phase 卡在 drafting", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m4-"));
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime.setTask("修 README");
	assert(runtime.draftPhase === "drafting", "接活后进草案期（这是被拦的正常状态）");
	// 坏草案：步骤指派给了不在名单里的人。
	const bad = runtime.stageDraft({
		members: [{ name: "w1", codename: "阿岩", responsibility: "改 README" }],
		steps: [{ title: "改文件", owner: "nobody" }],
	});
	assert(bad.ok === false, "结构不合法的草案应当被拒");
	assert(/不在草案成员里/.test(bad.message), `拒绝原因要具体：${bad.message}`);
	assert(runtime.currentDraft === undefined, "坏草案不该进运行时（否则 phase 被卡死）");
	assert(!existsSync(join(dir, ".pi/steward/plan.draft.md")), "坏草案也不该落盘");
	// 好草案照常：校验通过后暂存 + 落盘。
	const good = runtime.stageDraft({
		members: [{ name: "w1", codename: "阿岩", responsibility: "改 README" }],
		steps: [{ title: "改文件", owner: "w1" }],
	});
	assert(good.ok, `好草案应当通过：${good.ok ? "" : good.message}`);
	assert(runtime.currentDraft !== undefined, "好草案进运行时");
	const stashed = readFileSync(join(dir, ".pi/steward/plan.draft.md"), "utf8");
	assert(stashed.includes("改 README"), "草案正文要落到 plan.draft.md（M10 的看全文入口靠它）");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- M4：取消 / 恢复
await check("M4：取消后再 hire 被拒，切树恢复 cancelled 仍然被拦", async () => {
	const { StewardRuntime, assertOpen } = runtimeModule;
	void assertOpen;
	const dir = mkdtempSync(join(tmpdir(), "steward-m4b-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime.setTask("修 README");
	runtime.stageDraft({ members: [{ name: "w2", codename: "小满", responsibility: "写测试" }], steps: [{ title: "写", owner: "w2" }] });
	runtime.cancelDraft();
	assert(runtime.draftPhase === "cancelled", runtime.draftPhase);
	assert(/取消/.test(runtime.blockedByDraft() ?? ""), "取消后 talking/hire 的门控要还在");
	// 模拟「切树回来」：新运行时按 cancelled 恢复。
	const again = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	again.restoreDraft(runtime.currentDraft, "cancelled");
	assert(again.draftPhase === "cancelled", `恢复后的阶段应是 cancelled，实际 ${again.draftPhase}`);
	assert(/取消/.test(again.blockedByDraft() ?? ""), "切树恢复 cancelled 之后仍然要拦 hire/talk");
	runtime.stop();
	again.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- M10：长计划能看全
await check("M10：超长计划能被完整读出（审批框装不下时有 /steward plan 入口）", async () => {
	const plan = planModule;
	const steps = Array.from({ length: 30 }, (_, i) => ({
		title: `第 ${i + 1} 步：把第 ${i + 1} 节的细节补完（这一段故意写长一点，逼出换行）`,
		owner: "w1",
		done: `第 ${i + 1} 节的验收命令跑通`,
	}));
	const draft = plan.normalizeDraft(
		{ members: [{ name: "w1", codename: "阿岩", responsibility: "全都归我" }], steps, acceptance: "全部跑通" },
		"超长计划",
	);
	const body = plan.renderPlanConfirmation(draft);
	assert(plan.planRowCount(body) > plan.PLAN_OVERFLOW_ROWS, `这份应当被判超长：${plan.planRowCount(body)} 行`);
	// 关键：完整正文不会因为「框装不下」而被截断（以前只会看到框里的前 N 行）。
	const full = plan.renderPlanMarkdown(draft, "2026-01-01T00:00:00.000Z");
	assert(full.includes("第 30 步"), "渲染出的完整计划必须包含最后一步");
	assert(full.includes("第 1 步"), "也要包含第一步");
	const { proposePlanDialog } = await load("tui/dialog.js");
	const decision = await proposePlanDialog({
		hasUI: true,
		ui: {
			custom: (factory) => new Promise((resolve) => {
				const panel = factory({ terminal: { rows: 14 } }, { fg: (_color, text) => text }, undefined, resolve);
				const rendered = panel.render(72).join("\n");
				assert(rendered.includes("继续聊」后用 /steward plan 查看全文"), `短终端应保留看全文提示：${rendered}`);
				assert(!rendered.includes("第 30 步"), "正文应按可用高度截断");
				panel.handleInput("\x1b");
			}),
		},
	}, "编制计划", body);
	assert(decision === "refine", "Esc 应选择继续聊");
	let shown;
	await runStewardCommand("plan", {
		runtime: { currentDraft: draft, draftPhase: "drafting" },
		ctx: { ui: { notify: (text) => { shown = text; } } },
	});
	assert(shown.includes("第 1 步") && shown.includes("第 30 步"), "/steward plan 应显示当前分支的完整草案");
});

await check("L2：旧配置里的 approvalTimeoutMs 仍能读，且不再出现在当前配置结构里", async () => {
	const { paths } = freshProject("config-legacy");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ approvalTimeoutMs: 1000, rackSize: 2 }), "utf8");
	assert(loadConfig(paths).rackSize === 2, "旧配置里的有效字段仍要读出来");
	assert(!("approvalTimeoutMs" in DEFAULT_CONFIG), "审批没有时限，配置结构里不该再留这个字段");
});
await check("M9：当前分支没草案时，/steward plan 只读展示已确认计划，不复活也不会授权", async () => {
	const { dir, paths } = freshProject("plan-persisted");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.plan, "# 已确认的计划\n\n- 任务：把 README 的安装段补上\n- 确认时间（ISO）：2026-01-01T00:00:00.000Z\n", "utf8");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss() {} });
	runtime.start();
	assert(runtime.draftPhase === "idle" && runtime.currentDraft === undefined, "启动时不该凭空恢复草案");
	let shown = "";
	await runStewardCommand("plan", { runtime, ctx: { ui: { notify: (text) => { shown = text; } } } });
	assert(shown.includes("把 README 的安装段补上"), `应打印落盘的已确认计划：${shown}`);
	assert(runtime.draftPhase === "idle" && runtime.currentDraft === undefined, "只读展示不能把阶段改成 confirmed");
	await runStewardCommand("hire", {
		runtime,
		ctx: { ui: { notify: () => {} } },
	});
	assert(runtime.draftPhase === "idle", "看历史计划不等于重新确认计划");
	runtime.stop();
});

// ---------------------------------------------------------------- 建单#2：同任务重 start 保住草案
// 缺陷：草案期按 Esc「继续聊」后再 /steward start <同一任务文字>，setTask 无条件 restoreDraft(undefined)
// 把内存草案清空，随后的 session reload 只能从分支 entry 读到 undefined ⇒ /steward plan 报「还没有草案」。
// 断言矩阵按「实测值 vs 期望」逐条打印，②④⑦ 是最容易被改回去的三条。
const D2_DRAFT = {
	members: [{ name: "w1", codename: "阿岩", responsibility: "建登录页" }],
	steps: [{ title: "建页面", owner: "w1" }],
	acceptance: "能登录",
};
const d2state = (rt) => `${rt.draftPhase}/${rt.currentDraft ? "有草案" : "无草案"}/${rt.currentTask ?? "-"}`;

await check("建单#2：同任务重 start 保住草案、换任务/回切/取消/已确认都不复活、清空任务回 idle", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-d2-"));
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	// ① start A（草案期，无草案）
	runtime.setTask("加登录页");
	const s1 = d2state(runtime);
	assert(runtime.draftPhase === "drafting" && runtime.currentDraft === undefined, `① start A 应是 drafting/无草案，实际 ${s1}`);
	// 交草案（Esc「继续聊」= 草案留在内存，没有确认）
	const staged = runtime.stageDraft(D2_DRAFT);
	assert(staged.ok, `① 草案应能暂存：${staged.ok ? "" : staged.message}`);
	// ② 同一任务再 start：草案必须保住
	runtime.setTask("加登录页");
	const s2 = d2state(runtime);
	console.log(`  ② 同任务重 start：实测 ${s2}（期望 drafting/有草案/加登录页）`);
	assert(runtime.draftPhase === "drafting" && runtime.currentDraft !== undefined, `② 同任务重 start 必须保住草案，实际 ${s2}`);
	assert(runtime.currentTask === "加登录页", `② 任务文字不该被改，实际 ${runtime.currentTask}`);
	// ③ 换任务：清空
	runtime.setTask("加注册页");
	console.log(`  ③ 换任务：实测 ${d2state(runtime)}（期望 drafting/无草案/加注册页）`);
	assert(runtime.currentDraft === undefined && runtime.currentTask === "加注册页", `③ 换任务必须清空草案，实际 ${d2state(runtime)}`);
	// ④ A→B→A 同文字：不复活
	runtime.setTask("加登录页");
	console.log(`  ④ A→B→A：实测 ${d2state(runtime)}（期望 drafting/无草案/加登录页）`);
	assert(runtime.currentDraft === undefined, `④ 切回同一文字不能复活旧草案，实际 ${d2state(runtime)}`);
	// ⑥ 全新 idle 直接接 A：不复活
	const runtime3 = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime3.setTask("加登录页");
	console.log(`  ⑥ idle→A：实测 ${d2state(runtime3)}（期望 drafting/无草案/加登录页）`);
	assert(runtime3.draftPhase === "drafting" && runtime3.currentDraft === undefined, `⑥ idle 接活不该凭空有草案，实际 ${d2state(runtime3)}`);
	// ⑦ 已确认后同任务重 start：不复活
	runtime3.stageDraft(D2_DRAFT);
	const ok = runtime3.confirmDraft();
	assert(ok.ok, `⑦ 草案应能确认：${ok.ok ? "" : ok.message}`);
	runtime3.setTask("加登录页");
	console.log(`  ⑦ 已确认后同任务重 start：实测 ${d2state(runtime3)}（期望 drafting/无草案/加登录页）`);
	assert(runtime3.draftPhase === "drafting" && runtime3.currentDraft === undefined, `⑦ 已确认后同任务重 start 不能复活旧草案，实际 ${d2state(runtime3)}`);
	// ⑤ cancel 后同文字重 start：不复活
	const runtime2 = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime2.setTask("加登录页");
	runtime2.stageDraft(D2_DRAFT);
	runtime2.cancelDraft();
	runtime2.setTask("加登录页");
	console.log(`  ⑤ cancel 后重 start：实测 ${d2state(runtime2)}（期望 drafting/无草案/加登录页）`);
	assert(runtime2.draftPhase === "drafting" && runtime2.currentDraft === undefined, `⑤ cancel 后同文字重 start 不能复活草案，实际 ${d2state(runtime2)}`);
	// ⑩ 清空任务：idle
	runtime3.setTask(undefined);
	console.log(`  ⑩ 清空任务：实测 ${d2state(runtime3)}（期望 idle/无草案/-）`);
	assert(runtime3.draftPhase === "idle" && runtime3.currentDraft === undefined, `⑩ 清空任务应回 idle，实际 ${d2state(runtime3)}`);
	// ⑪ 同一任务连敲 3 次：草案一直在
	const runtime4 = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	runtime4.setTask("加登录页");
	runtime4.stageDraft(D2_DRAFT);
	for (let round = 1; round <= 3; round++) {
		runtime4.setTask("加登录页");
		const text = runtime4.currentDraft?.steps[0]?.title;
		console.log(`  ⑪ 第 ${round} 次重 start：实测 ${d2state(runtime4)}`);
		assert(runtime4.currentDraft !== undefined && text === "建页面", `⑪ 第 ${round} 次重 start 草案必须仍在，实际 ${d2state(runtime4)}`);
	}
	for (const rt of [runtime, runtime2, runtime3, runtime4]) rt.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("建单#2：/steward start 真实命令路径——同任务重 start 后分支 entry 仍带草案（reload 才读得回）", async () => {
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
	const dir = mkdtempSync(join(tmpdir(), "steward-d2cmd-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = {
		cwd: dir,
		hasUI: true,
		ui: {
			confirm: async () => true,
			notify: (text) => notes.push(text),
			// 草案弹窗：Esc「继续聊」
			custom: () => new Promise((resolve) => resolve("refine")),
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c, t) => t, bold: (t) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-d2", getEntries: () => branch },
	};
	const cmd = (args) => handlers.get("cmd:steward")(args, ctx);
	const reload = async () => {
		await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await handlers.get("session_start")({ type: "session_start", reason: "reload" }, ctx);
	};
	const head = () => branch.at(-1)?.data;
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await cmd("start 加登录页");
	assert(head()?.phase === "drafting" && head()?.draft === undefined, `首条 start 的 entry 不该带草案：${JSON.stringify(head())}`);
	const propose = handlers.get("tool:propose_plan");
	const params = { members: [{ name: "w1", codename: "阿岩", role: "worker", department: "docs", responsibility: "建登录页" }], steps: [{ title: "建页面", owner: "w1" }], acceptance: "能登录" };
	const proposed = await propose.execute("p1", params, undefined, undefined, ctx);
	assert(proposed.details?.decision === "refine", `草案弹窗应走「继续聊」：${JSON.stringify(proposed.details)}`);
	assert(head()?.phase === "drafting" && head()?.draft !== undefined, `Continue 之后 entry 应带草案：${JSON.stringify(head())}`);
	// 同任务再 start：branch 尾 entry 必须仍带草案（否则 reload 读不回来）
	await cmd("start 加登录页");
	assert(head()?.phase === "drafting" && head()?.draft !== undefined, `同任务重 start 后 entry 必须带草案，实际 ${JSON.stringify({ phase: head()?.phase, hasDraft: Boolean(head()?.draft) })}`);
	await reload();
	notes.length = 0;
	await cmd("plan");
	const shown = notes.join("\n");
	assert(shown.includes("任务：加登录页") && shown.includes("建页面") && shown.includes("验收：能登录"), `reload 后 /steward plan 应读到草案全文，实际 ${JSON.stringify(shown)}`);
	// 收尾：真 shutdown，别把 runtime 的定时器留给后面的用例。
	await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});
