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
			"Content to report (markdown; keep a done submission within the length limit your role template states — ≤600 characters, ≤200 for reviewer — and write only, by the role template, the conclusion, changed files/risks, verification commands and results and open assumptions; never paste raw logs, full diffs or irrelevant statistics; for progress use 1-2 sentences on the milestone)",
	}),
	taskId: Type.Optional(Type.String({ description: "Related task number (from your [TASKS] status block; a done submission binds automatically when you have exactly 1 active ticket, and must be passed explicitly when you hold several parallel tickets)" })),
	kind: Type.Enum(["progress", "blocker", "done"], {
		description:
			"Required kind: done means that taskId is finished and ready for superior acceptance, pending a finish_task call to close it; progress means a milestone update in the middle of a long task; blocker means a blocking problem found or an anomaly needing superior involvement.",
	}),
	to: Type.Optional(
		Type.Enum(["up", "boss"], {
			description: "Defaults to up (routed by taskId to the assigner or your direct superior); boss is only for review/planning/escalation by direct members, or for a sub-department manager / department worker facing a critical problem (requires severity=\"critical\" and reason)",
		}),
	),
	severity: Type.Optional(
		Type.Enum(["normal", "critical"], {
			description: "Severity: defaults to normal; a sub-department manager or an ordinary worker in a department must set critical and fill in reason when reporting escalated to boss",
		}),
	),
	reason: Type.Optional(
		Type.String({
			description: "Escalation reason: required when a sub-department manager or a worker in a department passes to=\"boss\" + severity=\"critical\"; explain why the direct superior cannot be used first (e.g. the parent manager / department manager is unreachable, a security or data-corruption level risk, or a critical conflict)",
		}),
	),
});

function reportDocsFor(role: string | undefined, department: string | undefined, parentDepartment?: string): {
	description: string;
	promptSnippet: string;
} {
	const dept = (department ?? "").trim();
	const parentDept = (parentDepartment ?? "").trim();
	if (role === "manager") {
		if (parentDept) {
			return {
				description:
					`Report progress/problems/submission to the "${parentDept}" manager or the task assigner (a taskId routes it to the assigner, otherwise it goes to the parent manager; kind is required). Only when the parent manager is unreachable or there is a major serious risk may you pass to="boss" + severity="critical" + reason to escalate (the parent manager is cc'd).`,
				promptSnippet: `Report progress/blockers/submission(done) to the "${parentDept}" manager or assigner.`,
			};
		}
		return {
			description:
				"Report progress/problems/submission to your superior or the assigner (a taskId routes it to the assigner, otherwise it goes straight to boss; kind is required).",
			promptSnippet: "Report progress(progress), blockers(blocker) or submission(done) to the assigner or boss.",
		};
	}
	if (!dept) {
		return {
			description:
				"Report progress(progress), problems(blocker) or submission for acceptance(done + taskId) to boss; kind is required.",
			promptSnippet: "Report progress(progress), blockers(blocker) or submission(done) to boss.",
		};
	}
	if (role === "reviewer" || role === "planner") {
		return {
			description:
				`Report progress/problems/submission to the "${dept}" manager or the assigner (kind is required); for a major blocker or architecture risk you may pass to="boss" to escalate.`,
			promptSnippet: `Report progress/blockers/submission(done) to the "${dept}" manager; major risks may escalate with to="boss".`,
		};
	}
	return {
		description:
			`Report progress/problems/submission to the "${dept}" manager (kind is required); only in extremely serious cases may you pass to="boss" + severity="critical" + reason to escalate (the department manager is cc'd).`,
		promptSnippet: `Report progress/blockers/submission(done) to the "${dept}" manager.`,
	};
}

export function createReportTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent,
	parentDepartment?: string,
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	onReportedDone?: (taskId: string) => void,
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
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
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
			// 显式 taskId 是路由与结算声明：只认账本里确实派给自己的未结单工单。
			// 编号写错/属于他人时必须当场拒绝并给出可汇报编号，绝不回退到自动绑定或借该编号投递。
			if (taskId && listOwnOpenTasks) {
				const ownIds = listOwnOpenTasks().map((t) => t.taskId.trim()).filter(Boolean);
				if (!ownIds.includes(taskId)) {
					return refused(
						`拒绝汇报：任务 ${taskId} 不在你名下的未结单任务里（编号不存在、已结单或属于他人）。你当前可汇报的工单：${ownIds.length > 0 ? ownIds.join("、") : "无"}；请核对 [TASKS] 后传正确 taskId${ownIds.length === 1 ? "（仅此一条活跃工单时也可省略 taskId 自动绑定）" : ""}。`,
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

			if (reportKind === "done" && taskId) {
				onReportedDone?.(taskId);
			}

			const replyText =
				reportKind === "done"
					? `已提交任务${taskId ? ` ${taskId}` : ""} 验收报告，等待上级确认后调用 finish_task 结单（关联计划已自动归档，无需再调 plan；若无其他在途任务请直接结束本轮）。`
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
