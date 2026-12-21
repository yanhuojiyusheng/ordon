import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	authorizeExecutionToolCall,
	authorizeShellCommand,
	deriveExecutionPolicy,
} from "../../src/rack/worktree-guard.ts";

describe("Single Security Chokepoint (exec-policy)", () => {
	it("atomically derives readOnlyTask, deliveredFrozen, isolated, and mode from live task ledger snapshots", () => {
		const repoRoot = "/tmp/fake-repo";
		const wtCwd = `${repoRoot}/.pi/steward/teams/default/worktrees/wf-abc`;

		// 1) Active read-only task on matching generation -> readOnlyTask=true, mode=readonly_sandbox
		const roPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 2 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			openTasks: [
				{ taskId: "t-old", target: "w1", state: "active", readOnly: true, generation: 1 },
				{ taskId: "t-cur", target: "w1", state: "active", readOnly: true, generation: 2 },
			],
			enableReadonlySandbox: false,
		});
		expect(roPolicy.isolated).toBe(true);
		expect(roPolicy.readOnlyTask).toBe(true);
		expect(roPolicy.deliveredFrozen).toBe(false);
		expect(roPolicy.mode).toBe("readonly_sandbox");
		expect(authorizeShellCommand(roPolicy, "echo hi > a.ts").allow).toBe(false);
		expect(authorizeShellCommand(roPolicy, "git status").allow).toBe(true);

		// 2) Delivered pending_review task on bound worktree -> deliveredFrozen=true, mutating shell & edits blocked
		const frozenPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-abc",
			openTasks: [
				{ taskId: "t-1", target: "w1", worktreeId: "wf-abc", state: "pending_review", reportedDone: true, generation: 1 },
			],
			enableReadonlySandbox: false,
		});
		expect(frozenPolicy.deliveredFrozen).toBe(true);
		expect(frozenPolicy.mode).toBe("readonly_sandbox");
		expect(authorizeShellCommand(frozenPolicy, "rm -f a.ts").allow).toBe(false);
		expect(authorizeShellCommand(frozenPolicy, "git status").allow).toBe(true);
		expect(authorizeExecutionToolCall(frozenPolicy, { toolName: "edit", input: { path: "a.ts" } })?.block).toBe(true);

		// 3) Reworked (active again) worktree clears frozen state automatically
		const activePolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-abc",
			openTasks: [
				{ taskId: "t-1", target: "w1", worktreeId: "wf-abc", state: "active", generation: 1 },
			],
			sessionDeliveredFrozenWorktreeId: "wf-abc",
			enableReadonlySandbox: false,
		});
		expect(activePolicy.deliveredFrozen).toBe(false);
		expect(activePolicy.mode).toBe("worktree_isolated");
		expect(authorizeShellCommand(activePolicy, "echo ok > a.ts").allow).toBe(true);
		// Cross-worktree writes and git stash remain blocked
		expect(authorizeShellCommand(activePolicy, `echo pwn > ${repoRoot}/a.ts`).allow).toBe(false);
		expect(authorizeShellCommand(activePolicy, "git stash").allow).toBe(false);
	});

	it("keeps Rack tool_call, Host bg_task, and Workflow run nodes routed solely through deriveExecutionPolicy + authorize*", () => {
		const chokepointCallers = [
			"src/rack/rack.ts",
			"src/workflow/bg-task-exec.ts",
			"src/workflow/graph-engine.ts",
		];
		const forbiddenDirectCalls = [
			/\bcheckWorktreeToolCall\s*\(/,
			/\bguardReadOnlyTaskBashCall\s*\(/,
			/\bguardReadOnlyRoleBashCall\s*\(/,
			/\bcontainsCrossWorktreeWriteCommand\s*\(/,
		];
		for (const file of chokepointCallers) {
			const src = readFileSync(file, "utf8");
			expect(src, `${file} must route through deriveExecutionPolicy`).toContain("deriveExecutionPolicy");
			for (const re of forbiddenDirectCalls) {
				expect(re.test(src), `${file} must not bypass exec-policy chokepoint with ${re}`).toBe(false);
			}
		}
		const runtimeSrc = readFileSync("src/workflow/runtime.ts", "utf8");
		for (const re of forbiddenDirectCalls) {
			expect(re.test(runtimeSrc), `src/workflow/runtime.ts must not bypass exec-policy chokepoint with ${re}`).toBe(false);
		}
	});
});
