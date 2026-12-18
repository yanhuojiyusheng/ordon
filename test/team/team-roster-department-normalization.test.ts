import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { departmentBy, vacancies } from "../../src/team/department.ts";
import { loadTeam } from "../../src/team/team.ts";
import { freshProject } from "../helpers/fixture.ts";

/**
 * Legacy `team.json` may keep outer whitespace on department-scoped fields (`" lead "` manager ids,
 * `" Research "` dissolvedDep keys). Loading must normalize them to canonical department/member ids so
 * manager alignment, vacancy checks, and dissolve lookups all match the canonical roster keys.
 */
function loadRaw(tag: string, raw: unknown): { team: ReturnType<typeof loadTeam>; warnings: string[] } {
	const { paths } = freshProject(tag);
	writeFileSync(paths.team, `${JSON.stringify(raw, null, "\t")}\n`, "utf8");
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	return { team, warnings };
}

const member = (name: string, role: "manager" | "worker", department: string) => ({
	name,
	codename: name === "lead" ? "Lead" : name === "ops" ? "Ops" : name,
	role,
	department,
	generation: 1,
});

it("loadTeam trims a padded department manager id and keeps the post filled without vacancy warnings", () => {
	const { team, warnings } = loadRaw("roster-padded-manager", {
		departments: [
			{ name: " Research ", manager: " lead ", parent: " Platform " },
			{ name: " Platform ", manager: "ops" },
		],
		members: {
			lead: member("lead", "manager", " Research "),
			ops: member("ops", "manager", " Platform "),
			w1: member("w1", "worker", " Research "),
		},
	});

	expect(warnings).toEqual([]);
	const research = departmentBy(team, "Research");
	expect(research?.manager).toBe("lead");
	expect(research?.parent).toBe("Platform");
	expect(research?.members.sort()).toEqual(["lead", "w1"]);
	expect(vacancies(team)).toEqual([]);
});

it("loadTeam trims padded dissolvedDep keys, merges conflicts to the latest timestamp and keeps null-prototype safety", () => {
	const paddedFirst = loadRaw("roster-dissolved-padded", {
		departments: [],
		members: {},
		dissolvedDep: {
			" Research ": 200,
			"Research": 100,
			" Analytics ": 300,
			" Ops ": 400,
			"   ": 500,
			" constructor ": 600,
		},
	});

	expect(paddedFirst.team.dissolvedDep?.["Research"]).toBe(200);
	expect(paddedFirst.team.dissolvedDep?.["Analytics"]).toBe(300);
	expect(paddedFirst.team.dissolvedDep?.["Ops"]).toBe(400);
	expect(Object.keys(paddedFirst.team.dissolvedDep ?? {}).sort()).toEqual(["Analytics", "Ops", "Research", "constructor"]);
	expect(Object.hasOwn(paddedFirst.team.dissolvedDep ?? {}, " Research ")).toBe(false);
	expect(Object.hasOwn(paddedFirst.team.dissolvedDep ?? {}, "   ")).toBe(false);
	expect(paddedFirst.warnings.some((text) => text.includes("blank department name"))).toBe(true);
	expect(paddedFirst.team.dissolvedDep?.["toString"]).toBe(undefined);
	expect(Object.getPrototypeOf(paddedFirst.team.dissolvedDep)).toBe(null);

	const canonicalFirst = loadRaw("roster-dissolved-padded-reversed", {
		departments: [],
		members: {},
		dissolvedDep: { Research: 100, " Research ": 200 },
	});
	expect(canonicalFirst.team.dissolvedDep?.["Research"]).toBe(200);
	expect(Object.keys(canonicalFirst.team.dissolvedDep ?? {})).toEqual(["Research"]);
});

it("loadTeam preserves absent-field semantics for department metadata and dissolvedDep", () => {
	const { team, warnings } = loadRaw("roster-department-defaults", {
		departments: [{ name: "Research" }, { name: "Ops", manager: "   " }],
		members: { w1: member("w1", "worker", "Research") },
	});

	expect(warnings).toEqual([]);
	expect(team.dissolvedDep).toBe(undefined);
	for (const name of ["Research", "Ops"]) {
		const dept = departmentBy(team, name);
		expect(dept?.manager).toBe("");
		expect(dept?.parent).toBe(undefined);
		expect(dept?.temporary).toBe(undefined);
		expect(dept?.autoReleasePending).toBe(undefined);
	}
	expect(vacancies(team)).toEqual(["Research", "Ops"]);

	const emptyDissolved = loadRaw("roster-empty-dissolved", {
		departments: [],
		members: {},
		dissolvedDep: {},
	});
	expect(emptyDissolved.team.dissolvedDep).toEqual({});
	expect(Object.getPrototypeOf(emptyDissolved.team.dissolvedDep)).toBe(null);
});
