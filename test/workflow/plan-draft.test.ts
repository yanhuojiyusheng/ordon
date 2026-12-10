import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { formatPlanReceipt, normalizeStoredPlan, planCounts, renderPlanMarkdownSection, renderPlanTreeLines, validatePlanInput } from "../../src/workflow/task-plan.js";
import type { PlanStep, TaskPlanSnapshot } from "../../src/workflow/task-plan.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";

const must = <T,>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
/** Assert the validation passed and narrow the type by its discriminant (equivalent to the usability after the old assert(result.ok, …)). */
const okPlan = <T extends { ok: boolean },>(result: T, message: string): Extract<T, { ok: true }> => {
	expect(result.ok, message).toBeTruthy();
	if (!result.ok) throw new Error(message);
	return result as Extract<T, { ok: true }>;
};
/** Get step `index` (titles and assertion strings stay the same; only the possibly-empty index type is filled in). */
const stepAt = (steps: PlanStep[], index: number): PlanStep => must(steps[index], `缺少第 ${index} 步`);

// ---- The generic tri-state Plan model (task-plan.ts) ----
it("Plan 模型：全 pending 初建自动将首步置为 in_progress，传 [] 清空", () => {
	const initial = validatePlanInput({
		note: "  先摸清调用链  ",
		steps: [
			{ title: "  定位根因  ", status: "pending" },
			{ title: "实现修复", status: "pending" },
			{ title: "补齐单测", status: "pending" },
		],
	});
	const validInitial = okPlan(initial, `合法初建应通过：${JSON.stringify(initial)}`);
	expect(validInitial.note, "note 应去除首尾空白").toBe("先摸清调用链");
	expect(stepAt(validInitial.steps, 0).status === "in_progress" && stepAt(validInitial.steps, 0).title === "定位根因", "全 pending 时首步应自动提升为 in_progress").toBeTruthy();
	expect(stepAt(validInitial.steps, 1).status === "pending" && stepAt(validInitial.steps, 2).status === "pending", "其余步骤保持 pending").toBeTruthy();

	const progressed = validatePlanInput({
		steps: [
			{ title: "定位根因", status: "done" },
			{ title: "实现修复", status: "pending" },
		],
	});
	expect(progressed.ok && stepAt(progressed.steps, 1).status === "in_progress", "已完成首步且无 in_progress 时应自动推进首个 pending 为 in_progress").toBeTruthy();

	const allDone = validatePlanInput({
		steps: [
			{ title: "定位根因", status: "done" },
			{ title: "实现修复", status: "done" },
		],
	});
	expect(allDone.ok && allDone.steps.every((s) => s.status === "done"), "全部 done 时不再篡改状态").toBeTruthy();

	const cleared = validatePlanInput({ steps: [] });
	expect(cleared.ok && cleared.steps.length === 0, "传空数组应清空步骤表").toBeTruthy();
});

it("Plan 模型：同步校验不变量 —— 禁单步滥用、最多 8 步、最多 1 项 in_progress、禁换行与超长", () => {
	const singleStep = validatePlanInput({
		steps: [{ title: "改一行配置", status: "in_progress" }],
	});
	expect(!singleStep.ok && /trivial|single-step/.test(singleStep.message), `单步琐碎任务应拒绝建表：${JSON.stringify(singleStep)}`).toBeTruthy();

	const tooMany = validatePlanInput({
		steps: Array.from({ length: 9 }, (_, i) => ({ title: `步骤 ${i + 1}`, status: "pending" })),
	});
	expect(!tooMany.ok && /at most 8 steps/.test(tooMany.message), `超过 8 步应拒绝：${JSON.stringify(tooMany)}`).toBeTruthy();

	const twoActive = validatePlanInput({
		steps: [
			{ title: "步骤一", status: "in_progress" },
			{ title: "步骤二", status: "in_progress" },
		],
	});
	expect(!twoActive.ok && /in_progress/.test(twoActive.message), `多个 in_progress 应拒绝：${JSON.stringify(twoActive)}`).toBeTruthy();

	const badNoteNewline = validatePlanInput({
		note: "第一行\n第二行",
		steps: [
			{ title: "步骤一", status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	expect(!badNoteNewline.ok, "note 含换行应拒绝").toBeTruthy();

	const badNoteLong = validatePlanInput({
		note: "字".repeat(101),
		steps: [
			{ title: "步骤一", status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	expect(!badNoteLong.ok, "note 超过 100 字应拒绝").toBeTruthy();

	const badTitleNewline = validatePlanInput({
		steps: [
			{ title: "步骤\n换行", status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	expect(!badTitleNewline.ok, "步骤标题含换行应拒绝").toBeTruthy();

	const badTitleLong = validatePlanInput({
		steps: [
			{ title: "字".repeat(81), status: "pending" },
			{ title: "步骤二", status: "pending" },
		],
	});
	expect(!badTitleLong.ok, "步骤标题超过 80 字应拒绝").toBeTruthy();

	const badStatus = validatePlanInput({
		steps: [
			{ title: "步骤一", status: "skipped" },
			{ title: "步骤二", status: "pending" },
		],
	});
	expect(!badStatus.ok, "非三态 status 应拒绝").toBeTruthy();
});

it("Plan 模型：零 Token 常量回执、紧凑树形渲染、报告归档段落与落盘恢复", () => {
	const snap: TaskPlanSnapshot = {
		note: "阶段核心发现摘要",
		steps: [
			{ title: "已完成步骤", status: "done" },
			{ title: "当前聚焦步骤", status: "in_progress" },
			{ title: "待执行步骤", status: "pending" },
		],
		updatedAt: 123456,
		revision: 1,
	};
	const counts = planCounts(snap);
	expect(counts.done === 1 && counts.total === 3 && counts.current === "当前聚焦步骤", `计数应准确：${JSON.stringify(counts)}`).toBeTruthy();

	const receipt = formatPlanReceipt(snap, "t-101");
	expect(receipt, `对标 Codex 零 Token 常量回执，不回吐 ID 或步骤名：${receipt}`).toBe("Plan updated");
	expect(formatPlanReceipt(undefined, "t-101"), "清空回执应为常量 Plan cleared").toBe("Plan cleared");
	expect(formatPlanReceipt({ steps: [] }), "空数组回执应为常量 Plan cleared").toBe("Plan cleared");

	const tree = renderPlanTreeLines(snap).join("\n");
	expect(tree.includes("1/3 steps · 阶段核心发现摘要") &&
			tree.includes("└ ✓ 已完成步骤") &&
			tree.includes("  ● 当前聚焦步骤") &&
			tree.includes("  ○ 待执行步骤"), `树形渲染应符合三态布局：\n${tree}`).toBeTruthy();

	const md = must(renderPlanMarkdownSection(snap), "报告归档段落应可渲染");
	expect(md.includes("Progress: 1/3") && md.includes("- [x] 已完成步骤") && md.includes("- [-] 当前聚焦步骤") && md.includes("- [ ] 待执行步骤"), `报告归档 Markdown 格式应完整：\n${md}`).toBeTruthy();

	expect(normalizeStoredPlan({ steps: [] }), "空步骤落盘数据归一化为 undefined").toBe(undefined);
	const restored = normalizeStoredPlan(snap);
	expect(restored?.steps.length === 3 && restored.note === "阶段核心发现摘要", "有效落盘快照应完整还原").toBeTruthy();
	const legacySingle = normalizeStoredPlan({ steps: [{ title: "历史遗留单步", status: "in_progress" }] });
	expect(legacySingle?.steps.length, "历史落盘单步快照读取时仍安全兼容").toBe(1);
});

it("Plan 模型：对标 Codex 极简加固 —— completed/别名归一化、剥离序号与拒重、无变化幂等不升 revision", async () => {
	const codexStyle = validatePlanInput({
		explanation: "  发现鉴权依赖需先拆接口  ",
		plan: [
			{ step: "1. 梳理鉴权调用链", status: "completed" },
			{ step: "- [ ] 2) 拆分接口契约", status: "pending" },
			{ step: "3、v1.2 与 3.14 边界回归", status: "pending" },
		],
	});
	const codexOk = okPlan(codexStyle, `Codex 风格参数应无缝归一化通过：${JSON.stringify(codexStyle)}`);
	expect(codexOk.note, "explanation 应归一化为 note").toBe("发现鉴权依赖需先拆接口");
	const codexFirst = stepAt(codexOk.steps, 0);
	const codexSecond = stepAt(codexOk.steps, 1);
	const codexThird = stepAt(codexOk.steps, 2);
	expect(codexFirst.status === "done" && codexFirst.title === "梳理鉴权调用链", `completed 应转 done 且剥离序号：${JSON.stringify(codexFirst)}`).toBeTruthy();
	expect(codexSecond.status === "in_progress" && codexSecond.title === "拆分接口契约", `复选框与序号前缀一并剥离并自动推进首 pending：${JSON.stringify(codexSecond)}`).toBeTruthy();
	expect(codexThird.title, `不应误伤版本号与小数：${codexThird.title}`).toBe("v1.2 与 3.14 边界回归");

	const duplicate = validatePlanInput({
		steps: [
			{ title: "1. 定位根因", status: "done" },
			{ title: "- [ ] 定位根因", status: "in_progress" },
		],
	});
	expect(!duplicate.ok && /duplicate/.test(duplicate.message), `剥离前缀后同名的重复步骤应拦截：${JSON.stringify(duplicate)}`).toBeTruthy();

	const { dir } = freshProject("plan-idempotent");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	await runtime.createTask("boss", "验证幂等更新");
	const first = runtime.updatePlan("boss", {
		note: "初建",
		steps: [
			{ title: "定位问题", status: "in_progress" },
			{ title: "回归测试", status: "pending" },
		],
	});
	expect(first.ok && first.plan?.revision === 1 && first.message === "Plan updated", "首次更新 revision=1").toBeTruthy();
	const repeat = runtime.updatePlan("boss", {
		note: "初建",
		steps: [
			{ title: "1. 定位问题", status: "in_progress" },
			{ title: "回归测试", status: "pending" },
		],
	});
	expect(repeat.ok && repeat.plan?.revision === 1, `内容实质未变时不应重复写盘自增 revision：${JSON.stringify(repeat)}`).toBeTruthy();
});

it("空团队首建门禁：自建根单/plan/hire 放行，对成员派活/talk 在首批入册前硬拦", async () => {
	const { dir } = freshProject("empty-team-gate");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	expect(/still empty|first batch/.test(runtime.blockedByDraft() ?? ""), "空团队未立根任务时也应拦改文件与派活，防止跳过 create_task 绕过门禁").toBeTruthy();
	runtime.setTask("修 README 的错字");
	expect(/still empty|first batch/.test(runtime.blockedByDraft() ?? ""), "空团队立项后应拦成员派活与 talk").toBeTruthy();
	expect(runtime.hireBlock(), "首批未提交时 hire 必须放行").toBe(undefined);

	// With an empty team boss can create a root task and call plan normally
	const rootTask = await runtime.createTask("boss", "修 README 的错字");
	const planned = runtime.updatePlan("boss", {
		note: "先调研再招人",
		steps: [
			{ title: "读 README", status: "done" },
			{ title: "招募阿岩实施", status: "in_progress" },
		],
	});
	expect(planned.ok && planned.taskId === rootTask.taskId, `空团队下 Boss 自建根任务与 plan 应放行：${JSON.stringify(planned)}`).toBeTruthy();

	// Submit the first-batch hire request: it lands in approval and stays blocked meanwhile
	const asked = await runtime.hire([{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	expect(!asked.ok && runtime.pendingApproval(), "空团队首批应先立申请").toBeTruthy();
	expect(/user approval|用户批准/.test(runtime.blockedByDraft() ?? ""), "等审批时继续拦成员派活与 talk").toBeTruthy();
	expect(/already pending approval/.test(runtime.hireBlock() ?? ""), "已有待批申请时防重复提交").toBeTruthy();

	// After the user approves, everything opens up immediately and later tasks face no gate at all
	expect((await runtime.approveHire()).ok, "用户批准后应当入册").toBeTruthy();
	expect(runtime.blockedByDraft(), "首批入册后应放行").toBe(undefined);
	runtime.setTask("下一项新任务");
	expect(runtime.blockedByDraft(), "已有团队接新任务全程无门禁阻断").toBe(undefined);
});
