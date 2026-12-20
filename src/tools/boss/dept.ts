import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parentOf } from "../../team/department.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const hireManagerSchema = Type.Object(
	{
		name: Type.String({ description: "Stable ASCII id" }),
		codename: Type.Optional(Type.String()),
		persona: Type.Optional(Type.String()),
		cloneFrom: Type.Optional(Type.String()),
		cloneFocus: Type.Optional(Type.String()),
		temporary: Type.Optional(Type.Boolean()),
	},
	{ description: "create: hire a new manager atomically (alternative to manager)" },
);

const parameters = Type.Object({
	action: Type.Enum(["create", "move", "lead", "dissolve"], {
		description:
			"create=new dept/sub-dept, move=reassign members, lead=change manager, dissolve=empty-shell dept only (live leave is CLI-only /steward dept suspend)",
	}),
	name: Type.Optional(Type.String({ description: "create: functional department name" })),
	department: Type.Optional(
		Type.String({ description: 'move/lead/dissolve: target department ("" or "direct" moves back to boss)' }),
	),
	parent: Type.Optional(Type.String({ description: "create: parent department for a sub-department" })),
	manager: Type.Optional(Type.String({ description: "lead/create: seated member name or codename" })),
	hireManager: Type.Optional(hireManagerSchema),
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
			"Manage departments by function (create/move/lead/dissolve); rebinds roles without interrupting in-flight tasks and hands over unfinished tasks to the sitting manager.",
		promptSnippet: "Manage departments, member moves, managers, or empty-shell dissolution (create/move/lead/dissolve).",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort is a normal outcome, not a crash: return the same clean cancelled result as talk / rework_task
			// (plain `throwIfAborted` would surface as an uncaught AbortError error card instead).
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "dept cancelled." }], details: { ok: false, status: "blocked" }, isError: true };
			}
			const runtime = getRuntime(ctx);

			if (params.action === "create") {
				const deptName = (params.name ?? params.department ?? "").trim();
				const manager = (params.manager ?? "").trim();
				const hireManager = params.hireManager;
				if (manager && hireManager) {
					return {
						content: [{ type: "text", text: "dept create accepts either manager (existing member) or hireManager (new hire), not both." }],
						details: { ok: false, action: "create" },
						isError: true,
					};
				}
				if (!deptName || (!manager && !hireManager?.name?.trim())) {
					return {
						content: [{ type: "text", text: "dept create requires a department name and either an existing manager or hireManager." }],
						details: { ok: false, action: "create" },
						isError: true,
					};
				}
				const members = params.members?.length ? params.members : undefined;
				let result: { ok: boolean; status?: string; requestId?: string; department?: string; manager?: string; message: string };
				if (hireManager) {
					const blocked = runtime.hireBlock?.();
					if (blocked) {
						return {
							content: [{ type: "text", text: blocked }],
							details: { ok: false, action: "create", status: "blocked" },
							isError: true,
						};
					}
					result = await runtime.createDepartmentWithHiredManager(deptName, hireManager, {
						...(params.parent?.trim() ? { parent: params.parent.trim() } : {}),
						...(members ? { members } : {}),
						...(params.temporary !== undefined ? { temporary: params.temporary } : {}),
					});
				} else {
					result = await runtime.createDepartment(deptName, manager, {
						...(params.parent?.trim() ? { parent: params.parent.trim() } : {}),
						...(members ? { members } : {}),
						...(params.temporary !== undefined ? { temporary: params.temporary } : {}),
					});
				}
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: {
							ok: false,
							action: "create",
							department: result.department,
							...(result.status ? { status: result.status } : {}),
							...(result.requestId ? { requestId: result.requestId } : {}),
						},
						isError: true,
					};
				}

				const effectiveManager = result.manager ?? manager;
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
				const target = (params.department ?? params.name ?? "").trim();
				const members = params.members ?? [];
				if (members.length === 0) {
					return {
						content: [{ type: "text", text: "dept move requires the members list to move." }],
						details: { ok: false, action: "move" },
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