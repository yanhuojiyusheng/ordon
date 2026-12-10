import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	DEFAULT_CONFIG,
	isThinkingLevel,
	type BossDelivery,
	type MemberRole,
	type StewardConfig,
	type StewardLanguage,
	type ThinkingLevel,
} from "../team/types.js";
import { replaceFileAtomic } from "./atomic-file.js";
import { globalConfigPath, type StewardPaths } from "./paths.js";

const MEMBER_ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "planner"];
const MANAGER_LEVEL_RE = /^[1-9]\d*$/;

/** 配置读取失败时抛出，消息里带上出问题的路径，方便定位。 */
export class ConfigError extends Error {
	readonly path: string;

	constructor(message: string, path: string) {
		super(`${message} (${path})`);
		this.name = "ConfigError";
		this.path = path;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读取并解析单个 JSON 配置文件；文件不存在返回 undefined，JSON 损坏或非对象抛 ConfigError。 */
function readRawConfigFile(path: string): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new ConfigError(`cannot read config: ${(error as Error).message}`, path);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new ConfigError(`invalid JSON in config: ${(error as Error).message}`, path);
	}
	if (!isRecord(parsed)) throw new ConfigError("config must be a JSON object", path);
	return parsed;
}

/**
 * 合并用户级全局配置与项目级配置（项目覆盖全局）：
 * - 标量字段按项目优先；
 * - `roleModels` / `roleThinking` 按角色合并：项目侧显式传 `""` 或 `null` 可清除全局对应角色覆盖；
 *   类型或枚举非法（如 `false`、无效思考强度）不覆盖，保留上一层已合并的有效值。
 */
export function mergeRawConfigs(
	globalRaw: Record<string, unknown> | undefined,
	projectRaw: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!globalRaw) return projectRaw;
	if (!projectRaw) return globalRaw;

	const merged: Record<string, unknown> = { ...globalRaw, ...projectRaw };
	for (const key of ["roleModels", "roleThinking", "managerModels", "managerThinking"] as const) {
		const baseMap = isRecord(globalRaw[key]) ? globalRaw[key] : undefined;
		const overMap = isRecord(projectRaw[key]) ? projectRaw[key] : undefined;
		if (!baseMap && !overMap) continue;
		const isModelMap = key === "roleModels" || key === "managerModels";
		const isLevelMap = key === "managerModels" || key === "managerThinking";
		const combined: Record<string, unknown> = { ...(baseMap ?? {}) };
		if (overMap) {
			for (const [entryKey, value] of Object.entries(overMap)) {
				if (isLevelMap && !MANAGER_LEVEL_RE.test(entryKey)) continue;
				if (value === null || (typeof value === "string" && !value.trim())) {
					delete combined[entryKey];
				} else if (isModelMap ? typeof value === "string" : isThinkingLevel(value)) {
					combined[entryKey] = value;
				}
				// 其它非法类型/枚举不覆盖：保留 combined 里上一层的有效值（没有就保持缺失）。
			}
		}
		merged[key] = combined;
	}
	if (isRecord(globalRaw.view) || isRecord(projectRaw.view)) {
		merged.view = {
			...(isRecord(globalRaw.view) ? globalRaw.view : {}),
			...(isRecord(projectRaw.view) ? projectRaw.view : {}),
		};
	}
	if (isRecord(globalRaw.memberCompaction) || isRecord(projectRaw.memberCompaction)) {
		const baseMc = isRecord(globalRaw.memberCompaction) ? globalRaw.memberCompaction : {};
		const overMc = isRecord(projectRaw.memberCompaction) ? projectRaw.memberCompaction : {};
		const combinedMc: Record<string, unknown> = { ...baseMc };
		for (const [field, value] of Object.entries(overMc)) {
			if (field === "maxTokens" && (value === null || value === 0)) {
				combinedMc.maxTokens = null;
			} else if (field === "bili" && typeof value === "boolean") {
				combinedMc.bili = value;
			} else if (
				field === "triggerRatio" &&
				typeof value === "number" &&
				Number.isFinite(value) &&
				(value === 0 || (value >= 0.1 && value <= 0.99))
			) {
				combinedMc.triggerRatio = value;
			} else if (
				field === "maxTokens" &&
				typeof value === "number" &&
				Number.isFinite(value) &&
				value >= 10_000
			) {
				combinedMc.maxTokens = Math.floor(value);
			}
			// 其它非法类型/越界值不覆盖：保留上一层有效值。
		}
		merged.memberCompaction = combinedMc;
	}
	return merged;
}

/**
 * 从任意对象里挑出合法的配置字段，缺失或类型不符的一律回退到基线（默认 DEFAULT_CONFIG）。
 *
 * 这里刻意不抛错：配置文件是人手写的，一个笔误不该让整个扩展起不来。
 * 只有 JSON 本身语法错误才抛 ConfigError。
 */
export function pickConfig(raw: unknown, path: string, base: StewardConfig = DEFAULT_CONFIG): StewardConfig {
	if (raw === undefined) return { ...base };
	if (!isRecord(raw)) throw new ConfigError("config must be a JSON object", path);

	type NumberKey = {
		[K in keyof StewardConfig]-?: StewardConfig[K] extends number ? K : never;
	}[keyof StewardConfig];

	const pickNumber = (key: NumberKey, min: number, int = false): number => {
		const value = raw[key];
		const fallback = base[key];
		if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
		if (value < min) return fallback;
		return int ? Math.floor(value) : value;
	};

	const pickRoleModels = (): Partial<Record<MemberRole, string>> | undefined => {
		if (!isRecord(raw.roleModels)) return base.roleModels ? { ...base.roleModels } : undefined;
		const out: Partial<Record<MemberRole, string>> = {};
		for (const role of MEMBER_ROLES) {
			const value = raw.roleModels[role];
			if (typeof value === "string" && value.trim()) out[role] = value.trim();
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickRoleThinking = (): Partial<Record<MemberRole, ThinkingLevel>> | undefined => {
		if (!isRecord(raw.roleThinking)) return base.roleThinking ? { ...base.roleThinking } : undefined;
		const out: Partial<Record<MemberRole, ThinkingLevel>> = {};
		for (const role of MEMBER_ROLES) {
			const value = raw.roleThinking[role];
			if (isThinkingLevel(value)) out[role] = value;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickManagerModels = (): Record<string, string> | undefined => {
		if (!isRecord(raw.managerModels)) return base.managerModels ? { ...base.managerModels } : undefined;
		const out: Record<string, string> = {};
		for (const [level, value] of Object.entries(raw.managerModels)) {
			if (!MANAGER_LEVEL_RE.test(level)) continue;
			if (typeof value === "string" && value.trim()) out[level] = value.trim();
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickManagerThinking = (): Record<string, ThinkingLevel> | undefined => {
		if (!isRecord(raw.managerThinking)) return base.managerThinking ? { ...base.managerThinking } : undefined;
		const out: Record<string, ThinkingLevel> = {};
		for (const [level, value] of Object.entries(raw.managerThinking)) {
			if (!MANAGER_LEVEL_RE.test(level)) continue;
			if (isThinkingLevel(value)) out[level] = value;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickView = (): StewardConfig["view"] => {
		const rawView = isRecord(raw.view) ? raw.view : undefined;
		if (!rawView) return base.view ? { ...base.view } : undefined;
		const out: NonNullable<StewardConfig["view"]> = { ...(base.view ?? {}) };
		if (rawView.motion === "on" || rawView.motion === "off") out.motion = rawView.motion;
		if (typeof rawView.ascii === "boolean") out.ascii = rawView.ascii;
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickMemberCompaction = (): StewardConfig["memberCompaction"] => {
		const rawMc = isRecord(raw.memberCompaction) ? raw.memberCompaction : undefined;
		const fallback = base.memberCompaction ?? DEFAULT_CONFIG.memberCompaction;
		if (!rawMc) return { ...fallback };
		const bili = typeof rawMc.bili === "boolean" ? rawMc.bili : fallback.bili;
		let triggerRatio = fallback.triggerRatio;
		if (typeof rawMc.triggerRatio === "number" && Number.isFinite(rawMc.triggerRatio)) {
			if (rawMc.triggerRatio === 0 || (rawMc.triggerRatio >= 0.1 && rawMc.triggerRatio <= 0.99)) {
				triggerRatio = rawMc.triggerRatio;
			}
		}
		let maxTokens = fallback.maxTokens;
		if (rawMc.maxTokens === null || rawMc.maxTokens === 0) {
			maxTokens = undefined;
		} else if (typeof rawMc.maxTokens === "number" && Number.isFinite(rawMc.maxTokens) && rawMc.maxTokens >= 10_000) {
			maxTokens = Math.floor(rawMc.maxTokens);
		}
		return {
			bili,
			triggerRatio,
			...(maxTokens !== undefined ? { maxTokens } : {}),
		};
	};

	const roleModels = pickRoleModels();
	const roleThinking = pickRoleThinking();
	const managerModels = pickManagerModels();
	const managerThinking = pickManagerThinking();
	const view = pickView();
	const memberCompaction = pickMemberCompaction();

	return {
		language: raw.language === "zh" || raw.language === "en" ? raw.language : base.language,
		rackSize: pickNumber("rackSize", 1, true),
		maxTeamSize: pickNumber("maxTeamSize", 1, true),
		maxDepartmentDepth: pickNumber("maxDepartmentDepth", 1, true),
		directSpanRemindThreshold: pickNumber("directSpanRemindThreshold", 0, true),
		hireApprovalMinSize: pickNumber("hireApprovalMinSize", 1, true),
		growthApprovalThreshold: pickNumber("growthApprovalThreshold", 0),
		absoluteApprovalThreshold: pickNumber("absoluteApprovalThreshold", 0, true),
		stallTimeoutMs: pickNumber("stallTimeoutMs", 1, true),
		taskTimeoutMs: Math.min(pickNumber("taskTimeoutMs", 0, true), 2_147_483_647),
		maxTaskDurationMs: Math.min(pickNumber("maxTaskDurationMs", 0, true), 2_147_483_647),
		bossDelivery:
			raw.bossDelivery === "queue" || raw.bossDelivery === "steer" || raw.bossDelivery === "auto"
				? raw.bossDelivery
				: base.bossDelivery,
		codemode: typeof raw.codemode === "boolean" ? raw.codemode : base.codemode,
		readonlySandbox: typeof raw.readonlySandbox === "boolean" ? raw.readonlySandbox : base.readonlySandbox,
		cloneInlineTokenLimit: pickNumber("cloneInlineTokenLimit", 1_000, true),
		memberCompaction,
		...(roleModels ? { roleModels } : {}),
		...(roleThinking ? { roleThinking } : {}),
		...(managerModels ? { managerModels } : {}),
		...(managerThinking ? { managerThinking } : {}),
		...(view ? { view } : {}),
	};
}

/** 全局（用户级）配置读取失败时的降级记录：扩展照旧启动，只把这件事报给宿主。 */
export interface GlobalConfigNotice {
	/** 出问题的全局配置文件路径。 */
	path: string;
	/** 失败类型：读不了 / JSON 语法错 / 不是对象。 */
	kind: "io" | "json" | "shape";
	/** 失败原因（`ConfigError.message` 去掉尾部 ` (path)`，避免和 `path` 字段重复）。 */
	message: string;
}

function noticeKindOf(message: string): GlobalConfigNotice["kind"] {
	if (/invalid JSON/.test(message)) return "json";
	if (/JSON object/.test(message)) return "shape";
	return "io";
}

/** 去掉 `ConfigError` 消息尾部的 ` (path)`，留下纯原因。 */
function withoutPath(message: string, path: string): string {
	const suffix = ` (${path})`;
	return message.endsWith(suffix) ? message.slice(0, -suffix.length) : message;
}

/**
 * 宿主启动用的配置读取：全局配置坏了也照旧把项目配置读出来，只返回一条降级记录。
 *
 * 与 [`loadConfig`] 的区别只有一处：读全局文件失败时吞掉错误、按「没有全局配置」重读一次。
 * 项目配置的错误照旧抛（`path` 判定必须落在全局文件上才降级，否则可能是项目配置的错被遮蔽）。
 * 降级那次调用固定传空串（等价于「没有全局配置」）：同一个全局文件整个启动只读一次。
 */
export function loadConfigForHost(
	paths: StewardPaths,
	globalPath: string | undefined = globalConfigPath(),
): { config: StewardConfig; globalError?: GlobalConfigNotice } {
	try {
		return { config: loadConfig(paths, globalPath) };
	} catch (error) {
		if (!(error instanceof ConfigError) || globalPath === undefined) throw error;
		// 项目配置坏了必须照旧抛：只有错误确实指向全局文件时才降级，免得把项目问题吞掉。
		if (resolve(error.path) !== resolve(globalPath)) throw error;
		return {
			// 第二次读必须按「没有全局配置」读：这里不能传 `undefined`——那是 `loadConfig` 默认参数的地盘，
			// 传 undefined 等于让它再查一次 `globalConfigPath()`、把刚崩过的全局文件又读一遍。
			// 空串在 `loadConfig` 里等价于「禁用全局配置」（与 `globalConfigPath()` 返回 undefined 同义）。
			config: loadConfig(paths, ""),
			globalError: { path: globalPath, kind: noticeKindOf(error.message), message: withoutPath(error.message, globalPath) },
		};
	}
}

/**
 * 读取配置（三层继承，后者覆盖前者）：
 * 1. 用户级全局配置 `~/.pi/steward/config.json`；
 * 2. 项目级共享配置 `.pi/steward/config.json`（`paths.projectConfig`）；
 * 3. 命名团队专属配置 `.pi/steward/teams/<name>/config.json`（`paths.config` 与 `projectConfig` 不同时生效）。
 * 均不存在时返回默认配置。
 */
export function loadConfig(paths: StewardPaths, globalPath: string | undefined = globalConfigPath()): StewardConfig {
	const projectConfigPath = paths.projectConfig ?? paths.config;
	const hasTeamConfig = resolve(paths.config) !== resolve(projectConfigPath);
	const sameAsProject = globalPath !== undefined && resolve(globalPath) === resolve(projectConfigPath);
	const sameAsTeam = globalPath !== undefined && resolve(globalPath) === resolve(paths.config);
	const globalRaw = globalPath && !sameAsProject && !sameAsTeam ? readRawConfigFile(globalPath) : undefined;
	const projectRaw = readRawConfigFile(projectConfigPath);
	const teamRaw = hasTeamConfig ? readRawConfigFile(paths.config) : undefined;

	if (!globalRaw && !projectRaw && !teamRaw) return { ...DEFAULT_CONFIG };

	let currentBase = DEFAULT_CONFIG;
	let mergedRaw: Record<string, unknown> | undefined;
	if (globalRaw) {
		currentBase = pickConfig(globalRaw, globalPath!, currentBase);
		mergedRaw = globalRaw;
	}
	if (projectRaw) {
		mergedRaw = mergeRawConfigs(mergedRaw, projectRaw);
		currentBase = pickConfig(mergedRaw, projectConfigPath, currentBase);
	}
	if (teamRaw) {
		mergedRaw = mergeRawConfigs(mergedRaw, teamRaw);
		currentBase = pickConfig(mergedRaw, paths.config, currentBase);
	}
	return currentBase;
}

/** 配置文件写入层级：项目共享、用户全局或命名团队专属。 */
export type ConfigScope = "project" | "global" | "team";

/** 面向 `/steward settings` 与热更新的局部配置补丁（`null` 表示显式清除覆盖）。 */
export interface ConfigPatch {
	language?: StewardLanguage;
	bossDelivery?: BossDelivery;
	codemode?: boolean;
	readonlySandbox?: boolean;
	cloneInlineTokenLimit?: number;
	rackSize?: number;
	maxTeamSize?: number;
	maxDepartmentDepth?: number;
	directSpanRemindThreshold?: number;
	hireApprovalMinSize?: number;
	growthApprovalThreshold?: number;
	stallTimeoutMs?: number;
	taskTimeoutMs?: number;
	maxTaskDurationMs?: number;
	memberCompaction?: {
		bili?: boolean;
		triggerRatio?: number;
		maxTokens?: number | null;
	};
	view?: {
		motion?: "on" | "off";
		ascii?: boolean;
	};
	roleModels?: Partial<Record<MemberRole, string | null>>;
	roleThinking?: Partial<Record<MemberRole, ThinkingLevel | null>>;
	managerModels?: Record<string, string | null>;
	managerThinking?: Record<string, ThinkingLevel | null>;
}

/** 当前团队是否独立于默认项目配置（命名团队时才展示/启用 `team` 写入层）。 */
export function hasDedicatedTeamConfig(paths: Pick<StewardPaths, "config"> & { projectConfig?: string }): boolean {
	const projectPath = paths.projectConfig ?? paths.config;
	return resolve(paths.config) !== resolve(projectPath);
}

/** 解析指定配置层级对应的磁盘文件路径。 */
export function resolveConfigScopePath(
	paths: Pick<StewardPaths, "config"> & { projectConfig?: string },
	scope: ConfigScope,
	globalPathOverride?: string,
): string {
	if (scope === "global") {
		const target = globalPathOverride ?? globalConfigPath();
		if (!target) throw new Error("Cannot locate the user global config directory (HOME not detected)");
		return target;
	}
	if (scope === "project") {
		return paths.projectConfig ?? paths.config;
	}
	return paths.config;
}

/**
 * 读取目标 `config.json`、合并补丁并原子写盘（不丢失未修改的用户字段）。
 *
 * `clearWithNull` 为 true（项目/团队层覆盖上级时）把显式清除的可选字段写成 `null`，
 * 以便覆盖全局层既有值；全局层直接删除对应键保持文件整洁。
 */
export function patchConfigFile(
	targetPath: string,
	patch: ConfigPatch,
	options?: { clearWithNull?: boolean },
): Record<string, unknown> {
	const existing = readRawConfigFile(targetPath) ?? {};
	const next: Record<string, unknown> = { ...existing };
	const clearWithNull = options?.clearWithNull === true;

	const scalarKeys = [
		"language",
		"bossDelivery",
		"codemode",
		"readonlySandbox",
		"cloneInlineTokenLimit",
		"rackSize",
		"maxTeamSize",
		"maxDepartmentDepth",
		"directSpanRemindThreshold",
		"hireApprovalMinSize",
		"growthApprovalThreshold",
		"stallTimeoutMs",
		"taskTimeoutMs",
		"maxTaskDurationMs",
	] as const;
	for (const key of scalarKeys) {
		if (patch[key] !== undefined) next[key] = patch[key];
	}

	if (patch.memberCompaction) {
		const prevMc = isRecord(existing.memberCompaction) ? { ...existing.memberCompaction } : {};
		if (typeof patch.memberCompaction.bili === "boolean") prevMc.bili = patch.memberCompaction.bili;
		if (typeof patch.memberCompaction.triggerRatio === "number") prevMc.triggerRatio = patch.memberCompaction.triggerRatio;
		if (patch.memberCompaction.maxTokens === null || patch.memberCompaction.maxTokens === 0) {
			if (clearWithNull) prevMc.maxTokens = null;
			else delete prevMc.maxTokens;
		} else if (typeof patch.memberCompaction.maxTokens === "number") {
			prevMc.maxTokens = Math.floor(patch.memberCompaction.maxTokens);
		}
		next.memberCompaction = prevMc;
	}

	if (patch.view) {
		const prevView = isRecord(existing.view) ? { ...existing.view } : {};
		if (patch.view.motion === "on" || patch.view.motion === "off") prevView.motion = patch.view.motion;
		if (typeof patch.view.ascii === "boolean") prevView.ascii = patch.view.ascii;
		next.view = prevView;
	}

	for (const mapKey of ["roleModels", "roleThinking"] as const) {
		const mapPatch = patch[mapKey];
		if (!mapPatch) continue;
		const prevMap = isRecord(existing[mapKey]) ? { ...existing[mapKey] } : {};
		for (const role of MEMBER_ROLES) {
			if (!(role in mapPatch)) continue;
			const value = mapPatch[role];
			if (value === null || value === "") {
				if (clearWithNull) prevMap[role] = null;
				else delete prevMap[role];
			} else if (typeof value === "string") {
				prevMap[role] = value;
			}
		}
		if (Object.keys(prevMap).length === 0) delete next[mapKey];
		else next[mapKey] = prevMap;
	}

	for (const mapKey of ["managerModels", "managerThinking"] as const) {
		const mapPatch = patch[mapKey];
		if (!mapPatch) continue;
		const prevMap = isRecord(existing[mapKey]) ? { ...existing[mapKey] } : {};
		for (const [level, value] of Object.entries(mapPatch)) {
			if (!MANAGER_LEVEL_RE.test(level)) continue;
			if (value === null || value === "") {
				if (clearWithNull) prevMap[level] = null;
				else delete prevMap[level];
			} else if (typeof value === "string") {
				prevMap[level] = value;
			}
		}
		if (Object.keys(prevMap).length === 0) delete next[mapKey];
		else next[mapKey] = prevMap;
	}

	replaceFileAtomic(`${targetPath}.${process.pid}.tmp`, targetPath, (tmp) => {
		writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	});
	return next;
}
