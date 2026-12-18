import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import { checkBossDirectCommandGate, locate } from "../../team/authz.js";
import { resolvePoolInScope } from "../../team/pool.js";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import {
	bossCreateTaskParametersSchema,
	parseCreateTaskItem,
	resolveCreateTaskDefaults,
	type BossCreateTaskParams,
	type ParsedCreateTaskItem,
} from "../create-task-schema.js";

const SELF_TARGETS = new Set(["boss", "self", "me"]);

interface BossBatchItemOutcome {
	index: number;
	target: string;
	ok: boolean;
	status: "accepted" | "blocked" | "error";
	codename?: string;
	taskId?: string;
	reportPath?: string;
	pool?: string;
	waitingPool?: boolean;
	warnings?: string[];
	parallelNotes?: string[];
	contextHint?: string;
	message: string;
}

type CreateTaskDetails =
	| ({ status: "accepted"; codename: string } & TalkResult)
	| {
			status: "batch";
			total: number;
			succeeded: number;
			failed: number;
			taskIds: string[];
			targets: string[];
			results: BossBatchItemOutcome[];
	  }
	| { status: "blocked" | "error"; ok: false };

function hasSingleModeFields(params: BossCreateTaskParams): boolean {
	return (
		params.target !== undefined ||
		params.goal !== undefined ||
		params.files !== undefined ||
		params.writeScope !== undefined ||
		params.readOnly !== undefined ||
		params.options !== undefined
	);
}

function formatSingleOutcomeText(result: TalkResult, codename: string): string {
	const warnBlock = result.warnings?.length
		? `\n[Potential write overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
		: "";
	const parallelBlock = result.parallelNotes?.length
		? `\n[Same-file parallel (disjoint symbols)]\n${result.parallelNotes.map((n) => `- ${n}`).join("\n")}`
		: "";
	const contextHintBlock = result.contextHint ? `\n[Context Hint] ${result.contextHint}` : "";
	if (result.target === "boss") {
		return `Created root task taskId=${result.taskId}.`;
	}
	if (result.waitingPool && result.pool) {
		const pos = result.poolQueuePosition ? ` #${result.poolQueuePosition}` : "";
		return `Queued task on pool "${result.pool}" (position${pos}), taskId=${result.taskId} — will automatically launch on the first idle member.${warnBlock}${parallelBlock}${contextHintBlock}`;
	}
	const poolTag = result.pool ? ` [pool:${result.pool}]` : "";
	return `Created task for ${codename}${poolTag}, taskId=${result.taskId} (report: ${result.reportPath}).${warnBlock}${parallelBlock}${contextHintBlock}`;
}

async function dispatchOneBossTask(
	runtime: StewardRuntime,
	item: ParsedCreateTaskItem,
	index: number,
): Promise<{
	outcome: BossBatchItemOutcome;
	rawResult?: TalkResult;
}> {
	const rawTarget = item.target;
	const rawGoal = item.goal;
	if (!rawTarget) {
		return {
			outcome: {
				index,
				target: "",
				ok: false,
				status: "error",
				message: "create_task requires a non-empty target.",
			},
		};
	}
	if (!rawGoal.trim() && !item.independent) {
		return {
			outcome: {
				index,
				target: rawTarget,
				ok: false,
				status: "error",
				message: "create_task requires a non-empty goal (or set options.independent: true).",
			},
		};
	}
	const isSelf = SELF_TARGETS.has(rawTarget.toLowerCase());
	let targetRole: string | undefined;
	if (!isSelf) {
		const blocked = runtime.blockedByDraft?.() ?? runtime.firstBatchBlock?.();
		if (blocked) {
			return {
				outcome: {
					index,
					target: rawTarget,
					ok: false,
					status: "blocked",
					message: blocked,
				},
			};
		}
		const team = typeof runtime.reload === "function" ? runtime.reload() : runtime.team;
		if (team) {
			const crossLevelBlocked = checkBossDirectCommandGate(team, rawTarget, "create_task", item.overrideManager);
			if (crossLevelBlocked) {
				return {
					outcome: {
						index,
						target: rawTarget,
						ok: false,
						status: "blocked",
						message: crossLevelBlocked,
					},
				};
			}
			targetRole = locate(team, rawTarget)?.role ?? resolvePoolInScope(team, rawTarget, "")?.role;
		}
	}
	try {
		const defaults = resolveCreateTaskDefaults(item, { isBossRoot: isSelf, targetRole });
		const result = await runtime.createTask(rawTarget, rawGoal, undefined, undefined, {
			...(item.title !== undefined ? { title: item.title } : {}),
			...(item.parentTaskId ? { parentTaskId: item.parentTaskId } : {}),
			...(item.files !== undefined ? { files: item.files } : {}),
			...(item.writeScope !== undefined ? { writeScope: item.writeScope } : {}),
			...(item.context !== undefined ? { context: item.context } : {}),
			...(defaults.isolate ? { isolate: true } : {}),
			...(defaults.readOnly ? { readOnly: true } : {}),
			...(item.independent ? { independent: true } : {}),
			...(item.contextMode ? { contextMode: item.contextMode } : {}),
		});
		const codename = result.target === "boss"
			? "boss"
			: result.waitingPool && result.pool
				? `pool:${result.pool}`
				: runtime.codenameOf(result.target);
		const textMsg = formatSingleOutcomeText(result, codename);
		return {
			outcome: {
				index,
				target: result.target,
				codename,
				taskId: result.taskId,
				reportPath: result.reportPath,
				...(result.pool ? { pool: result.pool } : {}),
				...(result.waitingPool ? { waitingPool: true } : {}),
				...(result.warnings?.length ? { warnings: result.warnings } : {}),
				...(result.parallelNotes?.length ? { parallelNotes: result.parallelNotes } : {}),
				...(result.contextHint ? { contextHint: result.contextHint } : {}),
				ok: true,
				status: "accepted",
				message: textMsg,
			},
			rawResult: result,
		};
	} catch (error) {
		return {
			outcome: {
				index,
				target: rawTarget,
				ok: false,
				status: "error",
				message: `create_task failed: ${(error as Error).message}`,
			},
		};
	}
}

export function createCreateTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossCreateTaskParametersSchema, CreateTaskDetails> {
	return {
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			'Create an atomic task or flat parallel batch (target+goal, or tasks: [...]) for "boss" (root task), a direct member, a department manager, or an in-scope pool. Write tasks default to an isolated worktree; reviewer/explorer tasks default to readOnly. Use workflow for multi-step DAGs, shell gates, evals, and bounded auto-rework loops.',
		promptSnippet: 'Create a root task (target="boss") or dispatch atomic tasks to individuals, pools, or department managers.',
		parameters: bossCreateTaskParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);

			if (params.tasks !== undefined) {
				if (hasSingleModeFields(params)) {
					return {
						content: [
							{
								type: "text",
								text: "create_task cannot combine tasks with top-level target/goal/task fields; put every field inside tasks[] or omit tasks for a single task.",
							},
						],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				if (params.tasks.length === 0) {
					return {
						content: [{ type: "text", text: "create_task tasks must be a non-empty array." }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				let parsedItems: ParsedCreateTaskItem[];
				try {
					parsedItems = params.tasks.map((raw) => parseCreateTaskItem(raw));
				} catch (error) {
					return {
						content: [{ type: "text", text: `create_task failed: ${(error as Error).message}` }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				const results: BossBatchItemOutcome[] = [];
				for (let i = 0; i < parsedItems.length; i += 1) {
					const { outcome } = await dispatchOneBossTask(runtime, parsedItems[i]!, i);
					results.push(outcome);
				}

				const succeeded = results.filter((r) => r.ok).length;
				const failed = results.length - succeeded;
				const taskIds = results.filter((r) => r.ok && r.taskId).map((r) => r.taskId!);
				const targets = results.filter((r) => r.ok).map((r) => r.codename ?? r.target);
				const lines = [
					`Batch create_task: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
					...results.map((r) => {
						if (r.ok) {
							const poolPart = r.waitingPool && r.pool ? ` (queued on pool:${r.pool})` : r.pool ? ` [pool:${r.pool}]` : "";
							const warnPart = r.warnings?.length ? ` [Potential write overlap: ${r.warnings.join("; ")}]` : "";
							const parallelPart = r.parallelNotes?.length ? ` [Same-file parallel (disjoint symbols): ${r.parallelNotes.join("; ")}]` : "";
							const hintPart = r.contextHint ? ` [Context Hint: ${r.contextHint}]` : "";
							return `- [${r.index + 1}] OK ${r.codename ?? r.target} · taskId=${r.taskId}${poolPart}${warnPart}${parallelPart}${hintPart}`;
						}
						return `- [${r.index + 1}] FAILED ${r.target || "(empty)"} · ${r.message}`;
					}),
				];
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						status: "batch",
						total: results.length,
						succeeded,
						failed,
						taskIds,
						targets,
						results,
					},
					...(failed > 0 ? { isError: true } : {}),
				};
			}

			let parsedSingle: ParsedCreateTaskItem;
			try {
				parsedSingle = parseCreateTaskItem({
					target: params.target ?? "",
					goal: params.goal,
					files: params.files,
					writeScope: params.writeScope,
					readOnly: params.readOnly,
					options: params.options,
				});
			} catch (error) {
				return {
					content: [{ type: "text", text: `create_task failed: ${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}

			if (!parsedSingle.target || (!parsedSingle.goal.trim() && !parsedSingle.independent)) {
				return {
					content: [{ type: "text", text: "create_task requires target and goal (or options.independent: true, or a non-empty tasks array for batch dispatch)." }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
			const { outcome, rawResult } = await dispatchOneBossTask(runtime, parsedSingle, 0);
			if (!outcome.ok || !rawResult) {
				return {
					content: [{ type: "text", text: outcome.message }],
					details: { ok: false, status: outcome.status === "blocked" ? "blocked" : "error" },
					isError: true,
				};
			}
			const finalCodename = outcome.codename ?? rawResult.target;
			const finalMessage = formatSingleOutcomeText(rawResult, finalCodename);
			return {
				content: [{ type: "text", text: finalMessage }],
				details: { ...rawResult, status: "accepted", codename: finalCodename },
			};
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "accepted") {
				return new Text(`${theme.fg("success", pickLang(cardLang(), { en: "Task created", zh: "已建任务" }))} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			if (!expanded && details?.status === "batch") {
				if (details.failed === 0) {
					const label = pickLang(cardLang(), {
						en: `Created ${details.succeeded} task(s)`,
						zh: `已批量建任务 ${details.succeeded} 项`,
					});
					return new Text(`${theme.fg("success", label)} · ${cardJoin(details.targets)}`, outputPad, 0);
				}
				return new Text(
					theme.fg(
						"error",
						pickLang(cardLang(), {
							en: `Batch create_task: ${details.succeeded} succeeded / ${details.failed} failed`,
							zh: `批量建任务：成功 ${details.succeeded} / 失败 ${details.failed}`,
						}),
					),
					outputPad,
					0,
				);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
