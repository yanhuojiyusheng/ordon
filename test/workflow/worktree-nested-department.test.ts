import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import * as __load3 from "../../src/rack/rack-protocol.ts";
import * as __load4 from "../../src/rack/worktree-guard.ts";
import * as __load5 from "../../src/tools/boss/worktree.ts";
import * as __load1 from "../../src/tools/member/index.ts";
import * as __load6 from "../../src/workflow/task-journal.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	contentText,
	freshProject,
	freshRepo,
	internals,
	isolateOf,
	okOf,
	recordOf,
	TOOL_CTX,
} from "./_worktree-fixture.ts";
import { execFileSync, } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";


import * as __load2 from "../../src/team/team.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";

import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { WorktreeEvent } from "../../src/workflow/runtime-types.ts";
import { previewDepartmentLinearUnits } from "../../src/workflow/dept-delivery-units.ts";

/** Manager receipt records: the case uses them to check the escalation conversation content. */
type Reply = { actor: string; text: string };
/** Member-dir occupancy callback records: the case uses them to check park/release order and target dirs. */
type DirOp = { op: string; member: string; targetDir?: string; expectedDir?: string };
/** The member tool array is a union of `ToolDefinition`s; the case only needs one callable signature by name. */
type CallableMemberTool = { execute(id: string, params: { action: string }): Promise<{ isError?: boolean }> };

it("nested-worktree: a department main branch is lazily created, a nested child task merges into the department main branch, and syncWorktree catches up the parent baseline while keeping conflicts", async () => {
	expect(wt.departmentWorktreeId("eng"), "a short ASCII department name should yield a readable dept-eng").toBe("dept-eng");
	expect(wt.departmentWorktreeId("研发部"), "different CJK department names must not slug-collide").not.toBe(wt.departmentWorktreeId("质量部"));
	expect(/^dept-u-[a-f0-9]{12}$/.test(wt.departmentWorktreeId("研发部")), `a CJK department name should yield a pure ASCII hashed ID: ${wt.departmentWorktreeId("研发部")}`).toBeTruthy();

	const dir = freshRepo("wt-nested");
	try {
		// 1) Branch the department main-branch worktree off the root main branch
		const deptId = wt.departmentWorktreeId("研发部");
		const deptRec = wt.createWorktree({
			root: dir,
			taskId: deptId,
			kind: "department",
			department: "研发部",
			owner: "m1",
			assigner: "boss",
		});
		expect(wt.isDepartmentWorktree(deptRec) && !deptRec.parentPath, "a top-level department main branch should record kind=department and hang directly off the root repo").toBeTruthy();

		// 2) Branch a subordinate worker task worktree off the department main branch (recording parentPath & parentTaskId)
		const childRec = wt.createWorktree({
			root: dir,
			baseDir: deptRec.path,
			parentTaskId: deptId,
			taskId: "t-worker-1",
			department: "研发部",
			owner: "w1",
			assigner: "m1",
		});
		expect(childRec.base === deptRec.branch && childRec.parentPath === deptRec.path && childRec.parentTaskId === deptId, `a child task worktree should be based on the department main branch: ${JSON.stringify(childRec)}`).toBeTruthy();

		// After reloading the index from disk, kind / parentPath / parentTaskId are still there
		const reloaded = wt.loadWorktrees(dir);
		const loadedDept = reloaded.find((r) => r.taskId === deptId);
		const loadedChild = reloaded.find((r) => r.taskId === "t-worker-1");
		expect(loadedDept?.kind === "department" && loadedChild?.parentPath === deptRec.path && loadedChild?.parentTaskId === deptId, "loadWorktrees should fully restore the nested fields").toBeTruthy();

		// 3) The worker edits files and the manager merges them into the department main branch (the root main branch is untouched at this point!)
		writeFileSync(join(childRec.path, "dept-feature.txt"), "from worker\n", "utf8");
		const mergedChild = wt.mergeWorktree(childRec);
		expect(mergedChild.ok, `the child task should merge into the department main branch: ${mergedChild.reason}`).toBeTruthy();
		expect(readFileSync(join(deptRec.path, "dept-feature.txt"), "utf8").trim(), "the change should land in the department worktree").toBe("from worker");
		expect(!existsSync(join(dir, "dept-feature.txt")), "before merging into the root main branch the main directory must stay unchanged").toBeTruthy();
		wt.removeWorktree(childRec);

		// 4) The root main branch moves forward (no conflicting files) -> syncWorktree catches up to the upstream baseline
		writeFileSync(join(dir, "root-update.txt"), "root v2\n", "utf8");
		execFileSync("git", ["add", "root-update.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "root update"], { cwd: dir });

		const synced = wt.syncWorktree(deptRec);
		expect(synced.ok && synced.alreadyUpToDate === false, `syncWorktree should catch up the parent commits: ${JSON.stringify(synced)}`).toBeTruthy();
		expect(readFileSync(join(deptRec.path, "root-update.txt"), "utf8").trim(), "the department worktree should receive the parent's latest commit").toBe("root v2");
		const syncedAgain = wt.syncWorktree(deptRec);
		expect(syncedAgain.ok && syncedAgain.alreadyUpToDate === true, "a repeated sync should report alreadyUpToDate directly").toBeTruthy();

		// 5) Upstream and the department edit the same line to force a conflict -> syncWorktree does not abort and keeps the conflict scene inside the department worktree
		writeFileSync(join(deptRec.path, "shared.txt"), "dept line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: deptRec.path });
		execFileSync("git", ["commit", "-m", "dept shared"], { cwd: deptRec.path });

		writeFileSync(join(dir, "shared.txt"), "root line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "root shared"], { cwd: dir });

		const conflictSync = wt.syncWorktree(deptRec);
		expect(!conflictSync.ok && conflictSync.conflicting?.includes("shared.txt"), `on conflict the scene should be kept and the conflicting files listed: ${JSON.stringify(conflictSync)}`).toBeTruthy();
		expect(wt.pendingGitState(deptRec.path)?.kind, "the department worktree should keep MERGE_HEAD for the manager to resolve").toBe("merge");
		expect(!wt.pendingGitState(dir), "the root main directory must stay clean").toBeTruthy();

		// The manager resolves the conflict and commits inside the department worktree, then boss merges the department main branch into the root main branch and cleans up
		writeFileSync(join(deptRec.path, "shared.txt"), "resolved line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: deptRec.path });
		execFileSync("git", ["commit", "--no-edit"], { cwd: deptRec.path });

		const mergedDept = wt.mergeWorktree(deptRec);
		expect(mergedDept.ok, `after resolving the conflict the department main branch should merge into the root main branch: ${mergedDept.reason}`).toBeTruthy();
		expect(readFileSync(join(dir, "dept-feature.txt"), "utf8").trim(), "the department deliverable should reach the root main branch").toBe("from worker");
		expect(readFileSync(join(dir, "shared.txt"), "utf8").trim(), "the department's conflict resolution should reach the root main branch").toBe("resolved line");
		wt.removeWorktree(deptRec);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("nested-worktree coordination and manager tools: init/lazy creation of a department main branch, manager merge limited to this department main branch, refusal of self-merging the parent, sync and boss final merge", async () => {
	const { createMemberTools } = __load1;
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-coord-nested");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
			{ name: "m2", codename: "Ming", role: "manager", department: "前端组" },
			{ name: "w2", codename: "Qing", role: "worker", department: "前端组" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2", "w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const replies: Reply[] = [];
		internals(rt).delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor.name, text });
		};
		try {
			// 1) The manager uses the member tool to init the research department main branch
			const emitted: WorktreeEvent[] = [];
			const m1WtTool = recordOf(
				createMemberTools(["worktree"], 1, "manager", "研发部", (ev) => {
					if (ev.kind === "worktree") emitted.push(ev);
					return true;
				}, () => {}).at(0),
				"member worktree tool",
			) as unknown as CallableMemberTool;
			const initCall = await m1WtTool.execute("wt-init", { action: "init" });
			expect(!initCall.isError && emitted.length === 1 && emitted[0]?.action === "init", "init should emit a worktree init event").toBeTruthy();
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, recordOf(emitted[0], "init event"));
			const l1Wt = recordOf(rt.departmentWorktreeOf("研发部"), "department main branch");
			expect(l1Wt && existsSync(l1Wt.path), `after init the 研发部 main branch worktree should exist: ${replies.at(-1)?.text}`).toBeTruthy();

			// 2) A second-level sub-department (front-end group) init takes the parent department (research) main branch as its baseline
			await internals(rt).delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-l2-init", generation: 1, action: "init" });
			const l2Wt = recordOf(rt.departmentWorktreeOf("前端组"), "department main branch");
			expect(l2Wt && l2Wt.base === l1Wt.branch && l2Wt.parentPath === l1Wt.path, `a second-level department main branch should be based on the first-level one: ${JSON.stringify(l2Wt)}`).toBeTruthy();

			// 3) The front-end group dispatches an isolated task to w2 -> it automatically uses the front-end group main branch as the baseline
			const isoW2 = isolateOf(internals(rt).worktrees.isolateFor("t-w2-ui", "w2", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m2"));
			expect(isoW2.isolation && isoW2.record.base === l2Wt.branch && isoW2.record.parentPath === l2Wt.path, `w2's isolated task should be cut automatically from the 前端组 main branch: ${JSON.stringify(isoW2)}`).toBeTruthy();
			writeFileSync(join(isoW2.record.path, "ui.txt"), "ui done\n", "utf8");
			internals(rt).worktrees.releaseAllLocks();

			// 4) The front-end group manager m2 merges w2 into the front-end group main branch; m2 trying to self-merge that branch is refused outright
			await internals(rt).delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-m2-merge", generation: 1, action: "merge", taskId: "t-w2-ui" });
			expect(replies.at(-1)?.text.includes("merged back into") && readFileSync(join(l2Wt.path, "ui.txt"), "utf8").trim() === "ui done", `m2 should merge w2 into the 前端组 main branch: ${replies.at(-1)?.text}`).toBeTruthy();
			expect(!existsSync(join(l1Wt.path, "ui.txt")) && !existsSync(join(dir, "ui.txt")), "before the level-by-level merge the parent and the root repo stay untouched").toBeTruthy();

			await internals(rt).delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-m2-self", generation: 1, action: "merge", taskId: l2Wt.taskId });
			expect(replies.at(-1)?.text.includes("Refused:") && replies.at(-1)?.text.includes("deliver"), `a manager is strictly forbidden to merge into this department's own main branch: ${replies.at(-1)?.text}`).toBeTruthy();

			// 5) Research manager m1 merges the front-end group main branch into the research main branch and catches up with the root repo
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-m1-merge-l2", generation: 1, action: "merge", taskId: l2Wt.taskId });
			expect(replies.at(-1)?.text.includes("merged back into") && readFileSync(join(l1Wt.path, "ui.txt"), "utf8").trim() === "ui done", `m1 should merge 前端组 into the 研发部 main branch: ${replies.at(-1)?.text}`).toBeTruthy();
			expect(!rt.departmentWorktreeOf("前端组"), "after 前端组 merges into 研发部 it should be cleaned up automatically").toBeTruthy();

			writeFileSync(join(dir, "root-base.txt"), "upstream\n", "utf8");
			execFileSync("git", ["add", "root-base.txt"], { cwd: dir });
			execFileSync("git", ["commit", "-m", "upstream"], { cwd: dir });
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-m1-sync", generation: 1, action: "sync" });
			expect(replies.at(-1)?.text.includes("synced ") && readFileSync(join(l1Wt.path, "root-base.txt"), "utf8").trim() === "upstream", `an m1 sync should catch up root main branch updates: ${replies.at(-1)?.text}`).toBeTruthy();

			// 6) boss does the final merge of the research main branch into the root main branch with automatic cleanup (releasing the resident manager's dir occupancy first)
			const releaseWarn = await rt.releaseWorktreeHolders(l1Wt.taskId);
			expect(!releaseWarn, `releasing the 研发部 main branch occupancy should succeed: ${releaseWarn}`).toBeTruthy();
			const finalMerge = rt.mergeWorktree(l1Wt.taskId);
			expect(finalMerge.ok, `boss should merge the 研发部 main branch successfully: ${finalMerge.message}`).toBeTruthy();
			expect(readFileSync(join(dir, "ui.txt"), "utf8").trim(), "the final deliverable should reach the root main branch").toBe("ui done");
			expect(!rt.departmentWorktreeOf("研发部"), "after the 研发部 main branch merges into the root main branch it should be cleaned up automatically").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("manager write permission and directory guard: owns write/edit, hard-blocks rewriting the git root repo when not in a department worktree, and allows it inside the department worktree or a non-git repo", async () => {
	const { ROLE_TOOLS } = __load3;
	const { checkWorktreeToolCall, MANAGER_ROOT_WRITE_BLOCK_REASON } = __load4;
	const { createWorktreeTool } = __load5;
	const { ensureDirs } = __load2;

	expect(ROLE_TOOLS.manager.includes("write") && ROLE_TOOLS.manager.includes("edit"), "a manager should own the write and edit tools").toBeTruthy();

	const dir = freshRepo("wt-mgr-write-guard");
	const { dir: nonGitDir } = freshProject("steward-nongit-mgr");
	try {
		// 1) Without having switched into an isolated worktree, a manager writing a git repo-root file is blocked outright; writes to /tmp or outside a git repo pass
		const blockedRoot = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(dir, "README.md") } },
			dir,
			{ isolated: false, role: "manager" },
		);
		expect(blockedRoot?.block === true && blockedRoot.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, `a git root repo should block a manager's direct write: ${JSON.stringify(blockedRoot)}`).toBeTruthy();

		const okOutside = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(nonGitDir, "mgr-scratch.txt") } },
			dir,
			{ isolated: false, role: "manager" },
		);
		expect(!okOutside, "writing a temp directory outside the repo should not be blocked").toBeTruthy();

		const okNonGit = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: join(nonGitDir, "notes.txt") } },
			nonGitDir,
			{ isolated: false, role: "manager" },
		);
		expect(!okNonGit, "a non-git repo should let a manager edit directly").toBeTruthy();

		// 2) After creating the research main branch and switching in, the manager is bound to the department worktree and may freely write inside it but still must not write the repo root; a boss merge releases the manager's occupancy automatically
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Lin", role: "manager", department: "研发部" }]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const dirOps: DirOp[] = [];
		rt.pool.setMemberDir = async (member, targetDir) => {
			dirOps.push({ op: "set", member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		internals(rt).delivery.replyToManager = async () => {};
		try {
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-init", generation: 1, action: "init" });
			const deptWt = recordOf(rt.departmentWorktreeOf("研发部"), "department main branch");
			expect(deptWt && dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === deptWt.path), `after init m1 should be bound into the department worktree: ${JSON.stringify(dirOps)}`).toBeTruthy();

			const okInDept = checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(deptWt.path, "hotfix.txt") } },
				deptWt.path,
				{ isolated: true, role: "manager" },
			);
			expect(!okInDept, "inside the department worktree a manager should be allowed to write department files directly").toBeTruthy();

			const blockedEscape = checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(dir, "README.md") } },
				deptWt.path,
				{ isolated: true, role: "manager" },
			);
			expect(blockedEscape?.block, "inside the department worktree an out-of-bounds write to the root main directory must still be blocked").toBe(true);

			writeFileSync(join(deptWt.path, "hotfix.txt"), "mgr fix\n", "utf8");
			const bossWtTool = createWorktreeTool(() => rt);
			const merged = await bossWtTool.execute("boss-merge", { action: "merge", id: deptWt.taskId }, undefined, undefined, TOOL_CTX);
			expect(!merged.isError, `before boss merges the department main branch it should release the manager binding and merge successfully: ${contentText(merged)}`).toBeTruthy();
			expect(dirOps.some((d) => d.op === "release" && d.member === "m1" && d.expectedDir === deptWt.path), "boss should release m1's directory occupancy before merging").toBeTruthy();
			expect(readFileSync(join(dir, "hotfix.txt"), "utf8").trim(), "the department worktree change should reach the root main branch").toBe("mgr fix");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(nonGitDir, { recursive: true, force: true });
	}
});

it("nested worktree subordinate dependencies: while the parent worktree is still a child's merge target, merge/drop (including force) and prune are refused, and batch discard runs deepest first", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dependents-guard");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const ensured = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(ensured.ok, `the department main branch should be lazily created: ${ensured.message}`).toBeTruthy();
			const deptWt = ensured.record;
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `a child task should be based on the department main branch: ${JSON.stringify(iso)}`).toBeTruthy();
			writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
			await internals(rt).worktrees.releaseWorktree("w1");
			expect(internals(rt).worktrees.dependentWorktrees(deptWt.taskId).map((entry) => entry.taskId).join(","), "dependentWorktrees should recognize children targeting the department main branch").toBe("t-child");

			// 1) With subordinates present: both merge and force drop must refuse, leaving the parent-child scene untouched
			const merged = rt.mergeWorktree(deptWt.taskId);
			expect(!merged.ok && merged.message.includes("dependent worktree") && merged.message.includes("t-child"), `the merge should be refused because of a dependent child: ${merged.message}`).toBeTruthy();
			const dropped = rt.discardWorktree(deptWt.taskId, { force: true });
			expect(!dropped.ok && dropped.message.includes("dependent worktree"), `a force drop must not leave an orphaned child either: ${dropped.message}`).toBeTruthy();
			expect(existsSync(deptWt.path) && rt.worktreeOf("t-child"), "both parent and child worktrees should be kept intact").toBeTruthy();

			// 2) prune: an empty department main branch (no commits) must not be cleaned either while subordinates depend on it
			const pruned = rt.pruneWorktrees({ pruneOrphanBranches: true });
			expect(rt.departmentWorktreeOf("研发部") && pruned.kept.some((k) => k.taskId === deptWt.taskId && k.reason.includes("dependent worktrees")), `a department main branch with dependent children should be kept: ${pruned.message}`).toBeTruthy();

			// 3) Once the subordinate is merged into the department main branch the dependency lifts and the department main branch can be merged into the root main branch level by level
			const childMerged = rt.mergeWorktree("t-child");
			expect(childMerged.ok && !rt.worktreeOf("t-child"), `the child should merge into the department main branch: ${childMerged.message}`).toBeTruthy();
			const deptMerged = rt.mergeWorktree(deptWt.taskId);
			expect(deptMerged.ok && readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", `the department main branch should merge into the root main branch: ${deptMerged.message}`).toBeTruthy();

			// 4) Batch forced drop: from deepest to shallowest, so a parent worktree is never stopped by "still has subordinates"
			const again = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(again.ok, `the department main branch should be rebuilt: ${again.message}`).toBeTruthy();
			const iso2 = isolateOf(internals(rt).worktrees.isolateFor("t-child-2", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso2.isolation && iso2.record.parentTaskId === again.record.taskId, "the second child task should hang under the new department main branch").toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			const all = rt.discardAllWorktrees({ force: true });
			expect(all.ok && all.failed.length === 0, `the batch discard should fully succeed: ${all.message}`).toBeTruthy();
			expect(rt.worktreeList().length, "after the batch discard no worktree should remain").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree safe teardown entry: preflight precedes releasing resident members, in-flight tasks are not kicked out, only the department main branch releases the manager, and a failed merge rebinds automatically", async () => {
	const { createWorktreeTool } = __load5;
	const { ensureDirs } = __load2;
	const { updateTasks } = __load6;
	const dir = freshRepo("wt-settle-guard");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const dirOps: DirOp[] = [];
		rt.pool.setMemberDir = async (member, targetDir) => {
			dirOps.push({ op: "set", member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		const replies: Reply[] = [];
		internals(rt).delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor.name, text });
		};
		const bossTool = createWorktreeTool(() => rt);
		const boss = (params: Parameters<typeof bossTool.execute>[1]) => bossTool.execute("boss-wt", params, undefined, undefined, TOOL_CTX);
		try {
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-init", generation: 1, action: "init" });
			const deptWt = recordOf(rt.departmentWorktreeOf("研发部"), "department main branch");
			expect(deptWt && internals(rt).worktrees.isBound("m1"), `after init m1 should reside in the department worktree: ${replies.at(-1)?.text}`).toBeTruthy();

			// 1) In-flight task: a mistaken boss merge / drop must be refused in the pre-check and never kick the worker out of its isolated dir first
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `a child task should be based on the department main branch: ${JSON.stringify(iso)}`).toBeTruthy();
			writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
			updateTasks(paths, () => [{ sessionId: "s", taskId: "t-child", target: "w1", text: "write the child feature", sender: "m1", generation: 1, acceptedAt: Date.now() }]);
			dirOps.length = 0;
			const inflight = await boss({ action: "merge", id: "t-child" });
			expect(inflight.isError && contentText(inflight).includes("not finished yet"), `an in-flight task should be refused: ${contentText(inflight)}`).toBeTruthy();
			const inflightDrop = await boss({ action: "drop", id: "t-child" });
			expect(inflightDrop.isError && contentText(inflightDrop).includes("not finished yet"), "dropping an in-flight task should be refused").toBeTruthy();
			expect(dirOps.length === 0 && internals(rt).worktrees.isBound("w1"), `an in-flight worker's directory may not be released before the refusal: ${JSON.stringify(dirOps)}`).toBeTruthy();
			updateTasks(paths, () => []);
			await internals(rt).worktrees.releaseWorktree("w1");

			// 2) A subordinate dependency makes failure certain: refuse before releasing the manager
			dirOps.length = 0;
			const mergeDept = await boss({ action: "merge", id: deptWt.taskId });
			expect(mergeDept.isError && contentText(mergeDept).includes("dependent worktree"), `the merge should be refused because of a dependent child: ${contentText(mergeDept)}`).toBeTruthy();
			expect(!dirOps.some((d) => d.op === "release") && internals(rt).worktrees.isBound("m1"), `a failed preflight must not release the manager: ${JSON.stringify(dirOps)}`).toBeTruthy();

			// 3) After the manager merges the subordinate, the dependency lifts
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-merge-child", generation: 1, action: "merge", taskId: "t-child" });
			expect(replies.at(-1)?.text.includes("merged back into") && !rt.worktreeOf("t-child"), `the manager should merge the child into the department main branch: ${replies.at(-1)?.text}`).toBeTruthy();

			// 4) Merge failure (the root main dir has uncommitted changes): the already released manager should be rebound into the department worktree automatically
			writeFileSync(join(dir, "README.md"), "dirty\n", "utf8");
			dirOps.length = 0;
			const failedMerge = await boss({ action: "merge", id: deptWt.taskId });
			expect(failedMerge.isError && contentText(failedMerge).includes("uncommitted changes"), `a dirty root directory should make the merge fail: ${contentText(failedMerge)}`).toBeTruthy();
			expect(dirOps.some((d) => d.op === "release" && d.member === "m1") &&
					dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === deptWt.path) &&
					internals(rt).worktrees.isBound("m1"), `after a failed merge the manager should be rebound into the department worktree: ${JSON.stringify(dirOps)}`).toBeTruthy();

			// 5) Merge succeeds after the cleanup: the department main branch is cleaned and the manager no longer resides there
			writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
			const finalMerge = await boss({ action: "merge", id: deptWt.taskId });
			expect(!finalMerge.isError && readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", `after the cleanup it should merge level by level into the root main branch: ${contentText(finalMerge)}`).toBeTruthy();
			expect(!rt.departmentWorktreeOf("研发部") && !internals(rt).worktrees.isBound("m1"), "after a successful merge the department main branch should be cleaned up and the manager no longer resident").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("nested worktree: dissolving a department that still has a main branch keeps the scene and reports the dependent children and how to finish up", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dissolve-notice");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mc", codename: "SubMgr", role: "manager", department: "c" },
			{ name: "wc", codename: "SubMember", role: "worker", department: "c" },
		]);
		team.departments = [
			{ name: "e", manager: "", members: [] },
			{ name: "c", parent: "e", manager: "mc", members: ["mc", "wc"] },
		];
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.rebindRole = async () => true;
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			const child = okOf(rt.ensureDepartmentWorktree("c"));
			expect(child.ok, `the child department main branch should be lazily created together with the parent: ${child.message}`).toBeTruthy();
			const parent = recordOf(rt.departmentWorktreeOf("e"), "department main branch");
			expect(parent && child.record.parentTaskId === parent.taskId, "the child department main branch should hang under the parent department main branch").toBeTruthy();
			const dissolved = await rt.suspendDepartment("e");
			expect(dissolved.ok, `dissolving the empty parent department should succeed: ${dissolved.message}`).toBeTruthy();
			expect(dissolved.message.includes("Department main-branch worktree") && dissolved.message.includes(parent.taskId) && dissolved.message.includes(child.record.taskId), `the dissolve notice should explain the kept department main branch and the dependent child: ${dissolved.message}`).toBeTruthy();
			expect(existsSync(parent.path) && rt.worktreeOf(child.record.taskId), "dissolve must not delete the department main branch scene automatically").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("manager bash read-only sandbox: enabled inside a git repo when not resident in a department worktree, lifted when resident or outside a git repo", () => {
	const { managerNeedsReadOnlyBash } = __load4;
	const dir = freshRepo("wt-mgr-bash-sandbox");
	const { dir: nonGitDir } = freshProject("steward-nongit-mgr-bash");
	try {
		expect(managerNeedsReadOnlyBash(dir), "a manager in the git root main directory should get the read-only bash sandbox").toBe(true);
		mkdirSync(join(dir, "sub"), { recursive: true });
		expect(managerNeedsReadOnlyBash(join(dir, "sub")), "a git repo subdirectory should get the read-only bash sandbox too").toBe(true);
		expect(managerNeedsReadOnlyBash(dir, true), "holding the department worktree lock (already resident) should lift the read-only sandbox").toBe(false);
		const deptWt = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("研发部"), kind: "department", department: "研发部" });
		expect(managerNeedsReadOnlyBash(deptWt.path), "with cwd inside the department worktree the read-only sandbox should be lifted").toBe(false);
		expect(managerNeedsReadOnlyBash(nonGitDir), "a non-git repo has no department main branch to switch into, so the read-only sandbox should stay off").toBe(false);
		wt.removeWorktree(deptWt);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(nonGitDir, { recursive: true, force: true });
	}
});

it("resident manager in the department worktree: auto-resident before dispatch starts, consecutive dispatches no longer reset it back to the root main directory, and a restart restores it; non-managers are unaffected", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-mgr-home");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const stubPool = (rt: StewardRuntime, dirOps: DirOp[]) => {
			rt.pool.setMemberDir = async (member, targetDir) => {
				dirOps.push({ op: "set", member, targetDir });
			};
			rt.pool.releaseMemberDir = async (member, expectedDir) => {
				dirOps.push({ op: "release", member, expectedDir });
				return { confirmed: true };
			};
			rt.pool.runTask = async () => ({ status: "done", text: "reviewed" });
		};

		const dirOps: DirOp[] = [];
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		stubPool(rt, dirOps);
		let homePath = "";
		try {
			expect((await rt.ensureHomeWorktree("m1")).bound, "with no department main branch yet the manager has no resident directory").toBe(false);
			const ensured = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(ensured.ok, `the department main branch should be lazily created: ${ensured.message}`).toBeTruthy();
			homePath = ensured.record.path;
			expect((await rt.ensureHomeWorktree("w1")).bound === false && !internals(rt).worktrees.isBound("w1"), "a non-manager should not be made resident in the department worktree").toBeTruthy();

			// 1) Dispatching while not resident (after a restart/pause): park on the department worktree automatically before starting
			await rt.talk("m1", "review the department plan");
			await rt.settlePending();
			expect(dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === homePath) && internals(rt).worktrees.isBound("m1"), `before dispatch starts the manager should be made resident in the department worktree: ${JSON.stringify(dirOps)}`).toBeTruthy();

			// 2) Consecutive dispatches: never reset back to the root main dir
			dirOps.length = 0;
			await rt.talk("m1", "keep going");
			await rt.settlePending();
			expect(!dirOps.some((d) => d.op === "release" && d.member === "m1") && internals(rt).worktrees.isBound("m1"), `a consecutive dispatch must not reset the manager back to the root main directory: ${JSON.stringify(dirOps)}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}

		// 3) Restart: a new front end's start() restores the manager's residence automatically
		const restartOps: DirOp[] = [];
		const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		stubPool(restarted, restartOps);
		try {
			restarted.start();
			for (let i = 0; i < 20 && !internals(restarted).worktrees.isBound("m1"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			expect(internals(restarted).worktrees.isBound("m1") && restartOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === homePath), `after a restart the manager's residency should be restored automatically: ${JSON.stringify(restartOps)}`).toBeTruthy();
			expect(!internals(restarted).worktrees.isBound("w1"), "a restart should not make a non-manager resident").toBeTruthy();
		} finally {
			await restarted.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("department worker single-writer task: always cut an isolated worktree from the department main branch (lazily created when the manager dispatches), while a boss-direct single writer stays on the main directory", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dept-solo-writer");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
			{ name: "d1", codename: "Wang", role: "worker", department: "" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const runDirs: { member: string; targetDir: string | undefined }[] = [];
		rt.pool.setMemberDir = async (member, targetDir) => {
			runDirs.push({ member, targetDir });
		};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.runTask = async (name) => {
			if (name === "w1") {
				const bound = runDirs.filter((d) => d.member === "w1").at(-1)?.targetDir;
				if (bound) writeFileSync(join(bound, "feature.txt"), "w1\n", "utf8");
			}
			return { status: "done", text: "changes completed" };
		};
		try {
			expect(internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "m1"), "a write task a manager dispatches to this department's worker should force department isolation").toBe(true);
			expect(internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "boss"), "with no department main branch yet and a non-manager dispatch, isolation is not forced").toBe(false);
			expect(internals(rt).worktrees.requiresDepartmentIsolation("d1", rt.team, "boss"), "a boss-direct worker is unaffected").toBe(false);

			// 1) The manager dispatches a writing task to its department's only worker (no other writers, isolate not passed)
			const deptTask = await rt.createTask("w1", "implement the department feature", "m1");
			await rt.settlePending();
			const deptWt = recordOf(rt.departmentWorktreeOf("研发部"), "department main branch");
			const taskWt = recordOf(rt.worktreeOf(deptTask.taskId), "task worktree");
			expect(deptWt && taskWt, `the department main branch should be lazily created and an isolated worktree built for the task: ${JSON.stringify({ deptWt, taskWt })}`).toBeTruthy();
			expect(taskWt.parentTaskId === deptWt.taskId && taskWt.base === deptWt.branch, `the task worktree should be based on the department main branch: ${JSON.stringify(taskWt)}`).toBeTruthy();
			expect(runDirs.some((d) => d.member === "w1" && d.targetDir === taskWt.path), `the worker should run inside the task worktree: ${JSON.stringify(runDirs)}`).toBeTruthy();
			expect(!existsSync(join(dir, "feature.txt")), "a department worker's changes must not land in the root main directory").toBeTruthy();

			// 2) When the department main branch already exists, a department worker's writing task uses it as the baseline even when boss is the dispatcher
			expect(internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "boss"), "once the department has a main branch isolation is always forced").toBe(true);

			// 3) A boss-direct worker with a single writing task: still takes the main-dir fast path
			const directTask = await rt.createTask("d1", "update the direct docs", "boss");
			await rt.settlePending();
			expect(!rt.worktreeOf(directTask.taskId), "a boss-direct single writer should not get an isolated worktree").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dirty-directory warning on a department baseline isolation: checks the department worktree rather than the root main directory", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dept-dirty-warning");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		const verdict = { isolation: true, repo: dir, reason: "test" };
		try {
			const ensured = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(ensured.ok, ensured.message).toBeTruthy();

			// 1) Root main dir dirty, department worktree clean: the task branches off the department main branch and must not blame the root main dir
			writeFileSync(join(dir, "README.md"), "root wip\n", "utf8");
			const clean = isolateOf(internals(rt).worktrees.isolateFor("t-dirty-1", "w1", rt.team, verdict, undefined, "m1"));
			expect(clean.isolation && clean.record.parentTaskId === ensured.record.taskId, "it should be based on the department main branch").toBeTruthy();
			expect(!clean.warning, `a clean department worktree should not warn: ${clean.warning}`).toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			writeFileSync(join(dir, "README.md"), "hello\n", "utf8");

			// 2) The manager has uncommitted changes in the department worktree: the warning should point at the department worktree
			writeFileSync(join(ensured.record.path, "mgr-wip.txt"), "wip\n", "utf8");
			const dirty = isolateOf(internals(rt).worktrees.isolateFor("t-dirty-2", "w1", rt.team, verdict, undefined, "m1"));
			expect(dirty.isolation && dirty.warning?.includes("department main-branch worktree") && dirty.warning.includes("mgr-wip.txt") && !dirty.warning.includes("main directory has uncommitted changes"), `it should warn about the department worktree's uncommitted changes: ${dirty.warning}`).toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree show review base: after a sync catches up the parent, the diff contains only this worktree's own changes", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-review-base");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const deptWt = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("研发部"), kind: "department", department: "研发部" });
			expect(wt.reviewBaseOf(deptWt), "without a sync the review base should equal the creation base").toBe(deptWt.baseCommit);

			writeFileSync(join(deptWt.path, "dept-own.txt"), "dept\n", "utf8");
			wt.git(deptWt.path, ["add", "dept-own.txt"]);
			wt.git(deptWt.path, ["commit", "-q", "-m", "dept own"]);
			writeFileSync(join(dir, "upstream-only.txt"), "upstream\n", "utf8");
			wt.git(dir, ["add", "upstream-only.txt"]);
			wt.git(dir, ["commit", "-q", "-m", "upstream"]);
			const synced = wt.syncWorktree(deptWt);
			expect(synced.ok && !synced.alreadyUpToDate, `precondition: the sync should catch up the parent: ${JSON.stringify(synced)}`).toBeTruthy();
			expect(wt.reviewBaseOf(deptWt), "after the sync the review base should move up to the merge-base").not.toBe(deptWt.baseCommit);

			const shown = rt.inspectWorktree(deptWt.taskId);
			const text = `${shown.message}\n${shown.diff ?? ""}`;
			expect(shown.ok && text.includes("dept-own.txt"), `show should include this department's own changes: ${text}`).toBeTruthy();
			expect(!text.includes("upstream-only.txt"), `show must not count parent changes pulled in by the sync as this department's changes: ${text}`).toBeTruthy();
			expect(wt.listChangedFiles(deptWt.path, wt.reviewBaseOf(deptWt)).join(","), "the changed-files list should likewise contain only this worktree's own files").toBe("dept-own.txt");
			wt.removeWorktree(deptWt, { force: true });
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("department main branch lost-and-recovered: a stale record with no unmerged commits is cleaned up and rebuilt automatically, while unmerged commits or dependent children make it safely refuse", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dept-stale-recover");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			// 1) An empty department main-branch dir was deleted but the index remains -> ensureDepartmentWorktree should clean the lost record and rebuild instead of hanging
			const first = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(first.ok && first.created, `the first creation should succeed: ${first.message}`).toBeTruthy();
			rmSync(first.record.path, { recursive: true, force: true });
			expect(!existsSync(first.record.path) && rt.departmentWorktreeOf("研发部"), "precondition: the directory is deleted but the index remains").toBeTruthy();

			const rebuilt = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(rebuilt.ok && rebuilt.created && existsSync(rebuilt.record.path), `a lost empty record should be cleaned up and rebuilt automatically: ${rebuilt.message}`).toBeTruthy();

			// 2) The branch already has unmerged commits and the dir was deleted -> never silently delete the branch; refuse safely and keep the branch
			writeFileSync(join(rebuilt.record.path, "precious.txt"), "keep\n", "utf8");
			wt.git(rebuilt.record.path, ["add", "precious.txt"]);
			wt.git(rebuilt.record.path, ["commit", "-q", "-m", "precious dept work"]);
			rmSync(rebuilt.record.path, { recursive: true, force: true });

			const refusedCommit = rt.ensureDepartmentWorktree("研发部");
			expect(!refusedCommit.ok && refusedCommit.message.includes("refusing to overwrite-rebuild"), `with unmerged commits it should refuse to overwrite: ${refusedCommit.message}`).toBeTruthy();
			expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${rebuilt.record.branch}`]).ok, "an unmerged branch must not be deleted").toBeTruthy();

			// After a forced drop cleanup it should be possible to build it again
			const dropped = rt.discardWorktree(rebuilt.record.taskId, { force: true });
			expect(dropped.ok, `force-clearing the lost record should succeed: ${dropped.message}`).toBeTruthy();
			const third = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(third.ok && third.created && existsSync(third.record.path), `after the force clear it should be creatable again: ${third.message}`).toBeTruthy();

			// 3) Subordinate task worktrees still depend on it and the department dir was deleted -> refuse a direct rebuild
			const child = isolateOf(internals(rt).worktrees.isolateFor("t-dep-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(child.isolation && child.record.parentTaskId === third.record.taskId, "precondition: the child task should hang under the department main branch").toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			rmSync(third.record.path, { recursive: true, force: true });
			const refusedDep = rt.ensureDepartmentWorktree("研发部");
			expect(!refusedDep.ok && refusedDep.message.includes("dependent worktree") && refusedDep.message.includes("t-dep-child"), `with a dependent child it should refuse to rebuild: ${refusedDep.message}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("nested merge target locking: merging is refused while the target worktree is exclusively in use, and shared locks of a resident manager stay compatible", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-merge-target-lock");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const ensured = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(ensured.ok, ensured.message).toBeTruthy();
			const deptWt = ensured.record;

			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-lock-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, "a child task should be based on the department main branch").toBeTruthy();
			writeFileSync(join(iso.record.path, "locked.txt"), "ok\n", "utf8");
			await internals(rt).worktrees.releaseWorktree("w1");

			// 1) The target worktree is exclusively locked elsewhere -> merging the subtask must be refused at once without breaking any scene
			const deptLock = wt.worktreeLockFile(dir, deptWt.taskId);
			const releaseExclusive = wt.acquireWorktreeLock(deptLock, "exclusive");
			try {
				const busy = rt.mergeWorktree("t-lock-child", { targetDir: deptWt.path });
				expect(!busy.ok && busy.message.includes("the merge target worktree") && busy.message.includes(deptWt.taskId), `an exclusive target lock should block the merge: ${busy.message}`).toBeTruthy();
				expect(rt.worktreeOf("t-lock-child") && !existsSync(join(deptWt.path, "locked.txt")), "after the refusal the child and the department directory should stay intact").toBeTruthy();
			} finally {
				releaseExclusive();
			}

			// 2) The manager resides on the department worktree with a shared lock -> the subtask merge adds a compatible shared lock and succeeds
			expect(!(await rt.bindMemberWorktree("m1", deptWt)), "m1 should reside in the department worktree under a shared lock").toBeTruthy();
			const ok = rt.mergeWorktree("t-lock-child", { targetDir: deptWt.path });
			expect(ok.ok && readFileSync(join(deptWt.path, "locked.txt"), "utf8").trim() === "ok", `it should stay compatible with the resident manager's shared lock: ${ok.message}`).toBeTruthy();
			expect(!rt.worktreeOf("t-lock-child"), "after the merge the child task worktree should be cleaned up").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("linear department preview stays a preview during an in-progress rebase and omits the detached-HEAD switch-back hint", () => {
	const dir = freshRepo("wt-linear-preview-rebase");
	try {
		const deptId = wt.departmentWorktreeId("eng");
		const record = wt.createWorktree({
			root: dir,
			taskId: deptId,
			kind: "department",
			department: "eng",
			owner: "boss",
			assigner: "boss",
		});
		execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: dir });
		mkdirSync(join(dir, ".git", "rebase-merge"), { recursive: true });
		try {
			const preview = previewDepartmentLinearUnits({ targetDir: dir, deptRecord: record, departmentName: "eng" });
			expect(preview.error ?? "", "the preview must not emit the detached-HEAD branch refusal")
				.not.toContain("detached HEAD");
			expect(preview.error ?? "", "the preview must not tell the reader to switch back to a branch")
				.not.toContain("switch back to");
			expect(preview.text, "the unfinished rebase stays visible through the target precondition")
				.toContain("Target: pending rebase");
			expect(preview.text, "the preview text must not carry the misleading switch-back hint")
				.not.toContain("switch back to");
		} finally {
			rmSync(join(dir, ".git", "rebase-merge"), { recursive: true, force: true });
			execFileSync("git", ["checkout", "main"], { cwd: dir });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("empty legacy baseline refuses with an explicit missing-baseline message instead of blank branch wording", () => {
	const dir = freshRepo("wt-empty-baseline");
	try {
		const rootRefusal = wt.checkMergeTargetBranch(dir, "", false);
		expect(rootRefusal?.en, "an empty baseline must not render blank branch wording").toContain("no baseline branch record");
		expect(rootRefusal?.en ?? "").not.toContain("the baseline is  ");
		expect(rootRefusal?.zh ?? "").toContain("缺少基线分支记录");
		const nestedRefusal = wt.checkMergeTargetBranch(dir, "   ", true);
		expect(nestedRefusal?.en ?? "").toContain("parent department worktree");
		expect(nestedRefusal?.en ?? "").toContain("no baseline branch record");

		const deptId = wt.departmentWorktreeId("eng");
		const record = wt.createWorktree({
			root: dir,
			taskId: deptId,
			kind: "department",
			department: "eng",
			owner: "boss",
			assigner: "boss",
		});
		const preview = previewDepartmentLinearUnits({
			targetDir: dir,
			deptRecord: { ...record, base: "" },
			departmentName: "eng",
		});
		expect(preview.ok, `a base-less legacy record must be refused in the linear preview: ${preview.error}`).toBe(false);
		expect(preview.error ?? "").toContain("no baseline branch record");
		expect(preview.text).not.toContain("the baseline is  ");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("department auto-checkpoint inherits uncommitted dept-* changes cleanly into parallel subordinate branches without merge conflicts, honors includeDeptChanges: false opt-out, and never touches the root repo", async () => {
	const { ensureDirs, hireMembers, loadTeam, saveTeam } = __load2;
	const dir = freshRepo("wt-dept-auto-cp");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
			{ name: "w1", codename: "Yan", role: "worker", department: "eng" },
			{ name: "w2", codename: "Kai", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const ensured = okOf(rt.ensureDepartmentWorktree("eng", { owner: "m1" }));
			expect(ensured.ok, ensured.message).toBeTruthy();
			const deptPath = ensured.record.path;

			// 1) Manager leaves uncommitted scaffolding in `dept-eng`: default `autoCheckpointBase` commits an internal
			//    checkpoint on `dept-eng` so both parallel worker branches inherit it cleanly without merge/writeScope conflicts.
			writeFileSync(join(deptPath, "shared-scaffold.ts"), "export const scaffold = 1;\n", "utf8");
			const wf1 = rt.ensureWorkflowWorktree("wf-sub-1", {
				owner: "m1",
				ownerDepartment: "eng",
				assigner: "m1",
				autoCheckpointBase: true,
			});
			const wf2 = rt.ensureWorkflowWorktree("wf-sub-2", {
				owner: "m1",
				ownerDepartment: "eng",
				assigner: "m1",
				autoCheckpointBase: true,
			});
			expect(wf1.ok && wf2.ok).toBe(true);
			if (!wf1.ok || !wf2.ok) return;
			expect(wf1.warning, `auto-checkpointed dept should not emit dirty-base warning: ${wf1.warning}`).toBeUndefined();
			expect(readFileSync(join(wf1.record.path, "shared-scaffold.ts"), "utf8")).toBe("export const scaffold = 1;\n");
			expect(readFileSync(join(wf2.record.path, "shared-scaffold.ts"), "utf8")).toBe("export const scaffold = 1;\n");

			// Each parallel worker edits its own file and merges cleanly back into `dept-eng` with ZERO conflict!
			writeFileSync(join(wf1.record.path, "w1.ts"), "export const w1 = 1;\n", "utf8");
			writeFileSync(join(wf2.record.path, "w2.ts"), "export const w2 = 2;\n", "utf8");
			const m1 = rt.mergeWorktree("wf-sub-1");
			const m2 = rt.mergeWorktree("wf-sub-2");
			expect(m1.ok, m1.message).toBe(true);
			expect(m2.ok, m2.message).toBe(true);
			expect(readFileSync(join(deptPath, "shared-scaffold.ts"), "utf8")).toBe("export const scaffold = 1;\n");
			expect(readFileSync(join(deptPath, "w1.ts"), "utf8")).toBe("export const w1 = 1;\n");
			expect(readFileSync(join(deptPath, "w2.ts"), "utf8")).toBe("export const w2 = 2;\n");

			// 2) Opt-out (`autoCheckpointBase: false`): leaves dirty file uncommitted on `dept-eng`, omits it from branch, and warns.
			writeFileSync(join(deptPath, "wip-untracked.ts"), "export const wip = true;\n", "utf8");
			const wfOptOut = rt.ensureWorkflowWorktree("wf-sub-optout", {
				owner: "m1",
				ownerDepartment: "eng",
				assigner: "m1",
				autoCheckpointBase: false,
			});
			expect(wfOptOut.ok).toBe(true);
			if (!wfOptOut.ok) return;
			expect(existsSync(join(wfOptOut.record.path, "wip-untracked.ts"))).toBe(false);
			expect(wfOptOut.warning).toContain("wip-untracked.ts");
			expect(wt.dirtyProjectFiles(deptPath).files).toContain("wip-untracked.ts");

			// 3) Root main directory is NEVER auto-checkpointed even when `autoCheckpointBase: true`.
			writeFileSync(join(dir, "root-wip.txt"), "do not commit\n", "utf8");
			const bossWf = rt.ensureWorkflowWorktree("wf-boss-root", {
				owner: "boss",
				ownerDepartment: "",
				assigner: "boss",
				autoCheckpointBase: true,
			});
			expect(bossWf.ok).toBe(true);
			if (!bossWf.ok) return;
			expect(existsSync(join(bossWf.record.path, "root-wip.txt"))).toBe(false);
			expect(bossWf.warning).toContain("root-wip.txt");
			expect(wt.dirtyProjectFiles(dir).files).toContain("root-wip.txt");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
