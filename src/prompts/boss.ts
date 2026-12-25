import { join } from "node:path";
import { agentFile, projectStewardRoot, type StewardPaths } from "../project/paths.js";
import { readRegularFileSync } from "../workflow/safe-read-file.js";
import { applyDirectSpanThreshold, composeOrgPrompt } from "./template.js";

export { applyDirectSpanThreshold };

/** Built-in boss system prompt (focused on team control, org axioms, and delivery gating; always injected by code). */
export const BOSS_PROMPT = composeOrgPrompt("./boss.md", {
	goalScope: "root",
	singleShortcutScope: '"boss" root or standalone 1-hop calls',
});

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
 * Compose the boss's final system prompt: the built-in control prompt (with the configured direct-report span
 * threshold applied) is always kept; when the active team's `.pi/steward/teams/<name>/agents/boss.md` exists
 * (falling back to the project-level `.pi/steward/agents/boss.md`), its addendum is appended.
 */
export function buildBossPrompt(
	paths?: StewardPaths,
	options?: { directSpanRemindThreshold?: number },
): string {
	const base =
		options?.directSpanRemindThreshold === undefined
			? BOSS_PROMPT
			: applyDirectSpanThreshold(BOSS_PROMPT, options.directSpanRemindThreshold);
	const custom = readBossCustomPrompt(paths);
	return custom ? `${base}\n\n## Project Addendum\n\n${custom}` : base;
}

/** Default full boss prompt (the baseline when neither the team nor the project-level addendum is configured). */
export const DEFAULT_BOSS_PROMPT = buildBossPrompt();
