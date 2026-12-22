import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { poolBy } from "../../src/team/pool.ts";
import { loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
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
	return rt;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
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

describe("Temporary auto-release respects queued pool tasks", () => {
	it("defers temporary department dissolution while a temporary pool task is still waiting in the queue", async () => {
		const dir = freshGitRepo("pool-wait-dept");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "pq_mgr", codename: "PqMgr", role: "manager", department: "pq-squad", temporary: true, departmentTemporary: true },
			{ name: "pq_staff", codename: "PqStaff", role: "worker", department: "pq-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.handlePoolAction("pq_mgr", {
			action: "create",
			name: "tpq",
			role: "worker",
			members: ["pq_staff"],
		});
		expect(created.ok, created.message).toBe(true);
		expect(poolBy(loadTeam(rt.paths), "tpq")?.temporary).toBe(true);

		const gates = installGatedRunner(rt, new Set(["pq_staff"]));

		// Staff task t1 keeps the temporary pool member busy; t2 waits in the pool queue.
		const t1 = await rt.createTask("tpq", "Pool task 1", "pq_mgr", undefined, { readOnly: true });
		expect(t1.waitingPool).toBeUndefined();
		await waitFor(() => gates.has(`pq_staff:${t1.taskId}`));
		const t2 = await rt.createTask("tpq", "Pool task 2", "pq_mgr", undefined, {
			readOnly: true,
			dependsOn: [{ taskId: t1.taskId, condition: "accepted" }],
		});
		expect(t2.waitingPool).toBe(true);

		// Manager mission settles while t1 is still running: release is deferred on the open subordinate task.
		const mgrTask = await rt.createTask("pq_mgr", "Coordinate", "boss");
		await rt.settlePending(5_000);
		const mgrFin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(mgrFin.ok, mgrFin.message).toBe(true);
		expect(mgrFin.message).toContain("[temp hold]");

		// t1 settles while t2 is still a waitingPool task: the department, pool, and member must survive.
		gates.get(`pq_staff:${t1.taskId}`)?.();
		await rt.settlePending(5_000);
		const t1Fin = await rt.finishTask("boss", t1.taskId, { outcome: "done" });
		expect(t1Fin.ok, t1Fin.message).toBe(true);

		const mid = loadTeam(rt.paths);
		expect(departmentBy(mid, "pq-squad")).toBeDefined();
		expect(poolBy(mid, "tpq")).toBeDefined();
		expect(mid.members.pq_staff).toBeDefined();
		// The queued task was claimed onto the surviving member instead of becoming an orphan.
		await waitFor(() => gates.has(`pq_staff:${t2.taskId}`));
		expect(readTaskLedger(rt.paths).get(t2.taskId)?.target).toBe("pq_staff");

		// Finishing the last queued work releases the held temporary department and its member.
		gates.get(`pq_staff:${t2.taskId}`)?.();
		await rt.settlePending(5_000);
		const t2Fin = await rt.finishTask("boss", t2.taskId, { outcome: "done" });
		expect(t2Fin.ok, t2Fin.message).toBe(true);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "pq-squad")).toBeUndefined();
		expect(released.members.pq_staff).toBeUndefined();
	});

	it("does not auto-release a temporary worker inside a standing pool while a pool task is queued", async () => {
		const dir = freshGitRepo("pool-wait-member");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([{ name: "sp_tw", codename: "SpTw", role: "worker", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);
		const pool = await rt.handlePoolAction("boss", {
			action: "create",
			name: "sp",
			role: "worker",
			members: ["sp_tw"],
		});
		expect(pool.ok, pool.message).toBe(true);
		expect(poolBy(loadTeam(rt.paths), "sp")?.temporary).toBeUndefined();

		const gates = installGatedRunner(rt, new Set(["sp_tw"]));

		const t1 = await rt.createTask("sp", "Busy pool task", "boss", undefined, { readOnly: true });
		expect(t1.waitingPool).toBeUndefined();
		await waitFor(() => gates.has(`sp_tw:${t1.taskId}`));
		const t2 = await rt.createTask("sp", "Queued pool task", "boss", undefined, {
			readOnly: true,
			dependsOn: [{ taskId: t1.taskId, condition: "accepted" }],
		});
		expect(t2.waitingPool).toBe(true);

		gates.get(`sp_tw:${t1.taskId}`)?.();
		await rt.settlePending(5_000);
		const t1Fin = await rt.finishTask("boss", t1.taskId, { outcome: "done" });
		expect(t1Fin.ok, t1Fin.message).toBe(true);

		// The queued pool task keeps the temporary member on the roster and the pool claims it next.
		const mid = loadTeam(rt.paths);
		expect(mid.members.sp_tw).toBeDefined();
		expect(poolBy(mid, "sp")).toBeDefined();
		await waitFor(() => gates.has(`sp_tw:${t2.taskId}`));
		expect(readTaskLedger(rt.paths).get(t2.taskId)?.target).toBe("sp_tw");

		gates.get(`sp_tw:${t2.taskId}`)?.();
		await rt.settlePending(5_000);
		const t2Fin = await rt.finishTask("boss", t2.taskId, { outcome: "done" });
		expect(t2Fin.ok, t2Fin.message).toBe(true);
	});

	it("auto-releases a standalone temporary member when only a permanent peer holds a claimed task in their shared pool", async () => {
		const dir = freshGitRepo("pool-peer-claimed-member");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "perm_bob", codename: "Bob", role: "worker" },
			{ name: "temp_alice", codename: "Alice", role: "worker", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const pool = await rt.handlePoolAction("boss", {
			action: "create",
			name: "shared_sp",
			role: "worker",
			members: ["perm_bob", "temp_alice"],
		});
		expect(pool.ok, pool.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["perm_bob", "temp_alice"]));

		// Dispatch two tasks to the shared pool: both Bob and Alice claim one each (no unclaimed waitingPool tasks remain).
		const t1 = await rt.createTask("shared_sp", "Pool work 1", "boss", undefined, { readOnly: true });
		const t2 = await rt.createTask("shared_sp", "Pool work 2", "boss", undefined, { readOnly: true });
		await waitFor(() => gates.has(`perm_bob:${t1.taskId}`) || gates.has(`perm_bob:${t2.taskId}`));
		await waitFor(() => gates.has(`temp_alice:${t1.taskId}`) || gates.has(`temp_alice:${t2.taskId}`));

		const aliceTaskId = gates.has(`temp_alice:${t1.taskId}`) ? t1.taskId : t2.taskId;
		const bobTaskId = aliceTaskId === t1.taskId ? t2.taskId : t1.taskId;

		// Finish Alice's task while Bob still holds his claimed task in the same pool.
		gates.get(`temp_alice:${aliceTaskId}`)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(aliceTaskId)?.state !== "active");
		const aliceFin = await rt.finishTask("boss", aliceTaskId, { outcome: "done" });
		expect(aliceFin.ok, aliceFin.message).toBe(true);

		// Alice must auto-release immediately instead of leaking on the roster because of Bob's claimed task.
		const afterAlice = loadTeam(rt.paths);
		expect(afterAlice.members.temp_alice).toBeUndefined();
		expect(afterAlice.members.perm_bob).toBeDefined();

		// Clean up Bob's task.
		gates.get(`perm_bob:${bobTaskId}`)?.();
		await rt.settlePending(5_000);
		expect((await rt.finishTask("boss", bobTaskId, { outcome: "done" })).ok).toBe(true);
	});
});
