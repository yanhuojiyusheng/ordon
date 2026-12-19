import { describe, expect, it } from "vitest";
import { createDepartment } from "../../src/team/department.ts";
import { hireMembers } from "../../src/team/team.ts";
import { buildCapacityFooter, TAIL_LONG_TASK_MS, type CapacityTaskView } from "../../src/workflow/capacity.ts";
import { freshProject } from "../helpers/fixture.ts";

describe("capacity waitingPool filtering", () => {
	it("a queued waitingPool task does not trigger a direct-tier Trigger B bottleneck alert", () => {
		const { paths, team } = freshProject("capacity-waiting-pool-trigger-b");
		hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
		createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
		hireMembers(team, paths, [
			{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
			{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
			{ name: "w3", codename: "Cora", role: "worker", department: "dev" },
			{ name: "w4", codename: "Dion", role: "worker", department: "dev" },
		]);

		const now = 2_000_000;
		const queuedPoolTask: CapacityTaskView = {
			taskId: "t-pool-queued",
			target: "pool:devpool",
			pool: "devpool",
			waitingPool: true,
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "queued",
			createdAt: now - TAIL_LONG_TASK_MS - 60_000,
		};

		const footer = buildCapacityFooter({ owner: "dev-lead", team, tasks: [queuedPoolTask], now });
		expect(footer).toContain("W 0/4 (idle: w1, w2, w3, w4)");
		expect(footer).not.toContain("[Tail-alert]");
		expect(footer).not.toContain("Long-tail bottleneck");
	});

	it("a queued waitingPool task neither suppresses a child department's idle badge nor triggers a Trigger C bottleneck alert", () => {
		const { paths, team } = freshProject("capacity-waiting-pool-trigger-c");
		hireMembers(team, paths, [
			{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
			{ name: "audit-lead", codename: "Mia", role: "manager", department: "" },
		]);
		createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
		createDepartment(team, paths, { name: "audit", manager: "audit-lead" });
		hireMembers(team, paths, [
			{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
			{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
			{ name: "a1", codename: "Uma", role: "worker", department: "audit" },
			{ name: "a2", codename: "Vic", role: "worker", department: "audit" },
		]);

		const now = 2_100_000;
		const queuedPoolTask: CapacityTaskView = {
			taskId: "t-pool-queued",
			target: "pool:devpool",
			pool: "devpool",
			waitingPool: true,
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "queued",
			createdAt: now - TAIL_LONG_TASK_MS - 60_000,
		};

		const footer = buildCapacityFooter({ owner: "boss", team, tasks: [queuedPoolTask], now });
		expect(footer).toContain("dev[mgr:dev-lead · w 0/2 · idle]");
		expect(footer).toContain("audit[mgr:audit-lead · w 0/2 · idle]");
		expect(footer).not.toContain("[Tail-alert]");
		expect(footer).not.toContain("Cross-department bottleneck");
	});
});
