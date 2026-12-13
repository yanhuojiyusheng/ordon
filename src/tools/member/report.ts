import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemberActiveTaskRef } from "./plan.ts";
import { refused, type EmitMemberEvent } from "./request.ts";

type ReportDetails =
	| { status: "submitted"; escalate: boolean; reportKind: "progress" | "blocker"; taskId?: string }
	| { status: "error"; ok: false };

const parameters = Type.Object({
	text: Type.String({
		minLength: 1,
		description:
			"Concise update or blocking issue (markdown; 1–2 sentences for progress milestones, or exact blocker details with what you need from your superior). Do NOT use report to submit finished tasks — use deliver instead.",
	}),
	taskId: Type.Optional(
		Type.String({
			description: "Optional related task ID from your [TASKS] block (routes the report to that task's assigner).",
		}),
	),
	kind: Type.Enum(["progress", "blocker"], {
		description:
			'Required kind: "progress" for a mid-task milestone update (non-interrupting), or "blocker" for a blocking issue/anomaly needing superior involvement. To submit finished work for acceptance, call deliver instead.',
	}),
	to: Type.Optional(
		Type.Enum(["up", "boss"], {
			description:
				'Defaults to "up" (routed by taskId to the assigner or your direct superior); "boss" is only for reviewer/direct-member escalation, or for a sub-department manager / department member facing a critical problem (requires severity="critical" and reason).',
		}),
	),
	severity: Type.Optional(
		Type.Enum(["normal", "critical"], {
			description:
				'Severity: defaults to "normal"; a sub-department manager or department member must set "critical" and fill in reason when escalating to boss.',
		}),
	),
	reason: Type.Optional(
		Type.String({
			description:
				'Escalation reason: required when a sub-department manager or department member passes to="boss" + severity="critical"; explain why the direct superior cannot handle it first.',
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
				description: `Report mid-task progress or blockers to the "${parentDept}" manager or task assigner (kind="progress" | "blocker"; use deliver for finished work). Only when the parent manager is unreachable or there is a critical risk may you pass to="boss" + severity="critical" + reason to escalate (parent manager is cc'd).`,
				promptSnippet: `Report mid-task progress or blockers to the "${parentDept}" manager or assigner.`,
			};
		}
		return {
			description:
				'Report mid-task progress or blockers to your superior or task assigner (kind="progress" | "blocker"; use deliver for finished work).',
			promptSnippet: "Report mid-task progress or blockers to the assigner or boss.",
		};
	}
	if (!dept) {
		return {
			description:
				'Report mid-task progress (kind="progress") or blocking issues (kind="blocker") to boss; use deliver to submit finished tasks.',
			promptSnippet: "Report mid-task progress or blockers to boss.",
		};
	}
	if (role === "reviewer") {
		return {
			description: `Report mid-task progress or blockers to the "${dept}" manager or assigner (kind="progress" | "blocker"; use deliver for finished reviews); for a major blocker or architecture risk you may pass to="boss" to escalate.`,
			promptSnippet: `Report mid-task progress or blockers to the "${dept}" manager; major risks may escalate with to="boss".`,
		};
	}
	return {
		description: `Report mid-task progress or blockers to the "${dept}" manager (kind="progress" | "blocker"; use deliver for finished work); only in critical cases may you pass to="boss" + severity="critical" + reason to escalate (department manager is cc'd).`,
		promptSnippet: `Report mid-task progress or blockers to the "${dept}" manager.`,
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
	const canAlwaysEscalate = role === "reviewer" || !dept;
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
			if (!text) return refused("report text cannot be empty");
			const taskId = params.taskId?.trim() || undefined;
			const rawKind = params.kind as string | undefined;
			if (rawKind === "done") {
				return refused(
					'report no longer accepts kind="done" — it is only for mid-task "progress" or "blocker" updates. Call the deliver tool to formally submit finished work for acceptance.',
				);
			}
			if (rawKind !== "progress" && rawKind !== "blocker") {
				return refused(
					'report must set kind explicitly ("progress" for milestone updates or "blocker" for blocking issues). Use deliver to submit finished work.',
				);
			}
			const reportKind: "progress" | "blocker" = rawKind;

			if (taskId && listOwnOpenTasks) {
				const ownIds = listOwnOpenTasks().map((t) => t.taskId.trim()).filter(Boolean);
				if (!ownIds.includes(taskId)) {
					return refused(
						`Refused: task ${taskId} is not among your unfinished tasks (unknown id, already closed, or belonging to someone else). Tasks you may report on: ${ownIds.length > 0 ? ownIds.join(", ") : "none"}; check [TASKS] and pass the right taskId.`,
					);
				}
			}

			const wantsBoss = params.to === "boss";
			const severity = params.severity === "critical" ? "critical" : "normal";
			const reason = params.reason?.trim() || undefined;

			let escalate = false;
			if (wantsBoss) {
				if (role === "manager" && dept && !parentDept) {
					return refused(
						'A manager need not pass to="boss": report without taskId goes straight to boss and report with taskId routes to the assigner; just call report without to.',
					);
				}
				if (role === "manager" && dept && parentDept) {
					if (severity === "critical" && reason) {
						escalate = true;
					} else {
						return refused(
							`Escalation refused: a sub-department manager should normally drop to="boss" and report to the "${parentDept}" manager; only when the parent manager is unreachable or the situation is extremely serious may you pass to="boss", severity="critical" and a non-empty reason to escalate to boss.`,
						);
					}
				} else if (canAlwaysEscalate) {
					escalate = role === "reviewer";
				} else if (severity === "critical" && reason) {
					escalate = true;
				} else {
					return refused(
						'Escalation refused: ordinary department members may report to boss only in extremely serious situations, passing severity="critical" and a non-empty reason; for normal reporting drop to="boss" and send to your own department manager.',
					);
				}
			}

			if (
				!emit({
					kind: "report",
					generation,
					text,
					escalate,
					reportKind,
					...(taskId ? { taskId } : {}),
					...(severity === "critical" ? { severity } : {}),
					...(reason ? { reason } : {}),
				})
			) {
				return refused("The front-end did not pick up this report (connection closed); try again when it is back.");
			}

			const replyText =
				reportKind === "progress"
					? escalate
						? "Milestone escalated to boss; continue with the remaining work."
						: "Milestone synced to your superior; continue with the remaining work."
					: escalate
						? "Blocker escalated to boss."
						: "Blocker reported.";
			return {
				content: [{ type: "text", text: replyText }],
				details: { status: "submitted", escalate, reportKind, ...(taskId ? { taskId } : {}) },
			};
		},
	});
}
