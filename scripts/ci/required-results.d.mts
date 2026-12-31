export interface NeedsEntry {
	result?: string;
}

export interface GateEvaluation {
	ok: boolean;
	errors: string[];
	rows: Array<{ job: string; result: string; status: "pass" | "skip-ok" | "fail" }>;
}

export declare const ALWAYS_REQUIRED_JOBS: readonly string[];
export declare const CODE_LANE_JOBS: readonly string[];
export declare function evaluateRequiredResults(
	needs: Record<string, NeedsEntry | undefined>,
	codeLane: boolean,
): GateEvaluation;
