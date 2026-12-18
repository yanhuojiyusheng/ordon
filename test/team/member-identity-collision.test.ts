import { expect, it } from "vitest";
import type { RecallEntry } from "../../src/team/types.ts";
import { TeamError, addRecall, fireMembers, hireMember, hireMembers, restoreMember } from "../../src/team/team.ts";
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

function archived(name: string, codename: string): RecallEntry {
	return {
		name,
		member: { name, codename, role: "worker", department: "", generation: 1, hiredAt: "", sessionFile: "" },
		firedAt: Date.now() - 1000,
		deadline: Date.now() + 60_000,
		reason: "fire",
	};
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

it("identity collision: hire rejects cross-collisions with recalled members, while same-name rehire still succeeds", () => {
	const { paths, team } = freshProject("id-cross-recall");
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	const fired = fireMembers(team, paths, ["w1"])[0]!;
	addRecall(team, fired, "fire");

	const idClash = captureThrow(() => hireMembers(team, paths, [{ name: "Ada", codename: "Max", role: "worker", department: "" }]));
	expect(idClash, "a new id equal to a recalled member's codename must be rejected").toBeInstanceOf(TeamError);
	expect(idClash?.message).toMatch(/member id "Ada" is the codename of suspended member w1/);

	const codeClash = captureThrow(() => hireMembers(team, paths, [{ name: "w2", codename: "w1", role: "worker", department: "" }]));
	expect(codeClash, "a new codename equal to a recalled member's id must be rejected").toBeInstanceOf(TeamError);
	expect(codeClash?.message).toMatch(/codename "w1" is the id of suspended member w1/);

	expect(Object.keys(team.members), "refused hires must not touch the roster").toHaveLength(0);
	expect(team.recalls?.some((entry) => entry.name === "w1"), "refused hires must leave the recall entry intact").toBe(true);

	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "Max", role: "worker", department: "" }])[0]!;
	expect(rehired.name, "same-name rehire replaces the recalled occupant").toBe("w1");
	expect(team.recalls?.some((entry) => entry.name === "w1") ?? false, "same-name rehire clears the old recall entry").toBe(false);
});

it("identity collision: recall rejects cross-collisions with on-duty members in both directions", () => {
	const { paths, team } = freshProject("id-cross-restore");
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);

	const idEntry = archived("Ada", "Max");
	team.recalls = [idEntry];
	const idError = captureThrow(() => restoreMember(team, idEntry));
	expect(idError, "recalling a member whose id equals an active codename must be rejected").toBeInstanceOf(TeamError);
	expect(idError?.message).toMatch(/member id "Ada" is already the codename of on-duty member w1/);
	expect(team.recalls?.some((entry) => entry.name === "Ada"), "a refused recall must keep the recall entry").toBe(true);

	const codeEntry = archived("w2", "w1");
	team.recalls = [codeEntry];
	const codeError = captureThrow(() => restoreMember(team, codeEntry));
	expect(codeError, "recalling a member whose codename equals an active id must be rejected").toBeInstanceOf(TeamError);
	expect(codeError?.message).toMatch(/codename "w1" is the id of on-duty member w1/);
	expect(team.recalls?.some((entry) => entry.name === "w2"), "a refused recall must keep the recall entry").toBe(true);

	expect(Object.keys(team.members)).toEqual(["w1"]);
});

it("identity collision: direct hireMember rejects cross-collisions too", () => {
	const { paths, team } = freshProject("id-cross-direct");
	hireMember(team, paths, { name: "w1", codename: "Ada", role: "worker", department: "" });
	const direct = captureThrow(() => hireMember(team, paths, { name: "w2", codename: "w1", role: "worker", department: "" }));
	expect(direct, "direct hireMember must not bypass codename-vs-id collision checks").toBeInstanceOf(TeamError);
	expect(direct?.message).toMatch(/codename "w1" is the id of on-duty member w1/);
	expect(Object.keys(team.members)).toEqual(["w1"]);
});

it("identity collision: self-equal id/codename and ordinary recall remain allowed", () => {
	const { paths, team } = freshProject("id-cross-control");
	hireMembers(team, paths, [
		{ name: "w1", codename: "w1", role: "worker", department: "" },
		{ name: "w2", role: "worker", department: "" },
	]);
	expect(team.members.w1?.codename, "explicit self-equal codename stays allowed").toBe("w1");
	expect(team.members.w2?.codename, "omitted codename still defaults to the id").toBe("w2");

	const entry = archived("w3", "Max");
	team.recalls = [entry];
	const restored = restoreMember(team, entry);
	expect(restored.name).toBe("w3");
	expect(team.members.w3?.codename).toBe("Max");
});
