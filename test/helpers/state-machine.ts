/**
 * Deterministic, zero-dependency model-based state-machine testing harness.
 *
 * Supports:
 * - Seeded PRNG (Mulberry32) with `STEWARD_SM_SEED` override for instant deterministic replay.
 * - Weighted action selection over dynamically enabled transitions (`canRun`).
 * - Per-step invariant checking against both the real SUT and a lightweight reference model.
 * - Rich diagnostic failure reports printing the exact seed, failed invariant, and numbered execution trace.
 */

export interface SeededRng {
	readonly seed: number;
	/** Uniform float in `[0, 1)`. */
	next(): number;
	/** Uniform integer in `[min, max]` inclusive. */
	int(min: number, max: number): number;
	/** Return true with probability `probability` (`0..1`). */
	chance(probability: number): boolean;
	/** Pick one element from a non-empty readonly array. */
	pick<T>(items: readonly T[]): T;
	/** Pick one item using positive weights. */
	pickWeighted<T>(items: readonly T[], weightOf: (item: T) => number): T;
}

/** Create a deterministic Mulberry32 PRNG from an integer seed. */
export function createRng(seed: number): SeededRng {
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		seed: seed >>> 0,
		next,
		int(min: number, max: number): number {
			if (max <= min) return min;
			return min + Math.floor(next() * (max - min + 1));
		},
		chance(probability: number): boolean {
			return next() < probability;
		},
		pick<T>(items: readonly T[]): T {
			if (items.length === 0) throw new Error("SeededRng.pick called on empty array");
			return items[Math.floor(next() * items.length)]!;
		},
		pickWeighted<T>(items: readonly T[], weightOf: (item: T) => number): T {
			if (items.length === 0) throw new Error("SeededRng.pickWeighted called on empty array");
			let total = 0;
			const weights = items.map((item) => {
				const w = Math.max(0, weightOf(item));
				total += w;
				return w;
			});
			if (total <= 0) return items[0]!;
			let cursor = next() * total;
			for (let i = 0; i < items.length; i += 1) {
				cursor -= weights[i]!;
				if (cursor <= 0) return items[i]!;
			}
			return items[items.length - 1]!;
		},
	};
}

export interface StateMachineAction<Model, Sut> {
	/** Short action identifier for traces and diagnostics. */
	readonly name: string;
	/** Relative sampling weight (defaults to 1). */
	readonly weight?: number;
	/** Whether this action is currently valid to execute. */
	canRun(model: Model, sut: Sut): boolean;
	/** Execute the transition against both `sut` and `model`; optionally return a concise trace detail string. */
	run(model: Model, sut: Sut, rng: SeededRng): Promise<string | void> | string | void;
}

export interface StateMachineInvariant<Model, Sut> {
	/** Stable invariant identifier (e.g. `INV-1: no settled task resurrection`). */
	readonly name: string;
	/** Throw (or use Vitest `expect`) when the invariant does not hold. */
	check(model: Model, sut: Sut, context: { seed: number; step: number; lastAction: string }): Promise<void> | void;
}

export interface StateMachineRunSpec<Model, Sut> {
	readonly seeds: readonly number[];
	readonly stepsPerSeed: number;
	setup(seed: number): Promise<{ model: Model; sut: Sut }> | { model: Model; sut: Sut };
	teardown?(model: Model, sut: Sut): Promise<void> | void;
	readonly actions: readonly StateMachineAction<Model, Sut>[];
	readonly invariants: readonly StateMachineInvariant<Model, Sut>[];
}

export interface StateMachineRunReport {
	readonly seedsRun: number;
	readonly totalSteps: number;
	readonly actionCounts: Readonly<Record<string, number>>;
}

function formatTrace(seed: number, trace: readonly string[], phase: string, err: unknown): Error {
	const msg = err instanceof Error ? err.message : String(err);
	const lines = [
		`State-machine failure on seed=${seed} during ${phase}:`,
		`  ${msg}`,
		`Reproduce with: STEWARD_SM_SEED=${seed}`,
		"Action trace:",
		...(trace.length > 0 ? trace.map((line) => `  ${line}`) : ["  (before step 1)"]),
	];
	const wrapped = new Error(lines.join("\n"));
	if (err instanceof Error && err.stack) {
		wrapped.cause = err;
	}
	return wrapped;
}

/**
 * Resolve the seed list for a state-machine test: honors `STEWARD_SM_SEED` (single seed or comma-separated seeds)
 * so any CI failure can be replayed deterministically in one run.
 */
export function resolveStateMachineSeeds(defaultSeeds: readonly number[]): number[] {
	const env = process.env.STEWARD_SM_SEED?.trim();
	if (!env) return [...defaultSeeds];
	const parsed = env
		.split(",")
		.map((part) => Number.parseInt(part.trim(), 10))
		.filter((n) => Number.isFinite(n));
	return parsed.length > 0 ? parsed : [...defaultSeeds];
}

/** Execute a model-based state-machine suite across all configured seeds and assert every invariant after every step. */
export async function runStateMachine<Model, Sut>(
	spec: StateMachineRunSpec<Model, Sut>,
): Promise<StateMachineRunReport> {
	const actionCounts: Record<string, number> = {};
	let totalSteps = 0;

	for (const seed of spec.seeds) {
		const rng = createRng(seed);
		const trace: string[] = [];
		const { model, sut } = await spec.setup(seed);
		try {
			for (const inv of spec.invariants) {
				try {
					await inv.check(model, sut, { seed, step: 0, lastAction: "init" });
				} catch (err) {
					throw formatTrace(seed, trace, `invariant "${inv.name}" at step 0 (init)`, err);
				}
			}

			for (let step = 1; step <= spec.stepsPerSeed; step += 1) {
				const enabled = spec.actions.filter((action) => action.canRun(model, sut));
				if (enabled.length === 0) break;
				const chosen = rng.pickWeighted(enabled, (action) => action.weight ?? 1);
				let detail: string | void;
				try {
					detail = await chosen.run(model, sut, rng);
				} catch (err) {
					trace.push(`#${step} ${chosen.name} -> THREW`);
					throw formatTrace(seed, trace, `action "${chosen.name}" at step ${step}`, err);
				}
				const label = detail ? `${chosen.name}(${detail})` : chosen.name;
				trace.push(`#${step} ${label}`);
				actionCounts[chosen.name] = (actionCounts[chosen.name] ?? 0) + 1;
				totalSteps += 1;

				for (const inv of spec.invariants) {
					try {
						await inv.check(model, sut, { seed, step, lastAction: label });
					} catch (err) {
						throw formatTrace(seed, trace, `invariant "${inv.name}" after step ${step} [${label}]`, err);
					}
				}
			}
		} finally {
			await spec.teardown?.(model, sut);
		}
	}

	return {
		seedsRun: spec.seeds.length,
		totalSteps,
		actionCounts,
	};
}
