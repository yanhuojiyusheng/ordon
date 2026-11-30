import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG, isThinkingLevel, type MemberRole, type StewardConfig, type ThinkingLevel } from "../team/types.js";
import type { StewardPaths } from "./paths.js";

const MEMBER_ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "planner"];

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

/**
 * 从任意对象里挑出合法的配置字段，缺失或类型不符的一律回退到默认值。
 *
 * 这里刻意不抛错：配置文件是人手写的，一个笔误不该让整个扩展起不来。
 * 只有 JSON 本身语法错误才抛 ConfigError。
 */
export function pickConfig(raw: unknown, path: string): StewardConfig {
	if (raw === undefined) return { ...DEFAULT_CONFIG };
	if (!isRecord(raw)) throw new ConfigError("config must be a JSON object", path);

	type NumberKey = {
		[K in keyof StewardConfig]-?: StewardConfig[K] extends number ? K : never;
	}[keyof StewardConfig];

	const pickNumber = (key: NumberKey, min: number, int = false): number => {
		const value = raw[key];
		const fallback = DEFAULT_CONFIG[key];
		if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
		if (value < min) return fallback;
		return int ? Math.floor(value) : value;
	};

	const pickRoleModels = (): Partial<Record<MemberRole, string>> | undefined => {
		if (!isRecord(raw.roleModels)) return undefined;
		const out: Partial<Record<MemberRole, string>> = {};
		for (const role of MEMBER_ROLES) {
			const value = raw.roleModels[role];
			if (typeof value === "string" && value.trim()) out[role] = value.trim();
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const pickRoleThinking = (): Partial<Record<MemberRole, ThinkingLevel>> | undefined => {
		if (!isRecord(raw.roleThinking)) return undefined;
		const out: Partial<Record<MemberRole, ThinkingLevel>> = {};
		for (const role of MEMBER_ROLES) {
			const value = raw.roleThinking[role];
			if (isThinkingLevel(value)) out[role] = value;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const roleModels = pickRoleModels();
	const roleThinking = pickRoleThinking();

	return {
		rackSize: pickNumber("rackSize", 1, true),
		maxTeamSize: pickNumber("maxTeamSize", 1, true),
		growthApprovalThreshold: pickNumber("growthApprovalThreshold", 0),
		absoluteApprovalThreshold: pickNumber("absoluteApprovalThreshold", 0, true),
		stallTimeoutMs: pickNumber("stallTimeoutMs", 1, true),
		taskTimeoutMs: Math.min(pickNumber("taskTimeoutMs", 1, true), 2_147_483_647),
		bossDelivery:
			raw.bossDelivery === "queue" || raw.bossDelivery === "steer" || raw.bossDelivery === "auto"
				? raw.bossDelivery
				: DEFAULT_CONFIG.bossDelivery,
		...(roleModels ? { roleModels } : {}),
		...(roleThinking ? { roleThinking } : {}),
	};
}

/** 读取状态目录下的 `config.json`；文件不存在时返回默认配置。 */
export function loadConfig(paths: StewardPaths): StewardConfig {
	let text: string;
	try {
		text = readFileSync(paths.config, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_CONFIG };
		throw new ConfigError(`cannot read config: ${(error as Error).message}`, paths.config);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new ConfigError(`invalid JSON in config: ${(error as Error).message}`, paths.config);
	}
	return pickConfig(parsed, paths.config);
}
