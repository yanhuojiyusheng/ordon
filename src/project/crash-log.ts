/**
 * Global crash log (default `~/.pi/steward/logs/crash.log`).
 *
 * Runtime dependencies are only `node:*` plus the equally strip-types-safe `lock.ts` and `workflow/report.ts`: those are
 * imported with a `.ts` suffix so `src/rack/rack.ts` resolves them when run directly under Node
 * `--experimental-strip-types`; `tsc` rewrites the specifiers to `.js` via `rewriteRelativeImportExtensions`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { clipText, redactCommandSecrets, trimHighSurrogateTail, trimLowSurrogateHead } from "../workflow/report.ts";
import { pickLang, type StewardLanguage } from "../i18n/index.ts";
import { tryFileLock } from "./lock.ts";

/** Cap for a single crash log (default 2 MiB); once exceeded it rotates to `crash.log.1`, keeping at most two files. */
export const DEFAULT_MAX_CRASH_LOG_BYTES = 2 * 1024 * 1024;
/** Max characters of detail (stderr / stack) attached to one log entry. */
export const DEFAULT_MAX_DETAIL_CHARS = 16 * 1024;
/** Max characters of the summary error headline returned to the front end/panel. */
const MAX_HEADLINE_CHARS = 180;

export interface CrashLogEntry {
	/** Event source tag, e.g. `rack-exit` / `rack-uncaught` / `rack-respawn-exhausted` / `runtime`. */
	source: string;
	/** Short one-line summary. */
	summary: string;
	/** Owning project directory (if any). */
	cwd?: string;
	/** Rack instance name (if any). */
	rack?: string;
	/** Affected members (if any). */
	members?: readonly string[];
	/** Child process exit code (if any). */
	exitCode?: number | null;
	/** Child process termination signal (if any). */
	signal?: NodeJS.Signals | null;
	/** Raw stderr or extra context. */
	detail?: string;
	/** Captured exception object (stack / message extracted automatically). */
	error?: unknown;
	/** UI language: chooses the language of the head/tail truncation marker; defaults to en. */
	lang?: StewardLanguage;
}

/**
 * Global crash log path (default `~/.pi/steward/logs/crash.log`).
 * `PI_STEWARD_CRASH_LOG` can override the path; empty or `"none"` disables writing (used for test isolation).
 */
export function globalCrashLogPath(): string | undefined {
	const override = process.env.PI_STEWARD_CRASH_LOG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), ".pi/steward", "logs", "crash.log");
}

/** Turn any thrown value into stack text suitable for the log. */
export function formatErrorDetail(error: unknown): string {
	if (error instanceof Error) {
		return error.stack?.trim() || `${error.name}: ${error.message}`;
	}
	if (typeof error === "string") return error.trim();
	try {
		const json = JSON.stringify(error);
		if (typeof json === "string") return json;
		// JSON.stringify returns undefined for Symbol, function, undefined, and objects whose toJSON returns undefined:
		// falling through to String() keeps formatErrorDetail's contract (always string) so crash-log writes cannot throw.
	} catch {
		// BigInt, circular structures, or a throwing toJSON: fall through to String().
	}
	try {
		return String(error);
	} catch {
		return "[unserializable value]";
	}
}

/**
 * Extract the most important error line from child `stderr`, used to build the task failure receipt and status summary.
 *
 * Prefer common JS/Node exception headers (e.g. `SyntaxError [ERR_...]: ...`, `TypeError: ...`, `Error: ...`); if none
 * match, fall back to the first non-empty line that is neither a pure stack frame nor a caret marker.
 *
 * Redacted at the exit: the headline is concatenated into the crash summary → `failAll(reason)` → task failure body and
 * the report `error` section (two permanent on-disk surfaces), so `Authorization: Bearer …` / `api_key=…` carried in
 * stderr must be masked at the source; context and the real error reason are kept verbatim.
 */
export function extractErrorHeadline(stderr: string): string | undefined {
	const lines = stderr
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;

	const errorPattern = /\b(SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError|Error)\b(?:\s*\[[^\]]+\])?:|ERR_[A-Z0-9_]+|FATAL ERROR/i;
	const matched = lines.find((line) => errorPattern.test(line));
	const chosen = matched ?? lines.find((line) => !/^at\s+/.test(line) && !/^[~^]+$/.test(line) && !/^Node\.js\s+v/i.test(line)) ?? lines[0]!;
	return clipText(redactCommandSecrets(chosen), MAX_HEADLINE_CHARS);
}

function clipDetail(text: string, lang?: StewardLanguage): string {
	if (text.length <= DEFAULT_MAX_DETAIL_CHARS) return text;
	const headLen = 4096;
	const tailLen = DEFAULT_MAX_DETAIL_CHARS - headLen - 64;
	// Both head and tail cut points can split a surrogate pair: drop a lone high surrogate from the first slice and a
	// lone low surrogate from the tail slice; the budget and the omission marker stay unchanged.
	const head = trimHighSurrogateTail(text.slice(0, headLen));
	const tail = trimLowSurrogateHead(text.slice(text.length - tailLen));
	// When both slices are trimmed, one character less is kept on each side; the omission count is recomputed from the
	// actual kept lengths so it is never under-reported.
	const omitted = text.length - head.length - tail.length;
	const marker = pickLang(lang, {
		en: `... [${omitted} chars omitted] ...`,
		zh: `... [省略 ${omitted} 字符] ...`,
	});
	return `${head}\n${marker}\n${tail}`;
}

/**
 * Run everything through M13 redaction before it hits disk (reusing the rule set in `workflow/report.ts`, no parallel
 * implementation).
 *
 * The crash log is the project's only cross-session permanent error-diagnosis channel: `detail` is raw child stderr,
 * and `summary`/`error` often carry spawn/request failure reason strings; all three may contain
 * `Authorization: Bearer …`, `api_key=…`, `--password …`. Only the credential values are masked: error reasons and
 * stack frames stay verbatim so the failure is still diagnosable.
 */
function redact(text: string): string {
	return redactCommandSecrets(text);
}

function formatBlock(entry: CrashLogEntry): string {
	const header = `===== ${new Date().toISOString()} [${entry.source}] pid=${process.pid} =====`;
	const meta: string[] = [];
	if (entry.cwd) meta.push(`cwd: ${entry.cwd}`);
	if (entry.rack) meta.push(`rack: ${entry.rack}`);
	if (entry.members && entry.members.length > 0) meta.push(`members: ${entry.members.join(", ")}`);
	if (entry.exitCode !== undefined || entry.signal !== undefined) {
		meta.push(`exit: code=${entry.exitCode ?? "null"} signal=${entry.signal ?? "null"}`);
	}
	meta.push(`summary: ${redact(entry.summary)}`);

	const detailParts: string[] = [];
	const detailText = entry.detail?.trim() ? redact(entry.detail.trim()) : "";
	if (detailText) detailParts.push(detailText);
	if (entry.error !== undefined) {
		const errText = redact(formatErrorDetail(entry.error));
		if (errText && !detailText.includes(errText)) detailParts.push(errText);
	}

	const lines = [header, ...meta];
	if (detailParts.length > 0) {
		lines.push("--- detail ---", clipDetail(detailParts.join("\n\n"), entry.lang));
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

/**
 * Append one crash log entry.
 *
 * The rotation stat/rename and the append share one short lock (`<file>.lock`, see `tryFileLock`): otherwise two
 * interleaved processes would let the later rename overwrite the `.1` the earlier one just wrote, losing the older
 * history entirely. When the lock is busy (`tryFileLock` returns `undefined`) it degrades to append-only without
 * rotation for this entry: better to let the main file grow one more round than lose the entry. Write failures are
 * swallowed silently (never thrown, to avoid a second crash); on success it returns the log path written.
 */
export function appendCrashLog(
	entry: CrashLogEntry,
	opts: { path?: string; maxBytes?: number } = {},
): string | undefined {
	const file = opts.path ?? globalCrashLogPath();
	if (!file) return undefined;
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CRASH_LOG_BYTES;
	try {
		mkdirSync(dirname(file), { recursive: true });
		const block = formatBlock(entry);
		// Rotation happens only while holding the lock: when the lock is unavailable (held elsewhere / broken path) there
		// is no mutual exclusion, so the degraded path only appends, never rotates — the main file may grow, but `.1`
		// history is never overwritten and this entry is never lost.
		const appendOnly = (): void => {
			appendFileSync(file, block, "utf8");
		};
		const rotateThenAppend = (): void => {
			if (existsSync(file)) {
				try {
					if (statSync(file).size >= maxBytes) {
						renameSync(file, `${file}.1`);
					}
				} catch {
					// A rotation failure must not block the append.
				}
			}
			appendOnly();
		};
		// `entered` records "the lock callback ran"; `wrote` records "one entry was really written": kept separate so a
		// append failure inside the callback is not reported as success (the baseline returns undefined for the same input).
		let entered = false;
		let wrote = false;
		try {
			const locked = tryFileLock(`${file}.lock`, () => {
				entered = true;
				rotateThenAppend();
				wrote = true;
				return true;
			});
			// The lock was busy, so the callback never ran: degrade to append-only (no rotation), then report the real result.
			if (locked === undefined && !entered) {
				appendOnly();
				wrote = true;
			}
		} catch {
			// The lock path itself is unusable (directory, leftover non-sqlite content, filesystem without lock support) and
			// the callback did not run: degrade to an unlocked append; never drop this entry just because no lock was taken.
			if (!entered) {
				appendOnly();
				wrote = true;
			}
			// The callback ran but threw: fall through to the unified undefined return, matching the baseline, with no
			// compensation and no rewrite.
		}
		return wrote ? file : undefined;
	} catch {
		return undefined;
	}
}

/** Read the last N lines of the global crash log for `/steward logs`. */
export function readCrashLogTail(
	maxLines = 60,
	pathOverride?: string,
): { path: string | undefined; text: string } {
	const file = pathOverride ?? globalCrashLogPath();
	if (!file) return { path: undefined, text: "" };
	if (!existsSync(file)) return { path: file, text: "" };
	try {
		const raw = readFileSync(file, "utf8").trimEnd();
		if (!raw) return { path: file, text: "" };
		const lines = raw.split(/\r?\n/);
		const tail = lines.slice(-Math.max(1, maxLines)).join("\n");
		return { path: file, text: tail };
	} catch {
		return { path: file, text: "" };
	}
}

/** Clear the crash log (including the rotated backup `.1`). */
export function clearCrashLog(pathOverride?: string): string | undefined {
	const file = pathOverride ?? globalCrashLogPath();
	if (!file) return undefined;
	let removed = false;
	for (const candidate of [file, `${file}.1`]) {
		try {
			if (existsSync(candidate)) {
				rmSync(candidate, { force: true });
				removed = true;
			}
		} catch {
			// Ignore per-file deletion failures.
		}
	}
	return removed ? file : undefined;
}
