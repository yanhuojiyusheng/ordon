import { expect, it } from "vitest";
import { fmtTok } from "../../src/tui/cost/render-format.ts";
import { renderBossSchedulingPlain } from "../../src/tui/cost/model.ts";
import type { BossSchedulingCategoryKey, SchedulingEfficiencyKpis } from "../../src/workflow/scheduling-cost.ts";

function compactTok(tokens: number): string {
	const analysis = {
		hasBossTurns: true,
		categories: [
			{
				key: "planning" as BossSchedulingCategoryKey,
				turns: 1,
				tokens,
				inputTokens: 0,
				uncachedInputTokens: 0,
				outputTokens: 0,
				cost: 0,
				tokenShare: 0,
				costShare: 0,
			},
		],
		kpis: {
			bossTurns: 1,
			avgInputPerWake: undefined,
			avgUncachedInputPerWake: undefined,
			completedTasks: 0,
			statusMeasurementMode: "exact",
			repeatedStatusTokenShare: undefined,
			repeatedStatusTokens: 0,
			noopWakes: 0,
			noopWakeRate: undefined,
			noopWakeCost: 0,
			reviewTokens: 0,
			devTokens: 0,
			uncachedCostExact: true,
			bossCacheHitRate: undefined,
			overallCacheHitRate: undefined,
			bossUncachedInputCost: 0,
			overallUncachedInputCost: 0,
			totalVerifyRuns: 0,
		} as SchedulingEfficiencyKpis,
	};
	const line = renderBossSchedulingPlain(analysis, "en")[1] ?? "";
	return /Task planning: (.+) tok/.exec(line)?.[1] ?? "";
}

it("fmtTok promotes rounded values instead of overflowing a tier width", () => {
	expect(fmtTok(99_949)).toBe("99.9k");
	for (const n of [99_950, 99_999]) expect(fmtTok(n)).toBe("100k");

	expect(fmtTok(999_499)).toBe("999k");
	for (const n of [999_500, 999_600, 999_999]) expect(fmtTok(n)).toBe("1.0M");

	expect(fmtTok(9_994_999)).toBe("9.99M");
	for (const n of [9_995_000, 9_996_000, 9_999_999]) expect(fmtTok(n)).toBe("10.0M");

	expect(fmtTok(999_949_999)).toBe("999.9M");
	for (const n of [999_950_000, 999_999_999]) expect(fmtTok(n)).toBe("1.00B");

	expect(fmtTok(9_999)).toBe("9999");
	expect(fmtTok(10_000)).toBe("10.0k");
	expect(fmtTok(100_000)).toBe("100k");
	expect(fmtTok(1_000_000)).toBe("1.00M");
	expect(fmtTok(10_000_000)).toBe("10.0M");
	expect(fmtTok(1_000_000_000)).toBe("1.00B");
	expect(fmtTok(Number.NaN)).toBe("NaN");
});

it("fmtCompactTok promotes rounded k values to M instead of showing 1000.0k", () => {
	expect(compactTok(999)).toBe("999");
	expect(compactTok(1_000)).toBe("1.0k");
	expect(compactTok(999_949)).toBe("999.9k");
	for (const n of [999_950, 999_999]) expect(compactTok(n)).toBe("1.00M");
	expect(compactTok(1_000_000)).toBe("1.00M");
});
