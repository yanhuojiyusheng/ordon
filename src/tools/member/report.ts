import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { refused, type EmitMemberEvent } from "./request.ts";

type ReportDetails = { status: "submitted"; escalate: boolean } | { status: "error"; ok: false };

const parameters = Type.Object({
	text: Type.String({ description: "要汇报的内容（markdown）" }),
	to: Type.Optional(Type.Enum(["up", "boss"], { description: "默认 up（直属上级）；boss 用于审查/规划越级上报" })),
});

export function createReportTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
) {
	const canEscalate = role === "reviewer" || role === "planner";
	return defineTool<typeof parameters, ReportDetails>({
		name: "report",
		label: "Report",
		description:
			"向上级汇报：结论、发现、风险、建议都走这里。to 默认是直属上级；reviewer/planner 可以直接 to=\"boss\" 越级上报。",
		promptSnippet: "主动向上级汇报发现、风险或建议。",
		promptGuidelines: ["需要主动汇报时调用 report。完成派活时仍需给出最终答复，系统会把答复送回派活人。"],
		parameters,
		async execute(_id, params) {
			const text = String(params.text ?? "").trim();
			if (!text) {
				return refused("report 的 text 不能为空");
			}
			// 越级通道只给审查/规划角色：他们的活本来就是挑毛病与给方案，
			// 被中间层截断等于白审。其他人（worker / manager）即使填 to:"boss"
			// 也按逐级走——谁派的活回执先回给谁，不许越过主管直报。
			const wantsBoss = params.to === "boss";
			const escalate = wantsBoss && canEscalate;
			if (!emit({ kind: "report", generation, text, escalate })) {
				return refused("前台没接住这条汇报（连接已断），等它回来再试。");
			}
			return {
				content: [{ type: "text", text: escalate ? "已提交越级上报。" : "已提交给直属上级。" }],
				details: { status: "submitted", escalate },
			};
		},
	});
}
