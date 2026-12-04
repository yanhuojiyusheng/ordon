import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { withStateLock } from "./lock.js";

/**
 * steward 状态的根目录。
 *
 * 放在 `.pi/steward` 而不是仓库根下的 `.steward`：pi 自己的项目级数据都在 `.pi/` 里
 * （goal、subagent artifacts…），steward 属于同一类东西，混进仓库根目录只是噪音。
 */
export const STEWARD_DIR = ".pi/steward";
/** 兼容旧位置：老项目里已经有 `.steward/`，读的时候先看新位置、再看老位置。 */
export const LEGACY_STEWARD_DIR = ".steward";
export const STEWARD_LOCK_DIR = ".pi/steward-locks";

/**
 * 用户级全局配置文件路径（默认 `~/.pi/steward/config.json`）。
 * 支持用环境变量 `PI_STEWARD_GLOBAL_CONFIG` 指定路径，设为空串或 `"none"` 则禁用全局配置（单测隔离用）。
 */
export function globalConfigPath(): string | undefined {
	const override = process.env.PI_STEWARD_GLOBAL_CONFIG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), STEWARD_DIR, "config.json");
}

/**
 * 状态目录内的布局。
 *
 * 全部路径都从 root 派生，避免散落的字符串拼接。
 */
export interface StewardPaths {
	/** 项目目录，供花名册记录项目根。 */
	projectRoot: string;
	/** 状态目录根 */
	root: string;
	/** 跨进程锁文件，清除状态时保留。 */
	locks: string;
	/** 角色 prompt，人可改 */
	agents: string;
	/** 花名册：departments + members 双表 */
	team: string;
	/** 每成员一个状态文件 */
	status: string;
	/** 每个任务一份报告 */
	reports: string;
	/** 按前台会话保存的未完成任务。 */
	tasks: string;
	/** 所有未结单任务账本（含 pending_review，跨重启保留至 finish_task 结单） */
	assignedTasks: string;
	/** 每成员一份交接笔记（boss 写） */
	notes: string;
	/** 角色会话 transcript，不入 git */
	sessions: string;
	/** 可选的配置覆盖 */
	config: string;
	/** 确认后的编制计划（人读的 markdown） */
	plan: string;
	/** 未确认的草案正文（`/steward plan` 与审批框的「看全文」都读它）。 */
	planDraft: string;
	/** 共享黑板：boss 写目标/约束/进度，成员只读 */
	board: string;
	/** 已完成任务自动共享的紧凑事实（同任务内跨成员只读可见） */
	facts: string;
	/** 运行记录日志目录（`.pi/steward/logs/`） */
	logs: string;
	/** 任务级协作观测指标（JSONL，每任务结算追加一行） */
	metrics: string;
	/** 已结单/停止任务历史账本（JSONL，跨重启留存） */
	taskHistory: string;
	/** `/steward view` 协作消息流水线记录（JSONL，跨重启留存） */
	timeline: string;
	/** 回合级 Token 追踪日志（JSONL，每次模型往返追加一行） */
	tokenTrace: string;
	/** 待用户处理的雇佣审批申请（首次组队用；跨会话、跨重启保存） */
	approval: string;
	/** 暂离（解雇/部门解散）的归档：待交接内容与召回截止点都在这里 */
	archive: string;
}

/**
 * 新位置优先。新目录只有初始化骨架时，继续读取已有花名册的旧目录。
 */
export function stewardRoot(root: string): string {
	const next = join(root, STEWARD_DIR);
	const legacy = join(root, LEGACY_STEWARD_DIR);
	if (!existsSync(next)) return existsSync(legacy) ? legacy : next;
	return !existsSync(join(next, "team.json")) && existsSync(join(legacy, "team.json")) ? legacy : next;
}

/** 由项目根目录推导出状态目录的完整布局。 */
export function stewardPaths(root: string): StewardPaths {
	const base = stewardRoot(root);
	return {
		projectRoot: root,
		root: base,
		locks: join(root, STEWARD_LOCK_DIR),
		agents: join(base, "agents"),
		team: join(base, "team.json"),
		status: join(base, "status"),
		reports: join(base, "reports"),
		tasks: join(base, "tasks.json"),
		assignedTasks: join(base, "assigned-tasks.json"),
		notes: join(base, "notes"),
		sessions: join(base, "sessions"),
		config: join(base, "config.json"),
		plan: join(base, "plan.md"),
		planDraft: join(base, "plan.draft.md"),
		board: join(base, "board.md"),
		facts: join(base, "facts.json"),
		logs: join(base, "logs"),
		metrics: join(base, "logs", "metrics.jsonl"),
		taskHistory: join(base, "logs", "task-history.jsonl"),
		timeline: join(base, "logs", "timeline.jsonl"),
		tokenTrace: join(base, "logs", "token-trace.jsonl"),
		approval: join(base, "approval.json"),
		archive: join(base, "archive"),
	};
}

/** 旧版扁平日志文件位置（`.pi/steward/<filename>`），用于向后兼容读取历史记录。 */
export function legacyLogFile(paths: Pick<StewardPaths, "root">, filename: string): string {
	return join(paths.root, filename);
}

/** 清除状态前检查两个布局，保留待验收 checkout 和重试清理所需的索引。 */
export function worktreeArtifacts(root: string): string[] {
	const artifacts: string[] = [];
	for (const state of [STEWARD_DIR, LEGACY_STEWARD_DIR]) {
		for (const folder of ["worktrees", "worktree-index"]) {
			const path = join(root, state, folder);
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat) continue;
			if (!stat.isDirectory()) artifacts.push(path);
			else artifacts.push(...readdirSync(path).map((entry) => join(path, entry)));
		}
	}
	return artifacts;
}

/**
 * 清空一个项目的全部 steward 痕迹。
 *
 * 新旧两个位置都删：只删新的会留下老的 `.steward/` 让下次开机又读回来
 * （`stewardRoot` 的回退逻辑会把它当老项目继续用）。
 * 只动 steward 自己的目录，不碰 `.pi/` 下别的插件的文件。
 */
export function wipeStewardState(root: string): { removed: string[] } {
	return withStateLock(stewardPaths(root), () => {
		const worktrees = worktreeArtifacts(root);
		if (worktrees.length) throw new Error(`存在待处理的 worktree，请先验收或丢弃：\n${worktrees.join("\n")}`);
		const removed: string[] = [];
		for (const dir of [join(root, STEWARD_DIR), join(root, LEGACY_STEWARD_DIR)]) {
			if (!existsSync(dir)) continue;
			rmSync(dir, { recursive: true, force: true });
			removed.push(dir);
		}
		return { removed };
	});
}

/** 共享黑板路径（与 `StewardPaths.board` 同一个值，方便单独引入）。 */
export function boardFile(paths: StewardPaths): string {
	return paths.board;
}

/** 需要交给 git 的目录（sessions 不在此列）。 */
export function trackedDirs(paths: StewardPaths): string[] {
	return [paths.agents, paths.reports, paths.notes];
}

/** 成员状态文件路径。名字只允许 `[A-Za-z0-9._-]`，上面由调用方校验。 */
export function statusFile(paths: StewardPaths, name: string): string {
	return join(paths.status, `${name}.json`);
}

/**
 * 旧扁平布局的文件名：第 1 代 `<name>.jsonl`，第 2 代起 `<name>.<generation>.jsonl`。
 *
 * 这个名字后缀与代次后缀同形（`<name>.<数字>.jsonl`），所以 `a` 的第 2 代与成员 `a.2`
 * 的第 1 代落在同一个字符串上。用它之前必须过 [`memberSessionFile`] 的归属判定。
 */
export function legacySessionStem(name: string, generation = 1): string {
	return generation > 1 ? `${name}.${generation}.jsonl` : `${name}.jsonl`;
}

/** 旧扁平布局的成员 session 文件路径（见 [`legacySessionStem`]）。 */
export function legacySessionFile(paths: StewardPaths, name: string, generation = 1): string {
	return join(paths.sessions, legacySessionStem(name, generation));
}

/**
 * 分目录布局的成员 session 文件路径：`sessions/<name>/<generation>.jsonl`。
 *
 * 名字在目录层，扁平布局里任何 `<name>.<数字>.jsonl` 都撞不进来，从形状上消灭冲突。
 */
export function canonicalSessionFile(paths: StewardPaths, name: string, generation = 1): string {
	return join(paths.sessions, name, `${generation}.jsonl`);
}

/**
 * 成员的 session 文件路径（旧扁平形状）。
 *
 * 带代次（报告 H3）：名字可以被重招，会话不能被继承。第 1 代保持旧路径
 * `sessions/<name>.jsonl`（不破坏已有团队），第 2 代起是 `sessions/<name>.2.jsonl`。
 * 这里只算**形状**：能不能用这条旧路径，见 [`memberSessionFile`]。
 */
export function sessionFile(paths: StewardPaths, name: string, generation = 1): string {
	return legacySessionFile(paths, name, generation);
}

/** 判定旧路径归属需要的最小花名册视图（结构类型，免得 project ↔ team 循环依赖）。 */
export interface SessionOwners {
	members: Record<string, { name: string; generation?: number; sessionFile?: string }>;
	retired?: Record<string, number>;
	recalls?: ReadonlyArray<{ name: string; member: { name: string; generation?: number; sessionFile?: string } }>;
}

/**
 * 是否存在同名身份 `<name>.<generation>`（在岗 / 退位记过代次 / 暂离记录）。
 *
 * 只在第 2 代起有意义：第 1 代的旧路径是 `<name>.jsonl`，成员名再多带一段后缀也落不到它上面。
 */
function shadowIdentity(owners: SessionOwners, name: string, generation: number): boolean {
	if (generation <= 1) return false;
	const shadow = `${name}.${generation}`;
	if (owners.members[shadow]) return true;
	if (owners.retired?.[shadow] !== undefined) return true;
	return (owners.recalls ?? []).some((entry) => entry.name === shadow);
}

/**
 * 扁平文件名 `stem` 是否可能属于**别的**身份：自然扁平路径撞上，或别人已经绑在这一条上。
 *
 * `strict` 时把退位记录里可能出现的下一代替次也算进去：新人入册时用严格口径
 * （不确定就让位），已记下旧路径的老成员用宽松口径（无硬证不搬家，免得丢历史）。
 */
function isFlatSessionStem(filePath: string | undefined, stem: string): boolean {
	if (!filePath || basename(filePath) !== stem) return false;
	const parent = dirname(filePath);
	return basename(parent) === "sessions" && basename(dirname(parent)) !== "sessions";
}

function stemTaken(owners: SessionOwners, ownName: string, stem: string, strict: boolean): boolean {
	const others: Array<{ who: string; member: { generation?: number; sessionFile?: string } }> = [];
	for (const [key, member] of Object.entries(owners.members)) {
		if (key !== ownName) others.push({ who: key, member });
	}
	for (const entry of owners.recalls ?? []) {
		if (entry.name !== ownName) others.push({ who: entry.name, member: entry.member });
	}
	for (const { who, member } of others) {
		if (isFlatSessionStem(member.sessionFile, stem)) return true;
		if (legacySessionStem(who, member.generation ?? 1) === stem) return true;
		// 在岗的别人还有下一代：它将来也要落在这个 namespace 里，现在占了就埋雷。
		if (strict && legacySessionStem(who, (member.generation ?? 1) + 1) === stem) return true;
	}
	for (const [who, generation] of Object.entries(owners.retired ?? {})) {
		if (who === ownName) continue;
		if (legacySessionStem(who, generation) === stem) return true;
		if (strict && legacySessionStem(who, generation + 1) === stem) return true;
	}
	return false;
}

/**
 * 旧扁平路径的归属是否可证明：没有同名身份 `<name>.<generation>`，且别的身份也不会落在这一条上。
 */
export function legacySessionOwned(owners: SessionOwners, name: string, generation = 1, strict = false): boolean {
	if (shadowIdentity(owners, name, generation)) return false;
	return !stemTaken(owners, name, legacySessionStem(name, generation), strict);
}

/**
 * 成员的会话文件路径（唯一性优先）：旧扁平路径要同时满足「名册归属可证明」与「盘上证据」才读它。
 *
 * 规则（审查工单 t-20261201120839-7f3c8c297501 的修正口径）：
 * 1. 名册归属可证明 = 没有同名身份 `<name>.<generation>`（在岗/退位/暂离），且别的身份的自然扁平
 *    路径或已绑路径也不落在这一条上；
 * 2. 归属证不了 → 一律不读旧文件，改用 `sessions/<name>/<generation>.jsonl`；
 * 3. 归属可证明后还要有**盘上证据**（二选一）才继续用旧扁平路径：
 *    - 花名册里这个成员自己登记着这条路径（`recorded === legacy`，身份与代次是它自己记下来的），或
 *    - 旧文件根本不存在（新建即可沿用旧形状，与既有文档/旧版本一致）；
 * 4. 旧文件存在、但花名册里没有任何成员登记它（孤立旧文件）→ 走分目录布局，**不读它**：
 *    我们不为磁盘上的一条文件猜测它属于谁。
 * 5. 旧文件始终原处保留：不迁移、不改名、不删除。
 *
 * `recorded` 是花名册里已记下的路径：
 * - 已进分目录布局 → 照用它，不再重算；
 * - 仍为旧扁平路径 → 它自己登记过，按宽松口径复核冲突后照用（既有团队的会话历史不能丢）；
 * - 未传（新人入册）→ 严格口径，宁可让位也不去认领盘上没有记录的旧文件。
 */
export function memberSessionFile(
	paths: StewardPaths,
	owners: SessionOwners,
	name: string,
	generation = 1,
	recorded?: string,
): string {
	const legacy = legacySessionFile(paths, name, generation);
	const canonical = canonicalSessionFile(paths, name, generation);
	// 已经进了分目录布局：照用，不回滚。
	if (recorded && recorded !== legacy) return recorded;
	if (!legacySessionOwned(owners, name, generation, recorded === undefined)) return canonical;
	// 盘上证据一：花名册里这个成员自己登记过这条旧路径。
	if (recorded === legacy) return legacy;
	// 盘上证据二：旧文件不存在，新建就走旧形状（保持既有团队的路径形状不变）。
	if (!existsSync(legacy)) return legacy;
	// 旧文件在、却没人登记它：孤立旧文件，不回读、不猜测归属。
	return canonical;
}

/** 任务报告路径。 */
export function reportFile(paths: StewardPaths, taskId: string): string {
	return join(paths.reports, `${taskId}.md`);
}

/** 成员交接笔记路径。 */
export function notesFile(paths: StewardPaths, name: string): string {
	return join(paths.notes, `${name}.md`);
}

/** 角色 prompt 路径。 */
export function agentFile(paths: StewardPaths, name: string): string {
	return join(paths.agents, `${name}.md`);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 校验成员/任务名，防止路径穿越。 */
export function assertSafeName(name: string, what = "name"): string {
	if (!NAME_RE.test(name)) {
		throw new Error(`invalid ${what}: ${JSON.stringify(name)} (allowed: A-Z a-z 0-9 . _ -)`);
	}
	return name;
}
