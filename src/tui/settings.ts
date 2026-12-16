/**
 * `/steward settings` (alias `setting`) interactive config panel plus CLI read/write helpers.
 *
 * - English UI by default (`language: "en"`), with a built-in `language` switch that keeps the Chinese copy intact
 *   (`"zh"`) and hot-reloads immediately;
 * - every numeric item supports direct stepping with the `←`/`→` arrow keys, and `Enter` opens a digits-only input
 *   box (accepts `0-9` only);
 * - manager models, thinking levels and skills are configured per department nesting depth (the interactive panel
 *   synchronously enumerates `1..min(maxDepartmentDepth, 6)`; deeper levels inherit their direct manager).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	fuzzyFilter,
	getKeybindings,
	getSelectPageIndex,
	Input,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type SettingItem,
	type SettingsListTheme,
	Spacer,
	Text,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { ConfigPatch, ConfigScope } from "../project/config.js";
import { ALL_LOADED_SKILLS_WILDCARD, normalizeSkillNames, THINKING_LEVELS } from "../rack/model-spec.js";
import { type BilingualText, pickLang, type StewardLanguage } from "../i18n/index.js";
import {
	isThinkingLevel,
	type BossDelivery,
	type MemberRole,
	type StewardConfig,
	type ThinkingLevel,
} from "../team/types.js";
import { isAcceptanceReviewMode, type AcceptanceReviewMode } from "../workflow/acceptance.js";
import { withDialogGuard } from "./dialog.js";

const ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "explorer"];
const NON_MANAGER_ROLES: readonly Exclude<MemberRole, "manager">[] = ["worker", "reviewer", "explorer"];
const CLEAR_VALUE = "__clear__";
const LEVEL_KEY_RE = /^[1-9]\d*$/;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/** The panel enumerates at most 6 manager levels synchronously; larger configured depths stay valid via config/CLI. */
const PANEL_MAX_ENUMERATED_DEPTH = 6;

/** Bound only the synchronous per-level settings walks, leaving the configured value itself untouched. */
function enumeratedDepartmentDepth(cfg: StewardConfig): number {
	const raw = Number.isFinite(cfg.maxDepartmentDepth) ? Math.floor(cfg.maxDepartmentDepth) : 1;
	return Math.max(1, Math.min(PANEL_MAX_ENUMERATED_DEPTH, raw));
}

export interface SettingsThemeLike {
	fg?(color: string, text: string): string;
	bold?(text: string): string;
}

export interface AvailableModelOption {
	provider: string;
	id: string;
}

export interface AvailableSkillOption {
	name: string;
	description?: string;
	source?: string;
}

export interface SettingsApplyResult {
	ok: boolean;
	message: string;
	config?: StewardConfig;
}

export interface StewardSettingsBridge {
	getConfig(): StewardConfig;
	getAvailableScopes(): readonly ConfigScope[];
	getInitialScope(): ConfigScope;
	describeScope(scope: ConfigScope, lang?: StewardLanguage): string;
	getAvailableModels(): readonly AvailableModelOption[];
	getAvailableSkills?(): readonly AvailableSkillOption[];
	applyPatch(patch: ConfigPatch, scope: ConfigScope): SettingsApplyResult;
}

/** Role pair copy (exported for bilingual consistency assertions). */
export const ROLE_LABELS: Record<MemberRole, BilingualText> = {
	manager: { en: "Manager", zh: "部长 (manager)" },
	worker: { en: "Worker", zh: "执行者 (worker)" },
	reviewer: { en: "Reviewer", zh: "审查者 (reviewer)" },
	explorer: { en: "Explorer", zh: "探索者 (explorer)" },
};

export function languageDisplayLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "en (English)", zh: "zh (中文)" });
}

function parseLanguageDisplay(label: string): StewardLanguage {
	return label.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function followBossLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "Follow Boss", zh: "跟随 boss" });
}

export function followLeaderLabel(level: number, lang: StewardLanguage): string {
	if (level <= 1) return followBossLabel(lang);
	return pickLang(lang, { en: `Follow L${level - 1}`, zh: `继承 L${level - 1} 部长` });
}

function managerLevelLabel(level: number, totalDepth: number, lang: StewardLanguage): string {
	if (totalDepth <= 1) return pickLang(lang, { en: "Manager (L1)", zh: "部长 (manager)" });
	if (level === 1) return pickLang(lang, { en: "Manager L1 (Dept Lead)", zh: "一级部长 (L1)" });
	return pickLang(lang, { en: `Manager L${level} (Sub-dept Lead)`, zh: `${level} 级部长 (L${level})` });
}

export function scopeShortLabel(scope: ConfigScope, lang: StewardLanguage): string {
	const zh = scope === "global" ? "全局" : scope === "team" ? "当前团队" : "项目";
	const en = scope === "global" ? "Global" : scope === "team" ? "Team" : "Project";
	return pickLang(lang, { en, zh });
}

function scopeDisplayLabel(scope: ConfigScope, lang: StewardLanguage): string {
	const zh = scope === "global" ? "全局 (~/.pi/steward)" : scope === "team" ? "当前团队" : "项目 (.pi/steward)";
	const en = scope === "global" ? "Global (~/.pi/steward)" : scope === "team" ? "Current Team" : "Project (.pi/steward)";
	return pickLang(lang, { en, zh });
}

function paint(theme: SettingsThemeLike | undefined, color: string, text: string, bold = false): string {
	let out = text;
	if (bold && typeof theme?.bold === "function") out = theme.bold(out);
	if (typeof theme?.fg === "function") {
		try {
			return theme.fg(color, out);
		} catch {
			return out;
		}
	}
	return out;
}

function buildSettingsListTheme(theme: SettingsThemeLike | undefined): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? paint(theme, "accent", text, true) : text),
		value: (text, selected) => (selected ? paint(theme, "accent", text) : paint(theme, "muted", text)),
		description: (text) => paint(theme, "dim", text),
		cursor: paint(theme, "accent", "→ "),
		hint: (text) => paint(theme, "dim", text),
	};
}

function buildSelectListTheme(theme: SettingsThemeLike | undefined): SelectListTheme {
	return {
		selectedPrefix: (text) => paint(theme, "accent", text),
		selectedText: (text) => paint(theme, "accent", text, true),
		description: (text) => paint(theme, "muted", text),
		scrollInfo: (text) => paint(theme, "dim", text),
		noMatch: (text) => paint(theme, "dim", text),
	};
}

class BorderLine implements Component {
	private readonly theme: SettingsThemeLike | undefined;

	constructor(theme: SettingsThemeLike | undefined) {
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return [paint(this.theme, "borderMuted", "─".repeat(Math.max(1, width)))];
	}
}

function offPiDefaultLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "Off (Pi default)", zh: "关闭 (Pi 默认)" });
}

function unlimitedLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "Unlimited", zh: "不限" });
}

function offLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "Off", zh: "关闭" });
}

function formatRatio(ratio: number, lang: StewardLanguage): string {
	return ratio <= 0 ? offPiDefaultLabel(lang) : `${Math.round(ratio * 100)}%`;
}

function formatTokenCount(tokens: number | undefined, zeroLabel: string): string {
	if (!tokens || tokens <= 0) return zeroLabel;
	if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
	return String(tokens);
}

function parseTokenLabel(label: string): number {
	const trimmed = label.trim().toLowerCase();
	if (trimmed === "不限" || trimmed === "关闭" || trimmed === "unlimited" || trimmed === "none" || trimmed === "off" || trimmed === "0") {
		return 0;
	}
	const kMatch = /^(\d+(?:\.\d+)?)k$/.exec(trimmed);
	if (kMatch) return Math.round(Number(kMatch[1]) * 1_000);
	const num = Number(trimmed);
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function formatGrowthRatio(ratio: number, lang: StewardLanguage): string {
	if (ratio <= 0) return pickLang(lang, { en: "0% (Always)", zh: "0% (全审)" });
	return `${Math.round(ratio * 100)}%`;
}

function formatDurationMs(ms: number, zeroLabel: string): string {
	if (!ms || ms <= 0) return zeroLabel;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	if (ms % 1_000 === 0) return `${ms / 1_000}s`;
	return `${ms}ms`;
}

function parseDurationLabel(label: string): number {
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
function configuredManagerModelForLevel(cfg: StewardConfig, level: number): string | undefined {
	const explicit = cfg.managerModels?.[String(level)]?.trim();
	if (explicit) return explicit;
	if (level === 1) return cfg.roleModels?.manager?.trim() || undefined;
	return undefined;
}

/** Read the explicit manager thinking level for a given department level (L1 falls back to the legacy `roleThinking.manager`). */
function configuredManagerThinkingForLevel(cfg: StewardConfig, level: number): ThinkingLevel | undefined {
	const explicit = cfg.managerThinking?.[String(level)];
	if (explicit) return explicit;
	if (level === 1) return cfg.roleThinking?.manager;
	return undefined;
}

/** Read the explicit manager skills allowlist for a given department level (L1 falls back to the legacy `roleSkills.manager`). */
function configuredManagerSkillsForLevel(cfg: StewardConfig, level: number): string[] | undefined {
	const explicit = cfg.managerSkills?.[String(level)];
	if (Array.isArray(explicit)) return explicit;
	if (level === 1 && Array.isArray(cfg.roleSkills?.manager)) return cfg.roleSkills.manager;
	return undefined;
}

/** Resolve the effective inherited manager skills allowlist for a department level (`[]` = all disabled by default). */
function effectiveManagerSkillsForLevel(cfg: StewardConfig, level: number): string[] {
	for (let cursor = Math.max(1, level); cursor >= 1; cursor -= 1) {
		const explicit = configuredManagerSkillsForLevel(cfg, cursor);
		if (explicit !== undefined) return normalizeSkillNames(explicit);
	}
	return [];
}

function allDisabledSkillsLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "All disabled", zh: "全部不启用" });
}

function allLoadedSkillsLabel(lang: StewardLanguage): string {
	return pickLang(lang, { en: "All loaded", zh: "全部启用" });
}

function formatSkillListCompact(skills: readonly string[], lang: StewardLanguage): string {
	const list = normalizeSkillNames(skills);
	if (list.length === 0) return allDisabledSkillsLabel(lang);
	if (list.includes(ALL_LOADED_SKILLS_WILDCARD)) return allLoadedSkillsLabel(lang);
	if (list.length <= 2) return list.join(", ");
	return pickLang(lang, {
		en: `${list.length} enabled (${list.slice(0, 2).join(", ")}, …)`,
		zh: `已启用 ${list.length} 项 (${list.slice(0, 2).join(", ")}…)`,
	});
}

function formatSkillTierValue(
	explicit: readonly string[] | undefined,
	inheritLabel: string | undefined,
	lang: StewardLanguage,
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

function summarizeSkillOverrides(cfg: StewardConfig, lang: StewardLanguage): string {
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

function summarizeModelOverrides(cfg: StewardConfig, lang: StewardLanguage): string {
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

function summarizeThinkingOverrides(cfg: StewardConfig, lang: StewardLanguage): string {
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

interface DurationSettingMeta {
	/** Unit in milliseconds when the user enters a bare integer in the editor (1_000 for seconds, 60_000 for minutes). */
	unitMs: number;
	/** Minimum positive duration in milliseconds. */
	minMs: number;
	/** Maximum duration in milliseconds. */
	maxMs: number;
	/** Coarse step size in milliseconds for `←`/`→` stepping at/above one full step. */
	stepMs: number;
	/** Whether `0` is allowed (Off / Unlimited). */
	allowZeroOff?: boolean;
	/** Read the exact stored millisecond value from config. */
	getMs: (cfg: StewardConfig) => number;
	/** Build a ConfigPatch from an exact millisecond value. */
	toPatchMs: (ms: number) => ConfigPatch;
}

interface NumericSettingSpec {
	id: string;
	title: BilingualText;
	description: BilingualText;
	min: number;
	max: number;
	step: number;
	allowZeroOff?: boolean;
	zeroHint?: BilingualText;
	unitName: BilingualText;
	getDisplayInt: (cfg: StewardConfig) => number;
	formatDisplay: (cfg: StewardConfig, lang: StewardLanguage) => string;
	toPatch: (intVal: number) => ConfigPatch;
	/** Exact millisecond metadata for duration settings so sub-unit values (e.g. `30s` / `500ms`) are never silently rounded or zeroed. */
	duration?: DurationSettingMeta;
}

const NUMERIC_SPECS: readonly NumericSettingSpec[] = [
	{
		id: "memberCompaction.triggerRatio",
		title: { en: "Member Compaction Trigger Ratio (%)", zh: "员工原生压缩触发比例 (%)" },
		description: {
			en: "Auto-compaction threshold as % of model context window (default 70%; 0 = Off / Pi default)",
			zh: "Pi 原生自动压缩触发上限（占当前模型上下文窗口百分比；默认 70%，0 = 关闭并沿用 Pi 默认）",
		},
		min: 10,
		max: 99,
		step: 5,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off (Pi default)", zh: "0 = 关闭 (Pi 默认)" },
		unitName: { en: "%", zh: "%" },
		getDisplayInt: (cfg) => (cfg.memberCompaction.triggerRatio <= 0 ? 0 : Math.round(cfg.memberCompaction.triggerRatio * 100)),
		formatDisplay: (cfg, lang) => formatRatio(cfg.memberCompaction.triggerRatio, lang),
		toPatch: (n) => ({ memberCompaction: { triggerRatio: n === 0 ? 0 : n / 100 } }),
	},
	{
		id: "memberCompaction.maxTokens",
		title: { en: "Member Compaction Max Tokens (k)", zh: "员工原生压缩 Token 硬顶 (k)" },
		description: {
			en: "Optional absolute token ceiling in thousands (k) for large-window models; tighter of ratio & ceiling applies (0 = Unlimited)",
			zh: "可选的绝对 token 上限（单位 k，适合 1M 大窗口模型防 70% 过高；与比例上限取更紧者，0 = 不限）",
		},
		min: 10,
		max: 2_000,
		step: 10,
		allowZeroOff: true,
		zeroHint: { en: "0 = Unlimited", zh: "0 = 不限" },
		unitName: { en: "k tokens", zh: "k tokens" },
		getDisplayInt: (cfg) => (cfg.memberCompaction.maxTokens ? Math.max(10, Math.round(cfg.memberCompaction.maxTokens / 1_000)) : 0),
		formatDisplay: (cfg, lang) => formatTokenCount(cfg.memberCompaction.maxTokens, unlimitedLabel(lang)),
		toPatch: (n) => ({ memberCompaction: { maxTokens: n === 0 ? null : n * 1_000 } }),
	},
	{
		id: "cloneInlineTokenLimit",
		title: { en: "Clone / Role-Switch Distill Limit (k)", zh: "克隆/换角蒸馏阈值 (k)" },
		description: {
			en: "Inline token limit in thousands (k) before cloneFrom / role-switch knowledge is summarized via Pi",
			zh: "cloneFrom 与跨角色切换提取知识的直通 token 上限（单位 k），超出后自动经 Pi 摘要压缩",
		},
		min: 1,
		max: 1_000,
		step: 10,
		unitName: { en: "k tokens", zh: "k tokens" },
		getDisplayInt: (cfg) => Math.max(1, Math.round(cfg.cloneInlineTokenLimit / 1_000)),
		formatDisplay: (cfg) => formatTokenCount(cfg.cloneInlineTokenLimit, "50k"),
		toPatch: (n) => ({ cloneInlineTokenLimit: n * 1_000 }),
	},
	{
		id: "acceptance.exemptMaxLines",
		title: { en: "Review-Exempt Max Lines", zh: "免审小改最大行数" },
		description: {
			en: 'Max net changed lines (added + deleted) auto-exempt from review under review="auto" (0 = Off)',
			zh: '当验收策略为 auto 时，自动免审小范围改动的增删总行数上限（0 = 关闭小改免审）',
		},
		min: 1,
		max: 500,
		step: 5,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "lines", zh: "行" },
		getDisplayInt: (cfg) => Math.max(0, Math.floor(cfg.acceptance.exemptMaxLines)),
		formatDisplay: (cfg, lang) => (cfg.acceptance.exemptMaxLines <= 0 ? offLabel(lang) : `${cfg.acceptance.exemptMaxLines}`),
		toPatch: (n) => ({ acceptance: { exemptMaxLines: n } }),
	},
	{
		id: "acceptance.exemptMaxFiles",
		title: { en: "Review-Exempt Max Files", zh: "免审小改最大文件数" },
		description: {
			en: 'Max touched files eligible for small-edit review exemption under review="auto" (0 = Off)',
			zh: '当验收策略为 auto 时，自动免审小范围改动允许涉及的最大文件数（0 = 关闭小改免审）',
		},
		min: 1,
		max: 20,
		step: 1,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "files", zh: "个文件" },
		getDisplayInt: (cfg) => Math.max(0, Math.floor(cfg.acceptance.exemptMaxFiles)),
		formatDisplay: (cfg, lang) => (cfg.acceptance.exemptMaxFiles <= 0 ? offLabel(lang) : `${cfg.acceptance.exemptMaxFiles}`),
		toPatch: (n) => ({ acceptance: { exemptMaxFiles: n } }),
	},
	{
		id: "acceptance.defaultAutoReworkMaxRounds",
		title: { en: "Acceptance Auto-Rework Rounds", zh: "验收自动返工最大轮次" },
		description: {
			en: "Default max automated rework rounds on check failure or changes_required before escalating to superior (0 = Off, 1-5)",
			zh: "验收检查失败或审查需修改时，默认自动返工给员工的最大轮次，超限后升级给上级（0 = 关闭，1-5）",
		},
		min: 1,
		max: 5,
		step: 1,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "rounds", zh: "轮" },
		getDisplayInt: (cfg) => Math.max(0, Math.floor(cfg.acceptance.defaultAutoReworkMaxRounds ?? 2)),
		formatDisplay: (cfg, lang) => {
			const v = cfg.acceptance.defaultAutoReworkMaxRounds ?? 2;
			return v <= 0 ? offLabel(lang) : `${v}`;
		},
		toPatch: (n) => ({ acceptance: { defaultAutoReworkMaxRounds: n } }),
	},
	{
		id: "maxTeamSize",
		title: { en: "Max Team Size", zh: "团队人数硬上限" },
		description: {
			en: "Hard cap on active team members; hire requests exceeding this cap are rejected outright",
			zh: "团队在岗总人数上限，超限的 hire 申请会整批拒绝",
		},
		min: 1,
		max: 500,
		step: 5,
		unitName: { en: "members", zh: "人" },
		getDisplayInt: (cfg) => cfg.maxTeamSize,
		formatDisplay: (cfg) => String(cfg.maxTeamSize),
		toPatch: (n) => ({ maxTeamSize: n }),
	},
	{
		id: "maxDepartmentDepth",
		title: { en: "Max Department Depth", zh: "最大嵌套部门层级" },
		description: {
			en: "Allowed department nesting depth (default 2: Boss → L1 Dept → L2 Sub-dept → Staff, i.e. 3 tiers with 2 manager levels)",
			zh: "允许的部门嵌套深度（默认 2：boss → 一级部门 → 二级子部门 → 员工，共 3 层架构、2 级部长）",
		},
		min: 1,
		max: PANEL_MAX_ENUMERATED_DEPTH,
		step: 1,
		unitName: { en: "levels", zh: "级" },
		getDisplayInt: (cfg) => cfg.maxDepartmentDepth,
		formatDisplay: (cfg) => String(cfg.maxDepartmentDepth),
		toPatch: (n) => ({ maxDepartmentDepth: n }),
	},
	{
		id: "hireApprovalMinSize",
		title: { en: "Hire Approval Min Team Size", zh: "扩编审批起始人数" },
		description: {
			en: "Minimum resulting team size where expansion batches require growth approval (default 10; smaller teams auto-approve after first batch)",
			zh: "已有团队扩编后达到该人数起启用增幅审批（默认 10；低于该人数时直接免审入册，首个空团队建队仍必审）",
		},
		min: 1,
		max: 500,
		step: 1,
		unitName: { en: "members", zh: "人" },
		getDisplayInt: (cfg) => cfg.hireApprovalMinSize,
		formatDisplay: (cfg) => String(cfg.hireApprovalMinSize),
		toPatch: (n) => ({ hireApprovalMinSize: n }),
	},
	{
		id: "growthApprovalThreshold",
		title: { en: "Expansion Approval Ratio (%)", zh: "扩编审批增幅比例 (%)" },
		description: {
			en: "Once team reaches approval min size, a batch ≥ ceil(current × ratio) triggers approval (0% = approve every expansion)",
			zh: "团队达到审批起始人数后，单批增员达现有规模该比例（向上取整）时弹出雇佣审批；0% 表示每次都审",
		},
		min: 0,
		max: 100,
		step: 5,
		unitName: { en: "%", zh: "%" },
		getDisplayInt: (cfg) => Math.round(cfg.growthApprovalThreshold * 100),
		formatDisplay: (cfg, lang) => formatGrowthRatio(cfg.growthApprovalThreshold, lang),
		toPatch: (n) => ({ growthApprovalThreshold: n / 100 }),
	},
	{
		id: "directSpanRemindThreshold",
		title: { en: "Dept Split Reminder Threshold", zh: "划分部门直属提醒人数" },
		description: {
			en: "Soft reminder to organize into departments once direct reports reach this count (default 9; 0 = Off)",
			zh: "直属下属达到该人数时提示按职能划分部门/子部门（纯提醒不拦截；默认 9，0 = 关闭）",
		},
		min: 0,
		max: 100,
		step: 1,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "members", zh: "人" },
		getDisplayInt: (cfg) => cfg.directSpanRemindThreshold,
		formatDisplay: (cfg, lang) =>
			cfg.directSpanRemindThreshold <= 0 ? offLabel(lang) : String(cfg.directSpanRemindThreshold),
		toPatch: (n) => ({ directSpanRemindThreshold: n }),
	},
	{
		id: "rackSize",
		title: { en: "Rack Process Capacity", zh: "单 Rack 进程容量" },
		description: {
			en: "Max member sessions hosted per rack child process (new assignments apply immediately)",
			zh: "每个 rack 子进程托管的最大成员会话数（新分配成员立即按新容量生效）",
		},
		min: 1,
		max: 32,
		step: 1,
		unitName: { en: "sessions", zh: "会话" },
		getDisplayInt: (cfg) => cfg.rackSize,
		formatDisplay: (cfg) => String(cfg.rackSize),
		toPatch: (n) => ({ rackSize: n }),
	},
	{
		id: "stallTimeoutMs",
		title: { en: "Stall Alert Silence Timeout (s)", zh: "卡死告警静默超时 (s)" },
		description: {
			en: "Mark a member stuck and wake their superior after this many seconds with no active tool or events",
			zh: "成员无活跃工具且连续静默超过该秒数标记为 stuck 并唤醒上级",
		},
		min: 1,
		max: 3_600,
		step: 30,
		unitName: { en: "seconds", zh: "秒" },
		getDisplayInt: (cfg) => Math.max(1, Math.round(cfg.stallTimeoutMs / 1_000)),
		formatDisplay: (cfg) => formatDurationMs(cfg.stallTimeoutMs, "120s"),
		toPatch: (n) => ({ stallTimeoutMs: n * 1_000 }),
		duration: {
			unitMs: 1_000,
			minMs: 1,
			maxMs: 3_600 * 1_000,
			stepMs: 30 * 1_000,
			allowZeroOff: false,
			getMs: (cfg) => cfg.stallTimeoutMs,
			toPatchMs: (ms) => ({ stallTimeoutMs: ms }),
		},
	},
	{
		id: "taskTimeoutMs",
		title: { en: "Task Inactivity Timeout (m)", zh: "任务无活动续期超时 (m)" },
		description: {
			en: "Abort and fail a task after this many minutes with zero new events (0 = Off)",
			zh: "连续无任何新事件超过该分钟数自动中止任务并结算失败（0 = 关闭）",
		},
		min: 0,
		max: 480,
		step: 5,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => (cfg.taskTimeoutMs <= 0 ? 0 : Math.max(1, Math.round(cfg.taskTimeoutMs / 60_000))),
		formatDisplay: (cfg, lang) => formatDurationMs(cfg.taskTimeoutMs, offLabel(lang)),
		toPatch: (n) => ({ taskTimeoutMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1,
			maxMs: 480 * 60_000,
			stepMs: 5 * 60_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.taskTimeoutMs,
			toPatchMs: (ms) => ({ taskTimeoutMs: ms }),
		},
	},
	{
		id: "maxTaskDurationMs",
		title: { en: "Max Active Task Duration (m)", zh: "单任务总时长硬上限 (m)" },
		description: {
			en: "Hard cap on cumulative active execution minutes per task (paused during wait; 0 = Unlimited)",
			zh: "单任务累计活跃执行时间硬上限（分钟；waiting 暂停计时，0 = 不限）",
		},
		min: 0,
		max: 1_440,
		step: 15,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => (cfg.maxTaskDurationMs <= 0 ? 0 : Math.max(1, Math.round(cfg.maxTaskDurationMs / 60_000))),
		formatDisplay: (cfg, lang) => formatDurationMs(cfg.maxTaskDurationMs, unlimitedLabel(lang)),
		toPatch: (n) => ({ maxTaskDurationMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1,
			maxMs: 1_440 * 60_000,
			stepMs: 15 * 60_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.maxTaskDurationMs,
			toPatchMs: (ms) => ({ maxTaskDurationMs: ms }),
		},
	},
	{
		id: "waitTimeoutMs",
		title: { en: "Wait Fallback Timeout (m)", zh: "Wait 兜底唤醒超时 (m)" },
		description: {
			en: "Fallback wake-up timeout (minutes) for wait() when no receipt or message arrives (default 60m)",
			zh: "调用 wait() 且期间无新消息或回执时的兜底唤醒时间（分钟，默认 60m）",
		},
		min: 1,
		max: 1_440,
		step: 5,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => Math.max(1, Math.round(cfg.waitTimeoutMs / 60_000)),
		formatDisplay: (cfg) => formatDurationMs(cfg.waitTimeoutMs, "60m"),
		toPatch: (n) => ({ waitTimeoutMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1_000,
			maxMs: 1_440 * 60_000,
			stepMs: 5 * 60_000,
			allowZeroOff: false,
			getMs: (cfg) => cfg.waitTimeoutMs,
			toPatchMs: (ms) => ({ waitTimeoutMs: ms }),
		},
	},
	{
		id: "notifyCoalesceMs",
		title: { en: "Delivery Coalesce Window (s)", zh: "普通交付合并窗口 (s)" },
		description: {
			en: "Short batching window (seconds) for ordinary deliveries & [ACCEPT] successes while boss is idle (0 = Off, 0.5-10s, default 3s; blockers & escalations stay 0ms immediate)",
			zh: "Boss 空闲时合并普通交付与验收通过事件的短窗口（秒，0 = 关闭，0.5-10s，默认 3s；阻塞、升级与用户消息始终 0ms 即时送达）",
		},
		min: 1,
		max: 10,
		step: 1,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "seconds", zh: "秒" },
		getDisplayInt: (cfg) => (cfg.notifyCoalesceMs <= 0 ? 0 : Math.max(1, Math.round(cfg.notifyCoalesceMs / 1_000))),
		formatDisplay: (cfg, lang) => (cfg.notifyCoalesceMs <= 0 ? offLabel(lang) : formatDurationMs(cfg.notifyCoalesceMs, "3s")),
		toPatch: (n) => ({ notifyCoalesceMs: n <= 0 ? 0 : n * 1_000 }),
		duration: {
			unitMs: 1_000,
			minMs: 500,
			maxMs: 10_000,
			stepMs: 1_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.notifyCoalesceMs,
			toPatchMs: (ms) => ({ notifyCoalesceMs: ms <= 0 ? 0 : Math.min(10_000, Math.max(500, ms)) }),
		},
	},
];

const NUMERIC_SPEC_BY_ID = new Map<string, NumericSettingSpec>(NUMERIC_SPECS.map((s) => [s.id, s] as const));

const SUB_MINUTE_STOPS_MS = [1_000, 5_000, 15_000, 30_000] as const;

/**
 * Step a millisecond duration without losing sub-unit precision or jumping straight from a valid sub-minute timeout
 * (e.g. `30s`) to `0` (Off) on a single `←` press.
 */
function stepDurationMs(currentMs: number, meta: DurationSettingMeta, delta: -1 | 1): number {
	const cur = Math.max(0, Math.floor(currentMs));
	if (delta > 0) {
		if (cur <= 0) return Math.min(meta.maxMs, meta.stepMs);
		if (meta.unitMs >= 60_000 && cur < 60_000) {
			const nextStop = SUB_MINUTE_STOPS_MS.find((s) => s > cur);
			return Math.min(meta.maxMs, nextStop ?? 60_000);
		}
		if (meta.unitMs === 1_000 && cur < 1_000) {
			return Math.min(meta.maxMs, 1_000);
		}
		if (cur < meta.stepMs) {
			return Math.min(meta.maxMs, meta.stepMs);
		}
		return Math.min(meta.maxMs, cur + meta.stepMs);
	}
	if (cur <= 0) return 0;
	if (cur > meta.stepMs) {
		return Math.max(meta.stepMs, cur - meta.stepMs);
	}
	if (cur > meta.unitMs) {
		return meta.unitMs;
	}
	if (cur === meta.unitMs) {
		return meta.allowZeroOff ? 0 : meta.unitMs;
	}
	if (meta.unitMs >= 60_000) {
		for (let i = SUB_MINUTE_STOPS_MS.length - 1; i >= 0; i -= 1) {
			const stop = SUB_MINUTE_STOPS_MS[i]!;
			if (stop < cur) return stop;
		}
		return meta.allowZeroOff ? 0 : Math.max(meta.minMs, cur);
	}
	// Sub-second value on a seconds-based non-zero setting (e.g. `stallTimeoutMs = 500ms`): do not bump upward on `←`.
	return cur;
}

function initialNumericEditorText(spec: NumericSettingSpec, cfg: StewardConfig): string {
	if (spec.duration) {
		const ms = spec.duration.getMs(cfg);
		if (ms <= 0) return "0";
		if (ms % spec.duration.unitMs === 0) return String(ms / spec.duration.unitMs);
		return formatDurationMs(ms, "0");
	}
	return String(Math.max(0, Math.floor(spec.getDisplayInt(cfg))));
}

function parseDurationEditorMs(raw: string, meta: DurationSettingMeta): number {
	if (/^\d+$/.test(raw)) {
		const num = Number.parseInt(raw, 10);
		return num * meta.unitMs;
	}
	if (/^\d+(?:\.\d+)?(?:ms|s|m|h)$/i.test(raw)) {
		return parseDurationLabel(raw);
	}
	return Number.NaN;
}

function stepNumericValue(spec: NumericSettingSpec, current: number, delta: -1 | 1): number {
	if (spec.allowZeroOff) {
		if (delta > 0) {
			if (current === 0) return spec.min;
			return Math.min(spec.max, current + spec.step);
		}
		if (current <= 0) return 0;
		if (current <= spec.min) return 0;
		return Math.max(spec.min, current - spec.step);
	}
	return Math.max(spec.min, Math.min(spec.max, current + delta * spec.step));
}

function isNumericControlKey(data: string): boolean {
	return (
		data === "\x7f" ||
		data === "\b" ||
		data === "\x1b[D" ||
		data === "\x1b[C" ||
		data === "\x1b[3~" ||
		data === "\x1b[H" ||
		data === "\x1b[F" ||
		matchesKey(data, Key.left) ||
		matchesKey(data, Key.right) ||
		matchesKey(data, Key.home) ||
		matchesKey(data, Key.end) ||
		matchesKey(data, Key.backspace) ||
		matchesKey(data, Key.delete) ||
		matchesKey(data, Key.ctrl("a")) ||
		matchesKey(data, Key.ctrl("e")) ||
		matchesKey(data, Key.ctrl("u")) ||
		matchesKey(data, Key.ctrl("k")) ||
		matchesKey(data, Key.ctrl("w"))
	);
}

/** Numeric input submenu: accepts 0-9 (or duration labels like `30s`/`0.5m`/`500ms` for duration settings); unchanged Enter is a no-op so sub-unit configs are never overwritten. */
class NumericInputSubmenu extends Container {
	private readonly input: Input;
	private readonly errorText: Text;
	private readonly spec: NumericSettingSpec;
	private readonly lang: StewardLanguage;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly initialRaw: string;
	private readonly onCommit: (patch: ConfigPatch) => void;
	private readonly onCancel: () => void;
	private dirty = false;

	constructor(
		spec: NumericSettingSpec,
		cfg: StewardConfig,
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onCommit: (patch: ConfigPatch) => void,
		onCancel: () => void,
	) {
		super();
		this.spec = spec;
		this.lang = lang;
		this.theme = theme;
		this.initialRaw = initialNumericEditorText(spec, cfg);
		this.onCommit = onCommit;
		this.onCancel = onCancel;

		const rangeLabel = spec.allowZeroOff
			? pickLang(lang, {
				en: `Range: ${spec.zeroHint?.en ?? "0 = Off"} or ${spec.min}–${spec.max} (${spec.unitName.en})`,
				zh: `范围：${spec.zeroHint?.zh ?? "0 = 关闭"} 或 ${spec.min}～${spec.max}（单位：${spec.unitName.zh}）`,
			})
			: pickLang(lang, {
				en: `Range: ${spec.min}–${spec.max} (${spec.unitName.en})`,
				zh: `范围：${spec.min}～${spec.max}（单位：${spec.unitName.zh}）`,
			});

		this.addChild(new Text(paint(theme, "accent", pickLang(lang, spec.title), true), 0, 0));
		this.addChild(new Text(paint(theme, "muted", pickLang(lang, spec.description)), 0, 0));
		this.addChild(new Text(paint(theme, "dim", rangeLabel), 0, 0));
		this.addChild(new Spacer(1));

		this.input = new Input();
		for (const ch of this.initialRaw) {
			this.input.handleInput(ch);
		}
		this.input.onSubmit = () => this.tryCommit();
		this.addChild(this.input);

		this.errorText = new Text("", 0, 0);
		this.addChild(this.errorText);
		this.addChild(
			new Text(
				paint(
					theme,
					"dim",
					spec.duration
						? pickLang(lang, {
							en: `  Enter ${spec.unitName.en} (e.g. 15) or duration (30s / 0.5m / 500ms) · ←/→ cursor · Enter confirm · Esc back`,
							zh: `  输入${spec.unitName.zh}（如 15）或带单位时长（30s / 0.5m / 500ms）· ←/→ 移动光标 · Enter 确认 · Esc 返回`,
						})
						: pickLang(lang, {
							en: "  Digits 0–9 only · ←/→ cursor · Enter confirm · Esc back",
							zh: "  仅限输入数字 0–9 · ←/→ 移动光标 · Enter 确认 · Esc 返回",
						}),
				),
				0,
				0,
			),
		);
	}

	private tryCommit(): void {
		const raw = this.input.getValue().trim();
		// Opening the editor and pressing Enter without modifying the prefilled value must never silently overwrite a finer-grained config.
		if (!this.dirty && raw === this.initialRaw) {
			this.errorText.setText("");
			this.onCancel();
			return;
		}
		if (this.spec.duration) {
			const meta = this.spec.duration;
			const ms = parseDurationEditorMs(raw, meta);
			if (!raw || !Number.isFinite(ms)) {
				this.errorText.setText(
					paint(
						this.theme,
						"error",
						pickLang(this.lang, {
							en: `  Please enter a whole number of ${this.spec.unitName.en} or a duration like 30s / 0.5m / 500ms`,
							zh: `  请输入整数${this.spec.unitName.zh}或带单位时长（如 30s / 0.5m / 500ms）`,
						}),
					),
				);
				return;
			}
			const valid = (meta.allowZeroOff && ms === 0) || (ms >= meta.minMs && ms <= meta.maxMs);
			if (!valid) {
				const minLabel = formatDurationMs(meta.minMs, "1ms");
				const maxLabel = formatDurationMs(meta.maxMs, `${this.spec.max}`);
				const msg = meta.allowZeroOff
					? pickLang(this.lang, {
						en: `  Out of range: must be 0 or ${minLabel}–${maxLabel}`,
						zh: `  数值超出范围：须为 0 或 ${minLabel}～${maxLabel}`,
					})
					: pickLang(this.lang, {
						en: `  Out of range: must be between ${minLabel} and ${maxLabel}`,
						zh: `  数值超出范围：须在 ${minLabel}～${maxLabel} 之间`,
					});
				this.errorText.setText(paint(this.theme, "error", msg));
				return;
			}
			this.errorText.setText("");
			this.onCommit(meta.toPatchMs(ms));
			return;
		}
		if (!raw || !/^\d+$/.test(raw)) {
			this.errorText.setText(
				paint(this.theme, "error", pickLang(this.lang, { en: "  Please enter a valid number", zh: "  请输入有效数字" })),
			);
			return;
		}
		const num = Number.parseInt(raw, 10);
		const valid = (this.spec.allowZeroOff && num === 0) || (num >= this.spec.min && num <= this.spec.max);
		if (!valid) {
			const msg = this.spec.allowZeroOff
				? pickLang(this.lang, {
					en: `  Out of range: must be 0 or ${this.spec.min}–${this.spec.max}`,
					zh: `  数值超出范围：须为 0 或 ${this.spec.min}～${this.spec.max}`,
				})
				: pickLang(this.lang, {
					en: `  Out of range: must be between ${this.spec.min} and ${this.spec.max}`,
					zh: `  数值超出范围：须在 ${this.spec.min}～${this.spec.max} 之间`,
				});
			this.errorText.setText(paint(this.theme, "error", msg));
			return;
		}
		this.errorText.setText("");
		this.onCommit(this.spec.toPatch(num));
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (data === "\r" || data === "\n" || kb.matches(data, "tui.select.confirm")) {
			this.tryCommit();
			return;
		}
		if (data === "\x1b" || kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (isNumericControlKey(data)) {
			const before = this.input.getValue();
			this.input.handleInput(data);
			if (this.input.getValue() !== before) {
				this.dirty = true;
				this.errorText.setText("");
			}
			return;
		}
		// Handle bracketed paste: filter to allowed characters (`0-9` for plain integers; `0-9`, `.`, `m`, `s` for durations).
		let payload = data;
		if (payload.startsWith(BRACKETED_PASTE_START)) payload = payload.slice(BRACKETED_PASTE_START.length);
		if (payload.endsWith(BRACKETED_PASTE_END)) payload = payload.slice(0, -BRACKETED_PASTE_END.length);
		const allowed = this.spec.duration ? payload.replace(/[^0-9.msMShH]+/g, "") : payload.replace(/\D+/g, "");
		if (!allowed) return;
		this.errorText.setText("");
		const before = this.input.getValue();
		for (const ch of allowed) {
			this.input.handleInput(ch);
		}
		if (this.input.getValue() !== before) {
			this.dirty = true;
		}
	}
}

interface InteractiveSettingsListOptions {
	enableSearch?: boolean;
	hintText: () => string;
	emptyLabel?: () => string;
	noMatchLabel?: () => string;
	onAdjust?: (id: string, delta: -1 | 1) => boolean;
}

/**
 * Enhanced Pi-style settings list: on top of the native `SettingsList` look and interaction it adds:
 * - `←`/`→` arrow keys to step numeric values directly or cycle enum values in both directions (while the search box is
 *   empty);
 * - a bilingual hint bar and full-table refresh (the focus stays in place when the language switches).
 */
class InteractiveSettingsList implements Component {
	readonly capturesViewportInput = true;
	private items: SettingItem[];
	private filteredItems: SettingItem[];
	private readonly maxVisible: number;
	private readonly theme: SettingsListTheme;
	private readonly onChange: (id: string, newValue: string) => void;
	private readonly onCancel: () => void;
	private readonly options: InteractiveSettingsListOptions;
	private readonly searchEnabled: boolean;
	private readonly searchInput?: Input;
	private selectedIndex = 0;
	private mousePressedIndex: number | undefined;
	private submenuComponent: Component | null = null;
	private submenuItemIndex: number | null = null;

	constructor(
		items: SettingItem[],
		maxVisible: number,
		theme: SettingsListTheme,
		onChange: (id: string, newValue: string) => void,
		onCancel: () => void,
		options: InteractiveSettingsListOptions,
	) {
		this.items = items;
		this.filteredItems = items;
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.onChange = onChange;
		this.onCancel = onCancel;
		this.options = options;
		this.searchEnabled = options.enableSearch === true;
		if (this.searchEnabled) {
			this.searchInput = new Input();
		}
	}

	updateValue(id: string, newValue: string): void {
		const item = this.items.find((i) => i.id === id);
		if (item) item.currentValue = newValue;
	}

	selectItem(id: string): void {
		const display = this.getDisplayItems();
		const idx = display.findIndex((i) => i.id === id);
		if (idx !== -1) this.selectedIndex = idx;
	}

	replaceItems(nextItems: SettingItem[], preserveId?: string): void {
		const activeId = preserveId ?? this.getDisplayItems()[this.selectedIndex]?.id;
		this.items = nextItems;
		const query = this.searchInput?.getValue() ?? "";
		this.filteredItems = query
			? fuzzyFilter(this.items, query, (item) => `${item.label} ${item.id} ${item.description ?? ""}`)
			: this.items;
		if (activeId) {
			const nextIdx = this.filteredItems.findIndex((i) => i.id === activeId);
			this.selectedIndex = nextIdx !== -1 ? nextIdx : Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
		} else {
			this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
		}
	}

	invalidate(): void {
		this.submenuComponent?.invalidate();
	}

	render(width: number): string[] {
		if (this.submenuComponent) {
			return [...this.submenuComponent.render(width)];
		}
		return this.renderMainList(width);
	}

	private renderMainList(width: number): string[] {
		const lines: string[] = [];
		if (this.searchEnabled && this.searchInput) {
			lines.push(...this.searchInput.render(width));
			lines.push("");
		}
		if (this.items.length === 0) {
			lines.push(this.theme.hint(this.options.emptyLabel?.() ?? "  No settings available"));
			if (this.searchEnabled) this.addHintLine(lines, width);
			return lines;
		}
		const displayItems = this.getDisplayItems();
		if (displayItems.length === 0) {
			lines.push(truncateToWidth(this.theme.hint(this.options.noMatchLabel?.() ?? "  No matching settings"), width));
			this.addHintLine(lines, width);
			return lines;
		}

		const { startIndex, endIndex } = this.getVisibleRange(displayItems);
		const maxLabelWidth = Math.min(36, Math.max(...this.items.map((item) => visibleWidth(item.label))));

		for (let i = startIndex; i < endIndex; i += 1) {
			const item = displayItems[i];
			if (!item) continue;
			const isSelected = i === this.selectedIndex;
			const prefix = isSelected ? this.theme.cursor : "  ";
			const prefixWidth = visibleWidth(prefix);
			const labelPadded = item.label + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(item.label)));
			const labelText = this.theme.label(labelPadded, isSelected);
			const separator = "  ";
			const usedWidth = prefixWidth + maxLabelWidth + visibleWidth(separator);
			const valueMaxWidth = Math.max(4, width - usedWidth - 2);
			const valueText = this.theme.value(truncateToWidth(item.currentValue, valueMaxWidth, ""), isSelected);
			lines.push(truncateToWidth(prefix + labelText + separator + valueText, width));
		}

		if (startIndex > 0 || endIndex < displayItems.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${displayItems.length})`;
			lines.push(this.theme.hint(truncateToWidth(scrollText, width - 2, "")));
		}

		const selectedItem = displayItems[this.selectedIndex];
		if (selectedItem?.description) {
			lines.push("");
			const wrappedDesc = wrapTextWithAnsi(selectedItem.description, Math.max(10, width - 4));
			for (const line of wrappedDesc) {
				lines.push(this.theme.description(`  ${line}`));
			}
		}

		this.addHintLine(lines, width);
		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.submenuComponent) {
			const result = this.submenuComponent.handleMouse?.(event);
			return result ? { ...result, focus: true } : undefined;
		}
		if (this.searchEnabled && this.searchInput) {
			if (event.y === 0) {
				const result = this.searchInput.handleMouse?.(event);
				return result ? { ...result, focus: true } : undefined;
			}
			if (event.y === 1) return undefined;
		}
		const displayItems = this.getDisplayItems();
		if (displayItems.length === 0) return undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			const delta = event.wheelDelta < 0 ? -1 : 1;
			const prev = this.selectedIndex;
			this.selectedIndex = Math.max(0, Math.min(displayItems.length - 1, this.selectedIndex + delta));
			return { handled: true, render: this.selectedIndex !== prev };
		}
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		const rowOffset = this.searchEnabled ? 2 : 0;
		const { startIndex, endIndex } = this.getVisibleRange(displayItems);
		const itemIndex = startIndex + event.y - rowOffset;
		if (itemIndex < startIndex || itemIndex >= endIndex) return undefined;
		if (event.type === "press") {
			this.mousePressedIndex = itemIndex;
			this.selectedIndex = itemIndex;
			return { handled: true, focus: true };
		}
		if (event.type === "click") {
			this.selectedIndex = this.mousePressedIndex ?? itemIndex;
			this.mousePressedIndex = undefined;
			this.activateItem();
			return { handled: true };
		}
		return undefined;
	}

	handleInput(data: string): void {
		if (this.submenuComponent) {
			this.submenuComponent.handleInput?.(data);
			return;
		}
		const kb = getKeybindings();
		const displayItems = this.getDisplayItems();
		const searchEmpty = !this.searchEnabled || (this.searchInput?.getValue().length ?? 0) === 0;
		const pageIndex = getSelectPageIndex(kb, data, this.selectedIndex, displayItems.length, this.maxVisible);

		if (kb.matches(data, "tui.select.up")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? displayItems.length - 1 : this.selectedIndex - 1;
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === displayItems.length - 1 ? 0 : this.selectedIndex + 1;
			return;
		}
		if (pageIndex !== undefined) {
			if (displayItems.length === 0) return;
			this.selectedIndex = pageIndex;
			return;
		}
		if (searchEmpty && (data === "\x1b[D" || matchesKey(data, Key.left))) {
			this.adjustSelected(-1);
			return;
		}
		if (searchEmpty && (data === "\x1b[C" || matchesKey(data, Key.right))) {
			this.adjustSelected(1);
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || (data === " " && searchEmpty)) {
			this.activateItem();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (this.searchEnabled && this.searchInput) {
			const prev = this.searchInput.getValue();
			this.searchInput.handleInput(data);
			const next = this.searchInput.getValue();
			if (next !== prev) this.applyFilter(next);
		}
	}

	private adjustSelected(delta: -1 | 1): void {
		const item = this.getDisplayItems()[this.selectedIndex];
		if (!item) return;
		if (this.options.onAdjust?.(item.id, delta)) return;
		if (item.values && item.values.length > 0) {
			const idx = item.values.indexOf(item.currentValue);
			const base = idx === -1 ? 0 : idx;
			const nextIdx = (base + delta + item.values.length) % item.values.length;
			const nextVal = item.values[nextIdx];
			if (nextVal !== undefined) {
				item.currentValue = nextVal;
				this.onChange(item.id, nextVal);
			}
		}
	}

	private getDisplayItems(): SettingItem[] {
		return this.searchEnabled ? this.filteredItems : this.items;
	}

	private getVisibleRange(displayItems: readonly SettingItem[]): { startIndex: number; endIndex: number } {
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), displayItems.length - this.maxVisible),
		);
		return { startIndex, endIndex: Math.min(startIndex + this.maxVisible, displayItems.length) };
	}

	private activateItem(): void {
		const item = this.getDisplayItems()[this.selectedIndex];
		if (!item) return;
		if (item.submenu) {
			this.submenuItemIndex = this.selectedIndex;
			this.submenuComponent = item.submenu(item.currentValue, (selectedValue?: string) => {
				if (selectedValue !== undefined) {
					item.currentValue = selectedValue;
					this.onChange(item.id, selectedValue);
				}
				this.submenuComponent = null;
				if (this.submenuItemIndex !== null) {
					this.selectedIndex = this.submenuItemIndex;
					this.submenuItemIndex = null;
				}
			});
		} else if (item.values && item.values.length > 0) {
			const idx = item.values.indexOf(item.currentValue);
			const nextIdx = (idx + 1) % item.values.length;
			const nextVal = item.values[nextIdx];
			if (nextVal !== undefined) {
				item.currentValue = nextVal;
				this.onChange(item.id, nextVal);
			}
		}
	}

	private applyFilter(query: string): void {
		this.filteredItems = query
			? fuzzyFilter(this.items, query, (item) => `${item.label} ${item.id} ${item.description ?? ""}`)
			: this.items;
		this.selectedIndex = 0;
	}

	private addHintLine(lines: string[], width: number): void {
		lines.push("");
		lines.push(truncateToWidth(this.theme.hint(this.options.hintText()), width));
	}
}

/** Single-level fuzzy-search select submenu (modeled on Pi's `SelectSubmenu`). */
class SearchableSelectSubmenu extends Container {
	private selectList: SelectList;
	private readonly listChildIndex: number;
	private readonly allOptions: SelectItem[];
	private readonly searchInput: Input;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly onSelectCb: (value: string) => void;
	private readonly onCancelCb: () => void;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onSelect: (value: string) => void,
		onCancel: () => void,
	) {
		super();
		this.allOptions = options;
		this.theme = theme;
		this.onSelectCb = onSelect;
		this.onCancelCb = onCancel;

		this.addChild(new Text(paint(theme, "accent", title, true), 0, 0));
		if (description) {
			this.addChild(new Text(paint(theme, "muted", description), 0, 0));
		}
		this.addChild(new Spacer(1));
		this.searchInput = new Input();
		this.searchInput.onSubmit = () => {
			this.selectList.handleInput("\r");
		};
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.selectList = this.buildList(options, currentValue);
		this.listChildIndex = this.children.length;
		this.addChild(this.selectList);

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				paint(
					theme,
					"dim",
					pickLang(lang, {
						en: "  Type to search · ↑↓ navigate · Enter select · Esc back",
						zh: "  直接输入搜索 · ↑↓ 移动 · Enter 选择 · Esc 返回",
					}),
				),
				0,
				0,
			),
		);
	}

	private buildList(options: SelectItem[], preselect: string): SelectList {
		const list = new SelectList(options, Math.min(Math.max(options.length, 1), 10), buildSelectListTheme(this.theme), {
			minPrimaryColumnWidth: 14,
			maxPrimaryColumnWidth: 46,
		});
		const idx = options.findIndex((o) => o.value === preselect);
		if (idx !== -1) list.setSelectedIndex(idx);
		list.onSelect = (item) => this.onSelectCb(item.value);
		list.onCancel = this.onCancelCb;
		return list;
	}

	private applyFilter(query: string): void {
		const filtered = query
			? fuzzyFilter(this.allOptions, query, (item) => `${item.label} ${item.value} ${item.description ?? ""}`)
			: this.allOptions;
		const nextList = this.buildList(filtered, "");
		this.children[this.listChildIndex] = nextList;
		this.selectList = nextList;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isNav =
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.pageUp") ||
			kb.matches(data, "tui.select.pageDown") ||
			kb.matches(data, "tui.select.confirm") ||
			kb.matches(data, "tui.select.cancel");
		if (isNav) {
			this.selectList.handleInput(data);
			return;
		}
		const prev = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		const next = this.searchInput.getValue();
		if (next !== prev) this.applyFilter(next);
	}
}

/** Role and per-level manager model submenu: shows each enumerated department level (`1..min(maxDepartmentDepth, 6)`) plus worker/reviewer/explorer. */
class RoleModelsSubmenu extends Container {
	private readonly list: InteractiveSettingsList;

	constructor(
		getConfig: () => StewardConfig,
		availableModels: readonly AvailableModelOption[],
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onSelectRoleModel: (role: Exclude<MemberRole, "manager">, modelSpec: string | null) => void,
		onSelectManagerLevelModel: (level: number, modelSpec: string | null) => void,
		onDone: () => void,
	) {
		super();
		const cfg = getConfig();
		const depth = enumeratedDepartmentDepth(cfg);

		const buildModelOptions = (cur: string, inheritLabel: string): SelectItem[] => {
			const options: SelectItem[] = [
				{
					value: CLEAR_VALUE,
					label: `${cur === inheritLabel ? "✓ " : "  "}${inheritLabel}${pickLang(lang, { en: " (Clear override)", zh: "（清除覆盖）" })}`,
					description:
						pickLang(lang, { en: "Clear override and inherit from superior / Boss", zh: "移除本层模型覆盖，改由默认继承链决定" }),
				},
			];
			const seen = new Set<string>();
			for (const model of availableModels) {
				const spec = `${model.provider}/${model.id}`;
				if (seen.has(spec)) continue;
				seen.add(spec);
				options.push({
					value: spec,
					label: `${cur === spec ? "✓ " : "  "}${model.id}`,
					description: model.provider,
				});
			}
			if (cur !== inheritLabel && !seen.has(cur)) {
				options.splice(1, 0, {
					value: cur,
					label: `✓ ${cur}`,
					description: pickLang(lang, { en: "Currently configured", zh: "当前已配置" }),
				});
			}
			return options;
		};

		const items: SettingItem[] = [];
		for (let level = 1; level <= depth; level += 1) {
			const inherit = followLeaderLabel(level, lang);
			const current = configuredManagerModelForLevel(cfg, level) ?? inherit;
			const label = managerLevelLabel(level, depth, lang);
			items.push({
				id: `manager:${level}`,
				label,
				description:
					level === 1
						? pickLang(lang, {
							en: "Default model for L1 department managers (inherits Boss when unset)",
							zh: "一级部门部长默认模型（未配置时跟随前台 boss 模型）",
						})
						: pickLang(lang, {
							en: `Default model for L${level} sub-department managers (inherits their direct leader / L${level - 1} when unset)`,
							zh: `${level} 级子部门部长默认模型（未配置时默认继承其直属上级 L${level - 1} 部长模型）`,
						}),
				currentValue: current,
				submenu: (cur, done) =>
					new SearchableSelectSubmenu(
						pickLang(lang, { en: `${label} Model`, zh: `${label} 默认模型` }),
						pickLang(lang, {
							en: "Choose default model for this manager tier (saved & applied immediately)",
							zh: "选择该层级部长默认模型（立刻保存并热生效）",
						}),
						buildModelOptions(cur, inherit),
						cur === inherit ? CLEAR_VALUE : cur,
						lang,
						theme,
						(selected) => {
							const nextSpec = selected === CLEAR_VALUE ? null : selected;
							onSelectManagerLevelModel(level, nextSpec);
							const updated = configuredManagerModelForLevel(getConfig(), level) ?? inherit;
							done(updated);
						},
						() => done(),
					),
			});
		}

		const bossInherit = followBossLabel(lang);
		for (const role of NON_MANAGER_ROLES) {
			const current = cfg.roleModels?.[role] ?? bossInherit;
			const label = pickLang(lang, ROLE_LABELS[role]);
			items.push({
				id: role,
				label,
				description:
					pickLang(lang, {
						en: `Default model for ${role} role (inherits Boss model when unset)`,
						zh: `设置 ${role} 默认模型（清除后跟随前台 boss 当前模型）`,
					}),
				currentValue: current,
				submenu: (cur, done) =>
					new SearchableSelectSubmenu(
						pickLang(lang, { en: `${label} Model`, zh: `${label} 默认模型` }),
						pickLang(lang, {
							en: "Choose default model for this role (saved & applied immediately)",
							zh: "选择该角色新派活与重绑时使用的默认模型（立刻保存并热生效）",
						}),
						buildModelOptions(cur, bossInherit),
						cur === bossInherit ? CLEAR_VALUE : cur,
						lang,
						theme,
						(selected) => {
							const nextSpec = selected === CLEAR_VALUE ? null : selected;
							onSelectRoleModel(role, nextSpec);
							const updated = getConfig().roleModels?.[role] ?? bossInherit;
							done(updated);
						},
						() => done(),
					),
			});
		}

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Role & Manager-Tier Models", zh: "角色与分级部长默认模型（managerModels / roleModels）" }),
					true,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.list = new InteractiveSettingsList(
			items,
			Math.min(items.length, 10),
			buildSettingsListTheme(theme),
			() => {},
			onDone,
			{
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · Enter choose model · Esc back",
						zh: "  ↑↓ 移动 · Enter 选择模型 · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/** Role and per-level manager thinking submenu: `←`/`→` and `Enter` cycle the value. */
class RoleThinkingSubmenu extends Container {
	private readonly list: InteractiveSettingsList;

	constructor(
		getConfig: () => StewardConfig,
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onSelectRoleThinking: (role: Exclude<MemberRole, "manager">, level: ThinkingLevel | null) => void,
		onSelectManagerLevelThinking: (level: number, thinking: ThinkingLevel | null) => void,
		onDone: () => void,
	) {
		super();
		const cfg = getConfig();
		const depth = enumeratedDepartmentDepth(cfg);
		const items: SettingItem[] = [];

		for (let level = 1; level <= depth; level += 1) {
			const inherit = followLeaderLabel(level, lang);
			const label = managerLevelLabel(level, depth, lang);
			items.push({
				id: `manager:${level}`,
				label,
				description:
					level === 1
						? pickLang(lang, {
							en: `Default thinking level for L1 managers ("${inherit}" clears override)`,
							zh: `一级部长默认思考强度（“${inherit}”表示清除覆盖）`,
						})
						: pickLang(lang, {
							en: `Default thinking level for L${level} managers ("${inherit}" inherits direct leader)`,
							zh: `${level} 级部长默认思考强度（“${inherit}”表示继承直属上级）`,
						}),
				currentValue: configuredManagerThinkingForLevel(cfg, level) ?? inherit,
				values: [inherit, ...THINKING_LEVELS],
			});
		}

		const bossInherit = followBossLabel(lang);
		for (const role of NON_MANAGER_ROLES) {
			items.push({
				id: role,
				label: pickLang(lang, ROLE_LABELS[role]),
				description:
					pickLang(lang, {
						en: `Default thinking level for ${role} ("${bossInherit}" clears override)`,
						zh: `设置 ${role} 默认思考强度（“${bossInherit}”表示清除覆盖）`,
					}),
				currentValue: cfg.roleThinking?.[role] ?? bossInherit,
				values: [bossInherit, ...THINKING_LEVELS],
			});
		}

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Role & Manager-Tier Thinking", zh: "角色与分级部长思考强度（managerThinking / roleThinking）" }),
					true,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.list = new InteractiveSettingsList(
			items,
			Math.min(items.length, 10),
			buildSettingsListTheme(theme),
			(id, newValue) => {
				if (id.startsWith("manager:")) {
					const level = Number(id.slice("manager:".length));
					const inherit = followLeaderLabel(level, lang);
					const nextLevel = newValue === inherit ? null : (newValue as ThinkingLevel);
					onSelectManagerLevelThinking(level, nextLevel);
					const updated = configuredManagerThinkingForLevel(getConfig(), level) ?? inherit;
					this.list.updateValue(id, updated);
					return;
				}
				const role = id as Exclude<MemberRole, "manager">;
				const nextLevel = newValue === bossInherit ? null : (newValue as ThinkingLevel);
				onSelectRoleThinking(role, nextLevel);
				const updated = getConfig().roleThinking?.[role] ?? bossInherit;
				this.list.updateValue(id, updated);
			},
			onDone,
			{
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · ←/→ or Enter cycle · Esc back",
						zh: "  ↑↓ 移动 · ←/→ 或 Enter 切换强度 · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

const SKILL_ACTION_INHERIT = "__inherit__";
const SKILL_ACTION_DISABLE_ALL = "__disable_all__";
const SKILL_ACTION_ENABLE_ALL = "__enable_all__";
const SKILL_ITEM_PREFIX = "skill:";

/** Multi-select skill checklist submenu for one role or manager tier (backed by Pi's currently loaded skills). */
class SkillMultiSelectSubmenu extends Container {
	private readonly list: InteractiveSettingsList;
	private readonly summaryText: Text;
	private readonly availableSkills: readonly AvailableSkillOption[];
	private readonly getExplicit: () => string[] | undefined;
	private readonly getEffective: () => string[];
	private readonly inheritLabel: string | undefined;
	private readonly lang: StewardLanguage;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly onUpdate: (next: string[] | null) => void;

	constructor(
		title: string,
		availableSkills: readonly AvailableSkillOption[],
		getExplicit: () => string[] | undefined,
		getEffective: () => string[],
		inheritLabel: string | undefined,
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onUpdate: (next: string[] | null) => void,
		onDone: () => void,
	) {
		super();
		this.availableSkills = availableSkills;
		this.getExplicit = getExplicit;
		this.getEffective = getEffective;
		this.inheritLabel = inheritLabel;
		this.lang = lang;
		this.theme = theme;
		this.onUpdate = onUpdate;

		this.addChild(new Text(paint(theme, "accent", title, true), 0, 0));
		this.summaryText = new Text(this.renderSummaryLine(), 0, 0);
		this.addChild(this.summaryText);
		this.addChild(new Spacer(1));

		this.list = new InteractiveSettingsList(
			this.buildItems(),
			10,
			buildSettingsListTheme(theme),
			(id) => this.handleToggle(id),
			onDone,
			{
				enableSearch: true,
				onAdjust: (id) => id.startsWith("__"),
				hintText: () =>
					pickLang(lang, {
						en: "  Type to search · ↑↓ navigate · Enter/Space toggle · Esc back",
						zh: "  输入搜索 · ↑↓ 移动 · Enter/Space 勾选或切换 · Esc 返回",
					}),
				emptyLabel: () =>
					pickLang(lang, {
						en: "  No skills currently loaded in Pi",
						zh: "  当前 Pi 未加载任何 skill",
					}),
				noMatchLabel: () =>
					pickLang(lang, {
						en: "  No matching skills",
						zh: "  未找到匹配的 skill",
					}),
			},
		);
		this.addChild(this.list);
	}

	private renderSummaryLine(): string {
		const explicit = this.getExplicit();
		const effective = normalizeSkillNames(this.getEffective());
		const loadedCount = this.availableSkills.length;
		let text: string;
		if (this.inheritLabel && explicit === undefined) {
			const effectiveSummary =
				effective.length === 0
					? allDisabledSkillsLabel(this.lang)
					: effective.includes(ALL_LOADED_SKILLS_WILDCARD)
						? allLoadedSkillsLabel(this.lang)
						: pickLang(this.lang, { en: `${effective.length} enabled`, zh: `已启用 ${effective.length} 项` });
			text = pickLang(this.lang, {
				en: `Inheriting (${this.inheritLabel}: ${effectiveSummary}) · ${loadedCount} loaded in Pi`,
				zh: `当前继承（${this.inheritLabel}：${effectiveSummary}）· Pi 已加载 ${loadedCount} 项`,
			});
		} else if (effective.includes(ALL_LOADED_SKILLS_WILDCARD)) {
			text = pickLang(this.lang, {
				en: `All loaded skills enabled (${loadedCount} loaded in Pi)`,
				zh: `已启用全部已加载 skills（Pi 当前共 ${loadedCount} 项）`,
			});
		} else if (effective.length === 0) {
			text = pickLang(this.lang, {
				en: `All disabled (0 / ${loadedCount} loaded in Pi)`,
				zh: `全部不启用（0 / Pi 当前已加载 ${loadedCount} 项）`,
			});
		} else {
			text = pickLang(this.lang, {
				en: `Enabled: ${effective.length} / ${loadedCount} loaded in Pi`,
				zh: `已启用：${effective.length} / Pi 当前已加载 ${loadedCount} 项`,
			});
		}
		return paint(this.theme, "muted", text);
	}

	private buildItems(): SettingItem[] {
		const explicit = this.getExplicit();
		const effective = normalizeSkillNames(this.getEffective());
		const isWildcard = effective.includes(ALL_LOADED_SKILLS_WILDCARD);
		const selectedSet = new Set(effective);
		const isDisabled = effective.length === 0 && (!this.inheritLabel || explicit !== undefined);
		const loadedNames = this.availableSkills.map((s) => s.name);
		const allLoadedSelected =
			loadedNames.length > 0 && (isWildcard || loadedNames.every((name) => selectedSet.has(name)));

		const items: SettingItem[] = [];
		if (this.inheritLabel) {
			const active = explicit === undefined;
			items.push({
				id: SKILL_ACTION_INHERIT,
				label: `↺ ${this.inheritLabel}`,
				description: pickLang(this.lang, {
					en: "Clear this tier's override and inherit enabled skills from the superior manager tier",
					zh: "清除本层级单独配置，改为继承直属上级部长的 skills 配置",
				}),
				currentValue: active
					? pickLang(this.lang, { en: "Active", zh: "当前生效" })
					: pickLang(this.lang, { en: "Clear override", zh: "清除覆盖" }),
				values: ["__toggle__"],
			});
		}
		items.push({
			id: SKILL_ACTION_DISABLE_ALL,
			label: pickLang(this.lang, { en: "✕ Disable all skills", zh: "✕ 全部不启用" }),
			description: this.inheritLabel
				? pickLang(this.lang, {
					en: "Explicitly disable all skills for this tier (overrides superior manager's skills)",
					zh: "显式关闭本层级全部 skills（即使上级部长启用了 skills 也会被覆盖为全部关闭）",
				})
				: pickLang(this.lang, {
					en: "Disable every Pi skill for this tier (recommended default; Boss stays unchanged)",
					zh: "关闭该角色全部 Pi skills（推荐默认；前台 Boss 不受影响）",
				}),
			currentValue: isDisabled
				? pickLang(this.lang, { en: "Active (0)", zh: "当前生效 (0)" })
				: pickLang(this.lang, { en: "Set 0", zh: "一键清空" }),
			values: ["__toggle__"],
		});
		if (loadedNames.length > 0) {
			items.push({
				id: SKILL_ACTION_ENABLE_ALL,
				label: pickLang(this.lang, {
					en: `✓ Enable all loaded (${loadedNames.length})`,
					zh: `✓ 启用当前全部 (${loadedNames.length})`,
				}),
				description: pickLang(this.lang, {
					en: "Select all skills currently loaded by Pi (you can still uncheck individual items below)",
					zh: "一键勾选当前 Pi 已加载的全部 skills（勾选后仍可在下方逐项取消）",
				}),
				currentValue: allLoadedSelected
					? pickLang(this.lang, { en: `Active (${loadedNames.length})`, zh: `已全选 (${loadedNames.length})` })
					: pickLang(this.lang, { en: "Select all", zh: "一键全选" }),
				values: ["__toggle__"],
			});
		}

		const loadedSet = new Set(loadedNames);
		for (const skill of this.availableSkills) {
			const checked = isWildcard || selectedSet.has(skill.name);
			const stateLabel = checked
				? pickLang(this.lang, { en: "On", zh: "已启用" })
				: pickLang(this.lang, { en: "Off", zh: "未启用" });
			items.push({
				id: `${SKILL_ITEM_PREFIX}${skill.name}`,
				label: `${checked ? "[✓]" : "[ ]"} ${skill.name}`,
				description: skill.description
					? `${skill.source ? `[${skill.source}] ` : ""}${skill.description}`
					: skill.source
						? `[${skill.source}]`
						: undefined,
				currentValue: skill.source ? `${stateLabel} · ${skill.source}` : stateLabel,
				values: ["__toggle__"],
			});
		}
		for (const name of effective) {
			if (name === ALL_LOADED_SKILLS_WILDCARD || loadedSet.has(name)) continue;
			items.push({
				id: `${SKILL_ITEM_PREFIX}${name}`,
				label: `[✓] ${name}`,
				description: pickLang(this.lang, {
					en: "Configured skill not currently loaded in Pi (toggle to remove)",
					zh: "已配置但当前 Pi 未加载的 skill（再次勾选可移除）",
				}),
				currentValue: pickLang(this.lang, { en: "On · unloaded", zh: "已启用 · 未加载" }),
				values: ["__toggle__"],
			});
		}
		return items;
	}

	private handleToggle(id: string): void {
		if (id === SKILL_ACTION_INHERIT) {
			this.onUpdate(null);
			this.refresh(id);
			return;
		}
		if (id === SKILL_ACTION_DISABLE_ALL) {
			this.onUpdate(this.inheritLabel ? [] : null);
			this.refresh(id);
			return;
		}
		if (id === SKILL_ACTION_ENABLE_ALL) {
			const loaded = this.availableSkills.map((s) => s.name);
			this.onUpdate(loaded.length > 0 ? loaded : this.inheritLabel ? [] : null);
			this.refresh(id);
			return;
		}
		if (!id.startsWith(SKILL_ITEM_PREFIX)) return;
		const skillName = id.slice(SKILL_ITEM_PREFIX.length);
		const effective = normalizeSkillNames(this.getEffective());
		const base = effective.includes(ALL_LOADED_SKILLS_WILDCARD)
			? this.availableSkills.map((s) => s.name)
			: [...effective];
		const idx = base.indexOf(skillName);
		if (idx >= 0) base.splice(idx, 1);
		else base.push(skillName);
		const next = base.length === 0 && !this.inheritLabel ? null : base;
		this.onUpdate(next);
		this.refresh(id);
	}

	private refresh(preserveId: string): void {
		this.summaryText.setText(this.renderSummaryLine());
		this.list.replaceItems(this.buildItems(), preserveId);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/** Role and per-level manager skills submenu: mirrors RoleModelsSubmenu across manager L1..Ln plus worker/reviewer/explorer. */
class RoleSkillsSubmenu extends Container {
	private readonly list: InteractiveSettingsList;

	constructor(
		getConfig: () => StewardConfig,
		availableSkills: readonly AvailableSkillOption[],
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onSelectRoleSkills: (role: Exclude<MemberRole, "manager">, skills: string[] | null) => void,
		onSelectManagerLevelSkills: (level: number, skills: string[] | null) => void,
		onDone: () => void,
	) {
		super();
		const cfg = getConfig();
		const depth = enumeratedDepartmentDepth(cfg);
		const items: SettingItem[] = [];

		for (let level = 1; level <= depth; level += 1) {
			const inherit = level > 1 ? followLeaderLabel(level, lang) : undefined;
			const label = managerLevelLabel(level, depth, lang);
			items.push({
				id: `manager:${level}`,
				label,
				description:
					level === 1
						? pickLang(lang, {
							en: "Enabled Pi skills for L1 department managers (all disabled by default)",
							zh: "一级部门部长启用的 Pi skills（默认全部不启用）",
						})
						: pickLang(lang, {
							en: `Enabled Pi skills for L${level} sub-department managers (inherits L${level - 1} when unset)`,
							zh: `${level} 级子部门部长启用的 Pi skills（未配置时继承 L${level - 1} 部长）`,
						}),
				currentValue: formatSkillTierValue(configuredManagerSkillsForLevel(cfg, level), inherit, lang),
				submenu: (_cur, done) =>
					new SkillMultiSelectSubmenu(
						pickLang(lang, { en: `${label} Skills`, zh: `${label} Skills 配置` }),
						availableSkills,
						() => configuredManagerSkillsForLevel(getConfig(), level),
						() => effectiveManagerSkillsForLevel(getConfig(), level),
						inherit,
						lang,
						theme,
						(nextSkills) => onSelectManagerLevelSkills(level, nextSkills),
						() => {
							const updated = formatSkillTierValue(configuredManagerSkillsForLevel(getConfig(), level), inherit, lang);
							done(updated);
						},
					),
			});
		}

		for (const role of NON_MANAGER_ROLES) {
			const label = pickLang(lang, ROLE_LABELS[role]);
			items.push({
				id: role,
				label,
				description: pickLang(lang, {
					en: `Enabled Pi skills for ${role} role (all disabled by default; Boss unchanged)`,
					zh: `设置 ${role} 启用的 Pi skills（默认全部不启用；前台 Boss 保持不变）`,
				}),
				currentValue: formatSkillTierValue(cfg.roleSkills?.[role], undefined, lang),
				submenu: (_cur, done) =>
					new SkillMultiSelectSubmenu(
						pickLang(lang, { en: `${label} Skills`, zh: `${label} Skills 配置` }),
						availableSkills,
						() => getConfig().roleSkills?.[role],
						() => normalizeSkillNames(getConfig().roleSkills?.[role] ?? []),
						undefined,
						lang,
						theme,
						(nextSkills) => onSelectRoleSkills(role, nextSkills),
						() => {
							const updated = formatSkillTierValue(getConfig().roleSkills?.[role], undefined, lang);
							done(updated);
						},
					),
			});
		}

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Role & Manager-Tier Skills", zh: "角色与分级部长 Skills（managerSkills / roleSkills）" }),
					true,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.list = new InteractiveSettingsList(
			items,
			Math.min(items.length, 10),
			buildSettingsListTheme(theme),
			() => {},
			onDone,
			{
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · Enter configure skills · Esc back",
						zh: "  ↑↓ 移动 · Enter 配置该层级 skills · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/**
 * The `/steward settings` main panel component (Pi native style, with bilingual switching, search, ←/→ value stepping,
 * digits-only Enter input and the multi-level manager model/thinking/skills submenus).
 */
export class StewardSettingsComponent extends Container {
	private readonly bridge: StewardSettingsBridge;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly settingsList: InteractiveSettingsList;
	private readonly headerText: Text;
	private readonly statusText: Text;
	private scope: ConfigScope;
	private readonly scopes: readonly ConfigScope[];
	private lang: StewardLanguage;

	constructor(
		bridge: StewardSettingsBridge,
		theme: SettingsThemeLike | undefined,
		onClose: () => void,
	) {
		super();
		this.bridge = bridge;
		this.theme = theme;
		this.scopes = bridge.getAvailableScopes();
		this.scope = bridge.getInitialScope();
		this.lang = bridge.getConfig().language ?? "en";

		this.addChild(new BorderLine(theme));
		this.headerText = new Text(this.renderHeader(), 0, 0);
		this.addChild(this.headerText);
		this.addChild(new Spacer(1));

		this.settingsList = new InteractiveSettingsList(
			this.buildItems(),
			12,
			buildSettingsListTheme(theme),
			(id, newValue) => this.handleSettingChange(id, newValue),
			onClose,
			{
				enableSearch: true,
				hintText: () =>
					pickLang(this.lang, {
						en: "  Type to search · ←/→ adjust/cycle · Enter edit/submenu · Esc close",
						zh: "  输入搜索 · ←/→ 调数值/切换 · Enter 数字输入/子菜单 · Esc 关闭",
					}),
				emptyLabel: () => (pickLang(this.lang, { en: "  No settings available", zh: "  暂无可配置项" })),
				noMatchLabel: () => (pickLang(this.lang, { en: "  No matching settings", zh: "  未找到匹配配置项" })),
				onAdjust: (id, delta) => this.handleNumericStep(id, delta),
			},
		);
		this.addChild(this.settingsList);

		this.addChild(new Spacer(1));
		this.statusText = new Text(this.renderDefaultStatus(), 0, 0);
		this.addChild(this.statusText);
		this.addChild(new BorderLine(theme));
	}

	private renderHeader(): string {
		const title = paint(this.theme, "accent", pickLang(this.lang, { en: "Steward Settings", zh: "Steward 设置" }), true);
		const prefix = pickLang(this.lang, { en: "Target: ", zh: "写入目标：" });
		const target = paint(this.theme, "muted", `${prefix}${this.bridge.describeScope(this.scope, this.lang)}`);
		return `  ${title}  ·  ${target}`;
	}

	private renderDefaultStatus(): string {
		return paint(
			this.theme,
			"dim",
			pickLang(this.lang, {
				en: "  Changes save & hot-apply immediately (active tasks uninterrupted; synced on next turn)",
				zh: "  所有修改即时保存并热生效（运行中成员不打断，下次派活自动生效）",
			}),
		);
	}

	private setStatus(ok: boolean, text: string): void {
		const icon = ok ? "✓" : "✗";
		const color = ok ? "success" : "error";
		this.statusText.setText(paint(this.theme, color, `  ${icon} ${text}`));
	}

	private applyAndSync(patch: ConfigPatch, preserveId?: string): void {
		const prevLang = this.lang;
		const result = this.bridge.applyPatch(patch, this.scope);
		const nextLang = this.bridge.getConfig().language ?? "en";
		this.lang = nextLang;
		if (nextLang !== prevLang) {
			this.headerText.setText(this.renderHeader());
			this.settingsList.replaceItems(this.buildItems(), preserveId ?? "language");
		} else {
			this.syncAllValues();
		}
		this.setStatus(result.ok, result.message);
	}

	private handleNumericStep(id: string, delta: -1 | 1): boolean {
		const spec = NUMERIC_SPEC_BY_ID.get(id);
		if (!spec) return false;
		const cfg = this.bridge.getConfig();
		if (spec.duration) {
			const currentMs = spec.duration.getMs(cfg);
			const nextMs = stepDurationMs(currentMs, spec.duration, delta);
			if (nextMs === currentMs) return true;
			this.applyAndSync(spec.duration.toPatchMs(nextMs), id);
			return true;
		}
		const current = spec.getDisplayInt(cfg);
		const next = stepNumericValue(spec, current, delta);
		if (next === current) return true;
		this.applyAndSync(spec.toPatch(next), id);
		return true;
	}

	private buildNumericItem(spec: NumericSettingSpec, cfg: StewardConfig): SettingItem {
		return {
			id: spec.id,
			label: pickLang(this.lang, spec.title),
			description: pickLang(this.lang, spec.description),
			currentValue: spec.formatDisplay(cfg, this.lang),
			submenu: (_cur, done) =>
				new NumericInputSubmenu(
					spec,
					this.bridge.getConfig(),
					this.lang,
					this.theme,
					(patch) => {
						this.applyAndSync(patch, spec.id);
						done(spec.formatDisplay(this.bridge.getConfig(), this.lang));
					},
					() => done(),
				),
		};
	}

	private buildItems(): SettingItem[] {
		const cfg = this.bridge.getConfig();
		const lang = this.lang;
		const scopeValues = this.scopes.map((s) => scopeDisplayLabel(s, lang));
		const numeric = (id: string): SettingItem => this.buildNumericItem(NUMERIC_SPEC_BY_ID.get(id)!, cfg);

		return [
			{
				id: "scope",
				label: pickLang(lang, { en: "Config Save Scope", zh: "配置保存层级" }),
				description:
					pickLang(lang, {
						en: "Choose which config.json receives edits (reads always merge Global → Project → Team)",
						zh: "决定本次修改写入哪个 config.json（读取始终按 全局 → 项目 → 团队 三层合并）",
					}),
				currentValue: scopeDisplayLabel(this.scope, lang),
				values: scopeValues,
			},
			{
				id: "language",
				label: pickLang(lang, { en: "Project Language", zh: "项目主体语言" }),
				description:
					pickLang(lang, {
						en: "Switch project primary language (en = English default, zh = Chinese; applies live)",
						zh: "切换项目主体语言（en 默认英文 / zh 中文，设置面板与 CLI 即时切换）",
					}),
				currentValue: languageDisplayLabel(cfg.language),
				values: [languageDisplayLabel("en"), languageDisplayLabel("zh")],
			},
			{
				id: "memberCompaction.bili",
				label: pickLang(lang, { en: "Member Bili Extension", zh: "员工启用 Bili 扩展" }),
				description:
					pickLang(lang, {
						en: "true: load installed billion-context for members; false: Boss only, members use native Pi compaction",
						zh: "true：用户已安装 billion-context 时自动引入；false：仅 Boss 保留，员工改由 Pi 原生压缩接管",
					}),
				currentValue: cfg.memberCompaction.bili ? "true" : "false",
				values: ["true", "false"],
			},
			numeric("memberCompaction.triggerRatio"),
			numeric("memberCompaction.maxTokens"),
			numeric("cloneInlineTokenLimit"),
			{
				id: "bossDelivery",
				label: pickLang(lang, { en: "Boss Receipt Delivery", zh: "Boss 回执投递方式" }),
				description:
					pickLang(lang, {
						en: "auto: queue completions, steer failures/blockers; steer: interrupt immediately; queue: wait for turn end",
						zh: "auto：正常完工排队、失败/阻塞立刻插入；steer：全部立刻插入；queue：全部等本轮结束再给",
					}),
				currentValue: cfg.bossDelivery,
				values: ["auto", "steer", "queue"],
			},
			{
				id: "codemode",
				label: pickLang(lang, { en: "Codemode Sandbox", zh: "全员 Codemode 沙箱" }),
				description:
					pickLang(lang, {
						en: "Enable Pi codemode sandbox script tool for Boss and all members (hot-toggled for Boss)",
						zh: "为前台 Boss 与全体员工开启 Pi codemode 沙箱脚本工具（Boss 当场热开关，员工下次派活同步）",
					}),
				currentValue: cfg.codemode ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "readonlySandbox",
				label: pickLang(lang, { en: "Read-Only bwrap Sandbox", zh: "只读角色 bwrap 沙箱" }),
				description:
					pickLang(lang, {
						en: "Mount repository read-only via Linux bubblewrap for reviewer / read-only tasks when available",
						zh: "Linux + bwrap 可用时对 reviewer 等只读角色的 bash 套内核只读挂载",
					}),
				currentValue: cfg.readonlySandbox ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "roleModels",
				label: pickLang(lang, { en: "Role & Manager Models", zh: "角色与分级部长模型" }),
				description:
					pickLang(lang, {
						en: "Configure per-level Manager models (L1..Ln inherit direct leader) and Worker / Reviewer / Explorer models",
						zh: "按部门层级单独配置各级部长模型（默认继承直属上级）及 worker / reviewer / explorer 默认模型",
					}),
				currentValue: summarizeModelOverrides(cfg, lang),
				submenu: (_cur, done) =>
					new RoleModelsSubmenu(
						() => this.bridge.getConfig(),
						this.bridge.getAvailableModels(),
						this.lang,
						this.theme,
						(role, spec) => this.applyAndSync({ roleModels: { [role]: spec } }),
						(level, spec) =>
							this.applyAndSync({
								managerModels: { [String(level)]: spec },
								...(level === 1 && spec === null ? { roleModels: { manager: null } } : {}),
							}),
						() => done(summarizeModelOverrides(this.bridge.getConfig(), this.lang)),
					),
			},
			{
				id: "roleThinking",
				label: pickLang(lang, { en: "Role & Manager Thinking", zh: "角色与分级部长思考强度" }),
				description:
					pickLang(lang, {
						en: "Configure per-level Manager thinking (L1..Ln inherit direct leader) and Worker / Reviewer / Explorer thinking",
						zh: "按部门层级单独配置各级部长思考强度（默认继承直属上级）及 worker / reviewer / explorer 思考强度",
					}),
				currentValue: summarizeThinkingOverrides(cfg, lang),
				submenu: (_cur, done) =>
					new RoleThinkingSubmenu(
						() => this.bridge.getConfig(),
						this.lang,
						this.theme,
						(role, level) => this.applyAndSync({ roleThinking: { [role]: level } }),
						(level, thinking) =>
							this.applyAndSync({
								managerThinking: { [String(level)]: thinking },
								...(level === 1 && thinking === null ? { roleThinking: { manager: null } } : {}),
							}),
						() => done(summarizeThinkingOverrides(this.bridge.getConfig(), this.lang)),
					),
			},
			{
				id: "roleSkills",
				label: pickLang(lang, { en: "Role & Manager Skills", zh: "角色与分级部长 Skills" }),
				description:
					pickLang(lang, {
						en: "Configure enabled Pi skills per manager tier (L1..Ln inherit superior) and Worker / Reviewer / Explorer (all disabled by default; Boss unchanged)",
						zh: "按部门层级单独配置各级部长与 worker / reviewer / explorer 启用的 Pi skills（默认全部不启用；前台 Boss 保持不变）",
					}),
				currentValue: summarizeSkillOverrides(cfg, lang),
				submenu: (_cur, done) =>
					new RoleSkillsSubmenu(
						() => this.bridge.getConfig(),
						this.bridge.getAvailableSkills?.() ?? [],
						this.lang,
						this.theme,
						(role, skills) => this.applyAndSync({ roleSkills: { [role]: skills } }),
						(level, skills) =>
							this.applyAndSync({
								managerSkills: { [String(level)]: skills },
								...(level === 1 && skills === null ? { roleSkills: { manager: null } } : {}),
							}),
						() => done(summarizeSkillOverrides(this.bridge.getConfig(), this.lang)),
					),
			},
			numeric("maxTeamSize"),
			numeric("maxDepartmentDepth"),
			numeric("hireApprovalMinSize"),
			numeric("growthApprovalThreshold"),
			numeric("directSpanRemindThreshold"),
			numeric("rackSize"),
			numeric("stallTimeoutMs"),
			numeric("taskTimeoutMs"),
			numeric("maxTaskDurationMs"),
			numeric("waitTimeoutMs"),
			numeric("notifyCoalesceMs"),
			{
				id: "view.motion",
				label: pickLang(lang, { en: "View Message Animation", zh: "视图消息飞行动画" }),
				description:
					pickLang(lang, {
						en: "Animated message arrows in /steward view (off shows static arrow for 1s)",
						zh: "/steward view 消息箭头飞行动画（off 时直接出现 1 秒后消失）",
					}),
				currentValue: cfg.view?.motion ?? "on",
				values: ["on", "off"],
			},
			{
				id: "view.ascii",
				label: pickLang(lang, { en: "View Pure ASCII Mode", zh: "视图纯 ASCII 模式" }),
				description:
					pickLang(lang, {
						en: "Force pure ASCII glyphs in /steward view for terminals without Unicode box-drawing fonts",
						zh: "/steward view 强制使用纯 ASCII 符号（兼容字体不全终端）",
					}),
				currentValue: cfg.view?.ascii ? "true" : "false",
				values: ["false", "true"],
			},
			{
				id: "acceptance.defaultReview",
				label: pickLang(lang, { en: "Acceptance Default Review", zh: "默认验收审查策略" }),
				description: pickLang(lang, {
					en: "optional: only run task checks; auto: auto-review except docs/small-edit exempt rules; required: always auto-review worktree deliveries; none: skip review",
					zh: "optional：仅按任务声明执行；auto：自动审查（纯文档/小改按免审规则放行）；required：所有工作树交付均自动审查；none：跳过审查",
				}),
				currentValue: cfg.acceptance.defaultReview,
				values: ["optional", "auto", "required", "none"],
			},
			{
				id: "acceptance.exemptDocsOnly",
				label: pickLang(lang, { en: "Review-Exempt Docs Only", zh: "纯文档改动自动免审" }),
				description: pickLang(lang, {
					en: 'When acceptance review is "auto", skip independent review for pure docs (*.md, docs/**, README*) diffs',
					zh: '验收策略为 auto 时，仅改动文档（*.md / docs/** / README*）自动免审直入可验收队列',
				}),
				currentValue: cfg.acceptance.exemptDocsOnly ? "true" : "false",
				values: ["true", "false"],
			},
			numeric("acceptance.exemptMaxLines"),
			numeric("acceptance.exemptMaxFiles"),
			numeric("acceptance.defaultAutoReworkMaxRounds"),
		];
	}

	private syncAllValues(): void {
		const cfg = this.bridge.getConfig();
		const lang = this.lang;
		this.settingsList.updateValue("scope", scopeDisplayLabel(this.scope, lang));
		this.settingsList.updateValue("language", languageDisplayLabel(cfg.language));
		this.settingsList.updateValue("memberCompaction.bili", cfg.memberCompaction.bili ? "true" : "false");
		this.settingsList.updateValue("acceptance.defaultReview", cfg.acceptance.defaultReview);
		this.settingsList.updateValue("acceptance.exemptDocsOnly", cfg.acceptance.exemptDocsOnly ? "true" : "false");
		this.settingsList.updateValue("bossDelivery", cfg.bossDelivery);
		this.settingsList.updateValue("codemode", cfg.codemode ? "true" : "false");
		this.settingsList.updateValue("readonlySandbox", cfg.readonlySandbox ? "true" : "false");
		this.settingsList.updateValue("roleModels", summarizeModelOverrides(cfg, lang));
		this.settingsList.updateValue("roleThinking", summarizeThinkingOverrides(cfg, lang));
		this.settingsList.updateValue("roleSkills", summarizeSkillOverrides(cfg, lang));
		for (const spec of NUMERIC_SPECS) {
			this.settingsList.updateValue(spec.id, spec.formatDisplay(cfg, lang));
		}
		this.settingsList.updateValue("view.motion", cfg.view?.motion ?? "on");
		this.settingsList.updateValue("view.ascii", cfg.view?.ascii ? "true" : "false");
	}

	private handleSettingChange(id: string, newValue: string): void {
		switch (id) {
			case "scope": {
				const matched = this.scopes.find((s) => scopeDisplayLabel(s, this.lang) === newValue);
				if (matched) {
					this.scope = matched;
					this.headerText.setText(this.renderHeader());
					this.setStatus(
						true,
						pickLang(this.lang, {
							en: `Save scope switched to: ${this.bridge.describeScope(this.scope, this.lang)}`,
							zh: `保存层级切换为：${this.bridge.describeScope(this.scope, this.lang)}`,
						}),
					);
				}
				return;
			}
			case "language":
				this.applyAndSync({ language: parseLanguageDisplay(newValue) }, "language");
				return;
			case "memberCompaction.bili":
				this.applyAndSync({ memberCompaction: { bili: newValue === "true" } });
				return;
			case "acceptance.defaultReview":
				if (isAcceptanceReviewMode(newValue)) {
					this.applyAndSync({ acceptance: { defaultReview: newValue as AcceptanceReviewMode } });
				}
				return;
			case "acceptance.exemptDocsOnly":
				this.applyAndSync({ acceptance: { exemptDocsOnly: newValue === "true" } });
				return;
			case "bossDelivery":
				this.applyAndSync({ bossDelivery: newValue as BossDelivery });
				return;
			case "codemode":
				this.applyAndSync({ codemode: newValue === "true" });
				return;
			case "readonlySandbox":
				this.applyAndSync({ readonlySandbox: newValue === "true" });
				return;
			case "view.motion":
				this.applyAndSync({ view: { motion: newValue === "off" ? "off" : "on" } });
				return;
			case "view.ascii":
				this.applyAndSync({ view: { ascii: newValue === "true" } });
				return;
		}
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

/** Open the interactive settings panel in the current session window; in a non-interactive environment return false so callers fall back to the plain-text summary. */
export async function openStewardSettingsDialog(
	ctx: ExtensionContext,
	bridge: StewardSettingsBridge,
): Promise<boolean> {
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") return false;
	await withDialogGuard(async () => {
		await ctx.ui.custom<void>((tui, theme, _kb, done) => {
			const component = new StewardSettingsComponent(
				{
					...bridge,
					applyPatch: (patch, scope) => {
						const res = bridge.applyPatch(patch, scope);
						tui.requestRender();
						return res;
					},
				},
				theme as unknown as SettingsThemeLike,
				() => done(),
			);
			return component;
		});
	});
	return true;
}

/** Parse a boolean string (accepts true/false/on/off/1/0). */
function parseBoolArg(raw: string): boolean | undefined {
	const v = raw.trim().toLowerCase();
	if (v === "true" || v === "on" || v === "1" || v === "yes") return true;
	if (v === "false" || v === "off" || v === "0" || v === "no") return false;
	return undefined;
}

/** Parse `/steward settings set <key> <value>` into a valid `ConfigPatch`. */
export function parseSettingCliAssignment(
	keyRaw: string,
	valueRaw: string,
	lang: StewardLanguage = "en",
): { ok: true; patch: ConfigPatch; display: string } | { ok: false; message: string } {
	const key = keyRaw.trim();
	const val = valueRaw.trim();
	if (!key || !val) {
		return {
			ok: false,
			message:
				pickLang(lang, {
					en: "Usage: /steward settings set <key> <value> [--global|--project|--team]",
					zh: "用法：/steward settings set <key> <value> [--global|--project|--team]",
				}),
		};
	}

	switch (key) {
		case "language":
		case "lang": {
			const lower = val.toLowerCase();
			if (lower === "en" || lower === "english") {
				return { ok: true, patch: { language: "en" }, display: "language = en" };
			}
			if (lower === "zh" || lower === "zh-cn" || lower === "cn" || lower === "chinese" || lower === "中文") {
				return { ok: true, patch: { language: "zh" }, display: "language = zh" };
			}
			return {
				ok: false,
				message: pickLang(lang, { en: "language must be en | zh", zh: "language 仅支持 en | zh" }),
			};
		}
		case "bossDelivery": {
			if (val !== "auto" && val !== "steer" && val !== "queue") {
				return {
					ok: false,
					message: pickLang(lang, { en: "bossDelivery must be auto | steer | queue", zh: "bossDelivery 仅支持 auto | steer | queue" }),
				};
			}
			return { ok: true, patch: { bossDelivery: val }, display: `bossDelivery = ${val}` };
		}
		case "codemode":
		case "readonlySandbox": {
			const b = parseBoolArg(val);
			if (b === undefined) {
				return { ok: false, message: pickLang(lang, { en: `${key} must be true | false`, zh: `${key} 仅支持 true | false` }) };
			}
			return { ok: true, patch: { [key]: b }, display: `${key} = ${b}` };
		}
		case "memberCompaction.bili":
		case "bili": {
			const b = parseBoolArg(val);
			if (b === undefined) {
				return {
					ok: false,
					message: pickLang(lang, { en: "memberCompaction.bili must be true | false", zh: "memberCompaction.bili 仅支持 true | false" }),
				};
			}
			return { ok: true, patch: { memberCompaction: { bili: b } }, display: `memberCompaction.bili = ${b}` };
		}
		case "memberCompaction.triggerRatio":
		case "triggerRatio": {
			const lower = val.toLowerCase();
			let num: number;
			if (lower === "off" || lower === "none" || lower === "0") {
				num = 0;
			} else if (lower.endsWith("%")) {
				num = Number(lower.slice(0, -1)) / 100;
			} else {
				num = Number(lower);
			}
			if (!Number.isFinite(num) || (num !== 0 && (num < 0.1 || num > 0.99))) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: "memberCompaction.triggerRatio must be 0 (off) or 0.1–0.99 (e.g. 70%)",
							zh: "memberCompaction.triggerRatio 必须为 0（关闭）或 0.1～0.99（也可写如 70%）",
						}),
				};
			}
			return {
				ok: true,
				patch: { memberCompaction: { triggerRatio: num } },
				display: `memberCompaction.triggerRatio = ${formatRatio(num, lang)}`,
			};
		}
		case "memberCompaction.maxTokens":
		case "maxTokens": {
			const lower = val.toLowerCase();
			if (lower === "0" || lower === "off" || lower === "none" || lower === "null" || lower === "clear") {
				return {
					ok: true,
					patch: { memberCompaction: { maxTokens: null } },
					display: `memberCompaction.maxTokens = ${unlimitedLabel(lang)}`,
				};
			}
			const parsed = parseTokenLabel(val);
			if (parsed < 10_000) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: "memberCompaction.maxTokens must be >= 10000 (supports e.g. 140k), or 0/clear to unset",
							zh: "memberCompaction.maxTokens 必须 ≥ 10000（支持 140k 写法），或传 0/clear 清除",
						}),
				};
			}
			return {
				ok: true,
				patch: { memberCompaction: { maxTokens: parsed } },
				display: `memberCompaction.maxTokens = ${formatTokenCount(parsed, unlimitedLabel(lang))}`,
			};
		}
		case "acceptance.defaultReview": {
			const mode = val.toLowerCase();
			if (!isAcceptanceReviewMode(mode)) {
				return {
					ok: false,
					message: pickLang(lang, {
						en: "acceptance.defaultReview must be optional | auto | required | none",
						zh: "acceptance.defaultReview 仅支持 optional | auto | required | none",
					}),
				};
			}
			return { ok: true, patch: { acceptance: { defaultReview: mode } }, display: `acceptance.defaultReview = ${mode}` };
		}
		case "acceptance.exemptDocsOnly": {
			const b = parseBoolArg(val);
			if (b === undefined) {
				return {
					ok: false,
					message: pickLang(lang, {
						en: "acceptance.exemptDocsOnly must be true | false",
						zh: "acceptance.exemptDocsOnly 仅支持 true | false",
					}),
				};
			}
			return { ok: true, patch: { acceptance: { exemptDocsOnly: b } }, display: `acceptance.exemptDocsOnly = ${b}` };
		}
		case "acceptance.exemptMaxLines":
		case "acceptance.exemptMaxFiles": {
			const num = Number(val);
			if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
				return {
					ok: false,
					message: pickLang(lang, {
						en: `${key} must be an integer >= 0 (0 = Off)`,
						zh: `${key} 必须为 ≥ 0 的整数（0 表示关闭）`,
					}),
				};
			}
			const field = key === "acceptance.exemptMaxLines" ? "exemptMaxLines" : "exemptMaxFiles";
			return {
				ok: true,
				patch: { acceptance: { [field]: num } },
				display: `${key} = ${num === 0 ? offLabel(lang) : num}`,
			};
		}
		case "acceptance.defaultAutoReworkMaxRounds": {
			const low = val.toLowerCase();
			if (low === "off" || low === "false" || low === "0") {
				return {
					ok: true,
					patch: { acceptance: { defaultAutoReworkMaxRounds: 0 } },
					display: `acceptance.defaultAutoReworkMaxRounds = ${offLabel(lang)}`,
				};
			}
			const num = Number(val);
			if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0 || num > 5) {
				return {
					ok: false,
					message: pickLang(lang, {
						en: "acceptance.defaultAutoReworkMaxRounds must be an integer 0..5 (0 = Off)",
						zh: "acceptance.defaultAutoReworkMaxRounds 必须为 0..5 的整数（0 表示关闭）",
					}),
				};
			}
			return {
				ok: true,
				patch: { acceptance: { defaultAutoReworkMaxRounds: num } },
				display: `acceptance.defaultAutoReworkMaxRounds = ${num}`,
			};
		}
		case "acceptance.exemptGlobs": {
			const low = val.toLowerCase();
			if (low === "clear" || low === "none" || low === "off") {
				return {
					ok: true,
					patch: { acceptance: { exemptGlobs: null } },
					display: `acceptance.exemptGlobs = ${offLabel(lang)}`,
				};
			}
			const globs = val.split(",").map((s) => s.trim()).filter(Boolean);
			if (globs.length === 0) {
				return {
					ok: false,
					message: pickLang(lang, {
						en: "acceptance.exemptGlobs requires comma-separated globs (e.g. docs/**,*.md) or clear",
						zh: "acceptance.exemptGlobs 需传逗号分隔的 glob（如 docs/**,*.md）或 clear",
					}),
				};
			}
			return {
				ok: true,
				patch: { acceptance: { exemptGlobs: globs } },
				display: `acceptance.exemptGlobs = ${globs.join(", ")}`,
			};
		}
		case "cloneInlineTokenLimit": {
			const parsed = parseTokenLabel(val);
			if (parsed < 1_000) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: "cloneInlineTokenLimit must be >= 1000 (supports e.g. 50k)",
							zh: "cloneInlineTokenLimit 必须 ≥ 1000（支持 50k 写法）",
						}),
				};
			}
			return {
				ok: true,
				patch: { cloneInlineTokenLimit: parsed },
				display: `cloneInlineTokenLimit = ${formatTokenCount(parsed, "50k")}`,
			};
		}
		case "rackSize":
		case "maxTeamSize":
		case "maxDepartmentDepth":
		case "hireApprovalMinSize": {
			const num = Number(val);
			if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
				return {
					ok: false,
					message: pickLang(lang, { en: `${key} must be an integer >= 1`, zh: `${key} 必须为 ≥ 1 的整数` }),
				};
			}
			return { ok: true, patch: { [key]: num }, display: `${key} = ${num}` };
		}
		case "directSpanRemindThreshold": {
			const lower = val.toLowerCase();
			if (lower === "off" || lower === "false" || lower === "none" || lower === "0") {
				return {
					ok: true,
					patch: { directSpanRemindThreshold: 0 },
					display: `directSpanRemindThreshold = ${offLabel(lang)}`,
				};
			}
			const num = Number(val);
			if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: "directSpanRemindThreshold must be an integer >= 0 (0 or off disables reminders)",
							zh: "directSpanRemindThreshold 必须为 ≥ 0 的整数（0 或 off 表示关闭提醒）",
						}),
				};
			}
			return {
				ok: true,
				patch: { directSpanRemindThreshold: num },
				display: `directSpanRemindThreshold = ${num}`,
			};
		}
		case "growthApprovalThreshold": {
			const lower = val.toLowerCase();
			const num = lower.endsWith("%") ? Number(lower.slice(0, -1)) / 100 : Number(lower);
			if (!Number.isFinite(num) || num < 0 || num > 1) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: "growthApprovalThreshold must be a number or percentage between 0 and 1 (e.g. 0.3 / 30%, max 100%)",
							zh: "growthApprovalThreshold 必须为 0～1 之间的数字或百分比（如 0.3 / 30%，上限 100%）",
						}),
				};
			}
			return {
				ok: true,
				patch: { growthApprovalThreshold: num },
				display: `growthApprovalThreshold = ${formatGrowthRatio(num, lang)}`,
			};
		}
		case "stallTimeoutMs": {
			const ms = parseDurationLabel(val);
			if (!Number.isFinite(ms) || ms < 1) {
				return {
					ok: false,
					message:
						pickLang(lang, { en: "stallTimeoutMs must be >= 1 (e.g. 120s / 2m)", zh: "stallTimeoutMs 必须 ≥ 1（支持 120s / 2m 写法）" }),
				};
			}
			return { ok: true, patch: { stallTimeoutMs: ms }, display: `stallTimeoutMs = ${formatDurationMs(ms, "120s")}` };
		}
		case "taskTimeoutMs":
		case "maxTaskDurationMs": {
			const ms = parseDurationLabel(val);
			if (!Number.isFinite(ms) || ms < 0) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: `${key} must be >= 0 (supports e.g. 15m / 900s / 0)`,
							zh: `${key} 必须 ≥ 0（支持 15m / 900s / 0 写法）`,
						}),
				};
			}
			return { ok: true, patch: { [key]: ms }, display: `${key} = ${formatDurationMs(ms, "0")}` };
		}
		case "waitTimeoutMs": {
			const ms = parseDurationLabel(val);
			if (!Number.isFinite(ms) || ms < 1_000 || ms > 2_147_483_647) {
				return {
					ok: false,
					message:
						pickLang(lang, {
							en: "waitTimeoutMs must be >= 1s (supports e.g. 30m / 1h / 90s)",
							zh: "waitTimeoutMs 必须 ≥ 1s（支持 30m / 1h / 90s 写法）",
						}),
				};
			}
			return { ok: true, patch: { waitTimeoutMs: ms }, display: `waitTimeoutMs = ${formatDurationMs(ms, "60m")}` };
		}
		case "notifyCoalesceMs": {
			const low = val.toLowerCase();
			if (low === "off" || low === "false" || low === "0") {
				return {
					ok: true,
					patch: { notifyCoalesceMs: 0 },
					display: `notifyCoalesceMs = ${offLabel(lang)}`,
				};
			}
			const ms = parseDurationLabel(val);
			if (!Number.isFinite(ms) || ms < 500 || ms > 10_000) {
				return {
					ok: false,
					message: pickLang(lang, {
						en: "notifyCoalesceMs must be 0 (off) or 500ms..10s (supports e.g. 2s / 3000ms / 5s / off)",
						zh: "notifyCoalesceMs 必须为 0（关闭）或 500ms..10s（支持 2s / 3000ms / 5s / off）",
					}),
				};
			}
			return {
				ok: true,
				patch: { notifyCoalesceMs: ms },
				display: `notifyCoalesceMs = ${formatDurationMs(ms, "3s")}`,
			};
		}
		case "view.motion": {
			if (val !== "on" && val !== "off") {
				return { ok: false, message: pickLang(lang, { en: "view.motion must be on | off", zh: "view.motion 仅支持 on | off" }) };
			}
			return { ok: true, patch: { view: { motion: val } }, display: `view.motion = ${val}` };
		}
		case "view.ascii": {
			const b = parseBoolArg(val);
			if (b === undefined) {
				return { ok: false, message: pickLang(lang, { en: "view.ascii must be true | false", zh: "view.ascii 仅支持 true | false" }) };
			}
			return { ok: true, patch: { view: { ascii: b } }, display: `view.ascii = ${b}` };
		}
		default: {
			if (key.startsWith("managerModels.")) {
				const levelStr = key.slice("managerModels.".length);
				if (!LEVEL_KEY_RE.test(levelStr)) {
					return {
						ok: false,
						message:
							pickLang(lang, {
								en: `Invalid manager level "${levelStr}" (must be a positive integer like managerModels.1 / managerModels.2)`,
								zh: `非法部长层级「${levelStr}」，须为正整数（如 managerModels.1 / managerModels.2）`,
							}),
					};
				}
				const level = Number(levelStr);
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "none" || lower === "null" || lower === "boss" || lower === "inherit") {
					return {
						ok: true,
						patch: {
							managerModels: { [levelStr]: null },
							...(level === 1 ? { roleModels: { manager: null } } : {}),
						},
						display: `managerModels.${levelStr} = ${followLeaderLabel(level, lang)}`,
					};
				}
				return {
					ok: true,
					patch: { managerModels: { [levelStr]: val } },
					display: `managerModels.${levelStr} = ${val}`,
				};
			}
			if (key.startsWith("managerThinking.")) {
				const levelStr = key.slice("managerThinking.".length);
				if (!LEVEL_KEY_RE.test(levelStr)) {
					return {
						ok: false,
						message:
							pickLang(lang, {
								en: `Invalid manager level "${levelStr}" (must be a positive integer like managerThinking.1 / managerThinking.2)`,
								zh: `非法部长层级「${levelStr}」，须为正整数（如 managerThinking.1 / managerThinking.2）`,
							}),
					};
				}
				const level = Number(levelStr);
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "none" || lower === "null" || lower === "boss" || lower === "inherit") {
					return {
						ok: true,
						patch: {
							managerThinking: { [levelStr]: null },
							...(level === 1 ? { roleThinking: { manager: null } } : {}),
						},
						display: `managerThinking.${levelStr} = ${followLeaderLabel(level, lang)}`,
					};
				}
				if (!isThinkingLevel(lower)) {
					return {
						ok: false,
						message:
							pickLang(lang, {
								en: `Invalid thinking level "${val}". Supported: ${THINKING_LEVELS.join(" / ")} or clear`,
								zh: `非法思考强度「${val}」，仅支持 ${THINKING_LEVELS.join(" / ")} 或 clear`,
							}),
					};
				}
				return {
					ok: true,
					patch: { managerThinking: { [levelStr]: lower } },
					display: `managerThinking.${levelStr} = ${lower}`,
				};
			}
			if (key.startsWith("roleModels.")) {
				const role = key.slice("roleModels.".length) as MemberRole;
				if (!ROLES.includes(role)) {
					return {
						ok: false,
						message:
							pickLang(lang, {
								en: `Unknown role "${role}". Supported: ${ROLES.join(" / ")}`,
								zh: `未知角色「${role}」，仅支持 ${ROLES.join(" / ")}`,
							}),
					};
				}
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "none" || lower === "null" || lower === "boss" || lower === "inherit") {
					return {
						ok: true,
						patch: {
							roleModels: { [role]: null },
							...(role === "manager" ? { managerModels: { "1": null } } : {}),
						},
						display: `roleModels.${role} = ${followBossLabel(lang)}`,
					};
				}
				return { ok: true, patch: { roleModels: { [role]: val } }, display: `roleModels.${role} = ${val}` };
			}
			if (key.startsWith("roleThinking.")) {
				const role = key.slice("roleThinking.".length) as MemberRole;
				if (!ROLES.includes(role)) {
					return {
						ok: false,
						message:
							pickLang(lang, {
								en: `Unknown role "${role}". Supported: ${ROLES.join(" / ")}`,
								zh: `未知角色「${role}」，仅支持 ${ROLES.join(" / ")}`,
							}),
					};
				}
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "none" || lower === "null" || lower === "boss" || lower === "inherit") {
					return {
						ok: true,
						patch: {
							roleThinking: { [role]: null },
							...(role === "manager" ? { managerThinking: { "1": null } } : {}),
						},
						display: `roleThinking.${role} = ${followBossLabel(lang)}`,
					};
				}
				if (!isThinkingLevel(lower)) {
					return {
						ok: false,
						message:
							pickLang(lang, {
								en: `Invalid thinking level "${val}". Supported: ${THINKING_LEVELS.join(" / ")} or clear`,
								zh: `非法思考强度「${val}」，仅支持 ${THINKING_LEVELS.join(" / ")} 或 clear`,
							}),
					};
				}
				return { ok: true, patch: { roleThinking: { [role]: lower } }, display: `roleThinking.${role} = ${lower}` };
			}
			if (key.startsWith("managerSkills.")) {
				const levelStr = key.slice("managerSkills.".length);
				if (!LEVEL_KEY_RE.test(levelStr)) {
					return {
						ok: false,
						message: pickLang(lang, {
							en: `Invalid manager level "${levelStr}" (must be a positive integer like managerSkills.1 / managerSkills.2)`,
							zh: `非法部长层级「${levelStr}」，须为正整数（如 managerSkills.1 / managerSkills.2）`,
						}),
					};
				}
				const level = Number(levelStr);
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "inherit" || lower === "null") {
					return {
						ok: true,
						patch: {
							managerSkills: { [levelStr]: null },
							...(level === 1 ? { roleSkills: { manager: null } } : {}),
						},
						display: `managerSkills.${levelStr} = ${level > 1 ? followLeaderLabel(level, lang) : allDisabledSkillsLabel(lang)}`,
					};
				}
				if (lower === "none" || lower === "off" || lower === "disable" || lower === "disabled" || lower === "[]") {
					return {
						ok: true,
						patch:
							level === 1
								? { managerSkills: { "1": null }, roleSkills: { manager: null } }
								: { managerSkills: { [levelStr]: [] } },
						display: `managerSkills.${levelStr} = ${allDisabledSkillsLabel(lang)}`,
					};
				}
				if (lower === "all" || val === ALL_LOADED_SKILLS_WILDCARD) {
					return {
						ok: true,
						patch: { managerSkills: { [levelStr]: [ALL_LOADED_SKILLS_WILDCARD] } },
						display: `managerSkills.${levelStr} = ${allLoadedSkillsLabel(lang)}`,
					};
				}
				const skills = normalizeSkillNames(val.split(","));
				if (skills.length === 0) {
					return {
						ok: false,
						message: pickLang(lang, {
							en: "managerSkills requires comma-separated skill names, none/off, all/*, or clear/inherit",
							zh: "managerSkills 请传入逗号分隔的 skill 名称、none/off（全部不启用）、all/*（全部启用）或 clear/inherit（继承）",
						}),
					};
				}
				return {
					ok: true,
					patch: { managerSkills: { [levelStr]: skills } },
					display: `managerSkills.${levelStr} = ${formatSkillListCompact(skills, lang)}`,
				};
			}
			if (key.startsWith("roleSkills.")) {
				const role = key.slice("roleSkills.".length) as MemberRole;
				if (!ROLES.includes(role)) {
					return {
						ok: false,
						message: pickLang(lang, {
							en: `Unknown role "${role}". Supported: ${ROLES.join(" / ")}`,
							zh: `未知角色「${role}」，仅支持 ${ROLES.join(" / ")}`,
						}),
					};
				}
				const lower = val.toLowerCase();
				if (
					lower === "clear" ||
					lower === "inherit" ||
					lower === "null" ||
					lower === "none" ||
					lower === "off" ||
					lower === "disable" ||
					lower === "disabled" ||
					lower === "[]"
				) {
					return {
						ok: true,
						patch: {
							roleSkills: { [role]: null },
							...(role === "manager" ? { managerSkills: { "1": null } } : {}),
						},
						display: `roleSkills.${role} = ${allDisabledSkillsLabel(lang)}`,
					};
				}
				if (lower === "all" || val === ALL_LOADED_SKILLS_WILDCARD) {
					return {
						ok: true,
						patch: { roleSkills: { [role]: [ALL_LOADED_SKILLS_WILDCARD] } },
						display: `roleSkills.${role} = ${allLoadedSkillsLabel(lang)}`,
					};
				}
				const skills = normalizeSkillNames(val.split(","));
				if (skills.length === 0) {
					return {
						ok: false,
						message: pickLang(lang, {
							en: "roleSkills requires comma-separated skill names, none/off, all/*, or clear",
							zh: "roleSkills 请传入逗号分隔的 skill 名称、none/off（全部不启用）、all/*（全部启用）或 clear",
						}),
					};
				}
				return {
					ok: true,
					patch: { roleSkills: { [role]: skills } },
					display: `roleSkills.${role} = ${formatSkillListCompact(skills, lang)}`,
				};
			}
			const supportedList =
				"language / memberCompaction.bili / memberCompaction.triggerRatio / memberCompaction.maxTokens / acceptance.defaultReview / acceptance.exemptDocsOnly / acceptance.exemptMaxLines / acceptance.exemptMaxFiles / acceptance.defaultAutoReworkMaxRounds / acceptance.exemptGlobs / cloneInlineTokenLimit / bossDelivery / codemode / readonlySandbox / roleModels.<role> / managerModels.<level> / roleThinking.<role> / managerThinking.<level> / roleSkills.<role> / managerSkills.<level> / maxTeamSize / maxDepartmentDepth / hireApprovalMinSize / growthApprovalThreshold / directSpanRemindThreshold / rackSize / stallTimeoutMs / taskTimeoutMs / maxTaskDurationMs / waitTimeoutMs / notifyCoalesceMs / view.motion / view.ascii";
			return {
				ok: false,
				message:
					pickLang(lang, {
						en: `Unknown setting "${key}". Supported: ${supportedList}`,
						zh: `未知配置项「${key}」。支持：${supportedList}`,
					}),
			};
		}
	}
}

/** Format the effective config summary (for non-interactive output or `/steward settings --plain`, rendered in `cfg.language`). */
export function formatSettingsSummary(cfg: StewardConfig, configPath: string): string {
	const lang = cfg.language ?? "en";
	const header =
		pickLang(lang, {
			en: `Steward Active Settings (default write target: ${configPath})`,
			zh: `Steward 当前生效配置（默认写入：${configPath}）`,
		});
	const footer =
		pickLang(lang, {
			en: "Quick set: /steward settings set <key> <value> [--global|--project|--team]",
			zh: "快捷修改：/steward settings set <key> <value> [--global|--project|--team]",
		});
	return [
		header,
		`  language                        ${languageDisplayLabel(lang)}`,
		`  memberCompaction.bili           ${cfg.memberCompaction.bili}`,
		`  memberCompaction.triggerRatio   ${formatRatio(cfg.memberCompaction.triggerRatio, lang)}`,
		`  memberCompaction.maxTokens      ${formatTokenCount(cfg.memberCompaction.maxTokens, unlimitedLabel(lang))}`,
		`  acceptance.defaultReview        ${cfg.acceptance.defaultReview}`,
		`  acceptance.exemptDocsOnly       ${cfg.acceptance.exemptDocsOnly}`,
		`  acceptance.exemptMaxLines       ${cfg.acceptance.exemptMaxLines <= 0 ? offLabel(lang) : cfg.acceptance.exemptMaxLines}`,
		`  acceptance.exemptMaxFiles       ${cfg.acceptance.exemptMaxFiles <= 0 ? offLabel(lang) : cfg.acceptance.exemptMaxFiles}`,
		`  acceptance.defaultAutoRework    ${(cfg.acceptance.defaultAutoReworkMaxRounds ?? 2) <= 0 ? offLabel(lang) : cfg.acceptance.defaultAutoReworkMaxRounds ?? 2}`,
		...(cfg.acceptance.exemptGlobs?.length ? [`  acceptance.exemptGlobs          ${cfg.acceptance.exemptGlobs.join(", ")}`] : []),
		`  cloneInlineTokenLimit           ${formatTokenCount(cfg.cloneInlineTokenLimit, "50k")}`,
		`  bossDelivery                    ${cfg.bossDelivery}`,
		`  codemode                        ${cfg.codemode}`,
		`  readonlySandbox                 ${cfg.readonlySandbox}`,
		`  roleModels / managerModels      ${summarizeModelOverrides(cfg, lang)}`,
		`  roleThinking / managerThinking  ${summarizeThinkingOverrides(cfg, lang)}`,
		`  roleSkills / managerSkills      ${summarizeSkillOverrides(cfg, lang)}`,
		`  maxTeamSize                     ${cfg.maxTeamSize}`,
		`  maxDepartmentDepth              ${cfg.maxDepartmentDepth}`,
		`  hireApprovalMinSize             ${cfg.hireApprovalMinSize}`,
		`  growthApprovalThreshold         ${formatGrowthRatio(cfg.growthApprovalThreshold, lang)}`,
		`  directSpanRemindThreshold       ${cfg.directSpanRemindThreshold <= 0 ? offLabel(lang) : cfg.directSpanRemindThreshold}`,
		`  rackSize                        ${cfg.rackSize}`,
		`  stallTimeoutMs                  ${formatDurationMs(cfg.stallTimeoutMs, "120s")}`,
		`  taskTimeoutMs                   ${formatDurationMs(cfg.taskTimeoutMs, offLabel(lang))}`,
		`  maxTaskDurationMs               ${formatDurationMs(cfg.maxTaskDurationMs, unlimitedLabel(lang))}`,
		`  waitTimeoutMs                   ${formatDurationMs(cfg.waitTimeoutMs, "60m")}`,
		`  notifyCoalesceMs                ${cfg.notifyCoalesceMs <= 0 ? offLabel(lang) : formatDurationMs(cfg.notifyCoalesceMs, "3s")}`,
		`  view.motion                     ${cfg.view?.motion ?? "on"}`,
		`  view.ascii                      ${cfg.view?.ascii ? "true" : "false"}`,
		footer,
	].join("\n");
}
