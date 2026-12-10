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

/** 用例自建的临时目录：断言中途抛错时也能在 afterEach 里收干净，别把 /tmp 留给下一个人。 */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});


it("部长空缺期代理穿透：upOf 与 authz 对齐、父部长可代管空缺子部门工单并收交接提醒、补任后自动收回", async () => {
	const { readMemberTasksFromDisk } = __load13;
	const { readHandover } = __load6;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-vacant-proxy-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "l2", codename: "陈屿", role: "worker", department: "eng" },
			{ name: "w_leaf", codename: "林叶", role: "worker", department: "eng" },
			{ name: "w_cand", codename: "苏禾", role: "worker", department: "eng" },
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
					assignerLabel: "陈屿",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "空缺前遗留的子部门任务",
					state: "active",
					reportPath: join(paths.reports, "t-orphan-cache.md"),
					createdAt: Date.now() - 1000,
				});
				markDirty(undefined);
			});
			rt.reload();

			// 空缺前：严格逐级隔离
			let snap = loadTeam(paths);
			expect(!authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "在岗时孙员工不得越级 talk 父部长").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "在岗时父部长不得越级 talk 孙员工").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "在岗时父部长不得越级派活孙员工").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "finish_task", assigner: "l2", assignerDepartment: "cache" }).ok, "在岗时父部长不得代结子部长工单").toBeTruthy();
			expect(!readMemberTasksFromDisk(paths.root, "l1", "manager").includes("t-orphan-cache"), "在岗时父部长 get_task 不含子部门内部单").toBeTruthy();

			// 制造 cache 部长空缺（将 l2 调回直属 boss）
			const vac = await rt.moveMembers("", ["l2"]);
			expect(vac.ok, `制造空缺失败：${msgOf(vac)}`).toBeTruthy();
			snap = loadTeam(paths);

			// 1) 空缺期穿透：w_leaf <-> l1 互开 talk，l1 可对 w_leaf create_task / note，并可代管 cache 遗留单
			expect(authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "cache 空缺时 w_leaf 应可 talk 代理上级 l1").toBeTruthy();
			expect(!authorize(snap, { from: "w_leaf", action: "talk", target: "boss" }).ok, "父部长 l1 在岗时 w_leaf 仍不得直接 talk boss").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "cache 空缺时父部长 l1 应可 talk w_leaf").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "cache 空缺时父部长 l1 应可临时 create_task 给 w_leaf").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "note", target: "w_leaf" }).ok, "cache 空缺时父部长 l1 应可给 w_leaf 留 note").toBeTruthy();
			expect(authorize(snap, { from: "l1", action: "finish_task", assigner: "l2", assignerDepartment: "cache" }).ok, "cache 空缺时父部长 l1 应可代结 cache 遗留工单").toBeTruthy();
			const l1Tasks = readMemberTasksFromDisk(paths.root, "l1", "manager");
			expect(l1Tasks.includes("t-orphan-cache"), `cache 空缺时父部长 get_task 应可见遗留工单：${l1Tasks}`).toBeTruthy();

			// 2) 空缺期 w_leaf 交卷 report(done)：进 cache 交接簿 + 同步给父部长 l1 发空缺交接提醒
			inserts.length = 0;
			inner(rt).delivery.deliverReport(memberOf(loadTeam(paths), "w_leaf"), {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-orphan-cache",
				text: "已完成遗留任务",
			});
			expect(readHandover(paths, "cache").some((h) => h.taskId === "t-orphan-cache"), "报告仍应存入 cache 交接簿").toBeTruthy();
			expect(inserts.some((x) => x.who === "l1" && x.text.includes("vacant-department handover reminder") && x.text.includes("t-orphan-cache")), `代理上级 l1 应收到空缺部门交接提醒：${JSON.stringify(inserts)}`).toBeTruthy();

			// 父部长 l1 可直接代为 update_task & finish_task 结掉该遗留单
			const upd = await rt.updateTask("l1", "t-orphan-cache", { verify: "pnpm check" });
			expect(upd.ok, `代理上级应可 update_task 遗留单：${msgOf(upd)}`).toBeTruthy();
			const fin = await rt.finishTask("l1", "t-orphan-cache");
			expect(fin.ok, `代理上级应可 finish_task 遗留单：${msgOf(fin)}`).toBeTruthy();

			// 3) 补任新部长 w_cand 后，空缺结束，代理穿透立即自动收回
			const fill = await rt.appointManager("cache", "w_cand", { actor: "l1" });
			expect(fill.ok, `补任失败：${msgOf(fill)}`).toBeTruthy();
			snap = loadTeam(paths);
			expect(!authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "补任后 w_leaf 不得再越级 talk l1").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "补任后 l1 不得再越级 talk w_leaf").toBeTruthy();
			expect(!authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "补任后 l1 不得再越级派活 w_leaf").toBeTruthy();

			// 4) 若一级父部 eng 也空缺，二级部长 w_cand 可临时 talk boss；补任 eng 后自动收回
			await rt.moveMembers("", ["l1"]);
			snap = loadTeam(paths);
			expect(authorize(snap, { from: "w_cand", action: "talk", target: "boss" }).ok, "父部 eng 空缺时子部长应可临时 talk boss").toBeTruthy();
			await rt.appointManager("eng", "l1");
			snap = loadTeam(paths);
			expect(!authorize(snap, { from: "w_cand", action: "talk", target: "boss" }).ok, "父部补任后子部长应恢复禁止直连 talk boss").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("任务树逐级结单校验：多根任务与用户直派互不卡死、三级孙工单暴露部门与派活人、中间层结 done 拦未结子单", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-tree-finish-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "l2", codename: "陈屿", role: "worker", department: "eng" },
			{ name: "w_leaf", codename: "林叶", role: "worker", department: "eng" },
			{ name: "w_direct", codename: "阿直", role: "worker", department: "" },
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
				// 根任务 A（无未结子单）
				tasks.set("t-root-a", {
					taskId: "t-root-a",
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-root-a",
					text: "目标 A：文档更新",
					state: "active",
					reportPath: join(paths.reports, "t-root-a.md"),
					createdAt: now - 5000,
				});
				// 根任务 B → 一级部长单 → 二级部长单 → 三级孙工单（对 boss 默认两级不可见）
				tasks.set("t-root-b", {
					taskId: "t-root-b",
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-root-b",
					text: "目标 B：缓存重构",
					state: "active",
					reportPath: join(paths.reports, "t-root-b.md"),
					createdAt: now - 4000,
				});
				tasks.set("t-l1", {
					taskId: "t-l1",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					parentTaskId: "t-root-b",
					rootTaskId: "t-root-b",
					text: "一级统筹",
					state: "pending_review",
					reportPath: join(paths.reports, "t-l1.md"),
					createdAt: now - 3000,
				});
				tasks.set("t-l2", {
					taskId: "t-l2",
					target: "l2",
					assigner: "l1",
					assignerLabel: "周宁",
					assignerDepartment: "eng",
					parentTaskId: "t-l1",
					rootTaskId: "t-root-b",
					text: "二级缓存拆分",
					state: "pending_review",
					reportPath: join(paths.reports, "t-l2.md"),
					createdAt: now - 2000,
				});
				tasks.set("t-leaf", {
					taskId: "t-leaf",
					target: "w_leaf",
					assigner: "l2",
					assignerLabel: "陈屿",
					assignerDepartment: "cache",
					parentTaskId: "t-l2",
					rootTaskId: "t-root-b",
					text: "三级写锁实现",
					state: "active",
					reportPath: join(paths.reports, "t-leaf.md"),
					createdAt: now - 1000,
				});
				// 用户直派独立单（独立 rootTaskId === 自身）
				tasks.set("t-user-indep", {
					taskId: "t-user-indep",
					target: "w_direct",
					assigner: "user",
					assignerLabel: "用户",
					rootTaskId: "t-user-indep",
					text: "用户临时直派单",
					state: "active",
					reportPath: join(paths.reports, "t-user-indep.md"),
					createdAt: now - 500,
				});
				markDirty(undefined);
			});
			rt.reload();

			// 1) 多根任务并行 & 用户直派独立单：根任务 A 无子单，可直接结单，不被 B 的子树或用户直派单卡死
			const finA = await rt.finishTask("boss", "t-root-a");
			expect(finA.ok, `根任务 A 不应被根任务 B 或用户直派单阻塞：${msgOf(finA)}`).toBeTruthy();

			// 2) 中间层逐级卡口：l1 试图在 t-leaf 未结前把 t-l2 结为 done → 被拦截并列出未结子单
			const finL2Early = await rt.finishTask("l1", "t-l2");
			expect(!finL2Early.ok && msgOf(finL2Early).includes("t-leaf") && msgOf(finL2Early).includes("cache"), `t-l2 名下有未结子单 t-leaf 时不得结为 done：${msgOf(finL2Early)}`).toBeTruthy();

			// 3) 即使 boss 试图结根任务 B，报错要暴露被两级隐藏的三级孙工单部门与派活人，且支持按 taskId 查详情
			const finBEarly = await rt.finishTask("boss", "t-root-b");
			expect(!finBEarly.ok &&
				msgOf(finBEarly).includes("t-leaf") &&
				msgOf(finBEarly).includes("cache") &&
				msgOf(finBEarly).includes("林叶") &&
				msgOf(finBEarly).includes("陈屿"), `根任务 B 结单报错应明确给出隐藏孙工单的部门、负责人与派活人：${msgOf(finBEarly)}`).toBeTruthy();
			const leafDetail = rt.getTaskText({ taskId: "t-leaf" });
			expect(leafDetail.includes("t-leaf") && leafDetail.includes("三级写锁实现"), `boss 按 taskId 应可穿透查孙工单详情：${leafDetail}`).toBeTruthy();

			// 4) 按自底向上顺序逐级结清后，根任务 B 顺利结单（此时用户直派单 t-user-indep 仍在途，不卡 B）
			expect((await rt.finishTask("l2", "t-leaf")).ok, "二级部长先结清三级孙工单").toBeTruthy();
			expect((await rt.finishTask("l1", "t-l2")).ok, "一级部长随后结清二级部长工单").toBeTruthy();
			expect((await rt.finishTask("boss", "t-l1")).ok, "boss 结清一级部长工单").toBeTruthy();
			const finB = await rt.finishTask("boss", "t-root-b");
			expect(finB.ok, `根任务 B 子树结清后应可顺利结单，不被用户直派单卡死：${msgOf(finB)}`).toBeTruthy();

			// 5) outcome: "cancelled" 允许直接作废带未结子单的分支（防死锁）
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-cancel-parent", {
					taskId: "t-cancel-parent",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-cancel-parent",
					text: "待取消父单",
					state: "active",
					reportPath: join(paths.reports, "t-cancel-parent.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-cancel-child", {
					taskId: "t-cancel-child",
					target: "l2",
					assigner: "l1",
					assignerLabel: "周宁",
					assignerDepartment: "eng",
					parentTaskId: "t-cancel-parent",
					rootTaskId: "t-cancel-parent",
					text: "未结子单",
					state: "active",
					reportPath: join(paths.reports, "t-cancel-child.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const cancelParent = await rt.finishTask("boss", "t-cancel-parent", { outcome: "cancelled" });
			expect(cancelParent.ok, `outcome=cancelled 不应被未结子单阻塞：${msgOf(cancelParent)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：跨部调任部长重定向回执、换任抽取 followUpBatcher 并在旧部长 running 时照常回放交接、move 调离部长登记空缺", async () => {
	const { departmentOfVacated, loadHandover, readHandover } = __load6;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-lead-edge-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_a", codename: "甲部长", role: "manager", department: "dept_a" },
			{ name: "w_a", codename: "甲员", role: "worker", department: "dept_a" },
			{ name: "m_b", codename: "乙部长", role: "manager", department: "dept_b" },
			{ name: "w_b", codename: "乙员", role: "worker", department: "dept_b" },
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

			// 1) m_a 仍处于 running 态且在 followUpBatcher 中攒有 dept_a 回执；换任 w_a 为 dept_a 部长后：
			//    - 旧部长 followUpBatcher 中的 dept_a 回执应被抽取进交接簿并由新部长 w_a 收到（即使旧部长仍在 running！）
			//    - 本部门剩余下属/成员应被刷新绑定
			rt.tracker.begin("m_a", "t-ma-running");
			inner(rt).followUpBatcher.enqueue("m_a", { from: "w_a", taskId: "t-old-a", department: "dept_a", text: "旧缓冲回执" });
			const swap = await rt.appointManager("dept_a", "w_a");
			expect(swap.ok, `换任应成功：${msgOf(swap)}`).toBeTruthy();
			expect(inserts.some((x) => x.who === "w_a" && x.text.includes("旧缓冲回执")), `旧部长 running 不得阻止新部长接收抽出的 followUp 交接回执：${JSON.stringify(inserts)}`).toBeTruthy();

			// 2) 若前部长 w_a 又被 dept lead 跨部任命为 dept_b 部长（仍是 manager 角色！），且 dept_a 尚有归其名下的旧回执，
			//    deliverMemberDirect 必须识别 w_a 已不再是 dept_a 部长，重定向到 dept_a 现任部长或交接簿，而非误投到 dept_b。
			const moveToB = await rt.appointManager("dept_b", "w_a");
			expect(moveToB.ok, `跨部任免应成功：${msgOf(moveToB)}`).toBeTruthy();
			// 造一条旧 dept_a 归属 w_a 的工单，并把 dept_a 部长置空以验证重定向至 dept_a 交接簿。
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
					assignerLabel: "甲员",
					assignerDepartment: "dept_a",
					text: "旧部门任务",
					state: "pending_review",
					reportPath: join(paths.reports, "t-cross-mgr.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			inserts.length = 0;
			inner(rt).delivery.deliverMemberDirect("w_a", "旧部门完工回执", {
				from: "m_a",
				taskId: "t-cross-mgr",
				department: "dept_a",
			});
			expect(!inserts.some((x) => x.who === "w_a"), `跨部调任他部部长后不得误收旧部门回执：${JSON.stringify(inserts)}`).toBeTruthy();
			expect(readHandover(paths, "dept_a").some((h) => h.taskId === "t-cross-mgr"), "旧部门回执应转入 dept_a 交接簿").toBeTruthy();

			// 3) dept move 直接把 dept_b 现任部长 w_a 调离为直属：必须释放 waitBarriers 并登记 dept_b 空缺。
			rt.armWaitBarrier(
				"w_a",
				{ seconds: 60, mode: "all", tasks: ["t-b-1"] } as unknown as Parameters<typeof rt.armWaitBarrier>[1],
			);
			const movedOut = await rt.moveMembers("", ["w_a"]);
			expect(movedOut.ok, `调离部长应成功：${msgOf(movedOut)}`).toBeTruthy();
			expect(!inner(rt).waitBarriers.has("w_a"), "move 调离部长后必须释放其 waitBarrier").toBeTruthy();
			expect(departmentOfVacated(loadHandover(paths), "w_a"), `move 调离部长后应登记 dept_b 空缺：${JSON.stringify(loadHandover(paths).departments.dept_b)}`).toBe("dept_b");
			const wbBinding = boundUps.filter((entry) => entry.name === "w_b").at(-1);
			expect(wbBinding?.up, `move 调走 dept_b 部长后 w_b 的上级绑定应刷新为 boss，实际 ${JSON.stringify(wbBinding)}`).toBe("boss");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：中间单取消仍阻断祖父结单、用户直派单不误卡 soleBossRoot、多级空缺穿透与代理结单清交接簿", async () => {
	const { push: pushHandover, readHandover } = __load6;
	const { actingVacantDeptsOf } = __load13;
	const { authorize } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-vacancy-tree-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "一级帅", role: "manager", department: "d1" },
			{ name: "w2", codename: "二级员", role: "worker", department: "d2" },
			{ name: "w3", codename: "三级员", role: "worker", department: "d3" },
		]);
		// 构造 3 级部门树：d1(l1在岗) -> d2(空缺) -> d3(空缺)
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

			// 1) 中间单 t-mid 取消进入历史后，仍活跃的孙单 t-grand 必须继续阻断祖父单 t-gp 结为 done
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-gp", {
					taskId: "t-gp",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-gp",
					text: "祖父任务",
					state: "pending_review",
					reportPath: join(paths.reports, "t-gp.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-mid", {
					taskId: "t-mid",
					target: "w2",
					assigner: "l1",
					assignerLabel: "一级帅",
					assignerDepartment: "d1",
					parentTaskId: "t-gp",
					rootTaskId: "t-gp",
					text: "中间任务",
					state: "active",
					reportPath: join(paths.reports, "t-mid.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-grand", {
					taskId: "t-grand",
					target: "w3",
					assigner: "w2",
					assignerLabel: "二级员",
					assignerDepartment: "d2",
					parentTaskId: "t-mid",
					rootTaskId: "t-gp",
					text: "孙任务",
					state: "active",
					reportPath: join(paths.reports, "t-grand.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const cancelMid = await rt.finishTask("l1", "t-mid", { outcome: "cancelled" });
			expect(cancelMid.ok, `取消中间单应成功：${msgOf(cancelMid)}`).toBeTruthy();
			const gpBlocked = await rt.finishTask("boss", "t-gp", { outcome: "done" });
			expect(!gpBlocked.ok && msgOf(gpBlocked).includes("t-grand"), `中间单取消后，在途孙单仍应阻断祖父单 done：${msgOf(gpBlocked)}`).toBeTruthy();

			// 2) 多级空缺：d2 与 d3 均空缺时，l1 是 d2/d3 的代理上级
			//    - actingVacantDeptsOf 含 d2 与 d3（供 rack wait 校验）
			//    - authz worktree/dept 放行 l1 操作 d3
			//    - l1 可通过 appointManager 直接任命 d3 部长
			const acting = actingVacantDeptsOf(paths.root, "l1", "manager");
			expect(acting.has("d2") && acting.has("d3"), `l1 应代理空缺 d2/d3：${JSON.stringify([...acting])}`).toBeTruthy();
			expect(authorize(loadTeam(paths), { from: "l1", action: "worktree", department: "d3" }).ok, "l1 应有权操作多级空缺 d3 的 worktree").toBeTruthy();
			expect(authorize(loadTeam(paths), { from: "l1", action: "dept", department: "d3" }).ok, "l1 应有权操作多级空缺 d3 的 dept").toBeTruthy();

			// 3) 代理上级提前结清 d2 名下工单 t-grand 后，d2 交接簿中该工单陈旧回执应同步清理
			pushHandover(paths, "d2", {
				kind: "receipt",
				from: "w3",
				to: "w2",
				taskId: "t-grand",
				text: "陈旧回执",
			});
			expect(readHandover(paths, "d2").some((h) => h.taskId === "t-grand"), "应先落盘交接簿条目").toBeTruthy();
			const finGrand = await rt.finishTask("l1", "t-grand", { outcome: "done" });
			expect(finGrand.ok, `代理上级 l1 应可结单 d2 派出的 t-grand：${msgOf(finGrand)}`).toBeTruthy();
			expect(!readHandover(paths, "d2").some((h) => h.taskId === "t-grand"), "结单后应清除 d2 交接簿内该工单陈旧回执").toBeTruthy();
			expect((await rt.finishTask("boss", "t-gp", { outcome: "done" })).ok, "孙单结清后祖父单应顺利结单").toBeTruthy();

			// l1 任命 w3 为 d3 部长（跨空缺 d2）
			const apptD3 = await rt.appointManager("d3", "w3", { actor: "l1" });
			expect(apptD3.ok && loadTeam(paths).departments.find((d) => d.name === "d3")?.manager === "w3", `l1 应可跨空缺 d2 任命 d3 部长：${msgOf(apptD3)}`).toBeTruthy();

			// 4) soleBossRoot 场景下，用户直派（assigner="boss", assignerLabel="你", 无 rootTaskId）不得误卡 boss 根单
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-boss-root", {
					taskId: "t-boss-root",
					target: "boss",
					assigner: "user",
					assignerLabel: "user",
					rootTaskId: "t-boss-root",
					text: "唯一 boss 根任务",
					state: "active",
					reportPath: join(paths.reports, "t-boss-root.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-user-focus", {
					taskId: "t-user-focus",
					target: "l1",
					assigner: "boss",
					assignerLabel: "你",
					text: "用户 focus 直派单",
					state: "active",
					reportPath: join(paths.reports, "t-user-focus.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const finRoot = await rt.finishTask("boss", "t-boss-root", { outcome: "done" });
			expect(finRoot.ok, `用户直派单（assignerLabel=你）不应误卡唯一 boss 根任务：${msgOf(finRoot)}`).toBeTruthy();

			// 5) L1+L2 双重空缺时，boss 默认 get_task() 应穿透展示底层空缺部门成员与任务
			const tVac = loadTeam(paths);
			findDept(tVac, "d1").manager = "";
			memberOf(tVac, "l1").role = "worker";
			saveTeam(paths, tVac);
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-l2-orphan", {
					taskId: "t-l2-orphan",
					target: "w2",
					assigner: "old_d2_mgr",
					assignerLabel: "旧二级帅",
					assignerDepartment: "d2",
					text: "双空缺遗留工单",
					state: "pending_review",
					reportPath: join(paths.reports, "t-l2-orphan.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			rt.reload();
			const bossView = rt.getTaskText();
			expect(bossView.includes("t-l2-orphan") && bossView.includes("二级员"), `L1+L2 双空缺时 boss 默认 get_task() 应可见底层代理工单与成员：${bossView}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门：建部/换任腾空原部门时，留守成员与直属子部长绑定跟随（含中间空缺）", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-vacate-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "原部长", role: "manager", department: "src" },
			{ name: "w1", codename: "留守一", role: "worker", department: "src" },
			{ name: "c1", codename: "子部长一", role: "manager", department: "leaf" },
			{ name: "m2", codename: "调任部长", role: "manager", department: "src2" },
			{ name: "w2", codename: "留守二", role: "worker", department: "src2" },
			{ name: "c2", codename: "子部长二", role: "manager", department: "leaf2" },
			{ name: "w3", codename: "空缺处成员", role: "worker", department: "gap" },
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
			// 1) boss 建新部，把 src 现任部长 m1 调走：src 的留守 worker 和直属子部长都要改绑 boss。
			const created = await rt.createDepartment("fresh", "m1");
			expect(created.ok, `建部应成功：${msgOf(created)}`).toBeTruthy();
			expect(latestUp("w1"), `建部调走 src 部长后 w1 的上级绑定应刷新为 boss，实际 ${latestUp("w1")}`).toBe("boss");
			expect(latestUp("c1"), `建部调走 src 部长后子部长 c1 的上级绑定应刷新为 boss，实际 ${latestUp("c1")}`).toBe("boss");
			expect(latestUp("w3"), `建部调走 src 部长后空缺子部门 gap 里 w3 的上级绑定应刷新为 boss，实际 ${latestUp("w3")}`).toBe("boss");

			// 2) boss 把 src2 现任部长 m2 补任到本就空缺的 mid：src2 留守成员、隔一级的 leaf2 子部长，
			//    以及 mid 下面经空缺 src 代管的 leaf 子部长 c1，实际直属上级都随空缺填/腾空改变。
			const beforeAppoint = boundUps.length;
			const appointed = await rt.appointManager("mid", "m2");
			expect(appointed.ok, `补任应成功：${msgOf(appointed)}`).toBeTruthy();
			expect(findDept(loadTeam(paths), "mid").manager, "mid 部长应为 m2").toBe("m2");
			// w2/c2 的直属上级本来就一直是 m2（m2 只是本人换了部门），不应因这次变更重连；见下方 afterAppoint 断言。
			expect(latestUp("c1"), `补任填上空缺 mid 后隔级子部长 c1 的上级绑定应刷新为 m2，实际 ${latestUp("c1")}`).toBe("m2");
			expect(latestUp("w3"), `补任填上空缺 mid 后空缺 src 下 w3 的上级绑定应刷新为 m2，实际 ${latestUp("w3")}`).toBe("m2");
			const afterAppoint = boundUps.slice(beforeAppoint).map((entry) => entry.name);
			expect(!afterAppoint.includes("w2"), "w2 的直属上级仍为 m2，不应重连").toBeTruthy();
			expect(!afterAppoint.includes("c2"), "c2 的直属上级仍为 m2，不应重连").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门：解散有成员的父部门时，上挂子部门的部长与普通成员绑定跟随", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dissolve-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mp", codename: "父部长", role: "manager", department: "p" },
			{ name: "wp", codename: "父成员", role: "worker", department: "p" },
			{ name: "mc", codename: "子部长", role: "manager", department: "c" },
			{ name: "wc", codename: "子成员", role: "worker", department: "c" },
			{ name: "wv", codename: "空缺子部门成员", role: "worker", department: "v" },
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
			const dissolved = await rt.suspendDepartment("p", "父部解散绑定回归");
			expect(dissolved.ok, `解散应成功：${msgOf(dissolved)}`).toBeTruthy();
			const after = loadTeam(paths);
			expect(!after.departments.some((dept) => dept.name === "p"), "父部门 p 应已解散").toBeTruthy();
			expect(after.departments.find((dept) => dept.name === "c")?.parent, "子部门 c 应上挂到一级").toBe(undefined);
			expect(after.departments.find((dept) => dept.name === "v")?.parent, "子部门 v 应上挂到一级").toBe(undefined);

			// 空缺子部门的普通成员 wv：up 由父部长 mp 变为 boss，parentDepartment 由 p 变为空。
			expect(latest("wv")?.up, `解散后 wv 的上级绑定应为 boss，实际 ${JSON.stringify(latest("wv"))}`).toBe("boss");
			expect(latest("wv")?.parentDepartment, `解散后 wv 的父级绑定应为空，实际 ${JSON.stringify(latest("wv"))}`).toBe("");
			// 有部长的子部门 mc：up 由 mp 变为 boss，parentDepartment 由 p 变为空。
			expect(latest("mc")?.up, `解散后子部长 mc 的上级绑定应为 boss，实际 ${JSON.stringify(latest("mc"))}`).toBe("boss");
			expect(latest("mc")?.parentDepartment, `解散后子部长 mc 的父级绑定应为空，实际 ${JSON.stringify(latest("mc"))}`).toBe("");
			// wc 的直属上级始终是 mc，但父部门由 p 变为一级，也必须刷新 parentDepartment 闭包。
			const wcRebound = bound.slice(beforeDissolve).filter((entry) => entry.name === "wc").at(-1);
			expect(wcRebound?.up, `wc 的上级应保持 mc，实际 ${JSON.stringify(wcRebound)}`).toBe("mc");
			expect(wcRebound?.parentDepartment, `wc 的父部门应刷新为空，实际 ${JSON.stringify(wcRebound)}`).toBe("");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门：解散空父部门仍刷新上挂子部门的 parentDepartment 绑定", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-empty-dissolve-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mc", codename: "子部长", role: "manager", department: "c" },
			{ name: "wc", codename: "子成员", role: "worker", department: "c" },
			{ name: "wv", codename: "空缺子部门成员", role: "worker", department: "v" },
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
			expect(dissolved.ok, `解散空父部门应成功：${msgOf(dissolved)}`).toBeTruthy();
			const after = loadTeam(paths);
			expect(!after.departments.some((dept) => dept.name === "e"), "空父部门 e 应已解散").toBeTruthy();
			expect(after.departments.find((dept) => dept.name === "c")?.parent, "子部门 c 应上挂到一级").toBe(undefined);
			expect(after.departments.find((dept) => dept.name === "v")?.parent, "子部门 v 应上挂到一级").toBe(undefined);
			for (const name of ["mc", "wc", "wv"]) {
				const rebound = bound.slice(beforeDissolve).filter((entry) => entry.name === name).at(-1);
				expect(rebound?.parentDepartment, `解散空父部门后 ${name} 的 parentDepartment 应刷新为空，实际 ${JSON.stringify(rebound)}`).toBe("");
			}
			expect(latest("wc")?.up, `wc 的上级应保持 mc，实际 ${JSON.stringify(latest("wc"))}`).toBe("mc");
			expect(latest("wv")?.up, `wv 的上级应保持 boss，实际 ${JSON.stringify(latest("wv"))}`).toBe("boss");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门：召回原部长后留守成员（含空缺子部门普通成员）绑定跟随", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-recall-bind-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "原部长", role: "manager", department: "d" },
			{ name: "w1", codename: "留守一", role: "worker", department: "d" },
			{ name: "w2", codename: "留守二", role: "worker", department: "c" },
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
			expect(fired.ok, `fire 应成功：${msgOf(fired)}`).toBeTruthy();
			expect(latestUp("w1"), `部长暂离后 w1 应绑 boss，实际 ${latestUp("w1")}`).toBe("boss");
			expect(latestUp("w2"), `部长暂离后空缺子部门 w2 应绑 boss，实际 ${latestUp("w2")}`).toBe("boss");

			const recalled = await rt.recall("m1");
			expect(recalled.ok, `召回应成功：${msgOf(recalled)}`).toBeTruthy();
			expect(latestUp("w1"), `召回原部长后 w1 应改绑 m1，实际 ${latestUp("w1")}`).toBe("m1");
			expect(latestUp("w2"), `召回原部长后空缺子部门 w2 应改绑 m1，实际 ${latestUp("w2")}`).toBe("m1");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("scoped-board 工具与权限：部长读写本部门看板、上级只读查看直属子部门看板、越权与跨部写被拒", async () => {
	const { ROLE_TOOLS } = __load8;
	const { createBoardTool } = __load14;
	const { createMemberTools } = __load10;
	expect(ROLE_TOOLS.manager.includes("board"), "manager 应拥有 board 工具").toBeTruthy();
	for (const role of ["worker", "reviewer", "planner"]) {
		expect(!((ROLE_TOOLS as Record<string, readonly string[]>)[role] ?? []).includes("board"), `${role} 不应拥有 board 工具`).toBeTruthy();
	}

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-tool-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "m_qa", codename: "沈砚", role: "manager", department: "质量部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2"] },
			{ name: "质量部", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		inner(rt).pool.setContext = async () => {};
		const replies: Array<{ actor: string; text: string }> = [];
		inner(rt).delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor?.name ?? "", text });
		};
		try {
			// 1) 成员工具前端拦截跨部写，合法读写发出 board 事件
			const emitted: LoggedEvent[] = [];
			const [m1BoardTool] = createMemberTools(["board"], 1, "manager", "研发部", (ev) => {
				emitted.push(ev);
				return true;
			}, () => {});
			const badWrite = await runTool(m1BoardTool, "b-bad", { department: "前端组", content: "越权篡改" });
			expect(badWrite.isError && emitted.length === 0, "部长传其他部门同时写 content 应在工具层直接拒绝").toBeTruthy();

			const okWrite = await runTool(m1BoardTool, "b-1", { content: "# 研发目标\n按期交付" });
			expect(!okWrite.isError && emitted.length === 1 && emitted[0]?.kind === "board", "部长写本部门看板应产出 board 事件").toBeTruthy();
			await inner(rt).delivery.handleMemberBoard({ name: "m1", generation: 1 }, must(emitted[0], "缺少 board 事件"));
			expect(rt.readDepartmentBoard("研发部").includes("按期交付"), "handleMemberBoard 应落盘本部门看板").toBeTruthy();
			expect(replies.at(-1)?.text.includes('Updated the "研发部" department board'), `应回复写入成功：${replies.at(-1)?.text}`).toBeTruthy();

			// 2) L2 部长写自己子部门看板，L1 父部长可只读查看，兄弟部长（质量部）无权查看
			await inner(rt).delivery.handleMemberBoard({ name: "m2", generation: 1 }, { kind: "board", requestId: "r-m2", generation: 1, content: "# 前端排期\nUI 组件" });
			await inner(rt).delivery.handleMemberBoard({ name: "m1", generation: 1 }, { kind: "board", requestId: "r-read-child", generation: 1, department: "前端组" });
			expect(replies.at(-1)?.text.includes("UI 组件"), `父部长应能只读查看直属子部门看板：${replies.at(-1)?.text}`).toBeTruthy();

			await inner(rt).delivery.handleMemberBoard({ name: "m_qa", generation: 1 }, { kind: "board", requestId: "r-qa-read", generation: 1, department: "研发部" });
			expect(replies.at(-1)?.text.includes("Refused"), `兄弟部长不应查看外部门看板：${replies.at(-1)?.text}`).toBeTruthy();

			// 3) Boss 可只读查看一级部门看板，拒绝写部门看板，拒绝越级查看非空缺二级子部门看板
			const bossBoardTool = createBoardTool(() => rt);
			const bossReadL1 = await runTool(bossBoardTool, "boss-r1", { department: "研发部" }, undefined, undefined, {});
			expect(!bossReadL1.isError && textOf(bossReadL1).includes("按期交付"), `boss 应能只读查看直属一级部门看板：${textOf(bossReadL1)}`).toBeTruthy();

			const bossWriteL1 = await runTool(bossBoardTool, "boss-w1", { department: "研发部", content: "越权覆盖" }, undefined, undefined, {});
			expect(bossWriteL1.isError, "boss 不应直接改写部门看板").toBeTruthy();
			expect(textOf(bossWriteL1).includes("cannot be combined with content"), `同时传 department 与 content 应直接报参数互斥，而不是「看板应由该部门部长维护」这种权限文案：${textOf(bossWriteL1)}`).toBeTruthy();

			const bossReadL2 = await runTool(bossBoardTool, "boss-r2", { department: "前端组" }, undefined, undefined, {});
			expect(bossReadL2.isError && textOf(bossReadL2).includes("sub-department"), `boss 不应越级查看在任二级子部门看板：${textOf(bossReadL2)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept(dissolve)：仅允许解散无成员、无子部门、无积压交接且无未合入改动的空壳部门（空部门工作树自动清理）", async () => {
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
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "m_qa", codename: "沈砚", role: "manager", department: "质量部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2"] },
			{ name: "质量部", manager: "m_qa", members: ["m_qa"] },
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

			// 1) 仍有在岗成员时拒绝解散并提示 dept move 或 /steward dept suspend
			const hasMember = await runTool(bossDeptTool, "d-1", { action: "dissolve", department: "质量部" }, undefined, undefined, {});
			expect(hasMember.isError && textOf(hasMember).includes("active member") && textOf(hasMember).includes("dept suspend"), `有在岗成员时必须拒绝解散：${textOf(hasMember)}`).toBeTruthy();

			// 2) 将 m2 调回父部门使「前端组」变空，但父部门「研发部」（把 m1 也临时调直属后）仍有子部门时仍拒绝解散父部门
			await rt.moveMembers("研发部", ["m2"]);
			await rt.moveMembers("", ["m1", "m2"]);
			const hasChild = await runTool(bossDeptTool, "d-2", { action: "dissolve", department: "研发部" }, undefined, undefined, {});
			expect(hasChild.isError && textOf(hasChild).includes("sub-department"), `仍有下属子部门时必须拒绝解散：${textOf(hasChild)}`).toBeTruthy();
			// 把 m1 放回研发部任部长，验证部长解散直属空子部门
			await rt.moveMembers("研发部", ["m1"]);
			await rt.appointManager("研发部", "m1");

			// 3) handover.json 有积压交接消息时拒绝解散
			const savedHo = pushHandover(paths, "前端组", { kind: "report", from: "w_old", to: "m2", text: "遗留报告" });
			const hasHandover = await runTool(bossDeptTool, "d-3", { action: "dissolve", department: "前端组" }, undefined, undefined, {});
			expect(hasHandover.isError && textOf(hasHandover).includes("undelivered handover message"), `存在积压交接消息时必须拒绝解散：${textOf(hasHandover)}`).toBeTruthy();
			acknowledgeHandover(paths, "前端组", must(savedHo, "交接记录缺失").id);

			// 4) 关联部门主分支 worktree 有未提交改动时拒绝解散；清理干净后由父部长用 dept(dissolve) 成功解散并自动删空部门 worktree
			const ensured = rt.ensureDepartmentWorktree("前端组", { owner: "m1" });
			const ensuredRecord = must(ensured.ok ? ensured.record : undefined, "部门工作树没建起来");
			expect(existsSync(ensuredRecord.path), "应能建立前端组部门工作树").toBeTruthy();
			writeFileSync(join(ensuredRecord.path, "dirty.txt"), "unmerged\n", "utf8");
			const dirtyWt = await runTool(bossDeptTool, "d-4", { action: "dissolve", department: "前端组" }, undefined, undefined, {});
			expect(dirtyWt.isError && textOf(dirtyWt).includes("unmerged content"), `部门工作树有未合入改动时必须拒绝解散：${textOf(dirtyWt)}`).toBeTruthy();
			rmSync(join(ensuredRecord.path, "dirty.txt"), { force: true });

			// 兄弟部长无权解散研发部下的前端组；研发部部长 m1 可解散空直属子部门前端组
			const emitted: LoggedEvent[] = [];
			const [qaDeptTool] = createMemberTools(["dept"], 1, "manager", "质量部", (ev) => { emitted.push(ev); return true; }, () => {});
			await runTool(qaDeptTool, "m-bad", { action: "dissolve", department: "前端组" });
			await inner(rt).delivery.handleMemberDept({ name: "m_qa", generation: 1 }, emitted.at(-1));
			expect(replies.at(-1)?.text.includes("Refused"), `兄弟部长解散他人子部门必须被拒：${replies.at(-1)?.text}`).toBeTruthy();

			rt.writeDepartmentBoard("前端组", "# 历史看板");
			const [m1DeptTool] = createMemberTools(["dept"], 1, "manager", "研发部", (ev) => { emitted.push(ev); return true; }, () => {});
			await runTool(m1DeptTool, "m-ok", { action: "dissolve", department: "前端组" });
			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, emitted.at(-1));
			expect(replies.at(-1)?.text.includes('Dissolved empty department "前端组"') && replies.at(-1)?.text.includes("auto-cleaned the empty-department worktree"), `父部长应能解散空直属子部门并自动清理空部门工作树：${replies.at(-1)?.text}`).toBeTruthy();
			expect(!existsSync(ensuredRecord.path), "空部门工作树目录应已自动删除").toBeTruthy();
			expect(!rt.team.departments.some((d) => d.name === "前端组"), "花名册应已移除前端组").toBeTruthy();
			expect(rt.readDepartmentBoard("前端组"), "已解散部门的看板应同步清理").toBe("");
			expect(Boolean(loadTeam(paths).dissolvedDep?.["前端组"]), "team.json 应记录 dissolvedDep 防并发复活").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Boss 直属指挥门禁与空缺自动展开：拦截绕过在任部长越级 create_task/talk，支持 overrideManager 与部长空缺自动接管", async () => {
	const { createCreateTaskTool } = __load15;
	const { createTalkTool: createBossTalkTool } = __load16;
	const { buildStewardState } = __load7;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-boss-direct-gate-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "小直", role: "worker", department: "" },
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "小陆", role: "worker", department: "研发部" },
			{ name: "m2", codename: "陈屿", role: "manager", department: "缓存组" },
			{ name: "w2", codename: "阿岩", role: "worker", department: "缓存组" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "缓存组", parent: "研发部", manager: "m2", members: ["m2", "w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		inner(rt).pool.runTask = async () => ({ status: "done", text: "ok" });
		inner(rt).pool.insert = async () => "";
		inner(rt).pool.setContext = async () => {};
		try {
			const bossCreate = createCreateTaskTool(() => rt);
			const bossTalk = createBossTalkTool(() => rt);
			const ctx = { cwd: dir };

			// 1) 直属成员与一级在任部长正常放行
			const rootRes = await runTool(bossCreate, "c-root", { target: "boss", goal: "统筹架构修复" }, undefined, undefined, ctx);
			expect(!rootRes.isError, `建根任务应放行：${JSON.stringify(rootRes)}`).toBeTruthy();
			const dRes = await runTool(bossCreate, "c-direct", { target: "小直", goal: "查一行配置" }, undefined, undefined, ctx);
			expect(!dRes.isError && dRes.details?.status === "accepted", `派给无部门直属成员应放行：${JSON.stringify(dRes)}`).toBeTruthy();
			const m1Res = await runTool(bossCreate, "c-m1", { target: "林舟", goal: "负责研发部改造" }, undefined, undefined, ctx);
			expect(!m1Res.isError && m1Res.details?.status === "accepted", `派给一级在任部长应放行：${JSON.stringify(m1Res)}`).toBeTruthy();

			// 2) 绕过一级在任部长林舟直接派给研发部员工小陆或二级子部长陈屿 → 默认硬拦并指路林舟(m1)
			const blockW1 = await runTool(bossCreate, "c-w1", { target: "小陆", goal: "越级派活" }, undefined, undefined, ctx);
			expect(blockW1.isError && blockW1.details?.status === "blocked" && textOf(blockW1).includes("林舟(m1)"), `绕过在任部长派单给部门员工必须拦截并指路林舟(m1)：${JSON.stringify(blockW1)}`).toBeTruthy();
			const blockM2 = await runTool(bossCreate, "c-m2", { target: "陈屿", goal: "越级派子部" }, undefined, undefined, ctx);
			expect(blockM2.isError && blockM2.details?.status === "blocked" && textOf(blockM2).includes("林舟(m1)"), `绕过一级在任部长派单给二级子部长必须拦截并指路林舟(m1)：${JSON.stringify(blockM2)}`).toBeTruthy();
			const blockTalkW1 = await runTool(bossTalk, "t-w1", { target: "小陆", text: "越级对话" }, undefined, undefined, ctx);
			expect(blockTalkW1.isError && blockTalkW1.details?.status === "blocked" && textOf(blockTalkW1).includes("林舟(m1)"), `绕过在任部长直接 talk 部门员工必须拦截：${JSON.stringify(blockTalkW1)}`).toBeTruthy();

			// 3) 显式声明 overrideManager: true 时允许紧急越级介入
			const overrideOk = await runTool(bossTalk, "t-override", { target: "小陆", text: "紧急止损通知", overrideManager: true }, undefined, undefined, ctx);
			expect(!overrideOk.isError && overrideOk.details?.status === "sent", `显式 overrideManager:true 应放行紧急越级：${JSON.stringify(overrideOk)}`).toBeTruthy();

			// 4) 一级部长林舟调离导致「研发部」部长空缺后：[TEAM] 自动展开研发部成员，且 Boss 可免 override 直管小陆与陈屿，但仍不可越过在任陈屿直管阿岩
			await rt.settlePending(3000);
			await rt.moveMembers("", ["m1"]);
			const vacantState = must(
				must(
					buildStewardState({ team: rt.reload(), statuses: [], task: "空缺接管" }),
					"状态块缺失",
				).state,
				"状态块缺失",
			);
			expect(vacantState.includes("研发部 reports (manager vacancy, managed directly): ") &&
					vacantState.includes("小陆(worker)") &&
					vacantState.includes("陈屿(manager)/缓存组") &&
					!vacantState.includes("阿岩"), `部长空缺时 [TEAM] 应自动展开空缺部门成员、但仍折叠有在任子部长的缓存组员工：\n${vacantState}`).toBeTruthy();
			const actingW1 = await runTool(bossCreate, "c-vac-w1", { target: "小陆", goal: "空缺期直管派单" }, undefined, undefined, ctx);
			const actingM2 = await runTool(bossCreate, "c-vac-m2", { target: "陈屿", goal: "空缺期直管子部长" }, undefined, undefined, ctx);
			expect(!actingW1.isError && !actingM2.isError, "一级部长空缺期间 Boss 应自动接管其直属员工与二级子部长").toBeTruthy();

			const stillBlockedLeaf = await runTool(bossCreate, "c-vac-w2", { target: "阿岩", goal: "越过陈屿派单" }, undefined, undefined, ctx);
			expect(stillBlockedLeaf.isError && textOf(stillBlockedLeaf).includes("陈屿(m2)"), `二级子部长陈屿仍在任时，Boss 仍不得越过陈屿直派阿岩：${JSON.stringify(stillBlockedLeaf)}`).toBeTruthy();
			await rt.settlePending(3000);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("用量归集：成员任务执行中调离部门，结单指标不再归到旧部门", async () => {
	const { StewardRuntime, freshProject, hireMembers, loadTeam, saveTeam } = __ctx;
	const { dir, paths } = freshProject("usage-dept-move");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "乙一", role: "worker", department: "eng" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	try {
		// 真实时序：任务激活时用量桶按旧部门 eng 快照；执行中成员被调为直属（部门 ""），结单必须按新归属记账。
		inner(runtime).pool.say = async () => {};
		inner(runtime).pool.runTask = async () => {
			const moved = await runtime.moveMembers("", ["w1"]);
			expect(moved.ok && moved.moved?.includes("w1"), `执行中调动应成功：${JSON.stringify(moved)}`).toBeTruthy();
			for (const handler of inner(runtime).pool.eventHandlers) {
				handler("w1", {
					kind: "usage",
					generation: 1,
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
					cost: 0.001,
				});
			}
			return { status: "done", text: "完工" };
		};
		await runtime.executeTask("t-usage-move", "w1", "测归集", `${paths.reports}/t-usage-move.md`);
		const rec = runtime.taskMetrics().find((m) => m.taskId === "t-usage-move");
		expect(rec, `应写入指标：${JSON.stringify(runtime.taskMetrics())}`).toBeTruthy();
		expect(
			must(rec, "指标未写入").department,
			`调为直属后结单指标应归直属（旧部门 eng 的桶必须已迁移）：${JSON.stringify(rec)}`,
		).toBe("");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门解散：部门看板不可读时不得将告警文本存入召回快照，且保留原占位文件", async () => {
	const { existsSync, mkdirSync } = await import("node:fs");
	const { departmentBoardFile } = __load17;
	const { takeDepartmentBoardSnapshot } = __load18;
	const { dir, paths } = freshProject("dept-dissolve-unreadable-board");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "甲一", role: "manager", department: "eng" },
		{ name: "w1", codename: "乙一", role: "worker", department: "eng" },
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
		const res = await rt.suspendDepartment("eng", "测试不可读看板解散");
		expect(res.ok, `解散应成功：${JSON.stringify(res)}`).toBeTruthy();
		expect(msgOf(res).includes("unreadable"), `解散回执应显式告警看板不可读：${msgOf(res)}`).toBeTruthy();
		expect(existsSync(boardPath), "不可读占位路径不得在解散时被静默删除").toBeTruthy();
		const snapshot = takeDepartmentBoardSnapshot(paths, "eng", Date.now());
		expect(snapshot, `不可读告警文本不得被保存为部门看板召回快照：${JSON.stringify(snapshot)}`).toBe(undefined);
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("建部与调入工单过户：Boss/部长建部与 move 均自动移交调入成员未结单工单给目标部长收口", async () => {
	const { readHandover, loadHandover } = __load6;
	const { readMemberTasksFromDisk } = __load13;
	const { dir, paths } = freshProject("dept-create-transfer-tasks");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿诚", role: "worker", department: "" },
		{ name: "w1", codename: "阿宁", role: "worker", department: "" },
		{ name: "w2", codename: "阿澄", role: "worker", department: "" },
		{ name: "m2", codename: "阿明", role: "worker", department: "" },
		{ name: "w3", codename: "阿飞", role: "worker", department: "" },
		{ name: "q1", codename: "阿岚", role: "worker", department: "" },
		{ name: "w4", codename: "阿光", role: "worker", department: "" },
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
		// 1) 预置多条未结单工单：
		//    - t-m1-own: boss -> m1 (新部长本人名下工单，绝不过户给自己)
		//    - t-w1-act: boss -> w1 (active，含内存 pending + waitBarrier + 用量桶，应过户给 m1)
		//    - t-w2-rev: boss -> w2 (pending_review，应过户给 m1 并带待验收提示)
		//    - t-w1-usr: user -> w1 (/steward focus 用户直派，不得劫持)
		//    - t-w4-move: boss -> w4 (稍后测试两步 create + move 过户给 q1)
		const now = Date.now();
		inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m1-own", {
				taskId: "t-m1-own",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "m1 自己的任务",
				state: "active",
				reportPath: `${paths.reports}/t-m1-own.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w1-act", {
				taskId: "t-w1-act",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w1 进行中的任务",
				state: "active",
				reportPath: `${paths.reports}/t-w1-act.md`,
				createdAt: now,
				generation: 1,
				run: { sender: "boss", generation: 1, acceptedAt: now },
			});
			tasks.set("t-w2-rev", {
				taskId: "t-w2-rev",
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w2 待验收的任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-w2-rev.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w1-usr", {
				taskId: "t-w1-usr",
				target: "w1",
				assigner: "user",
				assignerLabel: "你",
				text: "用户直派任务",
				state: "active",
				reportPath: `${paths.reports}/t-w1-usr.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w4-move", {
				taskId: "t-w4-move",
				target: "w4",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w4 待两步移交的任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-w4-move.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty(undefined);
		}, { strict: true });
		inner(rt).pending.set("t-w1-act", {
			taskId: "t-w1-act",
			target: "w1",
			text: "w1 进行中的任务",
			reportPath: `${paths.reports}/t-w1-act.md`,
			assigner: "boss",
			sender: "boss",
			generation: 1,
			acceptedAt: now,
			cancellation: new AbortController(),
		});
		// 模拟 Boss 正挂着等待 t-w1-act 的汇聚屏障，以及 w1/m1 在途用量桶
		inner(rt).waitBarriers.arm("boss", ["t-w1-act"]);
		const zeroSnap = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
		inner(rt).usageTracker.activatePrimary("t-m1-own", { member: "m1", generation: 1, role: "worker", department: "", worktree: false, startedAt: now }, zeroSnap);
		inner(rt).usageTracker.activatePrimary("t-w1-act", { member: "w1", generation: 1, role: "worker", department: "", worktree: false, startedAt: now }, zeroSnap);

		const created = await rt.createDepartment("研发部", "m1", { members: ["w1", "w2", "m2", "w3"] });
		expect(created.ok, `Boss 建部应成功：${msgOf(created)}`).toBeTruthy();
		expect(msgOf(created).includes("t-w1-act") && msgOf(created).includes("t-w2-rev"), `建部回执应列出移交工单：${msgOf(created)}`).toBeTruthy();
		expect(!msgOf(created).includes("t-m1-own") && !msgOf(created).includes("t-w1-usr"), `不应误移交部长自单或用户直派单：${msgOf(created)}`).toBeTruthy();

		// 核对账本与内存 pending
		expect(rt.assignedTasks.get("t-m1-own")?.assigner, "新部长本人名下旧单仍由 boss 验收").toBe("boss");
		expect(rt.assignedTasks.get("t-w1-usr")?.assigner, "用户直派工单不被劫持").toBe("user");
		expect(rt.assignedTasks.get("t-w1-act")?.assigner === "m1" && rt.assignedTasks.get("t-w1-act")?.assignerDepartment === "研发部", `t-w1-act 应过户给 m1/研发部：${JSON.stringify(rt.assignedTasks.get("t-w1-act"))}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-w1-act")?.run?.sender, `t-w1-act run.sender 应同步为新部长代号：${JSON.stringify(rt.assignedTasks.get("t-w1-act")?.run)}`).toBe("阿诚");
		expect(inner(rt).pending.get("t-w1-act")?.assigner === "m1" && inner(rt).pending.get("t-w1-act")?.assignerDepartment === "研发部", `内存 pending 应同步重绑到 m1/研发部：${JSON.stringify(inner(rt).pending.get("t-w1-act"))}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-w2-rev")?.assigner === "m1" && rt.assignedTasks.get("t-w2-rev")?.assignerDepartment === "研发部", `t-w2-rev 应过户给 m1/研发部`).toBeTruthy();
		expect(!inner(rt).waitBarriers.has("boss"), "t-w1-act 移交后，boss 等待该单的屏障应自动结算不再死等").toBeTruthy();

		// 核对用量桶部门迁移（Bug A）
		const settledM1 = inner(rt).usageTracker.consumeTask("m1", 1, "t-m1-own", zeroSnap);
		const settledW1 = inner(rt).usageTracker.consumeTask("w1", 1, "t-w1-act", zeroSnap);
		expect(settledM1?.meta?.department, `新部长用量桶应迁移到研发部：${JSON.stringify(settledM1)}`).toBe("研发部");
		expect(settledW1?.meta?.department, `调入成员用量桶应迁移到研发部：${JSON.stringify(settledW1)}`).toBe("研发部");

		// 核对通知文案：m1 收到移交工单（含待验收标记），w1 收到汇报对象变更通知
		const m1Notices = (notices.get("m1") ?? []).join("\n");
		const w1Notices = (notices.get("w1") ?? []).join("\n");
		expect(m1Notices.includes("t-w1-act") && m1Notices.includes("t-w2-rev(pending review)"), `新部长通知应列出接管的工单与待验收状态：${m1Notices}`).toBeTruthy();
		expect(w1Notices.includes("t-w1-act") && w1Notices.includes("阿诚"), `调入成员通知应提示原工单改向新部长汇报：${w1Notices}`).toBeTruthy();

		// 核对新部长 m1 可查看并结单已移交工单，且 w1 交卷回执路由到 m1 而非 boss
		const m1View = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-w2-rev");
		expect(
			m1View.includes("[TASK t-w2-rev]") &&
				// 布局来自 runtime-tasks.ts（阿岩波 1 待英译）：中英双兼容，任一措辞都算通过。
				(m1View.includes("负责人：w2") || m1View.includes("Owner: w2")), `新部长应能 get_task 查看移交单：${m1View}`).toBeTruthy();
		const finishByNewMgr = await rt.finishTask("m1", "t-w2-rev", { outcome: "done", summary: "新部长验收通过" });
		expect(finishByNewMgr.ok, `新部长应可直接 finish_task 结单移交单：${msgOf(finishByNewMgr)}`).toBeTruthy();

		const bossCountBeforeReport = bossDeliveries.length;
		const m1NoticeBeforeReport = (notices.get("m1") ?? []).length;
		inner(rt).delivery.deliverReport(memberOf(rt.team, "w1"), { kind: "done", taskId: "t-w1-act", text: "w1 完工交卷" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bossDeliveries.length, `移交后 w1 交卷不应再回给 boss：${JSON.stringify(bossDeliveries)}`).toBe(bossCountBeforeReport);
		const m1AfterReport = (notices.get("m1") ?? []).slice(m1NoticeBeforeReport).join("\n");
		expect(m1AfterReport.includes("t-w1-act") && m1AfterReport.includes("w1 完工交卷"), `w1 交卷应路由给新部长 m1：${m1AfterReport}`).toBeTruthy();

		// 2) 一级部长 m1 建子部门「前端组」（部长 m2，调入 w3），m1 派给 w3 的工单应过户给 m2，m2 自己的工单仍归 m1
		inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m2-own", {
				taskId: "t-m2-own",
				target: "m2",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "m2 自己的一级部门任务",
				state: "active",
				reportPath: `${paths.reports}/t-m2-own.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w3-sub", {
				taskId: "t-w3-sub",
				target: "w3",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "w3 一级部门任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-w3-sub.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty(undefined);
		}, { strict: true });

		const subCreated = await rt.createDepartment("前端组", "m2", { parent: "研发部", members: ["w3"], actor: "m1" });
		expect(subCreated.ok, `一级部长建子部门应成功：${msgOf(subCreated)}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-m2-own")?.assigner, "子部长本人名下旧单仍由一级部长验收").toBe("m1");
		expect(rt.assignedTasks.get("t-w3-sub")?.assigner === "m2" && rt.assignedTasks.get("t-w3-sub")?.assignerDepartment === "前端组", `w3 工单应过户给子部长 m2/前端组：${JSON.stringify(rt.assignedTasks.get("t-w3-sub"))}`).toBeTruthy();
		const finishBySubMgr = await rt.finishTask("m2", "t-w3-sub", { outcome: "done", summary: "子部长验收通过" });
		expect(finishBySubMgr.ok, `子部长应可直接结单移交单：${msgOf(finishBySubMgr)}`).toBeTruthy();

		// 3) 两步建部（先 create 无 members，再 move）也应将 Boss 派给 w4 的工单过户给 q1
		const qaCreated = await rt.createDepartment("质量部", "q1");
		expect(qaCreated.ok, `建质量部应成功：${msgOf(qaCreated)}`).toBeTruthy();
		const q1NoticeBeforeMove = (notices.get("q1") ?? []).length;
		const movedW4 = await rt.moveMembers("质量部", ["w4"]);
		expect(movedW4.ok && msgOf(movedW4).includes("t-w4-move"), `move 调入后应移交工单给目标部长：${msgOf(movedW4)}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-w4-move")?.assigner === "q1" && rt.assignedTasks.get("t-w4-move")?.assignerDepartment === "质量部", `t-w4-move 应过户给 q1/质量部`).toBeTruthy();
		const q1MoveNotice = (notices.get("q1") ?? []).slice(q1NoticeBeforeMove).join("\n");
		expect(q1MoveNotice.includes("t-w4-move(pending review)"), `目标部长 q1 应收到移交工单通知：${q1MoveNotice}`).toBeTruthy();
		expect((await rt.finishTask("q1", "t-w4-move", { outcome: "done" })).ok, "q1 应能结单 t-w4-move").toBeTruthy();

		// 4) 抽走原部门部长建新部（Bug B）：旧部门交接簿应登记空缺且排空旧部门缓冲；随原部长同迁下属的原单更新 assignerDepartment
		inner(rt).followUpBatcher.enqueue("q1", {
			kind: "receipt",
			from: "qa-legacy",
			department: "质量部",
			taskId: "t-qa-leftover",
			text: "质量部旧回执",
		});
		inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-q1-follow", {
				taskId: "t-q1-follow",
				target: "w4",
				assigner: "q1",
				assignerLabel: "阿岚",
				assignerDepartment: "质量部",
				assignerGeneration: 1,
				text: "随 q1 一并迁入新部的工单",
				state: "active",
				reportPath: `${paths.reports}/t-q1-follow.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty(undefined);
		}, { strict: true });

		const migrated = await rt.createDepartment("平台质量部", "q1", { members: ["w4"] });
		expect(migrated.ok, `抽走原部长建新部应成功：${msgOf(migrated)}`).toBeTruthy();
		expect(rt.assignedTasks.get("t-q1-follow")?.assignerDepartment, `随原部长同迁下属的原单 assignerDepartment 应同步更新为新部门：${JSON.stringify(rt.assignedTasks.get("t-q1-follow"))}`).toBe("平台质量部");
		const qaHandover = readHandover(paths, "质量部");
		expect(qaHandover.some((item) => item.taskId === "t-qa-leftover"), `抽走原部长建新部时，旧部门未投出的缓冲回执应落入旧部门交接簿：${JSON.stringify(qaHandover)}`).toBeTruthy();
		const book = loadHandover(paths);
		expect(typeof book.departments?.["质量部"]?.vacated?.q1, `抽走原部长建新部时，旧部门应在交接簿登记空缺：${JSON.stringify(book.departments?.["质量部"])}`).toBe("number");
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
