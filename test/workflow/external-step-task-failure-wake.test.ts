/**
 * Regression (Cyrus audit C4): a workflow step task used as an external upstream edge must wake the downstream
 * workflow when the step ends failed or without a deliver.
 *
 * The step row is auto-closed (deleted from tasks.json) and archived with history outcome "cancelled", so
 * `hasPendingExternal` is false afterwards — but the success-only external-edge wake (`onWorkflowTaskSettled`)
 * was skipped for `workflowStepUndelivered`, leaving the downstream workflow stuck in `running` with its entry
 * node `waiting` forever (and `wait` refusing it as "no nodes in flight"). The persisted history outcome now
 * lets `evaluateExternalEdge` skip the edge and converge the downstream workflow.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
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

function makeHarness(prefix: string, members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>) {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: "" })));
	saveTeam(paths, team);

	const runPrompts: Array<{ member: string; prompt: string }> = [];
	const gates = new Map<
		string,
		(outcome: { status: "done" | "failed"; text: string; error?: string }) => void
	>();
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		runPrompts.push({ member, prompt });
		return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			const gate = (outcome: { status: "done" | "failed"; text: string; error?: string }) => {
				if (gates.get(member) === gate) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, gate);
			if (signal?.aborted) gate({ status: "failed", text: "", error: "aborted" });
			else signal?.addEventListener("abort", () => gate({ status: "failed", text: "", error: "aborted" }), { once: true });
		});
	};

	const endTurn = (member: string, outcome: { status: "done" | "failed"; text: string; error?: string }) =>
		waitFor(() => gates.has(member), 10_000, `member ${member} running`).then(() => {
			const gate = gates.get(member);
			gates.delete(member);
			gate?.(outcome);
		});
	const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
	const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		return (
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
	};
	const w2Runs = () => runPrompts.filter((p) => p.member === "w2").length;

	return { dir, paths, rt, runPrompts, endTurn, waitRunning, deliverAs, w2Runs };
}

describe("external edge wake-up when a workflow step task fails or ends undelivered", () => {
	it("a failed upstream step task wakes the downstream workflow instead of leaving it stuck running", async () => {
		const h = makeHarness("steward-ext-step-fail-", [
			{ name: "r1", codename: "Rhea", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const upstream = await h.rt.createWf("boss", {
			nodes: { step: { target: "r1", goal: "Evaluate the change", readOnly: true } },
		});
		expect(upstream.ok, upstream.message).toBe(true);
		const upId = upstream.wfId!;
		await h.waitRunning("r1");
		const stepTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.step!.taskId!;

		const downstream = await h.rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "Run after upstream passes" } },
			edges: [{ from: stepTaskId, to: "join", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const downId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("waiting");
		expect(h.w2Runs()).toBe(0);

		// Let the upstream step turn end in failure (no deliver): its task row is auto-closed with history outcome "cancelled".
		await h.endTurn("r1", { status: "failed", text: "", error: "upstream exploded" });
		await waitFor(
			() => readTaskHistory(h.paths).find((row) => row.taskId === stepTaskId)?.outcome === "cancelled",
			10_000,
			"upstream step task history archived as cancelled",
		);
		expect(readWorkflowLedger(h.paths).workflows[upId]?.status, "the upstream workflow blocks on the failed node").toBe("blocked");
		expect(h.w2Runs(), "a skipped external edge must not dispatch the downstream node").toBe(0);

		// The downstream workflow must converge (no longer a fake running row with a waiting external node).
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[downId] === undefined,
			10_000,
			"downstream workflow converged and archived",
		);
		const downHistory = readWorkflowHistory(h.paths).filter((row) => row.id === downId);
		expect(downHistory, "the downstream workflow leaves one terminal archive record").toHaveLength(1);
		expect(["completed", "cancelled"]).toContain(downHistory[0]!.status);
		expect(downHistory[0]!.nodeSummary.every((n) => n.state === "skipped" || n.state === "cancelled")).toBe(true);
	});

	it("a workflow step turn ending without deliver also wakes the downstream workflow", async () => {
		const h = makeHarness("steward-ext-step-undelivered-", [
			{ name: "r1", codename: "Rhea", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const upstream = await h.rt.createWf("boss", {
			nodes: { step: { target: "r1", goal: "Evaluate quietly", readOnly: true } },
		});
		expect(upstream.ok, upstream.message).toBe(true);
		const upId = upstream.wfId!;
		await h.waitRunning("r1");
		const stepTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.step!.taskId!;
		const downstream = await h.rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "Run after upstream passes" } },
			edges: [{ from: stepTaskId, to: "join", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const downId = downstream.wfId!;

		// Turn ends successfully but without any deliver or read-only reply: the step is archived as undelivered/cancelled.
		await h.endTurn("r1", { status: "done", text: "" });
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[downId] === undefined,
			10_000,
			"downstream workflow converged after undelivered step",
		);
		const history = readWorkflowHistory(h.paths).filter((row) => row.id === downId);
		expect(history).toHaveLength(1);
		expect(h.w2Runs()).toBe(0);
	});

	it("the successful pass edge still wakes the downstream workflow exactly once (no regression)", async () => {
		const h = makeHarness("steward-ext-step-pass-", [
			{ name: "r1", codename: "Rhea", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const upstream = await h.rt.createWf("boss", {
			nodes: { step: { target: "r1", goal: "Evaluate the change", readOnly: true } },
		});
		expect(upstream.ok, upstream.message).toBe(true);
		const upId = upstream.wfId!;
		await h.waitRunning("r1");
		const stepTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.step!.taskId!;
		const downstream = await h.rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "Run after upstream passes" } },
			edges: [{ from: stepTaskId, to: "join", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const downId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("waiting");

		expect(h.deliverAs("r1", stepTaskId, "LGTM", "pass").ok).toBe(true);
		await waitFor(() => h.w2Runs() === 1, 10_000, "downstream node dispatched on step pass");
		expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("running");

		// Turn-end auto-close of the already delivered step must not dispatch the downstream node a second time.
		await h.endTurn("r1", { status: "done", text: "LGTM" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(h.w2Runs(), "the pass edge must dispatch the downstream node exactly once").toBe(1);
		expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("running");
		expect((await h.rt.finishWf("boss", { wfId: downId, outcome: "cancelled" })).ok).toBe(true);
	});
});

describe("failed step notification must not rewrite the owning workflow's blocked node", () => {
	it("keeps a failed parallel-branch node blocked with its real reason and still wakes an external downstream workflow", async () => {
		const h = makeHarness("steward-ext-step-parallel-fail-", [
			{ name: "r1", codename: "Rhea", role: "reviewer" },
			{ name: "r2", codename: "Rin", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const upstream = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "r1", goal: "Audit branch A", readOnly: true },
				b: { target: "r2", goal: "Audit branch B", readOnly: true },
				c: { target: "w2", goal: "Combine findings", writeScope: ["a.ts"] },
			},
			edges: ["a -> c", "b -> c"],
		});
		expect(upstream.ok, upstream.message).toBe(true);
		const upId = upstream.wfId!;
		await h.waitRunning("r1");
		await h.waitRunning("r2");
		const aTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.a!.taskId!;
		const bTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.b!.taskId!;

		// A downstream workflow whose external edge runs off the failing step task: it must still converge.
		const downstream = await h.rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "Run after A passes" } },
			edges: [{ from: aTaskId, to: "join", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const downId = downstream.wfId!;

		// Branch A fails while branch B is still running, so the owning workflow is not quiescent yet.
		await h.endTurn("r1", { status: "failed", text: "", error: "upstream exploded" });
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[upId]?.nodes.a?.state === "blocked",
			10_000,
			"branch A node blocked by onWorkflowTaskFailed",
		);
		const afterFail = readWorkflowLedger(h.paths).workflows[upId]!;
		expect(afterFail.nodes.a!.blockReason, "the real failure reason must survive the external-edge wake").toMatch(/upstream exploded/);
		expect(afterFail.nodes.a!.blockReason, "the blocked node must not be rewritten as cancelled").not.toMatch(/Cancelled: task/);
		expect(afterFail.nodes.b!.state, "the parallel branch keeps running").toBe("running");
		expect(afterFail.status, "the owning workflow stays running while branch B is in flight").toBe("running");

		// The external downstream workflow settles as skipped without touching the blocked node.
		await waitFor(() => readWorkflowLedger(h.paths).workflows[downId] === undefined, 10_000, "downstream workflow converged");
		expect(readWorkflowHistory(h.paths).filter((row) => row.id === downId)).toHaveLength(1);

		// Let branch B pass: the owning workflow must settle as blocked (keeping the failure reason), never
		// archiving itself as cancelled (which would also force-drop its pipeline worktree and lose branch work).
		expect(h.deliverAs("r2", bTaskId, "LGTM", "pass").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[upId]?.status === "blocked",
			10_000,
			"owning workflow settles as blocked",
		);
		await new Promise((resolve) => setTimeout(resolve, 150));
		const settled = readWorkflowLedger(h.paths).workflows[upId];
		expect(settled?.status, "a failed workflow stays blocked in the ledger instead of being archived cancelled").toBe("blocked");
		expect(settled?.nodes.a?.state).toBe("blocked");
		expect(settled?.nodes.a?.blockReason).toMatch(/upstream exploded/);
		expect(
			readWorkflowHistory(h.paths).find((row) => row.id === upId),
			"no cancelled/completed archive may be written for the blocked workflow",
		).toBeUndefined();
		// Clean up the blocked workflow for the test fixture.
		expect((await h.rt.finishWf("boss", { wfId: upId, outcome: "cancelled" })).ok).toBe(true);
	});
});
