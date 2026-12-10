import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/commands.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as __load3 from "../../src/rack/worktree-guard.ts";
import * as __load4 from "../../src/tools/boss/worktree.ts";
import * as __load5 from "../../src/workflow/task-history.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	contentText,
	freshProject,
	freshRepo,
	internals,
	isolateOf,
	okOf,
	reasonOf,
	recordOf,
	toolCtx,
} from "./_worktree-fixture.ts";
import { execFileSync, } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";


import * as __load1 from "../../src/team/team.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";

import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("departmentWorktreeId 边界：含大写防大小写碰撞，git 非法分支形态（.lock / .. / 尾点）走哈希且全部通过 git check-ref-format", () => {
	const dir = freshRepo("wt-dept-id-edge");
	try {
		expect(wt.departmentWorktreeId("eng"), "纯小写安全 ASCII 名保持可读").toBe("dept-eng");
		const upper = wt.departmentWorktreeId("Eng");
		expect(/^dept-u-[a-f0-9]{12}$/.test(upper) && upper.toLowerCase() !== wt.departmentWorktreeId("eng").toLowerCase(), `大小写不同部门名不得在大小写不敏感文件系统碰撞：${upper}`).toBeTruthy();
		for (const bad of ["ops.lock", "a..b", "eng.", "u-1234567890ab"]) {
			const id = wt.departmentWorktreeId(bad);
			expect(/^dept-u-[a-f0-9]{12}$/.test(id), `${bad} 应走哈希防非法分支或前缀碰撞，实际：${id}`).toBeTruthy();
			const branch = wt.worktreeBranch(id);
			expect(wt.git(dir, ["check-ref-format", "--branch", branch]).ok, `生成的分支名必须合法：${branch}`).toBeTruthy();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("嵌套合并驻留保护：部长本人 RPC 自合并放行，他人驻留与 CLI focus 不获豁免，drop 判据不变", async () => {
	const dir = freshRepo("wt-target-resident");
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
		const dirOps: Array<{ op: string; member: string; targetDir?: string; expectedDir?: string }> = [];
		rt.pool.setMemberDir = async (member: string, targetDir: string) => {
		dirOps.push({ op: "set", member, targetDir });
	};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		try {
			const dept = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(dept.ok, dept.message).toBeTruthy();
			const deptWt = dept.record;
			await rt.bindMemberWorktree("m1", deptWt);
			rt.tracker.begin("m1", "t-mgr-active");
			const makeChild = async (taskId: string, file: string) => {
				const iso = isolateOf(internals(rt).worktrees.isolateFor(taskId, "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
				expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应以部门主分支为基线：${JSON.stringify(iso)}`).toBeTruthy();
				writeFileSync(join(iso.record.path, file), `${file}\n`, "utf8");
				await internals(rt).worktrees.releaseWorktree("w1");
			};

			// 1) The manager is in flight and parked on the target department tree, but the requester is that same manager (verified RPC) -> a self-merge must pass
			await makeChild("t-nested-child", "child.txt");
			dirOps.length = 0;
			const selfMerge = await rt.settleWorktree("t-nested-child", "merge", { targetDir: deptWt.path, requester: "m1" });
			expect(selfMerge.ok && readFileSync(join(deptWt.path, "child.txt"), "utf8").trim() === "child.txt", `部长在途自合并应成功：${selfMerge.message}`).toBeTruthy();
			expect(!rt.worktreeOf("t-nested-child"), "自合并后子任务工作树应已清理").toBeTruthy();

			// 1b) Real entry: the manager merges a subordinate branch through member_rpc while in flight; the delivery carries the verified generation and its own token
			await makeChild("t-nested-child3", "child3.txt");
			const replies: string[] = [];
			internals(rt).delivery.replyToManager = async (_actor, text) => {
				void text;
				replies.push(text);
			};
			await internals(rt).delivery.handleMemberWorktree(
				{ name: "m1", generation: 1 },
				{ kind: "worktree", requestId: "r-self-merge", generation: 1, action: "merge", taskId: "t-nested-child3" },
			);
			expect(replies.at(-1)?.includes("merged back into") && readFileSync(join(deptWt.path, "child3.txt"), "utf8").trim() === "child3.txt", `部长在途经 delivery 自合并应成功：${replies.at(-1)}`).toBeTruthy();

			// 2) CLI front-end entry: the UI focus must not stand in for the requester identity (the old code took focus as the requester and let a self-merge through)
			await makeChild("t-nested-child2", "child2.txt");
			const { handleWorktreeCommand } = __load0;
			const cliNotices: Array<{ msg: string; level: string }> = [];
			const cliDeps = (focus: string) => ({
				ctx: {
					cwd: dir,
					ui: {
						notify: (msg: string, level: string) => {
							cliNotices.push({ msg, level });
						},
						confirm: async () => true,
					},
				},
				runtime: {
					focus,
					worktreeList: () => rt.worktreeList(),
					settleWorktree: (
						taskId: string,
						action: Parameters<StewardRuntime["settleWorktree"]>[1],
						options?: Parameters<StewardRuntime["settleWorktree"]>[2],
					) => rt.settleWorktree(taskId, action, options ?? {}),
					inspectWorktree: (taskId: string) => rt.inspectWorktree(taskId),
				},
			});
			dirOps.length = 0;
			for (const focus of ["m1", "w1"]) {
				cliNotices.length = 0;
				await handleWorktreeCommand(["merge", "t-nested-child2"], cliDeps(focus) as unknown as Parameters<typeof handleWorktreeCommand>[1]);
				expect(cliNotices.at(-1)?.level === "warning" && cliNotices.at(-1)?.msg.includes("refusing to merge"), `CLI focus=${focus} 不得绕过驻留保护：${JSON.stringify(cliNotices.at(-1))}`).toBeTruthy();
			}
			expect(!existsSync(join(deptWt.path, "child2.txt")), "CLI 被拒后目标部门树不得被改写").toBeTruthy();
			expect(dirOps.length, `CLI 被拒后不得释放任何驻留成员：${JSON.stringify(dirOps)}`).toBe(0);

			// 3) Someone else is in flight and parked on the same target department tree -> requester and parked member differ, so it must still refuse and not rewrite in place
			await rt.bindMemberWorktree("w1", deptWt);
			rt.tracker.begin("w1", "t-w1-active");
			dirOps.length = 0;
			const blockedMerge = await rt.settleWorktree("t-nested-child2", "merge", { targetDir: deptWt.path, requester: "m1" });
			expect(!blockedMerge.ok &&
					blockedMerge.message.includes("the merge target") &&
					blockedMerge.message.includes(deptWt.taskId) &&
					blockedMerge.message.includes("w1") &&
					blockedMerge.message.includes("still running or waiting"), `他人驻留时合入应拒绝并点名驻留者：${blockedMerge.message}`).toBeTruthy();
			expect(!existsSync(join(deptWt.path, "child2.txt")), "被拒的嵌套合并不得就地改写他人驻留目录").toBeTruthy();
			expect(dirOps.length, `被拒合并不得释放任何驻留成员：${JSON.stringify(dirOps)}`).toBe(0);

			// 4) The source-record side keeps its original predicate: dropping a target department tree (with a member parked there in flight) still refuses; the requester rule does not relax it
			const blockedDrop = await rt.settleWorktree(deptWt.taskId, "drop", { force: true, requester: "m1" });
			expect(!blockedDrop.ok && blockedDrop.message.includes("resident member(s)") && blockedDrop.message.includes("still running or waiting"), `drop 的驻留判据不得被 requester 放宽：${blockedDrop.message}`).toBeTruthy();
			cliNotices.length = 0;
			await handleWorktreeCommand(["drop", deptWt.taskId, "--force"], cliDeps("m1") as unknown as Parameters<typeof handleWorktreeCommand>[1]);
			expect(cliNotices.at(-1)?.level === "warning" && cliNotices.at(-1)?.msg.includes("resident member(s)"), `CLI 自身 drop 仍受原驻留约束：${JSON.stringify(cliNotices.at(-1))}`).toBeTruthy();
			expect(rt.worktreeOf("t-nested-child2") && rt.worktreeOf(deptWt.taskId), "被拒后两棵树都应保留").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("嵌套合入刷新 repo-map：未合并子 worktree 不进骨架，合入部门主分支后按实际目录刷新，合入根再刷新", async () => {
	const { ensureDirs } = __load1;
	const dir = freshRepo("wt-skeleton-nested");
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
			const dept = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(dept.ok, dept.message).toBeTruthy();
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-skel-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentPath === dept.record.path, "子任务应带 parentPath").toBeTruthy();
			writeFileSync(join(iso.record.path, "mod.ts"), "export function nestedOnly() { return 1; }\n", "utf8");
			await internals(rt).worktrees.releaseWorktree("w1");

			// 1) Merging a subtask that carries parentPath without an explicit targetDir -> it really merges into the department worktree:
			// unmerged worktrees are not scanned, but after the merge the map must be refreshed for the actual department dir.
			const mapFile = join(paths.root, "map.md");
			expect(!existsSync(mapFile), "未合并 worktree 不应提前写入根骨架").toBeTruthy();
			const nestedMerge = rt.mergeWorktree("t-skel-child");
			expect(nestedMerge.ok, nestedMerge.message).toBeTruthy();
			expect(existsSync(mapFile) && readFileSync(mapFile, "utf8").includes("nestedOnly"), "嵌套合入部门主分支后应按部门工作树刷新 map.md").toBeTruthy();

			// 2) Merging into the root main branch -> the root dir changed, so map.md should be refreshed
			const rootMerge = rt.mergeWorktree(dept.record.taskId);
			expect(rootMerge.ok, rootMerge.message).toBeTruthy();
			expect(existsSync(mapFile) && readFileSync(mapFile, "utf8").includes("nestedOnly"), "合入根主分支后应刷新 map.md").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P0 回归：驻留部长在途/等待时 settleWorktree 必须拒放且禁自 drop；含 .claim 部门名走哈希且 prune 不误删活目录", async () => {
	const { ensureDirs } = __load1;

	// 1) A lowercase ASCII department name containing .claim must take a hashed ID so pruneStaleWorktreeArtifacts cannot mistake it for placeholder debris
	const claimDeptId = wt.departmentWorktreeId("jwt.claim");
	expect(/^dept-u-[a-f0-9]{12}$/.test(claimDeptId), `含 .claim 的部门名必须走哈希 ID：${claimDeptId}`).toBeTruthy();

	const dir = freshRepo("wt-p0-active-claim");
	try {
		// Even for a live dir manually built with a .claim substring in its name (not ending in .claim), pruneStaleWorktreeArtifacts must not delete it by mistake
		const liveSubDir = join(stewardPaths(dir).root, "worktrees", "dept-jwt.claim-live");
		mkdirSync(liveSubDir, { recursive: true });
		writeFileSync(join(liveSubDir, "keep.txt"), "important\n", "utf8");
		wt.pruneStaleWorktreeArtifacts(dir);
		expect(existsSync(join(liveSubDir, "keep.txt")), "含 .claim 子串但非占位残骸后缀的目录绝不能被 pruneStaleWorktreeArtifacts 误删").toBeTruthy();
		rmSync(liveSubDir, { recursive: true, force: true });

		// 2) While a manager is in flight (running/waiting) and parked on the department main branch, settleWorktree(merge/drop) must refuse in the pre-check and never call releaseMemberDir; the manager dropping its own tree must be refused too
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "林舟", role: "manager", department: "eng" }]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		let releaseCalls = 0;
		const replies: string[] = [];
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {
			releaseCalls += 1;
			return { confirmed: true };
		};
		internals(rt).delivery.replyToManager = async (_actor, text) => {
			replies.push(text);
		};
		try {
			const dept = okOf(rt.ensureDepartmentWorktree("eng"));
			expect(dept.ok, dept.message).toBeTruthy();
			await rt.bindMemberWorktree("m1", dept.record);

			// running state: both merge/drop must be refused with 0 calls to releaseMemberDir
			rt.tracker.begin("m1", "t-mgr-active");
			const blockedMerge = await rt.settleWorktree(dept.record.taskId, "merge");
			expect(!blockedMerge.ok && blockedMerge.message.includes("still running or waiting") && releaseCalls === 0, `running 部长驻留时 merge 应拒绝且不踢人：${blockedMerge.message}`).toBeTruthy();
			const blockedDrop = await rt.settleWorktree(dept.record.taskId, "drop", { force: true });
			expect(!blockedDrop.ok && blockedDrop.message.includes("still running or waiting") && releaseCalls === 0, `running 部长驻留时 drop --force 应拒绝且不踢人：${blockedDrop.message}`).toBeTruthy();

			// waiting state: likewise refused, and nobody gets kicked out
			rt.tracker.observe("m1", { kind: "waiting" });
			const blockedWait = await rt.settleWorktree(dept.record.taskId, "merge");
			expect(!blockedWait.ok && blockedWait.message.includes("still running or waiting") && releaseCalls === 0, `waiting 部长驻留时 merge 应拒绝且不踢人：${blockedWait.message}`).toBeTruthy();

			// The manager itself dropping this department's main branch: refused
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-self-drop", generation: 1, action: "drop", taskId: dept.record.taskId });
			expect(replies.at(-1)?.includes("Refused:") && releaseCalls === 0, `部长不得自行 drop 本部门主分支：${replies.at(-1)}`).toBeTruthy();

			// Once the manager is idle, settleWorktree releases and cleans up normally
			rt.tracker.finish("m1");
			const okDrop = await rt.settleWorktree(dept.record.taskId, "drop");
			expect(okDrop.ok && releaseCalls === 1, `部长空闲后应正常释放并 drop：${okDrop.message} calls=${releaseCalls}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1/P2 回归：换任释放旧部长/绑定新部长、升任返工不泄漏部门锁、settle 失败不误回绑已离任部长", async () => {
	const { ensureDirs, saveTeamNow } = __load1;
	const dir = freshRepo("wt-p1-binding-lifecycle");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const dirOps: Array<{ op: string; member: string; targetDir?: string; expectedDir?: string }> = [];
		rt.pool.rebindRole = async () => true;
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async (member, targetDir) => {
			dirOps.push({ op: "set", member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		try {
			const dept = okOf(rt.ensureDepartmentWorktree("eng"));
			expect(dept.ok, dept.message).toBeTruthy();
			await rt.bindMemberWorktree("m1", dept.record);
			expect(internals(rt).worktrees.boundDirOf("m1"), "初始应绑定 m1").toBe(dept.record.path);

			// 1) Handover (dept lead): the old manager m1 must release the department worktree lock and dir, and the new manager w1 must be bound into the department worktree
			const leadRes = await rt.appointManager("eng", "w1");
			expect(leadRes.ok, leadRes.message).toBeTruthy();
			expect(!internals(rt).worktrees.isBound("m1"), "降职后的原部长 m1 必须已释放部门工作树绑定").toBeTruthy();
			expect(internals(rt).worktrees.boundDirOf("w1"), "新任部长 w1 应自动绑定进部门工作树").toBe(dept.record.path);

			// 2) After promotion the manager reworks an old task: prepareTaskWorkspace skips the home binding, releases the shared department lock first and then switches into the original isolated dir
			await internals(rt).worktrees.releaseWorktree("w1");
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-rework-leak", "w1", { ...rt.team, members: { ...rt.team.members, w1: { ...recordOf(rt.team.members.w1, "成员 w1"), role: "worker" as const } } }, { isolation: true, repo: dir, reason: "test" }, undefined, "boss"));
			expect(iso.isolation, "isolateFor 应建出隔离目录").toBeTruthy();
			await internals(rt).worktrees.releaseWorktree("w1");
			const cleanIso = rt.discardWorktree("t-rework-leak", { force: true });
			expect(cleanIso.ok, cleanIso.message).toBeTruthy();
			await rt.bindMemberWorktree("w1", dept.record);

			// 3) The manager is handed over / leaves during settleWorktree's release, and the later merge then fails (dirty main dir not committed) -> a departed manager must not be rebound to the department worktree
			writeFileSync(join(dir, "dirty-main.txt"), "dirty\n", "utf8");
			writeFileSync(join(dept.record.path, "dept-change.txt"), "change\n", "utf8");
			let simulatedFire = false;
			rt.pool.releaseMemberDir = async (member) => {
				if (!simulatedFire && member === "w1") {
					simulatedFire = true;
					// Simulate w1 having left the roster inside the release window (authoritative overwrite with saveTeamNow, bypassing saveTeam's union merge)
					const disk = loadTeam(paths);
					delete disk.members.w1;
					const onlyDept = recordOf(disk.departments[0], "部门记录");
					onlyDept.manager = "";
					onlyDept.members = ["m1"];
					saveTeamNow(paths, disk);
				}
				return { confirmed: true };
			};
			const failedMerge = await rt.settleWorktree(dept.record.taskId, "merge");
			expect(!failedMerge.ok, "主目录脏态应导致 merge 失败").toBeTruthy();
			expect(!internals(rt).worktrees.isBound("w1"), "已离任的 w1 在 settle 失败后绝不能被回绑留下幽灵锁").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1/P2 回归：settleAllWorktrees 释放常驻部长、失联部门目录 init 自解锁且 isolateFor 不回退根仓、并发 git 锁互斥与 detached HEAD 防护", async () => {
	const { ensureDirs } = __load1;
	const dir = freshRepo("wt-p1-p2-resilience");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const replies: string[] = [];
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		internals(rt).delivery.replyToManager = async (_actor, text) => {
			replies.push(text);
		};
		try {
			// 1) Create the eng main branch and park m1 on it, then delete the dir by hand (simulating outside deletion)
			const dept = okOf(rt.ensureDepartmentWorktree("eng"));
			expect(dept.ok, dept.message).toBeTruthy();
			await rt.bindMemberWorktree("m1", dept.record);
			rmSync(dept.record.path, { recursive: true, force: true });

			// 1a) isolateFor hitting a lost department dir (boss direct dispatch) must not silently fall back to the root main branch and must throw explicitly
			let threwMissing = false;
			try {
				internals(rt).worktrees.isolateFor("t-no-fallback", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "boss");
			} catch (err) {
				threwMissing = String((err as Error).message).includes("unreachable");
			}
			expect(threwMissing, "部门工作树目录失联时 isolateFor 绝不能静默回退根主分支").toBeTruthy();

			// 1b) The parked manager m1 calling worktree init itself: it releases its own binding to the lost path first and then auto-rebuilds successfully (no self-lock ProjectBusyError)
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-reinit", generation: 1, action: "init" });
			const rebuilt = recordOf(rt.departmentWorktreeOf("eng"), "eng 部门工作树");
			expect(rebuilt && existsSync(rebuilt.path), `失联目录 init 应释放旧绑定并重建成功：${replies.at(-1)}`).toBeTruthy();

			// 2) Concurrent git write locks exclude each other: while worktree-git-<slug>.sqlite is held exclusively, syncWorktree must report busy and refuse a concurrent git merge
			const gitLock = wt.worktreeGitLockFile(dir, rebuilt.taskId, paths.teamName);
			const releaseExternalGit = wt.acquireWorktreeLock(gitLock, "exclusive");
			try {
				const busySync = rt.syncWorktree(rebuilt.taskId);
				expect(!busySync.ok && busySync.message.includes("retry later"), `并发 git 写锁应拦截同时 sync：${busySync.message}`).toBeTruthy();
			} finally {
				releaseExternalGit();
			}

			// 3) settleAllWorktrees({ force: true }) must first release idle resident managers and clear the department main branch (without a ProjectBusyError)
			const settledAll = await rt.settleAllWorktrees({ force: true });
			expect(settledAll.ok && !rt.departmentWorktreeOf("eng"), `settleAllWorktrees 应释放驻留部长并清空工作树：${settledAll.message}`).toBeTruthy();

			// 4) On a detached HEAD requiresDepartmentIsolation should return false (no longer skipping the mainWriter wait)
			execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: dir });
			expect(!internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "m1"), "detached HEAD 且无部门工作树时 requiresDepartmentIsolation 必须返回 false").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：项目根自身是 git worktree 时不误判隔离；符号链接仓内写深层不存在子目录不绕过守卫", async () => {
	const { isIsolatedWorktreeDir, managerNeedsReadOnlyBash, checkWorktreeToolCall, MANAGER_ROOT_WRITE_BLOCK_REASON } = __load3;
	const baseRepo = freshRepo("wt-p1-proj-is-wt");
	const { dir: linkParent } = freshProject("wt-p1-symlink-parent");
	const externalWorktree = join(linkParent, "user-worktree");
	const symlinkRepo = join(linkParent, "repo-link");
	try {
		// 1) The user starts pi inside a plain git worktree (the project root .git is a file pointer): with no worktreeLock and cwd === projectRoot it must not be misjudged as isolated
		execFileSync("git", ["worktree", "add", "-b", "user-feat", externalWorktree, "HEAD"], { cwd: baseRepo });
		expect(!isIsolatedWorktreeDir(externalWorktree, false, externalWorktree), "项目根自身为 git worktree 且未持锁时，不得误判为 steward 隔离目录").toBeTruthy();
		expect(managerNeedsReadOnlyBash(externalWorktree, false, externalWorktree), "项目根为 git worktree 时未入部门工作树的 manager 仍须套只读 bash 沙箱").toBeTruthy();
		const blockedInWtProj = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(externalWorktree, "src.ts") } },
			externalWorktree,
			{ isolated: isIsolatedWorktreeDir(externalWorktree, false, externalWorktree), role: "manager" },
		);
		expect(blockedInWtProj?.block === true && blockedInWtProj.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, "项目根为 git worktree 时未入部门工作树的 manager 仍须拦根写").toBeTruthy();

		// 2) Reach the repo through a symlink and write three levels of not-yet-existing subdirs: canonicalExistingPath must resolve ancestry level by level with realpath so a prefix mismatch cannot bypass the check
		symlinkSync(baseRepo, symlinkRepo);
		const deepNewFile = join(symlinkRepo, "newA", "newB", "newC", "evil.ts");
		const blockedDeep = checkWorktreeToolCall(
			{ toolName: "write", input: { path: deepNewFile } },
			baseRepo,
			{ isolated: false, role: "manager" },
		);
		expect(blockedDeep?.block === true && blockedDeep.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, `符号链接根仓写深层新目录必须被拦：${JSON.stringify(blockedDeep)}`).toBeTruthy();
	} finally {
		try {
			execFileSync("git", ["worktree", "remove", "--force", externalWorktree], { cwd: baseRepo });
		} catch {
			// ignore
		}
		rmSync(baseRepo, { recursive: true, force: true });
		rmSync(linkParent, { recursive: true, force: true });
	}
});

it("分层合并策略：内部部门主分支走三路 no-ff 保基线，根主分支默认 squash 线性单提交（支持自定义 message、--no-ff 与 SQUASH_MSG 冲突识别）", async () => {
	const { createWorktreeTool } = __load4;
	const { parseWorktreeMergeArgs } = __load0;
	const { ensureDirs } = __load1;

	// 1) /steward worktree merge CLI argument parsing
	const parsedCli = parseWorktreeMergeArgs(["t-100", "--no-ff", "-m", '"fix(lock): 修复锁重入"']);
	expect(parsedCli.taskId === "t-100" && parsedCli.strategy === "no-ff" && parsedCli.message === "fix(lock): 修复锁重入", `CLI 合并参数解析不符：${JSON.stringify(parsedCli)}`).toBeTruthy();

	const dir = freshRepo("wt-two-tier-merge");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "w2", codename: "阿青", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1", "w2"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		try {
			const deptEnsured = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(deptEnsured.ok, `应能创建研发部主分支：${deptEnsured.message}`).toBeTruthy();
			const deptWt = deptEnsured.record;

			// 2) Two subordinates branch off the department main branch in parallel: w1 commits twice and merges into the department main branch (must always take a three-way --no-ff, keeping both parents as ancestors), and w2 merging afterwards keeps the common ancestor
			const w1Wt = wt.createWorktree({ root: dir, taskId: "t-sub-1", owner: "w1", department: "研发部", baseDir: deptWt.path, parentTaskId: deptWt.taskId });
			const w2Wt = wt.createWorktree({ root: dir, taskId: "t-sub-2", owner: "w2", department: "研发部", baseDir: deptWt.path, parentTaskId: deptWt.taskId });
			writeFileSync(join(w1Wt.path, "mod-a.ts"), "export const a = 1;\n", "utf8");
			wt.git(w1Wt.path, ["add", "mod-a.ts"], false);
			wt.git(w1Wt.path, ["commit", "-qm", "wip 1"], false);
			writeFileSync(join(w1Wt.path, "mod-a.ts"), "export const a = 2;\n", "utf8"); // Keep the uncommitted change: the merge snapshots it automatically, no need to type commit by hand

			const mSub1 = await rt.settleWorktree("t-sub-1", "merge", { targetDir: deptWt.path });
			expect(mSub1.ok, `下属分支合入部门主分支应成功：${mSub1.message}`).toBeTruthy();
			const deptParents = wt.git(deptWt.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(deptParents.length, `合入部门主分支必须走 --no-ff 三路合并（HEAD 应有 2 个父提交）：${deptParents.join(",")}`).toBe(3);

			writeFileSync(join(w2Wt.path, "mod-b.ts"), "export const b = 10;\n", "utf8");
			const mSub2 = await rt.settleWorktree("t-sub-2", "merge", { targetDir: deptWt.path });
			expect(mSub2.ok, `兄弟分支合入同一部门主分支应无基线断裂：${mSub2.message}`).toBeTruthy();

			// 3) Boss merges the department main branch into the user's root main branch: squash by default, compressing the department's many merge/wip commits into one clean single-parent linear commit, with a custom message supported
			const rootBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const bossWtTool = createWorktreeTool(() => rt);
			const bossMerged = await bossWtTool.execute(
				"b-merge-dept",
				{ action: "merge", taskId: deptWt.taskId, message: "feat(core): 交付模块 A 与模块 B" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(!bossMerged.isError, `Boss squash 合入根主分支应成功：${JSON.stringify(bossMerged)}`).toBeTruthy();
			const rootParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(rootParents.length === 2 && rootParents[1] === rootBefore, `根主分支默认 squash 必须仅产出 1 条单亲线性提交（父提交直指合并前 HEAD）：${rootParents.join(",")}`).toBeTruthy();
			const rootSubject = wt.git(dir, ["log", "-1", "--format=%s"]).stdout.trim();
			expect(rootSubject, `应使用语义化提交信息：${rootSubject}`).toBe("feat(core): 交付模块 A 与模块 B");
			expect(readFileSync(join(dir, "mod-a.ts"), "utf8").includes("a = 2") &&
					readFileSync(join(dir, "mod-b.ts"), "utf8").includes("b = 10"), "两份子任务产物均应完整落地根主分支").toBeTruthy();

			// 4) An explicit strategy: "no-ff" on the root main branch keeps a three-way merge commit; on conflict it tells SQUASH_MSG (git reset --merge) and MERGE_HEAD (git merge --abort) apart precisely
			const noFfWt = wt.createWorktree({ root: dir, taskId: "t-explicit-noff" });
			writeFileSync(join(noFfWt.path, "noff.txt"), "keep branch topology\n", "utf8");
			const noFfRes = await bossWtTool.execute(
				"b-merge-noff",
				{ action: "merge", taskId: "t-explicit-noff", strategy: "no-ff" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(!noFfRes.isError, `显式 strategy=no-ff 应成功：${JSON.stringify(noFfRes)}`).toBeTruthy();
			const noFfParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(noFfParents.length, `显式 strategy=no-ff 应产出双亲合并提交：${noFfParents.join(",")}`).toBe(3);

			// 5) After identifying the squash conflict site and following the hint with git reset --merge, work can continue
			const conflictWt = wt.createWorktree({ root: dir, taskId: "t-squash-conflict" });
			writeFileSync(join(conflictWt.path, "README.md"), "branch side\n", "utf8");
			writeFileSync(join(dir, "README.md"), "root side\n", "utf8");
			wt.git(dir, ["commit", "-qam", "root edit"], false);
			const conflictRes = wt.mergeWorktree(conflictWt);
			expect(!conflictRes.ok &&
					reasonOf(conflictRes, "squash 冲突").includes("SQUASH_MSG") &&
					reasonOf(conflictRes, "squash 冲突").includes("git reset --merge") &&
					!reasonOf(conflictRes, "squash 冲突").includes("git merge --abort"), `squash 冲突应识别 SQUASH_MSG 并提示 git reset --merge（不得误导 git merge --abort）：${reasonOf(conflictRes, "squash 冲突")}`).toBeTruthy();
			expect(wt.pendingGitState(dir)?.kind, `pendingGitState 应识别 squash 冲突现场：${JSON.stringify(wt.pendingGitState(dir))}`).toBe("squash");
			wt.git(dir, ["reset", "--merge"], false);
			expect(wt.pendingGitState(dir), "执行提示的 git reset --merge 后主目录应恢复干净").toBe(undefined);
			wt.removeWorktree(conflictWt, { force: true });
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("分层合并策略：嵌套部门目标显式 squash 必须在任何 Git 变更前被拒绝并保住工作树现场", async () => {
	const dir = freshRepo("wt-nested-squash-refusal");
	try {
		const paths = stewardPaths(dir);
		const { ensureDirs } = __load1;
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		try {
			const deptEnsured = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(deptEnsured.ok, `应能创建研发部主分支：${deptEnsured.message}`).toBeTruthy();
			const deptWt = deptEnsured.record;
			const subWt = wt.createWorktree({
				root: dir,
				taskId: "t-sub-squash",
				owner: "w1",
				department: "研发部",
				baseDir: deptWt.path,
				parentTaskId: deptWt.taskId,
			});
			writeFileSync(join(subWt.path, "mod-x.ts"), "export const x = 1;\n", "utf8");
			const subHeadBefore = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadBefore = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();

			const res = await rt.settleWorktree("t-sub-squash", "merge", { targetDir: deptWt.path, strategy: "squash" });
			expect(!res.ok, `嵌套部门目标不支持 squash，应拒绝而不是静默降级：${res.message}`).toBeTruthy();
			expect(res.message.includes("no-ff") && res.message.includes("are untouched"), `拒绝信息应说明固定走 no-ff 且现场未改动：${res.message}`).toBeTruthy();
			const subHeadAfter = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadAfter = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			expect(subHeadAfter, `拒绝前不得快照提交隔离目录：${subHeadBefore} -> ${subHeadAfter}`).toBe(subHeadBefore);
			expect(deptHeadAfter, `拒绝时不得改动部门主分支 HEAD：${deptHeadBefore} -> ${deptHeadAfter}`).toBe(deptHeadBefore);
			expect(wt.git(subWt.path, ["status", "--porcelain"]).stdout.includes("mod-x.ts"), "拒绝后隔离目录的未提交改动必须原样保留").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("分层合并策略：两级部门闲置驻留时显式 squash 在预检即拒绝，release/重绑均 0，且显式 no-ff 与根默认 squash 语义保持", async () => {
	const { ensureDirs } = __load1;
	const { createWorktreeTool } = __load4;
	const dir = freshRepo("wt-nested-precheck-idle");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "e" },
			{ name: "m2", codename: "周舟", role: "manager", department: "c" },
		]);
		team.departments = [
			{ name: "e", manager: "m1", members: ["m1"] },
			{ name: "c", parent: "e", manager: "m2", members: ["m2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const released: string[] = [];
		const bound: Array<{ member: string; targetDir?: string }> = [];
		rt.pool.setContext = async () => {};
		rt.pool.say = async () => {};
		rt.pool.rebindRole = async () => true;
		rt.pool.setMemberDir = async (member, targetDir) => {
			bound.push({ member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member) => {
			released.push(member);
			return { confirmed: true };
		};
		try {
			const child = okOf(rt.ensureDepartmentWorktree("c"));
			expect(child.ok, `子部门主分支应连同父部门懒建：${child.message}`).toBeTruthy();
			const parent = recordOf(rt.departmentWorktreeOf("e"), "e 部门工作树");
			expect(parent && child.record.parentTaskId === parent.taskId, "子部门主分支应挂在父部门主分支下").toBeTruthy();
			await rt.bindMemberWorktree("m1", parent);
			await rt.bindMemberWorktree("m2", child.record);
			expect(rt.tracker.get("m1")?.state !== "running" && rt.tracker.get("m2")?.state !== "running", "前置：两级部长应处于闲置驻留（无在途任务）").toBeTruthy();
			released.length = 0;
			bound.length = 0;

			writeFileSync(join(child.record.path, "child.txt"), "child\n", "utf8");
			const childHeadBefore = wt.git(child.record.path, ["rev-parse", "HEAD"]).stdout.trim();
			const bossTool = createWorktreeTool(() => rt);
			const rejected = await bossTool.execute(
				"b-nested-squash-idle",
				{ action: "merge", taskId: child.record.taskId, strategy: "squash" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(rejected.isError && contentText(rejected).includes("no-ff") && contentText(rejected).includes("are untouched"), `嵌套 squash 应在只读预检拒绝：${contentText(rejected)}`).toBeTruthy();
			expect(released.length === 0 && bound.length === 0, `拒绝时 release-dir 与重绑都必须为 0：${JSON.stringify({ released, bound })}`).toBeTruthy();
			expect(existsSync(child.record.path) && internals(rt).worktrees.boundDirOf("m2") === child.record.path, "拒绝后子部门目录与闲置驻留必须原样保留").toBeTruthy();
			expect(wt.git(child.record.path, ["rev-parse", "HEAD"]).stdout.trim(), "拒绝前不得产生快照提交").toBe(childHeadBefore);

			// An explicit no-ff still merges into the parent department main branch as usual (nested merges are always three-way)
			const merged = await bossTool.execute(
				"b-nested-noff-idle",
				{ action: "merge", taskId: child.record.taskId, strategy: "no-ff" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(!merged.isError, `显式 no-ff 合入上级部门应成功：${contentText(merged)}`).toBeTruthy();
			const parentParents = wt.git(parent.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(parentParents.length === 3 && readFileSync(join(parent.path, "child.txt"), "utf8").trim() === "child", `嵌套显式 no-ff 应产出双亲提交并落地产物：${parentParents.join(",")}`).toBeTruthy();

			// The root main branch still defaults to one squashed linear commit
			const rootBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const rootMerged = await bossTool.execute("b-root-default-squash", { action: "merge", taskId: parent.taskId }, undefined, undefined, toolCtx(dir));
			expect(!rootMerged.isError, `根默认 squash 应成功：${contentText(rootMerged)}`).toBeTruthy();
			const rootParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(rootParents.length === 2 && rootParents[1] === rootBefore, `根默认 squash 必须保留单亲线性提交：${rootParents.join(",")}`).toBeTruthy();
			expect(readFileSync(join(dir, "child.txt"), "utf8").trim(), "子部门产物应随父部门合入根主分支").toBe("child");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("分层合并策略：runtime 入口按 canonical 目标判定——root 别名补默认提交名/map 刷新、主目录写者互斥、显式 target 生效、无效策略零写入", async () => {
	const dir = freshRepo("wt-runtime-merge-target");
	let rt;
	try {
		const paths = stewardPaths(dir);
		const { ensureDirs } = __load1;
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);
		// The map.md skeleton needs collectable source files in the repo.
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n", "utf8");
		wt.git(dir, ["add", "-A"]);
		wt.git(dir, ["commit", "-q", "-m", "seed"]);

		rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		const patchParentPath = (taskId: string, parentPath: string) => {
			const indexFile = join(paths.root, "worktree-index", `${taskId}.json`);
			const raw = JSON.parse(readFileSync(indexFile, "utf8"));
			writeFileSync(indexFile, JSON.stringify({ ...raw, parentPath }, null, 2), "utf8");
		};
		try {
			// 1) An old record writes parentPath as a root alias: after canonicalisation it is still a root target, so the default squash, the default commit name and the map.md refresh must all happen.
			const aliasWt = wt.createWorktree({ root: dir, taskId: "t-alias-root" });
			patchParentPath("t-alias-root", `${dir}//`);
			// The task title makes the runtime's default commit name distinguishable (the low-level fallback only writes `steward: <taskId>`).
			const history = __load5;
			const at = Date.now();
			history.appendTaskHistory(paths, {
				version: 1,
				taskId: "t-alias-root",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "阿岩",
				department: "研发部",
				title: "feat: 别名根合并",
				text: "feat: 别名根合并",
				outcome: "done",
				createdAt: at,
				finishedAt: at,
				durationMs: 0,
				closedBy: "boss",
				closedByLabel: "boss",
			});
			writeFileSync(join(aliasWt.path, "alias-change.ts"), "export const alias = 1;\n", "utf8");
			const rootHeadBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const mergedRoot = rt.mergeWorktree("t-alias-root");
			expect(mergedRoot.ok, `根别名应能正常合并：${mergedRoot.message}`).toBeTruthy();
			const parents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(parents.length, `根别名默认策略必须是 squash 单亲提交：${parents.join(" ")}`).toBe(2);
			expect(wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim(), `根别名合并必须走 runtime 默认提交名（任务标题），不得因 parentPath 非空而跳过：${wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim()}`).toBe("feat: 别名根合并 (t-alias-root)");
			expect(existsSync(join(paths.root, "map.md")), "根目标合并成功后必须刷新 map.md").toBeTruthy();
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim(), "根主分支应前进").not.toBe(rootHeadBefore);

			// 2) The same canonical verdict drives main-dir writer exclusion: a root alias must not be treated as nested and let a concurrent merge through.
			const mutexWt = wt.createWorktree({ root: dir, taskId: "t-alias-mutex" });
			patchParentPath("t-alias-mutex", `${dir}//`);
			writeFileSync(join(mutexWt.path, "mutex-change.ts"), "export const mutex = 1;\n", "utf8");
			const mutexHeadBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			internals(rt).mainWriterMember = "w1";
			const refused = rt.mergeWorktree("t-alias-mutex");
			expect(!refused.ok && refused.message.includes("concurrent worktree merges are forbidden"), `根别名应受主目录写者互斥约束：${refused.message}`).toBeTruthy();
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim(), "被拒时根主分支不得前进").toBe(mutexHeadBefore);
			expect(existsSync(mutexWt.path), "被拒时隔离目录必须保留").toBeTruthy();
			internals(rt).mainWriterMember = undefined;

			// 3) A real nested target with an invalid strategy: the runtime entry refuses before any git/dir change, with zero writes.
			const deptEnsured = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(deptEnsured.ok, `应能创建部门主分支：${deptEnsured.message}`).toBeTruthy();
			const deptWt = deptEnsured.record;
			const subWt = wt.createWorktree({
				root: dir,
				taskId: "t-sub-explicit",
				owner: "w1",
				department: "研发部",
				baseDir: deptWt.path,
				parentTaskId: deptWt.taskId,
			});
			writeFileSync(join(subWt.path, "sub-change.ts"), "export const sub = 1;\n", "utf8");
			const subHeadBefore = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadBefore = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const invalidStrategy = rt.mergeWorktree("t-sub-explicit", { strategy: "squash" });
			expect(!invalidStrategy.ok && invalidStrategy.message.includes("no-ff"), `嵌套 squash 应在入口即拒绝：${invalidStrategy.message}`).toBeTruthy();
			expect(wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim(), "无效策略不得快照提交隔离目录").toBe(subHeadBefore);
			expect(wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim(), "无效策略不得改动部门主分支").toBe(deptHeadBefore);

			// 4) An explicit target takes effect: merge into the given department dir (three-way no-ff) and leave the root main branch untouched.
			const rootBeforeExplicit = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const explicitMerge = rt.mergeWorktree("t-sub-explicit", { targetDir: deptWt.path });
			expect(explicitMerge.ok, `显式 target 应合入部门主分支：${explicitMerge.message}`).toBeTruthy();
			const deptParents = wt.git(deptWt.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(deptParents.length, `真嵌套必须三路 no-ff 保基线：${deptParents.join(" ")}`).toBe(3);
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim(), "显式 target 合并不得改动根主分支").toBe(rootBeforeExplicit);

			// 5) With no record it states plainly that there is no isolated checkout instead of falling back to the old classification.
			const missing = rt.mergeWorktree("t-no-such-worktree");
			expect(!missing.ok && missing.message.includes("no isolated checkout"), `无记录应明确报错：${missing.message}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rt?.stop?.();
		rmSync(dir, { recursive: true, force: true });
	}
});
