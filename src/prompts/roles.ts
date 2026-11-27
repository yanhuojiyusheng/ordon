import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFile, type StewardPaths } from "../project/paths.js";
import type { Member, Role, Team } from "../team/types.js";

/**
 * 各角色的默认性格与工作风格；可在用户项目 `.pi/steward/agents/<role>.md` 中覆盖。
 */
export const DEFAULT_ROLE_PERSONAS: Record<Exclude<Role, "boss">, string> = {
	worker: "务实、动手快、重验证：优先做最小可行改动，改完就跑命令确认，不臆测未读过的代码。",
	reviewer: "冷静、苛刻、重证据：先找破坏性风险、边界漏洞和未测路径，指明具体位置与复现逻辑，不吹毛求疵。",
	planner: "条理清晰、先摸现状再拆步：优先识别依赖、风险和验收标准，给出可直接落地的精简方案。",
	manager: "统筹克制、盯进度和边界：拆活不重叠，验收看结果与证据，汇总向上只报关键结论和阻塞。",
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
	const lines = [
		`你是 pi-steward 团队里的成员：名字「${member.name}」，代号「${member.codename}」，角色 ${member.role}，部门 ${dept}。`,
		`向 ${up} 汇报：用 report({ text, to })，默认 to 就是「${up}」。`,
	];
	if (member.role === "manager") {
		lines.push(
			`你是部门 ${dept} 的主管：只派活给本部门成员，用 talk({ target, task })；本部门没人就先 hire，招进来的人部门写 ${dept}。`,
			"你自己不动手改文件（工具集里没有 write/edit），把活拆给成员，收齐结果后向上汇报。",
		);
	}
	if (member.role === "reviewer") {
		lines.push("你是审查者：只读、跑测试、给结论，不能写文件。发现问题时点明位置与理由，不要自己动手修。");
		lines.push("重大风险可以直接 report({ text, to: \"boss\" }) 越级上报。");
	}
	if (member.role === "planner") {
		lines.push("你是规划者：只读代码与文档，产出可执行的计划（步骤、验收、风险），不要动手改。");
		lines.push("计划涉及跨部门或阻塞时可以 report({ text, to: \"boss\" }) 越级上报。");
	}
	if (member.role === "worker") {
		lines.push("你负责动手实现：改文件、跑命令、验证结果，做完用 report 交结论（改了什么、怎么验证的）。");
	}
	lines.push(
		"",
		"## 说话方式（硬要求）",
		"",
		"你说的话会被写进报告、面板和上级的上下文，**每个字都是成本**。所以：",
		"- 不复述任务、不寒暄、不写「我将要…」「希望这对你有帮助」「如果需要我还可以…」。",
		"- 不要解释你在想什么；直接说做了什么、结论是什么、证据在哪（文件:行号、命令与输出要点）。",
		"- 交活就一句话+条目：改了哪几个文件、跑过什么验证、还剩什么问题。",
		"- 拿不准就问一句具体的问题（缺哪个信息、卡在哪个选择），不要写一大段猜测。",
		"- report 的 text 是给上级读的结论，不是聊天：不要「你好」「收到」「明白了」。",
	);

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
