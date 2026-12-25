import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

describe("loop-reentry-branch-reset", () => {
	/**
	 * Loop re-entry branch reset regression (L1).
	 *
	 * When a back-edge re-enters a loop, every node that the next round can reach again — including
	 * parallel side branches and other downstream nodes outside `loopBody` that already completed in a
	 * previous round — must be reset so the new token can activate it instead of being silently dropped.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	interface Harness {
		paths: ReturnType<typeof stewardPaths>;
		rt: StewardRuntime;
		runPrompts: Array<{ member: string; prompt: string }>;
		deliverAs: (
			memberName: string,
			taskId: string,
			summary: string,
			opts?: { verdict?: DeliverableVerdict },
		) => { ok: boolean };
		waitForMemberRunning: (memberName: string) => Promise<void>;
	}

	function makeHarness(
		prefix: string,
		members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
	): Harness {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(
			team,
			paths,
			members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: "" })),
		);
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({
			cwd: dir,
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
		rt.pool.runTask = async (member: string, prompt: string) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
			});
		};

		const deliverAs: Harness["deliverAs"] = (memberName, taskId, summary, opts) => {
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
						) => { ok: boolean };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary, ...(opts?.verdict ? { verdict: opts.verdict } : {}) },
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

		const waitForMemberRunning = (memberName: string) =>
			waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);

		return { paths, rt, runPrompts, deliverAs, waitForMemberRunning };
	}

	describe("loop re-entry resets completed downstream branch nodes", () => {
		it("re-activates a parallel side branch that already passed in the previous round", async () => {
			const h = makeHarness("steward-loop-branch-reset-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "w2", codename: "Bob", role: "worker" },
				{ name: "r1", codename: "Cid", role: "reviewer" },
				{ name: "r2", codename: "Dan", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
					b: { target: "w2", goal: "Write b.ts", writeScope: ["b.ts"] },
					c: { target: "r1", goal: "Review loop gate" },
					d: { target: "r2", goal: "Review parallel branch" },
				},
				edges: ["a -> b", "b -> c", "b -> d", "c -> a (fail, max=2)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const deliver = async (member: string, node: string, summary: string, verdict?: DeliverableVerdict) => {
				await h.waitForMemberRunning(member);
				const taskId = wf().nodes[node]!.taskId!;
				expect(h.deliverAs(member, taskId, summary, verdict ? { verdict } : undefined).ok).toBe(true);
			};

			// Round 1: a -> b fans out to c and d in parallel; d passes while c routes fail back to a.
			await deliver("w1", "a", "a 1");
			await deliver("w2", "b", "b 1");
			await deliver("r2", "d", "d 1", "pass");
			expect(wf().nodes.d!.state).toBe("passed");
			expect(wf().nodes.d!.activations).toBe(1);
			await deliver("r1", "c", "c 1", "fail");
			await h.waitForMemberRunning("w1");
			expect(wf().nodes.d!.state).toBe("waiting");
			expect(wf().nodes.a!.activations).toBe(2);

			// Round 2: b -> d fires again and must re-dispatch d (previously dropped as terminal).
			await deliver("w1", "a", "a 2");
			await deliver("w2", "b", "b 2");
			await h.waitForMemberRunning("r2");
			expect(wf().nodes.d!.state).toBe("running");
			expect(wf().nodes.d!.activations).toBe(2);
			expect(h.runPrompts.filter((p) => p.member === "r2")).toHaveLength(2);

			// Round 2 settles cleanly when both branches pass.
			await deliver("r2", "d", "d 2", "pass");
			await deliver("r1", "c", "c 2", "pass");
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement");
			expect(wf().nodes.d!.activations).toBe(2);
		});

		it("resets a whole downstream chain reachable from the loop body so its edge tokens fire cleanly", async () => {
			const h = makeHarness("steward-loop-chain-reset-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Cid", role: "reviewer" },
				{ name: "r2", codename: "Dan", role: "reviewer" },
				{ name: "r3", codename: "Eve", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
					c: { target: "r1", goal: "Review loop gate" },
					d: { target: "r2", goal: "Review side branch" },
					e: { target: "r3", goal: "Review after side branch" },
				},
				edges: ["a -> c", "a -> d", "d -> e (pass)", "c -> a (fail, max=2)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const deliver = async (member: string, node: string, summary: string, verdict?: DeliverableVerdict) => {
				await h.waitForMemberRunning(member);
				const taskId = wf().nodes[node]!.taskId!;
				expect(h.deliverAs(member, taskId, summary, verdict ? { verdict } : undefined).ok).toBe(true);
			};

			// Round 1: side branch runs a whole chain d -> e before c fails back to a.
			await deliver("w1", "a", "a 1");
			await deliver("r2", "d", "d 1", "pass");
			await deliver("r3", "e", "e 1", "pass");
			expect(wf().nodes.e!.activations).toBe(1);
			await deliver("r1", "c", "c 1", "fail");
			await h.waitForMemberRunning("w1");

			// Round 2: d then e must both re-run in order (e must not pre-activate from a stale fired edge).
			await deliver("w1", "a", "a 2");
			await h.waitForMemberRunning("r2");
			expect(wf().nodes.e!.state).toBe("waiting");
			expect(wf().nodes.e!.activations).toBe(1);
			await deliver("r2", "d", "d 2", "pass");
			await h.waitForMemberRunning("r3");
			expect(wf().nodes.e!.activations).toBe(2);
			await deliver("r3", "e", "e 2", "pass");
			await deliver("r1", "c", "c 2", "pass");
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement");
		});
	});
});

describe("loop-reentry-cancel-failure", () => {
	/**
	 * Regression for Rhea R6: a loop re-entry that cannot cancel its still-running old step task must
	 * fail closed instead of dispatching the new activation on top of the orphaned live task. The old
	 * task id must stay tracked (node.historyTaskIds) so a later finish_wf(cancelled) can still cancel
	 * it — or refuse and keep the workflow/worktree while the old task is live.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	it("fails closed when loop re-entry cannot cancel the in-flight old task and keeps it cancelable", async () => {
		const dir = initGitRepo("steward-loop-reentry-cancel-refused-");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
			{ name: "r1", codename: "Dan", role: "reviewer", department: "" },
			{ name: "r2", codename: "Eve", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				if (signal?.aborted) gate({ status: "failed", text: "aborted" });
				else signal?.addEventListener("abort", () => gate({ status: "failed", text: "aborted" }), { once: true });
			});
		};
		const waitForMemberRunning = (member: string) =>
			waitFor(() => gates.has(member), 10_000, `member ${member} running`);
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
						) => { ok: boolean; version?: number; text?: string };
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
		const w2Runs = () => runPrompts.filter((p) => p.member === "w2").length;

		const realFinishTask = rt.finishTask.bind(rt);
		let refuseZCancel = true;
		let refusedTaskId: string | undefined;
		rt.finishTask = async (actor, taskId, options) => {
			if (refuseZCancel && options?.outcome === "cancelled" && taskId === refusedTaskId) {
				return { ok: false, message: "refused: task is still running in another live front-end session" };
			}
			return realFinishTask(actor, taskId, options);
		};

		try {
			const created = await rt.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
					x: { target: "w2", goal: "Write b.ts", writeScope: ["b.ts"] },
					z: { target: "r2", goal: "Inspect c.ts" },
					y: { target: "r1", goal: "Review inner loop" },
				},
				edges: ["a -> x", "x -> z", "x -> y", "y -> x (fail, max=5)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(paths).workflows[wfId];

			await waitForMemberRunning("w1");
			expect(deliverAs("w1", wf()!.nodes.a!.taskId!, "a done").ok).toBe(true);
			await waitForMemberRunning("w2");
			expect(deliverAs("w2", wf()!.nodes.x!.taskId!, "x done").ok).toBe(true);
			await waitForMemberRunning("r2");
			await waitForMemberRunning("r1");
			const zTask1 = wf()!.nodes.z!.taskId!;
			refusedTaskId = zTask1;

			// y fails and re-enters the inner loop while z's task is still running; cancelling z is refused.
			expect(deliverAs("r1", wf()!.nodes.y!.taskId!, "y fail", "fail").ok).toBe(true);

			await waitFor(() => wf()?.status === "blocked", 10_000, "workflow blocked after refused cancel");
			const blocked = wf()!;
			expect(w2Runs(), "the new x activation must not be dispatched on top of the live old z task").toBe(1);
			expect(blocked.nodes.x!.activations, "the aborted re-entry activation is rolled back").toBe(1);
			expect(blocked.nodes.x!.state).toBe("waiting");
			expect(blocked.nodes.z!.state).toBe("blocked");
			expect(blocked.nodes.z!.blockReason).toContain("could not cancel in-flight task");
			expect(blocked.nodes.z!.historyTaskIds).toContain(zTask1);
			expect(rt.assignedTasks.has(zTask1), "the old z task stays live and tracked").toBe(true);
			const wtBefore = rt.worktreeOf(wfId);
			expect(wtBefore, "the workflow worktree must be kept while the old task is live").toBeTruthy();

			// finish_wf(cancelled) finds the live old task in historyTaskIds; while its cancellation is refused the
			// workflow and worktree stay intact instead of archiving/dropping over a live task.
			const refusedCancel = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
			expect(refusedCancel.ok).toBe(false);
			expect(refusedCancel.message).toContain("could not cancel");
			expect(wf()?.status).toBe("blocked");
			expect(rt.worktreeOf(wfId)).toBeTruthy();
			expect(rt.assignedTasks.has(zTask1)).toBe(true);
			expect(readWorkflowHistory(paths).find((r) => r.id === wfId)).toBeUndefined();

			// Once cancellation is allowed again, finish_wf(cancelled) cancels the tracked old task and archives cleanly.
			refuseZCancel = false;
			const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
			expect(cancelled.ok, cancelled.message).toBe(true);
			expect(rt.assignedTasks.has(zTask1)).toBe(false);
			expect(readWorkflowLedger(paths).workflows[wfId]).toBeUndefined();
			expect(readWorkflowHistory(paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
		} finally {
			rt.stop();
		}
	});
});
