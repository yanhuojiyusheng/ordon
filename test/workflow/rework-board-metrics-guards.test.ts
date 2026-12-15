import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { bossActiveWorktreeEditGuard } from "../../src/extension/steward.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { classifyTriggerFromMessages } from "../../src/rack/trace-extract.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { type MemberUsage, ZERO_USAGE } from "../../src/team/types.ts";
import { createBoardTool } from "../../src/tools/boss/board.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { advancePlanSteps } from "../../src/workflow/task-plan.ts";
import { hasActiveGitMergeConflict } from "../../src/workflow/worktree.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
}

it("rework-plan: rework prompt notifies member that previous plan was reset, and empty advance gives concise guidance", async () => {
	const { dir, paths, team } = freshProject("rework-plan-reset");
	hireMembers(team, paths, [{ name: "w1", codename: "Bai", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const prompts: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-rework-plan-reset",
		deliverToBoss: () => {},
	});
	trackRuntime(rt);
	const pool = rt.pool as unknown as {
		runTask: (name: string, text: string) => Promise<{ status: "done"; text: string }>;
		insert: (name: string, text: string) => Promise<void>;
	};
	pool.runTask = async (_name, text) => {
		prompts.push(text);
		return { status: "done", text: "ok" };
	};
	pool.insert = async (_name, text) => {
		prompts.push(text);
	};

	const created = await rt.createTask("w1", "Fix settings depth cap");
	await rt.settlePending();

	// Give w1 a plan and submit v1 via real deliver RPC so the task enters pending_review before rework_task.
	rt.updatePlan("w1", {
		taskId: created.taskId,
		steps: [
			{ title: "Inspect settings", status: "done" },
			{ title: "Apply fix", status: "in_progress" },
		],
	});
	const rpc = (rt as unknown as {
		handleMemberRpc(member: string, payload: MemberRpcPayload): Promise<MemberRpcReply>;
	}).handleMemberRpc.bind(rt);
	const delivered = await rpc("w1", {
		kind: "deliver",
		requestId: "del-rework-plan",
		generation: 1,
		taskId: created.taskId,
		fields: { summary: "v1 ready" },
		body: "v1 ready",
	});
	expect(delivered.ok, delivered.text).toBe(true);

	prompts.length = 0;
	const rework = await rt.reworkTask("boss", created.taskId, "Keep >6 values intact in config and CLI");
	expect(rework.ok, rework.message).toBe(true);
	await rt.settlePending();

	expect(prompts.length, "rework should dispatch a prompt to w1").toBeGreaterThan(0);
	expect(prompts[0]).toContain("Previous plan was reset");
	expect(prompts[0]).toContain("plan({ steps: [...] })");

	// Empty-plan advance explains that rework clears the previous plan.
	const emptyAdv = advancePlanSteps(undefined, 1);
	expect(emptyAdv.ok).toBe(false);
	if (!emptyAdv.ok) {
		expect(emptyAdv.message).toContain("cleared on rework");
		expect(emptyAdv.message).toContain("plan({ steps: [...] })");
		expect(emptyAdv.message.length).toBeLessThan(200);
	}
});

it("boss-worktree-guard: blocks direct root repo edits while active worktrees exist, with tmp and active-conflict exemptions", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-wt-guard-"));
	try {
		runGit(dir, ["init", "-b", "master"]);
		writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
		runGit(dir, ["add", "app.ts"]);
		runGit(dir, ["commit", "-m", "init"]);

		const active = [{ taskId: "t-1", branch: "steward/t-1" }];
		const editApp = { toolName: "edit", input: { path: "app.ts" } };
		const writeTmp = { toolName: "write", input: { path: ".pi/steward/tmp/scratch.txt" } };

		// 1) Active worktree + normal clean repo -> block root source edits, allow .pi/steward/tmp/.
		expect(hasActiveGitMergeConflict(dir)).toBe(false);
		const blocked = bossActiveWorktreeEditGuard(editApp, {
			cwd: dir,
			activeWorktrees: active,
			hasRootConflict: () => hasActiveGitMergeConflict(dir),
		});
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("t-1 (steward/t-1)");
		expect(
			bossActiveWorktreeEditGuard(writeTmp, {
				cwd: dir,
				activeWorktrees: active,
				hasRootConflict: () => hasActiveGitMergeConflict(dir),
			}),
		).toBeUndefined();

		// 2) No active worktrees -> allowed.
		expect(
			bossActiveWorktreeEditGuard(editApp, {
				cwd: dir,
				activeWorktrees: [],
				hasRootConflict: () => hasActiveGitMergeConflict(dir),
			}),
		).toBeUndefined();

		// 3) Real git squash/merge conflict on root -> conflict resolution edits are exempted.
		runGit(dir, ["checkout", "-b", "feature"]);
		writeFileSync(join(dir, "app.ts"), "export const v = 2;\n", "utf8");
		runGit(dir, ["commit", "-am", "feature change"]);
		runGit(dir, ["checkout", "master"]);
		writeFileSync(join(dir, "app.ts"), "export const v = 3;\n", "utf8");
		runGit(dir, ["commit", "-am", "master change"]);
		let conflicted = false;
		try {
			runGit(dir, ["merge", "--squash", "feature"]);
		} catch {
			conflicted = true;
		}
		expect(conflicted).toBe(true);
		expect(hasActiveGitMergeConflict(dir)).toBe(true);
		expect(
			bossActiveWorktreeEditGuard(editApp, {
				cwd: dir,
				activeWorktrees: active,
				hasRootConflict: () => hasActiveGitMergeConflict(dir),
			}),
		).toBeUndefined();

		// Once conflict is aborted/cleared, guard blocks again.
		runGit(dir, ["reset", "--merge"]);
		expect(hasActiveGitMergeConflict(dir)).toBe(false);
		expect(
			bossActiveWorktreeEditGuard(editApp, {
				cwd: dir,
				activeWorktrees: active,
				hasRootConflict: () => hasActiveGitMergeConflict(dir),
			})?.block,
		).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("boss-board-prehire: root board write succeeds before first hire even while blockedFromEditing() is active", async () => {
	const { dir } = freshProject("board-prehire");
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-board-prehire", deliverToBoss: () => {} });
	trackRuntime(rt);
	await rt.createTask("boss", "Audit and harden project", "boss", "user");
	// Empty roster + root task => repository edits are blocked, yet writing Steward's own root board must succeed.
	expect(rt.blockedFromEditing()).toBeTruthy();

	const tool = createBoardTool(() => rt);
	const res = await tool.execute(
		"b-prehire",
		{ content: "# Goal\nAudit codebase" },
		undefined,
		undefined,
		{} as Parameters<typeof tool.execute>[4],
	);
	expect(res.isError).not.toBe(true);
	expect(rt.readBoard()).toContain("Audit codebase");
});

it("trace-extract: standalone [Capacity] and [Tail-alert] wakes are classified as receipt:tail_alert, not user", () => {
	const cap = classifyTriggerFromMessages([
		{ role: "user", content: "[Capacity] active: 1/6 (busy: bai; idle: yan, lin)\n[Tail-alert] 1 task stalled." },
	]);
	expect(cap).toEqual({ kind: "receipt", from: "tail_alert" });

	const alert = classifyTriggerFromMessages([{ role: "user", content: "[Tail-alert] idle capacity waiting on t-1" }]);
	expect(alert).toEqual({ kind: "receipt", from: "tail_alert" });
});

it("boss-root-metrics: finish_task mid-turn defers billing until flushPendingBossMetrics() so the summary turn is included", async () => {
	const { dir, paths } = freshProject("boss-root-deferred-metrics");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-deferred",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();

	// Simulate an active foreground Boss turn: finish_task runs on turn 122, then final user summary runs on turn 123.
	rt.setBossState("running");
	const root1 = await rt.createTask("boss", "Full audit", "boss", undefined, { title: "Audit" });
	bossUsage = { input: 175_000, output: 10_000, cacheRead: 8_850_000, cacheWrite: 0, total: 9_035_000 };
	bossCost = 5.38;

	const fin1 = await rt.finishTask("boss", root1.taskId, { outcome: "done", summary: "done" });
	expect(fin1.ok, fin1.message).toBe(true);
	// Still inside the running turn: metric must not be prematurely written before the trailing summary turn finishes.
	expect(readTaskMetrics(paths).filter((m) => m.taskId === root1.taskId)).toHaveLength(0);

	// Trailing summary turn (turn 123) runs and adds 30.5s / $0.10 before agent_settled flushes.
	bossUsage = { input: 176_000, output: 11_100, cacheRead: 8_970_000, cacheWrite: 0, total: 9_157_100 };
	bossCost = 5.48;
	expect(rt.flushPendingBossMetrics()).toBe(true);
	expect(rt.flushPendingBossMetrics()).toBe(false);

	const rows1 = readTaskMetrics(paths).filter((m) => m.taskId === root1.taskId);
	expect(rows1).toHaveLength(1);
	expect(rows1[0]?.usage.total).toBe(9_157_100);
	expect(rows1[0]?.cost).toBeCloseTo(5.48, 6);

	// Second root task only bills its own delta (zero leakage from root1's summary turn) and flushes automatically on stop().
	const root2 = await rt.createTask("boss", "Follow-up polish", "boss", undefined, { title: "Polish" });
	bossUsage = { input: 180_000, output: 12_100, cacheRead: 9_070_000, cacheWrite: 0, total: 9_262_100 };
	bossCost = 5.55;
	const fin2 = await rt.finishTask("boss", root2.taskId, { outcome: "done", summary: "polished" });
	expect(fin2.ok, fin2.message).toBe(true);
	expect(readTaskMetrics(paths).filter((m) => m.taskId === root2.taskId)).toHaveLength(0);

	rt.stop();
	const rows2 = readTaskMetrics(paths).filter((m) => m.taskId === root2.taskId);
	expect(rows2).toHaveLength(1);
	expect(rows2[0]?.usage.total).toBe(105_000);
	expect(rows2[0]?.cost).toBeCloseTo(0.07, 6);
});
