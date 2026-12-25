import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	containsGitStashCommand,
	containsSharedGitCommonDirMutateCommand,
	containsWorktreeDepInstallCommand,
} from "../../src/rack/guard/git-mutate-guard.ts";
import { checkWorktreeToolCall, containsCrossWorktreeWriteCommand, containsRawGitWorktreeMutateCommand, containsWorktreeNodeModulesSymlinkCommand, WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON, WORKTREE_DEP_INSTALL_BLOCK_REASON, WORKTREE_STASH_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

describe("worktree-guard-exec-wrapper", () => {
	/**
	 * `exec` is a pure pass-through wrapper command: after `exec git stash pop` what really runs is still `git stash pop`.
	 * The old `TRANSPARENT_WRAPPERS` omitted `exec`, so `exec git stash pop` / `exec pnpm install`
	 * were let through as "unknown commands" outright — a single prefix bypassed both the `git stash` and dependency-install hard blocks.
	 *
	 * It also pins "value-taking options are maintained per wrapper command": `exec -a name` consumes argv[0], but `-a` is not a
	 * value-taking option of `time`/`nice`/`timeout`, and sharing one table would misread `time -a git stash` as executing `stash`.
	 */
	const stashWrappers = [
		"exec git stash",
		"exec git stash pop",
		"exec -c -- git stash pop",
		"exec -a renamed git stash pop",
		"exec -l -- git stash",
		"exec -- git stash apply",
		"env exec git stash pop",
		"nohup exec git stash pop",
		"exec env FOO=1 git stash pop",
	];

	const depWrappers = [
		"exec pnpm install",
		"exec -c -- pnpm install --frozen-lockfile",
		"exec -a pnpm-alias pnpm add left-pad",
		"exec -- npm install",
		"exec -l -- yarn add left-pad",
		"exec bash -c 'pnpm install'",
	];

	const harmless = [
		"exec ls",
		"exec -cl bash",
		"exec -a renamed --version",
		"exec 2>/dev/null",
		"exec pnpm check",
		"exec git status",
	];

	it("worktree-guard: exec pass-through wrappers no longer bypass the git stash block", () => {
		for (const command of stashWrappers) {
			expect(containsGitStashCommand(command), `must block: ${command}`).toBe(true);
		}
	});

	it("worktree-guard: exec pass-through wrappers no longer bypass the dependency-install block", () => {
		for (const command of depWrappers) {
			expect(containsWorktreeDepInstallCommand(command), `must block: ${command}`).toBe(true);
		}
	});

	it("worktree-guard: exec's -c/-l/--/-a parsing does not misfire on normal commands", () => {
		for (const command of harmless) {
			expect(containsGitStashCommand(command), `must not misblock stash: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `must not misblock dependency install: ${command}`).toBe(false);
		}
		// `-a` takes a value only for exec: a shared table would treat `git` as `-a`'s value and miss the real command behind it.
		expect(containsGitStashCommand("time -a git stash"), "time's -a takes no value, so the git stash behind it must still be blocked").toBe(true);
		expect(containsWorktreeDepInstallCommand("nice -n 5 pnpm install"), "nice -n 5's value must still be skipped correctly").toBe(true);
	});

	it("worktree-guard: checkWorktreeToolCall gives the matching block reason for exec-prefixed commands", () => {
		const stash = checkWorktreeToolCall(
			{ toolName: "bash", input: { command: "exec -a probe git stash pop" } },
			"/tmp/whatever",
			{ isolated: true },
		);
		expect(stash?.block, "an exec-prefixed git stash must be blocked").toBe(true);
		expect(stash?.reason, "it should reuse the stash block reason").toBe(WORKTREE_STASH_BLOCK_REASON);

		const install = checkWorktreeToolCall(
			{ toolName: "bash", input: { command: "exec pnpm install" } },
			"/tmp/whatever",
			{ isolated: true },
		);
		expect(install?.block, "an exec-prefixed pnpm install must be blocked").toBe(true);
		expect(install?.reason, "it should reuse the dependency-install block reason").toBe(WORKTREE_DEP_INSTALL_BLOCK_REASON);

		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "exec pnpm check" } }, "/tmp/whatever", { isolated: true }),
			"exec pnpm check is a read-only check, so it must be let through",
		).toBe(undefined);
	});
});

describe("worktree-guard-expansion-redirect-find", () => {
	/**
	 * Glued output/input redirections (`>/dev/null`, `2>&1`) are split by the shell, so the command word ends at the redirect
	 * operator even without whitespace. Quoted or escaped `>` stays part of the word and must not trigger the guard.
	 */
	it("worktree-guard: unquoted glued redirects split words, quoted/escaped ones do not", () => {
		const blocked = [
			"git stash>/dev/null",
			"git stash>>/dev/null",
			"git stash>/dev/null 2>&1",
			"git stash 2>/dev/null",
			"git stash &>/dev/null",
			"git stash pop>/tmp/out",
			"git stash 1>/dev/null 2>&1",
		];
		for (const command of blocked) {
			expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
		}

		const allowed = [
			"git 'stash>/dev/null'",
			'git "stash>/dev/null"',
			"git stash\\>/dev/null",
			"echo git stash>/dev/null",
			"printf 'git stash>/dev/null'",
			"git status>/dev/null",
		];
		for (const command of allowed) {
			expect(containsGitStashCommand(command), `must not block: ${command}`).toBe(false);
		}
	});

	it("worktree-guard: pwsh/powershell -Command and -NoProfile no longer swallow their payload", () => {
		const stashCommands = [
			"pwsh -Command 'git stash'",
			"pwsh -NoProfile -Command 'git stash'",
			"pwsh -NoProfile -c 'git stash'",
			"pwsh.exe -NoProfile -Command 'git stash'",
			"powershell -NoProfile -Command 'git stash'",
			"powershell.exe -Command 'git stash pop'",
		];
		for (const command of stashCommands) {
			expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
		}
		expect(containsWorktreeDepInstallCommand("pwsh -NoProfile -Command 'pnpm install'")).toBe(true);
		expect(containsWorktreeNodeModulesSymlinkCommand("powershell -Command 'ln -s /repo/node_modules node_modules'")).toBe(
			true,
		);
		expect(containsRawGitWorktreeMutateCommand("pwsh -Command 'git worktree add /tmp/x'", process.cwd())).toBe(true);

		// POSIX short-option clusters still consume their `-O`/`-o` option value before the command string.
		const posixClusters = [
			"bash -Oc extglob 'git stash'",
			"bash -cO extglob 'git stash'",
			"bash +Oc extglob 'git stash'",
			"bash -lcO extglob 'git stash'",
		];
		for (const command of posixClusters) {
			expect(containsGitStashCommand(command), `POSIX cluster stash must block: ${command}`).toBe(true);
		}

		expect(containsGitStashCommand("pwsh -NoProfile -Command 'git status'")).toBe(false);
		expect(containsWorktreeDepInstallCommand("pwsh -NoProfile -Command 'pnpm test'")).toBe(false);
		expect(containsRawGitWorktreeMutateCommand("pwsh -NoProfile -Command 'git worktree list'", process.cwd())).toBe(false);
	});

	/**
	 * When an unquoted expansion folds to an empty command-head slot (`$BIN stash`) the binary is unknown, so the remaining
	 * dangerous subcommands must still fail closed; safe invocations like `$BIN --version` stay allowed.
	 */
	it("worktree-guard: expanded command heads fail closed on dangerous subcommands without flagging --version", () => {
		for (const command of [
			"$BIN stash",
			"$BIN stash list",
			'"$BIN" stash pop',
			"env $BIN stash",
			"FOO=1 $BIN stash",
			"sudo $BIN stash",
		]) {
			expect(containsGitStashCommand(command), `expanded stash must block: ${command}`).toBe(true);
		}

		for (const command of ["$BIN pnpm install", "$BIN npm i", "$BIN yarn add left-pad", '$BIN "npm" ci']) {
			expect(containsWorktreeDepInstallCommand(command), `expanded install must block: ${command}`).toBe(true);
		}

		for (const command of [
			"$BIN ln -s /repo/node_modules node_modules",
			"env $BIN ln -s /repo/node_modules node_modules",
		]) {
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `expanded symlink must block: ${command}`).toBe(true);
		}

		for (const command of [
			"$BIN git worktree add /tmp/x",
			"$BIN worktree remove /tmp/x",
			'"$BIN" -C /repo worktree move /tmp/a /tmp/b',
		]) {
			expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `expanded worktree must block: ${command}`).toBe(
				true,
			);
		}

		for (const command of ["$BIN --version", "$BIN --help", "$BIN status", "$BIN git status"]) {
			expect(containsGitStashCommand(command), `stash must allow: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `dep install must allow: ${command}`).toBe(false);
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must allow: ${command}`).toBe(false);
			expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `worktree must allow: ${command}`).toBe(false);
		}
		expect(containsWorktreeDepInstallCommand("$BIN pnpm test")).toBe(false);
		expect(containsRawGitWorktreeMutateCommand("$BIN git worktree list", process.cwd())).toBe(false);
		expect(containsGitStashCommand("$BIN bash script.sh")).toBe(false);

		// Variable directory prefixes with a literal binary basename must not trigger unknown-head fallbacks, and
		// trailing single-letter args on an expanded binary must not be misread as package-manager subcommands.
		for (const command of [
			'"$HOME/bin/git" add file.ts',
			'"$HOME/.local/bin/rg" a src/',
			'"$HOME/.local/bin/rg" stash src/',
			'"$HOME/.local/bin/rg" worktree src/',
			'"$VENV/bin/python" script.py i',
			'"$HOME/bin/rm" tmp.txt',
			"$BIN script.py a",
			"find . -exec \"$HOME/bin/git\" add {} \\;",
		]) {
			expect(containsGitStashCommand(command), `path-prefixed/trailing-arg stash must allow: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `path-prefixed/trailing-arg install must allow: ${command}`).toBe(
				false,
			);
			expect(
				containsRawGitWorktreeMutateCommand(command, process.cwd()),
				`path-prefixed/trailing-arg worktree must allow: ${command}`,
			).toBe(false);
		}
		// Real mutations through variable-prefixed real binaries or expanded subcommand position still block.
		expect(containsGitStashCommand('"$HOME/bin/git" stash')).toBe(true);
		expect(containsWorktreeDepInstallCommand('"$HOME/bin/pnpm" install')).toBe(true);
		expect(containsWorktreeDepInstallCommand("$BIN install")).toBe(true);
		expect(containsWorktreeDepInstallCommand("$BIN -C . add left-pad")).toBe(true);
	});

	/**
	 * `find -exec/-execdir/-ok/-okdir <cmd> … ;|+` executes a nested command line; every worktree guard must inspect that
	 * payload recursively, including quoted words and expanded command heads passed through the joined payload.
	 */
	it("worktree-guard: find -exec/-execdir/-ok/-okdir payloads are checked recursively", () => {
		for (const command of [
			"find . -exec git stash \\;",
			"find . -execdir git stash \\;",
			"find . -ok git stash \\;",
			"find . -okdir git stash \\;",
			"find -L . -exec 'git' 'stash' \\;",
			"find . -exec env git stash \\;",
			"find . -exec bash -c 'git stash' \\;",
			"find . -exec git stash {} +",
			"find . -exec echo ok \\; -exec git stash {} +",
			"find . -exec $BIN stash \\;",
		]) {
			expect(containsGitStashCommand(command), `find stash must block: ${command}`).toBe(true);
		}

		for (const command of [
			"find . -exec pnpm install \\;",
			"find . -execdir sh -c 'pnpm install' \\;",
			"find . -ok npm i \\;",
			"find . -okdir yarn add left-pad {} +",
			"find . -exec $BIN pnpm install \\;",
		]) {
			expect(containsWorktreeDepInstallCommand(command), `find install must block: ${command}`).toBe(true);
		}

		for (const command of [
			"find . -exec ln -s /repo/node_modules node_modules \\;",
			"find . -execdir sh -c 'ln -s /repo/node_modules node_modules' \\;",
			"find . -ok $BIN ln -s /repo/node_modules node_modules \\;",
		]) {
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `find symlink must block: ${command}`).toBe(true);
		}

		for (const command of [
			"find . -exec git worktree add /tmp/x \\;",
			"find . -execdir sh -c 'git worktree remove /tmp/x' \\;",
			"find . -okdir $BIN git worktree prune \\;",
		]) {
			expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `find worktree must block: ${command}`).toBe(
				true,
			);
		}

		for (const command of [
			"find . -exec echo safe \\;",
			"find . -exec git status \\;",
			"find . -exec rg 'git stash' . \\;",
			"find . -exec echo 'git stash' \\;",
			"find . -exec pnpm test \\;",
			"find . -exec git worktree list \\;",
		]) {
			expect(containsGitStashCommand(command), `find stash must allow: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `find install must allow: ${command}`).toBe(false);
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `find symlink must allow: ${command}`).toBe(false);
			expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `find worktree must allow: ${command}`).toBe(
				false,
			);
		}
	});
});

describe("worktree-guard-launcher-payload-ifs", () => {
	const fixtures: string[] = [];
	afterAll(() => {
		for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * `npx -c=<payload>` / `--call=<payload>` (and the `npm exec` / `npm x` forms) hand the attached payload to a real shell,
	 * exactly like the separated `-c <payload>` spelling. Missing the attached form is a one-word bypass.
	 */
	it("worktree-guard: attached launcher `-c=` / `--call=` payloads are inspected recursively", () => {
		const stashCommands = [
			"npx -c='git stash'",
			"npx --call='git stash'",
			"npx -c='git stash pop'",
			"npx --yes --call='git stash'",
			"npm exec -c='git stash'",
			"npm exec --call='git stash'",
			"npm x -c='git stash'",
			"npm --silent exec --call='git stash'",
			// Attached payload combined with an IFS separator inside the shell payload.
			"npx --call='git${IFS}stash'",
		];
		for (const command of stashCommands) {
			expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
		}

		const installCommands = [
			"npx -c='pnpm install'",
			"npx --call='pnpm add left-pad'",
			"npm exec -c='npm install'",
			"npm exec --call='yarn add left-pad'",
			"npm x -c='pnpm install'",
			"npm --silent exec --call='pnpm${IFS}install'",
		];
		for (const command of installCommands) {
			expect(containsWorktreeDepInstallCommand(command), `dep install must block: ${command}`).toBe(true);
		}

		const symlinkCommands = [
			"npx -c='ln -s /repo/node_modules node_modules'",
			"npx --call='ln -s /repo/node_modules node_modules'",
			"npm exec -c='ln -s /repo/node_modules node_modules'",
			"npm exec --call='ln -s /repo/node_modules node_modules'",
			"npm x --call='ln -s /repo/node_modules node_modules'",
		];
		for (const command of symlinkCommands) {
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `node_modules symlink must block: ${command}`).toBe(true);
		}

		// Safe controls: read-only payloads and name-taking commands stay allowed in every guard.
		for (const command of [
			"npx -c='git status'",
			"npx --call='pnpm test'",
			"npm exec -c='npm run lint'",
			"npm exec --call='echo git stash'",
			"npm x -c='ln -s /tmp/build /tmp/out'",
		]) {
			expect(containsGitStashCommand(command), `stash safe control: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `install safe control: ${command}`).toBe(false);
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink safe control: ${command}`).toBe(false);
		}
	});

	/**
	 * Unquoted `${IFS}` / `$IFS` expands to whitespace and splits shell words (`git${IFS}stash` runs `git stash`).
	 * The tokenizer must treat it as a word separator instead of folding the fragments into one word.
	 */
	it("worktree-guard: unquoted `${IFS}` and `$IFS` split words for stash, dep-install and symlink guards", () => {
		const stashCommands = [
			"git${IFS}stash",
			"git${IFS}stash pop",
			"git$IFS'stash'",
			"git$IFS\"stash\"",
			"npx${IFS}-c${IFS}'git stash'",
			"env${IFS}git${IFS}stash",
			// `${IFS%…}` / `${IFS:0:…}` still expand to the whitespace separator and word-split.
			"git${IFS%?}stash",
			"git${IFS:0:1}stash",
			"git${IFS%?}stash pop",
			"bash -c 'git${IFS%?}stash'",
		];
		for (const command of stashCommands) {
			expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
		}

		const installCommands = [
			"pnpm${IFS}install",
			"npm${IFS}install",
			"pnpm$IFS'add'${IFS}left-pad",
			"yarn${IFS}add${IFS}left-pad",
			"npx${IFS}-c${IFS}'pnpm install'",
			"pnpm${IFS%?}install",
			"npm${IFS:0:1}install",
		];
		for (const command of installCommands) {
			expect(containsWorktreeDepInstallCommand(command), `dep install must block: ${command}`).toBe(true);
		}

		const symlinkCommands = [
			"ln${IFS}-s${IFS}/repo/node_modules${IFS}node_modules",
			"ln$IFS'-s'$IFS'/repo/node_modules'$IFS'node_modules'",
			"ln -s /repo/node_modules${IFS}node_modules",
			"npx${IFS}-c${IFS}'ln -s /repo/node_modules node_modules'",
			"ln${IFS%?}-s${IFS:0:1}/repo/node_modules${IFS%?}node_modules",
		];
		for (const command of symlinkCommands) {
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must block: ${command}`).toBe(true);
		}

		// Safe controls: single-quoted `${IFS}` / `$IFS` is literal text and must stay one word.
		const safeLiteral = [
			"'git${IFS}stash'",
			"echo 'git${IFS}stash'",
			"'pnpm${IFS}install'",
			"echo 'ln${IFS}-s${IFS}node_modules'",
			"ln -s target 'node_modules${IFS}'",
			"git status${IFS}--short",
			"pnpm test",
			"ln -s /tmp/build /tmp/out",
			// Single-quoted slice forms stay literal too.
			"'git${IFS%?}stash'",
			"echo 'pnpm${IFS:0:1}install'",
			// Variable names that merely start with `IFS` are ordinary words, not word separators.
			"echo 'git${IFS_CHECK}stash'",
			"echo git${IFS_CHECK}stash",
			"echo git$IFS_CHECKstash",
			"echo git$IFS%?stash",
		];
		for (const command of safeLiteral) {
			expect(containsGitStashCommand(command), `stash safe control: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `install safe control: ${command}`).toBe(false);
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink safe control: ${command}`).toBe(false);
		}
	});

	it("worktree-guard: unquoted `${IFS}` really splits a stash in a shell, while a single-quoted literal does not", () => {
		const dir = mkdtempSync(join(tmpdir(), "guard-ifs-"));
		fixtures.push(dir);
		const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
		execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
		execFileSync("git", ["-C", dir, "config", "user.email", "guard@example.com"], { env });
		execFileSync("git", ["-C", dir, "config", "user.name", "guard"], { env });
		writeFileSync(join(dir, "tracked.txt"), "one\n");
		execFileSync("git", ["-C", dir, "add", "tracked.txt"], { env });
		execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { env });
		const stashCount = () =>
			execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" })
				.split("\n")
				.filter(Boolean).length;
		const dirty = () => writeFileSync(join(dir, "tracked.txt"), "dirty\n");

		dirty();
		execFileSync("sh", ["-c", "git${IFS}stash -q"], { cwd: dir, env });
		expect(stashCount(), "git${IFS}stash really runs git stash").toBe(1);
		execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });

		// `'git${IFS}stash'` is one literal command name (not found), so nothing is stashed.
		try {
			execFileSync("sh", ["-c", "'git${IFS}stash' -q"], { cwd: dir, env, stdio: "ignore" });
		} catch {
			// command not found, as expected
		}
		expect(stashCount(), "single-quoted literal ${IFS} never splits").toBe(0);
		expect(containsGitStashCommand("'git${IFS}stash' -q"), "and the guard stays consistent with that").toBe(false);
	});
});

describe("worktree-guard-pnpm-launcher-passthrough", () => {
	const fixtures: string[] = [];
	afterAll(() => {
		for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
	});

	function createWorktreeFixture() {
		const root = mkdtempSync(join(tmpdir(), "steward-pnpm-launcher-guard-"));
		fixtures.push(root);
		const repo = join(root, "repo");
		copyTemplateRepoInto(repo, { branch: "master", files: { "README.md": "base\n" }, userName: "Test", userEmail: "test@example.com" });

		const stewardBase = join(repo, ".pi", "steward", "teams", "default");
		const ownWt = join(stewardBase, "members", "w1", "worktrees", "t-own");
		const siblingWt = join(stewardBase, "members", "w2", "worktrees", "t-sib");
		mkdirSync(join(stewardBase, "members", "w1", "worktrees"), { recursive: true });
		mkdirSync(join(stewardBase, "members", "w2", "worktrees"), { recursive: true });
		execFileSync("git", ["worktree", "add", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
		execFileSync("git", ["worktree", "add", "-b", "steward/t-sib", siblingWt], { cwd: repo, stdio: "pipe" });

		return { root, repo, ownWt, siblingWt };
	}

	/**
	 * `pnpm exec <cmd>` and `pnpm -- <cmd>` hand the rest of the line to another binary (verified against real pnpm:
	 * `pnpm -- git --version` and `pnpm exec git stash` both execute the target). The guards used to stop at the known
	 * package-manager head, so the launched command bypassed the git-stash, cross-worktree and dependency-install blocks.
	 */
	describe("worktree-guard: pnpm exec/-- launcher targets are inspected recursively", () => {
		it("blocks git stash hidden behind `pnpm exec` / `pnpm --` (including nested launchers and shells)", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const options = { isolated: true, repoRoot: repo, role: "worker" as const };
			const commands = [
				"pnpm exec git stash",
				"pnpm exec git stash pop",
				"pnpm -- git stash",
				"pnpm --dir . exec git stash",
				"pnpm -- git -C . stash",
				"pnpm exec pnpm exec git stash",
				"pnpm -- pnpm exec git stash",
				"pnpm exec bash -c 'git stash'",
				"pnpm -- bash -c 'git stash'",
				"npx -c 'pnpm exec git stash'",
				"pnpm exec bash -c 'pnpm exec git stash'",
			];
			for (const command of commands) {
				expect(containsGitStashCommand(command), `expected stash block: ${command}`).toBe(true);
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
					`expected checkWorktreeToolCall stash block: ${command}`,
				).toEqual({ block: true, reason: WORKTREE_STASH_BLOCK_REASON });
			}
		});

		it("blocks foreign worktree/main-repo writes hidden behind `pnpm exec` / `pnpm --`", () => {
			const { repo, ownWt, siblingWt } = createWorktreeFixture();
			const options = { isolated: true, repoRoot: repo, role: "worker" as const };
			const commands = [
				`pnpm exec touch "${repo}/escaped.txt"`,
				`pnpm exec rm -rf "${siblingWt}"`,
				`pnpm -- touch "${repo}/escaped.txt"`,
				`pnpm -- rm -rf "${siblingWt}"`,
				`pnpm exec git -C "${repo}" reset --hard`,
				`pnpm -- git -C "${siblingWt}" checkout -- README.md`,
				`pnpm exec bash -c 'rm -rf "${siblingWt}"'`,
			];
			for (const command of commands) {
				expect(
					containsCrossWorktreeWriteCommand(command, ownWt, repo),
					`expected cross-worktree block: ${command}`,
				).toBe(true);
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
					`expected checkWorktreeToolCall cross-worktree block: ${command}`,
				).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
			}
		});

		it("blocks dependency installs hidden behind `pnpm exec` / `pnpm --`", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const options = { isolated: true, repoRoot: repo, role: "worker" as const };
			const commands = [
				"pnpm exec pnpm install",
				"pnpm -- pnpm install",
				"pnpm -- pnpm add left-pad",
				"pnpm exec npm install",
				"pnpm -- yarn add left-pad",
				"pnpm exec bash -c 'pnpm install'",
			];
			for (const command of commands) {
				expect(containsWorktreeDepInstallCommand(command), `expected dep-install block: ${command}`).toBe(true);
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
					`expected checkWorktreeToolCall dep-install block: ${command}`,
				).toEqual({ block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON });
			}
		});

		it("fails closed when the launched target itself is built from an expansion", () => {
			const { repo, ownWt } = createWorktreeFixture();
			for (const command of ["pnpm exec $CMD", "pnpm -- $CMD", "npx $TOOL", "corepack $MANAGER"]) {
				expect(containsGitStashCommand(command), `unknown launcher target must block stash guard: ${command}`).toBe(true);
				expect(
					containsWorktreeDepInstallCommand(command),
					`unknown launcher target must block dep-install guard: ${command}`,
				).toBe(true);
				expect(
					containsCrossWorktreeWriteCommand(command, ownWt, repo),
					`unknown launcher target must block cross-worktree guard: ${command}`,
				).toBe(true);
				const res = checkWorktreeToolCall(
					{ toolName: "bash", input: { command } },
					ownWt,
					{ isolated: true, repoRoot: repo, role: "worker" },
				);
				expect(res?.block, `unknown launcher target must be blocked: ${command}`).toBe(true);
			}
		});

		it("still allows legitimate non-mutating launcher commands", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const options = { isolated: true, repoRoot: repo, role: "worker" as const };
			const commands = [
				"pnpm exec tsc --noEmit",
				"pnpm exec vitest run test/workflow",
				'pnpm exec vitest run -- -t "git stash"',
				'pnpm exec vitest run -- -t "yarn"',
				'pnpm exec rg -- "git stash" src/',
				'npm exec -- echo "git stash"',
				'npm exec -- vitest run -- -t "git stash"',
				"pnpm exec git status",
				"pnpm -- git status",
				"pnpm -- echo hi",
				"pnpm --dir . exec prettier --check src/a.ts",
				"pnpm run test -- --watch",
				"pnpm exec bash -c 'git status'",
				"pnpm -- bash -c 'git status'",
				"pnpm check",
				"pnpm --version",
				"pnpm run build",
				"npx tsc --noEmit",
				"npm exec -- tsc --noEmit",
				"yarn dlx tsc --noEmit",
			];
			for (const command of commands) {
				expect(containsGitStashCommand(command), `must not misblock stash: ${command}`).toBe(false);
				expect(containsWorktreeDepInstallCommand(command), `must not misblock dep-install: ${command}`).toBe(false);
				expect(
					containsCrossWorktreeWriteCommand(command, ownWt, repo),
					`must not misblock cross-worktree: ${command}`,
				).toBe(false);
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
					`must not misblock tool call: ${command}`,
				).toBeUndefined();
			}
		});
	});
});

describe("worktree-guard-brace-segments", () => {
	/**
	 * `{`/`}` are shell reserved words only as standalone tokens (or word-start followed by whitespace/separator).
	 * Word-internal braces (`-I{}`, `--replace={}`, `find -exec … {} ;`) are ordinary characters and must stay in their word,
	 * otherwise splitting corrupts the token flow and `xargsStdinUnknown` fails closed on safe read-only pipelines.
	 */
	it("worktree-guard: brace reserved-word splitting keeps word-internal `{}` intact for xargs pipelines", () => {
		const safe = [
			"xargs -I{} echo {}",
			"xargs --replace={} echo {}",
			"xargs -I {} echo {}",
			"find . -name TODO | xargs -I{} grep TODO {}",
			"find . -type f -print0 | xargs -0 -I{} grep TODO {}",
			"echo {a,b}",
			"echo prefix-{a,b}-suffix",
		];
		for (const command of safe) {
			expect(containsGitStashCommand(command), `stash must allow: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `install must allow: ${command}`).toBe(false);
			expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must allow: ${command}`).toBe(false);
		}
	});

	it("worktree-guard: standalone brace reserved words still split and stay guarded", () => {
		for (const command of [
			"{ git stash; }",
			"echo ok; { git stash; }",
			"echo ok && { git stash; }",
			"{ git stash; }; echo done",
		]) {
			expect(containsGitStashCommand(command), `standalone group stash must block: ${command}`).toBe(true);
		}
		expect(containsWorktreeDepInstallCommand("{ pnpm install; }"), "standalone group install must block").toBe(true);

		// xargs stdin still decides the missing words when `-I{}`/`--replace={}` carry attached values.
		expect(containsGitStashCommand("find . -name x | xargs -I{} git stash"), "stdin-fed xargs git stash must block").toBe(true);
		expect(containsGitStashCommand("xargs --replace={} git stash"), "stdin-fed xargs git stash with --replace must block").toBe(true);
	});
});

describe("worktree-guard-redirect-and-attached-launchers", () => {
	it("blocks fd/noclobber redirections inside git stash and shared commondir mutation commands", () => {
		const tmp = mkdtempSync(join(tmpdir(), "steward-redir-guard-"));
		try {
			const repo = join(tmp, "repo");
			copyTemplateRepoInto(repo, { branch: "master", files: { "a.txt": "a\n" } });
			const stashBypass = [
				"git 2>&1 stash",
				"git >&2 stash pop",
				"git 2>& 1 stash",
				"git >|/dev/null stash",
				"git &>/dev/null stash",
				"git <&0 stash",
				"2>&1 git stash",
				">|/dev/null git stash",
				'flock /tmp/l -c"git stash"',
				'flock -nc"git stash" /tmp/l',
				'script -c"git stash" /dev/null',
				'script -qc"git stash pop" /dev/null',
				'script --command="git stash" /dev/null',
				'ssh host "true;git stash"',
			];
			for (const command of stashBypass) {
				expect(containsGitStashCommand(command, 0, repo), `stash must block: ${command}`).toBe(true);
			}

			const commonDirBypass = [
				"git 2>&1 branch -D master",
				"git >&2 branch -D master",
				"git >|/dev/null branch -D master",
				"git &>/dev/null branch -D master",
				"git branch 2>&1 -D master",
				"git 2>&1 update-ref refs/heads/master HEAD",
				"git >|/dev/null worktree prune",
				"git worktree 2>&1 prune",
				"2>&1 git branch -D master",
				'flock /tmp/l -c"git branch -D master"',
				'script -c"git branch -D master" /dev/null',
			];
			for (const command of commonDirBypass) {
				expect(containsSharedGitCommonDirMutateCommand(command, repo, repo), `commondir must block: ${command}`).toBe(true);
			}

			for (const safe of [
				"git 2>&1 status",
				"git >|/dev/null branch --list",
				"git &>/dev/null log -n 1",
				'flock /tmp/l -c"git status"',
				'script -c"git status" /dev/null',
			]) {
				expect(containsGitStashCommand(safe, 0, repo), `stash safe: ${safe}`).toBe(false);
				expect(containsSharedGitCommonDirMutateCommand(safe, repo, repo), `commondir safe: ${safe}`).toBe(false);
			}
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
