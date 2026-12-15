import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import { assertSafeName } from "../project/paths.js";
import { withStateLock } from "../project/lock.js";
import { writeJsonAtomic } from "../team/team.js";
import type { NotificationGuard } from "./wait-barrier.js";

/**
 * Handover: after a manager departs, reports and receipts still in flight need a landing place.
 *
 * Background: `upOf()` bounces messages to boss when a manager seat is open, but receipts of **already dispatched** tasks
 * still name the previous manager; once that manager is dismissed, `deliverReceipt()` cannot find anyone and the receipt
 * falls into a hole (the old implementation just `return`ed). The worst thing for a department is not delay but loss: a
 * "done, diff is here" receipt lost leaves the new manager unsure whether the change finished, so it is redone or dropped.
 *
 * So when a manager departs, record "which department is vacant, who the previous manager was"; messages addressed to that
 * person are then persisted **per department**; when boss appoints a new manager they are delivered in order and removed
 * one by one after the member session confirms; a restart resumes unfinished handovers.
 */

export interface HandoverItem {
	/** Stable id, for dedup and troubleshooting. */
	id: string;
	/** Whether this is a task receipt or a member-initiated report. */
	kind: "receipt" | "report";
	/** Sender (the member's codename or name, decided by the caller). */
	from: string;
	/** Original recipient (the departed manager's name); receipts use it to decide "should this go through handover". */
	to: string;
	/** Original task id (only for receipts). */
	taskId?: string;
	/**
	 * Durable "receipt not routed" marker of the deliverable this receipt announces: an item stored here counts as routed, so its marker is settled
	 * only after the write really succeeded (a lost marker is a lost notification after a crash; a prematurely cleared one loses it for good too).
	 */
	receiptVersion?: number;
	/** Versioned markers merged into one aggregated receipt (barrier batches); settled together with `receiptVersion` above. */
	receiptsDone?: readonly { taskId: string; version: number }[];
	/** Optional live-state guard validated before replaying this handover item to a newly appointed manager. */
	guard?: NotificationGuard;
	/** Body (the whole text with its header line already laid out). */
	text: string;
	/** Write time (milliseconds). */
	at: number;
}

interface DepartmentInbox {
	/** Previous manager → departure time. Used to catch receipts returning along the old route. */
	vacated: Record<string, number>;
	items: HandoverItem[];
}

interface HandoverBook {
	version: 1;
	departments: Record<string, DepartmentInbox>;
}

/** Handover file path in the active team root (`.pi/steward/teams/<name>/handover.json`). */
export function handoverFile(paths: StewardPaths): string {
	return join(paths.root, "handover.json");
}

function emptyInbox(): DepartmentInbox {
	// Dictionaries use a null prototype: department/manager names may collide with prototype keys such as
	// `__proto__`/`constructor`. On a plain `{}`, `vacated["__proto__"] = at` changes the prototype instead of creating a key
	// (a silent fake success that also pollutes the prototype).
	return { vacated: Object.create(null) as Record<string, number>, items: [] };
}

/** Read the handover book; only ENOENT returns an empty book, while corruption or read failure throws, so a later write-back cannot silently wipe undelivered receipts. */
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
	// The carrier must have a null prototype: a `"__proto__"` key from `JSON.parse` is an own property, but filling it item
	// by item into a plain `{}` makes `departments["__proto__"] = box` change the prototype instead of creating a key
	// (historical data is then lost and the prototype polluted).
	const departments = Object.create(null) as Record<string, DepartmentInbox>;
	for (const [name, inbox] of Object.entries((parsed.departments as Record<string, unknown> | undefined) ?? {})) {
		if (!isRecord(inbox)) continue;
		// `vacated` must also move into a null prototype: `vacate()` writes new keys onto it, and a plain object is likewise
		// broken by prototype keys.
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
	// Ask for own properties first: on a plain object `departments["constructor"]` yields an inherited function, and
	// `found.items.push(...)` then explodes with `Cannot read properties of undefined`.
	if (Object.hasOwn(book.departments, department)) {
		const own = book.departments[department];
		if (own) return own;
	}
	const fresh = emptyInbox();
	book.departments[department] = fresh;
	return fresh;
}

/** Whose department, who departed: `m1` left → messages should land in "docs". */
export function departmentOfVacated(book: HandoverBook, name: string): string | undefined {
	for (const [department, box] of Object.entries(book.departments)) {
		if (Object.hasOwn(box.vacated, name)) return department;
	}
	return undefined;
}

/** Record "this department's manager departed". Until a replacement is appointed it stays the messages' landing place. */
export function vacate(paths: StewardPaths, department: string, manager: string): void {
	if (!department) return;
	// `manager` is a key of `vacated` (a member-name index): check the character set first to block odd JSON-key characters.
	// Division of labor: `assertDepartmentName` judges a department name's business validity (rejecting prototype keys and
	// fallback names), while `assertHandoverName` judges the character set of "a member name used as a key" (prototype keys
	// are not blocked, so such historical departments can keep being written).
	assertHandoverName(manager);
	withStateLock(paths, () => {
		const book = loadHandover(paths);
		inbox(book, department).vacated[manager] = Date.now();
		save(paths, book);
	});
}

/**
 * Take one message pending handover.
 *
 * When `department` is empty (the previous manager was in no department to begin with) it returns undefined: there is no
 * "department" to hand over in that case, and the caller should fall back to boss instead of writing the message into a
 * nonexistent department.
 */
export function push(
	paths: StewardPaths,
	department: string,
	item: Omit<HandoverItem, "id" | "at">,
): HandoverItem | undefined {
	if (!department) return undefined;
	// `to` is the original recipient (a member name), also used as a key once persisted, so check its character set at the entry.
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

/** How many messages are still piled up in a department (for panels and injection blocks). */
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

/** Read in persisted order; a message is removed only after a session confirmation arrives. */
export function readHandover(paths: StewardPaths, department: string): HandoverItem[] {
	const departments = loadHandover(paths).departments;
	// The read path must never throw for any department name: a prototype key missing on disk is just an empty array; never
	// "read" a fake department off the prototype chain.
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

/** Remove stale entries from a department's handover book by task id (e.g. a proxy superior already accepted and closed, so a newly appointed manager does not receive a duplicate old receipt). */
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

/** Remove a dissolved temporary department's handover inbox completely so no stale backlog lingers after permanent auto-dissolve. */
export function clearDepartmentHandover(paths: StewardPaths, department: string): void {
	const cleanDept = department.trim();
	if (!cleanDept) return;
	withStateLock(paths, () => {
		const book = loadHandover(paths);
		if (!Object.hasOwn(book.departments, cleanDept)) return;
		delete book.departments[cleanDept];
		save(paths, book);
	});
}

/** Render one message as text delivered to the new manager (the header explains where it came from and why it is late). */
export function renderHandover(item: HandoverItem): string {
	const tag = item.kind === "receipt" ? "receipt" : "report";
	const task = item.taskId ? ` task ${item.taskId}` : "";
	const when = new Date(item.at).toLocaleString();
	return `[Handover · previous manager departed ${when}] ${tag}${task} (from ${item.from})\n${item.text}`;
}

/**
 * Member-name validity (the handover file is indexed by member name, so path traversal must be blocked).
 *
 * Division of labor with `assertDepartmentName`: that one judges a department name's business validity (including "must not
 * be a prototype key"), while this one only looks at the character set of "a string used as a handover-book key". So
 * prototype keys are **allowed** here (historical `handover.json` may already contain a `__proto__` department, and a
 * security fix must not make old data unwritable).
 */
export function assertHandoverName(name: string): string {
	return assertSafeName(name, "handover key");
}
