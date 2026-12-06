import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { refused, type EmitMemberEvent } from "./request.ts";

type ReportDetails =
	| { status: "submitted"; escalate: boolean; reportKind: "progress" | "blocker" | "done"; taskId?: string }
	| { status: "error"; ok: false };

const parameters = Type.Object({
	text: Type.String({
		minLength: 1,
		description:
			"要汇报的内容（markdown；done 交卷控制在 300 字内，只按角色模板写结论、改动文件/风险、验证命令与结果、未决假设，禁贴原始日志、完整 diff 或无关统计；progress 用 1-2 句写里程碑）",
	}),
	taskId: Type.Optional(Type.String({ description: "关联的任务编号（来自你状态块的 [TASKS]）；填了会精准路由给该任务的派活人（如某部门部长或 boss）" })),
	kind: Type.Enum(["progress", "blocker", "done"], {
		description:
			"[必填] 汇报类型：done 表示该 taskId 已完成、提请上级验收并调 finish_task 结单；progress 表示长任务途中的阶段进展；blocker 表示发现的阻断问题或需上级介入的异常。",
	}),
	to: Type.Optional(
		Type.Enum(["up", "boss"], {
			description: "默认 up（按 taskId 派活人或直属上级路由）；boss 仅用于审查/规划/直属成员越级，或普通 worker 遇到重大严重问题（需配合 severity=\"critical\" 与 reason）",
		}),
	),
	severity: Type.Optional(
		Type.Enum(["normal", "critical"], {
			description: "严重级别：默认 normal；部门内普通 worker 越级 report 给 boss 时必须设为 critical 并填写 reason",
		}),
	),
	reason: Type.Optional(
		Type.String({
			description: "越级原因：部门内普通 worker 设 to=\"boss\" + severity=\"critical\" 时必填，说明为何不能先走部长（如部长失联、安全/数据损坏级风险或严重冲突）",
		}),
	),
});

function reportDocsFor(role: string | undefined, department: string | undefined): {
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
} {
	const dept = (department ?? "").trim();
	if (role === "manager") {
		return {
			description:
				"向上级或任务派活人汇报进展、问题或交卷验收。带上 taskId 时会路由给该任务的派活人（例如其他部长或 boss）；不带 taskId 则直报 boss。任务做完务必用 kind=\"done\" + taskId 提请验收，等对方调 finish_task 结单。",
			promptSnippet: "向任务派活人或 boss 汇报进展(progress)、问题(blocker)或交卷验收(done)。",
			promptGuidelines: [
				"完成某条 taskId 后，必须调用 report({ taskId, kind: \"done\", text }) 提请派活人验收（控制在 300 字内提炼部门汇总结论，严禁整段粘贴下属报告或原始日志），等对方调 finish_task 结单（切勿反向 create_task 交卷）。",
				"长任务关键里程碑可用 report({ taskId, kind: \"progress\", text }) 用 1-2 句同步进展。",
			],
		};
	}
	if (!dept) {
		return {
			description:
				"向 boss 汇报阶段进展、发现的问题或提交任务验收（kind=\"done\" + taskId）。任务做完后用 report(kind=\"done\") 交卷，等 boss 确认无误后调用 finish_task 将任务从你的状态块中移除。",
			promptSnippet: "向 boss 汇报阶段进展(progress)、问题(blocker)或交卷验收(done)。",
			promptGuidelines: [
				"完成状态块 [TASKS] 中的某条 taskId 后，调用 report({ taskId, kind: \"done\", text }) 提请 boss 验收（按角色模板控制在 300 字内，禁贴原始命令输出或大段 diff），等 boss 调 finish_task 结单。",
				"长任务在关键里程碑主动用 kind=\"progress\" 简短同步（1-2 句）。",
			],
		};
	}
	if (role === "reviewer" || role === "planner") {
		return {
			description:
				`向「${dept}」部长或任务派活人汇报进展、问题或交卷验收（kind="done" + taskId）。作为 ${role}，发现重大阻断或关键架构风险时可随时传 to="boss" 越级上报。`,
			promptSnippet: `向「${dept}」部长汇报进展/问题/交卷(done)，重大风险可传 to="boss" 越级上报。`,
			promptGuidelines: [
				"完成 [TASKS] 中的某条 taskId 后，调用 report({ taskId, kind: \"done\", text }) 按模板精炼提请验收（禁贴原始日志或大段代码片段），等上级调 finish_task 结单。",
				"发现严重缺陷或需 boss 拍板的架构风险时，可传 to=\"boss\" 越级上报。",
			],
		};
	}
	return {
		description:
			`向「${dept}」部长汇报阶段进展、发现的问题或交卷验收（kind="done" + taskId）。平时只能报给本部门部长；仅在遇到极其严重或紧急情况（如部长失联、安全/数据损坏级风险或与 board 严重冲突）时，才允许传 to="boss" + severity="critical" + reason 越级上报（会抄送部长）。`,
		promptSnippet: `向「${dept}」部长汇报进展/问题/交卷(done)；仅极端严重情况可 critical+reason 越级报 boss。`,
		promptGuidelines: [
			"完成 [TASKS] 中的某条 taskId 后，调用 report({ taskId, kind: \"done\", text }) 按模板精炼提交交付物（控制在 300 字内，禁贴原始日志或完整 diff），等部长验收后调用 finish_task 结单。",
			"长任务在定位根因、完成核心改动等里程碑用 kind=\"progress\" 用 1-2 句同步进展。",
			"普通问题一律报给部长；只有极其严重的风险才用 to=\"boss\" + severity=\"critical\" + reason 越级上报。",
		],
	};
}

export function createReportTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent,
) {
	const department = typeof departmentOrEmit === "function" ? undefined : departmentOrEmit;
	const emit = typeof departmentOrEmit === "function" ? departmentOrEmit : maybeEmit!;
	const dept = (department ?? "").trim();
	const canAlwaysEscalate = role === "reviewer" || role === "planner" || !dept;
	const docs = reportDocsFor(role, department);
	return defineTool<typeof parameters, ReportDetails>({
		name: "report",
		label: "Report",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		promptGuidelines: docs.promptGuidelines,
		parameters,
		async execute(_id, params) {
			const text = String(params.text ?? "").trim();
			if (!text) return refused("report 的 text 不能为空");
			const taskId = params.taskId?.trim() || undefined;
			const rawKind = params.kind;
			if (rawKind !== "progress" && rawKind !== "blocker" && rawKind !== "done") {
				return refused('report 必须显式指定 kind（"done" 交卷验收 / "progress" 阶段进展 / "blocker" 问题阻断），不再默认 blocker。');
			}
			const reportKind = rawKind;
			const wantsBoss = params.to === "boss";
			const severity = params.severity === "critical" ? "critical" : "normal";
			const reason = params.reason?.trim() || undefined;

			let escalate = false;
			if (wantsBoss) {
				if (role === "manager" && dept) {
					// 部长的 report 本来就会直达 boss（无 taskId）或派活人（带 taskId）；
					// 再传 to="boss" 只会被静默受理却不标越级（R-11）。这里不能提 severity/reason，
					// 本分支先 return，写了也会被同一分支拦，只会让部长反复重试。
					return refused(
						`部长无需传 to="boss"：不带 taskId 的 report 会自动直达 boss，带 taskId 的 report 路由给派活人；直接调 report（不带 to）即可。`,
					);
				}
				if (canAlwaysEscalate) {
					escalate = role === "reviewer" || role === "planner";
				} else if (severity === "critical" && reason) {
					escalate = true;
				} else {
					return refused(
						`拒绝越级：部门内普通成员只有遇到极端严重情况时才可 report 给 boss，必须同时提供 severity="critical" 与非空 reason；普通汇报请去掉 to="boss" 发给本部门部长。`,
					);
				}
			}

			if (!emit({
				kind: "report",
				generation,
				text,
				escalate,
				reportKind,
				...(taskId ? { taskId } : {}),
				...(severity === "critical" ? { severity } : {}),
				...(reason ? { reason } : {}),
			})) {
				return refused("前台没接住这条汇报（连接已断），等它回来再试。");
			}

			const replyText =
				reportKind === "done"
					? `已提交任务${taskId ? ` ${taskId}` : ""} 验收报告，等待上级确认后调用 finish_task 结单。`
					: reportKind === "progress"
						? (escalate ? "已同步越级阶段进展，可继续推进剩余工作。" : "已向上级同步阶段进展，可继续推进剩余工作。")
						: (escalate ? "已提交越级上报给 boss。" : "已提交上报。");
			return {
				content: [{ type: "text", text: replyText }],
				details: { status: "submitted", escalate, reportKind, ...(taskId ? { taskId } : {}) },
			};
		},
	});
}
