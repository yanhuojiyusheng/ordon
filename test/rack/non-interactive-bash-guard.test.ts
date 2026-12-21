import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	applyNonInteractiveShellGuard,
	authorizeExecutionToolCall,
	deriveExecutionPolicy,
} from "../../src/rack/worktree-guard.ts";
import { describeToolForTimeout } from "../../src/workflow/report.ts";

describe("non-interactive member bash hardening (anti-hang)", () => {
	it("injects non-interactive env, closes stdin for read-only roles, and assigns default timeouts without overriding explicit ones", () => {
		const repoRoot = "/tmp/fake-repo";
		const explorerPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "exp1", role: "explorer", generation: 1 },
			cwd: repoRoot,
			repoRoot,
			openTasks: [{ taskId: "t-1", target: "exp1", state: "active", readOnly: true, generation: 1 }],
			enableReadonlySandbox: false,
		});

		const rec = { toolName: "bash", input: { command: "git log -n 5" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(explorerPolicy, rec)).toBeUndefined();
		const cmd = String(rec.input.command);
		expect(cmd).toContain("export PAGER=cat GIT_PAGER=cat MANPAGER=cat GIT_TERMINAL_PROMPT=0 CI=1 DEBIAN_FRONTEND=noninteractive");
		expect(cmd).toContain("exec </dev/null");
		expect(cmd.endsWith("git log -n 5")).toBe(true);
		expect(rec.input.timeout).toBe(180);

		// Explicit positive timeout is preserved; repeated calls are idempotent.
		const custom = { toolName: "bash", input: { command: "git status", timeout: 45 } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(explorerPolicy, custom)).toBeUndefined();
		expect(custom.input.timeout).toBe(45);
		const once = String(custom.input.command);
		applyNonInteractiveShellGuard(custom, { closeStdin: true, defaultTimeoutSeconds: 180 });
		expect(custom.input.command).toBe(once);

		// Write worker gets non-interactive env + 300s default timeout without closing stdin on active write worktree.
		const wtCwd = `${repoRoot}/.pi/steward/teams/default/worktrees/wf-1`;
		const workerPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			openTasks: [{ taskId: "t-2", target: "w1", worktreeId: "wf-1", state: "active", generation: 1 }],
			enableWorktreeSandbox: false,
		});
		const workerRec = { toolName: "bash", input: { command: "pnpm unit" } as Record<string, unknown> };
		expect(authorizeExecutionToolCall(workerPolicy, workerRec)).toBeUndefined();
		expect(String(workerRec.input.command)).toContain("PAGER=cat");
		expect(String(workerRec.input.command)).not.toContain("exec </dev/null");
		expect(workerRec.input.timeout).toBe(300);

		// Timeout diagnostic summary strips the injected non-interactive + pnpm prefixes cleanly.
		const summary = describeToolForTimeout("bash", rec.input);
		expect(summary.toolSummary).toBe("bash: git log -n 5");
	});

	it("prevents interactive stdin reads from hanging in real bash while keeping pipes and heredocs working", () => {
		const rec = { toolName: "bash", input: { command: 'read -r line || echo "EOF_OK"; echo "pipe" | cat' } as Record<string, unknown> };
		applyNonInteractiveShellGuard(rec, { closeStdin: true, defaultTimeoutSeconds: 10 });
		const out = execFileSync("bash", ["-c", String(rec.input.command)], {
			encoding: "utf8",
			timeout: 5_000,
		});
		expect(out).toContain("EOF_OK");
		expect(out).toContain("pipe");
	});
});
