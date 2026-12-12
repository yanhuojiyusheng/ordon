import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memberSessionFile, SessionFileEscapeError, stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam, setStatus } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { StatusTracker } from "../../src/workflow/status.ts";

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
	expect(() => memberSessionFile(paths, owners, "w1", 1, "sessions/rel.jsonl", warnings), "a dangling .pi ancestor leaves no safe path, so it must fail loudly").toThrow(SessionFileEscapeError);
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

it("session containment: a symlinked sessions/<name> makes the canonical fallback unsafe, so it fails loudly and writes nothing outside", () => {
	const { dir, paths } = project("session-canonical-escape");
	const outsideDir = join(dir, "outside-member");
	mkdirSync(outsideDir);
	symlinkSync(outsideDir, join(paths.sessions, "w1"));
	const warnings: string[] = [];
	let thrown: unknown;
	try {
		memberSessionFile(paths, owners, "w1", 1, "sessions/w1/1.jsonl", warnings);
	} catch (error) {
		thrown = error;
	}
	expect(thrown instanceof SessionFileEscapeError, `the unsafe canonical fallback must not be returned: ${String(thrown)}`).toBe(true);
	expect((thrown as Error).message, "the failure must name the outside target").toContain("resolves outside");
	expect(warnings.join("\n"), "the recorded escape must still be observable").toContain("escapes the sessions root");
	expect(existsSync(join(outsideDir, "1.jsonl")), "no session file may be created outside the sessions root").toBe(false);
	//  An orphan legacy file leaves a fresh member nothing but the canonical path, which is just as unsafe: it must fail too.
	writeFileSync(join(paths.sessions, "w1.jsonl"), "orphan\n");
	expect(() => memberSessionFile(paths, owners, "w1", 1), "a new hire must not slip through the symlinked directory").toThrow(SessionFileEscapeError);
});

it("session containment: a symlinked sessions root makes even the legacy shape unsafe and is rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-root-link-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	const outsideDir = join(dir, "outside-sessions");
	mkdirSync(outsideDir);
	mkdirSync(dirname(paths.sessions), { recursive: true });
	symlinkSync(outsideDir, paths.sessions);
	const warnings: string[] = [];
	expect(() => memberSessionFile(paths, owners, "w1", 1, "sessions/w1.jsonl", warnings), "the legacy flat path must not open outside").toThrow(SessionFileEscapeError);
	expect(warnings.join("\n"), "the escape must be reported before failing").toContain("escapes the sessions root");
	expect(existsSync(join(outsideDir, "w1.jsonl")), "the outside directory must stay untouched").toBe(false);
});

it("session containment: an ordinary in-root per-directory path keeps working and does not fail", () => {
	const { paths } = project("session-canonical-ok");
	mkdirSync(join(paths.sessions, "w1"), { recursive: true });
	const warnings: string[] = [];
	const chosen = memberSessionFile(paths, owners, "w1", 1, "sessions/w1/1.jsonl", warnings);
	expect(chosen, "a recorded per-directory path inside a real directory must be used as-is").toBe(join(paths.sessions, "w1", "1.jsonl"));
	expect(warnings, "a normal path must not warn").toEqual([]);
});

it("session containment: an outside sessions root does not make the whole roster unloadable; the affected member is marked unavailable and reported", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-load-team-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside-sessions");
	mkdirSync(outsideDir);
	rmSync(paths.sessions, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.sessions);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "sessions/w1/1.jsonl" },
				w2: { name: "w2", codename: "Wen", role: "worker", department: "", generation: 1, sessionFile: "sessions/w2/1.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	expect(() => loadTeam(paths, warnings), "one unusable session path must not take the whole roster down").not.toThrow();
	const team = loadTeam(paths, warnings);
	expect(Object.keys(team.members), "both members stay in the roster").toEqual(["w1", "w2"]);
	expect(team.members.w1?.sessionFile, "the escaped member's path is marked unavailable instead of handed back").toBe("");
	expect(warnings.filter((line) => line.includes("marked unavailable")).length, "each unusable member is reported").toBeGreaterThan(0);
	expect(warnings.join("\n"), "the report names the member and the reason").toMatch(/member "w1".*resolves outside the team's sessions root/);
	const marked = loadTeam(paths, warnings);
	expect(marked.members.w1?.sessionFileUnavailable, "the degraded member carries an explicit unavailable marker instead of a plain empty path").toMatch(/resolves outside the team's sessions root/);
	// A repaired sessions root clears the marker on the next roster load: no manual roster edit, no leftover refusal.
	rmSync(paths.sessions, { force: true });
	mkdirSync(paths.sessions, { recursive: true });
	const healed = loadTeam(paths, []);
	expect(healed.members.w1?.sessionFileUnavailable, "a usable path auto-clears the unavailable marker").toBeUndefined();
	expect(healed.members.w1?.sessionFile, "the member's session file is restored once the root is usable").toBe(join(paths.sessions, "w1", "1.jsonl"));
});

it("runtime containment: a repaired sessions root lets the same running process dispatch a formerly degraded member again", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-runtime-heal-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside");
	mkdirSync(outsideDir);
	rmSync(paths.sessions, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.sessions);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "sessions/w1/1.jsonl" } },
		})}\n`,
		"utf8",
	);
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-heal", deliverToBoss: () => {} });
	try {
		const pool = runtime.pool as unknown as {
			refreshMemberAvailability?: (member: string) => { sessionFile?: string; unavailable?: string } | undefined;
		};
		expect(pool.refreshMemberAvailability?.("w1")?.unavailable, "while the link is broken the pool is told why dispatch must fail").toBeTruthy();
		// Repair the root in place: no process restart, no team.json edit.
		rmSync(paths.sessions, { force: true });
		mkdirSync(paths.sessions, { recursive: true });
		expect(pool.refreshMemberAvailability?.("w1")?.unavailable, "a repaired root clears the refusal in-process").toBeUndefined();
		expect(pool.refreshMemberAvailability?.("w1")?.sessionFile, "and the healed session path is adopted").toBe(join(paths.sessions, "w1", "1.jsonl"));
	} finally {
		await runtime.stopAndWait().catch(() => undefined);
	}
});

it("status containment: one member's unusable session path degrades that member only and never aborts the whole status refresh", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-status-hydrate-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside-w2");
	// The whole `sessions` root is an outside symlink (the reported case): every member's recorded path escapes, and an unguarded replay throws.
	mkdirSync(join(outsideDir, "w1"), { recursive: true });
	mkdirSync(join(outsideDir, "w2"), { recursive: true });
	writeFileSync(join(outsideDir, "w1", "1.jsonl"), "");
	writeFileSync(join(outsideDir, "w2", "1.jsonl"), "");
	rmSync(paths.sessions, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.sessions);
	// w2 comes first: with a throwing hydrate the w1 refresh below would never happen at all.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w2: { name: "w2", codename: "Wen", role: "worker", department: "", generation: 1, sessionFile: "sessions/w2/1.jsonl" },
				w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "sessions/w1/1.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	for (const name of ["w1", "w2"]) {
		setStatus(paths, { name, state: "running", lastEventAt: Date.now() - 60_000, runStartedAt: Date.now() - 60_000 });
	}
	const notices: string[] = [];
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {}, undefined, (message) => notices.push(message));
	expect(() => tracker.hydrate(), "one unusable session path must not abort the status refresh").not.toThrow();
	tracker.hydrate();
	expect(notices.filter((line) => line.includes('"w2"') && line.includes("unavailable")).length, "the roster notice reaches the host notification channel, and only once").toBe(1);
	expect(tracker.get("w1")?.state, "the healthy member is still reconciled after the unusable one").toBe("interrupted");
	expect(tracker.get("w2")?.state, "the unusable member is reconciled too, only its session replay is skipped").toBe("interrupted");
});
