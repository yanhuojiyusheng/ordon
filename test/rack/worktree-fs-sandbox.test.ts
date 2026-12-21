import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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
});
