import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { DEFAULT_CONFIG } from "../../team/types.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import type { HireDepartmentExistingMove } from "../../rack/rack-protocol.js";
import type { HireInput } from "../../workflow/runtime-types.js";

const basePersonFields = {
	name: Type.String({ description: "Stable id (letters, digits, and ._-), used as the roster and session file name" }),
	codename: Type.Optional(Type.String({ description: "An easy-to-say natural human name, e.g. A-Yan / Xiao-Man / Lao-Chen; never a role title" })),
	persona: Type.Optional(
		Type.String({
			description: "Optional: short personality, style, or expertise description for this member, written to .pi/steward/agents/<name>.md",
		}),
	),
	cloneFrom: Type.Optional(
		Type.String({
			description:
				'Optional: clone an existing session\'s read-only investigation and recent conclusions (pass "boss" / "self" or an existing member name/codename); the new member may switch roles, user messages, thinking, injected blocks, and management/non-read-only tool history are stripped entirely, and one Pi compaction with the new member model runs automatically when over 50k tokens',
		}),
	),
	cloneFocus: Type.Optional(
		Type.String({
			description: "Optional: used with cloneFrom; focus hint for the Pi compaction triggered when over 50k tokens (≤300 chars)",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional: mark this member as temporary (exempt from permanent span reminders and expansion growth approval; standalone temporary members auto-release when their assigned tasks finish while keeping deliverables and history)",
		}),
	),
};

const staffRoleField = Type.Optional(
	Type.Enum(["worker", "reviewer", "explorer"], {
		description:
			"Defaults to worker. Use worker for writing code and changing tests; patch-level code review on frozen worktrees, multi-round rework re-checks, and parallel module audit shards must use reviewer (continuity memory; avoids tripping write gates and empty isolation dirs); use explorer for fresh-eyes (newcomer-perspective) milestone/final acceptance, unknown-root-cause investigation, and cold-start recon—usually at most 1 per department (or boss-direct tier): it resets context per task keeping only a structural project map (zero prior conclusions), so queue tasks to it serially instead of hiring more",
	}),
);

const departmentSchema = Type.Object({
	name: Type.String({
		description: "A standing department name kept across tasks (e.g. R&D / QA / Frontend), or a focused task-force name when temporary: true; never a code directory or technical jargon such as core / runtime",
	}),
	parent: Type.Optional(
		Type.String({
			description: "Optional: parent department name (builds multi-level sub-departments directly; may be an existing department or one declared earlier in this batch; subject to maxDepartmentDepth; sub-departments under a temporary department must also set temporary: true)",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional: create a temporary task-force department (e.g. short-term audit or verification squad). All its members and sub-departments must be temporary (non-temporary hires are refused), it is exempt from permanent span reminders and expansion growth approval, and the whole temporary department auto-dissolves once its manager's task finishes while preserving deliverables, archives, and history",
		}),
	),
	manager: Type.Optional(
		Type.Object(basePersonFields, {
			description: "Manager of this department (automatically set to role: manager; required for a new department, may be omitted when reinforcing an existing department)",
		}),
	),
	members: Type.Optional(
		Type.Array(
			Type.Object({
				...basePersonFields,
				role: staffRoleField,
			}),
			{ description: "Optional: new ordinary members to hire under this department (worker/reviewer/explorer; put the manager in the manager field)" },
		),
	),
	existingMembers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description:
				"Optional: existing seated member names or codenames to move into this department right after the hire succeeds (validated upfront before hiring).",
		}),
	),
});

const flatMemberSchema = Type.Object({
	...basePersonFields,
	role: Type.Optional(
		Type.Enum(["manager", "worker", "reviewer", "explorer"], {
			description:
				"Defaults to worker. Use worker for writing code and changing tests; patch-level code review on frozen worktrees, multi-round rework re-checks, and parallel module audit shards must use reviewer (avoids tripping write gates and empty isolation dirs); use explorer for fresh-eyes milestone/final acceptance, unknown-root-cause investigation, and cold-start recon—usually at most 1 per department (or boss-direct tier), queuing tasks serially instead of hiring more; use manager for department coordination",
		}),
	),
	department: Type.Optional(
		Type.String({
			description:
				'A standing department name kept across tasks (e.g. R&D / QA / Frontend); never a code directory or technical jargon such as core / runtime. Leave empty = direct boss. To enter a department that does not exist yet, prefer the top-level departments parameter, or bring a member with role: "manager" in the same batch',
		}),
	),
	parentDepartment: Type.Optional(
		Type.String({
			description: "Optional: used with department to name the parent of a new sub-department (prefer departments[].parent at the top level)",
		}),
	),
});

const parameters = Type.Object({
	departments: Type.Optional(
		Type.Array(departmentSchema, {
			description:
				"Recommended (multi-function / medium-to-large teams): recruit group by standing function department, building the department, appointing its manager, and assembling its members in one call; supports building sub-departments in the same batch via parent, and adding members to an existing department by omitting manager",
		}),
	),
	members: Type.Optional(
		Type.Array(flatMemberSchema, {
			description: "Optional: recruit direct boss members (department left empty) or assign department flatly; can be mixed with departments in one batch, with only one approval prompt for the whole batch",
		}),
	),
});

type HireParams = Static<typeof parameters>;

function flattenBossHireParams(
	params: HireParams,
): { ok: true; inputs: HireInput[]; existingMoves: HireDepartmentExistingMove[] } | { ok: false; message: string } {
	const inputs: HireInput[] = [];
	const existingMoves: HireDepartmentExistingMove[] = [];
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
	for (const m of params.members ?? []) {
		const parentDept = m.parentDepartment?.trim() || undefined;
		inputs.push({
			name: m.name,
			codename: m.codename,
			role: m.role ?? "worker",
			department: m.department,
			...(parentDept ? { parentDepartment: parentDept } : {}),
			persona: m.persona,
			cloneFrom: m.cloneFrom,
			cloneFocus: m.cloneFocus,
			...(m.temporary !== undefined ? { temporary: m.temporary } : {}),
		});
	}
	if (inputs.length === 0) {
		if (existingMoves.length > 0) {
			return { ok: false, message: 'hire requires at least one new member to hire (to only move existing members, use dept({ action: "move" }))' };
		}
		return { ok: false, message: "hire requires at least one member in departments or members" };
	}
	return { ok: true, inputs, existingMoves };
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
			"Batch-recruit team members. Builds standing function departments or temporary task-force departments (temporary: true) with manager and members in one departments call, or recruits direct boss members (standing or temporary: true) via members; the two can be mixed in one batch with a single approval prompt. Standalone temporary members auto-release when their assigned tasks finish; temporary departments cannot hire non-temporary staff and auto-dissolve when their manager's task finishes (deliverables and history are preserved). Staff to task difficulty and gaps, preferring the reuse of idle members that match. The first batch on an empty team needs approval; with an existing team, temporary expansions join directly within maxTeamSize, and permanent hires that keep it under the approval-start size (default 10 members, configurable via hireApprovalMinSize) are admitted without approval; once the team reaches that size, a permanent batch reaching the growth threshold of current size (default 30%, rounded up, configurable via growthApprovalThreshold; both settings live in .pi/steward/config.json or /steward settings) needs approval; exceeding the hard cap is rejected.",
		promptSnippet: "Batch-recruit direct members or departments (standing or temporary: true; supports cloneFrom cloning).",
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
			const result =
				flattened.existingMoves.length > 0 && typeof runtime.hireWithExistingMoves === "function"
					? await runtime.hireWithExistingMoves(flattened.inputs, flattened.existingMoves)
					: await runtime.hire(flattened.inputs);

			let text = result.message;
			const canCreateDept = (runtime.config?.maxDepartmentDepth ?? 1) >= 1;
			const remindThreshold =
				runtime.config?.directSpanRemindThreshold ?? DEFAULT_CONFIG.directSpanRemindThreshold;
			const hiredPermanentDirect = flattened.inputs.some((m) => !m.department?.trim() && m.temporary !== true);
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
		renderResult(result, { expanded }, theme, { outputPad }) {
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
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}