/**
 * Regression test (Tessa finding 1): the prompt-literal and comment scanners must treat a `/` after a postfix
 * TypeScript non-null assertion (`value! / 2`) or after a keyword-named property (`obj.return / 2`) as division, not as
 * a regex opener. Misreading it opened a regex frame that swallowed the rest of the line, so a Chinese string literal
 * or trailing comment passed the English-only gates fail-open.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { blankCommentsAndStrings, codeComments } from "../../scripts/check-docs-lib.mjs";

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
