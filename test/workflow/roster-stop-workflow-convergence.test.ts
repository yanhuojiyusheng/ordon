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

/**
 * Stopping or firing a member must converge the workflow whose step task was deleted from the ledger:
 * the node becomes cancelled, the workflow settles/archives as cancelled (dropping its pipeline worktree),
 * and `finish_wf` no longer rejects it as still running.
 */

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

function makeHarness(
	prefix: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
) {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: "" })));
	saveTeam(paths, team);

	const bossReceipts: string[] = [];
	const running = new Set<string>();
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
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		running.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			const settle = (outcome: { status: "done" | "failed"; text: string }) => {
				running.delete(member);
				resolve(outcome);
			};
			const onAbort = () => settle({ status: "failed", text: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};
	const waitForMemberRunning = (member: string) => waitFor(() => running.has(member), 10_000, `member ${member} running`);
	return { dir, paths, rt, bossReceipts, waitForMemberRunning };
}

describe("workflow convergence when a member is stopped or fired mid-step", () => {
	it("stopWork on a running read-only workflow step cancels and archives the workflow instead of leaving it running", async () => {
		const h = makeHarness("steward-wf-stopwork-", [{ name: "r1", codename: "Chen", role: "reviewer" }]);
		const created = await h.rt.createWf("boss", { target: "r1", goal: "Audit a.ts" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("r1");
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.state).toBe("running");

		const stopped = await h.rt.stopWork("r1");
		expect(stopped.ok, stopped.message).toBe(true);

		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfId], 10_000, "stopped workflow archived");
		const hist = readWorkflowHistory(h.paths).find((record) => record.id === wfId);
		expect(hist?.status, "the workflow must be archived as cancelled").toBe("cancelled");
		expect(hist?.reason).toMatch(/Cancelled: task .* was cancelled/i);
		await waitFor(
			() => h.bossReceipts.some((receipt) => receipt.includes(`[WF CANCELLED] ${wfId}`)),
			5_000,
			"the owner must receive the cancelled workflow card",
		);

		const finish = await h.rt.finishWf("boss", { wfId, outcome: "done" });
		expect(finish.message, "finish_wf must not reject the workflow as still running").not.toMatch(/still running/i);
	});

	it("fire on a running write workflow step cancels the workflow, drops its worktree and archives cancelled", async () => {
		const h = makeHarness("steward-wf-fire-", [{ name: "w1", codename: "Ada", role: "worker" }]);
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(wt, "the write workflow must hold a pipeline worktree").toBeTruthy();
		const wtPath = wt.path;
		const branch = wt.branch;
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.state).toBe("running");

		const fired = await h.rt.fire(["w1"]);
		expect(fired.ok, fired.message).toBe(true);

		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfId], 10_000, "fired workflow archived cancelled");
		const hist = readWorkflowHistory(h.paths).find((record) => record.id === wfId);
		expect(hist?.status, "the workflow must be archived as cancelled").toBe("cancelled");
		expect(hist?.reason).toMatch(/Cancelled: task .* was cancelled/i);
		expect(h.rt.worktreeOf(wfId), "the workflow worktree record must be dropped").toBeUndefined();
		expect(existsSync(wtPath), "the workflow worktree directory must be removed").toBe(false);
		expect(git(h.dir, ["branch", "--list", branch]), "the workflow worktree branch must be removed").toBe("");
		await waitFor(
			() => h.bossReceipts.some((receipt) => receipt.includes(`[WF CANCELLED] ${wfId}`)),
			5_000,
			"the owner must receive the cancelled workflow card",
		);
		expect(
			h.bossReceipts.some((receipt) => receipt.includes(`[WF COMPLETED] ${wfId}`) || receipt.includes(`[WF DONE] ${wfId}`)),
			"a cancelled workflow must not emit completion cards",
		).toBe(false);

		const finish = await h.rt.finishWf("boss", { wfId, outcome: "done" });
		expect(finish.message, "finish_wf must not reject the workflow as still running").not.toMatch(/still running/i);
	});
});
