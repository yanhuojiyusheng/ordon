import { describe, expect, it } from "vitest";
import { bossBashGuard } from "../../src/extension/steward.js";
import { checkMemberWait } from "../../src/rack/rack-protocol.js";
import {
	checkWorktreeToolCall,
	isPureSleepCommand,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
} from "../../src/rack/worktree-guard.js";
import { createWaitTool, type WaitRequest } from "../../src/tools/wait.js";
import { formatWaitFallbackWindow, resolveWaitSeconds } from "../../src/workflow/wait-barrier.js";

describe("wait tool without seconds parameter", () => {
	it("never exposes seconds in boss or member tool parameters and ignores any stray runtime seconds", async () => {
		const bossRequests: WaitRequest[] = [];
		const bossWait = createWaitTool(
			"boss",
			(req) => {
				bossRequests.push(req);
				return undefined;
			},
			() => 30 * 60_000,
		);
		const memberWait = createWaitTool(
			"member",
			() => undefined,
			() => 20 * 60_000,
		);

		expect("seconds" in (bossWait.parameters.properties ?? {})).toBe(false);
		expect("seconds" in (memberWait.parameters.properties ?? {})).toBe(false);

		const savedEnv = process.env.PI_STEWARD_WAIT_SECONDS;
		delete process.env.PI_STEWARD_WAIT_SECONDS;
		try {
			const res = await bossWait.execute(
				"c1",
				{ seconds: 35 } as unknown as Record<string, never>,
				undefined,
				undefined,
				undefined as never,
			);
			expect(res.terminate).toBe(true);
			expect(bossRequests).toHaveLength(1);
			expect(bossRequests[0]?.seconds).toBe(1800);
			const text = res.content.map((c) => ("text" in c ? c.text : "")).join("");
			expect(text).toContain("built-in 30m fallback wake");
		} finally {
			if (savedEnv !== undefined) process.env.PI_STEWARD_WAIT_SECONDS = savedEnv;
		}
	});

	it("resolveWaitSeconds and formatWaitFallbackWindow respect configured waitTimeoutMs", () => {
		const savedEnv = process.env.PI_STEWARD_WAIT_SECONDS;
		delete process.env.PI_STEWARD_WAIT_SECONDS;
		try {
			expect(resolveWaitSeconds(15 * 60_000)).toBe(900);
			expect(resolveWaitSeconds(undefined)).toBe(3600);
			expect(formatWaitFallbackWindow(900)).toBe("15m");
			expect(formatWaitFallbackWindow(45)).toBe("45s");
		} finally {
			if (savedEnv !== undefined) process.env.PI_STEWARD_WAIT_SECONDS = savedEnv;
		}
	});

	it("checkMemberWait refuses idle waits without in-flight tasks or pending replies", () => {
		expect(
			checkMemberWait({
				role: "worker",
				awaitingReply: false,
				delegatedTasks: [],
			}).allowed,
		).toBe(false);
		expect(
			checkMemberWait({
				role: "manager",
				awaitingReply: false,
				delegatedTasks: [],
			}).allowed,
		).toBe(false);
		expect(
			checkMemberWait({
				role: "manager",
				awaitingReply: false,
				delegatedTasks: [{ taskId: "t-1", state: "active" }],
			}).allowed,
		).toBe(true);
	});
});

describe("management-only pure shell sleep interception", () => {
	it("detects standalone sleep variants while allowing compound commands doing real work", () => {
		for (const cmd of [
			"sleep 30",
			"  /bin/sleep 10  ",
			"sleep 5 && sleep 10",
			"true; sleep 15",
			"Start-Sleep -Seconds 20",
			"timeout /t 30",
			'bash -c "sleep 25"',
			'sh -lc "sleep 10; :"',
			"timeout 30 sleep 60",
		]) {
			expect(isPureSleepCommand(cmd), `should block pure sleep: ${cmd}`).toBe(true);
		}

		for (const cmd of [
			"node server.js & sleep 2 && curl -fsS http://127.0.0.1:3000/health",
			"for i in 1 2 3; do curl -sf http://localhost:8080 && break; sleep 1; done",
			"sleep 1 && git status",
			"timeout 30 npm test",
			'rg "sleep 30" src/',
			"echo sleeping",
		]) {
			expect(isPureSleepCommand(cmd), `should allow real work: ${cmd}`).toBe(false);
		}
	});

	it("blocks pure sleep for Boss and managers, while allowing leaf workers, reviewers, and explorers", () => {
		// Boss is blocked via bossBashGuard
		const bossBlocked = bossBashGuard({ toolName: "bash", input: { command: "sleep 30" } });
		expect(bossBlocked?.block).toBe(true);
		expect(bossBlocked?.reason).toBe(WORKTREE_PURE_SLEEP_BLOCK_REASON);
		expect(bossBlocked?.reason).not.toContain("seconds");

		const bossPwshBlocked = bossBashGuard({ toolName: "powershell", input: { command: "Start-Sleep -Seconds 10" } });
		expect(bossPwshBlocked?.block).toBe(true);

		expect(bossBashGuard({ toolName: "bash", input: { command: "sleep 1 && git status" } })).toBeUndefined();

		// Managers are blocked in both main repo and isolated department worktree
		const mgrMain = checkWorktreeToolCall(
			{ toolName: "bash", input: { command: "sleep 30" } },
			"/repo",
			{ role: "manager", repoRoot: "/repo" },
		);
		expect(mgrMain?.block).toBe(true);
		expect(mgrMain?.reason).toBe(WORKTREE_PURE_SLEEP_BLOCK_REASON);

		const mgrWorktree = checkWorktreeToolCall(
			{ toolName: "bash", input: { command: "sleep 15" } },
			"/repo/.pi/steward/teams/default/departments/dept-1/worktree",
			{ isolated: true, role: "manager", repoRoot: "/repo" },
		);
		expect(mgrWorktree?.block).toBe(true);

		// Leaf roles (worker / reviewer / explorer) are NOT blocked on standalone sleep
		for (const role of ["worker", "reviewer", "explorer"] as const) {
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: "sleep 15" } },
					"/repo",
					{ role, repoRoot: "/repo" },
				),
				`${role} in main repo should be allowed to run sleep`,
			).toBeUndefined();
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: "sleep 15" } },
					"/repo/.pi/steward/teams/default/members/worker-a/worktrees/t-1",
					{ isolated: true, role, repoRoot: "/repo" },
				),
				`${role} in isolated worktree should be allowed to run sleep`,
			).toBeUndefined();
		}
	});
});
