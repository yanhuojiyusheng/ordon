import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { isReadOnlyCommand } from "../../src/workflow/readonly.js";

const tempDirs: string[] = [];

function tempProject(tsconfig: unknown): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-readonly-tsc-"));
	tempDirs.push(dir);
	writeFileSync(join(dir, "tsconfig.json"), typeof tsconfig === "string" ? tsconfig : JSON.stringify(tsconfig));
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("rejects tsc --noEmit when the target tsconfig enables incremental or composite", () => {
	const incremental = tempProject({ compilerOptions: { incremental: true } });
	expect(isReadOnlyCommand("tsc --noEmit -p .", incremental)).toBe(false);
	expect(isReadOnlyCommand("tsc --noEmit --project=.", incremental)).toBe(false);
	expect(isReadOnlyCommand("tsc --noEmit --incremental false -p .", incremental)).toBe(true);
	expect(isReadOnlyCommand("tsc --noEmit --incremental=false -p .", incremental)).toBe(true);

	const composite = tempProject({ compilerOptions: { composite: true } });
	expect(isReadOnlyCommand("tsc --noEmit -p .", composite)).toBe(false);
	expect(isReadOnlyCommand("tsc --noEmit --incremental false -p .", composite)).toBe(false);

	const plain = tempProject({ compilerOptions: { noEmit: true } });
	expect(isReadOnlyCommand("tsc --noEmit -p .", plain)).toBe(true);
	expect(isReadOnlyCommand("tsc --noEmit --incremental false -p .", plain)).toBe(true);
});

it("follows tsconfig extends chains and rejects unreadable or malformed project configs", () => {
	const dir = tempProject({ compilerOptions: {} });
	writeFileSync(join(dir, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { incremental: true } }));
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: {} }));
	expect(isReadOnlyCommand("tsc --noEmit -p .", dir)).toBe(false);

	writeFileSync(
		join(dir, "tsconfig.json"),
		JSON.stringify({ extends: "./tsconfig.base", compilerOptions: { incremental: false } }),
	);
	expect(isReadOnlyCommand("tsc --noEmit -p .", dir)).toBe(true);

	expect(isReadOnlyCommand("tsc --noEmit -p missing.json", dir)).toBe(false);
	const malformed = tempProject("{ invalid json");
	expect(isReadOnlyCommand("tsc --noEmit -p .", malformed)).toBe(false);
});

it("keeps repository tsc --noEmit commands allowed", () => {
	expect(isReadOnlyCommand("tsc --noEmit")).toBe(true);
	expect(isReadOnlyCommand("tsc -p tsconfig.test.json --noEmit")).toBe(true);
});

it("rejects yq split and in-place write options while allowing read-only yq forms", () => {
	for (const command of [
		"yq -s .x f.yaml",
		"yq --split-exp .x f.yaml",
		"yq --split .x f.yaml",
		"yq --split-exp=. f.yaml",
		"yq -rs .x f.yaml",
		"yq -s.x f.yaml",
		"yq -i .x f.yaml",
		"yq --inplace .x f.yaml",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"yq '.x' f.yaml",
		"yq -r '.x' f.yaml",
		"yq e '.x' f.yaml",
		"yq -r -e '.x' f.yaml",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("rejects GNU long-option prefix spellings that write output files", () => {
	for (const command of [
		"tree --o=/x",
		"tree --ou=/x",
		"tree --outp=/x",
		"tree --outpu=/x",
		"tree --output=/x",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	expect(isReadOnlyCommand("tree")).toBe(true);
	expect(isReadOnlyCommand("tree -L 2")).toBe(true);
});

it("rejects date positional clock-setting arguments while allowing read-only date forms", () => {
	for (const command of [
		"date 010100002000",
		"date -u 010100002000",
		"date +%s 010100002000",
		"date -d 2024-01-01 010100002000",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"date",
		"date -u",
		"date +%Y-%m-%d",
		"date -d \"2024-01-01\" +%s",
		"date -u +%s",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("rejects less/more long-option prefixes that log output", () => {
	for (const command of [
		"less --log-f=/tmp/x f",
		"less --log-fi=/tmp/x f",
		"less --log-fil=/tmp/x f",
		"less --LOG-F=/tmp/x f",
		"more --log-f=/tmp/x f",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	expect(isReadOnlyCommand("less README.md")).toBe(true);
	expect(isReadOnlyCommand("more README.md")).toBe(true);
});

it("rejects less/more +! shell escapes while allowing safe startup commands", () => {
	for (const command of [
		"less '+!touch /tmp/steward-pwn_less' src/a.ts",
		"more '+!touch /tmp/steward-pwn' src/a.ts",
		`script -qec "less '+!touch /tmp/steward-pwn_less' src/a.ts" /dev/null`,
		"less +!touch /tmp/steward-pwn src/a.ts",
		"less '+|touch /tmp/steward-pwn' src/a.ts",
		"less '+s /tmp/steward-pwn' src/a.ts",
		"more '+/needle' src/a.ts",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of ["less README.md", "less +100 README.md", "less +G README.md", "more README.md"]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("rejects printf -v variable assignments while allowing plain printf", () => {
	for (const command of [
		"printf -v 'a[$(touch /tmp/steward-pwn)]' x",
		"printf -v 'a[$(git push origin main)]' x",
		"printf -va'[$(git push)]' x",
		'printf -v "a[`git push`]" x',
		"printf -v GIT_CONFIG_COUNT 1",
		"printf -vout '%s' hi",
		"printf -x -v 'a[$(echo hi)]' x",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"printf '%s\\n' hello",
		"printf '%s\\n' 'a[$(echo hi)]'",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("blocks bash array-subscript arithmetic builtins that can execute single-quoted substitutions", () => {
	for (const command of [
		"[[ -f src/a.ts ]]",
		"read -r line",
		"export FOO=bar",
		"export LD_PRELOAD=/evil.so",
		"local x=1",
		"unset FOO",
		"let i=i+1",
	]) {
		expect(isReadOnlyCommand(command), `mutating/shell builtins must stay outside READ_ONLY_COMMANDS: ${command}`).toBe(false);
	}
	for (const command of [
		"let 'a[$(id>/tmp/steward-pwn)]'",
		"[[ -v 'a[$(id>/tmp/steward-pwn)]' ]]",
		"read 'a[$(id>/tmp/steward-pwn)]' </dev/null",
		"unset -v 'a[$(id>/tmp/steward-pwn)]'",
		"declare 'a[$(id>/tmp/steward-pwn)]'",
		"typeset 'a[$(id>/tmp/steward-pwn)]'",
		"local 'a[$(id>/tmp/steward-pwn)]'",
		"readonly 'a[$(id>/tmp/steward-pwn)]'",
		"export 'a[$(id>/tmp/steward-pwn)]'",
		"let 'a[$(git${IFS}push${IFS}origin${IFS}HEAD:main)]'",
		"let 'a[$(git${IFS}stash)]'",
		"let 'a[$(pnpm${IFS}install)]'",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
});
