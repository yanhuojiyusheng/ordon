import { existsSync } from "node:fs";
import { basename } from "node:path";
import { type NotPromise, ProjectBusyError } from "../project/lock.js";
import { reportFile, reportFileIfInside, type StewardPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type { Team } from "../team/types.js";
import { isDeliveredAwaitingReview, readTasks } from "./task-journal.js";
import { readTaskLedger, type TaskStore } from "./task-store.js";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowHistory, readWorkflowLedger } from "./graph-store.js";
import {
	formatDepartmentDeliveryUnits,
	inspectDepartmentDeliveryUnits,
	linearMergeDepartmentUnits,
	previewDepartmentLinearUnits,
	type DepartmentDeliveryReport,
	type LinearDepartmentMergeResult,
} from "./dept-delivery-units.js";
import { readRegularFileSync } from "./safe-read-file.js";
import { formatIntegrationDriftBlock } from "./acceptance.js";
import { computeIntegrationDrift, computeWorktreeContentDigest, computeWorktreeContentFingerprint } from "./acceptance-runner.js";
import { rebindVerificationEntriesAfterCheckpoint } from "./verification-store.js";
import {
	formatIntegrationPreview,
	previewWorktreeIntegration,
	type IntegrationPreviewMode,
	type IntegrationPreviewResult,
} from "./worktree-integration-preview.js";
import {
	WorktreeError,
	type BilingualMessage,
	abortWorktreeSync,
	acquireWorktreeLock,
	checkpointWorktreeCommit,
	createSnapshotWorktree,
	createWorktree,
	currentBranch,
	departmentWorktreeId,
	dirtyProjectFiles,
	findBrokenNodeModulesSymlinks,
	headCommitOf,
	inspectSnapshotDrift,
	inspectWorktreeDeliveryState,
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	loadWorktreeById,
	loadWorktreesDetailed,
	makeSnapshotWorktreeId,
	mergeWorktree,
	needsIsolation,
	normalizeWorktreeShowFiles,
	normalizeWorktreeShowInclude,
	projectWorktreeNodeModules,
	pruneOrphanStewardBranches,
	probeRepo,
	probeWorktreeBranch,
	pruneStaleWorktreeArtifactsDetailed,
	pruneStaleWorktreeLocks,
	realignDepartmentWorktreeToBase,
	recordWorktreeLandings,
	removeHeldLockFile,
	renderWorktreeReview,
	type WorktreeProbeFailure,
	removeWorktree,
	resolveMergeTarget,
	reviewBaseOf,
	rootWorktreeGitLockFile,
	sanitizeScratchTag,
	scratchWorktreeId,
	shouldIsolateTask,
	shouldKeepWorktree,
	syncWorktree,
	worktreeGitLockFile,
	worktreeLockFile,
	type MergeTargetPlan,
	type WorktreeListResult,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
	type WorktreeShowOptions,
} from "./worktree.js";
import { departmentBy, parentOf } from "../team/department.js";

/**
 * Whether the workflow engine still awaits this task's delivery for `workflowNodeId`.
 *
 * Mirrors `onWorkflowTaskDeliveredForHost()`'s routing gate: replay/recovery checkpoint commits must run only for the
 * delivery that really advances the DAG. A repeated replay after the node already advanced must never commit a later
 * step's in-progress files under this step's checkpoint message.
 */
export function workflowStepAwaitingDelivery(
	host: { paths: Pick<StewardPaths, "workflows"> },
	workflowId: string | undefined,
	workflowNodeId: string | undefined,
	taskId: string,
): boolean {
	if (!workflowId || !workflowNodeId) return false;
	const wf = ownWorkflow(readWorkflowLedger(host.paths), workflowId);
	if (!wf || wf.status !== "running") return false;
	const node = Object.hasOwn(wf.nodes, workflowNodeId) ? wf.nodes[workflowNodeId] : undefined;
	if (!node || node.kind !== "agent" || node.state !== "running") return false;
	if (node.historyTaskIds?.includes(taskId)) return false;
	if (node.taskId !== undefined && node.taskId !== taskId) return false;
	return true;
}

/**
 * Checkpoint-commit a shared pipeline worktree before a workflow step advances the DAG (identical to the live
 * deliver path): stages/commits only PROJECT_PATHS so sequential write steps observe a matching `worktreeStartCommit`.
 * Skipped for read-only steps, 0-token eval steps, department worktrees and missing directories; a failed commit is
 * reported as a warning instead of aborting the advance.
 */
export function checkpointSharedWorktreeForStep(input: {
	host: {
		worktreeOf(taskId: string): WorktreeRecord | undefined;
		onWarning(message: string): void;
		paths?: Pick<StewardPaths, "workflows" | "locks"> & Partial<Pick<StewardPaths, "root">>;
	};
	worktreeId: string | undefined;
	workflowId: string | undefined;
	workflowNodeId: string | undefined;
	workflowNodeKind: "work" | "gate" | "eval" | undefined;
	taskId: string | undefined;
	senderName: string;
	readOnly: boolean | undefined;
}): void {
	const { host, worktreeId, workflowId, workflowNodeId, workflowNodeKind, taskId, senderName, readOnly } = input;
	if (!worktreeId || readOnly || workflowNodeKind === "eval") return;
	const sharedWt = host.worktreeOf(worktreeId);
	if (!sharedWt || isDepartmentWorktree(sharedWt) || !existsSync(sharedWt.path)) return;
	const preFingerprint = computeWorktreeContentFingerprint(sharedWt.path);
	const preDigest = computeWorktreeContentDigest(sharedWt.path);
	const cp = checkpointWorktreeCommit(
		sharedWt.path,
		`steward(${workflowId ?? worktreeId}/${workflowNodeId ?? taskId ?? "step"}): ${senderName} checkpoint`,
	);
	if (!cp.ok) {
		host.onWarning(`Workflow ${workflowId ?? worktreeId} step checkpoint commit failed: ${cp.reason}`);
		return;
	}
	if (cp.committed && host.paths?.root && (preFingerprint || preDigest)) {
		const postFingerprint = computeWorktreeContentFingerprint(sharedWt.path);
		const postDigest = computeWorktreeContentDigest(sharedWt.path);
		const targetTaskIds = [taskId, workflowId].filter((id): id is string => Boolean(id?.trim()));
		if (targetTaskIds.length > 0 && (postFingerprint || postDigest)) {
			rebindVerificationEntriesAfterCheckpoint(
				{ root: host.paths.root, locks: host.paths.locks },
				targetTaskIds,
				{
					...(preFingerprint ? { preFingerprint } : {}),
					...(postFingerprint ? { postFingerprint } : {}),
					...(preDigest ? { preDigest } : {}),
					...(postDigest ? { postDigest } : {}),
				},
			);
		}
	}
	if (cp.mergeCompleted && workflowId && host.paths) {
		try {
			mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const wf = ownWorkflow(ledger, workflowId);
				if (!wf?.baseSync) return;
				const now = Date.now();
				wf.baseSync = {
					branch: wf.baseSync.branch,
					commit: cp.head ? cp.head.slice(0, 8) : wf.baseSync.commit,
					at: now,
					// Merge completed inside the current round before any downstream gates run, so gates in this round are fresh.
					afterRound: Math.min(wf.baseSync.afterRound, Math.max(0, wf.round - 1)),
				};
				wf.updatedAt = now;
				markDirty();
			});
		} catch (error) {
			host.onWarning(
				`Workflow ${workflowId} baseSync metadata update after merge completion failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/** Concurrency window for lazy department main-branch creation: `git worktree add` usually takes a few hundred milliseconds; leave enough time for another front-end to land the directory and registration. */
const DEPARTMENT_CREATE_WAIT_MS = 4_000;
const DEPARTMENT_CREATE_POLL_MS = 150;
/** Per-task cap on employee-created experimental scratch worktrees. */
export const MAX_SCRATCH_WORKTREES_PER_TASK = 2;
/** Per-member total cap on experimental scratch worktrees across all open tasks. */
export const MAX_SCRATCH_WORKTREES_PER_MEMBER = 4;
/** Maximum concurrent disposable integration verification snapshots (`snap-*`) per owner (boss or manager). */
export const MAX_SNAPSHOT_WORKTREES_PER_OWNER = 3;

export interface CreateIntegrationSnapshotResult {
	ok: boolean;
	record?: WorktreeRecord;
	preview: IntegrationPreviewResult;
	evictedSnapshotId?: string;
	message: string;
	messageZh?: string;
}

/** Sync nap: lazy creation is a synchronous entry point, so a cross-process wait can only be a blocking poll (short window, failure path only, never on the hot path). */
function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Coordinate the isolated worktrees of parallel write tasks: assignment lock, directory switching, preview, merge and drop.
 */
/** A pair of receipt texts: `message` for the model (English), `messageZh` is the verbatim pre-migration Chinese original (command path only). */
/** Options for syncing a workflow (`wf-*`) or department (`dept-*`) worktree against its upstream baseline branch. */
export interface SyncWorktreeOptions {
	fromBranch?: string;
	/** Conflict handling: `"abort"` rolls back cleanly (default for `wf-*`), `"keep"` leaves conflict markers in the worktree (default for `dept-*`). */
	onConflict?: "abort" | "keep";
	/** When true, cleanly abort an in-progress sync merge (`MERGE_HEAD`) and restore the pre-sync checkpoint. */
	abort?: boolean;
}

/** Result of `WorktreeCoordinator.syncWorktree` / `StewardRuntime.syncWorktree`. */
export interface SyncWorktreeResult {
	ok: boolean;
	alreadyUpToDate?: boolean;
	aborted?: boolean;
	conflictAborted?: boolean;
	conflictKept?: boolean;
	conflicting?: string[];
	commit?: string;
	fromBranch?: string;
	fromCommit?: string;
	checkpointed?: boolean;
	message: string;
	messageZh?: string;
}

/** One receipt: `message` for the model (English), `messageZh` is the verbatim pre-migration Chinese original (command path only). */
type WorktreeReply = { ok: boolean; cleanupIncomplete?: boolean; message: string; messageZh?: string };

function msg(message: string, messageZh: string): { message: string; messageZh: string } {
	return { message, messageZh };
}

/**
 * Append the conflicting-file list only when the underlying reason does not already carry it: pending-state reasons embed the
 * same list, so appending unconditionally would print it twice in both English and Chinese.
 */
function withConflictingFiles(reason: string, conflicting: readonly string[] | undefined, lang: "en" | "zh"): string {
	if (!conflicting?.length) return reason;
	const block = `${lang === "en" ? "\nconflicting files:" : "\n冲突文件："}\n${conflicting.map((file) => `- ${file}`).join("\n")}`;
	return reason.includes(block) ? reason : `${reason}${block}`;
}

/** Record failed Git probes as failed items: a batch whose worktree list could not be verified must never report itself as clean. */
function appendListProbeFailures(
	failed: string[],
	failedZh: string[],
	failures: readonly WorktreeProbeFailure[],
	subject: string,
	subjectZh: string,
): void {
	for (const failure of failures) {
		const head = failure.subject ? `${failure.subject}: ` : `${subject}: `;
		const headZh = failure.subject ? `${failure.subject}：` : `${subjectZh}：`;
		failed.push(`${head}${failure.detail}`);
		failedZh.push(`${headZh}${failure.detailZh ?? failure.detail}`);
	}
}

/** The merge/drop verb, one per text set. */
const MERGE_VERB: BilingualMessage = { en: "merge", zh: "合并" };
const DROP_VERB: BilingualMessage = { en: "drop", zh: "丢弃" };

export class WorktreeCoordinator {
	/** Write tasks already started (taskId → member name). */
	readonly writers = new Map<string, string>();
	/** Members lock before switching into an isolated directory and are released only after a reset confirmation. */
	private readonly boundWorktrees = new Map<string, { release: () => void; dir: string }>();
	/** An old lock replaced by a new binding before reset was confirmed: released as a stop-time fallback so it does not sit on disk forever. */
	private readonly orphanedLocks = new Set<() => void>();
	/** Bindings replaced by a newer one before their reset was confirmed: still registered checkout locks, releasable once that reset confirms. */
	private readonly displacedBindings = new Map<string, { release: () => void; dir: string }>();
	/** Serializes concurrent `settleWorktree` calls (merge/drop) and lets `prepareTaskWorkspace` wait for in-flight merges to finish. */
	private settleChain: Promise<void> = Promise.resolve();
	private activeSettles = 0;

	private readonly cwd: string;
	private readonly paths: StewardPaths;
	private readonly pool: RackPool;

	constructor(cwd: string, paths: StewardPaths, pool: RackPool) {
		this.cwd = cwd;
		this.paths = paths;
		this.pool = pool;
	}

	isBound(member: string): boolean {
		return this.boundWorktrees.has(member);
	}

	boundDirOf(member: string): string | undefined {
		return this.boundWorktrees.get(member)?.dir;
	}

	/** Whether a `settleWorktree` (merge / drop) operation is currently executing. */
	isSettling(): boolean {
		return this.activeSettles > 0;
	}

	/** Wait for the in-flight `settleWorktree` queue to settle, so a starting task and a merge/tree deletion do not step on each other. */
	async waitForSettling(): Promise<void> {
		await this.settleChain;
	}

	/** A lock closure can sit in several buckets at once (displaced + orphaned), so it must be closed exactly once (WeakSet avoids retaining closures & DatabaseSync handles for the whole session). */
	private readonly releasedLocks = new WeakSet<() => void>();

	private releaseOnce(binding: { release: () => void }): void {
		this.orphanedLocks.delete(binding.release);
		if (this.releasedLocks.has(binding.release)) return;
		this.releasedLocks.add(binding.release);
		binding.release();
	}

	releaseAllLocks(): void {
		for (const bound of this.boundWorktrees.values()) this.releaseOnce(bound);
		this.boundWorktrees.clear();
		for (const displaced of this.displacedBindings.values()) this.releaseOnce(displaced);
		this.displacedBindings.clear();
		for (const release of [...this.orphanedLocks]) this.releaseOnce({ release });
		this.orphanedLocks.clear();
	}

	/** Decide whether the current target needs a temporary worktree. */
	isolationVerdict(
		target: string,
		pendingTasks: Iterable<{ target: string }>,
		isWriteTask: (name: string) => boolean,
		forceIsolate = false,
	): ReturnType<typeof needsIsolation> {
		let hasWriter = forceIsolate;
		if (!hasWriter) {
			for (const name of this.writers.values()) {
				if (name !== target) {
					hasWriter = true;
					break;
				}
			}
		}
		if (!hasWriter) {
			for (const task of pendingTasks) {
				if (task.target !== target && isWriteTask(task.target)) {
					hasWriter = true;
					break;
				}
			}
		}
		return needsIsolation({ root: this.cwd, hasWriter });
	}

	/** Create or reuse an isolated checkout as needed, holding the shared lock to keep other processes from cleaning it. */
	isolateFor(
		taskId: string,
		target: string,
		team: Team,
		verdict: ReturnType<typeof needsIsolation>,
		existing?: WorktreeRecord,
		assigner?: string,
	): { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string; reason: string; reasonZh: string; warning?: string } {
		// The binding may have to be replaced while the previous checkout's reset is still unconfirmed (a member must keep working, so a
		// new task cannot wait for a confirmation that this host may never grant). Its lock closure must not be dropped: it moves to
		// `displacedBindings`, where a later reset of that same registered directory can still release it (and `releaseAllLocks` covers stop).
		const previous = this.boundWorktrees.get(target);
		const isolate = shouldIsolateTask({ role: team.members[target]?.role, onlyWriteTask: true, hasWriter: verdict.isolation });
		const repo = existing?.root ?? verdict.repo;
		if (!repo || (!existing && !isolate)) return { isolation: false, reason: verdict.reason };
		const lockRoot = existing?.stateRoot ?? this.cwd;
		const lockFile = worktreeLockFile(lockRoot, taskId, this.paths.teamName);
		const release = acquireWorktreeLock(lockFile, "shared");
		try {
			if (existing && !existsSync(existing.path)) {
				throw new WorktreeError(
					`the previous task's worktree is gone: ${existing.path}`,
					`原任务的 worktree 已不存在：${existing.path}`,
				);
			}
			if (existing) projectWorktreeNodeModules(repo, existing.path);
			const ownerDept = team.members[target]?.department ?? "";
			let deptBase: WorktreeRecord | undefined;
			if (!existing && ownerDept) {
				deptBase = this.departmentWorktreeOf(ownerDept);
				const deptLead = departmentBy(team, ownerDept)?.manager;
				if ((!deptBase || !existsSync(deptBase.path)) && assigner && assigner !== "boss" && assigner === deptLead) {
					const ensured = this.ensureDepartmentWorktree(ownerDept, team, { owner: deptLead });
					if (!ensured.ok) {
						throw new Error(ensured.message);
					}
					deptBase = ensured.record;
				} else if (deptBase && !existsSync(deptBase.path)) {
					throw new WorktreeError(
						`the "${ownerDept}" department worktree directory is unreachable (${deptBase.path}); refusing to silently fall back to the root branch for task ${taskId}. Restore or clean up the stale department record first.`,
						`部门「${ownerDept}」主分支工作树目录已失联（${deptBase.path}），拒绝静默回退根主分支切出任务 ${taskId}；请先恢复或清理失联的部门主分支记录。`,
					);
				}
			}
			const useDeptBase = Boolean(deptBase && existsSync(deptBase.path));
			const warnings: string[] = [];
			if (!existing) {
				// Uncommitted changes must be queried on "the directory the task worktree was actually cut from": with a department main branch as baseline that is the department worktree
				// (the manager's direct edits there are equally uncommitted and equally absent from the new task); otherwise it is the root main directory.
				const baseDir = useDeptBase && deptBase ? deptBase.path : repo;
				const where = useDeptBase && deptBase ? `department main-branch worktree (${deptBase.branch})` : "main directory";
				const dirty = dirtyProjectFiles(baseDir, 5);
				if (dirty.ok && dirty.files.length > 0) {
					const total = dirty.files.length + dirty.more;
					const preview =
						dirty.files.join(", ") + (dirty.more > 0 ? ` and ${total} files in total` : "");
					warnings.push(
						`Note: ${where} has uncommitted changes (${preview}); the isolated worktree of task ${taskId} is cut from its HEAD and does not include them — commit them first if the work should build on them.`,
					);
				}
			}
			const brokenPnpm = findBrokenNodeModulesSymlinks(`${repo}/node_modules`, 1, { includeTopLevel: false, includeBin: false });
			if (brokenPnpm.total > 0) {
				const sample = brokenPnpm.samples[0];
				const sampleHint = sample ? ` (e.g. ${sample.path} -> ${sample.target})` : "";
				warnings.unshift(
					`[Action Required] Main repo node_modules/.pnpm contains ${brokenPnpm.total} dangling symlink(s)${sampleHint}, so task ${taskId}'s isolated worktree was created WITHOUT projected dependencies. Run \`pnpm install --frozen-lockfile\` in the main repo before dispatching more worktrees.`,
				);
			}
			const warning = warnings.length > 0 ? warnings.join("\n") : undefined;
			const record =
				existing ??
				createWorktree({
					root: this.cwd,
					taskId,
					teamName: this.paths.teamName,
					allowDirty: true,
					owner: target,
					ownerGeneration: team.members[target]?.generation ?? 1,
					ownerSessionFile: team.members[target]?.sessionFile,
					department: ownerDept,
					...(assigner ? { assigner } : {}),
					...(useDeptBase && deptBase ? { baseDir: deptBase.path, parentTaskId: deptBase.taskId } : {}),
				});
			if (previous && previous.dir !== record.path) {
				// A second displacement would overwrite the first one's entry and lose that checkout's lock closure: hand the older closure
				// to the stop path instead, so every displaced lock keeps exactly one release exit.
				const olderDisplaced = this.displacedBindings.get(target);
				if (olderDisplaced && olderDisplaced.release !== previous.release) this.orphanedLocks.add(olderDisplaced.release);
				this.displacedBindings.set(target, previous);
			} else if (previous && previous.release !== release) {
				// Same-path rebind: overwriting the binding below would lose the old release closure and leak its SQLite shared lock.
				this.releaseOnce(previous);
			}
			this.boundWorktrees.set(target, { release, dir: record.path });
			return {
				isolation: true,
				record,
				lockFile,
				reason: `isolated in a temporary worktree: ${record.path} (branch ${record.branch})`,
				reasonZh: `已在临时 worktree 里隔离：${record.path}（分支 ${record.branch}）`,
				...(warning ? { warning } : {}),
			};
		} catch (error) {
			release();
			throw error;
		}
	}

	/**
	 * Ensure the team-level pipeline worktree (`<state>/worktrees/<wfId>`, branch `steward/<wfId>`, no `owner` field) exists.
	 * Idempotent: if already created for an earlier step or round on the same `wfId`, refreshes its `node_modules` projection and reuses it.
	 */
	ensureWorkflowWorktree(
		wfId: string,
		options: { team: Team; owner: string; ownerDepartment?: string; assigner?: string },
	): { ok: true; record: WorktreeRecord; created: boolean; warning?: string } | { ok: false; message: string; messageZh?: string } {
		const repo = probeRepo(this.cwd);
		if (repo.state !== "repo") {
			return {
				ok: false,
				...msg(
					repo.state === "unknown"
						? `cannot verify git repository state (${repo.detail}); cannot allocate pipeline worktree for ${wfId}`
						: `not inside a git repository; cannot allocate pipeline worktree for ${wfId}`,
					repo.state === "unknown"
						? `无法确认 git 仓库状态（${repo.detail}），不能为 ${wfId} 分配流水线工作树`
						: `当前不在 git 仓库中，无法为 ${wfId} 分配流水线工作树`,
				),
			};
		}
		const existing = this.worktreeOf(wfId);
		if (existing) {
			if (!existsSync(existing.path)) {
				return {
					ok: false,
					...msg(
						`pipeline worktree for ${wfId} is missing on disk: ${existing.path}`,
						`流水线 ${wfId} 的工作树目录已失联：${existing.path}`,
					),
				};
			}
			projectWorktreeNodeModules(repo.root, existing.path);
			return { ok: true, record: existing, created: false };
		}
		const ownerDept = options.ownerDepartment?.trim() ?? "";
		let deptBase: WorktreeRecord | undefined;
		if (ownerDept) {
			deptBase = this.departmentWorktreeOf(ownerDept);
			const deptLead = departmentBy(options.team, ownerDept)?.manager;
			if ((!deptBase || !existsSync(deptBase.path)) && options.owner !== "boss" && options.owner === deptLead) {
				const ensured = this.ensureDepartmentWorktree(ownerDept, options.team, { owner: deptLead });
				if (!ensured.ok) {
					return { ok: false, message: ensured.message, ...(ensured.messageZh ? { messageZh: ensured.messageZh } : {}) };
				}
				deptBase = ensured.record;
			} else if (deptBase && !existsSync(deptBase.path)) {
				return {
					ok: false,
					...msg(
						`the "${ownerDept}" department worktree directory is unreachable (${deptBase.path}); refusing to silently fall back to the root branch for workflow ${wfId}.`,
						`部门「${ownerDept}」主分支工作树目录已失联（${deptBase.path}），拒绝静默回退根主分支切出流水线 ${wfId}。`,
					),
				};
			}
		}
		const useDeptBase = Boolean(deptBase && existsSync(deptBase.path));
		const warnings: string[] = [];
		const baseDir = useDeptBase && deptBase ? deptBase.path : repo.root;
		const where = useDeptBase && deptBase ? `department main-branch worktree (${deptBase.branch})` : "main directory";
		const dirty = dirtyProjectFiles(baseDir, 5);
		if (dirty.ok && dirty.files.length > 0) {
			const total = dirty.files.length + dirty.more;
			const preview = dirty.files.join(", ") + (dirty.more > 0 ? ` and ${total} files in total` : "");
			warnings.push(
				`Note: ${where} has uncommitted changes (${preview}); workflow ${wfId}'s worktree is cut from HEAD and does not include them.`,
			);
		}
		const brokenPnpm = findBrokenNodeModulesSymlinks(`${repo.root}/node_modules`, 1, { includeTopLevel: false, includeBin: false });
		if (brokenPnpm.total > 0) {
			const sample = brokenPnpm.samples[0];
			const sampleHint = sample ? ` (e.g. ${sample.path} -> ${sample.target})` : "";
			warnings.unshift(
				`[Action Required] Main repo node_modules/.pnpm contains ${brokenPnpm.total} dangling symlink(s)${sampleHint}, so workflow ${wfId}'s worktree was created WITHOUT projected dependencies. Run \`pnpm install --frozen-lockfile\` in the main repo before dispatching more worktrees.`,
			);
		}
		try {
			const record = createWorktree({
				root: this.cwd,
				taskId: wfId,
				teamName: this.paths.teamName,
				allowDirty: true,
				department: ownerDept,
				assigner: options.assigner ?? options.owner,
				...(useDeptBase && deptBase ? { baseDir: deptBase.path, parentTaskId: deptBase.taskId } : {}),
			});
			return {
				ok: true,
				record,
				created: true,
				...(warnings.length > 0 ? { warning: warnings.join("\n") } : {}),
			};
		} catch (error) {
			if (error instanceof WorktreeError) {
				return { ok: false, message: error.message, ...(error.messageZh ? { messageZh: error.messageZh } : {}) };
			}
			const errMsg = error instanceof Error ? error.message : String(error);
			return { ok: false, message: errMsg };
		}
	}

	/**
	 * Bind a member to an existing shared pipeline worktree, acquiring its shared worktree lock so concurrent
	 * `prune`/`merge`/`drop` cannot remove it while this member step is executing.
	 */
	bindSharedWorktree(
		worktreeId: string,
		target: string,
		record: WorktreeRecord,
	): { record: WorktreeRecord; lockFile: string } {
		const previous = this.boundWorktrees.get(target);
		const lockRoot = record.stateRoot ?? this.cwd;
		const lockFile = worktreeLockFile(lockRoot, worktreeId, this.paths.teamName);
		const release = acquireWorktreeLock(lockFile, "shared");
		try {
			if (!existsSync(record.path)) {
				throw new WorktreeError(
					`the pipeline worktree is gone: ${record.path}`,
					`流水线 worktree 已不存在：${record.path}`,
				);
			}
			projectWorktreeNodeModules(record.root, record.path);
			if (previous && previous.dir !== record.path) {
				const olderDisplaced = this.displacedBindings.get(target);
				if (olderDisplaced && olderDisplaced.release !== previous.release) this.orphanedLocks.add(olderDisplaced.release);
				this.displacedBindings.set(target, previous);
			} else if (previous && previous.release !== release) {
				this.releaseOnce(previous);
			}
			this.boundWorktrees.set(target, { release, dir: record.path });
			return { record, lockFile };
		} catch (error) {
			release();
			throw error;
		}
	}

	/**
	 * Put the member back in the main directory and release its shared lock.
	 *
	 * Returning `undefined` means the member is confirmed to never write that checkout again; otherwise it returns a line that can be
	 * relayed truthfully to the user, keeping the shared lock for the next start or an explicit reset to retry.
	 *
	 * "Confirmed" is decided by `RackPool.releaseMemberDir` inside its own `changeBinding`:
	 * only a process that has exited (no session can keep writing) counts as retired; a `release-dir` RPC timeout/failure always counts as
	 * unconfirmed — the process may still be alive and merely silent, and a checkout still in use must never be dropped for that.
	 */
	async releaseWorktree(member: string, options: { requireConfirmed?: boolean } = {}): Promise<string | undefined> {
		const current = this.boundWorktrees.get(member);
		// No in-memory binding is not the same as "no holder": a timed-out/rolled-back cwd switch leaves only the pool registration, and the
		// child process may still hold the checkout's shared lock. That ghost registration must be releasable, otherwise merge/drop can never win the exclusive lock.
		const ghostDir = current ? undefined : this.ghostDirOf(member);
		if (!current && !ghostDir) return undefined;
		// A binding published by `isolateFor` is only trustworthy once the pool registration points at that directory. When the cwd
		// switch never landed (the isolate was rolled back), `releaseMemberDir` would scan and "confirm" a checkout the member never
		// used while the old registration stayed; the displaced (still registered) checkout is the one that can be released instead.
		const registered = this.pool.memberDir(member);
		const displaced = this.displacedBindings.get(member);
		// An absent registration is not a displaced checkout: a member bound in memory only (no session switch yet, or a pool without a
		// live child) must keep the conservative path below, where its own lock stays until the reset RPC confirms the exit.
		if (current && registered !== undefined && registered !== current.dir) {
			this.boundWorktrees.delete(member);
			this.releaseOnce(current);
			if (!displaced || displaced.dir !== registered) return undefined;
			const releasedOld = await this.pool.releaseMemberDir(member, displaced.dir).catch(() => undefined);
			if (releasedOld?.confirmed !== true) {
				return `the member directory could not be reset: ${releasedOld?.reason ?? "the previous checkout is still registered"}. Its earlier checkout stays protected; review it after the member leaves.`;
			}
			this.displacedBindings.delete(member);
			this.releaseOnce(displaced);
			return undefined;
		}
		const dir = current?.dir ?? (ghostDir as string);
		let confirmed = false;
		let reason = "reset of the member directory is not confirmed";
		let reasonZh = "成员目录复位未确认";
		try {
			const result = await this.pool.releaseMemberDir(member, dir);
			// Old fake-pool/stub returning void is treated as a successful reset (`setMemberDir` not throwing means confirmed).
			confirmed = result?.confirmed !== false;
			if (result && result.confirmed === false && result.reason) {
				reason = result.reason;
				reasonZh = result.reason;
			}
		} catch (error) {
			reason = (error as Error).message;
			reasonZh = reason;
		}
		// A new binding (new task/new worktree) may have been installed during the reset: that lock is not ours, never release it.
		const replaced = this.boundWorktrees.get(member) !== current;
		// The displaced (still registered) checkout's lock closure is safe to release as soon as this reset is confirmed, no
		// matter whether this call still has an in-memory binding (`current`). The ghost-registration path below (no `current`, e.g.
		// when a retry follows the `registered !== current.dir` branch that already dropped the local binding) must not skip it,
		// otherwise the old checkout's shared worktree lock stays held forever (merge/drop/prune keep answering ProjectBusyError).
		if (confirmed && displaced && displaced.dir === dir) {
			this.displacedBindings.delete(member);
			this.releaseOnce(displaced);
		}
		if (!current) {
			// Ghost registration: no in-memory lock belongs to this process; the pool-side release already cleared (confirmed) or kept (unconfirmed) the directory trace.
			if (confirmed) return undefined;
			if (options.requireConfirmed) throw new WorktreeError(reason, reasonZh);
			return `the member directory could not be reset: ${reason}. The isolation directory stays protected; review it after the member leaves.`;
		}
		if (!replaced && confirmed) {
			this.boundWorktrees.delete(member);
			this.releaseOnce(current);
			return undefined;
		}
		if (replaced && confirmed) {
			this.releaseOnce(current);
			return undefined;
		}
		if (replaced) this.orphanedLocks.add(current.release);
		// Before starting, the previous checkout must be confirmed released: throwing here means refusing to work in a directory of unknown ownership.
		if (options.requireConfirmed) throw new WorktreeError(reason, reasonZh);
		return replaced
			? `the member directory could not be reset: ${reason}. That member has already been rebound to a new task, so the old lock will not release the new binding.`
			: `the member directory could not be reset: ${reason}. The isolation directory stays protected; review it after the member leaves.`;
	}

	/** Bind a member session (e.g. a department manager) to a given worktree directory and hold the shared lock; once switched in it can read and write freely inside the department main branch. */
	async bindMemberWorktree(member: string, record: WorktreeRecord & { stillCurrent?: () => boolean }): Promise<string | undefined> {
		const current = this.boundWorktrees.get(member);
		if (current?.dir === record.path) return undefined;
		if (current) {
			const warn = await this.releaseWorktree(member);
			if (warn) return warn;
			// A newer binding installed while the old one was being reset belongs to someone else: never release or replace it.
			if (this.boundWorktrees.has(member)) return undefined;
			// That reset is an async boundary: the caller's authorization can expire while it runs, so re-check before taking the new lock.
			if (record.stillCurrent && !record.stillCurrent()) return undefined;
		}
		const lockFile = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		try {
			const acquired = acquireWorktreeLock(lockFile, "shared");
			// Resets of the same checkout can overlap (a stale binder racing the owner's rebind); a lock is closed exactly once even when both observed it.
			let closed = false;
			release = () => {
				if (closed) return;
				closed = true;
				acquired();
			};
			this.boundWorktrees.set(member, { release, dir: record.path });
			await this.pool.setMemberDir(member, record.path, lockFile);
			return undefined;
		} catch (error) {
			const bound = this.boundWorktrees.get(member);
			if (bound?.release === release) this.boundWorktrees.delete(member);
			release?.();
			return `failed to switch the worktree directory (${record.path}): ${(error as Error).message}`;
		}
	}

	/**
	 * Whether a department worker's write task must be isolated with the department main branch as baseline (regardless of other parallel writers):
	 * - The department already has a department main-branch worktree; or
	 * - The assigner is that department's current manager (lazily creating the department main branch via `isolateFor`).
	 * Git repositories only; boss's directly assigned workers are unaffected and keep the fast path "single writer runs in the main directory".
	 */
	requiresDepartmentIsolation(target: string, team: Team, assigner?: string): boolean {
		const member = team.members[target];
		if (member?.role !== "worker") return false;
		const dept = member.department?.trim();
		if (!dept) return false;
		const repoProbe = probeRepo(this.cwd);
		if (repoProbe.state === "not-git") return false;
		if (repoProbe.state === "unknown") {
			throw new WorktreeError(
				`cannot verify the Git state of ${this.cwd}; refusing to decide department isolation without it (${repoProbe.detail})`,
				`无法确认 ${this.cwd} 的 Git 状态，拒绝在未确认时决定部门隔离（${repoProbe.detail}）`,
			);
		}
		const repo = repoProbe.root;
		const record = this.departmentWorktreeOf(dept);
		if (record && existsSync(record.path)) {
			const branch = probeWorktreeBranch(record.path);
			if (branch.state === "unknown") {
				throw new WorktreeError(
					`cannot verify the branch of the department worktree ${record.path}; refusing to decide department isolation without it (${branch.detail})`,
					`无法确认部门工作树 ${record.path} 的分支状态，拒绝在未确认时决定部门隔离（${branch.detailZh}）`,
				);
			}
			// A real detached HEAD keeps the old semantics: that worktree is not a usable department baseline.
			return branch.state === "branch";
		}
		const mainBranch = probeWorktreeBranch(repo);
		if (mainBranch.state === "unknown") {
			throw new WorktreeError(
				`cannot verify the main repository branch ${repo}; refusing to decide department isolation without it (${mainBranch.detail})`,
				`无法确认主仓库 ${repo} 的分支状态，拒绝在未确认时决定部门隔离（${mainBranch.detailZh}）`,
			);
		}
		if (mainBranch.state === "detached") return false;
		const lead = departmentBy(team, dept)?.manager;
		return Boolean(assigner && assigner !== "boss" && assigner === lead);
	}

	/**
	 * The department manager's resident working directory: returned when the member is the current manager of a department that already has a department main-branch worktree.
	 * A manager does not run a task isolation directory; its "home" is the department main-branch worktree.
	 */
	homeWorktreeOf(member: string, team: Team): WorktreeRecord | undefined {
		const current = team.members[member];
		if (!current || current.role !== "manager") return undefined;
		const dept = current.department?.trim();
		if (!dept || departmentBy(team, dept)?.manager !== member) return undefined;
		const record = this.departmentWorktreeOf(dept);
		return record && existsSync(record.path) ? record : undefined;
	}

	/**
	 * Keep the manager resident in its department worktree (idempotent; no switch when already resident in the same directory).
	 * With no resident directory it returns `{ bound: false }` and leaves the existing binding alone, for the caller to handle as before.
	 */
	async ensureHomeBinding(member: string, team: Team): Promise<{ bound: boolean; warning?: string }> {
		const home = this.homeWorktreeOf(member, team);
		if (!home) return { bound: false };
		const warning = await this.bindMemberWorktree(member, home);
		return warning ? { bound: false, warning } : { bound: true };
	}

	/** Before merging or cleaning a worktree, first release member bindings (e.g. a department manager) still resident there, avoiding a self-inflicted ProjectBusyError. */
	async releaseWorktreeHolders(taskId: string): Promise<string | undefined> {
		const record = this.worktreeOf(taskId);
		if (!record) return undefined;
		for (const member of this.holdersOf(record.path)) {
			const warn = await this.releaseWorktree(member);
			if (warn) return warn;
		}
		return undefined;
	}

	/** Members currently bound (resident) in the given directory. */
	private holdersOf(dir: string): string[] {
		const holders: string[] = [];
		for (const [member, bound] of this.boundWorktrees) {
			if (bound.dir === dir) holders.push(member);
		}
		// A timed-out cwd switch can leave the child holding the shared lock while the in-memory binding was rolled back: the pool registration is
		// the remaining evidence of that residency, so it joins the holder set instead of letting the ghost lock block merge/drop forever.
		for (const [member, registered] of this.pool.memberDirRegistrations()) {
			if (registered === dir && !holders.includes(member)) holders.push(member);
		}
		return holders;
	}

	/** Registered directory of a member whose in-memory binding was rolled back, but still owned by a known worktree record. */
	private ghostDirOf(member: string): string | undefined {
		const dir = this.pool.memberDir(member);
		if (!dir || dir === this.cwd) return undefined;
		// Only a directory a worktree record still claims counts: resetting a stray registration in the main directory would drop an unrelated live session.
		return this.worktreeList().some((record) => record.path === dir) ? dir : undefined;
	}

	/** Whether the member is bound to, or still registered at, the given directory (ghost registrations included); `dir` defaults to any binding/registration. */
	hasRegisteredDir(member: string, dir?: string): boolean {
		const bound = this.boundWorktrees.get(member)?.dir;
		const registered = this.pool.memberDir(member);
		if (dir === undefined) return bound !== undefined || registered !== undefined;
		return bound === dir || registered === dir;
	}

	/**
	 * Subordinate worktrees targeting the given worktree as integration target (`parentTaskId` / `parentPath`): child department main branches or subordinate task isolation directories.
	 * Once the parent worktree is merged away or dropped, these subordinates lose both baseline branch and merge target, so the subordinates must be wrapped up first.
	 */
	dependentWorktrees(taskId: string, records: WorktreeRecord[] = this.worktreeList()): WorktreeRecord[] {
		const record = records.find((entry) => entry.taskId === taskId);
		if (!record) return [];
		return records.filter(
			(entry) =>
				entry.taskId !== taskId &&
				!isSnapshotWorktree(entry) &&
				(entry.parentTaskId === taskId || (entry.parentPath !== undefined && entry.parentPath === record.path)),
		);
	}

	private dependentsRefusal(
		taskId: string,
		verb: BilingualMessage,
		records?: WorktreeRecord[],
	): BilingualMessage | undefined {
		const list = records ?? this.worktreeList();
		const dependents = this.dependentWorktrees(taskId, list);
		if (dependents.length > 0) {
			const ids = dependents.map((entry) => entry.taskId).join(", ");
			const idsZh = dependents.map((entry) => entry.taskId).join("、");
			return {
				en: `refusing to ${verb.en} ${taskId}: ${dependents.length} dependent worktree(s) still use it as baseline and merge target (${ids}). Merge or drop those dependents first, otherwise they lose their baseline branch and can never be merged again.`,
				zh: `拒绝${verb.zh} ${taskId}：仍有 ${dependents.length} 个下级工作树以它为基线与合并目标（${idsZh}）。请先将这些下级合入或丢弃，否则它们会失去基线分支、再也无法合并。`,
			};
		}
		return this.unknownBaselineRefusal(list.find((entry) => entry.taskId === taskId), verb, list);
	}

	/**
	 * Subordinate records rebuilt after an index loss carry only taskId and branch: `base` and `parentTaskId` are gone. They **may** still be
	 * subordinates of that department branch, but no field proves it; and once the department branch is deleted these records permanently lose
	 * their merge target (`mergeWorktree` refuses records without a baseline and never guesses a target). Refusing beats trading a guess for a "looks successful" cleanup.
	 */
	private unknownBaselineRefusal(
		record: WorktreeRecord | undefined,
		verb: BilingualMessage,
		records: readonly WorktreeRecord[],
	): BilingualMessage | undefined {
		if (!record || !isDepartmentWorktree(record)) return undefined;
		const stateOf = (entry: WorktreeRecord) => entry.stateRoot ?? this.cwd;
		const unknowns = records.filter(
			(entry) =>
				entry.taskId !== record.taskId &&
				!isScratchWorktree(entry) &&
				!isSnapshotWorktree(entry) &&
				entry.base === "" &&
				stateOf(entry) === stateOf(record),
		);
		if (unknowns.length === 0) return undefined;
		const ids = unknowns.map((entry) => entry.taskId).join(", ");
		const idsZh = unknowns.map((entry) => entry.taskId).join("、");
		return {
			en: `refusing to ${verb.en} ${record.taskId}: ${unknowns.length} worktree record(s) in the same state directory are missing their baseline (${ids}), so it cannot be confirmed whether they depend on this department branch as dependents. Restore the worktree index first (or review and handle them one by one), otherwise those dependents permanently lose their baseline branch and merge target.`,
			zh: `拒绝${verb.zh} ${record.taskId}：同一状态目录还有 ${unknowns.length} 项工作树缺少基线记录（${idsZh}），无法确认它们是否以下级身份依赖该部门分支；请先恢复 worktree 索引（或逐项核对后单独处理），否则这些下级会永久失去基线分支与合并目标。`,
		};
	}

	/**
	 * Execution credential: an unsettled run snapshot still attached to the ledger row (`run` — in flight/queued/rework registration), or the directory
	 * claim `worktreeClaim` written by a rework registration without a sessionId. Both are landing spots of the same credential, cleared together by
	 * `clearTaskRun` on report/failure/stop/finish/recovery cleanup. prune / merge / drop share this single criterion: an old `active` row without a credential
	 * (e.g. a failed task from an older version) must no longer block acceptance and cleanup.
	 *
	 * A row already reported for review (`pending_review` with `reportedDone`) is not a credential: delivery registration and wrap-up are two steps, and skipping
	 * either leaves a residual `run` behind (e.g. `report(done)` arriving before the rework round starts); treating it as a credential would refuse acceptance forever.
	 */
	private executionClaimRefusal(taskId: string): BilingualMessage | undefined {
		const ledger = readTaskLedger(this.paths);
		const directRow = ledger.get(taskId);
		const candidateRows = directRow
			? [directRow]
			: [...ledger.values()].filter((r) => r.worktreeId === taskId);
		for (const row of candidateRows) {
			if (isDeliveredAwaitingReview(this.paths, row)) continue;
			if (!row.run && !row.worktreeClaim) continue;
			const where = row.run?.reworkWorktree?.path ?? row.run?.started?.worktree?.path ?? row.worktreeClaim?.path;
			// The delivery registration is on disk (pending review / reportedDone) while the run remains: `settleDeliveredReport`'s wrap-up (renaming the report, detaching the run)
			// may be under way in another front-end or about to happen. This is not "still executing" but a publication window that ends momentarily, so the wording must be retryable.
			if (row.reportedDone === true || row.state === "pending_review") {
				return {
					en: `the delivery report for task ${row.taskId} is being published${where ? ` (the execution claim still holds ${where})` : ""}; this window usually ends instantly. Retry the review/clean-up shortly; if it persists, check with worktree show and the task state whether the report and the submission actually landed.`,
					zh: `任务 ${row.taskId} 的交付报告正在发布${where ? `（执行凭据仍占用 ${where}）` : ""}，该窗口通常瞬间结束。请稍后重试验收/清理；若持续存在，先用 worktree show 与任务状态核对报告与交卷是否已落盘。`,
				};
			}
			return {
				en: `task ${row.taskId} is not finished yet${where ? ` (the execution claim still holds ${where})` : ""}. Resume the original session to continue the task, or stop it first.`,
				zh: `任务 ${row.taskId} 还未完成${where ? `（执行凭据仍占用 ${where}）` : ""}。请恢复原会话继续任务，或先停止该任务。`,
			};
		}
		// Shared pipeline worktrees (`wf-*`) remain claimed while any node in the owning workflow is actively running.
		try {
			const wfLedger = readWorkflowLedger(this.paths);
			const wf = ownWorkflow(wfLedger, taskId);
			if (wf && Object.values(wf.nodes).some((n) => n.state === "running")) {
				return {
					en: `workflow ${wf.id} still has running step(s) using this worktree. Wait for it to return or cancel it via finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }) first.`,
					zh: `流水线 ${wf.id} 仍有正在运行的步骤占用此工作树。请等待其返回，或先用 finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }) 取消。`,
				};
			}
		} catch {
			// Best-effort workflow check: never mask unrelated worktree operations on unreadable workflow ledger.
		}
		return undefined;
	}

	private discardDeliveryRefusal(record: WorktreeRecord): BilingualMessage | undefined {
		const delivery = inspectWorktreeDeliveryState(record);
		if (delivery.safeToDrop) return undefined;
		// "Missing baseline record" means **cannot determine**, not "really has unmerged content": saying the latter implies the only way out is a forced delete.
		const unknownBaseline = record.base === "" || delivery.unknownBaseline === true;
		const whyEn = unknownBaseline
			? `cannot confirm whether this directory still holds unmerged content (${delivery.reason}); restore the baseline record to re-evaluate`
			: delivery.state === "partial"
				? `the isolation directory is only partially landed (${delivery.reason})`
				: delivery.blocker === "ignored_artifacts"
					? `the isolation directory still holds ignored deliverables (${delivery.reason})`
					: delivery.state === "unknown"
						? `cannot confirm the delivery state (${delivery.reason})`
						: `the isolation directory still holds valid unmerged content (${delivery.reason})`;
		const whyZh = unknownBaseline
			? `无法确认该目录是否还有未合入内容（${delivery.reasonZh}），恢复基线记录后可重新判定`
			: delivery.state === "partial"
				? `隔离目录仅部分合入（${delivery.reasonZh}）`
				: delivery.blocker === "ignored_artifacts"
					? `隔离目录仍保留未入库的被忽略交付物（${delivery.reasonZh}）`
					: delivery.state === "unknown"
						? `无法确认交付状态（${delivery.reasonZh}）`
						: `隔离目录仍有未合入有效内容（${delivery.reasonZh}）`;
		return {
			en: `refusing to drop ${record.taskId}: ${whyEn}. Check it with worktree show first; to really discard it, boss must pass force: true (or run /steward worktree drop ${record.taskId} --force).`,
			zh: `拒绝丢弃 ${record.taskId}：${whyZh}。请先用 worktree show 核对；确认废弃需由 boss 传 force: true（或 /steward worktree drop ${record.taskId} --force）强制丢弃。`,
		};
	}

	private mainWriterRefusal(isNested: boolean, options: { mainWriter?: string }): BilingualMessage | undefined {
		// Whether something merged into the root main branch must be judged by the canonical target shared with the actual merge:
		// an old record whose `parentPath` points at a root alias (duplicate separators, symlinks) is still a root target and must not be mistaken for a nested department to skip the main-directory writer mutex.
		if (isNested || !options.mainWriter) return undefined;
		return {
			en: `member ${options.mainWriter} is running a write task in the main directory; concurrent worktree merges are forbidden (they would destroy that working state or pollute change attribution). Wait for that task to finish before merging.`,
			zh: `成员 ${options.mainWriter} 正在主目录执行写任务，禁止并发合并 worktree（以免破坏其工作区现场或污染改动归因）；请等该任务完成后再合并。`,
		};
	}

	/**
	 * Registration guard when rework/recovery reuses an **existing isolated directory**: inside a short synchronous section take that directory's shared lock, re-check that index and directory still exist,
	 * then execute `run` (ledger registration) and release immediately; never hold the lock across `await`.
	 *
	 * It forms genuine mutual exclusion with `pruneWorktrees`' exclusive directory lock:
	 * - Register first: the registration lands under the shared lock, prune re-reads the ledger after taking the exclusive lock → kept;
	 * - Clean first: prune already deleted the directory and released the exclusive lock, this re-check finds the index/directory gone → refuse outright and `run` does not execute
	 *   (hence no ledger write, no rework message);
	 * - The directory being merged/dropped/under review is likewise refused on the spot, never queued.
	 */
	withReusedWorktree<T>(
		taskId: string,
		expected: WorktreeRecord,
		run: () => T & NotPromise<T>,
	): { ok: true; value: T } | { ok: false; reason: string; reasonZh: string } {
		const lockPath = worktreeLockFile(expected.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		let release: () => void;
		try {
			release = acquireWorktreeLock(lockPath, "shared");
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				return {
					ok: false,
					reason: `the isolation directory of the previous task is occupied by a merge, drop or review (${expected.path}); this rework round was neither registered nor sent. Wait for that operation to finish or retry shortly.`,
					reasonZh: `原任务的隔离目录正在被合并、丢弃或验收占用（${expected.path}），本轮返工未登记、未发出。请等该操作结束或稍后重试。`,
				};
			}
			throw error;
		}
		try {
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== expected.path || current.createdAt !== expected.createdAt || !existsSync(expected.path)) {
				return {
					ok: false,
					reason: `the worktree of the previous task is gone or was replaced (${expected.path}); this rework round was neither registered nor sent. Assign the task again, or restore that isolation directory first.`,
					reasonZh: `原任务的 worktree 已不存在或已被替换（${expected.path}），本轮返工未登记、未发出。请重新派活，或先恢复该隔离目录。`,
				};
			}
			return { ok: true, value: run() };
		} finally {
			release();
		}
	}

	/** Unified wording for a resident member in flight: shared between the source record and the record at targetDir, keeping merge/drop criteria single-sourced. */
	private residentHoldersNote(activeHolders: string[], verb: BilingualMessage): BilingualMessage {
		return {
			en: `resident member(s) ${activeHolders.join(", ")} are still running or waiting. Wait until they are idle before ${verb.en}, to avoid interrupting live sessions.`,
			zh: `驻留成员 ${activeHolders.join("、")} 仍在执行或等待中。请等其空闲（idle）后再${verb.zh}，避免中断在途会话。`,
		};
	}

	/**
	 * Read-only precheck for merge / drop: reject a doomed operation **before** releasing any member directory binding,
	 * avoiding the pointless side effect "kick an in-flight member out of the isolated directory, then reject because the task is unfinished".
	 */
	precheckSettle(
		taskId: string,
		action: "merge" | "drop",
		options: {
			force?: boolean;
			mainWriter?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			isMemberActive?: (member: string) => boolean;
			/**
			 * The **verified member identity** of this operation's initiator, limited to entries where "that member's session synchronously waits for the receipt"
			 * (`runtime-delivery`'s member RPC: roster generation already verified).
			 *
			 * The residency criterion of the target department tree must distinguish "initiator merging itself" from "someone else resident": a manager merging a subordinate's
			 * branch inside its own turn always has `isMemberActive(manager)` true, and without the distinction the department main flow would be blocked by its own
			 * in-flight state. When the initiator really is the resident of that directory, this merge is issued synchronously by it and its own session is blocked waiting
			 * for the receipt, so no other copy of itself writes that directory concurrently — allowed; every other resident is still refused.
			 *
			 * **CLI / boss tools must not pass it**: the front-end has no verifiable member identity, `focus` and similar UI state is not an
			 * actor, and filling requester with it would let anyone impersonate the resident manager by focus; omitting it fails closed.
			 */
			requester?: string;
			/** Non-destructive incremental merge of a department main branch (keeps worktree/branch/residents/child worktrees intact). */
			keepWorktree?: boolean;
			/**
			 * Linear per-unit replay (`strategy: "linear"` / `units`): like an incremental merge it only reads the source
			 * department branch and never mutates or removes its worktree, so source residents/claims/dependents are not
			 * checked here; the target checkout residency and main-directory writer mutex still apply because replay rewrites target.
			 */
			linear?: boolean;
			/** Verified ancestor commit SHA/ref on a department branch to promote incrementally (implies `keepWorktree: true`). */
			commit?: string;
			/** Snapshot worktree IDs currently occupied by a running `bg_task` (refused on `drop`). */
			busySnapshotIds?: ReadonlySet<string>;
		} = {},
	): BilingualMessage | undefined {
		const record = this.worktreeOf(taskId);
		if (!record) return undefined;
		if (action === "merge" && isScratchWorktree(record)) {
			return {
				en: `refusing to merge experimental scratch worktree ${taskId}: scratch worktrees are disposable experiments and cannot be merged directly. Cherry-pick or apply desired changes into the task worktree, or drop the scratch worktree.`,
				zh: `拒绝直接合并实验性 scratch 工作树 ${taskId}：实验工作树仅用于临时尝试，不能直接合入主干或部门分支；请将有效改动 cherry-pick / 迁移到任务工作树，或直接 drop 清理该实验工作树。`,
			};
		}
		if (isSnapshotWorktree(record)) {
			if (action === "merge") {
				return {
					en: `refusing to merge integration snapshot ${taskId}: snapshots are disposable detached verification checkouts and cannot be merged directly. Merge the source workflows via finish_wf({ items: [...] }) or worktree({ action: "merge" }), then drop ${taskId}.`,
					zh: `拒绝直接合并集成快照 ${taskId}：快照是一次性分离验证目录，不能直接合入；请通过 finish_wf 或 worktree merge 合入源工作流后，再 drop 清理 ${taskId}。`,
				};
			}
			if (action === "drop" && options.busySnapshotIds?.has(taskId)) {
				return {
					en: `refusing to drop integration snapshot ${taskId}: a background command (bg_task) is still running inside it. Wait for it to finish or cancel it via bg_task({ action: "cancel" }) first.`,
					zh: `拒绝丢弃集成快照 ${taskId}：其中仍有正在运行的后台任务（bg_task），请等待结束或先取消后再清理。`,
				};
			}
		}
		const requestedCommit = action === "merge" ? options.commit?.trim() || undefined : undefined;
		const incremental =
			action === "merge" && (options.keepWorktree === true || requestedCommit !== undefined || options.linear === true);
		if (incremental && !isDepartmentWorktree(record)) {
			return {
				en: `refusing to merge ${taskId}: incremental merge (keepWorktree/commit) is only supported for department main-branch worktrees.`,
				zh: `拒绝合并 ${taskId}：增量保留合并（keepWorktree/commit）仅支持部门主分支工作树。`,
			};
		}
		if (requestedCommit?.startsWith("-")) {
			return {
				en: `refusing to merge ${taskId}: invalid commit ref "${requestedCommit}".`,
				zh: `拒绝合并 ${taskId}：无效的提交引用 "${requestedCommit}"。`,
			};
		}
		let resolved: ReturnType<typeof resolveMergeTarget> | undefined;
		let targetRecord: WorktreeRecord | undefined;
		if (action === "merge") {
			// Strategy/target parameter conflicts must be rejected before the confirmation dialog, release-dir or any other change (same judgement as mergeWorktree).
			resolved = resolveMergeTarget(record, {
				...(options.targetDir ? { targetDir: options.targetDir } : {}),
				...(options.strategy ? { strategy: options.strategy } : {}),
			});
			if (!resolved.ok) return { en: resolved.reason, zh: resolved.reasonZh ?? resolved.reason };
			const writer = this.mainWriterRefusal(resolved.plan.isNested, options);
			if (writer) return writer;
			// A nested merge rewrites targetDir in place; if the target is a managed department worktree, the same residency criterion as drop applies:
			// merging while its resident manager is still executing/waiting writes straight into its live directory (merge only holds the shared lock, which residency allows),
			// so residency protection must cover both the source record and the target record, not just block tree deletion without blocking rewrites.
			targetRecord = this.targetWorktreeFor(record, resolved.plan, options.targetDir !== undefined);
		}
		if (!incremental && (action === "merge" || !options.force)) {
			const claim = this.executionClaimRefusal(taskId);
			if (claim) return claim;
		}
		if (options.isMemberActive) {
			const activeHoldersOf = (dir: string): string[] =>
				this.holdersOf(dir).filter((member) => options.isMemberActive!(member));
			// Non-destructive incremental merge reads strictly from committed git refs and never mutates or removes `record.path`,
			// so active resident managers inside the source department worktree are safe and do not block Land-and-Split promotion.
			if (!incremental && isDepartmentWorktree(record)) {
				const activeHolders = activeHoldersOf(record.path);
				if (activeHolders.length > 0) {
					const verb = action === "merge" ? MERGE_VERB : DROP_VERB;
					const note = this.residentHoldersNote(activeHolders, verb);
					return { en: `refusing to ${verb.en} ${taskId}: ${note.en}`, zh: `拒绝${verb.zh} ${taskId}：${note.zh}` };
				}
			}
			if (!incremental && action === "merge" && !isDepartmentWorktree(record)) {
				const ledgerRow = readTaskLedger(this.paths).get(taskId);
				let delivered = Boolean(ledgerRow && (ledgerRow.state === "pending_review" || ledgerRow.reportedDone === true));
				if (!delivered) {
						try {
						const wf = ownWorkflow(readWorkflowLedger(this.paths), taskId);
						if (wf && wf.status === "awaiting_settlement" && !Object.values(wf.nodes).some((n) => n.state === "running")) {
							delivered = true;
						}
					} catch {
						// Best-effort workflow state check.
					}
				}
				if (!delivered) {
					const activeHolders = activeHoldersOf(record.path);
					if (activeHolders.length > 0) {
						return {
							en: `refusing to merge ${taskId}: task ${taskId} is not finished yet (${activeHolders.join(", ")} is still actively working in ${record.path}); wait for deliver before merging.`,
							zh: `拒绝合并 ${taskId}：任务 ${taskId} 还未完成（${activeHolders.join("、")} 仍在 ${record.path} 中执行该任务），请等成员 deliver 交付后再合并。`,
						};
					}
				}
			}
			if (
				action === "merge" &&
				targetRecord &&
				targetRecord.taskId !== record.taskId &&
				isDepartmentWorktree(targetRecord)
			) {
				// The initiator itself is not an "other resident": a manager merging itself issues it synchronously and is waiting for the receipt, never writing the directory concurrently.
				const otherHolders = activeHoldersOf(targetRecord.path).filter((member) => member !== options.requester);
				if (otherHolders.length > 0) {
					const note = this.residentHoldersNote(otherHolders, MERGE_VERB);
					return {
						en: `refusing to merge ${taskId}: the merge target ${targetRecord.taskId} (${targetRecord.path}) ${note.en}`,
						zh: `拒绝合并 ${taskId}：合并目标 ${targetRecord.taskId}（${targetRecord.path}）${note.zh}`,
					};
				}
			}
		}
		if (!incremental) {
			const dependents = this.dependentsRefusal(taskId, action === "merge" ? MERGE_VERB : DROP_VERB);
			if (dependents) return dependents;
		}
		if (action === "drop" && !options.force && !isScratchWorktree(record) && !isSnapshotWorktree(record)) {
			return this.discardDeliveryRefusal(record);
		}
		return undefined;
	}

	/**
	 * Execute merge / drop safely:
	 * 1. Run the read-only precheck first (in-flight tasks, active resident managers, subordinate dependencies, effective content, main-directory writers); nothing happens if it fails;
	 * 2. Release resident members (managers) only for **department main-branch worktrees**; task isolation directories never get anyone kicked out here;
	 * 3. When the operation fails and the worktree still stands, rebind the members just released so the manager does not lose the department directory for nothing.
	 */
	async settleWorktree(
		taskId: string,
		action: "merge" | "drop",
		run: () => WorktreeReply,
		options: {
			force?: boolean;
			mainWriter?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			isMemberActive?: (member: string) => boolean;
			/** Operation initiator (see `precheckSettle`): used only to exempt the target tree's own resident, never to relax other residents' protection. */
			requester?: string;
			keepWorktree?: boolean;
			commit?: string;
			busySnapshotIds?: ReadonlySet<string>;
			shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
		} = {},
	): Promise<WorktreeReply> {
		const prev = this.settleChain;
		let release!: () => void;
		this.settleChain = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.activeSettles += 1;
		try {
			await prev;
			return await this.executeSettleWorktree(taskId, action, run, options);
		} finally {
			this.activeSettles = Math.max(0, this.activeSettles - 1);
			release();
		}
	}

	private async executeSettleWorktree(
		taskId: string,
		action: "merge" | "drop",
		run: () => WorktreeReply,
		options: {
			force?: boolean;
			mainWriter?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			isMemberActive?: (member: string) => boolean;
			requester?: string;
			keepWorktree?: boolean;
			commit?: string;
			busySnapshotIds?: ReadonlySet<string>;
			shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
		} = {},
	): Promise<WorktreeReply> {
		const refusal = this.precheckSettle(taskId, action, options);
		if (refusal) return { ok: false, message: refusal.en, messageZh: refusal.zh };
		const record = this.worktreeOf(taskId);
		const incremental = action === "merge" && (options.keepWorktree === true || Boolean(options.commit?.trim()));
		// Incremental merge keeps the department worktree intact and never evicts active resident managers.
		const holders = !incremental && record && isDepartmentWorktree(record) ? this.holdersOf(record.path) : [];
		const released: string[] = [];
		for (const member of holders) {
			const warn = await this.releaseWorktree(member);
			if (warn) {
				const restore = record
					? await this.rebindHolders(released, taskId, options.shouldRebind)
					: { en: "", zh: "" };
				const verb = action === "merge" ? MERGE_VERB : DROP_VERB;
				return {
					ok: false,
					message: `failed to release the worktree claim before ${verb.en}: ${warn}${restore.en}`,
					messageZh: `${verb.zh}前释放工作树占用失败：${warn}${restore.zh}`,
				};
			}
			released.push(member);
		}
		const result = run();
		if (result.ok && record && !isDepartmentWorktree(record) && !isScratchWorktree(record) && !isSnapshotWorktree(record)) {
			// Task settled (merged or dropped): unconditionally reclaim any experimental scratch worktrees created for it.
			this.cleanupScratchWorktrees((entry) => entry.ownerTaskId === taskId);
		}
		if (released.length === 0) return result;
		const restore = await this.rebindHolders(released, taskId, options.shouldRebind);
		// Success does not mean the scene is cleaned: zero-commit squash, ignored deliverables and `strategy: "no-ff"` keeping history all leave directory and branch behind.
		// Silently moving the manager back to the main directory then leaves it unable to work (manager guard blocks direct writes in the root repo), and the receipt must state ownership.
		const rebound = released.filter((member) => this.boundWorktrees.has(member));
		const reboundEn = rebound.length > 0 ? `\nThe worktree was kept and the resident members were rebound: ${rebound.join(", ")}` : "";
		const reboundZh = rebound.length > 0 ? `\n现场保留，驻留成员已重新绑定：${rebound.join("、")}` : "";
		const messageZh = `${result.messageZh ?? ""}${reboundZh}${restore.zh}`;
		return {
			...result,
			message: `${result.message}${reboundEn}${restore.en}`,
			...(messageZh === "" ? {} : { messageZh }),
		};
	}

	/** After a failed operation, rebind still-eligible resident members to the worktree that still exists; returns a note to append for the caller (empty string on success). */
	private async rebindHolders(
		members: string[],
		taskId: string,
		shouldRebind?: (member: string, record: WorktreeRecord) => boolean,
	): Promise<BilingualMessage> {
		if (members.length === 0) return { en: "", zh: "" };
		const record = this.worktreeOf(taskId);
		if (!record || !existsSync(record.path)) return { en: "", zh: "" };
		const warnings: string[] = [];
		for (const member of members) {
			if (this.boundWorktrees.has(member)) continue;
			if (shouldRebind && !shouldRebind(member, record)) continue;
			const warn = await this.bindMemberWorktree(member, record);
			if (warn) warnings.push(`${member}：${warn}`);
		}
		return warnings.length > 0
			? {
					en: `\n[note] could not restore the resident members to ${record.path}; they need to call worktree({ action: "init" }) again:\n${warnings.join("\n")}`,
					zh: `\n[提示] 未能把驻留成员恢复到 ${record.path}，需其重新调 worktree({ action: "init" })：\n${warnings.join("\n")}`,
				}
			: { en: "", zh: "" };
	}

	/** Structured list: callers that act on an empty-looking list must inspect `probeFailures` instead of assuming there are no worktrees. */
	worktreeListDetailed(): WorktreeListResult {
		return loadWorktreesDetailed(this.cwd, this.paths.teamName);
	}

	/** Array compatibility wrapper for read-only lookups; cleanup paths use `worktreeListDetailed` so probe failures are reported. */
	worktreeList(): WorktreeRecord[] {
		return this.worktreeListDetailed().records;
	}

	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return loadWorktreeById(this.cwd, taskId, this.paths.teamName);
	}

	/** Find the currently active department main-branch worktree of a department (undefined when none). */
	departmentWorktreeOf(department: string): WorktreeRecord | undefined {
		const name = department.trim();
		if (!name) return undefined;
		const id = departmentWorktreeId(name);
		const rec = this.worktreeOf(id);
		return rec && (isDepartmentWorktree(rec) || rec.department === name) ? rec : undefined;
	}

	/**
	 * Wait for a concurrent winner to land the department main branch on disk (directory checked out, branch and record agreeing).
	 *
	 * Called only after tree creation failed: at that point no ready department tree is in the record, so a ready record read here is necessarily
	 * someone else's result; return idempotently as `created:false` instead of making the caller retry by hand.
	 */
	private awaitRacedDepartmentWorktree(taskId: string): WorktreeRecord | undefined {
		const deadline = Date.now() + DEPARTMENT_CREATE_WAIT_MS;
		for (;;) {
			const record = this.worktreeOf(taskId);
			if (record && existsSync(record.path)) {
				const branch = probeWorktreeBranch(record.path);
				if (branch.state === "unknown") {
					throw new WorktreeError(
						`cannot verify the branch of the department worktree ${record.path} while waiting for a concurrent winner (${branch.detail})`,
						`在等待并发创建结果时无法确认部门工作树 ${record.path} 的分支状态（${branch.detailZh}）`,
					);
				}
				if (!record.branch || (branch.state === "branch" && branch.branch === record.branch)) return record;
			}
			if (Date.now() >= deadline) return undefined;
			sleepMs(DEPARTMENT_CREATE_POLL_MS);
		}
	}

	/**
	 * Lazily create the department main branch and department worktree on demand (idempotent):
	 * - A first-level department is cut from the root repo's current branch;
	 * - A second-level (or deeper) child department first ensures the parent department main branch is ready, then cuts from it, forming a strictly nested branch tree.
	 */
	ensureDepartmentWorktree(
		department: string,
		team: Team,
		options: { owner?: string; assigner?: string } = {},
	):
	| { ok: true; record: WorktreeRecord; created: boolean; message: string; messageZh?: string }
	| { ok: false; message: string; messageZh?: string } {
		const name = department.trim();
		if (!name) {
			return { ok: false, ...msg("the department name is empty; cannot create a department main branch.", "部门名不能为空，无法建立部门主分支。") };
		}
		const repoProbe = probeRepo(this.cwd);
		if (repoProbe.state === "unknown") {
			return {
				ok: false,
				...msg(
					`cannot verify the Git state of ${this.cwd}; refusing to treat it as a non-repository (${repoProbe.detail})`,
					`无法确认 ${this.cwd} 的 Git 状态，拒绝把它当作非仓库处理（${repoProbe.detail}）`,
				),
			};
		}
		if (repoProbe.state === "not-git") {
			return { ok: false, ...msg("the current directory is not a git repository; no department main branch is needed.", "当前目录不是 git 仓库，无需建立部门主分支。") };
		}
		const existing = this.departmentWorktreeOf(name);
		if (existing) {
			if (existsSync(existing.path)) {
				return {
					ok: true,
					record: existing,
					created: false,
					...msg(
						`the "${name}" department main branch is ready: ${existing.branch} (baseline ${existing.base || "unknown"}, dir ${existing.path})`,
						`部门「${name}」主分支已就绪：${existing.branch}（基线 ${existing.base || "未知"}，目录 ${existing.path}）`,
					),
				};
			}
			// The index exists but the worktree directory is gone: re-verify the state under the exclusive lock —
			// 1) if subordinate dependencies or unmerged commits on the branch remain, never silently delete the scene; report it clearly for review or cleanup;
			// 2) if confirmed invalid (no unmerged commits and no subordinate dependencies), auto-clean the stale registration and empty branch, then rebuild, avoiding a permanent block.
			const lockPath = worktreeLockFile(existing.stateRoot ?? this.cwd, existing.taskId, this.paths.teamName);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				const current = this.departmentWorktreeOf(name);
				if (current && existsSync(current.path)) {
					return {
						ok: true,
						record: current,
						created: false,
						...msg(
							`the "${name}" department main branch is ready: ${current.branch} (baseline ${current.base || "unknown"}, dir ${current.path})`,
							`部门「${name}」主分支已就绪：${current.branch}（基线 ${current.base || "未知"}，目录 ${current.path}）`,
						),
					};
				}
				if (current) {
					const dependents = this.dependentWorktrees(current.taskId);
					if (dependents.length > 0) {
						return {
							ok: false,
							...msg(
								`the "${name}" department main branch directory is gone (${current.path}) but ${dependents.length} dependent worktrees still use it as their baseline (${dependents.map((entry) => entry.taskId).join(", ")}); cannot rebuild directly — handle those dependent worktrees first, then rebuild or clean up.`,
								`部门「${name}」主分支目录已不存在（${current.path}），但仍有 ${dependents.length} 个下级工作树以它为基线（${dependents.map((entry) => entry.taskId).join("、")}），无法直接重建；请先处理这些下级工作树后再重建或清理。`,
							),
						};
					}
					const validity = inspectWorktreeValidity(current);
					if (validity.valid) {
						return {
							ok: false,
							...msg(
								`the "${name}" department main branch directory is gone (${current.path}) but branch ${current.branch || "(no branch)"} still holds valid state (${validity.reason}); refusing to overwrite-rebuild to avoid losing changes — verify the branch and restore manually, or run worktree drop ${current.taskId} --force after confirming it is obsolete.`,
								`部门「${name}」主分支目录已不存在（${current.path}），但分支 ${current.branch || "(无分支)"} 仍保留有效状态（${validity.reason}），为防止丢失改动已拒绝覆盖重建；请先核对分支后手动恢复，或确认废弃后执行 worktree drop ${current.taskId} --force。`,
							),
						};
					}
					const cleaned = removeWorktree(current, { force: true, teamName: this.paths.teamName });
					if (!cleaned.ok) {
						return {
							ok: false,
							...msg(
								`the "${name}" department main branch directory is gone (${current.path}) and cleaning up the stale record failed: ${cleaned.reason ?? "unknown reason"}`,
								`部门「${name}」主分支目录已不存在（${current.path}），且清理失联记录失败：${cleaned.reason ?? "未知原因"}`,
							),
						};
					}
				}
			} catch (error) {
				if (error instanceof ProjectBusyError) {
					return {
						ok: false,
						...msg(
							`the "${name}" department main branch worktree ${existing.taskId} is busy or being cleaned up; retry later.`,
							`部门「${name}」主分支工作树 ${existing.taskId} 正在被使用或清理，稍后再试。`,
						),
					};
				}
				return { ok: false, message: (error as Error).message };
			} finally {
				release?.();
			}
		}
		const parentDept = parentOf(team, name);
		let parentRecord: WorktreeRecord | undefined;
		if (parentDept) {
			const ensuredParent = this.ensureDepartmentWorktree(parentDept, team);
			if (!ensuredParent.ok) return ensuredParent;
			parentRecord = ensuredParent.record;
		}
		const deptId = departmentWorktreeId(name);
		const owner = options.owner ?? departmentBy(team, name)?.manager;
		const assigner = options.assigner ?? (parentDept ? departmentBy(team, parentDept)?.manager : "boss");
		try {
			const record = createWorktree({
				root: this.cwd,
				taskId: deptId,
				teamName: this.paths.teamName,
				allowDirty: true,
				kind: "department",
				department: name,
				...(owner ? { owner } : {}),
				...(assigner ? { assigner } : {}),
				...(parentRecord ? { baseDir: parentRecord.path, parentTaskId: parentRecord.taskId } : {}),
			});
			return {
				ok: true,
				record,
				created: true,
				...msg(
					`created the main branch ${record.branch} for department "${name}" (baseline ${record.base}, dir ${record.path})`,
					`已为部门「${name}」建立主分支 ${record.branch}（基线 ${record.base}，目录 ${record.path}）`,
				),
			};
		} catch (error) {
			// Reaching here means no ready record existed before the call: a ready department tree read now necessarily comes from a concurrent winner (another front-end/process
			// running `git worktree add`). The department main branch is an idempotent resource; the loser must not fail assignment or `worktree init` just because it lost one race.
			const raced = this.awaitRacedDepartmentWorktree(deptId);
			if (raced) {
				return {
					ok: true,
					record: raced,
					created: false,
					...msg(
						`the "${name}" department main branch is already ready (created by a concurrent process): ${raced.branch} (dir ${raced.path})`,
						`部门「${name}」主分支已由并发进程建成就绪：${raced.branch}（目录 ${raced.path}）`,
					),
				};
			}
			return {
				ok: false,
				...msg(`failed to create the "${name}" department main branch: ${(error as Error).message}`, `建立部门「${name}」主分支失败：${(error as Error).message}`),
			};
		}
	}

	/**
	 * Bring the superior baseline branch's latest commits into a department (`dept-*`) or workflow (`wf-*`) worktree,
	 * or cleanly abort an in-progress sync merge (`abort: true`).
	 */
	syncWorktree(taskId: string, options: SyncWorktreeOptions = {}): SyncWorktreeResult {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, ...msg(`worktree not found: ${taskId}`, `未找到工作树：${taskId}`) };
		if (isScratchWorktree(record)) {
			return {
				ok: false,
				...msg(
					`Refused: worktree sync only supports workflow (wf-*) and department (dept-*) worktrees, not experimental scratch worktree ${taskId}.`,
					`拒绝：worktree sync 仅支持流水线（wf-*）和部门（dept-*）工作树，不支持实验性草稿工作树 ${taskId}。`,
				),
			};
		}
		if (isSnapshotWorktree(record)) {
			return {
				ok: false,
				...msg(
					`Refused: worktree sync only supports workflow (wf-*) and department (dept-*) worktrees, not integration snapshot ${taskId}. Create a fresh snapshot via worktree({ action: "snapshot", ... }) instead.`,
					`拒绝：worktree sync 仅支持流水线（wf-*）和部门（dept-*）工作树，不支持集成快照 ${taskId}；如需基于最新基线验证，请重新调用 worktree({ action: "snapshot", ... })。`,
				),
			};
		}
		const isDept = isDepartmentWorktree(record);
		if (!isDept) {
			const claim = this.executionClaimRefusal(taskId);
			if (claim) {
				return {
					ok: false,
					...msg(`Refused to sync ${taskId}: ${claim.en}`, `拒绝同步 ${taskId}：${claim.zh}`),
				};
			}
		}
		const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		const gitLockPath = worktreeGitLockFile(record.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		let releaseGit: (() => void) | undefined;
		try {
			// Department worktrees use a shared checkout lock so a manager resident inside `dept-*` can self-sync while excluding boss's merge/drop;
			// workflow (`wf-*`) worktrees take an exclusive checkout lock because no member step may run while the baseline is moving.
			release = acquireWorktreeLock(lockPath, isDept ? "shared" : "exclusive");
			releaseGit = acquireWorktreeLock(gitLockPath, "exclusive");
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== record.path) {
				return { ok: false, ...msg(`worktree ${taskId} record has changed; refresh and retry.`, `工作树 ${taskId} 记录已变化，请刷新后重试。`) };
			}
			if (!isDept) {
				const claim = this.executionClaimRefusal(taskId);
				if (claim) {
					return {
						ok: false,
						...msg(`Refused to sync ${taskId}: ${claim.en}`, `拒绝同步 ${taskId}：${claim.zh}`),
					};
				}
			}
			if (options.abort === true) {
				const aborted = abortWorktreeSync(current);
				if (!aborted.ok) {
					return {
						ok: false,
						...(aborted.fromBranch ? { fromBranch: aborted.fromBranch } : {}),
						...msg(
							`failed to abort sync merge on ${taskId}: ${aborted.reason ?? "unknown reason"}`,
							`中止 ${taskId} 的同步合并失败：${aborted.reasonZh ?? aborted.reason ?? "未知原因"}`,
						),
					};
				}
				return {
					ok: true,
					aborted: true,
					...(aborted.fromBranch ? { fromBranch: aborted.fromBranch } : {}),
					...(aborted.commit ? { commit: aborted.commit } : {}),
					...msg(
						`aborted in-progress sync merge on ${current.branch}; restored clean pre-sync state (${aborted.commit ?? "HEAD"}, dir ${current.path}).`,
						`已中止 ${current.branch} 上进行中的同步合并，恢复到同步前干净状态（${aborted.commit ?? "HEAD"}，目录 ${current.path}）。`,
					),
				};
			}
			const abortOnConflict = isDept ? options.onConflict === "abort" : options.onConflict !== "keep";
			const synced = syncWorktree(current, {
				...(options.fromBranch ? { fromBranch: options.fromBranch } : {}),
				abortOnConflict,
				...(isDept
					? {}
					: {
							autoCheckpoint: true,
							checkpointMessage: `steward(${taskId}/pre-sync): checkpoint before sync`,
						}),
			});
			const baseLabel = synced.fromBranch ?? current.base;
			if (!synced.ok) {
				const conflicts = synced.conflicting?.length
					? `\nconflicting files:\n${synced.conflicting.map((f) => `- ${f}`).join("\n")}`
					: "";
				const conflictsZh = synced.conflicting?.length
					? `\n冲突文件：\n${synced.conflicting.map((f) => `- ${f}`).join("\n")}`
					: "";
				if (synced.conflictAborted) {
					const hintEn = isDept
						? `\nWorktree stays clean at its pre-sync state. Omit onConflict (or pass onConflict: "keep") to keep conflict markers in ${current.path} for manual resolution.`
						: `\nWorktree stays clean at its pre-sync state. Pass onConflict: "keep" to leave conflict markers in ${current.path} for a rework round to resolve.`;
					const hintZh = isDept
						? `\n工作树已保持同步前干净状态；若需在 ${current.path} 保留冲突标记手工解决，请省略 onConflict 或传 onConflict: "keep"。`
						: `\n工作树已保持同步前干净状态；若需在 ${current.path} 保留冲突标记并派返工解决，请传 onConflict: "keep"。`;
					return {
						ok: false,
						conflictAborted: true,
						...(synced.conflicting ? { conflicting: synced.conflicting } : {}),
						...(baseLabel ? { fromBranch: baseLabel } : {}),
						...(synced.fromCommit ? { fromCommit: synced.fromCommit } : {}),
						...(synced.checkpointed ? { checkpointed: true } : {}),
						...msg(
							`sync conflict against ${baseLabel} (rolled back cleanly):${conflicts}\n${synced.reason ?? "unknown reason"}${hintEn}`,
							`与上级基线 ${baseLabel} 同步冲突（已干净回滚）：${conflictsZh}\n${synced.reasonZh ?? synced.reason ?? "未知原因"}${hintZh}`,
						),
					};
				}
				if (synced.conflictKept) {
					const hintEn = isDept
						? `\nResolve conflicts in ${current.path} or pass abort: true to roll back.`
						: `\nConflict markers kept in ${current.path}. Dispatch a rework round via create_wf({ wfId: "${taskId}", ... }) to resolve them (Host completes the merge commit on deliver), or run worktree({ action: "sync", id: "${taskId}", abort: true }) to roll back.`;
					const hintZh = isDept
						? `\n请在 ${current.path} 解决冲突，或传 abort: true 回滚。`
						: `\n冲突标记已保留在 ${current.path}：可派返工 create_wf({ wfId: "${taskId}", ... }) 解决（成员 deliver 时由 Host 自动完成合并提交），或传 abort: true 回滚。`;
					return {
						ok: false,
						conflictKept: true,
						...(synced.conflicting ? { conflicting: synced.conflicting } : {}),
						...(baseLabel ? { fromBranch: baseLabel } : {}),
						...(synced.fromCommit ? { fromCommit: synced.fromCommit } : {}),
						...(synced.checkpointed ? { checkpointed: true } : {}),
						...msg(
							`sync conflict against ${baseLabel}; conflict markers kept in ${current.path}:${conflicts}\n${synced.reason ?? "unknown reason"}${hintEn}`,
							`同步上级基线 ${baseLabel} 发生冲突，现场保留在 ${current.path}：${conflictsZh}\n${synced.reasonZh ?? synced.reason ?? "未知原因"}${hintZh}`,
						),
					};
				}
				return {
					ok: false,
					...(synced.conflicting ? { conflicting: synced.conflicting } : {}),
					...(baseLabel ? { fromBranch: baseLabel } : {}),
					...(synced.fromCommit ? { fromCommit: synced.fromCommit } : {}),
					...(synced.checkpointed ? { checkpointed: true } : {}),
					...msg(
						`failed to sync the upstream baseline ${baseLabel}; the worktree is kept at ${current.path}:\n${synced.reason ?? "unknown reason"}${conflicts}`,
						`同步上级基线 ${baseLabel} 失败，现场保留在 ${current.path}：\n${synced.reasonZh ?? synced.reason ?? "未知原因"}${conflictsZh}`,
					),
				};
			}
			if (synced.alreadyUpToDate) {
				const cpNoteEn = synced.checkpointed ? " (checkpointed uncommitted changes first)" : "";
				const cpNoteZh = synced.checkpointed ? "（已先为未提交改动打检查点）" : "";
				return {
					ok: true,
					alreadyUpToDate: true,
					...(baseLabel ? { fromBranch: baseLabel } : {}),
					...(synced.fromCommit ? { fromCommit: synced.fromCommit } : {}),
					...(synced.commit ? { commit: synced.commit } : {}),
					...(synced.checkpointed ? { checkpointed: true } : {}),
					...msg(
						`${current.branch} already contains all the latest commits of the upstream baseline ${baseLabel} (${synced.commit ?? "HEAD"}); no sync needed${cpNoteEn}.`,
						`${current.branch} 已包含上级基线 ${baseLabel} 的全部最新提交（${synced.commit ?? "HEAD"}），无需同步${cpNoteZh}。`,
					),
				};
			}
			const cpNoteEn = synced.checkpointed ? "; checkpointed uncommitted changes first" : "";
			const cpNoteZh = synced.checkpointed ? "，已先为未提交改动打检查点" : "";
			const staleNoteEn = isDept ? "" : " Prior round verification checks are now marked stale.";
			const staleNoteZh = isDept ? "" : " 本轮此前的验证结果已标记为过期。";
			return {
				ok: true,
				alreadyUpToDate: false,
				...(baseLabel ? { fromBranch: baseLabel } : {}),
				...(synced.fromCommit ? { fromCommit: synced.fromCommit } : {}),
				...(synced.commit ? { commit: synced.commit } : {}),
				...(synced.checkpointed ? { checkpointed: true } : {}),
				...msg(
					`synced ${current.branch} to the latest commits of the upstream baseline ${baseLabel}${synced.fromCommit ? `@${synced.fromCommit}` : ""} (HEAD ${synced.commit ?? "?"}, dir ${current.path}${cpNoteEn}).${staleNoteEn}`,
					`已将上级基线 ${baseLabel}${synced.fromCommit ? `@${synced.fromCommit}` : ""} 最新提交同步至 ${current.branch}（HEAD ${synced.commit ?? "?"}，目录 ${current.path}${cpNoteZh}）。${staleNoteZh}`,
				),
			};
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				return {
					ok: false,
					...msg(`worktree ${taskId} is being reviewed/merged, synced or cleaned up; retry later.`, `工作树 ${taskId} 正在被验收合并、同步或清理，稍后再试。`),
				};
			}
			return { ok: false, message: (error as Error).message };
		} finally {
			releaseGit?.();
			release?.();
		}
	}

	/**
	 * Derive the department an isolated worktree belongs to (empty string `""` means directly under boss; `undefined` means ownership cannot be determined).
	 * Fail closed for manager permissions: allowed only when the department is clearly its own; refuse when ownership is unknown.
	 */
	resolveWorktreeDepartment(record: WorktreeRecord, team: Team, taskStore?: TaskStore): string | undefined {
		if (record.department !== undefined) return record.department.trim();
		const lookupMemberDept = (name: string | undefined): string | undefined => {
			if (!name) return undefined;
			const active = team.members[name];
			if (active) return (active.department ?? "").trim();
			const recalled = team.recalls?.find((entry) => entry.name === name)?.member;
			if (recalled) return (recalled.department ?? "").trim();
			return undefined;
		};
		const taskRec = taskStore?.get(record.taskId);
		if (taskRec) {
			const dept = lookupMemberDept(taskRec.target) ?? taskRec.assignerDepartment;
			if (dept !== undefined) return dept.trim();
		}
		if (record.owner) {
			const dept = lookupMemberDept(record.owner);
			if (dept !== undefined) return dept.trim();
		}
		const ownerSession = record.owner
			? (team.members[record.owner]?.sessionFile ??
				team.recalls?.find((entry) => entry.name === record.owner)?.member.sessionFile)
			: undefined;
		// Read-side degradation: the department lookup only enriches a verdict, so an escaped member directory falls back to
		// the team-level file instead of aborting the resolver (the write side keeps `reportFile` strict).
		const rpt =
			taskRec?.reportPath ??
			reportFileIfInside(this.paths, record.taskId, record.owner, record.ownerGeneration ?? 1, ownerSession) ??
			reportFile(this.paths, record.taskId);
		const raw = readRegularFileSync(rpt);
		if (raw !== undefined) {
			try {
				const match =
					/^- member:\s*(\S+)/m.exec(raw) ??
					/^- Author:\s*(?:.+?\()?\b([a-zA-Z0-9_-]+)(?:,\s*[a-z]+|\s*\([a-z]+\))\)?$/m.exec(raw);
				const dept = lookupMemberDept(match?.[1]);
				if (dept !== undefined) return dept.trim();
			} catch {
				// Keep failing closed when the report cannot be read.
			}
		}
		return undefined;
	}

	inspectWorktree(
		taskId: string,
		options?: WorktreeShowOptions,
	): { ok: boolean; message: string; messageZh?: string; diff?: string } {
		const record = this.worktreeOf(taskId);
		if (!record) {
			return {
				ok: false,
				...msg(`task ${taskId} has no isolated checkout (it may be running in the main directory)`, `任务 ${taskId} 没有隔离 checkout（它可能就在主目录跑的）`),
			};
		}
		if (!existsSync(record.path)) {
			return {
				ok: false,
				...msg(
					`the checkout is gone from ${record.path}; the remaining branch ${record.branch} can be inspected or dropped separately.`,
					`checkout 已不在 ${record.path}，剩余分支 ${record.branch} 可以单独检查或丢弃。`,
				),
			};
		}
		const detail = options?.detail ?? "full";
		if (detail === "summary" && (options?.offset !== undefined || options?.limit !== undefined)) {
			return {
				ok: false,
				...msg(
					'Refused: worktree show cannot combine detail="summary" with offset or limit (omit detail or pass detail="full" to paginate diff lines).',
					'已拒绝：worktree show 不能把 detail="summary" 与 offset 或 limit 混用（请省略 detail 或传 detail="full" 进行 diff 分页）。',
				),
			};
		}
		let files: string[] | undefined;
		if (options?.files !== undefined) {
			if (options.files.length === 0) {
				return {
					ok: false,
					...msg("Refused: worktree show files must contain at least one path.", "已拒绝：worktree show 的 files 至少需要一个文件路径。"),
				};
			}
			const checkedFiles = normalizeWorktreeShowFiles(options.files);
			if (!checkedFiles.ok) {
				return { ok: false, ...msg(checkedFiles.message, checkedFiles.messageZh) };
			}
			files = checkedFiles.files;
		}
		let include: WorktreeShowOptions["include"];
		if (options?.include !== undefined) {
			const checkedInclude = normalizeWorktreeShowInclude(options.include);
			if (!checkedInclude.ok) {
				return { ok: false, ...msg(checkedInclude.message, checkedInclude.messageZh) };
			}
			include = checkedInclude.categories;
		}
		if (options?.offset !== undefined && (!Number.isFinite(options.offset) || options.offset < 0 || !Number.isInteger(options.offset))) {
			return {
				ok: false,
				...msg("Refused: worktree show offset must be a non-negative integer.", "已拒绝：worktree show 的 offset 必须是非负整数。"),
			};
		}
		if (options?.limit !== undefined && (!Number.isFinite(options.limit) || options.limit < 1 || !Number.isInteger(options.limit))) {
			return {
				ok: false,
				...msg("Refused: worktree show limit must be a positive integer.", "已拒绝：worktree show 的 limit 必须是正整数。"),
			};
		}

		const includeDiff = detail !== "summary";
		const review = renderWorktreeReview(record.path, reviewBaseOf(record), {
			detail,
			...(files ? { files } : {}),
			...(include ? { include } : {}),
			...(options?.offset !== undefined ? { offset: options.offset } : {}),
			...(options?.limit !== undefined ? { limit: options.limit } : {}),
			taskId,
		});
		const liveBranch = currentBranch(record.path);
		const isSnapshot = isSnapshotWorktree(record);
		const branchLabel = isSnapshot
			? `(detached snapshot, baseline ${record.base || "unknown"}@${record.baseCommit?.slice(0, 8) ?? "?"})`
			: liveBranch && record.branch && liveBranch !== record.branch
				? `${liveBranch} (recorded ${record.branch}, baseline ${record.base || "unknown"})`
				: `${liveBranch || record.branch} (baseline ${record.base || "unknown"})`;
		const branchLabelZh = isSnapshot
			? `（分离快照，基线 ${record.base || "未知"}@${record.baseCommit?.slice(0, 8) ?? "?"}）`
			: liveBranch && record.branch && liveBranch !== record.branch
				? `${liveBranch}（记录为 ${record.branch}，基线 ${record.base || "未知"}）`
				: `${liveBranch || record.branch}（基线 ${record.base || "未知"}）`;
		const tag = isSnapshot
			? " [integration snapshot]"
			: isDepartmentWorktree(record) && record.department
				? ` [department main branch: ${record.department}]`
				: "";
		const tagZh = isSnapshot
			? " [集成快照]"
			: isDepartmentWorktree(record) && record.department
				? ` [部门主分支: ${record.department}]`
				: "";
		let driftSection = "";
		if (isSnapshot) {
			try {
				const meta = record.snapshotMeta;
				const drift = inspectSnapshotDrift(record, (id) => this.worktreeOf(id));
				const inputsText = meta?.inputs.map((item) => `${item.id}@${item.commit.slice(0, 8)}`).join(", ") || "(none)";
				const lines = [
					`Snapshot: mode=${meta?.mode ?? "squash"} · tree=${meta?.treeSha?.slice(0, 12) ?? "?"} · owner=${record.owner ?? "boss"}`,
					`Inputs (${meta?.inputs.length ?? 0}): ${inputsText}`,
					`Freshness: ${drift.summary}`,
				];
				driftSection = `\n\n${lines.join("\n")}`;
			} catch {
				// Best effort: never fail worktree show on snapshot drift inspection errors.
			}
		} else if (isDepartmentWorktree(record) && record.department) {
			try {
				const resolved = resolveMergeTarget(record);
				const targetDir = resolved.ok ? resolved.plan.targetDir : this.cwd;
				const wfHistory = new Map(readWorkflowHistory(this.paths).map((h) => [h.id, h] as const));
				const report = inspectDepartmentDeliveryUnits({
					targetDir,
					deptRecord: record,
					departmentName: record.department,
					wfHistory,
				});
				if (report.ok && (report.readyUnits.length > 0 || report.landedUnits.length > 0)) {
					driftSection = `\n\n${formatDepartmentDeliveryUnits(report)}`;
				}
			} catch {
				// Best effort: never fail worktree show if unit inspection hits an unusual git layout.
			}
		} else if (!isDepartmentWorktree(record)) {
			try {
				const resolved = resolveMergeTarget(record);
				const driftTargetDir = resolved.ok ? resolved.plan.targetDir : this.cwd;
				const ledgerRec = readTaskLedger(this.paths).get(taskId);
				const drift = computeIntegrationDrift({
					worktreePath: record.path,
					targetDir: driftTargetDir,
					...(record.base ? { baseBranch: record.base } : {}),
					...(ledgerRec?.deliverableTouchedFiles ? { taskFiles: ledgerRec.deliverableTouchedFiles } : {}),
					...(ledgerRec?.brief?.writeScope ? { writeScope: ledgerRec.brief.writeScope } : {}),
				});
				if (drift.aheadCommits > 0 || drift.diverged || drift.worktreeModifiedAfterDeliver) {
					const block = formatIntegrationDriftBlock(drift);
					if (block) driftSection = `\n\n${block}`;
				}
			} catch {
				// Best effort: never fail worktree show if drift inspection hits an unusual git layout.
			}
		}
		const delivery = inspectWorktreeDeliveryState(record);
		return {
			ok: true,
			...msg(
				`worktree: ${record.path}${tag}\nbranch: ${branchLabel}\ndelivery: ${delivery.badge}\n${review.summary}${driftSection}`,
				`worktree: ${record.path}${tagZh}\n分支: ${branchLabelZh}\n交付状态: ${delivery.badgeZh}\n${review.summaryZh}${driftSection}`,
			),
			...(includeDiff ? { diff: review.diff } : {}),
		};
	}

	/**
	 * Integration previews/snapshots target the same checkout as the real merge: an explicit `targetDir` wins,
	 * otherwise a single-record preview resolves through `resolveMergeTarget` so nested department worktrees
	 * preview against their parent department worktree instead of the root repository.
	 */
	private integrationTargetDir(ids: readonly string[], explicitTargetDir?: string): string {
		if (explicitTargetDir !== undefined) return explicitTargetDir;
		if (ids.length === 1) {
			const record = this.worktreeOf(ids[0]!);
			if (record) {
				const resolved = resolveMergeTarget(record);
				if (resolved.ok) return resolved.plan.targetDir;
			}
		}
		return this.cwd;
	}

	previewIntegration(
		ids: readonly string[],
		options: {
			targetDir?: string;
			strategy?: IntegrationPreviewMode;
			units?: readonly string[];
			errors?: ReadonlyMap<string, string>;
		} = {},
	): IntegrationPreviewResult {
		const targetDir = this.integrationTargetDir(ids, options.targetDir);
		const wantsLinear = options.strategy === "linear" || options.units !== undefined;
		if (wantsLinear) {
			const makeUnknown = (subjectId: string | undefined, error: string): IntegrationPreviewResult => {
				const out: IntegrationPreviewResult = {
					ok: false,
					verdict: "unknown",
					mode: "linear",
					...(subjectId ? { subjectId } : {}),
					baseBranch: "HEAD",
					baseDirty: false,
					sequence: [...(options.units ?? [])],
					individual: [],
					combined: [],
					cleanOrder: [],
					heldBack: [...(options.units ?? [])],
					error,
					text: "",
				};
				out.text = formatIntegrationPreview(out);
				return out;
			};
			if (ids.length !== 1) {
				return makeUnknown(
					undefined,
					'Refused: linear integration preview (strategy="linear" or units) requires a single department worktree id.',
				);
			}
			const onlyId = ids[0]!;
			const preError = options.errors?.get(onlyId);
			if (preError) return makeUnknown(onlyId, preError);
			const record = this.worktreeOf(onlyId);
			if (!record) return makeUnknown(onlyId, `task ${onlyId} has no isolated checkout`);
			if (!isDepartmentWorktree(record) || !record.department) {
				return makeUnknown(
					onlyId,
					`Refused: linear integration preview (strategy="linear" or units) only applies to department worktrees (got ${onlyId}).`,
				);
			}
			const wfHistory = new Map(readWorkflowHistory(this.paths).map((h) => [h.id, h] as const));
			return previewDepartmentLinearUnits({
				targetDir,
				deptRecord: record,
				departmentName: record.department,
				...(options.units !== undefined ? { units: options.units } : {}),
				wfHistory,
			});
		}

		const items = ids.map((id) => {
			const preError = options.errors?.get(id);
			if (preError) return { id, error: preError };
			const record = this.worktreeOf(id);
			if (!record) return { id, error: `task ${id} has no isolated checkout` };
			return { id, record };
		});
		const requestedStrategy: WorktreeMergeStrategy | undefined =
			options.strategy === "squash" || options.strategy === "no-ff" ? options.strategy : undefined;
		// A single-record branch preview follows the real merge's target/strategy judgement: nested department
		// targets switch to no-ff and an explicit squash is refused instead of silently previewing a squash merge.
		let branchTargetDir = targetDir;
		let branchStrategy = requestedStrategy;
		if (ids.length === 1) {
			const item = items[0]!;
			if (item.record) {
				const resolved = resolveMergeTarget(item.record, {
					...(options.targetDir ? { targetDir: options.targetDir } : {}),
					...(requestedStrategy ? { strategy: requestedStrategy } : {}),
				});
				if (!resolved.ok) {
					const out: IntegrationPreviewResult = {
						ok: false,
						verdict: "unknown",
						mode: requestedStrategy ?? "squash",
						baseBranch: "HEAD",
						baseDirty: false,
						sequence: [...ids],
						individual: [],
						combined: [],
						cleanOrder: [],
						heldBack: [...ids],
						error: resolved.reason,
						text: "",
					};
					out.text = formatIntegrationPreview(out);
					return out;
				}
				branchTargetDir = resolved.plan.targetDir;
				branchStrategy = resolved.plan.strategy;
			}
		}
		return previewWorktreeIntegration({
			targetDir: branchTargetDir,
			items,
			...(branchStrategy ? { strategy: branchStrategy } : {}),
		});
	}

	/**
	 * Materialize a clean simulated integration combination into a disposable detached worktree (`snap-*`) without creating
	 * any git branch or touching the target trunk/department branch. Fail-closed on conflict or unknown status; enforces
	 * a per-owner cap (`MAX_SNAPSHOT_WORKTREES_PER_OWNER`) by evicting the oldest idle snapshot.
	 */
	createIntegrationSnapshot(
		ids: readonly string[],
		options: {
			owner: string;
			department?: string;
			targetDir?: string;
			strategy?: IntegrationPreviewMode;
			units?: readonly string[];
			errors?: ReadonlyMap<string, string>;
			busySnapshotIds?: ReadonlySet<string>;
		},
	): CreateIntegrationSnapshotResult {
		const targetDir = this.integrationTargetDir(ids, options.targetDir);
		const owner = options.owner.trim() || "boss";
		const mergedErrors = new Map<string, string>(options.errors ?? []);
		for (const id of ids) {
			if (mergedErrors.has(id)) continue;
			const rec = this.worktreeOf(id);
			if (rec && isSnapshotWorktree(rec)) {
				mergedErrors.set(id, `${id} is already an integration snapshot and cannot be used as a snapshot input`);
			} else if (rec && isScratchWorktree(rec)) {
				mergedErrors.set(id, `${id} is an experimental scratch worktree and cannot be used as a snapshot input`);
			}
		}
		if (ids.length === 0) {
			const emptyPreview = this.previewIntegration([], {
				targetDir,
				...(options.strategy ? { strategy: options.strategy } : {}),
				...(options.units !== undefined ? { units: options.units } : {}),
			});
			return {
				ok: false,
				preview: emptyPreview,
				message: 'Refused: worktree({ action: "snapshot" }) requires at least one id (pass id or ids).',
			};
		}
		const preview = this.previewIntegration(ids, {
			targetDir,
			...(options.strategy ? { strategy: options.strategy } : {}),
			...(options.units !== undefined ? { units: options.units } : {}),
			...(mergedErrors.size > 0 ? { errors: mergedErrors } : {}),
		});
		if (!preview.ok || preview.verdict !== "clean") {
			return {
				ok: false,
				preview,
				message: `Snapshot not created (integration verdict: ${preview.verdict}).\n${preview.text}`,
			};
		}
		if (!preview.finalTreeSha || !preview.baseHead || !preview.resolvedInputs || preview.resolvedInputs.length === 0) {
			return {
				ok: false,
				preview,
				message: `Snapshot not created: integration preview produced no materializable commit tree.\n${preview.text}`,
			};
		}

		const busy = options.busySnapshotIds ?? new Set<string>();
		const existingOwnerSnaps = this.worktreeList()
			.filter((entry) => isSnapshotWorktree(entry) && (entry.owner ?? "boss") === owner)
			.sort((a, b) => a.createdAt - b.createdAt);
		let evictedSnapshotId: string | undefined;
		if (existingOwnerSnaps.length >= MAX_SNAPSHOT_WORKTREES_PER_OWNER) {
			let remaining = existingOwnerSnaps.length;
			for (const candidate of existingOwnerSnaps) {
				if (remaining < MAX_SNAPSHOT_WORKTREES_PER_OWNER) break;
				if (busy.has(candidate.taskId)) continue;
				const lockPath = worktreeLockFile(candidate.stateRoot ?? this.cwd, candidate.taskId, this.paths.teamName);
				let release: (() => void) | undefined;
				try {
					release = acquireWorktreeLock(lockPath, "exclusive");
					const fresh = this.worktreeOf(candidate.taskId);
					if (!fresh || !isSnapshotWorktree(fresh)) {
						remaining -= 1;
						continue;
					}
					const cleaned = removeWorktree(fresh, { force: true, teamName: this.paths.teamName });
					if (cleaned.ok) {
						evictedSnapshotId = fresh.taskId;
						remaining -= 1;
						removeHeldLockFile(lockPath, release);
						release = undefined;
					}
				} catch {
					// Busy in another process — try the next oldest snapshot.
				} finally {
					release?.();
				}
			}
			if (remaining >= MAX_SNAPSHOT_WORKTREES_PER_OWNER) {
				const idsText = existingOwnerSnaps
					.map((s) => `${s.taskId}${busy.has(s.taskId) ? " (running bg_task)" : ""}`)
					.join(", ");
				return {
					ok: false,
					preview,
					message: `Refused: ${owner} already has ${remaining} active integration snapshot(s) (${idsText}), reaching the limit of ${MAX_SNAPSHOT_WORKTREES_PER_OWNER}, and none are idle to evict. Wait for a running bg_task to finish or drop a snapshot first.`,
				};
			}
		}

		const snapshotId = makeSnapshotWorktreeId();
		const subjectWorktree = preview.subjectId ? this.worktreeOf(preview.subjectId) : undefined;
		const subjectCommit = subjectWorktree ? headCommitOf(subjectWorktree.path) : undefined;
		try {
			const record = createSnapshotWorktree({
				root: this.cwd,
				stateRoot: this.cwd,
				teamName: this.paths.teamName,
				snapshotId,
				targetDir,
				baseBranch: preview.baseBranch,
				baseCommit: preview.baseHead,
				treeSha: preview.finalTreeSha,
				mode: preview.mode,
				inputs: preview.resolvedInputs,
				owner,
				...(options.department !== undefined ? { department: options.department } : {}),
				...(preview.subjectId ? { subjectId: preview.subjectId } : {}),
				...(subjectCommit ? { subjectCommit } : {}),
			});
			const inputList = preview.resolvedInputs.map((item) => `${item.id}@${item.commit.slice(0, 8)}`).join(", ");
			const evictedNote = evictedSnapshotId ? `\nevicted oldest idle snapshot: ${evictedSnapshotId}` : "";
			const dirtyBaseNote = preview.baseDirty ? " (target has uncommitted changes; snapshot uses committed HEAD)" : "";
			const message = [
				`Created integration snapshot ${record.taskId} (${preview.mode}, detached HEAD — no git branch created)`,
				`path: ${record.path}`,
				`base: ${preview.baseBranch}@${preview.baseHead.slice(0, 8)}${dirtyBaseNote}`,
				`inputs (${preview.resolvedInputs.length}): ${inputList}`,
				`tree: ${preview.finalTreeSha.slice(0, 12)}`,
				`Next: run bg_task({ snapshotId: "${record.taskId}", command: "..." }) to verify the combined result without touching ${preview.baseBranch}; clean up with worktree({ action: "drop", id: "${record.taskId}" }) or worktree({ action: "prune" }) when done.${evictedNote}`,
			].join("\n");
			return {
				ok: true,
				record,
				preview,
				...(evictedSnapshotId ? { evictedSnapshotId } : {}),
				message,
			};
		} catch (error) {
			return {
				ok: false,
				preview,
				message: `Failed to materialize integration snapshot: ${(error as Error).message}`,
			};
		}
	}

	listDepartmentDeliveryReports(options: { ownerDepartment?: string } = {}): DepartmentDeliveryReport[] {
		const wfHistory = new Map(readWorkflowHistory(this.paths).map((h) => [h.id, h] as const));
		const deptRecords = this.worktreeList().filter((r) => isDepartmentWorktree(r) && Boolean(r.department));
		const reports: DepartmentDeliveryReport[] = [];
		const ownerDept = options.ownerDepartment?.trim() || "";
		for (const rec of deptRecords) {
			const deptName = rec.department!;
			const resolved = resolveMergeTarget(rec);
			const targetDir = resolved.ok ? resolved.plan.targetDir : this.cwd;
			if (!ownerDept) {
				// Boss view: top-level department branches targeting root repo.
				if (resolved.ok && resolved.plan.isNested) continue;
			} else {
				// Manager view: direct sub-department branches targeting this manager's department worktree.
				const ownDeptWt = this.departmentWorktreeOf(ownerDept);
				if (!ownDeptWt || targetDir !== ownDeptWt.path || deptName === ownerDept) continue;
			}
			try {
				const report = inspectDepartmentDeliveryUnits({
					targetDir,
					deptRecord: rec,
					departmentName: deptName,
					wfHistory,
				});
				if (report.ok && report.readyUnits.length > 0) {
					reports.push(report);
				}
			} catch {
				// Best-effort read-only inspection.
			}
		}
		return reports;
	}

	linearMergeDepartmentWorktree(
		taskId: string,
		options: {
			targetDir?: string;
			units?: readonly string[];
			keepWorktree?: boolean;
			requester?: string;
			mainWriter?: string;
			isMemberActive?: (member: string) => boolean;
		} = {},
	): LinearDepartmentMergeResult & { record?: WorktreeRecord; targetDir?: string } {
		const record = this.worktreeOf(taskId);
		if (!record) {
			return {
				ok: false,
				landedUnits: [],
				heldBackUnits: [],
				keepWorktree: true,
				diffEmptyAfterMerge: false,
				message: `task ${taskId} has no isolated checkout`,
				messageZh: `任务 ${taskId} 没有隔离 checkout`,
			};
		}
		const fail = (message: string, messageZh: string): LinearDepartmentMergeResult & { record?: WorktreeRecord; targetDir?: string } => ({
			ok: false,
			landedUnits: [],
			heldBackUnits: [],
			keepWorktree: true,
			diffEmptyAfterMerge: false,
			message,
			messageZh,
		});
		if (!isDepartmentWorktree(record) || !record.department) {
			return fail(
				`Refused: strategy="linear" / units is only supported for standing department main-branch worktrees (dept-*); ${taskId} is not a department worktree.`,
				`拒绝：strategy="linear" / units 仅支持常驻部门主分支工作树（dept-*）；${taskId} 不是部门工作树。`,
			);
		}
		// Shared read-only preflight with `settleWorktree`: linear replay leaves the source worktree/branch intact
		// (like incremental merge) but rewrites the target checkout, so target residency and the root main-writer mutex apply.
		const precheck = this.precheckSettle(taskId, "merge", {
			...(options.targetDir ? { targetDir: options.targetDir } : {}),
			linear: true,
			...(options.requester ? { requester: options.requester } : {}),
			...(options.mainWriter ? { mainWriter: options.mainWriter } : {}),
			...(options.isMemberActive ? { isMemberActive: options.isMemberActive } : {}),
		});
		if (precheck) return fail(precheck.en, precheck.zh);
		const resolved = resolveMergeTarget(record, {
			...(options.targetDir ? { targetDir: options.targetDir } : {}),
		});
		if (!resolved.ok) return fail(resolved.reason, resolved.reasonZh);
		const targetDir = resolved.plan.targetDir;
		const targetRecord = this.targetWorktreeFor(record, resolved.plan, Boolean(options.targetDir));
		const wfHistory = new Map(readWorkflowHistory(this.paths).map((h) => [h.id, h] as const));
		const sourceLockPath = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
		let releaseSource: (() => void) | undefined;
		let releaseTarget: (() => void) | undefined;
		let releaseTargetGit: (() => void) | undefined;
		try {
			releaseSource = acquireWorktreeLock(sourceLockPath, "shared");
			if (targetRecord) {
				const targetLockPath = worktreeLockFile(
					targetRecord.stateRoot ?? this.cwd,
					targetRecord.taskId,
					this.paths.teamName,
				);
				const targetGitLockPath = worktreeGitLockFile(
					targetRecord.stateRoot ?? this.cwd,
					targetRecord.taskId,
					this.paths.teamName,
				);
				releaseTarget = acquireWorktreeLock(targetLockPath, "shared");
				releaseTargetGit = acquireWorktreeLock(targetGitLockPath, "exclusive");
			} else {
				releaseTargetGit = acquireWorktreeLock(rootWorktreeGitLockFile(record.root), "exclusive");
			}
		} catch (error) {
			releaseTargetGit?.();
			releaseTarget?.();
			releaseSource?.();
			const msgText = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				landedUnits: [],
				heldBackUnits: [],
				keepWorktree: true,
				diffEmptyAfterMerge: false,
				message: msgText,
				messageZh: msgText,
			};
		}
		try {
			const result = linearMergeDepartmentUnits({
				targetDir,
				deptRecord: record,
				departmentName: record.department,
				...(options.units !== undefined ? { units: options.units } : {}),
				...(options.keepWorktree === true ? { keepWorktree: true } : {}),
				teamName: this.paths.teamName,
				wfHistory,
			});
			return { ...result, record, targetDir };
		} finally {
			releaseTargetGit?.();
			releaseTarget?.();
			releaseSource?.();
		}
	}

	/**
	 * Safely align a standing department main-branch worktree onto `targetDir`'s HEAD after a full
	 * linear merge when `keepWorktree: true` keeps the department open.
	 *
	 * Skips conservatively (leaving `landings` provenance intact) whenever any child worktree depends
	 * on the department branch, any resident member is active, or the exclusive source lock is busy.
	 */
	realignDepartmentWorktree(
		taskId: string,
		targetDir: string,
		options: { isMemberActive?: (member: string) => boolean } = {},
	): { ok: boolean; alignedTo?: string; reason?: string; reasonZh?: string } {
		const record = this.worktreeOf(taskId);
		if (!record || !isDepartmentWorktree(record)) {
			return { ok: false, reason: "not a department worktree", reasonZh: "不是部门工作树" };
		}
		if (this.dependentWorktrees(taskId).length > 0) {
			return {
				ok: false,
				reason: "dependent child worktrees still branch off this department worktree",
				reasonZh: "仍有下级工作树基于该部门分支，跳过基线对齐",
			};
		}
		if (options.isMemberActive) {
			const activeHolders = this.holdersOf(record.path).filter((member) => options.isMemberActive!(member));
			if (activeHolders.length > 0) {
				return {
					ok: false,
					reason: `resident member(s) ${activeHolders.join(", ")} are active`,
					reasonZh: `驻留成员 ${activeHolders.join("、")} 仍在执行中`,
				};
			}
		}
		const sourceLockPath = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(sourceLockPath, "exclusive");
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				return { ok: false, reason: "department worktree is busy", reasonZh: "部门工作树正忙" };
			}
			throw error;
		}
		try {
			const current = this.worktreeOf(taskId);
			if (!current || !isDepartmentWorktree(current)) {
				return { ok: false, reason: "department worktree record changed", reasonZh: "部门工作树记录已变化" };
			}
			if (this.dependentWorktrees(taskId).length > 0) {
				return {
					ok: false,
					reason: "dependent child worktrees still branch off this department worktree",
					reasonZh: "仍有下级工作树基于该部门分支，跳过基线对齐",
				};
			}
			return realignDepartmentWorktreeToBase(current, targetDir, { teamName: this.paths.teamName });
		} finally {
			release();
		}
	}

	/** Find the managed worktree corresponding to the merge target (undefined when merging into the root repository). */
	private targetWorktreeFor(record: WorktreeRecord, plan: MergeTargetPlan, explicitTarget: boolean): WorktreeRecord | undefined {
		// Lock only the canonical target actually in effect. A root target (including a parentPath pointing at a root alias) has
		// no managed worktree, but mergeWorktree still takes the root-level git write mutex below.
		if (!plan.isNested) return undefined;
		const records = this.worktreeList();
		// Record paths are already canonicalDir-normalized at creation; compare with the normalized target directly, avoiding a second realpath jitter.
		const byDir = records.find((entry) => entry.path === plan.targetDir);
		if (byDir) return byDir;
		// When the merge target was explicitly overridden, never fall back to the original parent task/parent directory: that would lock an unrelated directory (possibly on the wrong git lock).
		if (explicitTarget) return undefined;
		if (record.parentTaskId) {
			const byId = records.find((entry) => entry.taskId === record.parentTaskId);
			if (byId) return byId;
		}
		return undefined;
	}

	mergeWorktree(
		taskId: string,
		options: { mainWriter?: string; targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string; keepWorktree?: boolean; commit?: string; abortOnConflict?: boolean } = {},
	): { ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string } {
		const record = this.worktreeOf(taskId);
		// With no record, say plainly that there is no isolated checkout instead of falling back to the old "has targetDir/parentPath" classification to judge the target.
		if (!record) return { ok: false, ...msg(`task ${taskId} has no isolated checkout`, `任务 ${taskId} 没有隔离 checkout`) };
		const requestedCommit = options.commit?.trim() || undefined;
		const incremental = options.keepWorktree === true || requestedCommit !== undefined;
		if (incremental && !isDepartmentWorktree(record)) {
			return {
				ok: false,
				...msg(
					`incremental merge (keepWorktree/commit) is only supported for department main-branch worktrees; ${taskId} is a task worktree.`,
					`增量保留合并（keepWorktree/commit）仅支持部门主分支工作树；${taskId} 是普通任务工作树。`,
				),
			};
		}
		const resolved = resolveMergeTarget(record, {
			...(options.targetDir ? { targetDir: options.targetDir } : {}),
			...(options.strategy ? { strategy: options.strategy } : {}),
		});
		if (!resolved.ok) return { ok: false, ...msg(resolved.reason, resolved.reasonZh) };
		const writer = this.mainWriterRefusal(resolved.plan.isNested, options);
		if (writer) return { ok: false, ...msg(writer.en, writer.zh) };
		return this.reviewWorktree(taskId, MERGE_VERB, (record) => {
			// During a nested merge (e.g. sub-task/child department → parent department main branch) add one more shared lock on the target worktree:
			// - compatible with the shared lock of the manager resident in that directory;
			// - excludes a superior or another process doing exclusive merge/drop/prune on the target worktree, so the target is not deleted mid-merge.
			const targetRecord = this.targetWorktreeFor(record, resolved.plan, options.targetDir !== undefined);
			let releaseTarget: (() => void) | undefined;
			let releaseTargetGit: (() => void) | undefined;
			if (targetRecord && targetRecord.taskId !== record.taskId) {
				const targetLockPath = worktreeLockFile(targetRecord.stateRoot ?? this.cwd, targetRecord.taskId, this.paths.teamName);
				const targetGitLockPath = worktreeGitLockFile(targetRecord.stateRoot ?? this.cwd, targetRecord.taskId, this.paths.teamName);
				try {
					releaseTarget = acquireWorktreeLock(targetLockPath, "shared");
					releaseTargetGit = acquireWorktreeLock(targetGitLockPath, "exclusive");
				} catch (error) {
					releaseTarget?.();
					if (error instanceof ProjectBusyError) {
						return {
							ok: false,
							...msg(
								`the merge target worktree ${targetRecord.taskId} is being reviewed/merged, synced or cleaned up; retry later.`,
								`合并目标工作树 ${targetRecord.taskId} 正在被验收合并、同步或清理，稍后再试。`,
							),
						};
					}
					throw error;
				}
				const liveTarget = this.worktreeOf(targetRecord.taskId);
				if (!liveTarget || liveTarget.path !== targetRecord.path) {
					releaseTargetGit();
					releaseTarget();
					return {
						ok: false,
						...msg(
							`the merge target worktree ${targetRecord.taskId} record has changed or was cleaned up; refresh and retry.`,
							`合并目标工作树 ${targetRecord.taskId} 记录已变化或已清理，请刷新后重试。`,
						),
					};
				}
			} else {
				// Root target: no managed worktree exists, so concurrent front-ends merging into the same root main directory
				// would otherwise run `git add`/`commit`/`merge` and cleanup at the same time (index.lock collisions or staging
				// from the wrong scene). One project-level git write mutex serializes them across teams and processes. It is acquired
				// after the source worktree's exclusive lock, keeps the existing source → target git-write lock order, and is
				// non-blocking: a competing merge reports a friendly retry instead of waiting (so no cross-process deadlock).
				try {
					releaseTargetGit = acquireWorktreeLock(rootWorktreeGitLockFile(record.root), "exclusive");
				} catch (error) {
					if (error instanceof ProjectBusyError) {
						return {
							ok: false,
							...msg(
								"the root main directory is busy: another process is merging, syncing or cleaning it up; retry later.",
								"根主目录正被另一进程合并、同步或清理，稍后再试。",
							),
						};
					}
					throw error;
				}
			}
			try {
				const merged = mergeWorktree(record, {
					...(options.targetDir ? { targetDir: options.targetDir } : {}),
					...(options.strategy ? { strategy: options.strategy } : {}),
					...(options.message ? { message: options.message } : {}),
					...(options.keepWorktree ? { keepWorktree: true } : {}),
					...(requestedCommit ? { commit: requestedCommit } : {}),
					...(options.abortOnConflict ? { abortOnConflict: true } : {}),
				});
				const mergeDestination = resolved.plan.targetDir;
				if (!merged.ok) {
					const mergedReason = withConflictingFiles(merged.reason ?? "unknown reason", merged.conflicting, "en");
					const mergedReasonZh = withConflictingFiles(merged.reasonZh ?? merged.reason ?? "未知原因", merged.conflicting, "zh");
					if (merged.conflictAborted) {
						return {
							ok: false,
							conflictAborted: true,
							...msg(
								`merge conflict rolled back on ${mergeDestination}; task branch ${record.branch} and worktree ${record.path} kept open:\n${mergedReason}`,
								`已在 ${mergeDestination} 回滚本次合并冲突，任务分支 ${record.branch} 与 worktree ${record.path} 保持开启：\n${mergedReasonZh}`,
							),
						};
					}
					return {
						ok: false,
						...msg(
							`merge failed; the worktree is kept at ${mergeDestination} (branch ${record.branch}, worktree ${record.path}):\n${mergedReason}`,
							`合并失败，现场保留在 ${mergeDestination}（分支 ${record.branch}，worktree ${record.path}）：\n${mergedReasonZh}`,
						),
					};
				}
				const persistBranchLanding = (): void => {
					if (merged.newCommit !== true || !merged.sourceCommit || !merged.targetCommit) return;
					try {
						recordWorktreeLandings(
							record,
							[
								{
									unitId: record.taskId,
									sourceCommit: merged.sourceCommit,
									targetBranch: merged.targetBranch ?? record.base,
									targetCommit: merged.targetCommit,
									...(merged.targetTree ? { targetTree: merged.targetTree } : {}),
									strategy: merged.strategy ?? resolved.plan.strategy,
									scope: "branch",
									at: Date.now(),
								},
							],
							{ teamName: this.paths.teamName },
						);
					} catch {
						// Best-effort provenance persistence after commit already landed on target.
					}
				};
				if (incremental) {
					persistBranchLanding();
					const sourceDesc = requestedCommit
						? `commit ${merged.resolvedCommit ?? requestedCommit} of ${record.branch}`
						: record.branch;
					const sourceDescZh = requestedCommit
						? `${record.branch} 的提交 ${merged.resolvedCommit ?? requestedCommit}`
						: record.branch;
					if (merged.newCommit === true) {
						return {
							ok: true,
							...msg(
								`incrementally merged ${sourceDesc} into ${record.base} (${merged.commit ?? "?"}); kept department worktree ${record.path} and branch ${record.branch} intact.`,
								`已增量合入 ${sourceDescZh} 到 ${record.base}（${merged.commit ?? "?"}）；部门工作树 ${record.path} 与分支 ${record.branch} 保持不变。`,
							),
						};
					}
					if (merged.newCommit === false) {
						return {
							ok: true,
							...msg(
								`no new commit was created when incrementally merging ${sourceDesc} into ${record.base} (target HEAD ${merged.commit ?? "?"}); department worktree ${record.path} kept intact.`,
								`增量合入 ${sourceDescZh} 到 ${record.base} 未产生新提交（目标 HEAD ${merged.commit ?? "?"}）；部门工作树 ${record.path} 保持不变。`,
							),
						};
					}
					return {
						ok: true,
						...msg(
							`incrementally merged ${sourceDesc} into ${record.base} (target HEAD ${merged.commit ?? "unknown"}); kept department worktree ${record.path} intact.`,
							`已增量合入 ${sourceDescZh} 到 ${record.base}（目标 HEAD ${merged.commit ?? "未知"}）；部门工作树 ${record.path} 保持不变。`,
						),
					};
				}
				// Zero commits and unknown must never be written as "merged back (SHA)", or the caller would take the old HEAD as this run's new commit.
				// Neutral wording: only say "no new commit this time"; identical tree content or no new commit proves nothing about the branch history being merged.
				const mergeOutcome: BilingualMessage =
					merged.newCommit === true
						? {
								en: `merged back into ${record.base} (${merged.commit ?? "?"})`,
								zh: `已合并回 ${record.base}（${merged.commit ?? "?"}）`,
							}
						: merged.newCommit === false
							? {
									en: `no new commit was created this time (target HEAD ${merged.commit ?? "?"}); this does not prove the branch history was merged into ${record.base}`,
									zh: `本次没有创建新提交（目标 HEAD ${merged.commit ?? "?"}），不能证明该分支历史已合入 ${record.base}`,
								}
							: {
									en: `cannot confirm whether a new commit was created this time (target HEAD ${merged.commit ?? "unknown"})`,
									zh: `无法确认本次是否创建新提交（目标 HEAD ${merged.commit ?? "未知"}）`,
								};
				// A zero-commit merge "succeeds" but does not mean the branch's unique history entered the baseline: empty commits, net-zero changes or a manual squash
				// all leave squash with no staged difference while `base..HEAD` still holds unmerged commits. The scene must be kept.
				// A successful no-ff (an already-ancestor case included) has zero unique commits and is cleaned normally; an unknown state with an unreadable OID is cleaned as a genuine credential of a completed merge.
				const unmergedCommits = merged.unmergedCommits;
				const keepsUnmergedHistory = merged.newCommit === false && (unmergedCommits === undefined || unmergedCommits > 0);
				// Unified wording for ignored deliverables: even a failed detection must state the list is incomplete rather than decide "none" for the user.
				const ignoredDelivery = (): BilingualMessage => {
					const files = merged.ignored ?? [];
					if (merged.ignoredOk === false) {
						return {
							en: "cannot detect ignored deliverables; the worktree is kept — the information below is not a complete delivery list.",
							zh: "无法检测被忽略的交付物，已保留现场：以下信息不代表完整交付清单。",
						};
					}
					const listed = files.map((file) => `- ${file}`).join("\n");
					const more = merged.ignoredMore ? ` (${merged.ignoredMore} more not listed)` : "";
					const moreZh = merged.ignoredMore ? `，另有 ${merged.ignoredMore} 项未列出` : "";
					return {
						en: `these files are under ignored paths and did not enter the merge commit (${files.length} in total${more}):${listed ? `\n${listed}` : ""}`,
						zh: `以下文件在被忽略的路径下，没有进入合并提交（共 ${files.length} 项${moreZh}）：${listed ? `\n${listed}` : ""}`,
					};
				};
				if (keepsUnmergedHistory) {
					const basis: BilingualMessage =
						unmergedCommits === undefined
							? {
									en: "cannot confirm whether the branch still has unmerged commits (missing trusted baseline or query failed); kept conservatively. ",
									zh: "无法确认该分支是否仍有未合入提交（缺可信基线或查询失败），已保守保留",
								}
							: {
									en: `the branch still has ${unmergedCommits} commits that are not in ${record.base} (a zero-commit squash does not carry this unique history); kept. `,
									zh: `该分支仍有 ${unmergedCommits} 个提交不在 ${record.base} 里（squash 零提交不会带入这些独有历史），已保留`,
								};
					// Keeping the scene also blocks retrieving deliverables: the ignored files must be named, or force drop deletes the results along with it.
					const hasIgnored = shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] });
					const delivery = hasIgnored ? ignoredDelivery() : undefined;
					return {
						ok: true,
						...msg(
							`${mergeOutcome.en}.\n${basis.en}worktree and branch: ${record.path} (branch ${record.branch}).${delivery ? `\n${delivery.en}\nthese deliverables entered no commit; dropping with force: true deletes them too — move them out of the isolation directory first.` : ""}\nNext: to keep this history use strategy: "no-ff"; once these commits can be discarded, drop with force: true.`,
							`${mergeOutcome.zh}。\n${basis.zh}工作树与分支：${record.path}（分支 ${record.branch}）。${delivery ? `\n${delivery.zh}\n这些交付物没有进入任何提交，drop 传 force: true 会连同它们一起删除；要取回请先从隔离目录移走。` : ""}\n下一步：要保留这段历史可改用 strategy: "no-ff" 合入；确认这些提交可废弃后再 drop 并传 force: true。`,
						),
					};
				}
				// With unmerged deliverables or an unconfirmed list, leave it for the user to retrieve from the isolated directory.
				if (shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] })) {
					persistBranchLanding();
					const delivery = ignoredDelivery();
					const branchAhead = unmergedCommits !== undefined && unmergedCommits > 0;
					const recovery: BilingualMessage = branchAhead
						? {
								en: `Move the files you need out, then retry merge — but a plain retry merge cannot clean up this kept worktree while the branch still has ${unmergedCommits} commit(s) not merged into ${record.base}: retry with strategy: "no-ff" to absorb that history, or pass force: true to drop the worktree and branch (this also deletes any remaining ignored files).`,
								zh: `移走需保留的文件后重试 merge——但该分支仍有 ${unmergedCommits} 个提交不在 ${record.base} 里，直接重试 merge 无法清理这个保留的工作树：请改用 strategy: "no-ff" 吸收该历史，或传 force: true 丢弃工作树与分支（会连同剩余被忽略文件一起删除）。`,
							}
						: {
								en: `Move the files you need out, then retry merge; it cleans up once the retry succeeds and nothing is left to retrieve (not guaranteed after the baseline or branch state changes). If the branch still carries unmerged commits (for example after a squash merge already landed), use strategy: "no-ff" to absorb that history, or pass force: true once these commits can be discarded.`,
								zh: `移走需保留的文件后可重试 merge；重试成功且没有待取回文件时会清理（基线或分支状态变化后不保证成功）。若分支仍带未合入提交（例如 squash 已落地），要保留历史请改用 strategy: "no-ff" 吸收该历史，确认可废弃后再传 force: true。`,
							};
					return {
						ok: true,
						...msg(
							`${mergeOutcome.en}.\n${delivery.en}\nthe isolation directory is kept: ${record.path} (branch ${record.branch}). ${recovery.en}`,
							`${mergeOutcome.zh}。\n${delivery.zh}\n隔离目录已保留：${record.path}（分支 ${record.branch}）。${recovery.zh}`,
						),
					};
				}
				const cleaned = removeWorktree(record, { teamName: this.paths.teamName });
				return {
					// The merge already landed: a failed cleanup is a warning about leftover records, never a merge failure.
					ok: true,
					...(cleaned.ok ? {} : { cleanupIncomplete: true }),
					...msg(
						cleaned.ok
							? `${mergeOutcome.en}; the worktree and branch are cleaned up.`
							: `${mergeOutcome.en}; the merge is already applied, but cleanup was incomplete: ${cleaned.reason ?? "unknown"}. The task can still close as merged; clean up the leftover worktree record later with worktree({ action: "drop", taskId: "${record.taskId}", force: true }) (or worktree({ action: "prune" }) when its branch has no unmerged commits).`,
						cleaned.ok
							? `${mergeOutcome.zh}，worktree 与分支已清理。`
							: `${mergeOutcome.zh}；合并已生效，但清理没干净：${cleaned.reasonZh ?? cleaned.reason ?? "未知"}。任务仍可按已合入结单；残留的工作树记录可稍后用 worktree({ action: "drop", taskId: "${record.taskId}", force: true })（或在分支无未合入提交时用 worktree({ action: "prune" })）清理。`,
					),
				};
			} finally {
				releaseTargetGit?.();
				releaseTarget?.();
			}
		}, { incremental });
	}

	discardWorktree(
		taskId: string,
		options: { force?: boolean } = {},
	): { ok: boolean; message: string; messageZh?: string } {
		return this.reviewWorktree(
			taskId,
			DROP_VERB,
			(record) => {
				const effectiveForce = options.force === true || isScratchWorktree(record) || isSnapshotWorktree(record);
				if (!effectiveForce) {
					const refusal = this.discardDeliveryRefusal(record);
					if (refusal) return { ok: false, message: refusal.en, messageZh: refusal.zh };
				}
				const cleaned = removeWorktree(record, { ...options, force: effectiveForce, teamName: this.paths.teamName });
				const kindLabelEn = isSnapshotWorktree(record)
					? "integration snapshot"
					: isScratchWorktree(record)
						? "experimental scratch worktree"
						: "isolated checkout";
				const kindLabelZh = isSnapshotWorktree(record)
					? "集成快照"
					: isScratchWorktree(record)
						? "实验性 scratch 工作树"
						: "隔离 checkout";
				return cleaned.ok
					? {
							ok: true,
							...msg(
								`dropped the ${kindLabelEn} of ${taskId} (branch ${record.branch || "none"})`,
								`已丢弃 ${taskId} 的${kindLabelZh}（分支 ${record.branch || "无"}）`,
							),
						}
					: {
							ok: false,
							...msg(
								`cleanup failed (the worktree is still at ${record.path}): ${cleaned.reason}`,
								`清理失败（现场仍在 ${record.path}）：${cleaned.reasonZh ?? cleaned.reason}`,
							),
						};
			},
			options,
		);
	}

	/**
	 * Create a disposable experimental scratch worktree strictly inside the owning member's `members/<dir>/worktrees/` folder.
	 * Enforces per-task and per-member caps and never blocks or alters the primary task worktree's residency.
	 */
	createScratchWorktree(input: {
		owner: string;
		ownerGeneration?: number;
		ownerSessionFile?: string;
		department?: string;
		assigner?: string;
		ownerTaskId: string;
		tag?: string;
		from?: string;
		baseDir?: string;
	}): { ok: true; record: WorktreeRecord; message: string } | { ok: false; message: string } {
		const existing = this.worktreeList();
		const memberScratches = existing.filter((entry) => isScratchWorktree(entry) && entry.owner === input.owner);
		const taskScratches = memberScratches.filter((entry) => entry.ownerTaskId === input.ownerTaskId);
		if (taskScratches.length >= MAX_SCRATCH_WORKTREES_PER_TASK) {
			const ids = taskScratches.map((entry) => entry.taskId).join(", ");
			return {
				ok: false,
				message: `Refused: task ${input.ownerTaskId} already has ${taskScratches.length} experimental scratch worktree(s) (${ids}), reaching the per-task limit of ${MAX_SCRATCH_WORKTREES_PER_TASK}. Drop an old one first with worktree({ action: "drop", taskId: "..." }).`,
			};
		}
		if (memberScratches.length >= MAX_SCRATCH_WORKTREES_PER_MEMBER) {
			const ids = memberScratches.map((entry) => entry.taskId).join(", ");
			return {
				ok: false,
				message: `Refused: you already have ${memberScratches.length} experimental scratch worktree(s) (${ids}), reaching the per-member limit of ${MAX_SCRATCH_WORKTREES_PER_MEMBER}. Drop an old one first with worktree({ action: "drop", taskId: "..." }).`,
			};
		}
		let tag = sanitizeScratchTag(input.tag);
		if (input.tag !== undefined && input.tag.trim() && !tag) {
			return {
				ok: false,
				message: `Refused: invalid tag ${JSON.stringify(input.tag)} (use letters, digits, ".", "_" or "-").`,
			};
		}
		if (!tag) {
			const usedIds = new Set(existing.map((entry) => entry.taskId));
			for (let n = 1; n <= MAX_SCRATCH_WORKTREES_PER_MEMBER + 10; n += 1) {
				const candidateTag = `exp${n}`;
				if (!usedIds.has(scratchWorktreeId(input.ownerTaskId, candidateTag))) {
					tag = candidateTag;
					break;
				}
			}
		}
		const scratchId = scratchWorktreeId(input.ownerTaskId, tag || "exp1");
		if (existing.some((entry) => entry.taskId === scratchId)) {
			return {
				ok: false,
				message: `Refused: experimental scratch worktree ${scratchId} already exists. Drop it first or choose a different tag.`,
			};
		}
		try {
			const record = createWorktree({
				root: this.cwd,
				taskId: scratchId,
				teamName: this.paths.teamName,
				allowDirty: true,
				owner: input.owner,
				ownerGeneration: input.ownerGeneration,
				ownerSessionFile: input.ownerSessionFile,
				department: input.department,
				assigner: input.assigner,
				kind: "scratch",
				ownerTaskId: input.ownerTaskId,
				...(input.baseDir ? { baseDir: input.baseDir } : {}),
				...(input.from?.trim() ? { startRef: input.from.trim() } : {}),
			});
			return {
				ok: true,
				record,
				message: `Created experimental scratch worktree ${record.taskId} for task ${input.ownerTaskId}\npath: ${record.path}\nbranch: ${record.branch}\nbase: ${record.base} (${record.baseCommit?.slice(0, 12) ?? "HEAD"})\nUse this path directly for experiments and delete it with worktree({ action: "drop", taskId: "${record.taskId}" }) when done (it is also auto-reclaimed when the task settles or closes).`,
			};
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	/** Drop a single experimental scratch worktree (never allows dropping task or department worktrees). */
	dropScratchWorktree(
		scratchId: string,
		options: { owner?: string } = {},
	): { ok: boolean; message: string } {
		const record = this.worktreeOf(scratchId);
		if (!record) {
			return { ok: false, message: `Experimental scratch worktree not found: ${scratchId}` };
		}
		if (!isScratchWorktree(record)) {
			return {
				ok: false,
				message: `Refused: ${scratchId} is a ${isDepartmentWorktree(record) ? "department" : "task"} worktree, not an experimental scratch worktree. Employees may only delete their own experimental scratch worktrees; task worktrees are owned by your superior.`,
			};
		}
		if (options.owner && record.owner !== options.owner) {
			return {
				ok: false,
				message: `Refused: experimental scratch worktree ${scratchId} belongs to another member, not you.`,
			};
		}
		const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(lockPath, "exclusive");
			const current = this.worktreeOf(scratchId);
			if (!current) {
				return { ok: true, message: `Experimental scratch worktree ${scratchId} was already removed.` };
			}
			const cleaned = removeWorktree(current, { force: true, teamName: this.paths.teamName });
			if (!cleaned.ok) {
				return { ok: false, message: `Failed to drop experimental scratch worktree ${scratchId}: ${cleaned.reason ?? "unknown"}` };
			}
			// removeHeldLockFile always releases the held lock exactly once (even when it returns false), so never release it again in `finally`.
			removeHeldLockFile(lockPath, release);
			release = undefined;
			return {
				ok: true,
				message: `Dropped experimental scratch worktree ${scratchId} (branch ${current.branch || "none"}).`,
			};
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				return { ok: false, message: `Experimental scratch worktree ${scratchId} is busy in another process; retry shortly.` };
			}
			return { ok: false, message: `Failed to drop experimental scratch worktree ${scratchId}: ${(error as Error).message}` };
		} finally {
			release?.();
		}
	}

	/** Unconditionally reclaim matching experimental scratch worktrees (called on task settle/close, member fire, and prune). */
	cleanupScratchWorktrees(predicate: (record: WorktreeRecord) => boolean): { removed: string[]; failed: string[] } {
		const removed: string[] = [];
		const failed: string[] = [];
		let candidates: WorktreeRecord[] = [];
		try {
			candidates = this.worktreeList().filter((entry) => isScratchWorktree(entry) && predicate(entry));
		} catch {
			return { removed, failed };
		}
		for (const record of candidates) {
			const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				const current = this.worktreeOf(record.taskId);
				if (!current || !isScratchWorktree(current)) continue;
				const cleaned = removeWorktree(current, { force: true, teamName: this.paths.teamName });
				if (cleaned.ok) {
					removed.push(current.taskId);
					// removeHeldLockFile always releases the held lock exactly once (even when it returns false), so never release it again in `finally`.
					removeHeldLockFile(lockPath, release);
					release = undefined;
				} else {
					failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
				}
			} catch (error) {
				failed.push(`${record.taskId}: ${(error as Error).message}`);
			} finally {
				release?.();
			}
		}
		return { removed, failed };
	}

	/** Drop every isolated directory in a batch (orphan directories and corrupt indexes included); directories occupied by another process are skipped and reported. */
	discardAllWorktrees(options: { force?: boolean } = {}): {
		ok: boolean;
		dropped: number;
		droppedIds: string[];
		failed: string[];
		/** The pre-migration Chinese original of `failed` (the model side takes only `failed`). */
		failedZh?: string[];
		message: string;
		messageZh?: string;
	} {
		// Deepest first: drop subordinates before the parent worktree so it is not blocked by "still has subordinate dependencies".
		// The detailed list keeps the array fast path while surfacing probe failures: without this, a failed `git worktree list` reads as "no isolation directories".
		const list = this.worktreeListDetailed();
		const records = deepestFirst(list.records);
		const droppedIds: string[] = [];
		const failed: string[] = [];
		const failedZh: string[] = [];
		appendListProbeFailures(failed, failedZh, list.probeFailures, "worktree-list", "工作树列表");
		for (const record of records) {
			// A directory with members still resident (holding the shared lock): the batch cleanup skips it and names who occupies it, instead of reporting a generic "in use" busy error.
			const holders = this.holdersOf(record.path);
			if (holders.length > 0) {
				failed.push(
					`${record.taskId}: members are still resident in this worktree (${holders.join(", ")}); batch cleanup skipped it — make them leave first or drop it individually.`,
				);
				failedZh.push(`${record.taskId}：仍有成员驻留该工作树（${holders.join("、")}），批量清理已跳过；请先让这些成员离开或用单条 drop 处理。`);
				continue;
			}
			const res = this.discardWorktree(record.taskId, options);
			if (res.ok) droppedIds.push(record.taskId);
			else {
				failed.push(`${record.taskId}: ${res.message}`);
				failedZh.push(`${record.taskId}：${res.messageZh ?? res.message}`);
			}
		}
		const artifacts = options.force ? pruneStaleWorktreeArtifactsDetailed(this.cwd, this.paths.teamName) : undefined;
		const pruned = artifacts?.removed ?? 0;
		if (artifacts) {
			for (const failure of artifacts.probeFailures) {
				const subject = failure.subject ? `${failure.subject}: ` : "worktree artifacts: ";
				const subjectZh = failure.subject ? `${failure.subject}：` : "工作树产物：";
				failed.push(`${subject}${failure.detail}`);
				failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
			}
		}
		if (options.force) {
			pruneStaleWorktreeLocks(this.cwd, {
				activeTaskIds: new Set(readTasks(this.paths).map((task) => task.taskId)),
				teamName: this.paths.teamName,
			});
		}
		const dropped = droppedIds.length + pruned;
		if (failed.length > 0) {
			return {
				ok: false,
				dropped,
				droppedIds,
				failed,
				...(failedZh.length > 0 ? { failedZh } : {}),
				...msg(
					`dropped ${dropped} items, but ${failed.length} items still failed to clean up:\n${failed.join("\n")}`,
					`已丢弃 ${dropped} 项，但仍有 ${failed.length} 项清理失败：\n${(failedZh.length > 0 ? failedZh : failed).join("\n")}`,
				),
			};
		}
		return {
			ok: true,
			dropped,
			droppedIds,
			failed,
			...(failedZh.length > 0 ? { failedZh } : {}),
			...msg(
				dropped > 0 ? `batch-dropped ${dropped} isolation directories/index entries and temporary branches` : "no isolation directories to clean up",
				dropped > 0 ? `已批量丢弃 ${dropped} 项隔离目录/索引及临时分支` : "没有待清理的隔离目录",
			),
		};
	}

	/** Asynchronously drop every isolated directory in a batch (deepest first, releasing idle resident manager bindings before cleanup to avoid a ProjectBusyError on the department main branch). */
	async settleAllWorktrees(
		dropOne: (taskId: string) => Promise<{ ok: boolean; message: string; messageZh?: string }>,
		options: { force?: boolean } = {},
	): Promise<{
		ok: boolean;
		dropped: number;
		droppedIds: string[];
		failed: string[];
		failedZh?: string[];
		message: string;
		messageZh?: string;
	}> {
		// The detailed list keeps the array fast path while surfacing probe failures: without this, a failed `git worktree list` reads as "no isolation directories".
		const list = this.worktreeListDetailed();
		const records = deepestFirst(list.records);
		const droppedIds: string[] = [];
		const failed: string[] = [];
		const failedZh: string[] = [];
		appendListProbeFailures(failed, failedZh, list.probeFailures, "worktree-list", "工作树列表");
		for (const record of records) {
			const res = await dropOne(record.taskId);
			if (res.ok) droppedIds.push(record.taskId);
			else {
				failed.push(`${record.taskId}: ${res.message}`);
				failedZh.push(`${record.taskId}：${res.messageZh ?? res.message}`);
			}
		}
		const artifacts = options.force ? pruneStaleWorktreeArtifactsDetailed(this.cwd, this.paths.teamName) : undefined;
		const pruned = artifacts?.removed ?? 0;
		if (artifacts) {
			for (const failure of artifacts.probeFailures) {
				const subject = failure.subject ? `${failure.subject}: ` : "worktree artifacts: ";
				const subjectZh = failure.subject ? `${failure.subject}：` : "工作树产物：";
				failed.push(`${subject}${failure.detail}`);
				failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
			}
		}
		if (options.force) {
			pruneStaleWorktreeLocks(this.cwd, {
				activeTaskIds: new Set(readTasks(this.paths).map((task) => task.taskId)),
				teamName: this.paths.teamName,
			});
		}
		const dropped = droppedIds.length + pruned;
		if (failed.length > 0) {
			return {
				ok: false,
				dropped,
				droppedIds,
				failed,
				...(failedZh.length > 0 ? { failedZh } : {}),
				...msg(
					`dropped ${dropped} items, but ${failed.length} items still failed to clean up:\n${failed.join("\n")}`,
					`已丢弃 ${dropped} 项，但仍有 ${failed.length} 项清理失败：\n${(failedZh.length > 0 ? failedZh : failed).join("\n")}`,
				),
			};
		}
		return {
			ok: true,
			dropped,
			droppedIds,
			failed,
			...(failedZh.length > 0 ? { failedZh } : {}),
			...msg(
				dropped > 0 ? `batch-dropped ${dropped} isolation directories/index entries and temporary branches` : "no isolation directories to clean up",
				dropped > 0 ? `已批量丢弃 ${dropped} 项隔离目录/索引及临时分支` : "没有待清理的隔离目录",
			),
		};
	}

	/**
	 * Safely clean invalid worktrees (no uncommitted changes, no unmerged commits, or the directory is gone), optionally cleaning merged orphan `steward/*` branches.
	 * Worktrees that are executing, locked, have uncommitted changes or have unmerged commits are always kept.
	 */
	pruneWorktrees(
		options: {
			filter?: (record: WorktreeRecord) => boolean;
			pruneOrphanBranches?: boolean;
			includeDeletedTeams?: boolean;
			allTeams?: boolean;
			includeSquashed?: boolean;
			dryRun?: boolean;
			busySnapshotIds?: ReadonlySet<string>;
		} = {},
	): {
		ok: boolean;
		prunedIds: string[];
		prunedBranches: string[];
		prunedLocks: string[];
		kept: Array<{ taskId: string; reason: string }>;
		keptOrphanBranches: Array<{ branch: string; squashed: boolean }>;
		failed: string[];
		failedZh?: string[];
		dryRun?: boolean;
		message: string;
		messageZh?: string;
	} {
		const dryRun = options.dryRun === true;
		const inFlightIds = new Set(readTasks(this.paths).map((task) => task.taskId));
		const openTaskLedger = readTaskLedger(this.paths);
		for (const row of openTaskLedger.values()) {
			if (row.worktreeId && row.state !== "pending_review" && !row.reportedDone) {
				inFlightIds.add(row.worktreeId);
			}
		}
		try {
			const wfLedger = readWorkflowLedger(this.paths);
			for (const wf of Object.values(wfLedger.workflows)) {
				if (wf.status !== "completed" && wf.status !== "cancelled") {
					if (Object.values(wf.nodes).some((n) => n.state === "running")) {
						inFlightIds.add(wf.id);
					}
				}
			}
		} catch {
			// Best-effort workflow liveness check.
		}
		const isActiveScratchParent = (ownerTaskId: string | undefined): boolean => {
			if (!ownerTaskId) return false;
			if (inFlightIds.has(ownerTaskId)) return true;
			const row = openTaskLedger.get(ownerTaskId);
			return Boolean(row && row.state !== "pending_review" && !row.reportedDone);
		};
		const listed = this.worktreeListDetailed();
		// Deepest first: once subordinates are cleaned, an empty parent worktree can be safely reclaimed in the same round.
		const records = deepestFirst(listed.records);
		const prunedIds: string[] = [];
		const prunedIdSet = new Set<string>();
		let prunedLocks: string[] = [];
		const kept: Array<{ taskId: string; reason: string; reasonZh?: string }> = [];
		const failed: string[] = listed.probeFailures.map((failure) => `${failure.subject ? `${failure.subject}: ` : ""}${failure.detail}`);
		const failedZh: string[] = listed.probeFailures.map((failure) => `${failure.subject ? `${failure.subject}：` : ""}${failure.detailZh ?? failure.detail}`);

		for (const record of records) {
			if (options.filter && !options.filter(record)) continue;
			if (isSnapshotWorktree(record)) {
				if (options.busySnapshotIds?.has(record.taskId)) {
					kept.push({
						taskId: record.taskId,
						reason: "integration snapshot is running a bg_task",
						reasonZh: "集成快照仍有正在运行的 bg_task",
					});
					continue;
				}
			} else if (isScratchWorktree(record)) {
				if (isActiveScratchParent(record.ownerTaskId)) {
					kept.push({
						taskId: record.taskId,
						reason: `experimental scratch worktree for active task ${record.ownerTaskId}`,
						reasonZh: `在途任务 ${record.ownerTaskId} 的实验性 scratch 工作树`,
					});
					continue;
				}
			} else if (inFlightIds.has(record.taskId)) {
				kept.push({ taskId: record.taskId, reason: "the task is still running", reasonZh: "任务仍在执行中" });
				continue;
			}
			const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				const current = this.worktreeOf(record.taskId);
				if (!current) continue;
				if (isSnapshotWorktree(current)) {
					if (options.busySnapshotIds?.has(current.taskId)) {
						kept.push({
							taskId: current.taskId,
							reason: "integration snapshot is running a bg_task",
							reasonZh: "集成快照仍有正在运行的 bg_task",
						});
						continue;
					}
					if (dryRun) {
						prunedIds.push(current.taskId);
						prunedIdSet.add(current.taskId);
						continue;
					}
					const cleaned = removeWorktree(current, { force: true, teamName: this.paths.teamName });
					if (cleaned.ok) {
						prunedIds.push(current.taskId);
						prunedIdSet.add(current.taskId);
						if (removeHeldLockFile(lockPath, release)) {
							prunedLocks.push(basename(lockPath));
						}
						release = undefined;
					} else {
						failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
						failedZh.push(`${current.taskId}：${cleaned.reasonZh ?? cleaned.reason ?? "清理失败"}`);
					}
					continue;
				}
				if (isScratchWorktree(current)) {
					const freshParentRow = current.ownerTaskId ? readTaskLedger(this.paths).get(current.ownerTaskId) : undefined;
					if (
						current.ownerTaskId &&
						(this.executionClaimRefusal(current.ownerTaskId) ||
							(freshParentRow && freshParentRow.state !== "pending_review" && !freshParentRow.reportedDone))
					) {
						inFlightIds.add(current.ownerTaskId);
						kept.push({
							taskId: current.taskId,
							reason: `experimental scratch worktree for active task ${current.ownerTaskId}`,
							reasonZh: `在途任务 ${current.ownerTaskId} 的实验性 scratch 工作树`,
						});
						continue;
					}
					if (dryRun) {
						prunedIds.push(current.taskId);
						prunedIdSet.add(current.taskId);
						continue;
					}
					const cleaned = removeWorktree(current, { force: true, teamName: this.paths.teamName });
					if (cleaned.ok) {
						prunedIds.push(current.taskId);
						prunedIdSet.add(current.taskId);
						if (removeHeldLockFile(lockPath, release)) {
							prunedLocks.push(basename(lockPath));
						}
						release = undefined;
					} else {
						failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
						failedZh.push(`${current.taskId}：${cleaned.reasonZh ?? cleaned.reason ?? "清理失败"}`);
					}
					continue;
				}
				// The snapshot was read before taking the lock: another process may have re-registered this worktree between "snapshot" and "exclusive lock" as the
				// required directory for rework/recovery (e.g. pending_review pushed back to active with its original reworkWorktree).
				// The ledger must be re-read inside the exclusive lock, or the stale snapshot deletes a just-reused directory and `isolateFor` reports "the original task's worktree no longer exists".
				const claim = this.executionClaimRefusal(current.taskId);
				if (claim) {
					inFlightIds.add(current.taskId);
					kept.push({ taskId: current.taskId, reason: "the task is still running", reasonZh: "任务仍在执行中" });
					continue;
				}
				const dependents = this.dependentWorktrees(current.taskId).filter((entry) => !prunedIdSet.has(entry.taskId));
				if (dependents.length > 0) {
					kept.push({
						taskId: current.taskId,
						reason: `still has dependent worktrees (${dependents.map((entry) => entry.taskId).join(", ")})`,
						reasonZh: `仍有下级工作树依赖（${dependents.map((entry) => entry.taskId).join("、")}）`,
					});
					continue;
				}
				const delivery = inspectWorktreeDeliveryState(current);
				const canPrune = options.includeSquashed ? delivery.safeToPruneSquashed : delivery.safeToPrune;
				if (!canPrune) {
					kept.push({ taskId: current.taskId, reason: delivery.reason, reasonZh: delivery.reasonZh });
					continue;
				}
				if (dryRun) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					continue;
				}
				const cleaned = removeWorktree(current, { force: !delivery.exists, teamName: this.paths.teamName });
				if (cleaned.ok) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					if (removeHeldLockFile(lockPath, release)) {
						prunedLocks.push(basename(lockPath));
					}
					release = undefined;
				} else {
					failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
					failedZh.push(`${current.taskId}：${cleaned.reasonZh ?? cleaned.reason ?? "清理失败"}`);
				}
			} catch (error) {
				if (error instanceof ProjectBusyError) {
					kept.push({ taskId: record.taskId, reason: "the isolation directory is in use or under review", reasonZh: "隔离目录正在使用或验收中" });
				} else {
					failed.push(`${record.taskId}: ${(error as Error).message}`);
					failedZh.push(`${record.taskId}：${(error as Error).message}`);
				}
			} finally {
				release?.();
			}
		}

		let prunedBranches: string[] = [];
		let keptOrphanBranches: Array<{ branch: string; squashed: boolean }> = [];
		if (options.pruneOrphanBranches) {
			const activeBranches = new Set(
				this.worktreeList()
					.filter((r) => !prunedIdSet.has(r.taskId))
					.map((r) => r.branch)
					.filter(Boolean),
			);
			const branchRes = pruneOrphanStewardBranches(this.cwd, activeBranches, this.paths.teamName, {
				includeDeletedTeams: options.includeDeletedTeams ?? true,
				allTeams: options.allTeams ?? false,
				includeSquashed: options.includeSquashed ?? false,
				dryRun,
			});
			prunedBranches = [...branchRes.prunedMerged, ...branchRes.prunedSquashed];
			keptOrphanBranches = branchRes.kept;
			for (const failure of branchRes.probeFailures) {
				const subject = failure.subject ? `${failure.subject}: ` : "temporary branches: ";
				const subjectZh = failure.subject ? `${failure.subject}：` : "临时分支：";
				failed.push(`${subject}${failure.detail}`);
				failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
			}
			if (!dryRun) {
				const artifacts = pruneStaleWorktreeArtifactsDetailed(this.cwd, this.paths.teamName);
				for (const failure of artifacts.probeFailures) {
					const subject = failure.subject ? `${failure.subject}: ` : "worktree artifacts: ";
					const subjectZh = failure.subject ? `${failure.subject}：` : "工作树产物：";
					failed.push(`${subject}${failure.detail}`);
					failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
				}
			}
		}
		if (!options.filter && !dryRun) {
			prunedLocks = [
				...new Set([
					...prunedLocks,
					...pruneStaleWorktreeLocks(this.cwd, { activeTaskIds: inFlightIds, teamName: this.paths.teamName }),
				]),
			].sort();
		}

		const verb = dryRun ? "will prune" : "pruned";
		const verbZh = dryRun ? "将清理" : "已清理";
		const parts: string[] = [];
		const partsZh: string[] = [];
		if (prunedIds.length > 0) {
			parts.push(`${verb} ${prunedIds.length} invalid worktree(s) (${prunedIds.join(", ")})`);
			partsZh.push(`${verbZh} ${prunedIds.length} 项无效 worktree（${prunedIds.join("、")}）`);
		} else {
			parts.push("no invalid worktrees to prune");
			partsZh.push("没有可清理的无效 worktree");
		}
		if (prunedBranches.length > 0) {
			parts.push(`${verb} ${prunedBranches.length} merged orphan branch(es) (${prunedBranches.join(", ")})`);
			partsZh.push(`${verbZh} ${prunedBranches.length} 条已合入孤儿分支（${prunedBranches.join("、")}）`);
		}
		if (prunedLocks.length > 0) {
			parts.push(`reclaimed ${prunedLocks.length} orphaned stale worktree lock(s)`);
			partsZh.push(`已回收 ${prunedLocks.length} 个无主陈旧 worktree 锁`);
		}
		if (kept.length > 0) {
			parts.push(`kept ${kept.length} valid/in-flight worktree(s):\n${kept.map((item) => `- ${item.taskId}: ${item.reason}`).join("\n")}`);
			partsZh.push(
				`保留 ${kept.length} 项有效/在途 worktree：\n${kept.map((item) => `- ${item.taskId}：${item.reasonZh ?? item.reason}`).join("\n")}`,
			);
		}
		if (keptOrphanBranches.length > 0) {
			const squashedCount = keptOrphanBranches.filter((item) => item.squashed).length;
			const sqHint =
				squashedCount > 0 && !options.includeSquashed
					? ` (${squashedCount} of them have net changes already squashed into HEAD; pass --include-squashed to prune them after confirming)`
					: "";
			const sqHintZh =
				squashedCount > 0 && !options.includeSquashed
					? `（其中 ${squashedCount} 条净改动已 squash 合入 HEAD，确认后可用 --include-squashed 清理）`
					: "";
			const maxShow = 15;
			const shown = keptOrphanBranches
				.slice(0, maxShow)
				.map((item) => `- ${item.branch}${item.squashed ? " [already squashed]" : " [not merged]"}`)
				.join("\n");
			const shownZh = keptOrphanBranches
				.slice(0, maxShow)
				.map((item) => `- ${item.branch}${item.squashed ? " [已 squash 合入]" : " [未合入]"}`)
				.join("\n");
			const more = keptOrphanBranches.length > maxShow ? `\n- ... ${keptOrphanBranches.length - maxShow} more not listed` : "";
			const moreZh = keptOrphanBranches.length > maxShow ? `\n- … 另有 ${keptOrphanBranches.length - maxShow} 条未列出` : "";
			parts.push(`kept ${keptOrphanBranches.length} orphan temporary branch(es)${sqHint}:\n${shown}${more}`);
			partsZh.push(`保留 ${keptOrphanBranches.length} 条孤儿临时分支${sqHintZh}：\n${shownZh}${moreZh}`);
		}
		if (failed.length > 0) {
			parts.push(`cleanup failed for ${failed.length} item(s):\n${failed.map((item) => `- ${item}`).join("\n")}`);
			partsZh.push(`清理失败 ${failed.length} 项：\n${(failedZh.length > 0 ? failedZh : failed).map((item) => `- ${item}`).join("\n")}`);
		}

		return {
			ok: failed.length === 0,
			prunedIds,
			prunedBranches,
			prunedLocks,
			kept,
			keptOrphanBranches,
			failed,
			...(failedZh.length > 0 ? { failedZh } : {}),
			...(dryRun ? { dryRun: true } : {}),
			...msg(
				dryRun ? `[dry run: nothing was deleted]\n${parts.join("\n")}` : parts.join("\n"),
				dryRun ? `[演练未执行删除]\n${partsZh.join("\n")}` : partsZh.join("\n"),
			),
		};
	}

	private reviewWorktree(
		taskId: string,
		verb: BilingualMessage,
		review: (record: WorktreeRecord) => WorktreeReply,
		options: { force?: boolean; incremental?: boolean } = {},
	): WorktreeReply {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, ...msg(`task ${taskId} has no isolated checkout`, `任务 ${taskId} 没有隔离 checkout`) };
		const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		const incremental = options.incremental === true;
		let release: (() => void) | undefined;
		try {
			// Non-destructive incremental merge reads committed git refs without mutating or deleting `record.path`,
			// so a shared lock coexists cleanly with resident managers while still excluding concurrent exclusive drop/prune.
			release = acquireWorktreeLock(lockPath, incremental ? "shared" : "exclusive");
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== record.path || current.createdAt !== record.createdAt) {
				return {
					ok: false,
					...msg(`task ${taskId}'s isolation record has changed; refresh and retry.`, `任务 ${taskId} 的隔离记录已变化，请刷新后重试。`),
				};
			}
			if (!incremental && !options.force) {
				const claim = this.executionClaimRefusal(taskId);
				if (claim) return { ok: false, ...msg(claim.en, claim.zh) };
			}
			// Regardless of force, never leave orphan subordinates that lost their baseline and merge target (incremental merges keep the baseline intact).
			if (!incremental) {
				const dependents = this.dependentsRefusal(taskId, verb);
				if (dependents) return { ok: false, ...msg(dependents.en, dependents.zh) };
			}
			const result = review(current);
			if (
				!incremental &&
				result.ok &&
				!this.worktreeOf(taskId) &&
				!readTasks(this.paths).some((task) => task.taskId === taskId)
			) {
				removeHeldLockFile(lockPath, release);
				release = undefined;
			}
			return result;
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				return {
					ok: false,
					...msg(
						`the isolation directory of task ${taskId} is in use or under review; retry later. If it stays busy after every member turn ended, a member session may still hold the directory after a timed-out switch: run worktree({ action: "init" }) again to re-release that hold.`,
						`任务 ${taskId} 的隔离目录正在使用或验收，稍后再试。若所有成员回合已结束仍持续占用，可能是 cwd 切换超时后遗留的成员会话仍持旧目录：请再次执行 worktree({ action: "init" }) 以重新释放该占用。`,
					),
				};
			}
			return { ok: false, message: (error as Error).message };
		} finally {
			release?.();
		}
	}
}

/**
 * Sort for safe batch drop/cleanup:
 * 1. All non-department leaf task worktrees first (including index-less `base === ""` orphans whose true parent depth is unknown),
 *    because task worktrees are never baselines for other worktrees and clearing them first prevents `unknownBaselineRefusal`
 *    deadlocks on parent department branches;
 * 2. Department worktrees afterwards, deepest first (`b.depth - a.depth`), with index-less `base === ""` departments before
 *    indexed peers at the same depth so unknown-parent sub-departments clear before top-level department branches.
 */
function deepestFirst(records: WorktreeRecord[]): WorktreeRecord[] {
	const byId = new Map(records.map((record) => [record.taskId, record]));
	const byPath = new Map(records.map((record) => [record.path, record]));
	const depthOf = (record: WorktreeRecord): number => {
		let depth = 0;
		const seen = new Set<string>([record.taskId]);
		let current: WorktreeRecord | undefined = record;
		while (current) {
			const parent: WorktreeRecord | undefined =
				(current.parentTaskId ? byId.get(current.parentTaskId) : undefined) ??
				(current.parentPath ? byPath.get(current.parentPath) : undefined);
			if (!parent || seen.has(parent.taskId)) break;
			seen.add(parent.taskId);
			depth++;
			current = parent;
		}
		return depth;
	};
	return records
		.map((record, index) => ({
			record,
			index,
			depth: depthOf(record),
			isDept: isDepartmentWorktree(record) ? 1 : 0,
			knownBase: record.base === "" ? 0 : 1,
		}))
		.sort((a, b) => a.isDept - b.isDept || b.depth - a.depth || a.knownBase - b.knownBase || a.index - b.index)
		.map((entry) => entry.record);
}
