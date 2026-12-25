/**
 * Regression for Rhea R1: `finish_wf({ wfId, outcome: "cancelled" })` must release temporary participants the same way
 * the `done` path and the auto-cancel path do. The cancel branch only swept deferred holds and participant pools, so a
 * standalone temporary member (or temporary department) that participated in the cancelled workflow stayed on the
 * roster forever: while the workflow was open, `autoReleaseTemporaryMemberForHost` returned early without recording an
 * `autoReleasePending` hold, and after cancellation nothing ever retried the release.
 *
 * Counter-case: a temporary member that is still referenced by another open workflow must NOT be released early.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { loadTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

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

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-cancel-temp-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n.pi/\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".gitignore", "app.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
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
	const rt = new StewardRuntime({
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
		expect(team.recalls ?? [], "temporary release must not leave a 30-min recall entry").toEqual([]);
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
		expect(team.recalls ?? []).toEqual([]);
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
		expect(heldTeam.recalls ?? []).toEqual([]);

		const cancelledSecond = await rt.finishWf("boss", { wfId: wf2, outcome: "cancelled" });
		expect(cancelledSecond.ok, cancelledSecond.message).toBe(true);
		const finalTeam = loadTeam(rt.paths);
		expect(finalTeam.members.r2, "once the last referencing workflow is cancelled, r2 releases").toBeUndefined();
		expect(finalTeam.archived?.r2).toBeGreaterThan(0);
		expect(finalTeam.recalls ?? []).toEqual([]);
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
		expect(team.recalls ?? [], "temporary release must not leave a 30-min recall entry").toEqual([]);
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
		expect(team.recalls ?? []).toEqual([]);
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
		expect(finalTeam.recalls ?? []).toEqual([]);
	});
});
