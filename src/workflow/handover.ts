import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import { assertSafeName } from "../project/paths.js";
import { withStateLock } from "../project/lock.js";
import { writeJsonAtomic } from "../team/team.js";

/**
 * 交接：部长离任后，还在路上的汇报与回执要有个落处。
 *
 * 背景：`upOf()` 在部长空缺时会把人弹给 boss，但**已经派出去的活**回执还认着原部长的名字；
 * 原部长被解雇后 `deliverReceipt()` 找不到人，回执就掉进空洞（旧实现直接 `return`）。
 * 事业部最怕的不是延迟，是丢：一份「改完了，diff 在这里」的回执丢了，新部长就不知道
 * 改动是否已完成，只能重做或漏掉。
 *
 * 所以部长离任时记一条「哪个部门空缺、谁是原部长」，之后发给这个人的消息按**部门**落盘；
 * boss 补任新部长时按顺序交付，确认消息写入成员会话后逐条清除；重启可继续未完成的交接。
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
	/** 原部长 → 离任时间。用来接住沿旧路由返回的回执。 */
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

/** 读交接本；仅 ENOENT 返回空簿，损坏或读取失败抛出，防止后续写回把未交付回执静默抹空。 */
export function loadHandover(paths: StewardPaths): HandoverBook {
	const file = handoverFile(paths);
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, departments: {} };
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`无法解析交接簿 ${file}：${(error as Error).message}`);
	}
	if (!isRecord(parsed) || parsed.version !== 1 || (parsed.departments !== undefined && !isRecord(parsed.departments))) {
		throw new Error(`交接簿格式无效：${file}`);
	}
	const departments: Record<string, DepartmentInbox> = {};
	for (const [name, inbox] of Object.entries((parsed.departments as Record<string, unknown> | undefined) ?? {})) {
		if (!isRecord(inbox)) continue;
		departments[name] = {
			vacated: isRecord(inbox.vacated) ? (inbox.vacated as Record<string, number>) : {},
			items: Array.isArray(inbox.items) ? (inbox.items as HandoverItem[]) : [],
		};
	}
	return { version: 1, departments };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function save(paths: StewardPaths, book: HandoverBook): void {
	mkdirSync(paths.root, { recursive: true });
	writeJsonAtomic(handoverFile(paths), book);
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
	withStateLock(paths, () => {
		const book = loadHandover(paths);
		inbox(book, department).vacated[manager] = Date.now();
		save(paths, book);
	});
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
	const entry: HandoverItem = {
		...item,
		id: randomUUID(),
		at: Date.now(),
	};
	return withStateLock(paths, () => {
		const book = loadHandover(paths);
		inbox(book, department).items.push(entry);
		save(paths, book);
		return entry;
	});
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

/** 按落盘顺序读取，只有收到会话确认才移除该条消息。 */
export function readHandover(paths: StewardPaths, department: string): HandoverItem[] {
	return loadHandover(paths).departments[department]?.items ?? [];
}

export function acknowledgeHandover(paths: StewardPaths, department: string, id: string): boolean {
	return withStateLock(paths, () => {
		const book = loadHandover(paths);
		const box = book.departments[department];
		if (!box?.items.some((item) => item.id === id)) return false;
		box.items = box.items.filter((item) => item.id !== id);
		save(paths, book);
		return true;
	});
}

/** 把一条消息渲染成投给新部长的文本（头行说明它从哪来、为什么晚了）。 */
export function renderHandover(item: HandoverItem): string {
	const tag = item.kind === "receipt" ? "回执" : "汇报";
	const task = item.taskId ? ` task ${item.taskId}` : "";
	const when = new Date(item.at).toLocaleString();
	return `[补任交接 · 原部长离任 ${when}] ${tag}${task}（发件人 ${item.from}）\n${item.text}`;
}

/** 成员名合法性（交接文件按成员名索引，必须挡住路径穿越）。 */
export function assertHandoverName(name: string): string {
	return assertSafeName(name, "handover key");
}
