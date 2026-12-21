import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { createDepartment } from "../../src/team/department.js";
import {
	addRecall,
	dissolveDepartment,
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

it("recall: a non-temporary member cannot be restored into a temporary department recreated under the same name", () => {
	const { paths, team } = freshTeam("steward-recall-temp-dept-");
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lin", role: "worker", department: "ops" },
		{ name: "w1", codename: "Wren", role: "worker", department: "ops" },
	]);
	const w1 = team.members.w1!;
	fireMembers(team, paths, ["lead", "w1"]);
	const w1Entry = addRecall(team, w1, "fire");
	dissolveDepartment(team, "ops");
	// A temporary task force reuses the old department name: the recall snapshot predates it and has no temporary marker.
	hireMembers(team, paths, [
		{ name: "tlead", codename: "Tess", role: "manager", department: "ops", temporary: true, departmentTemporary: true },
	]);

	expect(
		() => restoreMember(team, w1Entry),
		"a temporary department only accepts temporary members, so a non-temporary recall snapshot must be refused",
	).toThrow(TeamError);
	expect(() => restoreMember(team, w1Entry)).toThrow(/temporary department "ops" cannot accept non-temporary member "Wren" \(w1\)/);
	expect(team.members.w1, "the refused recall must not write the non-temporary member back").toBeUndefined();
});

it("recall: a non-temporary manager cannot be restored into a temporary department either", () => {
	const { paths, team } = freshTeam("steward-recall-temp-dept-mgr-");
	hireMembers(team, paths, [{ name: "m1", codename: "Milo", role: "manager", department: "ops" }]);
	const m1 = team.members.m1!;
	fireMembers(team, paths, ["m1"]);
	const m1Entry = addRecall(team, m1, "fire");
	dissolveDepartment(team, "ops");
	hireMembers(team, paths, [
		{ name: "tlead", codename: "Tess", role: "manager", department: "ops", temporary: true, departmentTemporary: true },
	]);

	expect(() => restoreMember(team, m1Entry), "a non-temporary manager snapshot must not land in a temporary department").toThrow(
		/temporary department "ops" cannot accept non-temporary member "Milo" \(m1\)/,
	);
	expect(team.members.m1, "the refused recall must not write the manager back").toBeUndefined();
});

it("recall: temporary members still restore into a temporary department, and standing departments are unaffected", () => {
	const { paths, team } = freshTeam("steward-recall-temp-allowed-");
	hireMembers(team, paths, [
		{ name: "slead", codename: "Sage", role: "manager", department: "squad", temporary: true, departmentTemporary: true },
		{ name: "ts1", codename: "Tara", role: "worker", department: "squad", temporary: true },
		{ name: "dlead", codename: "Drew", role: "manager", department: "dev" },
		{ name: "pw1", codename: "Pia", role: "worker", department: "dev" },
	]);
	const ts1 = team.members.ts1!;
	const pw1 = team.members.pw1!;
	fireMembers(team, paths, ["ts1", "pw1"]);
	const ts1Entry = addRecall(team, ts1, "fire");
	const pw1Entry = addRecall(team, pw1, "fire");

	const restoredTemp = restoreMember(team, ts1Entry);
	expect(restoredTemp.temporary, "a temporary member stays temporary").toBe(true);
	expect(restoredTemp.department, "a temporary member restores into the temporary department").toBe("squad");
	const restoredPerm = restoreMember(team, pw1Entry);
	expect(restoredPerm.department, "a standing department restore is unaffected").toBe("dev");
	expect(restoredPerm.temporary, "a non-temporary member keeps no temporary marker").toBeUndefined();
});

it("recall: a temporary manager cannot be restored as manager of a standing department", () => {
	const { paths, team } = freshTeam("steward-recall-temp-mgr-standing-");
	hireMembers(team, paths, [
		{ name: "tm", codename: "Toby", role: "manager", department: "squad", temporary: true, departmentTemporary: true },
	]);
	const tm = team.members.tm!;
	fireMembers(team, paths, ["tm"]);
	const tmEntry = addRecall(team, tm, "fire");
	dissolveDepartment(team, "squad");
	// The name is now a standing department with a vacant manager seat, so the recall would seat a temporary manager there.
	hireMembers(team, paths, [{ name: "sw1", codename: "Sara", role: "worker", department: "squad" }]);

	expect(() => restoreMember(team, tmEntry)).toThrow(
		/standing department "squad" cannot have temporary member "Toby" \(tm\) as manager/,
	);
	expect(team.members.tm, "the refused recall must not write the temporary manager back").toBeUndefined();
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
