import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { ProjectBusyError } from "../project/lock.js";
import { reportFile, type StewardPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type { Team } from "../team/types.js";
import { isDeliveredAwaitingReview, readTasks } from "./task-journal.js";
import { readTaskLedger, type TaskStore } from "./task-store.js";
import {
	acquireWorktreeLock,
	createWorktree,
	currentBranch,
	departmentWorktreeId,
	dirtyProjectFiles,
	findBrokenNodeModulesSymlinks,
	inspectWorktreeValidity,
	isDepartmentWorktree,
	loadWorktrees,
	mergeStat,
	mergeWorktree,
	needsIsolation,
	projectWorktreeNodeModules,
	pruneOrphanStewardBranches,
	pruneStaleWorktreeArtifacts,
	pruneStaleWorktreeLocks,
	removeHeldLockFile,
	removeWorktree,
	repoRoot,
	resolveMergeTarget,
	reviewBaseOf,
	shouldIsolateTask,
	shouldKeepWorktree,
	syncWorktree,
	worktreeGitLockFile,
	worktreeLockFile,
	type MergeTargetPlan,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
} from "./worktree.js";
import { departmentBy, parentOf } from "../team/department.js";

/** 部门主分支懒建的并发等待窗口：`git worktree add` 通常几百毫秒，留足另一个前台把目录与登记落盘。 */
const DEPARTMENT_CREATE_WAIT_MS = 4_000;
const DEPARTMENT_CREATE_POLL_MS = 150;

/** 同步小睡：懒建是同步入口，跨进程等待只能阻塞轮询（窗口短、只在失败路径上，不进热路径）。 */
function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 协调并行写任务的隔离 worktree：分配锁、切换目录、预览、合并与丢弃。
 */
export class WorktreeCoordinator {
	/** 已经开工的写任务（taskId → member name）。 */
	readonly writers = new Map<string, string>();
	/** 成员切入隔离目录前加锁，收到复位确认后才释放。 */
	private readonly boundWorktrees = new Map<string, { release: () => void; dir: string }>();
	/** 复位未确认却被新绑定顶替的旧锁：停止时兜底释放，免得永久留在磁盘上。 */
	private readonly orphanedLocks = new Set<() => void>();
	/** 串行化并发 `settleWorktree`（merge/drop），并供 `prepareTaskWorkspace` 等待在途合入完成。 */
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

	/** 是否有正在执行中的 `settleWorktree`（merge / drop）操作。 */
	isSettling(): boolean {
		return this.activeSettles > 0;
	}

	/** 等待当前在途的 `settleWorktree` 队列全部落定，避免新任务起跑与合并/删树互踩。 */
	async waitForSettling(): Promise<void> {
		await this.settleChain;
	}

	releaseAllLocks(): void {
		for (const bound of this.boundWorktrees.values()) bound.release();
		this.boundWorktrees.clear();
		for (const release of this.orphanedLocks) release();
		this.orphanedLocks.clear();
	}

	/** 判定当前目标是否需要建临时 worktree。 */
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

	/** 按需要申请或复用隔离 checkout，并持共享锁防止其他进程清理。 */
	isolateFor(
		taskId: string,
		target: string,
		team: Team,
		verdict: ReturnType<typeof needsIsolation>,
		existing?: WorktreeRecord,
		assigner?: string,
	): { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string; reason: string; warning?: string } {
		const isolate = shouldIsolateTask({ role: team.members[target]?.role, onlyWriteTask: true, hasWriter: verdict.isolation });
		const repo = existing?.root ?? verdict.repo;
		if (!repo || (!existing && !isolate)) return { isolation: false, reason: verdict.reason };
		const lockRoot = existing?.stateRoot ?? this.cwd;
		const lockFile = worktreeLockFile(lockRoot, taskId, this.paths.teamName);
		const release = acquireWorktreeLock(lockFile, "shared");
		try {
			if (existing && !existsSync(existing.path)) throw new Error(`原任务的 worktree 已不存在：${existing.path}`);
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
					throw new Error(
						`部门「${ownerDept}」主分支工作树目录已失联（${deptBase.path}），拒绝静默回退根主分支切出任务 ${taskId}；请先恢复或清理失联的部门主分支记录。`,
					);
				}
			}
			const useDeptBase = Boolean(deptBase && existsSync(deptBase.path));
			const warnings: string[] = [];
			if (!existing) {
				// 未提交改动要查「实际切出任务 worktree 的那个目录」：以部门主分支为基线时是部门工作树
				// （部长在里面直接改、尚未提交的内容同样不会进入新任务），否则才是根主目录。
				const baseDir = useDeptBase && deptBase ? deptBase.path : repo;
				const where = useDeptBase && deptBase ? `部门主分支工作树（${deptBase.branch}）` : "主目录";
				const dirty = dirtyProjectFiles(baseDir, 5);
				if (dirty.ok && dirty.files.length > 0) {
					const total = dirty.files.length + dirty.more;
					const preview = dirty.files.join("、") + (dirty.more > 0 ? ` 等共 ${total} 个文件` : "");
					warnings.push(`注意：${where}有未提交改动（${preview}），任务 ${taskId} 的隔离 worktree 从其 HEAD 切出，不包含这些未提交改动；如需基于这些改动开发请先提交。`);
				}
			}
			const brokenPnpm = findBrokenNodeModulesSymlinks(`${repo}/node_modules`, 1, { includeTopLevel: false, includeBin: false });
			if (brokenPnpm.total > 0) {
				warnings.push(`注意：主仓 node_modules/.pnpm 存在悬空软链，任务 ${taskId} 的隔离 worktree 未投影依赖目录；建议在主仓执行 pnpm install --frozen-lockfile 修复。`);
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
					department: ownerDept,
					...(assigner ? { assigner } : {}),
					...(useDeptBase && deptBase ? { baseDir: deptBase.path, parentTaskId: deptBase.taskId } : {}),
				});
			this.boundWorktrees.set(target, { release, dir: record.path });
			return {
				isolation: true,
				record,
				lockFile,
				reason: `已在临时 worktree 里隔离：${record.path}（分支 ${record.branch}）`,
				...(warning ? { warning } : {}),
			};
		} catch (error) {
			release();
			throw error;
		}
	}

	/**
	 * 把成员放回主目录并释放它的共享锁。
	 *
	 * 返回 `undefined` 表示已确认成员不会再写那个 checkout；否则返回一句可以如实
	 * 转述给用户的提示，并保留共享锁等下一次起跑/显式复位再重试。
	 *
	 * 「已确认」由 `RackPool.releaseMemberDir` 在它自己的 `changeBinding` 内判定：
	 * 进程已退出（没有会话能继续写）才算退场；`release-dir` RPC 超时/失败一律算
	 * 未确认 —— 进程可能还活着，只是没回话，绝不能因此放掉仍在用的 checkout。
	 */
	async releaseWorktree(member: string, options: { requireConfirmed?: boolean } = {}): Promise<string | undefined> {
		const current = this.boundWorktrees.get(member);
		if (!current) return undefined;
		let confirmed = false;
		let reason = "成员目录复位未确认";
		try {
			const result = await this.pool.releaseMemberDir(member, current.dir);
			// 旧式假池/桩返回 void 时按「复位成功」处理（`setMemberDir` 不抛就是确认）。
			confirmed = result?.confirmed !== false;
			if (result && result.confirmed === false && result.reason) reason = result.reason;
		} catch (error) {
			reason = (error as Error).message;
		}
		// 复位期间可能已经换上了新绑定（新任务/新 worktree）：那把锁不属于本次，绝不释放。
		const replaced = this.boundWorktrees.get(member) !== current;
		if (!replaced && confirmed) {
			this.boundWorktrees.delete(member);
			current.release();
			return undefined;
		}
		if (replaced && confirmed) {
			current.release();
			return undefined;
		}
		if (replaced) this.orphanedLocks.add(current.release);
		// 起跑前必须先确认上一个 checkout 真的放手了：这里抛错等于拒绝在目录不明的状态下开工。
		if (options.requireConfirmed) throw new Error(reason);
		return replaced
			? `成员目录未能复位：${reason}。该成员已被新任务重新绑定，旧锁不会释放新绑定。`
			: `成员目录未能复位：${reason}。隔离目录仍受保护，待成员离开后再验收。`;
	}

	/** 将成员会话（如部门部长）绑定到指定工作树目录并持有共享锁，切入后即可在部门主分支内自由读写。 */
	async bindMemberWorktree(member: string, record: WorktreeRecord): Promise<string | undefined> {
		const current = this.boundWorktrees.get(member);
		if (current?.dir === record.path) return undefined;
		if (current) {
			const warn = await this.releaseWorktree(member);
			if (warn) return warn;
		}
		const lockFile = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(lockFile, "shared");
			this.boundWorktrees.set(member, { release, dir: record.path });
			await this.pool.setMemberDir(member, record.path, lockFile);
			return undefined;
		} catch (error) {
			const bound = this.boundWorktrees.get(member);
			if (bound?.release === release) this.boundWorktrees.delete(member);
			release?.();
			return `切换工作树目录失败（${record.path}）：${(error as Error).message}`;
		}
	}

	/**
	 * 部门 worker 的写任务是否必须以部门主分支为基线隔离（不论有无其他并行写者）：
	 * - 所属部门已有部门主分支工作树；或
	 * - 派活人就是该部门现任部长（由 `isolateFor` 懒建部门主分支）。
	 * 仅 git 仓库生效；boss 直属 worker 不受影响，仍走「单写直接在主目录」的快路径。
	 */
	requiresDepartmentIsolation(target: string, team: Team, assigner?: string): boolean {
		const member = team.members[target];
		if (member?.role !== "worker") return false;
		const dept = member.department?.trim();
		const repo = dept ? repoRoot(this.cwd) : undefined;
		if (!dept || !repo) return false;
		const record = this.departmentWorktreeOf(dept);
		if (record && existsSync(record.path)) return Boolean(currentBranch(record.path));
		if (!currentBranch(repo)) return false;
		const lead = departmentBy(team, dept)?.manager;
		return Boolean(assigner && assigner !== "boss" && assigner === lead);
	}

	/**
	 * 部门部长的常驻工作目录：成员是某部门的现任部长、且该部门已有部门主分支工作树时返回该记录。
	 * 部长不跑任务隔离目录，它的「家」就是本部门主分支工作树。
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
	 * 让部长驻留其常驻部门工作树（幂等，已驻留同一目录时不做任何切换）。
	 * 没有常驻目录时返回 `{ bound: false }` 且不动现有绑定，由调用方按原逻辑处理。
	 */
	async ensureHomeBinding(member: string, team: Team): Promise<{ bound: boolean; warning?: string }> {
		const home = this.homeWorktreeOf(member, team);
		if (!home) return { bound: false };
		const warning = await this.bindMemberWorktree(member, home);
		return warning ? { bound: false, warning } : { bound: true };
	}

	/** 合并或清理工作树前，先释放当前仍驻留在该目录上的成员绑定（如部门部长），避免自锁 ProjectBusyError。 */
	async releaseWorktreeHolders(taskId: string): Promise<string | undefined> {
		const record = this.worktreeOf(taskId);
		if (!record) return undefined;
		for (const member of this.holdersOf(record.path)) {
			const warn = await this.releaseWorktree(member);
			if (warn) return warn;
		}
		return undefined;
	}

	/** 当前绑定（驻留）在指定目录上的成员。 */
	private holdersOf(dir: string): string[] {
		const holders: string[] = [];
		for (const [member, bound] of this.boundWorktrees) {
			if (bound.dir === dir) holders.push(member);
		}
		return holders;
	}

	/**
	 * 以指定工作树为集成目标（`parentTaskId` / `parentPath`）的下级工作树：子部门主分支或下属任务隔离目录。
	 * 父工作树一旦被合并清理或丢弃，这些下级会同时失去基线分支与合并目标，因此必须先收尾下级。
	 */
	dependentWorktrees(taskId: string, records: WorktreeRecord[] = this.worktreeList()): WorktreeRecord[] {
		const record = records.find((entry) => entry.taskId === taskId);
		if (!record) return [];
		return records.filter(
			(entry) => entry.taskId !== taskId && (entry.parentTaskId === taskId || (entry.parentPath !== undefined && entry.parentPath === record.path)),
		);
	}

	private dependentsRefusal(taskId: string, verb: string, records?: WorktreeRecord[]): string | undefined {
		const list = records ?? this.worktreeList();
		const dependents = this.dependentWorktrees(taskId, list);
		if (dependents.length > 0) {
			return `拒绝${verb} ${taskId}：仍有 ${dependents.length} 个下级工作树以它为基线与合并目标（${dependents.map((entry) => entry.taskId).join("、")}）。请先将这些下级合入或丢弃，否则它们会失去基线分支、再也无法合并。`;
		}
		return this.unknownBaselineRefusal(list.find((entry) => entry.taskId === taskId), verb, list);
	}

	/**
	 * 索引丢过之后重建的下级记录只剩 taskId 与分支：`base` 与 `parentTaskId` 都没了。它们**可能**仍是该部门分支
	 * 的下级，只是没有任何字段能证实；而部门分支一旦被删，这些记录就永久失去合并目标（`mergeWorktree` 对缺基线
	 * 的记录一律拒绝，也不替人猜目标）。所以宁可拒绝，也不拿猜测换一次「看起来成功」的清理。
	 */
	private unknownBaselineRefusal(
		record: WorktreeRecord | undefined,
		verb: string,
		records: readonly WorktreeRecord[],
	): string | undefined {
		if (!record || !isDepartmentWorktree(record)) return undefined;
		const stateOf = (entry: WorktreeRecord) => entry.stateRoot ?? this.cwd;
		const unknowns = records.filter(
			(entry) => entry.taskId !== record.taskId && entry.base === "" && stateOf(entry) === stateOf(record),
		);
		if (unknowns.length === 0) return undefined;
		return `拒绝${verb} ${record.taskId}：同一状态目录还有 ${unknowns.length} 项工作树缺少基线记录（${unknowns.map((entry) => entry.taskId).join("、")}），无法确认它们是否以下级身份依赖该部门分支；请先恢复 worktree 索引（或逐项核对后单独处理），否则这些下级会永久失去基线分支与合并目标。`;
	}

	/**
	 * 执行凭据：账本行上仍挂着未结算的执行快照 `run`（在途/排队/返工登记），或无 sessionId 返工登记
	 * 写下的目录认领 `worktreeClaim`。两者是同一凭据的两种落点，由 `clearTaskRun` 在交卷/失败/停止/
	 * 结单/恢复清理时同时清除。prune / merge / drop 三个入口共用这一个判据：旧 `active` 行若已无凭据
	 * （如旧版本的失败单），就不得再挡住验收与清理。
	 *
	 * 已交卷待验收（`pending_review` 且 `reportedDone`）的行不算凭据：交付登记与收尾是两步，任一步被
	 * 跳过都会留下残留 `run`（如返工轮尚未起跑就收到 `report(done)`），它一旦被当凭据就会永久拒绝验收。
	 */
	private executionClaimRefusal(taskId: string): string | undefined {
		const row = readTaskLedger(this.paths).get(taskId);
		if (!row) return undefined;
		if (isDeliveredAwaitingReview(this.paths, row)) return undefined;
		if (!row.run && !row.worktreeClaim) return undefined;
		const where = row.run?.reworkWorktree?.path ?? row.run?.started?.worktree?.path ?? row.worktreeClaim?.path;
		// 交卷登记已落盘（待验收 / reportedDone）但 run 还在：`settleDeliveredReport` 的收尾（重命名报告、摘 run）
		// 可能在另一个前台或刚要发生。这不是「仍在执行」，而是随时会结束的发布窗口，文案必须可重试。
		if (row.reportedDone === true || row.state === "pending_review") {
			return `任务 ${taskId} 的交付报告正在发布${where ? `（执行凭据仍占用 ${where}）` : ""}，该窗口通常瞬间结束。请稍后重试验收/清理；若持续存在，先用 worktree show 与任务状态核对报告与交卷是否已落盘。`;
		}
		return `任务 ${taskId} 还未完成${where ? `（执行凭据仍占用 ${where}）` : ""}。请恢复原会话继续任务，或先停止该任务。`;
	}

	private discardValidityRefusal(record: WorktreeRecord): string | undefined {
		const validity = inspectWorktreeValidity(record);
		if (!validity.valid) return undefined;
		// 「缺少基线记录」是**无法判定**，不是「确有未合入内容」：把它说成后者会让人以为只能 force 硬删。
		const unknownBaseline = record.base === "" || validity.reason.includes("缺少基线记录") || validity.reason.includes("基线未知");
		const why = unknownBaseline
			? `无法确认该目录是否还有未合入内容（${validity.reason}），恢复基线记录后可重新判定`
			: `隔离目录仍有未合入有效内容（${validity.reason}）`;
		return `拒绝丢弃 ${record.taskId}：${why}。请先用 worktree show 核对；确认废弃需由 boss 传 force: true（或 /steward worktree drop ${record.taskId} --force）强制丢弃。`;
	}

	private mainWriterRefusal(isNested: boolean, options: { mainWriter?: string }): string | undefined {
		// 是否合入根主分支必须用与实际 merge 同源的 canonical target 判定：
		// 旧记录 `parentPath` 指向根别名（重复分隔符、软链）时仍属根目标，不得误当嵌套部门而跳过主目录写者互斥。
		if (isNested || !options.mainWriter) return undefined;
		return `成员 ${options.mainWriter} 正在主目录执行写任务，禁止并发合并 worktree（以免破坏其工作区现场或污染改动归因）；请等该任务完成后再合并。`;
	}

	/**
	 * 返工/恢复复用**既有隔离目录**的登记守卫：短同步区间内先取该目录共享锁，复查索引与目录仍在，
	 * 再执行 `run`（账本登记）并立即释放；不得跨 `await` 持锁。
	 *
	 * 与 `pruneWorktrees` 的目录独占锁构成真正的互斥：
	 * - 先登记：登记在共享锁内落盘，prune 拿到独占锁后重读账本 → 保留；
	 * - 先清理：prune 已删目录并释放独占锁，这里复查发现索引/目录失联 → 明确拒绝，`run` 不执行
	 *   （因此没有账本写入、没有返工消息）；
	 * - 目录被合并/丢弃/验收独占时同样当场拒绝，不排队等待。
	 */
	withReusedWorktree<T>(taskId: string, expected: WorktreeRecord, run: () => T): { ok: true; value: T } | { ok: false; reason: string } {
		const lockPath = worktreeLockFile(expected.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		let release: () => void;
		try {
			release = acquireWorktreeLock(lockPath, "shared");
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				return {
					ok: false,
					reason: `原任务的隔离目录正在被合并、丢弃或验收占用（${expected.path}），本轮返工未登记、未发出。请等该操作结束或稍后重试。`,
				};
			}
			throw error;
		}
		try {
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== expected.path || current.createdAt !== expected.createdAt || !existsSync(expected.path)) {
				return {
					ok: false,
					reason: `原任务的 worktree 已不存在或已被替换（${expected.path}），本轮返工未登记、未发出。请重新派活，或先恢复该隔离目录。`,
				};
			}
			return { ok: true, value: run() };
		} finally {
			release();
		}
	}

	/** 驻留成员在途的统一文案：源记录与 targetDir 对应记录共用，保证 merge/drop 判据同源。 */
	private residentHoldersNote(activeHolders: string[], verb: string): string {
		return `驻留成员 ${activeHolders.join("、")} 仍在执行或等待中。请等其空闲（idle）后再${verb}，避免中断在途会话。`;
	}

	/**
	 * merge / drop 的只读预检：在释放任何成员目录绑定**之前**拦下注定失败的操作，
	 * 避免「先把在途成员踢出隔离目录、随后又因任务未完成被拒」这类白付代价的副作用。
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
			 * 本次操作发起人的**已验证成员身份**，且仅限于「该成员会话同步等待回执」的入口
			 * （`runtime-delivery` 的 member RPC：已核对花名册代次）。
			 *
			 * 目标部门树的驻留判据需要区分「发起人自合并」与「他人驻留」：部长在自己的回合里
			 * 合入下属分支时 `isMemberActive(部长)` 必为真，若不做区分，部门主流程会被自己的
			 * 在途态挡住。发起人确实是该目录的驻留者时，本次合并由它同步发起、它自己的会话正
			 * 阻塞等待回执，不存在与其并发写入该目录的另一个自己，因此放行；其余驻留者仍拒绝。
			 *
			 * **CLI / boss 工具不得传**：前台没有可验证的成员身份，`focus` 之类的界面状态不是
			 * actor，拿它填 requester 会让人借焦点冒充驻留部长；省略即失败关闭。
			 */
			requester?: string;
		} = {},
	): string | undefined {
		const record = this.worktreeOf(taskId);
		if (!record) return undefined;
		let resolved: ReturnType<typeof resolveMergeTarget> | undefined;
		let targetRecord: WorktreeRecord | undefined;
		if (action === "merge") {
			// 策略/目标参数冲突必须在弹确认、release-dir 与其他变更之前就拒绝（与 mergeWorktree 同一判定）。
			resolved = resolveMergeTarget(record, {
				...(options.targetDir ? { targetDir: options.targetDir } : {}),
				...(options.strategy ? { strategy: options.strategy } : {}),
			});
			if (!resolved.ok) return resolved.reason;
			const writer = this.mainWriterRefusal(resolved.plan.isNested, options);
			if (writer) return writer;
			// 嵌套合并会就地改写 targetDir 目录；目标若是受管部门工作树，必须与 drop 同一驻留判据：
			// 驻留部长仍在执行/等待时合入会直接踩进其活目录（merge 只持 shared 锁，与驻留兼容），
			// 所以驻留保护必须同时覆盖「源记录」和「目标记录」，不能只拦删树不拦改写。
			targetRecord = this.targetWorktreeFor(record, resolved.plan, options.targetDir !== undefined);
		}
		if (action === "merge" || !options.force) {
			const claim = this.executionClaimRefusal(taskId);
			if (claim) return claim;
		}
		if (options.isMemberActive) {
			const activeHoldersOf = (dir: string): string[] =>
				this.holdersOf(dir).filter((member) => options.isMemberActive!(member));
			if (isDepartmentWorktree(record)) {
				const activeHolders = activeHoldersOf(record.path);
				if (activeHolders.length > 0) {
					const verb = action === "merge" ? "合并" : "丢弃";
					return `拒绝${verb} ${taskId}：${this.residentHoldersNote(activeHolders, verb)}`;
				}
			}
			if (
				action === "merge" &&
				targetRecord &&
				targetRecord.taskId !== record.taskId &&
				isDepartmentWorktree(targetRecord)
			) {
				// 发起人自身不是「他人驻留」：部长自合并由其同步发起且正等待回执，不会与自己并发写目录。
				const otherHolders = activeHoldersOf(targetRecord.path).filter((member) => member !== options.requester);
				if (otherHolders.length > 0) {
					return `拒绝合并 ${taskId}：合并目标 ${targetRecord.taskId}（${targetRecord.path}）${this.residentHoldersNote(otherHolders, "合并")}`;
				}
			}
		}
		const dependents = this.dependentsRefusal(taskId, action === "merge" ? "合并" : "丢弃");
		if (dependents) return dependents;
		if (action === "drop" && !options.force) return this.discardValidityRefusal(record);
		return undefined;
	}

	/**
	 * 安全执行 merge / drop：
	 * 1. 先做只读预检（在途任务、活跃驻留部长、下级依赖、有效内容、主目录写者），不通过则不产生任何副作用；
	 * 2. 仅对**部门主分支工作树**释放驻留成员（部长）的目录绑定，任务隔离目录绝不在此踢人；
	 * 3. 操作失败且工作树仍在时，把刚释放的驻留成员重新绑定回去，不让部长白白丢失部门目录。
	 */
	async settleWorktree(
		taskId: string,
		action: "merge" | "drop",
		run: () => { ok: boolean; message: string },
		options: {
			force?: boolean;
			mainWriter?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			isMemberActive?: (member: string) => boolean;
			/** 操作发起人（见 `precheckSettle`）：仅用于豁免「发起人本人驻留」的目标树，不放宽他人驻留。 */
			requester?: string;
			shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
		} = {},
	): Promise<{ ok: boolean; message: string }> {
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
		run: () => { ok: boolean; message: string },
		options: {
			force?: boolean;
			mainWriter?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			isMemberActive?: (member: string) => boolean;
			requester?: string;
			shouldRebind?: (member: string, record: WorktreeRecord) => boolean;
		} = {},
	): Promise<{ ok: boolean; message: string }> {
		const refusal = this.precheckSettle(taskId, action, options);
		if (refusal) return { ok: false, message: refusal };
		const record = this.worktreeOf(taskId);
		const holders = record && isDepartmentWorktree(record) ? this.holdersOf(record.path) : [];
		const released: string[] = [];
		for (const member of holders) {
			const warn = await this.releaseWorktree(member);
			if (warn) {
				const restoreNote = record ? await this.rebindHolders(released, taskId, options.shouldRebind) : "";
				return { ok: false, message: `${action === "merge" ? "合并" : "清理"}前释放工作树占用失败：${warn}${restoreNote}` };
			}
			released.push(member);
		}
		const result = run();
		if (released.length === 0) return result;
		const restoreNote = await this.rebindHolders(released, taskId, options.shouldRebind);
		// 成功不等于现场已清理：零提交 squash、被忽略的交付物、`strategy: "no-ff"` 保留历史都会留下目录与分支。
		// 此时把部长静默挪回主目录会让它在根仓直写（manager 守卫生效）时无从下手，回执也必须交代归属。
		const rebound = released.filter((member) => this.boundWorktrees.has(member));
		const reboundNote = rebound.length > 0 ? `\n现场保留，驻留成员已重新绑定：${rebound.join("、")}` : "";
		return { ...result, message: `${result.message}${reboundNote}${restoreNote}` };
	}

	/** 操作失败后把仍具资格的驻留成员重新绑定回仍然存在的工作树；返回需追加给调用方的说明（成功时为空串）。 */
	private async rebindHolders(
		members: string[],
		taskId: string,
		shouldRebind?: (member: string, record: WorktreeRecord) => boolean,
	): Promise<string> {
		if (members.length === 0) return "";
		const record = this.worktreeOf(taskId);
		if (!record || !existsSync(record.path)) return "";
		const warnings: string[] = [];
		for (const member of members) {
			if (this.boundWorktrees.has(member)) continue;
			if (shouldRebind && !shouldRebind(member, record)) continue;
			const warn = await this.bindMemberWorktree(member, record);
			if (warn) warnings.push(`${member}：${warn}`);
		}
		return warnings.length > 0
			? `\n[提示] 未能把驻留成员恢复到 ${record.path}，需其重新调 worktree({ action: "init" })：\n${warnings.join("\n")}`
			: "";
	}

	worktreeList(): WorktreeRecord[] {
		return loadWorktrees(this.cwd, this.paths.teamName);
	}

	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return this.worktreeList().find((record) => record.taskId === taskId);
	}

	/** 查找指定部门当前活跃的部门主分支工作树（无则返回 undefined）。 */
	departmentWorktreeOf(department: string): WorktreeRecord | undefined {
		const name = department.trim();
		if (!name) return undefined;
		const id = departmentWorktreeId(name);
		return this.worktreeList().find((record) => record.taskId === id && (isDepartmentWorktree(record) || record.department === name));
	}

	/**
	 * 等并发赢家把部门主分支落到盘上（目录已 checkout、分支与记录一致）。
	 *
	 * 只在建树失败后调用：此时记录里还没有就绪的部门树，所以重新读到就绪记录必然是别人的成果，
	 * 按 `created:false` 幂等返回即可，不必让调用方人工重试。
	 */
	private awaitRacedDepartmentWorktree(taskId: string): WorktreeRecord | undefined {
		const deadline = Date.now() + DEPARTMENT_CREATE_WAIT_MS;
		for (;;) {
			const record = this.worktreeOf(taskId);
			if (record && existsSync(record.path) && (!record.branch || currentBranch(record.path) === record.branch)) return record;
			if (Date.now() >= deadline) return undefined;
			sleepMs(DEPARTMENT_CREATE_POLL_MS);
		}
	}

	/**
	 * 按需懒创建部门主分支与部门 worktree（幂等）：
	 * - 一级部门从根仓当前分支切出；
	 * - 二级及以上子部门先确保父部门主分支就绪，再从父部门主分支切出，构成严格嵌套分支树。
	 */
	ensureDepartmentWorktree(
		department: string,
		team: Team,
		options: { owner?: string; assigner?: string } = {},
	): { ok: true; record: WorktreeRecord; created: boolean; message: string } | { ok: false; message: string } {
		const name = department.trim();
		if (!name) return { ok: false, message: "部门名不能为空，无法建立部门主分支。" };
		const repo = repoRoot(this.cwd);
		if (!repo) return { ok: false, message: "当前目录不是 git 仓库，无需建立部门主分支。" };
		const existing = this.departmentWorktreeOf(name);
		if (existing) {
			if (existsSync(existing.path)) {
				return {
					ok: true,
					record: existing,
					created: false,
					message: `部门「${name}」主分支已就绪：${existing.branch}（基线 ${existing.base || "未知"}，目录 ${existing.path}）`,
				};
			}
			// 索引仍在但工作树目录已失联：在独占锁内复核状态——
			// 1) 若仍有下级依赖或分支仍保留未合入提交，绝不静默删掉现场，明确提示核对或清理；
			// 2) 若确认已失效（无未合入提交且无下级依赖），自动清理失联登记与空分支后重建，避免永久卡死。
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
						message: `部门「${name}」主分支已就绪：${current.branch}（基线 ${current.base || "未知"}，目录 ${current.path}）`,
					};
				}
				if (current) {
					const dependents = this.dependentWorktrees(current.taskId);
					if (dependents.length > 0) {
						return {
							ok: false,
							message: `部门「${name}」主分支目录已不存在（${current.path}），但仍有 ${dependents.length} 个下级工作树以它为基线（${dependents.map((entry) => entry.taskId).join("、")}），无法直接重建；请先处理这些下级工作树后再重建或清理。`,
						};
					}
					const validity = inspectWorktreeValidity(current);
					if (validity.valid) {
						return {
							ok: false,
							message: `部门「${name}」主分支目录已不存在（${current.path}），但分支 ${current.branch || "(无分支)"} 仍保留有效状态（${validity.reason}），为防止丢失改动已拒绝覆盖重建；请先核对分支后手动恢复，或确认废弃后执行 worktree drop ${current.taskId} --force。`,
						};
					}
					const cleaned = removeWorktree(current, { force: true, teamName: this.paths.teamName });
					if (!cleaned.ok) {
						return {
							ok: false,
							message: `部门「${name}」主分支目录已不存在（${current.path}），且清理失联记录失败：${cleaned.reason ?? "未知原因"}`,
						};
					}
				}
			} catch (error) {
				const reason = error instanceof ProjectBusyError
					? `部门「${name}」主分支工作树 ${existing.taskId} 正在被使用或清理，稍后再试。`
					: (error as Error).message;
				return { ok: false, message: reason };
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
				message: `已为部门「${name}」建立主分支 ${record.branch}（基线 ${record.base}，目录 ${record.path}）`,
			};
		} catch (error) {
			// 走到这里说明调用前还没有就绪记录：此刻重新读到的就绪部门树必然来自并发赢家（另一个前台/进程正在
			// `git worktree add`）。部门主分支是幂等资源，落败方不该让派活或 `worktree init` 因一次抢占位失败而整体失败。
			const raced = this.awaitRacedDepartmentWorktree(deptId);
			if (raced) {
				return {
					ok: true,
					record: raced,
					created: false,
					message: `部门「${name}」主分支已由并发进程建成就绪：${raced.branch}（目录 ${raced.path}）`,
				};
			}
			return { ok: false, message: `建立部门「${name}」主分支失败：${(error as Error).message}` };
		}
	}

	/** 拉齐上级基线分支最新提交到目标工作树（常用于部门主分支自解上级前进冲突）。 */
	syncWorktree(taskId: string, options: { fromBranch?: string } = {}): { ok: boolean; alreadyUpToDate?: boolean; message: string } {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, message: `未找到工作树：${taskId}` };
		const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		const gitLockPath = worktreeGitLockFile(record.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		let releaseGit: (() => void) | undefined;
		try {
			// 用 shared 锁与 boss 的 exclusive merge/drop 互斥，同时允许当前运行在部门工作树内的部长发起自身 sync；
			// 再加短生命周期 exclusive git 写锁，防止跨进程同时对该部门工作树执行 merge 与 sync。
			release = acquireWorktreeLock(lockPath, "shared");
			releaseGit = acquireWorktreeLock(gitLockPath, "exclusive");
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== record.path) {
				return { ok: false, message: `工作树 ${taskId} 记录已变化，请刷新后重试。` };
			}
			const synced = syncWorktree(current, options);
			if (!synced.ok) {
				const conflicts = synced.conflicting?.length ? `\n冲突文件：\n${synced.conflicting.map((f) => `- ${f}`).join("\n")}` : "";
				return {
					ok: false,
					message: `同步上级基线 ${synced.fromBranch ?? current.base} 失败，现场保留在 ${current.path}：\n${synced.reason ?? "未知原因"}${conflicts}`,
				};
			}
			if (synced.alreadyUpToDate) {
				return {
					ok: true,
					alreadyUpToDate: true,
					message: `${current.branch} 已包含上级基线 ${synced.fromBranch} 的全部最新提交（${synced.commit ?? "HEAD"}），无需同步。`,
				};
			}
			return {
				ok: true,
				alreadyUpToDate: false,
				message: `已将上级基线 ${synced.fromBranch} 最新提交同步至 ${current.branch}（${synced.commit ?? "?"}，目录 ${current.path}）。`,
			};
		} catch (error) {
			const message = error instanceof ProjectBusyError
				? `工作树 ${taskId} 正在被验收合并、同步或清理，稍后再试。`
				: (error as Error).message;
			return { ok: false, message };
		} finally {
			releaseGit?.();
			release?.();
		}
	}

	/**
	 * 推导一条隔离 worktree 所属的部门（空串 `""` 表示直属 boss；`undefined` 表示无法确定归属）。
	 * 对部长权限做保守拒绝：仅在明确归属本部门时放行，无法确定时一律拒绝误删。
	 */
	resolveWorktreeDepartment(record: WorktreeRecord, team: Team, taskStore?: TaskStore): string | undefined {
		if (record.department !== undefined) return record.department;
		const lookupMemberDept = (name: string | undefined): string | undefined => {
			if (!name) return undefined;
			const active = team.members[name];
			if (active) return active.department ?? "";
			const recalled = team.recalls?.find((entry) => entry.name === name)?.member;
			if (recalled) return recalled.department ?? "";
			return undefined;
		};
		const taskRec = taskStore?.get(record.taskId);
		if (taskRec) {
			const dept = lookupMemberDept(taskRec.target) ?? taskRec.assignerDepartment;
			if (dept !== undefined) return dept;
		}
		if (record.owner) {
			const dept = lookupMemberDept(record.owner);
			if (dept !== undefined) return dept;
		}
		const rpt = reportFile(this.paths, record.taskId);
		if (existsSync(rpt)) {
			try {
				const raw = readFileSync(rpt, "utf8");
				const match = /^- member:\s*(\S+)/m.exec(raw);
				const dept = lookupMemberDept(match?.[1]);
				if (dept !== undefined) return dept;
			} catch {
				// 读报告失败时继续保守拒绝。
			}
		}
		return undefined;
	}

	inspectWorktree(taskId: string): { ok: boolean; message: string; diff?: string } {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout（它可能就在主目录跑的）` };
		if (!existsSync(record.path)) return { ok: false, message: `checkout 已不在 ${record.path}，剩余分支 ${record.branch} 可以单独检查或丢弃。` };
		const stat = mergeStat(record.path, reviewBaseOf(record));
		const tag = isDepartmentWorktree(record) && record.department ? ` [部门主分支: ${record.department}]` : "";
		return { ok: true, message: `worktree: ${record.path}${tag}\n分支: ${record.branch}（基线 ${record.base || "未知"}）\n${stat.summary}`, diff: stat.diff };
	}

	/** 查找合并目标对应的受管工作树（合入根仓库时返回 undefined）。 */
	private targetWorktreeFor(record: WorktreeRecord, plan: MergeTargetPlan, explicitTarget: boolean): WorktreeRecord | undefined {
		// 只锁实际生效的规范目标：根目标（含 parentPath 指向根别名）没有受管工作树可锁。
		if (!plan.isNested) return undefined;
		const records = this.worktreeList();
		// 记录 path 建树时已 canonicalDir 规范化，这里直接与规范化目标比较，避免二次 realpath 抖动。
		const byDir = records.find((entry) => entry.path === plan.targetDir);
		if (byDir) return byDir;
		// 显式覆盖了合并目标时，不得回落到原父任务/父目录：那会把不相干的目录锁住（甚至锁在错误的 git 锁上）。
		if (explicitTarget) return undefined;
		if (record.parentTaskId) {
			const byId = records.find((entry) => entry.taskId === record.parentTaskId);
			if (byId) return byId;
		}
		return undefined;
	}

	mergeWorktree(
		taskId: string,
		options: { mainWriter?: string; targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string } = {},
	): { ok: boolean; message: string } {
		const record = this.worktreeOf(taskId);
		// 无记录时直接明说没有隔离 checkout，不再用「有无 targetDir/parentPath」的旧分类兜底判目标。
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout` };
		const resolved = resolveMergeTarget(record, {
			...(options.targetDir ? { targetDir: options.targetDir } : {}),
			...(options.strategy ? { strategy: options.strategy } : {}),
		});
		if (!resolved.ok) return { ok: false, message: resolved.reason };
		const writer = this.mainWriterRefusal(resolved.plan.isNested, options);
		if (writer) return { ok: false, message: writer };
		return this.reviewWorktree(taskId, "合并", (record) => {
			// 嵌套合并（如子任务/子部门 → 父部门主分支）期间，对目标工作树再加一把 shared 锁：
			// - 与驻留该目录的部长 shared 锁兼容；
			// - 与上级/另一进程对目标工作树的 exclusive merge/drop/prune 互斥，防止合到一半目标被删除。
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
							message: `合并目标工作树 ${targetRecord.taskId} 正在被验收合并、同步或清理，稍后再试。`,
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
						message: `合并目标工作树 ${targetRecord.taskId} 记录已变化或已清理，请刷新后重试。`,
					};
				}
			}
			try {
				const merged = mergeWorktree(record, {
					...(options.targetDir ? { targetDir: options.targetDir } : {}),
					...(options.strategy ? { strategy: options.strategy } : {}),
					...(options.message ? { message: options.message } : {}),
				});
				const mergeDestination = resolved.plan.targetDir;
				if (!merged.ok) {
					const conflicts = merged.conflicting?.length ? `\n冲突文件：\n${merged.conflicting.map((f) => `- ${f}`).join("\n")}` : "";
					return {
						ok: false,
						message: `合并失败，现场保留在 ${mergeDestination}（分支 ${record.branch}，worktree ${record.path}）：\n${merged.reason ?? "未知原因"}${conflicts}`,
					};
				}
				// 零提交/未知都不得写成「已合并回（SHA）」，否则调用方会把旧 HEAD 当成这次新增的提交。
				// 中性措辞：只说「本次没有创建新提交」；树内容相同或没有新提交都不能证明该分支历史已合入。
				const mergeOutcome = merged.newCommit === true
					? `已合并回 ${record.base}（${merged.commit ?? "?"}）`
					: merged.newCommit === false
						? `本次没有创建新提交（目标 HEAD ${merged.commit ?? "?"}），不能证明该分支历史已合入 ${record.base}`
						: `无法确认本次是否创建新提交（目标 HEAD ${merged.commit ?? "未知"}）`;
				// 零提交合并虽然「成功」，却不代表分支的独有历史进了基线：空提交、净零改动或手工 squash
				// 都会让 squash 无暂存差异，而 `base..HEAD` 仍留着未合入提交。此时必须保留现场。
				// no-ff 成功（含已是祖先）独有提交数为 0，会正常清理；OID 读不到的未知态按合入已成功的真实凭据清理。
				const unmergedCommits = merged.unmergedCommits;
				const keepsUnmergedHistory = merged.newCommit === false && (unmergedCommits === undefined || unmergedCommits > 0);
				// 被忽略交付物的统一回执口径：检测失败也要如实声明清单不完整，不能替用户断定「没有」。
				const ignoredDelivery = (): string => {
					const files = merged.ignored ?? [];
					if (merged.ignoredOk === false) return "无法检测被忽略的交付物，已保留现场：以下信息不代表完整交付清单。";
					const listed = files.map((file) => `- ${file}`).join("\n");
					const head = `以下文件在被忽略的路径下，没有进入合并提交（共 ${files.length} 项${merged.ignoredMore ? `，另有 ${merged.ignoredMore} 项未列出` : ""}）：`;
					return `${head}${listed ? `\n${listed}` : ""}`;
				};
				if (keepsUnmergedHistory) {
					const basis = unmergedCommits === undefined
						? "无法确认该分支是否仍有未合入提交（缺可信基线或查询失败），已保守保留"
						: `该分支仍有 ${unmergedCommits} 个提交不在 ${record.base} 里（squash 零提交不会带入这些独有历史），已保留`;
					// 保留现场同时也会挡住交付物取回：必须点名被忽略文件，否则 force drop 会连成果一起删。
					const hasIgnored = shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] });
					const delivery = hasIgnored
						? `\n${ignoredDelivery()}\n这些交付物没有进入任何提交，drop 传 force: true 会连同它们一起删除；要取回请先从隔离目录移走。`
						: "";
					return {
						ok: true,
						message: `${mergeOutcome}。\n${basis}工作树与分支：${record.path}（分支 ${record.branch}）。${delivery}\n下一步：要保留这段历史可改用 strategy: "no-ff" 合入；确认这些提交可废弃后再 drop 并传 force: true。`,
					};
				}
				// 有未合并的交付物或无法确认清单时，留给用户从隔离目录取回。
				if (shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] })) {
					return {
						ok: true,
						message: `${mergeOutcome}。\n${ignoredDelivery()}\n隔离目录已保留：${record.path}（分支 ${record.branch}）。移走需保留的文件后可重试 merge；重试成功且没有待取回文件时会清理（基线或分支状态变化后不保证成功）。若此前只做过 squash、该分支仍带未合入提交，重试会继续保留现场：要保历史改用 strategy: "no-ff"，确认可废弃再传 force: true。`,
					};
				}
				const cleaned = removeWorktree(record, { teamName: this.paths.teamName });
				return {
					ok: cleaned.ok,
					message: cleaned.ok
						? `${mergeOutcome}，worktree 与分支已清理。`
						: `${mergeOutcome}，但清理没干净：${cleaned.reason ?? "未知"}`,
				};
			} finally {
				releaseTargetGit?.();
				releaseTarget?.();
			}
		});
	}

	discardWorktree(taskId: string, options: { force?: boolean } = {}): { ok: boolean; message: string } {
		return this.reviewWorktree(
			taskId,
			"丢弃",
			(record) => {
				if (!options.force) {
					const refusal = this.discardValidityRefusal(record);
					if (refusal) return { ok: false, message: refusal };
				}
				const cleaned = removeWorktree(record, { ...options, teamName: this.paths.teamName });
				return cleaned.ok
					? { ok: true, message: `已丢弃 ${taskId} 的隔离 checkout（分支 ${record.branch || "无"}）` }
					: { ok: false, message: `清理失败（现场仍在 ${record.path}）：${cleaned.reason}` };
			},
			options,
		);
	}

	/** 批量丢弃全部隔离目录（含孤儿目录与损坏索引），正在被其他进程占用的目录会跳过并报错。 */
	discardAllWorktrees(options: { force?: boolean } = {}): {
		ok: boolean;
		dropped: number;
		droppedIds: string[];
		failed: string[];
		message: string;
	} {
		// 由深到浅：先丢下级，父工作树才不会被「仍有下级依赖」拦住。
		const records = deepestFirst(this.worktreeList());
		const droppedIds: string[] = [];
		const failed: string[] = [];
		for (const record of records) {
			// 仍有成员驻留（持有共享锁）的目录：批量清理要跳过并说清是谁占着，而不是把它报成一句「正在使用」的忙碌错误。
			const holders = this.holdersOf(record.path);
			if (holders.length > 0) {
				failed.push(`${record.taskId}：仍有成员驻留该工作树（${holders.join("、")}），批量清理已跳过；请先让这些成员离开或用单条 drop 处理。`);
				continue;
			}
			const res = this.discardWorktree(record.taskId, options);
			if (res.ok) droppedIds.push(record.taskId);
			else failed.push(`${record.taskId}：${res.message}`);
		}
		const pruned = options.force ? pruneStaleWorktreeArtifacts(this.cwd, this.paths.teamName) : 0;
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
				message: `已丢弃 ${dropped} 项，但仍有 ${failed.length} 项清理失败：\n${failed.join("\n")}`,
			};
		}
		return {
			ok: true,
			dropped,
			droppedIds,
			failed,
			message: dropped > 0 ? `已批量丢弃 ${dropped} 项隔离目录/索引及临时分支` : "没有待清理的隔离目录",
		};
	}

	/** 异步批量丢弃全部隔离目录（由深到浅，先释放空闲常驻部长绑定再清理，避免部门主分支撞 ProjectBusyError）。 */
	async settleAllWorktrees(
		dropOne: (taskId: string) => Promise<{ ok: boolean; message: string }>,
		options: { force?: boolean } = {},
	): Promise<{
		ok: boolean;
		dropped: number;
		droppedIds: string[];
		failed: string[];
		message: string;
	}> {
		const records = deepestFirst(this.worktreeList());
		const droppedIds: string[] = [];
		const failed: string[] = [];
		for (const record of records) {
			const res = await dropOne(record.taskId);
			if (res.ok) droppedIds.push(record.taskId);
			else failed.push(`${record.taskId}：${res.message}`);
		}
		const pruned = options.force ? pruneStaleWorktreeArtifacts(this.cwd, this.paths.teamName) : 0;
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
				message: `已丢弃 ${dropped} 项，但仍有 ${failed.length} 项清理失败：\n${failed.join("\n")}`,
			};
		}
		return {
			ok: true,
			dropped,
			droppedIds,
			failed,
			message: dropped > 0 ? `已批量丢弃 ${dropped} 项隔离目录/索引及临时分支` : "没有待清理的隔离目录",
		};
	}

	/**
	 * 安全清理失效 worktree（无未提交改动、无未合入提交或目录已失效），可选清理已合入的孤儿 `steward/*` 分支。
	 * 正在执行、持锁中、有未提交改动或有未合入提交的 worktree 一律保留。
	 */
	pruneWorktrees(
		options: {
			filter?: (record: WorktreeRecord) => boolean;
			pruneOrphanBranches?: boolean;
			includeDeletedTeams?: boolean;
			allTeams?: boolean;
			includeSquashed?: boolean;
			dryRun?: boolean;
		} = {},
	): {
		ok: boolean;
		prunedIds: string[];
		prunedBranches: string[];
		prunedLocks: string[];
		kept: Array<{ taskId: string; reason: string }>;
		keptOrphanBranches: Array<{ branch: string; squashed: boolean }>;
		failed: string[];
		dryRun?: boolean;
		message: string;
	} {
		const dryRun = options.dryRun === true;
		const inFlightIds = new Set(readTasks(this.paths).map((task) => task.taskId));
		// 由深到浅：下级先被清理后，空的父工作树才能在同一轮里被安全回收。
		const records = deepestFirst(this.worktreeList());
		const prunedIds: string[] = [];
		const prunedIdSet = new Set<string>();
		let prunedLocks: string[] = [];
		const kept: Array<{ taskId: string; reason: string }> = [];
		const failed: string[] = [];

		for (const record of records) {
			if (options.filter && !options.filter(record)) continue;
			if (inFlightIds.has(record.taskId)) {
				kept.push({ taskId: record.taskId, reason: "任务仍在执行中" });
				continue;
			}
			const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, record.taskId, this.paths.teamName);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				const current = this.worktreeOf(record.taskId);
				if (!current) continue;
				// 快照是拿锁前读的：另一进程可能在「快照」与「独占锁」之间把这条 worktree 重新登记为
				// 返工/恢复的必需目录（如 pending_review 打回 active 并挂上原 reworkWorktree）。
				// 必须在独占锁内重读台账，否则会拿旧快照把刚复用的目录清掉，随后 isolateFor 报「原任务的 worktree 已不存在」。
				const claim = this.executionClaimRefusal(current.taskId);
				if (claim) {
					inFlightIds.add(current.taskId);
					kept.push({ taskId: current.taskId, reason: "任务仍在执行中" });
					continue;
				}
				const dependents = this.dependentWorktrees(current.taskId).filter((entry) => !prunedIdSet.has(entry.taskId));
				if (dependents.length > 0) {
					kept.push({ taskId: current.taskId, reason: `仍有下级工作树依赖（${dependents.map((entry) => entry.taskId).join("、")}）` });
					continue;
				}
				const validity = inspectWorktreeValidity(current);
				if (validity.valid) {
					kept.push({ taskId: current.taskId, reason: validity.reason });
					continue;
				}
				if (dryRun) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					continue;
				}
				const cleaned = removeWorktree(current, { force: !validity.exists, teamName: this.paths.teamName });
				if (cleaned.ok) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					if (removeHeldLockFile(lockPath, release)) {
						prunedLocks.push(basename(lockPath));
					}
					release = undefined;
				} else {
					failed.push(`${current.taskId}：${cleaned.reason ?? "清理失败"}`);
				}
			} catch (error) {
				if (error instanceof ProjectBusyError) {
					kept.push({ taskId: record.taskId, reason: "隔离目录正在使用或验收中" });
				} else {
					failed.push(`${record.taskId}：${(error as Error).message}`);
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
			if (!dryRun) {
				pruneStaleWorktreeArtifacts(this.cwd, this.paths.teamName);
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

		const verb = dryRun ? "将清理" : "已清理";
		const parts: string[] = [];
		if (prunedIds.length > 0) {
			parts.push(`${verb} ${prunedIds.length} 项无效 worktree（${prunedIds.join("、")}）`);
		} else {
			parts.push("没有可清理的无效 worktree");
		}
		if (prunedBranches.length > 0) {
			parts.push(`${verb} ${prunedBranches.length} 条已合入孤儿分支（${prunedBranches.join("、")}）`);
		}
		if (prunedLocks.length > 0) {
			parts.push(`已回收 ${prunedLocks.length} 个无主陈旧 worktree 锁`);
		}
		if (kept.length > 0) {
			parts.push(`保留 ${kept.length} 项有效/在途 worktree：\n${kept.map((item) => `- ${item.taskId}：${item.reason}`).join("\n")}`);
		}
		if (keptOrphanBranches.length > 0) {
			const squashedCount = keptOrphanBranches.filter((item) => item.squashed).length;
			const sqHint =
				squashedCount > 0 && !options.includeSquashed
					? `（其中 ${squashedCount} 条净改动已 squash 合入 HEAD，确认后可用 --include-squashed 清理）`
					: "";
			const maxShow = 15;
			const shown = keptOrphanBranches
				.slice(0, maxShow)
				.map((item) => `- ${item.branch}${item.squashed ? " [已 squash 合入]" : " [未合入]"}`)
				.join("\n");
			const more = keptOrphanBranches.length > maxShow ? `\n- … 另有 ${keptOrphanBranches.length - maxShow} 条未列出` : "";
			parts.push(`保留 ${keptOrphanBranches.length} 条孤儿临时分支${sqHint}：\n${shown}${more}`);
		}
		if (failed.length > 0) {
			parts.push(`清理失败 ${failed.length} 项：\n${failed.map((item) => `- ${item}`).join("\n")}`);
		}

		return {
			ok: failed.length === 0,
			prunedIds,
			prunedBranches,
			prunedLocks,
			kept,
			keptOrphanBranches,
			failed,
			...(dryRun ? { dryRun: true } : {}),
			message: dryRun ? `[演练未执行删除]\n${parts.join("\n")}` : parts.join("\n"),
		};
	}

	private reviewWorktree(
		taskId: string,
		verb: string,
		review: (record: WorktreeRecord) => { ok: boolean; message: string },
		options: { force?: boolean } = {},
	): { ok: boolean; message: string } {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout` };
		const lockPath = worktreeLockFile(record.stateRoot ?? this.cwd, taskId, this.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(lockPath, "exclusive");
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== record.path || current.createdAt !== record.createdAt) {
				return { ok: false, message: `任务 ${taskId} 的隔离记录已变化，请刷新后重试。` };
			}
			if (!options.force) {
				const claim = this.executionClaimRefusal(taskId);
				if (claim) return { ok: false, message: claim };
			}
			// 无论是否 force，都不允许留下失去基线与合并目标的孤儿下级。
			const dependents = this.dependentsRefusal(taskId, verb);
			if (dependents) return { ok: false, message: dependents };
			const result = review(current);
			if (
				result.ok &&
				!this.worktreeOf(taskId) &&
				!readTasks(this.paths).some((task) => task.taskId === taskId)
			) {
				removeHeldLockFile(lockPath, release);
				release = undefined;
			}
			return result;
		} catch (error) {
			const message = error instanceof ProjectBusyError
				? `任务 ${taskId} 的隔离目录正在使用或验收，稍后再试。`
				: (error as Error).message;
			return { ok: false, message };
		} finally {
			release?.();
		}
	}
}

/** 按嵌套深度由深到浅排序（下级在前），供批量丢弃/清理先收尾下级、再处理父工作树。 */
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
		.map((record, index) => ({ record, index, depth: depthOf(record) }))
		.sort((a, b) => b.depth - a.depth || a.index - b.index)
		.map((entry) => entry.record);
}
