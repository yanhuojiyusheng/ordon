import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { refused, type EmitMemberEvent } from "./request.ts";

type ReportDetails = { status: "submitted"; escalate: boolean; reportKind: "progress" | "blocker" } | { status: "error"; ok: false };

const parameters = Type.Object({
	text: Type.String({ description: "要汇报的内容（markdown，阶段进展用 1-2 句写清已完成什么、下一步做什么）" }),
	to: Type.Optional(Type.Enum(["up", "boss"], { description: "默认 up（直属上级）；boss 用于审查/规划越级上报" })),
	kind: Type.Optional(
		Type.Enum(["progress", "blocker"], {
			description: "汇报类型：progress 表示长任务途中的阶段性里程碑进展（非打断投递，及时让上级与用户看到进展）；blocker（默认）表示硬阻塞、重大风险或正式阶段汇总（高优唤醒）",
		}),
	),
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
			"向上级汇报：长任务每取得一项明确阶段进展用 kind=\"progress\" 及时同步，遇硬阻塞/重大风险或主管正式汇总用默认 kind=\"blocker\"。to 默认直属上级；reviewer/planner 可填 to=\"boss\" 越级上报。",
		promptSnippet: "及时向上级同步阶段进展（kind=\"progress\"）或上报阻塞与结论。",
		promptGuidelines: [
			"长任务或多子项任务每完成一个实质里程碑（如定位根因、完成核心改动进入验证、或验收完任一下属产出）就调 report({ text, kind: \"progress\" }) 简短同步，不要憋到全部做完才出声。",
			"report 不替代最终交付：任务完工时仍需在正文给出完整交付结论。",
		],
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
			const reportKind = params.kind === "progress" ? "progress" : "blocker";
			if (!emit({ kind: "report", generation, text, escalate, reportKind })) {
				return refused("前台没接住这条汇报（连接已断），等它回来再试。");
			}
			return {
				content: [{
					type: "text",
					text: reportKind === "progress"
						? (escalate ? "已同步越级阶段进展，可继续推进剩余工作。" : "已向直属上级同步阶段进展，可继续推进剩余工作。")
						: (escalate ? "已提交越级上报。" : "已提交给直属上级。"),
				}],
				details: { status: "submitted", escalate, reportKind },
			};
		},
	});
}
