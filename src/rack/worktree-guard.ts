/**
 * Tool guard inside isolation worktrees:
 * 1. forbid `git stash` (multiple worktrees share one `.git/refs/stash` stack, so concurrency rewrites each other's directories);
 * 2. forbid package-manager install/dependency-rewriting commands (`pnpm install`/`add`/`npm install`/`yarn`/`bun install` etc.);
 * 3. forbid symlinking the main repo's whole `node_modules` directory into the current worktree (`ln -s .../node_modules node_modules`);
 * 4. auto-inject `pnpm_config_verify_deps_before_run=false` so pnpm 12+ running `pnpm check`/`pnpm unit` and similar
 *    scripts does not implicitly reinstall dependencies over a mismatched `.pnpm-workspace-state-v1.json` path.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { formatWriteScopeEntry, matchesScopePattern, type WriteScopeEntry } from "../workflow/brief.ts";
import { isReadOnlyCommand, rewriteReadOnlyBashToolCall } from "../workflow/readonly.ts";
import {
	AWK_COMMAND_NAMES,
	analyzeAwkCommand,
	BUN_OPTS_WITH_VALUE,
	braceExpansionEnd,
	COREPACK_OPTS_WITH_VALUE,
	commandBasename,
	consumeHeredocBody,
	decodeAnsiCEscapes,
	extractLauncherShellPayload,
	extractUnquotedHeredocSubstitutions,
	findAnsiCQuoteEnd,
	firstPositionalIndex as findFirstPositionalIndex,
	type HeredocSpec,
	ifsExpansionEnd,
	LAUNCH_SUBCOMMANDS,
	LAUNCHER_OPTS_WITH_VALUE,
	NPM_OPTS_WITH_VALUE,
	PACKAGE_MANAGER_NAMES,
	PASSIVE_HEADS,
	PNPM_OPTS_WITH_VALUE,
	parseHeredocOperator,
	parseShellArgs,
	redirectOperatorEnd,
	SHELL_BINARIES,
	variableReferenceEnd,
	YARN_OPTS_WITH_VALUE,
} from "../workflow/shell-lex.ts";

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

export const READONLY_ROLE_BASH_BLOCK_REASON =
	"Read-only member roles (`reviewer` / `explorer`) cannot run mutating shell commands when the kernel read-only sandbox is unavailable or disabled. " +
	"Use read-only inspection commands (e.g. `git log`/`git diff`/`git status`/`rg`/`cat`/`ls`, `pnpm typecheck`/`lint`/`unit`) and report or deliver your findings.";

export const MANAGER_ROOT_BASH_BLOCK_REASON =
	"The department manager has not entered this department's main-branch isolated worktree yet, and the kernel read-only sandbox is unavailable or disabled, so mutating shell commands on the repository root are blocked. " +
	"First call `worktree({ action: \"init\" })` to enter the department worktree, delegate edits to a `worker`, or use read-only inspection commands.";

export const WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON =
	"Inside an isolated worktree, mutating shell/git commands must not target the main repository root or another worktree (including department worktrees under `.pi/steward/.../departments/*/worktree`). " +
	"Only read-only inspection (e.g. `git -C <other> log/diff/status/show`, `rg`, `cat`) is allowed across worktrees; make all changes inside your own current worktree and let your superior merge via the `worktree` tool.";

export const WORKTREE_DELIVERED_FROZEN_BLOCK_REASON =
	"This isolated worktree is frozen after your delivery so downstream reviewers/steps see an immutable tree: writing files or running mutating git/shell commands (such as `git merge`/`reset`/`checkout`/`commit`) is blocked. " +
	"Read-only inspection remains allowed; wait for a new assignment or workflow settlement (`finish_wf` / `create_wf`).";

/** Name the exact task/worktree whose current session cwd is frozen, so cross-task path confusion is diagnosable at a glance. */
export function formatDeliveredFrozenBlockReason(taskWorktreeId?: string, worktreePath?: string): string {
	const details = [
		taskWorktreeId ? `taskId=${taskWorktreeId}` : undefined,
		worktreePath ? `worktree=${worktreePath}` : undefined,
	].filter((part): part is string => Boolean(part));
	if (details.length === 0) return WORKTREE_DELIVERED_FROZEN_BLOCK_REASON;
	return `${WORKTREE_DELIVERED_FROZEN_BLOCK_REASON} This freeze is bound to the current session's worktree (${details.join(", ")}), not to another task/worktree path you may be targeting.`;
}

export const WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON =
	"Do not run mutating `git worktree` commands (`add`/`remove`/`move`/`prune`/`lock`/`unlock`/`repair`) directly in bash: " +
	"all worktrees must be created inside your own member folder and managed through the `worktree` tool (`worktree({ action: \"create\" | \"drop\" | \"list\" | \"show\" })`). " +
	"Read-only `git worktree list` remains allowed.";

export const WORKTREE_PURE_SLEEP_BLOCK_REASON =
	"Do not run standalone `sleep` commands in shell while coordinating a team: they block your turn and cannot wake early on incoming messages or task receipts. " +
	"Use the async `wait()` tool instead — any task return, progress report, or incoming message wakes you immediately.";

const BASH_PNPM_ENV_PREFIX = "export pnpm_config_verify_deps_before_run=false\n";
const PWSH_PNPM_ENV_PREFIX = "$env:pnpm_config_verify_deps_before_run = 'false'\n";

const STEWARD_WORKTREE_PATH = /(?:^|[\\/])\.(?:pi[\\/])?steward(?:[\\/]teams[\\/][^\\/]+)?[\\/](?:worktrees(?:[\\/]|$)|members[\\/][^\\/]+[\\/]worktrees(?:[\\/]|$)|departments[\\/][^\\/]+[\\/]worktree(?:[\\/]|$))/;
const STEWARD_WORKTREE_MAIN_ROOT_RE = /^(.*?)\/\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:worktrees\/[^/]+|members\/[^/]+\/worktrees\/[^/]+|departments\/[^/]+\/worktree)(?:\/.*)?$/;
const STEWARD_TASK_WORKTREE_ID_RE = /(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:members\/[^/]+\/)?worktrees\/([^/]+)$/;
const OWN_MEMBER_WORKTREE_RE = /^(.*\/\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/members\/[^/]+\/worktrees)\/[^/]+$/;

/**
 * Whether `abs` (canonicalized) falls inside a personal experimental scratch worktree (`members/<ownDir>/worktrees/scratch-*`)
 * belonging to the same member whose active isolated worktree is `normCwd` (or whose own `members/<ownDir>/worktrees` directory
 * was supplied explicitly when working inside a shared team-level workflow worktree `<state>/worktrees/<wfId>`).
 */
function isOwnScratchWorktreePath(abs: string, normCwd: string, explicitOwnWorktreesDir?: string): boolean {
	const match = OWN_MEMBER_WORKTREE_RE.exec(normCwd);
	const ownWorktreesDir = match
		? match[1]!
		: explicitOwnWorktreesDir?.trim()
			? canonicalExistingPath(explicitOwnWorktreesDir.trim()).replace(/\\/g, "/").replace(/\/+$/, "")
			: undefined;
	if (!ownWorktreesDir) return false;
	if (!abs.startsWith(`${ownWorktreesDir}/`)) return false;
	const rel = abs.slice(ownWorktreesDir.length + 1);
	const firstSeg = rel.split("/")[0] ?? "";
	if (!/^scratch-[^/]+$/i.test(firstSeg)) return false;
	try {
		// Only permit writes into a real tool-created linked git worktree (`scratch-*/.git` file), never an arbitrary directory.
		return statSync(join(ownWorktreesDir, firstSeg, ".git")).isFile();
	} catch {
		return false;
	}
}
const GIT_WORKTREE_GITDIR_RE = /^(.*?)\/\.git\/worktrees\/[^/]+(?:\/.*)?$/;
const TOUCHES_SCRATCH_DIR = /(?:^|[\s"'=:])(?:\/tmp(?:\/|$|\s|["'])|\/var\/tmp(?:\/|$|\s|["'])|\$TMPDIR(?:\/|$|\s|["'])|\$\{TMPDIR\}(?:\/|$|\s|["']))/;

function canonicalExistingPath(target: string): string {
	const abs = resolve(target);
	try {
		return realpathSync(abs);
	} catch {
		// When the target file and its multi-level parents do not exist yet, walk upward to the nearest existing ancestor and realpathSync it,
		// then append the missing relative segments, so deep new directories under symlinked roots (e.g. macOS /tmp, /var/folders) cannot bypass the prefix guard.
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
				// Keep walking up to the nearest existing ancestor.
			}
		}
	}
}

/** Prefer deriving the real main repository root from the `.git` file pointer (tolerating a start from a subdirectory), falling back to the path regex when unreadable. */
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
		// Ignore a failed `.git` read and fall back to the path regex.
	}
	const normCwd = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
	const byPath = STEWARD_WORKTREE_MAIN_ROOT_RE.exec(normCwd);
	if (byPath?.[1]) return byPath[1];
	return undefined;
}

/** Extract the owning taskId when `cwd` is an isolated task worktree (`members/<dir>/worktrees/<taskId>` or legacy `worktrees/<taskId>`); returns `undefined` for department worktrees and the main repo. */
export function worktreeTaskIdFromCwd(cwd: string): string | undefined {
	const trimmed = cwd.trim();
	if (!trimmed) return undefined;
	const norm = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
	const match = STEWARD_TASK_WORKTREE_ID_RE.exec(norm);
	return match?.[1]?.trim() || undefined;
}

/** Whether a directory is an isolated git worktree (holding the worktree lock, sitting under the steward worktrees directory, or a `.git` file pointer that is not the project root's). */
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

/** Global options that precede the `git` subcommand and consume the next standalone argument. */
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

/** Common pass-through wrapper commands (they do not change the command that is actually executed). */
// `exec` is a pure passthrough too: POSIX `exec [-cl] [-a name] [command [arg...]]` merely replaces the current shell process with the command,
// so `git stash pop`/`pnpm install` after it still really runs; missing it means handing out a one-line bypass like `exec git stash pop`.
const TRANSPARENT_WRAPPERS = new Set([
	"env", "command", "builtin", "time", "nice", "nohup", "timeout", "exec",
	// Privilege and I/O wrappers run their argument as the real command (`sudo git stash`, `ionice -c 3 git stash`).
	"sudo", "doas", "ionice", "stdbuf",
	// `xargs … git stash` runs one git per input line, so it hands over exactly the command it is given.
	"xargs",
	// `watch [options] git stash` re-runs the command on a timer.
	"watch",
]);

/**
 * Short/long options of passthrough wrapper commands that consume the next standalone argument.
 *
 * Maintained per wrapper command instead of one shared table: short-option semantics differ across commands (`exec -a name` takes a value,
 * `nice -n`/`timeout -s` also take values), and a shared table would treat `-a` as a value-taking option of other wrappers,
 * swallowing the real command name (`time -a git stash` would be misread as running `stash`).
 */
const WRAPPER_OPTS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]),
	command: new Set<string>(),
	builtin: new Set<string>(),
	time: new Set<string>(),
	nice: new Set(["-n"]),
	nohup: new Set<string>(),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	// `exec -a name` consumes the next argument as argv[0]; `-c`/`-l`/`--` only toggle behavior and consume nothing.
	exec: new Set(["-a"]),
	// `sudo -u user git stash`, `sudo -H git stash`: only the options below consume a separate value word.
	sudo: new Set(["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "--close-from", "-h", "--host", "-U", "--other-user", "-D", "--chdir", "-r", "--role", "-t", "--type", "-T", "--command-timeout"]),
	doas: new Set(["-u", "-C"]),
	ionice: new Set(["-c", "--class", "-n", "--classdata", "-t", "--ignore", "-p", "--pid", "-P", "--process"]),
	stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
	// xargs reads its command from the tail; every option below takes a value, so the command head is not mistaken for one.
	xargs: new Set([
		"-a", "--arg-file", "-d", "--delimiter", "-E", "--eof", "-I", "--replace", "-L", "--max-lines",
		"-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars",
	]),
	watch: new Set(["-n", "--interval"]),
};

/** Short options (single-letter) of each wrapper that consume a value, derived from the table above. */
const WRAPPER_SHORT_OPTS_WITH_VALUE: Record<string, ReadonlySet<string>> = Object.fromEntries(
	Object.entries(WRAPPER_OPTS_WITH_VALUE).map(([base, opts]) => [
		base,
		new Set(
			[...opts]
				.filter((opt) => opt.length === 2 && opt.startsWith("-") && !opt.startsWith("--"))
				.map((opt) => opt[1]!),
		),
	]),
);

interface WrapperOptionInfo {
	span: number;
	chdir?: { value?: string; takesNext?: boolean };
}

/** Parse one wrapper option token, including combined short flags (`env -iC DIR`, `env -CDIR`) and `--chdir=DIR`. */
function wrapperOptionInfo(base: string, opt: string): WrapperOptionInfo {
	if (opt.startsWith("--")) {
		if ((base === "env" || base === "sudo") && opt === "--chdir") return { span: 2, chdir: { takesNext: true } };
		if ((base === "env" || base === "sudo") && opt.startsWith("--chdir=")) {
			return { span: 1, chdir: { value: opt.slice("--chdir=".length) } };
		}
		return { span: WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1 };
	}
	if ((base === "env" || base === "sudo") && opt.startsWith("-") && opt.length > 1) {
		const valueChars = WRAPPER_SHORT_OPTS_WITH_VALUE[base] ?? new Set<string>();
		const chdirChar = base === "env" ? "C" : "D";
		for (let i = 1; i < opt.length; i++) {
			const ch = opt[i]!;
			if (!valueChars.has(ch)) continue;
			const attached = opt.slice(i + 1);
			if (ch === chdirChar) {
				if (attached) return { span: 1, chdir: { value: attached } };
				return { span: 2, chdir: { takesNext: true } };
			}
			return { span: attached ? 1 : 2 };
		}
		return { span: 1 };
	}
	return { span: WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1 };
}

function rawOptionLooksLikeChdir(base: string, opt: string, word: ShellWord | undefined): boolean {
	if (!word?.expanded || (base !== "env" && base !== "sudo")) return false;
	if (opt === "--chdir" || opt.startsWith("--chdir=")) return true;
	if (!opt.startsWith("-") || opt.startsWith("--")) return false;
	return opt.includes(base === "env" ? "C" : "D");
}

function resolveWrapperCwdTarget(
	current: string | undefined,
	word: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext,
): string | undefined {
	const target = resolveWordText(word, fallback, ctx);
	if (
		target === undefined ||
		!target.trim() ||
		target.startsWith("~") ||
		/[$`*?]/.test(target) ||
		target.includes("[")
	) {
		return undefined;
	}
	if (isAbsolute(target)) return target;
	if (current === undefined || current === CWD_UNKNOWN) return undefined;
	return resolve(current, target);
}

/** Resolve the cwd of the wrapped target command (`env -C DIR`, `sudo -D DIR`); never mutates the caller's cwd. */
function resolveWrapperChdirCwd(
	tokens: string[],
	raw: readonly ShellWord[] | undefined,
	baseCwd: string | undefined,
	ctx: ShellVarContext,
): string | undefined {
	let current = baseCwd;
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (!TRANSPARENT_WRAPPERS.has(base)) break;
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx]!;
			if (opt === "--") {
				idx++;
				break;
			}
			if (!opt || opt.startsWith("-")) {
				if (!opt) {
					idx++;
					continue;
				}
				const word = raw?.[idx];
				const resolvedOpt = resolveWordText(word, opt, ctx);
				if (resolvedOpt === undefined) {
					if (rawOptionLooksLikeChdir(base, opt, word)) current = CWD_UNKNOWN;
					idx++;
					continue;
				}
				const info = wrapperOptionInfo(base, resolvedOpt);
				if (info.chdir) {
					if (info.chdir.takesNext) {
						const valueToken = tokens[idx + 1];
						if (valueToken === undefined) {
							current = CWD_UNKNOWN;
							idx++;
							continue;
						}
						current = resolveWrapperCwdTarget(current, raw?.[idx + 1], valueToken, ctx) ?? CWD_UNKNOWN;
						idx += 2;
						continue;
					}
					current =
						info.chdir.value !== undefined
							? (resolveWrapperCwdTarget(current, undefined, info.chdir.value, ctx) ?? CWD_UNKNOWN)
							: CWD_UNKNOWN;
					idx++;
					continue;
				}
				idx += info.span;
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
	}
	return current;
}

const PNPM_BINARIES = new Set(["pnpm", "pnpm.exe", "pnpm.cmd", "pn", "pn.exe", "pn.cmd"]);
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
const BUN_MUTATE_SUBCOMMANDS = new Set(["install", "i", "add", "a", "remove", "rm", "update", "link", "unlink"]);
const PACKAGE_MANAGER_MUTATE_SUBCOMMANDS = new Set([
	...PNPM_MUTATE_SUBCOMMANDS,
	...NPM_MUTATE_SUBCOMMANDS,
	...YARN_MUTATE_SUBCOMMANDS,
	...BUN_MUTATE_SUBCOMMANDS,
]);
const ALL_PKG_MANAGER_OPTS_WITH_VALUE = new Set([
	...PNPM_OPTS_WITH_VALUE,
	...NPM_OPTS_WITH_VALUE,
	...YARN_OPTS_WITH_VALUE,
	...BUN_OPTS_WITH_VALUE,
]);

const BUNX_BINARIES = new Set(["bunx", "bunx.exe", "bunx.cmd"]);

/** Launchers that download and run a package binary (`npx -y pnpm`, `pnpx`) and the manager names they can reach. */
const NPX_LIKE_BINARIES = new Set(["npx", "npx.exe", "npx.cmd", "npx.cjs", "pnpx", "pnpx.exe", "pnpx.cmd", "pnpx.cjs"]);
const COREPACK_BINARIES = new Set(["corepack", "corepack.exe", "corepack.cmd", "corepack.cjs"]);

const LN_BINARIES = new Set(["ln", "ln.exe"]);
const LN_OPTS_WITH_VALUE = new Set(["-t", "--target-directory", "-S", "--suffix"]);

interface SplitResult {
	segments: string[];
	substitutions: string[];
}

/** True when `|` at `index` is the noclobber suffix of an unescaped output redirect (`>|`, `>>|`, `&>|`, `1>|`), not a pipe. */
function isNoclobberRedirectPipe(command: string, index: number): boolean {
	if (command[index] !== "|" || index === 0 || command[index - 1] !== ">") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && command[i] === "\\"; i--) backslashes += 1;
	return backslashes % 2 === 0;
}

/**
 * Split a shell command into segments with quote and heredoc awareness, skipping `#` comments
 * outside quotes and collecting nested scripts inside `$()` and backticks (including unquoted
 * heredoc bodies). Quoted heredoc bodies are skipped as literal data; the `<<...` redirection
 * stays in the command segment so stdin-fed shells (`sh <<'EOF'`) continue to fail closed.
 */
function splitShellSegments(command: string): SplitResult {
	const segments: string[] = [];
	const substitutions: string[] = [];
	const pendingHeredocs: HeredocSpec[] = [];
	let current = "";
	let quote = 0; // 0 = outside, 1 = single quote, 2 = double quote
	let atWordStart = true;
	const parameterQuotes: number[] = [];

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}

		// Keep parameter expansions in the same word while scanning their executable substitutions.
		if (ch === "$" && next === "{") {
			parameterQuotes.push(quote);
			current += "${";
			i++;
			atWordStart = false;
			continue;
		}
		if (parameterQuotes.length && ch === "}") {
			quote = parameterQuotes.pop()!;
			current += ch;
			continue;
		}

		// Backtick command substitution (executed by the shell both outside quotes and inside double quotes).
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			while (j < command.length) {
				const c = command[j]!;
				if (c === "\\" && j + 1 < command.length) {
					if (command[j + 1] !== "\n") inner += command[j + 1]!;
					j += 2;
					continue;
				}
				if (c === "`") break;
				inner += c;
				j++;
			}
			substitutions.push(inner);
			current += "${__STEWARD_SUB_" + (substitutions.length - 1) + "__}"; // Preserve the substitution as an unknown word for option parsing.
			i = j;
			atWordStart = false;
			continue;
		}

		// `$(...)` command substitution (executed by the shell both outside quotes and inside double quotes).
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
					if (command[j + 1] !== "\n") inner += c + command[j + 1]!;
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
			substitutions.push(inner);
			current += "${__STEWARD_SUB_" + (substitutions.length - 1) + "__}"; // Preserve the substitution as an unknown word for option parsing.
			i = j;
			atWordStart = false;
			continue;
		}

		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				if (next === "\n") {
					i++;
					continue;
				}
				current += ch + next;
				i++;
				continue;
			}
			current += ch;
			if (ch === '"') quote = 0;
			continue;
		}

		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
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

		if (parameterQuotes.length) {
			current += ch;
			continue;
		}

		// `#` at a word start outside quotes comments out through (not including) the newline, so trailing comments
		// on a heredoc opener line (`cat <<'EOF' # comment`) still trigger heredoc body consumption at `\n`.
		if (ch === "#" && atWordStart) {
			const lineEnd = command.indexOf("\n", i);
			i = lineEnd === -1 ? command.length : lineEnd - 1;
			continue;
		}

		// Here-string redirection (`<<<`): consume the whole operator as ordinary text so the
		// second `<` is not misread as a `<<` heredoc opener.
		if (ch === "<" && next === "<" && command[i + 2] === "<") {
			current += "<<<";
			atWordStart = false;
			i += 2;
			continue;
		}
		// POSIX heredoc redirection (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.).
		// Keep the operator and delimiter inside `current` so stdin-shell checks (`sh <<'EOF'`) still fail closed.
		if (ch === "<" && next === "<" && command[i + 2] !== "<") {
			const parsed = parseHeredocOperator(command, i);
			if (parsed) {
				current += command.slice(i, parsed.end);
				pendingHeredocs.push(parsed.spec);
				atWordStart = false;
				i = parsed.end - 1;
				continue;
			}
		}

		if (
			ch === ";" ||
			ch === "\n" ||
			(ch === "&" && !isUnescapedAmpersandAfterGreaterThan(command, i)) ||
			(ch === "|" && !isNoclobberRedirectPipe(command, i)) ||
			ch === "(" ||
			ch === ")"
		) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			atWordStart = true;
			if (ch === "\n" && pendingHeredocs.length > 0) {
				let bodyPos = i + 1;
				for (const spec of pendingHeredocs.splice(0)) {
					const consumed = consumeHeredocBody(command, bodyPos, spec);
					if (!spec.quoted) {
						for (const sub of extractUnquotedHeredocSubstitutions(consumed.body)) {
							substitutions.push(sub);
						}
					}
					bodyPos = consumed.end;
				}
				i = bodyPos - 1;
			}
			continue;
		}

		// `{`/`}` are shell reserved words only as standalone tokens or at a word start followed by whitespace/separator.
		// Word-internal braces (`xargs -I{} echo {}`, `find . -exec echo {} \;`, `{a,b}`) stay inside their word.
		if ((ch === "{" || ch === "}") && atWordStart && (next === undefined || /[\s;|&()]/.test(next))) {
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

interface ShellExpansion {
	raw: string;
	offset: number;
}

/** One shell word: its folded text, plus whether an unexpanded `$var`/`$(…)`/backtick was dropped while folding it. */
interface ShellWord {
	text: string;
	expanded: boolean;
	/** True when an expansion touched the command basename itself (not only a directory prefix before `/`, like `$HOME/bin/rg`). */
	basenameExpanded?: boolean;
	/** Raw expansion expressions in source order, with the offset in `text` where each was dropped. */
	expansions?: ShellExpansion[];
	/** True when this word is an actual unquoted output/input redirection operator token. */
	redirectOperator?: boolean;
}

interface ExpandedHeadInfo {
	word: ShellWord;
	fallback: string;
	args: string[];
	rawArgs: readonly ShellWord[];
}

interface CommandHeadProbe {
	expanded: boolean;
	expandedHead?: ExpandedHeadInfo;
	/** A transparent wrapper was skipped before the command head. */
	sawWrapper?: boolean;
	/** Index of the first argument after a `watch` wrapper's options; `watch` hands it to a shell. */
	watchPayloadStart?: number;
}

function tokenizeSegment(segment: string): ShellWord[][] {
	const words: ShellWord[] = [];
	const folded: ShellWord[] = [];
	let cur = "";
	let hasToken = false;
	let unquotedExpansion = false;
	let basenameExpanded = false;
	let quote = 0;
	let expansions: ShellExpansion[] = [];

	const finishWord = () => {
		// `expanded` marks a word whose literal text is shorter than what the shell would run: `alias.z=$(echo stash)` folds to
		// `alias.z=` and would otherwise look like an empty (harmless) value, so the alias parser must treat it as unknown.
		if (hasToken || unquotedExpansion) {
			words.push({
				text: cur,
				expanded: unquotedExpansion,
				basenameExpanded: basenameExpanded || (!hasToken && unquotedExpansion),
				expansions: expansions.length > 0 ? [...expansions] : undefined,
			});
		}
		if (hasToken) folded.push({ text: cur, expanded: false, basenameExpanded: false });
		cur = "";
		hasToken = false;
		unquotedExpansion = false;
		basenameExpanded = false;
		expansions = [];
	};

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			else {
				if (ch === "/" || ch === "\\") basenameExpanded = false;
				cur += ch;
			}
			hasToken = true;
			continue;
		}
		if (quote === 2) {
			if (ch === "$") {
				const end = next === "{" ? braceExpansionEnd(segment, i) : variableReferenceEnd(segment, i);
				if (end >= 0) {
					expansions.push({ raw: segment.slice(i, end + 1), offset: cur.length });
					unquotedExpansion = true;
					basenameExpanded = true;
					i = end;
					continue;
				}
			}
			if (ch === "\\" && next !== undefined) {
				if (next !== "\n") {
					if (next === "/" || next === "\\") basenameExpanded = false;
					cur += next;
				}
				i++;
			} else if (ch === '"') {
				quote = 0;
			} else {
				if (ch === "/" || ch === "\\") basenameExpanded = false;
				cur += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			if (next === "/" || next === "\\") basenameExpanded = false;
			cur += next;
			i++;
			hasToken = true;
			continue;
		}
		// Bash locale strings `$"…"` are ordinary double quotes with a translation layer; drop the `$` and open the quote,
		// so `$"st"ash` merges like `"st"ash` (translations are not evaluated here, matching the other expansion handling).
		if (ch === "$" && next === '"') {
			quote = 2;
			hasToken = true;
			i++;
			continue;
		}
		// Fold fragments (st${x}ash), retaining a standalone expansion as an empty word.
		// Value-taking options consume the slot. At command and flag positions it may disappear.
		if (ch === "$") {
			// Unquoted `${IFS}` / `$IFS` (and simple slice forms like `${IFS%?}` / `${IFS:0:1}`) expands to whitespace and
			// splits words in a real shell (`git${IFS}stash` runs `git stash`), so it is a word separator here instead of
			// folding into the surrounding word. Single-quoted text stays literal (handled in the quote === 1 branch above);
			// double-quoted text does not field-split. `${IFS_CHECK}` / `$IFS_CHECK` are ordinary variables and keep folding.
			const ifsEnd = ifsExpansionEnd(segment, i);
			if (ifsEnd >= 0) {
				finishWord();
				i = ifsEnd;
				continue;
			}
			const end = next === "{" ? braceExpansionEnd(segment, i) : variableReferenceEnd(segment, i);
			if (end >= 0) {
				expansions.push({ raw: segment.slice(i, end + 1), offset: cur.length });
				unquotedExpansion = true;
				basenameExpanded = true;
				i = end;
				continue;
			}
		}
		// ANSI-C quoting `$'…'` is concatenated with the surrounding word, so `sta$'sh'` is the single token `stash`.
		if (ch === "$" && next === "'") {
			const end = findAnsiCQuoteEnd(segment, i + 1);
			if (end < segment.length) {
				const decoded = decodeAnsiCEscapes(segment.slice(i + 2, end));
				if (decoded.includes("/") || decoded.includes("\\")) basenameExpanded = false;
				cur += decoded;
				hasToken = true;
				i = end;
				continue;
			}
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
		// Unquoted `>`/`<` always split words and redirect operators (`git stash>/dev/null`, `bash<<<...`). A leading
		// digit run directly attached to the operator is its file descriptor (`2>/dev/null`); digits after a word
		// (`echo hi2>out`) stay in that word. Quoted or escaped `>` never reaches this branch.
		if (ch === "<" || ch === ">") {
			let opEnd = redirectOperatorEnd(segment, i);
			if (ch === ">" && segment[opEnd + 1] === "|") opEnd += 1;
			let op = "";
			if (hasToken && !unquotedExpansion && /^\d+$/.test(cur)) {
				op = cur;
			} else {
				finishWord();
			}
			op += segment.slice(i, opEnd + 1);
			cur = "";
			hasToken = false;
			unquotedExpansion = false;
			basenameExpanded = false;
			expansions = [];
			words.push({ text: op, expanded: false, basenameExpanded: false, redirectOperator: true });
			folded.push({ text: op, expanded: false, basenameExpanded: false, redirectOperator: true });
			i = opEnd;
			continue;
		}
		if (/\s/.test(ch)) {
			finishWord();
			continue;
		}
		if (ch === "/" || ch === "\\") basenameExpanded = false;
		cur += ch;
		hasToken = true;
	}
	finishWord();
	// An unquoted expansion can disappear altogether, shifting the next word into an option's value slot.
	return words.length === folded.length ? [words] : [words, folded];
}

/** Env options that consume the following token as their value (so the value must not be mistaken for the command head). */
const ENV_OPTS_WITH_VALUE = WRAPPER_OPTS_WITH_VALUE.env!;

/** Returns the payload of `env -S/--split-string <payload>` (also `--split-string=<payload>`) starting at the `env` token. */
function envSplitStringPayload(tokens: string[], envIdx: number): string | undefined {
	for (let j = envIdx + 1; j < tokens.length; j++) {
		const tok = tokens[j]!;
		if (!tok) continue;
		if (tok === "-S" || tok === "--split-string") return tokens[j + 1];
		if (tok.startsWith("--split-string=")) return tok.slice("--split-string=".length);
		if (tok.startsWith("-S") && tok.length > 2) return tok.slice(2);
		if (tok === "--") return undefined;
		if (ENV_OPTS_WITH_VALUE.has(tok)) {
			j++; // skip the option's value (`-u FOO`, `-C DIR`)
			continue;
		}
		if (tok.startsWith("--unset=") || tok.startsWith("--chdir=")) continue;
		if (tok.startsWith("-")) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
		return undefined; // reached the command head without any split-string payload
	}
	return undefined;
}

/** Index of the command head after skipping assignments/keywords/transparent wrappers; `stopAtEnv` keeps `env` as a head. */
function commandHeadIndex(
	tokens: string[],
	stopAtEnv: boolean,
	raw?: readonly ShellWord[],
	probe?: CommandHeadProbe,
): number {
	const wordHasExpandedBasename = (word: ShellWord | undefined): boolean =>
		Boolean(word && (word.basenameExpanded ?? word.expanded));
	const recordExpandedHead = (idx: number): void => {
		if (!probe) return;
		probe.expanded = true;
		if (!probe.expandedHead && raw?.[idx]) {
			probe.expandedHead = {
				word: raw[idx]!,
				fallback: tokens[idx] ?? "",
				args: tokens.slice(idx + 1),
				rawArgs: raw.slice(idx + 1),
			};
		}
	};
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		// Skip leading environment-variable assignments (e.g. `GIT_PAGER=cat git stash`).
		if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			// An unquoted expansion that folded to an empty command-head slot (`$BIN stash`) may be any binary, so
			// the following words must still be checked for dangerous subcommands.
			if (!tok && wordHasExpandedBasename(raw?.[idx])) recordExpandedHead(idx);
			idx++;
			continue;
		}
		// Skip shell keywords (if / then / else / do / !).
		if (tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (stopAtEnv && base === "env") return idx;
		if (TRANSPARENT_WRAPPERS.has(base)) {
			if (probe) probe.sawWrapper = true;
			if (wordHasExpandedBasename(raw?.[idx])) recordExpandedHead(idx);
			idx++;
			// Skip the wrapper command's own options (plus timeout's duration argument).
			while (idx < tokens.length) {
				const opt = tokens[idx]!;
				if (opt === "--") {
					idx++;
					break;
				}
				if (!opt || opt.startsWith("-")) {
					if (!opt && wordHasExpandedBasename(raw?.[idx]) && probe) probe.expanded = true;
					const expandedOpt = Boolean(raw?.[idx]?.expanded && opt && opt.startsWith("-") && !opt.startsWith("--"));
					idx += opt && !expandedOpt ? wrapperOptionInfo(base, opt).span : 1;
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
			if (base === "watch" && probe && probe.watchPayloadStart === undefined) probe.watchPayloadStart = idx;
			continue;
		}
		if (wordHasExpandedBasename(raw?.[idx])) recordExpandedHead(idx);
		break;
	}
	return idx;
}

const EXECUTABLE_GIT_ENV_VARS = new Set([
	"GIT_SSH_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_ASKPASS",
	"GIT_SEQUENCE_EDITOR",
]);
const DYNAMIC_EXECUTABLE_GIT_ENV_VALUE = "\u0000steward-dynamic-executable-git-env";

interface ParsedEnvAssignmentWord {
	name: string;
	value: string;
	dynamic: boolean;
}

/** Parse an assignment token while retaining whether its raw shell word contained an expansion. */
function parseEnvAssignmentWord(
	word: ShellWord | undefined,
	fallback: string,
): ParsedEnvAssignmentWord | undefined {
	const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(fallback);
	if (!match) return undefined;
	return {
		name: match[1]!,
		value: match[2]!,
		dynamic: Boolean(word?.expanded || (word?.expansions?.length ?? 0) > 0),
	};
}

function recordExecutableGitEnv(env: Map<string, string>, assignment: ParsedEnvAssignmentWord): void {
	if (!EXECUTABLE_GIT_ENV_VARS.has(assignment.name)) return;
	env.set(assignment.name, assignment.dynamic ? DYNAMIC_EXECUTABLE_GIT_ENV_VALUE : assignment.value);
}

function seedExecutableGitEnv(initial?: ReadonlyMap<string, string>): Map<string, string> {
	const env = new Map<string, string>();
	if (!initial) return env;
	for (const name of EXECUTABLE_GIT_ENV_VARS) {
		const value = initial.get(name);
		if (value !== undefined) env.set(name, value);
	}
	return env;
}

/** Whether an `env` option clears the inherited environment before applying assignments. */
function envIgnoresInheritedEnvironment(opt: string): boolean {
	if (opt === "--ignore-environment") return true;
	if (!opt.startsWith("-") || opt.startsWith("--") || opt === "-") return false;
	for (let pos = 1; pos < opt.length; pos++) {
		const ch = opt[pos]!;
		if (ch === "i") return true;
		if (ch === "u" || ch === "C" || ch === "a") return false;
	}
	return false;
}

/** Parse `env -u`/`--unset`/attached unset options; returns the consumed name and span. */
function envUnsetOption(
	tokens: string[],
	raw: readonly ShellWord[] | undefined,
	idx: number,
): { name?: string; dynamic: boolean; span: number } | undefined {
	const opt = tokens[idx]!;
	if (!opt.startsWith("-") || opt === "-" || opt === "--") return undefined;
	if (opt === "-u" || opt === "--unset") {
		const nameWord = raw?.[idx + 1];
		return {
			name: tokens[idx + 1],
			dynamic: Boolean(nameWord?.expanded || (nameWord?.expansions?.length ?? 0) > 0),
			span: 2,
		};
	}
	if (opt.startsWith("--unset=")) {
		const optWord = raw?.[idx];
		return {
			name: opt.slice("--unset=".length),
			dynamic: Boolean(optWord?.expanded || (optWord?.expansions?.length ?? 0) > 0),
			span: 1,
		};
	}
	if (opt.startsWith("--")) return undefined;
	for (let pos = 1; pos < opt.length; pos++) {
		const ch = opt[pos]!;
		if (ch === "u") {
			const attached = opt.slice(pos + 1);
			if (attached.length > 0) {
				const optWord = raw?.[idx];
				return {
					name: attached,
					dynamic: Boolean(optWord?.expanded || (optWord?.expansions?.length ?? 0) > 0),
					span: 1,
				};
			}
			const nameWord = raw?.[idx + 1];
			return {
				name: tokens[idx + 1],
				dynamic: Boolean(nameWord?.expanded || (nameWord?.expansions?.length ?? 0) > 0),
				span: 2,
			};
		}
		if (ch === "C" || ch === "a") break;
	}
	return undefined;
}

/**
 * Collect the environment assignments placed before the command head (`FOO=1 git …`, `env FOO=1 git …`).
 * The guard itself only sees its own environment, so a command can redirect git's config discovery
 * (`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e … git e`, `env GIT_CONFIG_GLOBAL=… git q`) without
 * the guard noticing unless the prefix is parsed here. Executable `GIT_*` values also carry shell
 * expansion information so dynamic values fail closed rather than collapsing to a harmless-looking string.
 */
function commandPrefixEnv(
	tokens: string[],
	raw?: readonly ShellWord[],
	inheritedExecutableEnv?: ReadonlyMap<string, string>,
): Map<string, string> | undefined {
	const env = seedExecutableGitEnv(inheritedExecutableEnv);
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		const assign = parseEnvAssignmentWord(raw?.[idx], tok);
		if (assign) {
			if (EXECUTABLE_GIT_ENV_VARS.has(assign.name)) recordExecutableGitEnv(env, assign);
			else env.set(assign.name, assign.value);
			idx++;
			continue;
		}
		if (!tok || tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (!TRANSPARENT_WRAPPERS.has(base)) break;
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx]!;
			if (opt === "--") {
				idx++;
				break;
			}
			if (base === "env") {
				if (envIgnoresInheritedEnvironment(opt)) {
					for (const name of EXECUTABLE_GIT_ENV_VARS) env.delete(name);
				}
				const unset = envUnsetOption(tokens, raw, idx);
				if (unset) {
					if (!unset.dynamic && unset.name !== undefined && EXECUTABLE_GIT_ENV_VARS.has(unset.name)) {
						env.delete(unset.name);
					}
					idx += unset.span;
					continue;
				}
			}
			if (!opt || opt.startsWith("-")) {
				idx += opt ? wrapperOptionInfo(base, opt).span : 1;
				continue;
			}
			const inner = parseEnvAssignmentWord(raw?.[idx], opt);
			if (base === "env" && inner) {
				if (EXECUTABLE_GIT_ENV_VARS.has(inner.name)) recordExecutableGitEnv(env, inner);
				else env.set(inner.name, inner.value);
				idx++;
				continue;
			}
			if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
				idx++;
				continue;
			}
			break;
		}
	}
	return env.size > 0 ? env : undefined;
}

/** Merge a wrapper's environment override into the outer prefix environment (inner assignments win). */
function mergePrefixEnv(
	outer: Map<string, string> | undefined,
	inner: Map<string, string> | undefined,
): Map<string, string> | undefined {
	if (!inner) return outer;
	if (!outer) return inner;
	return new Map([...outer, ...inner]);
}

function unwrapCommandTokens(
	tokens: string[],
	raw?: readonly ShellWord[],
	probe?: CommandHeadProbe,
): { cmd: string; rest: string[]; headIndex: number } | undefined {
	const idx = commandHeadIndex(tokens, false, raw, probe);
	if (idx >= tokens.length) return undefined;
	return { cmd: commandBasename(tokens[idx]!), rest: tokens.slice(idx + 1), headIndex: idx };
}

/** Join tokenized words back into shell text while preserving folded-expansion markers (`$BIN stash` inside find -exec). */
function joinShellWords(words: readonly ShellWord[]): string {
	return words
		.map((word) => {
			const quoted = `'${word.text.replace(/'/g, "'\\''")}'`;
			if (word.basenameExpanded) return `${quoted}$__STEWARD_EXPANDED__`;
			if (word.expanded) return `$__STEWARD_EXPANDED__${quoted}`;
			return quoted;
		})
		.join(" ");
}

/** Sentinel cwd: a `cd` target the guard cannot statically resolve (shell expansion), so alias sources are unknown. */
const CWD_UNKNOWN = "\u0000unknown-cwd";

interface ShellVarContext {
	vars: ReadonlyMap<string, string>;
	substitutions: readonly string[];
}

interface ShellInspectState {
	cwd: string | undefined;
	dirStack: string[];
	vars: Map<string, string>;
	executableGitEnv: Map<string, string>;
}

const UNRESOLVED_PATH = "/__steward_unresolved_path__";

function resolveExpansionValue(raw: string, ctx: ShellVarContext): string | undefined {
	const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(raw);
	if (sub) {
		const inner = ctx.substitutions[Number(sub[1])];
		if (inner === undefined) return undefined;
		// `TMP=$(mktemp)` is a common legitimate scratch-file pattern; resolve it to an out-of-repo temp path.
		if (/^\s*mktemp(?:\s+(?:-{1,2}[A-Za-z0-9_=-]+))*\s*$/.test(inner)) return "/tmp/__steward_mktemp__";
		return undefined;
	}
	const variable = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(raw);
	if (variable) {
		const name = variable[1] ?? variable[2]!;
		return ctx.vars.get(name);
	}
	return undefined;
}

function resolveShellWord(word: ShellWord | undefined, ctx: ShellVarContext | undefined): string | undefined {
	if (!word) return undefined;
	if (!word.expanded) return word.text;
	if (!ctx || !word.expansions || word.expansions.length === 0) return undefined;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
		out += word.text.slice(pos, expansion.offset);
		const value = resolveExpansionValue(expansion.raw, ctx);
		if (value === undefined) return undefined;
		out += value;
		pos = expansion.offset;
	}
	out += word.text.slice(pos);
	return out;
}

function resolveWordText(word: ShellWord | undefined, fallback: string, ctx: ShellVarContext | undefined): string | undefined {
	if (!word?.expanded) return fallback;
	return resolveShellWord(word, ctx);
}

/** Like `resolveWordText`, but statically evaluates simple echo/printf command substitutions for `eval` payloads. */
function resolveEvalWordText(
	word: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
): string | undefined {
	if (!word?.expanded) return fallback;
	if (!ctx || !word.expansions || word.expansions.length === 0) return undefined;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
		out += word.text.slice(pos, expansion.offset);
		pos = expansion.offset;
		const value = resolveExpansionValue(expansion.raw, ctx);
		if (value !== undefined) {
			out += value;
			continue;
		}
		const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
		if (!sub) return undefined;
		const inner = ctx.substitutions[Number(sub[1])];
		const inferred = inner !== undefined ? inferSimpleCommandSubstitutionOutput(inner) : undefined;
		if (inferred === undefined) return undefined;
		out += inferred;
	}
	out += word.text.slice(pos);
	return out;
}

/** Rejoin a nested shell payload, restoring folded expansions so the recursive tokenizer sees their real source text. */
function nestedShellPayload(tokens: string[], words: readonly ShellWord[], start: number): string {
	return tokens
		.slice(start)
		.map((token, offset) => {
			const word = words[start + offset];
			return word?.expanded ? restoreShellWordExpansions(word, token) : token;
		})
		.join(" ");
}

/** Restore raw expansion markers (`${__STEWARD_SUB_N__}` / `$VAR`) so a nested payload can be inspected again. */
function restoreShellWordExpansions(word: ShellWord | undefined, fallback: string): string {
	if (!word?.expanded || !word.expansions || word.expansions.length === 0) return fallback;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return fallback;
		out += word.text.slice(pos, expansion.offset) + expansion.raw;
		pos = expansion.offset;
	}
	out += word.text.slice(pos);
	return out;
}

/** Decode shell-style backslash escapes for static echo/printf output inference. */
function decodeShellEscapes(input: string, octalMode: "echo" | "printf", stopOnC: boolean): string {
	let out = "";
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (ch !== "\\" || i + 1 >= input.length) {
			out += ch;
			continue;
		}
		const next = input[i + 1]!;
		i++;
		switch (next) {
			case "a":
				out += "\x07";
				break;
			case "b":
				out += "\b";
				break;
			case "c":
				if (stopOnC) return out;
				out += "\\c";
				break;
			case "e":
			case "E":
				out += "\x1b";
				break;
			case "f":
				out += "\f";
				break;
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "\t";
				break;
			case "v":
				out += "\v";
				break;
			case "\\":
				out += "\\";
				break;
			case "x": {
				let hex = "";
				while (hex.length < 2 && i + 1 < input.length && /[0-9a-fA-F]/.test(input[i + 1]!)) {
					i++;
					hex += input[i]!;
				}
				out += hex.length > 0 ? String.fromCharCode(Number.parseInt(hex, 16)) : "\\x";
				break;
			}
			case "u":
			case "U": {
				const maxDigits = next === "u" ? 4 : 8;
				let hex = "";
				while (hex.length < maxDigits && i + 1 < input.length && /[0-9a-fA-F]/.test(input[i + 1]!)) {
					i++;
					hex += input[i]!;
				}
				if (hex.length === 0) {
					out += `\\${next}`;
				} else {
					const code = Number.parseInt(hex, 16);
					try {
						out += String.fromCodePoint(code);
					} catch {
						out += `\\${next}${hex}`;
					}
				}
				break;
			}
			default: {
				if (/[0-7]/.test(next)) {
					let digits = next;
					const maxDigits = octalMode === "echo" && next === "0" ? 4 : 3;
					while (digits.length < maxDigits && i + 1 < input.length && /[0-7]/.test(input[i + 1]!)) {
						i++;
						digits += input[i]!;
					}
					out += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
				} else {
					out += `\\${next}`;
				}
			}
		}
	}
	return out;
}

function shellQuoteForInference(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function padPrintfValue(value: string, width: number | undefined, left: boolean, zero: boolean): string {
	if (width === undefined || width <= value.length) return value;
	const padding = (zero && !left ? "0" : " ").repeat(width - value.length);
	return left ? value + " ".repeat(width - value.length) : padding + value;
}

/** Format a static bash `printf` invocation; unknown conversions keep the argument text so downstream checks stay conservative. */
function formatPrintfOutput(format: string, args: readonly string[]): string {
	const decodedFormat = decodeShellEscapes(format, "printf", false);
	let output = "";
	let argIndex = 0;
	let cycles = 0;
	do {
		const startArgIndex = argIndex;
		let cycleOutput = "";
		let i = 0;
		const nextArg = (): string => {
			if (argIndex < args.length) return args[argIndex++]!;
			argIndex++;
			return "";
		};
		while (i < decodedFormat.length) {
			const ch = decodedFormat[i]!;
			if (ch !== "%") {
				cycleOutput += ch;
				i++;
				continue;
			}
			if (decodedFormat[i + 1] === "%") {
				cycleOutput += "%";
				i += 2;
				continue;
			}
			i++;
			let flags = "";
			while (i < decodedFormat.length && "-+ #0'".includes(decodedFormat[i]!)) {
				flags += decodedFormat[i]!;
				i++;
			}
			let width: number | undefined;
			if (decodedFormat[i] === "*") {
				width = Math.trunc(Number(nextArg()) || 0);
				i++;
			} else {
				let digits = "";
				while (i < decodedFormat.length && /[0-9]/.test(decodedFormat[i]!)) {
					digits += decodedFormat[i]!;
					i++;
				}
				if (digits) width = Number(digits);
			}
			let precision: number | undefined;
			if (decodedFormat[i] === ".") {
				i++;
				if (decodedFormat[i] === "*") {
					precision = Math.trunc(Number(nextArg()) || 0);
					i++;
				} else {
					let digits = "";
					while (i < decodedFormat.length && /[0-9]/.test(decodedFormat[i]!)) {
						digits += decodedFormat[i]!;
						i++;
					}
					precision = digits ? Number(digits) : 0;
				}
			}
			while (i < decodedFormat.length && "hlLjzt".includes(decodedFormat[i]!)) i++;
			const spec = decodedFormat[i];
			if (spec === undefined) {
				cycleOutput += `%${flags}`;
				break;
			}
			i++;
			const rawArg = nextArg();
			let value = rawArg;
			switch (spec) {
				case "s":
					if (precision !== undefined) value = value.slice(0, precision);
					break;
				case "b":
					value = decodeShellEscapes(rawArg, "echo", true);
					break;
				case "q":
					value = shellQuoteForInference(rawArg);
					break;
				case "c":
					value = rawArg.slice(0, 1);
					break;
				case "d":
				case "i": {
					const n = Number.parseFloat(rawArg);
					value = String(Number.isFinite(n) ? Math.trunc(n) : 0);
					break;
				}
				case "u": {
					const n = Number.parseFloat(rawArg);
					value = String(Number.isFinite(n) ? Math.trunc(n) >>> 0 : 0);
					break;
				}
				case "o": {
					const n = Number.parseFloat(rawArg);
					value = (Number.isFinite(n) ? Math.trunc(n) : 0).toString(8);
					break;
				}
				case "x":
				case "X": {
					const n = Number.parseFloat(rawArg);
					const hex = (Number.isFinite(n) ? Math.trunc(n) : 0).toString(16);
					value = spec === "X" ? hex.toUpperCase() : hex;
					break;
				}
				case "f":
				case "F":
				case "e":
				case "E":
				case "g":
				case "G":
				case "a":
				case "A": {
					const n = Number.parseFloat(rawArg);
					const num = Number.isFinite(n) ? n : 0;
					value = spec === "f" || spec === "F" ? num.toFixed(precision ?? 6) : String(num);
					break;
				}
				default:
					value = rawArg;
					break;
			}
			const zero = flags.includes("0") && spec !== "s" && spec !== "b" && spec !== "q";
			cycleOutput += padPrintfValue(value, width, flags.includes("-"), zero);
		}
		output += cycleOutput;
		cycles++;
		if (argIndex === startArgIndex && argIndex < args.length) break;
	} while (argIndex < args.length && cycles < 16);
	return output;
}

/** Infer output for a simple static command substitution (`echo`/`printf`) inside `eval`. */
function inferSimpleCommandSubstitutionOutput(command: string, depth = 0): string | undefined {
	if (depth > 3) return undefined;
	const { segments, substitutions } = splitShellSegments(command);
	if (segments.length !== 1) return undefined;
	const variants = tokenizeSegment(segments[0]!);
	if (variants.length === 0) return undefined;
	const rawWords = variants[0] ?? [];
	if (rawWords.length === 0) return undefined;
	const words: string[] = [];
	for (const word of rawWords) {
		if (!word.expanded) {
			words.push(word.text);
			continue;
		}
		if (!word.expansions || word.expansions.length === 0) return undefined;
		let out = "";
		let pos = 0;
		for (const expansion of word.expansions) {
			if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
			out += word.text.slice(pos, expansion.offset);
			pos = expansion.offset;
			const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
			if (!sub) return undefined;
			const inner = substitutions[Number(sub[1])];
			const inferred = inner !== undefined ? inferSimpleCommandSubstitutionOutput(inner, depth + 1) : undefined;
			if (inferred === undefined) return undefined;
			out += inferred;
		}
		out += word.text.slice(pos);
		words.push(out);
	}
	const head = commandBasename(words[0]!);
	if (head === "echo") {
		const args = words.slice(1);
		let noNewline = false;
		let interpretEscapes = false;
		while (args.length > 0 && /^-[neE]+$/.test(args[0]!)) {
			const flags = args.shift()!;
			for (const flag of flags.slice(1)) {
				if (flag === "n") noNewline = true;
				else if (flag === "e") interpretEscapes = true;
				else if (flag === "E") interpretEscapes = false;
			}
		}
		const text = args
			.map((arg) => (interpretEscapes ? decodeShellEscapes(arg, "echo", true) : arg))
			.join(" ");
		return noNewline ? text : `${text}\n`;
	}
	if (head === "printf") {
		let idx = 1;
		if (words[idx] === "--") idx++;
		if (words[idx] === "-v" || words[idx]?.startsWith("-v")) return "";
		const format = words[idx];
		if (format === undefined) return undefined;
		return formatPrintfOutput(format, words.slice(idx + 1));
	}
	return undefined;
}

/** True when a shell segment's command head is entirely produced at run time (unknown binary). */
function hasOpaqueDynamicShellHead(command: string): boolean {
	const { segments } = splitShellSegments(command);
	for (const segment of segments) {
		for (const rawWords of tokenizeSegment(segment)) {
			const tokens = rawWords.map((word) => word.text);
			if (tokens.length === 0) continue;
			const probe: { expanded: boolean } = { expanded: false };
			if (!unwrapCommandTokens(tokens, rawWords, probe) && probe.expanded) return true;
		}
	}
	return false;
}

/** Track executable `GIT_*` env mutations that persist across shell segments. */
function applyExecutableGitEnvSegment(words: readonly ShellWord[], env: Map<string, string>): void {
	if (words.length === 0) return;
	let start = 0;
	while (start < words.length) {
		const text = words[start]!.text;
		if (text === "!" || text === "if" || text === "then" || text === "do" || text === "else" || text === "elif") {
			start++;
			continue;
		}
		break;
	}
	if (start >= words.length) return;

	const assignments: ParsedEnvAssignmentWord[] = [];
	let allAssignments = true;
	for (let i = start; i < words.length; i++) {
		const assignment = parseEnvAssignmentWord(words[i], words[i]!.text);
		if (!assignment) {
			allAssignments = false;
			break;
		}
		assignments.push(assignment);
	}
	if (allAssignments && assignments.length > 0) {
		for (const assignment of assignments) recordExecutableGitEnv(env, assignment);
		return;
	}

	const head = commandBasename(words[start]!.text);
	if (head === "export" || head === "declare" || head === "typeset" || head === "local") {
		for (let i = start + 1; i < words.length; i++) {
			const word = words[i]!;
			if (word.text === "--" || (word.text.startsWith("-") && word.text.length > 1)) continue;
			const assignment = parseEnvAssignmentWord(word, word.text);
			if (assignment) recordExecutableGitEnv(env, assignment);
		}
		return;
	}

	if (head === "unset") {
		const args = words.slice(start + 1);
		// `unset -f` targets functions only; leave exported variables untouched.
		if (args.some((word) => word.text.startsWith("-") && !word.text.startsWith("--") && word.text.slice(1).includes("f"))) {
			return;
		}
		for (const word of args) {
			if (word.text === "--" || (word.text.startsWith("-") && word.text.length > 1)) continue;
			// A dynamically named unset cannot be proven to target the tracked variable, so keep the entry.
			if (word.expanded || (word.expansions?.length ?? 0) > 0) continue;
			if (EXECUTABLE_GIT_ENV_VARS.has(word.text)) env.delete(word.text);
		}
	}
}

/** Record simple `X=...` shell assignments so later segments can resolve `$X` paths. */
function updateShellVarsFromSegment(words: readonly ShellWord[], vars: Map<string, string>, substitutions: readonly string[]): void {
	if (words.length === 0) return;
	let start = 0;
	const first = words[0]!.text;
	if (first === "export" || first === "declare" || first === "local" || first === "typeset") start = 1;
	if (start >= words.length) return;
	for (let i = start; i < words.length; i++) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!.text)) return;
	}
	const ctx: ShellVarContext = { vars, substitutions };
	for (let i = start; i < words.length; i++) {
		const word = words[i]!;
		const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word.text);
		if (!match) continue;
		const value = resolveShellWord(word, ctx);
		if (value === undefined) vars.delete(match[1]!);
		else vars.set(match[1]!, value.slice(match[0].length));
	}
}

/** Expand POSIX positional parameters in a nested `sh -c` payload, respecting the payload's own quoting. */
function expandShellPositionals(command: string, positionalArgs: readonly (string | undefined)[]): string {
	let out = "";
	let quote = 0;
	const unresolved = "$__STEWARD_UNRESOLVED__";
	const positional = (n: number): string => {
		if (n >= positionalArgs.length) return "";
		return positionalArgs[n] ?? unresolved;
	};
	const allPositionals = (): string =>
		positionalArgs
			.slice(1)
			.map((value) => value ?? unresolved)
			.join(" ");
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (quote === 1) {
			out += ch;
			if (ch === "'") quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			out += ch + next;
			i++;
			continue;
		}
		if (ch === "'" && quote !== 2) {
			quote = 1;
			out += ch;
			continue;
		}
		if (ch === '"') {
			quote = quote === 2 ? 0 : 2;
			out += ch;
			continue;
		}
		if (ch === "$") {
			let replacement: string | undefined;
			let consumed = 0;
			if (next !== undefined && /[0-9]/.test(next)) {
				replacement = positional(Number(next));
				consumed = 1;
			} else if (next === "@" || next === "*") {
				replacement = allPositionals();
				consumed = 1;
			} else if (next === "#") {
				replacement = String(Math.max(0, positionalArgs.length - 1));
				consumed = 1;
			} else if (next === "{") {
				const end = command.indexOf("}", i + 2);
				if (end >= 0) {
					const inner = command.slice(i + 2, end);
					if (/^[0-9]+$/.test(inner)) {
						replacement = positional(Number(inner));
						consumed = end - i;
					} else if (inner === "@" || inner === "*") {
						replacement = allPositionals();
						consumed = end - i;
					} else if (inner === "#") {
						replacement = String(Math.max(0, positionalArgs.length - 1));
						consumed = end - i;
					}
				}
			}
			if (replacement !== undefined) {
				out += replacement;
				i += consumed;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

function resolveCdTarget(
	cmd: "cd" | "pushd",
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext,
): string | undefined {
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] ?? "";
		if (!endOpts) {
			if (arg === "--") {
				endOpts = true;
				continue;
			}
			if (arg === "-L" || arg === "-P" || arg === "-e") continue;
			if (arg.startsWith("-") || (cmd === "pushd" && /^\+\d+$/.test(arg))) return undefined;
		}
		const resolved = resolveWordText(raw?.[i], arg, ctx);
		if (resolved === undefined || !resolved.trim()) return undefined;
		return resolved;
	}
	return undefined;
}

function inspectShellCommand(
	command: string,
	depth: number,
	matcher: (
		cmd: string,
		rest: string[],
		env: Map<string, string> | undefined,
		cwd: string | undefined,
		raw?: readonly ShellWord[],
		segment?: string,
		headExpanded?: boolean,
		ctx?: ShellVarContext,
		expandedHead?: ExpandedHeadInfo,
	) => boolean,
	baseCwd?: string,
	sharedState?: ShellInspectState,
	strictXargs = false,
	initialExecutableEnv?: ReadonlyMap<string, string>,
): boolean {
	if (!command || depth > 4) return false;
	const { segments, substitutions } = splitShellSegments(command);
	const shellState: ShellInspectState = sharedState ?? {
		cwd: baseCwd,
		dirStack: [],
		vars: new Map<string, string>(),
		executableGitEnv: seedExecutableGitEnv(initialExecutableEnv),
	};
	const shellVars = shellState.vars;
	const dirStack = shellState.dirStack;
	let cwd = shellState.cwd;
	const handledSubstitutions = new Set<number>();
	for (const segment of segments) {
		const variants = tokenizeSegment(segment);
		updateShellVarsFromSegment(variants[0] ?? [], shellVars, substitutions);
		applyExecutableGitEnvSegment(variants[0] ?? [], shellState.executableGitEnv);
		for (const rawWords of variants) {
			const words = rawWords;
			const tokens = words.map((word) => word.text);
			if (tokens.length === 0) continue;
			// `printf stash | xargs git` appends stdin words to the command line, so a guarded head without `-a` is unknown.
			if (xargsStdinUnknown(tokens, strictXargs)) return true;
			const commandCtx: ShellVarContext = { vars: shellVars, substitutions };
			const commandCwd = resolveWrapperChdirCwd(tokens, words, cwd, commandCtx);
			const commandEnv = commandPrefixEnv(tokens, words, shellState.executableGitEnv);
			// `env -S 'git stash'` / `env --split-string='pnpm install'` re-splits its payload into a command; inspect it recursively.
			// Only an `env` in command-head position (after sudo/command/timeout wrappers) counts: `echo env -S '…'` is just text.
			const headIdx = commandHeadIndex(tokens, true, words);
			if (headIdx < tokens.length && commandBasename(tokens[headIdx]!) === "env") {
				const splitPayload = envSplitStringPayload(tokens, headIdx);
				if (splitPayload !== undefined && depth < 4 && inspectShellCommand(splitPayload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv)) return true;
			}
			const headProbe: CommandHeadProbe = { expanded: false };
			const unwrapped = unwrapCommandTokens(tokens, words, headProbe);
			if (!unwrapped) continue;
			const { cmd, rest, headIndex } = unwrapped;
			// `rest` is a suffix of `tokens`, so the same offset recovers each word's expansion mark.
			const raw = words.slice(words.length - rest.length);

			// `watch [options] <command...>` joins the remaining words and runs them through a shell, so the whole payload
			// is shell text: never basename-truncate it (`watch 'rm -f /repo/src/a.ts'` would collapse to `a.ts`).
			if (headProbe.watchPayloadStart !== undefined) {
				if (depth < 4) {
					const payload = nestedShellPayload(tokens, words, headProbe.watchPayloadStart);
					if (payload && inspectShellCommand(payload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv)) return true;
				}
				continue;
			}
			// A wrapper payload containing whitespace is also shell text (or a quoted command line); recursing keeps its
			// full path/subcommand instead of feeding the whole string to `commandBasename`.
			if (headProbe.sawWrapper && /\s/.test(tokens[headIndex] ?? "")) {
				if (depth < 4) {
					const payload = nestedShellPayload(tokens, words, headIndex);
					if (payload && inspectShellCommand(payload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv)) return true;
				}
				continue;
			}

			// A leading `cd <dir>` moves the rest of the command: alias lookup has to follow it (`cd B && git q`).
			// Resolve static shell assignments (`DIR=/repo; cd "$DIR"`) so foreign paths stay trackable; anything else
			// (unresolved variables, globs, command substitutions, `cd -`, bare `popd`) is tracked as unknown and fails closed.
			if (cmd === "popd") {
				cwd = rest.length === 0 && dirStack.length > 0 ? dirStack.pop()! : CWD_UNKNOWN;
				continue;
			}
			if (cmd === "cd" || cmd === "pushd") {
				const target = resolveCdTarget(cmd, rest, raw, { vars: shellVars, substitutions });
				let nextCwd = CWD_UNKNOWN;
				if (
					target !== undefined &&
					!target.startsWith("~") &&
					!/[$`*?]/.test(target) &&
					!target.includes("[")
				) {
					if (isAbsolute(target)) nextCwd = target;
					else if (cwd !== undefined && cwd !== CWD_UNKNOWN) nextCwd = resolve(cwd, target);
				}
				if (cmd === "pushd") dirStack.push(cwd ?? CWD_UNKNOWN);
				cwd = nextCwd;
				continue;
			}
			if (cmd === "eval" && depth < 4) {
				const ctx: ShellVarContext = { vars: shellVars, substitutions };
				let unresolved = false;
				const parts: string[] = [];
				for (let i = 0; i < rest.length; i++) {
					const word = raw?.[i];
					for (const expansion of word?.expansions ?? []) {
						const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
						if (!sub) continue;
						const idx = Number(sub[1]);
						if (handledSubstitutions.has(idx)) continue;
						handledSubstitutions.add(idx);
						const inner = substitutions[idx];
						if (inner !== undefined && inspectShellCommand(inner, depth + 1, matcher, cwd, undefined, strictXargs)) return true;
					}
					const resolved = resolveEvalWordText(word, rest[i] ?? "", ctx);
					if (resolved === undefined) {
						unresolved = true;
						parts.push(rest[i] ?? "");
					} else {
						parts.push(resolved);
					}
				}
				const payload = parts.join(" ");
				shellState.cwd = unresolved ? CWD_UNKNOWN : cwd;
				if (inspectShellCommand(payload, depth + 1, matcher, shellState.cwd, shellState, strictXargs)) return true;
				if (unresolved) shellState.cwd = CWD_UNKNOWN;
				cwd = shellState.cwd;
				continue;
			}
			// Recursively check `bash -c "..."` / `sh -lc '...'` / `pwsh -Command "..."`.
			if (SHELL_BINARIES.has(cmd) && depth < 4) {
				const parsed = parseShellArgs(rest, cmd);
				// `pwsh -EncodedCommand` (and its abbreviations) carries an opaque payload; fail closed.
				if (parsed.encodedCommand) return true;
				if (parsed.commandString) {
					const { word: payload } = parsed.commandString;
					// Restore folded expansion markers so the nested payload keeps its real quoting/argument shape instead of
					// treating every `$(date)` / `$(pwd)` in an argument as an opaque command. Only a genuinely unknown command
					// head (or a payload/body that matches the active guard) fails closed.
					let payloadText = payload;
					if (parsed.commandParts) {
						payloadText = parsed.commandParts
							.map((part) => {
								const word = raw?.[part.index];
								return word && word.text === part.word ? restoreShellWordExpansions(word, part.word) : part.word;
							})
							.join(" ");
					} else {
						const payloadWord = raw?.[parsed.commandString.index];
						payloadText = restoreShellWordExpansions(payloadWord, payload);
						const positionalArgs = parsed.commandArgs.map((arg) =>
							resolveWordText(raw?.[arg.index], arg.word, { vars: shellVars, substitutions }),
						);
						payloadText = expandShellPositionals(payloadText, positionalArgs);
					}
					if (hasOpaqueDynamicShellHead(payloadText)) return true;
					if (inspectShellCommand(payloadText, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv)) return true;
				}
				// No `-c` and no script operand: the shell reads its payload from a source the guard cannot see. Script operands
				// are skipped past redirection targets (`bash < f` redirects stdin, it does not hand over a script), and a stdin
				// device (`bash /dev/stdin <<< …`, `sh /dev/fd/0`) is the same as no operand at all.
				// `bash -s` / `printf 'git stash' | sh` / `bash < f` / `bash /dev/stdin`: stdin carries the payload, which is exactly
				// the text the guard cannot read. A bare `bash` (no pipe, no redirect, no `-s`, no stdin device) inherits the caller's
				// terminal instead, so it stays readable as "no payload handed over".
				const pipedIn = /[|<>]/.test(command);
				if (!parsed.sawCommandFlag && !parsed.scriptOperand && (parsed.stdinSource || parsed.stdinMode || pipedIn)) {
					return true;
				}
				continue;
			}
			// `find -exec/-execdir/-ok/-okdir <cmd> … \;|+`: inspect the nested command line with the same matcher.
			if (cmd === "find" && depth < 4) {
				for (let i = 0; i < rest.length; i++) {
					const arg = rest[i]!;
					if (arg !== "-exec" && arg !== "-execdir" && arg !== "-ok" && arg !== "-okdir") continue;
					let end = i + 1;
					while (
						end < rest.length &&
						rest[end] !== ";" &&
						!(rest[end] === "+" && rest[end - 1] === "{}")
					) {
						end++;
					}
					const payloadRaw = raw.slice(i + 1, end);
					if (payloadRaw.length > 0) {
						const payload = joinShellWords(payloadRaw);
						if (inspectShellCommand(payload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv)) return true;
					}
					i = end;
				}
			}
			if (matcher(cmd, rest, commandEnv, commandCwd, raw, segment, headProbe.expanded, commandCtx, headProbe.expandedHead)) {
				return true;
			}
		}
	}
	for (let i = 0; i < substitutions.length; i++) {
		if (handledSubstitutions.has(i)) continue;
		if (inspectShellCommand(substitutions[i]!, depth + 1, matcher, cwd, undefined, strictXargs, shellState.executableGitEnv)) return true;
	}
	shellState.cwd = cwd;
	return false;
}

/**
 * R1: a head the guard knows nothing about may run the command sitting in its argument list
 * (`flock /tmp/l git stash`, `setsid git stash`, `chrt -f 1 git stash`, `taskset -c 0 git stash`, `script -qc 'git stash' /dev/null`).
 *
 * Instead of growing `TRANSPARENT_WRAPPERS` one program at a time (each new launcher on the system is a new bypass), every head
 * that is neither guarded nor passive is treated as a possible launcher: each word start of its arguments is re-tested as a
 * command, and an argument that looks like shell text (a quoted word with whitespace in it, `script -qc 'git stash'`) is parsed
 * recursively with the normal shell rules. The precise wrapper table above stays as a fast path for known programs.
 *
 * Out of scope (documented, not a boundary): L2, a command assembled inside a string at run time — `python -c …`,
 * `make`, `package.json` scripts, `ssh host '…'` fed by variables. No static word analysis can see those, so merge-time
 * invariants (a saved main-worktree snapshot and a stash-count check) are the real backstop.
 */
type LauncherDetect = (
	cmd: string,
	rest: string[],
	raw?: readonly ShellWord[],
	env?: Map<string, string>,
	cwd?: string,
	segment?: string,
	headExpanded?: boolean,
) => boolean;

function scanLauncherWordStarts(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	cwd: string | undefined,
	depth: number,
	detect: LauncherDetect,
	strictXargs = false,
): boolean {
	// A quoted payload handed to a launcher as a shell command (`npx -c 'git stash'`) is text, not a command word.
	const asShellCommand = (text: string): boolean =>
		depth < 4 &&
		inspectShellCommand(text, depth + 1, (c, r, e, w, rr, seg, he) => detect(c, r, rr, e, w, seg, he), cwd, undefined, strictXargs);
	const launcherPayload = launcherShellPayload(cmd, rest);
	if (launcherPayload !== undefined && asShellCommand(launcherPayload)) return true;
	// Everything after `--` is the command line the launcher runs (`npm exec -- git stash`), tokens included.
	const trailing = launcherTrailingTokens(cmd, rest);
	if (trailing && trailing.length > 0) {
		if (detect(commandBasename(trailing[0]!), trailing.slice(1))) return true;
		if (asShellCommand(trailing.join(" "))) return true;
	}
	if (isKnownCommandHead(cmd)) return false;
	// `watch 'git stash'` folds the quoted command into the head itself, so the head can be a whole command line.
	if (/\s/.test(cmd) && asShellCommand(cmd)) return true;
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		if (!word) continue;
		if (detect(commandBasename(word), rest.slice(i + 1), raw?.slice(i + 1))) return true;
		// A separate word carrying whitespace was quoted (`setsid 'git stash'`, `script -qc 'git stash' /dev/null`).
		if (/\s/.test(word) && asShellCommand(word)) return true;
	}
	return false;
}

/**
 * `npx -c "…"` / `--call "…"` hands a shell command to the launcher instead of naming a binary, so the payload runs through
 * a real shell (`npx -c 'git stash'` stashes). Return the payload text so the caller can inspect it as shell input.
 */
/** Options table of a package manager, used to find its subcommand (`npm exec …`). */
function managerOptsOf(cmd: string): ReadonlySet<string> | undefined {
	if (PNPM_BINARIES.has(cmd)) return PNPM_OPTS_WITH_VALUE;
	if (NPM_BINARIES.has(cmd)) return NPM_OPTS_WITH_VALUE;
	if (YARN_BINARIES.has(cmd)) return YARN_OPTS_WITH_VALUE;
	if (BUN_BINARIES.has(cmd)) return BUN_OPTS_WITH_VALUE;
	return undefined;
}

/**
 * Arguments handed to a launching subcommand (`npm exec`/`dlx`/`x`), or undefined when the command is not launching anything.
 * (`yarn dlx` runs a package binary, `pnpm exec` runs a local one — both take the rest of the line as the target command.)
 */
function launchRestOf(cmd: string, rest: string[]): string[] | undefined {
	const managerOpts = managerOptsOf(cmd);
	if (!managerOpts) return undefined;
	const subIdx = firstPositionalIndex(rest, managerOpts);
	if (subIdx < 0) return undefined;
	if (!LAUNCH_SUBCOMMANDS.has(rest[subIdx]!.toLowerCase())) return undefined;
	return rest.slice(subIdx + 1);
}

/** Words after `--` in a launcher: `npm exec -- git stash` runs exactly those words. */
function launcherTrailingTokens(cmd: string, rest: string[]): string[] | undefined {
	const launchRest = launchRestOf(cmd, rest);
	if (!launchRest) return undefined;
	const separator = launchRest.indexOf("--");
	if (separator < 0) return undefined;
	const tail = launchRest.slice(separator + 1).filter(Boolean);
	return tail.length > 0 ? tail : undefined;
}

function launcherShellPayload(cmd: string, rest: string[]): string | undefined {
	// `npx -c "…"` / `npx --call "…"` (also the attached `-c=…` / `--call=…` spellings).
	const candidates = NPX_LIKE_BINARIES.has(cmd) ? rest : launchRestOf(cmd, rest);
	return extractLauncherShellPayload(candidates);
}

/** Heads the precise path already analyses (git/managers/launchers), plus shells and passive text tools. */
function isKnownCommandHead(cmd: string): boolean {
	return (
		cmd === "git" ||
		cmd === "git.exe" ||
		PASSIVE_HEADS.has(cmd) ||
		isScriptAnalyzedHead(cmd) ||
		SHELL_BINARIES.has(cmd) ||
		PNPM_BINARIES.has(cmd) ||
		NPM_BINARIES.has(cmd) ||
		YARN_BINARIES.has(cmd) ||
		BUN_BINARIES.has(cmd) ||
		NPX_LIKE_BINARIES.has(cmd) ||
		BUNX_BINARIES.has(cmd) ||
		COREPACK_BINARIES.has(cmd)
	);
}

/**
 * `xargs` appends words from stdin or `-a/--arg-file` (e.g. `printf stash | xargs git` becomes `git stash`), so its
 * command line is only known statically up to the inner head. Unless the inner head is explicitly read-only, the hidden
 * words could turn it into a mutator/launcher/shell/git write: fail closed instead of allowlisting passive heads.
 */
const XARGS_READ_ONLY_HEADS = new Set([
	"echo", "printf", "cat", "head", "tail", "wc", "ls", "grep", "rg", "ag",
	"diff", "comm", "cmp", "stat", "du", "file", "basename", "dirname", "realpath",
	"readlink", "cut", "tr", "rev", "xxd", "od", "nl", "md5sum", "sha1sum", "sha256sum",
	"pwd", "tree", "which", "type", "jq",
]);

function xargsStdinUnknown(tokens: string[], strict = true): boolean {
	let idx = 0;
	let sawXargs = false;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "!" || tok === "if" || tok === "then" || tok === "do") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (base === "xargs") {
				sawXargs = true;
				break;
			}
		if (!TRANSPARENT_WRAPPERS.has(base)) return false;
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx]!;
			if (opt === "--") {
				idx++;
				break;
			}
			if (!opt || opt.startsWith("-")) {
				idx += WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1;
				continue;
			}
			break;
		}
	}
	if (!sawXargs) return false;
	// Walk xargs' own options: `-a FILE`/`--arg-file FILE` supplies the words instead of stdin.
	let inner = tokens.length;
	for (let i = idx + 1; i < tokens.length; i++) {
		const opt = tokens[i]!;
		if (opt === "--") {
			inner = i + 1;
			break;
		}
		if (opt === "-a" || opt === "--arg-file") {
			i++;
			continue;
		}
		if (opt.startsWith("--arg-file=")) continue;
		if (opt.startsWith("-") && opt.length > 1) {
			// Attached value forms (`-I{}`, `-n1`, `--replace={}`) carry their own value and must not swallow the next word.
			if (opt.startsWith("--") && opt.includes("=")) continue;
			if (opt.length > 2 && !opt.startsWith("--") && WRAPPER_OPTS_WITH_VALUE.xargs?.has(opt.slice(0, 2))) continue;
			i += WRAPPER_OPTS_WITH_VALUE.xargs?.has(opt) ? 1 : 0;
			continue;
		}
		inner = i;
		break;
	}
	if (inner >= tokens.length) {
		// A truly bare `xargs` (no options or command) defaults to `echo`; stdin words are only its arguments, never a command head.
		// Options without a visible command stay fail-closed because the option stream may be truncated by the tokenizer.
		return tokens.length > idx + 1;
	}
	const innerBase = commandBasename(tokens[inner]!, { stripExe: true });
	if (strict) {
		// Only explicitly read-only inner commands may consume hidden words; mutators, launchers, shells, and git fail closed.
		return !XARGS_READ_ONLY_HEADS.has(innerBase);
	}
	// Non-cross-worktree guards only need to fail closed for heads they actually guard (preserving their specific reasons).
	return isKnownCommandHead(innerBase) && !PASSIVE_HEADS.has(innerBase) && !isScriptAnalyzedHead(innerBase);
}

function firstPositionalSubcommand(
	rest: string[],
	optsWithValue: ReadonlySet<string>,
	raw?: readonly ShellWord[],
): { sub?: string; flags: string[]; unknown?: boolean } {
	const flags: string[] = [];
	let i = 0;
	while (i < rest.length) {
		const arg = rest[i]!;
		if (!arg) {
			// The subcommand slot holds a folded expansion: it may be `add`/`install`, so the caller has to fail closed.
			if (raw?.[i]?.expanded) return { flags, unknown: true };
			i++;
			continue;
		}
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

/** Longest git alias chain and launcher chain we follow before giving up (a self-referencing alias must not spin). */
const ALIAS_MAX_HOPS = 8;
const LAUNCHER_MAX_HOPS = 6;

/**
 * Git builtin subcommands: builtins always win over `alias.<name>`, so when the alias table cannot be resolved a
 * builtin name is still safe while any other word may be a hidden stash alias. Keep the plumbing and applied commands
 * complete, otherwise an unknown config (an injected `GIT_CONFIG_*`, an unreadable global file) blocks ordinary work such
 * as `git merge-base` or `git ls-tree`.
 */
const GIT_BUILTIN_SUBCOMMANDS = new Set([
	"add", "am", "annotate", "apply", "archive", "bisect", "blame", "branch", "bugreport", "bundle",
	"cat-file", "check-attr", "check-ignore", "check-ref-format", "checkout", "cherry", "cherry-pick", "citool", "clean", "clone",
	"column", "commit", "commit-tree", "config", "count-objects", "credential", "describe", "diff", "diff-files",
	"diff-index", "diff-tree", "difftool", "fast-export", "fast-import", "fetch", "filter-branch", "for-each-ref",
	"format-patch", "fsck", "gc", "gitk", "grep", "gui", "hash-object", "help", "hook", "http-backend", "index-pack",
	"init", "instaweb", "interpret-trailers", "log", "ls-files", "ls-remote", "ls-tree", "mailinfo", "mailsplit",
	"maintenance", "merge", "merge-base", "merge-file", "merge-tree", "mergetool", "mktag", "mktree", "mv", "notes",
	"pack-objects", "pack-redundant", "pack-refs", "patch-id", "prune", "prune-packed", "pull", "push", "range-diff",
	"read-tree", "rebase", "receive-pack", "reflog", "remote", "repack", "replace", "request-pull", "rerere", "reset",
	"restore", "revert", "rev-list", "rev-parse", "rm", "scalar", "send-pack", "shortlog", "show", "show-branch",
	"show-ref", "sparse-checkout", "stash", "status", "stripspace", "submodule", "switch", "symbolic-ref", "tag",
	"unpack-objects", "update-index", "update-ref", "update-server-info", "upload-pack", "var", "verify-commit",
	"verify-pack", "verify-tag", "version", "whatchanged", "worktree", "write-tree",
	// Compiled-in but rarely typed; they still resolve before an `alias.<name>` of the same spelling.
	"backfill", "check-mailmap", "checkout-index", "commit-graph", "credential-cache", "credential-store", "daemon",
	"diagnose", "diff-pairs", "fetch-pack", "fmt-merge-msg", "for-each-repo", "fsck-objects", "get-tar-commit-id",
	"http-fetch", "http-push", "imap-send", "init-db", "last-modified", "merge-index", "merge-octopus", "merge-one-file",
	"merge-ours", "merge-recursive", "merge-recursive-ours", "merge-recursive-theirs", "merge-resolve", "merge-subtree",
	"multi-pack-index", "name-rev", "pickaxe", "quiltimport", "refs", "remote-ext", "remote-fd", "remote-ftp", "remote-ftps",
	"remote-http", "remote-https", "replay", "repo", "shell", "show-index", "stage", "subtree", "unpack-file", "upload-archive",
]);

/** Index of the first positional argument, skipping options (and their values, plus an explicit `--` separator). */
function firstPositionalIndex(rest: string[], optsWithValue: ReadonlySet<string>, raw?: readonly ShellWord[]): number {
	return findFirstPositionalIndex(rest, optsWithValue, {
		skipEmpty: true,
		isUnknownSlot: (index) => Boolean(raw?.[index]?.expanded),
	});
}

/**
 * Environment variables that redirect which repository/config `git` actually reads (or which binary `git` runs). The guard
 * cannot mirror those sources, so any non-builtin subcommand becomes a possible hidden alias.
 */
const GIT_SCOPE_ENV_KEYS = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_COMMON_DIR",
	"GIT_CONFIG_PARAMETERS",
	"PATH",
]);

/** Upper bound on injected `GIT_CONFIG_COUNT` entries a command may carry before the guard stops trusting the injection. */
const MAX_INJECTED_CONFIG_ENTRIES = 16;

/** A config value the guard can follow only when it is plain text: `$`, backticks and backslashes may expand or re-quote. */
function isLiteralConfigValue(value: string): boolean {
	return !/[$`\\]/.test(value);
}

/**
 * Parse the shell-quoted `GIT_CONFIG_PARAMETERS` encoding (`'alias.e'='stash' ') into config pairs; `false` when the encoding
 * carries anything the guard cannot read (escaped quotes, unbalanced quoting), which makes every unseen alias possible.
 */
function collectConfigParameters(raw: string, values: Map<string, string>, unresolvedAliases: Set<string>): boolean {
	const pattern = /(?:'[^']*'|[^\s=]+)=(?:'[^']*'|[^\s]+)/g;
	let rest = raw;
	const unquote = (token: string) => (token.startsWith("'") && token.endsWith("'") ? token.slice(1, -1) : token);
	for (const match of raw.matchAll(pattern)) {
		const pair = match[0];
		rest = rest.replace(pair, "");
		const eq = pair.indexOf("=");
		const key = unquote(pair.slice(0, eq)).trim().toLowerCase();
		const value = unquote(pair.slice(eq + 1));
		if (key.startsWith("alias.") && !isLiteralConfigValue(value)) unresolvedAliases.add(key);
		else values.set(key, value);
	}
	return rest.replace(/\s+/g, "") === "";
}

/**
 * Merge the config pairs injected through the command prefix (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`,
 * plus `GIT_CONFIG_PARAMETERS`). `configUnknown` reports a prefix git would resolve in ways the guard cannot mirror, so any
 * unseen alias stays possible.
 */
function collectInjectedConfig(
	env: Map<string, string> | undefined,
	values: Map<string, string>,
	unresolvedAliases: Set<string>,
): { configUnknown: boolean } {
	if (!env) return { configUnknown: false };
	let configUnknown = false;
	const count = env.get("GIT_CONFIG_COUNT")?.trim();
	if (count !== undefined) {
		if (!/^\d+$/.test(count)) configUnknown = true;
		else if (Number(count) > MAX_INJECTED_CONFIG_ENTRIES) configUnknown = true;
		else {
			for (let i = 0; i < Number(count); i++) {
				const key = env.get(`GIT_CONFIG_KEY_${i}`);
				const value = env.get(`GIT_CONFIG_VALUE_${i}`);
				if (key === undefined || value === undefined) {
					configUnknown = true;
					continue;
				}
				const normalized = key.trim().toLowerCase();
				if (normalized.startsWith("alias.") && !isLiteralConfigValue(value)) unresolvedAliases.add(normalized);
				else values.set(normalized, value);
			}
		}
	}
	const parameters = env.get("GIT_CONFIG_PARAMETERS");
	if (parameters !== undefined && !collectConfigParameters(parameters, values, unresolvedAliases)) configUnknown = true;
	// A redirected system/global config can define aliases the guard never reads: fail closed instead of guessing.
	if (env.has("GIT_CONFIG_GLOBAL") || env.has("GIT_CONFIG_SYSTEM")) configUnknown = true;
	// `GIT_DIR`/`GIT_WORK_TREE`/`GIT_CONFIG_PARAMETERS`/`PATH` move the repository, the config source or the binary itself.
	for (const key of GIT_SCOPE_ENV_KEYS) {
		if (env.has(key)) {
			configUnknown = true;
			break;
		}
	}
	return { configUnknown };
}

/** Alias/config context inherited across a `!`-alias recursion (git keeps the outer `-c` overrides for the inner command). */
interface InheritedGitConfig {
	readonly values: ReadonlyMap<string, string>;
	readonly unresolvedAliases: ReadonlySet<string>;
	readonly configUnknown: boolean;
}

/** Collect the `-c key=value` / `--config-env key=ENV_VAR` overrides that precede the git subcommand. */
function gitConfigOverrides(
	rest: string[],
	env?: Map<string, string>,
	raw?: readonly ShellWord[],
	inherited?: InheritedGitConfig,
): { values: Map<string, string>; unresolvedAliases: Set<string>; configUnknown: boolean } {
	const values = new Map<string, string>();
	const unresolvedAliases = new Set<string>();
	let configUnknown = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg || arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") break;
		const configEnv = arg === "--config-env" || arg.startsWith("--config-env=");
		const inline = configEnv ? /^--config-env=(.+)$/.exec(arg)?.[1] : undefined;
		// `git -calias.x=...` attaches the config pair to `-c` without a separate word.
		const attachedC = !configEnv && arg.startsWith("-c") && arg.length > 2 ? arg.slice(2) : undefined;
		const pair = arg === "-c" || arg === "--config-env" ? rest[i + 1] : (inline ?? attachedC);
		if (pair !== undefined && pair !== arg) {
			// A word the tokenizer had to fold (`git -c "alias.z=$(echo stash)" z`) is only a prefix in the text it returns.
			const pairIdx = inline === undefined && attachedC === undefined ? i + 1 : i;
			const marked = raw?.[i]?.expanded === true || (pair !== arg && raw?.[pairIdx]?.expanded === true);
			const eq = pair.indexOf("=");
			if (eq > 0) {
				const key = pair.slice(0, eq).trim().toLowerCase();
				const rawValue = pair.slice(eq + 1);
				// `--config-env` names an environment variable instead of carrying the value: resolve it when we can.
				const resolved = configEnv ? (env?.get(rawValue.trim()) ?? process.env[rawValue.trim()]) : rawValue;
				const isIncludePath = key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"));
				// An empty value has no legitimate use for `alias.*`/`config.*`, and a value the shell may still expand is unknown.
				if (isIncludePath) {
					// Included config files can define or override aliases the guard does not read.
					configUnknown = true;
				} else if (
					key.startsWith("alias.") &&
					(resolved === undefined || marked || resolved.trim() === "" || !isLiteralConfigValue(resolved))
				) {
					unresolvedAliases.add(key);
				} else if ((key.startsWith("alias.") || key.startsWith("config.")) && (marked || resolved === undefined || resolved.trim() === "")) {
					configUnknown = true;
				} else if (marked) {
					configUnknown = true;
				} else {
					values.set(key, resolved ?? rawValue);
				}
			} else if (marked) {
				// `git -c "$KEY=v"`-style: the key itself came from an expansion the guard cannot read.
				configUnknown = true;
			}
		}
		if (arg === "-c" || arg === "--config-env") {
			i++;
			continue;
		}
		if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) i++;
	}
	const injected = collectInjectedConfig(env, values, unresolvedAliases);
	const own = { values, unresolvedAliases, configUnknown: injected.configUnknown || configUnknown };
	if (!inherited) return own;
	// The outer invocation's `-c` values stay in force inside a `!` alias, so an inner `git x` resolves `alias.x` from them
	// even though its own argument list never repeats the outer `-c`. The inner (later) override wins, as in git.
	return {
		values: new Map([...inherited.values, ...own.values]),
		unresolvedAliases: new Set([...inherited.unresolvedAliases, ...own.unresolvedAliases]),
		configUnknown: own.configUnknown || inherited.configUnknown,
	};
}

/** Strip a `#`/`;` comment that is not inside a double-quoted git config value. */
function stripGitConfigComment(line: string): string {
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (ch === "\\" && quoted) {
			i++;
			continue;
		}
		if (ch === '"') {
			quoted = !quoted;
			continue;
		}
		if (!quoted && (ch === "#" || ch === ";")) return line.slice(0, i);
	}
	return line;
}

/** Decode the value part of one git config entry (`"!git stash"` → `!git stash`). */
function decodeGitConfigValue(raw: string): string {
	const trimmed = raw.trim();
	const body = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
	return body.replace(/\\(\"|\\|n|t)/g, (_match, esc: string) => (esc === "n" ? "\n" : esc === "t" ? "\t" : esc));
}

/**
 * Merge the `alias.*` entries of one git config file (higher-precedence files are read later and overwrite).
 * Returns true when the file has an `include.path`/`includeIf.*.path` directive the alias reader does not follow.
 */
function collectGitAliases(text: string, into: Map<string, string>): boolean {
	let section = "";
	let pending = "";
	let hasInclude = false;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = pending + rawLine;
		const continued = line.trimEnd().endsWith("\\") && !line.trimEnd().endsWith("\\\\");
		pending = continued ? line.trimEnd().slice(0, -1) : "";
		if (continued) continue;
		const trimmed = stripGitConfigComment(line).trim();
		if (!trimmed) continue;
		const header = /^[\s\t]*\[\s*([A-Za-z0-9.\-]+)/.exec(trimmed);
		if (header) {
			section = header[1]!.toLowerCase();
			if (section === "include" || section === "includeif") hasInclude = true;
			continue;
		}
		if (section !== "alias") continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		into.set(trimmed.slice(0, eq).trim().toLowerCase(), decodeGitConfigValue(trimmed.slice(eq + 1)));
	}
	return hasInclude;
}

/** Paths of the git config chain (system < global < local < worktree), lowest precedence first. */
function gitConfigPaths(cwd: string | undefined, env?: Map<string, string>): string[] {
	// Config discovery honours the environment the *command* runs with (prefix assignments), not just the guard's own.
	const get = (name: string) => env?.get(name) ?? process.env[name];
	const paths: string[] = [];
	if (!get("GIT_CONFIG_NOSYSTEM")) paths.push(get("GIT_CONFIG_SYSTEM") ?? "/etc/gitconfig");
	const global = get("GIT_CONFIG_GLOBAL");
	if (global) paths.push(global);
	else {
		const xdg = get("XDG_CONFIG_HOME") ? join(get("XDG_CONFIG_HOME")!, "git", "config") : undefined;
		if (xdg) paths.push(xdg);
		paths.push(join(homedir(), ".config", "git", "config"), join(homedir(), ".gitconfig"));
	}
	if (!cwd?.trim() || cwd === CWD_UNKNOWN) return paths;
	const root = findNearestGitRoot(cwd);
	if (!root) return paths;
	paths.push(join(root, ".git", "config"));
	try {
		// A linked worktree keeps a `.git` pointer file; the shared aliases live in the main repository's git dir.
		const pointer = readFileSync(join(root, ".git"), "utf8");
		const line = pointer.split(/\r?\n/).find((item) => item.trim().toLowerCase().startsWith("gitdir:"));
		if (line) {
			const raw = line.slice(line.indexOf(":") + 1).trim();
			const absGitDir = (isAbsolute(raw) ? raw : resolve(root, raw)).replace(/\\/g, "/").replace(/\/+$/, "");
			const mainGitDir = GIT_WORKTREE_GITDIR_RE.exec(absGitDir)?.[1];
			if (mainGitDir) paths.push(join(mainGitDir, ".git", "config"));
			paths.push(join(absGitDir, "config"));
		}
	} catch {
		// An unreadable `.git` pointer just drops the worktree-level config from the chain.
	}
	return paths;
}

/** The repository `-C <dir>` / `--git-dir <dir>` options point git at, plus any explicit git-dir config files. */
function gitAliasScope(
	rest: string[],
	stop: number,
	cwd: string | undefined,
): { cwd: string | undefined; files: string[] } {
	let base = cwd;
	const files: string[] = [];
	const baseDir = () => (base === CWD_UNKNOWN ? undefined : (base ?? process.cwd()));
	for (let i = 0; i < stop; i++) {
		const arg = rest[i]!;
		const cd = arg === "-C" ? rest[(i += 1)] : arg.startsWith("-C") && arg.length > 2 ? arg.slice(2) : undefined;
		if (cd !== undefined && cd !== "") {
			base = base === CWD_UNKNOWN ? CWD_UNKNOWN : resolve(baseDir()!, cd);
			continue;
		}
		const gitDir =
			arg === "--git-dir" ? rest[(i += 1)] : arg.startsWith("--git-dir=") ? arg.slice("--git-dir=".length) : undefined;
		if (gitDir !== undefined && gitDir !== "") {
			const dir = baseDir();
			if (dir === undefined) continue;
			files.push(join(resolve(dir, gitDir), "config"));
		}
	}
	return { cwd: base, files };
}

/** Resolve `alias.<name>` from the `-c` overrides first, then from the git config chain (system/global/local/worktree). */
function gitAliasLookup(
	name: string,
	scope: { cwd: string | undefined; files: string[] },
	overrides: { values: Map<string, string>; unresolvedAliases: Set<string>; configUnknown: boolean },
	env?: Map<string, string>,
): { value: string } | { unknown: true } | undefined {
	const key = `alias.${name.toLowerCase()}`;
	const override = overrides.values.get(key);
	if (override !== undefined) return { value: override };
	// An alias supplied through `--config-env` with an unset variable cannot be resolved statically: treat it as a possible stash alias.
	if (overrides.unresolvedAliases.has(key)) return { unknown: true };
	const aliases = new Map<string, string>();
	let hasInclude = false;
	for (const path of [...gitConfigPaths(scope.cwd, env), ...scope.files]) {
		try {
			if (collectGitAliases(readFileSync(path, "utf8"), aliases)) hasInclude = true;
		} catch {
			// Missing or unreadable config files simply contribute no aliases.
		}
	}
	// An include directive can define or override any alias from a file the guard does not read: fail closed.
	if (hasInclude) return { unknown: true };
	const configured = aliases.get(name.toLowerCase());
	if (configured !== undefined) return { value: configured };
	// A `cd` target or config source the guard cannot mirror may still define this alias: fail closed instead of guessing.
	return overrides.configUnknown || scope.cwd === CWD_UNKNOWN ? { unknown: true } : undefined;
}

/** Script binaries whose script can execute another shell command (`sed 'e git stash' f`, `printf … | sed e`). */
const SED_SCRIPT_BINARIES = new Set(["sed", "gsed", "ed", "ex", "red"]);

function isScriptAnalyzedHead(cmd: string): boolean {
	return SED_SCRIPT_BINARIES.has(cmd) || AWK_COMMAND_NAMES.has(cmd);
}

/** Whether any sed command in the script executes shell text (`e` command or `s///e` flag). */
function sedScriptRunsCommandText(script: string): boolean {
	return parseSedScript(script).runsShellCommand;
}

/**
 * `sed`/`ed`/`awk` scripts can run shell commands: `sed 'e git stash' f` executes `git stash` once per input line, `printf …
 * | sed e` hands every line to the shell, and awk `system(...)`/`print | "cmd"`/`"cmd" | getline` execute commands. `ed`/`ex`/`red`
 * read their whole script from stdin, and `sed -f script`/`awk -f script` read a file the guard cannot see, so all of those are
 * treated as dynamic text the same way a stdin-fed shell is.
 */
function tokensRunDynamicScript(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	awkPayloadIsDangerous: (command: string) => boolean,
): boolean {
	if (!isScriptAnalyzedHead(cmd)) return false;
	if (SED_SCRIPT_BINARIES.has(cmd)) {
		if (cmd !== "sed" && cmd !== "gsed") return true;
		const parsed = parseSedPerlArgs("sed", rest);
		if (parsed.programFromFile) return true;
		return parsed.scripts.some((script) => sedScriptRunsCommandText(script.text));
	}
	const resolvedRest = rest.map((arg, i) => resolveWordText(raw?.[i], arg, ctx) ?? UNRESOLVED_PATH);
	if (resolvedRest.some((arg) => arg === UNRESOLVED_PATH || arg.includes(UNRESOLVED_PATH))) return true;
	const parsed = parseAwkArgs(resolvedRest);
	if (parsed.programFromFile) return true;
	return parsed.programs.some((program) => {
		const analysis = analyzeAwkCommand([`--source=${program}`]);
		if (analysis.dynamic) return true;
		return analysis.payloads.some((payload) => awkPayloadIsDangerous(payload));
	});
}

function tokensInvokeGitStash(
	cmd: string,
	rest: string[],
	cwd?: string,
	hops = 0,
	env?: Map<string, string>,
	raw?: readonly ShellWord[],
	inherited?: InheritedGitConfig,
): boolean {
	if (cmd !== "git" && cmd !== "git.exe") return false;
	const idx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	if (idx < 0) return false;
	const sub = rest[idx]!;
	// `git $(echo stash)` / `git $SUB`: the subcommand word was folded from an expansion, so it can only be read as unknown.
	if (!sub || raw?.[idx]?.expanded === true) return true;
	if (sub === "stash") return true;
	// A builtin always wins over `alias.<name>` (`git -c alias.log=stash log` still runs the builtin `log`), so an alias
	// configured under a builtin name never executes and must not block ordinary work.
	// The builtin test is case-sensitive on purpose: git dispatches the typed spelling, and `LOG` is not the builtin `log`,
	// so `git -c alias.LOG=stash LOG` really stashes (config keys are case-insensitive, which is why the alias lookup below
	// still lowercases the name).
	if (GIT_BUILTIN_SUBCOMMANDS.has(sub)) return false;
	if (hops >= ALIAS_MAX_HOPS || sub.includes("/")) return false;
	const overrides = gitConfigOverrides(rest, env, raw, inherited);
	const alias = gitAliasLookup(sub, gitAliasScope(rest, idx, cwd), overrides, env);
	if (alias === undefined) return false;
	// A `--config-env` alias whose variable is unset, or a config source the guard cannot mirror, cannot be resolved: stay
	// conservative and treat every non-builtin subcommand as a possible stash alias (builtins always win over aliases in git).
	if ("unknown" in alias) return !GIT_BUILTIN_SUBCOMMANDS.has(sub);
	const trailing = rest.slice(idx + 1);
	// `-c` overrides stay in force for the rest of the invocation, so the expanded chain needs the leading option tokens again.
	const globalOpts = rest.slice(0, idx);
	const value = alias.value.trim();
	if (!value) return false;
	// The effective alias table travels into the expansion: an inner `git x` sees the outer `-c`/`--config-env` values
	// exactly as the real child process does, so a nested `!` alias cannot hide a stash behind a missing context.
	const nested: InheritedGitConfig = {
		values: new Map([...overrides.values].filter(([key]) => key.startsWith("alias."))),
		unresolvedAliases: overrides.unresolvedAliases,
		configUnknown: overrides.configUnknown,
	};
	// `!command` aliases run through the shell (`alias.x=!git stash`); plain aliases are git command lines (`alias.x=stash -m`).
	if (value.startsWith("!")) {
		const payload = [value.slice(1).trim(), ...trailing].filter(Boolean).join(" ");
		return inspectShellCommand(
			payload,
			1,
			(inner, innerRest, innerEnv, innerCwd, innerRaw) =>
				tokensInvokeGitStash(
					inner,
					innerRest,
					innerCwd ?? cwd,
					hops + 1,
					mergePrefixEnv(env, innerEnv),
					innerRaw,
					nested,
				),
			cwd,
		);
	}
	// A plain alias value that carries a `#`/`;` token never runs: git refuses the expansion
	// (`git -c 'alias.x=stash # c' x` → "fatal: subcommand wasn't specified"), so no stash happens.
	if (stripGitConfigComment(value) !== value) return false;
	const expanded = tokenizeSegment(value)[0] ?? [];
	const words = expanded.map((word) => word.text);
	const head = words[0];
	if (!head) return false;
	return tokensInvokeGitStash("git", [...globalOpts, head, ...words.slice(1), ...trailing], cwd, hops + 1, env, undefined, nested);
}

/** Canonical binary name: path prefix, version suffix (`pnpm@9`) and script extension (`.cjs`) removed. */
function canonicalPackageBinary(token: string): string {
	return commandBasename(token)
		.replace(/@[^/]*$/, "")
		.replace(/\.(?:exe|cmd|cjs|mjs|js|bat|ps1)$/i, "");
}

/** Resolve a launcher (`npx`, `pnpx`, `bunx`, `corepack`, `<manager> dlx/exec`) to the binary it actually runs. */
function resolveLauncherTarget(
	cmd: string,
	rest: string[],
	raw?: readonly ShellWord[],
): { cmd: string; rest: string[] } | "unknown" | undefined {
	if (NPX_LIKE_BINARIES.has(cmd) || BUNX_BINARIES.has(cmd)) {
		const idx = firstPositionalIndex(rest, LAUNCHER_OPTS_WITH_VALUE, raw);
		if (idx < 0) return undefined;
		// `npx $(echo pnpm) install`: the launched binary is only known at run time, so it may well be a package manager.
		if (raw?.[idx]?.expanded) return "unknown";
		return { cmd: canonicalPackageBinary(rest[idx]!), rest: rest.slice(idx + 1) };
	}
	if (COREPACK_BINARIES.has(cmd)) {
		const idx = firstPositionalIndex(rest, COREPACK_OPTS_WITH_VALUE, raw);
		if (idx < 0) return undefined;
		if (raw?.[idx]?.expanded) return "unknown";
		const name = canonicalPackageBinary(rest[idx]!);
		// `corepack enable` / `corepack use pnpm@9` only manage shims; only `corepack pnpm …` forwards to a manager.
		return PACKAGE_MANAGER_NAMES.has(name) ? { cmd: name, rest: rest.slice(idx + 1) } : undefined;
	}
	const manager = canonicalPackageBinary(cmd);
	const opts = manager === "pnpm" || manager === "pn" ? PNPM_OPTS_WITH_VALUE : manager === "npm" ? NPM_OPTS_WITH_VALUE : manager === "yarn" ? YARN_OPTS_WITH_VALUE : manager === "bun" ? BUN_OPTS_WITH_VALUE : undefined;
	if (!opts) return undefined;
	const subIdx = firstPositionalIndex(rest, opts, raw);
	if (subIdx < 0) return undefined;
	if (raw?.[subIdx]?.expanded) return "unknown";
	const sub = rest[subIdx]!.toLowerCase();
	// `npm x` is the documented alias of `npm exec`; pnpm/yarn/bun only carry dlx/exec.
	if (!LAUNCH_SUBCOMMANDS.has(sub) || (sub === "x" && manager !== "npm" && manager !== "bun" && manager !== "pnpm")) return undefined;
	const launchRest = rest.slice(subIdx + 1);
	const launchRaw = raw?.slice(subIdx + 1);
	const idx = firstPositionalIndex(launchRest, LAUNCHER_OPTS_WITH_VALUE, launchRaw);
	if (idx < 0) return undefined;
	if (launchRaw?.[idx]?.expanded) return "unknown";
	return { cmd: canonicalPackageBinary(launchRest[idx]!), rest: launchRest.slice(idx + 1) };
}

function tokensInvokePkgInstall(cmd: string, rest: string[], hops = 0, raw?: readonly ShellWord[]): boolean {
	if (hops < LAUNCHER_MAX_HOPS) {
		const launched = resolveLauncherTarget(cmd, rest, raw);
		// An expansion-built launcher target or manager subcommand cannot be resolved: treat it as a possible `install`.
		if (launched === "unknown") return true;
		if (launched) return tokensInvokePkgInstall(launched.cmd, launched.rest, hops + 1);
	}
	const bin = canonicalPackageBinary(cmd);
	if (PNPM_BINARIES.has(cmd) || PNPM_BINARIES.has(bin)) {
		const { sub, unknown } = firstPositionalSubcommand(rest, PNPM_OPTS_WITH_VALUE, raw);
		if (unknown) return true;
		return Boolean(sub && PNPM_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	if (NPM_BINARIES.has(cmd) || NPM_BINARIES.has(bin)) {
		const { sub, unknown } = firstPositionalSubcommand(rest, NPM_OPTS_WITH_VALUE, raw);
		if (unknown) return true;
		return Boolean(sub && NPM_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	if (YARN_BINARIES.has(cmd) || YARN_BINARIES.has(bin)) {
		const { sub, flags, unknown } = firstPositionalSubcommand(rest, YARN_OPTS_WITH_VALUE, raw);
		if (unknown) return true;
		if (sub) return YARN_MUTATE_SUBCOMMANDS.has(sub.toLowerCase());
		// A bare `yarn` (without `--version`/`-v`/`--help`/`-h`) is equivalent to `yarn install`.
		const infoFlag = flags.some((flag) => flag === "--version" || flag === "-v" || flag === "-V" || flag === "--help" || flag === "-h");
		return !infoFlag;
	}
	if (BUN_BINARIES.has(cmd) || BUN_BINARIES.has(bin)) {
		const { sub, unknown } = firstPositionalSubcommand(rest, BUN_OPTS_WITH_VALUE, raw);
		if (unknown) return true;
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
			// Combined short options (e.g. `-sfn`, `-sf`): not a long option but containing `s` means symlink creation.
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

/**
 * Check whether a shell command invokes `git stash` (without false positives on comments, plain quoted text or other git
 * subcommands). A command position built by an expansion (`git $(echo stash)`, `SUB=stash; git $SUB`) fails closed: the
 * shell may fold it into the real word or drop it and shift the next word into that slot.
 */
export function containsGitStashCommand(command: string, depth = 0, cwd?: string): boolean {
	if (!command || depth > 4) return false;
	// No cheap substring gate here: the shell can split the subcommand across adjacent quoted/escaped fragments
	// (`git 'st'ash`, `git "st"ash`, `git st\ash`), which a plain /\bstash\b/ pre-check misses. The tokenizer below
	// merges those fragments before the matcher runs and still rejects quoting that keeps `stash` as one unrelated token
	// (e.g. `echo 'git stash'`, `rg "git stash"`, `# git stash`).
	// `cwd` lets the matcher resolve `alias.*` entries from the repository's own git config (`git config alias.q stash` then `git q`).
	return inspectShellCommand(
		command,
		depth,
		(cmd, rest, env, cwd, raw, _segment, headExpanded, ctx) => {
			if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return true;
			if (headExpanded && [cmd, ...rest].some((word) => word === "stash")) return true;
			if (tokensInvokeGitStash(cmd, rest, cwd, 0, env, raw)) return true;
			if (tokensRunDynamicScript(cmd, rest, raw, ctx, (payload) => containsGitStashCommand(payload, depth + 1, cwd))) return true;
			return scanLauncherWordStarts(cmd, rest, raw, cwd, depth, (inner, innerRest, innerRaw) =>
				tokensInvokeGitStash(inner, innerRest, cwd, 0, env, innerRaw),
			);
		},
		cwd,
	);
}

/** Check whether an unknown expanded binary (`$BIN install`, `$BIN -C dir add`) has a package-manager mutate word at subcommand position. */
function expandedHeadLooksLikePkgInstall(cmd: string, rest: readonly string[]): boolean {
	const words = [cmd, ...rest];
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (!word) continue;
		if (word === "--") break;
		if (ALL_PKG_MANAGER_OPTS_WITH_VALUE.has(word)) {
			i += 1;
			continue;
		}
		if (word.startsWith("-")) continue;
		return PACKAGE_MANAGER_MUTATE_SUBCOMMANDS.has(word.toLowerCase());
	}
	return false;
}

/**
 * Check whether a shell command installs or rewrites dependencies through a package manager (allowing
 * `pnpm check`/`unit`/`typecheck`/`lint`/`run` and the like). Launchers (`npx`, `bunx`, `corepack`, `<manager> dlx|exec`) are
 * followed to their target binary, and an expansion-built command position fails closed for the same reason as `git`.
 */
export function containsWorktreeDepInstallCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// No substring pre-gate: quotes/escapes can split the binary name itself (`p'n'pm`, `pn'pm'`), and a raw gate would miss it
	// before the tokenizer (which merges those fragments) gets a chance to run.
	return inspectShellCommand(command, depth, (cmd, rest, _env, _cwd, raw, _segment, headExpanded, ctx) => {
		if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return true;
		if (headExpanded && expandedHeadLooksLikePkgInstall(cmd, rest)) return true;
		if (tokensInvokePkgInstall(cmd, rest, 0, raw)) return true;
		if (tokensRunDynamicScript(cmd, rest, raw, ctx, (payload) => containsWorktreeDepInstallCommand(payload, depth + 1))) return true;
		return scanLauncherWordStarts(cmd, rest, raw, undefined, depth, (inner, innerRest, innerRaw) =>
			tokensInvokePkgInstall(inner, innerRest, 0, innerRaw),
		);
	});
}

const CROSS_WT_GIT_READONLY_SUBCOMMANDS = new Set([
	"status", "log", "show", "diff", "diff-tree", "diff-files", "diff-index",
	"rev-parse", "rev-list", "merge-base", "describe", "ls-files", "ls-tree",
	"cat-file", "blame", "grep", "shortlog", "cherry", "for-each-ref",
	"name-rev", "show-ref", "check-ignore", "count-objects", "var",
	"version", "help", "range-diff", "whatchanged",
]);
const CROSS_WT_GIT_BRANCH_MUTATE_RE = /^-(?:[dDmMcCf]|-[a-z-]*?(?:delete|move|copy|force|set-upstream|unset-upstream|edit-description))/;
const CROSS_WT_GIT_BRANCH_READ_RE = /^-(?:[larv]|vv|-list|-all|-remotes|-verbose|-show-current|-contains|-no-contains|-merged|-no-merged|-format|-sort)/;
const CROSS_WT_GIT_TAG_MUTATE_RE = /^-(?:[dasfmF]|-delete|-annotate|-sign|-force|-message|-file)/;
const CROSS_WT_GIT_TAG_READ_RE = /^-(?:l|-list|-contains|-no-contains|-merged|-no-merged|-points-at|-sort|-format|n)/;
const CROSS_WT_GIT_CONFIG_READ_SET = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);
const CROSS_WT_GIT_CONFIG_MUTATE_RE = /^--(?:add|unset|unset-all|replace-all|rename-section|remove-section|edit|fixed-value)(?:=|$)/;

const CROSS_WT_FOREIGN_CWD_SAFE_HEADS = new Set([
	"cat", "head", "tail", "wc", "rg", "grep", "ag", "fd", "diff", "comm", "cmp",
	"ls", "stat", "du", "df", "sort", "jq", "pwd", "file", "which", "type",
	"cut", "tr", "rev", "xxd", "od", "nl", "basename", "dirname", "realpath",
	"readlink", "column", "date", "echo", "printf", "test", "[", "true", "false",
	"more", "less", "md5sum", "sha1sum", "sha256sum",
]);

const CROSS_WT_INPLACE_MUTATORS = new Set([
	"rm", "rmdir", "touch", "mkdir", "chmod", "chown", "chgrp", "truncate", "shred", "tee",
	"unlink", "mkfifo", "mknod", "fallocate", "setfacl", "chattr", "split",
]);
const CROSS_WT_COPY_MUTATORS = new Set(["cp", "install", "rsync", "ln"]);

function copyCreatesCrossWorktreeLink(arg: string): boolean {
	if (!arg.startsWith("-") || arg === "-") return false;
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(0, eq) : arg;
		return (
			matchLongOptionPrefixName(name, "--link", 4) ||
			matchLongOptionPrefixName(name, "--symbolic-link", 6)
		);
	}
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		if (ch === "l" || ch === "s") return true;
		if (SHORT_OPTIONS_WITH_ARG.copy.has(ch)) break;
	}
	return false;
}

function isCopyTargetDirectoryOption(arg: string): boolean {
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(0, eq) : arg;
		return matchLongOptionPrefixName(name, "--target-directory", 3);
	}
	if (!arg.startsWith("-") || arg === "-") return false;
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		if (ch === "t") return true;
		if (SHORT_OPTIONS_WITH_ARG.copy.has(ch)) return false;
	}
	return false;
}
const CROSS_WT_COMPRESSION_COMMANDS = new Set([
	"gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd", "unzstd", "compress", "uncompress", "lz4", "unlz4",
	"lzma", "unlzma", "pigz", "pbzip2", "brotli", "lzop", "7z", "7za", "7zr", "rar", "unrar", "lzip", "lrzip", "zopfli", "plzip",
]);
const COMPRESSOR_READONLY_SHORT: Record<string, ReadonlySet<string>> = {
	gzip: new Set(["c", "t", "l"]),
	gunzip: new Set(["c", "t", "l"]),
	bzip2: new Set(["c", "t"]),
	bunzip2: new Set(["c", "t"]),
	xz: new Set(["c", "t", "l"]),
	unxz: new Set(["c", "t", "l"]),
	zstd: new Set(["c", "t", "l"]),
	unzstd: new Set(["c", "t", "l"]),
	compress: new Set(["c"]),
	uncompress: new Set(["c"]),
	lz4: new Set(["c", "t"]),
	unlz4: new Set(["c", "t"]),
	lzma: new Set(["c", "t", "l"]),
	unlzma: new Set(["c", "t", "l"]),
	pigz: new Set(["c", "t", "l"]),
	pbzip2: new Set(["c", "t"]),
	brotli: new Set(["c", "t"]),
	lzop: new Set(["c", "t", "l"]),
	lzip: new Set(["c", "t", "l"]),
	lrzip: new Set(["c", "i"]),
	zopfli: new Set(["c"]),
	plzip: new Set(["c", "t", "l"]),
	"7z": new Set(),
	"7za": new Set(),
	"7zr": new Set(),
	rar: new Set(),
	unrar: new Set(),
};
const COMPRESSOR_ARCHIVE_READONLY_COMMANDS: Record<string, ReadonlySet<string>> = {
	"7z": new Set(["l", "t", "i", "h"]),
	"7za": new Set(["l", "t", "i", "h"]),
	"7zr": new Set(["l", "t", "i", "h"]),
	rar: new Set(["l", "t", "lt", "v", "vt"]),
	unrar: new Set(["l", "t", "lt", "v", "vt", "p"]),
};
const COMPRESSOR_READONLY_LONG = new Set(["--stdout", "--to-stdout", "--test", "--list", "--help", "--version", "--long-help"]);
const COMPRESSOR_HELP_SHORT = new Set(["h", "H", "V"]);
const COMPRESSOR_SHORT_OPTS_WITH_VALUE = new Set(["S", "T", "M", "F", "C", "o", "D", "B", "b"]);
const COMPRESSOR_LONG_OPTS_WITH_VALUE = new Set([
	"--suffix", "--threads", "--memlimit", "--memlimit-compress", "--memlimit-decompress",
	"--memlimit-mt-decompress", "--format", "--check", "--block-size", "--output", "--jobsize", "--overlap",
]);

function compressorIsReadOnly(cmd: string, rest: string[]): boolean {
	const readOnlyShort = COMPRESSOR_READONLY_SHORT[cmd] ?? new Set(["c"]);
	const archiveReadOnly = COMPRESSOR_ARCHIVE_READONLY_COMMANDS[cmd];
	if (archiveReadOnly) {
		const archiveCommand = rest.find((arg) => arg !== "" && !arg.startsWith("-"));
		if (archiveCommand !== undefined && archiveReadOnly.has(archiveCommand)) return true;
	}
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts || !arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (COMPRESSOR_READONLY_LONG.has(name)) return true;
			if (eq < 0 && COMPRESSOR_LONG_OPTS_WITH_VALUE.has(name)) i += 1;
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const ch = arg[j]!;
			if (COMPRESSOR_HELP_SHORT.has(ch) || readOnlyShort.has(ch)) return true;
			if (COMPRESSOR_SHORT_OPTS_WITH_VALUE.has(ch)) {
				if (j === arg.length - 1) i += 1;
				break;
			}
		}
	}
	return false;
}

interface DirOptionMatch {
	matched: boolean;
	value?: string;
	takesNext?: boolean;
	skipsNext?: boolean;
}

const SHORT_OPTIONS_WITH_ARG: Record<"copy" | "patch", ReadonlySet<string>> = {
	copy: new Set(["S", "m", "o", "g", "t"]),
	patch: new Set(["d", "p", "i", "o", "r", "B", "Y", "z", "F", "V", "g", "D", "x"]),
};

function matchShortDirOption(arg: string, cmd: "copy" | "patch"): DirOptionMatch {
	if (!arg.startsWith("-") || arg.startsWith("--") || arg === "-") return { matched: false };
	const flags = cmd === "copy" ? new Set(["t"]) : new Set(["d", "o", "r"]);
	const optionsWithArg = SHORT_OPTIONS_WITH_ARG[cmd];
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (flags.has(opt)) {
			const raw = arg.slice(i + 1);
			if (!raw) return { matched: true, takesNext: true };
			return { matched: true, value: raw.startsWith("=") ? raw.slice(1) : raw };
		}
		if (optionsWithArg.has(opt)) {
			if (cmd === "patch" && opt === "p") {
				let j = i + 1;
				while (j < arg.length && /\d/.test(arg[j]!)) j += 1;
				if (j === i + 1) {
					return j === arg.length ? { matched: true, skipsNext: true } : { matched: true };
				}
				if (j < arg.length && (arg[j] === "d" || arg[j] === "o" || arg[j] === "r")) {
					// Treat a numeric strip count followed by a target short option (`-p0o FILE`) as separate options.
					i = j - 1;
					continue;
				}
				return { matched: true };
			}
			// The rest of the cluster is this option's value; only a trailing option consumes the next argv.
			return i === arg.length - 1 ? { matched: true, skipsNext: true } : { matched: true };
		}
	}
	return { matched: false };
}

function matchLongOptionPrefixName(name: string, canonical: string, minPrefixLength: number): boolean {
	// GNU getopt accepts unambiguous prefixes; minPrefixLength excludes ambiguous ones (`--d` for patch).
	return name.length >= minPrefixLength && canonical.startsWith(name);
}

function matchLongOptionPrefix(arg: string, canonical: string, minPrefixLength: number): DirOptionMatch {
	if (!arg.startsWith("--")) return { matched: false };
	const eq = arg.indexOf("=");
	const name = eq >= 0 ? arg.slice(0, eq) : arg;
	if (!matchLongOptionPrefixName(name, canonical, minPrefixLength)) return { matched: false };
	return eq >= 0 ? { matched: true, value: arg.slice(eq + 1) } : { matched: true, takesNext: true };
}

function checkDirOption(
	cmd: "copy" | "patch",
	arg: string,
	nextArg: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): { matched: boolean; consumedNext: boolean; foreign: boolean } {
	let opt = matchShortDirOption(arg, cmd);
	if (!opt.matched) {
		if (cmd === "copy") {
			opt = matchLongOptionPrefix(arg, "--target-directory", 3); // `--t` is unambiguous for cp/mv/install/ln
		} else {
			opt = matchLongOptionPrefix(arg, "--directory", 4); // `--di` disambiguates from patch `--dry-run`
			if (!opt.matched) opt = matchLongOptionPrefix(arg, "--output", 3); // `--o` is unambiguous for patch
			if (!opt.matched) opt = matchLongOptionPrefix(arg, "--reject-file", 5); // `--rej` disambiguates from --reject-format
		}
	}
	if (!opt.matched) return { matched: false, consumedNext: false, foreign: false };
	if (opt.skipsNext) {
		return { matched: true, consumedNext: nextArg !== undefined, foreign: false };
	}
	if (opt.takesNext) {
		const consumedNext = nextArg !== undefined;
		return {
			matched: true,
			consumedNext,
			foreign: consumedNext && isForeignRepoPath(nextArg, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		};
	}
	return {
		matched: true,
		consumedNext: false,
		foreign: opt.value !== undefined && isForeignRepoPath(opt.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
	};
}

function isInstallDirectoryOption(arg: string): boolean {
	if (!arg.startsWith("-") || arg === "-" || arg === "--") return false;
	if (arg.startsWith("--")) return matchLongOptionPrefix(arg, "--directory", 3).matched;
	const optionsWithArg = SHORT_OPTIONS_WITH_ARG.copy;
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (opt === "d") return true;
		if (optionsWithArg.has(opt)) return false;
	}
	return false;
}

const RSYNC_PATH_LONG_OPTIONS: ReadonlyArray<{ canonical: string; minPrefixLength: number }> = [
	{ canonical: "--backup-dir", minPrefixLength: 9 },
	{ canonical: "--temp-dir", minPrefixLength: 6 },
	{ canonical: "--partial-dir", minPrefixLength: 10 },
	{ canonical: "--log-file", minPrefixLength: 7 },
];
const RSYNC_SHORT_OPTIONS_WITH_ARG = new Set(["e", "f", "B", "T", "M"]);

function matchRsyncPathOption(arg: string): DirOptionMatch {
	if (arg.startsWith("--")) {
		for (const { canonical, minPrefixLength } of RSYNC_PATH_LONG_OPTIONS) {
			const match = matchLongOptionPrefix(arg, canonical, minPrefixLength);
			if (match.matched) return match;
		}
		return { matched: false };
	}
	if (!arg.startsWith("-") || arg === "-") return { matched: false };
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (opt === "T") {
			const raw = arg.slice(i + 1);
			if (!raw) return { matched: true, takesNext: true };
			return { matched: true, value: raw.startsWith("=") ? raw.slice(1) : raw };
		}
		if (RSYNC_SHORT_OPTIONS_WITH_ARG.has(opt)) return { matched: false };
	}
	return { matched: false };
}

function matchRsyncRshOption(arg: string): DirOptionMatch {
	if (arg.startsWith("--")) return matchLongOptionPrefix(arg, "--rsh", 5);
	if (!arg.startsWith("-") || arg === "-") return { matched: false };
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (opt === "e") {
			const raw = arg.slice(i + 1);
			if (!raw) return { matched: true, takesNext: true };
			return { matched: true, value: raw.startsWith("=") ? raw.slice(1) : raw };
		}
		if (RSYNC_SHORT_OPTIONS_WITH_ARG.has(opt)) return { matched: false };
	}
	return { matched: false };
}

function isForeignRepoPath(
	rawPath: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	if (!rawPath || rawPath === CWD_UNKNOWN) return false;
	const trimmed = rawPath.trim();
	if (trimmed === UNRESOLVED_PATH) return true;
	if (!trimmed || trimmed === "/dev/null" || /^\/dev\/fd\/\d+$/.test(trimmed)) return false;
	const resolved = isAbsolute(trimmed) ? trimmed : resolve(currentCwd, trimmed);
	return isWorktreeOutOfBoundsWritePath(resolved, baseCwd, true, repoRoot, ownWorktreesDir);
}

function gitSubcommandHasCommandExecutionOption(sub: string, args: string[]): boolean {
	const lower = sub.toLowerCase();
	let endOpts = false;
	for (const arg of args) {
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) break;
		if (lower === "grep") {
			if (arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (matchLongOptionPrefixName(name, "--open-files-in-pager", 4)) return true;
			} else if (arg.startsWith("-") && arg !== "-" && /^-[A-Za-z]*O/.test(arg)) {
				return true;
			}
			continue;
		}
		if (lower === "log" || lower === "show" || lower === "diff") {
			if (!arg.startsWith("--")) continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (
				matchLongOptionPrefixName(name, "--ext-diff", 5) ||
				matchLongOptionPrefixName(name, "--textconv", 7)
			) {
				return true;
			}
		}
	}
	return false;
}

const EXECUTABLE_GIT_CONFIG_KEYS = new Set([
	"core.fsmonitor",
	"diff.external",
	"core.sshcommand",
	"credential.helper",
	"core.editor",
	"core.pager",
	"core.hooksPath".toLowerCase(),
	"core.gitproxy",
	"core.askpass",
	"sequence.editor",
	"uploadpack.packobjectshook",
	"core.alternaterefscommand",
	"gpg.program",
]);

/** Git config keys whose values can execute an external command or shell. */
function isExecutableGitConfigKey(key: string): boolean {
	const normalized = key.trim().toLowerCase();
	if (EXECUTABLE_GIT_CONFIG_KEYS.has(normalized)) return true;
	return (
		/^pager\./.test(normalized) ||
		/^tar\..+\.command$/.test(normalized) ||
		/^merge\..+\.driver$/.test(normalized) ||
		/^diff\..+\.textconv$/.test(normalized) ||
		/^gpg\..+\.program$/.test(normalized) ||
		/^difftool\..+\.cmd$/.test(normalized) ||
		/^mergetool\..+\.cmd$/.test(normalized) ||
		/^filter\..+\.(?:clean|smudge|process)$/.test(normalized)
	);
}

/** Whether a shell expansion touched the config key rather than only its value. */
function gitConfigPairHasDynamicKey(
	rawWord: ShellWord | undefined,
	pairStart: number,
	eq: number,
): boolean {
	if (!rawWord?.expanded) return false;
	if (!rawWord.expansions || rawWord.expansions.length === 0) return true;
	return rawWord.expansions.some((expansion) => expansion.offset <= pairStart + eq);
}

/** Check `-c` and `--config-env` overrides for executable config commands that can write outside the worktree. */
function gitExecutableConfigMutatesForeign(
	rest: string[],
	subIdx: number,
	raw: readonly ShellWord[] | undefined,
	baseCwd: string,
	repoRoot: string | undefined,
	gitCwd: string,
	ownWorktreesDir: string | undefined,
	depth: number,
	env?: Map<string, string>,
	inherited?: InheritedGitConfig,
): boolean {
	for (let i = 0; i < subIdx; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		let pair: string | undefined;
		let rawWord: ShellWord | undefined;
		let pairStart = 0;
		let configEnv = false;
		if (arg === "-c" || arg === "--config-env") {
			pair = rest[i + 1];
			rawWord = raw?.[i + 1];
			configEnv = arg === "--config-env";
			i += 1;
		} else if (arg.startsWith("-c") && arg.length > 2) {
			pair = arg.slice(2);
			rawWord = raw?.[i];
			pairStart = 2;
		} else if (arg.startsWith("--config-env=")) {
			pair = arg.slice("--config-env=".length);
			rawWord = raw?.[i];
			pairStart = "--config-env=".length;
			configEnv = true;
		} else {
			if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) i += 1;
			continue;
		}
		if (pair === undefined) {
			if (rawWord?.expanded) return true;
			continue;
		}
		const marked = rawWord?.expanded === true || (rawWord?.expansions?.length ?? 0) > 0;
		const eq = pair.indexOf("=");
		if (eq <= 0) {
			if (marked) return true;
			continue;
		}
		const key = pair.slice(0, eq).trim().toLowerCase();
		if (!isExecutableGitConfigKey(key)) {
			if (marked && gitConfigPairHasDynamicKey(rawWord, pairStart, eq)) return true;
			continue;
		}
		if (configEnv) return true;
		if (marked || gitConfigPairHasDynamicKey(rawWord, pairStart, eq)) return true;
		const value = pair.slice(eq + 1);
		if (!isLiteralConfigValue(value)) return true;
		const body = value.startsWith("!") ? value.slice(1) : value;
		if (
			containsCrossWorktreeWriteCommandWithContext(
				body,
				baseCwd,
				repoRoot,
				depth + 1,
				ownWorktreesDir,
				inherited,
				env,
				gitCwd,
			)
		) {
			return true;
		}
	}
	return false;
}

function isReadOnlyGitAction(sub: string | undefined, args: string[]): boolean {
	if (!sub) return true;
	const lower = sub.toLowerCase();
	if (gitSubcommandHasCommandExecutionOption(lower, args)) return false;
	if (CROSS_WT_GIT_READONLY_SUBCOMMANDS.has(lower)) return true;
	if (lower === "worktree") {
		const action = args.find((a) => a && !a.startsWith("-"));
		return action === "list";
	}
	if (lower === "reflog") {
		const action = args.find((a) => a && !a.startsWith("-"));
		return !action || action === "show";
	}
	if (lower === "remote") {
		const action = args.find((a) => a && !a.startsWith("-"));
		return !action || action === "show" || action === "get-url";
	}
	if (lower === "symbolic-ref") {
		let positionals = 0;
		for (const arg of args) {
			if (arg === "-d" || arg === "--delete") return false;
			if (!arg.startsWith("-")) positionals += 1;
		}
		return positionals <= 1;
	}
	if (lower === "branch") {
		let hasReadFlag = false;
		let positionals = 0;
		for (const arg of args) {
			if (arg === "--") break;
			if (arg.startsWith("-")) {
				if (CROSS_WT_GIT_BRANCH_MUTATE_RE.test(arg)) return false;
				if (CROSS_WT_GIT_BRANCH_READ_RE.test(arg)) hasReadFlag = true;
			} else {
				positionals += 1;
			}
		}
		return positionals === 0 || hasReadFlag;
	}
	if (lower === "tag") {
		let hasReadFlag = false;
		let positionals = 0;
		for (const arg of args) {
			if (arg === "--") break;
			if (arg.startsWith("-")) {
				if (CROSS_WT_GIT_TAG_MUTATE_RE.test(arg)) return false;
				if (CROSS_WT_GIT_TAG_READ_RE.test(arg)) hasReadFlag = true;
			} else {
				positionals += 1;
			}
		}
		return positionals === 0 || hasReadFlag;
	}
	if (lower === "config") {
		let hasReadAction = false;
		for (const arg of args) {
			if (arg === "--") break;
			if (CROSS_WT_GIT_CONFIG_MUTATE_RE.test(arg)) return false;
			if (CROSS_WT_GIT_CONFIG_READ_SET.has(arg)) hasReadAction = true;
		}
		return hasReadAction;
	}
	return false;
}

/** Inspect executable `GIT_*` env values of a git invocation as nested shell commands. */
function executableGitEnvMutatesForeign(
	env: Map<string, string> | undefined,
	baseCwd: string,
	repoRoot: string | undefined,
	gitCwd: string,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (!env) return false;
	for (const name of EXECUTABLE_GIT_ENV_VARS) {
		const value = env.get(name);
		if (value === undefined) continue;
		if (value === DYNAMIC_EXECUTABLE_GIT_ENV_VALUE) return true;
		if (
			containsCrossWorktreeWriteCommandWithContext(
				value,
				baseCwd,
				repoRoot,
				depth + 1,
				ownWorktreesDir,
				undefined,
				undefined,
				gitCwd,
			)
		) {
			return true;
		}
	}
	return false;
}

function tokensMutateForeignGit(
	cmd: string,
	rest: string[],
	env: Map<string, string> | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
	raw?: readonly ShellWord[],
	inherited?: InheritedGitConfig,
	hops = 0,
	depth = 0,
	ctx?: ShellVarContext,
): boolean {
	if (cmd !== "git" && cmd !== "git.exe") return false;
	let gitCwd = currentCwd;
	let unresolvedTargetDir = false;
	const targetDirs: string[] = [];
	const envWorkTree = env?.get("GIT_WORK_TREE");
	if (envWorkTree)
		targetDirs.push(
			isAbsolute(envWorkTree) ? envWorkTree : resolve(currentCwd, envWorkTree),
		);
	const envGitDir = env?.get("GIT_DIR");
	if (envGitDir)
		targetDirs.push(
			isAbsolute(envGitDir) ? envGitDir : resolve(currentCwd, envGitDir),
		);

	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		const rawWord = raw?.[i];
		if (!arg) {
			if (rawWord?.expanded) unresolvedTargetDir = true;
			continue;
		}
		if (arg === "--") break;
		if (!arg.startsWith("-")) break;
		const resolvedArg = resolveWordText(rawWord, arg, ctx);
		if (rawWord?.expanded && resolvedArg === undefined) {
			if (
				arg.startsWith("-C") ||
				arg.startsWith("--work-tree") ||
				arg.startsWith("--git-dir")
			) {
				unresolvedTargetDir = true;
				continue;
			}
		}
		const effectiveArg = resolvedArg ?? arg;
		if (arg === "-C" && !rawWord?.expanded && i + 1 < rest.length) {
			const nextDir = resolveWordText(raw?.[i + 1], rest[i + 1]!, ctx);
			if (nextDir === undefined) unresolvedTargetDir = true;
			else gitCwd = isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
			i += 1;
			continue;
		}
		if (effectiveArg.startsWith("-C") && effectiveArg.length > 2) {
			const nextDir = effectiveArg.slice(2);
			gitCwd = isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
			continue;
		}
		if (
			(arg === "--work-tree" || arg === "--git-dir") &&
			!rawWord?.expanded &&
			i + 1 < rest.length
		) {
			const nextDir = resolveWordText(raw?.[i + 1], rest[i + 1]!, ctx);
			if (nextDir === undefined) unresolvedTargetDir = true;
			else
				targetDirs.push(
					isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir),
				);
			i += 1;
			continue;
		}
		if (
			effectiveArg.startsWith("--work-tree=") ||
			effectiveArg.startsWith("--git-dir=")
		) {
			const nextDir = effectiveArg.slice(effectiveArg.indexOf("=") + 1);
			targetDirs.push(isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir));
			continue;
		}
		if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) {
			i += 1;
		}
	}
	targetDirs.push(gitCwd);
	if (executableGitEnvMutatesForeign(env, baseCwd, repoRoot, gitCwd, ownWorktreesDir, depth)) return true;
	const subIdx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	const sub = subIdx >= 0 ? rest[subIdx] : undefined;
	const subArgs = subIdx >= 0 ? rest.slice(subIdx + 1) : [];
	if (
		subIdx >= 0 &&
		gitExecutableConfigMutatesForeign(
			rest,
			subIdx,
			raw,
			baseCwd,
			repoRoot,
			gitCwd,
			ownWorktreesDir,
			depth,
			env,
			inherited,
		)
	)
		return true;
	// A subcommand folded from an expansion cannot be trusted as a builtin: it could resolve to a foreign-writing alias.
	if (subIdx >= 0 && raw?.[subIdx]?.expanded) return true;
	// Git aliases (`-c alias.x=...`, configured aliases) can hide foreign mutations behind a non-builtin subcommand.
	if (
		sub &&
		!GIT_BUILTIN_SUBCOMMANDS.has(sub) &&
		!sub.includes("/") &&
		hops < ALIAS_MAX_HOPS
	) {
		const overrides = gitConfigOverrides(rest, env, raw, inherited);
		const alias = gitAliasLookup(
			sub,
			gitAliasScope(rest, subIdx, currentCwd),
			overrides,
			env,
		);
		if (alias !== undefined) {
			if ("unknown" in alias) return true;
			const value = alias.value.trim();
			if (!value) return false;
			const nested: InheritedGitConfig = {
				values: new Map(
					[...overrides.values].filter(([key]) => key.startsWith("alias.")),
				),
				unresolvedAliases: overrides.unresolvedAliases,
				configUnknown: overrides.configUnknown,
			};
			// `!command` aliases run through the shell; inspect the payload as a fresh shell command with the same alias table.
			if (value.startsWith("!")) {
				const payload = [value.slice(1).trim(), ...subArgs]
					.filter(Boolean)
					.join(" ");
				return containsCrossWorktreeWriteCommandWithContext(
					payload,
					baseCwd,
					repoRoot,
					depth + 1,
					ownWorktreesDir,
					nested,
					env,
					gitCwd,
					hops + 1,
				);
			}
			// A plain alias value that carries a `#`/`;` token never runs: git refuses the expansion.
			if (stripGitConfigComment(value) !== value) return false;
			const expanded = tokenizeSegment(value)[0] ?? [];
			const words = expanded.map((word) => word.text);
			const head = words[0];
			if (!head) return false;
			return tokensMutateForeignGit(
				"git",
				[...rest.slice(0, subIdx), head, ...words.slice(1), ...subArgs],
				env,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
				undefined,
				nested,
				hops + 1,
				depth,
				ctx,
			);
		}
	}
	// Inside an isolated worktree, `git worktree <add|remove|move|prune|lock|unlock|repair>` mutates repo-wide worktree state across siblings even without `-C`.
	if (sub?.toLowerCase() === "worktree" && !isReadOnlyGitAction(sub, subArgs))
		return true;
	const subRaw = raw?.slice(subIdx + 1);
	const loweredSub = sub?.toLowerCase();
	if (loweredSub && gitSubcommandHasCommandExecutionOption(loweredSub, subArgs)) return true;
	if (
		loweredSub === "archive" ||
		loweredSub === "diff" ||
		loweredSub === "show" ||
		loweredSub === "log" ||
		loweredSub === "format-patch" ||
		loweredSub === "fast-export" ||
		loweredSub === "fast-import"
	) {
		const outputTargets = gitOutputOptionTargets(loweredSub, subArgs, subRaw, ctx);
		if (outputTargets.length > 0) {
			if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
			for (const target of outputTargets) {
				if (target.unresolved) return true;
				if (target.value === undefined) continue;
				const resolvedTarget = isAbsolute(target.value)
					? target.value
					: resolve(gitCwd, target.value);
				if (
					isForeignRepoPath(
						resolvedTarget,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
			if (isForeignRepoPath(gitCwd, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
	}
	if (loweredSub === "bundle") {
		const bundleTarget = gitBundleCreateTarget(subArgs, subRaw, ctx);
		if (bundleTarget?.unresolved) return true;
		if (bundleTarget?.value !== undefined) {
			if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
			const resolvedTarget = isAbsolute(bundleTarget.value)
				? bundleTarget.value
				: resolve(gitCwd, bundleTarget.value);
			if (
				isForeignRepoPath(
					resolvedTarget,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	if (loweredSub === "init") {
		if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
		for (const target of gitInitTargetDirectories(subArgs, subRaw, ctx)) {
			if (target.unresolved) return true;
			if (target.value === undefined) continue;
			const dir = isAbsolute(target.value)
				? target.value
				: resolve(gitCwd, target.value);
			if (
				isForeignRepoPath(
					dir,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	if (loweredSub === "config") {
		const config = parseGitConfigArgs(subArgs, subRaw, ctx);
		if (
			!config.readOnly &&
			gitPathOptionTargetsHitForeign(
				config.fileTargets,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (loweredSub === "credential-store") {
		const credentialStore = parseGitCredentialStoreArgs(subArgs, subRaw, ctx);
		if (
			credentialStore.action?.toLowerCase() !== "get" &&
			gitPathOptionTargetsHitForeign(
				credentialStore.fileTargets,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (loweredSub === "checkout-index") {
		const prefixTargets = parseGitCheckoutIndexPrefixTargets(subArgs, subRaw, ctx);
		if (
			gitPathOptionTargetsHitForeign(
				prefixTargets,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (sub?.toLowerCase() === "clone") {
		const cloneTargets = parseGitCloneTargets(subArgs, subRaw, ctx);
		const cloneTarget = cloneTargets.directory;
		if (cloneTarget?.unresolved) return true;
		if (cloneTarget?.value !== undefined) {
			const target = isAbsolute(cloneTarget.value)
				? cloneTarget.value
				: resolve(gitCwd, cloneTarget.value);
			if (
				isForeignRepoPath(
					target,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		if (
			gitPathOptionTargetsHitForeign(
				cloneTargets.separateGitDirs,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (sub?.toLowerCase() === "apply") {
		for (const target of gitApplyDirectoryTargets(subArgs, subRaw, ctx)) {
			if (target.unresolved) return true;
			if (target.value === undefined) continue;
			const dir = isAbsolute(target.value)
				? target.value
				: resolve(gitCwd, target.value);
			if (
				isForeignRepoPath(
					dir,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	const targetsForeign =
		unresolvedTargetDir ||
		targetDirs.some((dir) =>
			isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		);
	if (!targetsForeign) return false;
	return !isReadOnlyGitAction(sub, subArgs);
}

/** True when `&` belongs to a `>&` redirection (e.g. `>&2` / `>& file`), not a command separator. */
function isUnescapedAmpersandAfterGreaterThan(text: string, index: number): boolean {
	if (index <= 0 || text[index - 1] !== ">") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && text[i] === "\\"; i--) backslashes += 1;
	return backslashes % 2 === 0;
}

function isFdDuplicateWord(word: string): boolean {
	return /^(?:\d+|-)$/.test(word);
}

/** Extract unquoted shell output-redirection targets (`>`, `>>`, `>|`, `>&file`) from a raw command segment without false-positiving on quoted `>` characters. */
function extractUnquotedOutputRedirectTargets(segment: string): string[] {
	const targets: string[] = [];
	let quote = 0; // 0 = outside, 1 = single quote, 2 = double quote
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				i += 1;
				continue;
			}
			if (ch === '"') quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			i += 1;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			continue;
		}
		if (ch !== ">") continue;
		// Skip process substitution `>(...)`.
		if (next === "(") continue;
		// Advance past `>>` or `>|`.
		while (segment[i + 1] === ">" || segment[i + 1] === "|") i += 1;
		let j = i + 1;
		while (j < segment.length && /\s/.test(segment[j]!)) j += 1;
		// `>&word` only duplicates an fd when `word` is digits or `-`; otherwise bash writes to `word`.
		const ampersandRedirect = segment[j] === "&";
		if (ampersandRedirect) {
			j += 1;
			while (j < segment.length && /\s/.test(segment[j]!)) j += 1;
		}
		let word = "";
		let wQuote = 0;
		while (j < segment.length) {
			const c = segment[j]!;
			const cn = segment[j + 1];
			if (wQuote === 1) {
				if (c === "'") wQuote = 0;
				else word += c;
				j += 1;
				continue;
			}
			if (wQuote === 2) {
				if (c === "\\" && cn !== undefined) {
					word += cn;
					j += 2;
					continue;
				}
				if (c === '"') wQuote = 0;
				else word += c;
				j += 1;
				continue;
			}
			if (c === "\\" && cn !== undefined) {
				word += cn;
				j += 2;
				continue;
			}
			if (c === "'") {
				wQuote = 1;
				j += 1;
				continue;
			}
			if (c === '"') {
				wQuote = 2;
				j += 1;
				continue;
			}
			if (/[\s;&|<>()]/.test(c)) break;
			word += c;
			j += 1;
		}
		if (ampersandRedirect && isFdDuplicateWord(word)) {
			i = j - 1;
			continue;
		}
		if (word) targets.push(word);
		i = j - 1;
	}
	return targets;
}

function isOutputRedirectOperator(token: string): boolean {
	return /^(?:\d+|&)?(?:>>?\|?)$/.test(token);
}

function stripLeadingRedirectionAmpersand(word: ShellWord | undefined, fallback: string): { arg: string; word?: ShellWord } {
	const arg = fallback.startsWith("&") ? fallback.slice(1) : fallback;
	if (!word) return { arg };
	if (!word.text.startsWith("&")) return { arg, word };
	const stripped: ShellWord = {
		...word,
		text: word.text.slice(1),
		expansions: word.expansions?.map((expansion) => ({ ...expansion, offset: Math.max(0, expansion.offset - 1) })),
	};
	return { arg, word: stripped };
}

function tokenOutputRedirectTargets(
	rest: readonly string[],
	raw?: readonly ShellWord[],
): Array<{ arg: string; word?: ShellWord }> {
	const targets: Array<{ arg: string; word?: ShellWord }> = [];
	for (let i = 0; i < rest.length; i++) {
		const isRedirect = raw?.[i]
			? raw[i]!.redirectOperator === true
			: isOutputRedirectOperator(rest[i]!);
		if (!isRedirect) continue;
		const target = rest[i + 1];
		if (target === undefined) continue;
		if (target === "&") {
			const following = rest[i + 2];
			if (following === undefined) {
				i += 1;
				continue;
			}
			if (!isFdDuplicateWord(following)) {
				targets.push({ arg: following, word: raw?.[i + 2] });
			}
			i += 2;
			continue;
		}
		if (target.startsWith("&")) {
			const suffix = target.slice(1);
			if (!isFdDuplicateWord(suffix)) {
				targets.push(stripLeadingRedirectionAmpersand(raw?.[i + 1], target));
			}
			i += 1;
			continue;
		}
		targets.push({ arg: target, word: raw?.[i + 1] });
		i += 1;
	}
	return targets;
}

function resolveRestForParser(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): string[] {
	return rest.map(
		(arg, index) => resolveWordText(raw?.[index], arg, ctx) ?? UNRESOLVED_PATH,
	);
}

function commandProgramIsForeignOrMutates(
	program: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (program === undefined) return true;
	const trimmed = program.trim();
	if (!trimmed || trimmed === UNRESOLVED_PATH || trimmed.includes(UNRESOLVED_PATH)) return true;
	if (
		containsCrossWorktreeWriteCommandWithContext(
			trimmed,
			baseCwd,
			repoRoot,
			depth + 1,
			ownWorktreesDir,
			undefined,
			undefined,
			currentCwd,
		)
	)
		return true;
	for (const rawToken of (tokenizeSegment(trimmed)[0] ?? []).map((word) => word.text)) {
		if (!rawToken) continue;
		let token = rawToken;
		const eq = token.indexOf("=");
		if (eq > 0 && (token.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token))) {
			token = token.slice(eq + 1);
		}
		if (!token || token === UNRESOLVED_PATH || token.includes(UNRESOLVED_PATH)) return true;
		if (
			(token.includes("/") || token.includes("\\")) &&
			isForeignRepoPath(token, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
		)
			return true;
	}
	return false;
}

function hasUnresolvedOptionWord(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg || !arg.startsWith("-") || arg === "-" || arg === "--") continue;
		if (resolveWordText(raw?.[i], arg, ctx) === undefined) return true;
	}
	return false;
}

function devToolPathIsForeign(
	resolved: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	return resolved === undefined || resolved.trim() === "" || isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
}

function readDevToolOptionValue(
	arg: string,
	eq: number,
	raw: readonly ShellWord[] | undefined,
	rest: readonly string[],
	index: number,
	ctx: ShellVarContext | undefined,
): { resolved: string | undefined; consumed: boolean } {
	if (eq >= 0) {
		const resolvedArg = resolveWordText(raw?.[index], arg, ctx);
		return { resolved: resolvedArg === undefined ? undefined : resolvedArg.slice(eq + 1), consumed: false };
	}
	const next = rest[index + 1];
	if (next === undefined) return { resolved: undefined, consumed: false };
	return { resolved: resolveWordText(raw?.[index + 1], next, ctx), consumed: true };
}

function readDevToolRequiredPathValue(
	arg: string,
	eq: number,
	raw: readonly ShellWord[] | undefined,
	rest: readonly string[],
	index: number,
	ctx: ShellVarContext | undefined,
): { resolved: string | undefined; consumed: boolean } {
	if (eq >= 0) {
		const resolvedArg = resolveWordText(raw?.[index], arg, ctx);
		return { resolved: resolvedArg === undefined ? undefined : resolvedArg.slice(eq + 1), consumed: false };
	}
	const next = rest[index + 1];
	if (next === undefined || (next.startsWith("-") && next !== "-")) return { resolved: undefined, consumed: false };
	return { resolved: resolveWordText(raw?.[index + 1], next, ctx), consumed: true };
}

function readAttachedDevToolShortPathValue(
	arg: string,
	raw: readonly ShellWord[] | undefined,
	index: number,
	ctx: ShellVarContext | undefined,
): string | undefined {
	const resolvedArg = resolveWordText(raw?.[index], arg, ctx);
	if (resolvedArg === undefined) return undefined;
	const trimmed = resolvedArg.slice(2);
	return trimmed.startsWith("=") ? trimmed.slice(1) : trimmed;
}

const TSC_OUTPUT_OPTIONS = ["--outDir", "--outFile", "--tsBuildInfoFile", "--declarationDir", "--generateTrace"] as const;
const TSC_OUTPUT_PREFIX_MIN: Record<string, number> = {
	"--outDir": 6,
	"--outFile": 6,
	"--tsBuildInfoFile": 5,
	"--declarationDir": "--declaration".length + 1,
	"--generateTrace": "--generate".length,
};

function resolveTscOutputOption(name: string): string | undefined {
	const exact = TSC_OUTPUT_OPTIONS.find((option) => option === name);
	if (exact) return exact;
	const matches = TSC_OUTPUT_OPTIONS.filter((option) => option.startsWith(name));
	if (matches.length !== 1) return undefined;
	const matched = matches[0]!;
	return name.length >= (TSC_OUTPUT_PREFIX_MIN[matched] ?? matched.length) ? matched : undefined;
}

const BIOME_WRITE_FLAGS = new Set([
	"--write",
	"--apply",
	"--fix",
	"--write-safe",
	"--apply-safe",
	"--apply-unsafe",
	"--suppress",
]);
const BIOME_OPTS_WITH_VALUE = new Set([
	"--reporter",
	"--reporter-file",
	"--config-path",
	"--config-file",
	"--log-file",
	"--log-path",
	"--reason",
	"--log-level",
	"--log-kind",
	"--max-diagnostics",
	"--diagnostic-level",
	"--colors",
	"--files-max-size",
	"--indent-style",
	"--indent-width",
	"--line-width",
	"--line-ending",
	"--quote-style",
	"--jsx-quote-style",
	"--trailing-comma",
	"--semicolons",
	"--arrow-parentheses",
	"--bracket-spacing",
	"--attribute-position",
	"--bracket-same-line",
	"--vcs-default-branch",
	"--formatter-enabled",
	"--linter-enabled",
	"--assist-enabled",
	"--enabled-rules",
	"--only",
	"--skip",
]);
const PRETTIER_OPTS_WITH_VALUE = new Set([
	"--config",
	"--ignore-path",
	"--parser",
	"--plugin",
	"--plugin-search-dir",
	"--stdin-filepath",
	"--cache-location",
	"--cache-strategy",
	"--log-level",
	"--loglevel",
	"--arrow-parens",
	"--prose-wrap",
	"--quote-props",
	"--trailing-comma",
	"--end-of-line",
	"--html-whitespace-sensitivity",
	"--embedded-language-formatting",
	"--vue-indent-script-and-style",
]);
const OXLINT_FIX_FLAGS = new Set(["--fix", "--fix-suggestions", "--fix-dangerously"]);
const OXLINT_OPTS_WITH_VALUE = new Set([
	"--config",
	"--ignore-pattern",
	"--ignore-path",
	"--format",
	"--max-warnings",
	"--rules",
	"--plugin",
	"--tsconfig",
	"--deny",
	"--allow",
	"--warn",
]);

function devToolMutatesForeignPath(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	const isForeign = (resolved: string | undefined): boolean =>
		devToolPathIsForeign(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir);

	if (cmd === "tsc" || cmd === "tsgo") {
		let noEmit = false;
		let explicitOutput = false;
		const inputIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--noEmit") {
					if (eq >= 0) noEmit = arg.slice(eq + 1).toLowerCase() !== "false";
					else if (rest[i + 1] !== undefined && /^(?:true|false)$/i.test(rest[i + 1]!)) {
						noEmit = rest[++i]!.toLowerCase() === "true";
					} else noEmit = true;
					continue;
				}
				const outputOption = resolveTscOutputOption(name);
				if (outputOption) {
					if (outputOption === "--outDir" || outputOption === "--outFile") explicitOutput = true;
					if (outputOption === "--generateTrace") {
						const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
						if (value.consumed) i += 1;
						if (isForeign(value.resolved)) return true;
						continue;
					}
					const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (name === "--project" || (name.length >= 6 && "--project".startsWith(name))) {
					const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				if (arg === "-p") {
					const next = rest[i + 1];
					const resolved = next === undefined ? undefined : resolveWordText(raw?.[i + 1], next, ctx);
					if (next !== undefined) i += 1;
					if (isForeign(resolved)) return true;
					continue;
				}
				if (arg.startsWith("-p") && arg.length > 2) {
					const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
					if (resolvedArg === undefined) return true;
					const trimmed = resolvedArg.slice(2);
					if (isForeign(trimmed.startsWith("=") ? trimmed.slice(1) : trimmed)) return true;
					continue;
				}
				continue;
			}
			inputIndices.push(i);
		}
		if (noEmit || explicitOutput) return false;
		for (const idx of inputIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "biome") {
		let subcommand: string | undefined;
		let writeMode = false;
		const operandIndices: number[] = [];
		const configPaths: Array<string | undefined> = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg && !raw?.[i]?.expanded) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (BIOME_WRITE_FLAGS.has(name)) writeMode = true;
				if (name === "--reporter-file" || name === "--log-file" || name === "--log-path") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (name === "--config-path" || name === "--config-file") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					configPaths.push(value.resolved);
					continue;
				}
				if (BIOME_OPTS_WITH_VALUE.has(name) && eq < 0 && i + 1 < rest.length && !rest[i + 1]!.startsWith("-")) i += 1;
				continue;
			}
			if (subcommand === undefined) {
				subcommand = arg;
				continue;
			}
			operandIndices.push(i);
		}
		const writeSubcommand =
			subcommand === "init" ||
			(writeMode && (subcommand === "format" || subcommand === "check" || subcommand === "lint"));
		if (writeSubcommand) {
			for (const idx of operandIndices) {
				if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
			}
		}
		const migrateWrite = subcommand === "migrate" && writeMode;
		if ((migrateWrite || writeSubcommand) && configPaths.length > 0) {
			for (const configPath of configPaths) {
				if (isForeign(configPath)) return true;
			}
		}
		return false;
	}

	if (cmd === "vitest" || cmd === "jest") {
		const isVitest = cmd === "vitest";
		let updateMode = false;
		let endOpts = false;
		const operandIndices: number[] = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg && !raw?.[i]?.expanded) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") {
				operandIndices.push(i);
				continue;
			}
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (!arg.startsWith("--") && arg.slice(1).includes("u")) updateMode = true;
			if (name === "--update" || name === "--updateSnapshot") {
				updateMode = eq >= 0 ? arg.slice(eq + 1).toLowerCase() !== "false" : true;
				continue;
			}
			if (isVitest) {
				if (arg === "-r") {
					const next = rest[i + 1];
					if (next === undefined || next.startsWith("-")) continue;
					const resolved = resolveWordText(raw?.[i + 1], next, ctx);
					i += 1;
					if (isForeign(resolved)) return true;
					continue;
				}
				if (name === "-r") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (arg.startsWith("-r") && !arg.startsWith("--") && arg.length > 2) {
					if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
					continue;
				}
				if (name === "--dir" || name === "--root" || name === "--attachmentsDir" || name === "--attachments-dir") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
			} else if (name === "--rootDir" || name === "--cacheDirectory") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			const writesOutput =
				name === "--outputFile" ||
				name.startsWith("--outputFile.") ||
				name === "--coverage.reportsDirectory" ||
				name === "--coverage.reports-directory" ||
				name === "--coverageDirectory" ||
				name === "--reportsDirectory";
			if (!writesOutput) continue;
			const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
			if (value.consumed) i += 1;
			if (isForeign(value.resolved)) return true;
		}
		if (updateMode) {
			for (const idx of operandIndices) {
				if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "eslint") {
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--fix") fixMode = true;
				if (name === "--cache-location") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
				} else if (name === "-o" || name === "--output-file") {
					const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
				} else if (arg.startsWith("-o") && arg.length > 2 && !arg.startsWith("--")) {
					const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
					if (resolvedArg === undefined) return true;
					if (isForeign(resolvedArg.slice(2))) return true;
				}
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "prettier") {
		let writeMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (arg === "--write" || (!arg.startsWith("--") && arg.slice(1).includes("w"))) writeMode = true;
				if (name === "--cache-location") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
				} else if (PRETTIER_OPTS_WITH_VALUE.has(name) && eq < 0 && i + 1 < rest.length) {
					i += 1;
				}
				continue;
			}
			operandIndices.push(i);
		}
		if (!writeMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "oxlint") {
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (OXLINT_FIX_FLAGS.has(name)) fixMode = true;
				if (OXLINT_OPTS_WITH_VALUE.has(name) && eq < 0 && i + 1 < rest.length) i += 1;
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "esbuild") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (name === "--outfile" || name === "--outdir" || name === "--metafile" || name === "--outbase") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
			}
		}
		return false;
	}

	if (cmd === "rollup") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (name === "-o" || name === "--file" || name === "-d" || name === "--dir") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (name === "-c" || name === "--config") {
				if (eq >= 0) {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (isForeign(value.resolved)) return true;
				} else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("-")) {
					const resolved = resolveWordText(raw?.[i + 1], rest[i + 1]!, ctx);
					i += 1;
					if (isForeign(resolved)) return true;
				}
				continue;
			}
			if (
				eq < 0 &&
				arg.length > 2 &&
				!arg.startsWith("--") &&
				(arg.startsWith("-o") || arg.startsWith("-d") || arg.startsWith("-c"))
			) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "webpack" || cmd === "webpack-cli") {
		const webpackOutputFilenameIsUnsafe = (resolved: string | undefined): boolean => {
			if (resolved === undefined) return true;
			if (resolved.includes("..")) return true;
			if (isForeign(resolved)) return true;
			if (!isAbsolute(resolved)) return false;
			const ownRoot = resolve(baseCwd);
			const abs = resolve(resolved);
			return abs !== ownRoot && !abs.startsWith(`${ownRoot}/`);
		};
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			const isOutputFilenameOption =
				name === "--output-filename" ||
				(name.startsWith("--output-") && name.endsWith("-filename"));
			if (isOutputFilenameOption) {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (webpackOutputFilenameIsUnsafe(value.resolved)) return true;
				continue;
			}
			if (
				name === "--output-path" ||
				name === "--output" ||
				name === "-o" ||
				name === "--config" ||
				name === "-c"
			) {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && (arg.startsWith("-o") || arg.startsWith("-c"))) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "swc") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (
				name === "-o" ||
				name === "--out-file" ||
				name === "-d" ||
				name === "--out-dir" ||
				name === "-c" ||
				name === "--config-file" ||
				name === "--config" ||
				name === "-C"
			) {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (
				eq < 0 &&
				arg.length > 2 &&
				!arg.startsWith("--") &&
				(arg.startsWith("-o") || arg.startsWith("-d") || arg.startsWith("-c") || arg.startsWith("-C"))
			) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "babel") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (name === "-o" || name === "--out-file" || name === "-d" || name === "--out-dir") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && (arg.startsWith("-o") || arg.startsWith("-d"))) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "stylelint") {
		const optsWithValue = new Set([
			"--config",
			"-c",
			"--config-basedir",
			"--custom-formatter",
			"--formatter",
			"--ignore-pattern",
			"--ignore-path",
			"--stdin-filename",
			"--max-warnings",
			"--cache-strategy",
		]);
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--fix") fixMode = true;
				if (name === "--output-file" || name === "-o" || name === "--cache-location") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-o")) {
					if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
					continue;
				}
				if (optsWithValue.has(name) && eq < 0 && i + 1 < rest.length) i += 1;
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (
		cmd === "markdownlint" ||
		cmd === "markdownlint.exe" ||
		cmd === "markdownlint-cli2" ||
		cmd === "markdownlint-cli2.exe"
	) {
		const optsWithValue = new Set(["--config", "-c", "--ignore", "-i", "--ignore-path", "--rules", "-r", "--rulesdir"]);
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--fix") fixMode = true;
				if (name === "--output" || name === "-o") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-o")) {
					if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
					continue;
				}
				if (optsWithValue.has(name) && eq < 0 && i + 1 < rest.length) i += 1;
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "vite") {
		const optsWithValue = new Set([
			"--base",
			"--mode",
			"-m",
			"--host",
			"-H",
			"--port",
			"-p",
			"--filter",
			"-f",
			"--logLevel",
			"-l",
			"--assetsDir",
			"--sourcemap",
			"--minify",
			"--target",
			"--configLoader",
			"--app",
			"--debug",
			"-d",
		]);
		const viteSubcommands = new Set(["build", "dev", "optimize", "preview"]);
		let endOpts = false;
		const outDirs: Array<string | undefined> = [];
		const configs: Array<string | undefined> = [];
		const optionRoots: Array<string | undefined> = [];
		const positionals: Array<{ text: string; resolved: string | undefined }> = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg && !raw?.[i]?.expanded) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--outDir") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					outDirs.push(value.resolved);
					continue;
				}
				if (name === "--root" || name === "-r") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					optionRoots.push(value.resolved);
					continue;
				}
				if (name === "--config" || name === "-c") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					configs.push(value.resolved);
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-c")) {
					configs.push(readAttachedDevToolShortPathValue(arg, raw, i, ctx));
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-r")) {
					optionRoots.push(readAttachedDevToolShortPathValue(arg, raw, i, ctx));
					continue;
				}
				if (optsWithValue.has(name) && eq < 0 && rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("-")) i += 1;
				continue;
			}
			positionals.push({ text: arg, resolved: resolveWordText(raw?.[i], arg, ctx) });
		}
		const first = positionals[0];
		const firstText = first?.resolved ?? first?.text;
		const hasKnownSubcommand = firstText !== undefined && viteSubcommands.has(firstText);
		const subcommand = hasKnownSubcommand ? firstText : undefined;
		const positionalRoot = hasKnownSubcommand ? positionals[1] : first;
		const explicitRoots: Array<string | undefined> = [...optionRoots];
		if (positionalRoot) explicitRoots.push(positionalRoot.resolved);
		for (const root of explicitRoots) {
			if (isForeign(root)) return true;
		}
		const primaryRoot = positionalRoot ? positionalRoot.resolved : optionRoots.at(-1);
		const effectiveRoot = primaryRoot ?? currentCwd;
		const rootAbs = isAbsolute(effectiveRoot) ? effectiveRoot : resolve(currentCwd, effectiveRoot);
		if (subcommand === "build") {
			if (isForeign(resolve(rootAbs, "dist"))) return true;
			for (const path of outDirs) {
				if (path === undefined || path.trim() === "") return true;
				const resolvedOutDir = isAbsolute(path) ? path : resolve(rootAbs, path);
				if (isForeign(resolvedOutDir)) return true;
			}
			for (const path of configs) if (isForeign(path)) return true;
		} else if (subcommand === "dev" || subcommand === "optimize" || subcommand === undefined) {
			if (isForeign(resolve(rootAbs, "node_modules", ".vite"))) return true;
		}
		return false;
	}

	return false;
}

function tokensMutateForeignFiles(
	cmd: string,
	rest: string[],
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	segment?: string,
	ownWorktreesDir?: string,
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
	depth = 0,
): boolean {
	if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return true;
	if (segment) {
		for (const target of extractUnquotedOutputRedirectTargets(segment)) {
			if (
				isForeignRepoPath(
					target,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	for (const target of tokenOutputRedirectTargets(rest, raw)) {
		const resolved = resolveWordText(target.word, target.arg, ctx);
		if (resolved === undefined) return true;
		if (
			isForeignRepoPath(
				resolved,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (cmd === "uniq" || cmd === "xxd") {
		const output = secondPositionalOutputTarget(
			rest,
			raw,
			ctx,
			cmd === "uniq" ? UNIQ_OPTION_SPEC : XXD_OPTION_SPEC,
		);
		if (!output) return false;
		if (output.unresolved) return true;
		return (
			output.value !== undefined &&
			isForeignRepoPath(output.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
		);
	}
	if (cmd === "printf") return printfAssignsDangerousVar(rest, raw, ctx);
	if (cmd === "iconv" || cmd === "shuf") {
		const spec = cmd === "iconv" ? ICONV_OPTION_SPEC : SHUF_OPTION_SPEC;
		for (const target of simpleOutputOptionTargets(rest, raw, ctx, spec)) {
			if (target.unresolved) return true;
			if (
				target.value !== undefined &&
				isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "csplit") {
		let endOpts = false;
		let fileSeen = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const prefixMatch = matchLongOptionPrefix(arg, "--prefix", 4);
				if (arg === "-f" || (prefixMatch.matched && prefixMatch.takesNext)) {
					const next = rest[i + 1];
					if (next === undefined) continue;
					const resolved = resolveWordText(raw?.[i + 1], next, ctx);
					if (resolved === undefined) return true;
					if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
					i += 1;
					continue;
				}
				if ((prefixMatch.matched && !prefixMatch.takesNext) || (arg.startsWith("-f") && arg.length > 2)) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					const target = prefixMatch.matched ? resolved.slice(arg.indexOf("=") + 1) : resolved.slice(2);
					if (isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
					continue;
				}
				continue;
			}
			if (fileSeen) continue;
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			fileSeen = true;
			if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (cmd === "less" || cmd === "more") {
		if (lessMoreUsesUnsafePlusArgument(rest)) return true;
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		for (const target of parseLessMoreLogTargets(resolveRestForParser(rest, raw, ctx))) {
			if (
				target === UNRESOLVED_PATH ||
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "tree") {
		for (const target of simpleOutputOptionTargets(rest, raw, ctx, TREE_OPTION_SPEC)) {
			if (target.unresolved) return true;
			if (
				target.value !== undefined &&
				isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "gpg" || cmd === "gpg2") {
		const parsed = parseCommandArgs(rest, raw, ctx, GPG_OPTION_SPEC);
		let hasExplicitOutput = false;
		for (const option of parsed.options) {
			if (option.kind === "long" && option.name === "--log-file") {
				if (!option.value) continue;
				if (option.value.unresolved) return true;
				if (
					option.value.value !== undefined &&
					isForeignRepoPath(option.value.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
				)
					return true;
				continue;
			}
			const isOutput =
				(option.kind === "short" && option.name === "o") ||
				(option.kind === "long" && option.name === "--output");
			if (!isOutput) continue;
			hasExplicitOutput = true;
			if (!option.value) continue;
			if (option.value.unresolved) return true;
			if (
				option.value.value !== undefined &&
				isForeignRepoPath(option.value.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		if (hasExplicitOutput) return false;
		const implicitOutput = parsed.options.some((option) =>
			option.kind === "short"
				? GPG_IMPLICIT_OUTPUT_SHORT_FLAGS.has(option.name)
				: GPG_IMPLICIT_OUTPUT_LONG_FLAGS.has(option.name),
		);
		if (!implicitOutput) return false;
		for (const input of parsed.positionals) {
			if (input.unresolved) return true;
			if (input.value === undefined || input.value === "-") continue;
			if (isForeignRepoPath(input.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (cmd === "openssl") {
		let endOpts = false;
		let createSerial = false;
		let serialOptionSeen = false;
		let caTarget: ResolvedOptionTarget | undefined;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts) continue;
			let matchedWriteOption = false;
			for (const option of OPENSSL_WRITE_FILE_OPTIONS) {
				if (arg === option) {
					matchedWriteOption = true;
					if (option === "-CAserial") serialOptionSeen = true;
					const next = rest[i + 1];
					if (next !== undefined) {
						const target = resolveOptionTarget(raw?.[i + 1], next, ctx, 0);
						if (target.unresolved) return true;
						if (
							target.value !== undefined &&
							isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
						)
							return true;
						i += 1;
					}
					break;
				}
				if (arg.startsWith(`${option}=`)) {
					matchedWriteOption = true;
					if (option === "-CAserial") serialOptionSeen = true;
					const target = resolveOptionTarget(raw?.[i], arg, ctx, option.length + 1);
					if (target.unresolved) return true;
					if (
						target.value !== undefined &&
						isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
					)
						return true;
					break;
				}
			}
			if (matchedWriteOption) continue;
			if (arg === "-CA") {
				const next = rest[i + 1];
				if (next !== undefined) {
					caTarget = resolveOptionTarget(raw?.[i + 1], next, ctx, 0);
					i += 1;
				}
				continue;
			}
			if (arg.startsWith("-CA=")) {
				caTarget = resolveOptionTarget(raw?.[i], arg, ctx, "-CA=".length);
				continue;
			}
			if (arg === "-CAcreateserial") createSerial = true;
		}
		if (createSerial && !serialOptionSeen && caTarget) {
			if (caTarget.unresolved) return true;
			if (
				caTarget.value !== undefined &&
				isForeignRepoPath(caTarget.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "yq") {
		const parsed = parseCommandArgs(rest, raw, ctx, YQ_OPTION_SPEC);
		const splitOutput = parsed.options.some(
			(option) =>
				(option.kind === "short" && option.name === "s") ||
				(option.kind === "long" && option.name === "--split-exp"),
		);
		// Split output filenames come from the YAML document/expression, so the write target cannot be proven local.
		if (splitOutput) return true;
		const inPlace = parsed.options.some(
			(option) =>
				(option.kind === "short" && option.name === "i") ||
				(option.kind === "long" && (option.name === "--inplace" || option.name === "--in-place")),
		);
		if (!inPlace) return false;
		for (const file of parsed.positionals.slice(1)) {
			if (file.unresolved) return true;
			if (file.value !== undefined && isForeignRepoPath(file.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) {
				return true;
			}
		}
		return false;
	}
	if (cmd === "mktemp") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				if (arg === "-t" || arg === "--suffix") {
					if (rest[i + 1] !== undefined) i += 1;
					continue;
				}
				if (arg.startsWith("--suffix=")) continue;
				const tmpdirMatch = matchLongOptionPrefix(arg, "--tmpdir", 4);
				if (arg === "-p" || (tmpdirMatch.matched && tmpdirMatch.takesNext)) {
					const next = rest[i + 1];
					if (next !== undefined) {
						const resolved = resolveWordText(raw?.[i + 1], next, ctx);
						if (resolved === undefined) return true;
						if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
						i += 1;
					}
					continue;
				}
				if (tmpdirMatch.matched && !tmpdirMatch.takesNext) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					if (
						isForeignRepoPath(
							resolved.slice(arg.indexOf("=") + 1),
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
				if (arg.startsWith("-p") && arg.length > 2) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					if (
						isForeignRepoPath(
							resolved.slice(2),
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
				continue;
			}
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (CROSS_WT_COMPRESSION_COMMANDS.has(cmd)) {
		if (compressorIsReadOnly(cmd, rest)) return false;
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				if (arg === "-o" || arg === "--output") {
					const next = rest[i + 1];
					if (next !== undefined) {
						const resolved = resolveWordText(raw?.[i + 1], next, ctx);
						if (resolved === undefined) return true;
						if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
						i += 1;
					}
					continue;
				}
				if (arg.startsWith("--output=") || (arg.startsWith("-o") && arg.length > 2)) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					const target = arg.startsWith("--output=") ? resolved.slice("--output=".length) : resolved.slice(2);
					if (isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
					continue;
				}
				continue;
			}
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (CROSS_WT_INPLACE_MUTATORS.has(cmd)) {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-")) continue;
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (
				isForeignRepoPath(
					resolved,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (cmd === "mv") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
			if (resolvedArg === undefined) return true;
			if (!endOpts) {
				const nextArg = rest[i + 1];
				const nextResolved =
					nextArg === undefined
						? undefined
						: resolveWordText(raw?.[i + 1], nextArg, ctx);
				const dirOpt = checkDirOption(
					"copy",
					resolvedArg,
					nextResolved ?? nextArg,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				);
				if (dirOpt.matched) {
					if (
						dirOpt.consumedNext &&
						nextArg !== undefined &&
						nextResolved === undefined
					)
						return true;
					if (dirOpt.foreign) return true;
					if (dirOpt.consumedNext) i += 1;
					continue;
				}
			}
			if (!endOpts && resolvedArg.startsWith("-")) continue;
			if (
				isForeignRepoPath(
					resolvedArg,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (CROSS_WT_COPY_MUTATORS.has(cmd)) {
		let endOpts = false;
		let installDirectoryMode = false;
		let rsyncRemoveSourceFiles = false;
		let targetDirectoryUsed = false;
		let linkMode = cmd === "ln";
		const operands: Array<{ text: string; unresolved: boolean }> = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
			if (resolvedArg === undefined) {
				if (arg.startsWith("-")) return true;
				operands.push({ text: UNRESOLVED_PATH, unresolved: true });
				continue;
			}
			if (!endOpts && cmd === "cp" && copyCreatesCrossWorktreeLink(resolvedArg)) {
				linkMode = true;
			}
			if (!endOpts && cmd === "install" && isInstallDirectoryOption(resolvedArg)) {
				installDirectoryMode = true;
			}
			if (!endOpts && cmd === "rsync") {
				if (matchLongOptionPrefix(resolvedArg, "--remove-source-files", 7).matched) {
					rsyncRemoveSourceFiles = true;
				}
				const rsyncRshOpt = matchRsyncRshOption(resolvedArg);
				if (rsyncRshOpt.matched) {
					if (rsyncRshOpt.takesNext) {
						const nextArg = rest[i + 1];
						if (nextArg === undefined) return true;
						const nextResolved = resolveWordText(raw?.[i + 1], nextArg, ctx);
						if (
							nextResolved === undefined ||
							commandProgramIsForeignOrMutates(
								nextResolved,
								currentCwd,
								baseCwd,
								repoRoot,
								ownWorktreesDir,
								depth,
							)
						)
							return true;
						i += 1;
					} else if (
						rsyncRshOpt.value !== undefined &&
						commandProgramIsForeignOrMutates(
							rsyncRshOpt.value,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
							depth,
						)
					)
						return true;
					continue;
				}
				const rsyncPathOpt = matchRsyncPathOption(resolvedArg);
				if (rsyncPathOpt.matched) {
					if (rsyncPathOpt.takesNext) {
						const nextArg = rest[i + 1];
						if (nextArg !== undefined) {
							const nextResolved = resolveWordText(raw?.[i + 1], nextArg, ctx);
							if (
								nextResolved === undefined ||
								isForeignRepoPath(
									nextResolved,
									currentCwd,
									baseCwd,
									repoRoot,
									ownWorktreesDir,
								)
							)
								return true;
							i += 1;
						}
					} else if (
						rsyncPathOpt.value !== undefined &&
						isForeignRepoPath(
							rsyncPathOpt.value,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
			}
			// `rsync` has no `-t`/`--target-directory` (its `-t` is `--times`, and `-m/-o/-g` are valueless switches).
			if (!endOpts && cmd !== "rsync") {
				const nextArg = rest[i + 1];
				const nextResolved =
					nextArg === undefined
						? undefined
						: resolveWordText(raw?.[i + 1], nextArg, ctx);
				const dirOpt = checkDirOption(
					"copy",
					resolvedArg,
					nextResolved ?? nextArg,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				);
				if (dirOpt.matched) {
					if (
						dirOpt.consumedNext &&
						nextArg !== undefined &&
						nextResolved === undefined
					)
						return true;
					if (dirOpt.foreign) return true;
					if (isCopyTargetDirectoryOption(resolvedArg)) targetDirectoryUsed = true;
					if (dirOpt.consumedNext) i += 1;
					continue;
				}
			}
			if (!endOpts && resolvedArg.startsWith("-")) continue;
			operands.push({ text: resolvedArg, unresolved: false });
		}
		if (linkMode) {
			for (const operand of operands) {
				if (
					operand.unresolved ||
					isForeignRepoPath(
						operand.text,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
			if (operands.length === 1 && !targetDirectoryUsed) {
				if (
					currentCwd === CWD_UNKNOWN ||
					isForeignRepoPath(
						currentCwd,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
			return false;
		}
		const dest = operands.at(-1);
		if (
			(cmd === "install" && installDirectoryMode) ||
			(cmd === "rsync" && rsyncRemoveSourceFiles)
		) {
			return operands.some(
				(operand) =>
					operand.unresolved ||
					isForeignRepoPath(
						operand.text,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					),
			);
		}
		return Boolean(
			dest &&
				(dest.unresolved ||
					isForeignRepoPath(
						dest.text,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)),
		);
	}
	if (cmd === "sed" || cmd === "perl") {
		const parsed = parseSedPerlArgs(cmd, rest);
		if (cmd === "sed") {
			for (const script of parsed.scripts) {
				const resolvedScript = resolveWordText(
					raw?.[script.index],
					rest[script.index]!,
					ctx,
				);
				if (resolvedScript === undefined) return true;
				const scriptText = resolvedScript.slice(script.prefixLength);
				const analysis = parseSedScript(scriptText);
				if (analysis.runsShellCommand) return true;
				for (const target of analysis.writeTargets) {
					if (
						isForeignRepoPath(
							target,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
				}
			}
		}
		if (!parsed.inPlace) return false;
		for (let k = 0; k < parsed.operandIndices.length; k++) {
			const idx = parsed.operandIndices[k]!;
			if (!parsed.programProvided && k === 0) continue;
			const resolved = resolveWordText(raw?.[idx], rest[idx]!, ctx);
			if (resolved === undefined) return true;
			if (
				isForeignRepoPath(
					resolved,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (cmd === "curl" || cmd === "wget") {
		const targets =
			cmd === "curl"
				? curlOutputTargets(rest, raw, ctx)
				: wgetOutputTargets(rest, raw, ctx);
		for (const target of targets) {
			if (target.unresolved) return true;
			if (
				target.value !== undefined &&
				isForeignRepoPath(
					target.value,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (cmd === "patch") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts) continue;
			const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
			if (resolvedArg === undefined) {
				if (arg.startsWith("-")) return true;
				continue;
			}
			const nextArg = rest[i + 1];
			const nextResolved =
				nextArg === undefined
					? undefined
					: resolveWordText(raw?.[i + 1], nextArg, ctx);
			const dirOpt = checkDirOption(
				"patch",
				resolvedArg,
				nextResolved ?? nextArg,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			);
			if (!dirOpt.matched) continue;
			if (
				dirOpt.consumedNext &&
				nextArg !== undefined &&
				nextResolved === undefined
			)
				return true;
			if (dirOpt.foreign) return true;
			if (dirOpt.consumedNext) i += 1;
		}
		return false;
	}
	const resolvedRest = resolveRestForParser(rest, raw, ctx);
	if (cmd === "scp") {
		const destination = scpDestinationPath(resolvedRest);
		if (destination === undefined || isScpRemotePath(destination)) return false;
		return isForeignRepoPath(destination, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
	}
	if (cmd === "tar") {
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		const parsed = parseTarArgs(resolvedRest);
		for (const program of parsed.commandPrograms) {
			if (
				commandProgramIsForeignOrMutates(
					program,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
					depth,
				)
			)
				return true;
		}
		if (parsed.listOnly) return false;
		if (
			parsed.dirTargets.some((dir) =>
				isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		) {
			return true;
		}
		return (
			parsed.archiveWriteMode &&
			parsed.fileTargets.some(
				(file) =>
					file !== "-" &&
					isForeignRepoPath(
						file,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					),
			)
		);
	}
	if (cmd === "fd") return hasFdExecOption(resolvedRest);
	if (cmd === "rg") return hasRgCommandExecutionOption(resolvedRest);
	if (cmd === "find") {
		return findMutatesForeignPath(
			resolvedRest,
			currentCwd,
			baseCwd,
			repoRoot,
			ownWorktreesDir,
		);
	}
	if (cmd === "sort") {
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		if (
			parseSortOutputTargets(resolvedRest).some((target) =>
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		)
			return true;
		const danger = parseSortDangerTargets(resolvedRest);
		if (
			danger.tempTargets.some((target) =>
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		)
			return true;
		return danger.compressPrograms.some((program) =>
			commandProgramIsForeignOrMutates(
				program,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
				depth,
			),
		);
	}
	if (cmd === "zip") {
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		for (const program of parseZipUnzipCommands(resolvedRest)) {
			if (
				commandProgramIsForeignOrMutates(
					program,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
					depth,
				)
			)
				return true;
		}
		const archive = parseZipArchiveTarget(resolvedRest);
		return (
			archive !== undefined &&
			isForeignRepoPath(archive, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
		);
	}
	if (cmd === "unzip") {
		const parsed = parseUnzipArgs(resolvedRest);
		return (
			!parsed.listOnly &&
			parsed.dirTargets.some((dir) =>
				isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		);
	}
	if (cmd === "cpio") {
		const cpioRest = rest.map((arg, index) =>
			resolveToolDirectoryWordValue(raw?.[index], arg, ctx, currentCwd) ?? UNRESOLVED_PATH,
		);
		if (
			rest.some(
				(arg, index) =>
					arg && arg.startsWith("-") && arg !== "-" && arg !== "--" && cpioRest[index] === UNRESOLVED_PATH,
			)
		)
			return true;
		const parsed = parseCpioArgs(cpioRest);
		if (parsed.missingOptionValue) return true;
		if (parsed.listOnly) return false;
		if (parsed.createMode && !parsed.extractMode && !parsed.passThrough) {
			return parsed.archiveTargets.some((target) =>
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			);
		}
		if (parsed.passThrough) {
			return [...parsed.positionalTargets, ...parsed.dirTargets].some((dir) =>
				isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			);
		}
		return parsed.dirTargets.some((dir) =>
			isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		);
	}
	if (cmd === "dd") {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg.startsWith("of=")) continue;
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (
				isForeignRepoPath(
					resolved.slice(3),
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (AWK_COMMANDS.has(cmd)) {
		const parsed = parseAwkArgs(resolvedRest);
		if (
			awkProgramMutatesForeignPath(
				parsed,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
				depth,
			)
		)
			return true;
		if (!parsed.inPlace) return false;
		const files = parsed.programProvided
			? parsed.operands
			: parsed.operands.slice(1);
		return files.some((file) =>
			isForeignRepoPath(file, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		);
	}
	if (devToolMutatesForeignPath(cmd, rest, raw, ctx, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
	return false;
}

const SED_SHORT_OPTS_WITH_ARG = new Set(["e", "f", "l"]);
const PERL_SHORT_OPTS_WITH_ARG = new Set(["e", "E", "F", "I", "M", "m"]);
const SED_LONG_OPTS_WITH_ARG = new Set(["--expression", "--file", "--line-length"]);

/** Parse sed/perl options enough to detect in-place edits without misreading option arguments as flags. */
interface SedScriptSource {
	text: string;
	index: number;
	prefixLength: number;
}

function parseSedPerlArgs(
	cmd: "sed" | "perl",
	rest: string[],
): {
	inPlace: boolean;
	operands: string[];
	operandIndices: number[];
	programProvided: boolean;
	programFromFile: boolean;
	scripts: SedScriptSource[];
} {
	let inPlace = false;
	let programProvided = false;
	let programFromFile = false;
	let endOpts = false;
	const operands: string[] = [];
	const operandIndices: number[] = [];
	const scripts: SedScriptSource[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (endOpts) {
			operands.push(arg);
			operandIndices.push(i);
			continue;
		}
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const sedInPlace =
				arg === "--in-place" ||
				arg.startsWith("--in-place=") ||
				(cmd === "sed" && matchLongOptionPrefix(arg, "--in-place", 3).matched);
			if (sedInPlace) inPlace = true;
			if (cmd === "sed" && arg === "--expression") {
				programProvided = true;
				const script = rest[i + 1];
				if (script !== undefined) {
					scripts.push({ text: script, index: i + 1, prefixLength: 0 });
					i += 1;
				}
				continue;
			}
			if (cmd === "sed" && arg.startsWith("--expression=")) {
				programProvided = true;
				scripts.push({
					text: arg.slice("--expression=".length),
					index: i,
					prefixLength: "--expression=".length,
				});
				continue;
			}
			if (cmd === "sed" && (arg === "--file" || arg.startsWith("--file="))) {
				programProvided = true;
				programFromFile = true;
				if (arg === "--file" && i + 1 < rest.length) i += 1;
				continue;
			}
			if (
				!sedInPlace &&
				cmd === "sed" &&
				SED_LONG_OPTS_WITH_ARG.has(arg) &&
				i + 1 < rest.length
			)
				i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			// GNU sed permutes options after the script, while Perl stops option parsing at the first operand.
			if (cmd === "perl") endOpts = true;
			operands.push(arg);
			operandIndices.push(i);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "i") {
				inPlace = true;
				// -i may carry an attached backup suffix (e.g. -i.bak or -pi.bak); the rest of the token is not options.
				break;
			}
			const takesArg =
				cmd === "sed"
					? SED_SHORT_OPTS_WITH_ARG.has(opt)
					: PERL_SHORT_OPTS_WITH_ARG.has(opt);
			if (takesArg) {
				if (opt === "e" || opt === "E" || (cmd === "sed" && opt === "f"))
					programProvided = true;
				if (cmd === "sed" && opt === "f") programFromFile = true;
				if (cmd === "sed" && opt === "e") {
					const attached = arg.slice(j + 1);
					if (attached) {
						scripts.push({ text: attached, index: i, prefixLength: j + 1 });
					} else if (i + 1 < rest.length) {
						scripts.push({ text: rest[i + 1]!, index: i + 1, prefixLength: 0 });
						i += 1;
					}
					break;
				}
				if (j === arg.length - 1) i += 1;
				break;
			}
			// These Perl options take only an attached optional argument; the remainder of the cluster is not flags.
			if (
				cmd === "perl" &&
				(opt === "x" ||
					opt === "l" ||
					opt === "0" ||
					opt === "C" ||
					opt === "d" ||
					opt === "D" ||
					opt === "V")
			) {
				break;
			}
		}
	}
	if (cmd === "sed" && !programProvided && operands.length > 0) {
		scripts.push({ text: operands[0]!, index: operandIndices[0]!, prefixLength: 0 });
	}
	return { inPlace, operands, operandIndices, programProvided, programFromFile, scripts };
}

function skipSedDelimited(script: string, start: number, delim: string): number {
	let i = start;
	while (i < script.length) {
		if (script[i] === "\\" && i + 1 < script.length) {
			i += 2;
			continue;
		}
		if (script[i] === delim) return i + 1;
		i += 1;
	}
	return i;
}

function skipSedAddress(script: string, start: number): number {
	const ch = script[start];
	if (!ch) return start;
	if (ch === "$") return start + 1;
	if (/[0-9]/.test(ch)) {
		let i = start + 1;
		while (i < script.length && /[0-9]/.test(script[i]!)) i += 1;
		return i;
	}
	if (ch === "/") return skipSedDelimited(script, start + 1, "/");
	if (ch === "\\" && start + 1 < script.length) {
		return skipSedDelimited(script, start + 2, script[start + 1]!);
	}
	return start;
}

/** Parse `s///` flags; `e`/`E` execute shell text, while `w [file]` writes to a target file. */
function parseSedSubstitutionFlags(flagsRaw: string): { runsShellCommand: boolean; writeTargets: string[] } {
	const flags = flagsRaw.trim();
	let flagPart = flags;
	let targetText = "";
	const writeIndex = flags.indexOf("w");
	if (writeIndex >= 0) {
		const afterWrite = flags.slice(writeIndex + 1);
		const compact = afterWrite.trimStart();
		const separatedByWhitespace = compact.length < afterWrite.length;
		if (compact && (!/^[gpiImMeEw]+$/.test(compact) || separatedByWhitespace)) {
			targetText = compact.trim();
			flagPart = flags.slice(0, writeIndex + 1);
		}
	}
	let runsShellCommand = false;
	for (const ch of flagPart) {
		if (ch === "e" || ch === "E") runsShellCommand = true;
	}
	return { runsShellCommand, writeTargets: targetText ? [targetText] : [] };
}

interface SedScriptAnalysis {
	writeTargets: string[];
	runsShellCommand: boolean;
}

/** Parse sed script commands once for both write targets (`w`/`W`, `s///w`) and shell execution (`e` command, `s///e`). */
function parseSedScript(script: string): SedScriptAnalysis {
	const targets: string[] = [];
	let runsShellCommand = false;
	let i = 0;
	const skipSpaces = () => {
		while (i < script.length && (script[i] === " " || script[i] === "\t")) i += 1;
	};
	const skipToSeparator = () => {
		while (i < script.length && script[i] !== "\n" && script[i] !== ";") i += 1;
	};
	while (i < script.length) {
		while (
			i < script.length &&
			(script[i] === " " ||
				script[i] === "\t" ||
				script[i] === ";" ||
				script[i] === "\n" ||
				script[i] === "\r")
		)
			i += 1;
		if (i >= script.length) break;
		if (script[i] === "#") {
			while (i < script.length && script[i] !== "\n") i += 1;
			continue;
		}
		const addressEnd = skipSedAddress(script, i);
		if (addressEnd > i) {
			i = addressEnd;
			if (script[i] === "~" || script[i] === "+") {
				i += 1;
				while (i < script.length && /[0-9]/.test(script[i]!)) i += 1;
			}
			skipSpaces();
			if (script[i] === ",") {
				i += 1;
				skipSpaces();
				const secondEnd = skipSedAddress(script, i);
				if (secondEnd > i) {
					i = secondEnd;
					if (script[i] === "~" || script[i] === "+") {
						i += 1;
						while (i < script.length && /[0-9]/.test(script[i]!)) i += 1;
					}
				}
				skipSpaces();
			}
			if (script[i] === "!") {
				i += 1;
				skipSpaces();
			}
		} else {
			skipSpaces();
			if (script[i] === "!") {
				i += 1;
				skipSpaces();
			}
		}
		if (i >= script.length) break;
		const command = script[i]!;
		if (command === "e") {
			runsShellCommand = true;
			i += 1;
			skipToSeparator();
			continue;
		}
		if (command === "w" || command === "W") {
			i += 1;
			const start = i;
			skipToSeparator();
			const target = script.slice(start, i).trim();
			if (target) targets.push(target);
			continue;
		}
		if (command === "s") {
			const delim = script[i + 1];
			if (!delim) {
				i += 1;
				continue;
			}
			let pos = skipSedDelimited(script, i + 2, delim);
			pos = skipSedDelimited(script, pos, delim);
			i = pos;
			const flagsStart = i;
			skipToSeparator();
			const substitution = parseSedSubstitutionFlags(script.slice(flagsStart, i));
			if (substitution.runsShellCommand) runsShellCommand = true;
			for (const target of substitution.writeTargets) targets.push(target);
			continue;
		}
		if (command === "y") {
			const delim = script[i + 1];
			if (!delim) {
				i += 1;
				continue;
			}
			let pos = skipSedDelimited(script, i + 2, delim);
			pos = skipSedDelimited(script, pos, delim);
			i = pos;
			skipToSeparator();
			continue;
		}
		if (command === "{" || command === "}") {
			i += 1;
			continue;
		}
		if (command === "a" || command === "i" || command === "c") {
			while (i < script.length && script[i] !== "\n") i += 1;
			continue;
		}
		i += 1;
		skipToSeparator();
	}
	return { writeTargets: targets, runsShellCommand };
}

interface ResolvedOptionTarget {
	unresolved: boolean;
	value?: string;
}

function resolveOptionTarget(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
	prefixLength: number,
): ResolvedOptionTarget {
	const resolved = resolveWordText(rawWord, fallback, ctx);
	if (resolved === undefined) return { unresolved: true };
	return { unresolved: false, value: resolved.slice(prefixLength) };
}

interface CommandOptionSpec {
	shortValueChars: ReadonlySet<string>;
	longValueOpts?: ReadonlySet<string>;
	resolveLongOption?: (name: string) => string | undefined;
}

interface ParsedOptionOccurrence {
	kind: "short" | "long";
	name: string;
	value?: ResolvedOptionTarget;
}

interface ParsedCommandArgs {
	options: ParsedOptionOccurrence[];
	positionals: ResolvedOptionTarget[];
}

const UNIQ_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--skip-fields", 8],
	["--skip-chars", 8],
	["--check-chars", 4],
]);
const ICONV_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--from-code", 3],
	["--to-code", 3],
	["--output", 3],
]);
const SHUF_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--input-range", 3],
	["--head-count", 5],
	["--output", 3],
	["--random-source", 11],
]);
const TREE_LONG_OPTION_PREFIX_MIN = new Map<string, number>([["--output", 3]]);

function resolveLongOptionPrefix(
	name: string,
	prefixMinimums: ReadonlyMap<string, number>,
): string | undefined {
	for (const [canonical, minPrefixLength] of prefixMinimums) {
		if (matchLongOptionPrefixName(name, canonical, minPrefixLength)) return canonical;
	}
	return undefined;
}

const UNIQ_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["f", "s", "w"]),
	longValueOpts: new Set(["--skip-fields", "--skip-chars", "--check-chars"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, UNIQ_LONG_OPTION_PREFIX_MIN),
};
const XXD_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["c", "g", "l", "n", "o", "R", "s"]),
};
const ICONV_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["f", "t", "o"]),
	longValueOpts: new Set(["--from-code", "--to-code", "--output"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, ICONV_LONG_OPTION_PREFIX_MIN),
};
const SHUF_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["i", "n", "o"]),
	longValueOpts: new Set(["--input-range", "--head-count", "--output", "--random-source"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, SHUF_LONG_OPTION_PREFIX_MIN),
};
const TREE_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["o", "P", "I", "L", "H", "T"]),
	longValueOpts: new Set(["--output"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, TREE_LONG_OPTION_PREFIX_MIN),
};
const GPG_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["o", "r", "u", "z", "R"]),
	longValueOpts: new Set([
		"--output",
		"--options",
		"--log-file",
		"--default-key",
		"--encrypt-to",
		"--group",
		"--recipient",
		"--recipient-file",
		"--hidden-recipient",
		"--hidden-recipient-file",
		"--local-user",
		"--sender",
		"--homedir",
		"--keyring",
		"--secret-keyring",
		"--trustdb-name",
		"--keyserver",
		"--keyserver-options",
		"--passphrase",
		"--passphrase-file",
		"--passphrase-fd",
		"--pinentry-mode",
		"--status-fd",
		"--comment",
		"--compress-algo",
		"--compress-level",
		"--cipher-algo",
		"--digest-algo",
		"--cert-digest-algo",
		"--s2k-cipher-algo",
		"--s2k-digest-algo",
		"--s2k-mode",
		"--s2k-count",
		"--set-filename",
		"--default-recipient",
		"--trust-model",
	]),
	resolveLongOption: resolveGpgLongOption,
};
const YQ_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--buffer-size", 4],
	["--indent", 5],
	["--line-length", 4],
	["--output-format", 4],
	["--input-format", 8],
	["--split-exp", 4],
	["--csv-separator", 4],
]);
const YQ_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["B", "I", "l", "o", "p", "s"]),
	longValueOpts: new Set([
		"--buffer-size",
		"--indent",
		"--line-length",
		"--output-format",
		"--input-format",
		"--split-exp",
		"--csv-separator",
	]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, YQ_LONG_OPTION_PREFIX_MIN),
};
const GPG_IMPLICIT_OUTPUT_SHORT_FLAGS = new Set(["b", "s", "e", "c"]);
const GPG_IMPLICIT_OUTPUT_LONG_FLAGS = new Set([
	"--detach-sign",
	"--sign",
	"--clearsign",
	"--clear-sign",
	"--encrypt",
	"--symmetric",
]);
const GPG_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--output", 4],
	["--options", 5],
	["--log-file", 7],
	["--default-key", 13],
	["--encrypt-to", 12],
	["--group", 4],
	["--recipient", 11],
	["--recipient-file", 12],
	["--hidden-recipient", 18],
	["--hidden-recipient-file", 19],
	["--local-user", 7],
	["--sender", 7],
	["--homedir", 5],
	["--keyring", 6],
	["--secret-keyring", 5],
	["--trustdb-name", 8],
	["--keyserver", 11],
	["--keyserver-options", 12],
	["--passphrase", 12],
	["--passphrase-file", 15],
	["--passphrase-fd", 15],
	["--pinentry-mode", 4],
	["--status-fd", 11],
	["--comment", 7],
	["--compress-algo", 12],
	["--compress-level", 12],
	["--cipher-algo", 4],
	["--digest-algo", 5],
	["--cert-digest-algo", 8],
	["--s2k-cipher-algo", 8],
	["--s2k-digest-algo", 7],
	["--s2k-mode", 7],
	["--s2k-count", 8],
	["--set-filename", 11],
	["--default-recipient", 19],
	["--trust-model", 8],
	["--detach-sign", 5],
	["--sign", 6],
	["--clearsign", 4],
	["--clear-sign", 4],
	["--encrypt", 9],
	["--symmetric", 4],
]);

function resolveGpgLongOption(name: string): string | undefined {
	for (const [canonical, minPrefixLength] of GPG_LONG_OPTION_PREFIX_MIN) {
		if (matchLongOptionPrefixName(name, canonical, minPrefixLength)) return canonical;
	}
	return undefined;
}

const OPENSSL_WRITE_FILE_OPTIONS = new Set(["-out", "-keyout", "-CAserial", "-writerand", "--writerand"]);

function parseCommandArgs(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ParsedCommandArgs {
	const options: ParsedOptionOccurrence[] = [];
	const positionals: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("--") && arg.length > 2) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			const canonicalName = spec.resolveLongOption?.(name) ?? name;
			if (eq >= 0) {
				options.push({
					kind: "long",
					name: canonicalName,
					value: resolveOptionTarget(raw?.[i], arg, ctx, eq + 1),
				});
				continue;
			}
			if (spec.longValueOpts?.has(canonicalName)) {
				const next = rest[i + 1];
				if (next !== undefined) {
					options.push({
						kind: "long",
						name: canonicalName,
						value: resolveOptionTarget(raw?.[i + 1], next, ctx, 0),
					});
					i += 1;
				} else {
					options.push({ kind: "long", name: canonicalName });
				}
				continue;
			}
			options.push({ kind: "long", name: canonicalName });
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			let consumedNext = false;
			for (let pos = 1; pos < arg.length; pos++) {
				const ch = arg[pos]!;
				if (!spec.shortValueChars.has(ch)) {
					options.push({ kind: "short", name: ch });
					continue;
				}
				const attached = arg.slice(pos + 1);
				if (attached.length > 0) {
					options.push({
						kind: "short",
						name: ch,
						value: resolveOptionTarget(raw?.[i], arg, ctx, pos + 1),
					});
				} else {
					const next = rest[i + 1];
					if (next !== undefined) {
						options.push({
							kind: "short",
							name: ch,
							value: resolveOptionTarget(raw?.[i + 1], next, ctx, 0),
						});
						consumedNext = true;
					} else {
						options.push({ kind: "short", name: ch });
					}
				}
				break;
			}
			if (consumedNext) i += 1;
			continue;
		}
		positionals.push(resolveOptionTarget(raw?.[i], arg, ctx, 0));
	}
	return { options, positionals };
}

function secondPositionalOutputTarget(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ResolvedOptionTarget | undefined {
	return parseCommandArgs(rest, raw, ctx, spec).positionals[1];
}

const SCP_SHORT_OPTS_WITH_VALUE = new Set(["c", "D", "F", "i", "J", "l", "o", "P", "S"]);

function scpDestinationPath(rest: string[]): string | undefined {
	const positionals: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			for (let j = 1; j < arg.length; j++) {
				if (!SCP_SHORT_OPTS_WITH_VALUE.has(arg[j]!)) continue;
				if (j === arg.length - 1) i += 1;
				break;
			}
			continue;
		}
		positionals.push(arg);
	}
	return positionals.length >= 2 ? positionals[positionals.length - 1] : undefined;
}

function isScpRemotePath(path: string): boolean {
	if (/^[A-Za-z]:[\\/]/.test(path)) return false;
	const colon = path.indexOf(":");
	if (colon <= 0) return false;
	const host = path.slice(0, colon);
	return !host.includes("/") && !host.includes("\\");
}

function simpleOutputOptionTargets(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	for (const option of parseCommandArgs(rest, raw, ctx, spec).options) {
		if (!option.value) continue;
		if (
			(option.kind === "short" && option.name === "o") ||
			(option.kind === "long" && option.name === "--output")
		) {
			targets.push(option.value);
		}
	}
	return targets;
}

const GIT_CONFIG_READ_ACTIONS = new Set([
	"--get",
	"--get-all",
	"--get-regexp",
	"--get-urlmatch",
	"--get-color",
	"--get-colorbool",
	"--list",
	"-l",
]);
const GIT_CONFIG_WRITE_ACTIONS = new Set([
	"--add",
	"--unset",
	"--unset-all",
	"--replace-all",
	"--rename-section",
	"--remove-section",
	"--edit",
	"-e",
]);
const GIT_CONFIG_OPTIONS_WITH_VALUE = new Set(["--blob", "--type", "--default", "--comment"]);

function parseGitConfigArgs(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): { fileTargets: ResolvedOptionTarget[]; readOnly: boolean } {
	const fileTargets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	let positionals = 0;
	let hasReadAction = false;
	let hasWriteAction = false;
	let malformed = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg === "-f") {
				const next = args[i + 1];
				if (next !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
					i += 1;
				} else {
					fileTargets.push({ unresolved: true });
					malformed = true;
				}
				continue;
			}
			const fileOption = matchLongOptionPrefix(arg, "--file", 5);
			if (fileOption.matched) {
				if (fileOption.takesNext) {
					const next = args[i + 1];
					if (next !== undefined) {
						fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					} else {
						fileTargets.push({ unresolved: true });
						malformed = true;
					}
				} else if (fileOption.value !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
				continue;
			}
			if (arg.startsWith("-f") && arg.length > 2) {
				fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, 2));
				continue;
			}
			if (GIT_CONFIG_READ_ACTIONS.has(arg)) {
				hasReadAction = true;
				continue;
			}
			if (GIT_CONFIG_WRITE_ACTIONS.has(arg)) {
				hasWriteAction = true;
				continue;
			}
			if (GIT_CONFIG_OPTIONS_WITH_VALUE.has(arg)) {
				i += 1;
				continue;
			}
			continue;
		}
		positionals += 1;
	}
	return {
		fileTargets,
		readOnly: !hasWriteAction && !malformed && (hasReadAction || positionals <= 1),
	};
}

function parseGitCredentialStoreArgs(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): { fileTargets: ResolvedOptionTarget[]; action?: string } {
	const fileTargets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	let action: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg === "-f") {
				const next = args[i + 1];
				if (next !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
					i += 1;
				} else {
					fileTargets.push({ unresolved: true });
				}
				continue;
			}
			const fileOption = matchLongOptionPrefix(arg, "--file", 3);
			if (fileOption.matched) {
				if (fileOption.takesNext) {
					const next = args[i + 1];
					if (next !== undefined) {
						fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					} else {
						fileTargets.push({ unresolved: true });
					}
				} else if (fileOption.value !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
				continue;
			}
			if (arg.startsWith("-f") && arg.length > 2) {
				fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, 2));
				continue;
			}
			continue;
		}
		if (action === undefined) action = arg;
	}
	return { fileTargets, action };
}

function parseGitCheckoutIndexPrefixTargets(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			const prefixOption = matchLongOptionPrefix(arg, "--prefix", 4);
			if (prefixOption.matched) {
				if (prefixOption.takesNext) {
					const next = args[i + 1];
					if (next !== undefined) {
						targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					} else {
						targets.push({ unresolved: true });
					}
				} else if (prefixOption.value !== undefined) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
				continue;
			}
			continue;
		}
	}
	return targets;
}

function gitPathOptionTargetsHitForeign(
	targets: readonly ResolvedOptionTarget[],
	gitCwd: string,
	unresolvedTargetDir: boolean,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	if (targets.length === 0) return false;
	if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
	for (const target of targets) {
		if (target.unresolved) return true;
		if (target.value === undefined) continue;
		const resolved = isAbsolute(target.value)
			? target.value
			: resolve(gitCwd, target.value);
		if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir))
			return true;
	}
	return false;
}

function gitOutputOptionTargets(
	sub: string | undefined,
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const lower = sub?.toLowerCase();
	if (
		lower !== "archive" &&
		lower !== "diff" &&
		lower !== "show" &&
		lower !== "log" &&
		lower !== "format-patch" &&
		lower !== "fast-export" &&
		lower !== "fast-import"
	) {
		return [];
	}
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		let outputOption: DirOptionMatch = matchLongOptionPrefix(arg, "--output", 5);
		if (!outputOption.matched && lower !== "archive") {
			outputOption = matchLongOptionPrefix(arg, "--output-directory", 5);
		}
		if (!outputOption.matched && (lower === "fast-export" || lower === "fast-import")) {
			outputOption = matchLongOptionPrefix(arg, "--export-marks", 5);
			if (!outputOption.matched) {
				outputOption = matchLongOptionPrefix(arg, "--export-pack-edges", 5);
			}
		}
		if (outputOption.matched) {
			if (outputOption.takesNext) {
				const next = args[i + 1];
				if (next !== undefined) {
					targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
					i += 1;
				}
			} else if (outputOption.value !== undefined) {
				targets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
			}
			continue;
		}
		if (arg === "-o") {
			const next = args[i + 1];
			if (next !== undefined) {
				targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
				i += 1;
			}
			continue;
		}
		if (arg.startsWith("-o") && arg.length > 2) {
			targets.push(resolveOptionTarget(raw?.[i], arg, ctx, 2));
		}
	}
	return targets;
}

const GIT_INIT_LONG_OPTIONS_WITH_VALUE = new Map<string, number>([
	["--template", 3],
	["--separate-git-dir", 4],
	["--object-format", 3],
	["--ref-format", 3],
	["--initial-branch", 3],
]);

function gitInitTargetDirectories(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	let directorySeen = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg === "-b") {
				i += 1;
				continue;
			}
			for (const [canonical, minPrefixLength] of GIT_INIT_LONG_OPTIONS_WITH_VALUE) {
				const option = matchLongOptionPrefix(arg, canonical, minPrefixLength);
				if (!option.matched) continue;
				if (canonical === "--separate-git-dir") {
					if (option.takesNext) {
						const next = args[i + 1];
						if (next !== undefined) {
							targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
							i += 1;
						} else {
							targets.push({ unresolved: true });
						}
					} else if (option.value !== undefined) {
						targets.push(
							resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1),
						);
					}
				} else if (option.takesNext) {
					i += 1;
				}
				break;
			}
			continue;
		}
		if (!directorySeen) {
			directorySeen = true;
			targets.push(resolveOptionTarget(raw?.[i], arg, ctx, 0));
		}
	}
	return targets;
}

function gitBundleCreateTarget(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget | undefined {
	let actionIdx = -1;
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-")) continue;
		actionIdx = i;
		break;
	}
	if (actionIdx < 0 || args[actionIdx]!.toLowerCase() !== "create") return undefined;
	endOpts = false;
	for (let i = actionIdx + 1; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-")) continue;
		return resolveOptionTarget(raw?.[i], arg, ctx, 0);
	}
	return undefined;
}

const CURL_SHORT_OPTS_WITH_ARG = new Set([
	"A", "b", "c", "C", "d", "D", "e", "E", "F", "H", "K", "m", "P", "Q", "r", "t", "T", "u", "U", "w", "x", "X", "y", "Y", "z",
]);
const CURL_LONG_OUTPUT_OPTIONS = new Set([
	"--output",
	"--output-dir",
	"--dump-header",
	"--cookie-jar",
	"--trace",
	"--trace-ascii",
	"--libcurl",
	"--stderr",
	"--etag-save",
	"--hsts",
	"--alt-svc",
]);

function curlOutputTargets(
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (CURL_LONG_OUTPUT_OPTIONS.has(name) || matchLongOptionPrefix(arg, "--alt-svc", 5).matched) {
				if (eq >= 0) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, eq + 1));
				} else {
					const next = rest[i + 1];
					if (next !== undefined) {
						targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					}
				}
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		const chars = arg.slice(1);
		for (let j = 0; j < chars.length; j++) {
			const ch = chars[j]!;
			if (ch === "o" || ch === "D" || ch === "c") {
				const attached = chars.slice(j + 1);
				if (attached) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, j + 2));
				} else if (i + 1 < rest.length) {
					targets.push(resolveOptionTarget(raw?.[i + 1], rest[i + 1]!, ctx, 0));
					i += 1;
				}
				break;
			}
			if (CURL_SHORT_OPTS_WITH_ARG.has(ch)) break;
		}
	}
	return targets;
}

const WGET_SHORT_OPTS_WITH_ARG = new Set([
	"a", "e", "i", "o", "t", "T", "w", "Q", "U", "l", "A", "R", "D", "I", "X", "B",
]);
const WGET_LONG_OUTPUT_OPTIONS: readonly { canonical: string; minPrefixLength: number }[] = [
	{ canonical: "--output-document", minPrefixLength: 10 },
	{ canonical: "--output-file", minPrefixLength: 10 },
	{ canonical: "--directory-prefix", minPrefixLength: 4 },
	{ canonical: "--append-output", minPrefixLength: 4 },
	{ canonical: "--save-cookies", minPrefixLength: 8 },
	{ canonical: "--warc-file", minPrefixLength: 8 },
];

function wgetOutputTargets(
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			let wgetOption: DirOptionMatch = { matched: false };
			for (const option of WGET_LONG_OUTPUT_OPTIONS) {
				wgetOption = matchLongOptionPrefix(arg, option.canonical, option.minPrefixLength);
				if (wgetOption.matched) break;
			}
			if (wgetOption.matched) {
				if (wgetOption.takesNext) {
					const next = rest[i + 1];
					if (next !== undefined) {
						targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					}
				} else if (wgetOption.value !== undefined) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		const chars = arg.slice(1);
		for (let j = 0; j < chars.length; j++) {
			const ch = chars[j]!;
			if (ch === "O" || ch === "P" || ch === "o" || ch === "a") {
				const attached = chars.slice(j + 1);
				if (attached) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, j + 2));
				} else if (i + 1 < rest.length) {
					targets.push(resolveOptionTarget(raw?.[i + 1], rest[i + 1]!, ctx, 0));
					i += 1;
				}
				break;
			}
			if (WGET_SHORT_OPTS_WITH_ARG.has(ch)) break;
		}
	}
	return targets;
}

const GIT_CLONE_SHORT_OPTS_WITH_VALUE = new Set(["b", "c", "j", "o", "u"]);
const GIT_CLONE_LONG_OPTIONS_WITH_VALUE = new Map<string, number>([
	["--branch", 4],
	["--bundle-uri", 4],
	["--config", 4],
	["--depth", 4],
	["--filter", 4],
	["--jobs", 3],
	["--origin", 3],
	["--reference", 7],
	["--reference-if-able", 11],
	["--ref-format", 6],
	["--revision", 5],
	["--separate-git-dir", 5],
	["--server-option", 5],
	["--shallow-exclude", 11],
	["--shallow-since", 12],
	["--template", 4],
	["--upload-pack", 3],
]);

function parseGitCloneTargets(
	args: string[],
	rawArgs: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): { directory?: ResolvedOptionTarget; separateGitDirs: ResolvedOptionTarget[] } {
	let endOpts = false;
	let positionals = 0;
	let directory: ResolvedOptionTarget | undefined;
	const separateGitDirs: ResolvedOptionTarget[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg.startsWith("--")) {
				for (const [canonical, minPrefixLength] of GIT_CLONE_LONG_OPTIONS_WITH_VALUE) {
					const option = matchLongOptionPrefix(arg, canonical, minPrefixLength);
					if (!option.matched) continue;
					if (canonical === "--separate-git-dir") {
						if (option.takesNext) {
							const next = args[i + 1];
							if (next !== undefined) {
								separateGitDirs.push(resolveOptionTarget(rawArgs?.[i + 1], next, ctx, 0));
								i += 1;
							} else {
								separateGitDirs.push({ unresolved: true });
							}
						} else if (option.value !== undefined) {
							separateGitDirs.push(
								resolveOptionTarget(rawArgs?.[i], arg, ctx, arg.indexOf("=") + 1),
							);
						}
					} else if (option.takesNext) {
						i += 1;
					}
					break;
				}
				continue;
			}
			const chars = arg.slice(1);
			for (let j = 0; j < chars.length; j++) {
				if (GIT_CLONE_SHORT_OPTS_WITH_VALUE.has(chars[j]!)) {
					if (j === chars.length - 1) i += 1;
					break;
				}
			}
			continue;
		}
		positionals += 1;
		if (positionals === 2) {
			const resolved = resolveWordText(rawArgs?.[i], arg, ctx);
			directory =
				resolved === undefined
					? { unresolved: true }
					: { unresolved: false, value: resolved };
		}
	}
	return { directory, separateGitDirs };
}

const GIT_APPLY_OPTS_WITH_VALUE = new Set([
	"-p",
	"-C",
	"--build-fake-ancestor",
	"--exclude",
	"--include",
	"--whitespace",
]);

function gitApplyDirectoryTargets(
	args: string[],
	rawArgs: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		const directoryOption = matchLongOptionPrefix(arg, "--directory", 4);
		if (directoryOption.matched) {
			if (directoryOption.takesNext) {
				const next = args[i + 1];
				if (next !== undefined) {
					targets.push(resolveOptionTarget(rawArgs?.[i + 1], next, ctx, 0));
					i += 1;
				}
			} else if (directoryOption.value !== undefined) {
				targets.push(resolveOptionTarget(rawArgs?.[i], arg, ctx, arg.indexOf("=") + 1));
			}
			continue;
		}
		if (GIT_APPLY_OPTS_WITH_VALUE.has(arg)) {
			i += 1;
		}
	}
	return targets;
}

const TAR_SHORT_OPTS_WITH_ARG = new Set(["f", "T", "X", "b", "H", "L", "N", "K", "V", "g", "I"]);
const TAR_LONG_OPTS_WITH_ARG = new Set([
	"--file",
	"--files-from",
	"--exclude",
	"--exclude-from",
	"--blocking-factor",
	"--format",
	"--tape-length",
	"--newer",
	"--newer-mtime",
	"--starting-file",
	"--label",
	"--info-script",
	"--new-volume-script",
	"--use-compress-program",
	"--transform",
	"--xform",
	"--owner",
	"--group",
	"--mode",
	"--mtime",
	"--sort",
	"--strip-components",
	"--suffix",
	"--to-command",
	"--pax-option",
	"--warning",
]);

/** Parse tar options enough to know whether `-C`/`--directory` or `-f`/`--file` writes to a foreign path. */
function parseTarArgs(rest: string[]): {
	listOnly: boolean;
	archiveWriteMode: boolean;
	dirTargets: string[];
	fileTargets: string[];
	commandPrograms: string[];
} {
	let list = false;
	let writeMode = false;
	let archiveWriteMode = false;
	const dirTargets: string[] = [];
	const fileTargets: string[] = [];
	const commandPrograms: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefix(arg, "--list", 6).matched) list = true;
			else if (
				matchLongOptionPrefix(arg, "--extract", 5).matched ||
				matchLongOptionPrefix(arg, "--get", 4).matched
			) {
				writeMode = true;
			} else if (
				matchLongOptionPrefix(arg, "--create", 4).matched ||
				matchLongOptionPrefix(arg, "--append", 4).matched ||
				matchLongOptionPrefix(arg, "--update", 4).matched ||
				matchLongOptionPrefix(arg, "--concatenate", 6).matched ||
				matchLongOptionPrefix(arg, "--catenate", 4).matched ||
				matchLongOptionPrefix(arg, "--delete", 6).matched
			) {
				writeMode = true;
				archiveWriteMode = true;
			}
			const dirOpt = matchLongOptionPrefix(arg, "--directory", 4);
			if (dirOpt.matched) {
				if (dirOpt.takesNext) {
					if (i + 1 < rest.length) dirTargets.push(rest[++i]!);
				} else if (dirOpt.value !== undefined) {
					dirTargets.push(dirOpt.value);
				}
				continue;
			}
			const fileOpt = matchLongOptionPrefix(arg, "--file", 4);
			if (fileOpt.matched) {
				if (fileOpt.takesNext) {
					if (i + 1 < rest.length) fileTargets.push(rest[++i]!);
				} else if (fileOpt.value !== undefined) {
					fileTargets.push(fileOpt.value);
				}
				continue;
			}
			const toCommandOpt = matchLongOptionPrefix(arg, "--to-command", 6);
			if (toCommandOpt.matched) {
				if (toCommandOpt.takesNext) {
					commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
				} else if (toCommandOpt.value !== undefined) {
					commandPrograms.push(toCommandOpt.value);
				}
				continue;
			}
			const useCompressOpt = matchLongOptionPrefix(arg, "--use-compress-program", 5);
			if (useCompressOpt.matched) {
				if (useCompressOpt.takesNext) {
					commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
				} else if (useCompressOpt.value !== undefined) {
					commandPrograms.push(useCompressOpt.value);
				}
				continue;
			}
			if (eq < 0 && TAR_LONG_OPTS_WITH_ARG.has(name) && i + 1 < rest.length) i++;
			continue;
		}
		// GNU tar old option style: a leading dashless first word is an option cluster (`tar xCf dir archive`).
		const oldStyle = i === 0 && !arg.startsWith("-") && arg !== "-";
		if (!oldStyle && (!arg.startsWith("-") || arg === "-")) continue;
		for (let j = oldStyle ? 0 : 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "C") {
				if (oldStyle) {
					if (i + 1 < rest.length) dirTargets.push(rest[++i]!);
					continue;
				}
				const attached = arg.slice(j + 1);
				if (attached) dirTargets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) dirTargets.push(rest[++i]!);
				break;
			}
			if (opt === "f") {
				if (oldStyle) {
					if (i + 1 < rest.length) fileTargets.push(rest[++i]!);
					continue;
				}
				const attached = arg.slice(j + 1);
				if (attached) fileTargets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) fileTargets.push(rest[++i]!);
				break;
			}
			if (opt === "I") {
				if (oldStyle) {
					commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
					continue;
				}
				const attached = arg.slice(j + 1);
				if (attached) commandPrograms.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
				break;
			}
			if (opt === "t") list = true;
			else if (opt === "x") writeMode = true;
			else if (opt === "c" || opt === "r" || opt === "u" || opt === "A") {
				writeMode = true;
				archiveWriteMode = true;
			}
			if (TAR_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (oldStyle) {
					if (i + 1 < rest.length) i++;
					continue;
				}
				if (j === arg.length - 1 && i + 1 < rest.length) i++;
				break;
			}
		}
	}
	return { listOnly: list && !writeMode, archiveWriteMode, dirTargets, fileTargets, commandPrograms };
}

/** Parse unzip options enough to know whether `-d` extracts into a directory or the invocation is a read-only listing/test. */
function parseUnzipArgs(rest: string[]): { listOnly: boolean; dirTargets: string[] } {
	let readOnly = false;
	const dirTargets: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			if (arg === "--list") readOnly = true;
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "l" || opt === "t" || opt === "p" || opt === "c" || opt === "v" || opt === "Z") {
				readOnly = true;
				continue;
			}
			if (opt === "d") {
				const attached = arg.slice(j + 1);
				let value: string | undefined;
				if (attached) value = attached.startsWith("=") ? attached.slice(1) : attached;
				else if (i + 1 < rest.length) value = rest[++i];
				if (value !== undefined) dirTargets.push(value);
				break;
			}
			if (opt === "P" || opt === "I") {
				if (j === arg.length - 1 && i + 1 < rest.length) i++;
				break;
			}
			if (opt === "x") break;
		}
	}
	return { listOnly: readOnly, dirTargets };
}

interface ParsedCpioArgs {
	listOnly: boolean;
	createMode: boolean;
	extractMode: boolean;
	passThrough: boolean;
	dirTargets: string[];
	archiveTargets: string[];
	positionalTargets: string[];
	missingOptionValue: boolean;
}

/** Parse cpio modes, directory targets, output archive targets, and pass-through destination operands. */
function parseCpioArgs(rest: readonly string[]): ParsedCpioArgs {
	let listOnly = false;
	let createMode = false;
	let extractMode = false;
	let passThrough = false;
	let missingOptionValue = false;
	const dirTargets: string[] = [];
	const archiveTargets: string[] = [];
	const positionalTargets: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		// Shell redirect operators and their target are not cpio positional operands.
		if (/^\d*(?:<|>)/.test(arg)) {
			i += 1;
			continue;
		}
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) {
			positionalTargets.push(arg);
			continue;
		}
		const addValueTarget = (targets: string[], attached: string): void => {
			let value = attached;
			if (value) {
				if (value.startsWith("=")) value = value.slice(1);
				if (value) targets.push(value);
				else missingOptionValue = true;
				return;
			}
			const next = rest[i + 1];
			if (next === undefined || next.startsWith("-")) {
				missingOptionValue = true;
				return;
			}
			targets.push(next);
			i += 1;
		};
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--directory", 4)) {
				if (eq >= 0) {
					const value = arg.slice(eq + 1);
					if (value) dirTargets.push(value);
					else missingOptionValue = true;
				} else addValueTarget(dirTargets, "");
			} else if (matchLongOptionPrefixName(name, "--file", 4)) {
				if (eq >= 0) {
					const value = arg.slice(eq + 1);
					if (value) archiveTargets.push(value);
					else missingOptionValue = true;
				} else addValueTarget(archiveTargets, "");
			} else if (matchLongOptionPrefixName(name, "--list", 4)) listOnly = true;
			else if (matchLongOptionPrefixName(name, "--create", 4)) createMode = true;
			else if (matchLongOptionPrefixName(name, "--extract", 4)) extractMode = true;
			else if (matchLongOptionPrefixName(name, "--pass-through", 4)) passThrough = true;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			positionalTargets.push(arg);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "i") extractMode = true;
			else if (opt === "o") createMode = true;
			else if (opt === "p") passThrough = true;
			else if (opt === "t") listOnly = true;
			else if (opt === "D") {
				addValueTarget(dirTargets, arg.slice(j + 1));
				break;
			} else if (opt === "F" || opt === "O") {
				addValueTarget(archiveTargets, arg.slice(j + 1));
				break;
			} else if (CPIO_SHORT_OPTIONS_WITH_VALUE.has(opt)) {
				if (j === arg.length - 1) i += 1;
				break;
			}
		}
	}
	return {
		listOnly,
		createMode,
		extractMode,
		passThrough,
		dirTargets,
		archiveTargets,
		positionalTargets,
		missingOptionValue,
	};
}

const FD_DANGEROUS_LONG_OPTIONS = ["--exec", "--exec-batch"] as const;
const RG_DANGEROUS_LONG_OPTIONS = ["--pre", "--pre-glob", "--hostname-bin"] as const;

/** `fd -x/-X`/`--exec*` run arbitrary commands, so any spelling (including attached short clusters and GNU long-option prefixes) is unsafe. */
function hasFdExecOption(args: readonly string[]): boolean {
	return args.some((arg) => {
		if (!arg.startsWith("-") || arg === "-") return false;
		if (arg.startsWith("--")) {
			const name = arg.split("=")[0] ?? arg;
			return name.length >= 4 && FD_DANGEROUS_LONG_OPTIONS.some((option) => option.startsWith(name));
		}
		return arg.slice(1).includes("x") || arg.slice(1).includes("X");
	});
}

/** `rg --pre*`/`--hostname-bin*` execute an external command (including `=value` and GNU long-option prefixes). */
function hasRgCommandExecutionOption(args: readonly string[]): boolean {
	return args.some((arg) => {
		if (!arg.startsWith("--")) return false;
		const name = arg.split("=")[0] ?? arg;
		return name.length >= 4 && RG_DANGEROUS_LONG_OPTIONS.some((option) => option.startsWith(name));
	});
}

const FIND_WRITE_ACTIONS = new Set([
	"-delete",
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-fprint",
	"-fprint0",
	"-fprintf",
	"-fls",
]);

/** Parse find's leading paths and write actions enough to catch mutations aimed at foreign repositories. */
function findMutatesForeignPath(
	rest: string[],
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	let i = 0;
	while (i < rest.length) {
		const arg = rest[i]!;
		if (arg === "--") {
			i += 1;
			break;
		}
		if (arg === "-H" || arg === "-L" || arg === "-P") {
			i += 1;
			continue;
		}
		if (arg === "-D") {
			i += 2;
			continue;
		}
		if (arg.startsWith("-O")) {
			i += 1;
			continue;
		}
		break;
	}
	const searchPaths: string[] = [];
	while (i < rest.length) {
		const arg = rest[i]!;
		if (!arg) {
			i += 1;
			continue;
		}
		if (arg === "!" || arg === "(" || arg === ")" || arg === "," || arg.startsWith("-")) break;
		searchPaths.push(arg);
		i += 1;
	}
	let hasWriteAction = false;
	const outputTargets: string[] = [];
	const execPayloads: string[][] = [];
	for (; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!FIND_WRITE_ACTIONS.has(arg)) continue;
		hasWriteAction = true;
		if (arg === "-fprint" || arg === "-fprint0" || arg === "-fls") {
			if (i + 1 < rest.length) outputTargets.push(rest[++i]!);
			continue;
		}
		if (arg === "-fprintf") {
			if (i + 1 < rest.length) outputTargets.push(rest[++i]!);
			if (i + 1 < rest.length) i += 1;
			continue;
		}
		let end = i + 1;
		while (end < rest.length && rest[end] !== ";" && !(rest[end] === "+" && rest[end - 1] === "{}")) end += 1;
		execPayloads.push(rest.slice(i + 1, end));
		i = end;
	}
	if (!hasWriteAction) return false;
	const foreign = (path: string | undefined) =>
		isForeignRepoPath(path, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
	if (searchPaths.some(foreign) || outputTargets.some(foreign)) return true;
	return execPayloads.some((payload) => payload.some(foreign));
}

const SORT_SHORT_OPTS_WITH_ARG = new Set(["k", "t", "T", "S"]);
const SORT_LONG_OPTS_WITH_ARG = new Set([
	"--key",
	"--field-separator",
	"--temporary-directory",
	"--buffer-size",
	"--compress-program",
	"--files0-from",
	"--random-source",
	"--parallel",
	"--batch-size",
	"--sort",
]);

/** Parse sort options enough to find `-o`/`--output` targets without mistaking other option arguments for them. */
function parseSortDangerTargets(rest: string[]): { tempTargets: string[]; compressPrograms: string[] } {
	const tempTargets: string[] = [];
	const compressPrograms: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!arg || endOpts) continue;
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const tempOpt = matchLongOptionPrefix(arg, "--temporary-directory", 4);
			if (tempOpt.matched) {
				if (tempOpt.takesNext) {
					if (i + 1 < rest.length) tempTargets.push(rest[++i]!);
					else tempTargets.push(UNRESOLVED_PATH);
				} else if (tempOpt.value !== undefined) tempTargets.push(tempOpt.value);
				continue;
			}
			const compressOpt = matchLongOptionPrefix(arg, "--compress-program", 6);
			if (compressOpt.matched) {
				if (compressOpt.takesNext) {
					if (i + 1 < rest.length) compressPrograms.push(rest[++i]!);
					else compressPrograms.push(UNRESOLVED_PATH);
				} else if (compressOpt.value !== undefined) compressPrograms.push(compressOpt.value);
				continue;
			}
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (eq < 0 && SORT_LONG_OPTS_WITH_ARG.has(name) && i + 1 < rest.length) i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j += 1) {
			const opt = arg[j]!;
			if (opt === "T") {
				const attached = arg.slice(j + 1);
				if (attached) tempTargets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) tempTargets.push(rest[++i]!);
				else tempTargets.push(UNRESOLVED_PATH);
				break;
			}
			if (SORT_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return { tempTargets, compressPrograms };
}

function parseSortOutputTargets(rest: string[]): string[] {
	const targets: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!arg || endOpts) continue;
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const outputOpt = matchLongOptionPrefix(arg, "--output", 3);
			if (outputOpt.matched) {
				if (outputOpt.takesNext) {
					if (i + 1 < rest.length) targets.push(rest[++i]!);
				} else if (outputOpt.value !== undefined) {
					targets.push(outputOpt.value);
				}
				continue;
			}
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (eq < 0 && SORT_LONG_OPTS_WITH_ARG.has(name) && i + 1 < rest.length) i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j += 1) {
			const opt = arg[j]!;
			if (opt === "o") {
				const attached = arg.slice(j + 1);
				if (attached) targets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) targets.push(rest[++i]!);
				break;
			}
			if (SORT_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return targets;
}

const ZIP_SHORT_OPTS_WITH_ARG = new Set(["b", "n", "t", "x", "i", "P"]);

/** Parse zip options enough to locate the output archive operand. */
function parseZipArchiveTarget(rest: string[]): string | undefined {
	let endOpts = false;
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--unzip-command", 5) && eq < 0 && i + 1 < rest.length) i += 1;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			let consumesNext = false;
			for (let j = 1; j < arg.length; j += 1) {
				const opt = arg[j]!;
				if ((opt === "T" || opt === "t") && arg[j + 1] === opt) {
					consumesNext = j + 2 === arg.length;
					break;
				}
				if (ZIP_SHORT_OPTS_WITH_ARG.has(opt)) {
					consumesNext = j === arg.length - 1;
					break;
				}
			}
			if (consumesNext && i + 1 < rest.length) i += 1;
			continue;
		}
		return arg;
	}
	return undefined;
}

/** Parse zip `-TT`/`--unzip-command` testing commands. */
function parseZipUnzipCommands(rest: string[]): string[] {
	const commands: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--unzip-command", 5)) {
				if (eq >= 0) commands.push(arg.slice(eq + 1));
				else if (i + 1 < rest.length) commands.push(rest[++i]!);
				else commands.push(UNRESOLVED_PATH);
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "T" && arg[j + 1] === "T") {
				const attached = arg.slice(j + 2);
				if (attached) commands.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) commands.push(rest[++i]!);
				else commands.push(UNRESOLVED_PATH);
				break;
			}
			if (ZIP_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return commands;
}

/** `less`/`more` `+command` startup arguments can execute shell escapes (`+!cmd`, `+|cmd`) or save files (`+s file`); only plain line numbers and `+G` are safe before `--`. */
function lessMoreUsesUnsafePlusArgument(rest: readonly string[]): boolean {
	let endOpts = false;
	for (const arg of rest) {
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("+") && !/^\+(?:[0-9]+|G)$/.test(arg)) return true;
	}
	return false;
}

/** Parse less/more log-file write targets (`-o`, `-O`, `--log-file`, `--LOG-FILE`, including case-insensitive prefixes). */
function parseLessMoreLogTargets(rest: string[]): string[] {
	const targets: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
			if (name.length >= 5 && "--log-file".startsWith(name)) {
				if (eq >= 0) targets.push(arg.slice(eq + 1));
				else if (i + 1 < rest.length) targets.push(rest[++i]!);
				else targets.push(UNRESOLVED_PATH);
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "o" || opt === "O") {
				const attached = arg.slice(j + 1);
				if (attached) targets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) targets.push(rest[++i]!);
				else targets.push(UNRESOLVED_PATH);
				break;
			}
			if ("bhjkpPtTxyz".includes(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return targets;
}

const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);
const AWK_SHORT_OPTS_WITH_ARG = new Set(["F", "v", "f", "e", "E", "i", "l", "W"]);
const AWK_LONG_OPTS_WITH_ARG = new Set([
	"--field-separator",
	"--assign",
	"--file",
	"--source",
	"--include",
	"--load",
	"--exec",
]);
const AWK_LONG_OPTIONS = [
	"--assign",
	"--bignum",
	"--characters-as-bytes",
	"--copyright",
	"--csv",
	"--debug",
	"--dump-variables",
	"--exec",
	"--field-separator",
	"--file",
	"--gen-pot",
	"--help",
	"--include",
	"--lint",
	"--lint-old",
	"--load",
	"--no-optimize",
	"--non-decimal-data",
	"--optimize",
	"--posix",
	"--pretty-print",
	"--profile",
	"--re-interval",
	"--sandbox",
	"--source",
	"--trace",
	"--traditional",
	"--use-lc-numeric",
	"--version",
];

function resolveAwkLongOption(name: string): string | undefined {
	if (name === "--") return undefined;
	const exact = AWK_LONG_OPTIONS.find((option) => option === name);
	if (exact) return exact;
	const matches = AWK_LONG_OPTIONS.filter((option) => option.startsWith(name));
	return matches.length === 1 ? matches[0] : undefined;
}

interface ParsedAwkArgs {
	inPlace: boolean;
	operands: string[];
	programProvided: boolean;
	programFromFile: boolean;
	programs: string[];
	vars: Map<string, string>;
}

function isAwkInplaceLibrary(value: string | undefined): boolean {
	return Boolean(value && /(?:^|[\\/])inplace(?:\.awk)?$/i.test(value));
}

function decodeAwkEscapes(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		if (ch !== "\\" || i + 1 >= value.length) {
			out += ch;
			continue;
		}
		const next = value[++i]!;
		const simple: Record<string, string> = {
			a: "\x07",
			b: "\b",
			f: "\f",
			n: "\n",
			r: "\r",
			t: "\t",
			v: "\v",
			"\\": "\\",
			'"': '"',
		};
		if (next in simple) {
			out += simple[next]!;
			continue;
		}
		if (next === "x") {
			const hex = /^[0-9a-fA-F]{1,2}/.exec(value.slice(i + 1))?.[0];
			if (hex) {
				out += String.fromCharCode(Number.parseInt(hex, 16));
				i += hex.length;
				continue;
			}
		}
		if (/[0-7]/.test(next)) {
			const octal = /^[0-7]{1,3}/.exec(value.slice(i))?.[0];
			if (octal) {
				out += String.fromCharCode(Number.parseInt(octal, 8));
				i += octal.length - 1;
				continue;
			}
		}
		out += next;
	}
	return out;
}

function recordAwkVar(vars: Map<string, string>, assignment: string): void {
	const eq = assignment.indexOf("=");
	if (eq <= 0) return;
	const name = assignment.slice(0, eq);
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
	vars.set(name, decodeAwkEscapes(assignment.slice(eq + 1)));
}

/** Parse awk options, source programs, `-v` assignments, and file operands. */
function parseAwkArgs(rest: string[]): ParsedAwkArgs {
	let inPlace = false;
	let programProvided = false;
	let fileProgramProvided = false;
	let endOpts = false;
	const operands: string[] = [];
	const sourcePrograms: string[] = [];
	const vars = new Map<string, string>();
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (endOpts) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			const option = resolveAwkLongOption(name);
			if (!option) continue;
			const attachedValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
			const takeValue = () => {
				if (attachedValue !== undefined) return attachedValue;
				if (i + 1 < rest.length) return rest[++i];
				return undefined;
			};
			if (option === "--source") {
				programProvided = true;
				const value = takeValue();
				if (value !== undefined) sourcePrograms.push(value);
				continue;
			}
			if (option === "--file" || option === "--exec" || option === "--include" || option === "--load") {
				const value = takeValue();
				if (option === "--include") {
					if (isAwkInplaceLibrary(value)) inPlace = true;
					else fileProgramProvided = true;
				} else {
					programProvided = true;
					fileProgramProvided = true;
				}
				continue;
			}
			if (option === "--assign") {
				const value = takeValue();
				if (value !== undefined) recordAwkVar(vars, value);
				continue;
			}
			if (AWK_LONG_OPTS_WITH_ARG.has(option) && eq < 0 && i + 1 < rest.length) i++;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			operands.push(arg);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			const attached = arg.slice(j + 1);
			const takeValue = () => {
				if (attached) return attached.startsWith("=") ? attached.slice(1) : attached;
				if (i + 1 < rest.length) return rest[++i];
				return undefined;
			};
			if (opt === "i") {
				const value = takeValue();
				if (isAwkInplaceLibrary(value)) inPlace = true;
				else fileProgramProvided = true;
				break;
			}
			if (opt === "l") {
				programProvided = true;
				fileProgramProvided = true;
				takeValue();
				break;
			}
			if (opt === "v") {
				const value = takeValue();
				if (value !== undefined) recordAwkVar(vars, value);
				break;
			}
			if (opt === "e") {
				programProvided = true;
				const value = takeValue();
				if (value !== undefined) sourcePrograms.push(value);
				break;
			}
			if (opt === "f" || opt === "E") {
				programProvided = true;
				fileProgramProvided = true;
				if (!attached && i + 1 < rest.length) i++;
				break;
			}
			if (AWK_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i++;
				break;
			}
		}
	}
	const programs = [...sourcePrograms];
	if (!fileProgramProvided && sourcePrograms.length === 0 && operands.length > 0) {
		programs.push(operands[0]!);
	}
	return { inPlace, operands, programProvided, programFromFile: fileProgramProvided, programs, vars };
}

type AwkToken =
	| { type: "string"; value: string }
	| { type: "word"; value: string }
	| { type: "punct"; value: string }
	| { type: "regex" };

function isAwkOperandToken(token: AwkToken | undefined): boolean {
	if (!token) return false;
	if (token.type === "string" || token.type === "word" || token.type === "regex") return true;
	return token.type === "punct" && (token.value === ")" || token.value === "]" || token.value === "++" || token.value === "--");
}

function tokenizeAwkProgram(program: string): AwkToken[] {
	const tokens: AwkToken[] = [];
	let canStartRegex = true;
	let i = 0;
	while (i < program.length) {
		const ch = program[i]!;
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "\n") {
			tokens.push({ type: "punct", value: "\n" });
			canStartRegex = true;
			i++;
			continue;
		}
		if (ch === "#") {
			while (i < program.length && program[i] !== "\n") i++;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			let escaped = false;
			while (j < program.length) {
				if (!escaped && program[j] === '"') break;
				if (!escaped && program[j] === "\\") escaped = true;
				else escaped = false;
				j++;
			}
			const raw = program.slice(i + 1, j);
			tokens.push({ type: "string", value: decodeAwkEscapes(raw) });
			canStartRegex = false;
			i = j < program.length ? j + 1 : j;
			continue;
		}
		if (ch === "/" && canStartRegex) {
			let j = i + 1;
			let escaped = false;
			let inClass = false;
			while (j < program.length) {
				const c = program[j]!;
				if (!escaped && c === "\\") {
					escaped = true;
					j++;
					continue;
				}
				if (!escaped && c === "[") inClass = true;
				else if (!escaped && c === "]") inClass = false;
				else if (!escaped && !inClass && c === "/") break;
				escaped = false;
				j++;
			}
			if (j < program.length) {
				tokens.push({ type: "regex" });
				canStartRegex = false;
				i = j + 1;
				continue;
			}
		}
		if (/[A-Za-z_]/.test(ch)) {
			let j = i + 1;
			while (j < program.length && /[A-Za-z0-9_]/.test(program[j]!)) j++;
			const value = program.slice(i, j);
			tokens.push({ type: "word", value });
			canStartRegex = ["print", "printf", "getline", "return", "exit", "delete"].includes(value);
			i = j;
			continue;
		}
		if (/[0-9]/.test(ch)) {
			let j = i + 1;
			while (j < program.length && /[0-9.eE+-]/.test(program[j]!)) j++;
			tokens.push({ type: "word", value: program.slice(i, j) });
			canStartRegex = false;
			i = j;
			continue;
		}
		const two = program.slice(i, i + 2);
		if (
			[">>", ">=", "<=", "==", "!=", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "%=", "^=", "!~"].includes(
				two,
			)
		) {
			tokens.push({ type: "punct", value: two });
			canStartRegex = !["++", "--"].includes(two);
			i += 2;
			continue;
		}
		tokens.push({ type: "punct", value: ch });
		canStartRegex = !isAwkOperandToken(tokens.at(-1));
		if (ch === "/" || ch === "~") canStartRegex = true;
		i++;
	}
	return tokens;
}

function collectAwkAssignedVars(tokens: readonly AwkToken[]): Set<string> {
	const assigned = new Set<string>();
	const assignmentOps = new Set(["=", "+=", "-=", "*=", "/=", "%=", "^="]);
	for (let i = 0; i < tokens.length - 1; i++) {
		const token = tokens[i]!;
		const next = tokens[i + 1]!;
		if (token.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) {
			if (next.type === "punct" && assignmentOps.has(next.value)) assigned.add(token.value);
			if (token.value === "getline" && next.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(next.value)) {
				assigned.add(next.value);
			}
		}
	}
	return assigned;
}

function evaluateAwkExpression(
	tokens: readonly AwkToken[],
	vars: ReadonlyMap<string, string>,
	assigned: ReadonlySet<string>,
): string | undefined {
	let i = 0;
	const parseConcat = (stopAtParen: boolean): string | undefined => {
		let out = "";
		let parts = 0;
		while (i < tokens.length) {
			const token = tokens[i]!;
			if (token.type === "punct" && token.value === "(") {
				i++;
				const inner = parseConcat(true);
				const closing = tokens[i];
				if (inner === undefined || closing?.type !== "punct" || closing.value !== ")") return undefined;
				i++;
				out += inner;
				parts++;
				continue;
			}
			if (stopAtParen && token.type === "punct" && token.value === ")") break;
			if (token.type === "string") {
				out += token.value;
				parts++;
				i++;
				continue;
			}
			if (token.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) {
				if (assigned.has(token.value) || !vars.has(token.value)) return undefined;
				out += vars.get(token.value)!;
				parts++;
				i++;
				continue;
			}
			return undefined;
		}
		return parts > 0 ? out : undefined;
	};
	const value = parseConcat(false);
	return i === tokens.length ? value : undefined;
}

function awkCommandMutatesForeignPath(
	command: string,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (command === UNRESOLVED_PATH) return true;
	return containsCrossWorktreeWriteCommandWithContext(
		command,
		baseCwd,
		repoRoot,
		depth + 1,
		ownWorktreesDir,
		undefined,
		undefined,
		currentCwd,
	);
}

function awkProgramMutatesForeignPath(
	parsed: ParsedAwkArgs,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (parsed.programFromFile) return true;
	for (const program of parsed.programs) {
		if (program === UNRESOLVED_PATH) return true;
		const tokens = tokenizeAwkProgram(program);
		for (let i = 0; i + 1 < tokens.length; i++) {
			const at = tokens[i]!;
			const directive = tokens[i + 1]!;
			if (
				at.type === "punct" &&
				at.value === "@" &&
				directive.type === "word" &&
				(directive.value === "include" || directive.value === "load")
			) {
				return true;
			}
		}
		const assigned = collectAwkAssignedVars(tokens);
		const foreignPath = (target: string) =>
			isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
		const commandWrites = (command: string) =>
			awkCommandMutatesForeignPath(command, currentCwd, baseCwd, repoRoot, ownWorktreesDir, depth);
		const isTerminator = (token: AwkToken) =>
			token.type === "punct" && (token.value === ";" || token.value === "\n" || token.value === "}");
		const newlineContinuesStatement = (index: number): boolean => {
			for (let k = index - 1; k >= 0; k--) {
				const previous = tokens[k]!;
				if (previous.type === "punct" && previous.value === "\n") continue;
				return (
					previous.type === "punct" &&
					[",", "+", "-", "*", "/", "%", "^", "=", "==", "!=", "<", "<=", ">=", "&&", "||", "?", ":"].includes(
						previous.value,
					)
				);
			}
			return false;
		};
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token.type === "word" && token.value === "system") {
				const openParen = tokens[i + 1];
				if (openParen?.type !== "punct" || openParen.value !== "(") continue;
				let parens = 1;
				let end = i + 2;
				while (end < tokens.length && parens > 0) {
					const inner = tokens[end]!;
					if (inner.type === "punct" && inner.value === "(") parens++;
					else if (inner.type === "punct" && inner.value === ")") parens--;
					if (parens > 0) end++;
				}
				if (parens > 0) return true;
				const command = evaluateAwkExpression(tokens.slice(i + 2, end), parsed.vars, assigned);
				if (command === undefined || commandWrites(command)) return true;
				i = end;
				continue;
			}
			if (token.type === "word" && token.value === "getline") {
				const pipeIdx = i - 1;
				const pipeToken = pipeIdx >= 0 ? tokens[pipeIdx] : undefined;
				if (pipeToken?.type !== "punct" || pipeToken.value !== "|") continue;
				let start = pipeIdx;
				let parens = 0;
				while (start > 0) {
					const prev = tokens[start - 1]!;
					if (prev.type === "punct" && prev.value === ")") {
						parens++;
						start--;
						continue;
					}
					if (prev.type === "punct" && prev.value === "(" && parens > 0) {
						parens--;
						start--;
						continue;
					}
					if (parens > 0) {
						start--;
						continue;
					}
					if (prev.type === "string" || prev.type === "word") {
						start--;
						continue;
					}
					break;
				}
				const command = evaluateAwkExpression(tokens.slice(start, pipeIdx), parsed.vars, assigned);
				if (command === undefined || commandWrites(command)) return true;
				continue;
			}
			if (token.type !== "word" || (token.value !== "print" && token.value !== "printf")) continue;
			let parens = 0;
			let brackets = 0;
			let redirect = -1;
			let redirectOp = "";
			let stop = i + 1;
			for (; stop < tokens.length; stop++) {
				const current = tokens[stop]!;
				if (current.type === "punct") {
					if (current.value === "(") parens++;
					else if (current.value === ")" && parens > 0) parens--;
					else if (current.value === "[") brackets++;
					else if (current.value === "]" && brackets > 0) brackets--;
				}
				if (parens !== 0 || brackets !== 0) continue;
				if (current.type === "punct" && current.value === "\n" && newlineContinuesStatement(stop)) continue;
				if (isTerminator(current)) break;
				if (current.type === "punct" && (current.value === ">" || current.value === ">>" || current.value === "|")) {
					redirect = stop;
					redirectOp = current.value;
					break;
				}
			}
			if (redirect < 0) continue;
			let targetEnd = redirect + 1;
			let targetParens = 0;
			for (; targetEnd < tokens.length; targetEnd++) {
				const current = tokens[targetEnd]!;
				if (current.type === "punct") {
					if (current.value === "(") targetParens++;
					else if (current.value === ")" && targetParens > 0) targetParens--;
				}
				if (targetParens !== 0) continue;
				if (isTerminator(current)) break;
				if (current.type === "punct" && (current.value === ">" || current.value === ">>" || current.value === "|")) break;
			}
			const target = evaluateAwkExpression(tokens.slice(redirect + 1, targetEnd), parsed.vars, assigned);
			if (target === undefined) return true;
			if (redirectOp === "|") {
				if (commandWrites(target)) return true;
			} else if (foreignPath(target)) {
				return true;
			}
		}
	}
	return false;
}

function printfVarNameLooksDangerous(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
): boolean {
	if (rawWord?.expanded || (rawWord?.expansions?.length ?? 0) > 0) return true;
	const resolved = resolveWordText(rawWord, fallback, ctx);
	if (resolved === undefined) return true;
	for (const candidate of [fallback, rawWord?.text ?? "", resolved]) {
		if (!candidate) continue;
		if (candidate.includes(UNRESOLVED_PATH)) return true;
		if (candidate.includes("[") || candidate.includes("$") || candidate.includes("`")) return true;
		if (candidate.startsWith("GIT_")) return true;
	}
	return false;
}

/** `printf -v 'a[$(...)]'` evaluates variable-name subscripts as arithmetic; refuse `-v` with risky names. */
function printfAssignsDangerousVar(
	rest: readonly string[],
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
): boolean {
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-" || arg.startsWith("--")) continue;
		const vIndex = arg.indexOf("v", 1);
		if (vIndex < 0) continue;
		if (raw?.[i]?.expanded || (raw?.[i]?.expansions?.length ?? 0) > 0) return true;
		const attached = arg.slice(vIndex + 1);
		if (attached.length > 0) {
			if (printfVarNameLooksDangerous(raw?.[i], attached, ctx)) return true;
			continue;
		}
		const next = rest[i + 1];
		if (next !== undefined) {
			if (printfVarNameLooksDangerous(raw?.[i + 1], next, ctx)) return true;
			i += 1;
		}
	}
	return false;
}

const ARRAY_SUBSCRIPT_BUILTINS = new Set([
	"let", "[[", "test", "read", "unset", "declare", "typeset", "local", "readonly", "export",
]);

function arraySubscriptArgLooksDangerous(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
): boolean {
	const resolved = resolveWordText(rawWord, fallback, ctx);
	const dynamic = Boolean(rawWord?.expanded || (rawWord?.expansions?.length ?? 0) > 0 || resolved === undefined);
	for (const candidate of [fallback, rawWord?.text ?? "", resolved]) {
		if (!candidate || !candidate.includes("[")) continue;
		if (dynamic || candidate.includes("$") || candidate.includes("`") || candidate.includes(UNRESOLVED_PATH)) return true;
	}
	return false;
}

/** Bash array-subscript arithmetic can execute single-quoted command substitutions (`let 'a[$(id)]'`); fail closed. */
function builtinUsesDangerousArraySubscript(
	cmd: string,
	rest: readonly string[],
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
): boolean {
	if (cmd === "printf") return printfAssignsDangerousVar(rest, raw, ctx);
	if (!ARRAY_SUBSCRIPT_BUILTINS.has(cmd)) return false;
	for (let i = 0; i < rest.length; i++) {
		if (arraySubscriptArgLooksDangerous(raw?.[i], rest[i] ?? "", ctx)) return true;
	}
	return false;
}

const MAKE_SHORT_OPTIONS_WITH_VALUE = new Set(["C", "f", "I", "o", "W"]);
const CPIO_SHORT_OPTIONS_WITH_VALUE = new Set(["E", "H", "I", "O", "F", "R", "M"]);

type ToolDirectoryOptionKind = "dir" | "manifest";

interface ToolDirectoryOptionSpec {
	long: ReadonlyArray<{ canonical: string; minPrefixLength: number; kind: ToolDirectoryOptionKind }>;
	short: ReadonlyMap<string, ToolDirectoryOptionKind>;
	shortOptionsWithValue?: ReadonlySet<string>;
}

function toolDirectoryOptionSpec(cmd: string): ToolDirectoryOptionSpec | undefined {
	const name = commandBasename(cmd);
	if (name === "make" || name === "gmake") {
		return {
			long: [{ canonical: "--directory", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: MAKE_SHORT_OPTIONS_WITH_VALUE,
		};
	}
	if (PNPM_BINARIES.has(name)) {
		return {
			long: [
				{ canonical: "--dir", minPrefixLength: 4, kind: "dir" },
				{ canonical: "--directory", minPrefixLength: 4, kind: "dir" },
				{ canonical: "--prefix", minPrefixLength: 5, kind: "dir" },
			],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C"]),
		};
	}
	if (NPM_BINARIES.has(name)) {
		return {
			long: [{ canonical: "--prefix", minPrefixLength: 5, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C"]),
		};
	}
	if (YARN_BINARIES.has(name)) {
		return { long: [{ canonical: "--cwd", minPrefixLength: 4, kind: "dir" }], short: new Map() };
	}
	if (BUN_BINARIES.has(name)) {
		return { long: [{ canonical: "--cwd", minPrefixLength: 4, kind: "dir" }], short: new Map() };
	}
	if (name === "cargo") {
		return {
			long: [{ canonical: "--manifest-path", minPrefixLength: 4, kind: "manifest" }],
			short: new Map(),
		};
	}
	if (name === "cmake") {
		return {
			long: [{ canonical: "--build", minPrefixLength: 4, kind: "dir" }],
			short: new Map([
				["B", "dir"],
				["S", "dir"],
			]),
			shortOptionsWithValue: new Set(["B", "S", "C", "D", "U", "G", "T", "A", "P"]),
		};
	}
	if (name === "ninja") {
		return {
			long: [{ canonical: "--directory", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C", "f"]),
		};
	}
	if (name === "meson") {
		return {
			long: [{ canonical: "--directory", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C"]),
		};
	}
	if (name === "pip" || name === "pip3" || /^pip3\.\d+$/.test(name)) {
		return {
			long: [{ canonical: "--target", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["t", "dir"]]),
			shortOptionsWithValue: new Set(["t", "r", "c", "e", "i", "f"]),
		};
	}
	return undefined;
}

function matchToolShortDirectoryOption(
	arg: string,
	spec: ToolDirectoryOptionSpec,
): { matched: boolean; kind?: ToolDirectoryOptionKind; attached?: string } {
	if (!arg.startsWith("-") || arg.startsWith("--") || arg === "-") return { matched: false };
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		const kind = spec.short.get(ch);
		if (kind) {
			const attached = arg.slice(i + 1);
			return attached ? { matched: true, kind, attached } : { matched: true, kind };
		}
		if (spec.shortOptionsWithValue?.has(ch)) return { matched: false };
	}
	return { matched: false };
}

function rawTokenCouldBeToolDirectoryOption(arg: string, spec: ToolDirectoryOptionSpec): boolean {
	if (!arg.startsWith("-") || arg === "-") return false;
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(0, eq) : arg;
		return spec.long.some((option) => matchLongOptionPrefixName(name, option.canonical, option.minPrefixLength));
	}
	return matchToolShortDirectoryOption(arg, spec).matched;
}

function resolveToolDirectoryWordValue(
	word: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
): string | undefined {
	if (!word?.expanded) return fallback;
	if (!ctx || !word.expansions || word.expansions.length === 0) return undefined;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
		out += word.text.slice(pos, expansion.offset);
		const value = resolveExpansionValue(expansion.raw, ctx);
		if (value !== undefined) {
			out += value;
			pos = expansion.offset;
			continue;
		}
		if (/^\$(?:\{PWD\}|PWD)$/.test(expansion.raw)) {
			out += currentCwd;
			pos = expansion.offset;
			continue;
		}
		const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
		if (sub) {
			const inner = ctx.substitutions[Number(sub[1])];
			if (inner !== undefined && /^\s*pwd(?:\s+-[LP])*\s*$/.test(inner)) {
				out += currentCwd;
				pos = expansion.offset;
				continue;
			}
		}
		return undefined;
	}
	out += word.text.slice(pos);
	return out;
}

function resolveToolDirectoryEffectiveCwd(
	cmd: string,
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): string | undefined {
	const spec = toolDirectoryOptionSpec(cmd);
	if (!spec || currentCwd === CWD_UNKNOWN) return undefined;
	const applyValue = (value: string | undefined, kind: ToolDirectoryOptionKind): string => {
		if (value === undefined) return CWD_UNKNOWN;
		const trimmed = value.trim();
		if (!trimmed || trimmed.startsWith("~") || /[$`*?]/.test(trimmed) || trimmed.includes("[")) return CWD_UNKNOWN;
		const absPath = isAbsolute(trimmed) ? trimmed : resolve(currentCwd, trimmed);
		const targetDir = kind === "manifest" ? dirname(absPath) : absPath;
		if (isForeignRepoPath(targetDir, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return CWD_UNKNOWN;
		const roots = [resolveWorktreeMainRoot(baseCwd), repoRoot ? canonicalExistingPath(repoRoot.trim()) : undefined]
			.filter((root): root is string => Boolean(root && root.trim()))
			.map((root) => canonicalExistingPath(root).replace(/\\/g, "/").replace(/\/+$/, ""));
		if (roots.length > 0) {
			const normalized = canonicalExistingPath(targetDir).replace(/\\/g, "/").replace(/\/+$/, "");
			if (!roots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) return CWD_UNKNOWN;
		}
		return targetDir;
	};
	let effective: string | undefined;
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		const resolvedArg = arg ? resolveToolDirectoryWordValue(raw?.[i], arg, ctx, currentCwd) : undefined;
		if (!resolvedArg) {
			if (arg && raw?.[i]?.expanded && rawTokenCouldBeToolDirectoryOption(arg, spec)) return CWD_UNKNOWN;
			continue;
		}
		if (!endOpts && resolvedArg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (resolvedArg.startsWith("--")) {
			const eq = resolvedArg.indexOf("=");
			const name = eq >= 0 ? resolvedArg.slice(0, eq) : resolvedArg;
			const option = spec.long.find((candidate) =>
				matchLongOptionPrefixName(name, candidate.canonical, candidate.minPrefixLength),
			);
			if (!option) continue;
			if (eq >= 0) {
				effective = applyValue(resolvedArg.slice(eq + 1), option.kind);
				if (effective === CWD_UNKNOWN) return effective;
				continue;
			}
			const next = rest[i + 1];
			if (next === undefined || next.startsWith("-")) return CWD_UNKNOWN;
			const resolvedValue = resolveToolDirectoryWordValue(raw?.[i + 1], next, ctx, currentCwd);
			i += 1;
			if (resolvedValue === undefined) return CWD_UNKNOWN;
			effective = applyValue(resolvedValue, option.kind);
			if (effective === CWD_UNKNOWN) return effective;
			continue;
		}
		if (!resolvedArg.startsWith("-") || resolvedArg === "-") continue;
		const shortOption = matchToolShortDirectoryOption(resolvedArg, spec);
		if (!shortOption.matched || !shortOption.kind) continue;
		if (shortOption.attached !== undefined) {
			const attached = shortOption.attached.startsWith("=")
				? shortOption.attached.slice(1)
				: shortOption.attached;
			effective = applyValue(attached, shortOption.kind);
			if (effective === CWD_UNKNOWN) return effective;
			continue;
		}
		const next = rest[i + 1];
		if (next === undefined || next.startsWith("-")) return CWD_UNKNOWN;
		const resolvedValue = resolveToolDirectoryWordValue(raw?.[i + 1], next, ctx, currentCwd);
		i += 1;
		if (resolvedValue === undefined) return CWD_UNKNOWN;
		effective = applyValue(resolvedValue, shortOption.kind);
		if (effective === CWD_UNKNOWN) return effective;
	}
	return effective;
}

function makeIsReadOnly(rest: readonly string[]): boolean {
	const readOnlyLong = ["--dry-run", "--just-print", "--recon", "--question", "--help", "--version"];
	const valueLong = [
		"--directory",
		"--file",
		"--makefile",
		"--include-dir",
		"--old-file",
		"--assume-old",
		"--what-if",
		"--new-file",
		"--assume-new",
	];
	let endOpts = false;
	let readOnly = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (readOnlyLong.some((option) => matchLongOptionPrefixName(name, option, 4))) readOnly = true;
			if (eq < 0 && valueLong.some((option) => matchLongOptionPrefixName(name, option, 4))) i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "n" || opt === "q" || opt === "h" || opt === "v") {
				readOnly = true;
				continue;
			}
			if (MAKE_SHORT_OPTIONS_WITH_VALUE.has(opt)) {
				if (j === arg.length - 1) i += 1;
				break;
			}
		}
	}
	return readOnly;
}

function isForeignCwdReadOnlyCmd(
	cmd: string,
	rest: string[],
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
): boolean {
	if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return false;
	if (cmd === "printf") return !printfAssignsDangerousVar(rest, raw, ctx);
	if (cmd === "make" || cmd === "gmake") return makeIsReadOnly(rest);
	if (cmd === "less" || cmd === "more") {
		return !lessMoreUsesUnsafePlusArgument(rest) && parseLessMoreLogTargets(rest).length === 0;
	}
	if (cmd === "sort") {
		const danger = parseSortDangerTargets(rest);
		return (
			parseSortOutputTargets(rest).length === 0 &&
			danger.tempTargets.length === 0 &&
			danger.compressPrograms.length === 0
		);
	}
	if (cmd === "uniq" || cmd === "xxd") {
		return (
			secondPositionalOutputTarget(
				rest,
				undefined,
				undefined,
				cmd === "uniq" ? UNIQ_OPTION_SPEC : XXD_OPTION_SPEC,
			) === undefined
		);
	}
	if (cmd === "iconv" || cmd === "shuf") {
		return (
			simpleOutputOptionTargets(
				rest,
				undefined,
				undefined,
				cmd === "iconv" ? ICONV_OPTION_SPEC : SHUF_OPTION_SPEC,
			).length === 0
		);
	}
	if (CROSS_WT_COMPRESSION_COMMANDS.has(cmd)) return compressorIsReadOnly(cmd, rest);
	if (cmd === "tree") {
		return simpleOutputOptionTargets(rest, undefined, undefined, TREE_OPTION_SPEC).length === 0;
	}
	if (cmd === "fd" && hasFdExecOption(rest)) return false;
	if (cmd === "rg" && hasRgCommandExecutionOption(rest)) return false;
	if (CROSS_WT_FOREIGN_CWD_SAFE_HEADS.has(cmd)) return true;
	if (cmd === "sed") {
		const parsed = parseSedPerlArgs("sed", rest);
		return (
			!parsed.inPlace &&
			parsed.scripts.every((script) => {
				const analysis = parseSedScript(script.text);
				return !analysis.runsShellCommand && analysis.writeTargets.length === 0;
			})
		);
	}
	if (cmd === "tar") {
		const parsed = parseTarArgs(rest);
		return parsed.listOnly && parsed.commandPrograms.length === 0;
	}
	if (cmd === "unzip") return parseUnzipArgs(rest).listOnly;
	if (cmd === "cpio") {
		const parsed = parseCpioArgs(rest);
		if (parsed.missingOptionValue) return false;
		return parsed.listOnly || (parsed.createMode && !parsed.extractMode && !parsed.passThrough);
	}
	if (cmd === "find") return !rest.some((a) => FIND_WRITE_ACTIONS.has(a));
	return false;
}

function isHarmlessOutputRedirectTarget(target: string | undefined): boolean {
	const trimmed = target?.trim();
	if (!trimmed) return false;
	return trimmed === "/dev/null" || /^\/dev\/fd\/\d+$/.test(trimmed);
}

function hasUnknownCwdWriteRedirect(
	segment: string | undefined,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	if (segment) {
		for (const target of extractUnquotedOutputRedirectTargets(segment)) {
			if (!isHarmlessOutputRedirectTarget(target)) return true;
		}
	}
	for (const target of tokenOutputRedirectTargets(rest, raw)) {
		const resolved = resolveWordText(target.word, target.arg, ctx);
		if (resolved === undefined || !isHarmlessOutputRedirectTarget(resolved)) return true;
	}
	return false;
}

function isReadOnlyGitCommandForUnknownCwd(
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	const subIdx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	if (subIdx < 0) return true;
	const sub = resolveWordText(raw?.[subIdx], rest[subIdx]!, ctx);
	if (sub === undefined) return false;
	const subArgs = rest.slice(subIdx + 1);
	if (gitOutputOptionTargets(sub, subArgs, raw?.slice(subIdx + 1), ctx).length > 0) return false;
	return isReadOnlyGitAction(sub, subArgs);
}

/**
 * Check whether a shell command executed from inside an isolated worktree attempts a mutating git or filesystem operation
 * against the main repository root or another worktree (e.g. `departments/<dept>/worktree` or a sibling member worktree).
 * Read-only inspection across worktrees (e.g. `git -C <other> log/diff/status/show`, `rg`, `cat`) remains allowed.
 */
export function containsCrossWorktreeWriteCommand(
	command: string,
	baseCwd: string,
	repoRoot?: string,
	depth = 0,
	ownWorktreesDir?: string,
): boolean {
	return containsCrossWorktreeWriteCommandWithContext(command, baseCwd, repoRoot, depth, ownWorktreesDir);
}

function hasForeignRepoPathArgument(
	args: readonly string[],
	rawArgs: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const resolved = resolveWordText(rawArgs?.[i], arg, ctx) ?? UNRESOLVED_PATH;
		if (!resolved) continue;
		if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		const candidates: string[] = [];
		if (resolved.startsWith("-C") && resolved.length > 2) candidates.push(resolved.slice(2));
		if (resolved.startsWith("-")) {
			const eq = resolved.indexOf("=");
			if (eq >= 0) candidates.push(resolved.slice(eq + 1));
		}
		if (resolved.length > 2 && /^-[A-Za-z]/.test(resolved)) candidates.push(resolved.slice(2));
		for (const candidate of candidates) {
			if (isForeignRepoPath(candidate, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
	}
	return false;
}

function containsCrossWorktreeWriteCommandWithContext(
	command: string,
	baseCwd: string,
	repoRoot: string | undefined,
	depth: number,
	ownWorktreesDir: string | undefined,
	inherited?: InheritedGitConfig,
	initialEnv?: Map<string, string>,
	initialCwd?: string,
	initialHops = 0,
): boolean {
	if (!command || depth > 4) return false;
	return inspectShellCommand(
		command,
		depth,
		(cmd, rest, env, cwd, raw, segment, headExpanded, ctx, expandedHead) => {
			const segmentEnv = mergePrefixEnv(initialEnv, env);
			let effectiveCwd = cwd ?? baseCwd;
			let effectiveCmd = cmd;
			let effectiveRest = rest;
			let effectiveRaw = raw;
			if (headExpanded && expandedHead) {
				const resolvedHead = ctx ? resolveWordText(expandedHead.word, expandedHead.fallback, ctx) : undefined;
				if (resolvedHead && resolvedHead.trim()) {
					effectiveCmd = commandBasename(resolvedHead);
					effectiveRest = expandedHead.args;
					effectiveRaw = expandedHead.rawArgs;
				} else if (
					hasForeignRepoPathArgument(
						expandedHead.args,
						expandedHead.rawArgs,
						ctx,
						effectiveCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				) {
					return true;
				}
			} else if (
				headExpanded &&
				hasForeignRepoPathArgument(
					[cmd, ...rest],
					raw,
					ctx,
					effectiveCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			) {
				return true;
			}
			const toolDirectoryCwd = resolveToolDirectoryEffectiveCwd(
				effectiveCmd,
				effectiveRest,
				effectiveRaw,
				ctx,
				effectiveCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			);
			if (toolDirectoryCwd !== undefined) effectiveCwd = toolDirectoryCwd;
			if (effectiveCwd === CWD_UNKNOWN) {
				if (hasUnknownCwdWriteRedirect(segment, effectiveRest, effectiveRaw, ctx)) return true;
				if (effectiveCmd === "git" || effectiveCmd === "git.exe") {
					const unknownSubIdx = firstPositionalIndex(effectiveRest, GIT_GLOBAL_OPTS_WITH_VALUE, effectiveRaw);
					if (
						unknownSubIdx >= 0 &&
						gitExecutableConfigMutatesForeign(
							effectiveRest,
							unknownSubIdx,
							effectiveRaw,
							baseCwd,
							repoRoot,
							CWD_UNKNOWN,
							ownWorktreesDir,
							depth,
						)
					)
						return true;
					return !isReadOnlyGitCommandForUnknownCwd(effectiveRest, effectiveRaw, ctx);
				}
				return !isForeignCwdReadOnlyCmd(effectiveCmd, effectiveRest, effectiveRaw, ctx);
			}
			const detect = (
				innerCmd: string,
				innerRest: string[],
				innerRaw?: readonly ShellWord[],
				innerEnv?: Map<string, string>,
				innerCwd?: string,
				innerSegment?: string,
				_innerHeadExpanded?: boolean,
				innerCtx?: ShellVarContext,
			): boolean => {
				let targetCwd = innerCwd ?? effectiveCwd;
				const toolDirectoryCwd = resolveToolDirectoryEffectiveCwd(
					innerCmd,
					innerRest,
					innerRaw,
					innerCtx,
					targetCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				);
				if (toolDirectoryCwd !== undefined) targetCwd = toolDirectoryCwd;
				if (targetCwd === CWD_UNKNOWN) {
					const effectiveSegment = innerSegment ?? segment;
					if (hasUnknownCwdWriteRedirect(effectiveSegment, innerRest, innerRaw, innerCtx)) return true;
					if (innerCmd === "git" || innerCmd === "git.exe") {
						const unknownSubIdx = firstPositionalIndex(innerRest, GIT_GLOBAL_OPTS_WITH_VALUE, innerRaw);
						if (
							unknownSubIdx >= 0 &&
							gitExecutableConfigMutatesForeign(
								innerRest,
								unknownSubIdx,
								innerRaw,
								baseCwd,
								repoRoot,
								CWD_UNKNOWN,
								ownWorktreesDir,
								depth,
							)
						)
							return true;
						return !isReadOnlyGitCommandForUnknownCwd(innerRest, innerRaw, innerCtx);
					}
					return !isForeignCwdReadOnlyCmd(innerCmd, innerRest, innerRaw, innerCtx);
				}
				const targetEnv = mergePrefixEnv(segmentEnv, innerEnv);
				if (
					tokensMutateForeignGit(
						innerCmd,
						innerRest,
						targetEnv,
						targetCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
						innerRaw,
						inherited,
						initialHops,
						depth,
						innerCtx,
					)
				) {
					return true;
				}
				return tokensMutateForeignFiles(
					innerCmd,
					innerRest,
					targetCwd,
					baseCwd,
					repoRoot,
					innerSegment ?? segment,
					ownWorktreesDir,
					innerRaw,
					innerCtx,
					depth,
				);
			};
			if (
				detect(effectiveCmd, effectiveRest, effectiveRaw, undefined, effectiveCwd, segment, undefined, ctx)
			)
				return true;
			if (
				effectiveCwd !== CWD_UNKNOWN &&
				isForeignRepoPath(
					effectiveCwd,
					baseCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			) {
				if (
					effectiveCmd !== "git" &&
					effectiveCmd !== "git.exe" &&
					!isForeignCwdReadOnlyCmd(effectiveCmd, effectiveRest, effectiveRaw, ctx)
				)
					return true;
			}
			if (isForeignCwdReadOnlyCmd(effectiveCmd, effectiveRest, effectiveRaw, ctx)) return false;
			return scanLauncherWordStarts(effectiveCmd, effectiveRest, effectiveRaw, cwd, depth, detect, true);
		},
		initialCwd ?? baseCwd,
		undefined,
		true,
	);
}

/** Check whether a shell command tries to symlink the whole `node_modules` directory into the workspace via `ln -s` (allowing symlinks that point at a `/tmp` build directory). */
export function containsWorktreeNodeModulesSymlinkCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// Same reasoning as the install check: `l'n'` / `l\n` spell `ln`, and `node_'modules'` spells the protected target, so the
	// cheap substring pre-gate would answer false before tokenization could merge the fragments.
	return inspectShellCommand(command, depth, (cmd, rest, _env, _cwd, raw, _segment, headExpanded) => {
		if (headExpanded) {
			const words = [cmd, ...rest];
			for (let i = 0; i < words.length; i++) {
				const word = words[i]!;
				if (LN_BINARIES.has(commandBasename(word)) && tokensLinkWorktreeNodeModules(commandBasename(word), words.slice(i + 1))) {
					return true;
				}
			}
			// The binary itself came from an expansion (`$(echo ln) -s /x node_modules`), so the literal `ln` never
			// reaches `tokensLinkWorktreeNodeModules`; any dynamic head touching `ln`/`node_modules` must stay blocked.
			if (words.some((word) => LN_BINARIES.has(commandBasename(word)) || isNodeModulesPath(word))) return true;
		}
		if (tokensLinkWorktreeNodeModules(cmd, rest)) return true;
		return scanLauncherWordStarts(cmd, rest, raw, undefined, depth, (inner, innerRest) =>
			tokensLinkWorktreeNodeModules(inner, innerRest),
		);
	});
}

/** Whether the target path of `write`/`edit` falls inside the isolated worktree's `node_modules` tree (temporary `/tmp` directories are allowed). */
export function isWorktreeNodeModulesWritePath(rawPath: string, cwd: string, isolated = false): boolean {
	const trimmed = rawPath.trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	if (/^(?:\$TMPDIR|\$\{TMPDIR\})(?:\/|$)/.test(normalizedRaw) && !normalizedRaw.split("/").includes("..")) return false;
	const resolvedTarget = isAbsolute(normalizedRaw) ? resolve(normalizedRaw) : resolve(cwd, normalizedRaw);
	const abs = resolvedTarget.replace(/\\/g, "/");
	const normCwd = resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	const canonicalAbs = canonicalExistingPath(resolvedTarget).replace(/\\/g, "/");
	const canonicalCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	const canonicalModules = canonicalExistingPath(join(canonicalCwd, "node_modules")).replace(/\\/g, "/").replace(/\/+$/, "");
	const isInside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);
	if (isolated) {
		const cwdModules = `${normCwd}/node_modules`;
		if (isInside(abs, cwdModules) || isInside(canonicalAbs, canonicalModules)) return true;
		// A symlinked package inside node_modules can resolve past node_modules; inspect existing ancestors so the lexical alias
		// (alias -> node_modules) is still recognized even when a deeper package symlink points into the main repo.
		let probe = dirname(resolvedTarget);
		while (probe !== dirname(probe)) {
			if (isInside(canonicalExistingPath(probe).replace(/\\/g, "/").replace(/\/+$/, ""), canonicalModules)) return true;
			if (probe === normCwd) break;
			probe = dirname(probe);
		}
	}
	const worktreeNodeModules = /(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:worktrees\/[^/]+|members\/[^/]+\/worktrees\/[^/]+|departments\/[^/]+\/worktree)\/node_modules(?:\/|$)/;
	return worktreeNodeModules.test(abs) || worktreeNodeModules.test(canonicalAbs);
}

// Steward tmp/patches allowances are anchored to the repo root: `.pi/steward/tmp/**`, `.pi/steward/patches/**`,
// `.pi/steward/teams/<team>/tmp/**`, `.pi/steward/teams/<team>/patches/**` (and the legacy `.steward/**` spelling).
// A nested look-alike inside source trees (`src/x/.pi/steward/tmp/...`) is never a legitimate team artifact path.
const STEWARD_ROOT_TMP_RE = /^\.(?:pi\/)?steward\/(?:tmp|teams\/[^/]+\/tmp)(?:\/|$)/;
const STEWARD_ROOT_ARTIFACT_RE = /^\.(?:pi\/)?steward\/(?:(?:patches|tmp)|teams\/[^/]+\/(?:patches|tmp))(?:\/|$)/;

/**
 * Decide whether a `write`/`edit` target path inside an isolation worktree escapes to the main repo root or another task's worktree.
 *
 * Allowed:
 * - inside the current isolation worktree directory (`node_modules/**` is separately blocked by `isWorktreeNodeModulesWritePath`);
 * - `/tmp`, `/var/tmp`, `$TMPDIR` temporary directories;
 * - team state directories under the main repo's `.pi/steward/**` (or `.steward/**`) that are not `worktrees/` (e.g. the shared `patches/` archive).
 */
export function isWorktreeOutOfBoundsWritePath(
	rawPath: string,
	cwd: string,
	isolated = false,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	if (!isolated && !isIsolatedWorktreeDir(cwd)) return false;
	const trimmed = rawPath.trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	// Pass only the unexpanded `$TMPDIR` temporary-directory expression directly; real paths (including `/tmp`) must first be checked against the current repo's `mainRoot`,
	// so a project living under `/tmp/...` cannot bypass the whole escape guard (paths outside the repo under `/tmp/...` are naturally allowed by the `mainRoot` check below).
	if (/^(?:\$TMPDIR|\$\{TMPDIR\})(?:\/|$)/.test(normalizedRaw) && !normalizedRaw.split("/").includes("..")) return false;
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (abs === normCwd || abs.startsWith(`${normCwd}/`)) return false;
	if (isOwnScratchWorktreePath(abs, normCwd, ownWorktreesDir)) return false;
	// `repoRoot` can be narrower than the git repository (a monorepo sub-package root), so the containment root is the union of
	// the root inferred from the `.git` pointer and the project root: a path inside either of them leaves the worktree.
	const rawRoots = [resolveWorktreeMainRoot(cwd), repoRoot ? canonicalExistingPath(repoRoot.trim()) : undefined];
	const roots = rawRoots
		.filter((root): root is string => Boolean(root && root.trim()))
		.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter((root, index, all) => all.indexOf(root) === index);
	const mainRoot = roots.find((root) => abs === root || abs.startsWith(`${root}/`));
	if (!mainRoot) return false;
	const rel = abs.slice(mainRoot.length + 1);
	// Allow only the team-shared frozen patch archive and project temp directory rooted at the repo root; main-repo sources,
	// nested look-alike paths, sibling packages, state ledgers and other worktrees are all hard-blocked.
	if (STEWARD_ROOT_ARTIFACT_RE.test(rel)) return false;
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
 * Whether a `manager` who does not yet reside in the department worktree (or another isolation worktree) needs a read-only `bash` sandbox:
 * only effective inside a git repo, aligned with the root-main-directory guard of `write`/`edit`, preventing bypasses through `bash` (`sed -i`, `git commit`,
 * `git merge` etc.) that rewrite the root main directory or merge into superior branches on their own; once resident in the department worktree the session is rebuilt on the new directory and the sandbox lifts automatically.
 * A non-git repo has no department main branch to switch to, so managers keep working in the main directory as usual.
 */
export function managerNeedsReadOnlyBash(cwd: string, hasWorktreeLock = false, projectRoot?: string): boolean {
	if (isIsolatedWorktreeDir(cwd, hasWorktreeLock, projectRoot)) return false;
	return findNearestGitRoot(cwd) !== undefined;
}

/** Whether a manager that has not entered its isolated worktree is trying to rewrite files in the git root repository directly. */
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
	// Preserve the existing monorepo sub-package contract here: a manager starting from a sub-package may still use
	// that sub-package's `.pi/steward/(tmp|patches)` state directory. Only out-of-bounds/read-only/writeScope guards
	// anchor their allowlists strictly to the repository root.
	if (/(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:patches|tmp)(?:\/|$)/.test(rel)) return false;
	return true;
}

/** Whether the `write`/`edit` target path of a read-only analysis task (`readOnly: true`) falls inside the allowed `.pi/steward/tmp/**` temporary directory. */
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
	return STEWARD_ROOT_TMP_RE.test(rel);
}

const PURE_SLEEP_HEADS = new Set(["sleep", "sleep.exe", "start-sleep"]);
const PURE_SLEEP_NOOP_HEADS = new Set(["true", ":"]);

/**
 * Whether a shell command consists exclusively of standalone `sleep` / `Start-Sleep` / Windows `timeout /t` calls
 * (plus optional comments or trivial no-ops `true` / `:`), with no real work before or after.
 *
 * Compound commands that actually do work (e.g. `node server.js & sleep 2 && curl ...`, `for ...; do curl ...; sleep 1; done`,
 * `sleep 1 && git status`, or `rg "sleep 30"`) return `false` and remain allowed.
 */
export function isPureSleepCommand(command: string, depth = 0): boolean {
	if (!command || !command.trim() || depth > 4) return false;
	const { segments, substitutions } = splitShellSegments(command);
	if (substitutions.length > 0) return false;
	let sawSleep = false;
	for (const segment of segments) {
		for (const rawWords of tokenizeSegment(segment)) {
			const words = rawWords;
			const tokens = words.map((word) => word.text);
			if (tokens.length === 0) continue;
			// Windows `timeout /t 30` (checked before `unwrapCommandTokens`, which treats POSIX `timeout <dur> <cmd>` as a launcher).
			const firstNonAssign = tokens.findIndex((tok) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok));
			if (
				firstNonAssign >= 0 &&
				commandBasename(tokens[firstNonAssign]!) === "timeout" &&
				tokens.slice(firstNonAssign + 1).some((arg) => /^\/t$/i.test(arg))
			) {
				sawSleep = true;
				continue;
			}
			const unwrapped = unwrapCommandTokens(tokens);
			if (!unwrapped) return false;
			const cmd = unwrapped.cmd.toLowerCase();
			if (PURE_SLEEP_HEADS.has(cmd)) {
				sawSleep = true;
				continue;
			}
			if (PURE_SLEEP_NOOP_HEADS.has(cmd)) continue;
			if (SHELL_BINARIES.has(cmd) && depth < 4) {
				const inner = parseShellArgs(unwrapped.rest, cmd).commandString?.word;
				if (inner && isPureSleepCommand(inner, depth + 1)) {
					sawSleep = true;
					continue;
				}
			}
			return false;
		}
	}
	return sawSleep;
}

/**
 * Check whether a shell command invokes a mutating `git worktree` subcommand (`add`/`remove`/`move`/`prune`/`lock`/`unlock`/`repair`)
 * against the current project repository (even in non-isolated single-writer sessions), so members always create and drop
 * experimental scratch worktrees strictly inside their own member folder via the `worktree` tool.
 */
export function containsRawGitWorktreeMutateCommand(
	command: string,
	baseCwd: string,
	repoRoot?: string,
	depth = 0,
): boolean {
	if (!command || depth > 4) return false;
	const projectRoots = [repoRoot ? canonicalExistingPath(repoRoot) : undefined, findNearestGitRoot(baseCwd)]
		.filter((root): root is string => Boolean(root && root.trim()))
		.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter((root, idx, all) => all.indexOf(root) === idx);
	if (projectRoots.length === 0) return false;
	const isInProjectRepo = (dir: string): boolean => {
		if (dir === CWD_UNKNOWN) return true;
		const abs = canonicalExistingPath(isAbsolute(dir) ? dir : resolve(baseCwd, dir))
			.replace(/\\/g, "/")
			.replace(/\/+$/, "");
		return projectRoots.some((root) => abs === root || abs.startsWith(`${root}/`));
	};
	function scanRawShell(
		shellCommand: string,
		scanDepth: number,
		startCwd: string,
		inherited?: InheritedGitConfig,
		initialEnv?: Map<string, string>,
		initialHops = 0,
	): boolean {
		if (!shellCommand || scanDepth > 4) return false;
		return inspectShellCommand(
			shellCommand,
			scanDepth,
			(cmd, rest, env, cwd, raw, _segment, headExpanded) => {
				const segmentEnv = mergePrefixEnv(initialEnv, env);
				const effectiveCwd = cwd ?? startCwd;
				const detect = (
					innerCmd: string,
					innerRest: string[],
					innerRaw?: readonly ShellWord[],
					innerEnv?: Map<string, string>,
					innerCwd?: string,
					innerHeadExpanded?: boolean,
				): boolean => {
					const targetCwd = innerCwd ?? effectiveCwd;
					const targetEnv = mergePrefixEnv(segmentEnv, innerEnv);
					return detectsRawWorktreeMutation(
						innerCmd,
						innerRest,
						targetEnv,
						targetCwd,
						Boolean(innerHeadExpanded),
						innerRaw,
						inherited,
						initialHops,
						scanDepth,
					);
				};
				if (detect(cmd, rest, raw, undefined, effectiveCwd, Boolean(headExpanded))) return true;
				return scanLauncherWordStarts(
					cmd,
					rest,
					raw,
					cwd,
					scanDepth,
					(inner, innerRest, innerRaw, innerEnv, innerCwd, _innerSegment, innerHeadExpanded) =>
						detect(inner, innerRest, innerRaw, innerEnv, innerCwd, innerHeadExpanded),
				);
			},
			startCwd,
		);
	}
	function detectsRawWorktreeMutation(
		cmd: string,
		rest: string[],
		env: Map<string, string> | undefined,
		cwd: string | undefined,
		headExpanded: boolean,
		raw?: readonly ShellWord[],
		inherited?: InheritedGitConfig,
		hops = 0,
		scanDepth = depth,
	): boolean {
		if (headExpanded) {
			const words = [cmd, ...rest];
			const wtIdx = words.findIndex((word) => word.toLowerCase() === "worktree");
			if (wtIdx >= 0) {
				const wtArgs = words.slice(wtIdx + 1);
				if (!isReadOnlyGitAction("worktree", wtArgs) && isInProjectRepo(cwd ?? baseCwd)) return true;
			}
			if (cmd !== "git" && cmd !== "git.exe") return false;
		}
		if (cmd !== "git" && cmd !== "git.exe") return false;
		let gitCwd = cwd ?? baseCwd;
		const targetDirs: string[] = [];
		const envWorkTree = env?.get("GIT_WORK_TREE");
		if (envWorkTree) targetDirs.push(isAbsolute(envWorkTree) ? envWorkTree : resolve(gitCwd, envWorkTree));
		const envGitDir = env?.get("GIT_DIR");
		if (envGitDir) targetDirs.push(isAbsolute(envGitDir) ? envGitDir : resolve(gitCwd, envGitDir));
		let subIdx = rest.length;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (arg === "--") {
				subIdx = i + 1;
				break;
			}
			if (!arg.startsWith("-")) {
				subIdx = i;
				break;
			}
			if (arg === "-C" && i + 1 < rest.length) {
				const nextDir = rest[i + 1]!;
				gitCwd = gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
				i += 1;
				continue;
			}
			if (arg.startsWith("-C") && arg.length > 2) {
				const nextDir = arg.slice(2);
				gitCwd = gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
				continue;
			}
			if ((arg === "--work-tree" || arg === "--git-dir") && i + 1 < rest.length) {
				const nextDir = rest[i + 1]!;
				targetDirs.push(gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir));
				i += 1;
				continue;
			}
			if (arg.startsWith("--work-tree=") || arg.startsWith("--git-dir=")) {
				const nextDir = arg.slice(arg.indexOf("=") + 1);
				targetDirs.push(gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir));
				continue;
			}
			if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) i += 1;
		}
		targetDirs.push(gitCwd);
		const sub = rest[subIdx];
		const subArgs = rest.slice(subIdx + 1);
		const targetsProject = targetDirs.some((dir) => isInProjectRepo(dir));
		// A subcommand folded from an expansion cannot be trusted as a builtin: it could resolve to a worktree mutation alias.
		if (subIdx < rest.length && raw?.[subIdx]?.expanded === true) return targetsProject;
		// Resolve git aliases (`-c alias.x=...`, persisted config, `--config-env`, chained aliases) before the direct `worktree` check.
		if (sub && !GIT_BUILTIN_SUBCOMMANDS.has(sub) && !sub.includes("/") && hops < ALIAS_MAX_HOPS) {
			const overrides = gitConfigOverrides(rest, env, raw, inherited);
			const alias = gitAliasLookup(sub, gitAliasScope(rest, subIdx, cwd ?? baseCwd), overrides, env);
			if (alias !== undefined) {
				if ("unknown" in alias) return true;
				const value = alias.value.trim();
				if (value) {
					const nested: InheritedGitConfig = {
						values: new Map([...overrides.values].filter(([key]) => key.startsWith("alias."))),
						unresolvedAliases: overrides.unresolvedAliases,
						configUnknown: overrides.configUnknown,
					};
					// `!command` aliases run through the shell and can invoke git recursively.
					if (value.startsWith("!")) {
						const payload = [value.slice(1).trim(), ...subArgs].filter(Boolean).join(" ");
						return scanRawShell(payload, scanDepth + 1, gitCwd, nested, env, hops + 1);
					}
					// A plain alias value that carries a `#`/`;` token never runs: git refuses the expansion.
					if (stripGitConfigComment(value) !== value) return false;
					const expanded = tokenizeSegment(value)[0] ?? [];
					const words = expanded.map((word) => word.text);
					const head = words[0];
					if (!head) return false;
					return detectsRawWorktreeMutation(
						"git",
						[...rest.slice(0, subIdx), head, ...words.slice(1), ...subArgs],
						env,
						cwd,
						false,
						undefined,
						nested,
						hops + 1,
						scanDepth,
					);
				}
			}
		}
		if (sub?.toLowerCase() !== "worktree" || isReadOnlyGitAction(sub, subArgs)) return false;
		return targetsProject;
	}
	return scanRawShell(command, depth, baseCwd);
}

/** Format an actionable block message when a member tries to `write`/`edit` a repository file outside the task's declared `writeScope`. */
export function formatWriteScopeBlockReason(relPath: string, writeScope: readonly WriteScopeEntry[]): string {
	const formatted = writeScope.map(formatWriteScopeEntry).filter(Boolean);
	const preview = formatted.length <= 6 ? formatted.join(", ") : `${formatted.slice(0, 6).join(", ")} (+${formatted.length - 6} more)`;
	return (
		`Write blocked: \`${relPath}\` is outside this task's declared \`writeScope\` (${preview}). ` +
		`Only files matching \`writeScope\` (plus temporary notes under \`.pi/steward/tmp/\`) may be edited for this task. ` +
		`If editing \`${relPath}\` is genuinely required, call \`report({ kind: "blocker", ... })\` explaining why so your superior can expand \`writeScope\` via \`update_wf\`.`
	);
}

/**
 * Check whether a `write`/`edit` target violates an active task's `writeScope`.
 *
 * Returns the repository-relative path that was rejected, or `undefined` when the write is permitted
 * (matches `writeScope`, targets `.pi/steward/tmp/`, targets the member's own experimental `scratch-*` worktree,
 * or targets a path outside the repository/worktree).
 */
export function findWriteScopeViolationPath(
	rawPath: string,
	cwd: string,
	writeScope: readonly WriteScopeEntry[],
	repoRoot?: string,
	ownWorktreesDir?: string,
): string | undefined {
	if (writeScope.length === 0) return undefined;
	const trimmed = rawPath.trim();
	if (!trimmed) return undefined;
	if (isReadOnlyTaskAllowedWritePath(trimmed, cwd, repoRoot)) return undefined;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	if (/^(?:\$TMPDIR|\$\{TMPDIR\})(?:\/|$)/.test(normalizedRaw) && !normalizedRaw.split("/").includes("..")) {
		return undefined;
	}
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (isOwnScratchWorktreePath(abs, normCwd, ownWorktreesDir)) return undefined;
	if (abs === normCwd) return ".";
	if (abs.startsWith(`${normCwd}/`)) {
		const rel = abs.slice(normCwd.length + 1);
		if (STEWARD_ROOT_TMP_RE.test(rel)) return undefined;
		return writeScope.some((pattern) => matchesScopePattern(rel, pattern)) ? undefined : rel;
	}
	const roots = [resolveWorktreeMainRoot(cwd), repoRoot ? canonicalExistingPath(repoRoot.trim()) : undefined]
		.filter((root): root is string => Boolean(root && root.trim()))
		.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""));
	for (const root of roots) {
		if (abs === root) return ".";
		if (abs.startsWith(`${root}/`)) {
			const rel = abs.slice(root.length + 1);
			if (STEWARD_ROOT_TMP_RE.test(rel)) return undefined;
			return writeScope.some((pattern) => matchesScopePattern(rel, pattern)) ? undefined : rel;
		}
	}
	return undefined;
}

/**
 * `tool_call` guard for isolation worktrees and dependency safety:
 * - `write` / `edit`: hard-block out-of-bounds writes to paths outside `.pi/steward/tmp/**` in read-only analysis tasks (`readOnlyTask: true`),
 *   targets landing in an isolation worktree's `node_modules/**`, out-of-bounds rewrites of the main repo root or other task worktrees from an isolation session,
 *   and direct rewrites of the root main directory by a `manager` who has not yet entered the department worktree in a git repo;
 * - `bash` / `powershell`：
 *   - hard-block whole-directory symlinks of `node_modules` / `.pnpm` in any member session (including `/tmp`-pointing whole-directory links, to prevent reverse rewrites of the main repo's `.pnpm`);
 *   - hard-block `git stash` (including spellings through git aliases: `git -c alias.x=stash x` or a configured `git config alias.q stash` + `git q`) and
 *     package-manager install/dependency-rewriting commands inside an isolation worktree (or when a command explicitly points at a steward worktree), resolving
 *     launchers such as `npx`/`pnpx`/`corepack`/`yarn dlx` to the binary they actually run.
 */
export function checkWorktreeToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean; repoRoot?: string; role?: string; readOnlyTask?: boolean; deliveredFrozen?: boolean; writeScope?: readonly WriteScopeEntry[]; taskWorktreeId?: string; worktreePath?: string; ownWorktreesDir?: string } = {},
): { block: true; reason: string } | undefined {
	const args = record.input ?? record.args;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	// Only annotate when the session host (rack.ts) supplies the cwd's task worktree identity; direct callers without it keep the stable legacy reason.
	const frozenReason = formatDeliveredFrozenBlockReason(
		options.taskWorktreeId,
		options.taskWorktreeId ? (options.worktreePath ?? cwd) : undefined,
	);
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
		if (options.deliveredFrozen) {
			const allowReadOnlyTmp = Boolean(rawPath) && isReadOnlyTaskAllowedWritePath(rawPath!, cwd, options.repoRoot);
			let allowExternalScratch = false;
			if (!allowReadOnlyTmp && rawPath && isSafeScratchDest(rawPath)) {
				const normalizedRaw = rawPath.trim().replace(/\\/g, "/");
				if (/^(?:\$TMPDIR|\$\{TMPDIR\})(?:\/|$)/.test(normalizedRaw) && !normalizedRaw.split("/").includes("..")) {
					allowExternalScratch = true;
				} else {
					const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
						.replace(/\\/g, "/")
						.replace(/\/+$/, "");
					const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
					const roots = [resolveWorktreeMainRoot(cwd), options.repoRoot ? canonicalExistingPath(options.repoRoot.trim()) : undefined]
						.filter((root): root is string => Boolean(root && root.trim()))
						.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""));
					const insideRepoOrWorktree =
						abs === normCwd ||
						abs.startsWith(`${normCwd}/`) ||
						roots.some((root) => abs === root || abs.startsWith(`${root}/`));
					allowExternalScratch = !insideRepoOrWorktree;
				}
			}
			if (!allowReadOnlyTmp && !allowExternalScratch) {
				return { block: true, reason: frozenReason };
			}
			return undefined;
		}
		if (rawPath && isWorktreeNodeModulesWritePath(rawPath, cwd, isolated)) {
			return { block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON };
		}
		if (rawPath && isWorktreeOutOfBoundsWritePath(rawPath, cwd, isolated, options.repoRoot, options.ownWorktreesDir)) {
			return { block: true, reason: WORKTREE_OUTSIDE_WRITE_BLOCK_REASON };
		}
		if (options.role === "manager" && !isolated && rawPath && isManagerRootRepoWritePath(rawPath, cwd, options.repoRoot)) {
			return { block: true, reason: MANAGER_ROOT_WRITE_BLOCK_REASON };
		}
		if (rawPath && options.writeScope && options.writeScope.length > 0) {
			const violated = findWriteScopeViolationPath(rawPath, cwd, options.writeScope, options.repoRoot, options.ownWorktreesDir);
			if (violated) {
				return { block: true, reason: formatWriteScopeBlockReason(violated, options.writeScope) };
			}
		}
		return undefined;
	}
	if (record.toolName !== "bash" && record.toolName !== "powershell") return undefined;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!command?.trim()) return undefined;
	if (options.deliveredFrozen && !isReadOnlyCommand(command)) {
		return { block: true, reason: frozenReason };
	}
	if (options.role === "manager" && isPureSleepCommand(command)) {
		return { block: true, reason: WORKTREE_PURE_SLEEP_BLOCK_REASON };
	}
	if (options.isolated !== false && containsWorktreeNodeModulesSymlinkCommand(command)) {
		return { block: true, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON };
	}
	if (!isolated && containsRawGitWorktreeMutateCommand(command, cwd, options.repoRoot)) {
		return { block: true, reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON };
	}
	const targetsWorktree = isolated || (options.isolated !== false && STEWARD_WORKTREE_PATH.test(command));
	if (!targetsWorktree) return undefined;
	if (isolated && containsCrossWorktreeWriteCommand(command, cwd, options.repoRoot, 0, options.ownWorktreesDir)) {
		return { block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON };
	}
	if (containsGitStashCommand(command, 0, cwd)) return { block: true, reason: WORKTREE_STASH_BLOCK_REASON };
	if (containsWorktreeDepInstallCommand(command)) return { block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON };
	return undefined;
}

/**
 * Locate the project-local `node_modules/.bin` directory for a worktree shell command:
 * prefer `<cwd>/node_modules/.bin` (the isolated worktree's projected `.bin`, or main repo `.bin` when running from root),
 * falling back to `<mainRepo>/node_modules/.bin` when the worktree has no projection yet.
 */
export function resolveWorktreeBinDir(cwd: string, repoRoot?: string): string | undefined {
	const candidates: string[] = [];
	const trimmed = cwd.trim();
	if (trimmed) candidates.push(join(resolve(trimmed), "node_modules", ".bin"));
	const mainRoot = repoRoot?.trim() || (trimmed ? resolveWorktreeMainRoot(trimmed) : undefined);
	if (mainRoot) {
		const mainBin = join(resolve(mainRoot), "node_modules", ".bin");
		if (!candidates.includes(mainBin)) candidates.push(mainBin);
	}
	for (const candidate of candidates) {
		try {
			if (statSync(candidate).isDirectory()) return candidate;
		} catch {
			// Skip nonexistent or inaccessible directories.
		}
	}
	return undefined;
}

function worktreePathEnvPrefix(toolName: "bash" | "powershell", binDir: string): string {
	if (toolName === "powershell") {
		const escaped = binDir.replace(/'/g, "''");
		return `$env:PATH = '${escaped};' + $env:PATH\n`;
	}
	const escaped = binDir.replace(/'/g, "'\\''");
	return `export PATH='${escaped}':"$PATH"\n`;
}

/**
 * When commands run inside an isolation worktree, target a steward worktree path, or run `pnpm` in a `/tmp` temp directory:
 * 1. inject `pnpm_config_verify_deps_before_run=false` so pnpm 12+ does not auto-trigger an implicit `install` that rewrites main-repo `.pnpm` links;
 * 2. prepend `<worktree>/node_modules/.bin` (falling back to `<mainRepo>/node_modules/.bin`) to `PATH` when present so local project binaries
 *    (`tsc`, `biome`, `vitest`, etc.) always win over broken or mismatched host/global shims.
 */
export function rewriteWorktreeBashEnv(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean; repoRoot?: string } = {},
): boolean {
	if (record.toolName !== "bash" && record.toolName !== "powershell") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	const scratchPnpm = TOUCHES_SCRATCH_DIR.test(command) && /\b(?:pnpm|pn)(?:\.(?:exe|cmd))?\b/i.test(command);
	if (!isolated && !STEWARD_WORKTREE_PATH.test(command) && !scratchPnpm) return false;
	const pnpmPrefix = record.toolName === "powershell" ? PWSH_PNPM_ENV_PREFIX : BASH_PNPM_ENV_PREFIX;
	if (command.startsWith(pnpmPrefix)) return false;
	const binDir = resolveWorktreeBinDir(cwd, options.repoRoot);
	const pathPrefix = binDir ? worktreePathEnvPrefix(record.toolName, binDir) : "";
	args.command = `${pnpmPrefix}${pathPrefix}${command}`;
	return true;
}

/**
 * Full judgment + rewriting of `bash`/`powershell` commands in read-only analysis tasks (the read-only branch of `createWorktreeGuardExtension`).
 *
 * Order is the crux of this section: **first** sandbox-rewrite or statically whitelist-check the original command, **then** prepend the pnpm environment prefix.
 * Reversed, the degraded path (no bwrap) would treat the injected `export pnpm_config_verify_deps_before_run=false` as a
 * non-whitelisted command and block all read-only research. bwrap passes env vars through by default, and a leading `export` crosses `--` into the shell inside the sandbox.
 */
export function guardReadOnlyTaskBashCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		repoRoot?: string;
	} = {},
): { block: true; reason: string } | undefined {
	return guardReadOnlyBashWithFallback(record, cwd, READONLY_TASK_BASH_BLOCK_REASON, options);
}

/**
 * Role-level read-only `bash`/`powershell` guard for `reviewer`, `explorer`, and pre-worktree `manager` sessions.
 *
 * Uses the same order as `guardReadOnlyTaskBashCall`:
 * 1) try wrapping `bash` in the kernel `bwrap` read-only sandbox when enabled and available;
 * 2) when `bwrap` is unavailable, `enableReadonlySandbox` is false, or the tool is `powershell`, fall back to the
 *    static `isReadOnlyCommand` allowlist on the original command (blocking mutating commands instead of failing open);
 * 3) inject worktree `pnpm` / `PATH` env prefixes afterwards so `export ...` never breaks `isReadOnlyCommand`.
 */
export function guardReadOnlyRoleBashCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		role: string;
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		repoRoot?: string;
	},
): { block: true; reason: string } | undefined {
	const blockReason = options.role === "manager" ? MANAGER_ROOT_BASH_BLOCK_REASON : READONLY_ROLE_BASH_BLOCK_REASON;
	return guardReadOnlyBashWithFallback(record, cwd, blockReason, options);
}

function guardReadOnlyBashWithFallback(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	blockReason: string,
	options: {
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		repoRoot?: string;
	} = {},
): { block: true; reason: string } | undefined {
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : "";
	const projectRoot = options.repoRoot ?? resolveWorktreeMainRoot(cwd) ?? findNearestGitRoot(cwd) ?? cwd;
	// Prefer the Linux bwrap kernel-level read-only sandbox when enabled and available; when bwrap is absent,
	// disabled by config, or running under powershell, fall back to the static read-only command allowlist.
	const sandboxed =
		record.toolName === "bash" &&
		rewriteReadOnlyBashToolCall(record, cwd, {
			enabled: options.enableReadonlySandbox !== false,
			...(options.sandboxAvailable ? { sandboxAvailable: options.sandboxAvailable } : {}),
			projectRoot,
		});
	if (!sandboxed && command.trim() && !isReadOnlyCommand(command)) {
		return { block: true, reason: blockReason };
	}
	rewriteWorktreeBashEnv(record, cwd, {
		...(options.isolated === undefined ? {} : { isolated: options.isolated }),
		repoRoot: projectRoot,
	});
	return undefined;
}
