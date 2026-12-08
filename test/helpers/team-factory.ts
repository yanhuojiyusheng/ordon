/**
 * 强类型花名册工厂：只造数据、不起 rack，授权这类纯函数用例直接喂。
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

/** 两个部门各一个主管 + 一个工人/审查的最小花名册（纯内存对象，不落盘）。 */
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
			dm: { name: "dm", codename: "达摩", role: "manager", department: "docs", hiredAt: "", sessionFile: "", generation: 1 },
			dw: { name: "dw", codename: "小武", role: "worker", department: "docs", hiredAt: "", sessionFile: "", generation: 1 },
			cm: { name: "cm", codename: "查米", role: "manager", department: "core", hiredAt: "", sessionFile: "", generation: 1 },
			cw: { name: "cw", codename: "小查", role: "worker", department: "core", hiredAt: "", sessionFile: "", generation: 1 },
			cr: { name: "cr", codename: "审阅", role: "reviewer", department: "core", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
}

/** 往真实花名册落一批成员并保存。 */
export function buildSampleTeam(team: Team, paths: StewardPaths, inputs: SampleMemberInput[]): Member[] {
	const hired = hireMembers(team, paths, inputs);
	saveTeam(paths, team);
	return hired;
}

/** 无终端的测试直接批准实际生成的申请；小团队免审时使用入册结果。 */
export async function hireApproved(runtime: HireApprovalHost, inputs: HireInput[]): Promise<HireResult> {
	const result = await runtime.hire(inputs);
	const request = result.ok ? undefined : runtime.pendingApproval();
	return request ? runtime.approveHire(request.id) : result;
}
