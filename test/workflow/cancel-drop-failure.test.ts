/**
 * Regression: cancelling a workflow (`finish_wf({ outcome: "cancelled" })` or the automatic cancel path when a
 * step task is cancelled) must fail closed when its worktree drop fails. Previously the drop failure was only
 * folded into a warning note while the workflow was still archived as cancelled and reported `ok: true`, which
 * released the worktree ownership guard and stranded the uncleaned worktree.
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

	const running = new Set<string>();
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.rebindRole = async () => true;
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	// A cancelled step must actually stop its member turn (otherwise the member session keeps holding the worktree).
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		running.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			const finish = (outcome: { status: "done" | "failed"; text: string }) => {
				running.delete(member);
				resolve(outcome);
			};
			if (signal?.aborted) finish({ status: "failed", text: "aborted" });
			else signal?.addEventListener("abort", () => finish({ status: "failed", text: "aborted" }), { once: true });
		});
	};

	const waitRunning = (member: string) => waitFor(() => running.has(member), 10_000, `member ${member} running`);
	const wfOf = (wfId: string) => readWorkflowLedger(paths).workflows[wfId];

	return { dir, paths, rt, waitRunning, wfOf };
}

type SettleWorktree = StewardRuntime["settleWorktree"];

/** Replace `settleWorktree` so a drop of `wfId`'s worktree fails, returning a restore function. */
function injectDropFailure(rt: StewardRuntime, wfId: string, message: string): { restore: () => void; dropCalls: () => number } {
	const original = rt.settleWorktree.bind(rt);
	let calls = 0;
	(rt as unknown as { settleWorktree: SettleWorktree }).settleWorktree = async (taskId, action, options) => {
		if (taskId === wfId && action === "drop") {
			calls += 1;
			return { ok: false, message };
		}
		return await original(taskId, action, options);
	};
	return {
		restore: () => {
			(rt as unknown as { settleWorktree: SettleWorktree }).settleWorktree = original;
		},
		dropCalls: () => calls,
	};
}

describe("cancel worktree drop failure", () => {
	it("finish_wf(cancelled) keeps awaiting_settlement on a refused drop and cancels cleanly on retry", async () => {
		const h = makeHarness("steward-cancel-drop-failure-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op clean step" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		const injected = injectDropFailure(h.rt, wfId, `worktree ${wfId} is in use or under review`);
		const fin = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
		expect(injected.dropCalls()).toBe(1);
		expect(fin.ok, `a refused cancel drop must not report success: ${fin.message}`).toBe(false);
		expect(fin.results[0]?.ok).toBe(false);
		expect(fin.message).toContain("in use or under review");
		expect(fin.message).not.toContain("Cancelled workflow");
		expect(h.wfOf(wfId)?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
		expect(
			readWorkflowHistory(h.paths).find((r) => r.id === wfId),
			"no cancelled archive may be written while the worktree is uncleaned",
		).toBeUndefined();
		expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
		expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

		// Once the blocker clears, retrying the cancel settles normally.
		injected.restore();
		const retried = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
		expect(retried.ok, retried.message).toBe(true);
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(existsSync(wtPath)).toBe(false);
		expect(h.wfOf(wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
	});

	it("auto-cancel (cancelled step task) keeps awaiting_settlement on a refused drop instead of archiving", async () => {
		const h = makeHarness("steward-auto-cancel-drop-failure-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op clean step" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		const stepTask = h.wfOf(wfId)!.nodes.step!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		const injected = injectDropFailure(h.rt, wfId, `worktree ${wfId} is in use or under review`);
		const cancelled = await h.rt.finishTask("boss", stepTask, { outcome: "cancelled", summary: "step abandoned" });
		expect(cancelled.ok, cancelled.message).toBe(true);
		await waitFor(
			() => h.wfOf(wfId)?.status === "awaiting_settlement",
			10_000,
			"auto-cancelled workflow awaiting_settlement",
		);
		expect(injected.dropCalls(), "the auto-cancel path must have attempted the drop").toBe(1);
		expect(h.wfOf(wfId)?.status, "the auto-cancelled workflow must stay unarchived").toBe("awaiting_settlement");
		expect(
			readWorkflowHistory(h.paths).find((r) => r.id === wfId),
			"no cancelled archive may be written while the worktree is uncleaned",
		).toBeUndefined();
		expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
		expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

		// The kept workflow can still be cancelled once the blocker clears.
		injected.restore();
		const fin = await h.rt.finishWf("boss", { wfId, outcome: "cancelled", summary: "abandon the run" });
		expect(fin.ok, fin.message).toBe(true);
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(existsSync(wtPath)).toBe(false);
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
	});
});
