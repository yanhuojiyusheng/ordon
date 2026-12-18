import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	DELIVERABLE_INLINE_MAX_CHARS,
	DELIVERABLE_MAX_CHARS,
	validateDeliverable,
	type DeliverableInput,
} from "../../workflow/deliverable.ts";
import type { MemberActiveTaskRef } from "./plan.ts";
import { nextRequestId, refused, type CallHostRpc, type EmitMemberEvent } from "./request.ts";

type DeliverDetails =
	| { status: "delivered"; taskId: string; version: number; bodyChars: number; inline: boolean; requestId?: string }
	| { status: "submitted"; taskId: string; version: number; bodyChars: number; inline: boolean }
	| { status: "error"; ok: false; requestId?: string }
	| { status: "unknown"; ok: false; requestId: string };

const verificationItemSchema = Type.Object({
	name: Type.String({
		minLength: 1,
		description: "Short check or regression test name.",
	}),
	result: Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("skipped")], {
		description: "Outcome of this check.",
	}),
	reproducedBeforeFix: Type.Optional(
		Type.Boolean({
			description: "True when this test/probe failed before the fix and passed after.",
		}),
	),
	detail: Type.Optional(
		Type.String({
			description: "Optional one-line note (e.g. count or scope).",
		}),
	),
});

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
			"Required (1–3 concise sentences): core outcome or verdict. Conclusions first, zero process log.",
	}),
	verdict: Type.Optional(
		Type.Union([Type.Literal("pass"), Type.Literal("fail")], {
			description:
				'Optional for evaluation/check/review tasks: explicit "pass" or "fail" verdict (drives automated workflow routing). Omit on ordinary implementation tasks.',
		}),
	),
	rootCause: Type.Optional(
		Type.String({
			description:
				"Optional (1–2 sentences): underlying cause when diagnosing a failure or issue. Omit when not applicable.",
		}),
	),
	reworkResponse: Type.Optional(
		Type.String({
			description:
				"Required on rework submissions (v2+) and when revising an already-delivered pending_review deliverable (including it requests the next version instead of an idempotent retry): point-by-point response to the previous rework feedback or the revisions made. Omit on v1.",
		}),
	),
	changes: Type.Optional(
		Type.String({
			description:
				"Optional: concise behavior change and modified files (`path:line`), or key code locations & evidence for read-only roles.",
		}),
	),
	verification: Type.Optional(
		Type.Union([Type.Array(verificationItemSchema), Type.String()], {
			description:
				"Optional: preferred structured array `[{ name, result, reproducedBeforeFix?, detail? }]` (or one-line string summary) of checks actually run. No raw log dumps.",
		}),
	),
	risks: Type.Optional(
		Type.Union([Type.Array(Type.String()), Type.String()], {
			description:
				"Optional: residual risks, blockers, or material findings (`string[]` or text). Pass `[]` to confirm no known risks.",
		}),
	),
	remainingIssues: Type.Optional(
		Type.Union([Type.Array(Type.String()), Type.String()], {
			description:
				"Optional: non-blocking follow-ups or out-of-scope items (`path:line`). Omit if none.",
		}),
	),
	approach: Type.Optional(
		Type.String({
			description:
				"Optional: deeper design trade-offs or investigation steps (saved in the deliverable file; omitted from compact summary cards).",
		}),
	),
	problem: Type.Optional(
		Type.String({
			description: "Legacy alias for `rootCause` (prefer `rootCause`).",
		}),
	),
});

function deliverDocsFor(role: string | undefined): { description: string; promptSnippet: string } {
	const base =
		`Call it alone once verified. Formally submit a completed task as an immutable versioned deliverable (v1, v2, ...; rendered body hard cap ${DELIVERABLE_MAX_CHARS} chars; concise bullet points only — never paste raw logs, full git diffs, or restate the task). ` +
		`Deliverables <= ${DELIVERABLE_INLINE_MAX_CHARS} chars are shown inline to your superior; longer ones are persisted to your deliverables folder and sent as a compact summary + file path (the host auto-attaches a git diff summary for isolated worktrees). ` +
		`Only \`summary\` is always required (\`reworkResponse\` is required on v2+ rework); leave non-applicable optional fields empty. When this is your last open task, deliver terminates this turn immediately and freezes your worktree read-only until rework_task or talk (final plan step auto-completes; no need to pair with plan).`;
	if (role === "reviewer" || role === "explorer") {
		return {
			description: `${base} State your clear verdict or conclusion upfront in \`summary\`; use \`changes\` for key inspected evidence and \`risks\` for concrete findings.`,
			promptSnippet: `Call alone to submit formal versioned deliverable (v1/v2+, <= ${DELIVERABLE_MAX_CHARS} chars); terminates turn on sole task.`,
		};
	}
	return {
		description: base,
		promptSnippet: `Call alone to submit formal versioned deliverable (v1/v2+, <= ${DELIVERABLE_MAX_CHARS} chars); terminates turn on sole task.`,
	};
}

export function createDeliverTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	onDelivered?: (taskId: string) => boolean | void,
	callHost?: CallHostRpc,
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
				const pendingReview = openTasks.filter((t) => t.state === "pending_review");
				// Auto-binding must never fall back to `pending_review` tasks: a stale `[TASKS]` view or a new task not yet visible
				// would otherwise silently hijack an already-submitted task awaiting superior acceptance.
				const candidates = active.length > 0 ? active : runnable;
				if (candidates.length === 1) {
					taskId = candidates[0]!.taskId.trim();
				} else if (candidates.length === 0) {
					if (pendingReview.length > 0) {
						return refused(
							`Refused: you have no active or queued task to auto-bind for deliver (${pendingReview.map((t) => t.taskId.trim()).join(", ")} already in pending_review awaiting acceptance). Wait for finish_task or rework_task, or check get_task and pass an active taskId explicitly.`,
						);
					}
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
					const deliverableIds = openTasks
						.filter((t) => t.state !== "pending_review")
						.map((t) => t.taskId.trim());
					return refused(
						`Refused: task ${taskId} is not among your unfinished tasks (unknown id, already closed, or belonging to someone else). Active/queued tasks you may deliver: ${deliverableIds.length > 0 ? deliverableIds.join(", ") : "none"}; check [TASKS] and pass the right taskId.`,
					);
				}
			}

			// A v1 deliverable already committed by the host while the RPC timed out leaves the task in `pending_review`
			// with `deliverableVersion=1`/`reworkCount=0`. Resending the identical body with no `reworkResponse` is a retry,
			// not a v2 rework: keep `expectedVersion` at the committed version so the host can recognize the replay, and
			// demand no `reworkResponse`. An explicit non-empty `reworkResponse` is a deliberate next version instead — it
			// keeps the normal next-version semantics (`expectedVersion = committedVersion + 1`); without it, a changed body
			// is refused by the host with an actionable `reworkResponse` hint instead of a deadlock.
			const committedVersion = matchedTask?.deliverableVersion ?? 0;
			const pendingReviewRetry =
				matchedTask?.state === "pending_review" &&
				(matchedTask?.reworkCount ?? 0) === 0 &&
				!params.reworkResponse?.trim();
			const expectedVersion = pendingReviewRetry ? Math.max(1, committedVersion) : committedVersion + 1;
			const requireReworkResponse = pendingReviewRetry
				? false
				: expectedVersion >= 2 || (matchedTask?.reworkCount ?? 0) > 0;

			const rawFields: DeliverableInput = {
				summary: params.summary,
				verdict: params.verdict,
				rootCause: params.rootCause,
				problem: params.problem,
				reworkResponse: params.reworkResponse,
				approach: params.approach,
				changes: params.changes,
				verification: params.verification,
				risks: params.risks,
				remainingIssues: params.remainingIssues,
			};
			const checked = validateDeliverable(rawFields, {
				version: expectedVersion,
				requireReworkResponse,
			});
			if (!checked.ok) {
				return refused(checked.error);
			}

			const requestId = nextRequestId("deliver");
			const closureNote =
				role === "explorer"
					? "Your explorer task will auto-close; end this turn now."
					: "Awaiting superior acceptance, after which finish_task closes it (the related plan is archived automatically; if no other task is in flight, end this turn now).";

			// Real rack run: the host is the only authority on persistence and on the version sequence.
			// The member is told "Delivered vN" only after the deliverable file **and** the ledger pointer are both committed, and `vN` is the host's authoritative number.
			if (callHost) {
				const reply = await callHost({
					kind: "deliver",
					requestId,
					generation,
					taskId,
					fields: checked.fields,
					body: checked.body,
					expectedVersion,
				});
				if (!reply.ok) {
					// A wait timeout or an aborted session only drops the rack-local wait entry: the host may still be persisting, so it must not read as an explicit refusal to retry blindly.
					if (reply.details?.status === "unknown") {
						return {
							content: [
								{
									type: "text" as const,
									text: `${reply.text}\n\nFor deliver specifically: this deliverable for task ${taskId} may already be persisted. Check its current version/state (get_task) before resubmitting; if you do resubmit the identical body, the host recognizes it and returns the original version instead of writing a second one.`,
								},
							],
							details: { status: "unknown" as const, ok: false as const, requestId },
							isError: true,
						};
					}
					if (reply.details?.status === "not-sent") {
						// The request never reached the foreground, so nothing was persisted: a retry is safe and explicitly allowed.
						return refused(`${reply.text} Retrying deliver for task ${taskId} is safe (nothing was persisted).`, requestId);
					}
					return refused(reply.text, requestId);
				}
				const sealed = onDelivered?.(taskId) === true;
				const version = typeof reply.details?.version === "number" ? reply.details.version : expectedVersion;
				const bodyChars = typeof reply.details?.bodyChars === "number" ? reply.details.bodyChars : checked.bodyChars;
				const inline = typeof reply.details?.inline === "boolean" ? reply.details.inline : checked.inline;
				const renumberNote =
					version !== expectedVersion
						? ` Note: the host's authoritative version is v${version}, not v${expectedVersion} (your ledger view was stale); the stored file carries v${version}.`
						: "";
				const replayNote = reply.details?.replayed
					? " Note: this exact body was already committed as the current deliverable, so it was recognized as a retry of an ambiguous earlier submission and nothing was rewritten; check get_task before sending a new version."
					: "";
				const deliveryMode = inline
					? "shown inline in the superior's receipt"
					: "saved as a versioned deliverable file with a compact summary + path sent to your superior";
				return {
					content: [
						{
							type: "text",
							text: `Delivered v${version} for task ${taskId} (${bodyChars} chars, ${deliveryMode}).${renumberNote}${replayNote} ${closureNote}`,
						},
					],
					details: {
						status: "delivered",
						taskId,
						version,
						bodyChars,
						inline,
						requestId,
						...(reply.details?.replayed ? { replayed: true } : {}),
					},
					...(sealed ? { terminate: true } : {}),
				};
			}

			// Legacy unit stubs without a host RPC channel: a one-way event, where "submitted" is the only observable result.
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

			const sealed = onDelivered?.(taskId) === true;

			const deliveryMode = checked.inline
				? "shown inline in the superior's receipt"
				: "saved as a versioned deliverable file with a compact summary + path sent to your superior";
			return {
				content: [
					{
						type: "text",
						text: `Submitted for task ${taskId} (${checked.bodyChars} chars, ${deliveryMode}). No version can be recorded on this path (no host callback), so treat the result as unconfirmed and check the task state with get_task before resubmitting. ${closureNote}`,
					},
				],
				details: {
					status: "submitted",
					taskId,
					version: expectedVersion,
					bodyChars: checked.bodyChars,
					inline: checked.inline,
				},
				...(sealed ? { terminate: true } : {}),
			};
		},
	});
}
