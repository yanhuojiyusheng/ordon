/**
 * Regression for Lin L3: a `fail` edge whose external upstream is a task id must route the same way
 * regardless of whether it is evaluated while the task is still `pending_review` (liveTask) or after
 * `finish_task(done)` archived it into task history (histTask). The verdict captured by `deliver({ verdict })`
 * has to survive closeout, while legacy history rows without a verdict keep the old semantics.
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
import { appendTaskHistory, readTaskHistory } from "../../src/workflow/task-history.ts";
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

describe("external task fail-edge routing across task closeout", () => {
	it("fires the fail edge after closeout when the upstream task delivered verdict=fail (scenario A)", async () => {
		const h = makeHarness("steward-ext-fail-closeout-a-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const up = await h.rt.createTask("w1", "Audit upstream", "boss");
		const tUpstream = up.taskId;
		await h.waitForMemberRunning("w1");

		// Downstream workflow created while the upstream task is still active: the external edge stays pending.
		const downstream = await h.rt.createWf("boss", {
			nodes: { x: { target: "w2", goal: "Handle upstream failure" } },
			edges: [{ from: tUpstream, to: "x", when: "fail" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const wfId = downstream.wfId!;
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.x!.state).toBe("waiting");
		expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(0);

		// Upstream delivers a fail verdict, then the superior closes the task out.
		expect(h.deliverAs("w1", tUpstream, "Found problems", { verdict: "fail" }).ok).toBe(true);
		const finished = await h.rt.finishTask("boss", tUpstream, { outcome: "done", summary: "closeout" });
		expect(finished.ok, finished.message).toBe(true);

		// The archived history row keeps the verdict, so the fail edge must fire and x must run.
		const hist = readTaskHistory(h.paths).find((r) => r.taskId === tUpstream);
		expect(hist?.deliverableVerdict).toBe("fail");
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.x!.state).toBe("running");
	});

	it("fires the fail edge before closeout when the upstream task is still pending_review (scenario B)", async () => {
		const h = makeHarness("steward-ext-fail-closeout-b-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const up = await h.rt.createTask("w1", "Audit upstream", "boss");
		const tUpstream = up.taskId;
		await h.waitForMemberRunning("w1");

		expect(h.deliverAs("w1", tUpstream, "Found problems", { verdict: "fail" }).ok).toBe(true);
		expect(h.rt.assignedTasks.get(tUpstream)?.state).toBe("pending_review");

		const downstream = await h.rt.createWf("boss", {
			nodes: { x: { target: "w2", goal: "Handle upstream failure" } },
			edges: [{ from: tUpstream, to: "x", when: "fail" }],
		});
		expect(downstream.ok, downstream.message).toBe(true);
		const wfId = downstream.wfId!;
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.x!.state).toBe("running");
	});

	it("keeps legacy history semantics (no verdict) and pass/always edges working", async () => {
		const h = makeHarness("steward-ext-fail-closeout-legacy-", [
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const legacyId = "t-legacy-verdictless";
		appendTaskHistory(h.paths, {
			version: 1,
			taskId: legacyId,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w2",
			targetLabel: "Bob",
			department: "",
			text: "Legacy closed task without a verdict",
			outcome: "done",
			createdAt: 1_000,
			finishedAt: 2_000,
			durationMs: 1_000,
			closedBy: "boss",
			closedByLabel: "boss",
		});
		const parsed = readTaskHistory(h.paths).find((r) => r.taskId === legacyId);
		expect(parsed, "legacy row without deliverableVerdict must stay readable").toBeTruthy();
		expect(parsed?.deliverableVerdict).toBeUndefined();

		// Legacy verdict-less history keeps the old routing: fail edge skipped, pass edge fires.
		const failDownstream = await h.rt.createWf("boss", {
			nodes: { x: { target: "w2", goal: "Handle legacy failure" } },
			edges: [{ from: legacyId, to: "x", when: "fail" }],
		});
		expect(failDownstream.ok, failDownstream.message).toBe(true);
		const failWfId = failDownstream.wfId!;
		await waitFor(
			() => Boolean(readWorkflowHistory(h.paths).find((r) => r.id === failWfId)),
			10_000,
			"legacy fail downstream archived",
		);
		const failHist = readWorkflowHistory(h.paths).find((r) => r.id === failWfId);
		expect(failHist?.nodeSummary[0]?.state, "a verdict-less legacy row must not fire a fail edge").toBe("skipped");
		expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(0);

		const passDownstream = await h.rt.createWf("boss", {
			nodes: { y: { target: "w2", goal: "Continue after legacy pass" } },
			edges: [{ from: legacyId, to: "y", when: "pass" }],
		});
		expect(passDownstream.ok, passDownstream.message).toBe(true);
		const passWfId = passDownstream.wfId!;
		await h.waitForMemberRunning("w2");
		expect(readWorkflowLedger(h.paths).workflows[passWfId]!.nodes.y!.state).toBe("running");
	});
});
