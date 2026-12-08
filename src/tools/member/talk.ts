import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TALK_MAX_CHARS, validateTalkText } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[必填] 接收人（name、codename，或在允许时填 \"boss\"）" }),
	text: Type.String({
		minLength: 1,
		maxLength: TALK_MAX_CHARS,
		description: `[必填] 短促对话、在途纠偏或阻断性单点澄清（限 ${TALK_MAX_CHARS} 字内；严禁贴代码片段/原始日志、禁发「收到/好的」等礼貌回执）`,
	}),
	taskId: Type.Optional(Type.String({ description: "[选填] 仅作上下文标注关联的 taskId（纯沟通，不会重激活工单或重挂 worktree；打回返工请用 rework_task）" })),
});

function talkDocsFor(role: string | undefined, department: string | undefined): {
	description: string;
	promptSnippet: string;
} {
	const dept = (department ?? "").trim();
	if (role === "manager") {
		return {
			description:
				`纯沟通工具：用于在途纠偏、验收前事实核实或阻断性单点澄清（限 ${TALK_MAX_CHARS} 字内；不动工单状态也不重挂 worktree）。可联系上级（boss 或父部门部长）、本部门直属下属（含直接子部门部长）及同级成员（同父级直属同事与兄弟部长）。打回返工请调 rework_task，正式派活调 create_task，查进度调 get_task，向上汇报调 report。`,
			promptSnippet: `向授权范围内上级/下属/同级成员发送短促纯沟通（限 ${TALK_MAX_CHARS} 字，不动工单状态）。`,
		};
	}
	if (!dept) {
		return {
			description:
				`仅限遇到跨角色阻断性单点疑问时做极简澄清（限 ${TALK_MAX_CHARS} 字内；每次 talk 都会唤醒对方消耗整轮上下文）。你是 boss 直属成员，可以 talk 给：boss、同级的一级部门现任部长以及其他 Boss 直属同事；禁止直接 talk 部门内的普通成员。汇报进展、阻塞或交卷一律用 report。`,
			promptSnippet: `阻断澄清时向 boss、一级部门部长或同级直属同事发送短促沟通（限 ${TALK_MAX_CHARS} 字）。`,
		};
	}
	return {
		description:
			`仅限本部门协作出现阻断性单点疑问时做极简澄清（限 ${TALK_MAX_CHARS} 字内；每次 talk 都会唤醒对方消耗整轮上下文）。你是「${dept}」部门成员，只能 talk 给本部门部长、本部门同事与本部门直接子部门的现任部长，严禁直接 talk boss（也不可跨分支 talk 外部门人员）。向上级汇报进展、问题或交卷一律用 report。`,
		promptSnippet: `阻断澄清时向「${dept}」本部门部长、同事或直接子部长发送短促沟通（严禁 talk boss，限 ${TALK_MAX_CHARS} 字）。`,
	};
}

export function createTalkTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent | CallHostRpc,
	maybeCallHost?: CallHostRpc,
) {
	const department = typeof departmentOrEmit === "function" ? undefined : departmentOrEmit;
	const emit = typeof departmentOrEmit === "function" ? departmentOrEmit : (maybeEmit as EmitMemberEvent);
	const callHost = typeof departmentOrEmit === "function" ? (maybeEmit as CallHostRpc | undefined) : maybeCallHost;
	const docs = talkDocsFor(role, department);
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters,
		async execute(_id, params) {
			const target = String(params.target ?? "").trim();
			if (!target) return refused("talk 的 target 不能为空");
			const checked = validateTalkText(params.text);
			if (!checked.ok) return refused(checked.message);
			const text = checked.text;
			const taskId = params.taskId?.trim() || undefined;
			const requestId = nextRequestId("talk");
			return dispatchMemberRequest(
				{
					kind: "talk",
					requestId,
					generation,
					target,
					text,
					...(taskId ? { taskId } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 talk（连接已断），等它回来再试。",
					submittedText: `已提交消息给 ${target}（请求 ${requestId}）。`,
					submittedDetails: { target },
				},
			);
		},
	});
}
