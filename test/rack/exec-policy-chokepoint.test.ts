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

		// 4) Host-executed workflow `{ run }` gate on a non-boss pipeline worktree is not frozen by the just-delivered
		// upstream step row waiting briefly for turn-end auto-close, while all other security boundaries stay enforced.
		const gatePolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "lead", role: "manager", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-abc",
			workflowRunGate: true,
			openTasks: [
				{
					taskId: "t-fix",
					target: "w1",
					worktreeId: "wf-abc",
					workflowId: "wf-abc",
					state: "pending_review",
					reportedDone: true,
					generation: 1,
				},
			],
			enableReadonlySandbox: false,
		});
		expect(gatePolicy.deliveredFrozen).toBe(false);
		expect(gatePolicy.mode).toBe("worktree_isolated");
		expect(authorizeShellCommand(gatePolicy, "pnpm exec vitest run test/unit.test.ts").allow).toBe(true);
		expect(authorizeShellCommand(gatePolicy, `echo pwn > ${repoRoot}/a.ts`).allow).toBe(false);
		expect(authorizeShellCommand(gatePolicy, "git stash").allow).toBe(false);

		// Read-only manager task STILL restricts `{ run }` gate commands even with workflowRunGate=true.
		const roGatePolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "lead", role: "manager", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-abc",
			workflowRunGate: true,
			openTasks: [
				{ taskId: "t-mgr-ro", target: "lead", state: "active", readOnly: true, generation: 1 },
				{
					taskId: "t-fix",
					target: "w1",
					worktreeId: "wf-abc",
					workflowId: "wf-abc",
					state: "pending_review",
					reportedDone: true,
					generation: 1,
				},
			],
			enableReadonlySandbox: false,
		});
		expect(roGatePolicy.readOnlyTask).toBe(true);
		expect(authorizeShellCommand(roGatePolicy, "pnpm exec vitest run test/unit.test.ts").allow).toBe(false);

		// 5) Active downstream writer handoff on the same workflow worktree is not frozen by upstream's pending_review step,
		// while the upstream writer itself stays strictly frozen until its turn exits.
		const handoffTasks = [
			{
				taskId: "t-fix1",
				target: "w1",
				worktreeId: "wf-abc",
				workflowId: "wf-abc",
				state: "pending_review",
				reportedDone: true,
				generation: 1,
			},
			{
				taskId: "t-fix2",
				target: "w2",
				worktreeId: "wf-abc",
				workflowId: "wf-abc",
				state: "active",
				generation: 1,
			},
		];
		const downstreamPolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w2", role: "worker", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-abc",
			openTasks: handoffTasks,
			enableReadonlySandbox: false,
		});
		expect(downstreamPolicy.deliveredFrozen).toBe(false);
		const upstreamStillFrozen = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			boundWorktreeId: "wf-abc",
			openTasks: handoffTasks,
			enableReadonlySandbox: false,
		});
		expect(upstreamStillFrozen.deliveredFrozen).toBe(true);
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

	it("never strips bwrap read-only sandbox when applyEnvPrefix is false on readOnlyTask or readOnlyRole", () => {
		const repoRoot = process.cwd();
		const wtCwd = repoRoot;
		for (const role of ["worker", "reviewer"] as const) {
			const policy = deriveExecutionPolicy({
				actor: { kind: "member", name: "m1", role, generation: 1 },
				cwd: wtCwd,
				repoRoot,
				hasWorktreeLock: true,
				openTasks:
					role === "worker"
						? [{ taskId: "t-ro", target: "m1", state: "active", readOnly: true, generation: 1 }]
						: [{ taskId: "t-rev", target: "m1", state: "active", generation: 1 }],
				enableReadonlySandbox: true,
			});
			const auth = authorizeShellCommand(policy, "echo pwn > a.ts", { applyEnvPrefix: false });
			if (auth.allow) {
				// If allowed on a host with bwrap, sandboxArgv MUST be returned so callers never execute raw unsandboxed writes!
				expect(auth.sandboxArgv, `${role} with applyEnvPrefix=false must return bwrap sandboxArgv`).toBeDefined();
				expect(auth.sandboxArgv!.join(" ")).toContain("--ro-bind / /");
				expect(auth.command).toBe("echo pwn > a.ts");
			} else {
				// When bwrap is unavailable on this platform, mutating command MUST be blocked fail-closed.
				expect(auth.allow).toBe(false);
			}
		}
	});

	it("bounds huge printf widths and precision in static shell scanning without OOM or RangeError", () => {
		const repoRoot = "/tmp/fake-repo";
		const wtCwd = `${repoRoot}/.pi/steward/teams/default/worktrees/wf-printf`;
		const activePolicy = deriveExecutionPolicy({
			actor: { kind: "member", name: "w1", role: "worker", generation: 1 },
			cwd: wtCwd,
			repoRoot,
			hasWorktreeLock: true,
			openTasks: [{ taskId: "t-1", target: "w1", worktreeId: "wf-printf", state: "active", generation: 1 }],
			enableReadonlySandbox: false,
		});
		// Absurdly wide printf widths must not throw RangeError / OOM, AND `git stash` evasion via huge padding must still be blocked!
		expect(() => authorizeShellCommand(activePolicy, 'eval "$(printf \'%250000000s\' x)"')).not.toThrow();
		expect(() => authorizeShellCommand(activePolicy, 'eval "$(printf \'%0250000000d\' 1)"')).not.toThrow();
		expect(() => authorizeShellCommand(activePolicy, 'eval "$(printf \'%.999999f\' 1)"')).not.toThrow();
		const stashBypass = authorizeShellCommand(activePolicy, 'eval "$(printf \'%-250000000s%s\' git stash)"');
		expect(stashBypass.allow, "oversized left-padded printf must not bypass git stash detection").toBe(false);
	});
});
