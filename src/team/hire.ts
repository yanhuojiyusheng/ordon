import type { StewardConfig, Team } from "./types.js";

/** 一次招人请求的判定。 */
export interface HireVerdict {
	/** 是否允许招（false = 硬拒，连审批都不用问）。 */
	allowed: boolean;
	/** 是否需要人工审批。 */
	needsApproval: boolean;
	/** 是否属于「小额度」——审批超时后唯一能自批的情形。 */
	smallQuota: boolean;
	/** 给人和日志看的解释。 */
	reason: string;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

/**
 * 判断一次招人：是否需要审批、能否硬拒、超时能不能自批。
 *
 * - 增幅 = 批次人数 / 当前人数。**空团队的第一批也一定审批**：团队组建是用户拍板的事，
 *   不是模型自己说了算（开张免审曾导致「一个框都没弹就直接上线三个成员」）。
 * - 小额度 = 增幅 ≤ growthApprovalThreshold **且** 招完总数 ≤ absoluteApprovalThreshold。
 * - 命中阈值（增幅超限 **或** 总数超限）→ 需要人工审批。
 * - 总数超过 maxTeamSize → 硬拒，审批也不放行。
 */
export function evaluateHire(team: Team, config: StewardConfig, batch = 1): HireVerdict {
	const current = Object.keys(team.members).length;
	const next = current + batch;
	// 空团队的第一批：没有相对增幅可言，但这是最需要用户点头的一次（见上）。
	// 空团队没有相对增幅可言，但「从 0 到 N」是最该让人点头的一次，所以按 +∞ 处理。
	const growth = current === 0 ? Number.POSITIVE_INFINITY : batch / current;

	if (next > config.maxTeamSize) {
		return {
			allowed: false,
			needsApproval: false,
			smallQuota: false,
			reason: `hard cap reached: ${current}+${batch}=${next} > ${config.maxTeamSize}`,
		};
	}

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
