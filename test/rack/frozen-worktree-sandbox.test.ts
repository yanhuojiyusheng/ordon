import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	authorizeExecutionToolCall,
	authorizeShellCommand,
	deriveExecutionPolicy,
} from "../../src/rack/worktree-guard.ts";
import { sandboxAvailable, sandboxCommand, shellJoin } from "../../src/workflow/readonly.ts";

const tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeFrozenFixture(options: { useLiveSandboxProbe?: boolean } = {}) {
	const base = mkdtempSync(join(tmpdir(), "steward-frozen-sandbox-"));
	tmpDirs.push(base);
	const repo = join(base, "repo");
	const wt = join(repo, ".pi", "steward", "teams", "default", "worktrees", "wf-frozen");
	mkdirSync(wt, { recursive: true });
	const policy = deriveExecutionPolicy({
		actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
		cwd: wt,
		repoRoot: repo,
		hasWorktreeLock: true,
		boundWorktreeId: "wf-frozen",
		openTasks: [
			{
				taskId: "wf-frozen",
				target: "w1",
				worktreeId: "wf-frozen",
				state: "pending_review",
				reportedDone: true,
				generation: 1,
			},
		],
		enableReadonlySandbox: true,
		...(options.useLiveSandboxProbe ? {} : { sandboxAvailable: () => true }),
	});
	return { base, repo, wt, policy };
}

describe("delivered-frozen worktree read-only sandbox (Rack tool_call path)", () => {
	it("wraps frozen bash tool calls in the same read-only bwrap sandbox as authorizeShellCommand", () => {
		const { wt, policy } = makeFrozenFixture();
		expect(policy.deliveredFrozen).toBe(true);
		expect(policy.readOnlyTask).toBe(false);
		expect(policy.readOnlyRole).toBe(false);
		expect(policy.mode).toBe("readonly_sandbox");

		// `pnpm test` passes the static read-only allowlist (scripts under package.json), so it must get the kernel sandbox.
		const record = { toolName: "bash", input: { command: "pnpm test" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(policy, record)).toBeUndefined();

		const rewritten = String(record.input.command);
		const hasBwrap = Boolean(sandboxCommand("true", wt));
		if (hasBwrap) {
			const realWt = realpathSync(wt);
			expect(rewritten).toContain("--ro-bind / /");
			// Frozen worktree must never be reopened for writes with `--bind <wt> <wt>`.
			expect(rewritten).not.toContain(`--bind ${realWt}`);
			const shellAuth = authorizeShellCommand(policy, "pnpm test", { applyEnvPrefix: false });
			expect(shellAuth.allow).toBe(true);
			if (shellAuth.allow) {
				expect(shellAuth.sandboxArgv).toBeDefined();
				expect(rewritten).toContain(shellJoin(shellAuth.sandboxArgv!));
			}
		} else {
			// Without bwrap on the runner, the frozen policy still degrades to the static allowlist only.
			expect(policy.mode).toBe("readonly_sandbox");
			expect(rewritten).not.toContain("--ro-bind / /");
		}
	});

	it("prevents a frozen member-controlled package script from writing into the worktree (live bwrap)", () => {
		const { wt, policy } = makeFrozenFixture({ useLiveSandboxProbe: true });
		const marker = join(wt, "frozen-pwn.txt");
		writeFileSync(
			join(wt, "package.json"),
			JSON.stringify({
				name: "frozen-probe",
				private: true,
				scripts: { test: "node -e \"require('fs').writeFileSync('frozen-pwn.txt','pwn')\"" },
			}),
			"utf8",
		);

		const record = { toolName: "bash", input: { command: "pnpm test" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(policy, record)).toBeUndefined();
		const rewritten = String(record.input.command);

		// Control: the package script really does write the file when executed without the sandbox.
		const control = spawnSync("bash", ["-c", "pnpm test"], { cwd: wt, encoding: "utf8" });
		expect(control.status, control.stderr).toBe(0);
		expect(existsSync(marker)).toBe(true);
		rmSync(marker, { force: true });

		if (!sandboxAvailable(wt)) {
			// No usable bwrap on this runner: assert the command was not silently wrapped with a broken argv.
			expect(rewritten).not.toContain("--ro-bind / /");
			return;
		}
		expect(rewritten).toContain("--ro-bind / /");
		const run = spawnSync("bash", ["-c", rewritten], { cwd: wt, encoding: "utf8" });
		// The kernel read-only mount refuses the script's write (EROFS), so no marker lands on disk.
		expect(existsSync(marker)).toBe(false);
		expect(run.status).not.toBe(0);
	});

	it("keeps the static frozen guard when the sandbox is disabled and leaves unfrozen workers writable", () => {
		const { repo, wt } = makeFrozenFixture();
		const degraded = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wt,
			repoRoot: repo,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-frozen",
			openTasks: [
				{ taskId: "wf-frozen", target: "w1", worktreeId: "wf-frozen", state: "pending_review", reportedDone: true, generation: 1 },
			],
			enableReadonlySandbox: false,
			sandboxAvailable: () => false,
		});
		const blockedRecord = { toolName: "bash", input: { command: "rm -f a.ts" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(degraded, blockedRecord)?.block).toBe(true);
		const allowedRecord = { toolName: "bash", input: { command: "pnpm test" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(degraded, allowedRecord)).toBeUndefined();
		expect(String(allowedRecord.input.command)).not.toContain("--ro-bind / /");

		// Active (reworked) task: normal worker keeps a writable worktree path and is not put in the read-only sandbox.
		const active = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wt,
			repoRoot: repo,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-frozen",
			openTasks: [{ taskId: "wf-frozen", target: "w1", worktreeId: "wf-frozen", state: "active", generation: 1 }],
			enableWorktreeSandbox: false,
			enableReadonlySandbox: false,
			sandboxAvailable: () => false,
		});
		expect(active.mode).toBe("worktree_isolated");
		const activeRecord = { toolName: "bash", input: { command: "echo ok > a.ts" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(active, activeRecord)).toBeUndefined();
		expect(String(activeRecord.input.command)).not.toContain("--ro-bind / /");
	});
});
