import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { departmentBy, moveInto, moveMemberToDirect } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam, TeamError } from "../../src/team/team.js";
import { flattenHireParams } from "../../src/tools/hire-schema.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { trackRuntime } from "../helpers/fixture.js";
import { initGitRepo, rtOf } from "../workflow/_task-model-fixture.js";

/**
 * Temporary explorers are exempt from the per-scope explorer uniqueness rule on the hiring path
 * (`validateHireMembers` ignores both existing and incoming `temporary === true` explorers), and
 * `restoreMember` applies the same exemption. The move/carry paths (`moveInto`, `moveMemberToDirect`
 * and `validateExistingDepartmentMoves`) must agree: temporary explorers may coexist with each
 * other and with a permanent explorer, while permanent explorers stay mutually exclusive per scope.
 */
const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function freshTeam(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { paths, team: loadTeam(paths) };
}

/**
 * Roster used by the runtime cases:
 * - dept "eng": permanent explorer s1 + temporary explorer t2
 * - dept "qa": temporary explorer t3 only
 * - dept "other": permanent explorer p3
 * - boss-direct tier: permanent explorer p1 + temporary explorer t1
 */
function seedRuntime(prefix: string) {
	const dir = initGitRepo(prefix);
	dirs.push(dir);
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "le", codename: "Lin", role: "manager", department: "eng" },
		{ name: "lq", codename: "Quinn", role: "manager", department: "qa" },
		{ name: "lo", codename: "Owen", role: "manager", department: "other" },
		{ name: "s1", codename: "Echo", role: "explorer", department: "eng" },
		{ name: "t2", codename: "Nova", role: "explorer", department: "eng", temporary: true },
		{ name: "t3", codename: "Iris", role: "explorer", department: "qa", temporary: true },
		{ name: "p3", codename: "Zed", role: "explorer", department: "other" },
		{ name: "p1", codename: "Ursa", role: "explorer", department: "" },
		{ name: "t1", codename: "Mina", role: "explorer", department: "", temporary: true },
	]);
	saveTeam(paths, team);
	const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(rawRt);
	const rt = rtOf(rawRt);
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	return { dir, paths, rawRt, rt };
}

describe("temporary explorer exemption on the move paths", () => {
	it("moveInto: temporary explorers move into occupied scopes; permanent explorers stay exclusive", () => {
		const { paths, team } = freshTeam("steward-temp-explorer-moveinto-");
		hireMembers(team, paths, [
			{ name: "le", codename: "Lin", role: "manager", department: "eng" },
			{ name: "lq", codename: "Quinn", role: "manager", department: "qa" },
			{ name: "s1", codename: "Echo", role: "explorer", department: "eng" },
			{ name: "t2", codename: "Nova", role: "explorer", department: "eng", temporary: true },
			{ name: "t3", codename: "Iris", role: "explorer", department: "qa", temporary: true },
			{ name: "t1", codename: "Mina", role: "explorer", department: "", temporary: true },
			{ name: "p3", codename: "Zed", role: "explorer", department: "other" },
		]);
		const eng = departmentBy(team, "eng")!;
		const qa = departmentBy(team, "qa")!;

		// Temporary explorer into a department holding a permanent AND another temporary explorer: allowed.
		moveInto(team, eng, team.members.t1!);
		expect(team.members.t1!.department).toBe("eng");

		// Permanent explorer into a department holding only a temporary explorer: allowed (existing side exempt).
		moveInto(team, qa, team.members.p3!);
		expect(team.members.p3!.department).toBe("qa");

		// Permanent explorer into a department already holding a permanent explorer: still refused.
		hireMembers(team, paths, [{ name: "p4", codename: "Yuki", role: "explorer", department: "" }]);
		expect(() => moveInto(team, eng, team.members.p4!), "permanent explorers stay mutually exclusive per department").toThrow(TeamError);
		expect(() => moveInto(team, eng, team.members.p4!)).toThrow(/department "eng" already has explorer "s1"/);
		expect(team.members.p4!.department).toBe("");
	});

	it("moveMemberToDirect: temporary explorers may join a direct tier with a permanent explorer; permanent ones still refuse", () => {
		const { paths, team } = freshTeam("steward-temp-explorer-direct-");
		hireMembers(team, paths, [
			{ name: "le", codename: "Lin", role: "manager", department: "eng" },
			{ name: "s1", codename: "Echo", role: "explorer", department: "eng" },
			{ name: "t2", codename: "Nova", role: "explorer", department: "eng", temporary: true },
			{ name: "p1", codename: "Ursa", role: "explorer", department: "" },
			{ name: "t1", codename: "Mina", role: "explorer", department: "", temporary: true },
		]);

		// Temporary explorer moving to boss-direct where both a permanent and a temporary explorer already sit.
		moveMemberToDirect(team, team.members.t2!);
		expect(team.members.t2!.department).toBe("");
		// A temporary explorer already in the direct tier is never blocked either.
		expect(() => moveMemberToDirect(team, team.members.t1!)).not.toThrow();

		// Permanent explorer moving to a direct tier already holding a permanent explorer: refused.
		expect(() => moveMemberToDirect(team, team.members.s1!), "permanent explorers stay mutually exclusive in the direct tier").toThrow(TeamError);
		expect(() => moveMemberToDirect(team, team.members.s1!)).toThrow(/boss direct tier already has explorer "p1"/);
		expect(team.members.s1!.department).toBe("eng");
	});

	it("moveMemberToDirect: a permanent explorer may join a direct tier holding only a temporary explorer", () => {
		const { paths, team } = freshTeam("steward-temp-explorer-direct-only-");
		hireMembers(team, paths, [
			{ name: "le", codename: "Lin", role: "manager", department: "eng" },
			{ name: "s1", codename: "Echo", role: "explorer", department: "eng" },
			{ name: "t1", codename: "Mina", role: "explorer", department: "", temporary: true },
		]);
		moveMemberToDirect(team, team.members.s1!);
		expect(team.members.s1!.department).toBe("");
	});

	it("moveMembers: temporary explorer moves into a department or direct tier that already holds explorers", async () => {
		const { paths, rt } = seedRuntime("steward-temp-explorer-movemembers-");

		// t1 (temporary, direct) -> "eng" (permanent s1 + temporary t2): previously rejected with
		// 'department "eng" already has explorer "t2"'.
		const intoDept = await rt.moveMembers("eng", ["t1"]);
		expect(intoDept.ok, intoDept.message).toBe(true);
		expect(loadTeam(paths).members.t1!.department).toBe("eng");

		// p3 (permanent, "other") -> "qa" (only temporary t3): allowed, the existing side is exempt.
		const intoTempOnly = await rt.moveMembers("qa", ["p3"]);
		expect(intoTempOnly.ok, intoTempOnly.message).toBe(true);
		expect(loadTeam(paths).members.p3!.department).toBe("qa");

		// Permanent explorer into a department already holding a permanent explorer: still refused.
		const permClash = await rt.moveMembers("eng", ["p3"]);
		expect(permClash.ok).toBe(false);
		expect(permClash.message).toMatch(/department "eng" already has explorer "s1"/);
		expect(loadTeam(paths).members.p3!.department).toBe("qa");

		// t2 (temporary, "eng") -> boss-direct tier already holding permanent p1: allowed.
		const tempToDirect = await rt.moveMembers("", ["t2"]);
		expect(tempToDirect.ok, tempToDirect.message).toBe(true);
		expect(loadTeam(paths).members.t2!.department).toBe("");

		// Permanent explorer into a direct tier already holding a permanent explorer: still refused.
		const permToDirect = await rt.moveMembers("", ["s1"]);
		expect(permToDirect.ok).toBe(false);
		expect(permToDirect.message).toMatch(/boss direct tier already has explorer "p1"/);
		expect(loadTeam(paths).members.s1!.department).toBe("eng");
	});

	it("hireWithExistingMoves: temporary explorer preflight ignores temporary occupants but permanent clashes still refuse atomically", async () => {
		const { paths, rt } = seedRuntime("steward-temp-explorer-hirewith-");

		// t1 (temporary) carried into "qa" which contains only temporary t3: previously rejected.
		const tempOk = await rt.hireWithExistingMoves(
			[{ name: "newbie", codename: "Ada", role: "worker", department: "qa" }],
			[{ department: "qa", members: ["t1"] }],
		);
		expect(tempOk.ok, tempOk.message).toBe(true);
		let team = loadTeam(paths);
		expect(team.members.t1!.department).toBe("qa");
		expect(team.members.t3!.department).toBe("qa");

		// Temporary explorer carried into "eng" (permanent s1 also there): allowed.
		const tempIntoPerm = await rt.hireWithExistingMoves(
			[{ name: "helper", codename: "Max", role: "worker", department: "eng" }],
			[{ department: "eng", members: ["t2"] }],
		);
		expect(tempIntoPerm.ok, tempIntoPerm.message).toBe(true);
		team = loadTeam(paths);
		expect(team.members.t2!.department).toBe("eng");
		expect(team.members.s1!.department).toBe("eng");

		// Permanent explorer carried into "eng" (permanent s1 already there): refused before hiring anyone.
		const permClash = await rt.hireWithExistingMoves(
			[{ name: "orphan", codename: "Nori", role: "worker", department: "eng" }],
			[{ department: "eng", members: ["p3"] }],
		);
		expect(permClash.ok).toBe(false);
		expect(permClash.message).toMatch(/already has explorer "s1"/);
		team = loadTeam(paths);
		expect(team.members.orphan).toBeUndefined();
		expect(team.members.p3!.department).toBe("other");
	});

	it("standing explorer pools are exempt from the standalone <=1 standing explorer cap on both boss direct tier and departments", async () => {
		const dir = initGitRepo("steward-standing-explorer-pool-");
		dirs.push(dir);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const rawRt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		trackRuntime(rawRt);
		const rt = rtOf(rawRt);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};

		// 1) Boss creates a standing explorer pool with 2+ members directly via `hire({ pools })` (no `temporary: true`).
		const bossPoolFlat = flattenHireParams(
			{
				pools: [
					{
						name: "audit",
						role: "explorer",
						members: [
							{ name: "explorer1", codename: "Lin" },
							{ name: "explorer2", codename: "Bo" },
						],
					},
				],
			},
			"boss",
		);
		expect(bossPoolFlat.ok).toBe(true);
		if (!bossPoolFlat.ok) return;
		const poolRes = await rt.hireWithExistingMoves(
			bossPoolFlat.inputs,
			bossPoolFlat.existingMoves,
			undefined,
			undefined,
			bossPoolFlat.poolAttachments,
		);
		expect(poolRes.ok, poolRes.message).toBe(true);

		let team = loadTeam(paths);
		expect(team.pools?.find((p) => p.name === "audit")?.members).toEqual(["explorer1", "explorer2"]);
		expect(team.members.explorer1?.pool).toBe("audit");
		expect(team.members.explorer2?.pool).toBe("audit");
		expect(team.members.explorer1?.temporary).toBeUndefined();

		// 2) Expanding that standing explorer pool with another explorer also succeeds.
		const expandFlat = flattenHireParams(
			{
				pools: [{ name: "audit", members: [{ name: "explorer3", codename: "Nia" }] }],
			},
			"boss",
		);
		expect(expandFlat.ok).toBe(true);
		if (!expandFlat.ok) return;
		const expandRes = await rt.hireWithExistingMoves(
			expandFlat.inputs,
			expandFlat.existingMoves,
			undefined,
			undefined,
			expandFlat.poolAttachments,
		);
		expect(expandRes.ok, expandRes.message).toBe(true);
		team = loadTeam(paths);
		expect(team.pools?.find((p) => p.name === "audit")?.members).toEqual(["explorer1", "explorer2", "explorer3"]);

		// 3) Boss may still hire 1 standalone standing explorer alongside the pool, while a 2nd standalone is refused.
		const standalone1 = await rt.hire([{ name: "scout1", codename: "Scout", role: "explorer" }]);
		expect(standalone1.ok, standalone1.message).toBe(true);
		const standalone2 = await rt.hire([{ name: "scout2", codename: "Probe", role: "explorer" }]);
		expect(standalone2.ok).toBe(false);
		expect(standalone2.message).toMatch(/boss direct tier already has explorer "scout1"/);

		// 4) A sitting department manager can also hire a standing multi-member explorer pool inside their department.
		const deptHire = await rt.hire([
			{ name: "mgr1", codename: "Mia", role: "manager", department: "qa" },
		]);
		expect(deptHire.ok, deptHire.message).toBe(true);
		const deptPoolFlat = flattenHireParams(
			{
				pools: [
					{
						name: "qa-recon",
						role: "explorer",
						members: [
							{ name: "qex1", codename: "Qi" },
							{ name: "qex2", codename: "Yan" },
						],
					},
				],
			},
			"member",
		);
		expect(deptPoolFlat.ok).toBe(true);
		if (!deptPoolFlat.ok) return;
		const mgrGen = loadTeam(paths).members.mgr1!.generation ?? 1;
		const deptPoolRes = await rt.hireWithExistingMoves(
			deptPoolFlat.inputs.map((i) => ({ ...i, role: "explorer" as const })),
			deptPoolFlat.existingMoves,
			{ name: "mgr1", generation: mgrGen, department: "qa" },
			undefined,
			deptPoolFlat.poolAttachments,
		);
		expect(deptPoolRes.ok, deptPoolRes.message).toBe(true);
		team = loadTeam(paths);
		const qaPool = team.pools?.find((p) => p.name === "qa-recon");
		expect(qaPool?.department).toBe("qa");
		expect(qaPool?.members).toEqual(["qex1", "qex2"]);
	});
});
