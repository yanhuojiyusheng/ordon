import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { withPathLock } from "../project/lock.ts";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import type { TaskOutcome, TimeoutDiagnostic } from "../rack/host.ts";

/**
 * Outcome of a non-blocking state-file read (`readRegularFileDetailedSync`).
 *
 * `missing` and `fifo` are safe "degrade to empty" placeholders; `not-regular` is a directory or other special file
 * that callers with fail-closed contracts must treat as an error; `error` carries any other open/read failure.
 */
export type RegularFileReadResult =
	| { ok: true; text: string; bytes: Buffer }
	| { ok: false; reason: "missing" }
	| { ok: false; reason: "fifo" }
	| { ok: false; reason: "not-regular"; detail: string }
	| { ok: false; reason: "error"; error: unknown };

/**
 * Read a state file without ever blocking on a FIFO or special file.
 *
 * `readFileSync(path)` blocks synchronously forever when the path is occupied by a FIFO with no writer (hanging the
 * whole foreground event loop), and `existsSync` + `readFileSync` leaves a TOCTOU window. Opening with `O_NONBLOCK`
 * returns immediately for a FIFO, and `fstat` on the same descriptor type-checks the inode that is actually read.
 */
export function readRegularFileDetailedSync(filePath: string): RegularFileReadResult {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const stats = fstatSync(fd);
		if (!stats.isFile()) {
			if (stats.isFIFO()) return { ok: false, reason: "fifo" };
			return { ok: false, reason: "not-regular", detail: stats.isDirectory() ? "directory" : "special file" };
		}
		const bytes = readFileSync(fd);
		return { ok: true, text: bytes.toString("utf8"), bytes };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { ok: false, reason: "missing" };
		// Some platforms reject opening a directory at open time instead of handing back an fd for fstat.
		if (code === "EISDIR") return { ok: false, reason: "not-regular", detail: "directory" };
		return { ok: false, reason: "error", error };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Convenience wrapper: the file's text only when it is a readable regular file; `undefined` for missing/FIFO/other failures. */
export function readRegularFileSync(filePath: string): string | undefined {
	const result = readRegularFileDetailedSync(filePath);
	return result.ok ? result.text : undefined;
}

/** Generate a unique task ID. */
export function makeTaskId(): string {
	const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
	return `t-${stamp}-${randomBytes(6).toString("hex")}`;
}

export const BOARD_UNCHANGED_MARKER = "(shared board unchanged; reuse the earlier text in this session)";
export const NOTES_UNCHANGED_MARKER = "(handover notes unchanged; reuse the earlier text in this session)";
export const FACTS_UNCHANGED_MARKER = "(shared facts unchanged; reuse the earlier text in this session)";
export const MAX_NOTES_CHARS = 4_000;
export const NOTES_TRIM_NOTICE = "(earlier handover notes were trimmed to the cap)";

/**
 * Drop the trailing lone high surrogate (its low half was cut away) so no half emoji is produced.
 * Shared by head+tail composite clipping and `clipText`, keeping text injected into prompts always valid.
 */
export function trimHighSurrogateTail(text: string): string {
	const last = text.length > 0 ? text.charCodeAt(text.length - 1) : 0;
	// 0xd800–0xdbff are high surrogates: their other half was cut away, so this lone half must be dropped.
	return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

/** Drop the leading low surrogate (its high half was cut away earlier) so the tail does not start with half an emoji. */
export function trimLowSurrogateHead(text: string): string {
	const first = text.length > 0 ? text.charCodeAt(0) : 0;
	// 0xdc00–0xdfff are low surrogates: their other half was cut away, so this lone half must be dropped.
	return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text;
}

/**
 * Clip a single line of text to at most `budget` characters (the trailing ellipsis counts by default).
 *
 * When the cut lands inside a surrogate pair (high/low halves of emoji and other supplementary-plane characters), step
 * back one position before appending the ellipsis, so the output stays a valid string and never carries half a surrogate
 * into the prompt; the length never exceeds the original budget. When the caller appends its own "… (see …)" hint line,
 * pass `suffix: ""` to clip without appending, still measuring against `budget`.
 */
export function clipText(text: string, budget: number, suffix = "…"): string {
	const limit = Math.max(1, budget);
	if (text.length <= limit) return text;
	// Reserve budget by the suffix's actual length: with `suffix: ""` no slot should be wasted, while the ellipsis still takes 1.
	const keep = Math.max(0, limit - suffix.length);
	return `${trimHighSurrogateTail(text.slice(0, keep))}${suffix}`;
}

const TIMEOUT_DETAIL_MAX = 240;
const WORKTREE_PNPM_ENV_PREFIX_RE =
	/^(?:(?:export PAGER=cat GIT_PAGER=cat MANPAGER=cat GIT_TERMINAL_PROMPT=0 CI=1 DEBIAN_FRONTEND=noninteractive\r?\n|exec <\/dev\/null\r?\n|\$env:PAGER = 'cat'; \$env:GIT_PAGER = 'cat'; \$env:GIT_TERMINAL_PROMPT = '0'; \$env:CI = '1'\r?\n)*)(?:export pnpm_config_verify_deps_before_run=false\r?\n(?:export PATH='(?:[^']|'\\'')*':"\$PATH"\r?\n)?|\$env:pnpm_config_verify_deps_before_run = 'false'\r?\n(?:\$env:PATH = '(?:[^']|'')*;' \+ \$env:PATH\r?\n)?)?/;
/** Single-line double/single quoted string patterns supporting backslash-escaped quotes (`"(?:\\.|[^"\\\n])*"`). */
const QUOTED_DOUBLE_VALUE = String.raw`"(?:\\.|[^"\\\n])*"`;
const QUOTED_SINGLE_VALUE = String.raw`'(?:\\.|[^'\\\n])*'`;
const QUOTED_VALUE_OR = `${QUOTED_DOUBLE_VALUE}|${QUOTED_SINGLE_VALUE}`;
const SECRET_ASSIGN_RE = new RegExp(
	String.raw`(\b(?:\\?["'])?([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PGPASS|PASS|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|ACCOUNT[-_]?KEY|AUTH(?:ORIZATION)?|CREDENTIAL|COOKIE|SESSION[-_]?ID|MYSQL[-_]?PWD)[A-Za-z0-9_.-]*)(?:\\?["'])?\s*(?::[ \t]*=|=)(?!=|>)\s*)(${QUOTED_VALUE_OR}|[^\s;&|\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]+)`,
	"gi",
);
/** Unquoted JS/TS keywords and literals on the RHS of `=` that are never credentials (`inToken = false`, `token = null`). */
const CODE_ASSIGN_NON_SECRET_RE =
	/^(?:true|false|null|undefined|void|this|super|new|await|async|function|class|typeof|keyof|readonly|return|throw|NaN|Infinity|string|number|boolean|unknown|any|never|object|symbol|bigint)[,;)\]}]*$/;
/** Code declaration keywords immediately preceding a variable assignment (`const nextToken = ...`, `let inToken = ...`). */
const CODE_DECL_BEFORE_ASSIGN_RE = /\b(?:const|let|var|readonly|private|public|protected|static|return)\s+$/;
/** Unquoted JS/TS no-arg call / indexing / dot-property chains on the RHS of code assignments. */
const CODE_ASSIGN_EXPR_RE =
	/^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*|\(\)|\[[^\s[\]]*\])+[,;)\]}]*$/;
/** Unquoted single bare function call with arguments (`stripMarks(rawToken)`, `getNext(i)`) on the RHS of code assignments. */
const CODE_ASSIGN_SINGLE_CALL_RE = /^[A-Za-z_$][A-Za-z0-9_$]*\([^)]*[,;)\]}]*$/;
/** Unquoted plain identifier on the RHS of a code declaration (`const nextToken = rawToken;`). */
const CODE_PLAIN_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*[,;)\]}]*$/;
/** Lexer/parser state identifiers (`inToken`, `nextToken`, `rawToken`, …) whose unquoted code assignments are not secrets. */
const PARSER_TOKEN_IDENT_RE =
	/^(?:in|is|has|next|prev|cur|current|first|last|raw|clean|peek|read|scan|parse|flush|shell|word)Tokens?$/;
/**
 * Credential keys are matched by whole word segments rather than substrings, so camelCase / snake_case / kebab-case
 * spellings (`secretKey`, `passwordHash`, `api-secret`, …) match while ordinary words (`tokenizer`, `secretary`,
 * `keyboard`, `author`, `publicKey`) stay untouched.
 */
/** Candidate `key:` prefixes; keys may be wrapped in plain or backslash-escaped quotes (`"token":`, `\"token\":`). */
const COLON_PREFIX_RE = /(?<![A-Za-z0-9_.-])((?:\\?["'])?[A-Za-z0-9_.-]*(?:\\?["'])?[ \t]*:(?![ \t]*=)[ \t]*)/g;
const MAX_COLON_BRACE_CHARS = 512;
/** Numeric / formatted token counters (e.g. `128000`, `12,345`, `12.5k / 200k`, `12345 (cached 4000)`). */
const COLON_NUMERIC_VALUE_RE =
	/^\d[\d,]*(?:\.\d+)?[kKmMbB]?(?:\s*\/\s*\d[\d,]*(?:\.\d+)?[kKmMbB]?)?(?:\s*\([A-Za-z0-9_., /%-]*\d[A-Za-z0-9_., /%-]*\))?$/;
/** Unquoted JSON/TS type or literal keywords that are never credentials (`{"token": null}`, `{ token: string }`). */
const COLON_NON_SECRET_LITERAL_RE =
	/^(?:null|true|false|undefined|string|number|boolean|unknown|any|void|never|object|symbol|bigint)$/i;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
/**
 * Sensitive long options that take a value: split into an "equals form" and a "space form".
 *
 * A single merged regex (`(?:=|\s+)` followed by any non-empty token) would let a "valueless sensitive option" swallow the
 * next flag: in `deploy --no-auth --api-key <secret>`, `--no-auth` would take `--api-key` as its value and the secret would
 * survive verbatim after redaction. The space form therefore additionally requires "the next token is not a flag"; the
 * equals form is exempt (`--password=-x` is still a value). A leading `-` is a necessary condition, so prose about tokens
 * is not hit accidentally; non-sensitive option names such as `--region cn-north-1` do not match the keywords and are kept.
 */
const FLAG_NAME = "(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|AUTH(?:ORIZATION)?|CREDENTIAL|COOKIE|SESSION[-_]?ID)";
const FLAG_SECRET_EQ_RE = new RegExp(`(\\s|^)(--?[A-Za-z0-9_.-]*${FLAG_NAME}[A-Za-z0-9_.-]*)[ \\t]*=[ \\t]*(${QUOTED_VALUE_OR}|[^\\s;|&]+)`, "gi");
const FLAG_SECRET_SPACE_RE = new RegExp(`(\\s|^)(--?[A-Za-z0-9_.-]*${FLAG_NAME}[A-Za-z0-9_.-]*)[ \\t]+(${QUOTED_VALUE_OR}|(?!-)[^\\s;|&]+)`, "gi");
const KNOWN_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:sk_live_|sk_test_|rk_live_|rk_test_)[A-Za-z0-9]{16,}|gh[po]_[A-Za-z0-9]{10,}|gh[sur]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{16,}|glptt-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|dckr_pat_[A-Za-z0-9_-]{16,}|dop_v1_[A-Za-z0-9_-]{16,}|sq0atp-[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]{16,})*|hf_[A-Za-z0-9]{16,}|PMAK-[A-Za-z0-9_-]{16,}|lin_api_[A-Za-z0-9_-]{16,}|snyk_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{16,}|pypi-[A-Za-z0-9_-]{16,}|shpat_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AGE-SECRET-KEY-1[0-9A-Z]{20,})\b/g;
/** Bare three-part JSON Web Tokens (`eyJ….eyJ….sig`), including base64url signatures ending with `-`. */
const JWT_TOKEN_RE = /(?<![A-Za-z0-9_.-])eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
/** Bare Google OAuth 2.0 access tokens (`ya29.…`), preserving any trailing sentence punctuation. */
const GOOGLE_OAUTH_TOKEN_RE = /(?<![A-Za-z0-9_.-])ya29\.[A-Za-z0-9._-]{15,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/g;
/**
 * Slack incoming webhook URLs (`https://hooks.slack.com/services/T…/B…/…` and workflow webhooks): the path segments
 * are the credential, so only those are masked while the host stays readable.
 */
const SLACK_WEBHOOK_URL_RE = /(\bhttps?:\/\/hooks\.slack\.com\/(?:services|workflows)\/)[A-Za-z0-9_/-]+/g;
/**
 * Private-key PEM blocks (`-----BEGIN ... PRIVATE KEY-----` … `-----END ... PRIVATE KEY-----`), including single-line,
 * multi-line, CRLF, and literal `\n` escape spellings found in JSON/log strings. Replacing the whole block keeps the
 * base64 body from surviving regardless of surrounding quoting or assignment syntax.
 */
const PEM_PRIVATE_KEY_HEADER_RE = /^-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/;
const PEM_PRIVATE_KEY_FOOTER_RE = /-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g;

function redactPemPrivateKeys(text: string): string {
	if (!text.includes("-----BEGIN ")) return text;
	let out = "";
	let cursor = 0;
	while (cursor < text.length) {
		const beginIdx = text.indexOf("-----BEGIN ", cursor);
		if (beginIdx < 0) {
			out += text.slice(cursor);
			break;
		}
		const headerMatch = PEM_PRIVATE_KEY_HEADER_RE.exec(text.slice(beginIdx));
		if (!headerMatch) {
			out += text.slice(cursor, beginIdx + 11);
			cursor = beginIdx + 11;
			continue;
		}
		PEM_PRIVATE_KEY_FOOTER_RE.lastIndex = beginIdx + headerMatch[0].length;
		const footerMatch = PEM_PRIVATE_KEY_FOOTER_RE.exec(text);
		if (!footerMatch) {
			// No matching END marker exists anywhere after this point: stop scanning in O(n).
			out += text.slice(cursor);
			break;
		}
		out += text.slice(cursor, beginIdx);
		out += "[REDACTED_PEM_KEY]";
		cursor = footerMatch.index + footerMatch[0].length;
	}
	return out;
}
/** HashiCorp Vault service/batch/recovery tokens (`hvs.`, `hvb.`, `hvr.`). */
const VAULT_TOKEN_RE = /\b(?:hvs|hvb|hvr)\.[A-Za-z0-9_-]{4,}\b/g;
/**
 * Credentials in schemeful URLs/DSNs (`scheme://user:pass@host`, `scheme://:pass@host`, `scheme://token@host`).
 * The scheme is matched generically so database/message/protocol DSNs (mysql, mongodb+srv, redis, amqps, mssql, …) are
 * covered without enumerating them; the authority stops at `/`, `?` or `#`, and a single-token `git@` username is kept
 * so `ssh://git@github.com/org/repo.git` is not mistaken for a credential (scp-style `git@github.com:org/repo.git` has no
 * `://` and never matches).
 */
const URL_CRED_RE = /(\b([a-z][a-z0-9+.-]*):\/\/)(?:(?:[^/\s@?#:]*):([^/\s@?#]+)|([^/\s@?#:]+))@/gi;
/** Query-string credentials: AWS presigned signatures and generic `signature=`/`sig=` values. */
const QUERY_SECRET_RE = /([?&](?:X-Amz-Signature|signature|sig)=)([^&\s"'<>\\`;|#]+)/gi;
/**
 * Colon-separated credential headers (`Cookie: …`, `X-Api-Key: …`, `Authorization: Digest …`).
 *
 * A line-start (or indented) header value runs to the end of the line: quoted parameters and loose `,`/`;`/space separators
 * must all be masked (`Cookie: a="x" ; b=SECRET`, `Authorization: Digest username="u" response="SECRET"`). The header is
 * line-scoped, so surrounding report text stays intact, and ordinary prose (`the cookie policy: …`) never matches this anchored form.
 */
const HEADER_CRED_RE =
	/(^[ \t]*)((?:cookie|set-cookie|x-cookie|authorization|proxy-authorization|private-token|x-gitlab-token|x-api-key|x-auth-token|x-access-token|x-session-id|x-csrf-token|api-key)\s*["']?\s*:\s*)([^\r\n]+)/gim;
const QUOTED_HEADER_NAME_SRC =
	"(?:cookie|set-cookie|x-cookie|authorization|proxy-authorization|private-token|x-gitlab-token|x-api-key|x-auth-token|x-access-token|x-session-id|x-csrf-token|api-key)";
/**
 * Quoted JSON/object credential headers (`"Authorization": "…"`, `'Cookie': '…'`).
 * The header name closes with its matching quote before `:`, so the value is always a structured header value.
 */
const JSON_HEADER_CRED_RE = new RegExp(
	String.raw`(["'])(${QUOTED_HEADER_NAME_SRC}\1\s*:\s*)("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?:\\.|[^"'\\\r\n,}\]]+))`,
	"gim",
);
/**
 * Whole-quoted HTTP header strings (`-H "Cookie: …"`, `"Authorization: Bearer …"`, `'X-Api-Key: …'`).
 * Each quote flavor terminates only at its matching closing quote so apostrophes (`'s`) inside `"..."` never truncate
 * or corrupt test names / prose.
 */
const QUOTED_STRING_HEADER_CRED_RE = new RegExp(
	String.raw`(")(${QUOTED_HEADER_NAME_SRC}\s*:\s*)((?:\\.|[^"\\\r\n])+)|(')(${QUOTED_HEADER_NAME_SRC}\s*:\s*)((?:\\.|[^'\\\r\n])+)`,
	"gim",
);
const QUOTED_AUTH_HEADER_RE = /^(?:proxy-)?authorization\s*:/i;
const QUOTED_AUTH_SCHEME_RE = /^(?:Bearer|Basic|Token|Negotiate|Digest|AWS4-HMAC-SHA256|ApiKey|MAC|HOBA|Mutual|OAuth)\b/i;

function isQuotedAuthHeaderCredential(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) return false;
	if (QUOTED_AUTH_SCHEME_RE.test(trimmed)) return true;
	if (!/\s/.test(trimmed)) return true;
	if (/[A-Za-z][A-Za-z0-9_-]*\s*=/.test(trimmed)) return true;
	return false;
}
/**
 * Credential headers embedded mid-sentence (`done PRIVATE-TOKEN: <secret> was used`).
 *
 * The line-start/quoted rule above deliberately ignores ordinary prose (`the cookie policy: …`). This rule only fires on
 * hyphenated credential header names, and the value stops at shell/punctuation delimiters so the words surrounding an
 * inline header survive.
 */
const INLINE_TOKEN_HEADER_CRED_RE = new RegExp(
	String.raw`((?:^|[^\w-])(?:private-token|x-gitlab-token|x-api-key|x-auth-token|x-access-token|x-session-id|x-csrf-token|x-cookie|api-key)\s*["']?\s*:\s*)(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"gi",
);
/**
 * Inline `Authorization`/`Proxy-Authorization` needs a real scheme: a bare `authorization: required` in prose stays green,
 * while `token`, `Bearer`, `Basic` and `Negotiate` values are masked. Digest/AWS4 params are handled separately below because
 * their value contains quoted, comma- or space-separated fields and must not leave a later `response=`/`Signature=` field behind.
 */
const INLINE_AUTH_CRED_RE = new RegExp(
	String.raw`((?:^|[^\w-])(?:proxy-)?authorization\s*["']?\s*:\s*(?:Bearer|Basic|Token|Negotiate)\b[ \t]+)(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"gi",
);
/** Digest/AWS4 `Authorization` parameters (comma- or space-separated, with quoted and escaped-quote support): mask the whole parameter list, stopping before closing delimiters or following prose. */
const INLINE_DIGEST_AUTH_CRED_RE =
	/((?:^|[^\w-])(?:proxy-)?authorization\s*["']?\s*:\s*(?:Digest|AWS4-HMAC-SHA256)\b[ \t]+)(?:[A-Za-z][A-Za-z0-9_-]*[ \t]*=[ \t]*(?:\\"(?:\\(?!").|[^"\\\n])*\\"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,"'\]}]+))(?:(?:[ \t]*,[ \t]*|[ \t]+)[A-Za-z][A-Za-z0-9_-]*[ \t]*=[ \t]*(?:\\"(?:\\(?!").|[^"\\\n])*\\"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,"'\]}]+))*/gi;
/**
 * Inline cookies must contain `name=value` pairs (or a credential-shaped bare token), and the header name is matched
 * case-insensitively because HTTP header names are case-insensitive (`cookie`, `cOoKiE`, `cOOKIE`). A `/`, `?` or `&`
 * before the name is a URL path/query, not a header. Pairs may be separated by the HTTP `;` or by a comma when logs
 * concatenate multiple `Set-Cookie` values; separators may be surrounded by spaces/tabs, and a comma/semicolon may be
 * followed by a quoted value without a name (`a=1, "..."`). When prose and a real header are indistinguishable, masking wins:
 * a quoted value or a pair after `the Cookie:` is conservatively redacted, while a bare short word (`the cookie: keep this text`)
 * stays green.
 */
const INLINE_COOKIE_CRED_RE =
	/((?:^|[^\w-/&?])(?:cookie|set-cookie)\s*["']?\s*:\s*)("[^"\n]*"|'[^'\n]*'|(?:[^\s"';|&,=]+[ \t]*=[ \t]*(?:"[^"\n]*"|'[^'\n]*'|[^\s"';|&,]+)|[^\s"';|&,]{6,})(?:[ \t]*[;,][ \t]*(?:[^\s"';|&,=]+[ \t]*=[ \t]*(?:"[^"\n]*"|'[^'\n]*'|[^\s"';|&,]+)|"[^"\n]*"|'[^'\n]*'|[^\s"';|&,]+))*)/gi;
/**
 * A short bare cookie value has no `=`/quote shape to distinguish it from prose, so it is masked unless a prose determiner
 * precedes the name (`the cookie: keep this text` stays green). Pair/quoted values above are masked regardless.
 */
const INLINE_COOKIE_BARE_RE =
	/((?:^|[^\w-/&?])(?<!\b(?:the|a|this|your|our|their)\s)(?:cookie|set-cookie)\s*["']?\s*:\s*)([^\s"';|&,]+)/gi;
/**
 * `curl -H/--header` arguments are a single shell token, so their value must not swallow the following URL.
 * Redact only when the token itself is a credential header (the whole value is masked, keeping the wrapping quotes); escaped
 * quotes inside a quoted argument are part of that token, so they must not end the match early. getopt short options accept an
 * attached value (`-H'Cookie: a=b'`, `-HX-Api-Key:secret`, `-HX-Api-Key: secret`), so `-H` may be followed directly by it.
 */
const FLAG_HEADER_CRED_RE = /((?:^|[ \t])(?:-H|--header)(?:[ \t]*=[ \t]*|[ \t]+|(?=[^\s=])))("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s;|&]+)/gi;
/**
 * Real boolean (no-argument) curl short options that may precede `-u`/`-U`/`-b` in a getopt cluster.
 * Value-taking short flags (`-X`, `-A`, `-o`, `-F`, `-d`, `-H`, `-r`, …) consume the rest of the token as their own
 * argument and MUST NOT be mistaken for a clustered credential flag (e.g. `-XPUT`, `-Acurl/8.0`, `-obody.txt`).
 */
const CURL_BOOL_SHORT_FLAGS = "[012346aBfgGiIjJklLMNOpqRsSvVZ]";
/** Standalone HTTP/file-transfer CLI client command in the current shell segment (excludes `http://` / `https://` URLs). */
const CLI_USER_CLIENT_RE = /(?:^|[\s"'`(/])(?:curl|wget|scp|sftp|https?(?!:\/\/))(?=$|\s)/;
const CURL_CLIENT_RE = /(?:^|[\s"'`(/])curl(?=$|\s)/;
/**
 * Credential options of the real HTTP clients (`curl -u user:pass`, `curl --user user:pass`, `curl --user=user:pass`).
 *
 * Scoped to the client in the same command segment via callback check (never consuming the client anchor, so multiple
 * flags or preceding non-secret flags never mask later `-u`/`-U` credentials). getopt short options accept clustered
 * boolean flags before `-u`/`-U` (`curl -su user:pass`, `curl -sSu user:pass`, `curl -sualice:secret`).
 */
const CLI_USER_SECRET_RE = new RegExp(
	String.raw`([ \t]+(?:(?:--proxy-user|--user)(?:[ \t]*=[ \t]*|[ \t]+)|(?:-u|-U|-${CURL_BOOL_SHORT_FLAGS}+[uU])(?:[ \t]*=[ \t]*|[ \t]+|(?=[^\s=]))))(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`,
	"g",
);
/**
 * `curl -b/--cookie` cookie payloads: redact only name=value payloads so a bare cookie-jar path stays readable.
 * Scoped to `curl` in the same command segment via callback check so preceding flags or a prior `-b jar` never swallow
 * the `curl` anchor before a later `-b 'session=…'`.
 */
const CURL_COOKIE_RE = new RegExp(
	String.raw`(\s(?:(?:-b|-${CURL_BOOL_SHORT_FLAGS}+b)(?:[ \t]*=[ \t]*|[ \t]+|(?=[^\s=]))|--cookie(?:[ \t]*=[ \t]*|[ \t]+)))(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"g",
);
/** `sshpass -p<password>` / `sshpass -vp <password>`: scoped to sshpass on the same line, so a bare `-p` flag elsewhere is never touched. */
const SSHPASS_PASSWORD_RE = new RegExp(String.raw`(\bsshpass\b[^;&|\n]*?[ \t]-[A-Za-z]*p(?:[ \t]+|(?=[^\s=-])))(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`, "g");
/** `mysql -p<password>` / `mysql -p'<password>'`: scoped to the mysql clients on the same line, so docker's `-p8080` (port) is never touched. */
const MYSQL_PASSWORD_RE = new RegExp(String.raw`(\b(?:mysql|mysqldump|mariadb)[^;&|\n]*?[ \t]-p)(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"']+)`, "g");
/** `zip -P <password>` / `unzip -qP <password>`: scoped to zip/unzip so `scp -P 22` stays readable. */
const ZIP_PASSWORD_RE = new RegExp(String.raw`(\b(?:zip|unzip)\b[^;&|\n]*?[ \t]-[A-Za-z]*P(?:[ \t]*=[ \t]*|[ \t]+|(?=[^\s=-])))(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`, "g");
/** `7z a -p<password>` / `7za` / `7zr`: scoped to the 7z clients on the same line. */
const SEVEN_ZIP_PASSWORD_RE = new RegExp(String.raw`(\b(?:7z|7za|7zr)\b[^;&|\n]*?[ \t]-p)(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`, "g");
/** `ssh-keygen -N <passphrase>` / `-qN<passphrase>`: scoped to ssh-keygen on the same line. */
const SSH_KEYGEN_PASSPHRASE_RE = new RegExp(String.raw`(\bssh-keygen\b[^;&|\n]*?[ \t]-[A-Za-z]*N(?:[ \t]*=[ \t]*|[ \t]+|(?=[^\s=-])))(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`, "g");
/** `openssl -passin/-passout pass:<password>`: only inline `pass:` values; `file:`/`env:` sources stay readable. */
const OPENSSL_PASS_SECRET_RE = new RegExp(String.raw`([ \t](?:-passin|-passout)(?:[ \t]*=[ \t]*|[ \t]+)pass:)(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`, "g");
/** `openssl enc -k <passphrase>` / `-k<passphrase>` / clustered `-ek <passphrase>`: scoped to `openssl enc` in the same command segment; `-kfile` stays untouched. */
const OPENSSL_ENC_K_PASSPHRASE_RE = new RegExp(
	String.raw`(\bopenssl\b[ \t]+enc\b(?:[^;&|\n]*?[ \t](?!-kfile\b))-[edpPvaAz]*k)([ \t]*=[ \t]*|[ \t]+(?!-)|(?=[^\s"';|&=-]))(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`,
	"g",
);
/** `curl --pass <password>` / `--pass=<password>`: scoped to curl on the same line. */
const CURL_PASS_SECRET_RE = new RegExp(String.raw`(\bcurl\b[^;&|\n]*?[ \t]--pass(?:[ \t]*=[ \t]*|[ \t]+))(?:${QUOTED_SINGLE_VALUE}|${QUOTED_DOUBLE_VALUE}|[^\s"';|&]+)`, "g");
/** `npm config set //registry.npmjs.org/:_authToken <token>` / `:_auth <b64>` (space- or equals-separated auth key). */
const NPM_AUTH_TOKEN_CONFIG_RE = new RegExp(
	String.raw`(\bnpm\b[^;&|\n]*?\bconfig\b[^;&|\n]*?\bset\b(?:[ \t]+-[^\s]+)*[ \t]+)([^\s"';|&]*(?:(?<![A-Za-z0-9])auth|_?auth[-_]?token|_auth))([ \t]*=[ \t]*|[ \t]+)(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"gi",
);
/** `pulumi config set --secret <key> <value>` (or `--secret=<key> <value>`): mask only the value argument, keeping the key readable. */
const PULUMI_CONFIG_SECRET_RE = new RegExp(
	String.raw`(\bpulumi\b[^;&|\n]*?\bconfig\b[^;&|\n]*?\bset\b[^;&|\n]*?[ \t]--secret(?:[ \t]*=[ \t]*|[ \t]+))(${QUOTED_VALUE_OR}|[^\s"';|&]+)([ \t]+)(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"g",
);
/** Space-separated AWS credential config keys (`aws configure set aws_secret_access_key <v>`, `default.aws_secret_access_key <v>`). */
const AWS_CREDENTIAL_CONFIG_RE = new RegExp(
	String.raw`((?:^|[\s"'` + "`" + String.raw`])((?:[A-Za-z0-9_-]+\.)*aws_(?:secret_access_key|access_key_id|session_token))\b(?:[ \t]*=[ \t]*|[ \t]+(?!-)))(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"gi",
);
/** `docker/podman/nerdctl/helm login -p/--password <password>`: scoped to login commands, never `docker run -p`. */
const CONTAINER_LOGIN_PASSWORD_RE = new RegExp(
	String.raw`(\b(?:(?:docker|podman|nerdctl)\b(?:[ \t]+-[^\s]+)*[ \t]+login\b|helm\b(?:[ \t]+-[^\s]+)*[ \t]+(?:registry[ \t]+)?login\b)[^;&|\n]*?(?:[ \t]--password(?:[ \t]*=[ \t]*|[ \t]+(?!-))|[ \t]-p(?:[ \t]*=[ \t]*|[ \t]+(?!-)|(?=[^\s=-]))))(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"g",
);
/** `htpasswd -b/-B <file> <user> <password>`: only batch modes carry a password argument; `-c/-n` without `-b/-B` stay untouched. */
const HTPASSWD_BATCH_RE = new RegExp(
	String.raw`(\bhtpasswd\b(?:[ \t]+-[A-Za-z]+)*?[ \t]+-[A-Za-z]*[bB][A-Za-z]*(?:[ \t]+-[A-Za-z]+)*[ \t]+[^\s"';|&]+[ \t]+[^\s"';|&]+)([ \t]+)(${QUOTED_VALUE_OR}|[^\s"';|&]+)`,
	"g",
);
/** Known redis-cli option tokens that may follow `-a`/`--pass` without being a password (including `--opt=value` spellings). */
const REDIS_CLI_KNOWN_OPTION = String.raw`(?:-(?:4|6|a|c|d|e|h|i|n|p|r|s|u|v|V|x|X)|--(?:askpass|bigkeys|cacert|cacertdir|cert|client|cluster|command|csv|db|debug|eval|functions|help|hotkeys|info|insecure|interval|json|key|keystats|latency|latency-dist|latency-history|ldb|lru-test|memkeys|no-auth-warning|no-raw|output|pass|pattern|pipe|quoted-input|quoted-output|raw|rdb|repeat|replica|resp2|resp3|scan|slave|sni|stat|threads|tls|uri|url|user|verbose|version))(?:=[^\s"';|&]*)?(?=$|[\s=;|&])`;
/** `redis-cli -a<password>` / `-a <password>`: scoped to redis-cli so unrelated `-a` flags stay readable; dash-leading passwords are masked unless they are known options. */
const REDIS_CLI_SHORT_PASSWORD_RE = new RegExp(
	String.raw`(\bredis-cli\b[^;&|\n]*?[ \t]-a(?:=[ \t]*|[ \t]+(?!${REDIS_CLI_KNOWN_OPTION})|(?!${REDIS_CLI_KNOWN_OPTION})(?=[^\s=])))(?:'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|[^\s"';|&]+)`,
	"g",
);
/** `redis-cli --pass <password>` / `--pass=<password>`: scoped to redis-cli and distinct from `--password`; dash-leading passwords are masked unless they are known options. */
const REDIS_CLI_LONG_PASSWORD_RE = new RegExp(
	String.raw`(\bredis-cli\b[^;&|\n]*?[ \t]--pass(?:=[ \t]*|[ \t]+(?!${REDIS_CLI_KNOWN_OPTION})))(?:'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|[^\s"';|&]+)`,
	"g",
);

/** Replace an inline header value while preserving its quotes and trailing sentence punctuation (`,`, `)`, `.` …). */
function redactInlineHeaderValue(prefix: string, value: string): string {
	const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
	if (quote) {
		return value.slice(1, -1) === "[REDACTED]" ? `${prefix}${value}` : `${prefix}${quote}[REDACTED]${quote}`;
	}
	if (value.startsWith("[REDACTED]")) return `${prefix}${value}`;
	const trailing = /[,.;:!?)\]}>]+$/.exec(value)?.[0] ?? "";
	const core = trailing ? value.slice(0, -trailing.length) : value;
	return core === "[REDACTED]" ? `${prefix}${value}` : `${prefix}[REDACTED]${trailing}`;
}

/** Mask a header value keeping its wrapping quote style, so masked text stays stable across repeated redaction. */
function maskHeaderValue(prefix: string, header: string, value: string): string {
	const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
	return `${prefix}${header}${quote}[REDACTED]${quote}`;
}

/** Mask a colon-form credential value while preserving its quote style (plain or backslash-escaped) and trailing spaces. */
function maskColonSecretValue(value: string): string {
	if (value.startsWith('\\"') || value.startsWith("\\'")) {
		const quote = value.slice(0, 2);
		const masked = `${quote}[REDACTED]${quote}`;
		return value === masked ? value : masked;
	}
	const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
	if (quote) return `${quote}[REDACTED]${quote}`;
	const trailing = /[ \t]+$/.exec(value)?.[0] ?? "";
	return `[REDACTED]${trailing}`;
}

/** Split a credential key into lowercase word segments across separators and camelCase boundaries. */
function credentialKeySegments(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((segment) => segment.toLowerCase());
}

/** Common concatenated all-caps environment credential names (`PGPASSWORD`, `PGPASS`, `SSHPASS`, `REDISCLI_AUTH`, `MYSQL_PWD`). */
const KNOWN_CREDENTIAL_ENV_KEYS = new Set(["pgpassword", "pgpass", "sshpass", "rediscliauth", "mysqlpwd"]);

/** Metadata suffixes (`*_count`, `*_len`, `*_length`, `*_flag`, and camelCase/kebab-case forms) that name counters/lengths/booleans rather than credential values. */
const NON_CREDENTIAL_KEY_SUFFIX_RE = /^(?:counts?|lens?|lengths?|flags?)$/;

/** Common source/doc/config file extensions used to recognize `file.ts:123` line references in colon scanning. */
const SOURCE_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|rb|php|sh|bash|zsh|md|mdx|json|jsonl|yaml|yml|toml|sql)$/i;

/** Line / line-range / line:col locator (`440`, `440-445`, `440:12`, optional trailing punctuation). */
const SOURCE_LINE_LOCATOR_RE = /^\d+(?:[:-]\d+)*[.,:;!?)\]`]*$/;

/** True when a multi-segment identifier ends with a non-credential metadata suffix (`token_count`, `secret_len`, `auth_flag`, `apiKeyCount`). */
function hasExemptMetadataSuffix(segments: readonly string[]): boolean {
	if (segments.length < 2) return false;
	return NON_CREDENTIAL_KEY_SUFFIX_RE.test(segments[segments.length - 1]!);
}

/** True when an unquoted `filename.ext:line` reference points at a source line rather than a credential. */
function isSourceFileLineLocation(key: string, value: string): boolean {
	return SOURCE_FILE_EXT_RE.test(key) && SOURCE_LINE_LOCATOR_RE.test(value);
}

/** Match credential key names by whole word segments (camelCase / snake_case / kebab-case) instead of substrings. */
function isCredentialKeyName(key: string, includeHeaders = true): boolean {
	const normalized = key.replace(/^--?/, "").replace(/[-_]/g, "").toLowerCase();
	if (KNOWN_CREDENTIAL_ENV_KEYS.has(normalized)) return true;
	const segments = credentialKeySegments(key);
	if (hasExemptMetadataSuffix(segments)) return false;
	if (includeHeaders) {
		const exact = key.replace(/^--?/, "").toLowerCase();
		if (/^(?:x[_-]?)?auth$|^(?:authorization|proxy[_-]?authorization|(?:x[_-]?|session[_-]?|auth[_-]?)?cookie|set[_-]?cookie)$/.test(exact)) return true;
	}
	for (let i = 0; i < segments.length; i += 1) {
		const segment = segments[i]!;
		if (/^(?:passphrases?|passwords?|passwds?|pass|secrets?|tokens?|credentials?)$/.test(segment)) return true;
		if (
			/^(?:api|access|private|secret)keys?$/.test(segment) ||
			/^sessionids?$/.test(segment) ||
			/^(?:password|passwd)(?:hash|hashvalue)?$/.test(segment) ||
			/^(?:auth|client|refresh|access|api|bearer|csrf)secrets?$/.test(segment) ||
			/^(?:auth|client|refresh|access|api|bearer|csrf)tokens?$/.test(segment)
		) return true;
		const next = segments[i + 1];
		if (!next) continue;
		if (segment === "session" && /^ids?$/.test(next)) return true;
		if (segment === "session" && /^cookies?$/.test(next)) return true;
		if (segment === "account" && /^keys?$/.test(next)) return true;
		if (/^(?:api|access|private)$/.test(segment) && /^keys?$/.test(next)) return true;
	}
	return false;
}

/** Plural `secrets` / `secretCount` numeric fields are statistics, not credential values. */
function isStatisticalSecretKey(key: string): boolean {
	const segments = credentialKeySegments(key);
	if (!segments.some((segment) => /^secrets?$/.test(segment))) return false;
	if (segments.includes("secrets") && segments.length === 1) return true;
	return segments.some((segment) => /^(?:count|total|num|number|max|min)$/.test(segment));
}

/** Bare `tokenShare` / `token_share` ratio field: only unquoted numeric or `number | undefined` values are statistics. */
function isBareTokenShareKey(key: string): boolean {
	const segments = credentialKeySegments(key);
	return segments.length === 2 && segments[0] === "token" && segments[1] === "share";
}

/** Unquoted numeric statistic under a bare `tokenShare` key (quoted numbers stay redacted). */
function isTokenShareNumericValue(value: string, isQuoted: boolean): boolean {
	return !isQuoted && isNumericColonValue(value);
}

/** Unquoted `number | undefined` TS type annotation under a bare `tokenShare` key. */
function isTokenShareTypeAnnotation(value: string): boolean {
	return /^number\s*\|\s*undefined$/i.test(value);
}

/** Credential-shaped numeric counters such as `password_count`, `pass_count`, `token_count` or `secretCount` are statistics, not secrets. */
function isStatisticalCredentialKey(key: string): boolean {
	if (isStatisticalTokenKey(key) || isStatisticalSecretKey(key)) return true;
	const segments = credentialKeySegments(key);
	if (!segments.some((segment) => /^(?:passwords?|passwds?|pass)$/.test(segment))) return false;
	return segments.some((segment) =>
		/^(?:count|total|num|number|max|min|limit|length|size|usage|rate|price|cost)$/.test(segment),
	);
}

/** Token-usage counters such as `maxTokens`, `total_tokens`, or `bossTokens` are statistics, not credentials. */
function isStatisticalTokenKey(key: string): boolean {
	if (/^tokens$/i.test(key)) return true;
	if (/(?:[a-z0-9_-]|^)(?:tokens)$/i.test(key) && !/(?:access|auth|api|refresh|bearer|id|csrf|session|secret|private)[_-]?tokens$/i.test(key)) {
		return true;
	}
	if (/(?:max|min|total|input|output|prompt|completion|cached|reasoning|num|number|count)[a-z0-9_-]*tokens?(?:[_-][a-z0-9]+)*$/i.test(key)) {
		return true;
	}
	if (/^tokens?[_-](?:count|limit|budget|window|size|length|max|min|total|usage|rate|price|cost|per)/i.test(key)) return true;
	const segments = credentialKeySegments(key);
	const tokenIndex = segments.findIndex((segment) => /^tokens?$/.test(segment));
	if (tokenIndex < 0) return false;
	const before = segments.slice(0, tokenIndex);
	if (before.some((segment) => /^(?:access|auth|api|refresh|bearer|id|csrf|session|secret|private)$/.test(segment))) return false;
	const qualifiers = [...before, ...segments.slice(tokenIndex + 1)];
	return qualifiers.some((segment) =>
		/^(?:max|min|total|input|output|prompt|completion|cached|reasoning|num|number|count|limit|budget|window|size|length|usage|rate|price|cost|per)$/.test(
			segment,
		),
	);
}

/** Decide whether an unquoted `key = value` match is clearly source-code syntax rather than a bare secret assignment. */
function isSourceCodeAssignment(text: string, matchIndex: number, key: string, value: string): boolean {
	if (value === "[REDACTED]") return true;
	if (CODE_ASSIGN_NON_SECRET_RE.test(value)) return true;
	// Opening syntax delimiters (`(start,`, `[]`, `{}` — excluding `{{...}}` placeholders) are code, never bare shell secrets.
	if (value.startsWith("(") || value.startsWith("[") || (value.startsWith("{") && !value.startsWith("{{"))) {
		return true;
	}
	if (value.startsWith("{{")) return false;
	const lineStart = text.lastIndexOf("\n", matchIndex - 1) + 1;
	const before = text.slice(lineStart, matchIndex);
	const hasCodeDecl = CODE_DECL_BEFORE_ASSIGN_RE.test(before);
	const isCamelCodeKey = /[a-z]/.test(key) && /[A-Z]/.test(key);
	const isMemberLhs = key.includes(".") && /[a-z]/.test(key);
	if ((CODE_ASSIGN_EXPR_RE.test(value) || CODE_ASSIGN_SINGLE_CALL_RE.test(value)) && (hasCodeDecl || isCamelCodeKey || isMemberLhs || value.includes("(") || value.includes("["))) {
		return true;
	}
	if ((hasCodeDecl || isMemberLhs || PARSER_TOKEN_IDENT_RE.test(key)) && CODE_PLAIN_IDENT_RE.test(value)) {
		return true;
	}
	return false;
}

/** True when `offset` falls inside a `pulumi config set` command segment. */
function isPulumiConfigSetSegment(source: string, offset: number): boolean {
	const segmentStart =
		Math.max(
			source.lastIndexOf("\n", offset - 1),
			source.lastIndexOf(";", offset - 1),
			source.lastIndexOf("&", offset - 1),
			source.lastIndexOf("|", offset - 1),
		) + 1;
	return /\bpulumi\b[^;&|\n]*\bconfig\b[^;&|\n]*\bset\b/i.test(source.slice(segmentStart, offset));
}

/** `--secret` is a boolean flag in `pulumi config set`; its following token is the config key, not the secret value. */
function isPulumiConfigSetSecretFlag(source: string, offset: number, flag: string): boolean {
	return flag.toLowerCase() === "--secret" && isPulumiConfigSetSegment(source, offset);
}

/** Redact `key=value` secret assignments while preserving quoted empty values and obvious TS/JS code expressions in diffs. */
function redactSecretAssignment(
	match: string,
	prefix: string,
	key: string,
	value: string,
	offset: number,
	source: string,
): string {
	if (key.toLowerCase() === "secret" && source.slice(Math.max(0, offset - 2), offset) === "--" && isPulumiConfigSetSegment(source, offset)) return match;
	if (!isCredentialKeyName(key)) return match;
	if (isStatisticalCredentialKey(key)) {
		if (isNumericColonValue(value)) return match;
		// Preserve numeric statistical counters & simple arithmetic/prose forms (`tokens=6000/raw=4`, `totalTokens=400*100`,
		// `totalTokens=12000.`) while still recursively redacting any real secret that might follow a separator.
		if (/^\d[\d,]*(?:\.\d+)?[kKmMbB]?(?:\s*[*+/x×-]\s*\d[\d,]*(?:\.\d+)?[kKmMbB]?)+[.,;!?)\]}]*$/.test(value)) {
			return match;
		}
		const numWithRest = /^(\d[\d,]*(?:\.\d+)?[kKmMbB]?)([/,)\]}:.;!?]+)(.*)$/.exec(value);
		if (numWithRest) {
			const [, numPart, sep, rest] = numWithRest;
			return `${prefix}${numPart}${sep}${rest ? redactCommandSecrets(rest) : ""}`;
		}
	}
	if (isBareTokenShareKey(key) && !value.startsWith('"') && !value.startsWith("'") && isNumericColonValue(value)) return match;
	if (key.toLowerCase() === "cookie") {
		const inner = value.replace(/^["']|["']$/g, "");
		// Keep bare cookie-jar paths readable (`curl --cookie=/path/to/cookies.txt`); every other raw cookie value is a credential.
		if (!inner.includes("=") && /^(?:[/~.]|[A-Za-z]:[\\/])/.test(inner)) return match;
	}
	const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
	if (quote) {
		const inner = value.slice(1, -1);
		if (inner === "" || inner === "[REDACTED]") return match;
		return `${prefix}[REDACTED]`;
	}
	if (isSourceCodeAssignment(source, offset, key, value)) return match;
	return `${prefix}[REDACTED]`;
}

/** True when an unquoted colon value under an unquoted key is clearly a TS/JS source expression rather than a YAML credential. */
function isCodeColonExpression(key: string, value: string): boolean {
	if (!value || value.startsWith("{{") || value === "[REDACTED]") return false;
	if (value.startsWith("(") || value.startsWith("[") || (value.startsWith("{") && !value.startsWith("{{"))) {
		return true;
	}
	if (value.includes("=>") || value.includes("?.") || value.includes("??")) return true;
	// Function call expression (`getToken(x)`, `Math.max(0, n)`).
	if (/^[A-Za-z_$][A-Za-z0-9_$.]*\(/.test(value)) return true;
	// Property access or plain identifier on a statistical/parser camelCase code key (`bossTokens: usage.total`, `nextToken: raw`).
	if ((isStatisticalTokenKey(key) || PARSER_TOKEN_IDENT_RE.test(key)) && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(value)) {
		return true;
	}
	// Dotted property access on an unquoted code key (`token: rec.token`, `password: input.password`), excluding JWT-like 3-part tokens.
	if (/^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*$/.test(value)) {
		return true;
	}
	return false;
}

/** Numeric (optionally quoted, plain or backslash-escaped) values are statistics; string values under plural token keys stay redacted. */
function isNumericColonValue(value: string): boolean {
	const trimmed = value.replace(/[ \t]+$/, "");
	if ((trimmed.startsWith('\\"') && trimmed.endsWith('\\"')) || (trimmed.startsWith("\\'") && trimmed.endsWith("\\'"))) {
		return trimmed.length >= 4 && COLON_NUMERIC_VALUE_RE.test(trimmed.slice(2, -2));
	}
	const quote = trimmed.startsWith('"') || trimmed.startsWith("'") ? trimmed[0] : "";
	const inner = quote && trimmed.endsWith(quote) ? trimmed.slice(1, -1) : trimmed;
	return COLON_NUMERIC_VALUE_RE.test(inner);
}

/** Bounded, non-backtracking brace segment parser; returns the exclusive end offset when valid. */
function parseColonBraceValue(text: string, start: number): number | undefined {
	const doubled = text[start + 1] === "{";
	let i = start + (doubled ? 2 : 1);
	const limit = Math.min(text.length, i + MAX_COLON_BRACE_CHARS);
	if (doubled) {
		while (i < limit) {
			const ch = text[i]!;
			if (ch === "\r" || ch === "\n" || ch === "{") return undefined;
			if (ch === "}") return text[i + 1] === "}" && i + 1 < limit ? i + 2 : undefined;
			i += 1;
		}
		return undefined;
	}
	const next = text[start + 1];
	if (next === undefined || next === '"' || next === "'" || /\s/.test(next)) return undefined;
	while (i < limit) {
		const ch = text[i]!;
		if (
			ch === "\r" ||
			ch === "\n" ||
			ch === '"' ||
			ch === "'" ||
			ch === "[" ||
			ch === "]" ||
			ch === "," ||
			ch === ";" ||
			ch === "{"
		) return undefined;
		if (ch === "}") return i + 1;
		i += 1;
	}
	return undefined;
}

/** True when the value starts with a plain quote or a backslash-escaped quote (`\"…\"` / `\'…\'`). */
function isColonValueQuoted(text: string, valueStart: number): boolean {
	const first = text[valueStart];
	if (first === '"' || first === "'") return true;
	const next = text[valueStart + 1];
	return first === "\\" && (next === '"' || next === "'");
}

/**
 * Parse a backslash-escaped quoted value (`\"secret\"`) on the current line; returns the exclusive end offset when closed.
 * A quote preceded by a single backslash (after pairing `\\` escapes) closes the value, while a JSON-escaped inner quote
 * (`\\\"`) stays part of the value. Linear scan, no backtracking.
 */
function parseEscapedQuotedValue(text: string, start: number, quote: '"' | "'"): number | undefined {
	let i = start + 2;
	while (i < text.length) {
		const ch = text[i]!;
		if (ch === "\r" || ch === "\n") return undefined;
		if (ch !== "\\") {
			if (ch === quote) {
				i += 1;
				continue;
			}
			i += 1;
			continue;
		}
		let j = i;
		while (j < text.length && text[j] === "\\") j += 1;
		const next = text[j];
		if (next === undefined || next === "\r" || next === "\n") return undefined;
		if (next === quote) {
			const runLength = j - i;
			// Odd backslash run: unescaped source quote (run % 4 === 1) closes, escaped source quote stays inside.
			if (runLength % 2 === 1 && Math.floor(runLength / 2) % 2 === 0) return j + 1;
			if (runLength % 2 === 0) return undefined;
			i = j + 1;
			continue;
		}
		i = j;
	}
	return undefined;
}

/** Parse a quoted colon value on the current line; returns the exclusive end offset when closed. */
function parseColonQuotedValue(text: string, start: number, quote: '"' | "'"): number | undefined {
	let i = start + 1;
	while (i < text.length) {
		const ch = text[i]!;
		if (ch === "\r" || ch === "\n") return undefined;
		if (ch === "\\") {
			const next = text[i + 1];
			if (next === undefined || next === "\r" || next === "\n") return undefined;
			i += 2;
			continue;
		}
		if (ch === quote) {
			if (quote === "'" && text[i + 1] === "'") {
				i += 2;
				continue;
			}
			return i + 1;
		}
		i += 1;
	}
	return undefined;
}

/** CJK/full-width punctuation (U+3000-U+303F, U+FF00-U+FFEF) that terminates unquoted colon values even at line start. */
function isCjkPunctChar(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef);
}

/** CJK ideograph boundary (U+4E00-U+9FFF) that terminates unquoted inline colon values. */
function isCjkIdeographChar(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return code >= 0x4e00 && code <= 0x9fff;
}

/** Parse one colon-form value forward without unbounded greedy/backtracking scans; returns its exclusive end offset. */
function parseColonValueEnd(text: string, start: number, allowSpaces: boolean): number | undefined {
	const first = text[start];
	if (first === undefined || first === "\r" || first === "\n") return undefined;
	if (first === '"' || first === "'") return parseColonQuotedValue(text, start, first);
	if (first === "\\") {
		const next = text[start + 1];
		if (next === '"' || next === "'") return parseEscapedQuotedValue(text, start, next);
	}
	let i: number;
	if (first === "{") {
		const braceEnd = parseColonBraceValue(text, start);
		if (braceEnd === undefined) return undefined;
		i = braceEnd;
	} else {
		if (/\s/.test(first) || "\"'[]{},;".includes(first) || isCjkPunctChar(first) || (!allowSpaces && isCjkIdeographChar(first))) {
			return undefined;
		}
		i = start + 1;
	}
	while (i < text.length) {
		const ch = text[i]!;
		if (ch === "\r" || ch === "\n" || '"\'[],;'.includes(ch) || isCjkPunctChar(ch)) break;
		if (!allowSpaces && (ch === " " || ch === "\t" || isCjkIdeographChar(ch))) break;
		if (ch === "{") {
			const braceEnd = parseColonBraceValue(text, i);
			if (braceEnd === undefined) break;
			i = braceEnd;
			continue;
		}
		if (ch === "}") break;
		i += 1;
	}
	return i;
}

/** True when a colon prefix carries a closed quoted key (`"auth":`, `\"auth\":`) rather than an opening quote in prose. */
function hasQuotedColonKey(prefix: string): boolean {
	const colon = prefix.indexOf(":");
	const key = prefix.slice(0, colon).trim();
	return key.length >= 2 && /^(?:\\?["']).*(?:\\?["'])$/.test(key);
}

/** Classify where a colon key sits: line-start YAML (`^[ \t]*key:`), structured JSON/object (`"key":`, `{key:`, `, key:`), or inline prose. */
function classifyColonContext(text: string, prefixStart: number, prefix: string): { lineStart: boolean; structured: boolean } {
	let prev = prefixStart - 1;
	while (prev >= 0 && (text[prev] === " " || text[prev] === "\t")) prev -= 1;
	const lineStart = prev < 0 || text[prev] === "\n" || text[prev] === "\r";
	const quotedKey = hasQuotedColonKey(prefix);
	const startsWithQuote = /^(?:\\?["'])/.test(prefix);
	const structured = quotedKey || (!startsWithQuote && !lineStart && (text[prev] === "{" || text[prev] === ","));
	return { lineStart, structured };
}

/** In unquoted inline prose (`- Refresh token: rotate on login`), only credential-shaped tokens are redacted. */
function looksLikeInlineColonSecret(value: string): boolean {
	if (!value || value === "[REDACTED]") return false;
	const core = value.replace(/[.,:;!?)]+$/, "");
	if (!core) return false;
	if (/[^A-Za-z]/.test(core)) return true;
	return core.length >= 20 && /[a-z]/.test(core) && /[A-Z]/.test(core);
}

/** Linear single-pass colon-credential redactor (long keys and malformed braces must not trigger quadratic scans). */
function redactColonSecrets(text: string): string {
	const re = new RegExp(COLON_PREFIX_RE.source, COLON_PREFIX_RE.flags);
	let out = "";
	let cursor = 0;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text))) {
		const prefix = match[1]!;
		const colon = prefix.indexOf(":");
		const key = prefix
			.slice(0, colon)
			.trim()
			.replace(/^\\?["']/, "")
			.replace(/\\?["']$/, "");
		const { lineStart, structured } = classifyColonContext(text, match.index, prefix);
		const quotedKey = hasQuotedColonKey(prefix);
		const isStructuredAuth = key.toLowerCase() === "auth" && (quotedKey || structured);
		if (!isCredentialKeyName(key, false) && !isStructuredAuth) continue;
		const valueStart = match.index + match[0].length;
		const mangledQuoted = text.startsWith("[REDACTED]", valueStart)
			? /^\[REDACTED\][ \t]+("[^"\n]*"|'[^'\n]*')/.exec(text.slice(valueStart))
			: null;
		if (mangledQuoted) {
			const quoted = mangledQuoted[1]!;
			const quotedStart = valueStart + mangledQuoted[0].length - quoted.length;
			const quotedEnd = parseColonQuotedValue(text, quotedStart, quoted[0] as '"' | "'");
			if (quotedEnd !== undefined) {
				const next = text.slice(quotedStart, quotedEnd);
				const masked = maskColonSecretValue(next);
				if (masked !== next) {
					out += text.slice(cursor, quotedStart) + masked;
					cursor = quotedEnd;
					re.lastIndex = quotedEnd;
					continue;
				}
			}
		}
		const isQuoted = isColonValueQuoted(text, valueStart);
		// Bare unquoted `PASS:` / `Pass:` in markdown/review prose (`PASS: all 84 tests pass`, `Pass: keeps behavior`)
		// is a verdict/status label, not a password key; keep lowercase `pass: hunter2`, compound keys (`db_pass:`,
		// `DB_PASS:`, `SSHPASS:`), quoted `"PASS": "secret"` / `"Pass": "secret"`, and structured `{ PASS: ... }` redacted.
		if ((key === "PASS" || key === "Pass") && !quotedKey && !structured && !isQuoted) continue;
		// Only unquoted line-start YAML scalars may span spaces to EOL (`password_two: value with spaces secret`);
		// inline prose and structured JSON/object literals stop at whitespace so surrounding text is never swallowed.
		const allowSpaces = lineStart && !structured;
		const valueEnd = parseColonValueEnd(text, valueStart, allowSpaces);
		if (valueEnd === undefined) continue;
		const value = text.slice(valueStart, valueEnd);
		const trimmed = value.replace(/[ \t]+$/, "");
		if (!isQuoted && !quotedKey && isSourceFileLineLocation(key, trimmed)) continue;
		if (isStatisticalCredentialKey(key) && isNumericColonValue(value)) continue;
		if (isBareTokenShareKey(key)) {
			if (isTokenShareNumericValue(value, isQuoted)) continue;
			if (!isQuoted && isTokenShareTypeAnnotation(trimmed)) continue;
		}
		if (!isQuoted && COLON_NON_SECRET_LITERAL_RE.test(trimmed)) continue;
		if (!isQuoted && !quotedKey && isCodeColonExpression(key, trimmed)) continue;
		if (!isQuoted && !lineStart && !structured && !looksLikeInlineColonSecret(trimmed)) continue;
		const trailingPunct = !isQuoted && !lineStart && !structured ? /[.,:;!?)]+$/.exec(trimmed)?.[0] ?? "" : "";
		const maskedValue = trailingPunct
			? `${maskColonSecretValue(trimmed.slice(0, -trailingPunct.length))}${trailingPunct}${value.slice(trimmed.length)}`
			: maskColonSecretValue(value);
		out += text.slice(cursor, valueStart) + maskedValue;
		cursor = valueEnd;
		re.lastIndex = valueEnd;
	}
	return cursor === 0 ? text : out + text.slice(cursor);
}

/** Slice of the current shell command segment immediately preceding `offset`. */
function commandSegmentBefore(source: string, offset: number): string {
	const segmentStart =
		Math.max(
			source.lastIndexOf("\n", offset - 1),
			source.lastIndexOf(";", offset - 1),
			source.lastIndexOf("&", offset - 1),
			source.lastIndexOf("|", offset - 1),
		) + 1;
	return source.slice(segmentStart, offset);
}

/** Mask cookie data (`name=value`) from a curl `-b`/`--cookie` value while leaving bare cookie-jar paths readable. */
function redactCurlCookieValue(
	match: string,
	prefix: string,
	value: string,
	offset: number,
	source: string,
): string {
	if (!CURL_CLIENT_RE.test(commandSegmentBefore(source, offset))) return match;
	const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
	const inner = quote && value.endsWith(quote) ? value.slice(1, -1) : value;
	if (!inner.includes("=")) return match;
	return `${prefix}${quote}[REDACTED]${quote}`;
}

/** Mask `-u`/`-U`/`--user`/`--proxy-user` credentials when preceded by an HTTP/transfer CLI client in the same segment. */
function redactCliUserSecret(match: string, prefix: string, offset: number, source: string): string {
	const seg = commandSegmentBefore(source, offset);
	const isClusteredShort = /^\s+-[^-][A-Za-z0-9]/.test(prefix);
	const clientRe = isClusteredShort ? CURL_CLIENT_RE : CLI_USER_CLIENT_RE;
	if (!clientRe.test(seg)) return match;
	return `${prefix}[REDACTED]`;
}

function isCookieFlag(flag: string): boolean {
	return flag.replace(/^--?/, "").toLowerCase() === "cookie";
}

const MAX_REDACT_CACHE_ENTRIES = 2_048;
const MAX_REDACT_CACHE_CHARS = 16_384;
const redactSecretsCache = new Map<string, string>();

function rememberRedactedSecret(key: string, value: string): void {
	if (!key || key.length > MAX_REDACT_CACHE_CHARS) return;
	redactSecretsCache.delete(key);
	redactSecretsCache.set(key, value);
	while (redactSecretsCache.size > MAX_REDACT_CACHE_ENTRIES) {
		const oldest = redactSecretsCache.keys().next().value;
		if (oldest === undefined) break;
		redactSecretsCache.delete(oldest);
	}
}

/** Mask common secrets, tokens and URL credentials in command lines or argument summaries (ordinary paths and test env vars are kept). */
export function redactCommandSecrets(text: string): string {
	if (!text) return text;
	if (text.length <= MAX_REDACT_CACHE_CHARS) {
		const cached = redactSecretsCache.get(text);
		if (cached !== undefined) {
			redactSecretsCache.delete(text);
			redactSecretsCache.set(text, cached);
			return cached;
		}
	}
	const redacted = redactCommandSecretsUncached(text);
	if (text.length <= MAX_REDACT_CACHE_CHARS) {
		rememberRedactedSecret(text, redacted);
		if (redacted !== text && redacted.length <= MAX_REDACT_CACHE_CHARS) {
			rememberRedactedSecret(redacted, redacted);
		}
	}
	return redacted;
}

function redactCommandSecretsUncached(text: string): string {
	const withHeaders = redactPemPrivateKeys(text)
		.replace(FLAG_HEADER_CRED_RE, (_match, prefix: string, arg: string) => {
			const quote = arg.startsWith('"') || arg.startsWith("'") ? arg[0] : "";
			const inner = quote ? arg.slice(1, -1) : arg;
			// Any credential-shaped header (`X-Api-Token`, `X-Token`, `X-Auth`, …) is masked regardless of value shape; the
			// old hardcoded narrow header list let short all-letter tokens through while `Content-Type`/`Accept` stay readable.
			const parsed = /^([^:\r\n]+?)(\s*:\s*)(.*)$/.exec(inner);
			if (!parsed || !isCredentialKeyName(parsed[1]!.trim())) return _match;
			return `${prefix}${quote}${parsed[1]!}${parsed[2] ?? ""}[REDACTED]${quote}`;
		})
		.replace(INLINE_DIGEST_AUTH_CRED_RE, (_match, prefix: string) => `${prefix}[REDACTED]`)
		.replace(SECRET_ASSIGN_RE, redactSecretAssignment)
		.replace(PULUMI_CONFIG_SECRET_RE, "$1$2$3[REDACTED]")
		.replace(FLAG_SECRET_EQ_RE, (match: string, ws: string, flag: string, value: string, offset: number, source: string) => {
			if (isPulumiConfigSetSecretFlag(source, offset, flag)) return match;
			if (!isCredentialKeyName(flag) || (isStatisticalCredentialKey(flag) && isNumericColonValue(value))) return match;
			if (isCookieFlag(flag)) {
				const inner = value.replace(/^["']|["']$/g, "");
				if (!inner.includes("=")) return match;
			}
			return `${ws}${flag}=[REDACTED]`;
		})
		.replace(FLAG_SECRET_SPACE_RE, (match: string, ws: string, flag: string, value: string, offset: number, source: string) => {
			if (isPulumiConfigSetSecretFlag(source, offset, flag)) return match;
			if (!isCredentialKeyName(flag) || (isStatisticalCredentialKey(flag) && isNumericColonValue(value))) return match;
			if (isCookieFlag(flag)) {
				const inner = value.replace(/^["']|["']$/g, "");
				if (!inner.includes("=")) return match;
			}
			return `${ws}${flag}=[REDACTED]`;
		})
		.replace(BEARER_RE, "$1 [REDACTED]")
		.replace(KNOWN_TOKEN_RE, "[REDACTED]")
		.replace(JWT_TOKEN_RE, "[REDACTED]")
		.replace(GOOGLE_OAUTH_TOKEN_RE, "[REDACTED]")
		.replace(VAULT_TOKEN_RE, "[REDACTED]")
		.replace(SLACK_WEBHOOK_URL_RE, (_match: string, prefix: string) => `${prefix}[REDACTED]`)
		.replace(URL_CRED_RE, (match: string, prefix: string, _scheme: string, _password: string | undefined, token: string | undefined) =>
			// Keep the conventional `git@` SSH username intact; every other single-token authority is treated as a token.
			token !== undefined && /^git$/i.test(token) ? match : `${prefix}[REDACTED]@`,
		)
		.replace(QUERY_SECRET_RE, (_match: string, prefix: string, value: string) => {
			const trailing = /[,.;!?)]+$/.exec(value)?.[0] ?? "";
			return `${prefix}[REDACTED]${trailing}`;
		})
		.replace(HEADER_CRED_RE, (_match, prefix: string, header: string, value: string) => maskHeaderValue(prefix, header, value))
		.replace(JSON_HEADER_CRED_RE, (_match, prefix: string, header: string, value: string) => maskHeaderValue(prefix, header, value))
		.replace(
			QUOTED_STRING_HEADER_CRED_RE,
			(match: string, dq?: string, dHeader?: string, dVal?: string, sq?: string, sHeader?: string, sVal?: string) => {
				const prefix = dq ?? sq ?? "";
				const header = dHeader ?? sHeader ?? "";
				const value = dVal ?? sVal ?? "";
				if (QUOTED_AUTH_HEADER_RE.test(header) && !isQuotedAuthHeaderCredential(value)) return match;
				return maskHeaderValue(prefix, header, value);
			},
		)
		.replace(INLINE_COOKIE_CRED_RE, (_match, prefix: string, value: string) => redactInlineHeaderValue(prefix, value))
		.replace(INLINE_COOKIE_BARE_RE, (_match, prefix: string, value: string) => redactInlineHeaderValue(prefix, value))
		.replace(INLINE_TOKEN_HEADER_CRED_RE, (_match, prefix: string, value: string) => redactInlineHeaderValue(prefix, value))
		.replace(INLINE_AUTH_CRED_RE, (_match, prefix: string, value: string) => redactInlineHeaderValue(prefix, value));
	return redactColonSecrets(withHeaders)
		.replace(NPM_AUTH_TOKEN_CONFIG_RE, "$1$2$3[REDACTED]")
		.replace(AWS_CREDENTIAL_CONFIG_RE, (match: string, prefix: string, key: string, _value: string, offset: number, source: string) => {
			const inAwsConfigureSet = /\baws\b[^;&|\n]*?\bconfigure\b[^;&|\n]*?\bset\b[^;&|\n]*$/i.test(
				source.slice(Math.max(0, offset - 160), offset),
			);
			const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
			const atLineStart = source.slice(lineStart, offset).trim() === "";
			return key.includes(".") || inAwsConfigureSet || atLineStart ? `${prefix}[REDACTED]` : match;
		})
		.replace(CURL_COOKIE_RE, redactCurlCookieValue)
		.replace(CONTAINER_LOGIN_PASSWORD_RE, "$1[REDACTED]")
		.replace(HTPASSWD_BATCH_RE, "$1$2[REDACTED]")
		.replace(CLI_USER_SECRET_RE, redactCliUserSecret)
		.replace(SSHPASS_PASSWORD_RE, "$1[REDACTED]")
		.replace(MYSQL_PASSWORD_RE, "$1[REDACTED]")
		.replace(ZIP_PASSWORD_RE, "$1[REDACTED]")
		.replace(SEVEN_ZIP_PASSWORD_RE, "$1[REDACTED]")
		.replace(SSH_KEYGEN_PASSPHRASE_RE, "$1[REDACTED]")
		.replace(OPENSSL_PASS_SECRET_RE, (match: string, prefix: string, offset: number, source: string) => {
			const segmentStart =
				Math.max(
					source.lastIndexOf("\n", offset - 1),
					source.lastIndexOf(";", offset - 1),
					source.lastIndexOf("&", offset - 1),
					source.lastIndexOf("|", offset - 1),
				) + 1;
			if (!/\bopenssl\b/.test(source.slice(segmentStart, offset))) return match;
			return `${prefix}[REDACTED]`;
		})
		.replace(OPENSSL_ENC_K_PASSPHRASE_RE, "$1$2[REDACTED]")
		.replace(CURL_PASS_SECRET_RE, "$1[REDACTED]")
		.replace(REDIS_CLI_SHORT_PASSWORD_RE, "$1[REDACTED]")
		.replace(REDIS_CLI_LONG_PASSWORD_RE, "$1[REDACTED]");
}

function clipTimeoutDetail(text: string, maxChars = TIMEOUT_DETAIL_MAX): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	const keep = Math.max(2, maxChars - 1);
	const headLen = Math.ceil(keep / 2);
	const tailLen = keep - headLen;
	return `${trimHighSurrogateTail(collapsed.slice(0, headLen))}…${trimLowSurrogateHead(collapsed.slice(-tailLen))}`;
}

/** Extract the tool name and a redacted command summary for timeout diagnostics (keep head and tail so `cd <worktree> && ...` does not eat the real command). */
export function describeToolForTimeout(tool: string, args: unknown): { toolName: string; toolSummary: string } {
	const toolName = tool.replace(/[^A-Za-z0-9_.-].*$/s, "").slice(0, 32) || "?";
	const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : undefined;
	const pick = (...keys: string[]): string | undefined => {
		if (!rec) return undefined;
		for (const key of keys) {
			const val = rec[key];
			if (typeof val === "string" && val.trim()) return val;
		}
		return undefined;
	};
	let rawDetail: string | undefined;
	if (toolName === "bash" || toolName === "powershell") {
		const cmd = pick("command", "cmd");
		rawDetail = cmd ? cmd.replace(WORKTREE_PNPM_ENV_PREFIX_RE, "") : undefined;
	} else if (toolName === "read" || toolName === "write" || toolName === "edit" || toolName === "ls") {
		rawDetail = pick("path", "file");
	} else if (toolName === "grep" || toolName === "find") {
		const parts = [pick("pattern", "query"), pick("path")].filter(Boolean);
		rawDetail = parts.length > 0 ? parts.join(" @ ") : undefined;
	} else if (toolName === "codemode") {
		rawDetail = pick("code");
	} else {
		rawDetail = pick("command", "path", "taskId", "target", "action", "query", "url");
	}
	if (!rawDetail) return { toolName, toolSummary: toolName };
	const safe = clipTimeoutDetail(redactCommandSecrets(rawDetail));
	return { toolName, toolSummary: safe ? `${toolName}: ${safe}` : toolName };
}

/** Render the timeout scene as one explicit diagnostic line for the dispatcher and members of the next round. */
export function formatTimeoutDiagnostic(ctx: TimeoutDiagnostic): string {
	if (ctx.toolSummary) {
		if (ctx.toolActive) {
			const dur = ctx.toolRunningSeconds !== undefined ? `unresponsive for ~${ctx.toolRunningSeconds}s` : `timed out after ${ctx.elapsedSeconds}s`;
			return `Timeout scene: stuck in ${ctx.toolSummary} (this tool ${dur}; investigate the hang or narrow the scope first — do not rerun the same command unchanged)`;
		}
		return `Timeout scene: last executed tool was ${ctx.toolSummary} (no new output for ${ctx.elapsedSeconds}s since)`;
	}
	if (ctx.toolName) {
		return `Timeout scene: stuck in tool ${ctx.toolName} (no activity for ${ctx.elapsedSeconds}s)`;
	}
	return `Timeout scene: no tool was running (no model output or tool event for ${ctx.elapsedSeconds}s)`;
}

/** Produce a content fingerprint for cross-task dedup of injections. */
export function contentFingerprint(text: string | undefined): string {
	const trimmed = text?.trim() ?? "";
	if (!trimmed) return "";
	return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

/** Fingerprint record of snapshots already injected in a member session (isolated per generation). */
export interface SnapshotMemory {
	generation: number;
	board?: string;
	notes?: string;
	facts?: string;
}

/**
 * Decide by the member's history snapshot whether this injection is the full block or a compact "unchanged" placeholder,
 * so reused sessions do not grow fatter over time.
 * Returns the assembled task body and the newest fingerprint (the caller commits after the task is really delivered, so a
 * failure does not lose context).
 */
export function composeMemberContext(input: {
	board: string;
	notes: string | undefined;
	facts: string;
	task: string;
	generation: number;
	previous?: SnapshotMemory;
}): { text: string; next: SnapshotMemory } {
	const prev = input.previous?.generation === input.generation ? input.previous : undefined;
	const boardFp = contentFingerprint(input.board);
	const notesFp = contentFingerprint(input.notes);
	const factsFp = contentFingerprint(input.facts);

	const boardBody = !boardFp ? "" : prev?.board === boardFp ? BOARD_UNCHANGED_MARKER : input.board;
	const notesBody = !notesFp ? undefined : prev?.notes === notesFp ? NOTES_UNCHANGED_MARKER : input.notes;
	const factsBody = !factsFp ? "" : prev?.facts === factsFp ? FACTS_UNCHANGED_MARKER : input.facts;

	const text = withBoard(boardBody, withNotes(notesBody, withFacts(factsBody, input.task)));
	const next: SnapshotMemory = {
		generation: input.generation,
		...(boardFp ? { board: boardFp } : {}),
		...(notesFp ? { notes: notesFp } : {}),
		...(factsFp ? { facts: factsFp } : {}),
	};
	return { text, next };
}

/** Middle-elision marker for a single note exceeding its own limit (head and signature are kept; neither end is silently dropped). */
const NOTE_CLIP_MARKER = "\n…(this note is too long; the middle was elided)…\n";

/** Clip a note to `budget` characters: keep the head (signature/title) and the tail (sign-off/latest conclusion), eliding the middle. */
function clipNoteEntry(entry: string, budget: number): string {
	if (entry.length <= budget) return entry;
	// When even the marker does not fit the budget, only a hard head cut remains, but never return over-budget content.
	if (budget <= NOTE_CLIP_MARKER.length + 2) return trimHighSurrogateTail(entry.slice(0, Math.max(0, budget)));
	const rest = budget - NOTE_CLIP_MARKER.length;
	const head = Math.ceil(rest / 2);
	// Each cut may land inside a surrogate pair: drop the lone high half of the head and the lone low half of the tail; budget and marker are unchanged.
	return `${trimHighSurrogateTail(entry.slice(0, head))}${NOTE_CLIP_MARKER}${trimLowSurrogateHead(entry.slice(-(rest - head)))}`;
}

/** Path lock name for handover notes: `writeNotes` and `prependBoundedNote` share one lock so read-modify-write cannot overwrite each other. */
export function notesLockName(filePath: string): string {
	const stem = basename(filePath) === "notes.md" ? basename(dirname(filePath)) : basename(filePath);
	return `notes-${stem}.sqlite`;
}

/** Atomically write one note (tmp + rename): a mid-way failure never truncates existing content. */
export function writeNoteFile(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	replaceFileAtomic(tmp, filePath, (tmpPath) => {
		writeFileSync(tmpPath, normalizeNoteLineEndings(redactCommandSecrets(content)), "utf8");
	});
}

const NUMBERED_NOTE_ITEM_RE = /^(\d+)\. (.*)$/;

/** Normalize CRLF, lone CR, and Unicode line/paragraph separators to `\n` so note parsing and numbered rendering share one line model. */
function normalizeNoteLineEndings(text: string): string {
	return text.replace(/\r\n?|[\u2028\u2029]/g, "\n");
}

/** Format one numbered note item (`1. ...`), indenting continuation lines so embedded sub-lists never collide with top-level numbering. */
function formatSingleNumberedNote(index: number, entry: string): string {
	const prefix = `${index}. `;
	const normalized = normalizeNoteLineEndings(entry);
	if (!normalized.includes("\n")) return `${prefix}${normalized}`;
	const indent = " ".repeat(prefix.length);
	const lines = normalized.split("\n");
	return `${prefix}${lines[0]}\n${lines.slice(1).map((line) => (line.length > 0 ? `${indent}${line}` : "")).join("\n")}`;
}

/** Render note entries as a clean `1. 2. 3.` numbered list (with an optional trailing trim notice). */
export function formatNumberedNotes(entries: readonly string[], trimmed = false): string {
	const clean = entries.filter((item) => item.trim().length > 0);
	if (clean.length === 0) return "";
	const body = clean.map((entry, idx) => formatSingleNumberedNote(idx + 1, entry)).join("\n");
	return trimmed ? `${body}\n${NOTES_TRIM_NOTICE}` : body;
}

/**
 * Parse stored note text into individual entries (newest-first).
 * Supports:
 * 1) Numbered `1. ...` / `2. ...` format (lossless round-trip, including multiline entries and preserved whitespace),
 * 2) Legacy `---`-separated append format (reversed to newest-first when migrating on next prepend),
 * 3) Plain unnumbered text (e.g. written by `mode: "replace"`), treated as a single entry.
 */
export function parseNoteEntries(raw: string): string[] {
	const normalized = normalizeNoteLineEndings(raw).replace(/^\n+|\n+$/g, "");
	if (!normalized.trim()) return [];
	const lines = normalized.split("\n");
	while (lines.length > 0 && lines[0]!.trim() === NOTES_TRIM_NOTICE) lines.shift();
	while (lines.length > 0 && lines[lines.length - 1]!.trim() === NOTES_TRIM_NOTICE) lines.pop();
	const cleaned = lines.join("\n").replace(/^\n+|\n+$/g, "");
	if (!cleaned.trim()) return [];

	// Numbered format: sequential top-level `1. `, `2. `, ... entries.
	const firstMatch = NUMBERED_NOTE_ITEM_RE.exec(lines[0] ?? "");
	if (firstMatch && Number(firstMatch[1]) === 1) {
		const entries: string[] = [];
		let expected = 1;
		let currentLines: string[] | undefined;
		let currentIndent = "";
		for (const line of lines) {
			const match = NUMBERED_NOTE_ITEM_RE.exec(line);
			if (match && Number(match[1]) === expected) {
				if (currentLines !== undefined) entries.push(currentLines.join("\n"));
				currentLines = [match[2] ?? ""];
				currentIndent = " ".repeat(match[1]!.length + 2);
				expected += 1;
			} else if (currentLines !== undefined) {
				currentLines.push(currentIndent && line.startsWith(currentIndent) ? line.slice(currentIndent.length) : line);
			}
		}
		if (currentLines !== undefined) entries.push(currentLines.join("\n"));
		return entries.filter((item) => item.trim().length > 0);
	}

	// Legacy `---`-separated format (old entries were oldest-first; reverse so newest stays first).
	if (cleaned.includes("\n\n---\n\n")) {
		return cleaned
			.split(/\n\n---\n\n/)
			.map((part) => part.replace(/^\n+|\n+$/g, ""))
			.filter((part) => part.trim().length > 0 && part.trim() !== NOTES_TRIM_NOTICE)
			.reverse();
	}

	return [cleaned];
}

/** Clip the single newest entry so its numbered rendering (`1. ...` + trailing `\n`) stays within `maxChars`. */
function clipFirstNumberedEntry(entry: string, maxChars: number): string {
	const rawBudget = Math.max(1, maxChars - 4);
	let budget = rawBudget;
	let clipped = clipNoteEntry(entry, budget);
	while (formatSingleNumberedNote(1, clipped).length + 1 > maxChars && budget > 1) {
		const overflow = formatSingleNumberedNote(1, clipped).length + 1 - maxChars;
		budget = Math.max(1, budget - overflow);
		clipped = clipNoteEntry(entry, budget);
	}
	return clipped;
}

/**
 * Prepend a note entry to an existing newest-first entry list under the total character cap.
 * Newest entries stay at the top (`1.`, `2.`, ...); oldest entries are trimmed from the tail.
 * Returns the surviving entries, whether older entries were trimmed, and the rendered text (with trailing newline when non-empty).
 */
export function prependBoundedNoteEntries(
	existing: readonly string[],
	entry: string,
	maxChars = MAX_NOTES_CHARS,
): { entries: string[]; trimmed: boolean; text: string } {
	const cleanedEntry = normalizeNoteLineEndings(entry).replace(/^\n+|\n+$/g, "");
	if (maxChars <= 0 || !cleanedEntry.trim()) {
		return { entries: [], trimmed: false, text: "" };
	}
	if (maxChars <= 4) {
		if (maxChars <= 1) return { entries: [], trimmed: false, text: "" };
		const hard = clipNoteEntry(cleanedEntry, maxChars - 1);
		return { entries: hard ? [hard] : [], trimmed: false, text: hard ? `${hard}\n` : "" };
	}

	let newest = cleanedEntry;
	let clippedNewest = false;
	if (formatSingleNumberedNote(1, newest).length + 1 > maxChars) {
		newest = clipFirstNumberedEntry(newest, maxChars);
		clippedNewest = true;
	}

	const candidates = [newest, ...existing.map(normalizeNoteLineEndings).filter((item) => item.trim().length > 0)];
	const renderWithNewline = (slice: readonly string[], withNotice: boolean): string => {
		const body = formatNumberedNotes(slice, withNotice);
		return body ? `${body}\n` : "";
	};

	if (clippedNewest) {
		// Dropping prior non-empty entries must not be silent: re-clip the newest entry to leave room for the trailing
		// notice so the reader can tell older notes were discarded (the notice only counts when it actually fits).
		const hadPrior = existing.some((item) => item.trim().length > 0);
		const noticeCap = maxChars - (NOTES_TRIM_NOTICE.length + 1);
		if (hadPrior && noticeCap >= 5) {
			const clipped = clipFirstNumberedEntry(cleanedEntry, noticeCap);
			const kept = [clipped];
			const text = renderWithNewline(kept, true);
			if (text.length <= maxChars) return { entries: kept, trimmed: true, text };
		}
		const kept = [newest];
		return { entries: kept, trimmed: false, text: renderWithNewline(kept, false) };
	}

	const fitPrefixCount = (withNotice: boolean): number => {
		let count = 0;
		for (let i = 0; i < candidates.length; i += 1) {
			const rendered = renderWithNewline(candidates.slice(0, i + 1), withNotice);
			if (rendered.length > maxChars) break;
			count = i + 1;
		}
		return count;
	};

	// First check without notice so nothing is dropped just to reserve room for the notice.
	const fullCount = fitPrefixCount(false);
	if (fullCount === candidates.length) {
		return { entries: candidates, trimmed: false, text: renderWithNewline(candidates, false) };
	}

	// Older entries must be trimmed from the tail: prefer keeping the trailing notice if at least 1 entry still fits.
	const countWithNotice = fitPrefixCount(true);
	if (countWithNotice > 0) {
		const kept = candidates.slice(0, countWithNotice);
		return { entries: kept, trimmed: true, text: renderWithNewline(kept, true) };
	}

	const kept = candidates.slice(0, Math.max(1, fullCount));
	return { entries: kept, trimmed: false, text: renderWithNewline(kept, false) };
}

/**
 * Prepend a handover note as numbered item `1.` and keep only the newest entries under the total character cap,
 * trimming oldest entries from the tail so a long-lived member's `notes/<name>.md` cannot grow without bound.
 *
 * Passing `locksDir` performs the read-modify-write inside the path lock; production callers (`writeNotes`) must pass the
 * same `paths.locks`, so both write paths share the lock from `notesLockName(filePath)`.
 */
export function prependBoundedNote(filePath: string, entry: string, maxChars = MAX_NOTES_CHARS, locksDir?: string): void {
	// Redact before clipping/measuring so a secret replacement cannot change the length after the cap was enforced.
	const safeEntry = redactCommandSecrets(entry);
	const write = (): void => {
		const text = readRegularFileSync(filePath);
		const existing = text === undefined ? [] : parseNoteEntries(text);
		const result = prependBoundedNoteEntries(existing, safeEntry, maxChars);
		writeNoteFile(filePath, result.text);
	};
	if (locksDir) withPathLock({ locks: locksDir }, notesLockName(filePath), write);
	else write();
}

function escapeOrdonClosingTag(text: string, tag: "ordon-board" | "ordon-notes"): string {
	return text.replace(new RegExp(`</${tag}>`, "gi"), `<\\/${tag}>`);
}

/**
 * Put handover notes in front of the task (report M11).
 *
 * Notes are "what this plot has stepped in before", written by the manager for this member, and last longer than the board;
 * previously they were only persisted, so members never saw them and the record was wasted.
 */
export function withNotes(notes: string | undefined, task: string): string {
	const trimmed = notes?.trim();
	if (!trimmed) return task;
	return `<ordon-notes>\n${escapeOrdonClosingTag(trimmed, "ordon-notes")}\n</ordon-notes>\n\n${task}`;
}

/** The board is visible to the whole team; its latest content is read on every dispatch. */
export function withBoard(board: string, task: string): string {
	const trimmed = board.trim();
	if (!trimmed) return task;
	return `<ordon-board>\n${escapeOrdonClosingTag(trimmed, "ordon-board")}\n</ordon-board>\n\n${task}`;
}

/** Shared facts of recent completed tasks, attached automatically on dispatch to cut duplicate discovery and manual retelling. */
export function withFacts(facts: string, task: string): string {
	const trimmed = facts.trim();
	if (!trimmed) return task;
	return `<ordon-facts>\n${trimmed}\n</ordon-facts>\n\n${task}`;
}

/**
 * Markdown of a task report. Exported for testability (report H4: the three states must show up in the file).
 */
export function renderReport(input: {
	taskId: string;
	member: string;
	task: string;
	reply: string;
	error?: string;
	startedAt: number;
	finishedAt: number;
	sessionFile: string;
	/** Number of hands-on boss edits (recorded in the report). */
	selfEdits: number;
	/** Outcome of the three states (report H4): done has a body / unknown ran without speaking / failed errored or timed out. */
	outcome: TaskOutcome;
	/**
	 * Formal delivery body (submitted via `report(done)`); not passed for a pure failure.
	 *
	 * A failure at the end of the turn is only the run state of that round and must not swallow the deliverables the member
	 * already submitted; but the scraps of a pure-failure turn must not be treated as the body either, so only tasks with a
	 * formal delivery take the keep branch.
	 */
	delivery?: string;
	cleanupWarning?: string;
	/** Personal execution plan Markdown from the closing archive. */
	planMarkdown?: string;
}): string {
	const seconds = ((input.finishedAt - input.startedAt) / 1000).toFixed(1);
	// `## Result` holds only the body: a failure after a formal delivery keeps the deliverable and moves the diagnostic into the
	// existing `## Warnings` section; a pure failure (never delivered a body) keeps the old single `error:` line, with one
	// redacted scene line for a timeout. Report errors from failure settlement are "host-side hand-carried": `failAll(reason)`
	// may embed an unredacted stderr headline, so cover it again here (idempotently): the report is a permanent on-disk
	// surface, credential values must be swapped out, while the real error cause and stack frames stay untouched.
	const failedBody = redactCommandSecrets(input.outcome.error ?? input.error ?? "unknown failure");
	const timeoutDetail = input.outcome.status === "failed" && input.outcome.timeoutContext
		? formatTimeoutDiagnostic(input.outcome.timeoutContext)
		: undefined;
	const kept = input.delivery?.trim();
	const safeDelivery = kept ? redactCommandSecrets(kept) : undefined;
	const rawReply = input.reply.trim();
	const safeReply = rawReply ? redactCommandSecrets(rawReply) : "";
	const result = input.outcome.status === "failed"
		? (safeDelivery ?? (timeoutDetail ? `error: ${failedBody}\n\n${timeoutDetail}` : `error: ${failedBody}`))
		: safeReply || "(no body output this turn: status=unknown)";
	const safeTask = redactCommandSecrets(input.task);
	const safeCleanup = input.cleanupWarning ? redactCommandSecrets(input.cleanupWarning) : "";
	const warnings = [
		input.outcome.status === "failed" && kept ? `error: ${failedBody}` : "",
		input.outcome.status === "failed" && kept && timeoutDetail ? timeoutDetail : "",
		safeCleanup,
	].filter((part) => part.trim().length > 0).join("\n\n");
	return [
		`# ${input.taskId}`,
		"",
		`- member: ${input.member}`,
		`- started: ${new Date(input.startedAt).toISOString()}`,
		`- finished: ${new Date(input.finishedAt).toISOString()} (${seconds}s)`,
		`- session: ${input.sessionFile}`,
		`- status: ${input.outcome.status}`,
		`- boss self-edits: ${input.selfEdits}`,
		"",
		"## Task",
		"",
		safeTask,
		"",
		...(input.planMarkdown?.trim() ? ["## Plan", "", redactCommandSecrets(input.planMarkdown.trim()), ""] : []),
		"## Result",
		"",
		result,
		"",
		...(warnings ? ["## Warnings", "", warnings, ""] : []),
	].join("\n");
}

const KEY_HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/;
const SUMMARY_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const ANY_HEADING_RE = /^#{1,6}(?:\s+|$)/;
const ITEM_BRACKET_HEADING_RE = /^\[([A-Za-z0-9][A-Za-z0-9._-]{0,47})\](?:\s+(.*))?$/;
const ITEM_ANCHOR_HEADING_RE = /^(.*?)\s*\{#([A-Za-z0-9][A-Za-z0-9._-]{0,47})\}\s*$/;
const SKIPPED_SECTION_LABEL_RE = /^(?:approach|items|方案|条目)$/i;
const SECTION_LABEL_RE =
	/^(?:summary|conclusion|results?|verdict|rework\s+response|root\s+cause|problem|changes|changed\s+files|modified|files|verification|verified|tests?|risks?|remaining\s+issues|assumptions?|plan|blockers?|next\s+steps?|结论|总结|摘要|返工说明|根因|问题|改动|改动文件|修改|变更|验证|测试|结果|未决|未决假设|假设|风险|遗留问题|阻塞|注意事项|下一步)$/i;
const KEY_ZH_RE = /^(?:结论|总结|摘要|改动|改动文件|修改|变更|验证|测试|结果|未决|未决假设|假设|风险|阻塞|注意事项|下一步)\s*[:：]/;
const KEY_EN_RE = /^(?:summary|conclusion|results?|verdict|changes|changed\s+files|modified|files|verification|verified|tests?|risks?|assumptions?|plan|blockers?|next\s+steps?)\s*:/i;

/**
 * Strip Markdown decorations around a "key line": list prefixes, bold/italic wrappers and backticks.
 *
 * The delivery template writes keys as `` `Summary:` `` (inline-code wrapped); the old implementation only stripped
 * bold/italic, leaving backticks at the key start so `KEY_*_RE` end-to-end extraction entirely MISSed (P2-f).
 */
function stripKeyDecorations(line: string): string {
	return line
		.replace(/^(?:[-*+]\s+|\d+\.\s+)/, "")
		.replace(/^(?:\*\*|__|[*_])([^*_]+?)(?:\*\*|__|[*_])/, "$1")
		.replace(/`/g, "")
		.trim();
}

function stripHeadingLabel(raw: string): string {
	return stripKeyDecorations(raw).replace(/\s*[:：]\s*$/, "").trim();
}

function cleanSectionBodyLine(raw: string): string {
	return raw.trim().replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/, "").trim();
}

/**
 * Find the first non-empty prose/bullet line inside the section starting after `headingIdx`
 * (skipping fenced code blocks and stopping at the next Markdown heading).
 */
function findFirstSectionContentLine(lines: readonly string[], headingIdx: number): { index: number; text: string } | undefined {
	let fenceChar: string | undefined;
	let fenceLen = 0;
	for (let j = headingIdx + 1; j < lines.length; j += 1) {
		const raw = lines[j]!;
		const fence = SUMMARY_FENCE_RE.exec(raw);
		if (fence) {
			const marker = fence[1]!;
			const ch = marker[0]!;
			if (!fenceChar) {
				fenceChar = ch;
				fenceLen = marker.length;
			} else if (ch === fenceChar && marker.length >= fenceLen && raw.trim().length === marker.length) {
				fenceChar = undefined;
				fenceLen = 0;
			}
			continue;
		}
		if (fenceChar) continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		if (ANY_HEADING_RE.test(trimmed)) break;
		const cleaned = cleanSectionBodyLine(trimmed);
		if (cleaned) return { index: j, text: cleaned };
	}
	return undefined;
}

function extractKeySummaryLines(lines: readonly string[]): string[] {
	const out: string[] = [];
	const consumed = new Set<number>();
	let fenceChar: string | undefined;
	let fenceLen = 0;

	for (let i = 0; i < lines.length; i += 1) {
		if (consumed.has(i)) continue;
		const rawLine = lines[i]!;
		const fence = SUMMARY_FENCE_RE.exec(rawLine);
		if (fence) {
			const marker = fence[1]!;
			const ch = marker[0]!;
			if (!fenceChar) {
				fenceChar = ch;
				fenceLen = marker.length;
			} else if (ch === fenceChar && marker.length >= fenceLen && rawLine.trim().length === marker.length) {
				fenceChar = undefined;
				fenceLen = 0;
			}
			continue;
		}
		if (fenceChar) continue;

		const trimmed = rawLine.trim();
		if (!trimmed) continue;

		const headingMatch = KEY_HEADING_RE.exec(trimmed);
		if (headingMatch) {
			const rawHeadingText = headingMatch[2]!.trim();
			const bracketItem = ITEM_BRACKET_HEADING_RE.exec(rawHeadingText);
			if (bracketItem) {
				const itemId = bracketItem[1]!.trim();
				const itemTitle = bracketItem[2]?.trim();
				if (itemTitle) {
					out.push(`[${itemId}] ${itemTitle}`);
				} else {
					const first = findFirstSectionContentLine(lines, i);
					if (first) {
						consumed.add(first.index);
						out.push(`[${itemId}] ${first.text}`);
					}
				}
				continue;
			}
			const anchorItem = ITEM_ANCHOR_HEADING_RE.exec(rawHeadingText);
			if (anchorItem) {
				const itemTitle = anchorItem[1]?.trim();
				const itemId = anchorItem[2]!.trim();
				if (itemTitle) {
					out.push(`[${itemId}] ${itemTitle}`);
				} else {
					const first = findFirstSectionContentLine(lines, i);
					if (first) {
						consumed.add(first.index);
						out.push(`[${itemId}] ${first.text}`);
					}
				}
				continue;
			}

			const label = stripHeadingLabel(rawHeadingText);
			if (SKIPPED_SECTION_LABEL_RE.test(label)) {
				// Skip process/container headings (`## Approach`, `## Items`) so conclusion/changes/verification/items keep the budget.
				const nextHeadingIdx = lines.findIndex((ln, idx) => idx > i && !SUMMARY_FENCE_RE.test(ln) && ANY_HEADING_RE.test(ln.trim()));
				if (/^(?:approach|方案)$/i.test(label)) {
					const stopAt = nextHeadingIdx === -1 ? lines.length : nextHeadingIdx;
					for (let k = i + 1; k < stopAt; k += 1) consumed.add(k);
				}
				continue;
			}
			if (SECTION_LABEL_RE.test(label)) {
				const first = findFirstSectionContentLine(lines, i);
				if (first) {
					consumed.add(first.index);
					const prefixRe = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:：]\\s*`, "i");
					out.push(prefixRe.test(first.text) ? first.text : `${label}: ${first.text}`);
				}
				continue;
			}

			out.push(trimmed);
			continue;
		}

		const stripped = stripKeyDecorations(trimmed);
		if (KEY_ZH_RE.test(stripped) || KEY_EN_RE.test(stripped)) {
			out.push(trimmed);
		}
	}
	return out;
}

/** Join "main text + fixed suffix" within the total limit: the suffix takes its budget first, so the main text no longer pushes the receipt out of the limit. */
function withReceiptSuffix(text: string, suffix: string, limit: number): string {
	const budget = limit - suffix.length;
	if (budget < 1) return clipText(`${text}${suffix}`, limit, "");
	return `${clipText(text, budget, "").trimEnd()}${suffix}`;
}

/** Done-submission budget shared by the report tool and receipt clipping for regular roles: 600 characters. */
export const DONE_REPORT_MAX_CHARS = 600;

/** Done-submission budget for an explorer's full investigation report (archived in full to reports/<taskId>.md while superiors receive a compact summary): 6000 characters. */
export const EXPLORER_DONE_REPORT_MAX_CHARS = 6000;

/** Role-aware done-report character cap: explorer gets 6000 for full investigation reports, every other role 600. */
export function doneReportMaxChars(role: string | undefined): number {
	return role === "explorer" ? EXPLORER_DONE_REPORT_MAX_CHARS : DONE_REPORT_MAX_CHARS;
}

/**
 * Extract a compact receipt summary: short replies or failure errors are returned as-is; long replies prefer structured key
 * points (Chinese/English and Markdown bold compatible); beyond the limit they are clipped and point to
 * `reports/<taskId>.md`, so long output cannot blow up the superior's context.
 */
export function summarizeReceipt(
	reply: string,
	error: string | undefined,
	taskId: string,
	reportFileName: string,
	limit = DONE_REPORT_MAX_CHARS,
	timeoutDetail?: string,
): string {
	if (error) {
		const base = `[task ${taskId} failed] ${redactCommandSecrets(error.trim())}`;
		const raw = timeoutDetail ? `${base}\n${redactCommandSecrets(timeoutDetail)}` : base;
		return raw.length <= limit ? raw : withReceiptSuffix(raw, ` (see ${reportFileName})`, limit);
	}
	const trimmed = redactCommandSecrets(reply.trim());
	if (!trimmed) return `(no body output; see ${reportFileName})`;
	if (trimmed.length <= limit) return trimmed;

	const lines = trimmed.split(/\r?\n/);
	const picked = extractKeySummaryLines(lines);
	const source = picked.length >= 2 || (picked.length === 1 && KEY_HEADING_RE.test(lines.find((l) => l.trim().length > 0)?.trim() ?? ""))
		? picked.join("\n")
		: trimmed;
	if (source.length <= limit) {
		return withReceiptSuffix(source, `\n… (full body in ${reportFileName})`, limit);
	}
	return withReceiptSuffix(source, `\n… (summarized; full body in ${reportFileName})`, limit);
}
