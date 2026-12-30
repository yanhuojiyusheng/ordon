/**
 * Shared TypeBox schemas and descriptions for isomorphic Boss/Member organization and utility tools
 * (`dept`, `fire`, `note`, `bg_task`, `board`, `plan`, `talk`).
 *
 * Single source of truth: identical parameter definitions and tool copy live here once; boss/member tool
 * factories only supply their execution transport (direct runtime call vs member RPC) and scope selector.
 * Zero heavy dependencies so strip-types rack modules can import this directly.
 */

import { Type } from "typebox";
import { stringEnum } from "./string-enum.ts";
import { TALK_MAX_CHARS, WORKTREE_FILE_CATEGORIES } from "../rack/rack-protocol.ts";
import { BOARD_PREVIEW_CHARS, BOARD_WRITE_MAX_CHARS, MANAGER_OWN_BOARD_PREVIEW_CHARS } from "../workflow/board-edit.ts";
import { PLAN_MAX_STEPS, PLAN_MIN_STEPS, PLAN_NOTE_MAX_CHARS, PLAN_STEP_TITLE_MAX_CHARS } from "../workflow/task-plan.ts";

export type ToolScope = "boss" | "member";

// ---------------------------------------------------------------------------
// dept
// ---------------------------------------------------------------------------

function makeDeptBaseFields(scope: ToolScope) {
	const isBoss = scope === "boss";
	return {
		action: stringEnum(["create", "move", "lead", "dissolve", "transfer"], {
			description: isBoss
				? "create=new dept/sub-dept from seated members, move=reassign members, lead=change manager, dissolve=empty-shell dept only, transfer=hand live workflows (+ optional members & worktrees) to a dept manager with preview:true (live leave is CLI-only /ordon dept suspend)"
				: "create=new direct sub-dept from seated members, move=reassign non-managers, lead=change sub-manager, dissolve=empty-shell sub-dept only, transfer=hand live workflows (+ optional members & worktrees) to a direct sub-dept manager with preview:true (live leave is CLI-only /ordon dept suspend)",
		}),
		name: Type.Optional(
			Type.String({
				description: isBoss ? "create: functional department name" : "create: functional sub-department name (<=24 chars)",
			}),
		),
		department: Type.Optional(
			Type.String({
				description: isBoss
					? 'move/lead/dissolve/transfer: target department ("" or "direct" moves back to boss on move)'
					: "move/lead/dissolve/transfer: your department or direct sub-department (transfer targets a direct sub-department with a sitting manager)",
			}),
		),
		manager: Type.Optional(Type.String({ description: "lead/create: seated member name or codename" })),
		members: Type.Optional(
			Type.Array(Type.String(), {
				description: isBoss
					? "move/create/transfer: existing member names or codenames"
					: "move/create/transfer: existing non-manager member names or codenames",
			}),
		),
		workflows: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description:
					"transfer: live workflow IDs (wf-*) you directly own to hand over to the target department's manager (attached pipeline worktrees retarget to merge into dept-<name> without rewriting Git commits)",
			}),
		),
		preview: Type.Optional(
			Type.Boolean({
				description: "transfer: read-only dry-run showing members, workflows, attached worktrees, baseline impact, and conflicts without modifying state",
			}),
		),
		temporary: Type.Optional(
			Type.Boolean({
				description: isBoss ? "create: temporary task-force department" : "create: temporary task-force sub-department",
			}),
		),
	};
}

export const bossDeptParametersSchema = Type.Object({
	...makeDeptBaseFields("boss"),
	parent: Type.Optional(Type.String({ description: "create: parent department for a sub-department" })),
});
export const memberDeptParametersSchema = Type.Object(makeDeptBaseFields("member"));

export function deptToolDocs(scope: ToolScope): { description: string; promptSnippet: string } {
	if (scope === "boss") {
		return {
			description:
				"[model-only] Organize seated members into departments by function (create/move/lead/dissolve/transfer; to hire a new manager/staff into a new department, use hire({ departments })). Use transfer (with preview: true) to hand in-flight members, workflows, and worktrees to a department manager cleanly without interrupting active turns.",
			promptSnippet: "Organize seated members into departments or transfer live workflows/members to a manager (create/move/lead/dissolve/transfer).",
		};
	}
	return {
		description:
			"[model-only] Organize seated members into direct sub-departments (create/move/lead/dissolve/transfer; to hire a new sub-manager/staff, use hire({ departments })). Use transfer (with preview: true) to hand in-flight members, workflows, and worktrees to a direct sub-manager.",
		promptSnippet: "Organize seated members into direct sub-departments or transfer live workflows/members to a sub-manager (create/move/lead/dissolve/transfer).",
	};
}

// ---------------------------------------------------------------------------
// fire
// ---------------------------------------------------------------------------

export const bossFireParametersSchema = Type.Object({
	names: Type.Array(Type.String(), { minItems: 1, description: "Member names to suspend (fire)" }),
});

export const memberFireParametersSchema = Type.Object({
	names: Type.Array(Type.String(), { minItems: 1, description: "Department member names to suspend (fire)" }),
});

export function fireToolDocs(scope: ToolScope): { description: string } {
	return {
		description:
			scope === "boss"
				? "[model-only] Suspend (fire) one or more members and archive their state (recallable via /ordon recall for 30 min)."
				: "[model-only] Suspend (fire) ordinary members of your department and archive their workspace (boss can recall within 30 min).",
	};
}

// ---------------------------------------------------------------------------
// note
// ---------------------------------------------------------------------------

const sharedNoteFields = {
	text: Type.String({ minLength: 1, description: "Persistent per-member constraint, preference, or handover reminder (markdown)" }),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Optional live workflow ID when the reminder should auto-clear on finish_wf (omit for persistent per-member constraints that survive tasks and fresh resets; use update_wf to amend task steps)",
		}),
	),
};

export const bossNoteParametersSchema = Type.Object({
	target: Type.String({ minLength: 1, description: "Member name or codename" }),
	...sharedNoteFields,
	mode: Type.Optional(stringEnum(["prepend", "replace"], { description: "prepend (default, newest-first, 4k cap) or replace" })),
});

export const memberNoteParametersSchema = Type.Object({
	target: Type.String({ minLength: 1, description: "Direct subordinate, sub-manager, or peer name/codename" }),
	...sharedNoteFields,
});

export function noteToolDocs(scope: ToolScope): { description: string; promptSnippet: string } {
	if (scope === "boss") {
		return {
			description:
				"[model-only] Record silent persistent constraints, preferences, or handover reminders in one member's [NOTES] block without waking them (survives tasks, rework, and fresh resets; pass wfId only to auto-clear on finish_wf; use update_wf to amend live workflow steps; 4,000-char cap).",
			promptSnippet:
				"Leave a silent persistent per-member constraint/reminder in [NOTES] without waking them (optional wfId auto-clears on finish_wf).",
		};
	}
	return {
		description:
			"[model-only] Prepend silent persistent constraints, preferences, or handover reminders to a direct subordinate or peer's [NOTES] block without waking them (survives tasks, rework, and fresh resets; pass wfId only to auto-clear on finish_wf; use update_wf to amend live workflow steps; 4,000-char cap).",
		promptSnippet:
			"Prepend a silent persistent constraint/reminder to a subordinate or peer's [NOTES] without waking them.",
	};
}

// ---------------------------------------------------------------------------
// bg_task
// ---------------------------------------------------------------------------

function makeBgTaskParametersSchema(scope: ToolScope) {
	return Type.Object({
		action: Type.Optional(
			stringEnum(["start", "list", "status", "cancel"], {
				description: "start=launch detached command (default with command), list=running/recent, status=tail log, cancel=kill",
			}),
		),
		command: Type.Optional(Type.String({ minLength: 1, description: "start: shell command (no git push or pure sleep)" })),
		id: Type.Optional(Type.String({ minLength: 1, description: "status/cancel: bg_task id" })),
		label: Type.Optional(Type.String({ description: "start: short display label" })),
		wfId: Type.Optional(
			Type.String({
				description:
					scope === "boss"
						? "start: run in an existing workflow/dept worktree (wfId or dept-*) instead of root"
						: "start: run in a subordinate workflow/sub-dept worktree (wfId or dept-*) instead of dept worktree",
			}),
		),
		snapshotId: Type.Optional(
			Type.String({
				description: 'start: run in a disposable integration snapshot (snap-*) created by worktree({ action: "snapshot" })',
			}),
		),
		timeoutSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 1800, description: "start: timeout in seconds (default 600)" })),
		tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "status: redacted tail lines (default 40)" })),
	});
}

export const bossBgTaskParametersSchema = makeBgTaskParametersSchema("boss");
export const memberBgTaskParametersSchema = makeBgTaskParametersSchema("member");

/** Tailored minimal `bg_task` schema for leaf roles (`worker` / `reviewer` / `explorer`): bound to own workspace, max 1 active, no `wfId`/`snapshotId`. */
export const leafBgTaskParametersSchema = Type.Object({
	action: Type.Optional(
		stringEnum(["start", "status", "cancel"], {
			description: "start=queue/run heavy command in background (default with command), status=check state & tail log (default without command), cancel=abort/kill",
		}),
	),
	command: Type.Optional(
		Type.String({
			minLength: 1,
			description: "start: heavy/long-running shell command only (builds, full test suites, benchmarks; never git push or pure sleep; use bash for quick commands)",
		}),
	),
	id: Type.Optional(
		Type.String({
			minLength: 1,
			description: "status/cancel: optional bg_task id (auto-binds to your active/latest bg_task when omitted)",
		}),
	),
	label: Type.Optional(Type.String({ description: "start: short display label" })),
	timeoutSeconds: Type.Optional(
		Type.Integer({ minimum: 10, maximum: 1800, description: "start: timeout in seconds once running (default 600)" }),
	),
	tailLines: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 200, description: "status: redacted tail lines (default 40)" }),
	),
});

export function bgTaskToolDocs(scope: ToolScope | "leaf"): { description: string; promptSnippet: string } {
	if (scope === "leaf") {
		return {
			description:
				"[model-only] Run heavy/long-running commands (builds, full test suites, benchmarks) asynchronously in your bound workspace through the shared host load-aware queue (max 1 active; use bash for quick commands; never git push). Automatically wakes you on completion with summary; wait or cancel before deliver().",
			promptSnippet: "Run heavy/slow command asynchronously via host queue (start/status/cancel; max 1).",
		};
	}
	const location = scope === "boss" ? "without blocking orchestration" : "in your department worktree";
	return {
		description: `[model-only] Run heavy/long-running build/test commands asynchronously ${location} through the shared host load-aware queue (max 2 active; never git push). Notifies automatically on completion with check summary and commit drift.`,
		promptSnippet: "Run heavy/long build/test commands in background via host queue (start/list/status/cancel).",
	};
}

// ---------------------------------------------------------------------------
// board
// ---------------------------------------------------------------------------

const sharedBoardWriteFields = {
	content: Type.Optional(Type.String({ description: `Full Markdown overwrite (<= ${BOARD_WRITE_MAX_CHARS} chars; "" clears)` })),
	prepend: Type.Optional(Type.String({ description: `Insert short entry at top (total <= ${BOARD_WRITE_MAX_CHARS} chars)` })),
	oldText: Type.Optional(Type.String({ description: "Exact unique text to replace/delete (pair with newText)" })),
	newText: Type.Optional(Type.String({ description: 'Replacement for oldText ("" deletes)' })),
};

const sharedBoardWfIdField = {
	wfId: Type.Optional(
		Type.String({
			description:
				"Workflow-scoped board id (wf-*): visible to active members in that workflow's lineage and auto-cleared when finish_wf settles it (mutually exclusive with department)",
		}),
	),
};

export const bossBoardParametersSchema = Type.Object({
	...sharedBoardWriteFields,
	...sharedBoardWfIdField,
	department: Type.Optional(Type.String({ description: "Read-only view of a direct department board" })),
});

export const memberBoardParametersSchema = Type.Object({
	...sharedBoardWriteFields,
	...sharedBoardWfIdField,
	department: Type.Optional(Type.String({ description: "Read-only view of a direct sub-department board" })),
});

export function boardToolDocs(scope: ToolScope, department?: string): { description: string; promptSnippet: string } {
	const boardLabel =
		scope === "boss"
			? "the root shared board"
			: department
				? `the "${department}" department board`
				: "this department board";
	const snippetTarget =
		scope === "boss"
			? "the root board"
			: "your department board";
	const readChildTarget = scope === "boss" ? "a direct department board" : "a direct sub-department board";
	const previewNote =
		scope === "member"
			? `first ${BOARD_PREVIEW_CHARS} chars shown inline in [BOARD] (${MANAGER_OWN_BOARD_PREVIEW_CHARS} for your own department board)`
			: `first ${BOARD_PREVIEW_CHARS} chars shown inline in [BOARD]`;
	return {
		description: `[model-only] Read/write ${boardLabel} (persistent) or a workflow-scoped board via wfId (ideal for multi-round shared checklists & sub-workflow status; hidden from clean-room explorers and auto-cleared on finish_wf; cap ${BOARD_WRITE_MAX_CHARS} chars; ${previewNote}; syncs lazily to in-flight members without breaking their prefix cache — use update_wf, note, or talk when an active member must see a change immediately). Omit write args to read.`,
		promptSnippet: `Read/write ${snippetTarget} or a workflow-scoped board via wfId (<= ${BOARD_WRITE_MAX_CHARS} chars), or read ${readChildTarget}.`,
	};
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

export const planStepSchema = Type.Object({
	title: Type.String({
		minLength: 1,
		maxLength: PLAN_STEP_TITLE_MAX_CHARS,
		description: "Short verb-object phrase (no numbering or code)",
	}),
	status: stringEnum(["pending", "in_progress", "done"], {
		description: "At most 1 in_progress",
	}),
});

const planNoteField = Type.Optional(
	Type.String({
		maxLength: PLAN_NOTE_MAX_CHARS,
		description: "One-line reason when restructuring or noting a key fact (no newlines)",
	}),
);

const planStepsField = Type.Optional(
	Type.Array(planStepSchema, {
		maxItems: PLAN_MAX_STEPS,
		description: `Full ${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} step list ([] clears); omit when using advance`,
	}),
);

const planAdvanceField = Type.Optional(
	Type.Union([Type.Boolean(), Type.Integer({ minimum: 1, maximum: PLAN_MAX_STEPS })], {
		description: "Mark current in_progress step(s) done and advance (omit steps)",
	}),
);

export const bossPlanParametersSchema = Type.Object({
	note: planNoteField,
	wfId: Type.Optional(Type.String({ description: "Target root wfId when several roots are active" })),
	steps: planStepsField,
	advance: planAdvanceField,
});

export const memberPlanSingleParametersSchema = Type.Object({
	note: planNoteField,
	steps: planStepsField,
	advance: planAdvanceField,
});

export const memberPlanMultiParametersSchema = Type.Object({
	note: planNoteField,
	taskId: Type.Optional(Type.String({ description: "Target taskId when holding multiple active tasks" })),
	steps: planStepsField,
	advance: planAdvanceField,
});

export function planToolDocs(scope: ToolScope): { description: string; promptSnippet: string } {
	const targetPhrase = scope === "boss" ? "≥3-step root work" : "≥3-step tasks";
	return {
		description: `[model-only] Track a 2–8 step checklist for ${targetPhrase}: create with steps, then advance at each phase transition in parallel with your next tool instead of batch-ticking at the end.`,
		promptSnippet: "Track 2–8 step checklist: advance at each phase transition in parallel with your next tool.",
	};
}

// ---------------------------------------------------------------------------
// talk
// ---------------------------------------------------------------------------

const talkTextField = Type.String({
	minLength: 1,
	description: `Short message (<= ${TALK_MAX_CHARS} chars; no code/log dumps or politeness receipts)`,
});

export const bossTalkParametersSchema = Type.Object({
	target: Type.String({ minLength: 1, description: "Member name or codename" }),
	text: talkTextField,
	wfId: Type.Optional(Type.String({ description: "Context annotation wfId (never starts rework)" })),
	overrideManager: Type.Optional(Type.Boolean({ description: "Emergency bypass of sitting manager's direct-chain gate" })),
});

export const memberTalkParametersSchema = Type.Object({
	target: Type.String({ minLength: 1, description: 'Recipient name, codename, or "boss" when allowed' }),
	text: talkTextField,
	wfId: Type.Optional(Type.String({ description: "Context annotation wfId/taskId (never starts rework)" })),
});

export function talkToolDocs(
	role: string | undefined,
	department?: string,
	parentDepartment?: string,
): { description: string; promptSnippet: string } {
	if (role === "boss") {
		return {
			description: `[model-only] Send a live pure-communication message (<= ${TALK_MAX_CHARS} chars) to direct reports or managers for discussion or clarification needing a reply; wakes idle recipients immediately and never changes workflow state (use note/board for silent constraints, update_wf to amend running/waiting steps, create_wf for rework).`,
			promptSnippet: `Send a live message needing a reply (<= ${TALK_MAX_CHARS} chars; wakes idle recipients; no state changes).`,
		};
	}
	const dept = (department ?? "").trim();
	const parentDept = (parentDepartment ?? "").trim();
	if (role === "manager") {
		const superiorReach = parentDept
			? `your direct superior (parent "${parentDept}" manager, or acting superior up to boss while superior manager seats are vacant)`
			: "boss (or acting superior up to boss while superior manager seats are vacant)";
		const peerReach = parentDept
			? `peers (parent "${parentDept}" colleagues and sibling managers of "${parentDept}")`
			: "peers (boss-direct colleagues and sibling managers of other top-level departments)";
		return {
			description: `[model-only] Live pure communication (<= ${TALK_MAX_CHARS} chars; wakes idle recipients and changes no workflow/task state or worktree). Use for discussion or clarification needing a reply — use note/board for silent constraints, update_wf to amend running/waiting steps, create_wf to assign/rework, finish_wf to settle, and report/deliver upward. Allowed recipients: ${superiorReach}, direct subordinates in this department (including direct sub-department managers and members of vacant direct sub-departments while acting down), and ${peerReach}.`,
			promptSnippet: `Send a live message needing a reply to authorized superiors, subordinates, and peers (<= ${TALK_MAX_CHARS} chars; wakes idle recipients).`,
		};
	}
	if (!dept) {
		return {
			description: `[model-only] Short pure communication for blocking single-point clarification (<= ${TALK_MAX_CHARS} chars; changes no task state). Allowed recipients as one of the boss-direct members: boss, the sitting manager of a top-level department as a peer, and other boss-direct colleagues; never ordinary members inside a department. Use report for mid-task progress/blockers and deliver for finished work.`,
			promptSnippet: `Short blocking clarification to boss, a top-level department manager, or a boss-direct colleague (<= ${TALK_MAX_CHARS} chars).`,
		};
	}
	return {
		description: `[model-only] Short pure communication for blocking single-point clarification (<= ${TALK_MAX_CHARS} chars; changes no task state). Allowed recipients in "${dept}": the "${dept}" department manager (or your acting superior, possibly boss, while the manager chain above you is vacant), colleagues in "${dept}", or the sitting manager of a direct sub-department; you must never talk to boss directly otherwise or across branches. Use report for mid-task progress/blockers and deliver for finished work.`,
		promptSnippet: `Short blocking clarification to the "${dept}" manager (or acting superior when vacant), colleagues, or a direct sub-department manager (<= ${TALK_MAX_CHARS} chars).`,
	};
}

// ---------------------------------------------------------------------------
// worktree shared `show` pagination fields and ID deduplication
// ---------------------------------------------------------------------------

export const worktreeShowFields = {
	detail: Type.Optional(
		stringEnum(["summary", "full"], {
			description: "show: summary=file counts (batch default), full=paginated diff (single default)",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description: "show (single): repo-relative file/dir filters",
		}),
	),
	include: Type.Optional(
		Type.Array(stringEnum([...WORKTREE_FILE_CATEGORIES]), {
			minItems: 1,
			description: "show: category filter (default: all, priority-ordered)",
		}),
	),
	offset: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "show (single, full): 0-indexed diff line offset (default 0)",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "show (single, full): diff lines per page (default 200)",
		}),
	),
};

export function dedupeWorktreeIds(raw: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const id of raw) {
		const clean = String(id ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}
