import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentFile, projectStewardRoot, type StewardPaths } from "../project/paths.js";
import { departmentOf, membersOf } from "../team/department.js";
import { DEFAULT_CONFIG, type Team } from "../team/types.js";
import { readPromptTemplate } from "./template.js";

/** Built-in boss system prompt (focused on team control and delivery gating; always injected by code). */
export const BOSS_PROMPT = readPromptTemplate("./boss.md");

/** Recruitment and staffing guidance injected on demand when an empty team receives `/steward <task>`. */
export const STAFFING_EMPTY_PROMPT = readPromptTemplate("./staffing-empty.md");

/** Staffing-assessment guidance template injected on demand when an existing team receives `/steward <task>`. */
export const STAFFING_EXISTING_TEMPLATE = readPromptTemplate("./staffing-existing.md");

/** Project-specific addendum template written to `.pi/steward/agents/boss.md` by `/steward init`. */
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
		// A directory, unreadable file or concurrent rewrite makes the addendum unusable: ignore it.
		// buildBossPrompt runs on every before_agent_start turn, so it must not throw just because the addendum cannot be read.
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
 * Compose the boss's final system prompt: the built-in control prompt is always kept; when `.pi/steward/agents/boss.md` exists, its addendum is appended.
 */
export function buildBossPrompt(paths?: StewardPaths): string {
	const custom = readBossCustomPrompt(paths);
	return custom ? `${BOSS_PROMPT}\n\n## Project Addendum\n\n${custom}` : BOSS_PROMPT;
}

/**
 * The direct-span reminder carries a **single English wording** across the templates: `staffing-*.md` always writes `7+ direct reports`,
 * so a configurable threshold needs only one numeric substitution (`7+` → `N+`) and one `≤ 0 means off` cut.
 * When off, the whole reminder is cut following the templates' two sentence shapes, never leaving half a sentence:
 * - `(… / 7+ direct reports)` → drop ` / 7+ direct reports`;
 * - `7+ direct reports exist, … or …` → drop `7+ direct reports exist, a large-scale multi-round refactor is planned, or `, and the remaining conditions still read as a sentence.
 */
const DIRECT_SPAN_VALUE_RE = /7\+ direct reports/g;
const DIRECT_SPAN_ZERO_CUT_RE =
	/ \/ 7\+ direct reports|7\+ direct reports exist, a large-scale multi-round refactor is planned, or |7\+ direct reports exist or /g;

/** Rewrite the staffing guidance per the configured direct-span threshold (the default threshold returns the text unchanged). */
export function applyDirectSpanThreshold(text: string, threshold?: number): string {
	if (threshold === undefined || threshold === DEFAULT_CONFIG.directSpanRemindThreshold) return text;
	const span = Math.floor(threshold);
	if (span <= 0) return text.replace(DIRECT_SPAN_ZERO_CUT_RE, "");
	return text.replace(DIRECT_SPAN_VALUE_RE, `${span}+ direct reports`);
}

/**
 * Generate the one-shot team staffing guidance delivered with `/steward <task>` from the current roster:
 * - empty roster: inject the full guidance for three-tier hiring by task difficulty and functional department building;
 * - existing members: summarize the current direct/department layout and steer boss to judge whether new demand reuses, adds to, or builds a department.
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

/** Default full boss prompt (the baseline when `.pi/steward/agents/boss.md` is not configured). */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
