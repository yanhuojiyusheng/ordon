import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parentOf } from "../../team/department.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("move"), Type.Literal("lead"), Type.Literal("dissolve")], {
		description:
			"create 建部门或子部门（任命已有成员为部长，建议同时通过 members 批量划入成员）；move 将成员调入目标部门（或调回直属 boss）；lead 更换或补任部门部长；dissolve 安全解散无在岗成员、无子部门、无未合入改动的空壳部门",
	}),
	name: Type.Optional(
		Type.String({
			description:
				"新建部门名称（create 必填）。必须用职能名（如「研发部」「质量部」「前端部」），严禁用代码目录或技术名词（如「运行时」「工作树」）",
		}),
	),
	department: Type.Optional(
		Type.String({
			description: '目标部门名称（move / lead / dissolve 必填；move 传入空串、\"direct\" 或 \"直属\" 可将成员调回直属 boss）',
		}),
	),
	parent: Type.Optional(
		Type.String({
			description: "可选父部门名（仅 create 使用；留空建一级部门，填写现有部门名建其直属子部门，受 maxDepartmentDepth 限制）",
		}),
	),
	manager: Type.Optional(
		Type.String({ description: "部长成员名或代号（create / lead 必填，必须是已在岗成员）" }),
	),
	members: Type.Optional(
		Type.Array(Type.String(), {
			description: "要调入该部门的现有成员名或代号列表（move 必填；create 强烈建议一并传入同职能直属成员）",
		}),
	),
});

export function createDeptTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		description:
			"组织架构调整工具：按职能建部门/子部门（create）、调配成员归属（move）、更换或补任部长（lead）、解散空壳部门（dissolve）。调整后自动重绑受影响成员的角色与编制块，不打断在途任务。",
		promptSnippet: "按职能建部门/子部门、划归成员或任命部长（自动刷新编制）。",
		promptGuidelines: [
			'1～2 人小任务不建部；直属达 5 人或出现并行职能线（如研发 + 独立验收）时，主动调 dept({ action: "create", name, manager, members }) 按职能建部（如研发部/质量部，禁用代码模块名），并将同职能直属成员一并划入；调回直属传 department: ""。',
		],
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