import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { departmentBy, departmentOf, membersOf } from "../../src/team/department.js";
import { ensureDirs, loadTeam, restoreMember } from "../../src/team/team.js";
import { recallsForHost } from "../../src/workflow/roster/recall.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { RuntimeHost } from "../../src/workflow/runtime-types.js";

/**
 * A legacy recall snapshot may keep leading/trailing spaces in `member.department`
 * while the department table was trimmed on load. Recall must resolve the canonical
 * department instead of dropping the member to boss-direct and downgrading a manager.
 */
const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function legacyPaths(raw: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "steward-recall-dept-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(paths.team, `${JSON.stringify(raw, null, "\t")}\n`, "utf8");
	return { dir, paths };
}

function legacyTeam(raw: unknown) {
	return loadTeam(legacyPaths(raw).paths);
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
		departments: [{ name: "  Research  " }],
		members: {},
		recalls: [recalled("lead", "manager", " Research ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(team.departments.map((dept) => dept.name)).toEqual(["Research"]);
	expect(restored.department).toBe("Research");
	expect(departmentOf(restored)).toBe("Research");
	expect(restored.role).toBe("manager");
	expect(departmentBy(team, "Research")?.manager).toBe("lead");
	expect(departmentBy(team, "Research")?.members).toContain("lead");
	expect(membersOf(team, "Research").map((member) => member.name)).toEqual(["lead"]);
});

it("restoreMember keeps a legacy worker's department with leading/trailing spaces on the canonical department", () => {
	const team = legacyTeam({
		departments: [{ name: "Research" }],
		members: {},
		recalls: [recalled("w1", "worker", " Research ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(restored.department).toBe("Research");
	expect(restored.role).toBe("worker");
	expect(membersOf(team, "Research").map((member) => member.name)).toEqual(["w1"]);
});

it("restoreMember still detaches a manager whose department no longer exists and downgrades to worker", () => {
	const team = legacyTeam({
		departments: [{ name: "Research" }],
		members: {},
		recalls: [recalled("lead", "manager", " Retired ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(restored.department).toBe("");
	expect(restored.role).toBe("worker");
	expect(team.departments[0]?.manager).toBe("");
});

it("restoreMember keeps the sitting manager when a legacy padded department manager is recalled", () => {
	const team = legacyTeam({
		departments: [{ name: "Research", manager: "m2" }],
		members: {
			m2: { name: "m2", codename: "Em", role: "manager", department: "Research", generation: 1 },
		},
		recalls: [recalled("lead", "manager", " Research ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);

	expect(restored.department).toBe("Research");
	expect(restored.role).toBe("worker");
	expect(departmentBy(team, "Research")?.manager).toBe("m2");
	expect(membersOf(team, "Research").map((member) => member.name).sort()).toEqual(["lead", "m2"]);
});

it("whole-department recall matches a legacy padded recall department and restores the canonical department", async () => {
	const { dir, paths } = legacyPaths({
		departments: [{ name: "Research" }],
		members: {},
		recalls: [recalled("lead", "manager", " Research "), recalled("w1", "worker", " Research ")],
	});
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const result = await runtime.recall("Research", { department: true });
		expect(result.ok, result.message).toBe(true);
		const team = loadTeam(paths);
		expect(team.members.lead?.department).toBe("Research");
		expect(team.members.w1?.department).toBe("Research");
		expect(team.departments.map((dept) => dept.name)).toEqual(["Research"]);
		expect(departmentBy(team, "Research")?.manager).toBe("lead");
	} finally {
		runtime.stop();
	}
});

it("whole-department recall recreates missing legacy departments under canonical names with the temporary flag intact", async () => {
	const { dir, paths } = legacyPaths({
		departments: [],
		members: {},
		recalls: [
			{ ...recalled("t1", "worker", " Temp Squad "), departmentTemporary: true },
			recalled("p1", "worker", " Night Ops "),
		],
	});
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		expect((await runtime.recall("Temp Squad", { department: true })).ok).toBe(true);
		expect((await runtime.recall("Night Ops", { department: true })).ok).toBe(true);
		const team = loadTeam(paths);
		expect(team.members.t1?.department).toBe("Temp Squad");
		expect(team.members.p1?.department).toBe("Night Ops");
		expect(team.departments.map((dept) => dept.name).sort()).toEqual(["Night Ops", "Temp Squad"]);
		expect(departmentBy(team, "Temp Squad")?.temporary).toBe(true);
		expect(departmentBy(team, "Night Ops")?.temporary).toBeUndefined();
	} finally {
		runtime.stop();
	}
});

it("recallsForHost trims a legacy padded recall department and keeps the empty-department semantics", () => {
	const team = legacyTeam({
		departments: [{ name: "Research" }],
		members: {},
		recalls: [recalled("w1", "worker", " Research "), recalled("d1", "worker", "   ")],
	});
	const host = { reload: () => {}, team } as unknown as RuntimeHost;

	const list = recallsForHost(host);
	expect(list.find((entry) => entry.name === "w1")?.department).toBe("Research");
	expect(list.find((entry) => entry.name === "d1")?.department).toBe("");
});

it("restoreMember normalizes legacy padded recall department names when restoring an explorer alongside existing explorers", () => {
	const team = legacyTeam({
		departments: [{ name: "Research" }],
		members: {
			ex2: { name: "ex2", codename: "Ex", role: "explorer", department: "Research", generation: 1 },
		},
		recalls: [recalled("ex3", "explorer", " Research ")],
	});
	const restored = restoreMember(team, team.recalls![0]!);
	expect(restored.department).toBe("Research");
	expect(team.members.ex3?.department).toBe("Research");
});
