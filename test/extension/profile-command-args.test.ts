/**
 * `/steward profile --module=` with an empty value must fail closed with the usage hint (same as the bare
 * `--module` form) instead of silently dropping the filter and listing the whole team.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function resetDeps(
	rows: Array<{ name: string; codename: string }>,
	dir: string,
	language: "en" | "zh" = "en",
	onReset: (target: string) => void = () => {},
) {
	const notes: Array<{ text: string; level?: string }> = [];
	const calls: string[] = [];
	const deps = {
		runtime: {
			lines: () => rows,
			config: { bossDelivery: "auto", language },
			paths: stewardPaths(dir),
			resetMemberProfiles: (target: string) => {
				calls.push(target);
				onReset(target);
				return { ok: true, target, clearedCount: 1, message: `Cleared profile for ${target} (task-history.jsonl preserved).` };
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
	return { deps, notes, calls };
}

it("profile reset resolves quoted and multi-space identifiers, and keeps quoted \"all\" off the wipe-all keyword", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-profile-reset-"));
	try {
		const rows = [
			{ name: "w1", codename: "Ada Lovelace" },
			{ name: "w3", codename: "Grace  Hopper" },
			{ name: "w4", codename: "all" },
		];
		const { deps, notes, calls } = resetDeps(rows, dir);

		await runStewardCommand('profile reset "Ada Lovelace"', deps);
		await runStewardCommand("profile reset Ada Lovelace", deps);
		await runStewardCommand('profile reset "Grace Hopper"', deps);
		await runStewardCommand('profile reset "w1"', deps);
		await runStewardCommand('profile reset "all"', deps);
		expect(
			calls.join("|"),
			`quoted/codename targets must resolve to internal ids and quoted "all" must target the codename-all member: ${calls.join("|")}`,
		).toBe("w1|w1|w3|w1|w4");
		expect(notes.at(-1)?.level, `quoted all codename reset should succeed: ${JSON.stringify(notes.at(-1))}`).toBe("info");

		await runStewardCommand("profile reset all", deps);
		expect(calls.at(-1), "an unquoted all must keep the wipe-all keyword semantics").toBe("all");

		const beforeUnclosed = calls.length;
		notes.length = 0;
		await runStewardCommand('profile reset "Ada Lovelace', deps);
		expect(calls.length, "an unclosed quote must not reset anyone").toBe(beforeUnclosed);
		expect(notes.at(-1)?.level, `an unclosed quote must warn: ${JSON.stringify(notes.at(-1))}`).toBe("warning");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it('profile reset "all" with no such member refuses instead of clearing everyone', async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-profile-reset-all-"));
	try {
		const rows = [{ name: "w1", codename: "Ada Lovelace" }];
		const { deps, notes, calls } = resetDeps(rows, dir);
		await runStewardCommand('profile reset "all"', deps);
		expect(calls.length, "quoted all without a matching member must never reach resetMemberProfiles").toBe(0);
		expect(
			notes.at(-1)?.level === "warning" && (notes.at(-1)?.text ?? "").includes("all"),
			`quoted all without a member must warn and name all: ${JSON.stringify(notes)}`,
		).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("profile reset quoted \"all\" clears only a member literally named all, never every profile", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-profile-reset-literal-all-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		const record = (name: string) => ({
			name,
			generation: 1,
			doneCount: 1,
			firstPassCount: 0,
			reworkCount: 0,
			modules: {},
			recentTasks: [],
			updatedAt: 1,
		});
		writeFileSync(
			paths.memberProfiles,
			JSON.stringify({ version: 1, profiles: { "all#1": record("all"), "w1#1": record("w1") } }),
			"utf8",
		);
		const rows = [
			{ name: "all", codename: "Alpha" },
			{ name: "w1", codename: "Ada Lovelace" },
		];
		const { deps, notes, calls } = resetDeps(rows, dir, "en", (target) => {
			throw new Error(`runtime.resetMemberProfiles(${target}) must not be called for a literal member named all`);
		});
		await runStewardCommand('profile reset "all"', deps);
		expect(calls.length, "literal member all must bypass the runtime wipe-all branch").toBe(0);
		expect(notes.at(-1)?.level, `literal member all reset must succeed: ${JSON.stringify(notes.at(-1))}`).toBe("info");
		const store = JSON.parse(readFileSync(paths.memberProfiles, "utf8")) as { profiles: Record<string, unknown> };
		expect(
			Object.keys(store.profiles),
			`quoted "all" must clear only the member named all and keep w1: ${JSON.stringify(store.profiles)}`,
		).toEqual(["w1#1"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
