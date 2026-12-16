import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { REWORK_MAX_CHARS, validateReworkText, type ContextMode } from "../../rack/rack-protocol.js";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import type { TaskLifecycleState } from "../../workflow/inject.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardLang, setCardLang } from "../card-lang.js";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[required] Task id to send back for rework (t-xxx)" }),
	text: Type.String({
		minLength: 1,
		description: `[required] Incremental change requirements for this round, or the specific gaps that failed acceptance (≤ ${REWORK_MAX_CHARS} chars; state the problem points, file:line, and regression criteria; no full raw logs)`,
	}),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description:
				'[optional] Context strategy for this rework round while keeping the same taskId and worktree: "continue" (default, preserve conversation history), "fresh" (clear prior conversation onto a clean root branch), or "distilled" (keep distilled read-only project knowledge on a clean root branch). Refused while the task is actively streaming.',
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description:
				"[optional] Emergency bypass switch: by default you may not send back a task owned by a department with a sitting manager; set true explicitly only when the manager is unreachable or for urgent damage control",
		}),
	),
});

type ReworkTaskDetails =
	| { status: "reworked"; taskId: string; target: string; codename: string; state?: TaskLifecycleState }
	| { status: "blocked" | "error"; ok: false };

export function createReworkTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, ReworkTaskDetails> {
	return {
		name: "rework_task",
		label: "Rework Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			`Explicitly send a specific task back for rework: reactivate the pending-review task, persist the latest rework requirements into the recipient's [TASKS], re-attach the original isolated worktree, and queue it for execution (≤ ${REWORK_MAX_CHARS} chars). If the member is idle it is reactivated to active immediately; if that member already has a running turn, it is first left queued and only executes after its turn comes and it switches back to the original worktree. Use only for acceptance-driven rework; to merely ask for a fact or send a one-line reminder (without rerunning the task), use talk; if the requirement contract itself changes, use update_task. When the task belongs to a branch with a sitting manager, the direct-command gate blocks by default; pass overrideManager: true only for an emergency.`,
		promptSnippet: `Send the given taskId back for rework and re-attach its original worktree (≤ ${REWORK_MAX_CHARS} chars, persisted into the recipient's [TASKS]).`,
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "rework_task cancelled." }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const checked = validateReworkText(params.text);
			if (!checked.ok) {
				return {
					content: [{ type: "text", text: checked.message }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const team = typeof runtime.reload === "function" ? runtime.reload() : runtime.team;
			if (team) {
				// Same gate as create_task/talk: the task owner, not the caller, decides whether this is a skipped-level intervention.
				const target = runtime.assignedTasks.get(params.taskId.trim())?.target;
				const crossLevelBlocked = target
					? checkBossDirectCommandGate(team, target, "rework_task", params.overrideManager)
					: undefined;
				if (crossLevelBlocked) {
					return {
						content: [{ type: "text", text: crossLevelBlocked }],
						details: { ok: false, status: "blocked" },
						isError: true,
					};
				}
			}
			try {
				const result = await runtime.reworkTask(
					"boss",
					params.taskId,
					checked.text,
					signal,
					undefined,
					params.contextMode ? { contextMode: params.contextMode as ContextMode } : undefined,
				);
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, status: result.status ?? "error" },
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						status: "reworked",
						taskId: result.taskId,
						target: result.target,
						codename: result.codename,
						...(result.state ? { state: result.state } : {}),
					},
				};
			} catch (error) {
				const aborted = Boolean(signal?.aborted) || (error as Error)?.name === "AbortError";
				return {
					content: [{ type: "text", text: aborted ? "rework_task cancelled." : `rework_task failed: ${(error as Error).message}` }],
					details: { ok: false, status: aborted ? "blocked" : "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "reworked") {
				const label = details.state === "queued"
					? pickLang(cardLang(), { en: "Requeued for rework", zh: "已排队返工" })
					: pickLang(cardLang(), { en: "Sent back for rework", zh: "已打回返工" });
				return new Text(`${theme.fg("warning", label)} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
