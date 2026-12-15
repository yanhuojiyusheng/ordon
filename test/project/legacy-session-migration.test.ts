import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type LegacyMember = {
	name: string;
	codename?: string;
	role?: string;
	department?: string;
	generation?: number;
	sessionFile?: string;
};

function project(tag: string, members: Record<string, LegacyMember>, retired?: Record<string, number>) {
	const dir = mkdtempSync(join(tmpdir(), `steward-legacy-session-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	mkdirSync(join(paths.root, "sessions"), { recursive: true });
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: Object.fromEntries(
				Object.entries(members).map(([key, member]) => [
					key,
					{ codename: key, role: "worker", department: "", generation: 1, ...member },
				]),
			),
			...(retired ? { retired } : {}),
		})}\n`,
		"utf8",
	);
	return { dir, paths };
}

const history = '{"type":"session","id":"s-legacy"}\n{"type":"message","message":{"role":"user","content":"old history"}}\n';

it("legacy session migration: a recorded sessions/<member>.jsonl is copied into members/<dir>/session.jsonl and the legacy file is left untouched", () => {
	const { paths } = project("flat", {
		w1: { name: "w1", codename: "Woo", sessionFile: "sessions/w1.jsonl" },
	});
	writeFileSync(join(paths.root, "sessions", "w1.jsonl"), history, "utf8");

	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);

	expect(team.members.w1?.sessionFile, "the roster must point at the per-member directory").toBe(
		join(paths.members, "worker-Woo-w1", "session.jsonl"),
	);
	expect(readFileSync(team.members.w1!.sessionFile, "utf8"), "the old history must follow the member").toBe(history);
	expect(readFileSync(join(paths.root, "sessions", "w1.jsonl"), "utf8"), "the legacy file must never be moved or deleted").toBe(
		history,
	);
	expect(warnings.join("\n"), "the one-time migration must be observable").toContain("migrated legacy session");
});

it("legacy session migration: a pre-refactor sessions/<member>/<generation>.jsonl record is migrated as well", () => {
	const { paths } = project("directory", {
		w1: { name: "w1", codename: "Woo", sessionFile: "sessions/w1/1.jsonl" },
	});
	const legacy = join(paths.root, "sessions", "w1", "1.jsonl");
	mkdirSync(join(paths.root, "sessions", "w1"), { recursive: true });
	writeFileSync(legacy, history, "utf8");

	const team = loadTeam(paths, []);

	expect(team.members.w1?.sessionFile).toBe(join(paths.members, "worker-Woo-w1", "session.jsonl"));
	expect(readFileSync(team.members.w1!.sessionFile, "utf8")).toBe(history);
	expect(readFileSync(legacy, "utf8")).toBe(history);
});

it("legacy session migration: existing per-member data is never overwritten, and the legacy file stays untouched", () => {
	const { paths } = project("existing", {
		w1: { name: "w1", codename: "Woo", sessionFile: "sessions/w1.jsonl" },
	});
	writeFileSync(join(paths.root, "sessions", "w1.jsonl"), history, "utf8");
	const current = join(paths.members, "worker-Woo-w1", "session.jsonl");
	mkdirSync(join(paths.members, "worker-Woo-w1"), { recursive: true });
	writeFileSync(current, '{"type":"session","id":"s-new"}\n', "utf8");

	const team = loadTeam(paths, []);

	expect(team.members.w1?.sessionFile).toBe(current);
	expect(readFileSync(current, "utf8"), "post-upgrade data must win over the legacy copy").toBe(
		'{"type":"session","id":"s-new"}\n',
	);
	expect(readFileSync(join(paths.root, "sessions", "w1.jsonl"), "utf8")).toBe(history);
});

it("legacy session migration: an ambiguous flat stem (w1 generation 2 vs member w1.2) is never guessed at", () => {
	const { paths } = project(
		"collision",
		{
			w1: { name: "w1", codename: "Woo", generation: 2, sessionFile: "sessions/w1.2.jsonl" },
			"w1.2": { name: "w1.2", codename: "Dot", sessionFile: "sessions/w1.2.jsonl" },
		},
		{ w1: 1 },
	);
	writeFileSync(join(paths.root, "sessions", "w1.2.jsonl"), history, "utf8");

	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);

	expect(team.members.w1?.sessionFile).toBe(join(paths.members, "worker-Woo-w1-g2", "session.jsonl"));
	expect(existsSync(team.members.w1!.sessionFile), "an ambiguous file must not be copied").toBe(false);
	expect(team.members["w1.2"]?.sessionFile).toBe(join(paths.members, "worker-Dot-w1.2", "session.jsonl"));
	expect(existsSync(team.members["w1.2"]!.sessionFile), "the contested file must not be handed to either side").toBe(false);
	expect(readFileSync(join(paths.root, "sessions", "w1.2.jsonl"), "utf8")).toBe(history);
	expect(warnings.join("\n"), "the refused migration must name the ownership problem").toContain("ownership");
});

it("legacy session migration: a symlinked sessions directory pointing outside is refused and nothing is copied", () => {
	const { dir, paths } = project("escape-root", {
		w1: { name: "w1", codename: "Woo", sessionFile: "sessions/w1.jsonl" },
	});
	const outside = join(dir, "outside-sessions");
	mkdirSync(outside);
	writeFileSync(join(outside, "w1.jsonl"), history, "utf8");
	rmSync(join(paths.root, "sessions"), { recursive: true, force: true });
	symlinkSync(outside, join(paths.root, "sessions"));

	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);

	expect(team.members.w1?.sessionFile).toBe(join(paths.members, "worker-Woo-w1", "session.jsonl"));
	expect(existsSync(team.members.w1!.sessionFile), "an outside session must never be copied in").toBe(false);
	expect(readFileSync(join(outside, "w1.jsonl"), "utf8"), "the outside file must stay untouched").toBe(history);
	expect(warnings.join("\n"), "the escape must be observable").toContain("escapes the members root");
});

it("legacy session migration: a recorded path escaping the team root through .. is refused and nothing is copied", () => {
	const { dir, paths } = project("escape-record", {
		w1: { name: "w1", codename: "Woo", sessionFile: "sessions/../outside.jsonl" },
	});
	writeFileSync(join(dir, "outside.jsonl"), history, "utf8");

	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);

	expect(team.members.w1?.sessionFile).toBe(join(paths.members, "worker-Woo-w1", "session.jsonl"));
	expect(existsSync(team.members.w1!.sessionFile)).toBe(false);
	expect(readFileSync(join(dir, "outside.jsonl"), "utf8")).toBe(history);
	expect(warnings.join("\n"), "the escape must be observable").toContain("escapes the members root");
});
