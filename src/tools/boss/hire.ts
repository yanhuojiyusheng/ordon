import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { DEFAULT_CONFIG } from "../../team/types.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import type { HireDepartmentExistingMove, HirePoolAttachment } from "../../rack/rack-protocol.js";
import type { HireInput } from "../../workflow/runtime-types.js";

function makeBaseIdentityFields(describe: boolean) {
	const d = (description: string) => (describe ? { description } : {});
	return {
		name: Type.String(d("Stable ASCII id")),
		codename: Type.Optional(Type.String(d("Natural human name (never a role title)"))),
		persona: Type.Optional(Type.String(d("Short style/expertise note written to agents/<name>.md"))),
		cloneFrom: Type.Optional(
			Type.String(
				d('Clone read-only context from "boss"/"self" or a seated member (auto-compacts >50k tokens)'),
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

const bareStaffRoleField = Type.Optional(Type.Enum(["worker", "reviewer", "explorer"]));

const departmentSchema = Type.Object({
	name: Type.String({ description: "Use a standing functional department name (or task-force name when temporary: true)" }),
	parent: Type.Optional(Type.String({ description: "Parent department name for sub-departments" })),
	temporary: Type.Optional(Type.Boolean({ description: "Temporary task-force department (auto-dissolves on manager completion)" })),
	manager: Type.Optional(Type.Object(barePersonFields, { description: "New manager (required for new department)" })),
	members: Type.Optional(
		Type.Array(Type.Object({ ...barePersonFields, role: bareStaffRoleField }), {
			description: "New staff under this department",
		}),
	),
	existingMembers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Seated members to move in after hiring" }),
	),
});

const poolSchema = Type.Object({
	name: Type.String({ minLength: 1, description: "Pool name (1-32 ASCII chars; boss direct tier)" }),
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
			description: "Seated in-scope members to attach alongside newly hired members",
		}),
	),
});

const flatMemberSchema = Type.Object({
	...describedPersonFields,
	role: Type.Optional(
		Type.Enum(["manager", "worker", "reviewer", "explorer"], {
			description:
				"Default worker. Code reviews/re-checks/audit shards must use reviewer; explorer resets context per task for fresh-eyes acceptance/recon (at most 1 per department for standing explorers, queue serially instead of hiring more; temporary explorers may scale in pools).",
		}),
	),
	department: Type.Optional(Type.String({ description: "Existing department name (omit for boss-direct; use departments[] to create sub-departments)" })),
});

const parameters = Type.Object({
	departments: Type.Optional(
		Type.Array(departmentSchema, {
			description: "Build or expand departments/sub-departments with manager, new staff, and optional existingMembers in one call",
		}),
	),
	pools: Type.Optional(
		Type.Array(poolSchema, {
			description: "Create or expand homogeneous worker/reviewer/explorer pools (standing or temporary: true) in one call",
		}),
	),
	members: Type.Optional(
		Type.Array(flatMemberSchema, { description: "Direct boss members or flat hires into an existing department" }),
	),
});

type HireParams = Static<typeof parameters>;

function flattenBossHireParams(
	params: HireParams,
):
	| { ok: true; inputs: HireInput[]; existingMoves: HireDepartmentExistingMove[]; poolAttachments: HirePoolAttachment[] }
	| { ok: false; message: string } {
	const inputs: HireInput[] = [];
	const existingMoves: HireDepartmentExistingMove[] = [];
	const poolAttachments: HirePoolAttachment[] = [];
	for (const dept of params.departments ?? []) {
		const deptName = dept.name.trim();
		if (!deptName) {
			return { ok: false, message: "each departments entry must carry a non-empty department name" };
		}
		const parentDept = dept.parent?.trim() || undefined;
		const staff = dept.members ?? [];
		const existing = (dept.existingMembers ?? []).map((m) => m.trim()).filter(Boolean);
		if (!dept.manager && staff.length === 0 && existing.length === 0) {
			return { ok: false, message: `department "${deptName}" needs at least one of manager or members (or existingMembers)` };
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
				return { ok: false, message: `temporary department "${deptName}" cannot hire non-temporary manager "${dept.manager.name}"` };
			}
			const effectiveTemp = deptTemp === true ? true : dept.manager.temporary;
			inputs.push({
				name: dept.manager.name,
				codename: dept.manager.codename,
				role: "manager",
				department: deptName,
				...(parentDept ? { parentDepartment: parentDept } : {}),
				persona: dept.manager.persona,
				cloneFrom: dept.manager.cloneFrom,
				cloneFocus: dept.manager.cloneFocus,
				...(effectiveTemp !== undefined ? { temporary: effectiveTemp } : {}),
				...(deptTemp !== undefined ? { departmentTemporary: deptTemp } : {}),
			});
		}
		for (const m of staff) {
			if ((m as { role?: string }).role === "manager") {
				return { ok: false, message: `department "${deptName}": put the manager in the manager field, not inside members` };
			}
			if (deptTemp === true && m.temporary === false) {
				return { ok: false, message: `temporary department "${deptName}" cannot hire non-temporary member "${m.name}"` };
			}
			const effectiveTemp = deptTemp === true ? true : m.temporary;
			inputs.push({
				name: m.name,
				codename: m.codename,
				role: m.role ?? "worker",
				department: deptName,
				...(parentDept ? { parentDepartment: parentDept } : {}),
				persona: m.persona,
				cloneFrom: m.cloneFrom,
				cloneFocus: m.cloneFocus,
				...(effectiveTemp !== undefined ? { temporary: effectiveTemp } : {}),
				...(deptTemp !== undefined ? { departmentTemporary: deptTemp } : {}),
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
				codename: m.codename,
				role: pool.role ?? "worker",
				persona: m.persona,
				cloneFrom: m.cloneFrom,
				cloneFocus: m.cloneFocus,
				...(pool.temporary !== undefined ? { temporary: pool.temporary } : {}),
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
		if ((m as Record<string, unknown>).parentDepartment !== undefined) {
			return {
				ok: false,
				message:
					'Refused: members[].parentDepartment is removed; create sub-departments via hire({ departments: [{ name, parent, manager, members }] }).',
			};
		}
		inputs.push({
			name: m.name,
			codename: m.codename,
			role: m.role ?? "worker",
			department: m.department,
			persona: m.persona,
			cloneFrom: m.cloneFrom,
			cloneFocus: m.cloneFocus,
			...(m.temporary !== undefined ? { temporary: m.temporary } : {}),
		});
	}
	if (inputs.length === 0) {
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
	return { ok: true, inputs, existingMoves, poolAttachments };
}

type HireDetails = {
	ok: boolean;
	status: Awaited<ReturnType<StewardRuntime["hire"]>>["status"] | "blocked";
	requestId?: string;
	members: Array<{ name: string; codename: string }>;
};

const APPROVAL_SUMMARIES = {
	pending: { en: "Pending approval", zh: "待审批" },
	rejected: { en: "Not approved", zh: "未获批准" },
} as const;

export function createHireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, HireDetails> {
	return {
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Single recruiting tool: batch-hire direct members, functional departments/sub-departments, and/or homogeneous pools (standing or temporary: true; reuse matching idle members first). All hires within maxTeamSize (default 30, via .pi/steward/config.json) join directly with no approval needed.",
		promptSnippet: "Batch-hire direct members, departments, or homogeneous pools (standing or temporary: true; supports cloneFrom).",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort is a normal outcome, not a crash: return the same clean cancelled result as talk / rework_task
			// (plain `throwIfAborted` would surface as an uncaught AbortError error card instead).
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "hire cancelled." }], details: { ok: false, status: "blocked", members: [] }, isError: true };
			}
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const blocked = runtime.hireBlock();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked", members: [] }, isError: true };
			}
			const flattened = flattenBossHireParams(params);
			if (!flattened.ok) {
				return { content: [{ type: "text", text: flattened.message }], details: { ok: false, status: "error", members: [] }, isError: true };
			}
			const needsAttach = flattened.existingMoves.length > 0 || flattened.poolAttachments.length > 0;
			const result =
				needsAttach && typeof runtime.hireWithExistingMoves === "function"
					? await runtime.hireWithExistingMoves(
							flattened.inputs,
							flattened.existingMoves,
							undefined,
							undefined,
							flattened.poolAttachments,
						)
					: await runtime.hire(flattened.inputs);

			let text = result.message;
			const canCreateDept = (runtime.config?.maxDepartmentDepth ?? 1) >= 1;
			const remindThreshold =
				runtime.config?.directSpanRemindThreshold ?? DEFAULT_CONFIG.directSpanRemindThreshold;
			const pooledNames = new Set(flattened.poolAttachments.flatMap((p) => p.hiredMembers));
			const hiredPermanentDirect = flattened.inputs.some(
				(m) => !m.department?.trim() && m.temporary !== true && !pooledNames.has(m.name.trim()),
			);
			if (result.ok && result.status === "admitted" && canCreateDept && hiredPermanentDirect && remindThreshold > 0) {
				const directMembers = runtime.permanentDirectMembers?.() ?? runtime.directMembers?.() ?? [];
				if (directMembers.length >= remindThreshold) {
					const list = directMembers.map((name) => `${runtime.codenameOf(name)}(${name})`).join(", ");
					// The roster layer already appended `[org suggestion] …` to result.message, so this tool rewrites that same line instead of
					// appending a second reminder: the model must see exactly one span reminder (same prefix on both sides).
					const reminder = `[org span warning] You now have ${directMembers.length} direct members without a department (${list}). Before dispatch, use dept({ action: "create", name, manager, members }) to build a department by function (e.g. development / quality; never name it after a code module), appoint a manager, and move idle staff with related work under that manager; route new work through managers.`;
					text = text.includes("\n[org suggestion] ")
						? text.replace(/\n\[org suggestion\] [^\n]*/, () => `\n${reminder}`)
						: `${text}\n${reminder}`;
				}
			}

			return {
				content: [{ type: "text", text }],
				details: {
					ok: result.ok,
					status: result.status,
					requestId: result.requestId,
					members: result.members.map(({ name, codename }) => ({ name, codename })),
				},
				isError: result.status === "error",
			};
		},
		renderResult(result, { expanded }, theme, { outputPad, isError }) {
			const { details } = result;
			if (!expanded && details?.status === "admitted") {
				const names = cardJoin(details.members.map(({ name, codename }) => codename || name));
				return new Text(`${theme.fg("success", pickLang(cardLang(), { en: "Hired", zh: "已入册" }))} · ${names}`, outputPad, 0);
			}
			if (!expanded && (details?.status === "pending" || details?.status === "rejected")) {
				const label = theme.fg("warning", pickLang(cardLang(), APPROVAL_SUMMARIES[details.status]));
				return new Text(details.requestId ? `${label} · ${details.requestId}` : label, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}