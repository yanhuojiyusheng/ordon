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
	"# Boss Project Addendum (optional)",
	"",
	"Content here is appended after the built-in boss prompt; use it for this project's communication style, technical preferences, or extra conventions.",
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
	return custom ? `${BOSS_PROMPT}\n\n## Project Addendum\n\n${custom}` : BOSS_PROMPT;
}

/**
 * 直属规模提醒在模板里的**单一英文措辞**：模板（`staffing-*.md`）统一写成 `7+ direct reports`，
 * 于是可配置阈值只需一处数值替换（`7+` → `N+`）与一处「≤ 0 关闭」剔除。
 * 关闭时按模板里的两种句式整段剔除提醒，不留半句：
 * - `(… / 7+ direct reports)` → 剔除 ` / 7+ direct reports`；
 * - `7+ direct reports exist, … or …` → 剔除 `7+ direct reports exist, a large-scale multi-round refactor is planned, or `，余下条件仍成句。
 */
const DIRECT_SPAN_VALUE_RE = /7\+ direct reports/g;
const DIRECT_SPAN_ZERO_CUT_RE =
	/ \/ 7\+ direct reports|7\+ direct reports exist, a large-scale multi-round refactor is planned, or |7\+ direct reports exist or /g;

/** 按配置的直属规模阈值改写建制指引（默认阈值原样返回）。 */
export function applyDirectSpanThreshold(text: string, threshold?: number): string {
	if (threshold === undefined || threshold === DEFAULT_CONFIG.directSpanRemindThreshold) return text;
	const span = Math.floor(threshold);
	if (span <= 0) return text.replace(DIRECT_SPAN_ZERO_CUT_RE, "");
	return text.replace(DIRECT_SPAN_VALUE_RE, `${span}+ direct reports`);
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
		.join(", ");

	let summary: string;
	if (team.departments.length === 0) {
		summary = `The team currently has ${members.length} direct members (${roleBreakdown}); no departments yet`;
	} else {
		const deptBriefs = team.departments.map((d) => {
			const count = membersOf(team, d.name).length;
			const mgr = d.manager ? team.members[d.manager] : undefined;
			const mgrLabel = mgr ? `manager ${mgr.codename}` : "manager vacant";
			return `${d.name} ${count} members / ${mgrLabel}`;
		});
		summary = `The team currently has ${members.length} members (${roleBreakdown}; ${directMembers.length} direct, ${team.departments.length} standing departments: ${deptBriefs.join(", ")})`;
	}

	return applyDirectSpanThreshold(
		STAFFING_EXISTING_TEMPLATE.replace("{{rosterSummary}}", () => summary),
		options?.directSpanRemindThreshold,
	);
}

/** 默认完整 boss 提示词（未配置 `.pi/steward/agents/boss.md` 时的基线）。 */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
