import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateNewPoolName } from "../../src/team/pool.ts";
import { departmentBy } from "../../src/team/department.ts";
import { loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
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
		sessionId: `sess-dissolve-pools-${Date.now().toString(36)}`,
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

describe("Department dissolution cleans up its pools", () => {
	it("temporary department auto-dissolve removes its pools and frees the pool name for reuse", async () => {
		const dir = freshGitRepo("dissolve-pools-temp-dept");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{
				name: "m1",
				codename: "Mina",
				role: "manager",
				department: "taskforce",
				temporary: true,
				departmentTemporary: true,
			},
			{
				name: "tw1",
				codename: "Toby",
				role: "worker",
				department: "taskforce",
				temporary: true,
				departmentTemporary: true,
			},
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.handlePoolAction("m1", {
			action: "create",
			name: "tpool",
			role: "worker",
			temporary: true,
			members: ["tw1"],
		});
		expect(created.ok, created.message).toBe(true);
		const before = loadTeam(rt.paths);
		expect(before.pools?.some((p) => p.name === "tpool" && p.department === "taskforce")).toBe(true);

		const mgrTask = await rt.createTask("m1", "Coordinate taskforce", "boss");
		await rt.settlePending(5_000);
		const fin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.message).toContain("[temp released]");

		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "taskforce")).toBeUndefined();
		expect(after.pools ?? [], "the dissolved temporary department must not leave orphan pools behind").toEqual([]);
		expect(after.dissolvedPools?.tpool, "the pool removal must be tombstoned against stale merges").toBeGreaterThan(0);
		expect(validateNewPoolName(after, "tpool").ok, "the pool name must be reusable").toBe(true);

		// pool list/create/dissolve work again for the same name (boss direct tier).
		const reuse = await rt.hire([{ name: "w_reuse", codename: "Reese", role: "worker", department: "" }]);
		expect(reuse.ok, reuse.message).toBe(true);
		const recreated = await rt.handlePoolAction("boss", {
			action: "create",
			name: "tpool",
			role: "worker",
			members: ["w_reuse"],
		});
		expect(recreated.ok, recreated.message).toBe(true);
		const listed = await rt.handlePoolAction("boss", { action: "list" });
		expect(listed.message).toContain("tpool");
		const dissolved = await rt.handlePoolAction("boss", { action: "dissolve", name: "tpool" });
		expect(dissolved.ok, dissolved.message).toBe(true);
	});

	it("dissolving an empty department removes its empty pool and keeps pool create/dissolve usable", async () => {
		const dir = freshGitRepo("dissolve-pools-empty-dept");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "m1", codename: "Mina", role: "manager", department: "ops" },
			{ name: "w1", codename: "Wren", role: "worker", department: "ops" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.handlePoolAction("m1", {
			action: "create",
			name: "opspool",
			role: "worker",
			members: ["w1"],
		});
		expect(created.ok, created.message).toBe(true);
		const removed = await rt.handlePoolAction("m1", { action: "remove", name: "opspool", members: ["w1"] });
		expect(removed.ok, removed.message).toBe(true);
		const moved = await rt.moveMembers("", ["m1", "w1"]);
		expect(moved.ok, moved.message).toBe(true);

		const dissolved = await rt.dissolveEmptyDepartment("ops");
		expect(dissolved.ok, dissolved.message).toBe(true);

		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "ops")).toBeUndefined();
		expect(after.pools ?? [], "the dissolved department's pool must be removed with it").toEqual([]);
		expect(after.members.w1?.pool, "no member may keep a dangling pool pointer").toBeUndefined();
		expect(after.members.m1?.pool, "no member may keep a dangling pool pointer").toBeUndefined();
		expect(validateNewPoolName(after, "opspool").ok, "the pool name must be reusable").toBe(true);

		const recreated = await rt.handlePoolAction("boss", {
			action: "create",
			name: "opspool",
			role: "worker",
			members: ["w1"],
		});
		expect(recreated.ok, recreated.message).toBe(true);
		const listed = await rt.handlePoolAction("boss", { action: "list" });
		expect(listed.message).toContain("opspool");
		const poolDissolved = await rt.handlePoolAction("boss", { action: "dissolve", name: "opspool" });
		expect(poolDissolved.ok, poolDissolved.message).toBe(true);
	});

	it("suspendDepartment cleans up its pools and clears dangling pool pointers on recall snapshots", async () => {
		const dir = freshGitRepo("dissolve-pools-suspend-dept");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "m1", codename: "Mina", role: "manager", department: "qa" },
			{ name: "w1", codename: "Wren", role: "worker", department: "qa" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.handlePoolAction("m1", {
			action: "create",
			name: "qapool",
			role: "worker",
			members: ["w1"],
		});
		expect(created.ok, created.message).toBe(true);

		const suspended = await rt.suspendDepartment("qa", "pause");
		expect(suspended.ok, suspended.message).toBe(true);

		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "qa")).toBeUndefined();
		expect(after.pools ?? [], "the suspended (dissolved) department's pools must be removed").toEqual([]);
		expect(
			(after.recalls ?? []).every((entry) => entry.member.pool === undefined),
			"recall snapshots must not keep a dangling pool pointer",
		).toBe(true);
		expect(validateNewPoolName(after, "qapool").ok, "the pool name must be reusable").toBe(true);

		const reuse = await rt.hire([{ name: "w_reuse", codename: "Reese", role: "worker", department: "" }]);
		expect(reuse.ok, reuse.message).toBe(true);
		const recreated = await rt.handlePoolAction("boss", {
			action: "create",
			name: "qapool",
			role: "worker",
			members: ["w_reuse"],
		});
		expect(recreated.ok, recreated.message).toBe(true);
		const listed = await rt.handlePoolAction("boss", { action: "list" });
		expect(listed.message).toContain("qapool");
		const dissolved = await rt.handlePoolAction("boss", { action: "dissolve", name: "qapool" });
		expect(dissolved.ok, dissolved.message).toBe(true);
	});

	it("suspending an empty department also removes its stale pool", async () => {
		const dir = freshGitRepo("dissolve-pools-suspend-empty");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "m1", codename: "Mina", role: "manager", department: "idle" },
			{ name: "w1", codename: "Wren", role: "worker", department: "idle" },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const created = await rt.handlePoolAction("m1", {
			action: "create",
			name: "idlepool",
			role: "worker",
			members: ["w1"],
		});
		expect(created.ok, created.message).toBe(true);
		const removed = await rt.handlePoolAction("m1", { action: "remove", name: "idlepool", members: ["w1"] });
		expect(removed.ok, removed.message).toBe(true);
		const moved = await rt.moveMembers("", ["m1", "w1"]);
		expect(moved.ok, moved.message).toBe(true);

		const suspended = await rt.suspendDepartment("idle", "empty");
		expect(suspended.ok, suspended.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "idle")).toBeUndefined();
		expect(after.pools ?? []).toEqual([]);
		expect(validateNewPoolName(after, "idlepool").ok).toBe(true);
	});
});
