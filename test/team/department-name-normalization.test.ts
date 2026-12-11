import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { alignDepartments, departmentBy, departmentOf, membersOf, parentOf } from "../../src/team/department.js";
import { ensureDirs, loadTeam } from "../../src/team/team.js";
import { stewardPaths } from "../../src/project/paths.js";

/**
 * Department-name normalization: `departmentOf()` trims the member-side department,
 * but if a department name keeps its extra spaces, `departmentBy()`'s exact-match lookup misses
 * (the manager is cleared by alignDepartments, members land in an empty department, and reports go straight to boss).
 */
const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function rawTeamFile(raw: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-name-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(paths.team, `${JSON.stringify(raw, null, "\t")}\n`, "utf8");
	return paths;
}

const member = (name: string, role: "manager" | "worker", department: string) => ({
	name,
	codename: name === "lead" ? "Lead" : name,
	role,
	department,
});

it("department names with leading/trailing spaces still match the manager, members and parent after trim", () => {
	const paths = rawTeamFile({
		members: {
			lead: member("lead", "manager", "  研发部  "),
			w1: member("w1", "worker", " 研发部 "),
		},
		departments: [{ name: "  研发部  ", manager: "lead", parent: " 平台 " }, { name: " 平台 " }],
	});
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	alignDepartments(team);

	expect(warnings).toEqual([]);
	expect(team.departments.map((dept) => dept.name)).toEqual(["研发部", "平台"]);
	expect(departmentBy(team, "研发部")?.manager).toBe("lead");
	expect(parentOf(team, "研发部")).toBe("平台");
	const w1 = team.members.w1;
	expect(w1 ? departmentOf(w1) : undefined).toBe("研发部");
	expect(membersOf(team, "研发部").map((item) => item.name)).toEqual(["lead", "w1"]);
	expect(membersOf(team, " 研发部 ")).toEqual([]);
});

it("duplicate department names that collide after trim keep only the first occurrence and emit a warning", () => {
	const paths = rawTeamFile({
		members: { lead: member("lead", "manager", "研发部") },
		departments: [{ name: "研发部", manager: "lead" }, { name: " 研发部 " }],
	});
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	alignDepartments(team);

	expect(team.departments.map((dept) => dept.name)).toEqual(["研发部"]);
	expect(warnings.some((text) => text.includes("duplicate"))).toBe(true);
	expect(departmentBy(team, "研发部")?.manager).toBe("lead");
});
