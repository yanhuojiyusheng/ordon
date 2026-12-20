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
