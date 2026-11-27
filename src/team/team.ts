import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stewardPaths, sessionFile, statusFile, boardFile, assertSafeName, type StewardPaths } from "../project/paths.js";
import type { Department, Member, MemberStatus, Role, Team } from "./types.js";

/** team.json 结构不合法时抛出。 */
export class TeamError extends Error {
	constructor(
		message: string,
		readonly path: string,
	) {
		super(`${message} (${path})`);
		this.name = "TeamError";
	}
}

/** 建目录，幂等。 */
export function ensureDirs(paths: StewardPaths): void {
	for (const dir of [paths.root, paths.agents, paths.status, paths.reports, paths.notes, paths.sessions]) {
		mkdirSync(dir, { recursive: true });
	}
	// 共享黑板：空文件即可，boss 第一次写时再填内容。
	if (!existsSync(boardFile(paths))) writeFileSync(boardFile(paths), "", "utf8");
}

/** 写文件：先写临时文件再 rename，避免读到半个 JSON。 */
export function writeJsonAtomic(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyTeam(root: string): Team {
	return {
		version: 1,
		createdAt: new Date().toISOString(),
		root,
		departments: [],
		members: {},
		retired: {},
		tombstones: {},
		revision: 0,
	};
}

function parseTeam(raw: unknown, path: string): Team {
	if (!isRecord(raw)) throw new TeamError("team.json must be an object", path);
	if (!Array.isArray(raw.departments)) throw new TeamError("team.json: departments must be an array", path);
	if (!isRecord(raw.members)) throw new TeamError("team.json: members must be an object", path);
	return raw as unknown as Team;
}

/** 读取花名册；文件不存在时返回空团队。 */
export function loadTeam(paths: StewardPaths): Team {
	let text: string;
	try {
		text = readFileSync(paths.team, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyTeam(dirname(paths.root));
		throw new TeamError(`cannot read team.json: ${(error as Error).message}`, paths.team);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new TeamError(`invalid JSON in team.json: ${(error as Error).message}`, paths.team);
	}
	return parseTeam(parsed, paths.team);
}

/**
 * 写花名册（报告 M6：带版本号，且**合并磁盘上更新的那份**）。
 *
 * 以前是「内存里的整份 team 直接覆盖磁盘」：前台刚把自己那份（缺 rack 侧改动）
 * 写下去，另一边刚写进去的用量/成员就没了。
 * 现在 saveTeam 做三件事：
 *   1) 落盘前重读磁盘（它可能比内存新）；
 *   2) 成员的并集：只在磁盘上有的（别人刚招的）保留，只在内存里有的（我刚招的）也保留；
 *      两边都有的，以**磁盘**为准——对方最后写的那份才是用户的真实状态；
 *   3) revision 取两边最大值 +1，并写回 `team`，方便调用方判断有没有人抢写。
 */
export function saveTeam(paths: StewardPaths, team: Team): void {
	let disk: Team | undefined;
	try {
		disk = loadTeam(paths);
	} catch {
		// 磁盘坏了/不存在：就以内存为准（别让一次坏的写盘把内存也带崩）。
		disk = undefined;
	}
	const next = mergeTeam(team, disk);
	writeJsonAtomic(paths.team, next);
	team.members = next.members;
	team.departments = next.departments;
	team.retired = next.retired;
	team.revision = next.revision;
}

/** 合并两份花名册：成员并集，磁盘优先；revision 递增（报告 M6）。 */
export function mergeTeam(memory: Team, disk: Team | undefined): Team {
	const revision = Math.max(memory.revision ?? 0, disk?.revision ?? 0) + 1;
	if (!disk) return { ...memory, revision };
	// 成员并集：
	// - 只在磁盘上 → 别人刚招的，保留；
	// - 只在内存里 → 我刚招的 / 磁盘上刚被删掉的（fire），保留内存里的决定；
	// - 两边都有 → 以磁盘为准再叠上内存的字段（用量是对方最后写的，不能丢）。
	// 注意不能反过来「内存优先」：那样一次旧写入就会把别人刚招的人抹掉（M6）。
	const members: Team["members"] = {};
	for (const [name, member] of Object.entries(memory.members)) members[name] = member;
	for (const [name, member] of Object.entries(disk.members)) {
		const mine = members[name];
		members[name] = mine ? { ...mine, ...member } : member;
	}
	// 解雇是显式的：只有墓碑能让人消失，否则「内存里没有」可能只是拿着旧快照（M6）。
	const tombstones = { ...(disk.tombstones ?? {}), ...(memory.tombstones ?? {}) };
	for (const name of Object.keys(tombstones)) delete members[name];
	const departments = disk.departments.length >= memory.departments.length ? disk.departments : memory.departments;
	return {
		...disk,
		members,
		departments,
		tombstones,
		retired: { ...(memory.retired ?? {}), ...(disk.retired ?? {}) },
		revision,
	};
}

/** 找成员，找不到返回 undefined。 */
export function findMember(team: Team, name: string): Member | undefined {
	return team.members[name];
}

/**
 * 雇佣一名成员。
 *
 * 同时做三件事：往 members 表登记、把它加进部门（部门不存在就建一个以 manager
 * 命名的部门）、为它预留一个 session 路径。session 文件此时不创建，首次派活时才出现。
 */
export function hireMember(
	team: Team,
	paths: StewardPaths,
	input: { name: string; codename?: string; role: Role; department: string; manager?: string },
): Member {
	const name = assertSafeName(input.name, "member name");
	if (team.members[name]) throw new TeamError(`member already exists: ${name}`, paths.team);

	const member: Member = {
		name,
		codename: assertCodename(input.codename, name),
		role: input.role,
		department: input.department,
		hiredAt: new Date().toISOString(),
		// 代次：同一个名字第几次被用（报告 H3）。新人拿新代次 → 新 session 文件。
		generation: (team.retired?.[name] ?? 0) + 1,
		sessionFile: sessionFile(paths, name, (team.retired?.[name] ?? 0) + 1),
	};
	team.members[name] = member;
	if (team.tombstones) delete team.tombstones[name];

	let dept = team.departments.find((d) => d.name === input.department);
	if (!dept) {
		dept = {
			name: input.department,
			manager: input.manager ?? name,
			members: [name],
		} satisfies Department;
		team.departments.push(dept);
	} else if (!dept.members.includes(name)) {
		dept.members.push(name);
	}
	if (input.manager) dept.manager = input.manager;

	return member;
}

/**
 * 解雇一名成员：从 members 表与所属部门移除，但**保留 session 文件**。
 * 保留是为了 audit：历史记录还在磁盘上，同一个名字再招一次是**新的人**。
 *
 * 为什么这里要把代次 +1（报告 H3）：成员的名字既是 id 也是会话文件名，
 * 解雇后同名重招会拿到同一份 session，于是新人继承了旧人的上下文/权限，
 * rack 里那条旧 session 也还在（`spawnSession` 看见同名就直接 `resumed: true`）。
 * 代次是「这个名字现在第几次被用」，前台/rack/session 全部按它分区。
 */
export function fireMember(team: Team, paths: StewardPaths, name: string): Member {
	assertSafeName(name, "member name");
	const member = team.members[name];
	if (!member) throw new TeamError(`unknown member: ${name}`, paths.team);
	delete team.members[name];
	// 名字留在 retired 里：重招时据此知道要换新建会话，而不是接旧账。
	team.retired = { ...(team.retired ?? {}), [name]: (team.retired?.[name] ?? 0) + 1 };
	// 墓碑：合并花名册时据此把「磁盘上还留着的人」判死（不然刚开掉的人会复活）。
	team.tombstones = { ...(team.tombstones ?? {}), [name]: Date.now() };

	for (const dept of team.departments) {
		dept.members = dept.members.filter((m) => m !== name);
		// 主管被解雇时，部门暂时无主管，由 boss 之后补任。
		if (dept.manager === name) dept.manager = "";
	}
	team.departments = team.departments.filter((d) => d.members.length > 0 || d.manager !== "");

	// 状态文件是运行痕迹，跟着花名册一起清；session 文件保留。
	const status = statusFile(paths, name);
	if (existsSync(status)) {
		try {
			writeFileSync(status, "", "utf8");
		} catch {
			// 清理失败不影响解雇本身。
		}
	}
	return member;
}

/**
 * 批量雇佣。先把整批跑完校验（重名/代码码冲突），任何一条不合法就整批不落盘——
 * 半批人上了花名册比整批失败更难收拾。
 */
export function hireMembers(
	team: Team,
	paths: StewardPaths,
	inputs: Array<{ name: string; codename?: string; role: Role; department: string; manager?: string }>,
): Member[] {
	const planned = new Map<string, string>();
	for (const input of inputs) {
		const name = assertSafeName(input.name, "member name");
		if (team.members[name]) throw new TeamError(`member already exists: ${name}`, paths.team);
		if (planned.has(name)) throw new TeamError(`duplicate name in batch: ${name}`, paths.team);
		const code = assertCodename(input.codename, name);
		const clash = findCodename(team, code) ?? [...planned.entries()].find(([, c]) => c === code)?.[0];
		if (clash) throw new TeamError(`codename 「${code}」已被 ${clash} 占用，换一个`, paths.team);
		planned.set(name, code);
	}
	return inputs.map((input) => hireMember(team, paths, input));
}

/** 按 codename 反查成员名。 */
export function findCodename(team: Team, codename: string): string | undefined {
	for (const member of Object.values(team.members)) {
		if (member.codename === codename) return member.name;
	}
	return undefined;
}

/** 批量解雇；任何一个名字不存在就整批不执行（避免「开除一半」的半成品状态）。 */
export function fireMembers(team: Team, paths: StewardPaths, names: string[]): Member[] {
	for (const name of names) {
		assertSafeName(name, "member name");
		if (!team.members[name]) throw new TeamError(`unknown member: ${name}`, paths.team);
	}
	return names.map((name) => fireMember(team, paths, name));
}

/** 写成员状态文件。 */
export function setStatus(paths: StewardPaths, status: MemberStatus): void {
	assertSafeName(status.name, "member name");
	writeJsonAtomic(statusFile(paths, status.name), status);
}

/** 读成员状态；不存在时返回 undefined。 */
export function getStatus(paths: StewardPaths, name: string): MemberStatus | undefined {
	const path = statusFile(paths, assertSafeName(name, "member name"));
	try {
		return JSON.parse(readFileSync(path, "utf8")) as MemberStatus;
	} catch {
		return undefined;
	}
}

/** 读取全部现有状态文件。 */
export function listStatus(paths: StewardPaths): MemberStatus[] {
	const team = loadTeam(paths);
	return Object.keys(team.members)
		.map((name) => getStatus(paths, name))
		.filter((s): s is MemberStatus => s !== undefined);
}

/** 岗位词：这些是职位的名字，不是人的名字。 */
const POSITION_WORDS = new Set([
	"worker",
	"workers",
	"manager",
	"reviewer",
	"planner",
	"boss",
	"agent",
	"assistant",
	"helper",
	"dev",
	"devs",
	"developer",
	"docs",
	"doc",
	"fixer",
	"coder",
	"engineer",
	"tester",
	"qa",
	"writer",
	"reader",
	"member",
	"角色",
	"成员",
	"工人",
	"主管",
	"审查",
	"规划",
	"开发",
	"测试",
	"文档",
]);

/** codename 不合法时抛出（与 TeamError 分开：这是入参错误，不是文件损坏）。 */
export class CodenameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodenameError";
	}
}

/**
 * 校验 codename：它得是个「人的名字」。
 *
 * 只拦两类硬错：岗位名（docs / worker / fixer…）和空串/换行。至于「阿岩」够不够拟人，
 * 交给 boss 自己想——提示词里已经要求了，代码不必装成裁判。
 */
export function assertCodename(value: string | undefined, fallback: string): string {
	const raw = (value ?? "").trim();
	if (!raw) return fallback;
	if (/[\r\n\t]/.test(raw)) throw new CodenameError(`codename 不能包含换行或制表符: ${JSON.stringify(raw)}`);
	const flat = raw.replace(/\s+/g, "");
	if (flat.length > 24) throw new CodenameError(`codename 太长（≤24 字符）: ${raw}`);
	// 去掉尾随数字与常见后缀再比一次：worker1 / docs-bot / fixer_x 同样是岗位名。
	const stripped = flat
		.toLowerCase()
		.replace(/[-_ .]?(bot|ai|\d+)$/g, "")
		.replace(/[-_ .]/g, "");
	if (POSITION_WORDS.has(flat.toLowerCase()) || POSITION_WORDS.has(stripped)) {
		throw new CodenameError(
			`codename 不能是岗位名（${raw}）：给它起个像人的名字，比如「阿岩」「小满」「老陈」，岗位写在 role/department 里。`,
		);
	}
	return raw;
}

/** 由 root 直接加载（便利函数）。 */
export function teamAt(root: string): { paths: StewardPaths; team: Team } {
	const paths = stewardPaths(root);
	return { paths, team: loadTeam(paths) };
}

/** 读共享黑板；不存在时返回空串。 */
export function readBoard(paths: StewardPaths): string {
	try {
		return readFileSync(boardFile(paths), "utf8");
	} catch {
		return "";
	}
}

/** 写共享黑板（boss 用）。 */
export function writeBoard(paths: StewardPaths, content: string): string {
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(boardFile(paths), content, "utf8");
	return boardFile(paths);
}
