/**
 * 隔离 worktree 内的工具守卫：禁止运行 `git stash`。
 *
 * 为什么必须硬拦：
 * - Git 多个 `worktree` 虽然各自独立隔离工作区、暂存区和 `HEAD`，但共享同一个主仓库的 `.git/refs/stash` 栈；
 * - 多个并行 worker 在各自 worktree 里同时执行 `git stash` / `git stash pop`（例如临时回退验证红灯），
 *   会把别人刚压栈的补丁弹进自己的目录，造成严重的跨目录串改污染。
 * - 替代做法：对照旧版 `HEAD` 跑红灯测试用 `git archive HEAD | tar -x -C /tmp/baseline` 导出到 `/tmp` 独立目录；
 *   临时备份/恢复自己的改动用独立补丁文件 `git diff > /tmp/my.patch` 与 `git apply /tmp/my.patch`。
 */

import { statSync } from "node:fs";
import { join } from "node:path";

export const WORKTREE_STASH_BLOCK_REASON =
	"隔离 worktree 内禁止使用 `git stash`：所有并行 worktree 共用同一个仓库级 `.git/refs/stash` 栈，并发 stash/pop 会把他人改动串改到当前目录。" +
	"安全替代：① 验证旧版 HEAD 红灯请用 `git archive HEAD | tar -x -C /tmp/baseline` 导出到 `/tmp` 独立目录测试；" +
	"② 临时保存/恢复当前改动请用独占补丁文件 `git diff > /tmp/my.patch` 与 `git apply /tmp/my.patch`。";

const STEWARD_WORKTREE_PATH = /(?:^|[\\/])\.(?:pi[\\/])?steward(?:[\\/]teams[\\/][^\\/]+)?[\\/]worktrees(?:[\\/]|$)/;

/** 判断目录是否为隔离 git worktree（持有 worktree 锁、位于 steward worktrees 目录、或 `.git` 为文件指针）。 */
export function isIsolatedWorktreeDir(cwd: string, hasWorktreeLock = false): boolean {
	if (hasWorktreeLock) return true;
	const trimmed = cwd.trim();
	if (!trimmed) return false;
	if (STEWARD_WORKTREE_PATH.test(trimmed)) return true;
	try {
		return statSync(join(trimmed, ".git")).isFile();
	} catch {
		return false;
	}
}

/** `git` 子命令之前、消费下一个独立参数的全局选项。 */
const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--exec-path",
	"--list-cmds",
]);

/** 常见透传包装命令（不改变后续被执行命令本身）。 */
const TRANSPARENT_WRAPPERS = new Set(["env", "command", "builtin", "time", "nice", "nohup", "timeout"]);

/** 透传包装命令中会消费下一个独立参数的短/长选项。 */
const WRAPPER_OPTS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-n", "-s", "--signal", "-k", "--kill-after"]);

const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "pwsh", "powershell", "powershell.exe"]);

interface SplitResult {
	segments: string[];
	substitutions: string[];
}

/** 引号感知地切分 shell 命令段，跳过引号外 `#` 注释，并收集 `$()` 与反引号内的嵌套脚本。 */
function splitShellSegments(command: string): SplitResult {
	const segments: string[] = [];
	const substitutions: string[] = [];
	let current = "";
	let quote = 0; // 0=外, 1=单引号, 2=双引号
	let atWordStart = true;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}

		// 反引号命令替换（引号外与双引号内都会被 shell 执行）。
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			while (j < command.length) {
				const c = command[j]!;
				if (c === "\\" && j + 1 < command.length) {
					inner += command[j + 1]!;
					j += 2;
					continue;
				}
				if (c === "`") break;
				inner += c;
				j++;
			}
			if (inner.trim()) substitutions.push(inner);
			current += " ";
			i = j;
			atWordStart = false;
			continue;
		}

		// `$(...)` 命令替换（引号外与双引号内都会被 shell 执行）。
		if (ch === "$" && next === "(") {
			let depth = 1;
			let j = i + 2;
			let inner = "";
			let subQuote = 0;
			while (j < command.length && depth > 0) {
				const c = command[j]!;
				if (subQuote === 1) {
					inner += c;
					if (c === "'") subQuote = 0;
					j++;
					continue;
				}
				if (c === "\\" && j + 1 < command.length) {
					inner += c + command[j + 1]!;
					j += 2;
					continue;
				}
				if (subQuote === 2) {
					inner += c;
					if (c === '"') subQuote = 0;
					j++;
					continue;
				}
				if (c === "'") subQuote = 1;
				else if (c === '"') subQuote = 2;
				else if (c === "(") depth++;
				else if (c === ")") {
					depth--;
					if (depth === 0) break;
				}
				inner += c;
				j++;
			}
			if (inner.trim()) substitutions.push(inner);
			current += " ";
			i = j;
			atWordStart = false;
			continue;
		}

		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				current += ch + next;
				i++;
				continue;
			}
			current += ch;
			if (ch === '"') quote = 0;
			continue;
		}

		if (ch === "\\" && next !== undefined) {
			current += ch + next;
			i++;
			atWordStart = false;
			continue;
		}

		if (ch === "'") {
			quote = 1;
			current += ch;
			atWordStart = false;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			current += ch;
			atWordStart = false;
			continue;
		}

		// 引号外词首 `#` 注释到行尾。
		if (ch === "#" && atWordStart) {
			while (i < command.length && command[i] !== "\n") i++;
			if (current.trim()) segments.push(current.trim());
			current = "";
			atWordStart = true;
			continue;
		}

		if (ch === ";" || ch === "\n" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			atWordStart = true;
			continue;
		}

		atWordStart = /\s/.test(ch);
		current += ch;
	}

	if (current.trim()) segments.push(current.trim());
	return { segments, substitutions };
}

/** 将单个命令段按 shell 引号与转义拆成词列表（剥离外层引号）。 */
function tokenizeSegment(segment: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let hasToken = false;
	let quote = 0;

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			else cur += ch;
			hasToken = true;
			continue;
		}
		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				cur += next;
				i++;
			} else if (ch === '"') {
				quote = 0;
			} else {
				cur += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			cur += next;
			i++;
			hasToken = true;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(cur);
				cur = "";
				hasToken = false;
			}
			continue;
		}
		cur += ch;
		hasToken = true;
	}
	if (hasToken) tokens.push(cur);
	return tokens;
}

function commandBasename(token: string): string {
	return (token.split(/[\\/]/).pop() ?? token).toLowerCase();
}

function segmentInvokesGitStash(segment: string, depth: number): boolean {
	const tokens = tokenizeSegment(segment);
	if (tokens.length === 0) return false;

	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		// 跳过前置环境变量赋值（如 `GIT_PAGER=cat git stash`）。
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			idx++;
			continue;
		}
		// 跳过 shell 关键字（if / then / else / do / !）。
		if (tok === "!" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (TRANSPARENT_WRAPPERS.has(base)) {
			idx++;
			// 跳过包装命令自带选项（以及 timeout 的时长参数）。
			while (idx < tokens.length) {
				const opt = tokens[idx]!;
				if (opt === "--") {
					idx++;
					break;
				}
				if (opt.startsWith("-")) {
					idx += WRAPPER_OPTS_WITH_VALUE.has(opt) ? 2 : 1;
					continue;
				}
				if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
					idx++;
					continue;
				}
				if (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
					idx++;
					continue;
				}
				break;
			}
			continue;
		}
		break;
	}

	if (idx >= tokens.length) return false;
	const cmd = commandBasename(tokens[idx]!);

	// 递归检查 `bash -c "git stash"` / `sh -lc '...'` / `pwsh -Command "..."`。
	if (SHELL_BINARIES.has(cmd) && depth < 4) {
		for (let i = idx + 1; i < tokens.length - 1; i++) {
			const flag = tokens[i]!;
			if (/^-[a-zA-Z]*c$/.test(flag) || flag.toLowerCase() === "-command") {
				const inner = tokens[i + 1]!;
				if (containsGitStashCommand(inner, depth + 1)) return true;
			}
		}
		return false;
	}

	if (cmd !== "git" && cmd !== "git.exe") return false;

	// 跳过 `git` 全局选项，取真正的第一个子命令。
	let i = idx + 1;
	while (i < tokens.length) {
		const arg = tokens[i]!;
		if (arg === "--") return false;
		if (!arg.startsWith("-")) {
			return arg.toLowerCase() === "stash";
		}
		if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) {
			i += 2;
		} else {
			i += 1;
		}
	}
	return false;
}

/** 检查一条 shell 命令是否包含对 `git stash` 的调用（不误拦注释、引号普通文本与其他 git 子命令）。 */
export function containsGitStashCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// 快速路径：整条命令里连 `stash` 词元都没有时直接放行。
	if (!/\bstash\b/i.test(command)) return false;
	const { segments, substitutions } = splitShellSegments(command);
	for (const seg of segments) {
		if (segmentInvokesGitStash(seg, depth)) return true;
	}
	for (const sub of substitutions) {
		if (containsGitStashCommand(sub, depth + 1)) return true;
	}
	return false;
}

/**
 * 隔离 worktree 内的 `tool_call` 守卫：在 `bash` / `powershell` 中拦下 `git stash`。
 * 非隔离目录（如主仓库）或其他工具直接放行（返回 `undefined`）。
 */
export function checkWorktreeToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean } = {},
): { block: true; reason: string } | undefined {
	if (record.toolName !== "bash" && record.toolName !== "powershell") return undefined;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!command?.trim()) return undefined;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	if (!isolated) return undefined;
	if (!containsGitStashCommand(command)) return undefined;
	return { block: true, reason: WORKTREE_STASH_BLOCK_REASON };
}
