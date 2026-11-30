import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ description: "成员名" }),
	text: Type.String({ description: "要对方做的事（目标与交付物）" }),
	files: Type.Optional(Type.Array(Type.String(), { description: "相关入口文件或目录；系统会自动附带局部符号轮廓与行号" })),
	context: Type.Optional(Type.String({ description: "已核实的调研结论、接口约定或踩坑背景，避免成员重复查" })),
	boundaries: Type.Optional(Type.String({ description: "操作边界与禁区（允许改哪里、不准碰什么）" })),
	verify: Type.Optional(Type.String({ description: "验收标准与验证命令" })),
	isolate: Type.Optional(Type.Boolean({ description: "设为 true 时显式强制分配独立 git worktree（适用于跨轮/跨部门交错派活，不必等主目录写者收工）" })),
});

type TalkDetails = ({ status: "accepted"; codename: string } & TalkResult) | { status: "blocked" | "error"; ok: false };

export function createTalkTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, TalkDetails> {
	return {
		name: "talk",
		label: "Talk",
		description:
			"给成员派活或传话。立刻返回 taskId，不阻塞；完工后会写 .pi/steward/reports/<taskId>.md 并以 [reply from <codename>] 回到对话里。派活尽量带 files/context/boundaries/verify，避免成员重复读代码或中途反问。",
		promptSnippet: "向成员派活，附带入口文件、已知结论、边界和验收，异步接收结果。",
		promptGuidelines: [
			"派活时优先填入 files（入口文件/目录）、context（你已查明的事实）、boundaries（禁止触碰范围）和 verify（验收命令），避免成员重复调研或频繁回问。",
			"拿到 taskId 后等实际回执再验收。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked" }, isError: true };
			}
			try {
				const result = await runtime.talk(params.target, params.text, false, undefined, undefined, {
					files: params.files,
					context: params.context,
					boundaries: params.boundaries,
					verify: params.verify,
					isolate: params.isolate,
				});
				const codename = runtime.codenameOf(result.target);
				const warnBlock = result.warnings?.length
					? `\n[注意 · 文件边界重叠]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
					: "";
				return {
					content: [
						{
							type: "text",
							text: `已派给 ${codename}，taskId=${result.taskId}。完工后报告写到 ${result.reportPath}，结果会以 [reply from ${codename}] 回来。${warnBlock}`,
						},
					],
					details: { ...result, status: "accepted", codename },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `talk 失败：${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "accepted") {
				return new Text(`${theme.fg("success", "已派活")} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => item.type === "text" ? item.text : "").join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
