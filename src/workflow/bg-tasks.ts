/**
 * Managed asynchronous background command runner (`bg_task`) for Boss and sitting Managers.
 *
 * Lets dispatchers kick off long-running builds, typechecks, and test suites without blocking their turn,
 * while tracking exact Git branch/commit drift (including concurrent mid-run worktree merges that taint
 * the checkout), streaming M13-redacted logs to disk, integrating with `wait()`, and cleaning up entire
 * detached process groups on cancel, timeout, pause, member fire, or runtime shutdown.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import {
	containsWorktreeNodeModulesSymlinkCommand,
	isPureSleepCommand,
	WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
} from "../rack/worktree-guard.js";
import { containsGitPushCommand } from "./git-push-guard.ts";
import { formatDuration } from "./metrics.js";
import { clipText, redactCommandSecrets } from "./report.js";

/** Maximum concurrent running `bg_task`s allowed per owner (`boss` or one sitting manager). */
export const BG_TASK_MAX_CONCURRENT_PER_OWNER = 2;
/** Default command timeout in seconds (10 minutes). */
export const BG_TASK_DEFAULT_TIMEOUT_SEC = 600;
/** Minimum configurable timeout in seconds. */
export const BG_TASK_MIN_TIMEOUT_SEC = 10;
/** Maximum configurable timeout in seconds (30 minutes). */
export const BG_TASK_MAX_TIMEOUT_SEC = 1800;
/** Max completed/cancelled records retained in memory per manager for `list`/`status` lookups. */
export const BG_TASK_MAX_RETAINED_COMPLETED = 20;
/** Max persisted bytes per background task log file (2 MiB). */
export const BG_TASK_MAX_LOG_BYTES = 2 * 1024 * 1024;
/** Default and maximum tail lines returned by `bg_task({ action: "status" })`. */
export const BG_TASK_DEFAULT_TAIL_LINES = 40;
export const BG_TASK_MAX_TAIL_LINES = 200;
/** Tail excerpt included inline on failed/timed-out completion receipts. */
export const BG_TASK_FAILURE_TAIL_LINES = 25;
export const BG_TASK_FAILURE_TAIL_MAX_CHARS = 1800;

const ROLLING_MEMORY_LINES = 400;
const ROLLING_SUMMARY_MAX_CHARS = 64 * 1024;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const STATE_PATHSPECS = [
	":(exclude).pi/steward",
	":(exclude).pi/steward/**",
	":(exclude).pi/steward-locks",
	":(exclude).pi/steward-locks/**",
	":(exclude).steward",
	":(exclude).steward/**",
];

export type BgTaskStatus = "running" | "passed" | "failed" | "cancelled" | "timed_out";

export interface BgGitSnapshot {
	isGit: boolean;
	branch?: string;
	commit?: string;
	fullCommit?: string;
	dirty?: boolean;
}

export interface BgTaskSummaryEntry {
	name: string;
	status: string;
}

export interface BgTaskView {
	id: string;
	owner: string;
	ownerDepartment?: string;
	ownerGeneration?: number;
	command: string;
	label?: string;
	dir: string;
	dirLabel: string;
	taskId?: string;
	status: BgTaskStatus;
	startedAt: number;
	/** Epoch ms of the latest stdout/stderr output chunk (initialized to `startedAt`). */
	lastOutputAt: number;
	finishedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	startBranch?: string;
	startCommit?: string;
	startFullCommit?: string;
	startDirty?: boolean;
	/** SHA-256 worktree content fingerprint captured when the bg task started (guards verification ledger writes against mid-run drift). */
	startFingerprint?: string;
	endBranch?: string;
	endCommit?: string;
	endFullCommit?: string;
	endDirty?: boolean;
	aheadCommits?: number;
	diverged?: boolean;
	taintedByMerge: boolean;
	taintReasons: string[];
	logFile: string;
	logTruncated: boolean;
	sandboxed?: boolean;
}

export interface BgTaskStartInput {
	owner: string;
	ownerDepartment?: string;
	ownerGeneration?: number;
	command: string;
	label?: string;
	dir: string;
	dirLabel: string;
	taskId?: string;
	timeoutSeconds?: number;
	/** Optional sandboxed command argv (e.g. from `shellGate()` during empty-team bootstrap or read-only manager mode). */
	sandboxArgv?: string[];
	/** Worktree content fingerprint captured at start (computed by runtime.ts; rejecting verification writes after mid-run drift). */
	startFingerprint?: string;
}

export interface BgTaskActionResult {
	ok: boolean;
	text: string;
	task?: BgTaskView;
	runningIds?: string[];
}

export interface BgTaskCompletionEvent {
	task: BgTaskView;
	receiptText: string;
}

interface InternalBgTask extends BgTaskView {
	canonicalDir: string;
	child?: ChildProcess;
	pid?: number;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	killFallbackTimer?: ReturnType<typeof setTimeout>;
	logFd?: number;
	logBytes: number;
	partialStdout: string;
	partialStderr: string;
	tailLines: string[];
	summaryBuffer: string;
	settled: boolean;
	cancelledReason?: string;
}

function canonicalPath(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return resolve(dir);
	}
}

function isSameOrDescendantPath(candidate: string, parent: string): boolean {
	if (candidate === parent) return true;
	const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
	return candidate.startsWith(prefix);
}

/**
 * Exclusively create the log file for a bg_task id so independent BgTaskManager instances (or processes) sharing the
 * same team logs directory never open the same path with truncation. The first claimant keeps `<id>.log`; later
 * claimants get deterministic suffixed names, while the visible task id stays unchanged.
 */
function allocateBgTaskLogFile(dir: string, id: string): { logFile: string; logFd?: number } {
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return { logFile: join(dir, `${id}.log`) };
	}
	for (let attempt = 0; attempt < 1_000; attempt += 1) {
		const logFile = join(dir, attempt === 0 ? `${id}.log` : `${id}-${attempt + 1}.log`);
		try {
			return { logFile, logFd: openSync(logFile, "wx") };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			return { logFile };
		}
	}
	return { logFile: join(dir, `${id}-${process.pid}-${Date.now()}.log`) };
}

function stripAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, "");
}

function gitQuick(dir: string, args: string[]): { ok: boolean; stdout: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 2_000,
			maxBuffer: 256 * 1024,
			env: {
				...process.env,
				GIT_EDITOR: "true",
				GIT_SEQUENCE_EDITOR: "true",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
		return { ok: true, stdout: stdout.replace(/\r?\n$/, "") };
	} catch {
		return { ok: false, stdout: "" };
	}
}

/** Capture a bounded, non-throwing Git branch/commit/dirty snapshot of `dir` (returns `{ isGit: false }` outside git). */
export function captureBgGitSnapshot(dir: string): BgGitSnapshot {
	if (!dir || !existsSync(dir)) return { isGit: false };
	const full = gitQuick(dir, ["rev-parse", "HEAD"]);
	if (!full.ok || !full.stdout.trim()) return { isGit: false };
	const fullCommit = full.stdout.trim();
	const shortRes = gitQuick(dir, ["rev-parse", "--short=8", "HEAD"]);
	const commit = shortRes.ok && shortRes.stdout.trim() ? shortRes.stdout.trim() : fullCommit.slice(0, 8);
	const branchRes = gitQuick(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : "HEAD";
	const statusRes = gitQuick(dir, ["status", "--porcelain", "--", ".", ...STATE_PATHSPECS]);
	const dirty = statusRes.ok ? statusRes.stdout.trim().length > 0 : false;
	return { isGit: true, branch, commit, fullCommit, dirty };
}

/** Compare two commits in `dir` to report clean forward commit count vs diverged/rewritten history. */
export function compareBgGitCommits(
	dir: string,
	fromFullCommit: string | undefined,
	toFullCommit: string | undefined,
): { ahead?: number; diverged: boolean } {
	if (!fromFullCommit || !toFullCommit) return { diverged: false };
	if (fromFullCommit === toFullCommit) return { ahead: 0, diverged: false };
	const counts = gitQuick(dir, ["rev-list", "--left-right", "--count", `${fromFullCommit}...${toFullCommit}`]);
	if (!counts.ok || !counts.stdout.trim()) return { diverged: true };
	const parts = counts.stdout.trim().split(/\s+/);
	const behind = Number.parseInt(parts[0] ?? "", 10);
	const ahead = Number.parseInt(parts[1] ?? "", 10);
	if (!Number.isFinite(behind) || !Number.isFinite(ahead)) return { diverged: true };
	if (behind === 0 && ahead > 0) return { ahead, diverged: false };
	return { ...(ahead > 0 ? { ahead } : {}), diverged: true };
}

/** Validate a command before launching a background task (reuses bash guardrails + blocks `git push`). */
export function validateBgTaskCommand(command: string): { ok: true; command: string } | { ok: false; reason: string } {
	const trimmed = command.trim();
	if (!trimmed) {
		return { ok: false, reason: "Refused: bg_task start requires a non-empty command." };
	}
	if (trimmed.length > 4_000) {
		return { ok: false, reason: "Refused: bg_task command exceeds the 4,000-character limit." };
	}
	if (containsGitPushCommand(trimmed)) {
		return { ok: false, reason: "Refused: bg_task never runs git push automatically." };
	}
	if (isPureSleepCommand(trimmed)) {
		return { ok: false, reason: WORKTREE_PURE_SLEEP_BLOCK_REASON };
	}
	if (containsWorktreeNodeModulesSymlinkCommand(trimmed)) {
		return { ok: false, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON };
	}
	return { ok: true, command: trimmed };
}

/**
 * Generic, best-effort summary extractor for common build/lint/test runners across repositories
 * (TypeScript, Biome, ESLint, Vitest, Jest, Pytest, Cargo, Go test, check:docs, strip-types).
 */
export function extractBgCheckSummary(rawOutput: string, exitCode: number | null | undefined): BgTaskSummaryEntry[] {
	const clean = stripAnsi(rawOutput);
	const entries: BgTaskSummaryEntry[] = [];
	const succeeded = exitCode === 0;

	// 1) TypeScript (`tsc`)
	const tsErrors = clean.match(/\berror TS\d+:/g);
	if (tsErrors && tsErrors.length > 0) {
		entries.push({ name: "TypeScript", status: `FAIL (${tsErrors.length} error${tsErrors.length === 1 ? "" : "s"})` });
	} else if (/(?:^|\n)\$?\s*(?:(?:pnpm|yarn|bun)\s+(?:exec\s+)?|npx\s+|bunx\s+)?tsc\b|pnpm\s+typecheck/m.test(clean)) {
		entries.push({ name: "TypeScript", status: "PASS" });
	}

	// 2) Biome
	const biomeChecked = /Checked\s+(\d+)\s+files?\s+in\s+[^\n]+/i.exec(clean);
	const biomeErrors = /Found\s+(\d+)\s+errors?\b/i.exec(clean);
	if (biomeChecked || biomeErrors) {
		if (biomeErrors && Number(biomeErrors[1]) > 0) {
			entries.push({ name: "Biome", status: `FAIL (${biomeErrors[1]} error${biomeErrors[1] === "1" ? "" : "s"})` });
		} else {
			entries.push({ name: "Biome", status: biomeChecked ? `PASS (${biomeChecked[1]} files)` : "PASS" });
		}
	}

	// 3) ESLint
	const eslintRes = /(\d+)\s+problems?\s+\((\d+)\s+errors?,\s+(\d+)\s+warnings?\)/i.exec(clean);
	if (eslintRes) {
		const errs = Number(eslintRes[2]);
		const warns = Number(eslintRes[3]);
		entries.push({
			name: "ESLint",
			status: errs > 0 ? `FAIL (${errs} errors, ${warns} warnings)` : `WARN (${warns} warnings)`,
		});
	}

	// 4) Vitest
	const vitestTests = /Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed(?:\s*\|\s*(\d+)\s+skipped)?\s*\((\d+)\)/g;
	let lastVitest: RegExpExecArray | null = null;
	for (let m = vitestTests.exec(clean); m !== null; m = vitestTests.exec(clean)) {
		lastVitest = m;
	}
	if (lastVitest) {
		const failed = Number(lastVitest[1] ?? "0");
		const passed = Number(lastVitest[2] ?? "0");
		const skipped = Number(lastVitest[3] ?? "0");
		const total = Number(lastVitest[4] ?? String(passed + failed + skipped));
		const skipPart = skipped > 0 ? ` (${skipped} skipped)` : "";
		entries.push({
			name: "Vitest",
			status: failed > 0 ? `FAIL (${failed} failed, ${passed}/${total} passed${skipPart})` : `${passed}/${total}${skipPart}`,
		});
	} else {
		// 5) Jest
		const jestTests = /^Tests:\s+([^\n]+)$/m.exec(clean);
		if (jestTests?.[1]) {
			entries.push({ name: "Jest", status: jestTests[1].trim() });
		}
	}

	// 6) Pytest
	const pytestLine = /=+\s+((?:\d+\s+(?:failed|passed|skipped|errors?|xfailed|xpassed)(?:,\s*)?)+)\s+in\s+[^\n=]+=+/i.exec(clean);
	if (pytestLine?.[1]) {
		entries.push({ name: "Pytest", status: pytestLine[1].trim() });
	}

	// 7) Cargo test (aggregate across test binaries)
	const cargoMatches = [...clean.matchAll(/test result:\s+(ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;/g)];
	if (cargoMatches.length > 0) {
		let passed = 0;
		let failed = 0;
		for (const m of cargoMatches) {
			passed += Number(m[2] ?? "0");
			failed += Number(m[3] ?? "0");
		}
		entries.push({
			name: "Cargo",
			status: failed > 0 ? `FAIL (${failed} failed, ${passed} passed)` : `${passed}/${passed} passed`,
		});
	}

	// 8) Go test
	const goOk = clean.match(/^ok\s+\S+/gm)?.length ?? 0;
	const goFail = clean.match(/^FAIL\s+\S+/gm)?.length ?? 0;
	if (goOk > 0 || goFail > 0) {
		entries.push({
			name: "Go test",
			status: goFail > 0 ? `FAIL (${goFail} failed, ${goOk} ok)` : `${goOk}/${goOk} packages ok`,
		});
	}

	// 9) Steward `check:docs`
	const docsPass = /check:docs:\s+(\d+)\s+of\s+(\d+)\s+checks?\s+passed/i.exec(clean);
	const docsFail = /check:docs:\s+(\d+)\s+passed,\s+(\d+)\s+failed/i.exec(clean);
	if (docsFail) {
		entries.push({ name: "Docs", status: `FAIL (${docsFail[2]} failed, ${docsFail[1]} passed)` });
	} else if (docsPass) {
		entries.push({ name: "Docs", status: `${docsPass[1]}/${docsPass[2]}` });
	}

	// 10) Strip-types check
	if (/--experimental-strip-types/.test(clean)) {
		const stripFailed = !succeeded && /ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|SyntaxError|TypeError/i.test(clean.slice(clean.lastIndexOf("--experimental-strip-types")));
		entries.push({ name: "Strip types", status: stripFailed ? "FAIL" : "PASS" });
	}

	// A non-zero/cancelled exit with no parsed failure marker means the output is not proof of success
	// (e.g. wrapper crash, OOM-killed tsc, spawn failure): never surface PASS-like rows for it.
	if (!succeeded && !entries.some((e) => e.status.startsWith("FAIL"))) {
		const exitTag = exitCode === null || exitCode === undefined ? "unknown" : String(exitCode);
		return entries.map((e) => ({ name: e.name, status: `UNVERIFIED (exit ${exitTag})` }));
	}

	return entries;
}

function formatSummaryTable(entries: readonly BgTaskSummaryEntry[]): string[] {
	if (entries.length === 0) return [];
	const width = Math.max(12, ...entries.map((e) => e.name.length + 2));
	return entries.map((e) => `${e.name.padEnd(width)}${e.status}`);
}

function formatCommitVerificationLines(
	task: BgTaskView,
	live?: BgGitSnapshot,
): string[] {
	if (!task.startCommit) return [];
	const current = live?.isGit ? live : task.endCommit ? { isGit: true, branch: task.endBranch, commit: task.endCommit, fullCommit: task.endFullCommit, dirty: task.endDirty } : undefined;
	const currentCommit = current?.commit ?? task.endCommit ?? task.startCommit;
	const currentBranch = current?.branch ?? task.endBranch ?? task.startBranch;
	const currentDirty = current?.dirty ?? task.endDirty;
	const liveCmp =
		live?.isGit && task.startFullCommit && live.fullCommit
			? compareBgGitCommits(task.dir, task.startFullCommit, live.fullCommit)
			: { ahead: task.aheadCommits, diverged: task.diverged === true };

	const lines: string[] = [];
	const branchChanged = Boolean(task.startBranch && currentBranch && task.startBranch !== currentBranch);
	const commitChanged = currentCommit !== task.startCommit;
	const wasTainted = task.taintedByMerge;

	if (wasTainted) {
		lines.push(`Started commit: ${task.startCommit}${task.startBranch ? ` (${task.startBranch})` : ""}`);
		lines.push(`Current commit: ${currentCommit}${currentBranch ? ` (${currentBranch})` : ""}`);
		const driftNote =
			liveCmp.diverged || branchChanged
				? "HEAD diverged"
				: (liveCmp.ahead ?? 0) > 0
					? `Current HEAD contains ${liveCmp.ahead} additional commit${liveCmp.ahead === 1 ? "" : "s"}`
					: "working tree mutated";
		const reasons = task.taintReasons.length > 0 ? `: ${task.taintReasons.slice(0, 3).join(", ")}` : "";
		lines.push(`Warning: working tree changed mid-run (${driftNote}${reasons}) — results are tainted; re-run on current HEAD before final sign-off.`);
		return lines;
	}

	if (commitChanged || branchChanged) {
		const dirtyNote = task.startDirty ? " (started on dirty working tree)" : "";
		lines.push(`Verified commit: ${task.startCommit}${dirtyNote}`);
		lines.push(`Current commit: ${currentCommit}${currentBranch && branchChanged ? ` (branch ${currentBranch})` : ""}`);
		if (liveCmp.diverged || branchChanged) {
			lines.push("Validation ran on an earlier commit (HEAD diverged / branch changed since start) — re-run on current HEAD.");
		} else if ((liveCmp.ahead ?? 0) > 0) {
			lines.push(
				`Validation ran on an earlier commit. Current HEAD contains ${liveCmp.ahead} additional commit${liveCmp.ahead === 1 ? "" : "s"}.`,
			);
		} else {
			lines.push("Validation ran on an earlier commit — re-run on current HEAD.");
		}
		return lines;
	}

	if (task.startDirty || currentDirty) {
		lines.push(`Verified commit: ${task.startCommit} (dirty working tree — uncommitted local changes present)`);
		return lines;
	}

	lines.push(`Verified commit: ${task.startCommit} (matches current HEAD)`);
	return lines;
}

function killProcessGroup(pid: number | undefined, child: ChildProcess | undefined): void {
	if (pid && process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			try {
				child?.kill("SIGTERM");
			} catch {
				// Process already exited.
			}
		}
		return;
	}
	try {
		child?.kill("SIGTERM");
	} catch {
		// Process already exited.
	}
}

function forceKillProcessGroup(pid: number | undefined, child: ChildProcess | undefined): void {
	if (pid && process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				child?.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		}
		return;
	}
	try {
		child?.kill("SIGKILL");
	} catch {
		// Process already exited.
	}
}

function toView(task: InternalBgTask): BgTaskView {
	return {
		id: task.id,
		owner: task.owner,
		...(task.ownerDepartment ? { ownerDepartment: task.ownerDepartment } : {}),
		...(task.ownerGeneration !== undefined ? { ownerGeneration: task.ownerGeneration } : {}),
		command: task.command,
		...(task.label ? { label: task.label } : {}),
		dir: task.dir,
		dirLabel: task.dirLabel,
		...(task.taskId ? { taskId: task.taskId } : {}),
		status: task.status,
		startedAt: task.startedAt,
		lastOutputAt: task.lastOutputAt,
		...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
		...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
		...(task.signal !== undefined ? { signal: task.signal } : {}),
		...(task.startBranch ? { startBranch: task.startBranch } : {}),
		...(task.startCommit ? { startCommit: task.startCommit } : {}),
		...(task.startFullCommit ? { startFullCommit: task.startFullCommit } : {}),
		...(task.startDirty !== undefined ? { startDirty: task.startDirty } : {}),
		...(task.startFingerprint ? { startFingerprint: task.startFingerprint } : {}),
		...(task.endBranch ? { endBranch: task.endBranch } : {}),
		...(task.endCommit ? { endCommit: task.endCommit } : {}),
		...(task.endFullCommit ? { endFullCommit: task.endFullCommit } : {}),
		...(task.endDirty !== undefined ? { endDirty: task.endDirty } : {}),
		...(task.aheadCommits !== undefined ? { aheadCommits: task.aheadCommits } : {}),
		...(task.diverged !== undefined ? { diverged: task.diverged } : {}),
		taintedByMerge: task.taintedByMerge,
		taintReasons: [...task.taintReasons],
		logFile: task.logFile,
		logTruncated: task.logTruncated,
		...(task.sandboxed ? { sandboxed: true } : {}),
	};
}

export class BgTaskManager {
	private readonly paths: StewardPaths;
	private readonly onComplete: (event: BgTaskCompletionEvent) => void;
	private readonly tasks = new Map<string, InternalBgTask>();
	private seq = 0;

	constructor(paths: StewardPaths, onComplete: (event: BgTaskCompletionEvent) => void) {
		this.paths = paths;
		this.onComplete = onComplete;
	}

	private logDir(): string {
		return join(this.paths.logs, "bg-tasks");
	}

	private displayPath(absPath: string): string {
		return relative(this.paths.projectRoot, absPath) || absPath;
	}

	private runningFor(owner: string): InternalBgTask[] {
		const list: InternalBgTask[] = [];
		for (const task of this.tasks.values()) {
			if (task.owner === owner && task.status === "running") list.push(task);
		}
		return list;
	}

	runningIdsOf(owner: string): string[] {
		return this.runningFor(owner).map((t) => t.id);
	}

	hasRunning(owner: string): boolean {
		for (const task of this.tasks.values()) {
			if (task.owner === owner && task.status === "running") return true;
		}
		return false;
	}

	/** Compact read-only snapshots of running background tasks for `[Capacity]` rendering. */
	runningSummariesOf(
		owner: string,
	): Array<{ id: string; label?: string; command: string; startedAt: number; lastOutputAt: number; tainted: boolean }> {
		return this.runningFor(owner).map((t) => ({
			id: t.id,
			...(t.label ? { label: t.label } : {}),
			command: t.command,
			startedAt: t.startedAt,
			lastOutputAt: t.lastOutputAt,
			tainted: t.taintedByMerge,
		}));
	}

	/** Mark any running `bg_task` executing inside `targetDir` as tainted by a concurrent merge/sync. */
	markDirectoryMutated(targetDir: string, reason: string): number {
		if (!targetDir) return 0;
		const canonicalTarget = canonicalPath(targetDir);
		const safeReason = clipText(redactCommandSecrets(reason).replace(/\s+/g, " ").trim(), 80, "…");
		let tainted = 0;
		for (const task of this.tasks.values()) {
			if (task.status !== "running") continue;
			if (!isSameOrDescendantPath(task.canonicalDir, canonicalTarget)) continue;
			task.taintedByMerge = true;
			if (safeReason && !task.taintReasons.includes(safeReason)) {
				task.taintReasons.push(safeReason);
			}
			tainted += 1;
		}
		return tainted;
	}

	/** Start a new detached background task and return immediately with ID + Git baseline metadata. */
	start(input: BgTaskStartInput): BgTaskActionResult {
		const validated = validateBgTaskCommand(input.command);
		if (!validated.ok) return { ok: false, text: validated.reason };

		const active = this.runningFor(input.owner);
		if (active.length >= BG_TASK_MAX_CONCURRENT_PER_OWNER) {
			const runningList = active.map((t) => `${t.id} (${clipText(t.label ?? t.command, 40, "…")})`).join(", ");
			return {
				ok: false,
				text: `Refused: concurrency limit reached (${BG_TASK_MAX_CONCURRENT_PER_OWNER} running bg_task(s): ${runningList}). Wait for one to finish or cancel it with bg_task({ action: "cancel", id }) before starting another.`,
				runningIds: active.map((t) => t.id),
			};
		}

		if (!existsSync(input.dir)) {
			return { ok: false, text: `Refused: working directory does not exist: ${input.dir}` };
		}

		const rawTimeout = input.timeoutSeconds ?? BG_TASK_DEFAULT_TIMEOUT_SEC;
		const timeoutSec = Number.isFinite(rawTimeout)
			? Math.min(BG_TASK_MAX_TIMEOUT_SEC, Math.max(BG_TASK_MIN_TIMEOUT_SEC, Math.floor(rawTimeout)))
			: BG_TASK_DEFAULT_TIMEOUT_SEC;

		this.seq += 1;
		const id = `bg-${this.seq}`;
		const startedAt = Date.now();
		const safeCommand = redactCommandSecrets(validated.command);
		const safeLabel = input.label?.trim() ? clipText(redactCommandSecrets(input.label.trim()).replace(/\s+/g, " "), 48, "…") : undefined;
		const snapshot = captureBgGitSnapshot(input.dir);
		const allocatedLog = allocateBgTaskLogFile(this.logDir(), id);
		const logFile = allocatedLog.logFile;
		let logFd = allocatedLog.logFd;
		if (logFd !== undefined) {
			try {
				const header =
					`# bg_task ${id}\n` +
					`# command: ${safeCommand}\n` +
					`# dir: ${input.dirLabel}\n` +
					(snapshot.isGit ? `# git: ${snapshot.branch ?? "HEAD"} @ ${snapshot.commit ?? "unknown"}${snapshot.dirty ? " (dirty)" : ""}\n` : "") +
					`# started: ${new Date(startedAt).toISOString()}\n\n`;
				writeSync(logFd, header, null, "utf8");
			} catch {
				try {
					closeSync(logFd);
				} catch {
					// Ignore close error.
				}
				logFd = undefined;
			}
		}

		const useSandbox = Boolean(input.sandboxArgv && input.sandboxArgv.length > 0);
		const spawnCmd = useSandbox
			? input.sandboxArgv![0]!
			: process.platform === "win32"
				? (process.env.ComSpec || "cmd.exe")
				: "/bin/sh";
		const spawnArgs = useSandbox
			? input.sandboxArgv!.slice(1)
			: process.platform === "win32"
				? ["/d", "/s", "/c", validated.command]
				: ["-c", validated.command];

		let child: ChildProcess;
		try {
			child = spawn(spawnCmd, spawnArgs, {
				cwd: input.dir,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					GIT_EDITOR: "true",
					GIT_SEQUENCE_EDITOR: "true",
					GIT_TERMINAL_PROMPT: "0",
				},
			});
		} catch (error) {
			if (logFd !== undefined) {
				try {
					closeSync(logFd);
				} catch {
					// Ignore close error.
				}
			}
			return { ok: false, text: `Failed to start bg_task: ${(error as Error).message}` };
		}

		const task: InternalBgTask = {
			id,
			owner: input.owner,
			...(input.ownerDepartment ? { ownerDepartment: input.ownerDepartment } : {}),
			...(input.ownerGeneration !== undefined ? { ownerGeneration: input.ownerGeneration } : {}),
			command: safeCommand,
			...(safeLabel ? { label: safeLabel } : {}),
			dir: input.dir,
			canonicalDir: canonicalPath(input.dir),
			dirLabel: input.dirLabel,
			...(input.taskId ? { taskId: input.taskId } : {}),
			status: "running",
			startedAt,
			lastOutputAt: startedAt,
			...(snapshot.branch ? { startBranch: snapshot.branch } : {}),
			...(snapshot.commit ? { startCommit: snapshot.commit } : {}),
			...(snapshot.fullCommit ? { startFullCommit: snapshot.fullCommit } : {}),
			...(snapshot.dirty !== undefined ? { startDirty: snapshot.dirty } : {}),
			...(input.startFingerprint ? { startFingerprint: input.startFingerprint } : {}),
			taintedByMerge: false,
			taintReasons: [],
			logFile,
			logTruncated: false,
			...(useSandbox ? { sandboxed: true } : {}),
			child,
			pid: child.pid,
			logFd,
			logBytes: 0,
			partialStdout: "",
			partialStderr: "",
			tailLines: [],
			summaryBuffer: "",
			settled: false,
		};

		this.tasks.set(id, task);

		const ingestChunk = (stream: "stdout" | "stderr", chunk: Buffer | string) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (text.length > 0) task.lastOutputAt = Date.now();
			const combined = (stream === "stdout" ? task.partialStdout : task.partialStderr) + text;
			const parts = combined.split(/\r?\n/);
			const remainder = parts.pop() ?? "";
			if (stream === "stdout") task.partialStdout = remainder;
			else task.partialStderr = remainder;
			for (const line of parts) this.recordOutputLine(task, line);
		};

		child.stdout?.on("data", (chunk: Buffer) => ingestChunk("stdout", chunk));
		child.stderr?.on("data", (chunk: Buffer) => ingestChunk("stderr", chunk));

		child.on("error", (err) => {
			this.recordOutputLine(task, `[spawn error] ${err.message}`);
			this.finishTask(task, null, null, "failed");
		});

		child.on("close", (code, signal) => {
			if (task.partialStdout) {
				this.recordOutputLine(task, task.partialStdout);
				task.partialStdout = "";
			}
			if (task.partialStderr) {
				this.recordOutputLine(task, task.partialStderr);
				task.partialStderr = "";
			}
			const nextStatus: BgTaskStatus =
				task.status === "cancelled" || task.status === "timed_out"
					? task.status
					: code === 0
						? "passed"
						: "failed";
			this.finishTask(task, code, signal, nextStatus);
		});

		task.timeoutTimer = setTimeout(() => {
			if (task.settled || task.status !== "running") return;
			task.status = "timed_out";
			this.recordOutputLine(task, `[steward] bg_task timed out after ${timeoutSec}s — terminating process group.`);
			killProcessGroup(task.pid, task.child);
			task.killFallbackTimer = setTimeout(() => {
				if (!task.settled) forceKillProcessGroup(task.pid, task.child);
			}, 2_000);
			task.killFallbackTimer.unref();
		}, timeoutSec * 1_000);
		task.timeoutTimer.unref();

		const startLines = [
			`Background task ${id} started${safeLabel ? ` (${safeLabel})` : ""}`,
			`Command: ${safeCommand}`,
			`Dir: ${input.dirLabel}${useSandbox ? " (read-only sandbox)" : ""}`,
			...(snapshot.isGit
				? [
						`Branch: ${snapshot.branch ?? "HEAD"}`,
						`Commit: ${snapshot.commit ?? "unknown"}${snapshot.dirty ? " (dirty working tree)" : " (clean)"}`,
					]
				: []),
			`Timeout: ${timeoutSec}s`,
			`Log: ${this.displayPath(logFile)}`,
			"(Continue working or call wait() — you will be notified automatically when it finishes.)",
		];

		return {
			ok: true,
			text: startLines.join("\n"),
			task: toView(task),
			runningIds: this.runningIdsOf(input.owner),
		};
	}

	private recordOutputLine(task: InternalBgTask, rawLine: string): void {
		const safeLine = redactCommandSecrets(rawLine);
		task.tailLines.push(safeLine);
		if (task.tailLines.length > ROLLING_MEMORY_LINES) {
			task.tailLines.splice(0, task.tailLines.length - ROLLING_MEMORY_LINES);
		}
		if (task.summaryBuffer.length < ROLLING_SUMMARY_MAX_CHARS) {
			task.summaryBuffer += `${safeLine}\n`;
		} else {
			// Keep the trailing half plus new lines so Vitest/Cargo/check:docs end summaries are always captured.
			task.summaryBuffer = `${task.summaryBuffer.slice(-Math.floor(ROLLING_SUMMARY_MAX_CHARS / 2))}${safeLine}\n`;
		}
		if (task.logFd !== undefined && !task.logTruncated) {
			const payload = `${safeLine}\n`;
			const bytes = Buffer.byteLength(payload, "utf8");
			if (task.logBytes + bytes > BG_TASK_MAX_LOG_BYTES) {
				task.logTruncated = true;
				try {
					writeSync(task.logFd, "\n[steward] log truncated at 2 MiB limit\n", null, "utf8");
				} catch {
					// Best-effort log write.
				}
			} else {
				try {
					writeSync(task.logFd, payload, null, "utf8");
					task.logBytes += bytes;
				} catch {
					// Best-effort log write.
				}
			}
		}
	}

	private finishTask(
		task: InternalBgTask,
		exitCode: number | null,
		signal: NodeJS.Signals | null,
		finalStatus: BgTaskStatus,
	): void {
		if (task.settled) return;
		task.settled = true;
		if (task.timeoutTimer) {
			clearTimeout(task.timeoutTimer);
			task.timeoutTimer = undefined;
		}
		if (task.killFallbackTimer) {
			clearTimeout(task.killFallbackTimer);
			task.killFallbackTimer = undefined;
		}
		const wasAlreadyCancelled = task.status === "cancelled";
		task.status = wasAlreadyCancelled ? "cancelled" : finalStatus;
		task.finishedAt = Date.now();
		task.exitCode = exitCode;
		task.signal = signal;
		task.child = undefined;

		if (task.logFd !== undefined) {
			try {
				writeSync(
					task.logFd,
					`\n# finished: ${new Date(task.finishedAt).toISOString()} status=${task.status} exit=${String(exitCode ?? "")} signal=${String(signal ?? "")}\n`,
					null,
					"utf8",
				);
			} catch {
				// Best-effort footer.
			}
			try {
				closeSync(task.logFd);
			} catch {
				// Ignore close error.
			}
			task.logFd = undefined;
		}

		const endSnap = captureBgGitSnapshot(task.dir);
		if (endSnap.isGit) {
			task.endBranch = endSnap.branch;
			task.endCommit = endSnap.commit;
			task.endFullCommit = endSnap.fullCommit;
			task.endDirty = endSnap.dirty;
			const cmp = compareBgGitCommits(task.dir, task.startFullCommit, endSnap.fullCommit);
			task.aheadCommits = cmp.ahead;
			task.diverged = cmp.diverged;
		}

		this.pruneCompleted();

		// Explicitly cancelled tasks (by user/owner, pause, fire, or shutdown) do not push an unsolicited completion wake.
		if (task.status === "cancelled") return;

		const view = toView(task);
		const receiptText = this.formatCompletionReceipt(task, view);
		this.onComplete({ task: view, receiptText });
	}

	private formatCompletionReceipt(task: InternalBgTask, view: BgTaskView): string {
		const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt));
		const banner =
			task.status === "passed"
				? "[BG TASK COMPLETE]"
				: task.status === "timed_out"
					? "[BG TASK TIMED OUT]"
					: "[BG TASK FAILED]";
		const exitTag =
			task.status === "timed_out"
				? "timed out"
				: task.exitCode !== null && task.exitCode !== undefined
					? `exit ${task.exitCode}`
					: task.signal
						? `signal ${task.signal}`
						: "failed";
		const titlePart = task.label ? `${task.label} (${clipText(task.command, 60, "…")})` : clipText(task.command, 80, "…");
		const lines: string[] = [
			`${banner} ${task.id} · ${titlePart} · ${elapsed} (${exitTag})`,
			`Dir: ${task.dirLabel}${task.endBranch || task.startBranch ? ` (${task.endBranch ?? task.startBranch})` : ""}`,
		];

		const summaryEntries = extractBgCheckSummary(task.summaryBuffer, task.exitCode);
		if (summaryEntries.length > 0) {
			lines.push("");
			lines.push(...formatSummaryTable(summaryEntries));
		}

		const commitLines = formatCommitVerificationLines(view);
		if (commitLines.length > 0) {
			lines.push("");
			lines.push(...commitLines);
		}

		if (task.status !== "passed") {
			const tail = task.tailLines.slice(-BG_TASK_FAILURE_TAIL_LINES).join("\n").trim();
			if (tail) {
				lines.push("");
				lines.push("[tail output]");
				lines.push(clipText(tail, BG_TASK_FAILURE_TAIL_MAX_CHARS, "\n… (truncated; read full log)"));
			}
		}

		lines.push(`Log: ${this.displayPath(task.logFile)}`);
		return lines.join("\n");
	}

	private pruneCompleted(): void {
		const completed: InternalBgTask[] = [];
		for (const task of this.tasks.values()) {
			if (task.status !== "running") completed.push(task);
		}
		if (completed.length <= BG_TASK_MAX_RETAINED_COMPLETED) return;
		completed.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
		const toDrop = completed.length - BG_TASK_MAX_RETAINED_COMPLETED;
		for (let i = 0; i < toDrop; i += 1) {
			this.tasks.delete(completed[i]!.id);
		}
	}

	/** List running and recent background tasks scoped strictly to `owner`, refreshing live HEAD drift. */
	list(owner: string): BgTaskActionResult {
		const mine = [...this.tasks.values()]
			.filter((t) => t.owner === owner)
			.sort((a, b) => {
				if (a.status === "running" && b.status !== "running") return -1;
				if (a.status !== "running" && b.status === "running") return 1;
				return b.startedAt - a.startedAt;
			});
		const runningIds = this.runningIdsOf(owner);
		if (mine.length === 0) {
			return { ok: true, text: "[BG TASKS]\nNo running or recent background tasks.", runningIds };
		}
		const now = Date.now();
		const lines = [`[BG TASKS ${mine.length} · ${runningIds.length} running]`];
		for (const task of mine) {
			const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? now) - task.startedAt));
			const name = task.label ? `${task.label} (${clipText(task.command, 44, "…")})` : clipText(task.command, 56, "…");
			let gitNote = "";
			if (task.startCommit) {
				if (task.status === "running") {
					gitNote = ` · @${task.startCommit}${task.taintedByMerge ? " (tainted)" : ""}`;
				} else {
					const live = captureBgGitSnapshot(task.dir);
					const cmp = live.isGit
						? compareBgGitCommits(task.dir, task.startFullCommit, live.fullCommit)
						: { ahead: task.aheadCommits, diverged: task.diverged === true };
					if (task.taintedByMerge) {
						gitNote = ` · @${task.startCommit} (tainted mid-run)`;
					} else if (live.isGit && live.commit && live.commit !== task.startCommit) {
						const delta = cmp.diverged ? "diverged" : `+${cmp.ahead ?? "?"} commits`;
						gitNote = ` · verified ${task.startCommit} (stale: HEAD ${live.commit}, ${delta})`;
					} else {
						gitNote = ` · verified ${task.startCommit}${task.startDirty ? " (dirty)" : " (current)"}`;
					}
				}
			}
			const exitPart =
				task.status === "running"
					? ""
					: task.exitCode !== null && task.exitCode !== undefined
						? ` exit=${task.exitCode}`
						: "";
			lines.push(`- ${task.id} [${task.status}${exitPart} · ${elapsed}] ${task.dirLabel} · ${name}${gitNote}`);
		}
		return { ok: true, text: lines.join("\n"), runningIds };
	}

	/** Inspect live status, commit drift, summary, and redacted log tail of one background task owned by `owner`. */
	status(owner: string, idRaw: string, tailLinesRaw?: number): BgTaskActionResult {
		const id = idRaw.trim();
		const runningIds = this.runningIdsOf(owner);
		const task = this.tasks.get(id);
		if (!task || task.owner !== owner) {
			return {
				ok: false,
				text: `Background task not found: "${id}" (call bg_task({ action: "list" }) to see your tasks).`,
				runningIds,
			};
		}
		const tailLimit =
			typeof tailLinesRaw === "number" && Number.isFinite(tailLinesRaw)
				? Math.min(BG_TASK_MAX_TAIL_LINES, Math.max(1, Math.floor(tailLinesRaw)))
				: BG_TASK_DEFAULT_TAIL_LINES;
		const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt));
		const view = toView(task);
		const live = captureBgGitSnapshot(task.dir);
		const lines: string[] = [
			`[BG TASK ${task.id}] status=${task.status}${task.exitCode !== undefined && task.exitCode !== null ? ` exit=${task.exitCode}` : ""} · ${elapsed}`,
			`Command: ${task.command}`,
			`Dir: ${task.dirLabel}${task.startBranch ? ` (${task.startBranch})` : ""}`,
		];

		const summaryEntries = extractBgCheckSummary(task.summaryBuffer, task.exitCode);
		if (summaryEntries.length > 0) {
			lines.push("");
			lines.push(...formatSummaryTable(summaryEntries));
		}

		const commitLines = formatCommitVerificationLines(view, live);
		if (commitLines.length > 0) {
			lines.push("");
			lines.push(...commitLines);
		}

		let tail = task.tailLines.slice(-tailLimit).join("\n").trim();
		if (!tail && existsSync(task.logFile)) {
			try {
				const raw = readFileSync(task.logFile, "utf8").split(/\r?\n/);
				tail = redactCommandSecrets(raw.slice(-tailLimit).join("\n")).trim();
			} catch {
				// Best-effort log fallback.
			}
		}
		if (tail) {
			lines.push("");
			lines.push(`[tail ${Math.min(tailLimit, task.tailLines.length || tailLimit)} line(s)]`);
			lines.push(clipText(tail, 4_000, "\n… (truncated; read full log)"));
		}
		lines.push(`Log: ${this.displayPath(task.logFile)}`);
		return { ok: true, text: lines.join("\n"), task: view, runningIds };
	}

	/** Cancel one running background task owned by `owner` and terminate its entire process group. */
	cancel(owner: string, idRaw: string, reason = "cancelled by owner"): BgTaskActionResult {
		const id = idRaw.trim();
		const task = this.tasks.get(id);
		if (!task || task.owner !== owner) {
			return {
				ok: false,
				text: `Background task not found: "${id}".`,
				runningIds: this.runningIdsOf(owner),
			};
		}
		if (task.status !== "running") {
			return {
				ok: false,
				text: `Background task ${id} is already ${task.status} (nothing to cancel).`,
				task: toView(task),
				runningIds: this.runningIdsOf(owner),
			};
		}
		this.terminateTask(task, reason);
		return {
			ok: true,
			text: `Cancelled background task ${id} (${clipText(task.label ?? task.command, 60, "…")}).`,
			task: toView(task),
			runningIds: this.runningIdsOf(owner),
		};
	}

	/** Cancel all running background tasks belonging to `owner` (e.g. when a manager is fired/suspended). */
	cancelOwner(owner: string, reason: string): number {
		let count = 0;
		for (const task of this.tasks.values()) {
			if (task.owner === owner && task.status === "running") {
				this.terminateTask(task, reason);
				count += 1;
			}
		}
		return count;
	}

	/** Cancel all running background tasks across all owners (pause, shutdown, stop). */
	cancelAll(reason: string): number {
		let count = 0;
		for (const task of this.tasks.values()) {
			if (task.status === "running") {
				this.terminateTask(task, reason);
				count += 1;
			}
		}
		return count;
	}

	private terminateTask(task: InternalBgTask, reason: string): void {
		task.status = "cancelled";
		task.cancelledReason = reason;
		if (task.timeoutTimer) {
			clearTimeout(task.timeoutTimer);
			task.timeoutTimer = undefined;
		}
		this.recordOutputLine(task, `[steward] bg_task cancelled (${reason}).`);
		const pid = task.pid;
		const child = task.child;
		killProcessGroup(pid, child);
		task.killFallbackTimer = setTimeout(() => {
			if (!task.settled) forceKillProcessGroup(pid, child);
		}, 2_000);
		task.killFallbackTimer.unref();
	}
}
