import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { agentFile, type StewardPaths } from "../project/paths.js";
import { writeTempFileKeepingMode } from "../team/team.js";
import type { Member, Role, Team } from "../team/types.js";
import { ancestorManagersOf, departmentOf, parentOf } from "../team/department.js";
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
 * 成员的默认直属上级：
 * - 部门内非部长成员 → 本部门部长（空缺时向上找最近在岗祖先部长，直至 boss）；
 * - 现任子部门部长 → 父部门部长（空缺时继续向上找，直至 boss）；
 * - 一级部门部长或直属 boss 成员 → boss。
 *
 * 部长空缺时 `deliverReport()` 会把面向该空缺部门的汇报落盘到交接簿，补任后按序交接。
 */
export function upOf(team: Team, member: Member): string {
	if (member.role === "boss") return "boss";
	for (const ancestor of ancestorManagersOf(team, member)) {
		if (ancestor.manager) return ancestor.manager.name;
	}
	return "boss";
}

/** 读取 `.pi/steward/agents/<name>.md`；文件不存在、不可读或仅空白时返回 undefined。 */
export function readAgentPersona(paths: StewardPaths | undefined, name: string): string | undefined {
	if (!paths) return undefined;
	try {
		const content = readFileSync(agentFile(paths, name), "utf8").trim();
		return content || undefined;
	} catch {
		// 目录、权限不足或并发重写都会让读取抛错；提示词拼装是每轮热路径，退回默认人设即可。
		return undefined;
	}
}

/** 将成员专属人设落盘到 `.pi/steward/agents/<name>.md`。 */
export function writeMemberPersona(paths: StewardPaths, name: string, persona: string): string {
	mkdirSync(paths.agents, { recursive: true });
	const file = agentFile(paths, name);
	// 同目录临时文件 + rename：读者（每轮提示词拼装）不会读到写了一半的人设。
	const tmp = `${file}.${process.pid}.tmp`;
	writeTempFileKeepingMode(tmp, file, `${persona.trim()}\n`);
	renameSync(tmp, file);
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
	const parentDept = dept ? parentOf(team, dept) : undefined;
	const upLabel = up === "boss" ? "boss" : (team.members[up]?.codename ? `${team.members[up]!.codename}(${up})` : up);
	const talkScope = member.role === "manager"
		? parentDept
			? `你作为「${dept}」（隶属「${parentDept}」）子部门部长，talk 仅限对直属上级 ${upLabel}、本部门直属下属（含直接子部门部长）或同属「${parentDept}」的兄弟部长做在途纠偏、阻断澄清或传 taskId 打回返工（限 400 字内，禁催进度、禁贴代码/日志、禁发「收到/好的」礼貌回执）；正式派活用 create_task（优先派给直属，严禁跨级），验收结单用 finish_task，向上汇报用 report。`
			: `你作为「${dept}」部长，talk 仅限对 boss、本部门直属下属（含直接子部门部长）或其他一级部门现任部长做在途纠偏、阻断澄清或传 taskId 打回返工（限 400 字内，禁催进度、禁贴代码/日志、禁发「收到/好的」礼貌回执）；正式派活用 create_task（优先派给直属，严禁跨级），验收结单用 finish_task，向上汇报用 report。`
		: !dept
			? "你是 boss 直属成员，talk 仅限对 boss、各一级部门现任部长或其他直属同事做阻断性单点澄清（限 400 字内，禁贴代码/日志、禁发「收到/好的」礼貌回执）；向 boss 汇报进展、阻塞或交卷一律用 report。"
			: `你是「${dept}」部门成员，talk 仅限对本部门同事及本部门部长做阻断性单点澄清（严禁直接 talk boss，限 400 字内，禁贴代码/日志、禁发「收到/好的」礼貌回执）；向部长汇报进展、阻塞或交卷一律用 report。`;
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
