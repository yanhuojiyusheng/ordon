import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parentOf } from "../../team/department.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Enum(["create", "move", "lead", "dissolve"], {
		description:
			"create=new dept/sub-dept from seated members, move=reassign members, lead=change manager, dissolve=empty-shell dept only (live leave is CLI-only /steward dept suspend)",
	}),
	name: Type.Optional(Type.String({ description: "create: functional department name" })),
	department: Type.Optional(
		Type.String({ description: 'move/lead/dissolve: target department ("" or "direct" moves back to boss)' }),
	),
	parent: Type.Optional(Type.String({ description: "create: parent department for a sub-department" })),
	manager: Type.Optional(Type.String({ description: "lead/create: seated member name or codename" })),
	members: Type.Optional(Type.Array(Type.String(), { description: "move/create: existing member names or codenames" })),
	temporary: Type.Optional(Type.Boolean({ description: "create: temporary task-force department" })),
});

export function createDeptTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Organize seated members into departments by function (create/move/lead/dissolve; to hire a new manager/staff into a new department, use hire({ departments })). Rebinds roles without interrupting in-flight tasks.",
		promptSnippet: "Organize seated members into departments (create/move/lead/dissolve; use hire({ departments }) to hire).",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort is a normal outcome, not a crash: return the same clean cancelled result as talk / rework_task
			// (plain `throwIfAborted` would surface as an uncaught AbortError error card instead).
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "dept cancelled." }], details: { ok: false, status: "blocked" }, isError: true };
			}
			if ((params as Record<string, unknown>).hireManager !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: dept only operates on seated members and no longer accepts "hireManager"; use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }) to create a department with a new manager.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			const runtime = getRuntime(ctx);

			if (params.action === "create") {
				const deptName = (params.name ?? params.department ?? "").trim();
				const manager = (params.manager ?? "").trim();
				if (!deptName || !manager) {
					return {
						content: [
							{
								type: "text",
								text: "dept create requires a department name and a seated manager (to hire a new manager into a new department, use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] })).",
							},
						],
						details: { ok: false, action: "create" },
						isError: true,
					};
				}
				const members = params.members?.length ? params.members : undefined;
				const result = await runtime.createDepartment(deptName, manager, {
					...(params.parent?.trim() ? { parent: params.parent.trim() } : {}),
					...(members ? { members } : {}),
					...(params.temporary !== undefined ? { temporary: params.temporary } : {}),
				});
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: {
							ok: false,
							action: "create",
							department: result.department,
						},
						isError: true,
					};
				}

				const effectiveManager = manager;
				const createdDept = result.department ?? deptName;
				const parentDept = params.parent?.trim() || (runtime.team ? parentOf(runtime.team, createdDept) : undefined);
				const followUps = parentDept
					? [`"${createdDept}" sits under "${parentDept}"; keep routing later requests to the superior manager and do not dispatch directly to a sub-department manager or its members.`]
					: [`From now on route requests about "${createdDept}" to manager ${effectiveManager}; do not dispatch tasks across levels to department members or send reworks directly.`];
				if (!parentDept && !members) {
					followUps.push("If you still have direct members in the same function without a department, move them in with dept move, so you do not manage a manager and the same kind of executors at once.");
				}
				return {
					content: [{ type: "text", text: `${result.message}\n[org discipline] ${followUps.join("")}` }],
					details: { ok: true, action: "create", department: result.department },
				};
			}

			if (params.action === "move") {
				const members = params.members ?? [];
				if (members.length === 0) {
					return {
						content: [{ type: "text", text: "dept move requires the members list to move." }],
						details: { ok: false, action: "move" },
						isError: true,
					};
				}
				// `""` / `"direct"` and the Chinese alias for direct are explicit "back to boss direct" spellings, but a missing or
				// whitespace-only department is an input mistake: trimming it to `""` and forwarding would silently pull
				// members out of their department (and demote a moved manager), so refuse before touching the roster.
				const rawTarget = params.department ?? params.name;
				if (rawTarget === undefined) {
					return {
						content: [
							{
								type: "text",
								text: 'dept move requires a target department: pass department (use "" or "direct" to move members back to boss direct).',
							},
						],
						details: { ok: false, action: "move" },
						isError: true,
					};
				}
				const target = rawTarget.trim();
				if (rawTarget !== "" && !target) {
					return {
						content: [
							{
								type: "text",
								text: `Refused: dept move department ${JSON.stringify(rawTarget)} is blank after trimming; pass a department name, or "" / "direct" to move members back to boss direct`,
							},
						],
						details: { ok: false, action: "move", department: rawTarget },
						isError: true,
					};
				}
				const result = await runtime.moveMembers(target, members);
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: result.ok, action: "move", moved: result.moved },
					isError: !result.ok,
				};
			}

			if (params.action === "dissolve") {
				const targetDept = (params.department ?? params.name ?? "").trim();
				if (!targetDept) {
					return {
						content: [{ type: "text", text: "dept dissolve requires the empty department name to dissolve." }],
						details: { ok: false, action: "dissolve" },
						isError: true,
					};
				}
				const result = await runtime.dissolveEmptyDepartment(targetDept);
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: result.ok, action: "dissolve", department: result.department ?? targetDept },
					isError: !result.ok,
				};
			}

			const targetDept = (params.department ?? params.name ?? "").trim();
			const manager = (params.manager ?? "").trim();
			if (!targetDept || !manager) {
				return {
					content: [{ type: "text", text: "dept lead requires the department name and the new manager." }],
					details: { ok: false, action: "lead" },
					isError: true,
				};
			}
			const result = await runtime.appointManager(targetDept, manager);
			const parentDept = runtime.team ? parentOf(runtime.team, targetDept) : undefined;
			const discipline = parentDept
				? `"${targetDept}" sits under "${parentDept}"; keep routing later requests to the superior manager and do not dispatch directly to a sub-department manager.`
				: `From now on route requests about "${targetDept}" to the new manager ${manager}.`;
			const text = result.ok ? `${result.message}\n[org discipline] ${discipline}` : result.message;
			return {
				content: [{ type: "text", text }],
				details: { ok: result.ok, action: "lead", department: targetDept },
				isError: !result.ok,
			};
		},
	};
}