/**
 * Coordinate isolated worktrees for parallel write tasks and nested department main branches — facade.
 *
 * Implementations are decomposed by responsibility under `src/workflow/worktree/`:
 * - `coordinator-shared.ts`: shared types, constants, step-checkpoint helpers, refusal predicates, and ordering
 * - `coordinator-department.ts`: department main-branch lifecycle, sync, delivery reports, and realignment
 * - `coordinator-inspect.ts`: `worktree show`, integration preview, and integration snapshot creation
 * - `coordinator-locks.ts`: isolation allocation, member residency bindings, lock release, and `reviewWorktree`
 * - `coordinator-cleanup.ts`: drop, scratch worktree lifecycle, batch cleanup, and conservative prune
 * - `coordinator-merge.ts`: settlement preflight, merge/linear-merge execution, and resident rebind
 */

import type { NotPromise } from "../project/lock.js";
import type { OrdonPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type { Team } from "../team/types.js";
import type { DepartmentDeliveryReport, LinearDepartmentMergeResult } from "./dept-delivery-units.js";
import type { TaskStore } from "./task-store.js";
import type { IntegrationPreviewMode, IntegrationPreviewResult } from "./worktree-integration-preview.js";
import {
	departmentWorktreeId,
	isDepartmentWorktree,
	loadWorktreeById,
	loadWorktreesDetailed,
	type BilingualMessage,
	type needsIsolation,
	type SnapshotMergeVerification,
	type WorktreeListResult,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
	type WorktreeShowOptions,
} from "./worktree.js";
import {
	cleanupScratchWorktrees,
	createScratchWorktree,
	discardAllWorktrees,
	discardWorktree,
	dropScratchWorktree,
	pruneWorktrees,
	settleAllWorktrees,
} from "./worktree/coordinator-cleanup.js";
import {
	commitWorktree,
	ensureDepartmentWorktree,
	homeWorktreeOf,
	listDepartmentDeliveryReports,
	prewarmDepartmentDeliveryReportsAsync,
	prewarmDepartmentWorktreesAsync,
	realignDepartmentWorktree,
	requiresDepartmentIsolation,
	resolveWorktreeDepartment,
	syncWorktree,
} from "./worktree/coordinator-department.js";
import {
	createIntegrationSnapshot,
	inspectWorktree,
	previewIntegration,
} from "./worktree/coordinator-inspect.js";
import {
	bindMemberWorktree,
	bindSharedWorktree,
	ensureHomeBinding,
	ensureWorkflowWorktree,
	isolateFor,
	isolationVerdict,
	releaseWorktree,
	releaseWorktreeHolders,
	withReusedWorktree,
} from "./worktree/coordinator-locks.js";
import {
	executeSettleWorktree,
	linearMergeDepartmentWorktree,
	mergeWorktree,
	precheckSettle,
	resolveDepartmentSnapshotMergePlan,
	type DepartmentSnapshotMergePlan,
} from "./worktree/coordinator-merge.js";
import {
	checkpointSharedWorktreeForStep,
	dependentWorktrees,
	hasRegisteredDir,
	holdersOfDir,
	MAX_SCRATCH_WORKTREES_PER_MEMBER,
	MAX_SCRATCH_WORKTREES_PER_TASK,
	MAX_SNAPSHOT_WORKTREES_PER_OWNER,
	refreshWorkflowBaseSyncAfterMergeCompletion,
	workflowStepAwaitingDelivery,
	type CommitWorktreeResult,
	type CoordinatorBinding,
	type CoordinatorState,
	type CreateIntegrationSnapshotResult,
	type SyncWorktreeOptions,
	type SyncWorktreeResult,
	type WorktreeReply,
} from "./worktree/coordinator-shared.js";

export {
	checkpointSharedWorktreeForStep,
	MAX_SCRATCH_WORKTREES_PER_MEMBER,
	MAX_SCRATCH_WORKTREES_PER_TASK,
	MAX_SNAPSHOT_WORKTREES_PER_OWNER,
	refreshWorkflowBaseSyncAfterMergeCompletion,
	workflowStepAwaitingDelivery,
	type CreateIntegrationSnapshotResult,
	type SyncWorktreeOptions,
	type SyncWorktreeResult,
};

export class WorktreeCoordinator {
	/** Write tasks already started (taskId → member name). */
	readonly writers = new Map<string, string>();
	/** Members lock before switching into an isolated directory and are released only after a reset confirmation. */
	private readonly boundWorktrees = new Map<string, CoordinatorBinding>();
	/** An old lock replaced by a new binding before reset was confirmed: released as a stop-time fallback so it does not sit on disk forever. */
	private readonly orphanedLocks = new Set<() => void>();
	/** Bindings replaced by a newer one before their reset was confirmed: still registered checkout locks, releasable once that reset confirms. */
	private readonly displacedBindings = new Map<string, CoordinatorBinding>();
	/** A lock closure can sit in several buckets at once (displaced + orphaned), so it must be closed exactly once (WeakSet avoids retaining closures & DatabaseSync handles for the whole session). */
	private readonly releasedLocks = new WeakSet<() => void>();
	/** Serializes concurrent `settleWorktree` calls (merge/drop) and lets `prepareTaskWorkspace` wait for in-flight merges to finish. */
	private settleChain: Promise<void> = Promise.resolve();
	private activeSettles = 0;

	private readonly cwd: string;
	private readonly paths: OrdonPaths;
	private readonly pool: RackPool;
	private readonly state: CoordinatorState;

	constructor(cwd: string, paths: OrdonPaths, pool: RackPool) {
		this.cwd = cwd;
		this.paths = paths;
		this.pool = pool;
		this.state = {
			cwd: this.cwd,
			paths: this.paths,
			pool: this.pool,
			writers: this.writers,
			boundWorktrees: this.boundWorktrees,
			orphanedLocks: this.orphanedLocks,
			displacedBindings: this.displacedBindings,
			releaseOnce: (binding) => this.releaseOnce(binding),
			holdersOf: (dir) => this.holdersOf(dir),
			worktreeListDetailed: () => this.worktreeListDetailed(),
			worktreeList: () => this.worktreeList(),
			worktreeOf: (taskId) => this.worktreeOf(taskId),
			departmentWorktreeOf: (department) => this.departmentWorktreeOf(department),
			releaseWorktree: (member, options) => this.releaseWorktree(member, options),
		};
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

	/** Members currently bound (resident) in the given directory. */
	private holdersOf(dir: string): string[] {
		return holdersOfDir(this.state, dir);
	}

	/** Decide whether the current target needs a temporary worktree. */
	isolationVerdict(
		target: string,
		pendingTasks: Iterable<{ target: string }>,
		isWriteTask: (name: string) => boolean,
		forceIsolate = false,
	): ReturnType<typeof needsIsolation> {
		return isolationVerdict(this.state, target, pendingTasks, isWriteTask, forceIsolate);
	}

	/** Create or reuse an isolated checkout as needed, holding the shared lock to keep other processes from cleaning it. */
	isolateFor(
		taskId: string,
		target: string,
		team: Team,
		verdict: ReturnType<typeof needsIsolation>,
		existing?: WorktreeRecord,
		assigner?: string,
		options?: { autoCheckpointBase?: boolean },
	): { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string; reason: string; reasonZh: string; warning?: string } {
		return isolateFor(this.state, taskId, target, team, verdict, existing, assigner, options);
	}

	/**
	 * Ensure the team-level pipeline worktree (`<state>/worktrees/<wfId>`, branch `ordon/<wfId>`, no `owner` field) exists.
	 * Idempotent: if already created for an earlier step or round on the same `wfId`, refreshes its `node_modules` projection and reuses it.
	 */
	ensureWorkflowWorktree(
		wfId: string,
		options: {
			team: Team;
			owner: string;
			ownerDepartment?: string;
			assigner?: string;
			parentWorktreeId?: string;
			autoCheckpointBase?: boolean;
		},
	): { ok: true; record: WorktreeRecord; created: boolean; warning?: string } | { ok: false; message: string; messageZh?: string } {
		return ensureWorkflowWorktree(this.state, wfId, options);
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
		return bindSharedWorktree(this.state, worktreeId, target, record);
	}

	/** Put the member back in the main directory and release its shared lock. */
	async releaseWorktree(member: string, options: { requireConfirmed?: boolean } = {}): Promise<string | undefined> {
		return releaseWorktree(this.state, member, options);
	}

	/** Bind a member session (e.g. a department manager) to a given worktree directory and hold the shared lock; once switched in it can read and write freely inside the department main branch. */
	async bindMemberWorktree(member: string, record: WorktreeRecord & { stillCurrent?: () => boolean }): Promise<string | undefined> {
		return bindMemberWorktree(this.state, member, record);
	}

	/** Whether a department worker's write task must be isolated with the department main branch as baseline. */
	requiresDepartmentIsolation(target: string, team: Team, assigner?: string): boolean {
		return requiresDepartmentIsolation(this.state, target, team, assigner);
	}

	/** The department manager's resident working directory. */
	homeWorktreeOf(member: string, team: Team): WorktreeRecord | undefined {
		return homeWorktreeOf(this.state, member, team);
	}

	/** Keep the manager resident in its department worktree (idempotent). */
	async ensureHomeBinding(member: string, team: Team): Promise<{ bound: boolean; warning?: string }> {
		return ensureHomeBinding(this.state, member, team);
	}

	/** Before merging or cleaning a worktree, first release member bindings (e.g. a department manager) still resident there. */
	async releaseWorktreeHolders(taskId: string): Promise<string | undefined> {
		return releaseWorktreeHolders(this.state, taskId);
	}

	/** Whether the member is bound to, or still registered at, the given directory (ghost registrations included); `dir` defaults to any binding/registration. */
	hasRegisteredDir(member: string, dir?: string): boolean {
		return hasRegisteredDir(this.state, member, dir);
	}

	/** Subordinate worktrees targeting the given worktree as integration target (`parentTaskId` / `parentPath`). */
	dependentWorktrees(taskId: string, records: WorktreeRecord[] = this.worktreeList()): WorktreeRecord[] {
		return dependentWorktrees(this.state, taskId, records);
	}

	/** Registration guard when rework/recovery reuses an existing isolated directory. */
	withReusedWorktree<T>(
		taskId: string,
		expected: WorktreeRecord,
		run: () => T & NotPromise<T>,
	): { ok: true; value: T } | { ok: false; reason: string; reasonZh: string } {
		return withReusedWorktree<T>(this.state, taskId, expected, run);
	}

	/** Read-only precheck for merge / drop. */
	precheckSettle(
		taskId: string,
		action: "merge" | "drop",
		options: Parameters<typeof precheckSettle>[3] = {},
	): BilingualMessage | undefined {
		return precheckSettle(this.state, taskId, action, options);
	}

	private async serializeSettlement<T>(fn: () => Promise<T> | T): Promise<T> {
		const prev = this.settleChain;
		let release!: () => void;
		this.settleChain = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.activeSettles += 1;
		try {
			await prev;
			return await fn();
		} finally {
			this.activeSettles = Math.max(0, this.activeSettles - 1);
			release();
		}
	}

	/** Execute merge / drop safely under serialized settlement order. */
	async settleWorktree(
		taskId: string,
		action: "merge" | "drop",
		run: () => WorktreeReply,
		options: Parameters<typeof executeSettleWorktree>[4] = {},
	): Promise<WorktreeReply> {
		return this.serializeSettlement(() => executeSettleWorktree(this.state, taskId, action, run, options));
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

	/** Lazily create the department main branch and department worktree on demand (idempotent). */
	ensureDepartmentWorktree(
		department: string,
		team: Team,
		options: { owner?: string; assigner?: string } = {},
	):
		| { ok: true; record: WorktreeRecord; created: boolean; message: string; messageZh?: string }
		| { ok: false; message: string; messageZh?: string } {
		return ensureDepartmentWorktree(this.state, department, team, options);
	}

	/** Bring the superior baseline branch's latest commits into a department (`dept-*`) or workflow (`wf-*`) worktree, or abort an in-progress sync merge. */
	syncWorktree(taskId: string, options: SyncWorktreeOptions = {}): SyncWorktreeResult {
		return syncWorktree(this.state, taskId, options);
	}

	/** Derive the department an isolated worktree belongs to. */
	resolveWorktreeDepartment(record: WorktreeRecord, team: Team, taskStore?: TaskStore): string | undefined {
		return resolveWorktreeDepartment(this.state, record, team, taskStore);
	}

	inspectWorktree(
		taskId: string,
		options?: WorktreeShowOptions,
	): { ok: boolean; message: string; messageZh?: string; diff?: string; provenance?: import("./tree-provenance.js").DeliveryTreeProvenance } {
		return inspectWorktree(this.state, taskId, options);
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
		return previewIntegration(this.state, ids, options);
	}

	/** Materialize a clean simulated integration combination into a disposable detached worktree (`snap-*`). */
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
			workflowSnapshotIds?: ReadonlySet<string>;
		},
	): CreateIntegrationSnapshotResult {
		return createIntegrationSnapshot(this.state, ids, options);
	}

	listDepartmentDeliveryReports(
		options: { ownerDepartment?: string; skipDependencyProbe?: boolean } = {},
	): DepartmentDeliveryReport[] {
		return listDepartmentDeliveryReports(this.state, options);
	}

	prewarmDepartmentDeliveryReportsAsync(
		options: { ownerDepartment?: string; skipDependencyProbe?: boolean; primeDirtyMemo?: boolean } = {},
	): Promise<number> {
		return prewarmDepartmentDeliveryReportsAsync(this.state, options);
	}

	prewarmDepartmentWorktreesAsync(
		ids?: readonly string[],
		options: { skipDependencyProbe?: boolean; primeDirtyMemo?: boolean } = {},
	): Promise<number> {
		return prewarmDepartmentWorktreesAsync(this.state, ids, options);
	}

	resolveDepartmentSnapshotMergePlan(
		snapshotId: string,
		options: { busySnapshotIds?: ReadonlySet<string>; workflowSnapshotIds?: ReadonlySet<string> } = {},
	): DepartmentSnapshotMergePlan {
		return resolveDepartmentSnapshotMergePlan(this.state, snapshotId, options);
	}

	linearMergeDepartmentWorktree(
		taskId: string,
		options: {
			targetDir?: string;
			units?: readonly string[];
			mode?: "linear" | "squash";
			message?: string;
			keepWorktree?: boolean;
			requester?: string;
			mainWriter?: string;
			isMemberActive?: (member: string) => boolean;
			isReadOnlyResident?: (member: string) => boolean;
			snapshotVerification?: SnapshotMergeVerification;
		} = {},
	): Promise<LinearDepartmentMergeResult & { record?: WorktreeRecord; targetDir?: string }> {
		return this.serializeSettlement(() => linearMergeDepartmentWorktree(this.state, taskId, options));
	}

	/** Resident members currently bound to `dir`. */
	holdersOfDir(dir: string): string[] {
		return this.holdersOf(dir);
	}

	/** Create an explicit host-proxied commit inside a Ordon-managed worktree (`wf-*`, `dept-*`, or `scratch-*`). */
	commitWorktree(
		taskId: string,
		message: string,
		options?: Parameters<typeof commitWorktree>[3],
	): CommitWorktreeResult {
		return commitWorktree(this.state, taskId, message, options);
	}

	/** Safely align a standing department main-branch worktree onto `targetDir`'s HEAD after a full linear merge. */
	realignDepartmentWorktree(
		taskId: string,
		targetDir: string,
		options: {
			isMemberActive?: (member: string) => boolean;
			shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
		} = {},
	): Promise<{ ok: boolean; alignedTo?: string; reason?: string; reasonZh?: string }> {
		return this.serializeSettlement(() => realignDepartmentWorktree(this.state, taskId, targetDir, options));
	}

	mergeWorktree(
		taskId: string,
		options: {
			mainWriter?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			keepWorktree?: boolean;
			commit?: string;
			abortOnConflict?: boolean;
			snapshotVerification?: SnapshotMergeVerification;
			dropIgnored?: boolean;
		} = {},
	): { ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string } {
		return mergeWorktree(this.state, taskId, options);
	}

	discardWorktree(
		taskId: string,
		options: { force?: boolean } = {},
	): { ok: boolean; message: string; messageZh?: string } {
		return discardWorktree(this.state, taskId, options);
	}

	/** Create a disposable experimental scratch worktree strictly inside the owning member's `members/<dir>/worktrees/` folder. */
	createScratchWorktree(
		input: Parameters<typeof createScratchWorktree>[1],
	): { ok: true; record: WorktreeRecord; message: string } | { ok: false; message: string } {
		return createScratchWorktree(this.state, input);
	}

	/** Drop a single experimental scratch worktree. */
	dropScratchWorktree(scratchId: string, options: { owner?: string } = {}): { ok: boolean; message: string } {
		return dropScratchWorktree(this.state, scratchId, options);
	}

	/** Unconditionally reclaim matching experimental scratch worktrees. */
	cleanupScratchWorktrees(predicate: (record: WorktreeRecord) => boolean): { removed: string[]; failed: string[] } {
		return cleanupScratchWorktrees(this.state, predicate);
	}

	/** Drop every isolated directory in a batch. */
	discardAllWorktrees(options: { force?: boolean } = {}): ReturnType<typeof discardAllWorktrees> {
		return discardAllWorktrees(this.state, options);
	}

	/** Asynchronously drop every isolated directory in a batch. */
	async settleAllWorktrees(
		dropOne: (taskId: string) => Promise<{ ok: boolean; message: string; messageZh?: string }>,
		options: { force?: boolean } = {},
	): ReturnType<typeof settleAllWorktrees> {
		return settleAllWorktrees(this.state, dropOne, options);
	}

	/** Safely clean invalid worktrees and optionally merged orphan `ordon/*` branches. */
	pruneWorktrees(options: Parameters<typeof pruneWorktrees>[1] = {}): ReturnType<typeof pruneWorktrees> {
		return pruneWorktrees(this.state, options);
	}
}
