import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
