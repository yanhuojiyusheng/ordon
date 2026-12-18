import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam, writeDepartmentBoard } from "../../src/team/team.js";
import type { Member } from "../../src/team/types.js";
import { createMemberTools } from "../../src/tools/member/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

/** Captured bindRole identity for one member (the subset the rack forwards into createMemberTools). */
type BoundIdentity = { name: string; up?: string; department?: string; parentDepartment?: string };
/** Pool methods the case wraps to observe wire()'s binding without spawning rack children. */
type PoolHooks = {
	bindRole: (
		name: string,
		role: string,
		prompt?: string,
		identity?: { codename?: string; up?: string; department?: string; parentDepartment?: string },
	) => void;
	setContext: (name: string, context: unknown) => Promise<void>;
};
/** Minimal shape of the private wire() entry point under test. */
type WireHost = { wire(member: Member): void };
/** Minimal view of the report tool's model-facing contract. */
type ReportToolView = { name?: string; description?: string; promptSnippet?: string };

it("workflow/member-wire-department-normalization: legacy whitespace department binds trimmed department/parentDepartment and keeps nested manager report docs", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-wire-dept-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Corey", role: "manager", department: "Core" },
			{ name: "m2", codename: "Rita", role: "manager", department: "Research" },
			{ name: "w1", codename: "Wren", role: "worker", department: "Research" },
		]);
		team.departments = [
			{ name: "Core", manager: "m1", members: ["m1"] },
			{ name: "Research", parent: "Core", manager: "m2", members: ["m2", "w1"] },
		];
		// Legacy roster on disk: the department table uses the canonical name, while the member still carries surrounding whitespace.
		team.members.m2!.department = " Research ";
		saveTeam(paths, team);
		writeDepartmentBoard(paths, "Core", "Global core board");
		writeDepartmentBoard(paths, "Research", "Research team board");

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound: BoundIdentity[] = [];
		const contexts: Array<{ name: string; context: unknown }> = [];
		const pool = rt.pool as unknown as PoolHooks;
		const originalBindRole = pool.bindRole.bind(pool);
		pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up, department: identity?.department, parentDepartment: identity?.parentDepartment });
			originalBindRole(name, role, prompt, identity);
		};
		pool.setContext = async (name, context) => {
			contexts.push({ name, context });
		};
		try {
			const manager = rt.team.members.m2;
			expect(manager?.department, "reloading legacy data should keep the raw whitespace department to reproduce the bug").toBe(
				" Research ",
			);
			expect(rt.team.departments.find((dept) => dept.name === "Research")?.manager, "m2 should still be seated in Research").toBe("m2");

			(rt as unknown as WireHost).wire(manager!);

			const identity = bound.filter((entry) => entry.name === "m2").at(-1);
			expect(identity?.up, "nested manager superior should resolve to the parent department manager").toBe("m1");
			expect(identity?.department, "bindRole department should be the canonical trimmed department").toBe("Research");
			expect(identity?.parentDepartment, "bindRole parentDepartment should resolve through the trimmed department").toBe("Core");

			const reportTool = (createMemberTools(
				["report"],
				manager!.generation ?? 1,
				manager!.role,
				identity?.department,
				() => true,
				() => undefined,
				undefined,
				undefined,
				identity?.parentDepartment,
			) as unknown as ReportToolView[]).find((tool) => tool.name === "report");
			expect(reportTool?.description).toContain('to the "Core" manager or task assigner');
			expect(reportTool?.promptSnippet).toBe('Report mid-task progress or blockers to the "Core" manager or assigner.');

			const context = rt.memberContextOf("m2", false);
			expect(context?.state).toContain("[STEWARD ACTIVE role=manager dept=Research tasks=0]");
			expect(context?.state).toContain("This department board (Research):");
			expect(context?.state).toContain("Research team board");
			expect(context?.state).toContain('Superior board (superior "Core" board):');
			expect(context?.state).toContain("Global core board");
			expect(contexts.filter((entry) => entry.name === "m2").at(-1)?.context).toEqual(context);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
