import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import type { TaskLifecycleState } from "./inject.js";

const MAX_TASK_HISTORY = 500;
const COMPACT_THRESHOLD_LINES = 600;
const MAX_TASK_TEXT = 2_000;
const MAX_SUMMARY_TEXT = 1_500;

export type TaskHistoryOutcome = "done" | "cancelled" | "stopped";

/** 已结单或停止的历史任务记录（持久化于 `.pi/steward/task-history.jsonl`）。 */
export interface TaskHistoryRecord {
	version: 1;
	taskId: string;
	assigner: string;
	assignerLabel: string;
	target: string;
	targetLabel: string;
	department: string;
	text: string;
	outcome: TaskHistoryOutcome;
	createdAt: number;
	finishedAt: number;
	durationMs: number;
	closedBy: string;
	closedByLabel: string;
	worktreeBranch?: string;
	reportPath?: string;
	summary?: string;
}

/** 当前仍在途或待验收的任务快照（由 `tasks.json` + 运行时状态汇总，支持跨重启读取）。 */
export interface InFlightTaskRecord {
	taskId: string;
	assigner: string;
	assignerLabel: string;
	target: string;
	targetLabel: string;
	department: string;
	state: TaskLifecycleState;
	text: string;
	createdAt: number;
	startedAt?: number;
	worktreeBranch?: string;
	reportPath?: string;
	reportedDone?: boolean;
	lastReportText?: string;
}

function clipText(value: string, maxChars: number): string {
	const trimmed = value.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function isValidOutcome(value: unknown): value is TaskHistoryOutcome {
	return value === "done" || value === "cancelled" || value === "stopped";
}

function parseHistoryLine(line: string): TaskHistoryRecord | undefined {
	if (!line.trim()) return undefined;
	try {
		const raw = JSON.parse(line) as Partial<TaskHistoryRecord>;
		if (!raw || typeof raw !== "object") return undefined;
		if (
			typeof raw.taskId !== "string" ||
			typeof raw.assigner !== "string" ||
			typeof raw.target !== "string" ||
			!isValidOutcome(raw.outcome) ||
			typeof raw.createdAt !== "number" ||
			typeof raw.finishedAt !== "number"
		) {
			return undefined;
		}
		return {
			version: 1,
			taskId: raw.taskId,
			assigner: raw.assigner,
			assignerLabel: typeof raw.assignerLabel === "string" && raw.assignerLabel ? raw.assignerLabel : raw.assigner,
			target: raw.target,
			targetLabel: typeof raw.targetLabel === "string" && raw.targetLabel ? raw.targetLabel : raw.target,
			department: typeof raw.department === "string" ? raw.department : "",
			text: typeof raw.text === "string" ? raw.text : "",
			outcome: raw.outcome,
			createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : raw.finishedAt,
			finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : raw.createdAt,
			durationMs:
				typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
					? raw.durationMs
					: Math.max(0, raw.finishedAt - raw.createdAt),
			closedBy: typeof raw.closedBy === "string" && raw.closedBy ? raw.closedBy : raw.assigner,
			closedByLabel:
				typeof raw.closedByLabel === "string" && raw.closedByLabel
					? raw.closedByLabel
					: typeof raw.closedBy === "string" && raw.closedBy
						? raw.closedBy
						: raw.assigner,
			...(typeof raw.worktreeBranch === "string" && raw.worktreeBranch ? { worktreeBranch: raw.worktreeBranch } : {}),
			...(typeof raw.reportPath === "string" && raw.reportPath ? { reportPath: raw.reportPath } : {}),
			...(typeof raw.summary === "string" && raw.summary ? { summary: raw.summary } : {}),
		};
	} catch {
		return undefined;
	}
}

/** 追加一条已结单/停止的任务记录到 `.pi/steward/task-history.jsonl`。 */
export function appendTaskHistory(paths: StewardPaths, record: TaskHistoryRecord): void {
	const summary = record.summary ? clipText(record.summary, MAX_SUMMARY_TEXT) : undefined;
	const normalized: TaskHistoryRecord = {
		version: 1,
		taskId: record.taskId,
		assigner: record.assigner,
		assignerLabel: record.assignerLabel || record.assigner,
		target: record.target,
		targetLabel: record.targetLabel || record.target,
		department: record.department,
		text: clipText(record.text, MAX_TASK_TEXT),
		outcome: record.outcome,
		createdAt: record.createdAt,
		finishedAt: record.finishedAt,
		durationMs: Math.max(0, record.durationMs),
		closedBy: record.closedBy,
		closedByLabel: record.closedByLabel || record.closedBy,
		...(record.worktreeBranch ? { worktreeBranch: record.worktreeBranch } : {}),
		...(record.reportPath ? { reportPath: record.reportPath } : {}),
		...(summary ? { summary } : {}),
	};

	mkdirSync(dirname(paths.taskHistory), { recursive: true });
	appendFileSync(paths.taskHistory, `${JSON.stringify(normalized)}\n`, "utf8");

	try {
		const content = readFileSync(paths.taskHistory, "utf8");
		const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
		if (lines.length > COMPACT_THRESHOLD_LINES) {
			const kept: TaskHistoryRecord[] = [];
			for (const line of lines) {
				const parsed = parseHistoryLine(line);
				if (parsed) kept.push(parsed);
			}
			const trimmed = kept.slice(-MAX_TASK_HISTORY);
			const tmp = `${paths.taskHistory}.${process.pid}.tmp`;
			writeFileSync(tmp, `${trimmed.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
			renameSync(tmp, paths.taskHistory);
		}
	} catch {
		// 压缩失败不影响历史记录追加。
	}
}

/** 读取 `.pi/steward/task-history.jsonl`（旧 → 新顺序，默认最多返回最近 200 条）。 */
export function readTaskHistory(paths: StewardPaths, limit = 200): TaskHistoryRecord[] {
	if (!existsSync(paths.taskHistory) || limit <= 0) return [];
	let raw = "";
	try {
		raw = readFileSync(paths.taskHistory, "utf8");
	} catch {
		return [];
	}
	const out: TaskHistoryRecord[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const parsed = parseHistoryLine(line);
		if (parsed) out.push(parsed);
	}
	return out.length > limit ? out.slice(-limit) : out;
}
