import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { HireDepartmentExistingMove, HirePoolAttachment, RackEvent } from "../../rack/rack-protocol.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

function makeBaseIdentityFields(describe: boolean) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		name: Type.String(d("Stable ASCII id")),
		codename: Type.Optional(Type.String(d("Natural human name (never a role title)"))),
		persona: Type.Optional(Type.String(d("Short style/expertise note"))),
		cloneFrom: Type.Optional(
			Type.String(
				d('Clone read-only context from "self" or a member in your department tree (auto-compacts >50k tokens)'),
			),
		),
		cloneFocus: Type.Optional(Type.String(d("Compaction focus hint with cloneFrom (<=300 chars)"))),
	};
}

function makePersonFields(describe: boolean) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		...makeBaseIdentityFields(describe),
		temporary: Type.Optional(Type.Boolean(d("Auto-release when assigned tasks finish"))),
	};
}

const barePoolPersonFields = makeBaseIdentityFields(false);
const barePersonFields = makePersonFields(false);
const describedPersonFields = makePersonFields(true);

const bareStaffSchema = Type.Object({
	...barePersonFields,
	role: Type.Optional(Type.Enum(["worker", "reviewer", "explorer"])),
});

const staffSchema = Type.Object({
	...describedPersonFields,
	role: Type.Optional(
		Type.Enum(["worker", "reviewer", "explorer"], {
			description:
				"Default worker. Code reviews/re-checks/audit shards must use reviewer; explorer resets context per task for fresh-eyes acceptance/recon (at most 1 per department for standing explorers, queue serially instead of hiring more; temporary explorers may scale in pools).",
		}),
	),
});

const subDepartmentSchema = Type.Object({
	name: Type.String({ description: "Functional sub-department name (or task-force name when temporary: true)" }),
	temporary: Type.Optional(Type.Boolean({ description: "Temporary task-force sub-department (auto-dissolves on manager completion)" })),
	manager: Type.Optional(Type.Object(barePersonFields, { description: "New sub-manager (required for new sub-department)" })),
	members: Type.Optional(Type.Array(bareStaffSchema, { description: "New staff under this sub-department" })),
	existingMembers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Direct non-manager members to move in after hiring" }),
	),
});

const poolSchema = Type.Object({
	name: Type.String({ minLength: 1, description: "Pool name (1-32 ASCII chars; inside your department)" }),
	role: Type.Optional(
		Type.Enum(["worker", "reviewer", "explorer"], {
			description: "Homogeneous leaf role (required when creating a new pool)",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({ description: "Temporary pool that auto-releases once drained (inherited by hired members)" }),
	),
	members: Type.Optional(
		Type.Array(Type.Object(barePoolPersonFields), {
			description: "New members to hire directly into this pool (inherits pool role and temporary)",
		}),
	),
	existingMembers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Seated department members to attach alongside newly hired members",
		}),
	),
});

const parameters = Type.Object({
	departments: Type.Optional(
		Type.Array(subDepartmentSchema, { description: "Create or extend direct sub-departments in one call" }),
	),
	pools: Type.Optional(
		Type.Array(poolSchema, {
			description: "Create or expand homogeneous worker/reviewer/explorer pools inside your department in one call",
		}),
	),
	members: Type.Optional(Type.Array(staffSchema, { description: "Direct department staff to hire" })),
});

type MemberHireParams = Static<typeof parameters>;
type DelegateHireItem = NonNullable<Extract<RackEvent, { kind: "delegate" }>["hire"]>[number];

function flattenMemberHireParams(
	params: MemberHireParams,
):
	| { ok: true; hire: DelegateHireItem[]; existingMoves: HireDepartmentExistingMove[]; poolAttachments: HirePoolAttachment[] }
	| { ok: false; message: string } {
	const hire: DelegateHireItem[] = [];
	const existingMoves: HireDepartmentExistingMove[] = [];
	const poolAttachments: HirePoolAttachment[] = [];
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
	for (const pool of params.pools ?? []) {
		const poolName = pool.name.trim();
		if (!poolName) {
			return { ok: false, message: "each pools entry must carry a non-empty pool name" };
		}
		const staff = pool.members ?? [];
		const existing = (pool.existingMembers ?? []).map((m) => m.trim()).filter(Boolean);
		if (staff.length === 0 && existing.length === 0) {
			return { ok: false, message: `pool "${poolName}" needs at least one of members or existingMembers` };
		}
		const hiredMembers: string[] = [];
		for (const m of staff) {
			const cleanName = m.name.trim();
			if (!cleanName) {
				return { ok: false, message: `pool "${poolName}" member name cannot be empty` };
			}
			hiredMembers.push(cleanName);
			hire.push({
				name: cleanName,
				...(m.codename !== undefined ? { codename: m.codename } : {}),
				...(m.persona !== undefined ? { persona: m.persona } : {}),
				...(m.cloneFrom !== undefined ? { cloneFrom: m.cloneFrom } : {}),
				...(m.cloneFocus !== undefined ? { cloneFocus: m.cloneFocus } : {}),
				...(pool.temporary !== undefined ? { temporary: pool.temporary } : {}),
				role: pool.role ?? "worker",
			});
		}
		poolAttachments.push({
			name: poolName,
			...(pool.role ? { role: pool.role } : {}),
			...(pool.temporary !== undefined ? { temporary: pool.temporary } : {}),
			hiredMembers,
			...(existing.length > 0 ? { existingMembers: existing } : {}),
		});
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
		if (poolAttachments.length > 0 && existingMoves.length === 0) {
			return {
				ok: false,
				message: 'hire requires at least one new member to hire (to create or update a pool using only seated members, use pool({ action: "create" | "add", ... }))',
			};
		}
		if (existingMoves.length > 0) {
			return { ok: false, message: 'hire requires at least one new member to hire (to only move existing members, use dept({ action: "move" }))' };
		}
		return { ok: false, message: "hire requires at least one member in departments, pools, or members" };
	}
	return { ok: true, hire, existingMoves, poolAttachments };
}

export function createHireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Single recruiting tool: batch-hire department staff, direct sub-departments, and/or homogeneous department pools (standing or temporary: true; reuse idle members first). All hires within maxTeamSize (default 30, via .pi/steward/config.json) join directly with no approval needed.",
		promptSnippet: "Batch-hire department staff, direct sub-departments, or homogeneous pools (standing or temporary: true; supports cloneFrom).",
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
					...(flattened.poolAttachments.length > 0 ? { poolAttachments: flattened.poolAttachments } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this hire request (connection closed); try again when it is back.",
					submittedText: `Hire request handed to the front-end (${flattened.hire.length} member(s), request ${requestId}); the front-end validates maxTeamSize and persists the roster, and the result will be sent back to your session.`,
					submittedDetails: { count: flattened.hire.length },
				},
			);
		},
	});
}
