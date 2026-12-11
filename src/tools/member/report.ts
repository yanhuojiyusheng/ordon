import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemberActiveTaskRef } from "./plan.ts";
import { refused, type EmitMemberEvent } from "./request.ts";
import { DONE_REPORT_MAX_CHARS, doneReportMaxChars } from "../../workflow/report.ts";

type ReportDetails =
	| { status: "submitted"; escalate: boolean; reportKind: "progress" | "blocker" | "done"; taskId?: string }
	| { status: "error"; ok: false };

const parameters = Type.Object({
	text: Type.String({
		minLength: 1,
		description:
			"Content to report (markdown; keep a done submission within the length limit your role template states — ≤600 characters, ≤6000 for explorer investigation reports — and write only, by the role template, the conclusion, changed files/risks, verification commands and results and open assumptions; never paste raw logs, full diffs or irrelevant statistics; for progress use 1-2 sentences on the milestone)",
	}),
	taskId: Type.Optional(Type.String({ description: "Related task number (from your [TASKS] status block; a done submission binds automatically when you have exactly 1 active ticket, and must be passed explicitly when you hold several parallel tickets)" })),
	kind: Type.Enum(["progress", "blocker", "done"], {
		description:
			"Required kind: done means that taskId is finished and ready for superior acceptance, pending a finish_task call to close it; progress means a milestone update in the middle of a long task; blocker means a blocking problem found or an anomaly needing superior involvement.",
	}),
	to: Type.Optional(
		Type.Enum(["up", "boss"], {
			description: "Defaults to up (routed by taskId to the assigner or your direct superior); boss is only for reviewer/direct-member escalation, or for a sub-department manager / department worker facing a critical problem (requires severity=\"critical\" and reason)",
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
	if (role === "reviewer") {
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
			let taskId = params.taskId?.trim() || undefined;
			const rawKind = params.kind;
			if (rawKind !== "progress" && rawKind !== "blocker" && rawKind !== "done") {
				return refused('report must set kind explicitly ("done" submit for review / "progress" milestone / "blocker" blocking issue); it no longer defaults to blocker.');
			}
			const reportKind = rawKind;
			const maxChars = doneReportMaxChars(role);
			if (reportKind === "done" && text.length > maxChars) {
				const limitLabel = maxChars === DONE_REPORT_MAX_CHARS ? "done" : `${role ?? "done"}`;
				return refused(
					`report(done) body is ${text.length} characters, over the ${maxChars}-character ${limitLabel} limit; distil it to the fixed delivery template (conclusion, changed files/risks, verification, assumptions) and resubmit; progress/blocker reports are not capped.`,
				);
			}
			if (reportKind === "done" && !taskId && listOwnOpenTasks) {
				const allOpen = listOwnOpenTasks().filter((t) => Boolean(t.taskId?.trim()));
				const active = allOpen.filter((t) => (t.state ?? "active") === "active");
				const runnable = allOpen.filter((t) => t.state === undefined || t.state === "active" || t.state === "queued");
				const candidates = active.length > 0 ? active : runnable.length > 0 ? runnable : allOpen;
				if (candidates.length === 1) {
					taskId = candidates[0]!.taskId.trim();
				} else if (candidates.length === 0) {
					return refused(
						'You have no unfinished ticket awaiting submission, so you cannot omit taskId in report(kind="done"); if you are only answering a superior talk question, reply directly or use kind="progress"/"blocker"; to formally submit a ticket, pass taskId explicitly.',
					);
				} else {
					return refused(
						`You have ${candidates.length} unfinished tasks (${candidates.map((t) => t.taskId).join(", ")}); when submitting kind="done" you must pass taskId explicitly.`,
					);
				}
			}
			// An explicit taskId is the routing and settlement declaration: only accept an unfinished ticket actually assigned to this member in the ledger.
			// A wrong id or someone else's must be refused on the spot with the reportable ids, and must never fall back to auto-binding or delivery under that id.
			if (taskId && listOwnOpenTasks) {
				const ownIds = listOwnOpenTasks().map((t) => t.taskId.trim()).filter(Boolean);
				if (!ownIds.includes(taskId)) {
					return refused(
						`Refused: task ${taskId} is not among your unfinished tasks (unknown id, already closed, or belonging to someone else). Tasks you may report on: ${ownIds.length > 0 ? ownIds.join(", ") : "none"}; check [TASKS] and pass the right taskId${ownIds.length === 1 ? " (with exactly one active ticket you may omit taskId and it binds automatically)" : ""}.`,
					);
				}
			}
			const wantsBoss = params.to === "boss";
			const severity = params.severity === "critical" ? "critical" : "normal";
			const reason = params.reason?.trim() || undefined;

			let escalate = false;
			if (wantsBoss) {
				if (role === "manager" && dept && !parentDept) {
					// A top-level manager's report already goes straight to boss (no taskId) or to the assigner (with taskId);
					// passing to="boss" again is only silently accepted without marking escalation (R-11). Do not mention severity/reason here:
					// this branch returns first, so writing them would trip the same branch and only make the manager retry.
					return refused(
						`A manager need not pass to="boss": report without taskId goes straight to boss and report with taskId routes to the assigner; just call report without to.`,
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
						`Escalation refused: ordinary department members may report to boss only in extremely serious situations, passing severity="critical" and a non-empty reason; for normal reporting drop to="boss" and send to your own department manager.`,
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
				return refused("The front-end did not pick up this report (connection closed); try again when it is back.");
			}

			if (reportKind === "done" && taskId) {
				onReportedDone?.(taskId);
			}

			const replyText =
				reportKind === "done"
					? `Submitted the acceptance report${taskId ? ` ${taskId}` : ""}; awaiting superior confirmation, after which finish_task closes it (the related plan is archived automatically, so there is no need to call plan again; if no other task is in flight, just end this turn).`
					: reportKind === "progress"
						? (escalate ? "Milestone escalated to boss; continue with the remaining work." : "Milestone synced to your superior; continue with the remaining work.")
						: (escalate ? "Escalated to boss." : "Report submitted.");
			return {
				content: [{ type: "text", text: replyText }],
				details: { status: "submitted", escalate, reportKind, ...(taskId ? { taskId } : {}) },
			};
		},
	});
}
