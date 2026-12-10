import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import { pickLang } from "../../i18n/index.js";
import { cardLang, setCardLang } from "../card-lang.js";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const SELF_TARGETS = new Set(["boss", "self", "me"]);

const parameters = Type.Object({
	target: Type.String({
		description: '[required] Recipient: "boss" creates a root task for the current user requirement; a member name or codename assigns a sub-task',
	}),
	title: Type.Optional(
		Type.String({
			description: "[optional] Short task title ≤20 chars (for the task tree, wait tree, stats, and letting subordinates see the parent task; derived from goal when omitted)",
		}),
	),
	goal: Type.String({
		minLength: 1,
		description: "[required] Write only the goal, incremental change points, or check points for this task (no background, boundaries, test commands, or long code implementations)",
	}),
	parentTaskId: Type.Optional(
		Type.String({
			description: "[optional] Parent taskId. When assigning to a member it is auto-attached only if exactly 1 active parent task (or exactly 1 queued one when none is active) sits under you; multiple candidates are rejected and must be specified explicitly.",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "[optional] Entry files, file:line, or worktree paths" })),
	context: Type.Optional(
		Type.String({
			description: "[optional] Only add prerequisite facts the recipient does not know yet (leave empty for facts already in [BOARD]/[FACTS] or in the member's conversation history)",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "[optional] Off-limits scope and boundary conditions to hold (short phrase list); leave empty for simple tasks",
		}),
	),
	verify: Type.Optional(Type.String({ description: "[optional] Acceptance command or criterion; leave empty for a pure query/summary" })),
	isolate: Type.Optional(
		Type.Boolean({ description: "[optional] Parallel-write isolation (set true to force a dedicated git worktree; mutually exclusive with readOnly: true)" }),
	),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "[optional] Read-only analysis task (set true to skip the git worktree and the main write lock so multiple workers can investigate in parallel; at runtime only repo reads and writes under .pi/steward/tmp/ are allowed; mutually exclusive with isolate: true)",
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "[optional] Emergency bypass switch: bypassing the sitting manager to assign directly to department members or a sub-department is forbidden by default; set true explicitly only when the manager is unreachable or for emergency damage control",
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
			'Create a task (generates a taskId into [TASKS]): for a substantive requirement, create the root task first with target="boss" (chit-chat needs no task); pass a member name or codename to split off sub-tasks. goal holds only the core objective; everything else is optional.',
		promptSnippet: 'Create your own root task (target="boss") or dispatch a task contract to your direct echelon.',
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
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
					? `\n[WARNING · file boundaries overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
					: "";
				const textMsg =
					result.target === "boss"
						? `Created root task taskId=${result.taskId} (when it takes ≥3 steps you may call plan to track steps; call finish_task to close it once all sub-tasks and deliveries are done).`
						: `Created a task for ${codename}, taskId=${result.taskId} (synced to their [TASKS] block; the report will be written to ${result.reportPath}). After they submit for review, verify it and call finish_task to close.${warnBlock}`;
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
					content: [{ type: "text", text: `create_task failed: ${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "accepted") {
				return new Text(`${theme.fg("success", pickLang(cardLang(), { en: "Task created", zh: "已建任务" }))} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
