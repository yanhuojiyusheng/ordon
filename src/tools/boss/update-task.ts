import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import { pickLang } from "../../i18n/index.js";
import { cardLang, setCardLang } from "../card-lang.js";

const writeScopeEntrySchema = Type.Union([
	Type.String(),
	Type.Object({
		file: Type.Optional(
			Type.String({
				description: 'Explicit exact file path (never expanded as a directory prefix; e.g. ".gitignore")',
			}),
		),
		dir: Type.Optional(
			Type.String({
				description: 'Explicit directory prefix (matches dir and dir/**; e.g. ".github", "conf.d")',
			}),
		),
		path: Type.Optional(
			Type.String({
				description: "File, directory, or glob path (treated as an exact file when symbols is provided)",
			}),
		),
		symbols: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description: "Advisory symbol/method intents inside this file (disjoint symbols on the same file downgrade overlap warnings to parallel info notes)",
			}),
		),
	}),
]);

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[required] Unclosed taskId to modify (boss's own root task, or a sub-task assigned to a member)" }),
	title: Type.Optional(
		Type.String({
			description: "[optional] Updated short task title ≤20 chars (empty string clears it; omit to keep the original)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "[optional] Updated core objective or change points (omit to keep the original goal)",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "[optional] Updated read-only reference pointers (entry files, file:line, or worktree paths; [] clears, omit to keep)",
		}),
	),
	writeScope: Type.Optional(
		Type.Array(writeScopeEntrySchema, {
			description: '[optional] Updated expected repository write scope: strings (paths, dir prefixes, globs) or structured items ({ file }, { dir }, { path, symbols }); [] clears restriction, omit to keep; synced live to the running member session',
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "[optional] Updated prerequisite facts (empty string clears, omit to keep)",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "[optional] Updated boundary-condition phrases ([] clears, omit to keep)",
		}),
	),
	verify: Type.Optional(
		Type.String({
			description: "[optional] Updated acceptance command or criterion (empty string clears, omit to keep)",
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description:
				"[optional] Emergency bypass switch: by default you may not amend a task owned by a department with a sitting manager; set true explicitly only when the manager is unreachable or for urgent damage control",
		}),
	),
});

type UpdateTaskDetails =
	| { status: "updated"; taskId: string; target: string; codename: string; warnings?: string[]; parallelNotes?: string[] }
	| { status: "blocked" | "error"; ok: false };

export function createUpdateTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, UpdateTaskDetails> {
	return {
		name: "update_task",
		label: "Update Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Locally amend the task contract of an unclosed task per new user requirements or progress (supports boss's own root task, or active / queued / pending_review tasks assigned to subordinates). The contract is written to the task ledger first; syncing the latest [TASKS] state block is best-effort, and get_task can still read it on the next turn/reconnect while delivery is unconfirmed. For pending_review rework only observe briefly: until delivery is confirmed, treat the ledger as authoritative and do not re-trigger rework. Pass only the fields to change; unpassed fields stay as they are. When the task belongs to a branch with a sitting manager, the direct-command gate blocks by default; pass overrideManager: true only for an emergency.",
		promptSnippet: "Locally amend the contract fields of your own root task or a direct unclosed task.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const team = typeof runtime.reload === "function" ? runtime.reload() : runtime.team;
			if (team) {
				// The task owner lives in the ledger, not in the tool parameters: resolve it before mutating so the same direct-command gate as
				// create_task/talk also covers a skipped-level contract edit (the runtime's own authorize() only checks the assigner).
				const target = runtime.assignedTasks.get(params.taskId.trim())?.target;
				const crossLevelBlocked = target
					? checkBossDirectCommandGate(team, target, "update_task", params.overrideManager)
					: undefined;
				if (crossLevelBlocked) {
					return {
						content: [{ type: "text", text: crossLevelBlocked }],
						details: { ok: false, status: "blocked" },
						isError: true,
					};
				}
			}
			const result = await runtime.updateTask("boss", params.taskId, {
				...(params.title !== undefined ? { title: params.title } : {}),
				...(params.goal !== undefined ? { goal: params.goal } : {}),
				...(params.files !== undefined ? { files: params.files } : {}),
				...(params.writeScope !== undefined ? { writeScope: params.writeScope } : {}),
				...(params.context !== undefined ? { context: params.context } : {}),
				...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
				...(params.verify !== undefined ? { verify: params.verify } : {}),
			});
			if (!result.ok) {
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: false, status: result.status ?? "error" },
					isError: true,
				};
			}
			const warnBlock = result.warnings?.length
				? `\n[Potential write overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
				: "";
			const parallelBlock = result.parallelNotes?.length
				? `\n[Same-file parallel (disjoint symbols)]\n${result.parallelNotes.map((n) => `- ${n}`).join("\n")}`
				: "";
			return {
				content: [{ type: "text", text: `${result.message}${warnBlock}${parallelBlock}` }],
				details: {
					status: "updated",
					taskId: result.taskId,
					target: result.target,
					codename: result.codename,
					...(result.state ? { state: result.state } : {}),
					...(result.stateReloadFailed ? { stateReloadFailed: true } : {}),
					...(result.warnings ? { warnings: result.warnings } : {}),
					...(result.parallelNotes ? { parallelNotes: result.parallelNotes } : {}),
				},
			};
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "updated") {
				return new Text(`${theme.fg("accent", pickLang(cardLang(), { en: "Task updated", zh: "已改任务" }))} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
