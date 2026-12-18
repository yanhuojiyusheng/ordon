import { expect, it } from "vitest";
import { fireMembers, hireMembers } from "../../src/team/team.ts";
import { freshProject } from "../helpers/fixture.ts";

it("batch fire: duplicate names are folded before firing so the member is removed once", () => {
	const { paths, team } = freshProject("fire-duplicates");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		{ name: "w2", codename: "Bea", role: "worker", department: "core" },
	]);

	const fired = fireMembers(team, paths, ["w1", "w1", "w2"]);

	expect(fired.map((member) => member.name), "each target is fired exactly once in first-seen order").toEqual(["w1", "w2"]);
	expect(team.members.w1, "w1 is removed").toBeUndefined();
	expect(team.members.w2, "w2 is removed").toBeUndefined();
	expect(team.retired?.w1, "duplicate names must not advance the generation twice").toBe(1);
	expect(team.departments[0]?.members, "the department index is cleared once").toEqual([]);
});

it("batch fire: a missing name rejects the whole deduplicated batch without partial deletion", () => {
	const { paths, team } = freshProject("fire-duplicates-atomic");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		{ name: "w2", codename: "Bea", role: "worker", department: "core" },
	]);

	expect(() => fireMembers(team, paths, ["w1", "w1", "ghost"]), "the unknown target fails preflight").toThrow(/unknown member: ghost/);
	expect(Object.keys(team.members).sort(), "no member is removed when preflight rejects the batch").toEqual(["w1", "w2"]);
	expect(team.retired?.w1, "failed preflight must not advance retirement").toBeUndefined();
	expect(team.tombstones?.w1, "failed preflight must not tombstone anyone").toBeUndefined();
	expect(team.departments[0]?.members, "the department index is untouched").toEqual(["w1", "w2"]);
});
