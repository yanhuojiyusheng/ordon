
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { poolBy } from "../../src/team/pool.ts";
import { loadTeam } from "../../src/team/team.ts";
import { resolveSafeOrdonCacheDir } from "../../src/workflow/readonly.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(`temp-${tag}`, { branch: "master", files: { ".gitignore": ".ordon-tmp-owner.json\n.pi/\n", "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

function makeRuntime(dir: string): OrdonRuntime {
	const rt = new OrdonRuntime({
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
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async () => ({ status: "done", text: "done" });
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
function installGatedRunner(rt: OrdonRuntime, gatedMembers: ReadonlySet<string>): Map<string, () => void> {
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

	it("releases idle temporary members inside a standalone temporary pool individually and dissolves the pool once empty", async () => {
		const dir = freshGitRepo("temp-pool-per-member-release");
		const rt = makeRuntime(dir);
		const hired = await rt.hireWithExistingMoves(
			[
				{ name: "tp_a", codename: "Alpha", role: "worker", department: "", temporary: true },
				{ name: "tp_b", codename: "Beta", role: "worker", department: "", temporary: true },
			],
			[],
			undefined,
			undefined,
			[{ name: "repairs", role: "worker", temporary: true, hiredMembers: ["tp_a", "tp_b"], existingMembers: [] }],
		);
		expect(hired.ok, hired.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["tp_a", "tp_b"]));

		// Two independent workflows run concurrently on the same standalone temporary pool.
		const wf1 = await rt.createWf("boss", { target: "repairs", goal: "Fix issue 1", readOnly: true });
		const wf2 = await rt.createWf("boss", { target: "repairs", goal: "Fix issue 2", readOnly: true });
		expect(wf1.ok, wf1.message).toBe(true);
		expect(wf2.ok, wf2.message).toBe(true);
		await waitFor(() => [...gates.keys()].some((k) => k.startsWith("tp_a:")) && [...gates.keys()].some((k) => k.startsWith("tp_b:")));

		const aKey = [...gates.keys()].find((k) => k.startsWith("tp_a:"))!;
		const bKey = [...gates.keys()].find((k) => k.startsWith("tp_b:"))!;
		const aTaskId = aKey.slice("tp_a:".length);
		const bTaskId = bKey.slice("tp_b:".length);

		// Alpha delivers and finishes while Beta is still running its separate workflow on `repairs`.
		const aDeliver = await rt.handleMemberRpc("tp_a", {
			kind: "deliver",
			requestId: "req-tp-a-deliver",
			generation: 1,
			taskId: aTaskId,
			fields: { summary: "Issue 1 fixed" },
			body: "### Summary\nIssue 1 fixed",
			expectedVersion: 1,
		});
		expect(aDeliver.ok, aDeliver.text).toBe(true);
		gates.get(aKey)?.();

		// Alpha must auto-release immediately while Beta and the pool remain active.
		await waitFor(() => loadTeam(rt.paths).members.tp_a === undefined, 5_000);
		const midTeam = loadTeam(rt.paths);
		expect(midTeam.members.tp_a, "idle temporary pool member must release without waiting for busy peer").toBeUndefined();
		expect(midTeam.archived?.tp_a, "released temporary pool member must be archived").toBeGreaterThan(0);
		expect(midTeam.members.tp_b, "busy peer must stay seated").toBeDefined();
		expect(poolBy(midTeam, "repairs")?.members, "pool keeps only the remaining busy member").toEqual(["tp_b"]);

		// Once Beta also finishes, Beta auto-releases and the now-empty temporary pool auto-dissolves atomically.
		const bDeliver = await rt.handleMemberRpc("tp_b", {
			kind: "deliver",
			requestId: "req-tp-b-deliver",
			generation: 1,
			taskId: bTaskId,
			fields: { summary: "Issue 2 fixed" },
			body: "### Summary\nIssue 2 fixed",
			expectedVersion: 1,
		});
		expect(bDeliver.ok, bDeliver.text).toBe(true);
		gates.get(bKey)?.();

		await waitFor(() => poolBy(loadTeam(rt.paths), "repairs") === undefined, 5_000);
		const finalTeam = loadTeam(rt.paths);
		expect(finalTeam.members.tp_b).toBeUndefined();
		expect(finalTeam.archived?.tp_b).toBeGreaterThan(0);
		expect(poolBy(finalTeam, "repairs"), "empty temporary pool must auto-dissolve").toBeUndefined();
	});

	it("claims a queued temporary-pool task before releasing an idle temporary member, then releases per member and dissolves when empty", async () => {
		const dir = freshGitRepo("temp-pool-queue-then-release");
		const rt = makeRuntime(dir);
		const hired = await rt.hireWithExistingMoves(
			[
				{ name: "qp_a", codename: "QAlpha", role: "worker", department: "", temporary: true },
				{ name: "qp_b", codename: "QBeta", role: "worker", department: "", temporary: true },
			],
			[],
			undefined,
			undefined,
			[{ name: "qburst", role: "worker", temporary: true, hiredMembers: ["qp_a", "qp_b"], existingMembers: [] }],
		);
		expect(hired.ok, hired.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["qp_a", "qp_b"]));
		const t1 = await rt.createTask("qburst", "Burst task 1", "boss", undefined, { readOnly: true });
		const t2 = await rt.createTask("qburst", "Burst task 2", "boss", undefined, { readOnly: true });
		await waitFor(() => [...gates.keys()].some((k) => k.startsWith("qp_a:")) && [...gates.keys()].some((k) => k.startsWith("qp_b:")));
		const t3 = await rt.createTask("qburst", "Burst task 3 (queued)", "boss", undefined, { readOnly: true });
		expect(t3.waitingPool).toBe(true);

		const aFirstKey = [...gates.keys()].find((k) => k.startsWith("qp_a:"))!;
		const bFirstKey = [...gates.keys()].find((k) => k.startsWith("qp_b:"))!;
		const aFirstTaskId = aFirstKey.slice("qp_a:".length);
		const bFirstTaskId = bFirstKey.slice("qp_b:".length);
		expect(new Set([aFirstTaskId, bFirstTaskId])).toEqual(new Set([t1.taskId, t2.taskId]));

		// Finish QAlpha's first task while t3 is queued: QAlpha must claim t3 instead of auto-releasing!
		gates.get(aFirstKey)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(aFirstTaskId)?.state !== "active");
		expect((await rt.finishTask("boss", aFirstTaskId, { outcome: "done" })).ok).toBe(true);
		await waitFor(() => gates.has(`qp_a:${t3.taskId}`), 5_000);
		expect(loadTeam(rt.paths).members.qp_a, "member must stay seated to claim queued pool task").toBeDefined();

		// Now finish QAlpha's second task (t3) with 0 queued tasks left while QBeta is still busy: QAlpha releases immediately.
		gates.get(`qp_a:${t3.taskId}`)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(t3.taskId)?.state !== "active");
		expect((await rt.finishTask("boss", t3.taskId, { outcome: "done" })).ok).toBe(true);
		expect(loadTeam(rt.paths).members.qp_a, "member releases once no queued pool tasks remain").toBeUndefined();
		expect(poolBy(loadTeam(rt.paths), "qburst")?.members).toEqual(["qp_b"]);

		// Finish QBeta's task -> QBeta releases and empty temporary pool auto-dissolves.
		gates.get(bFirstKey)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(bFirstTaskId)?.state !== "active");
		expect((await rt.finishTask("boss", bFirstTaskId, { outcome: "done" })).ok).toBe(true);
		expect(loadTeam(rt.paths).members.qp_b).toBeUndefined();
		expect(poolBy(loadTeam(rt.paths), "qburst")).toBeUndefined();
	});

	it("auto-dissolves a standalone temporary pool when its last member is removed via pool remove or fire", async () => {
		const dir = freshGitRepo("temp-pool-empty-dissolve");
		const rt = makeRuntime(dir);
		const hired = await rt.hireWithExistingMoves(
			[
				{ name: "rm_t1", codename: "RmOne", role: "worker", department: "", temporary: true },
				{ name: "rm_t2", codename: "RmTwo", role: "worker", department: "", temporary: true },
			],
			[],
			undefined,
			undefined,
			[
				{ name: "temp_rm", role: "worker", temporary: true, hiredMembers: ["rm_t1"], existingMembers: [] },
				{ name: "temp_fire", role: "worker", temporary: true, hiredMembers: ["rm_t2"], existingMembers: [] },
			],
		);
		expect(hired.ok, hired.message).toBe(true);

		const removed = await rt.handlePoolAction("boss", { action: "remove", name: "temp_rm", members: ["rm_t1"] });
		expect(removed.ok, removed.message).toBe(true);
		expect(removed.message).toContain("auto-dissolved");
		expect(poolBy(loadTeam(rt.paths), "temp_rm"), "removing last member of temp pool must dissolve it").toBeUndefined();
		expect(loadTeam(rt.paths).members.rm_t1, "pool remove keeps the member as a direct individual").toBeDefined();

		const fired = await rt.fire(["rm_t2"]);
		expect(fired.ok, fired.message).toBe(true);
		expect(poolBy(loadTeam(rt.paths), "temp_fire"), "firing last member of temp pool must dissolve it").toBeUndefined();
	});

	it("releases idle members of an armed temporary pool on startup/reload while keeping a busy peer seated", async () => {
		const dir = freshGitRepo("temp-pool-reload-sweep");
		const rt1 = makeRuntime(dir);
		const hired = await rt1.hireWithExistingMoves(
			[
				{ name: "rl_idle1", codename: "IdleOne", role: "worker", department: "", temporary: true },
				{ name: "rl_idle2", codename: "IdleTwo", role: "worker", department: "", temporary: true },
				{ name: "rl_busy", codename: "BusyOne", role: "worker", department: "", temporary: true },
			],
			[],
			undefined,
			undefined,
			[
				{
					name: "armed_pool",
					role: "worker",
					temporary: true,
					hiredMembers: ["rl_idle1", "rl_idle2", "rl_busy"],
					existingMembers: [],
				},
			],
		);
		expect(hired.ok, hired.message).toBe(true);

		// Simulate an existing on-disk state from before reload: the pool is armed (`autoReleasePending: true`),
		// none of the individual members have `member.autoReleasePending`, and one peer still holds an open workflow/task.
		const gates1 = installGatedRunner(rt1, new Set(["rl_idle1", "rl_idle2", "rl_busy"]));
		const wf = await rt1.createWf("boss", { target: "armed_pool", goal: "Long running repair", readOnly: true });
		expect(wf.ok, wf.message).toBe(true);
		await waitFor(() => gates1.size === 1, 5_000);
		const busyMember = [...gates1.keys()][0]!.split(":")[0]!;
		const idleMembers = ["rl_idle1", "rl_idle2", "rl_busy"].filter((m) => m !== busyMember);

		const teamPath = rt1.paths.team;
		const rawTeam = JSON.parse(readFileSync(teamPath, "utf8")) as {
			pools?: Array<{ name: string; autoReleasePending?: boolean }>;
		};
		const rawPool = rawTeam.pools?.find((p) => p.name === "armed_pool");
		expect(rawPool).toBeDefined();
		rawPool!.autoReleasePending = true;
		writeFileSync(teamPath, `${JSON.stringify(rawTeam, null, 2)}\n`, "utf8");

		// Stop the old runtime and start a fresh runtime (equivalent to `/reload`).
		await rt1.stopAndWait();
		const rt2 = makeRuntime(dir);
		rt2.start();

		await waitFor(
			() => idleMembers.every((m) => loadTeam(rt2.paths).members[m] === undefined),
			5_000,
		);
		const afterReload = loadTeam(rt2.paths);
		for (const idle of idleMembers) {
			expect(afterReload.members[idle], `idle temporary pool member ${idle} must release on reload`).toBeUndefined();
			expect(afterReload.archived?.[idle], `released member ${idle} must be archived`).toBeGreaterThan(0);
		}
		expect(afterReload.members[busyMember], "busy peer must stay seated across reload").toBeDefined();
		expect(poolBy(afterReload, "armed_pool")?.members).toEqual([busyMember]);
	});

	it("avoids redundant Name(Name) formatting in temporary release notes when codename equals name", async () => {
		const { formatMemberRef } = await import("../../src/team/types.ts");
		expect(formatMemberRef("Mei", "Mei")).toBe("Mei");
		expect(formatMemberRef("Ada", "w1")).toBe("Ada(w1)");
		expect(formatMemberRef("", "w1")).toBe("w1");
	});

	it("keeps a temporary pool inside an active temporary department warm across multiple waves until the department dissolves", async () => {
		const dir = freshGitRepo("pool-temp-dept-waves");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "wave_mgr", codename: "WaveMgr", role: "manager", department: "wave-tf", temporary: true, departmentTemporary: true },
			{ name: "wave_exp", codename: "WaveExp", role: "explorer", department: "wave-tf", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const createdPool = await rt.handlePoolAction("wave_mgr", {
			action: "create",
			name: "probes",
			role: "explorer",
			members: ["wave_exp"],
		});
		expect(createdPool.ok, createdPool.message).toBe(true);
		expect(poolBy(loadTeam(rt.paths), "probes")?.temporary).toBe(true);

		// Keep the temporary manager's mission active across multiple waves of pool work.
		const gates = installGatedRunner(rt, new Set(["wave_mgr"]));
		const mgrWf = await rt.createWf("boss", { target: "wave-tf", goal: "Run two-wave audit" });
		expect(mgrWf.ok, mgrWf.message).toBe(true);
		const mgrTaskId = [...readTaskLedger(rt.paths).values()].find((r) => r.target === "wave_mgr")?.taskId;
		expect(mgrTaskId).toBeTruthy();
		await waitFor(() => gates.has(`wave_mgr:${mgrTaskId}`));

		// Wave 1 finishes completely (zero queued/active pool tasks remain): the pool & member must stay warm!
		const wave1 = await rt.createWf("wave_mgr", { target: "probes", goal: "Wave 1 probe", readOnly: true });
		expect(wave1.ok, wave1.message).toBe(true);
		await waitFor(() => ![...readTaskLedger(rt.paths).values()].some((r) => r.target === "wave_exp"));
		await rt.onPoolTaskSettled("probes");

		const afterWave1 = loadTeam(rt.paths);
		expect(poolBy(afterWave1, "probes"), "temp-dept pool must NOT auto-dissolve after wave 1").toBeDefined();
		expect(poolBy(afterWave1, "probes")?.autoReleasePending).toBeUndefined();
		expect(afterWave1.members.wave_exp, "temp-dept pool member must stay on roster for wave 2").toBeDefined();

		// Wave 2 dispatches cleanly to the same surviving pool without re-hiring.
		const wave2 = await rt.createWf("wave_mgr", { target: "probes", goal: "Wave 2 probe", readOnly: true });
		expect(wave2.ok, wave2.message).toBe(true);
		await waitFor(() => ![...readTaskLedger(rt.paths).values()].some((r) => r.target === "wave_exp"));
		expect(poolBy(loadTeam(rt.paths), "probes")).toBeDefined();

		// Once the temporary manager delivers, its workflow settles to awaiting_settlement; department + pool survive until Boss accepts via finish_wf.
		const mgrDeliver = await rt.handleMemberRpc("wave_mgr", {
			kind: "deliver",
			requestId: "req-wave-mgr-deliver",
			generation: loadTeam(rt.paths).members.wave_mgr?.generation ?? 1,
			taskId: mgrTaskId!,
			fields: { summary: "Two-wave audit complete" },
			body: "### Summary\nTwo-wave audit complete",
			expectedVersion: 1,
		});
		expect(mgrDeliver.ok, mgrDeliver.text).toBe(true);
		gates.get(`wave_mgr:${mgrTaskId}`)?.();
		await waitFor(() => rt.getWfText("boss", { wfId: mgrWf.wfId! }).includes("awaiting_settlement"));
		expect(departmentBy(loadTeam(rt.paths), "wave-tf")).toBeDefined();
		expect(poolBy(loadTeam(rt.paths), "probes")).toBeDefined();

		const fin = await rt.finishWf("boss", { wfId: mgrWf.wfId! });
		expect(fin.ok, fin.message).toBe(true);
		const afterDept = loadTeam(rt.paths);
		expect(departmentBy(afterDept, "wave-tf")).toBeUndefined();
		expect(poolBy(afterDept, "probes")).toBeUndefined();
		expect(afterDept.members.wave_exp).toBeUndefined();
	});

	it("aborts standalone temporary pool dissolution atomically if the pool receives concurrent work during stop", async () => {
		const dir = freshGitRepo("pool-atomic-dissolve-race");
		const rt = makeRuntime(dir);
		const hired = await rt.hireWithExistingMoves(
			[{ name: "race_exp", codename: "RaceExp", role: "explorer", department: "", temporary: true }],
			[],
			undefined,
			undefined,
			[{ name: "race_pool", role: "explorer", temporary: true, hiredMembers: ["race_exp"], existingMembers: [] }],
		);
		expect(hired.ok, hired.message).toBe(true);

		// Simulate a concurrent dispatch to `race_pool` landing right inside `pool.abort()` during auto-dissolve:
		// because pool record removal runs inside the same commitRosterChange transaction as member firing,
		// detecting the new queued pool task inside `beforeCommit` aborts the transaction cleanly so NEITHER
		// the pool record NOR its member is deleted, and the concurrent task is immediately drained and completed.
		let runCount = 0;
		let releaseSecondRun: (() => void) | undefined;
		rt.pool.runTask = async (member) => {
			if (member === "race_exp") {
				runCount += 1;
				if (runCount === 2) {
					await new Promise<void>((resolve) => {
						releaseSecondRun = resolve;
					});
				}
			}
			return { status: "done", text: "done" };
		};
		const origAbort = rt.pool.abort.bind(rt.pool);
		let tripped = false;
		let concurrentTaskId = "";
		rt.pool.abort = async (member: string) => {
			if (member === "race_exp" && !tripped) {
				tripped = true;
				const queued = await rt.createTask("race_pool", "Concurrent wave 2 probe", "boss", undefined, { readOnly: true });
				concurrentTaskId = queued.taskId;
			}
			await origAbort(member);
		};

		const w = await rt.createWf("boss", { target: "race_pool", goal: "Quick probe", readOnly: true });
		expect(w.ok, w.message).toBe(true);
		// Wait until the aborted dissolve drains the concurrent task onto the surviving pool member.
		await waitFor(() => tripped && Boolean(concurrentTaskId) && releaseSecondRun !== undefined, 5_000);

		const midTeam = loadTeam(rt.paths);
		expect(poolBy(midTeam, "race_pool"), "aborted atomic dissolve must NOT delete the pool record").toBeDefined();
		expect(midTeam.members.race_exp, "aborted atomic dissolve must NOT orphan or fire the member").toBeDefined();
		expect(readTaskLedger(rt.paths).get(concurrentTaskId)?.target).toBe("race_exp");

		// Finish the concurrent task -> now the standalone temporary pool dissolves and archives atomically.
		releaseSecondRun?.();
		await waitFor(() => !poolBy(loadTeam(rt.paths), "race_pool"), 5_000);
		const finalTeam = loadTeam(rt.paths);
		expect(poolBy(finalTeam, "race_pool")).toBeUndefined();
		expect(finalTeam.members.race_exp).toBeUndefined();
		expect(finalTeam.archived?.race_exp).toBeGreaterThan(0);
	});

	it("auto-dissolves a standalone temporary pool even when a member holds a personal scratch worktree without calling worktreeList inside state lock", async () => {
		const dir = freshGitRepo("pool-scratch-dissolve");
		const rt = makeRuntime(dir);
		const hired = await rt.hireWithExistingMoves(
			[{ name: "scratch_w", codename: "ScratchW", role: "worker", department: "", temporary: true }],
			[],
			undefined,
			undefined,
			[{ name: "scratch_pool", role: "worker", temporary: true, hiredMembers: ["scratch_w"], existingMembers: [] }],
		);
		expect(hired.ok, hired.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["scratch_w"]));
		// Dispatch a non-isolated write task to `scratch_pool` so `scratch_w` can create a personal scratch worktree while active.
		const task = await rt.createTask("scratch_pool", "Write task with scratch", "boss", undefined, { isolate: false });
		await waitFor(() => gates.has(`scratch_w:${task.taskId}`));

		const scratchRes = await rt.handleMemberRpc("scratch_w", {
			kind: "worktree",
			requestId: "req-scratch-create",
			generation: loadTeam(rt.paths).members.scratch_w?.generation ?? 1,
			action: "create",
			tag: "exp",
		});
		expect(scratchRes.ok, scratchRes.text).toBe(true);
		expect(rt.worktreeList().some((wt) => wt.owner === "scratch_w" && wt.kind === "scratch")).toBe(true);

		// Spy on host.worktreeList to verify it is NOT invoked inside the synchronous state-lock commit path (beforeCommit).
		const origList = rt.worktreeList.bind(rt);
		let listCallsDuringCommit = 0;
		let insideCommit = false;
		const roster = (rt as unknown as { roster: { commitRosterChange: (...args: unknown[]) => unknown } }).roster;
		const origCommit = roster.commitRosterChange.bind(roster);
		roster.commitRosterChange = (...args: unknown[]) => {
			insideCommit = true;
			try {
				return origCommit(...args);
			} finally {
				insideCommit = false;
			}
		};
		rt.worktreeList = () => {
			if (insideCommit) listCallsDuringCommit += 1;
			return origList();
		};

		gates.get(`scratch_w:${task.taskId}`)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(task.taskId)?.state !== "active");
		const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);

		// Pool & member must auto-dissolve cleanly (scratch worktree must NOT deadlock dissolution),
		// and `worktreeList()` must never run inside `commitRosterChange`'s state lock.
		const after = loadTeam(rt.paths);
		expect(poolBy(after, "scratch_pool")).toBeUndefined();
		expect(after.members.scratch_w).toBeUndefined();
		expect(listCallsDuringCommit).toBe(0);
	});

	it("keeps a temporary pool member alive while a live workflow has a waiting node targeting pool:<name>", async () => {
		const dir = freshGitRepo("temp-member-waiting-pool-wf");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "lead_w", codename: "LeadW", role: "worker" },
			{ name: "temp_rev", codename: "TempRev", role: "reviewer", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const pool = await rt.handlePoolAction("boss", {
			action: "create",
			name: "qa_pool",
			role: "reviewer",
			members: ["temp_rev"],
		});
		expect(pool.ok, pool.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["lead_w", "temp_rev"]));

		// Start a 2-step workflow where step1 (lead_w) runs first and step2 (waiting) targets `pool:qa_pool`.
		const wf = await rt.createWf("boss", {
			nodes: {
				build: { target: "lead_w", goal: "Build change", readOnly: true },
				verify: { target: "pool:qa_pool", goal: "Verify change", readOnly: true },
			},
			edges: ["build -> verify"],
		});
		expect(wf.ok, wf.message).toBe(true);
		await waitFor(() => [...gates.keys()].some((k) => k.startsWith("lead_w:")));

		// Meanwhile, finish a separate ad-hoc task for temp_rev: auto-release MUST see the waiting `pool:qa_pool` node
		// in the live workflow and keep temp_rev on the roster until the workflow completes.
		const sideTask = await rt.createTask("temp_rev", "Ad-hoc side check", "boss", undefined, { readOnly: true });
		await waitFor(() => gates.has(`temp_rev:${sideTask.taskId}`));
		gates.get(`temp_rev:${sideTask.taskId}`)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(sideTask.taskId)?.state !== "active");
		const sideFin = await rt.finishTask("boss", sideTask.taskId, { outcome: "done" });
		expect(sideFin.ok, sideFin.message).toBe(true);

		expect(
			loadTeam(rt.paths).members.temp_rev,
			"temp member in pool referenced by waiting workflow node `pool:qa_pool` must NOT auto-release early",
		).toBeDefined();

		// Cancel the live workflow so runtime stops cleanly.
		await rt.finishWf("boss", { wfId: wf.wfId!, outcome: "cancelled" });
	});

	it("auto-reclaims a temporary member's team-scoped sandbox-cache on release without touching another team's cache", async () => {
		const dir = freshGitRepo("temp-member-reclaim-sandbox-cache");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "temp_cache_w", codename: "TempCache", role: "reviewer", temporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		// Populate sandbox-cache for both the active team (`default`) and a sibling team (`perf`) with the same member name.
		const ownCache = resolveSafeOrdonCacheDir(dir, "temp_cache_w", rt.paths.teamName)!;
		const otherTeamCache = resolveSafeOrdonCacheDir(dir, "temp_cache_w", "perf")!;
		mkdirSync(join(ownCache, "cargo-target"), { recursive: true });
		writeFileSync(join(ownCache, "cargo-target", "artifact.bin"), "heavy-cache");
		mkdirSync(join(otherTeamCache, "cargo-target"), { recursive: true });
		writeFileSync(join(otherTeamCache, "cargo-target", "artifact.bin"), "other-team-cache");

		const gates = installGatedRunner(rt, new Set(["temp_cache_w"]));
		const task = await rt.createTask("temp_cache_w", "Quick audit", "boss", undefined, { readOnly: true });
		await waitFor(() => gates.has(`temp_cache_w:${task.taskId}`));
		gates.get(`temp_cache_w:${task.taskId}`)?.();
		await waitFor(() => readTaskLedger(rt.paths).get(task.taskId)?.state !== "active");

		const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(loadTeam(rt.paths).members.temp_cache_w).toBeUndefined();

		// Released member's cache under `default` is detached immediately; sibling team `perf` keeps its cache intact.
		expect(existsSync(ownCache)).toBe(false);
		expect(readFileSync(join(otherTeamCache, "cargo-target", "artifact.bin"), "utf8")).toBe("other-team-cache");
		await new Promise((r) => setTimeout(r, 40));
	});
});

describe("Temporary auto-release reports queued bg_tasks as active", () => {
	it("defers standalone temporary member release with active bg_task wording while its bg_task is queued", async () => {
		const dir = freshGitRepo("member-queued-bg-wording");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([{ name: "q_temp", codename: "QTemp", role: "worker", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);

		// Hold the only GateQueue slot so the member's bg_task stays queued (not running).
		rt.gateQueue.updateConfig({ maxConcurrency: 1 });
		const hold = rt.gateQueue.tryAcquireImmediate("test:hold");
		expect(hold).toBeDefined();
		try {
			const gates = installGatedRunner(rt, new Set(["q_temp"]));
			const task = await rt.createTask("q_temp", "Quick check", "boss", undefined, { readOnly: true });
			await waitFor(() => gates.has(`q_temp:${task.taskId}`));

			const gen = loadTeam(rt.paths).members.q_temp?.generation ?? 1;
			const bg = rt.runBgTask("q_temp", { action: "start", command: "echo queued-bg", label: "queued-bg" }, gen);
			expect(bg.ok, bg.text).toBe(true);
			expect(bg.task?.status).toBe("queued");

			gates.get(`q_temp:${task.taskId}`)?.();
			await rt.settlePending(5_000);
			const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
			expect(fin.ok, fin.message).toBe(true);
			expect(fin.message).toContain("still has active bg_task(s); auto-release deferred until they finish.");
			expect(fin.message).not.toContain("running bg_task");
			expect(loadTeam(rt.paths).members.q_temp).toBeDefined();

			// Releasing the gate lets the queued bg_task finish, which retries and completes the deferred release.
			hold?.release();
			await waitFor(() => rt.bgTasks.allTasks().some((t) => t.id === bg.task?.id && t.status === "passed"));
			await waitFor(() => loadTeam(rt.paths).members.q_temp === undefined);
		} finally {
			hold?.release();
		}
	});

	it("defers temporary department dissolution with active bg_task wording while a member's bg_task is queued", async () => {
		const dir = freshGitRepo("dept-queued-bg-wording");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "dq_mgr", codename: "DqMgr", role: "manager", department: "dq-squad", temporary: true, departmentTemporary: true },
			{ name: "dq_staff", codename: "DqStaff", role: "worker", department: "dq-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		rt.gateQueue.updateConfig({ maxConcurrency: 1 });
		const hold = rt.gateQueue.tryAcquireImmediate("test:hold");
		expect(hold).toBeDefined();
		try {
			const gates = installGatedRunner(rt, new Set(["dq_mgr"]));
			const mgrTask = await rt.createTask("dq_mgr", "Coordinate", "boss", undefined, { readOnly: true });
			await waitFor(() => gates.has(`dq_mgr:${mgrTask.taskId}`));

			const gen = loadTeam(rt.paths).members.dq_mgr?.generation ?? 1;
			const bg = rt.runBgTask("dq_mgr", { action: "start", command: "echo queued-bg", label: "queued-bg" }, gen);
			expect(bg.ok, bg.text).toBe(true);
			expect(bg.task?.status).toBe("queued");

			gates.get(`dq_mgr:${mgrTask.taskId}`)?.();
			await rt.settlePending(5_000);
			const fin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
			expect(fin.ok, fin.message).toBe(true);
			expect(fin.message).toContain(
				'Temporary department "dq-squad" still has active bg_task(s) (DqMgr(dq_mgr)); auto-dissolve deferred until they finish.',
			);
			expect(fin.message).not.toContain("running bg_task");
			expect(departmentBy(loadTeam(rt.paths), "dq-squad")).toBeDefined();

			hold?.release();
			await waitFor(() => rt.bgTasks.allTasks().some((t) => t.id === bg.task?.id && t.status === "passed"));
			await waitFor(() => departmentBy(loadTeam(rt.paths), "dq-squad") === undefined);
			expect(loadTeam(rt.paths).members.dq_mgr).toBeUndefined();
			expect(loadTeam(rt.paths).members.dq_staff).toBeUndefined();
		} finally {
			hold?.release();
		}
	});
});
