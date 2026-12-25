/**
 * Regression: terminal workflow state and its archive (`logs/workflow-history.jsonl` + dropping the live ledger row)
 * must be recoverable and idempotent.
 *
 * Previously the terminal status was written to `workflows.json`, then the history line was appended and the ledger
 * row removed in two separate transactions. A failed append (or a crash between the steps) left a completed/cancelled
 * row dangling in the live ledger with no history, and resuming only relaunched `run` nodes, never reconciling it; a
 * retry after a partial success could also append the same round to the history twice.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import type { GraphWorkflowHistoryRecord } from "../../src/workflow/graph-model.ts";
import {
	appendWorkflowHistory,
	mutateWorkflowLedger,
	ownWorkflow,
	readWorkflowHistory,
	readWorkflowLedger,
} from "../../src/workflow/graph-store.ts";
import { resumeRunningWorkflowGatesForHost } from "../../src/workflow/graph-engine.js";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

const fsHook = vi.hoisted(() => ({
	/** When set, every `appendFileSync` targeting this exact path throws ENOSPC (simulates a failed history append). */
	failAppendsFor: null as string | null,
	appendAttempts: 0,
}));

const lockHook = vi.hoisted(() => ({
	/** When true, the next `withStateLock` throws a ProjectBusyError once (simulates a contended state lock). */
	failNextStateLock: false,
	failures: 0,
}));

vi.mock("../../src/project/lock.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../src/project/lock.js")>();
	const withStateLock = ((...args: Parameters<typeof real.withStateLock>) => {
		if (lockHook.failNextStateLock) {
			lockHook.failNextStateLock = false;
			lockHook.failures += 1;
			throw new real.ProjectBusyError("state.sqlite");
		}
		return real.withStateLock(...args);
	}) as typeof real.withStateLock;
	return { ...real, withStateLock };
});

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const appendFileSync = ((target: Parameters<typeof real.appendFileSync>[0], ...rest: unknown[]) => {
		if (fsHook.failAppendsFor !== null && String(target) === fsHook.failAppendsFor) {
			fsHook.appendAttempts += 1;
			const error = new Error("ENOSPC: no space left on device, write") as NodeJS.ErrnoException;
			error.code = "ENOSPC";
			throw error;
		}
		return (real.appendFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as typeof real.appendFileSync;
	const wrapped = { ...real, appendFileSync };
	return { ...wrapped, default: wrapped };
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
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

function makeHarness(prefix: string) {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const running = new Set<string>();
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
	const warnings: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
		onWarning: (message) => warnings.push(message),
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

	const waitRunning = (member: string) => waitFor(() => running.has(member), 10_000, `member ${member} running`);
	const wfOf = (wfId: string) => ownWorkflow(readWorkflowLedger(paths), wfId);
	return { dir, paths, rt, deliverAs, waitRunning, wfOf, warnings };
}

/** A minimal valid archived history record for the given live workflow snapshot (used to stage a partial archive). */
function historyRecordOf(
	wf: NonNullable<ReturnType<ReturnType<typeof makeHarness>["wfOf"]>>,
	finishedAt: number,
): GraphWorkflowHistoryRecord {
	return {
		version: 3,
		id: wf.id,
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		round: wf.round,
		reworkCount: wf.reworkCount,
		contributors: [],
		status: "completed",
		nodeCount: wf.nodeOrder.length,
		edgeCount: wf.edges.length,
		createdAt: wf.createdAt,
		finishedAt,
		nodeSummary: [],
	};
}

describe("workflow terminal state / archive atomicity and startup reconciliation", () => {
	it("auto-complete: a failed history append keeps the completed row, and resume reconciles it exactly once", async () => {
		const h = makeHarness("steward-archive-auto-complete-");
		let wfId = "";
		let finishedAt = 0;
		fsHook.failAppendsFor = h.paths.workflowHistory;
		fsHook.appendAttempts = 0;
		try {
			const created = await h.rt.createWf("boss", { nodes: { check: { run: ["echo ok"] } } });
			expect(created.ok, created.message).toBe(true);
			wfId = created.wfId!;
			await waitFor(() => h.wfOf(wfId)?.status === "completed", 15_000, "workflow completed with failed archive");
			expect(fsHook.appendAttempts, "the history append must have been attempted").toBeGreaterThanOrEqual(1);
			expect(h.wfOf(wfId)?.status, "the completed ledger row must stay after a failed append").toBe("completed");
			expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId), "no history line may exist yet").toHaveLength(0);
			finishedAt = h.wfOf(wfId)!.updatedAt;
		} finally {
			fsHook.failAppendsFor = null;
		}

		// Resume/reconcile finishes the archive instead of relaunching anything.
		h.rt.resumeTasks();
		const archived = readWorkflowHistory(h.paths).filter((r) => r.id === wfId);
		expect(h.wfOf(wfId), "the terminal ledger row must be removed once archived").toBeUndefined();
		expect(archived, "reconcile must write exactly one history line").toHaveLength(1);
		expect(archived[0]!.status).toBe("completed");
		expect(archived[0]!.finishedAt, "the reconciled record keeps the original terminal timestamp").toBe(finishedAt);

		// A second resume must not append the same round again.
		h.rt.resumeTasks();
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId), "reconcile must not duplicate history").toHaveLength(1);
	});

	it("finish_wf done: a failed archive keeps the completed row and retrying finish_wf archives it without duplicating", async () => {
		const h = makeHarness("steward-archive-finish-done-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Clean step", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		const stepTask = h.wfOf(wfId)!.nodes.step!.taskId!;
		expect(h.deliverAs("w1", stepTask, "Done").ok).toBe(true);
		await waitFor(() => h.wfOf(wfId)?.status === "awaiting_settlement", 10_000, "awaiting_settlement");

		fsHook.failAppendsFor = h.paths.workflowHistory;
		fsHook.appendAttempts = 0;
		let failed;
		try {
			failed = await h.rt.finishWf("boss", { wfId });
		} finally {
			fsHook.failAppendsFor = null;
		}
		expect(failed.ok, "a failed archive must not be reported as a successful settlement").toBe(false);
		expect(failed.results[0]?.message).toMatch(/archiving failed/i);
		expect(h.wfOf(wfId)?.status, "the terminal row must stay in the ledger").toBe("completed");
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(0);

		// Retrying finish_wf reconciles the leftover terminal row instead of re-merging/re-dropping.
		const retried = await h.rt.finishWf("boss", { wfId });
		expect(retried.ok, retried.message).toBe(true);
		expect(retried.results[0]?.message).toMatch(/already completed and is now archived/i);
		expect(h.wfOf(wfId), "the archived row must be gone from the live ledger").toBeUndefined();
		const history = readWorkflowHistory(h.paths).filter((r) => r.id === wfId);
		expect(history).toHaveLength(1);
		expect(history[0]!.status).toBe("completed");

		// A further finish_wf is refused as already archived and adds no history.
		const again = await h.rt.finishWf("boss", { wfId });
		expect(again.ok).toBe(false);
		expect(again.results[0]?.message).toMatch(/already completed and archived/i);
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId), "no duplicate archive may be appended").toHaveLength(1);
	});

	it("a partial archive (history written, ledger row not deleted) is reconciled without duplicating the history line", async () => {
		const h = makeHarness("steward-archive-partial-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Clean step", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		const stepTask = h.wfOf(wfId)!.nodes.step!.taskId!;
		expect(h.deliverAs("w1", stepTask, "Done").ok).toBe(true);
		await waitFor(() => h.wfOf(wfId)?.status === "awaiting_settlement", 10_000, "awaiting_settlement");
		// Drop the worktree first (as finish_wf done would before writing the terminal status).
		const dropped = await h.rt.settleWorktree(wfId, "drop", { force: true });
		expect(dropped.ok, dropped.ok ? "" : dropped.message).toBe(true);

		const terminalAt = Date.now();
		const snapshot = mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wfId);
			if (!live) return undefined;
			live.status = "completed";
			live.updatedAt = terminalAt;
			const snap = structuredClone(live);
			markDirty();
			return snap;
		});
		expect(snapshot).toBeTruthy();
		// Simulate the crash right after the history append and before the ledger delete.
		appendWorkflowHistory(h.paths, historyRecordOf(snapshot!, terminalAt));
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(1);

		h.rt.resumeTasks();
		expect(h.wfOf(wfId), "reconcile must finish deleting the archived row").toBeUndefined();
		expect(
			readWorkflowHistory(h.paths).filter((r) => r.id === wfId),
			"reconcile must not append a second line for an already-recorded round",
		).toHaveLength(1);
		h.rt.resumeTasks();
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(1);
	});

	it("finish_wf cancelled: a failed archive keeps the cancelled row and resume reconciles it with the original reason", async () => {
		const h = makeHarness("steward-archive-cancel-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Cancel me", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");

		fsHook.failAppendsFor = h.paths.workflowHistory;
		let failed;
		try {
			failed = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
		} finally {
			fsHook.failAppendsFor = null;
		}
		expect(failed.ok, "a failed archive must not be reported as a successful cancel").toBe(false);
		expect(failed.results[0]?.message).toMatch(/archiving failed/i);
		expect(h.wfOf(wfId)?.status, "the cancelled row must stay in the ledger").toBe("cancelled");
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(0);

		h.rt.resumeTasks();
		expect(h.wfOf(wfId), "reconcile must archive the leftover cancelled row").toBeUndefined();
		const history = readWorkflowHistory(h.paths).filter((r) => r.id === wfId);
		expect(history).toHaveLength(1);
		expect(history[0]!.status).toBe("cancelled");
		expect(history[0]!.reason, "the cancel reason survives the reconcile via the node evidence").toBe("abandon the run");
		h.rt.resumeTasks();
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(1);
	});

	it("reconcile demotes a crash-left cancelled row whose worktree is still present instead of archiving it uncleaned", async () => {
		const h = makeHarness("steward-archive-cancel-worktree-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Crash mid cancel", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");

		// Simulate the crash right after the cancel path wrote status=cancelled and before tasks/worktree were settled.
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wfId);
			if (!live) return;
			live.status = "cancelled";
			live.updatedAt = Date.now();
			markDirty();
		});

		h.rt.resumeTasks();
		expect(h.wfOf(wfId)?.status, "a cancelled row with a live worktree must be demoted for a retry").toBe("awaiting_settlement");
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId), "no archive may be written uncleaned").toHaveLength(0);

		const retried = await h.rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(retried.ok, retried.message).toBe(true);
		expect(h.wfOf(wfId)).toBeUndefined();
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
	});
});

function fakeReconcileHost(h: ReturnType<typeof makeHarness>) {
	const warnings: string[] = [];
	const host = {
		paths: h.paths,
		cwd: h.dir,
		stopped: true,
		closing: false,
		isPaused: false,
		reloadAssignedTasks: () => {},
		assignedTasks: h.rt.assignedTasks,
		pending: (h.rt as unknown as { pending: Map<string, unknown> }).pending,
		worktreeOf: (id: string) => h.rt.worktreeOf(id),
		onWarning: (message: string) => warnings.push(message),
	};
	return { host: host as unknown as Parameters<typeof resumeRunningWorkflowGatesForHost>[0], warnings };
}
const fakeHooks = {} as unknown as Parameters<typeof resumeRunningWorkflowGatesForHost>[1];

describe("terminal-leftover archive guards and startup lock resilience", () => {
	it("finish_wf(cancelled) demotes a crash-left cancelled leftover with a live worktree instead of archiving it", async () => {
		const h = makeHarness("steward-archive-terminal-blocked-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Crash mid cancel", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wfId);
			if (!live) return;
			live.status = "cancelled";
			live.updatedAt = Date.now();
			markDirty();
		});

		// Direct finish_wf before any reconcile: the live worktree/task must block archiving (R5 fail-closed).
		const refused = await h.rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(refused.ok, "a blocked terminal leftover must not be reported as archived").toBe(false);
		expect(refused.results[0]?.message).toMatch(/awaiting_settlement/);
		expect(h.wfOf(wfId)?.status, "the blocked leftover is demoted for a real cancel/drop pass").toBe("awaiting_settlement");
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(0);
		expect(h.rt.worktreeOf(wfId), "the worktree must stay tracked").toBeTruthy();

		const cancelled = await h.rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		expect(h.wfOf(wfId)).toBeUndefined();
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
	});

	it("reconcile does not throw when the state lock is busy: warns, keeps the leftover row, and a later resume retries", async () => {
		const h = makeHarness("steward-archive-reconcile-demote-lock-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Crash mid cancel", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wfId);
			if (!live) return;
			live.status = "cancelled";
			live.updatedAt = Date.now();
			markDirty();
		});

		const { host, warnings } = fakeReconcileHost(h);
		lockHook.failures = 0;
		lockHook.failNextStateLock = true;
		expect(() => resumeRunningWorkflowGatesForHost(host, fakeHooks), "a busy state lock must not break startup").not.toThrow();
		expect(lockHook.failures, "the busy lock fault must have hit the reconcile mutation").toBe(1);
		expect(h.wfOf(wfId)?.status, "the leftover row must survive the failed demote untouched").toBe("cancelled");
		expect(warnings.some((w) => /reconciliation was skipped/.test(w)), `expected a reconciliation warning, got ${JSON.stringify(warnings)}`).toBe(true);

		resumeRunningWorkflowGatesForHost(host, fakeHooks);
		expect(h.wfOf(wfId)?.status, "a later resume with a free lock demotes the leftover").toBe("awaiting_settlement");
	});

	it("reconcile archives a completed leftover under a busy lock without throwing, keeping it for the next resume", async () => {
		const h = makeHarness("steward-archive-reconcile-archive-lock-");
		fsHook.failAppendsFor = h.paths.workflowHistory;
		let wfId = "";
		try {
			const created = await h.rt.createWf("boss", { nodes: { check: { run: ["echo ok"] } } });
			expect(created.ok, created.message).toBe(true);
			wfId = created.wfId!;
			await waitFor(() => h.wfOf(wfId)?.status === "completed", 15_000, "completed leftover");
		} finally {
			fsHook.failAppendsFor = null;
		}

		const { host, warnings } = fakeReconcileHost(h);
		lockHook.failures = 0;
		lockHook.failNextStateLock = true;
		expect(() => resumeRunningWorkflowGatesForHost(host, fakeHooks), "a busy archive lock must not break startup").not.toThrow();
		expect(lockHook.failures).toBe(1);
		expect(h.wfOf(wfId)?.status, "the leftover row must stay when the archive transaction cannot take the lock").toBe("completed");
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(0);
		expect(warnings.some((w) => /archive could not be completed/.test(w)), `expected an archive warning, got ${JSON.stringify(warnings)}`).toBe(true);

		resumeRunningWorkflowGatesForHost(host, fakeHooks);
		expect(h.wfOf(wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).filter((r) => r.id === wfId)).toHaveLength(1);
	});
});
