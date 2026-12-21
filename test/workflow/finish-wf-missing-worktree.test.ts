import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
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

describe("workflow settlement fails closed when the pipeline worktree is missing", () => {
	it("finish_wf(merge:true) refuses to complete and preserves the branch when the worktree directory vanished", async () => {
		const h = makeHarness("steward-wf-missing-wt-merge-");
		const created = await h.rt.createWf("boss", {
			nodes: { write: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		await h.waitRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		const wtPath = wt.path;
		const branch = wt.branch!;
		const taskId = wf()!.nodes.write!.taskId!;
		expect(
			h.deliverAs("w1", taskId, "Edited a.ts", () =>
				writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8"),
			).ok,
		).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement");

		// The pipeline worktree directory disappears while its ledger record and unmerged branch stay behind.
		rmSync(wtPath, { recursive: true, force: true });
		const rootBefore = readFileSync(join(h.dir, "a.ts"), "utf8");

		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, `merge on a missing worktree must fail closed: ${fin.message}`).toBe(false);
		expect(fin.results[0]?.ok).toBe(false);
		expect(fin.message).toMatch(/worktree/i);
		expect(fin.message).toMatch(/missing|gone|directory/i);
		expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
		expect(
			readWorkflowHistory(h.paths).find((r) => r.id === wfId),
			"no completed archive may be written",
		).toBeUndefined();
		expect(readFileSync(join(h.dir, "a.ts"), "utf8"), "the repository root keeps its original content").toBe(rootBefore);
		expect(git(h.dir, ["rev-parse", "--verify", `refs/heads/${branch}`]), "the unmerged branch must be preserved").toBeTruthy();
	});

	it("settleQuiescence does not auto-complete a pipeline whose worktree directory vanished before settlement", async () => {
		const h = makeHarness("steward-wf-missing-wt-quiesce-");
		const created = await h.rt.createWf("boss", {
			nodes: { write: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const taskId = wf()!.nodes.write!.taskId!;
		expect(
			h.deliverAs("w1", taskId, "Edited a.ts", () => {
				writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
				rmSync(wtPath, { recursive: true, force: true });
			}).ok,
		).toBe(true);

		// Pre-fix this auto-completes and archives immediately; fail-closed keeps it awaiting_settlement.
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "missing-worktree workflow kept awaiting settlement");
		expect(wf()?.status).toBe("awaiting_settlement");
		expect(
			readWorkflowHistory(h.paths).find((r) => r.id === wfId),
			"no automatic completed archive may be written",
		).toBeUndefined();
	});

	it("finish_wf(merge:true) still completes after a successful merge cleaned up the worktree before the ledger updated", async () => {
		const h = makeHarness("steward-wf-missing-wt-recover-");
		const created = await h.rt.createWf("boss", {
			nodes: { write: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const taskId = wf()!.nodes.write!.taskId!;
		expect(
			h.deliverAs("w1", taskId, "Edited a.ts", () =>
				writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8"),
			).ok,
		).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement");

		// Simulate a crash/lock-timeout window after the merge landed and cleaned up the worktree record, but before
		// the ledger row moved off awaiting_settlement.
		const mergedEarly = await h.rt.settleWorktree(wfId, "merge");
		expect(mergedEarly.ok, mergedEarly.message).toBe(true);
		expect(h.rt.worktreeOf(wfId), "successful merge must remove the worktree record").toBeUndefined();
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toBe("export const a = 2;\n");

		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, `retry after a cleaned-up merge must complete: ${fin.message}`).toBe(true);
		expect(fin.results[0]?.ok).toBe(true);
		expect(
			readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status,
			"the recovered workflow must be archived as completed",
		).toBe("completed");
	});
});
