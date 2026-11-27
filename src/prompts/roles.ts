import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFile, type StewardPaths } from "../project/paths.js";
import type { Member, Role, Team } from "../team/types.js";
import { readPromptTemplate } from "./template.js";

const MEMBER_RULES = readPromptTemplate("./rules/member.md");
const ROLE_RULES: Record<Exclude<Role, "boss">, string> = {
	worker: readPromptTemplate("./rules/worker.md"),
	reviewer: readPromptTemplate("./rules/reviewer.md"),
	planner: readPromptTemplate("./rules/planner.md"),
	manager: readPromptTemplate("./rules/manager.md"),
};

/**
 * 各角色的默认性格与工作风格；可在用户项目 `.pi/steward/agents/<role>.md` 中覆盖。
 */
export const DEFAULT_ROLE_PERSONAS: Record<Exclude<Role, "boss">, string> = {
	worker: readPromptTemplate("./personas/worker.md"),
	reviewer: readPromptTemplate("./personas/reviewer.md"),
	planner: readPromptTemplate("./personas/planner.md"),
	manager: readPromptTemplate("./personas/manager.md"),
};

/** 成员的默认直属上级：部门有主管则报给主管，否则直报 boss。 */
export function upOf(team: Team, member: Member): string {
	if (member.role === "manager" || member.role === "boss") return "boss";
	const manager = team.departments.find((d) => d.name === (member.department || "general"))?.manager;
	return manager || "boss";
}

/** 读取 `.pi/steward/agents/<name>.md`；文件不存在或仅空白时返回 undefined。 */
export function readAgentPersona(paths: StewardPaths | undefined, name: string): string | undefined {
	if (!paths) return undefined;
	const file = agentFile(paths, name);
	if (!existsSync(file)) return undefined;
	const content = readFileSync(file, "utf8").trim();
	return content || undefined;
}

/** 将成员专属人设落盘到 `.pi/steward/agents/<name>.md`。 */
export function writeMemberPersona(paths: StewardPaths, name: string, persona: string): string {
	mkdirSync(paths.agents, { recursive: true });
	const file = agentFile(paths, name);
	writeFileSync(file, `${persona.trim()}\n`, "utf8");
	return file;
}

/**
 * 拼装成员系统提示（追加到宿主 system prompt 后面，不覆盖）：
 * 1. 硬规则层：身份、汇报链、角色工具边界、说话方式硬要求（不可被文件覆盖）；
 * 2. 角色性格层：优先读 `.pi/steward/agents/<role>.md`，否则回退默认角色性格；
 * 3. 成员人设层：若 `.pi/steward/agents/<name>.md` 存在且与角色文件不同，继续叠加。
 */
export function rolePrompt(team: Team, member: Member, paths?: StewardPaths): string {
	const dept = member.department || "general";
	const up = upOf(team, member);
	const roleRules = member.role !== "boss" && Object.hasOwn(ROLE_RULES, member.role)
		? `${ROLE_RULES[member.role].replaceAll("{{department}}", () => dept)}\n`
		: "";
	const values = {
		name: member.name,
		codename: member.codename,
		role: member.role,
		department: dept,
		up,
		roleRules,
	};
	const rules = MEMBER_RULES.replace(
		/\{\{(name|codename|role|department|up|roleRules)\}\}/g,
		(_match, key: keyof typeof values) => values[key],
	);
	const lines = [rules];

	if (member.role !== "boss") {
		const rolePersona = readAgentPersona(paths, member.role) ?? DEFAULT_ROLE_PERSONAS[member.role];
		lines.push("", "## 角色性格与风格", "", rolePersona);
	}

	if (member.name !== member.role) {
		const memberPersona = readAgentPersona(paths, member.name);
		if (memberPersona) {
			lines.push("", "## 成员人设", "", memberPersona);
		}
	}

	return lines.join("\n");
}
