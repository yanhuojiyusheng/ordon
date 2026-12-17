import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DelegateTaskItem } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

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
			description: "Optional (batch mode): local alias within this tasks[] call so downstream siblings can reference it in dependsOn[].taskId",
		}),
	),
	target: Type.String({ description: "Required: recipient (name or codename) — only your direct subordinates in this department (including managers of direct sub-departments) or peer members (direct reports of the same parent and sibling managers)" }),
	title: Type.Optional(
		Type.String({
			description: "Optional: short task title of ≤20 characters (for the task tree, wait tree, stats and superior views of subordinate tasks; when omitted it is distilled from goal automatically)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Required unless reviewOf is set: only the goal, incremental change points or checks for this round (optional when reviewOf is set: defaults to reviewing that task's latest submission)",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({
			description: "Optional: parent task taskId. When omitted it is attached automatically only if you have exactly 1 active parent task (or exactly 1 queued when none is active); multiple candidates are refused, so specify it explicitly.",
		}),
	),
	reviewOf: Type.Optional(
		Type.String({
			description: "Optional: formal review link to an open pending_review taskId under your scope; forces readOnly: true, auto-attaches worktree/deliverable pointers, moves the subject to [READY] REVIEWING, and auto-closes on deliver with verdict write-back.",
		}),
	),
	followUpOf: Type.Optional(
		Type.String({
			description: "Optional: convert a completed/pending_review analysis or review taskId in your scope into a follow-up fix task; auto-inherits the source report, relevant files, and a bounded findings/repro excerpt into context while keeping an independent taskId and fresh worktree (cannot combine with reviewOf).",
		}),
	),
	findingRef: Type.Optional(
		Type.String({
			description: 'Optional (requires followUpOf): short finding label (e.g. "#1", "P1-auth") tying this follow-up fix task to a specific finding for [FOLLOW-UP TRACKING] trees.',
		}),
	),
	closeSource: Type.Optional(
		Type.Boolean({
			description: "Optional (requires followUpOf): when true, automatically closes the source task as done right after dispatch if it is still open in pending_review without an unmerged worktree.",
		}),
	),
	dependsOn: Type.Optional(
		Type.Array(dependencyItemSchema, {
			description: 'Optional: upstream execution dependencies — task stays queued (no worktree created yet) until every { taskId, condition } gate is satisfied, then auto-activates off the fresh branch HEAD. Cannot be combined with reviewOf.',
		}),
	),
	acceptance: Type.Optional(
		Type.Object(acceptanceSpecSchema.properties, {
			description: "Optional: post-delivery automated acceptance pipeline — after deliver, runs checks in the frozen worktree, evaluates review exemption or auto-dispatches a reviewer, and delivers one decision-ready [ACCEPT] card with Diff, checks, Review, and Drift. Cannot be combined with reviewOf.",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "Optional: read-only reference pointers (entry files, file:line or worktree paths; never triggers write-overlap warnings)" })),
	writeScope: Type.Optional(
		Type.Array(writeScopeEntrySchema, {
			description: 'Optional: expected repository write scope: plain strings (paths, dir prefixes like "src/team/", or globs) OR structured items ({ file: ".gitignore" }, { dir: ".github" }, or { path: "src/foo.ts", symbols: ["Class.method"] }). Disjoint symbols on the same file emit an info note instead of an overlap warning; blocks member edits outside declared paths (mutually exclusive with readOnly: true)',
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "Optional: only facts the recipient does not know yet (leave empty for anything already in [BOARD]/[FACTS] or in that member's conversation history)",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional: forbidden areas and boundary conditions to hold (short item list); leave empty for simple tasks",
		}),
	),
	verify: Type.Optional(Type.String({ description: "Optional: acceptance command or criterion; leave empty for pure lookups/summaries" })),
	isolate: Type.Optional(
		Type.Boolean({ description: "Optional: isolate parallel writes (true forces a dedicated git worktree for write tasks; mutually exclusive with readOnly: true)" }),
	),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "Optional: read-only analysis task (true skips sub-department/parallel worktree isolation and the main write lock; at runtime only repo reads and writes under .pi/steward/tmp/ are allowed; mutually exclusive with isolate: true)",
		}),
	),
	independent: Type.Optional(
		Type.Boolean({
			description: "Optional (explorer only): clean-room independent acceptance mode — forces readOnly: true, forbids reviewOf/followUpOf/isolate/writeScope/acceptance/contextMode:\"continue\", and auto-injects the root task's original requirement & acceptance criteria without prior review verdicts, [BOARD], or [FACTS].",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description:
				'Optional: context strategy for this task ("continue" keeps session history, "fresh" resets onto a clean root branch before starting, "distilled" keeps distilled project knowledge on a clean root branch). Defaults to role policy (explorer="distilled", others="continue").',
		}),
	),
});

const parameters = Type.Object({
	target: Type.Optional(
		Type.String({ description: "[single mode] Recipient (name or codename) — only your direct subordinates in this department (including managers of direct sub-departments) or peer members (direct reports of the same parent and sibling managers); omit when passing tasks" }),
	),
	title: Type.Optional(
		Type.String({
			description: "Optional: short task title of ≤20 characters (for the task tree, wait tree, stats and superior views of subordinate tasks; when omitted it is distilled from goal automatically)",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "[single mode] Only the goal, incremental change points or checks for this round (optional when reviewOf is set; omit when passing tasks)",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({
			description: "Optional: parent task taskId. When omitted it is attached automatically only if you have exactly 1 active parent task (or exactly 1 queued when none is active); multiple candidates are refused, so specify it explicitly.",
		}),
	),
	reviewOf: Type.Optional(
		Type.String({
			description: "Optional: formal review link to an open pending_review taskId under your scope; forces readOnly: true, auto-attaches worktree/deliverable pointers, moves the subject to [READY] REVIEWING, and auto-closes on deliver with verdict write-back.",
		}),
	),
	followUpOf: Type.Optional(
		Type.String({
			description: "Optional: convert a completed/pending_review analysis or review taskId in your scope into a follow-up fix task; auto-inherits the source report, relevant files, and a bounded findings/repro excerpt into context while keeping an independent taskId and fresh worktree (cannot combine with reviewOf).",
		}),
	),
	findingRef: Type.Optional(
		Type.String({
			description: 'Optional (requires followUpOf): short finding label (e.g. "#1", "P1-auth") tying this follow-up fix task to a specific finding for [FOLLOW-UP TRACKING] trees.',
		}),
	),
	closeSource: Type.Optional(
		Type.Boolean({
			description: "Optional (requires followUpOf): when true, automatically closes the source task as done right after dispatch if it is still open in pending_review without an unmerged worktree.",
		}),
	),
	dependsOn: Type.Optional(
		Type.Array(dependencyItemSchema, {
			description: 'Optional: upstream execution dependencies — task stays queued (no worktree created yet) until every { taskId, condition } gate is satisfied, then auto-activates off the fresh branch HEAD. Cannot be combined with reviewOf.',
		}),
	),
	acceptance: Type.Optional(
		Type.Object(acceptanceSpecSchema.properties, {
			description: "Optional: post-delivery automated acceptance pipeline — after deliver, runs checks in the frozen worktree, evaluates review exemption or auto-dispatches a reviewer, and delivers one decision-ready [ACCEPT] card with Diff, checks, Review, and Drift. Cannot be combined with reviewOf.",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "Optional: read-only reference pointers (entry files, file:line or worktree paths; never triggers write-overlap warnings)" })),
	writeScope: Type.Optional(
		Type.Array(writeScopeEntrySchema, {
			description: 'Optional: expected repository write scope: plain strings (paths, dir prefixes like "src/team/", or globs) OR structured items ({ file: ".gitignore" }, { dir: ".github" }, or { path: "src/foo.ts", symbols: ["Class.method"] }). Disjoint symbols on the same file emit an info note instead of an overlap warning; blocks member edits outside declared paths (mutually exclusive with readOnly: true)',
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "Optional: only facts the recipient does not know yet (leave empty for anything already in [BOARD]/[FACTS] or in that member's conversation history)",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional: forbidden areas and boundary conditions to hold (short item list); leave empty for simple tasks",
		}),
	),
	verify: Type.Optional(Type.String({ description: "Optional: acceptance command or criterion; leave empty for pure lookups/summaries" })),
	isolate: Type.Optional(
		Type.Boolean({ description: "Optional: isolate parallel writes (true forces a dedicated git worktree for write tasks; mutually exclusive with readOnly: true)" }),
	),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "Optional: read-only analysis task (true skips sub-department/parallel worktree isolation and the main write lock; at runtime only repo reads and writes under .pi/steward/tmp/ are allowed; mutually exclusive with isolate: true)",
		}),
	),
	independent: Type.Optional(
		Type.Boolean({
			description: "Optional (explorer only): clean-room independent acceptance mode — forces readOnly: true, forbids reviewOf/followUpOf/isolate/writeScope/acceptance/contextMode:\"continue\", and auto-injects the root task's original requirement & acceptance criteria without prior review verdicts, [BOARD], or [FACTS].",
		}),
	),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description:
				'Optional: context strategy for this task ("continue" keeps session history, "fresh" resets onto a clean root branch before starting, "distilled" keeps distilled project knowledge on a clean root branch). Defaults to role policy (explorer="distilled", others="continue").',
		}),
	),
	tasks: Type.Optional(
		Type.Array(taskItemSchema, {
			minItems: 1,
			description: "[batch mode] Dispatch several tasks in one call (mutually exclusive with top-level target/goal). Items run sequentially so same-batch file-boundary overlaps are caught; a failing item does not block valid siblings.",
		}),
	),
});

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			"Create one or several tasks (pass target+goal for one, or tasks: [...] for a batch) for your direct subordinates in this department (including managers of direct sub-departments, plus vacant sub-department staff while acting down) or peer members (direct reports of the same parent and sibling managers); new taskId(s) are written into recipients' [TASKS]. Never assign to boss, nor across branches to ordinary members of other departments.",
		promptSnippet: "Assign one or several (tasks: [...]) task contracts to direct subordinates or peer members of this department.",
		parameters,
		async execute(_id, params) {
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
				params.contextMode !== undefined;

			if (params.tasks !== undefined) {
				if (hasSingleFields) {
					return refused("create_task cannot combine tasks with top-level target/goal/task fields; put every field inside tasks[] or omit tasks for a single task.");
				}
				if (params.tasks.length === 0) {
					return refused("create_task tasks must be a non-empty array.");
				}
				const items: DelegateTaskItem[] = params.tasks.map((item) => ({
					...(item.key?.trim() ? { key: item.key.trim() } : {}),
					target: item.target.trim(),
					task: item.goal ?? "",
					...(item.goal !== undefined ? { goal: item.goal } : {}),
					...(item.title !== undefined ? { title: item.title } : {}),
					...(item.parentTaskId?.trim() ? { parentTaskId: item.parentTaskId.trim() } : {}),
					...(item.reviewOf?.trim() ? { reviewOf: item.reviewOf.trim() } : {}),
					...(item.followUpOf?.trim() ? { followUpOf: item.followUpOf.trim() } : {}),
					...(item.findingRef?.trim() ? { findingRef: item.findingRef.trim() } : {}),
					...(item.closeSource ? { closeSource: true } : {}),
					...(item.dependsOn?.length ? { dependsOn: item.dependsOn } : {}),
					...(item.acceptance ? { acceptance: item.acceptance } : {}),
					...(item.files ? { files: item.files } : {}),
					...(item.writeScope ? { writeScope: item.writeScope } : {}),
					...(item.context ? { context: item.context } : {}),
					...(item.boundaries ? { boundaries: item.boundaries } : {}),
					...(item.verify ? { verify: item.verify } : {}),
					...(item.isolate ? { isolate: true } : {}),
					...(item.readOnly ? { readOnly: true } : {}),
					...(item.independent ? { independent: true } : {}),
					...(item.contextMode ? { contextMode: item.contextMode } : {}),
				}));
				const requestId = nextRequestId("create_task");
				const targetSummary = items.map((i) => i.target).join(", ");
				return dispatchMemberRequest(
					{
						kind: "delegate",
						requestId,
						generation,
						target: "",
						task: "",
						tasks: items,
					},
					emit,
					callHost,
					{
						disconnectedText: "The front-end did not pick up this create_task batch (connection closed); try again when it is back.",
						submittedText: `Submitted to the front-end (request ${requestId}): create ${items.length} task(s) (${targetSummary}). Results and taskIds will be sent back to your session.`,
						submittedDetails: { target: targetSummary },
					},
				);
			}

			if (!params.target?.trim() || (!params.goal?.trim() && !params.reviewOf?.trim() && !params.independent)) {
				return refused("create_task requires target and goal (or reviewOf, or independent: true, or a non-empty tasks array for batch dispatch).");
			}
			const target = params.target.trim();
			const requestId = nextRequestId("create_task");
			const goalText = params.goal ?? "";
			return dispatchMemberRequest(
				{
					kind: "delegate",
					requestId,
					generation,
					target,
					task: goalText,
					...(params.goal !== undefined ? { goal: params.goal } : {}),
					...(params.title !== undefined ? { title: params.title } : {}),
					...(params.parentTaskId?.trim() ? { parentTaskId: params.parentTaskId.trim() } : {}),
					...(params.reviewOf?.trim() ? { reviewOf: params.reviewOf.trim() } : {}),
					...(params.followUpOf?.trim() ? { followUpOf: params.followUpOf.trim() } : {}),
					...(params.findingRef?.trim() ? { findingRef: params.findingRef.trim() } : {}),
					...(params.closeSource ? { closeSource: true } : {}),
					...(params.dependsOn?.length ? { dependsOn: params.dependsOn } : {}),
					...(params.acceptance ? { acceptance: params.acceptance } : {}),
					...(params.files ? { files: params.files } : {}),
					...(params.writeScope ? { writeScope: params.writeScope } : {}),
					...(params.context ? { context: params.context } : {}),
					...(params.boundaries ? { boundaries: params.boundaries } : {}),
					...(params.verify ? { verify: params.verify } : {}),
					...(params.isolate ? { isolate: true } : {}),
					...(params.readOnly ? { readOnly: true } : {}),
					...(params.independent ? { independent: true } : {}),
					...(params.contextMode ? { contextMode: params.contextMode } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this create_task (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): create a task for ${target}. The acceptance result and taskId will be sent back to your session.`,
					submittedDetails: { target },
				},
			);
		},
	});
}
