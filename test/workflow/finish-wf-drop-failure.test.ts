/**
 * Regression: `finish_wf({ wfId })` (outcome done, non-merge) must not archive a workflow and report
 * success when dropping its worktree fails (busy lock, dependent worktree, branch removal failure, ...).
 * The workflow must stay awaiting_settlement so the operator can retry after the blocking condition clears.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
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

function makeHarness(prefix: string) {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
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
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			gates.set(member, resolve);
		});

	const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
	const deliverAs = (member: string, taskId: string, summary: string, edit: () => void) => {
		edit();
		const sender = rt.reload().members[member]!;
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
							fields: { summary: string };
						},
					) => { ok: boolean; text?: string; version?: number };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary },
		});
		if (out.ok) {
			const done = gates.get(member);
			if (done) {
				gates.delete(member);
				done({ status: "done", text: summary });
			}
		}
		return out;
	};

	return { dir, paths, rt, waitRunning, deliverAs };
}

describe("finish_wf(done) worktree drop failure", () => {
	it("refuses settlement when the worktree drop fails, keeps awaiting_settlement, and succeeds on retry", async () => {
		const h = makeHarness("steward-wf-drop-failure-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op clean step" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		await h.waitRunning("w1");
		const stepTask = wf()!.nodes.step!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(h.deliverAs("w1", stepTask, "No changes needed", () => {}).ok).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement");

		// Simulate the worktree being busy / under review so the drop is refused.
		const originalSettle = h.rt.settleWorktree.bind(h.rt);
		let dropCalls = 0;
		(h.rt as unknown as { settleWorktree: typeof h.rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
			if (taskId === wfId && action === "drop") {
				dropCalls += 1;
				return { ok: false, message: `worktree ${wfId} is in use or under review` };
			}
			return await originalSettle(taskId, action, options);
		};

		const fin = await h.rt.finishWf("boss", { wfId });
		expect(dropCalls).toBe(1);
		expect(fin.ok, `a refused worktree drop must not report success: ${fin.message}`).toBe(false);
		expect(fin.results[0]?.ok).toBe(false);
		expect(fin.message).toContain("in use or under review");
		expect(fin.message).not.toContain("Settled workflow");
		expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
		expect(
			readWorkflowHistory(h.paths).find((r) => r.id === wfId),
			"no completed archive may be written",
		).toBeUndefined();
		expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
		expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

		// Once the blocker clears, retrying settles normally.
		(h.rt as unknown as { settleWorktree: typeof h.rt.settleWorktree }).settleWorktree = originalSettle;
		const retried = await h.rt.finishWf("boss", { wfId });
		expect(retried.ok, retried.message).toBe(true);
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(existsSync(wtPath)).toBe(false);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("completed");
	});
});
