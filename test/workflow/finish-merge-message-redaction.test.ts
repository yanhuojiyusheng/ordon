/**
 * Regression for Rhea R4 (M13 redaction red line): finish_wf(merge: true) custom commit messages
 * (and the worktree snapshot commit that carries them) were passed to git verbatim, persisting
 * credentials in git history. Every commit message must go through `redactCommandSecrets` before
 * reaching git, matching `checkpointWorktreeCommit`.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

const RAW_MESSAGE = "feat: update config Authorization: Bearer tok_live_abcdef123456";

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
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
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

it("redacts the finish_wf(merge:true) squash commit message before writing git history", async () => {
	const h = makeHarness("steward-merge-msg-squash-");
	const created = await h.rt.createWf("boss", {
		nodes: { write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await h.waitRunning("w1");
	const wtPath = h.rt.worktreeOf(wfId)!.path;
	const taskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.write!.taskId!;
	const delivered = h.deliverAs("w1", taskId, "Edited a.ts", () => {
		writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
	});
	expect(delivered.ok, delivered.text).toBe(true);
	await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "awaiting settlement");

	const fin = await h.rt.finishWf("boss", { wfId, merge: true, message: RAW_MESSAGE });
	expect(fin.ok, fin.message).toBe(true);
	const body = git(h.dir, ["log", "-1", "--format=%B"]);
	expect(body, "raw credential must never reach git history").not.toContain("tok_live_abcdef123456");
	expect(body).toBe(redactCommandSecrets(RAW_MESSAGE));
});

it("redacts snapshot and no-ff merge commit messages of finish_wf(merge:true)", async () => {
	const h = makeHarness("steward-merge-msg-noff-");
	const created = await h.rt.createWf("boss", {
		nodes: { write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await h.waitRunning("w1");
	const wtPath = h.rt.worktreeOf(wfId)!.path;
	const taskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.write!.taskId!;
	const delivered = h.deliverAs("w1", taskId, "Edited a.ts", () => {
		writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
	});
	expect(delivered.ok, delivered.text).toBe(true);
	await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "awaiting settlement");

	const fin = await h.rt.finishWf("boss", { wfId, merge: true, strategy: "no-ff", message: RAW_MESSAGE });
	expect(fin.ok, fin.message).toBe(true);
	// Both the worktree snapshot commit and the --no-ff merge commit carry the custom message.
	const bodies = git(h.dir, ["log", "--format=%B"]);
	expect(bodies, "raw credential must never reach git history").not.toContain("tok_live_abcdef123456");
	expect(bodies).toContain(redactCommandSecrets(RAW_MESSAGE));
});
