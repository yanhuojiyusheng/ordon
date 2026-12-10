/**
 * Per-member and per-role model and thinking-level resolution (pure-function module, shared by the foreground and rack).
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
		// When provider/id does not match, fall back to a bare modelId match (supports model ids that already contain `/`, e.g. `group/general`, `qwen/qwen3-coder`).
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
 * Resolve a member's configured model and thinking level:
 * - supports `provider/modelId`, bare `modelId`, and a trailing `:thinking` (e.g. `openai/gpt-5-mini:low`);
 * - an explicit `explicitThinking` outranks the `:thinking` suffix inside the model string;
 * - a missing model or a provider without credentials never throws: it returns `model: undefined` plus a `warning` so the caller can fall back to Pi's default model.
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
 * Compute the config to hand to rack, using the precedence: per-member override > level/role config (managers inherit from their direct superior up the department depth L1..Ln) > boss's current model > Pi default.
 *
 * Manager inheritance rules:
 * - L1 manager: `member.model` > `managerModels["1"]` > legacy `roleModels.manager` > `boss`
 * - L2+ manager: `member.model` > `managerModels[d]` > the superior manager's per-member override > `managerModels[d-1]` > … > L1 > `boss`
 * - the thinking level inherits along the same chain; boss's current thinking level is inherited only when no model is configured anywhere on the chain (i.e. everyone follows boss) and no thinking level is configured, so a `:thinking` suffix is never overridden.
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
