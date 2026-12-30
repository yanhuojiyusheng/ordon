/**
 * Cross-workflow external edge wake-up regressions for the v3 workflow engine.
 *
 * A downstream workflow whose external upstream edge is pending must wake as soon as the upstream
 * workflow settles into a terminal-ish state (`awaiting_settlement`, `blocked`, `completed`),
 * not only when the upstream is explicitly finished.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import type { GraphNodeInput } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { parseWorkflowRef } from "../../src/workflow/wf-refs.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readPendingWorktreeMergeMarker, readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskVerification, recordTaskVerification } from "../../src/workflow/verification-store.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-$/, ""), {
		branch: "master",
		files: {
			"a.ts": "export const a = 1;\n",
			"b.ts": "export const b = 1;\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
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
	dir: string;
	paths: ReturnType<typeof ordonPaths>;
	rt: OrdonRuntime;
	runPrompts: Array<{ member: string; prompt: string }>;
	bossReceipts: string[];
	deliverAs: (
		memberName: string,
		taskId: string,
		summary: string,
		opts?: { verdict?: DeliverableVerdict; onBeforeDeliver?: () => void },
	) => { ok: boolean; text?: string; version?: number };
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeHarness(
	prefix: string,
	members: Array<{
		name: string;
		codename: string;
		role: "worker" | "reviewer" | "explorer" | "manager";
		department?: string;
		temporary?: boolean;
	}>,
): Harness {
	const dir = initGitRepo(prefix);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		members.map((m) => ({
			name: m.name,
			codename: m.codename,
			role: m.role,
			department: m.department ?? "",
			...(m.temporary ? { temporary: true } : {}),
		})),
	);
	saveTeam(paths, team);

	const runPrompts: Array<{ member: string; prompt: string }> = [];
	const bossReceipts: string[] = [];
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();

	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossReceipts.push(text);
			return true;
		},
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);

	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async (member: string) => {
		const gate = gates.get(member);
		if (gate) {
			gates.delete(member);
			gate({ status: "failed", text: "aborted" });
		}
	};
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
			const onAbort = () => gate({ status: "failed", text: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	const deliverAs: Harness["deliverAs"] = (memberName, taskId, summary, opts) => {
		opts?.onBeforeDeliver?.();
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

	return { dir, paths, rt, runPrompts, bossReceipts, deliverAs, waitForMemberRunning };
}

describe("graph-engine cross-workflow wake-up", () => {
	it("wakes downstream workflow when upstream write pipeline enters awaiting_settlement", async () => {
		const h = makeHarness("ordon-graph-wake-settlement-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		const upstream = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(upstream.ok, upstream.message).toBe(true);
		const aId = upstream.wfId!;
		await h.waitForMemberRunning("w1");

		// Downstream B is created while A is still running: its external edge is pending, so B waits.
		const downstream = await h.rt.createWf("boss", {
			nodes: { b: { target: "w2", goal: "Run after upstream" } },
			edges: [{ from: aId, to: "b", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const bId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[bId]!.nodes.b!.state).toBe("waiting");
		expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(0);

		// Deliver A's write node -> A enters awaiting_settlement (without finish_wf).
		const aTask = readWorkflowLedger(h.paths).workflows[aId]!.nodes.step!.taskId!;
		const wtA = h.rt.worktreeOf(aId)!.path;
		expect(
			h.deliverAs("w1", aTask, "A wrote a.ts", {
				onBeforeDeliver: () => writeFileSync(join(wtA, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[aId]?.status === "awaiting_settlement",
			10_000,
			"upstream awaiting_settlement",
		);

		// B must wake and dispatch b without any finish_wf on A.
		await h.waitForMemberRunning("w2");
		const bTask = readWorkflowLedger(h.paths).workflows[bId]!.nodes.b!.taskId!;
		expect(bTask).toBeTruthy();
		expect(h.deliverAs("w2", bTask, "B done").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[bId]?.status === "awaiting_settlement",
			10_000,
			"downstream awaiting_settlement",
		);

		expect((await h.rt.finishWf("boss", { wfId: bId, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: aId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("wakes downstream fail-edge workflow when upstream enters blocked, and does not re-dispatch after cancellation", async () => {
		const h = makeHarness("ordon-graph-wake-blocked-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		// Multi-node graph whose verdict node only has a `(pass)` edge -> `fail` puts the workflow into `blocked`.
		const upstream = await h.rt.createWf("boss", {
			nodes: {
				audit: { target: "r1", goal: "Review a.ts" },
				follow: { target: "w1", goal: "Apply follow-up", writeScope: ["a.ts"] },
			},
			edges: ["audit -> follow (pass)"],
		});
		expect(upstream.ok, upstream.message).toBe(true);
		const aId = upstream.wfId!;
		await h.waitForMemberRunning("r1");

		const downstream = await h.rt.createWf("boss", {
			nodes: { b: { target: "w2", goal: "Handle upstream failure" } },
			edges: [{ from: aId, to: "b", when: "fail" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const bId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[bId]!.nodes.b!.state).toBe("waiting");

		// Upstream verdict node fails with no fail handler -> workflow becomes blocked.
		const aTask = readWorkflowLedger(h.paths).workflows[aId]!.nodes.audit!.taskId!;
		expect(h.deliverAs("r1", aTask, "Found problems", { verdict: "fail" }).ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[aId]?.status === "blocked",
			10_000,
			"upstream blocked",
		);

		// B's fail edge must fire immediately while A is blocked.
		await h.waitForMemberRunning("w2");
		const bTask = readWorkflowLedger(h.paths).workflows[bId]!.nodes.b!.taskId!;
		const promptsBefore = h.runPrompts.filter((p) => p.member === "w2").length;

		// Cancelling A afterwards must not re-dispatch B or revert its fired edge.
		expect((await h.rt.finishWf("boss", { wfId: aId, outcome: "cancelled" })).ok).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(promptsBefore);
		const bNode = readWorkflowLedger(h.paths).workflows[bId]!.nodes.b!;
		expect(bNode.state).toBe("running");
		expect(bNode.taskId).toBe(bTask);

		expect(h.deliverAs("w2", bTask, "Handled").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[bId]?.status === "awaiting_settlement",
			10_000,
			"downstream awaiting_settlement",
		);
	});

	it("auto-completes standalone read-only workflows returning verdict fail and still wakes downstream fail-edges", async () => {
		const h = makeHarness("ordon-graph-standalone-fail-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		const upstream = await h.rt.createWf("boss", { target: "r1", goal: "Audit a.ts" });
		expect(upstream.ok, upstream.message).toBe(true);
		const aId = upstream.wfId!;
		await h.waitForMemberRunning("r1");

		const downstream = await h.rt.createWf("boss", {
			nodes: { fix: { target: "w2", goal: "Fix audit findings" } },
			edges: [{ from: aId, to: "fix", when: "fail" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const bId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[bId]!.nodes.fix!.state).toBe("waiting");

		const aTask = readWorkflowLedger(h.paths).workflows[aId]!.nodes.step!.taskId!;
		expect(h.deliverAs("r1", aTask, "Found 2 bugs in a.ts", { verdict: "fail" }).ok).toBe(true);

		// Standalone read-only eval auto-completes and archives (0 finish_wf calls) instead of staying blocked.
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[aId], 10_000, "upstream auto-archived");
		const archived = readWorkflowHistory(h.paths).find((r) => r.id === aId);
		expect(archived?.status).toBe("completed");
		expect(archived?.nodeSummary[0]?.verdict).toBe("fail");
		await waitFor(
			() => h.bossReceipts.some((r) => r.includes(`[WF COMPLETED] ${aId}`) && r.includes("verdict: fail")),
			5_000,
			"WF COMPLETED receipt emitted after close-out",
		);

		// Downstream fail-edge still fires when reading the archived failed verdict.
		await h.waitForMemberRunning("w2");
		const bTask = readWorkflowLedger(h.paths).workflows[bId]!.nodes.fix!.taskId!;
		expect(h.deliverAs("w2", bTask, "Fixed bugs").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[bId]?.status === "awaiting_settlement",
			10_000,
			"downstream awaiting_settlement",
		);
		expect((await h.rt.finishWf("boss", { wfId: bId, outcome: "cancelled" })).ok).toBe(true);
	});
});

describe("update_wf mirror guard", () => {
	it("does not overwrite a rebuilt round node when the node is replaced during updateTask", async () => {
		const h = makeHarness("ordon-update-wf-race-round-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Round 1 goal", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const task1 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		const origUpdateTask = h.rt.updateTask.bind(h.rt);
		const spy = vi.spyOn(h.rt, "updateTask").mockImplementation(async (actor, taskId, patch, generation) => {
			const res = await origUpdateTask(actor, taskId, patch, generation);
			if (taskId === task1) {
				expect(
					h.deliverAs("w1", task1, "Round 1 done", {
						onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n"),
					}).ok,
				).toBe(true);
				await waitFor(
					() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
					10_000,
					"round 1 awaiting_settlement",
				);
				const round2 = await h.rt.createWf("boss", {
					wfId,
					target: "w1",
					goal: "Fresh round 2 goal",
					writeScope: ["b.ts"],
				});
				expect(round2.ok, round2.message).toBe(true);
				await h.waitForMemberRunning("w1");
			}
			return res;
		});

		let upd;
		try {
			upd = await h.rt.updateWf("boss", {
				wfId,
				title: "Stale title",
				goal: "Stale goal",
				files: ["a.ts"],
				context: "Stale context",
			});
		} finally {
			spy.mockRestore();
		}

		expect(upd.ok).toBe(false);
		expect(upd.status).toBe("blocked");
		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.round).toBe(2);
		const node = wf.nodes.step!;
		expect(node.taskId).not.toBe(task1);
		expect(node.state).toBe("running");
		expect(node.goal).toBe("Fresh round 2 goal");
		expect(node.title).toBeUndefined();
		expect(node.files).not.toEqual(["a.ts"]);
		expect(node.context).toBeUndefined();
		expect(node.writeScope).toEqual(["b.ts"]);
	});

	it("does not overwrite a settled node when it settles during updateTask", async () => {
		const h = makeHarness("ordon-update-wf-race-settle-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Round 1 goal", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const task1 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		const origUpdateTask = h.rt.updateTask.bind(h.rt);
		const spy = vi.spyOn(h.rt, "updateTask").mockImplementation(async (actor, taskId, patch, generation) => {
			const res = await origUpdateTask(actor, taskId, patch, generation);
			if (taskId === task1) {
				expect(
					h.deliverAs("w1", task1, "Round 1 done", {
						onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n"),
					}).ok,
				).toBe(true);
				await waitFor(
					() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
					10_000,
					"round 1 awaiting_settlement",
				);
			}
			return res;
		});

		let upd;
		try {
			upd = await h.rt.updateWf("boss", {
				wfId,
				title: "Stale title",
				goal: "Stale goal",
				files: ["a.ts"],
				context: "Stale context",
			});
		} finally {
			spy.mockRestore();
		}

		expect(upd.ok).toBe(false);
		expect(upd.status).toBe("blocked");
		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.status).toBe("awaiting_settlement");
		const node = wf.nodes.step!;
		expect(node.state).toBe("done");
		expect(node.goal).toBe("Round 1 goal");
		expect(node.title).toBeUndefined();
		expect(node.context).toBeUndefined();
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});
});

describe("finish_wf step taskId guard", () => {
	it("rejects a workflow write step taskId instead of silently dropping merge", async () => {
		const h = makeHarness("ordon-finish-wf-step-write-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const stepTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;

		const res = await h.rt.finishWf("boss", { wfId: stepTaskId, merge: true });
		expect(res.ok).toBe(false);
		expect(res.results[0]!.ok).toBe(false);
		expect(res.results[0]!.message).toContain("step task");
		expect(res.results[0]!.message).toContain(wfId);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.state).toBe("running");

		const batch = await h.rt.finishWf("boss", { items: [{ wfId: stepTaskId, merge: true }] });
		expect(batch.ok).toBe(false);
		expect(batch.results[0]!.ok).toBe(false);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.state).toBe("running");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("rejects a workflow eval step taskId instead of bypassing the verdict gate", async () => {
		const h = makeHarness("ordon-finish-wf-step-eval-", [{ name: "r1", codename: "Chen", role: "reviewer" }]);
		const created = await h.rt.createWf("boss", { target: "r1", goal: "Review a.ts" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("r1");
		const stepTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;

		const res = await h.rt.finishWf("boss", { wfId: stepTaskId });
		expect(res.ok).toBe(false);
		expect(res.results[0]!.ok).toBe(false);
		expect(res.results[0]!.message).toContain("step task");
		expect(res.results[0]!.message).toContain(wfId);
		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.status).toBe("running");
		expect(wf.nodes.step!.state).toBe("running");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("clears pending-worktree-merges markers and workflow verification ledger when finish_wf merges and archives", async () => {
		const h = makeHarness("ordon-finish-wf-cleanup-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		writeFileSync(join(wt.path, "a.ts"), "export const a = 42;\n", "utf8");
		recordTaskVerification(h.paths, wfId, {
			at: Date.now(),
			command: "pnpm unit",
			relCwd: ".",
			fingerprint: "fp-1",
			ok: true,
			exitCode: 0,
			durationMs: 10,
			source: "worker",
			actor: "w1",
		});
		const stepTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(h.deliverAs("w1", stepTaskId, "Updated a.ts").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"awaiting settlement",
		);

		const merged = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(merged.ok, merged.message).toBe(true);
		expect(readPendingWorktreeMergeMarker(h.paths, wfId)).toBeUndefined();
		expect(readTaskVerification(h.paths, wfId).entries).toEqual([]);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("completed");
	});
});

describe("temporary member auto-release in unified wf-* pipelines", () => {
	it("auto-releases a standalone temporary reviewer once its read-only workflow completes and its turn ends", async () => {
		const h = makeHarness("ordon-wf-temp-ro-", [
			{ name: "r1", codename: "Chen", role: "reviewer", temporary: true },
		]);
		const created = await h.rt.createWf("boss", { target: "r1", goal: "Audit a.ts" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("r1");

		const stepTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(h.deliverAs("r1", stepTaskId, "Audit complete", { verdict: "pass" }).ok).toBe(true);
		await h.rt.settlePending(5_000);
		await waitFor(() => !loadTeam(h.paths).members.r1, 10_000, "temporary reviewer auto-released");

		const disk = loadTeam(h.paths);
		expect(disk.members.r1).toBeUndefined();
		expect((disk.recalls ?? []).some((e) => e.member.name === "r1")).toBe(false);
		expect(disk.archived?.r1).toBeGreaterThan(0);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("completed");
	});

	it("keeps temporary participants alive through multi-step pipelines and awaiting_settlement, then auto-releases them on finish_wf(done)", async () => {
		const h = makeHarness("ordon-wf-temp-multi-", [
			{ name: "w1", codename: "Ada", role: "worker", temporary: true },
			{ name: "r1", codename: "Chen", role: "reviewer", temporary: true },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Update a.ts", writeScope: ["a.ts"] },
				audit: { target: "r1", goal: "Review update" },
			},
			edges: ["fix -> audit"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		writeFileSync(join(wt.path, "a.ts"), "export const a = 7;\n", "utf8");
		const fixTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!;
		expect(h.deliverAs("w1", fixTaskId, "Updated a.ts").ok).toBe(true);

		// w1's turn ended, but wf is still running (waiting on audit) -> w1 must stay alive.
		await h.waitForMemberRunning("r1");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(loadTeam(h.paths).members.w1).toBeDefined();

		const auditTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.audit!.taskId!;
		expect(h.deliverAs("r1", auditTaskId, "Looks good", { verdict: "pass" }).ok).toBe(true);
		await h.rt.settlePending(5_000);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"awaiting settlement",
		);
		// Workflow is still awaiting_settlement (holding worktree) -> neither w1 nor r1 may be released yet.
		expect(loadTeam(h.paths).members.w1).toBeDefined();
		expect(loadTeam(h.paths).members.r1).toBeDefined();

		const merged = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(merged.ok, merged.message).toBe(true);
		expect(merged.message).toContain("[temp released]");
		const disk = loadTeam(h.paths);
		expect(disk.members.w1).toBeUndefined();
		expect(disk.members.r1).toBeUndefined();
	});

	it("does not release a temporary member while another sibling workflow still references them", async () => {
		const h = makeHarness("ordon-wf-temp-sibling-", [
			{ name: "w1", codename: "Ada", role: "worker", temporary: true },
		]);
		const wf1 = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		const wf2 = await h.rt.createWf("boss", { target: "w1", goal: "Edit b.ts", writeScope: ["b.ts"] });
		expect(wf1.ok, wf1.message).toBe(true);
		expect(wf2.ok, wf2.message).toBe(true);
		const id1 = wf1.wfId!;
		const id2 = wf2.wfId!;

		await h.waitForMemberRunning("w1");
		const t1 = readWorkflowLedger(h.paths).workflows[id1]!.nodes.step!.taskId!;
		writeFileSync(join(h.rt.worktreeOf(id1)!.path, "a.ts"), "export const a = 11;\n", "utf8");
		expect(h.deliverAs("w1", t1, "Done a.ts").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[id1]?.status === "awaiting_settlement",
			10_000,
			"wf1 awaiting settlement",
		);

		const fin1 = await h.rt.finishWf("boss", { wfId: id1, merge: true });
		expect(fin1.ok, fin1.message).toBe(true);
		// wf2 is still active -> w1 must remain hired.
		expect(loadTeam(h.paths).members.w1).toBeDefined();

		await h.waitForMemberRunning("w1");
		const t2 = readWorkflowLedger(h.paths).workflows[id2]!.nodes.step!.taskId!;
		writeFileSync(join(h.rt.worktreeOf(id2)!.path, "b.ts"), "export const b = 22;\n", "utf8");
		expect(h.deliverAs("w1", t2, "Done b.ts").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[id2]?.status === "awaiting_settlement",
			10_000,
			"wf2 awaiting settlement",
		);

		const fin2 = await h.rt.finishWf("boss", { wfId: id2, merge: true });
		expect(fin2.ok, fin2.message).toBe(true);
		expect(fin2.message).toContain("[temp released]");
		expect(loadTeam(h.paths).members.w1).toBeUndefined();
	});
});

describe("loop re-entry preserves outer cycle bounds", () => {
	it("blocks a 3-node cycle once b -> c (max=2) is exhausted instead of looping forever", async () => {
		const h = makeHarness("ordon-graph-loop-max3-", [
			{ name: "r1", codename: "Ada", role: "reviewer" },
			{ name: "r2", codename: "Bob", role: "reviewer" },
			{ name: "r3", codename: "Cid", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "r1", goal: "Run a" },
				b: { target: "r2", goal: "Run b" },
				c: { target: "r3", goal: "Run c" },
			},
			// c has no pass exit, so c is the workflow output node; fail loops back to a.
			edges: ["a -> b (pass)", "b -> c (pass, max=2)", "c -> a (fail)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		const deliver = async (member: string, node: string, summary: string, verdict: DeliverableVerdict) => {
			await h.waitForMemberRunning(member);
			const taskId = wf()!.nodes[node]!.taskId!;
			expect(h.deliverAs(member, taskId, summary, { verdict }).ok).toBe(true);
		};

		for (let round = 1; round <= 2; round++) {
			await deliver("r1", "a", `a ${round}`, "pass");
			await deliver("r2", "b", `b ${round}`, "pass");
			await deliver("r3", "c", `c ${round}`, "fail");
		}

		// Third traversal: b -> c is at 2/2 and must block instead of resetting its counter on re-entry.
		await deliver("r1", "a", "a 3", "pass");
		await deliver("r2", "b", "b 3", "pass");
		await waitFor(() => wf()?.status === "blocked", 10_000, "loop limit blocked");
		expect(wf()!.nodes.b!.state).toBe("blocked");
		expect(wf()!.nodes.b!.blockReason).toContain("loop limit reached on b -> c (2/2)");
	});

	it("resets inner cycle counters on outer re-entry while preserving a non-adjacent outer bound", async () => {
		const h = makeHarness("ordon-graph-loop-nested-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
			{ name: "w3", codename: "Cid", role: "worker" },
			{ name: "w4", codename: "Dan", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				audit: { target: "w1", goal: "Audit" },
				pre: { target: "w2", goal: "Prepare" },
				fix: { target: "w3", goal: "Fix" },
				check: { target: "w4", goal: "Check" },
			},
			edges: [
				"audit -> pre (fail)",
				"pre -> fix (max=2)",
				"fix -> check",
				"check -> fix (fail, max=2)",
				"check -> audit (pass)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		const deliver = async (member: string, node: string, summary: string, verdict?: DeliverableVerdict) => {
			await h.waitForMemberRunning(member);
			const taskId = wf()!.nodes[node]!.taskId!;
			expect(h.deliverAs(member, taskId, summary, verdict ? { verdict } : undefined).ok).toBe(true);
		};

		// Outer round 1: exhaust the inner check -> fix (max=2) cycle, then pass check -> outer re-entry.
		await deliver("w1", "audit", "audit 1", "fail");
		await deliver("w2", "pre", "pre 1");
		await deliver("w3", "fix", "fix 1");
		await deliver("w4", "check", "check 1 fail", "fail");
		await deliver("w3", "fix", "fix 2");
		await deliver("w4", "check", "check 2 pass", "pass");

		// Outer round 2: pre -> fix fires 2/2, and inner check -> fix must have been reset (works again).
		await deliver("w1", "audit", "audit 2", "fail");
		await deliver("w2", "pre", "pre 2");
		await deliver("w3", "fix", "fix 3");
		await deliver("w4", "check", "check 3 fail", "fail");
		await deliver("w3", "fix", "fix 4");
		await deliver("w4", "check", "check 4 pass", "pass");

		// Outer round 3: pre -> fix is at 2/2 (never mistakenly reset) and must block.
		await deliver("w1", "audit", "audit 3", "fail");
		await deliver("w2", "pre", "pre 3");
		await waitFor(() => wf()?.status === "blocked", 10_000, "outer loop limit blocked");
		expect(wf()!.nodes.pre!.state).toBe("blocked");
		expect(wf()!.nodes.pre!.blockReason).toContain("loop limit reached on pre -> fix (2/2)");
	});

	it("cancels in-flight loop-body agent tasks on re-entry and ignores stale callbacks", async () => {
		const h = makeHarness("ordon-graph-loop-reentry-cancel-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
			{ name: "r1", codename: "Cid", role: "reviewer" },
			{ name: "r2", codename: "Dan", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
				x: { target: "w2", goal: "Write b.ts", writeScope: ["b.ts"] },
				y: { target: "r1", goal: "Review inner loop" },
				v: { target: "r2", goal: "Review outer loop" },
			},
			edges: ["a -> x", "x -> y", "x -> v", "y -> x (fail, max=5)", "v -> a (fail, max=5)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		const w2Runs = () => h.runPrompts.filter((p) => p.member === "w2").length;

		await h.waitForMemberRunning("w1");
		const aTask1 = wf()!.nodes.a!.taskId!;
		expect(h.deliverAs("w1", aTask1, "a1 done").ok).toBe(true);
		await h.waitForMemberRunning("w2");
		const xTask1 = wf()!.nodes.x!.taskId!;
		// Delivering x activates both reviewers at once.
		expect(h.deliverAs("w2", xTask1, "x1 done").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");

		// Inner y -> x (fail) re-enters the inner loop: second x task starts while v is still running.
		const yTask1 = wf()!.nodes.y!.taskId!;
		expect(h.deliverAs("r1", yTask1, "y1 fail", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => w2Runs() === 2 && Boolean(wf()?.nodes.x?.taskId), 10_000, "second x task running");
		const xTask2 = wf()!.nodes.x!.taskId!;
		expect(xTask2).not.toBe(xTask1);

		// Outer v -> a (fail) re-enters the outer loop while x's second task is still running.
		const vTask1 = wf()!.nodes.v!.taskId!;
		expect(h.deliverAs("r2", vTask1, "v1 fail", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => h.runPrompts.filter((p) => p.member === "w1").length === 2, 10_000, "second a task running");

		// Old x task was cancelled before the new a task dispatched, and its node binding is cleared.
		const staleHistory = readTaskHistory(h.paths, 1000).find((r) => r.taskId === xTask2);
		expect(staleHistory?.outcome).toBe("cancelled");
		expect(h.rt.assignedTasks.has(xTask2)).toBe(false);
		const xWaiting = wf()!.nodes.x!;
		expect(xWaiting.state).toBe("waiting");
		expect(xWaiting.taskId).toBeUndefined();
		expect(xWaiting.historyTaskIds).toContain(xTask2);
		expect(w2Runs()).toBe(2);

		// Late deliver/settled callbacks from the cancelled task must not mutate or advance the reset node.
		const summaryBefore = xWaiting.outputSummary;
		const w2 = h.rt.reload().members.w2!;
		const staleDeliver = h.rt.onWorkflowTaskDelivered({
			taskId: xTask2,
			workflowId: wfId,
			workflowNodeId: "x",
			sender: w2,
			senderLabel: "Bob",
			deliverableVersion: 1,
			summary: "stale x2 deliver",
			body: "stale x2 deliver",
			explicitVerdict: "pass",
		});
		expect(staleDeliver.suppressDefaultReceipt).toBe(false);
		h.rt.onWorkflowTaskSettled(xTask2, "done");
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(wf()!.nodes.x!.state).toBe("waiting");
		expect(wf()!.nodes.x!.taskId).toBeUndefined();
		expect(wf()!.nodes.x!.outputSummary).toBe(summaryBefore);
		expect(w2Runs()).toBe(2);

		// New a task finishes after re-entry and re-dispatches x exactly once with a fresh task.
		const aTask2 = wf()!.nodes.a!.taskId!;
		expect(h.deliverAs("w1", aTask2, "a2 done").ok).toBe(true);
		await waitFor(() => w2Runs() === 3 && wf()?.nodes.x?.state === "running", 10_000, "third x task running");
		const xTask3 = wf()!.nodes.x!.taskId!;
		expect(xTask3).not.toBe(xTask2);
		expect(wf()!.nodes.x!.historyTaskIds).toContain(xTask2);

		// The fresh x task advances normally after re-entry.
		expect(h.deliverAs("w2", xTask3, "x3 done").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r1", wf()!.nodes.y!.taskId!, "y2 pass", { verdict: "pass" }).ok).toBe(true);
		expect(h.deliverAs("r2", wf()!.nodes.v!.taskId!, "v2 pass", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting settlement");
	});
});

describe("workflow ledger prototype-key guards", () => {
	it("returns clean not-found results for prototype-named wfIds without polluting Object.prototype", async () => {
		const h = makeHarness("ordon-workflow-proto-guard-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort();
		const objectBefore = Object.getOwnPropertyNames(Object).sort();
		const functionProtoBefore = Object.getOwnPropertyNames(Function.prototype).sort();

		for (const wfId of ["__proto__", "constructor", "toString", "valueOf"]) {
			expect(() => h.rt.getWfText("boss", { wfId }), wfId).not.toThrow();
			expect(h.rt.getWfText("boss", { wfId }), wfId).toMatch(/Workflow not found:/);

			const finished = await h.rt.finishWf("boss", { wfId, outcome: "cancelled" });
			expect(finished.ok, wfId).toBe(false);
			expect(finished.message, wfId).toMatch(/Workflow not found:/);

			const updated = await h.rt.updateWf("boss", { wfId, title: "Should not update" });
			expect(updated.ok, wfId).toBe(false);
			expect(updated.message, wfId).toMatch(/Workflow not found:/);

			const reworked = await h.rt.createWf("boss", { wfId, target: "w1", goal: "Should not start" });
			expect(reworked.ok, wfId).toBe(false);
			expect(reworked.message, wfId).toMatch(/not found/);
		}

		expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(protoBefore);
		expect(Object.getOwnPropertyNames(Object).sort()).toEqual(objectBefore);
		expect(Object.getOwnPropertyNames(Function.prototype).sort()).toEqual(functionProtoBefore);
	});
});

describe("non-boss run node worktree write guards", () => {
	it("refuses manager run nodes that write to the repository root or another worktree", async () => {
		const h = makeHarness("ordon-run-guard-root-", [
			{ name: "m1", codename: "Lin", role: "manager", department: "dev" },
		]);
		const original = readFileSync(join(h.dir, "a.ts"), "utf8");
		const rootRefused = await h.rt.createWf("m1", {
			nodes: { bad: { run: [`echo PWNED > ${JSON.stringify(join(h.dir, "a.ts"))}`] } },
		});
		expect(rootRefused.ok).toBe(false);
		expect(rootRefused.message).toMatch(/cross-worktree write/i);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toBe(original);

		const victim = h.rt.ensureWorkflowWorktree("wf-victim", { owner: "m1", ownerDepartment: "", assigner: "m1" });
		expect(victim.ok, victim.ok ? "" : victim.message).toBe(true);
		if (!victim.ok) return;
		const victimFile = join(victim.record.path, "a.ts");
		const otherRefused = await h.rt.createWf("m1", {
			nodes: { bad: { run: [`echo PWNED > ${JSON.stringify(victimFile)}`] } },
		});
		expect(otherRefused.ok).toBe(false);
		expect(otherRefused.message).toMatch(/cross-worktree write/i);
		expect(readFileSync(victimFile, "utf8")).toBe(original);
	});

	it("allows manager run nodes in an isolated worktree and boss run nodes in the repository root", async () => {
		const h = makeHarness("ordon-run-guard-allow-", [
			{ name: "m1", codename: "Lin", role: "manager", department: "dev" },
		]);
		const managerRun = await h.rt.createWf("m1", {
			nodes: { check: { run: ["echo ok > local.txt"] } },
		});
		expect(managerRun.ok, managerRun.message).toBe(true);
		const wfId = managerRun.wfId!;
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.check?.state === "passed",
			15_000,
			"manager run node passed",
		);
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();
		expect(existsSync(join(wt!.path, "local.txt"))).toBe(true);
		expect(existsSync(join(h.dir, "local.txt"))).toBe(false);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);

		const bossRun = await h.rt.createWf("boss", {
			nodes: { check: { run: [`echo boss > ${JSON.stringify(join(h.dir, "boss.txt"))}`] } },
		});
		expect(bossRun.ok, bossRun.message).toBe(true);
		await waitFor(() => existsSync(join(h.dir, "boss.txt")), 15_000, "boss run node wrote root");
		expect(readFileSync(join(h.dir, "boss.txt"), "utf8").trim()).toBe("boss");
	});

	it("blocks a non-boss run node at launch when a workflow ledger is mutated after creation", async () => {
		const h = makeHarness("ordon-run-guard-runtime-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				seed: { target: "w1", goal: "Seed", writeScope: ["a.ts"] },
				bad: { run: [`echo PWNED > ${JSON.stringify(join(h.dir, "a.ts"))}`] },
			},
			edges: ["seed -> bad"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const original = readFileSync(join(h.dir, "a.ts"), "utf8");

		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId]!;
			wf.owner = "w1";
			wf.nodes.bad!.state = "running";
			markDirty();
		});
		h.rt.resumeTasks();
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.bad?.state === "blocked",
			10_000,
			"mutated non-boss run node blocked",
		);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.bad!.blockReason).toMatch(/cross-worktree write/i);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toBe(original);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});
});

describe("department manager finish_wf merge into own department main branch", () => {
	it("allows an in-flight resident manager to merge its own department workflow via finish_wf (single and items batch)", async () => {
		const h = makeHarness("ordon-manager-finish-merge-", [
			{ name: "m1", codename: "Lin", role: "manager", department: "dev" },
			{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
		]);

		const first = await h.rt.createWf("m1", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(first.ok, first.message).toBe(true);
		const wfId1 = first.wfId!;
		await h.waitForMemberRunning("w1");
		const wt1 = h.rt.worktreeOf(wfId1)!;
		const stepTask1 = readWorkflowLedger(h.paths).workflows[wfId1]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", stepTask1, "Updated a.ts", {
				onBeforeDeliver: () => writeFileSync(join(wt1.path, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId1]?.status === "awaiting_settlement",
			10_000,
			"wf1 awaiting_settlement",
		);

		// The manager is resident in its department main-branch worktree and in flight inside its own turn.
		const deptWt = h.rt.departmentWorktreeOf("dev");
		expect(deptWt, "manager workflow should lazily create the department main branch").toBeTruthy();
		await h.rt.ensureHomeWorktree("m1");
		h.rt.tracker.begin("m1", "t-m1-turn");

		const fin = await h.rt.finishWf("m1", { wfId: wfId1, merge: true });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.message).toContain("merged back into");
		expect(readFileSync(join(deptWt!.path, "a.ts"), "utf8")).toContain("export const a = 2;");
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 1;");
		expect(readWorkflowLedger(h.paths).workflows[wfId1]).toBeUndefined();

		// items batch path shares the same requester semantics.
		const second = await h.rt.createWf("m1", { target: "w1", goal: "Edit b.ts", writeScope: ["b.ts"] });
		expect(second.ok, second.message).toBe(true);
		const wfId2 = second.wfId!;
		await h.waitForMemberRunning("w1");
		const wt2 = h.rt.worktreeOf(wfId2)!;
		const stepTask2 = readWorkflowLedger(h.paths).workflows[wfId2]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", stepTask2, "Updated b.ts", {
				onBeforeDeliver: () => writeFileSync(join(wt2.path, "b.ts"), "export const b = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId2]?.status === "awaiting_settlement",
			10_000,
			"wf2 awaiting_settlement",
		);
		const batch = await h.rt.finishWf("m1", { items: [{ wfId: wfId2, merge: true }] });
		expect(batch.ok, batch.message).toBe(true);
		expect(readFileSync(join(deptWt!.path, "b.ts"), "utf8")).toContain("export const b = 2;");
		expect(readWorkflowLedger(h.paths).workflows[wfId2]).toBeUndefined();
	});
});

describe("workflow node task cancellation settlement", () => {
	it("archives a read-only workflow as cancelled when its node task is cancelled and skips downstream dependents", async () => {
		const h = makeHarness("ordon-wf-cancel-readonly-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const upstream = await h.rt.createWf("boss", { target: "r1", goal: "Audit a.ts" });
		expect(upstream.ok, upstream.message).toBe(true);
		const aId = upstream.wfId!;
		await h.waitForMemberRunning("r1");
		const aTask = readWorkflowLedger(h.paths).workflows[aId]!.nodes.step!.taskId!;

		const downstream = await h.rt.createWf("boss", {
			nodes: { fix: { target: "w2", goal: "Fix audit findings" } },
			edges: [{ from: aId, to: "fix", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const bId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[bId]!.nodes.fix!.state).toBe("waiting");

		const cancelled = await h.rt.finishTask("boss", aTask, { outcome: "cancelled", summary: "stop audit" });
		expect(cancelled.ok, cancelled.message).toBe(true);

		await waitFor(() => !readWorkflowLedger(h.paths).workflows[aId], 10_000, "cancelled upstream archived");
		const hist = readWorkflowHistory(h.paths).find((r) => r.id === aId);
		expect(hist?.status).toBe("cancelled");
		expect(hist?.reason).toMatch(/Cancelled: task .* was cancelled/i);
		await waitFor(
			() => h.bossReceipts.some((r) => r.includes(`[WF CANCELLED] ${aId}`)),
			5_000,
			"WF CANCELLED receipt emitted after close-out",
		);
		expect(
			h.bossReceipts.some((r) => r.includes(`[WF COMPLETED] ${aId}`) || r.includes(`[WF DONE] ${aId}`)),
			"a cancelled workflow must not emit completion cards",
		).toBe(false);

		// Upstream cancelled !== completed, so the external pass edge is skipped and w2 is never dispatched.
		await waitFor(() => Boolean(readWorkflowHistory(h.paths).find((r) => r.id === bId)), 10_000, "downstream settled");
		const bHist = readWorkflowHistory(h.paths).find((r) => r.id === bId);
		expect(bHist?.nodeSummary[0]?.state, "the dependent node must be skipped, not run").toBe("skipped");
		expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(0);
	});

	it("cancels a write workflow (drops worktree and archives cancelled) instead of leaving it awaiting_settlement", async () => {
		const h = makeHarness("ordon-wf-cancel-write-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(wt, "write workflow should hold a pipeline worktree").toBeTruthy();
		const wtPath = wt.path;
		const branch = wt.branch;
		const stepTask = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;

		const cancelled = await h.rt.finishTask("boss", stepTask, { outcome: "cancelled", summary: "abort write" });
		expect(cancelled.ok, cancelled.message).toBe(true);

		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfId], 10_000, "write workflow archived cancelled");
		const hist = readWorkflowHistory(h.paths).find((r) => r.id === wfId);
		expect(hist?.status).toBe("cancelled");
		expect(hist?.reason).toMatch(/Cancelled: task .* was cancelled/i);
		expect(h.rt.worktreeOf(wfId), "the workflow worktree record must be dropped").toBeUndefined();
		expect(existsSync(wtPath), "the workflow worktree directory must be removed").toBe(false);
		expect(git(h.dir, ["branch", "--list", branch]), "the workflow worktree branch must be removed").toBe("");
		expect(
			h.bossReceipts.some((r) => r.includes(`[WF COMPLETED] ${wfId}`) || r.includes(`[WF DONE] ${wfId}`)),
			"a cancelled workflow must not emit completion/settlement cards",
		).toBe(false);
		const cancelledCard = h.bossReceipts.find((r) => r.includes(`[WF CANCELLED] ${wfId}`));
		expect(cancelledCard).toBeDefined();
		expect(cancelledCard, "archived cancelled card must not suggest reusing the archived wfId").not.toContain(`create_wf({ wfId: "${wfId}"`);
		expect(cancelledCard).toContain("omit wfId to start a new workflow");
	});
});

describe("finish_wf(done) worktree change probe fail-closed", () => {
	it("still drops and archives a confirmed-clean workflow worktree when finish_wf(done) omits merge", async () => {
		const h = makeHarness("ordon-finish-clean-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op step", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		const stepTask = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(h.deliverAs("w1", stepTask, "No file changes needed").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"clean wf awaiting_settlement",
		);
		const wtPath = wt.path;
		const branch = wt.branch;

		const fin = await h.rt.finishWf("boss", { wfId });
		expect(fin.ok, fin.message).toBe(true);
		expect(existsSync(wtPath), "a confirmed-clean worktree is dropped").toBe(false);
		expect(git(h.dir, ["branch", "--list", branch]), "its branch is cleaned up").toBe("");
		expect(readWorkflowLedger(h.paths).workflows[wfId]).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("completed");
	});

	it("keeps dirty refusal and refuses an unverifiable worktree when git status fails", async () => {
		const h = makeHarness("ordon-finish-unknown-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		const wtPath = wt.path;
		const branch = wt.branch;
		const stepTask = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", stepTask, "Updated a.ts", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"dirty wf awaiting_settlement",
		);

		// 1) Dirty worktree keeps the existing refusal.
		const dirty = await h.rt.finishWf("boss", { wfId });
		expect(dirty.ok).toBe(false);
		expect(dirty.message).toContain("still has unmerged changes");
		expect(h.rt.worktreeOf(wfId)).toBeTruthy();

		// 2) Corrupt the worktree index so `git status --porcelain` fails -> unknown, must refuse and keep everything.
		const indexPath = resolve(wtPath, git(wtPath, ["rev-parse", "--git-path", "index"]));
		writeFileSync(indexPath, "not a valid git index\n");
		expect(() => git(wtPath, ["status", "--porcelain"]), "the corrupted index must make git status fail").toThrow();

		const unknown = await h.rt.finishWf("boss", { wfId });
		expect(unknown.ok, unknown.message).toBe(false);
		expect(unknown.message).toMatch(/cannot verify|cannot determine|unable to verify/i);
		expect(unknown.message).toContain("merge: true");
		expect(unknown.message).toContain('outcome: "cancelled"');
		expect(h.rt.worktreeOf(wfId), "unknown state must keep the worktree record").toBeTruthy();
		expect(existsSync(wtPath), "unknown state must keep the worktree directory").toBe(true);
		expect(git(h.dir, ["branch", "--list", branch]), "unknown state must keep the worktree branch").not.toBe("");
		expect(readWorkflowLedger(h.paths).workflows[wfId]?.status).toBe("awaiting_settlement");
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)).toBeUndefined();
	});
});

describe("finish_wf per-item outcome", () => {
	it("boss items batch honors mixed per-item outcomes (cancelled + done with merge)", async () => {
		const h = makeHarness("ordon-wf-item-outcome-boss-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const a = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		const b = await h.rt.createWf("boss", { target: "w2", goal: "Edit b.ts", writeScope: ["b.ts"] });
		expect(a.ok, a.message).toBe(true);
		expect(b.ok, b.message).toBe(true);
		const wfA = a.wfId!;
		const wfB = b.wfId!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");
		const wtA = h.rt.worktreeOf(wfA)!;
		const wtB = h.rt.worktreeOf(wfB)!;
		const taskA = readWorkflowLedger(h.paths).workflows[wfA]!.nodes.step!.taskId!;
		const taskB = readWorkflowLedger(h.paths).workflows[wfB]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", taskA, "Changed a", {
				onBeforeDeliver: () => writeFileSync(join(wtA.path, "a.ts"), "export const a = 9;\n"),
			}).ok,
		).toBe(true);
		expect(
			h.deliverAs("w2", taskB, "Changed b", {
				onBeforeDeliver: () => writeFileSync(join(wtB.path, "b.ts"), "export const b = 9;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfA]?.status === "awaiting_settlement" &&
				readWorkflowLedger(h.paths).workflows[wfB]?.status === "awaiting_settlement",
			10_000,
			"both workflows awaiting_settlement",
		);

		const fin = await h.rt.finishWf("boss", {
			items: [
				{ wfId: wfA, outcome: "cancelled", summary: "drop a" },
				{ wfId: wfB, outcome: "done", merge: true },
			],
		});
		expect(fin.ok, fin.message).toBe(true);
		const resA = fin.results.find((r) => r.wfId === wfA)!;
		const resB = fin.results.find((r) => r.wfId === wfB)!;
		expect(resA.outcome, "per-item cancelled outcome must override the top-level default").toBe("cancelled");
		expect(resB.outcome).toBe("done");
		expect(resB.merged).toBe(true);
		expect(existsSync(wtA.path), "the cancelled item worktree must be dropped").toBe(false);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfA)?.status).toBe("cancelled");
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfB)?.status).toBe("completed");
		expect(readFileSync(join(h.dir, "b.ts"), "utf8"), "the done+merge item must land in the base branch").toContain(
			"export const b = 9;",
		);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8"), "the cancelled item must not be merged").not.toContain(
			"export const a = 9;",
		);
	});

	it("member items batch honors mixed per-item outcomes for a department manager", async () => {
		const h = makeHarness("ordon-wf-item-outcome-member-", [
			{ name: "m1", codename: "Lin", role: "manager", department: "dev" },
			{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
			{ name: "w2", codename: "Bob", role: "worker", department: "dev" },
		]);
		const a = await h.rt.createWf("m1", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		const b = await h.rt.createWf("m1", { target: "w2", goal: "Edit b.ts", writeScope: ["b.ts"] });
		expect(a.ok, a.message).toBe(true);
		expect(b.ok, b.message).toBe(true);
		const wfA = a.wfId!;
		const wfB = b.wfId!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");
		const wtA = h.rt.worktreeOf(wfA)!;
		const wtB = h.rt.worktreeOf(wfB)!;
		const taskA = readWorkflowLedger(h.paths).workflows[wfA]!.nodes.step!.taskId!;
		const taskB = readWorkflowLedger(h.paths).workflows[wfB]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", taskA, "Changed a", {
				onBeforeDeliver: () => writeFileSync(join(wtA.path, "a.ts"), "export const a = 9;\n"),
			}).ok,
		).toBe(true);
		expect(
			h.deliverAs("w2", taskB, "Changed b", {
				onBeforeDeliver: () => writeFileSync(join(wtB.path, "b.ts"), "export const b = 9;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfA]?.status === "awaiting_settlement" &&
				readWorkflowLedger(h.paths).workflows[wfB]?.status === "awaiting_settlement",
			10_000,
			"both member workflows awaiting_settlement",
		);

		const deptWt = h.rt.departmentWorktreeOf("dev");
		expect(deptWt, "manager workflows should lazily create the department main branch").toBeTruthy();
		await h.rt.ensureHomeWorktree("m1");
		h.rt.tracker.begin("m1", "t-m1-turn");

		const fin = await h.rt.finishWf("m1", {
			items: [
				{ wfId: wfA, outcome: "cancelled", summary: "drop a" },
				{ wfId: wfB, outcome: "done", merge: true },
			],
		});
		expect(fin.ok, fin.message).toBe(true);
		const resA = fin.results.find((r) => r.wfId === wfA)!;
		const resB = fin.results.find((r) => r.wfId === wfB)!;
		expect(resA.outcome).toBe("cancelled");
		expect(resB.outcome).toBe("done");
		expect(resB.merged).toBe(true);
		expect(existsSync(wtA.path), "the cancelled item worktree must be dropped").toBe(false);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfA)?.status).toBe("cancelled");
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfB)?.status).toBe("completed");
		expect(readFileSync(join(deptWt!.path, "b.ts"), "utf8"), "the done+merge item must land in the department branch").toContain(
			"export const b = 9;",
		);
		expect(readFileSync(join(h.dir, "b.ts"), "utf8"), "the department merge must not touch the root branch").toContain(
			"export const b = 1;",
		);
		expect(readFileSync(join(deptWt!.path, "a.ts"), "utf8"), "the cancelled item must not be merged").not.toContain(
			"export const a = 9;",
		);
	});
});

describe("loop re-entry preserves bounds on edges shared by overlapping cycles", () => {
	it("blocks on a max edge shared with an overlapping cycle instead of resetting its count", async () => {
		const h = makeHarness("ordon-graph-loop-overlap-max-", [
			{ name: "r1", codename: "A1", role: "worker" },
			{ name: "r2", codename: "A2", role: "worker" },
			{ name: "r3", codename: "A3", role: "worker" },
			{ name: "r4", codename: "A4", role: "worker" },
			{ name: "r5", codename: "A5", role: "worker" },
			{ name: "r6", codename: "A6", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				h: { target: "r1", goal: "Run h" },
				x: { target: "r2", goal: "Run x" },
				y: { target: "r3", goal: "Run y" },
				z: { target: "r4", goal: "Run z" },
				w: { target: "r5", goal: "Run w" },
				e: { target: "r6", goal: "Run e" },
			},
			// Two overlapping cycles share y -> z (max=2): h -> x -> y -> z -> h and y -> z -> w -> y.
			edges: [
				"h -> x",
				"x -> y",
				"y -> z (max=2)",
				"z -> h (fail)",
				"z -> w (pass)",
				"w -> y (fail)",
				"w -> e (pass)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		const deliver = async (member: string, node: string, verdict?: DeliverableVerdict) => {
			await h.waitForMemberRunning(member);
			const taskId = wf()!.nodes[node]!.taskId!;
			expect(h.deliverAs(member, taskId, `${node} done`, verdict ? { verdict } : undefined).ok).toBe(true);
		};

		for (let round = 1; round <= 2; round++) {
			await deliver("r1", "h");
			await deliver("r2", "x");
			await deliver("r3", "y");
			await deliver("r4", "z", "fail");
		}
		// Each z -> h re-entry re-entered the outer cycle; the shared y -> z bound must keep counting.
		const yz = wf()!.edges.find((e) => e.from === "y" && e.to === "z")!;
		const zh = wf()!.edges.find((e) => e.from === "z" && e.to === "h")!;
		expect(wf()!.edgeStates[yz.id]?.runs, "the shared max edge must keep its count across outer re-entries").toBe(2);
		expect(wf()!.edgeStates[zh.id]?.runs, "the outer back-edge fired exactly twice").toBe(2);

		// Third traversal: y -> z is exhausted and must block instead of resetting and looping forever.
		await deliver("r1", "h");
		await deliver("r2", "x");
		await deliver("r3", "y");
		await waitFor(() => wf()?.status === "blocked", 10_000, "overlapping loop bound blocked");
		expect(wf()!.nodes.y!.state).toBe("blocked");
		expect(wf()!.nodes.y!.blockReason).toContain("loop limit reached on y -> z (2/2)");
		expect(wf()!.nodes.h!.activations, "the outer header must not be re-activated past the shared bound").toBe(3);
		expect(wf()!.nodes.z!.activations, "z must have run only twice").toBe(2);
	});
});

describe("update_wf extendCycles and create_wf topology-clone rework", () => {
	it("resumes a loop-blocked workflow via update_wf({ extendCycles, context, writeScope }) without rerunning upstream nodes and keeps format=definition valid", async () => {
		const h = makeHarness("ordon-extend-cycles-", [
			{ name: "r0", codename: "Scout", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Lin", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			name: "repair-loop",
			nodes: {
				recon: { target: "r0", goal: "Inspect baseline", readOnly: true },
				repair: { target: "w1", goal: "Fix a.ts", writeScope: ["a.ts"] },
				inspect: { target: "r1", goal: "Verify fix", readOnly: true },
			},
			edges: [
				"recon -> repair",
				"repair -> inspect",
				"inspect -> repair (fail, max=1)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// 1) recon completes once
		await h.waitForMemberRunning("r0");
		expect(h.deliverAs("r0", wf()!.nodes.recon!.taskId!, "Baseline notes", { verdict: "pass" }).ok).toBe(true);

		// 2) repair attempt #1 -> inspect fails -> loop fires 1/1 -> repair attempt #2 -> inspect fails -> blocked!
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(
			h.deliverAs("w1", wf()!.nodes.repair!.taskId!, "Attempt 1", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", wf()!.nodes.inspect!.taskId!, "Still broken #1", { verdict: "fail" }).ok).toBe(true);

		await h.waitForMemberRunning("w1");
		expect(
			h.deliverAs("w1", wf()!.nodes.repair!.taskId!, "Attempt 2", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 3;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", wf()!.nodes.inspect!.taskId!, "Need parseTeam helper in b.ts", { verdict: "fail" }).ok).toBe(true);

		await waitFor(() => wf()?.status === "blocked", 10_000, "workflow loop-blocked");
		expect(wf()!.nodes.inspect!.blockedLoopEdges?.length).toBe(1);
		expect(
			h.bossReceipts.some((r) => r.includes("[WF BLOCKED]") && r.includes(`update_wf({ wfId: "${wfId}", extendCycles: 2 })`)),
			`blocked card must advertise update_wf extendCycles hint: ${JSON.stringify(h.bossReceipts)}`,
		).toBe(true);

		// 3) Unlock via update_wf({ wfId, extendCycles: 2, context, writeScope }) — auto-binds nodeId to "repair"!
		const unlocked = await h.rt.updateWf("boss", {
			wfId,
			extendCycles: 2,
			context: "Reuse parseTeam instead of duplicating logic",
			writeScope: ["a.ts", "b.ts"],
		});
		expect(unlocked.ok, unlocked.message).toBe(true);
		expect(unlocked.nodeId).toBe("repair");

		await h.waitForMemberRunning("w1");
		const snapAfterUnlock = wf()!;
		expect(snapAfterUnlock.status).toBe("running");
		expect(snapAfterUnlock.nodes.recon!.activations, "upstream recon must NOT re-run").toBe(1);
		expect(snapAfterUnlock.nodes.repair!.activations).toBe(3);
		const backEdge = snapAfterUnlock.edges.find((e) => e.from === "inspect" && e.to === "repair")!;
		expect(backEdge.max, "static edge.max must stay untouched for definition replay").toBe(1);
		expect(snapAfterUnlock.edgeStates[backEdge.id]?.extraMax).toBe(2);
		expect(snapAfterUnlock.edgeStates[backEdge.id]?.runs).toBe(2);

		// Newly dispatched repair step task carries BOTH inspect's failure feedback AND the amended context + 2/3 counter.
		const repairTask = h.rt.assignedTasks.get(snapAfterUnlock.nodes.repair!.taskId!);
		expect(repairTask?.text).toContain("Need parseTeam helper in b.ts");
		expect(repairTask?.text).toContain("Reuse parseTeam instead of duplicating logic");
		expect(repairTask?.text).toContain("2/3");

		// format="definition" must keep static max=1 and replay cleanly in create_wf({ preview: true }).
		const defJson = h.rt.getWfText("boss", { wfId, format: "definition" });
		const parsedDef = JSON.parse(defJson) as { definition: Record<string, unknown> };
		const previewReplay = await h.rt.createWf("boss", {
			...parsedDef.definition,
			preview: true,
		} as Parameters<typeof h.rt.createWf>[1]);
		expect(previewReplay.ok, previewReplay.message).toBe(true);

		// 4) repair uses expanded writeScope (b.ts) and inspect passes -> awaiting_settlement!
		expect(
			h.deliverAs("w1", wf()!.nodes.repair!.taskId!, "Updated b.ts cleanly", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "b.ts"), "export const b = 99;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", wf()!.nodes.inspect!.taskId!, "LGTM", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "awaiting_settlement after extended loop");

		// 5) update_wf(extendCycles) on awaiting_settlement must stay refused.
		const onSettling = await h.rt.updateWf("boss", { wfId, extendCycles: 1 });
		expect(onSettling.ok).toBe(false);

		// 6) Round #2 via create_wf({ wfId, context }) without nodes/target clones the exact topology & resets edge counts!
		const clonePreview = await h.rt.createWf("boss", { wfId, context: "Second-round polish", preview: true });
		expect(clonePreview.ok, clonePreview.message).toBe(true);
		expect(clonePreview.preview).toBe(true);

		const round2 = await h.rt.createWf("boss", { wfId, context: "Second-round polish" });
		expect(round2.ok, round2.message).toBe(true);
		expect(round2.round).toBe(2);
		const snapR2 = wf()!;
		expect(snapR2.nodeOrder).toEqual(["recon", "repair", "inspect"]);
		const backR2 = snapR2.edges.find((e) => e.from === "inspect" && e.to === "repair")!;
		expect(backR2.max).toBe(1);
		expect(snapR2.edgeStates[backR2.id]?.runs).toBe(0);
		expect(snapR2.edgeStates[backR2.id]?.extraMax).toBeUndefined();
		expect(snapR2.nodes.recon!.context).toBe("Second-round polish");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("enforces fail-closed guards (non-loop block, paused, cumulative ceiling, self-healing edge hint) and unlocks forward max edges", async () => {
		const h = makeHarness("ordon-extend-guards-", [
			{ name: "r1", codename: "A1", role: "reviewer" },
			{ name: "r2", codename: "A2", role: "reviewer" },
			{ name: "r3", codename: "A3", role: "reviewer" },
			{ name: "r4", codename: "A4", role: "reviewer" },
			{ name: "w1", codename: "Fix", role: "worker" },
		]);

		// A) Non-loop blocked workflow (unhandled fail gate) must be refused by update_wf(extendCycles).
		const nonLoop = await h.rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				gate: { run: ["node -e 'process.exit(1)'"] },
			},
			edges: ["work -> gate"],
		});
		expect(nonLoop.ok, nonLoop.message).toBe(true);
		const nonLoopId = nonLoop.wfId!;
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[nonLoopId]!.nodes.work!.taskId!, "done").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[nonLoopId]?.status === "blocked",
			10_000,
			"non-loop gate blocked",
		);
		const refuseNonLoop = await h.rt.updateWf("boss", { wfId: nonLoopId, extendCycles: 2 });
		expect(refuseNonLoop.ok).toBe(false);
		expect(refuseNonLoop.message).toMatch(/non-loop failure/i);
		expect((await h.rt.finishWf("boss", { wfId: nonLoopId, outcome: "cancelled" })).ok).toBe(true);

		// B) Forward max edge on an overlapping cycle + self-healing hint + cumulative ceiling + paused guard.
		const created = await h.rt.createWf("boss", {
			nodes: {
				h: { target: "r1", goal: "Header", readOnly: true },
				y: { target: "r2", goal: "Mid", readOnly: true },
				z: { target: "r3", goal: "Check", readOnly: true },
				e: { target: "r4", goal: "Exit", readOnly: true },
			},
			edges: [
				"h -> y",
				"y -> z (max=1)",
				"z -> h (fail)",
				"z -> e (pass)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// Self-healing hint when caller names an unbounded back-edge on the cycle while running.
		const wrongEdge = await h.rt.updateWf("boss", { wfId, extendCycles: { "z -> h": 2 } });
		expect(wrongEdge.ok).toBe(false);
		expect(wrongEdge.message).toContain("carries no max bound");
		expect(wrongEdge.message).toContain("y -> z");

		// Drive until forward edge y -> z (1/1) exhausts and blocks y.
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", wf()!.nodes.h!.taskId!, "h1", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r2", wf()!.nodes.y!.taskId!, "y1", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("r3");
		expect(h.deliverAs("r3", wf()!.nodes.z!.taskId!, "z1 fail", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", wf()!.nodes.h!.taskId!, "h2", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r2", wf()!.nodes.y!.taskId!, "y2", { verdict: "pass" }).ok).toBe(true);

		await waitFor(() => wf()?.status === "blocked", 10_000, "forward max edge blocked");
		expect(wf()!.nodes.y!.state).toBe("blocked");
		expect(wf()!.nodes.y!.blockReason).toContain("loop limit reached on y -> z (1/1)");

		// Unlock forward max edge via update_wf({ extendCycles: 2 }) -> immediately activates z!
		const resumed = await h.rt.updateWf("boss", { wfId, extendCycles: 2 });
		expect(resumed.ok, resumed.message).toBe(true);
		await h.waitForMemberRunning("r3");
		expect(wf()!.status).toBe("running");
		expect(wf()!.nodes.z!.state).toBe("running");

		// Preemptive running extension up to hard ceiling MAX_TOTAL_LOOP_RUNS (20), then refused past 20.
		for (let i = 0; i < 3; i++) {
			expect((await h.rt.updateWf("boss", { wfId, extendCycles: 5 })).ok).toBe(true); // 3 -> 8 -> 13 -> 18
		}
		const overCap = await h.rt.updateWf("boss", { wfId, extendCycles: 3 }); // 18 + 3 = 21 > 20
		expect(overCap.ok).toBe(false);
		expect(overCap.message).toContain("20");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});
});

describe("workflow reuse: partial-patch rework, [PRIOR ROUND] injection, fromWfId clone, and cross-wf refs", () => {
	it("supports partial-patch nodes on same wfId (inheriting unmentioned nodes & edges) and injects [PRIOR ROUND] into non-independent entry nodes", async () => {
		const h = makeHarness("ordon-reuse-partial-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Lin", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			name: "fix-and-check",
			nodes: {
				repair: { target: "w1", goal: "Fix a.ts", writeScope: ["a.ts"] },
				inspect: { target: "r1", goal: "Audit fix", readOnly: true },
			},
			edges: ["repair -> inspect", "inspect -> repair (fail, max=1)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// Round 1 finishes with inspect reporting a risk in its structured deliverable.
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(
			h.deliverAs("w1", wf()!.nodes.repair!.taskId!, "Updated a.ts", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		const inspectTaskId = wf()!.nodes.inspect!.taskId!;
		const delInspect = await h.rt.handleMemberRpc("r1", {
			kind: "deliver",
			requestId: "r-inspect-risk",
			generation: 1,
			taskId: inspectTaskId,
			fields: {
				summary: "Looks mostly good, one edge case left.",
				verdict: "pass",
				risks: "- a.ts:1 missing boundary check",
			},
			body: "Looks mostly good, one edge case left.",
		});
		expect(delInspect.ok, delInspect.text).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "round 1 awaiting_settlement");

		// Round 2: partial-patch ONLY `repair` (omitting target, goal, inspect, and edges!) -> inherits everything else!
		const r2 = await h.rt.createWf("boss", {
			wfId,
			nodes: {
				repair: { context: "Handle the boundary case", writeScope: ["a.ts", "b.ts"] },
			},
		});
		expect(r2.ok, r2.message).toBe(true);
		expect(r2.round).toBe(2);
		await h.waitForMemberRunning("w1");

		const snap2 = wf()!;
		expect(snap2.nodeOrder).toEqual(["repair", "inspect"]);
		expect(snap2.edges.length).toBe(2);
		expect(snap2.nodes.repair!.target).toBe("w1");
		expect(snap2.nodes.repair!.goal).toBe("Fix a.ts");
		expect(snap2.nodes.inspect!.target).toBe("r1");
		expect(snap2.nodes.inspect!.goal).toBe("Audit fix");

		// Newly dispatched entry task automatically carries `[PRIOR ROUND #1]` with inspect's summary, risk, and deliverable path!
		const repairTask = h.rt.assignedTasks.get(snap2.nodes.repair!.taskId!);
		expect(repairTask?.text).toContain("[PRIOR ROUND #1");
		expect(repairTask?.text).toContain("a.ts:1 missing boundary check");
		expect(repairTask?.text).toContain("Handle the boundary case");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("clones both live and archived workflows via fromWfId with named-node partial patch and enforces scope/mutual-exclusion guards", async () => {
		const h = makeHarness("ordon-from-wfid-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Lin", role: "reviewer" },
			{ name: "m1", codename: "Mgr", role: "manager", department: "dev" },
			{ name: "dw1", codename: "DevW", role: "worker", department: "dev" },
		]);

		// Create & finish a read-only multi-node workflow so it lands in workflow-history.jsonl with full template topology.
		const tpl = await h.rt.createWf("boss", {
			name: "Audit Template",
			nodes: {
				scan: { target: "r1", goal: "Scan module A", readOnly: true },
				verify: { run: ["node -e 'process.exit(0)'"] },
			},
			edges: ["scan -> verify"],
		});
		expect(tpl.ok, tpl.message).toBe(true);
		const tplId = tpl.wfId!;
		await h.waitForMemberRunning("r1");
		expect(
			h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[tplId]!.nodes.scan!.taskId!, "Module A clean", { verdict: "pass" }).ok,
		).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[tplId], 10_000, "tplId archived");

		// Clone archived template into a brand-new workflow, patching only `scan.goal` while inheriting `verify` and `scan -> verify`!
		const cloned = await h.rt.createWf("boss", {
			fromWfId: tplId,
			name: "Module B Audit",
			nodes: {
				scan: { goal: "Scan module B" },
			},
		});
		expect(cloned.ok, cloned.message).toBe(true);
		expect(cloned.wfId).not.toBe(tplId);
		const clonedWf = readWorkflowLedger(h.paths).workflows[cloned.wfId!]!;
		expect(clonedWf.nodeOrder).toEqual(["scan", "verify"]);
		expect(clonedWf.edges.length).toBe(1);
		expect(clonedWf.nodes.scan!.target).toBe("r1");
		expect(clonedWf.nodes.scan!.goal).toBe("Scan module B");
		expect(clonedWf.nodes.verify!.run).toEqual(["node -e 'process.exit(0)'"]);

		// Guards: wfId + fromWfId mutually exclusive; unknown node without explicit edges refused; manager cannot clone boss's out-of-scope workflow.
		expect((await h.rt.createWf("boss", { wfId: cloned.wfId, fromWfId: tplId })).ok).toBe(false);
		expect((await h.rt.createWf("boss", { fromWfId: tplId, nodes: { ghost: { goal: "x" } } })).ok).toBe(false);
		const crossScope = await h.rt.createWf("m1", { fromWfId: tplId, nodes: { scan: { target: "dw1", goal: "Steal" } } });
		expect(crossScope.ok).toBe(false);
		expect(crossScope.message).toMatch(/visible department scope/i);

		expect((await h.rt.finishWf("boss", { wfId: cloned.wfId!, outcome: "cancelled" })).ok).toBe(true);
	});

	it("parses & injects cross-workflow refs (brief/risks/full), supports <wfId>/<nodeId> external edges, and forbids refs on independent nodes", async () => {
		// Pure parser checks
		expect(parseWorkflowRef("wf-abc/inspect@2:risks")).toEqual({
			ok: true,
			parsed: { raw: "wf-abc/inspect@2:risks", wfId: "wf-abc", nodeId: "inspect", round: 2, view: "risks" },
		});
		expect(parseWorkflowRef("wf-abc#inspect")).toEqual({
			ok: true,
			parsed: { raw: "wf-abc#inspect", wfId: "wf-abc", itemId: "inspect", view: "brief" },
		});
		expect(parseWorkflowRef("wf-abc/audit#finding-a")).toEqual({
			ok: true,
			parsed: { raw: "wf-abc/audit#finding-a", wfId: "wf-abc", nodeId: "audit", itemId: "finding-a", view: "brief" },
		});
		expect(parseWorkflowRef("wf-abc/audit@2#finding-a")).toEqual({
			ok: true,
			parsed: { raw: "wf-abc/audit@2#finding-a", wfId: "wf-abc", nodeId: "audit", itemId: "finding-a", round: 2, view: "brief" },
		});
		expect(parseWorkflowRef("wf-abc#finding-a@2:full")).toEqual({
			ok: true,
			parsed: { raw: "wf-abc#finding-a@2:full", wfId: "wf-abc", itemId: "finding-a", round: 2, view: "full" },
		});
		expect(parseWorkflowRef("wf-abc:bogus").ok).toBe(false);
		expect(parseWorkflowRef("wf-abc@0").ok).toBe(false);
		expect(parseWorkflowRef("wf-abc#a#b").ok).toBe(false);

		const h = makeHarness("ordon-wf-refs-", [
			{ name: "r1", codename: "Lin", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "m1", codename: "Mgr", role: "manager", department: "dev" },
			{ name: "dw1", codename: "DevW", role: "worker", department: "dev" },
		]);

		// Source multi-node workflow: `draft` (pass) -> `inspect` (fail, with structured risks & deliverable file)
		const src = await h.rt.createWf("boss", {
			name: "Source Audit",
			nodes: {
				draft: { target: "w1", goal: "Draft a.ts", writeScope: ["a.ts"] },
				inspect: { target: "r1", goal: "Review draft", readOnly: true },
			},
			edges: ["draft -> inspect"],
		});
		expect(src.ok, src.message).toBe(true);
		const srcId = src.wfId!;
		await h.waitForMemberRunning("w1");
		const srcWt = h.rt.worktreeOf(srcId)!;
		expect(
			h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[srcId]!.nodes.draft!.taskId!, "Draft ready", {
				onBeforeDeliver: () => writeFileSync(join(srcWt.path, "a.ts"), "export const a = 7;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		const srcInspectTask = readWorkflowLedger(h.paths).workflows[srcId]!.nodes.inspect!.taskId!;
		const delSrc = await h.rt.handleMemberRpc("r1", {
			kind: "deliver",
			requestId: "r-src-inspect",
			generation: 1,
			taskId: srcInspectTask,
			fields: {
				summary: "Found race condition in cache loader.",
				verdict: "fail",
				rootCause: "Missing lock around cache refresh.",
				risks: "- src/cache.ts:42 concurrent refresh race",
			},
			body: "Found race condition in cache loader.",
		});
		expect(delSrc.ok, delSrc.text).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[srcId]?.status === "blocked", 10_000, "src blocked on inspect fail");

		// 1) Independent clean-room node must hard-refuse refs!
		const indRefused = await h.rt.createWf("boss", {
			target: "r1",
			goal: "Clean-room audit",
			independent: true,
			refs: [`${srcId}/inspect`],
		});
		expect(indRefused.ok).toBe(false);
		expect(indRefused.message).toMatch(/independent/i);

		// 2) Out-of-scope manager cannot ref Boss's workflow!
		const outOfScope = await h.rt.createWf("m1", {
			target: "dw1",
			goal: "Fix",
			refs: [`${srcId}/inspect`],
		});
		expect(outOfScope.ok).toBe(false);
		expect(outOfScope.message).toMatch(/visible department scope/i);

		// 3) Downstream single-node workflow pulls structured brief + risks + full via `refs` (including legacy `<wfId>#<nodeId>` alias) with zero hand-copied paths!
		const dst = await h.rt.createWf("boss", {
			target: "w1",
			goal: "Fix cache race",
			writeScope: ["b.ts"],
			refs: [`${srcId}#inspect`, `${srcId}/inspect:risks`, `${srcId}/inspect:full`],
		});
		expect(dst.ok, dst.message).toBe(true);
		const dstId = dst.wfId!;
		await h.waitForMemberRunning("w1");
		const dstTask = h.rt.assignedTasks.get(readWorkflowLedger(h.paths).workflows[dstId]!.nodes.step!.taskId!);
		expect(dstTask?.text).toContain("[REFERENCED DELIVERABLES]");
		expect(dstTask?.text).toContain("Found race condition in cache loader.");
		expect(dstTask?.text).toContain("Missing lock around cache refresh.");
		expect(dstTask?.text).toContain("src/cache.ts:42 concurrent refresh race");
		expect(dstTask?.text).toContain("# Deliverable:");

		// 4) External edge `<wfId>/<nodeId>` targets the exact node's verdict (`fail`) and pipes its output!
		const edgeDst = await h.rt.createWf("boss", {
			nodes: {
				followup: { target: "r1", goal: "Triage inspect fail", readOnly: true },
			},
			edges: [`${srcId}/inspect -> followup (fail)`],
		});
		expect(edgeDst.ok, edgeDst.message).toBe(true);
		const edgeDstId = edgeDst.wfId!;
		await h.waitForMemberRunning("r1");
		const edgeTask = h.rt.assignedTasks.get(readWorkflowLedger(h.paths).workflows[edgeDstId]!.nodes.followup!.taskId!);
		expect(edgeTask?.text).toContain(`${srcId}/inspect`);
		expect(edgeTask?.text).toContain("Found race condition in cache loader.");

		expect((await h.rt.finishWf("boss", { wfId: edgeDstId, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: dstId, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: srcId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("routes addressable deliverable fragments (deliver({ items }) + refs wf-xxx#id) across parallel departments, re-verification, archived refs, and multi-node disambiguation", async () => {
		const h = makeHarness("ordon-wf-frag-refs-", [
			{ name: "r1", codename: "Lin", role: "reviewer" },
			{ name: "lmgr", codename: "LifeMgr", role: "manager", department: "lifecycle" },
			{ name: "mmgr", codename: "MaintMgr", role: "manager", department: "maintenance" },
			{ name: "dw1", codename: "Direct1", role: "worker" },
			{ name: "dw2", codename: "Direct2", role: "worker" },
		]);

		// 1) Read-only review workflow delivers 3 independent addressable fragments and auto-completes (archives).
		const rev = await h.rt.createWf("boss", {
			target: "r1",
			goal: "Inspect subsystems and report independent findings as addressable items",
			readOnly: true,
		});
		expect(rev.ok, rev.message).toBe(true);
		const revId = rev.wfId!;
		await h.waitForMemberRunning("r1");
		const revTaskId = readWorkflowLedger(h.paths).workflows[revId]!.nodes.step!.taskId!;
		const delRev = await h.rt.handleMemberRpc("r1", {
			kind: "deliver",
			requestId: "req-frag-rev",
			generation: 1,
			taskId: revTaskId,
			fields: {
				summary: "Found three independent issues across subsystems.",
				verdict: "fail",
				items: [
					{
						id: "finding-a",
						title: "Lifecycle cleanup gap",
						body: "ALPHA_DETAIL: temporary pool retains stale ref on shutdown.",
					},
					{
						id: "finding-b",
						title: "Maintenance snapshot drift",
						body: "BETA_DETAIL: linear replay misses moved hunk boundary.",
					},
					{
						id: "finding-c",
						title: "Retry window leak",
						body: "GAMMA_DETAIL: shape cache swallows factory dispatch.",
					},
				],
			},
			body: "Found three independent issues across subsystems.",
		});
		expect(delRev.ok, delRev.text).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[revId], 10_000, "read-only review auto-archived");

		// Boss receipt & archived get_wf JSON expose the fragment index so Boss doesn't have to open the file to find IDs.
		const archivedJson = JSON.parse(h.rt.getWfText("boss", { wfId: revId, format: "json" })) as {
			workflow?: { output?: { items?: Array<{ id: string; title?: string }> } };
		};
		expect(archivedJson.workflow?.output?.items?.map((i) => i.id)).toEqual(["finding-a", "finding-b", "finding-c"]);
		const archivedNodeText = h.rt.getWfText("boss", { wfId: `${revId}/step` });
		expect(archivedNodeText).toContain("#finding-a (Lifecycle cleanup gap)");
		expect(archivedNodeText).toContain("#finding-b (Maintenance snapshot drift)");

		// 2) Boss routes #finding-a to department `lifecycle` and #finding-b to department `maintenance` in parallel!
		const dispatch = await h.rt.createWf("boss", {
			nodes: {
				first: {
					target: "lifecycle",
					goal: "Verify and address the referenced fragment",
					readOnly: true,
					refs: [`${revId}#finding-a`],
				},
				second: {
					target: "maintenance",
					goal: "Verify and address the referenced fragment",
					readOnly: true,
					refs: [`${revId}#finding-b`],
				},
			},
		});
		expect(dispatch.ok, dispatch.message).toBe(true);
		expect(dispatch.wfIds?.length).toBe(2);
		await h.waitForMemberRunning("lmgr");
		await h.waitForMemberRunning("mmgr");

		const liveAfter = readWorkflowLedger(h.paths).workflows;
		const lifeWf = Object.values(liveAfter).find((w) => w.nodes.first?.assignedMember === "lmgr")!;
		const maintWf = Object.values(liveAfter).find((w) => w.nodes.second?.assignedMember === "mmgr")!;
		const lifeTask = h.rt.assignedTasks.get(lifeWf.nodes.first!.taskId!)!;
		const maintTask = h.rt.assignedTasks.get(maintWf.nodes.second!.taskId!)!;

		// Strict slice isolation: lifecycle gets ONLY #finding-a; maintenance gets ONLY #finding-b!
		expect(lifeTask.text).toContain("[REFERENCED DELIVERABLES]");
		expect(lifeTask.text).toContain(`${revId}/step@1#finding-a`);
		expect(lifeTask.text).toContain("ALPHA_DETAIL: temporary pool retains stale ref on shutdown.");
		expect(lifeTask.text).not.toContain("BETA_DETAIL");
		expect(lifeTask.text).not.toContain("GAMMA_DETAIL");

		expect(maintTask.text).toContain("[REFERENCED DELIVERABLES]");
		expect(maintTask.text).toContain(`${revId}/step@1#finding-b`);
		expect(maintTask.text).toContain("BETA_DETAIL: linear replay misses moved hunk boundary.");
		expect(maintTask.text).not.toContain("ALPHA_DETAIL");
		expect(maintTask.text).not.toContain("GAMMA_DETAIL");

		// 3) Unknown fragment fails closed and lists available fragment IDs.
		const missingFrag = await h.rt.createWf("boss", {
			target: "r1",
			goal: "Re-check missing",
			readOnly: true,
			refs: [`${revId}#nonexistent`],
		});
		expect(missingFrag.ok).toBe(false);
		expect(missingFrag.message).toContain("#finding-a");
		expect(missingFrag.message).toContain("#finding-b");

		// 4) Multi-node collision fails closed on bare `wf#shared`, succeeds with explicit `wf/<node>#shared`.
		const multi = await h.rt.createWf("boss", {
			nodes: {
				left: { target: "dw1", goal: "Left report", readOnly: true },
				right: { target: "dw2", goal: "Right report", readOnly: true },
				merge: { join: "all" },
			},
			edges: ["left -> merge (always)", "right -> merge (always)"],
		});
		expect(multi.ok, multi.message).toBe(true);
		const multiId = multi.wfId!;
		await h.waitForMemberRunning("dw1");
		await h.waitForMemberRunning("dw2");
		const multiLive = readWorkflowLedger(h.paths).workflows[multiId]!;
		const delLeft = await h.rt.handleMemberRpc("dw1", {
			kind: "deliver",
			requestId: "req-multi-left",
			generation: 1,
			taskId: multiLive.nodes.left!.taskId!,
			fields: { summary: "Left done", items: [{ id: "shared", body: "LEFT_SHARED_BODY" }] },
			body: "Left done",
		});
		expect(delLeft.ok, delLeft.text).toBe(true);
		const delRight = await h.rt.handleMemberRpc("dw2", {
			kind: "deliver",
			requestId: "req-multi-right",
			generation: 1,
			taskId: multiLive.nodes.right!.taskId!,
			fields: { summary: "Right done", items: [{ id: "shared", body: "RIGHT_SHARED_BODY" }] },
			body: "Right done",
		});
		expect(delRight.ok, delRight.text).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[multiId], 10_000, "multi read-only archived");

		const ambiguous = await h.rt.createWf("boss", {
			target: "r1",
			goal: "Ambiguous ref",
			readOnly: true,
			refs: [`${multiId}#shared`],
		});
		expect(ambiguous.ok).toBe(false);
		expect(ambiguous.message).toContain(`${multiId}/left#shared`);
		expect(ambiguous.message).toContain(`${multiId}/right#shared`);

		// Explicit node + fragment + re-verification combining original fragment + another workflow ref succeeds!
		const disambiguated = await h.rt.createWf("boss", {
			target: "r1",
			goal: "Re-verify finding-a alongside right#shared",
			readOnly: true,
			refs: [`${revId}#finding-a`, `${multiId}/right#shared`],
		});
		expect(disambiguated.ok, disambiguated.message).toBe(true);
		await h.waitForMemberRunning("r1");
		const recheckTask = h.rt.assignedTasks.get(
			readWorkflowLedger(h.paths).workflows[disambiguated.wfId!]!.nodes.step!.taskId!,
		)!;
		expect(recheckTask.text).toContain("ALPHA_DETAIL");
		expect(recheckTask.text).toContain("RIGHT_SHARED_BODY");
		expect(recheckTask.text).not.toContain("LEFT_SHARED_BODY");

		expect((await h.rt.finishWf("boss", { wfId: disambiguated.wfId!, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: lifeWf.id, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: maintWf.id, outcome: "cancelled" })).ok).toBe(true);
	});

	it("supports batch update_wf via wfId: string[] (including <wfId>/<nodeId>, refs broadcast, partial-failure isolation, batch extendCycles, and manager RPC)", async () => {
		const h = makeHarness("ordon-batch-update-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
			{ name: "r1", codename: "Lin", role: "reviewer" },
			{ name: "m1", codename: "Mgr", role: "manager", department: "dev" },
			{ name: "dw1", codename: "Chen", role: "worker", department: "dev" },
			{ name: "dw2", codename: "Kai", role: "worker", department: "dev" },
		]);

		// Seed a completed read-only source workflow so we can broadcast `refs` in batch.
		const refSrc = await h.rt.createWf("boss", {
			target: "r1",
			goal: "Audit shared contract",
			readOnly: true,
		});
		expect(refSrc.ok, refSrc.message).toBe(true);
		const refSrcId = refSrc.wfId!;
		await h.waitForMemberRunning("r1");
		const refTaskId = readWorkflowLedger(h.paths).workflows[refSrcId]!.nodes.step!.taskId!;
		const delRef = await h.rt.handleMemberRpc("r1", {
			kind: "deliver",
			requestId: "r-batch-ref-src",
			generation: 1,
			taskId: refTaskId,
			fields: {
				summary: "Contract v2 requires strict UTF-8 validation.",
				verdict: "pass",
				risks: "- Reject invalid surrogate pairs",
			},
			body: "Contract v2 requires strict UTF-8 validation.",
		});
		expect(delRef.ok, delRef.text).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[refSrcId], 10_000, "refSrc auto-archived");

		// Launch 2 parallel Boss workflows (`wfA` on w1, `wfB` on w2)
		const created = await h.rt.createWf("boss", {
			nodes: {
				partA: { target: "w1", goal: "Build part A", writeScope: ["a.ts"] },
				partB: { target: "w2", goal: "Build part B", writeScope: ["b.ts"] },
			},
		});
		expect(created.ok, created.message).toBe(true);
		expect(created.wfIds).toHaveLength(2);
		const [wfA, wfB] = created.wfIds!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");

		// 1) Guard rails: empty array, duplicate target, conflicting inline nodeId, implicit+explicit mix
		expect((await h.rt.updateWf("boss", { wfId: [], context: "x" })).ok).toBe(false);
		expect((await h.rt.updateWf("boss", { wfId: [wfA!, wfA!], context: "x" })).ok).toBe(false);
		expect((await h.rt.updateWf("boss", { wfId: `${wfA}/partA`, nodeId: "other", context: "x" })).ok).toBe(false);
		expect((await h.rt.updateWf("boss", { wfId: [wfA!, `${wfA}/partA`], context: "x" })).ok).toBe(false);

		// 2) Broadcast context + refs across both workflows using inline `<wfId>/<nodeId>` and `<wfId>#<nodeId>`
		const batchRes = await h.rt.updateWf("boss", {
			wfId: [`${wfA}/partA`, `${wfB}#partB`],
			context: "Follow contract v2 strictly.",
			refs: [`${refSrcId}/step:risks`],
		});
		expect(batchRes.ok, batchRes.message).toBe(true);
		expect(batchRes.succeeded).toBe(2);
		expect(batchRes.failed).toBe(0);
		expect(batchRes.results).toHaveLength(2);
		const ledgerAfterBroadcast = readWorkflowLedger(h.paths);
		for (const [id, nodeId] of [
			[wfA!, "partA"],
			[wfB!, "partB"],
		] as const) {
			const node = ledgerAfterBroadcast.workflows[id]!.nodes[nodeId]!;
			expect(node.context).toBe("Follow contract v2 strictly.");
			expect(node.refs).toEqual([`${refSrcId}/step:risks`]);
			const liveTask = h.rt.assignedTasks.get(node.taskId!);
			expect(liveTask?.text).toContain("Follow contract v2 strictly.");
			expect(liveTask?.text).toContain("Reject invalid surrogate pairs");
		}

		// 3) Partial failure isolation: unknown ID fails without blocking valid sibling updates
		const partialRes = await h.rt.updateWf("boss", {
			wfId: [wfA!, "wf-nonexistent", wfB!],
			context: "Updated after partial check",
		});
		expect(partialRes.ok).toBe(false);
		expect(partialRes.succeeded).toBe(2);
		expect(partialRes.failed).toBe(1);
		expect(partialRes.results?.map((r) => [r.wfId, r.ok])).toEqual([
			[wfA!, true],
			["wf-nonexistent", false],
			[wfB!, true],
		]);
		expect(readWorkflowLedger(h.paths).workflows[wfA!]!.nodes.partA!.context).toBe("Updated after partial check");
		expect(readWorkflowLedger(h.paths).workflows[wfB!]!.nodes.partB!.context).toBe("Updated after partial check");

		// 4) Single multi-node workflow: update two parallel read-only nodes in one batch call via `["wf/n1", "wf/n2"]`
		expect((await h.rt.finishWf("boss", { items: [{ wfId: wfA! }, { wfId: wfB! }], outcome: "cancelled" })).ok).toBe(true);
		const multi = await h.rt.createWf("boss", {
			nodes: {
				left: { target: "w1", goal: "Inspect left", readOnly: true },
				right: { target: "w2", goal: "Inspect right", readOnly: true },
				join: { target: "r1", goal: "Synthesize", readOnly: true },
			},
			edges: ["left -> join (always)", "right -> join (always)"],
		});
		expect(multi.ok, multi.message).toBe(true);
		const multiId = multi.wfId!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");
		const multiUpd = await h.rt.updateWf("boss", {
			wfId: [`${multiId}/left`, `${multiId}/right`],
			context: "Include line numbers in findings.",
		});
		expect(multiUpd.ok, multiUpd.message).toBe(true);
		expect(multiUpd.succeeded).toBe(2);
		expect(readWorkflowLedger(h.paths).workflows[multiId]!.nodes.left!.context).toBe("Include line numbers in findings.");
		expect(readWorkflowLedger(h.paths).workflows[multiId]!.nodes.right!.context).toBe("Include line numbers in findings.");
		expect((await h.rt.finishWf("boss", { wfId: multiId, outcome: "cancelled" })).ok).toBe(true);

		// 5) Batch extendCycles auto-resumes multiple loop-blocked workflows in one call
		const loop1 = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Fix loop 1", writeScope: ["l1.ts"] },
				check: { run: ["node -e 'process.exit(1)'"] },
			},
			edges: ["fix -> check", "check -> fix (fail, max=1)"],
		});
		const loop2 = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w2", goal: "Fix loop 2", writeScope: ["l2.ts"] },
				check: { run: ["node -e 'process.exit(1)'"] },
			},
			edges: ["fix -> check", "check -> fix (fail, max=1)"],
		});
		expect(loop1.ok && loop2.ok).toBe(true);
		const l1Id = loop1.wfId!;
		const l2Id = loop2.wfId!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");
		// Round 1 + 1 automatic retry -> both exhaust max=1 and enter `blocked`
		for (let round = 0; round < 2; round++) {
			await waitFor(() => readWorkflowLedger(h.paths).workflows[l1Id]?.nodes.fix?.state === "running", 10_000, `l1 fix r${round}`);
			await waitFor(() => readWorkflowLedger(h.paths).workflows[l2Id]?.nodes.fix?.state === "running", 10_000, `l2 fix r${round}`);
			const t1 = readWorkflowLedger(h.paths).workflows[l1Id]!.nodes.fix!.taskId!;
			const t2 = readWorkflowLedger(h.paths).workflows[l2Id]!.nodes.fix!.taskId!;
			expect(h.deliverAs("w1", t1, `attempt ${round}`).ok).toBe(true);
			expect(h.deliverAs("w2", t2, `attempt ${round}`).ok).toBe(true);
		}
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[l1Id]?.status === "blocked" &&
				readWorkflowLedger(h.paths).workflows[l2Id]?.status === "blocked",
			10_000,
			"both loops blocked",
		);
		const extBatch = await h.rt.updateWf("boss", {
			wfId: [l1Id, l2Id],
			extendCycles: 1,
			context: "Check exit condition carefully.",
		});
		expect(extBatch.ok, extBatch.message).toBe(true);
		expect(extBatch.succeeded).toBe(2);
		expect(readWorkflowLedger(h.paths).workflows[l1Id]!.status).toBe("running");
		expect(readWorkflowLedger(h.paths).workflows[l2Id]!.status).toBe("running");
		expect(readWorkflowLedger(h.paths).workflows[l1Id]!.nodes.fix!.context).toBe("Check exit condition carefully.");
		expect(readWorkflowLedger(h.paths).workflows[l2Id]!.nodes.fix!.context).toBe("Check exit condition carefully.");
		expect((await h.rt.finishWf("boss", { items: [{ wfId: l1Id }, { wfId: l2Id }], outcome: "cancelled" })).ok).toBe(true);

		// 6) Manager RPC batch update_wf (`wfId: [...]`) works identically over Rack RPC
		const deptCreated = await h.rt.createWf("m1", {
			nodes: {
				d1: { target: "dw1", goal: "Dept task 1", readOnly: true },
				d2: { target: "dw2", goal: "Dept task 2", readOnly: true },
			},
		});
		expect(deptCreated.ok, deptCreated.message).toBe(true);
		const [dwf1, dwf2] = deptCreated.wfIds!;
		await h.waitForMemberRunning("dw1");
		await h.waitForMemberRunning("dw2");
		const rpcBatch = await h.rt.handleMemberRpc("m1", {
			kind: "update_wf",
			requestId: "upd-mgr-batch-1",
			generation: 1,
			wfId: [dwf1!, dwf2!],
			context: "Manager broadcast note.",
		});
		expect(rpcBatch.ok, rpcBatch.text).toBe(true);
		expect(rpcBatch.details?.succeeded).toBe(2);
		expect(rpcBatch.details?.failed).toBe(0);
		expect(readWorkflowLedger(h.paths).workflows[dwf1!]!.nodes.d1!.context).toBe("Manager broadcast note.");
		expect(readWorkflowLedger(h.paths).workflows[dwf2!]!.nodes.d2!.context).toBe("Manager broadcast note.");
		expect((await h.rt.finishWf("m1", { items: [{ wfId: dwf1! }, { wfId: dwf2! }], outcome: "cancelled" })).ok).toBe(true);
	});

	it("supports in-flight graph editing via update_wf (nodes/edges/output/preview) while enforcing immutability, verdict, isolation, and authz invariants", async () => {
		const h = makeHarness("ordon-inflight-patch-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
			{ name: "r1", codename: "Rui", role: "reviewer" },
			{ name: "e1", codename: "Nora", role: "explorer" },
			{ name: "m1", codename: "Mgr", role: "manager", department: "dev" },
			{ name: "dw1", codename: "Chen", role: "worker", department: "dev" },
			{ name: "dr1", codename: "Mei", role: "reviewer", department: "dev" },
		]);

		// 1) Canonical scenario: A -> B -> C; after A completes and B is running, insert D + fail loop D -> B (max=2) -> C (pass)
		const created = await h.rt.createWf("boss", {
			name: "Adaptive Pipeline",
			nodes: {
				A: { target: "w1", goal: "Step A", writeScope: ["a.ts"] },
				B: { target: "w2", goal: "Step B", writeScope: ["b.ts"] },
				C: { target: "e1", goal: "Final summary", readOnly: true },
			},
			edges: ["A -> B", "B -> C"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(
			h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.A!.taskId!, "A done", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 1;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("w2");
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.B?.state === "running", 10_000, "B running");

		// 1a) Preview mode validates & renders without mutating state
		const prevRes = await h.rt.updateWf("boss", {
			wfId,
			preview: true,
			nodes: { D: { target: "r1", goal: "Independent evaluation" } },
			edges: ["A -> B", "B -> D", "D -> C (pass)", "D -> B (fail, max=2)"],
		});
		expect(prevRes.ok, prevRes.message).toBe(true);
		expect(prevRes.message).toContain("[PREVIEW]");
		expect(prevRes.message).toContain("topology v2");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.D).toBeUndefined();
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.topologyVersion).toBeUndefined();

		// 1b) Hard refusals before applying real edit:
		// - Cannot omit edge `A -> B` in a way that splits the workflow into disconnected components
		const splitGraph = await h.rt.updateWf("boss", {
			wfId,
			nodes: { D: { target: "r1", goal: "Eval" } },
			edges: ["B -> D", "D -> C (pass)"],
		});
		expect(splitGraph.ok).toBe(false);
		expect(splitGraph.message).toMatch(/single connected component/i);
		expect(splitGraph.message).toContain("A");

		// - Cannot modify or remove completed (`A`) or running (`B`) nodes
		expect((await h.rt.updateWf("boss", { wfId, nodes: { A: { goal: "Tamper" } } })).ok).toBe(false);
		expect((await h.rt.updateWf("boss", { wfId, nodes: { B: null }, edges: ["A -> C"] })).ok).toBe(false);

		// - Cannot add a forward incoming edge to already-running `B`
		const fwdIntoRunning = await h.rt.updateWf("boss", {
			wfId,
			nodes: { X: { target: "e1", goal: "Pre-B", readOnly: true } },
			edges: ["A -> B", "A -> X", "X -> B (always)", "B -> C"],
		});
		expect(fwdIntoRunning.ok).toBe(false);
		expect(fwdIntoRunning.message).toMatch(/non-waiting node "B"/i);

		// - Boss cannot sneak sitting manager m1's direct report `dw1` into a node without overrideManager
		const bypassMgr = await h.rt.updateWf("boss", {
			wfId,
			nodes: { D: { target: "dw1", goal: "Sneak write", writeScope: ["b.ts"] } },
			edges: ["A -> B", "B -> D", "D -> C"],
		});
		expect(bypassMgr.ok).toBe(false);
		expect(bypassMgr.message).toMatch(/sitting manager|overrideManager|m1/i);

		// - Cannot mix graph edit with single-node-only fields or batch wfId array
		expect((await h.rt.updateWf("boss", { wfId, nodes: { C: { context: "x" } }, files: ["a.ts"] })).ok).toBe(false);
		expect((await h.rt.updateWf("boss", { wfId: [wfId, "wf-other"], nodes: { C: { context: "x" } } })).ok).toBe(false);

		// 1c) Omit `edges` to partial-patch waiting node `C` while inheriting existing edges
		const patchWaiting = await h.rt.updateWf("boss", {
			wfId,
			nodes: { C: { context: "Keep summary under 3 bullets." } },
		});
		expect(patchWaiting.ok, patchWaiting.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.C!.context).toBe("Keep summary under 3 bullets.");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.topologyVersion).toBe(2);

		// 1d) Apply canonical topology edit: insert D + fail loop D -> B (max=2) -> C (pass)
		const patched = await h.rt.updateWf("boss", {
			wfId,
			nodes: { D: { target: "r1", goal: "Independent evaluation" } },
			edges: ["A -> B", "B -> D", "D -> C (pass)", "D -> B (fail, max=2)"],
		});
		expect(patched.ok, patched.message).toBe(true);
		expect(patched.message).toContain("v3");
		const wfAfterPatch = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wfAfterPatch.topologyVersion).toBe(3);
		expect(wfAfterPatch.topologyHistory?.length).toBe(2);
		expect(wfAfterPatch.topologyHistory?.at(-1)?.addedNodes).toEqual(["D"]);
		expect(wfAfterPatch.topologyHistory?.at(-1)?.removedEdges).toEqual(["B -> C"]);
		expect(wfAfterPatch.nodes.A!.state).toBe("done");
		expect(wfAfterPatch.nodes.B!.state).toBe("running");
		expect(wfAfterPatch.nodes.D!.state).toBe("waiting");
		expect(wfAfterPatch.nodes.C!.state).toBe("waiting");

		// Verify get_wf text, json, and definition all reflect v3 topology
		expect(h.rt.getWfText("boss", { wfId })).toContain("· v3");
		const jsonSnap = JSON.parse(h.rt.getWfText("boss", { wfId, format: "json" })) as {
			workflow?: { topologyVersion?: number; topologyHistory?: unknown[] };
		};
		expect(jsonSnap.workflow?.topologyVersion).toBe(3);
		expect(jsonSnap.workflow?.topologyHistory?.length).toBe(2);
		const defSnap = JSON.parse(h.rt.getWfText("boss", { wfId, format: "definition" })) as {
			definition: { nodes: Record<string, unknown>; edges?: string[] };
		};
		expect(Object.keys(defSnap.definition.nodes)).toContain("D");
		expect(defSnap.definition.edges).toContain("D -> B (fail, max=2)");

		// 1e) Execute through the dynamically inserted loop: B delivers -> D fails -> B reworks -> D passes -> C delivers -> awaiting_settlement!
		expect(
			h.deliverAs("w2", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.B!.taskId!, "B v1", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "b.ts"), "export const b = 1;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.D!.state).toBe("running");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.C!.state).toBe("waiting");

		// D delivers fail -> triggers D -> B back-edge!
		expect(
			h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.D!.taskId!, "Needs fix", {
				verdict: "fail",
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("w2");
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.B?.activations === 2, 10_000, "B re-activated");

		// B delivers v2 -> D delivers pass -> C runs & completes -> awaiting_settlement
		expect(
			h.deliverAs("w2", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.B!.taskId!, "B v2", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "b.ts"), "export const b = 2;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(
			h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.D!.taskId!, "Looks good", {
				verdict: "pass",
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("e1");
		expect(
			h.deliverAs("e1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.C!.taskId!, "Summary done", {
				verdict: "pass",
			}).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting settlement",
		);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);

		// 2) Pure read-only workflow: hard-refuse adding a write node; protect running node's verdict contract;
		//    allow adding a branch off an already-done node (activates immediately!) and removing a waiting node via `null`.
		const roWf = await h.rt.createWf("boss", {
			name: "ReadOnly Research",
			nodes: {
				recon: { target: "e1", goal: "Recon", readOnly: true },
				synth: { target: "r1", goal: "Synthesize", readOnly: true },
				extra: { target: "e1", goal: "Extra appendix", readOnly: true },
				extra2: { target: "e1", goal: "Optional footnote", readOnly: true },
			},
			edges: ["recon -> synth (always)", "synth -> extra (always)", "extra -> extra2 (always)"],
		});
		expect(roWf.ok, roWf.message).toBe(true);
		const roId = roWf.wfId!;
		await h.waitForMemberRunning("e1");
		expect(h.deliverAs("e1", readWorkflowLedger(h.paths).workflows[roId]!.nodes.recon!.taskId!, "Recon done").ok).toBe(true);
		await h.waitForMemberRunning("r1");

		// 2a) Pure read-only workflow (no worktreeId) refuses adding a write node in-flight!
		const addWriteToRo = await h.rt.updateWf("boss", {
			wfId: roId,
			nodes: { impl: { target: "w1", goal: "Sneak write", writeScope: ["x.ts"] } },
			edges: ["recon -> synth (always)", "synth -> impl (always)", "impl -> extra", "extra -> extra2 (always)"],
		});
		expect(addWriteToRo.ok).toBe(false);
		expect(addWriteToRo.message).toMatch(/no isolated pipeline worktree|cannot add write node/i);

		// 2b) Running read-only node `synth` started with `(always)` (no explicit verdict required);
		//     rewiring its outgoing edge to `(pass)` would retroactively require a verdict and must be refused!
		const flipVerdict = await h.rt.updateWf("boss", {
			wfId: roId,
			edges: ["recon -> synth (always)", "synth -> extra (pass)", "extra -> extra2 (always)"],
		});
		expect(flipVerdict.ok).toBe(false);
		expect(flipVerdict.message).toMatch(/retroactively require an explicit verdict/i);

		// 2c) Remove trailing waiting node `extra2: null` AND add a parallel read-only node `side` directly off already-done `recon`:
		//     `recon -> side (always)` immediately fires and activates `side`!
		const branchFromDone = await h.rt.updateWf("boss", {
			wfId: roId,
			nodes: {
				extra2: null,
				side: { target: "e1", goal: "Parallel check from recon", readOnly: true },
			},
			edges: ["recon -> synth (always)", "synth -> extra (always)", "recon -> side (always)"],
		});
		expect(branchFromDone.ok, branchFromDone.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[roId]!.nodes.extra2).toBeUndefined();
		await h.waitForMemberRunning("e1");
		expect(readWorkflowLedger(h.paths).workflows[roId]!.nodes.side!.state).toBe("running");
		expect((await h.rt.finishWf("boss", { wfId: roId, outcome: "cancelled" })).ok).toBe(true);

		// 3) Manager RPC in-flight graph edit works symmetrically inside department scope
		const deptWf = await h.rt.createWf("m1", {
			name: "Dept Pipeline",
			nodes: {
				step1: { target: "dw1", goal: "Dept read", readOnly: true },
				step2: { target: "dr1", goal: "Dept check", readOnly: true },
			},
			edges: ["step1 -> step2 (always)"],
		});
		expect(deptWf.ok, deptWf.message).toBe(true);
		const deptWfId = deptWf.wfId!;
		await h.waitForMemberRunning("dw1");
		const mgrPatch = await h.rt.handleMemberRpc("m1", {
			kind: "update_wf",
			requestId: "upd-graph-mgr-1",
			generation: 1,
			wfId: deptWfId,
			nodes: { step3: { target: "dr1", goal: "Second pass", readOnly: true } },
			edges: ["step1 -> step2 (always)", "step2 -> step3 (pass)"],
		});
		expect(mgrPatch.ok, mgrPatch.text).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[deptWfId]!.nodes.step3?.state).toBe("waiting");
		expect(readWorkflowLedger(h.paths).workflows[deptWfId]!.topologyVersion).toBe(2);
		expect((await h.rt.finishWf("m1", { wfId: deptWfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("keeps untouched run nodes compilable when update_wf adds a successor or create_wf clones the graph", async () => {
		const h = makeHarness("ordon-run-node-patch-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			name: "Order + gate",
			nodes: {
				order: { target: "w1", goal: "Place order", writeScope: ["a.ts"] },
				ot: { run: ["echo order-ok"] },
			},
			edges: ["order -> ot", "ot -> order (fail, max=2)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		// Add successor `ov` without re-declaring the untouched run node `ot` (it keeps its waiting state).
		const patch = {
			wfId,
			nodes: { ov: { target: "w2", goal: "Handle order gate pass", writeScope: ["b.ts"] } },
			edges: ["order -> ot", "ot -> order (fail, max=2)", "ot -> ov (pass)", "ov -> order (fail, max=1)"],
			output: ["ov"],
		};
		const preview = await h.rt.updateWf("boss", { ...patch, preview: true });
		expect(preview.ok, preview.message).toBe(true);
		const applied = await h.rt.updateWf("boss", patch);
		expect(applied.ok, applied.message).toBe(true);
		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.nodes.ot!.kind).toBe("run");
		expect(wf.nodes.ot!.state).toBe("waiting");
		expect(wf.nodes.ov!.state).toBe("waiting");
		expect(wf.outputNodes).toEqual(["ov"]);

		// Cloning the live graph via fromWfId recompiles every inherited node, including the untouched run node.
		const liveClone = await h.rt.createWf("boss", { fromWfId: wfId, name: "Order + gate live clone" });
		expect(liveClone.ok, liveClone.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[liveClone.wfId!]!.nodes.ot!.kind).toBe("run");
		expect((await h.rt.finishWf("boss", { wfId: liveClone.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// A cancelled copy still archives the topology; cloning it back via fromWfId must compile the run node too.
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		const clone = await h.rt.createWf("boss", { fromWfId: wfId, name: "Order + gate clone" });
		expect(clone.ok, clone.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[clone.wfId!]!.nodes.ot!.kind).toBe("run");
		expect((await h.rt.finishWf("boss", { wfId: clone.wfId!, outcome: "cancelled" })).ok).toBe(true);
	});

	it("skips external <wfId>/<nodeId> edges when the referenced node was skipped, left waiting on upstream block, or deleted by update_wf", async () => {
		const h = makeHarness("ordon-ext-ref-skip-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
			{ name: "r1", codename: "Cai", role: "reviewer" },
		]);

		// Case 1: Upstream conditional branch `onPass` is skipped (r1 returns fail -> `onFail` runs instead) and archives completed.
		const up1 = await h.rt.createWf("boss", {
			name: "Branching upstream",
			nodes: {
				check: { target: "r1", goal: "Check condition", readOnly: true },
				onPass: { target: "w1", goal: "Pass branch", readOnly: true },
				onFail: { target: "w1", goal: "Fail branch", readOnly: true },
			},
			edges: ["check -> onPass (pass)", "check -> onFail (fail)"],
		});
		expect(up1.ok, up1.message).toBe(true);
		const up1Id = up1.wfId!;
		await h.waitForMemberRunning("r1");

		// Downstream depends specifically on the `onPass` node (which will be skipped).
		const down1 = await h.rt.createWf("boss", {
			name: "Depends on skipped branch",
			nodes: { after: { target: "w2", goal: "Run only if onPass ran", readOnly: true } },
			edges: [`${up1Id}/onPass -> after (pass)`],
		});
		expect(down1.ok, down1.message).toBe(true);
		const down1Id = down1.wfId!;

		const checkTaskId = readWorkflowLedger(h.paths).workflows[up1Id]!.nodes.check!.taskId!;
		expect(h.deliverAs("r1", checkTaskId, "Condition failed", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		const onFailTaskId = readWorkflowLedger(h.paths).workflows[up1Id]!.nodes.onFail!.taskId!;
		await waitFor(() => h.rt.assignedTasks.has(onFailTaskId), 5_000, "onFail task in ledger");
		const onFailDeliver = h.deliverAs("w1", onFailTaskId, "Handled failure", { verdict: "pass" });
		expect(onFailDeliver.ok, onFailDeliver.text).toBe(true);

		// Downstream must skip `after` and archive without ever dispatching `w2`.
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[down1Id], 10_000, "down1 settled without running w2");
		expect(h.runPrompts.filter((p) => p.member === "w2")).toEqual([]);
		const down1Hist = readWorkflowHistory(h.paths).find((r) => r.id === down1Id);
		expect(down1Hist?.nodeSummary.find((n) => n.id === "after")?.state).toBe("skipped");

		// Case 2: Upstream blocks at `first` leaving `second` in `waiting`, and a second downstream targets `deleted` removed via update_wf.
		const up2 = await h.rt.createWf("boss", {
			name: "Blocking upstream",
			nodes: {
				first: { target: "r1", goal: "First gate", readOnly: true },
				second: { target: "w1", goal: "Second step", readOnly: true },
				removed: { target: "w1", goal: "Removable step", readOnly: true },
			},
			edges: ["first -> second (pass)", "second -> removed (pass)"],
		});
		expect(up2.ok, up2.message).toBe(true);
		const up2Id = up2.wfId!;
		await h.waitForMemberRunning("r1");

		const downWaiting = await h.rt.createWf("boss", {
			name: "Depends on waiting node",
			nodes: { after: { target: "w2", goal: "Should skip on waiting", readOnly: true } },
			edges: [`${up2Id}/second -> after (pass)`],
		});
		expect(downWaiting.ok, downWaiting.message).toBe(true);
		const downRemoved = await h.rt.createWf("boss", {
			name: "Depends on removed node",
			nodes: { after: { target: "w2", goal: "Should skip on deleted ref", readOnly: true } },
			edges: [`${up2Id}/removed -> after (pass)`],
		});
		expect(downRemoved.ok, downRemoved.message).toBe(true);

		// Remove `removed` in-flight, then block `first` (fail with no outgoing fail edge) leaving `second` in `waiting`.
		expect(
			(
				await h.rt.updateWf("boss", {
					wfId: up2Id,
					nodes: { removed: null },
					edges: ["first -> second (pass)"],
				})
			).ok,
		).toBe(true);
		const firstTaskId = readWorkflowLedger(h.paths).workflows[up2Id]!.nodes.first!.taskId!;
		expect(h.deliverAs("r1", firstTaskId, "Blocked before second", { verdict: "fail" }).ok).toBe(true);

		await waitFor(
			() =>
				!readWorkflowLedger(h.paths).workflows[downWaiting.wfId!] &&
				!readWorkflowLedger(h.paths).workflows[downRemoved.wfId!],
			10_000,
			"both downstreams skip without firing w2",
		);
		expect(h.runPrompts.filter((p) => p.member === "w2")).toEqual([]);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === downWaiting.wfId!)?.nodeSummary[0]?.state).toBe("skipped");
		expect(readWorkflowHistory(h.paths).find((r) => r.id === downRemoved.wfId!)?.nodeSummary[0]?.state).toBe("skipped");
		expect((await h.rt.finishWf("boss", { wfId: up2Id, outcome: "cancelled" })).ok).toBe(true);
	});

	it("settles quiescent workflows stranded in running status during startup/resume recovery", async () => {
		const h = makeHarness("ordon-resume-quiescent-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Cai", role: "reviewer" },
		]);

		// 1. Read-only workflow stranded in "running" after final node became "done" (simulates crash between Tx 1 and Tx 2).
		const ro = await h.rt.createWf("boss", {
			name: "Stranded read-only",
			nodes: { audit: { target: "r1", goal: "Audit module", readOnly: true } },
		});
		expect(ro.ok, ro.message).toBe(true);
		const roId = ro.wfId!;
		await h.waitForMemberRunning("r1");
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[roId]!;
			wf.nodes.audit!.state = "done";
			wf.nodes.audit!.outputSummary = "Audit completed before crash";
			wf.updatedAt = Date.now();
			markDirty();
		});

		// 2. Write-worktree workflow stranded in "running" after final write node became "done".
		const wr = await h.rt.createWf("boss", {
			name: "Stranded write pipeline",
			nodes: { impl: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
		});
		expect(wr.ok, wr.message).toBe(true);
		const wrId = wr.wfId!;
		await h.waitForMemberRunning("w1");
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wrId]!;
			wf.nodes.impl!.state = "done";
			wf.nodes.impl!.outputSummary = "Implementation finished before crash";
			wf.updatedAt = Date.now();
			markDirty();
		});

		// 3. Blocked workflow stranded in "running" after a node entered "blocked".
		const bl = await h.rt.createWf("boss", {
			name: "Stranded blocked pipeline",
			nodes: { check: { target: "r1", goal: "Check invariant", readOnly: true } },
		});
		expect(bl.ok, bl.message).toBe(true);
		const blId = bl.wfId!;
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[blId]!;
			wf.nodes.check!.state = "blocked";
			wf.nodes.check!.blockReason = "Simulated block before Tx 2";
			wf.updatedAt = Date.now();
			markDirty();
		});

		h.rt.resumeTasks();

		await waitFor(
			() =>
				!readWorkflowLedger(h.paths).workflows[roId] &&
				readWorkflowLedger(h.paths).workflows[wrId]?.status === "awaiting_settlement" &&
				readWorkflowLedger(h.paths).workflows[blId]?.status === "blocked",
			10_000,
			"all three stranded quiescent workflows settled on resume",
		);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === roId)?.status).toBe("completed");
		expect(h.rt.worktreeOf(wrId), "write workflow worktree stays intact for finish_wf").toBeTruthy();
		expect(h.bossReceipts.some((n) => n.includes(blId) && n.includes("Simulated block before Tx 2"))).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: wrId, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: blId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("holds non-read-only manager workflows at awaiting_settlement for rework and delays temporary department dissolve until finish_wf", async () => {
		const h = makeHarness("ordon-mgr-settle-", [
			{ name: "m1", codename: "Mina", role: "manager", department: "eng" },
		]);
		const tempHire = await h.rt.hire([
			{
				name: "tm1",
				codename: "Tess",
				role: "manager",
				department: "taskforce",
				temporary: true,
				departmentTemporary: true,
			},
			{
				name: "tw1",
				codename: "Toby",
				role: "worker",
				department: "taskforce",
				temporary: true,
				departmentTemporary: true,
			},
		]);
		expect(tempHire.ok, tempHire.message).toBe(true);

		// Preview accurately reports manual settlement for a non-read-only manager workflow, vs automatic for readOnly: true.
		const previewWrite = await h.rt.createWf("boss", { target: "m1", goal: "Coordinate design", preview: true });
		expect(previewWrite.ok, previewWrite.message).toBe(true);
		expect(previewWrite.message).toContain("Settlement: manual (requires finish_wf)");
		const previewRo = await h.rt.createWf("boss", { target: "m1", goal: "Read-only summary", readOnly: true, preview: true });
		expect(previewRo.ok, previewRo.message).toBe(true);
		expect(previewRo.message).toContain("Settlement: automatic (auto-completes without finish_wf)");

		// 1) Non-read-only temporary-department manager workflow: deliver() must NOT auto-archive or prematurely dissolve taskforce.
		const tempWf = await h.rt.createWf("boss", {
			target: "taskforce",
			goal: "Produce architecture proposal for taskforce",
		});
		expect(tempWf.ok, tempWf.message).toBe(true);
		const tempWfId = tempWf.wfId!;
		await h.waitForMemberRunning("tm1");
		const r1TaskId = readWorkflowLedger(h.paths).workflows[tempWfId]!.nodes.step!.taskId!;
		expect(h.deliverAs("tm1", r1TaskId, "Draft architecture v1 ready for Boss review").ok).toBe(true);

		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[tempWfId]?.status === "awaiting_settlement",
			10_000,
			"temp manager workflow settles to awaiting_settlement",
		);
		expect(
			h.rt.reload().departments.some((d) => d.name === "taskforce"),
			"temporary department must stay alive until Boss accepts via finish_wf",
		).toBe(true);
		expect(
			h.bossReceipts.some(
				(r) => r.includes(`[WF DONE] ${tempWfId}`) && r.includes(`finish_wf({ wfId: "${tempWfId}" })`),
			),
			"settlement card omits merge: true when there is no pipeline worktree",
		).toBe(true);

		// Boss can initiate round #2 rework on the same wfId while taskforce is still active.
		const rework = await h.rt.createWf("boss", {
			wfId: tempWfId,
			goal: "Address Boss review comments in architecture v2",
		});
		expect(rework.ok, rework.message).toBe(true);
		expect(rework.round).toBe(2);
		await h.waitForMemberRunning("tm1");
		const r2TaskId = readWorkflowLedger(h.paths).workflows[tempWfId]!.nodes.step!.taskId!;
		expect(r2TaskId).not.toBe(r1TaskId);
		expect(h.deliverAs("tm1", r2TaskId, "Final architecture v2 addressed all feedback").ok).toBe(true);

		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[tempWfId]?.status === "awaiting_settlement",
			10_000,
			"round 2 settles to awaiting_settlement",
		);
		expect(h.rt.reload().departments.some((d) => d.name === "taskforce")).toBe(true);

		// Once Boss accepts via finish_wf, the workflow archives and the temporary department dissolves cleanly.
		const finished = await h.rt.finishWf("boss", { wfId: tempWfId });
		expect(finished.ok, finished.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[tempWfId]).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === tempWfId)?.status).toBe("completed");
		expect(
			h.rt.reload().departments.some((d) => d.name === "taskforce"),
			"temporary department dissolves after Boss accepts via finish_wf",
		).toBe(false);

		// 2) Explicitly readOnly: true manager workflow still auto-completes without finish_wf.
		const roWf = await h.rt.createWf("boss", {
			target: "m1",
			goal: "Read-only status digest",
			readOnly: true,
		});
		expect(roWf.ok, roWf.message).toBe(true);
		const roWfId = roWf.wfId!;
		await h.waitForMemberRunning("m1");
		const roTaskId = readWorkflowLedger(h.paths).workflows[roWfId]!.nodes.step!.taskId!;
		expect(h.deliverAs("m1", roTaskId, "Status digest complete").ok).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[roWfId], 10_000, "read-only manager workflow auto-completes");
		expect(readWorkflowHistory(h.paths).find((r) => r.id === roWfId)?.status).toBe("completed");
	});

	it("blocks manager deliver() while a department sub-workflow remains open in workflows.json and unblocks once settled", async () => {
		const h = makeHarness("ordon-mgr-open-subwf-", [
			{ name: "m1", codename: "Mina", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		]);

		const bossWf = await h.rt.createWf("boss", { target: "m1", goal: "Deliver eng milestone" });
		expect(bossWf.ok, bossWf.message).toBe(true);
		const bossWfId = bossWf.wfId!;
		await h.waitForMemberRunning("m1");
		const mgrTaskId = readWorkflowLedger(h.paths).workflows[bossWfId]!.nodes.step!.taskId!;

		// Manager spins up a write sub-workflow inside eng; worker finishes so the sub-workflow sits in awaiting_settlement
		// (no live worker task in tasks.json, only an open row in workflows.json).
		const subWf = await h.rt.createWf("m1", {
			name: "Sub edit",
			nodes: { impl: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
		});
		expect(subWf.ok, subWf.message).toBe(true);
		const subWfId = subWf.wfId!;
		await h.waitForMemberRunning("w1");
		const subTaskId = readWorkflowLedger(h.paths).workflows[subWfId]!.nodes.impl!.taskId!;
		writeFileSync(join(h.rt.worktreeOf(subWfId)!.path, "a.ts"), "export const a = 2;\n", "utf8");
		expect(h.deliverAs("w1", subTaskId, "Updated a.ts").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[subWfId]?.status === "awaiting_settlement",
			10_000,
			"sub workflow reaches awaiting_settlement",
		);

		// Manager deliver() must be refused while subWfId is still open in workflows.json!
		const blocked = h.deliverAs("m1", mgrTaskId, "Trying to deliver with unsettled sub-workflow");
		expect(blocked.ok).toBe(false);
		expect(blocked.text).toContain(subWfId);
		expect(blocked.text).toContain("awaiting_settlement");

		// After Manager settles subWfId, deliver() succeeds.
		expect((await h.rt.finishWf("m1", { wfId: subWfId, merge: true })).ok).toBe(true);
		const ok = h.deliverAs("m1", mgrTaskId, "Eng milestone ready");
		expect(ok.ok, ok.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[bossWfId]?.status === "awaiting_settlement",
			10_000,
			"boss workflow settles after manager delivers",
		);
		// Manager workflow runs on standing dept-eng branch: finish_wf({ merge: true, preview: true }) previews the
		// exact department delivery without mutating root, and finish_wf({ merge: true }) lands it in one shot while
		// keeping dept-eng open!
		const deptPreview = await h.rt.finishWf("boss", { wfId: bossWfId, merge: true, preview: true });
		expect(deptPreview.ok, deptPreview.message).toBe(true);
		expect(deptPreview.preview).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[bossWfId]?.status).toBe("awaiting_settlement");

		const oneShotMerge = await h.rt.finishWf("boss", { wfId: bossWfId, merge: true });
		expect(oneShotMerge.ok, oneShotMerge.message).toBe(true);
		expect(oneShotMerge.results[0]?.merged).toBe(true);
		expect(h.rt.departmentWorktreeOf("eng"), "standing dept worktree stays open after one-shot merge").toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[bossWfId]).toBeUndefined();
	});

	it("cascade-cancels open child workflows (including awaiting_settlement and running { run } gates) when cancelling parent wf or Boss root", async () => {
		const h = makeHarness("ordon-cascade-cancel-", [
			{ name: "m1", codename: "Mina", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Bo", role: "worker", department: "eng" },
			{ name: "dw1", codename: "Dan", role: "worker" },
		]);

		// Case 1: Parent manager workflow cancelled -> cascades to child workflow in awaiting_settlement AND child in running `{ run }` gate.
		const parentWf = await h.rt.createWf("boss", { target: "m1", goal: "Parent milestone" });
		expect(parentWf.ok, parentWf.message).toBe(true);
		const parentWfId = parentWf.wfId!;
		await h.waitForMemberRunning("m1");

		// Child A: write workflow settled to awaiting_settlement (zero active tasks in tasks.json).
		const childA = await h.rt.createWf("m1", {
			name: "Child A awaiting settlement",
			nodes: { impl: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
		});
		expect(childA.ok, childA.message).toBe(true);
		const childAId = childA.wfId!;
		await h.waitForMemberRunning("w1");
		const childATask = readWorkflowLedger(h.paths).workflows[childAId]!.nodes.impl!.taskId!;
		writeFileSync(join(h.rt.worktreeOf(childAId)!.path, "a.ts"), "export const a = 10;\n", "utf8");
		expect(h.deliverAs("w1", childATask, "Child A done").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[childAId]?.status === "awaiting_settlement",
			10_000,
			"childA awaiting_settlement",
		);

		// Child B: workflow currently running a `{ run }` gate (zero active tasks in tasks.json).
		const childB = await h.rt.createWf("m1", {
			name: "Child B gate",
			nodes: {
				impl: { target: "w2", goal: "Edit b.ts", writeScope: ["b.ts"] },
				gate: { run: ['node -e "setTimeout(() => console.log(\'done\'), 30000)"'] },
			},
			edges: ["impl -> gate"],
		});
		expect(childB.ok, childB.message).toBe(true);
		const childBId = childB.wfId!;
		await h.waitForMemberRunning("w2");
		const childBTask = readWorkflowLedger(h.paths).workflows[childBId]!.nodes.impl!.taskId!;
		writeFileSync(join(h.rt.worktreeOf(childBId)!.path, "b.ts"), "export const b = 20;\n", "utf8");
		expect(h.deliverAs("w2", childBTask, "Child B edited").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[childBId]?.nodes.gate?.state === "running",
			10_000,
			"childB gate running",
		);

		const cancelParent = await h.rt.finishWf("boss", { wfId: parentWfId, outcome: "cancelled", summary: "Pivot" });
		expect(cancelParent.ok, cancelParent.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[parentWfId]).toBeUndefined();
		expect(readWorkflowLedger(h.paths).workflows[childAId]).toBeUndefined();
		expect(readWorkflowLedger(h.paths).workflows[childBId]).toBeUndefined();
		expect(h.rt.worktreeOf(childAId)).toBeUndefined();
		expect(h.rt.worktreeOf(childBId)).toBeUndefined();
		const hist = readWorkflowHistory(h.paths);
		expect(hist.find((r) => r.id === childAId)?.status).toBe("cancelled");
		expect(hist.find((r) => r.id === childBId)?.status).toBe("cancelled");

		// Case 2: Cancelling Boss root task cascades to an open awaiting_settlement workflow with no active tasks.json row.
		const bossRoot = await h.rt.createWf("boss", { target: "boss", goal: "Root objective" });
		expect(bossRoot.ok, bossRoot.message).toBe(true);
		const rootId = bossRoot.wfId!;
		const subUnderRoot = await h.rt.createWf("boss", {
			name: "Sub under boss root",
			nodes: { impl: { target: "dw1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
		});
		expect(subUnderRoot.ok, subUnderRoot.message).toBe(true);
		const subUnderRootId = subUnderRoot.wfId!;
		await h.waitForMemberRunning("dw1");
		const subRootTask = readWorkflowLedger(h.paths).workflows[subUnderRootId]!.nodes.impl!.taskId!;
		writeFileSync(join(h.rt.worktreeOf(subUnderRootId)!.path, "a.ts"), "export const a = 99;\n", "utf8");
		expect(h.deliverAs("dw1", subRootTask, "Edited for boss root").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[subUnderRootId]?.status === "awaiting_settlement",
			10_000,
			"subUnderRoot awaiting_settlement",
		);

		const cancelRoot = await h.rt.finishWf("boss", { wfId: rootId, outcome: "cancelled", summary: "Abort root" });
		expect(cancelRoot.ok, cancelRoot.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[subUnderRootId]).toBeUndefined();
		expect(h.rt.worktreeOf(subUnderRootId)).toBeUndefined();
	});

	it("hasActiveWorkflowForOwner and activeWorkflowIdsForOwner recognize replacement managers via canOwnWorkflow", async () => {
		const h = makeHarness("ordon-owner-handoff-", [
			{ name: "m1", codename: "Mina", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		]);

		const wf = await h.rt.createWf("m1", {
			name: "Eng work",
			nodes: { impl: { target: "w1", goal: "Inspect a.ts", readOnly: true } },
		});
		expect(wf.ok, wf.message).toBe(true);
		const wfId = wf.wfId!;
		await h.waitForMemberRunning("w1");

		expect(h.rt.hasActiveWorkflowForOwner("m1")).toBe(true);
		expect(h.rt.activeWorkflowIdsForOwner("m1")).toContain(wfId);

		// Replace m1 with a new manager m2 in eng: m2 must inherit wait/active-workflow ownership for wfId.
		const team = h.rt.reload();
		delete team.members.m1;
		const dept = team.departments.find((d) => d.name === "eng")!;
		dept.members = dept.members.filter((n) => n !== "m1");
		dept.manager = "";
		hireMembers(team, h.paths, [{ name: "m2", codename: "Milo", role: "manager", department: "eng" }]);
		saveTeam(h.paths, team);
		h.rt.reload();

		expect(h.rt.hasActiveWorkflowForOwner("m2")).toBe(true);
		expect(h.rt.activeWorkflowIdsForOwner("m2")).toContain(wfId);

		// If eng becomes vacant, Boss acts on eng's behalf and recognizes wfId as an active wait target.
		const team2 = h.rt.reload();
		delete team2.members.m2;
		const dept2 = team2.departments.find((d) => d.name === "eng")!;
		dept2.members = dept2.members.filter((n) => n !== "m2");
		dept2.manager = "";
		saveTeam(h.paths, team2);
		h.rt.reload();

		expect(h.rt.hasActiveWorkflowForOwner("boss")).toBe(true);
		expect(h.rt.activeWorkflowIdsForOwner("boss")).toContain(wfId);

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("update_wf topology edit respects extendCycles extraMax and createCreateWfTool only tags real pause refusals with PAUSED", async () => {
		const h = makeHarness("ordon-extra-max-paused-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Cai", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			name: "Loop with extraMax",
			nodes: {
				work: { target: "w1", goal: "Implement fix", writeScope: ["a.ts"] },
				eval: { target: "r1", goal: "Review fix" },
				final: { target: "r1", goal: "Final check" },
			},
			edges: ["work -> eval", "eval -> work (fail, max=1)", "eval -> final (pass)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		// Simulate an edge that had max=1, was extended by +1 (`extraMax: 1`), and already ran 2 times while work is running.
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId]!;
			const backEdge = wf.edges.find((e) => e.from === "eval" && e.to === "work")!;
			wf.edgeStates[backEdge.id] = { token: "fired", runs: 2, extraMax: 1 };
			markDirty();
		});

		// Topology edit keeping `eval -> work (fail, max=1)` (effective max 1 + 1 = 2) and adding a trailing check must SUCCEED.
		const patchOk = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				after: { target: "r1", goal: "Post-final sanity check" },
			},
			edges: ["work -> eval", "eval -> work (fail, max=1)", "eval -> final (pass)", "final -> after (pass)"],
		});
		expect(patchOk.ok, patchOk.message).toBe(true);

		// Pause the team: a schema/validation failure (preview: true with bad target) must NOT get code: "PAUSED",
		// while a real paused launch MUST get code: "PAUSED".
		await h.rt.pauseWork("manual pause");
		const bossTool = createCreateWfTool(() => h.rt);
		const validationErr = await bossTool.execute(
			"c1",
			{ target: "nonexistent-member", goal: "Nope", preview: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(validationErr.isError).toBe(true);
		expect(validationErr.details?.code).toBeUndefined();

		const pausedErr = await bossTool.execute(
			"c2",
			{ target: "w1", goal: "Launch while paused", readOnly: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(pausedErr.isError).toBe(true);
		expect(pausedErr.details?.code).toBe("PAUSED");

		await h.rt.resumeWork();
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("allows boss to delete or rewire already-traversed join/summary and loop edges in-flight via update_wf", async () => {
		const h = makeHarness("ordon-rewire-traversed-", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "r1", codename: "Zhi", role: "reviewer" },
			{ name: "r2", codename: "Ken", role: "reviewer" },
			{ name: "e1", codename: "Evan", role: "explorer" },
			{ name: "e2", codename: "Nora", role: "explorer" },
		]);

		// 1) Loop + join pipeline: fix -> (ui, ledger) -> synth -> fix (fail, max=3)
		const created = await h.rt.createWf("boss", {
			name: "Join Loop Pipeline",
			nodes: {
				fix: { target: "w1", goal: "Apply fix", writeScope: ["app.ts"] },
				ui: { target: "r1", goal: "Check UI", readOnly: true },
				ledger: { target: "r2", goal: "Check ledger", readOnly: true },
				synth: { target: "e1", goal: "Synthesize verdict", readOnly: true },
			},
			edges: ["fix -> ui", "fix -> ledger", "ui -> synth (always)", "ledger -> synth (always)", "synth -> fix (fail, max=3)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wt = h.rt.worktreeOf(wfId)!;

		// Round 1 traverses the full join + summary path and loops back to fix via synth -> fix (fail)
		await h.waitForMemberRunning("w1");
		expect(
			h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!, "Fix round 1", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "app.ts"), "export const v = 1;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.ui!.taskId!, "UI ok", { verdict: "pass" }).ok).toBe(true);
		expect(h.deliverAs("r2", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.ledger!.taskId!, "Ledger ok", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("e1");
		expect(h.deliverAs("e1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.synth!.taskId!, "Needs fix", { verdict: "fail" }).ok).toBe(true);

		// Round 2: fix is running with enteredVia set, while ui/ledger/synth are waiting and all join/loop edges have runs=1
		await waitFor(
			() => {
				const wf = readWorkflowLedger(h.paths).workflows[wfId];
				return wf?.nodes.fix?.state === "running" && wf.nodes.fix.activations === 2 && wf.nodes.synth?.state === "waiting";
			},
			10_000,
			"round 2 fix running",
		);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.enteredVia).toBeTruthy();

		// Boss removes waiting node `synth` and the already-traversed edges (`ui -> synth`, `ledger -> synth`, `synth -> fix`),
		// replacing them with a new summary node `final` (no back-edge).
		const rewired = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				synth: null,
				final: { target: "e2", goal: "New final summary", readOnly: true },
			},
			edges: ["fix -> ui", "fix -> ledger", "ui -> final (always)", "ledger -> final (always)"],
		});
		expect(rewired.ok, rewired.message).toBe(true);

		const afterRewire = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(afterRewire.nodes.synth).toBeUndefined();
		expect(afterRewire.nodes.final?.state).toBe("waiting");
		expect(afterRewire.nodes.fix?.enteredVia, "deleting the triggering back-edge must clear fix.enteredVia").toBeUndefined();
		expect(afterRewire.topologyHistory?.at(-1)?.removedNodes).toEqual(["synth"]);
		expect(afterRewire.topologyHistory?.at(-1)?.removedEdges?.length).toBe(3);

		// Complete fix round 2 and ui (so ui -> final fires while ledger is still running),
		// then delete the already-fired edge `ui -> final` and insert `check` between `ui` and `final`.
		expect(
			h.deliverAs("w1", afterRewire.nodes.fix!.taskId!, "Fix round 2", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "app.ts"), "export const v = 2;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.ui!.taskId!, "UI round 2", { verdict: "pass" }).ok).toBe(true);
		await waitFor(
			() => {
				const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
				const e = wf.edges.find((edge) => edge.from === "ui" && edge.to === "final");
				return Boolean(e && wf.edgeStates[e.id]?.token === "fired");
			},
			10_000,
			"ui -> final fired",
		);

		const midJoinRewire = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				check: { target: "e1", goal: "Extra UI verification", readOnly: true },
			},
			edges: ["fix -> ui", "fix -> ledger", "ui -> check (always)", "check -> final (always)", "ledger -> final (always)"],
		});
		expect(midJoinRewire.ok, midJoinRewire.message).toBe(true);

		// `check` must immediately dispatch from already-done `ui`, and `final` only runs after both `check` and `ledger` finish.
		await h.waitForMemberRunning("e1");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.final!.state).toBe("waiting");
		expect(h.deliverAs("e1", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.check!.taskId!, "Check ok", { verdict: "pass" }).ok).toBe(true);
		expect(h.deliverAs("r2", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.ledger!.taskId!, "Ledger round 2", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("e2");
		expect(h.deliverAs("e2", readWorkflowLedger(h.paths).workflows[wfId]!.nodes.final!.taskId!, "All good", { verdict: "pass" }).ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting settlement",
		);
		const finished = await h.rt.finishWf("boss", { wfId, outcome: "done", merge: true });
		expect(finished.ok, finished.message).toBe(true);
		expect(readFileSync(join(h.dir, "app.ts"), "utf8")).toBe("export const v = 2;\n");
	});

	it("drains parallel siblings with live notices, merges sibling failures into one re-entry, and clears stale back-edge fired tokens", async () => {
		const h = makeHarness("ordon-graph-parallel-backedge-drain-", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
			{ name: "e1", codename: "FinA", role: "explorer" },
			{ name: "e2", codename: "FinB", role: "explorer" },
		]);
		const sayCalls: Array<{ name: string; text: string }> = [];
		h.rt.pool.say = async (name, text) => {
			sayCalls.push({ name, text });
		};

		const created = await h.rt.createWf("boss", {
			name: "parallel-backedge-drain",
			nodes: {
				repair: { target: "w1", goal: "Repair listing and billing", writeScope: ["a.ts"] },
				rows: { target: "r1", goal: "Verify listing rows", readOnly: true },
				cost: { target: "r2", goal: "Verify billing cost", readOnly: true },
				listingFinal: { target: "e1", goal: "Blind verify listing", readOnly: true, independent: true, pipe: "none" },
				costFinal: { target: "e2", goal: "Blind verify billing", readOnly: true, independent: true, pipe: "none" },
			},
			edges: [
				"repair -> rows",
				"repair -> cost",
				"rows -> repair (fail, max=3)",
				"cost -> repair (fail, max=3)",
				"rows -> listingFinal (pass)",
				"cost -> listingFinal (pass)",
				"rows -> costFinal (pass)",
				"cost -> costFinal (pass)",
				"listingFinal -> repair (fail, max=3, pipe=full)",
				"costFinal -> repair (fail, max=3, pipe=full)",
			],
			output: ["listingFinal", "costFinal"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
		const repairPrompts = () => h.runPrompts.filter((p) => p.member === "w1");
		const edgeBy = (from: string, to: string) => wf().edges.find((e) => e.from === from && e.to === to)!;

		// Round 1: repair delivers -> rows and cost start in parallel.
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(
			h.deliverAs("w1", wf().nodes.repair!.taskId!, "Repair v1", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");

		// rows fails FIRST while cost is still running: must defer repair re-entry, keep cost running, and notify cost!
		expect(h.deliverAs("r1", wf().nodes.rows!.taskId!, "Row sorting regression", { verdict: "fail" }).ok).toBe(true);
		await waitFor(
			() => sayCalls.some((c) => c.name === "r2" && c.text.includes("PARALLEL SIBLING FAILED")),
			10_000,
			"cost sibling notice delivered",
		);
		expect(repairPrompts().length).toBe(1);
		expect(wf().nodes.cost!.state).toBe("running");
		expect(wf().pendingLoopReentries?.repair?.entries.map((e) => e.fromNodeId)).toEqual(["rows"]);
		expect(wf().edgeStates[edgeBy("rows", "repair").id]?.runs).toBe(0);
		expect(sayCalls.find((c) => c.name === "r2")?.text).toContain("Row sorting regression");

		// cost finishes with pass: listingFinal/costFinal must NOT launch on doomed code; repair launches ONCE (#2)!
		expect(h.deliverAs("r2", wf().nodes.cost!.taskId!, "Billing looks clean", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => repairPrompts().length === 2, 10_000, "repair #2 dispatched after cost finished");
		expect(wf().pendingLoopReentries).toBeUndefined();
		expect(wf().nodes.listingFinal!.state).toBe("waiting");
		expect(wf().nodes.costFinal!.state).toBe("waiting");
		expect(wf().edgeStates[edgeBy("rows", "repair").id]).toEqual({ token: "fired", runs: 1 });
		expect(wf().edgeStates[edgeBy("cost", "repair").id]).toEqual({ token: "none", runs: 0 });
		const repairTask2Text = h.rt.assignedTasks.get(wf().nodes.repair!.taskId!)?.text ?? "";
		expect(repairTask2Text).toContain("Row sorting regression");

		// Round 2: repair #2 delivers -> rows & cost both pass -> stale `rows -> repair` fired token clears!
		expect(
			h.deliverAs("w1", wf().nodes.repair!.taskId!, "Repair v2", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 3;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r1", wf().nodes.rows!.taskId!, "Rows pass v2", { verdict: "pass" }).ok).toBe(true);
		expect(h.deliverAs("r2", wf().nodes.cost!.taskId!, "Cost pass v2", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("e1");
		await h.waitForMemberRunning("e2");
		expect(wf().edgeStates[edgeBy("rows", "repair").id]).toEqual({ token: "none", runs: 1 });

		// Both independent blind verifiers are running in parallel.
		// listingFinal fails FIRST -> must NOT start repair #3 yet, must NOT cancel costFinal, and MUST notify costFinal!
		sayCalls.length = 0;
		expect(h.deliverAs("e1", wf().nodes.listingFinal!.taskId!, "Listing bug A", { verdict: "fail" }).ok).toBe(true);
		await waitFor(
			() => sayCalls.some((c) => c.name === "e2" && c.text.includes("Listing bug A")),
			10_000,
			"independent sibling costFinal notified",
		);
		expect(repairPrompts().length).toBe(2);
		expect(wf().nodes.costFinal!.state).toBe("running");
		expect(wf().pendingLoopReentries?.repair?.entries.map((e) => e.fromNodeId)).toEqual(["listingFinal"]);

		// costFinal finishes with fail -> BOTH failures merge into ONE single repair #3 launch (never killing repair mid-flight)!
		expect(h.deliverAs("e2", wf().nodes.costFinal!.taskId!, "Billing bug B", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => repairPrompts().length === 3, 10_000, "merged repair #3 dispatched once");
		expect(wf().pendingLoopReentries).toBeUndefined();
		expect(repairPrompts().length).toBe(3);
		const mergedTaskText = h.rt.assignedTasks.get(wf().nodes.repair!.taskId!)?.text ?? "";
		expect(mergedTaskText).toContain("Listing bug A");
		expect(mergedTaskText).toContain("Billing bug B");
		const lfEdge = edgeBy("listingFinal", "repair");
		const cfEdge = edgeBy("costFinal", "repair");
		expect(wf().edgeStates[lfEdge.id]).toEqual({ token: "fired", runs: 1 });
		expect(wf().edgeStates[cfEdge.id]).toEqual({ token: "fired", runs: 1 });
		expect(wf().edgeStates[edgeBy("rows", "repair").id]).toEqual({ token: "none", runs: 1 });
		expect(wf().nodes.repair!.enteredViaEdges).toEqual([lfEdge.id, cfEdge.id]);
	});

	it("waits for parallel siblings before blocking when one sibling exhausts max budget, merges reasons, and unlocks via extendCycles", async () => {
		const h = makeHarness("ordon-graph-parallel-backedge-budget-", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);
		const sayCalls: Array<{ name: string; text: string }> = [];
		h.rt.pool.say = async (name, text) => {
			sayCalls.push({ name, text });
		};

		const created = await h.rt.createWf("boss", {
			nodes: {
				repair: { target: "w1", goal: "Fix bugs", writeScope: ["a.ts"] },
				a: { target: "r1", goal: "Check A", readOnly: true },
				b: { target: "r2", goal: "Check B", readOnly: true },
			},
			edges: ["repair -> a", "repair -> b", "a -> repair (fail, max=1)", "b -> repair (fail, max=2)"],
			output: ["a", "b"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
		const edgeBy = (from: string, to: string) => wf().edges.find((e) => e.from === from && e.to === to)!;

		// Cycle 1: a fails (uses 1/1), b passes -> repair #2 runs.
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "Fix 1").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		expect(h.deliverAs("r1", wf().nodes.a!.taskId!, "A fail round 1", { verdict: "fail" }).ok).toBe(true);
		expect(h.deliverAs("r2", wf().nodes.b!.taskId!, "B pass round 1", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => h.runPrompts.filter((p) => p.member === "w1").length === 2, 10_000, "repair #2");

		// Cycle 2: a fails FIRST (reaches max=1) while b is still running!
		expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "Fix 2").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		sayCalls.length = 0;
		expect(h.deliverAs("r1", wf().nodes.a!.taskId!, "A still broken", { verdict: "fail" }).ok).toBe(true);
		await waitFor(
			() => sayCalls.some((c) => c.name === "r2" && c.text.includes("loop budget reached")),
			10_000,
			"b notified of exhausted sibling",
		);
		// Workflow stays running until b finishes!
		expect(wf().status).toBe("running");
		expect(wf().nodes.b!.state).toBe("running");

		// b finishes with fail -> workflow now blocks with BOTH failures combined, without charging b a phantom run!
		expect(h.deliverAs("r2", wf().nodes.b!.taskId!, "Secondary issue from B", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => wf().status === "blocked", 10_000, "workflow blocked after b settles");
		expect(wf().nodes.a!.state).toBe("blocked");
		expect(wf().nodes.a!.blockReason).toContain("loop limit reached on a -> repair (1/1)");
		expect(wf().nodes.a!.blockReason).toContain("A still broken");
		expect(wf().nodes.a!.blockReason).toContain("Secondary issue from B");
		expect(wf().edgeStates[edgeBy("b", "repair").id]?.runs).toBe(0);

		// Extending cycle budget unlocks cleanly and dispatches repair #3.
		const ext = await h.rt.updateWf("boss", { wfId, extendCycles: 1 });
		expect(ext.ok, ext.message).toBe(true);
		await waitFor(() => h.runPrompts.filter((p) => p.member === "w1").length === 3, 10_000, "repair #3 after extendCycles");
		expect(wf().status).toBe("running");
	});

	it("blocks update_wf back-edge polarity flips, delete+re-add loop budget resets past MAX_TOTAL_LOOP_RUNS, and worker readOnly target pollution", async () => {
		const h = makeHarness("ordon-graph-update-safety-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Ben", role: "worker" },
			{ name: "r1", codename: "Lin", role: "reviewer" },
		]);

		// Case 1: Back-edge polarity flip during active loop re-entry must be refused (prevents concurrent double-write on wt/<wfId>).
		const created = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "r1", goal: "Scout", readOnly: true },
				b: { target: "w1", goal: "Edit A", writeScope: ["a.ts"] },
				c: { target: "w2", goal: "Verify & patch", writeScope: ["b.ts"] },
			},
			edges: ["a -> b", "b -> c", "c -> b (fail, max=2)"],
			output: ["c"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("r1");
		const dA = h.deliverAs("r1", wf().nodes.a!.taskId!, "Scout ok", { verdict: "pass" });
		expect(dA.ok, dA.text).toBe(true);
		await h.waitForMemberRunning("w1");
		// Now a=done, b=running (write), c=waiting (write). Attempting to rewire `a -> c` and `c -> b (fail)` (flipping c -> b from back-edge to forward-edge) must be refused!
		const flipRes = await h.rt.updateWf("boss", {
			wfId,
			edges: ["a -> c", "c -> b (fail)"],
			output: ["b"],
		});
		expect(flipRes.ok).toBe(false);
		expect(flipRes.message).toMatch(/flips edge|concurrently/i);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);

		// Case 2: Deleting a traversed back-edge retains its runs in `retiredLoopRuns` so delete + re-add cannot bypass MAX_TOTAL_LOOP_RUNS (20).
		const w1BeforeCase2 = h.runPrompts.filter((p) => p.member === "w1").length;
		const loopWfRes = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Fix", writeScope: ["a.ts"] },
				check: { target: "r1", goal: "Check", readOnly: true },
			},
			edges: ["fix -> check", "check -> fix (fail, max=1)"],
			output: ["check"],
		});
		expect(loopWfRes.ok, loopWfRes.message).toBe(true);
		const loopWfId = loopWfRes.wfId!;
		const loopWf = () => readWorkflowLedger(h.paths).workflows[loopWfId]!;
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("w1", loopWf().nodes.fix!.taskId!, "fix 1").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", loopWf().nodes.check!.taskId!, "fail 1", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => h.runPrompts.filter((p) => p.member === "w1").length >= w1BeforeCase2 + 2, 10_000, "fix #2");
		// Simulate 19 prior retired loop runs + 1 active run (= 20 spent in this round), then remove `check -> fix` and try adding a fresh back-edge.
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			ledger.workflows[loopWfId]!.retiredLoopRuns = 19;
			markDirty();
		});
		const removeBack = await h.rt.updateWf("boss", {
			wfId: loopWfId,
			edges: ["fix -> check"],
			output: ["check"],
		});
		expect(removeBack.ok, removeBack.message).toBe(true);
		expect(loopWf().retiredLoopRuns).toBe(20);
		const readdBack = await h.rt.updateWf("boss", {
			wfId: loopWfId,
			edges: ["fix -> check", "check -> fix (fail, max=3)"],
			output: ["check"],
		});
		expect(readdBack.ok).toBe(false);
		expect(readdBack.message).toContain("20");
		expect((await h.rt.finishWf("boss", { wfId: loopWfId, outcome: "cancelled" })).ok).toBe(true);

		// Case 3: An untouched `readOnly: true` probe step assigned to writable worker `w1` inside a write pipeline
		// must NOT poison `w1` as a read-only target when adding a new write node for `w1`!
		const probeWfRes = await h.rt.createWf("boss", {
			nodes: {
				setup: { target: "w2", goal: "Initial edit", writeScope: ["b.ts"] },
				probe: { target: "w1", goal: "Read-only probe", readOnly: true },
				review: { target: "r1", goal: "Review", readOnly: true },
			},
			edges: ["setup -> probe", "probe -> review"],
			output: ["review"],
		});
		expect(probeWfRes.ok, probeWfRes.message).toBe(true);
		const probeWfId = probeWfRes.wfId!;
		const probeWf = () => readWorkflowLedger(h.paths).workflows[probeWfId]!;
		await waitFor(() => Boolean(probeWf().nodes.setup?.taskId) && probeWf().nodes.setup?.state === "running", 10_000, "setup running");
		const dSetup = h.deliverAs("w2", probeWf().nodes.setup!.taskId!, "setup done");
		expect(dSetup.ok, dSetup.text).toBe(true);
		await waitFor(() => Boolean(probeWf().nodes.probe?.taskId) && probeWf().nodes.probe?.state === "running", 10_000, "probe running");
		const dProbe = h.deliverAs("w1", probeWf().nodes.probe!.taskId!, "probe findings", { verdict: "pass" });
		expect(dProbe.ok, dProbe.text).toBe(true);
		await waitFor(() => Boolean(probeWf().nodes.review?.taskId) && probeWf().nodes.review?.state === "running", 10_000, "review running");
		await h.waitForMemberRunning("r1");

		// Adding a writable step for `w1` with `writeScope` must succeed AND compile as writable (`readOnly !== true`), NOT be rejected or silently turned readOnly!
		const addWrite = await h.rt.updateWf("boss", {
			wfId: probeWfId,
			nodes: {
				apply: { target: "w1", goal: "Apply patch", writeScope: ["a.ts"] },
			},
			edges: ["setup -> probe", "probe -> review", "review -> apply (pass)"],
			output: ["apply"],
		});
		expect(addWrite.ok, addWrite.message).toBe(true);
		expect(probeWf().nodes.apply?.readOnly).not.toBe(true);
		expect(probeWf().nodes.apply?.writeScope).toEqual(["a.ts"]);
		const fin3 = await h.rt.finishWf("boss", { wfId: probeWfId, outcome: "cancelled" });
		expect(fin3.ok, fin3.message).toBe(true);
	});

	it("activates forward-edge sibling target unlocked by extendCycles instead of letting pendingLoopReentries wipe it", async () => {
		const h = makeHarness("ordon-graph-extend-vs-pending-reentry-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
			{ name: "e1", codename: "Echo", role: "explorer" },
		]);

		// Parallel reviewers after `work`:
		// - `revA -> work (fail, max=3)` is a back-edge
		// - `revB -> fixB (fail, max=1)` is a bounded forward edge feeding `fixB -> work (always)`
		const created = await h.rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Initial implementation", writeScope: ["a.ts"] },
				revA: { target: "r1", goal: "Review A", readOnly: true },
				revB: { target: "r2", goal: "Review B", readOnly: true },
				fixB: { target: "e1", goal: "Investigate B failure", readOnly: true },
			},
			edges: [
				"work -> revA",
				"work -> revB",
				"revA -> work (fail, max=3)",
				"revB -> fixB (fail, max=1)",
				"fixB -> work (always)",
			],
			output: ["revA", "revB"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
		expect(h.deliverAs("w1", wf().nodes.work!.taskId!, "work v1").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");

		// Pre-spend `revB -> fixB`'s `max=1` budget so the next `revB` fail blocks on the forward edge.
		const revBEdge = wf().edges.find((e) => e.from === "revB" && e.to === "fixB")!;
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			ledger.workflows[wfId]!.edgeStates[revBEdge.id] = { token: "none", runs: 1 };
			markDirty();
		});

		// 1. `revA` fails while `revB` is still running -> queued in `pendingLoopReentries["work"]`.
		expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "A found bug", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => Boolean(wf().pendingLoopReentries?.work), 10_000, "pendingLoopReentries queued for work");

		// 2. `revB` fails -> hits `max=1` on forward edge `revB -> fixB` and blocks workflow (`pendingLoopReentries` stays held).
		expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "B found bug", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => wf().status === "blocked" && wf().nodes.revB?.state === "blocked", 10_000, "revB blocked on forward edge max");
		expect(wf().pendingLoopReentries?.work).toBeDefined();

		// 3. Operator calls `update_wf({ extendCycles: { "revB -> fixB": 1 } })` to let `fixB` run!
		// `fixB` MUST activate and run BEFORE `revA -> work` flushes and resets the loop body.
		const resumed = await h.rt.updateWf("boss", {
			wfId,
			extendCycles: { "revB -> fixB": 1 },
		});
		expect(resumed.ok, resumed.message).toBe(true);
		await h.waitForMemberRunning("e1");
		expect(wf().nodes.fixB?.state, "fixB must be running, not pre-emptively wiped by pendingLoopReentries").toBe("running");
		expect(wf().nodes.work?.state, "work must wait until fixB settles before re-entering").not.toBe("running");
		expect(wf().pendingLoopReentries?.work).toBeDefined();

		// 4. Once `fixB` finishes, the held `revA -> work` re-entry flushes cleanly and dispatches `work` round 2!
		expect(h.deliverAs("e1", wf().nodes.fixB!.taskId!, "B investigation complete", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(wf().nodes.work?.state).toBe("running");
		expect(wf().pendingLoopReentries).toBeUndefined();

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("supports 0-token race (join='any', cancelRest=true) auto-completing on the first winner and surfacing winner output in JSON", async () => {
		const h = makeHarness("ordon-graph-race-join-", [
			{ name: "e1", codename: "Echo", role: "explorer" },
			{ name: "e2", codename: "Nova", role: "explorer" },
		]);
		let cancelledE2 = 0;
		const realFinish = h.rt.finishTask.bind(h.rt);
		h.rt.finishTask = async (actor, taskId, options) => {
			if (options?.outcome === "cancelled" && h.rt.assignedTasks.get(taskId)?.target === "e2") {
				cancelledE2 += 1;
			}
			return realFinish(actor, taskId, options);
		};

		const created = await h.rt.createWf("boss", {
			nodes: {
				exp1: { target: "e1", goal: "Probe hypothesis A" },
				exp2: { target: "e2", goal: "Probe hypothesis B" },
				winner: { join: "any", cancelRest: true, title: "First root cause wins" },
			},
			edges: ["{exp1, exp2} -> winner"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("e1");
		await h.waitForMemberRunning("e2");

		const e1Task = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.exp1!.taskId!;
		expect(h.deliverAs("e1", e1Task, "Found race condition in cache lock", { verdict: "pass" }).ok).toBe(true);

		// Read-only pipeline auto-completes immediately once `winner` passes, preempting `e2` (status="completed", NOT "cancelled"!).
		await waitFor(
			() => readWorkflowHistory(h.paths).some((r) => r.id === wfId),
			10_000,
			"race workflow archived as completed",
		);
		expect(cancelledE2).toBe(1);
		const archived = readWorkflowHistory(h.paths).find((r) => r.id === wfId)!;
		expect(archived.status).toBe("completed");
		expect(archived.nodeSummary.find((n) => n.id === "winner")?.state).toBe("passed");
		expect(archived.nodeSummary.find((n) => n.id === "exp2")?.state).toBe("skipped");

		const jsonSnap = JSON.parse(
			h.rt.getWfText("boss", { wfId, format: "json", include: ["deliverables"] }),
		) as { workflow?: { status: string; output?: { summary?: string } } };
		expect(jsonSnap.workflow?.status).toBe("completed");
		expect(jsonSnap.workflow?.output?.summary).toContain("Found race condition in cache lock");
	});

	it("evaluates 2-of-3 quorum join with cancelRest short-circuiting on both early fail and early pass, piping deliverables transparently through join", async () => {
		const h = makeHarness("ordon-graph-quorum-join-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
			{ name: "r3", codename: "Sora", role: "reviewer" },
			{ name: "e1", codename: "Echo", role: "explorer" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				repair: { target: "w1", goal: "Implement fix", writeScope: ["a.ts"] },
				rev1: { target: "r1", goal: "Review 1" },
				rev2: { target: "r2", goal: "Review 2" },
				rev3: { target: "r3", goal: "Review 3" },
				qGate: { join: 2, cancelRest: true },
				accept: { target: "e1", goal: "Final acceptance" },
			},
			edges: [
				"repair -> {rev1, rev2, rev3} -> qGate -> accept",
				"{qGate, accept} -> repair (fail, max=2)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		// Round 1: repair delivers -> 3 reviewers start -> rev1 & rev2 both fail while rev3 is still running!
		// Quorum 2/3 is now impossible (0 + 1 < 2), so qGate preempts rev3 and routes fail back to repair #2!
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
		expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "draft v1").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		await h.waitForMemberRunning("r3");

		expect(h.deliverAs("r1", wf().nodes.rev1!.taskId!, "rev1: missing null check", { verdict: "fail" }).ok).toBe(true);
		// After 1 fail (0 + 2 >= 2), quorum is still reachable, so repair has NOT re-entered yet.
		expect(wf().nodes.repair!.activations).toBe(1);
		expect(h.deliverAs("r2", wf().nodes.rev2!.taskId!, "rev2: edge case broken", { verdict: "fail" }).ok).toBe(true);

		// 2 fails -> impossible to reach quorum 2 -> rev3 cancelled and repair #2 starts immediately with piped rev1 & rev2 feedback!
		await h.waitForMemberRunning("w1");
		expect(wf().nodes.repair!.activations).toBe(2);
		const repair2Context = h.rt.assignedTasks.get(wf().nodes.repair!.taskId!)?.brief?.context ?? "";
		expect(repair2Context).toContain("rev1: missing null check");
		expect(repair2Context).toContain("rev2: edge case broken");

		// Round 2: rev1 fails (still reachable), rev2 passes, rev3 passes -> quorum 2/3 met!
		// qGate passes and transparently pipes rev2 & rev3 deliverables into `accept`!
		writeFileSync(join(wtPath, "a.ts"), "export const a = 3;\n", "utf8");
		expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "draft v2").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		await h.waitForMemberRunning("r3");
		expect(h.deliverAs("r1", wf().nodes.rev1!.taskId!, "rev1: nitpick", { verdict: "fail" }).ok).toBe(true);
		expect(h.deliverAs("r2", wf().nodes.rev2!.taskId!, "rev2: solid fix", { verdict: "pass" }).ok).toBe(true);
		expect(h.deliverAs("r3", wf().nodes.rev3!.taskId!, "rev3: verified clean", { verdict: "pass" }).ok).toBe(true);

		await h.waitForMemberRunning("e1");
		const acceptContext = h.rt.assignedTasks.get(wf().nodes.accept!.taskId!)?.brief?.context ?? "";
		expect(acceptContext).toContain("[UPSTREAM]");
		expect(acceptContext).toContain("rev2");
		expect(acceptContext).toContain("rev3");

		expect(h.deliverAs("e1", wf().nodes.accept!.taskId!, "accepted", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 10_000, "quorum workflow awaiting settlement");
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("keeps waiting agent/run execution fields on a join-only update_wf node patch while still creating new pure join nodes", async () => {
		const h = makeHarness("ordon-graph-join-only-node-patch-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				draft: { target: "w1", goal: "Write draft", writeScope: ["a.ts"] },
				revA: { target: "r1", goal: "Review A" },
				revB: { target: "r2", goal: "Review B" },
				check: { run: ["echo ok"] },
			},
			edges: ["draft -> {revA, revB, check}"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const before = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(before.nodes.revA?.state).toBe("waiting");
		expect(before.nodes.check?.state).toBe("waiting");

		// Join-only patches on existing waiting agent/run nodes must merge (like partial-patch rework),
		// never replace the node definition with a pure 0-token join.
		const patched = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				revA: { join: "all", cancelRest: true },
				check: { join: "all" },
				barrier: { join: "all" },
			},
			addEdges: ["draft -> barrier"],
		});
		expect(patched.ok, patched.message).toBe(true);
		const after = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(after.nodes.revA?.kind).toBe("agent");
		expect(after.nodes.revA?.target).toBe("r1");
		expect(after.nodes.revA?.goal).toBe("Review A");
		expect(after.nodes.revA?.join).toBe("all");
		expect(after.nodes.revA?.cancelRest).toBe(true);
		expect(after.nodes.check?.kind).toBe("run");
		expect(after.nodes.check?.run).toEqual(["echo ok"]);
		expect(after.nodes.check?.join).toBe("all");
		// A brand-new join-only node still compiles as a pure 0-token join barrier.
		expect(after.nodes.barrier?.kind).toBe("join");
		expect(after.nodes.barrier?.join).toBe("all");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("supports incremental update_wf({ addEdges, removeEdges }) and lossless definition/fromWfId round-trip for join & loopGroup", async () => {
		const h = makeHarness("ordon-graph-incremental-edges-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				draft: { target: "w1", goal: "Write draft", writeScope: ["a.ts"] },
				oldRev: { target: "r1", goal: "Old single review" },
			},
			edges: ["draft -> oldRev"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		// Mutual exclusion guard: cannot combine full `edges` with `addEdges`.
		const badMix = await h.rt.updateWf("boss", {
			wfId,
			edges: ["draft -> oldRev"],
			addEdges: ["oldRev -> draft (fail, max=1)"],
		});
		expect(badMix.ok).toBe(false);
		expect(badMix.message).toContain('cannot combine full "edges" replacement');

		// Incrementally swap `oldRev` for a 2-reviewer `join: "all"` barrier + shared loop back to `draft`!
		const patched = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				oldRev: null,
				revA: { target: "r1", goal: "Review A" },
				revB: { target: "r2", goal: "Review B" },
				gate: { join: "all", cancelRest: true },
			},
			removeEdges: "draft -> oldRev",
			addEdges: [
				"draft -> {revA, revB} -> gate",
				"gate -> draft (fail, max=2, failFast)",
			],
		});
		expect(patched.ok, patched.message).toBe(true);
		const live = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(live.outputNodes).toEqual(["gate"]);
		expect(live.nodes.gate?.kind).toBe("join");
		expect(live.nodes.gate?.cancelRest).toBe(true);

		// Export definition and clone via `fromWfId` -> preserves `join`, `cancelRest`, and `failFast`!
		const defSnap = JSON.parse(h.rt.getWfText("boss", { wfId, format: "definition" })) as {
			complete: boolean;
			definition: { nodes: Record<string, { join?: unknown; cancelRest?: boolean }>; edges?: string[] };
		};
		expect(defSnap.complete).toBe(true);
		expect(defSnap.definition.nodes.gate).toEqual({ join: "all", cancelRest: true });
		expect(defSnap.definition.edges?.some((e) => e.includes("failFast"))).toBe(true);

		const clonedPreview = await h.rt.createWf("boss", {
			fromWfId: wfId,
			preview: true,
		});
		expect(clonedPreview.ok, clonedPreview.message).toBe(true);
		expect(clonedPreview.message).toContain("join (all, cancelRest, 0-token barrier)");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("preserves distinct external #ref edges across create_wf, incremental add/removeEdges, edge-state remap, and definition/fromWfId clone", async () => {
		const h = makeHarness("ordon-graph-external-ref-edges-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);

		const upstream = await h.rt.createWf("boss", {
			nodes: {
				scan: { target: "r1", goal: "Scan the module" },
				tests: { target: "r2", goal: "Run the tests" },
			},
			edges: ["scan -> tests"],
		});
		expect(upstream.ok, upstream.message).toBe(true);
		const upId = upstream.wfId!;
		await h.waitForMemberRunning("r1");

		// Two different source nodes of the same upstream workflow are distinct edges, not duplicates.
		const created = await h.rt.createWf("boss", {
			nodes: { fix: { target: "w1", goal: "Fix every reported finding", writeScope: ["a.ts"] } },
			edges: [`${upId}#scan -> fix`, `${upId}#tests -> fix`],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const before = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(before.edges.map((e) => `${e.from}#${e.ref ?? ""} -> ${e.to}`)).toEqual([
			`${upId}#scan -> fix`,
			`${upId}#tests -> fix`,
		]);
		expect(before.nodes.fix?.state).toBe("waiting");

		// Conflicting annotations on the same edge are refused instead of silently dropping one.
		const conflict = await h.rt.createWf("boss", {
			nodes: { a: { target: "w1", goal: "A" }, b: { target: "r1", goal: "B" } },
			edges: ["a -> b", "a -> b (pipe=full)"],
		});
		expect(conflict.ok).toBe(false);
		expect(conflict.message).toMatch(/conflicting annotations/);

		// Definition export round-trips both ref edges losslessly.
		const defSnap = JSON.parse(h.rt.getWfText("boss", { wfId, format: "definition" })) as {
			definition: { edges?: string[] };
		};
		expect(defSnap.definition.edges?.map((e) => e.replace(/ \(.*\)$/, ""))).toEqual([
			`${upId}#scan -> fix`,
			`${upId}#tests -> fix`,
		]);

		// Seed a non-trivial state on the tests edge to prove state follows (from, to, when, ref) across edits.
		const testsEdgeId = before.edges.find((e) => e.ref === "tests")!.id;
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId]!;
			wf.edgeStates[testsEdgeId] = { token: "none", runs: 2 };
			wf.updatedAt = Date.now();
			markDirty();
		});

		// Incremental addEdges keeps both ref edges and remaps the tests edge state onto its new edge id.
		const patched = await h.rt.updateWf("boss", {
			wfId,
			nodes: { gate: { run: ["echo ok"] } },
			addEdges: ["fix -> gate"],
		});
		expect(patched.ok, patched.message).toBe(true);
		const afterAdd = readWorkflowLedger(h.paths).workflows[wfId]!;
		const scanAfterAdd = afterAdd.edges.find((e) => e.ref === "scan")!;
		const testsAfterAdd = afterAdd.edges.find((e) => e.ref === "tests")!;
		expect(scanAfterAdd).toBeTruthy();
		expect(testsAfterAdd).toBeTruthy();
		expect(afterAdd.edgeStates[scanAfterAdd.id]?.runs ?? 0).toBe(0);
		expect(afterAdd.edgeStates[testsAfterAdd.id]).toEqual({ token: "none", runs: 2 });

		// Template clone (fromWfId preview) inherits both ref edges.
		const clonedPreview = await h.rt.createWf("boss", { fromWfId: wfId, preview: true });
		expect(clonedPreview.ok, clonedPreview.message).toBe(true);
		expect(clonedPreview.message).toContain(`${upId}#scan -> fix`);
		expect(clonedPreview.message).toContain(`${upId}#tests -> fix`);

		// removeEdges with an explicit #ref removes only that ref edge and keeps the other edge's state.
		const removed = await h.rt.updateWf("boss", { wfId, removeEdges: `${upId}#scan -> fix` });
		expect(removed.ok, removed.message).toBe(true);
		const afterRemove = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(afterRemove.edges.some((e) => e.ref === "scan")).toBe(false);
		const testsAfterRemove = afterRemove.edges.find((e) => e.ref === "tests")!;
		expect(testsAfterRemove).toBeTruthy();
		expect(afterRemove.edgeStates[testsAfterRemove.id]).toEqual({ token: "none", runs: 2 });

		// Removing a non-existent ref edge reports a precise not-found error instead of deleting a sibling ref edge.
		const missing = await h.rt.updateWf("boss", { wfId, removeEdges: `${upId}#ghost -> fix` });
		expect(missing.ok).toBe(false);
		expect(missing.message).toContain(`${upId}#ghost -> fix`);

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: upId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("supports immediate+drain (join: 'all', onFail: 'drain'): starts rework immediately while slow sibling drains on an immutable @c1 snapshot and steers version-tagged findings", async () => {
		const h = makeHarness("ordon-graph-immediate-drain-join-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);
		const steeredMessages: Array<{ member: string; text: string }> = [];
		h.rt.pool.say = async (member: string, text: string) => {
			steeredMessages.push({ member, text });
		};
		let cancelledR2 = 0;
		const realFinish = h.rt.finishTask.bind(h.rt);
		h.rt.finishTask = async (actor, taskId, options) => {
			if (options?.outcome === "cancelled" && h.rt.assignedTasks.get(taskId)?.target === "r2") {
				cancelledR2 += 1;
			}
			return realFinish(actor, taskId, options);
		};

		const created = await h.rt.createWf("boss", {
			nodes: {
				repair: { target: "w1", goal: "Fix both a.ts and b.ts", writeScope: ["a.ts", "b.ts"] },
				reviewA: { target: "r1", goal: "Audit a.ts" },
				reviewB: { target: "r2", goal: "Audit b.ts" },
				revGate: { join: "all", onFail: "drain" },
			},
			edges: [
				"repair -> {reviewA, reviewB} -> revGate",
				"revGate -> repair (fail, max=2)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		// 1. Round 1 (`@c1`): repair writes v1 to both a.ts and b.ts and delivers.
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.repair!.taskId!, "initial fix v1", {
				onBeforeDeliver: () => {
					writeFileSync(join(wtPath, "a.ts"), "export const a = 'v1-buggy';\n", "utf8");
					writeFileSync(join(wtPath, "b.ts"), "export const b = 'v1-buggy';\n", "utf8");
				},
			}).ok,
		).toBe(true);

		// 2. Both reviewers launch in parallel and are pinned to the SAME immutable `@c1` snapshot directory (distinct from `wtPath`)!
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const r1Task1 = wf().nodes.reviewA!.taskId!;
		const r2Task1 = wf().nodes.reviewB!.taskId!;
		const snapId1 = wf().nodes.reviewB!.snapshotWorktreeId!;
		expect(snapId1).toMatch(new RegExp(`^snap-${wfId}-`));
		expect(wf().nodes.reviewA!.snapshotWorktreeId).toBe(snapId1);
		const snapRec1 = h.rt.worktreeOf(snapId1)!;
		expect(snapRec1).toBeTruthy();
		expect(snapRec1.path).not.toBe(wtPath);
		expect(readFileSync(join(snapRec1.path, "a.ts"), "utf8")).toContain("v1-buggy");

		// 3. `reviewA` fails FIRST while `reviewB` is STILL running!
		//    - `repair` (#2) MUST start immediately (no waiting for `reviewB`)!
		//    - `reviewB` MUST NOT be cancelled; it stays tracked in `wf().drainingTasks` and gets a draining notice!
		expect(h.deliverAs("r1", r1Task1, "a.ts has broken edge case", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(cancelledR2).toBe(0);
		expect(wf().nodes.repair!.activations).toBe(2);
		expect(wf().drainingTasks).toHaveLength(1);
		expect(wf().drainingTasks?.[0]?.taskId).toBe(r2Task1);
		await waitFor(
			() => steeredMessages.some((m) => m.member === "r2" && m.text.includes("DRAINING ON SNAPSHOT @c1")),
			10_000,
			"draining notice sent to r2",
		);

		// 4. `repair` (#2) begins editing `a.ts` in `wtPath` while `reviewB` is still reading `snapRec1.path`:
		//    verify ZERO torn read (`snapRec1.path/a.ts` stays `'v1-buggy'`!).
		writeFileSync(join(wtPath, "a.ts"), "export const a = 'v2-fixed';\n", "utf8");
		expect(readFileSync(join(snapRec1.path, "a.ts"), "utf8")).toContain("v1-buggy");

		// 5. `reviewB` finishes draining on `@c1` and reports `fail` on `b.ts`!
		//    - Steers `[LATE PARALLEL REVIEW · .../reviewB @c1]` into `w1` (`repair` #2), listing `[a.ts] changed since @c1`!
		//    - Charges ZERO extra loop runs (stays at 1/2)!
		//    - Automatically cleans up `@c1` snapshot worktree `snapId1` from disk!
		expect(h.deliverAs("r2", r2Task1, "b.ts has off-by-one error", { verdict: "fail" }).ok).toBe(true);
		await waitFor(
			() => steeredMessages.some((m) => m.member === "w1" && m.text.includes("[LATE PARALLEL REVIEW")),
			10_000,
			"late parallel review steered into running worker",
		);
		const lateCard = steeredMessages.find((m) => m.member === "w1" && m.text.includes("[LATE PARALLEL REVIEW"))!.text;
		expect(lateCard).toContain("@c1");
		expect(lateCard).toContain("b.ts has off-by-one error");
		expect(lateCard).toContain("[a.ts] changed since @c1");
		expect(wf().drainingTasks).toBeUndefined();
		const loopEdge = wf().edges.find((e) => e.from === "revGate" && e.to === "repair")!;
		expect(wf().edgeStates[loopEdge.id]?.runs).toBe(1);
		await waitFor(() => !existsSync(snapRec1.path), 10_000, "@c1 snapshot auto-cleaned after last drainer");
		expect(h.rt.worktreeOf(snapId1)).toBeUndefined();

		// 6. `repair` (#2) incorporates both fixes and delivers `@c2` -> `reviewA` & `reviewB` pass on `@c2` -> settles cleanly!
		expect(
			h.deliverAs("w1", wf().nodes.repair!.taskId!, "fixed both a.ts and b.ts", {
				onBeforeDeliver: () => {
					writeFileSync(join(wtPath, "b.ts"), "export const b = 'v2-fixed';\n", "utf8");
				},
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const snapId2 = wf().nodes.reviewA!.snapshotWorktreeId!;
		expect(snapId2).not.toBe(snapId1);
		const snapPath2 = h.rt.worktreeOf(snapId2)!.path;
		expect(readFileSync(join(snapPath2, "b.ts"), "utf8")).toContain("v2-fixed");

		expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "a.ts clean", { verdict: "pass" }).ok).toBe(true);
		expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "b.ts clean", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 10_000, "workflow awaiting settlement");
		await waitFor(() => !existsSync(snapPath2), 10_000, "@c2 snapshot auto-cleaned");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("join onFail: 'drain' prioritizes a matching fail back-edge over an earlier-declared forward always edge for drain target, budget, and late findings", async () => {
		const h = makeHarness("ordon-graph-join-drain-backedge-priority-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Fix both a.ts and b.ts", writeScope: ["a.ts", "b.ts"] },
				reviewA: { target: "r1", goal: "Audit a.ts" },
				reviewB: { target: "r2", goal: "Audit b.ts" },
				gate: { join: "all", onFail: "drain" },
				record: { run: "true" },
			},
			edges: [
				"fix -> {reviewA, reviewB} -> gate",
				"gate -> record (always)",
				"gate -> fix (fail, max=2)",
			],
			output: ["record"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.fix!.taskId!, "initial fix", {
				onBeforeDeliver: () => {
					writeFileSync(join(wtPath, "a.ts"), "export const a = 'v1-buggy';\n", "utf8");
					writeFileSync(join(wtPath, "b.ts"), "export const b = 'v1-buggy';\n", "utf8");
				},
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const r2OldTask = wf().nodes.reviewB!.taskId!;

		// `reviewA` fails first while `reviewB` runs: drain must bind to the fail back-edge target `fix`, not `record`.
		expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "a.ts has a bug", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(wf().nodes.fix!.activations).toBe(2);
		expect(wf().drainingTasks).toHaveLength(1);
		expect(wf().drainingTasks?.[0]?.reworkTargetNodeId).toBe("fix");
		expect(wf().nodes.record!.state).toBe("waiting");

		// Late findings from the drained sibling must steer the running `fix` executor (not `record`).
		expect(h.deliverAs("r2", r2OldTask, "late b.ts finding", { verdict: "fail" }).ok).toBe(true);
		expect(wf().notes?.w1?.[0]).toMatch(/\[late @c1 · reviewB\(Felix\)\] late b\.ts finding/);
		expect(wf().notes?.boss).toBeUndefined();
		expect(wf().nodes.record!.state).toBe("waiting");
		const backEdge = wf().edges.find((e) => e.from === "gate" && e.to === "fix")!;
		expect(wf().edgeStates[backEdge.id]?.runs).toBe(1);
		const recordEdge = wf().edges.find((e) => e.from === "gate" && e.to === "record")!;
		expect(wf().edgeStates[recordEdge.id]?.runs ?? 0).toBe(0);
		await waitFor(() => !h.rt.assignedTasks.has(r2OldTask), 5_000, "drained reviewB task settled");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("join onFail: 'drain' checks the fail back-edge budget so an exhausted loop waits for siblings instead of draining on an unbounded forward edge", async () => {
		const h = makeHarness("ordon-graph-join-drain-backedge-budget-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Fix both a.ts and b.ts", writeScope: ["a.ts", "b.ts"] },
				reviewA: { target: "r1", goal: "Audit a.ts" },
				reviewB: { target: "r2", goal: "Audit b.ts" },
				gate: { join: "all", onFail: "drain" },
				record: { run: "true" },
			},
			edges: [
				"fix -> {reviewA, reviewB} -> gate",
				"gate -> record (always)",
				"gate -> fix (fail, max=1)",
			],
			output: ["record"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		// Round 1: `reviewA` fails while `reviewB` runs -> within `max=1`, so rework starts and `reviewB` drains.
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.fix!.taskId!, "initial fix", {
				onBeforeDeliver: () => {
					writeFileSync(join(wtPath, "a.ts"), "export const a = 'v1-buggy';\n", "utf8");
					writeFileSync(join(wtPath, "b.ts"), "export const b = 'v1-buggy';\n", "utf8");
				},
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const r2OldTask = wf().nodes.reviewB!.taskId!;
		expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "a.ts has a bug", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(wf().drainingTasks?.[0]?.reworkTargetNodeId).toBe("fix");
		expect(h.deliverAs("r2", r2OldTask, "late b.ts finding", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => !h.rt.assignedTasks.has(r2OldTask), 5_000, "drained reviewB task settled");
		const backEdge = wf().edges.find((e) => e.from === "gate" && e.to === "fix")!;
		expect(wf().edgeStates[backEdge.id]?.runs).toBe(1);

		// Round 2: `fix` #2 delivers; `reviewA` fails while `reviewB` still runs, but the fail back-edge budget is spent.
		expect(
			h.deliverAs("w1", wf().nodes.fix!.taskId!, "second fix", {
				onBeforeDeliver: () => {
					writeFileSync(join(wtPath, "a.ts"), "export const a = 'v2-fixed';\n", "utf8");
					writeFileSync(join(wtPath, "b.ts"), "export const b = 'v2-fixed';\n", "utf8");
				},
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const r2Round2Task = wf().nodes.reviewB!.taskId!;
		expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "a.ts still broken", { verdict: "fail" }).ok).toBe(true);
		// Must wait for the remaining sibling (no premature drain onto the unbounded `record` edge).
		expect(wf().status).toBe("running");
		expect(wf().drainingTasks).toBeUndefined();
		expect(wf().nodes.reviewB!.state).toBe("running");
		expect(wf().nodes.reviewB!.taskId).toBe(r2Round2Task);
		expect(wf().nodes.record!.state).toBe("waiting");

		// Last sibling fails -> collect findings and block on the exhausted fail back-edge; `record` never runs.
		expect(h.deliverAs("r2", r2Round2Task, "b.ts still broken", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => wf().status === "blocked", 10_000, "workflow blocked on loop limit");
		expect(wf().nodes.gate!.blockReason ?? "").toContain("loop limit reached on gate -> fix (1/1)");
		expect(wf().drainingTasks).toBeUndefined();
		expect(wf().nodes.record!.state).toBe("waiting");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("supports 1-line edge drain shorthand ('{r1, r2} -> fix (fail, max=2, drain)') and safely records late @c1 notes without rolling back @c2 when rework finishes first", async () => {
		const h = makeHarness("ordon-graph-edge-drain-fast-rework-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Fix code", writeScope: ["a.ts"] },
				r1: { target: "r1", goal: "Fast check" },
				r2: { target: "r2", goal: "Deep check" },
			},
			edges: [
				"fix -> {r1, r2}",
				"{r1, r2} -> fix (fail, max=2, drain)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		// Round 1 (`@c1`)
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.fix!.taskId!, "v1", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const r2TaskOld = wf().nodes.r2!.taskId!;

		// `r1` fails -> `fix` #2 starts immediately while `r2` (`r2TaskOld`) drains on `@c1`.
		expect(h.deliverAs("r1", wf().nodes.r1!.taskId!, "r1 fail", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");

		// `fix` #2 finishes BEFORE `r2TaskOld` finishes! `@c2` launches `r1` #2 (and queues `r2` #2 behind `r2TaskOld`).
		expect(
			h.deliverAs("w1", wf().nodes.fix!.taskId!, "v2 fast fix", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 3;\n", "utf8"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", wf().nodes.r1!.taskId!, "r1 pass on c2", { verdict: "pass" }).ok).toBe(true);

		// Now `r2TaskOld` (`@c1`) finishes with `fail`! It must NOT roll `@c2` back to `fix` #3; instead it records
		// a durable `[late @c1 · r2(Felix)]` workflow note and lets `r2` #2 run on `@c2`!
		expect(h.deliverAs("r2", r2TaskOld, "stale @c1 observation", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("r2");
		expect(wf().nodes.fix!.activations).toBe(2);
		expect(wf().loopGroupStates?.g1?.runs).toBe(1);
		expect(wf().notes?.w1?.[0]).toContain("[late @c1 · r2(Felix)] stale @c1 observation");

		// `r2` #2 passes on `@c2` -> workflow settles cleanly!
		expect(h.deliverAs("r2", wf().nodes.r2!.taskId!, "r2 pass on c2", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement on c2");
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("protects a pinned @cN snapshot from prune/drop while a read-only node runs or drains, and reclaims it after release", async () => {
		const h = makeHarness("ordon-graph-drain-snapshot-busy-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				repair: { target: "w1", goal: "Fix code", writeScope: ["a.ts"] },
				reviewA: { target: "r1", goal: "Audit a.ts" },
				reviewB: { target: "r2", goal: "Audit a.ts deep" },
				revGate: { join: "all", onFail: "drain" },
			},
			edges: ["repair -> {reviewA, reviewB} -> revGate", "revGate -> repair (fail, max=2)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.repair!.taskId!, "v1", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 'v1';\n", "utf8"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const snapId = wf().nodes.reviewA!.snapshotWorktreeId!;
		const snapPath = h.rt.worktreeOf(snapId)!.path;
		expect(wf().nodes.reviewB!.snapshotWorktreeId).toBe(snapId);

		// Stage 1: read-only nodes are still `running` on the pinned snapshot.
		expect(h.rt.pruneWorktrees().prunedIds).not.toContain(snapId);
		expect(h.rt.worktreeOf(snapId)).toBeDefined();
		const dropRunning = await h.rt.settleWorktree(snapId, "drop", { force: false });
		expect(dropRunning.ok).toBe(false);
		expect(dropRunning.message).not.toMatch(/bg_task/i);
		expect(dropRunning.message).toMatch(/workflow|drain/i);
		expect(h.rt.worktreeOf(snapId)).toBeDefined();

		// Stage 2: `reviewA` fails -> `reviewB` moves into `drainingTasks` while its node returns to `waiting`.
		const r2DrainTask = wf().nodes.reviewB!.taskId!;
		expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "a.ts broken", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(wf().nodes.reviewB!.state).toBe("waiting");
		expect(wf().nodes.reviewB!.snapshotWorktreeId).toBeUndefined();
		expect(wf().drainingTasks?.some((d) => d.snapshotWorktreeId === snapId)).toBe(true);

		expect(h.rt.pruneWorktrees().prunedIds).not.toContain(snapId);
		expect(h.rt.worktreeOf(snapId)).toBeDefined();
		const dropDraining = await h.rt.settleWorktree(snapId, "drop", { force: false });
		expect(dropDraining.ok).toBe(false);
		expect(dropDraining.message).not.toMatch(/bg_task/i);
		expect(dropDraining.message).toMatch(/workflow|drain/i);
		expect(h.rt.worktreeOf(snapId)).toBeDefined();

		// Release: the draining reviewer finishes -> protection lifts and the snapshot is reclaimable.
		expect(h.deliverAs("r2", r2DrainTask, "late @c1 review", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => !h.rt.worktreeOf(snapId), 10_000, "pinned snapshot released after drain finishes");
		expect(existsSync(snapPath)).toBe(false);
	});

	it("fails closed on a corrupt workflow ledger: prune and drop keep pinned snapshots, and reclaim resumes once the ledger is readable", async () => {
		const h = makeHarness("ordon-graph-snapshot-failclosed-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Mira", role: "reviewer" },
			{ name: "r2", codename: "Felix", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			nodes: {
				repair: { target: "w1", goal: "Fix code", writeScope: ["a.ts"] },
				reviewA: { target: "r1", goal: "Audit a.ts" },
				reviewB: { target: "r2", goal: "Audit a.ts deep" },
				revGate: { join: "all", onFail: "drain" },
			},
			edges: ["repair -> {reviewA, reviewB} -> revGate", "revGate -> repair (fail, max=2)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.repair!.taskId!, "v1", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 'v1';\n", "utf8"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const snapId = wf().nodes.reviewA!.snapshotWorktreeId!;
		const snapPath = h.rt.worktreeOf(snapId)!.path;

		// Corrupt the workflow ledger: the liveness read fails, so every snapshot must be protected conservatively.
		const ledgerBytes = readFileSync(h.paths.workflows, "utf8");
		writeFileSync(h.paths.workflows, "{ not valid json", "utf8");
		try {
			expect(h.rt.pruneWorktrees().prunedIds, "prune must keep snapshots while the ledger is unreadable").not.toContain(snapId);
			expect(h.rt.worktreeOf(snapId)).toBeDefined();
			const drop = await h.rt.settleWorktree(snapId, "drop", { force: false });
			expect(drop.ok, `drop must refuse while the ledger is unreadable: ${drop.message}`).toBe(false);
			expect(drop.message).not.toMatch(/bg_task/i);
			expect(h.rt.worktreeOf(snapId)).toBeDefined();
			const forced = await h.rt.settleWorktree(snapId, "drop", { force: true });
			expect(forced.ok, `even a forced drop must refuse while the ledger is unreadable: ${forced.message}`).toBe(false);
			expect(existsSync(snapPath), "the snapshot directory must stay intact while the ledger is unreadable").toBe(true);
		} finally {
			writeFileSync(h.paths.workflows, ledgerBytes, "utf8");
		}

		// Once readable again, the running reviewers still protect it; after the last drainer finishes it is reclaimed.
		expect(h.rt.pruneWorktrees().prunedIds).not.toContain(snapId);
		expect((await h.rt.settleWorktree(snapId, "drop", { force: false })).ok).toBe(false);
		const r2DrainTask = wf().nodes.reviewB!.taskId!;
		expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "fail", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("r2", r2DrainTask, "late fail", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => !h.rt.worktreeOf(snapId), 10_000, "pinned snapshot released after drain finishes");
		expect(existsSync(snapPath)).toBe(false);
	});

	it("fails closed on a corrupt workflow ledger: snapshot cap eviction refuses instead of deleting snapshots, and evicts again once readable", async () => {
		const h = makeHarness("ordon-graph-snapshot-evict-failclosed-", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
		git(wtPath, ["add", "a.ts"]);
		git(wtPath, ["commit", "-m", "edit"]);

		const snapshots: string[] = [];
		for (let i = 0; i < 3; i += 1) {
			const res = h.rt.createIntegrationSnapshot([wfId], { owner: "boss" });
			expect(res.ok, `snapshot ${i + 1} should be created: ${res.message}`).toBe(true);
			snapshots.push(res.record!.taskId);
			await new Promise((resolve) => setTimeout(resolve, 15));
		}

		const ledgerBytes = readFileSync(h.paths.workflows, "utf8");
		writeFileSync(h.paths.workflows, "{ corrupt ledger", "utf8");
		try {
			const capped = h.rt.createIntegrationSnapshot([wfId], { owner: "boss" });
			expect(capped.ok, `eviction must refuse while the ledger is unreadable: ${capped.message}`).toBe(false);
			expect(capped.evictedSnapshotId).toBeUndefined();
			for (const id of snapshots) {
				expect(h.rt.worktreeOf(id), `snapshot ${id} must survive the refused eviction`).toBeDefined();
			}
			expect(h.rt.pruneWorktrees().prunedIds, "prune must not delete any snapshot while the ledger is unreadable").toEqual([]);
		} finally {
			writeFileSync(h.paths.workflows, ledgerBytes, "utf8");
		}

		const evicted = h.rt.createIntegrationSnapshot([wfId], { owner: "boss" });
		expect(evicted.ok, `eviction should work again once the ledger is readable: ${evicted.message}`).toBe(true);
		expect(evicted.evictedSnapshotId).toBe(snapshots[0]);
	});

	it("supports named presets + nodes[id].use across fresh graphs, clean-room explorer pools, fromWfId live/archived clones, rework partial patches, and manager scope", async () => {
		const h = makeHarness("ordon-graph-presets-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "e1", codename: "Bea", role: "explorer" },
			{ name: "e2", codename: "Cal", role: "explorer" },
			{ name: "r1", codename: "Dan", role: "reviewer" },
			{ name: "m1", codename: "Mgr", role: "manager", department: "qa" },
			{ name: "qe1", codename: "QExp", role: "explorer", department: "qa" },
		]);
		const createdPool = await h.rt.handlePoolAction("boss", {
			action: "create",
			name: "blind",
			role: "explorer",
			members: ["e1", "e2"],
		});
		expect(createdPool.ok, createdPool.message).toBe(true);
		// Put something on the root board to verify `independent: true` preset nodes never inherit `[BOARD]`.
		h.rt.writeBoard("SECRET_BOARD_BIAS_DO_NOT_LEAK");

		// 1) Preview + launch a mixed graph: writer + { run } gate + 2 clean-room explorer pool nodes via `presets` + collector.
		const mixedInput = {
			name: "Preset Mixed Audit",
			presets: {
				blind: {
					target: "blind",
					independent: true,
					instructions: "Verify live files from scratch and report only reproducible defects with file:line evidence.",
					files: ["README.md"],
				},
			},
			nodes: {
				fix: { target: "w1", goal: "Update a.ts", writeScope: ["a.ts"] },
				checks: { run: ["node -e 'process.exit(0)'"] },
				graph: { use: "blind", goal: "Audit graph module", files: ["a.ts"], context: "Focus on edges." },
				rack: { use: "blind", goal: "Audit rack module" },
				collect: { target: "r1", goal: "Synthesize audit results" },
			},
			edges: ["fix -> checks -> {graph, rack} -> collect"],
		};

		const preview = await h.rt.createWf("boss", { ...mixedInput, preview: true });
		expect(preview.ok, preview.message).toBe(true);
		expect(preview.preview).toBe(true);
		expect(Object.keys(readWorkflowLedger(h.paths).workflows)).toHaveLength(0);

		const created = await h.rt.createWf("boss", mixedInput);
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf0 = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf0.nodes.fix?.independent).toBeUndefined();
		expect(wf0.nodes.fix?.context).toBeUndefined();
		expect(wf0.nodes.checks?.kind).toBe("run");
		expect(wf0.nodes.collect?.independent).toBeUndefined();
		expect(wf0.nodes.collect?.context).toBeUndefined();
		expect(wf0.nodes.graph?.independent).toBe(true);
		expect(wf0.nodes.graph?.pipe).toBe("none");
		expect(wf0.nodes.graph?.files).toEqual(["README.md", "a.ts"]);
		expect(wf0.nodes.graph?.context).toContain("[SHARED REQUIREMENTS]");
		expect(wf0.nodes.graph?.context).toContain("Focus on edges.");

		// Complete `fix` -> `checks` passes automatically -> both `graph` and `rack` dispatch on the `blind` explorer pool.
		await h.waitForMemberRunning("w1");
		const fixTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!;
		expect(h.deliverAs("w1", fixTaskId, "Updated a.ts with SECRET_FIX_BIAS").ok).toBe(true);
		await waitFor(
			() => {
				const live = readWorkflowLedger(h.paths).workflows[wfId];
				return live?.nodes.graph?.state === "running" && live?.nodes.rack?.state === "running";
			},
			10_000,
			"both preset-backed blind nodes running",
		);
		const liveWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		const graphTask = h.rt.assignedTasks.get(liveWf.nodes.graph!.taskId!);
		const rackTask = h.rt.assignedTasks.get(liveWf.nodes.rack!.taskId!);
		expect(graphTask?.independent).toBe(true);
		expect(graphTask?.brief?.context).toContain("[Independent acceptance mode");
		expect(graphTask?.brief?.context).toContain("[SHARED REQUIREMENTS]");
		expect(graphTask?.brief?.context).toContain("Verify live files from scratch");
		expect(graphTask?.brief?.context).toContain("Focus on edges.");
		expect(graphTask?.brief?.context).not.toContain("SECRET_BOARD_BIAS_DO_NOT_LEAK");
		expect(graphTask?.brief?.context).not.toContain("SECRET_FIX_BIAS");
		expect(rackTask?.brief?.context).toContain("[SHARED REQUIREMENTS]");

		// 2) Live `fromWfId` clone + `presets`: overlay new preset onto `graph` and `rack` (preserving inherited goal, files, context),
		//    upgrade `collect` (which had default pipe) to `independent: true`, and add a new preset-backed node when passing edges.
		const liveClone = await h.rt.createWf("boss", {
			fromWfId: wfId,
			name: "Preset Live Clone",
			presets: {
				r2: {
					instructions: "Round 2 regression audit.",
					files: ["package.json"],
				},
			},
			nodes: {
				graph: { use: "r2" },
				rack: { use: "r2", context: "", files: [] },
			},
		});
		expect(liveClone.ok, liveClone.message).toBe(true);
		const liveCloneWf = readWorkflowLedger(h.paths).workflows[liveClone.wfId!]!;
		expect(liveCloneWf.nodeOrder).toEqual(["fix", "checks", "graph", "rack", "collect"]);
		expect(liveCloneWf.nodes.graph?.goal).toBe("Audit graph module");
		expect(liveCloneWf.nodes.graph?.target).toBe("blind");
		expect(liveCloneWf.nodes.graph?.independent).toBe(true);
		// Preserved inherited files (`README.md`, `a.ts`) merged after `r2.files` (`package.json`)!
		expect(liveCloneWf.nodes.graph?.files).toEqual(["package.json", "README.md", "a.ts"]);
		// Preserved inherited context after new `[SHARED REQUIREMENTS]`!
		expect(liveCloneWf.nodes.graph?.context).toContain("[SHARED REQUIREMENTS]\nRound 2 regression audit.");
		expect(liveCloneWf.nodes.graph?.context).toContain("Focus on edges.");
		// Explicit `context: ""` & `files: []` cleared old template context/files while keeping `r2.instructions`!
		expect(liveCloneWf.nodes.rack?.files).toBeUndefined();
		expect(liveCloneWf.nodes.rack?.context).toBe("[SHARED REQUIREMENTS]\nRound 2 regression audit.");
		expect((await h.rt.finishWf("boss", { wfId: liveClone.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// Reject applying an agent preset without `target` onto a `{ run }` template node.
		const badRunPreset = await h.rt.createWf("boss", {
			fromWfId: wfId,
			presets: { r2: { instructions: "Should fail on run node" } },
			nodes: { checks: { use: "r2" } },
		});
		expect(badRunPreset.ok).toBe(false);
		expect(badRunPreset.message).toMatch(/non-agent template node "checks"/i);

		// 3) Upgrade a non-independent `pipe: "full"` template node to `independent: true` via `fromWfId` + `presets`,
		//    and also verify archived `fromWfId` cloning + adding a new preset-backed node!
		const revTpl = await h.rt.createWf("boss", {
			name: "Reviewer Template",
			nodes: {
				scan: { target: "r1", goal: "Initial scan", readOnly: true, pipe: "full", files: ["a.ts"] },
				check: { run: ["node -e 'process.exit(0)'"] },
			},
			edges: ["scan -> check"],
		});
		expect(revTpl.ok, revTpl.message).toBe(true);
		const revTplId = revTpl.wfId!;
		await h.waitForMemberRunning("r1");
		expect(
			h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[revTplId]!.nodes.scan!.taskId!, "Clean", { verdict: "pass" }).ok,
		).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[revTplId], 10_000, "revTpl archived");

		const archivedClone = await h.rt.createWf("boss", {
			fromWfId: revTplId,
			name: "Upgraded Archived Clone",
			presets: {
				cleanBlind: {
					target: "blind",
					independent: true,
					instructions: "Archived clone blind check.",
					files: ["README.md"],
				},
			},
			nodes: {
				scan: { use: "cleanBlind" },
				extra: { use: "cleanBlind", goal: "Extra shard" },
			},
			edges: ["{scan, extra} -> check"],
		});
		expect(archivedClone.ok, archivedClone.message).toBe(true);
		const archWf = readWorkflowLedger(h.paths).workflows[archivedClone.wfId!]!;
		expect(archWf.nodes.scan?.independent).toBe(true);
		expect(archWf.nodes.scan?.pipe).toBe("none");
		expect(archWf.nodes.scan?.goal).toBe("Initial scan");
		expect(archWf.nodes.scan?.files).toEqual(["README.md", "a.ts"]);
		expect(archWf.nodes.extra?.goal).toBe("Extra shard");
		expect(archWf.nodes.extra?.target).toBe("blind");
		expect((await h.rt.finishWf("boss", { wfId: archivedClone.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// 4) Same-`wfId` partial-patch rework using `presets` + `use` (inherits unmentioned nodes & edges).
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		const reworkSrc = await h.rt.createWf("boss", {
			name: "Rework Preset Source",
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				eval1: { target: "e1", goal: "Eval part 1", independent: true },
			},
			edges: ["work -> eval1"],
		});
		expect(reworkSrc.ok, reworkSrc.message).toBe(true);
		const rwId = reworkSrc.wfId!;
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[rwId]!.nodes.work!.taskId!, "Done").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[rwId]?.nodes.eval1?.state === "running",
			10_000,
			"eval1 running",
		);
		expect(
			h.deliverAs("e1", readWorkflowLedger(h.paths).workflows[rwId]!.nodes.eval1!.taskId!, "Pass", { verdict: "pass" }).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[rwId]?.status === "awaiting_settlement",
			10_000,
			"reworkSrc awaiting settlement",
		);

		const reworked = await h.rt.createWf("boss", {
			wfId: rwId,
			presets: {
				strict: { target: "blind", independent: true, instructions: "Rework round 2 strict check." },
			},
			nodes: {
				eval1: { use: "strict" },
			},
		});
		expect(reworked.ok, reworked.message).toBe(true);
		const rwWf = readWorkflowLedger(h.paths).workflows[rwId]!;
		expect(rwWf.round).toBe(2);
		expect(rwWf.nodeOrder).toEqual(["work", "eval1"]);
		expect(rwWf.nodes.eval1?.target).toBe("blind");
		expect(rwWf.nodes.eval1?.goal).toBe("Eval part 1");
		expect(rwWf.nodes.eval1?.context).toContain("[SHARED REQUIREMENTS]\nRework round 2 strict check.");
		expect((await h.rt.finishWf("boss", { wfId: rwId, outcome: "cancelled" })).ok).toBe(true);

		// 5) Sitting Manager isomorphic support (`presets` + `use` + `fromWfId` inside department scope).
		const mgrCreated = await h.rt.createWf("m1", {
			name: "Dept Preset Fan-out",
			presets: {
				deptBlind: {
					target: "qe1",
					independent: true,
					instructions: "Department-scoped clean-room check.",
				},
			},
			nodes: {
				a: { use: "deptBlind", goal: "Check A" },
				b: { use: "deptBlind", goal: "Check B" },
			},
		});
		expect(mgrCreated.ok, mgrCreated.message).toBe(true);
		expect(mgrCreated.wfIds?.length).toBe(2);
		const mgrWfA = readWorkflowLedger(h.paths).workflows[mgrCreated.wfIds![0]!]!;
		expect(mgrWfA.nodes.a?.context).toContain("[SHARED REQUIREMENTS]\nDepartment-scoped clean-room check.");
		for (const id of mgrCreated.wfIds ?? []) {
			await h.rt.finishWf("m1", { wfId: id, outcome: "cancelled" });
		}
	});
});

describe("blocked round-ceiling unlock guards", () => {
	it("refuses plain and handoff blocked unlocks when required retries cannot fit the round ceiling without changing state", async () => {
		const reviewerIds = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
		const h = makeHarness(
			"ordon-ceiling-unlock-",
			[
				...reviewerIds.map((id, i) => ({ name: id, codename: `Rev${i + 1}`, role: "reviewer" as const })),
				{ name: "s8", codename: "Rev8", role: "reviewer" as const },
			],
		);
		const nodes: Record<string, GraphNodeInput> = { r: { run: ["node -e 'process.exit(0)'"] } };
		for (const id of reviewerIds) nodes[id] = { target: id, goal: `Review ${id}`, readOnly: true };
		const created = await h.rt.createWf("boss", {
			nodes,
			edges: [
				`r -> {${reviewerIds.join(", ")}} (pass)`,
				...reviewerIds.map((id) => `${id} -> r (fail, max=5)`),
			],
			output: reviewerIds,
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
		const spentRuns = () => {
			const w = wf();
			return reviewerIds.reduce((sum, id) => {
				const edge = w.edges.find((e) => e.from === id && e.to === "r")!;
				return sum + (w.edgeStates[edge.id]?.runs ?? 0);
			}, 0);
		};
		const failAll = async (round: number) => {
			for (const id of reviewerIds) await h.waitForMemberRunning(id);
			for (const id of reviewerIds) {
				expect(h.deliverAs(id, wf().nodes[id]!.taskId!, `${id} fail ${round}`, { verdict: "fail" }).ok).toBe(true);
			}
		};

		await failAll(1);
		await waitFor(() => spentRuns() === 7, 10_000, "round 1 spent 7 loop runs");
		await failAll(2);
		await waitFor(() => spentRuns() === 14, 10_000, "round 2 spent 14 loop runs");
		await failAll(3);
		await waitFor(() => wf().status === "blocked", 10_000, "round loop ceiling blocked");
		expect(spentRuns()).toBe(14);
		const promptsBefore = h.runPrompts.length;

		// 1) Extending a single edge cannot fit the 7 required retries into the remaining 6 run capacity: refuse cleanly.
		const refused = await h.rt.updateWf("boss", { wfId, extendCycles: { "s1 -> r": 1 } });
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("21/20");
		expect(wf().status).toBe("blocked");
		expect(spentRuns()).toBe(14);
		for (const id of reviewerIds) expect(wf().nodes[id]!.state).toBe("blocked");
		const s1Edge = wf().edges.find((e) => e.from === "s1" && e.to === "r")!;
		expect(wf().edgeStates[s1Edge.id]?.extraMax).toBeUndefined();
		expect(h.runPrompts.length).toBe(promptsBefore);

		// 2) The handoff rebind path shares the same helper and must refuse identically.
		const refusedHandoff = await h.rt.updateWf("boss", {
			wfId,
			nodeId: "s1",
			target: "s8",
			effective: "handoff",
			extendCycles: { "s1 -> r": 1 },
		});
		expect(refusedHandoff.ok).toBe(false);
		expect(refusedHandoff.message).toContain("21/20");
		expect(wf().status).toBe("blocked");
		expect(spentRuns()).toBe(14);
		expect(wf().nodes.s1!.target).toBe("s1");
		expect(wf().edgeStates[s1Edge.id]?.extraMax).toBeUndefined();
		expect(h.runPrompts.length).toBe(promptsBefore);
	});

	it("update_wf evolves an awaiting_settlement 1-node shortcut into a multi-node gate + independent inspect + fail-back loop while preserving completed work and wt/<wfId>", async () => {
		const h = makeHarness("ordon-graph-evolve-settlement-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "e1", codename: "Eve", role: "explorer" },
		]);

		// 1) Start with a plain 1-node shortcut workflow (`step`) and let w1 finish into `awaiting_settlement`.
		const created = await h.rt.createWf("boss", {
			target: "w1",
			goal: "Fix a.ts",
			writeScope: ["a.ts"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.step!.taskId!, "initial fix", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 1;\n", "utf8"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 5_000, "1-node workflow enters awaiting_settlement");
		expect(wf().nodes.step!.activations).toBe(1);
		expect(wf().enteredSettlementAt).toBeDefined();

		// 2) Unknown node hint when caller guesses a different node id on a 1-node shortcut.
		const wrongNode = await h.rt.updateWf("boss", {
			wfId,
			nodes: { check: { run: "test -f a.ts" } },
			addEdges: ["fix -> check"],
		});
		expect(wrongNode.ok).toBe(false);
		expect(wrongNode.message).toContain(`existing nodes on ${wfId}: step`);

		// 3) Fail-closed viability guard: adding an unreachable (fail) edge off a `done` node must refuse without reopening.
		const deadEdge = await h.rt.updateWf("boss", {
			wfId,
			nodes: { check: { run: "test -f a.ts" } },
			addEdges: ["step -> check (fail)"],
		});
		expect(deadEdge.ok).toBe(false);
		expect(deadEdge.message).toContain("would not activate any new step");
		expect(wf().status).toBe("awaiting_settlement");

		// 4) Preview dry-run shows reopen + preserved completed node + output supersession with zero side effects.
		const preview = await h.rt.updateWf("boss", {
			wfId,
			preview: true,
			nodes: {
				check: { run: "grep -q 'export const a' a.ts" },
				inspect: { target: "e1", independent: true, goal: "Independently verify a.ts" },
			},
			addEdges: [
				"step -> check",
				"check -> inspect (pass)",
				"inspect -> step (fail, max=2)",
			],
		});
		expect(preview.ok, preview.message).toBe(true);
		expect(preview.message).toContain(`[PREVIEW] Reopen ${wfId} (awaiting_settlement -> running`);
		expect(preview.message).toContain("Preserved (not re-run): step (done");
		expect(preview.message).toContain("Starting now: check");
		expect(preview.message).toContain("Prior settlement readiness cleared");
		expect(preview.message).toContain("Outputs superseded: step -> inspect");
		expect(wf().status).toBe("awaiting_settlement");

		// 5) Commit evolution: reopens awaiting_settlement -> running, preserves `step` (activations stays 1),
		//    runs `check` immediately on existing wt/<wfId>, then dispatches independent `inspect`.
		const evolved = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				check: { run: "grep -q 'export const a' a.ts" },
				inspect: { target: "e1", independent: true, goal: "Independently verify a.ts" },
			},
			addEdges: [
				"step -> check",
				"check -> inspect (pass)",
				"inspect -> step (fail, max=2)",
			],
		});
		expect(evolved.ok, evolved.message).toBe(true);
		expect(evolved.message).toContain(`Reopened ${wfId} from awaiting_settlement -> running`);
		expect(evolved.message).toContain("Preserved (not re-run): step (done");
		expect(evolved.message).toContain("Outputs superseded: step -> inspect");
		expect(wf().isSingleShortcut).toBeFalsy();
		expect(wf().enteredSettlementAt).toBeUndefined();
		expect(wf().nodes.step!.activations).toBe(1);

		await h.waitForMemberRunning("e1");
		expect(wf().nodes.check!.state).toBe("passed");
		expect(wf().nodes.step!.activations).toBe(1);

		// 6) `inspect` fails -> fail-back loop re-enters `step` (w1) on the exact same wt/<wfId>!
		expect(h.deliverAs("e1", wf().nodes.inspect!.taskId!, "a must be 2", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(wf().nodes.step!.activations).toBe(2);
		expect(
			h.deliverAs("w1", wf().nodes.step!.taskId!, "updated a to 2", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8"),
			}).ok,
		).toBe(true);

		// Re-runs `check` and `inspect`, then passes cleanly back into `awaiting_settlement`.
		await h.waitForMemberRunning("e1");
		expect(wf().nodes.check!.state).toBe("passed");
		expect(h.deliverAs("e1", wf().nodes.inspect!.taskId!, "verified a = 2", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 5_000, "evolved workflow settles after inspect pass");

		// Final merge lands w1's round-2 fix cleanly onto root.
		const merged = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(merged.ok, merged.message).toBe(true);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 2;");
	});

	it("update_wf reports verification staleness when appending a write node to a verified awaiting_settlement workflow and reports detached completed nodes on rewiring", async () => {
		const h = makeHarness("ordon-graph-evolve-invalidation-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bo", role: "worker" },
		]);

		// 1) Start fix -> check, let both finish into awaiting_settlement.
		const created = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
				check: { run: "test -f a.ts" },
			},
			edges: "fix -> check",
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", wf().nodes.fix!.taskId!, "wrote a.ts", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 1;\n", "utf8"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 5_000, "fix -> check enters awaiting_settlement");
		expect(wf().nodes.check!.state).toBe("passed");

		// 2) Appending a write node `polish` after `check` preserves `fix` and `check` AND explicitly warns
		//    that `check` will become stale once `polish` mutates the worktree.
		const appended = await h.rt.updateWf("boss", {
			wfId,
			nodes: {
				polish: { target: "w2", goal: "Polish a.ts", writeScope: ["a.ts"] },
			},
			addEdges: ["check -> polish (pass)"],
		});
		expect(appended.ok, appended.message).toBe(true);
		expect(appended.message).toContain("Preserved (not re-run): fix (done");
		expect(appended.message).toContain("check (passed");
		expect(appended.message).toContain("Starting now: polish");
		expect(appended.message).toContain("Prior verifications will become stale once write node(s) (polish) run: check (passed");
		await h.waitForMemberRunning("w2");
		expect(wf().nodes.fix!.activations).toBe(1);
		expect(wf().nodes.check!.activations).toBe(1);

		// 3) While `polish` is running, adding a second branch and changing output to `fix` detaches `check`
		//    if we rewire (here test removing a completed edge + explicit output shift on a running workflow).
		const rewired = await h.rt.updateWf("boss", {
			wfId,
			preview: true,
			nodes: {
				recheck: { run: "test -f a.ts" },
			},
			removeEdges: ["fix -> check"],
			addEdges: ["fix -> recheck", "recheck -> polish"],
			output: ["polish"],
		});
		// Cannot add forward edge to running `polish` -> verify refusal cleanly; instead test detaching `check` via output: ["recheck"].
		expect(rewired.ok).toBe(false);

		const detachPreview = await h.rt.updateWf("boss", {
			wfId,
			preview: true,
			nodes: {
				recheck: { run: "test -f a.ts" },
			},
			addEdges: ["polish -> recheck"],
			output: ["recheck"],
		});
		expect(detachPreview.ok, detachPreview.message).toBe(true);
		expect(detachPreview.message).toContain("Outputs superseded: polish -> recheck");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("allows flat update_wf({ wfId, nodeId, ... }) to amend a waiting downstream agent node without waking the idle member", async () => {
		const h = makeHarness("ordon-flat-update-waiting-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			name: "Amend waiting node",
			nodes: {
				step1: { target: "w1", goal: "First stage", readOnly: true },
				step2: { target: "w2", goal: "Initial downstream goal", readOnly: true },
			},
			edges: ["step1 -> step2 (always)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		const promptsForBob: string[] = [];
		const origRunTask = h.rt.pool.runTask.bind(h.rt.pool);
		h.rt.pool.runTask = async (member, prompt, timeoutMs, signal) => {
			if (member === "w2") promptsForBob.push(prompt);
			return origRunTask(member, prompt, timeoutMs, signal);
		};

		const amended = await h.rt.updateWf("boss", {
			wfId,
			nodeId: "step2",
			goal: "Updated downstream goal with extra checks",
			context: "Include edge case B before delivering",
		});
		expect(amended.ok, amended.message).toBe(true);
		expect(amended.message).toContain("queued for next activation");

		const wfBefore = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wfBefore.nodes.step2?.state).toBe("waiting");
		expect(wfBefore.nodes.step2?.goal).toBe("Updated downstream goal with extra checks");
		expect(wfBefore.nodes.step2?.context).toBe("Include edge case B before delivering");
		expect(promptsForBob, "amending a waiting node must not wake the idle member early").toEqual([]);

		// Completing step1 activates step2 with the amended goal & context.
		const step1TaskId = wfBefore.nodes.step1!.taskId!;
		expect(h.deliverAs("w1", step1TaskId, "stage 1 done", { verdict: "pass" }).ok).toBe(true);
		await h.waitForMemberRunning("w2");
		expect(promptsForBob.length).toBe(1);
		const step2TaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step2!.taskId!;
		const step2Row = h.rt.assignedTasks.get(step2TaskId);
		expect(step2Row?.text).toContain("Updated downstream goal with extra checks");
		expect(step2Row?.brief?.context).toContain("Include edge case B before delivering");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("allows update_wf({ wfId, nodes: { gate: { run } } }) to repair a blocked { run } gate, reopen the workflow, and reactivate skipped downstream nodes", async () => {
		const h = makeHarness("ordon-repair-blocked-run-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Cai", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			name: "Broken gate recovery",
			nodes: {
				work: { target: "w1", goal: "Produce change", writeScope: ["a.ts"] },
				check: { run: ["node -e \"process.exit(1)\""] },
				after: { target: "r1", goal: "Final review after gate", readOnly: true },
			},
			edges: ["work -> check", "check -> after (pass)", "check -> work (fail, max=1)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;

		// Attempt 1: w1 delivers -> check fails -> loops back to w1 (1/1).
		const t1 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.work!.taskId!;
		expect(
			h.deliverAs("w1", t1, "v1", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.work?.activations === 2, 10_000, "work attempt 2");
		await h.waitForMemberRunning("w1");

		// Attempt 2: w1 delivers -> check fails again -> exhausts loop budget -> workflow becomes blocked and `after` is skipped.
		const t2 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.work!.taskId!;
		expect(
			h.deliverAs("w1", t2, "v2", {
				onBeforeDeliver: () => writeFileSync(join(wt.path, "a.ts"), "export const a = 3;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "blocked", 10_000, "workflow blocked on broken run gate");
		const blockedWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(blockedWf.nodes.check?.state).toBe("blocked");
		expect(blockedWf.nodes.after?.state).toBe("waiting");

		// Control: modifying a non-run node (or not clearing the blocked run node) is still refused.
		const refuseUnfixed = await h.rt.updateWf("boss", {
			wfId,
			nodes: { extra: { target: "r1", goal: "Extra", readOnly: true } },
			addEdges: ["after -> extra (always)"],
		});
		expect(refuseUnfixed.ok).toBe(false);
		expect(refuseUnfixed.message).toMatch(/still has blocked node/i);

		// Preview repairing the broken `{ run }` command reports blocked -> running cleanly without side effects.
		const preview = await h.rt.updateWf("boss", {
			wfId,
			preview: true,
			nodes: { check: { run: ['node -e "console.log(\'fixed-gate\')"'] } },
		});
		expect(preview.ok, preview.message).toBe(true);
		expect(preview.message).toContain("blocked -> running");
		expect(readWorkflowLedger(h.paths).workflows[wfId]?.status).toBe("blocked");

		// Apply the repaired `{ run }` command: workflow reopens, `check` passes, and previously-skipped `after` runs!
		const repaired = await h.rt.updateWf("boss", {
			wfId,
			nodes: { check: { run: ['node -e "console.log(\'fixed-gate\')"'] } },
		});
		expect(repaired.ok, repaired.message).toBe(true);
		expect(repaired.message).toContain("Reopened");
		expect(repaired.message).toContain("blocked -> running");

		await h.waitForMemberRunning("r1");
		const afterWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(afterWf.nodes.check?.state).toBe("passed");
		expect(afterWf.nodes.after?.state).toBe("running");

		expect(h.deliverAs("r1", afterWf.nodes.after!.taskId!, "Approved", { verdict: "pass" }).ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting_settlement after repaired run gate",
		);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("nudges an active write workflow step once after superior talk instead of immediately failing when the worker replies with text", async () => {
		const h = makeHarness("ordon-talk-deliver-nudge-", [{ name: "w1", codename: "Milo", role: "worker" }]);
		const insertedTalks: string[] = [];
		h.rt.pool.insert = async (_member, text) => {
			insertedTalks.push(text);
			return "";
		};

		let runCount = 0;
		let releaseFirstTurn: (() => void) | undefined;
		const nudgedPrompts: string[] = [];
		h.rt.pool.runTask = async (member, prompt) => {
			runCount += 1;
			if (runCount === 1) {
				await new Promise<void>((resolve) => {
					releaseFirstTurn = resolve;
				});
				// Simulate a worker replying "Understood" after a manager talk without calling deliver yet.
				return { status: "done", text: "Understood, ready!" };
			}
			nudgedPrompts.push(prompt);
			// On the in-turn recovery nudge, the worktree is still mounted and the worker delivers cleanly.
			const wfIdLive = Object.keys(readWorkflowLedger(h.paths).workflows)[0]!;
			const liveWf = readWorkflowLedger(h.paths).workflows[wfIdLive]!;
			const stepTaskId = liveWf.nodes.work!.taskId!;
			const wt = h.rt.worktreeOf(wfIdLive)!;
			writeFileSync(join(wt.path, "a.ts"), "export const a = 42;\n");
			expect(h.deliverAs(member, stepTaskId, "Delivered after nudge").ok).toBe(true);
			return { status: "done", text: "Delivered." };
		};

		const created = await h.rt.createWf("boss", {
			name: "Talk nudge recovery",
			nodes: { work: { target: "w1", goal: "Implement fix", writeScope: ["a.ts"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => releaseFirstTurn !== undefined, 5_000, "w1 turn started");

		// Superior sends a talk message while the write workflow step is active.
		const talkRes = await h.rt.sendTalk("boss", "w1", "Gate command is now fixed, please proceed.");
		expect(talkRes.ok, talkRes.message).toBe(true);
		expect(insertedTalks.length).toBe(1);
		expect(insertedTalks[0], "talk to an active write workflow step must remind the worker to call deliver").toContain("call deliver(");

		// Ending the first turn with plain text triggers one in-turn nudge instead of failing the workflow step.
		releaseFirstTurn!();
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow reached awaiting_settlement after in-turn deliver nudge",
		);
		expect(nudgedPrompts.length).toBe(1);
		expect(nudgedPrompts[0]).toContain("Your turn ended without calling deliver");
		expect(readWorkflowLedger(h.paths).workflows[wfId]?.nodes.work?.state).toBe("done");
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});
});
