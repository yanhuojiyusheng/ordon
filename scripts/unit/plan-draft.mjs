import {
	readFileSync,
} from "node:fs";
import {
	join,
} from "node:path";
import {
	StewardRuntime,
	assert,
	check,
	freshProject,
	normalizeDraft,
	planContext,
	planTitle,
	renderPlanConfirmation,
	renderPlanMarkdown,
	validateDraft,
} from "./lib/context.mjs";

// ---- 编制草案（plan gate） ----
await check("草案：缺字段补默认值，不让一次小失误整单失败", () => {
	const draft = normalizeDraft(
		{ members: [{ name: " w1 ", responsibility: " 改 README " }, { codename: "小满" }], steps: [{}, { title: "核对 diff", owner: "w1" }] },
		"修错字",
	);
	assert(draft.task === "修错字", `没回落任务：${draft.task}`);
	assert(draft.members[0].codename === "w1", "codename 应回落到 name");
	assert(draft.members[0].role === "worker", "role 默认 worker");
	assert(draft.members[0].department === "", "没写部门 = 直属 boss（空串）");
	assert(draft.members[1].name === "m2", `缺 name 应生成 m2：${draft.members[1].name}`);
	assert(draft.steps[1].title === "核对 diff", "步骤标题丢失");
	assert(draft.steps[0].title.startsWith("步骤"), "空步骤应有占位标题");
});

await check("草案：校验卡住空计划、重名、坏 name、没写职责、指派给外人", () => {
	const base = { task: "t", members: [], steps: [] };
	assert(!validateDraft(normalizeDraft(base, "t")).ok, "空计划应被拒");
	const ok = normalizeDraft(
		{ task: "t", members: [{ name: "w1", responsibility: "干活" }], steps: [{ title: "s", owner: "w1" }] },
		"t",
	);
	assert(validateDraft(ok).ok, "最小合法计划应通过");
	// 步骤指派给 boss 自己是常态（验收、核对 diff），不能当「外人」拒掉。
	const withBoss = normalizeDraft(
		{ task: "t", members: [{ name: "w1", responsibility: "干活" }], steps: [{ title: "改", owner: "w1" }, { title: "核对 diff", owner: "boss" }] },
		"t",
	);
	assert(validateDraft(withBoss).ok, `owner=boss 应放行：${JSON.stringify(validateDraft(withBoss))}`);
	for (const [label, draft] of [
		["重名", normalizeDraft({ task: "t", members: [{ name: "w1", responsibility: "a" }, { name: "w1", responsibility: "b" }] }, "t")],
		["坏 name", normalizeDraft({ task: "t", members: [{ name: "阿 岩", responsibility: "a" }] }, "t")],
		["没职责", normalizeDraft({ task: "t", members: [{ name: "w1" }] }, "t")],
		["指派外人", normalizeDraft({ task: "t", members: [{ name: "w1", responsibility: "a" }], steps: [{ title: "s", owner: "w9" }] }, "t")],
	]) {
		const verdict = validateDraft(draft);
		assert(!verdict.ok, `${label} 应被拒`);
	}
});

await check("草案：plan.md 是人读的，确认框是纯文本，注入块只给 boss", () => {
	const draft = normalizeDraft(
		{
			task: "修 README 错字",
			approach: "一个人改，一个人核",
			members: [{ name: "w1", codename: "阿岩", role: "worker", department: "docs", responsibility: "改 README" }],
			steps: [{ title: "改错字", owner: "w1", done: "recieve → receive" }],
			acceptance: "diff 只有一行",
			boundaries: "不碰 src/",
		},
		"x",
	);
	const md = renderPlanMarkdown(draft, "2026-01-01T00:00:00Z");
	for (const needle of ["# 编制计划", "## 成员", "阿岩", "## 计划", "验收：recieve → receive", "## 边界", "不碰 src/", "## 卡住怎么办", "停下问用户"]) {
		assert(md.includes(needle), `plan.md 缺 ${needle}`);
	}
	const confirm = renderPlanConfirmation(draft).join("\n");
	assert(confirm.includes("阿岩(w1) · worker/docs"), `确认框缺成员行：${confirm}`);
	const ctxText = planContext(draft);
	assert(ctxText.startsWith("[TASKS 0/1 done]") && !ctxText.includes("</PLAN>") && !ctxText.includes("<boundaries>"), `注入块应为纯 [TASKS] 游标段：${ctxText}`);
	assert(ctxText.includes("Current: step-1 · 改错字 @w1"), `注入块应展示 Current 与 step-1：${ctxText}`);
	assert(ctxText.includes("Done when: recieve → receive"), `注入块应保留当前步验收标准：${ctxText}`);
	assert(ctxText.includes("Boundaries: 不碰 src/"), `注入块应保留压缩边界：${ctxText}`);
	// 多步骤只展示 Current + Next，其余折叠并指路 get_task()。
	const multi = planContext(normalizeDraft({
		task: "大改造",
		steps: [
			{ title: "步骤一", owner: "boss", status: "done" },
			{ title: "步骤二", owner: "boss", done: "验证二" },
			{ title: "步骤三", owner: "boss" },
			{ title: "步骤四", owner: "boss" },
		],
	}, "t"));
	assert(multi.includes("[TASKS 1/4 done]") && multi.includes("Current: step-2") && multi.includes("Next: step-3"), `游标应推进到 step-2/step-3：${multi}`);
	assert(!multi.includes("步骤四") && multi.includes("1 other tasks omitted") && multi.includes("get_task()"), `后续步骤应折叠并提示 get_task()：${multi}`);
});

await check("草案：横幅标题按 40 字符截断", () => {
	assert(planTitle(undefined, undefined) === undefined, "没任务应返回 undefined");
	assert(planTitle(undefined, "  a \n b  ") === "a b", `空白应压平：${planTitle(undefined, "  a \n b  ")}`);
	const long = planTitle({ task: "x".repeat(80) }, undefined);
	assert(long.length === 40 && long.endsWith("…"), `长任务应截断到 40：${long}`);
});

await check("草案期：hire / talk 被硬拦，确认后才放行", async () => {
	const { dir } = freshProject("draft");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	assert(runtime.blockedByDraft() === undefined, "还没接活时不该拦");
	runtime.setTask("修 README 的错字");
	assert(runtime.draftPhase === "drafting", "接活后应进草案期");
	assert(/草案期/.test(runtime.blockedByDraft() ?? ""), "草案期应拦 hire/talk");
	runtime.stageDraft({ members: [{ name: "w1", codename: "阿岩", responsibility: "改 README" }], steps: [{ title: "改", owner: "w1" }] });
	assert(runtime.blockedByDraft() !== undefined, "只交草案还没确认时仍应拦");
	const applied = runtime.confirmDraft();
	assert(applied.ok, `确认失败：${applied.ok ? "" : applied.message}`);
	assert(runtime.draftPhase === "confirmed", "确认后应进 confirmed");
	// 计划确认 ≠ 可以开工：首批成员还没入册，hire 放行、talk 仍然拦着。
	const firstBatch = runtime.blockedByDraft() ?? "";
	assert(/团队还是空的|首批/.test(firstBatch), `确认后应先组队：${firstBatch}`);
	assert(runtime.hireBlock() === undefined, "首批未入册时 hire 必须放行（它正是去申请组队的动作）");
	const asked = await runtime.hire([{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	assert(!asked.ok && runtime.pendingApproval(), "首批应先立申请，不直接入册");
	assert(/用户批准/.test(runtime.blockedByDraft() ?? ""), "等审批时 talk 要继续拦");
	assert(/已经有一份待批准的雇佣申请/.test(runtime.hireBlock() ?? ""), "已有申请时不该重复提交");
	assert((await runtime.approveHire()).ok, "用户批准后应当入册");
	assert(runtime.blockedByDraft() === undefined, "首批入册后应放行 talk");
	const md = readFileSync(join(dir, ".pi/steward/plan.md"), "utf8");
	assert(md.includes("修 README 的错字"), "plan.md 没写任务");
	// 即使已有批准记录，取消后的运行状态也不能再指示开工。
	runtime.cancelDraft();
	const cancelled = runtime.stewardState()?.state ?? "";
	assert(cancelled.includes("planned=no") && cancelled.includes("已取消"), "已确认计划取消后应显示取消状态");
	assert(!cancelled.includes("按已确认的计划亲自执行"), "取消的计划不能继续指导执行");
	// 新一轮取消仍保留草案，方便用户参考。
	runtime.setTask("再来一次");
	runtime.stageDraft({ steps: [{ title: "重新想" }] });
	runtime.cancelDraft();
	assert(runtime.draftPhase === "cancelled", `取消后阶段应是 cancelled，实际 ${runtime.draftPhase}`);
	assert(runtime.currentDraft !== undefined, "取消后草案正文要留着（用户可能说「刚才那版改成 X」）");
	assert(/取消/.test(runtime.blockedByDraft() ?? ""), "取消后 hire/talk 仍应被拦");
	// 交新草案 = 重新开工：取消标记被清掉。
	const again = runtime.stageDraft({ steps: [{ title: "新计划" }] });
	assert(again.ok, "新草案应当可以暂存");
	assert(runtime.draftPhase === "drafting", "交新草案后回到 drafting");
});
