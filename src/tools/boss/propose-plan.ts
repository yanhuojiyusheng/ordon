import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import { proposePlanDialog } from "../../tui/dialog.js";
import { LONG_PLAN_HINT, PLAN_OVERFLOW_ROWS, planRowCount, renderPlanConfirmation } from "../../workflow/plan.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	task: Type.Optional(Type.String({ description: "用户原话；不传则用 /steward 时的任务" })),
	approach: Type.Optional(Type.String({ description: "一段话说明怎么拆这个任务" })),
	// 参与本次任务的现有成员和拟聘成员。
	members: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String({ description: "稳定 id（字母数字 . _ -）" }),
				codename: Type.String({ description: "叫出口的人名，别用岗位名" }),
				role: Type.Optional(Type.String({ description: "worker / reviewer / planner / manager，默认 worker" })),
				department: Type.Optional(Type.String({ description: "常驻部门名（跨任务保留，部长管理本部门）；留空 = 直属 boss" })),
				responsibility: Type.String({ description: "这个人负责什么（写边界，别写「协助」）" }),
			}),
		),
	),
	// 分步计划；只有 boss 自己看，成员不会收到。
	steps: Type.Optional(
		Type.Array(
			Type.Object({
				title: Type.String({ description: "这一步做什么" }),
				owner: Type.Optional(Type.String({ description: "负责人为计划中的成员 name 或亲自执行该步骤的 boss" })),
				done: Type.Optional(Type.String({ description: "怎么算这步做完了" })),
			}),
		),
	),
	acceptance: Type.Optional(Type.String({ description: "整体验收标准" })),
	boundaries: Type.Optional(Type.String({ description: "边界：不准碰什么" })),
	blocked: Type.Optional(Type.String({ description: "卡住怎么办，默认停下问用户" })),
});

export function createProposePlanTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry: (entry: PlanEntry) => void,
): ToolDefinition<typeof parameters> {
	return {
		name: "propose_plan",
		label: "Propose Plan",
		exposure: "model-only",
		description:
			"交编制计划（成员、分步计划和验收）供用户确认。确认后才可改文件、hire 或 create_task。花名册为空时列出首批拟聘成员，确认后先走 hire 审批组队；已有团队优先复用空闲成员，有角色缺口或可并行拆分时补充拟聘成员，实质性工作默认委派给团队，仅极简改动或全局把关步骤由 boss 亲自执行。",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const runtime = getRuntime(ctx);
			// 先校验再暂存（报告 M4）：一份坏草案不该把 phase 卡在 drafting。
			const staged = runtime.stageDraft(params);
			if (!staged.ok) {
				return {
					content: [{ type: "text", text: `草案还没成型：${staged.message}（这份没有暂存，改完再调一次）` }],
					details: { ok: false },
				};
			}
			const draft = staged.draft;
			writePlanEntry({ draft, phase: "drafting" });
			// 报告 M10：计划长到审批框装不下时，框里多一行告诉用户去哪看全文。
			const body = renderPlanConfirmation(draft);
			const tooLong = planRowCount(body) > PLAN_OVERFLOW_ROWS;
			if (tooLong) body.push("", LONG_PLAN_HINT);
			const decision = await proposePlanDialog(ctx, "编制计划 · 待确认", body, signal);
			if (decision === "aborted" || signal?.aborted) {
				return {
					content: [{ type: "text", text: "计划确认已中止，草案已保留。仍需用户确认后才能执行。" }],
					details: { ok: false, decision: "aborted", draft },
				};
			}
			if (decision === "confirm") {
				const applied = runtime.confirmDraft();
				if (!applied.ok) {
					return { content: [{ type: "text", text: `确认失败：${applied.message}` }], details: { ok: false }, isError: true };
				}
				writePlanEntry({ draft, phase: "confirmed", ...(runtime.confirmedAt ? { confirmedAt: runtime.confirmedAt } : {}) });
				return {
					content: [
						{
							type: "text",
							text: `计划已确认并写入 ${applied.path}。按计划推进，花名册为空时先调用 hire 组队。\n\n${renderPlanConfirmation(draft).join("\n")}`,
						},
					],
					details: { ok: true, decision, path: applied.path, draft },
				};
			}
			if (decision === "cancel") {
				// 报告 M4：取消是终态（cancelled），不是「回到 idle 解禁」。
				runtime.cancelDraft();
				// 取消相没有确认时间（restoreDraft 只在 confirmed 赋值），字段留空即「不写」。
				writePlanEntry({ draft, phase: "cancelled", ...(runtime.confirmedAt ? { confirmedAt: runtime.confirmedAt } : {}) });
				return {
					content: [
						{
							type: "text",
							text: "用户取消了这次任务，草案留在 .pi/steward/plan.draft.md。hire / create_task 现在仍然不可用：要重新开工得先交一份新草案（propose_plan）。",
						},
					],
					details: { ok: false, decision },
				};
			}
			return {
				content: [
					{
						type: "text",
						text: "用户选择「继续聊」：草案已暂存但没有落地，hire / create_task 仍然不可用。问清他想改哪里，改完再调 propose_plan。",
					},
				],
				details: { ok: false, decision, draft },
			};
		},
	};
}
