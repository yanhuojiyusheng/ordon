import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parentOf } from "../../team/department.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("move"), Type.Literal("lead"), Type.Literal("dissolve")], {
		description:
			"create builds a department or sub-department (appoints an existing member as its manager; recommended to batch members in via members); move moves members into a target department (or back to direct boss); lead replaces or fills a department manager; dissolve safely dissolves an empty-shell department with no seated members, no sub-departments, and no unmerged changes",
	}),
	name: Type.Optional(
		Type.String({
			description:
				"New department name (required for create). Use a functional name (e.g. R&D Department / Quality Department / Frontend Department); never a code directory or technical jargon (e.g. Runtime / Worktree)",
		}),
	),
	department: Type.Optional(
		Type.String({
			description: 'Target department name (required for move / lead / dissolve; for move, an empty string, "direct", or "直属" moves the member back to direct boss)',
		}),
	),
	parent: Type.Optional(
		Type.String({
			description: "Optional parent department name (create only; leave empty for a top-level department, or use an existing department name for its direct sub-department, subject to maxDepartmentDepth)",
		}),
	),
	manager: Type.Optional(
		Type.String({ description: "Manager member name or codename (required for create / lead; must be a seated member)" }),
	),
	members: Type.Optional(
		Type.Array(Type.String(), {
			description: "Existing member names or codenames to move into this department (required for move; strongly recommended for create together with same-function direct members)",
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
			signal?.throwIfAborted();
			const runtime = getRuntime(ctx);

			if (params.action === "create") {
				const deptName = (params.name ?? params.department ?? "").trim();
				const manager = (params.manager ?? "").trim();
				if (!deptName || !manager) {
					return {
						content: [{ type: "text", text: "dept create 需要提供职能部门名 name 和已在岗部长 manager。" }],
						details: { ok: false, action: "create" },
						isError: true,
					};
				}
				const members = params.members?.length ? params.members : undefined;
				const result = await runtime.createDepartment(deptName, manager, {
					...(params.parent?.trim() ? { parent: params.parent.trim() } : {}),
					...(members ? { members } : {}),
				});
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, action: "create", department: result.department },
						isError: true,
					};
				}

				const createdDept = result.department ?? deptName;
				const parentDept = params.parent?.trim() || (runtime.team ? parentOf(runtime.team, createdDept) : undefined);
				const followUps = parentDept
					? [`「${createdDept}」隶属「${parentDept}」，后续需求仍请统一派给上级部长统筹，不要越级直派子部门部长或成员。`]
					: [`后续「${createdDept}」相关需求请直接派给部长 ${manager} 统筹，不要跨级向部门成员派单或打回。`];
				if (!parentDept && !members) {
					followUps.push("若当前仍有同职能的无部门直属成员，请顺手用 dept move 一并划入，避免既管部长又直管同类执行员。");
				}
				return {
					content: [{ type: "text", text: `${result.message}\n[组织纪律] ${followUps.join("")}` }],
					details: { ok: true, action: "create", department: result.department },
				};
			}

			if (params.action === "move") {
				const target = (params.department ?? params.name ?? "").trim();
				const members = params.members ?? [];
				if (members.length === 0) {
					return {
						content: [{ type: "text", text: "dept move 需要提供要调动的成员列表 members。" }],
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
						content: [{ type: "text", text: "dept dissolve 需要提供要解散的空壳部门名 department。" }],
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
					content: [{ type: "text", text: "dept lead 需要提供部门名 department 和新部长 manager。" }],
					details: { ok: false, action: "lead" },
					isError: true,
				};
			}
			const result = await runtime.appointManager(targetDept, manager);
			const parentDept = runtime.team ? parentOf(runtime.team, targetDept) : undefined;
			const discipline = parentDept
				? `「${targetDept}」隶属「${parentDept}」，后续需求仍请统一派给上级部长统筹，不要越级直派子部门部长。`
				: `后续「${targetDept}」相关需求请统一派给新任部长 ${manager}。`;
			const text = result.ok ? `${result.message}\n[组织纪律] ${discipline}` : result.message;
			return {
				content: [{ type: "text", text }],
				details: { ok: result.ok, action: "lead", department: targetDept },
				isError: !result.ok,
			};
		},
	};
}