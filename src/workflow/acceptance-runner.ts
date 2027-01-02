/**
 * Asynchronous host-side verification check runner, worktree content fingerprinting,
 * and live base-branch Drift computation for the configurable acceptance pipeline.
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeSync,
} from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { safeHostGitEnv, sanitizedSubprocessEnv } from "../project/git-env.ts";
import type { OrdonPaths } from "../project/paths.js";
import { markManagedTempDir } from "../project/tmp-owner.ts";
import { resolveWorktreeBinDirs, rewriteWorktreeBashEnv } from "../rack/guard/path-policy.js";
import type { Member } from "../team/types.js";
import type { AcceptanceCheckResult } from "./acceptance.js";
import {
	extractBgCheckSummary,
	isBgTaskActiveStatus,
	type BgTaskActionResult,
	type BgTaskStatus,
	type BgTaskView,
} from "./bg-tasks.js";
import { formatDuration } from "./metrics.js";
import { normalizeScopePath } from "./brief.js";
import {
	computeIntegrationDrift,
	computeWorktreeDrift,
	type ComputeIntegrationDriftOptions,
	type IntegrationDriftBaseline,
} from "./integration-drift.js";
import {
	GateQueue,
	type GatePermit,
	type GateQueueConfig,
	type GateQueueEntryInfo,
	type GateQueueOptions,
	type GateQueueSnapshot,
} from "./gate-queue.js";

export type { GateQueueEntryInfo };
import { clipText, redactCommandSecrets } from "./report.js";
import type { RuntimeHost } from "./runtime-types.js";
import {
	findReusableVerificationPass,
	isTrustworthyVerificationCommand,
	type VerificationSource,
	type WorktreeVerificationEntry,
} from "./verification.js";
import { recordTaskVerification } from "./verification-store.js";
import { isDepartmentWorktree, projectWorktreeNodeModules, type WorktreeRecord } from "./worktree.js";
import {
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	computeWorktreeVerificationSnapshotsAsync,
	isPathWithinRoot,
} from "./worktree-fingerprint.ts";
import { PROJECT_PATHS, verifyLinkedWorktreeGitIntegrity } from "./worktree-git-state.ts";

export {
	computeIntegrationDrift,
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	computeWorktreeDrift,
	isPathWithinRoot,
	type ComputeIntegrationDriftOptions,
	type IntegrationDriftBaseline,
};

const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;
const GIT_EXEC_TIMEOUT_MS = 10_000;
const MAX_CHECK_LOG_BYTES = 1024 * 1024;
const MAX_SUMMARY_BUFFER_CHARS = 64 * 1024;
const ERROR_SNIPPET_MAX_CHARS = 280;
const MAX_TRACKED_OUTPUT_LINES = 2_000;
const MAX_RECENT_RUNS = 32;

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/** Format an internal `AcceptanceRunner` / `GateQueue` key (e.g. `wf:wf-1234abcd:check`) into a readable `/ordon bg` id (`wf-1234abcd/check`). */
export function formatRunDisplayId(taskId: string): string {
	const clean = taskId.trim();
	const wfMatch = /^wf:([^:]+):(.+)$/.exec(clean);
	if (wfMatch) return `${wfMatch[1]}/${wfMatch[2]}`;
	return clean;
}

function stripRunAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, "");
}

function appendTrackedRunChunk(tracked: TrackedAcceptanceRun, rawRedacted: string, isStderr: boolean): void {
	const clean = stripRunAnsi(rawRedacted).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const combined = (isStderr ? tracked.partialStderr : tracked.partialStdout) + clean;
	const parts = combined.split("\n");
	const trailing = parts.pop() ?? "";
	if (isStderr) tracked.partialStderr = trailing;
	else tracked.partialStdout = trailing;
	for (const line of parts) {
		tracked.outputLines.push(line);
	}
	if (tracked.outputLines.length > MAX_TRACKED_OUTPUT_LINES) {
		tracked.outputLines.splice(0, tracked.outputLines.length - MAX_TRACKED_OUTPUT_LINES);
		tracked.outputTruncated = true;
	}
}

function flushTrackedRunPartials(tracked: TrackedAcceptanceRun): void {
	if (tracked.partialStdout) {
		tracked.outputLines.push(tracked.partialStdout);
		tracked.partialStdout = "";
	}
	if (tracked.partialStderr) {
		tracked.outputLines.push(tracked.partialStderr);
		tracked.partialStderr = "";
	}
	if (tracked.outputLines.length > MAX_TRACKED_OUTPUT_LINES) {
		tracked.outputLines.splice(0, tracked.outputLines.length - MAX_TRACKED_OUTPUT_LINES);
		tracked.outputTruncated = true;
	}
}

function runGitText(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): string | undefined {
	if (!verifyLinkedWorktreeGitIntegrity(cwd, { requireBackPointer: false }).ok) return undefined;
	try {
		return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			encoding: "utf8",
			timeout: GIT_EXEC_TIMEOUT_MS,
			maxBuffer,
			stdio: ["ignore", "pipe", "ignore"],
			env: safeHostGitEnv(),
		});
	} catch {
		return undefined;
	}
}

/** Split `git ... -z` output into raw paths, preserving trailing spaces and special characters. */
function splitGitNulPaths(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw.split("\0").filter((entry) => entry.length > 0);
}

function hashWorktreeContent(worktreePath: string): string | undefined {
	return computeWorktreeContentFingerprint(worktreePath);
}

export interface WorktreeFingerprintSnapshot {
	contentFingerprint?: string;
	baseHeadSha?: string;
	baseBranch?: string;
}

function runGitBuffer(cwd: string, args: string[], maxBuffer = 16 * 1024 * 1024): Buffer | undefined {
	if (!verifyLinkedWorktreeGitIntegrity(cwd, { requireBackPointer: false }).ok) return undefined;
	try {
		return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			timeout: GIT_EXEC_TIMEOUT_MS,
			maxBuffer,
			stdio: ["ignore", "pipe", "ignore"],
			env: safeHostGitEnv(),
		});
	} catch {
		return undefined;
	}
}

/**
 * Capture a deterministic snapshot of the frozen worktree's content + its true ancestor on the target
 * base branch (`git merge-base <wtHead> <baseRef>`) at `deliver` time so Integration Drift detects
 * commits merged both while the worker was coding and after `deliver`.
 */
export function captureWorktreeFingerprint(
	worktreePath: string | undefined,
	targetDir: string,
	baseBranch?: string,
): WorktreeFingerprintSnapshot {
	const resolvedBranch =
		baseBranch?.trim() || runGitText(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const currentBaseSha = runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim();
	let baseHeadSha = currentBaseSha;
	if (worktreePath && existsSync(worktreePath) && currentBaseSha) {
		const wtHead = runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
		if (wtHead) {
			const mergeBase = runGitText(targetDir, ["merge-base", wtHead, currentBaseSha])?.trim();
			if (mergeBase) baseHeadSha = mergeBase;
		}
	}
	const contentFingerprint = worktreePath ? hashWorktreeContent(worktreePath) : undefined;
	return {
		...(contentFingerprint ? { contentFingerprint } : {}),
		...(baseHeadSha ? { baseHeadSha } : {}),
		...(resolvedBranch && resolvedBranch !== "HEAD" ? { baseBranch: resolvedBranch } : {}),
	};
}

const STDIO_CLOSE_GRACE_MS = 300;

function killProcessGroup(pid: number | undefined): void {
	if (!pid || pid <= 0) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			return;
		}
	}
	const timer = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already exited.
			}
		}
	}, 500);
	timer.unref();
}

const STDERR_TAIL_MAX_LINES = 12;
const STDERR_TAIL_MAX_CHARS = 800;

const STATEFUL_SHELL_HEADS = new Set([
	"cd",
	"pushd",
	"popd",
	"export",
	"unset",
	"set",
	"shopt",
	"source",
	".",
	"eval",
	"exec",
	"alias",
	"unalias",
	"umask",
	"local",
	"declare",
	"typeset",
	"readonly",
	"trap",
	"ulimit",
	"shift",
	"return",
	"exit",
	"read",
	"wait",
	"builtin",
]);

const SHELL_CONTROL_WORDS = new Set([
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"for",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"function",
	"select",
	"time",
]);

/**
 * Safely split a single top-level stateless `cmd1 && cmd2 && ...` chain into individual step commands
 * so each step gets exact `stepIndex`, `durationMs`, `exitCode`, `stderrTail`, and `logPath` attribution.
 *
 * Strictly conservative (never breaks bash semantics): returns `[raw]` unchanged whenever the command contains
 * `;`, `||`, newlines, background `&`, heredocs (`<<`), control-flow keywords, subshell/brace groups, or any
 * step that mutates shell session state (`cd`, `export`, `set`, `source`, bare variable assignments, etc.).
 */
export function splitStatelessAndChain(raw: string): string[] {
	const trimmed = raw.trim();
	if (!trimmed || !trimmed.includes("&&")) return [trimmed || raw];
	if (trimmed.includes("\n") || trimmed.includes("\r")) return [trimmed];

	const segments: string[] = [];
	let segStart = 0;
	let inSingle = false;
	let inDouble = false;
	let inBacktick = false;
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;

	for (let i = 0; i < trimmed.length; i += 1) {
		const ch = trimmed[i]!;
		const next = trimmed[i + 1];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && next !== undefined) {
				i += 1;
				continue;
			}
			if (ch === '"') inDouble = false;
			continue;
		}
		if (inBacktick) {
			if (ch === "\\" && next !== undefined) {
				i += 1;
				continue;
			}
			if (ch === "`") inBacktick = false;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			i += 1;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "`") {
			inBacktick = true;
			continue;
		}
		if (ch === "(") {
			parenDepth += 1;
			continue;
		}
		if (ch === ")") {
			if (parenDepth === 0) return [trimmed];
			parenDepth -= 1;
			continue;
		}
		if (ch === "{") {
			braceDepth += 1;
			continue;
		}
		if (ch === "}") {
			if (braceDepth === 0) return [trimmed];
			braceDepth -= 1;
			continue;
		}
		if (ch === "[" && next === "[") {
			bracketDepth += 1;
			i += 1;
			continue;
		}
		if (ch === "]" && next === "]") {
			if (bracketDepth > 0) bracketDepth -= 1;
			i += 1;
			continue;
		}
		if (parenDepth > 0 || braceDepth > 0 || bracketDepth > 0) continue;

		// Top-level comment ends the command cleanly; keep unsplit to preserve exact syntax.
		if (ch === "#" && (i === 0 || /\s/.test(trimmed[i - 1]!))) return [trimmed];
		// Reject top-level `;`, `||`, heredoc `<<`, or background `&` (not `&&`, not `2>&1`, not `>&`, not `&>`).
		if (ch === ";") return [trimmed];
		if (ch === "|" && next === "|") return [trimmed];
		if (ch === "<" && next === "<") return [trimmed];
		if (ch === "&" && next === "&") {
			const part = trimmed.slice(segStart, i).trim();
			if (!part) return [trimmed];
			segments.push(part);
			i += 1;
			segStart = i + 1;
			continue;
		}
		if (ch === "&") {
			const prev = i > 0 ? trimmed[i - 1] : "";
			const isRedir = prev === ">" || prev === "<" || next === ">" || prev === "|";
			if (!isRedir) return [trimmed];
		}
	}
	if (inSingle || inDouble || inBacktick || parenDepth !== 0 || braceDepth !== 0 || bracketDepth !== 0) {
		return [trimmed];
	}
	const tail = trimmed.slice(segStart).trim();
	if (!tail) return [trimmed];
	segments.push(tail);
	if (segments.length < 2) return [trimmed];

	for (const seg of segments) {
		if (seg.startsWith("(") || seg.startsWith("{") || seg.startsWith("!")) return [trimmed];
		// Strip leading inline env assignments (`FOO=1 BAR="a b" cmd ...`); if nothing remains, it is a
		// bare stateful variable assignment (e.g. `FOO="hello world" && echo "$FOO"`) and must not split.
		let rest = seg;
		while (rest.length > 0) {
			const assignPrefix = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
			if (!assignPrefix) break;
			let pos = assignPrefix[0].length;
			let qSingle = false;
			let qDouble = false;
			while (pos < rest.length) {
				const c = rest[pos]!;
				if (qSingle) {
					if (c === "'") qSingle = false;
					pos += 1;
					continue;
				}
				if (qDouble) {
					if (c === "\\" && pos + 1 < rest.length) {
						pos += 2;
						continue;
					}
					if (c === '"') qDouble = false;
					pos += 1;
					continue;
				}
				if (c === "\\" && pos + 1 < rest.length) {
					pos += 2;
					continue;
				}
				if (c === "'") {
					qSingle = true;
					pos += 1;
					continue;
				}
				if (c === '"') {
					qDouble = true;
					pos += 1;
					continue;
				}
				if (/\s/.test(c)) break;
				pos += 1;
			}
			rest = rest.slice(pos).trimStart();
		}
		if (!rest) return [trimmed];
		const headMatch = /^([^\s|<>]+)/.exec(rest);
		const head = headMatch?.[1] ?? "";
		if (!head || STATEFUL_SHELL_HEADS.has(head) || SHELL_CONTROL_WORDS.has(head)) {
			return [trimmed];
		}
	}
	return segments;
}

/** Expand an array of gate commands, splitting pure stateless top-level `&&` chains into individually tracked steps. */
export function expandRunCheckSteps(checks: readonly string[]): string[] {
	const expanded: string[] = [];
	for (const cmd of checks) {
		const parts = splitStatelessAndChain(cmd);
		for (const p of parts) {
			if (p.trim()) expanded.push(p.trim());
		}
	}
	return expanded;
}

const SALIENT_ERROR_LINE_RE =
	/\bFAIL\b|\bAssertionError\b|TS\d+:|SyntaxError|TypeError|ReferenceError|\bERR_[A-Z0-9_]+\b|\berror:|ERROR\b|\bpanic:|Traceback\b|Exception:|Command failed|\bexited with\b|ELIFECYCLE|\bFailed\b/i;

const PASSING_TEST_LINE_RE = /^(?:✓|✔|PASS\b|ok\s+\d)/;

function cleanNonEmptyLines(raw: string): string[] {
	return raw
		.replace(ANSI_ESCAPE_RE, "")
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
}

function extractStderrTail(stderrRaw: string, combinedRaw: string, timedOut: boolean): string | undefined {
	const stderrLines = cleanNonEmptyLines(stderrRaw);
	const sourceLines = stderrLines.length > 0 ? stderrLines : cleanNonEmptyLines(combinedRaw);
	if (sourceLines.length === 0) return timedOut ? "[timed out] (no output captured)" : undefined;
	const tailLines = sourceLines.slice(-STDERR_TAIL_MAX_LINES).map((line) => redactCommandSecrets(line));
	let joined = tailLines.join("\n");
	if (timedOut) joined = `[timed out]\n${joined}`;
	if (joined.length > STDERR_TAIL_MAX_CHARS) {
		joined = `…${joined.slice(-(STDERR_TAIL_MAX_CHARS - 1))}`;
	}
	return joined;
}

function extractErrorSnippet(stderrRaw: string, combinedRaw: string, exitCode: number | null, timedOut: boolean): string {
	if (timedOut) return "check timed out";
	const stderrLines = cleanNonEmptyLines(stderrRaw).map((l) => l.trim());
	const combinedLines = cleanNonEmptyLines(combinedRaw).map((l) => l.trim());
	if (stderrLines.length === 0 && combinedLines.length === 0) {
		return `exited with code ${exitCode ?? "?"}`;
	}
	const findBottomSalient = (lines: readonly string[]): string | undefined => {
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const line = lines[i]!;
			if (PASSING_TEST_LINE_RE.test(line)) continue;
			if (SALIENT_ERROR_LINE_RE.test(line)) return line;
		}
		return undefined;
	};
	const salient =
		findBottomSalient(stderrLines) ??
		findBottomSalient(combinedLines) ??
		stderrLines[stderrLines.length - 1] ??
		combinedLines[combinedLines.length - 1]!;
	return clipText(redactCommandSecrets(salient), ERROR_SNIPPET_MAX_CHARS);
}

function safeFileSegment(raw: string): string {
	return raw.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "task";
}

export interface RunAcceptanceChecksOptions {
	paths: OrdonPaths;
	taskId: string;
	version: number;
	owner: string;
	cwd: string;
	/** Short display label for the execution directory shown in `/ordon bg` (e.g. `wt/wf-xxxx` or `repo`). */
	dirLabel?: string;
	/** Optional display label (e.g. workflow node title) shown in `/ordon bg`. */
	label?: string;
	checks: readonly string[];
	timeoutMs?: number;
	/** Live SHA-256 worktree content fingerprint used to reuse already-verified passes without re-running identical checks. */
	liveFingerprint?: string;
	/** Previously observed trustworthy verification entries for this task's worktree. */
	reusableEntries?: readonly WorktreeVerificationEntry[];
	/** Optional tag inserted into check log filenames (e.g. `"integration"`). */
	logTag?: string;
	/** Optional OS-level sandbox command wrapper returning an executable argv (`[bwrap, ...]`) for each check command. */
	sandboxWrap?: (command: string, cwd: string) => string[] | undefined;
	/** Optional callback invoked after each freshly executed check finishes (used to populate the shared verification ledger). */
	onCheckCompleted?: (result: AcceptanceCheckResult) => void;
}

export interface RunAcceptanceChecksResult {
	aborted: boolean;
	ok: boolean;
	results: AcceptanceCheckResult[];
	firstFailure?: AcceptanceCheckResult;
}

interface TrackedAcceptanceRun {
	id: string;
	taskId: string;
	owner: string;
	command: string;
	label?: string;
	dir: string;
	dirLabel: string;
	status: BgTaskStatus;
	enqueuedAt: number;
	startedAt: number;
	lastOutputAt: number;
	finishedAt?: number;
	exitCode?: number | null;
	cancelledReason?: string;
	logFile: string;
	logTruncated: boolean;
	sandboxed: boolean;
	outputLines: string[];
	partialStdout: string;
	partialStderr: string;
	outputTruncated: boolean;
	timedOut: boolean;
}

interface ActiveAcceptanceRun {
	controller: AbortController;
	owner: string;
	activePid?: number;
	tracked: TrackedAcceptanceRun;
}

export interface AcceptanceRunnerOptions extends GateQueueOptions {
	/** Optional shared host GateQueue so `{ run }` gates and `bg_task` share one load-aware execution queue. */
	gateQueue?: GateQueue;
}

/**
 * Manages asynchronous acceptance check runs owned by `OrdonRuntime`.
 * Supports cancellation on rework / finish / pause / shutdown and exposes running/queued/recent state for `wait()` and `/ordon bg`.
 */
export class AcceptanceRunner {
	private readonly active = new Map<string, ActiveAcceptanceRun>();
	private readonly recent = new Map<string, TrackedAcceptanceRun>();
	private readonly gateQueue: GateQueue;

	constructor(options?: AcceptanceRunnerOptions) {
		this.gateQueue = options?.gateQueue ?? new GateQueue(options);
	}

	updateGateQueueConfig(config?: GateQueueConfig): void {
		this.gateQueue.updateConfig(config);
	}

	isQueued(taskId: string): boolean {
		return this.gateQueue.isQueued(taskId);
	}

	queuePosition(taskId: string): number | undefined {
		return this.gateQueue.queuePosition(taskId);
	}

	gateQueueSnapshot(): GateQueueSnapshot {
		return this.gateQueue.snapshot();
	}

	gateStates(): Map<string, GateQueueEntryInfo> {
		return this.gateQueue.entries();
	}

	private toBgTaskView(tracked: TrackedAcceptanceRun): BgTaskView {
		const queuePosition =
			tracked.status === "queued" ? this.gateQueue.queuePosition(tracked.taskId) : undefined;
		return {
			id: tracked.id,
			owner: tracked.owner,
			command: tracked.command,
			...(tracked.label ? { label: tracked.label } : {}),
			dir: tracked.dir,
			dirLabel: tracked.dirLabel,
			taskId: tracked.taskId,
			status: tracked.status,
			enqueuedAt: tracked.enqueuedAt,
			...(queuePosition !== undefined ? { queuePosition } : {}),
			startedAt: tracked.startedAt,
			lastOutputAt: tracked.lastOutputAt,
			...(tracked.finishedAt !== undefined ? { finishedAt: tracked.finishedAt } : {}),
			...(tracked.exitCode !== undefined ? { exitCode: tracked.exitCode } : {}),
			...(tracked.cancelledReason ? { cancelledReason: tracked.cancelledReason } : {}),
			taintedByMerge: false,
			taintReasons: [],
			logFile: tracked.logFile,
			logTruncated: tracked.logTruncated,
			...(tracked.sandboxed ? { sandboxed: true } : {}),
		};
	}

	private findTracked(idRaw: string): TrackedAcceptanceRun | undefined {
		const id = idRaw.trim();
		if (!id) return undefined;
		const byActiveKey = this.active.get(id);
		if (byActiveKey) return byActiveKey.tracked;
		for (const run of this.active.values()) {
			if (run.tracked.id === id) return run.tracked;
		}
		const byRecent = this.recent.get(id);
		if (byRecent) return byRecent;
		for (const run of this.recent.values()) {
			if (run.taskId === id) return run;
		}
		return undefined;
	}

	private recordRecent(tracked: TrackedAcceptanceRun): void {
		// Never overwrite a newer active run for the same display id.
		for (const activeRun of this.active.values()) {
			if (activeRun.tracked.id === tracked.id) return;
		}
		this.recent.delete(tracked.id);
		this.recent.set(tracked.id, tracked);
		while (this.recent.size > MAX_RECENT_RUNS) {
			const oldest = this.recent.keys().next();
			if (oldest.done) break;
			this.recent.delete(oldest.value);
		}
	}

	/** Read-only `BgTaskView` entries for active (`queued`/`running`) and recent `{ run }` gate executions (for `/ordon bg`). */
	listRunViews(): BgTaskView[] {
		const out: BgTaskView[] = [];
		const seenIds = new Set<string>();
		for (const run of this.active.values()) {
			seenIds.add(run.tracked.id);
			out.push(this.toBgTaskView(run.tracked));
		}
		for (const tracked of this.recent.values()) {
			if (seenIds.has(tracked.id)) continue;
			out.push(this.toBgTaskView(tracked));
		}
		return out;
	}

	hasRun(idRaw: string): boolean {
		return Boolean(this.findTracked(idRaw));
	}

	/** Read redacted, ANSI-stripped live or recent output lines for a `{ run }` gate (for `/ordon bg`). */
	readOutputLines(
		idRaw: string,
		maxLines = MAX_TRACKED_OUTPUT_LINES,
	): { lines: string[]; totalLines: number; truncated: boolean } {
		const tracked = this.findTracked(idRaw);
		if (!tracked) return { lines: [], totalLines: 0, truncated: false };
		const limit = Math.max(1, Math.min(10_000, Math.floor(maxLines)));
		let rawLines = tracked.outputLines;
		let extraTruncated = false;
		if (rawLines.length === 0 && !isBgTaskActiveStatus(tracked.status) && tracked.logFile && existsSync(tracked.logFile)) {
			try {
				const text = readFileSync(tracked.logFile, "utf8");
				rawLines = stripRunAnsi(redactCommandSecrets(text)).replace(/\r\n/g, "\n").split("\n");
			} catch {
				rawLines = [];
			}
		}
		const hasPartial = tracked.status === "running" && Boolean(tracked.partialStdout || tracked.partialStderr);
		if (hasPartial) {
			rawLines = [...rawLines];
			if (tracked.partialStdout) rawLines.push(tracked.partialStdout);
			if (tracked.partialStderr) rawLines.push(tracked.partialStderr);
		}
		const totalLines = rawLines.length;
		if (totalLines > limit) extraTruncated = true;
		const lines = totalLines > limit ? rawLines.slice(-limit) : [...rawLines];
		return {
			lines,
			totalLines,
			truncated: tracked.outputTruncated || tracked.logTruncated || extraTruncated,
		};
	}

	/** Plain-text status + output tail for `/ordon bg <runId> --plain`. */
	statusPlain(
		idRaw: string,
		tailLinesRaw?: number,
		ownerLabel: (owner: string) => string = (o) => o,
	): BgTaskActionResult {
		const tracked = this.findTracked(idRaw);
		if (!tracked) {
			return {
				ok: false,
				text: `Background task not found: "${idRaw.trim()}" (run /ordon bg --plain to list tasks).`,
			};
		}
		const view = this.toBgTaskView(tracked);
		const now = Date.now();
		const elapsed = formatDuration(Math.max(0, (view.finishedAt ?? now) - (view.enqueuedAt ?? view.startedAt)));
		const statusLabel =
			view.status === "queued" && view.queuePosition !== undefined
				? `queued (#${view.queuePosition})`
				: view.status;
		const exitPart =
			!isBgTaskActiveStatus(view.status) && view.exitCode !== undefined && view.exitCode !== null
				? ` · exit=${view.exitCode}`
				: "";
		const tailLimit = Math.max(1, Math.min(200, Math.floor(tailLinesRaw ?? 50)));
		const output = this.readOutputLines(view.id, tailLimit);
		const lines = [
			`[${view.id}] ${statusLabel}${exitPart} · ${elapsed}`,
			`Owner: ${ownerLabel(view.owner)}`,
			`Dir: ${view.dirLabel}`,
			`Command: ${redactCommandSecrets(view.command)}`,
		];
		if (view.label) lines.push(`Label: ${view.label}`);
		if (view.logFile) lines.push(`Log: ${view.logFile}`);
		if (output.lines.length > 0) {
			lines.push(
				output.truncated ? `Output (last ${output.lines.length} lines, truncated):` : `Output (${output.lines.length} lines):`,
				...output.lines,
			);
		} else if (view.status === "queued") {
			lines.push("(queued in host execution queue — waiting for a slot)");
		} else {
			lines.push("(no output yet)");
		}
		return { ok: true, text: lines.join("\n"), task: view };
	}

	isRunning(taskId: string): boolean {
		return this.active.has(taskId);
	}

	hasRunningForOwner(owner?: string): boolean {
		if (!owner) return this.active.size > 0;
		for (const run of this.active.values()) {
			if (run.owner === owner) return true;
		}
		return false;
	}

	listRunningTaskIds(owner?: string): string[] {
		const out: string[] = [];
		for (const [taskId, run] of this.active.entries()) {
			if (!owner || run.owner === owner) out.push(taskId);
		}
		return out;
	}

	cancel(taskId: string): boolean {
		const existing = this.active.get(taskId);
		if (!existing) return false;
		this.active.delete(taskId);
		existing.controller.abort();
		killProcessGroup(existing.activePid);
		return true;
	}

	cancelAll(): void {
		for (const taskId of [...this.active.keys()]) {
			this.cancel(taskId);
		}
		this.gateQueue.clear();
	}

	async runChecks(options: RunAcceptanceChecksOptions): Promise<RunAcceptanceChecksResult> {
		this.cancel(options.taskId);
		const controller = new AbortController();
		const steps = expandRunCheckSteps(options.checks);
		const totalSteps = steps.length;
		const needsExecution = steps.some(
			(command) => !findReusableVerificationPass(options.reusableEntries, command, options.liveFingerprint, "."),
		);
		const now = Date.now();
		const displayId = formatRunDisplayId(options.taskId);
		const relDir = relative(options.paths.projectRoot, options.cwd).replace(/\\/g, "/");
		const dirLabel = options.dirLabel?.trim() || (relDir && !relDir.startsWith("..") ? relDir : "repo");
		const tracked: TrackedAcceptanceRun = {
			id: displayId,
			taskId: options.taskId,
			owner: options.owner,
			command: steps.join(" && ") || "(empty)",
			...(options.label?.trim() ? { label: options.label.trim() } : {}),
			dir: options.cwd,
			dirLabel,
			status: needsExecution ? "queued" : "running",
			enqueuedAt: now,
			startedAt: now,
			lastOutputAt: now,
			logFile: "",
			logTruncated: false,
			sandboxed: Boolean(options.sandboxWrap),
			outputLines: [],
			partialStdout: "",
			partialStderr: "",
			outputTruncated: false,
			timedOut: false,
		};
		const entry: ActiveAcceptanceRun = { controller, owner: options.owner, tracked };
		this.recent.delete(displayId);
		this.active.set(options.taskId, entry);

		const results: AcceptanceCheckResult[] = [];
		const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
		const logDir = join(options.paths.logs, "acceptance");
		let permit: GatePermit | null = null;
		let finalResult: RunAcceptanceChecksResult | undefined;

		try {
			if (needsExecution) {
				permit = await this.gateQueue.acquire(options.taskId, controller.signal);
				if (!permit || controller.signal.aborted) {
					finalResult = { aborted: true, ok: false, results };
					return finalResult;
				}
			}
			const runStartedAt = Date.now();
			tracked.status = "running";
			tracked.startedAt = runStartedAt;
			tracked.lastOutputAt = runStartedAt;
			try {
				mkdirSync(logDir, { recursive: true });
			} catch {
				// Best effort; individual check still runs even if log dir cannot be created.
			}
			for (const [idx, command] of steps.entries()) {
				const stepIndex = idx + 1;
				if (controller.signal.aborted) {
					finalResult = { aborted: true, ok: false, results };
					return finalResult;
				}
				tracked.command = command;
				const reusable = findReusableVerificationPass(options.reusableEntries, command, options.liveFingerprint, ".");
				if (reusable) {
					tracked.outputLines.push(
						`[cached pass] ${redactCommandSecrets(command)} (reused from ${reusable.source})`,
					);
					results.push({
						command: redactCommandSecrets(command),
						ok: true,
						exitCode: 0,
						durationMs: 0,
						stepIndex,
						totalSteps,
						...(reusable.summary?.length ? { summary: reusable.summary } : {}),
						cached: true,
						cachedFrom: reusable.source,
						cachedAt: reusable.at,
					});
					continue;
				}
				if (totalSteps > 1) {
					tracked.outputLines.push(`--- [${stepIndex}/${totalSteps}] $ ${redactCommandSecrets(command)} ---`);
				}
				const tagPart = options.logTag ? `-${safeFileSegment(options.logTag)}` : "";
				const logTaskId = options.taskId.replace(/^wf:(?=wf-)/, "");
				const logFileName = `${safeFileSegment(logTaskId)}-v${options.version}${tagPart}-check${stepIndex}.log`;
				const logAbsPath = join(logDir, logFileName);
				const logRelPath = relative(options.paths.projectRoot, logAbsPath).replace(/\\/g, "/");
				tracked.logFile = logAbsPath;
				const result = await this.runSingleCheck(
					entry,
					command,
					options.cwd,
					options.paths.projectRoot,
					logAbsPath,
					logRelPath,
					timeoutMs,
					options.sandboxWrap,
					stepIndex,
					totalSteps,
				);
				if (controller.signal.aborted) {
					finalResult = { aborted: true, ok: false, results };
					return finalResult;
				}
				results.push(result);
				options.onCheckCompleted?.(result);
				if (!result.ok) {
					finalResult = { aborted: false, ok: false, results, firstFailure: result };
					return finalResult;
				}
			}
			finalResult = { aborted: false, ok: true, results };
			return finalResult;
		} finally {
			permit?.release();
			if (this.active.get(options.taskId) === entry) {
				this.active.delete(options.taskId);
			}
			flushTrackedRunPartials(tracked);
			tracked.finishedAt = Date.now();
			if (controller.signal.aborted || finalResult?.aborted) {
				tracked.status = "cancelled";
				tracked.cancelledReason = "cancelled";
			} else if (finalResult?.ok) {
				tracked.status = "passed";
				tracked.exitCode = 0;
			} else if (tracked.timedOut) {
				tracked.status = "timed_out";
				tracked.exitCode = finalResult?.firstFailure?.exitCode ?? null;
			} else {
				tracked.status = "failed";
				tracked.exitCode = finalResult?.firstFailure?.exitCode ?? null;
			}
			this.recordRecent(tracked);
		}
	}

	private runSingleCheck(
		run: ActiveAcceptanceRun,
		command: string,
		cwd: string,
		projectRoot: string,
		logAbsPath: string,
		logRelPath: string,
		timeoutMs: number,
		sandboxWrap?: (command: string, cwd: string) => string[] | undefined,
		stepIndex?: number,
		totalSteps?: number,
	): Promise<AcceptanceCheckResult> {
		const startedAt = Date.now();
		return new Promise((resolveResult) => {
			let logFd: number | undefined;
			let logBytes = 0;
			let logTruncated = false;
			try {
				logFd = openSync(logAbsPath, "w");
				const header = redactCommandSecrets(`# acceptance check\n# cmd: ${command}\n# cwd: ${cwd}\n\n`);
				const headerBuf = Buffer.from(header, "utf8");
				writeSync(logFd, headerBuf);
				logBytes += headerBuf.length;
			} catch {
				logFd = undefined;
			}

			const closeLog = (): void => {
				if (logFd !== undefined) {
					try {
						closeSync(logFd);
					} catch {
						// Ignore close failure.
					}
					logFd = undefined;
				}
			};

			let outputBuffer = "";
			let stderrBuffer = "";
			let timedOut = false;
			let settled = false;
			let exitCode: number | null = null;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined;

			const envRec = { toolName: "bash" as const, input: { command } };
			const rewroteWorktree = rewriteWorktreeBashEnv(envRec, cwd, { repoRoot: projectRoot });
			const binDirs = resolveWorktreeBinDirs(cwd, projectRoot);
			const binPathPrefix = binDirs.length > 0 ? binDirs.join(":") : undefined;
			if (!rewroteWorktree && binPathPrefix) {
				// Even when running from the main project root (non-isolated), prepend local `node_modules/.bin`
				// and `.venv/bin` so `{ run: ["vitest run"] }` / `{ run: ["pytest"] }` resolve project binaries reliably.
				const escaped = binPathPrefix.replace(/'/g, "'\\''");
				envRec.input.command = `export PATH='${escaped}':"$PATH"\n${envRec.input.command}`;
			}
			const wrappedArgv = sandboxWrap?.(command, cwd);
			const spawnBin = wrappedArgv && wrappedArgv.length > 0 ? wrappedArgv[0]! : "bash";
			const spawnArgs = wrappedArgv && wrappedArgv.length > 0 ? wrappedArgv.slice(1) : ["-lc", envRec.input.command];
			const inheritedPath = process.env.PATH ?? "";
			const effectivePath = binPathPrefix
				? inheritedPath
					? `${binPathPrefix}:${inheritedPath}`
					: binPathPrefix
				: undefined;
			const child = spawn(spawnBin, spawnArgs, {
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: sanitizedSubprocessEnv(process.env, {
					GIT_EDITOR: "true",
					GIT_SEQUENCE_EDITOR: "true",
					GIT_TERMINAL_PROMPT: "0",
					CI: process.env.CI ?? "1",
					...(effectivePath ? { PATH: effectivePath } : {}),
					...(rewroteWorktree ? { pnpm_config_verify_deps_before_run: "false" } : {}),
				}),
			});
			if (child.pid !== undefined) {
				try {
					setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
				} catch {
					// Best-effort CPU priority lowering (ignore EPERM/ESRCH).
				}
			}
			run.activePid = child.pid;

			const appendChunk = (chunk: Buffer | string, isStderr = false): void => {
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				const redacted = redactCommandSecrets(text);
				run.tracked.lastOutputAt = Date.now();
				appendTrackedRunChunk(run.tracked, redacted, isStderr);
				outputBuffer += redacted;
				if (outputBuffer.length > MAX_SUMMARY_BUFFER_CHARS) {
					outputBuffer = outputBuffer.slice(-MAX_SUMMARY_BUFFER_CHARS);
				}
				if (isStderr) {
					stderrBuffer += redacted;
					if (stderrBuffer.length > MAX_SUMMARY_BUFFER_CHARS) {
						stderrBuffer = stderrBuffer.slice(-MAX_SUMMARY_BUFFER_CHARS);
					}
				}
				if (logFd !== undefined && !logTruncated) {
					const buf = Buffer.from(redacted, "utf8");
					if (logBytes + buf.length <= MAX_CHECK_LOG_BYTES) {
						try {
							writeSync(logFd, buf);
							logBytes += buf.length;
						} catch {
							logTruncated = true;
							run.tracked.logTruncated = true;
						}
					} else {
						const remain = MAX_CHECK_LOG_BYTES - logBytes;
						if (remain > 0) {
							try {
								writeSync(logFd, buf.subarray(0, remain));
								writeSync(logFd, Buffer.from("\n... [log truncated at 1 MiB]\n", "utf8"));
							} catch {
								// Ignore.
							}
						}
						logTruncated = true;
						run.tracked.logTruncated = true;
					}
				}
			};

			child.stdout?.on("data", (chunk) => appendChunk(chunk, false));
			child.stderr?.on("data", (chunk) => appendChunk(chunk, true));

			const destroyChildStreams = (): void => {
				for (const stream of [child.stdout, child.stderr]) {
					if (!stream || stream.destroyed) continue;
					try {
						stream.destroy();
					} catch {
						// Ignore stream cleanup failure.
					}
				}
			};

			const clearTimers = (): void => {
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				if (closeFallbackTimer) {
					clearTimeout(closeFallbackTimer);
					closeFallbackTimer = undefined;
				}
			};

			const finalize = (code: number | null, spawnErr?: Error): void => {
				if (settled) return;
				settled = true;
				clearTimers();
				run.controller.signal.removeEventListener("abort", onAbort);
				if (run.activePid === child.pid) run.activePid = undefined;
				if (spawnErr) {
					appendChunk(`\n[spawn error] ${spawnErr.message}\n`);
				}
				closeLog();
				const durationMs = Math.max(0, Date.now() - startedAt);
				const ok = !timedOut && !spawnErr && !run.controller.signal.aborted && code === 0;
				const summary = extractBgCheckSummary(`${command}\n${outputBuffer}`, code);
				const stderrTail = !ok ? extractStderrTail(stderrBuffer, outputBuffer, timedOut) : undefined;
				resolveResult({
					command: redactCommandSecrets(command),
					ok,
					exitCode: code,
					durationMs,
					...(stepIndex !== undefined ? { stepIndex } : {}),
					...(totalSteps !== undefined ? { totalSteps } : {}),
					...(summary.length > 0 ? { summary } : {}),
					...(!ok ? { errorSnippet: extractErrorSnippet(stderrBuffer, outputBuffer, code, timedOut) } : {}),
					...(stderrTail ? { stderrTail } : {}),
					...(existsSync(logAbsPath) ? { logPath: logRelPath } : {}),
				});
			};

			// `close` waits for stdio EOF, which an escaped descendant can hold forever. Give it a short grace period
			// after timeout/cancel/exit, then destroy the pipes and settle deterministically.
			const scheduleCloseFallback = (getCode: () => number | null): void => {
				if (settled || closeFallbackTimer) return;
				closeFallbackTimer = setTimeout(() => {
					closeFallbackTimer = undefined;
					if (settled) return;
					destroyChildStreams();
					finalize(getCode());
				}, STDIO_CLOSE_GRACE_MS);
				closeFallbackTimer.unref();
			};

			const onAbort = (): void => {
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				killProcessGroup(child.pid);
				scheduleCloseFallback(() => null);
			};

			timer = setTimeout(() => {
				if (settled) return;
				timedOut = true;
				run.tracked.timedOut = true;
				killProcessGroup(child.pid);
				scheduleCloseFallback(() => null);
			}, timeoutMs);
			timer.unref();

			if (run.controller.signal.aborted) {
				onAbort();
			} else {
				run.controller.signal.addEventListener("abort", onAbort, { once: true });
			}

			child.on("error", (err) => finalize(null, err));
			child.on("exit", (code) => {
				exitCode = code;
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				scheduleCloseFallback(() => exitCode);
			});
			child.on("close", (code) => finalize(code));
		});
	}
}

export interface RunIntegrationCandidateOptions {
	paths: OrdonPaths;
	taskId: string;
	version: number;
	owner: string;
	worktreePath: string;
	targetDir: string;
	baseBranch?: string;
	checks: readonly string[];
	runner: AcceptanceRunner;
	timeoutMs?: number;
	sandboxWrap?: (command: string, cwd: string) => string[] | undefined;
}

export interface RunIntegrationCandidateResult {
	aborted: boolean;
	status: "passed" | "conflict" | "failed";
	baseSha?: string;
	results: AcceptanceCheckResult[];
	firstFailure?: AcceptanceCheckResult;
	conflictFiles?: string[];
	errorMessage?: string;
}

function extractConflictFilesFromGitError(cwd: string, err: unknown): string[] {
	const unmerged = runGitText(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]);
	const unmergedFiles = [...new Set(splitGitNulPaths(unmerged))];
	// The NUL-delimited unmerged index is authoritative and preserves quoted/escaped/newline paths
	// verbatim; only fall back to parsing human-readable git error text when no unmerged entries exist.
	if (unmergedFiles.length > 0) return unmergedFiles.sort();
	const files = new Set<string>();
	const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
	const combined = [
		typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "",
		typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : "",
		e.message ?? "",
	].join("\n");
	for (const line of combined.split(/\r?\n/)) {
		const mPatch = /error:\s+patch failed:\s+([^:\n]+?)(?::\d+|$)/i.exec(line);
		if (mPatch?.[1]) {
			const norm = normalizeScopePath(mPatch[1]);
			if (norm) files.add(norm);
			continue;
		}
		const mExists = /error:\s+([^:\n]+?):\s+(?:already exists|patch does not apply|does not exist)/i.exec(line);
		if (mExists?.[1]) {
			const norm = normalizeScopePath(mExists[1]);
			if (norm) files.add(norm);
			continue;
		}
		const mConflict = /CONFLICT \([^)]*\):.*?\bin\s+([^\s]+)\s*$/i.exec(line);
		if (mConflict?.[1]) {
			const norm = normalizeScopePath(mConflict[1]);
			if (norm) files.add(norm);
		}
	}
	return [...files].sort();
}

const OVERLAY_PATH_CONFLICT_CODES = new Set(["EEXIST", "ENOTDIR", "EISDIR"]);

/**
 * Whether writing to `dst` would require replacing an existing non-directory (file or symlink)
 * ancestor inside `root` with a directory (a file↔directory path conflict).
 */
function overlayPathHasNonDirectoryAncestor(root: string, dst: string): boolean {
	let current = dirname(dst);
	while (current !== root && isPathWithinRoot(root, current)) {
		try {
			if (!lstatSync(current).isDirectory()) return true;
		} catch {
			// Missing intermediate ancestor: keep checking higher segments.
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return false;
}

function isOverlayPathConflictError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && OVERLAY_PATH_CONFLICT_CODES.has(code);
}

/**
 * Create an ephemeral detached worktree at the latest target base HEAD, trial-merge the frozen
 * task worktree's committed + uncommitted + untracked changes without mutating either the main
 * repository or the worker's worktree, execute `checks` on the integrated candidate, and always
 * remove the temporary worktree in `finally`.
 */
export async function runIntegrationCandidateChecks(
	options: RunIntegrationCandidateOptions,
): Promise<RunIntegrationCandidateResult> {
	const resolvedBranch =
		options.baseBranch?.trim() || runGitText(options.targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const currentBaseSha = runGitText(options.targetDir, ["rev-parse", "--verify", baseRef])?.trim();
	const wtHead = existsSync(options.worktreePath)
		? runGitText(options.worktreePath, ["rev-parse", "HEAD"])?.trim()
		: undefined;
	if (!currentBaseSha || !wtHead) {
		return {
			aborted: false,
			status: "failed",
			results: [],
			errorMessage: "unable to resolve git HEAD for integration candidate",
		};
	}
	const mergeBase = runGitText(options.targetDir, ["merge-base", wtHead, currentBaseSha])?.trim();
	const tmpRoot = options.paths.tmp;
	mkdirSync(tmpRoot, { recursive: true });
	const containerDir = join(
		tmpRoot,
		`ordon-integration-${safeFileSegment(options.taskId)}-${randomBytes(4).toString("hex")}`,
	);
	// Mark the outer container directory (not the git checkout itself) so stale crash leftovers under `.pi/ordon/tmp/`
	// are reclaimed cleanly without adding an untracked `.ordon-tmp-owner.json` inside the checked-out repository.
	markManagedTempDir(containerDir);
	const tmpDir = join(containerDir, "wt");

	const gitEnv = safeHostGitEnv(process.env, {
		GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "ordon",
		GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "ordon@local",
		GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "ordon",
		GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "ordon@local",
		GIT_TERMINAL_PROMPT: "0",
	});

	try {
		execFileSync("git", ["worktree", "add", "--detach", tmpDir, currentBaseSha], {
			cwd: options.targetDir,
			timeout: GIT_EXEC_TIMEOUT_MS * 3,
			stdio: ["ignore", "pipe", "pipe"],
			env: gitEnv,
		});
	} catch (err) {
		try {
			if (existsSync(containerDir)) rmSync(containerDir, { recursive: true, force: true });
		} catch {
			// Best effort.
		}
		return {
			aborted: false,
			status: "failed",
			baseSha: currentBaseSha,
			results: [],
			errorMessage: clipText(redactCommandSecrets(`failed to create integration worktree: ${(err as Error).message}`), ERROR_SNIPPET_MAX_CHARS),
		};
	}

	try {
		try {
			projectWorktreeNodeModules(options.targetDir, tmpDir);
		} catch {
			// Non-fatal: repositories without node_modules still run integration checks normally.
		}

		// Step 1: Trial-merge committed changes on the worker branch (if any).
		if (!mergeBase || wtHead !== mergeBase) {
			try {
				execFileSync("git", ["merge", "--no-commit", "--no-ff", wtHead], {
					cwd: tmpDir,
					timeout: GIT_EXEC_TIMEOUT_MS * 3,
					stdio: ["ignore", "pipe", "pipe"],
					env: gitEnv,
				});
			} catch (err) {
				const conflictFiles = extractConflictFilesFromGitError(tmpDir, err);
				return {
					aborted: false,
					status: "conflict",
					baseSha: currentBaseSha,
					results: [],
					...(conflictFiles.length > 0 ? { conflictFiles } : {}),
				};
			}
		}

		// Step 2: Apply uncommitted tracked changes (staged + unstaged) from the frozen worker worktree via 3-way apply.
		// Fail closed whenever `git diff` fails, times out, or exceeds the buffer cap (never run tests on a partial tree).
		const uncommittedPatch = runGitBuffer(options.worktreePath, ["diff", "--binary", wtHead, "--", ...PROJECT_PATHS]);
		if (uncommittedPatch === undefined) {
			return {
				aborted: false,
				status: "failed",
				baseSha: currentBaseSha,
				results: [],
				errorMessage:
					"failed to capture uncommitted worktree diff (git diff error, timeout, or exceeded 16 MiB buffer); refusing to run integration checks on an incomplete tree",
			};
		}
		if (uncommittedPatch.length > 0) {
			try {
				execFileSync("git", ["apply", "--3way", "--whitespace=nowarn"], {
					cwd: tmpDir,
					input: uncommittedPatch,
					timeout: GIT_EXEC_TIMEOUT_MS * 3,
					stdio: ["pipe", "pipe", "pipe"],
					env: gitEnv,
				});
			} catch (err) {
				const conflictFiles = extractConflictFilesFromGitError(tmpDir, err);
				return {
					aborted: false,
					status: "conflict",
					baseSha: currentBaseSha,
					results: [],
					...(conflictFiles.length > 0 ? { conflictFiles } : {}),
				};
			}
		}

		// Step 3: Overlay untracked non-state files from the frozen worker worktree (fail closed on git ls-files failure).
		const untrackedRaw = runGitText(options.worktreePath, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			"--",
			...PROJECT_PATHS,
		]);
		if (untrackedRaw === undefined) {
			return {
				aborted: false,
				status: "failed",
				baseSha: currentBaseSha,
				results: [],
				errorMessage:
					"failed to enumerate untracked files in worktree (git ls-files error or timeout); refusing to run integration checks on an incomplete tree",
			};
		}
		if (untrackedRaw) {
			const srcRoot = resolve(options.worktreePath);
			const dstRoot = resolve(tmpDir);
			const conflicts: string[] = [];
			for (const rel of splitGitNulPaths(untrackedRaw)) {
				const src = resolve(srcRoot, rel);
				const dst = resolve(dstRoot, rel);
				if (!isPathWithinRoot(srcRoot, src) || !isPathWithinRoot(dstRoot, dst)) continue;
				try {
					const st = lstatSync(src);
					if (st.isSymbolicLink()) {
						const linkTarget = readlinkSync(src);
						let dstStat: ReturnType<typeof lstatSync> | undefined;
						try {
							dstStat = lstatSync(dst);
						} catch {
							dstStat = undefined;
						}
						if (dstStat) {
							if (!dstStat.isSymbolicLink() || readlinkSync(dst) !== linkTarget) {
								conflicts.push(rel);
							}
						} else if (overlayPathHasNonDirectoryAncestor(dstRoot, dst)) {
							conflicts.push(rel);
						} else {
							mkdirSync(dirname(dst), { recursive: true });
							symlinkSync(linkTarget, dst);
						}
						continue;
					}
					if (!st.isFile()) continue;
					let dstStat: ReturnType<typeof lstatSync> | undefined;
					try {
						dstStat = lstatSync(dst);
					} catch {
						dstStat = undefined;
					}
					if (dstStat) {
						if (!dstStat.isFile() || !readFileSync(dst).equals(readFileSync(src))) {
							conflicts.push(rel);
							continue;
						}
					} else if (overlayPathHasNonDirectoryAncestor(dstRoot, dst)) {
						conflicts.push(rel);
					} else {
						mkdirSync(dirname(dst), { recursive: true });
						copyFileSync(src, dst);
					}
				} catch (err) {
					if (isOverlayPathConflictError(err)) conflicts.push(rel);
					// Ignore unreadable ephemeral files.
				}
			}
			if (conflicts.length > 0) {
				return {
					aborted: false,
					status: "conflict",
					baseSha: currentBaseSha,
					results: [],
					conflictFiles: conflicts.sort(),
				};
			}
		}

		if (options.checks.length === 0) {
			return {
				aborted: false,
				status: "passed",
				baseSha: currentBaseSha,
				results: [],
			};
		}

		// Step 4: Execute acceptance checks inside the integrated candidate worktree (never reusing old-base passes).
		const run = await options.runner.runChecks({
			paths: options.paths,
			taskId: options.taskId,
			version: options.version,
			owner: options.owner,
			cwd: tmpDir,
			checks: options.checks,
			logTag: "integration",
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
			...(options.sandboxWrap ? { sandboxWrap: options.sandboxWrap } : {}),
		});
		if (run.aborted) {
			return {
				aborted: true,
				status: "failed",
				baseSha: currentBaseSha,
				results: run.results,
			};
		}
		if (!run.ok) {
			return {
				aborted: false,
				status: "failed",
				baseSha: currentBaseSha,
				results: run.results,
				...(run.firstFailure ? { firstFailure: run.firstFailure } : {}),
			};
		}
		return {
			aborted: false,
			status: "passed",
			baseSha: currentBaseSha,
			results: run.results,
		};
	} finally {
		// Record our own ephemeral worktree's git admin dir BEFORE removing `tmpDir` so fallback cleanup
		// removes ONLY this ephemeral admin entry (never calling unscoped `git worktree prune`, which could
		// delete the user's own offline external worktrees).
		let ownGitAdminDir: string | undefined;
		try {
			const dotGit = join(tmpDir, ".git");
			if (existsSync(dotGit) && lstatSync(dotGit).isFile()) {
				const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
				if (m?.[1]) {
					const resolvedAdmin = resolve(tmpDir, m[1]);
					if (/[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.test(resolvedAdmin)) {
						ownGitAdminDir = resolvedAdmin;
					}
				}
			}
		} catch {
			// Best effort.
		}
		try {
			execFileSync("git", ["worktree", "remove", "--force", tmpDir], {
				cwd: options.targetDir,
				timeout: GIT_EXEC_TIMEOUT_MS * 2,
				stdio: ["ignore", "ignore", "ignore"],
				env: gitEnv,
			});
		} catch {
			try {
				rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// Best effort.
			}
			if (ownGitAdminDir && existsSync(ownGitAdminDir)) {
				try {
					rmSync(ownGitAdminDir, { recursive: true, force: true });
				} catch {
					// Best effort.
				}
			}
		}
		try {
			if (existsSync(containerDir)) rmSync(containerDir, { recursive: true, force: true });
		} catch {
			// Best effort.
		}
	}
}

export interface TaskDeliveryWorktree {
	/** Directory actually holding the delivered content (isolated worktree, department manager worktree, or cwd). */
	root: string;
	/** Backing worktree record when one exists (isolated worktree or the manager's department main-branch worktree). */
	record?: WorktreeRecord;
	/** True only for an isolated worktree (the branch settled with `merge: true`). */
	isolated: boolean;
	/** Repository/base directory used for base-branch drift checks. */
	targetDir: string;
	baseBranch?: string;
}

/**
 * Resolve the directory where a task or workflow's delivered content really lives. Department managers have no
 * isolated per-task worktree; their delivery is the department main-branch worktree, so checks, verification
 * fingerprints, and drift comparisons use that worktree instead of the root cwd.
 */
export function resolveTaskDeliveryWorktree(
	host: RuntimeHost,
	taskId: string,
	member?: string,
): TaskDeliveryWorktree {
	const wt = host.worktreeOf(taskId);
	if (wt && !isDepartmentWorktree(wt)) {
		const deptName = host.resolveWorktreeDepartment(wt);
		const deptWt = deptName ? host.departmentWorktreeOf(deptName) : undefined;
		const targetDir = deptWt && existsSync(deptWt.path) ? deptWt.path : host.cwd;
		const root = existsSync(wt.path) ? wt.path : targetDir;
		return {
			root,
			record: wt,
			isolated: true,
			targetDir,
			...(wt.base ? { baseBranch: wt.base } : {}),
		};
	}
	const target = member ?? host.assignedTasks.get(taskId)?.target;
	const home = target ? host.homeWorktreeOf(target) : undefined;
	if (home && existsSync(home.path)) {
		return {
			root: home.path,
			record: home,
			isolated: false,
			targetDir: host.cwd,
			...(home.base ? { baseBranch: home.base } : {}),
		};
	}
	return { root: host.cwd, isolated: false, targetDir: host.cwd };
}

/** Record a trustworthy verification command observed from a member's bash execution onto the worktree verification cache. */
export function observeMemberVerificationForHost(
	host: RuntimeHost,
	member: string,
	active: Member,
	event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
): void {
	if (host.closing || host.stopped) return;
	if (!isTrustworthyVerificationCommand(event.command)) return;
	const trackedTaskId = host.tracker.get(member)?.taskId;
	let rec = trackedTaskId ? host.assignedTasks.get(trackedTaskId) : undefined;
	if (!rec || rec.target !== member) {
		const activeOwn = host.assignedTasksOf(member).filter(
			(r) => !r.waitingDependency && (r.state === "active" || r.state === "queued"),
		);
		if (activeOwn.length === 1) rec = activeOwn[0];
	}
	if (!rec) return;
	const worktreeTaskId = rec.workflowId ?? rec.reviewOf ?? rec.taskId;
	const ledgerTaskId = rec.reviewOf ?? rec.taskId;
	const source: VerificationSource =
		rec.reviewOf || active.role === "reviewer" ? "reviewer" : "worker";
	const targetRec = rec.reviewOf ? host.assignedTasks.get(rec.reviewOf) : rec;
	const baseRoot = resolveTaskDeliveryWorktree(host, worktreeTaskId, targetRec?.target ?? active.name).root;
	const canonicalBase = resolve(baseRoot);
	const canonicalCwd = resolve(event.cwd || baseRoot);
	if (!isPathWithinRoot(canonicalBase, canonicalCwd)) {
		return;
	}
	const relCwd = canonicalCwd === canonicalBase ? "." : relative(canonicalBase, canonicalCwd).replace(/\\/g, "/");
	const fingerprint = computeWorktreeContentFingerprint(canonicalBase);
	if (!fingerprint) return;
	const contentDigest = computeWorktreeContentDigest(canonicalBase);
	const exitCode = event.ok ? 0 : 1;
	const summary = extractBgCheckSummary(`${event.command}\n${event.outputTail ?? ""}`, exitCode);
	recordTaskVerification(host.paths, ledgerTaskId, {
		command: event.command,
		relCwd,
		fingerprint,
		...(contentDigest ? { contentDigest } : {}),
		ok: event.ok,
		exitCode,
		durationMs: event.durationMs,
		source,
		actor: member,
		...(summary.length > 0 ? { summary } : {}),
		at: Date.now(),
	});
}

/**
 * Non-blocking host handler for live `verification_observed` events: resolves target worktree synchronously,
 * then computes git fingerprint + content digest asynchronously so foreground Boss TUI never blocks on `execFileSync("git")`.
 */
export async function observeMemberVerificationAsyncForHost(
	host: RuntimeHost,
	member: string,
	active: Member,
	event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
): Promise<void> {
	if (host.closing || host.stopped) return;
	if (!isTrustworthyVerificationCommand(event.command)) return;
	const trackedTaskId = host.tracker.get(member)?.taskId;
	let rec = trackedTaskId ? host.assignedTasks.get(trackedTaskId) : undefined;
	if (!rec || rec.target !== member) {
		const activeOwn = host.assignedTasksOf(member).filter(
			(r) => !r.waitingDependency && (r.state === "active" || r.state === "queued"),
		);
		if (activeOwn.length === 1) rec = activeOwn[0];
	}
	if (!rec) return;
	const worktreeTaskId = rec.workflowId ?? rec.reviewOf ?? rec.taskId;
	const ledgerTaskId = rec.reviewOf ?? rec.taskId;
	const source: VerificationSource =
		rec.reviewOf || active.role === "reviewer" ? "reviewer" : "worker";
	const targetRec = rec.reviewOf ? host.assignedTasks.get(rec.reviewOf) : rec;
	const baseRoot = resolveTaskDeliveryWorktree(host, worktreeTaskId, targetRec?.target ?? active.name).root;
	const canonicalBase = resolve(baseRoot);
	const canonicalCwd = resolve(event.cwd || baseRoot);
	if (!isPathWithinRoot(canonicalBase, canonicalCwd)) {
		return;
	}
	const relCwd = canonicalCwd === canonicalBase ? "." : relative(canonicalBase, canonicalCwd).replace(/\\/g, "/");
	const { fingerprint, contentDigest } = await computeWorktreeVerificationSnapshotsAsync(canonicalBase);
	if (!fingerprint || host.closing || host.stopped) return;
	const exitCode = event.ok ? 0 : 1;
	const summary = extractBgCheckSummary(`${event.command}\n${event.outputTail ?? ""}`, exitCode);
	recordTaskVerification(host.paths, ledgerTaskId, {
		command: event.command,
		relCwd,
		fingerprint,
		...(contentDigest ? { contentDigest } : {}),
		ok: event.ok,
		exitCode,
		durationMs: event.durationMs,
		source,
		actor: member,
		...(summary.length > 0 ? { summary } : {}),
		at: Date.now(),
	});
}
