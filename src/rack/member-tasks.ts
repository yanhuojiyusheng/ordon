/**
 * 成员侧 `get_task` 读盘逻辑（由 rack 子进程调用，独立导出以便单测直接验证）。
 *
 * 权限边界：
 * - 自己的未结单任务（`own`）
 * - 主管自己派出的未结单任务（`delegated`）
 * - 自己未结单任务的**直属上一级父任务**（严格限向上 1 层只读，含已结单的历史父任务兜底；
 *   严禁穿透查看祖父任务、兄弟子任务或其他部门任务）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deriveTaskTitle, extractTaskGoal, REWORK_SECTION_MARKER } from "../workflow/brief.ts";
import { clipText } from "../workflow/report.ts";
import { normalizeStoredPlan, planCounts, renderPlanTreeLines } from "../workflow/task-plan.ts";

export interface DiskTaskRecord {
	taskId?: string;
	target?: string;
	assigner?: string;
	assignerLabel?: string;
	assignerDepartment?: string;
	state?: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	text?: string;
	lastReworkText?: string;
	taskFile?: string;
	worktreeBranch?: string;
	reportPath?: string;
	plan?: unknown;
}

interface DiskHistoryParent {
	taskId: string;
	target?: string;
	assigner?: string;
	assignerLabel?: string;
	title?: string;
	text?: string;
	outcome?: string;
	summary?: string;
}

/**
 * 账本合法状态：与 `src/workflow/task-store.ts` 的 `TASK_LEDGER_STATES` 同一集合。
 *
 * rack 子进程钩 `--experimental-strip-types`，只能值导入带 `.ts` 后缀的模块，`task-store.ts` 的值导入
 * 全带 `.js` 后缀，导不进来；两处各置一份字面量，由 `test/workflow/task-store-format-and-recovery.test.ts` / `task-store-legacy-package.test.ts` 的 F 系列用例
 * 锁住「同一账本两侧判定一致」。
 */
const DISK_LEDGER_STATES: readonly string[] = ["active", "queued", "pending_review"];

/**
 * 账本读取结果。判定按**文件角色**，不按 version 分支：
 *
 * - 主账本 `tasks.json` 严格：坏 JSON / 未知版本 / `tasks` 非数组 / 单条记录缺 `taskId`·`target` / `state` 值非法
 *   → `ok:false`（整份报坏，调用方必须显式呈现，绝不当空表；丢一条会让下一次写盘把它永久抹掉）。
 * - 旧包 `assigned-tasks.json` 容错（与前台 `readLegacyAssigned` 同一口径）：解析不出结构只记一条
 *   「读不出来」诊断、记录级非法只记一条「未能完整合并」诊断，**有效行照旧合并**，诊断绝不遮住有效工单；
 *   但合并受 v2 头 `legacyMigrated` 权威边界约束 —— 已迁入过、随后被结单/停活从主表删掉的行，旧包再留着
 *   也不得复活（与前台 `readTaskLedgerState` 的 `migrated` 过滤同一口径），旧包只补「从未迁入」的行。
 *
 * `diagnostics` 非空时必须随回执一起呈现（前台走 `onLegacyFault` 告警，rack 侧走 `get_task` 回执末段）。
 */
export type DiskLedgerRead =
	| { ok: true; tasks: DiskTaskRecord[]; diagnostics: string[] }
	| { ok: false; reason: string; path: string };

type LegacyDiskRead =
	| { status: "absent" }
	| { status: "parsed"; records: DiskTaskRecord[]; invalid: string[] }
	| { status: "broken"; reason: string };

/** 主账本读。`version: 1` 旧运行快照的记录级非法 state 进 `diagnostics`；`version: 2` 一条非法就整份报坏。 */
function readStrictTaskLedger(path: string):
	| { ok: true; version: 1 | 2; tasks: DiskTaskRecord[]; migrated: string[]; diagnostics: string[] }
	| { ok: false; reason: string; path: string } {
	let rawText: string;
	try {
		rawText = readFileSync(path, "utf8");
	} catch (error) {
		return { ok: false, path, reason: `File read failed: ${(error as Error).message}` };
	}
	if (rawText.trim().length === 0) return { ok: false, path, reason: "File exists but is 0 bytes, leaving nothing to parse" };
	let raw: unknown;
	try {
		raw = JSON.parse(rawText);
	} catch (error) {
		return { ok: false, path, reason: `JSON parse failed: ${(error as Error).message}` };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, path, reason: "Invalid top-level structure (version must be 1/2 and tasks must be an array)" };
	}
	const envelope = raw as { version?: unknown; tasks?: unknown };
	if ((envelope.version !== 1 && envelope.version !== 2) || !Array.isArray(envelope.tasks)) {
		return { ok: false, path, reason: "Invalid top-level structure (version must be 1/2 and tasks must be an array)" };
	}
	const version = envelope.version as 1 | 2;
	// v2 头 `legacyMigrated` = 「这些旧包编号迁入过」的持久证据：主表里没有它们只可能是结单/停活删掉的，
	// 旧包不得再补位（否则前台 finish 掉的任务会在 rack 侧复活）。头里写了垃圾只忽略，不报坏主账本。
	const migrated: string[] = [];
	const rawMigrated = (envelope as { legacyMigrated?: unknown }).legacyMigrated;
	if (version === 2 && Array.isArray(rawMigrated)) {
		for (const taskId of rawMigrated) {
			if (typeof taskId === "string" && taskId.trim()) migrated.push(taskId.trim());
		}
	}
	const tasks: DiskTaskRecord[] = [];
	const snapshotInvalid: string[] = [];
	for (const [index, entry] of (envelope.tasks as unknown[]).entries()) {
		const where = `Record ${index + 1}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			return { ok: false, path, reason: `${where} is not an object` };
		}
		const rec = entry as DiskTaskRecord;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId) return { ok: false, path, reason: `${where} is missing taskId` };
		if (typeof rec.target !== "string" || !rec.target.trim()) {
			return { ok: false, path, reason: `${where} (taskId=${taskId}) is missing target` };
		}
		// 旧快照与旧包迁移残留行天然没有 state：归一成 `active`，否则状态块与列表会把它整条隐去。
		// v1 写了非法值属手改/迁移残留：按迁移兼容只跳该行 + 一条诊断（与前台 v1 分支同口径）；
		// v2 是唯一真相源，一条非法就整份报坏 —— 丢一行会让下一次写盘把它永久抹掉。
		const state = rec.state === undefined ? "active" : rec.state;
		if (typeof state !== "string" || !state.trim() || !DISK_LEDGER_STATES.includes(state)) {
			const detail = `${where} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)}`;
			if (version === 2) return { ok: false, path, reason: `${detail} (valid values: ${DISK_LEDGER_STATES.join("/")})` };
			snapshotInvalid.push(detail);
			continue;
		}
		tasks.push({ ...rec, state });
	}
	const diagnostics = snapshotInvalid.length > 0 ? [snapshotUnmergedMessage(path, snapshotInvalid)] : [];
	return { ok: true, version, tasks, migrated, diagnostics };
}

/** 旧包容错读：结构坏（0 字节/坏 JSON/顶层不对/version 不是 1/tasks 非数组）与记录级非法分开记。 */
function readLegacyTaskLedger(path: string): LegacyDiskRead {
	if (!existsSync(path)) return { status: "absent" };
	let rawText: string;
	try {
		rawText = readFileSync(path, "utf8");
	} catch (error) {
		return { status: "broken", reason: `File read failed: ${(error as Error).message}` };
	}
	if (rawText.trim().length === 0) return { status: "broken", reason: "File exists but is 0 bytes, leaving nothing to parse" };
	let raw: unknown;
	try {
		raw = JSON.parse(rawText);
	} catch (error) {
		return { status: "broken", reason: `JSON parse failed: ${(error as Error).message}` };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { status: "broken", reason: "Top level is not an object" };
	const envelope = raw as { version?: unknown; tasks?: unknown };
	if (envelope.version !== 1) return { status: "broken", reason: `version is not 1 (read ${String(envelope.version)})` };
	if (!Array.isArray(envelope.tasks)) return { status: "broken", reason: "tasks is not an array" };
	const records: DiskTaskRecord[] = [];
	const invalid: string[] = [];
	for (const [index, entry] of (envelope.tasks as unknown[]).entries()) {
		const where = `Record ${index + 1}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			invalid.push(`${where} is not an object`);
			continue;
		}
		const rec = entry as DiskTaskRecord;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId) {
			invalid.push(`${where} is missing taskId`);
			continue;
		}
		if (typeof rec.target !== "string" || !rec.target.trim()) {
			invalid.push(`${where} (taskId=${taskId}) is missing target`);
			continue;
		}
		// 旧包行天然没有 state：归一 active；显式写坏了只让这一条非法，不连累整包。
		const state = rec.state === undefined ? "active" : rec.state;
		if (typeof state !== "string" || !state.trim() || !DISK_LEDGER_STATES.includes(state)) {
			invalid.push(`${where} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)}`);
			continue;
		}
		records.push({ ...rec, taskId, state });
	}
	return { status: "parsed", records, invalid };
}

/**
 * 已结单/停止的任务历史（`task-history.jsonl`，兼容旧位置文件）里的 taskId 集合。
 *
 * 前台 `settledTaskIds()`（`src/workflow/task-store.ts`）的镜像：rack 子进程走 strip-types 不能值导入重逻辑，
 * 只能自解析，由 `test/workflow/task-store-v1-snapshot-settle.test.ts` 的两侧断言锁一致。
 * 证据边界：只认**终结态**（`done`/`cancelled`/`stopped`）；普通/非终结历史行不得把有效旧单隐去；
 * 历史缺失或读不出 = 没有证据，按「从未迁入」照常补位。taskId 全仓唯一不回收，角色/target 不参与判定。
 */
function settledHistoryTaskIds(stewardRoot: string): Set<string> {
	const ids = new Set<string>();
	for (const file of [join(stewardRoot, "task-history.jsonl"), join(stewardRoot, "logs", "task-history.jsonl")]) {
		if (!existsSync(file)) continue;
		let raw: string;
		try {
			raw = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		// 与前台 `settledTaskIds` 同口径：文件首个字符是 BOM 就剥掉，否则首行那条终结证据会被 JSON.parse 丢光。
		const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			let row: Record<string, unknown>;
			try {
				row = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (!row || typeof row !== "object") continue;
			if (row.outcome !== "done" && row.outcome !== "cancelled" && row.outcome !== "stopped") continue;
			const taskId = typeof row.taskId === "string" ? row.taskId.trim() : "";
			if (taskId) ids.add(taskId);
		}
	}
	return ids;
}

function legacyBrokenMessage(path: string, reason: string): string {
	return `The legacy task ledger assigned-tasks.json cannot be read (${reason}); the original file is kept and excluded from merging, while valid tasks are still listed from the main ledger: ${path}`;
}

function legacyUnmergedMessage(path: string, invalid: readonly string[]): string {
	return `The legacy task ledger assigned-tasks.json could not be fully merged (${invalid.length} invalid record(s): ${invalid.join("; ")}; valid records were merged into the main ledger); the original file is kept for manual review: ${path}`;
}

/** v1 旧快照被迁移兼容跳过的行（与前台 `task-store.ts` 的 `snapshotUnmergedMessage` 同句）。 */
function snapshotUnmergedMessage(path: string, invalid: readonly string[]): string {
	return `legacy snapshot tasks.json (v1) has ${invalid.length} record(s) with an invalid state (${invalid.join("; ")}); migration compatibility skips those rows and loads the rest, and they will no longer be included when written as v2: ${path}`;
}

export function readDiskTaskLedger(stewardRoot: string): DiskLedgerRead {
	const primaryPath = join(stewardRoot, "tasks.json");
	const legacyPath = join(stewardRoot, "assigned-tasks.json");
	let tasks: DiskTaskRecord[] = [];
	let version: 0 | 1 | 2 = 0;
	const migrated = new Set<string>();
	const primaryDiagnostics: string[] = [];
	if (existsSync(primaryPath)) {
		const primary = readStrictTaskLedger(primaryPath);
		if (!primary.ok) return { ok: false, path: primary.path, reason: primary.reason };
		tasks = primary.tasks;
		version = primary.version;
		for (const taskId of primary.migrated) migrated.add(taskId);
		primaryDiagnostics.push(...primary.diagnostics);
	}
	const diagnostics: string[] = [...primaryDiagnostics];
	const legacy = readLegacyTaskLedger(legacyPath);
	if (legacy.status === "broken") {
		// 旧包结构坏：只诊断不报坏 —— 主账本有效工单要照常可见（与前台 `legacyBrokenMessage` 同一条路）。
		diagnostics.push(legacyBrokenMessage(legacyPath, legacy.reason));
	} else if (legacy.status === "parsed") {
		const merged = new Map(tasks.map((rec) => [rec.taskId as string, rec]));
		// 升级首读（旧版本写的 v2 头没有 `legacyMigrated`）：旧包里已结单/停止、v2 已删掉的行，
		// 靠结单历史认出「迁入过且已终结」，与前台 `readTaskLedgerState` 同口径；只在有孤儿行时才读历史。
		const orphans = legacy.records.filter((rec) => !merged.has(rec.taskId as string) && !migrated.has(rec.taskId as string));
		if (orphans.length > 0) {
			const settled = settledHistoryTaskIds(stewardRoot);
			for (const rec of orphans) {
				if (settled.has(rec.taskId as string)) migrated.add(rec.taskId as string);
			}
		}
		for (const rec of legacy.records) {
			const existing = merged.get(rec.taskId as string);
			if (!existing) {
				// 权威边界：主表没有、但 v2 头记着「迁入过」→ 那是结单/停活后有意删掉的，保留的旧包不得复活。
				if (migrated.has(rec.taskId as string)) continue;
				merged.set(rec.taskId as string, rec);
				continue;
			}
			// 主账本 v2 是统一真相源，不被旧包覆盖；主账本缺失或旧快照时才由旧包补位（保留 generation/run）。
			if (version === 2) continue;
			merged.set(rec.taskId as string, {
				...rec,
				...(existing.assigner !== undefined && rec.assigner === undefined ? { assigner: existing.assigner } : {}),
				...(existing.assignerLabel !== undefined && rec.assignerLabel === undefined
					? { assignerLabel: existing.assignerLabel }
					: {}),
			});
		}
		tasks = [...merged.values()];
		if (legacy.invalid.length > 0) diagnostics.push(legacyUnmergedMessage(legacyPath, legacy.invalid));
	}
	return { ok: true, tasks, diagnostics };
}

/**
 * 兼容旧调用方的薄包装：`undefined` = 主账本 `tasks.json` 存在但读不出来（真损坏）。
 *
 * 新代码请直接用 [`readDiskTaskLedger`]：这里既丢掉「哪坏了」，也丢掉旧包诊断。
 */
export function loadDiskTaskRecords(stewardRoot: string): DiskTaskRecord[] | undefined {
	const read = readDiskTaskLedger(stewardRoot);
	return read.ok ? read.tasks : undefined;
}

/**
 * 逐个 JSONL 行解析：截断/半写的坏行只当「这一行没有证据」，不得让整份历史扫描提前跳出。
 * 历史日志是崩溃现场最容易留下半行的地方（进程被杀/磁盘满），一行坏行不该把更早的有效父任务记录全部遮死。
 */
function parseHistoryLine(raw: string): Partial<DiskHistoryParent> | undefined {
	try {
		const parsed = JSON.parse(raw) as Partial<DiskHistoryParent> | null;
		return parsed && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function findParentInHistory(stewardRoot: string, parentId: string): DiskHistoryParent | undefined {
	const candidates = [join(stewardRoot, "logs", "task-history.jsonl"), join(stewardRoot, "task-history.jsonl")];
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		try {
			const lines = readFileSync(file, "utf8").split(/\r?\n/);
			for (let i = lines.length - 1; i >= 0; i -= 1) {
				const raw = lines[i]?.trim();
				if (!raw) continue;
				const parsed = parseHistoryLine(raw);
				if (parsed?.taskId === parentId) {
					return {
						taskId: parsed.taskId,
						target: typeof parsed.target === "string" ? parsed.target : undefined,
						assigner: typeof parsed.assigner === "string" ? parsed.assigner : undefined,
						assignerLabel: typeof parsed.assignerLabel === "string" ? parsed.assignerLabel : undefined,
						title: typeof parsed.title === "string" ? parsed.title : undefined,
						text: typeof parsed.text === "string" ? parsed.text : undefined,
						outcome: typeof parsed.outcome === "string" ? parsed.outcome : undefined,
						summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
					};
				}
			}
		} catch {
			// 历史日志读取失败不阻断。
		}
	}
	return undefined;
}

/**
 * 计算某位在岗部长当前代理兜底的所有空缺子部门（支持多级连环空缺）。
 * 供子进程侧 `get_task` 与 `wait({ tasks })` 校验复用，避免代理上级拿到工单号却被本地 wait 拒拦。
 */
export function actingVacantDeptsOf(stewardRoot: string, memberName: string, role: string): Set<string> {
	const actingVacantDepts = new Set<string>();
	if (role !== "manager") return actingVacantDepts;
	try {
		const teamPath = join(stewardRoot, "team.json");
		if (!existsSync(teamPath)) return actingVacantDepts;
		const rawTeam = JSON.parse(readFileSync(teamPath, "utf8")) as {
			departments?: Array<{ name?: string; manager?: string; parent?: string }>;
			members?: Record<string, { name?: string; role?: string; department?: string }>;
		};
		const depts = Array.isArray(rawTeam?.departments) ? rawTeam.departments : [];
		const members = rawTeam?.members ?? {};
		const deptMap = new Map(depts.filter((d) => typeof d.name === "string" && d.name).map((d) => [d.name!, d]));
		const activeManagerOf = (deptName: string): string | undefined => {
			const d = deptMap.get(deptName);
			if (!d?.manager) return undefined;
			const lead = members[d.manager];
			return lead && lead.role === "manager" && (lead.department ?? "").trim() === deptName ? d.manager : undefined;
		};
		for (const d of depts) {
			if (!d.name || activeManagerOf(d.name)) continue;
			const seen = new Set<string>([d.name]);
			let cursor = d.parent?.trim();
			let acting = "boss";
			while (cursor && !seen.has(cursor) && deptMap.has(cursor)) {
				seen.add(cursor);
				const mgr = activeManagerOf(cursor);
				if (mgr) {
					acting = mgr;
					break;
				}
				cursor = deptMap.get(cursor)?.parent?.trim();
			}
			if (acting === memberName) actingVacantDepts.add(d.name);
		}
	} catch {
		// team.json 读取失败不阻断基本 get_task / wait。
	}
	return actingVacantDepts;
}

/**
 * 成员侧 `get_task` 显式 taskId 未命中时回执的唯一前缀。
 *
 * 工具入口（`src/tools/member/get-task.ts`）据此把回执标为失败态（`isError`）：
 * 只有纯文本「找不到你可以查看的未结单任务」而没有错误标记时，模型会把查不到当成成功返回。
 */
export const MEMBER_TASK_NOT_FOUND_PREFIX = "No unclosed tasks you can view: ";
/**
 * 成员侧账本文件存在但读不出来（0 字节/坏 JSON）时回执的前缀。
 *
 * 工具入口（`src/tools/member/get-task.ts`）据此标 `isError`：读坏不能当成「暂无任务」，
 * 否则成员会把账本损坏误认为上游没给自己派活。
 */
export const MEMBER_TASK_LEDGER_UNREADABLE_PREFIX = "Task ledger corrupted";

export function readMemberTasksFromDisk(stewardRoot: string, memberName: string, role: string, taskId?: string): string {
	const read = readDiskTaskLedger(stewardRoot);
	if (!read.ok) {
		// 与前台 `TaskLedgerCorruptError` 同一判定与同一原因文案：坏 JSON / 未知版本 / tasks 非数组 /
		// 缺 taskId·target / state 非法都不能读成「暂无任务」，否则成员会把账本损坏当成上游没派活。
		return `${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${read.reason}): ${read.path}. The original file was left untouched; fix it and retry.`;
	}
	const all = read.tasks;
	// 旧包诊断（解析不出结构 / 有非法行）随回执一起给出：**有效工单照常列出，诊断只追加在末尾**，
	// 绝不替换或遮住有效单 —— 与前台 `onLegacyFault` 的一次告警同一口径。
	const withDiagnostics = (text: string): string =>
		read.diagnostics.length > 0 ? `${text}\n\n[LEDGER DIAGNOSTICS]\n${read.diagnostics.join("\n")}` : text;
	const byId = new Map<string, DiskTaskRecord>();
	for (const r of all) {
		if (typeof r.taskId === "string" && r.taskId) byId.set(r.taskId, r);
	}
	const actingVacantDepts = actingVacantDeptsOf(stewardRoot, memberName, role);
	const own = all.filter((r) => r.target === memberName);
	const delegated =
		role === "manager"
			? all.filter(
					(r) =>
						r.target !== memberName &&
						(r.assigner === memberName ||
							(typeof r.assignerDepartment === "string" && actingVacantDepts.has(r.assignerDepartment))),
				)
			: [];
	const directParentIds = new Set(
		own
			.map((r) => (typeof r.parentTaskId === "string" ? r.parentTaskId.trim() : ""))
			.filter(Boolean),
	);

	if (taskId) {
		const found = own.find((r) => r.taskId === taskId) ?? delegated.find((r) => r.taskId === taskId);
		if (found) {
			const wt = found.worktreeBranch ? `\nworktree: ${found.worktreeBranch}` : "";
			const targetLine = found.target !== memberName ? `\nOwner: ${found.target}` : "";
			const titleLine = found.title ? `\nTitle: ${found.title}` : "";
			let parentLine = "";
			if (found.target === memberName && typeof found.parentTaskId === "string" && found.parentTaskId.trim()) {
				const pid = found.parentTaskId.trim();
				const pLive = byId.get(pid);
				const pHist = pLive ? undefined : findParentInHistory(stewardRoot, pid);
				const pTitle = pLive
					? deriveTaskTitle(pLive.title, String(pLive.text ?? ""))
					: pHist
						? deriveTaskTitle(pHist.title, String(pHist.text ?? ""))
						: "";
				parentLine = `\nParent task: ${pid}${pTitle ? ` · ${pTitle}` : ""}`;
			}
			const reworkPart =
				typeof found.lastReworkText === "string" && found.lastReworkText.trim()
					? `\n\n[${REWORK_SECTION_MARKER}]\n${found.lastReworkText.trim()}`
					: "";
			const parsedPlan = normalizeStoredPlan(found.plan);
			const planPart = parsedPlan
				? (() => {
						const c = planCounts(parsedPlan);
						return `\n\n[PLAN ${c.done}/${c.total}]\n${renderPlanTreeLines(parsedPlan).join("\n")}`;
					})()
				: "";
			return withDiagnostics(
				`[TASK ${found.taskId}]${titleLine}\nStatus: ${found.state ?? "active"}\nAssigner: ${found.assignerLabel ?? found.assigner ?? "boss"}${targetLine}${parentLine}${wt}\n\n${found.text ?? ""}${reworkPart}${planPart}`,
			);
		}

		// 允许按 taskId 只读查看自己未结单任务的直属上一级父任务（严格限 1 层，禁止越级或跨分支）。
		if (directParentIds.has(taskId)) {
			const pLive = byId.get(taskId);
			if (pLive) {
				const pTitle = deriveTaskTitle(pLive.title, String(pLive.text ?? ""));
				// 直属父任务指路必须按当前团队目录派生，且正文与账本逐字节一致才提示。
				// 不读 `pLive.taskFile`：旧账本可能记着默认团队/绝对路径，跨队 read 会把成员引到错的契约。
				const pText = String(pLive.text ?? "");
				const pBody = join(stewardRoot, "tasks", `${pLive.taskId}.md`);
				let fileLine = "";
				if (existsSync(pBody)) {
					try {
						if (readFileSync(pBody, "utf8") === pText) fileLine = `\nTask file: ${pBody}`;
					} catch {
						// 读不到正文文件时只保留 get_task 指路。
					}
				}
				return withDiagnostics(
					`[PARENT TASK ${pLive.taskId}] (direct parent task · read-only)\nTitle: ${pTitle}\nStatus: ${pLive.state ?? "active"}\nOwner: ${pLive.target ?? "boss"}\nAssigner: ${pLive.assignerLabel ?? pLive.assigner ?? "boss"}${fileLine}\n\n${pLive.text ?? ""}`,
				);
			}
			const pHist = findParentInHistory(stewardRoot, taskId);
			if (pHist) {
				const pTitle = deriveTaskTitle(pHist.title, String(pHist.text ?? ""));
				const summaryPart = pHist.summary ? `\n\n[Finish summary]\n${pHist.summary}` : "";
				return withDiagnostics(
					`[PARENT TASK ${pHist.taskId}] (direct parent task · finished ${pHist.outcome ?? "done"})\nTitle: ${pTitle}\nOwner: ${pHist.target ?? "boss"}\nAssigner: ${pHist.assignerLabel ?? pHist.assigner ?? "boss"}\n\n${pHist.text ?? ""}${summaryPart}`,
				);
			}
		}

		return withDiagnostics(`${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`);
	}

	const formatDiskInlinePlan = (raw: unknown): string => {
		const parsed = normalizeStoredPlan(raw);
		if (!parsed) return "";
		const c = planCounts(parsed);
		return ` [plan ${c.done}/${c.total}${c.current ? ` · ${c.current}` : ""}]`;
	};

	const sections: string[] = [];
	if (own.length === 0) {
		sections.push("[MY TASKS]\nNo unclosed tasks.");
	} else {
		const lines = [`[MY TASKS ${own.length}]`];
		for (const r of own) {
			const wt = r.worktreeBranch ? ` worktree=${r.worktreeBranch}` : "";
			const parentTag = r.parentTaskId ? ` parent=${r.parentTaskId}` : "";
			const label = r.title ? r.title : clipText(extractTaskGoal(String(r.text ?? "")).replace(/\s+/g, " ").trim(), 160);
			lines.push(`- ${r.taskId} [${r.state ?? "active"}] from=${r.assignerLabel ?? r.assigner ?? "boss"}${parentTag}${wt}${formatDiskInlinePlan(r.plan)} · ${label}`);
		}
		sections.push(lines.join("\n"));
	}
	if (delegated.length > 0) {
		const lines = [`[DELEGATED TASKS ${delegated.length}]`];
		for (const r of delegated) {
			const wt = r.worktreeBranch ? ` worktree=${r.worktreeBranch}` : "";
			const label = r.title ? r.title : clipText(extractTaskGoal(String(r.text ?? "")).replace(/\s+/g, " ").trim(), 140);
			lines.push(`- ${r.taskId} [${r.state ?? "active"}] to=${r.target}${wt}${formatDiskInlinePlan(r.plan)} · ${label}`);
		}
		sections.push(lines.join("\n"));
	}
	return withDiagnostics(sections.join("\n\n"));
}
