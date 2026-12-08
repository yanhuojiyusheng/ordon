import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const SELF_TARGETS = new Set(["boss", "self", "me"]);

const parameters = Type.Object({
	target: Type.String({
		description: "[必填] 接收人：填 \"boss\" 表示为自己建立当前用户需求的根任务；填成员名 name 或代号 codename 表示下派子任务",
	}),
	title: Type.Optional(
		Type.String({
			description: "[选填] ≤20 字的简短任务标题（便于任务树、等待树、统计与下级查看上级任务；省略时自动从 goal 提炼）",
		}),
	),
	goal: Type.String({
		minLength: 1,
		description: "[必填] 仅写本次要达成的目标、增量修改点或核查点（禁写背景、边界、测试命令与大段具体代码实现）",
	}),
	parentTaskId: Type.Optional(
		Type.String({
			description: "[选填] 上级任务 taskId。派给成员时，仅在你名下恰好 1 条活跃父任务（无活跃时仅 1 条排队）时自动挂载；多个候选会拒绝，必须显式指定。",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "[选填] 入口文件、file:line 或 worktree 路径" })),
	context: Type.Optional(
		Type.String({
			description: "[选填] 仅补充接收人尚不知道的前置事实（已在 [BOARD]/[FACTS] 或该成员历史对话中的信息留空）",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "[选填] 禁改范围与必须守住的边界条件（短词条列表）；简单任务留空",
		}),
	),
	verify: Type.Optional(Type.String({ description: "[选填] 验收命令或判据；纯查询/总结留空" })),
	isolate: Type.Optional(
		Type.Boolean({ description: "[选填] 并行写隔离（设为 true 时显式强制分配独立 git worktree；与 readOnly: true 互斥）" }),
	),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "[选填] 只读分析单（设为 true 时不建 git worktree、不占主写锁，支持多 worker 并行调研，运行期仅放行读仓库与写入 .pi/steward/tmp/；与 isolate: true 互斥）",
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "[选填] 紧急越级开关：默认禁止绕过在任部长直接向部门成员或子部门派单；仅在部长失联或紧急止损时显式设为 true",
		}),
	),
});

type CreateTaskDetails = ({ status: "accepted"; codename: string } & TalkResult) | { status: "blocked" | "error"; ok: false };

export function createCreateTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, CreateTaskDetails> {
	return {
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			"创建任务（生成 taskId 写入 [TASKS]）：实质需求先传 target=\"boss\" 建根任务（闲聊无需建单）；拆子任务传成员名或代号。goal 只写核心目标，其余选填。",
		promptSnippet: "自建根任务（target=\"boss\"）或向直属梯队下派任务契约。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const isSelf = SELF_TARGETS.has(params.target.trim().toLowerCase());
			if (!isSelf) {
				const blocked = runtime.blockedByDraft?.() ?? runtime.firstBatchBlock?.();
				if (blocked) {
					return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked" }, isError: true };
				}
				const team = typeof runtime.reload === "function" ? runtime.reload() : runtime.team;
				if (team) {
					const crossLevelBlocked = checkBossDirectCommandGate(team, params.target, "create_task", params.overrideManager);
					if (crossLevelBlocked) {
						return {
							content: [{ type: "text", text: crossLevelBlocked }],
							details: { ok: false, status: "blocked" },
							isError: true,
						};
					}
				}
			}
			try {
				const result = await runtime.createTask(params.target, params.goal, undefined, undefined, {
					title: params.title,
					parentTaskId: params.parentTaskId,
					files: params.files,
					context: params.context,
					boundaries: params.boundaries,
					verify: params.verify,
					isolate: params.isolate,
					readOnly: params.readOnly,
				});
				const codename = result.target === "boss" ? "boss" : runtime.codenameOf(result.target);
				const warnBlock = result.warnings?.length
					? `\n[注意 · 文件边界重叠]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
					: "";
				const textMsg =
					result.target === "boss"
						? `已建立根任务 taskId=${result.taskId}（预计 ≥3 步可调 plan 维护步骤；全部子工单与交付完成后调 finish_task 结单）。`
						: `已为 ${codename} 创建任务，taskId=${result.taskId}（已同步到其状态块 [TASKS]，报告将落盘至 ${result.reportPath}）。对方提交验收后请核对并调 finish_task 结单。${warnBlock}`;
				return {
					content: [
						{
							type: "text",
							text: textMsg,
						},
					],
					details: { ...result, status: "accepted", codename },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `create_task 失败：${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "accepted") {
				return new Text(`${theme.fg("success", "已建任务")} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
