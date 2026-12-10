import { describe, expect, it } from "vitest";
import { type RackEvent } from "../../src/rack/rack-protocol.ts";
import { authorize, hireDepartment } from "../../src/team/authz.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { fixtureTeam } from "../helpers/team-factory.ts";

/** The shape of a supervisor's hire/fire request (`from` is the handler's sender argument, not part of the event). */
type DelegateHire = NonNullable<Extract<RackEvent, { kind: "delegate" }>["hire"]>;

describe("授权：谁能对谁做什么", () => {
	it("H2：主管不能解雇别的部门的人（越权被拒）", () => {
		const team = fixtureTeam();
		const denied = authorize(team, { from: "dm", action: "fire", target: "cw" });
		expect(denied.ok, "跨部门解雇被放行了").toBe(false);
		expect(denied.reason ?? "").toContain("core");
		const allowed = authorize(team, { from: "dm", action: "fire", target: "dw" });
		expect(allowed.ok, `本部门解雇应放行，实际拒绝：${allowed.reason ?? ""}`).toBe(true);
	});

	it("H2：主管不能给越权部门的人写交接笔记", () => {
		const team = fixtureTeam();
		const denied = authorize(team, { from: "cm", action: "note", target: "dw" });
		// Cross-department note writing: letting someone from docm be stuffed with context by another department is a real risk and must be refused.
		expect(denied.ok, "跨部门写笔记被放行了").toBe(false);
		const self = authorize(team, { from: "dm", action: "note", target: "dw" });
		expect(self.ok, `本部门写笔记应放行，实际：${self.reason ?? ""}`).toBe(true);
	});

	it("H2：主管往别的部门招人被拒，往自己部门招人放行", () => {
		const team = fixtureTeam();
		const denied = authorize(team, { from: "dm", action: "hire", department: "core" });
		expect(denied.ok, "跨部门招人被放行了").toBe(false);
		const allowed = authorize(team, { from: "dm", action: "hire", department: "docs" });
		expect(allowed.ok, `本部门招人应放行，实际：${allowed.reason ?? ""}`).toBe(true);
		// An omitted department defaults to one's own department (models often omit it).
		expect(hireDepartment(team, "dm", undefined), "缺省部门应是发起者的部门").toBe("docs");
		// Members with an empty department report directly to boss: they have no department to give, and cannot hire on a department's behalf.
		expect(hireDepartment(team, "boss", undefined), "boss 不写部门 = 不进部门（空串）").toBe("");
		expect(hireDepartment(team, "boss", "core"), "boss 写部门就按写的来").toBe("core");
		const direct = authorize(team, { from: "dm", action: "note", target: "free" });
		expect(!direct.ok, `主管不该能动外部门/直属成员，实际放行：${JSON.stringify(direct)}`).toBe(true);
	});

	it("H2：worker 没有管理权限，被解雇的发起者一律被拒", () => {
		const team = fixtureTeam();
		const worker = authorize(team, { from: "cw", action: "fire", target: "cr" });
		expect(worker.ok, "worker 竟然能解雇人").toBe(false);
		expect(worker.reason ?? "").toContain("no management permission");
		const ghost = authorize(team, { from: "gone", action: "note", target: "dw" });
		expect(ghost.ok, "已解雇的成员仍能发号施令").toBe(false);
		const boss = authorize(team, { from: "boss", action: "fire", target: "dm" });
		expect(boss.ok, "前台/boss 应全权").toBe(true);
	});

	it("H2：主管不能开除自己或别的主管", () => {
		const team = fixtureTeam();
		const self = authorize(team, { from: "dm", action: "fire", target: "dm" });
		expect(self.ok, "竟然允许自己开除自己").toBe(false);
		const peer = authorize(team, { from: "dm", action: "fire", target: "cm" });
		expect(peer.ok, "竟然允许开除别的主管").toBe(false);
	});

	it("授权：只接受现任主管的普通成员招聘，批准前复核申请人", async () => {
		const { dir, paths, team } = freshProject("managed-hire");
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿满", role: "manager", department: "docs" },
			{ name: "m2", codename: "小汪", role: "worker", department: "docs" },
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
			expect(runtime.pendingApproval(), "显示代号不能把普通成员当成主管").toBeUndefined();
			await request("m1", [{ name: "bad", role: "boss" }], "bad");
			await request("m1", [{ name: "bad2", role: "manager" }], "bad2");
			expect(runtime.pendingApproval(), "主管不能招聘 boss 或另一名主管").toBeUndefined();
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
			expect(runtime.pendingApproval()?.members[0]?.name, "现任主管可以申请本部门普通成员").toBe("valid");
			expect((await runtime.fire(["m1"])).ok, "申请期间原主管暂离").toBe(true);
			runtime.stop();
			const reopened = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			trackRuntime(reopened);
			try {
				expect((await reopened.appointManager("docs", "m2")).ok, "换任主管").toBe(true);
				expect((await reopened.recall("m1")).ok, "原主管可召回").toBe(true);
				const disk = loadTeam(paths);
				expect(disk.members.m1?.role === "worker" && disk.departments[0]?.manager === "m2", "召回保留身份和会话，管理权限由现任主管持有").toBe(true);
				const result = await reopened.approveHire();
				expect(!result.ok && !loadTeam(paths).members.valid, "重启后批准也必须复核原申请人是否仍在任").toBe(true);
				expect(reopened.lastRequest?.decidedBy, "权限复核失败应落盘终态").toBe("recheck");
			} finally {
				reopened.stop();
			}
		} finally {
			runtime.stop();
		}
	});
});
