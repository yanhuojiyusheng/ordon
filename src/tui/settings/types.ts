import type { ConfigPatch, ConfigScope } from "../../project/config.js";
import type { StewardLanguage } from "../../i18n/index.js";
import type { MemberRole, StewardConfig } from "../../team/types.js";

export const ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "explorer"];
export const NON_MANAGER_ROLES: readonly Exclude<MemberRole, "manager">[] = ["worker", "reviewer", "explorer"];
export const CLEAR_VALUE = "__clear__";
export const LEVEL_KEY_RE = /^[1-9]\d*$/;

/** The panel enumerates at most 6 manager levels synchronously; larger configured depths stay valid via config/CLI. */
export const PANEL_MAX_ENUMERATED_DEPTH = 6;

/** Bound only the synchronous per-level settings walks, leaving the configured value itself untouched. */
export function enumeratedDepartmentDepth(cfg: StewardConfig): number {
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
