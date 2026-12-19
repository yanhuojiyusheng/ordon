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
