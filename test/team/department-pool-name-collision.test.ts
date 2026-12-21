import { describe, expect, it } from "vitest";
import { checkDepartments, createDepartment, departmentBy } from "../../src/team/department.ts";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { freshProject } from "../helpers/fixture.ts";

describe("Department names stay exclusive with pool names", () => {
	it("createDepartment, checkDepartments and hireMembers reject a new department named after an existing pool", () => {
		const { paths, team } = freshProject("dept-pool-name");
		hireMembers(team, paths, [
			{ name: "w1", codename: "W1", role: "worker", department: "" },
			{ name: "m1", codename: "M1", role: "manager", department: "" },
		]);
		team.pools = [
			{ name: "shared", role: "worker", department: "", members: ["w1"], createdAt: new Date().toISOString() },
		];
		alignPools(team);
		saveTeam(paths, team);
		expect(poolBy(team, "shared")).toBeDefined();

		expect(() => createDepartment(team, paths, { name: "shared", manager: "m1" })).toThrow(/pool/);
		expect(departmentBy(team, "shared")).toBeUndefined();

		const checked = checkDepartments(team, [{ name: "w2", role: "worker", department: "shared" }]);
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.reason).toContain("pool");

		expect(() =>
			hireMembers(team, paths, [{ name: "w2", codename: "W2", role: "worker", department: "shared" }]),
		).toThrow(/pool/);
		expect(team.members.w2).toBeUndefined();
		expect(departmentBy(team, "shared")).toBeUndefined();

		// Distinct names still succeed on both sides.
		const created = createDepartment(team, paths, { name: "eng", manager: "m1" });
		expect(created.name).toBe("eng");
		const valid = checkDepartments(team, [{ name: "w2", role: "worker", department: "eng" }]);
		expect(valid.ok).toBe(true);
	});
});
