import type { BilingualText } from "../i18n/index.js";
import type { StewardConfig, Team } from "./types.js";

/** Verdict for one hire request. */
export interface HireVerdict {
	/** Whether hiring is allowed (false = hard refusal, not even approval is asked). */
	allowed: boolean;
	/** Whether human approval is required. */
	needsApproval: boolean;
	/** Whether this is a "small amount" that joins the roster directly. */
	smallQuota: boolean;
	/** Explanation for humans and logs (English). */
	reason: string;
	/** The Chinese original of the same explanation (the zh counterpart of `reason`), for the approval panel to pick per language. */
	reasonZh: string;
}

const HIRE_APPROVAL_MIN_SIZE = 10;
const pct = (n: number) => `${Math.round(n * 100)}%`;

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

/**
 * Exact percentage text of a threshold (`0.3 → "30%"`, `0.301 → "30.1%"`, `0.3000000000001 → "30.00000000001%"`).
 *
 * `pct()` must not be reused: it is the coarse display for "this batch's growth" (`Math.round`); using it to print
 * a threshold would show `0.301` as `30%` — a reader recomputing `ceil(10×30%)=3` would find the threshold is 4 and
 * think the implementation is wrong. A threshold must be printed exactly from the configured literal.
 */
function exactPercent(ratio: number): string {
	const exact = decimalRatio(ratio);
	if (!exact) return pct(ratio);
	const scaled = (exact.num * BigInt(100)).toString();
	if (exact.scale === 0) return `${scaled}%`;
	const padded = scaled.padStart(exact.scale + 1, "0");
	const integer = padded.slice(0, padded.length - exact.scale);
	const fraction = padded.slice(padded.length - exact.scale).replace(/0+$/, "");
	return `${integer}${fraction ? `.${fraction}` : ""}%`;
}

/**
 * The threshold sentence. Do not write it as an equation: on the 0 step `ceil(10×0%)` yields 0, which differs from the threshold of 1, so an equation only makes readers think it is miscomputed.
 */
function thresholdPhrase(current: number, growth: number): BilingualText {
	const exact = decimalRatio(growth);
	if (!exact || exact.num === BigInt(0)) {
		return {
			en: "approval threshold 1 person (growth threshold 0%, minimum batch of 1)",
			zh: "审批门槛 1 人（增幅阈值 0%，按最小批次 1 执行）",
		};
	}
	const people = approvalBatchThreshold(current, growth);
	const pctText = exactPercent(growth);
	return {
		en: `approval threshold ${people} people (growth ${pctText})`,
		zh: `审批门槛 ${people} 人（增幅 ${pctText}）`,
	};
}

/** The minimum people per batch that triggers approval once the team has 10+: exactly rounded up from the decimal literal in the config (BigInt integer arithmetic, no float noise). */
export function approvalBatchThreshold(current: number, growthApprovalThreshold: number): number {
	const size = Math.max(0, Math.trunc(Number.isFinite(current) ? current : 0));
	const ratio = decimalRatio(growthApprovalThreshold);
	if (!ratio || size === 0) return 1;
	const unit = BigInt(10) ** BigInt(ratio.scale);
	const batch = Number((BigInt(size) * ratio.num + unit - BigInt(1)) / unit);
	return Math.max(1, batch);
}

/**
 * Decide whether hiring is allowed and whether user approval is needed, by the hard member cap and the growth quota.
 *
 * - An empty team's first batch always needs approval.
 * - While the team stays under 10 after hiring, no approval (joins directly).
 * - Once hiring brings the team to 10+, a batch reaching growthApprovalThreshold of the current size (default 30%, rounded up;
 *   e.g. 3 or more at once with 10 members) needs approval; below that it joins directly.
 * - A total above maxTeamSize → hard refusal, approval cannot override it.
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

	// Pure temporary hires skip approval (including on an empty team), while still bounded by maxTeamSize above.
	if (temporaryCount > 0 && permanentCount === 0) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `temporary expansion: ${current}→${next} (+${temporaryCount} temporary, ≤ maxTeamSize ${config.maxTeamSize})`,
			reasonZh: `临时增援：${current}→${next}（+${temporaryCount} 名临时成员，≤ 硬上限 ${config.maxTeamSize}）`,
		};
	}

	if (current === 0) {
		return {
			allowed: true,
			needsApproval: true,
			smallQuota: false,
			reason: `batch ${batch}: first hire: team is empty`,
			reasonZh: `本批 ${batch} 人：团队为空，属首次招聘`,
		};
	}

	const approvalMinSize =
		typeof config.hireApprovalMinSize === "number" && Number.isFinite(config.hireApprovalMinSize) && config.hireApprovalMinSize >= 1
			? Math.floor(config.hireApprovalMinSize)
			: HIRE_APPROVAL_MIN_SIZE;

	if (next < approvalMinSize) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `small team: ${current}→${next} (< ${approvalMinSize})`,
			reasonZh: `小团队：${current}→${next}（< ${approvalMinSize}）`,
		};
	}

	const effectiveBatch = temporaryCount > 0 ? permanentCount : batch;
	const growth = effectiveBatch / current;
	const thresholdBatch = approvalBatchThreshold(current, config.growthApprovalThreshold);
	const overGrowth = effectiveBatch >= thresholdBatch;
	const smallQuota = !overGrowth;

	const growthText = pct(growth);
	const threshold = thresholdPhrase(current, config.growthApprovalThreshold);
	const tempSuffixEn = temporaryCount > 0 ? ` (+${temporaryCount} temporary exempt)` : "";
	const tempSuffixZh = temporaryCount > 0 ? `（另含 ${temporaryCount} 名临时成员豁免）` : "";

	if (!overGrowth) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `small growth: ${current}→${next} (batch ${effectiveBatch} < ${thresholdBatch}, ${threshold.en}, +${growthText})${tempSuffixEn}`,
			reasonZh: `小幅增长：${current}→${next}（本批 ${effectiveBatch} 人 < ${thresholdBatch}，${threshold.zh}，+${growthText}）${tempSuffixZh}`,
		};
	}

	return {
		allowed: true,
		needsApproval: true,
		smallQuota,
		reason: `batch ${effectiveBatch}: ${threshold.en}, +${growthText}${tempSuffixEn}`,
		reasonZh: `本批 ${effectiveBatch} 人：${threshold.zh}，+${growthText}${tempSuffixZh}`,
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
