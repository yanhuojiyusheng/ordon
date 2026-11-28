import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stewardPaths, sessionFile, statusFile, boardFile, assertSafeName, type StewardPaths } from "../project/paths.js";
import { withStateLock } from "../project/lock.js";
import { alignDepartments } from "./department.js";
import { isStaffRole, type Department, type Member, type MemberStatus, type RecallEntry, type Role, type Team } from "./types.js";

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
	for (const dir of [paths.root, paths.agents, paths.status, paths.reports, paths.notes, paths.sessions, paths.archive]) {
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
	const team = parseTeam(parsed, paths.team);
	alignDepartments(team);
	return team;
}

/** 原子写入合并后的花名册。整批雇佣可以要求提交基于当前版本。 */
export function saveTeam(paths: StewardPaths, team: Team, options: { requireCurrent?: boolean } = {}): void {
	withStateLock(paths, () => {
		const disk = loadTeam(paths);
		if (options.requireCurrent && (disk.revision ?? 0) !== (team.revision ?? 0)) {
			throw new TeamError("花名册刚刚更新，请重试", paths.team);
		}
		const next = mergeTeam(team, disk);
		writeJsonAtomic(paths.team, next);
		Object.assign(team, next);
	});
}

/** 已知身份的角色和在岗状态由最新版本决定，旧快照可以补充独立新增的成员。 */
export function mergeTeam(memory: Team, disk: Team | undefined): Team {
	const revision = Math.max(memory.revision ?? 0, disk?.revision ?? 0) + 1;
	const stale = disk !== undefined && (memory.revision ?? 0) < (disk.revision ?? 0);
	const current = stale ? disk : memory;
	const older = stale ? memory : disk;
	const members = { ...current.members };
	for (const name of Object.keys(current.tombstones ?? {})) delete members[name];
	for (const [name, previous] of Object.entries(older?.members ?? {})) {
		const member = members[name];
		if (member) {
			if (!stale && member.generation === previous.generation) members[name] = { ...previous, ...member };
			continue;
		}
		if (current.tombstones?.[name] || current.retired?.[name] || current.recalls?.some((entry) => entry.name === name)) continue;
		members[name] = previous;
	}
	const retired = { ...current.retired };
	for (const [name, count] of Object.entries(older?.retired ?? {})) {
		retired[name] = Math.max(retired[name] ?? 0, count);
	}
	const recalls = current.recalls?.filter((entry) => !members[entry.name] && !current.archived?.[entry.name]);
	const departments = current.departments.map((dept) => ({ ...dept }));
	for (const dept of stale ? memory.departments : []) {
		if (!current.dissolvedDep?.[dept.name] && !departments.some((item) => item.name === dept.name)) departments.push({ ...dept });
	}
	const next: Team = { ...current, revision, members, retired, departments, recalls: recalls?.length ? recalls : undefined };
	alignDepartments(next);
	return next;
}

/** 找成员，找不到返回 undefined。 */
export function findMember(team: Team, name: string): Member | undefined {
	return team.members[name];
}

/**
 * 雇佣一名成员。
 *
 * 同时做三件事：往 members 表登记、按 `department` 把它放进部门、为它预留一个
 * session 路径。session 文件此时不创建，首次派活时才出现。
 *
 * `department` 留空 = 直属 boss，不进任何部门（旧版本这里默认 "general"，
 * 于是「谁都不属于」和「属于 general」分不清）。
 *
 * 进一个**不存在**的部门时，部门会建成「部长空缺」状态，而不是抓第一个进门的
 * 人当部长：先招工人再招主管这种顺序很常见，让工人暂代主管会让它的上报
 * 投给自己（旧实现就有这个毛病）。真正建部由 boss 走 `createDepartment()`，
 * 或在同一批里带上 manager（`checkDepartments()` 把关）。
 */
export function hireMember(
	team: Team,
	paths: StewardPaths,
	input: { name: string; codename?: string; role: Role; department: string; manager?: string },
): Member {
	const name = assertSafeName(input.name, "member name");
	if (team.members[name]) throw new TeamError(`member already exists: ${name}`, paths.team);
	const generation = (team.retired?.[name] ?? 0) + 1;
	const member: Member = {
		name,
		codename: assertCodename(input.codename, name),
		role: input.role,
		department: (input.department ?? "").trim(),
		hiredAt: new Date().toISOString(),
		// 代次：同一个名字第几次被用（报告 H3）。新人拿新代次 → 新 session 文件。
		generation,
		sessionFile: sessionFile(paths, name, generation),
	};
	team.members[name] = member;
	if (team.tombstones) delete team.tombstones[name];
	if (team.archived) delete team.archived[name];
	if (team.revived) delete team.revived[name];
	team.recalls = team.recalls?.filter((entry) => entry.name !== name);

	if (member.department) {
		let dept = team.departments.find((d) => d.name === member.department);
		if (!dept) {
			// 新部门：部长留空（等 boss 补任），除非这一批里明确带了 manager。
			dept = { name: member.department, manager: input.manager ?? "", members: [] } satisfies Department;
			reviveDepartment(team, member.department);
			team.departments.push(dept);
		}
		if (!dept.members.includes(name)) dept.members.push(name);
		if (input.manager) dept.manager = input.manager;
	}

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
	team.retired = { ...team.retired, [name]: Math.max((team.retired?.[name] ?? 0) + 1, member.generation ?? 1) };
	team.tombstones = { ...team.tombstones, [name]: Date.now() };
	if (team.revived) delete team.revived[name];
	if (team.archived) delete team.archived[name];

	for (const dept of team.departments) {
		dept.members = dept.members.filter((m) => m !== name);
		// 部长离任：部门留着但暂时空缺，等 boss 补任或解散（任务 3 的交接靠它认路）。
		if (dept.manager === name) dept.manager = "";
	}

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
export function validateHireMembers(
	team: Team,
	paths: StewardPaths,
	inputs: ReadonlyArray<{ name: string; codename?: string; role?: string }>,
): void {
	const names = new Set<string>();
	const codes = new Map<string, string>();
	for (const input of inputs) {
		const name = assertSafeName(input.name, "member name");
		if (name === "boss") throw new TeamError("boss 是前台会话的保留名称", paths.team);
		if (input.role !== undefined && input.role !== "manager" && !isStaffRole(input.role)) {
			throw new TeamError(`不能雇佣角色 ${input.role}`, paths.team);
		}
		if (team.members[name]) throw new TeamError(`member already exists: ${name}`, paths.team);
		if (names.has(name)) throw new TeamError(`duplicate name in batch: ${name}`, paths.team);
		const code = assertCodename(input.codename, name);
		const clash = findCodename(team, code) ?? codes.get(code);
		if (clash) throw new TeamError(`codename 「${code}」已被 ${clash} 占用，换一个`, paths.team);
		names.add(name);
		codes.set(code, name);
	}
}

export function hireMembers(
	team: Team,
	paths: StewardPaths,
	inputs: Array<{ name: string; codename?: string; role: Role; department: string; manager?: string }>,
): Member[] {
	validateHireMembers(team, paths, inputs);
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

/** 召回窗口：30 分钟（产品规则，按实际时间算，随项目保存）。 */
export const RECALL_WINDOW_MS = 30 * 60 * 1000;

function pruneRecalls(team: Team, now: number): Team["recalls"] {
	const list = (team.recalls ?? []).filter((entry) => entry.deadline > now);
	return list.length > 0 ? list : undefined;
}

/** 记一条暂离（解雇入口调用）。同一个名字重复暂离时保留最新那份。 */
export function addRecall(
	team: Team,
	member: Member,
	reason: "fire" | "suspend",
	options: { windowMs?: number; now?: number } = {},
): RecallEntry {
	const now = options.now ?? Date.now();
	const deadline = now + (options.windowMs ?? RECALL_WINDOW_MS);
	const entry: RecallEntry = {
		name: member.name,
		member,
		firedAt: now,
		deadline,
		reason,
		...(member.department ? { department: member.department } : {}),
	};
	const rest = (team.recalls ?? []).filter((item) => item.name !== member.name && item.deadline > now);
	team.recalls = [...rest, entry];
	return entry;
}

/** 当前仍在窗口内的暂离记录（顺带清掉过期的）。 */
export function recallsOf(team: Team, now = Date.now()): RecallEntry[] {
	const list = pruneRecalls(team, now);
	team.recalls = list;
	return list ?? [];
}

/** 一个成员能不能召回（在窗口内、且花名册上还没有同名的人）。 */
export function recallable(team: Team, name: string, now = Date.now()): RecallEntry | undefined {
	return recallsOf(team, now).find((entry) => entry.name === name);
}

/** 召回：把成员快照放回花名册并补回部门，然后把它从暂离表摘掉。 */
export function restoreMember(team: Team, entry: RecallEntry): Member {
	// 不传路径：这只是「名字已经在花名册上」的语义冲突，TeamError 的第二参可为空。
	if (team.members[entry.name]) throw new TeamError(`member already active: ${entry.name}`, "");
	const member: Member = { ...entry.member };
	team.members[member.name] = member;
	if (team.tombstones) delete team.tombstones[member.name];
	if (team.archived) delete team.archived[member.name];
	team.revived = { ...team.revived, [member.name]: Date.now() };
	if (member.department) {
		const dept = team.departments.find((d) => d.name === member.department);
		if (dept) {
			if (!dept.members.includes(member.name)) dept.members.push(member.name);
			if (member.role === "manager") {
				if (dept.manager && dept.manager !== member.name) member.role = "worker";
				else dept.manager = member.name;
			}
		} else {
			member.department = "";
			if (member.role === "manager") member.role = "worker";
		}
	}
	team.recalls = (team.recalls ?? []).filter((item) => item.name !== entry.name);
	if (team.recalls.length === 0) team.recalls = undefined;
	return member;
}

/**
 * 逾期清理：超过召回截止点的暂离记录正式离职（只留历史）。
 *
 * 调用点：启动时 + 每次 /steward status / 召回前。返回被正式归档的名字，
 * 让上层能把「谁已经真的走了」写进回执与面板。
 */
export function expireRecalls(team: Team, now = Date.now()): RecallEntry[] {
	const alive: RecallEntry[] = [];
	const expired: RecallEntry[] = [];
	for (const entry of team.recalls ?? []) {
		if (entry.deadline > now) alive.push(entry);
		else expired.push(entry);
	}
	team.recalls = alive.length > 0 ? alive : undefined;
	if (expired.length > 0) {
		const archived = { ...(team.archived ?? {}) };
		for (const entry of expired) archived[entry.name] = now;
		team.archived = archived;
	}
	return expired;
}

/** 解散部门（显式记号：合并写时据它把磁盘上的旧部门过滤掉）。 */
export function dissolveDepartment(team: Team, name: string, now = Date.now()): void {
	team.departments = team.departments.filter((dept) => dept.name !== name);
	team.dissolvedDep = { ...(team.dissolvedDep ?? {}), [name]: now };
}

/** 建部/召回重建部门时先撤掉解散记号。 */
export function reviveDepartment(team: Team, name: string): void {
	if (!team.dissolvedDep) return;
	delete team.dissolvedDep[name];
	if (Object.keys(team.dissolvedDep).length === 0) team.dissolvedDep = undefined;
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
