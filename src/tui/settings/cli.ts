import { pickLang, type OrdonLanguage } from "../../i18n/index.js";
import type { ConfigPatch } from "../../project/config.js";
import { ALL_LOADED_SKILLS_WILDCARD, normalizeSkillNames, THINKING_LEVELS } from "../../rack/model-spec.js";
import { normalizeMemberExtensionAllowlist } from "../../rack/member-extensions.js";
import { isThinkingLevel, type MemberRole, type OrdonConfig } from "../../team/types.js";
import {
	allDisabledSkillsLabel,
	allLoadedSkillsLabel,
	followBossLabel,
	followLeaderLabel,
	formatDurationMs,
	formatMemberExtensionsValue,
	formatRatio,
	formatSkillListCompact,
	formatTokenCount,
	languageDisplayLabel,
	offLabel,
	parseDurationLabel,
	parseTokenLabel,
	summarizeModelOverrides,
	summarizeSkillOverrides,
	summarizeThinkingOverrides,
	unlimitedLabel,
} from "./format.js";
import { LEVEL_KEY_RE, ROLES } from "./types.js";

/** Parse a boolean string (accepts true/false/on/off/1/0). */
function parseBoolArg(raw: string): boolean | undefined {
	const v = raw.trim().toLowerCase();
	if (v === "true" || v === "on" || v === "1" || v === "yes") return true;
	if (v === "false" || v === "off" || v === "0" || v === "no") return false;
	return undefined;
}

/** Parse `/ordon settings set <key> <value>` into a valid `ConfigPatch`. */
export function parseSettingCliAssignment(
	keyRaw: string,
	valueRaw: string,
	lang: OrdonLanguage = "en",
): { ok: true; patch: ConfigPatch; display: string } | { ok: false; message: string } {
	const key = keyRaw.trim();
	const val = valueRaw.trim();
	if (!key || !val) {
		return {
			ok: false,
			message:
				pickLang(lang, {
					en: "Usage: /ordon settings set <key> <value> [--global|--project|--team]",
					zh: "用法：/ordon settings set <key> <value> [--global|--project|--team]",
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
		case "readonlySandbox":
		case "deptAutoCheckpoint": {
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
			const invalid = () => ({
				ok: false as const,
				message: pickLang(lang, {
					en: "memberCompaction.triggerRatio must be 0 (off) or 0.1–0.99 (e.g. 70%)",
					zh: "memberCompaction.triggerRatio 必须为 0（关闭）或 0.1～0.99（也可写如 70%）",
				}),
			});
			let num: number;
			if (lower === "off" || lower === "none" || lower === "0") {
				num = 0;
			} else if (lower.endsWith("%")) {
				const percent = lower.slice(0, -1).trim();
				if (!/^\d+(\.\d+)?$/.test(percent)) return invalid();
				num = Number(percent) / 100;
			} else {
				num = Number(lower);
			}
			if (!Number.isFinite(num) || (num !== 0 && (num < 0.1 || num > 0.99))) return invalid();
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
		case "maxDepartmentDepth": {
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
		case "maxTaskDurationMs":
		case "lowConcurrencyAlertMs":
		case "memberLongTaskAlertMs": {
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
			if (key === "memberExtensions") {
				const lower = val.toLowerCase();
				if (
					lower === "clear" ||
					lower === "default" ||
					lower === "auto" ||
					lower === "null" ||
					lower === "none" ||
					lower === "off" ||
					lower === "[]"
				) {
					return {
						ok: true,
						patch: { memberExtensions: null },
						display: `memberExtensions = ${formatMemberExtensionsValue(undefined, lang)}`,
					};
				}
				if (lower === "all" || val === "*") {
					return {
						ok: true,
						patch: { memberExtensions: ["*"] },
						display: `memberExtensions = ${formatMemberExtensionsValue(["*"], lang)}`,
					};
				}
				const exts = normalizeMemberExtensionAllowlist(val.split(","));
				if (exts.length === 0) {
					return {
						ok: false,
						message: pickLang(lang, {
							en: "memberExtensions requires comma-separated extension names, default/clear, or all/*",
							zh: "memberExtensions 请传入逗号分隔的扩展名、default/clear（恢复默认自动）或 all/*",
						}),
					};
				}
				return {
					ok: true,
					patch: { memberExtensions: exts },
					display: `memberExtensions = ${formatMemberExtensionsValue(exts, lang)}`,
				};
			}
			const supportedList =
				"language / memberCompaction.bili / memberCompaction.triggerRatio / memberCompaction.maxTokens / memberExtensions / cloneInlineTokenLimit / bossDelivery / codemode / readonlySandbox / deptAutoCheckpoint / roleModels.<role> / managerModels.<level> / roleThinking.<role> / managerThinking.<level> / roleSkills.<role> / managerSkills.<level> / maxTeamSize / maxDepartmentDepth / directSpanRemindThreshold / rackSize / stallTimeoutMs / taskTimeoutMs / maxTaskDurationMs / lowConcurrencyAlertMs / memberLongTaskAlertMs / waitTimeoutMs / notifyCoalesceMs / view.motion / view.ascii";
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

/** Format the effective config summary (for non-interactive output or `/ordon settings --plain`, rendered in `cfg.language`). */
export function formatSettingsSummary(cfg: OrdonConfig, configPath: string): string {
	const lang = cfg.language ?? "en";
	const header =
		pickLang(lang, {
			en: `Ordon Active Settings (default write target: ${configPath})`,
			zh: `Ordon 当前生效配置（默认写入：${configPath}）`,
		});
	const footer =
		pickLang(lang, {
			en: "Quick set: /ordon settings set <key> <value> [--global|--project|--team]",
			zh: "快捷修改：/ordon settings set <key> <value> [--global|--project|--team]",
		});
	return [
		header,
		`  language                        ${languageDisplayLabel(lang)}`,
		`  memberCompaction.bili           ${cfg.memberCompaction.bili}`,
		`  memberCompaction.triggerRatio   ${formatRatio(cfg.memberCompaction.triggerRatio, lang)}`,
		`  memberCompaction.maxTokens      ${formatTokenCount(cfg.memberCompaction.maxTokens, unlimitedLabel(lang))}`,
		`  cloneInlineTokenLimit           ${formatTokenCount(cfg.cloneInlineTokenLimit, "50k")}`,
		`  bossDelivery                    ${cfg.bossDelivery}`,
		`  codemode                        ${cfg.codemode}`,
		`  readonlySandbox                 ${cfg.readonlySandbox}`,
		`  deptAutoCheckpoint              ${cfg.deptAutoCheckpoint}`,
		`  roleModels / managerModels      ${summarizeModelOverrides(cfg, lang)}`,
		`  roleThinking / managerThinking  ${summarizeThinkingOverrides(cfg, lang)}`,
		`  roleSkills / managerSkills      ${summarizeSkillOverrides(cfg, lang)}`,
		`  memberExtensions                ${formatMemberExtensionsValue(cfg.memberExtensions, lang)}`,
		`  maxTeamSize                     ${cfg.maxTeamSize}`,
		`  maxDepartmentDepth              ${cfg.maxDepartmentDepth}`,
		`  directSpanRemindThreshold       ${cfg.directSpanRemindThreshold <= 0 ? offLabel(lang) : cfg.directSpanRemindThreshold}`,
		`  rackSize                        ${cfg.rackSize}`,
		`  stallTimeoutMs                  ${formatDurationMs(cfg.stallTimeoutMs, "120s")}`,
		`  taskTimeoutMs                   ${formatDurationMs(cfg.taskTimeoutMs, offLabel(lang))}`,
		`  maxTaskDurationMs               ${formatDurationMs(cfg.maxTaskDurationMs, unlimitedLabel(lang))}`,
		`  lowConcurrencyAlertMs           ${formatDurationMs(cfg.lowConcurrencyAlertMs, offLabel(lang))}`,
		`  memberLongTaskAlertMs           ${formatDurationMs(cfg.memberLongTaskAlertMs, offLabel(lang))}`,
		`  waitTimeoutMs                   ${formatDurationMs(cfg.waitTimeoutMs, "60m")}`,
		`  notifyCoalesceMs                ${cfg.notifyCoalesceMs <= 0 ? offLabel(lang) : formatDurationMs(cfg.notifyCoalesceMs, "3s")}`,
		`  view.motion                     ${cfg.view?.motion ?? "on"}`,
		`  view.ascii                      ${cfg.view?.ascii ? "true" : "false"}`,
		footer,
	].join("\n");
}
