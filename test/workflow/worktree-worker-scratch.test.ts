import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { ROLE_TOOLS, type MemberRpcReply, type RackEvent } from "../../src/rack/rack-protocol.ts";
import {
	checkWorktreeToolCall,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_DELIVERED_FROZEN_BLOCK_REASON,
	WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createMemberWorktreeTool } from "../../src/tools/member/worktree.ts";
import { findOutOfScopePaths } from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { DeliveryController } from "../../src/workflow/runtime-delivery.ts";
import { TaskController } from "../../src/workflow/runtime-tasks.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, TOOL_CTX, trackRuntime } from "./_worktree-fixture.ts";

type RuntimeInternals = {
	delivery: DeliveryController;
	tasks: TaskController;
};

function internals(rt: StewardRuntime): RuntimeInternals {
	return rt as unknown as RuntimeInternals;
}

function callWorktreeRpc(
	rt: StewardRuntime,
	member: string,
	event: Omit<Extract<RackEvent, { kind: "worktree" }>, "kind" | "requestId" | "generation"> & { generation?: number },
): Promise<MemberRpcReply> {
	const generation = event.generation ?? 1;
	return internals(rt).delivery.handleMemberRpc(
		{ name: member, generation },
		{
			kind: "worktree",
			requestId: `req-${Math.random().toString(36).slice(2, 8)}`,
			generation,
			action: event.action,
			...(event.taskId ? { taskId: event.taskId } : {}),
			...(event.message !== undefined ? { message: event.message } : {}),
			...(event.files !== undefined ? { files: event.files } : {}),
			...(event.tag ? { tag: event.tag } : {}),
			...(event.from ? { from: event.from } : {}),
			...(event.keepWorktree ? { keepWorktree: true } : {}),
			...(event.commit ? { commit: event.commit } : {}),
		},
	);
}

function seedActiveTask(
	rt: StewardRuntime,
	input: {
		taskId: string;
		target: string;
		assigner?: string;
		state?: "active" | "pending_review";
		readOnly?: boolean;
		reportedDone?: boolean;
		worktreeId?: string;
		workflowId?: string;
		writeScope?: string[];
	},
) {
	internals(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
		tasks.set(input.taskId, {
			taskId: input.taskId,
			target: input.target,
			assigner: input.assigner ?? "boss",
			assignerLabel: input.assigner ?? "boss",
			text: `Goal: ${input.taskId}`,
			state: input.state ?? "active",
			reportPath: reportFile(rt.paths, input.taskId),
			...(input.readOnly ? { readOnly: true } : {}),
			...(input.reportedDone ? { reportedDone: true } : {}),
			...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
			...(input.workflowId ? { workflowId: input.workflowId } : {}),
			...(input.writeScope ? { brief: { writeScope: input.writeScope } } : {}),
			createdAt: Date.now(),
		});
		markDirty();
	});
}

describe("worker experimental scratch worktrees", () => {
	it("exposes constrained list/show/create/drop schema to workers while withholding worktree from read-only roles", async () => {
		expect(ROLE_TOOLS.worker).toContain("worktree");
		expect(ROLE_TOOLS.reviewer).not.toContain("worktree");
		expect(ROLE_TOOLS.explorer).not.toContain("worktree");

		const emitted: RackEvent[] = [];
		const workerTool = createMemberWorktreeTool(1, "worker", (ev) => {
			emitted.push(ev);
			return true;
		});
		const schema = JSON.stringify(workerTool.parameters);
		for (const allowed of ["list", "show", "create", "commit", "drop"]) {
			expect(schema).toContain(`"${allowed}"`);
		}
		for (const forbidden of ["init", "merge", "sync", "prune"]) {
			expect(schema).not.toContain(`"${forbidden}"`);
		}

		const missingDropId = await workerTool.execute("w-drop", { action: "drop" }, undefined, undefined, TOOL_CTX);
		expect(missingDropId.isError).toBe(true);

		const createdCall = await workerTool.execute(
			"w-create",
			{ action: "create", tag: "alt-try", from: "HEAD" },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(createdCall.isError).toBeFalsy();
		const createEv = emitted.find((ev) => ev.kind === "worktree" && ev.action === "create");
		expect(createEv).toMatchObject({ kind: "worktree", action: "create", tag: "alt-try", from: "HEAD" });
	});

	it("places worker scratch worktrees strictly under members/<ownDir>/worktrees/, allows worker drop on scratch only, and blocks worker drop on task worktrees", async () => {
		const repo = freshRepo("worker-scratch-basic");
		const paths = stewardPaths(repo);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Ben", role: "worker", department: "eng" },
			{ name: "r1", codename: "Ria", role: "reviewer", department: "eng" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: repo, deliverToBoss: () => {} });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};

		// Read-only reviewer is refused even on direct forged RPC.
		const revAttempt = await callWorktreeRpc(rt, "r1", { action: "list" });
		expect(revAttempt.ok).toBe(false);
		expect(revAttempt.text).toContain("read-only");

		// Worker with no active task cannot create a scratch worktree.
		const noTaskCreate = await callWorktreeRpc(rt, "w1", { action: "create", tag: "exp" });
		expect(noTaskCreate.ok).toBe(false);
		expect(noTaskCreate.text).toContain("active write task");

		// Seed an active write task + its superior-owned task worktree for w1.
		const w1 = loadTeam(paths).members.w1!;
		const taskId = "t-main-work";
		seedActiveTask(rt, { taskId, target: "w1" });
		const taskWt = wt.createWorktree({
			root: repo,
			taskId,
			owner: "w1",
			ownerGeneration: 1,
			ownerSessionFile: w1.sessionFile,
			department: "eng",
			assigner: "boss",
			kind: "task",
		});

		// Worker creates an experimental scratch worktree (auto-binds single active write task).
		const created1 = await callWorktreeRpc(rt, "w1", { action: "create", tag: "alt-fix" });
		expect(created1.ok, created1.text).toBe(true);
		const scratchId1 = created1.details?.taskId as string;
		const scratchPath1 = created1.details?.path as string;
		const scratchBranch1 = created1.details?.branch as string;
		expect(scratchId1).toBe("scratch-t-main-work-alt-fix");
		expect(scratchBranch1).toBe("steward/scratch-t-main-work-alt-fix");
		expect(dirname(scratchPath1)).toBe(join(dirname(w1.sessionFile), "worktrees"));
		expect(existsSync(join(scratchPath1, ".git"))).toBe(true);

		// Per-task cap (2): second succeeds, third is refused.
		const created2 = await callWorktreeRpc(rt, "w1", { action: "create" });
		expect(created2.ok, created2.text).toBe(true);
		const scratchId2 = created2.details?.taskId as string;
		expect(scratchId2).toBe("scratch-t-main-work-exp1");

		const created3 = await callWorktreeRpc(rt, "w1", { action: "create", tag: "third" });
		expect(created3.ok).toBe(false);
		expect(created3.text).toContain("per-task limit of 2");

		// Worker list & show only expose own worktrees.
		const w1List = await callWorktreeRpc(rt, "w1", { action: "list" });
		expect(w1List.ok).toBe(true);
		expect(w1List.text).toContain(taskId);
		expect(w1List.text).toContain(scratchId1);
		expect(w1List.text).toContain("[experimental scratch for t-main-work]");

		const w2Show = await callWorktreeRpc(rt, "w2", { action: "show", taskId: scratchId1 });
		expect(w2Show.ok).toBe(false);
		expect(w2Show.text).toContain("does not belong to you");

		// Worker CANNOT drop the superior-owned task worktree!
		const dropTaskAttempt = await callWorktreeRpc(rt, "w1", { action: "drop", taskId });
		expect(dropTaskAttempt.ok).toBe(false);
		expect(dropTaskAttempt.text).toContain("task worktree");
		expect(existsSync(taskWt.path)).toBe(true);

		// Another worker CANNOT drop w1's scratch worktree!
		const foreignDropAttempt = await callWorktreeRpc(rt, "w2", { action: "drop", taskId: scratchId1 });
		expect(foreignDropAttempt.ok).toBe(false);
		expect(foreignDropAttempt.text).toContain("belongs to another member");
		expect(existsSync(scratchPath1)).toBe(true);

		// Make scratch1 dirty + committed; worker STILL retains self-drop authority on own experimental scratch.
		writeFileSync(join(scratchPath1, "experiment.txt"), "trial\n", "utf8");
		wt.git(scratchPath1, ["add", "experiment.txt"]);
		wt.git(scratchPath1, ["commit", "-q", "-m", "experiment"]);
		const dropOwnScratch = await callWorktreeRpc(rt, "w1", { action: "drop", taskId: scratchId1 });
		expect(dropOwnScratch.ok, dropOwnScratch.text).toBe(true);
		expect(existsSync(scratchPath1)).toBe(false);
		expect(wt.git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${scratchBranch1}`]).ok).toBe(false);

		// Worker cannot invoke manager-only actions (`merge`, `init`, `sync`, `prune`).
		for (const forbidden of ["init", "merge", "sync", "prune"] as const) {
			const res = await callWorktreeRpc(rt, "w1", { action: forbidden, taskId });
			expect(res.ok, `${forbidden} must be refused for worker`).toBe(false);
		}

		// Direct merge of a scratch worktree is refused even by boss.
		const bossMergeScratch = await rt.settleWorktree(scratchId2, "merge");
		expect(bossMergeScratch.ok).toBe(false);
		expect(bossMergeScratch.message).toContain("experimental scratch worktree");

		// Superior (boss) retains unconditional drop authority on dirty scratch worktrees without needing force.
		const scratchPath2 = created2.details?.path as string;
		writeFileSync(join(scratchPath2, "uncommitted.txt"), "dirty\n", "utf8");
		const bossDropScratch = await rt.settleWorktree(scratchId2, "drop");
		expect(bossDropScratch.ok, bossDropScratch.message).toBe(true);
		expect(existsSync(scratchPath2)).toBe(false);
	});

	it("refuses scratch creation for readOnly or pending_review tasks and auto-reclaims scratches on merge, finish_task, fire, and prune", async () => {
		const repo = freshRepo("worker-scratch-reclaim");
		const paths = stewardPaths(repo);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Ben", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: repo, deliverToBoss: () => {} });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.setMemberDir = async () => {};

		// 1) readOnly and delivered/pending_review tasks cannot create scratch worktrees.
		seedActiveTask(rt, { taskId: "t-ro", target: "w1", readOnly: true });
		expect((await callWorktreeRpc(rt, "w1", { action: "create", taskId: "t-ro" })).ok).toBe(false);

		seedActiveTask(rt, { taskId: "t-frozen", target: "w1", state: "pending_review", reportedDone: true });
		expect((await callWorktreeRpc(rt, "w1", { action: "create", taskId: "t-frozen" })).ok).toBe(false);

		// 2) Task merge automatically reclaims leftover dirty scratch worktrees (and scratch never blocks task merge!).
		const w1 = loadTeam(paths).members.w1!;
		seedActiveTask(rt, { taskId: "t-merge", target: "w1" });
		const mergeTaskWt = wt.createWorktree({
			root: repo,
			taskId: "t-merge",
			owner: "w1",
			ownerGeneration: 1,
			ownerSessionFile: w1.sessionFile,
			assigner: "boss",
			kind: "task",
		});
		const mergeScratch = await callWorktreeRpc(rt, "w1", { action: "create", taskId: "t-merge", tag: "bench" });
		expect(mergeScratch.ok, mergeScratch.text).toBe(true);
		const mergeScratchPath = mergeScratch.details?.path as string;
		const mergeScratchBranch = mergeScratch.details?.branch as string;
		writeFileSync(join(mergeScratchPath, "exp.txt"), "throwaway\n", "utf8");

		writeFileSync(join(mergeTaskWt.path, "real-change.txt"), "real\n", "utf8");
		// Close ledger entry first so merge does not see in-flight claim, then merge task worktree.
		internals(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.delete("t-merge");
			markDirty();
		});
		const merged = await rt.settleWorktree("t-merge", "merge");
		expect(merged.ok, merged.message).toBe(true);
		expect(existsSync(mergeScratchPath), "leftover scratch must be auto-reclaimed on task merge").toBe(false);
		expect(wt.git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${mergeScratchBranch}`]).ok).toBe(false);

		// 3) finish_task (even for non-isolated single-writer tasks) auto-reclaims leftover scratch worktrees.
		seedActiveTask(rt, { taskId: "t-finish", target: "w1" });
		const finishScratch = await callWorktreeRpc(rt, "w1", { action: "create", taskId: "t-finish", tag: "spike" });
		expect(finishScratch.ok, finishScratch.text).toBe(true);
		const finishScratchPath = finishScratch.details?.path as string;
		const finishScratchBranch = finishScratch.details?.branch as string;
		writeFileSync(join(finishScratchPath, "spike.txt"), "dirty\n", "utf8");

		const finished = await rt.finishTask("boss", "t-finish", { outcome: "done" });
		expect(finished.ok, finished.message).toBe(true);
		expect(existsSync(finishScratchPath), "scratch must be auto-reclaimed on finish_task").toBe(false);
		expect(wt.git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${finishScratchBranch}`]).ok).toBe(false);

		// 4) pruneWorktrees keeps scratch for active tasks and unconditionally reclaims dirty scratch for closed/missing tasks.
		seedActiveTask(rt, { taskId: "t-live", target: "w2" });
		const liveScratch = await callWorktreeRpc(rt, "w2", { action: "create", taskId: "t-live", tag: "live" });
		expect(liveScratch.ok, liveScratch.text).toBe(true);
		const liveScratchId = liveScratch.details?.taskId as string;
		const liveScratchPath = liveScratch.details?.path as string;
		writeFileSync(join(liveScratchPath, "wip.txt"), "wip\n", "utf8");

		const pruneWhileActive = rt.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruneWhileActive.kept.some((entry) => entry.taskId === liveScratchId)).toBe(true);
		expect(existsSync(liveScratchPath)).toBe(true);

		// Remove the parent task from ledger (simulating crashed/cancelled closure) -> prune reclaims dirty scratch unconditionally.
		internals(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.delete("t-live");
			markDirty();
		});
		const pruneAfterClose = rt.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruneAfterClose.prunedIds).toContain(liveScratchId);
		expect(existsSync(liveScratchPath)).toBe(false);

		// 5) fire automatically reclaims any remaining scratch worktrees owned by the departing member.
		seedActiveTask(rt, { taskId: "t-fire", target: "w2" });
		const fireScratch = await callWorktreeRpc(rt, "w2", { action: "create", taskId: "t-fire", tag: "leave" });
		expect(fireScratch.ok, fireScratch.text).toBe(true);
		const fireScratchPath = fireScratch.details?.path as string;
		const fired = await rt.fire(["w2"]);
		expect(fired.ok, fired.message).toBe(true);
		expect(existsSync(fireScratchPath), "scratch must be reclaimed when its owner is fired").toBe(false);
	});

	it("worktree-guard allows editing own tool-created scratch worktree while blocking fake dirs, sibling scratches, node_modules, frozen tasks, and raw git worktree in bash", () => {
		const repo = freshRepo("worker-scratch-guard");
		const paths = stewardPaths(repo);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Ben", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);
		const reloaded = loadTeam(paths);
		const w1 = reloaded.members.w1!;
		const w2 = reloaded.members.w2!;

		const ownTaskWt = wt.createWorktree({
			root: repo,
			taskId: "t-1",
			owner: "w1",
			ownerGeneration: 1,
			ownerSessionFile: w1.sessionFile,
			department: "eng",
			kind: "task",
		});
		const ownOtherTaskWt = wt.createWorktree({
			root: repo,
			taskId: "t-2",
			owner: "w1",
			ownerGeneration: 1,
			ownerSessionFile: w1.sessionFile,
			department: "eng",
			kind: "task",
		});
		const ownScratchWt = wt.createWorktree({
			root: repo,
			taskId: "scratch-t-1-exp1",
			owner: "w1",
			ownerGeneration: 1,
			ownerSessionFile: w1.sessionFile,
			department: "eng",
			kind: "scratch",
			ownerTaskId: "t-1",
			allowDirty: true,
		});
		const otherScratchWt = wt.createWorktree({
			root: repo,
			taskId: "scratch-t-9-exp1",
			owner: "w2",
			ownerGeneration: 1,
			ownerSessionFile: w2.sessionFile,
			department: "eng",
			kind: "scratch",
			ownerTaskId: "t-9",
			allowDirty: true,
		});
		// A plain directory named scratch-fake (not created via tool / no `.git` file) must NOT be writable.
		const fakeScratchDir = join(dirname(ownTaskWt.path), "scratch-fake");
		mkdirSync(fakeScratchDir, { recursive: true });

		// 1) Own real scratch worktree is writable (write/edit + bash git -C) from the worker's task worktree.
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(ownScratchWt.path, "probe.ts"), content: "export {};\n" } },
				ownTaskWt.path,
				{ isolated: true, repoRoot: repo, role: "worker" },
			),
		).toBeUndefined();
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `git -C "${ownScratchWt.path}" commit --allow-empty -m exp` } },
				ownTaskWt.path,
				{ isolated: true, repoRoot: repo, role: "worker" },
			),
		).toBeUndefined();

		// 2) Fake scratch dir without `.git`, own OTHER task worktree, and sibling member's scratch are ALL hard-blocked.
		for (const forbiddenPath of [
			join(fakeScratchDir, "x.ts"),
			join(ownOtherTaskWt.path, "x.ts"),
			join(otherScratchWt.path, "x.ts"),
		]) {
			expect(
				checkWorktreeToolCall(
					{ toolName: "write", input: { path: forbiddenPath, content: "nope" } },
					ownTaskWt.path,
					{ isolated: true, repoRoot: repo, role: "worker" },
				),
				`write must be blocked for ${forbiddenPath}`,
			).toEqual({ block: true, reason: WORKTREE_OUTSIDE_WRITE_BLOCK_REASON });
		}

		// 3) node_modules inside own scratch worktree is still hard-blocked.
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(ownScratchWt.path, "node_modules", "pkg", "index.js"), content: "bad" } },
				ownTaskWt.path,
				{ isolated: true, repoRoot: repo, role: "worker" },
			),
		).toEqual({ block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON });

		// 4) Once deliveredFrozen, writes to own scratch worktree are also blocked.
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(ownScratchWt.path, "after-deliver.ts"), content: "nope" } },
				ownTaskWt.path,
				{ isolated: true, repoRoot: repo, role: "worker", deliveredFrozen: true },
			),
		).toEqual({ block: true, reason: WORKTREE_DELIVERED_FROZEN_BLOCK_REASON });

		// 5) Raw mutating `git worktree` in bash is hard-blocked in BOTH isolated and non-isolated single-writer sessions.
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `git worktree add "${fakeScratchDir}" -b random-branch` } },
				ownTaskWt.path,
				{ isolated: true, repoRoot: repo, role: "worker" },
			),
		).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `git worktree add /tmp/stray -b random-branch` } },
				repo,
				{ isolated: false, repoRoot: repo, role: "worker" },
			),
		).toEqual({ block: true, reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON });
		// Read-only `git worktree list` and external standalone `/tmp` test repos remain allowed.
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: "git worktree list" } },
				repo,
				{ isolated: false, repoRoot: repo, role: "worker" },
			),
		).toBeUndefined();
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: "git -C /tmp/external-fixture-repo worktree add /tmp/external-wt -b test" } },
				repo,
				{ isolated: false, repoRoot: repo, role: "worker" },
			),
		).toBeUndefined();
	});

	it("host-proxied worktree({ action: 'commit' }) supports worker partial atomic commits with writeScope/freeze/redaction enforcement, manager dept commits, and linear finish_wf replay", async () => {
		const repo = freshRepo("wt-commit-linear");
		const paths = stewardPaths(repo);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lead", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossDeliveries: string[] = [];
		const rt = new StewardRuntime({
			cwd: repo,
			deliverToBoss: (msg) => {
				bossDeliveries.push(msg);
			},
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		const gitIn = (dir: string, ...args: string[]) =>
			execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

		// 1) Worker tool schema validation for commit
		const workerTool = createMemberWorktreeTool(1, "worker", () => true);
		const missingMsg = await workerTool.execute("c-no-msg", { action: "commit" }, undefined, undefined, TOOL_CTX);
		expect(missingMsg.isError).toBe(true);

		// 2) Worker commits two atomic commits in a workflow worktree with writeScope + M13 redaction + zero boss wakeups
		const w2 = loadTeam(paths).members.w2!;
		const wfWt = wt.createWorktree({
			root: repo,
			taskId: "wf-atomic-1",
			owner: "w2",
			ownerGeneration: 1,
			ownerSessionFile: w2.sessionFile,
			department: "",
			assigner: "boss",
			kind: "task",
		});
		seedActiveTask(rt, {
			taskId: "t-atomic-1",
			target: "w2",
			worktreeId: "wf-atomic-1",
			workflowId: "wf-atomic-1",
			writeScope: ["a.ts", "b.ts"],
		});
		writeFileSync(join(wfWt.path, "a.ts"), "export const a = 1;\n");
		writeFileSync(join(wfWt.path, "b.ts"), "export const b = 2;\n");
		writeFileSync(join(wfWt.path, "outside.ts"), "export const o = 3;\n");

		// Out-of-scope explicit file is refused
		const outScopeExplicit = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "feat: bad outside file",
			files: ["outside.ts"],
		});
		expect(outScopeExplicit.ok).toBe(false);
		expect(outScopeExplicit.text).toContain("writeScope");

		// Omitted files also refuses while an out-of-scope dirty file exists
		const outScopeAll = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "feat: all dirty",
		});
		expect(outScopeAll.ok).toBe(false);
		expect(outScopeAll.text).toContain("writeScope");

		// Commit ONLY a.ts first (secret token in message must be M13-redacted)
		const commit1 = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "fix(a): first atomic fix token=ghp_1234567890abcdefghijklmnop",
			files: ["a.ts"],
		});
		expect(commit1.ok, commit1.text).toBe(true);
		expect(commit1.text).toContain("a.ts");
		expect(commit1.text).toContain("Remaining uncommitted project files");
		const log1 = gitIn(wfWt.path, "log", "-1", "--pretty=%s");
		expect(log1).toContain("fix(a): first atomic fix");
		expect(log1).not.toContain("ghp_1234567890");
		expect(log1).toContain("[REDACTED]");

		// Commit b.ts as second atomic commit
		const commit2 = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "fix(b): second atomic fix",
			files: ["b.ts"],
		});
		expect(commit2.ok, commit2.text).toBe(true);

		// Path traversal & internal state paths are refused
		const escapeRes = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "bad escape",
			files: ["../escape.ts"],
		});
		expect(escapeRes.ok).toBe(false);
		const stateRes = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "bad state",
			files: [".pi/steward/config.json"],
		});
		expect(stateRes.ok).toBe(false);

		// Remove outside.ts so working tree is clean, then verify zero boss deliveries occurred during worker commits
		execFileSync("rm", ["-f", join(wfWt.path, "outside.ts")]);
		expect(bossDeliveries).toHaveLength(0);

		// Frozen task after deliver refuses commits
		seedActiveTask(rt, {
			taskId: "t-atomic-1",
			target: "w2",
			state: "pending_review",
			reportedDone: true,
			worktreeId: "wf-atomic-1",
			workflowId: "wf-atomic-1",
		});
		writeFileSync(join(wfWt.path, "a.ts"), "export const a = 99;\n");
		const frozenRes = await callWorktreeRpc(rt, "w2", {
			action: "commit",
			message: "after deliver",
			files: ["a.ts"],
		});
		expect(frozenRes.ok).toBe(false);
		expect(frozenRes.text).toContain("frozen");
		gitIn(wfWt.path, "checkout", "--", "a.ts");

		// 3) Linear merge of wf-atomic-1 onto root replays both atomic commits linearly with 0 merge commits and cleans up
		const baseHead = gitIn(repo, "rev-parse", "HEAD");
		const linearRes = rt.mergeWorktree("wf-atomic-1", { strategy: "linear" });
		expect(linearRes.ok, linearRes.message).toBe(true);
		const subjects = gitIn(repo, "log", "--reverse", "--pretty=%s", `${baseHead}..HEAD`).split("\n");
		expect(subjects).toHaveLength(2);
		expect(subjects[0]).toContain("fix(a): first atomic fix");
		expect(subjects[1]).toBe("fix(b): second atomic fix");
		const mergeParents = gitIn(repo, "rev-list", "--merges", `${baseHead}..HEAD`);
		expect(mergeParents).toBe("");
		expect(existsSync(wfWt.path)).toBe(false);

		// 4) Linear merge conflict on 2nd commit rolls back atomically to pre-merge HEAD (no half-applied commits!)
		const wfConflict = wt.createWorktree({
			root: repo,
			taskId: "wf-linear-conflict",
			owner: "w2",
			ownerGeneration: 1,
			ownerSessionFile: w2.sessionFile,
			department: "",
			assigner: "boss",
			kind: "task",
		});
		seedActiveTask(rt, {
			taskId: "t-conflict",
			target: "w2",
			worktreeId: "wf-linear-conflict",
			workflowId: "wf-linear-conflict",
		});
		writeFileSync(join(wfConflict.path, "clean.ts"), "export const clean = 1;\n");
		expect((await callWorktreeRpc(rt, "w2", { action: "commit", message: "feat: clean commit 1", files: ["clean.ts"] })).ok).toBe(true);
		writeFileSync(join(wfConflict.path, "a.ts"), "export const a = 'branch-conflict';\n");
		expect((await callWorktreeRpc(rt, "w2", { action: "commit", message: "fix: conflicting commit 2", files: ["a.ts"] })).ok).toBe(true);
		// Mutate a.ts on root so commit 2 conflicts after commit 1 succeeds
		writeFileSync(join(repo, "a.ts"), "export const a = 'root-conflict';\n");
		gitIn(repo, "add", "a.ts");
		gitIn(repo, "commit", "-m", "root diverges a.ts");
		const preConflictHead = gitIn(repo, "rev-parse", "HEAD");
		const conflictMerge = rt.mergeWorktree("wf-linear-conflict", { strategy: "linear" });
		expect(conflictMerge.ok).toBe(false);
		expect(conflictMerge.conflictAborted).toBe(true);
		expect(gitIn(repo, "rev-parse", "HEAD")).toBe(preConflictHead);
		expect(wt.dirtyProjectFiles(repo).files).toEqual([]);
		expect(existsSync(wfConflict.path)).toBe(true);

		// 5) Manager commits cleanly on its own standing department worktree via worktree({ action: "commit" })
		const ensured = rt.ensureDepartmentWorktree("eng", { owner: "m1" });
		expect(ensured.ok).toBe(true);
		if (!ensured.ok) return;
		writeFileSync(join(ensured.record.path, "dept-note.ts"), "export const dept = 'eng';\n");
		const mgrCommit = await callWorktreeRpc(rt, "m1", {
			action: "commit",
			message: "feat(eng): commit directly on department branch",
		});
		expect(mgrCommit.ok, mgrCommit.text).toBe(true);
		expect(gitIn(ensured.record.path, "log", "-1", "--pretty=%s")).toBe("feat(eng): commit directly on department branch");
		expect(wt.dirtyProjectFiles(ensured.record.path).files).toEqual([]);
	});

	it("worktree commit: writeScope validation sees the complete actual file list (untracked dirs expanded, merge completion untruncated) and explicit files stay literal", () => {
		const repo = freshRepo("wt-commit-scope-parity");
		const gitIn = (dir: string, ...args: string[]) =>
			execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		const paths = stewardPaths(repo);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const worker = loadTeam(paths).members.w1!;

		// Seed tracked files for the merge-completion case (>10 dirty files).
		mkdirSync(join(repo, "src"), { recursive: true });
		for (let i = 1; i <= 10; i += 1) {
			writeFileSync(join(repo, "src", `a${String(i).padStart(2, "0")}.ts`), `export const a${i} = 1;\n`);
		}
		writeFileSync(join(repo, "conflict.ts"), "export const c = 'base';\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-m", "seed tracked files");

		const wfWt = wt.createWorktree({
			root: repo,
			taskId: "wf-scope-parity",
			owner: "w1",
			ownerGeneration: 1,
			ownerSessionFile: worker.sessionFile,
			department: "",
			assigner: "boss",
			kind: "task",
		});
		const validate = (scope: string[], seen: string[][]) => (files: readonly string[]) => {
			seen.push([...files]);
			const bad = findOutOfScopePaths(files, scope);
			return bad.length > 0 ? `Write blocked: ${bad.join(", ")} is outside this task's declared writeScope (${scope.join(", ")})` : undefined;
		};

		// 1) An untracked directory is expanded to its real files before validation (no collapsed "newdir/" false rejection)
		mkdirSync(join(wfWt.path, "newdir"), { recursive: true });
		writeFileSync(join(wfWt.path, "newdir", "a.ts"), "export const a = 1;\n");
		const untrackedSeen: string[][] = [];
		const untracked = wt.commitWorktreeChanges(wfWt.path, "feat: untracked dir file", {
			validateFiles: validate(["newdir/*.ts"], untrackedSeen),
		});
		expect(untracked.ok, untracked.ok ? "" : untracked.reason).toBe(true);
		expect(untrackedSeen, "validation must receive expanded file paths, not the collapsed directory").toEqual([["newdir/a.ts"]]);
		expect(untracked.ok ? untracked.filesCommitted : []).toEqual(["newdir/a.ts"]);

		// 2) Explicit files are literal paths: a glob never expands past the validated set
		mkdirSync(join(wfWt.path, "pkg", "sub"), { recursive: true });
		writeFileSync(join(wfWt.path, "pkg", "top.ts"), "export const top = 1;\n");
		writeFileSync(join(wfWt.path, "pkg", "sub", "deep.ts"), "export const deep = 1;\n");
		expect(wt.commitWorktreeChanges(wfWt.path, "chore: seed pkg").ok).toBe(true);
		writeFileSync(join(wfWt.path, "pkg", "top.ts"), "export const top = 2;\n");
		writeFileSync(join(wfWt.path, "pkg", "sub", "deep.ts"), "export const deep = 2;\n");
		const headBeforeGlob = wt.headCommitOf(wfWt.path);
		const globSeen: string[][] = [];
		const globCommit = wt.commitWorktreeChanges(wfWt.path, "feat: glob", {
			files: ["pkg/*.ts"],
			validateFiles: validate(["pkg/*.ts"], globSeen),
		});
		expect(globCommit.ok, "a glob in files must be read literally, not as a Git pathspec").toBe(false);
		expect(globCommit.ok ? "" : globCommit.reason).toContain("nothing to commit in specified file(s)");
		expect(wt.headCommitOf(wfWt.path), "a literal glob path must not create a commit").toBe(headBeforeGlob);
		expect(globSeen, "no out-of-scope expansion is validated or committed").toEqual([]);
		expect(wt.dirtyProjectFiles(wfWt.path).files).toContain("pkg/sub/deep.ts");
		const literal = wt.commitWorktreeChanges(wfWt.path, "feat: literal top", {
			files: ["pkg/top.ts"],
			validateFiles: validate(["pkg/*.ts"], []),
		});
		expect(literal.ok, literal.ok ? "" : literal.reason).toBe(true);
		expect(literal.ok ? literal.filesCommitted : []).toEqual(["pkg/top.ts"]);
		expect(wt.dirtyProjectFiles(wfWt.path).files).toContain("pkg/sub/deep.ts");
		expect(wt.commitWorktreeChanges(wfWt.path, "chore: deep").ok).toBe(true);

		// 3) Merge completion validates the full dirty list (more than the 10-file display cap) before committing
		writeFileSync(join(wfWt.path, "conflict.ts"), "export const c = 'worktree';\n");
		expect(wt.commitWorktreeChanges(wfWt.path, "feat: worktree conflict change").ok).toBe(true);
		writeFileSync(join(repo, "conflict.ts"), "export const c = 'main';\n");
		gitIn(repo, "add", "conflict.ts");
		gitIn(repo, "commit", "-m", "main conflict change");
		try {
			gitIn(wfWt.path, "merge", "main");
		} catch {
			// expected conflict on conflict.ts
		}
		writeFileSync(join(wfWt.path, "conflict.ts"), "export const c = 'resolved';\n");
		for (let i = 1; i <= 10; i += 1) {
			writeFileSync(join(wfWt.path, "src", `a${String(i).padStart(2, "0")}.ts`), `export const a${i} = 2;\n`);
		}
		writeFileSync(join(wfWt.path, "zzz-outside.ts"), "export const z = 1;\n");
		const mergeSeen: string[][] = [];
		const mergeRefused = wt.commitWorktreeChanges(wfWt.path, "merge: resolve", {
			validateFiles: validate(["src/**", "conflict.ts"], mergeSeen),
		});
		expect(mergeRefused.ok, "merge completion must reject an out-of-scope file beyond the 10-file display cap").toBe(false);
		expect(mergeRefused.ok ? "" : mergeRefused.reason).toContain("zzz-outside.ts");
		expect(mergeSeen[0]?.length, "validation must see every dirty file, including the 11th+").toBe(12);
		expect(mergeSeen[0]).toContain("zzz-outside.ts");
		execFileSync("rm", ["-f", join(wfWt.path, "zzz-outside.ts")]);
		const mergeDone = wt.commitWorktreeChanges(wfWt.path, "merge: resolve", {
			validateFiles: validate(["src/**", "conflict.ts"], []),
		});
		expect(mergeDone.ok, mergeDone.ok ? "" : mergeDone.reason).toBe(true);
		expect(mergeDone.ok && mergeDone.mergeCompleted).toBe(true);
		expect(gitIn(wfWt.path, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
	});

	it("linear replay preserves merge-commit content or fails atomically keeping the scene (clean sync, manual merge extras, first-commit conflict)", () => {
		const repo = freshRepo("wt-linear-merge-integrity");
		const paths = stewardPaths(repo);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lead", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: repo, deliverToBoss: () => {} });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		const gitIn = (dir: string, ...args: string[]) =>
			execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		const w2 = loadTeam(paths).members.w2!;
		const makeWf = (taskId: string) => {
			const record = wt.createWorktree({
				root: repo,
				taskId,
				owner: "w2",
				ownerGeneration: 1,
				ownerSessionFile: w2.sessionFile,
				department: "",
				assigner: "boss",
				kind: "task",
			});
			seedActiveTask(rt, { taskId: `t-${taskId}`, target: "w2", worktreeId: taskId, workflowId: taskId });
			return record;
		};

		// 1) A clean sync merge commit (no unique changes of its own) still replays linearly and cleans up
		const clean = makeWf("wf-linear-clean-sync");
		writeFileSync(join(clean.path, "branch-work.ts"), "export const branchWork = 1;\n");
		gitIn(clean.path, "add", "branch-work.ts");
		gitIn(clean.path, "commit", "-m", "feat: branch work");
		writeFileSync(join(repo, "root-work.ts"), "export const rootWork = 1;\n");
		gitIn(repo, "add", "root-work.ts");
		gitIn(repo, "commit", "-m", "feat: root work");
		gitIn(clean.path, "merge", "--no-edit", "main");
		const cleanMergeHead = gitIn(repo, "rev-parse", "HEAD");
		const cleanRes = rt.mergeWorktree("wf-linear-clean-sync", { strategy: "linear" });
		expect(cleanRes.ok, cleanRes.message).toBe(true);
		expect(gitIn(repo, "rev-list", "--merges", `${cleanMergeHead}..HEAD`)).toBe("");
		expect(existsSync(join(repo, "branch-work.ts"))).toBe(true);
		expect(existsSync(join(repo, "root-work.ts"))).toBe(true);
		expect(existsSync(clean.path)).toBe(false);

		// 2) A merge commit with unique changes (manual merge/sync adding a file) must not be dropped silently:
		// fail explicitly, roll the target back cleanly, and keep the worktree and branch intact.
		const extra = makeWf("wf-linear-merge-extra");
		writeFileSync(join(extra.path, "extra-branch.ts"), "export const extraBranch = 1;\n");
		gitIn(extra.path, "add", "extra-branch.ts");
		gitIn(extra.path, "commit", "-m", "feat: branch change");
		writeFileSync(join(repo, "root-second.ts"), "export const rootSecond = 1;\n");
		gitIn(repo, "add", "root-second.ts");
		gitIn(repo, "commit", "-m", "feat: root second");
		gitIn(extra.path, "merge", "--no-commit", "--no-ff", "main");
		writeFileSync(join(extra.path, "merge-extra.ts"), "export const mergeExtra = 1;\n");
		gitIn(extra.path, "add", "merge-extra.ts");
		gitIn(extra.path, "commit", "-m", "steward: sync with extra file");
		const extraBranch = gitIn(repo, "rev-parse", "--verify", `refs/heads/${extra.branch}`);
		const rootBeforeExtra = gitIn(repo, "rev-parse", "HEAD");
		const extraRes = rt.mergeWorktree("wf-linear-merge-extra", { strategy: "linear" });
		expect(extraRes.ok).toBe(false);
		expect(extraRes.message).toMatch(/merge commit|complete|merge tree|lose content/i);
		expect(gitIn(repo, "rev-parse", "HEAD")).toBe(rootBeforeExtra);
		expect(wt.dirtyProjectFiles(repo).files).toEqual([]);
		expect(wt.pendingGitState(repo)).toBeUndefined();
		expect(existsSync(extra.path)).toBe(true);
		expect(gitIn(repo, "rev-parse", "--verify", `refs/heads/${extra.branch}`)).toBe(extraBranch);
		expect(existsSync(join(repo, "merge-extra.ts"))).toBe(false);
		// Falling back to a three-way no-ff merge lands the complete content including the merge-only file.
		const fallback = rt.mergeWorktree("wf-linear-merge-extra", { strategy: "no-ff" });
		expect(fallback.ok, fallback.message).toBe(true);
		expect(existsSync(join(repo, "merge-extra.ts"))).toBe(true);
		expect(existsSync(join(repo, "extra-branch.ts"))).toBe(true);
		expect(existsSync(extra.path)).toBe(false);

		// 3) A first-commit conflict rolls back atomically just like a mid-sequence conflict (clean target, scene kept)
		const conflict = makeWf("wf-linear-first-conflict");
		writeFileSync(join(conflict.path, "shared.ts"), "export const shared = 'branch';\n");
		gitIn(conflict.path, "add", "shared.ts");
		gitIn(conflict.path, "commit", "-m", "feat: branch shared");
		writeFileSync(join(repo, "shared.ts"), "export const shared = 'root';\n");
		gitIn(repo, "add", "shared.ts");
		gitIn(repo, "commit", "-m", "feat: root shared");
		const rootBeforeConflict = gitIn(repo, "rev-parse", "HEAD");
		const conflictRes = rt.mergeWorktree("wf-linear-first-conflict", { strategy: "linear" });
		expect(conflictRes.ok).toBe(false);
		expect(conflictRes.conflictAborted).toBe(true);
		expect(gitIn(repo, "rev-parse", "HEAD")).toBe(rootBeforeConflict);
		expect(wt.dirtyProjectFiles(repo).files).toEqual([]);
		expect(wt.pendingGitState(repo)).toBeUndefined();
		expect(existsSync(conflict.path)).toBe(true);

		// 4) A cherry-pick failure without unmerged files (the target already contains the identical change, so the pick
		// is empty) rolls back cleanly and keeps Git's raw reason, but must not be reported as a conflict.
		const empty = makeWf("wf-linear-empty-pick");
		writeFileSync(join(empty.path, "already.ts"), "export const already = 1;\n");
		gitIn(empty.path, "add", "already.ts");
		gitIn(empty.path, "commit", "-m", "feat: already applied change");
		writeFileSync(join(repo, "already.ts"), "export const already = 1;\n");
		gitIn(repo, "add", "already.ts");
		gitIn(repo, "commit", "-m", "feat: root already has the same change");
		const rootBeforeEmpty = gitIn(repo, "rev-parse", "HEAD");
		const emptyRes = rt.mergeWorktree("wf-linear-empty-pick", { strategy: "linear" });
		expect(emptyRes.ok).toBe(false);
		expect(emptyRes.conflictAborted).toBeUndefined();
		expect(emptyRes.message).toMatch(/no unmerged files/i);
		expect(emptyRes.message).not.toMatch(/cherry-pick conflict/i);
		expect(emptyRes.message).toMatch(/empty|already|nothing to commit/i);
		expect(gitIn(repo, "rev-parse", "HEAD")).toBe(rootBeforeEmpty);
		expect(wt.dirtyProjectFiles(repo).files).toEqual([]);
		expect(wt.pendingGitState(repo)).toBeUndefined();
		expect(existsSync(empty.path)).toBe(true);
	});
});
