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
	// 字典用 null 原型：部门名/部长名可能刚好撞上 `__proto__`/`constructor` 这类原型键。
	// 普通 `{}` 上 `vacated["__proto__"] = at` 改的是原型而不是建键（静默假成功、且污染原型）。
	return { vacated: Object.create(null) as Record<string, number>, items: [] };
}

/** 读交接本；仅 ENOENT 返回空簿，损坏或读取失败抛出，防止后续写回把未交付回执静默抹空。 */
export function loadHandover(paths: StewardPaths): HandoverBook {
	const file = handoverFile(paths);
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { version: 1, departments: Object.create(null) as Record<string, DepartmentInbox> };
		}
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`cannot parse handover book ${file}: ${(error as Error).message}`);
	}
	if (!isRecord(parsed) || parsed.version !== 1 || (parsed.departments !== undefined && !isRecord(parsed.departments))) {
		throw new Error(`invalid handover book format: ${file}`);
	}
	// 承载对象必须是 null 原型：`JSON.parse` 出来的 `"__proto__"` 是自有属性，逐项填进普通 `{}` 时
	// `departments["__proto__"] = box` 会改原型而不是建键（历史数据就此读丢且被污染）。
	const departments = Object.create(null) as Record<string, DepartmentInbox>;
	for (const [name, inbox] of Object.entries((parsed.departments as Record<string, unknown> | undefined) ?? {})) {
		if (!isRecord(inbox)) continue;
		// `vacated` 也要换一进 null 原型：`vacate()` 会往它上面写新键，普通对象对原型键同样会被击穿。
		const vacated = Object.create(null) as Record<string, number>;
		if (isRecord(inbox.vacated)) {
			for (const [who, at] of Object.entries(inbox.vacated)) vacated[who] = at as number;
		}
		departments[name] = { vacated, items: Array.isArray(inbox.items) ? (inbox.items as HandoverItem[]) : [] };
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
	// 先问自有属性：普通对象上 `departments["constructor"]` 拿到的是继承来的函数，
	// 直接 `found.items.push(...)` 就会炸成 `Cannot read properties of undefined`。
	if (Object.hasOwn(book.departments, department)) {
		const own = book.departments[department];
		if (own) return own;
	}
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
	// `manager` 是 `vacated` 的键（成员名索引）：先过字符集，挡掉 JSON 键里的怪字符。
	// 分工：`assertDepartmentName` 判部门名业务合法性（拒原型键与兜底名），
	// `assertHandoverName` 判「当键使的成员名」字符集（不拦原型键，历史数据里的这些部门才能继续写）。
	assertHandoverName(manager);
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
	// `to` 是原收件人（成员 name），落盘后同样当键用，先在入口把字符集挡住。
	assertHandoverName(item.to);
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
	const departments = loadHandover(paths).departments;
	// 读路径对任何部门名都不能抛：原型键在盘上没有就是空数组，绝不能从原型链上“读”出一个假部门。
	if (!Object.hasOwn(departments, department)) return [];
	return departments[department]?.items ?? [];
}

export function acknowledgeHandover(paths: StewardPaths, department: string, id: string): boolean {
	return withStateLock(paths, () => {
		const book = loadHandover(paths);
		if (!Object.hasOwn(book.departments, department)) return false;
		const box = book.departments[department];
		if (!box?.items.some((item) => item.id === id)) return false;
		box.items = box.items.filter((item) => item.id !== id);
		save(paths, book);
		return true;
	});
}

/** 按工单号清理部门交接簿中的陈旧条目（例如代理上级已提前验收结单或取消，避免补任新部长重复收到旧回执）。 */
export function removeHandoverByTaskId(paths: StewardPaths, department: string, taskId: string): number {
	const cleanDept = department.trim();
	const cleanId = taskId.trim();
	if (!cleanDept || !cleanId) return 0;
	return withStateLock(paths, () => {
		const book = loadHandover(paths);
		if (!Object.hasOwn(book.departments, cleanDept)) return 0;
		const box = book.departments[cleanDept];
		if (!box || box.items.length === 0) return 0;
		const before = box.items.length;
		box.items = box.items.filter((item) => item.taskId !== cleanId);
		const removed = before - box.items.length;
		if (removed > 0) save(paths, book);
		return removed;
	});
}

/** 把一条消息渲染成投给新部长的文本（头行说明它从哪来、为什么晚了）。 */
export function renderHandover(item: HandoverItem): string {
	const tag = item.kind === "receipt" ? "receipt" : "report";
	const task = item.taskId ? ` task ${item.taskId}` : "";
	const when = new Date(item.at).toLocaleString();
	return `[Handover · previous manager departed ${when}] ${tag}${task} (from ${item.from})\n${item.text}`;
}

/**
 * 成员名合法性（交接文件按成员名索引，必须挡住路径穿越）。
 *
 * 与 `assertDepartmentName` 的分工：那边判部门名的业务合法性（含「不许是原型键」），这边只看
 * 「作为交接簿键用的字符串」的字符集。所以原型键在这里是**放行**的（历史 `handover.json` 里
 * 可能已经有 `__proto__` 部门，安全修复不能反过来让旧数据写不进去）。
 */
export function assertHandoverName(name: string): string {
	return assertSafeName(name, "handover key");
}
