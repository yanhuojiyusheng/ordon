/**
 * Regression tests for Silas S4: a legacy recall snapshot (`recalls[0].member.sessionFile = "sessions/old.jsonl"`)
 * must adopt its old transcript into the canonical `members/<dir>/session.jsonl` on both load and recall, instead
 * of pointing the recalled member at a fresh empty canonical file and silently orphaning the legacy history.
 */
import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, loadTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const history = '{"type":"session","id":"s-old"}\n{"type":"message","message":{"role":"user","content":"old history"}}\n';

function project(tag: string, legacyContent?: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-recall-legacy-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	mkdirSync(join(paths.root, "sessions"), { recursive: true });
	const legacy = join(paths.root, "sessions", "old.jsonl");
	if (legacyContent !== undefined) writeFileSync(legacy, legacyContent, "utf8");
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {},
			recalls: [
				{
					name: "old",
					member: {
						name: "old",
						codename: "Olga",
						role: "worker",
						department: "",
						hiredAt: "",
						sessionFile: "sessions/old.jsonl",
						generation: 1,
					},
					firedAt: Date.now() - 1_000,
					deadline: Date.now() + 60_000,
					reason: "suspend",
				},
			],
		})}\n`,
		"utf8",
	);
	const canonical = join(paths.members, "worker-Olga-old", "session.jsonl");
	return { dir, paths, legacy, canonical };
}

it("recall migrates a legacy sessions/ transcript from the recall snapshot into the canonical member directory", async () => {
	const { dir, paths, legacy, canonical } = project("recall", history);
	const warnings: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onChange: () => {},
		onWarning: (message) => warnings.push(message),
	});
	try {
		const result = await runtime.recall("old");
		expect(result.ok, result.message).toBe(true);
		const team = loadTeam(paths, []);
		expect(team.members.old?.sessionFile, "the recalled member must use the canonical session path").toBe(canonical);
		expect(existsSync(canonical), "the canonical session file must exist after recall").toBe(true);
		expect(readFileSync(canonical, "utf8"), "the old history must follow the recalled member").toBe(history);
		expect(readFileSync(legacy, "utf8"), "the legacy transcript must stay untouched").toBe(history);
		expect(warnings.join("\n"), "the one-time migration must be observable").toContain("migrated legacy session");
	} finally {
		runtime.stop();
	}
});

it("loadTeam migrates a legacy recall snapshot idempotently and stays silent on a repeat load", () => {
	const { paths, legacy, canonical } = project("load", history);
	const first: string[] = [];
	const team = loadTeam(paths, first);
	expect(team.recalls?.[0]?.member.sessionFile).toBe(canonical);
	expect(readFileSync(canonical, "utf8")).toBe(history);
	expect(first.join("\n")).toContain("migrated legacy session");
	expect(readFileSync(legacy, "utf8")).toBe(history);

	const second: string[] = [];
	const again = loadTeam(paths, second);
	expect(again.recalls?.[0]?.member.sessionFile).toBe(canonical);
	expect(second.join("\n"), "a repeat load must not report a conflict").not.toContain("was not migrated");
	expect(second.join("\n"), "an identical destination must not be treated as a conflict").not.toContain("already exists");
	expect(readFileSync(canonical, "utf8")).toBe(history);
	expect(readFileSync(legacy, "utf8")).toBe(history);
});

it("a missing legacy recall transcript falls back to the canonical path without inventing a file", async () => {
	const { dir, paths, canonical } = project("missing");
	const warnings: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onChange: () => {},
		onWarning: (message) => warnings.push(message),
	});
	try {
		const result = await runtime.recall("old");
		expect(result.ok, result.message).toBe(true);
		const team = loadTeam(paths, []);
		expect(team.members.old?.sessionFile, "the recall must still land on the canonical path").toBe(canonical);
		expect(existsSync(canonical), "a missing legacy source must not create an empty canonical file").toBe(false);
		expect(warnings.join("\n"), "the fallback away from the missing legacy path must be observable").toContain(
			"using the canonical path",
		);
	} finally {
		runtime.stop();
	}
});

it("a recall migration never overwrites an existing canonical session with different content", () => {
	const { paths, legacy, canonical } = project("conflict", history);
	mkdirSync(dirname(canonical), { recursive: true });
	const newer = '{"type":"session","id":"s-new"}\n';
	writeFileSync(canonical, newer, "utf8");
	const warnings: string[] = [];

	const team = loadTeam(paths, warnings);

	expect(team.recalls?.[0]?.member.sessionFile).toBe(canonical);
	expect(readFileSync(canonical, "utf8"), "post-upgrade data must win over the legacy transcript").toBe(newer);
	expect(readFileSync(legacy, "utf8"), "the legacy transcript must stay untouched").toBe(history);
	expect(warnings.join("\n"), "the refused overwrite must stay visible").toContain("different content");
});

it("a symlinked legacy sessions directory outside the team is refused for recall snapshots too", () => {
	const { dir, paths, legacy, canonical } = project("unsafe");
	const outside = join(dir, "outside-sessions");
	mkdirSync(outside);
	writeFileSync(join(outside, "old.jsonl"), history, "utf8");
	rmSync(join(paths.root, "sessions"), { recursive: true, force: true });
	symlinkSync(outside, join(paths.root, "sessions"));
	const warnings: string[] = [];

	const team = loadTeam(paths, warnings);

	expect(team.recalls?.[0]?.member.sessionFile, "the refused recall still falls back to the canonical path").toBe(canonical);
	expect(existsSync(canonical), "an outside transcript must never be copied in").toBe(false);
	expect(readFileSync(join(outside, "old.jsonl"), "utf8"), "the outside file must stay untouched").toBe(history);
	expect(warnings.join("\n"), "the refusal must be observable").toContain("outside the team's sessions directory");
	expect(existsSync(legacy), "the symlinked legacy path must not be touched").toBe(true);
});
