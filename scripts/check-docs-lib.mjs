/**
 * Pure helpers for `scripts/check-docs.mjs`, extracted so the doc gates can be self-tested.
 *
 * `check-docs.mjs` is a plain Node script (no build step), so this module is `.mjs` too and its typed surface is
 * declared in `check-docs-lib.d.mts` for the Vitest cases under `test/scripts/`.
 */

/** The member roles the docs must keep a tool-table row for; the authoritative set still comes from `ROLE_TOOLS`. */
export const MEMBER_ROLES = ["manager", "worker", "reviewer", "explorer"];

/**
 * Blank out comments (and, when `maskStrings` is set, the bodies of `'`, `"` and template literals) while preserving
 * line breaks and the quote/backtick boundaries. Needed because a `it(` written inside a comment or a literal must not
 * inflate a count gate, while `parseRoleTools` still needs the quoted tool names of `ROLE_TOOLS` verbatim.
 *
 * Regex literals are a context of their own: a bare `'` or `"` inside `/^(?!["'])/` is not a string opener, so without
 * a regex frame that quote would swallow the rest of the file and blank a real `it(...)`. A `/` opens a regex only where
 * an expression may start (line start, after `([{=:;,` and the other operator characters, or after a keyword such as
 * `return`), which keeps `a / b` and `f(x) / y` as division.
 */
function scan(text, maskStrings) {
	/** Nested contexts: `code` frames carry the brace depth of an ongoing `${...}` interpolation. */
	const stack = [{ kind: "code", braces: 0 }];
	let out = "";
	let i = 0;
	const blank = (ch) => (ch === "\n" ? ch : " ");
	while (i < text.length) {
		const top = stack[stack.length - 1];
		const ch = text[i];
		const next = text[i + 1];
		if (top.kind === "code") {
			if (ch === "/" && next === "/") {
				stack.push({ kind: "line" });
				out += "  ";
				i += 2;
				continue;
			}
			if (ch === "/" && next === "*") {
				stack.push({ kind: "block" });
				out += "  ";
				i += 2;
				continue;
			}
			if (maskStrings && (ch === '"' || ch === "'")) {
				stack.push({ kind: "str", quote: ch });
				out += ch;
				i += 1;
				continue;
			}
			if (maskStrings && ch === "`") {
				stack.push({ kind: "tpl" });
				out += ch;
				i += 1;
				continue;
			}
			// A regex literal starts where an expression may start; its body is code-like (kept verbatim, quoted
			// characters inside it never open a string) and ends at the first unescaped `/` outside a `[...]` class.
			if (ch === "/" && regexMayStart(out)) {
				stack.push({ kind: "regex", cls: false });
				out += ch;
				i += 1;
				continue;
			}
			if (top.braces > 0) {
				if (ch === "{") top.braces += 1;
				else if (ch === "}") {
					top.braces -= 1;
					if (top.braces === 0) {
						stack.pop();
						out += " ";
						i += 1;
						continue;
					}
				}
			}
			out += ch;
			i += 1;
			continue;
		}
		if (top.kind === "line") {
			if (ch === "\n") {
				stack.pop();
				out += ch;
				i += 1;
				continue;
			}
			out += blank(ch);
			i += 1;
			continue;
		}
		if (top.kind === "block") {
			if (ch === "*" && next === "/") {
				stack.pop();
				out += "  ";
				i += 2;
				continue;
			}
			out += blank(ch);
			i += 1;
			continue;
		}
		if (top.kind === "str") {
			if (ch === "\\") {
				out += blank(ch) + blank(next ?? "");
				i += 2;
				continue;
			}
			if (ch === top.quote) {
				stack.pop();
				out += ch;
				i += 1;
				continue;
			}
			out += blank(ch);
			i += 1;
			continue;
		}
		if (top.kind === "regex") {
			if (ch === "\n") {
				// A regex literal cannot span lines; a stray opener (or a mis-detected division) ends at the newline.
				stack.pop();
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "\\") {
				out += ch + (next ?? "");
				i += 2;
				continue;
			}
			if (ch === "[") top.cls = true;
			else if (ch === "]") top.cls = false;
			else if (ch === "/" && !top.cls) stack.pop();
			out += ch;
			i += 1;
			continue;
		}
		// Template literal body.
		if (ch === "\\") {
			out += blank(ch) + blank(next ?? "");
			i += 2;
			continue;
		}
		if (ch === "`") {
			stack.pop();
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "$" && next === "{") {
			out += "  ";
			stack.push({ kind: "code", braces: 1 });
			i += 2;
			continue;
		}
		out += blank(ch);
		i += 1;
		continue;
	}
	return out;
}

/** Keywords after which a `/` starts a regex rather than a division (`return /re/`, `case /re/:`). */
const REGEX_PREFIX_WORDS = new Set(["return", "case", "typeof", "delete", "void", "in", "of", "instanceof", "yield", "await", "new", "throw"]);

/** Operator characters after which a `/` starts a regex rather than a division. */
const REGEX_PREFIX_CHARS = "([{=:;,+-*%<>!&|?~^";

/**
 * True when the next `/` at this position opens a regex literal instead of a division: at the start of a line/file, right
 * after an operator, or after a keyword such as `return`. A division always follows an operand (`a / b`, `f(x) / y`, `1 / 2`).
 */
function regexMayStart(codeSoFar) {
	let index = codeSoFar.length - 1;
	while (index >= 0 && /\s/.test(codeSoFar[index])) index -= 1;
	if (index < 0) return true;
	const ch = codeSoFar[index];
	if (REGEX_PREFIX_CHARS.includes(ch)) return true;
	if (!/[\w$]/.test(ch)) return false;
	let start = index;
	while (start >= 0 && /[\w$]/.test(codeSoFar[start])) start -= 1;
	return REGEX_PREFIX_WORDS.has(codeSoFar.slice(start + 1, index + 1));
}

/** Blank out `//` and block comments only, keeping every string/template literal byte-for-byte. */
export function stripComments(text) {
	return scan(text, false);
}

/** Blank out comments and the bodies of string/template literals, so a literal line can never look like code. */
export function blankCommentsAndStrings(text) {
	return scan(text, true);
}

/**
 * Count real `it(...)` registrations in a test file.
 * `it.skip` / `it.skipIf` / `it.todo` never run as written cases so they must not inflate a baseline;
 * `it.each(...)` still counts once; anything inside comments, strings or template literals is ignored.
 */
export function countItRegistrations(text) {
	const stripped = blankCommentsAndStrings(text);
	return (stripped.match(/^\s*it(?:\.(?!skip|todo)[\w$]+[^(\n]*)?\s*\(/gm) ?? []).length;
}

/** Parse `ROLE_TOOLS` in `src/rack/rack-protocol.ts` into role → tool set (the code-side truth for the doc rows). */
export function parseRoleTools(protocolText) {
	const lines = stripComments(protocolText).split("\n");
	const start = lines.findIndex((line) => /export const ROLE_TOOLS\b/.test(line));
	if (start < 0) throw new Error("ROLE_TOOLS declaration is missing from src/rack/rack-protocol.ts");
	const roles = new Map();
	for (let index = start + 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (!line.trim()) continue;
		const match = /\t([\w$]+):\s*\[(.*)\],?$/.exec(line);
		if (!match) break;
		const tools = new Set((match[2].match(/"[^"]+"/g) ?? []).map((quoted) => quoted.slice(1, -1)));
		roles.set(match[1], tools);
	}
	if (roles.size === 0) throw new Error("ROLE_TOOLS declaration contains no role rows");
	return roles;
}

/** The tool-table row for a role in README / DESIGN (`| worker | a/b | ...`), or "" when the row is missing. */
export function roleRowOf(docText, role) {
	return docText.split("\n").find((line) => new RegExp(`^\\|\\s*${role}\\b`).test(line)) ?? "";
}

/** Parse the tool cell of a role row: `a/b + c/d` → the exact tool set. */
export function docToolsOfRow(row) {
	return new Set(
		(row.split("|")[2] ?? "")
			.split(/[+/]/)
			.map((tool) => tool.trim())
			.filter(Boolean),
	);
}

/** Exact set comparison so a stale extra tool fails just as loudly as a missing one. */
export function toolSetDiff(codeTools, docTools) {
	return {
		missing: [...codeTools].filter((tool) => !docTools.has(tool)),
		extra: [...docTools].filter((tool) => !codeTools.has(tool)),
	};
}
