import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import {
	authorizeExecutionToolCall,
	authorizeShellCommand,
	deriveExecutionPolicy,
} from "../../src/rack/worktree-guard.ts";
import { AcceptanceRunner } from "../../src/workflow/acceptance-runner.ts";
import {
	rewriteWorktreeSandboxBashToolCall,
	sandboxAvailable,
	worktreeSandboxCommand,
} from "../../src/workflow/readonly.ts";

const tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Linux bwrap writable worktree sandbox", () => {
	it("builds a minimal --ro-bind / / --bind <ownWorktree> argv and rejects root or escaping gitdirs", () => {
		if (process.platform !== "linux") return;
		const base = mkdtempSync(join(tmpdir(), "steward-wt-sandbox-"));
		tmpDirs.push(base);
		const repo = join(base, "repo");
		const wt = join(repo, ".pi", "steward", "teams", "default", "worktrees", "wf-1");
		const wtGitDir = join(repo, ".git", "worktrees", "wf-1");
		const outsideDir = join(base, "outside");
		mkdirSync(wt, { recursive: true });
		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		// Refuses "/" fail-closed
		expect(worktreeSandboxCommand("echo hi", "/")).toBeUndefined();

		const argv = worktreeSandboxCommand("pnpm unit", wt, {
			projectRoot: repo,
			useTmpOverlay: false,
			writableGitDir: wtGitDir,
		});
		if (!argv) return; // bwrap not installed on this runner
		const realWt = realpathSync(wt);
		const realGitDir = realpathSync(wtGitDir);
		expect(argv).toContain("--ro-bind");
		expect(argv.slice(1, 4)).toEqual(["--ro-bind", "/", "/"]);
		const bindIdx = argv.indexOf("--bind");
		expect(bindIdx).toBeGreaterThan(0);
		expect(argv.slice(bindIdx, bindIdx + 3)).toEqual(["--bind", realWt, realWt]);
		expect(argv).toContain(realGitDir);
		expect(argv).toContain("--chdir");
		expect(argv[argv.indexOf("--chdir") + 1]).toBe(realWt);
		expect(argv).toContain("--die-with-parent");
		expect(argv.at(-1)).toBe("pnpm unit");

		// Rejects main `.git` or escaping symlink passed as `writableGitDir`
		const escapingLink = join(repo, ".git", "worktrees", "evil-link");
		symlinkSync(outsideDir, escapingLink);
		const argvWithMainGit = worktreeSandboxCommand("git status", wt, {
			projectRoot: repo,
			useTmpOverlay: false,
			writableGitDir: join(repo, ".git"),
		});
		expect(argvWithMainGit).toBeDefined();
		expect(argvWithMainGit).not.toContain(realpathSync(join(repo, ".git")));

		const argvWithSymlink = worktreeSandboxCommand("git status", wt, {
			projectRoot: repo,
			useTmpOverlay: false,
			writableGitDir: escapingLink,
		});
		expect(argvWithSymlink).toBeDefined();
		expect(argvWithSymlink).not.toContain(realpathSync(outsideDir));
	});

	it("integrates with exec-policy chokepoint: wraps isolated worktree bash before env prefixing and degrades cleanly when bwrap is unavailable", () => {
		if (process.platform !== "linux") return;
		const base = mkdtempSync(join(tmpdir(), "steward-wt-policy-sandbox-"));
		tmpDirs.push(base);
		const repo = join(base, "repo");
		const wt = join(repo, ".pi", "steward", "teams", "default", "worktrees", "wf-2");
		mkdirSync(wt, { recursive: true });

		const hasBwrapBinary = Boolean(worktreeSandboxCommand("true", wt, { useTmpOverlay: false }));

		// 1) When sandboxAvailable reports true: authorizeExecutionToolCall wraps bash in bwrap AND keeps pnpm env prefix outside `--`
		const sandboxedPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wt,
			repoRoot: repo,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-2",
			openTasks: [{ taskId: "t-1", target: "w1", worktreeId: "wf-2", state: "active", generation: 1 }],
			enableWorktreeSandbox: true,
			sandboxAvailable: () => true,
		});
		expect(sandboxedPolicy.mode).toBe("worktree_isolated");
		const record = { toolName: "bash", input: { command: "echo ok > a.ts" } as Record<string, unknown> };
		const res = authorizeExecutionToolCall(sandboxedPolicy, record);
		expect(res).toBeUndefined();
		if (hasBwrapBinary) {
			expect(String(record.input.command)).toContain("export pnpm_config_verify_deps_before_run=false");
			expect(String(record.input.command)).toContain("--ro-bind / /");
			expect(String(record.input.command)).toContain(`--bind ${realpathSync(wt)} ${realpathSync(wt)}`);
			const shellAuth = authorizeShellCommand(sandboxedPolicy, "echo ok > a.ts", { applyEnvPrefix: false });
			expect(shellAuth.allow).toBe(true);
			if (shellAuth.allow) {
				expect(shellAuth.sandboxArgv).toBeDefined();
				expect(shellAuth.sandboxArgv).toContain("--ro-bind");
			}
		}

		// 2) When sandboxAvailable reports false: degrades cleanly without wrapping
		const degradedPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wt,
			repoRoot: repo,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-2",
			openTasks: [{ taskId: "t-1", target: "w1", worktreeId: "wf-2", state: "active", generation: 1 }],
			enableWorktreeSandbox: true,
			sandboxAvailable: () => false,
		});
		const degradedRecord = { toolName: "bash", input: { command: "echo ok > a.ts" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(degradedPolicy, degradedRecord)).toBeUndefined();
		expect(String(degradedRecord.input.command)).not.toContain("--ro-bind");
		expect(rewriteWorktreeSandboxBashToolCall({ toolName: "bash", input: { command: "echo hi" } }, wt, { sandboxAvailable: () => false })).toBe(false);
	});

	it("AcceptanceRunner executes checks through sandboxWrap when supplied", async () => {
		const base = mkdtempSync(join(tmpdir(), "steward-accept-wrap-"));
		tmpDirs.push(base);
		const paths = stewardPaths(base);
		const runner = new AcceptanceRunner();
		const wrappedCommands: string[] = [];
		const run = await runner.runChecks({
			paths,
			taskId: "wf-test-wrap",
			version: 1,
			owner: "m1",
			cwd: base,
			checks: ["echo wrapped-ok"],
			sandboxWrap: (cmd) => {
				wrappedCommands.push(cmd);
				return ["bash", "-c", `${cmd} && echo via-wrapper`];
			},
		});
		expect(run.ok).toBe(true);
		expect(wrappedCommands).toEqual(["echo wrapped-ok"]);
	});

	it("auto-binds .git/worktrees/<id> and verified personal scratch-* worktrees while blocking spoofed/sibling gitdirs and frozen task dirs", () => {
		if (process.platform !== "linux") return;
		const base = mkdtempSync(join(tmpdir(), "steward-wt-gitdir-auto-"));
		tmpDirs.push(base);
		const repo = join(base, "repo");
		const outside = join(base, "outside");
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
		execFileSync("git", ["add", "-A"], { cwd: repo });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

		const paths = stewardPaths(repo);
		const wt1 = join(paths.root, "worktrees", "wf-1");
		const wtSibling = join(paths.root, "worktrees", "wf-sibling");
		const ownWorktreesDir = join(paths.members, "w1", "worktrees");
		const scratchOk = join(ownWorktreesDir, "scratch-exp");
		const frozenTaskWt = join(ownWorktreesDir, "t-frozen");
		const scratchFakeDir = join(ownWorktreesDir, "scratch-plain");
		const scratchSymlink = join(ownWorktreesDir, "scratch-evil");

		mkdirSync(join(paths.root, "worktrees"), { recursive: true });
		mkdirSync(ownWorktreesDir, { recursive: true });
		execFileSync("git", ["worktree", "add", "-q", "-b", "steward/wf-1", wt1], { cwd: repo });
		execFileSync("git", ["worktree", "add", "-q", "-b", "steward/wf-sibling", wtSibling], { cwd: repo });
		execFileSync("git", ["worktree", "add", "-q", "-b", "steward/scratch-exp", scratchOk], { cwd: repo });
		execFileSync("git", ["worktree", "add", "-q", "-b", "steward/t-frozen", frozenTaskWt], { cwd: repo });
		mkdirSync(scratchFakeDir, { recursive: true });
		symlinkSync(outside, scratchSymlink);

		const argv = worktreeSandboxCommand("git status", wt1, {
			projectRoot: repo,
			ownWorktreesDir,
			useTmpOverlay: false,
		});
		if (!argv) return; // bwrap not installed on this runner

		const realWt1 = realpathSync(wt1);
		const realWt1GitDir = realpathSync(join(repo, ".git", "worktrees", "wf-1"));
		const realSiblingGitDir = realpathSync(join(repo, ".git", "worktrees", "wf-sibling"));
		const realScratchOk = realpathSync(scratchOk);
		const realScratchGitDir = realpathSync(join(repo, ".git", "worktrees", "scratch-exp"));
		const realFrozenTaskWt = realpathSync(frozenTaskWt);
		const realOwnWorktreesDir = realpathSync(ownWorktreesDir);
		const realOutside = realpathSync(outside);
		const realMainGit = realpathSync(join(repo, ".git"));

		// Auto-discovered own worktree + its .git/worktrees/wf-1 + verified scratch-exp & its gitdir are bound.
		expect(argv).toContain(realWt1);
		expect(argv).toContain(realWt1GitDir);
		expect(argv).toContain(realScratchOk);
		expect(argv).toContain(realScratchGitDir);

		// Main .git, sibling gitdir, ownWorktreesDir root, frozen t-* worktree, plain non-git dir, and symlinks are NOT bound.
		expect(argv).not.toContain(realMainGit);
		expect(argv).not.toContain(realSiblingGitDir);
		expect(argv).not.toContain(realOwnWorktreesDir);
		expect(argv).not.toContain(realFrozenTaskWt);
		expect(argv).not.toContain(realpathSync(scratchFakeDir));
		expect(argv).not.toContain(realOutside);

		// exec-policy chokepoint (both tool_call and host shell) forwards projectRoot + ownWorktreesDir and gets the same binds.
		const policy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wt1,
			repoRoot: repo,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-1",
			ownWorktreesDir,
			openTasks: [{ taskId: "t-1", target: "w1", worktreeId: "wf-1", state: "active", generation: 1 }],
			enableWorktreeSandbox: true,
			sandboxAvailable: () => true,
		});
		const record = { toolName: "bash", input: { command: "git status" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(policy, record)).toBeUndefined();
		expect(String(record.input.command)).toContain(realWt1GitDir);
		expect(String(record.input.command)).toContain(realScratchOk);
		expect(String(record.input.command)).toContain(realScratchGitDir);
		const shellAuth = authorizeShellCommand(policy, "git status", { applyEnvPrefix: false });
		expect(shellAuth.allow).toBe(true);
		if (shellAuth.allow) {
			expect(shellAuth.sandboxArgv).toContain(realWt1GitDir);
			expect(shellAuth.sandboxArgv).toContain(realScratchOk);
			expect(shellAuth.sandboxArgv).toContain(realScratchGitDir);
		}

		// Live kernel check when bwrap user namespaces work on this runner: git status writes index.lock cleanly,
		// scratch-exp is writable, and main repo / sibling worktree stay EROFS.
		if (sandboxAvailable(wt1)) {
			const gitStatusRun = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
			expect(gitStatusRun.status, gitStatusRun.stderr).toBe(0);
			const scratchWriteArgv = worktreeSandboxCommand(
				`printf "ok" > "${realScratchOk}/probe.txt" && git -C "${realScratchOk}" status`,
				wt1,
				{ projectRoot: repo, ownWorktreesDir, useTmpOverlay: false },
			)!;
			const scratchRun = spawnSync(scratchWriteArgv[0]!, scratchWriteArgv.slice(1), { encoding: "utf8" });
			expect(scratchRun.status, scratchRun.stderr).toBe(0);
			expect(readFileSync(join(realScratchOk, "probe.txt"), "utf8")).toBe("ok");
			const mainWriteArgv = worktreeSandboxCommand(`printf "boom" > "${realpathSync(repo)}/src/a.ts"`, wt1, {
				projectRoot: repo,
				ownWorktreesDir,
				useTmpOverlay: false,
			})!;
			const mainRun = spawnSync(mainWriteArgv[0]!, mainWriteArgv.slice(1), { encoding: "utf8" });
			expect(mainRun.status).not.toBe(0);
		}

		// Anti-spoofing: if a worker overwrites wt1/.git to point to a sibling worktree's gitdir,
		// bidirectional gitdir verification refuses to bind the sibling gitdir.
		const origDotGit = readFileSync(join(wt1, ".git"), "utf8");
		try {
			writeFileSync(join(wt1, ".git"), `gitdir: ${realSiblingGitDir}\n`, "utf8");
			const spoofedArgv = worktreeSandboxCommand("git status", wt1, {
				projectRoot: repo,
				useTmpOverlay: false,
			});
			expect(spoofedArgv).toBeDefined();
			expect(spoofedArgv).not.toContain(realSiblingGitDir);
			expect(spoofedArgv).not.toContain(realWt1GitDir);
		} finally {
			writeFileSync(join(wt1, ".git"), origDotGit, "utf8");
		}
	});
});
