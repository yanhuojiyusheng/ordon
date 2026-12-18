import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createDeptTool as createBossDeptTool } from "../../src/tools/boss/dept.ts";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.ts";
import { createMemberDeptTool } from "../../src/tools/member/dept.ts";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { initGitRepo, rtOf } from "./_task-model-fixture.ts";

const TOOL_CTX = {} as ExtensionToolContext;

describe("atomic bulk reorganization: dept(create, hireManager) and hire(departments[].existingMembers)", () => {
	it("Boss dept({ action: 'create', hireManager, members }) hires manager + moves existing staff atomically, and fails upfront without orphan hires", async () => {
		const dir = initGitRepo("steward-dept-hiremgr-boss-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const deptTool = createBossDeptTool(() => rawRt);

		try {
			// Mutually exclusive manager + hireManager -> refused
			const bothErr = await deptTool.execute(
				"d0",
				{ action: "create", name: "Quality", manager: "chen", hireManager: { name: "jia" } },
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(bothErr.isError).toBe(true);

			// Bad member in members[] -> fails upfront BEFORE hiring jia (zero orphan manager)
			const badMove = await deptTool.execute(
				"d1",
				{
					action: "create",
					name: "Quality",
					hireManager: { name: "jia", codename: "Jia" },
					members: ["chen", "ghost"],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(badMove.isError).toBe(true);
			expect(loadTeam(paths).members.jia).toBeUndefined();

			// Temporary department with non-temporary existing member -> fails upfront BEFORE hiring jia
			const tempMismatch = await deptTool.execute(
				"d2",
				{
					action: "create",
					name: "TempQA",
					temporary: true,
					hireManager: { name: "jia", codename: "Jia" },
					members: ["chen"],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(tempMismatch.isError).toBe(true);
			expect(loadTeam(paths).members.jia).toBeUndefined();

			// Valid atomic create: hires jia as manager and moves chen + qing in one call
			const okRes = await deptTool.execute(
				"d3",
				{
					action: "create",
					name: "Quality",
					hireManager: { name: "jia", codename: "Jia" },
					members: ["chen", "qing"],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(okRes.isError).not.toBe(true);
			const after = loadTeam(paths);
			expect(after.members.jia?.role).toBe("manager");
			expect(after.members.jia?.department).toBe("Quality");
			expect(after.members.chen?.department).toBe("Quality");
			expect(after.members.qing?.department).toBe("Quality");
			expect(after.departments.find((d) => d.name === "Quality")?.manager).toBe("jia");
		} finally {
			await rt.stopAndWait();
		}
	});

	it("Boss hire({ departments: [{ ..., existingMembers }] }) hires new staff and moves existing members in one call with upfront validation", async () => {
		const dir = initGitRepo("steward-hire-existing-boss-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const hireTool = createBossHireTool(() => rawRt);

		try {
			// Invalid existingMembers rejects before hiring anyone
			const bad = await hireTool.execute(
				"h1",
				{
					departments: [
						{
							name: "Quality",
							manager: { name: "jia", codename: "Jia" },
							existingMembers: ["chen", "missing"],
						},
					],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(bad.isError).toBe(true);
			expect(loadTeam(paths).members.jia).toBeUndefined();

			// Valid batch: hires manager jia + reviewer yu, and pulls existing chen + qing into Quality
			const ok = await hireTool.execute(
				"h2",
				{
					departments: [
						{
							name: "Quality",
							manager: { name: "jia", codename: "Jia" },
							members: [{ name: "yu", codename: "Yu", role: "reviewer" }],
							existingMembers: ["chen", "qing"],
						},
					],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(ok.isError).not.toBe(true);
			const after = loadTeam(paths);
			expect(after.members.jia?.department).toBe("Quality");
			expect(after.members.yu?.department).toBe("Quality");
			expect(after.members.chen?.department).toBe("Quality");
			expect(after.members.qing?.department).toBe("Quality");
		} finally {
			await rt.stopAndWait();
		}
	});

	it("Sitting manager supports both dept(create, hireManager, members) and hire(departments[].existingMembers) via member RPC", async () => {
		const dir = initGitRepo("steward-mgr-reorg-rpc-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "eng" },
			{ name: "w1", codename: "W1", role: "worker", department: "eng" },
			{ name: "w2", codename: "W2", role: "worker", department: "eng" },
			{ name: "outsider", codename: "Out", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rawRt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => {},
		});
		rawRt.updateConfig({ maxDepartmentDepth: 3 });
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};

		const leadActor = { name: "lead", generation: 1 };
		const memberDept = createMemberDeptTool(
			1,
			() => false,
			(req) => rt.delivery.handleMemberRpc(leadActor, req),
		);
		const memberHire = createMemberHireTool(
			1,
			() => false,
			(req) => rt.delivery.handleMemberRpc(leadActor, req),
		);

		try {
			// Out-of-scope member rejected upfront without hiring submgr1
			const outOfScope = await memberDept.execute(
				"md1",
				{
					action: "create",
					name: "Backend",
					hireManager: { name: "submgr1", codename: "Sub1" },
					members: ["outsider"],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(outOfScope.isError).toBe(true);
			expect(loadTeam(paths).members.submgr1).toBeUndefined();

			// Manager dept(create, hireManager, members) succeeds
			const created = await memberDept.execute(
				"md2",
				{
					action: "create",
					name: "Backend",
					hireManager: { name: "submgr1", codename: "Sub1" },
					members: ["w1"],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(created.isError).not.toBe(true);
			const afterDept = loadTeam(paths);
			expect(afterDept.members.submgr1?.role).toBe("manager");
			expect(afterDept.members.submgr1?.department).toBe("Backend");
			expect(afterDept.members.w1?.department).toBe("Backend");
			expect(afterDept.departments.find((d) => d.name === "Backend")?.parent).toBe("eng");

			// Manager hire(departments[].existingMembers) creates another sub-department and moves w2
			const hired = await memberHire.execute(
				"mh1",
				{
					departments: [
						{
							name: "Frontend",
							manager: { name: "submgr2", codename: "Sub2" },
							existingMembers: ["w2"],
						},
					],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(hired.isError).not.toBe(true);
			const afterHire = loadTeam(paths);
			expect(afterHire.members.submgr2?.department).toBe("Frontend");
			expect(afterHire.members.w2?.department).toBe("Frontend");
			expect(afterHire.departments.find((d) => d.name === "Frontend")?.parent).toBe("eng");
		} finally {
			await rt.stopAndWait();
		}
	});

	it("dept(create, hireManager) preflights implicit temporary departments and explorer uniqueness without orphan writes", async () => {
		const dir = initGitRepo("steward-dept-hiremgr-preflight-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
			{ name: "lead", codename: "Lead", role: "manager", department: "Other" },
			{ name: "nova", codename: "Nova", role: "explorer", department: "Other" },
		]);
		saveTeam(paths, team);

		const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};

		try {
			// A temporary manager makes a fresh department implicitly temporary: a standing moved-in member must be refused before hiring.
			const tempMgr = await rawRt.createDepartmentWithHiredManager(
				"TempQA",
				{ name: "jia", codename: "Jia", temporary: true },
				{ members: ["chen"] },
			);
			expect(tempMgr.ok).toBe(false);
			let after = loadTeam(paths);
			expect(after.members.jia).toBeUndefined();
			expect(after.departments.some((d) => d.name === "TempQA")).toBe(false);
			expect(after.members.chen?.department).toBe("");

			// Two explorers moved into one new department fail upfront before the manager hire commits.
			const dupExplorer = await rawRt.createDepartmentWithHiredManager(
				"Quality",
				{ name: "jia", codename: "Jia" },
				{ members: ["qing", "nova"] },
			);
			expect(dupExplorer.ok).toBe(false);
			expect(dupExplorer.message).toMatch(/explorer/i);
			after = loadTeam(paths);
			expect(after.members.jia).toBeUndefined();
			expect(after.departments.some((d) => d.name === "Quality")).toBe(false);
			expect(after.members.qing?.department).toBe("");
			expect(after.members.nova?.department).toBe("Other");
		} finally {
			await rt.stopAndWait();
		}
	});

	it("hire(departments[].existingMembers) preflights unknown targets, implicit temporary departments, and explorer conflicts atomically", async () => {
		const dir = initGitRepo("steward-hire-existing-preflight-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
			{ name: "lead", codename: "Lead", role: "manager", department: "Other" },
			{ name: "nova", codename: "Nova", role: "explorer", department: "Other" },
			{ name: "qlead", codename: "Qlead", role: "manager", department: "Quality" },
			{ name: "old", codename: "Old", role: "explorer", department: "Quality" },
		]);
		saveTeam(paths, team);

		const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const hireTool = createBossHireTool(() => rawRt);

		try {
			// Unknown target department is rejected before hiring anyone.
			const unknown = await rawRt.hireWithExistingMoves(
				[{ name: "newbie", codename: "Newbie", role: "worker", department: "" }],
				[{ department: "Ghost", members: ["chen"] }],
			);
			expect(unknown.ok).toBe(false);
			expect(unknown.message).toMatch(/No department "Ghost"/);
			let after = loadTeam(paths);
			expect(after.members.newbie).toBeUndefined();
			expect(after.members.chen?.department).toBe("");

			// Implicit temporary department from a temporary manager refuses a standing existing member before hiring.
			const tempMgr = await hireTool.execute(
				"h-temp",
				{
					departments: [
						{
							name: "TempQA",
							manager: { name: "jia", codename: "Jia", temporary: true },
							existingMembers: ["chen"],
						},
					],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(tempMgr.isError).toBe(true);
			after = loadTeam(paths);
			expect(after.members.jia).toBeUndefined();
			expect(after.departments.some((d) => d.name === "TempQA")).toBe(false);
			expect(after.members.chen?.department).toBe("");

			// Existing target explorer + moved-in explorer fails before the new hire commits.
			const existingClash = await rawRt.hireWithExistingMoves(
				[{ name: "newbie", codename: "Newbie", role: "worker", department: "Quality" }],
				[{ department: "Quality", members: ["qing"] }],
			);
			expect(existingClash.ok).toBe(false);
			expect(existingClash.message).toMatch(/explorer/i);
			after = loadTeam(paths);
			expect(after.members.newbie).toBeUndefined();
			expect(after.members.qing?.department).toBe("");

			// Same-batch new explorer + moved-in explorer fails before hiring manager/member.
			const batchClash = await hireTool.execute(
				"h-batch",
				{
					departments: [
						{
							name: "NewQA",
							manager: { name: "jia", codename: "Jia" },
							members: [{ name: "ex", codename: "Ex", role: "explorer" }],
							existingMembers: ["qing"],
						},
					],
				},
				undefined,
				undefined,
				TOOL_CTX,
			);
			expect(batchClash.isError).toBe(true);
			after = loadTeam(paths);
			expect(after.members.jia).toBeUndefined();
			expect(after.members.ex).toBeUndefined();
			expect(after.departments.some((d) => d.name === "NewQA")).toBe(false);

			// Two moved-in explorers into the same target department fail before hiring.
			const movesClash = await rawRt.hireWithExistingMoves(
				[{ name: "jia", codename: "Jia", role: "manager", department: "NewQA2" }],
				[{ department: "NewQA2", members: ["qing", "nova"] }],
			);
			expect(movesClash.ok).toBe(false);
			expect(movesClash.message).toMatch(/explorer/i);
			after = loadTeam(paths);
			expect(after.members.jia).toBeUndefined();
			expect(after.departments.some((d) => d.name === "NewQA2")).toBe(false);
			expect(after.members.qing?.department).toBe("");
			expect(after.members.nova?.department).toBe("Other");
		} finally {
			await rt.stopAndWait();
		}
	});

	it("post-hire move failures return an explicit error instead of warning-success", async () => {
		const dir = initGitRepo("steward-reorg-move-failure-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "chen", codename: "Chen", role: "reviewer", department: "" }]);
		saveTeam(paths, team);

		const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};

		const roster = (rawRt as unknown as {
			roster: {
				moveMembers: (
					department: string,
					members: string[],
					options?: { actor?: string },
				) => Promise<{ ok: boolean; message: string; moved?: string[] }>;
			};
		}).roster;
		const originalMove = roster.moveMembers.bind(roster);
		try {
			roster.moveMembers = async () => ({ ok: false, message: "simulated move failure" });

			const bulk = await rawRt.hireWithExistingMoves(
				[{ name: "jia", codename: "Jia", role: "manager", department: "Quality" }],
				[{ department: "Quality", members: ["chen"] }],
			);
			expect(bulk.ok).toBe(false);
			expect(bulk.status).toBe("error");
			expect(bulk.message).toMatch(/Failed to move existing members/);

			const created = await rawRt.createDepartmentWithHiredManager(
				"Quality2",
				{ name: "jia2", codename: "Jia2" },
				{ members: ["chen"] },
			);
			expect(created.ok).toBe(false);
			expect(created.status).toBe("error");
			expect(created.message).toMatch(/Failed to move existing members/);
		} finally {
			roster.moveMembers = originalMove;
			await rt.stopAndWait();
		}
	});
});
