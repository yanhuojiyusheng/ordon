import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { departmentBy, departmentOf, membersOf } from "../../src/team/department.js";
import { ensureDirs, loadTeam, restoreMember } from "../../src/team/team.js";

/**
 * A legacy recall snapshot may keep leading/trailing spaces in `member.department`
 * while the department table was trimmed on load. Recall must resolve the canonical
 * department instead of dropping the member to boss-direct and downgrading a manager.
 */
const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function legacyTeam(raw: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "steward-recall-dept-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(paths.team, `${JSON.stringify(raw, null, "\t")}\n`, "utf8");
	return loadTeam(paths);
}

const recalled = (name: string, role: "manager" | "worker" | "explorer", department: string, deadline = Date.now() + 60_000) => ({
	name,
	member: {
		name,
		codename: name === "lead" ? "Lead" : name === "m2" ? "Em" : name === "ex2" ? "Ex" : name,
		role,
		department,
		generation: 1,
	},
	firedAt: Date.now() - 1_000,
	deadline,
	reason: "suspend",
	department,
});

it("restoreMember keeps a legacy manager's canonical department instead of detaching and downgrading", () => {
	const team = legacyTeam({
		departments: [{ name: "  研发部  " }],
		members: {},
		recalls: [recalled("lead", "manager", " 研发部 ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(team.departments.map((dept) => dept.name)).toEqual(["研发部"]);
	expect(restored.department).toBe("研发部");
	expect(departmentOf(restored)).toBe("研发部");
	expect(restored.role).toBe("manager");
	expect(departmentBy(team, "研发部")?.manager).toBe("lead");
	expect(departmentBy(team, "研发部")?.members).toContain("lead");
	expect(membersOf(team, "研发部").map((member) => member.name)).toEqual(["lead"]);
});

it("restoreMember keeps a legacy worker's department with leading/trailing spaces on the canonical department", () => {
	const team = legacyTeam({
		departments: [{ name: "研发部" }],
		members: {},
		recalls: [recalled("w1", "worker", " 研发部 ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(restored.department).toBe("研发部");
	expect(restored.role).toBe("worker");
	expect(membersOf(team, "研发部").map((member) => member.name)).toEqual(["w1"]);
});

it("restoreMember still detaches a manager whose department no longer exists and downgrades to worker", () => {
	const team = legacyTeam({
		departments: [{ name: "研发部" }],
		members: {},
		recalls: [recalled("lead", "manager", " 已解散 ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(restored.department).toBe("");
	expect(restored.role).toBe("worker");
	expect(team.departments[0]?.manager).toBe("");
});

it("restoreMember keeps the sitting manager when a legacy padded department manager is recalled", () => {
	const team = legacyTeam({
		departments: [{ name: "研发部", manager: "m2" }],
		members: {
			m2: { name: "m2", codename: "Em", role: "manager", department: "研发部", generation: 1 },
		},
		recalls: [recalled("lead", "manager", " 研发部 ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(restored.department).toBe("研发部");
	expect(restored.role).toBe("worker");
	expect(departmentBy(team, "研发部")?.manager).toBe("m2");
	expect(membersOf(team, "研发部").map((member) => member.name).sort()).toEqual(["lead", "m2"]);
});

it("restoreMember checks explorer uniqueness against the canonical department for legacy padded names", () => {
	const team = legacyTeam({
		departments: [{ name: "研发部" }],
		members: {
			ex2: { name: "ex2", codename: "Ex", role: "explorer", department: "研发部", generation: 1 },
		},
		recalls: [recalled("ex3", "explorer", " 研发部 ")],
	});
	expect(() => restoreMember(team, team.recalls![0]!)).toThrow(/department "研发部" already has explorer "ex2"/);
	expect(team.members.ex3).toBeUndefined();
});
