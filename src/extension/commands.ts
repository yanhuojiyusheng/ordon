import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	configLockPath,
	findShadowedConfigKeys,
	flattenConfigPatchKeys,
	loadConfigForScope,
	resolveConfigScopePath,
	resolveNewTeamSeedConfig,
	seedNewTeamConfig,
	type ConfigPatch,
	type ConfigScope,
	type TeamConfigSeedSource,
} from "../project/config.js";
import {
	assertNamedTeam,
	createTeamDir,
	DEFAULT_TEAM,
	deleteTeamState,
	listTeamNames,
	normalizeTeamName,
	projectSandboxCacheDir,
	projectTmpDirs,
	ordonPaths,
	teamExists,
	wipeOrdonState,
	worktreeArtifacts,
	writeActiveTeam,
} from "../project/paths.js";
import { withFileLock } from "../project/lock.js";
import { readRegularFileDetailedSync } from "../workflow/safe-read-file.js";
import { clearProjectSandboxCacheDir, clearProjectTmpDir } from "../project/tmp-cleanup.js";
import { pickLang, type OrdonLanguage } from "../i18n/index.js";
import { departmentLabel, numberedRoster } from "../team/department.js";
import { loadTeam, writeJsonAtomic } from "../team/team.js";
import { DEFAULT_CONFIG, type Role, type OrdonConfig } from "../team/types.js";
import { withDialogGuard } from "../tui/dialog.js";
import { sanitizeCellText } from "../tui/view/canvas.js";
import {
	formatSettingsSummary,
	openOrdonSettingsDialog,
	parseSettingCliAssignment,
	scopeShortLabel,
	type AvailableModelOption,
	type AvailableSkillOption,
	type OrdonSettingsBridge,
} from "../tui/settings.js";
import { formatShadowedConfigSummary, SETTINGS_SCOPE_COMPARE_KEYS } from "../tui/settings/format.js";
import type { MessageZh } from "../workflow/message-zh.js";

/**
 * Per-line sanitization for the notify sink (`ctx.ui.notify`): the TUI renders the body as plain text (ThemedText) and RPC forwards
 * it as a JSON notification, neither of which processes terminal escapes, so a forged team.json or a model-authored field must
 * never reach them raw. Sanitizing line by line keeps intentional layout newlines; sanitizeCellText on the whole block would eat them.
 */
export function sanitizeNotifyText(text: string): string {
	return text
		.split("\n")
		// Tab is indentation (`/ordon worktree show` prints diff lines with tabs, so "column 2 of the line" must stay decidable after
		// the text reaches the plain-text sink): `replaceControlCharacters` would flatten it to a single space, so expand it to two
		// spaces first and sanitize the expanded line. Two is the width `\t` occupies for the ASCII diff indentation we forward.
		.map((line) => sanitizeCellText(line.replaceAll("\t", "  ")))
		.join("\n");
}

/** The extension's single notify choke point: every `ctx.ui.notify` call goes through here (see `sanitizeNotifyText`). */
function notify(ctx: OrdonCommandDeps["ctx"], text: string, level: "info" | "warning" | "error" = "info"): void {
	ctx.ui.notify(sanitizeNotifyText(text), level);
}
import type { OrdonRuntime } from "../workflow/runtime.js";
import {
	formatEnvironmentReadinessReport,
	inspectEnvironmentReadiness,
	type EnvDoctorReport,
} from "../workflow/env-doctor.js";
import { formatStateReconcileReport } from "../workflow/state-reconcile.js";
import { workflowWorktreeOwnershipBlockReason } from "../workflow/graph-store.js";
import { readTasks } from "../workflow/task-journal.js";
import {
	inspectWorktreeDeliveryState,
	loadWorktreesDetailed,
	pruneStaleWorktreeArtifactsDetailed,
	pruneStaleWorktreeLocks,
	pruneTeamOrphanBranches,
	removeWorktree,
	resolveMergeTarget,
	type WorktreeProbeFailure,
} from "../workflow/worktree.js";
import type { OrdonCommandDeps } from "./ordon.js";

/** Command-layer copy: one variant per current UI language; the zh side keeps its existing Chinese verbatim and en is the default. */
function tr(lang: OrdonLanguage, en: string, zh: string): string {
	return pickLang(lang, { en, zh });
}

/** One failure per line, keeping the subject prefix so a probe failure is attributable instead of looking like a generic cleanup error. */
function formatProbeFailureDetails(lang: OrdonLanguage, failures: WorktreeProbeFailure[]): string {
	return failures
		.map((failure) => tr(
			lang,
			`${failure.subject ? `${failure.subject}: ` : ""}${failure.detail}`,
			`${failure.subject ? `${failure.subject}：` : ""}${failure.detailZh ?? failure.detail}`,
		))
		.join("\n");
}

/** Command echo copy: when the backend receipt carries `messageZh` (the human-facing Chinese source), the zh UI echoes it verbatim; en (or a receipt without it) echoes `message`.
 * `messageZh` may only be read on the command path: the tool `execute()` path already strips it via `stripMessageZh`. */
function humanText(lang: OrdonLanguage, res: { message: string } & MessageZh): string {
	return pickLang(lang, { en: res.message, zh: res.messageZh ?? res.message });
}

/** Current UI language (en when unset); computed per call so hot switches apply immediately, never cached. */
function langOf(deps: OrdonCommandDeps): OrdonLanguage {
	// A fixture may have no config field at all (command-path-only tests), so fullConfigOf cannot be fed directly.
	const cfg: { language?: OrdonLanguage } | undefined = deps.runtime.config;
	return cfg?.language === "zh" ? "zh" : "en";
}

/** Usage text for `/ordon hire`: **the single copy**, shared by the command entry and the argument errors (do not write it again in ordon.ts). */
const HIRE_USAGE_ZH =
	'用法：/ordon hire <name>[:codename] ... [--部门 d | --部门 "带空格的名称"]（成员参数一律写在 --部门 之前：裸写与等号形式都不认后面的游离词；带空格的部门名请用引号）';

/** hire usage (bilingual). CLI paths always pass the current language explicitly. */
export function hireUsage(lang: OrdonLanguage = "en"): string {
	return pickLang(lang, {
		en: 'Usage: /ordon hire <name>[:codename] ... [--dept d | --dept "name with spaces"] (member args go before --dept: bare and `=` forms reject any trailing word; quote department names that contain spaces)',
		zh: HIRE_USAGE_ZH,
	});
}

/** Readable error for malformed command-line arguments: callers wrap it in notify instead of reporting a hire failure. */
export class HireArgsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HireArgsError";
	}
}

/** Argument syntax error for department commands (unclosed quote, whitespace-only quote, stray words after the closing quote).
 * Kept apart from `HireArgsError`: hire copy carries the full usage text, while department usage copy lives in each handler. */
export class DeptArgsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeptArgsError";
	}
}

/**
 * Reads one possibly space-bearing department name from `args[start]` (read-only, writing no state).
 *
 * `parseOrdonCommand()` splits on whitespace and **does not strip quotes for the user**, so a quoted two-word name
 * arrives as two tokens (an opening quote glued to the first word and a closing quote glued to the second). This joins
 * the tokens back under the quotes; the bare spelling takes only this one token (department commands carry further
 * arguments in the same segment, so it must not over-consume).
 *
 * The returned `next` is the index of the first **unconsumed** token after this argument; callers use it to read the note or member names.
 * Syntax errors always throw `DeptArgsError`: such input must never be looked up in the roster as a department name, let alone trigger a write.
 */
function readQuotedToken(
	flag: string,
	args: readonly string[],
	start: number,
	lang: OrdonLanguage,
	kind: "department" | "member",
): { value: string; next: number; quoted: boolean } {
	const head = args[start] ?? "";
	const quote = head[0] === '"' || head[0] === "'" ? head[0] : "";
	const done = (value: string, next: number): { value: string; next: number; quoted: boolean } => {
		const trimmed = value.trim();
		if (!trimmed) {
			throw new DeptArgsError(
				kind === "department"
					? tr(lang, `${flag}: the quoted name is blank; a department name cannot be empty`, `${flag} 的引号里只有空白，部门名不能是空的`)
					: tr(lang, `${flag}: the quoted name is blank; a member name cannot be empty`, `${flag} 的引号里只有空白，成员名不能是空的`),
			);
		}
		return { value: trimmed, next, quoted: true };
	};
	if (!quote) return { value: head.trim(), next: start + 1, quoted: false };
	// The whole name sits in this single token (the quoted-name case).
	const inline = head.slice(1);
	if (inline.endsWith(quote)) return done(inline.slice(0, -1), start + 1);
	const parts = [inline];
	for (let j = start + 1; j < args.length; j++) {
		const raw = args[j] ?? "";
		if (raw.endsWith(quote)) return done([...parts, raw.slice(0, -1)].join(" "), j + 1);
		parts.push(raw);
	}
	throw new DeptArgsError(tr(lang, `${flag}: unclosed quote`, `${flag} 的引号没有闭合`));
}

export function readQuotedDeptName(
	flag: string,
	args: readonly string[],
	start: number,
	lang: OrdonLanguage = "zh",
): { value: string; next: number; quoted: boolean } {
	return readQuotedToken(flag, args, start, lang, "department");
}

/** Reads one possibly space-bearing member name/codename token from `args[start]` (same quoting rules as readQuotedDeptName). */
export function readQuotedMemberName(
	flag: string,
	args: readonly string[],
	start: number,
	lang: OrdonLanguage = "zh",
): { value: string; next: number; quoted: boolean } {
	return readQuotedToken(flag, args, start, lang, "member");
}

/** Structural roster row needed to resolve member names/codenames while parsing CLI member arguments. */
export interface MemberArgRosterRow {
	name: string;
	codename: string;
}

/** Read CLI roster rows without turning an unreadable team.json into an early command-handler throw. */
export function cliMemberRows<T extends MemberArgRosterRow>(runtime: { lines?: () => readonly T[] } | undefined): T[] {
	try {
		return [...(runtime?.lines?.() ?? [])];
	} catch {
		return [];
	}
}

/** Quote-syntax error while parsing member/codename arguments. */
export class MemberArgsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MemberArgsError";
	}
}

/** One quote-aware argument token over whitespace-normalized command text. */
export interface QuotedArgToken {
	value: string;
	quoted: boolean;
	/** Character offset in the source string where the token starts. */
	start: number;
	/** Character offset in the source string just past the token. */
	end: number;
}

/**
 * Split `raw` into whitespace-separated tokens while honoring matching single/double quotes that may span tokens
 * (`"Ada Lovelace"` arrives from parseOrdonCommand as `'"Ada' 'Lovelace"'`). `start`/`end` are character offsets in `raw`
 * so callers can keep free-text instructions verbatim. Unclosed quotes or trailing junk after a closing quote throw MemberArgsError.
 */
export function scanQuotedArgs(raw: string, lang: OrdonLanguage = "en"): QuotedArgToken[] {
	const tokens: QuotedArgToken[] = [];
	let i = 0;
	while (i < raw.length) {
		while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
		if (i >= raw.length) break;
		const start = i;
		const quote = raw[i] === '"' || raw[i] === "'" ? raw[i]! : "";
		if (!quote) {
			while (i < raw.length && !/\s/.test(raw[i]!)) i += 1;
			tokens.push({ value: raw.slice(start, i), quoted: false, start, end: i });
			continue;
		}
		i += 1;
		let value = "";
		let closed = false;
		while (i < raw.length) {
			if (raw[i] === quote) {
				closed = true;
				i += 1;
				break;
			}
			value += raw[i]!;
			i += 1;
		}
		if (!closed) throw new MemberArgsError(tr(lang, "unclosed quote in member arguments", "成员参数里的引号没有闭合"));
		if (i < raw.length && !/\s/.test(raw[i]!)) {
			throw new MemberArgsError(
				tr(
					lang,
					`unexpected characters after the closing quote: ${JSON.stringify(raw.slice(start, i + 1))}`,
					`引号闭合后还有多余字符：${JSON.stringify(raw.slice(start, i + 1))}`,
				),
			);
		}
		tokens.push({ value, quoted: true, start, end: i });
	}
	return tokens;
}

/** An existing member whose name/codename contains whitespace and equals `text` (an unquoted token span could be that one member). */
function normalizeMemberLabel(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

/** Resolve an existing member row from exact name/codename first, then whitespace-normalized name/codename. */
export function findMemberIdentifier(rows: readonly MemberArgRosterRow[], text: string): MemberArgRosterRow | undefined {
	const clean = text.trim();
	if (!clean) return undefined;
	const exactName = rows.find((row) => row.name === clean);
	if (exactName) return exactName;
	const exactCode = rows.filter((row) => row.codename === clean);
	if (exactCode.length === 1) return exactCode[0];
	if (exactCode.length > 1) return undefined;
	const normalized = normalizeMemberLabel(clean);
	const fuzzy = rows.filter(
		(row) => normalizeMemberLabel(row.name) === normalized || normalizeMemberLabel(row.codename) === normalized,
	);
	return fuzzy.length === 1 ? fuzzy[0] : undefined;
}

/** Resolve a CLI member identifier to the stable internal name (exact name/codename first, then whitespace-normalized codename). */
export function resolveMemberIdentifier(rows: readonly MemberArgRosterRow[], text: string): string {
	return findMemberIdentifier(rows, text)?.name ?? text.trim();
}

/** An existing member whose name/codename contains whitespace and matches `text` after whitespace normalization. */
function findSpaceContainingMemberRow(rows: readonly MemberArgRosterRow[], text: string): MemberArgRosterRow | undefined {
	const clean = normalizeMemberLabel(text);
	if (!clean || !clean.includes(" ")) return undefined;
	return rows.find(
		(row) => normalizeMemberLabel(row.name) === clean || normalizeMemberLabel(row.codename) === clean,
	);
}

/** Unwrap one fully quoted argument (e.g. `"Ada Lovelace"`), leaving unquoted text untouched. */
export function unquoteSingleArg(
	raw: string,
	lang: OrdonLanguage = "en",
): { ok: true; value: string; quoted: boolean } | { ok: false; message: string } {
	const trimmed = raw.trim();
	if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) return { ok: true, value: trimmed, quoted: false };
	let tokens: QuotedArgToken[];
	try {
		tokens = scanQuotedArgs(trimmed, lang);
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
	if (tokens.length !== 1 || !tokens[0]!.quoted) {
		return {
			ok: false,
			message: tr(lang, `unexpected text after the quoted name: ${JSON.stringify(trimmed)}`, `引号名称后还有多余文本：${JSON.stringify(trimmed)}`),
		};
	}
	return { ok: true, value: tokens[0]!.value.trim(), quoted: true };
}

/** First contiguous run of >=2 unquoted tokens whose joined text equals a member identifier containing whitespace. */
export function findAmbiguousMemberSpan(
	tokens: readonly { value: string; quoted: boolean }[],
	rows: readonly MemberArgRosterRow[],
): { text: string; member: MemberArgRosterRow } | undefined {
	for (let i = 0; i < tokens.length; i += 1) {
		if (tokens[i]!.quoted) continue;
		let joined = tokens[i]!.value;
		for (let j = i + 1; j < tokens.length; j += 1) {
			const next = tokens[j]!;
			if (next.quoted) break;
			joined = `${joined} ${next.value}`;
			const member = findSpaceContainingMemberRow(rows, joined);
			if (member) return { text: joined, member };
		}
	}
	return undefined;
}

/** Refusal copy for an unquoted member argument that could be one space-containing codename or several arguments. */
export function ambiguousMemberArgsMessage(lang: OrdonLanguage, text: string, member: MemberArgRosterRow): string {
	const who = `${member.codename}(${member.name})`;
	return tr(
		lang,
		`Refused: unquoted "${text}" is ambiguous — it matches member "${who}" whose codename contains spaces and could also be split into separate arguments. Quote the codename ("${member.codename}") or use the internal id (${member.name}); no member was changed.`,
		`已拒绝：未加引号的「${text}」存在歧义——它既匹配含空格的成员「${who}」，也可能被拆成多个参数。请给代号加引号（"${member.codename}"），或改用内部 ID（${member.name}）；未改动任何成员。`,
	);
}

/** Parse `/ordon fire` arguments with quote support and ambiguity refusal; flags stay for the caller's flag check. */
export function parseFireArgs(
	raw: string,
	rows: readonly MemberArgRosterRow[],
	lang: OrdonLanguage = "en",
): { ok: true; names: string[]; flags: string[] } | { ok: false; message: string } {
	let tokens: QuotedArgToken[];
	try {
		tokens = scanQuotedArgs(raw, lang);
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
	const flags = tokens.filter((token) => !token.quoted && token.value.startsWith("-")).map((token) => token.value);
	if (flags.length > 0) return { ok: true, names: [], flags };
	if (tokens.some((token) => !token.value.trim())) {
		return { ok: false, message: tr(lang, "member name cannot be empty", "成员名不能为空") };
	}
	const ambiguous = findAmbiguousMemberSpan(tokens, rows);
	if (ambiguous) return { ok: false, message: ambiguousMemberArgsMessage(lang, ambiguous.text, ambiguous.member) };
	return { ok: true, names: tokens.map((token) => resolveMemberIdentifier(rows, token.value)), flags: [] };
}

/** Parse `/ordon compact <target> [instructions]`: only the first target and unquoted prefix are parsed; instructions stay verbatim free text. */
export function parseCompactTargetArgs(
	raw: string,
	rows: readonly MemberArgRosterRow[],
	lang: OrdonLanguage = "en",
): { ok: true; target: string; instructions?: string } | { ok: false; message: string } {
	const input = raw.trimStart();
	if (!input) return { ok: true, target: "" };
	const firstChar = input[0]!;
	if (firstChar === '"' || firstChar === "'") {
		const quote = firstChar;
		let i = 1;
		let value = "";
		let closed = false;
		while (i < input.length) {
			if (input[i] === quote) {
				closed = true;
				i += 1;
				break;
			}
			value += input[i]!;
			i += 1;
		}
		if (!closed) return { ok: false, message: tr(lang, "unclosed quote in member arguments", "成员参数里的引号没有闭合") };
		if (i < input.length && !/\s/.test(input[i]!)) {
			return {
				ok: false,
				message: tr(
					lang,
					`unexpected characters after the closing quote: ${JSON.stringify(input.slice(0, i + 1))}`,
					`引号闭合后还有多余字符：${JSON.stringify(input.slice(0, i + 1))}`,
				),
			};
		}
		const targetRaw = value.trim();
		if (!targetRaw) return { ok: false, message: tr(lang, "member name cannot be empty", "成员名不能为空") };
		const target = targetRaw === "all" ? "all" : resolveMemberIdentifier(rows, targetRaw);
		const instructions = input.slice(i).trim() || undefined;
		return { ok: true, target, ...(instructions ? { instructions } : {}) };
	}
	let firstEnd = 0;
	while (firstEnd < input.length && !/\s/.test(input[firstEnd]!)) firstEnd += 1;
	const firstValue = input.slice(0, firstEnd);
	if (!firstValue) return { ok: true, target: "" };
	// Check only the unquoted prefix before instructions: quotes inside the free-text instructions are never parsed/validated.
	let joined = firstValue;
	let cursor = firstEnd;
	while (cursor < input.length) {
		while (cursor < input.length && /\s/.test(input[cursor]!)) cursor += 1;
		if (cursor >= input.length) break;
		if (input[cursor] === '"' || input[cursor] === "'") break;
		const wordStart = cursor;
		while (cursor < input.length && !/\s/.test(input[cursor]!)) cursor += 1;
		const word = input.slice(wordStart, cursor);
		joined = `${joined} ${word}`;
		const member = findSpaceContainingMemberRow(rows, joined);
		if (member) return { ok: false, message: ambiguousMemberArgsMessage(lang, joined, member) };
	}
	const target = firstValue === "all" ? "all" : resolveMemberIdentifier(rows, firstValue);
	const instructions = input.slice(firstEnd).trim() || undefined;
	return { ok: true, target, ...(instructions ? { instructions } : {}) };
}

/** The two spellings of `--dept` (plus its Chinese alias in the zh catalog): a bare token, or the `--dept=…` equals form. */
const DEPT_FLAG = /^(?:--部门|--dept)$/;
const DEPT_INLINE = /^(?:--部门|--dept)=([\s\S]*)$/;

/**
 * Parses the department name of `recall --dept <dept-name>` (`rest` has already dropped the subcommand word).
 *
 * Three spellings: `--dept AI Infra` (historical: every remaining token is the name, joined with single spaces),
 * `--dept "AI Infra"` / `--dept='AI Infra'` (quoted: joined across tokens, no stray words after the closing quote),
 * `--dept=AI Infra` / `--dept="AI Infra"` (equals form: the value follows the same rules as the bare spelling).
 * `undefined` means `--dept` was not given (not a whole-department recall).
 * Tokens before the flag are rejected (`recall w1 --dept docs`): dropping them would recall the whole department instead of `w1`.
 */
export function parseRecallDepartment(rest: readonly string[], lang: OrdonLanguage = "zh"): string | undefined {
	let index = -1;
	let inline: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] ?? "";
		if (DEPT_FLAG.test(arg)) {
			index = i;
			break;
		}
		const match = DEPT_INLINE.exec(arg);
		if (match) {
			index = i;
			inline = match[1] ?? "";
			break;
		}
	}
	if (index < 0) return undefined;
	// Tokens before the flag are just as unattributable as trailing ones (`recall w1 --dept docs`): the dept branch
	// would run and recall the whole department while `w1` is silently dropped (the same silent-misattribution class
	// as the hire ghost-member bug, rejected by `assertBareBoundary`).
	if (index > 0) {
		const leading = rest.slice(0, index).join(" ");
		throw new DeptArgsError(
			tr(
				lang,
				`Tokens before --dept ("${leading}") would be ignored; remove them or write them after the department name`,
				`--dept 前面的「${leading}」会被忽略；请删掉它们，或写到部门名后面`,
			),
		);
	}
	const flag = "--dept";
	// The equals form treats the value as the first token; cross-token and quoted reads match the bare spelling.
	const tokens = inline === undefined ? rest.slice(index + 1) : [inline, ...rest.slice(index + 1)];
	const head = tokens[0] ?? "";
	if (head[0] === '"' || head[0] === "'") {
		const read = readQuotedDeptName(flag, tokens, 0, lang);
		const tail = tokens.slice(read.next).filter(Boolean);
		if (tail.length > 0) {
			throw new DeptArgsError(
				tr(
					lang,
					`Department name "${read.value}" is followed by "${tail.join(" ")}"; remove it or move the closing quote to the end of the name`,
					`部门名「${read.value}」的引号后面还有「${tail.join(" ")}」，请去掉或把引号括到名字结尾`,
				),
			);
		}
		return read.value;
	}
	// Bare token / bare equals value: historically every remaining token counts as the name (`--dept AI Infra`).
	const name = tokens.join(" ").trim();
	if (!name) throw new DeptArgsError(tr(lang, "recall --dept needs a department name", "recall --dept 后面要写部门名"));
	return name;
}

/**
 * Parses `/ordon hire w1:rock w2:may --dept docs`.
 *
 * Department names may contain spaces (`assertDepartmentName()` only rejects empty / newline / tab / >24 chars), but the
 * `/ordon` path splits arguments on whitespace (`parseOrdonCommand()` uses `text.split(/\s+/)`), so the `Infra` in
 * `--dept AI Infra` cannot be told apart from "second half of the name" vs "next member" — the old implementation hired
 * it into the roster (the P1 ghost-member bug, `Infra` / `extra`).
 *
 * Choice B: a bare multi-word name fails with zero roster changes; only two unambiguous spellings are accepted —
 * (1) a single-word department name with **member arguments written before it** (`hire w1:rock --dept docs`);
 * (2) the whole name in quotes (`--dept "AI Infra"`; the quotes stay inside the token and are joined across tokens).
 * The equals form (`--dept=docs`) likewise takes exactly one token as the name and is **not** a boundary proof —
 * in `--dept=AI Infra` / `--dept=docs w1:rock` the trailing words are equally unattributable, so it must fail.
 * Neither the bare nor the equals form may be followed by stray words (both are guarded by `assertBareBoundary`):
 * silently hiring `Infra`-like words as members is exactly the P1 ghost-member bug.
 * We deliberately skip choice A ("join up to the next `-`-prefixed token"): a member argument written after
 * `--dept docs w1:rock` has no `-` to stop at, so it would be swallowed into the department name — a different silent bug.
 */
export function parseHireArgs(
	args: string[],
	lang: OrdonLanguage = "zh",
): Array<{ name: string; codename?: string; role: Role; department?: string }> {
	const DASH = /^(?:--部门|--dept)$/;
	const INLINE = /^(?:--部门|--dept)=(.*)$/;
	const out: Array<{ name: string; codename?: string; role: Role; department?: string }> = [];
	let department = "";
	// A dedicated boolean records "was a department name specified at all": a `department === ""` check cannot tell
	// "not given yet" from "given empty", and a repeated flag would silently overwrite the earlier one (the last name wins).
	let departmentSet = false;
	const assertSingleDepartment = (flag: string): void => {
		if (departmentSet) {
			throw new HireArgsError(
				tr(
					lang,
					`Department name given twice: already "${department}", cannot repeat ${flag} (a repeat silently drops the first one)`,
					`部门名只能指定一次：已经写了「${department}」，不能再写 ${flag}（重复指定会静默丢掉前一个）`,
				),
			);
		}
	};
	/**
	 * Reads one department name from start. Bare and equals forms take only this token; the quoted form joins across tokens.
	 * `quoted` only selects the error copy: quotes merely let a name contain spaces and are **not** a boundary proof —
	 * bare words after a closing quote are equally unattributable (`--dept "AI" Infra`) and must be rejected the same way.
	 */
	const readDepartment = (flag: string, start: number, head: string): { value: string; next: number; quoted: boolean } => {
		// When another option follows directly (`--dept --dept`, `--dept=--dept`), the option must never be taken as the department name.
		if (head.startsWith("-") && !(head[0] === '"' || head[0] === "'")) {
			throw new HireArgsError(tr(lang, `${flag} needs a department name (not another option)`, `${flag} 后面要写部门名（不是另一个选项）`));
		}
		// Quoted form: parseOrdonCommand does not strip quotes for the user, so the quote characters stay inside the token,
		// and this joins the whole name back under the quotes — the only command-line spelling that may contain spaces.
		const quote = head[0] === '"' || head[0] === "'" ? head[0] : "";
		if (quote) {
			const quoted = (value: string, next: number): { value: string; next: number; quoted: boolean } => {
				const trimmed = value.trim();
				if (!trimmed) throw new HireArgsError(tr(lang, `${flag}: the quoted name is blank; a department name cannot be empty`, `${flag} 的引号里只有空白，部门名不能是空的`));
				return { value: trimmed, next, quoted: true };
			};
			// The entire name sits in this one token (the quoted-name case).
			if (head.length > 1 && head.endsWith(quote)) return quoted(head.slice(1, -1), start + 1);
			const parts = [head.slice(1)];
			for (let j = start + 1; j < args.length; j++) {
				const raw = args[j] ?? "";
				if (raw.endsWith(quote)) return quoted([...parts, raw.slice(0, -1)].join(" "), j + 1);
				parts.push(raw);
			}
			throw new HireArgsError(tr(lang, `${flag}: unclosed quote`, `${flag} 的引号没有闭合`));
		}
		return { value: head.trim(), next: start + 1, quoted: false };
	};
	/**
	 * Ambiguous boundary: trailing words may be the rest of the name or the next member; consuming them would hire
	 * ghost members (the P1 bug), so bare, equals and quoted forms all fail and list the legal spellings.
	 */
	const assertBareBoundary = (flag: string, read: { value: string; next: number; quoted: boolean }, head: string): void => {
		const extra = args[read.next];
		if (extra === undefined || extra.startsWith("-")) return;
		if (read.quoted) {
			throw new HireArgsError(
				tr(
					lang,
					`Department name "${read.value}" is followed by "${extra}", which would be taken as a new member. Put member args before ${flag}: ${flag} "${read.value}"`,
					`部门名「${read.value}」的引号后面还有「${extra}」，会被当成新成员。请把成员参数写在 ${flag} 之前：${flag} "${read.value}"`,
				),
			);
		}
		throw new HireArgsError(
			tr(
				lang,
				`Department name "${[head, extra].join(" ")}…" contains a space, so the next word would be taken as a new member. Put member args before ${flag}, or quote the whole name: ${flag} "…"`,
				`部门名「${[head, extra].join(" ")}…」带空格，后面的词会被当成新成员。请把成员参数写在 ${flag} 之前，或把名字用引号括起来：${flag} "…"`,
			),
		);
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const inline = INLINE.exec(arg);
		if (inline) {
			// The equals form only skips the "read the next token" hop; boundary handling matches the bare form exactly:
			// the name ends at whitespace, but trailing stray words stay unattributable (`--dept=AI Infra`, `--dept=docs w1:rock`), so it must fail.
			const flag = arg.slice(0, arg.indexOf("="));
			assertSingleDepartment(flag);
			const head = inline[1] ?? "";
			if (!head.trim()) throw new HireArgsError(tr(lang, `${flag}= needs a department name`, `${flag} 等号后面要写部门名`));
			const read = readDepartment(flag, i, head);
			if (!read.value) throw new HireArgsError(tr(lang, `Department name after ${flag} cannot be empty`, `${flag} 后面的部门名不能是空的`));
			assertBareBoundary(flag, read, head);
			department = read.value;
			departmentSet = true;
			i = read.next - 1;
			continue;
		}
		if (DASH.test(arg)) {
			assertSingleDepartment(arg);
			const head = args[i + 1];
			if (head === undefined) throw new HireArgsError(tr(lang, `${arg} needs a department name`, `${arg} 后面要写部门名`));
			const rid = readDepartment(arg, i + 1, head);
			if (!rid.value) throw new HireArgsError(tr(lang, `Department name after ${arg} cannot be empty`, `${arg} 后面的部门名不能是空的`));
			assertBareBoundary(arg, rid, head);
			department = rid.value;
			departmentSet = true;
			i = rid.next - 1;
			continue;
		}
		const colon = arg.indexOf(":");
		const name = colon >= 0 ? arg.slice(0, colon) : arg;
		const codename = colon >= 0 ? arg.slice(colon + 1) : "";
		if (!name) {
			throw new HireArgsError(
				tr(
					lang,
					`Member name before ":" cannot be empty: "${arg}"`,
					`冒号前面的成员名不能为空：「${arg}」`,
				),
			);
		}
		if (colon >= 0 && codename.includes(":")) {
			throw new HireArgsError(
				tr(
					lang,
					`Member argument "${arg}" has more than one ":"; use the form name or name:codename`,
					`成员参数「${arg}」包含多个冒号；请使用 name 或 name:codename 形式`,
				),
			);
		}
		out.push({ name, codename: codename || undefined, role: "worker" });
	}
	return out.map((entry) => ({ ...entry, department }));
}

export function renderRoster(
	rows: ReturnType<OrdonRuntime["lines"]>,
	focus?: string,
	departments?: ReadonlyArray<{ name: string; parent?: string; depth?: number; temporary?: boolean }>,
	lang: OrdonLanguage = "en",
): string[] {
	const metaByDept = new Map((departments ?? []).map((d) => [d.name, d]));
	const hasHierarchy = Boolean(departments?.some((d) => (d.depth ?? 1) > 1 || Boolean(d.parent)));
	const order = hasHierarchy ? departments?.map((d) => d.name) : undefined;
	return [...numberedRoster(rows, order)].flatMap(([department, group]) => {
		const meta = department ? metaByDept.get(department) : undefined;
		const depth = department ? Math.max(1, meta?.depth ?? 1) : 0;
		const indent = depth > 1 ? "  ".repeat(depth - 1) : "";
		const deptTempTag = meta?.temporary ? tr(lang, " [temp]", " [临时]") : "";
		const heading = depth > 1 && meta?.parent
			? tr(lang, `${indent}└─ "${department}"${deptTempTag} department (under ${meta.parent})`, `${indent}└─ 「${department}」${deptTempTag}部门（隶属 ${meta.parent}）`)
			: `${indent}${departmentLabel({ department }, lang)}${deptTempTag}`;
		// The roster text also reaches `ctx.ui.notify` (status/switch), which renders straight into the terminal: strip C0/C1 the way
		// `sanitizeCellText` does for the panel, so a forged team.json cannot clear the screen from a codename or department name.
		return [
			sanitizeCellText(heading),
			...group.map(({ member, number }) => {
				const marker = member.name === focus ? "▸ " : "  ";
				const tempTag = member.temporary ? tr(lang, " [temp]", " [临时]") : "";
				const tool = member.currentTool ? ` · ${member.currentTool}` : "";
				return `${indent}${marker}${number}. ${sanitizeCellText(member.codename)}(${sanitizeCellText(member.name)}) · ${sanitizeCellText(member.role)}${tempTag} · ${sanitizeCellText(member.state)}${sanitizeCellText(tool)}`;
			}),
		];
	});
}

const PARENT_FLAG = /^(?:--parent|--父部门)$/;
const PARENT_INLINE = /^(?:--parent|--父部门)=([\s\S]*)$/;

export async function handleDeptCommand(rest: string[], deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const action = rest[0] ?? "";
	if (!action) {
		const depts = runtime.departmentLines();
		const direct = runtime.directMembers();
		const lines = depts.map((d) => {
			const depth = Math.max(1, d.depth ?? 1);
			const prefix = depth > 1 ? `${"  ".repeat(depth - 1)}└─ ` : "";
			// Department names, parents, managers and members are user/model-authored (and a forged team.json bypasses the hire checks),
			// so each dynamic value is sanitized before it is spliced into the notify body.
			const name = sanitizeCellText(d.name);
			const parent = d.parent ? sanitizeCellText(d.parent) : undefined;
			const manager = sanitizeCellText(d.manager);
			const members = d.members.map((m) => sanitizeCellText(m));
			const parentTag = parent ? tr(lang, ` (under ${parent})`, `（隶属 ${parent}）`) : "";
			const tempTag = d.temporary ? tr(lang, " [temp]", " [临时]") : "";
			const leadText = d.vacancy
				? tr(
					lang,
					`(manager vacancy; fill it with /ordon dept lead ${name} <member>)`,
					`（部长空缺，用 /ordon dept lead ${name} <成员> 补任）`,
				)
				: tr(lang, `manager ${manager}`, `部长 ${manager}`);
			const sep = pickLang(lang, { en: ", ", zh: "、" });
			const list = members.join(sep) || tr(lang, "(no members)", "（无成员）");
			return tr(
				lang,
				`${prefix}"${name}"${tempTag}${parentTag}· ${leadText} · ${list}`,
				`${prefix}「${name}」${tempTag}${parentTag}· ${leadText} · ${list}`,
			);
		});
		const directList = direct.length
			? direct.map((n) => `${sanitizeCellText(runtime.codenameOf(n))}(${sanitizeCellText(n)})`).join(pickLang(lang, { en: ", ", zh: "、" }))
			: tr(lang, "(none)", "（无）");
		lines.push(tr(lang, `Boss direct · ${directList}`, `boss 直属 · ${directList}`));
		notify(ctx, lines.join("\n"), "info");
		return;
	}
	if (action === "move") {
		const usage = tr(
			lang,
			'Usage: /ordon dept move <dept|direct> <member...> (quote department names or member codenames that contain spaces, or use the internal member id: /ordon dept move "AI Infra" "Ada Lovelace")',
			'用法：/ordon dept move <部门名|direct> <成员名...>（带空格的部门名或成员代号请用引号，也可直接写内部成员 ID：/ordon dept move "AI Infra" "Ada Lovelace"）',
		);
		let target: string;
		let memberEntries: Array<{ value: string; quoted: boolean }>;
		try {
			const read = readQuotedDeptName("move", rest, 1, lang);
			target = read.value;
			memberEntries = [];
			for (let i = read.next; i < rest.length; i += 1) {
				const token = rest[i] ?? "";
				if (!token) continue;
				if (token[0] === '"' || token[0] === "'") {
					const parsed = readQuotedMemberName("move", rest, i, lang);
					memberEntries.push({ value: parsed.value, quoted: true });
					i = parsed.next - 1;
				} else {
					memberEntries.push({ value: token.trim(), quoted: false });
				}
			}
		} catch (error) {
			notify(ctx, `${(error as Error).message}\n${usage}`, "warning");
			return;
		}
		const rows = cliMemberRows(runtime);
		const ambiguous = findAmbiguousMemberSpan(memberEntries, rows);
		if (ambiguous) {
			notify(ctx, `${ambiguousMemberArgsMessage(lang, ambiguous.text, ambiguous.member)}\n${usage}`, "warning");
			return;
		}
		const members = memberEntries.map((entry) => resolveMemberIdentifier(rows, entry.value)).filter(Boolean);
		if (!target || members.length === 0) {
			notify(ctx, usage, "warning");
			return;
		}
		if (typeof runtime.moveMembers !== "function") {
			notify(ctx, tr(lang, "This runtime does not support moving department members", "当前运行时不支持部门成员调动"), "error");
			return;
		}
		const result = await runtime.moveMembers(target, members);
		if (result.ok) deps.onExternalStateChange?.();
		notify(ctx, humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	// Only `suspend` lives on the CLI. The old `dissolve` alias was removed: it ran the same whole-department
	// temporary leave as `suspend`, while the model-side `dept({ action: "dissolve" })` only retires empty shells.
	// Keeping the alias made one word mean two different things across the CLI and the tools.
	if (action === "suspend") {
		const usage = tr(
			lang,
			'Usage: /ordon dept suspend <dept> [note] (quote department names that contain spaces: /ordon dept suspend "AI Infra" [note])',
			'用法：/ordon dept suspend <部门名> [说明]（带空格的部门名请用引号：/ordon dept suspend "AI Infra" [说明]）',
		);
		// Space-bearing department names require quotes: a bare second word cannot be told apart from a note vs the name's tail;
		// the old implementation took only the first token, so `dept suspend AI Infra` looked for a department named `AI`
		// and `dept suspend "AI Infra"` looked one up with the quote still attached — both only answered "no such department".
		let name: string;
		let note: string;
		try {
			const read = readQuotedDeptName("suspend", rest, 1, lang);
			name = read.value;
			note = rest.slice(read.next).join(" ").trim();
		} catch (error) {
			notify(ctx, `${(error as Error).message}\n${usage}`, "warning");
			return;
		}
		if (!name) {
			notify(ctx, usage, "warning");
			return;
		}
		// A memberless department is not put on leave: `runtime.suspendDepartment` collapses that case into an irreversible
		// dissolve (roster record, live board and board snapshot removed, no archive and no recall). Read the same tree the
		// list view uses so the confirm copy cannot promise a recall that will never exist; `?.` keeps command stubs and
		// older runtimes on the generic copy. The same tree tells us whether suspending changed the child hierarchy for good.
		const deptLines = runtime.departmentLines?.();
		const target = deptLines?.find((d) => d.name === name);
		const empty = target !== undefined && target.members.length === 0;
		const children = deptLines?.filter((d) => d.parent === name).length ?? 0;
		const childrenNote = children > 0
			? tr(
				lang,
				` Its ${children} sub-department(s) will move up to the nearest surviving parent; a later recall will not restore the original hierarchy.`,
				` 它的 ${children} 个子部门将上挂到最近的上级部门，后续召回不会恢复原层级。`,
			)
			: "";
		const confirmTitle = empty
			? tr(lang, `Dissolve empty department "${name}"`, `解散空部门「${name}」`)
			: tr(lang, `Suspend "${name}"`, `暂离「${name}」`);
		const confirmBody = empty
			? tr(
				lang,
				`"${name}" has no members: this permanently dissolves the department (no recall, and its department board is deleted).${childrenNote} Continue?`,
				`「${name}」没有成员：本次会直接解散该部门（不可召回，部门看板会被删除）。${childrenNote}继续？`,
			)
			: tr(
				lang,
				`Every member of this department steps away together (their current work pauses and their workspaces are archived); the whole department can be recalled within 30 minutes.${childrenNote} Continue?`,
				`整部门成员会一起暂离（手上的活停下、现场归档），30 分钟内可以整部门召回。${childrenNote}继续？`,
			);
		const ok = await withDialogGuard(() => ctx.ui.confirm(confirmTitle, confirmBody));
		if (!ok) {
			notify(ctx, tr(lang, "Cancelled", "已取消"), "info");
			return;
		}
		const result = await runtime.suspendDepartment(name, note);
		if (result.ok) deps.onExternalStateChange?.();
		notify(ctx, humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	if (action === "new" || action === "lead") {
		const usage = action === "new"
			? tr(
				lang,
				'Usage: /ordon dept new <dept> <member> [--parent <parent dept>] (quote department names or member codenames that contain spaces, or use the internal member id: /ordon dept new "AI Infra" "Ada Lovelace")',
				'用法：/ordon dept new <部门名> <成员名> [--parent <父部门>]（带空格的部门名或成员代号请用引号，也可直接写内部成员 ID：/ordon dept new "AI Infra" "Ada Lovelace"）',
			)
			: tr(
				lang,
				'Usage: /ordon dept lead <dept> <member> (quote department names or member codenames that contain spaces, or use the internal member id: /ordon dept lead "AI Infra" "Ada Lovelace")',
				'用法：/ordon dept lead <部门名> <成员名>（带空格的部门名或成员代号请用引号，也可直接写内部成员 ID：/ordon dept lead "AI Infra" "Ada Lovelace"）',
			);
		let name: string;
		let who: string | undefined;
		let parent: string | undefined;
		try {
			const read = readQuotedDeptName(action, rest, 1, lang);
			name = read.value;
			const tail = rest.slice(read.next).filter((token) => token !== "");
			const positional: Array<{ value: string; quoted: boolean }> = [];
			for (let i = 0; i < tail.length; i += 1) {
				const token = tail[i] ?? "";
				if (action === "new" && PARENT_FLAG.test(token)) {
					if (i + 1 >= tail.length) throw new DeptArgsError(tr(lang, "--parent needs a parent department name", "--parent 后面要写父部门名"));
					const parsed = readQuotedDeptName("--parent", tail, i + 1, lang);
					parent = parsed.value;
					i = parsed.next - 1;
					continue;
				}
				const inlineMatch = action === "new" ? PARENT_INLINE.exec(token) : null;
				if (inlineMatch) {
					const first = inlineMatch[1] ?? "";
					if (!first) throw new DeptArgsError(tr(lang, "--parent= needs a parent department name", "--parent= 后面要写父部门名"));
					const parsed = readQuotedDeptName("--parent", [first, ...tail.slice(i + 1)], 0, lang);
					parent = parsed.value;
					i += parsed.next - 1;
					continue;
				}
				if (token[0] === '"' || token[0] === "'") {
					const parsed = readQuotedMemberName(action, tail, i, lang);
					positional.push({ value: parsed.value, quoted: true });
					i = parsed.next - 1;
					continue;
				}
				positional.push({ value: token, quoted: false });
			}
			const rows = cliMemberRows(runtime);
			const ambiguous = findAmbiguousMemberSpan(positional, rows);
			if (ambiguous) throw new DeptArgsError(ambiguousMemberArgsMessage(lang, ambiguous.text, ambiguous.member));
			// Member names take exactly one argument: extra words are unattributable (either the department name's tail or a typo'd second member);
			// the old implementation took `rest[2]`, so `dept new AI Infra d2` looked `Infra` up in the roster as a manager.
			if (positional.length > 1) {
				const joined = positional.map((item) => item.value).join(" ");
				throw new DeptArgsError(
					tr(
						lang,
						`Only one member name: the extra words in "${joined}" are ambiguous; quote department names and member codenames that contain spaces (or use the internal member id)`,
						`成员名只写一个：「${joined}」里多出来的词归属未知，带空格的部门名和成员代号请用引号（或改用内部成员 ID）`,
					),
				);
			}
			who = positional[0] ? resolveMemberIdentifier(rows, positional[0].value) : undefined;
		} catch (error) {
			notify(ctx, `${(error as Error).message}\n${usage}`, "warning");
			return;
		}
		if (!name || !who) {
			notify(ctx, usage, "warning");
			return;
		}
		const result = action === "new"
			? await runtime.createDepartment(name, who, parent ? { parent } : undefined)
			: await runtime.appointManager(name, who);
		if (result.ok) deps.onExternalStateChange?.();
		notify(ctx, humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	if (action === "dissolve") {
		// `dissolve` is model-side only: it retires an empty-shell department. The CLI keeps `suspend` for
		// putting a whole department on temporary leave; never silently map this word onto that other action.
		notify(ctx,
			tr(
				lang,
				"The CLI has no `dept dissolve`: to put a whole live department on temporary leave use /ordon dept suspend <dept> [note] (30-minute recall; a department with no members is permanently dissolved instead). Empty-shell dissolution is also available model-side: the boss/manager `dept({ action: \"dissolve\" })` tool retires a department that has no members and no sub-departments.",
				"CLI 没有 `dept dissolve`：整部门暂离用 /ordon dept suspend <部门名> [说明]（30 分钟内可召回；没有成员的部门会直接解散、不可召回）。空壳部门解散也可在模型侧用 `dept({ action: \"dissolve\" })` 工具安全解散无成员、无子部门的空部门。",
			),
			"warning",
		);
		return;
	}
	notify(ctx,
		tr(
			lang,
			`Unknown subcommand: dept ${action} (use new / move / lead / suspend, or no argument for the list)`,
			`不认识的子命令：dept ${action}（用 new / move / lead / suspend，或不带参数看列表）`,
		),
		"warning",
	);
}

export async function handleRecallCommand(rest: string[], restText: string, deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const deptUsage = tr(
		lang,
		'Usage: /ordon recall --dept <dept> (quote department names that contain spaces: /ordon recall --dept "AI Infra"; --dept="AI Infra" also works)',
		"用法：/ordon recall --dept <部门名>（带空格的部门名请用引号：/ordon recall --dept \"AI Infra\"，也可写 --dept=\"AI Infra\"）",
	);
	let deptName: string | undefined;
	try {
		deptName = parseRecallDepartment(rest, lang);
	} catch (error) {
		notify(ctx, `${(error as Error).message}\n${deptUsage}`, "warning");
		return;
	}
	if (deptName !== undefined) {
		const name = deptName;
		if (!name) {
			notify(ctx, deptUsage, "warning");
			return;
		}
		const result = await runtime.recall(name, { department: true });
		if (result.ok) deps.onExternalStateChange?.();
		notify(ctx, humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	const parsedTarget = unquoteSingleArg(restText, lang);
	if (!parsedTarget.ok) {
		notify(ctx, parsedTarget.message, "warning");
		return;
	}
	const target = parsedTarget.value ? resolveMemberIdentifier(cliMemberRows(runtime), parsedTarget.value) : "";
	if (!target) {
		const list = runtime.recalls();
		if (list.length === 0) {
			notify(ctx,
				tr(
					lang,
					"No members to recall (the away window is 30 minutes; expired ones have already left)",
					"没有待召回的成员（暂离窗口 30 分钟，过期的已自动离职）",
				),
				"info",
			);
			return;
		}
		const now = Date.now();
		notify(ctx,
			list
				.map((entry) => {
					const left = Math.max(0, Math.round((entry.deadline - now) / 60000));
					const where = entry.department || tr(lang, "Boss direct", "boss 直属");
					const why = entry.reason === "suspend"
						? tr(lang, "department dissolved", "部门解散")
						: tr(lang, "individual dismissal", "个人解雇");
					return tr(
						lang,
						`${sanitizeCellText(entry.codename)}(${sanitizeCellText(entry.name)}) · ${sanitizeCellText(where)} · ${why} · ${left} min left`,
						`${sanitizeCellText(entry.codename)}(${sanitizeCellText(entry.name)}) · ${sanitizeCellText(where)} · ${why} · 还剩 ${left} 分钟`,
					);
				})
				.join("\n"),
			"info",
		);
		return;
	}
	const result = await runtime.recall(target);
	if (result.ok) deps.onExternalStateChange?.();
	notify(ctx, humanText(lang, result), result.ok ? "info" : "error");
}

export function handleDeliveryCommand(want: string, deps: OrdonCommandDeps): void {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	if (want !== "auto" && want !== "steer" && want !== "queue") {
		const bad = want ? tr(lang, `"${want}" is not a valid mode; `, `「${want}」不是合法模式；`) : "";
		notify(ctx,
			tr(
				lang,
				`${bad}current delivery mode: ${runtime.config.bossDelivery} (usage: /ordon delivery auto|steer|queue)`,
				`${bad}当前回执方式：${runtime.config.bossDelivery}（用法：/ordon delivery auto|steer|queue）`,
			),
			"info",
		);
		return;
	}
	const path = runtime.paths.config;
	let outcome: { ok: true } | { ok: false; message: string };
	// Concurrency: `/ordon settings` patches the same file through `patchConfigFile`, which takes `configLockPath`.
	// This read → merge → write must take the very same lock, otherwise a delivery write made from a stale read silently
	// drops a config patch that landed in between (and vice versa). The whole read-validate-merge-write runs inside the
	// lock; `configLockPath` keeps state-dir config locks under `.pi/ordon-locks/`, outside wipeable state.
	try {
		outcome = withFileLock(configLockPath(path), () => {
			let raw: Record<string, unknown> = {};
			// Non-blocking read: a FIFO/special placeholder at the config path is an explicit error, never a hang or a silent overwrite.
			const read = readRegularFileDetailedSync(path);
			if (read.ok) {
				try {
					const parsed: unknown = JSON.parse(read.text);
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
						throw new Error(tr(lang, "the config must be a JSON object", "配置必须是 JSON 对象"));
					}
					raw = parsed as Record<string, unknown>;
				} catch (error) {
					// Corrupt JSON or unreadable content stays an explicit error and is never overwritten with a half-understood document.
					return {
						ok: false as const,
						message: tr(lang, `Cannot read ${path}: ${(error as Error).message}`, `无法读取 ${path}：${(error as Error).message}`),
					};
				}
			} else if (read.reason !== "missing") {
				// A missing config is the normal case (first write); anything else (FIFO, directory, IO error) stays an explicit error
				// and is never overwritten with a half-understood document.
				const detail =
					read.reason === "fifo" ? "not a regular file" : read.reason === "not-regular" ? read.detail : (read.error as Error).message;
				return {
					ok: false as const,
					message: tr(lang, `Cannot read ${path}: ${detail}`, `无法读取 ${path}：${detail}`),
				};
			}
			try {
				writeJsonAtomic(path, { ...raw, bossDelivery: want });
				return { ok: true as const };
			} catch (error) {
				return {
					ok: false as const,
					message: tr(lang, `Failed to write the delivery mode: ${(error as Error).message}`, `回执方式写入失败：${(error as Error).message}`),
				};
			}
		});
	} catch (error) {
		// Lock contention that outlived the wait (e.g. a long config patch in another session): report it, never write unlocked.
		notify(ctx,
			tr(lang, `Failed to write the delivery mode: ${(error as Error).message}`, `回执方式写入失败：${(error as Error).message}`),
			"error",
		);
		return;
	}
	if (!outcome.ok) {
		notify(ctx, outcome.message, "error");
		return;
	}
	(runtime.config as { bossDelivery: string }).bossDelivery = want;
	notify(ctx,
		want === "auto"
			? tr(lang, "Delivery set to auto: normal completions queue into a summary; failures and blockers are injected immediately", "回执改成 auto：正常完工排队汇总，失败与阻塞告警立刻插入")
			: want === "steer"
				? tr(lang, "Delivery set to steer: injected immediately even while boss is working (seen on the spot)", "回执改成 steer：boss 干活时也会立刻插入（当场看到）")
				: tr(lang, "Delivery set to queue: delivered after boss's current turn (no longer a follow-up prompt)", "回执改成 queue：等 boss 这一轮结束再给（不再是 Follow-up 提示）"),
		"info",
	);
}

function collectAvailableModels(ctx: OrdonCommandDeps["ctx"]): AvailableModelOption[] {
	const registry = ctx.modelRegistry as
		| {
				getAvailable?: () => readonly { provider?: unknown; id?: unknown }[];
				getAll?: () => readonly { provider?: unknown; id?: unknown }[];
		  }
		| undefined;
	const raw = registry?.getAvailable?.() ?? registry?.getAll?.() ?? [];
	const out: AvailableModelOption[] = [];
	for (const item of raw) {
		if (typeof item?.provider === "string" && item.provider && typeof item?.id === "string" && item.id) {
			out.push({ provider: item.provider, id: item.id });
		}
	}
	return out;
}

/** Extract all Pi-loaded skills from `pi.getCommands()` (`source === "skill"`), keeping name, description and origin tag. */
export function collectAvailableSkills(
	commands: readonly {
		name?: unknown;
		description?: unknown;
		source?: unknown;
		sourceInfo?: { scope?: unknown; origin?: unknown; source?: unknown };
	}[] = [],
): AvailableSkillOption[] {
	const out: AvailableSkillOption[] = [];
	const seen = new Set<string>();
	for (const cmd of commands) {
		if (cmd?.source !== "skill" || typeof cmd.name !== "string") continue;
		const name = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length).trim() : cmd.name.trim();
		if (!name || seen.has(name)) continue;
		seen.add(name);
		const info = cmd.sourceInfo;
		const origin = typeof info?.origin === "string" ? info.origin : undefined;
		const scope = typeof info?.scope === "string" ? info.scope : undefined;
		const src = typeof info?.source === "string" ? info.source : undefined;
		let sourceLabel: string | undefined;
		if (origin === "package" && src) {
			sourceLabel = src;
		} else if (scope === "project") {
			sourceLabel = "project";
		} else if (scope === "user") {
			sourceLabel = "user";
		} else if (src) {
			sourceLabel = src;
		}
		out.push({
			name,
			...(typeof cmd.description === "string" && cmd.description.trim() ? { description: cmd.description.trim() } : {}),
			...(sourceLabel ? { source: sourceLabel } : {}),
		});
	}
	return out;
}

function fullConfigOf(partial: OrdonCommandDeps["runtime"]["config"]): OrdonConfig {
	return {
		...DEFAULT_CONFIG,
		...partial,
		language: partial.language === "zh" || partial.language === "en" ? partial.language : DEFAULT_CONFIG.language,
		bossDelivery:
			partial.bossDelivery === "steer" || partial.bossDelivery === "queue" || partial.bossDelivery === "auto"
				? partial.bossDelivery
				: DEFAULT_CONFIG.bossDelivery,
		memberCompaction: {
			...DEFAULT_CONFIG.memberCompaction,
			...(partial.memberCompaction ?? {}),
		},
	};
}

export async function handleSettingsCommand(rest: string[], deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const isNamedTeam = (runtime.paths.teamName ?? DEFAULT_TEAM) !== DEFAULT_TEAM;
	const availableScopes: ConfigScope[] = isNamedTeam ? ["team", "project", "global"] : ["project", "team", "global"];
	const defaultScope: ConfigScope = isNamedTeam ? "team" : "project";
	const currentLang = () => fullConfigOf(runtime.config).language;

	const describeShadowed = (scope: ConfigScope, lang: OrdonLanguage, keys: readonly string[]): string => {
		const shadowed = findShadowedConfigKeys(runtime.paths, scope, keys);
		return formatShadowedConfigSummary(shadowed, lang);
	};

	const applyHotPatch = (patch: ConfigPatch, scope: ConfigScope, label?: string): { ok: boolean; message: string } => {
		if (typeof runtime.updateConfig !== "function") {
			const lang = currentLang();
			return {
				ok: false,
				message: lang === "zh" ? "当前运行时不支持热更新配置" : "Runtime does not support hot config updates",
			};
		}
		try {
			const res = runtime.updateConfig(patch, { scope });
			const lang = res.config.language ?? currentLang();
			deps.onConfigUpdated?.({ codemodeChanged: res.codemodeChanged });
			const scopeName = scopeShortLabel(res.scope, lang);
			const overrideNote = describeShadowed(res.scope, lang, flattenConfigPatchKeys(patch));
			if (lang === "zh") {
				const memberNote = res.dirtyMembers > 0 ? ` · ${res.dirtyMembers} 名在岗成员将在下次派活平滑同步` : "";
				const bossNote = res.codemodeChanged ? " · Boss codemode 已即时热切换" : "";
				const prefix = label ? `${label}` : "配置已更新";
				if (overrideNote) {
					return {
						ok: true,
						message: `已保存到${scopeName}：${prefix} · ${overrideNote}${memberNote}${bossNote}`,
					};
				}
				return {
					ok: true,
					message: `已保存并热生效（${scopeName}）：${prefix}${memberNote}${bossNote}`,
				};
			}
			const memberNote = res.dirtyMembers > 0 ? ` · ${res.dirtyMembers} member(s) will sync on next turn` : "";
			const bossNote = res.codemodeChanged ? " · Boss codemode toggled live" : "";
			const prefix = label ? `${label}` : "Settings updated";
			if (overrideNote) {
				return {
					ok: true,
					message: `Saved to ${scopeName}: ${prefix} · ${overrideNote}${memberNote}${bossNote}`,
				};
			}
			return {
				ok: true,
				message: `Saved & hot-applied (${scopeName}): ${prefix}${memberNote}${bossNote}`,
			};
		} catch (error) {
			const lang = currentLang();
			return {
				ok: false,
				message:
					lang === "zh"
						? `保存配置失败：${(error as Error).message}`
						: `Failed to save settings: ${(error as Error).message}`,
			};
		}
	};

	const scopeConfigOf = (scope?: ConfigScope): OrdonConfig => {
		if (!scope) return fullConfigOf(runtime.config);
		if (scope === "team" || (!isNamedTeam && scope === "project" && !existsSync(runtime.paths.config))) {
			return fullConfigOf(runtime.config);
		}
		try {
			return fullConfigOf(loadConfigForScope(runtime.paths, scope).config);
		} catch {
			return fullConfigOf(runtime.config);
		}
	};

	const head = (rest[0] ?? "").toLowerCase();
	if (head === "--plain" || head === "plain" || head === "list" || head === "show") {
		let explicitScope: ConfigScope | undefined;
		for (const token of rest.slice(1)) {
			if (token === "--global" || token === "-g") explicitScope = "global";
			else if (token === "--project" || token === "-p") explicitScope = "project";
			else if (token === "--team" || token === "-t") explicitScope = "team";
		}
		const targetScope = explicitScope ?? defaultScope;
		const path = resolveConfigScopePath(runtime.paths, targetScope);
		const cfg = explicitScope ? scopeConfigOf(explicitScope) : fullConfigOf(runtime.config);
		let text = formatSettingsSummary(cfg, path);
		if (targetScope !== "team") {
			const overrideNote = describeShadowed(targetScope, cfg.language ?? "en", SETTINGS_SCOPE_COMPARE_KEYS);
			if (overrideNote) text += `\n  ! ${overrideNote}`;
		}
		notify(ctx, text, "info");
		if (ctx.hasUI === false) process.stderr.write(`${text}\n`);
		return;
	}

	if (head === "set") {
		let scope: ConfigScope = defaultScope;
		const positional: string[] = [];
		for (const token of rest.slice(1)) {
			if (token === "--global" || token === "-g") {
				scope = "global";
			} else if (token === "--project" || token === "-p") {
				scope = "project";
			} else if (token === "--team" || token === "-t") {
				scope = "team";
			} else {
				positional.push(token);
			}
		}
		const [keyRaw = "", ...valParts] = positional;
		// `parseOrdonCommand()` splits on whitespace without stripping quotes, so a value written as `"zh"` (or a
		// multi-word quoted value split across tokens) arrives with its outer quote characters: strip only a matching
		// whole-value wrapper and hand every other form to the existing parser unchanged.
		const parsed = parseSettingCliAssignment(keyRaw, stripMatchingQuotes(valParts.join(" ")), currentLang());
		if (!parsed.ok) {
			notify(ctx, parsed.message, "warning");
			return;
		}
		const applied = applyHotPatch(parsed.patch, scope, parsed.display);
		notify(ctx, applied.message, applied.ok ? "info" : "error");
		return;
	}

	if (rest.length > 0) {
		const lang = currentLang();
		notify(ctx,
			lang === "zh"
				? "用法：/ordon settings（交互面板）| /ordon settings --plain | /ordon settings set <key> <value> [--global|--project|--team]"
				: "Usage: /ordon settings (interactive) | /ordon settings --plain | /ordon settings set <key> <value> [--global|--project|--team]",
			"warning",
		);
		return;
	}

	const bridge: OrdonSettingsBridge = {
		getConfig: (scope) => scopeConfigOf(scope),
		getAvailableScopes: () => availableScopes,
		getInitialScope: () => defaultScope,
		describeScope: (scope, lang) => {
			const effectiveLang = lang ?? currentLang();
			const shortName = scopeShortLabel(scope, effectiveLang);
			try {
				return `${shortName} (${resolveConfigScopePath(runtime.paths, scope)})`;
			} catch {
				return shortName;
			}
		},
		describeOverrides: (scope, lang) =>
			describeShadowed(scope, lang ?? currentLang(), SETTINGS_SCOPE_COMPARE_KEYS),
		getAvailableModels: () => collectAvailableModels(ctx),
		getAvailableSkills: () => deps.getAvailableSkills?.() ?? [],
		applyPatch: (patch, scope) => {
			const res = applyHotPatch(patch, scope);
			return { ...res, config: scopeConfigOf(scope) };
		},
	};

	const opened = await openOrdonSettingsDialog(ctx as unknown as Parameters<typeof openOrdonSettingsDialog>[0], bridge);
	if (!opened) {
		const path = resolveConfigScopePath(runtime.paths, defaultScope);
		const text = formatSettingsSummary(fullConfigOf(runtime.config), path);
		notify(ctx, text, "info");
		if (ctx.hasUI === false) process.stderr.write(`${text}\n`);
	}
}

function formatBytesCompact(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${bytes} B`;
}

/**
 * `/ordon clear`: scratch-file & optional sandbox toolchain-cache cleanup (touches no team state).
 * - default / `--tmp` / `tmp`: empties `.pi/ordon/tmp/` only (preserves warm build caches).
 * - `--cache` / `cache`: empties `.pi/ordon/sandbox-cache/` (Cargo/Gradle/Go/uv/mypy/pip/npm caches).
 * - `--all` / `all` (or `--tmp --cache`): empties both `.pi/ordon/tmp/` and `.pi/ordon/sandbox-cache/`.
 * Clearing team state is owned by `/ordon team clear [name] [--force]`.
 */
export function handleClearCommand(rest: string[], deps: OrdonCommandDeps): void {
	const { ctx } = deps;
	const lang = langOf(deps);
	let cleanTmp = false;
	let cleanCache = false;
	const extra: string[] = [];
	for (const arg of rest) {
		if (arg === "tmp" || arg === "--tmp") cleanTmp = true;
		else if (arg === "cache" || arg === "--cache") cleanCache = true;
		else if (arg === "all" || arg === "--all") {
			cleanTmp = true;
			cleanCache = true;
		} else {
			extra.push(arg);
		}
	}
	const tmpDirs = projectTmpDirs(ctx.cwd);
	const tmpDirLabel = tmpDirs.join(", ");
	const tmpNoun = tmpDirs.length === 1 ? "directory" : "directories";
	const tmpVerb = tmpDirs.length === 1 ? "is" : "are";
	const cacheDir = projectSandboxCacheDir(ctx.cwd);
	if (extra.length > 0) {
		notify(ctx,
			tr(
				lang,
				`/ordon clear only cleans project temp ${tmpNoun} ${tmpDirLabel} (default/--tmp) or sandbox cache ${cacheDir} (--cache / --all), touching no team data; to wipe a team use /ordon team clear [name] [--force]`,
				`/ordon clear 仅用于清理项目临时目录 ${tmpDirLabel}（默认/--tmp）或沙箱缓存 ${cacheDir}（--cache / --all），不碰任何团队数据；如需清空团队请用 /ordon team clear [名称] [--force]`,
			),
			"warning",
		);
		return;
	}
	if (!cleanTmp && !cleanCache) cleanTmp = true;
	const clearTmpDirs = () => {
		const out = { removed: 0, freedBytes: 0, errors: 0 };
		for (const dir of tmpDirs) {
			const result = clearProjectTmpDir(dir);
			out.removed += result.removed.length;
			out.freedBytes += result.freedBytes;
			out.errors += result.errors;
		}
		return out;
	};

	if (cleanTmp && !cleanCache) {
		const result = clearTmpDirs();
		if (result.removed === 0 && result.errors === 0) {
			notify(ctx, tr(lang, `Temp ${tmpNoun} ${tmpDirLabel} ${tmpVerb} already empty; nothing to clean`, `临时目录 ${tmpDirLabel} 已是空的，无需清理`), "info");
			return;
		}
		const errNote = result.errors > 0
			? tr(lang, ` (${result.errors} item(s) failed to clean)`, `（另有 ${result.errors} 项清理失败）`)
			: "";
		notify(ctx,
			tr(
				lang,
				`Cleaned temp ${tmpNoun} ${tmpDirLabel}: removed ${result.removed} item(s), freed ${formatBytesCompact(result.freedBytes)}${errNote}`,
				`已清理临时目录 ${tmpDirLabel}：删除 ${result.removed} 项，释放 ${formatBytesCompact(result.freedBytes)}${errNote}`,
			),
			result.errors > 0 ? "warning" : "info",
		);
		return;
	}

	if (!cleanTmp && cleanCache) {
		const result = clearProjectSandboxCacheDir(cacheDir);
		if (result.removed.length === 0 && result.errors === 0) {
			notify(ctx, tr(lang, `Sandbox cache directory ${cacheDir} is already empty; nothing to clean`, `沙箱缓存目录 ${cacheDir} 已是空的，无需清理`), "info");
			return;
		}
		const errNote = result.errors > 0
			? tr(lang, ` (${result.errors} item(s) failed to clean)`, `（另有 ${result.errors} 项清理失败）`)
			: "";
		notify(ctx,
			tr(
				lang,
				`Cleaned sandbox cache ${cacheDir}: removed ${result.removed.length} item(s), freed ${formatBytesCompact(result.freedBytes)}${errNote}`,
				`已清理沙箱缓存 ${cacheDir}：删除 ${result.removed.length} 项，释放 ${formatBytesCompact(result.freedBytes)}${errNote}`,
			),
			result.errors > 0 ? "warning" : "info",
		);
		return;
	}

	const tmpRes = clearTmpDirs();
	const cacheRes = clearProjectSandboxCacheDir(cacheDir);
	const totalRemoved = tmpRes.removed + cacheRes.removed.length;
	const totalFreed = tmpRes.freedBytes + cacheRes.freedBytes;
	const totalErrors = tmpRes.errors + cacheRes.errors;
	if (totalRemoved === 0 && totalErrors === 0) {
		notify(
			ctx,
			tr(
				lang,
				`Temp ${tmpNoun} ${tmpDirLabel} and sandbox cache ${cacheDir} are already empty; nothing to clean`,
				`临时目录 ${tmpDirLabel} 与沙箱缓存 ${cacheDir} 均已是空的，无需清理`,
			),
			"info",
		);
		return;
	}
	const errNote = totalErrors > 0
		? tr(lang, ` (${totalErrors} item(s) failed to clean)`, `（另有 ${totalErrors} 项清理失败）`)
		: "";
	notify(
		ctx,
		tr(
			lang,
			`Cleaned temp (${tmpRes.removed} item(s), ${formatBytesCompact(tmpRes.freedBytes)}) and sandbox cache (${cacheRes.removed.length} item(s), ${formatBytesCompact(cacheRes.freedBytes)}): freed ${formatBytesCompact(totalFreed)} total${errNote}`,
			`已清理临时目录（${tmpRes.removed} 项，${formatBytesCompact(tmpRes.freedBytes)}）与沙箱缓存（${cacheRes.removed.length} 项，${formatBytesCompact(cacheRes.freedBytes)}）：共释放 ${formatBytesCompact(totalFreed)}${errNote}`,
		),
		totalErrors > 0 ? "warning" : "info",
	);
}

/** Wipes all state and logs of the given team (the currently active team by default) and never project-level config or other teams. */
export async function handleTeamClearCommand(rest: string[], deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	// Only `--force` / `-f` are flags: a team literally named `force` is a valid target name.
	const parsed = parseTeamSubcommandArgs(rest, ["--force", "-f"]);
	if (parsed.unexpected) {
		notify(ctx, teamArgsError(lang, "clear", ["--force", "-f"], parsed.unexpected), "warning");
		return;
	}
	const force = rest.some((arg) => arg === "--force" || arg === "-f");
	const explicitRaw = parsed.name;
	const currentTeam = deps.currentTeam?.() ?? runtime.paths.teamName ?? DEFAULT_TEAM;
	let teamName = currentTeam;
	if (explicitRaw) {
		try {
			teamName = normalizeTeamName(explicitRaw);
		} catch (error) {
			notify(ctx, (error as Error).message, "error");
			return;
		}
		if (!teamExists(ctx.cwd, teamName)) {
			notify(ctx, tr(lang, `Team "${teamName}" does not exist`, `团队「${teamName}」不存在`), "warning");
			return;
		}
	}
	const isCurrent = teamName === currentTeam;
	const root = ordonPaths(ctx.cwd, teamName).root;
	const hasOtherTeams = listTeamNames(ctx.cwd).some((name) => name !== teamName);
	if (!existsSync(root)) {
		notify(ctx, tr(lang, `Nothing to clear (${root} does not exist)`, `没有可清的状态（${root} 不存在）`), "info");
		return;
	}
	const previewArtifacts = (artifacts: string[]) => {
		const head = artifacts.slice(0, 10);
		const more = artifacts.length > head.length
			? tr(lang, `\n… ${artifacts.length - head.length} more (${artifacts.length} total)`, `\n… 另有 ${artifacts.length - head.length} 项（共 ${artifacts.length} 项）`)
			: "";
		return `${head.join("\n")}${more}`;
	};
	const clearCmdHint = teamName === currentTeam ? "/ordon team clear --force" : `/ordon team clear ${teamName} --force`;
	const retainWorktrees = () => {
		if (force) return false;
		const artifacts = worktreeArtifacts(ctx.cwd, teamName);
		if (!artifacts.length) return false;
		notify(ctx,
			tr(
				lang,
				`Isolated worktrees awaiting review (${artifacts.length} total):\n${previewArtifacts(artifacts)}\n\nInspect them with /ordon worktree list, drop them in bulk with /ordon worktree drop --all, or force-clean them together with ${clearCmdHint}.`,
				`有待验收的隔离目录（共 ${artifacts.length} 项）：\n${previewArtifacts(artifacts)}\n\n可先用 /ordon worktree list 查看、/ordon worktree drop --all 批量丢弃，或直接用 ${clearCmdHint} 连同隔离目录一并强制清理。`,
			),
			"warning",
		);
		return true;
	};
	if (retainWorktrees()) return;
	const pendingArtifacts = force ? worktreeArtifacts(ctx.cwd, teamName) : [];
	const scopeHint =
		teamName !== DEFAULT_TEAM
			? tr(lang, `team "${teamName}" (other teams are untouched)`, `团队「${teamName}」（不影响其他团队）`)
			: hasOtherTeams
				? tr(lang, "the default team (named teams and project config are kept)", "默认团队（保留其他命名团队与项目配置）")
				: tr(lang, "the current team", "当前团队");
	const stopNote = isCurrent ? tr(lang, "stop all member tasks and ", "停止所有成员任务并") : "";
	const wipeList = tr(
		lang,
		"team members, session records, logs, reports, notes, the board, the task ledger and plans",
		"团队成员、会话记录、日志、报告、笔记、黑板、任务账本与计划",
	);
	const confirmBody = force && pendingArtifacts.length > 0
		? tr(
			lang,
			`Will ${stopNote}force-discard ${pendingArtifacts.length} isolated worktree/index item(s) and temp branches of ${scopeHint} (unmerged changes will be lost), then wipe ${root}: ${wipeList}.`,
			`将${stopNote}强制丢弃${scopeHint}的 ${pendingArtifacts.length} 项隔离目录/索引及临时分支（未合并改动会丢失），然后清空 ${root}：${wipeList}。`,
		)
		: tr(
			lang,
			`Will ${stopNote}wipe ${root} of ${scopeHint}: ${wipeList}.`,
			`将${stopNote}清空${scopeHint}的 ${root}：${wipeList}。`,
		);
	const ok = await withDialogGuard(() =>
		ctx.ui.confirm(
			force && pendingArtifacts.length > 0
				? tr(lang, `Force-wipe team "${teamName}" and its isolated worktrees?`, `强制清空团队「${teamName}」与隔离目录？`)
				: tr(lang, `Wipe the settings of team "${teamName}"?`, `清空团队「${teamName}」设定？`),
			confirmBody,
		),
	);
	if (!ok) {
		notify(ctx, tr(lang, "Cancelled; nothing was deleted", "已取消，什么都没删"), "info");
		return;
	}
	if (retainWorktrees()) return;
	if (isCurrent) {
		try {
			await runtime.stopAndWait();
			let droppedNote = "";
			if (force && worktreeArtifacts(ctx.cwd, teamName).length > 0) {
				const dropped = runtime.discardAllWorktrees({ force: true });
				if (!dropped.ok) {
					notify(ctx,
						tr(lang, `Cleanup failed: ${dropped.message}`, `清理失败：${dropped.messageZh ?? dropped.message}`),
						"error",
					);
					return;
				}
				if (dropped.dropped > 0) {
					droppedNote = tr(lang, ` (including ${dropped.dropped} isolated worktree/index item(s))`, `（含 ${dropped.dropped} 项隔离目录/索引）`);
				}
			}
			const { removed } = wipeOrdonState(ctx.cwd, teamName);
			const branchClean = pruneTeamOrphanBranches(ctx.cwd, teamName, { force });
			const branchNote = formatTeamBranchCleanupNote(branchClean, lang);
			deps.writePlanEntry?.({ teamName, task: undefined, bossPlan: null });
			notify(ctx,
				removed.length > 0 || branchNote
					? tr(
						lang,
						`Wiped team "${teamName}"${removed.length > 0 ? `: ${removed.join(", ")}` : ""}${droppedNote}${branchNote}`,
						`已清空团队「${teamName}」${removed.length > 0 ? `：${removed.join("、")}` : ""}${droppedNote}${branchNote}`,
					)
					: tr(lang, "Nothing to clear", "没有可清的状态"),
				"info",
			);
		} catch (error) {
			notify(ctx, tr(lang, `Cleanup failed: ${(error as Error).message}`, `清理失败：${(error as Error).message}`), "error");
		} finally {
			// `stopAndWait()` has already marked the RackPool closed; if a later discard failure or throw returned early,
			// the runtime would stay pinned to a closed pool (every later /ordon command throws rack pool is closed).
			// Reset must run unconditionally: the next command rebuilds the runtime and rack pool on demand.
			deps.resetAll();
		}
		return;
	}
	try {
		let droppedNote = "";
		if (force && worktreeArtifacts(ctx.cwd, teamName).length > 0) {
			const listed = loadWorktreesDetailed(ctx.cwd, teamName);
			if (listed.probeFailures.length > 0) {
				notify(ctx,
					tr(
						lang,
						`Cleanup failed: could not verify the worktree list; no isolated worktree was removed and the team state was not cleared:
${formatProbeFailureDetails(lang, listed.probeFailures)}`,
						`清理失败：工作树列表无法确认，未移除任何隔离目录，团队状态未清空：
${formatProbeFailureDetails(lang, listed.probeFailures)}`,
					),
					"error",
				);
				return;
			}
			const records = listed.records;
			for (const record of records) {
				const rm = removeWorktree(record, { force: true, teamName });
				if (!rm.ok) {
					notify(ctx,
						tr(
							lang,
							`Cleanup failed: could not remove isolated worktree ${record.taskId} (${rm.reason ?? "unknown error"})`,
							`清理失败：移除隔离目录 ${record.taskId} 失败（${rm.reasonZh ?? rm.reason ?? "未知错误"}）`,
						),
						"error",
					);
					return;
				}
			}
			const artifacts = pruneStaleWorktreeArtifactsDetailed(ctx.cwd, teamName);
			if (artifacts.probeFailures.length > 0) {
				const details = formatProbeFailureDetails(lang, artifacts.probeFailures);
				notify(ctx,
					tr(
						lang,
						`Cleanup failed: could not verify ${artifacts.probeFailures.length} worktree artifact item(s); the team state was not cleared:\n${details}`,
						`清理失败：有 ${artifacts.probeFailures.length} 项工作树产物无法确认，团队状态未清空：\n${details}`,
					),
					"error",
				);
				return;
			}
			pruneStaleWorktreeLocks(ctx.cwd, { teamName });
			if (records.length > 0) {
				droppedNote = tr(lang, ` (including ${records.length} isolated worktree(s))`, `（含 ${records.length} 项隔离目录）`);
			}
		}
		const { removed } = wipeOrdonState(ctx.cwd, teamName);
		const branchClean = pruneTeamOrphanBranches(ctx.cwd, teamName, { force });
		const branchNote = formatTeamBranchCleanupNote(branchClean, lang);
		deps.writePlanEntry?.({ teamName, task: undefined, bossPlan: null });
		notify(ctx,
			removed.length > 0 || branchNote
				? tr(
					lang,
					`Wiped team "${teamName}"${removed.length > 0 ? `: ${removed.join(", ")}` : ""}${droppedNote}${branchNote}`,
					`已清空团队「${teamName}」${removed.length > 0 ? `：${removed.join("、")}` : ""}${droppedNote}${branchNote}`,
				)
				: tr(lang, "Nothing to clear", "没有可清的状态"),
			"info",
		);
	} catch (error) {
		notify(ctx, tr(lang, `Cleanup failed: ${(error as Error).message}`, `清理失败：${(error as Error).message}`), "error");
	}
}

function formatTeamBranchCleanupNote(
	res: ReturnType<typeof pruneTeamOrphanBranches>,
	lang: OrdonLanguage = "en",
): string {
	const prunedCount = res.prunedMerged.length + res.prunedSquashed.length + res.prunedForced.length;
	const parts: string[] = [];
	if (prunedCount > 0) parts.push(tr(lang, `pruned ${prunedCount} temp branch(es)`, `已清 ${prunedCount} 条临时分支`));
	if (res.kept.length > 0) parts.push(tr(lang, `kept ${res.kept.length} unmerged temp branch(es)`, `保留 ${res.kept.length} 条未合入临时分支`));
	if (res.probeFailures.length > 0) parts.push(tr(lang, `could not verify ${res.probeFailures.length} temp branch cleanup(s)`, `有 ${res.probeFailures.length} 项临时分支清理无法确认`));
	return parts.length > 0 ? ` (${parts.join(pickLang(lang, { en: ", ", zh: "，" }))})` : "";
}

const TEAM_USAGE_ZH = [
	"用法：",
	"  /ordon team                             列出全部团队（* 表示当前激活）",
	"  /ordon team create <名称> [--stay]      新建独立团队并立即切换（加 --stay 仅创建不切换）",
	"  /ordon team use <名称>                  切换到指定团队（自动暂停原团队运行中任务）",
	"  /ordon team clear [名称] [--force]      清空指定团队（默认当前团队）状态与日志（--force 强删隔离目录）",
	"  /ordon team delete <名称> [--force]     删除命名团队（不可删 default；--force 强删隔离目录）",
].join("\n");

const TEAM_USAGE_EN = [
	"Usage:",
	"  /ordon team                             list all teams (* marks the active one)",
	"  /ordon team create <name> [--stay]      create a separate team and switch to it (--stay only creates)",
	"  /ordon team use <name>                  switch to a team (pauses the previous team's running tasks)",
	"  /ordon team clear [name] [--force]      wipe a team (default: current) state and logs (--force drops isolated worktrees)",
	"  /ordon team delete <name> [--force]     delete a named team (default is undeletable; --force drops isolated worktrees)",
].join("\n");

/** team usage (bilingual); the zh side keeps the existing Chinese verbatim. */
function teamUsage(lang: OrdonLanguage): string {
	return pickLang(lang, { en: TEAM_USAGE_EN, zh: TEAM_USAGE_ZH });
}

/** Parse the tail of a `/ordon team` subcommand: only `flags` are accepted options and at most one positional team name may appear.
 * Returns the first rejected token (an unknown option or a surplus word) so the caller refuses rather than silently dropping it and
 * creating/switching to/deleting a different team than the user typed. */
function parseTeamSubcommandArgs(args: readonly string[], flags: readonly string[]): { name?: string; unexpected?: string } {
	let name: string | undefined;
	for (const token of args) {
		if (flags.includes(token)) continue;
		if (token.startsWith("-") || name !== undefined) return { unexpected: token };
		name = token;
	}
	return name === undefined ? {} : { name };
}

/** Rejection copy for an unexpected `/ordon team` token, followed by the subcommand usage block. */
function teamArgsError(lang: OrdonLanguage, subcommand: string, allowed: readonly string[], unexpected: string): string {
	const allowedNote = allowed.length > 0
		? tr(lang, ` (accepted option(s): ${allowed.join(", ")})`, `（可用选项：${allowed.join("、")}）`)
		: "";
	return `${tr(
		lang,
		`Unexpected argument "${unexpected}" for /ordon team ${subcommand}${allowedNote}: only one team name is accepted`,
		`/ordon team ${subcommand} 收到多余参数「${unexpected}」${allowedNote}：只能指定一个团队名称`,
	)}\n${teamUsage(lang)}`;
}

function teamLogSummary(paths: ReturnType<typeof ordonPaths>, lang: OrdonLanguage = "en"): string {
	let bytes = 0;
	let files = 0;
	for (const file of [paths.metrics, paths.taskHistory, paths.timeline, paths.tokenTrace]) {
		if (!existsSync(file)) continue;
		try {
			bytes += statSync(file).size;
			files += 1;
		} catch {
			// Ignore concurrent rotation
		}
	}
	if (files === 0) return tr(lang, "no logs yet", "暂无日志");
	const kb = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
	return tr(lang, `${files} log file(s) (${kb})`, `${files} 份日志 (${kb})`);
}

export async function handleTeamCommand(rest: string[], deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const action = (rest[0] ?? "list").trim().toLowerCase();
	const current = deps.currentTeam?.() ?? runtime.paths.teamName ?? DEFAULT_TEAM;

	if (!rest[0] || action === "list" || action === "ls") {
		const names = listTeamNames(ctx.cwd);
		const lines = names.map((name) => {
			const paths = ordonPaths(ctx.cwd, name);
			const mark = name === current ? "*" : " ";
			// One unreadable team must never hide the others: the broken entry is marked `!` with its reason and every other team keeps listing.
			// This is the listing a user needs *before* they can delete/clear the bad team, so it must not throw on corrupt `team.json` or a corrupt task ledger.
			try {
				const memberCount = existsSync(paths.team) ? Object.keys(loadTeam(paths).members).length : 0;
				const paused = readTasks(paths).length;
				const pausedTag = paused > 0
					? tr(lang, ` · ${paused} resumable`, ` · ${paused} 待恢复`)
					: "";
				return `${mark} ${name}  (${tr(lang, `${memberCount} member(s)`, `${memberCount} 人`)}${pausedTag} · ${teamLogSummary(paths, lang)})  logs: ${paths.logs}`;
			} catch (error) {
				return `${mark} ${name}  (! ${tr(lang, "state unreadable", "状态无法读取")}: ${(error as Error).message})  logs: ${paths.logs}`;
			}
		});
		notify(ctx,
			[
				...lines,
				"",
				tr(
					lang,
					"Tip: /ordon team create <name> | use <name> | clear [name] | delete <name>",
					"提示：/ordon team create <名称> | use <名称> | clear [名称] | delete <名称>",
				),
			].join("\n"),
			"info",
		);
		return;
	}

	if (action === "clear" || action === "wipe" || action === "reset") {
		await handleTeamClearCommand(rest.slice(1), deps);
		deps.onExternalStateChange?.();
		return;
	}

	if (action === "create" || action === "new") {
		const args = rest.slice(1);
		const parsed = parseTeamSubcommandArgs(args, ["--stay"]);
		if (parsed.unexpected) {
			notify(ctx, teamArgsError(lang, "create", ["--stay"], parsed.unexpected), "warning");
			return;
		}
		const stay = args.includes("--stay");
		const rawName = parsed.name;
		if (!rawName) {
			notify(ctx, teamUsage(lang), "warning");
			return;
		}
		let createdName: string;
		let createdPaths: ReturnType<typeof ordonPaths>;
		let seedSource: TeamConfigSeedSource;
		let seedGlobalError: { path: string; message: string } | undefined;
		try {
			// Validate team name & project config BEFORE creating the team directory so corrupt project config
			// fails cleanly without leaving an empty orphan directory behind.
			const candidateName = assertNamedTeam(rawName);
			const candidatePaths = ordonPaths(ctx.cwd, candidateName);
			resolveNewTeamSeedConfig(candidatePaths);
			createdPaths = createTeamDir(ctx.cwd, rawName);
			createdName = createdPaths.teamName;
			const seeded = seedNewTeamConfig(createdPaths);
			seedSource = seeded.source;
			if (seeded.globalError) {
				seedGlobalError = { path: seeded.globalError.path, message: seeded.globalError.message };
			}
		} catch (error) {
			notify(ctx, tr(lang, `Failed to create the team: ${(error as Error).message}`, `创建团队失败：${(error as Error).message}`), "error");
			return;
		}
		if (seedGlobalError) {
			notify(
				ctx,
				tr(
					lang,
					`Warning: skipped unreadable global config (${seedGlobalError.path}: ${seedGlobalError.message}) while seeding team "${createdName}".`,
					`提示：初始化团队「${createdName}」配置时跳过异常全局配置（${seedGlobalError.path}：${seedGlobalError.message}）。`,
				),
				"warning",
			);
		}
		const seedLabelEn =
			seedSource === "project+global"
				? "project+global config"
				: seedSource === "project"
					? "project config"
					: seedSource === "global"
						? "global config"
						: "default config";
		const seedLabelZh =
			seedSource === "project+global"
				? "项目+全局配置"
				: seedSource === "project"
					? "项目配置"
					: seedSource === "global"
						? "全局配置"
						: "默认配置";
		if (stay) {
			notify(ctx,
				tr(
					lang,
					`Created team "${createdName}" (config seeded from ${seedLabelEn}: ${createdPaths.config}; logs: ${createdPaths.logs}); still on "${current}"`,
					`已创建团队「${createdName}」（已从${seedLabelZh}写入配置：${createdPaths.config}；日志目录：${createdPaths.logs}），当前仍留在「${current}」`,
				),
				"info",
			);
			return;
		}
		if (deps.switchTeam) {
			const res = await deps.switchTeam(createdName);
			notify(ctx,
				res.ok
					? tr(
							lang,
							`Created team "${createdName}" (config seeded from ${seedLabelEn}); ${res.message}`,
							`已创建团队「${createdName}」（已从${seedLabelZh}写入配置）；${res.message}`,
						)
					: tr(lang, `Created team "${createdName}" but the switch failed: ${res.message}`, `已创建团队「${createdName}」，但切换失败：${res.message}`),
				res.ok ? "info" : "error",
			);
			return;
		}
		writeActiveTeam(ctx.cwd, createdName);
		notify(ctx,
			tr(
				lang,
				`Created and switched to team "${createdName}" (config seeded from ${seedLabelEn}: ${createdPaths.config}; logs: ${createdPaths.logs})`,
				`已创建并切换到团队「${createdName}」（已从${seedLabelZh}写入配置：${createdPaths.config}；日志目录：${createdPaths.logs}）`,
			),
			"info",
		);
		return;
	}

	if (action === "use" || action === "switch") {
		const parsed = parseTeamSubcommandArgs(rest.slice(1), []);
		if (parsed.unexpected) {
			notify(ctx, teamArgsError(lang, "use", [], parsed.unexpected), "warning");
			return;
		}
		const rawName = parsed.name;
		if (!rawName) {
			notify(ctx, teamUsage(lang), "warning");
			return;
		}
		let target: string;
		try {
			target = normalizeTeamName(rawName);
		} catch (error) {
			notify(ctx, (error as Error).message, "error");
			return;
		}
		if (!teamExists(ctx.cwd, target)) {
			notify(ctx,
			tr(lang, `Team "${target}" does not exist; create it with /ordon team create ${target}`, `团队「${target}」不存在，可先用 /ordon team create ${target} 创建`),
			"warning",
		);
			return;
		}
		if (deps.switchTeam) {
			const res = await deps.switchTeam(target);
			notify(ctx, res.message, res.ok ? "info" : "error");
			return;
		}
		writeActiveTeam(ctx.cwd, target);
		notify(ctx, tr(lang, `Switched to team "${target}"`, `已切换到团队「${target}」`), "info");
		return;
	}

	if (action === "delete" || action === "rm" || action === "remove") {
		const args = rest.slice(1);
		const parsed = parseTeamSubcommandArgs(args, ["--force", "-f"]);
		if (parsed.unexpected) {
			notify(ctx, teamArgsError(lang, "delete", ["--force", "-f"], parsed.unexpected), "warning");
			return;
		}
		const force = args.some((arg) => arg === "--force" || arg === "-f");
		const rawName = parsed.name;
		if (!rawName) {
			notify(ctx, teamUsage(lang), "warning");
			return;
		}
		let target: string;
		try {
			target = assertNamedTeam(rawName);
		} catch (error) {
			notify(ctx,
				tr(
					lang,
					`${(error as Error).message} (to wipe default use /ordon team clear default)`,
					`${(error as Error).message}（如需清空 default 请用 /ordon team clear default）`,
				),
				"error",
			);
			return;
		}
		if (!teamExists(ctx.cwd, target)) {
			notify(ctx, tr(lang, `Team "${target}" does not exist`, `团队「${target}」不存在`), "warning");
			return;
		}
		const artifacts = worktreeArtifacts(ctx.cwd, target);
		if (!force && artifacts.length > 0) {
			notify(ctx,
				tr(
					lang,
					`Team "${target}" has ${artifacts.length} isolated worktree item(s) awaiting review; switch to that team to settle them first, or add --force.`,
					`团队「${target}」存在 ${artifacts.length} 项待处理隔离目录，请先切换到该团队验收/清理，或加 --force 强制删除。`,
				),
				"warning",
			);
			return;
		}
		const paths = ordonPaths(ctx.cwd, target);
		const ok = await withDialogGuard(() =>
			ctx.ui.confirm(
				force && artifacts.length > 0
					? tr(lang, `Force-delete team "${target}" and its isolated worktrees?`, `强制删除团队「${target}」及隔离目录？`)
					: tr(lang, `Delete team "${target}"?`, `删除团队「${target}」？`),
				tr(
					lang,
					`This permanently deletes ${paths.root} (that team's members, sessions, separate logs and task records${target === current ? "; you will be switched back to default" : ""}).`,
					`将永久删除 ${paths.root}（包含该团队的成员、会话、独立日志与任务记录${target === current ? "；删除后自动切回 default" : ""}）。`,
				),
			),
		);
		if (!ok) {
			notify(ctx, tr(lang, "Cancelled; no team was deleted", "已取消，未删除任何团队"), "info");
			return;
		}
		try {
			if (target === current) {
				// Stop running members and release checkout locks before dropping isolated worktrees,
				// otherwise in-flight task/department locks fail with ProjectBusyError or resident refusal even with --force.
				if (deps.switchTeam) {
					const switched = await deps.switchTeam(DEFAULT_TEAM, { skipPause: true });
					if (!switched.ok) {
						notify(ctx, switched.message, "error");
						return;
					}
					await runtime.stopAndWait?.();
				} else {
					await runtime.stopAndWait();
					deps.resetAll();
				}
				if (force && artifacts.length > 0) {
					const dropped = runtime.discardAllWorktrees({ force: true });
					if (!dropped.ok) {
						notify(ctx,
							tr(
								lang,
								`Failed to force-clean isolated worktrees: ${dropped.message}`,
								`强制清理隔离目录失败：${dropped.messageZh ?? dropped.message}`,
							),
							"error",
						);
						return;
					}
				}
			} else if (force && artifacts.length > 0) {
				const listed = loadWorktreesDetailed(ctx.cwd, target);
				if (listed.probeFailures.length > 0) {
					notify(ctx,
						tr(
							lang,
							`Failed to delete the team: could not verify the worktree list; no isolated worktree was removed and the team state was not deleted:
${formatProbeFailureDetails(lang, listed.probeFailures)}`,
							`删除团队失败：工作树列表无法确认，未移除任何隔离目录，团队状态未删除：
${formatProbeFailureDetails(lang, listed.probeFailures)}`,
						),
						"error",
					);
					return;
				}
				const records = listed.records;
				for (const record of records) {
					const removed = removeWorktree(record, { force: true, teamName: target });
					if (!removed.ok) {
						notify(ctx,
							tr(
								lang,
								`Failed to force-clean isolated worktree ${record.taskId}: ${removed.reason ?? "unknown error"}`,
								`强制清理隔离目录 ${record.taskId} 失败：${removed.reasonZh ?? removed.reason ?? "未知错误"}`,
							),
							"error",
						);
						return;
					}
				}
				const pruned = pruneStaleWorktreeArtifactsDetailed(ctx.cwd, target);
				if (pruned.probeFailures.length > 0) {
					const details = formatProbeFailureDetails(lang, pruned.probeFailures);
					notify(ctx,
						tr(
							lang,
							`Failed to delete the team: could not verify ${pruned.probeFailures.length} worktree artifact item(s); the team state was not deleted:\n${details}`,
							`删除团队失败：有 ${pruned.probeFailures.length} 项工作树产物无法确认，团队状态未删除：\n${details}`,
						),
						"error",
					);
					return;
				}
				pruneStaleWorktreeLocks(ctx.cwd, { teamName: target });
			}
			deleteTeamState(ctx.cwd, target);
			const branchClean = pruneTeamOrphanBranches(ctx.cwd, target, { force });
			const branchNote = formatTeamBranchCleanupNote(branchClean, lang);
			deps.writePlanEntry?.({ teamName: target, task: undefined, bossPlan: null });
			notify(ctx,
				target === current
					? tr(lang, `Deleted team "${target}"${branchNote}; switched back to "${DEFAULT_TEAM}"`, `已删除团队「${target}」${branchNote}，当前已切回「${DEFAULT_TEAM}」`)
					: tr(lang, `Deleted team "${target}"${branchNote}`, `已删除团队「${target}」${branchNote}`),
				"info",
			);
		} catch (error) {
			notify(ctx, tr(lang, `Failed to delete the team: ${(error as Error).message}`, `删除团队失败：${(error as Error).message}`), "error");
		}
		return;
	}

	notify(ctx, teamUsage(lang), "warning");
}

function stripMatchingQuotes(value: string): string {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1).trim();
	}
	return value.trim();
}

export function parseWorktreeMergeArgs(args: readonly string[], lang: OrdonLanguage = "zh"): {
	taskId?: string;
	strategy?: "squash" | "no-ff";
	message?: string;
	error?: string;
} {
	let taskId: string | undefined;
	let strategy: "squash" | "no-ff" | undefined;
	let message: string | undefined;
	const setStrategy = (next: "squash" | "no-ff"): string | undefined => {
		// Both flags used to resolve to "last one silently wins": users assumed a three-way merge but could get a squashed single commit.
		if (strategy && strategy !== next) {
		return tr(lang, "--squash and --no-ff are mutually exclusive; drop one of them", "--squash 与 --no-ff 只能二选一，不能同时指定（请去掉一个）");
	}
		strategy = next;
		return undefined;
	};
	// Flag tokens (including the `--message=` form): when they follow `-m`, the commit message is missing and must not be read as message text.
	const isOptionToken = (value: string): boolean =>
		value === "--squash" || value === "--no-ff" || value === "-m" || value === "--message" || value.startsWith("--message=");
	// `parseOrdonCommand` splits on whitespace without stripping quotes, so a quoted multi-word value arrives as several
	// tokens; join them until the closing quote. Inside an open quote every token is message text, even one spelled like a flag.
	const joinQuoted = (first: string, startIndex: number): { raw: string; endIndex: number } | { unclosed: string } => {
		let raw = first;
		let index = startIndex;
		const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : undefined;
		if (!quote) return { raw, endIndex: index };
		while (!(raw.length >= 2 && raw.endsWith(quote))) {
			const piece = args[index + 1];
			if (piece === undefined) return { unclosed: raw };
			raw += ` ${args[++index]!}`;
		}
		return { raw, endIndex: index };
	};
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i]!;
		if (token === "--squash") {
			const conflict = setStrategy("squash");
			if (conflict) return { error: conflict };
			continue;
		}
		if (token === "--no-ff") {
			const conflict = setStrategy("no-ff");
			if (conflict) return { error: conflict };
			continue;
		}
		if (token === "-m" || token === "--message") {
			// `-m` consumes exactly one following argument (a quoted multi-word message included): it used to swallow everything up to
			// the next flag, eating the taskId of `-m msg t-xxx` as commit message text and losing the task number.
			const first = args[i + 1];
			if (first === undefined || isOptionToken(first)) {
				return { error: tr(lang, "-m / --message needs a commit message (quote multi-word messages)", "-m / --message 需要提供提交说明（多词消息请用引号括起来）") };
			}
			const collected = joinQuoted(args[++i]!, i);
			// Inside an open quote every token is message text, even one spelled like a flag (`--no-ff`, `-m`): only a missing token means the quote is unclosed.
			if ("unclosed" in collected) {
				return { error: tr(lang, `unclosed quote in -m / --message: ${collected.unclosed}`, `-m / --message 的引号未闭合：${collected.unclosed}`) };
			}
			i = collected.endIndex;
			const joined = stripMatchingQuotes(collected.raw);
			if (!joined) return { error: tr(lang, "-m / --message needs a non-empty commit message", "-m / --message 需要提供非空提交说明") };
			message = joined;
			continue;
		}
		if (token.startsWith("--message=")) {
			// The attached `--message=` value can itself be quoted: `--message="fix typo"` arrives split into `--message="fix` + `typo"`.
			const collected = joinQuoted(token.slice("--message=".length), i);
			if ("unclosed" in collected) {
				return { error: tr(lang, `unclosed quote in --message=: ${collected.unclosed}`, `--message= 的引号未闭合：${collected.unclosed}`) };
			}
			i = collected.endIndex;
			const val = stripMatchingQuotes(collected.raw);
			if (!val) return { error: tr(lang, "--message= needs a non-empty commit message", "--message= 需要提供非空提交说明") };
			message = val;
			continue;
		}
		if (token.startsWith("-")) {
			return {
				error: tr(
					lang,
					`Unknown merge option: ${token} (supported: --squash, --no-ff, -m <message>)`,
					`不认识的合并选项：${token}（支持 --squash、--no-ff、-m <提交说明>）`,
				),
			};
		}
		if (taskId) {
			return {
				error: tr(
					lang,
					`merge handles one task id at a time (got ${taskId} and ${token}); quote multi-word messages (-m "...")`,
					`merge 一次只能处理一个任务编号（收到 ${taskId} 与 ${token}）：多词提交说明请用引号括起来（-m "..."）`,
				),
			};
		}
		taskId = token;
	}
	return {
		...(taskId ? { taskId } : {}),
		...(strategy ? { strategy } : {}),
		...(message ? { message } : {}),
	};
}

export function parseWorktreeDropArgs(args: readonly string[], lang: OrdonLanguage = "zh"): {
	taskId?: string;
	all?: boolean;
	force: boolean;
	error?: string;
} {
	let taskId: string | undefined;
	let all = false;
	let force = false;
	for (const token of args) {
		if (token === "--force" || token === "-f") {
			force = true;
			continue;
		}
		if (token === "--all" || token === "all") {
			all = true;
			continue;
		}
		if (token.startsWith("-")) {
			return {
				force,
				all,
				error: tr(
					lang,
					`Usage: drop [--force] <taskId> or drop --all; unknown drop option: ${token}`,
					`用法：drop [--force] <taskId> 或 drop --all；不认识的丢弃选项：${token}`,
				),
			};
		}
		if (taskId) {
			return {
				force,
				all,
				error: tr(
					lang,
					`Usage: drop handles one task id at a time (got ${taskId} and ${token}); use drop --all for batches`,
					`用法：drop 一次只能丢弃一个任务编号（收到 ${taskId} 与 ${token}）；批量请用 drop --all`,
				),
			};
		}
		taskId = token;
	}
	if (all && taskId) {
		return {
			force,
			all,
			error: tr(lang, `Usage: --all cannot be combined with task id ${taskId}`, `用法：--all 不能与任务编号 ${taskId} 同时使用`),
		};
	}
	return { taskId, all, force };
}

export function parseWorktreeShowArgs(args: readonly string[], lang: OrdonLanguage = "zh"): {
	taskId?: string;
	error?: string;
} {
	let taskId: string | undefined;
	for (const token of args) {
		if (token.startsWith("-")) {
			return {
				error: tr(
					lang,
					`Usage: show <taskId>; unknown show option: ${token}`,
					`用法：show <taskId>；不认识的显示选项：${token}`,
				),
			};
		}
		if (taskId) {
			return {
				error: tr(
					lang,
					`Usage: show handles one task id at a time (got ${taskId} and ${token})`,
					`用法：show 一次只能显示一个任务编号（收到 ${taskId} 与 ${token}）`,
				),
			};
		}
		taskId = token;
	}
	return taskId ? { taskId } : {};
}

export function parseWorktreeListArgs(args: readonly string[], lang: OrdonLanguage = "zh"): { error?: string } {
	const extra = args[0];
	if (extra === undefined) return {};
	return {
		error: tr(
			lang,
			`Usage: /ordon worktree list takes no arguments; unexpected argument: ${extra}`,
			`用法：/ordon worktree list 不接受任何参数；收到多余参数：${extra}`,
		),
	};
}

export function parseWorktreePruneArgs(args: readonly string[], lang: OrdonLanguage = "zh"): {
	allTeams: boolean;
	includeSquashed: boolean;
	dryRun: boolean;
	error?: string;
} {
	let allTeams = false;
	let includeSquashed = false;
	let dryRun = false;
	for (const token of args) {
		if (token === "--all-teams") {
			allTeams = true;
			continue;
		}
		if (token === "--include-squashed") {
			includeSquashed = true;
			continue;
		}
		if (token === "--dry-run") {
			dryRun = true;
			continue;
		}
		return {
			allTeams,
			includeSquashed,
			dryRun,
			error: tr(
				lang,
				`Usage: /ordon worktree prune [--all-teams] [--include-squashed] [--dry-run]; unknown option: ${token}`,
				`用法：/ordon worktree prune [--all-teams] [--include-squashed] [--dry-run]；不认识的选项：${token}`,
			),
		};
	}
	return { allTeams, includeSquashed, dryRun };
}

function workflowOwnershipBlockReason(
	runtime: OrdonCommandDeps["runtime"],
	taskId: string,
	lang: OrdonLanguage = "en",
): string | undefined {
	// OrdonCommandDeps narrows runtime.paths (no workflows field); prefer the real full paths when present and fall back
	// to joining `workflows.json` under the team state root `raw.root` (never pass `raw.root` as projectRoot to ordonPaths).
	const raw = runtime.paths as (OrdonCommandDeps["runtime"]["paths"] & { workflows?: string }) | undefined;
	const paths: { workflows: string } | undefined =
		typeof raw?.workflows === "string"
			? { workflows: raw.workflows }
			: raw?.root
				? { workflows: join(raw.root, "workflows.json") }
				: undefined;
	return workflowWorktreeOwnershipBlockReason(paths, taskId, lang);
}

export async function handleWorktreeCommand(rest: string[], deps: OrdonCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const action = rest[0];
	const mergeParsed = action === "merge" ? parseWorktreeMergeArgs(rest.slice(1), lang) : undefined;
	if (mergeParsed?.error) {
		notify(ctx, mergeParsed.error, "warning");
		return;
	}
	const dropParsed = action === "drop" ? parseWorktreeDropArgs(rest.slice(1), lang) : undefined;
	if (dropParsed?.error) {
		notify(ctx, dropParsed.error, "warning");
		return;
	}
	const pruneParsed = action === "prune" ? parseWorktreePruneArgs(rest.slice(1), lang) : undefined;
	if (pruneParsed?.error) {
		notify(ctx, pruneParsed.error, "warning");
		return;
	}
	const showParsed = action === "show" ? parseWorktreeShowArgs(rest.slice(1), lang) : undefined;
	if (showParsed?.error) {
		notify(ctx, showParsed.error, "warning");
		return;
	}
	const listParsed = action === "list" ? parseWorktreeListArgs(rest.slice(1), lang) : undefined;
	if (listParsed?.error) {
		notify(ctx, listParsed.error, "warning");
		return;
	}
	const taskId = action === "merge" ? mergeParsed?.taskId : action === "drop" ? dropParsed?.taskId : action === "show" ? showParsed?.taskId : rest[1];
	if (!action || action === "list") {
		const records = runtime.worktreeList();
		notify(ctx,
			records.length === 0
				? tr(
					lang,
					"No isolated tasks: temp worktrees are only created for parallel writes; serial runs and non-git repos stay in the main directory",
					"没有隔离中的任务：并行写才会建临时 worktree，串行/非 git 仓库一直在主目录跑",
				)
				: [
					tr(lang, `${records.length} isolated worktree(s):`, `共 ${records.length} 个隔离目录：`),
					...records.map((r) => {
						const delivery = inspectWorktreeDeliveryState(r);
						return tr(
							lang,
							`${r.taskId}  ${r.branch || "(no branch)"}  base ${r.base || "unknown"}  [${delivery.badge}]  ${r.path}`,
							`${r.taskId}  ${r.branch || "(无分支)"}  基线 ${r.base || "未知"}  [${delivery.badgeZh}]  ${r.path}`,
						);
					}),
					tr(
						lang,
						"Tip: handle one with /ordon worktree show|merge|drop <taskId>; safely clean stale entries with /ordon worktree prune [--all-teams] [--include-squashed] [--dry-run]; discard in bulk with /ordon worktree drop --all",
						"提示：单条处理用 /ordon worktree show|merge|drop <taskId>；安全清理失效项用 /ordon worktree prune [--all-teams] [--include-squashed] [--dry-run]；批量丢弃用 /ordon worktree drop --all",
					),
				].join("\n"),
			"info",
		);
		return;
	}
	if (action === "prune") {
		if (!runtime.pruneWorktrees) {
			notify(ctx, tr(lang, "This runtime does not support worktree prune", "当前运行时不支持 worktree prune"), "warning");
			return;
		}
		const result = runtime.pruneWorktrees({
			pruneOrphanBranches: true,
			...(pruneParsed?.allTeams ? { allTeams: true } : {}),
			...(pruneParsed?.includeSquashed ? { includeSquashed: true } : {}),
			...(pruneParsed?.dryRun ? { dryRun: true } : {}),
		});
		notify(ctx, humanText(lang, result), result.ok ? "info" : "warning");
		return;
	}
	if (action === "drop" && dropParsed?.all) {
		const teamName = deps.currentTeam?.() ?? runtime.paths.teamName;
		const records = runtime.worktreeList();
		const artifacts = worktreeArtifacts(ctx.cwd, teamName);
		if (records.length === 0 && artifacts.length === 0) {
			notify(ctx, tr(lang, "No isolated worktrees to clean up", "没有待清理的隔离目录"), "info");
			return;
		}
		const count = Math.max(records.length, artifacts.length);
		// Fail-closed: never let bulk discard bypass the workflow settlement contract for active/unsettled workflow worktrees.
		const wfOwnedRecords = records
			.map((record) => ({ taskId: record.taskId, reason: workflowOwnershipBlockReason(runtime, record.taskId, lang) }))
			.filter((item): item is { taskId: string; reason: string } => Boolean(item.reason));
		if (wfOwnedRecords.length > 0) {
			notify(
				ctx,
				[
					tr(
						lang,
						"Refused: cannot discard all worktrees while active/unsettled workflow worktrees exist:",
						"拒绝批量丢弃：仍有活跃/未结算 workflow 拥有的工作树：",
					),
					...wfOwnedRecords.map((item) => `- ${item.taskId}: ${item.reason}`),
					tr(
						lang,
						"Settle each workflow with finish_wf({ wfId, merge: true }) or finish_wf({ wfId, outcome: \"cancelled\" }) first.",
						"请先用 finish_wf({ wfId, merge: true }) 或 finish_wf({ wfId, outcome: \"cancelled\" }) 结算对应 workflow。",
					),
				].join("\n"),
				"warning",
			);
			return;
		}
		const ok = await withDialogGuard(() =>
			ctx.ui.confirm(
				tr(lang, "Discard all isolated worktrees", "批量丢弃隔离目录"),
				tr(
					lang,
					`This force-discards all ${count} isolated worktree/index item(s) and ordon/* temp branches; unmerged changes will be lost. Continue?`,
					`将强制丢弃全部 ${count} 项隔离目录/索引及 ordon/* 临时分支，未合并的改动会丢失。确认继续？`,
				),
			),
		);
		if (!ok) {
			notify(ctx, tr(lang, "Cancelled", "已取消"), "info");
			return;
		}
		const result = runtime.settleAllWorktrees
			? await runtime.settleAllWorktrees({ force: true })
			: runtime.discardAllWorktrees({ force: true });
		notify(ctx, humanText(lang, result), result.ok ? "info" : "warning");
		return;
	}
	if (!taskId) {
		notify(ctx,
			action === "merge"
				? tr(
					lang,
					'Usage: /ordon worktree merge <taskId> [--squash|--no-ff] [-m "message"] (a task id is still required when only -m is given)',
					'用法：/ordon worktree merge <taskId> [--squash|--no-ff] [-m "提交说明"]（只写 -m 说明时仍需任务编号）',
				)
				: tr(
					lang,
					"Usage: /ordon worktree list | show <taskId> | merge <taskId> | drop [--force] <taskId> | drop --all | prune",
					"用法：/ordon worktree list | show <taskId> | merge <taskId> | drop [--force] <taskId> | drop --all | prune",
				),
			"warning",
		);
		return;
	}
	if (action === "show") {
		const result = runtime.inspectWorktree(taskId);
		const m = humanText(lang, result);
		notify(ctx, result.diff ? `${m}\n\n${result.diff}` : m, result.ok ? "info" : "error");
		return;
	}
	if (action === "merge" || action === "drop") {
		// Fail-closed: direct CLI merge/drop must not bypass the workflow settlement contract (same guard as the tool and member RPC layers).
		const wfOwned = workflowOwnershipBlockReason(runtime, taskId, lang);
		if (wfOwned) {
			notify(ctx, wfOwned, "warning");
			return;
		}
		const force = action === "drop" && (dropParsed?.force ?? false);
		const strategy = mergeParsed?.strategy;
		const message = mergeParsed?.message;
		// Nested targets (merges into a department main branch) always go three-way --no-ff; an unusable squash is rejected before confirmation and before any Git/directory change.
		// Shares resolveMergeTarget's canonical check with the real merge and the boss-tool precheck, tolerating legacy records whose parentPath points at a root alias.
		const mergeRecord = action === "merge" ? runtime.worktreeList().find((record) => record.taskId === taskId) : undefined;
		const targetPlan = mergeRecord ? resolveMergeTarget(mergeRecord, strategy ? { strategy } : {}) : undefined;
		if (targetPlan && !targetPlan.ok) {
			notify(ctx, pickLang(lang, { en: targetPlan.reason, zh: targetPlan.reasonZh ?? targetPlan.reason }), "warning");
			return;
		}
		const nestedTarget = targetPlan?.ok === true && targetPlan.plan.isNested;
		const verb =
			action === "merge"
				? tr(
					lang,
					`merge back into the registered base branch${
						strategy === "no-ff"
							? " (--no-ff keeps the branch merge commit)"
							: strategy === "squash"
								? " (--squash compacts into a single linear commit)"
								: nestedTarget
									? " (nested department targets default to a --no-ff three-way merge that preserves the base)"
									: " (root main branch defaults to squash — a single linear commit)"
					}`,
					`合并回登记的基线分支${
						strategy === "no-ff"
							? "（--no-ff 保留分支合并提交）"
							: strategy === "squash"
								? "（--squash 压缩为单条线性提交）"
								: nestedTarget
									? "（嵌套部门目标默认 --no-ff 三路合并保基线）"
									: "（根主分支默认 squash 线性单提交）"
					}`,
				)
				: tr(lang, "discard (the changes are no longer wanted)", "丢弃（改动不要了）");
		const ok = await withDialogGuard(() =>
			ctx.ui.confirm(
				tr(lang, "Handle isolated task", "处理隔离任务"),
				tr(lang, `Task ${taskId}: ${verb}?`, `任务 ${taskId}：${verb}？`),
			),
		);
		if (!ok) {
			notify(ctx, tr(lang, "Cancelled", "已取消"), "info");
			return;
		}
		// When the safe entry point exists, always use it (it releases the resident manager of the department main branch only after the precheck passes and rebinds on failure); legacy stubs fall back to the synchronous implementation.
		const mergeOpts = {
			// The CLI is the foreground operator with no usable member identity: `runtime.focus` is only UI focus, may be any member
			// and may be switched away, so treating it as the requester would let anyone borrow focus into the "manager self-merge" exemption.
			// No requester is passed here, so the resident-manager check on the target department tree fails closed; only runtime-delivery
			// member RPCs (verified generation, with the member session waiting synchronously for the receipt) may pass their own identity.
			...(strategy ? { strategy } : {}),
			...(message ? { message } : {}),
		};
		const result = runtime.settleWorktree
			? await runtime.settleWorktree(taskId, action, { force, ...(action === "merge" ? mergeOpts : {}) })
			: action === "merge" ? runtime.mergeWorktree(taskId, mergeOpts) : runtime.discardWorktree(taskId, { force });
		notify(ctx, humanText(lang, result), result.ok ? "info" : "warning");
		return;
	}
	notify(ctx,
		tr(lang, `Unknown subcommand: worktree ${action}`, `不认识的子命令：worktree ${action}`),
		"warning",
	);
}

export function handleSwitchCommand(restText: string, deps: OrdonCommandDeps): void {
	const { runtime, ui, ctx } = deps;
	const lang = langOf(deps);
	const parsedWant = unquoteSingleArg(restText, lang);
	if (!parsedWant.ok) {
		notify(ctx, parsedWant.message, "warning");
		return;
	}
	const want = parsedWant.value;
	let target = want;
	if (!want) {
		const rows = cliMemberRows(runtime);
		const current = runtime.focus;
		const who = sanitizeCellText(rows.find((row) => row.name === current)?.codename ?? current ?? "boss");
		const body = renderRoster(rows, current, runtime.departmentLines?.(), lang);
		notify(ctx,
			[
				tr(lang, `Talking to: ${who}`, `对话对象：${who}`),
				...body,
				tr(lang, "Usage: /ordon switch <number|codename|name|boss>", "用法：/ordon switch <编号|代号|name|boss>"),
			].join("\n"),
			"info",
		);
		return;
	}
	if (/^\d+$/.test(want) || want.startsWith("name:")) {
		const deptLines = runtime.departmentLines?.();
		const order = deptLines?.some((d) => (d.depth ?? 1) > 1 || Boolean(d.parent))
			? deptLines.map((d) => d.name)
			: undefined;
		const roster = [...numberedRoster(cliMemberRows(runtime), order).values()].flat();
		const exact = want.startsWith("name:");
		let exactName = exact ? want.slice(5) : "";
		if (exact) {
			const parsedName = unquoteSingleArg(exactName, lang);
			if (!parsedName.ok) {
				notify(ctx, parsedName.message, "warning");
				return;
			}
			exactName = parsedName.value;
		}
		const selected = exact ? roster.find(({ member }) => member.name === exactName) : roster[Number(want) - 1];
		if (!selected) {
			notify(ctx,
				exact
					? tr(lang, `No such member: ${sanitizeCellText(exactName)}`, `没有这个成员：${sanitizeCellText(exactName)}`)
					: tr(lang, `No member with number ${want}; run /ordon status to see the current numbers.`, `没有编号 ${want} 的成员，用 /ordon status 查看当前编号。`),
				"error",
			);
			return;
		}
		target = selected.member.name;
	} else {
		target = want === "boss" ? "boss" : resolveMemberIdentifier(cliMemberRows(runtime), want);
	}
	const result = runtime.focusOn(target);
	if (!result.ok) {
		notify(ctx, humanText(lang, result), "error");
		return;
	}
	ui.refresh();
	notify(ctx,
		result.who === "boss"
			? tr(lang, "Back to boss: your input now goes straight to the boss", "回到 boss：之后输入直接给老板")
			: tr(
				lang,
				`You are now talking directly to ${sanitizeCellText(result.who)}; boss keeps collecting reports in the background. /ordon switch boss goes back to the boss`,
				`现在直接和 ${sanitizeCellText(result.who)} 说话；boss 仍在后台收报告。/ordon switch boss 回到老板`,
			),
		"info",
	);
}

/**
 * `/ordon doctor [--env | --preview | --fix]` and `/ordon reconcile [--apply]`:
 * - `--env` / `env`: read-only local environment readiness check only (Node, TS runtime, Git/worktree, config, runtime version, role models, sandbox).
 * - Default (no flags or `--preview` / `--dry-run`): read-only environment readiness check + cross-ledger consistency preview (zero disk writes).
 * - `--fix` / `--apply` (or `fix` / `apply`): idempotently execute safe deterministic state repairs (never auto-modifies environment or user config).
 */
export async function handleDoctorCommand(rest: string[], deps: OrdonCommandDeps): Promise<void> {
	const { ctx, runtime } = deps;
	const lang = langOf(deps);
	let apply = false;
	let envOnly = false;
	const extra: string[] = [];
	for (const raw of rest) {
		const token = raw.trim().toLowerCase();
		if (!token) continue;
		if (token === "--fix" || token === "fix" || token === "--apply" || token === "apply") {
			apply = true;
		} else if (token === "--env" || token === "env") {
			envOnly = true;
		} else if (token === "--preview" || token === "preview" || token === "--dry-run" || token === "dry-run") {
			// Explicit preview flag (default).
		} else {
			extra.push(raw);
		}
	}
	if (extra.length > 0) {
		notify(
			ctx,
			tr(
				lang,
				`Unknown option(s) for /ordon doctor: ${extra.join(", ")}. Usage: /ordon doctor [--env | --preview | --fix] (or /ordon reconcile [--apply])`,
				`/ordon doctor 未知参数：${extra.join("、")}。用法：/ordon doctor [--env | --preview | --fix]（或 /ordon reconcile [--apply]）`,
			),
			"warning",
		);
		return;
	}
	if (envOnly && apply) {
		notify(
			ctx,
			tr(
				lang,
				"`--env` is strictly read-only and cannot be combined with `--fix`/`--apply` (doctor never auto-modifies environment or config).",
				"`--env` 为纯只读环境检查，不可与 `--fix`/`--apply` 同时使用（doctor 绝不自动修改运行环境或用户配置）。",
			),
			"warning",
		);
		return;
	}

	const runEnvCheck = (): EnvDoctorReport | undefined => {
		if (typeof runtime.inspectEnvironment === "function") {
			return runtime.inspectEnvironment();
		}
		if (ctx.cwd) {
			return inspectEnvironmentReadiness(ordonPaths(ctx.cwd));
		}
		return undefined;
	};

	if (envOnly) {
		const envReport = runEnvCheck();
		if (!envReport) {
			notify(
				ctx,
				tr(
					lang,
					"Environment readiness check is unavailable on the current runtime.",
					"当前运行时不支持环境就绪检查。",
				),
				"warning",
			);
			return;
		}
		const text = formatEnvironmentReadinessReport(envReport, lang);
		const level = envReport.status === "blocked" ? "error" : envReport.status === "ready_with_warnings" ? "warning" : "info";
		notify(ctx, text, level);
		return;
	}

	if (typeof runtime.reconcileState !== "function") {
		notify(
			ctx,
			tr(
				lang,
				"State doctor is unavailable on the current runtime.",
				"当前运行时不支持状态诊断与协调。",
			),
			"warning",
		);
		return;
	}
	const envReport = !apply ? runEnvCheck() : undefined;
	const result = await runtime.reconcileState({ apply });
	if (result.appliedCount > 0) {
		deps.onExternalStateChange?.();
	}
	const stateText = formatStateReconcileReport(result, lang);
	const text = envReport ? `${formatEnvironmentReadinessReport(envReport, lang)}\n\n${stateText}` : stateText;
	const stateLevel =
		result.after.counts.total > 0
			? result.after.counts.manual > 0 && result.applied
				? "warning"
				: !result.applied
					? "warning"
					: "info"
			: "info";
	const level =
		envReport?.status === "blocked"
			? "error"
			: stateLevel === "warning" || envReport?.status === "ready_with_warnings"
				? "warning"
				: "info";
	notify(ctx, text, level);
}
