/**
 * 成员会话工作目录解耦：将易变的 worktree 路径移出顶部系统提示词，转由尾部 `[STEWARD ACTIVE]` 承载。
 *
 * 为什么必须把 `<cwd>` 与 worktree 下的绝对路径从系统提示词里摘出来：
 * - Pi 构造系统提示词时，会把 `cwd` 与 `<project_instructions path=".../AGENTS.md">` 放在顶部（约第 2,048 token 处）；
 * - 成员跨工单切换隔离 worktree（`.pi/steward/worktrees/<taskId>`）时，这两处路径一变就会触发 `role: "system"` 补丁，
 *   并在不支持 mid-convo system message 的 provider 上折叠回 `message[0]`，导致整段历史缓存瞬间跌回 ~2,048 tokens；
 * - 将 `cwd` 移到 `[STEWARD ACTIVE]` 的 `[CWD]` 段并纳入强一致 `scope` 后：
 *   1) 系统提示词跨主目录与所有 worktree 100% 字节一致，不再击穿系统提示词与旧锚点前的对话前缀缓存；
 *   2) 工具（read/write/edit/bash/grep/find/ls/codemode）仍真实绑定在当前 worktree，零行为变化；
 *   3) 一旦工作目录发生切换，`scope` 中的 `cwd=` 立刻变化，触发 `LiveContext` 当轮重锚尾部状态块，保证成员第一时间拿到新路径。
 */

import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import type { FreshBlock } from "../extension/retention.ts";

function canonicalPath(target: string): string {
	const abs = resolve(target);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

export interface MutableMemberSystemPromptOptions {
	cwd: string;
	contextFiles?: Array<{ path: string; content: string }>;
	skills?: Array<{ filePath?: string }>;
}

/** 仅当 `filePath` 严格位于 `baseDir` 内部时转为 POSIX 相对路径；全局路径（如 `~/.pi/...`）原样保留。 */
export function toRelativeIfInside(filePath: string, baseDir: string): string {
	const rawFile = filePath.trim();
	const rawBase = baseDir.trim();
	if (!rawFile || !rawBase) return filePath;
	const rel = relative(canonicalPath(rawBase), canonicalPath(rawFile));
	if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return filePath;
	return rel.replace(/\\/g, "/");
}

/** 从 steward 状态目录（`.pi/steward[/teams/<name>]` 或 `.steward`）推导主项目根目录。 */
export function projectRootFromStewardRoot(stewardRoot: string | undefined): string | undefined {
	const raw = stewardRoot?.trim();
	if (!raw) return undefined;
	const normalized = resolve(raw).replace(/\\/g, "/");
	const match = /^(.*?)\/(?:\.pi\/steward|\.steward)(?:\/|$)/.exec(normalized);
	if (!match) return undefined;
	return match[1] || "/";
}

/** 从 worktree 工作目录（`<root>/.pi/steward/.../worktrees/<id>`）反推主项目根目录。 */
export function inferWorktreeProjectRoot(cwd: string | undefined): string | undefined {
	const raw = cwd?.trim();
	if (!raw) return undefined;
	const normalized = resolve(raw).replace(/\\/g, "/");
	const match = /^(.*?)\/(?:\.pi\/steward|\.steward)(?:\/teams\/[^/]+)?\/worktrees\/[^/]+(?:\/|$)/.exec(normalized);
	if (!match) return undefined;
	return match[1] || "/";
}

/**
 * 在 `before_agent_start` 中将系统提示词里随 worktree 变化的路径稳定化：
 * - `options.cwd` 置为固定空串，防止 `diffSystemPromptSections` 在切换目录时向 `.jsonl` 追加 `role: "system"` 补丁；
 * - `contextFiles[].path` 与 `skills[].filePath` 若位于当前 `cwd` 下则转为相对路径；
 *   若因主仓存在未跟踪 `AGENTS.md` 而在 worktree 中命中了主仓祖先文件，则回退按 `projectRoot` 转为相同相对路径，
 *   避免主目录（`AGENTS.md`）与 worktree（`/repo/AGENTS.md`）间路径跳变击穿系统提示词缓存。
 */
export function stabilizeMemberSystemPromptOptions(
	options: MutableMemberSystemPromptOptions | undefined,
	fallbackCwd?: string,
	projectRoot?: string,
): void {
	if (!options) return;
	const baseDir = (fallbackCwd || options.cwd || "").trim();
	const rootDir = (projectRoot || inferWorktreeProjectRoot(baseDir) || "").trim();
	options.cwd = "";
	if (!baseDir && !rootDir) return;
	const normalizePath = (filePath: string): string => {
		if (baseDir) {
			const relToCwd = toRelativeIfInside(filePath, baseDir);
			if (relToCwd !== filePath) return relToCwd;
		}
		if (rootDir) {
			const relToRoot = toRelativeIfInside(filePath, rootDir);
			if (relToRoot !== filePath) return relToRoot;
		}
		return filePath;
	};
	if (Array.isArray(options.contextFiles)) {
		const isWorktree = Boolean(inferWorktreeProjectRoot(baseDir));
		const deduped: Array<{ path: string; content: string }> = [];
		const seenIndex = new Map<string, number>();
		for (const file of options.contextFiles) {
			if (typeof file?.path !== "string") {
				deduped.push(file);
				continue;
			}
			const relToCwd = baseDir ? toRelativeIfInside(file.path, baseDir) : file.path;
			let normalized = relToCwd;
			if (normalized === file.path && rootDir && isWorktree) {
				// 仅在隔离 worktree 中才把主仓祖先未跟踪指令文件（如未跟踪的 AGENTS.md / AGENTS.override.md）
				// 归一化到主项目相对路径；普通子目录启动不把父目录 AGENTS.md 强行折叠成与当前子目录同名的路径。
				const relToRoot = toRelativeIfInside(file.path, rootDir);
				if (relToRoot !== file.path) normalized = relToRoot;
			}
			file.path = normalized;
			const existingIdx = seenIndex.get(normalized);
			if (existingIdx !== undefined) {
				// 同一相对路径同时命中祖先主仓与 worktree 本地文件时，以后者（更近工作树副本）覆盖前者，避免重复与缓存抖动。
				deduped[existingIdx] = file;
			} else {
				seenIndex.set(normalized, deduped.length);
				deduped.push(file);
			}
		}
		options.contextFiles.splice(0, options.contextFiles.length, ...deduped);
	}
	if (Array.isArray(options.skills)) {
		for (const skill of options.skills) {
			if (typeof skill?.filePath === "string") {
				skill.filePath = normalizePath(skill.filePath);
			}
		}
	}
}

/**
 * 在 `context_with_system` 中彻底移除所有 `role: "system"` 消息的 `sections.cwd`，
 * 让发给模型的系统提示词中完全不再出现 `<cwd>` 段（不修改调用方原对象）。
 */
export function stripSystemCwdSections<T extends Record<string, unknown>>(messages: T[]): T[] {
	let changed = false;
	const out = messages.map((msg) => {
		if (msg?.role !== "system") return msg;
		const sections = msg.sections;
		if (!sections || typeof sections !== "object" || Array.isArray(sections)) return msg;
		if (!("cwd" in sections)) return msg;
		changed = true;
		const { cwd: _dropped, ...restSections } = sections as Record<string, unknown>;
		return { ...msg, sections: restSections };
	});
	return changed ? out : messages;
}

/** Pi 默认首段人设前缀：仅当 `sections.preamble` 为宿主默认编码助手人设时才替换为角色专属人设（不覆盖用户显式 customPrompt）。 */
export const DEFAULT_PI_PREAMBLE_PREFIX = "You are a coding assistant running inside pi";

/** 各角色在 Token 0 处的专属 `<preamble>` 首段身份定位（消除默认「动手改代码助手」与管理/只读角色的顶层冲突）。 */
export const ROLE_PREAMBLES: Record<"boss" | "manager" | "worker" | "reviewer" | "planner", string> = {
	boss: "You are the team boss in pi-steward, a hierarchical multi-agent harness inside pi. Coordinate architecture, delegate execution and verification through your direct team, and guard final delivery quality.",
	manager:
		"You are a department manager in pi-steward, a hierarchical multi-agent harness inside pi. Decompose goals, orchestrate your department's staff and branch, and deliver verified outcomes upstream.",
	worker:
		"You are an implementation engineer in pi-steward, a coding agent harness inside pi. Inspect assigned entry files, make minimal clean changes within task boundaries, verify them, and report results upstream.",
	reviewer:
		"You are an independent read-only code reviewer in pi-steward. Inspect files, run read-only verification commands, and report evidence-backed findings without modifying project files.",
	planner:
		"You are a read-only technical planner in pi-steward. Inspect real code paths and design actionable, low-coupling execution plans without modifying files.",
};

/**
 * 在 `context_with_system` 中将 `role: "system"` 消息的默认 `sections.preamble` 替换为角色专属首段人设：
 * - 不触碰用户显式配置的 `customPrompt`，也不向缺少 `preamble` 的中段系统补丁注入额外键；
 * - 不原地修改原始消息对象，跨轮次输出 100% 字节一致以保持系统提示词前缀缓存稳定。
 */
export function overrideSystemPreambleSections<T extends Record<string, unknown>>(
	messages: T[],
	preamble: string | undefined,
): T[] {
	if (!preamble) return messages;
	let changed = false;
	const out = messages.map((msg) => {
		if (msg?.role !== "system") return msg;
		const sections = msg.sections;
		if (!sections || typeof sections !== "object" || Array.isArray(sections)) return msg;
		const current = (sections as Record<string, unknown>).preamble;
		if (typeof current !== "string" || !current.startsWith(DEFAULT_PI_PREAMBLE_PREFIX) || current === preamble) {
			return msg;
		}
		changed = true;
		return { ...msg, sections: { ...(sections as Record<string, unknown>), preamble } };
	});
	return changed ? out : messages;
}

function normalizeDisplayCwd(cwd: string | undefined): string {
	if (!cwd) return "";
	return cwd.replace(/[\r\n]+/g, " ").trim().replace(/\\/g, "/");
}

/**
 * 将成员会话当前真实 `cwd` 注入尾部 `[STEWARD ACTIVE]` 状态块的 `[CWD]` 段，
 * 并将其拼入强一致 `scope` —— 只要工作目录变化，下一轮 `LiveContext.apply()` 必然立刻重锚。
 * 若当前会话未启用 Steward 状态块（`fresh === null`），保持返回 `null`，不凭空注入块。
 */
export function attachMemberCwdBlock(fresh: FreshBlock | null, cwd: string | undefined): FreshBlock | null {
	if (!fresh) return null;
	const normalizedCwd = normalizeDisplayCwd(cwd);
	if (!normalizedCwd) return fresh;
	const cwdSection = `[CWD]\n${normalizedCwd}`;
	const hasCwdSection = /(?:^|\n)\[CWD\]\n/.test(fresh.state);
	let state = fresh.state;
	if (!hasCwdSection) {
		const nl = state.indexOf("\n");
		state = nl >= 0 ? `${state.slice(0, nl)}\n${cwdSection}${state.slice(nl)}` : `${state}\n${cwdSection}`;
	}
	return {
		state,
		scope: `${fresh.scope}|cwd=${normalizedCwd}`,
		...(fresh.lazyScope !== undefined ? { lazyScope: fresh.lazyScope } : {}),
		...(fresh.taskScopeBase !== undefined ? { taskScopeBase: `${fresh.taskScopeBase}|cwd=${normalizedCwd}` } : {}),
		...(fresh.taskScopeEntries !== undefined ? { taskScopeEntries: fresh.taskScopeEntries } : {}),
		...(fresh.reanchor ? { reanchor: true } : {}),
	};
}
