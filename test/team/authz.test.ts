import { describe, expect, it } from "vitest";
import { type RackEvent } from "../../src/rack/rack-protocol.ts";
import { authorize, hireDepartment } from "../../src/team/authz.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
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
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		// This case only exercises the authorization/approval state machine and never really starts a rack.
		runtime.pool.insert = async () => "";
		const request = async (sender: string, members: DelegateHire, tag: string, generation = 1) => {
			const event: RackEvent = { kind: "delegate", generation, requestId: `hire-${tag}`, target: "", task: "", hire: members };
			for (const handler of runtime.pool.eventHandlers) handler(sender, event);
			await new Promise((resolve) => setImmediate(resolve));
		};
		try {
			trackRuntime(runtime);
			runtime.start();
			await request("m2", [{ name: "fake", role: "worker" }], "fake");
			expect(runtime.pendingApproval(), "displaying a codename must not make an ordinary member look like a manager").toBeUndefined();
			await request("m1", [{ name: "bad", role: "boss" }], "bad");
			await request("m1", [{ name: "bad2", role: "manager" }], "bad2");
			expect(runtime.pendingApproval(), "a manager cannot hire a boss or another manager").toBeUndefined();
			// Hiring 3 people at once after reaching 10 members hits the 30% (rounded up) threshold, producing a pending request that verifies permission re-checks after a restart.
			await request(
				"m1",
				[
					{ name: "valid", role: "worker" },
					{ name: "valid2", role: "worker" },
					{ name: "valid3", role: "reviewer" },
				],
				"valid",
			);
			expect(runtime.pendingApproval()?.members[0]?.name, "the sitting manager may request ordinary members for this department").toBe("valid");
			expect((await runtime.fire(["m1"])).ok, "the original manager is suspended while the request is pending").toBe(true);
			runtime.stop();
			const reopened = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			trackRuntime(reopened);
			try {
				expect((await reopened.appointManager("docs", "m2")).ok, "replace the manager").toBe(true);
				expect((await reopened.recall("m1")).ok, "the original manager can be recalled").toBe(true);
				const disk = loadTeam(paths);
				expect(disk.members.m1?.role === "worker" && disk.departments[0]?.manager === "m2", "a recall keeps identity and session while management permission sits with the sitting manager").toBe(true);
				const result = await reopened.approveHire();
				expect(!result.ok && !loadTeam(paths).members.valid, "after a restart, approval must also recheck that the original requester still holds the post").toBe(true);
				expect(reopened.lastRequest?.decidedBy, "a failed permission recheck must persist a terminal state").toBe("recheck");
			} finally {
				reopened.stop();
			}
		} finally {
			runtime.stop();
		}
	});
});
