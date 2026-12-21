import { expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStewardCommand } from "../../src/index.js";
import { parseHireArgs } from "../../src/extension/commands.js";
import { createTeamDir, stewardPaths } from "../../src/project/paths.js";
import { ensureDirs } from "../../src/team/team.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

it("/steward team create|use|delete|clear reject extra arguments instead of silently acting on another team", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-team-extra-args-"));
	try {
		const defPaths = stewardPaths(dir, "default");
		ensureDirs(defPaths);
		writeFileSync(defPaths.team, JSON.stringify({ members: {} }), "utf8");
		const alphaPaths = createTeamDir(dir, "alpha");
		ensureDirs(alphaPaths);
		writeFileSync(alphaPaths.team, JSON.stringify({ members: {} }), "utf8");
		const notes: Array<{ text: string; level?: string }> = [];
		const switched: string[] = [];
		let confirms = 0;
		let resets = 0;
		const deps = {
			runtime: {
				// Fixture pins en explicitly: the en rejection copy is asserted verbatim, the zh half below checks the token and flag hint.
				config: { bossDelivery: "auto", language: "en" },
				paths: defPaths,
				stopAndWait: async () => {},
				worktreeList: () => [],
				discardAllWorktrees: () => ({ ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }),
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async () => {
						confirms += 1;
						return true;
					},
				},
			},
			resetAll: () => {
				resets += 1;
			},
			reviewPendingHire: async () => {},
			currentTeam: () => "default",
			switchTeam: async (name: string) => {
				switched.push(name);
				return { ok: true, message: `switched ${name}` };
			},
		} as unknown as CommandDeps;

		// create: `gamma beta` must create neither team nor switch; `--stay` (a legal flag) still creates only.
		await runStewardCommand("team create gamma beta", deps);
		expect(!existsSync(stewardPaths(dir, "gamma").root) && switched.length === 0, `team create gamma beta must not create gamma: ${notes.at(-1)?.text}`).toBeTruthy();
		expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes('"beta"') && notes.at(-1)?.text.includes("Usage:"), `team create must reject the surplus word with usage: ${notes.at(-1)?.text}`).toBeTruthy();
		await runStewardCommand("team create beta --stay", deps);
		expect(existsSync(stewardPaths(dir, "beta").root) && switched.length === 0, `team create beta --stay must still create without switching: ${notes.at(-1)?.text}`).toBeTruthy();

		// use: a second word must not switch to the first one; the single-name form still switches.
		await runStewardCommand("team use alpha extra", deps);
		expect(switched.length === 0, `team use alpha extra must not switch: ${JSON.stringify(switched)}`).toBeTruthy();
		expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes('"extra"'), `team use must reject the surplus word: ${notes.at(-1)?.text}`).toBeTruthy();
		await runStewardCommand("team use alpha", deps);
		expect(switched.join(",") === "alpha", `team use alpha must still switch: ${JSON.stringify(switched)}`).toBeTruthy();

		// delete: surplus words or unknown options must never reach the confirm/delete path; --force stays legal.
		await runStewardCommand("team delete alpha extra", deps);
		await runStewardCommand("team delete --stay alpha", deps);
		expect(confirms === 0 && existsSync(alphaPaths.team), `team delete with extra arguments must neither confirm nor delete: confirms=${confirms}`).toBeTruthy();
		expect(notes.at(-1)?.text.includes('"--stay"') && notes.at(-1)?.text.includes("--force"), `unknown delete options must name the token and the accepted flags: ${notes.at(-1)?.text}`).toBeTruthy();

		// clear: extra words and unknown options must not wipe the named or the current default team.
		await runStewardCommand("team clear alpha extra", deps);
		expect(existsSync(alphaPaths.team) && existsSync(defPaths.team) && resets === 0, `team clear alpha extra must wipe nothing: ${notes.at(-1)?.text}`).toBeTruthy();
		await runStewardCommand("team clear --bogus", deps);
		expect(existsSync(defPaths.team) && resets === 0, `team clear --bogus must not wipe the current team: ${notes.at(-1)?.text}`).toBeTruthy();
		expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes('"--bogus"'), `team clear must reject unknown options: ${notes.at(-1)?.text}`).toBeTruthy();

		// zh copy keeps the rejected token and the accepted-flag hint.
		(deps.runtime.config as { language?: string }).language = "zh";
		await runStewardCommand("team delete alpha extra", deps);
		expect(notes.at(-1)?.text.includes("「extra」") && notes.at(-1)?.text.includes("--force"), `zh rejection must name the token and accepted flags: ${notes.at(-1)?.text}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/steward hire rejects extra colons and empty member names instead of silently truncating", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-hire-colon-"));
	try {
		const paths = stewardPaths(dir, "default");
		ensureDirs(paths);
		writeFileSync(paths.team, JSON.stringify({ members: {} }), "utf8");
		const notes: Array<{ text: string; level?: string }> = [];
		const hired: unknown[][] = [];
		const deps = {
			runtime: {
				config: { bossDelivery: "auto", language: "en" },
				paths,
				hire: async (inputs: unknown[]) => {
					hired.push(inputs);
					return { ok: true, message: "hired" };
				},
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: dir,
				ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true },
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
		} as unknown as CommandDeps;

		// Extra colon must be rejected, never truncated to w1:Rock.
		await runStewardCommand("hire w1:Rock:Extra", deps);
		expect(hired.length, "an extra colon must not reach runtime.hire").toBe(0);
		expect(
			notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("w1:Rock:Extra"),
			`the extra-colon error must name the rejected argument: ${JSON.stringify(notes.at(-1))}`,
		).toBe(true);

		// Empty name before the colon must be rejected, not silently skipped.
		await runStewardCommand("hire :x", deps);
		expect(hired.length, "an empty member name must not reach runtime.hire").toBe(0);
		expect(
			notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes(":x"),
			`the empty-name error must name the rejected argument: ${JSON.stringify(notes.at(-1))}`,
		).toBe(true);

		// Valid name:codename still reaches runtime.hire intact.
		await runStewardCommand("hire w1:Rock", deps);
		expect(hired.length).toBe(1);
		expect(JSON.stringify(hired[0])).toContain('"name":"w1"');
		expect(JSON.stringify(hired[0])).toContain('"codename":"Rock"');

		// zh copy keeps the rejected token as well.
		(deps.runtime.config as { language?: string }).language = "zh";
		await runStewardCommand("hire :x", deps);
		expect(notes.at(-1)?.text.includes("「:x」"), `zh empty-name error must name the token: ${JSON.stringify(notes.at(-1))}`).toBe(true);

		// Direct parser behavior.
		expect(() => parseHireArgs(["w1:Rock:Extra"], "en")).toThrow(/more than one/);
		expect(() => parseHireArgs([":x"], "en")).toThrow(/cannot be empty/);
		expect(parseHireArgs(["w1:Rock"], "en")).toEqual([{ name: "w1", codename: "Rock", role: "worker", department: "" }]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
