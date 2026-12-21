import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bob", role: "worker", department: "" },
	]);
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

describe("finish_wf(merge:true) kept worktree scene", () => {
	it("refuses completion when squash keeps the worktree for unmerged history, then succeeds with no-ff", async () => {
		const h = makeHarness("steward-wf-merge-kept-scene-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				writeA: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] },
				writeB: { target: "w2", goal: "Revert a.ts to 1", writeScope: ["a.ts"] },
			},
			edges: ["writeA -> writeB"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// Two-step write pipeline whose net tree diff is zero but whose branch has two unique commits.
		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const taskA = wf()!.nodes.writeA!.taskId!;
		expect(
			h.deliverAs("w1", taskA, "Set a.ts to 2", () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8")).ok,
		).toBe(true);
		await h.waitRunning("w2");
		const taskB = wf()!.nodes.writeB!.taskId!;
		expect(
			h.deliverAs("w2", taskB, "Revert a.ts to 1", () => writeFileSync(join(wtPath, "a.ts"), "export const a = 1;\n", "utf8")).ok,
		).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "net-zero workflow awaiting_settlement");

		// Squash merge creates no commit while the branch still carries 2 unmerged commits: the scene is kept.
		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, `a kept-scene merge must not report success: ${fin.message}`).toBe(false);
		expect(fin.results[0]?.ok).toBe(false);
		expect(fin.message).toContain("still has 2 commits");
		expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
		expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId), "no completed archive may be written").toBeUndefined();
		expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
		expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

		// Retry with --no-ff absorbs the branch history and settles normally.
		const retried = await h.rt.finishWf("boss", { wfId, merge: true, strategy: "no-ff" });
		expect(retried.ok, retried.message).toBe(true);
		expect(retried.results[0]?.merged).toBe(true);
		const hist = readWorkflowHistory(h.paths).find((r) => r.id === wfId);
		expect(hist?.status).toBe("completed");
		expect(hist?.mergedAt).toBeTypeOf("number");
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
	});

	it("still completes a normal squash merge and records mergedAt", async () => {
		const h = makeHarness("steward-wf-merge-normal-squash-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts to 3", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const task = wf()!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", task, "Set a.ts to 3", () => writeFileSync(join(wtPath, "a.ts"), "export const a = 3;\n", "utf8")).ok,
		).toBe(true);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "normal workflow awaiting_settlement");

		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.results[0]?.merged).toBe(true);
		const hist = readWorkflowHistory(h.paths).find((r) => r.id === wfId);
		expect(hist?.status).toBe("completed");
		expect(hist?.mergedAt).toBeTypeOf("number");
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 3;");
	});
});
