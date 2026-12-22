import { replaceFileAtomic } from "../project/atomic-file.js";
import { agentFile, type StewardPaths } from "../project/paths.js";
import { writeTempFileKeepingMode } from "../team/team.js";
import { ROLES, type Member, type Role, type Team } from "../team/types.js";
import { ancestorManagersOf, departmentOf, parentOf } from "../team/department.js";
import { composeOrgPrompt, readPromptTemplate } from "./template.js";
import { redactCommandSecrets } from "../workflow/report.js";
import { readRegularFileSync } from "../workflow/safe-read-file.js";

const MEMBER_BASE = readPromptTemplate("./member.md");

/** Reserved file names under the active team's `.pi/steward/teams/<name>/agents/<name>.md` owned by roles/boss, so the member addendum layer cannot cross-read roles. */
const RESERVED_ROLE_PROMPT_NAMES = new Set<string>(ROLES);

/** Built-in prompts for each role (responsibility boundary, collaboration conventions and working style in one). */
export const ROLE_PROMPTS: Record<Exclude<Role, "boss">, string> = {
	worker: readPromptTemplate("./worker.md"),
	reviewer: readPromptTemplate("./reviewer.md"),
	explorer: readPromptTemplate("./explorer.md"),
	manager: composeOrgPrompt("./manager.md", {
		goalScope: "parent",
		singleShortcutScope: "trivial 1-hop calls",
	}),
};

/**
 * The member's default direct superior:
 * - non-manager member inside a department → that department's manager (when vacant, the nearest seated ancestor manager, up to boss);
 * - the sitting manager of a sub-department → the parent department's manager (when vacant, keep going up to boss);
 * - top-level department manager or a member attached directly to boss → boss.
 *
 * When a manager seat is vacant, `deliverReport()` persists reports for that vacant department to the handover book, and they are handed off in order once a manager is seated.
 */
export function upOf(team: Team, member: Member): string {
	if (member.role === "boss") return "boss";
	for (const ancestor of ancestorManagersOf(team, member)) {
		if (ancestor.manager) return ancestor.manager.name;
	}
	return "boss";
}

/** Read the active team's `.pi/steward/teams/<name>/agents/<name>.md`; returns undefined when the file is missing, unreadable or only whitespace. */
export function readAgentPersona(paths: StewardPaths | undefined, name: string): string | undefined {
	if (!paths) return undefined;
	// Non-blocking read: a FIFO/special file at the persona path reads as no addendum instead of hanging prompt assembly.
	try {
		const content = (readRegularFileSync(agentFile(paths, name)) ?? "").trim();
		return content || undefined;
	} catch {
		// A directory, insufficient permissions or a concurrent rewrite makes the read throw; prompt assembly is a per-turn hot path, so ignoring the addendum is enough.
		return undefined;
	}
}

/** Persist the member-specific addendum to the active team's `.pi/steward/teams/<name>/agents/<name>.md` (refuses to overwrite boss or built-in role reserved files). */
export function writeMemberPersona(paths: StewardPaths, name: string, persona: string): string {
	if (RESERVED_ROLE_PROMPT_NAMES.has(name.trim().toLowerCase())) {
		throw new Error(`Refused to write a reserved role prompt file: ${name}`);
	}
	const file = agentFile(paths, name);
	// Same-directory temp file + rename: readers (per-turn prompt assembly) never see a half-written file.
	// The helper creates and owns the temp file exclusively; on rename failure only this run's file is removed; the old file's mode is preserved.
	const tmp = `${file}.${process.pid}.tmp`;
	const safePersona = redactCommandSecrets(persona.trim());
	replaceFileAtomic(tmp, file, (tmpPath) => writeTempFileKeepingMode(tmpPath, file, `${safePersona}\n`));
	return file;
}

/**
 * Compose the member system prompt (appended after the host system prompt, never overriding):
 * 1. built-in role prompt: shared member discipline + the full prompt of the matching role (cannot be overridden by files);
 * 2. optional project addendum: when the active team's `.pi/steward/teams/<name>/agents/<role>.md` or `.pi/steward/teams/<name>/agents/<name>.md` exists, append on demand (a same-name file loads once).
 */
export function rolePrompt(team: Team, member: Member, paths?: StewardPaths): string {
	const dept = departmentOf(member);
	// The first line must state the identity: which department, or attached directly to boss (task 2's acceptance point).
	// The whole sentence is assembled by code, leaving only placeholders in the template: quotes, articles and spacing are carried by each branch itself,
	// and assembly must not be pushed into templates (otherwise it renders double-space sentences like `You are a member of the "docs"  department.`).
	const where = dept ? `the "${dept}" department` : "the boss's direct staff";
	const identity = dept ? `You are a member of the "${dept}" department.` : "You are a member directly reporting to boss.";
	const up = upOf(team, member);
	const parentDept = dept ? parentOf(team, dept) : undefined;
	const upLabel = up === "boss" ? "boss" : (team.members[up]?.codename ? `${team.members[up]!.codename}(${up})` : up);
	const talkScope = member.role === "manager"
		? parentDept
			? `As the manager of the "${dept}" sub-department (under "${parentDept}"), use talk only for pure clarification and fact-checking with your direct supervisor ${upLabel}, your direct reports in this department (including managers of your direct sub-departments), parent-department colleagues, or sibling managers of the same "${parentDept}" (max 400 chars, no workflow/task-state changes; use create_wf to assign or rework workflows, finish_wf to settle/cancel, report to report).`
			: `As the manager of the "${dept}" department, use talk only for pure clarification and fact-checking with boss, your direct reports in this department (including managers of your direct sub-departments), Boss direct reports, or the sitting manager of another top-level department (max 400 chars, no workflow/task-state changes; use create_wf to assign or rework workflows, finish_wf to settle/cancel, report to report).`
		: !dept
			? "You are a member on the boss's direct staff; talk is limited to blocking single-point clarification with boss, sitting managers of top-level departments, or other directly-attached peers (max 400 chars); progress, blockers and handoffs to boss must always use report."
			: `You are a member of the "${dept}" department; talk is limited to blocking single-point clarification with colleagues and your department manager in this department, or the sitting manager of a direct sub-department; when this department's manager post is vacant you may also talk to your acting superior (possibly boss), and you must never talk boss directly otherwise (max 400 chars); progress, blockers and handoffs to your manager must always use report.`;
	const roleSection = member.role !== "boss" && Object.hasOwn(ROLE_PROMPTS, member.role)
		? `${ROLE_PROMPTS[member.role].replaceAll("{{where}}", () => where).replaceAll("{{department}}", () => dept || "none")}\n`
		: "";
	const values = {
		name: member.name,
		codename: member.codename,
		role: member.role,
		department: dept || "none",
		where,
		identity,
		up,
		talkScope,
		rolePrompt: roleSection,
	};
	const base = MEMBER_BASE.replace(
		/\{\{(name|codename|role|department|where|identity|up|talkScope|rolePrompt)\}\}/g,
		(_match, key: keyof typeof values) => values[key],
	);
	const lines = [base];

	if (member.role !== "boss") {
		const roleExtra = readAgentPersona(paths, member.role);
		if (roleExtra) {
			lines.push("", "## Role Addendum", "", roleExtra);
		}
	}

	if (!RESERVED_ROLE_PROMPT_NAMES.has(member.name.trim().toLowerCase())) {
		const memberExtra = readAgentPersona(paths, member.name);
		if (memberExtra) {
			lines.push("", "## Member Addendum", "", memberExtra);
		}
	}

	return lines.join("\n");
}
