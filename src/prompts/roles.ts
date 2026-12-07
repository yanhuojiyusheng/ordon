import { readFileSync } from "node:fs";
import { replaceFileAtomic } from "../project/atomic-file.js";
import { agentFile, type StewardPaths } from "../project/paths.js";
import { writeTempFileKeepingMode } from "../team/team.js";
import type { Member, Role, Team } from "../team/types.js";
import { ancestorManagersOf, departmentOf, parentOf } from "../team/department.js";
import { readPromptTemplate } from "./template.js";

const MEMBER_BASE = readPromptTemplate("./member.md");

/** `.pi/steward/agents/<name>.md` 中归角色/boss 占用的保留文件名，不能被成员补充层跨角色误读。 */
const RESERVED_ROLE_PROMPT_NAMES = new Set(["boss", "manager", "worker", "reviewer", "planner"]);

/** 各角色的内置提示词（职责边界、协作约定与工作风格合一）。 */
export const ROLE_PROMPTS: Record<Exclude<Role, "boss">, string> = {
	worker: readPromptTemplate("./worker.md"),
	reviewer: readPromptTemplate("./reviewer.md"),
	planner: readPromptTemplate("./planner.md"),
	manager: readPromptTemplate("./manager.md"),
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
		// 目录、权限不足或并发重写都会让读取抛错；提示词拼装是每轮热路径，忽略补充文件即可。
		return undefined;
	}
}

/** 将成员专属补充落盘到 `.pi/steward/agents/<name>.md`（禁止覆写 boss 或内置角色保留文件）。 */
export function writeMemberPersona(paths: StewardPaths, name: string, persona: string): string {
	if (RESERVED_ROLE_PROMPT_NAMES.has(name.trim().toLowerCase())) {
		throw new Error(`拒绝写入保留角色提示词文件：${name}`);
	}
	const file = agentFile(paths, name);
	// 同目录临时文件 + rename：读者（每轮提示词拼装）不会读到写了一半的文件。
	// 临时文件由 helper 独占创建并拥有，rename 失败时只清掉本次这份；沿用旧文件权限。
	const tmp = `${file}.${process.pid}.tmp`;
	replaceFileAtomic(tmp, file, (tmpPath) => writeTempFileKeepingMode(tmpPath, file, `${persona.trim()}\n`));
	return file;
}

/**
 * 拼装成员系统提示（追加到宿主 system prompt 后面，不覆盖）：
 * 1. 内置角色提示词：成员共用纪律 + 对应角色完整提示词（不可被文件覆盖）；
 * 2. 可选项目补充：若 `.pi/steward/agents/<role>.md` 或 `.pi/steward/agents/<name>.md` 存在则按需追加（同名只加载一次）。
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
			? `你作为「${dept}」（隶属「${parentDept}」）子部门部长，talk 仅限对直属上级 ${upLabel}、本部门直属下属（含直接子部门部长）或同属「${parentDept}」的兄弟部长做纯沟通纠偏与事实澄清（限 400 字内，不动工单状态；打回返工用 rework_task，派活用 create_task，结单用 finish_task，汇报用 report）。`
			: `你作为「${dept}」部长，talk 仅限对 boss、本部门直属下属（含直接子部门部长）或其他一级部门现任部长做纯沟通纠偏与事实澄清（限 400 字内，不动工单状态；打回返工用 rework_task，派活用 create_task，结单用 finish_task，汇报用 report）。`
		: !dept
			? "你是 boss 直属成员，talk 仅限对 boss、各一级部门现任部长或其他直属同事做阻断性单点澄清（限 400 字内）；向 boss 汇报进展、阻塞或交卷一律用 report。"
			: `你是「${dept}」部门成员，talk 仅限对本部门同事及本部门部长做阻断性单点澄清（严禁直接 talk boss，限 400 字内）；向部长汇报进展、阻塞或交卷一律用 report。`;
	const roleSection = member.role !== "boss" && Object.hasOwn(ROLE_PROMPTS, member.role)
		? `${ROLE_PROMPTS[member.role].replaceAll("{{where}}", () => where).replaceAll("{{department}}", () => dept || "无")}\n`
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
			lines.push("", "## 角色补充", "", roleExtra);
		}
	}

	if (!RESERVED_ROLE_PROMPT_NAMES.has(member.name.trim().toLowerCase())) {
		const memberExtra = readAgentPersona(paths, member.name);
		if (memberExtra) {
			lines.push("", "## 成员补充", "", memberExtra);
		}
	}

	return lines.join("\n");
}
