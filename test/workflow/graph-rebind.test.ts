/**
 * Execution-binding rebind & attempt-history tests for `update_wf({ wfId, nodeId, target, effective })`:
 * - `effective: "next_attempt"` (undisturbed running attempt, switches on next loop/re-entry activation)
 * - `effective: "handoff"` (default: steers outgoing executor, intercepts deliver as in-place handover without
 *   advancing downstream or burning loop counts, checkpoints worktree, and auto-falls back on outgoing error)
 * - `effective: "now"` (immediate host cutover: stops outgoing task without cancelling the node, checkpoints
 *   dirty worktree edits + plan progress, transfers execution to new target on the same `wt/<wfId>`)
 * - Member-failure blocked recovery, atomic loop-blocked `target + extendCycles`, pool-queued unclaimed cutover,
 *   and Boundary 3 fail-closed authorization & read-only capability guards.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

function initGitRepo(tag: string): string {
	return freshTemplateRepo(tag, {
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

interface RebindHarness {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
	runPrompts: Array<{ member: string; prompt: string }>;
	steers: Array<{ member: string; text: string; streaming?: string }>;
	bossReceipts: string[];
	deliverAs: (
		memberName: string,
		taskId: string,
		summary: string,
		opts?: { verdict?: DeliverableVerdict; onBeforeDeliver?: () => void },
	) => { ok: boolean; text?: string; version?: number };
	failMember: (memberName: string, errorText: string) => void;
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeHarness(
	tag: string,
	members: Array<{
		name: string;
		codename: string;
		role: "worker" | "reviewer" | "explorer" | "manager";
		department?: string;
	}>,
): RebindHarness {
	const dir = initGitRepo(tag);
	const paths = stewardPaths(dir);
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
		})),
	);
	saveTeam(paths, team);

	const runPrompts: Array<{ member: string; prompt: string }> = [];
	const steers: Array<{ member: string; text: string; streaming?: string }> = [];
	const bossReceipts: string[] = [];
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();

	const rt = new StewardRuntime({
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
	rt.pool.insert = async (member: string, text: string, _deliveryId?: string, streaming?: "steer" | "followUp") => {
		steers.push({ member, text, ...(streaming ? { streaming } : {}) });
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async (member: string) => {
		const gate = gates.get(member);
		if (gate) {
			gates.delete(member);
			gate({ status: "failed", text: "aborted", error: "aborted" });
		}
	};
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
			const onAbort = () => gate({ status: "failed", text: "aborted", error: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	const deliverAs: RebindHarness["deliverAs"] = (memberName, taskId, summary, opts) => {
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

	const failMember = (memberName: string, errorText: string) => {
		const gate = gates.get(memberName);
		if (gate) {
			gates.delete(memberName);
			gate({ status: "failed", text: errorText, error: errorText });
		}
	};

	const waitForMemberRunning = (memberName: string) =>
		waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);

	return { dir, paths, rt, runPrompts, steers, bossReceipts, deliverAs, failMember, waitForMemberRunning };
}

describe("update_wf execution-binding rebind (next_attempt / handoff / now)", () => {
	it('effective: "next_attempt" lets the current attempt finish undisturbed and switches target on loop re-entry with full attempt history', async () => {
		const h = makeHarness("rebind-next-attempt", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "w2", codename: "Kai", role: "worker" },
			{ name: "r1", codename: "Eva", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			name: "next-attempt-loop",
			nodes: {
				repair: { target: "w1", goal: "Fix bug" },
				review: { target: "r1", goal: "Verify fix", readOnly: true },
			},
			edges: ["repair -> review", "review -> repair (fail, max=2)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		// Rebind `repair` to `w2` with `effective: "next_attempt"`: Min must keep running undisturbed.
		const rebind = await h.rt.updateWf("boss", {
			wfId,
			nodeId: "repair",
			target: "w2",
			effective: "next_attempt",
			handoffNote: "Use stricter validation on retry",
		});
		expect(rebind.ok, rebind.message).toBe(true);
		expect(h.steers.length).toBe(0);

		const wf1 = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf1.nodes.repair!.target).toBe("w2");
		expect(wf1.nodes.repair!.bindingVersion).toBe(2);
		expect(wf1.nodes.repair!.assignedMember).toBe("w1");
		const w1TaskId = wf1.nodes.repair!.taskId!;

		// Min finishes attempt #1 -> advances to Eva (review).
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", w1TaskId, "Min attempt 1", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);

		await h.waitForMemberRunning("r1");
		const r1TaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.review!.taskId!;
		// Eva fails -> loop re-enters `repair`, which MUST now dispatch to `w2` (Kai), NOT `w1`!
		expect(h.deliverAs("r1", r1TaskId, "Edge case still broken", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w2");

		const w2TaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.repair!.taskId!;
		const kaiContext = h.rt.assignedTasks.get(w2TaskId)?.brief?.context ?? "";
		expect(kaiContext).toContain("Use stricter validation on retry");
		expect(
			h.deliverAs("w2", w2TaskId, "Kai attempt 2 fixed", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 3;\n"),
			}).ok,
		).toBe(true);

		await h.waitForMemberRunning("r1");
		const r1Task2 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.review!.taskId!;
		expect(h.deliverAs("r1", r1Task2, "All green", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement");

		// Attempt history faithfully preserves Min (#1, binding v1) and Kai (#2, binding v2).
		const finalWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		const attempts = finalWf.nodes.repair!.attempts ?? [];
		expect(attempts.length).toBe(2);
		expect(attempts[0]).toMatchObject({ attempt: 1, bindingVersion: 1, boundTarget: "w1", executor: "w1", status: "done" });
		expect(attempts[1]).toMatchObject({ attempt: 2, bindingVersion: 2, boundTarget: "w2", executor: "w2", status: "done" });
		expect(finalWf.contributors).toEqual(expect.arrayContaining(["w1", "w2"]));
	});

	it('effective: "handoff" (default) steers outgoing executor, intercepts deliver without advancing downstream, preserves worktree, and cuts over to new target', async () => {
		const h = makeHarness("rebind-handoff", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "w2", codename: "Kai", role: "worker" },
			{ name: "r1", codename: "Eva", role: "reviewer" },
		]);
		const created = await h.rt.createWf("boss", {
			name: "handoff-flow",
			nodes: {
				repair: { target: "w1", goal: "Fix parser" },
				review: { target: "r1", goal: "Review parser", readOnly: true },
			},
			edges: ["repair -> review", "review -> repair (fail, max=2)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		const w1TaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.repair!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		// Default `effective` is `"handoff"`.
		const rebind = await h.rt.updateWf("boss", {
			wfId,
			nodeId: "repair",
			target: "w2",
			handoffNote: "Take over remaining parser corner cases",
		});
		expect(rebind.ok, rebind.message).toBe(true);
		expect(h.steers.some((s) => s.member === "w1" && s.streaming === "steer" && s.text.includes("HANDOFF REQUESTED"))).toBe(true);

		const midWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(midWf.nodes.repair!.pendingHandoff?.fromTaskId).toBe(w1TaskId);
		expect(midWf.nodes.repair!.attempts?.[0]?.status).toBe("handing_off");

		// Min writes partial file and calls deliver() -> MUST NOT trigger `review`, MUST dispatch `w2` with handoff context!
		expect(
			h.deliverAs("w1", w1TaskId, "Implemented part 1 in a.ts; b.ts remains", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 42;\n"),
			}).ok,
		).toBe(true);

		await h.waitForMemberRunning("w2");
		const afterHandoffWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		// Downstream `review` was NOT prematurely triggered!
		expect(afterHandoffWf.nodes.review!.state).toBe("waiting");
		expect(afterHandoffWf.nodes.repair!.pendingHandoff).toBeUndefined();
		expect(readFileSync(join(wtPath, "a.ts"), "utf8")).toBe("export const a = 42;\n");

		const w2TaskId = afterHandoffWf.nodes.repair!.taskId!;
		const kaiContext = h.rt.assignedTasks.get(w2TaskId)?.brief?.context ?? "";
		expect(kaiContext).toContain("[HANDOFF FROM Min");
		expect(kaiContext).toContain("Take over remaining parser corner cases");
		expect(kaiContext).toContain("Implemented part 1 in a.ts; b.ts remains");

		// Kai finishes part 2 -> NOW `review` runs seeing both a.ts and b.ts!
		expect(
			h.deliverAs("w2", w2TaskId, "Finished b.ts", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "b.ts"), "export const b = 99;\n"),
			}).ok,
		).toBe(true);

		await h.waitForMemberRunning("r1");
		const r1TaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.review!.taskId!;
		expect(h.deliverAs("r1", r1TaskId, "Verified both files", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement");

		const doneWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(doneWf.nodes.repair!.attempts?.map((a) => ({ executor: a.executor, status: a.status }))).toEqual([
			{ executor: "w1", status: "handed_off" },
			{ executor: "w2", status: "done" },
		]);
		expect(readFileSync(join(wtPath, "a.ts"), "utf8")).toBe("export const a = 42;\n");
		expect(readFileSync(join(wtPath, "b.ts"), "utf8")).toBe("export const b = 99;\n");
	});

	it('effective: "handoff" automatically falls back to checkpoint cutover when outgoing executor fails/aborts instead of deadlocking', async () => {
		const h = makeHarness("rebind-handoff-fallback", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "w2", codename: "Kai", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			target: "w1",
			goal: "Implement feature",
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		const wtPath = h.rt.worktreeOf(wfId)!.path;
		writeFileSync(join(wtPath, "a.ts"), "export const a = 777;\n");

		const rebind = await h.rt.updateWf("boss", { wfId, target: "w2", effective: "handoff" });
		expect(rebind.ok, rebind.message).toBe(true);

		// Min errors out instead of calling deliver() -> fallback cutover MUST checkpoint a.ts and launch Kai!
		h.failMember("w1", "context limit exceeded");
		await h.waitForMemberRunning("w2");

		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.status).toBe("running");
		expect(wf.nodes.step!.assignedMember).toBe("w2");
		expect(wf.nodes.step!.attempts?.[0]?.status).toBe("handed_off");
		expect(readFileSync(join(wtPath, "a.ts"), "utf8")).toBe("export const a = 777;\n");
		const w2TaskId = wf.nodes.step!.taskId!;
		const kaiContext = h.rt.assignedTasks.get(w2TaskId)?.brief?.context ?? "";
		expect(kaiContext).toContain("fallback after abort/error");
	});

	it('effective: "now" immediately stops outgoing task without cancelling the node, checkpoints dirty worktree + plan progress, and cuts over to new target', async () => {
		const h = makeHarness("rebind-now-cutover", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "w2", codename: "Kai", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			target: "w1",
			goal: "Refactor billing",
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const w1TaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		// Min writes uncommitted work and updates plan checklist before being immediately cut over.
		writeFileSync(join(wtPath, "partial.ts"), "export const partial = true;\n");
		const planRes = h.rt.updatePlan("w1", {
			taskId: w1TaskId,
			steps: [
				{ title: "Inspect ledger", status: "done" },
				{ title: "Patch rounding", status: "in_progress" },
			],
		});
		expect(planRes.ok, planRes.message).toBe(true);

		const cut = await h.rt.updateWf("boss", {
			wfId,
			target: "w2",
			effective: "now",
			handoffNote: "Min hit rate limit; continue from partial.ts",
		});
		expect(cut.ok, cut.message).toBe(true);
		await h.waitForMemberRunning("w2");

		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.status).toBe("running");
		expect(wf.nodes.step!.state).toBe("running");
		expect(wf.nodes.step!.assignedMember).toBe("w2");
		expect(wf.nodes.step!.bindingVersion).toBe(2);
		expect(wf.nodes.step!.attempts?.[0]).toMatchObject({ executor: "w1", status: "handed_off" });
		expect(wf.nodes.step!.attempts?.[1]).toMatchObject({ executor: "w2", status: "running" });
		// Uncommitted file survived on the exact same pipeline worktree!
		expect(existsSync(join(wtPath, "partial.ts"))).toBe(true);
		expect(readFileSync(join(wtPath, "partial.ts"), "utf8")).toBe("export const partial = true;\n");

		const w2TaskId = wf.nodes.step!.taskId!;
		const kaiContext = h.rt.assignedTasks.get(w2TaskId)?.brief?.context ?? "";
		expect(kaiContext).toContain("immediate cutover");
		expect(kaiContext).toContain("Inspect ledger");
		expect(kaiContext).toContain("Patch rounding");
		expect(kaiContext).toContain("Min hit rate limit; continue from partial.ts");
	});

	it("recovers a non-loop blocked node directly via target rebind AND supports atomic loop-blocked target + extendCycles", async () => {
		const h = makeHarness("rebind-recovery", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "w2", codename: "Kai", role: "worker" },
			{ name: "r1", codename: "Eva", role: "reviewer" },
		]);
		// 1) Member failure blocks the workflow -> rebind to Kai recovers cleanly without rebuilding the workflow.
		const wfA = await h.rt.createWf("boss", { target: "w1", goal: "Fix crash" });
		expect(wfA.ok, wfA.message).toBe(true);
		await h.waitForMemberRunning("w1");
		h.failMember("w1", "worker process crashed");
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfA.wfId!]?.status === "blocked");

		const recovered = await h.rt.updateWf("boss", { wfId: wfA.wfId!, target: "w2" });
		expect(recovered.ok, recovered.message).toBe(true);
		await h.waitForMemberRunning("w2");
		const wfASnap = readWorkflowLedger(h.paths).workflows[wfA.wfId!]!;
		expect(wfASnap.status).toBe("running");
		expect(wfASnap.nodes.step!.assignedMember).toBe("w2");
		expect(h.deliverAs("w2", wfASnap.nodes.step!.taskId!, "Recovered cleanly").ok).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfA.wfId!]?.status === "awaiting_settlement");

		// 2) Loop-blocked workflow: rebind `repair` -> `w2` + `extendCycles: 1` in ONE atomic call.
		const wfB = await h.rt.createWf("boss", {
			name: "loop-rebind-extend",
			nodes: {
				repair: { target: "w1", goal: "Fix bug" },
				review: { target: "r1", goal: "Check bug", readOnly: true },
			},
			edges: ["repair -> review", "review -> repair (fail, max=1)"],
		});
		expect(wfB.ok, wfB.message).toBe(true);
		const wfBId = wfB.wfId!;
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[wfBId]!.nodes.repair!.taskId!, "try 1").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[wfBId]!.nodes.review!.taskId!, "fail 1", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w1");
		expect(h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[wfBId]!.nodes.repair!.taskId!, "try 2").ok).toBe(true);
		await h.waitForMemberRunning("r1");
		expect(h.deliverAs("r1", readWorkflowLedger(h.paths).workflows[wfBId]!.nodes.review!.taskId!, "fail 2", { verdict: "fail" }).ok).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfBId]?.status === "blocked");

		const resumed = await h.rt.updateWf("boss", {
			wfId: wfBId,
			nodeId: "repair",
			target: "w2",
			extendCycles: 1,
		});
		expect(resumed.ok, resumed.message).toBe(true);
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[wfBId]!.nodes.repair!.assignedMember).toBe("w2");
	});

	it("enforces Boundary 3 fail-closed guards (read-only target on write node, Boss direct-command gate, run node, invalid arg combos) and cuts over unclaimed pool tickets immediately", async () => {
		const h = makeHarness(
			"rebind-boundary3",
			[
				{ name: "w1", codename: "Min", role: "worker" },
				{ name: "w2", codename: "Kai", role: "worker" },
				{ name: "r1", codename: "Eva", role: "reviewer" },
				{ name: "m1", codename: "Lead", role: "manager", department: "eng" },
				{ name: "dw1", codename: "Sub", role: "worker", department: "eng" },
			],
		);
		const poolRes = await h.rt.handlePoolAction("boss", {
			action: "create",
			name: "fixers",
			role: "worker",
			members: ["w1"],
		});
		expect(poolRes.ok, poolRes.message).toBe(true);

		const created = await h.rt.createWf("boss", {
			name: "boundary-checks",
			nodes: {
				repair: { target: "w1", goal: "Fix code" },
				check: { run: ["true"] },
			},
			edges: ["repair -> check"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		// 1) Write node cannot rebind to read-only reviewer.
		const roRebind = await h.rt.updateWf("boss", { wfId, nodeId: "repair", target: "r1" });
		expect(roRebind.ok).toBe(false);
		expect(roRebind.message).toContain("read-only target");

		// 2) Boss cannot skip over sitting manager `m1` to rebind directly to `dw1` without `overrideManager: true`.
		const skipRebind = await h.rt.updateWf("boss", { wfId, nodeId: "repair", target: "dw1" });
		expect(skipRebind.ok).toBe(false);

		// 3) Cannot rebind a `{ run }` node.
		const runRebind = await h.rt.updateWf("boss", { wfId, nodeId: "check", target: "w2" });
		expect(runRebind.ok).toBe(false);
		expect(runRebind.message).toContain("not an agent node");

		// 4) Cannot pass `effective` / `handoffNote` without `target`.
		const orphanEff = await h.rt.updateWf("boss", { wfId, nodeId: "repair", effective: "now" });
		expect(orphanEff.ok).toBe(false);

		// 5) Unclaimed pool-queued node: `effective: "handoff"` cuts over immediately without waiting for pool claim.
		// (`w1` is currently busy on `wfId`, so a second workflow targeting `pool:fixers` sits queued in the pool.)
		const queuedWf = await h.rt.createWf("boss", { target: "pool:fixers", goal: "Queued pool job" });
		expect(queuedWf.ok, queuedWf.message).toBe(true);
		const qTaskId = readWorkflowLedger(h.paths).workflows[queuedWf.wfId!]!.nodes.step!.taskId!;
		expect(h.rt.assignedTasks.get(qTaskId)?.waitingPool).toBe(true);

		const cutFromQueue = await h.rt.updateWf("boss", { wfId: queuedWf.wfId!, target: "w2", effective: "handoff" });
		expect(cutFromQueue.ok, cutFromQueue.message).toBe(true);
		expect(cutFromQueue.message).toContain("pool queue");
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[queuedWf.wfId!]!.nodes.step!.assignedMember).toBe("w2");
	});

	it("hands off a pipeline worktree node from a worker to a department Manager: child workflows inherit wt/<parentWfId>, auto-checkpoint Manager WIP, merge back into wt/<parentWfId> without polluting dept-*, and Boss squashes all edits to master", async () => {
		const h = makeHarness("rebind-dept-parent-wt", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "m1", codename: "Ada", role: "manager", department: "repair-dept" },
			{ name: "dw1", codename: "Chen", role: "worker", department: "repair-dept" },
			{ name: "ex1", codename: "Leo", role: "explorer", department: "repair-dept" },
		]);

		const created = await h.rt.createWf("boss", {
			name: "dept-handoff-e2e",
			nodes: {
				repair: { target: "w1", goal: "Fix a.ts and b.ts" },
				checks: {
					run: [
						`node -e 'const fs = require("node:fs"); if (!fs.readFileSync("a.ts","utf8").includes("min-edit") || !fs.readFileSync("mgr.ts","utf8").includes("mgr-edit") || !fs.readFileSync("b.ts","utf8").includes("fixer-edit")) process.exit(1);'`,
					],
				},
			},
			edges: ["repair -> checks"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		const parentWt = h.rt.worktreeOf(wfId);
		expect(parentWt).toBeDefined();
		writeFileSync(join(parentWt!.path, "a.ts"), "export const a = 'min-edit';\n", "utf8");

		// Rebind running `repair` node from `w1` to department `"repair-dept"` via `effective: "now"`.
		const rebind = await h.rt.updateWf("boss", {
			wfId,
			nodeId: "repair",
			target: "repair-dept",
			effective: "now",
			handoffNote: "Take over a.ts and delegate b.ts inside repair-dept",
		});
		expect(rebind.ok, rebind.message).toBe(true);
		await h.waitForMemberRunning("m1");

		const mgrTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.repair!.taskId!;
		const mgrTask = h.rt.assignedTasks.get(mgrTaskId)!;
		expect(mgrTask.worktreeId).toBe(wfId);
		expect(mgrTask.brief?.context ?? "").toContain("[HANDOFF FROM Min (");
		expect(mgrTask.brief?.context ?? "").toContain(`[PIPELINE WORKTREE] Executing inside shared workflow worktree ${wfId}`);
		expect(readFileSync(join(parentWt!.path, "a.ts"), "utf8")).toContain("min-edit");

		// Standing department worktree was NOT created, and calling `worktree init` stays inside `wt/<wfId>`.
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();
		const initRpc = await (
			h.rt as unknown as {
				delivery: {
					executeMemberWorktree: (
						actor: { name: string; generation: number },
						ev: { kind: "worktree"; generation: number; action: "init" },
						opts?: { fromRpc?: boolean },
					) => Promise<{ ok: boolean; text: string }>;
				};
			}
		).delivery.executeMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", generation: 1, action: "init" }, { fromRpc: true });
		expect(initRpc.ok).toBe(true);
		expect(initRpc.text).toContain(wfId);
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();

		// Manager makes an uncommitted edit directly in `wt/<wfId>`, then spawns a read-only explorer child workflow
		// and a write child workflow for `dw1`.
		writeFileSync(join(parentWt!.path, "mgr.ts"), "export const mgr = 'mgr-edit';\n", "utf8");

		const roChild = await h.rt.createWf("m1", { target: "ex1", goal: "Inspect inherited worktree" });
		expect(roChild.ok, roChild.message).toBe(true);
		await h.waitForMemberRunning("ex1");
		const exTaskId = readWorkflowLedger(h.paths).workflows[roChild.wfId!]!.nodes.step!.taskId!;
		expect(h.rt.assignedTasks.get(exTaskId)?.brief?.context ?? "").toContain(parentWt!.path);
		const exDeliv = h.deliverAs("ex1", exTaskId, "Verified a.ts from Min");
		expect(exDeliv.ok, exDeliv.text).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[roChild.wfId!], 10_000, "roChild archived");

		const childRes = await h.rt.createWf("m1", { target: "dw1", goal: "Implement b.ts on top of a.ts and mgr.ts" });
		expect(childRes.ok, childRes.message).toBe(true);
		const subWfId = childRes.wfId!;
		await h.waitForMemberRunning("dw1");

		const subWfRecord = readWorkflowLedger(h.paths).workflows[subWfId]!;
		expect(subWfRecord.parentWorktreeId).toBe(wfId);
		const subWt = h.rt.worktreeOf(subWfId);
		expect(subWt).toBeDefined();
		expect(subWt!.parentTaskId).toBe(wfId);
		expect(subWt!.parentPath).toBe(parentWt!.path);
		// `dw1` inherited BOTH Min's `a.ts` and Manager's auto-checkpointed `mgr.ts`!
		expect(readFileSync(join(subWt!.path, "a.ts"), "utf8")).toContain("min-edit");
		expect(readFileSync(join(subWt!.path, "mgr.ts"), "utf8")).toContain("mgr-edit");
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();

		// Manager cannot deliver `repair` while its child workflow `subWfId` is still open.
		const prematureMgrDeliver = h.deliverAs("m1", mgrTaskId, "Trying early deliver");
		expect(prematureMgrDeliver.ok).toBe(false);
		expect(prematureMgrDeliver.text).toContain("department workflow(s) remain open");

		// `dw1` writes `b.ts` and delivers `subWfId`.
		const dwTaskId = readWorkflowLedger(h.paths).workflows[subWfId]!.nodes.step!.taskId!;
		const dwDeliv = h.deliverAs("dw1", dwTaskId, "Implemented b.ts", {
			onBeforeDeliver: () => {
				writeFileSync(join(subWt!.path, "b.ts"), "export const b = 'fixer-edit';\n", "utf8");
			},
		});
		expect(dwDeliv.ok, dwDeliv.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[subWfId]?.status === "awaiting_settlement",
			10_000,
			"subWf awaiting_settlement",
		);

		// Manager settles `subWfId` with `merge: true` -> merges `--no-ff` into `wt/<wfId>`, NOT `dept-repair-dept`!
		const mergeChild = await h.rt.finishWf("m1", { wfId: subWfId, merge: true });
		expect(mergeChild.ok, mergeChild.message).toBe(true);
		expect(h.rt.worktreeOf(subWfId)).toBeUndefined();
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();
		expect(readFileSync(join(parentWt!.path, "b.ts"), "utf8")).toContain("fixer-edit");

		// Now Manager delivers `repair`; `checks` runs on `wt/<wfId>` seeing all 3 edits and passes!
		const mgrDeliv = h.deliverAs("m1", mgrTaskId, "Repair completed by repair-dept");
		expect(mgrDeliv.ok, mgrDeliv.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			15_000,
			"parent wf awaiting_settlement after checks pass",
		);

		const beforeMergeWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(beforeMergeWf.nodes.checks!.state).toBe("passed");
		expect(beforeMergeWf.nodes.repair!.attempts?.map((a) => [a.attempt, a.executor, a.status])).toEqual([
			[1, "w1", "handed_off"],
			[2, "m1", "done"],
		]);

		// Boss squashes `wt/<wfId>` into `master`: all 3 edits land cleanly and `dept-repair-dept` was never touched!
		const settleParent = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(settleParent.ok, settleParent.message).toBe(true);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("min-edit");
		expect(readFileSync(join(h.dir, "mgr.ts"), "utf8")).toContain("mgr-edit");
		expect(readFileSync(join(h.dir, "b.ts"), "utf8")).toContain("fixer-edit");
		expect(existsSync(parentWt!.path)).toBe(false);
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();
	});

	it("allocates a unified wt/<wfId> for Boss multi-node workflows starting with a Department Manager so downstream { run } gates and read-only reviewers observe every department edit instead of running in root", async () => {
		const h = makeHarness("mgr-multinode-unified-ws", [
			{ name: "m1", codename: "Ada", role: "manager", department: "repair-dept" },
			{ name: "dw1", codename: "Chen", role: "worker", department: "repair-dept" },
			{ name: "r1", codename: "Eva", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			name: "mgr-first-pipeline",
			nodes: {
				repair: { target: "repair-dept", goal: "Implement fix inside repair-dept" },
				checks: {
					run: [
						`node -e 'const fs = require("node:fs"); if (!fs.readFileSync("a.ts","utf8").includes("dept-worker-fix")) process.exit(1);'`,
					],
				},
				review: { target: "r1", readOnly: true, goal: "Review changes" },
			},
			edges: ["repair -> checks -> review"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("m1");

		// Multi-node Manager workflow MUST allocate unified `wt/<wfId>` immediately and NEVER touch `dept-repair-dept`.
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeDefined();
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();
		const mgrTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.repair!.taskId!;
		expect(h.rt.assignedTasks.get(mgrTaskId)?.worktreeId).toBe(wfId);

		// Manager delegates to `dw1`, merges `subWf` into `wt/<wfId>`, and delivers `repair`.
		const childRes = await h.rt.createWf("m1", { target: "dw1", goal: "Edit a.ts" });
		expect(childRes.ok, childRes.message).toBe(true);
		const subWfId = childRes.wfId!;
		await h.waitForMemberRunning("dw1");
		const subWt = h.rt.worktreeOf(subWfId)!;
		const dwTaskId = readWorkflowLedger(h.paths).workflows[subWfId]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("dw1", dwTaskId, "Updated a.ts", {
				onBeforeDeliver: () => {
					writeFileSync(join(subWt.path, "a.ts"), "export const a = 'dept-worker-fix';\n", "utf8");
				},
			}).ok,
		).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[subWfId]?.status === "awaiting_settlement", 10_000, "subWf settled");
		expect((await h.rt.finishWf("m1", { wfId: subWfId, merge: true })).ok).toBe(true);

		expect(h.deliverAs("m1", mgrTaskId, "Done by repair-dept").ok).toBe(true);
		// Downstream `checks` runs inside `wt/<wfId>` (NOT root!), passes, and activates `review`.
		await h.waitForMemberRunning("r1");
		const liveWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(liveWf.nodes.checks!.state).toBe("passed");
		expect(liveWf.workspace?.kind).toBe("pipeline");
		expect(liveWf.workspace?.worktreeId).toBe(wfId);
		expect(liveWf.workspace?.commit).toMatch(/^[0-9a-f]{40}$/);

		// Reviewer sees `[WORKFLOW WORKTREE]` pointing to `wt/<wfId>` with the exact diff, commit, and target note.
		const revTaskId = liveWf.nodes.review!.taskId!;
		const revCtx = h.rt.assignedTasks.get(revTaskId)?.brief?.context ?? "";
		expect(revCtx).toContain(wt!.path);
		expect(revCtx).toContain("Target note: inspect files and run read-only checks against the Worktree path above");
		expect(revCtx).toContain("dept-worker-fix");

		expect(h.deliverAs("r1", revTaskId, "Looks clean", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "wf awaiting_settlement");

		const settled = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(settled.ok, settled.message).toBe(true);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("dept-worker-fix");
		expect(h.rt.departmentWorktreeOf("repair-dept")).toBeUndefined();
	});

	it("records explicit department workspace & commit provenance on standalone 1-node Manager workflows and resolves it automatically for chained cross-workflow verification (wf-A -> wf-B) while staying fail-closed on ambiguous multi-workspace joins", async () => {
		const h = makeHarness("dept-workspace-cross-wf", [
			{ name: "m1", codename: "Ada", role: "manager", department: "repair-dept" },
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "r1", codename: "Eva", role: "reviewer" },
		]);

		// Ensure standing `dept-repair-dept` exists for standalone 1-node department delegation.
		const deptEnsured = h.rt.ensureDepartmentWorktree("repair-dept", { owner: "m1" });
		expect(deptEnsured.ok, deptEnsured.message).toBe(true);
		const deptWt = h.rt.departmentWorktreeOf("repair-dept")!;

		// 1) Standalone 1-node Manager workflow stays on `dept-repair-dept` (no `wt/wf-A`).
		const wfARes = await h.rt.createWf("boss", { target: "repair-dept", goal: "Fix in dept branch" });
		expect(wfARes.ok, wfARes.message).toBe(true);
		const wfAId = wfARes.wfId!;
		await h.waitForMemberRunning("m1");
		expect(h.rt.worktreeOf(wfAId)).toBeUndefined();

		const mgrTaskId = readWorkflowLedger(h.paths).workflows[wfAId]!.nodes.step!.taskId!;
		writeFileSync(join(deptWt.path, "dept_fix.ts"), "export const fixed = 'dept-branch-only';\n", "utf8");
		expect(h.deliverAs("m1", mgrTaskId, "Committed fix on dept-repair-dept").ok).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfAId]?.status === "awaiting_settlement",
			10_000,
			"wfA awaiting_settlement",
		);

		// `wfA` records explicit `workspace` provenance (`kind: "department"`, `worktreeId`, `path`, `branch`, `commit`)
		// and exposes it in `get_wf({ format: "json" })`.
		const wfASnap = readWorkflowLedger(h.paths).workflows[wfAId]!;
		expect(wfASnap.workspace?.kind).toBe("department");
		expect(wfASnap.workspace?.worktreeId).toBe(deptWt.taskId);
		expect(wfASnap.workspace?.path).toBe(deptWt.path);
		expect(wfASnap.workspace?.branch).toBe(deptWt.branch);
		const jsonText = h.rt.getWfText("boss", { wfId: wfAId, format: "json" });
		const parsedJson = JSON.parse(jsonText) as {
			workflows?: Array<{ workspace?: { kind: string; worktreeId?: string; path: string } }>;
			workflow?: { workspace?: { kind: string; worktreeId?: string; path: string } };
		};
		const wfJson = parsedJson.workflow ?? parsedJson.workflows?.[0];
		expect(wfJson?.workspace?.kind).toBe("department");
		expect(wfJson?.workspace?.worktreeId).toBe(deptWt.taskId);

		// 2) Chained read-only verification workflow `wf-B`: `wf-A -> verify({ run }) -> audit(r1)`.
		// `verify` MUST run inside `dept-repair-dept` (seeing `dept_fix.ts`, which does NOT exist in root `h.dir`!)
		// and `audit` MUST receive `[WORKFLOW WORKTREE]` + `[UPSTREAM]` pointing to `dept-repair-dept`.
		expect(existsSync(join(h.dir, "dept_fix.ts"))).toBe(false);
		const wfBRes = await h.rt.createWf("boss", {
			name: "verify-dept-output",
			nodes: {
				verify: {
					run: [
						`node -e 'const fs = require("node:fs"); if (!fs.readFileSync("dept_fix.ts","utf8").includes("dept-branch-only")) process.exit(1);'`,
					],
				},
				audit: { target: "r1", readOnly: true, goal: "Audit dept_fix.ts" },
			},
			edges: [`${wfAId} -> verify`, "verify -> audit"],
		});
		expect(wfBRes.ok, wfBRes.message).toBe(true);
		const wfBId = wfBRes.wfId!;
		await h.waitForMemberRunning("r1");

		const wfBLive = readWorkflowLedger(h.paths).workflows[wfBId]!;
		expect(wfBLive.nodes.verify!.state).toBe("passed");
		const auditTaskId = wfBLive.nodes.audit!.taskId!;
		const auditCtx = h.rt.assignedTasks.get(auditTaskId)?.brief?.context ?? "";
		expect(auditCtx).toContain(deptWt.path);
		expect(auditCtx).toContain(deptWt.branch);
		expect(h.deliverAs("r1", auditTaskId, "Verified dept_fix.ts", { verdict: "pass" }).ok).toBe(true);
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfBId], 10_000, "wfB auto-completed");

		// 3) Ambiguous multi-workspace join (`wfA` in `dept-repair-dept` + `wfW` in `wt/wfW` -> `wfC`):
		// must NOT guess a single worktree; instead runs at root and exposes BOTH `workspace:` pointers in `[UPSTREAM]`.
		const wfWRes = await h.rt.createWf("boss", { target: "w1", goal: "Parallel worker edit" });
		expect(wfWRes.ok, wfWRes.message).toBe(true);
		const wfWId = wfWRes.wfId!;
		await h.waitForMemberRunning("w1");
		const wfWWt = h.rt.worktreeOf(wfWId)!;
		const wTaskId = readWorkflowLedger(h.paths).workflows[wfWId]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", wTaskId, "Worker edit done", {
				onBeforeDeliver: () => {
					writeFileSync(join(wfWWt.path, "b.ts"), "export const b = 'worker-only';\n", "utf8");
				},
			}).ok,
		).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfWId]?.status === "awaiting_settlement",
			10_000,
			"wfW awaiting_settlement",
		);

		const wfCRes = await h.rt.createWf("boss", {
			name: "join-two-workspaces",
			nodes: {
				compare: { target: "r1", readOnly: true, goal: "Compare both upstream workspaces" },
			},
			edges: [`${wfAId} -> compare (always)`, `${wfWId} -> compare (always)`],
		});
		expect(wfCRes.ok, wfCRes.message).toBe(true);
		const wfCId = wfCRes.wfId!;
		await h.waitForMemberRunning("r1");
		const cmpTaskId = readWorkflowLedger(h.paths).workflows[wfCId]!.nodes.compare!.taskId!;
		const cmpCtx = h.rt.assignedTasks.get(cmpTaskId)?.brief?.context ?? "";
		expect(cmpCtx).toContain(`workspace: ${deptWt.path}`);
		expect(cmpCtx).toContain(`workspace: ${wfWWt.path}`);
		expect(cmpCtx).not.toContain("[WORKFLOW WORKTREE]");
	});

	it("applies extendCycles to shared loopGroup budgets on every running update_wf path (node patch, next_attempt, handoff, now)", async () => {
		const h = makeHarness("rebind-extend-loopgroup", [
			{ name: "w1", codename: "Min", role: "worker" },
			{ name: "w2", codename: "Kai", role: "worker" },
			{ name: "r1", codename: "Eva", role: "reviewer" },
			{ name: "r2", codename: "Nora", role: "reviewer" },
		]);
		const modes = ["node_patch", "next_attempt", "handoff", "now"] as const;
		for (const mode of modes) {
			const created = await h.rt.createWf("boss", {
				name: `extend-loopgroup-${mode}`,
				nodes: {
					repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
					reviewA: { target: "r1", goal: "Review A" },
					reviewB: { target: "r2", goal: "Review B" },
				},
				edges: ["repair -> {reviewA, reviewB}", "{reviewA, reviewB} -> repair (fail, max=1)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			await h.waitForMemberRunning("w1");

			const upd =
				mode === "node_patch"
					? await h.rt.updateWf("boss", {
							wfId,
							nodeId: "repair",
							context: "Tighten validation",
							extendCycles: { "group:g1": 1 },
						})
					: await h.rt.updateWf("boss", {
							wfId,
							nodeId: "repair",
							target: "w2",
							effective: mode,
							extendCycles: { "group:g1": 1 },
						});
			expect(upd.ok, `${mode}: ${upd.message}`).toBe(true);
			expect(upd.message, `${mode}: receipt must report shared group progress`).toContain("[group=g1]");
			expect(wf().loopGroupStates?.g1?.extraMax, `${mode}: loopGroup extraMax`).toBe(1);
			expect(
				Object.values(wf().edgeStates ?? {}).every((st) => (st.extraMax ?? 0) === 0),
				`${mode}: grouped edges must not receive edge-level extraMax`,
			).toBe(true);

			const repairMemberAfterReentry = mode === "node_patch" ? "w1" : "w2";
			let roundOneMember = "w1";
			if (mode === "handoff") {
				expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "partial work").ok).toBe(true);
				await h.waitForMemberRunning("w2");
				roundOneMember = "w2";
			} else if (mode === "now") {
				await h.waitForMemberRunning("w2");
				roundOneMember = "w2";
			}

			const baseActivations = wf().nodes.repair!.activations;
			const runFailingRound = async (member: string, round: number) => {
				expect(h.deliverAs(member, wf().nodes.repair!.taskId!, `repair ${round}`).ok).toBe(true);
				await h.waitForMemberRunning("r1");
				await h.waitForMemberRunning("r2");
				expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, `revA fail ${round}`, { verdict: "fail" }).ok).toBe(true);
				expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, `revB fail ${round}`, { verdict: "fail" }).ok).toBe(true);
			};

			// Round 1 consumes the base budget (1/1 -> still re-enters repair once).
			await runFailingRound(roundOneMember, 1);
			await h.waitForMemberRunning(repairMemberAfterReentry);
			expect(wf().nodes.repair!.activations, `${mode}: activations after round 1`).toBe(baseActivations + 1);
			expect(wf().loopGroupStates?.g1?.runs).toBe(1);

			// Round 2 only re-enters repair because the shared group's extraMax reached 2 (without it: blocked 1/1).
			await runFailingRound(repairMemberAfterReentry, 2);
			await h.waitForMemberRunning(repairMemberAfterReentry);
			expect(wf().nodes.repair!.activations, `${mode}: activations after round 2`).toBe(baseActivations + 2);
			expect(wf().loopGroupStates?.g1).toEqual({ runs: 2, extraMax: 1 });
		}
	});
});
