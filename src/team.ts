import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stewardPaths, sessionFile, statusFile, boardFile, assertSafeName, type StewardPaths } from "./paths.js";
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
	return { version: 1, createdAt: new Date().toISOString(), root, departments: [], members: {} };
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

/** 写花名册。 */
export function saveTeam(paths: StewardPaths, team: Team): void {
	writeJsonAtomic(paths.team, team);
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
		codename: input.codename?.trim() || name,
		role: input.role,
		department: input.department,
		hiredAt: new Date().toISOString(),
		sessionFile: sessionFile(paths, name),
	};
	team.members[name] = member;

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
 * 保留是为了让他日同名重招时还能接上旧上下文。
 */
export function fireMember(team: Team, paths: StewardPaths, name: string): Member {
	assertSafeName(name, "member name");
	const member = team.members[name];
	if (!member) throw new TeamError(`unknown member: ${name}`, paths.team);
	delete team.members[name];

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
