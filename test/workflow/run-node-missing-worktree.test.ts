/**
 * Regression: when a workflow needs its shared pipeline worktree, a missing/unusable worktree directory
 * must fail closed (block the run node) instead of silently executing the run node in the repository root
 * or the department worktree.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
	gates: Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>;
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeHarness(prefix: string): Harness {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);

	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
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
	const waitForMemberRunning = (memberName: string) =>
		waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);
	return { dir, paths, rt, gates, waitForMemberRunning };
}

function deliverAs(
	h: Harness,
	memberName: string,
	taskId: string,
	summary: string,
	opts?: { verdict?: DeliverableVerdict },
): { ok: boolean; text?: string } {
	const sender = h.rt.reload().members[memberName]!;
	const nextVer = (h.rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
	const out = (
		h.rt as unknown as {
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
		const done = h.gates.get(memberName);
		if (done) {
			h.gates.delete(memberName);
			done({ status: "done", text: summary });
		}
	}
	return out;
}

describe("run nodes fail closed when the pipeline worktree directory is missing", () => {
	it("blocks a resumed running run node instead of executing it in the repository root", async () => {
		const h = makeHarness("steward-run-missing-resume-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				gate: { run: ["echo leaked > MAIN_GATE_RAN.txt"] },
			},
			edges: [{ from: "work", to: "gate", when: "always" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();

		// Simulate the directory disappearing while the ledger still holds the worktree record/index.
		rmSync(wt!.path, { recursive: true, force: true });
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId]!;
			wf.nodes.gate!.state = "running";
			markDirty();
		});
		h.rt.resumeTasks();

		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.gate?.state === "blocked",
			10_000,
			"resumed run node blocked",
		);
		const gate = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.gate!;
		expect(gate.state).toBe("blocked");
		expect(gate.blockReason ?? "").toMatch(/worktree/i);
		expect(existsSync(join(h.dir, "MAIN_GATE_RAN.txt"))).toBe(false);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("blocks a run node advanced through executeEffects after the worktree directory vanishes", async () => {
		const h = makeHarness("steward-run-missing-advance-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				gate: { run: ["echo leaked > MAIN_GATE_RAN.txt"] },
			},
			edges: [{ from: "work", to: "gate", when: "always" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();
		const workTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.work!.taskId!;

		// Delete the pipeline worktree directory, then let the write step finish and advance the gate.
		rmSync(wt!.path, { recursive: true, force: true });
		const delivered = deliverAs(h, "w1", workTaskId, "Edited a.ts", { verdict: "pass" });
		expect(delivered.ok, delivered.text).toBe(true);

		await waitFor(
			() => {
				const state = readWorkflowLedger(h.paths).workflows[wfId]?.nodes.gate?.state;
				return state === "blocked" || state === "failed";
			},
			10_000,
			"advanced run node blocked",
		);
		const gate = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.gate!;
		expect(gate.state === "blocked" || gate.state === "failed").toBe(true);
		expect(gate.blockReason ?? "").toMatch(/worktree/i);
		expect(existsSync(join(h.dir, "MAIN_GATE_RAN.txt"))).toBe(false);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("settles the workflow to blocked when a resumed run node is the last running node and blocks synchronously", async () => {
		const h = makeHarness("steward-run-missing-settle-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				gate: { run: ["echo leaked > MAIN_GATE_RAN.txt"] },
			},
			edges: [{ from: "work", to: "gate", when: "always" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();

		// Finish work first, then vanish the worktree and simulate restarting with only gate running.
		const workTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.work!.taskId!;
		const delivered = deliverAs(h, "w1", workTaskId, "Edited a.ts");
		expect(delivered.ok, delivered.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.work?.state === "done",
			10_000,
			"work node done",
		);
		rmSync(wt!.path, { recursive: true, force: true });
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId]!;
			wf.status = "running";
			wf.nodes.gate!.state = "running";
			wf.nodes.gate!.blockReason = undefined;
			markDirty();
		});

		h.rt.resumeTasks();
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "blocked",
			10_000,
			"workflow transitions from running to blocked on sync run-node failure",
		);
		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.status).toBe("blocked");
		expect(wf.nodes.gate!.state).toBe("blocked");
		expect(existsSync(join(h.dir, "MAIN_GATE_RAN.txt"))).toBe(false);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("falls back to the main directory for boss write -> run workflows outside a git repository", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-run-nongit-")));
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const created = await rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				gate: { run: ["test -f a.ts"] },
			},
			edges: ["work -> gate"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => gates.has("w1"), 10_000, "w1 running in non-git project");

		const workTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.work!.taskId!;
		const sender = rt.reload().members.w1!;
		const delivery = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: { kind: "deliver"; generation: number; taskId: string; expectedVersion?: number; fields: { summary: string } },
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId: workTaskId,
			expectedVersion: 1,
			fields: { summary: "Edited a.ts" },
		});
		expect(delivery.ok, delivery.text).toBe(true);
		gates.get("w1")?.({ status: "done", text: "Edited a.ts" });

		await waitFor(
			() => readWorkflowHistory(paths).some((rec) => rec.id === wfId && rec.status === "completed"),
			10_000,
			"non-git boss write -> run workflow completed",
		);
		const archived = readWorkflowHistory(paths).find((rec) => rec.id === wfId)!;
		expect(archived.nodeSummary.find((n) => n.id === "gate")?.state).toBe("passed");
	});
});
