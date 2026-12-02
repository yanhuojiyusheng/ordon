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

/** 计算达到 10 人及以上时触发审批的单批最小人数（现有规模 × 增幅阈值，向上取整，至少 1 人）。 */
export function approvalBatchThreshold(current: number, growthApprovalThreshold: number): number {
	return Math.max(1, Math.ceil(Number((current * growthApprovalThreshold).toPrecision(12))));
}

/**
 * 按人数硬上限和增长额度判断是否能招、是否需要用户审批。
 *
 * - 空团队的第一批一定审批。
 * - 已有团队招完仍少于 10 人时免审批（直接入册）。
 * - 招完达到 10 人及以上后，单批人数达到现有规模的 growthApprovalThreshold（默认 30%，向上取整；
 *   例如 10 人时一次招 3 人及以上）需要审批，低于该批量直接入册。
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

	if (current === 0) {
		return { allowed: true, needsApproval: true, smallQuota: false, reason: `batch ${batch}: first hire: team is empty` };
	}

	if (next < HIRE_APPROVAL_MIN_SIZE) {
		return { allowed: true, needsApproval: false, smallQuota: true, reason: `small team: ${current}→${next} (< ${HIRE_APPROVAL_MIN_SIZE})` };
	}

	const growth = batch / current;
	const thresholdBatch = approvalBatchThreshold(current, config.growthApprovalThreshold);
	const overGrowth = batch >= thresholdBatch;
	const smallQuota = !overGrowth;

	if (!overGrowth) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `small growth: ${current}→${next} (batch ${batch} < ${thresholdBatch}, +${pct(growth)} within ${pct(config.growthApprovalThreshold)})`,
		};
	}

	return {
		allowed: true,
		needsApproval: true,
		smallQuota,
		reason: `batch ${batch}: ≥ ${thresholdBatch} (ceil(${current}×${pct(config.growthApprovalThreshold)}), +${pct(growth)})`,
	};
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
