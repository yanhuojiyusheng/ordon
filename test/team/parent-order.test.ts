import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { loadTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

const dummyCtx = {} as ExtensionToolContext;

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

function setup(tag: string) {
	const { dir, paths } = freshProject(tag);
	const rt = new StewardRuntime({
		cwd: dir,
		requestHireApproval: async () => true,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	const internal = rt as unknown as {
		pool: {
			rebindRole: () => Promise<boolean>;
			say: () => Promise<boolean>;
			setContext: () => Promise<void>;
		};
	};
	internal.pool.rebindRole = async () => true;
	internal.pool.say = async () => true;
	internal.pool.setContext = async () => {};
	trackRuntime(rt);
	return { paths, bossHire: createHireTool(() => rt) };
}

it("hire batch: a new sub-department's manager-only parentDepartment works regardless of member order", async () => {
	for (const order of ["manager-first", "worker-first"] as const) {
		const { paths, bossHire } = setup(`parent-order-${order}`);
		const rootRes = await bossHire.execute(
			`root-${order}`,
			{ departments: [{ name: "research", manager: { name: "rd_lead", codename: "Joel" } }] },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(rootRes.isError, textOf(rootRes)).toBeFalsy();

		const manager = {
			name: "fe_lead",
			codename: "Ann",
			role: "manager" as const,
			department: "frontend",
			parentDepartment: "research",
		};
		const worker = { name: "fe_w1", codename: "Luna", role: "worker" as const, department: "frontend" };
		const members = order === "manager-first" ? [manager, worker] : [worker, manager];
		const res = await bossHire.execute(`sub-${order}`, { members }, undefined, undefined, dummyCtx);
		expect(res.isError, `${order}: ${textOf(res)}`).toBeFalsy();

		const team = loadTeam(paths);
		expect(departmentBy(team, "frontend")?.parent, order).toBe("research");
		expect(departmentBy(team, "frontend")?.manager, order).toBe("fe_lead");
		expect(team.members.fe_w1?.department, order).toBe("frontend");
	}
});

it("hire batch: conflicting parentDepartment values for the same new sub-department are still rejected in either order", async () => {
	for (const order of ["manager-first", "worker-first"] as const) {
		const { paths, bossHire } = setup(`parent-conflict-${order}`);
		const rootsRes = await bossHire.execute(
			`roots-${order}`,
			{
				departments: [
					{ name: "research", manager: { name: "rd_lead", codename: "Joel" } },
					{ name: "quality", manager: { name: "qa_lead", codename: "Cole" } },
				],
			},
			undefined,
			undefined,
			dummyCtx,
		);
		expect(rootsRes.isError, textOf(rootsRes)).toBeFalsy();

		const manager = {
			name: "fe_lead",
			codename: "Ann",
			role: "manager" as const,
			department: "frontend",
			parentDepartment: "research",
		};
		const worker = {
			name: "fe_w1",
			codename: "Luna",
			role: "worker" as const,
			department: "frontend",
			parentDepartment: "quality",
		};
		const members = order === "manager-first" ? [manager, worker] : [worker, manager];
		const res = await bossHire.execute(`conflict-${order}`, { members }, undefined, undefined, dummyCtx);
		expect(res.isError, order).toBe(true);
		expect(textOf(res), order).toContain("differs within the same batch");
		expect(departmentBy(loadTeam(paths), "frontend"), order).toBeUndefined();
	}
});
