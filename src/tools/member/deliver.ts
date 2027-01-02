import { defineTool } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
	DELIVERABLE_INLINE_MAX_CHARS,
	DELIVERABLE_MAX_CHARS,
	DELIVERABLE_MAX_ITEMS,
	validateDeliverable,
	type DeliverableInput,
} from "../../workflow/deliverable.ts";
import { stringEnum } from "../string-enum.ts";
import type { MemberActiveTaskRef } from "./plan.ts";
import { nextRequestId, refused, type CallHostRpc, type EmitMemberEvent } from "./request.ts";

type DeliverClosureMode = "explorer" | "workflow_step" | "linked_review" | "pending_review";

function parseClosureMode(value: unknown): DeliverClosureMode | undefined {
	if (value === "explorer" || value === "workflow_step" || value === "linked_review" || value === "pending_review") {
		return value;
	}
	return undefined;
}

function inferClosureMode(role: string | undefined, task: MemberActiveTaskRef | undefined): DeliverClosureMode {
	if (task?.workflowId) return "workflow_step";
	if (role === "explorer") return "explorer";
	if (task?.reviewOf) return "linked_review";
	return "pending_review";
}

function formatClosureNote(mode: DeliverClosureMode): string {
	switch (mode) {
		case "workflow_step":
			return "This workflow step auto-closes and advances the pipeline automatically; if no other task is in flight, end this turn now.";
		case "explorer":
			return "Your explorer task will auto-close; if no other task is in flight, end this turn now.";
		case "linked_review":
			return "Your review task auto-closes on delivery; if no other task is in flight, end this turn now.";
		case "pending_review":
			return "Awaiting superior acceptance, after which finish_wf closes it (the related plan is archived automatically; if no other task is in flight, end this turn now).";
	}
}

type DeliverDetails =
	| { status: "delivered"; taskId: string; version: number; bodyChars: number; inline: boolean; requestId?: string }
	| { status: "submitted"; taskId: string; version: number; bodyChars: number; inline: boolean }
	| { status: "error"; ok: false; requestId?: string }
	| { status: "unknown"; ok: false; requestId: string };

const verificationItemSchema = Type.Object({
	name: Type.String({ minLength: 1 }),
	result: stringEnum(["passed", "failed", "skipped"]),
	reproducedBeforeFix: Type.Optional(Type.Boolean({ description: "Confirmed failing before change and passing after" })),
	detail: Type.Optional(Type.String()),
});

const deliverableItemSchema = Type.Object({
	id: Type.String({
		minLength: 1,
		description: "Unique fragment id (e.g. finding-a, chapter-3, sec-auth; referenced via wf-xxx#id)",
	}),
	title: Type.Optional(Type.String({ description: "Short label shown in summary/index cards" })),
	body: Type.String({ minLength: 1, description: "Self-contained fragment details" }),
});

const parameters = Type.Object({
	taskId: Type.Optional(Type.String({ description: "Task ID (auto-binds when holding 1 open task)" })),
	summary: Type.String({ minLength: 1, description: "1-3 concise sentences: core outcome or verdict upfront" }),
	verdict: Type.Optional(stringEnum(["pass", "fail"], { description: "Explicit pass/fail for evaluation/review tasks" })),
	rootCause: Type.Optional(Type.String({ description: "1-2 sentences on underlying cause or key rationale (optional)" })),
	reworkResponse: Type.Optional(Type.String({ description: "Required on v2+ rework: point-by-point response to feedback" })),
	changes: Type.Optional(Type.String({ description: "Concise changes/locations (path:line) or inspected evidence" })),
	verification: Type.Optional(
		Type.Array(verificationItemSchema, {
			description: "Checks actually run (structured entries; no raw log dumps)",
		}),
	),
	risks: Type.Optional(
		Type.Array(Type.String(), {
			description: "Concrete findings, residual risks, or out-of-scope follow-ups with path:line ([] confirms clean)",
		}),
	),
	approach: Type.Optional(Type.String({ description: "Deeper trade-offs/notes (persisted to file, omitted from summary cards)" })),
	items: Type.Optional(
		Type.Array(deliverableItemSchema, {
			maxItems: DELIVERABLE_MAX_ITEMS,
			description:
				"Optional addressable fragments (findings, chapters, components, conclusions) referenceable individually via create_wf refs (wf-xxx#id)",
		}),
	),
	data: Type.Optional(
		Type.Object(
			{},
			{
				additionalProperties: true,
				description: "Structured JSON object (required when the task specifies [OUTPUT SCHEMA])",
			},
		),
	),
});

const DELIVER_DESCRIPTION =
	`[model-only] Call alone once verified to submit a versioned deliverable (<= ${DELIVERABLE_MAX_CHARS} chars; <= ${DELIVERABLE_INLINE_MAX_CHARS} chars inline, longer saved as summary+path; concise bullet points, no raw logs/diffs/code blocks in JSON strings). ` +
	`Only summary is always required (reworkResponse required on v2+). On your sole open task, terminates this turn and freezes any isolated task worktree read-only until a new round or settlement.`;
const DELIVER_SNIPPET = `Call alone to submit versioned deliverable (<= ${DELIVERABLE_MAX_CHARS} chars); ends turn on sole task.`;

type DeliverParams = Static<typeof parameters>;

/** Pre-validation shim for `deliver`: coerces `changes: string[] -> string` and `risks: string -> string[]`. */
export function prepareDeliverArguments(args: unknown): DeliverParams {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return (args ?? {}) as DeliverParams;
	}
	const raw = args as Record<string, unknown>;
	let out: Record<string, unknown> | undefined;
	if (Array.isArray(raw.changes)) {
		const lines = raw.changes
			.map((item) => (typeof item === "string" ? item.trim() : item === null || item === undefined ? "" : String(item).trim()))
			.filter(Boolean);
		out = { ...raw, changes: lines.join("\n") };
	}
	if (typeof raw.risks === "string") {
		const trimmed = raw.risks.trim();
		out = out ?? { ...raw };
		if (trimmed) out.risks = [trimmed];
		else delete out.risks;
	}
	return (out ?? raw) as DeliverParams;
}

export function createDeliverTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	onDelivered?: (taskId: string) => boolean | void,
	callHost?: CallHostRpc,
) {
	return defineTool<typeof parameters, DeliverDetails>({
		name: "deliver",
		label: "Deliver",
		exposure: "model-only",
		executionMode: "sequential",
		description: DELIVER_DESCRIPTION,
		promptSnippet: DELIVER_SNIPPET,
		parameters,
		prepareArguments: prepareDeliverArguments,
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
							`Refused: you have no active or queued task to auto-bind for deliver (${pendingReview.map((t) => t.taskId.trim()).join(", ")} already awaiting settlement). Wait for a new assignment or check get_wf and pass an active taskId explicitly.`,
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

			const rawRecord = params as Record<string, unknown>;
			const rawVerification = rawRecord.verification as DeliverableInput["verification"];
			const rawRisksInput = rawRecord.risks;
			const rawRisks: DeliverableInput["risks"] =
				typeof rawRisksInput === "string"
					? rawRisksInput.trim()
						? [rawRisksInput]
						: undefined
					: (rawRisksInput as DeliverableInput["risks"]);
			const legacyRemaining = rawRecord.remainingIssues as DeliverableInput["remainingIssues"];
			const rawFields: DeliverableInput = {
				summary: params.summary,
				verdict: params.verdict,
				rootCause: params.rootCause,
				problem: typeof rawRecord.problem === "string" ? rawRecord.problem : undefined,
				reworkResponse: params.reworkResponse,
				approach: params.approach,
				changes: params.changes,
				verification: rawVerification,
				risks: rawRisks,
				...(legacyRemaining !== undefined ? { remainingIssues: legacyRemaining } : {}),
				...(rawRecord.items !== undefined ? { items: rawRecord.items as DeliverableInput["items"] } : {}),
				...(rawRecord.data !== undefined ? { data: rawRecord.data as Record<string, unknown> } : {}),
			};
			const checked = validateDeliverable(rawFields, {
				version: expectedVersion,
				requireReworkResponse,
				requireVerdict: matchedTask?.requireVerdict === true,
			});
			if (!checked.ok) {
				return refused(checked.error);
			}

			const requestId = nextRequestId("deliver");
			const fallbackClosureMode = inferClosureMode(role, matchedTask);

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
									text: `${reply.text}\n\nFor deliver specifically: this deliverable for task ${taskId} may already be persisted. Check its current version/state (get_wf) before resubmitting; if you do resubmit the identical body, the host recognizes it and returns the original version instead of writing a second one.`,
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
					? " Note: this exact body was already committed as the current deliverable, so it was recognized as a retry of an ambiguous earlier submission and nothing was rewritten; check get_wf before sending a new version."
					: "";
				const deliveryMode = inline
					? "shown inline in the superior's receipt"
					: "saved as a versioned deliverable file with a compact summary + path sent to your superior";
				const closureNote = formatClosureNote(parseClosureMode(reply.details?.closureMode) ?? fallbackClosureMode);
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
			const closureNote = formatClosureNote(fallbackClosureMode);
			return {
				content: [
					{
						type: "text",
						text: `Submitted for task ${taskId} (${checked.bodyChars} chars, ${deliveryMode}). No version can be recorded on this path (no host callback), so treat the result as unconfirmed and check the task state with get_wf before resubmitting. ${closureNote}`,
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
