import { join } from "node:path";
import { agentFile, projectStewardRoot, type StewardPaths } from "../project/paths.js";
import { directReportsOf, membersOf } from "../team/department.js";
import { DEFAULT_CONFIG, type Team } from "../team/types.js";
import { readRegularFileSync } from "../workflow/safe-read-file.js";
import { composeOrgPrompt, readPromptTemplate } from "./template.js";

/** Built-in boss system prompt (focused on team control and delivery gating; always injected by code). */
export const BOSS_PROMPT = composeOrgPrompt("./boss.md", {
	goalScope: "root",
	singleShortcutScope: '"boss" root or trivial 1-hop calls',
});

/** Recruitment and staffing guidance injected on demand when an empty team receives `/steward <task>`. */
export const STAFFING_EMPTY_PROMPT = readPromptTemplate("./staffing-empty.md");

/** Staffing-assessment guidance template injected on demand when an existing team receives `/steward <task>`. */
export const STAFFING_EXISTING_TEMPLATE = readPromptTemplate("./staffing-existing.md");

/** Addendum template written by `/steward init` to the active team's `.pi/steward/teams/<name>/agents/boss.md` (the project-level `.pi/steward/agents/boss.md` is the boss-only fallback). */
export const BOSS_CUSTOM_TEMPLATE = [
	"# Boss Project Addendum (optional)",
	"",
	"Content here is appended after the built-in boss prompt; use it for this project's communication style, technical preferences, or extra conventions.",
].join("\n");

function readCustomPromptFile(filePath: string): string | undefined {
	// A directory, unreadable file, FIFO placeholder or concurrent rewrite makes the addendum unusable: ignore it.
	// buildBossPrompt runs on every before_agent_start turn, so it must not throw or block just because the addendum cannot be read.
	const content = readRegularFileSync(filePath);
	if (!content) return undefined;
	return content.trim() || undefined;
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
 * Compose the boss's final system prompt: the built-in control prompt is always kept; when the active team's `.pi/steward/teams/<name>/agents/boss.md` exists (falling back to the project-level `.pi/steward/agents/boss.md`), its addendum is appended.
 */
export function buildBossPrompt(paths?: StewardPaths): string {
	const custom = readBossCustomPrompt(paths);
	return custom ? `${BOSS_PROMPT}\n\n## Project Addendum\n\n${custom}` : BOSS_PROMPT;
}

/** Each staffing guide keeps the configurable span rule on its own line so disabling it preserves all other guidance. */
export function applyDirectSpanThreshold(text: string, threshold = DEFAULT_CONFIG.directSpanRemindThreshold): string {
	const span = Math.floor(threshold);
	if (span <= 0) return text.replace(/^- \*\*Before hiring or dispatching\*\*:[^\n]*\n?/m, "");
	return text.replace(/\d+\+ direct reports/, `${span}+ direct reports`);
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

	const directMembers = directReportsOf(team, "boss");
	const roleCounts = new Map<string, number>();
	for (const m of members) {
		roleCounts.set(m.role, (roleCounts.get(m.role) ?? 0) + 1);
	}
	const roleBreakdown = [...roleCounts.entries()]
		.map(([role, count]) => `${role} ${count}`)
		.join(", ");

	const pools = team.pools ?? [];
	const poolPart =
		pools.length > 0
			? `; ${pools.length} ${pools.length === 1 ? "pool" : "pools"}: ${pools
					.map((p) => {
						const liveCount = p.members.filter((name) => Boolean(team.members[name])).length;
						const tag = p.temporary ? " [temp]" : "";
						const scopeTag = p.department ? ` in ${p.department}` : "";
						return `${p.name}${tag} (${liveCount} ${p.role}${scopeTag})`;
					})
					.join(", ")}`
			: "";

	let summary: string;
	if (team.departments.length === 0) {
		summary = `The team currently has ${members.length} direct members (${roleBreakdown}); no departments yet${poolPart}`;
	} else {
		const deptBriefs = team.departments.map((d) => {
			const count = membersOf(team, d.name).length;
			const mgr = d.manager ? team.members[d.manager] : undefined;
			const mgrLabel = mgr ? `manager ${mgr.codename}` : "manager vacant";
			const tag = d.temporary ? "[temp] " : "";
			return `${d.name} ${tag}${count} members / ${mgrLabel}`;
		});
		const standingCount = team.departments.filter((d) => !d.temporary).length;
		const tempCount = team.departments.length - standingCount;
		const deptCountLabel =
			tempCount === 0
				? `${standingCount} standing departments`
				: standingCount === 0
					? `${tempCount} temporary departments`
					: `${standingCount} standing / ${tempCount} temporary departments`;
		summary = `The team currently has ${members.length} members (${roleBreakdown}; ${directMembers.length} direct reports including top-level managers, ${deptCountLabel}: ${deptBriefs.join(", ")}${poolPart})`;
	}

	return applyDirectSpanThreshold(
		STAFFING_EXISTING_TEMPLATE,
		options?.directSpanRemindThreshold,
	).replace("{{rosterSummary}}", () => summary);
}

/** Default full boss prompt (the baseline when neither the team nor the project-level addendum is configured). */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
