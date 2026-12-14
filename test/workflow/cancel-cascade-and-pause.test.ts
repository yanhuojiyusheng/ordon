import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistoryAll } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { deferred, initGitRepo, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

function buildNestedHierarchy(dir: string) {
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-cancel-cascade", deliverToBoss: () => {} });
	const paths = rt.paths;
	const nowIso = new Date().toISOString();
	const sf = (name: string) => join(paths.root, "members", name, "session.jsonl");
	saveTeam(paths, {
		version: 1,
		createdAt: nowIso,
		root: dir,
		departments: [
			{ name: "dev", manager: "dev-lead", members: ["dev-lead"] },
			{ name: "rel", parent: "dev", manager: "rel-lead", members: ["rel-lead", "w1", "w2"] },
		],
		members: {
			"dev-lead": { name: "dev-lead", codename: "Zhou", role: "manager", department: "dev", generation: 1, hiredAt: nowIso, sessionFile: sf("dev-lead") },
			"rel-lead": { name: "rel-lead", codename: "Min", role: "manager", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("rel-lead") },
			w1: { name: "w1", codename: "Yu", role: "worker", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("w1") },
			w2: { name: "w2", codename: "Ye", role: "worker", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("w2") },
		},
	});
	rt.reload();
	return { rt: rtOf(rt), paths };
}

function stubPool(rt: TestRuntime) {
	const started = new Map<string, ReturnType<typeof deferred<void>>>();
	const runLog: string[] = [];
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
		runLog.push(name);
		let gate = started.get(name);
		if (!gate) {
			gate = deferred<void>();
			started.set(name, gate);
		}
		gate.resolve();
		return await new Promise((resolve) => {
			const done = () => resolve({ status: "failed", text: "", error: "cancelled" });
			if (signal?.aborted) {
				done();
				return;
			}
			signal?.addEventListener("abort", done, { once: true });
		});
	};
	return {
		runLog,
		waitStarted: async (name: string) => {
			let gate = started.get(name);
			if (!gate) {
				gate = deferred<void>();
				started.set(name, gate);
			}
			await gate.promise;
		},
	};
}

it("cancel-cascade/paused-resume: cancelling a parent task while paused cascades to all descendants and resumeWork does not revive zombie subtasks", async () => {
	const dir = initGitRepo("steward-cancel-cascade-pause-");
	try {
		const { rt, paths } = buildNestedHierarchy(dir);
		const pool = stubPool(rt);
		try {
			const root = await rt.createTask("boss", "Ship release cleanly");
			const p1 = await rt.createTask("dev-lead", "Lead dev hardening", "boss", undefined, { parentTaskId: root.taskId });
			await pool.waitStarted("dev-lead");

			const c1 = await rt.createTask("rel-lead", "Lead reliability hardening", "dev-lead", undefined, { parentTaskId: p1.taskId });
			await pool.waitStarted("rel-lead");

			const g1 = await rt.createTask("w1", "Fix worker bug A", "rel-lead", undefined, { parentTaskId: c1.taskId });
			const g2 = await rt.createTask("w2", "Fix worker bug B", "rel-lead", undefined, { parentTaskId: c1.taskId });
			await Promise.all([pool.waitStarted("w1"), pool.waitStarted("w2")]);

			const paused = await rt.pauseWork("wrap up session");
			expect(paused.ok && paused.pausedTasks === 4, `expected 4 paused tasks, got ${JSON.stringify(paused)}`).toBe(true);

			// Cancel dev-lead's parent task while paused: rel-lead, w1, and w2 must all cascade-cancel automatically.
			const cancelled = await rt.finishTask("boss", p1.taskId, { outcome: "cancelled", summary: "stop remaining R3 work" });
			expect(cancelled.ok, `parent cancel should succeed: ${cancelled.message}`).toBe(true);
			if (cancelled.ok) {
				expect(new Set(cancelled.cascadedTaskIds)).toEqual(new Set([c1.taskId, g1.taskId, g2.taskId]));
			}

			// Only the boss root task remains on the open ledger; all 4 member tasks are gone.
			expect([...readTaskLedger(paths).keys()]).toEqual([root.taskId]);
			const historyCancelled = new Set(
				readTaskHistoryAll(paths)
					.filter((h) => h.outcome === "cancelled")
					.map((h) => h.taskId),
			);
			expect(historyCancelled.has(p1.taskId)).toBe(true);
			expect(historyCancelled.has(c1.taskId)).toBe(true);
			expect(historyCancelled.has(g1.taskId)).toBe(true);
			expect(historyCancelled.has(g2.taskId)).toBe(true);

			// Resume work: ZERO cancelled subtasks may revive!
			pool.runLog.length = 0;
			const resumed = await rt.resumeWork();
			expect(resumed.ok).toBe(true);
			expect(resumed.resumedTasks).toBe(0);
			expect(pool.runLog).toEqual([]);
			expect([...readTaskLedger(paths).keys()]).toEqual([root.taskId]);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancel-cascade/manager-subtree-and-batch: manager cancelling a sub-manager cascades to grandchildren, batch cancel deduplicates, and cascade:false opts out", async () => {
	const dir = initGitRepo("steward-cancel-cascade-mgr-");
	try {
		const { rt, paths } = buildNestedHierarchy(dir);
		const pool = stubPool(rt);
		try {
			const root = await rt.createTask("boss", "Top goal");
			const p1 = await rt.createTask("dev-lead", "Dev stream", "boss", undefined, { parentTaskId: root.taskId });
			await pool.waitStarted("dev-lead");
			const c1 = await rt.createTask("rel-lead", "Rel stream", "dev-lead", undefined, { parentTaskId: p1.taskId });
			await pool.waitStarted("rel-lead");
			const g1 = await rt.createTask("w1", "Leaf A", "rel-lead", undefined, { parentTaskId: c1.taskId });
			await pool.waitStarted("w1");

			// 1) dev-lead (manager) cancels rel-lead's task c1 -> must cascade to g1 even though g1 was assigned by rel-lead.
			const mgrCancel = await rt.finishTask("dev-lead", c1.taskId, { outcome: "cancelled", summary: "scope dropped" });
			expect(mgrCancel.ok, `manager cancel should cascade cleanly: ${mgrCancel.message}`).toBe(true);
			if (mgrCancel.ok) {
				expect(mgrCancel.cascadedTaskIds).toEqual([g1.taskId]);
			}
			expect(readTaskLedger(paths).has(c1.taskId) || readTaskLedger(paths).has(g1.taskId)).toBe(false);

			// 2) cascade: false cancels only the parent while keeping a child alive.
			const c2 = await rt.createTask("rel-lead", "Rel stream 2", "dev-lead", undefined, { parentTaskId: p1.taskId });
			const g2 = await rt.createTask("w2", "Leaf B", "rel-lead", undefined, { parentTaskId: c2.taskId });
			const nonCascade = await rt.finishTask("dev-lead", c2.taskId, { outcome: "cancelled", cascade: false });
			expect(nonCascade.ok).toBe(true);
			expect(readTaskLedger(paths).has(g2.taskId)).toBe(true);

			// 3) Batch finishTasks([p1, g2], { outcome: "cancelled" }) succeeds cleanly without double-cancel error.
			const batch = await rt.finishTasks("boss", [p1.taskId, g2.taskId], { outcome: "cancelled", summary: "batch stop" });
			expect(batch.ok && batch.failed === 0 && batch.succeeded === 2, `batch cancel should succeed: ${batch.message}`).toBe(true);
			expect([...readTaskLedger(paths).keys()]).toEqual([root.taskId]);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancel-cascade/fail-closed-history: unreadable task-history blocks cascading cancel before removing the parent", async () => {
	const dir = initGitRepo("steward-cancel-cascade-failclosed-");
	try {
		const { rt, paths } = buildNestedHierarchy(dir);
		stubPool(rt);
		try {
			const root = await rt.createTask("boss", "Top goal");
			const p1 = await rt.createTask("dev-lead", "Dev stream", "boss", undefined, { parentTaskId: root.taskId });
			const c1 = await rt.createTask("rel-lead", "Intermediate stream", "dev-lead", undefined, { parentTaskId: p1.taskId });
			const g1 = await rt.createTask("w1", "Grandchild stream", "rel-lead", undefined, { parentTaskId: c1.taskId });
			expect(Boolean(p1.taskId && c1.taskId && g1.taskId)).toBe(true);
			// Move c1 into task-history.jsonl while leaving g1 open, then corrupt task-history.jsonl so lookupParentId must read it and fail closed.
			const midCancel = await rt.finishTask("dev-lead", c1.taskId, { outcome: "cancelled", cascade: false });
			expect(midCancel.ok).toBe(true);
			rmSync(paths.taskHistory, { force: true });
			mkdirSync(paths.taskHistory, { recursive: true });
			const res = await rt.finishTask("boss", p1.taskId, { outcome: "cancelled" });
			expect(res.ok).toBe(false);
			expect(res.message).toContain("Cannot read task history");
			// Parent task must still be intact on the ledger!
			expect(readTaskLedger(paths).has(p1.taskId)).toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
