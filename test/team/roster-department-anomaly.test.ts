import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { alignDepartments, directReportsOf, departmentBy, departmentOf } from "../../src/team/department.js";
import { ensureDirs, loadTeam } from "../../src/team/team.js";
import { stewardPaths } from "../../src/project/paths.js";
import type { Member, Team } from "../../src/team/types.js";
import { upOf } from "../../src/prompts/roles.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

/**
 * Roster anomalies around departments must never leave a member unreachable:
 * - a member attached to a department whose card was dropped (invalid/duplicate) must fall back to boss-direct
 *   with a visible warning, otherwise it is neither boss-direct nor in any department (no superior, `talk` to boss denied);
 * - a vacant department with exactly one manager-role member must not self-appoint silently: that bypasses
 *   `appointManager`'s demote/rebind/previous lead chain, so the post stays vacant and a warning tells the user.
 */
const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function rawTeamFile(raw: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "steward-roster-anomaly-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(paths.team, `${JSON.stringify(raw, null, "\t")}\n`, "utf8");
	return paths;
}

const member = (name: string, role: "manager" | "worker", department: string) => ({
	name,
	codename: name,
	role,
	department,
	hiredAt: "2026-01-01T00:00:00.000Z",
	sessionFile: `members/${name}/session.jsonl`,
	generation: 1,
});

it("a member pointing at a dropped department falls back to boss direct with a warning and keeps other fields", () => {
	const paths = rawTeamFile({
		members: {
			w1: member("w1", "worker", "ghost"),
			lead: member("lead", "manager", "docs"),
		},
		// The only department card is unusable (no name), so "ghost" is dropped and lead's "docs" never existed either.
		departments: [{ manager: "lead" }],
	});
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings) as Team;

	expect(departmentOf(team.members.w1 as Member)).toBe("");
	expect(warnings.some((text) => text.includes('"w1"') && text.includes("ghost")), `a dangling department must warn: ${warnings.join(" | ")}`).toBe(true);
	// Only the department is cleared; identity fields stay untouched.
	const w1 = team.members.w1 as Member;
	expect([w1.role, w1.codename, w1.generation, w1.sessionFile]).toEqual(["worker", "w1", 1, join(paths.members, "w1", "session.jsonl")]);
	// Reachability: boss now lists it as a direct report and its superior is boss again.
	expect(directReportsOf(team, "boss").map((item) => item.name)).toContain("w1");
	expect(upOf(team, w1)).toBe("boss");
});

it("alignDepartments detaches a dangling department created in memory and reports the same warning", () => {
	const paths = rawTeamFile({ members: {}, departments: [] });
	const team = loadTeam(paths);
	const orphan = { ...(member("w9", "worker", "missing") as Member) };
	team.members.w9 = orphan;
	const warnings: string[] = [];
	alignDepartments(team, warnings);
	expect(orphan.department).toBe("");
	expect(warnings.some((text) => text.includes("missing")), `alignDepartments must warn: ${warnings.join(" | ")}`).toBe(true);
});

it("a vacant department with one manager-role member is not silently seated; a warning names the lead chain", () => {
	const paths = rawTeamFile({
		members: { lead: member("lead", "manager", "docs"), w1: member("w1", "worker", "docs") },
		departments: [{ name: "docs", manager: "" }],
	});
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings) as Team;

	expect(departmentBy(team, "docs")?.manager).toBe("");
	expect(team.members.lead?.role).toBe("manager");
	expect(
		warnings.some((text) => text.includes('"docs"') && text.includes("lead")),
		`the unseated manager must be reported, not silently seated: ${warnings.join(" | ")}`,
	).toBe(true);
});

it("the runtime forwards roster warnings to onWarning so the anomaly is visible", () => {
	const paths = rawTeamFile({ members: { w1: member("w1", "worker", "ghost") }, departments: [] });
	const seen: string[] = [];
	const runtime = new StewardRuntime({
		cwd: paths.projectRoot,
		deliverToBoss: () => {},
		onChange: () => {},
		onWarning: (message) => seen.push(message),
	});
	runtime.stop();
	expect(seen.some((text) => text.includes("ghost")), `onWarning must receive the roster anomaly: ${seen.join(" | ")}`).toBe(true);
});
