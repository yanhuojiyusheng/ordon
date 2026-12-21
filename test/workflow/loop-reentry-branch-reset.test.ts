/**
 * Loop re-entry branch reset regression (L1).
 *
 * When a back-edge re-enters a loop, every node that the next round can reach again — including
 * parallel side branches and other downstream nodes outside `loopBody` that already completed in a
 * previous round — must be reset so the new token can activate it instead of being silently dropped.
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
