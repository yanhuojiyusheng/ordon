import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ordonPaths, type OrdonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { applyCancelWorkflowInLock, revertCancelWorkflowInLock } from "../../src/workflow/graph/transitions.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-types.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

describe("cancel-drop-failure", () => {
	/**
	 * Regression: cancelling a workflow (`finish_wf({ outcome: "cancelled" })` or the automatic cancel path when a
	 * step task is cancelled) must fail closed when its worktree drop fails. Previously the drop failure was only
	 * folded into a warning note while the workflow was still archived as cancelled and reported `ok: true`, which
	 * released the worktree ownership guard and stranded the uncleaned worktree.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const running = new Set<string>();
		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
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
		// A cancelled step must actually stop its member turn (otherwise the member session keeps holding the worktree).
		rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			running.add(member);
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const finish = (outcome: { status: "done" | "failed"; text: string }) => {
					running.delete(member);
					resolve(outcome);
				};
				if (signal?.aborted) finish({ status: "failed", text: "aborted" });
				else signal?.addEventListener("abort", () => finish({ status: "failed", text: "aborted" }), { once: true });
			});
		};

		const waitRunning = (member: string) => waitFor(() => running.has(member), 10_000, `member ${member} running`);
		const wfOf = (wfId: string) => readWorkflowLedger(paths).workflows[wfId];

		return { dir, paths, rt, waitRunning, wfOf };
	}

	type SettleWorktree = OrdonRuntime["settleWorktree"];

	/** Replace `settleWorktree` so a drop of `wfId`'s worktree fails, returning a restore function. */
	function injectDropFailure(rt: OrdonRuntime, wfId: string, message: string): { restore: () => void; dropCalls: () => number } {
		const original = rt.settleWorktree.bind(rt);
		let calls = 0;
		(rt as unknown as { settleWorktree: SettleWorktree }).settleWorktree = async (taskId, action, options) => {
			if (taskId === wfId && action === "drop") {
				calls += 1;
				return { ok: false, message };
			}
			return await original(taskId, action, options);
		};
		return {
			restore: () => {
				(rt as unknown as { settleWorktree: SettleWorktree }).settleWorktree = original;
			},
			dropCalls: () => calls,
		};
	}

	describe("cancel worktree drop failure", () => {
		it("finish_wf(cancelled) keeps awaiting_settlement on a refused drop and cancels cleanly on retry", async () => {
			const h = makeHarness("ordon-cancel-drop-failure-");
			const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op clean step" });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;

			const injected = injectDropFailure(h.rt, wfId, `worktree ${wfId} is in use or under review`);
			const fin = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
			expect(injected.dropCalls()).toBe(1);
			expect(fin.ok, `a refused cancel drop must not report success: ${fin.message}`).toBe(false);
			expect(fin.results[0]?.ok).toBe(false);
			expect(fin.message).toContain("in use or under review");
			expect(fin.message).not.toContain("Cancelled workflow");
			expect(h.wfOf(wfId)?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId),
				"no cancelled archive may be written while the worktree is uncleaned",
			).toBeUndefined();
			expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
			expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

			// Once the blocker clears, retrying the cancel settles normally.
			injected.restore();
			const retried = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
			expect(retried.ok, retried.message).toBe(true);
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(existsSync(wtPath)).toBe(false);
			expect(h.wfOf(wfId)).toBeUndefined();
			expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
		});

		it("auto-cancel (cancelled step task) keeps awaiting_settlement on a refused drop instead of archiving", async () => {
			const h = makeHarness("ordon-auto-cancel-drop-failure-");
			const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op clean step" });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			await h.waitRunning("w1");
			const stepTask = h.wfOf(wfId)!.nodes.step!.taskId!;
			const wtPath = h.rt.worktreeOf(wfId)!.path;

			const injected = injectDropFailure(h.rt, wfId, `worktree ${wfId} is in use or under review`);
			const cancelled = await h.rt.finishTask("boss", stepTask, { outcome: "cancelled", summary: "step abandoned" });
			expect(cancelled.ok, cancelled.message).toBe(true);
			await waitFor(
				() => h.wfOf(wfId)?.status === "awaiting_settlement",
				10_000,
				"auto-cancelled workflow awaiting_settlement",
			);
			expect(injected.dropCalls(), "the auto-cancel path must have attempted the drop").toBe(1);
			expect(h.wfOf(wfId)?.status, "the auto-cancelled workflow must stay unarchived").toBe("awaiting_settlement");
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId),
				"no cancelled archive may be written while the worktree is uncleaned",
			).toBeUndefined();
			expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
			expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

			// The kept workflow can still be cancelled once the blocker clears.
			injected.restore();
			const fin = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
			expect(fin.ok, fin.message).toBe(true);
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(existsSync(wtPath)).toBe(false);
			expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
		});
	});
});

describe("cancel-wf-refused-step-task", () => {
	/**
	 * Regression: `finish_wf({ outcome: "cancelled" })` must not archive a workflow when one of its bound step
	 * tasks cannot be cancelled (e.g. the task is still running in another live front-end session, so
	 * `finishTask` refuses the cross-process cancellation). Archiving it used to delete the workflow from
	 * workflows.json while leaving the active task row, its run credential and its worktree behind outside
	 * the ledger's ownership guard.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	type GateOutcome = { status: "done" | "failed"; text: string };

	function prepareProject(prefix: string): { dir: string; paths: OrdonPaths } {
		const dir = initGitRepo(prefix);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);
		return { dir, paths };
	}

	function makeRuntime(
		dir: string,
		sessionId: string,
		gates: Map<string, (outcome: GateOutcome) => void>,
		options: { start: boolean },
	): OrdonRuntime {
		const rt = new OrdonRuntime({
			cwd: dir,
			sessionId,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.abort = async () => {};
		rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			return await new Promise<GateOutcome>((resolve) => {
				const gate = (outcome: GateOutcome) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				const onAbort = () => gate({ status: "failed", text: "aborted" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
		};
		if (options.start) rt.start();
		return rt;
	}

	it("refuses finish_wf(cancelled) and keeps the workflow, task and worktree when another session blocks step cancellation", async () => {
		const { dir, paths } = prepareProject("ordon-cancel-wf-refused-");
		const gates = new Map<string, (outcome: GateOutcome) => void>();
		const rt1 = makeRuntime(dir, "sess-1", gates, { start: true });

		const created = await rt1.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running in sess-1");
		const stepTask = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
		const wt = rt1.worktreeOf(wfId)!;
		expect(wt, "write workflow should hold a pipeline worktree").toBeTruthy();
		expect(existsSync(wt.path)).toBe(true);

		// A second live front-end session calls finish_wf(cancelled): the step task belongs to sess-1 and refuses
		// the cross-process cancellation, so the workflow must stay live instead of being archived.
		const rt2 = makeRuntime(dir, "sess-2", new Map(), { start: false });
		const refused = await rt2.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(refused.ok, refused.message).toBe(false);
		expect(refused.message).toMatch(/Cancel refused/i);
		expect(refused.message).toContain(stepTask);

		const wfAfter = readWorkflowLedger(paths).workflows[wfId];
		expect(wfAfter, "the workflow must stay in workflows.json").toBeDefined();
		expect(wfAfter?.status).toBe("running");
		expect(wfAfter?.nodes.step?.state).toBe("running");
		expect(wfAfter?.nodes.step?.taskId).toBe(stepTask);
		expect(readWorkflowHistory(paths).find((h) => h.id === wfId)).toBeUndefined();

		const taskRow = readTaskLedger(paths).get(stepTask);
		expect(taskRow?.state, "the bound step task must stay active").toBe("active");
		expect(taskRow?.workflowId).toBe(wfId);
		expect(taskRow?.run?.sessionId).toBe("sess-1");

		expect(rt1.worktreeOf(wfId), "the workflow worktree record must be kept").toBeTruthy();
		expect(existsSync(wt.path), "the worktree directory must not be dropped").toBe(true);
		expect(gates.has("w1"), "the member turn must still be running").toBe(true);

		// Once the owning session settles its turn, a cancellation from the same session succeeds normally.
		gates.get("w1")?.({ status: "failed", text: "aborted" });
	});

	it("restores pending handoff, attempts, pending loop reentries, and draining tasks when finish_wf(cancelled) is refused", async () => {
		const { dir, paths } = prepareProject("ordon-cancel-wf-refused-pending-");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w2", codename: "Kai", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const gates = new Map<string, (outcome: GateOutcome) => void>();
		const rt1 = makeRuntime(dir, "sess-1", gates, { start: true });

		const created = await rt1.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running in sess-1");
		const stepTask = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;

		const rebind = await rt1.updateWf("boss", { wfId, target: "w2", effective: "handoff", handoffNote: "take over" });
		expect(rebind.ok, rebind.message).toBe(true);
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			const live = ledger.workflows[wfId]!;
			live.pendingLoopReentries = {
				step: {
					targetNodeId: "step",
					entries: [{ edgeId: "e-back", fromNodeId: "step", feedback: "retry", at: 100 }],
					sinceAt: 100,
				},
			};
			live.drainingTasks = [
				{ taskId: "drain-not-live", nodeId: "step", reworkTargetNodeId: "step", reworkActivation: 1, startedAt: 101 },
			];
			live.nodeOrder = [...live.nodeOrder, "deferred"];
			live.nodes.deferred = {
				id: "deferred",
				kind: "agent",
				pipe: "summary",
				target: "w2",
				assignedMember: "w2",
				goal: "Deferred work",
				readOnly: true,
				state: "running",
				activations: 1,
				pausedDispatch: { feedback: "resume me" },
				updatedAt: 102,
			};
			markDirty();
		});
		const preCancel = readWorkflowLedger(paths).workflows[wfId]!;
		expect(preCancel.nodes.step!.pendingHandoff?.fromTaskId).toBe(stepTask);
		expect(preCancel.nodes.step!.attempts?.[0]?.status).toBe("handing_off");
		expect(preCancel.nodes.deferred!.pausedDispatch).toEqual({ feedback: "resume me" });

		const rt2 = makeRuntime(dir, "sess-2", new Map(), { start: false });
		const refused = await rt2.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(refused.ok, refused.message).toBe(false);
		expect(refused.message).toMatch(/Cancel refused/i);

		const after = readWorkflowLedger(paths).workflows[wfId]!;
		expect(after.status).toBe("running");
		expect(after.nodes.step!.state).toBe("running");
		expect(after.nodes.step!.pendingHandoff).toEqual(preCancel.nodes.step!.pendingHandoff);
		expect(after.nodes.step!.attempts).toEqual(preCancel.nodes.step!.attempts);
		expect(after.pendingLoopReentries).toEqual(preCancel.pendingLoopReentries);
		expect(after.drainingTasks).toEqual(preCancel.drainingTasks);
		expect(after.nodes.deferred!.state).toBe("running");
		expect(after.nodes.deferred!.pausedDispatch).toEqual({ feedback: "resume me" });
		gates.get("w1")?.({ status: "failed", text: "aborted" });
	});

	it("still cancels a running write workflow normally when every bound step task cancels", async () => {
		const { dir, paths } = prepareProject("ordon-cancel-wf-normal-");
		const gates = new Map<string, (outcome: GateOutcome) => void>();
		const rt = makeRuntime(dir, "sess-normal", gates, { start: true });

		const created = await rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running");
		const stepTask = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
		const wtPath = rt.worktreeOf(wfId)!.path;

		const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		expect(cancelled.message).toContain(`Cancelled workflow ${wfId}`);
		expect(readWorkflowLedger(paths).workflows[wfId]).toBeUndefined();
		expect(readWorkflowHistory(paths).find((h) => h.id === wfId)?.status).toBe("cancelled");
		expect(readTaskLedger(paths).get(stepTask), "the bound step task must be settled").toBeUndefined();
		expect(readTaskHistory(paths).find((h) => h.taskId === stepTask)?.outcome).toBe("cancelled");
		expect(rt.worktreeOf(wfId), "the workflow worktree record must be dropped").toBeUndefined();
		expect(existsSync(wtPath), "the worktree directory must be removed").toBe(false);
	});

	it("restores pending state on a partial cancel failure while keeping successfully cancelled nodes terminal", async () => {
		const { dir, paths } = prepareProject("ordon-cancel-wf-partial-rollback-");
		const gates = new Map<string, (outcome: GateOutcome) => void>();
		const rt = makeRuntime(dir, "sess-partial", gates, { start: true });
		const created = await rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running");
		const base = readWorkflowLedger(paths).workflows[wfId]!;
		const cancelledTask = base.nodes.step!.taskId!;
		const otherTask = "task-other-kept";
		const pre: GraphWorkflowRecord = structuredClone(base);
		pre.nodes.step!.pendingHandoff = {
			fromTaskId: cancelledTask,
			fromExecutor: "w1",
			toTarget: "w2",
			toBindingVersion: 2,
			requestedAt: 100,
		};
		pre.nodes.step!.attempts = [
			{ attempt: 1, taskId: cancelledTask, bindingVersion: 1, boundTarget: "w1", executor: "w1", status: "running", startedAt: 90 },
		];
		const other = structuredClone(pre.nodes.step!);
		other.id = "other";
		other.taskId = otherTask;
		other.attempts = [
			{ attempt: 1, taskId: otherTask, bindingVersion: 1, boundTarget: "w1", executor: "w1", status: "running", startedAt: 90 },
		];
		other.pendingHandoff = {
			fromTaskId: otherTask,
			fromExecutor: "w1",
			toTarget: "w2",
			toBindingVersion: 2,
			requestedAt: 101,
		};
		pre.nodes.other = other;
		pre.nodeOrder = [...pre.nodeOrder, "other"];
		pre.pendingLoopReentries = {
			step: {
				targetNodeId: "step",
				entries: [{ edgeId: "e-back", fromNodeId: "other", feedback: "retry", at: 102 }],
				sinceAt: 102,
			},
		};
		pre.drainingTasks = [
			{ taskId: "drain-cancelled", nodeId: "step", reworkTargetNodeId: "step", reworkActivation: 1, startedAt: 103 },
			{ taskId: "drain-kept", nodeId: "other", reworkTargetNodeId: "step", reworkActivation: 1, startedAt: 104 },
		];

		const live = structuredClone(pre);
		applyCancelWorkflowInLock(live, "cancel reason", () => true, 999);
		expect(live.pendingLoopReentries).toBeUndefined();
		expect(live.drainingTasks).toBeUndefined();
		revertCancelWorkflowInLock(live, pre, new Set([cancelledTask, "drain-cancelled"]));

		expect(live.status).toBe("running");
		expect(live.nodes.step!.state, "a really cancelled task keeps its terminal node").toBe("cancelled");
		expect(live.nodes.step!.pendingHandoff).toBeUndefined();
		expect(live.nodes.other!.state).toBe("running");
		expect(live.nodes.other!.pendingHandoff).toEqual(pre.nodes.other!.pendingHandoff);
		expect(live.nodes.other!.attempts).toEqual(pre.nodes.other!.attempts);
		expect(live.pendingLoopReentries).toEqual(pre.pendingLoopReentries);
		expect(live.drainingTasks, "a cancelled draining task must not be restored").toEqual([pre.drainingTasks![1]]);
		gates.get("w1")?.({ status: "failed", text: "aborted" });
	});

	it("restores a detached draining sibling node on partial cancel rollback", async () => {
		const { dir, paths } = prepareProject("ordon-cancel-rollback-draining-sibling-");
		const gates = new Map<string, (outcome: GateOutcome) => void>();
		const rt = makeRuntime(dir, "sess-drain-sibling", gates, { start: true });
		const created = await rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running");
		const base = readWorkflowLedger(paths).workflows[wfId]!;
		const liveTask = base.nodes.step!.taskId!;
		const pre: GraphWorkflowRecord = structuredClone(base);
		const sibling = structuredClone(pre.nodes.step!);
		sibling.id = "sibling";
		sibling.state = "waiting";
		delete sibling.taskId;
		delete sibling.assignedMember;
		delete sibling.pendingHandoff;
		sibling.historyTaskIds = ["drain-cancelled"];
		sibling.attempts = [
			{ attempt: 1, taskId: "drain-cancelled", bindingVersion: 1, boundTarget: "w1", executor: "w1", status: "running", startedAt: 90 },
		];
		sibling.updatedAt = 88;
		pre.nodes.sibling = sibling;
		pre.nodeOrder = [...pre.nodeOrder, "sibling"];
		pre.drainingTasks = [
			{ taskId: "drain-cancelled", nodeId: "sibling", reworkTargetNodeId: "step", reworkActivation: 1, startedAt: 91 },
		];

		const live = structuredClone(pre);
		applyCancelWorkflowInLock(live, "cancel reason", () => true, 999);
		// The detached drain task cancelled successfully; the live step task cancellation failed.
		revertCancelWorkflowInLock(live, pre, new Set(["drain-cancelled"]));

		expect(live.status).toBe("running");
		expect(live.drainingTasks, "a cancelled draining task must not be restored").toBeUndefined();
		expect(live.nodes.sibling!.state, "a detached draining sibling returns to its pre-cancel waiting state").toBe("waiting");
		expect(live.nodes.sibling!.blockReason).toBeUndefined();
		expect(live.nodes.sibling!.updatedAt).toBe(88);
		expect(live.nodes.sibling!.attempts?.[0]).toMatchObject({ taskId: "drain-cancelled", status: "cancelled", finishedAt: 999, executor: "w1" });
		expect(live.nodes.step!.state).toBe("running");
		expect(live.nodes.step!.attempts?.find((a) => a.taskId === liveTask)?.status).toBe("running");
		gates.get("w1")?.({ status: "failed", text: "aborted" });
	});

	it("handles a re-entered node with a new bound task when a prior draining task was cancelled", async () => {
		const { dir, paths } = prepareProject("ordon-cancel-rollback-reentered-");
		const gates = new Map<string, (outcome: GateOutcome) => void>();
		const rt = makeRuntime(dir, "sess-reentered", gates, { start: true });
		const created = await rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running");
		const base = readWorkflowLedger(paths).workflows[wfId]!;
		const pre: GraphWorkflowRecord = structuredClone(base);
		pre.nodes.step!.taskId = "new-task";
		pre.nodes.step!.attempts = [
			{ attempt: 1, taskId: "drain-old", bindingVersion: 1, boundTarget: "w1", executor: "w1", status: "running", startedAt: 90 },
			{ attempt: 2, taskId: "new-task", bindingVersion: 1, boundTarget: "w1", executor: "w2", status: "running", startedAt: 110 },
		];
		pre.nodes.step!.pendingHandoff = {
			fromTaskId: "new-task",
			fromExecutor: "w2",
			toTarget: "w1",
			toBindingVersion: 2,
			requestedAt: 111,
		};
		pre.drainingTasks = [
			{ taskId: "drain-old", nodeId: "step", reworkTargetNodeId: "step", reworkActivation: 1, startedAt: 91 },
		];

		// Case A: the new bound task is also really cancelled — the node keeps its cancelled binding, but the old
		// cancelled draining task must still be finalized in attempts.
		const bothCancelled = structuredClone(pre);
		applyCancelWorkflowInLock(bothCancelled, "cancel reason", () => true, 999);
		revertCancelWorkflowInLock(bothCancelled, pre, new Set(["drain-old", "new-task"]));
		expect(bothCancelled.nodes.step!.state).toBe("cancelled");
		expect(bothCancelled.nodes.step!.pendingHandoff).toBeUndefined();
		expect(bothCancelled.nodes.step!.attempts?.find((a) => a.taskId === "drain-old")).toMatchObject({
			status: "cancelled",
			finishedAt: 999,
			executor: "w1",
		});
		expect(bothCancelled.nodes.step!.attempts?.find((a) => a.taskId === "new-task")?.status).toBe("cancelled");

		// Case B: cancel of the new bound task was refused — the node restores its pre-cancel state while the old
		// cancelled draining task stays finalized as cancelled.
		const newTaskKept = structuredClone(pre);
		applyCancelWorkflowInLock(newTaskKept, "cancel reason", () => true, 999);
		revertCancelWorkflowInLock(newTaskKept, pre, new Set(["drain-old"]));
		expect(newTaskKept.nodes.step!.state).toBe("running");
		expect(newTaskKept.nodes.step!.pendingHandoff).toEqual(pre.nodes.step!.pendingHandoff);
		expect(newTaskKept.nodes.step!.attempts?.find((a) => a.taskId === "drain-old")).toMatchObject({
			status: "cancelled",
			finishedAt: 999,
			executor: "w1",
		});
		expect(newTaskKept.nodes.step!.attempts?.find((a) => a.taskId === "new-task")?.status).toBe("running");
		expect(newTaskKept.drainingTasks).toBeUndefined();
		gates.get("w1")?.({ status: "failed", text: "aborted" });
	});
});
