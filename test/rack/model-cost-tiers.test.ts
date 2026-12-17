import { expect, it } from "vitest";
import {
	type ModelCostRates,
	type ModelCostTier,
	type ModelLikeForCost,
	reconcileUsageCost,
	resolveModelCostRates,
} from "../../src/rack/model-cost.ts";

const baseRates: ModelCostRates = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 };
const tierLow: ModelCostTier = {
	inputTokensAbove: 100_000,
	input: 3,
	output: 15,
	cacheRead: 0.15,
	cacheWrite: 0,
};
const tierHigh: ModelCostTier = {
	inputTokensAbove: 200_000,
	input: 4,
	output: 20,
	cacheRead: 0.2,
	cacheWrite: 0,
};

function routedModels(costA: ModelCostRates, costB: ModelCostRates): ModelLikeForCost[] {
	return [
		{ provider: "magpie", id: "group/sol", cost: baseRates },
		{ provider: "magpie", id: "vendor-a/routed-model", cost: costA },
		{ provider: "magpie", id: "vendor-b/routed-model", cost: costB },
	];
}

function registryOf(models: readonly ModelLikeForCost[]) {
	return { getAll: () => models };
}

it("model-cost tiers: routing candidates with identical base rates but different tiers are ambiguous (return undefined)", () => {
	// Candidate A carries a tier; candidate B has only base rates. Before the fix only the base rates entered
	// ratesSignature, so the first candidate's tiered table was wrongly adopted as if all candidates agreed.
	const models = routedModels({ ...baseRates, tiers: [tierHigh] }, { ...baseRates });
	const resolved = resolveModelCostRates(registryOf(models), {
		provider: "magpie",
		requestedModel: "group/sol",
		responseModel: "routed/routed-model",
	});
	expect(resolved, `different tier tables must be treated as ambiguous: ${JSON.stringify(resolved)}`).toBeUndefined();
});

it("model-cost tiers: routing candidates differing only in tier threshold or tier rates are ambiguous", () => {
	const thresholdDiff = routedModels(
		{ ...baseRates, tiers: [tierHigh] },
		{ ...baseRates, tiers: [{ ...tierHigh, inputTokensAbove: 250_000 }] },
	);
	expect(
		resolveModelCostRates(registryOf(thresholdDiff), {
			provider: "magpie",
			requestedModel: "group/sol",
			responseModel: "routed/routed-model",
		}),
		"a different tier threshold must make the candidates ambiguous",
	).toBeUndefined();

	const rateDiff = routedModels(
		{ ...baseRates, tiers: [tierHigh] },
		{ ...baseRates, tiers: [{ ...tierHigh, input: 5 }] },
	);
	expect(
		resolveModelCostRates(registryOf(rateDiff), {
			provider: "magpie",
			requestedModel: "group/sol",
			responseModel: "routed/routed-model",
		}),
		"a different tier rate must make the candidates ambiguous",
	).toBeUndefined();
});

it("model-cost tiers: routing candidates with matching tiers still resolve regardless of tier order", () => {
	const models = routedModels(
		{ ...baseRates, tiers: [tierHigh, tierLow] },
		{ ...baseRates, tiers: [tierLow, tierHigh] },
	);
	const resolved = resolveModelCostRates(registryOf(models), {
		provider: "magpie",
		requestedModel: "group/sol",
		responseModel: "routed/routed-model",
	});
	expect(resolved).toBe(models[1]?.cost);

	// An empty tiers array is equivalent to no tiers and must not block resolution.
	const emptyTiers = routedModels({ ...baseRates, tiers: [] }, { ...baseRates });
	expect(
		resolveModelCostRates(registryOf(emptyTiers), {
			provider: "magpie",
			requestedModel: "group/sol",
			responseModel: "routed/routed-model",
		}),
	).toBe(emptyTiers[1]?.cost);
});

it("model-cost tiers: ambiguous tiered candidates keep the provider-billed cost instead of guessing a tier table", () => {
	const models = routedModels({ ...baseRates, tiers: [tierHigh] }, { ...baseRates });
	const reconciled = reconcileUsageCost(
		{
			input: 150_000,
			output: 1_000,
			cacheRead: 0,
			cacheWrite: 0,
			cost: {
				input: 0.3,
				output: 0.01,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0.31,
				totalFromProvider: false,
			},
		},
		{
			provider: "magpie",
			requestedModel: "group/sol",
			responseModel: "routed/routed-model",
			registry: registryOf(models),
		},
	);
	expect(Math.abs(reconciled.cost - 0.31), `ambiguous tier tables must not overwrite the cost: ${reconciled.cost}`).toBeLessThan(1e-9);
});
