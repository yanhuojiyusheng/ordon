/**
 * Regression for Cyrus C3: a crash between committing a workflow step's deliverable and the live shared-worktree
 * checkpoint leaves the shared pipeline worktree HEAD at its old baseline while step1's edited file stays in the
 * working tree. Replaying the identical deliver must still perform the checkpoint commit BEFORE advancing the DAG,
 * otherwise step2 records the stale HEAD as `worktreeStartCommit` and its incremental writeScope check blames step1's
 * file and blocks delivery.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { createWorktree, headCommitOf, listChangedFiles, type WorktreeRecord } from "../../src/workflow/worktree.ts";
import { checkpointSharedWorktreeForStep } from "../../src/workflow/worktree-coordinator.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";
import { seedLedger } from "./_ledger-fixture.ts";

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

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("Timed out waiting for condition");
}

it("replayed deliver checkpoints the shared worktree before advancing, so step2's writeScope excludes step1's file", async () => {
	const dir = initGitRepo("steward-wf-replay-checkpoint-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const gates = new Map<string, () => void>();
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
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done"; text: string }>((resolve) => {
			gates.set(member, () => resolve({ status: "done", text: "ok" }));
		});

	const deliverAs = (memberName: string, taskId: string, summary: string, expectedVersion?: number, keepOpen = false) => {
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
							fields: { summary: string };
						},
					) => { ok: boolean; version?: number; replayed?: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: version,
			fields: { summary },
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
			step1: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
			step2: { target: "w2", goal: "Edit b.ts", writeScope: ["b.ts"] },
		},
		edges: ["step1 -> step2"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	const node = (id: string) => readWorkflowLedger(paths).workflows[wfId]?.nodes[id];

	await waitFor(() => Boolean(node("step1")?.taskId));
	await waitFor(() => gates.has("w1"));
	const step1TaskId = node("step1")!.taskId!;
	const wt = rt.worktreeOf(wfId);
	expect(wt, "the write workflow must own a shared pipeline worktree").toBeTruthy();
	const wtPath = wt!.path;
	const baseline = headCommitOf(wtPath)!;
	expect(baseline).toMatch(/^[a-f0-9]{40}$/);
	writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");

	const realHook = rt.onWorkflowTaskDelivered.bind(rt);
	const hookSpy = vi.spyOn(rt, "onWorkflowTaskDelivered").mockImplementation(() => ({ suppressDefaultReceipt: true }));
	const realSettled = rt.onWorkflowTaskSettled.bind(rt);
	const settledSpy = vi.spyOn(rt, "onWorkflowTaskSettled").mockImplementation(() => {});
	// First delivery commits the deliverable and runs the normal checkpoint, but the workflow hook never fires (crash window).
	const first = deliverAs("w1", step1TaskId, "Step 1 complete", 1, true);
	expect(first.ok, first.text).toBe(true);
	expect(first.version).toBe(1);
	expect(headCommitOf(wtPath)).not.toBe(baseline);
	// Simulate the lost checkpoint: move the shared branch back to the baseline while keeping step1's file modification.
	git(wtPath, ["reset", "--mixed", "HEAD~1"]);
	expect(headCommitOf(wtPath)).toBe(baseline);
	expect(listChangedFiles(wtPath, baseline), "the reset must keep a.ts as a working-tree change").toEqual(["a.ts"]);

	// Replay the identical deliver with the real hook: it must checkpoint BEFORE advancing so step2 starts at the new HEAD.
	hookSpy.mockImplementation((input) => realHook(input));
	settledSpy.mockImplementation((taskId, outcome) => realSettled(taskId, outcome));
	const replay = deliverAs("w1", step1TaskId, "Step 1 complete", 1, true);
	expect(replay.ok, replay.text).toBe(true);
	expect(replay).toMatchObject({ replayed: true, version: 1 });
	const afterReplayHead = headCommitOf(wtPath)!;
	expect(afterReplayHead, "the replayed deliver must recreate the shared-worktree checkpoint commit").not.toBe(baseline);

	await waitFor(() => Boolean(node("step2")?.taskId));
	await waitFor(() => gates.has("w2"));
	const step2TaskId = node("step2")!.taskId!;
	expect(rt.assignedTasks.get(step2TaskId)?.worktreeStartCommit, "step2 must start from the replay checkpoint").toBe(afterReplayHead);
	expect(listChangedFiles(wtPath, afterReplayHead), "step2 starts from a clean baseline").toEqual([]);

	writeFileSync(join(wtPath, "b.ts"), "export const b = 2;\n", "utf8");
	const second = deliverAs("w2", step2TaskId, "Step 2 complete", 1, true);
	expect(second.ok, `step2's deliver must not be refused for step1's a.ts: ${second.text}`).toBe(true);
	expect(second.version).toBe(1);
});

it("recovery of a published workflow step row checkpoints the shared worktree before advancing to step2", async () => {
	const dir = initGitRepo("steward-wf-recovery-checkpoint-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const wfId = "wf-recovery-checkpoint";
	const taskId = "t-wf-step1-recover";
	const sessionId = "sess-wf-recovery-checkpoint";

	const gates = new Map<string, () => void>();
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
		onWarning: () => {},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async (member: string) =>
		await new Promise<{ status: "done"; text: string }>((resolve) => {
			gates.set(member, () => resolve({ status: "done", text: "ok" }));
		});

	const ensured = rt.ensureWorkflowWorktree(wfId, { owner: "boss" });
	expect(ensured.ok, ensured.ok ? "" : ensured.message).toBe(true);
	if (!ensured.ok) return;
	const wtPath = ensured.record.path;
	const baseline = headCommitOf(wtPath)!;
	writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");

	const startedAt = Date.now() - 5_000;
	const reportPath = `${paths.tasks}.wf-recovery-report`;
	writeFileSync(reportPath, "step 1 delivered", "utf8");
	const future = new Date(Date.now() + 2_000);
	utimesSync(reportPath, future, future);
	seedLedger(paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: "Edit a.ts",
			reportedDone: true,
			lastReportText: "step 1 delivered",
			reportPath,
			deliverableVersion: 1,
			deliverablePath: reportPath,
			workflowId: wfId,
			workflowNodeId: "step1",
			workflowNodeKind: "work",
			worktreeId: wfId,
			worktreeStartCommit: baseline,
			createdAt: startedAt - 10_000,
			run: {
				sessionId,
				sender: "boss",
				generation: 1,
				acceptedAt: startedAt,
				started: { at: startedAt },
			},
		},
	]);
	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			worktreeId: wfId,
			contributors: ["w1"],
			entryNodes: ["step1"],
			outputNodes: ["step2"],
			status: "running",
			nodes: {
				step1: {
					id: "step1",
					kind: "agent",
					state: "running",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					taskId,
					goal: "Edit a.ts",
					writeScope: ["a.ts"],
					activations: 1,
					updatedAt: now,
				},
				step2: {
					id: "step2",
					kind: "agent",
					state: "waiting",
					pipe: "summary",
					target: "w2",
					goal: "Edit b.ts",
					writeScope: ["b.ts"],
					activations: 0,
					updatedAt: now,
				},
			},
			nodeOrder: ["step1", "step2"],
			edges: [{ id: "e0", from: "step1", to: "step2", when: "always", back: false }],
			edgeStates: { e0: { token: "none", runs: 0 } },
			edgeSeq: 1,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});

	expect(rt.resumeTasks()).toBe(0);
	const node = (id: string) => readWorkflowLedger(paths).workflows[wfId]?.nodes[id];
	await waitFor(() => Boolean(node("step2")?.taskId));
	await waitFor(() => gates.has("w2"));
	const step2TaskId = node("step2")!.taskId!;
	const afterRecoveryHead = headCommitOf(wtPath)!;
	expect(afterRecoveryHead, "recovery must checkpoint the published step before advancing").not.toBe(baseline);
	expect(rt.assignedTasks.get(step2TaskId)?.worktreeStartCommit).toBe(afterRecoveryHead);
	expect(listChangedFiles(wtPath, afterRecoveryHead)).toEqual([]);

	writeFileSync(join(wtPath, "b.ts"), "export const b = 2;\n", "utf8");
	const sender = rt.reload().members.w2!;
	const second = (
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
				) => { ok: boolean; version?: number; text?: string };
			};
		}
	).delivery.deliverDeliverable(sender, {
		kind: "deliver",
		generation: sender.generation ?? 1,
		taskId: step2TaskId,
		expectedVersion: 1,
		fields: { summary: "Step 2 complete" },
	});
	expect(second.ok, `step2's deliver after recovery must not be refused for step1's a.ts: ${second.text}`).toBe(true);
	expect(second.version).toBe(1);
});

it("checkpointSharedWorktreeForStep reports a failed checkpoint commit through onWarning instead of throwing", () => {
	const dir = initGitRepo("steward-wf-checkpoint-fail-");
	const record = createWorktree({ root: dir, taskId: "wf-fail", teamName: "default", allowDirty: true });
	writeFileSync(join(record.path, "a.ts"), "export const a = 3;\n", "utf8");
	const lockPath = git(record.path, ["rev-parse", "--git-path", "index.lock"]);
	writeFileSync(lockPath, "", "utf8");
	const warnings: string[] = [];
	expect(() =>
		checkpointSharedWorktreeForStep({
			host: {
				worktreeOf: () => record as WorktreeRecord,
				onWarning: (message) => warnings.push(message),
			},
			worktreeId: "wf-fail",
			workflowId: "wf-fail",
			workflowNodeId: "step1",
			workflowNodeKind: "work",
			taskId: "t-fail",
			senderName: "w1",
			readOnly: false,
		}),
	).not.toThrow();
	expect(warnings.join("\n"), "a failed checkpoint must be reported as a workflow warning").toContain(
		"Workflow wf-fail step checkpoint commit failed",
	);
});
