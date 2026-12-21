import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { createDepartment } from "../../src/team/department.js";
import {
	addRecall,
	ensureDirs,
	fireMembers,
	hireMembers,
	loadTeam,
	restoreMember,
	TeamError,
} from "../../src/team/team.js";

/**
 * Temporary members are exempt from the per-scope explorer uniqueness rule on the hire path
 * (`validateHireMembers` ignores both existing and incoming `temporary === true` explorers).
 * The recall path must apply the same exemption, otherwise firing one temporary explorer and
 * recalling it while another temporary explorer is on duty fails with "already has explorer".
 */
const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function freshTeam(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { paths, team: loadTeam(paths) };
}

it("recall: temporary explorers are exempt from per-scope uniqueness (department and boss-direct)", () => {
	const { paths, team } = freshTeam("steward-recall-temp-explorer-");
	hireMembers(team, paths, [{ name: "lead", codename: "Lin", role: "worker", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "e1", codename: "Echo", role: "explorer", department: "dev", temporary: true },
		{ name: "e2", codename: "Nova", role: "explorer", department: "dev", temporary: true },
		{ name: "d1", codename: "Mina", role: "explorer", department: "", temporary: true },
		{ name: "d2", codename: "Iris", role: "explorer", department: "", temporary: true },
	]);
	const e1 = team.members.e1!;
	const d1 = team.members.d1!;
	fireMembers(team, paths, ["e1", "d1"]);
	const e1Entry = addRecall(team, e1, "fire");
	const d1Entry = addRecall(team, d1, "fire");

	const restoredDept = restoreMember(team, e1Entry);
	expect(restoredDept.role, "a recalled temporary explorer keeps its role").toBe("explorer");
	expect(restoredDept.department, "a recalled temporary explorer keeps its department").toBe("dev");
	expect(restoredDept.temporary, "a recalled temporary explorer stays temporary").toBe(true);
	const restoredDirect = restoreMember(team, d1Entry);
	expect(restoredDirect.role, "a recalled temporary direct explorer keeps its role").toBe("explorer");
	expect(restoredDirect.department, "a recalled temporary direct explorer stays boss-direct").toBe("");
	expect(Object.keys(team.members).sort(), "both temporary explorers are back on the roster").toEqual(["d1", "d2", "e1", "e2", "lead"]);
});

it("recall: non-temporary explorer uniqueness still holds", () => {
	const { paths, team } = freshTeam("steward-recall-perm-explorer-");
	hireMembers(team, paths, [{ name: "lead", codename: "Lin", role: "worker", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "e1", codename: "Echo", role: "explorer", department: "dev" },
		{ name: "d1", codename: "Mina", role: "explorer", department: "" },
	]);
	const e1 = team.members.e1!;
	const d1 = team.members.d1!;
	fireMembers(team, paths, ["e1", "d1"]);
	const e1Entry = addRecall(team, e1, "fire");
	const d1Entry = addRecall(team, d1, "fire");
	hireMembers(team, paths, [
		{ name: "e2", codename: "Nova", role: "explorer", department: "dev" },
		{ name: "d2", codename: "Iris", role: "explorer", department: "" },
	]);

	expect(() => restoreMember(team, e1Entry), "a department already holding another explorer must refuse the recall").toThrow(TeamError);
	expect(() => restoreMember(team, e1Entry), "the refusal must name the scope and the blocker").toThrow(/department "dev" already has explorer "e2"/);
	expect(() => restoreMember(team, d1Entry), "the boss direct tier already holding another explorer must refuse the recall").toThrow(
		/boss direct tier already has explorer "d2"/,
	);
	expect(!team.members.e1 && !team.members.d1, "refused recalls must not write the old explorers back").toBe(true);
});

it("recall: a temporary explorer on duty neither blocks a permanent explorer's recall nor is blocked by one", () => {
	const { paths, team } = freshTeam("steward-recall-mixed-explorer-");
	hireMembers(team, paths, [
		{ name: "p1", codename: "Echo", role: "explorer", department: "" },
		{ name: "t1", codename: "Nova", role: "explorer", department: "", temporary: true },
	]);
	const p1 = team.members.p1!;
	fireMembers(team, paths, ["p1"]);
	const p1Entry = addRecall(team, p1, "fire");
	// t1 (temporary) is still on duty; the permanent explorer p1 must be recallable (symmetric to validateHireMembers).
	const restored = restoreMember(team, p1Entry);
	expect(restored.name, "the permanent explorer is recalled despite the temporary explorer on duty").toBe("p1");

	// Reverse direction: fire the temporary explorer, hire a permanent one, recall the temporary one.
	const t1 = team.members.t1!;
	fireMembers(team, paths, ["t1"]);
	const t1Entry = addRecall(team, t1, "fire");
	const restoredTemp = restoreMember(team, t1Entry);
	expect(restoredTemp.temporary, "the temporary explorer is recalled despite the permanent explorer on duty").toBe(true);
	expect(Object.keys(team.members).sort(), "both explorers coexist on the roster").toEqual(["p1", "t1"]);
});
