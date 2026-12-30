import { describe, expect, it } from "vitest";
import { type RackEvent } from "../../src/rack/rack-protocol.ts";
import { saveApproval } from "../../src/team/approval.ts";
import { authorize, hireDepartment, verifyActorGeneration } from "../../src/team/authz.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { fixtureTeam } from "../helpers/team-factory.ts";

/** The shape of a supervisor's hire/fire request (`from` is the handler's sender argument, not part of the event). */
type DelegateHire = NonNullable<Extract<RackEvent, { kind: "delegate" }>["hire"]>;

describe("Authorization: who may do what to whom", () => {
	it("H2: a manager cannot fire members of another department (cross-department fire is denied)", () => {
		const team = fixtureTeam();
		const denied = authorize(team, { from: "dm", action: "fire", target: "cw" });
		expect(denied.ok, "cross-department fire was allowed").toBe(false);
		expect(denied.reason ?? "").toContain("core");
		const allowed = authorize(team, { from: "dm", action: "fire", target: "dw" });
		expect(allowed.ok, `same-department fire should be allowed, but was denied: ${allowed.reason ?? ""}`).toBe(true);
	});

	it("H2: a manager cannot write handover notes to another department's members", () => {
		const team = fixtureTeam();
		const denied = authorize(team, { from: "cm", action: "note", target: "dw" });
		// Cross-department note writing: letting someone from docm be stuffed with context by another department is a real risk and must be refused.
		expect(denied.ok, "cross-department note writing was allowed").toBe(false);
		const self = authorize(team, { from: "dm", action: "note", target: "dw" });
		expect(self.ok, `same-department note writing should be allowed, but was: ${self.reason ?? ""}`).toBe(true);
	});

	it("H2: hiring into another department is denied, hiring into one's own department is allowed", () => {
		const team = fixtureTeam();
		const denied = authorize(team, { from: "dm", action: "hire", department: "core" });
		expect(denied.ok, "cross-department hire was allowed").toBe(false);
		const allowed = authorize(team, { from: "dm", action: "hire", department: "docs" });
		expect(allowed.ok, `same-department hire should be allowed, but was: ${allowed.reason ?? ""}`).toBe(true);
		// An omitted department defaults to one's own department (models often omit it).
		expect(hireDepartment(team, "dm", undefined), "an omitted department should be the sender's department").toBe("docs");
		// Members with an empty department report directly to boss: they have no department to give, and cannot hire on a department's behalf.
		expect(hireDepartment(team, "boss", undefined), "boss without a department = no department (empty string)").toBe("");
		expect(hireDepartment(team, "boss", "core"), "boss with a department uses exactly that department").toBe("core");
		const direct = authorize(team, { from: "dm", action: "note", target: "free" });
		expect(!direct.ok, `a manager must not act on another department's or a direct member, but it was allowed: ${JSON.stringify(direct)}`).toBe(true);
	});

	it("H2: workers have no management permission, and a fired member's request is always denied", () => {
		const team = fixtureTeam();
		const worker = authorize(team, { from: "cw", action: "fire", target: "cr" });
		expect(worker.ok, "a worker was able to fire someone").toBe(false);
		expect(worker.reason ?? "").toContain("no management permission");
		const ghost = authorize(team, { from: "gone", action: "note", target: "dw" });
		expect(ghost.ok, "a fired member could still issue orders").toBe(false);
		const boss = authorize(team, { from: "boss", action: "fire", target: "dm" });
		expect(boss.ok, "the foreground/boss should have full authority").toBe(true);
	});

	it("H2: a manager cannot fire themselves or another manager", () => {
		const team = fixtureTeam();
		const self = authorize(team, { from: "dm", action: "fire", target: "dm" });
		expect(self.ok, "a manager was allowed to fire themselves").toBe(false);
		const peer = authorize(team, { from: "dm", action: "fire", target: "cm" });
		expect(peer.ok, "a manager was allowed to fire another manager").toBe(false);
	});

	it("Authorization: only the sitting manager's ordinary-member hires are accepted, and the requester is rechecked before approval", async () => {
		const { dir, paths, team } = freshProject("managed-hire");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Alex", role: "manager", department: "docs" },
			{ name: "m2", codename: "Sam", role: "worker", department: "docs" },
			...Array.from({ length: 8 }, (_, i) => ({ name: `staff-${i}`, role: "worker" as const, department: "" })),
		]);
		saveTeam(paths, team);
		const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		// This case only exercises the authorization/approval state machine and never really starts a rack.
		runtime.pool.insert = async () => "";
		runtime.pool.say = async () => {};
		runtime.pool.setContext = async () => {};
		const request = async (sender: string, members: DelegateHire, tag: string, generation = 1) => {
			const event: RackEvent = { kind: "delegate", generation, requestId: `hire-${tag}`, target: "", task: "", hire: members };
			for (const handler of runtime.pool.eventHandlers) handler(sender, event);
			await new Promise((resolve) => setImmediate(resolve));
		};
		try {
			trackRuntime(runtime);
			runtime.start();
			await request("m2", [{ name: "fake", role: "worker" }], "fake");
			expect(loadTeam(paths).members.fake, "displaying a codename must not make an ordinary member look like a manager").toBeUndefined();
			await request("m1", [{ name: "bad", role: "boss" }], "bad");
			await request("m1", [{ name: "bad2", role: "manager" }], "bad2");
			expect(loadTeam(paths).members.bad ?? loadTeam(paths).members.bad2, "a manager cannot hire a boss or another manager").toBeUndefined();
			// Ordinary-member hires within maxTeamSize are admitted directly for the sitting manager.
			await request(
				"m1",
				[
					{ name: "valid", role: "worker" },
					{ name: "valid2", role: "worker" },
					{ name: "valid3", role: "reviewer" },
				],
				"valid",
			);
			const afterHire = loadTeam(paths);
			expect(afterHire.members.valid && afterHire.members.valid2 && afterHire.members.valid3, "the sitting manager may hire ordinary members for this department directly").toBeTruthy();
			// Seed a legacy pending approval request from m1 to verify permission re-checks after a restart.
			saveApproval(paths, {
				version: 1,
				id: "hire-authz-recheck",
				kind: "hire",
				status: "pending",
				requestedAt: Date.now(),
				reason: "legacy pending request",
				first: false,
				members: [{ name: "valid4", role: "worker", department: "docs" }],
				applicant: { name: "m1", generation: 1, department: "docs" },
			});
			expect(runtime.pendingApproval()?.members[0]?.name, "the seeded pending request belongs to m1").toBe("valid4");
			expect((await runtime.fire(["m1"])).ok, "the original manager is suspended while the request is pending").toBe(true);
			runtime.stop();
			const reopened = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
			reopened.pool.insert = async () => "";
			reopened.pool.say = async () => {};
			reopened.pool.setContext = async () => {};
			trackRuntime(reopened);
			try {
				expect((await reopened.appointManager("docs", "m2")).ok, "replace the manager").toBe(true);
				expect((await reopened.recall("m1")).ok, "the original manager can be recalled").toBe(true);
				const disk = loadTeam(paths);
				expect(disk.members.m1?.role === "worker" && disk.departments[0]?.manager === "m2", "a recall keeps identity and session while management permission sits with the sitting manager").toBe(true);
				const result = await reopened.approveHire();
				expect(!result.ok && !loadTeam(paths).members.valid4, "after a restart, approval must also recheck that the original requester still holds the post").toBe(true);
				expect(reopened.lastRequest?.decidedBy, "a failed permission recheck must persist a terminal state").toBe("recheck");
			} finally {
				reopened.stop();
			}
		} finally {
			runtime.stop();
		}
	});
});

describe("Session-generation guard: the optional default is an explicit convention, not a free pass", () => {
	// `verifyActorGeneration`'s `generation` parameter is required at the type level, so a call site that omits it no longer compiles; passing
	// `undefined` is the explicit "wears no session" marker. These cases pin what each convention branch actually means at runtime.
	it("passes only for the two documented undefined callers: internal host paths and the boss foreground", () => {
		const team = fixtureTeam();
		expect(verifyActorGeneration(team, "dw", undefined)).toEqual({ ok: true });
		expect(verifyActorGeneration(team, "dm", undefined)).toEqual({ ok: true });
		// The boss has no roster row, so it must stay allowed even when it passes a real generation.
		expect(verifyActorGeneration(team, "boss", undefined)).toEqual({ ok: true });
		expect(verifyActorGeneration(team, "boss", 7)).toEqual({ ok: true });
	});

	it("accepts the live generation and rejects every other one for a session-bearing caller", () => {
		const team = fixtureTeam();
		expect(verifyActorGeneration(team, "dw", 1)).toEqual({ ok: true });
		expect(verifyActorGeneration(team, "cw", 1)).toEqual({ ok: true });
		const stale = verifyActorGeneration(team, "dw", 2);
		expect(stale.ok).toBe(false);
		expect(stale.reason).toMatch(/previous generation/);
		expect(stale.reasonZh ?? "").toContain("上一代");
	});

	it("treats a generation bump as a same-name rehire: the old session is refused", () => {
		const team = fixtureTeam();
		// Simulate the rehire that the guard exists for: `dw` keeps the name but the roster row is a new generation.
		const live = team.members.dw;
		if (!live) throw new Error("fixture precondition: dw must be on the roster");
		team.members.dw = { ...live, generation: 3 };
		expect(verifyActorGeneration(team, "dw", 2)).toMatchObject({ ok: false });
		expect(verifyActorGeneration(team, "dw", 3)).toEqual({ ok: true });
	});

	it("refuses a member that left the roster even when the generation looks plausible", () => {
		const team = fixtureTeam();
		delete team.members.dw;
		const gone = verifyActorGeneration(team, "dw", 1);
		expect(gone.ok).toBe(false);
		expect(gone.reason).toMatch(/no longer on the roster/);
		expect(gone.reasonZh ?? "").toContain("已不在名册上");
	});
});
