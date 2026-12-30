/**
 * Shared TypeBox schemas, descriptions, and payload normalizer for the `hire` tool
 * (isomorphic across Boss and sitting Managers).
 *
 * Single source of truth for recruiting contracts and role descriptions.
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import { Type, type Static } from "typebox";
import { stringEnum } from "./string-enum.ts";
import type { HireDepartmentExistingMove, HirePoolAttachment, RackEvent } from "../rack/rack-protocol.ts";
import type { HireInput } from "../workflow/runtime-types.ts";

export type HireToolScope = "boss" | "member";

export const HIRE_ROLE_DESCRIPTION = 'Default "worker" (see Roles in system prompt)';

export const HIRE_POOLS_DESCRIPTION = "Create or expand homogeneous leaf pools in one call";

export const HIRE_DEPARTMENTS_DESCRIPTION =
	'Create or expand functional (sub-)departments in one call (e.g. [{ name: "delivery", manager: { name: "m1" } }] — omit members to let the manager hire its own team; also supports members, existingMembers, and temporary: true)';

function makeBaseIdentityFields(describe: boolean, scope: HireToolScope) {
	const d = (description: string) => (describe ? { description } : {});
	const cloneDesc =
		scope === "boss"
			? 'Clone read-only context from "boss"/"self" or a seated member (auto-compacts >50k tokens)'
			: 'Clone read-only context from "self" or a member in your department tree (auto-compacts >50k tokens)';
	const personaDesc =
		scope === "boss"
			? "Short style/expertise note written to agents/<name>.md"
			: "Short style/expertise note";
	return {
		name: Type.String(d("Stable ASCII id")),
		codename: Type.Optional(Type.String(d("Natural human name (never a role title)"))),
		persona: Type.Optional(Type.String(d(personaDesc))),
		cloneFrom: Type.Optional(Type.String(d(cloneDesc))),
		cloneFocus: Type.Optional(Type.String(d("Compaction focus hint with cloneFrom (<=300 chars)"))),
	};
}

function makePersonFields(describe: boolean, scope: HireToolScope) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		...makeBaseIdentityFields(describe, scope),
		temporary: Type.Optional(Type.Boolean(d("Auto-release when assigned tasks finish"))),
	};
}

const barePoolPersonFields = makeBaseIdentityFields(false, "boss");
const barePersonFields = makePersonFields(false, "boss");
const bareStaffRoleField = Type.Optional(stringEnum(["worker", "reviewer", "explorer"]));
const bareStaffSchema = Type.Object({ ...barePersonFields, role: bareStaffRoleField });

function makePoolSchema(scope: HireToolScope) {
	const where = scope === "boss" ? "boss direct tier" : "inside your department";
	const existingDesc =
		scope === "boss"
			? "Seated in-scope members to attach alongside newly hired members"
			: "Seated department members to attach alongside newly hired members";
	return Type.Object({
		name: Type.String({ minLength: 1, description: `Pool name (1-32 ASCII chars; ${where})` }),
		role: Type.Optional(
			stringEnum(["worker", "reviewer", "explorer"], {
				description: "Homogeneous leaf role (required when creating a new pool)",
			}),
		),
		temporary: Type.Optional(
			Type.Boolean({
				description:
					"Temporary pool: members auto-release individually when idle and the pool dissolves once empty (omit for reusable multi-round pools; inherited by hired members)",
			}),
		),
		members: Type.Optional(
			Type.Array(Type.Object(barePoolPersonFields), {
				description: "New members to hire directly into this pool (inherits pool role and temporary)",
			}),
		),
		existingMembers: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: existingDesc })),
	});
}

export const bossHireParametersSchema = Type.Object({
	departments: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String({
					description: "Use a standing functional department name (or task-force name when temporary: true)",
				}),
				parent: Type.Optional(Type.String({ description: "Parent department name for sub-departments" })),
				temporary: Type.Optional(
					Type.Boolean({ description: "Temporary task-force department (auto-dissolves on manager completion)" }),
				),
				manager: Type.Optional(Type.Object(barePersonFields, { description: "New manager (required for new department)" })),
				members: Type.Optional(
					Type.Array(bareStaffSchema, { description: "Optional initial staff (omit to let the manager hire its own team)" }),
				),
				existingMembers: Type.Optional(
					Type.Array(Type.String({ minLength: 1 }), { description: "Seated members to move in after hiring" }),
				),
			}),
			{ description: HIRE_DEPARTMENTS_DESCRIPTION },
		),
	),
	pools: Type.Optional(Type.Array(makePoolSchema("boss"), { description: HIRE_POOLS_DESCRIPTION })),
	members: Type.Optional(
		Type.Array(
			Type.Object({
				...makePersonFields(true, "boss"),
				role: Type.Optional(
					stringEnum(["manager", "worker", "reviewer", "explorer"], { description: HIRE_ROLE_DESCRIPTION }),
				),
				department: Type.Optional(
					Type.String({
						description: "Existing department name to top up (omit for boss-direct; use departments[] to create a new department with a manager)",
					}),
				),
			}),
			{ description: "Direct boss members or flat hires into an existing department" },
		),
	),
});

export const memberHireParametersSchema = Type.Object({
	departments: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String({
					description: "Use a standing functional sub-department name (or task-force name when temporary: true)",
				}),
				temporary: Type.Optional(
					Type.Boolean({ description: "Temporary task-force sub-department (auto-dissolves on manager completion)" }),
				),
				manager: Type.Optional(
					Type.Object(barePersonFields, { description: "New sub-manager (required for new sub-department)" }),
				),
				members: Type.Optional(
					Type.Array(bareStaffSchema, { description: "Optional initial staff (omit to let the sub-manager hire its own team)" }),
				),
				existingMembers: Type.Optional(
					Type.Array(Type.String({ minLength: 1 }), { description: "Direct non-manager members to move in after hiring" }),
				),
			}),
			{ description: HIRE_DEPARTMENTS_DESCRIPTION },
		),
	),
	pools: Type.Optional(Type.Array(makePoolSchema("member"), { description: HIRE_POOLS_DESCRIPTION })),
	members: Type.Optional(
		Type.Array(
			Type.Object({
				...makePersonFields(true, "member"),
				role: Type.Optional(stringEnum(["worker", "reviewer", "explorer"], { description: HIRE_ROLE_DESCRIPTION })),
			}),
			{ description: "Direct department staff to hire" },
		),
	),
});

export type BossHireParams = Static<typeof bossHireParametersSchema>;
export type MemberHireParams = Static<typeof memberHireParametersSchema>;
export type DelegateHireItem = NonNullable<Extract<RackEvent, { kind: "delegate" }>["hire"]>[number];

export function hireToolDocs(scope: HireToolScope): { description: string; promptSnippet: string } {
	const targetPhrase =
		scope === "boss"
			? "direct members, functional departments/sub-departments, and/or homogeneous pools"
			: "department staff, direct sub-departments, and/or homogeneous department pools";
	const snippetTarget =
		scope === "boss"
			? "direct members, departments, or homogeneous pools"
			: "department staff, direct sub-departments, or homogeneous pools";
	return {
		description: `[model-only] Single recruiting tool: batch-hire ${targetPhrase} (standing or temporary: true; hires within maxTeamSize in .pi/ordon/config.json join directly with no approval needed; reuse matching idle members first).`,
		promptSnippet: `Batch-hire ${snippetTarget} (standing or temporary: true; supports cloneFrom).`,
	};
}

export function flattenHireParams(
	params: BossHireParams,
	scope: "boss",
):
	| { ok: true; inputs: HireInput[]; existingMoves: HireDepartmentExistingMove[]; poolAttachments: HirePoolAttachment[] }
	| { ok: false; message: string };
export function flattenHireParams(
	params: MemberHireParams,
	scope: "member",
):
	| { ok: true; inputs: DelegateHireItem[]; existingMoves: HireDepartmentExistingMove[]; poolAttachments: HirePoolAttachment[] }
	| { ok: false; message: string };
export function flattenHireParams(
	params: BossHireParams | MemberHireParams,
	scope: HireToolScope,
):
	| {
			ok: true;
			inputs: Array<HireInput | DelegateHireItem>;
			existingMoves: HireDepartmentExistingMove[];
			poolAttachments: HirePoolAttachment[];
	  }
	| { ok: false; message: string } {
	const deptLabel = scope === "boss" ? "department" : "sub-department";
	const inputs: Array<HireInput | DelegateHireItem> = [];
	const existingMoves: HireDepartmentExistingMove[] = [];
	const poolAttachments: HirePoolAttachment[] = [];

	for (const dept of params.departments ?? []) {
		const deptName = dept.name.trim();
		if (!deptName) {
			return { ok: false, message: `each departments entry must carry a non-empty ${deptLabel} name` };
		}
		const parentDept = scope === "boss" ? (dept as NonNullable<BossHireParams["departments"]>[number]).parent?.trim() || undefined : undefined;
		const staff = dept.members ?? [];
		const existing = (dept.existingMembers ?? []).map((m) => m.trim()).filter(Boolean);
		if (!dept.manager && staff.length === 0 && existing.length === 0) {
			return { ok: false, message: `${deptLabel} "${deptName}" needs at least one of manager or members (or existingMembers)` };
		}
		if (existing.length > 0) {
			existingMoves.push({
				department: deptName,
				...(parentDept ? { parent: parentDept } : {}),
				...(dept.temporary !== undefined ? { temporary: dept.temporary } : {}),
				members: existing,
			});
		}
		const deptTemp = dept.temporary;
		if (dept.manager) {
			if (deptTemp === true && dept.manager.temporary === false) {
				return { ok: false, message: `temporary ${deptLabel} "${deptName}" cannot hire non-temporary manager "${dept.manager.name}"` };
			}
			const effectiveTemp = deptTemp === true ? true : dept.manager.temporary;
			inputs.push({
				name: dept.manager.name,
				...(dept.manager.codename !== undefined ? { codename: dept.manager.codename } : {}),
				...(dept.manager.persona !== undefined ? { persona: dept.manager.persona } : {}),
				...(dept.manager.cloneFrom !== undefined ? { cloneFrom: dept.manager.cloneFrom } : {}),
				...(dept.manager.cloneFocus !== undefined ? { cloneFocus: dept.manager.cloneFocus } : {}),
				...(effectiveTemp !== undefined ? { temporary: effectiveTemp } : {}),
				...(deptTemp !== undefined ? { departmentTemporary: deptTemp } : {}),
				role: "manager",
				department: deptName,
				...(parentDept ? { parentDepartment: parentDept } : {}),
			});
		}
		for (const m of staff) {
			if ((m as { role?: string }).role === "manager") {
				return { ok: false, message: `${deptLabel} "${deptName}": put the manager in the manager field, not inside members` };
			}
			if (deptTemp === true && m.temporary === false) {
				return { ok: false, message: `temporary ${deptLabel} "${deptName}" cannot hire non-temporary member "${m.name}"` };
			}
			const effectiveTemp = deptTemp === true ? true : m.temporary;
			inputs.push({
				name: m.name,
				...(m.codename !== undefined ? { codename: m.codename } : {}),
				...(m.persona !== undefined ? { persona: m.persona } : {}),
				...(m.cloneFrom !== undefined ? { cloneFrom: m.cloneFrom } : {}),
				...(m.cloneFocus !== undefined ? { cloneFocus: m.cloneFocus } : {}),
				...(effectiveTemp !== undefined ? { temporary: effectiveTemp } : {}),
				...(deptTemp !== undefined ? { departmentTemporary: deptTemp } : {}),
				role: m.role ?? "worker",
				department: deptName,
				...(parentDept ? { parentDepartment: parentDept } : {}),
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
			inputs.push({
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
		if (scope === "boss" && (m as Record<string, unknown>).parentDepartment !== undefined) {
			return {
				ok: false,
				message:
					'Refused: members[].parentDepartment is removed; create sub-departments via hire({ departments: [{ name, parent, manager }] }).',
			};
		}
		const dept = scope === "boss" ? (m as NonNullable<BossHireParams["members"]>[number]).department : undefined;
		if (scope === "boss" && m.role === "manager" && !dept?.trim()) {
			return {
				ok: false,
				message: `Refused: role "manager" on "${m.name}" requires a department; create a department in one call via hire({ departments: [{ name, manager: { name: "${m.name}" } }] }) (members optional).`,
			};
		}
		inputs.push({
			name: m.name,
			...(m.codename !== undefined ? { codename: m.codename } : {}),
			...(m.persona !== undefined ? { persona: m.persona } : {}),
			...(m.cloneFrom !== undefined ? { cloneFrom: m.cloneFrom } : {}),
			...(m.cloneFocus !== undefined ? { cloneFocus: m.cloneFocus } : {}),
			...(m.temporary !== undefined ? { temporary: m.temporary } : {}),
			...(dept !== undefined ? { department: dept } : {}),
			role: m.role ?? "worker",
		});
	}

	if (inputs.length === 0) {
		if (poolAttachments.length > 0 && existingMoves.length === 0) {
			return {
				ok: false,
				message:
					'hire requires at least one new member to hire (to create or update a pool using only seated members, use pool({ action: "create" | "add", ... }))',
			};
		}
		if (existingMoves.length > 0) {
			return {
				ok: false,
				message: 'hire requires at least one new member to hire (to only move existing members, use dept({ action: "move" }))',
			};
		}
		return { ok: false, message: "hire requires at least one member in departments, pools, or members" };
	}

	return { ok: true, inputs, existingMoves, poolAttachments };
}
