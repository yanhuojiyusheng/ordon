import { existsSync, readFileSync } from "node:fs";
import { agentFile, type StewardPaths } from "../project/paths.js";
import { readPromptTemplate } from "./template.js";

/**
 * boss 的系统硬规则：始终由代码注入，避免自定义人设覆盖流程门禁和工具协议。
 */
export const BOSS_RULES = readPromptTemplate("./rules/boss.md");

/**
 * boss 的默认性格与风格；`/steward init` 写入 `.pi/steward/agents/boss.md` 后可自由修改。
 */
export const DEFAULT_BOSS_PERSONA = readPromptTemplate("./personas/boss.md");

function readBossPersona(paths?: StewardPaths): string | undefined {
	if (!paths) return undefined;
	const file = agentFile(paths, "boss");
	if (!existsSync(file)) return undefined;
	const content = readFileSync(file, "utf8").trim();
	return content || undefined;
}

/**
 * 拼装 boss 的最终系统提示：硬规则始终保留，性格人设优先读 `.pi/steward/agents/boss.md`。
 */
export function buildBossPrompt(paths?: StewardPaths): string {
	const persona = readBossPersona(paths) ?? DEFAULT_BOSS_PERSONA;
	return `${BOSS_RULES}\n\n## 性格与风格\n\n${persona}`;
}

/** 默认完整 boss 提示词（未配置自定义人设文件时的基线）。 */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
