/**
 * Regression for t-20261211064047: `/steward team clear` deletes `team.json` while another session of the same team still
 * holds the roster in memory; that session's `saveTeam()` saw ENOENT → revision 0 → "not stale" and silently wrote the whole
 * wiped roster back. The fix is a project-level version stamp (`roster-version/<team>.json`): the stamp survives the wipe and
 * `loadTeam()` continues the empty roster from it, so a pre-wipe snapshot always merges as the older side.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createTeamDir, deleteTeamState, rosterStampFile, rosterStampRevision, type StewardPaths, wipeStewardState } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam, saveTeam, saveTeamNow } from "../../src/team/team.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { Member } from "../../src/team/types.ts";

const member = (name: string): Member => ({
	name,
	codename: `N${name}`,
	role: "worker",
	department: "",
	hiredAt: "2026-12-11T00:00:00.000Z",
	sessionFile: "",
	generation: 1,
});

const seedRoster = (paths: StewardPaths, names: string[]): void => {
	ensureDirs(paths);
	const members: Record<string, Member> = {};
	for (const name of names) members[name] = member(name);
	saveTeam(paths, { ...loadTeam(paths), members });
};

it("team clear: a snapshot taken before the wipe cannot write its roster back (the pre-fix resurrection)", () => {
	const { dir, paths } = freshProject("roster-clear-stale");
	seedRoster(paths, ["alice", "bob"]);
	// A department makes the snapshot heavier than members alone: the rework (P1) showed `supersede` still union-merged the
	// memory-side departments, so the cleared roster came back as `departments: [alpha]` with an empty member table.
	saveTeam(paths, {
		...loadTeam(paths),
		members: { ...loadTeam(paths).members, alice: { ...member("alice"), department: "alpha" } },
		departments: [{ name: "alpha", manager: "", members: ["alice"] }],
	});
	const beforeWipe = loadTeam(paths).revision ?? 0;
	// What a concurrent session of the same team holds in memory while another session runs `/steward team clear`.
	const staleSnapshot = loadTeam(paths);
	expect(Object.keys(staleSnapshot.members).length, "the stale snapshot starts with the live roster").toBe(2);
	expect(staleSnapshot.departments.map((dept) => dept.name), "the stale snapshot carries the seeded department").toStrictEqual(["alpha"]);

	const { removed } = wipeStewardState(dir);
	expect(removed.length, "the default team wipe still removes its state directory").toBeGreaterThan(0);
	expect(existsSync(paths.team), "clone of the old contract: `team.json` itself stays gone after a clear").toBe(false);

	const stampRevision = rosterStampRevision(dir);
	expect(stampRevision, "the wipe publishes a version stamp above every revision that was on disk").toBeGreaterThan(beforeWipe);
	expect(loadTeam(paths).revision, "the empty roster continues from the stamp, not from 0").toBe(stampRevision);

	// The stale writer: no reload, exactly what the reported second session did.
	saveTeam(paths, staleSnapshot);
	expect(Object.keys(loadTeam(paths).members), "a pre-wipe snapshot must never resurrect the wiped roster").toStrictEqual([]);
	expect(Object.keys(staleSnapshot.members), "the losing caller converges to the emptied roster too").toStrictEqual([]);
	expect(loadTeam(paths).departments, "a superseded snapshot must not resurrect its departments either").toStrictEqual([]);
	expect(staleSnapshot.departments, "the losing caller's in-memory departments are emptied as well").toStrictEqual([]);
	expect(loadTeam(paths).revision, "the merged write still bumps the revision past the stamp").toBeGreaterThan(stampRevision);
});

it("team clear: the ordinary load-then-save idiom still builds a fresh roster after the wipe (no false rejection)", () => {
	const { dir, paths } = freshProject("roster-clear-rebuild");
	seedRoster(paths, ["alice"]);
	wipeStewardState(dir);

	// Every roster mutation path in the codebase reads the latest roster first; that must keep working after the clear.
	saveTeam(paths, { ...loadTeam(paths), members: { carol: member("carol") } });
	expect(Object.keys(loadTeam(paths).members), "a roster loaded after the clear can be saved normally").toStrictEqual(["carol"]);
	expect(loadTeam(paths).revision, "and it lands above the wipe watermark").toBeGreaterThan(rosterStampRevision(dir) - 1);

	// `saveTeamNow` (the in-lock commit used by hire/fire) must also continue above the stamp instead of restarting at 1.
	saveTeamNow(paths, { ...loadTeam(paths), members: { carol: member("carol"), dave: member("dave") } });
	expect(Object.keys(loadTeam(paths).members)).toStrictEqual(["carol", "dave"]);
});

it("team clear: repeated clears stay idempotent and the stamp only grows", () => {
	const { dir, paths } = freshProject("roster-clear-monotonic");
	seedRoster(paths, ["alice"]);
	const first = wipeStewardState(dir);
	expect(first.removed.length, "the first clear removes the default team directory").toBeGreaterThan(0);
	const stampAfterFirst = rosterStampRevision(dir);
	expect(stampAfterFirst).toBeGreaterThan(0);

	const second = wipeStewardState(dir);
	expect(second.removed.length, "a second clear has nothing left to delete").toBe(0);
	expect(rosterStampRevision(dir), "a repeated clear still advances the watermark monotonically").toBeGreaterThan(stampAfterFirst);
	expect(existsSync(paths.root), "the cleared default team directory stays removed").toBe(false);
});

it("team delete: the same watermark stops a stale snapshot from resurrecting a deleted named team", () => {
	const { dir } = freshProject("roster-delete-stale");
	const alpha = createTeamDir(dir, "alpha");
	seedRoster(alpha, ["alice", "bob"]);
	const staleSnapshot = loadTeam(alpha);
	expect(rosterStampRevision(dir, "alpha"), "no watermark exists before the first delete").toBe(0);
	deleteTeamState(dir, "alpha");
	expect(rosterStampRevision(dir, "alpha"), "delete publishes the watermark for this team").toBeGreaterThan(0);
	// The directory may be recreated by the stale writer: what must not come back is the roster itself.
	saveTeam(alpha, staleSnapshot);
	expect(Object.keys(loadTeam(alpha).members), "a stale snapshot must not resurrect a deleted roster").toStrictEqual([]);
});

it("team clear: a second process holding the pre-wipe roster is stopped by the same guard (cross-process probe)", async () => {
	const { dir, paths } = freshProject("roster-clear-probe");
	seedRoster(paths, ["alice", "bob"]);
	const readyFile = join(paths.tmp, "stale-ready");
	const goFile = join(paths.tmp, "stale-go");
	const probe = spawnProbe(fileURLToPath(new URL("../helpers/probe-roster-stale-save.ts", import.meta.url)), {
		args: [dir, readyFile, goFile],
	});
	const waitFor = (file: string): void => {
		const deadline = Date.now() + 20_000;
		while (!existsSync(file)) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}\nstdout:${probe.stdout()}\nstderr:${probe.stderr()}`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	};
	waitFor(readyFile);
	// The wipe lands between the probe's snapshot and its save.
	wipeStewardState(dir);
	writeFileSync(goFile, "go\n");
	const result = await probe.done;
	expect(result.code, `probe must exit cleanly\nstderr:${result.stderr}`).toBe(0);
	const out = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as { before: number; after: number; disk: number };
	expect(out.before, "the probe did snapshot the live roster").toBe(2);
	expect(out.disk, "the in-lock merge keeps the roster wiped even across processes").toBe(0);
	expect(out.after, "the stale writer's own memory converges to the wiped roster").toBe(0);
});

it("team clear: a corrupt or unreadable stamp degrades to 0 instead of blocking the clear", () => {
	const { dir, paths } = freshProject("roster-clear-corrupt");
	seedRoster(paths, ["alice"]);
	wipeStewardState(dir);
	writeFileSync(rosterStampFile(dir), "not json", "utf8");
	expect(rosterStampRevision(dir), "a corrupt stamp reads as 0, never throws").toBe(0);
	expect(wipeStewardState(dir).removed.length, "the clear itself still works with a broken stamp").toBe(0);
	expect(rosterStampRevision(dir), "and it repairs the stamp on the next clear").toBeGreaterThan(0);
});

it("team clear: the watermark is published before the roster is removed (a failed delete cannot leave the old watermark)", () => {
	const { dir, paths } = freshProject("roster-clear-stamp-order");
	seedRoster(paths, ["alice"]);
	const before = loadTeam(paths).revision ?? 0;
	// Block the recursive delete: without write permission on the team directory rmSync cannot unlink its entries.
	chmodSync(paths.root, 0o500);
	try {
		expect(() => wipeStewardState(dir), "the wipe fails while the roster cannot be removed").toThrow();
	} finally {
		chmodSync(paths.root, 0o700);
	}
	expect(existsSync(paths.team), "the roster survived the failed removal").toBe(true);
	expect(rosterStampRevision(dir), "the watermark was already published before the removal started").toBeGreaterThan(before);
});

it("team delete: the watermark is published before the named team directory is removed", () => {
	const { dir } = freshProject("roster-delete-stamp-order");
	const alpha = createTeamDir(dir, "alpha");
	seedRoster(alpha, ["alice", "bob"]);
	chmodSync(alpha.root, 0o500);
	try {
		expect(() => deleteTeamState(dir, "alpha"), "the delete fails while the roster cannot be removed").toThrow();
	} finally {
		chmodSync(alpha.root, 0o700);
	}
	expect(existsSync(alpha.team), "the roster survived the failed removal").toBe(true);
	expect(rosterStampRevision(dir, "alpha"), "the watermark was already published before the removal started").toBeGreaterThan(0);
});

it("team clear: a loadTeam() racing inside the stamp-before-delete window cannot resurrect the roster", () => {
	const { dir, paths } = freshProject("roster-clear-window");
	seedRoster(paths, ["alice", "bob"]);
	const revisionBefore = loadTeam(paths).revision ?? 0;
	// Reproduce the in-flight window: the pre-delete watermark R+1 is on disk while team.json still exists.
	const stampFile = rosterStampFile(dir);
	mkdirSync(dirname(stampFile), { recursive: true });
	writeFileSync(stampFile, `${JSON.stringify({ revision: revisionBefore + 1, clearedAt: "2026-12-16T00:00:00.000Z" })}\n`, "utf8");
	const windowSnapshot = loadTeam(paths);
	expect(Object.keys(windowSnapshot.members).length, "the concurrent load still sees the old roster").toBe(2);
	expect(windowSnapshot.revision, "a non-empty roster must not inherit the watermark while a wipe is in flight").toBe(revisionBefore);

	// The wipe completes: the roster is removed and the watermark advances past the in-flight R+1.
	wipeStewardState(dir);
	expect(existsSync(paths.team), "the roster is gone after the wipe").toBe(false);
	expect(rosterStampRevision(dir), "the final watermark dominates the in-flight one").toBeGreaterThan(revisionBefore + 1);

	// The in-window session now saves its snapshot: the wipe must win and the roster must stay empty.
	saveTeam(paths, windowSnapshot);
	expect(Object.keys(loadTeam(paths).members), "the in-window snapshot must never resurrect the wiped roster").toStrictEqual([]);
	expect(Object.keys(windowSnapshot.members), "the losing caller converges to the emptied roster").toStrictEqual([]);
});

it("team delete: a loadTeam() racing inside the stamp-before-delete window cannot resurrect a deleted team", () => {
	const { dir } = freshProject("roster-delete-window");
	const alpha = createTeamDir(dir, "alpha");
	seedRoster(alpha, ["alice", "bob"]);
	const revisionBefore = loadTeam(alpha).revision ?? 0;
	const stampFile = rosterStampFile(dir, "alpha");
	mkdirSync(dirname(stampFile), { recursive: true });
	writeFileSync(stampFile, `${JSON.stringify({ revision: revisionBefore + 1, clearedAt: "2026-12-16T00:00:00.000Z" })}\n`, "utf8");
	const windowSnapshot = loadTeam(alpha);
	expect(Object.keys(windowSnapshot.members).length, "the concurrent load still sees the old roster").toBe(2);
	expect(windowSnapshot.revision, "a non-empty roster must not inherit the watermark while a delete is in flight").toBe(revisionBefore);

	deleteTeamState(dir, "alpha");
	expect(rosterStampRevision(dir, "alpha"), "the final watermark dominates the in-flight one").toBeGreaterThan(revisionBefore + 1);

	saveTeam(alpha, windowSnapshot);
	expect(Object.keys(loadTeam(alpha).members), "the in-window snapshot must never resurrect a deleted roster").toStrictEqual([]);
});
