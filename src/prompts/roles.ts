import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFile, type StewardPaths } from "../project/paths.js";
import type { Member, Role, Team } from "../team/types.js";
import { departmentBy, departmentOf } from "../team/department.js";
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

/**
 * 成员的默认直属上级：部门有主管则报给主管，否则直报 boss。
 *
 * 部长空缺（原部长已离任、还没补任）时也返回 "boss" —— 报告不会掉进空洞：
 * `deliverReport()` 会把面向该部门的汇报落盘，补任后按序交接（`src/workflow/handover.ts`）。
 */
export function upOf(team: Team, member: Member): string {
	if (member.role === "manager" || member.role === "boss") return "boss";
	const dept = departmentBy(team, departmentOf(member));
	return dept?.manager || "boss";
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
	const dept = departmentOf(member);
	// 首行必须说清身份：在哪个部门，或者直属 boss（任务 2 的验收点）。
	// 整句由代码拼，模板里只留占位：中文的「部门」「直属」前后空格很难统一，
	// 让每个分支自己带空格就会拼出「你是boss 直属的成员。」这种句子。
	const where = dept ? `「${dept}」部门` : "boss 直属";
	const identity = dept ? `你是「${dept}」部门的成员。` : "你是 boss 直属的成员。";
	const up = upOf(team, member);
	const talkScope = member.role === "manager"
		? `你作为「${dept}」部长，可与 boss、本部门所有成员以及其他部门现任部长用 talk 交流（不建工单）；正式派活用 create_task，验收结单用 finish_task。`
		: !dept
			? "你是 boss 直属成员，可与 boss、各部门现任部长及其他直属同事用 talk 交流（不建工单）；你没有 create_task / finish_task 权限。"
			: `你是「${dept}」部门成员，只能与本部门同事及本部门部长用 talk 交流，严禁直接 talk boss；向上级汇报或交卷请用 report。`;
	const roleRules = member.role !== "boss" && Object.hasOwn(ROLE_RULES, member.role)
		? `${ROLE_RULES[member.role].replaceAll("{{where}}", () => where).replaceAll("{{department}}", () => dept || "无")}\n`
		: "";
	const values = {
		name: member.name,
		codename: member.codename,
		role: member.role,
		department: dept || "无",
		where,
		identity,
		up,
		talkScope,
		roleRules,
	};
	const rules = MEMBER_RULES.replace(
		/\{\{(name|codename|role|department|where|identity|up|talkScope|roleRules)\}\}/g,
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
