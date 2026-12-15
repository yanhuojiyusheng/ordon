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

/** Minimal structure of a `models` entry (aligned with pi-ai's Model without binding to its heavyweight types). */
export interface ModelLike {
	provider: string;
	id: string;
}

export interface ResolvedModelResult<T extends ModelLike = ModelLike> {
	model?: T;
	thinkingLevel?: ThinkingLevel;
	warning?: string;
}

/** Split `provider/id` or a bare `id` and match it exactly against the known model list (providers with credentials first). */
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
	/** UI language: human-visible fallback warning text; defaults to en when not passed (English when the language cannot be obtained). */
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

/** Minimal team structure needed for model level inheritance (no dependency on `team/types`, keeping the direct-run `rack` chain functional). */
export interface ModelResolutionTeamLike {
	departments: readonly { name: string; manager: string; parent?: string }[];
	members: Readonly<
		Record<
			string,
			{ name: string; role: string; department: string; model?: string; thinkingLevel?: ThinkingLevel }
		>
	>;
}

/** Build the `[L1, L2, ..., current]` chain upwards along `parent` from the given department (with cycle protection). */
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

/** Wildcard entry in a skill allowlist meaning "enable every skill currently loaded by Pi". */
export const ALL_LOADED_SKILLS_WILDCARD = "*";

/** Whether a raw JSON value is a valid skill list (an array of strings; empty `[]` explicitly means "all disabled"). */
export function isValidSkillList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Normalize a skill allowlist: trim, drop empty strings, deduplicate preserving order, and collapse wildcards to `["*"]`. */
export function normalizeSkillNames(list: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of list) {
		const name = raw.trim();
		if (!name) continue;
		if (name === ALL_LOADED_SKILLS_WILDCARD) return [ALL_LOADED_SKILLS_WILDCARD];
		if (seen.has(name)) continue;
		seen.add(name);
		out.push(name);
	}
	return out;
}

/**
 * Resolve the effective enabled Pi skill allowlist for a member session (does not apply to the foreground Boss).
 *
 * Precedence:
 * - Managers (`role === "manager"`): walks `managerSkills[depth]` → `managerSkills[depth - 1]` → … → `managerSkills["1"]`
 *   (with L1 falling back to legacy `roleSkills.manager`). An explicit `[]` at any level stops inheritance and disables all skills
 *   for that tier; when nothing is configured along the chain, defaults to `[]` (all disabled).
 * - Other roles (`worker` / `reviewer` / `explorer`): `roleSkills[role]`, defaulting to `[]` (all disabled).
 */
export function resolveMemberSkillsConfig(
	member: { role: string; department?: string },
	config: {
		roleSkills?: Partial<Record<string, readonly string[]>>;
		managerSkills?: Readonly<Record<string, readonly string[]>>;
	},
	team?: ModelResolutionTeamLike,
): string[] {
	if (member.role === "manager") {
		const chain = departmentChainOf(member.department, team);
		const depth = chain.length > 0 ? chain.length : 1;
		const levelSkills = (level: number): readonly string[] | undefined => {
			const explicit = config.managerSkills?.[String(level)];
			if (Array.isArray(explicit)) return explicit;
			if (level === 1 && Array.isArray(config.roleSkills?.manager)) return config.roleSkills.manager;
			return undefined;
		};
		for (let level = depth; level >= 1; level -= 1) {
			const configured = levelSkills(level);
			if (configured !== undefined) return normalizeSkillNames(configured);
		}
		return [];
	}
	const configured = config.roleSkills?.[member.role];
	return Array.isArray(configured) ? normalizeSkillNames(configured) : [];
}

/** Filter loaded Pi skills for a member session according to its resolved allowlist (`[]` = none, `["*"]` = all). */
export function filterMemberSkills<T extends { name: string }>(skills: readonly T[], allowed: readonly string[]): T[] {
	if (allowed.length === 0) return [];
	if (allowed.includes(ALL_LOADED_SKILLS_WILDCARD)) return [...skills];
	const allow = new Set(allowed);
	return skills.filter((skill) => allow.has(skill.name));
}
