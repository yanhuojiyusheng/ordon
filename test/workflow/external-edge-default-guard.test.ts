/**
 * Regression: external upstream edges derive their default `when` guard from the real upstream source kind.
 *
 * `externalWfResolver` used to guess "read-only" from the absence of a pipeline worktree (`!worktreeId` /
 * `!worktreeBranch`), so write workflows/tasks that legitimately have no worktree (isolate:false, non-Git
 * repos) wrongly defaulted to `pass` and silently skipped downstream nodes. Live workflow nodes, archived
 * workflow topology and task history now decide the guard, and unknown legacy rows keep the old `always`.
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

function initProject(prefix: string, withGit: boolean): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	if (withGit) {
		git(dir, ["init", "-b", "master"]);
		git(dir, ["config", "user.email", "test@example.com"]);
		git(dir, ["config", "user.name", "Test"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
		git(dir, ["add", "."]);
		git(dir, ["commit", "-m", "init"]);
	}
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
	waitRunning: (member: string) => Promise<void>;
	deliverAs: (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => void;
	runs: (member: string) => number;
}

function makeHarness(
	prefix: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
	options: { git?: boolean } = {},
): Harness {
	const dir = initProject(prefix, options.git !== false);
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

	const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
	const deliverAs: Harness["deliverAs"] = (memberName, taskId, summary, verdict) => {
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
		expect(out.ok, out.text).toBe(true);
		const done = gates.get(memberName);
		if (done) {
			gates.delete(memberName);
			done({ status: "done", text: summary });
		}
	};
	return {
		dir,
		paths,
		rt,
		runPrompts,
		waitRunning,
		deliverAs,
		runs: (member) => runPrompts.filter((p) => p.member === member).length,
	};
}

const edgeFrom = (paths: ReturnType<typeof stewardPaths>, wfId: string, from: string) => {
	const wf = readWorkflowLedger(paths).workflows[wfId]!;
	return wf.edges.find((e) => e.from === from);
};

describe("external upstream default guard follows the real source kind", () => {
	it("live workflows: isolate:false write defaults to always, read-only defaults to pass", async () => {
		const h = makeHarness("steward-ext-guard-live-wf-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Rhea", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const writeWf = await h.rt.createWf("boss", {
			nodes: { work: { target: "w1", goal: "Write without isolation", isolate: false } },
		});
		expect(writeWf.ok, writeWf.message).toBe(true);
		const writeWfId = writeWf.wfId!;
		await h.waitRunning("w1");
		expect(readWorkflowLedger(h.paths).workflows[writeWfId]!.worktreeId, "isolate:false write has no pipeline worktree").toBeUndefined();

		const readWf = await h.rt.createWf("boss", {
			nodes: { step: { target: "r1", goal: "Review the change" } },
		});
		expect(readWf.ok, readWf.message).toBe(true);
		const readWfId = readWf.wfId!;
		await h.waitRunning("r1");

		const afterWrite = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After write" } },
			edges: [{ from: writeWfId, to: "after" }],
		});
		expect(afterWrite.ok, afterWrite.message).toBe(true);
		const afterRead = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After review" } },
			edges: [{ from: readWfId, to: "after" }],
		});
		expect(afterRead.ok, afterRead.message).toBe(true);

		expect(edgeFrom(h.paths, afterWrite.wfId!, writeWfId)?.when).toBe("always");
		expect(edgeFrom(h.paths, afterRead.wfId!, readWfId)?.when).toBe("pass");

		for (const wfId of [afterWrite.wfId!, afterRead.wfId!, readWfId, writeWfId]) {
			expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		}
	});

	it("non-Git write workflows still default to always (no worktreeId is not read-only)", async () => {
		const h = makeHarness(
			"steward-ext-guard-nongit-",
			[
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "w2", codename: "Bob", role: "worker" },
			],
			{ git: false },
		);
		const writeWf = await h.rt.createWf("boss", {
			nodes: { work: { target: "w1", goal: "Write in a plain directory" } },
		});
		expect(writeWf.ok, writeWf.message).toBe(true);
		const writeWfId = writeWf.wfId!;
		await h.waitRunning("w1");
		expect(readWorkflowLedger(h.paths).workflows[writeWfId]!.worktreeId).toBeUndefined();

		const afterWrite = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After plain-dir write" } },
			edges: [{ from: writeWfId, to: "after" }],
		});
		expect(afterWrite.ok, afterWrite.message).toBe(true);
		expect(edgeFrom(h.paths, afterWrite.wfId!, writeWfId)?.when).toBe("always");

		expect((await h.rt.finishWf("boss", { wfId: afterWrite.wfId!, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: writeWfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("archived tasks: history preserves readOnly and routes write=always vs read-only=pass", async () => {
		const h = makeHarness("steward-ext-guard-hist-task-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		// Archived write task with isolate:false (no worktreeBranch) and a fail verdict.
		const writeUp = await h.rt.createTask("w1", "Write without isolation", "boss", undefined, { isolate: false });
		await h.waitRunning("w1");
		h.deliverAs("w1", writeUp.taskId, "Wrote files", "fail");
		expect((await h.rt.finishTask("boss", writeUp.taskId, { outcome: "done", summary: "closed" })).ok).toBe(true);
		const writeHist = readTaskHistory(h.paths).find((r) => r.taskId === writeUp.taskId);
		expect(writeHist?.worktreeBranch, "isolate:false write task has no worktree branch").toBeUndefined();
		expect(writeHist?.readOnly).not.toBe(true);

		// Archived read-only task on a worker target: the explicit readOnly marker must survive history.
		const readUp = await h.rt.createTask("w1", "Read-only audit", "boss", undefined, { readOnly: true });
		await h.waitRunning("w1");
		h.deliverAs("w1", readUp.taskId, "Audit findings", "fail");
		expect((await h.rt.finishTask("boss", readUp.taskId, { outcome: "done", summary: "closed" })).ok).toBe(true);
		const readHist = readTaskHistory(h.paths).find((r) => r.taskId === readUp.taskId);
		expect(readHist?.readOnly, "task history preserves readOnly").toBe(true);

		// Archived write source (fail verdict) defaults to always -> downstream node runs.
		const afterWrite = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After archived write" } },
			edges: [{ from: writeUp.taskId, to: "after" }],
		});
		expect(afterWrite.ok, afterWrite.message).toBe(true);
		await h.waitRunning("w2");
		expect(h.runs("w2")).toBe(1);
		expect((await h.rt.finishWf("boss", { wfId: afterWrite.wfId!, outcome: "cancelled" })).ok).toBe(true);
		await waitFor(() => h.rt.assignedTasks.get(writeUp.taskId) === undefined, 5_000, "write task closed");

		// Archived read-only source (fail verdict) defaults to pass -> downstream node is skipped and archived.
		const afterRead = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After archived audit" } },
			edges: [{ from: readUp.taskId, to: "after" }],
		});
		expect(afterRead.ok, afterRead.message).toBe(true);
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[afterRead.wfId!] === undefined,
			10_000,
			"read-only downstream workflow archived",
		);
		expect(h.runs("w2"), "pass default skips the node when the archived read-only task failed").toBe(1);
		const archivedDown = readWorkflowHistory(h.paths).filter((row) => row.id === afterRead.wfId);
		expect(archivedDown).toHaveLength(1);
		expect(archivedDown[0]!.nodeSummary.every((n) => n.state === "skipped")).toBe(true);
	});

	it("archived workflows: topology decides write=always vs read-only=pass", async () => {
		const h = makeHarness("steward-ext-guard-hist-wf-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Rhea", role: "reviewer" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		// Archived write workflow with isolate:false: no pipeline worktree, but topology proves a write node.
		const writeUp = await h.rt.createWf("boss", {
			nodes: { work: { target: "w1", goal: "Write without isolation", isolate: false } },
		});
		expect(writeUp.ok, writeUp.message).toBe(true);
		const writeUpId = writeUp.wfId!;
		await h.waitRunning("w1");
		const writeStepTask = readWorkflowLedger(h.paths).workflows[writeUpId]!.nodes.work!.taskId!;
		h.deliverAs("w1", writeStepTask, "Wrote files", "fail");
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[writeUpId] === undefined,
			10_000,
			"write upstream workflow auto-archived",
		);
		const writeHist = readWorkflowHistory(h.paths).find((row) => row.id === writeUpId);
		expect(writeHist?.topology, "archived workflow keeps its node topology").toBeTruthy();
		expect(writeHist?.worktreeId).toBeUndefined();

		// Archived read-only workflow: deliver pass -> pure read-only pipeline auto-archives.
		const readUp = await h.rt.createWf("boss", {
			nodes: { step: { target: "r1", goal: "Evaluate the change" } },
		});
		expect(readUp.ok, readUp.message).toBe(true);
		const readUpId = readUp.wfId!;
		await h.waitRunning("r1");
		const readStepTask = readWorkflowLedger(h.paths).workflows[readUpId]!.nodes.step!.taskId!;
		h.deliverAs("r1", readStepTask, "LGTM", "pass");
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[readUpId] === undefined,
			10_000,
			"read-only upstream workflow auto-archived",
		);
		const readHist = readWorkflowHistory(h.paths).find((row) => row.id === readUpId);
		expect(readHist?.topology?.nodes.step?.readOnly, "archived topology marks the read-only node").toBe(true);

		// Archived write source (fail verdict) defaults to always -> downstream node runs.
		const afterWrite = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After archived write workflow" } },
			edges: [{ from: writeUpId, to: "after" }],
		});
		expect(afterWrite.ok, afterWrite.message).toBe(true);
		await h.waitRunning("w2");
		expect(h.runs("w2")).toBe(1);
		expect((await h.rt.finishWf("boss", { wfId: afterWrite.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// Archived read-only source keeps the pass guard (inspect the edge while a second pending source holds the join).
		const pending = await h.rt.createTask("w1", "Still running", "boss", undefined, { isolate: false });
		await h.waitRunning("w1");
		const join = await h.rt.createWf("boss", {
			nodes: { after: { target: "w2", goal: "After archived read-only workflow" } },
			edges: [
				{ from: readUpId, to: "after" },
				{ from: pending.taskId, to: "after" },
			],
		});
		expect(join.ok, join.message).toBe(true);
		expect(edgeFrom(h.paths, join.wfId!, readUpId)?.when).toBe("pass");
		expect((await h.rt.finishWf("boss", { wfId: join.wfId!, outcome: "cancelled" })).ok).toBe(true);
	});
});
