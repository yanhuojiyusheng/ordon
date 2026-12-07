import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentFile, DEFAULT_TEAM, projectStewardRoot, type StewardPaths } from "../project/paths.js";
import { readPromptTemplate } from "./template.js";

/** boss 的内置系统提示词（规则、工作流与风格合一，始终由代码注入）。 */
export const BOSS_PROMPT = readPromptTemplate("./boss.md");

/** `/steward init` 写入 `.pi/steward/agents/boss.md` 的项目自定义补充模板。 */
export const BOSS_CUSTOM_TEMPLATE = [
	"# Boss 项目补充说明（可选）",
	"",
	"这里的内容会追加在内置 boss 提示词之后，可补充本项目的沟通风格、技术偏好或额外约定。",
].join("\n");

function readCustomPromptFile(filePath: string): string | undefined {
	try {
		const content = readFileSync(filePath, "utf8").trim();
		return content || undefined;
	} catch {
		// 文件是目录、不可读或被并发重写时忽略补充文件：
		// buildBossPrompt 每轮 before_agent_start 都跑，不能因为补充文件读不到就整体抛错。
		return undefined;
	}
}

function readBossCustomPrompt(paths?: StewardPaths): string | undefined {
	if (!paths) return undefined;
	const teamCustom = readCustomPromptFile(agentFile(paths, "boss"));
	if (teamCustom) return teamCustom;
	if (paths.teamName && paths.teamName !== DEFAULT_TEAM && paths.projectRoot) {
		return readCustomPromptFile(join(projectStewardRoot(paths.projectRoot), "agents", "boss.md"));
	}
	return undefined;
}

/**
 * 拼装 boss 的最终系统提示：内置提示词始终保留；若存在 `.pi/steward/agents/boss.md` 则追加其补充说明。
 */
export function buildBossPrompt(paths?: StewardPaths): string {
	const custom = readBossCustomPrompt(paths);
	return custom ? `${BOSS_PROMPT}\n\n## 项目补充说明\n\n${custom}` : BOSS_PROMPT;
}

/** 默认完整 boss 提示词（未配置 `.pi/steward/agents/boss.md` 时的基线）。 */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
