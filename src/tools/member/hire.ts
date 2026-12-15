import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { RackEvent } from "../../rack/rack-protocol.ts";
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
		description: "Standing function sub-department name (attached under your department automatically, e.g. frontend / mobile; never use a code directory or technical term)",
	}),
	manager: Type.Optional(
		Type.Object(basePersonFields, {
			description: "Manager of this sub-department (automatically set to role: manager; required for a new sub-department, optional when adding members to an existing direct sub-department)",
		}),
	),
	members: Type.Optional(
		Type.Array(staffSchema, {
			description: "Optional: ordinary members of this sub-department (worker/reviewer/explorer; put the manager in the manager field)",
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
): { ok: true; hire: DelegateHireItem[] } | { ok: false; message: string } {
	const hire: DelegateHireItem[] = [];
	for (const dept of params.departments ?? []) {
		const deptName = dept.name.trim();
		if (!deptName) {
			return { ok: false, message: "each departments entry must carry a non-empty sub-department name" };
		}
		const staff = dept.members ?? [];
		if (!dept.manager && staff.length === 0) {
			return { ok: false, message: `sub-department "${deptName}" needs at least one of manager or members` };
		}
		if (dept.manager) {
			hire.push({
				name: dept.manager.name,
				...(dept.manager.codename !== undefined ? { codename: dept.manager.codename } : {}),
				...(dept.manager.persona !== undefined ? { persona: dept.manager.persona } : {}),
				...(dept.manager.cloneFrom !== undefined ? { cloneFrom: dept.manager.cloneFrom } : {}),
				...(dept.manager.cloneFocus !== undefined ? { cloneFocus: dept.manager.cloneFocus } : {}),
				role: "manager",
				department: deptName,
			});
		}
		for (const m of staff) {
			if ((m as { role?: string }).role === "manager") {
				return { ok: false, message: `sub-department "${deptName}": put the manager in the manager field, not inside members` };
			}
			hire.push({
				name: m.name,
				...(m.codename !== undefined ? { codename: m.codename } : {}),
				...(m.persona !== undefined ? { persona: m.persona } : {}),
				...(m.cloneFrom !== undefined ? { cloneFrom: m.cloneFrom } : {}),
				...(m.cloneFocus !== undefined ? { cloneFocus: m.cloneFocus } : {}),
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
			role: m.role ?? "worker",
		});
	}
	if (hire.length === 0) {
		return { ok: false, message: "hire requires at least one member in departments or members" };
	}
	return { ok: true, hire };
}

export function createHireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Hire in bulk for your department (members hires direct worker/reviewer/explorer), or create or extend direct sub-departments under your department via departments (sub-department manager and members in one call, bounded by maxDepartmentDepth). Reuse existing idle members of your department first; when there is a role gap, independent subtasks could run in parallel but idle workers are short, or cross-module work needs isolated context, actively hire. Hiring that keeps the whole team under the approval-start size (default 10 members, configurable via hireApprovalMinSize) needs no approval and joins the roster directly; once the team reaches that size, a single batch reaching the growth threshold of the whole team (default 30%, rounded up, e.g. 3 or more at 10 members with defaults; configurable via growthApprovalThreshold; both settings live in .pi/steward/config.json or /steward settings) requires approval.",
		promptSnippet: "Hire in bulk for your department, or create or extend direct sub-departments in one call via departments (supports cloneFrom cloning).",
		parameters,
		async execute(_id, params) {
			const flattened = flattenMemberHireParams(params);
			if (!flattened.ok) return refused(flattened.message);
			const requestId = nextRequestId("hire");
			return dispatchMemberRequest(
				{ kind: "delegate", requestId, generation, target: "", task: "", hire: flattened.hire },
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
