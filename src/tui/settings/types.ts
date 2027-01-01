import type { ConfigPatch, ConfigScope } from "../../project/config.js";
import type { OrdonLanguage } from "../../i18n/index.js";
import type { MemberRole, OrdonConfig } from "../../team/types.js";

export const ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "explorer"];
export const NON_MANAGER_ROLES: readonly Exclude<MemberRole, "manager">[] = ["worker", "reviewer", "explorer"];
export const CLEAR_VALUE = "__clear__";
export const LEVEL_KEY_RE = /^[1-9]\d*$/;

/** The panel enumerates at most 6 manager levels synchronously; larger configured depths stay valid via config/CLI. */
export const PANEL_MAX_ENUMERATED_DEPTH = 6;

/** Bound only the synchronous per-level settings walks, leaving the configured value itself untouched. */
export function enumeratedDepartmentDepth(cfg: OrdonConfig): number {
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

export interface AvailableExtensionOption {
	name: string;
	source?: string;
	kind?: "provider" | "bili" | "extension";
}

export interface SettingsApplyResult {
	ok: boolean;
	message: string;
	config?: OrdonConfig;
}

export interface OrdonSettingsBridge {
	getConfig(scope?: ConfigScope): OrdonConfig;
	getAvailableScopes(): readonly ConfigScope[];
	getInitialScope(): ConfigScope;
	describeScope(scope: ConfigScope, lang?: OrdonLanguage): string;
	/** Human-readable note listing keys in the selected layer shadowed by a higher-priority layer (empty when none). */
	describeOverrides?(scope: ConfigScope, lang?: OrdonLanguage): string;
	getAvailableModels(): readonly AvailableModelOption[];
	getAvailableSkills?(): readonly AvailableSkillOption[];
	getAvailableExtensions?(): readonly AvailableExtensionOption[];
	applyPatch(patch: ConfigPatch, scope: ConfigScope): SettingsApplyResult;
}
