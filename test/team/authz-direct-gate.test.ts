/**
 * Regression for the Boss direct-command gate: `ancestorManagersOf` returns the line-of-report chain near-first
 * (own department, then its parents), so the gate must name the **nearest on-duty manager** — reversing that
 * chain used to point at the farthest ancestor (e.g. a 3-level chain boss→d1(m1)→d2(m2)→member was reported as
 * "contact m1" instead of the direct superior m2).
 */
import { describe, expect, it } from "vitest";
import { checkBossDirectCommandGate } from "../../src/team/authz.ts";
import type { Team } from "../../src/team/types.ts";

/** boss → d1(m1) → d2(m2) → d3(m3) → w; `vacant` lists the departments whose manager seat is empty. */
const chainTeam = (vacant: readonly string[] = []): Team => {
	const onDuty = (dept: string) => !vacant.includes(dept);
	const members: Team["members"] = {
		w: { name: "w", codename: "Wen", role: "worker", department: "d3", hiredAt: "", sessionFile: "", generation: 1 },
	};
	if (onDuty("d1")) members.m1 = { name: "m1", codename: "Mia", role: "manager", department: "d1", hiredAt: "", sessionFile: "", generation: 1 };
	if (onDuty("d2")) members.m2 = { name: "m2", codename: "Max", role: "manager", department: "d2", hiredAt: "", sessionFile: "", generation: 1 };
	if (onDuty("d3")) members.m3 = { name: "m3", codename: "Moe", role: "manager", department: "d3", hiredAt: "", sessionFile: "", generation: 1 };
	return {
		version: 1,
		createdAt: "",
		root: "/tmp/fixture",
		departments: [
			{ name: "d1", manager: onDuty("d1") ? "m1" : "", members: onDuty("d1") ? ["m1"] : [] },
			{ name: "d2", parent: "d1", manager: onDuty("d2") ? "m2" : "", members: onDuty("d2") ? ["m2"] : [] },
			{ name: "d3", parent: "d2", manager: onDuty("d3") ? "m3" : "", members: onDuty("d3") ? ["m3", "w"] : ["w"] },
		],
		members,
	};
};

describe("Boss direct-command gate: names the nearest on-duty manager", () => {
	it("names the direct manager when two ancestor managers are on duty, never the farthest ancestor", () => {
		const team = chainTeam();
		// The ancestor list is [d3:m3, d2:m2, d1:m1]; the gate must name Moe(m3), not Mia(m1).
		const blockedWorker = checkBossDirectCommandGate(team, "Wen", "create_task") ?? "";
		expect(blockedWorker, `a deep worker bypass must be blocked: ${blockedWorker}`).toContain("Moe(m3)");
		expect(blockedWorker.includes("Mia(m1)"), `the farthest ancestor must not be named instead of the direct manager: ${blockedWorker}`).toBe(false);
		// Targeting the d3 manager itself skips only d2 → its direct superior Max(m2) must be named.
		const blockedHead = checkBossDirectCommandGate(team, "Moe", "talk") ?? "";
		expect(blockedHead, `talking to a second-level manager must be blocked: ${blockedHead}`).toContain("Max(m2)");
		expect(blockedHead.includes("Mia(m1)"), `a manager's direct superior must not be skipped to the first-level manager: ${blockedHead}`).toBe(false);
	});

	it("climbs to the nearest on-duty ancestor when the direct manager seat is vacant", () => {
		const blocked = checkBossDirectCommandGate(chainTeam(["d3"]), "Wen", "create_task") ?? "";
		expect(blocked, `with d3 vacant the gate must still block and name the nearest on-duty manager: ${blocked}`).toContain("Max(m2)");
		expect(blocked.includes("Mia(m1)"), `climbing one level must not overshoot the first-level manager: ${blocked}`).toBe(false);
	});

	it("allows direct handling when every ancestor seat is vacant, and honors an explicit overrideManager", () => {
		const allVacant = chainTeam(["d1", "d2", "d3"]);
		expect(checkBossDirectCommandGate(allVacant, "Wen", "create_task"), "with no on-duty manager the boss may manage directly").toBeUndefined();
		expect(checkBossDirectCommandGate(chainTeam(), "Wen", "create_task", true), "overrideManager:true must pass explicitly").toBeUndefined();
	});
});
