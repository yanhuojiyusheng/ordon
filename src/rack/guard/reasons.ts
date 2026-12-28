import { formatWriteScopeEntry, type WriteScopeEntry } from "../../workflow/brief.ts";

export const WORKTREE_STASH_BLOCK_REASON =
	"Isolated worktrees must not run `git stash`: every parallel worktree shares the same repo-level `.git/refs/stash` stack, so concurrent stash/pop drags other people's changes into the current directory." +
	"Safe alternatives: (1) to check that an older HEAD fails, export it inside one command — `tmp=$(mktemp -d) && trap 'rm -rf \"$tmp\"' EXIT && git archive HEAD | tar -x -C \"$tmp\"` — and test in that throwaway directory; " +
	"(2) to save/restore your own changes across steps, write them to a private untracked patch file inside the current isolated worktree (delete it after testing), instead of a fixed `/tmp` path that collides across concurrent members or is lost between sandboxed commands.";

export const WORKTREE_DEP_INSTALL_BLOCK_REASON =
	"Isolated worktrees must not run package-manager commands that install or rewrite dependencies (e.g. `pnpm install`/`pnpm add`/`npm install`/`yarn add`/`bun install`): " +
	"ordon already maps a shared symlink view `node_modules` when creating the worktree (not a read-only mount, so never write into it); just run the project's test/check commands or local toolchain binaries (e.g. `./node_modules/.bin/*`) directly. " +
	"If dependencies genuinely must be added, removed, or `node_modules` rebuilt, call `report({ kind: \"blocker\", ... })` so your superior handles it in the main repository.";

export const WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON =
	"Do not symlink the whole main-repo `node_modules` (or `.pnpm`) directory into the current worktree or a `/tmp` verification directory (e.g. `ln -s .../node_modules ...`): " +
	"the package manager follows such directory symlinks and rewrites the main repo's `.pnpm/node_modules` hoisted links, so removing the temp directory strands every main-repo dependency. " +
	"ordon already maps a shared symlink view `node_modules` when creating the worktree — just use the current directory; if you need a read-only verification directory under `/tmp`, symlink each package individually (skipping `.pnpm` and `.pnpm-workspace-state-v1.json`) or reference it via `NODE_PATH`.";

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
	"This task is a read-only analysis ticket (readOnly: true); repository files must not be modified (only temporary design notes or verification artifacts under `<projectRoot>/.pi/ordon/tmp/` are allowed; relative `.pi/ordon/tmp/*` in `write`/`edit` auto-maps there)." +
	"If repository code must change, explain it to the dispatcher and ask for a normal write task.";

export const READONLY_TASK_BASH_BLOCK_REASON =
	"This task is a read-only analysis ticket (readOnly: true); shell commands that write or modify repository files are blocked." +
	"Use read-only query commands (e.g. `git log`/`git diff`/`rg`/`cat`/`ls`); to persist a design note, `write` it under `<projectRoot>/.pi/ordon/tmp/` (or `$ORDON_TMP_DIR` in sandboxed bash); if repository code must change, explain it to the dispatcher and ask for a normal write task.";

export const READONLY_ROLE_BASH_BLOCK_REASON =
	"Read-only member roles (`reviewer` / `explorer`) cannot run mutating shell commands when the kernel read-only sandbox is unavailable or disabled. " +
	"Use read-only inspection commands (e.g. `git log`/`git diff`/`git status`/`rg`/`cat`/`ls`, or the project's read-only test/check commands) and deliver your findings (or call `report({ kind: \"blocker\", ... })` if blocked).";

export const MANAGER_ROOT_BASH_BLOCK_REASON =
	"The department manager has not entered this department's main-branch isolated worktree yet, and the kernel read-only sandbox is unavailable or disabled, so mutating shell commands on the repository root are blocked. " +
	"First call `worktree({ action: \"init\" })` to enter the department worktree, delegate edits to a `worker`, or use read-only inspection commands.";

export const WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON =
	"Inside an isolated worktree, mutating shell/git commands must not target the main repository root or another worktree (including department worktrees under `.pi/ordon/.../departments/*/worktree`). " +
	"Only read-only inspection (e.g. `git -C <other> log/diff/status/show`, `rg`, `cat`) is allowed across worktrees; make all changes inside your own current worktree and let your superior merge via the `worktree` tool.";

export const WORKTREE_SHARED_GIT_COMMONDIR_BLOCK_REASON =
	"Inside an isolated worktree, git commands that mutate shared repository-wide `.git/commondir` state (such as `git branch -d/-D/-f/-m`, `git tag`, `git update-ref`, `git symbolic-ref`, `git worktree add/remove/prune`, `git remote`, `git config` writes, or `git gc/repack/prune`) are blocked because parallel worktrees share one repository commondir. " +
	"Read-only inspection (`git status`/`diff`/`log`/`branch -a`/`tag -l`/`worktree list`/`config --get`) and local edits inside your own worktree remain allowed.";

export const WORKTREE_SANDBOX_GIT_COMMIT_BLOCK_REASON =
	'Direct `git add` / `git commit` (and other history-writing git commands) cannot write to shared `.git/objects` or `.git/refs` inside an isolated worktree sandbox. Use `worktree({ action: "commit", message: "...", files?: [...] })` to create host-proxied commits safely on your branch (or simply call `deliver` and let Ordon auto-checkpoint and merge your changes).';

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

export const BASH_PNPM_ENV_PREFIX = "export pnpm_config_verify_deps_before_run=false\n";

export const PWSH_PNPM_ENV_PREFIX = "$env:pnpm_config_verify_deps_before_run = 'false'\n";

export const BASH_NON_INTERACTIVE_ENV_PREFIX =
	"export PAGER=cat GIT_PAGER=cat MANPAGER=cat GIT_TERMINAL_PROMPT=0 CI=1 DEBIAN_FRONTEND=noninteractive\n";

export const BASH_CLOSE_STDIN_PREFIX = "exec </dev/null\n";

export const PWSH_NON_INTERACTIVE_ENV_PREFIX =
	"$env:PAGER = 'cat'; $env:GIT_PAGER = 'cat'; $env:GIT_TERMINAL_PROMPT = '0'; $env:CI = '1'\n";

export const DEFAULT_READONLY_BASH_TIMEOUT_SECONDS = 180;

export const DEFAULT_MEMBER_BASH_TIMEOUT_SECONDS = 300;

export const ORDON_WORKTREE_PATH = /(?:^|[\\/])\.(?:pi[\\/])?ordon(?:[\\/]teams[\\/][^\\/]+)?[\\/](?:worktrees(?:[\\/]|$)|members[\\/][^\\/]+[\\/]worktrees(?:[\\/]|$)|departments[\\/][^\\/]+[\\/]worktree(?:[\\/]|$))/;

export function extractOrdonWorktreeMainRoot(normCwd: string): string | undefined {
	const segs = normCwd.split("/");
	for (let i = 1; i < segs.length; i += 1) {
		let cursor = i;
		if (segs[cursor] === ".pi" && segs[cursor + 1] === "ordon") {
			cursor += 2;
		} else if (segs[cursor] === ".ordon") {
			cursor += 1;
		} else {
			continue;
		}
		if (segs[cursor] === "teams") {
			if (!segs[cursor + 1]) continue;
			cursor += 2;
		}
		const matched =
			(segs[cursor] === "worktrees" && Boolean(segs[cursor + 1])) ||
			(segs[cursor] === "members" && Boolean(segs[cursor + 1]) && segs[cursor + 2] === "worktrees" && Boolean(segs[cursor + 3])) ||
			(segs[cursor] === "departments" && Boolean(segs[cursor + 1]) && segs[cursor + 2] === "worktree");
		if (matched) {
			return segs.slice(0, i).join("/");
		}
	}
	return undefined;
}

export const ORDON_TASK_WORKTREE_ID_RE = /(?:^|\/)\.(?:pi\/)?ordon(?:\/teams\/[^/]+)?\/(?:members\/[^/]+\/)?worktrees\/([^/]+)$/;

export const OWN_MEMBER_WORKTREE_RE = /^(.*\/\.(?:pi\/)?ordon(?:\/teams\/[^/]+)?\/members\/[^/]+\/worktrees)\/[^/]+$/;

export function extractGitWorktreeMainRoot(absGitDir: string): string | undefined {
	const marker = "/.git/worktrees/";
	let searchFrom = 0;
	while (searchFrom < absGitDir.length) {
		const idx = absGitDir.indexOf(marker, searchFrom);
		if (idx < 0) return undefined;
		const after = idx + marker.length;
		if (after < absGitDir.length && absGitDir.charCodeAt(after) !== 47) {
			return absGitDir.slice(0, idx);
		}
		searchFrom = idx + 1;
	}
	return undefined;
}

export const TOUCHES_SCRATCH_DIR = /(?:^|[\s"'=:])(?:\/tmp(?:\/|$|\s|["'])|\/var\/tmp(?:\/|$|\s|["'])|\$TMPDIR(?:\/|$|\s|["'])|\$\{TMPDIR\}(?:\/|$|\s|["']))/;

// Ordon tmp/patches allowances are anchored to the repo root: `.pi/ordon/tmp/**`, `.pi/ordon/patches/**`,
// `.pi/ordon/teams/<team>/tmp/**`, `.pi/ordon/teams/<team>/patches/**` (and the legacy `.ordon/**` spelling).
// A nested look-alike inside source trees (`src/x/.pi/ordon/tmp/...`) is never a legitimate team artifact path.
export const ORDON_ROOT_TMP_RE = /^\.(?:pi\/)?ordon\/(?:tmp|teams\/[^/]+\/tmp)(?:\/|$)/;

export const ORDON_ROOT_ARTIFACT_RE = /^\.(?:pi\/)?ordon\/(?:(?:patches|tmp)|teams\/[^/]+\/(?:patches|tmp))(?:\/|$)/;

/** Format an actionable block message when a member tries to `write`/`edit` a repository file outside the task's declared `writeScope`. */
export function formatWriteScopeBlockReason(relPath: string, writeScope: readonly WriteScopeEntry[]): string {
	const formatted = writeScope.map(formatWriteScopeEntry).filter(Boolean);
	const preview = formatted.length <= 6 ? formatted.join(", ") : `${formatted.slice(0, 6).join(", ")} (+${formatted.length - 6} more)`;
	return (
		`Write blocked: \`${relPath}\` is outside this task's declared \`writeScope\` (${preview}). ` +
		`Only files matching \`writeScope\` (plus temporary notes under \`.pi/ordon/tmp/\`) may be edited for this task. ` +
		`If editing \`${relPath}\` is genuinely required, call \`report({ kind: "blocker", ... })\` explaining why so your superior can expand \`writeScope\` via \`update_wf\`.`
	);
}
