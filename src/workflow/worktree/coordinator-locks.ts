import { existsSync } from "node:fs";
import { type NotPromise, ProjectBusyError } from "../../project/lock.js";
import { departmentBy } from "../../team/department.js";
import type { Team } from "../../team/types.js";
import { readTasks } from "../task-journal.js";
import {
	WorktreeError,
	acquireWorktreeLock,
	createWorktree,
	dirtyProjectFiles,
	findBrokenNodeModulesSymlinks,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	needsIsolation,
	probeRepo,
	projectWorktreeNodeModules,
	removeHeldLockFile,
	shouldIsolateTask,
	worktreeLockFile,
	type BilingualMessage,
	type WorktreeRecord,
} from "../worktree.js";
import { checkpointWorktreeCommit } from "./git-ops.js";
import { ensureDepartmentWorktree, homeWorktreeOf } from "./coordinator-department.js";
import {
	dependentsRefusal,
	executionClaimRefusal,
	ghostDirOf,
	msg,
	type CoordinatorState,
	type WorktreeReply,
} from "./coordinator-shared.js";

/** Decide whether the current target needs a temporary worktree. */
export function isolationVerdict(
	state: CoordinatorState,
	target: string,
	pendingTasks: Iterable<{ target: string }>,
	isWriteTask: (name: string) => boolean,
	forceIsolate = false,
): ReturnType<typeof needsIsolation> {
	let hasWriter = forceIsolate;
	if (!hasWriter) {
		for (const name of state.writers.values()) {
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
	return needsIsolation({ root: state.cwd, hasWriter });
}

/** Create or reuse an isolated checkout as needed, holding the shared lock to keep other processes from cleaning it. */
export function isolateFor(
	state: CoordinatorState,
	taskId: string,
	target: string,
	team: Team,
	verdict: ReturnType<typeof needsIsolation>,
	existing?: WorktreeRecord,
	assigner?: string,
	options?: { autoCheckpointBase?: boolean },
): { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string; reason: string; reasonZh: string; warning?: string } {
	// The binding may have to be replaced while the previous checkout's reset is still unconfirmed (a member must keep working, so a
	// new task cannot wait for a confirmation that this host may never grant). Its lock closure must not be dropped: it moves to
	// `displacedBindings`, where a later reset of that same registered directory can still release it (and `releaseAllLocks` covers stop).
	const previous = state.boundWorktrees.get(target);
	const isolate = shouldIsolateTask({ role: team.members[target]?.role, onlyWriteTask: true, hasWriter: verdict.isolation });
	const repo = existing?.root ?? verdict.repo;
	if (!repo || (!existing && !isolate)) return { isolation: false, reason: verdict.reason };
	const lockRoot = existing?.stateRoot ?? state.cwd;
	const lockFile = worktreeLockFile(lockRoot, taskId, state.paths.teamName);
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
			deptBase = state.departmentWorktreeOf(ownerDept);
			const deptLead = departmentBy(team, ownerDept)?.manager;
			if ((!deptBase || !existsSync(deptBase.path)) && assigner && assigner !== "boss" && assigner === deptLead) {
				const ensured = ensureDepartmentWorktree(state, ownerDept, team, { owner: deptLead });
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
			// (never auto-checkpoint the user's root main repo; on internal department worktrees, optionally auto-checkpoint so subordinates inherit WIP cleanly with zero merge/writeScope conflicts).
			const baseDir = useDeptBase && deptBase ? deptBase.path : repo;
			const where = useDeptBase && deptBase ? `department main-branch worktree (${deptBase.branch})` : "main directory";
			const dirty = dirtyProjectFiles(baseDir, 5);
			if (dirty.ok && dirty.files.length > 0) {
				let checkpointed = false;
				if (useDeptBase && deptBase && options?.autoCheckpointBase === true) {
					const cp = checkpointWorktreeCommit(
						deptBase.path,
						`steward(${deptBase.taskId}/pre-branch): auto-checkpoint before branching ${taskId}`,
					);
					if (cp.ok) {
						checkpointed = true;
					} else {
						warnings.push(
							`Note: failed to auto-checkpoint ${where} (${cp.reason}); task ${taskId}'s worktree is cut from committed HEAD without uncommitted changes.`,
						);
					}
				}
				if (!checkpointed && !(useDeptBase && deptBase && options?.autoCheckpointBase === true)) {
					const total = dirty.files.length + dirty.more;
					const preview = dirty.files.join(", ") + (dirty.more > 0 ? ` and ${total} files in total` : "");
					warnings.push(
						`Note: ${where} has uncommitted changes (${preview}); the isolated worktree of task ${taskId} is cut from its HEAD and does not include them — commit them first if the work should build on them.`,
					);
				}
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
				root: state.cwd,
				taskId,
				teamName: state.paths.teamName,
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
			const olderDisplaced = state.displacedBindings.get(target);
			if (olderDisplaced && olderDisplaced.release !== previous.release) state.orphanedLocks.add(olderDisplaced.release);
			state.displacedBindings.set(target, previous);
		} else if (previous && previous.release !== release) {
			// Same-path rebind: overwriting the binding below would lose the old release closure and leak its SQLite shared lock.
			state.releaseOnce(previous);
		}
		state.boundWorktrees.set(target, { release, dir: record.path });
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
export function ensureWorkflowWorktree(
	state: CoordinatorState,
	wfId: string,
	options: {
		team: Team;
		owner: string;
		ownerDepartment?: string;
		assigner?: string;
		/** Optional parent pipeline worktree id (`wt/<parentWfId>`): branch from and merge back into this worktree instead of `dept-*`. */
		parentWorktreeId?: string;
		/** When true (default), auto-checkpoint uncommitted project changes on an internal department/parent base worktree before branching so subordinate branches inherit WIP cleanly. Never touches the root main repository. */
		autoCheckpointBase?: boolean;
	},
): { ok: true; record: WorktreeRecord; created: boolean; warning?: string } | { ok: false; message: string; messageZh?: string } {
	const repo = probeRepo(state.cwd);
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
	const existing = state.worktreeOf(wfId);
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
	const requestedParentWtId = options.parentWorktreeId?.trim() ?? "";
	let baseRecord: WorktreeRecord | undefined;
	let where = "main directory";
	if (requestedParentWtId) {
		const parentBase = state.worktreeOf(requestedParentWtId);
		if (
			!parentBase ||
			isDepartmentWorktree(parentBase) ||
			isScratchWorktree(parentBase) ||
			isSnapshotWorktree(parentBase) ||
			!existsSync(parentBase.path)
		) {
			return {
				ok: false,
				...msg(
					`parent pipeline worktree "${requestedParentWtId}" is missing or unreachable; refusing to silently fall back to the department or root branch for workflow ${wfId}.`,
					`父流水线工作树「${requestedParentWtId}」已不存在或失联，拒绝静默回退部门分支或根主分支切出流水线 ${wfId}。`,
				),
			};
		}
		baseRecord = parentBase;
		where = `parent pipeline worktree (${parentBase.branch})`;
	} else if (ownerDept) {
		let deptBase = state.departmentWorktreeOf(ownerDept);
		const deptLead = departmentBy(options.team, ownerDept)?.manager;
		if ((!deptBase || !existsSync(deptBase.path)) && options.owner !== "boss" && options.owner === deptLead) {
			const ensured = ensureDepartmentWorktree(state, ownerDept, options.team, { owner: deptLead });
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
		if (deptBase && existsSync(deptBase.path)) {
			baseRecord = deptBase;
			where = `department main-branch worktree (${deptBase.branch})`;
		}
	}
	const warnings: string[] = [];
	const baseDir = baseRecord ? baseRecord.path : repo.root;
	const dirty = dirtyProjectFiles(baseDir, 5);
	if (dirty.ok && dirty.files.length > 0) {
		if (baseRecord && options.autoCheckpointBase !== false) {
			const cp = checkpointWorktreeCommit(
				baseRecord.path,
				`steward(${baseRecord.taskId}/pre-branch): auto-checkpoint before branching ${wfId}`,
			);
			if (!cp.ok) {
				warnings.push(
					`Note: failed to auto-checkpoint ${where} (${cp.reason}); workflow ${wfId}'s worktree is cut from committed HEAD without uncommitted changes.`,
				);
			}
		} else {
			const total = dirty.files.length + dirty.more;
			const preview = dirty.files.join(", ") + (dirty.more > 0 ? ` and ${total} files in total` : "");
			warnings.push(
				`Note: ${where} has uncommitted changes (${preview}); workflow ${wfId}'s worktree is cut from HEAD and does not include them.`,
			);
		}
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
			root: state.cwd,
			taskId: wfId,
			teamName: state.paths.teamName,
			allowDirty: true,
			department: ownerDept,
			assigner: options.assigner ?? options.owner,
			...(baseRecord ? { baseDir: baseRecord.path, parentTaskId: baseRecord.taskId } : {}),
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
export function bindSharedWorktree(
	state: CoordinatorState,
	worktreeId: string,
	target: string,
	record: WorktreeRecord,
): { record: WorktreeRecord; lockFile: string } {
	const previous = state.boundWorktrees.get(target);
	const lockRoot = record.stateRoot ?? state.cwd;
	const lockFile = worktreeLockFile(lockRoot, worktreeId, state.paths.teamName);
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
			const olderDisplaced = state.displacedBindings.get(target);
			if (olderDisplaced && olderDisplaced.release !== previous.release) state.orphanedLocks.add(olderDisplaced.release);
			state.displacedBindings.set(target, previous);
		} else if (previous && previous.release !== release) {
			state.releaseOnce(previous);
		}
		state.boundWorktrees.set(target, { release, dir: record.path });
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
export async function releaseWorktree(
	state: CoordinatorState,
	member: string,
	options: { requireConfirmed?: boolean } = {},
): Promise<string | undefined> {
	const current = state.boundWorktrees.get(member);
	// No in-memory binding is not the same as "no holder": a timed-out/rolled-back cwd switch leaves only the pool registration, and the
	// child process may still hold the checkout's shared lock. That ghost registration must be releasable, otherwise merge/drop can never win the exclusive lock.
	const ghostDir = current ? undefined : ghostDirOf(state, member);
	if (!current && !ghostDir) return undefined;
	// A binding published by `isolateFor` is only trustworthy once the pool registration points at that directory. When the cwd
	// switch never landed (the isolate was rolled back), `releaseMemberDir` would scan and "confirm" a checkout the member never
	// used while the old registration stayed; the displaced (still registered) checkout is the one that can be released instead.
	const registered = state.pool.memberDir(member);
	const displaced = state.displacedBindings.get(member);
	// An absent registration is not a displaced checkout: a member bound in memory only (no session switch yet, or a pool without a
	// live child) must keep the conservative path below, where its own lock stays until the reset RPC confirms the exit.
	if (current && registered !== undefined && registered !== current.dir) {
		state.boundWorktrees.delete(member);
		state.releaseOnce(current);
		if (!displaced || displaced.dir !== registered) return undefined;
		const releasedOld = await state.pool.releaseMemberDir(member, displaced.dir).catch(() => undefined);
		if (releasedOld?.confirmed !== true) {
			return `the member directory could not be reset: ${releasedOld?.reason ?? "the previous checkout is still registered"}. Its earlier checkout stays protected; review it after the member leaves.`;
		}
		state.displacedBindings.delete(member);
		state.releaseOnce(displaced);
		return undefined;
	}
	const dir = current?.dir ?? (ghostDir as string);
	let confirmed = false;
	let reason = "reset of the member directory is not confirmed";
	let reasonZh = "成员目录复位未确认";
	try {
		const result = await state.pool.releaseMemberDir(member, dir);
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
	const replaced = state.boundWorktrees.get(member) !== current;
	// The displaced (still registered) checkout's lock closure is safe to release as soon as this reset is confirmed, no
	// matter whether this call still has an in-memory binding (`current`). The ghost-registration path below (no `current`, e.g.
	// when a retry follows the `registered !== current.dir` branch that already dropped the local binding) must not skip it,
	// otherwise the old checkout's shared worktree lock stays held forever (merge/drop/prune keep answering ProjectBusyError).
	if (confirmed && displaced && displaced.dir === dir) {
		state.displacedBindings.delete(member);
		state.releaseOnce(displaced);
	}
	if (!current) {
		// Ghost registration: no in-memory lock belongs to this process; the pool-side release already cleared (confirmed) or kept (unconfirmed) the directory trace.
		if (confirmed) return undefined;
		if (options.requireConfirmed) throw new WorktreeError(reason, reasonZh);
		return `the member directory could not be reset: ${reason}. The isolation directory stays protected; review it after the member leaves.`;
	}
	if (!replaced && confirmed) {
		state.boundWorktrees.delete(member);
		state.releaseOnce(current);
		return undefined;
	}
	if (replaced && confirmed) {
		state.releaseOnce(current);
		return undefined;
	}
	if (replaced) state.orphanedLocks.add(current.release);
	// Before starting, the previous checkout must be confirmed released: throwing here means refusing to work in a directory of unknown ownership.
	if (options.requireConfirmed) throw new WorktreeError(reason, reasonZh);
	return replaced
		? `the member directory could not be reset: ${reason}. That member has already been rebound to a new task, so the old lock will not release the new binding.`
		: `the member directory could not be reset: ${reason}. The isolation directory stays protected; review it after the member leaves.`;
}

/** Bind a member session (e.g. a department manager) to a given worktree directory and hold the shared lock; once switched in it can read and write freely inside the department main branch. */
export async function bindMemberWorktree(
	state: CoordinatorState,
	member: string,
	record: WorktreeRecord & { stillCurrent?: () => boolean },
): Promise<string | undefined> {
	const current = state.boundWorktrees.get(member);
	if (current?.dir === record.path) return undefined;
	if (current) {
		const warn = await state.releaseWorktree(member);
		if (warn) return warn;
		// A newer binding installed while the old one was being reset belongs to someone else: never release or replace it.
		if (state.boundWorktrees.has(member)) return undefined;
		// That reset is an async boundary: the caller's authorization can expire while it runs, so re-check before taking the new lock.
		if (record.stillCurrent && !record.stillCurrent()) return undefined;
	}
	const lockFile = worktreeLockFile(record.stateRoot ?? state.cwd, record.taskId, state.paths.teamName);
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
		state.boundWorktrees.set(member, { release, dir: record.path });
		await state.pool.setMemberDir(member, record.path, lockFile);
		return undefined;
	} catch (error) {
		const bound = state.boundWorktrees.get(member);
		if (bound?.release === release) state.boundWorktrees.delete(member);
		release?.();
		return `failed to switch the worktree directory (${record.path}): ${(error as Error).message}`;
	}
}

/**
 * Keep the manager resident in its department worktree (idempotent; no switch when already resident in the same directory).
 * With no resident directory it returns `{ bound: false }` and leaves the existing binding alone, for the caller to handle as before.
 */
export async function ensureHomeBinding(
	state: CoordinatorState,
	member: string,
	team: Team,
): Promise<{ bound: boolean; warning?: string }> {
	const home = homeWorktreeOf(state, member, team);
	if (!home) return { bound: false };
	const warning = await bindMemberWorktree(state, member, home);
	return warning ? { bound: false, warning } : { bound: true };
}

/** Before merging or cleaning a worktree, first release member bindings (e.g. a department manager) still resident there, avoiding a self-inflicted ProjectBusyError. */
export async function releaseWorktreeHolders(state: CoordinatorState, taskId: string): Promise<string | undefined> {
	const record = state.worktreeOf(taskId);
	if (!record) return undefined;
	for (const member of state.holdersOf(record.path)) {
		const warn = await state.releaseWorktree(member);
		if (warn) return warn;
	}
	return undefined;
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
export function withReusedWorktree<T>(
	state: CoordinatorState,
	taskId: string,
	expected: WorktreeRecord,
	run: () => T & NotPromise<T>,
): { ok: true; value: T } | { ok: false; reason: string; reasonZh: string } {
	const lockPath = worktreeLockFile(expected.stateRoot ?? state.cwd, taskId, state.paths.teamName);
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
		const current = state.worktreeOf(taskId);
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

export function reviewWorktree(
	state: CoordinatorState,
	taskId: string,
	verb: BilingualMessage,
	review: (record: WorktreeRecord) => WorktreeReply,
	options: { force?: boolean; incremental?: boolean } = {},
): WorktreeReply {
	const record = state.worktreeOf(taskId);
	if (!record) return { ok: false, ...msg(`task ${taskId} has no isolated checkout`, `任务 ${taskId} 没有隔离 checkout`) };
	const lockPath = worktreeLockFile(record.stateRoot ?? state.cwd, taskId, state.paths.teamName);
	const incremental = options.incremental === true;
	let release: (() => void) | undefined;
	try {
		// Non-destructive incremental merge reads committed git refs without mutating or deleting `record.path`,
		// so a shared lock coexists cleanly with resident managers while still excluding concurrent exclusive drop/prune.
		release = acquireWorktreeLock(lockPath, incremental ? "shared" : "exclusive");
		const current = state.worktreeOf(taskId);
		if (!current || current.path !== record.path || current.createdAt !== record.createdAt) {
			return {
				ok: false,
				...msg(`task ${taskId}'s isolation record has changed; refresh and retry.`, `任务 ${taskId} 的隔离记录已变化，请刷新后重试。`),
			};
		}
		if (!incremental && !options.force) {
			const claim = executionClaimRefusal(state, taskId);
			if (claim) return { ok: false, ...msg(claim.en, claim.zh) };
		}
		// Regardless of force, never leave orphan subordinates that lost their baseline and merge target (incremental merges keep the baseline intact).
		if (!incremental) {
			const dependents = dependentsRefusal(state, taskId, verb);
			if (dependents) return { ok: false, ...msg(dependents.en, dependents.zh) };
		}
		const result = review(current);
		if (
			!incremental &&
			result.ok &&
			!state.worktreeOf(taskId) &&
			!readTasks(state.paths).some((task) => task.taskId === taskId)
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
