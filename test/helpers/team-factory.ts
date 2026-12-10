/**
 * Strongly-typed roster factory: it only builds data and never starts a rack, so pure-function cases like
 * authorization can be fed directly.
 */

import type { StewardPaths } from "../../src/project/paths.ts";
import type { Member, Role, Team } from "../../src/team/types.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import type { HireInput, HireResult } from "../../src/workflow/runtime-types.ts";

export interface HireApprovalHost {
	hire(inputs: HireInput[]): Promise<HireResult>;
	pendingApproval(): { id: string } | undefined;
	approveHire(requestId?: string): Promise<HireResult>;
}

export interface SampleMemberInput {
	name: string;
	codename?: string;
	role: Role;
	department: string;
}

/** Minimal roster with one manager plus one worker/reviewer per department (pure in-memory objects, nothing on disk). */
export function fixtureTeam(): Team {
	return {
		version: 1,
		createdAt: new Date().toISOString(),
		root: "/tmp/fixture",
		departments: [
			{ name: "docs", manager: "dm", members: ["dm", "dw"] },
			{ name: "core", manager: "cm", members: ["cm", "cw", "cr"] },
		],
		members: {
			dm: { name: "dm", codename: "Damo", role: "manager", department: "docs", hiredAt: "", sessionFile: "", generation: 1 },
			dw: { name: "dw", codename: "Wu", role: "worker", department: "docs", hiredAt: "", sessionFile: "", generation: 1 },
			cm: { name: "cm", codename: "Chami", role: "manager", department: "core", hiredAt: "", sessionFile: "", generation: 1 },
			cw: { name: "cw", codename: "Cha", role: "worker", department: "core", hiredAt: "", sessionFile: "", generation: 1 },
			cr: { name: "cr", codename: "Reviewer", role: "reviewer", department: "core", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
}

/** Persist a batch of members into the real roster and save it. */
export function buildSampleTeam(team: Team, paths: StewardPaths, inputs: SampleMemberInput[]): Member[] {
	const hired = hireMembers(team, paths, inputs);
	saveTeam(paths, team);
	return hired;
}

/** Terminal-less tests approve the generated request directly; when a small team is exempt from approval, use the enrolment result. */
export async function hireApproved(runtime: HireApprovalHost, inputs: HireInput[]): Promise<HireResult> {
	const result = await runtime.hire(inputs);
	const request = result.ok ? undefined : runtime.pendingApproval();
	return request ? runtime.approveHire(request.id) : result;
}
