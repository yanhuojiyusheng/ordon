import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { memberDeliverablesDir, stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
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

function makeHarness(prefix: string) {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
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
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			gates.set(member, resolve);
		});

	const deliverAs = (memberName: string, taskId: string, summary: string) => {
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
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done({ status: "done", text: summary });
			}
		}
		return out;
	};

	return {
		dir,
		paths,
		rt,
		bossMessages,
		deliverAs,
		waitForMemberRunning: (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`),
	};
}

describe("workflow step deliverable write failure", () => {
	it("does not advance the node, routes a failure receipt to boss, and allows a clean v1 retry", async () => {
		const h = makeHarness("steward-wf-deliver-write-fail-");
		const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		const stepTask = wf()!.nodes.step!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");

		// Block the deliverables directory with a regular file so persisting the deliverable deterministically fails.
		const delDir = memberDeliverablesDir(h.paths, "w1", 1);
		rmSync(delDir, { recursive: true, force: true });
		mkdirSync(dirname(delDir), { recursive: true });
		writeFileSync(delDir, "blocked\n", "utf8");

		h.bossMessages.length = 0;
		const failed = h.deliverAs("w1", stepTask, "Attempt 1");
		expect(failed.ok, "a failed deliverable write must be refused to the member").toBe(false);
		expect(failed.text ?? "").toMatch(/could not be persisted/);
		expect(failed.text ?? "").toMatch(/not recorded and the node was not advanced/);

		// The workflow node must NOT advance while the deliverable was never persisted.
		expect(wf()!.status, "the workflow must stay running").toBe("running");
		expect(wf()!.nodes.step!.state, "the step node must not advance to done").toBe("running");
		expect(wf()!.nodes.step!.outputPath).toBeUndefined();

		// The task row must stay retriable: no reportedDone / pending_review lock-out.
		const row = readTaskLedger(h.paths).get(stepTask);
		expect(row, "the workflow step task row must stay open for retry").toBeTruthy();
		expect(row?.reportedDone, "a failed write must not mark the step reportedDone").not.toBe(true);
		expect(row?.state, "a failed write must not lock the step into pending_review").not.toBe("pending_review");

		// Boss receives a failure outcome receipt instead of silence.
		expect(
			h.bossMessages.some(
				(m) =>
					m.includes(stepTask) &&
					(m.includes("could not be persisted") || m.includes("delivery unregistered")),
			),
			`boss must receive the failure outcome: ${JSON.stringify(h.bossMessages)}`,
		).toBe(true);

		// Fix the cause and retry the same v1 deliver cleanly (no reworkResponse required).
		rmSync(delDir, { force: true });
		const retried = h.deliverAs("w1", stepTask, "Attempt 2");
		expect(retried.ok, `clean retry should succeed: ${retried.text}`).toBe(true);
		expect(retried.version, "retry after a failed write must still be v1").toBe(1);
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement after retry");
		expect(wf()!.nodes.step!.state).toBe("done");
		expect(wf()!.nodes.step!.outputPath, "node outputPath must point at the committed deliverable").toBeTruthy();
		expect(existsSync(wf()!.nodes.step!.outputPath!)).toBe(true);
		await waitFor(
			() => !readTaskLedger(h.paths).has(stepTask),
			10_000,
			"step row archived after successful retry",
		);
		expect(readTaskLedger(h.paths).get(stepTask), "the step row must be archived after the successful retry").toBeUndefined();
	});
});
