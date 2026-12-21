/**
 * Pure helpers for `scripts/check-docs.mjs`, extracted so the doc gates can be self-tested.
 *
 * `check-docs.mjs` is a plain Node script (no build step), so this module is `.mjs` too and its typed surface is
 * declared in `check-docs-lib.d.mts` for the Vitest cases under `test/scripts/`.
 */

import ts from "typescript";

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
function scan(text, maskStrings, options = {}) {
	/** Nested contexts: `code` frames carry the brace depth of an ongoing `${...}` interpolation. */
	const stack = [{ kind: "code", braces: 0 }];
	let out = "";
	let i = 0;
	const blank = (ch) => (ch === "\n" ? ch : " ");
	const comments = options.comments;
	const hash = options.hash === true;
	const pushComment = (contentStart, contentEnd) => {
		if (!comments) return;
		comments.push({ contentStart, contentEnd, line: 1 + (text.slice(0, contentStart).match(/\n/g) ?? []).length });
	};
	while (i < text.length) {
		const top = stack[stack.length - 1];
		const ch = text[i];
		const next = text[i + 1];
		if (top.kind === "code") {
			if (ch === "/" && next === "/") {
				const end = text.indexOf("\n", i);
				pushComment(i + 2, end === -1 ? text.length : end);
				stack.push({ kind: "line" });
				out += "  ";
				i += 2;
				continue;
			}
			if (ch === "/" && next === "*") {
				const close = text.indexOf("*/", i + 2);
				pushComment(i + 2, close === -1 ? text.length : close);
				stack.push({ kind: "block" });
				out += "  ";
				i += 2;
				continue;
			}
			if (hash && ch === "#") {
				const end = text.indexOf("\n", i);
				pushComment(i + 1, end === -1 ? text.length : end);
				stack.push({ kind: "line" });
				out += " ";
				i += 1;
				continue;
			}
			// Always enter string/template frames, even when keeping their bodies verbatim: `stripComments` must not
			// mistake `//` or `/*` inside a literal for a comment. `maskStrings` controls body blanking.
			if (ch === '"' || ch === "'") {
				stack.push({ kind: "str", quote: ch });
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "`") {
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
						out += maskStrings ? " " : "}";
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
				out += maskStrings ? blank(ch) + blank(next ?? "") : ch + (next ?? "");
				i += 2;
				continue;
			}
			if (ch === top.quote) {
				stack.pop();
				out += ch;
				i += 1;
				continue;
			}
			out += maskStrings ? blank(ch) : ch;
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
			out += maskStrings ? blank(ch) + blank(next ?? "") : ch + (next ?? "");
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
			out += maskStrings ? "  " : "${";
			stack.push({ kind: "code", braces: 1 });
			i += 2;
			continue;
		}
		out += maskStrings ? blank(ch) : ch;
		i += 1;
		continue;
	}
	return out;
}

/** Keywords after which a `/` starts a regex rather than a division (`return /re/`, `case /re/:`). */
const REGEX_PREFIX_WORDS = new Set(["return", "case", "typeof", "delete", "void", "in", "of", "instanceof", "yield", "await", "new", "throw"]);

/** Control headers whose closing `)` may be followed directly by an expression statement starting with a regex. */
const CONTROL_PAREN_WORDS = new Set(["if", "while", "for", "with"]);

/** Operator characters after which a `/` starts a regex rather than a division. */
const REGEX_PREFIX_CHARS = "([{=:;,+-*%<>!&|?~^";

/** Word immediately before the `(` matching the `)` at `closeIndex`, or "" when there is none. */
function wordBeforeMatchingParen(codeSoFar, closeIndex) {
	let depth = 0;
	for (let i = closeIndex; i >= 0; i -= 1) {
		if (codeSoFar[i] === ")") depth += 1;
		else if (codeSoFar[i] === "(") {
			depth -= 1;
			if (depth === 0) {
				let end = i - 1;
				while (end >= 0 && /\s/.test(codeSoFar[end])) end -= 1;
				let start = end;
				while (start >= 0 && /[\w$]/.test(codeSoFar[start])) start -= 1;
				const word = codeSoFar.slice(start + 1, end + 1);
				// A property call (`obj.if(x) / 2`, `obj . if(x) / 2`) is not a control-statement header.
				return isPropertyAccessWord(codeSoFar, start + 1) ? "" : word;
			}
		}
	}
	return "";
}

/** True when the word starting at `wordStart` is preceded (skipping whitespace) by a property-access dot, also `?.`. */
function isPropertyAccessWord(text, wordStart) {
	let p = wordStart - 1;
	while (p >= 0 && /\s/.test(text[p])) p -= 1;
	return p >= 0 && text[p] === ".";
}

/**
 * True when the next `/` at this position opens a regex literal instead of a division: at the start of a line/file, right
 * after an operator, after a keyword such as `return`, or after a control header such as `if (ok)`. A division always
 * follows an operand (`a / b`, `f(x) / y`, `1 / 2`, `x++ / 2`), including postfix `++`/`--`.
 */
function regexMayStart(codeSoFar) {
	let index = codeSoFar.length - 1;
	while (index >= 0 && /\s/.test(codeSoFar[index])) index -= 1;
	if (index < 0) return true;
	// Postfix increment/decrement leaves an operand, so the following slash is division (`x++ / 2`).
	if ((codeSoFar[index] === "+" && codeSoFar[index - 1] === "+") || (codeSoFar[index] === "-" && codeSoFar[index - 1] === "-")) {
		return false;
	}
	const ch = codeSoFar[index];
	if (ch === ")") return CONTROL_PAREN_WORDS.has(wordBeforeMatchingParen(codeSoFar, index));
	// Postfix TypeScript non-null assertion ends an expression (`value! / 2` is division), while a prefix logical not still
	// leaves the operand slot open (`!/re/` starts a regex, `x = !/re/.test(y)`).
	if (ch === "!") return !endsExpressionBeforeBang(codeSoFar, index);
	if (REGEX_PREFIX_CHARS.includes(ch)) return true;
	if (!/[\w$]/.test(ch)) return false;
	let start = index;
	while (start >= 0 && /[\w$]/.test(codeSoFar[start])) start -= 1;
	const word = codeSoFar.slice(start + 1, index + 1);
	if (!REGEX_PREFIX_WORDS.has(word)) return false;
	// A keyword-named property (`obj.return / 2`, `obj . return / 2`, `obj?.return / 2`) is an operand, not a keyword: division.
	return !isPropertyAccessWord(codeSoFar, start + 1);
}

/** Words that cannot be the operand a postfix `!` binds to (`return !/re/`, `else !/re/.test(x)` still start a regex). */
const NON_OPERAND_WORDS = new Set([...REGEX_PREFIX_WORDS, "else", "do"]);

/** True when the `!` at `bangIndex` is a postfix non-null assertion (the token before it ends an expression). */
function endsExpressionBeforeBang(codeSoFar, bangIndex) {
	let before = bangIndex - 1;
	while (before >= 0 && /\s/.test(codeSoFar[before])) before -= 1;
	if (before < 0) return false;
	const prev = codeSoFar[before];
	if (/[\w$]/.test(prev)) {
		let start = before;
		while (start > 0 && /[\w$]/.test(codeSoFar[start - 1])) start -= 1;
		const word = codeSoFar.slice(start, before + 1);
		// A keyword-named property (`obj.return! / 2`, `obj . return! / 2`) is an operand, so the `!` is postfix.
		if (isPropertyAccessWord(codeSoFar, start)) return true;
		return !NON_OPERAND_WORDS.has(word);
	}
	return prev === ")" || prev === "]" || prev === '"' || prev === "'" || prev === "`";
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
 * Python comment scanner: only `#` line comments are comments; `//` and block-comment-like text stay code, while
 * single/double quoted strings and triple-quoted strings hide any `#` inside them. JS regex detection does not apply.
 */
export function pythonCodeComments(text) {
	const comments = [];
	let i = 0;
	let line = 1;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\n") {
			line += 1;
			i += 1;
			continue;
		}
		if (ch === "#") {
			const end = text.indexOf("\n", i + 1);
			const contentEnd = end === -1 ? text.length : end;
			comments.push({ line, text: text.slice(i + 1, contentEnd) });
			i = contentEnd;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const triple = text[i + 1] === ch && text[i + 2] === ch;
			if (triple) {
				i += 3;
				while (i < text.length) {
					if (text[i] === "\\") {
						if (text[i + 1] === "\n") line += 1;
						i += 2;
						continue;
					}
					if (text[i] === "\n") line += 1;
					if (text[i] === ch && text[i + 1] === ch && text[i + 2] === ch) {
						i += 3;
						break;
					}
					i += 1;
				}
				continue;
			}
			i += 1;
			while (i < text.length) {
				if (text[i] === "\\") {
					if (text[i + 1] === "\n") line += 1;
					i += 2;
					continue;
				}
				if (text[i] === "\n") {
					line += 1;
					i += 1;
					break;
				}
				if (text[i] === ch) {
					i += 1;
					break;
				}
				i += 1;
			}
			continue;
		}
		i += 1;
	}
	return comments;
}

/**
 * Every real comment (with its 1-based starting line) from code. `language: "python"` uses the independent Python
 * scanner; the default TypeScript/JavaScript scanner is string/template/regex-aware so quoted characters inside a regex
 * literal or a string never hide or fabricate a comment. `hash` enables `#` line comments in the JS-family scan.
 */
export function codeComments(text, options = {}) {
	if (options.language === "python") return pythonCodeComments(text);
	const comments = [];
	scan(text, false, { comments, hash: options.hash === true });
	return comments.map((comment) => ({
		line: comment.line,
		text: text.slice(comment.contentStart, comment.contentEnd),
	}));
}

/** Modifier names that keep an `it` registration active: they change how the case runs, not whether it runs. */
export const ACTIVE_IT_MODIFIERS = ["concurrent", "each", "runIf", "sequential"];

/** Modifier names that make a registration non-active: exclusive, expected-failure, skipped or pending. */
export const INACTIVE_IT_MODIFIERS = ["fails", "only", "skip", "skipIf", "todo", "todoIf"];

/**
 * `it` recognition runs on the TypeScript syntax tree instead of a hand-written scanner: the project already ships
 * `typescript` (the same parser that type-checks these files), so text that merely *looks* like a registration cannot be
 * counted. A regex body (`/a it (/`), an unrelated object's property (`foo.it(...)`) and a parameter named `it` produce
 * no `it` chain; an argument that is a regex (`it.each(/[)]/).only(...)`) no longer truncates the chain, so the `only`
 * stays visible to the exclusive/skip gate instead of being lost to a paren-matching scan.
 */

/** Unwrap grouping nodes so `(it).only(...)` reads like `it.only(...)`. */
function unwrapGrouping(node) {
	let current = node;
	while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
	return current;
}

/** Peel a call chain back to one of the allowed roots: `{ modifiers, calls }`, or `undefined` for any other root. */
function peelRegistrationChain(node, roots) {
	const modifiers = [];
	let calls = 0;
	let current = unwrapGrouping(node);
	for (;;) {
		if (ts.isCallExpression(current)) {
			calls += 1;
			current = unwrapGrouping(current.expression);
			continue;
		}
		if (ts.isPropertyAccessExpression(current)) {
			modifiers.push(current.name.text);
			current = unwrapGrouping(current.expression);
			continue;
		}
		if (ts.isIdentifier(current) && roots.includes(current.text)) return { modifiers: modifiers.reverse(), calls };
		return undefined;
	}
}

/** Vitest's `it` and `test` are aliases; both register cases. */
const IT_ROOTS = ["it", "test"];

/** Peel a call chain back to a bare `it` or `test`, `undefined` for any other root. */
function peelItChain(node) {
	return peelRegistrationChain(node, IT_ROOTS);
}

const registrationCache = new Map();

/**
 * Every `it` chain that registers a case (or would, when a modifier suppresses it), with its modifiers in chain order.
 *
 * Not anchored to statement start: a registration inside a branch (`if (cond) it.only(...)`) still counts as a
 * registration, and modifiers may sit on either side of `.each` (`it.each(cases).only(...)`, `it.only.each(cases)(...)`).
 * Only the outermost call of a chain is reported, so `it.each(cases)(...)` is one registration; a bare `it` that is
 * never called (a parameter, a property of another object) is not a registration at all.
 */
export function itRegistrations(text) {
	const cached = registrationCache.get(text);
	if (cached !== undefined) return cached;
	const source = ts.createSourceFile("check-docs-fixture.ts", text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, ts.ScriptKind.TS);
	const found = [];
	const visit = (node) => {
		if (ts.isCallExpression(node)) {
			const parent = node.parent;
			// The inner `it.each(cases)` of `it.each(cases)(...)` belongs to the outer registration.
			const isInnerCall =
				parent !== undefined &&
				((ts.isPropertyAccessExpression(parent) && parent.expression === node) ||
					(ts.isCallExpression(parent) && parent.expression === node));
			if (!isInnerCall) {
				const chain = peelItChain(node);
				if (chain !== undefined && chain.calls > 0) found.push(chain);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	if (registrationCache.size >= 512) registrationCache.clear();
	registrationCache.set(text, found);
	return found;
}

/** Recursively collect static literal fragments of a title expression (strings, templates and `+` concatenations). */
function collectStaticTitleText(node) {
	const current = unwrapGrouping(node);
	if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) return current.text;
	if (ts.isTemplateExpression(current)) {
		let out = current.head.text;
		for (const span of current.templateSpans) {
			out += collectStaticTitleText(span.expression);
			out += span.literal.text;
		}
		return out;
	}
	if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		return collectStaticTitleText(current.left) + collectStaticTitleText(current.right);
	}
	return "";
}

/**
 * First-argument title literals of every `it` / `test` / `describe` registration, including curried forms such as
 * `it.each(cases)("title", fn)` and static fragments of template literals (`it(\`title ${x}\`, fn)`) or `+` concatenations
 * (`it("title" + x, fn)`): the second parenthesis group is the registration call, so its title is checked too.
 */
export function registrationTitles(text) {
	const source = ts.createSourceFile("check-docs-titles.ts", text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, ts.ScriptKind.TS);
	const titles = [];
	const visit = (node) => {
		if (ts.isCallExpression(node)) {
			const parent = node.parent;
			const isInnerCall =
				parent !== undefined &&
				((ts.isPropertyAccessExpression(parent) && parent.expression === node) ||
					(ts.isCallExpression(parent) && parent.expression === node));
			if (!isInnerCall) {
				const chain = peelRegistrationChain(node, [...IT_ROOTS, "describe"]);
				if (chain !== undefined && chain.calls > 0) {
					const first = node.arguments[0];
					if (first) {
						const title = collectStaticTitleText(first);
						if (title) titles.push(title);
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return titles;
}

/**
 * Every `it.<modifier>` seen on a registration chain in a test file, so a gate can reject exclusive (`only`),
 * expected-failure (`fails`) and skipped/pending variants instead of silently counting them. Includes chain-only
 * modifiers (`it.each(cases).only(...)`) and registrations inside a branch (`if (cond) it.only(...)`), and reports unknown
 * modifiers too so a `it.<somethingElse>` typo cannot slip through as active.
 */
export function itRegistrationModifiers(text) {
	const modifiers = new Set(itRegistrations(text).flatMap((registration) => registration.modifiers));
	return [...modifiers].sort();
}

/**
 * Count real, active `it(...)` registrations in a test file — the only ones a `pnpm unit` run can execute.
 * `it.each(...)` counts once, and `it.concurrent(...)` / `it.sequential(...)` / `it.runIf(cond)(...)` stay active (they
 * change how or under which condition the case runs at runtime, and a permanently-false `runIf` is a test-quality
 * question, not a counting one). Exclusive (`it.only`), expected-failure (`it.fails`), skipped (`it.skip` / `it.skipIf`)
 * and pending (`it.todo`) variants — at statement start, inside an `if`, or chained after `.each(...)` — never inflate a
 * baseline, and an unknown modifier is treated as non-active so a typo cannot pass as a live case. Anything inside
 * comments, strings or template literals is ignored. `itRegistrationModifiers` is the companion gate that rejects those
 * variants outright.
 */
export function countItRegistrations(text) {
	return itRegistrations(text).filter(
		(registration) => registration.modifiers.every((modifier) => ACTIVE_IT_MODIFIERS.includes(modifier)),
	).length;
}

/** Count statement-level `check(...)` registrations in the doc-assertion script, ignoring comments, strings and templates. */
export function countCheckRegistrations(text) {
	const stripped = blankCommentsAndStrings(text);
	return (stripped.match(/^\s*check\s*\(/gm) ?? []).length;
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

/** The tool-table row for a role in README / DESIGN (`| worker | a/b | ...` or `| **worker** | ... |`), or "" when the row is missing. */
export function roleRowOf(docText, role) {
	return docText.split("\n").find((line) => new RegExp(`^\\|\\s*(?:\\*\\*|\`)?${role}\\b`).test(line)) ?? "";
}

/** Parse the tool cell of a role row: `a/b + c/d` or backticked `**Base:** \`a\`, \`b\`<br>...` → the exact tool set. */
export function docToolsOfRow(row) {
	const cell = row.split("|")[2] ?? "";
	const backticked = [...cell.matchAll(/`([^`]+)`/g)]
		.flatMap((match) => (match[1] ?? "").split(/[+/,]/))
		.map((tool) => tool.trim())
		.filter(Boolean);
	if (backticked.length > 0) return new Set(backticked);
	return new Set(
		cell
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

/** Team-scoped state names that must never be hardcoded at the project-level `.pi/steward/` root. */
const TEAM_SCOPED_STATE =
	/(?<!teams\/<name>\/)(?<!teams\/default\/)\.pi\/steward\/(agents|members|departments|boards|archive|logs|verification|board\.md|map\.md|tasks\.json|team\.json|workflows\.json|facts\.json|approval\.json|handover\.json|plan\.md|plan\.draft\.md|assigned-tasks\.json|member-profiles\.json|pause-state\.json|boss-buffer\.json)(?![\w-])/g;
/** Concrete task directories: `.pi/steward/tasks/<id>/` (and the no-id `.pi/steward/tasks/` form). */
const TEAM_SCOPED_TASKS = /(?<!teams\/<name>\/)(?<!teams\/default\/)\.pi\/steward\/tasks\/[\w.<>/-]*/g;
/** Fragments that are legitimately project-level: the global crash log. */
const EXEMPT_FRAGMENTS = [/~\/\.pi\/steward\/logs\/crash\.log/g];
/** The project-level boss addendum stays legal only when the line describes a fallback/read, never an active write. */
const PROJECT_BOSS_FALLBACK = /\.pi\/steward\/agents\/boss\.md/g;
const FALLBACK_CONTEXT = /\b(?:fallback|falls back|falling back|legacy|read-only|reads?)\b|回退|兼容|只读|读取/u;
/**
 * An inline-code span is a worked example only when one of these markers immediately introduces it. A marker
 * elsewhere on the line (or a substring such as "sampled") never exempts a real path field.
 */
const EXAMPLE_MARKER = /(?:for example|e\.g\.|such as|for instance)\s*[:,]?\s*$/i;

/** Backtick-delimited inline code spans, honouring the opening run length (``double`` spans are one span). */
function inlineCodeSpans(line) {
	const spans = [];
	let index = 0;
	while (index < line.length) {
		if (line[index] !== "`" || (index > 0 && line[index - 1] === "\\")) {
			index += 1;
			continue;
		}
		let run = 0;
		while (line[index + run] === "`") run += 1;
		let cursor = index + run;
		let closed = false;
		while (cursor < line.length) {
			if (line[cursor] === "`" && line[cursor - 1] !== "\\") {
				let close = 0;
				while (line[cursor + close] === "`") close += 1;
				if (close === run) {
					spans.push({ open: index, start: index + run, end: cursor });
					index = cursor + close;
					closed = true;
					break;
				}
				cursor += close;
				continue;
			}
			cursor += 1;
		}
		if (!closed) index += run;
	}
	return spans;
}

const spanAt = (spans, index) => spans.find((span) => span.start <= index && index < span.end);
const exampleIntroduces = (line, span) => EXAMPLE_MARKER.test(line.slice(0, span.open).trimEnd());

/**
 * Report `${line}: ${path}` hits where a doc or comment writes team-scoped state under `.pi/steward/` at the project
 * root instead of the active team root `.pi/steward/teams/<name>/`. Project-wide paths stay legal: the shared config,
 * `active-team`, `tmp/`, the global crash log and the project-level `agents/boss.md` fallback. Inline-code example
 * paths that are themselves inline code and immediately introduced by an example marker ("for example", "such as",
 * "e.g.", "for instance") are ignored, while bare paths, unmarked inline code and every other inline-code path are
 * checked. A marker elsewhere on the line never exempts a later real path. The project-level `agents/boss.md` is
 * exempt only on fallback/read wording; an active write to it is still reported.
 */
export function teamStatePathHits(text) {
	const hits = [];
	text.split("\n").forEach((line, index) => {
		// Mask legitimate fragments in place so a crash-log mention never hides a sibling boards hit on the same line.
		let masked = EXEMPT_FRAGMENTS.reduce((value, pattern) => value.replace(pattern, (fragment) => " ".repeat(fragment.length)), line);
		// The project-level boss addendum is only a legacy read fallback; an init/write sentence must still be reported.
		if (FALLBACK_CONTEXT.test(line)) {
			masked = masked.replace(PROJECT_BOSS_FALLBACK, (fragment) => " ".repeat(fragment.length));
		}
		const spans = inlineCodeSpans(masked);
		const matches = [...masked.matchAll(TEAM_SCOPED_STATE), ...masked.matchAll(TEAM_SCOPED_TASKS)].sort(
			(a, b) => a.index - b.index,
		);
		for (const match of matches) {
			const span = spanAt(spans, match.index);
			if (span && exampleIntroduces(line, span)) continue;
			hits.push(`${index + 1}: ${match[0]}`);
		}
	});
	return hits;
}
