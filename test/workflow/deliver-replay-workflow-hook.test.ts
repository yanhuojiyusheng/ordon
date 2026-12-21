import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { memberDeliverablesDir, stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("Timed out waiting for condition");
}

it("a committed workflow delivery replay still notifies the hook once without duplicating downstream work or versions", async () => {
	const dir = initGitRepo("steward-wf-replay-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const gates = new Map<string, () => void>();
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done"; text: string }>((resolve) => {
			gates.set(member, () => resolve({ status: "done", text: "ok" }));
		});

	const deliverAs = (
		memberName: string,
		taskId: string,
		summary: string,
		expectedVersion?: number,
		verdict?: DeliverableVerdict,
		keepOpen = false,
	) => {
		const sender = rt.reload().members[memberName]!;
		const version = expectedVersion ?? (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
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
					) => { ok: boolean; version?: number; replayed?: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: version,
			fields: { summary, ...(verdict ? { verdict } : {}) },
		});
		if (!keepOpen) {
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done();
			}
		}
		return out;
	};

	const created = await rt.createWf("boss", {
		nodes: {
			step: { target: "w1", goal: "Do the work" },
			verify: { target: "r1", goal: "Verify the work", readOnly: true },
		},
		edges: ["step -> verify"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	const node = (id: string) => readWorkflowLedger(paths).workflows[wfId]?.nodes[id];

	await waitFor(() => Boolean(node("step")?.taskId));
	await waitFor(() => gates.has("w1"));
	const stepTaskId = node("step")!.taskId!;

	const realHook = rt.onWorkflowTaskDelivered.bind(rt);
	const hookSpy = vi.spyOn(rt, "onWorkflowTaskDelivered").mockImplementation(() => ({ suppressDefaultReceipt: true }));
	// The submission path also fires the settled wake (for workflows using a step task as an external upstream edge);
	// silence it during the simulated "hook never ran" first submission and restore the real implementation before replay.
	const realSettled = rt.onWorkflowTaskSettled.bind(rt);
	const settledSpy = vi.spyOn(rt, "onWorkflowTaskSettled").mockImplementation(() => {});
	// First submission commits the deliverable, but simulate the old failure mode where the workflow hook never ran
	// (keep the worker turn open so the step row remains in tasks.json until replay).
	const first = deliverAs("w1", stepTaskId, "Work complete", 1, undefined, true);
	expect(first.ok, first.text).toBe(true);
	expect(first.version).toBe(1);
	expect(node("step")?.state).toBe("running");
	expect(node("verify")?.taskId).toBeUndefined();
	expect(hookSpy).toHaveBeenCalledTimes(1);

	// An identical stale retry is a replay: it must still reach the workflow hook and advance the node.
	hookSpy.mockImplementation((input) => realHook(input));
	settledSpy.mockImplementation((taskId, outcome) => realSettled(taskId, outcome));
	const replay = deliverAs("w1", stepTaskId, "Work complete", 1, undefined, true);
	expect(replay.ok, replay.text).toBe(true);
	expect(replay).toMatchObject({ replayed: true, version: 1 });
	expect(hookSpy).toHaveBeenCalledTimes(2);
	await waitFor(() => Boolean(node("verify")?.taskId));
	await waitFor(() => gates.has("r1"));
	const verifyTaskId = node("verify")!.taskId!;
	expect(node("step")?.state).toBe("done");
	expect(node("verify")?.state).toBe("running");

	// Replaying again refreshes the output only: no second verify dispatch, no second version, no extra receipt.
	const replayAgain = deliverAs("w1", stepTaskId, "Work complete", 1);
	expect(replayAgain.ok, replayAgain.text).toBe(true);
	expect(replayAgain).toMatchObject({ replayed: true, version: 1 });
	expect(hookSpy).toHaveBeenCalledTimes(3);
	expect(node("step")?.state).toBe("done");
	expect(node("verify")?.taskId).toBe(verifyTaskId);
	expect(
		[...rt.assignedTasks.values()].filter((rec) => rec.workflowId === wfId && rec.workflowNodeId === "verify"),
	).toHaveLength(1);
	expect(bossMessages).toEqual([]);
	const deliverableFiles = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
		(name) => name.startsWith(stepTaskId) && /\.v\d+\.md$/.test(name),
	);
	expect(deliverableFiles).toEqual([`${stepTaskId}.v1.md`]);
});
