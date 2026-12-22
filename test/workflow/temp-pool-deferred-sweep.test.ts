import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { poolBy } from "../../src/team/pool.ts";
import { loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-temp-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n.pi/\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".gitignore", "app.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function makeRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-temp-${Date.now().toString(36)}`,
		idleCoalesceMs: 0,
		requestHireApproval: async () => true,
		deliverToBoss: () => true,
		onChange: () => {},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.rebindRole = async () => true;
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });
	return rt;
}

describe("Deferred temporary pool release retry", () => {
	it("dissolves a held temporary pool once its unmerged worktree is dropped", async () => {
		const dir = freshGitRepo("pool-deferred-drop");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([{ name: "tw1", codename: "TW1", role: "worker", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);
		const created = await rt.handlePoolAction("boss", {
			action: "create",
			name: "dp",
			role: "worker",
			temporary: true,
			members: ["tw1"],
		});
		expect(created.ok, created.message).toBe(true);

		const task = await rt.createTask("dp", "Isolated pool task", "boss", undefined, { isolate: true });
		await rt.settlePending(5_000);
		const wt = rt.worktreeOf(task.taskId);
		expect(wt, "isolated pool task must create a worktree").toBeDefined();
		writeFileSync(join(wt!.path, "app.ts"), "export const v = 2;\n", "utf8");

		const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		const held = loadTeam(rt.paths);
		expect(poolBy(held, "dp")?.autoReleasePending).toBe(true);
		expect(held.members.tw1).toBeDefined();
		expect(rt.worktreeOf(task.taskId)).toBeDefined();

		const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
		expect(dropped.ok, dropped.message).toBe(true);

		const released = loadTeam(rt.paths);
		expect(poolBy(released, "dp")).toBeUndefined();
		expect(released.members.tw1).toBeUndefined();
	});

	it("does not dissolve a pending temporary pool while the team is paused, and dissolves once resumed", async () => {
		const dir = freshGitRepo("pool-paused-no-dissolve");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "twp", codename: "TWP", role: "worker", temporary: true },
			{ name: "w_hold", codename: "Hold", role: "worker" },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const created = await rt.handlePoolAction("boss", {
			action: "create",
			name: "dp_pause",
			role: "worker",
			temporary: true,
			members: ["twp"],
		});
		expect(created.ok, created.message).toBe(true);

		const task = await rt.createTask("dp_pause", "Isolated pool task", "boss", undefined, { isolate: true });
		await rt.settlePending(5_000);
		const wt = rt.worktreeOf(task.taskId);
		expect(wt).toBeDefined();
		writeFileSync(join(wt!.path, "app.ts"), "export const v = 3;\n", "utf8");
		const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		expect(poolBy(loadTeam(rt.paths), "dp_pause")?.autoReleasePending).toBe(true);

		// Keep one unrelated worker active so `pauseWork` genuinely pauses the team.
		let releaseHold: (() => void) | undefined;
		rt.pool.runTask = async (member, _prompt, _timeoutMs, signal) => {
			if (member !== "w_hold") return { status: "done", text: "done" };
			await new Promise<void>((resolve) => {
				releaseHold = resolve;
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "done", text: "done" };
		};
		const holdTask = await rt.createTask("w_hold", "Keep team active for pause", "boss", undefined, { readOnly: true });
		const paused = await rt.pauseWork("maintenance window");
		expect(paused.ok, paused.message).toBe(true);
		expect(rt.isPaused).toBe(true);

		const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
		expect(dropped.ok, dropped.message).toBe(true);

		// While paused, dropping the worktree must NOT dissolve the temporary pool or fire its member.
		const pausedTeam = loadTeam(rt.paths);
		expect(poolBy(pausedTeam, "dp_pause")).toBeDefined();
		expect(pausedTeam.members.twp).toBeDefined();

		// After resuming, deferred temporary release sweeps dissolve the pending temporary pool cleanly.
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		releaseHold?.();
		const resumedTeam = loadTeam(rt.paths);
		expect(poolBy(resumedTeam, "dp_pause")).toBeUndefined();
		expect(resumedTeam.members.twp).toBeUndefined();
		await rt.settlePending(5_000);
		await rt.finishTask("boss", holdTask.taskId, { outcome: "done" });
	});
});
