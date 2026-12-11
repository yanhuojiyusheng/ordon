/**
 * Tool guard inside isolation worktrees:
 * 1. forbid `git stash` (multiple worktrees share one `.git/refs/stash` stack, so concurrency rewrites each other's directories);
 * 2. forbid package-manager install/dependency-rewriting commands (`pnpm install`/`add`/`npm install`/`yarn`/`bun install` etc.);
 * 3. forbid symlinking the main repo's whole `node_modules` directory into the current worktree (`ln -s .../node_modules node_modules`);
 * 4. auto-inject `pnpm_config_verify_deps_before_run=false` so pnpm 12+ running `pnpm check`/`pnpm unit` and similar
 *    scripts does not implicitly reinstall dependencies over a mismatched `.pnpm-workspace-state-v1.json` path.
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
const TRANSPARENT_WRAPPERS = new Set(["env", "command", "builtin", "time", "nice", "nohup", "timeout", "exec"]);

/**
 * Short/long options of passthrough wrapper commands that consume the next standalone argument.
 *
 * Maintained per wrapper command instead of one shared table: short-option semantics differ across commands (`exec -a name` takes a value,
 * `nice -n`/`timeout -s` also take values), and a shared table would treat `-a` as a value-taking option of other wrappers,
 * swallowing the real command name (`time -a git stash` would be misread as running `stash`).
 */
const WRAPPER_OPTS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir"]),
	command: new Set<string>(),
	builtin: new Set<string>(),
	time: new Set<string>(),
	nice: new Set(["-n"]),
	nohup: new Set<string>(),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	// `exec -a name` consumes the next argument as argv[0]; `-c`/`-l`/`--` only toggle behavior and consume nothing.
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

/**
 * Decode the C-style escapes of a bash `$'…'` ANSI-C quoted string (e.g. `\x73` -> `s`, `\n` -> newline).
 * Only used for guard matching; unknown escapes keep their literal tail exactly like bash.
 */
function decodeAnsiCEscapes(content: string): string {
	let out = "";
	for (let i = 0; i < content.length; i++) {
		const ch = content[i]!;
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = content[i + 1];
		if (next === undefined) {
			out += "\\";
			break;
		}
		const simple: Record<string, string> = {
			a: "\x07",
			b: "\b",
			e: "\x1b",
			E: "\x1b",
			f: "\f",
			n: "\n",
			r: "\r",
			t: "\t",
			v: "\v",
			"\\": "\\",
			"'": "'",
			'"': '"',
			"?": "?",
		};
		if (simple[next] !== undefined) {
			out += simple[next];
			i += 1;
			continue;
		}
		if (next === "x" || next === "u" || next === "U") {
			const max = next === "x" ? 2 : next === "u" ? 4 : 8;
			const digits = content.slice(i + 2).match(/^[0-9a-fA-F]+/)?.[0].slice(0, max);
			if (digits) {
				const code = Number.parseInt(digits, 16);
				if (code <= 0x10ffff) {
					out += String.fromCodePoint(code);
					i += 1 + digits.length;
					continue;
				}
			}
			out += next;
			i += 1;
			continue;
		}
		if (/[0-7]/.test(next)) {
			const digits = content.slice(i + 1).match(/^[0-7]+/)?.[0].slice(0, 3) ?? "";
			out += String.fromCodePoint(Number.parseInt(digits, 8));
			i += digits.length;
			continue;
		}
		// Unknown escape: bash keeps both bytes, but for matching the escaped character alone is enough.
		out += next;
		i += 1;
	}
	return out;
}

/** Split a shell command into segments with quote awareness, skipping `#` comments outside quotes and collecting nested scripts inside `$()` and backticks. */
function splitShellSegments(command: string): SplitResult {
	// Heredoc bodies are deliberately NOT parsed: each body line is treated as a potential command, so text that looks like
	// `git stash` / `pnpm install` / a node_modules symlink inside a heredoc is conservatively blocked (see the tokenizer tests).
	const segments: string[] = [];
	const substitutions: string[] = [];
	let current = "";
	let quote = 0; // 0 = outside, 1 = single quote, 2 = double quote
	let atWordStart = true;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}

		// `${…}` expansion: shell does not split braces/`;` inside it, so keep it in the segment and let the tokenizer drop it.
		if (ch === "$" && next === "{") {
			let braces = 1;
			let j = i + 2;
			while (j < command.length && braces > 0) {
				const c = command[j]!;
				if (c === "\\" && j + 1 < command.length) {
					j += 2;
					continue;
				}
				if (c === "{") braces++;
				else if (c === "}") braces--;
				j++;
			}
			current += command.slice(i, j);
			i = j - 1;
			atWordStart = false;
			continue;
		}

		// Backtick command substitution (executed by the shell both outside quotes and inside double quotes).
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

		// `#` at a word start outside quotes comments out the rest of the line.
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

/** Index of the closing `}` of a `${…}` expansion starting at `$`, or -1 when unterminated. */
function braceExpansionEnd(text: string, start: number): number {
	let braces = 1;
	let j = start + 2;
	while (j < text.length && braces > 0) {
		const c = text[j]!;
		if (c === "\\" && j + 1 < text.length) {
			j += 2;
			continue;
		}
		if (c === "{") braces++;
		else if (c === "}") braces--;
		j++;
	}
	return braces === 0 ? j - 1 : -1;
}

/** Index of the last character of a bare `$NAME` / `$9` / `$?` variable reference starting at `$`, or -1 if none. */
function variableReferenceEnd(text: string, start: number): number {
	const first = text[start + 1];
	if (first === undefined) return -1;
	if (/[A-Za-z0-9_]/.test(first)) {
		let j = start + 2;
		while (j < text.length && /[A-Za-z0-9_]/.test(text[j]!)) j++;
		return j - 1;
	}
	if ("@*#?$!-".includes(first)) return start + 1;
	return -1;
}

/** Split one command segment into words by shell quoting and escaping (stripping the outer quotes, merging adjacent fragments). */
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
			// `${…}` still expands inside double quotes; remove it while staying in quote state so `"${x}stash"` folds to `stash`.
			if (ch === "$" && next === "{") {
				const end = braceExpansionEnd(segment, i);
				if (end >= 0) {
					// Only an already-started word keeps its token: a bare `${…}` at a word boundary must not create an empty
					// token that shifts the command head (`git ${X} stash` must still tokenize as `git` + `stash`).
					if (cur !== "") hasToken = true;
					i = end;
					continue;
				}
			}
			// Bare `$NAME` expands inside double quotes too; fold it to nothing like `${NAME}`, keeping the word boundary.
			if (ch === "$") {
				const end = variableReferenceEnd(segment, i);
				if (end >= 0) {
					if (cur !== "") hasToken = true;
					i = end;
					continue;
				}
			}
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
		// Bash locale strings `$"…"` are ordinary double quotes with a translation layer; drop the `$` and open the quote,
		// so `$"st"ash` merges like `"st"ash` (translations are not evaluated here, matching the other expansion handling).
		if (ch === "$" && next === '"') {
			quote = 2;
			hasToken = true;
			i++;
			continue;
		}
		// Parameter/command expansions cannot be statically evaluated; drop the expansion segment so `st${x}ash` folds to
		// `stash`. This is intentionally conservative: text that merely *looks* like a protected command also stays blocked.
		if (ch === "$" && next === "{") {
			const end = braceExpansionEnd(segment, i);
			if (end >= 0) {
				// Drop the expansion without changing the word boundary: `x${Y}z` stays one token, a bare `${X}` adds none.
				if (cur !== "") hasToken = true;
				i = end;
				continue;
			}
		}
		// Bare `$NAME` / `$9` / `$?` references cannot be statically evaluated either; fold them to nothing so `pnpm $FLAGS
		// install` and `git $X stash` read as their protected form (`${NAME}` handling above does the same).
		if (ch === "$") {
			const end = variableReferenceEnd(segment, i);
			if (end >= 0) {
				if (cur !== "") hasToken = true;
				i = end;
				continue;
			}
		}
		// ANSI-C quoting `$'…'` is concatenated with the surrounding word, so `sta$'sh'` is the single token `stash`.
		if (ch === "$" && next === "'") {
			let j = i + 2;
			let content = "";
			while (j < segment.length) {
				const c = segment[j]!;
				if (c === "\\" && j + 1 < segment.length) {
					content += c + segment[j + 1]!;
					j += 2;
					continue;
				}
				if (c === "'") break;
				content += c;
				j++;
			}
			if (j < segment.length) {
				cur += decodeAnsiCEscapes(content);
				hasToken = true;
				i = j;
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

/** Env options that consume the following token as their value (so the value must not be mistaken for the command head). */
const ENV_OPTS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]);

/** Returns the payload of `env -S/--split-string <payload>` (also `--split-string=<payload>`) starting at the `env` token. */
function envSplitStringPayload(tokens: string[], envIdx: number): string | undefined {
	for (let j = envIdx + 1; j < tokens.length; j++) {
		const tok = tokens[j]!;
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

function commandBasename(token: string): string {
	return (token.split(/[\\/]/).pop() ?? token).toLowerCase();
}

/** Index of the command head after skipping assignments/keywords/transparent wrappers; `stopAtEnv` keeps `env` as a head. */
function commandHeadIndex(tokens: string[], stopAtEnv: boolean): number {
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		// Skip leading environment-variable assignments (e.g. `GIT_PAGER=cat git stash`).
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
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
			idx++;
			// Skip the wrapper command's own options (plus timeout's duration argument).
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
	return idx;
}

function unwrapCommandTokens(tokens: string[]): { cmd: string; rest: string[] } | undefined {
	const idx = commandHeadIndex(tokens, false);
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
		// `env -S 'git stash'` / `env --split-string='pnpm install'` re-splits its payload into a command; inspect it recursively.
		// Only an `env` in command-head position (after sudo/command/timeout wrappers) counts: `echo env -S '…'` is just text.
		const headIdx = commandHeadIndex(tokens, true);
		if (headIdx < tokens.length && commandBasename(tokens[headIdx]!) === "env") {
			const splitPayload = envSplitStringPayload(tokens, headIdx);
			if (splitPayload !== undefined && depth < 4 && inspectShellCommand(splitPayload, depth + 1, matcher)) return true;
		}
		const unwrapped = unwrapCommandTokens(tokens);
		if (!unwrapped) continue;
		const { cmd, rest } = unwrapped;
		// Recursively check `bash -c "..."` / `sh -lc '...'` / `pwsh -Command "..."`.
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
		// A bare `yarn` (without `--version`/`-v`/`--help`/`-h`) is equivalent to `yarn install`.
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

/** Check whether a shell command invokes `git stash` (without false positives on comments, plain quoted text or other git subcommands). */
export function containsGitStashCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// No cheap substring gate here: the shell can split the subcommand across adjacent quoted/escaped fragments
	// (`git 'st'ash`, `git "st"ash`, `git st\ash`), which a plain /\bstash\b/ pre-check misses. The tokenizer below
	// merges those fragments before the matcher runs and still rejects quoting that keeps `stash` as one unrelated token
	// (e.g. `echo 'git stash'`, `rg "git stash"`, `# git stash`).
	return inspectShellCommand(command, depth, tokensInvokeGitStash);
}

/** Check whether a shell command installs or rewrites dependencies through a package manager (allowing `pnpm check`/`unit`/`typecheck`/`lint`/`run` and the like). */
export function containsWorktreeDepInstallCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// No substring pre-gate: quotes/escapes can split the binary name itself (`p'n'pm`, `pn'pm'`), and a raw gate would miss it
	// before the tokenizer (which merges those fragments) gets a chance to run.
	return inspectShellCommand(command, depth, tokensInvokePkgInstall);
}

/** Check whether a shell command tries to symlink the whole `node_modules` directory into the workspace via `ln -s` (allowing symlinks that point at a `/tmp` build directory). */
export function containsWorktreeNodeModulesSymlinkCommand(command: string, depth = 0): boolean {
	if (!command || depth > 4) return false;
	// Same reasoning as the install check: `l'n'` / `l\n` spell `ln`, and `node_'modules'` spells the protected target, so the
	// cheap substring pre-gate would answer false before tokenization could merge the fragments.
	return inspectShellCommand(command, depth, tokensLinkWorktreeNodeModules);
}

/** Whether the target path of `write`/`edit` falls inside the isolated worktree's `node_modules` tree (temporary `/tmp` directories are allowed). */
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
	const mainRoot = (repoRoot ? canonicalExistingPath(repoRoot) : resolveWorktreeMainRoot(cwd))
		?.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	if (!mainRoot) return false;
	if (abs !== mainRoot && !abs.startsWith(`${mainRoot}/`)) return false;
	const rel = abs.slice(mainRoot.length + 1);
	// Allow only the team-shared frozen patch archive and the project temp directory (including subpackage startup `<subpkg>/.pi/steward[/teams/<team>]/(patches|tmp)/**`); main-repo sources, sibling packages, state ledgers and other worktrees are all hard-blocked.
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
	return /(?:^|\/)\.(?:pi\/)?steward\/tmp(?:\/|$)/.test(rel);
}

/**
 * `tool_call` guard for isolation worktrees and dependency safety:
 * - `write` / `edit`: hard-block out-of-bounds writes to paths outside `.pi/steward/tmp/**` in read-only analysis tasks (`readOnlyTask: true`),
 *   targets landing in an isolation worktree's `node_modules/**`, out-of-bounds rewrites of the main repo root or other task worktrees from an isolation session,
 *   and direct rewrites of the root main directory by a `manager` who has not yet entered the department worktree in a git repo;
 * - `bash` / `powershell`：
 *   - hard-block whole-directory symlinks of `node_modules` / `.pnpm` in any member session (including `/tmp`-pointing whole-directory links, to prevent reverse rewrites of the main repo's `.pnpm`);
 *   - hard-block `git stash` and package-manager install/dependency-rewriting commands inside an isolation worktree (or when a command explicitly points at a steward worktree).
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
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : "";
	const projectRoot = options.repoRoot ?? resolveWorktreeMainRoot(cwd) ?? findNearestGitRoot(cwd) ?? cwd;
	// Shell commands in read-only tasks: prefer the Linux bwrap kernel-level read-only sandbox (allowing read-only python/node analysis
	// and writable `.pi/steward/tmp/` scratch artifacts), falling back when bwrap is absent or the sandbox is disabled to a static read-only whitelist
	// that blocks write commands and states clearly that this is a read-only task.
	const sandboxed =
		record.toolName === "bash" &&
		rewriteReadOnlyBashToolCall(record, cwd, {
			enabled: options.enableReadonlySandbox !== false,
			...(options.sandboxAvailable ? { sandboxAvailable: options.sandboxAvailable } : {}),
			projectRoot,
		});
	if (!sandboxed && command.trim() && !isReadOnlyCommand(command)) {
		return { block: true, reason: READONLY_TASK_BASH_BLOCK_REASON };
	}
	rewriteWorktreeBashEnv(record, cwd, {
		...(options.isolated === undefined ? {} : { isolated: options.isolated }),
		repoRoot: projectRoot,
	});
	return undefined;
}
