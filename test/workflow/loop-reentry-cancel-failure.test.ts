/**
 * Regression for Rhea R6: a loop re-entry that cannot cancel its still-running old step task must
 * fail closed instead of dispatching the new activation on top of the orphaned live task. The old
 * task id must stay tracked (node.historyTaskIds) so a later finish_wf(cancelled) can still cancel
 * it — or refuse and keep the workflow/worktree while the old task is live.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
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
