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
import { deriveTaskTitle, extractTaskGoal } from "../workflow/brief.ts";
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
 * 全带 `.js` 后缀，导不进来；两处各置一份字面量，由 `scripts/unit/task-ledger-persist.mjs` 的 F 系列用例
 * 锁住「同一账本两侧判定一致」。
 */
const DISK_LEDGER_STATES: readonly string[] = ["active", "queued", "pending_review"];

/**
 * 账本读取结果：`ok:false` 是「文件存在却读不出来」（真损坏），调用方必须显式呈现原因，**绝不得当空表**。
 * 与前台 `task-store.ts` 的 `TaskLedgerCorruptError` 同一口径：坏 JSON / 未知版本 / tasks 非数组 /
 * 单条记录缺 taskId、target、或 state 值非法 → 报坏；合法 v1 旧包与缺省 state 照旧读并归一成 `active`。
 */
export type DiskLedgerRead =
	| { ok: true; tasks: DiskTaskRecord[] }
	| { ok: false; reason: string; path: string };

/** 读盘校验失败：整个账本不可信，不能只丢那一条（丢一条会让下一次写盘把它永久抹掉）。 */
function ledgerCorrupt(path: string, reason: string): DiskLedgerRead {
	return { ok: false, path, reason };
}

export function readDiskTaskLedger(stewardRoot: string): DiskLedgerRead {
	const primaryPath = join(stewardRoot, "tasks.json");
	const legacyPath = join(stewardRoot, "assigned-tasks.json");
	const path = existsSync(primaryPath) ? primaryPath : existsSync(legacyPath) ? legacyPath : undefined;
	if (!path) return { ok: true, tasks: [] };
	let rawText: string;
	try {
		rawText = readFileSync(path, "utf8");
	} catch (error) {
		return ledgerCorrupt(path, `文件读取失败：${(error as Error).message}`);
	}
	if (rawText.trim().length === 0) return ledgerCorrupt(path, "文件存在但是 0 字节，没有可解析的内容");
	let raw: unknown;
	try {
		raw = JSON.parse(rawText);
	} catch (error) {
		return ledgerCorrupt(path, `JSON 解析失败：${(error as Error).message}`);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return ledgerCorrupt(path, "顶层结构不合法（version 必须为 1/2 且 tasks 必须是数组）");
	}
	const envelope = raw as { version?: unknown; tasks?: unknown };
	const version = envelope.version;
	if ((version !== 1 && version !== 2) || !Array.isArray(envelope.tasks)) {
		return ledgerCorrupt(path, "顶层结构不合法（version 必须为 1/2 且 tasks 必须是数组）");
	}
	const tasks: DiskTaskRecord[] = [];
	for (const [index, entry] of (envelope.tasks as unknown[]).entries()) {
		const where = `第 ${index + 1} 条记录`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return ledgerCorrupt(path, `${where}不是对象`);
		const rec = entry as DiskTaskRecord;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId) return ledgerCorrupt(path, `${where}缺少 taskId`);
		if (typeof rec.target !== "string" || !rec.target.trim()) {
			return ledgerCorrupt(path, `${where}（taskId=${taskId}）缺少 target`);
		}
		// 旧包（v1 `assigned-tasks.json`、旧 `tasks.json` 快照迁移后写回的行）天然没有 state：归一成 `active`，
		// 否则状态块与列表会把它当非法状态整条隐去。显式写了非法值才是真损坏。
		const state = rec.state === undefined ? "active" : rec.state;
		if (typeof state !== "string" || !state.trim() || !DISK_LEDGER_STATES.includes(state)) {
			return ledgerCorrupt(
				path,
				`${where}（taskId=${taskId}）state 非法：${typeof state === "string" ? state : JSON.stringify(state)}（合法值：${DISK_LEDGER_STATES.join("/")}）`,
			);
		}
		tasks.push({ ...rec, state });
	}
	return { ok: true, tasks };
}

/**
 * 兼容旧调用方的薄包装：`undefined` = 文件存在但读不出来（真损坏）。
 *
 * 新代码请直接用 [`readDiskTaskLedger`] 取原因：这里的 `undefined` 会丢掉「哪坏了」，
 * 调用方很容易顺手写成 `?? []` 又把损坏当空表。
 */
export function loadDiskTaskRecords(stewardRoot: string): DiskTaskRecord[] | undefined {
	const read = readDiskTaskLedger(stewardRoot);
	return read.ok ? read.tasks : undefined;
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
				const parsed = JSON.parse(raw) as Partial<DiskHistoryParent>;
				if (parsed.taskId === parentId) {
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
export const MEMBER_TASK_NOT_FOUND_PREFIX = "找不到你可以查看的未结单任务：";
/**
 * 成员侧账本文件存在但读不出来（0 字节/坏 JSON）时回执的前缀。
 *
 * 工具入口（`src/tools/member/get-task.ts`）据此标 `isError`：读坏不能当成「暂无任务」，
 * 否则成员会把账本损坏误认为上游没给自己派活。
 */
export const MEMBER_TASK_LEDGER_UNREADABLE_PREFIX = "任务账本损坏";

export function readMemberTasksFromDisk(stewardRoot: string, memberName: string, role: string, taskId?: string): string {
	const read = readDiskTaskLedger(stewardRoot);
	if (!read.ok) {
		// 与前台 `TaskLedgerCorruptError` 同一判定与同一原因文案：坏 JSON / 未知版本 / tasks 非数组 /
		// 缺 taskId·target / state 非法都不能读成「暂无任务」，否则成员会把账本损坏当成上游没派活。
		return `${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX}（${read.reason}）：${read.path}，原文件未被改动，请修复后重试。`;
	}
	const all = read.tasks;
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
			const wt = found.worktreeBranch ? `\nworktree：${found.worktreeBranch}` : "";
			const targetLine = found.target !== memberName ? `\n负责人：${found.target}` : "";
			const titleLine = found.title ? `\n标题：${found.title}` : "";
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
				parentLine = `\n上级任务：${pid}${pTitle ? ` · ${pTitle}` : ""}`;
			}
			const reworkPart =
				typeof found.lastReworkText === "string" && found.lastReworkText.trim()
					? `\n\n[最新返工要求]\n${found.lastReworkText.trim()}`
					: "";
			const parsedPlan = normalizeStoredPlan(found.plan);
			const planPart = parsedPlan
				? (() => {
						const c = planCounts(parsedPlan);
						return `\n\n[PLAN ${c.done}/${c.total}]\n${renderPlanTreeLines(parsedPlan).join("\n")}`;
					})()
				: "";
			return `[TASK ${found.taskId}]${titleLine}\n状态：${found.state ?? "active"}\n派活人：${found.assignerLabel ?? found.assigner ?? "boss"}${targetLine}${parentLine}${wt}\n\n${found.text ?? ""}${reworkPart}${planPart}`;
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
						if (readFileSync(pBody, "utf8") === pText) fileLine = `\n任务文件：${pBody}`;
					} catch {
						// 读不到正文文件时只保留 get_task 指路。
					}
				}
				return `[PARENT TASK ${pLive.taskId}]（直属上级任务 · 只读参考）\n标题：${pTitle}\n状态：${pLive.state ?? "active"}\n负责人：${pLive.target ?? "boss"}\n派活人：${pLive.assignerLabel ?? pLive.assigner ?? "boss"}${fileLine}\n\n${pLive.text ?? ""}`;
			}
			const pHist = findParentInHistory(stewardRoot, taskId);
			if (pHist) {
				const pTitle = deriveTaskTitle(pHist.title, String(pHist.text ?? ""));
				const summaryPart = pHist.summary ? `\n\n[结单摘要]\n${pHist.summary}` : "";
				return `[PARENT TASK ${pHist.taskId}]（直属上级任务 · 已结单 ${pHist.outcome ?? "done"}）\n标题：${pTitle}\n负责人：${pHist.target ?? "boss"}\n派活人：${pHist.assignerLabel ?? pHist.assigner ?? "boss"}\n\n${pHist.text ?? ""}${summaryPart}`;
			}
		}

		return `${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`;
	}

	const formatDiskInlinePlan = (raw: unknown): string => {
		const parsed = normalizeStoredPlan(raw);
		if (!parsed) return "";
		const c = planCounts(parsed);
		return ` [plan ${c.done}/${c.total}${c.current ? ` · ${c.current}` : ""}]`;
	};

	const sections: string[] = [];
	if (own.length === 0) {
		sections.push("[MY TASKS]\n暂时无未结单任务。");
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
	return sections.join("\n\n");
}
