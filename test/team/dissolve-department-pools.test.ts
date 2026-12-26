
import { describe, expect, it } from "vitest";
import { poolBy, validateNewPoolName } from "../../src/team/pool.ts";
import { departmentBy } from "../../src/team/department.ts";
import { loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, { branch: "master", files: { ".gitignore": ".steward-tmp-owner.json\n.pi/\n", "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`waitFor timed out waiting for: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Gate `runTask` turns for the given members so pool queue states are deterministic. */
function installGatedRunner(rt: StewardRuntime, gatedMembers: ReadonlySet<string>): Map<string, () => void> {
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		if (!gatedMembers.has(member)) return { status: "done", text: "done" };
		const activeRow = [...readTaskLedger(rt.paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			gates.set(key, resolve);
		});
		return { status: "done", text: "done" };
	};
	return gates;
}

/** Gate `runTask` turns, resolving when the turn is aborted so task cancellation settles promptly. */
function installAbortableGatedRunner(rt: StewardRuntime, gatedMembers: ReadonlySet<string>): Map<string, () => void> {
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member, _prompt, _timeout, signal) => {
		if (!gatedMembers.has(member)) return { status: "done", text: "done" };
		const activeRow = [...readTaskLedger(rt.paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			gates.set(key, resolve);
			if (signal) {
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
			}
		});
		return { status: "done", text: "done" };
	};
	return gates;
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

	it("dept dissolve refuses while one of its pools still has a queued unclaimed task", async () => {
		const dir = freshGitRepo("dissolve-pools-queued-dept");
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
		const gates = installGatedRunner(rt, new Set(["w1"]));
		const t1 = await rt.createTask("opspool", "Pool task 1", "m1", undefined, { readOnly: true });
		await waitFor(() => gates.has(`w1:${t1.taskId}`));
		const t2 = await rt.createTask("opspool", "Pool task 2", "m1", undefined, { readOnly: true });
		expect(t2.waitingPool, "the second pool task must wait in the pool queue").toBe(true);

		// Empty the department: firing w1 cancels its running task, while the queued pool row stays in the ledger.
		expect((await rt.fire(["w1"], "boss")).ok).toBe(true);
		expect((await rt.moveMembers("", ["m1"])).ok).toBe(true);

		const refused = await rt.dissolveEmptyDepartment("ops");
		expect(refused.ok, "dept dissolve must refuse while its pool has queued unclaimed tasks").toBe(false);
		expect(refused.message).toContain("queued unclaimed pool task");
		expect(refused.message).toContain("opspool");
		const mid = loadTeam(rt.paths);
		expect(departmentBy(mid, "ops")).toBeDefined();
		expect(poolBy(mid, "opspool")).toBeDefined();
		expect(readTaskLedger(rt.paths).get(t2.taskId)?.waitingPool).toBe(true);

		// Cancelling the queued task unblocks the dissolve.
		const cancelled = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		const dissolved = await rt.dissolveEmptyDepartment("ops");
		expect(dissolved.ok, dissolved.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "ops")).toBeUndefined();
		expect(poolBy(after, "opspool")).toBeUndefined();
	});

	it("suspendDepartment refuses while a pool in the department still has a queued unclaimed task", async () => {
		const dir = freshGitRepo("dissolve-pools-queued-suspend");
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
		const gates = installGatedRunner(rt, new Set(["w1"]));
		const t1 = await rt.createTask("opspool", "Pool task 1", "m1", undefined, { readOnly: true });
		await waitFor(() => gates.has(`w1:${t1.taskId}`));
		const t2 = await rt.createTask("opspool", "Pool task 2", "m1", undefined, { readOnly: true });
		expect(t2.waitingPool, "the second pool task must wait in the pool queue").toBe(true);

		const refused = await rt.suspendDepartment("ops", "pause");
		expect(refused.ok, "suspend must refuse while the department pool has queued unclaimed tasks").toBe(false);
		expect(refused.message).toContain("queued unclaimed pool task");
		expect(refused.message).toContain("opspool");
		const mid = loadTeam(rt.paths);
		expect(mid.members.m1).toBeDefined();
		expect(mid.members.w1).toBeDefined();
		expect(departmentBy(mid, "ops")).toBeDefined();
		expect(poolBy(mid, "opspool")).toBeDefined();

		const cancelled = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		const suspended = await rt.suspendDepartment("ops", "pause");
		expect(suspended.ok, suspended.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "ops")).toBeUndefined();
		expect(poolBy(after, "opspool")).toBeUndefined();
		expect(after.members.m1).toBeUndefined();
		expect(after.members.w1).toBeUndefined();
	});

	it("temporary department auto-dissolve waits for a queued unclaimed pool task to settle", async () => {
		const dir = freshGitRepo("dissolve-pools-queued-temp-dept");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "tm1", codename: "Tina", role: "manager", department: "taskforce", temporary: true, departmentTemporary: true },
			{ name: "tw1", codename: "Toby", role: "worker", department: "taskforce", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const created = await rt.handlePoolAction("tm1", {
			action: "create",
			name: "tfpool",
			role: "worker",
			temporary: true,
			members: ["tw1"],
		});
		expect(created.ok, created.message).toBe(true);
		const gates = installGatedRunner(rt, new Set(["tw1"]));
		const t1 = await rt.createTask("tfpool", "Temp pool task 1", "tm1", undefined, { readOnly: true });
		await waitFor(() => gates.has(`tw1:${t1.taskId}`));
		const t2 = await rt.createTask("tfpool", "Temp pool task 2", "tm1", undefined, { readOnly: true });
		expect(t2.waitingPool, "the second temp-pool task must wait in the pool queue").toBe(true);

		// Firing the temporary manager and the only pool member cancels the running task, leaving the queued row behind.
		expect((await rt.fire(["tm1"], "boss")).ok).toBe(true);
		expect((await rt.fire(["tw1"], "boss")).ok).toBe(true);
		// Let the scheduled departure sweeps run: the queued pool ticket must keep the empty temporary department alive.
		await new Promise((resolve) => setTimeout(resolve, 120));
		const mid = loadTeam(rt.paths);
		expect(departmentBy(mid, "taskforce"), "the queued pool task must keep the temporary department alive").toBeDefined();
		expect(poolBy(mid, "tfpool")).toBeDefined();
		expect(readTaskLedger(rt.paths).get(t2.taskId)?.waitingPool).toBe(true);

		// Cancelling the queued ticket must resolve the deferred release in the live session (no manual sweep or restart).
		const cancelled = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "taskforce") === undefined && poolBy(team, "tfpool") === undefined;
			},
			3_000,
			"held empty temporary department dissolved after its queued pool ticket was cancelled",
		);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "taskforce")).toBeUndefined();
		expect(poolBy(after, "tfpool")).toBeUndefined();
	});

	it("cancelling the queued pool task releases a temporary department held under its active manager", async () => {
		const dir = freshGitRepo("dissolve-pools-queued-active-manager");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "am", codename: "AmLead", role: "manager", department: "am-squad", temporary: true, departmentTemporary: true },
			{ name: "aw", codename: "AmStaff", role: "worker", department: "am-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const created = await rt.handlePoolAction("am", {
			action: "create",
			name: "ampool",
			role: "worker",
			temporary: true,
			members: ["aw"],
		});
		expect(created.ok, created.message).toBe(true);
		const gates = installAbortableGatedRunner(rt, new Set(["aw"]));
		const t1 = await rt.createTask("ampool", "Pool task 1", "am", undefined, { readOnly: true });
		await waitFor(() => gates.has(`aw:${t1.taskId}`));
		const t2 = await rt.createTask("ampool", "Pool task 2", "am", undefined, { readOnly: true });
		expect(t2.waitingPool, "the second pool task must wait in the pool queue").toBe(true);

		// Fire the only pool member: its running task is cancelled, the queued ticket stays and the pool becomes empty.
		expect((await rt.fire(["aw"], "boss")).ok).toBe(true);
		// The temporary manager now finishes their own mission: the queued pool ticket defers the dissolution.
		const mgrTask = await rt.createTask("am", "Coordinate the mission", "boss");
		await rt.settlePending(5_000);
		const fin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.message).toContain("[temp hold]");
		const held = loadTeam(rt.paths);
		expect(departmentBy(held, "am-squad")?.autoReleasePending, "the hold is recorded while the queued ticket waits").toBe(true);
		expect(held.members.am?.autoReleasePending).toBe(true);
		expect(readTaskLedger(rt.paths).get(t2.taskId)?.waitingPool).toBe(true);

		// Cancelling the queued ticket must release the held department in the live session (no manual sweep or restart).
		const cancelled = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "am-squad") === undefined && team.members.am === undefined;
			},
			3_000,
			"held temporary department under active manager dissolved after its queued pool ticket was cancelled",
		);
		const after = loadTeam(rt.paths);
		expect(poolBy(after, "ampool")).toBeUndefined();
		expect(after.members.am).toBeUndefined();
	});

	it("cancelling the queued pool task releases a manager-departure-marked temporary department", async () => {
		const dir = freshGitRepo("dissolve-pools-queued-vacant");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "dm", codename: "DmLead", role: "manager", department: "dm-squad", temporary: true, departmentTemporary: true },
			{ name: "dw", codename: "DmStaff", role: "worker", department: "dm-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const created = await rt.handlePoolAction("dm", {
			action: "create",
			name: "dmpool",
			role: "worker",
			temporary: true,
			members: ["dw"],
		});
		expect(created.ok, created.message).toBe(true);
		const gates = installAbortableGatedRunner(rt, new Set(["dw"]));
		const t1 = await rt.createTask("dmpool", "Pool task 1", "dm", undefined, { readOnly: true });
		await waitFor(() => gates.has(`dw:${t1.taskId}`));
		const t2 = await rt.createTask("dmpool", "Pool task 2", "dm", undefined, { readOnly: true });
		expect(t2.waitingPool, "the second pool task must wait in the pool queue").toBe(true);

		// The manager departs first: the remaining temporary staff carries the departure marker.
		expect((await rt.fire(["dm"], "boss")).ok).toBe(true);
		const vacant = loadTeam(rt.paths);
		expect(departmentBy(vacant, "dm-squad")?.manager).toBe("");
		expect(vacant.members.dw?.autoReleasePending).toBe(true);

		// Cancel the running staff task first: the queued pool ticket must still hold the department.
		const t1Cancelled = await rt.finishTask("boss", t1.taskId, { outcome: "cancelled" });
		expect(t1Cancelled.ok, t1Cancelled.message).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 120));
		const stillHeld = loadTeam(rt.paths);
		expect(departmentBy(stillHeld, "dm-squad"), "the queued pool ticket keeps the vacant temporary department alive").toBeDefined();
		expect(stillHeld.members.dw).toBeDefined();

		// Cancelling the queued ticket must release the vacant department and its marked staff in the live session.
		const t2Cancelled = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(t2Cancelled.ok, t2Cancelled.message).toBe(true);
		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "dm-squad") === undefined && team.members.dw === undefined;
			},
			3_000,
			"vacant temporary department and marked staff released after its queued pool ticket was cancelled",
		);
		const after = loadTeam(rt.paths);
		expect(poolBy(after, "dmpool")).toBeUndefined();
		expect(after.members.dw).toBeUndefined();
	});
});
