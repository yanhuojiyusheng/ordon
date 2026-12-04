import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TALK_MAX_CHARS, validateTalkText } from "../../rack/rack-protocol.ts";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[必填] 接收人（name、codename，或在允许时填 \"boss\"）" }),
	text: Type.String({
		minLength: 1,
		maxLength: TALK_MAX_CHARS,
		description: `[必填] 在途纠偏、阻断性单点澄清或返工要点（限 ${TALK_MAX_CHARS} 字内；严禁贴代码片段/原始日志、禁复述前文、禁发「收到/好的」等无增量回执）`,
	}),
	taskId: Type.Optional(Type.String({ description: "[选填] 打回返工（会重激活原工单并重挂 worktree）或关联特定工单时填写目标 taskId" })),
});

function talkDocsFor(role: string | undefined, department: string | undefined): {
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
} {
	const dept = (department ?? "").trim();
	if (role === "manager") {
		return {
			description:
				`仅用于在途任务紧急纠偏、阻断性单点澄清或打回返工（限 ${TALK_MAX_CHARS} 字内；打回待验收工单会将其重激活回 active、重挂隔离 worktree 并入队，非打回沟通勿误触）。作为部长，你只能 talk 给：boss、本部门成员、以及其他部门的现任部长；禁止越权 talk 外部门普通成员。正式派活用 create_task，查进度用 get_task，向上汇报用 report。`,
			promptSnippet: `向 boss、本部门成员或其他部门部长发送短促纠偏/阻断澄清，或传 taskId 打回返工（限 ${TALK_MAX_CHARS} 字）。`,
			promptGuidelines: [
				"严控使用范围：仅限紧急纠偏、阻断澄清或打回返工；禁催问进度（用 get_task）、禁同步长背景（用 note）、禁贴代码块与原始日志、禁发「收到/好的」礼貌回执。",
				"打回下属返工时显式传 taskId（单次 talk 勿同时返工多个隔离任务），text 只写本轮增量修改点。",
				"可 talk 范围：boss、本部门全员、其他部门现任部长；向上级汇报进展/阻塞/交卷一律用 report。",
			],
		};
	}
	if (!dept) {
		return {
			description:
				`仅限遇到跨角色阻断性单点疑问时做极简澄清（限 ${TALK_MAX_CHARS} 字内；每次 talk 都会唤醒对方消耗整轮上下文）。你是 boss 直属成员，可以 talk 给：boss、所有部门的现任部长、以及其他直属 boss 的同事；禁止直接 talk 部门内的普通成员。汇报进展、阻塞或交卷一律用 report。`,
			promptSnippet: `遇到阻断疑问时向 boss、各部门部长或直属同事发送极简澄清（限 ${TALK_MAX_CHARS} 字，禁闲聊与礼貌回执）。`,
			promptGuidelines: [
				"非必要不调用：向 boss 汇报进展、阻塞或提交验收一律用 report；严禁发「收到/好的」等礼貌回执，严禁贴代码片段与原始日志。",
				"你是 boss 直属成员：仅限阻断澄清时联系 boss、各部门现任部长和其他直属同事。",
			],
		};
	}
	return {
		description:
			`仅限本部门协作出现阻断性单点疑问时做极简澄清（限 ${TALK_MAX_CHARS} 字内；每次 talk 都会唤醒对方消耗整轮上下文）。你是「${dept}」部门成员，只能 talk 给本部门同事和本部门部长，严禁直接 talk boss（也不可 talk 外部门人员）。向上级汇报进展、问题或交卷一律用 report。`,
		promptSnippet: `遇到阻断疑问时向「${dept}」本部门同事或部长发送极简澄清（严禁 talk boss，限 ${TALK_MAX_CHARS} 字）。`,
		promptGuidelines: [
			`只允许在阻断澄清时 talk 给「${dept}」本部门成员和本部门部长；严禁直接 talk boss。`,
			"向部长汇报进展、阻塞或提交验收一律用 report；严禁发「收到/好的」等礼貌回执，严禁贴代码片段与原始日志。",
		],
	};
}

export function createTalkTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent,
) {
	const department = typeof departmentOrEmit === "function" ? undefined : departmentOrEmit;
	const emit = typeof departmentOrEmit === "function" ? departmentOrEmit : maybeEmit!;
	const docs = talkDocsFor(role, department);
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		promptGuidelines: docs.promptGuidelines,
		parameters,
		async execute(_id, params) {
			const target = String(params.target ?? "").trim();
			if (!target) return refused("talk 的 target 不能为空");
			const checked = validateTalkText(params.text);
			if (!checked.ok) return refused(checked.message);
			const text = checked.text;
			const taskId = params.taskId?.trim() || undefined;
			const requestId = nextRequestId("talk");
			if (!emit({
				kind: "talk",
				requestId,
				generation,
				target,
				text,
				...(taskId ? { taskId } : {}),
			})) {
				return refused("前台没接住这条 talk（连接已断），等它回来再试。");
			}
			return {
				content: [{ type: "text", text: `已提交消息给 ${target}（请求 ${requestId}）。` }],
				details: { status: "submitted", requestId, target },
			};
		},
	});
}
