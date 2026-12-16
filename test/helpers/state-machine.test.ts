import { describe, expect, it } from "vitest";
import { createRng, resolveStateMachineSeeds, runStateMachine } from "./state-machine.ts";

describe("state-machine helper", () => {
	it("createRng produces identical deterministic sequences for the same seed", () => {
		const a = createRng(42);
		const b = createRng(42);
		for (let i = 0; i < 20; i += 1) {
			expect(a.next()).toBe(b.next());
			expect(a.int(0, 100)).toBe(b.int(0, 100));
		}
	});

	it("runStateMachine executes weighted actions, checks invariants per step, and formats reproducible failure traces", async () => {
		const report = await runStateMachine<{ count: number }, { count: number }>({
			seeds: [1, 2],
			stepsPerSeed: 10,
			setup: () => ({ model: { count: 0 }, sut: { count: 0 } }),
			actions: [
				{
					name: "inc",
					weight: 2,
					canRun: () => true,
					run(m, s) {
						m.count += 1;
						s.count += 1;
						return `${m.count}`;
					},
				},
				{
					name: "dec",
					weight: 1,
					canRun: (m) => m.count > 0,
					run(m, s) {
						m.count -= 1;
						s.count -= 1;
						return `${m.count}`;
					},
				},
			],
			invariants: [
				{
					name: "count matches and stays non-negative",
					check(m, s) {
						expect(s.count).toBe(m.count);
						expect(s.count).toBeGreaterThanOrEqual(0);
					},
				},
			],
		});
		expect(report.seedsRun).toBe(2);
		expect(report.totalSteps).toBe(20);
		expect(resolveStateMachineSeeds([10, 20]).length).toBeGreaterThanOrEqual(1);

		await expect(
			runStateMachine<{ count: number }, { count: number }>({
				seeds: [777],
				stepsPerSeed: 5,
				setup: () => ({ model: { count: 0 }, sut: { count: 0 } }),
				actions: [
					{
						name: "drift",
						canRun: () => true,
						run(m, s) {
							m.count += 1;
							s.count += 2;
							return "bad";
						},
					},
				],
				invariants: [
					{
						name: "INV-drift",
						check(m, s) {
							expect(s.count).toBe(m.count);
						},
					},
				],
			}),
		).rejects.toThrow(/INV-drift[\s\S]*STEWARD_SM_SEED=777[\s\S]*#1 drift\(bad\)/);
	});
});
