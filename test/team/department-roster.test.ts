import { afterEach, expect, it } from "vitest";
import {
	StewardRuntime,
	__load0,
	__load1,
	__load10,
	__load11,
	__load12,
	__load2,
	__load3,
	__load4,
	__load5,
	__load6,
	__load7,
	__load8,
	__load9,
	alignDepartments,
	applyHire,
	appointManager,
	authorize,
	checkDepartments,
	createDepartment,
	departmentByLike,
	departmentLabel,
	departmentOf,
	deptAt,
	ensureDirs,
	findDept,
	fireMembers,
	fixtureTeam,
	freshProject,
	hireApproved,
	hireMembers,
	inner,
	join,
	loadTeam,
	memberOf,
	membersOf,
	migrateDirect,
	mkdtempSync,
	moveInto,
	msgOf,
	must,
	reasonOf,
	rmSync,
	rolePrompt,
	runTool,
	runtimeModule,
	saveTeam,
	stewardPaths,
	textOf,
	tmpdir,
	upOfLike,
	vacancies,
	writeFileSync,
	type LoggedEvent,
	type Member,
} from "./_department-fixture.js";

/** Temp directory created by the case itself: even when an assertion throws midway it gets cleaned up in afterEach, so /tmp is not left for the next person. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};

/** Occurrences of a marker in a text: a bare `includes` cannot tell "absent" from "present twice", which is the regression under test. */
const countOf = (text: string, marker: string): number => text.split(marker).length - 1;
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});


// ---- Departments: who works at which post, and who reports to whom ----
it("部门：只有 boss 能建部，且建部必须带在岗部长", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "阿管", role: "manager", department: "" }]);
	// The manager must already exist: creating a department that points at a stranger is rejected first (otherwise a department is an unclaimed signboard).
	let threw = "";
	try {
		createDepartment(team, paths, { name: "docs", manager: "ghost" });
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/no member/.test(threw), `点了不在岗的人当部长应被拒：${threw}`).toBeTruthy();
	const dept = createDepartment(team, paths, { name: "docs", manager: "m1" });
	expect(dept.name, "部门名不对").toBe("docs");
	expect(dept.manager, "部长应是 m1").toBe("m1");
	expect(memberOf(team, "m1").role, "任命即升职，角色应是 manager").toBe("manager");
	expect(dept.members.includes("m1"), "部长自己也是部门成员").toBeTruthy();
	expect(team.departments.filter((item) => item.name === "docs").length, "建部只应写一条索引").toBe(1);
// Duplicate department names must be rejected; never silently overwrite.
	threw = "";
	try {
		createDepartment(team, paths, { name: "docs", manager: "m1" });
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/already exists/.test(threw), `重复建部应被拒：${threw}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("部门：建部/补任经 runtime 落盘后角色不丢，身份也重绑到会话", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-deptrt-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
// w1 is enrolled first as a worker: in practice this is the trigger for "the old role overwrites the new role back".
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "" },
		{ name: "w2", codename: "阿副", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const rebound: string[] = [];
	inner(runtime).pool.rebindRole = async (name) => {
		rebound.push(name);
	};
	const created = await runtime.createDepartment("docs", "w1");
	expect(created.ok, msgOf(created)).toBeTruthy();
// A merge-write folds the on-disk old role back in — after creation the member must really be a manager.
	const afterCreate = loadTeam(paths);
	expect(memberOf(afterCreate, "w1").role, `建部后角色应是 manager，实际 ${memberOf(afterCreate, "w1").role}`).toBe("manager");
	expect(memberOf(afterCreate, "w1").department, `建部后应进 docs，实际 ${memberOf(afterCreate, "w1").department}`).toBe("docs");
	expect(findDept(afterCreate, "docs").manager, "部门部长应是 w1").toBe("w1");
	expect(rebound.includes("w1"), `建部要重绑会话身份（否则部长没有派活工具）：${rebound}`).toBeTruthy();
// The superior must point at someone the manager itself dispatched, not "the manager's superior is itself".
	expect(upOfLike(afterCreate, memberOf(afterCreate, "w1")), "部长自己是直属 boss").toBe("boss");
// Re-appointment swaps the person: the former manager must drop back to worker and be re-bound the same way, otherwise it still carries the manager toolset.
	rebound.length = 0;
	const swapped = await runtime.appointManager("docs", "w2");
	expect(swapped.ok, msgOf(swapped)).toBeTruthy();
	const afterSwap = loadTeam(paths);
	expect(findDept(afterSwap, "docs").manager, "新部长应是 w2").toBe("w2");
	expect(memberOf(afterSwap, "w1").role, `旧部长应降回 worker，实际 ${memberOf(afterSwap, "w1").role}`).toBe("worker");
	expect(memberOf(afterSwap, "w2").role, `新部长应是 manager，实际 ${memberOf(afterSwap, "w2").role}`).toBe("manager");
	expect(rebound.includes("w1") && rebound.includes("w2"), `新旧部长都要重绑：${rebound}`).toBeTruthy();
	expect((await runtime.createDepartment("core", "w2")).ok, "部长可由 boss 跨部门调任").toBeTruthy();
	const oldDept = findDept(loadTeam(paths), "docs");
	expect(!oldDept.manager && oldDept.members.join() === "w1", "旧部门不能继续索引已调走的部长").toBeTruthy();
	expect((await runtime.suspendDepartment("docs")).ok, "旧部门可解散").toBeTruthy();
	expect(memberOf(loadTeam(paths), "w2")?.department, "不能停掉已调到另一部门的成员").toBe("core");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("部门：部长索引从成员表推回来（同批带 manager 进门也不会漏）", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-deptalign-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
// Goes through plain `hireMembers()` (not applyHire): previously only the caller remembered to write dept.manager,
// this path left departments with "a manager inside but an empty index" -> receipts were bounced to boss.
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const saved = loadTeam(paths);
	expect(departmentByLike(saved, "docs")?.manager, `部长索引应补上，实际「${departmentByLike(saved, "docs")?.manager}」`).toBe("m1");
	expect(upOfLike(saved, memberOf(saved, "w1")), "工人的上报对象应是部长").toBe("m1");
	rmSync(dir, { recursive: true, force: true });
});

it("部门：多人进新部门必须带部长，单人可以先落位等补任", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const many = checkDepartments(team, [
		{ name: "w1", role: "worker", department: "ops" },
		{ name: "w2", role: "worker", department: "ops" },
	]);
	expect(!many.ok, "多人进新部门却没带部长应被拒").toBeTruthy();
	expect(/manager/.test(reasonOf(many)), `拒绝理由要说清缺部长：${reasonOf(many)}`).toBeTruthy();
	expect(checkDepartments(team, [{ name: "w1", role: "worker", department: "ops" }]).ok, "单人进新部门应放行").toBeTruthy();
	expect(checkDepartments(team, [{ name: "boss-up", role: "worker", department: "" }]).ok, "直属 boss 不受部门规则限制").toBeTruthy();
	expect(!checkDepartments(team, [{ name: "w9", role: "worker", department: "general" }]).ok, "general 不再是合法部门名").toBeTruthy();
// Enrollment (runtime-roster / authz) only passes through checkDepartments, so it must share the same name validation as department creation:
// prototype keys would corrupt handover data as dictionary keys, and newlines would truncate the rolePrompt identity line and break the panel.
	for (const bad of ["__proto__", "constructor", "toString", "a\nb", "a\tb", "x".repeat(25)]) {
		const guard = checkDepartments(team, [{ name: "w1", role: "worker", department: bad }]);
		expect(!guard.ok, `非法部门名 ${JSON.stringify(bad)} 应在入册前被拒`).toBeTruthy();
		expect(reasonOf(guard).length, "拒绝理由不能为空").toBeGreaterThan(0);
	}
	expect(checkDepartments(team, [{ name: "w1", role: "worker", department: " 产品 体验 " }]).ok, "合法部门名（含空格）trim 后应放行").toBeTruthy();
	expect(checkDepartments(team, [{ name: "w1", role: "worker", department: "部".repeat(24) }]).ok, "24 字是合法上限").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("部门：跨任务保存，老数据里的 general 迁成「直属 boss」", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
// Lay down an old roster: everyone hangs off general, and the department table also has a general.
	const legacy = {
		version: 1,
		createdAt: new Date().toISOString(),
		root: dir,
		departments: [{ name: "general", manager: "g1", members: ["g1", "g2"] }],
		members: {
			g1: { name: "g1", codename: "老一", role: "manager", department: "general", hiredAt: "", sessionFile: "" },
			g2: { name: "g2", codename: "老二", role: "worker", department: "general", hiredAt: "", sessionFile: "" },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy));
	const team = loadTeam(paths);
	expect(migrateDirect(team), "老数据应被迁移").toBeTruthy();
	expect(team.departments.length, "general 这个假部门应被删掉").toBe(0);
	expect(departmentOf(memberOf(team, "g2")), "老成员应变成直属 boss").toBe("");
	expect(departmentLabel(memberOf(team, "g2")), "标签要写 boss 直属").toBe("boss 直属");
	expect(upOfLike(team, memberOf(team, "g2")), "直属成员直报 boss").toBe("boss");
// Departments and affiliations must round-trip (cross-task reuse depends on it).
	const dept = { name: "docs", manager: "g1", members: ["g1"] };
	team.departments.push(dept);
	moveInto(team, dept, memberOf(team, "g1"), "manager");
	saveTeam(paths, team);
	const again = loadTeam(paths);
	expect(again.departments.some((d) => d.name === "docs" && d.manager === "g1"), "部门没存下来").toBeTruthy();
	expect(memberOf(again, "g1").department, "归属没存下来").toBe("docs");
	rmSync(dir, { recursive: true, force: true });
});

it("部门：老数据的中文别名「全局／默认」同样迁成直属 boss（中文兼容不随英文化丢失）", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-alias-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const legacy = {
		version: 1,
		createdAt: new Date().toISOString(),
		root: dir,
		departments: [
			{ name: "全局", manager: "g1", members: ["g1"] },
			{ name: "默认", manager: "g3", members: ["g3"] },
		],
		members: {
			g1: { name: "g1", codename: "老一", role: "manager", department: "全局", hiredAt: "", sessionFile: "" },
			g3: { name: "g3", codename: "老三", role: "worker", department: "默认", hiredAt: "", sessionFile: "" },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy));
	const team = loadTeam(paths);
	expect(migrateDirect(team), "中文别名老数据也应被迁移").toBeTruthy();
	expect(team.departments.length, "「全局／默认」假部门应被删掉").toBe(0);
	expect(departmentOf(memberOf(team, "g1")), "成员归属应清成直属 boss").toBe("");
	expect(departmentOf(memberOf(team, "g3")), "「默认」上的成员同样清成直属 boss").toBe("");
	expect(departmentLabel(memberOf(team, "g3")), "zh 缺省仍输出旧中文字面（下游面板依赖）").toBe("boss 直属");
	rmSync(dir, { recursive: true, force: true });
});

it("部门：部长管本部门，兜底部门 general 已经不存在", () => {
	const team = fixtureTeam();
// Same department: allowed; cross-department: rejected.
	expect(authorize(team, { from: "dm", action: "talk", target: "dw" }).ok, "部长该能给自己人派活").toBeTruthy();
	expect(!authorize(team, { from: "dm", action: "talk", target: "cw" }).ok, "部长不能给外部门普通成员派活").toBeTruthy();
	for (const action of ["talk", "note"] as const) {
		expect(authorize(team, { from: "dm", action, target: "cm" }).ok, `部长可用 ${action} 联系同级`).toBeTruthy();
		expect(!authorize(team, { from: "dm", action, target: "cw" }).ok, `${action} 仍限本部门普通员工`).toBeTruthy();
	}
	expect(!authorize(team, { from: "dm", action: "fire", target: "cm" }).ok, "部长任免仍由 boss 负责").toBeTruthy();
// Level-1 managers and Boss's direct members share the top layer (fractal peers): symmetric talk, the manager may create_task/note, but no power to fire.
	const free = { name: "free", codename: "自由人", role: "worker", department: "", hiredAt: "", sessionFile: "" };
	team.members["free"] = free as unknown as Member;
	expect(authorize(team, { from: "dm", action: "talk", target: "free" }).ok, "一级部长应可 talk 同级 Boss 直属成员").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "create_task", target: "free" }).ok, "一级部长应可向同级 Boss 直属成员派单（2A）").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "note", target: "free" }).ok, "一级部长应可向同级 Boss 直属成员留笔记").toBeTruthy();
	expect(!authorize(team, { from: "dm", action: "fire", target: "free" }).ok, "一级部长无权开除 Boss 直属成员").toBeTruthy();
	expect(!authorize(team, { from: "free", action: "create_task", target: "dm" }).ok, "Boss 直属非部长成员无 create_task 权（2A）").toBeTruthy();
	expect(!authorize(team, { from: "free", action: "talk", target: "dw" }).ok, "直属成员禁止直接联系部门普通成员").toBeTruthy();
// The department list and the "direct" roster must be listed separately.
	expect(membersOf(team, "core").length, "core 应有 3 人").toBe(3);
	expect(membersOf(team, "").length, "直属 boss 应只有 free").toBe(1);
	expect(vacancies(team).length, "两个部门都有部长").toBe(0);
	deptAt(team, 0).manager = "";
	expect(vacancies(team).join(","), `docs 应被列为部长空缺：${vacancies(team)}`).toBe("docs");
});

it("部门：部长不能靠「往新部门招人」凭空造部门（越权扩权）", () => {
	const team = fixtureTeam();
// Hiring into a non-existent department equals building a department + self-escalating, so it must be rejected.
	const denied = authorize(team, { from: "dm", action: "hire", department: "fresh" });
	expect(!denied.ok, "部长往新部门招人应被拒").toBeTruthy();
	expect(/fresh/.test(reasonOf(denied)), `理由要指出越权部门：${reasonOf(denied)}`).toBeTruthy();
// boss may hire into a new department (creating departments is boss's call).
	expect(authorize(team, { from: "boss", action: "hire", department: "fresh" }).ok, "boss 建新部门应放行").toBeTruthy();
// Members reporting directly to boss have no department to grant and no management power.
	team.members["free"] = {
		name: "free",
		codename: "自由人",
		role: "worker",
		department: "",
		hiredAt: "",
		sessionFile: "",
	} as unknown as Member;
	const freeHire = authorize(team, { from: "free", action: "hire", department: "" });
	expect(!freeHire.ok, "直属成员不能给部门招人").toBeTruthy();
});

it("部门：部长离任后部门留着空缺，补任时旧部长降回工人", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "docs" },
			{ name: "m2", codename: "阿贰", role: "manager", department: "" },
		]
	);;
	alignDepartments(team);
	fireMembers(team, paths, ["m1"]);
	expect(team.departments.some((d) => d.name === "docs"), "部长离任后部门要留着（等补任或解散）").toBeTruthy();
	expect(vacancies(team).join(","), "docs 应被列为部长空缺").toBe("docs");
// During the vacancy members' reports still point at boss (never into thin air); handover is handled by handover.
	expect(upOfLike(team, memberOf(team, "w1")), "部长空缺时上报应回落到 boss").toBe("boss");
	appointManager(team, paths, "docs", "m2");
	expect(findDept(team, "docs").manager, "补任应生效").toBe("m2");
	expect(memberOf(team, "m2").role, "补任即任命").toBe("manager");
	rmSync(dir, { recursive: true, force: true });
});

it("部门：成员提示词首行写清部门归属或 boss 直属身份", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "w1", codename: "阿岩", role: "worker", department: "docs", manager: "m1" },
			{ name: "f1", codename: "自由人", role: "worker", department: "" },
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
		]
	);;
	alignDepartments(team);
	const inDept = rolePrompt(team, memberOf(team, "w1"), paths);
	expect(inDept.startsWith('You are a member of the "docs" department.'), `首行应写部门：${inDept.slice(0, 40)}`).toBeTruthy();
	const direct = rolePrompt(team, memberOf(team, "f1"), paths);
	expect(direct.startsWith("You are a member directly reporting to boss."), `首行应写直属：${direct.slice(0, 40)}`).toBeTruthy();
	expect(!/general/.test(direct), "提示词里不该再出现 general").toBeTruthy();
	expect(/direct superior boss/.test(direct), "直属成员的上级应是 boss").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("H3：解雇后同名重招是新人——代次+1、换新建 session 文件", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-gen-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const first = must(
		hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }])[0],
		"首招没有入册",
	);
	expect(first.generation, `首招代次应为 1，实际 ${first.generation}`).toBe(1);
	const firstSession = first.sessionFile;
	fireMembers(team, paths, ["lin"]);
	const second = must(
		hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }])[0],
		"重招没有入册",
	);
	expect(second.generation, `重招代次应为 2，实际 ${second.generation}`).toBe(2);
	expect(second.sessionFile, "重招不能复用旧 session 文件（否则新人继承旧上下文）").not.toBe(firstSession);
	expect(second.sessionFile.endsWith("lin.2.jsonl"), `第 2 代 session 应为 lin.2.jsonl，实际 ${second.sessionFile}`).toBeTruthy();
});

it("花名册：同名重聘与重复暂离保存后只有一个有效身份", async () => {
	const { dir, paths, team } = freshProject("roster-transitions");
	hireMembers(team, paths, [{ name: "lin", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		expect((await runtime.fire(["lin"])).ok, "先暂离原成员").toBeTruthy();
		const rehire = await hireApproved(runtime, [{ name: "lin" }]);
		let disk = loadTeam(paths);
		expect(rehire.ok && memberOf(disk, "lin")?.generation === 2, "重聘的第二代必须实际入册").toBeTruthy();
		expect(!disk.recalls?.some((entry) => entry.name === "lin"), "重聘终止旧身份的召回记录").toBeTruthy();
		const session = memberOf(disk, "lin").sessionFile;
		expect((await runtime.fire(["lin"])).ok && (await runtime.recall("lin")).ok, "新人可暂离并召回").toBeTruthy();
		const stale = loadTeam(paths);
		expect(memberOf(stale, "lin")?.sessionFile, "召回应保留第二代会话").toBe(session);
		expect((await runtime.fire(["lin"])).ok, "同一个人可以再次暂离").toBeTruthy();
		saveTeam(paths, stale);
		disk = loadTeam(paths);
		expect(!disk.members.lin && disk.recalls?.length === 1, "旧快照写入不能复活再次暂离的人").toBeTruthy();
		const recalls = must(disk.recalls, "召回记录缺失");
		const retired = must(disk.retired, "退休计数缺失");
		expect(
			recalls[0]?.member.generation === 2 && must(retired.lin, "lin 的退休计数缺失") >= 2,
			"保持召回代次与单调的重聘计数",
		).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("H3：旧代次的事件不会进入新成员的面板状态（走真 runtime 的 onMemberEvent）", async () => {
// This only counts as testing the filter if the events are fed to the handler registered by runtime.start();
// previously the test re-implemented the predicate itself (accept = generation === member.generation),
// so deleting the production code would not go red — a tautology, bounced back once in audit.
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-gen2-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }]);
	fireMembers(team, paths, ["lin"]);
	const second = must(
		hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }])[0],
		"重招没有入册",
	);
	saveTeam(paths, team);
	expect(second.generation, `前置：重招应是第 2 代，实际 ${second.generation}`).toBe(2);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
// In production all events come in through RackPool.onMemberEvent's registry; here they are fed to the same handlers,
// exercising the generation filter in src/workflow/runtime.ts (not a predicate rewritten in the test).
	const deliver = (member: string, event: Record<string, unknown>) => {
		for (const handler of inner(runtime).pool.eventHandlers) handler(member, event);
	};
	deliver("lin", { kind: "text_delta", text: "旧人的话", generation: 1 });
	const afterStale = runtime.tracker.get("lin");
	expect(!(afterStale?.lastText ?? "").includes("旧人的话"), `第 1 代的事件串到了第 2 代面板上：${afterStale?.lastText ?? "(空)"}`).toBeTruthy();
	deliver("lin", { kind: "text_delta", text: "新人的话", generation: 2 });
	const afterFresh = runtime.tracker.get("lin");
	expect((afterFresh?.lastText ?? "").includes("新人的话"), `同代次的事件被误丢了：${afterFresh?.lastText ?? "(空)"}`).toBeTruthy();
// Legacy protocol frames without a generation are still allowed (compatibility); the new predicate must not swallow them.
	deliver("lin", { kind: "text_delta", text: "无代次的帧" });
	expect((runtime.tracker.get("lin")?.lastText ?? "").includes("无代次的帧"), "没有 generation 字段的事件应当照收（协议兼容）").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("M8：新建部门的工人不会自己当主管，部长到岗后上报才指过去", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-mgr-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
// Hiring only workers into a department that does not exist yet: the department is created "manager vacant", and workers do not stand in as acting leads
// (the old implementation grabbed the first person through the door as the lead, so its reports went to itself).
// A single-person batch may enter a department that does not exist yet (hire the workers first, boss appoints the manager later).
	expect(checkDepartments(team, [{ name: "w1", role: "worker", department: "docs" }]).ok, "单人进新部门应放行").toBeTruthy();
// Multi-person batches require a manager.
	const noManager = checkDepartments(team, [
		{ name: "w1", role: "worker", department: "ops" },
		{ name: "w2", role: "worker", department: "ops" },
	]);
	expect(!noManager.ok, "多人进新部门却没带部长应被拒").toBeTruthy();
// Drop people in directly, bypassing pose (simulating legacy data), then appoint the manager: the manager must be chosen by boss.
	applyHire(team, paths, [{ name: "w1", codename: "小一", role: "worker", department: "" }], hireMembers);
	expect(upOfLike(team, memberOf(team, "w1")), "直属 boss 的成员应直报 boss").toBe("boss");
	const withManager = checkDepartments(team, [
		{ name: "w2", role: "worker", department: "docs" },
		{ name: "m1", role: "manager", department: "docs" },
	]);
	expect(withManager.ok, `同批带部长应放行：${reasonOf(withManager) ?? ""}`).toBeTruthy();
	applyHire(
		team,
		paths,
		[
			{ name: "w2", codename: "小二", role: "worker", department: "docs" },
			{ name: "m1", codename: "主管乙", role: "manager", department: "docs" },
		],
		hireMembers,
	);
	const dept = findDept(team, "docs");
	expect(dept.manager, `部长应是 m1，实际 ${dept.manager}`).toBe("m1");
	expect(dept.members.includes("w2"), "w2 应进索引").toBeTruthy();
	expect(upOfLike(team, memberOf(team, "w2")), "w2 的上报目标应指向 m1").toBe("m1");
});

it("多级部门树：parent 持久化、maxDepartmentDepth 校验、直属/祖先链/兄弟部长与 upOf 汇报链", async () => {
	const deptMod = __load0;
	const { dissolveDepartment } = __load1;
	const { pickConfig } = __load2;
	const { upOf } = __load3;
	const { DEFAULT_CONFIG } = __load4;

	expect(DEFAULT_CONFIG.maxDepartmentDepth, `默认最大部门深度应为 2（含 boss 共 3 级管理层），实际 ${DEFAULT_CONFIG.maxDepartmentDepth}`).toBe(2);
	expect(pickConfig({ maxDepartmentDepth: 3 }, "cfg.json").maxDepartmentDepth, "配置应支持覆盖 maxDepartmentDepth").toBe(3);
	expect(pickConfig({ maxDepartmentDepth: 0 }, "cfg.json").maxDepartmentDepth, "非法 maxDepartmentDepth 应回退默认值").toBe(2);

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-tree-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "小直", role: "worker", department: "" },
			{ name: "l1a", codename: "林舟", role: "worker", department: "" },
			{ name: "l1b", codename: "周宁", role: "worker", department: "" },
			{ name: "l2a1", codename: "陈屿", role: "worker", department: "" },
			{ name: "l2a2", codename: "唐溪", role: "worker", department: "" },
			{ name: "l2b1", codename: "顾青", role: "worker", department: "" },
			{ name: "w_leaf", codename: "阿岩", role: "worker", department: "" },
			{ name: "w_l1", codename: "小陆", role: "worker", department: "" },
		]);

// Level-1 departments: eng (Lin Zhou), qa (Zhou Ning)
		const eng = deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		deptMod.moveInto(team, eng, memberOf(team, "w_l1"));
// Level-2 sub-departments: cache (Chen Yu, under eng), runtime (Tang Xi, under eng), e2e (Gu Qing, under qa)
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, memberOf(team, "w_leaf"));

// Default depth cap 2: creating a level-3 sub-department under a level-2 department must error; raising maxDepth=3 allows it.
		let depthErr = "";
		try {
			deptMod.createDepartment(team, paths, { name: "leaf-sub", manager: "w_leaf", parent: "cache" });
		} catch (error) {
			depthErr = (error as Error).message;
		}
		expect(depthErr.includes("department nesting exceeds the limit"), `超出默认 2 级必须拦截：${depthErr}`).toBeTruthy();

		saveTeam(paths, team);
		const reloaded = loadTeam(paths);
		expect(deptMod.parentOf(reloaded, "cache"), "持久化后二级部门 parent 应保留").toBe("eng");
		expect(deptMod.departmentDepth(reloaded, "eng") === 1 && deptMod.departmentDepth(reloaded, "cache") === 2, "深度应分别为 1 与 2").toBeTruthy();

// 1) Superior relations
		const bossDirect = deptMod.directReportsOf(reloaded, "boss").map((m) => m.name);
		expect(bossDirect.join(","), `boss 直属应为一级部长 + 直属员工：${bossDirect.join(",")}`).toBe("l1a,l1b,direct1");
		const engDirect = deptMod.directReportsOf(reloaded, "l1a").map((m) => m.name);
		expect(engDirect.join(","), `一级部长直属应为直属二级部长 + 本部直属员工：${engDirect.join(",")}`).toBe("l2a1,l2a2,w_l1");
		const cacheDirect = deptMod.directReportsOf(reloaded, "l2a1").map((m) => m.name);
		expect(cacheDirect.join(","), `二级部长直属应为本子部门员工：${cacheDirect.join(",")}`).toBe("w_leaf");

// 2) Ancestor reporting chain and upOf
		expect(upOf(reloaded, memberOf(reloaded, "w_leaf")), "底层员工 upOf 应指向二级部长").toBe("l2a1");
		expect(upOf(reloaded, memberOf(reloaded, "l2a1")), "二级部长 upOf 应指向一级部长，不能直跳 boss").toBe("l1a");
		expect(upOf(reloaded, memberOf(reloaded, "l1a")), "一级部长 upOf 应指向 boss").toBe("boss");
		const leafChain = deptMod.ancestorManagersOf(reloaded, memberOf(reloaded, "w_leaf")).map((x) => `${x.department}:${x.manager?.name}`);
		expect(leafChain.join("->"), `底层员工直线上级链应为 cache:l2a1->eng:l1a：${leafChain.join("->")}`).toBe("cache:l2a1->eng:l1a");

// 3) Isolation between sibling managers sharing a parent
		expect(deptMod.siblingManagersOf(reloaded, memberOf(reloaded, "l1a")).map((m) => m.name).join(","), "一级部长兄弟为其他一级部长").toBe("l1b");
		expect(deptMod.siblingManagersOf(reloaded, memberOf(reloaded, "l2a1")).map((m) => m.name).join(","), "二级部长兄弟仅限同父部门下的二级部长（不得看到 qa 下的 l2b1）").toBe("l2a2");
		expect(deptMod.siblingManagersOf(reloaded, memberOf(reloaded, "l2b1")).length, "qa 下唯一二级部长无兄弟部长").toBe(0);

// 4) Pre-order traversal + dissolving a parent auto-mounts its sub-departments + cycle-detection cleanup
		const order = deptMod.departmentTreeOrder(reloaded).map((item) => `${item.depth}:${item.dept.name}`);
		expect(order.join(","), `树形前序顺序应稳定：${order.join(",")}`).toBe("1:eng,2:cache,2:runtime,1:qa,2:e2e");
		dissolveDepartment(reloaded, "eng");
		expect(deptMod.parentOf(reloaded, "cache"), "父部门解散后子部门应自动上挂避免悬空 parent").toBe(undefined);

// 5) Cycle-detection tolerance
		findDept(reloaded, "cache").parent = "runtime";
		findDept(reloaded, "runtime").parent = "cache";
		alignDepartments(reloaded);
		expect(deptMod.departmentDepth(reloaded, "cache"), "成环 parent 必须在 alignDepartments 中解环").toBe(1);

// 6) Moving back to a direct report to boss
		deptMod.moveMemberToDirect(reloaded, memberOf(reloaded, "l2b1"));
		expect(memberOf(reloaded, "l2b1").department === "" && memberOf(reloaded, "l2b1").role === "worker", "调回直属应清空部门并将原部长降为 worker").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("多级权限与汇报路由：部长硬拦跨级与跨分支、二级部长上报归一级部长（空缺进父部交接簿）、worktree 限两级", async () => {
	const deptMod = __load0;
	const { isSuperiorOf } = __load5;
	const { readHandover } = __load6;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-authz-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1a", codename: "林舟", role: "worker", department: "" },
			{ name: "l1b", codename: "周宁", role: "worker", department: "" },
			{ name: "l2a1", codename: "陈屿", role: "worker", department: "" },
			{ name: "l2a2", codename: "唐溪", role: "worker", department: "" },
			{ name: "l2b1", codename: "顾青", role: "worker", department: "" },
			{ name: "w_leaf", codename: "阿岩", role: "worker", department: "" },
		]);
		deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, memberOf(team, "w_leaf"));
		saveTeam(paths, team);

// 1) Superior resolution follows the ancestor chain
		expect(isSuperiorOf(team, "l1a", memberOf(team, "l2a1")), "一级部长应是二级部长的上级").toBeTruthy();
		expect(isSuperiorOf(team, "l1a", memberOf(team, "w_leaf")), "一级部长应是孙部门员工的上级").toBeTruthy();
		expect(!isSuperiorOf(team, "l1b", memberOf(team, "w_leaf")), "外部门一级部长不是本部门上级").toBeTruthy();

// 2) Level-1 manager rights: may dispatch its direct level-2 managers and sibling level-1 managers; hard-blocks cross-level dispatch to grandchild employees and cross-branch access to other departments' level-2 managers
		expect(authorize(team, { from: "l1a", action: "create_task", target: "l2a1" }).ok, "一级部长可派直属二级部长").toBeTruthy();
		expect(authorize(team, { from: "l1a", action: "create_task", target: "l1b" }).ok, "一级部长可派兄弟一级部长").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "create_task", target: "w_leaf" }).ok, "一级部长不得跨级派孙部门底层员工").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "talk", target: "w_leaf" }).ok, "一级部长不得跨级直接 talk 孙部门底层员工").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "create_task", target: "l2b1" }).ok, "一级部长不得跨分支派他部二级部长").toBeTruthy();

// 3) Level-2 manager rights: may talk to the level-1 manager, its own employees, and sibling level-2 managers under the same parent; hard-blocks talking to boss directly and to other departments' level-2 managers
		expect(authorize(team, { from: "l2a1", action: "talk", target: "l1a" }).ok, "二级部长可 talk 直属一级部长").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "create_task", target: "w_leaf" }).ok, "二级部长可派本子部员工").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "create_task", target: "l2a2" }).ok, "二级部长可与同父兄弟二级部长协作").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "talk", target: "boss" }).ok, "二级部长不得越级直接 talk boss").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "talk", target: "l2b1" }).ok, "不同大部门的二级部长彼此隔离不可 talk").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "create_task", target: "l1a" }).ok, "二级部长不得反向给一级部长派活").toBeTruthy();

// 4) worktree rights cover its own department + direct sub-departments (two levels); cross-branch denied
		expect(authorize(team, { from: "l1a", action: "worktree", department: "eng" }).ok, "一级部长可操作本部门 worktree").toBeTruthy();
		expect(authorize(team, { from: "l1a", action: "worktree", department: "cache" }).ok, "一级部长可操作直属二级子部门 worktree").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "worktree", department: "e2e" }).ok, "一级部长不得操作他部子部门 worktree").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "worktree", department: "eng" }).ok, "二级部长不得操作父部门 worktree").toBeTruthy();

// 5) A level-2 manager's upward report routes to the level-1 manager (never straight to boss); if the level-1 manager is vacant it lands in the parent department's handover book
		const bossMsgs: string[] = [];
		const inserts: Array<{ name?: string; who?: string; text: string }> = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMsgs.push(text);
			},
		});
		inner(runtime).pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		inner(runtime).pool.say = async () => {};
		inner(runtime).pool.abort = async () => {};
		runtime.start();
		try {
			for (const handler of inner(runtime).pool.eventHandlers) {
				handler("l2a1", { kind: "report", generation: 1, text: "缓存组完成压测" });
			}
			await new Promise((r) => setTimeout(r, 20));
			expect(bossMsgs.length, `二级部长常规汇报不应直跳 boss：${JSON.stringify(bossMsgs)}`).toBe(0);
			expect(inserts.some((item) => item.name === "l1a" && item.text.includes("缓存组完成压测")), `二级部长汇报应投给一级部长 l1a：${JSON.stringify(inserts)}`).toBeTruthy();

// Level-1 manager temporarily away leaving eng vacant: further reports from the level-2 manager must go into eng's handover book
			await runtime.fire(["l1a"]);
			inserts.length = 0;
			bossMsgs.length = 0;
			for (const handler of inner(runtime).pool.eventHandlers) {
				handler("l2a1", { kind: "report", generation: 1, text: "空缺期汇总" });
			}
			await new Promise((r) => setTimeout(r, 20));
			expect(bossMsgs.some((t) => t.includes('Message saved to "eng"')), `父部空缺时应落入 eng 交接簿并通知 boss 补任：${JSON.stringify(bossMsgs)}`).toBeTruthy();
			const handoverItems = readHandover(paths, "eng");
			expect(handoverItems.some((item) => item.text.includes("空缺期汇总")), `父部空缺时应落入父部 eng 交接簿：${JSON.stringify(handoverItems)}`).toBeTruthy();
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("两级可见与汇报链：boss 与各级部长向下只看两级、底层员工看完整直线上级链且外部门不可见、get_task 同步裁剪", async () => {
	const deptMod = __load0;
	const { bossVisibleMembers, buildMemberState, buildStewardState } = __load7;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-vis-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "小直", role: "worker", department: "" },
			{ name: "l1a", codename: "林舟", role: "worker", department: "" },
			{ name: "l1b", codename: "周宁", role: "worker", department: "" },
			{ name: "l2a1", codename: "陈屿", role: "worker", department: "" },
			{ name: "l2a2", codename: "唐溪", role: "worker", department: "" },
			{ name: "l2b1", codename: "顾青", role: "worker", department: "" },
			{ name: "w_l1", codename: "小陆", role: "worker", department: "" },
			{ name: "w_leaf1", codename: "阿岩", role: "worker", department: "" },
			{ name: "w_leaf2", codename: "何明", role: "worker", department: "" },
			{ name: "w_qa_leaf", codename: "沈砚", role: "worker", department: "" },
		]);
		const eng = deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		deptMod.moveInto(team, eng, memberOf(team, "w_l1"));
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		const e2e = deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, memberOf(team, "w_leaf1"));
		deptMod.moveInto(team, cache, memberOf(team, "w_leaf2"));
		deptMod.moveInto(team, e2e, memberOf(team, "w_qa_leaf"));
		saveTeam(paths, team);

// 1) Boss view: sees the direct reports (Xiaozhi + Lin Zhou/eng + Zhou Ning/qa) and the second level (Xiaolu + Chen Yu/cache + Tang Xi/runtime + Gu Qing/e2e),
//    but not the third-level bottom employees (Ayan, He Ming, Shen Yan)!
		const bossVis = bossVisibleMembers(team).allVisible.map((m) => m.name).sort();
		expect(bossVis.join(","), `boss 可见名单应仅含两级（不含三级底层员工）：${bossVis.join(",")}`).toBe("direct1,l1a,l1b,l2a1,l2a2,l2b1,w_l1");
		const bossState = buildStewardState({ team, statuses: [], task: "多级部门验收" });
		const bossStateText = must(must(bossState, "状态块缺失").state, "状态块缺失");
		expect(bossStateText.includes("Direct reports (assign first): 小直(worker)") &&
				bossStateText.includes("Departments (assign first): 林舟(manager)/eng · 周宁(manager)/qa"), `boss [TEAM] 应按分形拆清 Boss直属 与 一级部门：\n${bossStateText}`).toBeTruthy();
		expect(bossStateText.includes("eng reports (coordinated by 林舟): worker×1 · sub-departments: cache, runtime") &&
				!bossStateText.includes("小陆") &&
				!bossStateText.includes("陈屿"), `boss [TEAM] 在部长在任时应将二级折叠为角色编制与子部门概览，不暴露二级成员代号：\n${bossStateText}`).toBeTruthy();
		expect(!bossStateText.includes("阿岩") && !bossStateText.includes("何明") && !bossStateText.includes("沈砚"), `boss [TEAM] 不得暴露第三级底层员工：\n${bossStateText}`).toBeTruthy();

// 1b) Boss's direct member (Xiaozhi): superior boss + peers direct-to-Boss + peer level-1 departments; cannot see any in-department employee
		const directState = buildMemberState({ member: memberOf(team, "direct1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(directState.includes("Manager: boss") &&
				directState.includes("Peers · direct reports of Boss: 小直(worker,you)") &&
				directState.includes("Peers · level-1 departments: 林舟(manager)/eng · 周宁(manager)/qa"), `Boss 直属成员应见 boss、同级直属与一级部门部长：\n${directState}`).toBeTruthy();
		expect(!directState.includes("小陆") && !directState.includes("陈屿") && !directState.includes("阿岩"), `Boss 直属成员不得见各部门下属：\n${directState}`).toBeTruthy();

// 2) Level-1 manager (Lin Zhou/eng): superior boss + peers direct-to-Boss (Xiaozhi) + peer level-1 dept (Zhou Ning/qa) + subordinates eng-direct (Xiaolu) + sub-departments (Chen Yu/cache, Tang Xi/runtime) + folded sub-dept staffing; cannot see qa's subordinates (Gu Qing, Shen Yan)
		const l1State = buildMemberState({ member: memberOf(team, "l1a"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(l1State.includes("Manager: boss") &&
				l1State.includes("Peers · direct reports of Boss: 小直(worker)") &&
				l1State.includes("Peers · level-1 departments: 周宁(manager)/qa") &&
				l1State.includes("Reports · eng direct (assign first): 小陆(worker)") &&
				l1State.includes("Reports · eng sub-departments (assign first): 陈屿(manager)/cache · 唐溪(manager)/runtime"), `一级部长应按分形三层坐标展示上级/同级/下级：\n${l1State}`).toBeTruthy();
		expect(l1State.includes("cache reports (coordinated by 陈屿): worker×2") && !l1State.includes("阿岩") && !l1State.includes("何明"), `一级部长在子部长在任时应见二级子部角色编制统计而不暴露个体代号：\n${l1State}`).toBeTruthy();
		expect(!l1State.includes("顾青") && !l1State.includes("沈砚"), `一级部长不得见外部门子部与下属：\n${l1State}`).toBeTruthy();

// 2b) Direct employee of a level-1 dept (Xiaolu/eng): superior Lin Zhou/eng -> boss + peers eng-direct (itself) + peer sub-departments (Chen Yu/cache, Tang Xi/runtime); cannot see Xiaozhi/Zhou Ning/Gu Qing/Ayan
		const l1StaffState = buildMemberState({ member: memberOf(team, "w_l1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(l1StaffState.includes("Manager: 林舟(manager)/eng → boss") &&
				l1StaffState.includes("Peers · direct reports of eng: 小陆(worker,you)") &&
				l1StaffState.includes("Peers · sub-departments of eng: 陈屿(manager)/cache · 唐溪(manager)/runtime"), `一级部门直属员工应见上级部长、同部直属同事与同部二级部长：\n${l1StaffState}`).toBeTruthy();
		expect(!l1StaffState.includes("小直") && !l1StaffState.includes("周宁") && !l1StaffState.includes("顾青") && !l1StaffState.includes("阿岩"), `一级部门员工不得见跨分支、Boss 直属或二级子部员工：\n${l1StaffState}`).toBeTruthy();

// 3) Level-2 manager (Chen Yu/cache): superior Lin Zhou/eng -> boss + peers eng-direct (Xiaolu) + peer sub-departments (Tang Xi/runtime) + subordinates cache-direct (Ayan, He Ming); cannot see Zhou Ning/Gu Qing/Shen Yan/Xiaozhi
		const l2State = buildMemberState({ member: memberOf(team, "l2a1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(l2State.includes("Manager: 林舟(manager)/eng → boss") &&
				l2State.includes("Peers · direct reports of eng: 小陆(worker)") &&
				l2State.includes("Peers · sub-departments of eng: 唐溪(manager)/runtime") &&
				l2State.includes("Reports · cache direct: 阿岩(worker) · 何明(worker)"), `二级部长应按分形三层坐标展示上级/父部直属与兄弟部长/本组组员：\n${l2State}`).toBeTruthy();
		expect(!l2State.includes("顾青") && !l2State.includes("周宁") && !l2State.includes("沈砚") && !l2State.includes("小直"), `二级部长不得跨分支见外部门或 Boss 直属：\n${l2State}`).toBeTruthy();

// 4) Bottom employee (Ayan/cache): superior Chen Yu/cache -> Lin Zhou/eng -> boss + peers cache-direct (Ayan, He Ming); cannot see Tang Xi/Zhou Ning/Gu Qing/Xiaolu/Xiaozhi
		const leafState = buildMemberState({ member: memberOf(team, "w_leaf1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(leafState.includes("Manager: 陈屿(manager)/cache → 林舟(manager)/eng → boss"), `底层员工应见完整直线上级链：\n${leafState}`).toBeTruthy();
		expect(leafState.includes("Peers · direct reports of cache: 阿岩(worker,you) · 何明(worker)"), `底层员工应见本部门同级同事：\n${leafState}`).toBeTruthy();
		expect(!leafState.includes("唐溪") && !leafState.includes("周宁") && !leafState.includes("顾青") && !leafState.includes("小陆") && !leafState.includes("小直"), `底层员工不得见其他部门或跨级非直系成员：\n${leafState}`).toBeTruthy();

// 4b) Fractal permission-matrix check (symmetric talk + manager create_task/note to peer direct employees + cross-branch block carrying an affiliation hint)
		expect(authorize(team, { from: "l1b", action: "talk", target: "direct1" }).ok, "一级部长（周宁/qa）可 talk 同级 Boss 直属（小直）").toBeTruthy();
		expect(authorize(team, { from: "l1b", action: "create_task", target: "direct1" }).ok, "一级部长可给同级 Boss 直属派单").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "talk", target: "w_l1" }).ok, "二级部长（陈屿/cache）可 talk 同属 eng 的一级直属员工（小陆）").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "create_task", target: "w_l1" }).ok, "二级部长可给同属 eng 的一级直属员工派单").toBeTruthy();
		expect(authorize(team, { from: "w_l1", action: "talk", target: "l2a1" }).ok, "一级部门直属员工（小陆）可对称 talk 本部二级部长（陈屿）").toBeTruthy();
		expect(!authorize(team, { from: "w_l1", action: "create_task", target: "l2a1" }).ok, "非部长直属员工无 create_task 权").toBeTruthy();
		const crossDenied = authorize(team, { from: "w_leaf1", action: "talk", target: "direct1" });
		expect(!crossDenied.ok && reasonOf(crossDenied).includes("Boss direct report"), `跨分支拦截应点明目标真实归属：${reasonOf(crossDenied)}`).toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "talk", target: "direct1" }).ok, "二级部长不可跨级联系 Boss 直属").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "create_task", target: "direct1" }).ok, "二级部长不可跨级给 Boss 直属派单").toBeTruthy();

// 5) get_task() overview is trimmed to two levels for boss too; an explicit taskId still reaches bottom tasks
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		inner(rt).pool.runTask = async () => new Promise(() => {});
		inner(rt).pool.setContext = async () => {};
		inner(rt).pool.insert = async () => "";
		try {
			const leafTask = await rt.createTask("w_leaf1", "底层子任务", "l2a1");
			const overview = rt.getTaskText();
			expect(!overview.includes("阿岩") && !overview.includes(leafTask.taskId), `boss get_task() 概览应隐藏三级底层成员工单：\n${overview}`).toBeTruthy();
			const explicit = rt.getTaskText({ taskId: leafTask.taskId });
			expect(explicit.includes(leafTask.taskId) && explicit.includes("底层子任务"), `boss 按 taskId 查询仍可兜底查看底层工单：\n${explicit}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept 工具与组织调整：boss 与部长建部/调人/换帅均静默通知、自动重绑且遵守层级边界", async () => {
	const { ROLE_TOOLS } = __load8;
	const { createDeptTool } = __load9;
	const { createMemberTools } = __load10;
	expect(ROLE_TOOLS.manager.includes("dept"), "manager 应拥有 dept 工具").toBeTruthy();
	for (const role of ["worker", "reviewer", "planner"]) {
		expect(!((ROLE_TOOLS as Record<string, readonly string[]>)[role] ?? []).includes("dept"), `${role} 不应拥有 dept 工具`).toBeTruthy();
	}

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-tool-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "worker", department: "" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "" },
			{ name: "w2", codename: "何明", role: "worker", department: "" },
			{ name: "w3", codename: "沈砚", role: "worker", department: "" },
			{ name: "w4", codename: "顾青", role: "worker", department: "" },
			{ name: "other", codename: "周宁", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const rebound: string[] = [];
		const dirtyMarked: string[] = [];
		const said: Array<{ name: string; text: string; opts?: { spawn?: boolean } }> = [];
		const inserted = [];
		const contexts = new Map();
		inner(rt).pool.rebindRole = async (name: string) => { rebound.push(name); return true; };
		inner(rt).pool.markRoleDirty = (name: string) => { dirtyMarked.push(name); };
		inner(rt).pool.say = async (name: string, text: string, opts?: { spawn?: boolean }) => { said.push({ name, text, opts }); return true; };
		inner(rt).pool.insert = async (name: string, text: string) => { inserted.push({ name, text }); return ""; };
		inner(rt).pool.setContext = async (name: string, context: unknown) => { contexts.set(name, context); };
		try {
			const bossDeptTool = createDeptTool(() => rt);
// 1) boss creates a level-1 department and pulls several existing direct members into it in the same batch
			const c1 = await runTool(bossDeptTool, "t1", {
				action: "create",
				name: "eng",
				manager: "m1",
				members: ["w1", "w2", "w3"],
			}, undefined, undefined, {});
			expect(!c1.isError, `boss 建部应成功：${textOf(c1)}`).toBeTruthy();
			const afterC1 = loadTeam(paths);
			expect(memberOf(afterC1, "m1").role === "manager" && memberOf(afterC1, "m1").department === "eng", "m1 应升为 eng 部长").toBeTruthy();
			expect(["w1", "w2", "w3"].every((n) => memberOf(afterC1, n).department === "eng"), "w1/w2/w3 应进入 eng").toBeTruthy();
			expect(rebound.includes("m1") && rebound.includes("w1") && rebound.includes("w2") && rebound.includes("w3"), `全部受影响成员都应 rebind：${rebound}`).toBeTruthy();
			expect(said.length === 4 && said.every((s) => s.opts?.spawn === false && s.text.includes("Org change notice") && s.text.includes("chain")), `受影响成员应收到静默组织调整通知：${JSON.stringify(said)}`).toBeTruthy();
			expect(inserted.length, `组织调整不得触发 pool.insert 唤醒模型：${inserted.length}`).toBe(0);
			expect(contexts.get("w1")?.state?.includes("dept=eng") && contexts.get("w1")?.state?.includes("林舟(manager)"), `w1 的注入块应立即刷新所属部门与上级：${contexts.get("w1")?.state}`).toBeTruthy();

// 2) Moving a running member to a department goes through deferred rebinding: it neither blocks nor drops the notification
			rebound.length = 0;
			dirtyMarked.length = 0;
			said.length = 0;
			rt.tracker.begin("w4", "t-run");
			const mv1 = await runTool(bossDeptTool, "t2", { action: "move", department: "eng", members: ["w4"] }, undefined, undefined, {});
			expect(!mv1.isError, `boss 调入在跑成员应成功：${textOf(mv1)}`).toBeTruthy();
			expect(dirtyMarked.includes("w4") && !rebound.includes("w4"), `在跑成员应标记延迟重绑而非阻塞 rebind：dirty=${dirtyMarked} rebound=${rebound}`).toBeTruthy();
			expect(said.some((s) => s.name === "w4" && s.text.includes("eng")), "在跑成员仍应收到静默通知").toBeTruthy();
			rt.tracker.finish("w4");

// 3) The member-side dept tool emits events -> the level-1 manager creates a level-2 sub-department under eng, moves people and swaps the manager
			const emitted: LoggedEvent[] = [];
			const [memberDeptTool] = createMemberTools(["dept"], 1, "manager", "eng", (ev) => { emitted.push(ev); return true; }, () => {});
			const subCall = await runTool(memberDeptTool, "m-1", { action: "create", name: "cache", manager: "w1", members: ["w2"] });
			expect(subCall.details?.status === "submitted" && emitted.length === 1 && emitted[0]?.kind === "dept", "成员 dept 工具应产出 dept 事件").toBeTruthy();

			const replies: string[] = [];
			inner(rt).delivery.replyToManager = async (_actor, text) => { replies.push(text); };
			said.length = 0;
			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, emitted[0]);
			const afterSub = loadTeam(paths);
			expect(afterSub.departments.find((d) => d.name === "cache")?.parent, "m1 建的 cache 应隶属 eng").toBe("eng");
			expect(memberOf(afterSub, "w1").role === "manager" && memberOf(afterSub, "w1").department === "cache", "w1 应升为 cache 部长").toBeTruthy();
			expect(memberOf(afterSub, "w2").department, "w2 应调入 cache").toBe("cache");
			expect(said.some((s) => s.name === "w2" && s.text.includes("阿岩(w1)/cache → 林舟(m1)/eng → boss")), `w2 通知应带完整三级汇报链：${JSON.stringify(said)}`).toBeTruthy();

// 4) The level-1 manager may move non-manager members between its own dept and direct sub-departments, and may replace a direct sub-department's manager
			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-mv", generation: 1, action: "move", department: "cache", members: ["w3"],
			});
			expect(memberOf(loadTeam(paths), "w3").department, "m1 应能把本部直属 w3 调进 cache").toBe("cache");

			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-lead", generation: 1, action: "lead", department: "cache", manager: "w2",
			});
			const afterLead = loadTeam(paths);
			expect(afterLead.departments.find((d) => d.name === "cache")?.manager === "w2" && memberOf(afterLead, "w1").role === "worker", "m1 应能更换直属子部 cache 部长").toBeTruthy();

// 5) Boundary blocks: a level-2 manager creating a level-3 sub-department is blocked by the depth cap; a level-1 manager moving outside members or moving back to a direct post is blocked; ordinary employees are blocked
			replies.length = 0;
			await inner(rt).delivery.handleMemberDept({ name: "w2", generation: 1 }, {
				kind: "dept", requestId: "r-deep", generation: 1, action: "create", name: "l3", manager: "w3",
			});
			expect(replies.at(-1)?.includes("nesting exceeds the limit"), `二级部长再建子部应被 maxDepartmentDepth 拦截：${replies.at(-1)}`).toBeTruthy();

			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-out", generation: 1, action: "move", department: "eng", members: ["other"],
			});
			expect(replies.at(-1)?.includes("is not under") && memberOf(loadTeam(paths), "other").department === "", `一级部长不得跨界调外部门成员：${replies.at(-1)}`).toBeTruthy();

			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-direct", generation: 1, action: "move", department: "direct", members: ["w4"],
			});
			expect(replies.at(-1)?.includes("only boss") && memberOf(loadTeam(paths), "w4").department === "eng", `主管不得把成员调回直属：${replies.at(-1)}`).toBeTruthy();

			await inner(rt).delivery.handleMemberDept({ name: "w3", generation: 1 }, {
				kind: "dept", requestId: "r-worker", generation: 1, action: "create", name: "bad", manager: "w1",
			});
			expect(replies.at(-1)?.includes("department manager"), `普通员工不得调用 dept：${replies.at(-1)}`).toBeTruthy();

// 6) boss may move members back to a direct report to boss
			const back = await runTool(bossDeptTool, "t3", { action: "move", department: "", members: ["w4"] }, undefined, undefined, {});
			expect(!back.isError && memberOf(loadTeam(paths), "w4").department === "", `boss 应可将成员调回直属：${textOf(back)}`).toBeTruthy();

			// The tool description now advertises "direct" (the legacy Chinese alias is still accepted), so both spellings must really move back to direct.
			const backWord = await runTool(bossDeptTool, "t3-direct", { action: "move", department: "direct", members: ["w3"] }, undefined, undefined, {});
			expect(!backWord.isError && memberOf(loadTeam(paths), "w3").department === "", `boss 用 "direct" 应能调回直属：${textOf(backWord)}`).toBeTruthy();
			const backAlias = await runTool(bossDeptTool, "t3-alias", { action: "move", department: "直属", members: ["w2"] }, undefined, undefined, {});
			expect(!backAlias.isError && memberOf(loadTeam(paths), "w2").department === "", `旧中文别名「直属」必须继续被接受（兼容不删）：${textOf(backAlias)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("hire 超员提醒：直属人数达 7 人时提示建部门/子部门，已达层级上限不误报", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-hire-hint-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d1", codename: "甲一", role: "worker", department: "" },
			{ name: "d2", codename: "甲二", role: "worker", department: "" },
			{ name: "d3", codename: "甲三", role: "worker", department: "" },
			{ name: "d4", codename: "甲四", role: "worker", department: "" },
			{ name: "d5", codename: "甲五", role: "worker", department: "" },
		]);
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
// 6th person: below the 7-person threshold, no reminder is triggered
			const h6 = await rt.hire([{ name: "d6", codename: "甲六", role: "worker", department: "" }]);
			expect(h6.ok && countOf(msgOf(h6), "[org suggestion]") === 0 && countOf(msgOf(h6), "[org span warning]") === 0, `直属 6 人不应触发超员提醒：${msgOf(h6)}`).toBeTruthy();
// 7th person: the 7-person threshold is reached, triggering boss's department-building suggestion
			const h7 = await rt.hire([{ name: "d7", codename: "甲七", role: "worker", department: "" }]);
			expect(h7.ok && countOf(msgOf(h7), "[org suggestion]") === 1 && countOf(msgOf(h7), "[org span warning]") === 0 && msgOf(h7).includes("dept"), `直属 7 人应恰好一条用 dept 建部建议：${msgOf(h7)}`).toBeTruthy();

// Create level-1 dept eng; the L1 manager grows to 7 direct members -> the sub-department suggestion fires
			await rt.createDepartment("eng", "d1", { members: ["d2", "d3", "d4", "d5", "d6", "d7"] });
			const l1Hire = await rt.hire(
				[{ name: "e1", codename: "乙一", role: "worker", department: "eng" }],
				{ name: "d1", generation: 1, department: "eng" },
			);
			expect(l1Hire.ok && msgOf(l1Hire).includes("[org suggestion]") && msgOf(l1Hire).includes("sub-department"), `一级部长直属达 7 人应提示划分子部门：${msgOf(l1Hire)}`).toBeTruthy();

// Create level-2 dept cache; the L2 manager reaches 7 (already at maxDepartmentDepth=2) and no sub-department split is wrongly suggested
			await rt.createDepartment("cache", "d2", { parent: "eng" });
			const l2Hire = await rt.hire(
				[
					{ name: "c1", codename: "丙一", role: "worker", department: "cache" },
					{ name: "c2", codename: "丙二", role: "worker", department: "cache" },
					{ name: "c3", codename: "丙三", role: "worker", department: "cache" },
					{ name: "c4", codename: "丙四", role: "worker", department: "cache" },
					{ name: "c5", codename: "丙五", role: "worker", department: "cache" },
					{ name: "c6", codename: "丙六", role: "worker", department: "cache" },
					{ name: "c7", codename: "丙七", role: "worker", department: "cache" },
				],
				{ name: "d2", generation: 1, department: "cache" },
			);
			expect(l2Hire.ok && countOf(msgOf(l2Hire), "[org suggestion]") === 0 && countOf(msgOf(l2Hire), "[org span warning]") === 0, `已达最大部门层级的二级部长不应提示再建子部门：${msgOf(l2Hire)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("hire 超 6 名直属下属：以 [from steward] 系统身份向 boss 与未达深度上限的部长投递划分部门提醒", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-hire-span-prompt-")));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d1", codename: "甲一", role: "worker", department: "" },
			{ name: "d2", codename: "甲二", role: "worker", department: "" },
			{ name: "d3", codename: "甲三", role: "worker", department: "" },
			{ name: "d4", codename: "甲四", role: "worker", department: "" },
			{ name: "d5", codename: "甲五", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossDeliveries: Array<{ text: string; delivery?: string }> = [];
		const memberInserts: Array<{ target: string; text: string; streaming?: "steer" | "followUp" }> = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, delivery) => {
				bossDeliveries.push({ text, delivery });
				return true;
			},
			onChange: () => {},
		});
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => true;
		inner(rt).pool.setContext = async () => {};
		inner(rt).pool.insert = async (target: string, text: string, _deliveryId: string | undefined, streaming: "steer" | "followUp" | undefined) => {
			memberInserts.push({ target, text, streaming });
			return { disposition: "queued" };
		};
		try {
// 1) Exactly 6 direct reports: under 6, no [from steward] system prompt is emitted.
			rt.setBossState("running");
			const h6 = await rt.hire([{ name: "d6", codename: "甲六", role: "worker", department: "" }]);
			expect(h6.ok && bossDeliveries.length === 0 && inner(rt).steerBatcher.count("boss") === 0, `直属 6 人未超过 6 人，不应注入系统建部提醒：${JSON.stringify(bossDeliveries)}`).toBeTruthy();

// 2) 7th direct report (>6): while boss is running it enters steerBatcher, and turn_end flushes it as a [from steward] steer prompt.
			const h7 = await rt.hire([{ name: "d7", codename: "甲七", role: "worker", department: "" }]);
			expect(h7.ok && inner(rt).steerBatcher.count("boss") === 1, `直属 7 人应进入 boss steerBatcher 待 turn_end 注入：count=${inner(rt).steerBatcher.count("boss")}`).toBeTruthy();
			expect(rt.flushSteers("boss"), "turn_end 应冲刷直属超 6 人系统提示词").toBe(true);
			expect(bossDeliveries.length === 1 &&
				bossDeliveries[0]?.delivery === "steer" &&
				bossDeliveries[0]?.text.startsWith("[from steward]\n") &&
				bossDeliveries[0]?.text.includes("more than 6 member(s)") &&
				bossDeliveries[0]?.text.includes("Preferably bring all members into their departments") &&
				bossDeliveries[0]?.text.includes("keep direct reports only when truly necessary") &&
				bossDeliveries[0]?.text.includes("甲七(d7, worker)"), `boss 系统提示词内容或投递方式不符：${JSON.stringify(bossDeliveries[0])}`).toBeTruthy();

// 3) Explicit notifyDirectSpan: false (simulating a manual /steward hire CLI) triggers no automatic system wake.
			bossDeliveries.length = 0;
			rt.setBossState("idle");
			const h8Silent = await rt.hire(
				[{ name: "d8", codename: "甲八", role: "worker", department: "" }],
				undefined,
				{ notifyDirectSpan: false },
			);
			expect(h8Silent.ok && bossDeliveries.length === 0 && !inner(rt).steerBatcher.has("boss"), `notifyDirectSpan=false 不应主动投递系统提醒：${JSON.stringify(bossDeliveries)}`).toBeTruthy();

// 4) Level-1 manager eng has more than 6 direct reports (7) -> a [from steward] steer is delivered to the manager itself to suggest splitting sub-departments.
			await rt.createDepartment("eng", "d1", { members: ["d2", "d3", "d4", "d5", "d6", "d7"] });
			memberInserts.length = 0;
			const l1Hire = await rt.hire(
				[{ name: "e1", codename: "乙一", role: "worker", department: "eng" }],
				{ name: "d1", generation: 1, department: "eng" },
			);
			expect(l1Hire.ok, `一级部长扩编应成功：${msgOf(l1Hire)}`).toBeTruthy();
			const l1Prompt = memberInserts.find((m) => m.target === "d1" && m.text.startsWith("[from steward]\n"));
			expect(l1Prompt &&
				l1Prompt.streaming === "steer" &&
				l1Prompt.text.includes("more than 6 member(s)") &&
				l1Prompt.text.includes("sub-department") &&
				l1Prompt.text.includes("Preferably bring all members into their sub-departments") &&
				l1Prompt.text.includes("keep direct reports only when truly necessary"), `一级部长直属超 6 人应收到 [from steward] 子部门提醒：${JSON.stringify(memberInserts)}`).toBeTruthy();

// 5) Level-2 manager cache (already at maxDepartmentDepth=2) with 7 direct reports triggers no sub-department reminder.
			await rt.createDepartment("cache", "d2", { parent: "eng" });
			memberInserts.length = 0;
			const l2Hire = await rt.hire(
				[
					{ name: "c1", codename: "丙一", role: "worker", department: "cache" },
					{ name: "c2", codename: "丙二", role: "worker", department: "cache" },
					{ name: "c3", codename: "丙三", role: "worker", department: "cache" },
					{ name: "c4", codename: "丙四", role: "worker", department: "cache" },
					{ name: "c5", codename: "丙五", role: "worker", department: "cache" },
					{ name: "c6", codename: "丙六", role: "worker", department: "cache" },
					{ name: "c7", codename: "丙七", role: "worker", department: "cache" },
				],
				{ name: "d2", generation: 1, department: "cache" },
			);
			expect(l2Hire.ok && !memberInserts.some((m) => m.target === "d2" && m.text.includes("org span warning")), `触达最大深度的二级部长不应收到划分子部门提醒：${JSON.stringify(memberInserts)}`).toBeTruthy();

// 6) If boss has moved all members into departments (no unassigned direct members), no reminder is sent even when level-1 managers > 6.
			bossDeliveries.length = 0;
			await rt.moveMembers("eng", ["d8"]);
			for (let i = 1; i <= 6; i += 1) {
				await rt.hire([{ name: `m${i}`, codename: `部${i}`, role: "manager", department: `部门${i}` }]);
			}
			expect(bossDeliveries.length === 0 && !inner(rt).steerBatcher.has("boss"), `boss 无未划入部门的直属成员时不应误发提醒：${JSON.stringify(bossDeliveries)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("子部门部长越级 report：要求 critical+reason 才可直达 boss 并抄送父部长，一级部长维持拒传 to=boss", async () => {
	const { createReportTool } = __load11;
	const emitted: LoggedEvent[] = [];
	const l1Report = createReportTool(1, "manager", "eng", (ev) => { emitted.push(ev); return true; }, "");
	const l2Report = createReportTool(1, "manager", "cache", (ev) => { emitted.push(ev); return true; }, "eng");

// A level-1 manager already reports to boss directly; passing to="boss" is still rejected
	const l1Res = await runTool(l1Report, "r1", { text: "进展", kind: "blocker", to: "boss", severity: "critical", reason: "无需" });
	expect(l1Res.isError && textOf(l1Res).includes("need not pass"), `一级部长传 to=boss 应继续拦截：${textOf(l1Res)}`).toBeTruthy();

// A sub-department manager passing only to="boss" without critical+reason must be rejected
	const l2NoReason = await runTool(l2Report, "r2", { text: "异常", kind: "blocker", to: "boss" });
	expect(l2NoReason.isError && textOf(l2NoReason).includes("critical"), `子部门部长缺 critical+reason 应被拒：${textOf(l2NoReason)}`).toBeTruthy();

// A sub-department manager passing to="boss" + severity="critical" + reason is allowed and marked escalate=true
	const l2Ok = await runTool(l2Report, "r3", {
		text: "核心存储发生死锁",
		kind: "blocker",
		to: "boss",
		severity: "critical",
		reason: "父部长长时间未响应且有数据损坏风险",
	});
	expect(!l2Ok.isError && l2Ok.details?.escalate === true, `子部门部长 critical+reason 应放行越级：${JSON.stringify(l2Ok)}`).toBeTruthy();
	expect(emitted.length === 1 && emitted[0]?.escalate === true && emitted[0]?.severity === "critical", "应发出 escalate=true 事件").toBeTruthy();

// Runtime check: deliverReport sends a sub-department manager's emergency escalation straight to boss and copies the in-office parent manager; when the parent manager is vacant it does not copy itself
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-submgr-escalate-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "l2", codename: "陈屿", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "l2"] }];
		saveTeam(paths, team);

		const bossMsgs: Array<{ text: string; urgent?: string | boolean }> = [];
		const inserts: Array<{ name?: string; who?: string; text: string }> = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, urgent) => {
				bossMsgs.push({ text, urgent });
			},
			onChange: () => {},
		});
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => true;
		inner(rt).pool.setContext = async () => {};
		inner(rt).pool.insert = async (who, text) => { inserts.push({ who, text }); };
		try {
			await rt.createDepartment("cache", "l2", { parent: "eng" });
			const subMgr = memberOf(loadTeam(paths), "l2");
			inner(rt).delivery.deliverReport(subMgr, {
				kind: "report",
				generation: 1,
				reportKind: "blocker",
				text: "缓存写盘校验失败",
				escalate: true,
				severity: "critical",
				reason: "父部长失联且存在数据损坏风险",
			});
			expect(bossMsgs.length === 1 && bossMsgs[0]?.urgent === "steer", `子部门部长紧急越级应立即 steer 送达 boss：${JSON.stringify(bossMsgs)}`).toBeTruthy();
			expect(bossMsgs[0]?.text.includes("critical escalation") && bossMsgs[0]?.text.includes("父部长失联"), `boss 消息应含越级标注与原因：${bossMsgs[0]?.text}`).toBeTruthy();
			expect(inserts.some((x) => x.who === "l1" && x.text.includes("[cc") && x.text.includes("缓存写盘校验失败")), `应抄送在岗父部长 l1：${JSON.stringify(inserts)}`).toBeTruthy();

// When reason/critical are missing, the runtime falls back to no escalation and still routes to the parent manager
			bossMsgs.length = 0;
			inserts.length = 0;
			inner(rt).delivery.deliverReport(subMgr, {
				kind: "report",
				generation: 1,
				reportKind: "blocker",
				text: "普通阻塞",
				escalate: true,
				severity: "normal",
			});
			expect(bossMsgs.length, "非 critical 越级不应送达 boss").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("换任 dept lead：职务工单原子过户新部长、防新部长自验、降职前部长不再误收 report", async () => {
	const { readTaskLedger } = __load12;
	const { readHandover } = __load6;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-lead-transfer-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "old_m", codename: "旧帅", role: "worker", department: "eng" },
			{ name: "new_m", codename: "新帅", role: "worker", department: "eng" },
			{ name: "w1", codename: "小甲", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "old_m", "new_m", "w1"] }];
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
// Create level-2 sub-department cache under eng (manager old_m, members new_m, w1)
			const mk = await rt.createDepartment("cache", "old_m", { parent: "eng", members: ["new_m", "w1"] });
			expect(mk.ok, `建子部门失败：${msgOf(mk)}`).toBeTruthy();

// Write two open orders dispatched by old_m in the cache post: one to w1, one to the about-to-be-promoted new_m
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-sub-w1", {
					taskId: "t-sub-w1",
					target: "w1",
					assigner: "old_m",
					assignerLabel: "旧帅",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "修复缓存写锁",
					state: "active",
					reportPath: join(paths.reports, "t-sub-w1.md"),
					createdAt: Date.now() - 1000,
				});
				tasks.set("t-sub-self", {
					taskId: "t-sub-self",
					target: "new_m",
					assigner: "old_m",
					assignerLabel: "旧帅",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "补充基准测试",
					state: "active",
					reportPath: join(paths.reports, "t-sub-self.md"),
					createdAt: Date.now() - 900,
				});
				markDirty(undefined);
			});
			rt.reload();

// 1) Level-1 manager l1 swaps cache's manager to new_m (old_m is demoted to worker, not fired)
			const swap = await rt.appointManager("cache", "new_m", { actor: "l1" });
			expect(swap.ok && msgOf(swap).includes("t-sub-w1") && msgOf(swap).includes("t-sub-self"), `换任应返回过户摘要：${msgOf(swap)}`).toBeTruthy();

			const ledger = readTaskLedger(paths);
			expect(ledger.get("t-sub-w1")?.assigner === "new_m" && ledger.get("t-sub-w1")?.assignerDepartment === "cache", "下属工单应过户给新部长 new_m").toBeTruthy();
			expect(ledger.get("t-sub-self")?.assigner === "l1" && ledger.get("t-sub-self")?.assignerDepartment === "eng", `新部长本人原接工单不得过户给自己，应转归父部长 l1：${JSON.stringify(ledger.get("t-sub-self"))}`).toBeTruthy();

// 2) w1 submits report(done): it must go to the new manager new_m, never to the demoted old_m
			inserts.length = 0;
			const w1 = memberOf(loadTeam(paths), "w1");
			inner(rt).delivery.deliverReport(w1, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-sub-w1",
				text: "已完成修复并通过验证",
			});
			expect(inserts.some((x) => x.who === "new_m" && x.text.includes("t-sub-w1")), `w1 交卷应路由给新部长 new_m：${JSON.stringify(inserts)}`).toBeTruthy();
			expect(!inserts.some((x) => x.who === "old_m"), `已降职前部长 old_m 不得再收到验收通知：${JSON.stringify(inserts)}`).toBeTruthy();

// 3) Authz closure: old_m may not settle; new_m may directly update_task / finish_task to settle
			const oldFinish = await rt.finishTask("old_m", "t-sub-w1");
			expect(!oldFinish.ok, "已降职前部长不得再结单").toBeTruthy();
			const newUpdate = await rt.updateTask("new_m", "t-sub-w1", { verify: "pnpm unit" });
			expect(newUpdate.ok, `新部长应可直接 update_task 过户工单：${msgOf(newUpdate)}`).toBeTruthy();
			const newFinish = await rt.finishTask("new_m", "t-sub-w1");
			expect(newFinish.ok, `新部长应可直接 finish_task 过户工单：${msgOf(newFinish)}`).toBeTruthy();
// Parent manager l1 may settle t-sub-self, which reverts to the superior
			const parentFinish = await rt.finishTask("l1", "t-sub-self");
			expect(parentFinish.ok, `父部长应可结单转归上级的原新部长工单：${msgOf(parentFinish)}`).toBeTruthy();

// 4) When a manager is moved away by dept move leaving a vacancy (not fired, not a dept lead), subordinates' report(done) must not be mis-delivered to the demoted former manager and should land in the handover book
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-vacant-move", {
					taskId: "t-vacant-move",
					target: "w1",
					assigner: "new_m",
					assignerLabel: "新帅",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "空缺前派出的任务",
					state: "active",
					reportPath: join(paths.reports, "t-vacant-move.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			const moved = await rt.moveMembers("", ["new_m"]);
			expect(moved.ok && memberOf(loadTeam(paths), "new_m").role === "worker", `boss 调离部长应降为直属 worker：${msgOf(moved)}`).toBeTruthy();
			inserts.length = 0;
			inner(rt).delivery.deliverReport(memberOf(loadTeam(paths), "w1"), {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-vacant-move",
				text: "空缺期交卷",
			});
			expect(!inserts.some((x) => x.who === "new_m"), `已调离降职的前部长 new_m 不得误收 report：${JSON.stringify(inserts)}`).toBeTruthy();
			expect(readHandover(paths, "cache").some((h) => h.taskId === "t-vacant-move"), "空缺部门的 report 应落入 cache 交接簿").toBeTruthy();

// 5) After the vacancy, re-appointing old_m back as cache manager -> the leftover order t-vacant-move is transferred to old_m automatically and can be settled
			const reAppoint = await rt.appointManager("cache", "old_m", { actor: "l1" });
			expect(reAppoint.ok, `补任应成功：${msgOf(reAppoint)}`).toBeTruthy();
			expect(readTaskLedger(paths).get("t-vacant-move")?.assigner, "空缺期遗留工单应在补任时过户给新任部长").toBe("old_m");
			const finVacant = await rt.finishTask("old_m", "t-vacant-move");
			expect(finVacant.ok, `补任部长应可直接结掉空缺期遗留工单：${msgOf(finVacant)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("departmentLabel：lang 缺省与 zh 保持旧字面", () => {
	expect(departmentLabel({ department: "docs" })).toBe("「docs」部门");
	expect(departmentLabel({ department: "" })).toBe("boss 直属");
	expect(departmentLabel({ department: "docs" }, "zh")).toBe("「docs」部门");
	expect(departmentLabel({ department: "" }, "zh")).toBe("boss 直属");
});

it("departmentLabel：lang=en 输出英文归属", () => {
	expect(departmentLabel({ department: "docs" }, "en")).toBe('Member of "docs"');
	expect(departmentLabel({ department: "" }, "en")).toBe("Boss direct");
});
