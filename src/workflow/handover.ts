import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import { assertSafeName } from "../project/paths.js";

/**
 * 交接：部长离任后，还在路上的汇报与回执要有个落处。
 *
 * 背景：`upOf()` 在部长空缺时会把人弹给 boss，但**已经派出去的活**回执还认着原部长的名字；
 * 原部长被解雇后 `deliverReceipt()` 找不到人，回执就掉进空洞（旧实现直接 `return`）。
 * 事业部最怕的不是延迟，是丢：一份「改完了，diff 在这里」的回执丢了，新部长就不知道
 * 改动是否已完成，只能重做或漏掉。
 *
 * 所以部长离任时记一条「哪个部门空缺、谁是原部长」，之后发给这个人的消息按**部门**落盘；
 * boss 补任新部长时按顺序交付（`drain()` 一次取走，落盘即清），重启后仍然有效。
 *
 * 为什么单独一个文件而不是塞进 team.json：team.json 走「磁盘优先 + 内存补」的合并写，
 * 为了一个纯追加的收件箱去改动那套合并语义，风险远大于收益（部门的成员索引当初就是这么错的）。
 */

export interface HandoverItem {
	/** 稳定的 id，便于去重与排查。 */
	id: string;
	/** 这条是任务回执还是成员主动汇报。 */
	kind: "receipt" | "report";
	/** 发件人（成员的 codename 或 name，由调用方决定）。 */
	from: string;
	/** 原收件人（离任的部长 name）；回执用它判断「该不该走交接」。 */
	to: string;
	/** 原任务 id（回执才有）。 */
	taskId?: string;
	/** 正文（已经排好头行的整段文本）。 */
	text: string;
	/** 写盘时间（毫秒）。 */
	at: number;
}

interface DepartmentInbox {
	/** 原部长 → 离任时间。补任后整条清掉。 */
	vacated: Record<string, number>;
	items: HandoverItem[];
}

interface HandoverBook {
	version: 1;
	departments: Record<string, DepartmentInbox>;
}

/** 交接文件路径（`.pi/steward/handover.json`）。 */
export function handoverFile(paths: StewardPaths): string {
	return join(paths.root, "handover.json");
}

function emptyInbox(): DepartmentInbox {
	return { vacated: {}, items: [] };
}

/** 读交接本；文件不存在或坏了都当成空的（不能因为收件箱读不出来就开不了工）。 */
export function loadHandover(paths: StewardPaths): HandoverBook {
	const file = handoverFile(paths);
	if (!existsSync(file)) return { version: 1, departments: {} };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<HandoverBook>;
		const departments: Record<string, DepartmentInbox> = {};
		for (const [name, inbox] of Object.entries(parsed.departments ?? {})) {
			departments[name] = {
				vacated: isRecord(inbox?.vacated) ? (inbox.vacated as Record<string, number>) : {},
				items: Array.isArray(inbox?.items) ? (inbox.items as HandoverItem[]) : [],
			};
		}
		return { version: 1, departments };
	} catch {
		return { version: 1, departments: {} };
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function save(paths: StewardPaths, book: HandoverBook): void {
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(handoverFile(paths), `${JSON.stringify(book, null, "\t")}\n`, "utf8");
}

function inbox(book: HandoverBook, department: string): DepartmentInbox {
	const found = book.departments[department];
	if (found) return found;
	const fresh = emptyInbox();
	book.departments[department] = fresh;
	return fresh;
}

/** 谁的部门、谁离任了：`m1` 走了 → 消息该落在「docs」。 */
export function departmentOfVacated(book: HandoverBook, name: string): string | undefined {
	for (const [department, box] of Object.entries(book.departments)) {
		if (Object.hasOwn(box.vacated, name)) return department;
	}
	return undefined;
}

/** 记下「这个部门的部长离任了」。补任前它一直是消息的落处。 */
export function vacate(paths: StewardPaths, department: string, manager: string): void {
	if (!department) return;
	const book = loadHandover(paths);
	const box = inbox(book, department);
	box.vacated[manager] = Date.now();
	save(paths, book);
}

/**
 * 收一条待交接的消息。
 *
 * `department` 为空（原部长本来就不在任何部门）时返回 undefined：那种情况下没有
 * 「部门」可以交接，调用方应该退回 boss，而不是把消息写进一个不存在的部门。
 */
export function push(
	paths: StewardPaths,
	department: string,
	item: Omit<HandoverItem, "id" | "at">,
): HandoverItem | undefined {
	if (!department) return undefined;
	const book = loadHandover(paths);
	const box = inbox(book, department);
	const entry: HandoverItem = {
		...item,
		id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		at: Date.now(),
	};
	box.items.push(entry);
	save(paths, book);
	return entry;
}

/** 部门里还压着多少条（面板与注入块用）。 */
export function backlog(paths: StewardPaths): Array<{ department: string; count: number; vacated: string[] }> {
	const book = loadHandover(paths);
	return Object.entries(book.departments)
		.filter(([, box]) => box.items.length > 0 || Object.keys(box.vacated).length > 0)
		.map(([department, box]) => ({
			department,
			count: box.items.length,
			vacated: Object.keys(box.vacated),
		}));
}

/**
 * 部长到任：把攒下的消息**按到达顺序**取走（并清空）。
 *
 * 返回而不是直接投递，是为了让调用方（runtime）用同一条 `pool.insert` 通道送进去，
 * 也让单测能在不起 rack 的情况下验证「顺序」和「跨重启仍在」。
 */
export function drain(paths: StewardPaths, department: string): HandoverItem[] {
	const book = loadHandover(paths);
	const box = book.departments[department];
	if (!box) return [];
	const items = [...box.items].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
	box.items = [];
	box.vacated = {};
	save(paths, book);
	return items;
}

/** 交接摘要（补任时给新部长一句开场白）。 */
export function describe(items: HandoverItem[]): string {
	if (items.length === 0) return "";
	const counts = { receipt: 0, report: 0 };
	for (const item of items) counts[item.kind] += 1;
	const parts: string[] = [];
	if (counts.receipt) parts.push(`${counts.receipt} 条任务回执`);
	if (counts.report) parts.push(`${counts.report} 条汇报`);
	return `${items.length} 条待交接消息（${parts.join("、")}）`;
}

/** 把一条消息渲染成投给新部长的文本（头行说明它从哪来、为什么晚了）。 */
export function renderHandover(item: HandoverItem, manager: string): string {
	const tag = item.kind === "receipt" ? "回执" : "汇报";
	const task = item.taskId ? ` task ${item.taskId}` : "";
	const when = new Date(item.at).toLocaleString();
	return `[补任交接 · 原部长离任 ${when}] ${tag}${task}（发件人 ${item.from}）\n${item.text}`;
}

/** 成员名合法性（交接文件按成员名索引，必须挡住路径穿越）。 */
export function assertHandoverName(name: string): string {
	return assertSafeName(name, "handover key");
}
