import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { createDepartment } from "../../src/team/department.ts";
import { poolBy } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, mergeTeam, saveTeam } from "../../src/team/team.ts";
import { createPoolTool } from "../../src/tools/boss/pool.ts";
import { createMemberPoolTool } from "../../src/tools/member/pool.ts";
import { buildCapacityFooter } from "../../src/workflow/capacity.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

it("pool homogeneity & preflight validation: rejects managers/explorers, cross-role, cross-dept, name collisions, and temp mismatch without orphan hires", async () => {
	const dir = initGitRepo("steward-pool-validate-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "" },
		{ name: "e1", codename: "E1", role: "explorer", department: "" },
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "lead" });
	hireMembers(team, paths, [{ name: "dw1", codename: "DW1", role: "worker", department: "eng" }]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const poolTool = createPoolTool(() => rt);
	const exec = (params: Parameters<typeof poolTool.execute>[1]) =>
		poolTool.execute("p", params, undefined, undefined, {} as never);

	// 1) Cross-role rejected BEFORE hiring new member (zero orphan hires!)
	const crossRole = await exec({
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "r1"],
		hire: [{ name: "orphan1", codename: "Orphan1" }],
	});
	expect(crossRole.isError).toBe(true);
	expect(loadTeam(paths).members.orphan1).toBeUndefined();

	// 2) Explorer rejected
	const expErr = await exec({ action: "create", name: "exp-pool", role: "worker", members: ["e1"] });
	expect(expErr.isError).toBe(true);

	// 3) Manager rejected
	const mgrErr = await exec({ action: "create", name: "mgr-pool", role: "worker", members: ["lead"] });
	expect(mgrErr.isError).toBe(true);

	// 4) Cross-department member rejected
	const deptErr = await exec({ action: "create", name: "cross-pool", role: "worker", members: ["dw1"] });
	expect(deptErr.isError).toBe(true);

	// 5) Name colliding with department or member rejected
	const deptCollide = await exec({ action: "create", name: "eng", role: "worker", members: ["w1"] });
	expect(deptCollide.isError).toBe(true);
	const memberCollide = await exec({ action: "create", name: "w1", role: "worker", members: ["w1"] });
	expect(memberCollide.isError).toBe(true);

	// 6) Temporary pool refuses permanent member
	const tempMismatch = await exec({
		action: "create",
		name: "tmp-fixers",
		role: "worker",
		temporary: true,
		members: ["w1"],
		hire: [{ name: "orphan2", codename: "Orphan2" }],
	});
	expect(tempMismatch.isError).toBe(true);
	expect(loadTeam(paths).members.orphan2).toBeUndefined();

	// 7) Valid create with existing + newly hired member succeeds
	const ok = await exec({
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1"],
		hire: [{ name: "w2", codename: "W2" }],
	});
	expect(ok.isError).not.toBe(true);
	const after = loadTeam(paths);
	expect(poolBy(after, "fixers")?.members).toEqual(["w1", "w2"]);
	expect(after.members.w1?.pool).toBe("fixers");
	expect(after.members.w2?.pool).toBe("fixers");
});

it("pool shared FIFO queue, idle-claim scheduling, rework affinity, [Capacity] chip, and pool add auto-claim", async () => {
	const dir = initGitRepo("steward-pool-queue-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	const gates = new Map<string, () => void>();
	const startedOrder: Array<{ member: string; taskId?: string }> = [];
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		startedOrder.push({ member, taskId: activeRow?.taskId });
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(created.ok, created.message).toBe(true);

	// Dispatch 4 tasks to pool "fixers": first 2 claim w1 & w2 immediately, #3 & #4 enter waitingPool FIFO queue!
	const t1 = await rt.createTask("fixers", "Task 1", "boss", undefined, { isolate: true });
	const t2 = await rt.createTask("fixers", "Task 2", "boss", undefined, { isolate: true });
	const t3 = await rt.createTask("fixers", "Task 3", "boss", undefined, { isolate: true });
	const t4 = await rt.createTask("fixers", "Task 4", "boss", undefined, { isolate: true });

	expect(t1.waitingPool).toBeUndefined();
	expect(t2.waitingPool).toBeUndefined();
	expect(new Set([t1.target, t2.target])).toEqual(new Set(["w1", "w2"]));
	expect(t1.pool).toBe("fixers");
	expect(t2.pool).toBe("fixers");

	expect(t3.waitingPool).toBe(true);
	expect(t3.poolQueuePosition).toBe(1);
	expect(t4.waitingPool).toBe(true);
	expect(t4.poolQueuePosition).toBe(2);

	// Dissolve refused while queued unclaimed tasks exist
	const refuseDissolve = await rt.handlePoolAction("boss", { action: "dissolve", name: "fixers" });
	expect(refuseDissolve.ok).toBe(false);

	// [Capacity] shows compact pool chip `pool:fixers 2/2 (queued: 2)` without double-counting w1/w2 in `W`
	const cap = buildCapacityFooter({
		owner: "boss",
		team: loadTeam(paths),
		tasks: [...readTaskLedger(paths).values()].map((r) => ({
			taskId: r.taskId,
			target: r.target,
			assigner: r.assigner,
			state: r.state,
			pool: r.pool,
			waitingPool: r.waitingPool,
			createdAt: r.createdAt,
		})),
	});
	expect(cap).toContain("pool:fixers 2/2 (queued: 2)");
	expect(cap).toContain("W 0/1 (idle: w3)");

	// Wait for t2's isolated worktree setup + runTask entry before delivering & resolving its turn gate
	const t2Owner = t2.target;
	const startDeadline = Date.now() + 5_000;
	while (Date.now() < startDeadline && !gates.has(`${t2Owner}:${t2.taskId}`)) {
		await new Promise((r) => setTimeout(r, 20));
	}
	expect(gates.has(`${t2Owner}:${t2.taskId}`)).toBe(true);
	const del2 = await rt.handleMemberRpc(t2Owner, {
		kind: "deliver",
		requestId: "del-t2",
		generation: 1,
		taskId: t2.taskId,
		fields: { summary: "Task 2 done." },
		body: "## Summary\n\nTask 2 done.",
		expectedVersion: 1,
	});
	expect(del2.ok, del2.text).toBe(true);
	gates.get(`${t2Owner}:${t2.taskId}`)?.();
	// Wait briefly for turn-end finally cleanup + automatic pool drain (zero manual drain call!)
	const claimDeadline = Date.now() + 5_000;
	while (Date.now() < claimDeadline && readTaskLedger(paths).get(t3.taskId)?.waitingPool === true) {
		await new Promise((r) => setTimeout(r, 20));
	}

	const ledgerAfterT2 = readTaskLedger(paths);
	expect(ledgerAfterT2.get(t3.taskId)?.waitingPool).toBeUndefined();
	expect(ledgerAfterT2.get(t3.taskId)?.target).toBe(t2Owner);
	expect(ledgerAfterT2.get(t4.taskId)?.waitingPool).toBe(true);

	// Adding idle w3 to pool "fixers" immediately auto-claims t4 onto w3!
	const addRes = await rt.handlePoolAction("boss", { action: "add", name: "fixers", members: ["w3"] });
	expect(addRes.ok, addRes.message).toBe(true);
	expect(readTaskLedger(paths).get(t4.taskId)?.waitingPool).toBeUndefined();
	expect(readTaskLedger(paths).get(t4.taskId)?.target).toBe("w3");

	// Rework affinity: reworking t2 sticks to t2Owner (never requeued back onto the pool!)
	const rw = await rt.reworkTask("boss", t2.taskId, "Tighten edge case on Task 2");
	expect(rw.ok, rw.message).toBe(true);
	if (rw.ok) expect(rw.target).toBe(t2Owner);
	expect(readTaskLedger(paths).get(t2.taskId)?.target).toBe(t2Owner);
	expect(readTaskLedger(paths).get(t2.taskId)?.waitingPool).toBeUndefined();

	// Release all gates for clean teardown
	for (const resolve of gates.values()) resolve();
});

it("temporary pool auto-dissolves once all tasks settle and tombstone prevents stale merge resurrection", async () => {
	const dir = initGitRepo("steward-pool-temp-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));

	const warnings: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "burst",
		role: "worker",
		temporary: true,
		hire: [{ name: "tw1", codename: "TW1" }],
	});
	expect(created.ok, created.message).toBe(true);
	const staleSnapshot = loadTeam(paths);
	expect(poolBy(staleSnapshot, "burst")?.temporary).toBe(true);

	const task = await rt.createTask("burst", "Quick read-only check", "boss", undefined, { readOnly: true });
	await rt.settlePending(5_000);
	const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
	expect(fin.ok, fin.message).toBe(true);

	const after = loadTeam(paths);
	expect(poolBy(after, "burst")).toBeUndefined();
	expect(after.dissolvedPools?.burst).toBeGreaterThan(0);
	expect(after.members.tw1).toBeUndefined();

	// Union-merging a stale snapshot that still had `burst` must NOT resurrect it!
	const merged = mergeTeam(staleSnapshot, after);
	expect(poolBy(merged, "burst")).toBeUndefined();
});

it("sitting department manager manages department-scoped pool via member RPC with strict tier isolation", async () => {
	const dir = initGitRepo("steward-pool-mgr-rpc-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
		{ name: "boss-w1", codename: "BW1", role: "worker", department: "" },
	]);
	createDepartment(team, paths, { name: "backend", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "be1", codename: "BE1", role: "worker", department: "backend" },
		{ name: "be2", codename: "BE2", role: "worker", department: "backend" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	// Boss creates a boss-tier pool
	await rt.handlePoolAction("boss", { action: "create", name: "boss-pool", role: "worker", members: ["boss-w1"] });

	const mgrPoolTool = createMemberPoolTool(
		1,
		() => true,
		(req) => rt.handleMemberRpc("lead", req),
	);

	// Manager cannot touch boss-tier pool
	const forbidden = await mgrPoolTool.execute(
		"mp1",
		{ action: "dissolve", name: "boss-pool" },
		undefined,
		undefined,
		{} as never,
	);
	expect(forbidden.isError).toBe(true);

	// Manager creates a department-scoped pool via member RPC
	const created = await mgrPoolTool.execute(
		"mp2",
		{ action: "create", name: "be-pool", role: "worker", members: ["be1", "be2"] },
		undefined,
		undefined,
		{} as never,
	);
	expect(created.isError).not.toBe(true);
	expect(poolBy(loadTeam(paths), "be-pool")?.department).toBe("backend");

	// Manager dispatches a task directly to "be-pool" via member_rpc delegate
	const dispatched = await rt.handleMemberRpc("lead", {
		kind: "delegate",
		requestId: "del-be-pool",
		generation: 1,
		target: "be-pool",
		task: "Inspect backend cache",
		readOnly: true,
	});
	expect(dispatched.ok, dispatched.text).toBe(true);
	expect(dispatched.details?.pool).toBe("be-pool");
});
