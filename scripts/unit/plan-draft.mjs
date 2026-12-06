import {
	StewardRuntime,
	assert,
	check,
	formatPlanReceipt,
	freshProject,
	normalizeStoredPlan,
	planCounts,
	renderPlanMarkdownSection,
	renderPlanTreeLines,
	validatePlanInput,
} from "./lib/context.mjs";

// ---- 通用三态 Plan 模型（task-plan.ts） ----
await check("Plan 模型：全 pending 初建自动将首步置为 in_progress，传 [] 清空", () => {
	const initial = validatePlanInput({
		note: "  先摸清调用链  ",
		steps: [
			{ title: "  定位根因  ", status: "pending" },
			{ title: "实现修复", status: "pending" },
			{ title: "补齐单测", status: "pending" },
		],
	});
	assert(initial.ok, `合法初建应通过：${JSON.stringify(initial)}`);
	assert(initial.note === "先摸清调用链", "note 应去除首尾空白");
	assert(initial.steps[0].status === "in_progress" && initial.steps[0].title === "定位根因", "全 pending 时首步应自动提升为 in_progress");
	assert(initial.steps[1].status === "pending" && initial.steps[2].status === "pending", "其余步骤保持 pending");

	const progressed = validatePlanInput({
		steps: [
			{ title: "定位根因", status: "done" },
			{ title: "实现修复", status: "pending" },
		],
	});
	assert(progressed.ok && progressed.steps[1].status === "in_progress", "已完成首步且无 in_progress 时应自动推进首个 pending 为 in_progress");

	const allDone = validatePlanInput({
		steps: [
			{ title: "定位根因", status: "done" },
			{ title: "实现修复", status: "done" },
		],
	});
	assert(allDone.ok && allDone.steps.every((s) => s.status === "done"), "全部 done 时不再篡改状态");

	const cleared = validatePlanInput({ steps: [] });
	assert(cleared.ok && cleared.steps.length === 0, "传空数组应清空步骤表");
});

await check("Plan 模型：同步校验不变量 —— 禁单步滥用、最多 8 步、最多 1 项 in_progress、禁换行与超长", () => {
	const singleStep = validatePlanInput({
		steps: [{ title: "改一行配置", status: "in_progress" }],
	});
	assert(!singleStep.ok && /单步|严禁/.test(singleStep.message), `单步琐碎任务应拒绝建表：${JSON.stringify(singleStep)}`);

	const tooMany = validatePlanInput({
		steps: Array.from({ length: 9 }, (_, i) => ({ title: `步骤 ${i + 1}`, status: "pending" })),
	});
	assert(!tooMany.ok && /最多/.test(tooMany.message), `超过 8 步应拒绝：${JSON.stringify(tooMany)}`);

	const twoActive = validatePlanInput({
		steps: [
			{ title: "步骤一", status: "in_progress" },
			{ title: "步骤二", status: "in_progress" },
		],
	});
	assert(!twoActive.ok && /in_progress/.test(twoActive.message), `多个 in_progress 应拒绝：${JSON.stringify(twoActive)}`);

	const badNoteNewline = validatePlanInput({
		note: "第一行\n第二行",
		steps: [
			{ title: "步骤一", status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	assert(!badNoteNewline.ok, "note 含换行应拒绝");

	const badNoteLong = validatePlanInput({
		note: "字".repeat(101),
		steps: [
			{ title: "步骤一", status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	assert(!badNoteLong.ok, "note 超过 100 字应拒绝");

	const badTitleNewline = validatePlanInput({
		steps: [
			{ title: "步骤\n换行", status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	assert(!badTitleNewline.ok, "步骤标题含换行应拒绝");

	const badTitleLong = validatePlanInput({
		steps: [
			{ title: "字".repeat(81), status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	assert(!badTitleLong.ok, "步骤标题超过 80 字应拒绝");

	const badStatus = validatePlanInput({
		steps: [
			{ title: "步骤一", status: "skipped" },
			{ title: "步骤二", status: "pending" },
		],
	});
	assert(!badStatus.ok, "非三态 status 应拒绝");
});

await check("Plan 模型：零 Token 常量回执、紧凑树形渲染、报告归档段落与落盘恢复", () => {
	const snap = {
		note: "阶段核心发现摘要",
		steps: [
			{ title: "已完成步骤", status: "done" },
			{ title: "当前聚焦步骤", status: "in_progress" },
			{ title: "待执行步骤", status: "pending" },
		],
		updatedAt: 123456,
	};
	const counts = planCounts(snap);
	assert(counts.done === 1 && counts.total === 3 && counts.current === "当前聚焦步骤", `计数应准确：${JSON.stringify(counts)}`);

	const receipt = formatPlanReceipt(snap, "t-101");
	assert(receipt === "Plan updated", `对标 Codex 零 Token 常量回执，不回吐 ID 或步骤名：${receipt}`);
	assert(formatPlanReceipt(undefined, "t-101") === "Plan cleared", "清空回执应为常量 Plan cleared");
	assert(formatPlanReceipt({ steps: [] }) === "Plan cleared", "空数组回执应为常量 Plan cleared");

	const tree = renderPlanTreeLines(snap).join("\n");
	assert(
		tree.includes("1/3 steps · 阶段核心发现摘要") &&
			tree.includes("└ ✓ 已完成步骤") &&
			tree.includes("  ● 当前聚焦步骤") &&
			tree.includes("  ○ 待执行步骤"),
		`树形渲染应符合三态布局：\n${tree}`,
	);

	const md = renderPlanMarkdownSection(snap);
	assert(md.includes("进度：1/3") && md.includes("- [x] 已完成步骤") && md.includes("- [-] 当前聚焦步骤") && md.includes("- [ ] 待执行步骤"), `报告归档 Markdown 格式应完整：\n${md}`);

	assert(normalizeStoredPlan({ steps: [] }) === undefined, "空步骤落盘数据归一化为 undefined");
	const restored = normalizeStoredPlan(snap);
	assert(restored?.steps.length === 3 && restored.note === "阶段核心发现摘要", "有效落盘快照应完整还原");
	const legacySingle = normalizeStoredPlan({ steps: [{ title: "历史遗留单步", status: "in_progress" }] });
	assert(legacySingle?.steps.length === 1, "历史落盘单步快照读取时仍安全兼容");
});

await check("Plan 模型：对标 Codex 极简加固 —— completed/别名归一化、剥离序号与拒重、无变化幂等不升 revision", async () => {
	const codexStyle = validatePlanInput({
		explanation: "  发现鉴权依赖需先拆接口  ",
		plan: [
			{ step: "1. 梳理鉴权调用链", status: "completed" },
			{ step: "- [ ] 2) 拆分接口契约", status: "pending" },
			{ step: "3、v1.2 与 3.14 边界回归", status: "pending" },
		],
	});
	assert(codexStyle.ok, `Codex 风格参数应无缝归一化通过：${JSON.stringify(codexStyle)}`);
	assert(codexStyle.note === "发现鉴权依赖需先拆接口", "explanation 应归一化为 note");
	assert(codexStyle.steps[0].status === "done" && codexStyle.steps[0].title === "梳理鉴权调用链", `completed 应转 done 且剥离序号：${JSON.stringify(codexStyle.steps[0])}`);
	assert(codexStyle.steps[1].status === "in_progress" && codexStyle.steps[1].title === "拆分接口契约", `复选框与序号前缀一并剥离并自动推进首 pending：${JSON.stringify(codexStyle.steps[1])}`);
	assert(codexStyle.steps[2].title === "v1.2 与 3.14 边界回归", `不应误伤版本号与小数：${codexStyle.steps[2].title}`);

	const duplicate = validatePlanInput({
		steps: [
			{ title: "1. 定位根因", status: "done" },
			{ title: "- [ ] 定位根因", status: "in_progress" },
		],
	});
	assert(!duplicate.ok && /重复/.test(duplicate.message), `剥离前缀后同名的重复步骤应拦截：${JSON.stringify(duplicate)}`);

	const { dir } = freshProject("plan-idempotent");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	try {
		await runtime.createTask("boss", "验证幂等更新");
		const first = runtime.updatePlan("boss", {
			note: "初建",
			steps: [
				{ title: "定位问题", status: "in_progress" },
				{ title: "回归测试", status: "pending" },
			],
		});
		assert(first.ok && first.plan?.revision === 1 && first.message === "Plan updated", "首次更新 revision=1");
		const repeat = runtime.updatePlan("boss", {
			note: "初建",
			steps: [
				{ title: "1. 定位问题", status: "in_progress" },
				{ title: "回归测试", status: "pending" },
			],
		});
		assert(repeat.ok && repeat.plan?.revision === 1, `内容实质未变时不应重复写盘自增 revision：${JSON.stringify(repeat)}`);
	} finally {
		runtime.stop();
	}
});

await check("空团队首建门禁：自建根单/plan/hire 放行，对成员派活/talk 在首批入册前硬拦", async () => {
	const { dir } = freshProject("empty-team-gate");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	try {
		assert(/团队还是空的|首批/.test(runtime.blockedByDraft() ?? ""), "空团队未立根任务时也应拦改文件与派活，防止跳过 create_task 绕过门禁");
		runtime.setTask("修 README 的错字");
		assert(/团队还是空的|首批/.test(runtime.blockedByDraft() ?? ""), "空团队立项后应拦成员派活与 talk");
		assert(runtime.hireBlock() === undefined, "首批未提交时 hire 必须放行");

		// 空团队下 Boss 可正常自建根任务并调用 plan
		const rootTask = await runtime.createTask("boss", "修 README 的错字");
		const planned = runtime.updatePlan("boss", {
			note: "先调研再招人",
			steps: [
				{ title: "读 README", status: "done" },
				{ title: "招募阿岩实施", status: "in_progress" },
			],
		});
		assert(planned.ok && planned.taskId === rootTask.taskId, `空团队下 Boss 自建根任务与 plan 应放行：${JSON.stringify(planned)}`);

		// 提交首批雇佣申请：落入审批，期间继续拦截
		const asked = await runtime.hire([{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
		assert(!asked.ok && runtime.pendingApproval(), "空团队首批应先立申请");
		assert(/用户批准/.test(runtime.blockedByDraft() ?? ""), "等审批时继续拦成员派活与 talk");
		assert(/已经有一份待批准的雇佣申请/.test(runtime.hireBlock() ?? ""), "已有待批申请时防重复提交");

		// 用户批准后立即全面放行，后续新任务全程零门禁
		assert((await runtime.approveHire()).ok, "用户批准后应当入册");
		assert(runtime.blockedByDraft() === undefined, "首批入册后应放行");
		runtime.setTask("下一项新任务");
		assert(runtime.blockedByDraft() === undefined, "已有团队接新任务全程无门禁阻断");
	} finally {
		runtime.stop();
	}
});
