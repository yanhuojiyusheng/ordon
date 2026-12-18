/**
 * Model price-table parsing and cost reconciliation (pure TS, zero external runtime dependencies, strip-types safe).
 *
 * Background:
 * 1. When an OpenAI-compatible gateway or virtual group model (e.g. `magpie/group/sol`) is dynamically routed or downgraded server-side
 *    (e.g. `responseModel = "opendesign/deepseek-v4.1-flash-eco"`), the upstream `openai-completions` stream parser
 *    only sees the `model` object from the request and calls `calculateCost` with the requested model's price table, so the billed cost
 *    can deviate from the model that actually ran by 10-30x or more;
 * 2. If the model is hot-switched mid-session or `models.json` is refreshed dynamically while upstream reuses the old `Model` reference, the stale price table is billed as well.
 *
 * When `totalFromProvider !== true`, this module dynamically looks up the price table of the model that actually ran from the live
 * `ModelRegistry` / `ModelRuntime` (preferring `responseModel`, then `model`) and recomputes `cost` and its breakdown with the exact tiered formula Pi uses;
 * when the provider already returned authoritative billing (`totalFromProvider === true`) or no valid price table exists in the registry, existing costs are kept as-is.
 */

export interface ModelCostTier {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	inputTokensAbove: number;
}

export interface ModelCostRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: readonly ModelCostTier[];
}

export interface FallbackModelSpec {
	provider?: string;
	model?: string;
	cost?: ModelCostRates;
}

export interface ModelLikeForCost {
	provider: string;
	id: string;
	cost?: ModelCostRates;
	compat?: unknown;
}

/** Compatible with both Pi's foreground `ModelRegistry` (`find`/`getAll`) and the rack's `ModelRuntime` (`getModel`/`getModels`). */
export interface ModelCostRegistry {
	find?(provider: string, modelId: string): ModelLikeForCost | undefined;
	getModel?(provider: string, modelId: string): ModelLikeForCost | undefined;
	getAll?(): readonly ModelLikeForCost[];
	getModels?(providerId?: string): readonly ModelLikeForCost[];
}

export interface ReconciledCostBreakdown {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ReconciledUsage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	output: number;
	reasoning?: number;
	total: number;
	cost: number;
	costBreakdown?: ReconciledCostBreakdown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function optNonNeg(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function cleanStr(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function hasPositiveCost(cost: ModelCostRates | undefined): cost is ModelCostRates {
	if (!cost) return false;
	if (nonNeg(cost.input) > 0 || nonNeg(cost.output) > 0 || nonNeg(cost.cacheRead) > 0 || nonNeg(cost.cacheWrite) > 0) {
		return true;
	}
	if (Array.isArray(cost.tiers)) {
		return cost.tiers.some(
			(tier) =>
				nonNeg(tier.input) > 0 ||
				nonNeg(tier.output) > 0 ||
				nonNeg(tier.cacheRead) > 0 ||
				nonNeg(tier.cacheWrite) > 0,
		);
	}
	return false;
}

function ratesSignature(cost: ModelCostRates): string {
	const base = `${nonNeg(cost.input)}|${nonNeg(cost.output)}|${nonNeg(cost.cacheRead)}|${nonNeg(cost.cacheWrite)}`;
	const tiers = (Array.isArray(cost.tiers) ? cost.tiers : [])
		.map((tier) => ({
			above: nonNeg(tier.inputTokensAbove),
			input: nonNeg(tier.input),
			output: nonNeg(tier.output),
			cacheRead: nonNeg(tier.cacheRead),
			cacheWrite: nonNeg(tier.cacheWrite),
		}))
		.sort(
			(a, b) =>
				a.above - b.above ||
				a.input - b.input ||
				a.output - b.output ||
				a.cacheRead - b.cacheRead ||
				a.cacheWrite - b.cacheWrite,
		)
		.map((tier) => `${tier.above}/${tier.input}/${tier.output}/${tier.cacheRead}/${tier.cacheWrite}`)
		.join(";");
	return tiers ? `${base}|tiers:${tiers}` : base;
}

function findInRegistry(registry: ModelCostRegistry, provider: string, modelId: string): ModelLikeForCost | undefined {
	if (!provider || !modelId) return undefined;
	try {
		return registry.find?.(provider, modelId) ?? registry.getModel?.(provider, modelId);
	} catch {
		return undefined;
	}
}

function allFromRegistry(registry: ModelCostRegistry): readonly ModelLikeForCost[] {
	try {
		const list = registry.getAll?.() ?? registry.getModels?.();
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

/**
 * Resolve the price table of the model that actually ran from the live registry (always queried live; the session's initial model is never cached):
 * 1. on routing/downgrade (`responseModel !== requestedModel`), first consult the requested model's `compat.allowedFallbackModels`;
 * 2. exact-match `registry.find(provider, effectiveModel)`;
 * 3. if `effectiveModel` carries an upstream prefix (e.g. `opendesign/deepseek-v4.1-flash-eco`), try
 *    `(upstream, bare)` and `(provider, bare)` in order;
 * 4. in routing/downgrade scenarios, if still unresolved, scan the registry for unambiguous entries with the same `id` / `bare` and identical pricing.
 */
export function resolveModelCostRates(
	registry: ModelCostRegistry | undefined,
	input: { provider?: string; requestedModel?: string; responseModel?: string },
): ModelCostRates | undefined {
	if (!registry) return undefined;
	const provider = cleanStr(input.provider);
	const requested = cleanStr(input.requestedModel);
	const response = cleanStr(input.responseModel);
	const effective = response || requested;
	if (!effective) return undefined;
	const isRouted = Boolean(response && response !== requested);

	const slash = effective.indexOf("/");
	const upstream = slash > 0 ? effective.slice(0, slash) : "";
	const bare = slash > 0 && slash < effective.length - 1 ? effective.slice(slash + 1) : "";

	if (isRouted && provider && requested) {
		const reqModel = findInRegistry(registry, provider, requested);
		const compatRec = asRecord(reqModel?.compat);
		const fallbacks = Array.isArray(compatRec?.allowedFallbackModels)
			? (compatRec.allowedFallbackModels as readonly FallbackModelSpec[])
			: undefined;
		if (fallbacks) {
			const matched =
				fallbacks.find(
					(entry) => entry.model === response && (!entry.provider || entry.provider === provider) && hasPositiveCost(entry.cost),
				) ??
				(upstream && bare
					? fallbacks.find(
							(entry) => entry.provider === upstream && entry.model === bare && hasPositiveCost(entry.cost),
						)
					: undefined);
			if (matched?.cost) return matched.cost;
		}
	}

	if (provider) {
		const exact = findInRegistry(registry, provider, effective);
		if (exact && hasPositiveCost(exact.cost)) return exact.cost;
	}

	if (upstream && bare) {
		const viaUpstream = findInRegistry(registry, upstream, bare);
		if (viaUpstream && hasPositiveCost(viaUpstream.cost)) return viaUpstream.cost;
		if (provider) {
			const viaBareSameProvider = findInRegistry(registry, provider, bare);
			if (viaBareSameProvider && hasPositiveCost(viaBareSameProvider.cost)) return viaBareSameProvider.cost;
		}
	}

	if (!isRouted) return undefined;

	const all = allFromRegistry(registry);
	if (all.length === 0) return undefined;
	const suffix = bare ? `/${bare}` : "";
	const candidates = all.filter((m) => {
		if (!hasPositiveCost(m.cost)) return false;
		if (m.id === effective) return true;
		if (bare && (m.id === bare || m.id.endsWith(suffix))) return true;
		return false;
	});
	if (candidates.length === 0) return undefined;
	const sameProvider = provider ? candidates.filter((m) => m.provider === provider) : [];
	const pool = sameProvider.length > 0 ? sameProvider : candidates;
	const firstCost = pool[0]?.cost;
	if (!firstCost) return undefined;
	const sig = ratesSignature(firstCost);
	return pool.every((m) => m.cost && ratesSignature(m.cost) === sig) ? firstCost : undefined;
}

/** The same tiered billing formula as Pi's `calculateCost` (supports `tiers` and the 2x multiplier for 1h long cache writes). */
export function calculateCostFromRates(
	ratesSpec: ModelCostRates,
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number },
): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates: { input: number; output: number; cacheRead: number; cacheWrite: number } = ratesSpec;
	let matchedThreshold = -1;
	for (const tier of ratesSpec.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}
	const longWrite = Math.min(usage.cacheWrite, nonNeg(usage.cacheWrite1h));
	const shortWrite = Math.max(0, usage.cacheWrite - longWrite);
	const input = (nonNeg(rates.input) / 1e6) * usage.input;
	const output = (nonNeg(rates.output) / 1e6) * usage.output;
	const cacheRead = (nonNeg(rates.cacheRead) / 1e6) * usage.cacheRead;
	const cacheWrite = (nonNeg(rates.cacheWrite) * shortWrite + nonNeg(rates.input) * 2 * longWrite) / 1e6;
	const total = input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

/**
 * Extract tokens and cost from raw usage; if a live `registry` is supplied and billing is not provider-authoritative (`totalFromProvider !== true`),
 * recompute the cost with the latest price table of the model that actually ran (`responseModel ?? model`).
 */
export function reconcileUsageCost(
	rawUsage: unknown,
	context?: {
		provider?: string;
		requestedModel?: string;
		responseModel?: string;
		registry?: ModelCostRegistry;
	},
): ReconciledUsage {
	const u = asRecord(rawUsage);
	if (!u) {
		return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0 };
	}
	const input = nonNeg(u.input);
	const cacheRead = nonNeg(u.cacheRead);
	const cacheWrite = nonNeg(u.cacheWrite);
	const cacheWrite1h = optNonNeg(u.cacheWrite1h);
	const output = nonNeg(u.output);
	const reasoning = optNonNeg(u.reasoning);
	const total = nonNeg(u.totalTokens) || nonNeg(u.total) || input + output + cacheRead + cacheWrite;

	let cost = 0;
	let costBreakdown: ReconciledCostBreakdown | undefined;
	let totalFromProvider = false;
	const costField = u.cost;
	if (typeof costField === "number") {
		cost = nonNeg(costField);
	} else {
		const cb = asRecord(costField);
		if (cb) {
			totalFromProvider = cb.totalFromProvider === true;
			const ci = nonNeg(cb.input);
			const co = nonNeg(cb.output);
			const cr = nonNeg(cb.cacheRead);
			const cw = nonNeg(cb.cacheWrite);
			const ct = optNonNeg(cb.total);
			cost = ct ?? ci + co + cr + cw;
			if (ci > 0 || co > 0 || cr > 0 || cw > 0) {
				costBreakdown = { input: ci, output: co, cacheRead: cr, cacheWrite: cw };
			}
		}
	}

	if (!totalFromProvider && context?.registry && (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0)) {
		const rates = resolveModelCostRates(context.registry, {
			provider: context.provider,
			requestedModel: context.requestedModel,
			responseModel: context.responseModel,
		});
		if (rates) {
			const calc = calculateCostFromRates(rates, { input, output, cacheRead, cacheWrite, cacheWrite1h });
			cost = calc.total;
			costBreakdown =
				calc.input > 0 || calc.output > 0 || calc.cacheRead > 0 || calc.cacheWrite > 0
					? {
							input: calc.input,
							output: calc.output,
							cacheRead: calc.cacheRead,
							cacheWrite: calc.cacheWrite,
						}
					: undefined;
		}
	}

	return {
		input,
		cacheRead,
		cacheWrite,
		...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
		output,
		...(reasoning !== undefined ? { reasoning } : {}),
		total,
		cost,
		...(costBreakdown ? { costBreakdown } : {}),
	};
}

/**
 * Aggregate full token counts and reconciled cost for one Pi session entry (shared by the foreground boss and rack members).
 * Every `assistant` message and every `usage` entry carrying `provider`/`model` is reconciled against the live price table.
 */
export function summarizeSessionUsage(
	entries: readonly unknown[] | undefined,
	registry?: ModelCostRegistry,
): { usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }; cost: number } | undefined {
	if (!Array.isArray(entries) || entries.length === 0) return undefined;
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let cost = 0;

	const add = (
		rawUsage: unknown,
		ctx?: { provider?: string; requestedModel?: string; responseModel?: string },
	): void => {
		if (!rawUsage || typeof rawUsage !== "object") return;
		const parsed = reconcileUsageCost(rawUsage, registry && ctx ? { ...ctx, registry } : undefined);
		usage.input += parsed.input;
		usage.output += parsed.output;
		usage.cacheRead += parsed.cacheRead;
		usage.cacheWrite += parsed.cacheWrite;
		usage.total += parsed.total;
		cost += parsed.cost;
	};

	for (const raw of entries) {
		const entry = asRecord(raw);
		if (!entry) continue;
		if (entry.type === "usage") {
			add(entry.usage, {
				provider: cleanStr(entry.provider) || undefined,
				requestedModel: cleanStr(entry.model) || undefined,
			});
		} else if (entry.type === "branch_summary" || entry.type === "compaction") {
			add(entry.usage);
		} else if (entry.type === "message") {
			const msg = asRecord(entry.message);
			if (!msg) continue;
			if (msg.role === "assistant") {
				add(msg.usage, {
					provider: cleanStr(msg.provider) || undefined,
					requestedModel: cleanStr(msg.model) || undefined,
					responseModel: cleanStr(msg.responseModel) || undefined,
				});
			} else if (msg.role === "toolResult" && msg.usage) {
				add(msg.usage);
			}
		}
	}
	return usage.total > 0 || cost > 0 ? { usage, cost } : undefined;
}
