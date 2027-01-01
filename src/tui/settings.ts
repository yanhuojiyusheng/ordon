/**
 * `/ordon settings` (alias `setting`) interactive config panel plus CLI read/write helpers.
 *
 * Thin backward-compatible facade re-exporting modular submodules under `./settings/`.
 */

export { formatSettingsSummary, parseSettingCliAssignment } from "./settings/cli.js";
export {
	followBossLabel,
	followLeaderLabel,
	languageDisplayLabel,
	ROLE_LABELS,
	scopeShortLabel,
} from "./settings/format.js";
export { openOrdonSettingsDialog, OrdonSettingsComponent } from "./settings/panel.js";
export type {
	AvailableExtensionOption,
	AvailableModelOption,
	AvailableSkillOption,
	SettingsApplyResult,
	SettingsThemeLike,
	OrdonSettingsBridge,
} from "./settings/types.js";
