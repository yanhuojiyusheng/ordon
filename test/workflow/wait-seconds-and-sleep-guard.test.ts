import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { bossBashGuard } from "../../src/extension/steward.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { checkMemberWait } from "../../src/rack/rack-protocol.ts";
import {
	checkWorktreeToolCall,
	isPureSleepCommand,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createWaitTool, type WaitRequest } from "../../src/tools/wait.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { validateExplicitWaitSeconds } from "../../src/workflow/wait-barrier.ts";

const cleanupDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(() => {
	while (runtimes.length > 0) runtimes.pop()!.stop();
	while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

describe("wait optional seconds and pure shell sleep guard", () => {
	it("validates explicit wait seconds against [5s, waitTimeoutMs] and preserves default fallback when omitted", async () => {
		expect(validateExplicitWaitSeconds(4, 60 * 60_000).ok).toBe(false);
		expect(validateExplicitWaitSeconds(0, 60 * 60_000).ok).toBe(false);
		expect(validateExplicitWaitSeconds(-10, 60 * 60_000).ok).toBe(false);
		expect(validateExplicitWaitSeconds(Number.NaN, 60 * 60_000).ok).toBe(false);
		expect(validateExplicitWaitSeconds(3601, 60 * 60_000).ok).toBe(false);
		expect(validateExplicitWaitSeconds(601, 10 * 60_000).ok).toBe(false);
		expect(validateExplicitWaitSeconds(30, 10 * 60_000)).toEqual({ ok: true, seconds: 30 });
		// If a user configured waitTimeoutMs < 5s (e.g. 2s), minSeconds lowers to match so 2s remains valid.
		expect(validateExplicitWaitSeconds(2, 2_000)).toEqual({ ok: true, seconds: 2 });

		const seen: WaitRequest[] = [];
		const tool = createWaitTool(
			"boss",
			(req) => {
				seen.push(req);
				return undefined;
			},
			() => 15 * 60_000,
		);

		const tooShort = await tool.execute("w-short", { seconds: 2 }, undefined, undefined, {} as ExtensionToolContext);
		expect(tooShort.isError).toBe(true);
		expect(seen).toHaveLength(0);

		const tooLong = await tool.execute("w-long", { seconds: 1000 }, undefined, undefined, {} as ExtensionToolContext);
		expect(tooLong.isError).toBe(true);
		expect(seen).toHaveLength(0);

		const timed = await tool.execute("w-ok", { seconds: 30 }, undefined, undefined, {} as ExtensionToolContext);
		expect(timed.isError).toBeFalsy();
		expect(seen[0]).toMatchObject({ seconds: 30, explicitSeconds: true, mode: "any" });
		const timedText = timed.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		expect(timedText).toContain("Timed wait started (30s)");

		const prevEnv = process.env.PI_STEWARD_WAIT_SECONDS;
		delete process.env.PI_STEWARD_WAIT_SECONDS;
		try {
			const fallback = await tool.execute("w-default", {}, undefined, undefined, {} as ExtensionToolContext);
			expect(fallback.isError).toBeFalsy();
			expect(seen[1]).toMatchObject({ seconds: 900, mode: "any" });
			expect(seen[1]?.explicitSeconds).toBeUndefined();
		} finally {
			if (prevEnv !== undefined) process.env.PI_STEWARD_WAIT_SECONDS = prevEnv;
		}
	});

	it("allows explicit timed waits when idle for boss (and active-task members) without tripping checkWaitStalls, while keeping post-deliver/omitted-seconds guards intact", () => {
		// Member checks:
		expect(
			checkMemberWait({
				role: "worker",
				awaitingReply: false,
				delegatedTasks: [],
				explicitSeconds: true,
				hasOwnActiveTask: true,
			}),
		).toEqual({ allowed: true });
		// Post-deliver / idle member (no own active task) is STILL hard-refused even with explicit seconds.
		expect(
			checkMemberWait({
				role: "worker",
				awaitingReply: false,
				delegatedTasks: [],
				explicitSeconds: true,
				hasOwnActiveTask: false,
			}).allowed,
		).toBe(false);
		// Omitting seconds without awaitingReply is still refused.
		expect(
			checkMemberWait({
				role: "worker",
				awaitingReply: false,
				delegatedTasks: [],
				explicitSeconds: false,
				hasOwnActiveTask: true,
			}).allowed,
		).toBe(false);

		// Boss checkBossWait + checkWaitStalls exemption for timed waits:
		const dir = mkdtempSync(join(tmpdir(), "steward-timed-wait-"));
		cleanupDirs.push(dir);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const bossWakes: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossWakes.push(text);
				return true;
			},
		});
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";

		// Without explicitSeconds, idle boss wait is still refused.
		expect(rt.checkBossWait({ mode: "any" }, false).allowed).toBe(false);
		// With explicitSeconds (and mode !== "all"), boss timed wait is allowed.
		expect(rt.checkBossWait({ mode: "any", explicitSeconds: true }, false)).toEqual({ allowed: true });
		// Entering timed wait must NOT trigger an isolated-idle-wait immediate wake-up.
		rt.setBossState("waiting", { timed: true });
		rt.checkWaitStalls();
		expect(bossWakes).toHaveLength(0);

		// Clearing timed wait back to non-timed waiting still catches genuine isolated idle waits.
		rt.setBossState("running");
		rt.setBossState("waiting");
		rt.checkWaitStalls();
		expect(bossWakes.length).toBeGreaterThan(0);
	});

	it("blocks standalone shell sleep commands for both boss and members while allowing compound commands that do real work", () => {
		const blocked = [
			"sleep 10",
			"sleep 30",
			"sleep 1m",
			"/bin/sleep 5",
			"/usr/bin/sleep 15",
			"command sleep 20",
			"sleep 5 && sleep 10",
			"# wait a moment\nsleep 30",
			"sleep 5 && true",
			"Start-Sleep -Seconds 30",
			"timeout /t 30",
			'bash -c "sleep 25"',
			"sh -lc 'sleep 10'",
		];
		for (const cmd of blocked) {
			expect(isPureSleepCommand(cmd), `expected pure sleep to be detected: ${cmd}`).toBe(true);
			expect(bossBashGuard({ toolName: "bash", input: { command: cmd } })).toEqual({
				block: true,
				reason: WORKTREE_PURE_SLEEP_BLOCK_REASON,
			});
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, process.cwd(), {
					isolated: false,
					role: "worker",
				}),
			).toEqual({ block: true, reason: WORKTREE_PURE_SLEEP_BLOCK_REASON });
		}

		const allowed = [
			"node server.js & sleep 2 && curl -sf http://localhost:3000/health",
			"for i in 1 2 3; do curl -sf http://localhost:3000 && break; sleep 1; done",
			"sleep 1 && git status",
			"git status && sleep 1",
			'echo "sleep 30"',
			'rg "sleep 30" test/',
			"sleep $(echo 5)",
			'sh -c "sleep 1 && ls"',
		];
		for (const cmd of allowed) {
			expect(isPureSleepCommand(cmd), `expected real compound command to be allowed: ${cmd}`).toBe(false);
			expect(bossBashGuard({ toolName: "bash", input: { command: cmd } })).toBeUndefined();
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, process.cwd(), {
					isolated: false,
					role: "worker",
				}),
			).toBeUndefined();
		}
	});
});
