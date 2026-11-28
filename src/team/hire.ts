import type { StewardConfig, Team } from "./types.js";

/** 一次招人请求的判定。 */
export interface HireVerdict {
	/** 是否允许招（false = 硬拒，连审批都不用问）。 */
	allowed: boolean;
	/** 是否需要人工审批。 */
	needsApproval: boolean;
	/** 是否属于可直接入册的「小额度」。 */
	smallQuota: boolean;
	/** 给人和日志看的解释。 */
	reason: string;
}

const HIRE_APPROVAL_MIN_SIZE = 10;
const pct = (n: number) => `${Math.round(n * 100)}%`;

/**
 * 按人数硬上限和增长额度判断是否能招、是否需要用户审批。
 *
 * - 空团队的第一批一定审批。
 * - 已有团队招完仍少于 10 人时免审批。招完达到 10 人后，按增幅与总数阈值判断。
 * - 总数超过 maxTeamSize → 硬拒，审批也不放行。
 */
export function evaluateHire(team: Team, config: StewardConfig, batch = 1): HireVerdict {
	const current = Object.keys(team.members).length;
	const next = current + batch;
	if (next > config.maxTeamSize) {
		return {
			allowed: false,
			needsApproval: false,
			smallQuota: false,
			reason: `hard cap reached: ${current}+${batch}=${next} > ${config.maxTeamSize}`,
		};
	}

	if (current > 0 && next < HIRE_APPROVAL_MIN_SIZE) {
		return { allowed: true, needsApproval: false, smallQuota: true, reason: `small team: ${current}→${next} (< ${HIRE_APPROVAL_MIN_SIZE})` };
	}

	const growth = current === 0 ? Number.POSITIVE_INFINITY : batch / current;
	const overGrowth = current === 0 || growth > config.growthApprovalThreshold;
	const overTotal = next > config.absoluteApprovalThreshold;
	const smallQuota = !overGrowth && !overTotal;

	if (!overGrowth && !overTotal) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `small growth: ${current}→${next} (batch ${batch}), +${pct(growth)} within ${pct(config.growthApprovalThreshold)} and total ≤ ${config.absoluteApprovalThreshold}`,
		};
	}

	const why = [
		current === 0
			? "first hire: team is empty"
			: overGrowth
				? `growth +${pct(growth)} > ${pct(config.growthApprovalThreshold)}`
				: "",
		overTotal ? `total ${next} > ${config.absoluteApprovalThreshold}` : "",
	]
		.filter(Boolean)
		.join(", ");
	return { allowed: true, needsApproval: true, smallQuota, reason: `batch ${batch}: ${why}` };
}

/** 审批结果记录，用于面板/日志。用户拒绝与否不在这里——那是 `HireRequest.status`。 */
export interface ApprovalRecord {
	kind: "hire";
	/** 本批次的成员名。 */
	member: string;
	/** 本批次全员，面板上列给人看。 */
	batch: string[];
	requestedAt: number;
	/** `auto-approved` = 小额度免审；`approved` = 用户批准了持久化申请。 */
	outcome: "auto-approved" | "approved";
	detail: string;
}
