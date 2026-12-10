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
	// 整句由代码拼，模板里只留占位：引号、冠词与空格这类细节由每个分支自己带，
	// 不能把拼装拆给模板（否则会拼出 `You are a member of the "docs"  department.` 这类双空格句）。
	const where = dept ? `the "${dept}" department` : "the boss's direct staff";
	const identity = dept ? `You are a member of the "${dept}" department.` : "You are a member directly reporting to boss.";
	const up = upOf(team, member);
	const parentDept = dept ? parentOf(team, dept) : undefined;
	const upLabel = up === "boss" ? "boss" : (team.members[up]?.codename ? `${team.members[up]!.codename}(${up})` : up);
	const talkScope = member.role === "manager"
		? parentDept
			? `As the manager of the "${dept}" sub-department (under "${parentDept}"), use talk only for pure clarification and fact-checking with your direct supervisor ${upLabel}, your direct reports in this department (including managers of your direct sub-departments), or sibling managers of the same "${parentDept}" (max 400 chars, no task-state changes; use rework_task for rework, create_task to assign work, finish_task to close a task, report to report).`
			: `As the manager of the "${dept}" department, use talk only for pure clarification and fact-checking with boss, your direct reports in this department (including managers of your direct sub-departments), or the sitting manager of another top-level department (max 400 chars, no task-state changes; use rework_task for rework, create_task to assign work, finish_task to close a task, report to report).`
		: !dept
			? "You are a member on the boss's direct staff; talk is limited to blocking single-point clarification with boss, sitting managers of top-level departments, or other directly-attached peers (max 400 chars); progress, blockers and handoffs to boss must always use report."
			: `You are a member of the "${dept}" department; talk is limited to blocking single-point clarification with colleagues and your department manager in this department (never talk boss directly, max 400 chars); progress, blockers and handoffs to your manager must always use report.`;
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
