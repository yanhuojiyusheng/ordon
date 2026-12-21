/**
 * Regression (Tessa audit wave 4 Finding 7): `scripts/analyze-tokens.mjs` joined the raw `--team` / PI_STEWARD_TEAM /
 * active-team value into `.pi/steward/teams/<team>` without validation, so a traversal name escaped the project state
 * tree and read an outside `logs/token-trace.jsonl`.
 *
 * The script now validates team names with the same rules as `src/project/paths.ts` (`normalizeTeamName`), confines the
 * resolved directory to the project's teams root, ignores invalid active-team pointers, and rejects an explicit invalid
 * team cleanly (non-zero exit, message on stderr, no stack trace, nothing outside read).
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/analyze-tokens.mjs", import.meta.url));
const created: string[] = [];

afterEach(() => {
	for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runScript(args: string[], env: Record<string, string | undefined> = {}) {
	return spawnSync("node", [script, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

function makeTraversalFixture() {
	const base = mkdtempSync(join(tmpdir(), "analyze-tokens-team-path-"));
	created.push(base);
	const project = join(base, "project");
	const outside = join(base, "outside");
	const teamsRoot = join(project, ".pi/steward/teams");
	mkdirSync(join(teamsRoot, "default", "logs"), { recursive: true });
	mkdirSync(join(teamsRoot, "alpha", "logs"), { recursive: true });
	mkdirSync(join(outside, "logs"), { recursive: true });
	// A trace file an escaping team name would read: the resolved path / sentinel must never appear in the output.
	writeFileSync(
		join(outside, "logs", "token-trace.jsonl"),
		`${JSON.stringify({ agent: { name: "OUTSIDE_SENTINEL_LEAK", codename: "Leak" }, usage: { input: 99999, output: 1, cacheRead: 0, cacheWrite: 0, total: 100000 } })}\n`,
		"utf8",
	);
	return { base, project, outside, teamsRoot };
}

describe("analyze-tokens team name confinement", () => {
	it("rejects a traversing --team value cleanly and never reads an outside token trace", () => {
		const { project, outside } = makeTraversalFixture();
		const res = runScript(["--cwd", project, "--team", "../../../../outside", "--json"]);
		expect(res.status, `invalid --team must exit non-zero: ${res.stderr}`).not.toBe(0);
		expect(res.stderr).toMatch(/Invalid team name/);
		expect(res.stderr, "a clean rejection must not dump a stack trace").not.toMatch(/\n\s+at /);
		expect(res.stdout, "nothing may be read from the outside directory").not.toContain("OUTSIDE_SENTINEL_LEAK");
		expect(res.stdout).not.toContain(outside);
	});

	it("rejects traversal, dot segments and separators from PI_STEWARD_TEAM and --team alike", () => {
		const { project } = makeTraversalFixture();
		for (const bad of ["../../../../outside", "..", ".", "a/b", "a\\b", "..\\outside"]) {
			const viaFlag = runScript(["--cwd", project, "--team", bad, "--json"]);
			expect(viaFlag.status, `--team ${JSON.stringify(bad)} must be rejected`).not.toBe(0);
			expect(viaFlag.stderr).toMatch(/Invalid team name/);
			expect(viaFlag.stdout).not.toContain("OUTSIDE_SENTINEL_LEAK");
			const viaEnv = runScript(["--cwd", project, "--json"], { PI_STEWARD_TEAM: bad });
			expect(viaEnv.status, `PI_STEWARD_TEAM=${JSON.stringify(bad)} must be rejected`).not.toBe(0);
			expect(viaEnv.stderr).toMatch(/Invalid team name/);
			expect(viaEnv.stdout).not.toContain("OUTSIDE_SENTINEL_LEAK");
		}
	});

	it("ignores an invalid/traversing active-team pointer and stays on the project's default team", () => {
		const { project, outside, teamsRoot } = makeTraversalFixture();
		writeFileSync(join(project, ".pi/steward/active-team"), "../../../../outside\n", "utf8");
		const res = runScript(["--cwd", project, "--json"]);
		expect(res.status, `an invalid active-team pointer must not break the script: ${res.stderr}`).toBe(0);
		const parsed = JSON.parse(res.stdout) as { source: string };
		expect(parsed.source).toContain(join(teamsRoot, "default", "logs", "token-trace.jsonl"));
		expect(parsed.source).not.toContain(outside);
		expect(res.stdout).not.toContain("OUTSIDE_SENTINEL_LEAK");
	});

	it("keeps valid named teams working and resolves their trace inside the project teams directory", () => {
		const { project, teamsRoot } = makeTraversalFixture();
		const res = runScript(["--cwd", project, "--team", "alpha", "--json"]);
		expect(res.status, res.stderr).toBe(0);
		const parsed = JSON.parse(res.stdout) as { source: string };
		expect(parsed.source).toContain(join(teamsRoot, "alpha", "logs", "token-trace.jsonl"));
	});
});
