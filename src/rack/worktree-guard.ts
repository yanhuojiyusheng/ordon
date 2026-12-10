/**
 * 隔离 worktree 内的工具守卫：
 * 1. 禁止运行 `git stash`（多 worktree 共用 `.git/refs/stash` 栈，并发会串改他人目录）；
 * 2. 禁止运行包管理器安装/改写依赖命令（`pnpm install`/`add`/`npm install`/`yarn`/`bun install` 等）；
 * 3. 禁止把主仓 `node_modules` 整目录软链进当前 worktree（`ln -s .../node_modules node_modules`）；
 * 4. 自动注入 `pnpm_config_verify_deps_before_run=false`，避免 pnpm 12+ 在 `pnpm check`/`pnpm unit` 等
 *    脚本执行前因 `.pnpm-workspace-state-v1.json` 路径不匹配而隐式触发依赖重装。
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isReadOnlyCommand, rewriteReadOnlyBashToolCall } from "../workflow/readonly.ts";

export const WORKTREE_STASH_BLOCK_REASON =
	"Isolated worktrees must not run `git stash`: every parallel worktree shares the same repo-level `.git/refs/stash` stack, so concurrent stash/pop drags other people's changes into the current directory." +
	"Safe alternatives: (1) to check that an older HEAD fails, export it inside one command — `tmp=$(mktemp -d) && trap 'rm -rf \"$tmp\"' EXIT && git archive HEAD | tar -x -C \"$tmp\"` — and test in that throwaway directory; " +
	"(2) to save/restore your own changes across steps, write them to a private untracked patch file inside the current isolated worktree (delete it after testing), instead of a fixed `/tmp` path that collides across concurrent members or is lost between sandboxed commands.";

export const WORKTREE_DEP_INSTALL_BLOCK_REASON =
	"Isolated worktrees must not run package-manager commands that install or rewrite dependencies (e.g. `pnpm install`/`pnpm add`/`npm install`/`yarn add`/`bun install`): " +
	"steward already maps a shared symlink view `node_modules` when creating the worktree (not a read-only mount, so never write into it); just run `pnpm check`/`pnpm unit`/`pnpm typecheck`/`pnpm lint` or `./node_modules/.bin/*` directly. " +
	"If dependencies genuinely must be added, removed, or `node_modules` rebuilt, submit a report so boss handles it in the main repository.";

export const WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON =
	"Do not symlink the whole main-repo `node_modules` (or `.pnpm`) directory into the current worktree or a `/tmp` verification directory (e.g. `ln -s .../node_modules ...`): " +
	"the package manager follows such directory symlinks and rewrites the main repo's `.pnpm/node_modules` hoisted links, so removing the temp directory strands every main-repo dependency. " +
	"steward already maps a shared symlink view `node_modules` when creating the worktree — just use the current directory; if you need a read-only verification directory under `/tmp`, symlink each package individually (skipping `.pnpm` and `.pnpm-workspace-state-v1.json`) or reference it via `NODE_PATH`.";

export const WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON =
	"Do not write or edit files under `node_modules` inside an isolated worktree: its entries are shared symlinks into the main repository (not a kernel read-only mount), so writes go straight through and pollute main-repo dependencies." +
	"Read-only inspection and running `./node_modules/.bin/*` still work; for temporary test fixtures use a temp directory inside the current isolated worktree (clean it up before reporting) or create one with `mktemp -d` inside a single command.";

export const WORKTREE_OUTSIDE_WRITE_BLOCK_REASON =
	"Inside an isolated worktree, `write`/`edit` must not target the main repository root or files under another task's worktree: this task runs in an isolated worktree, so writing outside pollutes the main directory and strands the change in an isolated copy." +
	"Use relative paths, or absolute paths inside the current isolated worktree (also prefer the current isolated directory for temporary patches and test fixtures, cleaning up before reporting, so concurrent members do not trip over shared `/tmp` file names).";

export const MANAGER_ROOT_WRITE_BLOCK_REASON =
	"The department manager has not entered this department's main-branch isolated worktree yet, so `write`/`edit` on the repository root is blocked (concurrent managers would overwrite each other):" +
	"to change files, first call `worktree({ action: \"init\" })` to create the department main branch and enter the department worktree, or delegate the change to a `worker`.";

export const READONLY_TASK_WRITE_BLOCK_REASON =
	"This task is a read-only analysis ticket (readOnly: true); repository files must not be modified (only temporary design notes or verification artifacts under `.pi/steward/tmp/` are allowed)." +
	"If repository code must change, explain it to the dispatcher and ask for a normal write task.";

export const READONLY_TASK_BASH_BLOCK_REASON =
	"This task is a read-only analysis ticket (readOnly: true); shell commands that write or modify repository files are blocked." +
	"Use read-only query commands (e.g. `git log`/`git diff`/`rg`/`cat`/`ls`); to persist a design note, `write` it under `.pi/steward/tmp/`; if repository code must change, explain it to the dispatcher and ask for a normal write task.";

const BASH_PNPM_ENV_PREFIX = "export pnpm_config_verify_deps_before_run=false\n";
const PWSH_PNPM_ENV_PREFIX = "$env:pnpm_config_verify_deps_before_run = 'false'\n";

const STEWARD_WORKTREE_PATH = /(?:^|[\\/])\.(?:pi[\\/])?steward(?:[\\/]teams[\\/][^\\/]+)?[\\/]worktrees(?:[\\/]|$)/;
const STEWARD_WORKTREE_MAIN_ROOT_RE = /^(.*?)\/\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/worktrees\/[^/]+(?:\/.*)?$/;
const GIT_WORKTREE_GITDIR_RE = /^(.*?)\/\.git\/worktrees\/[^/]+(?:\/.*)?$/;
const TOUCHES_SCRATCH_DIR = /(?:^|[\s"'=:])(?:\/tmp(?:\/|$|\s|["'])|\/var\/tmp(?:\/|$|\s|["'])|\$TMPDIR(?:\/|$|\s|["'])|\$\{TMPDIR\}(?:\/|$|\s|["']))/;

function canonicalExistingPath(target: string): string {
	const abs = resolve(target);
	try {
		return realpathSync(abs);
	} catch {
		// 目标文件及其多级父目录尚未创建时，逐级向上找到最近存在的祖先目录做 realpathSync，
		// 再拼回缺失的相对段，防止在符号链接根路径（如 macOS /tmp、/var/folders）下写深层新目录绕过前缀守卫。
		const missing: string[] = [];
		let current = abs;
		while (true) {
			const parent = dirname(current);
			if (parent === current) return abs;
			missing.unshift(current.slice(parent.length).replace(/^[\\/]+/, ""));
			current = parent;
			try {
				const resolvedAncestor = realpathSync(current);
				return missing.length > 0 ? join(resolvedAncestor, ...missing) : resolvedAncestor;
			} catch {
				// 继续向上查找最近存在的祖先目录。
			}
		}
	}
}

/** 由 `.git` 文件指针优先反推真实主仓库根路径（兼容子目录启动），不可读时再回退路径正则。 */
export function resolveWorktreeMainRoot(cwd: string): string | undefined {
	const trimmed = cwd.trim();
	if (!trimmed) return undefined;
	try {
		const gitPointer = join(trimmed, ".git");
		if (statSync(gitPointer).isFile()) {
			const content = readFileSync(gitPointer, "utf8");
			const line = content.split(/\r?\n/).find((item) => item.trim().toLowerCase().startsWith("gitdir:"));
			if (line) {
				const rawGitDir = line.slice(line.indexOf(":") + 1).trim();
				if (rawGitDir) {
					const absGitDir = canonicalExistingPath(isAbsolute(rawGitDir) ? rawGitDir : resolve(trimmed, rawGitDir))
						.replace(/\\/g, "/")
						.replace(/\/+$/, "");
					const byGitDir = GIT_WORKTREE_GITDIR_RE.exec(absGitDir);
					if (byGitDir?.[1]) return byGitDir[1];
				}
			}
		}
	} catch {
		// 忽略读 `.git` 失败，回退路径正则。
	}
	const normCwd = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
	const byPath = STEWARD_WORKTREE_MAIN_ROOT_RE.exec(normCwd);
	if (byPath?.[1]) return byPath[1];
	return undefined;
}

/** 判断目录是否为隔离 git worktree（持有 worktree 锁、位于 steward worktrees 目录、或非项目根的 `.git` 文件指针）。 */
export function isIsolatedWorktreeDir(cwd: string, hasWorktreeLock = false, projectRoot?: string): boolean {
	if (hasWorktreeLock) return true;
	const trimmed = cwd.trim();
	if (!trimmed) return false;
	if (STEWARD_WORKTREE_PATH.test(trimmed)) return true;
	if (projectRoot && projectRoot.trim()) {
		const normCwd = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
		const normProj = canonicalExistingPath(projectRoot.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
		if (normCwd === normProj) return false;
	}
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
// `exec` 也是纯透传：POSIX `exec [-cl] [-a name] [command [arg...]]` 只是用命令替换当前 shell 进程，
// 后续 `git stash pop`/`pnpm install` 照旧真的被执行，漏了它等于给出 `exec git stash pop` 这类一行绕过。
const TRANSPARENT_WRAPPERS = new Set(["env", "command", "builtin", "time", "nice", "nohup", "timeout", "exec"]);

/**
 * 透传包装命令中会消费下一个独立参数的短/长选项。
 *
 * 按包装命令分别维护，不用一张共享表：各命令的短选项语义互不相同（`exec -a name` 取值，
 * `nice -n`/`timeout -s` 也各有取值项），共享表会把 `-a` 误当成其它包装命令的取值项，
 * 从而吞掉真正的命令名（`time -a git stash` 会被错读成执行 `stash`）。
 */
const WRAPPER_OPTS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir"]),
	command: new Set<string>(),
	builtin: new Set<string>(),
	time: new Set<string>(),
	nice: new Set(["-n"]),
	nohup: new Set<string>(),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	// `exec -a name` 消费下一个参数作为 argv[0]；`-c`/`-l`/`--` 只开关行为，不消费参数。
	exec: new Set(["-a"]),
};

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
					idx += WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1;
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
	return (
		cleaned === "node_modules" ||
		cleaned.endsWith("/node_modules") ||
		cleaned === "node_modules/.pnpm" ||
		cleaned.endsWith("/node_modules/.pnpm")
	);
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
		return operands.some((src) => isNodeModulesPath(src));
	}
	if (operands.length === 1) {
		return isNodeModulesPath(operands[0]!);
	}
	const dest = operands[operands.length - 1]!;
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
 * 判断隔离 worktree 内的 `write`/`edit` 目标路径是否越界指向主仓库根目录或其他任务 worktree。
 *
 * 放行范围：
 * - 当前隔离 worktree 目录内（`node_modules/**` 另由 `isWorktreeNodeModulesWritePath` 拦截）；
 * - `/tmp`、`/var/tmp`、`$TMPDIR` 临时目录；
 * - 主仓 `.pi/steward/**`（或 `.steward/**`）中非 `worktrees/` 的团队状态目录（如共享 `patches/` 归档）。
 */
export function isWorktreeOutOfBoundsWritePath(
	rawPath: string,
	cwd: string,
	isolated = false,
	repoRoot?: string,
): boolean {
	if (!isolated && !isIsolatedWorktreeDir(cwd)) return false;
	const trimmed = rawPath.trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	// 仅对未展开的 `$TMPDIR` 临时目录表达式直接放行；实际路径（含 `/tmp`）须先判定是否落入当前仓库 `mainRoot`，
	// 避免项目本身位于 `/tmp/...` 时整条越界写保护被绕过（仓库之外的 `/tmp/...` 会在下方 `mainRoot` 判定中自然放行）。
	if (/^(?:\$TMPDIR|\$\{TMPDIR\})(?:\/|$)/.test(normalizedRaw) && !normalizedRaw.split("/").includes("..")) return false;
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (abs === normCwd || abs.startsWith(`${normCwd}/`)) return false;
	const mainRoot = (repoRoot ? canonicalExistingPath(repoRoot) : resolveWorktreeMainRoot(cwd))
		?.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	if (!mainRoot) return false;
	if (abs !== mainRoot && !abs.startsWith(`${mainRoot}/`)) return false;
	const rel = abs.slice(mainRoot.length + 1);
	// 仅放行团队共享冻结补丁归档目录与项目临时目录（含子目录启动场景 `<subpkg>/.pi/steward[/teams/<team>]/(patches|tmp)/**`），主仓源码、兄弟包、状态账本及其他 worktree 一律硬拦。
	if (/(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:patches|tmp)(?:\/|$)/.test(rel)) return false;
	return true;
}

function findNearestGitRoot(cwd: string): string | undefined {
	let current = canonicalExistingPath(cwd);
	while (true) {
		try {
			statSync(join(current, ".git"));
			return current;
		} catch {
			// continue walking upward
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * 尚未驻留部门工作树（或其他隔离 worktree）的 `manager` 是否需要只读 `bash` 沙箱：
 * 仅 git 仓库内生效，与 `write`/`edit` 的根主目录守卫对齐，防止经 `bash`（`sed -i`、`git commit`、
 * `git merge` 等）绕过守卫改写根主目录或自行合入上级分支；驻留部门工作树后会话按新目录重建，自动解除。
 * 非 git 仓库没有部门主分支可切，部长照常在主目录工作。
 */
export function managerNeedsReadOnlyBash(cwd: string, hasWorktreeLock = false, projectRoot?: string): boolean {
	if (isIsolatedWorktreeDir(cwd, hasWorktreeLock, projectRoot)) return false;
	return findNearestGitRoot(cwd) !== undefined;
}

/** 判断未切入隔离 worktree 的 manager 是否正尝试直接改写 git 根仓库内的文件。 */
export function isManagerRootRepoWritePath(rawPath: string, cwd: string, repoRoot?: string): boolean {
	const normalizedRaw = rawPath.trim();
	if (!normalizedRaw) return false;
	const gitRoot = repoRoot ? canonicalExistingPath(repoRoot) : findNearestGitRoot(cwd);
	if (!gitRoot) return false;
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normRoot = gitRoot.replace(/\\/g, "/").replace(/\/+$/, "");
	if (abs !== normRoot && !abs.startsWith(`${normRoot}/`)) return false;
	const rel = abs.slice(normRoot.length + 1);
	if (/(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:patches|tmp)(?:\/|$)/.test(rel)) return false;
	return true;
}

/** 判断只读分析单（`readOnly: true`）下的 `write`/`edit` 目标路径是否落在允许的 `.pi/steward/tmp/**` 临时目录内。 */
export function isReadOnlyTaskAllowedWritePath(rawPath: string, cwd: string, repoRoot?: string): boolean {
	const trimmed = rawPath.trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const baseRoot = (
		repoRoot
			? canonicalExistingPath(repoRoot)
			: resolveWorktreeMainRoot(cwd) ?? findNearestGitRoot(cwd) ?? canonicalExistingPath(cwd)
	)
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	if (!abs.startsWith(`${baseRoot}/`)) return false;
	const rel = abs.slice(baseRoot.length + 1);
	return /(?:^|\/)\.(?:pi\/)?steward\/tmp(?:\/|$)/.test(rel);
}

/**
 * 隔离 worktree 与依赖安全的 `tool_call` 守卫：
 * - `write` / `edit`：硬拦只读分析单（`readOnlyTask: true`）越界写非 `.pi/steward/tmp/**` 路径、
 *   目标落入隔离 worktree `node_modules/**`、隔离会话内越界改写主仓根路径或其他任务 worktree，
 *   以及 git 仓库中尚未切入部门 worktree 的 `manager` 直接改写根主目录；
 * - `bash` / `powershell`：
 *   - 任意成员会话硬拦整目录软链 `node_modules` / `.pnpm`（含指向 `/tmp` 的整目录软链，防反向改写主仓 `.pnpm`）；
 *   - 隔离 worktree（或命令显式指向 steward worktree）硬拦 `git stash` 与包管理器安装/改写依赖命令。
 */
export function checkWorktreeToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean; repoRoot?: string; role?: string; readOnlyTask?: boolean } = {},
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
		if (options.readOnlyTask) {
			if (!rawPath || !isReadOnlyTaskAllowedWritePath(rawPath, cwd, options.repoRoot)) {
				return { block: true, reason: READONLY_TASK_WRITE_BLOCK_REASON };
			}
			return undefined;
		}
		if (rawPath && isWorktreeNodeModulesWritePath(rawPath, cwd, isolated)) {
			return { block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON };
		}
		if (rawPath && isWorktreeOutOfBoundsWritePath(rawPath, cwd, isolated, options.repoRoot)) {
			return { block: true, reason: WORKTREE_OUTSIDE_WRITE_BLOCK_REASON };
		}
		if (options.role === "manager" && !isolated && rawPath && isManagerRootRepoWritePath(rawPath, cwd, options.repoRoot)) {
			return { block: true, reason: MANAGER_ROOT_WRITE_BLOCK_REASON };
		}
		return undefined;
	}
	if (record.toolName !== "bash" && record.toolName !== "powershell") return undefined;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!command?.trim()) return undefined;
	if (options.isolated !== false && containsWorktreeNodeModulesSymlinkCommand(command)) {
		return { block: true, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON };
	}
	const targetsWorktree = isolated || (options.isolated !== false && STEWARD_WORKTREE_PATH.test(command));
	if (!targetsWorktree) return undefined;
	if (containsGitStashCommand(command)) return { block: true, reason: WORKTREE_STASH_BLOCK_REASON };
	if (containsWorktreeDepInstallCommand(command)) return { block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON };
	return undefined;
}

/**
 * 在隔离 worktree 内、命令显式指向 steward worktree 路径、或在 `/tmp` 临时目录中调用 `pnpm` 时，
 * 为 shell 命令注入 `pnpm_config_verify_deps_before_run=false`，防止 pnpm 12+ 在校验脚本前
 * 自动触发隐式 `install` 改写主仓 `.pnpm` 软链或在只读沙箱里报锁错误。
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
	const scratchPnpm = TOUCHES_SCRATCH_DIR.test(command) && /\b(?:pnpm|pn)(?:\.(?:exe|cmd))?\b/i.test(command);
	if (!isolated && !STEWARD_WORKTREE_PATH.test(command) && !scratchPnpm) return false;
	const prefix = record.toolName === "powershell" ? PWSH_PNPM_ENV_PREFIX : BASH_PNPM_ENV_PREFIX;
	if (command.startsWith(prefix)) return false;
	args.command = `${prefix}${command}`;
	return true;
}

/**
 * 只读分析单里 `bash`/`powershell` 命令的完整判定 + 改写（`createWorktreeGuardExtension` 的只读分支）。
 *
 * 顺序是这段的要害：**先**针对原始命令做沙箱改写或静态白名单校验，**再**注入 pnpm 环境变量前缀。
 * 反过来的话，降级路径（无 bwrap）会把注入后的 `export pnpm_config_verify_deps_before_run=false` 当成
 * 非白名单命令而拦下所有只读调研。bwrap 默认透传环境变量，前置 `export` 能穿过 `--` 进到沙箱内的 shell。
 */
export function guardReadOnlyTaskBashCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
	} = {},
): { block: true; reason: string } | undefined {
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : "";
	// 只读单的 shell 命令：优先用 Linux bwrap 内核级只读沙箱（允许只读跑 python/node 分析），
	// 无 bwrap 或关闭沙箱时降级为静态只读白名单拦截写命令并明确告知当前为只读任务。
	const sandboxed =
		record.toolName === "bash" &&
		rewriteReadOnlyBashToolCall(record, cwd, {
			enabled: options.enableReadonlySandbox !== false,
			...(options.sandboxAvailable ? { sandboxAvailable: options.sandboxAvailable } : {}),
		});
	if (!sandboxed && command.trim() && !isReadOnlyCommand(command)) {
		return { block: true, reason: READONLY_TASK_BASH_BLOCK_REASON };
	}
	rewriteWorktreeBashEnv(record, cwd, options.isolated === undefined ? {} : { isolated: options.isolated });
	return undefined;
}
