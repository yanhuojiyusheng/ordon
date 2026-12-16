import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { HireDepartmentExistingMove, RackEvent } from "../../rack/rack-protocol.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

const basePersonFields = {
	name: Type.String({ description: "Stable id" }),
	codename: Type.Optional(Type.String({ description: "Person name; cannot be a job title" })),
	persona: Type.Optional(Type.String({ description: "Optional: personality, style or expertise specific to this member" })),
	cloneFrom: Type.Optional(
		Type.String({
			description:
				'Optional: clone the read-only research and recent conclusions of yourself ("self") or a serving member of your department or its direct sub-departments (name/codename); user messages, thinking, injected blocks and management or non-read-only tool history are stripped, and content over 50k tokens is compacted by Pi automatically',
		}),
	),
	cloneFocus: Type.Optional(
		Type.String({
			description: "Optional: used with cloneFrom; focus hint (≤300 characters) when the clone exceeds 50k tokens and triggers Pi compaction",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional: mark this member as temporary (required when hiring into a temporary department; standalone temporary staff in a standing department auto-release when their own tasks finish)",
		}),
	),
};

const staffSchema = Type.Object({
	...basePersonFields,
	role: Type.Optional(
		Type.Enum(["worker", "reviewer", "explorer"], {
			description:
				"Defaults to worker. Use worker to write code and change tests; patch-level code review on frozen worktrees, multi-round rework re-checks, and parallel module audit shards must use reviewer (avoids tripping write gates and empty isolation dirs); use explorer for fresh-eyes milestone/final acceptance, unknown-root-cause investigation, and cold-start recon—usually at most 1 per department: it resets context per task keeping only a structural project map (zero prior conclusions), so queue tasks to it serially instead of hiring more",
		}),
	),
});

const subDepartmentSchema = Type.Object({
	name: Type.String({
		description: "Standing function sub-department name (or a focused task-force name when temporary: true; attached under your department automatically, e.g. frontend / mobile; never use a code directory or technical term)",
	}),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional: create a temporary task-force sub-department (required under a temporary parent department; all members must be temporary; auto-dissolves when its manager's task finishes)",
		}),
	),
	manager: Type.Optional(
		Type.Object(basePersonFields, {
			description: "Manager of this sub-department (automatically set to role: manager; required for a new sub-department, optional when adding members to an existing direct sub-department)",
		}),
	),
	members: Type.Optional(
		Type.Array(staffSchema, {
			description: "Optional: new ordinary members to hire into this sub-department (worker/reviewer/explorer; put the manager in the manager field)",
		}),
	),
	existingMembers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description:
				"Optional: existing non-manager direct members of your department to move into this sub-department right after the hire succeeds (validated upfront before hiring).",
		}),
	),
});

const parameters = Type.Object({
	departments: Type.Optional(
		Type.Array(subDepartmentSchema, {
			description:
				"Optional: create or extend direct sub-departments of your department by function (bounded by maxDepartmentDepth), setting up the sub-department, its manager and its members in one call",
		}),
	),
	members: Type.Optional(
		Type.Array(staffSchema, {
			description: "Optional: hire direct members for your department (worker/reviewer/explorer); may be mixed with departments in one call",
		}),
	),
});

type MemberHireParams = Static<typeof parameters>;
type DelegateHireItem = NonNullable<Extract<RackEvent, { kind: "delegate" }>["hire"]>[number];

function flattenMemberHireParams(
	params: MemberHireParams,
): { ok: true; hire: DelegateHireItem[]; existingMoves: HireDepartmentExistingMove[] } | { ok: false; message: string } {
	const hire: DelegateHireItem[] = [];
	const existingMoves: HireDepartmentExistingMove[] = [];
	for (const dept of params.departments ?? []) {
		const deptName = dept.name.trim();
		if (!deptName) {
			return { ok: false, message: "each departments entry must carry a non-empty sub-department name" };
		}
		const staff = dept.members ?? [];
		const existing = (dept.existingMembers ?? []).map((m) => m.trim()).filter(Boolean);
		if (!dept.manager && staff.length === 0 && existing.length === 0) {
			return { ok: false, message: `sub-department "${deptName}" needs at least one of manager or members (or existingMembers)` };
		}
		if (existing.length > 0) {
			existingMoves.push({
				department: deptName,
				...(dept.temporary !== undefined ? { temporary: dept.temporary } : {}),
				members: existing,
			});
		}
		const deptTemp = dept.temporary;
		if (dept.manager) {
			if (deptTemp === true && dept.manager.temporary === false) {
				return { ok: false, message: `temporary sub-department "${deptName}" cannot hire non-temporary manager "${dept.manager.name}"` };
			}
			const effectiveTemp = deptTemp === true ? true : dept.manager.temporary;
			hire.push({
				name: dept.manager.name,
				...(dept.manager.codename !== undefined ? { codename: dept.manager.codename } : {}),
				...(dept.manager.persona !== undefined ? { persona: dept.manager.persona } : {}),
				...(dept.manager.cloneFrom !== undefined ? { cloneFrom: dept.manager.cloneFrom } : {}),
				...(dept.manager.cloneFocus !== undefined ? { cloneFocus: dept.manager.cloneFocus } : {}),
				...(effectiveTemp !== undefined ? { temporary: effectiveTemp } : {}),
				...(deptTemp !== undefined ? { departmentTemporary: deptTemp } : {}),
				role: "manager",
				department: deptName,
			});
		}
		for (const m of staff) {
			if ((m as { role?: string }).role === "manager") {
				return { ok: false, message: `sub-department "${deptName}": put the manager in the manager field, not inside members` };
			}
			if (deptTemp === true && m.temporary === false) {
				return { ok: false, message: `temporary sub-department "${deptName}" cannot hire non-temporary member "${m.name}"` };
			}
			const effectiveTemp = deptTemp === true ? true : m.temporary;
			hire.push({
				name: m.name,
				...(m.codename !== undefined ? { codename: m.codename } : {}),
				...(m.persona !== undefined ? { persona: m.persona } : {}),
				...(m.cloneFrom !== undefined ? { cloneFrom: m.cloneFrom } : {}),
				...(m.cloneFocus !== undefined ? { cloneFocus: m.cloneFocus } : {}),
				...(effectiveTemp !== undefined ? { temporary: effectiveTemp } : {}),
				...(deptTemp !== undefined ? { departmentTemporary: deptTemp } : {}),
				role: m.role ?? "worker",
				department: deptName,
			});
		}
	}
	for (const m of params.members ?? []) {
		hire.push({
			name: m.name,
			...(m.codename !== undefined ? { codename: m.codename } : {}),
			...(m.persona !== undefined ? { persona: m.persona } : {}),
			...(m.cloneFrom !== undefined ? { cloneFrom: m.cloneFrom } : {}),
			...(m.cloneFocus !== undefined ? { cloneFocus: m.cloneFocus } : {}),
			...(m.temporary !== undefined ? { temporary: m.temporary } : {}),
			role: m.role ?? "worker",
		});
	}
	if (hire.length === 0) {
		if (existingMoves.length > 0) {
			return { ok: false, message: 'hire requires at least one new member to hire (to only move existing members, use dept({ action: "move" }))' };
		}
		return { ok: false, message: "hire requires at least one member in departments or members" };
	}
	return { ok: true, hire, existingMoves };
}

export function createHireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Hire in bulk for your department (members hires direct worker/reviewer/explorer; supports temporary: true, required inside a temporary department), or create or extend direct sub-departments under your department via departments (standing or temporary: true; bounded by maxDepartmentDepth). Reuse existing idle members of your department first; when there is a role gap, independent subtasks could run in parallel but idle workers are short, or cross-module work needs isolated context, actively hire. Temporary expansions join directly within maxTeamSize (standalone temporary staff auto-release when their own tasks finish; temporary sub-departments auto-dissolve when their manager's task finishes). Permanent hiring that keeps the whole team under the approval-start size (default 10 members, configurable via hireApprovalMinSize) needs no approval and joins the roster directly; once the team reaches that size, a permanent batch reaching the growth threshold of the whole team (default 30%, rounded up, e.g. 3 or more at 10 members with defaults; configurable via growthApprovalThreshold; both settings live in .pi/steward/config.json or /steward settings) requires approval.",
		promptSnippet: "Hire in bulk for your department or create/extend direct sub-departments (standing or temporary: true; supports cloneFrom cloning).",
		parameters,
		async execute(_id, params) {
			const flattened = flattenMemberHireParams(params);
			if (!flattened.ok) return refused(flattened.message);
			const requestId = nextRequestId("hire");
			return dispatchMemberRequest(
				{
					kind: "delegate",
					requestId,
					generation,
					target: "",
					task: "",
					hire: flattened.hire,
					...(flattened.existingMoves.length > 0 ? { existingMoves: flattened.existingMoves } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this hire request (connection closed); try again when it is back.",
					submittedText: `Hire request handed to the front-end (${flattened.hire.length} member(s), request ${requestId}); the front-end handles approval and persistence, and the result will be sent back to your session.`,
					submittedDetails: { count: flattened.hire.length },
				},
			);
		},
	});
}
