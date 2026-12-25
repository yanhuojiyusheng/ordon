import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { blankCommentsAndStrings, codeComments, stripComments } from "../../scripts/check-docs-lib.mjs";

describe("check-docs-eof-comment", () => {
	const root = fileURLToPath(new URL("../..", import.meta.url));

	const cleanEnv = (): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete env.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		env.PI_CHECK_DOCS_ONLY = "Prompts: src/prompts/*.md";
		return env;
	};

	const run = (env: NodeJS.ProcessEnv) => {
		try {
			execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
				cwd: root,
				encoding: "utf8",
				stdio: "pipe",
				env,
			});
			return { ok: true, output: "" };
		} catch (error) {
			const failed = error as Error & { stdout?: string; stderr?: string };
			return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
		}
	};

	describe("check:docs stringLiteralsOf EOF handling", () => {
		it("accepts a line comment at EOF with no trailing newline while keeping unclosed block comments fail-closed", () => {
			expect(run(cleanEnv()).ok, "check:docs must be green before the EOF probes").toBe(true);
			const sandbox = mkdtempSync(join(tmpdir(), "pi-eof-comment-"));
			try {
				// A legal source file ending in `//` with no final newline: the line frame is still open at EOF and must be
				// dropped rather than reported as an unterminated block comment.
				const lineCommentProbe = join(sandbox, "trailing-line-comment.ts");
				writeFileSync(lineCommentProbe, 'const ok = "fine";\n// trailing comment without newline');
				const lineComment = run({
					...cleanEnv(),
					PI_CHECK_DOCS_EXTRA_PROMPT_FILE: lineCommentProbe,
				});
				expect(
					lineComment.ok,
					`a trailing // line comment at EOF must not fail the prompt scanner: ${lineComment.output}`,
				).toBe(true);

				// A real unclosed block comment is still rejected and named as such.
				const blockCommentProbe = join(sandbox, "unclosed-block-comment.ts");
				writeFileSync(blockCommentProbe, 'const ok = "fine";\n/* never closes');
				const blockComment = run({
					...cleanEnv(),
					PI_CHECK_DOCS_EXTRA_PROMPT_FILE: blockCommentProbe,
				});
				expect(blockComment.ok, "an unclosed block comment must stay fail-closed").toBe(false);
				expect(blockComment.output).toContain("unterminated block comment");
				expect(blockComment.output).toContain(blockCommentProbe);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		});
	});
});

describe("check-docs-import-scan", () => {
	const root = fileURLToPath(new URL("../..", import.meta.url));

	const cleanEnv = (): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete env.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		delete env.PI_CHECK_DOCS_IMPORT_CASES;
		env.PI_CHECK_DOCS_ONLY = "strip-types: package.json";
		return env;
	};

	const run = (env: NodeJS.ProcessEnv) => {
		try {
			execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
				cwd: root,
				encoding: "utf8",
				stdio: "pipe",
				env,
			});
			return { ok: true, output: "" };
		} catch (error) {
			const failed = error as Error & { stdout?: string; stderr?: string };
			return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
		}
	};

	describe("check:docs strip-types import extraction stays statement-scoped", () => {
		it("extracts value imports after type-only exports/imports without swallowing statements or literals", () => {
			const cases = [
				{
					name: "export type statement does not swallow following value import",
					source: 'export type { A };\nimport { b } from "./b.js";\nexport { c } from "./c.js";\n',
					expected: ["./b.js", "./c.js"],
				},
				{
					name: "runtime-delivery style sorted type/value declarations",
					source: [
						"export type {",
						"\tDeliverOutcome,",
						"\tOtherType,",
						"} from \"./types.js\";",
						"export type { LocalType };",
						"import {",
						"\tfirstValue,",
						"\tsecondValue,",
						"} from \"./delivery/member-rpc.js\";",
						"import type { Erased } from \"./erased.js\";",
						"export { otherValue } from \"./other.js\";",
						"",
					].join("\n"),
					expected: ["./delivery/member-rpc.js", "./other.js"],
				},
				{
					name: "multiline import block stops at its semicolon before the next import",
					source: 'import {\n\tA,\n\tB,\n} from "./a.ts";\nimport { c } from "./b.ts";\n',
					expected: ["./a.ts", "./b.ts"],
				},
				{
					name: "import type and export type alone contribute no value edges",
					source: 'import type { A } from "./types.ts";\nexport type { B } from "./types2.ts";\n',
					expected: [],
				},
				{
					name: "semicolonless type export does not swallow a following import",
					source: 'export type {\n\tA,\n}\nimport { b } from "./b.js";\n',
					expected: ["./b.js"],
				},
				{
					name: "side-effect value import is kept",
					source: 'import "./side-effect.ts";\n',
					expected: ["./side-effect.ts"],
				},
				{
					name: "from inside braces is not treated as the specifier keyword",
					source: 'import { from } from "./from.js";\n',
					expected: ["./from.js"],
				},
				{
					name: "template literal body does not look like source statements",
					source: 'const tpl = `\nimport { fake } from "./fake.ts";\n`;\nimport { real } from "./real.ts";\n',
					expected: ["./real.ts"],
				},
				{
					name: "string literal and block comment do not look like source statements",
					source: 'const text = "\nimport { fake } from "./fake.ts";\n";\n/*\nimport { ghost } from "./ghost.ts";\n*/\nimport { real } from "./real.ts";\n',
					expected: ["./real.ts"],
				},
				{
					name: "dynamic import remains in the runtime graph",
					source: 'const load = () => import("./dynamic.js");\n',
					expected: ["./dynamic.js"],
				},
				{
					name: "CRLF statements remain separate",
					source: 'export type { A };\r\nimport { b } from "./b.js";\r\n',
					expected: ["./b.js"],
				},
				{
					name: "leading BOM before an import/export statement is recognized",
					source: '\uFEFFimport { a } from "./bom.js";\nexport { b } from "./bom-export.js";\n',
					expected: ["./bom.js", "./bom-export.js"],
				},
				{
					name: "leading spaces and tabs before top-level import/export are recognized",
					source: '  import { a } from "./indented-import.js";\n\texport { b } from "./indented-export.js";\n',
					expected: ["./indented-import.js", "./indented-export.js"],
				},
				{
					name: "all-inline type import specifiers are type-only",
					source: 'import { type A, type B as C, } from "./types-only.js";\nimport { value } from "./after-types.js";\n',
					expected: ["./after-types.js"],
				},
				{
					name: "all-inline type export specifiers are type-only",
					source: 'export { type A, type default as B } from "./types-export.js";\n',
					expected: [],
				},
				{
					name: "mixed inline type and value specifiers remain value imports",
					source: 'import { type A, B } from "./mixed-import.js";\nexport { type C, D } from "./mixed-export.js";\n',
					expected: ["./mixed-import.js", "./mixed-export.js"],
				},
				{
					name: "a binding named type is not treated as an inline type modifier",
					source: 'import { type } from "./named-type.js";\nimport { type as Type } from "./type-alias.js";\n',
					expected: ["./named-type.js", "./type-alias.js"],
				},
				{
					name: "default binding named type is a value import",
					source:
						'import type from "./type-default.js";\nimport type, { a } from "./type-default-named.js";\nimport type, * as ns from "./type-default-ns.js";\nimport { b } from "./after-default-type.js";\n',
					expected: [
						"./type-default.js",
						"./type-default-named.js",
						"./type-default-ns.js",
						"./after-default-type.js",
					],
				},
				{
					name: "type-only default, namespace and named imports remain erased",
					source:
						'import type { A } from "./type-named.js";\nimport type * as N from "./type-namespace.js";\nimport type X from "./type-default-typeonly.js";\nimport type X, { type A } from "./type-default-named-typeonly.js";\nimport type X, { A } from "./type-default-named-mixed.js";\nimport type X, * as N from "./type-default-ns.js";\nimport type from from "./type-from-from.js";\nexport type { A } from "./type-export.js";\nexport type * as N from "./type-export-ns.js";\nexport type * from "./type-export-star.js";\n',
					expected: [],
				},
				{
					name: "comments and statement boundaries around type-only and default-type bindings",
					source:
						'/* lead */ import type from "./comment-lead.js";\nimport type /* c */ from "./comment-inline.js";\nconst x = 1; import type, { a } from "./stmt-default.js";\nimport type /* c */ X from "./type-comment.js";\n',
					expected: ["./comment-lead.js", "./comment-inline.js", "./stmt-default.js"],
				},
				{
					name: "same-line leading block comment before a value import/export is scanned",
					source: '/* lead */ import { a } from "./a.js";\n/* lead2 */ export { b } from "./b.js";\n',
					expected: ["./a.js", "./b.js"],
				},
				{
					name: "same-line statement and semicolon before a value import/export are scanned",
					source: 'const x = 1; import { a } from "./after-stmt.js";\n; import { b } from "./after-semi.js";\nconst y = 2;export { c } from "./after-stmt-export.js";\n',
					expected: ["./after-stmt.js", "./after-semi.js", "./after-stmt-export.js"],
				},
				{
					name: "same-line valid .ts value imports stay in the closure",
					source:
						'/* lead */ import { a } from "./a.ts";\nconst x = 1; import { b } from "./b.ts";\nexport { c } from "./c.ts";\nimport type { Erased } from "./erased.ts";\n',
					expected: ["./a.ts", "./b.ts", "./c.ts"],
				},
				{
					name: "identifier suffixes and member accesses do not look like declarations",
					source: 'const myimport = 1; const reexported = 2; const v = obj.import; const w = obj.export;\n',
					expected: [],
				},
				{
					name: "same-line block comments and strings containing import/export text are skipped",
					source: "const x = 1; /* import { fake } from \"./fake-comment.js\"; */ const y = \"import { fake2 } from './fake-string.js'\";\nimport { real } from \"./real-after-comment.ts\";\n",
					expected: ["./real-after-comment.ts"],
				},
			] as const;
			const sandbox = mkdtempSync(join(tmpdir(), "pi-import-scan-"));
			try {
				const casesFile = join(sandbox, "cases.json");
				writeFileSync(casesFile, JSON.stringify(cases));
				const result = run({ ...cleanEnv(), PI_CHECK_DOCS_IMPORT_CASES: casesFile });
				expect(result.ok, `import scan probes failed: ${result.output}`).toBe(true);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		});
	});
});

describe("check-docs-prompt-division", () => {
	/**
	 * Regression test (Tessa finding 1): the prompt-literal and comment scanners must treat a `/` after a postfix
	 * TypeScript non-null assertion (`value! / 2`) or after a keyword-named property (`obj.return / 2`) as division, not as
	 * a regex opener. Misreading it opened a regex frame that swallowed the rest of the line, so a Chinese string literal
	 * or trailing comment passed the English-only gates fail-open.
	 */

	const root = fileURLToPath(new URL("../..", import.meta.url));
	const chinese = String.fromCharCode(0x4e2d, 0x6587);

	function cleanEnv(): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete env.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		env.PI_CHECK_DOCS_ONLY = "Prompts: src/prompts/*.md";
		return env;
	}

	function runCheckDocs(env: NodeJS.ProcessEnv): { ok: boolean; output: string } {
		try {
			execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
				cwd: root,
				encoding: "utf8",
				stdio: "pipe",
				env,
			});
			return { ok: true, output: "" };
		} catch (error) {
			const failed = error as Error & { stdout?: string; stderr?: string };
			return {
				ok: false,
				output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
			};
		}
	}

	describe("check-docs prompt scanner: postfix ! and keyword-named properties are division", () => {
		it("the prompt gate is green before the probes", () => {
			expect(runCheckDocs(cleanEnv()).ok, "check:docs must be green before the division probes").toBe(true);
		});

		it("detects Chinese literals after postfix non-null assertion and keyword-named property divisions", () => {
			const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-division-"));
			try {
				// Each probe keeps its original snippet, but all eight now sit at distinct positions in one probe file so the
				// full-repo `check:docs` scan runs once instead of eight times (eight scans pushed this test past its 60s
				// timeout whenever `pnpm check` ran the suite in parallel).
				const probes: Array<[string, string[]]> = [
					[
						"non-null-division.ts",
						[`export const ratio = (value! / 2) + "${chinese}";`, "declare const value: number | undefined;"],
					],
					[
						"keyword-property.ts",
						[`export const r = obj.return / 2 + "${chinese}";`, "declare const obj: { return: number };"],
					],
					[
						"optional-keyword-property.ts",
						[`export const r = obj?.return / 2 + "${chinese}";`, "declare const obj: { return: number } | undefined;"],
					],
					[
						"keyword-property-postfix-bang.ts",
						[`export const r = obj.return! / 2 + "${chinese}";`, "declare const obj: { return: number | undefined };"],
					],
					[
						"spaced-keyword-property.ts",
						[`export const r = obj . return / 2 + "${chinese}";`, "declare const obj: { return: number };"],
					],
					[
						"spaced-keyword-property-postfix-bang.ts",
						[`export const r = obj . return! / 2 + "${chinese}";`, "declare const obj: { return: number | undefined };"],
					],
					[
						"control-named-property-call.ts",
						[`export const r = obj.if(x) / 2 + "${chinese}";`, "declare const obj: { if: (v: number) => number }; declare const x: number;"],
					],
					[
						"spaced-control-named-property-call.ts",
						[`export const r = obj . if (x) / 2 + "${chinese}";`, "declare const obj: { if: (v: number) => number }; declare const x: number;"],
					],
				];
				const mergedLines: string[] = [];
				const expected: Array<{ name: string; line: number }> = [];
				for (const [name, lines] of probes) {
					mergedLines.push(`// probe: ${name}`);
					const literalLine = mergedLines.length + lines.findIndex((line) => line.includes(chinese)) + 1;
					mergedLines.push(...lines);
					expected.push({ name, line: literalLine });
				}
				const probe = join(sandbox, "all-division-probes.ts");
				writeFileSync(probe, `${mergedLines.join("\n")}\n`);
				const failed = runCheckDocs({ ...cleanEnv(), PI_CHECK_DOCS_EXTRA_PROMPT_FILE: probe });
				expect(failed.ok, "the prompt gate must reject the hidden literals in the merged probe file").toBe(false);
				expect(failed.output, "the failure must name the Chinese literal gate").toContain(
					"Chinese inside prompt literals",
				);
				expect(failed.output, "division must not desynchronise the scanner in any probe").not.toContain("never closes");
				for (const { name, line } of expected) {
					expect(failed.output, `the failure must point at ${name} (${probe}:${line})`).toContain(
						`${probe}:${line} “${chinese[0]}”`,
					);
				}
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		});

		it("keeps genuine regex literals working after a prefix logical not", () => {
			const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-prefix-bang-"));
			try {
				const probe = join(sandbox, "prefix-bang-regex.ts");
				writeFileSync(
					probe,
					[
						'export const re = !/"/.test("x");',
						`export const msg = "${chinese}";`,
					].join("\n") + "\n",
				);
				const failed = runCheckDocs({ ...cleanEnv(), PI_CHECK_DOCS_EXTRA_PROMPT_FILE: probe });
				expect(failed.ok, "the prompt gate must reject the Chinese literal after a genuine regex").toBe(false);
				expect(failed.output).toContain("Chinese inside prompt literals");
				expect(failed.output, "a prefix `!` still starts a regex, so the quote inside it must not open a string").not.toContain(
					"never closes",
				);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		});

		it("codeComments and blankCommentsAndStrings no longer swallow the rest of the line after those divisions", () => {
			const commentAfterBang = codeComments(`const ratio = (value! / 2); // ${chinese}\n`);
			expect(commentAfterBang.map((comment: { text: string }) => comment.text).join("")).toContain(chinese);
			const commentAfterProperty = codeComments(`const r = obj.return / 2; // ${chinese}\n`);
			expect(commentAfterProperty.map((comment: { text: string }) => comment.text).join("")).toContain(chinese);
			const commentAfterPropertyBang = codeComments(`const r = obj.return! / 2; // ${chinese}\n`);
			expect(commentAfterPropertyBang.map((comment: { text: string }) => comment.text).join("")).toContain(chinese);
			const commentAfterSpacedProperty = codeComments(`const r = obj . return / 2; // ${chinese}\n`);
			expect(commentAfterSpacedProperty.map((comment: { text: string }) => comment.text).join("")).toContain(chinese);
			const commentAfterSpacedPropertyBang = codeComments(`const r = obj . return! / 2; // ${chinese}\n`);
			expect(commentAfterSpacedPropertyBang.map((comment: { text: string }) => comment.text).join("")).toContain(chinese);

			const blanked = blankCommentsAndStrings(`const ratio = (value! / 2) + "${chinese}";\n`);
			expect(blanked, "the string body must still be blanked after a postfix `!` division").not.toContain(chinese);
			const blankedProperty = blankCommentsAndStrings(`const r = obj.return / 2 + "${chinese}";\n`);
			expect(blankedProperty, "the string body must still be blanked after a keyword-property division").not.toContain(chinese);
			const blankedPropertyBang = blankCommentsAndStrings(`const r = obj.return! / 2 + "${chinese}";\n`);
			expect(blankedPropertyBang, "the string body must still be blanked after a keyword-property postfix-`!` division").not.toContain(chinese);
			const blankedSpacedProperty = blankCommentsAndStrings(`const r = obj . return / 2 + "${chinese}";\n`);
			expect(blankedSpacedProperty, "the string body must still be blanked after a spaced keyword-property division").not.toContain(chinese);
			const blankedControlCall = blankCommentsAndStrings(`const r = obj.if(x) / 2 + "${chinese}";\n`);
			expect(blankedControlCall, "a control-named property call must not read as a control header").not.toContain(chinese);
			const blankedSpacedControlCall = blankCommentsAndStrings(`const r = obj . if (x) / 2 + "${chinese}";\n`);
			expect(blankedSpacedControlCall, "a spaced control-named property call must not read as a control header").not.toContain(chinese);
		});
	});
});

describe("check-docs-prompt-regex", () => {
	const root = fileURLToPath(new URL("../..", import.meta.url));

	const cleanEnv = (only?: string): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		if (only) env.PI_CHECK_DOCS_ONLY = only;
		else delete env.PI_CHECK_DOCS_ONLY;
		return env;
	};
	const PROMPT_GATE = "Prompts: src/prompts/*.md";

	const run = (env: NodeJS.ProcessEnv) => {
		try {
			const stdout = execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
				cwd: root,
				encoding: "utf8",
				stdio: "pipe",
				env,
			});
			return { ok: true, output: stdout };
		} catch (error) {
			const failed = error as Error & { stdout?: string; stderr?: string };
			return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
		}
	};

	describe("check:docs prompt English gate is fail-closed after comments before a regex", () => {
		const chinese = String.fromCharCode(0x4e2d, 0x6587);

		it("reports a Chinese prompt literal that follows a block-comment-separated regex literal", () => {
			const probe = [
				"// probe",
				'const re = /* strip quotes */ /["\']/;',
				`export const msg = "${chinese} prompt text";`,
				'// "',
				"",
			].join("\n");
			const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-regex-"));
			try {
				const file = join(sandbox, "probe-block.ts");
				writeFileSync(file, probe);
				const result = run({ ...cleanEnv(PROMPT_GATE), PI_CHECK_DOCS_EXTRA_PROMPT_FILE: file });
				expect(result.ok, "the gate must fail on the Chinese prompt literal").toBe(false);
				expect(result.output).toContain("Chinese inside prompt literals");
				expect(result.output).toContain(`${file}:3`);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		});

		it("reports a Chinese prompt literal when a line comment sits between `=` and the regex literal", () => {
			const probe = [
				"const re =",
				"  // strip quotes",
				'  /["\']/;',
				`export const msg = "${chinese} prompt text";`,
				'// "',
				"",
			].join("\n");
			const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-regex-"));
			try {
				const file = join(sandbox, "probe-line.ts");
				writeFileSync(file, probe);
				const result = run({ ...cleanEnv(PROMPT_GATE), PI_CHECK_DOCS_EXTRA_PROMPT_FILE: file });
				expect(result.ok, "the gate must fail on the Chinese prompt literal").toBe(false);
				expect(result.output).toContain("Chinese inside prompt literals");
				expect(result.output).toContain(`${file}:4`);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		});

		it("still passes a comment-only Chinese probe and keeps the normal gate green", () => {
			const probe = [
				`// Chinese comments are not model-facing prompt text: ${chinese} comments`,
				'const re = /* c */ /["\']/;',
				'export const msg = "english prompt text";',
				'// "',
				"",
			].join("\n");
			const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-regex-"));
			try {
				const file = join(sandbox, "probe-ok.ts");
				writeFileSync(file, probe);
				const result = run({ ...cleanEnv(PROMPT_GATE), PI_CHECK_DOCS_EXTRA_PROMPT_FILE: file });
				expect(result.ok, `unexpected failure: ${result.output}`).toBe(true);
				expect(result.output).toMatch(/check:docs: (\d+) of \1 checks passed/);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
			const clean = run(cleanEnv());
			expect(clean.ok, `check:docs must stay green: ${clean.output}`).toBe(true);
			expect(clean.output).toMatch(/check:docs: (\d+) of \1 checks passed/);
		});
	});
});

describe("check-docs-strip-comments", () => {
	describe("stripComments literal handling", () => {
		it("keeps // and /* inside single/double-quoted strings instead of treating them as comments", () => {
			const fixture = [
				'const url = "https://example.invalid/a /* still string */";',
				"const pair = 'x // y /* z */';",
				'const real = 1; // trailing comment',
				"/* block comment */",
			].join("\n");
			expect(stripComments(fixture)).toBe(
				[
					'const url = "https://example.invalid/a /* still string */";',
					"const pair = 'x // y /* z */';",
					"const real = 1;                    ",
					"                   ",
				].join("\n"),
			);
		});

		it("keeps // and /* inside template bodies while still stripping comments inside ${...} interpolations", () => {
			const fixture = [
				"const tpl = `a // not a comment",
				"/* also text */ ${value /* real comment */}",
				"tail /* text */`;",
				"// real line comment",
			].join("\n");
			expect(stripComments(fixture)).toBe(
				[
					"const tpl = `a // not a comment",
					"/* also text */ ${value                   }",
					"tail /* text */`;",
					"                    ",
				].join("\n"),
			);
		});

		it("handles escaped quotes and nested templates without mis-reading comment openers", () => {
			const fixture = [
				'const a = "escaped \\" // still string";',
				"const b = `outer ${`inner // text` /* c */} end`;",
			].join("\n");
			expect(stripComments(fixture)).toBe(
				[
					'const a = "escaped \\" // still string";',
					"const b = `outer ${`inner // text`        } end`;",
				].join("\n"),
			);
		});

		it("preserves literals and template interpolations byte-for-byte when there are no comments", () => {
			const fixture = [
				'const url = "https://example.invalid/a b";',
				"const pair = 'x // y';",
				"const tpl = `head ${value} tail ${`inner ${other}`}`;",
				"const escaped = `back\\`tick ${pair} /* text */`;",
			].join("\n");
			expect(stripComments(fixture)).toBe(fixture);
		});

		it("preserves the existing maskStrings mode: bodies blanked, interpolation code scanned, delimiters kept", () => {
			const fixture = 'const a = "https://x /* y */"; const b = `head ${code /* c */} tail`;\n// gone';
			expect(blankCommentsAndStrings(fixture)).toBe(
				'const a = "                 "; const b = `       code              `;\n       ',
			);
		});
	});
});
