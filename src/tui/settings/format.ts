import { type BilingualText, pickLang, type OrdonLanguage } from "../../i18n/index.js";
import type { ConfigScope } from "../../project/config.js";
import { ALL_LOADED_SKILLS_WILDCARD, normalizeSkillNames } from "../../rack/model-spec.js";
import type { MemberRole, OrdonConfig, ThinkingLevel } from "../../team/types.js";
import { enumeratedDepartmentDepth, LEVEL_KEY_RE, NON_MANAGER_ROLES } from "./types.js";

/** Role pair copy (exported for bilingual consistency assertions). */
export const ROLE_LABELS: Record<MemberRole, BilingualText> = {
	manager: { en: "Manager", zh: "部长 (manager)" },
	worker: { en: "Worker", zh: "执行者 (worker)" },
	reviewer: { en: "Reviewer", zh: "审查者 (reviewer)" },
	explorer: { en: "Explorer", zh: "探索者 (explorer)" },
};

export function languageDisplayLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "en (English)", zh: "zh (中文)" });
}

export function parseLanguageDisplay(label: string): OrdonLanguage {
	return label.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function followBossLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "Follow Boss", zh: "跟随 boss" });
}

export function followLeaderLabel(level: number, lang: OrdonLanguage): string {
	if (level <= 1) return followBossLabel(lang);
	return pickLang(lang, { en: `Follow L${level - 1}`, zh: `继承 L${level - 1} 部长` });
}

export function managerLevelLabel(level: number, totalDepth: number, lang: OrdonLanguage): string {
	if (totalDepth <= 1) return pickLang(lang, { en: "Manager (L1)", zh: "部长 (manager)" });
	if (level === 1) return pickLang(lang, { en: "Manager L1 (Dept Lead)", zh: "一级部长 (L1)" });
	return pickLang(lang, { en: `Manager L${level} (Sub-dept Lead)`, zh: `${level} 级部长 (L${level})` });
}

export function scopeShortLabel(scope: ConfigScope, lang: OrdonLanguage): string {
	const zh = scope === "global" ? "全局" : scope === "team" ? "当前团队" : "项目";
	const en = scope === "global" ? "Global" : scope === "team" ? "Team" : "Project";
	return pickLang(lang, { en, zh });
}

export function scopeDisplayLabel(scope: ConfigScope, lang: OrdonLanguage): string {
	const zh = scope === "global" ? "全局 (~/.pi/ordon)" : scope === "team" ? "当前团队" : "项目 (.pi/ordon)";
	const en = scope === "global" ? "Global (~/.pi/ordon)" : scope === "team" ? "Current Team" : "Project (.pi/ordon)";
	return pickLang(lang, { en, zh });
}

/** Keys compared between a selected config layer view and the effective config when surfacing shadowed values. */
export const SETTINGS_SCOPE_COMPARE_KEYS: readonly string[] = [
	"language",
	"memberCompaction.bili",
	"memberCompaction.triggerRatio",
	"memberCompaction.maxTokens",
	"cloneInlineTokenLimit",
	"bossDelivery",
	"codemode",
	"readonlySandbox",
	"deptAutoCheckpoint",
	"roleModels",
	"managerModels",
	"roleThinking",
	"managerThinking",
	"roleSkills",
	"managerSkills",
	"memberExtensions",
	"maxTeamSize",
	"maxDepartmentDepth",
	"directSpanRemindThreshold",
	"rackSize",
	"stallTimeoutMs",
	"taskTimeoutMs",
	"maxTaskDurationMs",
	"lowConcurrencyAlertMs",
	"memberLongTaskAlertMs",
	"waitTimeoutMs",
	"notifyCoalesceMs",
	"view.motion",
	"view.ascii",
];

export interface ShadowedConfigDisplayEntry {
	key: string;
	effectiveValue: unknown;
	source: ConfigScope;
}

function formatOverrideValue(value: unknown, lang: OrdonLanguage): string {
	if (value === undefined || value === null) return pickLang(lang, { en: "(unset)", zh: "（未设置）" });
	if (Array.isArray(value)) return value.length === 0 ? "[]" : value.join(", ");
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

const DEFAULT_SHADOWED_SUMMARY_MAX_ITEMS = 5;
const DEFAULT_SHADOWED_SUMMARY_MAX_CHARS = 240;

/** Format shadowed keys with their effective value and source layer (bounded for receipts and TUI headers). */
export function formatShadowedConfigSummary(
	entries: readonly ShadowedConfigDisplayEntry[],
	lang: OrdonLanguage,
	options?: { maxItems?: number; maxChars?: number },
): string {
	if (entries.length === 0) return "";
	const maxItems = Math.max(1, options?.maxItems ?? DEFAULT_SHADOWED_SUMMARY_MAX_ITEMS);
	const shown = entries.slice(0, maxItems);
	const hiddenCount = entries.length - shown.length;
	const detail = shown.map((e) => `${e.key} = ${formatOverrideValue(e.effectiveValue, lang)}`).join(", ");
	const tail =
		hiddenCount > 0
			? pickLang(lang, { en: ` (+${hiddenCount} more)`, zh: `（另有 ${hiddenCount} 项）` })
			: "";
	const layers = [...new Set(entries.map((e) => scopeShortLabel(e.source, lang)))].join("/");
	const prefix = pickLang(lang, {
		en: `Overridden by ${layers} layer: `,
		zh: `被${layers}层覆盖：`,
	});
	const full = `${prefix}${detail}${tail}`;
	const maxChars = options?.maxChars ?? DEFAULT_SHADOWED_SUMMARY_MAX_CHARS;
	if (maxChars > 0 && full.length > maxChars) {
		const reserve = tail.length + 1;
		const headBudget = Math.max(prefix.length + 16, maxChars - reserve);
		return `${full.slice(0, headBudget).trimEnd()}…${tail}`;
	}
	return full;
}

export function offPiDefaultLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "Off (Pi default)", zh: "关闭 (Pi 默认)" });
}

export function unlimitedLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "Unlimited", zh: "不限" });
}

export function offLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "Off", zh: "关闭" });
}

export function formatRatio(ratio: number, lang: OrdonLanguage): string {
	return ratio <= 0 ? offPiDefaultLabel(lang) : `${Math.round(ratio * 100)}%`;
}

export function formatTokenCount(tokens: number | undefined, zeroLabel: string): string {
	if (!tokens || tokens <= 0) return zeroLabel;
	if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
	return String(tokens);
}

export function parseTokenLabel(label: string): number {
	const trimmed = label.trim().toLowerCase();
	if (trimmed === "不限" || trimmed === "关闭" || trimmed === "unlimited" || trimmed === "none" || trimmed === "off" || trimmed === "0") {
		return 0;
	}
	const kMatch = /^(\d+(?:\.\d+)?)k$/.exec(trimmed);
	if (kMatch) return Math.round(Number(kMatch[1]) * 1_000);
	const num = Number(trimmed);
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

export function formatDurationMs(ms: number, zeroLabel: string): string {
	if (!ms || ms <= 0) return zeroLabel;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	if (ms % 1_000 === 0) return `${ms / 1_000}s`;
	return `${ms}ms`;
}

export function parseDurationLabel(label: string): number {
	const trimmed = label.trim().toLowerCase();
	if (trimmed === "关闭" || trimmed === "不限" || trimmed === "unlimited" || trimmed === "off" || trimmed === "none" || trimmed === "0") {
		return 0;
	}
	const hMatch = /^(\d+(?:\.\d+)?)h$/.exec(trimmed);
	if (hMatch) return Math.round(Number(hMatch[1]) * 3_600_000);
	const mMatch = /^(\d+(?:\.\d+)?)m$/.exec(trimmed);
	if (mMatch) return Math.round(Number(mMatch[1]) * 60_000);
	const sMatch = /^(\d+(?:\.\d+)?)s$/.exec(trimmed);
	if (sMatch) return Math.round(Number(sMatch[1]) * 1_000);
	const msMatch = /^(\d+)ms$/.exec(trimmed);
	if (msMatch) return Number(msMatch[1]);
	// Only a bare non-negative integer is a legal millisecond value; anything else (`15min`/`abc`/`0.5`/`-5`) returns NaN.
	// Never silently coerce to 0: for taskTimeoutMs / maxTaskDurationMs, 0 means "timeout disabled", so a bad input would switch the protection off.
	if (!/^\d+$/.test(trimmed)) return Number.NaN;
	const num = Number(trimmed);
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : Number.NaN;
}

/** Read the explicit manager model for a given department level (L1 falls back to the legacy `roleModels.manager`). */
export function configuredManagerModelForLevel(cfg: OrdonConfig, level: number): string | undefined {
	const explicit = cfg.managerModels?.[String(level)]?.trim();
	if (explicit) return explicit;
	if (level === 1) return cfg.roleModels?.manager?.trim() || undefined;
	return undefined;
}

/** Read the explicit manager thinking level for a given department level (L1 falls back to the legacy `roleThinking.manager`). */
export function configuredManagerThinkingForLevel(cfg: OrdonConfig, level: number): ThinkingLevel | undefined {
	const explicit = cfg.managerThinking?.[String(level)];
	if (explicit) return explicit;
	if (level === 1) return cfg.roleThinking?.manager;
	return undefined;
}

/** Read the explicit manager skills allowlist for a given department level (L1 falls back to the legacy `roleSkills.manager`). */
export function configuredManagerSkillsForLevel(cfg: OrdonConfig, level: number): string[] | undefined {
	const explicit = cfg.managerSkills?.[String(level)];
	if (Array.isArray(explicit)) return explicit;
	if (level === 1 && Array.isArray(cfg.roleSkills?.manager)) return cfg.roleSkills.manager;
	return undefined;
}

/** Resolve the effective inherited manager skills allowlist for a department level (`[]` = all disabled by default). */
export function effectiveManagerSkillsForLevel(cfg: OrdonConfig, level: number): string[] {
	for (let cursor = Math.max(1, level); cursor >= 1; cursor -= 1) {
		const explicit = configuredManagerSkillsForLevel(cfg, cursor);
		if (explicit !== undefined) return normalizeSkillNames(explicit);
	}
	return [];
}

export function allDisabledSkillsLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "All disabled", zh: "全部不启用" });
}

export function allLoadedSkillsLabel(lang: OrdonLanguage): string {
	return pickLang(lang, { en: "All loaded", zh: "全部启用" });
}

export function formatSkillListCompact(skills: readonly string[], lang: OrdonLanguage): string {
	const list = normalizeSkillNames(skills);
	if (list.length === 0) return allDisabledSkillsLabel(lang);
	if (list.includes(ALL_LOADED_SKILLS_WILDCARD)) return allLoadedSkillsLabel(lang);
	if (list.length <= 2) return list.join(", ");
	return pickLang(lang, {
		en: `${list.length} enabled (${list.slice(0, 2).join(", ")}, …)`,
		zh: `已启用 ${list.length} 项 (${list.slice(0, 2).join(", ")}…)`,
	});
}

export function formatSkillTierValue(
	explicit: readonly string[] | undefined,
	inheritLabel: string | undefined,
	lang: OrdonLanguage,
): string {
	if (explicit === undefined) return inheritLabel ?? allDisabledSkillsLabel(lang);
	const list = normalizeSkillNames(explicit);
	if (list.length === 0) {
		return inheritLabel
			? pickLang(lang, { en: "All disabled (override)", zh: "全部不启用（覆盖）" })
			: allDisabledSkillsLabel(lang);
	}
	return formatSkillListCompact(list, lang);
}

function formatSkillBadge(skills: readonly string[]): string {
	const list = normalizeSkillNames(skills);
	if (list.length === 0) return "off";
	if (list.includes(ALL_LOADED_SKILLS_WILDCARD)) return "*";
	if (list.length === 1) return list[0]!;
	return `${list.length}`;
}

export function summarizeSkillOverrides(cfg: OrdonConfig, lang: OrdonLanguage): string {
	const pairs: string[] = [];
	const depth = enumeratedDepartmentDepth(cfg);
	const seenLevels = new Set<number>();
	for (let level = 1; level <= depth; level += 1) {
		const list = configuredManagerSkillsForLevel(cfg, level);
		if (list !== undefined && (level > 1 || list.length > 0)) {
			pairs.push(`L${level}=${formatSkillBadge(list)}`);
			seenLevels.add(level);
		}
	}
	for (const [k, v] of Object.entries(cfg.managerSkills ?? {})) {
		const level = Number(k);
		if (LEVEL_KEY_RE.test(k) && Array.isArray(v) && !seenLevels.has(level) && (level > 1 || v.length > 0)) {
			pairs.push(`L${level}=${formatSkillBadge(v)}`);
		}
	}
	for (const role of NON_MANAGER_ROLES) {
		const list = cfg.roleSkills?.[role];
		if (Array.isArray(list) && list.length > 0) {
			pairs.push(`${role}=${formatSkillBadge(list)}`);
		}
	}
	if (pairs.length === 0) return pickLang(lang, { en: "All disabled (default)", zh: "全部不启用（默认）" });
	if (pairs.length <= 2) return pairs.join(", ");
	return pickLang(lang, { en: `${pairs.length} configured`, zh: `已配 ${pairs.length} 项` });
}

export function summarizeModelOverrides(cfg: OrdonConfig, lang: OrdonLanguage): string {
	const pairs: string[] = [];
	const depth = enumeratedDepartmentDepth(cfg);
	const seenLevels = new Set<number>();
	for (let level = 1; level <= depth; level += 1) {
		const spec = configuredManagerModelForLevel(cfg, level);
		if (spec) {
			pairs.push(`L${level}=${spec}`);
			seenLevels.add(level);
		}
	}
	for (const [k, v] of Object.entries(cfg.managerModels ?? {})) {
		const level = Number(k);
		if (LEVEL_KEY_RE.test(k) && v && !seenLevels.has(level)) {
			pairs.push(`L${level}=${v}`);
		}
	}
	for (const role of NON_MANAGER_ROLES) {
		const spec = cfg.roleModels?.[role];
		if (spec) pairs.push(`${role}=${spec}`);
	}
	if (pairs.length === 0) return pickLang(lang, { en: "All follow leader/Boss", zh: "全部默认继承" });
	if (pairs.length <= 2) return pairs.join(", ");
	return pickLang(lang, { en: `${pairs.length} configured`, zh: `已配 ${pairs.length} 项` });
}

export function summarizeThinkingOverrides(cfg: OrdonConfig, lang: OrdonLanguage): string {
	const pairs: string[] = [];
	const depth = enumeratedDepartmentDepth(cfg);
	const seenLevels = new Set<number>();
	for (let level = 1; level <= depth; level += 1) {
		const lv = configuredManagerThinkingForLevel(cfg, level);
		if (lv) {
			pairs.push(`L${level}=${lv}`);
			seenLevels.add(level);
		}
	}
	for (const [k, v] of Object.entries(cfg.managerThinking ?? {})) {
		const level = Number(k);
		if (LEVEL_KEY_RE.test(k) && v && !seenLevels.has(level)) {
			pairs.push(`L${level}=${v}`);
		}
	}
	for (const role of NON_MANAGER_ROLES) {
		const lv = cfg.roleThinking?.[role];
		if (lv) pairs.push(`${role}=${lv}`);
	}
	if (pairs.length === 0) return pickLang(lang, { en: "All follow leader/Boss", zh: "全部默认继承" });
	if (pairs.length <= 2) return pairs.join(", ");
	return pickLang(lang, { en: `${pairs.length} configured`, zh: `已配 ${pairs.length} 项` });
}

export function formatMemberExtensionsValue(list: readonly string[] | undefined, lang: OrdonLanguage): string {
	if (!list || list.length === 0) {
		return pickLang(lang, {
			en: "Default (auto: inline + Provider + bili)",
			zh: "默认（仅内置 + Provider + bili）",
		});
	}
	if (list.includes("*")) {
		return pickLang(lang, { en: "All global (*)", zh: "全部全局扩展 (*)" });
	}
	if (list.length <= 3) return list.join(", ");
	return pickLang(lang, {
		en: `${list.length} allowed (${list.slice(0, 2).join(", ")}…)`,
		zh: `已放行 ${list.length} 项（${list.slice(0, 2).join(", ")}…）`,
	});
}
