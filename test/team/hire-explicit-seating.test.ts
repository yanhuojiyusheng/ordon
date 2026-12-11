import { expect, it } from "vitest";
import { applyHire } from "../../src/team/authz.ts";
import { departmentBy, appointManager } from "../../src/team/department.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

/**
 * A department that lost its lead but still holds a manager-role member, exactly as legacy rosters look after a
 * vacancy was filled by hand: seating is explicit, so an unrelated hire must neither resurrect the old seat
 * nor skip `appointManager()`'s rebind/demotion/notification chain.
 */
const vacantDepartment = (tag: string) => {
	const project = freshProject(tag);
	hireMembers(project.team, project.paths, [
		{ name: "w1", codename: "Keeper", role: "worker", department: "d" },
		{ name: "m1", codename: "Nel", role: "manager", department: "" },
	]);
	// Rewrite the roster into the legacy shape: m1 carries the manager role on d, but the seat is empty.
	project.team.members.m1!.department = "d";
	project.team.departments = [{ name: "d", manager: "", members: ["w1", "m1"] }];
	saveTeam(project.paths, project.team);
	return project;
};

it("hire: an unrelated hire into a vacant department leaves the seat empty and warns instead of self-appointing", () => {
	const { paths } = vacantDepartment("hire-vacant-warn");
	const disk = loadTeam(paths);
	const warnings: string[] = [];
	applyHire(disk, paths, [{ name: "w2", codename: "Newbie", role: "worker", department: "d" }], hireMembers, { warnings });
	expect(departmentBy(disk, "d")?.manager, "a vacant seat must stay vacant when the batch only hires workers").toBe("");
	expect(
		warnings.some((warning) => warning.includes("m1") && /vacant|self-appointed/i.test(warning)),
		`the unseated manager-role member must be named in a warning, got ${JSON.stringify(warnings)}`,
	).toBeTruthy();
	expect(disk.members.w2?.department, "the new worker still joins the department").toBe("d");
});

it("hire: a load/save round trip after the unrelated hire keeps the vacant seat empty", () => {
	const { paths } = vacantDepartment("hire-vacant-roundtrip");
	const disk = loadTeam(paths);
	applyHire(disk, paths, [{ name: "w2", codename: "Newbie", role: "worker", department: "d" }], hireMembers, {});
	saveTeam(paths, disk);
	const saved = loadTeam(paths);
	expect(departmentBy(saved, "d")?.manager, "a save/load round trip must not re-seat the manager-role member").toBe("");
});

it("hire: an explicit manager hire still seats the lead and appointManager demotes the previous one", () => {
	const { paths, team } = freshProject("hire-explicit-seat");
	applyHire(team, paths, [{ name: "m1", codename: "Nel", role: "manager", department: "docs" }], hireMembers);
	expect(departmentBy(team, "docs")?.manager, "a same-batch manager-role hire seats the lead explicitly").toBe("m1");
	applyHire(team, paths, [{ name: "m2", codename: "Second", role: "worker", department: "docs" }], hireMembers);
	const replaced = appointManager(team, paths, "docs", "m2");
	expect(replaced.dept.manager, "the re-appointed manager holds the seat").toBe("m2");
	expect(replaced.previous, "the displaced lead is reported so its session can be rebound").toBe("m1");
	expect(team.members.m1?.role, "the displaced lead must be demoted, not left as a second manager").toBe("worker");
	saveTeam(paths, team);
});

it("hire: a runtime hire reports the unseated manager as a warning and keeps the seat empty on disk", async () => {
	const { dir, paths } = vacantDepartment("hire-vacant-runtime");
	const warnings: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {}, onWarning: (message) => void warnings.push(message) });
	try {
		const result = await runtime.hire([{ name: "w2", codename: "Newbie", role: "worker", department: "d" }]);
		expect(result.ok, `the approval-free hire should be admitted: ${result.message}`).toBeTruthy();
		expect(
			warnings.some((warning) => warning.includes("m1") && /vacant|self-appointed/i.test(warning)),
			`the runtime must surface the unseated manager warning, got ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			loadTeam(paths).departments.find((dept) => dept.name === "d")?.manager,
			"the persisted roster must keep the seat empty",
		).toBe("");
	} finally {
		runtime.stop();
	}
});
