import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("move"), Type.Literal("lead")], {
		description: "create 建部门或子部门（任命已有成员为部长，可顺带调入成员）；move 将现有成员调入目标部门（或调回直属 boss）；lead 更换或补任部门部长",
	}),
	name: Type.Optional(Type.String({ description: "新建部门名称（create 时必填，≤24 字符）" })),
	department: Type.Optional(
		Type.String({
			description: "目标部门名称（move / lead 时使用；move 传入空串、\"direct\" 或 \"直属\" 可将成员调回直属 boss）",
		}),
	),
	parent: Type.Optional(
		Type.String({
			description: "可选父部门名（仅 create 使用；留空建一级部门，填写现有部门名建其直属子部门，受 maxDepartmentDepth 限制）",
		}),
	),
	manager: Type.Optional(Type.String({ description: "部长成员名或代号（create / lead 必填，必须是已在岗成员）" })),
	members: Type.Optional(
		Type.Array(Type.String(), {
			description: "要调入该部门的现有成员名或代号列表（move 必填；create 可选，建部同时批量划归成员）",
		}),
	),
});

export function createDeptTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		description:
			"组织架构调整工具：建部门/子部门（create）、将已有成员调入部门或调回直属（move）、更换/补任部门部长（lead）。调整后自动重绑受影响成员的角色与 [STEWARD ACTIVE] 编制块，并静默写入组织变更通知（不打断在途任务）。",
		promptSnippet: "建部门/子部门、调整现有成员所属部门或换任部长（自动刷新成员编制并静默通知）。",
		promptGuidelines: [
			"直属成员 < 3 人无需建部；直属超过 5 人（或出现多条独立多轮业务线）时，优先用 dept({ action: \"create\", name, manager, members }) 把已有成员划入部门。",
			"建部或调人后受影响成员会自动收到组织变更通知并刷新汇报链，后续派活优先派给直属成员与直属部长。",
			"需要把成员调回直属 boss 时，调用 dept({ action: \"move\", department: \"\", members: [...] })。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			if (params.action === "create") {
				const deptName = (params.name ?? params.department ?? "").trim();
				const manager = (params.manager ?? "").trim();
				if (!deptName || !manager) {
					return {
						content: [{ type: "text", text: "dept create 需要提供部门名 name 和已在岗部长 manager。" }],
						details: { ok: false, action: "create" },
						isError: true,
					};
				}
				const result = await runtime.createDepartment(deptName, manager, {
					...(params.parent?.trim() ? { parent: params.parent.trim() } : {}),
					...(params.members?.length ? { members: params.members } : {}),
				});
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: result.ok, action: "create", department: result.department },
					isError: !result.ok,
				};
			}

			if (params.action === "move") {
				const target = params.department ?? params.name ?? "";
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
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: "lead", department: targetDept },
				isError: !result.ok,
			};
		},
	};
}
