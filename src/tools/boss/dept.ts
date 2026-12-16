import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parentOf } from "../../team/department.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const hireManagerSchema = Type.Object(
	{
		name: Type.String({ description: "Stable ASCII id for the newly hired department manager" }),
		codename: Type.Optional(Type.String({ description: "Natural human name for the manager (never a role title)" })),
		persona: Type.Optional(Type.String({ description: "Optional short style/expertise note written to agents/<name>.md" })),
		cloneFrom: Type.Optional(Type.String({ description: 'Optional: clone read-only research knowledge from "boss" or a seated member' })),
		cloneFocus: Type.Optional(Type.String({ description: "Optional focus hint (≤300 chars) if cloneFrom triggers compaction" })),
		temporary: Type.Optional(Type.Boolean({ description: "Optional: mark manager as temporary (auto-true when department temporary: true)" })),
	},
	{
		description:
			"Optional (create only; mutually exclusive with manager): hire a brand-new manager while creating the department and moving existing members in one atomic call.",
	},
);

const parameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("move"), Type.Literal("lead"), Type.Literal("dissolve")], {
		description:
			"create builds a department or sub-department (appoints an existing member via manager OR hires a new one via hireManager, optionally moving existing staff via members in one call); move moves members into a target department (or back to direct boss); lead replaces or fills a department manager; dissolve retires only an empty-shell department with no seated members, no sub-departments, and no unmerged changes (it never puts a live department on leave; that is the CLI-only /steward dept suspend, and on a department with no members the CLI dissolves it permanently without recall)",
	}),
	name: Type.Optional(
		Type.String({
			description:
				"New department name (required for create). Use a functional name (e.g. R&D Department / Quality Department / Frontend Department); never a code directory or technical jargon (e.g. Runtime / Worktree)",
		}),
	),
	department: Type.Optional(
		Type.String({
			description: 'Target department name (required for move / lead / dissolve; for move, an empty string or "direct" (legacy Chinese alias also accepted) moves the member back to direct boss)',
		}),
	),
	parent: Type.Optional(
		Type.String({
			description: "Optional parent department name (create only; leave empty for a top-level department, or use an existing department name for its direct sub-department, subject to maxDepartmentDepth)",
		}),
	),
	manager: Type.Optional(
		Type.String({ description: "Existing seated member name or codename to appoint as manager (required for lead; for create, pass either manager or hireManager)" }),
	),
	hireManager: Type.Optional(hireManagerSchema),
	members: Type.Optional(
		Type.Array(Type.String(), {
			description: "Existing member names or codenames to move into this department (required for move; strongly recommended for create together with same-function direct members)",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional (create only): create a temporary task-force department (manager and all moved-in members must already be temporary; required under a temporary parent department; auto-dissolves when its manager's task finishes)",
		}),
	),
});

export function createDeptTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Org-structure tool: create departments/sub-departments by function (create), reassign member affiliation (move), replace or fill a manager (lead), dissolve an empty-shell department (dissolve). Affected members' roles and roster blocks are rebound automatically without interrupting in-flight tasks; when a department is created or a member is moved into a department that has a sitting manager, your unfinished tasks for that member are handed over to that manager for closure.",
		promptSnippet: "Create departments by function, move members, change managers, or dissolve empty-shell departments (create/move/lead/dissolve).",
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