import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stewardPaths, memberSessionFile, statusFile, boardFile, departmentBoardFile, assertSafeName, type StewardPaths } from "../project/paths.js";
import { withStateLock } from "../project/lock.js";
import { replaceFileAtomic, writeFileAtomicIfAbsent } from "../project/atomic-file.js";
import { alignDepartments } from "./department.js";
import { isStaffRole, isThinkingLevel, maxUsage, THINKING_LEVELS, type Department, type Member, type MemberStatus, type MemberUsage, type RecallEntry, type Role, type Team, type ThinkingLevel } from "./types.js";

/** team.json 结构不合法时抛出。 */
export class TeamError extends Error {
	readonly path: string;

	constructor(message: string, path: string) {
		super(`${message} (${path})`);
		this.name = "TeamError";
		this.path = path;
	}
}

/** 共享黑板路径的三态：缺失 / 可用的普通文件（含指向普通文件的旧软链）/ 异常占位。 */
type BoardPathState = { kind: "missing" } | { kind: "file" } | { kind: "abnormal"; reason: string };

/**
 * 共享黑板路径的体检：一次 `lstat` 给出「缺失 / 有效 / 异常」三态判定。
 *
 * 判断依据就是初始化那条 `wx` 创建所依赖的口径，不能先 `existsSync` 再判型：两次检查之间出现坏占位
 * （目录/悬挂链接/管道）时，`existsSync=true` 会把异常当成「已有看板」静默放过。除普通文件外一律只报不修：
 * 删掉或覆写用户放在这个路径上的目录、链接不是初始化该做的事。
 */
function inspectBoardPath(file: string): BoardPathState {
	try {
		const entry = lstatSync(file, { throwIfNoEntry: false });
		if (!entry) return { kind: "missing" };
		if (entry.isSymbolicLink()) {
			// 旧黑板可能是软链：能落到普通文件就算正常看板；悬挂/指向非普通文件的链接点名告警，不删不改。
			const target = statSync(file, { throwIfNoEntry: false });
			if (!target) {
				return { kind: "abnormal", reason: "the shared board is a dangling symlink to a missing target; it is never deleted or rewritten automatically, fix the link or the target file manually" };
			}
			return target.isFile() ? { kind: "file" } : { kind: "abnormal", reason: "the shared board symlink does not point at a regular file" };
		}
		if (entry.isFile()) return { kind: "file" };
		return {
			kind: "abnormal",
			reason: entry.isDirectory()
				? "the shared board path is occupied by a directory, not a regular file (that directory is never deleted)"
				: "the shared board path is occupied by a special file (pipe/device/socket etc.), not a regular file",
		};
	} catch (error) {
		return { kind: "abnormal", reason: `cannot inspect the shared board path (${(error as Error).message})` };
	}
}

/**
 * 建目录，幂等。返回降级告警（空数组 = 全部正常）。
 *
 * 只有 `paths.root` 建不出来才抛：那是整个 steward 的状态无处落盘，起不来是对的。
 * 其余目录（agents / status / reports / notes / sessions / archive）和共享黑板的初始化
 * 失败**只降级**：以前七个目录一起裸 `mkdirSync`，`paths.status` 被占成普通文件就能让
 * `StewardRuntime` 构造函数抛 EEXIST，整个 steward 起不来（B6）。现在这类单项故障
 * 记一句人话返回，由调用方注入派活正文，让用户看见「哪块功能坏了」。
 */
export function ensureDirs(paths: StewardPaths): string[] {
	const warnings: string[] = [];
	// 状态目录致命：建不出来就直接抛。
	mkdirSync(paths.root, { recursive: true });
	const subdirs: Array<[string, string]> = [
		[paths.agents, "role prompts"],
		[paths.status, "member status"],
		[paths.reports, "task reports"],
		[paths.notes, "handover notes"],
		[paths.sessions, "member sessions"],
		[paths.archive, "suspension archive"],
		[paths.logs, "runtime logs"],
		[paths.tmp, "temp files"],
	];
	for (const [dir, what] of subdirs) {
		try {
			mkdirSync(dir, { recursive: true });
		} catch (error) {
			warnings.push(`${what} directory unusable: ${dir} (affected features degraded: ${(error as Error).message})`);
		}
	}
	// 共享黑板：空文件即可，boss 第一次写时再填内容。
	// 存在检查只是「已有看板免写」的快路径，不是正确性凭据：另一个前台完全可能在我们读到
	// 「还不存在」之后、落盘之前就写好黑板，裸 `w` 会把它的内容清空。空文件没有半写可见问题，
	// 所以用 `wx` 独占创建即可——后到者撞 EEXIST 直接让路，属正常重复启动，不产生告警。
	// 判型只看一次 `lstat` 的三态结果（不再叠 `existsSync`，否则两次检查之间出现的坏占位会被漏掉）；
	// 异常占位只报不修，异常内容 / 路径 / 原因都在告警里写清楚。
	const board = boardFile(paths);
	const state = inspectBoardPath(board);
	if (state.kind === "abnormal") {
		warnings.push(`shared board unusable: ${board} (affected features degraded: ${state.reason})`);
	} else if (state.kind === "missing") {
		try {
			writeFileSync(board, "", { flag: "wx" });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") {
				// 检查之后别人刚好占了路径：按同一判据复判——普通文件让路（正常重复启动，零告警）；
				// 目录/悬挂链接/管道等异常占位必须报出来。
				const raced = inspectBoardPath(board);
				if (raced.kind === "abnormal") {
					warnings.push(`shared board unusable: ${board} (affected features degraded: ${raced.reason})`);
				}
			} else {
				warnings.push(`shared board unusable: ${board} (affected features degraded: ${(error as Error).message})`);
			}
		}
	}
	return warnings;
}

/**
 * 写临时文件，并沿用目标文件已有的权限。
 *
 * rename 换的是新 inode，默认按 umask 取 0o644：用户手工收紧到 0o600 的黑板/账本/人设被覆盖后
 * 等于被悄悄放宽权限（R-15）。目标已存在就带原 mode 建临时文件，再 chmod 抹平 umask 的削减；
 * 目标本来不存在则保持现状（跟随 umask），不强行写死某个 mode。
 */
export function writeTempFileKeepingMode(tmp: string, target: string, data: string): void {
	// 一次 stat 取 mode（不存在时返回 undefined，不抛错）：不能拆成 existsSync + statSync，
	// 目标在两步之间被删掉时 statSync 会抛 ENOENT，把一次正常落盘变成失败。
	const stats = statSync(target, { throwIfNoEntry: false });
	if (!stats) {
		writeFileSync(tmp, data, "utf8");
		return;
	}
	const mode = stats.mode & 0o777;
	writeFileSync(tmp, data, { encoding: "utf8", mode });
	// mode 选项会被 umask 削减：只有临时文件实际权限还没对齐时才 chmod，正常入口不产生
	// 无谓的 ctime/ACL mask 变动。权限位只是副产物，chmod 失败不得把落盘整体拖成失败。
	try {
		if ((statSync(tmp).mode & 0o777) !== mode) chmodSync(tmp, mode);
	} catch {
		// 降级为「沿用不了原权限」，由上层继续 rename。
	}
}

/** 写文件：先写临时文件再 rename，避免读到半个文件；失败时不把 `*.tmp` 留在目录里。 */
export function writeTextAtomic(path: string, data: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	replaceFileAtomic(tmp, path, (tmpPath) => writeTempFileKeepingMode(tmpPath, path, data));
}

/**
 * 独占创建：目标已存在绝不覆盖（原子 `link` 的 EEXIST 判定，跨进程同时初始化也只赢一个）。
 * 返回 true 表示本次创建成功；false 表示目标已由别人建好。
 */
export function writeTextAtomicIfAbsent(path: string, data: string): boolean {
	return writeFileAtomicIfAbsent(path, (_ownedTmp, fd) => writeFileSync(fd, data, "utf8"));
}

/** 写文件：先写临时文件再 rename，避免读到半个 JSON。 */
export function writeJsonAtomic(path: string, value: unknown): void {
	writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 读盘来的「按名字查表的容器」一律 null 原型：`members["constructor"]` 拿到 `Object` 函数、
 * `["__proto__"]` 拿到原型对象，只要有一处把返回值当 Member/boss 用就会静默放行
 * （T-02z 的 `locateMember` 就是这么把真部长降成 worker 的）。
 * 只换容器，不去逐个调用点补 `Object.hasOwn` —— 后者漏一处就漏一处。
 */
export function bareRecord<T>(source: Record<string, T> | undefined): Record<string, T> {
	return Object.assign(Object.create(null) as Record<string, T>, source ?? {});
}

function emptyTeam(root: string): Team {
	return {
		version: 1,
		createdAt: new Date().toISOString(),
		root,
		departments: [],
		members: Object.create(null) as Record<string, Member>,
		retired: {},
		tombstones: {},
		revision: 0,
	};
}

/**
 * 已知岗位集合。`role` 是自由文本时，`toolsForRole()`（`src/rack/rack-protocol.ts`）会
 * 静默降级成 worker —— 而 worker 有 write / edit。`role: "review"` 这种笔误于是**拿到写权限**，
 * 同时 `rolePrompt()` 拼出来的角色规则段落是空的。这是安全向的洞，必须在读盘时就拦住。
 */
const KNOWN_ROLES: readonly Role[] = ["boss", "manager", "worker", "reviewer", "planner"];

function isRole(value: unknown): value is Role {
	return typeof value === "string" && (KNOWN_ROLES as readonly string[]).includes(value);
}

function parseUsage(value: unknown): MemberUsage | undefined {
	if (!isRecord(value)) return undefined;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	return {
		input: num(value.input),
		output: num(value.output),
		cacheRead: num(value.cacheRead),
		cacheWrite: num(value.cacheWrite),
		total: num(value.total),
	};
}

/** 可选容器字段：给了就必须是「record 的数组」或「record」，坏条目逐条跳过。 */
const RECORD_MAPS = ["retired", "tombstones", "revived", "archived", "dissolvedDep"] as const;

/** 校验一条成员记录；通过返回它，不通过返回原因（人话，进告警）。 */
function checkMember(
	name: string,
	value: unknown,
): { ok: true; member: Member; warn?: string } | { ok: false; reason: string } {
	if (!isRecord(value)) return { ok: false, reason: "not an object" };
	if (typeof value.name !== "string" || !value.name) return { ok: false, reason: "missing name" };
	// name 是 id，也是磁盘文件名与 `team.members[...]` 的键。两者不一致，从键查人就查不到。
	if (value.name !== name) return { ok: false, reason: `name "${value.name}" does not match the key "${name}"` };
	try {
		assertSafeName(value.name, "member name");
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	}
	// codename 是给人念的，中文/空格都合法，所以只要求非空字符串，不走 assertSafeName。
	if (typeof value.codename !== "string" || !value.codename.trim()) return { ok: false, reason: "missing codename" };
	let role: Role;
	let warn: string | undefined;
	if (value.role === undefined) {
		// 老数据里可能整份没写 role（那时还靠 `toolsForRole()` 的默认值兜）。
		// 按 worker 补上，但**不静默**：默认值正是「笔误也拿到写权限」的来源。
		role = "worker";
		warn = "missing role; treated as worker (legacy data)";
	} else if (isRole(value.role)) {
		role = value.role;
	} else {
		return { ok: false, reason: `unknown role=${JSON.stringify(value.role)} (only ${KNOWN_ROLES.join("/")} accepted)` };
	}
	const department = typeof value.department === "string" ? value.department : warn ? "" : undefined;
	if (department === undefined) return { ok: false, reason: "missing department" };
	// 老花名册里没有 generation 是正常的（那时还没有代次概念），当第 1 代补上；
	// 全仓到处都在用 `generation ?? 1`，这里补上才和读取端一致。
	const generation = value.generation === undefined ? 1 : value.generation;
	if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1) {
		return { ok: false, reason: `generation must be a positive integer, got ${JSON.stringify(generation)}` };
	}
	const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : undefined;
	const thinkingLevel = isThinkingLevel(value.thinkingLevel) ? value.thinkingLevel : undefined;
	const usage = parseUsage(value.usage);
	let usageWatermark: Member["usageWatermark"];
	if (isRecord(value.usageWatermark)) {
		const wmUsage = parseUsage(value.usageWatermark.usage);
		const wmCost = typeof value.usageWatermark.cost === "number" && Number.isFinite(value.usageWatermark.cost)
			? value.usageWatermark.cost
			: 0;
		if (wmUsage) usageWatermark = { usage: wmUsage, cost: wmCost };
	}
	const member: Member = {
		name: value.name,
		codename: value.codename,
		role,
		department,
		hiredAt: typeof value.hiredAt === "string" ? value.hiredAt : "",
		sessionFile: typeof value.sessionFile === "string" ? value.sessionFile : "",
		generation,
		...(typeof value.hireRequestId === "string" ? { hireRequestId: value.hireRequestId } : {}),
		...(typeof value.rack === "string" ? { rack: value.rack } : {}),
		...(model ? { model } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
		...(usage ? { usage } : {}),
		...(typeof value.cost === "number" && Number.isFinite(value.cost) ? { cost: value.cost } : {}),
		...(usageWatermark ? { usageWatermark } : {}),
		...(typeof value.totalActiveMs === "number" && Number.isFinite(value.totalActiveMs) && value.totalActiveMs >= 0
			? { totalActiveMs: value.totalActiveMs }
			: {}),
	};
	return warn ? { ok: true, member, warn } : { ok: true, member };
}

/** 校验一条暂离记录（内部成员走同一套校验：同一条路进来的，不验就照样炸）。 */
function checkRecall(value: unknown): RecallEntry | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.name !== "string" || !value.name) return undefined;
	const checked = checkMember(value.name, value.member);
	if (!checked.ok) return undefined;
	if (typeof value.firedAt !== "number" || typeof value.deadline !== "number") return undefined;
	const reason = value.reason === "suspend" ? "suspend" : "fire";
	return {
		name: value.name,
		member: checked.member,
		firedAt: value.firedAt,
		deadline: value.deadline,
		reason,
	};
}

/**
 * 解析花名册（T-02）。
 *
 * 旧实现只验外壳就 `raw as unknown as Team`，里面一个字段都没验：
 * `members: {w1: null}` 会一路带到 `alignDepartments()` 的 `team.members[dept.manager]` 上炸成裸 TypeError；
 * `departments: [null]` 同理；缺 name 的成员让 `membersOf()` 返回 `[null]`、`saveTeam` 照样写盘。
 * 这些都不是 `TeamError`，调用方（`loadTeam` 的每个读者）没法当「数据坏了」处理。
 *
 * 处置分两段，不一刀切：
 * - **整份不可解析**（外层不是对象、`members`/`departments` 形状不对）→ 抛 `TeamError`，现状不变；
 * - **单条目坏、其余好** → 跳过该条、把原因 push 进 `warnings`，花名册照常可用。
 *   一刀切抛会让一个手抖的条目把整个 steward 拦在门外（连 `/steward status` 都跑不了）。
 */
function parseTeam(raw: unknown, path: string, warnings: string[]): Team {
	if (!isRecord(raw)) throw new TeamError("team.json must be an object", path);
	if (!Array.isArray(raw.departments)) throw new TeamError("team.json: departments must be an array", path);
	if (!isRecord(raw.members)) throw new TeamError("team.json: members must be an object", path);

	if (raw.revision !== undefined && (typeof raw.revision !== "number" || !Number.isFinite(raw.revision))) {
		throw new TeamError(`team.json: revision must be a finite number, got ${JSON.stringify(raw.revision)}`, path);
	}

	const members: Record<string, Member> = Object.create(null) as Record<string, Member>;
	for (const [name, value] of Object.entries(raw.members)) {
		const checked = checkMember(name, value);
		if (!checked.ok) {
			warnings.push(`unusable roster member "${name}", skipped: ${checked.reason}`);
			continue;
		}
		if (checked.warn) warnings.push(`roster member "${name}": ${checked.warn}`);
		members[name] = checked.member;
	}

	const departments: Department[] = [];
	const seenDepartments = new Set<string>();
	raw.departments.forEach((value, index) => {
		if (!isRecord(value) || typeof value.name !== "string" || !value.name.trim()) {
			warnings.push(`unusable roster department #${index + 1}, skipped: missing name`);
			return;
		}
		// 归一化：成员侧的 departmentOf() 会 trim，部门名若不 trim 会让 departmentBy()
		// 的全等匹配失配（部长清空、成员挂空部门、上报直落 boss）。
		const name = value.name.trim();
		if (seenDepartments.has(name)) {
			warnings.push(`duplicate roster department "${name}" (#${index + 1}); the first card with that name is kept`);
			return;
		}
		seenDepartments.add(name);
		// manager / members 由 alignDepartments() 按成员表重算，这里只保证形状对。
		const parent = typeof value.parent === "string" && value.parent.trim() ? value.parent.trim() : undefined;
		departments.push({
			name,
			manager: typeof value.manager === "string" ? value.manager : "",
			members: Array.isArray(value.members) ? value.members.filter((item): item is string => typeof item === "string") : [],
			...(parent ? { parent } : {}),
		});
	});

	const bossUsage = parseUsage(raw.bossUsage);
	const bossCost = typeof raw.bossCost === "number" && Number.isFinite(raw.bossCost) ? raw.bossCost : undefined;
	let bossSession: Team["bossSession"];
	if (isRecord(raw.bossSession) && typeof raw.bossSession.id === "string" && raw.bossSession.id) {
		const bsUsage = parseUsage(raw.bossSession.usage);
		const bsCost = typeof raw.bossSession.cost === "number" && Number.isFinite(raw.bossSession.cost)
			? raw.bossSession.cost
			: 0;
		if (bsUsage) bossSession = { id: raw.bossSession.id, usage: bsUsage, cost: bsCost };
	}

	let bossSessions: Team["bossSessions"];
	if (isRecord(raw.bossSessions)) {
		const parsed: NonNullable<Team["bossSessions"]> = bareRecord(undefined);
		for (const [id, value] of Object.entries(raw.bossSessions)) {
			if (!id || !isRecord(value)) continue;
			const usage = parseUsage(value.usage);
			if (!usage) continue;
			const cost = typeof value.cost === "number" && Number.isFinite(value.cost) ? value.cost : 0;
			parsed[id] = { id, usage, cost };
		}
		if (Object.keys(parsed).length > 0) bossSessions = parsed;
	}

	const bossActiveMs =
		typeof raw.bossActiveMs === "number" && Number.isFinite(raw.bossActiveMs) && raw.bossActiveMs >= 0
			? raw.bossActiveMs
			: undefined;
	const bossLastEventAt =
		typeof raw.bossLastEventAt === "number" && Number.isFinite(raw.bossLastEventAt) && raw.bossLastEventAt > 0
			? raw.bossLastEventAt
			: undefined;

	const team: Team = {
		version: 1,
		createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
		root: typeof raw.root === "string" ? raw.root : "",
		departments,
		members,
		...(raw.revision !== undefined ? { revision: raw.revision } : {}),
		...(bossUsage ? { bossUsage } : {}),
		...(bossCost !== undefined ? { bossCost } : {}),
		...(bossSession ? { bossSession } : {}),
		...(bossSessions ? { bossSessions } : {}),
		...(bossActiveMs !== undefined ? { bossActiveMs } : {}),
		...(bossLastEventAt !== undefined ? { bossLastEventAt } : {}),
	};

	if (Array.isArray(raw.recalls)) {
		const recalls: RecallEntry[] = [];
		raw.recalls.forEach((value, index) => {
			const parsed = checkRecall(value);
			if (parsed) recalls.push(parsed);
			else warnings.push(`unusable roster suspension record #${index + 1}, skipped`);
		});
		if (recalls.length) team.recalls = recalls;
	}

	for (const field of RECORD_MAPS) {
		const value = raw[field];
		if (value === undefined) continue;
		if (!isRecord(value)) {
			warnings.push(`roster field ${field} has the wrong shape, ignored`);
			continue;
		}
		const clean = bareRecord<number>(undefined);
		for (const [key, entry] of Object.entries(value)) {
			if (typeof entry !== "number" || !Number.isFinite(entry)) {
				warnings.push(`roster field ${field}.${key} is not a number, skipped`);
				continue;
			}
			// 键必须跟成员名同规则：这几张表都是「按成员名索引」的，键写歪一个字符
			// 就等于那条记录不存在 —— 墓碑键写歪，被解雇的人在并集合并里会复活。
			// `dissolvedDep` 例外：它的键是部门名，允许中文与空格。
			if (field !== "dissolvedDep") {
				try {
					assertSafeName(key, "member name");
				} catch (error) {
					warnings.push(`invalid name in roster field ${field}.${JSON.stringify(key)}, skipped: ${(error as Error).message}`);
					continue;
				}
			}
			clean[key] = entry;
		}
		team[field] = clean;
	}

	return team;
}

/**
 * 读取花名册；文件不存在时返回空团队。
 *
 * `team.root` 一律写项目根（B4）：以前用 `dirname(paths.root)`，而 `paths.root`
 * 是状态目录（`<项目根>/.pi/steward` 或老的 `.steward`），退一级只能得到
 * `<项目根>/.pi`。这里改从 `paths.projectRoot` 取，并**只写不校验**：老数据里
 * 已经落盘的 `team.root = <项目根>/.pi` 照旧能加载（成员不丢），下次 `saveTeam`
 * 时自动改成项目根。为什么要写回去而不是只改空团队：这个字段以前全仓没人读，
 * 但它确实是「这份花名册属于哪个项目」，错的值留着只会让以后读它的人踩坑。
 */
export function loadTeam(paths: StewardPaths, warnings?: string[]): Team {
	let text: string;
	try {
		text = readFileSync(paths.team, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyTeam(paths.projectRoot);
		throw new TeamError(`cannot read team.json: ${(error as Error).message}`, paths.team);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new TeamError(`invalid JSON in team.json: ${(error as Error).message}`, paths.team);
	}
	// 逐条跳过的原因回填给调用方（可选参数：不传就等于不关心，现有调用点零改动）。
	const team = parseTeam(parsed, paths.team, warnings ?? []);
	// 只写不校验：老数据里的 root 可能是 `<项目根>/.pi` / `<项目根>/.steward`，
	// 规范化成项目根，但不因为它不对就拒绝加载。
	team.root = paths.projectRoot;
	alignDepartments(team);
	normalizeSessionFiles(team, paths);
	return team;
}

/**
 * 把花名册里记下的 session 路径收拾干净（读盘后调一次，`loadTeam` 已经调）。
 *
 * 历史数据里可能已经存着一条归属不明确的旧扁平路径（`a` 的第 2 代与成员 `a.2` 都写成了
 * `sessions/a.2.jsonl`，工单 t-20261201120839-7f3c8c297501）：读盘之后按现在的花名册重算，
 * 能证明归属就留旧路径，证不了就让位到分目录布局。旧文件原处保留，不搬不改不删。
 */
export function normalizeSessionFiles(team: Team, paths: StewardPaths): void {
	for (const member of Object.values(team.members)) {
		member.sessionFile = memberSessionFile(paths, team, member.name, member.generation ?? 1, member.sessionFile || undefined);
	}
}

/** 原子写入合并后的花名册。整批雇佣可以要求提交基于当前版本。 */
export function saveTeam(paths: StewardPaths, team: Team, options: { requireCurrent?: boolean } = {}): void {
	withStateLock(paths, () => {
		const disk = loadTeam(paths);
		if (options.requireCurrent && (disk.revision ?? 0) !== (team.revision ?? 0)) {
			throw new TeamError("the roster was just updated, retry", paths.team);
		}
		const next = mergeTeam(team, disk);
		writeJsonAtomic(paths.team, next);
		Object.assign(team, next);
	});
}

/**
 * 在**已经持锁**的提交里落盘花名册：不加锁、不重读，把调用方整理好的整份直接写下去。
 *
 * 只给「`withStateLock` 内重读最新花名册 → 校验 → 在最新态上执行本次变更」这种外层用：
 * 调用方必须在 `withStateLock(paths, ...)` 里调它。**不要依赖 `heldStateLocks` 的可重入**
 * （换成进程外锁就会静默失效）。revision 在这里 +1，别的进程/读者才看得出文件变了。
 */
export function saveTeamNow(paths: StewardPaths, team: Team): void {
	team.revision = Math.max(team.revision ?? 0, 0) + 1;
	alignDepartments(team);
	writeJsonAtomic(paths.team, team);
}

type BossSession = NonNullable<Team["bossSession"]>;

/** 合并各会话水位线：同名会话逐项取最大值，保证累计用量单调不丢增量。 */
function mergeBossSessions(
	...sources: (Record<string, BossSession> | undefined)[]
): Record<string, BossSession> | undefined {
	const out = bareRecord<BossSession>(undefined);
	for (const source of sources) {
		for (const [id, entry] of Object.entries(source ?? {})) {
			const prev = out[id];
			if (!prev) {
				out[id] = { id, usage: { ...entry.usage }, cost: entry.cost };
				continue;
			}
			out[id] = {
				id,
				usage: maxUsage(prev.usage, entry.usage),
				cost: Math.max(prev.cost, entry.cost),
			};
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** 已知身份的角色和在岗状态由最新版本决定，旧快照可以补充独立新增的成员。 */
export function mergeTeam(memory: Team, disk: Team | undefined): Team {
	const revision = Math.max(memory.revision ?? 0, disk?.revision ?? 0) + 1;
	const stale = disk !== undefined && (memory.revision ?? 0) < (disk.revision ?? 0);
	const current = stale ? disk : memory;
	const older = stale ? memory : disk;
	// 空原型：`{ ...obj }` 会把 null 原型拆回 `Object.prototype`，
	// 于是 `members["constructor"]` 又拿到函数（T-02z 就是在这些直取点上出的问题）。
	const members = bareRecord(current.members);
	for (const name of Object.keys(current.tombstones ?? {})) delete members[name];
	for (const [name, previous] of Object.entries(older?.members ?? {})) {
		const member = members[name];
		if (member) {
			if (member.generation === previous.generation) {
				const merged = !stale ? { ...previous, ...member } : { ...member };
				if ((previous.usage?.total ?? 0) > (merged.usage?.total ?? 0)) {
					merged.usage = previous.usage;
					merged.cost = Math.max(merged.cost ?? 0, previous.cost ?? 0);
					if (previous.usageWatermark) merged.usageWatermark = previous.usageWatermark;
				}
				const bestActiveMs = Math.max(merged.totalActiveMs ?? 0, previous.totalActiveMs ?? 0);
				if (bestActiveMs > 0) merged.totalActiveMs = bestActiveMs;
				members[name] = merged;
			}
			continue;
		}
		if (current.tombstones?.[name] || current.retired?.[name] || current.recalls?.some((entry) => entry.name === name)) continue;
		members[name] = previous;
	}
	const retired = bareRecord(current.retired);
	for (const [name, count] of Object.entries(older?.retired ?? {})) {
		retired[name] = Math.max(retired[name] ?? 0, count);
	}
	const recalls = current.recalls?.filter((entry) => !members[entry.name] && !current.archived?.[entry.name]);
	const departments = current.departments.map((dept) => ({ ...dept }));
	for (const dept of stale ? memory.departments : []) {
		if (!current.dissolvedDep?.[dept.name] && !departments.some((item) => item.name === dept.name)) departments.push({ ...dept });
	}
	const bestBossUsage =
		(older?.bossUsage?.total ?? 0) > (current.bossUsage?.total ?? 0) ? older?.bossUsage : current.bossUsage;
	const bestBossCost = Math.max(current.bossCost ?? 0, older?.bossCost ?? 0);
	const bestBossSession =
		(older?.bossUsage?.total ?? 0) > (current.bossUsage?.total ?? 0) ? older?.bossSession : (current.bossSession ?? older?.bossSession);
	const bossSessions = mergeBossSessions(
		current.bossSessions,
		older?.bossSessions,
		bestBossSession ? { [bestBossSession.id]: bestBossSession } : undefined,
	);
	const bestBossActiveMs = Math.max(current.bossActiveMs ?? 0, older?.bossActiveMs ?? 0);
	const bestBossLastEventAt = Math.max(current.bossLastEventAt ?? 0, older?.bossLastEventAt ?? 0);
	const next: Team = {
		...current,
		revision,
		members,
		retired,
		departments,
		recalls: recalls?.length ? recalls : undefined,
		...(bestBossUsage ? { bossUsage: bestBossUsage } : {}),
		...(bestBossCost > 0 || current.bossCost !== undefined ? { bossCost: bestBossCost } : {}),
		...(bestBossSession ? { bossSession: bestBossSession } : {}),
		...(bossSessions ? { bossSessions } : {}),
		...(bestBossActiveMs > 0 ? { bossActiveMs: bestBossActiveMs } : {}),
		...(bestBossLastEventAt > 0 ? { bossLastEventAt: bestBossLastEventAt } : {}),
	};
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
	input: {
		name: string;
		codename?: string;
		role: Role;
		department: string;
		parentDepartment?: string;
		manager?: string;
		model?: string;
		thinkingLevel?: ThinkingLevel;
	},
): Member {
	const name = assertSafeName(input.name, "member name");
	if (team.members[name]) throw new TeamError(`member already exists: ${name}`, paths.team);
	const generation = (team.retired?.[name] ?? 0) + 1;
	const model = input.model?.trim();
	const member: Member = {
		name,
		codename: assertCodename(input.codename, name),
		role: input.role,
		department: (input.department ?? "").trim(),
		hiredAt: new Date().toISOString(),
		// 代次：同一个名字第几次被用（报告 H3）。新人拿新代次 → 新 session 文件。
		generation,
		// 路径必须唯一：`a` 的第 2 代与成员 `a.2` 的第 1 代在旧扁平布局下是同一个文件名，
		// 归属不明确时让位到分目录布局（`sessions/<name>/<generation>.jsonl`）。
		sessionFile: memberSessionFile(paths, team, name, generation),
		...(model ? { model } : {}),
		...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
	};
	team.members[name] = member;
	if (team.tombstones) delete team.tombstones[name];
	if (team.archived) delete team.archived[name];
	if (team.revived) delete team.revived[name];
	team.recalls = team.recalls?.filter((entry) => entry.name !== name);

	if (member.department) {
		let dept = team.departments.find((d) => d.name === member.department);
		const parentDept = input.parentDepartment?.trim();
		if (!dept) {
			// 新部门：部长留空（等 boss 补任），除非这一批里明确带了 manager。
			dept = {
				name: member.department,
				manager: input.manager ?? "",
				members: [],
				...(parentDept ? { parent: parentDept } : {}),
			} satisfies Department;
			reviveDepartment(team, member.department);
			team.departments.push(dept);
		} else if (!dept.parent && parentDept && parentDept !== dept.name) {
			dept.parent = parentDept;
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
const RESERVED_ROLE_NAMES = new Set(["boss", "manager", "worker", "reviewer", "planner"]);

export function validateHireMembers(
	team: Team,
	paths: StewardPaths,
	inputs: ReadonlyArray<{ name: string; codename?: string; role?: string; model?: string; thinkingLevel?: string }>,
): void {
	const names = new Set<string>();
	const codes = new Map<string, string>();
	for (const input of inputs) {
		const name = assertSafeName(input.name, "member name");
		const lowered = name.toLowerCase();
		if (lowered === "boss") throw new TeamError("boss is the reserved name of the foreground session", paths.team);
		if (RESERVED_ROLE_NAMES.has(lowered)) {
			throw new TeamError(`"${name}" is a reserved built-in role name and cannot be a team member id (use a stable id such as w1/r1)`, paths.team);
		}
		if (input.role !== undefined && input.role !== "manager" && !isStaffRole(input.role)) {
			throw new TeamError(`cannot hire role ${input.role}`, paths.team);
		}
		if (input.thinkingLevel !== undefined && !isThinkingLevel(input.thinkingLevel)) {
			throw new TeamError(`unsupported thinkingLevel: ${input.thinkingLevel} (available: ${THINKING_LEVELS.join("/")})`, paths.team);
		}
		if (team.members[name]) throw new TeamError(`member already exists: ${name}`, paths.team);
		if (names.has(name)) throw new TeamError(`duplicate name in batch: ${name}`, paths.team);
		const code = assertCodename(input.codename, name);
		const clash = findCodename(team, code) ?? codes.get(code);
		if (clash) throw new TeamError(`codename "${code}" is taken by ${clash}, pick another`, paths.team);
		// 暂离窗口里的人不在 members 里，却随时可能被召回（还回原代号）：同代号新招会让
		// findCodename/locate 同时命中两人、target 解析到错人。同名的重招不拦（hireMember 会
		// 顺手摘掉这个人的旧召回条目，等于同一代次槽位换新）。
		const recalled = liveRecalls(team).find((entry) => entry.name !== name && entry.member.codename === code);
		if (recalled) {
			const remainMinutes = Math.max(1, Math.ceil((recalled.deadline - Date.now()) / 60000));
			throw new TeamError(
				`codename "${code}" is held by suspended member ${recalled.name} (recallable for ${remainMinutes} more minutes); pick another or wait for the window to end`,
				paths.team,
			);
		}
		names.add(name);
		codes.set(code, name);
	}
}

export function hireMembers(
	team: Team,
	paths: StewardPaths,
	inputs: Array<{
		name: string;
		codename?: string;
		role: Role;
		department: string;
		parentDepartment?: string;
		manager?: string;
		model?: string;
		thinkingLevel?: ThinkingLevel;
	}>,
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

/** 仍在召回窗口内的暂离记录（只读快照：不清理过期条目，避免校验函数带写副作用）。 */
function liveRecalls(team: Team, now = Date.now()): RecallEntry[] {
	return (team.recalls ?? []).filter((entry) => entry.deadline > now);
}

/** 召回：把成员快照放回花名册并补回部门，然后把它从暂离表摘掉。 */
export function restoreMember(team: Team, entry: RecallEntry): Member {
	// 不传路径：这只是「名字已经在花名册上」的语义冲突，TeamError 的第二参可为空。
	if (team.members[entry.name]) throw new TeamError(`member already active: ${entry.name}`, "");
	// 召回路径也必须复核代号：新招一侧（validateHireMembers）已经拦同代号，但盘上可能留着
	// 旧版本造出的「暂离者与在岗者同代号」花名册，直接召回会让两人共存、target 解析到错人。
	const codenameHolder = findCodename(team, entry.member.codename);
	if (codenameHolder && codenameHolder !== entry.name) {
		throw new TeamError(
			`codename "${entry.member.codename}" is held by an on-duty member ${codenameHolder}, so ${entry.name} cannot be recalled: suspend them first or wait until they leave`,
			"",
		);
	}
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
	const removed = team.departments.find((dept) => dept.name === name);
	const fallbackParent = removed?.parent;
	team.departments = team.departments.filter((dept) => dept.name !== name);
	// 若被解散的是父部门，其子部门自动上挂到祖父部门（或一级），避免留悬空 parent。
	for (const dept of team.departments) {
		if (dept.parent === name) {
			if (fallbackParent && fallbackParent !== dept.name) dept.parent = fallbackParent;
			else delete dept.parent;
		}
	}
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
	if (/[\r\n\t]/.test(raw)) throw new CodenameError(`codename cannot contain newlines or tabs: ${JSON.stringify(raw)}`);
	const flat = raw.replace(/\s+/g, "");
	if (flat.length > 24) throw new CodenameError(`codename too long (≤24 characters): ${raw}`);
	// 去掉尾随数字与常见后缀再比一次：worker1 / docs-bot / fixer_x 同样是岗位名。
	const stripped = flat
		.toLowerCase()
		.replace(/[-_ .]?(bot|ai|\d+)$/g, "")
		.replace(/[-_ .]/g, "");
	if (POSITION_WORDS.has(flat.toLowerCase()) || POSITION_WORDS.has(stripped)) {
		throw new CodenameError(
			`codename cannot be a role name (${raw}): give it a human-like name such as "阿岩"/"小满"/"老陈" and put the role in role/department.`,
		);
	}
	return raw;
}

/** 由 root 直接加载（便利函数）。 */
export function teamAt(root: string): { paths: StewardPaths; team: Team } {
	const paths = stewardPaths(root);
	return { paths, team: loadTeam(paths) };
}

/**
 * 读看板正文；路径被普通读取可接受的特殊文件占用时返回空串，已存在但读不出来时返回可见告警。
 *
 * 不能直接 `readFileSync(path)`：FIFO 上没有写端时会同步阻塞到有写端出现（看板每轮都读，能把整个回合挂死），
 * 目录则招 EISDIR 被 catch 吞成空串。改为自己打开：POSIX 用带 `O_NONBLOCK` 的只读 open 拿 fd（FIFO 也立即返回），
 * 再 `fstat` 实际打开的描述符判普通文件——判型与读取看的是同一个 inode，不给「检查后被换掉」留窗口；
 * Windows 无 FIFO 且 `O_NONBLOCK` 不适用，直接普通打开。
 *
 * 读盘失败不能一律静默成空板：路径缺失/FIFO 占位/悬挂软链是既有占位，仍按空板处理且不告警；
 * 但 `lstat/open/read` 遇上 EACCES/EPERM/EIO 等「已存在却读不动」的错，必须把原因和路径附回正文，
 * 让 board 工具与状态块注入都能看见，而不是让用户以为看板是空的。
 */
type BoardReadResult = { text: string; warning?: string };

function unreadableBoard(file: string, reason: string): BoardReadResult {
	return { text: "", warning: `board exists but is unreadable (${reason}): ${file}` };
}

function readTextIfRegularFile(file: string): BoardReadResult {
	let fd: number | undefined;
	try {
		const entry = lstatSync(file, { throwIfNoEntry: false });
		if (!entry) return { text: "" };
		if (entry.isSymbolicLink()) {
			// 普通文件软链照常读；悬挂软链仍静默当缺失；指向非普通文件的软链要区别于直接 FIFO 占位，必须告警。
			const target = statSync(file, { throwIfNoEntry: false });
			if (!target) return { text: "" };
			if (!target.isFile()) return unreadableBoard(file, "not a regular file");
		} else if (entry.isFIFO()) {
			// 直接 FIFO 占位是读入口的正常空板语义（例如等待写端），不能把它升级成告警。
			return { text: "" };
		} else if (!entry.isFile()) {
			return unreadableBoard(file, "not a regular file");
		}
		fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		if (!fstatSync(fd).isFile()) return unreadableBoard(file, "not a regular file");
		return { text: readFileSync(fd, "utf8") };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// 判型后目标被删（含悬挂软链目标消失）仍按缺失处理；其余 IO 错误不得再伪装成空板。
		if (code === "ENOENT") return { text: "" };
		return unreadableBoard(file, code ?? (error as Error).message);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function renderBoardRead(result: BoardReadResult): string {
	return result.warning ? result.warning : result.text;
}

/** 读共享黑板；不存在或路径被 FIFO/悬挂软链占用时返回空串。 */
export function readBoard(paths: StewardPaths): string {
	return renderBoardRead(readTextIfRegularFile(boardFile(paths)));
}

/** 写共享黑板（boss 用）。 */
export function writeBoard(paths: StewardPaths, content: string): string {
	const file = boardFile(paths);
	// 同目录临时文件 + rename：注入块每轮读黑板，直接截断写会让读者拿到半个文件。
	writeTextAtomic(file, content);
	return file;
}

/** 读部门级看板（带结构化异常告警，供解散快照/召回区分真实正文与不可读告警）。 */
export function readDepartmentBoardResult(paths: Pick<StewardPaths, "boards">, department: string): BoardReadResult {
	const name = department.trim();
	if (!name) return { text: "" };
	return readTextIfRegularFile(departmentBoardFile(paths, name));
}

/** 读部门级看板；不存在、部门名为空或路径被 FIFO/悬挂软链占用时返回空串。 */
export function readDepartmentBoard(paths: Pick<StewardPaths, "boards">, department: string): string {
	return renderBoardRead(readDepartmentBoardResult(paths, department));
}

/** 原子写入部门级看板（对应部门部长用）。 */
export function writeDepartmentBoard(paths: Pick<StewardPaths, "boards">, department: string, content: string): string {
	const file = departmentBoardFile(paths, department);
	writeTextAtomic(file, content);
	return file;
}

/** 清理部门级看板文件（部门解散时调用；不存在时静默忽略）。 */
export function removeDepartmentBoard(paths: Pick<StewardPaths, "boards">, department: string): void {
	const name = department.trim();
	if (!name) return;
	try {
		rmSync(departmentBoardFile(paths, name), { force: true });
	} catch {
		// 忽略不存在或并发已清理的场景。
	}
}
