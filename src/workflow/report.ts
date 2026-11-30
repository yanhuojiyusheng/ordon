import { randomBytes } from "node:crypto";
import type { TaskOutcome } from "../rack/host.js";

/** 生成唯一的任务 ID。 */
export function makeTaskId(): string {
	const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
	return `t-${stamp}-${randomBytes(6).toString("hex")}`;
}

/**
 * 把交接笔记拼在任务前面（报告 M11）。
 *
 * 笔记是主管写给这个成员的「这块地之前踩过什么坑」，比黑板更持久；
 * 以前只落盘，成员永远看不到，等于白记。
 */
export function withNotes(notes: string | undefined, task: string): string {
	const trimmed = notes?.trim();
	if (!trimmed) return task;
	return `<steward-notes>\n${trimmed}\n</steward-notes>\n\n${task}`;
}

/** 黑板全队可见，每次派活时读取最新内容。 */
export function withBoard(board: string, task: string): string {
	const trimmed = board.trim();
	if (!trimmed) return task;
	return `<steward-board>\n${trimmed}\n</steward-board>\n\n${task}`;
}

/**
 * 任务报告的 Markdown。导出是为了可测（报告 H4：三态必须在文件里体现）。
 */
export function renderReport(input: {
	taskId: string;
	member: string;
	task: string;
	reply: string;
	error?: string;
	startedAt: number;
	finishedAt: number;
	sessionFile: string;
	/** boss 自己动手的次数（报告里记一笔）。 */
	selfEdits: number;
	/** 三态结局（报告 H4）：done 有正文 / unknown 跑完没说话 / failed 报错或超时。 */
	outcome: TaskOutcome;
	cleanupWarning?: string;
}): string {
	const seconds = ((input.finishedAt - input.startedAt) / 1000).toFixed(1);
	return [
		`# ${input.taskId}`,
		"",
		`- member: ${input.member}`,
		`- started: ${new Date(input.startedAt).toISOString()}`,
		`- finished: ${new Date(input.finishedAt).toISOString()} (${seconds}s)`,
		`- session: ${input.sessionFile}`,
		`- status: ${input.outcome.status}`,
		`- boss 亲自动手: ${input.selfEdits} 次`,
		"",
		"## Task",
		"",
		input.task,
		"",
		"## Result",
		"",
		input.outcome.status === "failed"
			? `error: ${input.outcome.error ?? input.error ?? "unknown failure"}`
			: input.reply.trim() || "(这一轮没有任何正文输出：status=unknown)",
		"",
		...(input.cleanupWarning ? ["## Warnings", "", input.cleanupWarning, ""] : []),
	].join("\n");
}
