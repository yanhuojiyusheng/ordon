/**
 * Regression for Bella B3/F3: an edge whose external upstream is a direct (non-workflow) task id must
 * fire as soon as that task is delivered (`pending_review` + `reportedDone`, with its verdict), not
 * only when `finish_task` later closes it out. Before the fix a workflow created while the upstream
 * task was still running stayed `running`/`waiting` forever with no token, while the same workflow
 * created after the deliver dispatched immediately.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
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

interface Harness {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
	runPrompts: Array<{ member: string; prompt: string }>;
	deliverAs: (
		memberName: string,
		taskId: string,
		summary: string,
		opts?: { verdict?: DeliverableVerdict },
	) => { ok: boolean; text?: string; version?: number };
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeHarness(
	prefix: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "manager" }>,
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

	return { dir, paths, rt, runPrompts, deliverAs, waitForMemberRunning };
}

const w2Runs = (h: Harness) => h.runPrompts.filter((p) => p.member === "w2").length;

describe("external direct-task edge wakes on deliver (no finish_task)", () => {
	it("dispatches the downstream node as soon as the upstream direct task delivers a pass verdict", async () => {
		const h = makeHarness("steward-direct-deliver-wake-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const up = await h.rt.createTask("w1", "Upstream work", "boss");
		const tUpstream = up.taskId;
		await h.waitForMemberRunning("w1");

		// Downstream exists while the upstream direct task is still running: the external edge is pending.
		const downstream = await h.rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "Run after upstream deliver" } },
			edges: [{ from: tUpstream, to: "join", when: "pass" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const wfId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.join!.state).toBe("waiting");
		expect(w2Runs(h)).toBe(0);

		// Direct deliver (pending_review + reportedDone, no finish_task) must advance the workflow right away.
		expect(h.deliverAs("w1", tUpstream, "Upstream done", { verdict: "pass" }).ok).toBe(true);
		expect(h.rt.assignedTasks.get(tUpstream)?.state).toBe("pending_review");
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.status).toBe("running");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.join!.state).toBe("running");
		expect(w2Runs(h)).toBe(1);

		// A later finish_task is idempotent: the already-fired edge must not dispatch the node a second time.
		const finished = await h.rt.finishTask("boss", tUpstream, { outcome: "done", summary: "accepted" });
		expect(finished.ok, finished.message).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(w2Runs(h)).toBe(1);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.join!.state).toBe("running");
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("routes a fail verdict at deliver time: fail edge fires, pass edge is skipped", async () => {
		const h = makeHarness("steward-direct-deliver-fail-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const up = await h.rt.createTask("r1", "Audit upstream", "boss");
		const tUpstream = up.taskId;
		await h.waitForMemberRunning("r1");

		const passDownstream = await h.rt.createWf("boss", {
			nodes: { pass: { target: "w2", goal: "Handle pass" } },
			edges: [{ from: tUpstream, to: "pass", when: "pass" }],
		});
		expect(passDownstream.ok, passDownstream.message).toBe(true);
		const passWfId = passDownstream.wfId!;
		const failDownstream = await h.rt.createWf("boss", {
			nodes: { fail: { target: "w2", goal: "Handle failure" } },
			edges: [{ from: tUpstream, to: "fail", when: "fail" }],
		});
		expect(failDownstream.ok, failDownstream.message).toBe(true);
		const failWfId = failDownstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[passWfId]!.nodes.pass!.state).toBe("waiting");
		expect(readWorkflowLedger(h.paths).workflows[failWfId]!.nodes.fail!.state).toBe("waiting");

		expect(h.deliverAs("r1", tUpstream, "Found problems", { verdict: "fail" }).ok).toBe(true);
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[failWfId]!.nodes.fail!.state).toBe("running");
		// The mismatching pass edge is resolved to skipped at deliver time (the workflow archives as completed).
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[passWfId], 10_000, "pass workflow archived");
		expect(w2Runs(h)).toBe(1);

		// Closing the upstream afterwards must not re-route or dispatch the skipped pass node.
		expect((await h.rt.finishTask("boss", tUpstream, { outcome: "done", summary: "closed" })).ok).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(w2Runs(h)).toBe(1);
		expect((await h.rt.finishWf("boss", { wfId: failWfId, outcome: "cancelled" })).ok).toBe(true);
	});
});
