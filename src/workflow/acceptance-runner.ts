/**
 * Asynchronous host-side verification check runner, worktree content fingerprinting,
 * and live base-branch Drift computation for the configurable acceptance pipeline.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import type { AcceptanceCheckResult, TaskAcceptanceState } from "./acceptance.js";
import { extractBgCheckSummary } from "./bg-tasks.js";
import { clipText, redactCommandSecrets } from "./report.js";
import {
	findReusableVerificationPass,
	type WorktreeVerificationEntry,
} from "./verification.js";

const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;
const GIT_EXEC_TIMEOUT_MS = 10_000;
const MAX_FINGERPRINT_UNTRACKED_BYTES = 1024 * 1024;
const MAX_LOCKFILE_HASH_BYTES = 2 * 1024 * 1024;
const MAX_CHECK_LOG_BYTES = 1024 * 1024;
const MAX_SUMMARY_BUFFER_CHARS = 64 * 1024;
const ERROR_SNIPPET_MAX_CHARS = 280;

const LOCKFILE_CANDIDATES = [
	"package.json",
	"pnpm-lock.yaml",
	"package-lock.json",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"go.sum",
	"poetry.lock",
	"uv.lock",
] as const;

const STATE_PATHSPECS = [
	":(exclude).pi/steward",
	":(exclude).pi/steward/**",
	":(exclude).pi/steward-locks",
	":(exclude).pi/steward-locks/**",
	":(exclude).steward",
	":(exclude).steward/**",
];

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function runGitText(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): string | undefined {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: GIT_EXEC_TIMEOUT_MS,
			maxBuffer,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return undefined;
	}
}

/**
 * Compute a deterministic SHA-256 fingerprint for a worktree binding:
 * 1) HEAD SHA
 * 2) Staged diff (`git diff --cached`), unstaged diff (`git diff`), and `git status --porcelain=v1`
 * 3) Untracked file contents (sorted, bounded, symlink-safe)
 * 4) Dependency lockfiles / package manifest present in the worktree
 * 5) Runtime environment signature (`node`, `platform`, `arch`)
 */
export function computeWorktreeContentFingerprint(worktreePath: string): string | undefined {
	if (!existsSync(worktreePath)) return undefined;
	const head = runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
	if (!head) return undefined;
	const status = runGitText(worktreePath, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...STATE_PATHSPECS]);
	const stagedDiff = runGitText(worktreePath, ["diff", "--cached", "--", ...STATE_PATHSPECS]);
	const unstagedDiff = runGitText(worktreePath, ["diff", "--", ...STATE_PATHSPECS]);
	const untrackedRaw = runGitText(worktreePath, ["ls-files", "--others", "--exclude-standard", "--", ...STATE_PATHSPECS]);

	const hash = createHash("sha256");
	hash.update(`ENV:${process.version}:${process.platform}:${process.arch}\n`);
	hash.update(`HEAD:${head}\n`);
	hash.update(`STATUS:${status ?? ""}\n`);
	hash.update(`STAGED:${stagedDiff ?? ""}\n`);
	hash.update(`UNSTAGED:${unstagedDiff ?? ""}\n`);

	const canonicalRoot = resolve(worktreePath);
	for (const lockName of LOCKFILE_CANDIDATES) {
		const abs = resolve(canonicalRoot, lockName);
		if (!abs.startsWith(`${canonicalRoot}/`)) continue;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			hash.update(`LOCK:${lockName}:${st.size}\n`);
			if (st.size > 0 && st.size <= MAX_LOCKFILE_HASH_BYTES) {
				hash.update(readFileSync(abs));
			} else if (st.size > MAX_LOCKFILE_HASH_BYTES) {
				hash.update(`MTIME:${Math.floor(st.mtimeMs)}\n`);
			}
		} catch {
			// Lockfile absent or unreadable.
		}
	}

	if (untrackedRaw) {
		const untrackedFiles = untrackedRaw
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean)
			.sort();
		let remaining = MAX_FINGERPRINT_UNTRACKED_BYTES;
		for (const rel of untrackedFiles) {
			hash.update(`UNTRACKED:${rel}\n`);
			const abs = resolve(canonicalRoot, rel);
			if (!abs.startsWith(`${canonicalRoot}/`)) continue;
			try {
				const st = lstatSync(abs);
				if (st.isSymbolicLink()) {
					hash.update("SYMLINK\n");
					continue;
				}
				if (!st.isFile()) continue;
				hash.update(`SIZE:${st.size}\n`);
				if (remaining > 0 && st.size > 0) {
					const bytes = readFileSync(abs);
					const slice = bytes.length > remaining ? bytes.subarray(0, remaining) : bytes;
					hash.update(slice);
					remaining -= slice.length;
				}
			} catch {
				// Best effort: skip unreadable ephemeral file.
			}
		}
	}

	return hash.digest("hex");
}

function hashWorktreeContent(worktreePath: string): string | undefined {
	return computeWorktreeContentFingerprint(worktreePath);
}

export interface WorktreeFingerprintSnapshot {
	contentFingerprint?: string;
	baseHeadSha?: string;
	baseBranch?: string;
}

/**
 * Capture a deterministic snapshot of the frozen worktree's content + target base branch HEAD
 * at `deliver` time so Drift can be reported accurately when the `[ACCEPT]` card is emitted.
 */
export function captureWorktreeFingerprint(
	worktreePath: string | undefined,
	targetDir: string,
	baseBranch?: string,
): WorktreeFingerprintSnapshot {
	const resolvedBranch =
		baseBranch?.trim() || runGitText(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
	const baseRef = resolvedBranch && resolvedBranch !== "HEAD" ? resolvedBranch : "HEAD";
	const baseHeadSha = runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim();
	const contentFingerprint = worktreePath ? hashWorktreeContent(worktreePath) : undefined;
	return {
		...(contentFingerprint ? { contentFingerprint } : {}),
		...(baseHeadSha ? { baseHeadSha } : {}),
		...(resolvedBranch && resolvedBranch !== "HEAD" ? { baseBranch: resolvedBranch } : {}),
	};
}

/**
 * Compute live Drift relative to the snapshot captured at `deliver` time:
 * - how many commits the target base branch has moved ahead (or diverged),
 * - and whether the frozen worktree's content fingerprint changed since `deliver`.
 */
export function computeWorktreeDrift(
	worktreePath: string | undefined,
	targetDir: string,
	state: Pick<TaskAcceptanceState, "contentFingerprint" | "baseHeadSha" | "baseBranch">,
): string {
	const parts: string[] = [];
	const baseRef = state.baseBranch || "HEAD";
	if (state.baseHeadSha) {
		const currentHead = runGitText(targetDir, ["rev-parse", "--verify", baseRef])?.trim();
		if (currentHead && currentHead !== state.baseHeadSha) {
			let isAncestor = false;
			try {
				execFileSync("git", ["merge-base", "--is-ancestor", state.baseHeadSha, currentHead], {
					cwd: targetDir,
					timeout: GIT_EXEC_TIMEOUT_MS,
					stdio: ["ignore", "ignore", "ignore"],
				});
				isAncestor = true;
			} catch {
				isAncestor = false;
			}
			if (isAncestor) {
				const countText = runGitText(targetDir, ["rev-list", "--count", `${state.baseHeadSha}..${currentHead}`])?.trim();
				const count = Number.parseInt(countText ?? "", 10);
				if (Number.isFinite(count) && count > 0) {
					parts.push(`+${count} commit${count === 1 ? "" : "s"} on ${baseRef}`);
				} else {
					parts.push(`base updated (${baseRef})`);
				}
			} else {
				parts.push(`diverged on ${baseRef}`);
			}
		}
	}

	if (worktreePath && state.contentFingerprint && existsSync(worktreePath)) {
		const liveFingerprint = hashWorktreeContent(worktreePath);
		if (liveFingerprint && liveFingerprint !== state.contentFingerprint) {
			parts.push("worktree modified after deliver");
		}
	}

	return parts.length > 0 ? parts.join("; ") : "none";
}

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

function extractErrorSnippet(rawOutput: string, exitCode: number | null, timedOut: boolean): string {
	if (timedOut) return "check timed out";
	const clean = rawOutput.replace(ANSI_ESCAPE_RE, "");
	const lines = clean
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length === 0) {
		return `exited with code ${exitCode ?? "?"}`;
	}
	const salient =
		lines.find((l) => /\berror\b|\bFAIL\b|\bAssertionError\b|TS\d+:|SyntaxError|TypeError|ReferenceError/i.test(l)) ??
		lines[lines.length - 1]!;
	return clipText(redactCommandSecrets(salient), ERROR_SNIPPET_MAX_CHARS);
}

function safeFileSegment(raw: string): string {
	return raw.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "task";
}

export interface RunAcceptanceChecksOptions {
	paths: StewardPaths;
	taskId: string;
	version: number;
	owner: string;
	cwd: string;
	checks: readonly string[];
	timeoutMs?: number;
	/** Live SHA-256 worktree content fingerprint used to reuse already-verified passes without re-running identical checks. */
	liveFingerprint?: string;
	/** Previously observed trustworthy verification entries for this task's worktree. */
	reusableEntries?: readonly WorktreeVerificationEntry[];
	/** Optional callback invoked after each freshly executed check finishes (used to populate the shared verification ledger). */
	onCheckCompleted?: (result: AcceptanceCheckResult) => void;
}

export interface RunAcceptanceChecksResult {
	aborted: boolean;
	ok: boolean;
	results: AcceptanceCheckResult[];
	firstFailure?: AcceptanceCheckResult;
}

interface ActiveAcceptanceRun {
	controller: AbortController;
	owner: string;
	activePid?: number;
}

/**
 * Manages asynchronous acceptance check runs owned by `StewardRuntime`.
 * Supports cancellation on rework / finish / pause / shutdown and exposes running state for `wait()`.
 */
export class AcceptanceRunner {
	private readonly active = new Map<string, ActiveAcceptanceRun>();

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
	}

	async runChecks(options: RunAcceptanceChecksOptions): Promise<RunAcceptanceChecksResult> {
		this.cancel(options.taskId);
		const controller = new AbortController();
		const entry: ActiveAcceptanceRun = { controller, owner: options.owner };
		this.active.set(options.taskId, entry);

		const results: AcceptanceCheckResult[] = [];
		const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
		const logDir = join(options.paths.logs, "acceptance");
		try {
			mkdirSync(logDir, { recursive: true });
		} catch {
			// Best effort; individual check still runs even if log dir cannot be created.
		}

		try {
			for (const [idx, command] of options.checks.entries()) {
				if (controller.signal.aborted) {
					return { aborted: true, ok: false, results };
				}
				const reusable = findReusableVerificationPass(options.reusableEntries, command, options.liveFingerprint, ".");
				if (reusable) {
					results.push({
						command: redactCommandSecrets(command),
						ok: true,
						exitCode: 0,
						durationMs: 0,
						...(reusable.summary?.length ? { summary: reusable.summary } : {}),
						cached: true,
						cachedFrom: reusable.source,
						cachedAt: reusable.at,
					});
					continue;
				}
				const logFileName = `${safeFileSegment(options.taskId)}-v${options.version}-check${idx + 1}.log`;
				const logAbsPath = join(logDir, logFileName);
				const logRelPath = relative(options.paths.projectRoot, logAbsPath).replace(/\\/g, "/");
				const result = await this.runSingleCheck(entry, command, options.cwd, logAbsPath, logRelPath, timeoutMs);
				if (controller.signal.aborted) {
					return { aborted: true, ok: false, results };
				}
				results.push(result);
				options.onCheckCompleted?.(result);
				if (!result.ok) {
					return { aborted: false, ok: false, results, firstFailure: result };
				}
			}
			return { aborted: false, ok: true, results };
		} finally {
			if (this.active.get(options.taskId) === entry) {
				this.active.delete(options.taskId);
			}
		}
	}

	private runSingleCheck(
		run: ActiveAcceptanceRun,
		command: string,
		cwd: string,
		logAbsPath: string,
		logRelPath: string,
		timeoutMs: number,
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
			let timedOut = false;
			let settled = false;

			const child = spawn("bash", ["-lc", command], {
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					GIT_EDITOR: "true",
					GIT_SEQUENCE_EDITOR: "true",
					GIT_TERMINAL_PROMPT: "0",
					CI: process.env.CI ?? "1",
				},
			});
			run.activePid = child.pid;

			const appendChunk = (chunk: Buffer | string): void => {
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				const redacted = redactCommandSecrets(text);
				outputBuffer += redacted;
				if (outputBuffer.length > MAX_SUMMARY_BUFFER_CHARS) {
					outputBuffer = outputBuffer.slice(-MAX_SUMMARY_BUFFER_CHARS);
				}
				if (logFd !== undefined && !logTruncated) {
					const buf = Buffer.from(redacted, "utf8");
					if (logBytes + buf.length <= MAX_CHECK_LOG_BYTES) {
						try {
							writeSync(logFd, buf);
							logBytes += buf.length;
						} catch {
							logTruncated = true;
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
					}
				}
			};

			child.stdout?.on("data", appendChunk);
			child.stderr?.on("data", appendChunk);

			const finalize = (exitCode: number | null, spawnErr?: Error): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				run.controller.signal.removeEventListener("abort", onAbort);
				if (run.activePid === child.pid) run.activePid = undefined;
				if (spawnErr) {
					appendChunk(`\n[spawn error] ${spawnErr.message}\n`);
				}
				closeLog();
				const durationMs = Math.max(0, Date.now() - startedAt);
				const ok = !timedOut && !spawnErr && !run.controller.signal.aborted && exitCode === 0;
				const summary = extractBgCheckSummary(`${command}\n${outputBuffer}`, exitCode);
				resolveResult({
					command: redactCommandSecrets(command),
					ok,
					exitCode,
					durationMs,
					...(summary.length > 0 ? { summary } : {}),
					...(!ok ? { errorSnippet: extractErrorSnippet(outputBuffer, exitCode, timedOut) } : {}),
					...(existsSync(logAbsPath) ? { logPath: logRelPath } : {}),
				});
			};

			const onAbort = (): void => {
				killProcessGroup(child.pid);
				finalize(null);
			};
			if (run.controller.signal.aborted) {
				onAbort();
				return;
			}
			run.controller.signal.addEventListener("abort", onAbort, { once: true });

			const timer = setTimeout(() => {
				timedOut = true;
				killProcessGroup(child.pid);
			}, timeoutMs);
			timer.unref();

			child.on("error", (err) => finalize(null, err));
			child.on("close", (code) => finalize(code));
		});
	}
}
