import { expect, it } from "vitest";
import { fmtRatePrecise, fmtTok, fmtUsd } from "../../src/tui/cost/render-format.ts";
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
	expect(fmtTok(999_949_999_999)).toBe("999.95B");
	for (const n of [999_950_000_000, 999_999_999_999]) expect(fmtTok(n)).toBe("1.00T");
	expect(fmtTok(1_000_000_000_000)).toBe("1.00T");
	expect(fmtTok(Number.NaN)).toBe("NaN");
});

it("fmtUsd promotes rounded values instead of overflowing a precision tier", () => {
	expect(fmtUsd(0.00994)).toBe("$0.0099");
	for (const cost of [0.00995, 0.00999]) expect(fmtUsd(cost)).toBe("$0.010");
	expect(fmtUsd(0.01)).toBe("$0.010");

	expect(fmtUsd(0.9994)).toBe("$0.999");
	for (const cost of [0.9995, 0.9996, 0.9999]) expect(fmtUsd(cost)).toBe("$1.00");
	expect(fmtUsd(1)).toBe("$1.00");

	expect(fmtUsd(99.994)).toBe("$99.99");
	for (const cost of [99.995, 99.996, 99.999]) expect(fmtUsd(cost)).toBe("$100.0");
	expect(fmtUsd(100)).toBe("$100.0");

	expect(fmtUsd(0)).toBe("$0.00");
	expect(fmtUsd(-1)).toBe("$0.00");
	expect(fmtUsd(Number.NaN)).toBe("$0.00");
	expect(fmtUsd(Number.POSITIVE_INFINITY)).toBe("$0.00");
});

it("fmtRatePrecise promotes rounded values at the 10% boundary", () => {
	expect(fmtRatePrecise(0.0994)).toBe("9.9%");
	for (const rate of [0.0995, 0.0996, 0.0999]) expect(fmtRatePrecise(rate)).toBe("10%");
	expect(fmtRatePrecise(0.1)).toBe("10%");
	expect(fmtRatePrecise(0)).toBe("0%");
	expect(fmtRatePrecise(-0.1)).toBe("0%");
	expect(fmtRatePrecise(Number.NaN)).toBe("-");
	expect(fmtRatePrecise(undefined)).toBe("-");
});

it("fmtCompactTok promotes rounded k values to M instead of showing 1000.0k", () => {
	expect(compactTok(999)).toBe("999");
	expect(compactTok(1_000)).toBe("1.0k");
	expect(compactTok(999_949)).toBe("999.9k");
	for (const n of [999_950, 999_999]) expect(compactTok(n)).toBe("1.00M");
	expect(compactTok(1_000_000)).toBe("1.00M");
});
