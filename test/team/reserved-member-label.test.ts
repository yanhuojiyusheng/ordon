import { rmSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkBossDirectCommandGate } from "../../src/team/authz.ts";
import { assertDepartmentName } from "../../src/team/department.ts";
import { validateNewPoolName } from "../../src/team/pool.ts";
import { CodenameError, TeamError, assertCodename, loadTeam, restoreMember, validateHireMembers } from "../../src/team/team.ts";
import type { RecallEntry } from "../../src/team/types.ts";
import { isUserDirectDispatch, isUserOriginLabel } from "../../src/workflow/user-origin.ts";
import { freshProject } from "../helpers/fixture.ts";

/** Capture a thrown error (optionally asserting that nothing was thrown). */
function captureThrow(fn: () => void): Error | undefined {
	try {
		fn();
		return undefined;
	} catch (error) {
		return error as Error;
	}
}

it("reserved-member-label: user-origin sender labels cannot become a member id or codename", () => {
	const { dir, paths, team } = freshProject("reserved-label");
	try {
		// The ledger reads exactly these labels as "the user dispatched this directly" (`assigner === "user"` or an
		// `assignerLabel` among the sender labels); that bypasses runtime-roster's rebind sweep and runtime-tasks' settlement guard.
		const labels = ["user", "you", "\u4f60", "\u7528\u6237"];
		for (const label of labels) {
			expect(isUserOriginLabel(label), `${label} must stay a user-origin label`).toBe(true);
			expect(isUserOriginLabel(label.toUpperCase()), "sender labels are compared case-insensitively").toBe(true);
			expect(isUserDirectDispatch({ assigner: "user" }) || isUserDirectDispatch({ assignerLabel: label })).toBe(true);
			// id path: `assigner` carries the member name. Ids are ASCII-only, so the zh labels are already rejected by the
			// charset rule; the ASCII ones (`user` / `you`) are the real impersonation risk and must be refused by the reserved check.
			const idError = captureThrow(() => validateHireMembers(team, paths, [{ name: label, codename: "Kai", role: "worker" }]));
			expect(idError, `member id ${label} must be rejected`).toBeTruthy();
			if (/^[\x20-\x7e]+$/.test(label)) {
				expect(idError?.message, `member id ${label} must be refused as user-origin, got: ${idError?.message}`).toMatch(/user-origin sender label/);
			}
			// codename path: `assignerLabel` carries the codename.
			expect(() => assertCodename(label.toUpperCase(), "Kai"), `codename ${label} must be rejected`).toThrow(CodenameError);
		}
		// Whitespace-collapsed variants are blocked too: "us er" is not user-origin in the ledger, but it reads like the label aloud.
		expect(() => assertCodename("us er", "Kai")).toThrow(CodenameError);
		// The refusal must be self-describing (echo the attempted id and name the mechanism), not just "invalid".
		const refusal = captureThrow(() => validateHireMembers(team, paths, [{ name: "user", codename: "Ada", role: "worker" }]));
		expect(refusal?.message, `refusal must explain the user-origin mechanism: ${refusal?.message}`).toMatch(/user-origin sender label/);
		// Exactly assert the refusal shape: the id is echoed and the reason names the user-origin mechanism (a bare
		// `includes("user")` was vacuously true because the mechanism name itself contains "user").
		expect(refusal?.message, `refusal must echo the attempted id and name the mechanism: ${refusal?.message}`).toMatch(
			/^"user" is a user-origin sender label the ledger reads as a user-direct dispatch/,
		);
		// No regression: ordinary ids/codenames still pass, and codenames made of role words stay rejected.
		expect(() => validateHireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker" }])).not.toThrow();
		expect(assertCodename("Ada", "w1")).toBe("Ada");
		expect(() => assertCodename("worker1", "w1")).toThrow(/role name/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reserved-member-label: a legacy roster carrying user/you loads with a warning instead of impersonating the user", () => {
	const { paths } = freshProject("reserved-legacy");
	const legacy = {
		revision: 1,
		members: {
			user: { name: "user", codename: "Ada", role: "worker", department: "", generation: 1 },
			w2: { name: "w2", codename: "you", role: "worker", department: "", generation: 1 },
			w3: { name: "w3", codename: "Max", role: "worker", department: "", generation: 1 },
		},
		departments: [],
	};
	writeFileSync(paths.team, JSON.stringify(legacy), "utf8");
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	// Skipping the member would lock the person out, so it still loads — but the impersonation risk is no longer silent.
	expect(Object.keys(team.members).sort(), "reserved legacy members must still load").toEqual(["user", "w2", "w3"]);
	expect(warnings.find((line) => line.includes('"user"')), "the reserved id must be reported").toMatch(/user-origin sender label/);
	expect(warnings.find((line) => line.includes('"w2"')), "the reserved codename must be reported").toMatch(/user-origin sender label/);
	expect(warnings.some((line) => line.includes('"w3"')), "an ordinary member must not be reported").toBe(false);
});

it("reserved-member-label: a legacy roster member with role=boss loads as worker with a warning and cannot bypass the Boss direct-report gate", () => {
	const { paths } = freshProject("legacy-boss-role");
	const legacy = {
		revision: 1,
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] }],
		members: {
			m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
			// Old hire paths persisted `role: "boss"` verbatim: the loader must downgrade it instead of dropping the member.
			w1: { name: "w1", codename: "Bo", role: "boss", department: "eng", generation: 1 },
			w2: { name: "w2", codename: "Cy", role: "worker", department: "eng", generation: 1 },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy), "utf8");
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	expect(team.members.w1, "the legacy member must stay on the roster (no silent data loss)").toBeTruthy();
	expect(team.members.w1?.role, "role=boss is reserved for the foreground session and must load as worker").toBe("worker");
	expect(warnings.find((line) => line.includes('"w1"')), "the downgrade must be reported, not silent").toMatch(/role "boss"/);
	expect(warnings.some((line) => line.includes('"w2"')), "an ordinary member must not be reported").toBe(false);
	const w1Gate = checkBossDirectCommandGate(team, "w1", "create_wf");
	expect(w1Gate, "the downgraded member must no longer slip through the Boss direct-report gate").toBeTruthy();
	expect(w1Gate, "the refusal must name the serving manager").toContain("Mia(m1)");
	expect(checkBossDirectCommandGate(team, "w2", "create_wf"), "baseline: an ordinary department worker is gated the same way").toContain("Mia(m1)");
});

it("reserved-member-label: recalling an archived user/you member is refused until the entry is renamed", () => {
	const { team } = freshProject("reserved-recall");
	const archived = (name: string, codename: string): RecallEntry => ({
		name,
		member: { name, codename, role: "worker", department: "", generation: 1, hiredAt: "", sessionFile: "" },
		firedAt: Date.now() - 1000,
		deadline: Date.now() + 60_000,
		reason: "fire",
	});
	for (const label of ["user", "you", "\u4f60"]) {
		const entry = archived("a1", label);
		const error = captureThrow(() => restoreMember(team, entry));
		expect(error, `recalling codename ${label} must be refused`).toBeInstanceOf(TeamError);
		expect(error?.message, "the refusal must name the user-origin mechanism").toMatch(/user-origin sender label/);
	}
	const idEntry = archived("user", "Ada");
	const idError = captureThrow(() => restoreMember(team, idEntry));
	expect(idError, "recalling a user id must be refused").toBeInstanceOf(TeamError);
	expect(idError?.message, `the refusal must echo the id: ${idError?.message}`).toMatch(/cannot recall user: its id reads as a user-origin sender label/);
	// No regression: an ordinary archived member is still recallable.
	const ordinary = archived("a2", "Max");
	expect(() => restoreMember(team, ordinary), "an ordinary archive must still be recallable").not.toThrow();
	expect(team.members.a2?.codename, "the recalled member keeps its codename").toBe("Max");
});

it("reserved-member-label: self / me / owner are uniformly reserved across member ids, codenames, pool names, and department names", () => {
	const { dir, paths, team } = freshProject("reserved-target-keywords");
	try {
		for (const kw of ["self", "me", "owner", "SELF", "Me", "OWNER"]) {
			expect(
				() => validateHireMembers(team, paths, [{ name: kw, codename: "Ada", role: "worker" }]),
				`member id "${kw}" must be rejected`,
			).toThrow(/reserved workflow target keyword/i);
			expect(() => assertCodename(kw, "w1"), `codename "${kw}" must be rejected`).toThrow(CodenameError);
			const poolRes = validateNewPoolName(team, kw);
			expect(poolRes.ok, `pool name "${kw}" must be rejected`).toBe(false);
			expect(() => assertDepartmentName(kw), `department name "${kw}" must be rejected`).toThrow(/reserved workflow target keyword/i);
		}
		expect(() => assertDepartmentName("boss")).toThrow(/reserved workflow target keyword/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
