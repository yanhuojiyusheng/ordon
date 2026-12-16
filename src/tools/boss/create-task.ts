import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import { pickLang } from "../../i18n/index.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import type { TaskAcceptanceSpec } from "../../workflow/acceptance.js";
import type { WriteScopeEntry } from "../../workflow/brief.js";
import {
	formatDependencySummary,
	planBatchDependencyOrder,
	type TaskDependency,
} from "../../workflow/task-deps.js";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const SELF_TARGETS = new Set(["boss", "self", "me"]);

const dependencyItemSchema = Type.Object({
	taskId: Type.String({
		description: "Upstream taskId (or a sibling item's batch key inside create_task({ tasks }))",
	}),
	condition: Type.Union(
		[Type.Literal("delivered"), Type.Literal("accepted"), Type.Literal("merged")],
		{
			description: 'Gate condition: "delivered" (upstream submitted deliverable), "accepted" (upstream settled done), or "merged" (upstream worktree merged into target branch; non-worktree tasks satisfy on done)',
		},
	),
});

const acceptanceSpecSchema = Type.Object({
	checks: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			maxItems: 8,
			description: "Verification shell commands run automatically in the frozen worktree after deliver (max 8; git push forbidden). Stops on first failure and surfaces [ACCEPT BLOCKED].",
		}),
	),
	review: Type.Optional(
		Type.Union(
			[Type.Literal("required"), Type.Literal("auto"), Type.Literal("optional"), Type.Literal("none")],
			{
				description: 'Post-deliver review gate: "required" (always auto-dispatch reviewer), "auto" (exempt docs-only/small/exemptGlobs per project config, otherwise review), "optional" (checks only, no auto-review), or "none" (explicitly skip review).',
			},
		),
	),
	reviewer: Type.Optional(
		Type.String({
			description: "Optional pinned reviewer name or codename in scope (implies review required; defaults to auto-picking best idle reviewer).",
		}),
	),
	integration: Type.Optional(
		Type.Union(
			[Type.Literal("on-overlap"), Type.Literal("always"), Type.Literal("never")],
			{
				description: 'Pre-merge integration check policy when the target base branch advanced: "on-overlap" (default when checks are set on an isolated worktree: trial-merge and run checks on an ephemeral candidate worktree only when upstream commits touch overlapping files or modules), "always" (run whenever base advanced), or "never" (report [Integration Drift] without candidate checks).',
			},
		),
	),
	autoRework: Type.Optional(
		Type.Union(
			[
				Type.Literal(false),
				Type.Object({
					maxRounds: Type.Integer({
						minimum: 0,
						maximum: 5,
						description: "Maximum automated rework rounds before escalating to superior (0 disables auto-rework; default from config.acceptance.defaultAutoReworkMaxRounds, usually 2).",
					}),
					on: Type.Optional(
						Type.Array(
							Type.Union([
								Type.Literal("check_failed"),
								Type.Literal("changes_required"),
								Type.Literal("gaps_found"),
							]),
							{
								description: 'Failure/verdict conditions eligible for automatic rework (default ["check_failed", "changes_required"]). Integration conflicts, out-of-scope edits, reviewer escalations, and worker disagreements always escalate immediately.',
							},
						),
					),
				}),
			],
			{
				description: "Optional override for automated rework on check failure or changes_required (enabled by default per project config; pass false or { maxRounds: 0 } to escalate on first failure).",
			},
		),
	),
});

const writeScopeEntrySchema = Type.Union([
	Type.String(),
	Type.Object({
		file: Type.Optional(
			Type.String({
				description: 'Explicit exact file path (never expanded as a directory prefix; e.g. ".gitignore", "Makefile")',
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

const taskItemSchema = Type.Object({
	key: Type.Optional(
		Type.String({
			description: '[optional, batch mode] Local alias within this tasks[] call so downstream siblings in the same batch can reference it in dependsOn[].taskId',
		}),
	),
	target: Type.String({
		description: '[required] Recipient: "boss" creates a root task for the current user requirement; a member name or codename assigns a sub-task',
	}),
	title: Type.Optional(
		Type.String({
			description: "[optional] Short task title ≤20 chars (for the task tree, wait tree, stats, and letting subordinates see the parent task; derived from goal when omitted)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "[required unless reviewOf is set] Write only the goal, incremental change points, or check points for this task (optional when reviewOf is set: defaults to reviewing that task's latest submission)",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({
			description: "[optional] Parent taskId. When assigning to a member it is auto-attached only if exactly 1 active parent task (or exactly 1 queued one when none is active) sits under you; multiple candidates are rejected and must be specified explicitly.",
		}),
	),
	reviewOf: Type.Optional(
		Type.String({
			description: "[optional] Formal review link to an open pending_review taskId: forces readOnly: true, auto-attaches the subject's worktree/deliverable path & touched files, moves the subject to [READY] REVIEWING (suppressing acceptance/reviewer-hint noise), and auto-closes this review task on deliver while recording its verdict onto the subject task.",
		}),
	),
	followUpOf: Type.Optional(
		Type.String({
			description: '[optional] Convert a completed/pending_review analysis or review taskId into a follow-up fix task: auto-inherits the source report pointer, relevant files, and a bounded excerpt of confirmed findings/repro steps into context while creating an independent taskId and fresh worktree (cannot combine with reviewOf or target="boss").',
		}),
	),
	findingRef: Type.Optional(
		Type.String({
			description: '[optional, requires followUpOf] Short finding label (e.g. "#1", "P1-auth") linking this follow-up fix task to a specific finding for [FOLLOW-UP TRACKING] trees in get_task.',
		}),
	),
	closeSource: Type.Optional(
		Type.Boolean({
			description: "[optional, requires followUpOf] When true, automatically closes the source task as done right after dispatch if it is still open in pending_review without an unmerged worktree (ideal for one-shot readOnly review -> fix conversion).",
		}),
	),
	dependsOn: Type.Optional(
		Type.Array(dependencyItemSchema, {
			description: '[optional] Upstream execution dependencies: task stays queued (no worktree created yet) until every { taskId, condition } gate is satisfied, then auto-activates off the fresh HEAD. Cannot be combined with reviewOf or target="boss".',
		}),
	),
	acceptance: Type.Optional(
		Type.Object(acceptanceSpecSchema.properties, {
			description: '[optional] Post-delivery automated acceptance pipeline: after deliver, runs checks in the frozen worktree, evaluates review exemption or auto-dispatches a reviewer, and delivers one decision-ready [ACCEPT] card with Diff, checks, Review, and Drift. Cannot be combined with reviewOf or target="boss".',
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "[optional] Read-only reference pointers (entry files, file:line, or worktree paths; never triggers write-overlap warnings)" })),
	writeScope: Type.Optional(
		Type.Array(writeScopeEntrySchema, {
			description: '[optional] Expected repository write scope: plain strings (paths, dir prefixes like "src/team/", or globs) OR structured items ({ file: ".gitignore" }, { dir: ".github" }, or { path: "src/foo.ts", symbols: ["Class.method"] }). Disjoint symbols on the same file emit an info note instead of an overlap warning; blocks member edits outside declared paths (mutually exclusive with readOnly: true)',
		}),
	),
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
	independent: Type.Optional(
		Type.Boolean({
			description: "[optional, explorer only] Clean-room independent acceptance mode: forces readOnly: true, forbids reviewOf/followUpOf/isolate/writeScope/acceptance/contextMode:\"continue\", and auto-injects the root task's original requirement & acceptance criteria without prior review verdicts, fix suggestions, [BOARD], or [FACTS].",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description:
				'[optional] Context strategy for this task: "continue" (keep session history; default for worker/reviewer/manager), "fresh" (reset onto a clean root branch before starting), or "distilled" (keep distilled project knowledge on a clean root branch; default for explorer). Applied cleanly at the idle boundary without interrupting an in-flight turn.',
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "[optional] Emergency bypass switch: bypassing the sitting manager to assign directly to department members or a sub-department is forbidden by default; set true explicitly only when the manager is unreachable or for emergency damage control",
		}),
	),
});

const parameters = Type.Object({
	target: Type.Optional(
		Type.String({
			description: '[single mode] Recipient: "boss" creates a root task for the current user requirement; a member name or codename assigns a sub-task (omit when passing tasks)',
		}),
	),
	title: Type.Optional(
		Type.String({
			description: "[optional] Short task title ≤20 chars (for the task tree, wait tree, stats, and letting subordinates see the parent task; derived from goal when omitted)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "[single mode] Write only the goal, incremental change points, or check points for this task (optional when reviewOf is set; omit when passing tasks)",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({
			description: "[optional] Parent taskId. When assigning to a member it is auto-attached only if exactly 1 active parent task (or exactly 1 queued one when none is active) sits under you; multiple candidates are rejected and must be specified explicitly.",
		}),
	),
	reviewOf: Type.Optional(
		Type.String({
			description: "[optional] Formal review link to an open pending_review taskId: forces readOnly: true, auto-attaches the subject's worktree/deliverable path & touched files, moves the subject to [READY] REVIEWING (suppressing acceptance/reviewer-hint noise), and auto-closes this review task on deliver while recording its verdict onto the subject task.",
		}),
	),
	followUpOf: Type.Optional(
		Type.String({
			description: '[optional] Convert a completed/pending_review analysis or review taskId into a follow-up fix task: auto-inherits the source report pointer, relevant files, and a bounded excerpt of confirmed findings/repro steps into context while creating an independent taskId and fresh worktree (cannot combine with reviewOf or target="boss").',
		}),
	),
	findingRef: Type.Optional(
		Type.String({
			description: '[optional, requires followUpOf] Short finding label (e.g. "#1", "P1-auth") linking this follow-up fix task to a specific finding for [FOLLOW-UP TRACKING] trees in get_task.',
		}),
	),
	closeSource: Type.Optional(
		Type.Boolean({
			description: "[optional, requires followUpOf] When true, automatically closes the source task as done right after dispatch if it is still open in pending_review without an unmerged worktree (ideal for one-shot readOnly review -> fix conversion).",
		}),
	),
	dependsOn: Type.Optional(
		Type.Array(dependencyItemSchema, {
			description: '[optional] Upstream execution dependencies: task stays queued (no worktree created yet) until every { taskId, condition } gate is satisfied, then auto-activates off the fresh HEAD. Cannot be combined with reviewOf or target="boss".',
		}),
	),
	acceptance: Type.Optional(
		Type.Object(acceptanceSpecSchema.properties, {
			description: '[optional] Post-delivery automated acceptance pipeline: after deliver, runs checks in the frozen worktree, evaluates review exemption or auto-dispatches a reviewer, and delivers one decision-ready [ACCEPT] card with Diff, checks, Review, and Drift. Cannot be combined with reviewOf or target="boss".',
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "[optional] Read-only reference pointers (entry files, file:line, or worktree paths; never triggers write-overlap warnings)" })),
	writeScope: Type.Optional(
		Type.Array(writeScopeEntrySchema, {
			description: '[optional] Expected repository write scope: plain strings (paths, dir prefixes like "src/team/", or globs) OR structured items ({ file: ".gitignore" }, { dir: ".github" }, or { path: "src/foo.ts", symbols: ["Class.method"] }). Disjoint symbols on the same file emit an info note instead of an overlap warning; blocks member edits outside declared paths (mutually exclusive with readOnly: true)',
		}),
	),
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
	independent: Type.Optional(
		Type.Boolean({
			description: "[optional, explorer only] Clean-room independent acceptance mode: forces readOnly: true, forbids reviewOf/followUpOf/isolate/writeScope/acceptance/contextMode:\"continue\", and auto-injects the root task's original requirement & acceptance criteria without prior review verdicts, fix suggestions, [BOARD], or [FACTS].",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description:
				'[optional] Context strategy for this task: "continue" (keep session history; default for worker/reviewer/manager), "fresh" (reset onto a clean root branch before starting), or "distilled" (keep distilled project knowledge on a clean root branch; default for explorer). Applied cleanly at the idle boundary without interrupting an in-flight turn.',
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "[optional] Emergency bypass switch: bypassing the sitting manager to assign directly to department members or a sub-department is forbidden by default; set true explicitly only when the manager is unreachable or for emergency damage control",
		}),
	),
	tasks: Type.Optional(
		Type.Array(taskItemSchema, {
			minItems: 1,
			description: "[batch mode] Dispatch several tasks in one call (mutually exclusive with top-level target/goal). Supports intra-batch key aliases in dependsOn for single-call DAG scheduling (topologically ordered, cycles rejected upfront); a failing item does not block independent siblings.",
		}),
	),
});

interface BossTaskItemInput {
	key?: string;
	target: string;
	title?: string;
	goal?: string;
	parentTaskId?: string;
	reviewOf?: string;
	followUpOf?: string;
	findingRef?: string;
	closeSource?: boolean;
	dependsOn?: TaskDependency[];
	acceptance?: TaskAcceptanceSpec;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	context?: string;
	boundaries?: string[];
	verify?: string;
	isolate?: boolean;
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: import("../../rack/rack-protocol.js").ContextMode;
	overrideManager?: boolean;
}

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

async function dispatchOneBossTask(
	runtime: StewardRuntime,
	item: BossTaskItemInput,
	index: number,
): Promise<{
	outcome: BossBatchItemOutcome;
	rawResult?: TalkResult;
}> {
	const rawTarget = String(item.target ?? "").trim();
	const rawGoal = String(item.goal ?? "");
	const rawReviewOf = item.reviewOf?.trim() || undefined;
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
	if (!rawGoal.trim() && !rawReviewOf && !item.independent) {
		return {
			outcome: {
				index,
				target: rawTarget,
				ok: false,
				status: "error",
				message: "create_task requires a non-empty goal (or set reviewOf / independent: true).",
			},
		};
	}
	const isSelf = SELF_TARGETS.has(rawTarget.toLowerCase());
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
		}
	}
	try {
		const result = await runtime.createTask(rawTarget, rawGoal, undefined, undefined, {
			title: item.title,
			parentTaskId: item.parentTaskId,
			...(rawReviewOf ? { reviewOf: rawReviewOf } : {}),
			...(item.followUpOf?.trim() ? { followUpOf: item.followUpOf.trim() } : {}),
			...(item.findingRef?.trim() ? { findingRef: item.findingRef.trim() } : {}),
			...(item.closeSource ? { closeSource: true } : {}),
			...(item.dependsOn?.length ? { dependsOn: item.dependsOn } : {}),
			...(item.acceptance ? { acceptance: item.acceptance } : {}),
			files: item.files,
			writeScope: item.writeScope,
			context: item.context,
			boundaries: item.boundaries,
			verify: item.verify,
			isolate: item.isolate,
			readOnly: item.readOnly,
			...(item.independent ? { independent: true } : {}),
			...(item.contextMode ? { contextMode: item.contextMode } : {}),
		});
		const codename = result.target === "boss" ? "boss" : runtime.codenameOf(result.target);
		const warnBlock = result.warnings?.length
			? `\n[Potential write overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
			: "";
		const parallelBlock = result.parallelNotes?.length
			? `\n[Same-file parallel (disjoint symbols)]\n${result.parallelNotes.map((n) => `- ${n}`).join("\n")}`
			: "";
		const contextHintBlock = result.contextHint ? `\n[Context Hint] ${result.contextHint}` : "";
		const followUpTag = result.followUpOf
			? ` (followUpOf=${result.followUpOf}${result.findingRef ? ` ${result.findingRef}` : ""}${result.sourceClosed ? ", source closed" : ""})`
			: "";
		const textMsg =
			result.target === "boss"
				? `Created root task taskId=${result.taskId}.`
				: result.waitingDependency
					? `Queued task for ${codename}, taskId=${result.taskId}${followUpTag} (waiting on: ${formatDependencySummary(result.unmetDependencies ?? result.dependsOn ?? [])}).${warnBlock}${parallelBlock}${contextHintBlock}`
					: result.reviewOf
						? `Created review task for ${codename}, taskId=${result.taskId} (reviewOf=${result.reviewOf}${result.reviewOfVersion ? ` v${result.reviewOfVersion}` : ""}; auto-closes on deliver).${warnBlock}${parallelBlock}${contextHintBlock}`
						: `Created task for ${codename}, taskId=${result.taskId}${followUpTag} (report: ${result.reportPath}).${warnBlock}${parallelBlock}${contextHintBlock}`;
		return {
			outcome: {
				index,
				...(item.key?.trim() ? { key: item.key.trim() } : {}),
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
): ToolDefinition<typeof parameters, CreateTaskDetails> {
	return {
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			'Create one or several tasks (generates taskId(s) into [TASKS]): for a substantive requirement, create the root task first with target="boss" (chit-chat needs no task); pass a member name/codename to split off a sub-task, or pass tasks: [...] to dispatch several tasks in one call. goal holds only the core objective; everything else is optional.',
		promptSnippet: 'Create your own root task (target="boss") or dispatch one or several (tasks: [...]) task contracts to your direct echelon.',
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const hasSingleFields =
				params.target !== undefined ||
				params.goal !== undefined ||
				params.title !== undefined ||
				params.parentTaskId !== undefined ||
				params.reviewOf !== undefined ||
				params.followUpOf !== undefined ||
				params.findingRef !== undefined ||
				params.closeSource !== undefined ||
				params.dependsOn !== undefined ||
				params.acceptance !== undefined ||
				params.files !== undefined ||
				params.writeScope !== undefined ||
				params.context !== undefined ||
				params.boundaries !== undefined ||
				params.verify !== undefined ||
				params.isolate !== undefined ||
				params.readOnly !== undefined ||
				params.independent !== undefined ||
				params.contextMode !== undefined ||
				params.overrideManager !== undefined;

			if (params.tasks !== undefined) {
				if (hasSingleFields) {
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
				let plan: { order: number[]; keyToIndex: Map<string, number> };
				try {
					plan = planBatchDependencyOrder(params.tasks);
				} catch (error) {
					return {
						content: [{ type: "text", text: (error as Error).message }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				const resultsByIndex = new Array<BossBatchItemOutcome>(params.tasks.length);
				const resolvedKeys = new Map<string, string>();
				const failedKeys = new Map<string, string>();
				for (const i of plan.order) {
					const rawItem = params.tasks[i]!;
					const itemKey = rawItem.key?.trim() || undefined;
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
						continue;
					}
					const { outcome } = await dispatchOneBossTask(
						runtime,
						resolvedDeps ? { ...rawItem, dependsOn: resolvedDeps } : rawItem,
						i,
					);
					resultsByIndex[i] = outcome;
					if (itemKey) {
						if (outcome.ok && outcome.taskId) resolvedKeys.set(itemKey, outcome.taskId);
						else failedKeys.set(itemKey, outcome.message);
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

			if (!params.target?.trim() || (!params.goal?.trim() && !params.reviewOf?.trim() && !params.independent)) {
				return {
					content: [{ type: "text", text: "create_task requires target and goal (or reviewOf, or independent: true, or a non-empty tasks array for batch dispatch)." }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
			const { outcome, rawResult } = await dispatchOneBossTask(
				runtime,
				{
					target: params.target,
					title: params.title,
					goal: params.goal,
					parentTaskId: params.parentTaskId,
					reviewOf: params.reviewOf,
					followUpOf: params.followUpOf,
					findingRef: params.findingRef,
					closeSource: params.closeSource,
					dependsOn: params.dependsOn,
					acceptance: params.acceptance,
					files: params.files,
					writeScope: params.writeScope,
					context: params.context,
					boundaries: params.boundaries,
					verify: params.verify,
					isolate: params.isolate,
					readOnly: params.readOnly,
					independent: params.independent,
					contextMode: params.contextMode,
					overrideManager: params.overrideManager,
				},
				0,
			);
			if (!outcome.ok || !rawResult) {
				return {
					content: [{ type: "text", text: outcome.message }],
					details: { ok: false, status: outcome.status === "blocked" ? "blocked" : "error" },
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: outcome.message }],
				details: { ...rawResult, status: "accepted", codename: outcome.codename ?? rawResult.target },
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
