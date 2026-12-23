import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
