import { expect, it } from "vitest";
import { existsSync, mkdirSync } from "node:fs";
import { statusFile } from "../../src/project/paths.ts";
import { fireMembers, hireMembers } from "../../src/team/team.ts";
import { freshProject } from "../helpers/fixture.ts";

it("fire: an EISDIR status path must not abort the firing and must stay visible", () => {
	const { paths, team } = freshProject("fire-status-eisdir");
	hireMembers(team, paths, [{ name: "w1", codename: "Won", role: "worker", department: "" }]);
	const status = statusFile(paths, "w1", team.members.w1!.generation ?? 1, team.members.w1!.sessionFile);
	// A directory at the status path makes writeFileSync fail with EISDIR; cleanup is not the firing's contract.
	mkdirSync(status, { recursive: true });

	const warnings: string[] = [];
	const fired = fireMembers(team, paths, ["w1"], warnings);

	expect(fired.map((member) => member.name), "the member must still be fired").toEqual(["w1"]);
	expect(team.members.w1, "the roster entry must be removed").toBeUndefined();
	expect(team.retired?.w1, "the retired generation must be recorded").toBe(1);
	expect(warnings.join("\n"), "the cleanup failure must stay visible").toContain("failed to clear status");
	expect(warnings.join("\n"), "the warning must name the actual filesystem error").toContain("EISDIR");
	expect(existsSync(status), "a failed cleanup must leave the path untouched").toBe(true);
});
