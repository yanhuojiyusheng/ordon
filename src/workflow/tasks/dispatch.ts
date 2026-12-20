import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { assertSafeName, MemberPathEscapeError, reportFile, sessionFile, taskBodyFile } from "../../project/paths.js";
import { resolveMemberModelConfig } from "../../rack/model-spec.js";
import { parseContextModeStrict, type ContextMode } from "../../rack/rack-protocol.js";
import { authorize, checkBossDirectCommandGate, isSuperiorOf, locate, verifyActorGeneration } from "../../team/authz.js";
import { actingSuperiorOfDepartment } from "../../team/department.js";
import type { Member } from "../../team/types.js";
import { normalizeTaskAcceptanceStrict, type TaskAcceptanceSpec } from "../acceptance.js";
import {
	extractTaskGoal,
	findWriteScopeOverlaps,
	normalizeFindingRef,
	normalizeTaskTitle,
	normalizeWriteScopeList,
	normalizeWriteScopeStrict,
	toStoredBrief,
	writeScopeEntryPath,
	type ActiveWriteScope,
	type TaskBrief,
	type WriteScopeEntry,
	type WriteScopeOverlap,
} from "../brief.js";
import { MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "../inject.js";
import {
	evaluateDispatchContextHint,
	extractModulesFromPaths,
	inspectMemberSessionContext,
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	recordManagerDepartmentOutcome,
} from "../member-profile.js";
import { makeTaskId } from "../report.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type QueuedTask,
	type RuntimeHost,
	type TalkResult,
} from "../runtime-types.js";
import {
	detectDependencyCycle,
	evaluateTaskDependencies,
	formatDependencySummary,
	hasMergedDependencyOn,
	normalizeTaskDependenciesStrict,
	type DependencyUpstreamHistoryView,
	type TaskDependency,
	type TaskDispatchSpec,
} from "../task-deps.js";
import { readTaskHistoryAll } from "../task-history.js";
import { clearTaskRun, isTaskReportSettled, lockTaskSession, readTasks, type StoredTask } from "../task-journal.js";
import { toRunSnapshot } from "../task-store.js";
import { isDepartmentWorktree, isScratchWorktree } from "../worktree.js";
import type { MutateAssignedTasksFn } from "./shared.js";

export interface DispatchInsertOptions {
	taskId?: string;
	assigner?: string;
	sender?: string;
	title?: string;
	parentTaskId?: string;
	reviewOf?: string;
	reviewOfVersion?: number;
	followUpOf?: string;
	findingRef?: string;
	dependsOn?: TaskDependency[];
	acceptance?: TaskAcceptanceSpec;
	isolate?: boolean;
	readOnly?: boolean;
	independent?: boolean;
	contextMode?: ContextMode;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	brief?: TaskBrief;
	/** Originating pool name when this task was claimed from a homogeneous `MemberPool`. */
	pool?: string;
	/** Optional parent live workflow id. */
	workflowId?: string;
	/** Optional node id within `workflowId`. */
	workflowNodeId?: string;
	/** Optional node kind (`"work"` | `"gate"` | `"eval"`) within `workflowId`. */
	workflowNodeKind?: "work" | "gate" | "eval";
	/** Caller session generation (member RPC): re-checked against the roster read inside the ledger write. */
	actorGeneration?: number;
}

export interface DispatchHooks {
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	buildDependencyHistoryMap(): Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string; assignerDepartment?: string }>;
	queueTask(
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
		options?: { requireExistingRow?: boolean },
	): Promise<void>;
}

export function resolveTaskLineageForHost(
	host: RuntimeHost,
	taskId: string,
	assignerId: string,
	isUserDirect: boolean,
	explicitParentId: string | undefined,
	tasks: ReadonlyMap<string, AssignedTaskRecord>,
): { parentTaskId?: string; rootTaskId: string } {
	let cachedHistory: Map<string, { taskId: string; target: string; parentTaskId?: string; rootTaskId?: string }> | undefined;
	const lookup = (id: string): { taskId: string; target: string; parentTaskId?: string; rootTaskId?: string } | undefined => {
		const live = tasks.get(id);
		if (live) return live;
		if (!cachedHistory) {
			// Attaching/deriving an old parent ticket must read the full history: the default 200-entry window would misjudge a legitimate old parent chain as "parent task not found".
			cachedHistory = new Map(readTaskHistoryAll(host.paths).map((h) => [h.taskId, h]));
		}
		return cachedHistory.get(id);
	};

	let parentId: string | undefined;
	const rawExplicit = explicitParentId?.trim();
	if (rawExplicit) {
		if (rawExplicit === taskId) throw new Error("a task cannot be its own parent");
		const found = lookup(rawExplicit);
		if (!found) throw new Error(`Parent task not found: ${rawExplicit}`);
		if (assignerId !== "boss" && found.target !== assignerId) {
			throw new Error(`The given parent task ${rawExplicit} is not one of your tasks, so a child task cannot be attached to it`);
		}
		parentId = found.taskId;
	} else if (!isUserDirect) {
		const candidates = [...tasks.values()].filter(
			(rec) => rec.target === assignerId && (rec.state === "active" || rec.state === "queued"),
		);
		// Active takes precedence over queued; a silent attach is only allowed when there is a single candidate. Multiple candidates make the real intent undecidable,
		// so the caller must specify parentTaskId explicitly, preventing "silently pick the newest" from attaching a child to the wrong parent.
		const activeCandidates = candidates.filter((rec) => rec.state === "active");
		const queuedCandidates = candidates.filter((rec) => rec.state === "queued");
		const pool = activeCandidates.length > 0 ? activeCandidates : queuedCandidates;
		if (pool.length > 1) {
			const stateLabel = activeCandidates.length > 0 ? "active" : "queued";
			throw new Error(
				`Found multiple ${stateLabel} parent tasks (${pool.map((rec) => rec.taskId).join(", ")}); parentTaskId must be specified explicitly to attach a child task.`,
			);
		}
		parentId = pool[0]?.taskId;
	}

	if (!parentId) return { rootTaskId: taskId };

	let rootId = parentId;
	const visited = new Set<string>([taskId]);
	let cursor: string | undefined = parentId;
	while (cursor && !visited.has(cursor)) {
		visited.add(cursor);
		const node = lookup(cursor);
		if (!node) {
			rootId = cursor;
			break;
		}
		if (node.rootTaskId) {
			rootId = node.rootTaskId;
			break;
		}
		rootId = node.taskId;
		cursor = node.parentTaskId;
	}
	return { parentTaskId: parentId, rootTaskId: rootId };
}

/**
 * Resolve where a dispatched task's report file goes. An unsafe member directory (escaping `members/` through an outside
 * symlink) degrades the same way a read does: dispatch must not fail, and the report falls back to the team-level
 * deliverables path instead of ever writing outside the team's storage.
 */
function dispatchReportPath(host: RuntimeHost, target: string, taskId: string, member: Member | undefined): string {
	try {
		return reportFile(host.paths, taskId, target, member?.generation ?? 1, member?.sessionFile);
	} catch (error) {
		if (!(error instanceof MemberPathEscapeError)) throw error;
		host.onWarning(
			`member "${target}" directory resolves outside the members root; task ${taskId} falls back to the team-level deliverables path`,
		);
		return reportFile(host.paths, taskId);
	}
}

/** Refuse dispatching an independent reviewer to a live unfrozen isolated task worktree before the author calls `deliver`. */
function assertNoUnfrozenWorktreeReview(
	host: RuntimeHost,
	reloadAssignedTasks: (force?: boolean) => void,
	taskText: string,
	parentTaskId?: string,
): void {
	if (!taskText) return;
	reloadAssignedTasks();
	const cleanParent = parentTaskId?.trim();
	for (const wt of host.worktreeList()) {
		if (isDepartmentWorktree(wt) || isScratchWorktree(wt)) continue;
		if (cleanParent && wt.taskId === cleanParent) continue;
		const rec = host.assignedTasks.get(wt.taskId);
		if (!rec || rec.state === "pending_review" || rec.reportedDone === true) continue;
		const referencesLiveWorktree =
			(wt.path && taskText.includes(wt.path)) ||
			(wt.branch && taskText.includes(wt.branch)) ||
			taskText.includes(`worktrees/${wt.taskId}`);
		if (referencesLiveWorktree) {
			throw new Error(
				`Refused: task ${wt.taskId} (${rec.target}) is still ${rec.state} and has not called deliver yet — wait for deliver to freeze its worktree before dispatching an independent reviewer.`,
			);
		}
	}
}

function isOverlapMemberVisible(host: RuntimeHost, actor: string, target: string): boolean {
	if (target === actor) return true;
	if (actor === "boss") {
		return !checkBossDirectCommandGate(host.team, target, "create_task");
	}
	return authorize(host.team, { from: actor, action: "talk", target }).ok;
}

export function collectWriteScopeOverlapWarningsForHost(
	host: RuntimeHost,
	actor: string,
	target: string,
	incomingWriteScope: readonly WriteScopeEntry[] | undefined,
	options: {
		excludeTaskId?: string;
		readOnly?: boolean;
		dependsOn?: readonly TaskDependency[];
		tasks?: ReadonlyMap<string, AssignedTaskRecord>;
	} = {},
): { warnings: string[]; parallelNotes: string[] } {
	if (options.readOnly === true || target === "boss" || !host.isWriteTask(target)) {
		return { warnings: [], parallelNotes: [] };
	}
	const incoming = normalizeWriteScopeList(incomingWriteScope);
	if (incoming.length === 0) return { warnings: [], parallelNotes: [] };
	const tasks = options.tasks ?? host.assignedTasks;
	const activeScopes: ActiveWriteScope[] = [];
	const seenTaskIds = new Set<string>();
	for (const rec of tasks.values()) {
		seenTaskIds.add(rec.taskId);
		if (rec.taskId === options.excludeTaskId) continue;
		// A task explicitly serialized behind `rec` via `merged` cannot run concurrently with `rec`.
		if (hasMergedDependencyOn(options.dependsOn, rec.taskId)) continue;
		if (options.excludeTaskId && rec.waitingDependency && hasMergedDependencyOn(rec.dependsOn, options.excludeTaskId)) continue;
		if (rec.target === "boss" || rec.readOnly === true || !host.isWriteTask(rec.target)) continue;
		const member = host.team.members[rec.target];
		const department = member?.department || rec.assignerDepartment || undefined;
		if (rec.state === "active" || rec.state === "queued") {
			const declared = normalizeWriteScopeList(
				rec.brief?.writeScope ?? rec.run?.writeScope ?? host.pending.get(rec.taskId)?.writeScope,
			);
			if (declared.length === 0) continue;
			activeScopes.push({
				taskId: rec.taskId,
				target: rec.target,
				codename: host.codenameOf(rec.target),
				...(department ? { department } : {}),
				state: rec.state,
				writeScope: declared,
			});
		} else if (rec.state === "pending_review") {
			const wt = host.worktreeOf(rec.taskId);
			if (!wt || isDepartmentWorktree(wt)) continue;
			const declared = normalizeWriteScopeList(rec.brief?.writeScope);
			const touched = rec.deliverableTouchedFiles ?? [];
			if (declared.length === 0 && touched.length === 0) continue;
			activeScopes.push({
				taskId: rec.taskId,
				target: rec.target,
				codename: host.codenameOf(rec.target),
				...(department ? { department } : {}),
				state: "pending_review",
				unmergedWorktree: true,
				writeScope: declared,
				...(touched.length > 0 ? { touchedFiles: touched } : {}),
			});
		}
	}
	for (const [taskId, task] of host.pending.entries()) {
		if (seenTaskIds.has(taskId) || taskId === options.excludeTaskId) continue;
		if (task.target === "boss" || task.readOnly === true || !host.isWriteTask(task.target)) continue;
		const declared = normalizeWriteScopeList(task.writeScope);
		if (declared.length === 0) continue;
		const department = host.team.members[task.target]?.department || task.assignerDepartment || undefined;
		activeScopes.push({
			taskId,
			target: task.target,
			codename: host.codenameOf(task.target),
			...(department ? { department } : {}),
			state: "active",
			writeScope: declared,
		});
	}
	const warnings: string[] = [];
	const parallelNotes: string[] = [];
	// Directory-only overlaps (`writeScope: ["test/workflow/"]` shared across tasks, or a directory scope seeing
	// sibling touched files) are folded per directory into one compact line so hard file/symbol conflicts stay loud.
	const sharedDirEntries = new Map<string, { tasks: Set<string>; siblingFiles: Set<string> }>();
	const formatDirLabel = (dir: string): string => (dir.endsWith("/") ? dir : `${dir}/`);
	const foldDirectoryHits = (hits: readonly WriteScopeOverlap["hits"][number][]): string[] => {
		const byDir = new Map<string, Set<string>>();
		for (const hit of hits) {
			const dirKey = formatDirLabel(hit.incomingPattern);
			let files = byDir.get(dirKey);
			if (!files) {
				files = new Set<string>();
				byDir.set(dirKey, files);
			}
			if (hit.source === "touched") files.add(hit.otherPath);
		}
		return [...byDir.entries()].map(([dir, files]) =>
			files.size > 0
				? `(+${files.size} sibling file${files.size === 1 ? "" : "s"} in ${dir})`
				: `shared dir ${dir}`,
		);
	};

	for (const overlap of findWriteScopeOverlaps(incoming, activeScopes, target, { excludeTaskId: options.excludeTaskId })) {
		const ownerLabel = isOverlapMemberVisible(host, actor, overlap.target)
			? `${overlap.codename}(${overlap.target})`
			: overlap.department
				? `dept "${overlap.department}"`
				: "another branch";
		const stateLabel = overlap.unmergedWorktree ? "pending_review, unmerged worktree" : overlap.state;
		const extraHits = overlap.hits.length > 6 ? ` (+${overlap.hits.length - 6} more)` : "";
		if (overlap.severity === "disjoint_symbols") {
			const hitSummary = overlap.hits
				.slice(0, 6)
				.map((h) => {
					const pathPart = h.incomingPattern === h.otherPath ? h.otherPath : `${h.incomingPattern} <-> ${h.otherPath}`;
					const otherSyms = h.otherSymbols?.length ? `other [${h.otherSymbols.join(", ")}]` : "";
					const inSyms = h.incomingSymbols?.length ? `incoming [${h.incomingSymbols.join(", ")}]` : "";
					const symDetail = [otherSyms, inSyms].filter(Boolean).join(" vs ");
					return symDetail ? `${pathPart} (${symDetail})` : pathPart;
				})
				.join(", ");
			parallelNotes.push(`${overlap.taskId} (${ownerLabel} · ${stateLabel}) -> ${hitSummary}${extraHits}`);
			continue;
		}
		if (overlap.severity === "directory_overlap") {
			for (const hit of overlap.hits) {
				if (hit.relation !== "directory_overlap") continue;
				const dirKey = formatDirLabel(hit.incomingPattern);
				let bucket = sharedDirEntries.get(dirKey);
				if (!bucket) {
					bucket = { tasks: new Set<string>(), siblingFiles: new Set<string>() };
					sharedDirEntries.set(dirKey, bucket);
				}
				bucket.tasks.add(`${overlap.taskId} (${ownerLabel} · ${stateLabel})`);
				if (hit.source === "touched") bucket.siblingFiles.add(hit.otherPath);
			}
			continue;
		}
		const hardHits = overlap.hits.filter((h) => h.relation !== "directory_overlap");
		const dirHits = overlap.hits.filter((h) => h.relation === "directory_overlap");
		const orderedHits = [...hardHits].sort((a, b) =>
			a.relation === b.relation ? 0 : a.relation === "conflict" ? -1 : 1,
		);
		const hardExtra = orderedHits.length > 6 ? ` (+${orderedHits.length - 6} more)` : "";
		const hitSummary = orderedHits
			.slice(0, 6)
			.map((h) => {
				const pathPart = h.incomingPattern === h.otherPath ? h.otherPath : `${h.incomingPattern} <-> ${h.otherPath}`;
				if (h.relation === "disjoint_symbols") {
					return `${pathPart} (disjoint symbols: [${h.otherSymbols?.join(", ") ?? ""}] vs [${h.incomingSymbols?.join(", ") ?? ""}])`;
				}
				if (h.sharedSymbols?.length) {
					return `${pathPart} [symbol: ${h.sharedSymbols.join(", ")}]`;
				}
				if (h.otherSymbols?.length || h.incomingSymbols?.length) {
					const side = h.otherSymbols?.length
						? `other [${h.otherSymbols.join(", ")}]`
						: `incoming [${h.incomingSymbols!.join(", ")}]`;
					return `${pathPart} (${side} vs whole file)`;
				}
				return pathPart;
			})
			.join(", ");
		const dirSuffix = dirHits.length > 0 ? ` ${foldDirectoryHits(dirHits).join(", ")}` : "";
		warnings.push(`${overlap.taskId} (${ownerLabel} · ${stateLabel}) -> ${hitSummary}${hardExtra}${dirSuffix}`);
	}
	for (const [dir, bucket] of sharedDirEntries) {
		const taskList = [...bucket.tasks];
		const taskLabel =
			taskList.length <= 2
				? taskList.join(", ")
				: `${taskList.slice(0, 2).join(", ")} +${taskList.length - 2} more`;
		const siblingNote =
			bucket.siblingFiles.size > 0
				? `; +${bucket.siblingFiles.size} sibling file${bucket.siblingFiles.size === 1 ? "" : "s"} in ${dir}`
				: "";
		warnings.push(`shared dir ${dir} (${taskLabel}${siblingNote})`);
	}
	return { warnings, parallelNotes };
}

export function newPendingTaskForHost(
	host: RuntimeHost,
	target: string,
	text: string,
	assigner?: string,
	sender?: string,
	isolate?: boolean,
	files?: string[],
	readOnly?: boolean,
	writeScope?: WriteScopeEntry[],
): QueuedTask {
	const member = assigner ? host.team.members[assigner] : undefined;
	const cleanFiles = files?.map((f) => f.trim()).filter(Boolean);
	const cleanWriteScope = normalizeWriteScopeList(writeScope);
	return {
		target,
		text,
		assigner,
		assignerGeneration: member?.generation,
		assignerDepartment: member?.department,
		...(isolate ? { isolate: true } : {}),
		...(readOnly ? { readOnly: true } : {}),
		...(cleanFiles?.length ? { files: cleanFiles } : {}),
		...(cleanWriteScope.length > 0 ? { writeScope: cleanWriteScope } : {}),
		sender: sender ?? (member?.codename || assigner || "boss"),
		generation: host.team.members[target]?.generation ?? 1,
		acceptedAt: Date.now(),
		cancellation: new AbortController(),
	};
}

/**
 * Drop this item's in-memory placeholder (pending / concurrentTasks), only its own copy, never the member's queue.
 *
 * `cancellation` is a **field owned by the pending-to-enqueue object** (one per `newPendingTask`), and abort only affects the instance passed in;
 * a pending rebuilt later for the same taskId is another instance with another signal and is not hit by mistake. The pending/concurrent delete
 * still checks identity against `=== pending`: a registration for the same id rebuilt elsewhere must not be swept away by this wrap-up.
 */
export function releaseQueueSlotForHost(host: RuntimeHost, taskId: string, pending: QueuedTask): void {
	if (host.pending.get(taskId) === pending) {
		host.pending.delete(taskId);
		host.concurrentTasks.delete(taskId);
	}
	pending.cancellation.abort();
}

/**
 * Register one dispatch synchronously: validate + (persist to tasks.json) + record in pending.
 *
 * **Synchronous** is a hard requirement: on a validation refusal the exception must be thrown to the caller in place. Written as async it would turn the throw into
 * a rejection, and once the caller fire-and-forgets it nobody ever sees it — that is exactly where "fake success" comes from.
 * `resume: true` is for the recovery path: that ticket's `tasks.json` snapshot is already on disk (it is what woke us
 * up), so the snapshot is not rewritten and the ticket is not blocked as "already exists" or "there is still a paused task" — the caller
 * has already filtered duplicates and session ownership upstream. A re-registration only placeholds; on failure it is thrown to the recovery path as usual and counted per item.
 */
export function registerTaskForHost(
	host: RuntimeHost,
	mutateAssignedTasks: MutateAssignedTasksFn,
	taskId: string,
	pending: QueuedTask,
	options?: { resume?: boolean },
): void {
	const { sessionId } = host.options;
	// The recovery path (`resume`) skips the rewrite and the validation: the snapshot is already on disk, and what the duplicate/paused checks would block is this ticket itself.
	if (!options?.resume) {
		const verify = (tasks: readonly StoredTask[]) => {
			if (tasks.some((task) => task.taskId === taskId)) throw new Error(`Task ${taskId} already exists`);
			if (host.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} still has a paused task; go back to the original Pi session and say "continue".`);
		};
		if (sessionId) {
			host.releaseTaskSession ??= lockTaskSession(host.paths, sessionId);
			mutateAssignedTasks((ledger, markDirty) => {
				const activeRuns: StoredTask[] = [];
				for (const rec of ledger.values()) {
					if (!rec.run?.sessionId) continue;
					const st: StoredTask = {
						taskId: rec.taskId,
						target: rec.target,
						text: rec.text,
						assigner: rec.assigner === "boss" ? undefined : rec.assigner,
						assignerDepartment: rec.assignerDepartment,
						assignerGeneration: rec.assignerGeneration,
						isolate: rec.run.isolate,
						files: rec.run.files,
						sessionId: rec.run.sessionId,
						sender: rec.run.sender,
						generation: rec.run.generation ?? rec.generation ?? 1,
						acceptedAt: rec.run.acceptedAt,
						started: rec.run.started,
						reworkPrompt: rec.run.reworkPrompt,
						reworkWorktree: rec.run.reworkWorktree,
						priorReportKey: rec.run.priorReportKey,
					};
					const stReportPath =
						rec.reportPath ??
						reportFile(
							host.paths,
							rec.taskId,
							rec.target,
							rec.generation,
							host.team.members[rec.target]?.sessionFile,
						);
					if (!isTaskReportSettled(host.paths, { ...st, reportPath: stReportPath })) activeRuns.push(st);
				}
				verify(activeRuns);
				const assigner = pending.assigner ?? "boss";
				const assignerMember = pending.assigner ? host.team.members[pending.assigner] : undefined;
				const assignerLabel = pending.sender === "user" && !pending.assigner
					? "you"
					: assigner === "boss"
						? "boss"
						: host.codenameOf(assigner);
				const existing = ledger.get(taskId);
				if (existing) {
					existing.generation = pending.generation;
					existing.run = toRunSnapshot(pending, sessionId);
				} else {
					ledger.set(taskId, {
						taskId,
						target: pending.target,
						assigner,
						assignerLabel,
						...(assignerMember?.department !== undefined ? { assignerDepartment: assignerMember.department } : {}),
						...(assignerMember?.generation !== undefined ? { assignerGeneration: assignerMember.generation } : {}),
						text: pending.text,
						state: "active",
						reportPath: reportFile(
							host.paths,
							taskId,
							pending.target,
							pending.generation,
							host.team.members[pending.target]?.sessionFile,
						),
						createdAt: Date.now(),
						generation: pending.generation,
						run: toRunSnapshot(pending, sessionId),
					});
				}
				markDirty();
			}, { strict: true });
		} else {
			verify(readTasks(host.paths));
		}
	}
	host.pending.set(taskId, pending);
}

export function rollbackRegistrationForHost(
	host: RuntimeHost,
	mutateAssignedTasks: MutateAssignedTasksFn,
	taskId: string,
	pending: QueuedTask,
	taskFilePath: string | undefined,
	options?: { resume?: boolean },
): void {
	releaseQueueSlotForHost(host, taskId, pending);
	if (host.options.sessionId && !options?.resume) {
		try {
			mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (!rec) return;
				if (rec.reportedDone || rec.state === "pending_review") {
					if (rec.run) {
						clearTaskRun(rec);
						markDirty();
					}
				} else {
					tasks.delete(taskId);
					markDirty();
				}
			}, { strict: true });
		} catch {
			// The registration already failed, so a cleanup failure must not mask the original error.
		}
	}
	if (taskFilePath) {
		try {
			rmSync(taskFilePath, { force: true });
		} catch {
			// Same as above: a body-cleanup failure does not mask the original error.
		}
	}
}

/** Pre-insert subject acceptance snapshot undone when the linked review-task insertion is rolled back. */
export interface ReviewPreLinkRollback {
	subjectTaskId: string;
	stage: "verifying" | "waiting_reviewer";
	reviewer?: string;
	updatedAt: number;
	reviewStartedAt?: number;
	reviewFinishedAt?: number;
}

/**
 * Rollback when a whole dispatch fails: pending / the tasks.json snapshot / the oversized-body file / the ledger row.
 *
 * The ledger row is deleted only when it is **still exactly this registration** (`active`/`queued` and not `reportedDone`): a record the member already
 * legitimately submitted, or that another path advanced to `pending_review`, must not be erased because of one failed wrap-up.
 * The queue and `concurrentTasks` are not touched at all — every failure point sits before `queueTask` really enqueues, and dropping the queue tail here would
 * take the member's existing tail with it.
 */

export function rollbackInsertForHost(
	host: RuntimeHost,
	mutateAssignedTasks: MutateAssignedTasksFn,
	taskId: string,
	pending: QueuedTask,
	taskFilePath: string | undefined,
	assignedWritten: boolean,
	reviewPreLink?: ReviewPreLinkRollback,
): void {
	releaseQueueSlotForHost(host, taskId, pending);
	if (taskFilePath) {
		try {
			rmSync(taskFilePath, { force: true });
		} catch {
			// A body-cleanup failure does not mask the original error.
		}
	}
	if (!assignedWritten) return;
	const removeRow = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
		const rec = tasks.get(taskId);
		if (!rec || rec.reportedDone || rec.state === "pending_review") return;
		if (rec.reviewOf && reviewPreLink && rec.reviewOf.trim() === reviewPreLink.subjectTaskId) {
			// Undo the dispatch-time review pre-link with the exact pre-insert snapshot so the subject never gets stranded on a phantom review.
			const subject = tasks.get(reviewPreLink.subjectTaskId);
			const st = subject?.acceptanceState;
			if (subject && st && st.stage === "reviewing" && st.reviewTaskId === taskId) {
				const restored = { ...st };
				delete restored.reviewTaskId;
				if (reviewPreLink.reviewer !== undefined) restored.reviewer = reviewPreLink.reviewer;
				else delete restored.reviewer;
				restored.stage = reviewPreLink.stage;
				restored.updatedAt = reviewPreLink.updatedAt;
				subject.acceptanceState = restored;
				if (reviewPreLink.reviewStartedAt !== undefined) subject.reviewStartedAt = reviewPreLink.reviewStartedAt;
				else delete subject.reviewStartedAt;
				if (reviewPreLink.reviewFinishedAt !== undefined) subject.reviewFinishedAt = reviewPreLink.reviewFinishedAt;
				else delete subject.reviewFinishedAt;
			}
		}
		tasks.delete(taskId);
		markDirty();
	};
	try {
		// The rollback must be strict too: if that ledger row really was written to disk it must really be deleted, otherwise after a restart there is a
		// zombie row "rejected, yet still in the ledger".
		mutateAssignedTasks(removeRow, { strict: true });
	} catch {
		// Even the rollback write failed: fall back to non-strict, at least align this process's memory, and do not mask the original error.
		mutateAssignedTasks(removeRow);
	}
}

export type DependencyHistoryMap = Map<
	string,
	DependencyUpstreamHistoryView & { assigner: string; department: string; assignerDepartment?: string }
>;

export interface TaskDependencyLinkCheckInput {
	taskId: string;
	deps: readonly TaskDependency[];
	openTasks: ReadonlyMap<string, AssignedTaskRecord>;
	historyById: DependencyHistoryMap;
	assigner?: string;
	assignerDept?: string;
	team: RuntimeHost["team"];
	hasLiveWorktree: (id: string) => boolean;
}

/**
 * Validate `dependsOn` edges against the live ledger + history: self-dependency, unknown upstream, assigner scope,
 * cycle detection, and blocked-upstream refusal. Returns whether the edges are still waiting on unmet gates.
 * Shared by direct dispatch and the pool waiting-queue enqueue path so both enforce the exact same contract.
 */
export function validateTaskDependencyLinks(
	input: TaskDependencyLinkCheckInput,
): { waiting: boolean; unmet?: TaskDependency[] } {
	const { taskId, deps, openTasks, historyById, assigner, team } = input;
	for (const dep of deps) {
		if (dep.taskId === taskId) {
			throw new Error(`Refused: task ${taskId} cannot depend on itself.`);
		}
		const openUp = openTasks.get(dep.taskId);
		const histUp = openUp ? undefined : historyById.get(dep.taskId);
		if (!openUp && !histUp) {
			throw new Error(`Refused: dependsOn references unknown task "${dep.taskId}".`);
		}
		if (assigner && assigner !== "boss") {
			const upAssigner = openUp ? openUp.assigner : histUp!.assigner;
			const upDept = openUp ? (openUp.assignerDepartment ?? "") : (histUp!.assignerDepartment ?? "");
			const mgrDept = (input.assignerDept ?? "").trim();
			const inScope =
				upAssigner === assigner ||
				(Boolean(mgrDept) && upDept.trim() === mgrDept) ||
				(Boolean(upDept.trim()) && actingSuperiorOfDepartment(team, upDept.trim()) === assigner);
			if (!inScope) {
				throw new Error(`Refused: dependsOn task "${dep.taskId}" is outside your management scope.`);
			}
		}
	}
	const cycle = detectDependencyCycle(taskId, deps, openTasks);
	if (cycle) {
		throw new Error(`Refused: circular dependency detected (${cycle.join(" -> ")}).`);
	}
	const depEval = evaluateTaskDependencies(deps, {
		openTasks,
		historyById,
		hasLiveWorktree: input.hasLiveWorktree,
	});
	if (depEval.status === "blocked") {
		throw new Error(
			`Refused: dependency on ${depEval.block.upstreamTaskId} (${depEval.block.condition}) is already blocked (${depEval.block.reason}).`,
		);
	}
	if (depEval.status === "waiting") return { waiting: true, unmet: depEval.unmet };
	return { waiting: false };
}

export async function insertTaskForHost(
	host: RuntimeHost,
	hooks: DispatchHooks,
	targetRaw: string,
	text: string,
	opts: DispatchInsertOptions = {},
): Promise<TalkResult> {
	host.reload();
	if (!text.trim()) throw new Error("task body cannot be empty");
	if (opts.readOnly && opts.isolate) {
		throw new Error("create_task cannot set both readOnly: true and isolate: true (a read-only analysis task gets no isolated worktree; pick one).");
	}
	const incomingWriteScope = normalizeWriteScopeStrict(opts.writeScope ?? opts.brief?.writeScope);
	if (opts.readOnly && incomingWriteScope.length > 0) {
		throw new Error("create_task cannot set both readOnly: true and writeScope (a read-only task cannot edit repository files; omit writeScope or drop readOnly).");
	}
	const normalizedDeps = normalizeTaskDependenciesStrict(opts.dependsOn ?? opts.brief?.dependsOn);
	const normalizedAcceptance = normalizeTaskAcceptanceStrict(opts.acceptance ?? opts.brief?.acceptance);
	const checkedContextMode = parseContextModeStrict(opts.contextMode);
	if (!checkedContextMode.ok) {
		throw new Error(checkedContextMode.message);
	}
	const explicitContextMode = checkedContextMode.mode;
	if (opts.reviewOf && normalizedAcceptance) {
		throw new Error("create_task cannot combine reviewOf with acceptance (review tasks auto-close on deliver).");
	}
	// Persisted from the same source as the displayed body: a local update only changes this one field and no longer reverse-parses the body.
	const storedBrief = toStoredBrief(opts.brief);
	const normTitle = normalizeTaskTitle(opts.title ?? opts.brief?.title);
	const explicitParentId = (opts.parentTaskId ?? opts.brief?.parentTaskId)?.trim() || undefined;
	const trimmedTarget = targetRaw.trim();
	const isSelfBoss = ["boss", "self", "me"].includes(trimmedTarget.toLowerCase());
	if (isSelfBoss) {
		if (normalizedDeps?.length) {
			throw new Error("create_task cannot set dependsOn when creating a boss root task.");
		}
		if (normalizedAcceptance) {
			throw new Error("create_task cannot set acceptance when creating a boss root task.");
		}
		if (opts.assigner && opts.assigner !== "boss") {
			throw new Error("Refused: tasks cannot be created for boss; use report to brief a superior");
		}
		const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
		const reportPath = reportFile(host.paths, taskId);
		if (host.assignedTasks.has(taskId) || existsSync(reportPath)) {
			throw new Error(`Task ${taskId} already exists`);
		}
		let taskFile: string | undefined;
		if (text.length > MEMBER_TASK_MAX_CHARS) {
			try {
				const bodyPath = taskBodyFile(host.paths, taskId);
				mkdirSync(dirname(bodyPath), { recursive: true });
				writeFileSync(bodyPath, text, "utf8");
				taskFile = bodyPath;
			} catch {
				// A failed persist does not block ticket creation.
			}
		}
		hooks.mutateAssignedTasks((tasks, markDirty) => {
			if (tasks.has(taskId)) throw new Error(`Task ${taskId} already exists`);
			tasks.set(taskId, {
				taskId,
				target: "boss",
				assigner: "user",
				assignerLabel: "user",
				...(normTitle ? { title: normTitle } : {}),
				rootTaskId: taskId,
				text,
				...(storedBrief ? { brief: storedBrief } : {}),
				...(opts.readOnly ? { readOnly: true } : {}),
				...(opts.independent ? { independent: true } : {}),
				...(taskFile ? { taskFile } : {}),
				state: "active",
				stateRevision: 1,
				reportPath,
				createdAt: Date.now(),
			});
			markDirty();
		}, { strict: true });
		const pureGoal = extractTaskGoal(text);
		host.planState.task = pureGoal;
		host.planState.finished = false;
		host.emitViz({
			kind: "message",
			from: "user",
			fromLabel: "you",
			to: "boss",
			toLabel: "boss",
			messageKind: "assign",
			taskId,
			summary: normTitle ?? pureGoal,
		});
		host.onChange();
		return {
			taskId,
			target: "boss",
			...(normTitle ? { title: normTitle } : {}),
			rootTaskId: taskId,
			reply: "",
			reportPath,
		};
	}

	const target = trimmedTarget;
	assertSafeName(target, "member name");
	if (!host.team.members[target]) {
		const known = Object.keys(host.team.members).join(", ") || "(none)";
		throw new Error(`unknown member "${target}"; team: ${known}`);
	}
	if (normalizedAcceptance?.reviewer) {
		const locatedReviewer = locate(host.team, normalizedAcceptance.reviewer);
		if (!locatedReviewer) {
			const known = Object.keys(host.team.members).join(", ") || "(none)";
			throw new Error(`unknown acceptance.reviewer "${normalizedAcceptance.reviewer}"; team: ${known}`);
		}
		if (locatedReviewer.name === target) {
			throw new Error(`Refused: acceptance.reviewer "${locatedReviewer.name}" cannot be the same member as task target "${target}" (no self-review).`);
		}
		const reviewerScope = authorize(host.team, {
			from: opts.assigner ?? "boss",
			action: "create_task",
			target: locatedReviewer.name,
		});
		if (!reviewerScope.ok) {
			throw new Error(reviewerScope.reason ?? `Refused: acceptance.reviewer "${locatedReviewer.name}" is outside your dispatch scope.`);
		}
		normalizedAcceptance.reviewer = locatedReviewer.name;
	}
	host.assertOpen(target);
	if (host.isPaused) {
		throw new Error("The team is paused; call resume (or /steward resume) before dispatching tasks.");
	}
	const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
	const targetMember = host.team.members[target];
	const reportPath = dispatchReportPath(host, target, taskId, targetMember);
	if (host.pending.has(taskId) || existsSync(reportPath) || (opts.taskId && host.worktreeOf(taskId))) {
		throw new Error(`Task ${taskId} already exists`);
	}
	if (targetMember?.role === "reviewer") {
		assertNoUnfrozenWorktreeReview(host, hooks.reloadAssignedTasks, text, opts.parentTaskId);
	}
	hooks.reloadAssignedTasks();
	const overlapActor = opts.assigner ?? "boss";
	const { warnings, parallelNotes } = collectWriteScopeOverlapWarningsForHost(host, overlapActor, target, incomingWriteScope, {
		readOnly: opts.readOnly,
		dependsOn: normalizedDeps,
	});
	const historyLookup = normalizedDeps?.length ? hooks.buildDependencyHistoryMap() : undefined;
	const isUserDirect = opts.sender === "user" && !opts.assigner;
	const fromId = isUserDirect ? "user" : (opts.assigner ?? "boss");
	const fromLabel = isUserDirect ? "you" : fromId === "boss" ? "boss" : host.codenameOf(fromId);
	const assignerMember = opts.assigner ? host.team.members[opts.assigner] : undefined;

	// First-round pre-check: only reads the on-disk ledger, constructs no pendingTask and writes nothing.
	if (host.hasPausedTask(target)) throw new Error(`${target} still has a paused task; go back to the original Pi session and say "continue".`);
	const needsContextReset = explicitContextMode === "fresh" || explicitContextMode === "distilled";
	const concurrentNonWrite = !needsContextReset && !host.isSerialTask(target) && host.taskQueues.has(target);
	const initialState: TaskLifecycleState =
		(needsContextReset || host.isSerialTask(target)) && host.taskQueues.has(target) ? "queued" : "active";
	const pendingTask = newPendingTaskForHost(
		host,
		target,
		text,
		opts.assigner,
		opts.sender,
		opts.isolate,
		opts.files,
		opts.readOnly,
		incomingWriteScope.length > 0 ? incomingWriteScope : undefined,
	);
	if (explicitContextMode) pendingTask.contextMode = explicitContextMode;

	let running: Promise<void> | undefined;
	let taskFile: string | undefined;
	let taskFilePath: string | undefined;
	let assignedWritten = false;
	let reviewPreLink: ReviewPreLinkRollback | undefined;
	let waitingDependency = false;
	let unmetDependencies: TaskDependency[] | undefined;
	let resolvedLineage: { parentTaskId?: string; rootTaskId: string } = { rootTaskId: taskId };
	const { sessionId } = host.options;
	if (sessionId) host.releaseTaskSession ??= lockTaskSession(host.paths, sessionId);
	try {
		hooks.mutateAssignedTasks((tasks, markDirty) => {
			const activeRuns: StoredTask[] = [];
			for (const rec of tasks.values()) {
				if (!rec.run?.sessionId) continue;
				const st: StoredTask = {
					taskId: rec.taskId,
					target: rec.target,
					text: rec.text,
					assigner: rec.assigner === "boss" ? undefined : rec.assigner,
					assignerDepartment: rec.assignerDepartment,
					assignerGeneration: rec.assignerGeneration,
					isolate: rec.run.isolate,
					...(rec.run.readOnly || rec.readOnly ? { readOnly: true } : {}),
					files: rec.run.files,
					...(rec.run.writeScope?.length ? { writeScope: rec.run.writeScope } : {}),
					sessionId: rec.run.sessionId,
					sender: rec.run.sender,
					generation: rec.run.generation ?? rec.generation ?? 1,
					acceptedAt: rec.run.acceptedAt,
					started: rec.run.started,
					reworkPrompt: rec.run.reworkPrompt,
					reworkWorktree: rec.run.reworkWorktree,
					priorReportKey: rec.run.priorReportKey,
				};
				if (!isTaskReportSettled(host.paths, st)) activeRuns.push(st);
			}
			// Same-name rehire guard: the roster is re-read inside the ledger write, so a dispatch composed by the previous generation cannot land.
			const liveActor = verifyActorGeneration(host.reload(), opts.assigner ?? "boss", opts.actorGeneration);
			if (!liveActor.ok) throw new Error(liveActor.reason ?? "create_task refused");
			if (activeRuns.some((task) => task.taskId === taskId)) throw new Error(`Task ${taskId} already exists`);
			if (host.hasPausedTask(pendingTask.target, activeRuns)) {
				throw new Error(`${pendingTask.target} still has a paused task; go back to the original Pi session and say "continue".`);
			}
			if (opts.reviewOf) {
				const liveSubject = tasks.get(opts.reviewOf);
				if (!liveSubject) {
					throw new Error(`Refused: reviewOf task "${opts.reviewOf}" is no longer open.`);
				}
				if (liveSubject.state !== "pending_review") {
					throw new Error(`Refused: reviewOf task "${opts.reviewOf}" is now ${liveSubject.state} (no longer pending_review).`);
				}
				// Pre-link the linked review task in the same ledger transaction as its insertion: the review may already
				// settle before `create_task` resolves (fast or failed reviewer turn), and that early settlement must match
				// its subject instead of being dropped while `stage` is still `verifying`/`waiting_reviewer`.
				const liveAcceptance = liveSubject.acceptanceState;
				if (
					liveAcceptance &&
					(liveAcceptance.stage === "verifying" || liveAcceptance.stage === "waiting_reviewer") &&
					liveAcceptance.forVersion === (liveSubject.deliverableVersion ?? 1)
				) {
					reviewPreLink = {
						subjectTaskId: liveSubject.taskId,
						stage: liveAcceptance.stage,
						...(liveAcceptance.reviewer !== undefined ? { reviewer: liveAcceptance.reviewer } : {}),
						updatedAt: liveAcceptance.updatedAt,
						...(liveSubject.reviewStartedAt !== undefined ? { reviewStartedAt: liveSubject.reviewStartedAt } : {}),
						...(liveSubject.reviewFinishedAt !== undefined ? { reviewFinishedAt: liveSubject.reviewFinishedAt } : {}),
					};
					liveSubject.acceptanceState = {
						...liveAcceptance,
						stage: "reviewing",
						reviewTaskId: taskId,
						reviewer: target,
						updatedAt: Date.now(),
					};
				}
				liveSubject.reviewStartedAt = Date.now();
				delete liveSubject.reviewFinishedAt;
			}
			if (normalizedDeps && normalizedDeps.length > 0) {
				const histMap = historyLookup ?? new Map();
				const depCheck = validateTaskDependencyLinks({
					taskId,
					deps: normalizedDeps,
					openTasks: tasks,
					historyById: histMap,
					...(opts.assigner !== undefined ? { assigner: opts.assigner } : {}),
					assignerDept: assignerMember?.department ?? "",
					team: host.team,
					hasLiveWorktree: (id) => Boolean(host.worktreeOf(id)),
				});
				if (depCheck.waiting) {
					waitingDependency = true;
					unmetDependencies = depCheck.unmet;
				}
			}
			resolvedLineage = resolveTaskLineageForHost(
				host,
				taskId,
				opts.assigner ?? "boss",
				isUserDirect,
				explicitParentId,
				tasks,
			);
			if (text.length > MEMBER_TASK_MAX_CHARS) {
				try {
					taskFilePath = taskBodyFile(host.paths, taskId);
					mkdirSync(dirname(taskFilePath), { recursive: true });
					writeFileSync(taskFilePath, text, "utf8");
					taskFile = taskFilePath;
				} catch {
					// A failed persist does not block dispatch.
				}
			}
			const dispatchSpec: TaskDispatchSpec | undefined = waitingDependency
				? {
						...(opts.isolate ? { isolate: true } : {}),
						...(opts.readOnly ? { readOnly: true } : {}),
						...(opts.independent ? { independent: true } : {}),
						...(explicitContextMode ? { contextMode: explicitContextMode } : {}),
						...(opts.files?.length ? { files: [...opts.files] } : {}),
						...(incomingWriteScope.length > 0 ? { writeScope: [...incomingWriteScope] } : {}),
						...(opts.sender ? { sender: opts.sender } : {}),
					}
				: undefined;
			tasks.set(taskId, {
				taskId,
				target,
				assigner: opts.assigner ?? "boss",
				assignerLabel: fromLabel,
				assignerDepartment: assignerMember?.department,
				assignerGeneration: assignerMember?.generation,
				...(normTitle ? { title: normTitle } : {}),
				...(resolvedLineage.parentTaskId ? { parentTaskId: resolvedLineage.parentTaskId } : {}),
				rootTaskId: resolvedLineage.rootTaskId,
				...(opts.reviewOf ? { reviewOf: opts.reviewOf } : {}),
				...(opts.pool ? { pool: opts.pool } : {}),
				...(opts.workflowId ? { workflowId: opts.workflowId } : {}),
				...(opts.workflowNodeId ? { workflowNodeId: opts.workflowNodeId } : {}),
				...(opts.workflowNodeKind ? { workflowNodeKind: opts.workflowNodeKind } : {}),
				...(opts.reviewOfVersion !== undefined ? { reviewOfVersion: opts.reviewOfVersion } : {}),
				...(opts.followUpOf ? { followUpOf: opts.followUpOf } : {}),
				...(normalizeFindingRef(opts.findingRef) ? { findingRef: normalizeFindingRef(opts.findingRef) } : {}),
				...(normalizedDeps ? { dependsOn: normalizedDeps } : {}),
				...(waitingDependency ? { waitingDependency: true } : {}),
				...(dispatchSpec && Object.keys(dispatchSpec).length > 0 ? { dispatchSpec } : {}),
				...(normalizedAcceptance ? { acceptance: normalizedAcceptance } : {}),
				text,
				...(storedBrief ? { brief: storedBrief } : {}),
				...(opts.readOnly ? { readOnly: true } : {}),
				...(opts.independent ? { independent: true } : {}),
				...(explicitContextMode ? { contextMode: explicitContextMode } : {}),
				...(taskFile ? { taskFile } : {}),
				state: waitingDependency ? "queued" : initialState,
				stateRevision: 1,
				reportPath,
				createdAt: Date.now(),
				generation: pendingTask.generation,
				...(!waitingDependency && sessionId ? { run: toRunSnapshot(pendingTask, sessionId) } : {}),
			});
			markDirty();
		}, { strict: true });
		assignedWritten = true;
		if (!waitingDependency) {
			host.pending.set(taskId, pendingTask);
			if (!concurrentNonWrite) {
				running = hooks.queueTask(taskId, pendingTask, reportPath);
				void running.catch(() => {});
			}
		}
	} catch (error) {
		rollbackInsertForHost(host, hooks.mutateAssignedTasks, taskId, pendingTask, taskFilePath, assignedWritten, reviewPreLink);
		throw error;
	}

	// Event publishing is the **last** side effect in the whole dispatch flow and must sit outside every try/catch:
	// the normal branch publishes only after `queueTask` really registered, the busy non-write branch only after a real delivery or a successful fallback queueing.
	// This way an exception from a UI observer only loses one viz event and does not roll back an already booked, already queued ticket as "failed";
	// conversely, a rejected or already rolled back dispatch never leaks an assign event.
	const announce = () =>
		host.emitViz({
			kind: "message",
			from: fromId,
			fromLabel,
			to: target,
			toLabel: host.codenameOf(target),
			messageKind: isUserDirect ? "user" : "assign",
			taskId,
			summary: text,
		});

	// The member is busy (non-write task): fall back to independent queueing. `queueTask`'s side effects all happen after enqueue, so when it throws synchronously
	// the queue tail has not been touched, and a failure only rolls back this registration — never `taskQueues.delete(target)` taking the existing tail with it.
	const queueFallback = () => {
		let queued: Promise<void>;
		try {
			queued = hooks.queueTask(taskId, pendingTask, reportPath);
		} catch (error) {
			rollbackInsertForHost(host, hooks.mutateAssignedTasks, taskId, pendingTask, taskFilePath, true, reviewPreLink);
			throw error;
		}
		void queued.catch(() => {});
		announce();
	};

	let contextHint: string | undefined;
	if (!host.closing && explicitContextMode !== "fresh" && explicitContextMode !== "distilled") {
		try {
			const targetMember = host.team.members[target];
			if (targetMember && targetMember.role !== "explorer") {
				const sPath =
					host.pool.sessionOf(target) ??
					sessionFile(host.paths, target, targetMember.generation ?? 1, targetMember.sessionFile);
				const sessionContext = inspectMemberSessionContext(sPath);
				if (sessionContext) {
					const storage = profileStorageOf(host.paths);
					const profStore = readMemberProfiles(storage.profilesPath, storage.historyPaths, {
						metricsPaths: storage.metricsPaths,
					});
					const prof = profStore.profiles[profileKey(target, targetMember.generation ?? 1)];
					const recentModules = prof?.recentTasks[0]?.modules;
					const incomingPaths = [
						...incomingWriteScope.map(writeScopeEntryPath).filter((p): p is string => Boolean(p)),
						...(opts.files ?? []),
					];
					const incomingModules = extractModulesFromPaths(incomingPaths);
					contextHint = evaluateDispatchContextHint({
						target: `${targetMember.codename}(${target})`,
						role: targetMember.role,
						explicitContextMode,
						sessionContext,
						recentModules,
						incomingModules,
					});
				}
			}
		} catch {
			// Best-effort advisory hint only.
		}
	}

	const talkResult: TalkResult = {
		taskId,
		target,
		...(normTitle ? { title: normTitle } : {}),
		...(resolvedLineage.parentTaskId ? { parentTaskId: resolvedLineage.parentTaskId } : {}),
		rootTaskId: resolvedLineage.rootTaskId,
		...(opts.reviewOf ? { reviewOf: opts.reviewOf } : {}),
		...(opts.reviewOfVersion !== undefined ? { reviewOfVersion: opts.reviewOfVersion } : {}),
		...(opts.followUpOf ? { followUpOf: opts.followUpOf } : {}),
		...(normalizeFindingRef(opts.findingRef) ? { findingRef: normalizeFindingRef(opts.findingRef) } : {}),
		...(normalizedDeps ? { dependsOn: normalizedDeps } : {}),
		...(waitingDependency ? { waitingDependency: true } : {}),
		...(unmetDependencies?.length ? { unmetDependencies } : {}),
		reply: "",
		reportPath,
		...(warnings.length ? { warnings } : {}),
		...(parallelNotes.length ? { parallelNotes } : {}),
		...(contextHint ? { contextHint } : {}),
	};

	// Record objective department manager ops (subordinate dispatch + post-merge regression on merged dept tasks).
	if (!host.closing) {
		try {
			if (fromId !== "boss" && fromId !== target) {
				const dispatchMgr = host.team.members[fromId];
				if (dispatchMgr && dispatchMgr.role === "manager") {
					recordManagerDepartmentOutcome(profileStorageOf(host.paths), {
						manager: dispatchMgr.name,
						generation: dispatchMgr.generation ?? 1,
						kind: "dispatch",
						taskId,
					});
				}
			}
			if (opts.followUpOf) {
				const srcHist = readTaskHistoryAll(host.paths).find((h) => h.taskId === opts.followUpOf);
				if (srcHist?.mergedAt && srcHist.assigner && srcHist.assigner !== "boss") {
					const srcMgr = host.team.members[srcHist.assigner];
					if (srcMgr && srcMgr.role === "manager") {
						recordManagerDepartmentOutcome(profileStorageOf(host.paths), {
							manager: srcMgr.name,
							generation: srcMgr.generation ?? 1,
							kind: "post_merge_regression",
							taskId,
						});
					}
				}
			}
		} catch {
			// Best-effort profile update must not block dispatch.
		}
	}

	if (waitingDependency) {
		host.emitViz({
			kind: "message",
			from: fromId,
			fromLabel,
			to: target,
			toLabel: host.codenameOf(target),
			messageKind: "assign",
			taskId,
			summary: `Queued waiting on dependencies (${formatDependencySummary(unmetDependencies ?? normalizedDeps ?? [])}): ${normTitle ?? extractTaskGoal(text)}`,
		});
		host.onChange();
		return talkResult;
	}

	if (!concurrentNonWrite) {
		// The registration already completed synchronously above (failures throw there); the turn itself runs in the background and the whole ticket is not awaited.
		announce();
		void host.syncMemberContext(target, true).catch(() => {});
		return talkResult;
	}

	// Before the trigger message reaches the member's current turn, it must never be added to concurrentTasks,
	// so that a previous task finishing during `syncMemberContext` cannot settle this task early with the previous task's reply.
	try {
		await host.syncMemberContext(target, true);
	} catch (error) {
		// Context push failure = this dispatch was not delivered; the ledger/pending/tasks.json/body must all be rolled back together.
		rollbackInsertForHost(host, hooks.mutateAssignedTasks, taskId, pendingTask, taskFilePath, assignedWritten, reviewPreLink);
		throw error;
	}
	if (!host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
		return talkResult;
	}
	if (host.assignedTasks.get(taskId)?.reportedDone) {
		host.pending.delete(taskId);
		if (host.options.sessionId) {
			hooks.mutateAssignedTasks((tasks, markDirty) => {
				const row = tasks.get(taskId);
				if (row?.run) {
					clearTaskRun(row);
					markDirty();
				}
			});
		}
		return talkResult;
	}
	if (!host.taskQueues.has(target)) {
		queueFallback();
	} else {
		const triggerText = messageFrom(opts.sender ?? fromLabel, `New task ${taskId} (details in the latest [TASKS] state block below)`);
		const liveTargetMember = host.team.members[target];
		const triggerStreaming: "steer" | "followUp" = liveTargetMember && isSuperiorOf(host.team, fromId, liveTargetMember)
			? "steer"
			: "followUp";
		let inserted = false;
		try {
			await host.pool.insert(target, triggerText, undefined, triggerStreaming);
			inserted = true;
		} catch {
			inserted = false;
		}
		if (!host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
			return talkResult;
		}
		if (host.assignedTasks.get(taskId)?.reportedDone) {
			host.pending.delete(taskId);
			if (host.options.sessionId) {
				hooks.mutateAssignedTasks((tasks, markDirty) => {
					const row = tasks.get(taskId);
					if (row?.run) {
						clearTaskRun(row);
						markDirty();
					}
				});
			}
			return talkResult;
		}
		if (inserted && host.taskQueues.has(target)) {
			host.concurrentTasks.add(taskId);
			const model = liveTargetMember ? resolveMemberModelConfig(liveTargetMember, host.config, host.defaultModel, host.team).model : undefined;
			host.usageTracker.activateConcurrent(
				taskId,
				{
					member: target,
					generation: pendingTask.generation,
					role: liveTargetMember?.role ?? "worker",
					department: liveTargetMember?.department ?? "",
					...(model ? { model } : {}),
					worktree: false,
					startedAt: Date.now(),
				},
				host.usageOf(target),
			);
			announce();
		} else {
			queueFallback();
		}
	}
	host.onChange();
	return talkResult;
}
