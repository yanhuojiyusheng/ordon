import { existsSync, renameSync, rmSync } from "node:fs";
import { withStateLock } from "../project/lock.js";
import type { OrdonPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { BRIEF_TAIL_START_RE } from "./brief.js";
import { clipText, redactCommandSecrets, summarizeReceipt } from "./report.js";
import { readRegularFileDetailedSync } from "./safe-read-file.js";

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
	/** Actual changed-file list extracted from git (Ordon state directories excluded). */
	touchedFiles?: string[];
	at: number;
}

const MAX_STORED_FACTS = 20;
const MAX_INJECTED_FACTS = 6;
const FACTS_MAX_CHARS = 1800;
const GOAL_MAX_CHARS = 72;
const FACT_SUMMARY_MAX_CHARS = 280;
/** Replacement for a fact whose goal was never recorded, so no `Goal: undefined` ever reaches the prompt. */
const NO_GOAL_TEXT = "(no goal provided)";

const WORKFLOW_VERDICT_PROMPT_TAIL_RE =
	/\n+(?:Finish with deliver\(\{\s*verdict:|Optional:\s*pass deliver\(\{\s*verdict:)[\s\S]*$/;

function normalizeGoal(taskText: string): string {
	const beforeContract = (taskText.split(BRIEF_TAIL_START_RE)[0] ?? taskText).replace(WORKFLOW_VERDICT_PROMPT_TAIL_RE, "");
	const flat = beforeContract.replace(/\s+/g, " ").trim();
	if (!flat) return NO_GOAL_TEXT;
	const redacted = redactCommandSecrets(flat);
	return redacted.length <= GOAL_MAX_CHARS ? redacted : clipText(redacted, GOAL_MAX_CHARS);
}

function redactFactText(fact: SharedFact): SharedFact {
	return {
		...fact,
		goal: redactCommandSecrets(fact.goal),
		summary: redactCommandSecrets(fact.summary),
		report: redactCommandSecrets(fact.report),
		...(fact.worktreeBranch ? { worktreeBranch: redactCommandSecrets(fact.worktreeBranch) } : {}),
		...(fact.touchedFiles
			? { touchedFiles: fact.touchedFiles.map((file) => redactCommandSecrets(file)) }
			: {}),
	};
}

function escapeFactsClosingTag(text: string): string {
	return text.replace(/<\/ordon-facts>/gi, "<\\/ordon-facts>");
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
	const touchedFiles = [
		...new Set(
			(input.touchedFiles ?? [])
				.map((f) => f.trim().replaceAll("\\", "/"))
				.filter(Boolean)
				.map((f) => redactCommandSecrets(f)),
		),
	].slice(0, 12);
	return {
		taskId: input.taskId,
		member: input.member,
		codename: input.codename,
		goal: normalizeGoal(input.taskText),
		summary: compact,
		report: input.reportFileName,
		...(input.worktreeBranch ? { worktreeBranch: redactCommandSecrets(input.worktreeBranch) } : {}),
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

/** A trimmed non-empty string, or undefined for any other shape (numbers, objects, blank strings). */
function factText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Normalizes one stored fact: identity and result text are mandatory (a fact without them is skipped), while `goal`/`report`
 * degrade to safe text instead of injecting `Goal: undefined` / `(see undefined)` into the prompt.
 */
function sanitizeStoredFact(value: unknown): SharedFact | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	const taskId = factText(raw.taskId);
	const codename = factText(raw.codename);
	const rawSummary = factText(raw.summary);
	if (!taskId || !codename || !rawSummary) return undefined;
	const summary = redactCommandSecrets(rawSummary);
	const touchedFiles = Array.isArray(raw.touchedFiles)
		? raw.touchedFiles
				.map((file) => factText(file))
				.filter((file): file is string => file !== undefined)
				.map((file) => redactCommandSecrets(file))
				.slice(0, 12)
		: undefined;
	const worktreeBranchText = factText(raw.worktreeBranch);
	const worktreeBranch = worktreeBranchText ? redactCommandSecrets(worktreeBranchText) : undefined;
	return {
		taskId,
		member: factText(raw.member) ?? codename,
		codename,
		goal: redactCommandSecrets(factText(raw.goal) ?? NO_GOAL_TEXT),
		summary,
		report: redactCommandSecrets(factText(raw.report) ?? ""),
		at: typeof raw.at === "number" && Number.isFinite(raw.at) && raw.at >= 0 ? raw.at : 0,
		...(worktreeBranch ? { worktreeBranch } : {}),
		...(touchedFiles && touchedFiles.length > 0 ? { touchedFiles } : {}),
	};
}

/** Read the recorded shared facts; a missing file or a FIFO placeholder returns empty, while corruption or other read errors throw. */
export function readFacts(paths: OrdonPaths): SharedFact[] {
	const read = readRegularFileDetailedSync(paths.facts);
	if (!read.ok) {
		if (read.reason === "missing" || read.reason === "fifo") return [];
		if (read.reason === "error") throw read.error;
		throw new Error(`shared facts is not a regular file (${read.detail}): ${paths.facts}`);
	}
	const text = read.text;
	let raw: { version?: number; facts?: unknown };
	try {
		raw = JSON.parse(text) as { version?: number; facts?: unknown };
	} catch (error) {
		throw new CorruptFactsError(`Cannot parse shared facts ${paths.facts}: ${(error as Error).message}`);
	}
	if (raw?.version !== 1 || !Array.isArray(raw.facts)) {
		throw new CorruptFactsError(`Invalid shared facts format: ${paths.facts}`);
	}
	const facts: SharedFact[] = [];
	for (const item of raw.facts) {
		const fact = sanitizeStoredFact(item);
		if (fact) facts.push(fact);
	}
	return facts;
}

/** Update facts.json inside the state lock; a corrupted original is first quarantined as `.corrupt-<ts>`, never silently overwritten. */
function mutateFacts(paths: OrdonPaths, update: (facts: SharedFact[]) => SharedFact[]): void {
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
export function recordFact(paths: OrdonPaths, fact: SharedFact): void {
	mutateFacts(paths, (facts) => [...facts.filter((item) => item.taskId !== fact.taskId), redactFactText(fact)]);
}

/** When the worktree has been merged, clear the pending-merge marker so later members know the change is on the base branch. */
export function markFactMerged(paths: OrdonPaths, taskId: string): void {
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
export function removeFact(paths: OrdonPaths, taskId: string): void {
	if (!existsSync(paths.facts)) return;
	mutateFacts(paths, (facts) => facts.filter((item) => item.taskId !== taskId));
}

/** Clear the previous task's shared facts when starting a brand new task. */
export function clearFacts(paths: OrdonPaths): void {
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
			redactCommandSecrets(
				`- [${fact.codename} · ${fact.taskId}${wt}] Goal: ${fact.goal}${filesLine}\n  Result: ${fact.summary}${fact.report ? ` (see ${fact.report})` : ""}`,
			),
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
