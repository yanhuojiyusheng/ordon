import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { withStateLock } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { clipText, summarizeReceipt } from "./report.js";

/** Shared fact of a single completed task, automatically provided as reference to members doing parallel or later work. */
export interface SharedFact {
	taskId: string;
	member: string;
	codename: string;
	goal: string;
	summary: string;
	report: string;
	/** Branch name recorded when finishing inside an isolated worktree; updated after merge or discard. */
	worktreeBranch?: string;
	/** Actual changed-file list extracted from git (Steward state directories excluded). */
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
	if (!flat) return "(no goal provided)";
	return flat.length <= GOAL_MAX_CHARS ? flat : clipText(flat, GOAL_MAX_CHARS);
}

function escapeFactsClosingTag(text: string): string {
	return text.replace(/<\/steward-facts>/gi, "<\\/steward-facts>");
}

/** Build the compact fact record about to be written to facts.json. */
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

/** Read the recorded shared facts; only a missing file (ENOENT) returns empty, while corruption or other read errors throw. */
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
		throw new CorruptFactsError(`Cannot parse shared facts ${paths.facts}: ${(error as Error).message}`);
	}
	if (raw?.version !== 1 || !Array.isArray(raw.facts)) {
		throw new CorruptFactsError(`Invalid shared facts format: ${paths.facts}`);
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

/** Update facts.json inside the state lock; a corrupted original is first quarantined as `.corrupt-<ts>`, never silently overwritten. */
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

/** Append or overwrite the completed fact of the same taskId. */
export function recordFact(paths: StewardPaths, fact: SharedFact): void {
	mutateFacts(paths, (facts) => [...facts.filter((item) => item.taskId !== fact.taskId), fact]);
}

/** When the worktree has been merged, clear the pending-merge marker so later members know the change is on the base branch. */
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

/** When a worktree's change is discarded, remove the shared fact so later members are not misled into thinking it still applies. */
export function removeFact(paths: StewardPaths, taskId: string): void {
	if (!existsSync(paths.facts)) return;
	mutateFacts(paths, (facts) => facts.filter((item) => item.taskId !== taskId));
}

/** Clear the previous task's shared facts when starting a brand new task. */
export function clearFacts(paths: StewardPaths): void {
	withStateLock(paths, () => {
		rmSync(paths.facts, { force: true });
	});
}

/** Render recent facts as a compact read-only list; keep the newest items and strictly cap total characters. */
export function formatFacts(facts: SharedFact[], excludeTaskId?: string): string {
	const candidates = facts.filter((item) => item.taskId !== excludeTaskId).slice(-MAX_INJECTED_FACTS);
	if (candidates.length === 0) return "";

	const selected: string[] = [];
	let totalChars = 0;
	for (const fact of [...candidates].reverse()) {
		const wt = fact.worktreeBranch ? ` · worktree:${fact.worktreeBranch}(pending merge)` : "";
		const filesLine = fact.touchedFiles?.length
			? `\n  Changed files: ${fact.touchedFiles.slice(0, 6).join(", ")}${fact.touchedFiles.length > 6 ? ` (+${fact.touchedFiles.length - 6} more, ${fact.touchedFiles.length} total)` : ""}`
			: "";
		const line = escapeFactsClosingTag(
			`- [${fact.codename} · ${fact.taskId}${wt}] Goal: ${fact.goal}${filesLine}\n  Result: ${fact.summary} (see ${fact.report})`,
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
