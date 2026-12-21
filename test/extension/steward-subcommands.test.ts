/**
 * Fail-closed checks for the `/steward` subcommand registry extraction helper: the helper must reject a
 * missing/renamed declaration, a registry that shrank below `MIN_SUBCOMMANDS`, and duplicate entries instead
 * of letting downstream gates pass vacuously.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { MIN_SUBCOMMANDS, readStewardSubcommands } from "../helpers/steward-subcommands.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

function fixtureWithSource(source: string): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-subcommands-"));
	mkdirSync(join(dir, "extension"), { recursive: true });
	writeFileSync(join(dir, "extension", "steward.ts"), source);
	return dir;
}

function subcommandsOf(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `"cmd${index}"`);
}

it("MIN_SUBCOMMANDS pins the current registry size and the real source satisfies it", () => {
	expect(MIN_SUBCOMMANDS, "MIN_SUBCOMMANDS must match the registered subcommand count").toBe(28);
	const entries = readStewardSubcommands(join(root, "src"));
	expect(entries.length).toBeGreaterThanOrEqual(MIN_SUBCOMMANDS);
	expect(new Set(entries).size, "the real registry must not contain duplicate entries").toBe(entries.length);
});

it("a shrunken registry fails closed instead of letting the gates pass vacuously", () => {
	const shrunken = fixtureWithSource(`const SUBCOMMANDS = new Set([${subcommandsOf(MIN_SUBCOMMANDS - 1).join(", ")}]);`);
	try {
		expect(() => readStewardSubcommands(shrunken), "one entry below MIN_SUBCOMMANDS must throw").toThrow(
			/registry must not silently shrink/,
		);
	} finally {
		rmSync(shrunken, { recursive: true, force: true });
	}
});

it("a missing declaration or a duplicated entry fails closed", () => {
	const missing = fixtureWithSource("const SOMETHING_ELSE = new Set([\"start\"]);");
	const duplicated = fixtureWithSource(
		`const SUBCOMMANDS = new Set([${[...subcommandsOf(MIN_SUBCOMMANDS - 1), "\"cmd0\""].join(", ")}]);`,
	);
	try {
		expect(() => readStewardSubcommands(missing), "a renamed/missing declaration must throw").toThrow(
			/cannot extract/,
		);
		expect(() => readStewardSubcommands(duplicated), "a duplicated entry must throw").toThrow(/duplicate entry/);
	} finally {
		rmSync(missing, { recursive: true, force: true });
		rmSync(duplicated, { recursive: true, force: true });
	}
});
