import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemberActiveTaskRef } from "./plan.ts";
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
	taskId: Type.Optional(Type.String({ description: "关联的任务编号（来自你状态块的 [TASKS]；名下仅有 1 条活跃工单时 done 交卷会自动绑定，有多条并行工单时必须显式传入）" })),
	kind: Type.Enum(["progress", "blocker", "done"], {
		description:
			"[必填] 汇报类型：done 表示该 taskId 已完成、提请上级验收并调 finish_task 结单；progress 表示长任务途中的阶段进展；blocker 表示发现的阻断问题或需上级介入的异常。",
	}),
	to: Type.Optional(
		Type.Enum(["up", "boss"], {
			description: "默认 up（按 taskId 派活人或直属上级路由）；boss 仅用于审查/规划/直属成员越级，或子部门部长/部门 worker 遇到重大严重问题（需配合 severity=\"critical\" 与 reason）",
		}),
	),
	severity: Type.Optional(
		Type.Enum(["normal", "critical"], {
			description: "严重级别：默认 normal；子部门部长或部门内普通 worker 越级 report 给 boss 时必须设为 critical 并填写 reason",
		}),
	),
	reason: Type.Optional(
		Type.String({
			description: "越级原因：子部门部长或部门内普通 worker 设 to=\"boss\" + severity=\"critical\" 时必填，说明为何不能先走直属上级（如父部长/本部门部长失联、安全/数据损坏级风险或严重冲突）",
		}),
	),
});

function reportDocsFor(role: string | undefined, department: string | undefined, parentDepartment?: string): {
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
} {
	const dept = (department ?? "").trim();
	const parentDept = (parentDepartment ?? "").trim();
	if (role === "manager") {
		if (parentDept) {
			return {
				description:
					`向「${parentDept}」部长或任务派活人汇报进展/问题/交卷（带 taskId 路由给派活人，不带则报父部长；kind 必填）。仅在父部长失联或重大严重风险时，才可传 to="boss" + severity="critical" + reason 越级上报（抄送父部长）。`,
				promptSnippet: `向「${parentDept}」部长或派活人汇报进展/问题/交卷(done)；极端情况可 critical+reason 越级报 boss。`,
				promptGuidelines: [
					"完成 taskId 调 report({ taskId, kind: \"done\", text }) 交卷（300 字内提炼结论，禁粘贴下属全文）；里程碑用 kind: \"progress\"；仅父部长失联或重大风险才 critical+reason 越级报 boss。",
				],
			};
		}
		return {
			description:
				"向上级或派活人汇报进展/问题/交卷（带 taskId 路由给派活人，不带则直报 boss；kind 必填）。",
			promptSnippet: "向任务派活人或 boss 汇报进展(progress)、问题(blocker)或交卷验收(done)。",
			promptGuidelines: [
				"完成 taskId 调 report({ taskId, kind: \"done\", text }) 交卷（300 字内提炼结论，禁粘贴下属全文）；里程碑用 kind: \"progress\"。",
			],
		};
	}
	if (!dept) {
		return {
			description:
				"向 boss 汇报进展(progress)、问题(blocker)或交卷验收(done + taskId)；kind 必填。",
			promptSnippet: "向 boss 汇报阶段进展(progress)、问题(blocker)或交卷验收(done)。",
			promptGuidelines: [
				"完成 taskId 调 report({ taskId, kind: \"done\", text }) 交卷（按模板 300 字内，禁贴原始日志）；里程碑用 kind: \"progress\"。",
			],
		};
	}
	if (role === "reviewer" || role === "planner") {
		return {
			description:
				`向「${dept}」部长或派活人汇报进展/问题/交卷（kind 必填）；重大阻断或架构风险可传 to="boss" 越级。`,
			promptSnippet: `向「${dept}」部长汇报进展/问题/交卷(done)，重大风险可传 to="boss" 越级上报。`,
			promptGuidelines: [
				"完成 taskId 调 report({ taskId, kind: \"done\", text }) 按模板交卷（禁贴原始日志）；重大风险可传 to=\"boss\"。",
			],
		};
	}
	return {
		description:
			`向「${dept}」部长汇报进展/问题/交卷（kind 必填）；仅极端严重情况可传 to="boss" + severity="critical" + reason 越级（抄送部长）。`,
		promptSnippet: `向「${dept}」部长汇报进展/问题/交卷(done)；仅极端严重情况可 critical+reason 越级报 boss。`,
		promptGuidelines: [
			"完成 taskId 调 report({ taskId, kind: \"done\", text }) 按模板交卷（300 字内，禁贴原始日志）；普通问题报部长，仅极端风险才 critical+reason 越级。",
		],
	};
}

export function createReportTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent,
	parentDepartment?: string,
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
) {
	const department = typeof departmentOrEmit === "function" ? undefined : departmentOrEmit;
	const emit = typeof departmentOrEmit === "function" ? departmentOrEmit : maybeEmit!;
	const dept = (department ?? "").trim();
	const parentDept = (parentDepartment ?? "").trim();
	const canAlwaysEscalate = role === "reviewer" || role === "planner" || !dept;
	const docs = reportDocsFor(role, department, parentDept);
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
			let taskId = params.taskId?.trim() || undefined;
			const rawKind = params.kind;
			if (rawKind !== "progress" && rawKind !== "blocker" && rawKind !== "done") {
				return refused('report 必须显式指定 kind（"done" 交卷验收 / "progress" 阶段进展 / "blocker" 问题阻断），不再默认 blocker。');
			}
			const reportKind = rawKind;
			if (reportKind === "done" && !taskId && listOwnOpenTasks) {
				const allOpen = listOwnOpenTasks().filter((t) => Boolean(t.taskId?.trim()));
				const active = allOpen.filter((t) => (t.state ?? "active") === "active");
				const runnable = allOpen.filter((t) => t.state === undefined || t.state === "active" || t.state === "queued");
				const candidates = active.length > 0 ? active : runnable.length > 0 ? runnable : allOpen;
				if (candidates.length === 1) {
					taskId = candidates[0]!.taskId.trim();
				} else if (candidates.length === 0) {
					return refused(
						'你当前没有待交卷的未结单工单，不能省略 taskId 调 report(kind="done")；若仅是回复上级 talk 询问请直接回复或改用 kind="progress"/"blocker"，若是正式工单交卷请显式传 taskId。',
					);
				} else {
					return refused(
						`你当前有 ${candidates.length} 条未结单任务（${candidates.map((t) => t.taskId).join("、")}），交卷 kind="done" 时必须显式传入 taskId。`,
					);
				}
			}
			const wantsBoss = params.to === "boss";
			const severity = params.severity === "critical" ? "critical" : "normal";
			const reason = params.reason?.trim() || undefined;

			let escalate = false;
			if (wantsBoss) {
				if (role === "manager" && dept && !parentDept) {
					// 一级部长的 report 本来就会直达 boss（无 taskId）或派活人（带 taskId）；
					// 再传 to="boss" 只会被静默受理却不标越级（R-11）。这里不能提 severity/reason，
					// 本分支先 return，写了也会被同一分支拦，只会让部长反复重试。
					return refused(
						`部长无需传 to="boss"：不带 taskId 的 report 会自动直达 boss，带 taskId 的 report 路由给派活人；直接调 report（不带 to）即可。`,
					);
				}
				if (role === "manager" && dept && parentDept) {
					if (severity === "critical" && reason) {
						escalate = true;
					} else {
						return refused(
							`拒绝越级：子部门部长平时请去掉 to="boss" 汇报给「${parentDept}」部长；仅在父部长失联或遇到极端严重情况时，才允许同时传 to="boss"、severity="critical" 与非空 reason 越级上报 boss。`,
						);
					}
				} else if (canAlwaysEscalate) {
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
