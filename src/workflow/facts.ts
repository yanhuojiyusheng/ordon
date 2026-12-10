import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { withStateLock } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { clipText, summarizeReceipt } from "./report.js";

/** 单条已完成任务的共享事实，自动提供给并行或后续派活的成员参考。 */
export interface SharedFact {
	taskId: string;
	member: string;
	codename: string;
	goal: string;
	summary: string;
	report: string;
	/** 若在隔离 worktree 中完工，记录分支名，合并或丢弃后会更新。 */
	worktreeBranch?: string;
	/** 从 git 实测提取的实际改动文件列表（排除 Steward 状态目录）。 */
	touchedFiles?: string[];
	at: number;
}

const MAX_STORED_FACTS = 20;
const MAX_INJECTED_FACTS = 6;
const FACTS_MAX_CHARS = 1800;
const GOAL_MAX_CHARS = 72;
const FACT_SUMMARY_MAX_CHARS = 280;

function normalizeGoal(taskText: string): string {
	const beforeContract = taskText.split(/\n(?:- (?:files|context|boundaries|verify):|\[\s*(?:派活契约|Task brief)\]|<steward-map>)/)[0] ?? taskText;
	const flat = beforeContract.replace(/\s+/g, " ").trim();
	if (!flat) return "(未填写目标)";
	return flat.length <= GOAL_MAX_CHARS ? flat : clipText(flat, GOAL_MAX_CHARS);
}

function escapeFactsClosingTag(text: string): string {
	return text.replace(/<\/steward-facts>/gi, "<\\/steward-facts>");
}

/** 构造要写入 facts.json 的紧凑事实记录。 */
export function buildSharedFact(input: {
	taskId: string;
	member: string;
	codename: string;
	taskText: string;
	reply: string;
	reportFileName: string;
	worktreeBranch?: string;
	touchedFiles?: readonly string[];
	at?: number;
}): SharedFact {
	const compact = summarizeReceipt(input.reply, undefined, input.taskId, input.reportFileName, FACT_SUMMARY_MAX_CHARS)
		.replace(/\s*\n+\s*/g, " | ")
		.trim();
	const touchedFiles = [...new Set((input.touchedFiles ?? []).map((f) => f.trim().replaceAll("\\", "/")).filter(Boolean))].slice(0, 12);
	return {
		taskId: input.taskId,
		member: input.member,
		codename: input.codename,
		goal: normalizeGoal(input.taskText),
		summary: compact,
		report: input.reportFileName,
		...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
		...(touchedFiles.length > 0 ? { touchedFiles } : {}),
		at: input.at ?? Date.now(),
	};
}

class CorruptFactsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CorruptFactsError";
	}
}

/** 读取已记录的共享事实列表；仅文件不存在（ENOENT）返回空，损坏或其他读错误抛出。 */
export function readFacts(paths: StewardPaths): SharedFact[] {
	let text: string;
	try {
		text = readFileSync(paths.facts, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	let raw: { version?: number; facts?: unknown };
	try {
		raw = JSON.parse(text) as { version?: number; facts?: unknown };
	} catch (error) {
		throw new CorruptFactsError(`无法解析共享事实 ${paths.facts}：${(error as Error).message}`);
	}
	if (raw?.version !== 1 || !Array.isArray(raw.facts)) {
		throw new CorruptFactsError(`共享事实格式无效：${paths.facts}`);
	}
	return raw.facts.filter(
		(item): item is SharedFact =>
			Boolean(item) &&
			typeof item === "object" &&
			typeof (item as SharedFact).taskId === "string" &&
			typeof (item as SharedFact).codename === "string" &&
			typeof (item as SharedFact).summary === "string",
	);
}

/** 在状态锁内更新 facts.json；若原文件损坏则先隔离备份为 `.corrupt-<ts>`，绝不静默覆盖历史。 */
function mutateFacts(paths: StewardPaths, update: (facts: SharedFact[]) => SharedFact[]): void {
	withStateLock(paths, () => {
		let current: SharedFact[];
		try {
			current = readFacts(paths);
		} catch (error) {
			if (!(error instanceof CorruptFactsError)) throw error;
			const backup = `${paths.facts}.corrupt-${Date.now()}`;
			renameSync(paths.facts, backup);
			current = [];
		}
		const next = update(current).slice(-MAX_STORED_FACTS);
		writeJsonAtomic(paths.facts, { version: 1, facts: next });
	});
}

/** 追加或覆盖同一 taskId 的已完成事实。 */
export function recordFact(paths: StewardPaths, fact: SharedFact): void {
	mutateFacts(paths, (facts) => [...facts.filter((item) => item.taskId !== fact.taskId), fact]);
}

/** worktree 已合并时清除待合并标记，让后续成员知道改动已进入基线分支。 */
export function markFactMerged(paths: StewardPaths, taskId: string): void {
	if (!existsSync(paths.facts)) return;
	mutateFacts(paths, (facts) => {
		if (!facts.some((item) => item.taskId === taskId && item.worktreeBranch)) return facts;
		return facts.map((item) => {
			if (item.taskId !== taskId) return item;
			const { worktreeBranch: _removed, ...rest } = item;
			return rest;
		});
	});
}

/** worktree 改动被丢弃时移出共享事实，避免误导后续成员以为改动仍有效。 */
export function removeFact(paths: StewardPaths, taskId: string): void {
	if (!existsSync(paths.facts)) return;
	mutateFacts(paths, (facts) => facts.filter((item) => item.taskId !== taskId));
}

/** 开始全新任务时清空上一项任务的共享事实。 */
export function clearFacts(paths: StewardPaths): void {
	withStateLock(paths, () => {
		rmSync(paths.facts, { force: true });
	});
}

/** 将近期事实渲染为紧凑只读列表；优先保留最新条目并严控总字符数。 */
export function formatFacts(facts: SharedFact[], excludeTaskId?: string): string {
	const candidates = facts.filter((item) => item.taskId !== excludeTaskId).slice(-MAX_INJECTED_FACTS);
	if (candidates.length === 0) return "";

	const selected: string[] = [];
	let totalChars = 0;
	for (const fact of [...candidates].reverse()) {
		const wt = fact.worktreeBranch ? ` · worktree:${fact.worktreeBranch}(待合并)` : "";
		const filesLine = fact.touchedFiles?.length
			? `\n  改动文件：${fact.touchedFiles.slice(0, 6).join("、")}${fact.touchedFiles.length > 6 ? ` 等 ${fact.touchedFiles.length} 个` : ""}`
			: "";
		const line = escapeFactsClosingTag(
			`- [${fact.codename} · ${fact.taskId}${wt}] 目标：${fact.goal}${filesLine}\n  结果：${fact.summary}（详见 ${fact.report}）`,
		);
		const cost = line.length + (selected.length > 0 ? 1 : 0);
		if (selected.length > 0 && totalChars + cost > FACTS_MAX_CHARS) break;
		if (selected.length === 0 && line.length > FACTS_MAX_CHARS) {
			selected.unshift(clipText(line, FACTS_MAX_CHARS));
			break;
		}
		selected.unshift(line);
		totalChars += cost;
	}
	return selected.join("\n");
}
