import { writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
	DEFAULT_CONFIG,
	isThinkingLevel,
	type BossDelivery,
	type GateQueueConfig,
	type MemberRole,
	type RackConfig,
	type OrdonConfig,
	type OrdonLanguage,
	type ThinkingLevel,
} from "../team/types.js";
import { isValidSkillList, normalizeSkillNames } from "../rack/model-spec.js";
import { isValidMemberExtensionList, normalizeMemberExtensionAllowlist } from "../rack/member-extensions.js";
import { readRegularFileDetailedSync } from "../workflow/safe-read-file.js";
import { replaceFileAtomic } from "./atomic-file.js";
import { withFileLock } from "./lock.js";
import { globalConfigPath, LEGACY_ORDON_DIR, ORDON_DIR, ORDON_LOCK_DIR, TEAMS_DIR, type OrdonPaths } from "./paths.js";

const MEMBER_ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "explorer"];
const MANAGER_LEVEL_RE = /^[1-9]\d*$/;
const RACK_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_RACK_ENV_ENTRIES = 64;
const MAX_RACK_ENV_VALUE_CHARS = 4_096;

/** Kernel-owned environment variables that `rack.env` can never override or unset. */
export const PROTECTED_RACK_ENV_KEYS: ReadonlySet<string> = new Set([
	"PI_ORDON_IN_RACK",
	"PI_ORDON_HOST_SDK",
]);

function isValidRackEnvValue(value: unknown): value is string | null {
	if (value === null) return true;
	return typeof value === "string" && value.length <= MAX_RACK_ENV_VALUE_CHARS && !value.includes("\0");
}

function normalizeRackEnvMap(raw: unknown): Record<string, string | null> | undefined {
	if (!isRecord(raw)) return undefined;
	const out: Record<string, string | null> = {};
	let count = 0;
	for (const [key, value] of Object.entries(raw)) {
		if (count >= MAX_RACK_ENV_ENTRIES) break;
		if (!RACK_ENV_KEY_RE.test(key) || PROTECTED_RACK_ENV_KEYS.has(key)) continue;
		if (!isValidRackEnvValue(value)) continue;
		out[key] = value;
		count += 1;
	}
	return count > 0 ? out : undefined;
}

/** Thrown when config reading fails; the message carries the offending path for easier diagnosis. */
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

/** Read and parse a single JSON config file; returns undefined when missing, throws ConfigError on bad JSON or a non-object. */
function readRawConfigFile(path: string): Record<string, unknown> | undefined {
	// Non-blocking read: a FIFO at a config path must not hang startup; it reads as "no config" like a missing file.
	const result = readRegularFileDetailedSync(path);
	if (!result.ok) {
		if (result.reason === "missing" || result.reason === "fifo") return undefined;
		const detail =
			result.reason === "not-regular"
				? `cannot read config: ${result.detail}`
				: `cannot read config: ${(result.error as Error).message}`;
		throw new ConfigError(detail, path);
	}
	const text = result.text;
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
 * Merge the user-level global config with the project-level config (project overrides global):
 * - scalar fields prefer the project value;
 * - `roleModels` / `roleThinking` merge per role: the project side can clear a global role override with an explicit `""`
 *   or `null`; illegal types or enum values (e.g. `false`, an invalid thinking level) do not override and keep the
 *   effective value already merged from the previous layer.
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
				// Other illegal types/enums do not override: keep the previous layer's effective value (stay missing if none).
			}
		}
		merged[key] = combined;
	}
	for (const key of ["roleSkills", "managerSkills"] as const) {
		const baseMap = isRecord(globalRaw[key]) ? globalRaw[key] : undefined;
		const overMap = isRecord(projectRaw[key]) ? projectRaw[key] : undefined;
		if (!baseMap && !overMap) continue;
		const isLevelMap = key === "managerSkills";
		const combined: Record<string, unknown> = { ...(baseMap ?? {}) };
		if (overMap) {
			for (const [entryKey, value] of Object.entries(overMap)) {
				if (isLevelMap && !MANAGER_LEVEL_RE.test(entryKey)) continue;
				if (value === null) {
					delete combined[entryKey];
				} else if (isValidSkillList(value)) {
					combined[entryKey] = normalizeSkillNames(value);
				}
				// Other illegal types do not override: keep the previous layer's effective value.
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
			// Other illegal types/out-of-range values do not override: keep the previous layer's effective value.
		}
		merged.memberCompaction = combinedMc;
	}
	if ("memberExtensions" in projectRaw) {
		if (projectRaw.memberExtensions === null) {
			merged.memberExtensions = null;
		} else if (isValidMemberExtensionList(projectRaw.memberExtensions)) {
			merged.memberExtensions = normalizeMemberExtensionAllowlist(projectRaw.memberExtensions);
		}
	}
	if (isRecord(globalRaw.gateQueue) || isRecord(projectRaw.gateQueue)) {
		const baseGq = isRecord(globalRaw.gateQueue) ? globalRaw.gateQueue : {};
		const overGq = isRecord(projectRaw.gateQueue) ? projectRaw.gateQueue : {};
		const combinedGq: Record<string, unknown> = { ...baseGq };
		const ranges: Record<string, [number, number, boolean]> = {
			maxConcurrency: [1, 32, true],
			maxCpuRatio: [0.1, 0.99, false],
			minFreeMemRatio: [0.05, 0.8, false],
			warmupMs: [0, 60_000, true],
			pollMs: [50, 60_000, true],
		};
		for (const [field, value] of Object.entries(overGq)) {
			const spec = ranges[field];
			if (!spec) continue;
			if (value === null) {
				// Keep the explicit null sentinel: `pickGateQueue` starts from the already-picked upper layer and only clears an inherited value when the merged raw layer still carries `null` here.
				combinedGq[field] = null;
			} else if (typeof value === "number" && Number.isFinite(value) && value >= spec[0] && value <= spec[1]) {
				combinedGq[field] = spec[2] ? Math.floor(value) : value;
			}
		}
		if (Object.keys(combinedGq).length > 0) merged.gateQueue = combinedGq;
		else delete merged.gateQueue;
	}
	if (isRecord(globalRaw.rack) || isRecord(projectRaw.rack)) {
		const baseRack = isRecord(globalRaw.rack) ? globalRaw.rack : {};
		const overRack = isRecord(projectRaw.rack) ? projectRaw.rack : {};
		const baseEnv = isRecord(baseRack.env) ? baseRack.env : undefined;
		const overEnv = isRecord(overRack.env) ? overRack.env : undefined;
		const combinedRack: Record<string, unknown> = { ...baseRack, ...overRack };
		if (baseEnv || overEnv) {
			const combinedEnv: Record<string, unknown> = { ...(baseEnv ?? {}) };
			if (overEnv) {
				for (const [key, value] of Object.entries(overEnv)) {
					if (!RACK_ENV_KEY_RE.test(key) || PROTECTED_RACK_ENV_KEYS.has(key)) continue;
					if (isValidRackEnvValue(value)) {
						// Keep explicit `null` sentinel: clears both upper-layer overrides and inherited host env vars in `rackSpawnEnv`.
						combinedEnv[key] = value;
					}
					// Illegal values do not override a valid entry from the previous layer.
				}
			}
			combinedRack.env = combinedEnv;
		}
		merged.rack = combinedRack;
	}
	return merged;
}

/**
 * Pick legal config fields from an arbitrary object; missing or mistyped fields all fall back to the baseline (default
 * DEFAULT_CONFIG).
 *
 * Deliberately no throws: config files are hand-written, and one typo must not prevent the whole extension from
 * starting. Only syntactically invalid JSON raises ConfigError.
 */
export function pickConfig(raw: unknown, path: string, base: OrdonConfig = DEFAULT_CONFIG): OrdonConfig {
	if (raw === undefined) return { ...base };
	if (!isRecord(raw)) throw new ConfigError("config must be a JSON object", path);

	type NumberKey = {
		[K in keyof OrdonConfig]-?: OrdonConfig[K] extends number ? K : never;
	}[keyof OrdonConfig];

	const pickNumber = (key: NumberKey, min: number, int = false, max?: number): number => {
		const value = raw[key];
		const fallback = base[key];
		if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
		if (value < min || (max !== undefined && value > max)) return fallback;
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

	const pickRoleSkills = (): Partial<Record<MemberRole, string[]>> | undefined => {
		if (!isRecord(raw.roleSkills)) {
			if (!base.roleSkills) return undefined;
			const cloned: Partial<Record<MemberRole, string[]>> = {};
			for (const [role, list] of Object.entries(base.roleSkills)) {
				if (Array.isArray(list)) cloned[role as MemberRole] = [...list];
			}
			return Object.keys(cloned).length > 0 ? cloned : undefined;
		}
		const out: Partial<Record<MemberRole, string[]>> = {};
		for (const role of MEMBER_ROLES) {
			const value = raw.roleSkills[role];
			if (isValidSkillList(value)) out[role] = normalizeSkillNames(value);
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickManagerSkills = (): Record<string, string[]> | undefined => {
		if (!isRecord(raw.managerSkills)) {
			if (!base.managerSkills) return undefined;
			const cloned: Record<string, string[]> = {};
			for (const [level, list] of Object.entries(base.managerSkills)) {
				if (Array.isArray(list)) cloned[level] = [...list];
			}
			return Object.keys(cloned).length > 0 ? cloned : undefined;
		}
		const out: Record<string, string[]> = {};
		for (const [level, value] of Object.entries(raw.managerSkills)) {
			if (!MANAGER_LEVEL_RE.test(level)) continue;
			if (isValidSkillList(value)) out[level] = normalizeSkillNames(value);
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickView = (): OrdonConfig["view"] => {
		const rawView = isRecord(raw.view) ? raw.view : undefined;
		if (!rawView) return base.view ? { ...base.view } : undefined;
		const out: NonNullable<OrdonConfig["view"]> = { ...(base.view ?? {}) };
		if (rawView.motion === "on" || rawView.motion === "off") out.motion = rawView.motion;
		if (typeof rawView.ascii === "boolean") out.ascii = rawView.ascii;
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickMemberCompaction = (): OrdonConfig["memberCompaction"] => {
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

	const pickRack = (): RackConfig | undefined => {
		const rawRack = isRecord(raw.rack) ? raw.rack : undefined;
		const baseEnv = normalizeRackEnvMap(base.rack?.env);
		if (!rawRack) return baseEnv ? { env: baseEnv } : undefined;
		const nextEnv = normalizeRackEnvMap(rawRack.env);
		const combined = nextEnv ? { ...(baseEnv ?? {}), ...nextEnv } : baseEnv;
		if (!combined) return undefined;
		const bounded = normalizeRackEnvMap(combined);
		return bounded ? { env: bounded } : undefined;
	};

	const pickGateQueue = (): GateQueueConfig | undefined => {
		const rawGq = isRecord(raw.gateQueue) ? raw.gateQueue : undefined;
		if (!rawGq) return base.gateQueue ? { ...base.gateQueue } : undefined;
		const out: GateQueueConfig = { ...(base.gateQueue ?? {}) };
		const setBound = <K extends keyof GateQueueConfig>(
			key: K,
			min: number,
			max: number,
			int: boolean,
		): void => {
			if (!(key in rawGq)) return;
			const v = rawGq[key];
			if (v === null) {
				delete out[key];
			} else if (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max) {
				out[key] = (int ? Math.floor(v) : v) as GateQueueConfig[K];
			}
		};
		setBound("maxConcurrency", 1, 32, true);
		setBound("maxCpuRatio", 0.1, 0.99, false);
		setBound("minFreeMemRatio", 0.05, 0.8, false);
		setBound("warmupMs", 0, 60_000, true);
		setBound("pollMs", 50, 60_000, true);
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickMemberExtensions = (): string[] | undefined => {
		if (raw.memberExtensions === null) return undefined;
		if (isValidMemberExtensionList(raw.memberExtensions)) {
			return normalizeMemberExtensionAllowlist(raw.memberExtensions);
		}
		return base.memberExtensions ? [...base.memberExtensions] : undefined;
	};

	const roleModels = pickRoleModels();
	const roleThinking = pickRoleThinking();
	const managerModels = pickManagerModels();
	const managerThinking = pickManagerThinking();
	const roleSkills = pickRoleSkills();
	const managerSkills = pickManagerSkills();
	const view = pickView();
	const memberCompaction = pickMemberCompaction();
	const memberExtensions = pickMemberExtensions();
	const rack = pickRack();
	const gateQueue = pickGateQueue();

	return {
		language: raw.language === "zh" || raw.language === "en" ? raw.language : base.language,
		rackSize: pickNumber("rackSize", 1, true),
		maxTeamSize: pickNumber("maxTeamSize", 1, true),
		maxDepartmentDepth: pickNumber("maxDepartmentDepth", 1, true),
		directSpanRemindThreshold: pickNumber("directSpanRemindThreshold", 0, true),
		hireApprovalMinSize: pickNumber("hireApprovalMinSize", 1, true),
		growthApprovalThreshold: pickNumber("growthApprovalThreshold", 0, false, 1),
		absoluteApprovalThreshold: pickNumber("absoluteApprovalThreshold", 0, true),
		stallTimeoutMs: Math.min(pickNumber("stallTimeoutMs", 1, true), 2_147_483_647),
		taskTimeoutMs: Math.min(pickNumber("taskTimeoutMs", 0, true), 2_147_483_647),
		maxTaskDurationMs: Math.min(pickNumber("maxTaskDurationMs", 0, true), 2_147_483_647),
		lowConcurrencyAlertMs: Math.min(pickNumber("lowConcurrencyAlertMs", 0, true), 2_147_483_647),
		memberLongTaskAlertMs: Math.min(pickNumber("memberLongTaskAlertMs", 0, true), 2_147_483_647),
		waitTimeoutMs: Math.min(pickNumber("waitTimeoutMs", 1_000, true), 2_147_483_647),
		notifyCoalesceMs: (() => {
			const v = pickNumber("notifyCoalesceMs", 0, true);
			if (v <= 0) return 0;
			return Math.min(10_000, Math.max(500, v));
		})(),
		bossDelivery:
			raw.bossDelivery === "queue" || raw.bossDelivery === "steer" || raw.bossDelivery === "auto"
				? raw.bossDelivery
				: base.bossDelivery,
		codemode: typeof raw.codemode === "boolean" ? raw.codemode : base.codemode,
		readonlySandbox: typeof raw.readonlySandbox === "boolean" ? raw.readonlySandbox : base.readonlySandbox,
		deptAutoCheckpoint: typeof raw.deptAutoCheckpoint === "boolean" ? raw.deptAutoCheckpoint : base.deptAutoCheckpoint,
		cloneInlineTokenLimit: pickNumber("cloneInlineTokenLimit", 1_000, true),
		memberCompaction,
		...(memberExtensions ? { memberExtensions } : {}),
		...(roleModels ? { roleModels } : {}),
		...(roleThinking ? { roleThinking } : {}),
		...(managerModels ? { managerModels } : {}),
		...(managerThinking ? { managerThinking } : {}),
		...(roleSkills ? { roleSkills } : {}),
		...(managerSkills ? { managerSkills } : {}),
		...(view ? { view } : {}),
		...(rack ? { rack } : {}),
		...(gateQueue ? { gateQueue } : {}),
	};
}

/** Degradation record when global (user-level) config reading fails: the extension still starts and only reports this to the host. */
export interface GlobalConfigNotice {
	/** Path of the global config file at fault. */
	path: string;
	/** Failure kind: unreadable / bad JSON syntax / not an object. */
	kind: "io" | "json" | "shape";
	/** Reason (`ConfigError.message` without the trailing ` (path)`, to avoid duplicating the `path` field). */
	message: string;
}

function noticeKindOf(message: string): GlobalConfigNotice["kind"] {
	if (/invalid JSON/.test(message)) return "json";
	if (/JSON object/.test(message)) return "shape";
	return "io";
}

/** Strip the trailing ` (path)` from a `ConfigError` message, leaving the bare reason. */
function withoutPath(message: string, path: string): string {
	const suffix = ` (${path})`;
	return message.endsWith(suffix) ? message.slice(0, -suffix.length) : message;
}

/**
 * Host-startup config read: even when the global config is broken, the project config is still read; only a degradation
 * record is returned.
 *
 * The only difference from [`loadConfig`]: a failed global read swallows the error and re-reads as "no global config".
 * Project config errors are still thrown (`path` must identify the global file for degradation, otherwise a project
 * error could be masked). The degraded call always passes an empty string (equivalent to "no global config"): the same
 * global file is read only once per startup.
 */
export function loadConfigForHost(
	paths: Pick<OrdonPaths, "config"> & { projectConfig?: string },
	globalPath: string | undefined = globalConfigPath(),
): { config: OrdonConfig; globalError?: GlobalConfigNotice } {
	try {
		return { config: loadConfig(paths, globalPath) };
	} catch (error) {
		if (!(error instanceof ConfigError) || globalPath === undefined) throw error;
		// A broken project config must still throw: degrade only when the error really points at the global file, so
		// project problems are never swallowed.
		if (resolve(error.path) !== resolve(globalPath)) throw error;
		return {
			// The second read must behave as "no global config": do not pass `undefined` here — that is the territory of
			// `loadConfig`'s default parameter, and passing undefined makes it consult `globalConfigPath()` again and read the
			// global file that just crashed a second time. An empty string means "global config disabled" inside `loadConfig`
			// (same meaning as `globalConfigPath()` returning undefined).
			config: loadConfig(paths, ""),
			globalError: { path: globalPath, kind: noticeKindOf(error.message), message: withoutPath(error.message, globalPath) },
		};
	}
}

/**
 * Marker stored in a newly seeded team `config.json` indicating that the file is a self-contained snapshot rather than
 * an incremental override layer. When present, `loadConfig` resolves that team against `DEFAULT_CONFIG` directly,
 * short-circuiting before reading the global/project layers, so optional map keys added to project/global config later
 * cannot leak into the team and corrupt lower-layer files cannot break it. Hand-written/legacy team configs without the
 * marker keep the incremental `global → project → team` merge semantics.
 */
export const TEAM_CONFIG_SNAPSHOT_MARKER = "configSnapshot";

function isTeamConfigSnapshot(raw: Record<string, unknown>): boolean {
	return raw[TEAM_CONFIG_SNAPSHOT_MARKER] === true;
}

export type TeamConfigSeedSource = "project+global" | "project" | "global" | "default";

export interface SeedTeamConfigResult {
	path: string;
	source: TeamConfigSeedSource;
	config: OrdonConfig;
	/** Non-fatal notice when user-level global config could not be read and degraded during seeding. */
	globalError?: GlobalConfigNotice;
}

/**
 * Compute the concrete initial `OrdonConfig` snapshot for a newly created team without mutating disk:
 * merges `DEFAULT_CONFIG` → user global config → project config (`project` overrides `global`), so later
 * edits to project or global config never retroactively drift an existing team's snapshot.
 *
 * Error semantics match [`loadConfigForHost`]: corrupt project config throws [`ConfigError`] fail-closed,
 * whereas a corrupt user-level global config degrades gracefully and returns `globalError`.
 */
export function resolveNewTeamSeedConfig(
	paths: Pick<OrdonPaths, "config" | "projectConfig">,
	globalPath: string | undefined = globalConfigPath(),
): SeedTeamConfigResult {
	const projectConfigPath = paths.projectConfig ?? paths.config;
	const projectRaw = readRawConfigFile(projectConfigPath);

	const sameAsProject = globalPath !== undefined && resolve(globalPath) === resolve(projectConfigPath);
	const sameAsTeam = globalPath !== undefined && resolve(globalPath) === resolve(paths.config);
	let globalRaw: Record<string, unknown> | undefined;
	let globalError: GlobalConfigNotice | undefined;
	if (globalPath && !sameAsProject && !sameAsTeam) {
		try {
			globalRaw = readRawConfigFile(globalPath);
		} catch (error) {
			if (!(error instanceof ConfigError) || error.path !== globalPath) throw error;
			globalError = {
				path: globalPath,
				kind: noticeKindOf(error.message),
				message: withoutPath(error.message, globalPath),
			};
		}
	}

	let currentBase: OrdonConfig = { ...DEFAULT_CONFIG };
	let mergedRaw: Record<string, unknown> | undefined;
	if (globalRaw) {
		currentBase = pickConfig(globalRaw, globalPath!, currentBase);
		mergedRaw = globalRaw;
	}
	if (projectRaw) {
		mergedRaw = mergeRawConfigs(mergedRaw, projectRaw);
		currentBase = pickConfig(mergedRaw, projectConfigPath, currentBase);
	}

	const source: TeamConfigSeedSource =
		projectRaw && globalRaw
			? "project+global"
			: projectRaw
				? "project"
				: globalRaw
					? "global"
					: "default";

	return {
		path: paths.config,
		source,
		config: currentBase,
		...(globalError ? { globalError } : {}),
	};
}

/**
 * Atomically persist the concrete initial `config.json` snapshot for a newly created team
 * (`project + global` merged onto `DEFAULT_CONFIG`, falling back to `DEFAULT_CONFIG` when neither exists).
 * Never overwrites `paths.projectConfig`.
 */
export function seedNewTeamConfig(
	paths: Pick<OrdonPaths, "config" | "projectConfig">,
	globalPath: string | undefined = globalConfigPath(),
): SeedTeamConfigResult {
	const prepared = resolveNewTeamSeedConfig(paths, globalPath);
	const projectConfigPath = paths.projectConfig ?? paths.config;
	if (resolve(paths.config) === resolve(projectConfigPath)) {
		return prepared;
	}
	const lockPath = configLockPath(paths.config);
	const snapshot = { ...prepared.config, [TEAM_CONFIG_SNAPSHOT_MARKER]: true };
	withFileLock(lockPath, () => {
		const tmp = `${paths.config}.tmp.${process.pid}.${Date.now()}`;
		replaceFileAtomic(tmp, paths.config, (tmpPath) => {
			writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
		});
	});
	return prepared;
}

/**
 * Read config (three-layer inheritance, later overrides earlier):
 * 1. user-level global config `~/.pi/ordon/config.json`;
 * 2. project-level shared config `.pi/ordon/config.json` (`paths.projectConfig`);
 * 3. named-team config `.pi/ordon/teams/<name>/config.json` (applies when `paths.config` differs from `projectConfig`).
 * When none exists, return the default config.
 *
 * A named-team config carrying [`TEAM_CONFIG_SNAPSHOT_MARKER`] is self-contained: it is read first and resolved against
 * `DEFAULT_CONFIG` immediately, before the global/project layers are read (so corrupt lower-layer files cannot fail a
 * snapshot team load). Hand-written/legacy team configs without the marker keep the incremental three-layer merge.
 */
export function loadConfig(
	paths: Pick<OrdonPaths, "config"> & { projectConfig?: string },
	globalPath: string | undefined = globalConfigPath(),
): OrdonConfig {
	const projectConfigPath = paths.projectConfig ?? paths.config;
	const hasTeamConfig = resolve(paths.config) !== resolve(projectConfigPath);
	const teamRaw = hasTeamConfig ? readRawConfigFile(paths.config) : undefined;
	if (teamRaw && isTeamConfigSnapshot(teamRaw)) return pickConfig(teamRaw, paths.config, { ...DEFAULT_CONFIG });

	const sameAsProject = globalPath !== undefined && resolve(globalPath) === resolve(projectConfigPath);
	const sameAsTeam = globalPath !== undefined && resolve(globalPath) === resolve(paths.config);
	const globalRaw = globalPath && !sameAsProject && !sameAsTeam ? readRawConfigFile(globalPath) : undefined;
	const projectRaw = readRawConfigFile(projectConfigPath);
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

/** Config write layer: project-shared, user global or team specific (default team included). */
export type ConfigScope = "project" | "global" | "team";

/**
 * Load the effective config view for a specific settings layer (`global`, `project`, or `team`):
 * - `"team"`: full active-team view (`loadConfigForHost`, honoring `configSnapshot` when present);
 * - `"project"`: `DEFAULT_CONFIG → global → project`, ignoring any dedicated named-team `config.json` / snapshot;
 * - `"global"`: `DEFAULT_CONFIG → global` only, ignoring both project and team layers.
 *
 * Corrupt user-level global config degrades gracefully (returning `globalError`) just like [`loadConfigForHost`].
 */
export function loadConfigForScope(
	paths: Pick<OrdonPaths, "config"> & { projectConfig?: string },
	scope: ConfigScope,
	globalPath: string | undefined = globalConfigPath(),
): { config: OrdonConfig; globalError?: GlobalConfigNotice } {
	if (scope === "team") {
		return loadConfigForHost(paths, globalPath);
	}
	if (scope === "project") {
		const projectConfig = paths.projectConfig ?? paths.config;
		return loadConfigForHost({ config: projectConfig, projectConfig }, globalPath);
	}
	if (!globalPath) {
		return { config: { ...DEFAULT_CONFIG } };
	}
	try {
		const globalRaw = readRawConfigFile(globalPath);
		return {
			config: globalRaw ? pickConfig(globalRaw, globalPath, { ...DEFAULT_CONFIG }) : { ...DEFAULT_CONFIG },
		};
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return {
			config: { ...DEFAULT_CONFIG },
			globalError: {
				path: globalPath,
				kind: noticeKindOf(error.message),
				message: withoutPath(error.message, globalPath),
			},
		};
	}
}

/** Local config patch for `/ordon settings` and hot reload (`null` means explicitly clear the override). */
export interface ConfigPatch {
	language?: OrdonLanguage;
	bossDelivery?: BossDelivery;
	codemode?: boolean;
	readonlySandbox?: boolean;
	deptAutoCheckpoint?: boolean;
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
	lowConcurrencyAlertMs?: number;
	memberLongTaskAlertMs?: number;
	waitTimeoutMs?: number;
	notifyCoalesceMs?: number;
	memberCompaction?: {
		bili?: boolean;
		triggerRatio?: number;
		maxTokens?: number | null;
	};
	memberExtensions?: string[] | null;
	view?: {
		motion?: "on" | "off";
		ascii?: boolean;
	};
	rack?: {
		env?: Record<string, string | null>;
	};
	gateQueue?: {
		maxConcurrency?: number | null;
		maxCpuRatio?: number | null;
		minFreeMemRatio?: number | null;
		warmupMs?: number | null;
		pollMs?: number | null;
	};
	roleModels?: Partial<Record<MemberRole, string | null>>;
	roleThinking?: Partial<Record<MemberRole, ThinkingLevel | null>>;
	managerModels?: Record<string, string | null>;
	managerThinking?: Record<string, ThinkingLevel | null>;
	roleSkills?: Partial<Record<MemberRole, string[] | null>>;
	managerSkills?: Record<string, string[] | null>;
}

/** Whether the current team owns a dedicated `team` config layer separate from the project-level config (true for every team directory, default team included). */
export function hasDedicatedTeamConfig(paths: Pick<OrdonPaths, "config"> & { projectConfig?: string }): boolean {
	const projectPath = paths.projectConfig ?? paths.config;
	return resolve(paths.config) !== resolve(projectPath);
}

/** One settings key written to a lower-priority layer while a higher-priority layer supplies the effective value. */
export interface ShadowedConfigKey {
	key: string;
	layerValue: unknown;
	effectiveValue: unknown;
	source: ConfigScope;
}

function configValueAtKey(config: OrdonConfig, key: string): unknown {
	let current: unknown = config;
	for (const segment of key.split(".")) {
		if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

function configValuesEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (a === undefined || b === undefined || typeof a !== typeof b) return false;
	if (a && b && typeof a === "object" && typeof b === "object") {
		if (Array.isArray(a) !== Array.isArray(b)) return false;
		if (Array.isArray(a) && Array.isArray(b)) {
			return a.length === b.length && a.every((value, index) => configValuesEqual(value, b[index]));
		}
		const left = a as Record<string, unknown>;
		const right = b as Record<string, unknown>;
		const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined).sort();
		const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined).sort();
		return (
			leftKeys.length === rightKeys.length &&
			leftKeys.every((key, index) => key === rightKeys[index] && configValuesEqual(left[key], right[key]))
		);
	}
	return false;
}

/** Flatten a config patch into dotted leaf keys (`bossDelivery`, `roleModels.worker`, ...). */
export function flattenConfigPatchKeys(patch: ConfigPatch): string[] {
	const keys: string[] = [];
	for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
		if (value === undefined) continue;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const sub of Object.keys(value as Record<string, unknown>)) keys.push(`${key}.${sub}`);
		} else {
			keys.push(key);
		}
	}
	return keys;
}

/**
 * Compare the written layer view with the effective config (plus the project view for global writes) and report which
 * keys are still supplied by a higher-priority layer. Used by `/ordon settings` scope views and receipts so a lower-layer
 * write never claims to have taken effect while a team (or project) override shadows it.
 */
export function findShadowedConfigKeys(
	paths: Pick<OrdonPaths, "config"> & { projectConfig?: string },
	scope: ConfigScope,
	keys: readonly string[],
	globalPath: string | undefined = globalConfigPath(),
): ShadowedConfigKey[] {
	if (scope === "team" || keys.length === 0) return [];
	let scopeConfig: OrdonConfig;
	let effectiveConfig: OrdonConfig;
	let snapshotTeam = false;
	try {
		scopeConfig = loadConfigForScope(paths, scope, globalPath).config;
		effectiveConfig = loadConfig(paths, globalPath);
		if (hasDedicatedTeamConfig(paths)) {
			const teamRaw = readRawConfigFile(paths.config);
			snapshotTeam = teamRaw ? isTeamConfigSnapshot(teamRaw) : false;
		}
	} catch {
		return [];
	}
	let projectConfig: OrdonConfig | undefined;
	const out: ShadowedConfigKey[] = [];
	for (const key of keys) {
		const layerValue = configValueAtKey(scopeConfig, key);
		const effectiveValue = configValueAtKey(effectiveConfig, key);
		if (configValuesEqual(layerValue, effectiveValue)) continue;
		let source: ConfigScope = "team";
		if (scope === "global" && !snapshotTeam) {
			if (!projectConfig) {
				try {
					projectConfig = loadConfigForScope(paths, "project", globalPath).config;
				} catch {
					projectConfig = scopeConfig;
				}
			}
			source = configValuesEqual(configValueAtKey(projectConfig, key), effectiveValue) ? "project" : "team";
		}
		out.push({ key, layerValue, effectiveValue, source });
	}
	return out;
}

/** Resolve the on-disk file path for the given config layer. */
export function resolveConfigScopePath(
	paths: Pick<OrdonPaths, "config"> & { projectConfig?: string },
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

const ORDON_DIR_SEGMENTS = ORDON_DIR.split("/");

/**
 * Map a config file living inside a ordon state directory to its lock file under `.pi/ordon-locks/`, which no
 * `wipeOrdonState` / `deleteTeamState` cleanup ever deletes. Returns `undefined` for config files outside the state
 * tree (e.g. a custom global path), whose sibling `<path>.lock` is already safe.
 */
function stateConfigLockPath(resolvedTarget: string): string | undefined {
	const parts = resolvedTarget.split(sep);
	const fileIdx = parts.length - 1;
	if (fileIdx < 1 || parts[fileIdx] !== "config.json") return undefined;
	const isOrdonDirAt = (index: number): boolean =>
		index >= 0 &&
		index + ORDON_DIR_SEGMENTS.length <= parts.length &&
		ORDON_DIR_SEGMENTS.every((segment, offset) => parts[index + offset] === segment);
	let stateIdx: number;
	let tail: string[];
	if (fileIdx >= ORDON_DIR_SEGMENTS.length && isOrdonDirAt(fileIdx - ORDON_DIR_SEGMENTS.length)) {
		// Project layer: <root>/.pi/ordon/config.json
		stateIdx = fileIdx - ORDON_DIR_SEGMENTS.length;
		tail = [];
	} else if (fileIdx >= 1 && parts[fileIdx - 1] === LEGACY_ORDON_DIR) {
		// Legacy project layer: <root>/.ordon/config.json
		stateIdx = fileIdx - 1;
		tail = [];
	} else if (
		fileIdx >= ORDON_DIR_SEGMENTS.length + 2 &&
		parts[fileIdx - 2] === TEAMS_DIR &&
		isOrdonDirAt(fileIdx - ORDON_DIR_SEGMENTS.length - 2)
	) {
		// Team layer: <root>/.pi/ordon/teams/<name>/config.json
		stateIdx = fileIdx - ORDON_DIR_SEGMENTS.length - 2;
		tail = [TEAMS_DIR, parts[fileIdx - 1] ?? ""];
	} else if (fileIdx >= 3 && parts[fileIdx - 2] === TEAMS_DIR && parts[fileIdx - 3] === LEGACY_ORDON_DIR) {
		// Legacy team layer: <root>/.ordon/teams/<name>/config.json
		stateIdx = fileIdx - 3;
		tail = [TEAMS_DIR, parts[fileIdx - 1] ?? ""];
	} else {
		return undefined;
	}
	const rootDir = parts.slice(0, stateIdx).join(sep) || sep;
	return join(rootDir, ORDON_LOCK_DIR, ...tail, "config.json.lock");
}

/**
 * Lock file guarding one config layer's read-merge-write cycle. Project/team config files inside `.pi/ordon/` map to
 * the permanent lock directory `.pi/ordon-locks/` so `wipeOrdonState` / `deleteTeamState` cannot unlink a lock file
 * still held by a live writer (which would let a second writer create a new inode and double-hold). A global path under
 * `.pi/ordon/` maps to its own `.pi/ordon-locks/` lock as well; custom paths outside the state tree keep the sibling
 * `<path>.lock`. Each layer stays distinct so unrelated writers never exclude each other.
 */
export function configLockPath(targetPath: string): string {
	return stateConfigLockPath(resolve(targetPath)) ?? `${targetPath}.lock`;
}

/**
 * Read the target `config.json`, merge the patch and write atomically (unmodified user fields are not lost).
 *
 * When `clearWithNull` is true (project/team layer overriding an upper layer), explicitly cleared optional fields are
 * written as `null` to override an existing global value; the global layer deletes the keys instead to keep the file
 * tidy.
 *
 * The whole read-merge-write runs under [`withFileLock`]: `replaceFileAtomic` alone only keeps each write well-formed,
 * so two foreground writers patching different keys would both read the same snapshot and the later write would silently
 * drop the other one.
 */
export function patchConfigFile(
	targetPath: string,
	patch: ConfigPatch,
	options?: { clearWithNull?: boolean },
): Record<string, unknown> {
	return withFileLock(configLockPath(targetPath), () => applyConfigPatch(targetPath, patch, options));
}

/** Lock-free merge-and-write body of [`patchConfigFile`]; callers must hold [`configLockPath`]. */
function applyConfigPatch(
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
		"deptAutoCheckpoint",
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
		"lowConcurrencyAlertMs",
		"memberLongTaskAlertMs",
		"waitTimeoutMs",
		"notifyCoalesceMs",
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

	if (patch.rack?.env) {
		const prevRack = isRecord(existing.rack) ? { ...existing.rack } : {};
		const prevEnv = isRecord(prevRack.env) ? { ...prevRack.env } : {};
		for (const [key, value] of Object.entries(patch.rack.env)) {
			if (!RACK_ENV_KEY_RE.test(key) || PROTECTED_RACK_ENV_KEYS.has(key)) continue;
			if (value === null) {
				prevEnv[key] = null;
			} else if (isValidRackEnvValue(value)) {
				prevEnv[key] = value;
			}
		}
		if (Object.keys(prevEnv).length === 0) delete prevRack.env;
		else prevRack.env = prevEnv;
		if (Object.keys(prevRack).length === 0) delete next.rack;
		else next.rack = prevRack;
	}

	if (patch.gateQueue) {
		const prevGq = isRecord(existing.gateQueue) ? { ...existing.gateQueue } : {};
		const ranges: Record<string, [number, number, boolean]> = {
			maxConcurrency: [1, 32, true],
			maxCpuRatio: [0.1, 0.99, false],
			minFreeMemRatio: [0.05, 0.8, false],
			warmupMs: [0, 60_000, true],
			pollMs: [50, 60_000, true],
		};
		for (const [key, value] of Object.entries(patch.gateQueue)) {
			const spec = ranges[key];
			if (!spec) continue;
			if (value === null) {
				if (clearWithNull) prevGq[key] = null;
				else delete prevGq[key];
			} else if (typeof value === "number" && Number.isFinite(value) && value >= spec[0] && value <= spec[1]) {
				prevGq[key] = spec[2] ? Math.floor(value) : value;
			}
		}
		if (Object.keys(prevGq).length === 0) delete next.gateQueue;
		else next.gateQueue = prevGq;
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

	if (patch.memberExtensions !== undefined) {
		if (patch.memberExtensions === null) {
			if (clearWithNull) next.memberExtensions = null;
			else delete next.memberExtensions;
		} else if (isValidMemberExtensionList(patch.memberExtensions)) {
			next.memberExtensions = normalizeMemberExtensionAllowlist(patch.memberExtensions);
		}
	}

	if (patch.roleSkills) {
		const prevMap = isRecord(existing.roleSkills) ? { ...existing.roleSkills } : {};
		for (const role of MEMBER_ROLES) {
			if (!(role in patch.roleSkills)) continue;
			const value = patch.roleSkills[role];
			if (value === null) {
				if (clearWithNull) prevMap[role] = null;
				else delete prevMap[role];
			} else if (isValidSkillList(value)) {
				prevMap[role] = normalizeSkillNames(value);
			}
		}
		if (Object.keys(prevMap).length === 0) delete next.roleSkills;
		else next.roleSkills = prevMap;
	}

	if (patch.managerSkills) {
		const prevMap = isRecord(existing.managerSkills) ? { ...existing.managerSkills } : {};
		for (const [level, value] of Object.entries(patch.managerSkills)) {
			if (!MANAGER_LEVEL_RE.test(level)) continue;
			if (value === null) {
				if (clearWithNull) prevMap[level] = null;
				else delete prevMap[level];
			} else if (isValidSkillList(value)) {
				prevMap[level] = normalizeSkillNames(value);
			}
		}
		if (Object.keys(prevMap).length === 0) delete next.managerSkills;
		else next.managerSkills = prevMap;
	}

	replaceFileAtomic(`${targetPath}.${process.pid}.tmp`, targetPath, (tmp) => {
		writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	});
	return next;
}
