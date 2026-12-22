/**
 * Shared TypeBox schemas and descriptions for isomorphic Boss/Member organization and utility tools
 * (`dept`, `fire`, `note`, `bg_task`, `board`, `plan`, `talk`).
 *
 * Single source of truth: identical parameter definitions and tool copy live here once; boss/member tool
 * factories only supply their execution transport (direct runtime call vs member RPC) and scope selector.
 * Zero heavy dependencies so strip-types rack modules can import this directly.
 */

import { Type } from "typebox";
import { TALK_MAX_CHARS } from "../rack/rack-protocol.ts";
import { BOARD_PREVIEW_CHARS, BOARD_WRITE_MAX_CHARS } from "../workflow/board-edit.ts";
import { PLAN_MAX_STEPS, PLAN_MIN_STEPS, PLAN_NOTE_MAX_CHARS, PLAN_STEP_TITLE_MAX_CHARS } from "../workflow/task-plan.ts";

export type ToolScope = "boss" | "member";

// ---------------------------------------------------------------------------
// dept
// ---------------------------------------------------------------------------

function makeDeptBaseFields(scope: ToolScope) {
	const isBoss = scope === "boss";
	return {
		action: Type.Enum(["create", "move", "lead", "dissolve"], {
			description: isBoss
				? "create=new dept/sub-dept from seated members, move=reassign members, lead=change manager, dissolve=empty-shell dept only (live leave is CLI-only /steward dept suspend)"
				: "create=new direct sub-dept from seated members, move=reassign non-managers, lead=change sub-manager, dissolve=empty-shell sub-dept only (live leave is CLI-only /steward dept suspend)",
		}),
		name: Type.Optional(
			Type.String({
				description: isBoss ? "create: functional department name" : "create: functional sub-department name (<=24 chars)",
			}),
		),
		department: Type.Optional(
			Type.String({
				description: isBoss
					? 'move/lead/dissolve: target department ("" or "direct" moves back to boss)'
					: "move/lead/dissolve: your department or direct sub-department",
			}),
		),
		manager: Type.Optional(Type.String({ description: "lead/create: seated member name or codename" })),
		members: Type.Optional(
			Type.Array(Type.String(), {
				description: isBoss
					? "move/create: existing member names or codenames"
					: "move/create: existing non-manager member names or codenames",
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
				"Organize seated members into departments by function (create/move/lead/dissolve; to hire a new manager/staff into a new department, use hire({ departments })). Rebinds roles without interrupting in-flight tasks.",
			promptSnippet: "Organize seated members into departments (create/move/lead/dissolve; use hire({ departments }) to hire).",
		};
	}
	return {
		description:
			"Organize seated members into direct sub-departments (create/move/lead/dissolve; to hire a new sub-manager/staff, use hire({ departments })). Refreshes reporting chains automatically.",
		promptSnippet: "Organize seated members into direct sub-departments (create/move/lead/dissolve; use hire({ departments }) to hire).",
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
				? "Suspend (fire) one or more members and archive their state (recallable via /steward recall for 30 min)."
				: "Suspend (fire) ordinary members of your department and archive their workspace (boss can recall within 30 min).",
	};
}

// ---------------------------------------------------------------------------
// note
// ---------------------------------------------------------------------------

const sharedNoteFields = {
	text: Type.String({ minLength: 1, description: "Concise handover tip (markdown)" }),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Live workflow ID for a workflow-scoped tip (survives loops/rework, auto-cleaned on finish_wf; omit for persistent project note)",
		}),
	),
};

export const bossNoteParametersSchema = Type.Object({
	target: Type.String({ minLength: 1, description: "Member name or codename" }),
	...sharedNoteFields,
	mode: Type.Optional(Type.Enum(["prepend", "replace"], { description: "prepend (default, newest-first, 4k cap) or replace" })),
});

export const memberNoteParametersSchema = Type.Object({
	target: Type.String({ minLength: 1, description: "Direct subordinate, sub-manager, or peer name/codename" }),
	...sharedNoteFields,
});

export function noteToolDocs(scope: ToolScope): { description: string } {
	return {
		description:
			scope === "boss"
				? "Leave a silent handover tip in a member's [NOTES] block without waking them (workflow-scoped with wfId, persistent otherwise; 4,000-char cap)."
				: "Prepend a silent handover tip (4,000-char cap) to a direct subordinate or peer's [NOTES] block without waking them (workflow-scoped with wfId, persistent otherwise).",
	};
}

// ---------------------------------------------------------------------------
// bg_task
// ---------------------------------------------------------------------------

function makeBgTaskParametersSchema(scope: ToolScope) {
	return Type.Object({
		action: Type.Optional(
			Type.Enum(["start", "list", "status", "cancel"], {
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
		timeoutSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 1800, description: "start: timeout in seconds (default 600)" })),
		tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "status: redacted tail lines (default 40)" })),
	});
}

export const bossBgTaskParametersSchema = makeBgTaskParametersSchema("boss");
export const memberBgTaskParametersSchema = makeBgTaskParametersSchema("member");

export function bgTaskToolDocs(scope: ToolScope): { description: string; promptSnippet: string } {
	const location = scope === "boss" ? "without blocking orchestration" : "in your department worktree";
	return {
		description: `Run long build/test commands asynchronously ${location} (max 2 concurrent; never git push). Notifies automatically on completion with check summary and commit drift.`,
		promptSnippet: "Run long build/test commands in background (start/list/status/cancel).",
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

export const bossBoardParametersSchema = Type.Object({
	...sharedBoardWriteFields,
	department: Type.Optional(Type.String({ description: "Read-only view of a direct department board" })),
});

export const memberBoardParametersSchema = Type.Object({
	...sharedBoardWriteFields,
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
	return {
		description: `Read/write ${boardLabel} (cap ${BOARD_WRITE_MAX_CHARS} chars; first ${BOARD_PREVIEW_CHARS} chars shown inline in [BOARD]). Keep only concise active goals, contracts, and boundaries. Omit write args to read.`,
		promptSnippet: `Read/write ${snippetTarget} (<= ${BOARD_WRITE_MAX_CHARS} chars) or read ${readChildTarget}.`,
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
	status: Type.Enum(["pending", "in_progress", "done"], {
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
		description: `Track a 2–8 step checklist for ${targetPhrase}: create with steps, then advance at each phase transition in parallel with your next tool instead of batch-ticking at the end.`,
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
): { description: string; promptSnippet: string } {
	if (role === "boss") {
		return {
			description: `Send a short pure-communication message (<= ${TALK_MAX_CHARS} chars) to direct reports or managers; never changes workflow state (use create_wf for rework).`,
			promptSnippet: `Send a pure-communication message (<= ${TALK_MAX_CHARS} chars, no state changes).`,
		};
	}
	const dept = (department ?? "").trim();
	if (role === "manager") {
		return {
			description: `Pure communication tool: for in-flight correction, verifying facts before acceptance or blocking single-point clarification (within ${TALK_MAX_CHARS} characters; it changes no workflow/task state and reattaches no worktree). You may contact your direct superior (boss for a top-level department, or your parent department manager — or your acting superior up to boss while superior manager seats are vacant), direct subordinates in this department (including direct sub-department managers, plus members of vacant direct sub-departments while acting down), and peer members (same-parent direct colleagues and sibling managers). Launch or rework workflows with create_wf, inspect progress with get_wf, settle with finish_wf, and report upward with report.`,
			promptSnippet: `Send a short pure-communication message to authorized superiors, subordinates and peers (within ${TALK_MAX_CHARS} characters, changes no ticket state).`,
		};
	}
	if (!dept) {
		return {
			description: `Only for minimal clarification of a cross-role blocking single-point question (within ${TALK_MAX_CHARS} characters; every talk wakes the recipient and burns a whole turn of their context). As one of the boss-direct members you may talk to: boss, the sitting manager of a top-level department as a peer, and other boss-direct colleagues; you must never talk to ordinary members inside a department. Use report for progress, blockers or submission.`,
			promptSnippet: `When blocked, send a short message to boss, a top-level department manager or a boss-direct colleague (within ${TALK_MAX_CHARS} characters).`,
		};
	}
	return {
		description: `Only for minimal clarification when a blocking single-point question appears in this department's collaboration (within ${TALK_MAX_CHARS} characters; every talk wakes the recipient and burns a whole turn of their context). You are a member of the "${dept}" department and may only talk to the manager of this department (or your acting superior, possibly boss, while the manager chain above you is vacant), colleagues in this department, or the sitting manager of a direct sub-department; you must never talk to boss directly otherwise (nor talk across branches to anyone outside this department). Use report for progress, problems or submission.`,
		promptSnippet: `When blocked, send a short message to the "${dept}" department manager (or acting superior when vacant), colleagues, or a direct sub-department manager (never boss otherwise, within ${TALK_MAX_CHARS} characters).`,
	};
}
