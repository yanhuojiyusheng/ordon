import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentFile, DEFAULT_TEAM, projectStewardRoot, type StewardPaths } from "../project/paths.js";
import { readPromptTemplate } from "./template.js";

/**
 * boss 的系统硬规则：始终由代码注入，避免自定义人设覆盖流程门禁和工具协议。
 */
export const BOSS_RULES = readPromptTemplate("./rules/boss.md");

/**
 * boss 的默认性格与风格；`/steward init` 写入 `.pi/steward/agents/boss.md` 后可自由修改。
 */
export const DEFAULT_BOSS_PERSONA = readPromptTemplate("./personas/boss.md");

function readPersonaFile(filePath: string): string | undefined {
	try {
		const content = readFileSync(filePath, "utf8").trim();
		return content || undefined;
	} catch {
		// 文件是目录、不可读或被并发重写时，这一轮回退默认人设：
		// buildBossPrompt 每轮 before_agent_start 都跑，不能因为人设读不到就整体抛错。
		return undefined;
	}
}

function readBossPersona(paths?: StewardPaths): string | undefined {
	if (!paths) return undefined;
	const teamPersona = readPersonaFile(agentFile(paths, "boss"));
	if (teamPersona) return teamPersona;
	if (paths.teamName && paths.teamName !== DEFAULT_TEAM && paths.projectRoot) {
		return readPersonaFile(join(projectStewardRoot(paths.projectRoot), "agents", "boss.md"));
	}
	return undefined;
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
