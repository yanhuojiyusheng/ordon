import type { BilingualText } from "../i18n/index.js";
import type { StewardConfig, Team } from "./types.js";

/** 一次招人请求的判定。 */
export interface HireVerdict {
	/** 是否允许招（false = 硬拒，连审批都不用问）。 */
	allowed: boolean;
	/** 是否需要人工审批。 */
	needsApproval: boolean;
	/** 是否属于可直接入册的「小额度」。 */
	smallQuota: boolean;
	/** 给人和日志看的解释（英文）。 */
	reason: string;
	/** 同一解释的中文原文（`reason` 的 zh 对位），供审批面板按语种取用。 */
	reasonZh: string;
}

const HIRE_APPROVAL_MIN_SIZE = 10;
const pct = (n: number) => `${Math.round(n * 100)}%`;

/** `num/10^scale`：把配置里的十进制字面量还原成精确分数；非有限、非正或非法字面量返回 undefined。 */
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
 * 阈值的精确百分比文本（`0.3 → "30%"`、`0.301 → "30.1%"`、`0.3000000000001 → "30.00000000001%"`）。
 *
 * 不能复用 `pct()`：它是给「本次增幅」用的粗粒度展示（`Math.round`），
 * 拿来印阈值会把 `0.301` 印成 `30%` —— 读者按 30% 一算 `ceil(10×30%)=3`，
 * 却发现门槛是 4，看上去像实现算错。阈值必须按配置的字面量精确打印。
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
 * 阈值说明那一句。不写成等式：0 档的 `ceil(10×0%)` 算出来是 0，与门槛 1 不相等，印成等式读者只会以为算错。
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

/** 达到 10 人后触发审批的单批最小人数：按配置里的十进制字面量精确向上取整（BigInt 整数算术，不下浮点噪声）。 */
export function approvalBatchThreshold(current: number, growthApprovalThreshold: number): number {
	const size = Math.max(0, Math.trunc(Number.isFinite(current) ? current : 0));
	const ratio = decimalRatio(growthApprovalThreshold);
	if (!ratio || size === 0) return 1;
	const unit = BigInt(10) ** BigInt(ratio.scale);
	const batch = Number((BigInt(size) * ratio.num + unit - BigInt(1)) / unit);
	return Math.max(1, batch);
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
			reasonZh: `hard cap reached: ${current}+${batch}=${next} > ${config.maxTeamSize}`,
		};
	}

	if (current === 0) {
		return {
			allowed: true,
			needsApproval: true,
			smallQuota: false,
			reason: `batch ${batch}: first hire: team is empty`,
			reasonZh: `batch ${batch}: first hire: team is empty`,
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
			reasonZh: `small team: ${current}→${next} (< ${approvalMinSize})`,
		};
	}

	const growth = batch / current;
	const thresholdBatch = approvalBatchThreshold(current, config.growthApprovalThreshold);
	const overGrowth = batch >= thresholdBatch;
	const smallQuota = !overGrowth;

	const growthText = pct(growth);
	const threshold = thresholdPhrase(current, config.growthApprovalThreshold);

	if (!overGrowth) {
		return {
			allowed: true,
			needsApproval: false,
			smallQuota: true,
			reason: `small growth: ${current}→${next} (batch ${batch} < ${thresholdBatch}, ${threshold.en}, +${growthText})`,
			reasonZh: `small growth: ${current}→${next} (batch ${batch} < ${thresholdBatch}，${threshold.zh}，+${growthText})`,
		};
	}

	return {
		allowed: true,
		needsApproval: true,
		smallQuota,
		reason: `batch ${batch}: ${threshold.en}, +${growthText}`,
		reasonZh: `batch ${batch}: ${threshold.zh}, +${growthText}`,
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
