import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { loadTeam } from "../../src/team/team.js";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";

type EmitUsage = (member: string, event: RackEvent) => void;

async function makeUsageHarness(prefix: string): Promise<{
	dir: string;
	paths: ReturnType<typeof freshProject>["paths"];
	rt: StewardRuntime;
	emit: EmitUsage;
}> {
	const { dir, paths } = freshProject(prefix);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const hired = await hireApproved(rt, [{ name: "w1", codename: "Wen", role: "worker" }]);
	expect(hired.ok, JSON.stringify(hired)).toBe(true);
	rt.start();
	const pool = rt.pool as unknown as { eventHandlers: EmitUsage[] };
	const emit = pool.eventHandlers[0]!;
	return { dir, paths, rt, emit };
}

function usage(total: number, input: number, output: number) {
	return { input, output, cacheRead: 0, cacheWrite: 0, total };
}

it("member usage watermark: a price-refresh cost rollback is not charged twice (1.0 -> 0.6 -> 1.2 totals 1.2)", async () => {
	const { dir, paths, rt, emit } = await makeUsageHarness("usage-wm-cost-rollback");
	try {
		emit("w1", { kind: "usage", generation: 1, usage: usage(1000, 600, 400), cost: 1.0 });
		expect(loadTeam(paths).members.w1?.cost).toBeCloseTo(1.0, 9);

		// Usage still grows while a pricing-table refresh lowers the cumulative cost to 0.6.
		emit("w1", { kind: "usage", generation: 1, usage: usage(2000, 1200, 800), cost: 0.6 });
		const afterRollback = loadTeam(paths).members.w1!;
		expect(afterRollback.cost).toBeCloseTo(1.0, 9);
		expect(afterRollback.usageWatermark?.cost).toBeCloseTo(1.0, 9);

		emit("w1", { kind: "usage", generation: 1, usage: usage(3000, 1800, 1200), cost: 1.2 });
		const afterRecovery = loadTeam(paths).members.w1!;
		expect(afterRecovery.cost).toBeCloseTo(1.2, 9);
		expect(afterRecovery.usage!.total).toBe(3000);
		expect(afterRecovery.usageWatermark?.cost).toBeCloseTo(1.2, 9);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("member usage watermark: total rollback with item/cost growth still absorbs the positive deltas", async () => {
	const { dir, paths, rt, emit } = await makeUsageHarness("usage-wm-total-rollback");
	try {
		emit("w1", { kind: "usage", generation: 1, usage: usage(200, 100, 100), cost: 1.0 });

		// total regresses 200 -> 150, but input grows 100 -> 150 and cost grows 1.0 -> 1.4.
		emit("w1", { kind: "usage", generation: 1, usage: usage(150, 150, 30), cost: 1.4 });
		const afterPartialGrowth = loadTeam(paths).members.w1!;
		expect(afterPartialGrowth.usage!.input).toBe(150);
		expect(afterPartialGrowth.usage!.output).toBe(100);
		expect(afterPartialGrowth.usage!.total).toBe(250);
		expect(afterPartialGrowth.cost).toBeCloseTo(1.4, 9);
		expect(afterPartialGrowth.usageWatermark).toEqual({
			usage: { input: 150, output: 100, cacheRead: 0, cacheWrite: 0, total: 200 },
			cost: 1.4,
		});

		// All usage items regress, only cost grows 1.4 -> 1.5: the cost delta must still be booked.
		emit("w1", { kind: "usage", generation: 1, usage: usage(170, 150, 20), cost: 1.5 });
		const afterCostOnly = loadTeam(paths).members.w1!;
		expect(afterCostOnly.usage!.total).toBe(250);
		expect(afterCostOnly.cost).toBeCloseTo(1.5, 9);
		expect(afterCostOnly.usageWatermark?.cost).toBeCloseTo(1.5, 9);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("member usage watermark: duplicate identical usage events are not double-counted", async () => {
	const { dir, paths, rt, emit } = await makeUsageHarness("usage-wm-duplicate");
	try {
		const snapshot = { kind: "usage" as const, generation: 1, usage: usage(1000, 600, 400), cost: 0.75 };
		emit("w1", snapshot);
		const first = loadTeam(paths).members.w1!;
		emit("w1", snapshot);
		const second = loadTeam(paths).members.w1!;
		expect(second.usage!).toEqual(first.usage);
		expect(second.cost).toBeCloseTo(0.75, 9);
		expect(second.usage!.total).toBe(1000);
		expect(second.usageWatermark).toEqual({ usage: usage(1000, 600, 400), cost: 0.75 });
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
