import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "[必填] 接收人（name、codename，或在允许时填 \"boss\"）" }),
	text: Type.String({ minLength: 1, description: "[必填] 对话内容或增量修改点（禁重复前文）" }),
	taskId: Type.Optional(Type.String({ description: "[选填] 打回返工或针对特定工单沟通时指定目标 taskId；日常沟通留空" })),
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
				"日常对话、协作交流、提醒或打回修改（不建新任务，不阻塞队列，立刻唤醒对方）。作为部长，你只能 talk 给：boss、本部门成员、以及其他部门的现任部长；禁止越权 talk 外部门普通成员。正式派活请用 create_task。",
			promptSnippet: "向 boss、本部门成员或其他部门部长发送非阻塞对话或传 taskId 打回返工。",
			promptGuidelines: [
				"talk 只用于日常沟通、提醒、协作确认或打回修改；需要追踪交付与验收的正式派活请用 create_task。",
				"打回下属返工时建议显式传 taskId（单次 talk 勿同时返工多个隔离任务），text 只写本轮增量修改点。",
				"可 talk 范围：boss、本部门全员、其他部门现任部长。",
			],
		};
	}
	if (!dept) {
		return {
			description:
				"日常对话、协作交流或提问（不建新任务，不阻塞队列，立刻唤醒对方）。你是 boss 直属成员，可以 talk 给：boss、所有部门的现任部长、以及其他直属 boss 的同事；禁止直接 talk 部门内的普通成员。",
			promptSnippet: "向 boss、各部门部长或其他直属同事发送非阻塞对话。",
			promptGuidelines: [
				"你是 boss 直属成员：可 talk 给 boss、各部门现任部长和其他直属同事。",
				"正式汇报阶段进展、问题或交卷请用 report。",
			],
		};
	}
	return {
		description:
			`日常对话、协作交流或同步细节（不建新任务，不阻塞队列，立刻唤醒对方）。你是「${dept}」部门成员，只能 talk 给本部门同事和本部门部长，严禁直接 talk boss（也不可 talk 外部门人员）。向上级汇报进展、问题或交卷请用 report。`,
		promptSnippet: `向「${dept}」本部门同事或部长发送非阻塞对话（禁止 talk boss）。`,
		promptGuidelines: [
			`只允许 talk 给「${dept}」本部门成员和本部门部长；严禁直接 talk boss。`,
			"向部长汇报进展、阻塞或提交验收请用 report。",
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
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		promptGuidelines: docs.promptGuidelines,
		parameters,
		async execute(_id, params) {
			const target = String(params.target ?? "").trim();
			const text = String(params.text ?? "").trim();
			const taskId = params.taskId?.trim() || undefined;
			if (!target) return refused("talk 的 target 不能为空");
			if (!text) return refused("talk 的 text 不能为空");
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
				content: [{ type: "text", text: `已提交对话给 ${target}（请求 ${requestId}）。` }],
				details: { status: "submitted", requestId, target },
			};
		},
	});
}
