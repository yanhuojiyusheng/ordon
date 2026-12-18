import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import { checkBossDirectCommandGate, locate } from "../../team/authz.js";
import { resolvePoolInScope } from "../../team/pool.js";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";
import {
	formatDependencySummary,
	planBatchDependencyOrder,
	type TaskDependency,
} from "../../workflow/task-deps.js";
import { isDepartmentWorktree } from "../../workflow/worktree.js";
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
	key?: string;
	target: string;
	ok: boolean;
	status: "accepted" | "blocked" | "error";
	codename?: string;
	taskId?: string;
	reportPath?: string;
	waitingDependency?: boolean;
	unmetDependencies?: TaskDependency[];
	followUpOf?: string;
	findingRef?: string;
	sourceClosed?: boolean;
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
		params.checks !== undefined ||
		params.reviewOf !== undefined ||
		params.followUpOf !== undefined ||
		params.dependsOn !== undefined ||
		params.readOnly !== undefined ||
		params.options !== undefined
	);
}

/** Auto-close a read-only `pending_review` followUpOf source task once dispatch settles (unless `keepSourceOpen: true`). */
async function tryAutoCloseFollowUpSource(runtime: StewardRuntime, sourceTaskId: string): Promise<boolean> {
	if (typeof runtime.finishTask !== "function") return false;
	const rec = runtime.assignedTasks?.get(sourceTaskId);
	if (!rec || rec.state !== "pending_review") return false;
	const wt = typeof runtime.worktreeOf === "function" ? runtime.worktreeOf(sourceTaskId) : undefined;
	if (wt && !isDepartmentWorktree(wt)) return false;
	try {
		const res = await runtime.finishTask("boss", sourceTaskId, { outcome: "done" });
		return res.ok;
	} catch {
		return false;
	}
}

function formatSingleOutcomeText(result: TalkResult, codename: string, sourceClosed: boolean): string {
	const warnBlock = result.warnings?.length
		? `\n[Potential write overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
		: "";
	const parallelBlock = result.parallelNotes?.length
		? `\n[Same-file parallel (disjoint symbols)]\n${result.parallelNotes.map((n) => `- ${n}`).join("\n")}`
		: "";
	const contextHintBlock = result.contextHint ? `\n[Context Hint] ${result.contextHint}` : "";
	const followUpTag = result.followUpOf
		? ` (followUpOf=${result.followUpOf}${result.findingRef ? ` ${result.findingRef}` : ""}${sourceClosed ? ", source closed" : ""})`
		: "";
	if (result.target === "boss") {
		return `Created root task taskId=${result.taskId}.`;
	}
	if (result.waitingPool && result.pool) {
		const pos = result.poolQueuePosition ? ` #${result.poolQueuePosition}` : "";
		return `Queued task on pool "${result.pool}" (position${pos}), taskId=${result.taskId}${followUpTag} — will automatically launch on the first idle member.${warnBlock}${parallelBlock}${contextHintBlock}`;
	}
	if (result.waitingDependency) {
		return `Queued task for ${codename}, taskId=${result.taskId}${followUpTag} (waiting on: ${formatDependencySummary(result.unmetDependencies ?? result.dependsOn ?? [])}).${warnBlock}${parallelBlock}${contextHintBlock}`;
	}
	if (result.reviewOf) {
		return `Created review task for ${codename}, taskId=${result.taskId} (reviewOf=${result.reviewOf}${result.reviewOfVersion ? ` v${result.reviewOfVersion}` : ""}; auto-closes on deliver).${warnBlock}${parallelBlock}${contextHintBlock}`;
	}
	const poolTag = result.pool ? ` [pool:${result.pool}]` : "";
	return `Created task for ${codename}${poolTag}, taskId=${result.taskId}${followUpTag} (report: ${result.reportPath}).${warnBlock}${parallelBlock}${contextHintBlock}`;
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
	const rawReviewOf = item.reviewOf;
	if (!rawTarget) {
		return {
			outcome: {
				index,
				...(item.key ? { key: item.key } : {}),
				target: "",
				ok: false,
				status: "error",
				message: "create_task requires a non-empty target.",
			},
		};
	}
	if (!rawGoal.trim() && !rawReviewOf && !item.independent) {
		return {
			outcome: {
				index,
				...(item.key ? { key: item.key } : {}),
				target: rawTarget,
				ok: false,
				status: "error",
				message: "create_task requires a non-empty goal (or set reviewOf / options.independent: true).",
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
					...(item.key ? { key: item.key } : {}),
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
						...(item.key ? { key: item.key } : {}),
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
			...(rawReviewOf ? { reviewOf: rawReviewOf } : {}),
			...(item.followUpOf ? { followUpOf: item.followUpOf } : {}),
			...(item.findingRef ? { findingRef: item.findingRef } : {}),
			...(item.dependsOn?.length ? { dependsOn: item.dependsOn } : {}),
			...(defaults.acceptance ? { acceptance: defaults.acceptance } : {}),
			...(item.files !== undefined ? { files: item.files } : {}),
			...(item.writeScope !== undefined ? { writeScope: item.writeScope } : {}),
			...(item.context !== undefined ? { context: item.context } : {}),
			...(defaults.verify !== undefined ? { verify: defaults.verify } : {}),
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
		const textMsg = formatSingleOutcomeText(result, codename, Boolean(result.sourceClosed));
		return {
			outcome: {
				index,
				...(item.key ? { key: item.key } : {}),
				target: result.target,
				codename,
				taskId: result.taskId,
				reportPath: result.reportPath,
				...(result.waitingDependency ? { waitingDependency: true } : {}),
				...(result.unmetDependencies?.length ? { unmetDependencies: result.unmetDependencies } : {}),
				...(result.followUpOf ? { followUpOf: result.followUpOf } : {}),
				...(result.findingRef ? { findingRef: result.findingRef } : {}),
				...(result.sourceClosed ? { sourceClosed: true } : {}),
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
				...(item.key ? { key: item.key } : {}),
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
			'Create one or a batch of tasks (pass target+goal, or tasks: [...]). Use target="boss" for the root task; write tasks default to isolated worktree + auto acceptance; review/explorer tasks default to readOnly.',
		promptSnippet: 'Create a root task (target="boss") or dispatch one/multiple tasks to your direct echelon.',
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
				let plan: { order: number[]; keyToIndex: Map<string, number> };
				try {
					plan = planBatchDependencyOrder(parsedItems);
				} catch (error) {
					return {
						content: [{ type: "text", text: (error as Error).message }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				const resultsByIndex = new Array<BossBatchItemOutcome>(parsedItems.length);
				const resolvedKeys = new Map<string, string>();
				const failedKeys = new Map<string, string>();
				const followUpTracker = new Map<string, { succeeded: number; failed: number; keepOpen: boolean }>();
				const recordFollowUp = (sourceId: string | undefined, ok: boolean, keepOpen: boolean) => {
					if (!sourceId) return;
					const state = followUpTracker.get(sourceId) ?? { succeeded: 0, failed: 0, keepOpen: false };
					if (ok) state.succeeded += 1;
					else state.failed += 1;
					if (keepOpen) state.keepOpen = true;
					followUpTracker.set(sourceId, state);
				};

				for (const i of plan.order) {
					const rawItem = parsedItems[i]!;
					const itemKey = rawItem.key;
					let failedUpstream: string | undefined;
					const resolvedDeps: TaskDependency[] | undefined = rawItem.dependsOn?.map((dep) => {
						const ref = dep.taskId.trim();
						if (failedKeys.has(ref)) {
							failedUpstream = `upstream batch key "${ref}" failed (${failedKeys.get(ref)})`;
							return dep;
						}
						const mapped = resolvedKeys.get(ref);
						return mapped ? { taskId: mapped, condition: dep.condition } : dep;
					});
					if (failedUpstream) {
						const failOutcome: BossBatchItemOutcome = {
							index: i,
							...(itemKey ? { key: itemKey } : {}),
							target: rawItem.target,
							ok: false,
							status: "error",
							message: `create_task skipped: ${failedUpstream}.`,
						};
						resultsByIndex[i] = failOutcome;
						if (itemKey) failedKeys.set(itemKey, failOutcome.message);
						recordFollowUp(rawItem.followUpOf, false, Boolean(rawItem.keepSourceOpen));
						continue;
					}
					const { outcome } = await dispatchOneBossTask(
						runtime,
						resolvedDeps ? { ...rawItem, dependsOn: resolvedDeps } : rawItem,
						i,
					);
					resultsByIndex[i] = outcome;
					recordFollowUp(rawItem.followUpOf, outcome.ok, Boolean(rawItem.keepSourceOpen));
					if (itemKey) {
						if (outcome.ok && outcome.taskId) resolvedKeys.set(itemKey, outcome.taskId);
						else failedKeys.set(itemKey, outcome.message);
					}
				}

				// After the entire batch finishes dispatching, auto-close read-only pending_review followUpOf sources
				// whose batch items all succeeded (unless any item asked for options.keepSourceOpen: true).
				for (const [sourceId, state] of followUpTracker.entries()) {
					if (state.succeeded > 0 && state.failed === 0 && !state.keepOpen) {
						const closed = await tryAutoCloseFollowUpSource(runtime, sourceId);
						if (closed) {
							for (const res of resultsByIndex) {
								if (res.ok && res.followUpOf === sourceId) res.sourceClosed = true;
							}
						}
					}
				}

				const results = resultsByIndex;
				const succeeded = results.filter((r) => r.ok).length;
				const failed = results.length - succeeded;
				const taskIds = results.filter((r) => r.ok && r.taskId).map((r) => r.taskId!);
				const targets = results.filter((r) => r.ok).map((r) => r.codename ?? r.target);
				const lines = [
					`Batch create_task: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
					...results.map((r) => {
						if (r.ok) {
							const keyPart = r.key ? ` [${r.key}]` : "";
							const followPart = r.followUpOf
								? ` (followUpOf=${r.followUpOf}${r.findingRef ? ` ${r.findingRef}` : ""}${r.sourceClosed ? ", source closed" : ""})`
								: "";
							const waitPart = r.waitingDependency
								? ` (waiting on: ${formatDependencySummary(r.unmetDependencies ?? [])})`
								: "";
							const warnPart = r.warnings?.length ? ` [Potential write overlap: ${r.warnings.join("; ")}]` : "";
							const parallelPart = r.parallelNotes?.length ? ` [Same-file parallel (disjoint symbols): ${r.parallelNotes.join("; ")}]` : "";
							const hintPart = r.contextHint ? ` [Context Hint: ${r.contextHint}]` : "";
							return `- [${r.index + 1}]${keyPart} OK ${r.codename ?? r.target} · taskId=${r.taskId}${followPart}${waitPart}${warnPart}${parallelPart}${hintPart}`;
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
					checks: params.checks,
					reviewOf: params.reviewOf,
					followUpOf: params.followUpOf,
					dependsOn: params.dependsOn,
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

			if (!parsedSingle.target || (!parsedSingle.goal.trim() && !parsedSingle.reviewOf && !parsedSingle.independent)) {
				return {
					content: [{ type: "text", text: "create_task requires target and goal (or reviewOf, or options.independent: true, or a non-empty tasks array for batch dispatch)." }],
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
			let sourceClosed = Boolean(rawResult.sourceClosed);
			if (!sourceClosed && parsedSingle.followUpOf && !parsedSingle.keepSourceOpen) {
				sourceClosed = await tryAutoCloseFollowUpSource(runtime, parsedSingle.followUpOf);
			}
			const finalResult: TalkResult = sourceClosed ? { ...rawResult, sourceClosed: true } : rawResult;
			const finalCodename = outcome.codename ?? rawResult.target;
			const finalMessage = formatSingleOutcomeText(finalResult, finalCodename, sourceClosed);
			return {
				content: [{ type: "text", text: finalMessage }],
				details: { ...finalResult, status: "accepted", codename: finalCodename },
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
