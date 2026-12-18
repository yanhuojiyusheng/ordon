import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadApproval } from "../../src/team/approval.js";
import { departmentBy } from "../../src/team/department.js";
import { loadTeam } from "../../src/team/team.js";
import { approveHireForHost, type HiringHooks } from "../../src/workflow/roster/hiring.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { RuntimeHost } from "../../src/workflow/runtime-types.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";

/**
 * Legacy pending approval requests may persist `applicant.department` with outer whitespace
 * (e.g. " Research "). Parsing and the manager hire gate must normalize it to the canonical
 * department name; otherwise a legitimate manager hire is rejected during approval recheck.
 */
type RuntimeRosterAccess = {
	readonly host: RuntimeHost;
	readonly roster: { hiringHooks(): HiringHooks };
};

it("approving a legacy pending hire with a padded applicant department admits the member into the canonical department", async () => {
	const { dir, paths } = freshProject("approval-dept-normalization");
	writeFileSync(
		paths.team,
		`${JSON.stringify(
			{
				departments: [{ name: "Research", manager: "lead" }],
				members: {
					lead: { name: "lead", codename: "Lead", role: "manager", department: "Research", generation: 1 },
				},
			},
			null,
			"\t",
		)}\n`,
		"utf8",
	);
	writeFileSync(
		paths.approval,
		`${JSON.stringify(
			{
				version: 1,
				id: "hire-legacy-padded-applicant",
				kind: "hire",
				status: "pending",
				requestedAt: Date.now(),
				reason: "pending legacy request",
				first: false,
				members: [{ name: "w1", codename: "Wen", role: "worker", department: "Research" }],
				applicant: { name: "lead", generation: 1, department: " Research " },
			},
			null,
			"\t",
		)}\n`,
		"utf8",
	);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {}, onWarning: () => {} });
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setContext = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.say = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "" });
	rt.pool.insert = async () => "";
	trackRuntime(rt);

	const access = rt as unknown as RuntimeRosterAccess;
	const result = await approveHireForHost(access.host, access.roster.hiringHooks());

	expect(result.status, `a padded legacy applicant department must not reject the hire: ${result.message}`).not.toBe("rejected");
	expect(result.ok && result.status === "admitted", result.message).toBe(true);
	const team = loadTeam(paths);
	expect(team.members.w1?.department).toBe("Research");
	expect(departmentBy(team, "Research")?.members).toContain("w1");
	const approval = loadApproval(paths);
	expect(approval?.status).toBe("approved");
	expect(approval?.applicant?.department).toBe("Research");
});
