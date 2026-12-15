import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const history = '{"type":"session","id":"s-legacy"}\n';

function project(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-legacy-reload-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "sessions/w1.jsonl" } },
		})}\n`,
		"utf8",
	);
	const legacy = join(paths.root, "sessions", "w1.jsonl");
	mkdirSync(join(paths.root, "sessions"), { recursive: true });
	writeFileSync(legacy, history, "utf8");
	return { paths, legacy, destination: join(paths.members, "worker-Woo-w1", "session.jsonl") };
}

it("legacy session reload: an already-migrated destination must not repeat the false not-migrated warning", () => {
	const { paths, destination, legacy } = project("repeat");
	const firstWarnings: string[] = [];
	loadTeam(paths, firstWarnings);
	expect(firstWarnings.join("\n"), "the first load should report the migration").toContain("migrated legacy session");
	expect(existsSync(destination), "the first load must have copied the history").toBe(true);

	const secondWarnings: string[] = [];
	const second = loadTeam(paths, secondWarnings);
	expect(second.members.w1?.sessionFile, "the reload must keep the canonical path").toBe(destination);
	expect(secondWarnings.join("\n"), "a routine reload must stay silent").not.toContain("was not migrated");
	expect(secondWarnings.join("\n"), "a routine reload must not claim an existing destination is a conflict").not.toContain("already exists");
	expect(readFileSync(destination, "utf8"), "the destination must keep its content").toBe(history);
	expect(readFileSync(legacy, "utf8"), "the legacy source stays untouched").toBe(history);
});

it("legacy session load: a non-regular destination is reported and never replaced", () => {
	const { paths, destination, legacy } = project("nonregular");
	mkdirSync(destination, { recursive: true });
	const warnings: string[] = [];

	const team = loadTeam(paths, warnings);

	expect(team.members.w1?.sessionFile, "the roster still points at the canonical destination").toBe(destination);
	expect(warnings.join("\n"), "a real destination conflict must stay visible").toContain("is not a regular file");
	expect(warnings.join("\n"), "the warning must name the refused migration").toContain("was not migrated");
	expect(readFileSync(legacy, "utf8"), "the legacy source stays untouched").toBe(history);
});

it("legacy session load: an identical pre-existing destination proves the migration already landed", () => {
	const { paths, destination, legacy } = project("identical");
	mkdirSync(join(paths.members, "worker-Woo-w1"), { recursive: true });
	writeFileSync(destination, history, "utf8");
	const warnings: string[] = [];

	loadTeam(paths, warnings);

	expect(warnings.join("\n"), "an identical destination must not be reported as a conflict").not.toContain("different content");
	expect(warnings.join("\n"), "an identical destination must not be reported as un-migrated").not.toContain("was not migrated");
	expect(readFileSync(destination, "utf8")).toBe(history);
	expect(readFileSync(legacy, "utf8"), "the legacy source stays untouched").toBe(history);
});

it("legacy session load: a different pre-existing destination keeps the conflict visible and is never overwritten", () => {
	const { paths, destination, legacy } = project("different");
	mkdirSync(join(paths.members, "worker-Woo-w1"), { recursive: true });
	const newer = history.replace("s-legacy", "s-other!");
	writeFileSync(destination, newer, "utf8");
	const warnings: string[] = [];

	loadTeam(paths, warnings);

	expect(warnings.join("\n"), "a different destination must stay visible as a conflict").toContain("different content");
	expect(warnings.join("\n"), "the warning must name the refused migration").toContain("was not migrated");
	expect(readFileSync(destination, "utf8"), "post-upgrade data must win").toBe(newer);
	expect(readFileSync(legacy, "utf8"), "the legacy source stays untouched").toBe(history);
});
