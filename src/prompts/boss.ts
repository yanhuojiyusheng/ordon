import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentFile, projectStewardRoot, type StewardPaths } from "../project/paths.js";
import { departmentOf, membersOf } from "../team/department.js";
import { DEFAULT_CONFIG, type Team } from "../team/types.js";
import { readPromptTemplate } from "./template.js";

/** boss 的内置系统提示词（聚焦团队控制与交付把关，始终由代码注入）。 */
export const BOSS_PROMPT = readPromptTemplate("./boss.md");

/** 空团队收到 `/steward <任务>` 时按需注入的招募与建制指引。 */
export const STAFFING_EMPTY_PROMPT = readPromptTemplate("./staffing-empty.md");

/** 已有团队收到 `/steward <任务>` 时按需注入的编制评估指引模板。 */
export const STAFFING_EXISTING_TEMPLATE = readPromptTemplate("./staffing-existing.md");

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
	if (paths.projectRoot) {
		return readCustomPromptFile(join(projectStewardRoot(paths.projectRoot), "agents", "boss.md"));
	}
	return undefined;
}

/**
 * 拼装 boss 的最终系统提示：内置控制提示词始终保留；若存在 `.pi/steward/agents/boss.md` 则追加其补充说明。
 */
export function buildBossPrompt(paths?: StewardPaths): string {
	const custom = readBossCustomPrompt(paths);
	return custom ? `${BOSS_PROMPT}\n\n## 项目补充说明\n\n${custom}` : BOSS_PROMPT;
}

function applyDirectSpanThreshold(text: string, threshold?: number): string {
	if (threshold === undefined || threshold === DEFAULT_CONFIG.directSpanRemindThreshold) return text;
	if (threshold <= 0) {
		return text.replace(" / 规模或直属达 7 人", "").replace("在岗直属达 7 人或", "");
	}
	return text.replaceAll("达 7 人", `达 ${Math.floor(threshold)} 人`);
}

/**
 * 按当前花名册生成 `/steward <任务>` 单次下发的团队建制指引：
 * - 花名册为空：注入按任务难度三档招募与按职能建部的完整指引；
 * - 已有成员：概括现有直属/部门编制，引导 boss 评估新增需求是否需复用、补员或建部。
 */
export function buildTaskStaffingPrompt(
	team: Team,
	options?: { directSpanRemindThreshold?: number },
): string {
	const members = Object.values(team.members);
	if (members.length === 0) return applyDirectSpanThreshold(STAFFING_EMPTY_PROMPT, options?.directSpanRemindThreshold);

	const directMembers = members.filter((m) => !departmentOf(m));
	const roleCounts = new Map<string, number>();
	for (const m of members) {
		roleCounts.set(m.role, (roleCounts.get(m.role) ?? 0) + 1);
	}
	const roleBreakdown = [...roleCounts.entries()]
		.map(([role, count]) => `${role} ${count}`)
		.join("、");

	let summary: string;
	if (team.departments.length === 0) {
		summary = `当前团队已有 ${members.length} 名直属成员（${roleBreakdown}），尚未建立部门`;
	} else {
		const deptBriefs = team.departments.map((d) => {
			const count = membersOf(team, d.name).length;
			const mgr = d.manager ? team.members[d.manager] : undefined;
			const mgrLabel = mgr ? `部长 ${mgr.codename}` : "部长空缺";
			return `${d.name} ${count}人/${mgrLabel}`;
		});
		summary = `当前团队已有 ${members.length} 名成员（${roleBreakdown}；直属 ${directMembers.length} 人，常驻部门 ${team.departments.length} 个：${deptBriefs.join("、")}）`;
	}

	return applyDirectSpanThreshold(
		STAFFING_EXISTING_TEMPLATE.replace("{{rosterSummary}}", () => summary),
		options?.directSpanRemindThreshold,
	);
}

/** 默认完整 boss 提示词（未配置 `.pi/steward/agents/boss.md` 时的基线）。 */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
