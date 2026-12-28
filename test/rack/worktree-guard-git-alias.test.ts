import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	containsGitStashCommand,
	containsRawGitWorktreeMutateCommand,
	containsWorktreeDepInstallCommand,
} from "../../src/rack/worktree-guard.ts";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

const fixtures: string[] = [];

function makeRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "guard-alias-"));
	fixtures.push(dir);
	copyTemplateRepoInto(dir, {
		branch: "main",
		files: { "tracked.txt": "one\n" },
		userEmail: "guard@example.com",
		userName: "guard",
		commitMessage: "init",
	});
	return dir;
}

afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

it("worktree guard: an alias persisted with `git config alias.q stash` is resolved from the repository config", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	execFileSync("git", ["-C", dir, "config", "alias.q", "stash"], { env });
	// Prove the alias really reaches `git stash` in this repository (the guard's premise, not just a string match).
	writeFileSync(join(dir, "tracked.txt"), "two\n");
	execFileSync("git", ["-C", dir, "q", "-q"], { env });
	expect(execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" }).trim().length, "git q must have run stash").toBeGreaterThan(0);

	expect(containsGitStashCommand("git q", 0, dir), "a configured alias must be blocked when the cwd is known").toBe(true);
	expect(containsGitStashCommand("git q pop", 0, dir)).toBe(true);
	const blocked = checkWorktreeToolCall({ toolName: "bash", input: { command: "git q pop" } }, dir, { isolated: true });
	expect(blocked?.block, "the blocker must fire on the configured alias").toBe(true);

	// Transparent wrappers keep their existing semantics: `env git q` and `timeout 5 git q` still resolve to the configured alias.
	expect(containsGitStashCommand("env git q", 0, dir)).toBe(true);
	expect(containsGitStashCommand("timeout 5 git q pop", 0, dir)).toBe(true);
	// A harmless alias stays allowed, and an alias defined only in another repository must not leak into this one.
	execFileSync("git", ["-C", dir, "config", "alias.st", "status"], { env });
	expect(containsGitStashCommand("git st", 0, dir)).toBe(false);
	expect(containsGitStashCommand("git q", 0, tmpdir()), "an unrelated cwd has no such alias").toBe(false);
});

it("worktree guard: prefix `GIT_CONFIG_*`, `-C`/`--git-dir` and `cd` cannot move alias lookup out of reach", () => {
	const dir = makeRepo();
	const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	execFileSync("git", ["-C", dir, "config", "alias.q", "stash"], { env: baseEnv });
	writeFileSync(join(dir, "tracked.txt"), "two\n");

	// (a) `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` in the command prefix define `alias.e` for this invocation only.
	const injected = { ...baseEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "alias.e", GIT_CONFIG_VALUE_0: "stash" };
	execFileSync("git", ["-C", dir, "e", "-q"], { env: injected });
	expect(execFileSync("git", ["-C", dir, "stash", "list"], { env: baseEnv, encoding: "utf8" }).trim().length, "git e must have run stash").toBeGreaterThan(0);
	expect(containsGitStashCommand("GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=stash git e", 0, tmpdir())).toBe(true);
	expect(containsGitStashCommand("env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=stash git e", 0, tmpdir())).toBe(true);

	// (b) `GIT_CONFIG_GLOBAL` in the prefix points git at another alias source.
	const globalCfg = join(dir, "injected.cfg");
	writeFileSync(globalCfg, "[alias]\n\tg = stash\n");
	execFileSync("git", ["-C", dir, "g", "-q"], { env: { ...baseEnv, GIT_CONFIG_GLOBAL: globalCfg } });
	expect(containsGitStashCommand(`env GIT_CONFIG_GLOBAL=${globalCfg} git g`, 0, tmpdir())).toBe(true);
	expect(containsGitStashCommand("env GIT_CONFIG_GLOBAL=/x.cfg git q", 0, tmpdir())).toBe(true);

	// (c) `-C`/`--git-dir` point at a repository whose config defines the alias, while the session cwd has none.
	expect(containsGitStashCommand(`git -C ${dir} q`, 0, tmpdir())).toBe(true);
	expect(containsGitStashCommand(`git --git-dir=${dir}/.git q`, 0, tmpdir())).toBe(true);
	expect(containsGitStashCommand(`git --git-dir ${dir}/.git q`, 0, tmpdir())).toBe(true);
	// (d) `cd <that repo> && git q` moves the shell before git runs, so the alias must still be resolved.
	expect(containsGitStashCommand(`cd ${dir} && git q`, 0, tmpdir())).toBe(true);

	// Legit commands keep passing: builtin subcommands, another repository and an unresolvable-but-boring `cd` target.
	expect(containsGitStashCommand(`git -C ${dir} status`, 0, tmpdir())).toBe(false);
	expect(containsGitStashCommand(`git -C ${tmpdir()} q`, 0, tmpdir())).toBe(false);
	expect(containsGitStashCommand("env GIT_CONFIG_GLOBAL=/x.cfg git status", 0, tmpdir())).toBe(false);
});

it("worktree guard: a shell-expanded `-c` value really runs stash, so the folded word must block", () => {
	const dir = makeRepo();
	const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	writeFileSync(join(dir, "tracked.txt"), "two\n");
	// The shell expands first, git then sees `-c alias.z=stash`: this is a real stash, not a string trick.
	execFileSync("sh", ["-c", 'git -c "alias.z=$(echo stash)" z -q'], { cwd: dir, env: baseEnv });
	expect(execFileSync("git", ["-C", dir, "stash", "list"], { env: baseEnv, encoding: "utf8" }).trim().length, "the expanded -c value must have run stash").toBeGreaterThan(0);
	for (const cmd of [
		'git -c "alias.z=$(echo stash)" z',
		'git -c "alias.z=`echo stash`" z',
		'git -c "alias.z=$V" z',
	]) {
		expect(containsGitStashCommand(cmd, 0, dir), `an expansion-built alias value must block: ${cmd}`).toBe(true);
	}
	// A single-quoted literal alias value carrying a comment stays a refused expansion, not a stash.
	expect(containsGitStashCommand("git -c 'alias.x=stash # c' x", 0, dir)).toBe(false);
});

it("worktree guard: the shell really resolves an expansion in the command position, so those git/launcher words must block", () => {
	const dir = mkdtempSync(join(tmpdir(), "guard-cmd-position-"));
	fixtures.push(dir);
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const argvLog = join(dir, "argv.txt");
	writeFileSync(argvLog, "");
	// Stand-ins that record the argv the shell actually produced, so the resolution is observed rather than assumed.
	for (const name of ["git", "pnpm", "npx"]) {
		const probe = join(bin, name);
		writeFileSync(probe, `#!/bin/sh\nprintf '%s' "$*" >> ${argvLog}\nprintf '\\n' >> ${argvLog}\n`);
		chmodSync(probe, 0o755);
	}
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
	const run = (cmd: string) => {
		try {
			execFileSync("sh", ["-c", cmd], { cwd: dir, env });
		} catch {
			// The stand-ins always exit 0; a failure here would only mean the shell could not start.
		}
	};
	run("git $(echo stash) -q");
	run("SUB=stash; git $SUB -q");
	run("npx $(echo pnpm) install");
	run("pnpm $(echo add) x");
	const argv = readFileSync(argvLog, "utf8").trim().split("\n");
	expect(argv, "the shell must resolve the expansions to the real commands").toEqual([
		"stash -q",
		"stash -q",
		"pnpm install",
		"add x",
	]);
	for (const cmd of ["git $(echo stash) -q", "SUB=stash; git $SUB -q"]) {
		expect(containsGitStashCommand(cmd, 0, dir), `a resolved stash must be blocked: ${cmd}`).toBe(true);
	}
	for (const cmd of ["npx $(echo pnpm) install", "pnpm $(echo add) x"]) {
		expect(containsWorktreeDepInstallCommand(cmd), `a resolved manager install must be blocked: ${cmd}`).toBe(true);
	}
	// A normal argument expansion still runs and stays allowed.
	run("git log -1 --format=%s $REF");
	expect(readFileSync(argvLog, "utf8").trim().split("\n").at(-1), "an argument expansion still reaches the command").toBe(
		"log -1 --format=%s",
	);
	expect(containsGitStashCommand("git log -1 --format=%s $REF", 0, dir)).toBe(false);
});

it("worktree guard: `GIT_CONFIG_PARAMETERS` and `GIT_DIR` prefixes really reach stash, so the guard must fail closed", () => {
	const dir = makeRepo();
	const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	execFileSync("git", ["-C", dir, "config", "alias.q", "stash"], { env: baseEnv });
	writeFileSync(join(dir, "tracked.txt"), "two\n");

	// (a) `GIT_CONFIG_PARAMETERS` carries the same shell-quoted `'key'='value'` pairs git -c uses (`'alias.e'='stash'`).
	execFileSync("git", ["-C", dir, "e", "-q"], { env: { ...baseEnv, GIT_CONFIG_PARAMETERS: "'alias.e'='stash'" } });
	expect(execFileSync("git", ["-C", dir, "stash", "list"], { env: baseEnv, encoding: "utf8" }).trim().length, "GIT_CONFIG_PARAMETERS must have defined a working alias").toBeGreaterThan(0);
	expect(containsGitStashCommand("GIT_CONFIG_PARAMETERS=\"'alias.e'='stash'\" git e", 0, tmpdir())).toBe(true);
	// A parameter set the guard can read and that does not reach stash stays allowed.
	expect(containsGitStashCommand("GIT_CONFIG_PARAMETERS=\"'alias.e'='log'\" git e", 0, tmpdir())).toBe(false);

	// (b) `GIT_DIR` points git at another repository, so the alias lookup root is unknown.
	execFileSync("git", ["q", "-q"], { env: { ...baseEnv, GIT_DIR: join(dir, ".git"), GIT_WORK_TREE: dir } });
	expect(containsGitStashCommand(`GIT_DIR=${dir}/.git git q`, 0, tmpdir()), "a redirected GIT_DIR hides the alias source").toBe(true);
	expect(containsGitStashCommand(`GIT_DIR=${dir}/.git git status`, 0, tmpdir()), "a builtin subcommand stays usable").toBe(false);

	// (c) A `-c` value with `$`/backticks/backslashes may expand, so the executed command line is unknown.
	expect(containsGitStashCommand("git -c 'alias.x=$HOME' x", 0, tmpdir())).toBe(true);
	expect(containsGitStashCommand("git -c alias.x=status x", 0, tmpdir())).toBe(false);
});

it("worktree guard: `git -c alias.x=stash x` is blocked without touching any config", () => {
	const dir = makeRepo();
	expect(containsGitStashCommand("git -c alias.x=stash x", 0, dir)).toBe(true);
	expect(containsGitStashCommand("git -c alias.x=stash x pop", 0, dir)).toBe(true);
	expect(containsGitStashCommand("git -c alias.x=status x", 0, dir)).toBe(false);
});

it("worktree guard: xargs, a nested `!` alias and builtin priority behave exactly as real shell and real git do", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const stashCount = (): number => {
		const out = execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" });
		return out.trim() === "" ? 0 : out.trim().split("\n").length;
	};
	// A dirty file makes a stash observable: the count only grows if something really stashed.
	writeFileSync(join(dir, "tracked.txt"), "dirty\n");
	expect(stashCount(), "the fixture starts without stash entries").toBe(0);
	// `xargs -a /dev/null git stash -q` really hands the command over on GNU xargs (Linux); macOS BSD xargs lacks `-a`.
	if (process.platform === "linux") {
		execFileSync("sh", ["-c", "xargs -a /dev/null git stash -q"], { cwd: dir, env });
		expect(stashCount(), "xargs really runs git stash").toBe(1);
		expect(
			execFileSync("git", ["-C", dir, "status", "--porcelain"], { env, encoding: "utf8" }).trim(),
			"the working tree really became clean",
		).toBe("");
		execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
	}
	expect(containsGitStashCommand("xargs -a /dev/null git stash -q"), "so the guard must block it").toBe(true);
	// A nested `!` alias inherits the outer `-c` table and really stashes too.
	execFileSync("git", ["-C", dir, "-c", "alias.x=stash", "-c", "alias.s=!git x", "s", "-q"], { env });
	expect(stashCount(), "a nested ! alias really runs stash").toBe(1);
	expect(
		containsGitStashCommand("git -c alias.x=stash -c 'alias.s=!git x' s -q"),
		"so the outer -c table must reach the nested call",
	).toBe(true);
	execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
	// Builtin priority: `git -c alias.log=stash log` runs the builtin `log`, so nothing is stashed and the guard allows it.
	execFileSync("git", ["-C", dir, "-c", "alias.log=stash", "log", "--oneline"], { env, encoding: "utf8" });
	expect(stashCount(), "a builtin always wins over an alias of the same name").toBe(0);
	expect(
		execFileSync("git", ["-C", dir, "status", "--porcelain"], { env, encoding: "utf8" }).trim(),
		"the dirty tree survived the builtin log",
	).not.toBe("");
	expect(containsGitStashCommand("git -c alias.log=stash log"), "so it must stay allowed").toBe(false);
});

it("worktree guard: an unknown launcher, a differently-cased builtin alias and a stdin-fed xargs really stash", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const stashCount = (): number => {
		const out = execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" }).trim();
		return out === "" ? 0 : out.split("\n").length;
	};
	const dirty = (tag: string): void => writeFileSync(join(dir, "tracked.txt"), `${tag}\n`);
	const stashed = (argv: string[], tag: string): number => {
		dirty(tag);
		expect(stashCount(), "the fixture starts without stash entries").toBe(0);
		execFileSync(argv[0]!, argv.slice(1), { cwd: dir, env });
		const count = stashCount();
		if (count > 0) execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
		return count;
	};

	// `LOG` is not the builtin `log` on Linux git (macOS Homebrew git 2.56 rejects uppercase builtin-colliding aliases).
	if (process.platform === "linux") {
		expect(stashed(["git", "-c", "alias.LOG=stash", "LOG", "-q"], "case"), "git -c alias.LOG=stash LOG really stashes").toBe(1);
	}
	expect(containsGitStashCommand("git -c alias.LOG=stash LOG"), "so the guard must block it").toBe(true);
	// The exact builtin spelling keeps winning over the alias of the same name: nothing is stashed and the tree stays dirty.
	dirty("builtin");
	execFileSync("git", ["-C", dir, "-c", "alias.log=stash", "log", "-1", "--oneline"], { env, encoding: "utf8" });
	expect(stashCount(), "the builtin log never runs the alias").toBe(0);
	expect(execFileSync("git", ["-C", dir, "status", "--porcelain"], { env, encoding: "utf8" }).trim()).not.toBe("");
	expect(containsGitStashCommand("git -c alias.log=stash log"), "so it must stay allowed").toBe(false);
	// None of these wrappers is in the guard's table, and each really runs the command it is handed on Linux (util-linux).
	const lock = join(tmpdir(), "guard-launcher.lock");
	for (const [argv, cmd] of [
		[["flock", lock, "git", "stash", "-q"], "flock /tmp/lock git stash"],
		[["setsid", "git", "stash", "-q"], "setsid git stash"],
		[["taskset", "-c", "0", "git", "stash", "-q"], "taskset -c 0 git stash"],
	] as const) {
		if (process.platform === "linux") {
			expect(stashed([...argv], "launcher"), `${argv[0]} really runs git stash`).toBe(1);
		}
		expect(containsGitStashCommand(cmd), `so the guard must block it: ${cmd}`).toBe(true);
	}
	// `script -qc 'git stash -q' /dev/null` hands the quoted text to a shell (util-linux syntax).
	if (process.platform === "linux") {
		expect(stashed(["script", "-qc", "git stash -q", "/dev/null"], "script"), "script -qc really runs git stash").toBe(1);
	}
	expect(containsGitStashCommand("script -qc 'git stash' /dev/null"), "so the guard must block it").toBe(true);
	// `printf stash | xargs git` appends the stdin word and really stashes, with no guarded word visible statically.
	dirty("stdin");
	expect(stashCount()).toBe(0);
	execFileSync("sh", ["-c", "printf 'stash\\n' | xargs git"], { cwd: dir, env });
	expect(stashCount(), "a stdin-fed xargs really runs git stash").toBe(1);
	expect(containsGitStashCommand("printf stash | xargs git"), "so an xargs without -a fails closed").toBe(true);
	execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
});

it("worktree guard: a manager shell payload and a stdin-fed shell really stash, while a name-taking head does not", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const stashCount = (): number => {
		const out = execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" }).trim();
		return out === "" ? 0 : out.split("\n").length;
	};
	const dirty = (tag: string): void => writeFileSync(join(dir, "tracked.txt"), `${tag}\n`);
	const stashed = (argv: string[], tag: string): number => {
		dirty(tag);
		expect(stashCount(), "the fixture starts without stash entries").toBe(0);
		execFileSync(argv[0]!, argv.slice(1), { cwd: dir, env });
		const count = stashCount();
		if (count > 0) execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
		return count;
	};

	// A package manager hands its `-c`/`--call` payload (or everything after `--`) to a real shell.
	for (const [argv, cmd] of [
		[["npm", "x", "-c", "git stash -q"], "npm x -c 'git stash'"],
		[["npm", "exec", "--call", "git stash -q"], "npm exec --call 'git stash'"],
		[["npm", "exec", "-c", "git stash -q"], "npm exec -c 'git stash'"],
	] as const) {
		expect(stashed([...argv], "manager"), `${argv[0]} ${argv[1]} really runs git stash`).toBe(1);
		expect(containsGitStashCommand(cmd), `so the guard must block it: ${cmd}`).toBe(true);
	}
	// A shell that reads its payload from stdin executes the invisible command just the same.
	const stdinShell = (argv: string[], options: { input?: string; command?: string }, tag: string, cmd: string): void => {
		dirty(tag);
		expect(stashCount(), "the fixture starts without stash entries").toBe(0);
		if (options.command) execFileSync("bash", ["-c", options.command], { cwd: dir, env });
		else execFileSync(argv[0]!, argv.slice(1), { cwd: dir, env, input: options.input });
		expect(stashCount(), `the stdin shell really runs git stash: ${cmd}`).toBe(1);
		execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
		expect(containsGitStashCommand(cmd), `so the guard must fail closed: ${cmd}`).toBe(true);
	};
	stdinShell(["sh"], { command: "printf 'git stash -q\\n' | sh" }, "pipe", "printf 'git stash' | sh");
	stdinShell(["bash", "-s"], { input: "git stash -q\n" }, "herestring", "bash -s <<< 'git stash'");
	stdinShell(["sh"], { command: "sh <<'EOF'\ngit stash -q\nEOF" }, "heredoc", "sh <<'EOF'\ngit stash\nEOF");
	// `mkdir -p git stash` only creates two directories: nothing is stashed and the guard leaves it alone.
	dirty("mkdir");
	execFileSync("mkdir", ["-p", "git", "stash"], { cwd: dir });
	expect(stashCount(), "no stash was created").toBe(0);
	expect(execFileSync("git", ["-C", dir, "status", "--porcelain"], { env, encoding: "utf8" }).trim()).toContain("tracked.txt");
	expect(containsGitStashCommand("mkdir -p git stash"), "a name-taking head stays allowed").toBe(false);
});

it("worktree guard: a stdin script device and a run-time built -c payload really stash, while static shells do not", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const stashCount = (): number => {
		const out = execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" }).trim();
		return out === "" ? 0 : out.split("\n").length;
	};
	const dirty = (tag: string): void => writeFileSync(join(dir, "tracked.txt"), `${tag}\n`);
	const runsAndStashes = (script: string, tag: string, cmd: string): void => {
		dirty(tag);
		expect(stashCount(), "the fixture starts without stash entries").toBe(0);
		execFileSync("bash", ["-c", script], { cwd: dir, env });
		expect(stashCount(), `the shell really runs the payload: ${cmd}`).toBe(1);
		execFileSync("git", ["-C", dir, "stash", "pop", "-q"], { env });
		expect(containsGitStashCommand(cmd), `so the guard must fail closed: ${cmd}`).toBe(true);
	};

	// The script operand is the stdin device, so the payload arrives from a here-string or a pipe.
	runsAndStashes("bash /dev/stdin <<< 'git stash -q'", "devstdin", "bash /dev/stdin <<< 'git stash'");
	runsAndStashes("printf 'git stash -q\\n' | bash /dev/stdin", "devstdinpipe", "printf 'git stash' | bash /dev/stdin");
	runsAndStashes("sh /dev/fd/0 <<< 'git stash -q'", "devfd", "sh /dev/fd/0 <<< 'git stash'");
	// `bash -c '`git stash -q`'` runs the substitution before executing its (empty) output.
	runsAndStashes("bash -c '`git stash -q`'", "backtick", "bash -c '`git stash`'");
	runsAndStashes("bash -c \"$(printf 'git stash -q')\"", "subst", "bash -c \"$(printf 'git stash')\"");

	// A static `-c` payload is still read normally and never stashes.
	dirty("static");
	execFileSync("bash", ["-c", "git status --porcelain"], { cwd: dir, env, encoding: "utf8" });
	expect(stashCount(), "a static shell payload never stashes").toBe(0);
	expect(containsGitStashCommand("bash -c 'git status'"), "a static shell payload stays allowed").toBe(false);
	execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
});

it("worktree guard: sed/ed `e` scripts and stdin redirects really run shell text, so they are dynamic", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const tracked = join(dir, "tracked.txt");
	const stashCount = () =>
		execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" })
			.split("\n")
			.filter(Boolean).length;
	const dirty = () => writeFileSync(tracked, "dirty\n");

	// `sed 'e git stash -q' f` hands every input line to the shell on GNU sed (Linux); BSD sed on macOS lacks the `e` command.
	const sedCases: Array<[string[], string]> = [
		[["-n", "1e git stash -q", "tracked.txt"], "sed -n '1e git stash -q' tracked.txt"],
		[["e git stash -q", "tracked.txt"], "sed 'e git stash -q' tracked.txt"],
	];
	for (const [argv, command] of sedCases) {
		if (process.platform === "linux") {
			dirty();
			execFileSync("sed", argv, { cwd: dir, encoding: "utf8" });
			expect(stashCount(), `${command} must really stash`).toBe(1);
			execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });
			execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
		}
		expect(containsGitStashCommand(command), `${command} must be blocked as dynamic text`).toBe(true);
	}

	// `printf 'git stash -q' | sed e` runs each stdin line as a shell command (GNU sed extension).
	if (process.platform === "linux") {
		dirty();
		execFileSync("bash", ["-c", "printf 'git stash -q\\n' | sed e"], { cwd: dir, env, encoding: "utf8" });
		expect(stashCount(), "printf | sed e must really stash").toBe(1);
		execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });
		execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
	}
	expect(containsGitStashCommand("printf 'git stash -q' | sed e"), "printf | sed e must be blocked").toBe(true);

	// `bash < script` reads the script from a redirected stdin instead of taking a script operand.
	const script = join(dir, "script.sh");
	writeFileSync(script, "git stash -q\n");
	dirty();
	execFileSync("bash", ["<", script], { cwd: dir, env, encoding: "utf8", shell: "/bin/bash" });
	expect(stashCount(), "bash < script must really stash").toBe(1);
	execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });
	execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
	expect(containsGitStashCommand(`bash < ${script}`), "bash < script must be blocked").toBe(true);

	// Same thing through process substitution: the payload is produced at run time.
	dirty();
	execFileSync("bash", ["-c", "bash < <(printf 'git stash -q\\n')"], { cwd: dir, env, encoding: "utf8" });
	expect(stashCount(), "bash < <(…) must really stash").toBe(1);
	execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });
	execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
	expect(containsGitStashCommand("bash < <(printf 'git stash -q')"), "bash < <(…) must be blocked").toBe(true);

	// A script file passed as an operand, and an ordinary in-place sed, are still readable and never stash.
	writeFileSync(script, "git status --porcelain\n");
	dirty();
	execFileSync("bash", [script], { cwd: dir, env, encoding: "utf8" });
	expect(stashCount(), "bash script.sh never stashes").toBe(0);
	execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
	expect(containsGitStashCommand(`bash ${script}`), "a script operand stays allowed").toBe(false);
	execFileSync("sed", process.platform === "darwin" ? ["-i", "", "s/dirty/clean/", tracked] : ["-i", "s/dirty/clean/", tracked], { cwd: dir, encoding: "utf8" });
	expect(stashCount(), "an ordinary in-place sed never stashes").toBe(0);
	expect(containsGitStashCommand("sed -i 's/one/two/' tracked.txt"), "an ordinary in-place sed stays allowed").toBe(false);
	expect(containsWorktreeDepInstallCommand("sed -i 's/one/two/' tracked.txt"), "an ordinary in-place sed stays allowed").toBe(false);
});

it("worktree guard: value-taking shell options and glued redirections really run a stdin script", () => {
	const dir = makeRepo();
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const tracked = join(dir, "tracked.txt");
	const stashCount = () =>
		execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" })
			.split("\n")
			.filter(Boolean).length;
	const dirty = () => writeFileSync(tracked, "dirty\n");
	const reset = () => {
		execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });
		execFileSync("git", ["-C", dir, "checkout", "--", "tracked.txt"], { env });
	};
	writeFileSync(join(dir, "script.sh"), "git stash -q\n");
	const script = join(dir, "script.sh");

	// `bash -O extglob < script` / `bash --rcfile r < script`: the option value is not the script, stdin is.
	for (const argv of [
		["-O", "extglob", "<", script],
		["--rcfile", join(dir, "rc.sh"), "<", script],
	]) {
		dirty();
		execFileSync("bash", argv, { cwd: dir, env, encoding: "utf8", shell: "/bin/bash" });
		expect(stashCount(), `bash ${argv.join(" ")} must really stash`).toBe(1);
		reset();
	}
	expect(containsGitStashCommand(`bash -O extglob < ${script}`), "the option value must not hide the redirect").toBe(true);
	expect(containsGitStashCommand(`bash --rcfile ${join(dir, "rc.sh")} < ${script}`), "the rcfile must not hide the redirect").toBe(true);

	// `bash<script` and `bash<<<'git stash -q'`: the operator is glued onto the head word.
	dirty();
	execFileSync("bash", ["-c", `bash<${script}`], { cwd: dir, env, encoding: "utf8" });
	expect(stashCount(), "bash<script must really stash").toBe(1);
	reset();
	expect(containsGitStashCommand(`bash<${script}`), "bash<script must be blocked").toBe(true);

	dirty();
	execFileSync("bash", ["-c", "bash<<<'git stash -q'"], { cwd: dir, env, encoding: "utf8" });
	expect(stashCount(), "bash<<<… must really stash").toBe(1);
	reset();
	expect(containsGitStashCommand("bash<<<'git stash -q'"), "bash<<<… must be blocked").toBe(true);

	// A script passed as an operand still runs nothing guarded and stays allowed.
	writeFileSync(join(dir, "noop.sh"), "git status --porcelain\n");
	execFileSync("bash", ["-O", "extglob", join(dir, "noop.sh")], { cwd: dir, env, encoding: "utf8" });
	expect(stashCount(), "a script operand behind -O never stashes").toBe(0);
	expect(containsGitStashCommand(`bash -O extglob ${join(dir, "noop.sh")}`), "a script operand stays allowed").toBe(false);
});

it("worktree guard: wrapped expansion tokens and sed $e are caught while common dev/test CLIs never false-positive", () => {
	// Wrapped expansion tokens must keep `raw` aligned with `rest` (`raw.slice(i + 1)`).
	expect(containsGitStashCommand("flock /tmp/l git $SUB"), "flock-wrapped git $SUB must be blocked").toBe(true);
	expect(containsWorktreeDepInstallCommand("setsid pnpm $SUB"), "setsid-wrapped pnpm $SUB must be blocked").toBe(true);
	expect(containsGitStashCommand("sed '$e git stash' f"), "sed last-line $e command must be blocked").toBe(true);

	// Ordinary dev/test/search CLIs must not be treated as shell launchers or bare yarn installs.
	expect(containsWorktreeDepInstallCommand("node src/yarn.js"), "node running a local yarn.js file must stay allowed").toBe(false);
	expect(containsWorktreeDepInstallCommand("tsc src/yarn.js"), "tsc checking yarn.js must stay allowed").toBe(false);
	expect(containsWorktreeDepInstallCommand("find . -name yarn"), "find searching for yarn must stay allowed").toBe(false);
	expect(containsGitStashCommand('vitest run -t "git stash"'), "vitest -t filter mentioning git stash must stay allowed").toBe(false);
});

it("worktree guard: same-command `git config alias.*` writes are modeled as an alias overlay", () => {
	const dir = makeRepo();

	// Same-line git stash aliases (&&, ;, newline, pipe, --local/--global) must block in both the predicate and the tool guard.
	for (const cmd of [
		"git config alias.q stash && git q",
		"git config alias.q stash; git q",
		"git config --local alias.q stash\ngit q",
		"git config alias.q stash | git q",
		"git config --global alias.q stash && git q",
	]) {
		expect(containsGitStashCommand(cmd, 0, dir), `${cmd} must be blocked`).toBe(true);
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, dir, { isolated: true })?.block,
			`${cmd} must be blocked by the tool guard`,
		).toBe(true);
	}

	// Unset and expansion-built values cannot be resolved statically: fail closed.
	expect(containsGitStashCommand("git config alias.q stash && git config --unset alias.q && git q", 0, dir)).toBe(true);
	expect(containsGitStashCommand("git config --unset alias.q && git q", 0, dir)).toBe(true);
	expect(containsGitStashCommand("git config alias.q $V && git q", 0, dir)).toBe(true);

	// Same-line raw git worktree mutation alias.
	const wtCmd = 'git config --local alias.wt "worktree add" && git wt ../outside';
	expect(containsRawGitWorktreeMutateCommand(wtCmd, dir, dir), "a same-line worktree add alias must be blocked").toBe(true);
	expect(
		checkWorktreeToolCall({ toolName: "bash", input: { command: wtCmd } }, dir, { isolated: false, repoRoot: dir })?.block,
		"the tool guard must block a same-line raw worktree alias",
	).toBe(true);

	// Same-line dependency-install alias.
	const depCmd = 'git config alias.i "!pnpm install" && git i';
	expect(containsWorktreeDepInstallCommand(depCmd), "a same-line dep-install alias must be blocked").toBe(true);
	expect(
		checkWorktreeToolCall({ toolName: "bash", input: { command: depCmd } }, dir, { isolated: true })?.block,
		"the tool guard must block a same-line dep-install alias",
	).toBe(true);

	// Harmless same-line aliases stay allowed, and builtins still win over an alias of the same name.
	expect(containsGitStashCommand("git config alias.st status && git st", 0, dir)).toBe(false);
	expect(containsGitStashCommand("git config alias.log stash && git log", 0, dir), "builtin log wins over the alias").toBe(false);
	expect(containsWorktreeDepInstallCommand('git config alias.i "!pnpm check" && git i')).toBe(false);
	expect(containsRawGitWorktreeMutateCommand('git config alias.ws "worktree list" && git ws', dir, dir)).toBe(false);
	// Read-only `git config --get` must not be misrecorded as writing an alias.
	expect(containsGitStashCommand("git config --get alias.q stash && git q", 0, dir)).toBe(false);

	// Folded-expansion variants must not clear unresolvedAliases when an expansion sits in the value slot with a trailing value-pattern.
	expect(containsGitStashCommand("V=stash; git config alias.q $V status && git q", 0, dir)).toBe(true);
	expect(containsWorktreeDepInstallCommand("V=!pnpm; git config alias.i $V status && git i install")).toBe(true);
	expect(containsRawGitWorktreeMutateCommand("V=worktree; git config alias.w $V status && git w add ../out", dir, dir)).toBe(true);

	// Command substitutions run before following segments, so same-command alias writes inside $(...) must apply in order.
	expect(containsGitStashCommand("echo $(git config alias.q stash) && git q", 0, dir)).toBe(true);
	expect(containsWorktreeDepInstallCommand('echo $(git config alias.i "!pnpm install") && git i')).toBe(true);

	// Launcher-wrapped git aliases and launcher shell payloads must preserve gitAliasOverlay and check dep-install git aliases.
	expect(containsGitStashCommand('pnpm exec bash -c "git config alias.q stash && git q"', 0, dir)).toBe(true);
	expect(containsGitStashCommand('npx -c "git config alias.q stash && git q"', 0, dir)).toBe(true);
	expect(
		containsRawGitWorktreeMutateCommand("pnpm exec bash -c \"git config alias.w 'worktree add' && git w ../out\"", dir, dir),
	).toBe(true);
	expect(containsWorktreeDepInstallCommand('pnpm exec git -c "alias.i=!pnpm install" i')).toBe(true);
	expect(containsWorktreeDepInstallCommand('pnpm -- git -c "alias.i=!pnpm install" i')).toBe(true);
	expect(containsWorktreeDepInstallCommand('git config alias.i "!pnpm install" && pnpm exec git i')).toBe(true);
	expect(containsWorktreeDepInstallCommand('flock /tmp/l git -c "alias.i=!pnpm install" i')).toBe(true);
});
