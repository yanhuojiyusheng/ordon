/**
 * Regression for Rhea R2: a workflow step task id used as an external upstream edge must wake the
 * downstream workflow on deliver / auto-close (and on crash-recovery replay), exactly like a direct
 * task id. Before the fix only `onWorkflowTaskDelivered` ran for workflow step tasks, so the
 * downstream workflow stayed `running` with its entry node `waiting` forever.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import type { GraphNodeState, GraphWorkflowStatus } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime, trackTempDir } from "../helpers/fixture.ts";
import { seedLedger, stubPool } from "./_ledger-fixture.ts";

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

it("wakes a downstream workflow referencing a workflow step task id when that step delivers", async () => {
	const dir = initGitRepo("steward-step-external-wake-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bob", role: "worker", department: "" },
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

	try {
		const owner = await rt.createWf("boss", {
			nodes: { step: { target: "w1", goal: "Do the step" } },
		});
		expect(owner.ok, owner.message).toBe(true);
		const ownerWfId = owner.wfId!;
		await waitFor(() => readWorkflowLedger(paths).workflows[ownerWfId]?.nodes.step?.taskId !== undefined, 10_000, "owner step dispatched");
		const stepTaskId = readWorkflowLedger(paths).workflows[ownerWfId]!.nodes.step!.taskId!;

		// Downstream exists while the upstream step task is still running: its external edge stays pending.
		const downstream = await rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "Run after upstream step deliver" } },
			edges: [{ from: stepTaskId, to: "join", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const downstreamWfId = downstream.wfId!;
		expect(readWorkflowLedger(paths).workflows[downstreamWfId]!.nodes.join!.state).toBe("waiting");
		expect(w2Runs()).toBe(0);

		// Deliver the workflow step while its turn is still in flight (no turn-end auto-close yet): the
		// downstream workflow must be woken right away.
		expect(deliverAs("w1", stepTaskId, "Step delivered", "pass").ok).toBe(true);
		await waitFor(() => w2Runs() === 1, 10_000, "downstream node dispatched on step deliver");
		expect(readWorkflowLedger(paths).workflows[downstreamWfId]!.nodes.join!.state).toBe("running");

		// Turn-end auto-close of the step row must not dispatch the downstream node a second time.
		const w1Gate = gates.get("w1");
		w1Gate?.({ status: "done", text: "Step delivered" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(w2Runs()).toBe(1);
		expect(readWorkflowLedger(paths).workflows[downstreamWfId]!.nodes.join!.state).toBe("running");
		expect((await rt.finishWf("boss", { wfId: downstreamWfId, outcome: "cancelled" })).ok).toBe(true);
	} finally {
		rt.stop();
	}
});

it("wakes a downstream workflow referencing a workflow step task id on crash-recovery replay", async () => {
	const OWNER_WF = "wf-owner-step";
	const DOWNSTREAM_WF = "wf-downstream-ext";
	const TASK_ID = "t-wfstep-ext";
	const SESSION_ID = "sess-step-ext-recovery";
	const fixture = freshProject("step-external-recovery");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bob", role: "worker", department: "" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const startedAt = Date.now() - 5_000;
	const reportPath = `${fixture.paths.tasks}.wfstep-ext-report`;
	writeFileSync(reportPath, "step delivered", "utf8");
	const future = new Date(Date.now() + 2_000);
	utimesSync(reportPath, future, future);
	seedLedger(fixture.paths, [
		{
			taskId: TASK_ID,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: "Do the workflow step",
			reportedDone: true,
			lastReportText: "step delivered",
			reportPath,
			deliverableVersion: 1,
			deliverablePath: reportPath,
			deliverableVerdict: "pass",
			workflowId: OWNER_WF,
			workflowNodeId: "step",
			workflowNodeKind: "work",
			createdAt: startedAt - 10_000,
			run: {
				sessionId: SESSION_ID,
				sender: "boss",
				generation: 1,
				acceptedAt: startedAt,
				started: { at: startedAt },
			},
		},
	]);
	const now = Date.now();
	const node = (id: string, target: string, state: GraphNodeState, extra: Record<string, unknown> = {}) => ({
		id,
		kind: "agent" as const,
		state,
		pipe: "summary" as const,
		target,
		assignedMember: target,
		goal: `goal ${id}`,
		activations: 1,
		updatedAt: now,
		...extra,
	});
	mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
		const base = {
			version: 3 as const,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		ledger.workflows[OWNER_WF] = {
			...base,
			id: OWNER_WF,
			entryNodes: ["step"],
			outputNodes: ["step"],
			status: "running" as GraphWorkflowStatus,
			nodes: { step: node("step", "w1", "running", { taskId: TASK_ID }) },
			nodeOrder: ["step"],
			edges: [],
		};
		ledger.workflows[DOWNSTREAM_WF] = {
			...base,
			id: DOWNSTREAM_WF,
			entryNodes: ["join"],
			outputNodes: ["join"],
			status: "running" as GraphWorkflowStatus,
			nodes: { join: node("join", "w2", "waiting") },
			nodeOrder: ["join"],
			edges: [{ id: "e1", from: TASK_ID, to: "join", when: "pass", back: false }],
			edgeStates: { e1: { token: "none", runs: 0 } },
		};
		markDirty();
	});

	const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: SESSION_ID, deliverToBoss: () => {}, onWarning: () => {} });
	stubPool(rt);
	rt.pool.runTask = async (_member, _prompt, _timeoutMs, signal) =>
		await new Promise((resolve) => {
			if (signal?.aborted) resolve({ status: "failed", text: "aborted" });
			else signal?.addEventListener("abort", () => resolve({ status: "failed", text: "aborted" }), { once: true });
		});
	try {
		expect(rt.resumeTasks()).toBe(0);
		await waitFor(
			() => readWorkflowLedger(fixture.paths).workflows[DOWNSTREAM_WF]?.nodes.join?.state !== "waiting",
			5_000,
			"downstream node woken by recovered step task",
		);
		const downstream = readWorkflowLedger(fixture.paths).workflows[DOWNSTREAM_WF];
		expect(downstream?.edges.find((e) => e.id === "e1")).toBeDefined();
		expect(downstream?.edgeStates.e1?.token, "the external edge from the step task must fire").toBe("fired");
	} finally {
		rt.stop();
	}
});
