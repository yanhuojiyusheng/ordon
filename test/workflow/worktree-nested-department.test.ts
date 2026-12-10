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

/** Manager receipt records: the case uses them to check the escalation conversation content. */
type Reply = { actor: string; text: string };
/** Member-dir occupancy callback records: the case uses them to check park/release order and target dirs. */
type DirOp = { op: string; member: string; targetDir?: string; expectedDir?: string };
/** The member tool array is a union of `ToolDefinition`s; the case only needs one callable signature by name. */
type CallableMemberTool = { execute(id: string, params: { action: string }): Promise<{ isError?: boolean }> };

it("nested-worktree：部门主分支懒建、嵌套子任务 merge 进部门主分支、syncWorktree 拉齐上级基线与冲突保留", async () => {
	expect(wt.departmentWorktreeId("eng"), "ASCII 短部门名应生成可读 dept-eng").toBe("dept-eng");
	expect(wt.departmentWorktreeId("研发部"), "不同中文部门名不得发生 slug 碰撞").not.toBe(wt.departmentWorktreeId("质量部"));
	expect(/^dept-u-[a-f0-9]{12}$/.test(wt.departmentWorktreeId("研发部")), `中文部门名应生成纯 ASCII 哈希 ID：${wt.departmentWorktreeId("研发部")}`).toBeTruthy();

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
		expect(wt.isDepartmentWorktree(deptRec) && !deptRec.parentPath, "一级部门主分支应记录 kind=department 且直属根仓").toBeTruthy();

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
		expect(childRec.base === deptRec.branch && childRec.parentPath === deptRec.path && childRec.parentTaskId === deptId, `子任务工作树应以部门主分支为基线：${JSON.stringify(childRec)}`).toBeTruthy();

		// After reloading the index from disk, kind / parentPath / parentTaskId are still there
		const reloaded = wt.loadWorktrees(dir);
		const loadedDept = reloaded.find((r) => r.taskId === deptId);
		const loadedChild = reloaded.find((r) => r.taskId === "t-worker-1");
		expect(loadedDept?.kind === "department" && loadedChild?.parentPath === deptRec.path && loadedChild?.parentTaskId === deptId, "loadWorktrees 应完整恢复嵌套字段").toBeTruthy();

		// 3) The worker edits files and the manager merges them into the department main branch (the root main branch is untouched at this point!)
		writeFileSync(join(childRec.path, "dept-feature.txt"), "from worker\n", "utf8");
		const mergedChild = wt.mergeWorktree(childRec);
		expect(mergedChild.ok, `子任务应成功合并进部门主分支：${mergedChild.reason}`).toBeTruthy();
		expect(readFileSync(join(deptRec.path, "dept-feature.txt"), "utf8").trim(), "改动应落在部门工作树").toBe("from worker");
		expect(!existsSync(join(dir, "dept-feature.txt")), "未合入根主分支前，主目录不得被改动").toBeTruthy();
		wt.removeWorktree(childRec);

		// 4) The root main branch moves forward (no conflicting files) -> syncWorktree catches up to the upstream baseline
		writeFileSync(join(dir, "root-update.txt"), "root v2\n", "utf8");
		execFileSync("git", ["add", "root-update.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "root update"], { cwd: dir });

		const synced = wt.syncWorktree(deptRec);
		expect(synced.ok && synced.alreadyUpToDate === false, `syncWorktree 应拉齐上级提交：${JSON.stringify(synced)}`).toBeTruthy();
		expect(readFileSync(join(deptRec.path, "root-update.txt"), "utf8").trim(), "部门工作树应拿到上级最新提交").toBe("root v2");
		const syncedAgain = wt.syncWorktree(deptRec);
		expect(syncedAgain.ok && syncedAgain.alreadyUpToDate === true, "再次 sync 应直接报告 alreadyUpToDate").toBeTruthy();

		// 5) Upstream and the department edit the same line to force a conflict -> syncWorktree does not abort and keeps the conflict scene inside the department worktree
		writeFileSync(join(deptRec.path, "shared.txt"), "dept line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: deptRec.path });
		execFileSync("git", ["commit", "-m", "dept shared"], { cwd: deptRec.path });

		writeFileSync(join(dir, "shared.txt"), "root line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "root shared"], { cwd: dir });

		const conflictSync = wt.syncWorktree(deptRec);
		expect(!conflictSync.ok && conflictSync.conflicting?.includes("shared.txt"), `冲突时应保留现场并列出冲突文件：${JSON.stringify(conflictSync)}`).toBeTruthy();
		expect(wt.pendingGitState(deptRec.path)?.kind, "部门工作树应保留 MERGE_HEAD 供部长自解").toBe("merge");
		expect(!wt.pendingGitState(dir), "根主目录必须保持干净").toBeTruthy();

		// The manager resolves the conflict and commits inside the department worktree, then boss merges the department main branch into the root main branch and cleans up
		writeFileSync(join(deptRec.path, "shared.txt"), "resolved line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: deptRec.path });
		execFileSync("git", ["commit", "--no-edit"], { cwd: deptRec.path });

		const mergedDept = wt.mergeWorktree(deptRec);
		expect(mergedDept.ok, `解冲突后部门主分支应顺利合入根主分支：${mergedDept.reason}`).toBeTruthy();
		expect(readFileSync(join(dir, "dept-feature.txt"), "utf8").trim(), "部门产物应进入根主分支").toBe("from worker");
		expect(readFileSync(join(dir, "shared.txt"), "utf8").trim(), "部门解冲突结果应进入根主分支").toBe("resolved line");
		wt.removeWorktree(deptRec);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("nested-worktree 协调与部长工具：init/懒建部门主分支、部长 merge 仅限本部门主分支、拒绝自合上级、sync 与 boss 终合", async () => {
	const { createMemberTools } = __load1;
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-coord-nested");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "w2", codename: "顾青", role: "worker", department: "前端组" },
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
				"成员 worktree 工具",
			) as unknown as CallableMemberTool;
			const initCall = await m1WtTool.execute("wt-init", { action: "init" });
			expect(!initCall.isError && emitted.length === 1 && emitted[0]?.action === "init", "init 应提交 worktree init 事件").toBeTruthy();
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, recordOf(emitted[0], "init 事件"));
			const l1Wt = recordOf(rt.departmentWorktreeOf("研发部"), "部门主分支");
			expect(l1Wt && existsSync(l1Wt.path), `init 后应建立研发部主分支工作树：${replies.at(-1)?.text}`).toBeTruthy();

			// 2) A second-level sub-department (front-end group) init takes the parent department (research) main branch as its baseline
			await internals(rt).delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-l2-init", generation: 1, action: "init" });
			const l2Wt = recordOf(rt.departmentWorktreeOf("前端组"), "部门主分支");
			expect(l2Wt && l2Wt.base === l1Wt.branch && l2Wt.parentPath === l1Wt.path, `二级部门主分支应以一级部门主分支为基线：${JSON.stringify(l2Wt)}`).toBeTruthy();

			// 3) The front-end group dispatches an isolated task to w2 -> it automatically uses the front-end group main branch as the baseline
			const isoW2 = isolateOf(internals(rt).worktrees.isolateFor("t-w2-ui", "w2", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m2"));
			expect(isoW2.isolation && isoW2.record.base === l2Wt.branch && isoW2.record.parentPath === l2Wt.path, `w2 隔离任务应自动切自前端组主分支：${JSON.stringify(isoW2)}`).toBeTruthy();
			writeFileSync(join(isoW2.record.path, "ui.txt"), "ui done\n", "utf8");
			internals(rt).worktrees.releaseAllLocks();

			// 4) The front-end group manager m2 merges w2 into the front-end group main branch; m2 trying to self-merge that branch is refused outright
			await internals(rt).delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-m2-merge", generation: 1, action: "merge", taskId: "t-w2-ui" });
			expect(replies.at(-1)?.text.includes("merged back into") && readFileSync(join(l2Wt.path, "ui.txt"), "utf8").trim() === "ui done", `m2 应将 w2 合入前端组主分支：${replies.at(-1)?.text}`).toBeTruthy();
			expect(!existsSync(join(l1Wt.path, "ui.txt")) && !existsSync(join(dir, "ui.txt")), "未逐级上报合并前，上级与根仓不受影响").toBeTruthy();

			await internals(rt).delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-m2-self", generation: 1, action: "merge", taskId: l2Wt.taskId });
			expect(replies.at(-1)?.text.includes("Refused:") && replies.at(-1)?.text.includes("report"), `部长严禁自行合入本部门主分支：${replies.at(-1)?.text}`).toBeTruthy();

			// 5) Research manager m1 merges the front-end group main branch into the research main branch and catches up with the root repo
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-m1-merge-l2", generation: 1, action: "merge", taskId: l2Wt.taskId });
			expect(replies.at(-1)?.text.includes("merged back into") && readFileSync(join(l1Wt.path, "ui.txt"), "utf8").trim() === "ui done", `m1 应将前端组合入研发部主分支：${replies.at(-1)?.text}`).toBeTruthy();
			expect(!rt.departmentWorktreeOf("前端组"), "前端组合并进研发部后应自动清理").toBeTruthy();

			writeFileSync(join(dir, "root-base.txt"), "upstream\n", "utf8");
			execFileSync("git", ["add", "root-base.txt"], { cwd: dir });
			execFileSync("git", ["commit", "-m", "upstream"], { cwd: dir });
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-m1-sync", generation: 1, action: "sync" });
			expect(replies.at(-1)?.text.includes("synced ") && readFileSync(join(l1Wt.path, "root-base.txt"), "utf8").trim() === "upstream", `m1 sync 应拉齐根主分支更新：${replies.at(-1)?.text}`).toBeTruthy();

			// 6) boss does the final merge of the research main branch into the root main branch with automatic cleanup (releasing the resident manager's dir occupancy first)
			const releaseWarn = await rt.releaseWorktreeHolders(l1Wt.taskId);
			expect(!releaseWarn, `释放研发部主分支占用应成功：${releaseWarn}`).toBeTruthy();
			const finalMerge = rt.mergeWorktree(l1Wt.taskId);
			expect(finalMerge.ok, `boss 应成功合并研发部主分支：${finalMerge.message}`).toBeTruthy();
			expect(readFileSync(join(dir, "ui.txt"), "utf8").trim(), "最终产物应合入根主分支").toBe("ui done");
			expect(!rt.departmentWorktreeOf("研发部"), "研发部主分支合入根主分支后应自动清理").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("manager 写权限与目录守卫：拥有 write/edit，未入部门 worktree 时硬拦改写 git 根仓，切入部门 worktree 与非 git 仓放行", async () => {
	const { ROLE_TOOLS } = __load3;
	const { checkWorktreeToolCall, MANAGER_ROOT_WRITE_BLOCK_REASON } = __load4;
	const { createWorktreeTool } = __load5;
	const { ensureDirs } = __load2;

	expect(ROLE_TOOLS.manager.includes("write") && ROLE_TOOLS.manager.includes("edit"), "manager 应拥有 write 与 edit 工具").toBeTruthy();

	const dir = freshRepo("wt-mgr-write-guard");
	const { dir: nonGitDir } = freshProject("steward-nongit-mgr");
	try {
		// 1) Without having switched into an isolated worktree, a manager writing a git repo-root file is blocked outright; writes to /tmp or outside a git repo pass
		const blockedRoot = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(dir, "README.md") } },
			dir,
			{ isolated: false, role: "manager" },
		);
		expect(blockedRoot?.block === true && blockedRoot.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, `git 根仓应拦 manager 直接 write：${JSON.stringify(blockedRoot)}`).toBeTruthy();

		const okOutside = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(nonGitDir, "mgr-scratch.txt") } },
			dir,
			{ isolated: false, role: "manager" },
		);
		expect(!okOutside, "写仓库外临时目录不应被拦").toBeTruthy();

		const okNonGit = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: join(nonGitDir, "notes.txt") } },
			nonGitDir,
			{ isolated: false, role: "manager" },
		);
		expect(!okNonGit, "非 git 仓库应允许 manager 直接 edit").toBeTruthy();

		// 2) After creating the research main branch and switching in, the manager is bound to the department worktree and may freely write inside it but still must not write the repo root; a boss merge releases the manager's occupancy automatically
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "林舟", role: "manager", department: "研发部" }]);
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
			const deptWt = recordOf(rt.departmentWorktreeOf("研发部"), "部门主分支");
			expect(deptWt && dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === deptWt.path), `init 后应将 m1 绑定进部门工作树：${JSON.stringify(dirOps)}`).toBeTruthy();

			const okInDept = checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(deptWt.path, "hotfix.txt") } },
				deptWt.path,
				{ isolated: true, role: "manager" },
			);
			expect(!okInDept, "切入部门工作树后应允许 manager 直接 write 部门内文件").toBeTruthy();

			const blockedEscape = checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(dir, "README.md") } },
				deptWt.path,
				{ isolated: true, role: "manager" },
			);
			expect(blockedEscape?.block, "切入部门工作树后仍必须拦截越界写根主目录").toBe(true);

			writeFileSync(join(deptWt.path, "hotfix.txt"), "mgr fix\n", "utf8");
			const bossWtTool = createWorktreeTool(() => rt);
			const merged = await bossWtTool.execute("boss-merge", { action: "merge", taskId: deptWt.taskId }, undefined, undefined, TOOL_CTX);
			expect(!merged.isError, `boss 合并部门主分支前应先释放部长绑定并成功合入：${contentText(merged)}`).toBeTruthy();
			expect(dirOps.some((d) => d.op === "release" && d.member === "m1" && d.expectedDir === deptWt.path), "boss 合并前应释放 m1 目录占用").toBeTruthy();
			expect(readFileSync(join(dir, "hotfix.txt"), "utf8").trim(), "部门工作树改动应进入根主分支").toBe("mgr fix");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(nonGitDir, { recursive: true, force: true });
	}
});

it("嵌套 worktree 下级依赖：父工作树仍是下级合并目标时拒绝 merge/drop（含 force）与 prune，批量丢弃由深到浅", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dependents-guard");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const ensured = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(ensured.ok, `应能懒建部门主分支：${ensured.message}`).toBeTruthy();
			const deptWt = ensured.record;
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应以部门主分支为基线：${JSON.stringify(iso)}`).toBeTruthy();
			writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
			await internals(rt).worktrees.releaseWorktree("w1");
			expect(internals(rt).worktrees.dependentWorktrees(deptWt.taskId).map((entry) => entry.taskId).join(","), "dependentWorktrees 应识别以部门主分支为合并目标的下级").toBe("t-child");

			// 1) With subordinates present: both merge and force drop must refuse, leaving the parent-child scene untouched
			const merged = rt.mergeWorktree(deptWt.taskId);
			expect(!merged.ok && merged.message.includes("dependent worktree") && merged.message.includes("t-child"), `应因下级依赖拒绝合并：${merged.message}`).toBeTruthy();
			const dropped = rt.discardWorktree(deptWt.taskId, { force: true });
			expect(!dropped.ok && dropped.message.includes("dependent worktree"), `force drop 也不得留下孤儿下级：${dropped.message}`).toBeTruthy();
			expect(existsSync(deptWt.path) && rt.worktreeOf("t-child"), "父子工作树都应原样保留").toBeTruthy();

			// 2) prune: an empty department main branch (no commits) must not be cleaned either while subordinates depend on it
			const pruned = rt.pruneWorktrees({ pruneOrphanBranches: true });
			expect(rt.departmentWorktreeOf("研发部") && pruned.kept.some((k) => k.taskId === deptWt.taskId && k.reason.includes("dependent worktrees")), `有下级依赖的部门主分支应被保留：${pruned.message}`).toBeTruthy();

			// 3) Once the subordinate is merged into the department main branch the dependency lifts and the department main branch can be merged into the root main branch level by level
			const childMerged = rt.mergeWorktree("t-child");
			expect(childMerged.ok && !rt.worktreeOf("t-child"), `下级应合入部门主分支：${childMerged.message}`).toBeTruthy();
			const deptMerged = rt.mergeWorktree(deptWt.taskId);
			expect(deptMerged.ok && readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", `部门主分支应合入根主分支：${deptMerged.message}`).toBeTruthy();

			// 4) Batch forced drop: from deepest to shallowest, so a parent worktree is never stopped by "still has subordinates"
			const again = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(again.ok, `应能重建部门主分支：${again.message}`).toBeTruthy();
			const iso2 = isolateOf(internals(rt).worktrees.isolateFor("t-child-2", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso2.isolation && iso2.record.parentTaskId === again.record.taskId, "第二个子任务应挂在新部门主分支下").toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			const all = rt.discardAllWorktrees({ force: true });
			expect(all.ok && all.failed.length === 0, `批量丢弃应全部成功：${all.message}`).toBeTruthy();
			expect(rt.worktreeList().length, "批量丢弃后不应残留工作树").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree 安全收尾入口：预检先于释放驻留成员、在途任务不被踢出、仅部门主分支释放部长、合并失败自动重绑", async () => {
	const { createWorktreeTool } = __load5;
	const { ensureDirs } = __load2;
	const { updateTasks } = __load6;
	const dir = freshRepo("wt-settle-guard");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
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
			const deptWt = recordOf(rt.departmentWorktreeOf("研发部"), "部门主分支");
			expect(deptWt && internals(rt).worktrees.isBound("m1"), `init 后 m1 应驻留部门工作树：${replies.at(-1)?.text}`).toBeTruthy();

			// 1) In-flight task: a mistaken boss merge / drop must be refused in the pre-check and never kick the worker out of its isolated dir first
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应以部门主分支为基线：${JSON.stringify(iso)}`).toBeTruthy();
			writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
			updateTasks(paths, () => [{ sessionId: "s", taskId: "t-child", target: "w1", text: "写子功能", sender: "m1", generation: 1, acceptedAt: Date.now() }]);
			dirOps.length = 0;
			const inflight = await boss({ action: "merge", taskId: "t-child" });
			expect(inflight.isError && contentText(inflight).includes("not finished yet"), `在途任务应被拒：${contentText(inflight)}`).toBeTruthy();
			const inflightDrop = await boss({ action: "drop", taskId: "t-child" });
			expect(inflightDrop.isError && contentText(inflightDrop).includes("not finished yet"), "drop 在途任务应被拒").toBeTruthy();
			expect(dirOps.length === 0 && internals(rt).worktrees.isBound("w1"), `被拒前不得释放在途 worker 的目录：${JSON.stringify(dirOps)}`).toBeTruthy();
			updateTasks(paths, () => []);
			await internals(rt).worktrees.releaseWorktree("w1");

			// 2) A subordinate dependency makes failure certain: refuse before releasing the manager
			dirOps.length = 0;
			const mergeDept = await boss({ action: "merge", taskId: deptWt.taskId });
			expect(mergeDept.isError && contentText(mergeDept).includes("dependent worktree"), `应因下级依赖拒绝合并：${contentText(mergeDept)}`).toBeTruthy();
			expect(!dirOps.some((d) => d.op === "release") && internals(rt).worktrees.isBound("m1"), `预检失败不得释放部长：${JSON.stringify(dirOps)}`).toBeTruthy();

			// 3) After the manager merges the subordinate, the dependency lifts
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-merge-child", generation: 1, action: "merge", taskId: "t-child" });
			expect(replies.at(-1)?.text.includes("merged back into") && !rt.worktreeOf("t-child"), `部长应把下级合入部门主分支：${replies.at(-1)?.text}`).toBeTruthy();

			// 4) Merge failure (the root main dir has uncommitted changes): the already released manager should be rebound into the department worktree automatically
			writeFileSync(join(dir, "README.md"), "dirty\n", "utf8");
			dirOps.length = 0;
			const failedMerge = await boss({ action: "merge", taskId: deptWt.taskId });
			expect(failedMerge.isError && contentText(failedMerge).includes("uncommitted changes"), `根目录脏时合并应失败：${contentText(failedMerge)}`).toBeTruthy();
			expect(dirOps.some((d) => d.op === "release" && d.member === "m1") &&
					dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === deptWt.path) &&
					internals(rt).worktrees.isBound("m1"), `合并失败后应把部长重绑回部门工作树：${JSON.stringify(dirOps)}`).toBeTruthy();

			// 5) Merge succeeds after the cleanup: the department main branch is cleaned and the manager no longer resides there
			writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
			const finalMerge = await boss({ action: "merge", taskId: deptWt.taskId });
			expect(!finalMerge.isError && readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", `清理后应逐级合入根主分支：${contentText(finalMerge)}`).toBeTruthy();
			expect(!rt.departmentWorktreeOf("研发部") && !internals(rt).worktrees.isBound("m1"), "合入成功后部门主分支应清理、部长不再驻留").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("嵌套 worktree：解散仍有部门主分支的部门时保留现场并提示下级依赖与收尾方式", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dissolve-notice");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mc", codename: "子部长", role: "manager", department: "c" },
			{ name: "wc", codename: "子成员", role: "worker", department: "c" },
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
			expect(child.ok, `子部门主分支应连同父部门一起懒建：${child.message}`).toBeTruthy();
			const parent = recordOf(rt.departmentWorktreeOf("e"), "部门主分支");
			expect(parent && child.record.parentTaskId === parent.taskId, "子部门主分支应挂在父部门主分支下").toBeTruthy();
			const dissolved = await rt.suspendDepartment("e");
			expect(dissolved.ok, `解散空父部门应成功：${dissolved.message}`).toBeTruthy();
			expect(dissolved.message.includes("Department main-branch worktree") && dissolved.message.includes(parent.taskId) && dissolved.message.includes(child.record.taskId), `解散提示应说明保留的部门主分支与下级依赖：${dissolved.message}`).toBeTruthy();
			expect(existsSync(parent.path) && rt.worktreeOf(child.record.taskId), "解散不得自动删除部门主分支现场").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("manager bash 只读沙箱：git 仓内未驻留部门工作树时启用，驻留部门工作树或非 git 仓时解除", async () => {
	const { managerNeedsReadOnlyBash } = __load4;
	const dir = freshRepo("wt-mgr-bash-sandbox");
	const { dir: nonGitDir } = freshProject("steward-nongit-mgr-bash");
	try {
		expect(managerNeedsReadOnlyBash(dir), "git 根主目录里的 manager 应启用只读 bash").toBe(true);
		mkdirSync(join(dir, "sub"), { recursive: true });
		expect(managerNeedsReadOnlyBash(join(dir, "sub")), "git 仓子目录同样应启用只读 bash").toBe(true);
		expect(managerNeedsReadOnlyBash(dir, true), "持有部门工作树锁（已驻留）时应解除只读").toBe(false);
		const deptWt = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("研发部"), kind: "department", department: "研发部" });
		expect(managerNeedsReadOnlyBash(deptWt.path), "cwd 位于部门工作树时应解除只读").toBe(false);
		expect(managerNeedsReadOnlyBash(nonGitDir), "非 git 仓库没有部门主分支可切，不应启用只读").toBe(false);
		wt.removeWorktree(deptWt);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(nonGitDir, { recursive: true, force: true });
	}
});

it("部长常驻部门工作树：派活起跑前自动驻留、连续派活不再被复位回根主目录、重启后自动恢复；非部长不受影响", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-mgr-home");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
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
			rt.pool.runTask = async () => ({ status: "done", text: "已梳理" });
		};

		const dirOps: DirOp[] = [];
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		stubPool(rt, dirOps);
		let homePath = "";
		try {
			expect((await rt.ensureHomeWorktree("m1")).bound, "部门尚无主分支时部长没有常驻目录").toBe(false);
			const ensured = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(ensured.ok, `应能懒建部门主分支：${ensured.message}`).toBeTruthy();
			homePath = ensured.record.path;
			expect((await rt.ensureHomeWorktree("w1")).bound === false && !internals(rt).worktrees.isBound("w1"), "非部长不应被驻留进部门工作树").toBeTruthy();

			// 1) Dispatching while not resident (after a restart/pause): park on the department worktree automatically before starting
			await rt.talk("m1", "梳理部门计划");
			await rt.settlePending();
			expect(dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === homePath) && internals(rt).worktrees.isBound("m1"), `派活起跑前应把部长驻留进部门工作树：${JSON.stringify(dirOps)}`).toBeTruthy();

			// 2) Consecutive dispatches: never reset back to the root main dir
			dirOps.length = 0;
			await rt.talk("m1", "继续推进");
			await rt.settlePending();
			expect(!dirOps.some((d) => d.op === "release" && d.member === "m1") && internals(rt).worktrees.isBound("m1"), `连续派活不得把部长复位回根主目录：${JSON.stringify(dirOps)}`).toBeTruthy();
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
			expect(internals(restarted).worktrees.isBound("m1") && restartOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === homePath), `重启后应自动恢复部长驻留：${JSON.stringify(restartOps)}`).toBeTruthy();
			expect(!internals(restarted).worktrees.isBound("w1"), "重启不应驻留非部长").toBeTruthy();
		} finally {
			await restarted.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门 worker 单路写任务：一律从部门主分支切出隔离 worktree（部长派活时懒建），boss 直属单写仍走主目录", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dept-solo-writer");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "d1", codename: "小王", role: "worker", department: "" },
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
			return { status: "done", text: "已完成修改" };
		};
		try {
			expect(internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "m1"), "部长派给本部门 worker 的写任务应强制部门隔离").toBe(true);
			expect(internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "boss"), "部门尚无主分支且非部长派活时不强制").toBe(false);
			expect(internals(rt).worktrees.requiresDepartmentIsolation("d1", rt.team, "boss"), "boss 直属 worker 不受影响").toBe(false);

			// 1) The manager dispatches a writing task to its department's only worker (no other writers, isolate not passed)
			const deptTask = await rt.createTask("w1", "实现部门功能", "m1");
			await rt.settlePending();
			const deptWt = recordOf(rt.departmentWorktreeOf("研发部"), "部门主分支");
			const taskWt = recordOf(rt.worktreeOf(deptTask.taskId), "任务工作树");
			expect(deptWt && taskWt, `应懒建部门主分支并为任务建隔离 worktree：${JSON.stringify({ deptWt, taskWt })}`).toBeTruthy();
			expect(taskWt.parentTaskId === deptWt.taskId && taskWt.base === deptWt.branch, `任务 worktree 应以部门主分支为基线：${JSON.stringify(taskWt)}`).toBeTruthy();
			expect(runDirs.some((d) => d.member === "w1" && d.targetDir === taskWt.path), `worker 应在任务 worktree 里执行：${JSON.stringify(runDirs)}`).toBeTruthy();
			expect(!existsSync(join(dir, "feature.txt")), "部门 worker 的改动不得落到根主目录").toBeTruthy();

			// 2) When the department main branch already exists, a department worker's writing task uses it as the baseline even when boss is the dispatcher
			expect(internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "boss"), "部门已有主分支时一律强制部门隔离").toBe(true);

			// 3) A boss-direct worker with a single writing task: still takes the main-dir fast path
			const directTask = await rt.createTask("d1", "改直属文档", "boss");
			await rt.settlePending();
			expect(!rt.worktreeOf(directTask.taskId), "boss 直属单写不应建隔离 worktree").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门基线隔离的脏目录告警：检查部门工作树而非根主目录", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dept-dirty-warning");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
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
			expect(clean.isolation && clean.record.parentTaskId === ensured.record.taskId, "应以部门主分支为基线").toBeTruthy();
			expect(!clean.warning, `部门工作树干净时不应告警：${clean.warning}`).toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			writeFileSync(join(dir, "README.md"), "hello\n", "utf8");

			// 2) The manager has uncommitted changes in the department worktree: the warning should point at the department worktree
			writeFileSync(join(ensured.record.path, "mgr-wip.txt"), "wip\n", "utf8");
			const dirty = isolateOf(internals(rt).worktrees.isolateFor("t-dirty-2", "w1", rt.team, verdict, undefined, "m1"));
			expect(dirty.isolation && dirty.warning?.includes("department main-branch worktree") && dirty.warning.includes("mgr-wip.txt") && !dirty.warning.includes("main directory has uncommitted changes"), `应告警部门工作树的未提交改动：${dirty.warning}`).toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree show 审查基线：sync 拉齐上级后 diff 只含本工作树自己的改动", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-review-base");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const deptWt = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("研发部"), kind: "department", department: "研发部" });
			expect(wt.reviewBaseOf(deptWt), "未 sync 时审查基线应等于创建基线").toBe(deptWt.baseCommit);

			writeFileSync(join(deptWt.path, "dept-own.txt"), "dept\n", "utf8");
			wt.git(deptWt.path, ["add", "dept-own.txt"]);
			wt.git(deptWt.path, ["commit", "-q", "-m", "dept own"]);
			writeFileSync(join(dir, "upstream-only.txt"), "upstream\n", "utf8");
			wt.git(dir, ["add", "upstream-only.txt"]);
			wt.git(dir, ["commit", "-q", "-m", "upstream"]);
			const synced = wt.syncWorktree(deptWt);
			expect(synced.ok && !synced.alreadyUpToDate, `前置：sync 应拉齐上级：${JSON.stringify(synced)}`).toBeTruthy();
			expect(wt.reviewBaseOf(deptWt), "sync 后审查基线应前移到 merge-base").not.toBe(deptWt.baseCommit);

			const shown = rt.inspectWorktree(deptWt.taskId);
			const text = `${shown.message}\n${shown.diff ?? ""}`;
			expect(shown.ok && text.includes("dept-own.txt"), `show 应包含本部门改动：${text}`).toBeTruthy();
			expect(!text.includes("upstream-only.txt"), `show 不应把 sync 进来的上级改动算作本部门改动：${text}`).toBeTruthy();
			expect(wt.listChangedFiles(deptWt.path, wt.reviewBaseOf(deptWt)).join(","), "改动清单同样只应包含本工作树自己的文件").toBe("dept-own.txt");
			wt.removeWorktree(deptWt, { force: true });
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门主分支失联恢复：无未合入提交的残留记录自动清理重建，有未合入提交或下级依赖时安全拒绝", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-dept-stale-recover");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			// 1) An empty department main-branch dir was deleted but the index remains -> ensureDepartmentWorktree should clean the lost record and rebuild instead of hanging
			const first = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(first.ok && first.created, `首次建立应成功：${first.message}`).toBeTruthy();
			rmSync(first.record.path, { recursive: true, force: true });
			expect(!existsSync(first.record.path) && rt.departmentWorktreeOf("研发部"), "前置：目录已删但索引仍在").toBeTruthy();

			const rebuilt = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(rebuilt.ok && rebuilt.created && existsSync(rebuilt.record.path), `失联空记录应自动清理并重建：${rebuilt.message}`).toBeTruthy();

			// 2) The branch already has unmerged commits and the dir was deleted -> never silently delete the branch; refuse safely and keep the branch
			writeFileSync(join(rebuilt.record.path, "precious.txt"), "keep\n", "utf8");
			wt.git(rebuilt.record.path, ["add", "precious.txt"]);
			wt.git(rebuilt.record.path, ["commit", "-q", "-m", "precious dept work"]);
			rmSync(rebuilt.record.path, { recursive: true, force: true });

			const refusedCommit = rt.ensureDepartmentWorktree("研发部");
			expect(!refusedCommit.ok && refusedCommit.message.includes("refusing to overwrite-rebuild"), `有未合入提交时应拒绝覆盖：${refusedCommit.message}`).toBeTruthy();
			expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${rebuilt.record.branch}`]).ok, "未合入分支不得被删除").toBeTruthy();

			// After a forced drop cleanup it should be possible to build it again
			const dropped = rt.discardWorktree(rebuilt.record.taskId, { force: true });
			expect(dropped.ok, `强制清理失联记录应成功：${dropped.message}`).toBeTruthy();
			const third = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(third.ok && third.created && existsSync(third.record.path), `强制清理后应可重新建立：${third.message}`).toBeTruthy();

			// 3) Subordinate task worktrees still depend on it and the department dir was deleted -> refuse a direct rebuild
			const child = isolateOf(internals(rt).worktrees.isolateFor("t-dep-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(child.isolation && child.record.parentTaskId === third.record.taskId, "前置：子任务应挂在部门主分支下").toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			rmSync(third.record.path, { recursive: true, force: true });
			const refusedDep = rt.ensureDepartmentWorktree("研发部");
			expect(!refusedDep.ok && refusedDep.message.includes("dependent worktree") && refusedDep.message.includes("t-dep-child"), `有下级依赖时应拒绝重建：${refusedDep.message}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("嵌套合并目标加锁：目标工作树正被独占使用时拒绝合入，与驻留部长的共享锁兼容", async () => {
	const { ensureDirs } = __load2;
	const dir = freshRepo("wt-merge-target-lock");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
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
			expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, "子任务应以部门主分支为基线").toBeTruthy();
			writeFileSync(join(iso.record.path, "locked.txt"), "ok\n", "utf8");
			await internals(rt).worktrees.releaseWorktree("w1");

			// 1) The target worktree is exclusively locked elsewhere -> merging the subtask must be refused at once without breaking any scene
			const deptLock = wt.worktreeLockFile(dir, deptWt.taskId);
			const releaseExclusive = wt.acquireWorktreeLock(deptLock, "exclusive");
			try {
				const busy = rt.mergeWorktree("t-lock-child", { targetDir: deptWt.path });
				expect(!busy.ok && busy.message.includes("the merge target worktree") && busy.message.includes(deptWt.taskId), `目标独占锁应拦住合入：${busy.message}`).toBeTruthy();
				expect(rt.worktreeOf("t-lock-child") && !existsSync(join(deptWt.path, "locked.txt")), "被拒后子任务与部门目录应完好").toBeTruthy();
			} finally {
				releaseExclusive();
			}

			// 2) The manager resides on the department worktree with a shared lock -> the subtask merge adds a compatible shared lock and succeeds
			expect(!(await rt.bindMemberWorktree("m1", deptWt)), "m1 应以 shared 锁驻留部门工作树").toBeTruthy();
			const ok = rt.mergeWorktree("t-lock-child", { targetDir: deptWt.path });
			expect(ok.ok && readFileSync(join(deptWt.path, "locked.txt"), "utf8").trim() === "ok", `与驻留部长 shared 锁应兼容：${ok.message}`).toBeTruthy();
			expect(!rt.worktreeOf("t-lock-child"), "合入后子任务工作树应已清理").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
