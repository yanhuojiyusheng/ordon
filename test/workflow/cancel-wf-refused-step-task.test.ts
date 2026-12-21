/**
 * Regression: `finish_wf({ outcome: "cancelled" })` must not archive a workflow when one of its bound step
 * tasks cannot be cancelled (e.g. the task is still running in another live front-end session, so
 * `finishTask` refuses the cross-process cancellation). Archiving it used to delete the workflow from
 * workflows.json while leaving the active task row, its run credential and its worktree behind outside
 * the ledger's ownership guard.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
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

type GateOutcome = { status: "done" | "failed"; text: string };

function prepareProject(prefix: string): { dir: string; paths: StewardPaths } {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);
	return { dir, paths };
}

function makeRuntime(
	dir: string,
	sessionId: string,
	gates: Map<string, (outcome: GateOutcome) => void>,
	options: { start: boolean },
): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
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
	rt.pool.abort = async () => {};
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		return await new Promise<GateOutcome>((resolve) => {
			const gate = (outcome: GateOutcome) => {
				if (gates.get(member) === gate) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, gate);
			const onAbort = () => gate({ status: "failed", text: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};
	if (options.start) rt.start();
	return rt;
}

it("refuses finish_wf(cancelled) and keeps the workflow, task and worktree when another session blocks step cancellation", async () => {
	const { dir, paths } = prepareProject("steward-cancel-wf-refused-");
	const gates = new Map<string, (outcome: GateOutcome) => void>();
	const rt1 = makeRuntime(dir, "sess-1", gates, { start: true });

	const created = await rt1.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitFor(() => gates.has("w1"), 10_000, "w1 running in sess-1");
	const stepTask = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
	const wt = rt1.worktreeOf(wfId)!;
	expect(wt, "write workflow should hold a pipeline worktree").toBeTruthy();
	expect(existsSync(wt.path)).toBe(true);

	// A second live front-end session calls finish_wf(cancelled): the step task belongs to sess-1 and refuses
	// the cross-process cancellation, so the workflow must stay live instead of being archived.
	const rt2 = makeRuntime(dir, "sess-2", new Map(), { start: false });
	const refused = await rt2.finishWf("boss", { wfId, outcome: "cancelled" });
	expect(refused.ok, refused.message).toBe(false);
	expect(refused.message).toMatch(/Cancel refused/i);
	expect(refused.message).toContain(stepTask);

	const wfAfter = readWorkflowLedger(paths).workflows[wfId];
	expect(wfAfter, "the workflow must stay in workflows.json").toBeDefined();
	expect(wfAfter?.status).toBe("running");
	expect(wfAfter?.nodes.step?.state).toBe("running");
	expect(wfAfter?.nodes.step?.taskId).toBe(stepTask);
	expect(readWorkflowHistory(paths).find((h) => h.id === wfId)).toBeUndefined();

	const taskRow = readTaskLedger(paths).get(stepTask);
	expect(taskRow?.state, "the bound step task must stay active").toBe("active");
	expect(taskRow?.workflowId).toBe(wfId);
	expect(taskRow?.run?.sessionId).toBe("sess-1");

	expect(rt1.worktreeOf(wfId), "the workflow worktree record must be kept").toBeTruthy();
	expect(existsSync(wt.path), "the worktree directory must not be dropped").toBe(true);
	expect(gates.has("w1"), "the member turn must still be running").toBe(true);

	// Once the owning session settles its turn, a cancellation from the same session succeeds normally.
	gates.get("w1")?.({ status: "failed", text: "aborted" });
});

it("still cancels a running write workflow normally when every bound step task cancels", async () => {
	const { dir, paths } = prepareProject("steward-cancel-wf-normal-");
	const gates = new Map<string, (outcome: GateOutcome) => void>();
	const rt = makeRuntime(dir, "sess-normal", gates, { start: true });

	const created = await rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitFor(() => gates.has("w1"), 10_000, "w1 running");
	const stepTask = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
	const wtPath = rt.worktreeOf(wfId)!.path;

	const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
	expect(cancelled.ok, cancelled.message).toBe(true);
	expect(cancelled.message).toContain(`Cancelled workflow ${wfId}`);
	expect(readWorkflowLedger(paths).workflows[wfId]).toBeUndefined();
	expect(readWorkflowHistory(paths).find((h) => h.id === wfId)?.status).toBe("cancelled");
	expect(readTaskLedger(paths).get(stepTask), "the bound step task must be settled").toBeUndefined();
	expect(readTaskHistory(paths).find((h) => h.taskId === stepTask)?.outcome).toBe("cancelled");
	expect(rt.worktreeOf(wfId), "the workflow worktree record must be dropped").toBeUndefined();
	expect(existsSync(wtPath), "the worktree directory must be removed").toBe(false);
});
