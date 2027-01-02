import { existsSync } from "node:fs";
import { ProjectBusyError } from "../../project/lock.js";
import { reportFile, reportFileIfInside } from "../../project/paths.js";
import { departmentBy, parentOf } from "../../team/department.js";
import type { Team } from "../../team/types.js";
import { computeWorktreeContentDigest, computeWorktreeContentFingerprint } from "../acceptance-runner.js";
import { prewarmDepartmentInspectJobsAsync } from "../dept-unit-inspect-async.js";
import { inspectDepartmentDeliveryUnits, type DepartmentDeliveryReport } from "../dept-delivery-units.js";
import { readWorkflowHistoryMap } from "../graph-store.js";
import { readRegularFileSync } from "../safe-read-file.js";
import type { TaskStore } from "../task-store.js";
import { rebindVerificationEntriesAfterCheckpoint } from "../verification-store.js";
import {
	WorktreeError,
	abortWorktreeSync,
	acquireWorktreeLock,
	commitWorktreeChanges,
	createWorktree,
	departmentWorktreeId,
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	probeRepo,
	probeWorktreeBranch,
	realignDepartmentWorktreeToBase,
	removeWorktree,
	resolveMergeTarget,
	syncWorktree as syncWorktreeBranch,
	worktreeGitLockFile,
	worktreeLockFile,
	type WorktreeRecord,
} from "../worktree.js";
import { bindMemberWorktree } from "./coordinator-locks.js";
import {
	DEPARTMENT_CREATE_POLL_MS,
	DEPARTMENT_CREATE_WAIT_MS,
	dependentWorktrees,
	executionClaimRefusal,
	msg,
	sleepMs,
	type CommitWorktreeResult,
	type CoordinatorState,
	type SyncWorktreeOptions,
	type SyncWorktreeResult,
} from "./coordinator-shared.js";

/**
 * Whether a department worker's write task must be isolated with the department main branch as baseline (regardless of other parallel writers):
 * - The department already has a department main-branch worktree; or
 * - The assigner is that department's current manager (lazily creating the department main branch via `isolateFor`).
 * Git repositories only; boss's directly assigned workers are unaffected and keep the fast path "single writer runs in the main directory".
 */
export function requiresDepartmentIsolation(
	state: CoordinatorState,
	target: string,
	team: Team,
	assigner?: string,
): boolean {
	const member = team.members[target];
	if (member?.role !== "worker") return false;
	const dept = member.department?.trim();
	if (!dept) return false;
	const repoProbe = probeRepo(state.cwd);
	if (repoProbe.state === "not-git") return false;
	if (repoProbe.state === "unknown") {
		throw new WorktreeError(
			`cannot verify the Git state of ${state.cwd}; refusing to decide department isolation without it (${repoProbe.detail})`,
			`无法确认 ${state.cwd} 的 Git 状态，拒绝在未确认时决定部门隔离（${repoProbe.detail}）`,
		);
	}
	const repo = repoProbe.root;
	const record = state.departmentWorktreeOf(dept);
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
export function homeWorktreeOf(state: CoordinatorState, member: string, team: Team): WorktreeRecord | undefined {
	const current = team.members[member];
	if (!current || current.role !== "manager") return undefined;
	const dept = current.department?.trim();
	if (!dept || departmentBy(team, dept)?.manager !== member) return undefined;
	const record = state.departmentWorktreeOf(dept);
	return record && existsSync(record.path) ? record : undefined;
}

/**
 * Wait for a concurrent winner to land the department main branch on disk (directory checked out, branch and record agreeing).
 *
 * Called only after tree creation failed: at that point no ready department tree is in the record, so a ready record read here is necessarily
 * someone else's result; return idempotently as `created:false` instead of making the caller retry by hand.
 */
function awaitRacedDepartmentWorktree(state: CoordinatorState, taskId: string): WorktreeRecord | undefined {
	const deadline = Date.now() + DEPARTMENT_CREATE_WAIT_MS;
	for (;;) {
		const record = state.worktreeOf(taskId);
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
export function ensureDepartmentWorktree(
	state: CoordinatorState,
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
	const repoProbe = probeRepo(state.cwd);
	if (repoProbe.state === "unknown") {
		return {
			ok: false,
			...msg(
				`cannot verify the Git state of ${state.cwd}; refusing to treat it as a non-repository (${repoProbe.detail})`,
				`无法确认 ${state.cwd} 的 Git 状态，拒绝把它当作非仓库处理（${repoProbe.detail}）`,
			),
		};
	}
	if (repoProbe.state === "not-git") {
		return { ok: false, ...msg("the current directory is not a git repository; no department main branch is needed.", "当前目录不是 git 仓库，无需建立部门主分支。") };
	}
	const existing = state.departmentWorktreeOf(name);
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
		const lockPath = worktreeLockFile(existing.stateRoot ?? state.cwd, existing.taskId, state.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(lockPath, "exclusive");
			const current = state.departmentWorktreeOf(name);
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
				const dependents = dependentWorktrees(state, current.taskId);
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
				const cleaned = removeWorktree(current, { force: true, teamName: state.paths.teamName });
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
		const ensuredParent = ensureDepartmentWorktree(state, parentDept, team);
		if (!ensuredParent.ok) return ensuredParent;
		parentRecord = ensuredParent.record;
	}
	const deptId = departmentWorktreeId(name);
	const owner = options.owner ?? departmentBy(team, name)?.manager;
	const assigner = options.assigner ?? (parentDept ? departmentBy(team, parentDept)?.manager : "boss");
	try {
		const record = createWorktree({
			root: state.cwd,
			taskId: deptId,
			teamName: state.paths.teamName,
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
		const raced = awaitRacedDepartmentWorktree(state, deptId);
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
export function syncWorktree(
	state: CoordinatorState,
	taskId: string,
	options: SyncWorktreeOptions = {},
): SyncWorktreeResult {
	const record = state.worktreeOf(taskId);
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
		const claim = executionClaimRefusal(state, taskId);
		if (claim) {
			return {
				ok: false,
				...msg(`Refused to sync ${taskId}: ${claim.en}`, `拒绝同步 ${taskId}：${claim.zh}`),
			};
		}
	}
	const lockPath = worktreeLockFile(record.stateRoot ?? state.cwd, taskId, state.paths.teamName);
	const gitLockPath = worktreeGitLockFile(record.stateRoot ?? state.cwd, taskId, state.paths.teamName);
	let release: (() => void) | undefined;
	let releaseGit: (() => void) | undefined;
	try {
		// Department worktrees use a shared checkout lock so a manager resident inside `dept-*` can self-sync while excluding boss's merge/drop;
		// workflow (`wf-*`) worktrees take an exclusive checkout lock because no member step may run while the baseline is moving.
		release = acquireWorktreeLock(lockPath, isDept ? "shared" : "exclusive");
		releaseGit = acquireWorktreeLock(gitLockPath, "exclusive");
		const current = state.worktreeOf(taskId);
		if (!current || current.path !== record.path) {
			return { ok: false, ...msg(`worktree ${taskId} record has changed; refresh and retry.`, `工作树 ${taskId} 记录已变化，请刷新后重试。`) };
		}
		if (!isDept) {
			const claim = executionClaimRefusal(state, taskId);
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
		const synced = syncWorktreeBranch(current, {
			...(options.fromBranch ? { fromBranch: options.fromBranch } : {}),
			abortOnConflict,
			...(isDept
				? {}
				: {
						autoCheckpoint: true,
						checkpointMessage: `ordon(${taskId}/pre-sync): checkpoint before sync`,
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
export function resolveWorktreeDepartment(
	state: CoordinatorState,
	record: WorktreeRecord,
	team: Team,
	taskStore?: TaskStore,
): string | undefined {
	if (record.department !== undefined) return record.department.trim();
	const lookupMemberDept = (name: string | undefined): string | undefined => {
		if (!name) return undefined;
		const active = team.members[name];
		if (active) return (active.department ?? "").trim();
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
	const ownerSession = record.owner ? team.members[record.owner]?.sessionFile : undefined;
	// Read-side degradation: the department lookup only enriches a verdict, so an escaped member directory falls back to
	// the team-level file instead of aborting the resolver (the write side keeps `reportFile` strict).
	const rpt =
		taskRec?.reportPath ??
		reportFileIfInside(state.paths, record.taskId, record.owner, record.ownerGeneration ?? 1, ownerSession) ??
		reportFile(state.paths, record.taskId);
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

function collectScopedDepartmentInspectTargets(
	state: CoordinatorState,
	options: { ownerDepartment?: string } = {},
): Array<{ targetDir: string; deptRecord: WorktreeRecord; departmentName: string }> {
	const deptRecords = state.worktreeList().filter((r) => isDepartmentWorktree(r) && Boolean(r.department));
	const targets: Array<{ targetDir: string; deptRecord: WorktreeRecord; departmentName: string }> = [];
	const ownerDept = options.ownerDepartment?.trim() || "";
	for (const rec of deptRecords) {
		const deptName = rec.department!;
		const resolved = resolveMergeTarget(rec);
		const targetDir = resolved.ok ? resolved.plan.targetDir : state.cwd;
		if (!ownerDept) {
			// Boss view: top-level department branches targeting root repo.
			if (resolved.ok && resolved.plan.isNested) continue;
		} else {
			// Manager view: direct sub-department branches targeting this manager's department worktree.
			const ownDeptWt = state.departmentWorktreeOf(ownerDept);
			if (!ownDeptWt || targetDir !== ownDeptWt.path || deptName === ownerDept) continue;
		}
		targets.push({ targetDir, deptRecord: rec, departmentName: deptName });
	}
	return targets;
}

export function listDepartmentDeliveryReports(
	state: CoordinatorState,
	options: { ownerDepartment?: string; skipDependencyProbe?: boolean } = {},
): DepartmentDeliveryReport[] {
	const targets = collectScopedDepartmentInspectTargets(state, options);
	if (targets.length === 0) return [];
	const wfHistory = readWorkflowHistoryMap(state.paths);
	const reports: DepartmentDeliveryReport[] = [];
	for (const target of targets) {
		try {
			const report = inspectDepartmentDeliveryUnits({
				targetDir: target.targetDir,
				deptRecord: target.deptRecord,
				departmentName: target.departmentName,
				wfHistory,
				...(options.skipDependencyProbe ? { skipDependencyProbe: true } : {}),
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

/** Off-main-thread pre-warm for `listDepartmentDeliveryReports` (keeps foreground TUI responsive during `get_wf`). */
export async function prewarmDepartmentDeliveryReportsAsync(
	state: CoordinatorState,
	options: { ownerDepartment?: string; skipDependencyProbe?: boolean; primeDirtyMemo?: boolean } = {},
): Promise<number> {
	const targets = collectScopedDepartmentInspectTargets(state, options);
	if (targets.length === 0) return 0;
	return prewarmDepartmentInspectJobsAsync({
		workflowHistoryPath: state.paths.workflowHistory,
		getWfHistory: () => readWorkflowHistoryMap(state.paths),
		jobs: targets.map((t) => ({
			targetDir: t.targetDir,
			deptRecord: t.deptRecord,
			departmentName: t.departmentName,
			...(options.skipDependencyProbe ? { skipDependencyProbe: true } : {}),
		})),
		primeDirtyMemo: options.primeDirtyMemo,
	});
}

/** Off-main-thread pre-warm for specific `dept-*` worktree IDs (or all standing `dept-*` worktrees when `ids` is omitted). */
export async function prewarmDepartmentWorktreesAsync(
	state: CoordinatorState,
	ids?: readonly string[],
	options: { skipDependencyProbe?: boolean; primeDirtyMemo?: boolean } = {},
): Promise<number> {
	const requested = ids ? new Set(ids.map((id) => id.trim()).filter(Boolean)) : undefined;
	if (requested && requested.size === 0) return 0;
	const deptRecords = state
		.worktreeList()
		.filter(
			(r) =>
				isDepartmentWorktree(r) &&
				Boolean(r.department) &&
				(!requested || requested.has(r.taskId)),
		);
	if (deptRecords.length === 0) return 0;
	const jobs = deptRecords.map((rec) => {
		const resolved = resolveMergeTarget(rec);
		const targetDir = resolved.ok ? resolved.plan.targetDir : state.cwd;
		return {
			targetDir,
			deptRecord: rec,
			departmentName: rec.department!,
			...(options.skipDependencyProbe ? { skipDependencyProbe: true } : {}),
		};
	});
	return prewarmDepartmentInspectJobsAsync({
		workflowHistoryPath: state.paths.workflowHistory,
		getWfHistory: () => readWorkflowHistoryMap(state.paths),
		jobs,
		primeDirtyMemo: options.primeDirtyMemo,
	});
}

/**
 * Safely align a standing department main-branch worktree onto `targetDir`'s HEAD after a full
 * linear merge when `keepWorktree: true` keeps the department open.
 *
 * Skips conservatively (leaving `landings` provenance intact) whenever any child worktree depends
 * on the department branch, any resident member is active, or the exclusive source lock is busy.
 */
export async function realignDepartmentWorktree(
	state: CoordinatorState,
	taskId: string,
	targetDir: string,
	options: {
		isMemberActive?: (member: string) => boolean;
		shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
	} = {},
): Promise<{ ok: boolean; alignedTo?: string; reason?: string; reasonZh?: string }> {
	const record = state.worktreeOf(taskId);
	if (!record || !isDepartmentWorktree(record)) {
		return { ok: false, reason: "not a department worktree", reasonZh: "不是部门工作树" };
	}
	if (dependentWorktrees(state, taskId).length > 0) {
		return {
			ok: false,
			reason: "dependent child worktrees still branch off this department worktree",
			reasonZh: "仍有下级工作树基于该部门分支，跳过基线对齐",
		};
	}
	const holders = state.holdersOf(record.path);
	if (options.isMemberActive) {
		const activeHolders = holders.filter((member) => options.isMemberActive!(member));
		if (activeHolders.length > 0) {
			return {
				ok: false,
				reason: `resident member(s) ${activeHolders.join(", ")} are active`,
				reasonZh: `驻留成员 ${activeHolders.join("、")} 仍在执行中`,
			};
		}
	}
	// Release idle resident members' shared Host+Rack locks before acquiring the exclusive worktree lock
	// (otherwise a seated idle manager always causes SQLITE_BUSY self-lock), and rebind them in `finally`.
	const released: string[] = [];
	const rebindReleased = async (): Promise<void> => {
		if (released.length === 0) return;
		const latest = state.worktreeOf(taskId);
		if (!latest || !existsSync(latest.path)) return;
		for (const member of released) {
			if (state.boundWorktrees.has(member)) continue;
			if (options.shouldRebind && !options.shouldRebind(member, latest)) continue;
			await bindMemberWorktree(state, member, latest).catch(() => {});
		}
	};
	for (const member of holders) {
		const warn = await state.releaseWorktree(member);
		if (warn) {
			await rebindReleased();
			return {
				ok: false,
				reason: `failed to release resident member ${member} before baseline alignment: ${warn}`,
				reasonZh: `基线对齐前释放驻留成员 ${member} 占用失败：${warn}`,
			};
		}
		released.push(member);
	}
	try {
		const sourceLockPath = worktreeLockFile(record.stateRoot ?? state.cwd, record.taskId, state.paths.teamName);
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
			const current = state.worktreeOf(taskId);
			if (!current || !isDepartmentWorktree(current)) {
				return { ok: false, reason: "department worktree record changed", reasonZh: "部门工作树记录已变化" };
			}
			if (dependentWorktrees(state, taskId).length > 0) {
				return {
					ok: false,
					reason: "dependent child worktrees still branch off this department worktree",
					reasonZh: "仍有下级工作树基于该部门分支，跳过基线对齐",
				};
			}
			return realignDepartmentWorktreeToBase(current, targetDir, { teamName: state.paths.teamName });
		} finally {
			release();
		}
	} finally {
		await rebindReleased();
	}
}

/**
 * Create an explicit host-proxied commit inside a Ordon-managed worktree (`wf-*`, `dept-*`, or `scratch-*`).
 * Takes a shared checkout lock (compatible with the calling member's resident lock while blocking concurrent
 * merge/drop) and an exclusive per-worktree git lock, then rebinds matching verification entries when the
 * working-tree content fingerprint did not change.
 */
export function commitWorktree(
	state: CoordinatorState,
	taskId: string,
	message: string,
	options: {
		files?: readonly string[];
		validateFiles?: (files: readonly string[], worktreePath: string) => string | undefined;
		rebindTaskIds?: readonly string[];
	} = {},
): CommitWorktreeResult {
	const record = state.worktreeOf(taskId);
	if (!record) {
		return {
			ok: false,
			...msg(`worktree not found: ${taskId}`, `找不到工作树：${taskId}`),
		};
	}
	if (isSnapshotWorktree(record)) {
		return {
			ok: false,
			...msg(
				`Refused: cannot commit inside disposable integration snapshot ${taskId}.`,
				`拒绝：不能在临时集成快照 ${taskId} 中创建提交。`,
			),
		};
	}
	const lockPath = worktreeLockFile(record.stateRoot ?? state.cwd, taskId, state.paths.teamName);
	const gitLockPath = worktreeGitLockFile(record.stateRoot ?? state.cwd, taskId, state.paths.teamName);
	let release: (() => void) | undefined;
	let releaseGit: (() => void) | undefined;
	try {
		release = acquireWorktreeLock(lockPath, "shared");
		releaseGit = acquireWorktreeLock(gitLockPath, "exclusive");
		const current = state.worktreeOf(taskId);
		if (!current || current.path !== record.path) {
			return {
				ok: false,
				...msg(`worktree ${taskId} record has changed; refresh and retry.`, `工作树 ${taskId} 记录已变化，请刷新后重试。`),
			};
		}
		const preFingerprint = computeWorktreeContentFingerprint(current.path);
		const preDigest = computeWorktreeContentDigest(current.path);
		const committed = commitWorktreeChanges(current.path, message, {
			...(options.files !== undefined ? { files: options.files } : {}),
			...(options.validateFiles ? { validateFiles: options.validateFiles } : {}),
		});
		if (!committed.ok) {
			return {
				ok: false,
				taskId: current.taskId,
				branch: current.branch,
				...msg(committed.reason, committed.reasonZh),
			};
		}
		if (preFingerprint || preDigest) {
			const postFingerprint = computeWorktreeContentFingerprint(current.path);
			const postDigest = computeWorktreeContentDigest(current.path);
			const targetIds = [
				...new Set([current.taskId, ...(options.rebindTaskIds ?? [])].filter((id) => Boolean(id?.trim()))),
			];
			if (targetIds.length > 0 && (postFingerprint || postDigest)) {
				rebindVerificationEntriesAfterCheckpoint(
					{ root: state.paths.root, locks: state.paths.locks },
					targetIds,
					{
						...(preFingerprint ? { preFingerprint } : {}),
						...(postFingerprint ? { postFingerprint } : {}),
						...(preDigest ? { preDigest } : {}),
						...(postDigest ? { postDigest } : {}),
					},
				);
			}
		}
		const count = committed.filesCommitted.length;
		const previewFiles = committed.filesCommitted.slice(0, 8).join(", ");
		const moreFiles = count > 8 ? ` (+${count - 8} more)` : "";
		const remainingTotal = committed.remainingDirty.length + committed.remainingMore;
		const remainingNoteEn =
			remainingTotal > 0
				? ` Remaining uncommitted project files (${remainingTotal}): ${committed.remainingDirty.slice(0, 6).join(", ")}${remainingTotal > 6 ? ", ..." : ""}.`
				: " Working tree is now clean.";
		const remainingNoteZh =
			remainingTotal > 0
				? ` 尚有 ${remainingTotal} 个未提交文件：${committed.remainingDirty.slice(0, 6).join(", ")}${remainingTotal > 6 ? " 等" : ""}。`
				: " 工作区现已干净。";
		const mergeTagEn = committed.mergeCompleted ? " (completed pending sync merge)" : "";
		const mergeTagZh = committed.mergeCompleted ? "（已完成待决同步合并）" : "";
		return {
			ok: true,
			taskId: current.taskId,
			branch: current.branch,
			commit: committed.commit,
			fullCommit: committed.fullCommit,
			filesCommitted: committed.filesCommitted,
			remainingDirty: committed.remainingDirty,
			remainingMore: committed.remainingMore,
			...(committed.mergeCompleted ? { mergeCompleted: true } : {}),
			...msg(
				`Committed ${committed.commit} on ${current.branch || current.taskId}${mergeTagEn} (${count} file(s): ${previewFiles}${moreFiles}).${remainingNoteEn}`,
				`已在 ${current.branch || current.taskId} 提交 ${committed.commit}${mergeTagZh}（${count} 个文件：${previewFiles}${moreFiles}）。${remainingNoteZh}`,
			),
		};
	} catch (error) {
		if (error instanceof ProjectBusyError) {
			return {
				ok: false,
				...msg(
					`worktree ${taskId} is busy (${error.message}); retry once the active git operation finishes.`,
					`工作树 ${taskId} 正在忙（${error.message}），待当前 git 操作完成后重试。`,
				),
			};
		}
		const detail = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			...msg(`failed to commit in ${taskId}: ${detail}`, `在 ${taskId} 中提交失败：${detail}`),
		};
	} finally {
		releaseGit?.();
		release?.();
	}
}
