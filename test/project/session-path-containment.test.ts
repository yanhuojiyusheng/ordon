import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memberSessionFile, stewardPaths } from "../../src/project/paths.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const owners = { members: {} };

function project(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	mkdirSync(paths.sessions, { recursive: true });
	return { dir, paths, canonical: join(paths.sessions, "w1", "1.jsonl") };
}

it("session containment: a normal relative path is anchored at the team root, while a relative escape is rejected", () => {
	const { paths, canonical } = project("session-relative");
	const accepted: string[] = [];
	const relative = memberSessionFile(paths, owners, "w1", 1, "sessions/rel.jsonl", accepted);
	expect(relative, "a root-relative in-root path must be normalized, never returned as-is").toBe(join(paths.sessions, "rel.jsonl"));
	expect(accepted, "a normal relative path must not warn").toEqual([]);

	const escapedWarnings: string[] = [];
	const escaped = memberSessionFile(paths, owners, "w1", 1, "sessions/../../evil-session.jsonl", escapedWarnings);
	expect(escaped, "a relative path that escapes sessions must fall back to canonical").toBe(canonical);
	expect(escapedWarnings.join("\n"), "the relative escape must be observable").toContain("escapes the sessions root");
});

it("session containment: a missing sessions root without dangling ancestors still accepts a normal relative path", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-missing-root-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	const warnings: string[] = [];
	const accepted = memberSessionFile(paths, owners, "w1", 1, "sessions/rel.jsonl", warnings);
	expect(accepted, "a missing sessions root under normal directories must keep the anchored path").toBe(join(paths.sessions, "rel.jsonl"));
	expect(warnings, "an ordinary missing root must not warn").toEqual([]);
});

it("session containment: an intermediate dangling symlink is rejected before and after its outside target appears", () => {
	const { dir, paths, canonical } = project("session-dangling-parent");
	const outsideDir = join(dir, "outside-parent");
	const link = join(paths.sessions, "team");
	symlinkSync(outsideDir, link);

	const beforeWarnings: string[] = [];
	const before = memberSessionFile(paths, owners, "w1", 1, "sessions/team/file.jsonl", beforeWarnings);
	expect(before, "a dangling intermediate component must not be accepted").toBe(canonical);
	expect(beforeWarnings.join("\n"), "the dangling component must be observable").toContain("escapes the sessions root");

	mkdirSync(outsideDir);
	writeFileSync(join(outsideDir, "file.jsonl"), "outside\n");
	const afterWarnings: string[] = [];
	const after = memberSessionFile(paths, owners, "w1", 1, "sessions/team/file.jsonl", afterWarnings);
	expect(after, "a symlinked parent that resolved outside sessions must stay rejected").toBe(canonical);
	expect(afterWarnings.join("\n"), "the outside target must be observable").toContain("escapes the sessions root");
});

it("session containment: a missing sessions root with a dangling ancestor link is rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-dangling-root-"));
	dirs.push(dir);
	const outsideRoot = join(dir, "outside-root");
	symlinkSync(outsideRoot, join(dir, ".pi"));
	const paths = stewardPaths(dir);
	const warnings: string[] = [];
	const rejected = memberSessionFile(paths, owners, "w1", 1, "sessions/rel.jsonl", warnings);
	expect(rejected, "a dangling .pi ancestor must not make the missing root look safe").toBe(join(paths.sessions, "w1", "1.jsonl"));
	expect(warnings.join("\n"), "the dangling root ancestor must be observable").toContain("escapes the sessions root");
});

it("session containment: a symlink inside sessions that points outside is rejected like an escape", () => {
	const { dir, paths, canonical } = project("session-symlink");
	const outside = join(dir, "outside-session.jsonl");
	writeFileSync(outside, "outside\n");
	const link = join(paths.sessions, "escaped-link.jsonl");
	symlinkSync(outside, link);
	const warnings: string[] = [];
	const escaped = memberSessionFile(paths, owners, "w1", 1, "sessions/escaped-link.jsonl", warnings);
	expect(escaped, "a symlink leaving sessions must not be used").toBe(canonical);
	expect(warnings.join("\n"), "the symlink escape must be observable").toContain("escapes the sessions root");
});
