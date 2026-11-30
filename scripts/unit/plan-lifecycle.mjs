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
	const { dir, paths } = freshProject("config-legacy");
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
	let blocked = "";
	await runStewardCommand("hire", {
		runtime,
		ctx: { ui: { notify: (text) => { blocked = text; } } },
	}, "w1 --role worker");
	assert(runtime.draftPhase === "idle", "看历史计划不等于重新确认计划");
	runtime.stop();
});
