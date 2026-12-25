/**
 * Source direct-run gate (`pnpm check:strip-types`).
 *
 * Automatically walks `src/rack/rack.ts`'s relative `.ts` value-import closure (skipping `import type` /
 * `export type` and comments, rejecting missing `.ts` extensions or missing targets) and imports every module
 * in the closure under `node --experimental-strip-types`.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const selfPath = fileURLToPath(import.meta.url);
const root = resolve(dirname(selfPath), "..");
export const RACK_STRIP_TYPES_ENTRY = "src/rack/rack.ts";

const IDENT_RE = /[A-Za-z0-9_$]/;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

const isIdent = (ch) => Boolean(ch && IDENT_RE.test(ch));

function skipLineComment(text, i) {
	while (i < text.length && text[i] !== "\n") i += 1;
	return i;
}

function skipBlockComment(text, i) {
	while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
	return Math.min(text.length, i + 2);
}

function skipQuoted(text, i) {
	const quote = text[i];
	const start = i + 1;
	i += 1;
	while (i < text.length) {
		if (text[i] === "\\") {
			i += 2;
			continue;
		}
		if (text[i] === quote) return { value: text.slice(start, i), end: i + 1 };
		i += 1;
	}
	return { value: text.slice(start), end: text.length };
}

function skipTemplate(text, i) {
	i += 1;
	while (i < text.length) {
		if (text[i] === "\\") {
			i += 2;
			continue;
		}
		if (text[i] === "`") return i + 1;
		if (text[i] === "$" && text[i + 1] === "{") {
			i += 2;
			let depth = 1;
			while (i < text.length && depth > 0) {
				const ch = text[i];
				if (ch === "/" && text[i + 1] === "/") i = skipLineComment(text, i + 2);
				else if (ch === "/" && text[i + 1] === "*") i = skipBlockComment(text, i + 2);
				else if (ch === '"' || ch === "'") i = skipQuoted(text, i).end;
				else if (ch === "`") i = skipTemplate(text, i);
				else {
					if (ch === "{") depth += 1;
					else if (ch === "}") depth -= 1;
					i += 1;
				}
			}
			continue;
		}
		i += 1;
	}
	return text.length;
}

function skipWsAndComments(text, i) {
	while (i < text.length) {
		const ch = text[i];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			i += 1;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			i = skipLineComment(text, i + 2);
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i = skipBlockComment(text, i + 2);
			continue;
		}
		break;
	}
	return i;
}

function parseStaticImportOrExport(text, start, keyword) {
	let i = skipWsAndComments(text, start + keyword.length);
	if (keyword === "import" && (text[i] === "(" || text[i] === ".")) return null;
	// Bare side-effect import: `import "./x.ts";`
	if (keyword === "import" && (text[i] === '"' || text[i] === "'")) {
		const q = skipQuoted(text, i);
		return { specifier: q.value, typeOnly: false, end: q.end };
	}
	// Detect `import type ...` / `export type ...`
	let typeOnly = false;
	if (text.startsWith("type", i) && !isIdent(text[i + 4])) {
		const afterType = skipWsAndComments(text, i + 4);
		const next = text[afterType];
		// `import type { ... } from`, `import type Foo from`, `import type * as ns from`, `export type { ... } from`, `export type * from`
		if (
			next === "{" ||
			next === "*" ||
			(isIdent(next) && !text.startsWith("from", afterType))
		) {
			typeOnly = true;
			i = afterType;
		}
	}
	// Walk clause until `from "spec"` or statement terminator `;` / `{` body / declaration.
	let braceDepth = 0;
	while (i < text.length) {
		i = skipWsAndComments(text, i);
		const ch = text[i];
		if (!ch) break;
		if (ch === "{") {
			braceDepth += 1;
			i += 1;
			continue;
		}
		if (ch === "}") {
			if (braceDepth === 0) return null;
			braceDepth -= 1;
			i += 1;
			continue;
		}
		if (braceDepth === 0) {
			if (ch === ";") return null;
			if (text.startsWith("from", i) && !isIdent(text[i - 1]) && !isIdent(text[i + 4])) {
				const specAt = skipWsAndComments(text, i + 4);
				if (text[specAt] === '"' || text[specAt] === "'") {
					const q = skipQuoted(text, specAt);
					return { specifier: q.value, typeOnly, end: q.end };
				}
				return null;
			}
			// Non-reexport declaration (`export const ...`, `export function ...`, `export class ...`)
			if (keyword === "export" && (ch === "=" || ch === "(")) return null;
		}
		if (ch === '"' || ch === "'") {
			i = skipQuoted(text, i).end;
		} else if (ch === "`") {
			i = skipTemplate(text, i);
		} else {
			i += 1;
		}
	}
	return null;
}

/** Extract relative & bare runtime value import specifiers from a TypeScript source file (ignoring comments and `import type`/`export type`). */
export function valueImportSpecifiers(text) {
	const out = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") {
			i = skipLineComment(text, i + 2);
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i = skipBlockComment(text, i + 2);
			continue;
		}
		if (ch === '"' || ch === "'") {
			i = skipQuoted(text, i).end;
			continue;
		}
		if (ch === "`") {
			i = skipTemplate(text, i);
			continue;
		}
		if (
			(i === 0 || (!isIdent(text[i - 1]) && text[i - 1] !== "." && text[i - 1] !== "#")) &&
			(text.startsWith("import", i) || text.startsWith("export", i))
		) {
			const keyword =
				text.startsWith("import", i) && !isIdent(text[i + 6])
					? "import"
					: text.startsWith("export", i) && !isIdent(text[i + 6])
						? "export"
						: null;
			if (keyword) {
				const parsed = parseStaticImportOrExport(text, i, keyword);
				if (parsed) {
					if (!parsed.typeOnly && parsed.specifier !== undefined) out.push(parsed.specifier);
					i = parsed.end;
					continue;
				}
			}
		}
		i += 1;
	}
	for (const hit of text.matchAll(DYNAMIC_IMPORT_RE)) out.push(hit[1]);
	return out;
}

/**
 * Walk `entry` (`src/rack/rack.ts`) and return its complete relative `.ts` value-import closure
 * (sorted deterministically with `entry` last), plus any `.ts`-suffix or missing-file violations.
 */
export function discoverStripTypesModules(repoRoot = root, entry = RACK_STRIP_TYPES_ENTRY) {
	const seen = new Set([entry]);
	const queue = [entry];
	const suffixViolations = [];
	const missingFiles = [];

	for (let idx = 0; idx < queue.length; idx += 1) {
		const rel = queue[idx];
		const abs = resolve(repoRoot, rel);
		if (!existsSync(abs)) {
			missingFiles.push(rel);
			continue;
		}
		const source = readFileSync(abs, "utf8");
		for (const spec of valueImportSpecifiers(source)) {
			if (!spec.startsWith(".")) continue;
			if (!spec.endsWith(".ts")) {
				suffixViolations.push(`${rel}: ${spec}`);
				continue;
			}
			const target = join(dirname(rel), spec).replace(/\\/g, "/");
			if (!existsSync(resolve(repoRoot, target))) {
				missingFiles.push(`${rel} -> ${target}`);
				continue;
			}
			if (!seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}

	const deps = [...seen].filter((m) => m !== entry).sort();
	return { modules: [...deps, entry], suffixViolations, missingFiles };
}

export const STRIP_TYPES_MODULES = discoverStripTypesModules().modules;

const entry = process.argv[1];

// `import.meta.main` is Node's own verdict (symlink-aware); older runtimes fall back to canonical real paths, and
// the `existsSync` guard keeps a virtual/missing `argv[1]` from throwing ENOENT on import.
if (import.meta.main ?? (Boolean(entry) && existsSync(entry) && realpathSync(entry) === selfPath)) {
	const discovered = discoverStripTypesModules();
	if (discovered.suffixViolations.length > 0) {
		console.error(`strip-types: relative value imports missing .ts suffix:\n  ${discovered.suffixViolations.join("\n  ")}`);
		process.exit(1);
	}
	if (discovered.missingFiles.length > 0) {
		console.error(`strip-types: unresolved value imports:\n  ${discovered.missingFiles.join("\n  ")}`);
		process.exit(1);
	}
	for (const mod of discovered.modules) {
		await import(pathToFileURL(resolve(root, mod)).href);
	}
	process.exit(0);
}
