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
		for (const allowed of ["list", "show", "create", "drop"]) {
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
});
