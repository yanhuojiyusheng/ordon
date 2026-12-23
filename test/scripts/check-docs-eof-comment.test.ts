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
