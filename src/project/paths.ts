import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";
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
/** 默认团队名（未取名时统一存放在 `.pi/steward/teams/default/`）。 */
export const DEFAULT_TEAM = "default";
/** 团队根目录名（所有团队统一存放在 `.pi/steward/teams/<name>/`，默认团队为 `teams/default/`）。 */
export const TEAMS_DIR = "teams";
/** 项目默认激活团队指针文件名（`.pi/steward/active-team`）。 */
export const ACTIVE_TEAM_FILE = "active-team";

const TEAM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 校验并规范化团队名（空串或 `"default"` 归为默认团队；非法字符或路径穿越直接报错）。 */
export function normalizeTeamName(name?: string): string {
	const trimmed = (name ?? "").trim();
	if (!trimmed || trimmed === DEFAULT_TEAM) return DEFAULT_TEAM;
	if (trimmed === "." || trimmed === ".." || !TEAM_NAME_RE.test(trimmed)) {
		throw new Error(`Invalid team name: ${JSON.stringify(name)} (only 1-64 chars from letters, digits and . _ -, and it must start with a letter or digit)`);
	}
	return trimmed;
}

/** 仅允许命名团队名（拒绝 `"default"`），供 create / delete 使用。 */
export function assertNamedTeam(name: string): string {
	const normalized = normalizeTeamName(name);
	if (normalized === DEFAULT_TEAM) {
		throw new Error(`"${DEFAULT_TEAM}" is the built-in default team name; pick another name`);
	}
	return normalized;
}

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
	/** 当前团队名（默认 `"default"`，对应 `.pi/steward/teams/<name>/`）。 */
	teamName: string;
	/** 状态目录根（所有团队统一在 `.pi/steward/teams/<name>`，默认团队在 `.pi/steward/teams/default`）。 */
	root: string;
	/** 跨进程锁文件，清除状态时保留（所有团队统一按 `.pi/steward-locks/teams/<name>` 隔离）。 */
	locks: string;
	/** 项目共享配置文件（`.pi/steward/config.json`，供三层配置继承）。 */
	projectConfig: string;
	/** 项目共享临时文件目录（`.pi/steward/tmp/`，供 Boss 与成员存放临时日志/验证产物，定期按 TTL 清扫，支持 `/steward clear --tmp` 手动清空）。 */
	tmp: string;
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
	/** 根共享黑板：boss 写全局目标/约束/基线 */
	board: string;
	/** 部门级共享看板目录（`.pi/steward/boards/<dept>.md`） */
	boards: string;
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
 * 项目级 steward 根目录（不含具体团队子目录），承载 `teams/`、`active-team`、项目配置 `config.json` 这些**项目级**文件。
 * 新位置 `.pi/steward` 优先；新位置尚无项目级状态而旧位置 `.steward/teams/` 已存在时，继续读旧目录。
 */
export function projectStewardRoot(root: string): string {
	const next = join(root, STEWARD_DIR);
	const legacy = join(root, LEGACY_STEWARD_DIR);
	if (!existsSync(next)) return existsSync(legacy) ? legacy : next;
	const hasNextState =
		existsSync(join(next, TEAMS_DIR)) ||
		existsSync(join(next, ACTIVE_TEAM_FILE)) ||
		existsSync(join(next, "config.json"));
	return !hasNextState && existsSync(join(legacy, TEAMS_DIR)) ? legacy : next;
}

/**
 * 查找指定团队（含 `default`）已存在的团队状态目录：新位置 `.pi/steward/teams/<name>` 优先，旧位置 `.steward/teams/<name>` 兜底。
 * 若新位置 `teams/default` 仅为空壳（无 `team.json`）且旧位置 `teams/default/team.json` 存在，优先读旧位置。
 */
function existingTeamDir(root: string, teamName: string): string | undefined {
	const nextDir = join(root, STEWARD_DIR, TEAMS_DIR, teamName);
	const legacyDir = join(root, LEGACY_STEWARD_DIR, TEAMS_DIR, teamName);
	if (teamName === DEFAULT_TEAM) {
		if (existsSync(join(nextDir, "team.json"))) return nextDir;
		if (existsSync(join(legacyDir, "team.json"))) return legacyDir;
	}
	if (existsSync(nextDir)) return nextDir;
	if (existsSync(legacyDir)) return legacyDir;
	return undefined;
}

/**
 * 默认团队 `default` 的状态目录根：统一落在 `.pi/steward/teams/default`（不再平铺在 `.pi/steward/` 根下）。
 */
export function defaultTeamRoot(root: string): string {
	return existingTeamDir(root, DEFAULT_TEAM) ?? join(projectStewardRoot(root), TEAMS_DIR, DEFAULT_TEAM);
}

/** 命名团队已存在目录查找（新位置优先、旧位置兜底）。 */
function namedTeamDir(root: string, teamName: string): string | undefined {
	return existingTeamDir(root, teamName);
}

/** 项目级共享临时文件目录路径（`.pi/steward/tmp`）。 */
export function projectTmpDir(root: string): string {
	return join(projectStewardRoot(root), "tmp");
}

/** 项目默认激活团队指针文件路径（`.pi/steward/active-team`）。 */
export function activeTeamFile(root: string): string {
	return join(projectStewardRoot(root), ACTIVE_TEAM_FILE);
}

/** 读取磁盘记录的项目默认激活团队（损坏或指向不存在的团队时静默回退 `"default"`）。 */
export function readActiveTeam(root: string): string {
	const file = activeTeamFile(root);
	if (!existsSync(file)) return DEFAULT_TEAM;
	try {
		const raw = readFileSync(file, "utf8").trim();
		if (!raw || raw === DEFAULT_TEAM) return DEFAULT_TEAM;
		const normalized = normalizeTeamName(raw);
		return namedTeamDir(root, normalized) ? normalized : DEFAULT_TEAM;
	} catch {
		return DEFAULT_TEAM;
	}
}

/** 原子写入项目默认激活团队指针（供下次启动/新会话记住上次选择的团队）。 */
export function writeActiveTeam(root: string, teamName: string): string {
	const normalized = normalizeTeamName(teamName);
	const file = activeTeamFile(root);
	const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
	replaceFileAtomic(tmp, file, (tmpPath) => {
		writeFileSync(tmpPath, `${normalized}\n`, "utf8");
	});
	return normalized;
}

/**
 * 解析本次调用对应的团队名：
 * 1. 显式传入 `explicitTeam` 时严格校验并直接使用；
 * 2. 否则读环境变量 `PI_STEWARD_TEAM`（合法则生效，非法忽略）；
 * 3. 最后读项目指针 `.pi/steward/active-team`，缺失或无效回退 `"default"`。
 */
export function resolveTeamName(root: string, explicitTeam?: string): string {
	if (explicitTeam !== undefined) return normalizeTeamName(explicitTeam);
	const envTeam = process.env.PI_STEWARD_TEAM?.trim();
	if (envTeam) {
		try {
			return normalizeTeamName(envTeam);
		} catch {
			// 非法环境变量不阻断启动，回退项目默认指针。
		}
	}
	return readActiveTeam(root);
}

/** 列出项目下全部团队名（`"default"` 固定排第一，其余按字母序）。 */
export function listTeamNames(root: string): string[] {
	const names = new Set<string>([DEFAULT_TEAM]);
	for (const base of [join(root, STEWARD_DIR), join(root, LEGACY_STEWARD_DIR)]) {
		const dir = join(base, TEAMS_DIR);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (entry.name !== DEFAULT_TEAM && TEAM_NAME_RE.test(entry.name)) {
				names.add(entry.name);
			}
		}
	}
	return [DEFAULT_TEAM, ...[...names].filter((name) => name !== DEFAULT_TEAM).sort((a, b) => a.localeCompare(b))];
}

/** 判断指定团队是否已存在（`"default"` 始终视为存在）。 */
export function teamExists(root: string, teamName: string): boolean {
	const normalized = normalizeTeamName(teamName);
	if (normalized === DEFAULT_TEAM) return true;
	return namedTeamDir(root, normalized) !== undefined;
}

/** 创建新的命名团队目录并返回其路径布局。 */
export function createTeamDir(root: string, teamName: string): StewardPaths {
	const normalized = assertNamedTeam(teamName);
	const paths = stewardPaths(root, normalized);
	if (existsSync(paths.root)) {
		throw new Error(`Team "${normalized}" already exists`);
	}
	mkdirSync(paths.root, { recursive: true });
	return paths;
}

/**
 * 当前团队的状态目录根（所有团队统一在 `.pi/steward/teams/<name>`，默认团队为 `.pi/steward/teams/default`）。
 */
export function stewardRoot(root: string, teamName?: string): string {
	const resolved = resolveTeamName(root, teamName);
	return existingTeamDir(root, resolved) ?? join(projectStewardRoot(root), TEAMS_DIR, resolved);
}

/** 由项目根目录（及可选团队名）推导出状态目录的完整布局。 */
export function stewardPaths(root: string, teamName?: string): StewardPaths {
	const resolved = resolveTeamName(root, teamName);
	const projectBase = projectStewardRoot(root);
	const base = existingTeamDir(root, resolved) ?? join(projectBase, TEAMS_DIR, resolved);
	const locks = join(root, STEWARD_LOCK_DIR, TEAMS_DIR, resolved);
	return {
		projectRoot: root,
		teamName: resolved,
		root: base,
		locks,
		projectConfig: join(projectBase, "config.json"),
		tmp: join(projectBase, "tmp"),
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
		boards: join(base, "boards"),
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

/** 返回指定团队对应的新旧状态根目录列表（供 worktree 扫描与清理复用）。 */
export function teamStateDirs(root: string, teamName?: string): string[] {
	const resolved = resolveTeamName(root, teamName);
	return [join(root, STEWARD_DIR, TEAMS_DIR, resolved), join(root, LEGACY_STEWARD_DIR, TEAMS_DIR, resolved)];
}

/** 旧版扁平日志文件位置（`.pi/steward/<filename>`），用于向后兼容读取历史记录。 */
export function legacyLogFile(paths: Pick<StewardPaths, "root">, filename: string): string {
	return join(paths.root, filename);
}

/** 向上查找最近的 git 仓库根（仅做本地文件系统 `.git` 探测，零子进程开销）。 */
export function findGitRoot(dir: string): string | undefined {
	let current = resolve(dir);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** 清除状态前检查指定团队的布局（子目录启动时同时兼容扫描 git 仓库根遗留目录），保留待验收 checkout 和重试清理所需的索引。 */
export function worktreeArtifacts(root: string, teamName?: string): string[] {
	const artifacts: string[] = [];
	const seenDirs = new Set<string>();
	const roots = [resolve(root)];
	const gitRoot = findGitRoot(root);
	if (gitRoot && gitRoot !== roots[0]) roots.push(gitRoot);
	for (const baseRoot of roots) {
		for (const state of teamStateDirs(baseRoot, teamName)) {
			if (seenDirs.has(state)) continue;
			seenDirs.add(state);
			for (const folder of ["worktrees", "worktree-index"]) {
				const path = join(state, folder);
				const stat = lstatSync(path, { throwIfNoEntry: false });
				if (!stat) continue;
				if (!stat.isDirectory()) artifacts.push(path);
				else artifacts.push(...readdirSync(path).map((entry) => join(path, entry)));
			}
		}
	}
	return artifacts;
}

/**
 * 清空指定团队（默认当前团队）的 steward 状态与日志，绝不误删项目级配置或其他团队数据。
 *
 * - 默认团队 `default`：
 *   - 清理 `.pi/steward/teams/default/`（及旧 `.steward/teams/default/`），保留项目级 `config.json`、`active-team` 与其他命名团队；
 * - 命名团队 `<name>`：
 *   - 清空 `.pi/steward/teams/<name>/` 内全部文件与日志（保留空团队目录以便继续使用）。
 */
export function wipeStewardState(root: string, teamName?: string): { removed: string[] } {
	const resolved = resolveTeamName(root, teamName);
	const paths = stewardPaths(root, resolved);
	return withStateLock(paths, () => {
		const worktrees = worktreeArtifacts(root, resolved);
		if (worktrees.length) throw new Error(`Accept or drop the pending worktrees first:\n${worktrees.join("\n")}`);
		const removed: string[] = [];
		for (const dir of teamStateDirs(root, resolved)) {
			if (!existsSync(dir)) continue;
			if (resolved !== DEFAULT_TEAM && dir === paths.root) {
				for (const entry of readdirSync(dir)) {
					rmSync(join(dir, entry), { recursive: true, force: true });
				}
			} else {
				rmSync(dir, { recursive: true, force: true });
			}
			removed.push(dir);
		}
		return { removed };
	});
}

/** 彻底删除一个命名团队目录（禁止删除 `default`；有待验收 worktree 时拦截）。 */
export function deleteTeamState(root: string, teamName: string): { removed: string[] } {
	const resolved = assertNamedTeam(teamName);
	const paths = stewardPaths(root, resolved);
	const removed = withStateLock(paths, () => {
		const worktrees = worktreeArtifacts(root, resolved);
		if (worktrees.length) throw new Error(`Team "${resolved}" has pending worktrees — accept or drop them first:\n${worktrees.join("\n")}`);
		const dirs: string[] = [];
		for (const dir of teamStateDirs(root, resolved)) {
			if (!existsSync(dir)) continue;
			rmSync(dir, { recursive: true, force: true });
			dirs.push(dir);
		}
		if (readActiveTeam(root) === resolved) {
			writeActiveTeam(root, DEFAULT_TEAM);
		}
		return dirs;
	});
	// 锁目录（`paths.locks`）整体保留、这里不读也不删：常驻注册表与逐树/旁路锁的生命周期归
	// `withWorktreeLockRegistry` 与工作树清理入口管；删团队时碰锁目录会误删在用锁、换 inode 造成双持。
	return { removed };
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
export function notesFile(paths: Pick<StewardPaths, "notes">, name: string): string {
	return join(paths.notes, `${name}.md`);
}

/** 超长任务正文的落盘路径（按当前团队状态目录派生，默认团队与命名团队各自独立）。 */
export function taskBodyFile(paths: Pick<StewardPaths, "root">, taskId: string): string {
	return join(paths.root, "tasks", `${taskId}.md`);
}

/**
 * 状态块里展示的任务正文路径（只用于「完整正文：read ...」的指路）。
 *
 * 一律按当前团队状态目录派生（默认团队、命名团队、旧 `.steward/` 布局各自独立），
 * **且只有该路径上的文件真的存在时才返给指路**：找不到就让调用方只保留 `get_task`，
 * 绝不回退到账本里的 `taskFile` 原值 —— 旧账本记的默认团队相对路径/绝对路径在命名
 * 团队里会指向另一个团队的同序号正文，把 `read` 引到错的正文比不给指路更危险。
 * 旧布局不需要靠账本原值救：`stewardPaths` 已按 `.steward`/`.pi/steward` 与团队名派生。
 */
export function taskBodyHint(
	paths: Pick<StewardPaths, "root">,
	taskId: string,
	expected?: string,
): string | undefined {
	const derived = taskBodyFile(paths, taskId);
	if (!existsSync(derived)) return undefined;
	if (expected === undefined) return derived;
	// 账本是契约权威：正文文件必须与账本逐字节一致才值得指路。
	// 崩溃/失败补偿把文件留在旧版本时，read 指路必须回退到 get_task，不能让成员读错契约。
	try {
		return readFileSync(derived, "utf8") === expected ? derived : undefined;
	} catch {
		return undefined;
	}
}

/** 角色 prompt 路径。 */
export function agentFile(paths: StewardPaths, name: string): string {
	return join(paths.agents, `${name}.md`);
}

/**
 * 部门级看板文件路径（`.pi/steward/boards/<dept>.md`）。
 * 保留中文等可读字符，仅对 `%` 与跨平台非法路径字符做可逆百分号编码，杜绝路径穿越与碰撞。
 */
export function departmentBoardFile(paths: Pick<StewardPaths, "boards">, department: string): string {
	const name = department.trim();
	if (!name) throw new Error("invalid department name: empty");
	let encoded = name.replace(/[%/\\:*?"<>|\x00-\x1f]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
	if (encoded === "." || encoded === "..") {
		encoded = encoded.replace(/\./g, "%2E");
	} else {
		if (encoded.startsWith(".")) encoded = `%2E${encoded.slice(1)}`;
		if (encoded.endsWith(".") || encoded.endsWith(" ")) {
			const last = encoded.charCodeAt(encoded.length - 1).toString(16).toUpperCase().padStart(2, "0");
			encoded = `${encoded.slice(0, -1)}%${last}`;
		}
	}
	return join(paths.boards, `${encoded}.md`);
}

/** 团队暂停态持久化文件路径（`.pi/steward/.../pause-state.json`）。 */
export function pauseStateFile(paths: Pick<StewardPaths, "root">): string {
	return join(paths.root, "pause-state.json");
}

/** Boss 待投缓冲持久化文件路径（`.pi/steward/.../boss-buffer.json`）。 */
export function bossBufferFile(paths: Pick<StewardPaths, "root">): string {
	return join(paths.root, "boss-buffer.json");
}

/** owner 文件名里会话标识的最大长度（字符，非字节）。 */
const OWNER_SESSION_MAX_CHARS = 120;

/** 按 `%XX` 转义边界安全截断：绝不把 `%` 与它的两个十六进制位撕开。 */
function sliceAtEscapeBoundary(encoded: string, maxChars: number): string {
	let end = Math.min(encoded.length, Math.max(0, maxChars));
	const percent = encoded.lastIndexOf("%", end - 1);
	if (percent >= 0 && end - percent < 3) end = percent;
	return encoded.slice(0, end);
}

/**
 * 会话专属的 Boss 待投缓冲文件：非 reload 停机按原会话落盘，只有原会话命中时才重放（同协议，仅归属不同）。
 *
 * 短 sessionId 保持原文件名完全兼容；编码后超过 120 字符时，先按 `%XX` 边界截断，再追加
 * `sha256(sessionId)` 短哈希——既不会把多字节字符的转义序列截断成半个，也不会让共享前 120 字符的
 * 不同会话碰撞到同一个 owner 文件（那会让 A 会话的待投内容被 B 会话读取重放）。
 */
export function bossBufferOwnerFile(paths: Pick<StewardPaths, "root">, sessionId: string): string {
	const encoded = encodeURIComponent(sessionId);
	if (encoded.length <= OWNER_SESSION_MAX_CHARS) {
		return join(paths.root, `boss-buffer.owner-${encoded}.json`);
	}
	const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	const prefix = sliceAtEscapeBoundary(encoded, OWNER_SESSION_MAX_CHARS - digest.length - 1);
	return join(paths.root, `boss-buffer.owner-${prefix}-${digest}.json`);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 校验成员/任务名，防止路径穿越。 */
export function assertSafeName(name: string, what = "name"): string {
	if (!NAME_RE.test(name)) {
		throw new Error(`invalid ${what}: ${JSON.stringify(name)} (allowed: A-Z a-z 0-9 . _ -)`);
	}
	return name;
}
