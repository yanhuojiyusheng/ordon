/**
 * `/steward profile --module=` with an empty value must fail closed with the usage hint (same as the bare
 * `--module` form) instead of silently dropping the filter and listing the whole team.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

function profileDeps(dir: string, language: "en" | "zh" = "en") {
	const notes: Array<{ text: string; level?: string }> = [];
	const queries: Array<{ member?: string; module?: string }> = [];
	const deps = {
		runtime: {
			members: () => [],
			config: { bossDelivery: "auto", language },
			paths: stewardPaths(dir),
			getMemberProfilesText: (query: { member?: string; module?: string }) => {
				queries.push({ ...query });
				return "PROFILES";
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			hasUI: true,
			ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true },
		},
		resetAll() {},
		reviewPendingHire: async () => {},
	} as unknown as CommandDeps;
	return { deps, notes, queries };
}

it("profile --module= (empty) warns with usage and never lists everyone", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-profile-args-"));
	try {
		const en = profileDeps(dir, "en");
		await runStewardCommand("profile --module=", en.deps);
		expect(en.notes.length, `en: must emit exactly one usage warning, actual: ${JSON.stringify(en.notes)}`).toBe(1);
		expect(en.notes[0]?.level, "en: level").toBe("warning");
		expect(en.notes[0]?.text, "en: usage hint").toContain("Usage: /steward profile --module <module>");
		expect(en.queries.length, "en: no unfiltered profile query may run").toBe(0);

		// zh follows the same fail-closed path with its own localized copy.
		const zh = profileDeps(dir, "zh");
		await runStewardCommand("profile --module=", zh.deps);
		expect(zh.notes.length, `zh: must emit exactly one usage warning, actual: ${JSON.stringify(zh.notes)}`).toBe(1);
		expect(zh.notes[0]?.level, "zh: level").toBe("warning");
		expect(zh.notes[0]?.text, "zh: usage hint").toContain("/steward profile --module");
		expect(zh.notes[0]?.text === en.notes[0]?.text, "zh copy must be localized, not the en string").toBe(false);
		expect(zh.queries.length, "zh: no unfiltered profile query may run").toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("profile --module=<mod> still filters by that module", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-profile-args-"));
	try {
		const { deps, notes, queries } = profileDeps(dir);
		await runStewardCommand("profile --module=workflow", deps);
		expect(queries.length, "the filtered query runs once").toBe(1);
		expect(queries[0]?.module, "module filter is forwarded").toBe("workflow");
		expect(notes.at(-1)?.text, "the profile body is printed").toBe("PROFILES");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
