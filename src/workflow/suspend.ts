import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeName, type StewardPaths } from "../project/paths.js";
import { replaceFileAtomic } from "../project/atomic-file.js";
import type { Member } from "../team/types.js";
import { clipText } from "./report.js";

/**
 * 暂离（解雇 / 部门解散）的归档。
 *
 * 产品规则：解雇不是「抹掉」，而是**暂离**。人从花名册上下来、手上的活停下来，
 * 但 30 分钟内 boss 可以把它召回（原部门、原代号、原会话）；逾期才真的离职。
 * 既然是「暂时」，走的时候就有东西要交接：手上在跑的活干到哪、还有哪些排队没开、
 * 已经出了哪些报告。这些按「成员＋消息」写进一个文件，**解散操作把路径返回给 boss**，
 * 召回的人接手时先读它。
 *
 * 为什么一个成员一个文件、而不是一个部门一个大文件：召回是逐个/逐个部门进行的，
 * 一个成员一个文件才能在「只召回其中三个人」时精确地只交那三份；也方便 boss 直接
 * `read` 某一个人的现场，而不用在几百行里翻。
 */

/** 归档文件里单条记录的形态（按任务写入，读起来是一条一条的）。 */
export interface ArchiveTask {
	taskId?: string;
	target?: string;
	text: string;
	status: "running" | "queued" | "done" | "failed";
	report?: string;
	note?: string;
}

export interface ArchiveFile {
	version: 1;
	/** 成员名（文件名同名，已做安全校验）。 */
	name: string;
	codename: string;
	role: string;
	department: string;
	/** 为什么离场：个人解雇 / 部门解散。 */
	reason: "fire" | "suspend";
	/** 暂离时间与召回截止点（毫秒）。 */
	firedAt: number;
	deadline: number;
	/** 会话文件（召回要恢复的是同一个人，不是同名新人）。 */
	sessionFile: string;
	/** 手上正在跑 / 排队中的任务（已停）。 */
	tasks: ArchiveTask[];
	/** 已出的报告文件名（只留文件名，内容本来就在 reports/ 里）。 */
	reports: string[];
	/** 交接给下一位的说明（boss 或新部长读它）。 */
	summary: string;
}

/** 归档文件名：`<name>-<时间戳>.md`（md 方便直接 read，机器读也够）。 */
export function archiveFile(paths: StewardPaths, name: string, firedAt: number): string {
	const safe = assertSafeName(name, "member name");
	return join(paths.archive, `${safe}-${new Date(firedAt).toISOString().replace(/[:.]/g, "-")}.md`);
}

/** 部门解散的归档（整部门一个文件，路径要返回给 boss）。 */
export function departmentArchiveFile(paths: StewardPaths, department: string, firedAt: number): string {
	const label = department.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
	const key = createHash("sha256").update(department).digest("hex").slice(0, 16);
	return join(paths.archive, `dept-${label ? `${label}-` : ""}${key}-${new Date(firedAt).toISOString().replace(/[:.]/g, "-")}.md`);
}

/** 供召回窗口内恢复部门看板用的临时快照文件（位于 archive 目录，不混入活跃 boards/）。 */
export function departmentBoardSnapshotFile(paths: Pick<StewardPaths, "archive">, department: string): string {
	const key = createHash("sha256").update(department.trim(), "utf8").digest("hex").slice(0, 16);
	return join(paths.archive, `dept-board-${key}.json`);
}

/** 保存解散部门的看板快照（与成员暂离共享同一个召回截止时间 deadline）。 */
export function saveDepartmentBoardSnapshot(
	paths: Pick<StewardPaths, "archive">,
	department: string,
	content: string,
	deadline: number,
): string {
	mkdirSync(paths.archive, { recursive: true });
	const file = departmentBoardSnapshotFile(paths, department);
	const tmp = `${file}.${process.pid}.tmp`;
	replaceFileAtomic(tmp, file, (tmpPath) => {
		writeFileSync(tmpPath, JSON.stringify({ department: department.trim(), content, deadline }), "utf8");
	});
	return file;
}

/**
 * 取出并消费召回窗口内的部门看板快照：
 * 无论是否过期都会删除快照文件；仅当未过期且部门名匹配时返回原看板正文。
 */
export function takeDepartmentBoardSnapshot(
	paths: Pick<StewardPaths, "archive">,
	department: string,
	now = Date.now(),
): string | undefined {
	const name = department.trim();
	if (!name) return undefined;
	const file = departmentBoardSnapshotFile(paths, name);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	try {
		rmSync(file, { force: true });
	} catch {
		// 忽略并发清理
	}
	try {
		const parsed = JSON.parse(raw) as { department?: unknown; content?: unknown; deadline?: unknown };
		if (parsed.department !== name || typeof parsed.content !== "string" || typeof parsed.deadline !== "number") {
			return undefined;
		}
		return parsed.deadline >= now ? parsed.content : undefined;
	} catch {
		return undefined;
	}
}

/** 清理已不再需要的部门看板暂离快照（空部门解散或无看板内容时调用）。 */
export function removeDepartmentBoardSnapshot(paths: Pick<StewardPaths, "archive">, department: string): void {
	const name = department.trim();
	if (!name) return;
	try {
		rmSync(departmentBoardSnapshotFile(paths, name), { force: true });
	} catch {
		// 忽略不存在或并发已清理的场景。
	}
}

/**
 * 从已有的报告文件里摘出一条交接用的痕迹（暂离的人手上那条活干到哪了）。
 *
 * 只读前几行：报告是给人看的，摘取 summary 用不着整份正文，也避免把一大堆
 * 输出灌进归档（存档是要给人读的）。
 */
export function readReportDigest(path: string): { status?: string; result?: string } {
	try {
		const text = readFileSync(path, "utf8");
		const status = /^- status: (.+)$/m.exec(text)?.[1]?.trim();
		const result = /## Result\n([\s\S]{0,400})/.exec(text)?.[1]?.trim();
		return { ...(status ? { status } : {}), ...(result ? { result } : {}) };
	} catch {
		return {};
	}
}

/** 一条消息渲染成 markdown 小节。 */
function renderTask(task: ArchiveTask, index: number): string {
	const head = `### ${index + 1}. ${task.status === "running" ? "[stopped while running]" : task.status === "queued" ? "[queued, not started]" : task.status === "failed" ? "[failed]" : "[completed]"}${task.taskId ? ` \`${task.taskId}\`` : ""}`;
	const lines = [head, ""];
	lines.push(`- Task: ${clipText(task.text.replace(/\n/g, " "), 400, "")}`);
	if (task.report) lines.push(`- Report: ${task.report}`);
	if (task.note) lines.push(`- Note: ${task.note}`);
	return lines.join("\n");
}

/** 把一份归档渲染成 markdown。 */
export function renderArchive(file: ArchiveFile): string {
	const lines: string[] = [];
	lines.push(`# Suspension archive: ${file.codename} (${file.name})`);
	lines.push("");
	lines.push(
		`- Role: ${file.role} | Department: ${file.department || "boss direct"}`,
		`- Reason: ${file.reason === "suspend" ? "department dissolved" : "individual dismissal (suspended)"}`,
		`- Suspended at: ${new Date(file.firedAt).toLocaleString()}`,
		`- Recall deadline: ${new Date(file.deadline).toLocaleString()} (recallable within ${Math.round((file.deadline - file.firedAt) / 60000)} minutes; auto-departure after that)`,
		`- Session file: ${file.sessionFile} (reused after recall)`,
	);
	if (file.summary) {
		lines.push("", "## Handover notes", "", file.summary);
	}
	if (file.tasks.length > 0) {
		lines.push("", "## Work in hand at suspension", "");
		file.tasks.forEach((task, index) => lines.push(renderTask(task, index), ""));
	}
	if (file.reports.length > 0) {
		lines.push("## Reports produced", "");
		for (const report of file.reports) lines.push(`- ${report}`);
	}
	lines.push("");
	lines.push("> Recall: `/steward recall " + file.name + "` (or whole department `/steward recall --dept " + (file.department || "…") + "`).");
	return lines.join("\n");
}

/** 写一份归档，返回路径（boss 要能拿到路径）。 */
export function writeArchive(paths: StewardPaths, file: ArchiveFile): string {
	mkdirSync(paths.archive, { recursive: true });
	const path = archiveFile(paths, file.name, file.firedAt);
	writeFileSync(path, `${renderArchive(file)}\n`, "utf8");
	return path;
}

/** 部门解散：整部门一个归档，把所有人的现场合在一份里。 */
export function writeDepartmentArchive(
	paths: StewardPaths,
	department: string,
	entries: Array<{ file: ArchiveFile; path: string }>,
	reason: string,
	options?: { board?: string },
): string {
	mkdirSync(paths.archive, { recursive: true });
	const now = entries[0]?.file.firedAt ?? Date.now();
	const path = departmentArchiveFile(paths, department, now);
	const lines: string[] = [`# Department dissolution archive: ${department}`, ""];
	lines.push(`- Time: ${new Date(now).toLocaleString()}`);
	lines.push(`- Members: ${entries.length}`);
	if (reason) lines.push(`- Note: ${reason}`);
	lines.push("", "## Member archives", "");
	for (const entry of entries) {
		lines.push(`- ${entry.file.codename} (${entry.file.name}) → ${entry.path}`);
	}
	const board = options?.board?.trim();
	if (board) {
		lines.push("", "## Department board snapshot", "", board);
	}
	lines.push("");
	lines.push(`> Recall whole department: \`/steward recall --dept ${department}\``);
	writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
	return path;
}

/** 成员是否还能被召回到某个部门（部门还在就必须是成员；部门解散了则回原部门）。 */
export function recallTargetOf(member: Member): string {
	return member.department ?? "";
}
