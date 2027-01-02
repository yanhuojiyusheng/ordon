/**
 * Managed asynchronous background command runner (`bg_task`) for Boss and sitting Managers.
 *
 * Lets dispatchers kick off long-running builds, typechecks, and test suites without blocking their turn,
 * while tracking exact Git branch/commit drift (including concurrent mid-run worktree merges that taint
 * the checkout), streaming M13-redacted logs to disk, integrating with `wait()`, and cleaning up entire
 * detached process groups on cancel, timeout, pause, member fire, or runtime shutdown.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { safeHostGitEnv, sanitizedSubprocessEnv } from "../project/git-env.ts";
import { withStateLock } from "../project/lock.js";
import type { OrdonPaths } from "../project/paths.js";
import {
	containsWorktreeNodeModulesSymlinkCommand,
	isPureSleepCommand,
	WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
} from "../rack/worktree-guard.js";
import { writeJsonAtomic } from "../team/team.js";
import type { GatePermit, GateQueue, GateQueueSnapshot } from "./gate-queue.js";
import { containsGitPushCommand } from "./git-push-guard.ts";
import { formatDuration } from "./metrics.js";
import { clipText, readRegularFileSync, redactCommandSecrets } from "./report.js";
import { PROJECT_PATHS, verifyLinkedWorktreeGitIntegrity } from "./worktree-git-state.ts";

/** Maximum concurrent active (`queued` + `running`) `bg_task`s allowed per dispatcher (`boss` or sitting manager). */
export const BG_TASK_MAX_CONCURRENT_PER_OWNER = 2;
/** Maximum concurrent active (`queued` + `running`) `bg_task`s allowed per leaf member (`worker` / `reviewer` / `explorer`). */
export const BG_TASK_MAX_CONCURRENT_LEAF = 1;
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
/** Maximum failing test/check titles listed inline on failed/timed-out `bg_task` receipts and `status` output. */
export const BG_TASK_MAX_FAILURE_ITEMS = 10;

const BG_TASK_STDIO_CLOSE_GRACE_MS = 300;
const BG_TASK_MAX_TRACKED_FAILURES = 100;
const BG_TASK_FAILURE_ITEM_MAX_CHARS = 160;
const ROLLING_MEMORY_LINES = 400;
const ROLLING_SUMMARY_MAX_CHARS = 64 * 1024;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const BG_TASKS_STATE_FILE = "bg-tasks.json";
const BG_ID_RE = /^bg-(\d+)$/;
const RUNTIME_STOPPED_REASON = "runtime stopped";

export type BgTaskStatus = "queued" | "running" | "passed" | "failed" | "cancelled" | "timed_out";

/** True when a `bg_task` is still in flight (waiting in the host execution queue or actively running). */
export function isBgTaskActiveStatus(status: BgTaskStatus): boolean {
	return status === "queued" || status === "running";
}

export function bgGateQueueKey(id: string): string {
	return `bg:${id}`;
}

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
	/** Epoch ms when the task was submitted to the host execution queue (set when queued before starting). */
	enqueuedAt?: number;
	/** 1-based FIFO position in the shared host execution queue while `status === "queued"`. */
	queuePosition?: number;
	startedAt: number;
	/** Epoch ms of the latest stdout/stderr output chunk (initialized to `startedAt`). */
	lastOutputAt: number;
	finishedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	cancelledReason?: string;
	interruptedPending?: boolean;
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
	/** Optional shell execution command (e.g. with worktree PATH/pnpm env prefix) when distinct from display/verification `command`. */
	execCommand?: string;
	/** Optional sandboxed command argv (e.g. from `shellGate()` during empty-team bootstrap or read-only manager mode). */
	sandboxArgv?: string[];
	/** Worktree content fingerprint captured at start (computed by runtime.ts; rejecting verification writes after mid-run drift). */
	startFingerprint?: string;
	/** Optional lazy fingerprint callback re-evaluated right when a queued task obtains a GateQueue permit and spawns. */
	computeFingerprint?: () => string | undefined;
	/** Per-owner concurrency cap for this call (default `BG_TASK_MAX_CONCURRENT_PER_OWNER`; leaf roles pass `BG_TASK_MAX_CONCURRENT_LEAF`). */
	maxConcurrent?: number;
}

export interface BgTaskManagerOptions {
	/** Optional shared host GateQueue so `{ run }` gates and `bg_task` share one load-aware FIFO execution queue. */
	gateQueue?: GateQueue;
	/** Optional state-change notification hook invoked when a queued task transitions to running or cancels. */
	onChange?: () => void;
	/** Optional hook invoked once a queued task is actually admitted and spawned (queue -> running), carrying its owner. */
	onAdmit?: (owner: string) => void;
}

export interface BgTaskActionResult {
	ok: boolean;
	text: string;
	code?: "PAUSED" | "EMPTY_TEAM_BOOTSTRAP";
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
	gatePermit?: GatePermit;
	queueAbort?: AbortController;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	killFallbackTimer?: ReturnType<typeof setTimeout>;
	closeFallbackTimer?: ReturnType<typeof setTimeout>;
	observedExitCode?: number | null;
	observedExitSignal?: NodeJS.Signals | null;
	logFd?: number;
	logBytes: number;
	partialStdout: string;
	partialStderr: string;
	tailLines: string[];
	summaryBuffer: string;
	failures: BgFailureCollector;
	settled: boolean;
	cancelledReason?: string;
	outputFileCache?: {
		logFile: string;
		ino: number;
		size: number;
		mtimeMs: number;
		lines: string[];
		truncated: boolean;
	};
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
	if (!verifyLinkedWorktreeGitIntegrity(dir, { requireBackPointer: false }).ok) return { ok: false, stdout: "" };
	try {
		const stdout = execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 2_000,
			maxBuffer: 256 * 1024,
			env: safeHostGitEnv(process.env, {
				GIT_EDITOR: "true",
				GIT_SEQUENCE_EDITOR: "true",
				GIT_TERMINAL_PROMPT: "0",
			}),
		});
		return { ok: true, stdout: stdout.replace(/\r?\n$/, "") };
	} catch {
		return { ok: false, stdout: "" };
	}
}

/** Capture a bounded, non-throwing Git branch/commit/dirty snapshot of `dir` in a single `git status --porcelain=v2` call (returns `{ isGit: false }` outside git or before initial commit). */
export function captureBgGitSnapshot(dir: string): BgGitSnapshot {
	if (!dir || !existsSync(dir)) return { isGit: false };
	const res = gitQuick(dir, ["status", "--porcelain=v2", "--branch", "-uall", "--", ...PROJECT_PATHS]);
	if (!res.ok) {
		const full = gitQuick(dir, ["rev-parse", "HEAD"]);
		if (!full.ok || !full.stdout.trim()) return { isGit: false };
		const fullCommit = full.stdout.trim();
		const branchRes = gitQuick(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : "HEAD";
		return { isGit: true, branch, commit: fullCommit.slice(0, 8), fullCommit };
	}
	let fullCommit = "";
	let branch = "HEAD";
	let dirty = false;
	for (const line of res.stdout.split(/\r?\n/)) {
		if (!line) continue;
		if (line.startsWith("# branch.oid ")) {
			const oid = line.slice("# branch.oid ".length).trim();
			if (oid && oid !== "(initial)") fullCommit = oid;
		} else if (line.startsWith("# branch.head ")) {
			const head = line.slice("# branch.head ".length).trim();
			if (head && head !== "(detached)") branch = head;
		} else if (!line.startsWith("# ")) {
			dirty = true;
		}
	}
	if (!fullCommit) return { isGit: false };
	const commit = fullCommit.slice(0, 8);
	return { isGit: true, branch, commit, fullCommit, dirty };
}

const BG_GIT_SNAPSHOT_CACHE_TTL_MS = 1_500;
const BG_GIT_SNAPSHOT_CACHE_MAX_ENTRIES = 64;
const bgGitSnapshotCache = new Map<string, { at: number; snapshot: BgGitSnapshot }>();

/** Short-TTL cached wrapper for read-only `list()` / `status()` queries so N tasks in the same repo share 1 git call. */
function captureBgGitSnapshotCached(dir: string, now = Date.now()): BgGitSnapshot {
	const cached = bgGitSnapshotCache.get(dir);
	if (cached && now - cached.at < BG_GIT_SNAPSHOT_CACHE_TTL_MS) {
		return cached.snapshot;
	}
	const snapshot = captureBgGitSnapshot(dir);
	if (bgGitSnapshotCache.size >= BG_GIT_SNAPSHOT_CACHE_MAX_ENTRIES) {
		bgGitSnapshotCache.clear();
	}
	bgGitSnapshotCache.set(dir, { at: now, snapshot });
	return snapshot;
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

	// 8) Go test (`ok <pkg> 0.12s` / `ok <pkg> (cached)` / `FAIL <pkg> 0.12s` / `FAIL <pkg> [build failed]`)
	const goOk =
		clean.match(/^ok[ \t]+\S+[ \t]+(?:\d+(?:\.\d+)?s|\(cached\))(?:[ \t]+coverage:[^\r\n]*)?$/gm)?.length ?? 0;
	const goFail =
		clean.match(/^FAIL[ \t]+\S+[ \t]+(?:\d+(?:\.\d+)?s|\[(?:build|setup) failed\])(?:[ \t]+[^\r\n]*)?$/gm)?.length ?? 0;
	if (goOk > 0 || goFail > 0) {
		entries.push({
			name: "Go test",
			status: goFail > 0 ? `FAIL (${goFail} failed, ${goOk} ok)` : `${goOk}/${goOk} packages ok`,
		});
	}

	// 9) Ordon `check:docs`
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

/**
 * Match a single redacted output line against standard multi-runner failure headers
 * (Vitest/Jest `FAIL ...`, Jest `● ...`, Pytest `FAILED ...`, Go `--- FAIL: ...`,
 * Cargo `test ... FAILED`, Node `--test` `✖ ...`, TypeScript `error TS...`, `check:docs` `FAIL ...`).
 */
function matchBgFailureLine(safeRawLine: string): { text: string; detail: boolean } | undefined {
	const clean = stripAnsi(safeRawLine).trim();
	if (!clean) return undefined;

	const failMatch = /^FAIL\s+(.+)$/.exec(clean);
	if (failMatch) {
		const body = failMatch[1]!.trim();
		if (!body || /^\(\d+/.test(body) || /^[-─⎯=]+$/.test(body)) return undefined;
		const normalized = body.replace(/\s+/g, " ");
		const detail = normalized.includes(" > ") || normalized.includes(" [ ") || normalized.includes(": ");
		return { text: clipText(`FAIL ${normalized}`, BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail };
	}

	const jestBullet = /^●\s+(.+)$/.exec(clean);
	if (jestBullet) {
		const body = jestBullet[1]!.trim().replace(/\s+/g, " ");
		if (!body) return undefined;
		return { text: clipText(`● ${body}`, BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail: true };
	}

	const pytestFail = /^FAILED\s+(\S+)(?:\s+-\s+(.*))?$/.exec(clean);
	if (pytestFail) {
		const head = pytestFail[1]!;
		if (/^\(\d+/.test(head)) return undefined;
		const reason = pytestFail[2]?.trim();
		const combined = (reason ? `FAILED ${head} - ${reason}` : `FAILED ${head}`).replace(/\s+/g, " ");
		return { text: clipText(combined, BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail: true };
	}

	const goFail = /^---\s+FAIL:\s+(.+?)(?:\s+\([^)]*\))?$/.exec(clean);
	if (goFail) {
		const body = goFail[1]!.trim().replace(/\s+/g, " ");
		if (!body) return undefined;
		return { text: clipText(`FAIL ${body}`, BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail: true };
	}

	const cargoFail = /^test\s+(\S+)\s+\.\.\.\s+FAILED$/.exec(clean);
	if (cargoFail) {
		return { text: clipText(`FAIL ${cargoFail[1]!}`, BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail: true };
	}

	const nodeFail = /^✖\s+(.+?)(?:\s+\([^)]*\))?$/.exec(clean);
	if (nodeFail) {
		const body = nodeFail[1]!.trim().replace(/\s+/g, " ");
		if (!body || /^failing tests:?$/i.test(body) || /^\d+\s+failed\b/i.test(body)) return undefined;
		return { text: clipText(`FAIL ${body}`, BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail: true };
	}

	const tsFail = /^(\S+(?:\(\d+,\d+\)|:\d+:\d+)(?:\s*-\s*|\s*:\s*)error TS\d+:.+)$/.exec(clean);
	if (tsFail) {
		return { text: clipText(tsFail[1]!.replace(/\s+/g, " "), BG_TASK_FAILURE_ITEM_MAX_CHARS, "…"), detail: true };
	}

	return undefined;
}

class BgFailureCollector {
	private readonly detailItems: string[] = [];
	private readonly detailSeen = new Set<string>();
	private detailOverflow = 0;
	private readonly coarseItems: string[] = [];
	private readonly coarseSeen = new Set<string>();
	private coarseOverflow = 0;

	ingest(safeLine: string): void {
		const hit = matchBgFailureLine(safeLine);
		if (!hit) return;
		if (hit.detail) {
			if (this.detailSeen.has(hit.text)) return;
			this.detailSeen.add(hit.text);
			if (this.detailItems.length < BG_TASK_MAX_TRACKED_FAILURES) {
				this.detailItems.push(hit.text);
			} else {
				this.detailOverflow += 1;
			}
			return;
		}
		if (this.coarseSeen.has(hit.text)) return;
		this.coarseSeen.add(hit.text);
		if (this.coarseItems.length < BG_TASK_MAX_TRACKED_FAILURES) {
			this.coarseItems.push(hit.text);
		} else {
			this.coarseOverflow += 1;
		}
	}

	snapshot(limit = BG_TASK_MAX_FAILURE_ITEMS): { items: string[]; total: number } {
		const bounded = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : BG_TASK_MAX_FAILURE_ITEMS;
		if (this.detailItems.length > 0) {
			return {
				items: this.detailItems.slice(0, bounded),
				total: this.detailItems.length + this.detailOverflow,
			};
		}
		return {
			items: this.coarseItems.slice(0, bounded),
			total: this.coarseItems.length + this.coarseOverflow,
		};
	}
}

/**
 * Extract deduplicated failing test/check titles across standard runners (Vitest, Jest, Pytest, Go,
 * Cargo, Node test runner, TypeScript, `check:docs`), returning up to `limit` items plus total count.
 */
export function extractBgFailureItems(
	rawOutput: string,
	limit = BG_TASK_MAX_FAILURE_ITEMS,
): { items: string[]; total: number } {
	const collector = new BgFailureCollector();
	for (const line of rawOutput.split(/\r?\n/)) {
		collector.ingest(redactCommandSecrets(line));
	}
	return collector.snapshot(limit);
}

function formatFailureItemsLines(collected: { items: string[]; total: number }): string[] {
	if (collected.items.length === 0) return [];
	const lines = [`[failures (${collected.total})]`];
	for (const item of collected.items) {
		lines.push(`- ${item}`);
	}
	const hidden = collected.total - collected.items.length;
	if (hidden > 0) {
		lines.push(`- … +${hidden} more (see full log)`);
	}
	return lines;
}

function formatSummaryTable(entries: readonly BgTaskSummaryEntry[]): string[] {
	if (entries.length === 0) return [];
	const width = Math.max(12, ...entries.map((e) => e.name.length + 2));
	return entries.map((e) => `${e.name.padEnd(width)}${e.status}`);
}

interface PersistedBgTaskRecord {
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
	/** Epoch ms when the task was submitted to the host execution queue (set when queued before starting). */
	enqueuedAt?: number;
	/** 1-based FIFO position in the shared host execution queue while `status === "queued"`. */
	queuePosition?: number;
	startedAt: number;
	lastOutputAt: number;
	finishedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	cancelledReason?: string;
	interruptedPending?: boolean;
	startBranch?: string;
	startCommit?: string;
	startFullCommit?: string;
	startDirty?: boolean;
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
	runnerPid?: number;
	/** Linux `/proc/<pid>/stat` field 22 (process start ticks) used to detect PID reuse across container/WSL restarts. */
	runnerStartTicks?: number;
}

interface PersistedBgTaskLedger {
	version: 1;
	nextSeq: number;
	tasks: PersistedBgTaskRecord[];
}

export function bgTasksStateFile(paths: Pick<OrdonPaths, "root">): string {
	return join(paths.root, BG_TASKS_STATE_FILE);
}

/** Field 22 of `/proc/<pid>/stat`: clock ticks at process start (directly comparable, no HZ conversion). */
function procStartTicks(pid: number): number | null {
	if (process.platform !== "linux") return null;
	const stat = readRegularFileSync(`/proc/${pid}/stat`);
	if (stat === undefined) return null;
	const end = stat.lastIndexOf(")");
	if (end < 0) return null;
	const ticks = Number(stat.slice(end + 2).split(" ")[19]);
	return Number.isFinite(ticks) ? ticks : null;
}

/** A Linux zombie/dead task (`Z`/`X`) has already exited even though `kill(pid, 0)` still succeeds. */
function isLinuxZombie(pid: number): boolean {
	if (process.platform !== "linux") return false;
	const stat = readRegularFileSync(`/proc/${pid}/stat`);
	if (stat === undefined) return false;
	const end = stat.lastIndexOf(")");
	if (end < 0) return false;
	const state = stat.slice(end + 2, end + 3);
	return state === "Z" || state === "X";
}

function isRunnerProcessAlive(pid: number, expectedStartTicks?: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (process.platform === "linux") {
		if (isLinuxZombie(pid)) return false;
		if (expectedStartTicks !== undefined) {
			const liveTicks = procStartTicks(pid);
			if (liveTicks !== null && liveTicks !== expectedStartTicks) return false;
		}
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Non-blocking bounded tail read of a regular log file (refuses FIFOs/symlinks/special files).
 * When `truncated` is true, callers drop bytes through the first newline so partial lines are never parsed.
 */
function readRegularFileTailSync(filePath: string, maxBytes: number): { text: string; truncated: boolean } | undefined {
	let fd: number | undefined;
	try {
		const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
		fd = openSync(filePath, flags);
		const st = fstatSync(fd);
		if (!st.isFile()) return undefined;
		const readLen = Math.min(st.size, Math.max(0, maxBytes));
		const start = Math.max(0, st.size - readLen);
		const buf = Buffer.allocUnsafe(readLen);
		let offset = 0;
		while (offset < readLen) {
			const n = readSync(fd, buf, offset, readLen - offset, start + offset);
			if (n <= 0) break;
			offset += n;
		}
		return { text: buf.subarray(0, offset).toString("utf8"), truncated: start > 0 };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error.
			}
		}
	}
}

/** Matches the exact footer Ordon writes in `finishTask`; user output that merely starts with `# finished: ` must survive. */
const BG_LOG_FOOTER_RE =
	/^# finished: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z status=(?:passed|failed|timed_out|cancelled) exit=-?\d* signal=\S*$/;

/** Strip Ordon's own `# bg_task ...` header block (bounded by the exact `# started:` timestamp) and real `# finished:` footer from raw log output. */
function stripBgLogFraming(text: string, startedAt: number): string[] {
	const lines = text.split(/\r?\n/);
	let start = 0;
	if (lines[0]?.startsWith("# bg_task ")) {
		let startedLine: string | undefined;
		if (Number.isFinite(startedAt)) {
			try {
				startedLine = `# started: ${new Date(startedAt).toISOString()}`;
			} catch {
				// Out-of-range epoch values (finite but invalid Date) must not throw during log reading.
			}
		}
		const startedIdx = startedLine ? lines.indexOf(startedLine) : -1;
		if (startedIdx > 0) {
			start = startedIdx + 1;
			if (start < lines.length && lines[start] === "") start += 1;
		}
	}
	let end = lines.length;
	if (end > start && lines[end - 1] === "") end -= 1;
	if (end > start && BG_LOG_FOOTER_RE.test(lines[end - 1]!)) {
		end -= 1;
		if (end > start && lines[end - 1] === "") end -= 1;
	}
	return lines.slice(start, end);
}

/** Backfill summary, rolling tail lines, and tail failures for a hydrated settled task on demand. */
function backfillSettledLogTail(task: InternalBgTask): void {
	if (!task.settled || task.summaryBuffer || task.tailLines.length > 0) return;
	if (!existsSync(task.logFile)) return;
	const tailRead = readRegularFileTailSync(task.logFile, ROLLING_SUMMARY_MAX_CHARS);
	if (!tailRead) return;
	let rawText = tailRead.text;
	if (tailRead.truncated) {
		const nl = rawText.indexOf("\n");
		rawText = nl >= 0 ? rawText.slice(nl + 1) : "";
	}
	const bodyLines = stripBgLogFraming(rawText, task.startedAt).map((line) => redactCommandSecrets(line));
	if (bodyLines.length === 0) return;
	task.summaryBuffer = `${bodyLines.join("\n")}\n`;
	task.tailLines = bodyLines.slice(-ROLLING_MEMORY_LINES);
	for (const line of bodyLines) {
		task.failures.ingest(line);
	}
}

function parseBgSeq(id: string): number {
	const match = BG_ID_RE.exec(id);
	if (!match) return 0;
	const n = Number.parseInt(match[1]!, 10);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatBgTimeOfDay(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function readPersistedBgLedger(file: string): { ok: true; ledger: PersistedBgTaskLedger } | { ok: false } {
	const text = readRegularFileSync(file);
	if (text === undefined) {
		return { ok: true, ledger: { version: 1, nextSeq: 0, tasks: [] } };
	}
	try {
		const parsed = JSON.parse(text) as Partial<PersistedBgTaskLedger>;
		if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
			return { ok: false };
		}
		const nextSeq = typeof parsed.nextSeq === "number" && Number.isFinite(parsed.nextSeq) && parsed.nextSeq >= 0
			? Math.floor(parsed.nextSeq)
			: 0;
		const validStatuses = new Set<BgTaskStatus>(["queued", "running", "passed", "failed", "cancelled", "timed_out"]);
		const tasks: PersistedBgTaskRecord[] = [];
		for (const item of parsed.tasks) {
			if (!item || typeof item !== "object") continue;
			if (typeof item.id !== "string" || !item.id.trim()) continue;
			if (typeof item.owner !== "string" || !item.owner.trim()) continue;
			if (typeof item.command !== "string") continue;
			if (typeof item.dir !== "string" || typeof item.dirLabel !== "string") continue;
			if (typeof item.logFile !== "string") continue;
			if (typeof item.status !== "string" || !validStatuses.has(item.status as BgTaskStatus)) continue;
			if (typeof item.startedAt !== "number" || !Number.isFinite(item.startedAt)) continue;
			tasks.push({
				...item,
				command: redactCommandSecrets(item.command),
				...(item.label ? { label: redactCommandSecrets(item.label) } : {}),
				...(item.cancelledReason ? { cancelledReason: redactCommandSecrets(item.cancelledReason) } : {}),
				taintedByMerge: item.taintedByMerge === true,
				taintReasons: Array.isArray(item.taintReasons)
					? item.taintReasons.filter((r): r is string => typeof r === "string").map((r) => redactCommandSecrets(r))
					: [],
				lastOutputAt:
					typeof item.lastOutputAt === "number" && Number.isFinite(item.lastOutputAt)
						? item.lastOutputAt
						: item.startedAt,
				logTruncated: item.logTruncated === true,
				...(typeof item.runnerStartTicks === "number" && Number.isFinite(item.runnerStartTicks) && item.runnerStartTicks >= 0
					? { runnerStartTicks: Math.floor(item.runnerStartTicks) }
					: {}),
			});
		}
		return { ok: true, ledger: { version: 1, nextSeq, tasks } };
	} catch {
		return { ok: false };
	}
}

function prunePersistedBgTasks(tasks: readonly PersistedBgTaskRecord[]): PersistedBgTaskRecord[] {
	const byOwner = new Map<string, PersistedBgTaskRecord[]>();
	const keep: PersistedBgTaskRecord[] = [];
	for (const rec of tasks) {
		if (isBgTaskActiveStatus(rec.status) || rec.interruptedPending === true) {
			keep.push(rec);
			continue;
		}
		const list = byOwner.get(rec.owner) ?? [];
		list.push(rec);
		byOwner.set(rec.owner, list);
	}
	for (const list of byOwner.values()) {
		list.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
		keep.push(...list.slice(0, BG_TASK_MAX_RETAINED_COMPLETED));
	}
	return keep;
}

function toPersistedRecord(task: InternalBgTask, finishedAtFallback?: number): PersistedBgTaskRecord {
	const finishedAt = task.finishedAt ?? finishedAtFallback;
	return {
		id: task.id,
		owner: task.owner,
		...(task.ownerDepartment ? { ownerDepartment: task.ownerDepartment } : {}),
		...(task.ownerGeneration !== undefined ? { ownerGeneration: task.ownerGeneration } : {}),
		command: redactCommandSecrets(task.command),
		...(task.label ? { label: redactCommandSecrets(task.label) } : {}),
		dir: task.dir,
		dirLabel: task.dirLabel,
		...(task.taskId ? { taskId: task.taskId } : {}),
		status: task.status,
		startedAt: task.startedAt,
		lastOutputAt: task.lastOutputAt,
		...(finishedAt !== undefined ? { finishedAt } : {}),
		...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
		...(task.signal !== undefined ? { signal: task.signal } : {}),
		...(task.cancelledReason ? { cancelledReason: redactCommandSecrets(task.cancelledReason) } : {}),
		...(task.interruptedPending ? { interruptedPending: true } : {}),
		...(task.startBranch ? { startBranch: task.startBranch } : {}),
		...(task.startCommit ? { startCommit: task.startCommit } : {}),
		...(task.startFullCommit ? { startFullCommit: task.startFullCommit } : {}),
		...(task.startDirty !== undefined ? { startDirty: task.startDirty } : {}),
		...(task.endBranch ? { endBranch: task.endBranch } : {}),
		...(task.endCommit ? { endCommit: task.endCommit } : {}),
		...(task.endFullCommit ? { endFullCommit: task.endFullCommit } : {}),
		...(task.endDirty !== undefined ? { endDirty: task.endDirty } : {}),
		...(task.aheadCommits !== undefined ? { aheadCommits: task.aheadCommits } : {}),
		...(task.diverged !== undefined ? { diverged: task.diverged } : {}),
		taintedByMerge: task.taintedByMerge,
		taintReasons: task.taintReasons.map((r) => redactCommandSecrets(r)),
		logFile: task.logFile,
		logTruncated: task.logTruncated,
		...(task.sandboxed ? { sandboxed: true } : {}),
		...(isBgTaskActiveStatus(task.status)
			? {
					runnerPid: process.pid,
					...(procStartTicks(process.pid) !== null ? { runnerStartTicks: procStartTicks(process.pid)! } : {}),
				}
			: {}),
	};
}

function hydrateInternalTask(rec: PersistedBgTaskRecord): InternalBgTask {
	return {
		id: rec.id,
		owner: rec.owner,
		...(rec.ownerDepartment ? { ownerDepartment: rec.ownerDepartment } : {}),
		...(rec.ownerGeneration !== undefined ? { ownerGeneration: rec.ownerGeneration } : {}),
		command: rec.command,
		...(rec.label ? { label: rec.label } : {}),
		dir: rec.dir,
		canonicalDir: canonicalPath(rec.dir),
		dirLabel: rec.dirLabel,
		...(rec.taskId ? { taskId: rec.taskId } : {}),
		status: rec.status,
		startedAt: rec.startedAt,
		lastOutputAt: rec.lastOutputAt,
		...(rec.finishedAt !== undefined ? { finishedAt: rec.finishedAt } : {}),
		...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
		...(rec.signal !== undefined ? { signal: rec.signal } : {}),
		...(rec.cancelledReason ? { cancelledReason: rec.cancelledReason } : {}),
		...(rec.interruptedPending ? { interruptedPending: true } : {}),
		...(rec.startBranch ? { startBranch: rec.startBranch } : {}),
		...(rec.startCommit ? { startCommit: rec.startCommit } : {}),
		...(rec.startFullCommit ? { startFullCommit: rec.startFullCommit } : {}),
		...(rec.startDirty !== undefined ? { startDirty: rec.startDirty } : {}),
		...(rec.endBranch ? { endBranch: rec.endBranch } : {}),
		...(rec.endCommit ? { endCommit: rec.endCommit } : {}),
		...(rec.endFullCommit ? { endFullCommit: rec.endFullCommit } : {}),
		...(rec.endDirty !== undefined ? { endDirty: rec.endDirty } : {}),
		...(rec.aheadCommits !== undefined ? { aheadCommits: rec.aheadCommits } : {}),
		...(rec.diverged !== undefined ? { diverged: rec.diverged } : {}),
		taintedByMerge: rec.taintedByMerge,
		taintReasons: [...rec.taintReasons],
		logFile: rec.logFile,
		logTruncated: rec.logTruncated,
		...(rec.sandboxed ? { sandboxed: true } : {}),
		logBytes: 0,
		partialStdout: "",
		partialStderr: "",
		tailLines: [],
		summaryBuffer: "",
		failures: new BgFailureCollector(),
		settled: true,
	};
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

	if (task.status === "cancelled") {
		const branchPart = task.startBranch ? ` (${task.startBranch})` : "";
		const dirtyPart =
			task.startDirty === true
				? " (dirty working tree)"
				: task.startDirty === undefined
					? " (working tree status unknown)"
					: "";
		lines.push(`Commit: ${task.startCommit}${branchPart}${dirtyPart}`);
		if (commitChanged || branchChanged) {
			lines.push(`Current commit: ${currentCommit}${currentBranch && branchChanged ? ` (branch ${currentBranch})` : ""}`);
		}
		return lines;
	}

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
		const dirtyNote =
			task.startDirty === true
				? " (started on dirty working tree)"
				: task.startDirty === undefined
					? " (start working tree status unknown)"
					: "";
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

	if (task.startDirty === true || currentDirty === true) {
		lines.push(`Verified commit: ${task.startCommit} (dirty working tree — uncommitted local changes present)`);
		return lines;
	}

	if (task.startDirty !== false || currentDirty !== false) {
		lines.push(`Verified commit: ${task.startCommit} (working tree status unknown)`);
		return lines;
	}

	lines.push(`Verified commit: ${task.startCommit} (matches current HEAD)`);
	return lines;
}

/** On Linux, check whether any non-zombie (`!Z`/`!X`) task still belongs to process group `pgid` (`undefined` if `/proc` is unreadable). */
function linuxProcessGroupHasLiveMember(pgid: number): boolean | undefined {
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		const stat = readRegularFileSync(`/proc/${entry}/stat`);
		if (stat === undefined) continue;
		const end = stat.lastIndexOf(")");
		if (end < 0) continue;
		const fields = stat.slice(end + 2).split(" ");
		const state = fields[0];
		const memberPgrp = Number(fields[2]);
		if (memberPgrp === pgid && state !== "Z" && state !== "X") return true;
	}
	return false;
}

/** Whether the detached process group led by `pid` (or its child handle on Windows) still has a live (non-zombie) member. */
function killTargetStillAlive(pid: number | undefined, child: ChildProcess | undefined): boolean {
	if (process.platform === "win32") return child !== undefined && child.exitCode === null && child.signalCode === null;
	if (!pid || pid <= 0) return false;
	try {
		process.kill(-pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	if (process.platform === "linux") {
		const live = linuxProcessGroupHasLiveMember(pid);
		if (live !== undefined) return live;
	}
	return true;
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

function toView(task: InternalBgTask, gateQueue?: GateQueue): BgTaskView {
	const queuePosition = task.status === "queued" ? gateQueue?.queuePosition(bgGateQueueKey(task.id)) : undefined;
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
		...(task.enqueuedAt !== undefined ? { enqueuedAt: task.enqueuedAt } : {}),
		...(queuePosition !== undefined ? { queuePosition } : {}),
		startedAt: task.startedAt,
		lastOutputAt: task.lastOutputAt,
		...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
		...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
		...(task.signal !== undefined ? { signal: task.signal } : {}),
		...(task.cancelledReason ? { cancelledReason: task.cancelledReason } : {}),
		...(task.interruptedPending ? { interruptedPending: true } : {}),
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
	private readonly paths: OrdonPaths;
	private readonly onComplete: (event: BgTaskCompletionEvent) => void;
	private readonly gateQueue?: GateQueue;
	private readonly onChange?: () => void;
	private readonly onAdmit?: (owner: string) => void;
	private readonly tasks = new Map<string, InternalBgTask>();
	private seq = 0;
	/** Set when a stale runtime is discarded without persistence; late child-close writes must not recreate the deleted team directory. */
	private persistenceDisabled = false;

	constructor(paths: OrdonPaths, onComplete: (event: BgTaskCompletionEvent) => void, options?: BgTaskManagerOptions) {
		this.paths = paths;
		this.onComplete = onComplete;
		this.gateQueue = options?.gateQueue;
		this.onChange = options?.onChange;
		this.onAdmit = options?.onAdmit;
		this.hydrate();
	}

	gateQueueSnapshot(): GateQueueSnapshot | undefined {
		return this.gateQueue?.snapshot();
	}

	private stateFile(): string {
		return bgTasksStateFile(this.paths);
	}

	private hydrate(): void {
		const file = this.stateFile();
		if (!existsSync(file)) return;
		const loaded = readPersistedBgLedger(file);
		if (!loaded.ok) return;
		let maxSeq = loaded.ledger.nextSeq;
		let reconciled = false;
		const nextTasks: PersistedBgTaskRecord[] = [];
		for (const raw of loaded.ledger.tasks) {
			maxSeq = Math.max(maxSeq, parseBgSeq(raw.id));
			if (isBgTaskActiveStatus(raw.status)) {
				// Reconcile orphaned `running`/`queued` rows only when the owning OS process is gone (or unknown),
				// keeping concurrent same-process `BgTaskManager` instances isolated.
				if (
					raw.runnerPid === undefined ||
					(raw.runnerPid !== process.pid && !isRunnerProcessAlive(raw.runnerPid, raw.runnerStartTicks))
				) {
					const updated: PersistedBgTaskRecord = {
						...raw,
						status: "cancelled",
						cancelledReason:
							raw.runnerPid === undefined ? "runtime restarted before task finished" : "runtime exited unexpectedly",
						finishedAt: raw.finishedAt ?? Date.now(),
						interruptedPending: true,
					};
					delete updated.runnerPid;
					delete updated.runnerStartTicks;
					nextTasks.push(updated);
					this.tasks.set(updated.id, hydrateInternalTask(updated));
					reconciled = true;
				} else {
					nextTasks.push(raw);
				}
				continue;
			}
			nextTasks.push(raw);
			this.tasks.set(raw.id, hydrateInternalTask(raw));
		}
		this.seq = Math.max(this.seq, maxSeq);
		if (reconciled) {
			try {
				withStateLock(this.paths, () => {
					const fresh = readPersistedBgLedger(file);
					if (!fresh.ok) return;
					const reconciledById = new Map(
						nextTasks.filter((t) => t.status === "cancelled" && t.interruptedPending).map((t) => [t.id, t] as const),
					);
					const merged = fresh.ledger.tasks.map((rec) => {
						const rep = reconciledById.get(rec.id);
						if (!rep || !isBgTaskActiveStatus(rec.status)) return rec;
						return rep;
					});
					writeJsonAtomic(file, {
						version: 1,
						nextSeq: Math.max(fresh.ledger.nextSeq, maxSeq),
						tasks: prunePersistedBgTasks(merged),
					} satisfies PersistedBgTaskLedger);
				});
			} catch {
				// Best-effort reconciliation write; hydrated in-memory records remain visible.
			}
		}
	}

	/**
	 * Reserve the next team-wide `bg-<N>` id synchronously under `withStateLock` before allocating a log file
	 * or spawning the child process, so concurrent `BgTaskManager` instances sharing one team directory never
	 * allocate duplicate ids or overwrite each other's persisted records in `bg-tasks.json`.
	 */
	private allocateNextTaskId(): string {
		const file = this.stateFile();
		try {
			return withStateLock(this.paths, () => {
				const loaded = readPersistedBgLedger(file);
				if (!loaded.ok) {
					this.seq += 1;
					return `bg-${this.seq}`;
				}
				let highest = Math.max(this.seq, loaded.ledger.nextSeq);
				for (const rec of loaded.ledger.tasks) {
					highest = Math.max(highest, parseBgSeq(rec.id));
				}
				const next = highest + 1;
				this.seq = next;
				writeJsonAtomic(file, {
					version: 1,
					nextSeq: next,
					tasks: loaded.ledger.tasks,
				} satisfies PersistedBgTaskLedger);
				return `bg-${next}`;
			});
		} catch {
			this.seq += 1;
			return `bg-${this.seq}`;
		}
	}

	private persistTaskRecord(
		task: InternalBgTask,
		options?: { bumpSeq?: number; preserveTerminalIfAlreadyCancelled?: boolean; finishedAtFallback?: number },
	): void {
		if (this.persistenceDisabled) return;
		const file = this.stateFile();
		const snapshot = toPersistedRecord(task, options?.finishedAtFallback);
		try {
			withStateLock(this.paths, () => {
				const loaded = readPersistedBgLedger(file);
				if (!loaded.ok) return;
				const idx = loaded.ledger.tasks.findIndex((rec) => rec.id === snapshot.id);
				let nextRecord = snapshot;
				if (idx >= 0 && options?.preserveTerminalIfAlreadyCancelled) {
					const existing = loaded.ledger.tasks[idx]!;
					// A trailing `close` event from a previous runtime instance after synchronous `terminateTask`
					// (or after the new runtime already emitted `[INTERRUPTED]`) must never overwrite the terminal
					// cancellation reason or re-arm `interruptedPending`.
					if (existing.status === "cancelled" && existing.logFile === snapshot.logFile) {
						nextRecord = {
							...snapshot,
							status: "cancelled",
							...(existing.cancelledReason ? { cancelledReason: existing.cancelledReason } : {}),
							...(existing.finishedAt !== undefined ? { finishedAt: existing.finishedAt } : {}),
							...(existing.interruptedPending ? { interruptedPending: true } : {}),
						};
						if (!existing.interruptedPending) delete nextRecord.interruptedPending;
					}
				}
				const tasks = [...loaded.ledger.tasks];
				if (idx >= 0) tasks[idx] = nextRecord;
				else tasks.push(nextRecord);
				writeJsonAtomic(file, {
					version: 1,
					nextSeq: Math.max(loaded.ledger.nextSeq, options?.bumpSeq ?? 0, parseBgSeq(snapshot.id)),
					tasks: prunePersistedBgTasks(tasks),
				} satisfies PersistedBgTaskLedger);
			});
		} catch {
			// Best-effort persistence: never break running bg_task lifecycle on lock/disk faults.
		}
	}

	/** Read all unnotified interrupted `bg_task` records grouped by owner without clearing `interruptedPending`. */
	peekInterruptedByOwner(): Map<string, BgTaskView[]> {
		const grouped = new Map<string, BgTaskView[]>();
		const file = this.stateFile();
		if (!existsSync(file)) return grouped;
		const loaded = readPersistedBgLedger(file);
		if (!loaded.ok) return grouped;
		for (const rec of loaded.ledger.tasks) {
			if (rec.status !== "cancelled" || rec.interruptedPending !== true) continue;
			const view = toView(hydrateInternalTask(rec));
			const list = grouped.get(rec.owner) ?? [];
			list.push(view);
			grouped.set(rec.owner, list);
		}
		return grouped;
	}

	/** Atomically clear `interruptedPending` only for records whose notice was actually routed/handed off. */
	acknowledgeInterrupted(entries: ReadonlyArray<{ id: string; logFile: string }>): void {
		if (entries.length === 0) return;
		const file = this.stateFile();
		if (!existsSync(file)) return;
		const keys = new Set(entries.map((e) => `${e.id}\0${e.logFile}`));
		try {
			withStateLock(this.paths, () => {
				const loaded = readPersistedBgLedger(file);
				if (!loaded.ok) return;
				let changed = false;
				const nextTasks = loaded.ledger.tasks.map((rec) => {
					if (rec.interruptedPending !== true || !keys.has(`${rec.id}\0${rec.logFile}`)) return rec;
					changed = true;
					const cleared: PersistedBgTaskRecord = { ...rec };
					delete cleared.interruptedPending;
					const inMem = this.tasks.get(rec.id);
					if (inMem && inMem.logFile === rec.logFile) {
						delete inMem.interruptedPending;
					}
					return cleared;
				});
				if (changed) {
					writeJsonAtomic(file, {
						version: 1,
						nextSeq: loaded.ledger.nextSeq,
						tasks: prunePersistedBgTasks(nextTasks),
					} satisfies PersistedBgTaskLedger);
				}
			});
		} catch {
			// Best-effort ack: worst case a subsequent restart retries delivery once.
		}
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
			if (task.owner === owner && isBgTaskActiveStatus(task.status)) list.push(task);
		}
		return list;
	}

	/** Return the most relevant bg_task ID for `owner` (active task first, otherwise most recent finished task). */
	latestIdOf(owner: string): string | undefined {
		const active = this.runningFor(owner).sort((a, b) => b.startedAt - a.startedAt);
		if (active.length > 0) return active[0]!.id;
		const mine = [...this.tasks.values()]
			.filter((t) => t.owner === owner)
			.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
		return mine[0]?.id;
	}

	runningIdsOf(owner: string): string[] {
		return this.runningFor(owner).map((t) => t.id);
	}

	/** Count of currently active (`queued` + `running`) background tasks across all owners. */
	runningCountAll(): number {
		let count = 0;
		for (const task of this.tasks.values()) {
			if (isBgTaskActiveStatus(task.status)) count += 1;
		}
		return count;
	}

	/** Read-only views of all active and retained background tasks across all owners (running, queued, then newest finished). */
	allTasks(): BgTaskView[] {
		const rank = (s: BgTaskStatus): number => (s === "running" ? 0 : s === "queued" ? 1 : 2);
		return [...this.tasks.values()]
			.sort((a, b) => {
				const dr = rank(a.status) - rank(b.status);
				if (dr !== 0) return dr;
				return b.startedAt - a.startedAt;
			})
			.map((t) => toView(t, this.gateQueue));
	}

	/**
	 * Read redacted, ANSI-stripped output lines for any background task (for user-facing live inspection).
	 * Uses the persisted log tail (up to 256 KiB) until the 2 MiB log cap is hit, then prefers the rolling in-memory
	 * tail so the newest output stays visible; running tasks also append any in-flight partial stdout/stderr lines.
	 */
	readOutputLines(
		idRaw: string,
		maxLines = 2_000,
	): { lines: string[]; totalLines: number; truncated: boolean } {
		const id = idRaw.trim();
		const task = this.tasks.get(id);
		if (!task) return { lines: [], totalLines: 0, truncated: false };
		const limit = Math.max(1, Math.min(10_000, Math.floor(maxLines)));
		let rawLines: string[] = [];
		let fileTruncated = false;
		const memoryTail = (): string[] => task.tailLines.map((line) => redactCommandSecrets(stripAnsi(line)));
		if (task.logTruncated && task.tailLines.length > 0) {
			// The on-disk log stops recording at the 2 MiB cap; the rolling in-memory tail still holds the newest lines.
			rawLines = memoryTail();
		} else if (task.logFile && existsSync(task.logFile)) {
			let st: ReturnType<typeof statSync> | undefined;
			try {
				st = statSync(task.logFile);
			} catch {
				st = undefined;
			}
			const hit =
				st &&
				task.outputFileCache &&
				task.outputFileCache.logFile === task.logFile &&
				task.outputFileCache.ino === st.ino &&
				task.outputFileCache.size === st.size &&
				task.outputFileCache.mtimeMs === st.mtimeMs
					? task.outputFileCache
					: undefined;
			if (hit) {
				rawLines = hit.lines;
				fileTruncated = hit.truncated;
			} else {
				const tailRead = readRegularFileTailSync(task.logFile, 256 * 1024);
				if (tailRead) {
					fileTruncated = tailRead.truncated;
					let text = tailRead.text;
					if (tailRead.truncated) {
						const nl = text.indexOf("\n");
						text = nl >= 0 ? text.slice(nl + 1) : "";
					}
					const safe = redactCommandSecrets(stripAnsi(text));
					rawLines = stripBgLogFraming(safe, task.startedAt);
					if (st) {
						task.outputFileCache = {
							logFile: task.logFile,
							ino: st.ino,
							size: st.size,
							mtimeMs: st.mtimeMs,
							lines: rawLines,
							truncated: fileTruncated,
						};
					}
				}
			}
		} else {
			rawLines = memoryTail();
		}
		const hasPartial = task.status === "running" && Boolean(task.partialStdout || task.partialStderr);
		if (hasPartial) {
			rawLines = [...rawLines];
			const pushPartial = (raw: string): void => {
				const clean = redactCommandSecrets(stripAnsi(raw)).replace(/\r/g, "");
				if (clean.length > 0) rawLines.push(clean);
			};
			if (task.partialStdout) pushPartial(task.partialStdout);
			if (task.partialStderr) pushPartial(task.partialStderr);
		}
		const totalLines = rawLines.length;
		const truncated = fileTruncated || task.logTruncated || totalLines > limit;
		const lines = totalLines > limit ? rawLines.slice(-limit) : rawLines;
		return { lines, totalLines, truncated };
	}

	hasRunning(owner: string): boolean {
		for (const task of this.tasks.values()) {
			if (task.owner === owner && isBgTaskActiveStatus(task.status)) return true;
		}
		return false;
	}

	/** Compact read-only snapshots of active (`running` + `queued`) background tasks for `[Capacity]` rendering. */
	runningSummariesOf(
		owner: string,
	): Array<{
		id: string;
		label?: string;
		command: string;
		status: BgTaskStatus;
		queuePosition?: number;
		startedAt: number;
		lastOutputAt: number;
		tainted: boolean;
	}> {
		return this.runningFor(owner).map((t) => {
			const queuePosition = t.status === "queued" ? this.gateQueue?.queuePosition(bgGateQueueKey(t.id)) : undefined;
			return {
				id: t.id,
				...(t.label ? { label: t.label } : {}),
				command: t.command,
				status: t.status,
				...(queuePosition !== undefined ? { queuePosition } : {}),
				startedAt: t.startedAt,
				lastOutputAt: t.lastOutputAt,
				tainted: t.taintedByMerge,
			};
		});
	}

	/** Mark any running `bg_task` executing inside `targetDir` as tainted by a concurrent merge/sync. */
	markDirectoryMutated(targetDir: string, reason: string): number {
		if (!targetDir) return 0;
		const canonicalTarget = canonicalPath(targetDir);
		const ordonSubtree = join(canonicalTarget, ".pi", "ordon");
		const safeReason = clipText(redactCommandSecrets(reason).replace(/\s+/g, " ").trim(), 80, "…");
		let tainted = 0;
		for (const task of this.tasks.values()) {
			if (task.status !== "running") continue;
			if (!isSameOrDescendantPath(task.canonicalDir, canonicalTarget)) continue;
			// Isolated worktrees (`wf-*`, `dept-*`, `snap-*`) live physically under `<repo>/.pi/ordon/...`,
			// so mutating the outer root checkout never mutates a separate isolated checkout inside `.pi/ordon/`.
			if (task.canonicalDir !== canonicalTarget && isSameOrDescendantPath(task.canonicalDir, ordonSubtree)) {
				continue;
			}
			task.taintedByMerge = true;
			if (safeReason && !task.taintReasons.includes(safeReason)) {
				task.taintReasons.push(safeReason);
			}
			tainted += 1;
		}
		return tainted;
	}

	/** Start (or enqueue in the shared host GateQueue) a detached background task and return immediately with ID + metadata. */
	start(input: BgTaskStartInput): BgTaskActionResult {
		const validated = validateBgTaskCommand(input.command);
		if (!validated.ok) return { ok: false, text: validated.reason };

		const cap =
			typeof input.maxConcurrent === "number" && Number.isFinite(input.maxConcurrent) && input.maxConcurrent >= 1
				? Math.floor(input.maxConcurrent)
				: BG_TASK_MAX_CONCURRENT_PER_OWNER;
		const active = this.runningFor(input.owner);
		if (active.length >= cap) {
			const activeList = active
				.map((t) => {
					const qPos = t.status === "queued" ? this.gateQueue?.queuePosition(bgGateQueueKey(t.id)) : undefined;
					const stateTag = t.status === "queued" ? `queued${qPos !== undefined ? ` #${qPos}` : ""}` : "running";
					return `${t.id} [${stateTag}] (${clipText(t.label ?? t.command, 40, "…")})`;
				})
				.join(", ");
			const ids = active.map((t) => t.id);
			const waitHint =
				cap === 1
					? `Wait for ${ids[0]} to finish with wait({ targets: [${JSON.stringify(ids[0])}] }) or cancel it with bg_task({ action: "cancel" }) before starting another.`
					: `Wait for one to finish or cancel it with bg_task({ action: "cancel", id }) before starting another.`;
			return {
				ok: false,
				text: `Refused: concurrency limit reached (${cap} active bg_task${cap === 1 ? "" : "s"}: ${activeList}). ${waitHint}`,
				runningIds: ids,
			};
		}

		if (!existsSync(input.dir)) {
			return { ok: false, text: `Refused: working directory does not exist: ${input.dir}` };
		}

		const rawTimeout = input.timeoutSeconds ?? BG_TASK_DEFAULT_TIMEOUT_SEC;
		const timeoutSec = Number.isFinite(rawTimeout)
			? Math.min(BG_TASK_MAX_TIMEOUT_SEC, Math.max(BG_TASK_MIN_TIMEOUT_SEC, Math.floor(rawTimeout)))
			: BG_TASK_DEFAULT_TIMEOUT_SEC;

		const id = this.allocateNextTaskId();
		const now = Date.now();
		const safeCommand = redactCommandSecrets(validated.command);
		const safeLabel = input.label?.trim() ? clipText(redactCommandSecrets(input.label.trim()).replace(/\s+/g, " "), 48, "…") : undefined;
		const useSandbox = Boolean(input.sandboxArgv && input.sandboxArgv.length > 0);
		const execCmd = input.execCommand?.trim() || validated.command;
		const spawnCmd = useSandbox
			? input.sandboxArgv![0]!
			: process.platform === "win32"
				? (process.env.ComSpec || "cmd.exe")
				: "/bin/sh";
		const spawnArgs = useSandbox
			? input.sandboxArgv!.slice(1)
			: process.platform === "win32"
				? ["/d", "/s", "/c", execCmd]
				: ["-c", execCmd];

		const allocatedLog = allocateBgTaskLogFile(this.logDir(), id);
		const logFile = allocatedLog.logFile;
		const logFd = allocatedLog.logFd;
		const exclusivelyCreatedLog = logFd !== undefined;

		// Check shared host GateQueue: fast-path synchronous permit when idle/headroom exists, otherwise enqueue FIFO.
		const queueKey = bgGateQueueKey(id);
		const immediatePermit = this.gateQueue ? this.gateQueue.tryAcquireImmediate(queueKey) : undefined;
		const shouldQueue = Boolean(this.gateQueue && !immediatePermit);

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
			status: shouldQueue ? "queued" : "running",
			...(shouldQueue ? { enqueuedAt: now } : {}),
			startedAt: now,
			lastOutputAt: now,
			taintedByMerge: false,
			taintReasons: [],
			logFile,
			logTruncated: false,
			...(useSandbox ? { sandboxed: true } : {}),
			...(immediatePermit ? { gatePermit: immediatePermit } : {}),
			logFd,
			logBytes: 0,
			partialStdout: "",
			partialStderr: "",
			tailLines: [],
			summaryBuffer: "",
			failures: new BgFailureCollector(),
			settled: false,
		};

		this.tasks.set(id, task);

		const launchSpawnedProcess = (
			permit: GatePermit | undefined,
			initialFingerprint?: string,
		): { ok: true; snapshot: BgGitSnapshot } | { ok: false; errorText: string } => {
			const launchAt = Date.now();
			const snapshot = captureBgGitSnapshot(task.dir);
			task.status = "running";
			task.startedAt = launchAt;
			task.lastOutputAt = launchAt;
			if (permit) task.gatePermit = permit;
			if (snapshot.branch) task.startBranch = snapshot.branch;
			if (snapshot.commit) task.startCommit = snapshot.commit;
			if (snapshot.fullCommit) task.startFullCommit = snapshot.fullCommit;
			if (snapshot.dirty !== undefined) task.startDirty = snapshot.dirty;
			const fp = initialFingerprint ?? input.computeFingerprint?.();
			if (fp) task.startFingerprint = fp;

			if (task.logFd !== undefined) {
				try {
					const header =
						`# bg_task ${id}\n` +
						`# command: ${safeCommand}\n` +
						`# dir: ${input.dirLabel}\n` +
						(snapshot.isGit ? `# git: ${snapshot.branch ?? "HEAD"} @ ${snapshot.commit ?? "unknown"}${snapshot.dirty ? " (dirty)" : ""}\n` : "") +
						`# started: ${new Date(launchAt).toISOString()}\n\n`;
					writeSync(task.logFd, header, null, "utf8");
				} catch {
					try {
						closeSync(task.logFd);
					} catch {
						// Ignore close error.
					}
					task.logFd = undefined;
				}
			}

			let child: ChildProcess;
			try {
				child = spawn(spawnCmd, spawnArgs, {
					cwd: input.dir,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
					env: sanitizedSubprocessEnv(process.env, {
						GIT_EDITOR: "true",
						GIT_SEQUENCE_EDITOR: "true",
						GIT_TERMINAL_PROMPT: "0",
					}),
				});
				if (child.pid !== undefined) {
					try {
						setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
					} catch {
						// Best-effort CPU priority lowering (ignore EPERM/ESRCH).
					}
				}
			} catch (error) {
				if (task.logFd !== undefined) {
					try {
						closeSync(task.logFd);
					} catch {
						// Ignore close error.
					}
					task.logFd = undefined;
				}
				if (task.gatePermit) {
					task.gatePermit.release();
					task.gatePermit = undefined;
				}
				return { ok: false, errorText: `Failed to start bg_task: ${(error as Error).message}` };
			}

			task.child = child;
			task.pid = child.pid;
			this.persistTaskRecord(task, { bumpSeq: this.seq });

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
				if (task.settled) return;
				this.recordOutputLine(task, `[spawn error] ${err.message}`);
				this.finishTask(task, null, null, "failed");
			});

			child.on("exit", (code, signal) => {
				if (task.settled) return;
				task.observedExitCode = code;
				task.observedExitSignal = signal;
				if (task.timeoutTimer) {
					clearTimeout(task.timeoutTimer);
					task.timeoutTimer = undefined;
				}
				// `close` waits for stdio EOF, which an escaped descendant can hold forever. Give it a short grace period
				// after exit, then destroy the pipes and settle deterministically.
				this.scheduleCloseFallback(task);
			});

			child.on("close", (code, signal) => {
				if (task.settled) return;
				task.observedExitCode = code;
				task.observedExitSignal = signal;
				this.flushPartialOutput(task);
				const nextStatus: BgTaskStatus =
					task.status === "cancelled" || task.status === "timed_out"
						? task.status
						: code === 0
							? "passed"
							: "failed";
				this.finishTask(task, code, signal, nextStatus);
			});

			// Timeout starts ONLY once the task is actually admitted and spawned (never during queue wait).
			task.timeoutTimer = setTimeout(() => {
				if (task.settled || task.status !== "running") return;
				task.status = "timed_out";
				this.recordOutputLine(task, `[ordon] bg_task timed out after ${timeoutSec}s — terminating process group.`);
				const pid = task.pid;
				const proc = task.child;
				killProcessGroup(pid, proc);
				// The 300ms stdio close fallback can settle the record while the process group is still alive (a child that
				// ignores SIGTERM), so this escalation must outlive `finishTask()` and still SIGKILL the group after 2s.
				task.killFallbackTimer = setTimeout(() => {
					task.killFallbackTimer = undefined;
					if (killTargetStillAlive(pid, proc)) forceKillProcessGroup(pid, proc);
				}, 2_000);
				task.killFallbackTimer.unref();
				this.scheduleCloseFallback(task);
			}, timeoutSec * 1_000);
			task.timeoutTimer.unref();

			return { ok: true, snapshot };
		};

		if (shouldQueue && this.gateQueue) {
			const abort = new AbortController();
			task.queueAbort = abort;
			this.persistTaskRecord(task, { bumpSeq: this.seq });
			const acquirePromise = this.gateQueue.acquire(queueKey, abort.signal);
			const qPos = this.gateQueue.queuePosition(queueKey);
			void acquirePromise.then((permit) => {
				task.queueAbort = undefined;
				if (!permit) {
					if (!task.settled && task.status === "queued") {
						this.cancelQueuedTask(task, "execution queue cleared");
					}
					return;
				}
				if (task.settled || task.status !== "queued") {
					permit.release();
					return;
				}
				if (!existsSync(task.dir)) {
					permit.release();
					this.recordOutputLine(task, `[ordon] working directory disappeared while queued: ${task.dir}`);
					this.finishTask(task, null, null, "failed");
					return;
				}
				const launched = launchSpawnedProcess(permit, undefined);
				if (!launched.ok) {
					this.recordOutputLine(task, `[spawn error] ${launched.errorText}`);
					this.finishTask(task, null, null, "failed");
					return;
				}
				this.onAdmit?.(task.owner);
				this.onChange?.();
			});

			const queueLines = [
				`Background task ${id} queued${qPos !== undefined ? ` (#${qPos} in host execution queue)` : ""}${safeLabel ? ` (${safeLabel})` : ""}`,
				`Command: ${safeCommand}`,
				`Dir: ${input.dirLabel}${useSandbox ? " (read-only sandbox)" : ""}`,
				`Timeout: ${timeoutSec}s (starts when admitted to run)`,
				`Log: ${this.displayPath(logFile)}`,
				`(Host load or concurrency cap is currently active — your task will start automatically when headroom opens. Results will be delivered automatically when finished; continue other work or call wait({ targets: ["${id}"] }) if you need to wait.)`,
			];
			return {
				ok: true,
				text: queueLines.join("\n"),
				task: toView(task, this.gateQueue),
				runningIds: this.runningIdsOf(input.owner),
			};
		}

		const launched = launchSpawnedProcess(immediatePermit, input.startFingerprint);
		if (!launched.ok) {
			this.tasks.delete(id);
			if (exclusivelyCreatedLog) {
				try {
					unlinkSync(logFile);
				} catch {
					// Ignore unlink error.
				}
			}
			return { ok: false, text: launched.errorText };
		}
		const snapshot = launched.snapshot;
		const startLines = [
			`Background task ${id} started${safeLabel ? ` (${safeLabel})` : ""}`,
			`Command: ${safeCommand}`,
			`Dir: ${input.dirLabel}${useSandbox ? " (read-only sandbox)" : ""}`,
			...(snapshot.isGit
				? [
						`Branch: ${snapshot.branch ?? "HEAD"}`,
						`Commit: ${snapshot.commit ?? "unknown"}${snapshot.dirty === true ? " (dirty working tree)" : snapshot.dirty === false ? " (clean)" : " (working tree status unknown)"}`,
					]
				: []),
			`Timeout: ${timeoutSec}s`,
			`Log: ${this.displayPath(logFile)}`,
			`(Results will be delivered automatically when finished; continue other work or call wait({ targets: ["${id}"] }) if you need to wait.)`,
		];

		return {
			ok: true,
			text: startLines.join("\n"),
			task: toView(task, this.gateQueue),
			runningIds: this.runningIdsOf(input.owner),
		};
	}

	private flushPartialOutput(task: InternalBgTask): void {
		if (task.partialStdout) {
			this.recordOutputLine(task, task.partialStdout);
			task.partialStdout = "";
		}
		if (task.partialStderr) {
			this.recordOutputLine(task, task.partialStderr);
			task.partialStderr = "";
		}
	}

	private scheduleCloseFallback(task: InternalBgTask): void {
		if (task.settled || task.closeFallbackTimer) return;
		task.closeFallbackTimer = setTimeout(() => {
			task.closeFallbackTimer = undefined;
			if (task.settled) return;
			try {
				task.child?.stdout?.destroy();
			} catch {
				// Ignore stream cleanup failure.
			}
			try {
				task.child?.stderr?.destroy();
			} catch {
				// Ignore stream cleanup failure.
			}
			if (task.settled) return;
			this.flushPartialOutput(task);
			const code = task.observedExitCode ?? null;
			const signal = task.observedExitSignal ?? null;
			const nextStatus: BgTaskStatus =
				task.status === "cancelled" || task.status === "timed_out"
					? task.status
					: code === 0
						? "passed"
						: "failed";
			this.finishTask(task, code, signal, nextStatus);
		}, BG_TASK_STDIO_CLOSE_GRACE_MS);
		task.closeFallbackTimer.unref();
	}

	private recordOutputLine(task: InternalBgTask, rawLine: string): void {
		const safeLine = redactCommandSecrets(rawLine);
		task.failures.ingest(safeLine);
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
					writeSync(task.logFd, "\n[ordon] log truncated at 2 MiB limit\n", null, "utf8");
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
			// Cancel/timeout arm a 2s SIGKILL escalation for a group that ignores SIGTERM, and the 300ms stdio close
			// fallback can settle the record first: keep the escalation while the group is alive, but drop it once the
			// group has exited so a delayed `kill(-pgid)` can never land on a recycled PID.
			if (!killTargetStillAlive(task.pid, task.child)) {
				clearTimeout(task.killFallbackTimer);
				task.killFallbackTimer = undefined;
			}
		}
		if (task.closeFallbackTimer) {
			clearTimeout(task.closeFallbackTimer);
			task.closeFallbackTimer = undefined;
		}
		if (task.queueAbort) {
			task.queueAbort.abort();
			task.queueAbort = undefined;
		}
		if (task.gatePermit) {
			task.gatePermit.release();
			task.gatePermit = undefined;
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
		this.persistTaskRecord(task, {
			bumpSeq: this.seq,
			preserveTerminalIfAlreadyCancelled: task.status === "cancelled",
		});

		// Explicitly cancelled tasks (by user/owner, pause, fire, or shutdown) do not push an unsolicited completion wake.
		if (task.status === "cancelled") return;

		const view = toView(task, this.gateQueue);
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

		backfillSettledLogTail(task);

		const summaryEntries = extractBgCheckSummary(task.summaryBuffer, task.exitCode);
		if (summaryEntries.length > 0) {
			lines.push("");
			lines.push(...formatSummaryTable(summaryEntries));
		}

		if (task.status !== "passed") {
			const failureLines = formatFailureItemsLines(task.failures.snapshot(BG_TASK_MAX_FAILURE_ITEMS));
			if (failureLines.length > 0) {
				lines.push("");
				lines.push(...failureLines);
			}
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
			if (!isBgTaskActiveStatus(task.status)) completed.push(task);
		}
		if (completed.length <= BG_TASK_MAX_RETAINED_COMPLETED) return;
		completed.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
		const toDrop = completed.length - BG_TASK_MAX_RETAINED_COMPLETED;
		for (let i = 0; i < toDrop; i += 1) {
			this.tasks.delete(completed[i]!.id);
		}
	}

	/** User-facing plain-text summary of all owners' background tasks across the team. */
	listAllPlain(ownerLabel: (owner: string) => string = (o) => o): string {
		const all = this.allTasks();
		if (all.length === 0) {
			return "[BG TASKS]\nNo running or recent background tasks.";
		}
		const runningOnly = all.filter((t) => t.status === "running").length;
		const queuedOnly = all.filter((t) => t.status === "queued").length;
		const activeSummary = queuedOnly > 0 ? `${runningOnly} running · ${queuedOnly} queued` : `${runningOnly} running`;
		const now = Date.now();
		const lines = [`[BG TASKS ${all.length} · ${activeSummary}]`];
		for (const task of all) {
			const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? now) - (task.enqueuedAt ?? task.startedAt)));
			const who = ownerLabel(task.owner);
			const name = task.label ? `${task.label} (${clipText(task.command, 44, "…")})` : clipText(task.command, 56, "…");
			const statusPart =
				task.status === "queued"
					? `queued${task.queuePosition !== undefined ? ` #${task.queuePosition}` : ""}`
					: task.status;
			const exitPart =
				isBgTaskActiveStatus(task.status)
					? ""
					: task.status === "cancelled" && task.cancelledReason
						? ` · ${task.cancelledReason}`
						: task.exitCode !== null && task.exitCode !== undefined
							? ` exit=${task.exitCode}`
							: "";
			lines.push(`- ${task.id} [${statusPart}${exitPart} · ${elapsed}] ${who} · ${task.dirLabel} · ${name}`);
		}
		return lines.join("\n");
	}

	/** User-facing status + redacted output tail for any team background task regardless of owner. */
	statusAny(
		idRaw: string,
		tailLinesRaw?: number,
		ownerLabel: (owner: string) => string = (o) => o,
	): BgTaskActionResult {
		const id = idRaw.trim();
		const task = this.tasks.get(id);
		if (!task) {
			return {
				ok: false,
				text: `Background task not found: "${id}" (run /ordon bg --plain to list tasks).`,
			};
		}
		const res = this.status(task.owner, id, tailLinesRaw);
		if (!res.ok) return res;
		const who = ownerLabel(task.owner);
		const lines = res.text.split("\n");
		lines.splice(1, 0, `Owner: ${who}`);
		return { ...res, text: lines.join("\n") };
	}

	/** Return all active (`running` + `queued`) tasks plus up to `maxCompleted` most recent completed tasks owned by `owner` (read-only). */
	recentViewsOf(owner: string, maxCompleted = 5): BgTaskView[] {
		const mine = [...this.tasks.values()].filter((t) => t.owner === owner);
		const running = mine
			.filter((t) => isBgTaskActiveStatus(t.status))
			.sort((a, b) => a.startedAt - b.startedAt);
		const finished = mine
			.filter((t) => !isBgTaskActiveStatus(t.status))
			.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
			.slice(0, Math.max(0, maxCompleted));
		return [...running, ...finished].map((t) => toView(t, this.gateQueue));
	}

	/** List active and recent background tasks scoped strictly to `owner`, refreshing live HEAD drift. */
	list(owner: string): BgTaskActionResult {
		const rank = (s: BgTaskStatus): number => (s === "running" ? 0 : s === "queued" ? 1 : 2);
		const mine = [...this.tasks.values()]
			.filter((t) => t.owner === owner)
			.sort((a, b) => {
				const dr = rank(a.status) - rank(b.status);
				if (dr !== 0) return dr;
				return b.startedAt - a.startedAt;
			});
		const runningIds = this.runningIdsOf(owner);
		if (mine.length === 0) {
			return { ok: true, text: "[BG TASKS]\nNo running or recent background tasks.", runningIds };
		}
		const now = Date.now();
		const runningOnly = mine.filter((t) => t.status === "running").length;
		const queuedOnly = mine.filter((t) => t.status === "queued").length;
		const activeSummary = queuedOnly > 0 ? `${runningOnly} running · ${queuedOnly} queued` : `${runningOnly} running`;
		const lines = [`[BG TASKS ${mine.length} · ${activeSummary}]`];
		for (const task of mine) {
			const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? now) - (task.enqueuedAt ?? task.startedAt)));
			const name = task.label ? `${task.label} (${clipText(task.command, 44, "…")})` : clipText(task.command, 56, "…");
			let gitNote = "";
			if (task.startCommit) {
				if (isBgTaskActiveStatus(task.status)) {
					gitNote = ` · @${task.startCommit}${task.taintedByMerge ? " (tainted)" : ""}`;
				} else {
					const live = captureBgGitSnapshotCached(task.dir, now);
					const cmp = live.isGit
						? compareBgGitCommits(task.dir, task.startFullCommit, live.fullCommit)
						: { ahead: task.aheadCommits, diverged: task.diverged === true };
					if (task.taintedByMerge) {
						gitNote = ` · @${task.startCommit} (tainted mid-run)`;
					} else if (live.isGit && live.commit && live.commit !== task.startCommit) {
						const delta = cmp.diverged ? "diverged" : `+${cmp.ahead ?? "?"} commits`;
						gitNote = ` · verified ${task.startCommit} (stale: HEAD ${live.commit}, ${delta})`;
					} else {
						const dirtySuffix =
							task.startDirty === true
								? " (dirty)"
								: task.startDirty === false
									? " (current)"
									: " (status unknown)";
						gitNote = ` · verified ${task.startCommit}${dirtySuffix}`;
					}
				}
			}
			const qPos = task.status === "queued" ? this.gateQueue?.queuePosition(bgGateQueueKey(task.id)) : undefined;
			const statusLabel = task.status === "queued" ? `queued${qPos !== undefined ? ` #${qPos}` : ""}` : task.status;
			const exitPart =
				isBgTaskActiveStatus(task.status)
					? ""
					: task.status === "cancelled" && task.cancelledReason
						? ` · ${task.cancelledReason}`
						: task.exitCode !== null && task.exitCode !== undefined
							? ` exit=${task.exitCode}`
							: "";
			lines.push(`- ${task.id} [${statusLabel}${exitPart} · ${elapsed}] ${task.dirLabel} · ${name}${gitNote}`);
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
		const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? Date.now()) - (task.enqueuedAt ?? task.startedAt)));
		const view = toView(task, this.gateQueue);
		const live = captureBgGitSnapshot(task.dir);
		const queueSuffix =
			view.status === "queued" && view.queuePosition !== undefined ? ` (#${view.queuePosition} in host execution queue)` : "";
		const lines: string[] = [
			`[BG TASK ${task.id}] status=${task.status}${queueSuffix}${task.exitCode !== undefined && task.exitCode !== null ? ` exit=${task.exitCode}` : ""} · ${elapsed}`,
			`Command: ${task.command}`,
			`Dir: ${task.dirLabel}${task.startBranch ? ` (${task.startBranch})` : ""}`,
			...(task.status === "cancelled" && task.cancelledReason ? [`Reason: ${task.cancelledReason}`] : []),
			...(task.status === "cancelled"
				? [
						`Started: ${formatBgTimeOfDay(task.startedAt)}`,
						...(task.finishedAt !== undefined ? [`Stopped: ${formatBgTimeOfDay(task.finishedAt)}`] : []),
					]
				: []),
		];

		backfillSettledLogTail(task);

		const summaryEntries = extractBgCheckSummary(task.summaryBuffer, task.exitCode);
		if (summaryEntries.length > 0) {
			lines.push("");
			lines.push(...formatSummaryTable(summaryEntries));
		}

		if (task.status === "failed" || task.status === "timed_out") {
			const failureLines = formatFailureItemsLines(task.failures.snapshot(BG_TASK_MAX_FAILURE_ITEMS));
			if (failureLines.length > 0) {
				lines.push("");
				lines.push(...failureLines);
			}
		}

		const commitLines = formatCommitVerificationLines(view, live);
		if (commitLines.length > 0) {
			lines.push("");
			lines.push(...commitLines);
		}

		let tail = task.tailLines.slice(-tailLimit).join("\n").trim();
		if (!tail && existsSync(task.logFile)) {
			const tailRead = readRegularFileTailSync(task.logFile, ROLLING_SUMMARY_MAX_CHARS);
			if (tailRead) {
				let rawText = tailRead.text;
				if (tailRead.truncated) {
					const nl = rawText.indexOf("\n");
					rawText = nl >= 0 ? rawText.slice(nl + 1) : "";
				}
				const raw = stripBgLogFraming(rawText, task.startedAt);
				tail = redactCommandSecrets(raw.slice(-tailLimit).join("\n")).trim();
			}
		}
		if (tail) {
			lines.push("");
			lines.push(`[tail ${tail.split("\n").length} line(s)]`);
			lines.push(clipText(tail, 4_000, "\n… (truncated; read full log)"));
		}
		lines.push(`Log: ${this.displayPath(task.logFile)}`);
		if (task.status === "running" || task.status === "queued") {
			lines.push(
				`(Still ${task.status} — results will be delivered automatically when finished; continue other work or call wait({ targets: ["${task.id}"] }) if you need to wait.)`,
			);
		}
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
		if (!isBgTaskActiveStatus(task.status)) {
			return {
				ok: false,
				text: `Background task ${id} is already ${task.status} (nothing to cancel).`,
				task: toView(task, this.gateQueue),
				runningIds: this.runningIdsOf(owner),
			};
		}
		if (task.status === "queued") {
			this.cancelQueuedTask(task, reason);
		} else {
			this.terminateTask(task, reason);
		}
		return {
			ok: true,
			text: `Cancelled background task ${id} (${clipText(task.label ?? task.command, 60, "…")}).`,
			task: toView(task, this.gateQueue),
			runningIds: this.runningIdsOf(owner),
		};
	}

	/** Cancel all active (`queued` + `running`) background tasks belonging to `owner` (e.g. when a member is fired/suspended or task cancelled). */
	cancelOwner(owner: string, reason: string): number {
		let count = 0;
		for (const task of this.tasks.values()) {
			if (task.owner === owner && isBgTaskActiveStatus(task.status)) {
				if (task.status === "queued") this.cancelQueuedTask(task, reason);
				else this.terminateTask(task, reason);
				count += 1;
			}
		}
		return count;
	}

	/** Cancel all active (`queued` + `running`) background tasks across all owners (pause, shutdown, stop). */
	cancelAll(reason: string, options?: { persist?: boolean }): number {
		if (options?.persist === false) this.persistenceDisabled = true;
		let count = 0;
		for (const task of this.tasks.values()) {
			if (isBgTaskActiveStatus(task.status)) {
				if (task.status === "queued") this.cancelQueuedTask(task, reason);
				else this.terminateTask(task, reason);
				count += 1;
			}
		}
		return count;
	}

	private cancelQueuedTask(task: InternalBgTask, reason: string): void {
		if (task.settled) return;
		const safeReason = redactCommandSecrets(reason);
		task.settled = true;
		task.status = "cancelled";
		task.cancelledReason = safeReason;
		task.finishedAt = Date.now();
		if (safeReason === RUNTIME_STOPPED_REASON) {
			task.interruptedPending = true;
		}
		if (task.queueAbort) {
			task.queueAbort.abort();
			task.queueAbort = undefined;
		}
		if (task.gatePermit) {
			task.gatePermit.release();
			task.gatePermit = undefined;
		}
		if (task.logFd !== undefined) {
			try {
				writeSync(
					task.logFd,
					`# bg_task ${task.id}\n# command: ${task.command}\n# cancelled while queued (${safeReason})\n`,
					null,
					"utf8",
				);
			} catch {
				// Best-effort log footer.
			}
			try {
				closeSync(task.logFd);
			} catch {
				// Ignore close error.
			}
			task.logFd = undefined;
		}
		this.pruneCompleted();
		this.persistTaskRecord(task, { bumpSeq: this.seq, preserveTerminalIfAlreadyCancelled: true });
		this.onChange?.();
	}

	private terminateTask(task: InternalBgTask, reason: string): void {
		const safeReason = redactCommandSecrets(reason);
		const cancelledAt = Date.now();
		task.status = "cancelled";
		task.cancelledReason = safeReason;
		if (safeReason === RUNTIME_STOPPED_REASON) {
			task.interruptedPending = true;
		}
		if (task.timeoutTimer) {
			clearTimeout(task.timeoutTimer);
			task.timeoutTimer = undefined;
		}
		this.recordOutputLine(task, `[ordon] bg_task cancelled (${safeReason}).`);
		// Persist synchronously before signaling the child (with `finishedAtFallback` so in-memory `task.finishedAt`
		// still waits for `finishTask()` to close `logFd`) so an immediate `/reload` sees the terminal record and
		// `[INTERRUPTED]` notice even before the old child emits `close`.
		this.persistTaskRecord(task, { bumpSeq: this.seq, finishedAtFallback: cancelledAt });
		const pid = task.pid;
		const child = task.child;
		killProcessGroup(pid, child);
		task.killFallbackTimer = setTimeout(() => {
			task.killFallbackTimer = undefined;
			if (killTargetStillAlive(pid, child)) forceKillProcessGroup(pid, child);
		}, 2_000);
		task.killFallbackTimer.unref();
		this.scheduleCloseFallback(task);
	}
}
