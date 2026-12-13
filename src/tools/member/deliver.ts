import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	DELIVERABLE_INLINE_MAX_CHARS,
	DELIVERABLE_MAX_CHARS,
	validateDeliverable,
	type DeliverableFields,
} from "../../workflow/deliverable.ts";
import type { MemberActiveTaskRef } from "./plan.ts";
import { refused, type EmitMemberEvent } from "./request.ts";

type DeliverDetails =
	| { status: "delivered"; taskId: string; version: number; bodyChars: number; inline: boolean }
	| { status: "error"; ok: false };

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description:
				"Task ID from [TASKS]. Auto-binds when you hold exactly 1 open task; required when holding multiple open tasks.",
		}),
	),
	summary: Type.String({
		minLength: 1,
		description:
			"Required (1–3 concise sentences): core outcome or verdict. Reviewer/explorer MUST start with Accepted / Changes Required / Gaps Found. High density, zero fluff.",
	}),
	reworkResponse: Type.Optional(
		Type.String({
			description:
				"Required on rework submissions (v2+): point-by-point response to each item from the previous rework feedback. Omit on v1.",
		}),
	),
	problem: Type.Optional(
		Type.String({
			description: "Optional: problem background, root cause, or scope boundary. Omit if trivial or unchanged on rework.",
		}),
	),
	approach: Type.Optional(
		Type.String({
			description:
				"Optional: implementation path and key trade-offs (worker/manager), or investigation/acceptance methodology (reviewer/explorer). Omit when not applicable.",
		}),
	),
	changes: Type.Optional(
		Type.String({
			description:
				"Optional: changed files (`path:line` + change summary), or key code locations & evidence for read-only roles. Omit when not applicable.",
		}),
	),
	verification: Type.Optional(
		Type.String({
			description: "Optional: commands/probes actually executed and one-line results (no raw log dumps). Omit if nothing was run.",
		}),
	),
	risks: Type.Optional(
		Type.String({
			description:
				"Optional: open risks, P0/P1/P2 findings, or unverified assumptions / out-of-scope follow-ups (`path:line`). Omit if none.",
		}),
	),
});

function deliverDocsFor(role: string | undefined): { description: string; promptSnippet: string } {
	const base =
		`Formally submit a completed task as an immutable versioned deliverable (v1, v2, ...; rendered body hard cap ${DELIVERABLE_MAX_CHARS} chars; concise bullet points only — never paste raw logs, full git diffs, or restate the task). ` +
		`Deliverables <= ${DELIVERABLE_INLINE_MAX_CHARS} chars are shown inline to your superior; longer ones are persisted to your deliverables folder and sent as a compact summary + file path. ` +
		`Only \`summary\` is always required (\`reworkResponse\` is required on v2+ rework); leave non-applicable optional fields empty.`;
	if (role === "reviewer" || role === "explorer") {
		return {
			description: `${base} Lead \`summary\` with Accepted / Changes Required / Gaps Found; use \`changes\` for key code evidence and \`risks\` for P0/P1/P2 findings.`,
			promptSnippet: `Submit formal versioned deliverable (v1/v2+, <= ${DELIVERABLE_MAX_CHARS} chars) for task acceptance/closure.`,
		};
	}
	return {
		description: base,
		promptSnippet: `Submit formal versioned deliverable (v1/v2+, <= ${DELIVERABLE_MAX_CHARS} chars) for superior acceptance.`,
	};
}

export function createDeliverTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	onDelivered?: (taskId: string) => void,
) {
	const docs = deliverDocsFor(role);
	return defineTool<typeof parameters, DeliverDetails>({
		name: "deliver",
		label: "Deliver",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters,
		async execute(_id, params) {
			let taskId = params.taskId?.trim() || undefined;
			const openTasks = listOwnOpenTasks ? listOwnOpenTasks().filter((t) => Boolean(t.taskId?.trim())) : [];

			if (!taskId && listOwnOpenTasks) {
				const active = openTasks.filter((t) => (t.state ?? "active") === "active");
				const runnable = openTasks.filter((t) => t.state === undefined || t.state === "active" || t.state === "queued");
				const candidates = active.length > 0 ? active : runnable.length > 0 ? runnable : openTasks;
				if (candidates.length === 1) {
					taskId = candidates[0]!.taskId.trim();
				} else if (candidates.length === 0) {
					return refused(
						'You have no unfinished task awaiting delivery; if you are only replying to a question or sharing an update, reply directly or use report({ kind: "progress" | "blocker" }).',
					);
				} else {
					return refused(
						`You have ${candidates.length} unfinished tasks (${candidates.map((t) => t.taskId).join(", ")}); pass taskId explicitly to deliver.`,
					);
				}
			}

			if (!taskId) {
				return refused("deliver requires taskId when open tasks cannot be auto-bound.");
			}

			let matchedTask: MemberActiveTaskRef | undefined;
			if (listOwnOpenTasks) {
				matchedTask = openTasks.find((t) => t.taskId.trim() === taskId);
				if (!matchedTask) {
					const ownIds = openTasks.map((t) => t.taskId.trim());
					return refused(
						`Refused: task ${taskId} is not among your unfinished tasks (unknown id, already closed, or belonging to someone else). Tasks you may deliver: ${ownIds.length > 0 ? ownIds.join(", ") : "none"}; check [TASKS] and pass the right taskId.`,
					);
				}
			}

			const expectedVersion = (matchedTask?.deliverableVersion ?? 0) + 1;
			const requireReworkResponse = expectedVersion >= 2 || (matchedTask?.reworkCount ?? 0) > 0;

			const rawFields: Partial<DeliverableFields> = {
				summary: params.summary,
				reworkResponse: params.reworkResponse,
				problem: params.problem,
				approach: params.approach,
				changes: params.changes,
				verification: params.verification,
				risks: params.risks,
			};
			const checked = validateDeliverable(rawFields, {
				version: expectedVersion,
				requireReworkResponse,
			});
			if (!checked.ok) {
				return refused(checked.error);
			}

			if (
				!emit({
					kind: "deliver",
					generation,
					taskId,
					fields: checked.fields,
					body: checked.body,
					expectedVersion,
				})
			) {
				return refused("The front-end did not pick up this deliverable (connection closed); try again when it is back.");
			}

			onDelivered?.(taskId);

			const deliveryMode = checked.inline
				? "shown inline in the superior's receipt"
				: "saved as a versioned deliverable file with a compact summary + path sent to your superior";
			const closureNote =
				role === "explorer"
					? "Your explorer task will auto-close; end this turn now."
					: "Awaiting superior acceptance, after which finish_task closes it (the related plan is archived automatically; if no other task is in flight, end this turn now).";

			return {
				content: [
					{
						type: "text",
						text: `Delivered v${expectedVersion} for task ${taskId} (${checked.bodyChars} chars, ${deliveryMode}). ${closureNote}`,
					},
				],
				details: {
					status: "delivered",
					taskId,
					version: expectedVersion,
					bodyChars: checked.bodyChars,
					inline: checked.inline,
				},
			};
		},
	});
}
