import { join } from "node:path";

/** 项目内所有 steward 状态的根目录名。 */
export const STEWARD_DIR = ".steward";

/**
 * `.steward/` 内的目录布局。
 *
 * 全部路径都从 root 派生，避免散落的字符串拼接。
 */
export interface StewardPaths {
	/** `.steward/` 根 */
	root: string;
	/** 角色 prompt，人可改 */
	agents: string;
	/** 花名册：departments + members 双表 */
	team: string;
	/** 每成员一个状态文件 */
	status: string;
	/** 每个任务一份报告 */
	reports: string;
	/** 每成员一份交接笔记（boss 写） */
	notes: string;
	/** 角色会话 transcript，不入 git */
	sessions: string;
	/** 可选的配置覆盖 */
	config: string;
	/** 部门内部分工的计划文件 */
	plan: string;
	/** 共享黑板：boss 写目标/约束/进度，成员只读 */
	board: string;
}

/** 由项目根目录推导出 `.steward/` 的完整布局。 */
export function stewardPaths(root: string): StewardPaths {
	const base = join(root, STEWARD_DIR);
	return {
		root: base,
		agents: join(base, "agents"),
		team: join(base, "team.json"),
		status: join(base, "status"),
		reports: join(base, "reports"),
		notes: join(base, "notes"),
		sessions: join(base, "sessions"),
		config: join(base, "config.json"),
		plan: join(base, "plan.json"),
		board: join(base, "board.md"),
	};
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

/** 成员会话文件路径。 */
export function sessionFile(paths: StewardPaths, name: string): string {
	return join(paths.sessions, `${name}.jsonl`);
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
