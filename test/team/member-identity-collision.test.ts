import { expect, it } from "vitest";
import { TeamError, fireMembers, hireMember, hireMembers } from "../../src/team/team.ts";
import { freshProject } from "../helpers/fixture.ts";

/** Capture a thrown error (undefined when nothing was thrown). */
function captureThrow(fn: () => void): Error | undefined {
	try {
		fn();
		return undefined;
	} catch (error) {
		return error as Error;
	}
}

it("identity collision: hire rejects cross-collisions between id and codename of on-duty members", () => {
	const { paths, team } = freshProject("id-cross-active");
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);

	const idClash = captureThrow(() => hireMembers(team, paths, [{ name: "Ada", codename: "Max", role: "worker", department: "" }]));
	expect(idClash, "a new id equal to an existing codename must be rejected").toBeInstanceOf(TeamError);
	expect(idClash?.message).toMatch(/member id "Ada" is already the codename of active member w1/);

	const codeClash = captureThrow(() => hireMembers(team, paths, [{ name: "w2", codename: "w1", role: "worker", department: "" }]));
	expect(codeClash, "a new codename equal to an existing id must be rejected").toBeInstanceOf(TeamError);
	expect(codeClash?.message).toMatch(/codename "w1" is the id of on-duty member w1/);

	expect(Object.keys(team.members)).toEqual(["w1"]);
});

it("identity collision: batch hires reject internal id/codename cross-collisions atomically", () => {
	const { paths, team } = freshProject("id-cross-batch");

	const nameClash = captureThrow(() =>
		hireMembers(team, paths, [
			{ name: "a1", codename: "Ada", role: "worker", department: "" },
			{ name: "Ada", codename: "Max", role: "worker", department: "" },
		]),
	);
	expect(nameClash, "a batch member id equal to another batch member's codename must be rejected").toBeInstanceOf(TeamError);
	expect(nameClash?.message).toMatch(/member id "Ada" is already the codename of a1 in this batch/);

	const codeClash = captureThrow(() =>
		hireMembers(team, paths, [
			{ name: "b1", codename: "Bea", role: "worker", department: "" },
			{ name: "b2", codename: "b1", role: "worker", department: "" },
		]),
	);
	expect(codeClash, "a batch member codename equal to another batch member's id must be rejected").toBeInstanceOf(TeamError);
	expect(codeClash?.message).toMatch(/codename "b1" is the id of another member in this batch/);

	expect(Object.keys(team.members), "a refused batch must leave the roster empty").toHaveLength(0);
});

it("identity collision: fired member's id and codename are immediately reusable after permanent dismissal", () => {
	const { paths, team } = freshProject("id-cross-fired");
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	fireMembers(team, paths, ["w1"]);

	const reused = hireMembers(team, paths, [{ name: "Ada", codename: "Max", role: "worker", department: "" }])[0]!;
	expect(reused.name).toBe("Ada");
	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "Bea", role: "worker", department: "" }])[0]!;
	expect(rehired.generation).toBe(2);
});

it("identity collision: direct hireMember rejects cross-collisions too", () => {
	const { paths, team } = freshProject("id-cross-direct");
	hireMember(team, paths, { name: "w1", codename: "Ada", role: "worker", department: "" });
	const direct = captureThrow(() => hireMember(team, paths, { name: "w2", codename: "w1", role: "worker", department: "" }));
	expect(direct, "direct hireMember must not bypass codename-vs-id collision checks").toBeInstanceOf(TeamError);
	expect(direct?.message).toMatch(/codename "w1" is the id of on-duty member w1/);
	expect(Object.keys(team.members)).toEqual(["w1"]);
});

it("identity collision: self-equal id/codename remains allowed", () => {
	const { paths, team } = freshProject("id-cross-control");
	hireMembers(team, paths, [
		{ name: "w1", codename: "w1", role: "worker", department: "" },
		{ name: "w2", role: "worker", department: "" },
	]);
	expect(team.members.w1?.codename, "explicit self-equal codename stays allowed").toBe("w1");
	expect(team.members.w2?.codename, "omitted codename still defaults to the id").toBe("w2");
});
