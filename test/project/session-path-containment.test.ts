import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memberDeliverableFile, memberDir, memberDirOf, memberSessionFile, MemberPathEscapeError, notesFile, reportFile, SessionFileEscapeError, statusFile, stewardPaths } from "../../src/project/paths.ts";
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
	mkdirSync(paths.members, { recursive: true });
	return { dir, paths, canonical: join(paths.members, "w1", "session.jsonl") };
}

it("session containment: a normal relative path is anchored at the team root, while a relative escape is rejected", () => {
	const { paths, canonical } = project("session-relative");
	const accepted: string[] = [];
	const relative = memberSessionFile(paths, owners, "w1", 1, "members/w1/session.jsonl", accepted);
	expect(relative, "a root-relative in-root path must be normalized, never returned as-is").toBe(join(paths.members, "w1", "session.jsonl"));
	expect(accepted, "a normal relative path must not warn").toEqual([]);

	const escapedWarnings: string[] = [];
	const escaped = memberSessionFile(paths, owners, "w1", 1, "members/../../evil-session.jsonl", escapedWarnings);
	expect(escaped, "a relative path that escapes members must fall back to canonical").toBe(canonical);
	expect(escapedWarnings.join("\n"), "the relative escape must be observable").toContain("escapes the members root");
});

it("session containment: a missing members root without dangling ancestors still accepts a normal relative path", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-missing-root-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	const warnings: string[] = [];
	const accepted = memberSessionFile(paths, owners, "w1", 1, "members/w1/session.jsonl", warnings);
	expect(accepted, "a missing members root under normal directories must keep the anchored path").toBe(join(paths.members, "w1", "session.jsonl"));
	expect(warnings, "an ordinary missing root must not warn").toEqual([]);
});

it("session containment: an intermediate dangling symlink is rejected before and after its outside target appears", () => {
	const { dir, paths, canonical } = project("session-dangling-parent");
	const outsideDir = join(dir, "outside-parent");
	const link = join(paths.members, "team");
	symlinkSync(outsideDir, link);

	const beforeWarnings: string[] = [];
	const before = memberSessionFile(paths, owners, "w1", 1, "members/team/session.jsonl", beforeWarnings);
	expect(before, "a dangling intermediate component must not be accepted").toBe(canonical);
	expect(beforeWarnings.join("\n"), "the dangling component must be observable").toContain("escapes the members root");

	mkdirSync(outsideDir);
	writeFileSync(join(outsideDir, "session.jsonl"), "outside\n");
	const afterWarnings: string[] = [];
	const after = memberSessionFile(paths, owners, "w1", 1, "members/team/session.jsonl", afterWarnings);
	expect(after, "a symlinked parent that resolved outside members must stay rejected").toBe(canonical);
	expect(afterWarnings.join("\n"), "the outside target must be observable").toContain("escapes the members root");
});

it("session containment: a missing members root with a dangling ancestor link is rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-dangling-root-"));
	dirs.push(dir);
	const outsideRoot = join(dir, "outside-root");
	symlinkSync(outsideRoot, join(dir, ".pi"));
	const paths = stewardPaths(dir);
	const warnings: string[] = [];
	expect(() => memberSessionFile(paths, owners, "w1", 1, "members/w1/session.jsonl", warnings), "a dangling .pi ancestor leaves no safe path, so it must fail loudly").toThrow(SessionFileEscapeError);
	expect(warnings.join("\n"), "the dangling root ancestor must be observable").toContain("escapes the members root");
});

it("session containment: a symlink inside members that points outside is rejected like an escape", () => {
	const { dir, paths, canonical } = project("session-symlink");
	const outside = join(dir, "outside-session.jsonl");
	writeFileSync(outside, "outside\n");
	const link = join(paths.members, "escaped-link.jsonl");
	symlinkSync(outside, link);
	const warnings: string[] = [];
	const escaped = memberSessionFile(paths, owners, "w1", 1, "members/escaped-link.jsonl", warnings);
	expect(escaped, "a symlink leaving members must not be used").toBe(canonical);
	expect(warnings.join("\n"), "the symlink escape must be observable").toContain("escapes the members root");
});

it("session containment: a symlinked members/<name> makes the canonical fallback unsafe, so it fails loudly and writes nothing outside", () => {
	const { dir, paths } = project("session-canonical-escape");
	const outsideDir = join(dir, "outside-member");
	mkdirSync(outsideDir);
	symlinkSync(outsideDir, join(paths.members, "w1"));
	const warnings: string[] = [];
	let thrown: unknown;
	try {
		memberSessionFile(paths, owners, "w1", 1, "members/w1/session.jsonl", warnings);
	} catch (error) {
		thrown = error;
	}
	expect(thrown instanceof SessionFileEscapeError, `the unsafe canonical fallback must not be returned: ${String(thrown)}`).toBe(true);
	expect((thrown as Error).message, "the failure must name the outside target").toContain("resolves outside");
	expect(warnings.join("\n"), "the recorded escape must still be observable").toContain("escapes the members root");
	expect(existsSync(join(outsideDir, "session.jsonl")), "no session file may be created outside the members root").toBe(false);
	expect(() => memberSessionFile(paths, owners, "w1", 1), "a new hire must not slip through the symlinked directory").toThrow(SessionFileEscapeError);
});

it("session containment: a symlinked members root makes every path unsafe and is rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-root-link-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	const outsideDir = join(dir, "outside-members");
	mkdirSync(outsideDir);
	mkdirSync(dirname(paths.members), { recursive: true });
	symlinkSync(outsideDir, paths.members);
	const warnings: string[] = [];
	expect(() => memberSessionFile(paths, owners, "w1", 1, "members/w1/session.jsonl", warnings), "the session path must not open outside").toThrow(SessionFileEscapeError);
	expect(warnings.join("\n"), "the escape must be reported before failing").toContain("escapes the members root");
	expect(existsSync(join(outsideDir, "w1", "session.jsonl")), "the outside directory must stay untouched").toBe(false);
});

it("session containment: an ordinary in-root per-member path keeps working and does not fail", () => {
	const { paths } = project("session-canonical-ok");
	mkdirSync(join(paths.members, "w1"), { recursive: true });
	const warnings: string[] = [];
	const chosen = memberSessionFile(paths, owners, "w1", 1, "members/w1/session.jsonl", warnings);
	expect(chosen, "a recorded per-member path inside a real directory must be used as-is").toBe(join(paths.members, "w1", "session.jsonl"));
	expect(warnings, "a normal path must not warn").toEqual([]);
});

it("session containment: an outside members root does not make the whole roster unloadable; the affected member is marked unavailable and reported", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-session-load-team-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside-members");
	mkdirSync(outsideDir);
	rmSync(paths.members, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.members);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "members/w1/session.jsonl" },
				w2: { name: "w2", codename: "Wen", role: "worker", department: "", generation: 1, sessionFile: "members/w2/session.jsonl" },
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
	expect(warnings.join("\n"), "the report names the member and the reason").toMatch(/member "w1".*resolves outside the team's members root/);
	const marked = loadTeam(paths, warnings);
	expect(marked.members.w1?.sessionFileUnavailable, "the degraded member carries an explicit unavailable marker instead of a plain empty path").toMatch(/resolves outside the team's members root/);
	// A repaired members root clears the marker on the next roster load: no manual roster edit, no leftover refusal.
	rmSync(paths.members, { force: true });
	mkdirSync(paths.members, { recursive: true });
	const healed = loadTeam(paths, []);
	expect(healed.members.w1?.sessionFileUnavailable, "a usable path auto-clears the unavailable marker").toBeUndefined();
	expect(healed.members.w1?.sessionFile, "the member's session file is restored once the root is usable").toBe(join(paths.members, "w1", "session.jsonl"));
});

it("runtime containment: a repaired members root lets the same running process dispatch a formerly degraded member again", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-runtime-heal-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside");
	mkdirSync(outsideDir);
	rmSync(paths.members, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.members);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "members/w1/session.jsonl" } },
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
		rmSync(paths.members, { force: true });
		mkdirSync(paths.members, { recursive: true });
		expect(pool.refreshMemberAvailability?.("w1")?.unavailable, "a repaired root clears the refusal in-process").toBeUndefined();
		expect(pool.refreshMemberAvailability?.("w1")?.sessionFile, "and the healed session path is adopted").toBe(join(paths.members, "w1", "session.jsonl"));
	} finally {
		await runtime.stopAndWait().catch(() => undefined);
	}
});

it("runtime containment: an externally linked member directory degrades notes only and never aborts start or dispatch", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-runtime-notes-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside");
	mkdirSync(outsideDir);
	symlinkSync(outsideDir, join(paths.members, "Woo-w1"));
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "members/Woo-w1/session.jsonl" } },
		})}\n`,
		"utf8",
	);
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-notes-escape", deliverToBoss: () => {} });
	const pool = runtime.pool as unknown as { setContext: () => Promise<void>; runTask: () => Promise<{ status: string; text: string }> };
	pool.setContext = async () => {};
	pool.runTask = async () => ({ status: "done", text: "done" });
	try {
		expect(() => runtime.start(), "start must not fail on an externally linked member directory").not.toThrow();
		const context = runtime.memberContextOf("w1");
		expect(context, "the notes block degrades to empty instead of aborting the turn").not.toBeNull();
		const task = await runtime.createTask("w1", "probe dispatch after a linked member directory");
		expect(task.taskId, "dispatch must still work").toBeTruthy();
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
	// The whole `members` root is an outside symlink (the reported case): every member's recorded path escapes, and an unguarded replay throws.
	mkdirSync(join(outsideDir, "w1"), { recursive: true });
	mkdirSync(join(outsideDir, "w2"), { recursive: true });
	writeFileSync(join(outsideDir, "w1", "session.jsonl"), "");
	writeFileSync(join(outsideDir, "w2", "session.jsonl"), "");
	rmSync(paths.members, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.members);
	// w2 comes first: with a throwing hydrate the w1 refresh below would never happen at all.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w2: { name: "w2", codename: "Wen", role: "worker", department: "", generation: 1, sessionFile: "members/w2/session.jsonl" },
				w1: { name: "w1", codename: "Woo", role: "worker", department: "", generation: 1, sessionFile: "members/w1/session.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	// The whole `members` root is an outside symlink (the reported case): status writes are now refused by the containment guard,
	// so seed the previous run's status files directly on disk (they predate the symlink) instead of going through `setStatus`.
	const seededAt = Date.now() - 60_000;
	for (const name of ["w1", "w2"]) {
		writeFileSync(
			join(outsideDir, name, "status.json"),
			`${JSON.stringify({ name, state: "running", lastEventAt: seededAt, runStartedAt: seededAt })}\n`,
		);
	}
	const notices: string[] = [];
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {}, undefined, (message) => notices.push(message));
	expect(() => tracker.hydrate(), "one unusable session path must not abort the status refresh").not.toThrow();
	tracker.hydrate();
	expect(notices.filter((line) => line.includes('"w2"') && line.includes("unavailable")).length, "the roster notice reaches the host notification channel, and only once").toBe(1);
	// Status files reached through the escaped `members` root are refused by the containment guard, so every member hydrates
	// from the roster as idle instead of reading data outside the team - and the refresh still completes for all of them.
	expect(tracker.get("w1"), "the refresh still reconciles every roster member").toMatchObject({ name: "w1", state: "idle" });
	expect(tracker.get("w2"), "the unusable member is reconciled too, only its session replay is skipped").toMatchObject({ name: "w2", state: "idle" });
});

it("member path boundary: member-scoped status/notes/deliverables refuse an outside symlink on the members root or the member directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-member-boundary-"));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const outsideDir = join(dir, "outside-members");
	mkdirSync(outsideDir, { recursive: true });

	// The whole `members` root is a symlink outside the team root: every member-scoped path escapes.
	rmSync(paths.members, { recursive: true, force: true });
	symlinkSync(outsideDir, paths.members);
	expect(() => statusFile(paths, "w1", 1)).toThrow(MemberPathEscapeError);
	expect(() => notesFile(paths, "w1", 1)).toThrow(MemberPathEscapeError);
	expect(() => memberDeliverableFile(paths, "w1", "t-1", 1)).toThrow(MemberPathEscapeError);

	// A single member directory symlinked outside is refused the same way, even when its leaf file does not exist yet.
	unlinkSync(paths.members);
	mkdirSync(paths.members, { recursive: true });
	symlinkSync(outsideDir, join(paths.members, "w1"));
	expect(() => statusFile(paths, "w1", 1)).toThrow(MemberPathEscapeError);
	expect(() => notesFile(paths, "w1", 1)).toThrow(MemberPathEscapeError);
	expect(() => memberDeliverableFile(paths, "w1", "t-1", 1)).toThrow(MemberPathEscapeError);

	// Normal layout is untouched: the file still lands inside `members/<dir>`.
	mkdirSync(join(paths.members, "w2"), { recursive: true });
	expect(statusFile(paths, "w2", 1)).toBe(join(paths.members, "w2", "status.json"));
});

it("member path boundary: a roster member's canonical directory symlinked outside or dangling is rejected by all derived paths", () => {
	for (const mode of ["outside", "dangling"] as const) {
		const dir = mkdtempSync(join(tmpdir(), `steward-member-boundary-canonical-${mode}-`));
		dirs.push(dir);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const canonicalDir = join(paths.members, "eng-worker-Ada-w1");
		if (mode === "outside") {
			const outsideDir = join(dir, "outside-canonical");
			mkdirSync(outsideDir, { recursive: true });
			symlinkSync(outsideDir, canonicalDir);
		} else {
			symlinkSync(join(dir, "missing-target"), canonicalDir);
		}
		writeFileSync(
			paths.team,
			`${JSON.stringify({
				departments: [{ name: "eng", manager: "", members: [] }],
				members: { w1: { name: "w1", codename: "Ada", role: "worker", department: "eng", generation: 1, sessionFile: "members/eng-worker-Ada-w1/session.jsonl" } },
			})}\n`,
			"utf8",
		);
		const warnings: string[] = [];
		const team = loadTeam(paths, warnings);
		expect(team.members.w1?.sessionFile, `loadTeam marks the escaping canonical session unavailable (${mode})`).toBe("");
		expect(warnings.join("\n"), `loadTeam reports the canonical escape (${mode})`).toContain("sessionFile");
		expect(() => memberDir(paths, "w1", 1), `memberDir must reject the canonical symlink (${mode})`).toThrow(MemberPathEscapeError);
		expect(() => statusFile(paths, "w1", 1), `statusFile must reject the canonical symlink (${mode})`).toThrow(MemberPathEscapeError);
		expect(() => notesFile(paths, "w1", 1), `notesFile must reject the canonical symlink (${mode})`).toThrow(MemberPathEscapeError);
		expect(() => reportFile(paths, "t-1", "w1", 1), `reportFile must reject the canonical symlink (${mode})`).toThrow(MemberPathEscapeError);
		expect(() => memberDeliverableFile(paths, "w1", "t-1", 1, 1)).toThrow(MemberPathEscapeError);
		expect(() => memberDirOf(paths, team.members.w1!), `memberDirOf must reject the canonical symlink (${mode})`).toThrow(MemberPathEscapeError);
		expect(() => setStatus(paths, { name: "w1", state: "idle", lastEventAt: 0 }, 1), `setStatus must reject the canonical symlink (${mode})`).toThrow(MemberPathEscapeError);
		expect(existsSync(join(paths.members, "w1")), `no shadow members/w1 directory is created (${mode})`).toBe(false);
	}
});
