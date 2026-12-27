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
it("departments: only boss can create one, and creation requires a sitting manager", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Nel", role: "manager", department: "" }]);
	// The manager must already exist: creating a department that points at a stranger is rejected first (otherwise a department is an unclaimed signboard).
	let threw = "";
	try {
		createDepartment(team, paths, { name: "docs", manager: "ghost" });
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/no member/.test(threw), `appointing an absent member as manager must be rejected: ${threw}`).toBeTruthy();
	const dept = createDepartment(team, paths, { name: "docs", manager: "m1" });
	expect(dept.name, "the department name is wrong").toBe("docs");
	expect(dept.manager, "the manager should be m1").toBe("m1");
	expect(memberOf(team, "m1").role, "appointing promotes, so the role should be manager").toBe("manager");
	expect(dept.members.includes("m1"), "the manager is also a department member").toBeTruthy();
	expect(team.departments.filter((item) => item.name === "docs").length, "creating a department should write exactly one index entry").toBe(1);
// Duplicate department names must be rejected; never silently overwrite.
	threw = "";
	try {
		createDepartment(team, paths, { name: "docs", manager: "m1" });
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/already exists/.test(threw), `creating a duplicate department must be rejected: ${threw}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("departments: after creation/appointment is persisted by the runtime the role survives and identity is rebound to the session", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-deptrt-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
// w1 is enrolled first as a worker: in practice this is the trigger for "the old role overwrites the new role back".
	hireMembers(team, paths, [
		{ name: "w1", codename: "Yan", role: "worker", department: "" },
		{ name: "w2", codename: "Bea", role: "worker", department: "" },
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
	expect(memberOf(afterCreate, "w1").role, `after creation the role should be manager, got ${memberOf(afterCreate, "w1").role}`).toBe("manager");
	expect(memberOf(afterCreate, "w1").department, `after creation w1 should join docs, got ${memberOf(afterCreate, "w1").department}`).toBe("docs");
	expect(findDept(afterCreate, "docs").manager, "the department manager should be w1").toBe("w1");
	expect(rebound.includes("w1"), `creation must rebind the session identity (otherwise the manager has no tools to assign work): ${rebound}`).toBeTruthy();
// The superior must point at someone the manager itself dispatched, not "the manager's superior is itself".
	expect(upOfLike(afterCreate, memberOf(afterCreate, "w1")), "the manager reports directly to boss").toBe("boss");
// Re-appointment swaps the person: the former manager must drop back to worker and be re-bound the same way, otherwise it still carries the manager toolset.
	rebound.length = 0;
	const swapped = await runtime.appointManager("docs", "w2");
	expect(swapped.ok, msgOf(swapped)).toBeTruthy();
	const afterSwap = loadTeam(paths);
	expect(findDept(afterSwap, "docs").manager, "the new manager should be w2").toBe("w2");
	expect(memberOf(afterSwap, "w1").role, `the old manager should be demoted back to worker, got ${memberOf(afterSwap, "w1").role}`).toBe("worker");
	expect(memberOf(afterSwap, "w2").role, `the new manager should be manager, got ${memberOf(afterSwap, "w2").role}`).toBe("manager");
	expect(rebound.includes("w1") && rebound.includes("w2"), `both the old and new manager must be rebound: ${rebound}`).toBeTruthy();
	expect((await runtime.createDepartment("core", "w2")).ok, "boss may transfer a manager across departments").toBeTruthy();
	const oldDept = findDept(loadTeam(paths), "docs");
	expect(!oldDept.manager && oldDept.members.join() === "w1", "the old department must stop indexing the transferred manager").toBeTruthy();
	expect((await runtime.suspendDepartment("docs")).ok, "the old department can be dissolved").toBeTruthy();
	expect(memberOf(loadTeam(paths), "w2")?.department, "members already transferred to another department must not be stopped").toBe("core");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("departments: the manager index is rebuilt from the member table (a same-batch entry carrying a manager is not missed)", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-deptalign-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
// Goes through plain `hireMembers()` (not applyHire): previously only the caller remembered to write dept.manager,
// this path left departments with "a manager inside but an empty index" -> receipts were bounced to boss.
	hireMembers(team, paths, [
		{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
		{ name: "m1", codename: "Nel", role: "manager", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const saved = loadTeam(paths);
	expect(departmentByLike(saved, "docs")?.manager, `the manager index should be filled in, got "${departmentByLike(saved, "docs")?.manager}"`).toBe("m1");
	expect(upOfLike(saved, memberOf(saved, "w1")), "the worker should report to the manager").toBe("m1");
	rmSync(dir, { recursive: true, force: true });
});

it("departments: multiple members entering a new department require a manager, while a single member may land first and be appointed later", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const many = checkDepartments(team, [
		{ name: "w1", role: "worker", department: "ops" },
		{ name: "w2", role: "worker", department: "ops" },
	]);
	expect(!many.ok, "multiple members entering a new department without a manager must be rejected").toBeTruthy();
	expect(/manager/.test(reasonOf(many)), `the rejection reason should name the missing manager: ${reasonOf(many)}`).toBeTruthy();
	expect(!checkDepartments(team, [{ name: "w1", role: "worker", department: "ops" }]).ok, "even a single member opening a new department without a manager must be rejected").toBeTruthy();
	expect(!checkDepartments(team, [{ name: "m1", role: "manager", department: "" }]).ok, "a manager without a department must be rejected").toBeTruthy();
	expect(checkDepartments(team, [{ name: "boss-up", role: "worker", department: "" }]).ok, "boss-direct members are exempt from department rules").toBeTruthy();
	expect(!checkDepartments(team, [{ name: "w9", role: "worker", department: "general" }]).ok, "general is no longer a valid department name").toBeTruthy();
// Enrollment (runtime-roster / authz) only passes through checkDepartments, so it must share the same name validation as department creation:
// prototype keys would corrupt handover data as dictionary keys, and newlines would truncate the rolePrompt identity line and break the panel.
	for (const bad of ["__proto__", "constructor", "toString", "a\nb", "a\tb", "x".repeat(25)]) {
		const guard = checkDepartments(team, [{ name: "w1", role: "worker", department: bad }]);
		expect(!guard.ok, `an illegal department name ${JSON.stringify(bad)} must be rejected before joining the roster`).toBeTruthy();
		expect(reasonOf(guard).length, "the rejection reason must not be empty").toBeGreaterThan(0);
	}
	expect(checkDepartments(team, [{ name: "m1", role: "manager", department: " 产品 体验 " }]).ok, "a valid department name (with spaces) should pass after trimming").toBeTruthy();
	expect(checkDepartments(team, [{ name: "m1", role: "manager", department: "部".repeat(24) }]).ok, "24 characters is the valid upper limit").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("departments: persisted across tasks, the legacy general department migrates to boss-direct", () => {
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
			g1: { name: "g1", codename: "Olaf", role: "manager", department: "general", hiredAt: "", sessionFile: "" },
			g2: { name: "g2", codename: "Otis", role: "worker", department: "general", hiredAt: "", sessionFile: "" },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy));
	const team = loadTeam(paths);
	expect(team.departments.length, "loadTeam itself migrates away the fake general department").toBe(0);
	expect(migrateDirect(team), "migrateDirect is idempotent after the load-time migration").toBeFalsy();
	expect(departmentOf(memberOf(team, "g2")), "the legacy member should become boss-direct").toBe("");
	expect(departmentLabel(memberOf(team, "g2")), "the label should say boss direct").toBe("boss 直属");
	expect(upOfLike(team, memberOf(team, "g2")), "direct members report to boss").toBe("boss");
// Departments and affiliations must round-trip (cross-task reuse depends on it).
	const dept = { name: "docs", manager: "g1", members: ["g1"] };
	team.departments.push(dept);
	moveInto(team, dept, memberOf(team, "g1"), "manager");
	saveTeam(paths, team);
	const again = loadTeam(paths);
	expect(again.departments.some((d) => d.name === "docs" && d.manager === "g1"), "the department was not persisted").toBeTruthy();
	expect(memberOf(again, "g1").department, "the membership was not persisted").toBe("docs");
	rmSync(dir, { recursive: true, force: true });
});

it("departments: reserved-direct keywords are rejected for new departments, while existing data with such a department still loads unchanged", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-reserved-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Nel", role: "manager", department: "" }]);
	for (const reserved of ["direct", "直属"]) {
		let threw = "";
		try {
			createDepartment(team, paths, { name: reserved, manager: "m1" });
		} catch (error) {
			threw = (error as Error).message;
		}
		expect(/reserved/i.test(threw), `creating a department named ${reserved} must be rejected as reserved: ${threw}`).toBeTruthy();
		expect(!checkDepartments(team, [{ name: "w1", role: "worker", department: reserved }]).ok, `hiring into a new department named ${reserved} must be rejected`).toBeTruthy();
		expect(!team.departments.some((dept) => dept.name === reserved), `no ${reserved} department may be created`).toBeTruthy();
	}
// Old data may already hold a department with a reserved direct name: loading and migrateDirect must preserve it untouched.
	const legacy = {
		version: 1,
		createdAt: new Date().toISOString(),
		root: dir,
		departments: [
			{ name: "direct", manager: "d1", members: ["d1", "d2"] },
			{ name: "直属", manager: "z1", members: ["z1"] },
		],
		members: {
			d1: { name: "d1", codename: "Dora", role: "manager", department: "direct", hiredAt: "", sessionFile: "" },
			d2: { name: "d2", codename: "Duke", role: "worker", department: "direct", hiredAt: "", sessionFile: "" },
			z1: { name: "z1", codename: "Zed", role: "worker", department: "直属", hiredAt: "", sessionFile: "" },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy));
	const loaded = loadTeam(paths);
	expect(!migrateDirect(loaded), "existing direct-named departments are not legacy migration targets").toBeTruthy();
	expect(loaded.departments.map((dept) => dept.name).sort().join(","), "existing direct/直属 departments must survive loading").toBe("direct,直属");
	expect(departmentOf(memberOf(loaded, "d2")), "members of an existing direct-named department must not be detached to boss-direct").toBe("direct");
	expect(departmentOf(memberOf(loaded, "z1")), "members of an existing 直属 department must not be detached to boss-direct").toBe("直属");
	rmSync(dir, { recursive: true, force: true });
});

it("departments: legacy Chinese global/default aliases also migrate to boss-direct (Chinese compatibility is not lost to the English migration)", () => {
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
			g1: { name: "g1", codename: "Olaf", role: "manager", department: "全局", hiredAt: "", sessionFile: "" },
			g3: { name: "g3", codename: "Owen", role: "worker", department: "默认", hiredAt: "", sessionFile: "" },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy));
	const team = loadTeam(paths);
	expect(team.departments.length, "loadTeam removes the fake \"全局/默认\" departments").toBe(0);
	expect(migrateDirect(team), "migrateDirect is idempotent after the load-time migration").toBeFalsy();
	expect(departmentOf(memberOf(team, "g1")), "the member's department should be cleared to boss-direct").toBe("");
	expect(departmentOf(memberOf(team, "g3")), "a member on \"默认\" should likewise be cleared to boss-direct").toBe("");
	expect(departmentLabel(memberOf(team, "g3")), "the zh default still renders the legacy Chinese literal (downstream panels depend on it)").toBe("boss 直属");
	rmSync(dir, { recursive: true, force: true });
});

it("departments: a manager runs their own department, and the fallback general department no longer exists", () => {
	const team = fixtureTeam();
// Same department: allowed; cross-department: rejected.
	expect(authorize(team, { from: "dm", action: "talk", target: "dw" }).ok, "a manager should be able to assign work to their own people").toBeTruthy();
	expect(!authorize(team, { from: "dm", action: "talk", target: "cw" }).ok, "a manager must not assign work to ordinary members of another department").toBeTruthy();
	for (const action of ["talk", "note"] as const) {
		expect(authorize(team, { from: "dm", action, target: "cm" }).ok, `a manager may use ${action} to reach peer managers`).toBeTruthy();
		expect(!authorize(team, { from: "dm", action, target: "cw" }).ok, `${action} is still limited to ordinary members of the own department`).toBeTruthy();
	}
	expect(!authorize(team, { from: "dm", action: "fire", target: "cm" }).ok, "the boss still owns manager appointments and dismissals").toBeTruthy();
// Level-1 managers and Boss's direct members share the top layer (fractal peers): symmetric talk, the manager may create_task/note, but no power to fire.
	const free = { name: "free", codename: "Free", role: "worker", department: "", hiredAt: "", sessionFile: "" };
	team.members["free"] = free as unknown as Member;
	expect(authorize(team, { from: "dm", action: "talk", target: "free" }).ok, "a level-1 manager should be able to talk to a peer boss-direct member").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "create_task", target: "free" }).ok, "a level-1 manager should be able to dispatch to a peer boss-direct member (2A)").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "note", target: "free" }).ok, "a level-1 manager should be able to leave a note for a peer boss-direct member").toBeTruthy();
	expect(!authorize(team, { from: "dm", action: "fire", target: "free" }).ok, "a level-1 manager has no right to fire a boss-direct member").toBeTruthy();
	expect(!authorize(team, { from: "free", action: "create_task", target: "dm" }).ok, "non-manager boss-direct members have no create_task right (2A)").toBeTruthy();
	expect(!authorize(team, { from: "free", action: "talk", target: "dw" }).ok, "direct members must not contact ordinary department members directly").toBeTruthy();
// The department list and the "direct" roster must be listed separately.
	expect(membersOf(team, "core").length, "core should have 3 members").toBe(3);
	expect(membersOf(team, "").length, "boss-direct should hold only free").toBe(1);
	expect(vacancies(team).length, "both departments have a manager").toBe(0);
	deptAt(team, 0).manager = "";
	expect(vacancies(team).join(","), `docs should be listed as a manager vacancy: ${vacancies(team)}`).toBe("docs");
});

it("departments: vacancies() reports a stale manager pointer when that member lost the role or left the department", () => {
	const team = fixtureTeam();
	const docsManager = memberOf(team, "dm");
	expect(vacancies(team), "both departments have a valid sitting manager").toEqual([]);
	docsManager.role = "worker";
	expect(vacancies(team), "a manager demoted to worker no longer fills the manager post").toEqual(["docs"]);
	docsManager.role = "manager";
	docsManager.department = "core";
	expect(vacancies(team), "a manager moved to another department no longer fills the old department's post").toEqual(["docs"]);
	docsManager.department = "docs";
	expect(vacancies(team), "restoring the valid sitting manager clears the vacancy").toEqual([]);
});

it("departments: a manager cannot fabricate a department by hiring into a new one (privilege escalation)", () => {
	const team = fixtureTeam();
// Hiring into a non-existent department equals building a department + self-escalating, so it must be rejected.
	const denied = authorize(team, { from: "dm", action: "hire", department: "fresh" });
	expect(!denied.ok, "a manager hiring into a new department must be rejected").toBeTruthy();
	expect(/fresh/.test(reasonOf(denied)), `the reason should name the out-of-scope department: ${reasonOf(denied)}`).toBeTruthy();
// boss may hire into a new department (creating departments is boss's call).
	expect(authorize(team, { from: "boss", action: "hire", department: "fresh" }).ok, "boss creating a new department should pass").toBeTruthy();
// Members reporting directly to boss have no department to grant and no management power.
	team.members["free"] = {
		name: "free",
		codename: "Free",
		role: "worker",
		department: "",
		hiredAt: "",
		sessionFile: "",
	} as unknown as Member;
	const freeHire = authorize(team, { from: "free", action: "hire", department: "" });
	expect(!freeHire.ok, "direct members must not hire into a department").toBeTruthy();
});

it("departments: after the manager leaves the department stays vacant, and the old manager is demoted back to worker on appointment", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Nel", role: "manager", department: "docs" },
			{ name: "w1", codename: "Yan", role: "worker", department: "docs" },
			{ name: "m2", codename: "Dee", role: "manager", department: "" },
		]
	);;
	alignDepartments(team);
	fireMembers(team, paths, ["m1"]);
	expect(team.departments.some((d) => d.name === "docs"), "the department should stay after the manager leaves (awaiting appointment or dissolution)").toBeTruthy();
	expect(vacancies(team).join(","), "docs should be listed as a manager vacancy").toBe("docs");
// During the vacancy members' reports still point at boss (never into thin air); handover is handled by handover.
	expect(upOfLike(team, memberOf(team, "w1")), "while the manager seat is vacant reports should fall back to boss").toBe("boss");
	appointManager(team, paths, "docs", "m2");
	expect(findDept(team, "docs").manager, "the appointment should take effect").toBe("m2");
	expect(memberOf(team, "m2").role, "appointment promotes immediately").toBe("manager");
	rmSync(dir, { recursive: true, force: true });
});

it("departments: the member prompt's first line states the department membership or boss-direct identity", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "w1", codename: "Yan", role: "worker", department: "docs", manager: "m1" },
			{ name: "f1", codename: "Free", role: "worker", department: "" },
			{ name: "m1", codename: "Nel", role: "manager", department: "docs" },
		]
	);;
	alignDepartments(team);
	const inDept = rolePrompt(team, memberOf(team, "w1"), paths);
	expect(inDept.startsWith('You are a member of the "docs" department.'), `the first line should state the department: ${inDept.slice(0, 40)}`).toBeTruthy();
	const direct = rolePrompt(team, memberOf(team, "f1"), paths);
	expect(direct.startsWith("You are a member directly reporting to boss."), `the first line should state the direct relationship: ${direct.slice(0, 40)}`).toBeTruthy();
	expect(!/general/.test(direct), "the prompt must no longer mention general").toBeTruthy();
	expect(/direct superior boss/.test(direct), "the direct superior of a direct member should be boss").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("H3: rehiring the same name after a fire creates a newcomer — generation+1 and a fresh session file", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-gen-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const first = must(
		hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "docs" }])[0],
		"the first hire was not recorded on the roster",
	);
	expect(first.generation, `the first hire should be generation 1, got ${first.generation}`).toBe(1);
	const firstSession = first.sessionFile;
	fireMembers(team, paths, ["lin"]);
	const second = must(
		hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "docs" }])[0],
		"the rehire was not recorded on the roster",
	);
	expect(second.generation, `the rehire should be generation 2, got ${second.generation}`).toBe(2);
	expect(second.sessionFile, "a rehire must not reuse the old session file (the newcomer would inherit the old context)").not.toBe(firstSession);
	expect(second.sessionFile.endsWith(join("lin-g2", "session.jsonl")), `generation 2 should use members/lin-g2/session.jsonl, got ${second.sessionFile}`).toBeTruthy();
});

it("roster: after same-name rehire and repeated suspension only one live identity remains", async () => {
	const { dir, paths, team } = freshProject("roster-transitions");
	hireMembers(team, paths, [{ name: "lin", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		expect((await runtime.fire(["lin"])).ok, "suspend the original member first").toBeTruthy();
		const rehire = await hireApproved(runtime, [{ name: "lin" }]);
		let disk = loadTeam(paths);
		expect(rehire.ok && memberOf(disk, "lin")?.generation === 2, "the rehire's generation 2 must actually join the roster").toBeTruthy();
		expect(!disk.recalls?.some((entry) => entry.name === "lin"), "the rehire ends the old identity's recall record").toBeTruthy();
		const session = memberOf(disk, "lin").sessionFile;
		expect((await runtime.fire(["lin"])).ok && (await runtime.recall("lin")).ok, "the newcomer can be suspended and recalled").toBeTruthy();
		const stale = loadTeam(paths);
		expect(memberOf(stale, "lin")?.sessionFile, "a recall should keep the generation-2 session").toBe(session);
		expect((await runtime.fire(["lin"])).ok, "the same person can be suspended again").toBeTruthy();
		saveTeam(paths, stale);
		disk = loadTeam(paths);
		expect(!disk.members.lin && disk.recalls?.length === 1, "an old snapshot write must not resurrect someone suspended again").toBeTruthy();
		const recalls = must(disk.recalls, "the recall record is missing");
		const retired = must(disk.retired, "the retirement counter is missing");
		expect(
			recalls[0]?.member.generation === 2 && must(retired.lin, "lin's retirement counter is missing") >= 2,
			"keep the recall generation and the monotonic rehire counter",
		).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("H3: events of an old generation do not reach the new member's panel state (via the real runtime's onMemberEvent)", async () => {
// This only counts as testing the filter if the events are fed to the handler registered by runtime.start();
// previously the test re-implemented the predicate itself (accept = generation === member.generation),
// so deleting the production code would not go red — a tautology, bounced back once in audit.
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-gen2-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "docs" }]);
	fireMembers(team, paths, ["lin"]);
	const second = must(
		hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "docs" }])[0],
		"the rehire was not recorded on the roster",
	);
	saveTeam(paths, team);
	expect(second.generation, `precondition: the rehire should be generation 2, got ${second.generation}`).toBe(2);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
// In production all events come in through RackPool.onMemberEvent's registry; here they are fed to the same handlers,
// exercising the generation filter in src/workflow/runtime.ts (not a predicate rewritten in the test).
	const deliver = (member: string, event: Record<string, unknown>) => {
		for (const handler of inner(runtime).pool.eventHandlers) handler(member, event);
	};
	deliver("lin", { kind: "text_delta", text: "stale words", generation: 1 });
	const afterStale = runtime.tracker.get("lin");
	expect(!(afterStale?.lastText ?? "").includes("stale words"), `a generation-1 event leaked onto the generation-2 panel: ${afterStale?.lastText ?? "(empty)"}`).toBeTruthy();
	deliver("lin", { kind: "text_delta", text: "fresh words", generation: 2 });
	const afterFresh = runtime.tracker.get("lin");
	expect((afterFresh?.lastText ?? "").includes("fresh words"), `a same-generation event was wrongly dropped: ${afterFresh?.lastText ?? "(empty)"}`).toBeTruthy();
// Legacy protocol frames without a generation are still allowed (compatibility); the new predicate must not swallow them.
	deliver("lin", { kind: "text_delta", text: "frame without generation" });
	expect((runtime.tracker.get("lin")?.lastText ?? "").includes("frame without generation"), "events without a generation field should still be accepted (protocol compatibility)").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("M8: a worker joining a new department does not become its manager, and reports only point there once the manager is seated", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-mgr-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
// Hiring only workers into a department that does not exist yet: the department is created "manager vacant", and workers do not stand in as acting leads
// (the old implementation grabbed the first person through the door as the lead, so its reports went to itself).
// A single-person batch may enter a department that does not exist yet (hire the workers first, boss appoints the manager later).
	expect(!checkDepartments(team, [{ name: "w1", role: "worker", department: "docs" }]).ok, "even a single member opening a new department without a manager must be rejected").toBeTruthy();
// Multi-person batches require a manager.
	const noManager = checkDepartments(team, [
		{ name: "w1", role: "worker", department: "ops" },
		{ name: "w2", role: "worker", department: "ops" },
	]);
	expect(!noManager.ok, "multiple members entering a new department without a manager must be rejected").toBeTruthy();
// Drop people in directly, bypassing pose (simulating legacy data), then appoint the manager: the manager must be chosen by boss.
	applyHire(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "" }], hireMembers);
	expect(upOfLike(team, memberOf(team, "w1")), "a boss-direct member should report straight to boss").toBe("boss");
	const withManager = checkDepartments(team, [
		{ name: "w2", role: "worker", department: "docs" },
		{ name: "m1", role: "manager", department: "docs" },
	]);
	expect(withManager.ok, `a same-batch manager should be accepted: ${reasonOf(withManager) ?? ""}`).toBeTruthy();
	applyHire(
		team,
		paths,
		[
			{ name: "w2", codename: "Bea", role: "worker", department: "docs" },
			{ name: "m1", codename: "Nel", role: "manager", department: "docs" },
		],
		hireMembers,
	);
	const dept = findDept(team, "docs");
	expect(dept.manager, `the manager should be m1, got ${dept.manager}`).toBe("m1");
	expect(dept.members.includes("w2"), "w2 should be in the index").toBeTruthy();
	expect(upOfLike(team, memberOf(team, "w2")), "w2's report target should point at m1").toBe("m1");
});

it("multi-level department tree: parent persistence, maxDepartmentDepth validation, direct/ancestor-chain/sibling-manager views and the upOf reporting chain", async () => {
	const deptMod = __load0;
	const { dissolveDepartment } = __load1;
	const { pickConfig } = __load2;
	const { upOf } = __load3;
	const { DEFAULT_CONFIG } = __load4;

	expect(DEFAULT_CONFIG.maxDepartmentDepth, `the default max department depth should be 2 (3 management levels including boss), got ${DEFAULT_CONFIG.maxDepartmentDepth}`).toBe(2);
	expect(pickConfig({ maxDepartmentDepth: 3 }, "cfg.json").maxDepartmentDepth, "the config should allow overriding maxDepartmentDepth").toBe(3);
	expect(pickConfig({ maxDepartmentDepth: 0 }, "cfg.json").maxDepartmentDepth, "an illegal maxDepartmentDepth should fall back to the default").toBe(2);

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-tree-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "Dash", role: "worker", department: "" },
			{ name: "l1a", codename: "Ming", role: "worker", department: "" },
			{ name: "l1b", codename: "Ning", role: "worker", department: "" },
			{ name: "l2a1", codename: "Chen", role: "worker", department: "" },
			{ name: "l2a2", codename: "Xi", role: "worker", department: "" },
			{ name: "l2b1", codename: "Gu", role: "worker", department: "" },
			{ name: "w_leaf", codename: "Yan", role: "worker", department: "" },
			{ name: "w_l1", codename: "Lu", role: "worker", department: "" },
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
		expect(depthErr.includes("department nesting exceeds the limit"), `exceeding the default depth of 2 must be blocked: ${depthErr}`).toBeTruthy();

		saveTeam(paths, team);
		const reloaded = loadTeam(paths);
		expect(deptMod.parentOf(reloaded, "cache"), "after persistence the level-2 department's parent should be kept").toBe("eng");
		expect(deptMod.departmentDepth(reloaded, "eng") === 1 && deptMod.departmentDepth(reloaded, "cache") === 2, "the depths should be 1 and 2").toBeTruthy();

// 1) Superior relations
		const bossDirect = deptMod.directReportsOf(reloaded, "boss").map((m) => m.name);
		expect(bossDirect.join(","), `boss-direct should be level-1 managers plus direct staff: ${bossDirect.join(",")}`).toBe("l1a,l1b,direct1");
		const engDirect = deptMod.directReportsOf(reloaded, "l1a").map((m) => m.name);
		expect(engDirect.join(","), `a level-1 manager's direct reports should be level-2 managers plus own staff: ${engDirect.join(",")}`).toBe("l2a1,l2a2,w_l1");
		const cacheDirect = deptMod.directReportsOf(reloaded, "l2a1").map((m) => m.name);
		expect(cacheDirect.join(","), `a level-2 manager's direct reports should be the own sub-department's staff: ${cacheDirect.join(",")}`).toBe("w_leaf");

// 2) Ancestor reporting chain and upOf
		expect(upOf(reloaded, memberOf(reloaded, "w_leaf")), "a bottom-level worker's upOf should point at the level-2 manager").toBe("l2a1");
		expect(upOf(reloaded, memberOf(reloaded, "l2a1")), "a level-2 manager's upOf should point at the level-1 manager and must not skip to boss").toBe("l1a");
		expect(upOf(reloaded, memberOf(reloaded, "l1a")), "a level-1 manager's upOf should point at boss").toBe("boss");
		const leafChain = deptMod.ancestorManagersOf(reloaded, memberOf(reloaded, "w_leaf")).map((x) => `${x.department}:${x.manager?.name}`);
		expect(leafChain.join("->"), `the bottom worker's chain of line superiors should be cache:l2a1->eng:l1a: ${leafChain.join("->")}`).toBe("cache:l2a1->eng:l1a");

// 3) Isolation between sibling managers sharing a parent
		expect(deptMod.siblingManagersOf(reloaded, memberOf(reloaded, "l1a")).map((m) => m.name).join(","), "sibling managers of a level-1 manager are the other level-1 managers").toBe("l1b");
		expect(deptMod.siblingManagersOf(reloaded, memberOf(reloaded, "l2a1")).map((m) => m.name).join(","), "sibling managers of a level-2 manager are only level-2 managers under the same parent (never l2b1 under qa)").toBe("l2a2");
		expect(deptMod.siblingManagersOf(reloaded, memberOf(reloaded, "l2b1")).length, "the only level-2 manager under qa has no sibling manager").toBe(0);

// 4) Pre-order traversal + dissolving a parent auto-mounts its sub-departments + cycle-detection cleanup
		const order = deptMod.departmentTreeOrder(reloaded).map((item) => `${item.depth}:${item.dept.name}`);
		expect(order.join(","), `the tree preorder should be stable: ${order.join(",")}`).toBe("1:eng,2:cache,2:runtime,1:qa,2:e2e");
		dissolveDepartment(reloaded, "eng");
		expect(deptMod.parentOf(reloaded, "cache"), "after the parent department dissolves the child should be re-attached to avoid a dangling parent").toBe(undefined);

// 5) Cycle-detection tolerance
		findDept(reloaded, "cache").parent = "runtime";
		findDept(reloaded, "runtime").parent = "cache";
		alignDepartments(reloaded);
		expect(deptMod.departmentDepth(reloaded, "cache"), "a cyclic parent must be broken in alignDepartments").toBe(1);

// 6) Moving back to a direct report to boss
		deptMod.moveMemberToDirect(reloaded, memberOf(reloaded, "l2b1"));
		expect(memberOf(reloaded, "l2b1").department === "" && memberOf(reloaded, "l2b1").role === "worker", "moving back to boss-direct should clear the department and demote the former manager to worker").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("multi-level permissions and report routing: managers hard-block cross-level and cross-branch, level-2 managers report to level-1 (vacancies go to the parent handover book), worktree limited to two levels", async () => {
	const deptMod = __load0;
	const { isSuperiorOf } = __load5;
	const { readHandover } = __load6;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-authz-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1a", codename: "Ming", role: "worker", department: "" },
			{ name: "l1b", codename: "Ning", role: "worker", department: "" },
			{ name: "l2a1", codename: "Chen", role: "worker", department: "" },
			{ name: "l2a2", codename: "Xi", role: "worker", department: "" },
			{ name: "l2b1", codename: "Gu", role: "worker", department: "" },
			{ name: "w_leaf", codename: "Yan", role: "worker", department: "" },
		]);
		deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, memberOf(team, "w_leaf"));
		saveTeam(paths, team);

// 1) Superior resolution follows the ancestor chain
		expect(isSuperiorOf(team, "l1a", memberOf(team, "l2a1")), "a level-1 manager should be superior to a level-2 manager").toBeTruthy();
		expect(isSuperiorOf(team, "l1a", memberOf(team, "w_leaf")), "a level-1 manager should be superior to staff one level below").toBeTruthy();
		expect(!isSuperiorOf(team, "l1b", memberOf(team, "w_leaf")), "a level-1 manager of another department is not a superior").toBeTruthy();

// 2) Level-1 manager rights: may dispatch its direct level-2 managers and sibling level-1 managers; hard-blocks cross-level dispatch to grandchild employees and cross-branch access to other departments' level-2 managers
		expect(authorize(team, { from: "l1a", action: "create_task", target: "l2a1" }).ok, "a level-1 manager may dispatch to a direct level-2 manager").toBeTruthy();
		expect(authorize(team, { from: "l1a", action: "create_task", target: "l1b" }).ok, "a level-1 manager may dispatch to a sibling level-1 manager").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "create_task", target: "w_leaf" }).ok, "a level-1 manager must not dispatch across levels to bottom staff").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "talk", target: "w_leaf" }).ok, "a level-1 manager must not talk across levels to bottom staff").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "create_task", target: "l2b1" }).ok, "a level-1 manager must not dispatch across branches to another department's level-2 manager").toBeTruthy();

// 3) Level-2 manager rights: may talk to the level-1 manager, its own employees, and sibling level-2 managers under the same parent; hard-blocks talking to boss directly and to other departments' level-2 managers
		expect(authorize(team, { from: "l2a1", action: "talk", target: "l1a" }).ok, "a level-2 manager may talk to their direct level-1 manager").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "create_task", target: "w_leaf" }).ok, "a level-2 manager may dispatch to own sub-department staff").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "create_task", target: "l2a2" }).ok, "a level-2 manager may collaborate with a sibling level-2 manager").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "talk", target: "boss" }).ok, "a level-2 manager must not talk to boss across levels").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "talk", target: "l2b1" }).ok, "level-2 managers of different departments are isolated from each other").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "create_task", target: "l1a" }).ok, "a level-2 manager must not dispatch upward to a level-1 manager").toBeTruthy();

// 4) worktree rights cover its own department + direct sub-departments (two levels); cross-branch denied
		expect(authorize(team, { from: "l1a", action: "worktree", department: "eng" }).ok, "a level-1 manager may operate the own department worktree").toBeTruthy();
		expect(authorize(team, { from: "l1a", action: "worktree", department: "cache" }).ok, "a level-1 manager may operate a direct level-2 sub-department worktree").toBeTruthy();
		expect(!authorize(team, { from: "l1a", action: "worktree", department: "e2e" }).ok, "a level-1 manager must not operate another department's sub-department worktree").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "worktree", department: "eng" }).ok, "a level-2 manager must not operate the parent department worktree").toBeTruthy();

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
				handler("l2a1", { kind: "report", generation: 1, text: "cache team finished the load test" });
			}
			await new Promise((r) => setTimeout(r, 20));
			expect(bossMsgs.length, `a level-2 manager's regular report must not jump to boss: ${JSON.stringify(bossMsgs)}`).toBe(0);
			expect(inserts.some((item) => item.name === "l1a" && item.text.includes("cache team finished the load test")), `a level-2 manager's report should be delivered to level-1 manager l1a: ${JSON.stringify(inserts)}`).toBeTruthy();

// Level-1 manager temporarily away leaving eng vacant: further reports from the level-2 manager must go into eng's handover book
			await runtime.fire(["l1a"]);
			inserts.length = 0;
			bossMsgs.length = 0;
			for (const handler of inner(runtime).pool.eventHandlers) {
				handler("l2a1", { kind: "report", generation: 1, text: "vacancy summary" });
			}
			await new Promise((r) => setTimeout(r, 20));
			expect(bossMsgs.some((t) => t.includes('Message saved to "eng"')), `while the parent seat is vacant the report should land in the eng handover book and notify boss to appoint: ${JSON.stringify(bossMsgs)}`).toBeTruthy();
			const handoverItems = readHandover(paths, "eng");
			expect(handoverItems.some((item) => item.text.includes("vacancy summary")), `while the parent seat is vacant the report should land in the parent department eng handover book: ${JSON.stringify(handoverItems)}`).toBeTruthy();
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("two-level visibility and reporting chain: boss and every manager see only two levels down, bottom staff see the full line of superiors while other departments stay hidden, get_task is trimmed in sync", async () => {
	const deptMod = __load0;
	const { bossVisibleMembers, buildMemberState, buildStewardState } = __load7;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-vis-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "Dash", role: "worker", department: "" },
			{ name: "l1a", codename: "Ming", role: "worker", department: "" },
			{ name: "l1b", codename: "Ning", role: "worker", department: "" },
			{ name: "l2a1", codename: "Chen", role: "worker", department: "" },
			{ name: "l2a2", codename: "Xi", role: "worker", department: "" },
			{ name: "l2b1", codename: "Gu", role: "worker", department: "" },
			{ name: "w_l1", codename: "Lu", role: "worker", department: "" },
			{ name: "w_leaf1", codename: "Yan", role: "worker", department: "" },
			{ name: "w_leaf2", codename: "He", role: "worker", department: "" },
			{ name: "w_qa_leaf", codename: "Shen", role: "worker", department: "" },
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
		expect(bossVis.join(","), `boss's visible list should hold only two levels (no level-3 bottom staff): ${bossVis.join(",")}`).toBe("direct1,l1a,l1b,l2a1,l2a2,l2b1,w_l1");
		const bossState = buildStewardState({ team, statuses: [], task: "multi-level department acceptance" });
		const bossStateText = must(must(bossState, "state block missing").state, "state block missing");
		expect(bossStateText.includes("Direct reports (assign first): Dash(worker)") &&
				bossStateText.includes("Departments (assign first): Ming(manager)/eng · Ning(manager)/qa"), `boss [TEAM] should split boss-direct and level-1 departments by fractal: \n${bossStateText}`).toBeTruthy();
		expect(bossStateText.includes("eng reports (coordinated by Ming): worker×1 · sub-departments: cache, runtime") &&
				!bossStateText.includes("Xi") &&
				!bossStateText.includes("Chen"), `with a sitting manager, boss [TEAM] should collapse level 2 into role headcount and sub-department overview and not expose level-2 codenames: \n${bossStateText}`).toBeTruthy();
		expect(!bossStateText.includes("Yan") && !bossStateText.includes("He") && !bossStateText.includes("Shen"), `boss [TEAM] must not expose level-3 bottom staff: \n${bossStateText}`).toBeTruthy();

// 1b) Boss's direct member (Xiaozhi): superior boss + peers direct-to-Boss + peer level-1 departments; cannot see any in-department employee
		const directState = buildMemberState({ member: memberOf(team, "direct1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(directState.includes("Manager: boss") &&
				directState.includes("Peers · direct reports of Boss: Dash(worker,you)") &&
				directState.includes("Peers · level-1 departments: Ming(manager)/eng · Ning(manager)/qa"), `boss-direct members should see boss, peer direct reports and level-1 managers: \n${directState}`).toBeTruthy();
		expect(!directState.includes("Lu") && !directState.includes("Chen") && !directState.includes("Yan"), `boss-direct members must not see any department's subordinates: \n${directState}`).toBeTruthy();

// 2) Level-1 manager (Lin Zhou/eng): superior boss + peers direct-to-Boss (Xiaozhi) + peer level-1 dept (Zhou Ning/qa) + subordinates eng-direct (Xiaolu) + sub-departments (Chen Yu/cache, Tang Xi/runtime) + folded sub-dept staffing; cannot see qa's subordinates (Gu Qing, Shen Yan)
		const l1State = buildMemberState({ member: memberOf(team, "l1a"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(l1State.includes("Manager: boss") &&
				l1State.includes("Peers · direct reports of Boss: Dash(worker)") &&
				l1State.includes("Peers · level-1 departments: Ning(manager)/qa") &&
				l1State.includes("Reports · eng direct (assign first): Lu(worker)") &&
				l1State.includes("Reports · eng sub-departments (assign first): Chen(manager)/cache · Xi(manager)/runtime"), `a level-1 manager should see superiors/peers/subordinates in three fractal coordinates: \n${l1State}`).toBeTruthy();
		expect(l1State.includes("cache reports (coordinated by Chen): worker×2") && !l1State.includes("Yan") && !l1State.includes("He"), `while a level-2 manager is seated, a level-1 manager should see role headcount only, not individual codenames: \n${l1State}`).toBeTruthy();
		expect(!l1State.includes("Gu") && !l1State.includes("Shen"), `a level-1 manager must not see other departments' sub-departments or staff: \n${l1State}`).toBeTruthy();

// 2b) Direct employee of a level-1 dept (Xiaolu/eng): superior Lin Zhou/eng -> boss + peers eng-direct (itself) + peer sub-departments (Chen Yu/cache, Tang Xi/runtime); cannot see Xiaozhi/Zhou Ning/Gu Qing/Ayan
		const l1StaffState = buildMemberState({ member: memberOf(team, "w_l1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(l1StaffState.includes("Manager: Ming(manager)/eng → boss") &&
				l1StaffState.includes("Peers · direct reports of eng: Lu(worker,you)") &&
				l1StaffState.includes("Peers · sub-departments of eng: Chen(manager)/cache · Xi(manager)/runtime"), `level-1 department direct staff should see the manager, same-department peers and the department's level-2 managers: \n${l1StaffState}`).toBeTruthy();
		expect(!l1StaffState.includes("Dash") && !l1StaffState.includes("Ning") && !l1StaffState.includes("Gu") && !l1StaffState.includes("Yan"), `level-1 department staff must not see cross-branch, boss-direct or level-2 sub-department staff: \n${l1StaffState}`).toBeTruthy();

// 3) Level-2 manager (Chen Yu/cache): superior Lin Zhou/eng -> boss + peers eng-direct (Xiaolu) + peer sub-departments (Tang Xi/runtime) + subordinates cache-direct (Ayan, He Ming); cannot see Zhou Ning/Gu Qing/Shen Yan/Xiaozhi
		const l2State = buildMemberState({ member: memberOf(team, "l2a1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(l2State.includes("Manager: Ming(manager)/eng → boss") &&
				l2State.includes("Peers · direct reports of eng: Lu(worker)") &&
				l2State.includes("Peers · sub-departments of eng: Xi(manager)/runtime") &&
				l2State.includes("Reports · cache direct: Yan(worker) · He(worker)"), `a level-2 manager should see superiors/parent-department peers/sibling managers/own team in three fractal coordinates: \n${l2State}`).toBeTruthy();
		expect(!l2State.includes("Gu") && !l2State.includes("Ning") && !l2State.includes("Shen") && !l2State.includes("Dash"), `a level-2 manager must not see cross-branch or boss-direct members: \n${l2State}`).toBeTruthy();

// 4) Bottom employee (Ayan/cache): superior Chen Yu/cache -> Lin Zhou/eng -> boss + peers cache-direct (Ayan, He Ming); cannot see Tang Xi/Zhou Ning/Gu Qing/Xiaolu/Xiaozhi
		const leafState = buildMemberState({ member: memberOf(team, "w_leaf1"), team, statuses: [], tasks: [], bossState: "idle" }).state;
		expect(leafState.includes("Manager: Chen(manager)/cache → Ming(manager)/eng → boss"), `bottom staff should see the full line of superiors: \n${leafState}`).toBeTruthy();
		expect(leafState.includes("Peers · direct reports of cache: Yan(worker,you) · He(worker)"), `bottom staff should see same-department peers: \n${leafState}`).toBeTruthy();
		expect(!leafState.includes("Xi") && !leafState.includes("Ning") && !leafState.includes("Gu") && !leafState.includes("Lu") && !leafState.includes("Dash"), `bottom staff must not see other departments or non-line members: \n${leafState}`).toBeTruthy();

// 4b) Fractal permission-matrix check (symmetric talk + manager create_task/note to peer direct employees + cross-branch block carrying an affiliation hint)
		expect(authorize(team, { from: "l1b", action: "talk", target: "direct1" }).ok, "a level-1 manager (Ning/qa) may talk to a peer boss-direct member (Dash)").toBeTruthy();
		expect(authorize(team, { from: "l1b", action: "create_task", target: "direct1" }).ok, "a level-1 manager may dispatch to a peer boss-direct member").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "talk", target: "w_l1" }).ok, "a level-2 manager (Chen/cache) may talk to level-1 direct staff of eng (Lu)").toBeTruthy();
		expect(authorize(team, { from: "l2a1", action: "create_task", target: "w_l1" }).ok, "a level-2 manager may dispatch to level-1 direct staff of eng").toBeTruthy();
		expect(authorize(team, { from: "w_l1", action: "talk", target: "l2a1" }).ok, "level-1 direct staff (Lu) may symmetrically talk to the own department's level-2 manager (Chen)").toBeTruthy();
		expect(!authorize(team, { from: "w_l1", action: "create_task", target: "l2a1" }).ok, "non-manager direct staff have no create_task right").toBeTruthy();
		const crossDenied = authorize(team, { from: "w_leaf1", action: "talk", target: "direct1" });
		expect(!crossDenied.ok && reasonOf(crossDenied).includes("Boss direct report"), `cross-branch blocking should name the target's real affiliation: ${reasonOf(crossDenied)}`).toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "talk", target: "direct1" }).ok, "a level-2 manager must not contact boss-direct members across levels").toBeTruthy();
		expect(!authorize(team, { from: "l2a1", action: "create_task", target: "direct1" }).ok, "a level-2 manager must not dispatch to boss-direct members across levels").toBeTruthy();

// 5) get_task() overview is trimmed to two levels for boss too; an explicit taskId still reaches bottom tasks
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		inner(rt).pool.runTask = async () => new Promise(() => {});
		inner(rt).pool.setContext = async () => {};
		inner(rt).pool.insert = async () => "";
		try {
			const leafTask = await rt.createTask("w_leaf1", "bottom-level subtask", "l2a1");
			const overview = rt.getTaskText();
			expect(!overview.includes("Yan") && !overview.includes(leafTask.taskId), `boss get_task() overview should hide level-3 bottom-staff tasks: \n${overview}`).toBeTruthy();
			const explicit = rt.getTaskText({ taskId: leafTask.taskId });
			expect(explicit.includes(leafTask.taskId) && explicit.includes("bottom-level subtask"), `boss querying by taskId can still fall back to a bottom-level task: \n${explicit}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept tool and organization changes: boss and managers create departments/move people/swap leads silently, auto-rebind and respect level boundaries", async () => {
	const { ROLE_TOOLS } = __load8;
	const { createDeptTool } = __load9;
	const { createMemberTools } = __load10;
	expect(ROLE_TOOLS.manager.includes("dept"), "manager should own the dept tool").toBeTruthy();
	for (const role of ["worker", "reviewer"]) {
		expect(!((ROLE_TOOLS as Record<string, readonly string[]>)[role] ?? []).includes("dept"), `${role} should not own the dept tool`).toBeTruthy();
	}

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-dept-tool-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Ming", role: "worker", department: "" },
			{ name: "w1", codename: "Yan", role: "worker", department: "" },
			{ name: "w2", codename: "He", role: "worker", department: "" },
			{ name: "w3", codename: "Shen", role: "worker", department: "" },
			{ name: "w4", codename: "Gu", role: "worker", department: "" },
			{ name: "other", codename: "Ning", role: "worker", department: "" },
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
			expect(!c1.isError, `boss department creation should succeed: ${textOf(c1)}`).toBeTruthy();
			const afterC1 = loadTeam(paths);
			expect(memberOf(afterC1, "m1").role === "manager" && memberOf(afterC1, "m1").department === "eng", "m1 should be promoted to eng manager").toBeTruthy();
			expect(["w1", "w2", "w3"].every((n) => memberOf(afterC1, n).department === "eng"), "w1/w2/w3 should join eng").toBeTruthy();
			expect(rebound.includes("m1") && rebound.includes("w1") && rebound.includes("w2") && rebound.includes("w3"), `every affected member should be rebound: ${rebound}`).toBeTruthy();
			expect(said.length === 4 && said.every((s) => s.opts?.spawn === false && s.text.includes("Org change notice") && s.text.includes("chain")), `affected members should receive a silent org change notice: ${JSON.stringify(said)}`).toBeTruthy();
			expect(inserted.length, `organization changes must not trigger pool.insert and wake the model: ${inserted.length}`).toBe(0);
			expect(contexts.get("w1")?.state?.includes("dept=eng") && contexts.get("w1")?.state?.includes("Ming(manager)"), `w1's injected block should refresh its department and superior immediately: ${contexts.get("w1")?.state}`).toBeTruthy();

// 2) Moving a running member to a department goes through deferred rebinding: it neither blocks nor drops the notification
			rebound.length = 0;
			dirtyMarked.length = 0;
			said.length = 0;
			rt.tracker.begin("w4", "t-run");
			const mv1 = await runTool(bossDeptTool, "t2", { action: "move", department: "eng", members: ["w4"] }, undefined, undefined, {});
			expect(!mv1.isError, `boss moving a running member should succeed: ${textOf(mv1)}`).toBeTruthy();
			expect(dirtyMarked.includes("w4") && !rebound.includes("w4"), `running members should be marked for deferred rebinding instead of blocking rebind: dirty=${dirtyMarked} rebound=${rebound}`).toBeTruthy();
			expect(said.some((s) => s.name === "w4" && s.text.includes("eng")), "running members should still receive a silent notice").toBeTruthy();
			rt.tracker.finish("w4");

// 3) The member-side dept tool emits events -> the level-1 manager creates a level-2 sub-department under eng, moves people and swaps the manager
			const emitted: LoggedEvent[] = [];
			const [memberDeptTool] = createMemberTools(["dept"], 1, "manager", "eng", (ev) => { emitted.push(ev); return true; }, () => {});
			const subCall = await runTool(memberDeptTool, "m-1", { action: "create", name: "cache", manager: "w1", members: ["w2"] });
			expect(subCall.details?.status === "submitted" && emitted.length === 1 && emitted[0]?.kind === "dept", "the member dept tool should emit a dept event").toBeTruthy();

			const replies: string[] = [];
			inner(rt).delivery.replyToManager = async (_actor, text) => { replies.push(text); };
			said.length = 0;
			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, emitted[0]);
			const afterSub = loadTeam(paths);
			expect(afterSub.departments.find((d) => d.name === "cache")?.parent, "the cache department created by m1 should belong to eng").toBe("eng");
			expect(memberOf(afterSub, "w1").role === "manager" && memberOf(afterSub, "w1").department === "cache", "w1 should be promoted to cache manager").toBeTruthy();
			expect(memberOf(afterSub, "w2").department, "w2 should be moved into cache").toBe("cache");
			expect(said.some((s) => s.name === "w2" && s.text.includes("Yan(w1)/cache → Ming(m1)/eng → boss")), `w2's notice should carry the full three-level reporting chain: ${JSON.stringify(said)}`).toBeTruthy();

// 4) The level-1 manager may move non-manager members between its own dept and direct sub-departments, and may replace a direct sub-department's manager
			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-mv", generation: 1, action: "move", department: "cache", members: ["w3"],
			});
			expect(memberOf(loadTeam(paths), "w3").department, "m1 should be able to move own direct report w3 into cache").toBe("cache");

			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-lead", generation: 1, action: "lead", department: "cache", manager: "w2",
			});
			const afterLead = loadTeam(paths);
			expect(afterLead.departments.find((d) => d.name === "cache")?.manager === "w2" && memberOf(afterLead, "w1").role === "worker", "m1 should be able to swap the lead of direct sub-department cache").toBeTruthy();

// 5) Boundary blocks: a level-2 manager creating a level-3 sub-department is blocked by the depth cap; a level-1 manager moving outside members or moving back to a direct post is blocked; ordinary employees are blocked
			replies.length = 0;
			await inner(rt).delivery.handleMemberDept({ name: "w2", generation: 1 }, {
				kind: "dept", requestId: "r-deep", generation: 1, action: "create", name: "l3", manager: "w3",
			});
			expect(replies.at(-1)?.includes("nesting exceeds the limit"), `a level-2 manager creating another sub-department should be blocked by maxDepartmentDepth: ${replies.at(-1)}`).toBeTruthy();

			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-out", generation: 1, action: "move", department: "eng", members: ["other"],
			});
			expect(replies.at(-1)?.includes("is not under") && memberOf(loadTeam(paths), "other").department === "", `a level-1 manager must not move a member of another department across branches: ${replies.at(-1)}`).toBeTruthy();

			await inner(rt).delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-direct", generation: 1, action: "move", department: "direct", members: ["w4"],
			});
			expect(replies.at(-1)?.includes("only boss") && memberOf(loadTeam(paths), "w4").department === "eng", `a manager must not move a member back to boss-direct: ${replies.at(-1)}`).toBeTruthy();

			await inner(rt).delivery.handleMemberDept({ name: "w3", generation: 1 }, {
				kind: "dept", requestId: "r-worker", generation: 1, action: "create", name: "bad", manager: "w1",
			});
			expect(replies.at(-1)?.includes("department manager"), `ordinary workers must not call dept: ${replies.at(-1)}`).toBeTruthy();

// 6) boss may move members back to a direct report to boss
			const back = await runTool(bossDeptTool, "t3", { action: "move", department: "", members: ["w4"] }, undefined, undefined, {});
			expect(!back.isError && memberOf(loadTeam(paths), "w4").department === "", `boss should be able to move a member back to boss-direct: ${textOf(back)}`).toBeTruthy();

			// The tool description now advertises "direct" (the legacy Chinese alias is still accepted), so both spellings must really move back to direct.
			const backWord = await runTool(bossDeptTool, "t3-direct", { action: "move", department: "direct", members: ["w3"] }, undefined, undefined, {});
			expect(!backWord.isError && memberOf(loadTeam(paths), "w3").department === "", `boss using "direct" should move a member back to boss-direct: ${textOf(backWord)}`).toBeTruthy();
			const backAlias = await runTool(bossDeptTool, "t3-alias", { action: "move", department: "直属", members: ["w2"] }, undefined, undefined, {});
			expect(!backAlias.isError && memberOf(loadTeam(paths), "w2").department === "", `the legacy Chinese alias "直属" must keep being accepted (compatibility is not removed): ${textOf(backAlias)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("hire span reminder: at 7 direct reports it suggests building a department/sub-department, and does not misfire at the depth limit", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-hire-hint-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d1", codename: "Al", role: "worker", department: "" },
			{ name: "d2", codename: "Bo", role: "worker", department: "" },
			{ name: "d3", codename: "Cy", role: "worker", department: "" },
			{ name: "d4", codename: "Di", role: "worker", department: "" },
			{ name: "d5", codename: "Ed", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		rt.updateConfig({ directSpanRemindThreshold: 7 });
		inner(rt).pool.rebindRole = async () => true;
		inner(rt).pool.say = async () => true;
		inner(rt).pool.setContext = async () => {};
		try {
// 6th person: below the 7-person threshold, no reminder is triggered
			const h6 = await rt.hire([{ name: "d6", codename: "Fi", role: "worker", department: "" }]);
			expect(h6.ok && countOf(msgOf(h6), "[org suggestion]") === 0 && countOf(msgOf(h6), "[org span warning]") === 0, `6 direct reports must not trigger the span reminder: ${msgOf(h6)}`).toBeTruthy();
// 7th person: the 7-person threshold is reached, triggering boss's department-building suggestion
			const h7 = await rt.hire([{ name: "d7", codename: "Gi", role: "worker", department: "" }]);
			expect(h7.ok && countOf(msgOf(h7), "[org suggestion]") === 1 && countOf(msgOf(h7), "[org span warning]") === 0 && msgOf(h7).includes("dept"), `7 direct reports should produce exactly one suggestion to build departments via dept: ${msgOf(h7)}`).toBeTruthy();

// Create level-1 dept eng; the L1 manager grows to 7 direct members -> the sub-department suggestion fires
			await rt.createDepartment("eng", "d1", { members: ["d2", "d3", "d4", "d5", "d6", "d7"] });
			const l1Hire = await rt.hire(
				[{ name: "e1", codename: "Hi", role: "worker", department: "eng" }],
				{ name: "d1", generation: 1, department: "eng" },
			);
			expect(l1Hire.ok && msgOf(l1Hire).includes("[org suggestion]") && msgOf(l1Hire).includes("sub-department"), `a level-1 manager reaching 7 direct reports should be advised to split sub-departments: ${msgOf(l1Hire)}`).toBeTruthy();

// Create level-2 dept cache; the L2 manager reaches 7 (already at maxDepartmentDepth=2) and no sub-department split is wrongly suggested
			await rt.createDepartment("cache", "d2", { parent: "eng" });
			const l2Hire = await rt.hire(
				[
					{ name: "c1", codename: "Ik", role: "worker", department: "cache" },
					{ name: "c2", codename: "Jo", role: "worker", department: "cache" },
					{ name: "c3", codename: "Ka", role: "worker", department: "cache" },
					{ name: "c4", codename: "Lo", role: "worker", department: "cache" },
					{ name: "c5", codename: "Mo", role: "worker", department: "cache" },
					{ name: "c6", codename: "Ni", role: "worker", department: "cache" },
					{ name: "c7", codename: "Oz", role: "worker", department: "cache" },
				],
				{ name: "d2", generation: 1, department: "cache" },
			);
			expect(rt.memberContextOf("d2")?.state).not.toContain("Before dispatch");
			expect(l2Hire.ok && countOf(msgOf(l2Hire), "[org suggestion]") === 0 && countOf(msgOf(l2Hire), "[org span warning]") === 0, `a level-2 manager already at the maximum department depth must not be advised to build sub-departments: ${msgOf(l2Hire)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("hire beyond 6 direct reports: as [from steward] the system delivers split-department reminders to boss and to managers below the depth limit", async () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-hire-span-prompt-")));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d1", codename: "Al", role: "worker", department: "" },
			{ name: "d2", codename: "Bo", role: "worker", department: "" },
			{ name: "d3", codename: "Cy", role: "worker", department: "" },
			{ name: "d4", codename: "Di", role: "worker", department: "" },
			{ name: "d5", codename: "Ed", role: "worker", department: "" },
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
		rt.updateConfig({ directSpanRemindThreshold: 7 });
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
			const h6 = await rt.hire([{ name: "d6", codename: "Fi", role: "worker", department: "" }]);
			expect(h6.ok && bossDeliveries.length === 0 && inner(rt).steerBatcher.count("boss") === 0, `6 direct reports do not exceed 6, so no system split reminder should be injected: ${JSON.stringify(bossDeliveries)}`).toBeTruthy();

// 2) 7th direct report (>6): while boss is running it enters steerBatcher, and turn_end flushes it as a [from steward] steer prompt.
			const h7 = await rt.hire([{ name: "d7", codename: "Gi", role: "worker", department: "" }]);
			expect(h7.ok && inner(rt).steerBatcher.count("boss") === 1, `7 direct reports should enter boss's steerBatcher for injection at turn_end: count=${inner(rt).steerBatcher.count("boss")}`).toBeTruthy();
			expect(rt.flushSteers("boss"), "turn_end should flush the over-6-direct-reports system reminder").toBe(true);
			expect(bossDeliveries.length === 1 &&
				bossDeliveries[0]?.delivery === "steer" &&
				bossDeliveries[0]?.text.startsWith("[from steward]\n") &&
				bossDeliveries[0]?.text.includes("more than 6 member(s)") &&
				bossDeliveries[0]?.text.includes("Before dispatch") &&
				bossDeliveries[0]?.text.includes("by function") &&
				bossDeliveries[0]?.text.includes("Gi(d7, worker)"), `the boss system reminder content or delivery mode does not match: ${JSON.stringify(bossDeliveries[0])}`).toBeTruthy();

// 3) Explicit notifyDirectSpan: false (simulating a manual /steward hire CLI) triggers no automatic system wake.
			bossDeliveries.length = 0;
			rt.setBossState("idle");
			const h8Silent = await rt.hire(
				[{ name: "d8", codename: "Hu", role: "worker", department: "" }],
				undefined,
				{ notifyDirectSpan: false },
			);
			expect(h8Silent.ok && bossDeliveries.length === 0 && !inner(rt).steerBatcher.has("boss"), `notifyDirectSpan=false should not proactively deliver a system reminder: ${JSON.stringify(bossDeliveries)}`).toBeTruthy();

// 4) Level-1 manager eng has more than 6 direct reports (7) -> a [from steward] steer is delivered to the manager itself to suggest splitting sub-departments.
			await rt.createDepartment("eng", "d1", { members: ["d2", "d3", "d4", "d5", "d6", "d7"] });
			memberInserts.length = 0;
			const l1Hire = await rt.hire(
				[{ name: "e1", codename: "Hi", role: "worker", department: "eng" }],
				{ name: "d1", generation: 1, department: "eng" },
			);
			expect(l1Hire.ok, `a level-1 manager expanding should succeed: ${msgOf(l1Hire)}`).toBeTruthy();
			const l1Prompt = memberInserts.find((m) => m.target === "d1" && m.text.startsWith("[from steward]\n"));
			expect(rt.memberContextOf("d1")?.state).toContain("Before dispatch");
			expect(rt.stewardState()?.state).not.toContain("Before dispatch");
			expect(l1Prompt &&
				l1Prompt.streaming === "steer" &&
				l1Prompt.text.includes("more than 6 member(s)") &&
				l1Prompt.text.includes("sub-department") &&
				l1Prompt.text.includes("Before dispatch") &&
				l1Prompt.text.includes("by function"), `a level-1 manager beyond 6 direct reports should receive the [from steward] sub-department reminder: ${JSON.stringify(memberInserts)}`).toBeTruthy();

// 5) Level-2 manager cache (already at maxDepartmentDepth=2) with 7 direct reports triggers no sub-department reminder.
			await rt.createDepartment("cache", "d2", { parent: "eng" });
			memberInserts.length = 0;
			const l2Hire = await rt.hire(
				[
					{ name: "c1", codename: "Ik", role: "worker", department: "cache" },
					{ name: "c2", codename: "Jo", role: "worker", department: "cache" },
					{ name: "c3", codename: "Ka", role: "worker", department: "cache" },
					{ name: "c4", codename: "Lo", role: "worker", department: "cache" },
					{ name: "c5", codename: "Mo", role: "worker", department: "cache" },
					{ name: "c6", codename: "Ni", role: "worker", department: "cache" },
					{ name: "c7", codename: "Oz", role: "worker", department: "cache" },
				],
				{ name: "d2", generation: 1, department: "cache" },
			);
			expect(l2Hire.ok && !memberInserts.some((m) => m.target === "d2" && m.text.includes("org span warning")), `a level-2 manager at the maximum depth must not receive the split sub-department reminder: ${JSON.stringify(memberInserts)}`).toBeTruthy();

// 6) If boss has moved all members into departments (no unassigned direct members), no reminder is sent even when level-1 managers > 6.
			bossDeliveries.length = 0;
			await rt.moveMembers("eng", ["d8"]);
			for (let i = 1; i <= 6; i += 1) {
				await rt.hire([{ name: `m${i}`, codename: `Lead${i}`, role: "manager", department: `dept${i}` }]);
			}
			expect(bossDeliveries.length === 0 && !inner(rt).steerBatcher.has("boss"), `boss with no unfiled direct reports must not send a misfired reminder: ${JSON.stringify(bossDeliveries)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("sub-department manager escalating a report: bypassing to boss requires critical+reason and ccs the parent manager, while a level-1 manager keeps having to=boss rejected", async () => {
	const { createReportTool } = __load11;
	const emitted: LoggedEvent[] = [];
	const l1Report = createReportTool(1, "manager", "eng", (ev) => { emitted.push(ev); return true; }, "");
	const l2Report = createReportTool(1, "manager", "cache", (ev) => { emitted.push(ev); return true; }, "eng");

// A level-1 manager already reports to boss directly; passing to="boss" is still rejected
	const l1Res = await runTool(l1Report, "r1", { text: "progress", kind: "blocker", to: "boss", severity: "critical", reason: "unnecessary" });
	expect(l1Res.isError && textOf(l1Res).includes("need not pass"), `a level-1 manager passing to=boss should still be blocked: ${textOf(l1Res)}`).toBeTruthy();

// A sub-department manager passing only to="boss" without critical+reason must be rejected
	const l2NoReason = await runTool(l2Report, "r2", { text: "anomaly", kind: "blocker", to: "boss" });
	expect(l2NoReason.isError && textOf(l2NoReason).includes("critical"), `a sub-department manager missing critical+reason should be rejected: ${textOf(l2NoReason)}`).toBeTruthy();

// A sub-department manager passing to="boss" + severity="critical" + reason is allowed and marked escalate=true
	const l2Ok = await runTool(l2Report, "r3", {
		text: "core storage deadlocked",
		kind: "blocker",
		to: "boss",
		severity: "critical",
		reason: "the parent manager has been unresponsive for a long time and there is a data corruption risk",
	});
	expect(!l2Ok.isError && l2Ok.details?.escalate === true, `a sub-department manager with critical+reason should be allowed to escalate: ${JSON.stringify(l2Ok)}`).toBeTruthy();
	expect(emitted.length === 1 && emitted[0]?.escalate === true && emitted[0]?.severity === "critical", "an escalate=true event should be emitted").toBeTruthy();

// Runtime check: deliverReport sends a sub-department manager's emergency escalation straight to boss and copies the in-office parent manager; when the parent manager is vacant it does not copy itself
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-submgr-escalate-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "Ning", role: "manager", department: "eng" },
			{ name: "l2", codename: "Chen", role: "worker", department: "eng" },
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
				text: "cache write verification failed",
				escalate: true,
				severity: "critical",
				reason: "the parent manager is unreachable and there is a data corruption risk",
			});
			expect(bossMsgs.length === 1 && bossMsgs[0]?.urgent === "steer", `an urgent sub-department escalation should be steered to boss immediately: ${JSON.stringify(bossMsgs)}`).toBeTruthy();
			expect(bossMsgs[0]?.text.includes("critical escalation") && bossMsgs[0]?.text.includes("parent manager is unreachable"), `the boss message should carry the escalation marker and the reason: ${bossMsgs[0]?.text}`).toBeTruthy();
			expect(inserts.some((x) => x.who === "l1" && x.text.includes("[cc") && x.text.includes("cache write verification failed")), `the sitting parent manager l1 should be cc'd: ${JSON.stringify(inserts)}`).toBeTruthy();

// When reason/critical are missing, the runtime falls back to no escalation and still routes to the parent manager
			bossMsgs.length = 0;
			inserts.length = 0;
			inner(rt).delivery.deliverReport(subMgr, {
				kind: "report",
				generation: 1,
				reportKind: "blocker",
				text: "ordinary blocker",
				escalate: true,
				severity: "normal",
			});
			expect(bossMsgs.length, "a non-critical escalation must not reach boss").toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("swapping a dept lead: the office's tasks are atomically transferred to the new manager, the new manager cannot self-accept, and the demoted former manager stops receiving reports", async () => {
	const { readTaskLedger } = __load12;
	const { readHandover } = __load6;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-lead-transfer-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "Ning", role: "manager", department: "eng" },
			{ name: "old_m", codename: "OldLead", role: "worker", department: "eng" },
			{ name: "new_m", codename: "NewLead", role: "worker", department: "eng" },
			{ name: "w1", codename: "Abe", role: "worker", department: "eng" },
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
			expect(mk.ok, `creating the sub-department failed: ${msgOf(mk)}`).toBeTruthy();

// Write two open orders dispatched by old_m in the cache post: one to w1, one to the about-to-be-promoted new_m
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-sub-w1", {
					taskId: "t-sub-w1",
					target: "w1",
					assigner: "old_m",
					assignerLabel: "OldLead",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "fix the cache write lock",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-sub-w1.md"),
					createdAt: Date.now() - 1000,
				});
				tasks.set("t-sub-self", {
					taskId: "t-sub-self",
					target: "new_m",
					assigner: "old_m",
					assignerLabel: "OldLead",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "add the baseline benchmarks",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-sub-self.md"),
					createdAt: Date.now() - 900,
				});
				markDirty(undefined);
			});
			rt.reload();

// 1) Level-1 manager l1 swaps cache's manager to new_m (old_m is demoted to worker, not fired)
			const swap = await rt.appointManager("cache", "new_m", { actor: "l1" });
			expect(swap.ok && msgOf(swap).includes("t-sub-w1") && msgOf(swap).includes("t-sub-self"), `the swap should return a transfer summary: ${msgOf(swap)}`).toBeTruthy();

			const ledger = readTaskLedger(paths);
			expect(ledger.get("t-sub-w1")?.assigner === "new_m" && ledger.get("t-sub-w1")?.assignerDepartment === "cache", "subordinate tasks should be transferred to the new manager new_m").toBeTruthy();
			expect(ledger.get("t-sub-self")?.assigner === "l1" && ledger.get("t-sub-self")?.assignerDepartment === "eng", `the new manager's own pending task must not be transferred to itself and should go to parent manager l1: ${JSON.stringify(ledger.get("t-sub-self"))}`).toBeTruthy();

// 2) Authz before delivery: old_m may not update; new_m may update_task on the active transferred task
			const oldUpdate = await rt.updateTask("old_m", "t-sub-w1", { verify: "pnpm unit" });
			expect(!oldUpdate.ok, "the demoted former manager must not amend transferred tasks anymore").toBeTruthy();
			const newUpdate = await rt.updateTask("new_m", "t-sub-w1", { verify: "pnpm unit" });
			expect(newUpdate.ok, `the new manager should be able to update_task on the active transferred task: ${msgOf(newUpdate)}`).toBeTruthy();

// 3) w1 submits report(done): it must go to the new manager new_m, never to the demoted old_m
			inserts.length = 0;
			const w1 = memberOf(loadTeam(paths), "w1");
			inner(rt).delivery.deliverReport(w1, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-sub-w1",
				text: "the fix is complete and verified",
			});
			expect(inserts.some((x) => x.who === "new_m" && x.text.includes("t-sub-w1")), `w1's submission should route to the new manager new_m: ${JSON.stringify(inserts)}`).toBeTruthy();
			expect(!inserts.some((x) => x.who === "old_m"), `the demoted former manager old_m must not receive acceptance notices anymore: ${JSON.stringify(inserts)}`).toBeTruthy();

// 4) Authz closure: old_m may not settle; new_m may directly finish_task to settle
			const oldFinish = await rt.finishTask("old_m", "t-sub-w1");
			expect(!oldFinish.ok, "the demoted former manager must not close tasks anymore").toBeTruthy();
			const newFinish = await rt.finishTask("new_m", "t-sub-w1");
			expect(newFinish.ok, `the new manager should be able to finish_task on the transferred task: ${msgOf(newFinish)}`).toBeTruthy();
// Parent manager l1 may settle t-sub-self, which reverts to the superior
			const parentFinish = await rt.finishTask("l1", "t-sub-self");
			expect(parentFinish.ok, `the parent manager should be able to close a task transferred up from the new manager: ${msgOf(parentFinish)}`).toBeTruthy();

// 4) When a manager is moved away by dept move leaving a vacancy (not fired, not a dept lead), subordinates' report(done) must not be mis-delivered to the demoted former manager and should land in the handover book
			inner(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-vacant-move", {
					taskId: "t-vacant-move",
					target: "w1",
					assigner: "new_m",
					assignerLabel: "NewLead",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "a task dispatched before the vacancy",
					state: "active",
					reportPath: join(paths.root, "deliverables", "t-vacant-move.md"),
					createdAt: Date.now(),
				});
				markDirty(undefined);
			});
			const moved = await rt.moveMembers("", ["new_m"]);
			expect(moved.ok && memberOf(loadTeam(paths), "new_m").role === "worker", `boss transferring a manager away should demote them to a boss-direct worker: ${msgOf(moved)}`).toBeTruthy();
			inserts.length = 0;
			inner(rt).delivery.deliverReport(memberOf(loadTeam(paths), "w1"), {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-vacant-move",
				text: "vacancy-period submission",
			});
			expect(!inserts.some((x) => x.who === "new_m"), `the transferred and demoted former manager new_m must not receive reports by mistake: ${JSON.stringify(inserts)}`).toBeTruthy();
			expect(readHandover(paths, "cache").some((h) => h.taskId === "t-vacant-move"), "a vacant department's report should land in the cache handover book").toBeTruthy();

// 5) After the vacancy, re-appointing old_m back as cache manager -> the leftover order t-vacant-move is transferred to old_m automatically and can be settled
			const reAppoint = await rt.appointManager("cache", "old_m", { actor: "l1" });
			expect(reAppoint.ok, `appointment should succeed: ${msgOf(reAppoint)}`).toBeTruthy();
			expect(readTaskLedger(paths).get("t-vacant-move")?.assigner, "a task left over from the vacancy period should be transferred to the new manager on appointment").toBe("old_m");
			const finVacant = await rt.finishTask("old_m", "t-vacant-move");
			expect(finVacant.ok, `the appointed manager should be able to close the leftover vacancy-period task: ${msgOf(finVacant)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("departmentLabel: lang default and zh keep the legacy literals", () => {
	expect(departmentLabel({ department: "docs" })).toBe("「docs」部门");
	expect(departmentLabel({ department: "" })).toBe("boss 直属");
	expect(departmentLabel({ department: "docs" }, "zh")).toBe("「docs」部门");
	expect(departmentLabel({ department: "" }, "zh")).toBe("boss 直属");
});

it("departmentLabel: lang=en outputs the English affiliation", () => {
	expect(departmentLabel({ department: "docs" }, "en")).toBe('Member of "docs"');
	expect(departmentLabel({ department: "" }, "en")).toBe("Boss direct");
});
