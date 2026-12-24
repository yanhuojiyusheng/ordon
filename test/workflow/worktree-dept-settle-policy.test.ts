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

it("departmentWorktreeId bounds: uppercase names avoid case collisions, git-illegal branch forms (.lock / .. / trailing dot) go through hashing and all pass git check-ref-format", () => {
	const dir = freshRepo("wt-dept-id-edge");
	try {
		expect(wt.departmentWorktreeId("eng"), "a plain lowercase safe ASCII name stays readable").toBe("dept-eng");
		const upper = wt.departmentWorktreeId("Eng");
		expect(/^dept-u-[a-f0-9]{12}$/.test(upper) && upper.toLowerCase() !== wt.departmentWorktreeId("eng").toLowerCase(), `department names differing only in case must not collide on case-insensitive file systems: ${upper}`).toBeTruthy();
		for (const bad of ["ops.lock", "a..b", "eng.", "u-1234567890ab"]) {
			const id = wt.departmentWorktreeId(bad);
			expect(/^dept-u-[a-f0-9]{12}$/.test(id), `${bad} should be hashed to avoid an illegal branch or prefix collision, got: ${id}`).toBeTruthy();
			const branch = wt.worktreeBranch(id);
			expect(wt.git(dir, ["check-ref-format", "--branch", branch]).ok, `the generated branch name must be legal: ${branch}`).toBeTruthy();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("nested merge resident protection: a manager's own verified RPC self-merge is allowed, another member's residency and CLI focus gain no exemption, and the drop criteria stay unchanged", async () => {
	const dir = freshRepo("wt-target-resident");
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
				expect(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `a child task should be based on the department main branch: ${JSON.stringify(iso)}`).toBeTruthy();
				writeFileSync(join(iso.record.path, file), `${file}\n`, "utf8");
				await internals(rt).worktrees.releaseWorktree("w1");
			};

			// 1) The manager is in flight and parked on the target department tree, but the requester is that same manager (verified RPC) -> a self-merge must pass
			await makeChild("t-nested-child", "child.txt");
			dirOps.length = 0;
			const selfMerge = await rt.settleWorktree("t-nested-child", "merge", { targetDir: deptWt.path, requester: "m1" });
			expect(selfMerge.ok && readFileSync(join(deptWt.path, "child.txt"), "utf8").trim() === "child.txt", `an in-flight self-merge by the manager should succeed: ${selfMerge.message}`).toBeTruthy();
			expect(!rt.worktreeOf("t-nested-child"), "after the self-merge the child task's worktree should be cleaned up").toBeTruthy();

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
			expect(replies.at(-1)?.includes("merged back into") && readFileSync(join(deptWt.path, "child3.txt"), "utf8").trim() === "child3.txt", `an in-flight self-merge through delivery by the manager should succeed: ${replies.at(-1)}`).toBeTruthy();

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
				expect(cliNotices.at(-1)?.level === "warning" && cliNotices.at(-1)?.msg.includes("refusing to merge"), `CLI focus=${focus} must not bypass the residency protection: ${JSON.stringify(cliNotices.at(-1))}`).toBeTruthy();
			}
			expect(!existsSync(join(deptWt.path, "child2.txt")), "after the CLI refusal the target department tree must not be rewritten").toBeTruthy();
			expect(dirOps.length, `after the CLI refusal no resident member may be released: ${JSON.stringify(dirOps)}`).toBe(0);

			// 3) Someone else is in flight and parked on the same target department tree -> requester and parked member differ, so it must still refuse and not rewrite in place
			await rt.bindMemberWorktree("w1", deptWt);
			rt.tracker.begin("w1", "t-w1-active");
			dirOps.length = 0;
			const blockedMerge = await rt.settleWorktree("t-nested-child2", "merge", { targetDir: deptWt.path, requester: "m1" });
			expect(!blockedMerge.ok &&
					blockedMerge.message.includes("the merge target") &&
					blockedMerge.message.includes(deptWt.taskId) &&
					blockedMerge.message.includes("w1") &&
					blockedMerge.message.includes("still running or waiting"), `when another member is resident the merge should refuse and name the resident: ${blockedMerge.message}`).toBeTruthy();
			expect(!existsSync(join(deptWt.path, "child2.txt")), "a refused nested merge must not rewrite another member's resident directory in place").toBeTruthy();
			expect(dirOps.length, `a refused merge may not release any resident member: ${JSON.stringify(dirOps)}`).toBe(0);

			// 4) The source-record side keeps its original predicate: dropping a target department tree (with a member parked there in flight) still refuses; the requester rule does not relax it
			const blockedDrop = await rt.settleWorktree(deptWt.taskId, "drop", { force: true, requester: "m1" });
			expect(!blockedDrop.ok && blockedDrop.message.includes("resident member(s)") && blockedDrop.message.includes("still running or waiting"), `drop's residency criteria must not be relaxed by the requester: ${blockedDrop.message}`).toBeTruthy();
			cliNotices.length = 0;
			await handleWorktreeCommand(["drop", deptWt.taskId, "--force"], cliDeps("m1") as unknown as Parameters<typeof handleWorktreeCommand>[1]);
			expect(cliNotices.at(-1)?.level === "warning" && cliNotices.at(-1)?.msg.includes("resident member(s)"), `the CLI's own drop stays bound by the original residency constraints: ${JSON.stringify(cliNotices.at(-1))}`).toBeTruthy();
			expect(rt.worktreeOf("t-nested-child2") && rt.worktreeOf(deptWt.taskId), "after the refusal both trees should be kept").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("nested merge refreshes repo-map: unmerged child worktrees stay out of the skeleton, merging into the department main branch refreshes by the actual directory, and the root merge refreshes too", async () => {
	const { ensureDirs } = __load1;
	const dir = freshRepo("wt-skeleton-nested");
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
			const dept = okOf(rt.ensureDepartmentWorktree("研发部"));
			expect(dept.ok, dept.message).toBeTruthy();
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-skel-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1"));
			expect(iso.isolation && iso.record.parentPath === dept.record.path, "a child task should carry parentPath").toBeTruthy();
			writeFileSync(join(iso.record.path, "mod.ts"), "export function nestedOnly() { return 1; }\n", "utf8");
			await internals(rt).worktrees.releaseWorktree("w1");

			// 1) Merging a subtask that carries parentPath without an explicit targetDir -> it really merges into the department worktree:
			// unmerged worktrees are not scanned, but after the merge the map must be refreshed for the actual department dir.
			const mapFile = join(paths.root, "map.md");
			expect(!existsSync(mapFile), "an unmerged worktree should not write the root skeleton early").toBeTruthy();
			const nestedMerge = rt.mergeWorktree("t-skel-child");
			expect(nestedMerge.ok, nestedMerge.message).toBeTruthy();
			expect(existsSync(mapFile) && readFileSync(mapFile, "utf8").includes("nestedOnly"), "after a nested merge into the department main branch map.md should refresh from the department worktree").toBeTruthy();

			// 2) Merging into the root main branch -> the root dir changed, so map.md should be refreshed
			const rootMerge = rt.mergeWorktree(dept.record.taskId);
			expect(rootMerge.ok, rootMerge.message).toBeTruthy();
			expect(existsSync(mapFile) && readFileSync(mapFile, "utf8").includes("nestedOnly"), "after merging into the root main branch map.md should refresh too").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P0 regression: while the resident manager is in flight/waiting settleWorktree must refuse to release and forbid self-drop; a department name containing .claim is hashed and prune must not delete a live directory by mistake", async () => {
	const { ensureDirs } = __load1;

	// 1) A lowercase ASCII department name containing .claim must take a hashed ID so pruneStaleWorktreeArtifacts cannot mistake it for placeholder debris
	const claimDeptId = wt.departmentWorktreeId("jwt.claim");
	expect(/^dept-u-[a-f0-9]{12}$/.test(claimDeptId), `a department name containing .claim must use a hashed ID: ${claimDeptId}`).toBeTruthy();

	const dir = freshRepo("wt-p0-active-claim");
	try {
		// Even for a live dir manually built with a .claim substring in its name (not ending in .claim), pruneStaleWorktreeArtifacts must not delete it by mistake
		const liveSubDir = join(stewardPaths(dir).root, "worktrees", "dept-jwt.claim-live");
		mkdirSync(liveSubDir, { recursive: true });
		writeFileSync(join(liveSubDir, "keep.txt"), "important\n", "utf8");
		wt.pruneStaleWorktreeArtifacts(dir);
		expect(existsSync(join(liveSubDir, "keep.txt")), "a directory whose name merely contains .claim but is not a claim-artifact suffix must never be deleted by pruneStaleWorktreeArtifacts").toBeTruthy();
		rmSync(liveSubDir, { recursive: true, force: true });

		// 2) While a manager is in flight (running/waiting) and parked on the department main branch, settleWorktree(merge/drop) must refuse in the pre-check and never call releaseMemberDir; the manager dropping its own tree must be refused too
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Lin", role: "manager", department: "eng" }]);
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
			expect(!blockedMerge.ok && blockedMerge.message.includes("still running or waiting") && releaseCalls === 0, `while the running manager is resident merge should refuse and not evict: ${blockedMerge.message}`).toBeTruthy();
			const blockedDrop = await rt.settleWorktree(dept.record.taskId, "drop", { force: true });
			expect(!blockedDrop.ok && blockedDrop.message.includes("still running or waiting") && releaseCalls === 0, `while the running manager is resident drop --force should refuse and not evict: ${blockedDrop.message}`).toBeTruthy();

			// waiting state: likewise refused, and nobody gets kicked out
			rt.tracker.observe("m1", { kind: "waiting" });
			const blockedWait = await rt.settleWorktree(dept.record.taskId, "merge");
			expect(!blockedWait.ok && blockedWait.message.includes("still running or waiting") && releaseCalls === 0, `while the waiting manager is resident merge should refuse and not evict: ${blockedWait.message}`).toBeTruthy();

			// The manager itself dropping this department's main branch: refused
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-self-drop", generation: 1, action: "drop", taskId: dept.record.taskId });
			expect(replies.at(-1)?.includes("Refused:") && releaseCalls === 0, `a manager must not drop this department's main branch itself: ${replies.at(-1)}`).toBeTruthy();

			// Once the manager is idle, settleWorktree releases and cleans up normally
			rt.tracker.finish("m1");
			const okDrop = await rt.settleWorktree(dept.record.taskId, "drop");
			expect(okDrop.ok && releaseCalls === 1, `once the manager is idle it should release and drop normally: ${okDrop.message} calls=${releaseCalls}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1/P2 regression: a handover releases the old manager and binds the new one, a promotion rework leaks no department lock, and a failed settle does not rebind a departed manager", async () => {
	const { ensureDirs, saveTeamNow } = __load1;
	const dir = freshRepo("wt-p1-binding-lifecycle");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
			{ name: "w1", codename: "Yan", role: "worker", department: "eng" },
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
			expect(internals(rt).worktrees.boundDirOf("m1"), "m1 should be bound initially").toBe(dept.record.path);

			// 1) Handover (dept lead): the old manager m1 must release the department worktree lock and dir, and the new manager w1 must be bound into the department worktree
			const leadRes = await rt.appointManager("eng", "w1");
			expect(leadRes.ok, leadRes.message).toBeTruthy();
			expect(!internals(rt).worktrees.isBound("m1"), "after demotion the former manager m1 must have released its department worktree binding").toBeTruthy();
			expect(internals(rt).worktrees.boundDirOf("w1"), "the new manager w1 should be bound into the department worktree automatically").toBe(dept.record.path);

			// 2) After promotion the manager reworks an old task: prepareTaskWorkspace skips the home binding, releases the shared department lock first and then switches into the original isolated dir
			await internals(rt).worktrees.releaseWorktree("w1");
			const iso = isolateOf(internals(rt).worktrees.isolateFor("t-rework-leak", "w1", { ...rt.team, members: { ...rt.team.members, w1: { ...recordOf(rt.team.members.w1, "member w1"), role: "worker" as const } } }, { isolation: true, repo: dir, reason: "test" }, undefined, "boss"));
			expect(iso.isolation, "isolateFor should create an isolated directory").toBeTruthy();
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
					const onlyDept = recordOf(disk.departments[0], "department record");
					onlyDept.manager = "";
					onlyDept.members = ["m1"];
					saveTeamNow(paths, disk);
				}
				return { confirmed: true };
			};
			const failedMerge = await rt.settleWorktree(dept.record.taskId, "merge");
			expect(!failedMerge.ok, "a dirty main directory should make merge fail").toBeTruthy();
			expect(!internals(rt).worktrees.isBound("w1"), "a departed w1 must never be rebound after a failed settle, leaving a ghost lock").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1/P2 regression: settleAllWorktrees releases resident managers, init on a lost department directory self-unlocks and isolateFor does not fall back to the root repo, concurrent git locks exclude each other and detached HEAD is guarded", async () => {
	const { ensureDirs } = __load1;
	const dir = freshRepo("wt-p1-p2-resilience");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
			{ name: "w1", codename: "Yan", role: "worker", department: "eng" },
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
			expect(threwMissing, "when the department worktree directory is lost isolateFor must never silently fall back to the root main branch").toBeTruthy();

			// 1b) The parked manager m1 calling worktree init itself: it releases its own binding to the lost path first and then auto-rebuilds successfully (no self-lock ProjectBusyError)
			await internals(rt).delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-reinit", generation: 1, action: "init" });
			const rebuilt = recordOf(rt.departmentWorktreeOf("eng"), "eng department worktree");
			expect(rebuilt && existsSync(rebuilt.path), `init on a lost directory should release the old binding and rebuild: ${replies.at(-1)}`).toBeTruthy();

			// 2) Concurrent git write locks exclude each other: while worktree-git-<slug>.sqlite is held exclusively, syncWorktree must report busy and refuse a concurrent git merge
			const gitLock = wt.worktreeGitLockFile(dir, rebuilt.taskId, paths.teamName);
			const releaseExternalGit = wt.acquireWorktreeLock(gitLock, "exclusive");
			try {
				const busySync = rt.syncWorktree(rebuilt.taskId);
				expect(!busySync.ok && busySync.message.includes("retry later"), `the concurrent git write lock should block a simultaneous sync: ${busySync.message}`).toBeTruthy();
			} finally {
				releaseExternalGit();
			}

			// 3) settleAllWorktrees({ force: true }) must first release idle resident managers and clear the department main branch (without a ProjectBusyError)
			const settledAll = await rt.settleAllWorktrees({ force: true });
			expect(settledAll.ok && !rt.departmentWorktreeOf("eng"), `settleAllWorktrees should release the resident manager and clear the worktree: ${settledAll.message}`).toBeTruthy();

			// 4) On a detached HEAD requiresDepartmentIsolation should return false (no longer skipping the mainWriter wait)
			execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: dir });
			expect(!internals(rt).worktrees.requiresDepartmentIsolation("w1", rt.team, "m1"), "with a detached HEAD and no department worktree requiresDepartmentIsolation must return false").toBeTruthy();
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: a project root that is itself a git worktree is not misjudged as isolated; a deep unwritten subdirectory behind a symlink repo does not bypass the guard", async () => {
	const { isIsolatedWorktreeDir, managerNeedsReadOnlyBash, checkWorktreeToolCall, MANAGER_ROOT_WRITE_BLOCK_REASON } = __load3;
	const baseRepo = freshRepo("wt-p1-proj-is-wt");
	const { dir: linkParent } = freshProject("wt-p1-symlink-parent");
	const externalWorktree = join(linkParent, "user-worktree");
	const symlinkRepo = join(linkParent, "repo-link");
	try {
		// 1) The user starts pi inside a plain git worktree (the project root .git is a file pointer): with no worktreeLock and cwd === projectRoot it must not be misjudged as isolated
		execFileSync("git", ["worktree", "add", "-b", "user-feat", externalWorktree, "HEAD"], { cwd: baseRepo });
		expect(!isIsolatedWorktreeDir(externalWorktree, false, externalWorktree), "when the project root is itself a git worktree and holds no lock it must not be misjudged as a steward isolated directory").toBeTruthy();
		expect(managerNeedsReadOnlyBash(externalWorktree, false, externalWorktree), "when the project root is a git worktree a manager not yet inside the department worktree still needs the read-only bash sandbox").toBeTruthy();
		const blockedInWtProj = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(externalWorktree, "src.ts") } },
			externalWorktree,
			{ isolated: isIsolatedWorktreeDir(externalWorktree, false, externalWorktree), role: "manager" },
		);
		expect(blockedInWtProj?.block === true && blockedInWtProj.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, "when the project root is a git worktree a manager not yet inside the department worktree still gets root writes blocked").toBeTruthy();

		// 2) Reach the repo through a symlink and write three levels of not-yet-existing subdirs: canonicalExistingPath must resolve ancestry level by level with realpath so a prefix mismatch cannot bypass the check
		symlinkSync(baseRepo, symlinkRepo);
		const deepNewFile = join(symlinkRepo, "newA", "newB", "newC", "evil.ts");
		const blockedDeep = checkWorktreeToolCall(
			{ toolName: "write", input: { path: deepNewFile } },
			baseRepo,
			{ isolated: false, role: "manager" },
		);
		expect(blockedDeep?.block === true && blockedDeep.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, `writing a new deep directory through a symlinked root repo must be blocked: ${JSON.stringify(blockedDeep)}`).toBeTruthy();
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

it("layered merge strategy: an internal department main branch uses a three-way no-ff merge to keep the base, the root main branch defaults to a single linear squash commit (supporting a custom message, --no-ff and SQUASH_MSG conflict detection)", async () => {
	const { createWorktreeTool } = __load4;
	const { parseWorktreeMergeArgs } = __load0;
	const { ensureDirs } = __load1;

	// 1) /steward worktree merge CLI argument parsing
	const parsedCli = parseWorktreeMergeArgs(["t-100", "--no-ff", "-m", '"fix(lock): fix lock reentrancy"']);
	expect(parsedCli.taskId === "t-100" && parsedCli.strategy === "no-ff" && parsedCli.message === "fix(lock): fix lock reentrancy", `CLI merge argument parsing does not match: ${JSON.stringify(parsedCli)}`).toBeTruthy();

	const dir = freshRepo("wt-two-tier-merge");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
			{ name: "w2", codename: "Qing", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1", "w2"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		try {
			const deptEnsured = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(deptEnsured.ok, `the department main branch should be created: ${deptEnsured.message}`).toBeTruthy();
			const deptWt = deptEnsured.record;

			// 2) Two subordinates branch off the department main branch in parallel: w1 commits twice and merges into the department main branch (must always take a three-way --no-ff, keeping both parents as ancestors), and w2 merging afterwards keeps the common ancestor
			const w1Wt = wt.createWorktree({ root: dir, taskId: "t-sub-1", owner: "w1", department: "研发部", baseDir: deptWt.path, parentTaskId: deptWt.taskId });
			const w2Wt = wt.createWorktree({ root: dir, taskId: "t-sub-2", owner: "w2", department: "研发部", baseDir: deptWt.path, parentTaskId: deptWt.taskId });
			writeFileSync(join(w1Wt.path, "mod-a.ts"), "export const a = 1;\n", "utf8");
			wt.git(w1Wt.path, ["add", "mod-a.ts"], false);
			wt.git(w1Wt.path, ["commit", "-qm", "wip 1"], false);
			writeFileSync(join(w1Wt.path, "mod-a.ts"), "export const a = 2;\n", "utf8"); // Keep the uncommitted change: the merge snapshots it automatically, no need to type commit by hand

			const mSub1 = await rt.settleWorktree("t-sub-1", "merge", { targetDir: deptWt.path });
			expect(mSub1.ok, `merging a subordinate branch into the department main branch should succeed: ${mSub1.message}`).toBeTruthy();
			const deptParents = wt.git(deptWt.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(deptParents.length, `merging into the department main branch must use a three-way --no-ff merge (HEAD should have 2 parents): ${deptParents.join(",")}`).toBe(3);

			writeFileSync(join(w2Wt.path, "mod-b.ts"), "export const b = 10;\n", "utf8");
			const mSub2 = await rt.settleWorktree("t-sub-2", "merge", { targetDir: deptWt.path });
			expect(mSub2.ok, `a sibling branch merging into the same department main branch must not break the base: ${mSub2.message}`).toBeTruthy();

			// 3) Boss merges the department main branch into the user's root main branch: squash by default, compressing the department's many merge/wip commits into one clean single-parent linear commit, with a custom message supported
			const rootBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const bossWtTool = createWorktreeTool(() => rt);
			const bossMerged = await bossWtTool.execute(
				"b-merge-dept",
				{ action: "merge", id: deptWt.taskId, message: "feat(core): deliver modules A and B" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(!bossMerged.isError, `Boss squashing into the root main branch should succeed: ${JSON.stringify(bossMerged)}`).toBeTruthy();
			const rootParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(rootParents.length === 2 && rootParents[1] === rootBefore, `by default the root main branch squash must produce exactly 1 single-parent linear commit (its parent pointing at the pre-merge HEAD): ${rootParents.join(",")}`).toBeTruthy();
			const rootSubject = wt.git(dir, ["log", "-1", "--format=%s"]).stdout.trim();
			expect(rootSubject, `a semantic commit message should be used: ${rootSubject}`).toBe("feat(core): deliver modules A and B");
			expect(readFileSync(join(dir, "mod-a.ts"), "utf8").includes("a = 2") &&
					readFileSync(join(dir, "mod-b.ts"), "utf8").includes("b = 10"), "both child deliverables should land completely on the root main branch").toBeTruthy();

			// 4) An explicit strategy: "no-ff" on the root main branch keeps a three-way merge commit; on conflict it tells SQUASH_MSG (git reset --merge) and MERGE_HEAD (git merge --abort) apart precisely
			const noFfWt = wt.createWorktree({ root: dir, taskId: "t-explicit-noff" });
			writeFileSync(join(noFfWt.path, "noff.txt"), "keep branch topology\n", "utf8");
			const noFfRes = await bossWtTool.execute(
				"b-merge-noff",
				{ action: "merge", id: "t-explicit-noff", strategy: "no-ff" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(!noFfRes.isError, `an explicit strategy=no-ff should succeed: ${JSON.stringify(noFfRes)}`).toBeTruthy();
			const noFfParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(noFfParents.length, `an explicit strategy=no-ff should produce a two-parent merge commit: ${noFfParents.join(",")}`).toBe(3);

			// 5) After identifying the squash conflict site and following the hint with git reset --merge, work can continue
			const conflictWt = wt.createWorktree({ root: dir, taskId: "t-squash-conflict" });
			writeFileSync(join(conflictWt.path, "README.md"), "branch side\n", "utf8");
			writeFileSync(join(dir, "README.md"), "root side\n", "utf8");
			wt.git(dir, ["commit", "-qam", "root edit"], false);
			const conflictRes = wt.mergeWorktree(conflictWt);
			expect(!conflictRes.ok &&
					reasonOf(conflictRes, "squash conflict").includes("SQUASH_MSG") &&
					reasonOf(conflictRes, "squash conflict").includes("git reset --merge") &&
					!reasonOf(conflictRes, "squash conflict").includes("git merge --abort"), `a squash conflict should be recognized from SQUASH_MSG and point to git reset --merge (never mislead toward git merge --abort): ${reasonOf(conflictRes, "squash conflict")}`).toBeTruthy();
			expect(wt.pendingGitState(dir)?.kind, `pendingGitState should recognize the squash conflict scene: ${JSON.stringify(wt.pendingGitState(dir))}`).toBe("squash");
			wt.git(dir, ["reset", "--merge"], false);
			expect(wt.pendingGitState(dir), "after running the suggested git reset --merge the main directory should be clean again").toBe(undefined);
			wt.removeWorktree(conflictWt, { force: true });
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("layered merge strategy: an explicit squash on a nested department target must be refused before any Git change and keep the worktree scene intact", async () => {
	const dir = freshRepo("wt-nested-squash-refusal");
	try {
		const paths = stewardPaths(dir);
		const { ensureDirs } = __load1;
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		try {
			const deptEnsured = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(deptEnsured.ok, `the department main branch should be created: ${deptEnsured.message}`).toBeTruthy();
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
			expect(!res.ok, `a nested department target does not support squash and should refuse rather than silently downgrade: ${res.message}`).toBeTruthy();
			expect(res.message.includes("no-ff") && res.message.includes("are untouched"), `the refusal should explain that no-ff is fixed and the scene is untouched: ${res.message}`).toBeTruthy();
			const subHeadAfter = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadAfter = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			expect(subHeadAfter, `no snapshot commit may be made in the isolated directory before the refusal: ${subHeadBefore} -> ${subHeadAfter}`).toBe(subHeadBefore);
			expect(deptHeadAfter, `the department main branch HEAD must not be changed on refusal: ${deptHeadBefore} -> ${deptHeadAfter}`).toBe(deptHeadBefore);
			expect(wt.git(subWt.path, ["status", "--porcelain"]).stdout.includes("mod-x.ts"), "after the refusal the isolated directory's uncommitted changes must stay intact").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("layered merge strategy: with both department levels resident and idle an explicit squash is refused at preflight, release/rebind stay 0, and explicit no-ff plus the root default squash semantics hold", async () => {
	const { ensureDirs } = __load1;
	const { createWorktreeTool } = __load4;
	const dir = freshRepo("wt-nested-precheck-idle");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "e" },
			{ name: "m2", codename: "Zhou", role: "manager", department: "c" },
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
			expect(child.ok, `the child department main branch should be lazily created together with its parent: ${child.message}`).toBeTruthy();
			const parent = recordOf(rt.departmentWorktreeOf("e"), "e department worktree");
			expect(parent && child.record.parentTaskId === parent.taskId, "the child department main branch should hang under the parent department main branch").toBeTruthy();
			await rt.bindMemberWorktree("m1", parent);
			await rt.bindMemberWorktree("m2", child.record);
			expect(rt.tracker.get("m1")?.state !== "running" && rt.tracker.get("m2")?.state !== "running", "precondition: both managers should be resident and idle (no in-flight task)").toBeTruthy();
			released.length = 0;
			bound.length = 0;

			writeFileSync(join(child.record.path, "child.txt"), "child\n", "utf8");
			const childHeadBefore = wt.git(child.record.path, ["rev-parse", "HEAD"]).stdout.trim();
			const bossTool = createWorktreeTool(() => rt);
			const rejected = await bossTool.execute(
				"b-nested-squash-idle",
				{ action: "merge", id: child.record.taskId, strategy: "squash" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(rejected.isError && contentText(rejected).includes("no-ff") && contentText(rejected).includes("are untouched"), `a nested squash should be refused in the read-only preflight: ${contentText(rejected)}`).toBeTruthy();
			expect(released.length === 0 && bound.length === 0, `on refusal both release-dir and rebind must be 0: ${JSON.stringify({ released, bound })}`).toBeTruthy();
			expect(existsSync(child.record.path) && internals(rt).worktrees.boundDirOf("m2") === child.record.path, "after the refusal the child department directory and idle residency must stay intact").toBeTruthy();
			expect(wt.git(child.record.path, ["rev-parse", "HEAD"]).stdout.trim(), "no snapshot commit may be made before the refusal").toBe(childHeadBefore);

			// An explicit no-ff still merges into the parent department main branch as usual (nested merges are always three-way)
			const merged = await bossTool.execute(
				"b-nested-noff-idle",
				{ action: "merge", id: child.record.taskId, strategy: "no-ff" },
				undefined,
				undefined,
				toolCtx(dir),
			);
			expect(!merged.isError, `an explicit no-ff merge into the upper department should succeed: ${contentText(merged)}`).toBeTruthy();
			const parentParents = wt.git(parent.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(parentParents.length === 3 && readFileSync(join(parent.path, "child.txt"), "utf8").trim() === "child", `an explicit nested no-ff should produce a two-parent commit and land the deliverable: ${parentParents.join(",")}`).toBeTruthy();

			// The root main branch still defaults to one squashed linear commit
			const rootBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const rootMerged = await bossTool.execute("b-root-default-squash", { action: "merge", id: parent.taskId }, undefined, undefined, toolCtx(dir));
			expect(!rootMerged.isError, `the root default squash should succeed: ${contentText(rootMerged)}`).toBeTruthy();
			const rootParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(rootParents.length === 2 && rootParents[1] === rootBefore, `the root default squash must keep a single-parent linear commit: ${rootParents.join(",")}`).toBeTruthy();
			expect(readFileSync(join(dir, "child.txt"), "utf8").trim(), "the child department deliverable should reach the root main branch with its parent department").toBe("child");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("layered merge strategy: the runtime entry judges by canonical target - a root alias fills in the default commit name/map refresh, main-directory writers exclude each other, an explicit target takes effect and an invalid strategy writes nothing", async () => {
	const dir = freshRepo("wt-runtime-merge-target");
	let rt;
	try {
		const paths = stewardPaths(dir);
		const { ensureDirs } = __load1;
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Yan", role: "worker", department: "研发部" },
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
				targetLabel: "Yan",
				department: "研发部",
				title: "feat: alias root",
				text: "feat: alias root",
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
			expect(mergedRoot.ok, `the root alias should merge normally: ${mergedRoot.message}`).toBeTruthy();
			const parents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(parents.length, `the root alias default strategy must be a single-parent squash commit: ${parents.join(" ")}`).toBe(2);
			expect(wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim(), `a root alias merge must use the runtime default commit name (the task title) and not skip it just because parentPath is non-empty: ${wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim()}`).toBe("feat: alias root (t-alias-root)");
			expect(existsSync(join(paths.root, "map.md")), "after a successful root target merge map.md must be refreshed").toBeTruthy();
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim(), "the root main branch should advance").not.toBe(rootHeadBefore);

			// 2) The same canonical verdict drives main-dir writer exclusion: a root alias must not be treated as nested and let a concurrent merge through.
			const mutexWt = wt.createWorktree({ root: dir, taskId: "t-alias-mutex" });
			patchParentPath("t-alias-mutex", `${dir}//`);
			writeFileSync(join(mutexWt.path, "mutex-change.ts"), "export const mutex = 1;\n", "utf8");
			const mutexHeadBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			internals(rt).mainWriterMember = "w1";
			const refused = rt.mergeWorktree("t-alias-mutex");
			expect(!refused.ok && refused.message.includes("concurrent worktree merges are forbidden"), `the root alias should obey the main-directory writer exclusion: ${refused.message}`).toBeTruthy();
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim(), "on refusal the root main branch must not advance").toBe(mutexHeadBefore);
			expect(existsSync(mutexWt.path), "on refusal the isolated directory must be kept").toBeTruthy();
			internals(rt).mainWriterMember = undefined;

			// 3) A real nested target with an invalid strategy: the runtime entry refuses before any git/dir change, with zero writes.
			const deptEnsured = okOf(rt.ensureDepartmentWorktree("研发部", { owner: "m1" }));
			expect(deptEnsured.ok, `the department main branch should be created: ${deptEnsured.message}`).toBeTruthy();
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
			expect(!invalidStrategy.ok && invalidStrategy.message.includes("no-ff"), `a nested squash should be refused at the entry: ${invalidStrategy.message}`).toBeTruthy();
			expect(wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim(), "an invalid strategy must not snapshot-commit the isolated directory").toBe(subHeadBefore);
			expect(wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim(), "an invalid strategy must not change the department main branch").toBe(deptHeadBefore);

			// 4) An explicit target takes effect: merge into the given department dir (three-way no-ff) and leave the root main branch untouched.
			const rootBeforeExplicit = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const explicitMerge = rt.mergeWorktree("t-sub-explicit", { targetDir: deptWt.path });
			expect(explicitMerge.ok, `an explicit target should merge into the department main branch: ${explicitMerge.message}`).toBeTruthy();
			const deptParents = wt.git(deptWt.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			expect(deptParents.length, `a real nested merge must be three-way no-ff to keep the base: ${deptParents.join(" ")}`).toBe(3);
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim(), "an explicit target merge must not change the root main branch").toBe(rootBeforeExplicit);

			// 5) With no record it states plainly that there is no isolated checkout instead of falling back to the old classification.
			const missing = rt.mergeWorktree("t-no-such-worktree");
			expect(!missing.ok && missing.message.includes("no isolated checkout"), `a missing record should be reported explicitly: ${missing.message}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rt?.stop?.();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("default merge commit subject: an archived task older than the 200-row history display window still supplies its title", async () => {
	const dir = freshRepo("wt-old-merge-title");
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
		saveTeam(paths, team);
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		const oldWt = wt.createWorktree({ root: dir, taskId: "t-old-merge" });
		const at = Date.now();
		const append = (taskId: string, index: number) => {
			__load5.appendTaskHistory(paths, {
				version: 1,
				taskId,
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Yan",
				department: "",
				...(taskId === "t-old-merge" ? { title: "fix: old merge" } : {}),
				text: taskId === "t-old-merge" ? "fix: old merge" : "history filler",
				outcome: "done",
				createdAt: at - 10_000 + index,
				finishedAt: at - 9_000 + index,
				durationMs: 1_000,
				closedBy: "boss",
				closedByLabel: "boss",
			});
		};
		append("t-old-merge", 0);
		for (let i = 0; i < 205; i += 1) append(`t-merge-filler-${i}`, i + 1);
		expect(
			__load5.readTaskHistory(paths).every((h: { taskId: string }) => h.taskId !== "t-old-merge"),
			"precondition: the old task must fall outside readTaskHistory's default 200-entry window",
		).toBeTruthy();
		writeFileSync(join(oldWt.path, "old-merge-change.ts"), "export const oldMerge = 1;\n", "utf8");
		const merged = rt.mergeWorktree("t-old-merge");
		expect(merged.ok, `the archived old task worktree should merge normally: ${merged.message}`).toBeTruthy();
		const subject = wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim();
		expect(
			subject,
			`the archived task title must still be used for the default commit subject: ${subject}`,
		).toBe("fix: old merge (t-old-merge)");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
