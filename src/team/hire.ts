import type { StewardConfig, Team } from "./types.js";

/** Verdict for one hire request. */
export interface HireVerdict {
	/** Whether hiring is allowed (false = hard refusal when exceeding maxTeamSize). */
	allowed: boolean;
	/** Whether human approval is required (always false: only maxTeamSize gates hiring). */
	needsApproval: boolean;
	/** Whether this batch joins the roster directly without approval. */
	smallQuota: boolean;
	/** Explanation for humans and logs (English). */
	reason: string;
	/** The Chinese original of the same explanation (the zh counterpart of `reason`), for panels/logs per language. */
	reasonZh: string;
}

/** `num/10^scale`: restore a decimal literal from the config to an exact fraction; non-finite, non-positive or invalid literals return undefined. */
function decimalRatio(ratio: number): { num: bigint; scale: number } | undefined {
	if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
	const match = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(ratio));
	if (!match) return undefined;
	const [, intPart = "0", fracPart = "", exponentText] = match;
	const exponent = exponentText === undefined ? 0 : Number(exponentText);
	let digits = `${intPart}${fracPart}`;
	let scale = fracPart.length - exponent;
	if (scale < 0) {
		digits += "0".repeat(-scale);
		scale = 0;
	}
	return { num: BigInt(digits), scale };
}

/** Legacy helper: exact round-up batch count for a decimal ratio (BigInt integer arithmetic, no float noise). */
export function approvalBatchThreshold(current: number, growthApprovalThreshold: number): number {
	const size = Math.max(0, Math.trunc(Number.isFinite(current) ? current : 0));
	const ratio = decimalRatio(growthApprovalThreshold);
	if (!ratio || size === 0) return 1;
	const unit = BigInt(10) ** BigInt(ratio.scale);
	const batch = Number((BigInt(size) * ratio.num + unit - BigInt(1)) / unit);
	return Math.max(1, batch);
}

/**
 * Decide whether hiring is allowed by the hard member cap (`maxTeamSize`).
 *
 * - Every batch within `maxTeamSize` (empty team or existing team, permanent or temporary) joins directly with no user approval.
 * - A total above `maxTeamSize` → hard refusal.
 */
export function evaluateHire(
	team: Team,
	config: StewardConfig,
	batch = 1,
	options?: { temporaryCount?: number },
): HireVerdict {
	const current = Object.keys(team.members).length;
	const next = current + batch;
	if (next > config.maxTeamSize) {
		return {
			allowed: false,
			needsApproval: false,
			smallQuota: false,
			reason: `hard cap reached: ${current}+${batch}=${next} > ${config.maxTeamSize}`,
			reasonZh: `已达团队人数硬上限：${current}+${batch}=${next} > ${config.maxTeamSize}`,
		};
	}

	const temporaryCount = Math.min(
		batch,
		Math.max(0, Math.trunc(Number.isFinite(options?.temporaryCount) ? (options?.temporaryCount ?? 0) : 0)),
	);
	const permanentCount = batch - temporaryCount;

	if (temporaryCount > 0 && permanentCount === 0) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `temporary expansion: ${current}→${next} (+${temporaryCount} temporary, ≤ maxTeamSize ${config.maxTeamSize})`,
			reasonZh: `临时增援：${current}→${next}（+${temporaryCount} 名临时成员，≤ 硬上限 ${config.maxTeamSize}）`,
		};
	}

	return {
		allowed: true,
		needsApproval: false,
		smallQuota: true,
		reason: `within maxTeamSize: ${current}→${next} (≤ ${config.maxTeamSize})`,
		reasonZh: `未超最大人数上限：${current}→${next}（≤ ${config.maxTeamSize}）`,
	};
}

/** Approval outcome record, for the panel/log. Whether the user rejected does not belong here — that is `HireRequest.status`. */
export interface ApprovalRecord {
	kind: "hire";
	/** Member names in this batch. */
	member: string;
	/** The whole batch, listed for humans in the panel. */
	batch: string[];
	requestedAt: number;
	/** `auto-approved` = small amount, no approval; `approved` = the user approved a persisted request. */
	outcome: "auto-approved" | "approved";
	detail: string;
}
