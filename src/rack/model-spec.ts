/**
 * 成员级与角色级模型及思考强度解析（纯函数模块，供前台与 rack 共用）。
 */

import { pickLang, type StewardLanguage } from "../i18n/index.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const THINKING_SET = new Set<string>(THINKING_LEVELS);

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && THINKING_SET.has(value);
}

/** `models` 条目的最小结构（与 pi-ai 的 Model 对齐，不强绑定重类型）。 */
export interface ModelLike {
	provider: string;
	id: string;
}

export interface ResolvedModelResult<T extends ModelLike = ModelLike> {
	model?: T;
	thinkingLevel?: ThinkingLevel;
	warning?: string;
}

/** 拆出 `provider/id` 或裸 `id`，在已知模型列表中做精确匹配（有凭证的 provider 优先）。 */
function findMatchingModel<T extends ModelLike>(
	text: string,
	models: readonly T[],
	hasAuth: (provider: string) => boolean,
): T | undefined {
	const slash = text.indexOf("/");
	if (slash > 0 && slash < text.length - 1) {
		const provider = text.slice(0, slash).trim();
		const id = text.slice(slash + 1).trim();
		const exact = models.find((m) => m.provider === provider && m.id === id);
		if (exact) return exact;
		const pLower = provider.toLowerCase();
		const iLower = id.toLowerCase();
		const ci = models.find((m) => m.provider.toLowerCase() === pLower && m.id.toLowerCase() === iLower);
		if (ci) return ci;
		// 未按 provider/id 命中时继续回退到裸 modelId 匹配（支持本身带 `/` 的模型 id，如 `group/general`、`qwen/qwen3-coder`）。
	}
	const exactMatches = models.filter((m) => m.id === text);
	if (exactMatches.length > 0) {
		return exactMatches.find((m) => hasAuth(m.provider)) ?? exactMatches[0];
	}
	const lower = text.toLowerCase();
	const ciMatches = models.filter((m) => m.id.toLowerCase() === lower);
	if (ciMatches.length > 0) {
		return ciMatches.find((m) => hasAuth(m.provider)) ?? ciMatches[0];
	}
	return undefined;
}

/**
 * 解析成员配置的模型与思考强度：
 * - 支持 `provider/modelId`、`modelId` 以及尾部 `:thinking`（如 `openai/gpt-5-mini:low`）；
 * - 显式 `explicitThinking` 优先级高于模型字符串里的 `:thinking` 后缀；
 * - 找不到模型或对应 provider 无凭证时，不抛错，返回 `model: undefined` + `warning` 供回退 Pi 默认模型。
 */
export function resolveConfiguredModel<T extends ModelLike>(
	spec: string | undefined,
	explicitThinking: ThinkingLevel | undefined,
	models: readonly T[],
	hasAuth: (provider: string) => boolean,
	/** 界面语言：人类可见的降级告警文案，未传时按 en（语种无法取得时默认英文）。 */
	lang?: StewardLanguage,
): ResolvedModelResult<T> {
	const trimmed = spec?.trim();
	if (!trimmed) {
		return { ...(explicitThinking ? { thinkingLevel: explicitThinking } : {}) };
	}

	let candidate = findMatchingModel(trimmed, models, hasAuth);
	let suffixThinking: ThinkingLevel | undefined;

	if (!candidate) {
		const colon = trimmed.lastIndexOf(":");
		if (colon > 0 && colon < trimmed.length - 1) {
			const maybeThinking = trimmed.slice(colon + 1).trim();
			if (isThinkingLevel(maybeThinking)) {
				suffixThinking = maybeThinking;
				const base = trimmed.slice(0, colon).trim();
				if (base) candidate = findMatchingModel(base, models, hasAuth);
			}
		}
	}

	const thinkingLevel = explicitThinking ?? suffixThinking;
	if (!candidate) {
		return {
			...(thinkingLevel ? { thinkingLevel } : {}),
			warning: pickLang(lang, {
				en: `Model config fallback: model "${trimmed}" not found; using the Pi default model.`,
				zh: `模型配置回退：未找到模型「${trimmed}」，已改用 Pi 默认模型。`,
			}),
		};
	}
	if (!hasAuth(candidate.provider)) {
		return {
			...(thinkingLevel ? { thinkingLevel } : {}),
			warning: pickLang(lang, {
				en: `Model config fallback: model "${candidate.provider}/${candidate.id}" has no provider credentials; using the Pi default model.`,
				zh: `模型配置回退：模型「${candidate.provider}/${candidate.id}」缺少 provider 凭证，已改用 Pi 默认模型。`,
			}),
		};
	}
	return {
		model: candidate,
		...(thinkingLevel ? { thinkingLevel } : {}),
	};
}

/** 模型层级继承所需的最小团队结构（不依赖 `team/types`，保持 `rack` 直跑链纯函数化）。 */
export interface ModelResolutionTeamLike {
	departments: readonly { name: string; manager: string; parent?: string }[];
	members: Readonly<
		Record<
			string,
			{ name: string; role: string; department: string; model?: string; thinkingLevel?: ThinkingLevel }
		>
	>;
}

/** 从指定部门沿 `parent` 向上构建 `[L1, L2, ..., current]` 链（含环保护）。 */
function departmentChainOf(
	department: string | undefined,
	team: ModelResolutionTeamLike | undefined,
): Array<{ name: string; manager: string; parent?: string }> {
	const clean = department?.trim();
	if (!clean || !team) return [];
	const byName = new Map(team.departments.map((d) => [d.name, d] as const));
	const reversed: Array<{ name: string; manager: string; parent?: string }> = [];
	const seen = new Set<string>();
	let cursor: string | undefined = clean;
	while (cursor && !seen.has(cursor)) {
		seen.add(cursor);
		const dept = byName.get(cursor);
		if (!dept) break;
		reversed.push(dept);
		cursor = dept.parent?.trim() || undefined;
	}
	return reversed.reverse();
}

/**
 * 按「成员单人覆盖 > 本级/角色配置（部长按部门深度 L1..Ln 逐级继承直属上级）> boss 当前模型 > Pi 默认」计算应传给 rack 的配置。
 *
 * 部长层级继承规则：
 * - L1 部长：`member.model` > `managerModels["1"]` > 兼容旧 `roleModels.manager` > `boss`
 * - L2+ 部长：`member.model` > `managerModels[d]` > 上级在任部长单人覆盖 > `managerModels[d-1]` > … > L1 > `boss`
 * - 思考强度沿同链继承；仅当全链均未配置模型（跟随 boss）且未配置思考强度时才继承 boss 当前思考强度，避免覆盖 `:thinking` 后缀。
 */
export function resolveMemberModelConfig(
	member: { name?: string; role: string; department?: string; model?: string; thinkingLevel?: ThinkingLevel },
	config: {
		roleModels?: Partial<Record<string, string>>;
		roleThinking?: Partial<Record<string, ThinkingLevel>>;
		managerModels?: Readonly<Record<string, string>>;
		managerThinking?: Readonly<Record<string, ThinkingLevel>>;
	},
	bossDefault?: { model?: string; thinkingLevel?: ThinkingLevel },
	team?: ModelResolutionTeamLike,
): { model?: string; thinkingLevel?: ThinkingLevel } {
	const bossModel = bossDefault?.model?.trim() || undefined;
	if (member.role === "manager") {
		const chain = departmentChainOf(member.department, team);
		const depth = chain.length > 0 ? chain.length : 1;
		const levelModel = (level: number): string | undefined =>
			config.managerModels?.[String(level)]?.trim() ||
			(level === 1 ? config.roleModels?.manager?.trim() : undefined) ||
			undefined;
		const levelThinking = (level: number): ThinkingLevel | undefined =>
			config.managerThinking?.[String(level)] ?? (level === 1 ? config.roleThinking?.manager : undefined);

		let configuredModel = member.model?.trim() || levelModel(depth);
		if (!configuredModel) {
			for (let idx = chain.length - 2; idx >= 0; idx -= 1) {
				const anc = chain[idx];
				if (!anc) continue;
				const sup = anc.manager ? team?.members[anc.manager] : undefined;
				if (sup && sup.department === anc.name && sup.name !== member.name && sup.model?.trim()) {
					configuredModel = sup.model.trim();
					break;
				}
				const ancLevelModel = levelModel(idx + 1);
				if (ancLevelModel) {
					configuredModel = ancLevelModel;
					break;
				}
			}
		}

		let configuredThinking = member.thinkingLevel ?? levelThinking(depth);
		if (!configuredThinking) {
			for (let idx = chain.length - 2; idx >= 0; idx -= 1) {
				const anc = chain[idx];
				if (!anc) continue;
				const sup = anc.manager ? team?.members[anc.manager] : undefined;
				if (sup && sup.department === anc.name && sup.name !== member.name && sup.thinkingLevel) {
					configuredThinking = sup.thinkingLevel;
					break;
				}
				const ancLevelThinking = levelThinking(idx + 1);
				if (ancLevelThinking) {
					configuredThinking = ancLevelThinking;
					break;
				}
			}
		}

		const model = configuredModel ?? bossModel;
		const thinkingLevel = configuredThinking ?? (!configuredModel ? bossDefault?.thinkingLevel : undefined);
		return {
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		};
	}

	const configuredModel = member.model?.trim() || config.roleModels?.[member.role]?.trim() || undefined;
	const model = configuredModel ?? bossModel;
	const configuredThinking = member.thinkingLevel ?? config.roleThinking?.[member.role];
	const thinkingLevel = configuredThinking ?? (!configuredModel ? bossDefault?.thinkingLevel : undefined);
	return {
		...(model ? { model } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
	};
}
