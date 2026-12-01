/**
 * 成员级与角色级模型及思考强度解析（纯函数模块，供前台与 rack 共用）。
 */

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
			warning: `模型配置回退：未找到模型「${trimmed}」，已改用 Pi 默认模型。`,
		};
	}
	if (!hasAuth(candidate.provider)) {
		return {
			...(thinkingLevel ? { thinkingLevel } : {}),
			warning: `模型配置回退：模型「${candidate.provider}/${candidate.id}」缺少 provider 凭证，已改用 Pi 默认模型。`,
		};
	}
	return {
		model: candidate,
		...(thinkingLevel ? { thinkingLevel } : {}),
	};
}

/**
 * 按「成员单人覆盖 > 角色配置（项目覆盖全局）> boss 当前模型 > Pi 默认」计算应传给 rack 的配置。
 *
 * 思考强度同样遵循单人 > 角色配置；仅当成员未单独指定模型（即跟随 boss 模型）时，
 * 才在未配思考强度的情况下顺带继承 boss 当前思考强度，避免覆盖 `roleModels` 里的 `:thinking` 后缀。
 */
export function resolveMemberModelConfig(
	member: { role: string; model?: string; thinkingLevel?: ThinkingLevel },
	config: { roleModels?: Partial<Record<string, string>>; roleThinking?: Partial<Record<string, ThinkingLevel>> },
	bossDefault?: { model?: string; thinkingLevel?: ThinkingLevel },
): { model?: string; thinkingLevel?: ThinkingLevel } {
	const configuredModel = member.model?.trim() || config.roleModels?.[member.role]?.trim() || undefined;
	const bossModel = bossDefault?.model?.trim() || undefined;
	const model = configuredModel ?? bossModel;
	const configuredThinking = member.thinkingLevel ?? config.roleThinking?.[member.role];
	const thinkingLevel = configuredThinking ?? (!configuredModel ? bossDefault?.thinkingLevel : undefined);
	return {
		...(model ? { model } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
	};
}
