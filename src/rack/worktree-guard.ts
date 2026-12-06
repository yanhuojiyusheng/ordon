/**
 * 隔离 worktree 内的工具守卫：
 * 1. 禁止运行 `git stash`（多 worktree 共用 `.git/refs/stash` 栈，并发会串改他人目录）；
 * 2. 禁止运行包管理器安装/改写依赖命令（`pnpm install`/`add`/`npm install`/`yarn`/`bun install` 等）；
 * 3. 禁止把主仓 `node_modules` 整目录软链进当前 worktree（`ln -s .../node_modules node_modules`）；
 * 4. 自动注入 `pnpm_config_verify_deps_before_run=false`，避免 pnpm 12+ 在 `pnpm check`/`pnpm unit` 等
 *    脚本执行前因 `.pnpm-workspace-state-v1.json` 路径不匹配而隐式触发依赖重装。
 */

import { statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const WORKTREE_STASH_BLOCK_REASON =
	"隔离 worktree 内禁止使用 `git stash`：所有并行 worktree 共用同一个仓库级 `.git/refs/stash` 栈，并发 stash/pop 会把他人改动串改到当前目录。" +
	"安全替代：① 验证旧版 HEAD 红灯请用 `git archive HEAD | tar -x -C /tmp/baseline` 导出到 `/tmp` 独立目录测试；" +
	"② 临时保存/恢复当前改动请用独占补丁文件 `git diff > /tmp/my.patch` 与 `git apply /tmp/my.patch`。";

export const WORKTREE_DEP_INSTALL_BLOCK_REASON =
	"隔离 worktree 内禁止执行包管理器安装/改写依赖命令（如 `pnpm install`/`pnpm add`/`npm install`/`yarn add`/`bun install` 等）：" +
	"steward 创建 worktree 时已自动映射共享软链视图 `node_modules`（非只读挂载，严禁修改其内容），直接运行 `pnpm check`/`pnpm unit`/`pnpm typecheck`/`pnpm lint` 或 `./node_modules/.bin/*` 即可；" +
	"确需增删依赖或重建 `node_modules` 时，请提交报告由 boss 在主仓库统一处理。";

export const WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON =
	"隔离 worktree 内禁止将主仓 `node_modules` 整目录软链进当前工作树（如 `ln -s .../node_modules node_modules`）：" +
	"包管理器会顺着整目录软链改写主仓 `.pnpm` 与依赖软链，worktree 删除后会导致主仓依赖全线悬空断链。" +
	"steward 创建 worktree 时已自动映射共享软链视图 `node_modules`，直接使用当前目录依赖与命令即可；若需在 `/tmp` 自建构建目录，仅限在 `/tmp` 下建立软链。";

export const WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON =
	"隔离 worktree 内禁止直接写入或编辑 `node_modules` 下的文件：worktree 中的 `node_modules` 条目是指向主仓的共享软链（并非内核只读挂载），写入会穿透污染主仓依赖。" +
	"只读检查与运行 `./node_modules/.bin/*` 照常可用；如需临时写入测试夹具，请改写到 `/tmp`。";

const BASH_PNPM_ENV_PREFIX = "export pnpm_config_verify_deps_before_run=false\n";
const PWSH_PNPM_ENV_PREFIX = "$env:pnpm_config_verify_deps_before_run = 'false'\n";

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

const PNPM_BINARIES = new Set(["pnpm", "pnpm.exe", "pnpm.cmd", "pn", "pn.exe", "pn.cmd"]);
const PNPM_OPTS_WITH_VALUE = new Set([
	"-C",
	"--dir",
	"-F",
	"--filter",
	"--filter-prod",
	"--test-pattern",
	"--changed-files-ignore-pattern",
	"--loglevel",
	"--reporter",
	"--store-dir",
	"--virtual-store-dir",
	"--modules-dir",
	"--prefix",
	"--config",
]);
const PNPM_MUTATE_SUBCOMMANDS = new Set([
	"install",
	"i",
	"ci",
	"add",
	"remove",
	"rm",
	"uninstall",
	"un",
	"update",
	"up",
	"upgrade",
	"link",
	"ln",
	"unlink",
	"prune",
	"rebuild",
	"rb",
	"dedupe",
	"import",
	"install-test",
	"it",
	"patch-commit",
	"approve-builds",
]);

const NPM_BINARIES = new Set(["npm", "npm.exe", "npm.cmd"]);
const NPM_OPTS_WITH_VALUE = new Set(["-C", "--prefix", "-w", "--workspace", "--loglevel", "--registry", "--cache", "--userconfig"]);
const NPM_MUTATE_SUBCOMMANDS = new Set([
	"install",
	"i",
	"in",
	"ins",
	"inst",
	"insta",
	"instal",
	"isnt",
	"isnta",
	"isntal",
	"isntall",
	"add",
	"ci",
	"clean-install",
	"ic",
	"uninstall",
	"un",
	"unlink",
	"remove",
	"rm",
	"r",
	"update",
	"up",
	"upgrade",
	"udpate",
	"dedupe",
	"ddp",
	"prune",
	"rebuild",
	"rb",
	"link",
	"ln",
	"install-test",
	"it",
	"install-ci-test",
	"cit",
]);

const YARN_BINARIES = new Set(["yarn", "yarn.exe", "yarn.cmd"]);
const YARN_OPTS_WITH_VALUE = new Set(["--cwd", "--modules-folder", "--cache-folder", "--preferred-cache-folder"]);
const YARN_MUTATE_SUBCOMMANDS = new Set([
	"install",
	"add",
	"remove",
	"up",
	"upgrade",
	"upgrade-interactive",
	"link",
	"unlink",
	"dedupe",
	"rebuild",
	"unplug",
]);

const BUN_BINARIES = new Set(["bun", "bun.exe"]);
const BUN_OPTS_WITH_VALUE = new Set(["--cwd", "-c", "--config"]);
const BUN_MUTATE_SUBCOMMANDS = new Set(["install", "i", "add", "a", "remove", "rm", "update", "link", "unlink"]);

const LN_BINARIES = new Set(["ln", "ln.exe"]);
const LN_OPTS_WITH_VALUE = new Set(["-t", "--target-directory", "-S", "--suffix"]);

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

function unwrapCommandTokens(tokens: string[]): { cmd: string; rest: string[] } | undefined {
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		// 跳过前置环境变量赋值（如 `GIT_PAGER=cat git stash`）。
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			idx++;
			continue;
		}
		// 跳过 shell 关键字（if / then / else / do / !）。
		if (tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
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
	if (idx >= tokens.length) return undefined;
	return { cmd: commandBasename(tokens[idx]!), rest: tokens.slice(idx + 1) };
}

function inspectShellCommand(
	command: string,
	depth: number,
	matcher: (cmd: string, rest: string[]) => boolean,
): boolean {
	if (!command || depth > 4) return false;
	const { segments, substitutions } = splitShellSegments(command);
	for (const seg of segments) {
		const tokens = tokenizeSegment(seg);
		if (tokens.length === 0) continue;
		const unwrapped = unwrapCommandTokens(tokens);
		if (!unwrapped) continue;
		const { cmd, rest } = unwrapped;
		// 递归检查 `bash -c "..."` / `sh -lc '...'` / `pwsh -Command "..."`。
		if (SHELL_BINARIES.has(cmd) && depth < 4) {
			for (let i = 0; i < rest.length - 1; i++) {
				const flag = rest[i]!;
				if (/^-[a-zA-Z]*c$/.test(flag) || flag.toLowerCase() === "-command") {
					if (inspectShellCommand(rest[i + 1]!, depth + 1, matcher)) return true;
				}
			}
			continue;
		}
		if (matcher(cmd, rest)) return true;
	}
	for (const sub of substitutions) {
		if (inspectShellCommand(sub, depth + 1, matcher)) return true;
	}
	return false;
}

function firstPositionalSubcommand(rest: string[], optsWithValue: Set<string>): { sub?: string; flags: string[] } {
	const flags: string[] = [];
	let i = 0;
	while (i < rest.length) {
		const arg = rest[i]!;
		if (arg === "--") return { flags };
		if (!arg.startsWith("-")) return { sub: arg, flags };
		flags.push(arg);
		if (optsWithValue.has(arg)) {
			i += 2;
		} else {
			i += 1;
		}
	}
	return { flags };
}

function tokensInvokeGitStash(cmd: string, rest: string[]): boolean {
	if (cmd !== "git" && cmd !== "git.exe") return false;
	const { sub } = firstPositionalSubcommand(rest, GIT_GLOBAL_OPTS_WITH_VALUE);
	return sub?.toLowerCase() === "stash";
}

function tokensInvokePkgInstall(cmd: string, rest: string[]): boolean {
	if (PNPM_BINARIES.has(cmd)) {
		const { sub } = firstPositionalSubcommand(rest, PNPM_OPTS_WITH_VALUE);
		return Boolean(sub && PNPM_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	if (NPM_BINARIES.has(cmd)) {
		const { sub } = firstPositionalSubcommand(rest, NPM_OPTS_WITH_VALUE);
		return Boolean(sub && NPM_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	if (YARN_BINARIES.has(cmd)) {
		const { sub, flags } = firstPositionalSubcommand(rest, YARN_OPTS_WITH_VALUE);
		if (sub) return YARN_MUTATE_SUBCOMMANDS.has(sub.toLowerCase());
		// 裸 `yarn`（不含 `--version`/`-v`/`--help`/`-h`）等价于 `yarn install`。
		const infoFlag = flags.some((flag) => flag === "--version" || flag === "-v" || flag === "-V" || flag === "--help" || flag === "-h");
		return !infoFlag;
	}
	if (BUN_BINARIES.has(cmd)) {
		const { sub } = firstPositionalSubcommand(rest, BUN_OPTS_WITH_VALUE);
		return Boolean(sub && BUN_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	return false;
}

function isNodeModulesPath(rawPath: string): boolean {
	const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
	return cleaned === "node_modules" || cleaned.endsWith("/node_modules");
}

function isSafeScratchDest(rawPath: string): boolean {
	const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
	if (!cleaned) return false;
	if (cleaned.split("/").includes("..")) return false;
	return (
		cleaned === "/tmp" ||
		cleaned.startsWith("/tmp/") ||
		cleaned === "/var/tmp" ||
		cleaned.startsWith("/var/tmp/") ||
		cleaned === "$TMPDIR" ||
		cleaned.startsWith("$TMPDIR/") ||
		cleaned === "${TMPDIR}" ||
		cleaned.startsWith("${TMPDIR}/")
	);
}

function tokensLinkWorktreeNodeModules(cmd: string, rest: string[]): boolean {
	if (!LN_BINARIES.has(cmd)) return false;
	let symbolic = false;
	let targetDir: string | undefined;
	const operands: string[] = [];
	let endOfOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOfOpts && arg === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && arg.startsWith("-") && arg.length > 1) {
			if (arg === "--symbolic") {
				symbolic = true;
				continue;
			}
			if (arg.startsWith("--target-directory=")) {
				targetDir = arg.slice("--target-directory=".length);
				continue;
			}
			if (LN_OPTS_WITH_VALUE.has(arg)) {
				if ((arg === "-t" || arg === "--target-directory") && i + 1 < rest.length) {
					targetDir = rest[i + 1];
				}
				i++;
				continue;
			}
			// 短选项组合（如 `-sfn`、`-sf`）：不是长选项且含 `s` 即表示创建符号链接。
			if (!arg.startsWith("--") && arg.includes("s")) {
				symbolic = true;
			}
			continue;
		}
		operands.push(arg);
	}
	if (!symbolic || operands.length === 0) return false;
	if (targetDir !== undefined) {
		if (isSafeScratchDest(targetDir)) return false;
		return operands.some((src) => isNodeModulesPath(src));
	}
	if (operands.length === 1) {
		return isNodeModulesPath(operands[0]!);
	}
	const dest = operands[operands.length - 1]!;
	if (isSafeScratchDest(dest)) return false;
	if (isNodeModulesPath(dest)) return true;
	const srcs = operands.slice(0, -1);
	return srcs.some((src) => isNodeModulesPath(src));
}

/** 检查一条 shell 命令是否包含对 `git stash` 的调用（不误拦注释、引号普通文本与其他 git 子命令）。 */
export function containsGitStashCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// 快速路径：整条命令里连 `stash` 词元都没有时直接放行。
	if (!/\bstash\b/i.test(command)) return false;
	return inspectShellCommand(command, depth, tokensInvokeGitStash);
}

/** 检查一条 shell 命令是否包含包管理器安装/改写依赖动作（放行 `pnpm check`/`unit`/`typecheck`/`lint`/`run` 等）。 */
export function containsWorktreeDepInstallCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	if (!/\b(?:pnpm|pn|npm|yarn|bun)(?:\.(?:exe|cmd))?\b/i.test(command)) return false;
	return inspectShellCommand(command, depth, tokensInvokePkgInstall);
}

/** 检查一条 shell 命令是否试图通过 `ln -s` 把 `node_modules` 整目录软链进工作区（放行指向 `/tmp` 构建目录的软链）。 */
export function containsWorktreeNodeModulesSymlinkCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	if (!/\bln(?:\.exe)?\b/i.test(command) || !/node_modules/i.test(command)) return false;
	return inspectShellCommand(command, depth, tokensLinkWorktreeNodeModules);
}

/** 判断 `write`/`edit` 的目标路径是否落入隔离 worktree 的 `node_modules` 目录树内（`/tmp` 临时目录放行）。 */
export function isWorktreeNodeModulesWritePath(rawPath: string, cwd: string, isolated = false): boolean {
	const trimmed = rawPath.trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	if (isSafeScratchDest(normalizedRaw)) return false;
	const abs = (isAbsolute(normalizedRaw) ? resolve(normalizedRaw) : resolve(cwd, normalizedRaw)).replace(/\\/g, "/");
	if (isSafeScratchDest(abs)) return false;
	const normCwd = resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	const cwdModules = `${normCwd}/node_modules`;
	if (isolated && (abs === cwdModules || abs.startsWith(`${cwdModules}/`))) return true;
	return /(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/worktrees\/[^/]+\/node_modules(?:\/|$)/.test(abs);
}

/**
 * 隔离 worktree 内的 `tool_call` 守卫：
 * - `write` / `edit`：硬拦目标落入隔离 worktree `node_modules/**` 的直写/编辑；
 * - `bash` / `powershell`：硬拦 `git stash`、包管理器安装/改写依赖命令、以及将 `node_modules` 整目录软链进工作树。
 *
 * 非隔离目录（如主仓库）且命令/路径未指向 steward worktree 目录、或其他工具直接放行（返回 `undefined`）。
 */
export function checkWorktreeToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean } = {},
): { block: true; reason: string } | undefined {
	const args = record.input ?? record.args;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	if (record.toolName === "write" || record.toolName === "edit") {
		const rawPath =
			typeof args?.path === "string"
				? args.path
				: typeof args?.file_path === "string"
					? args.file_path
					: typeof args?.filePath === "string"
						? args.filePath
						: undefined;
		if (rawPath && isWorktreeNodeModulesWritePath(rawPath, cwd, isolated)) {
			return { block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON };
		}
		return undefined;
	}
	if (record.toolName !== "bash" && record.toolName !== "powershell") return undefined;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!command?.trim()) return undefined;
	const targetsWorktree = isolated || (options.isolated !== false && STEWARD_WORKTREE_PATH.test(command));
	if (!targetsWorktree) return undefined;
	if (containsGitStashCommand(command)) return { block: true, reason: WORKTREE_STASH_BLOCK_REASON };
	if (containsWorktreeDepInstallCommand(command)) return { block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON };
	if (containsWorktreeNodeModulesSymlinkCommand(command)) {
		return { block: true, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON };
	}
	return undefined;
}

/**
 * 在隔离 worktree 内（或命令显式指向 steward worktree 路径时）为 shell 命令注入
 * `pnpm_config_verify_deps_before_run=false`，防止 pnpm 12+ 在 `pnpm check`/`pnpm unit` 等脚本前
 * 自动触发隐式 `install` 破坏依赖目录或在只读沙箱里报锁错误。
 */
export function rewriteWorktreeBashEnv(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean } = {},
): boolean {
	if (record.toolName !== "bash" && record.toolName !== "powershell") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	if (!isolated && !STEWARD_WORKTREE_PATH.test(command)) return false;
	const prefix = record.toolName === "powershell" ? PWSH_PNPM_ENV_PREFIX : BASH_PNPM_ENV_PREFIX;
	if (command.startsWith(prefix)) return false;
	args.command = `${prefix}${command}`;
	return true;
}
