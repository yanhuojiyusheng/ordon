import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { EmitMemberEvent } from "./request.ts";

const parameters = Type.Object({
	text: Type.String({ description: "要汇报的内容（markdown）" }),
	to: Type.Optional(Type.String({ description: "收件人：'up'（默认，直属上级）或 'boss'（越级）" })),
});

export function createReportTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
): ToolDefinition<typeof parameters> {
	const canEscalate = role === "reviewer" || role === "planner";
	return {
		name: "report",
		label: "Report",
		description:
			"向上级汇报：结论、发现、风险、建议都走这里。to 默认是直属上级；reviewer/planner 可以直接 to=\"boss\" 越级上报。",
		parameters,
		async execute(_id, params) {
			const text = String(params.text ?? "").trim();
			if (!text) {
				return { content: [{ type: "text", text: "report 的 text 不能为空" }], details: { ok: false }, isError: true };
			}
			// 越级通道只给审查/规划角色：他们的活本来就是挑毛病与给方案，
			// 被中间层截断等于白审。其他人（worker / manager）即使填 to:"boss"
			// 也按逐级走——谁派的活回执先回给谁，不许越过主管直报。
			const wantsBoss = params.to === "boss";
			const escalate = wantsBoss && canEscalate;
			emit({ kind: "report", generation, text, escalate });
			return {
				content: [{ type: "text", text: escalate ? "已提交越级上报。" : "已提交给直属上级。" }],
				details: { escalate },
			};
		},
	};
}
