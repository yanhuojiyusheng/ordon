/**
 * Regression for Rhea R1: `finish_wf({ wfId, outcome: "cancelled" })` must release temporary participants the same way
 * the `done` path and the auto-cancel path do. The cancel branch only swept deferred holds and participant pools, so a
 * standalone temporary member (or temporary department) that participated in the cancelled workflow stayed on the
 * roster forever: while the workflow was open, `autoReleaseTemporaryMemberForHost` returned early without recording an
 * `autoReleasePending` hold, and after cancellation nothing ever retried the release.
 *
 * Counter-case: a temporary member that is still referenced by another open workflow must NOT be released early.
 */

import { describe, expect, it, vi } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { poolBy } from "../../src/team/pool.ts";
import { loadTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

const fsHook = vi.hoisted(() => ({
	/** When set, every `appendFileSync` targeting this exact path throws ENOSPC (simulates a failed history append). */
	failAppendsFor: null as string | null,
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const appendFileSync = ((target: Parameters<typeof real.appendFileSync>[0], ...rest: unknown[]) => {
		if (fsHook.failAppendsFor !== null && String(target) === fsHook.failAppendsFor) {
			const error = new Error("ENOSPC: no space left on device, write") as NodeJS.ErrnoException;
			error.code = "ENOSPC";
			throw error;
		}
		return (real.appendFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as typeof real.appendFileSync;
	const wrapped = { ...real, appendFileSync };
	return { ...wrapped, default: wrapped };
});

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(`cancel-temp-${tag}`, { branch: "master", files: { ".gitignore": ".ordon-tmp-owner.json\n.pi/\n", "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function makeRuntime(dir: string) {
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: `sess-cancel-temp-${Date.now().toString(36)}`,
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
	const running = new Set<string>();
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		running.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			const finish = (outcome: { status: "done" | "failed"; text: string }) => {
				running.delete(member);
				if (gates.get(member) === finish) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, finish);
			if (signal?.aborted) finish({ status: "failed", text: "aborted" });
			else signal?.addEventListener("abort", () => finish({ status: "failed", text: "aborted" }), { once: true });
		});
	};
	const waitRunning = (member: string) => waitFor(() => running.has(member), 10_000, `member ${member} running`);
	const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: DeliverableVerdict };
						},
					) => { ok: boolean; text?: string; version?: number };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary, ...(verdict ? { verdict } : {}) },
		});
		if (out.ok) {
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done({ status: "done", text: summary });
			}
		}
		return out;
	};
	return { rt, waitRunning, deliverAs };
}

describe("finish_wf(cancelled) releases temporary participants", () => {
	it("releases a standalone temporary reviewer participating in the cancelled workflow", async () => {
		const dir = freshGitRepo("standalone");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([{ name: "r1", codename: "Rhea1", role: "reviewer", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createWf("boss", { target: "r1", goal: "Review the authz module" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("r1");
		expect(readWorkflowLedger(rt.paths).workflows[wfId]?.status).toBe("running");

		const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		expect(readWorkflowLedger(rt.paths).workflows[wfId]).toBeUndefined();
		expect(readWorkflowHistory(rt.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");

		const team = loadTeam(rt.paths);
		expect(team.members.r1, "cancelling the workflow must auto-release the temporary participant").toBeUndefined();
		expect(team.archived?.r1, "the released temporary participant must be archived").toBeGreaterThan(0);
		expect(cancelled.message).toContain("[temp released]");
	});

	it("dissolves a temporary department whose manager led the cancelled workflow", async () => {
		const dir = freshGitRepo("dept");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "tm_lead", codename: "TempLead", role: "manager", department: "cancel-squad", temporary: true, departmentTemporary: true },
			{ name: "tm_staff", codename: "TempStaff", role: "reviewer", department: "cancel-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createWf("boss", { target: "tm_lead", goal: "Coordinate the temp audit" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("tm_lead");

		const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);

		const team = loadTeam(rt.paths);
		expect(departmentBy(team, "cancel-squad"), "the temporary department must auto-dissolve").toBeUndefined();
		expect(team.members.tm_lead).toBeUndefined();
		expect(team.members.tm_staff).toBeUndefined();
		expect(team.archived?.tm_lead).toBeGreaterThan(0);
	});

	it("does not release a temporary member still referenced by another open workflow", async () => {
		const dir = freshGitRepo("other-open-wf");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "r2", codename: "Rhea2", role: "reviewer", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const first = await rt.createWf("boss", { target: "r2", goal: "Review the first slice" });
		expect(first.ok, first.message).toBe(true);
		const wf1 = first.wfId!;
		await waitRunning("r2");

		// Second workflow still references r2 (node b targets r2, waiting behind a) and stays open.
		const second = await rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
				b: { target: "r2", goal: "Review a.ts" },
			},
			edges: ["a -> b"],
		});
		expect(second.ok, second.message).toBe(true);
		const wf2 = second.wfId!;
		await waitRunning("w1");

		const cancelledFirst = await rt.finishWf("boss", { wfId: wf1, outcome: "cancelled" });
		expect(cancelledFirst.ok, cancelledFirst.message).toBe(true);
		const heldTeam = loadTeam(rt.paths);
		expect(heldTeam.members.r2, "an open workflow still referencing r2 must keep it on the roster").toBeDefined();
		expect(heldTeam.archived?.r2).toBeUndefined();

		const cancelledSecond = await rt.finishWf("boss", { wfId: wf2, outcome: "cancelled" });
		expect(cancelledSecond.ok, cancelledSecond.message).toBe(true);
		const finalTeam = loadTeam(rt.paths);
		expect(finalTeam.members.r2, "once the last referencing workflow is cancelled, r2 releases").toBeUndefined();
		expect(finalTeam.archived?.r2).toBeGreaterThan(0);
	});
});

describe("archive-failure recovery still releases temporary participants", () => {
	it("resume reconciliation of a failed cancel archive releases the temporary reviewer", async () => {
		const dir = freshGitRepo("cancel-reconcile");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([{ name: "r1", codename: "Rhea1", role: "reviewer", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createWf("boss", { target: "r1", goal: "Review the authz module" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("r1");

		fsHook.failAppendsFor = rt.paths.workflowHistory;
		let cancelled;
		try {
			cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		} finally {
			fsHook.failAppendsFor = null;
		}
		expect(cancelled.ok, "a failed archive must not report success").toBe(false);
		expect(cancelled.results[0]?.message).toMatch(/archiving failed/i);
		expect(readWorkflowLedger(rt.paths).workflows[wfId]?.status).toBe("cancelled");
		expect(readWorkflowHistory(rt.paths).filter((r) => r.id === wfId)).toHaveLength(0);
		expect(loadTeam(rt.paths).members.r1, "the temp member must stay until the archive is reconciled").toBeDefined();

		rt.resumeTasks();
		await waitFor(() => loadTeam(rt.paths).members.r1 === undefined, 10_000, "temp reviewer released after reconcile");
		const team = loadTeam(rt.paths);
		expect(team.archived?.r1, "the reconciled release must archive the temporary member").toBeGreaterThan(0);
		expect(readWorkflowLedger(rt.paths).workflows[wfId], "the reconciled workflow row must be archived").toBeUndefined();
		expect(readWorkflowHistory(rt.paths).filter((r) => r.id === wfId)).toHaveLength(1);
	});

	it("retrying finish_wf(done) after a failed archive releases the temporary reviewer", async () => {
		const dir = freshGitRepo("done-retry");
		const { rt, waitRunning, deliverAs } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "r1", codename: "Rhea1", role: "reviewer", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createWf("boss", {
			nodes: {
				step: { target: "w1", goal: "Do the work", writeScope: ["app.ts"] },
				verify: { target: "r1", goal: "Review the work", readOnly: true },
			},
			edges: ["step -> verify"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("w1");
		const stepTask = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(deliverAs("w1", stepTask, "Work complete").ok).toBe(true);
		await waitRunning("r1");
		const verifyTask = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes.verify!.taskId!;
		expect(deliverAs("r1", verifyTask, "LGTM", "pass").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(rt.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting settlement",
		);

		fsHook.failAppendsFor = rt.paths.workflowHistory;
		let first;
		try {
			first = await rt.finishWf("boss", { wfId });
		} finally {
			fsHook.failAppendsFor = null;
		}
		expect(first.ok, "a failed archive must not report a settled workflow").toBe(false);
		expect(first.results[0]?.message).toMatch(/archiving failed/i);
		expect(readWorkflowLedger(rt.paths).workflows[wfId]?.status).toBe("completed");
		expect(readWorkflowHistory(rt.paths).filter((r) => r.id === wfId)).toHaveLength(0);
		expect(loadTeam(rt.paths).members.r1, "the failed archive must not have released the temp reviewer yet").toBeDefined();

		const retried = await rt.finishWf("boss", { wfId });
		expect(retried.ok, retried.message).toBe(true);
		expect(retried.results[0]?.message).toMatch(/already completed and is now archived/i);
		expect(retried.results[0]?.message).toContain("[temp released]");
		const team = loadTeam(rt.paths);
		expect(team.members.r1, "the terminal-leftover archive must release the temporary reviewer").toBeUndefined();
		expect(team.archived?.r1).toBeGreaterThan(0);
		expect(readWorkflowLedger(rt.paths).workflows[wfId]).toBeUndefined();
		expect(readWorkflowHistory(rt.paths).filter((r) => r.id === wfId)).toHaveLength(1);
	});

	it("reconcile close-out does not release a temporary reviewer still referenced by another open workflow", async () => {
		const dir = freshGitRepo("reconcile-other-open");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "r2", codename: "Rhea2", role: "reviewer", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const first = await rt.createWf("boss", { target: "r2", goal: "Review the first slice" });
		expect(first.ok, first.message).toBe(true);
		const wf1 = first.wfId!;
		await waitRunning("r2");

		const second = await rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Write app.ts", writeScope: ["app.ts"] },
				b: { target: "r2", goal: "Review app.ts" },
			},
			edges: ["a -> b"],
		});
		expect(second.ok, second.message).toBe(true);
		const wf2 = second.wfId!;
		await waitRunning("w1");

		fsHook.failAppendsFor = rt.paths.workflowHistory;
		let cancelledFirst;
		try {
			cancelledFirst = await rt.finishWf("boss", { wfId: wf1, outcome: "cancelled" });
		} finally {
			fsHook.failAppendsFor = null;
		}
		expect(cancelledFirst.ok).toBe(false);

		rt.resumeTasks();
		await waitFor(() => readWorkflowLedger(rt.paths).workflows[wf1] === undefined, 10_000, "wf1 archived by reconcile");
		// Give any (incorrect) release attempt time to settle before asserting the hold.
		await new Promise((resolve) => setTimeout(resolve, 100));
		const heldTeam = loadTeam(rt.paths);
		expect(heldTeam.members.r2, "an open workflow still referencing r2 must keep it on the roster").toBeDefined();
		expect(heldTeam.archived?.r2).toBeUndefined();

		const cancelledSecond = await rt.finishWf("boss", { wfId: wf2, outcome: "cancelled" });
		expect(cancelledSecond.ok, cancelledSecond.message).toBe(true);
		const finalTeam = loadTeam(rt.paths);
		expect(finalTeam.members.r2, "once the last referencing workflow is archived, r2 releases").toBeUndefined();
		expect(finalTeam.archived?.r2).toBeGreaterThan(0);
	});
});

describe("paused workflow closeout persists temporary holds for the resume sweep", () => {
	/** Keep one unrelated worker running so `pauseWork` genuinely pauses, then return the hold-task cleanup handle. */
	async function pauseWithHoldTask(rt: OrdonRuntime): Promise<{ holdTaskId: string; releaseHold: () => void }> {
		let releaseHold: (() => void) | undefined;
		const previousRunTask = rt.pool.runTask.bind(rt.pool);
		rt.pool.runTask = async (member, prompt, timeoutMs, signal) => {
			if (member !== "w_hold") return await previousRunTask(member, prompt, timeoutMs, signal);
			await new Promise<void>((resolve) => {
				releaseHold = resolve;
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "done", text: "done" };
		};
		const holdTask = await rt.createTask("w_hold", "Keep team active for pause", "boss", undefined, { readOnly: true });
		await waitFor(() => releaseHold !== undefined, 10_000, "hold task running");
		const paused = await rt.pauseWork("maintenance window");
		expect(paused.ok, paused.message).toBe(true);
		expect(rt.isPaused).toBe(true);
		return { holdTaskId: holdTask.taskId, releaseHold: () => releaseHold?.() };
	}

	it("keeps a standalone temporary participant on hold while paused and releases it on resume", async () => {
		const dir = freshGitRepo("paused-standalone");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "r1", codename: "Rhea1", role: "reviewer", temporary: true },
			{ name: "w_hold", codename: "Hold", role: "worker" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createWf("boss", { target: "r1", goal: "Review the authz module" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("r1");

		const { holdTaskId, releaseHold } = await pauseWithHoldTask(rt);
		const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		expect(cancelled.message).toContain("[temp hold]");
		// The workflow itself is archived, but the paused closeout must only persist the release hold.
		expect(readWorkflowLedger(rt.paths).workflows[wfId]).toBeUndefined();
		expect(readWorkflowHistory(rt.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");

		const pausedTeam = loadTeam(rt.paths);
		expect(pausedTeam.members.r1, "paused closeout must not release the temporary participant").toBeDefined();
		expect(pausedTeam.members.r1?.autoReleasePending, "paused closeout must persist the durable hold").toBe(true);
		expect(pausedTeam.archived?.r1).toBeUndefined();

		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		releaseHold();
		const releasedTeam = loadTeam(rt.paths);
		expect(releasedTeam.members.r1, "resume must release the held temporary participant").toBeUndefined();
		expect(releasedTeam.archived?.r1).toBeGreaterThan(0);
		await rt.settlePending(5_000);
		await rt.finishTask("boss", holdTaskId, { outcome: "done" });
	});

	it("keeps a temporary department on hold while paused and dissolves it on resume (done closeout)", async () => {
		const dir = freshGitRepo("paused-dept-done");
		const { rt, waitRunning, deliverAs } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "tm_lead", codename: "TempLead", role: "manager", department: "paused-squad", temporary: true, departmentTemporary: true },
			{ name: "tm_staff", codename: "TempStaff", role: "reviewer", department: "paused-squad", temporary: true, departmentTemporary: true },
			{ name: "w_hold", codename: "Hold", role: "worker" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createWf("boss", { target: "tm_lead", goal: "Coordinate the temp audit" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("tm_lead");
		const stepTask = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes[Object.keys(readWorkflowLedger(rt.paths).workflows[wfId]!.nodes)[0]!]!.taskId!;
		expect(deliverAs("tm_lead", stepTask, "Audit complete").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(rt.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting settlement",
		);

		const { holdTaskId, releaseHold } = await pauseWithHoldTask(rt);
		const finished = await rt.finishWf("boss", { wfId });
		expect(finished.ok, finished.message).toBe(true);
		expect(finished.message).toContain("[temp hold]");

		const pausedTeam = loadTeam(rt.paths);
		expect(departmentBy(pausedTeam, "paused-squad"), "paused closeout must not dissolve the temporary department").toBeDefined();
		expect(departmentBy(pausedTeam, "paused-squad")?.autoReleasePending, "paused closeout must persist the department hold").toBe(true);
		expect(pausedTeam.members.tm_lead?.autoReleasePending).toBe(true);
		expect(pausedTeam.members.tm_lead).toBeDefined();
		expect(pausedTeam.members.tm_staff).toBeDefined();
		expect(pausedTeam.archived?.tm_lead).toBeUndefined();

		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		releaseHold();
		const releasedTeam = loadTeam(rt.paths);
		expect(departmentBy(releasedTeam, "paused-squad"), "resume must dissolve the held temporary department").toBeUndefined();
		expect(releasedTeam.members.tm_lead).toBeUndefined();
		expect(releasedTeam.members.tm_staff).toBeUndefined();
		await rt.settlePending(5_000);
		await rt.finishTask("boss", holdTaskId, { outcome: "done" });
	});

	it("keeps a temporary pool on hold while a paused workflow closes and dissolves it on resume", async () => {
		const dir = freshGitRepo("paused-pool");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "w_prep", codename: "Prep", role: "worker" },
			{ name: "tpw", codename: "TempPooler", role: "reviewer", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const pool = await rt.handlePoolAction("boss", {
			action: "create",
			name: "paused_pool",
			role: "reviewer",
			temporary: true,
			members: ["tpw"],
		});
		expect(pool.ok, pool.message).toBe(true);

		// `review` targets the temporary pool but is still waiting behind the running `prep` step: no pool task exists yet,
		// so only the workflow closeout itself can persist the pool hold.
		const created = await rt.createWf("boss", {
			nodes: {
				prep: { target: "w_prep", goal: "Prepare the review input", readOnly: true },
				review: { target: "pool:paused_pool", goal: "Review the authz module", readOnly: true },
			},
			edges: ["prep -> review"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("w_prep");

		const paused = await rt.pauseWork("maintenance window");
		expect(paused.ok, paused.message).toBe(true);
		expect(rt.isPaused).toBe(true);

		const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);

		const pausedTeam = loadTeam(rt.paths);
		expect(poolBy(pausedTeam, "paused_pool"), "paused closeout must not dissolve the temporary pool").toBeDefined();
		expect(poolBy(pausedTeam, "paused_pool")?.autoReleasePending, "paused closeout must persist the pool hold").toBe(true);
		expect(pausedTeam.members.tpw).toBeDefined();
		expect(pausedTeam.archived?.tpw).toBeUndefined();

		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		const releasedTeam = loadTeam(rt.paths);
		expect(poolBy(releasedTeam, "paused_pool"), "resume must dissolve the held temporary pool").toBeUndefined();
		expect(releasedTeam.members.tpw).toBeUndefined();
		expect(releasedTeam.archived?.tpw).toBeGreaterThan(0);
	});

	it("control: an unpaused workflow closeout still dissolves a temporary pool immediately", async () => {
		const dir = freshGitRepo("active-pool");
		const { rt, waitRunning } = makeRuntime(dir);
		const seed = await rt.hire([{ name: "apw", codename: "ActivePooler", role: "reviewer", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);
		const pool = await rt.handlePoolAction("boss", {
			action: "create",
			name: "active_pool",
			role: "reviewer",
			temporary: true,
			members: ["apw"],
		});
		expect(pool.ok, pool.message).toBe(true);

		const created = await rt.createWf("boss", {
			nodes: { review: { target: "pool:active_pool", goal: "Review the authz module", readOnly: true } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitRunning("apw");

		const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		const team = loadTeam(rt.paths);
		expect(poolBy(team, "active_pool"), "unpaused closeout must still dissolve the temporary pool").toBeUndefined();
		expect(team.members.apw).toBeUndefined();
		expect(team.archived?.apw).toBeGreaterThan(0);
	});

	it("releases lingering member worktree holders on finish_wf(cancelled) and reclaims auto-closed scratch and stale integration snapshots", async () => {
		const { existsSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { createWorktree } = await import("../../src/workflow/worktree.ts");

		const dir = freshGitRepo("cancel-holder-and-orphans");
		const { rt, waitRunning, deliverAs } = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bo", role: "worker" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		// 1) Launch a write workflow on `w1`, bind `w2` as a lingering directory holder on `wf1`'s worktree, then cancel `wf1`.
		const releasedDirs: string[] = [];
		rt.pool.releaseMemberDir = async (member: string) => {
			releasedDirs.push(member);
		};
		const wf1Res = await rt.createWf("boss", { target: "w1", goal: "Edit app.ts", writeScope: ["app.ts"] });
		expect(wf1Res.ok, wf1Res.message).toBe(true);
		const wf1 = wf1Res.wfId!;
		await waitRunning("w1");
		const wf1Wt = rt.worktreeOf(wf1)!;
		expect(wf1Wt).toBeDefined();
		await rt.bindMemberWorktree("w2", wf1Wt);

		const cancel1 = await rt.finishWf("boss", { wfId: wf1, outcome: "cancelled" });
		expect(cancel1.ok, cancel1.message).toBe(true);
		expect(rt.worktreeOf(wf1)).toBeUndefined();
		expect(releasedDirs).toContain("w2");

		// 2) Auto-closed workflow step cleans up its `scratch-<taskId>-*` worktree, and workflow closeout reclaims >2h idle `snap-*`.
		const wf2Res = await rt.createWf("boss", {
			nodes: {
				s1: { target: "w1", goal: "Step 1" },
				s2: { target: "w2", goal: "Verify Step 1", readOnly: true },
			},
			edges: ["s1 -> s2"],
		});
		expect(wf2Res.ok, wf2Res.message).toBe(true);
		const wf2 = wf2Res.wfId!;
		await waitRunning("w1");
		const s1TaskId = readWorkflowLedger(rt.paths).workflows[wf2]!.nodes.s1!.taskId!;
		const scratchId = `scratch-${s1TaskId}-exp1`;
		const scratchRec = createWorktree({
			root: dir,
			taskId: scratchId,
			owner: "w1",
			ownerTaskId: s1TaskId,
			kind: "scratch",
			teamName: rt.paths.teamName,
		});
		expect(scratchRec.taskId).toBe(scratchId);
		expect(rt.worktreeOf(scratchId)).toBeDefined();

		// Seed a stale (>2h old) integration snapshot worktree record.
		const snapId = "snap-stale1234";
		const snapBaseRec = createWorktree({
			root: dir,
			taskId: snapId,
			owner: "boss",
			teamName: rt.paths.teamName,
		});
		expect(snapBaseRec.taskId).toBe(snapId);
		const snapIndexFile = join(rt.paths.root, "worktree-index", `${snapId}.json`);
		expect(existsSync(snapIndexFile)).toBe(true);
		const snapRec = rt.worktreeOf(snapId)!;
		writeFileSync(
			snapIndexFile,
			JSON.stringify({
				...snapRec,
				kind: "snapshot",
				createdAt: Date.now() - 3 * 3600_000,
				snapshotMeta: { mode: "squash", inputs: [{ id: "wf-old", commit: "0".repeat(40) }] },
			}),
			"utf8",
		);

		// Deliver s1 -> auto-closes s1 and immediately reclaims `scratchId`!
		const del1 = deliverAs("w1", s1TaskId, "Step 1 complete");
		expect(del1.ok, del1.text).toBe(true);
		await waitRunning("w2");
		expect(rt.worktreeOf(scratchId), "auto-closed step must reclaim its scratch-* worktree").toBeUndefined();

		// Deliver s2 with pass -> workflow reaches awaiting_settlement; finishWf closeout sweeps the >2h stale `snap-*`!
		const s2TaskId = readWorkflowLedger(rt.paths).workflows[wf2]!.nodes.s2!.taskId!;
		const del2 = deliverAs("w2", s2TaskId, "Verified", "pass");
		expect(del2.ok, del2.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(rt.paths).workflows[wf2]?.status === "awaiting_settlement",
			5_000,
			"wf2 awaiting settlement",
		);
		const fin2 = await rt.finishWf("boss", { wfId: wf2, outcome: "done" });
		expect(fin2.ok, fin2.message).toBe(true);
		expect(rt.worktreeOf(snapId)).toBeUndefined();
		expect(rt.opsCounters().snapshotsCleaned).toBeGreaterThanOrEqual(1);
	});
});
