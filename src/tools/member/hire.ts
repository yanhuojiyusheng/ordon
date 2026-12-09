import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { THINKING_LEVELS } from "../../rack/model-spec.ts";
import type { RackEvent } from "../../rack/rack-protocol.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

const basePersonFields = {
	name: Type.String({ description: "稳定 id" }),
	codename: Type.Optional(Type.String({ description: "人名，不能是岗位名" })),
	persona: Type.Optional(Type.String({ description: "可选：成员专属性格、风格或专长描述" })),
	model: Type.Optional(Type.String({ description: "可选：该成员专属模型（如 provider/modelId），覆盖角色默认" })),
	thinkingLevel: Type.Optional(Type.Enum([...THINKING_LEVELS], { description: "可选：该成员专属思考强度" })),
	cloneFrom: Type.Optional(
		Type.String({
			description:
				'可选：克隆自己（"self"）或本部门/直属下辖子部门在岗成员（name/codename）的只读调研与近期结论（剔除用户消息、思考、注入块与管理/非只读工具历史，超 50k token 自动经 Pi 压缩）',
		}),
	),
	cloneFocus: Type.Optional(
		Type.String({
			description: "可选：配合 cloneFrom 使用，超 50k token 触发 Pi 压缩时的聚焦方向提示（≤300 字）",
		}),
	),
};

const staffSchema = Type.Object({
	...basePersonFields,
	role: Type.Optional(
		Type.Enum(["worker", "reviewer", "planner"], {
			description:
				"默认 worker。写代码与改测试用 worker；纯只读审查、复现与独立复核必须用 reviewer（避免触发写门禁与空隔离目录）；复杂方案设计用 planner",
		}),
	),
});

const subDepartmentSchema = Type.Object({
	name: Type.String({
		description: "常驻职能子部门名（自动挂在本部门下，如 前端部 / 移动端部；严禁用代码目录或技术名词）",
	}),
	manager: Type.Optional(
		Type.Object(basePersonFields, {
			description: "该子部门部长（自动设为 role: manager；新建子部门必填，向已有直属子部门补员可省略）",
		}),
	),
	members: Type.Optional(
		Type.Array(staffSchema, {
			description: "可选：该子部门下属普通成员（worker/reviewer/planner；部长请填在 manager 字段）",
		}),
	),
});

const parameters = Type.Object({
	departments: Type.Optional(
		Type.Array(subDepartmentSchema, {
			description:
				"可选：在本部门下按职能直接创建或扩编直属子部门（受 maxDepartmentDepth 限制，一次完成建子部、配子部长与组员）",
		}),
	),
	members: Type.Optional(
		Type.Array(staffSchema, {
			description: "可选：直接为本部门招募直属成员（worker/reviewer/planner）；可与 departments 同批混用",
		}),
	),
});

type MemberHireParams = Static<typeof parameters>;
type DelegateHireItem = NonNullable<Extract<RackEvent, { kind: "delegate" }>["hire"]>[number];

function flattenMemberHireParams(
	params: MemberHireParams,
): { ok: true; hire: DelegateHireItem[] } | { ok: false; message: string } {
	const hire: DelegateHireItem[] = [];
	for (const dept of params.departments ?? []) {
		const deptName = dept.name.trim();
		if (!deptName) {
			return { ok: false, message: "departments 中每项都必须指定非空子部门名 name" };
		}
		const staff = dept.members ?? [];
		if (!dept.manager && staff.length === 0) {
			return { ok: false, message: `子部门「${deptName}」至少需要提供 manager 或 members 中的一项` };
		}
		if (dept.manager) {
			hire.push({
				...dept.manager,
				role: "manager",
				department: deptName,
			});
		}
		for (const m of staff) {
			if ((m as { role?: string }).role === "manager") {
				return { ok: false, message: `子部门「${deptName}」的部长请填在 manager 字段，不要放在 members 数组中` };
			}
			hire.push({
				...m,
				role: m.role ?? "worker",
				department: deptName,
			});
		}
	}
	for (const m of params.members ?? []) {
		hire.push({
			...m,
			role: m.role ?? "worker",
		});
	}
	if (hire.length === 0) {
		return { ok: false, message: "hire 需要至少在 departments 或 members 中指定一名成员" };
	}
	return { ok: true, hire };
}

export function createHireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"为本部门批量招人（members 招本部门直属 worker/reviewer/planner），或通过 departments 在本部门下直接新建/扩编直属子部门（一次配齐子部门部长与组员，受 maxDepartmentDepth 限制）。优先复用本部门已有空闲成员；遇角色缺口、独立子任务可并行加速但空闲 worker 不足、或跨子模块需隔离上下文时，应主动补员。全队招完少于 10 人免审直接入册；满 10 人后单批达到全队 30%（向上取整，如 10 人时一次招 3 人及以上）才需审批。",
		promptSnippet: "为本部门批量招人，或通过 departments 一次新建/扩编直属子部门（支持 cloneFrom 克隆）。",
		parameters,
		async execute(_id, params) {
			const flattened = flattenMemberHireParams(params);
			if (!flattened.ok) return refused(flattened.message);
			const requestId = nextRequestId("hire");
			return dispatchMemberRequest(
				{ kind: "delegate", requestId, generation, target: "", task: "", hire: flattened.hire },
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条招聘请求（连接已断），等它回来再试。",
					submittedText: `招聘请求已上交给前台（${flattened.hire.length} 人，请求 ${requestId}）；审批与落盘由前台完成，处理结果会发回你的会话。`,
					submittedDetails: { count: flattened.hire.length },
				},
			);
		},
	});
}
