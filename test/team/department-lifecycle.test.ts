import { afterEach, expect, it } from "vitest";
import {
	StewardRuntime,
	__ctx,
	__load10,
	__load13,
	__load14,
	__load15,
	__load16,
	__load17,
	__load18,
	__load5,
	__load6,
	__load7,
	__load8,
	__load9,
	authorize,
	ensureDirs,
	findDept,
	freshProject,
	hireMembers,
	inner,
	join,
	loadTeam,
	memberOf,
	mkdtempSync,
	msgOf,
	must,
	rmSync,
	runTool,
	saveTeam,
	stewardPaths,
	textOf,
	tmpdir,
	writeFileSync,
	type LoggedEvent,
} from "./_department-fixture.js";
import { createReworkTaskTool } from "../../src/tools/boss/rework-task.js";
import { createUpdateTaskTool } from "../../src/tools/boss/update-task.js";

/** Temp directory created by the case itself: even when an assertion throws midway it gets cleaned up in afterEach, so /tmp is not left for the next person. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});


it("Manager-vacancy proxy pass-through: upOf aligns with authz, the parent manager can cover a vacant sub-department's tasks and receive the handover reminder, then authority is reclaimed after the vacancy is filled", async () => {
	const { readMemberTasksFromDisk } = __load13;
	const { readHandover } = __load6;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-vacant-proxy-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "Jordan", role: "manager", department: "eng" },
			{ name: "l2", codename: "Chase", role: "worker", department: "eng" },
			{ name: "w_leaf", codename: "Lena", role: "worker", department: "eng" },
			{ name: "w_cand", codename: "Sue", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "l2", "w_leaf", "w_cand"] }];
		saveTeam(paths, team);

		const inserts: Array<{ name?: string; who?: string; text: string }> = [];
		const bossMsgs: Array<{ text: string; mode?: string }> = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, mode) => {
				bossMsgs.push({ text, mode });
			},
			onChange: () => {},
		});
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => true;
		inner(rt).pool.setContext = async () => {};
		inner(rt).pool.insert = async (who, text) => { inserts.push({ who, text }); };
		try {
			await rt.createDepartment("cache", "l2", { parent: "eng", members: ["w_leaf"] });
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-orphan-cache", {
					taskId: "t-orphan-cache",
					target: "w_leaf",
					assigner: "l2",
					assignerLabel: "Chase",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "Sub-department task left over before the vacancy",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-orphan-cache.md"),
					createdAt: Date.now() - 1000,
				});
				markDirty(undefined);
			});
			rt.reload();

			// Before the vacancy: strict level-by-level isolation
			let snap = loadTeam(paths);
			expect(!authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "While the manager sits, a sub-member must not skip levels to talk to the parent manager").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "While the manager sits, the parent manager must not skip levels to talk to a sub-member").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "While the manager sits, the parent manager must not skip levels to dispatch to a sub-member").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "finish_task", assigner: "l2", assignerDepartment: "cache" }).ok, "While the manager sits, the parent manager must not close a sub-manager's task on their behalf").toBeTruthy();
			expect(!readMemberTasksFromDisk(paths.root, "l1", "manager").includes("t-orphan-cache"), "While the manager sits, the parent manager's get_task must not include sub-department internal tasks").toBeTruthy();

			// Stage a vacant cache manager (move l2 back to reporting to boss directly)
			const vac = await rt.moveMembers("", ["l2"]);
			expect(vac.ok, `failed to create the vacancy: ${msgOf(vac)}`).toBeTruthy();
			snap = loadTeam(paths);

// 1) Vacancy-window penetration: w_leaf <-> l1 can talk to each other; l1 may create_task / note to w_leaf and act as custodian for cache's leftover orders
			expect(authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "While cache is vacant, w_leaf should be able to talk to the acting superior l1").toBeTruthy();
			expect(!authorize(snap, { from: "w_leaf", action: "talk", target: "boss" }).ok, "While parent manager l1 sits, w_leaf still must not talk to boss directly").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "While cache is vacant, the parent manager l1 should be able to talk to w_leaf").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "While cache is vacant, the parent manager l1 should be able to create_task to w_leaf temporarily").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "note", target: "w_leaf" }).ok, "While cache is vacant, the parent manager l1 should be able to leave a note for w_leaf").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "finish_task", assigner: "l2", assignerDepartment: "cache" }).ok, "While cache is vacant, the parent manager l1 should be able to close cache's leftover task on its behalf").toBeTruthy();
			const l1Tasks = readMemberTasksFromDisk(paths.root, "l1", "manager");
			expect(l1Tasks.includes("t-orphan-cache"), `while cache is vacant the parent manager's get_task should show the leftover task: ${l1Tasks}`).toBeTruthy();

// 2) During the vacancy w_leaf submits report(done): it lands in cache's handover book + a vacancy handover notice is synced to parent manager l1
			inserts.length = 0;
			inner(rt).delivery.deliverReport(memberOf(loadTeam(paths), "w_leaf"), {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-orphan-cache",
				text: "Leftover task completed",
			});
			expect(readHandover(paths, "cache").some((h) => h.taskId === "t-orphan-cache"), "The report should still be stored in the cache handover book").toBeTruthy();
			expect(inserts.some((x) => x.who === "l1" && x.text.includes("vacant-department handover reminder") && x.text.includes("t-orphan-cache")), `the acting superior l1 should receive the vacant-department handover reminder: ${JSON.stringify(inserts)}`).toBeTruthy();

// Parent manager l1 may directly update_task & finish_task on that leftover order on its behalf
			const upd = await rt.updateTask("l1", "t-orphan-cache", { verify: "pnpm check" });
			expect(upd.ok, `the acting superior should be able to update_task the leftover task: ${msgOf(upd)}`).toBeTruthy();
			const fin = await rt.finishTask("l1", "t-orphan-cache");
			expect(fin.ok, `the acting superior should be able to finish_task the leftover task: ${msgOf(fin)}`).toBeTruthy();

// 3) Once the manager candidate w_cand is appointed, the vacancy closes and the proxy penetration is withdrawn automatically
			const fill = await rt.appointManager("cache", "w_cand", { actor: "l1" });
			expect(fill.ok, `failed to fill the vacancy: ${msgOf(fill)}`).toBeTruthy();
			snap = loadTeam(paths);
			expect(!authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "After the vacancy is filled, w_leaf must no longer skip levels to talk to l1").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "After the vacancy is filled, l1 must no longer skip levels to talk to w_leaf").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "After the vacancy is filled, l1 must no longer skip levels to dispatch to w_leaf").toBeTruthy();

// 4) If the level-1 parent dept eng is also vacant, the level-2 manager w_cand may temporarily talk to boss; withdrawn automatically once eng is staffed
			await rt.moveMembers("", ["l1"]);
			snap = loadTeam(paths);
			expect(authorize(snap, { from: "w_cand", action: "talk", target: "boss" }).ok, "While the parent department eng is vacant, the sub-manager should be able to talk to boss temporarily").toBeTruthy();
			await rt.appointManager("eng", "l1");
			snap = loadTeam(paths);
			expect(!authorize(snap, { from: "w_cand", action: "talk", target: "boss" }).ok, "Once the parent department is filled, the sub-manager should again be barred from talking to boss directly").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Per-level task-tree closure checks: multiple root tasks and user-direct tasks do not block each other, third-level grandchild tasks expose department and assigner, and an intermediate level finishing done is blocked by open children", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-tree-finish-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "Jordan", role: "manager", department: "eng" },
			{ name: "l2", codename: "Chase", role: "worker", department: "eng" },
			{ name: "w_leaf", codename: "Lena", role: "worker", department: "eng" },
			{ name: "w_direct", codename: "Derek", role: "worker", department: "" },
		]);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "l2", "w_leaf"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => true;
		inner(rt).pool.setContext = async () => {};
		try {
			await rt.createDepartment("cache", "l2", { parent: "eng", members: ["w_leaf"] });
			const now = Date.now();
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
// Root task A (no open child orders)
				tasks.set("t-root-a", {
					taskId: "t-root-a",
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-root-a",
					text: "Goal A: doc update",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-root-a.md"),
					createdAt: now - 5000,
				});
// Root task B -> level-1 manager order -> level-2 manager order -> level-3 grandchild order (invisible to boss by default across two levels)
				tasks.set("t-root-b", {
					taskId: "t-root-b",
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-root-b",
					text: "Goal B: cache refactor",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-root-b.md"),
					createdAt: now - 4000,
				});
				tasks.set("t-l1", {
					taskId: "t-l1",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					parentTaskId: "t-root-b",
					rootTaskId: "t-root-b",
					text: "Top-level coordination",
					state: "pending_review",
					reportPath: join(paths.root, "deliverables", "t-l1.md"),
					createdAt: now - 3000,
				});
				tasks.set("t-l2", {
					taskId: "t-l2",
					target: "l2",
					assigner: "l1",
					assignerLabel: "Jordan",
					assignerDepartment: "eng",
					parentTaskId: "t-l1",
					rootTaskId: "t-root-b",
					text: "Second-level cache split",
					state: "pending_review",
					reportPath: join(paths.root, "deliverables", "t-l2.md"),
					createdAt: now - 2000,
				});
				tasks.set("t-leaf", {
					taskId: "t-leaf",
					target: "w_leaf",
					assigner: "l2",
					assignerLabel: "Chase",
					assignerDepartment: "cache",
					parentTaskId: "t-l2",
					rootTaskId: "t-root-b",
					text: "Third-level write-lock implementation",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-leaf.md"),
					createdAt: now - 1000,
				});
// A user-direct independent order (standalone rootTaskId === itself)
				tasks.set("t-user-indep", {
					taskId: "t-user-indep",
					target: "w_direct",
					assigner: "user",
					assignerLabel: "user",
					rootTaskId: "t-user-indep",
					text: "User ad-hoc direct task",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-user-indep.md"),
					createdAt: now - 500,
				});
				markDirty(undefined);
			});
			rt.reload();

// 1) Multiple root tasks in parallel & the user-direct order: root A has no child, so it settles directly and is not blocked by B's subtree or the user-direct order
			const finA = await rt.finishTask("boss", "t-root-a");
			expect(finA.ok, `root task A should not be blocked by root task B or the user-direct task: ${msgOf(finA)}`).toBeTruthy();

// 2) Per-level gate in the middle: l1 tries to settle t-l2 as done before t-leaf is finished -> blocked and the open child orders are listed
			const finL2Early = await rt.finishTask("l1", "t-l2");
			expect(!finL2Early.ok && msgOf(finL2Early).includes("t-leaf") && msgOf(finL2Early).includes("cache"), `t-l2 must not close as done while it still has the open child t-leaf: ${msgOf(finL2Early)}`).toBeTruthy();

// 3) Even when boss tries to finish root task B, the error must expose the two-level-hidden grandchild order's department and assigner, and support detail lookup by taskId
			const finBEarly = await rt.finishTask("boss", "t-root-b");
			expect(!finBEarly.ok &&
				msgOf(finBEarly).includes("t-leaf") &&
				msgOf(finBEarly).includes("cache") &&
				msgOf(finBEarly).includes("Lena") &&
				msgOf(finBEarly).includes("Chase"), `closing root task B should report the department, owner and assigner of the hidden grandchild task: ${msgOf(finBEarly)}`).toBeTruthy();
			const leafDetail = rt.getTaskText({ taskId: "t-leaf" });
			expect(leafDetail.includes("t-leaf") && leafDetail.includes("Third-level write-lock implementation"), `boss should be able to inspect a grandchild task detail by taskId: ${leafDetail}`).toBeTruthy();

// 4) After settling level by level bottom-up, root task B finishes cleanly (the user-direct order t-user-indep is still in flight and does not block B)
			expect((await rt.finishTask("l2", "t-leaf")).ok, "The second-level manager closes the third-level grandchild task first").toBeTruthy();
			expect((await rt.finishTask("l1", "t-l2")).ok, "The first-level manager then closes the second-level manager's task").toBeTruthy();
			expect((await rt.finishTask("boss", "t-l1")).ok, "The boss closes the first-level manager's task").toBeTruthy();
			const finB = await rt.finishTask("boss", "t-root-b");
			expect(finB.ok, `root task B should close cleanly once its subtree is settled, without being stuck on the user-direct task: ${msgOf(finB)}`).toBeTruthy();

// 5) outcome: "cancelled" allows voiding a branch that still has open child orders (deadlock guard)
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-cancel-parent", {
					taskId: "t-cancel-parent",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-cancel-parent",
					text: "Parent task to cancel",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-cancel-parent.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-cancel-child", {
					taskId: "t-cancel-child",
					target: "l2",
					assigner: "l1",
					assignerLabel: "Jordan",
					assignerDepartment: "eng",
					parentTaskId: "t-cancel-parent",
					rootTaskId: "t-cancel-parent",
					text: "Open child task",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-cancel-child.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const cancelParent = await rt.finishTask("boss", "t-cancel-parent", { outcome: "cancelled" });
			expect(cancelParent.ok, `outcome=cancelled must not be blocked by open children: ${msgOf(cancelParent)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: a cross-department transferred manager's receipts are redirected, replacement drains followUpBatcher and replays handoffs even while the old manager is running, and move-away registers the vacancy", async () => {
	const { departmentOfVacated, loadHandover, readHandover } = __load6;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-lead-edge-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_a", codename: "Adam", role: "manager", department: "dept_a" },
			{ name: "w_a", codename: "Abel", role: "worker", department: "dept_a" },
			{ name: "m_b", codename: "Becky", role: "manager", department: "dept_b" },
			{ name: "w_b", codename: "Bo", role: "worker", department: "dept_b" },
		]);
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const inserts: Array<{ name?: string; who?: string; text: string }> = [];
		const rebound: string[] = [];
		const boundUps: Array<{ name: string; up?: string }> = [];
		try {
			const originalBindRole = inner(rt).pool.bindRole.bind(inner(rt).pool);
			inner(rt).pool.bindRole = (name, role, prompt, identity) => {
				boundUps.push({ name, up: identity?.up });
				originalBindRole(name, role, prompt, identity);
			};
			inner(rt).pool.insert = async (who, text) => {
				inserts.push({ who, text });
			};
			inner(rt).pool.say = async () => {};
			inner(rt).pool.rebind = async (who) => {
				rebound.push(who);
			};

// 1) m_a is still running and holds dept_a receipts in followUpBatcher; after swapping w_a in as dept_a manager:
//    - dept_a receipts still in the old manager's followUpBatcher must be extracted into the handover book and reach the new manager w_a (even though the old manager is still running!)
//    - the remaining subordinates/members of this department must be re-bound
			rt.tracker.begin("m_a", "t-ma-running");
			inner(rt).followUpBatcher.enqueue("m_a", { from: "w_a", taskId: "t-old-a", department: "dept_a", text: "Old buffered receipt" });
			const swap = await rt.appointManager("dept_a", "w_a");
			expect(swap.ok, `manager replacement should succeed: ${msgOf(swap)}`).toBeTruthy();
			expect(inserts.some((x) => x.who === "w_a" && x.text.includes("Old buffered receipt")), `the old manager running must not stop the new manager from receiving the drained followUp handoff: ${JSON.stringify(inserts)}`).toBeTruthy();

// 2) If former manager w_a is cross-dept appointed by the dept lead as dept_b manager (still the manager role!) while dept_a still has stale receipts under its name,
//    deliverMemberDirect must recognize w_a is no longer dept_a's manager and redirect to dept_a's current manager or the handover book, instead of mis-delivering to dept_b.
			const moveToB = await rt.appointManager("dept_b", "w_a");
			expect(moveToB.ok, `cross-department appointment should succeed: ${msgOf(moveToB)}`).toBeTruthy();
// Create an old order attributed to w_a in dept_a and empty dept_a's manager slot to verify the redirect to dept_a's handover book.
			const tBefore = loadTeam(paths);
			const deptARec = findDept(tBefore, "dept_a");
			if (deptARec) deptARec.manager = "";
			saveTeam(paths, tBefore);
			rt.reload();
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-cross-mgr", {
					taskId: "t-cross-mgr",
					target: "m_a",
					assigner: "w_a",
					assignerLabel: "Abel",
					assignerDepartment: "dept_a",
					text: "Old department task",
					state: "pending_review",
					reportPath: join(paths.root, "deliverables", "t-cross-mgr.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			inserts.length = 0;
			inner(rt).delivery.deliverMemberDirect("w_a", "Old department completion receipt", {
				from: "m_a",
				taskId: "t-cross-mgr",
				department: "dept_a",
			});
			expect(!inserts.some((x) => x.who === "w_a"), `after transfer to another department's manager the old-department receipt must not be misdelivered: ${JSON.stringify(inserts)}`).toBeTruthy();
			expect(readHandover(paths, "dept_a").some((h) => h.taskId === "t-cross-mgr"), "The old-department receipt should move into the dept_a handover book").toBeTruthy();

// 3) A dept move that reassigns dept_b's current manager w_a as a direct report must release waitBarriers and register dept_b as vacant.
			rt.armWaitBarrier(
				"w_a",
				{ seconds: 60, mode: "all", tasks: ["t-b-1"] } as unknown as Parameters<typeof rt.armWaitBarrier>[1],
			);
			const movedOut = await rt.moveMembers("", ["w_a"]);
			expect(movedOut.ok, `moving the manager away should succeed: ${msgOf(movedOut)}`).toBeTruthy();
			expect(!inner(rt).waitBarriers.has("w_a"), "After move moves the manager away, their waitBarrier must be released").toBeTruthy();
			expect(departmentOfVacated(loadHandover(paths), "w_a"), `after move moves the manager away the dept_b vacancy should be registered: ${JSON.stringify(loadHandover(paths).departments.dept_b)}`).toBe("dept_b");
			const wbBinding = boundUps.filter((entry) => entry.name === "w_b").at(-1);
			expect(wbBinding?.up, `after move takes the dept_b manager away, w_b's superior binding should refresh to boss, got ${JSON.stringify(wbBinding)}`).toBe("boss");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: cancelling an intermediate task still blocks the grandparent's closure, user-direct tasks do not wrongly pin soleBossRoot, and multi-level vacancies pass through with proxy closure clearing the handover book", async () => {
	const { push: pushHandover, readHandover } = __load6;
	const { actingVacantDeptsOf } = __load13;
	const { authorize } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-vacancy-tree-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "Iris", role: "manager", department: "d1" },
			{ name: "w2", codename: "Sam", role: "worker", department: "d2" },
			{ name: "w3", codename: "Tia", role: "worker", department: "d3" },
		]);
// Build a 3-level department tree: d1 (l1 in office) -> d2 (vacant) -> d3 (vacant)
		team.departments = [
			{ name: "d1", manager: "l1", members: ["l1"] },
			{ name: "d2", parent: "d1", manager: "", members: ["w2"] },
			{ name: "d3", parent: "d2", manager: "", members: ["w3"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			inner(rt).pool.insert = async () => {};
			inner(rt).pool.say = async () => true;
			inner(rt).pool.rebind = async () => {};
			inner(rt).pool.rebindRole = async () => true;
			inner(rt).pool.setContext = async () => {};

// 1) After the middle order t-mid is cancelled into history, the still-active grandchild t-grand must keep blocking its grandfather t-gp from settling as done
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-gp", {
					taskId: "t-gp",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-gp",
					text: "Grandparent task",
					state: "pending_review",
					reportPath: join(paths.root, "deliverables", "t-gp.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-mid", {
					taskId: "t-mid",
					target: "w2",
					assigner: "l1",
					assignerLabel: "Iris",
					assignerDepartment: "d1",
					parentTaskId: "t-gp",
					rootTaskId: "t-gp",
					text: "Intermediate task",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-mid.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-grand", {
					taskId: "t-grand",
					target: "w3",
					assigner: "w2",
					assignerLabel: "Sam",
					assignerDepartment: "d2",
					parentTaskId: "t-mid",
					rootTaskId: "t-gp",
					text: "Grandchild task",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-grand.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			// Explicitly pass cascade: false here to test the history-chain invariant where an open grandchild still blocks the grandparent after an intermediate task is cancelled alone.
			const cancelMid = await rt.finishTask("l1", "t-mid", { outcome: "cancelled", cascade: false });
			expect(cancelMid.ok, `cancelling the intermediate task should succeed: ${msgOf(cancelMid)}`).toBeTruthy();
			const gpBlocked = await rt.finishTask("boss", "t-gp", { outcome: "done" });
			expect(!gpBlocked.ok && msgOf(gpBlocked).includes("t-grand"), `after the intermediate task is cancelled, the in-flight grandchild still blocks the grandparent from done: ${msgOf(gpBlocked)}`).toBeTruthy();

// 2) Multi-level vacancy: with both d2 and d3 vacant, l1 is the proxy superior of d2/d3
//    - actingVacantDeptsOf contains d2 and d3 (for rack wait validation)
//    - authz worktree/dept lets l1 operate on d3
//    - l1 may appoint d3's manager directly via appointManager
			const acting = actingVacantDeptsOf(paths.root, "l1", "manager");
			expect(acting.has("d2") && acting.has("d3"), `l1 should cover the vacant d2/d3: ${JSON.stringify([...acting])}`).toBeTruthy();
			expect(authorize(loadTeam(paths), { from: "l1", action: "worktree", department: "d3" }).ok, "l1 should be authorized to operate the worktree of the multi-level vacancy d3").toBeTruthy();
			expect(authorize(loadTeam(paths), { from: "l1", action: "dept", department: "d3" }).ok, "l1 should be authorized to operate dept of the multi-level vacancy d3").toBeTruthy();

// 3) After the proxy superior settles d2's order t-grand early, that order's stale receipt in d2's handover book must be cleaned up too
			pushHandover(paths, "d2", {
				kind: "receipt",
				from: "w3",
				to: "w2",
				taskId: "t-grand",
				text: "Stale receipt",
			});
			expect(readHandover(paths, "d2").some((h) => h.taskId === "t-grand"), "The handover book entry should be persisted first").toBeTruthy();
			const finGrand = await rt.finishTask("l1", "t-grand", { outcome: "done" });
			expect(finGrand.ok, `the acting superior l1 should be able to close t-grand dispatched by d2: ${msgOf(finGrand)}`).toBeTruthy();
			expect(!readHandover(paths, "d2").some((h) => h.taskId === "t-grand"), "Closing the task should clear its stale receipt from the d2 handover book").toBeTruthy();
			expect((await rt.finishTask("boss", "t-gp", { outcome: "done" })).ok, "Once the grandchild is settled the grandparent should close cleanly").toBeTruthy();

// l1 appoints w3 as d3's manager (across the vacant d2)
			const apptD3 = await rt.appointManager("d3", "w3", { actor: "l1" });
			expect(apptD3.ok && loadTeam(paths).departments.find((d) => d.name === "d3")?.manager === "w3", `l1 should be able to appoint a d3 manager across the vacant d2: ${msgOf(apptD3)}`).toBeTruthy();

// 4) In the soleBossRoot scenario, a user-direct assignment (assigner="boss", assignerLabel set to the user label, no rootTaskId) must not block the boss root order
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-boss-root", {
					taskId: "t-boss-root",
					target: "boss",
					assigner: "user",
					assignerLabel: "user",
					rootTaskId: "t-boss-root",
					text: "Sole boss root task",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-boss-root.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-user-focus", {
					taskId: "t-user-focus",
					target: "l1",
					assigner: "boss",
					assignerLabel: "user",
					text: "User focus direct task",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-user-focus.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const finRoot = await rt.finishTask("boss", "t-boss-root", { outcome: "done" });
			expect(finRoot.ok, `the user-direct task (assignerLabel=user) must not wrongly pin the sole boss root task: ${msgOf(finRoot)}`).toBeTruthy();

// 5) With both L1 and L2 vacant, boss's default get_task() should penetrate and show the members and tasks of the vacant departments underneath
			const tVac = loadTeam(paths);
			findDept(tVac, "d1").manager = "";
			memberOf(tVac, "l1").role = "worker";
			saveTeam(paths, tVac);
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-l2-orphan", {
					taskId: "t-l2-orphan",
					target: "w2",
					assigner: "old_d2_mgr",
					assignerLabel: "Otto",
					assignerDepartment: "d2",
					text: "Dual-vacancy leftover task",
					state: "pending_review",
					reportPath: join(paths.root, "deliverables", "t-l2-orphan.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const bossView = rt.getTaskText();
			expect(bossView.includes("t-l2-orphan") && bossView.includes("Sam"), `with both L1 and L2 vacant, boss's default get_task() should show the bottom-level proxy tasks and members: ${bossView}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Department: when a department is created or its manager is replaced leaving the original department vacant, remaining members and direct sub-managers follow the binding (including intermediate vacancies)", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-vacate-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Owen", role: "manager", department: "src" },
			{ name: "w1", codename: "Liam", role: "worker", department: "src" },
			{ name: "c1", codename: "Kai", role: "manager", department: "leaf" },
			{ name: "m2", codename: "Miles", role: "manager", department: "src2" },
			{ name: "w2", codename: "Noah", role: "worker", department: "src2" },
			{ name: "c2", codename: "Ivan", role: "manager", department: "leaf2" },
			{ name: "w3", codename: "Pat", role: "worker", department: "gap" },
		]);
		team.departments = [
			{ name: "mid", manager: "", members: [] },
			{ name: "src", parent: "mid", manager: "m1", members: ["m1", "w1", "c1"] },
			{ name: "leaf", parent: "src", manager: "c1", members: ["c1"] },
			{ name: "src2", parent: "mid", manager: "m2", members: ["m2", "w2", "c2"] },
			{ name: "leaf2", parent: "src2", manager: "c2", members: ["c2"] },
			{ name: "gap", parent: "src", manager: "", members: ["w3"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const boundUps: Array<{ name: string; up?: string }> = [];
		const originalBindRole = inner(rt).pool.bindRole.bind(inner(rt).pool);
		inner(rt).pool.bindRole = (name, role, prompt, identity) => {
			boundUps.push({ name, up: identity?.up });
			originalBindRole(name, role, prompt, identity);
		};
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => {};
		inner(rt).pool.setContext = async () => {};
		const latestUp = (name: string) => boundUps.filter((entry) => entry.name === name).at(-1)?.up;
		try {
// 1) boss creates a new department and moves src's current manager m1 there: src's remaining workers and its direct sub-manager must be re-bound to boss.
			const created = await rt.createDepartment("fresh", "m1");
			expect(created.ok, `creating the department should succeed: ${msgOf(created)}`).toBeTruthy();
			expect(latestUp("w1"), `after creation takes the src manager away, w1's superior binding should refresh to boss, got ${latestUp("w1")}`).toBe("boss");
			expect(latestUp("c1"), `after creation takes the src manager away, sub-manager c1's superior binding should refresh to boss, got ${latestUp("c1")}`).toBe("boss");
			expect(latestUp("w3"), `after creation takes the src manager away, w3 in the vacant sub-department gap should rebind to boss, got ${latestUp("w3")}`).toBe("boss");

// 2) boss appoints src2's current manager m2 into the already-vacant mid: src2's remaining members, the one-level-down leaf2 sub-manager,
//    and leaf's sub-manager c1 (custodied by mid through the vacant src) all see their real superior change as the vacancy is filled or opened.
			const beforeAppoint = boundUps.length;
			const appointed = await rt.appointManager("mid", "m2");
			expect(appointed.ok, `filling the vacancy should succeed: ${msgOf(appointed)}`).toBeTruthy();
			expect(findDept(loadTeam(paths), "mid").manager, "The mid manager should be m2").toBe("m2");
// w2/c2's real superior has always been m2 (m2 merely changed department), so they must not be re-wired by this change; see the afterAppoint assertions below.
			expect(latestUp("c1"), `after filling the vacant mid, the grandchild sub-manager c1's superior binding should refresh to m2, got ${latestUp("c1")}`).toBe("m2");
			expect(latestUp("w3"), `after filling the vacant mid, w3 under the vacant src's superior binding should refresh to m2, got ${latestUp("w3")}`).toBe("m2");
			const afterAppoint = boundUps.slice(beforeAppoint).map((entry) => entry.name);
			expect(!afterAppoint.includes("w2"), "w2's direct superior is still m2 and should not rebind").toBeTruthy();
			expect(!afterAppoint.includes("c2"), "c2's direct superior is still m2 and should not rebind").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Department: when a parent department with members is dissolved, the sub-departments' managers and ordinary members follow the binding", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dissolve-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mp", codename: "Paula", role: "manager", department: "p" },
			{ name: "wp", codename: "Pete", role: "worker", department: "p" },
			{ name: "mc", codename: "Cody", role: "manager", department: "c" },
			{ name: "wc", codename: "Coco", role: "worker", department: "c" },
			{ name: "wv", codename: "Quinn", role: "worker", department: "v" },
		]);
		team.departments = [
			{ name: "p", manager: "mp", members: ["mp", "wp"] },
			{ name: "c", parent: "p", manager: "mc", members: ["mc", "wc"] },
			{ name: "v", parent: "p", manager: "", members: ["wv"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound: Array<{ name: string; up?: string; parentDepartment?: string }> = [];
		const originalBindRole = inner(rt).pool.bindRole.bind(inner(rt).pool);
		inner(rt).pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up, parentDepartment: identity?.parentDepartment });
			originalBindRole(name, role, prompt, identity);
		};
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => {};
		inner(rt).pool.setContext = async () => {};
		const latest = (name: string) => bound.filter((entry) => entry.name === name).at(-1);
		try {
			const beforeDissolve = bound.length;
			const dissolved = await rt.suspendDepartment("p", "parent dissolution binding regression");
			expect(dissolved.ok, `dissolution should succeed: ${msgOf(dissolved)}`).toBeTruthy();
			const after = loadTeam(paths);
			expect(!after.departments.some((dept) => dept.name === "p"), "Parent department p should already be dissolved").toBeTruthy();
			expect(after.departments.find((dept) => dept.name === "c")?.parent, "Sub-department c should be reattached at the top level").toBe(undefined);
			expect(after.departments.find((dept) => dept.name === "v")?.parent, "Sub-department v should be reattached at the top level").toBe(undefined);

// Ordinary member wv of a vacant sub-department: up changes from parent manager mp to boss, parentDepartment goes from p to empty.
			expect(latest("wv")?.up, `after dissolution wv's superior binding should be boss, got ${JSON.stringify(latest("wv"))}`).toBe("boss");
			expect(latest("wv")?.parentDepartment, `after dissolution wv's parent binding should be empty, got ${JSON.stringify(latest("wv"))}`).toBe("");
// Sub-department mc that has a manager: up changes from mp to boss, parentDepartment goes from p to empty.
			expect(latest("mc")?.up, `after dissolution sub-manager mc's superior binding should be boss, got ${JSON.stringify(latest("mc"))}`).toBe("boss");
			expect(latest("mc")?.parentDepartment, `after dissolution sub-manager mc's parent binding should be empty, got ${JSON.stringify(latest("mc"))}`).toBe("");
// wc's real superior is always mc, but its parent department changes from p to the level-1 dept, so the parentDepartment closure must be refreshed too.
			const wcRebound = bound.slice(beforeDissolve).filter((entry) => entry.name === "wc").at(-1);
			expect(wcRebound?.up, `wc's superior should stay mc, got ${JSON.stringify(wcRebound)}`).toBe("mc");
			expect(wcRebound?.parentDepartment, `wc's parent department should refresh to empty, got ${JSON.stringify(wcRebound)}`).toBe("");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Department: dissolving an empty parent department still refreshes the parentDepartment binding of attached sub-departments", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-empty-dissolve-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mc", codename: "Cody", role: "manager", department: "c" },
			{ name: "wc", codename: "Coco", role: "worker", department: "c" },
			{ name: "wv", codename: "Quinn", role: "worker", department: "v" },
		]);
		team.departments = [
			{ name: "e", manager: "", members: [] },
			{ name: "c", parent: "e", manager: "mc", members: ["mc", "wc"] },
			{ name: "v", parent: "e", manager: "", members: ["wv"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound: Array<{ name: string; up?: string; parentDepartment?: string }> = [];
		const originalBindRole = inner(rt).pool.bindRole.bind(inner(rt).pool);
		inner(rt).pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up, parentDepartment: identity?.parentDepartment });
			originalBindRole(name, role, prompt, identity);
		};
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => {};
		inner(rt).pool.setContext = async () => {};
		const latest = (name: string) => bound.filter((entry) => entry.name === name).at(-1);
		try {
			const beforeDissolve = bound.length;
			const dissolved = await rt.suspendDepartment("e");
			expect(dissolved.ok, `dissolving the empty parent department should succeed: ${msgOf(dissolved)}`).toBeTruthy();
			const after = loadTeam(paths);
			expect(!after.departments.some((dept) => dept.name === "e"), "Empty parent department e should already be dissolved").toBeTruthy();
			expect(after.departments.find((dept) => dept.name === "c")?.parent, "Sub-department c should be reattached at the top level").toBe(undefined);
			expect(after.departments.find((dept) => dept.name === "v")?.parent, "Sub-department v should be reattached at the top level").toBe(undefined);
			for (const name of ["mc", "wc", "wv"]) {
				const rebound = bound.slice(beforeDissolve).filter((entry) => entry.name === name).at(-1);
				expect(rebound?.parentDepartment, `after dissolving the empty parent department ${name}'s parentDepartment should refresh to empty, got ${JSON.stringify(rebound)}`).toBe("");
			}
			expect(latest("wc")?.up, `wc's superior should stay mc, got ${JSON.stringify(latest("wc"))}`).toBe("mc");
			expect(latest("wv")?.up, `wv's superior should stay boss, got ${JSON.stringify(latest("wv"))}`).toBe("boss");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Department: after recalling the original manager, remaining members (including ordinary members of vacant sub-departments) follow the binding", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-recall-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Owen", role: "manager", department: "d" },
			{ name: "w1", codename: "Liam", role: "worker", department: "d" },
			{ name: "w2", codename: "Noah", role: "worker", department: "c" },
		]);
		team.departments = [
			{ name: "d", manager: "m1", members: ["m1", "w1"] },
			{ name: "c", parent: "d", manager: "", members: ["w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound: Array<{ name: string; up?: string; parentDepartment?: string }> = [];
		const originalBindRole = inner(rt).pool.bindRole.bind(inner(rt).pool);
		inner(rt).pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up });
			originalBindRole(name, role, prompt, identity);
		};
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => {};
		inner(rt).pool.setContext = async () => {};
		const latestUp = (name: string) => bound.filter((entry) => entry.name === name).at(-1)?.up;
		try {
			const fired = await rt.fire(["m1"]);
			expect(fired.ok, `fire should succeed: ${msgOf(fired)}`).toBeTruthy();
			expect(latestUp("w1"), `after the manager leaves w1 should bind to boss, got ${latestUp("w1")}`).toBe("boss");
			expect(latestUp("w2"), `after the manager leaves w2 in the vacant sub-department should bind to boss, got ${latestUp("w2")}`).toBe("boss");

			const recalled = await rt.recall("m1");
			expect(recalled.ok, `recall should succeed: ${msgOf(recalled)}`).toBeTruthy();
			expect(latestUp("w1"), `after recalling the original manager w1 should rebind to m1, got ${latestUp("w1")}`).toBe("m1");
			expect(latestUp("w2"), `after recalling the original manager w2 in the vacant sub-department should rebind to m1, got ${latestUp("w2")}`).toBe("m1");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("scoped-board tools and permissions: a manager reads and writes its own department board, a superior can only read the direct sub-department board read-only, and unauthorized or cross-department writes are rejected", async () => {
	const { ROLE_TOOLS } = __load8;
	const { createBoardTool } = __load14;
	const { createMemberTools } = __load10;
	expect(ROLE_TOOLS.manager.includes("board"), "A manager should have the board tool").toBeTruthy();
	for (const role of ["worker", "reviewer"]) {
		expect(!((ROLE_TOOLS as Record<string, readonly string[]>)[role] ?? []).includes("board"), `${role} must not have the board tool`).toBeTruthy();
	}

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-tool-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Joel", role: "manager", department: "research" },
			{ name: "w1", codename: "Yan", role: "worker", department: "research" },
			{ name: "m2", codename: "Hale", role: "manager", department: "frontend" },
			{ name: "m_qa", codename: "Shen", role: "manager", department: "quality" },
		]);
		team.departments = [
			{ name: "research", manager: "m1", members: ["m1", "w1"] },
			{ name: "frontend", parent: "research", manager: "m2", members: ["m2"] },
			{ name: "quality", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		inner(rt).pool.setContext = async () => {};
		const replies: Array<{ actor: string; text: string }> = [];
		inner(rt).delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor?.name ?? "", text });
		};
		try {
// 1) The member tool front end blocks cross-department writes; legitimate reads and writes emit board events
			const emitted: LoggedEvent[] = [];
			const [m1BoardTool] = createMemberTools(["board"], 1, "manager", "research", (ev) => {
				emitted.push(ev);
				return true;
			}, () => {});
			const badWrite = await runTool(m1BoardTool, "b-bad", { department: "frontend", content: "unauthorized tampering" });
			expect(badWrite.isError && emitted.length === 0, "A manager passing another department together with content should be rejected directly at the tool layer").toBeTruthy();

			const okWrite = await runTool(m1BoardTool, "b-1", { content: "# Research goals\nDeliver on schedule" });
			expect(!okWrite.isError && emitted.length === 1 && emitted[0]?.kind === "board", "A manager writing its own department board should emit a board event").toBeTruthy();
			await inner(rt).delivery.handleMemberBoard({ name: "m1", generation: 1 }, must(emitted[0], "missing board event"));
			expect(rt.readDepartmentBoard("research").includes("Deliver on schedule"), "handleMemberBoard should persist the department board").toBeTruthy();
			expect(replies.at(-1)?.text.includes('Updated the "research" department board'), `should reply with write success: ${replies.at(-1)?.text}`).toBeTruthy();

// 2) An L2 manager writes its own sub-department board; the L1 parent manager may view it read-only, while a sibling manager (quality dept) has no access
			await inner(rt).delivery.handleMemberBoard({ name: "m2", generation: 1 }, { kind: "board", requestId: "r-m2", generation: 1, content: "# Frontend schedule\nUI components" });
			await inner(rt).delivery.handleMemberBoard({ name: "m1", generation: 1 }, { kind: "board", requestId: "r-read-child", generation: 1, department: "frontend" });
			expect(replies.at(-1)?.text.includes("UI components"), `the parent manager should be able to read the direct sub-department board read-only: ${replies.at(-1)?.text}`).toBeTruthy();

			await inner(rt).delivery.handleMemberBoard({ name: "m_qa", generation: 1 }, { kind: "board", requestId: "r-qa-read", generation: 1, department: "research" });
			expect(replies.at(-1)?.text.includes("Refused"), `a sibling manager must not read another department's board: ${replies.at(-1)?.text}`).toBeTruthy();

// 3) Boss may view the level-1 department board read-only, is refused writing it, and is refused jumping levels to view a non-vacant level-2 sub-department board
			const bossBoardTool = createBoardTool(() => rt);
			const bossReadL1 = await runTool(bossBoardTool, "boss-r1", { department: "research" }, undefined, undefined, {});
			expect(!bossReadL1.isError && textOf(bossReadL1).includes("Deliver on schedule"), `boss should be able to read the direct first-level department board read-only: ${textOf(bossReadL1)}`).toBeTruthy();

			const bossWriteL1 = await runTool(bossBoardTool, "boss-w1", { department: "research", content: "unauthorized overwrite" }, undefined, undefined, {});
			expect(bossWriteL1.isError, "boss must not rewrite a department board directly").toBeTruthy();
			expect(textOf(bossWriteL1).includes("cannot be combined with content"), `passing department and content together should report mutually exclusive parameters, not a permission message such as "the board is maintained by that department's manager": ${textOf(bossWriteL1)}`).toBeTruthy();

			const bossReadL2 = await runTool(bossBoardTool, "boss-r2", { department: "frontend" }, undefined, undefined, {});
			expect(bossReadL2.isError && textOf(bossReadL2).includes("sub-department"), `boss must not skip levels to read a sub-department board whose second-level manager sits: ${textOf(bossReadL2)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept(dissolve): only an empty-shell department with no members, no sub-departments, no backlog handover and no unmerged changes may be dissolved (an empty department's worktree is cleaned automatically)", async () => {
	const { execFileSync } = await import("node:child_process");
	const { existsSync } = await import("node:fs");
	const { createDeptTool } = __load9;
	const { createMemberTools } = __load10;
	const { push: pushHandover, acknowledgeHandover } = __load6;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-dissolve-")));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "init\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Joel", role: "manager", department: "research" },
			{ name: "m2", codename: "Hale", role: "manager", department: "frontend" },
			{ name: "m_qa", codename: "Shen", role: "manager", department: "quality" },
		]);
		team.departments = [
			{ name: "research", manager: "m1", members: ["m1"] },
			{ name: "frontend", parent: "research", manager: "m2", members: ["m2"] },
			{ name: "quality", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		inner(rt).pool.setContext = async () => {};
		inner(rt).pool.setMemberDir = async () => {};
		const replies: Array<{ actor: string; text: string }> = [];
		inner(rt).delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor?.name ?? "", text });
		};
		try {
			const bossDeptTool = createDeptTool(() => rt);

// 1) While members are still in office, dissolution is refused with a hint to use dept move or /steward dept suspend
			const hasMember = await runTool(bossDeptTool, "d-1", { action: "dissolve", department: "quality" }, undefined, undefined, {});
			expect(hasMember.isError && textOf(hasMember).includes("active member") && textOf(hasMember).includes("dept suspend"), `dissolution must be rejected while active members remain: ${textOf(hasMember)}`).toBeTruthy();

// 2) Moving m2 back to the parent empties the frontend group, but the parent R&D dept (after also moving m1 to a direct post temporarily) still has sub-departments, so dissolving the parent is still refused
			await rt.moveMembers("research", ["m2"]);
			await rt.moveMembers("", ["m1", "m2"]);
			const hasChild = await runTool(bossDeptTool, "d-2", { action: "dissolve", department: "research" }, undefined, undefined, {});
			expect(hasChild.isError && textOf(hasChild).includes("sub-department"), `dissolution must be rejected while sub-departments remain: ${textOf(hasChild)}`).toBeTruthy();
// Put m1 back in the R&D dept as manager, verifying a manager may dissolve an empty direct sub-department
			await rt.moveMembers("research", ["m1"]);
			await rt.appointManager("research", "m1");

// 3) Dissolution is refused while handover.json still has backlogged handover messages
			const savedHo = pushHandover(paths, "frontend", { kind: "report", from: "w_old", to: "m2", text: "Leftover report" });
			const hasHandover = await runTool(bossDeptTool, "d-3", { action: "dissolve", department: "frontend" }, undefined, undefined, {});
			expect(hasHandover.isError && textOf(hasHandover).includes("undelivered handover message"), `dissolution must be rejected while backlog handover messages exist: ${textOf(hasHandover)}`).toBeTruthy();
			acknowledgeHandover(paths, "frontend", must(savedHo, "handover record missing").id);

// 4) Dissolution is refused while the department main-branch worktree has uncommitted changes; after cleaning up, the parent manager dissolves it via dept(dissolve) and the empty department worktree is removed automatically
			const ensured = rt.ensureDepartmentWorktree("frontend", { owner: "m1" });
			const ensuredRecord = must(ensured.ok ? ensured.record : undefined, "the department worktree was not created");
			expect(existsSync(ensuredRecord.path), "The frontend department worktree should be creatable").toBeTruthy();
			writeFileSync(join(ensuredRecord.path, "dirty.txt"), "unmerged\n", "utf8");
			const dirtyWt = await runTool(bossDeptTool, "d-4", { action: "dissolve", department: "frontend" }, undefined, undefined, {});
			expect(dirtyWt.isError && textOf(dirtyWt).includes("unmerged content"), `dissolution must be rejected while the department worktree has unmerged changes: ${textOf(dirtyWt)}`).toBeTruthy();
			rmSync(join(ensuredRecord.path, "dirty.txt"), { force: true });

// A sibling manager may not dissolve the frontend group under R&D; R&D manager m1 may dissolve the empty direct sub-department frontend group
			const emitted: LoggedEvent[] = [];
			const [qaDeptTool] = createMemberTools(["dept"], 1, "manager", "quality", (ev) => { emitted.push(ev); return true; }, () => {});
			await runTool(qaDeptTool, "m-bad", { action: "dissolve", department: "frontend" });
			await inner(rt).delivery.handleMemberDept({ name: "m_qa", generation: 1 }, emitted.at(-1));
			expect(replies.at(-1)?.text.includes("Refused"), `a sibling manager dissolving another's sub-department must be rejected: ${replies.at(-1)?.text}`).toBeTruthy();

			rt.writeDepartmentBoard("frontend", "# Legacy board");
			const [m1DeptTool] = createMemberTools(["dept"], 1, "manager", "research", (ev) => { emitted.push(ev); return true; }, () => {});
			await runTool(m1DeptTool, "m-ok", { action: "dissolve", department: "frontend" });
			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, emitted.at(-1));
			expect(replies.at(-1)?.text.includes('Dissolved empty department "frontend"') && replies.at(-1)?.text.includes("auto-cleaned the empty-department worktree"), `the parent manager should be able to dissolve an empty direct sub-department and auto-clean the empty-department worktree: ${replies.at(-1)?.text}`).toBeTruthy();
			expect(!existsSync(ensuredRecord.path), "The empty department worktree directory should already be removed automatically").toBeTruthy();
			expect(!rt.team.departments.some((d) => d.name === "frontend"), "The roster should already have removed frontend").toBeTruthy();
			expect(rt.readDepartmentBoard("frontend"), "The dissolved department's board should be cleaned in sync").toBe("");
			expect(Boolean(loadTeam(paths).dissolvedDep?.["frontend"]), "team.json should record dissolvedDep to prevent concurrent revival").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Boss direct-command gate and vacancy auto-expansion: block create_task/talk that bypass a sitting manager, support overrideManager and automatic takeover during manager vacancy", async () => {
	const { createCreateTaskTool } = __load15;
	const { createTalkTool: createBossTalkTool } = __load16;
	const { buildStewardState } = __load7;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-boss-direct-gate-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "Dee", role: "worker", department: "" },
			{ name: "m1", codename: "Joel", role: "manager", department: "research" },
			{ name: "w1", codename: "Luna", role: "worker", department: "research" },
			{ name: "m2", codename: "Chase", role: "manager", department: "cache" },
			{ name: "w2", codename: "Yan", role: "worker", department: "cache" },
		]);
		team.departments = [
			{ name: "research", manager: "m1", members: ["m1", "w1"] },
			{ name: "cache", parent: "research", manager: "m2", members: ["m2", "w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		inner(rt).pool.runTask = async () => ({ status: "done", text: "ok" });
		inner(rt).pool.insert = async () => "";
		inner(rt).pool.setContext = async () => {};
		try {
			const bossCreate = createCreateTaskTool(() => rt);
			const bossTalk = createBossTalkTool(() => rt);
			const bossUpdate = createUpdateTaskTool(() => rt);
			const bossRework = createReworkTaskTool(() => rt);
			const ctx = { cwd: dir };

// 1) Direct members and the level-1 manager in office pass normally
			const rootRes = await runTool(bossCreate, "c-root", { target: "boss", goal: "coordinate the architecture fix" }, undefined, undefined, ctx);
			expect(!rootRes.isError, `creating the root task should be allowed: ${JSON.stringify(rootRes)}`).toBeTruthy();
			const rootTaskId = String(rootRes.details?.taskId ?? "");
			expect(rootTaskId, `the root task should carry a taskId: ${JSON.stringify(rootRes)}`).toBeTruthy();
			const rootUpdate = await runTool(bossUpdate, "u-root", { taskId: rootTaskId, goal: "amend the root goal" }, undefined, undefined, ctx);
			expect(!rootUpdate.isError && rootUpdate.details?.status === "updated", `amending the boss's own root task must stay allowed: ${JSON.stringify(rootUpdate)}`).toBeTruthy();
			const dRes = await runTool(bossCreate, "c-direct", { target: "Dee", goal: "check one line of config" }, undefined, undefined, ctx);
			expect(!dRes.isError && dRes.details?.status === "accepted", `dispatching to a department-less direct member should be allowed: ${JSON.stringify(dRes)}`).toBeTruthy();
			const m1Res = await runTool(bossCreate, "c-m1", { target: "Joel", goal: "own the research refactor" }, undefined, undefined, ctx);
			expect(!m1Res.isError && m1Res.details?.status === "accepted", `dispatching to a sitting first-level manager should be allowed: ${JSON.stringify(m1Res)}`).toBeTruthy();

// 2) Bypassing level-1 manager Lin Zhou to assign directly to R&D member Xiaolu or the level-2 sub-manager Chen Yu -> hard-blocked by default and pointed to Lin Zhou (m1)
			const blockW1 = await runTool(bossCreate, "c-w1", { target: "Luna", goal: "level-skipping dispatch" }, undefined, undefined, ctx);
			expect(blockW1.isError && blockW1.details?.status === "blocked" && textOf(blockW1).includes("Joel(m1)"), `dispatching to a department employee bypassing the sitting manager must be blocked and point to Joel(m1): ${JSON.stringify(blockW1)}`).toBeTruthy();
			const blockM2 = await runTool(bossCreate, "c-m2", { target: "Chase", goal: "level-skipping sub-department dispatch" }, undefined, undefined, ctx);
			expect(blockM2.isError && blockM2.details?.status === "blocked" && textOf(blockM2).includes("Joel(m1)"), `dispatching to a second-level sub-manager while bypassing the first-level sitting manager must be blocked and point to Joel(m1): ${JSON.stringify(blockM2)}`).toBeTruthy();
			const blockTalkW1 = await runTool(bossTalk, "t-w1", { target: "Luna", text: "level-skipping conversation" }, undefined, undefined, ctx);
			expect(blockTalkW1.isError && blockTalkW1.details?.status === "blocked" && textOf(blockTalkW1).includes("Joel(m1)"), `talking directly to a department employee bypassing the sitting manager must be blocked: ${JSON.stringify(blockTalkW1)}`).toBeTruthy();

			// The same direct-command gate must cover contract edits and rework of a task owned by a manager's branch: the tool resolves the task owner from the ledger (the runtime's authorize() only checks the assigner and lets the boss through globally).
			const grandchild = await rt.createTask("w1", "deep research work", "m1", undefined, { title: "deep", readOnly: true });
			expect(grandchild.taskId, `the manager dispatch should yield a taskId: ${JSON.stringify(grandchild)}`).toBeTruthy();
			const blockUpdate = await runTool(bossUpdate, "u-w1", { taskId: grandchild.taskId, goal: "boss edits the grandchild contract directly" }, undefined, undefined, ctx);
			expect(blockUpdate.isError && blockUpdate.details?.status === "blocked" && textOf(blockUpdate).includes("Joel(m1)"), `amending a task past its sitting manager must be blocked and point to Joel(m1): ${JSON.stringify(blockUpdate)}`).toBeTruthy();
			const blockRework = await runTool(bossRework, "r-w1", { taskId: grandchild.taskId, text: "boss sends the grandchild back for rework directly" }, undefined, undefined, ctx);
			expect(blockRework.isError && blockRework.details?.status === "blocked" && textOf(blockRework).includes("Joel(m1)"), `sending a task back for rework past its sitting manager must be blocked and point to Joel(m1): ${JSON.stringify(blockRework)}`).toBeTruthy();

// 3) An explicit overrideManager: true allows emergency cross-level intervention
			const overrideOk = await runTool(bossTalk, "t-override", { target: "Luna", text: "urgent stop-loss notice", overrideManager: true }, undefined, undefined, ctx);
			expect(!overrideOk.isError && overrideOk.details?.status === "sent", `an explicit overrideManager:true should allow an urgent level-skip: ${JSON.stringify(overrideOk)}`).toBeTruthy();
			const overrideUpdate = await runTool(bossUpdate, "u-override", { taskId: grandchild.taskId, goal: "urgent contract edit", overrideManager: true }, undefined, undefined, ctx);
			expect(!overrideUpdate.isError && overrideUpdate.details?.status === "updated", `an explicit overrideManager:true should allow an urgent contract edit: ${JSON.stringify(overrideUpdate)}`).toBeTruthy();
			const overrideRework = await runTool(bossRework, "r-override", { taskId: grandchild.taskId, text: "urgent rework demand", overrideManager: true }, undefined, undefined, ctx);
			expect(!overrideRework.isError && overrideRework.details?.status === "reworked", `an explicit overrideManager:true should allow an urgent rework send-back: ${JSON.stringify(overrideRework)}`).toBeTruthy();

// 4) After level-1 manager Lin Zhou is transferred away leaving the R&D dept manager slot vacant: [TEAM] auto-expands the R&D members, and Boss may manage Xiaolu and Chen Yu without override, but still may not bypass the incumbent Chen Yu to manage Ayan directly
			await rt.settlePending(3000);
			await rt.moveMembers("", ["m1"]);
			const vacantState = must(
				must(
					buildStewardState({ team: rt.reload(), statuses: [], task: "vacancy takeover" }),
					"state block missing",
				).state,
				"state block missing",
			);
			expect(vacantState.includes("research reports (manager vacancy, managed directly): ") &&
					vacantState.includes("Luna(worker)") &&
					vacantState.includes("Chase(manager)/cache") &&
					!vacantState.includes("Yan"), `when a manager is vacant, [TEAM] should auto-expand the vacant department's members, yet still collapse cache staff under their sitting sub-manager:\n${vacantState}`).toBeTruthy();
			const actingW1 = await runTool(bossCreate, "c-vac-w1", { target: "Luna", goal: "vacancy-period direct dispatch" }, undefined, undefined, ctx);
			const actingM2 = await runTool(bossCreate, "c-vac-m2", { target: "Chase", goal: "vacancy-period direct sub-manager dispatch" }, undefined, undefined, ctx);
			expect(!actingW1.isError && !actingM2.isError, "While the first-level manager is vacant the Boss should automatically take over their direct staff and second-level sub-managers").toBeTruthy();
			const vacantUpdate = await runTool(bossUpdate, "u-vac-w1", { taskId: grandchild.taskId, goal: "vacancy-period contract edit" }, undefined, undefined, ctx);
			expect(!vacantUpdate.isError && vacantUpdate.details?.status === "updated", `while the manager post is vacant the Boss should edit the branch's task without override: ${JSON.stringify(vacantUpdate)}`).toBeTruthy();
			const vacantRework = await runTool(bossRework, "r-vac-w1", { taskId: grandchild.taskId, text: "vacancy-period rework demand" }, undefined, undefined, ctx);
			expect(!vacantRework.isError && vacantRework.details?.status === "reworked", `while the manager post is vacant the Boss should send the branch's task back without override: ${JSON.stringify(vacantRework)}`).toBeTruthy();

			const stillBlockedLeaf = await runTool(bossCreate, "c-vac-w2", { target: "Yan", goal: "dispatch past Chase" }, undefined, undefined, ctx);
			expect(stillBlockedLeaf.isError && textOf(stillBlockedLeaf).includes("Chase(m2)"), `while the second-level sub-manager Chase still sits, the Boss still must not dispatch directly to Yan past Chase: ${JSON.stringify(stillBlockedLeaf)}`).toBeTruthy();

			// 5) A task owned by a nested sub-department member is owned by the nearest sitting manager Chase(m2), not the outer vacant seat.
			const nestedTask = await rt.createTask("w2", "nested branch work", "m2");
			expect(nestedTask.taskId, `the nested-branch dispatch should yield a taskId: ${JSON.stringify(nestedTask)}`).toBeTruthy();
			const nestedUpdate = await runTool(bossUpdate, "u-nested", { taskId: nestedTask.taskId, goal: "boss edits the nested contract directly" }, undefined, undefined, ctx);
			expect(nestedUpdate.isError && nestedUpdate.details?.status === "blocked" && textOf(nestedUpdate).includes("Chase(m2)") && !textOf(nestedUpdate).includes("Joel(m1)"), `amending a nested-branch task must be blocked by its nearest manager Chase(m2), not the outer vacant seat: ${JSON.stringify(nestedUpdate)}`).toBeTruthy();
			const nestedRework = await runTool(bossRework, "r-nested", { taskId: nestedTask.taskId, text: "boss sends the nested task back for rework directly" }, undefined, undefined, ctx);
			expect(nestedRework.isError && nestedRework.details?.status === "blocked" && textOf(nestedRework).includes("Chase(m2)"), `sending a nested-branch task back for rework must name Chase(m2): ${JSON.stringify(nestedRework)}`).toBeTruthy();
			const nestedOverride = await runTool(bossUpdate, "u-nested-override", { taskId: nestedTask.taskId, goal: "urgent nested contract edit", overrideManager: true }, undefined, undefined, ctx);
			expect(!nestedOverride.isError && nestedOverride.details?.status === "updated", `an explicit overrideManager:true should allow a nested contract edit: ${JSON.stringify(nestedOverride)}`).toBeTruthy();

			// 6) An owner with no department (direct report) stays a legitimate direct command for both tools.
			const deptlessTask = await rt.createTask("direct1", "direct report work", "boss");
			expect(deptlessTask.taskId, `the direct-report dispatch should yield a taskId: ${JSON.stringify(deptlessTask)}`).toBeTruthy();
			const deptlessUpdate = await runTool(bossUpdate, "u-direct", { taskId: deptlessTask.taskId, goal: "direct contract edit" }, undefined, undefined, ctx);
			expect(!deptlessUpdate.isError && deptlessUpdate.details?.status === "updated", `updating a department-less owner's task must not be gated: ${JSON.stringify(deptlessUpdate)}`).toBeTruthy();
			const deptlessRework = await runTool(bossRework, "r-direct", { taskId: deptlessTask.taskId, text: "direct rework demand" }, undefined, undefined, ctx);
			expect(!deptlessRework.isError && deptlessRework.details?.status === "reworked", `reworking a department-less owner's task must not be gated: ${JSON.stringify(deptlessRework)}`).toBeTruthy();
			await rt.settlePending(3000);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Usage attribution: if a member is moved out of the department while running a task, the closure metrics are no longer attributed to the old department", async () => {
	const { StewardRuntime, freshProject, hireMembers, loadTeam, saveTeam } = __ctx;
	const { dir, paths } = freshProject("usage-dept-move");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Yvie", role: "worker", department: "eng" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	try {
// Real timeline: at activation the usage bucket snapshots the old department eng; mid-way the member is moved to a direct post (department ""), so settling must book under the new affiliation.
		inner(runtime).pool.say = async () => {};
		inner(runtime).pool.runTask = async () => {
			const moved = await runtime.moveMembers("", ["w1"]);
			expect(moved.ok && moved.moved?.includes("w1"), `moving during execution should succeed: ${JSON.stringify(moved)}`).toBeTruthy();
			for (const handler of inner(runtime).pool.eventHandlers) {
				handler("w1", {
					kind: "usage",
					generation: 1,
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
					cost: 0.001,
				});
			}
			return { status: "done", text: "completed" };
		};
		await runtime.executeTask("t-usage-move", "w1", "test attribution", `${paths.root}/deliverables/t-usage-move.md`);
		const rec = runtime.taskMetrics().find((m) => m.taskId === "t-usage-move");
		expect(rec, `metrics should be written: ${JSON.stringify(runtime.taskMetrics())}`).toBeTruthy();
		expect(
			must(rec, "metrics not written").department,
			`after moving to direct report the closure metrics should be attributed to boss (the old eng bucket must be migrated): ${JSON.stringify(rec)}`,
		).toBe("");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Department dissolution: when the department board is unreadable, the warning text must not be stored in the recall snapshot, and the original placeholder file is kept", async () => {
	const { existsSync, mkdirSync } = await import("node:fs");
	const { departmentBoardFile } = __load17;
	const { takeDepartmentBoardSnapshot } = __load18;
	const { dir, paths } = freshProject("dept-dissolve-unreadable-board");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Adam", role: "manager", department: "eng" },
		{ name: "w1", codename: "Yvie", role: "worker", department: "eng" },
	]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);
	const boardPath = departmentBoardFile(paths, "eng");
	mkdirSync(boardPath, { recursive: true });
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	inner(rt).pool.say = async () => {};
	inner(rt).pool.insert = async () => "";
	inner(rt).pool.setContext = async () => {};
	try {
		const res = await rt.suspendDepartment("eng", "test dissolving with an unreadable board");
		expect(res.ok, `dissolution should succeed: ${JSON.stringify(res)}`).toBeTruthy();
		expect(msgOf(res).includes("unreadable"), `the dissolution receipt should explicitly warn that the board is unreadable: ${msgOf(res)}`).toBeTruthy();
		expect(existsSync(boardPath), "An unreadable placeholder path must not be silently deleted during dissolution").toBeTruthy();
		const snapshot = takeDepartmentBoardSnapshot(paths, "eng", Date.now());
		expect(snapshot, `the unreadable warning text must not be saved as the department board recall snapshot: ${JSON.stringify(snapshot)}`).toBe(undefined);
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Department creation and move task transfer: both Boss/manager department creation and move hand unsettled tasks of transferred-in members to the target manager for closure", async () => {
	const { readHandover, loadHandover } = __load6;
	const { readMemberTasksFromDisk } = __load13;
	const { dir, paths } = freshProject("dept-create-transfer-tasks");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Ash", role: "worker", department: "" },
		{ name: "w1", codename: "Nina", role: "worker", department: "" },
		{ name: "w2", codename: "Cara", role: "worker", department: "" },
		{ name: "m2", codename: "Milo", role: "worker", department: "" },
		{ name: "w3", codename: "Finn", role: "worker", department: "" },
		{ name: "q1", codename: "Lani", role: "worker", department: "" },
		{ name: "w4", codename: "Glen", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const notices = new Map<string, string[]>();
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
		},
	});
	rt.start();
	const recordSay = async (name: string, text: string) => {
		const list = notices.get(name) ?? [];
		list.push(text);
		notices.set(name, list);
	};
	inner(rt).pool.say = recordSay;
	inner(rt).pool.insert = async (name, text) => {
		await recordSay(name, text);
		return "";
	};
	inner(rt).pool.setContext = async () => {};
	inner(rt).pool.rebind = async () => {};
	try {
// 1) Pre-seed several open orders:
//    - t-m1-own: boss -> m1 (an order under the new manager itself; never transferred to itself)
//    - t-w1-act: boss -> w1 (active, with in-memory pending + waitBarrier + usage bucket; must be transferred to m1)
//    - t-w2-rev: boss -> w2 (pending_review; must be transferred to m1 with an acceptance-pending hint)
//    - t-w1-usr: user -> w1 (a /steward focus user-direct order; must not be hijacked)
//    - t-w4-move: boss -> w4 (later exercises the two-step create + move transfer to q1)
		const now = Date.now();
		inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m1-own", {
				taskId: "t-m1-own",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "m1's own task",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-m1-own.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w1-act", {
				taskId: "t-w1-act",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w1's in-progress task",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-w1-act.md`,
				createdAt: now,
				generation: 1,
				run: { sender: "boss", generation: 1, acceptedAt: now },
			});
			tasks.set("t-w2-rev", {
				taskId: "t-w2-rev",
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w2's task pending review",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-w2-rev.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w1-usr", {
				taskId: "t-w1-usr",
				target: "w1",
				assigner: "user",
				assignerLabel: "user",
				text: "User direct task",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-w1-usr.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w4-move", {
				taskId: "t-w4-move",
				target: "w4",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w4's task pending two-step handover",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-w4-move.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty(undefined);
		}, { strict: true });
		inner(rt).pending.set("t-w1-act", {
			taskId: "t-w1-act",
			target: "w1",
			text: "w1's in-progress task",
			reportPath: `${paths.root}/deliverables/t-w1-act.md`,
			assigner: "boss",
			sender: "boss",
			generation: 1,
			acceptedAt: now,
			cancellation: new AbortController(),
		});
// Simulate Boss currently holding a convergence barrier waiting for t-w1-act, plus in-flight usage buckets for w1/m1
		inner(rt).waitBarriers.arm("boss", ["t-w1-act"]);
		const zeroSnap = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
		inner(rt).usageTracker.activatePrimary("t-m1-own", { member: "m1", generation: 1, role: "worker", department: "", worktree: false, startedAt: now }, zeroSnap);
		inner(rt).usageTracker.activatePrimary("t-w1-act", { member: "w1", generation: 1, role: "worker", department: "", worktree: false, startedAt: now }, zeroSnap);

		const created = await rt.createDepartment("research", "m1", { members: ["w1", "w2", "m2", "w3"] });
		expect(created.ok, `Boss department creation should succeed: ${msgOf(created)}`).toBeTruthy();
		expect(msgOf(created).includes("t-w1-act") && msgOf(created).includes("t-w2-rev"), `the creation receipt should list the transferred tasks: ${msgOf(created)}`).toBeTruthy();
		expect(!msgOf(created).includes("t-m1-own") && !msgOf(created).includes("t-w1-usr"), `the manager's own task and user-direct tasks must not be wrongly transferred: ${msgOf(created)}`).toBeTruthy();

// Check the ledger and the in-memory pending map
		expect(rt.assignedTasks.get("t-m1-own")?.assigner, "The new manager's own old task is still accepted by boss").toBe("boss");
		expect(rt.assignedTasks.get("t-w1-usr")?.assigner, "A user-direct task must not be hijacked").toBe("user");
		expect(rt.assignedTasks.get("t-w1-act")?.assigner === "m1" && rt.assignedTasks.get("t-w1-act")?.assignerDepartment === "research", `t-w1-act should transfer to m1/research: ${JSON.stringify(rt.assignedTasks.get("t-w1-act"))}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-w1-act")?.run?.sender, `t-w1-act run.sender should be synced to the new manager's codename: ${JSON.stringify(rt.assignedTasks.get("t-w1-act")?.run)}`).toBe("Ash");
		expect(inner(rt).pending.get("t-w1-act")?.assigner === "m1" && inner(rt).pending.get("t-w1-act")?.assignerDepartment === "research", `the in-memory pending should rebind to m1/research in sync: ${JSON.stringify(inner(rt).pending.get("t-w1-act"))}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-w2-rev")?.assigner === "m1" && rt.assignedTasks.get("t-w2-rev")?.assignerDepartment === "research", "t-w2-rev should transfer to m1/research").toBeTruthy();
		expect(!inner(rt).waitBarriers.has("boss"), "After t-w1-act is transferred, the barrier where boss waits on that task should settle automatically instead of waiting forever").toBeTruthy();

// Check the usage-bucket department migration (Bug A)
		const settledM1 = inner(rt).usageTracker.consumeTask("m1", 1, "t-m1-own", zeroSnap);
		const settledW1 = inner(rt).usageTracker.consumeTask("w1", 1, "t-w1-act", zeroSnap);
		expect(settledM1?.meta?.department, `the new manager's usage bucket should migrate to research: ${JSON.stringify(settledM1)}`).toBe("research");
		expect(settledW1?.meta?.department, `the transferred-in member's usage bucket should migrate to research: ${JSON.stringify(settledW1)}`).toBe("research");

// Check the notification copy: m1 receives the transferred order (with the acceptance-pending marker), w1 receives the superior-change notice
		const m1Notices = (notices.get("m1") ?? []).join("\n");
		const w1Notices = (notices.get("w1") ?? []).join("\n");
		expect(m1Notices.includes("t-w1-act") && m1Notices.includes("t-w2-rev(pending review)"), `the new manager notice should list the taken-over tasks and their pending-review states: ${m1Notices}`).toBeTruthy();
		expect(w1Notices.includes("t-w1-act") && w1Notices.includes("Ash"), `the transferred-in member notice should say old tasks now report to the new manager: ${w1Notices}`).toBeTruthy();

// Check that the new manager m1 can view and settle the transferred order, and that w1's submission receipts route to m1 rather than boss
		const m1View = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-w2-rev");
		expect(
			m1View.includes("[TASK t-w2-rev]") &&
// The layout comes from runtime-tasks.ts (Ayan wave 1, translation pending): bilingual, so either phrasing passes.
				(m1View.includes("Owner: w2")), `the new manager should be able to get_task the transferred task: ${m1View}`).toBeTruthy();
		const finishByNewMgr = await rt.finishTask("m1", "t-w2-rev", { outcome: "done", summary: "the new manager accepted" });
		expect(finishByNewMgr.ok, `the new manager should be able to finish_task the transferred task directly: ${msgOf(finishByNewMgr)}`).toBeTruthy();

		const bossCountBeforeReport = bossDeliveries.length;
		const m1NoticeBeforeReport = (notices.get("m1") ?? []).length;
		inner(rt).delivery.deliverReport(memberOf(rt.team, "w1"), { kind: "done", taskId: "t-w1-act", text: "w1 finished and handed in" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bossDeliveries.length, `after the transfer w1's hand-in should no longer go back to boss: ${JSON.stringify(bossDeliveries)}`).toBe(bossCountBeforeReport);
		const m1AfterReport = (notices.get("m1") ?? []).slice(m1NoticeBeforeReport).join("\n");
		expect(m1AfterReport.includes("t-w1-act") && m1AfterReport.includes("w1 finished and handed in"), `w1's hand-in should be routed to the new manager m1: ${m1AfterReport}`).toBeTruthy();

// 2) Level-1 manager m1 creates the sub-department "frontend group" (manager m2, moving in w3); m1's order for w3 must be transferred to m2, while m2's own order stays with m1
		inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m2-own", {
				taskId: "t-m2-own",
				target: "m2",
				assigner: "m1",
				assignerLabel: "Ash",
				assignerDepartment: "research",
				assignerGeneration: 1,
				text: "m2's own first-level department task",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-m2-own.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w3-sub", {
				taskId: "t-w3-sub",
				target: "w3",
				assigner: "m1",
				assignerLabel: "Ash",
				assignerDepartment: "research",
				assignerGeneration: 1,
				text: "w3's first-level department task",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-w3-sub.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty(undefined);
		}, { strict: true });

		const subCreated = await rt.createDepartment("frontend", "m2", { parent: "research", members: ["w3"], actor: "m1" });
		expect(subCreated.ok, `the first-level manager creating a sub-department should succeed: ${msgOf(subCreated)}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-m2-own")?.assigner, "The sub-manager's own old task is still accepted by the first-level manager").toBe("m1");
		expect(rt.assignedTasks.get("t-w3-sub")?.assigner === "m2" && rt.assignedTasks.get("t-w3-sub")?.assignerDepartment === "frontend", `w3's task should transfer to sub-manager m2/frontend: ${JSON.stringify(rt.assignedTasks.get("t-w3-sub"))}`).toBeTruthy();
		const finishBySubMgr = await rt.finishTask("m2", "t-w3-sub", { outcome: "done", summary: "the sub-manager accepted" });
		expect(finishBySubMgr.ok, `the sub-manager should be able to finish_task the transferred task directly: ${msgOf(finishBySubMgr)}`).toBeTruthy();

// 3) Two-step department creation (create without members first, then move) must also transfer Boss's order for w4 to q1
		const qaCreated = await rt.createDepartment("quality", "q1");
		expect(qaCreated.ok, `creating the quality department should succeed: ${msgOf(qaCreated)}`).toBeTruthy();
		const q1NoticeBeforeMove = (notices.get("q1") ?? []).length;
		const movedW4 = await rt.moveMembers("quality", ["w4"]);
		expect(movedW4.ok && msgOf(movedW4).includes("t-w4-move"), `after move moves the member in, the task should transfer to the target manager: ${msgOf(movedW4)}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-w4-move")?.assigner === "q1" && rt.assignedTasks.get("t-w4-move")?.assignerDepartment === "quality", "t-w4-move should transfer to q1/quality").toBeTruthy();
		const q1MoveNotice = (notices.get("q1") ?? []).slice(q1NoticeBeforeMove).join("\n");
		expect(q1MoveNotice.includes("t-w4-move(pending review)"), `the target manager q1 should receive the transferred-task notice: ${q1MoveNotice}`).toBeTruthy();
		expect((await rt.finishTask("q1", "t-w4-move", { outcome: "done" })).ok, "q1 should be able to close t-w4-move").toBeTruthy();

// 4) Pulling the original department's manager away to build a new department (Bug B): the old department's handover book must register the vacancy and drain the old department's buffer; the original orders moving along with the manager update assignerDepartment
		inner(rt).followUpBatcher.enqueue("q1", {
			kind: "receipt",
			from: "qa-legacy",
			department: "quality",
			taskId: "t-qa-leftover",
			text: "Old quality department receipt",
		});
		inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-q1-follow", {
				taskId: "t-q1-follow",
				target: "w4",
				assigner: "q1",
				assignerLabel: "Lani",
				assignerDepartment: "quality",
				assignerGeneration: 1,
				text: "Task moved into the new department together with q1",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-q1-follow.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty(undefined);
		}, { strict: true });

		const migrated = await rt.createDepartment("platform-quality", "q1", { members: ["w4"] });
		expect(migrated.ok, `taking the original manager to create a new department should succeed: ${msgOf(migrated)}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-q1-follow")?.assignerDepartment, `the old task moving into the new department with the original manager should have assignerDepartment updated to the new department: ${JSON.stringify(rt.assignedTasks.get("t-q1-follow"))}`).toBe("platform-quality");
		const qaHandover = readHandover(paths, "quality");
		expect(qaHandover.some((item) => item.taskId === "t-qa-leftover"), `when the original manager is taken to create a new department, the old department's undelivered buffered receipts should fall into the old department's handover book: ${JSON.stringify(qaHandover)}`).toBeTruthy();
		const book = loadHandover(paths);
		expect(typeof book.departments?.["quality"]?.vacated?.q1, `when the original manager is taken to create a new department, the old department should register the vacancy in the handover book: ${JSON.stringify(book.departments?.["quality"])}`).toBe("number");
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
