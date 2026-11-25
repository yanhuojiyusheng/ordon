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
 * - 增幅 = 1 / 当前人数（一次只招一个）；空团队招第一个人视为 0（开张，不审批）。
 * - 小额度 = 增幅 ≤ growthApprovalThreshold **且** 招完总数 ≤ absoluteApprovalThreshold。
 * - 命中阈值（增幅超限 **或** 总数超限）→ 需要人工审批。
 * - 总数超过 maxTeamSize → 硬拒，审批也不放行。
 */
export function evaluateHire(team: Team, config: StewardConfig, batch = 1): HireVerdict {
	const current = Object.keys(team.members).length;
	const next = current + batch;
	// 空团队的第一批算「开张」，没有相对增幅可言；否则 +∞% 会让新项目永远招不到人。
	const growth = current === 0 ? 0 : batch / current;

	if (next > config.maxTeamSize) {
		return {
			allowed: false,
			needsApproval: false,
			smallQuota: false,
			reason: `hard cap reached: ${current}+${batch}=${next} > ${config.maxTeamSize}`,
		};
	}

	const overGrowth = growth > config.growthApprovalThreshold;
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
		overGrowth ? `growth +${pct(growth)} > ${pct(config.growthApprovalThreshold)}` : "",
		overTotal ? `total ${next} > ${config.absoluteApprovalThreshold}` : "",
	]
		.filter(Boolean)
		.join(", ");
	return { allowed: true, needsApproval: true, smallQuota, reason: `batch ${batch}: ${why}` };
}

/** 审批结果记录，用于落盘/面板/日志。 */
export interface ApprovalRecord {
	kind: "hire";
	/** 本批次的成员名。 */
	member: string;
	/** 本批次全员（含 codename），面板上列给人看。 */
	batch: string[];
	requestedAt: number;
	outcome: "auto-approved" | "approved" | "denied-by-user" | "denied-by-timeout" | "refused-by-cap";
	detail: string;
}

/**
 * 招人前的最后一道闸（支持批次）。
 *
 * 一次调用只最多弹**一个**框，文案里列清本批全员：阈值按「批次总量」算，
 * 所以招 3 个人也只问一次。
 *
 * `confirm` 返回 `true`/`false` 表示用户的选择，返回 `undefined` 表示超时或没有 UI。
 * 超时按「只在小额度内自批」处理——默认阈值下，命中阈值的请求就意味着超出小额度，因此超时即拒绝。
 */
export async function requestHireApproval(
	team: Team,
	config: StewardConfig,
	members: Array<{ name: string; codename?: string }>,
	confirm: (title: string, message: string, timeoutMs: number) => Promise<boolean | undefined>,
): Promise<{ verdict: HireVerdict; record: ApprovalRecord }> {
	const names = members.map((m) => m.name);
	const labeled = members.map((m) => (m.codename ? `${m.name}（${m.codename}）` : m.name));
	const verdict = evaluateHire(team, config, names.length);
	const base = { kind: "hire" as const, member: names.join(", "), batch: names, requestedAt: Date.now() };

	if (!verdict.allowed) {
		return { verdict, record: { ...base, outcome: "refused-by-cap", detail: verdict.reason } };
	}
	if (!verdict.needsApproval) {
		return { verdict, record: { ...base, outcome: "auto-approved", detail: verdict.reason } };
	}

	const seconds = Math.round(config.approvalTimeoutMs / 1000);
	const title = names.length === 1 ? `Hire ${labeled[0]}?` : `Hire ${names.length} members?`;
	const ok = await confirm(
		title,
		`${labeled.join("、")}\nTeam growth needs approval: ${verdict.reason}. Auto-deny in ${seconds}s.`,
		config.approvalTimeoutMs,
	);

	if (ok === true) {
		return { verdict, record: { ...base, outcome: "approved", detail: verdict.reason } };
	}
	if (ok === false) {
		return {
			verdict: { ...verdict, allowed: false, reason: "rejected by user" },
			record: { ...base, outcome: "denied-by-user", detail: verdict.reason },
		};
	}
	// 超时 / 无 UI：降级——只在小额度内能自批。
	if (verdict.smallQuota) {
		return {
			verdict,
			record: { ...base, outcome: "auto-approved", detail: `${verdict.reason} (approved after ${seconds}s timeout, small quota)` },
		};
	}
	return {
		verdict: { ...verdict, allowed: false, reason: `approval timed out after ${seconds}s and request exceeds small quota` },
		record: { ...base, outcome: "denied-by-timeout", detail: `${verdict.reason} (timeout, beyond small quota)` },
	};
}
