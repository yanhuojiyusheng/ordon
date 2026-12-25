import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { docToolsOfRow, roleRowOf } from "../../scripts/check-docs-lib.mjs";
import { statusFile } from "../../src/project/paths.ts";
import { ROLE_TOOLS } from "../../src/rack/rack-protocol.ts";
import { assertDepartmentName, checkDepartments, createDepartment, departmentBy } from "../../src/team/department.ts";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

describe("department-control-chars", () => {
	/**
	 * Regression for BUG-18: `assertDepartmentName` only rejected `[\r\n\t]`, letting C0/C1 control characters (ESC, OSC,
	 * DEL, ...) into department names that are later spliced into terminal notices — unlike `assertCodename`, which blocks them.
	 */

	it("assertDepartmentName rejects C0/C1 control characters such as ESC, OSC, BEL and DEL", () => {
		const cases = ["esc\u001b[2J", "osc\u009d0;title", "bell\u0007", "del\u007f", "nul\u0000", "c1\u0085"];
		for (const name of cases) {
			expect(() => assertDepartmentName(name), `control characters in ${JSON.stringify(name)} must be rejected`).toThrow(
				/control characters/,
			);
		}
	});

	it("assertDepartmentName still accepts printable non-ASCII and emoji department names", () => {
		expect(assertDepartmentName(" Café ")).toBe("Café");
		expect(assertDepartmentName("R&D 🚀")).toBe("R&D 🚀");
	});
});

describe("department-pool-name-collision", () => {
	describe("Department names stay exclusive with pool names", () => {
		it("createDepartment, checkDepartments and hireMembers reject a new department named after an existing pool", () => {
			const { paths, team } = freshProject("dept-pool-name");
			hireMembers(team, paths, [
				{ name: "w1", codename: "W1", role: "worker", department: "" },
				{ name: "m1", codename: "M1", role: "manager", department: "" },
			]);
			team.pools = [
				{ name: "shared", role: "worker", department: "", members: ["w1"], createdAt: new Date().toISOString() },
			];
			alignPools(team);
			saveTeam(paths, team);
			expect(poolBy(team, "shared")).toBeDefined();

			expect(() => createDepartment(team, paths, { name: "shared", manager: "m1" })).toThrow(/pool/);
			expect(departmentBy(team, "shared")).toBeUndefined();

			const checked = checkDepartments(team, [{ name: "w2", role: "worker", department: "shared" }]);
			expect(checked.ok).toBe(false);
			if (!checked.ok) expect(checked.reason).toContain("pool");

			expect(() =>
				hireMembers(team, paths, [{ name: "w2", codename: "W2", role: "worker", department: "shared" }]),
			).toThrow(/pool/);
			expect(team.members.w2).toBeUndefined();
			expect(departmentBy(team, "shared")).toBeUndefined();

			// Distinct names still succeed on both sides.
			const created = createDepartment(team, paths, { name: "eng", manager: "m1" });
			expect(created.name).toBe("eng");
			const valid = checkDepartments(team, [{ name: "w2", role: "worker", department: "eng" }]);
			expect(valid.ok).toBe(true);
		});
	});
});

describe("fire-duplicates", () => {
	it("batch fire: duplicate names are folded before firing so the member is removed once", () => {
		const { paths, team } = freshProject("fire-duplicates");
		hireMembers(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Bea", role: "worker", department: "core" },
		]);

		const fired = fireMembers(team, paths, ["w1", "w1", "w2"]);

		expect(fired.map((member) => member.name), "each target is fired exactly once in first-seen order").toEqual(["w1", "w2"]);
		expect(team.members.w1, "w1 is removed").toBeUndefined();
		expect(team.members.w2, "w2 is removed").toBeUndefined();
		expect(team.retired?.w1, "duplicate names must not advance the generation twice").toBe(1);
		expect(team.departments[0]?.members, "the department index is cleared once").toEqual([]);
	});

	it("batch fire: a missing name rejects the whole deduplicated batch without partial deletion", () => {
		const { paths, team } = freshProject("fire-duplicates-atomic");
		hireMembers(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Bea", role: "worker", department: "core" },
		]);

		expect(() => fireMembers(team, paths, ["w1", "w1", "ghost"]), "the unknown target fails preflight").toThrow(/unknown member: ghost/);
		expect(Object.keys(team.members).sort(), "no member is removed when preflight rejects the batch").toEqual(["w1", "w2"]);
		expect(team.retired?.w1, "failed preflight must not advance retirement").toBeUndefined();
		expect(team.tombstones?.w1, "failed preflight must not tombstone anyone").toBeUndefined();
		expect(team.departments[0]?.members, "the department index is untouched").toEqual(["w1", "w2"]);
	});
});

describe("fire-status-cleanup", () => {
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
});

describe("parent-order", () => {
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
		return { paths, rt, bossHire: createHireTool(() => rt) };
	}

	it("hire batch: a new sub-department's manager-only parentDepartment works regardless of member order", async () => {
		for (const order of ["manager-first", "worker-first"] as const) {
			const { paths, rt, bossHire } = setup(`parent-order-${order}`);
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
			const res = await rt.hire(members);
			expect(res.ok, `${order}: ${res.message}`).toBe(true);

			const team = loadTeam(paths);
			expect(departmentBy(team, "frontend")?.parent, order).toBe("research");
			expect(departmentBy(team, "frontend")?.manager, order).toBe("fe_lead");
			expect(team.members.fe_w1?.department, order).toBe("frontend");
		}
	});

	it("hire batch: conflicting parentDepartment values for the same new sub-department are still rejected in either order", async () => {
		for (const order of ["manager-first", "worker-first"] as const) {
			const { paths, rt, bossHire } = setup(`parent-conflict-${order}`);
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
			const res = await rt.hire(members);
			expect(res.ok, order).toBe(false);
			expect(res.message, order).toContain("differs within the same batch");
			expect(departmentBy(loadTeam(paths), "frontend"), order).toBeUndefined();
		}
	});
});

describe("role-tools-contract", () => {
	type DocRole = "manager" | "worker" | "reviewer" | "explorer";

	const root = fileURLToPath(new URL("../..", import.meta.url));

	/** Parse the tool cell of a doc's role row (shared with check:docs to support both compact and backtick-formatted tables). */
	const docToolsOf = (doc: string, role: DocRole): Set<string> => {
		const row = roleRowOf(readFileSync(join(root, doc), "utf8"), role);
		expect(row, `${doc} must keep a ${role} role-tool row`).toBeTruthy();
		return docToolsOfRow(row);
	};

	describe("role tool contract", () => {
		// Bidirectional exactness: docs must list precisely what ROLE_TOOLS withholds/provides, so a stale extra
		// entry (e.g. worktree on worker, board on reviewer) fails just as loudly as a missing one.
		const docs = ["README.md", "docs/DESIGN.md"];
		const roles: DocRole[] = ["manager", "worker", "reviewer", "explorer"];
		for (const doc of docs) {
			for (const role of roles) {
				it(`${doc}: the ${role} role-tool row exactly matches ROLE_TOOLS.${role}`, () => {
					const documented = docToolsOf(doc, role);
					const code = new Set(ROLE_TOOLS[role]);
					const missing = [...code].filter((tool) => !documented.has(tool));
					const extra = [...documented].filter((tool) => !code.has(tool));
					expect(missing, `${doc} is missing ${missing.join(", ")} for ${role}`).toEqual([]);
					expect(extra, `${doc} lists tools absent from ROLE_TOOLS for ${role}: ${extra.join(", ")}`).toEqual([]);
				});
			}
		}
	});
});
