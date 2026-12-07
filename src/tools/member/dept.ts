import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("move"), Type.Literal("lead"), Type.Literal("dissolve")], {
		description: "create 在本部门下建立直属子部门（从本部门直属非部长成员中任命子部长，可顺带调入同级成员）；move 在本部门与直属子部门之间调动非部长成员；lead 更换/补任直属子部门部长；dissolve 解散已无在岗成员与子部门的空壳直属子部门",
	}),
	name: Type.Optional(
		Type.String({
			description: "新建直属子部门名称（create 必填，≤24 字符）。用职能名（如「前端组」「质量组」），严禁用代码目录或技术名词",
		}),
	),
	department: Type.Optional(Type.String({ description: "目标部门名称（move / lead / dissolve 必填，限本部门或直属子部门）" })),
	manager: Type.Optional(Type.String({ description: "子部门部长成员名或代号（create / lead 必填）" })),
	members: Type.Optional(
		Type.Array(Type.String(), {
			description: "要调动的现有非部长成员名或代号列表（move 必填；create 可选）",
		}),
	),
});

export function createMemberDeptTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		description:
			"部门主管专用的子部门组织调整工具：在本部门下建直属子部门（create，受最大层级上限约束）、在本部门与直属子部门间调动成员（move）、任免直属子部门部长（lead）、解散空壳直属子部门（dissolve）。调整后自动刷新受影响成员的编制与汇报链并静默通知。",
		promptSnippet: "在本部门下建直属子部门、调动成员或任免直属子部门部长。",
		promptGuidelines: [
			"仅限本部门直属下属超过 5 人（或出现独立职能线）且当前未达最大部门层级时，用 dept({ action: \"create\", name, manager, members }) 按职能划分子部门（禁用代码模块名）。",
			"主管只能操作本部门与直属子部门范围内的非部长成员，不能跨部门或越级调动。",
		],
		parameters,
		async execute(_id, params) {
			const action = params.action;
			const name = params.name?.trim();
			const department = params.department?.trim();
			const manager = params.manager?.trim();
			const members = params.members?.map((m) => m.trim()).filter(Boolean);
			if (action === "create" && (!(name || department) || !manager)) {
				return refused("dept create 需要传入子部门名 name 和部长 manager");
			}
			if (action === "move" && (!(department || name) || !members?.length)) {
				return refused("dept move 需要传入目标部门 department 和成员列表 members");
			}
			if (action === "lead" && (!(department || name) || !manager)) {
				return refused("dept lead 需要传入直属子部门 department 和新部长 manager");
			}
			if (action === "dissolve" && !(department || name)) {
				return refused("dept dissolve 需要传入要解散的直属空子部门名 department");
			}
			const requestId = nextRequestId("dept");
			const targetLabel = name || department || action;
			return dispatchMemberRequest(
				{
					kind: "dept",
					requestId,
					generation,
					action,
					...(name ? { name } : {}),
					...(department ? { department } : {}),
					...(manager ? { manager } : {}),
					...(members?.length ? { members } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 dept 请求（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：dept ${action} (${targetLabel})。结果会发回你的会话。`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
