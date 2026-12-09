import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { DEFAULT_CONFIG, THINKING_LEVELS } from "../../team/types.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import type { HireInput } from "../../workflow/runtime-types.js";

const basePersonFields = {
	name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
	codename: Type.Optional(Type.String({ description: "叫得出口的自然人名，如 阿岩/小满/老陈；禁用岗位名" })),
	persona: Type.Optional(
		Type.String({
			description: "可选：成员专属的简短性格、风格或专长描述，写入 .pi/steward/agents/<name>.md",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "可选：该成员专属模型（如 openai/gpt-5-mini 或 id:low），覆盖 config.json 的 roleModels 与 Pi 默认",
		}),
	),
	thinkingLevel: Type.Optional(
		Type.Enum([...THINKING_LEVELS], {
			description: "可选：该成员专属思考强度（off/minimal/low/medium/high/xhigh/max），覆盖 config.json 的 roleThinking",
		}),
	),
	cloneFrom: Type.Optional(
		Type.String({
			description:
				'可选：克隆已有会话的只读调研与近期结论（填 "boss" / "self" 或已有成员 name/codename）；新成员可转换角色，彻底剔除用户消息、思考、注入块与管理/非只读工具历史，超 50k token 自动用新成员模型做一次 Pi 压缩',
		}),
	),
	cloneFocus: Type.Optional(
		Type.String({
			description: "可选：配合 cloneFrom 使用，超 50k token 触发 Pi 压缩时的聚焦方向提示（≤300 字）",
		}),
	),
};

const staffRoleField = Type.Optional(
	Type.Enum(["worker", "reviewer", "planner"], {
		description:
			"默认 worker。写代码与改测试用 worker；纯只读审查、复现与独立复核必须用 reviewer（避免触发写门禁与空隔离目录）；复杂方案设计用 planner",
	}),
);

const departmentSchema = Type.Object({
	name: Type.String({
		description: "常驻职能部门名（跨任务保留，如 研发部 / 质量部 / 前端部；严禁用代码目录或技术名词如 core / 运行时）",
	}),
	parent: Type.Optional(
		Type.String({
			description: "可选：上级常驻部门名（用于直接建多级子部门，可填已有部门或同批前面声明的部门；受 maxDepartmentDepth 限制）",
		}),
	),
	manager: Type.Optional(
		Type.Object(basePersonFields, {
			description: "该部门部长（自动设为 role: manager；新建部门必填，向已有部门补员时可省略）",
		}),
	),
	members: Type.Optional(
		Type.Array(
			Type.Object({
				...basePersonFields,
				role: staffRoleField,
			}),
			{ description: "可选：该部门下属普通成员（worker/reviewer/planner；部长请填在 manager 字段）" },
		),
	),
});

const flatMemberSchema = Type.Object({
	...basePersonFields,
	role: Type.Optional(
		Type.Enum(["manager", "worker", "reviewer", "planner"], {
			description:
				"默认 worker。写代码与改测试用 worker；纯只读审查、复现与独立复核必须用 reviewer（避免触发写门禁与空隔离目录）；部门统筹用 manager；复杂方案设计用 planner",
		}),
	),
	department: Type.Optional(
		Type.String({
			description:
				'常驻职能部门名（跨任务保留，如 研发部 / 质量部 / 前端部；严禁用代码目录或技术名词如 core / 运行时）。留空 = 直属 boss。进尚不存在的新部门时，推荐改用顶层 departments 参数，或同批带一名 role: "manager" 的部长',
		}),
	),
	parentDepartment: Type.Optional(
		Type.String({
			description: "可选：配合 department 使用，指定新建子部门的上级部门名（推荐直接用顶层 departments[].parent）",
		}),
	),
});

const parameters = Type.Object({
	departments: Type.Optional(
		Type.Array(departmentSchema, {
			description:
				"推荐（多职能/中大型团队）：按常驻职能部门成组招募，一次完成建部、任命部长与配齐组员；支持用 parent 同批建子部门，也可省略 manager 向已有部门补员",
		}),
	),
	members: Type.Optional(
		Type.Array(flatMemberSchema, {
			description: "可选：招募直属 boss 成员（department 留空）或平铺指定 department；可与 departments 同批混用，整批只弹一次审批",
		}),
	),
});

type HireParams = Static<typeof parameters>;

function flattenBossHireParams(params: HireParams): { ok: true; inputs: HireInput[] } | { ok: false; message: string } {
	const inputs: HireInput[] = [];
	for (const dept of params.departments ?? []) {
		const deptName = dept.name.trim();
		if (!deptName) {
			return { ok: false, message: "departments 中每项都必须指定非空部门名 name" };
		}
		const parentDept = dept.parent?.trim() || undefined;
		const staff = dept.members ?? [];
		if (!dept.manager && staff.length === 0) {
			return { ok: false, message: `部门「${deptName}」至少需要提供 manager 或 members 中的一项` };
		}
		if (dept.manager) {
			inputs.push({
				name: dept.manager.name,
				codename: dept.manager.codename,
				role: "manager",
				department: deptName,
				...(parentDept ? { parentDepartment: parentDept } : {}),
				persona: dept.manager.persona,
				model: dept.manager.model,
				thinkingLevel: dept.manager.thinkingLevel,
				cloneFrom: dept.manager.cloneFrom,
				cloneFocus: dept.manager.cloneFocus,
			});
		}
		for (const m of staff) {
			if ((m as { role?: string }).role === "manager") {
				return { ok: false, message: `部门「${deptName}」的部长请填在 manager 字段，不要放在 members 数组中` };
			}
			inputs.push({
				name: m.name,
				codename: m.codename,
				role: m.role ?? "worker",
				department: deptName,
				...(parentDept ? { parentDepartment: parentDept } : {}),
				persona: m.persona,
				model: m.model,
				thinkingLevel: m.thinkingLevel,
				cloneFrom: m.cloneFrom,
				cloneFocus: m.cloneFocus,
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
			model: m.model,
			thinkingLevel: m.thinkingLevel,
			cloneFrom: m.cloneFrom,
			cloneFocus: m.cloneFocus,
		});
	}
	if (inputs.length === 0) {
		return { ok: false, message: "hire 需要至少在 departments 或 members 中指定一名成员" };
	}
	return { ok: true, inputs };
}

type HireDetails = {
	ok: boolean;
	status: Awaited<ReturnType<StewardRuntime["hire"]>>["status"] | "blocked";
	requestId?: string;
	members: Array<{ name: string; codename: string }>;
};

const APPROVAL_SUMMARIES = {
	pending: "待审批",
	rejected: "未获批准",
} as const;

export function createHireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, HireDetails> {
	return {
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"批量招募团队成员。支持按 departments（常驻职能部门）一次建部配齐部长与组员，也支持用 members 招募直属 boss 成员，二者可同批混用且整批只弹一次审批。按任务难度与缺口配置人力，优先复用已有空闲匹配成员。空团队首批需审批；已有团队招完少于 10 人直接免审入册；满 10 人后单批达现有规模 30%（向上取整）才需审批；超过硬上限会被拒绝。",
		promptSnippet: "按任务难度批量招募直属成员或按 departments 一次建部招人（支持 cloneFrom 克隆）。",
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const runtime = getRuntime(ctx);
			const blocked = runtime.hireBlock();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked", members: [] }, isError: true };
			}
			const flattened = flattenBossHireParams(params);
			if (!flattened.ok) {
				return { content: [{ type: "text", text: flattened.message }], details: { ok: false, status: "error", members: [] }, isError: true };
			}
			const result = await runtime.hire(flattened.inputs);

			let text = result.message;
			const canCreateDept = (runtime.config?.maxDepartmentDepth ?? 1) >= 1;
			const remindThreshold =
				runtime.config?.directSpanRemindThreshold ?? DEFAULT_CONFIG.directSpanRemindThreshold;
			const hiredDirect = flattened.inputs.some((m) => !m.department?.trim());
			if (result.ok && result.status === "admitted" && canCreateDept && hiredDirect && remindThreshold > 0) {
				const directMembers = runtime.directMembers?.() ?? [];
				if (directMembers.length >= remindThreshold) {
					const list = directMembers.map((name) => `${runtime.codenameOf(name)}(${name})`).join("、");
					const reminder = `[组织跨度提醒] 当前无部门直属成员已达 ${directMembers.length} 人（${list}）。建议调 dept({ action: "create", name, manager, members }) 按职能（如研发部/质量部，禁用代码模块名）建部并任命部长，将同职能直属成员一并划入，或后续直接用 hire({ departments: [...] }) 按部门建制。`;
					text = text.includes("\n[组织建议] ")
						? text.replace(/\n\[组织建议\] [^\n]*/, `\n${reminder}`)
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
				const names = details.members.map(({ name, codename }) => codename || name).join("、");
				return new Text(`${theme.fg("success", "已入册")} · ${names}`, outputPad, 0);
			}
			if (!expanded && (details?.status === "pending" || details?.status === "rejected")) {
				const label = theme.fg("warning", APPROVAL_SUMMARIES[details.status]);
				return new Text(details.requestId ? `${label} · ${details.requestId}` : label, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}