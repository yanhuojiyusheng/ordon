import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	departmentWorktreePath,
	isSafeMemberDirName,
	MemberPathEscapeError,
	memberDeliverableFile,
	memberDir,
	memberDirName,
	memberDirOf,
	memberSessionFile,
	memberWorktreePath,
	notesFile,
	reportFile,
	sessionFile,
	statusFile,
	ordonPaths,
	wipeOrdonState,
	worktreeArtifacts,
} from "../../src/project/paths.ts";
import {
	inferWorktreeProjectRoot,
	stabilizeMemberSystemPromptOptions,
} from "../../src/rack/member-cwd.ts";
import { ensureDirs, fireMembers, getStatus, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { StatusTracker } from "../../src/workflow/status.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import {
	createWorktree,
	departmentWorktreeId,
	removeWorktree,
	loadWorktrees,
	pruneStaleWorktreeArtifactsDetailed,
	worktreePath,
} from "../../src/workflow/worktree.ts";
import { freshTemplateRepo } from "../helpers/fixture.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshGitDir(tag: string): string {
	const dir = freshTemplateRepo(`layout-${tag}`, { files: { "README.md": "hello\n" }, userName: "Test", userEmail: "test@example.com" });
	tmpDirs.push(dir);
	return dir;
}

it("member-dir layout: uses <codename>-<name> (deduplicated when matching name) and appends -g<N> for generation 2+", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-paths-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	const cjkDept = "\u7814\u53d1\u4fee\u590d";
	const cjkCodename = "\u5c0f\u9ea6";

	expect(memberDirName("lin", 1)).toBe("lin");
	expect(memberDirName("lin", 1, "Lin")).toBe("lin");
	expect(memberDirName("lin", 2)).toBe("lin-g2");
	expect(memberDirName("lin", 3)).toBe("lin-g3");
	expect(memberDirName("fresh-review", 1, cjkCodename)).toBe(`${cjkCodename}-fresh-review`);
	expect(memberDirName("fresh-review", 2, cjkCodename)).toBe(`${cjkCodename}-fresh-review-g2`);
	expect(memberDirName("w1", 1, "A/B:C *?")).toBe("A-B-C-w1");
	// 4-part layout: <department>-<role>-<codename>-<name> (empty department omitted, matching codename deduplicated)
	expect(memberDirName("fix-two", 1, cjkCodename, { department: cjkDept, role: "worker" })).toBe(
		`${cjkDept}-worker-${cjkCodename}-fix-two`,
	);
	expect(memberDirName("fix-two", 2, cjkCodename, { department: cjkDept, role: "worker" })).toBe(
		`${cjkDept}-worker-${cjkCodename}-fix-two-g2`,
	);
	expect(memberDirName("fresh-review", 1, cjkCodename, { department: "", role: "explorer" })).toBe(
		`explorer-${cjkCodename}-fresh-review`,
	);
	expect(memberDirName("lin", 1, "Lin", { department: "eng", role: "manager" })).toBe("eng-manager-lin");
	expect(memberDirName("lin", 1, "Lin", { department: "", role: "worker" })).toBe("worker-lin");

	expect(memberDir(paths, "lin", 1)).toBe(join(paths.members, "lin"));
	expect(memberDir(paths, "lin", 2)).toBe(join(paths.members, "lin-g2"));
	expect(sessionFile(paths, "lin", 1)).toBe(join(paths.members, "lin", "session.jsonl"));
	expect(sessionFile(paths, "lin", 2)).toBe(join(paths.members, "lin-g2", "session.jsonl"));
	expect(statusFile(paths, "lin", 1)).toBe(join(paths.members, "lin", "status.json"));
	expect(statusFile(paths, "lin", 2)).toBe(join(paths.members, "lin-g2", "status.json"));
	expect(notesFile(paths, "lin", 1)).toBe(join(paths.members, "lin", "notes.md"));
	expect(notesFile(paths, "lin", 2)).toBe(join(paths.members, "lin-g2", "notes.md"));
	expect(memberWorktreePath(paths, "lin", "t-1", 1)).toBe(join(paths.members, "lin", "worktrees", "t-1"));
	expect(memberWorktreePath(paths, "lin", "t-2", 2)).toBe(join(paths.members, "lin-g2", "worktrees", "t-2"));
	expect(memberDeliverableFile(paths, "lin", "t-1", 1, 1)).toBe(join(paths.members, "lin", "deliverables", "t-1.v1.md"));
	expect(memberDeliverableFile(paths, "lin", "t-1", 2, 2)).toBe(join(paths.members, "lin-g2", "deliverables", "t-1.v2.md"));
	expect(reportFile(paths, "t-1", "lin", 2)).toBe(join(paths.members, "lin-g2", "deliverables", "t-1.md"));
	expect(reportFile(paths, "t-root", "boss")).toBe(join(paths.root, "deliverables", "t-root.md"));
	expect(departmentWorktreePath(paths, "dept-eng")).toBe(join(paths.departments, "dept-eng", "worktree"));
});

it("member-dir layout: fire keeps historical session/deliverables untouched, and rehire isolates generation 2 into members/<codename>-<name>-g2/", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-rehire-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const gen1 = hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);
	expect(gen1.sessionFile).toBe(join(paths.members, "worker-lin", "session.jsonl"));

	const gen1Deliverable = memberDeliverableFile(paths, "lin", "t-old", 1, 1, gen1.sessionFile);
	mkdirSync(join(paths.members, "worker-lin", "deliverables"), { recursive: true });
	writeFileSync(gen1.sessionFile, '{"type":"session","gen":1}\n', "utf8");
	writeFileSync(gen1Deliverable, "# Deliverable v1\n", "utf8");
	writeFileSync(statusFile(paths, "lin", 1, gen1.sessionFile), '{"name":"lin","state":"idle"}\n', "utf8");

	fireMembers(team, paths, ["lin"]);
	expect(readFileSync(gen1.sessionFile, "utf8")).toContain('"gen":1');
	expect(readFileSync(gen1Deliverable, "utf8")).toContain("# Deliverable v1");
	expect(readFileSync(statusFile(paths, "lin", 1, gen1.sessionFile), "utf8")).toBe("");

	const gen2 = hireMembers(team, paths, [{ name: "lin", codename: "Lin2", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);
	expect(gen2.generation).toBe(2);
	expect(gen2.sessionFile).toBe(join(paths.members, "worker-Lin2-lin-g2", "session.jsonl"));
	expect(memberDirOf(paths, gen2)).toBe(join(paths.members, "worker-Lin2-lin-g2"));
	expect(statusFile(paths, "lin", 2)).toBe(join(paths.members, "worker-Lin2-lin-g2", "status.json"));
});

it("member-dir layout: a retired codename dir never hands its session/deliverables to a new member whose name spells the same string", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-collision-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const old = hireMembers(team, paths, [{ name: "a", codename: "B-C", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);
	const oldDir = join(paths.members, "worker-B-C-a");
	const oldDeliverable = memberDeliverableFile(paths, "a", "t-old", 1, 1, old.sessionFile);
	mkdirSync(join(oldDir, "deliverables"), { recursive: true });
	writeFileSync(old.sessionFile, '{"type":"session","gen":1}\n', "utf8");
	writeFileSync(oldDeliverable, "# Old deliverable\n", "utf8");

	fireMembers(team, paths, ["a"]);
	// Simulate a retirement long past the recall window: only `retired["a"]` survives, its old codename is gone from the roster.
	team.recalls = undefined;
	saveTeam(paths, team);

	const fresh = hireMembers(team, paths, [{ name: "B-C-a", codename: "B-C-a", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);
	expect(fresh.generation).toBe(1);
	expect(fresh.sessionFile).toBe(join(paths.members, "worker-B-C-a--g1", "session.jsonl"));
	expect(fresh.sessionFile).not.toBe(join(oldDir, "session.jsonl"));
	expect(readFileSync(old.sessionFile, "utf8"))
		.toContain('"gen":1');
	expect(readFileSync(oldDeliverable, "utf8"))
		.toContain("# Old deliverable");
	expect(statusFile(paths, "B-C-a", 1, fresh.sessionFile)).toBe(join(paths.members, "worker-B-C-a--g1", "status.json"));
	expect(memberDeliverableFile(paths, "B-C-a", "t-new", 1, 1, fresh.sessionFile)).toBe(
		join(paths.members, "worker-B-C-a--g1", "deliverables", "t-new.v1.md"),
	);
});

it("member-dir layout: a pre-fix roster that recorded a retired collision directory does not inherit its session or deliverables", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-prefix-roster-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const oldDir = join(paths.members, "B-C-a");
	mkdirSync(join(oldDir, "deliverables"), { recursive: true });
	writeFileSync(join(oldDir, "session.jsonl"), '{"type":"session","gen":1}\n', "utf8");
	writeFileSync(join(oldDir, "deliverables", "t-old.v1.md"), "# Old deliverable\n", "utf8");
	// A roster written before the retirement check existed: the new member was already pointed at the old identity's dir.
	// The tombstones/hiredAt pair is the explicit record that the retired identity was fired before this member was hired.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { "B-C-a": { name: "B-C-a", codename: "B-C-a", role: "worker", department: "", generation: 1, hiredAt: "2025-02-01T00:00:00.000Z", sessionFile: "members/B-C-a/session.jsonl" } },
			retired: { a: 1 },
			tombstones: { a: Date.parse("2025-01-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const fresh = team.members["B-C-a"]!;
	expect(fresh.sessionFile, "an unowned retired-collision record must yield to the canonical fallback").toBe(
		join(paths.members, "worker-B-C-a--g1", "session.jsonl"),
	);
	expect(warnings.join("\n"), "the refusal must be observable").toContain("retired identity");
	expect(readFileSync(join(oldDir, "session.jsonl"), "utf8"), "the old session stays untouched").toContain('"gen":1');
	expect(readFileSync(join(oldDir, "deliverables", "t-old.v1.md"), "utf8"), "the old deliverable stays untouched").toContain("# Old deliverable");
	expect(statusFile(paths, "B-C-a", 1, fresh.sessionFile)).toBe(join(paths.members, "worker-B-C-a--g1", "status.json"));
	expect(memberDeliverableFile(paths, "B-C-a", "t-new", 1, 1, fresh.sessionFile)).toBe(
		join(paths.members, "worker-B-C-a--g1", "deliverables", "t-new.v1.md"),
	);
});

it("member-dir layout: a legitimate directory that merely ends in a retired name is kept, and so is one without a collision record", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-stem-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const keepDir = join(paths.members, "check-lin");
	mkdirSync(join(keepDir, "deliverables"), { recursive: true });
	writeFileSync(join(keepDir, "session.jsonl"), '{"type":"session","gen":1}\n', "utf8");
	writeFileSync(join(keepDir, "notes.md"), "# my notes\n", "utf8");
	writeFileSync(join(keepDir, "deliverables", "t-old.v1.md"), "# Old deliverable\n", "utf8");
	// `lin` retired AFTER `check-lin` was hired, so the directory cannot be the retired identity's own: the suffix
	// match alone must not discard it.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { "check-lin": { name: "check-lin", codename: "check-lin", role: "worker", department: "", generation: 1, hiredAt: "2025-01-01T00:00:00.000Z", sessionFile: "members/check-lin/session.jsonl" } },
			retired: { lin: 1 },
			tombstones: { lin: Date.parse("2025-03-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const fresh = team.members["check-lin"]!;
	expect(fresh.sessionFile, "the legitimate pre-v2 directory is adopted").toBe(join(keepDir, "session.jsonl"));
	expect(warnings.join("\n"), "no retired-identity refusal is recorded").not.toContain("retired identity");
	expect(notesFile(paths, "check-lin", 1, fresh.sessionFile)).toBe(join(keepDir, "notes.md"));
	expect(statusFile(paths, "check-lin", 1, fresh.sessionFile)).toBe(join(keepDir, "status.json"));
	expect(memberDeliverableFile(paths, "check-lin", "t-new", 1, 1, fresh.sessionFile)).toBe(
		join(keepDir, "deliverables", "t-new.v1.md"),
	);
});

it("member-dir layout: a legacy `<codename>-<name>` directory ending in an earlier-retired name stays pinned with its history", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-legacy-dir-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const ownDir = join(paths.members, "Ada-check-lin");
	mkdirSync(join(ownDir, "deliverables"), { recursive: true });
	writeFileSync(join(ownDir, "session.jsonl"), '{"type":"session","id":"ada"}\n', "utf8");
	writeFileSync(join(ownDir, "notes.md"), "# ada notes\n", "utf8");
	writeFileSync(join(ownDir, "deliverables", "t-old.v1.md"), "# Ada deliverable\n", "utf8");
	// Original pre-4-part reproduction: `lin` was tombstoned BEFORE `check-lin` (codename `Ada`) was hired, yet
	// `Ada-check-lin` is this member's own legacy `<codename>-<name>` directory, not a retired identity's folder.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { "check-lin": { name: "check-lin", codename: "Ada", role: "worker", department: "", generation: 1, hiredAt: "2025-02-01T00:00:00.000Z", sessionFile: "members/Ada-check-lin/session.jsonl" } },
			retired: { lin: 1 },
			tombstones: { lin: Date.parse("2025-01-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const member = team.members["check-lin"]!;
	expect(member.sessionFile, "the member's own legacy codename+name directory must stay pinned").toBe(
		join(ownDir, "session.jsonl"),
	);
	expect(warnings.join("\n"), "no retired-identity refusal is recorded").not.toContain("retired identity");
	expect(notesFile(paths, "check-lin", 1, member.sessionFile)).toBe(join(ownDir, "notes.md"));
	expect(statusFile(paths, "check-lin", 1, member.sessionFile)).toBe(join(ownDir, "status.json"));
	expect(memberDeliverableFile(paths, "check-lin", "t-old", 1, 1, member.sessionFile)).toBe(
		join(ownDir, "deliverables", "t-old.v1.md"),
	);
	expect(readFileSync(join(ownDir, "notes.md"), "utf8"), "the old notes stay untouched").toContain("# ada notes");

	// The same legacy layout's `--g<N>` collision fallback is also the member's own generated directory.
	const fallbackRecorded = join(paths.members, "Ada-check-lin--g1", "session.jsonl");
	const fallbackWarnings: string[] = [];
	expect(
		memberSessionFile(paths, team, "check-lin", 1, fallbackRecorded, fallbackWarnings, "Ada", { department: "", role: "worker" }),
	).toBe(fallbackRecorded);
	expect(fallbackWarnings.join("\n"), "no retired-identity refusal is recorded for the legacy fallback").not.toContain(
		"retired identity",
	);
});

it("member-dir layout: a current 4-segment directory ending in an earlier-retired name stays pinned with its history", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-own-dir-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const ownDir = join(paths.members, "worker-Ada-check-lin");
	mkdirSync(join(ownDir, "deliverables"), { recursive: true });
	writeFileSync(join(ownDir, "session.jsonl"), '{"type":"session","id":"ada"}\n', "utf8");
	writeFileSync(join(ownDir, "notes.md"), "# ada notes\n", "utf8");
	writeFileSync(join(ownDir, "deliverables", "t-old.v1.md"), "# Ada deliverable\n", "utf8");
	// `lin` was tombstoned BEFORE `Ada-check-lin` was hired, but `worker-Ada-check-lin` is the new member's own
	// generated directory: the trailing `-lin` comes from its own name, not from a retired identity's folder.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: { "Ada-check-lin": { name: "Ada-check-lin", codename: "Ada-check-lin", role: "worker", department: "", generation: 1, hiredAt: "2025-02-01T00:00:00.000Z", sessionFile: "members/worker-Ada-check-lin/session.jsonl" } },
			retired: { lin: 1 },
			tombstones: { lin: Date.parse("2025-01-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const member = team.members["Ada-check-lin"]!;
	expect(member.sessionFile, "the member's own generated directory must stay pinned").toBe(
		join(ownDir, "session.jsonl"),
	);
	expect(warnings.join("\n"), "no retired-identity refusal is recorded").not.toContain("retired identity");
	expect(notesFile(paths, "Ada-check-lin", 1, member.sessionFile)).toBe(join(ownDir, "notes.md"));
	expect(statusFile(paths, "Ada-check-lin", 1, member.sessionFile)).toBe(join(ownDir, "status.json"));
	expect(memberDeliverableFile(paths, "Ada-check-lin", "t-old", 1, 1, member.sessionFile)).toBe(
		join(ownDir, "deliverables", "t-old.v1.md"),
	);
	expect(readFileSync(join(ownDir, "notes.md"), "utf8"), "the old notes stay untouched").toContain("# ada notes");
});

it("member-dir layout: a retired generation suffix with leading zeros is not treated as the canonical generation", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-leading-zero-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const paddedDir = join(paths.members, "alice-g02");
	const canonicalRetiredDir = join(paths.members, "alice-g2");
	mkdirSync(paddedDir, { recursive: true });
	mkdirSync(canonicalRetiredDir, { recursive: true });
	writeFileSync(join(paddedDir, "session.jsonl"), '{"type":"session","id":"bob"}\n', "utf8");
	writeFileSync(join(canonicalRetiredDir, "session.jsonl"), '{"type":"session","id":"carol"}\n', "utf8");
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				bob: {
					name: "bob",
					codename: "Robert",
					role: "worker",
					department: "",
					generation: 1,
					hiredAt: "2025-02-01T00:00:00.000Z",
					sessionFile: "members/alice-g02/session.jsonl",
				},
				carol: {
					name: "carol",
					codename: "Caroline",
					role: "worker",
					department: "",
					generation: 1,
					hiredAt: "2025-02-01T00:00:00.000Z",
					sessionFile: "members/alice-g2/session.jsonl",
				},
			},
			retired: { alice: 2 },
			tombstones: { alice: Date.parse("2025-01-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	expect(team.members.bob?.sessionFile, "`alice-g02` is not the canonical `alice-g2` generation stem").toBe(
		join(paddedDir, "session.jsonl"),
	);
	expect(team.members.carol?.sessionFile, "canonical `alice-g2` must still be rejected as a retired directory").toBe(
		join(paths.members, "worker-Caroline-carol", "session.jsonl"),
	);
	expect(warnings.join("\n"), "only the canonical retired suffix triggers the refusal").toContain("retired identity");
	expect(warnings.join("\n")).not.toContain('member "bob"');
	expect(memberDir(paths, "bob", 1)).toBe(paddedDir);
	expect(memberDir(paths, "carol", 1)).toBe(join(paths.members, "worker-Caroline-carol"));
});

it("member-dir layout: an over-long `<codename>-<name>` directory is capped, and a recorded pre-cap directory still anchors status/notes/deliverables", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-long-name-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const longName = "L".repeat(100);
	const longCodename = "C".repeat(48);

	// A colliding pre-cap identity made the session land in the `--g2` fallback dir while status/notes fell back to the
	// uncapped primary dir; both must now resolve to the same directory.
	const preCapPrimary = `${longCodename}-${longName}-g2`;
	const owners = { members: { [preCapPrimary]: { name: preCapPrimary, generation: 1 } } };
	const session = memberSessionFile(paths, owners, longName, 2, undefined, undefined, longCodename);
	const dirName = basename(dirname(session));
	expect(isSafeMemberDirName(dirName)).toBe(true);
	expect(statusFile(paths, longName, 2, session)).toBe(join(paths.members, dirName, "status.json"));
	expect(notesFile(paths, longName, 2, session)).toBe(join(paths.members, dirName, "notes.md"));
	expect(memberDeliverableFile(paths, longName, "t-long", 1, 2, session)).toBe(
		join(paths.members, dirName, "deliverables", "t-long.v1.md"),
	);
});

it("member-dir layout: a pre-cap over-long directory already recorded in the roster keeps its status/notes/deliverables next to the old session", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-legacy-long-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const longName = "L".repeat(128);
	const legacyDir = join(paths.members, `B-${longName}`);
	const recorded = join(legacyDir, "session.jsonl");
	mkdirSync(join(legacyDir, "deliverables"), { recursive: true });
	writeFileSync(recorded, '{"type":"session","gen":1}\n', "utf8");

	expect(isSafeMemberDirName(basename(legacyDir))).toBe(false);
	expect(statusFile(paths, longName, 1, recorded)).toBe(join(legacyDir, "status.json"));
	expect(notesFile(paths, longName, 1, recorded)).toBe(join(legacyDir, "notes.md"));
	expect(memberDeliverableFile(paths, longName, "t-old", 1, 1, recorded)).toBe(join(legacyDir, "deliverables", "t-old.v1.md"));
});

it("member-dir layout: a member name ending in digits keeps its over-long gen-1 directory for status/notes/deliverables", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-digit-name-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const longName = `${"L".repeat(127)}7`;
	const legacyDir = join(paths.members, `B-${longName}`);
	const recorded = join(legacyDir, "session.jsonl");
	mkdirSync(join(legacyDir, "deliverables"), { recursive: true });
	writeFileSync(recorded, '{"type":"session","gen":1}\n', "utf8");

	expect(isSafeMemberDirName(basename(legacyDir)), "precondition: the pre-cap directory is over the safe length").toBe(false);
	expect(statusFile(paths, longName, 1, recorded), "a trailing digit must not be mistaken for a generation suffix").toBe(
		join(legacyDir, "status.json"),
	);
	expect(notesFile(paths, longName, 1, recorded)).toBe(join(legacyDir, "notes.md"));
	expect(memberDeliverableFile(paths, longName, "t-old", 1, 1, recorded)).toBe(join(legacyDir, "deliverables", "t-old.v1.md"));
});

it("member-dir layout: CJK dept-role-codename-id folder works end-to-end across session, notes, deliverable, and git worktree", () => {
	const dir = freshGitDir("cjk-dir");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const cjkDept = "\u8d28\u91cf\u5ba1\u67e5";
	const cjkCodename = "\u5c0f\u9ea6";
	const expectedFolder = `${cjkDept}-explorer-${cjkCodename}-fresh-review`;
	const hired = hireMembers(team, paths, [
		{ name: "fresh-review", codename: cjkCodename, role: "explorer", department: cjkDept },
	])[0]!;
	saveTeam(paths, team);

	expect(hired.sessionFile).toBe(join(paths.members, expectedFolder, "session.jsonl"));
	expect(memberDirOf(paths, hired)).toBe(join(paths.members, expectedFolder));
	expect(notesFile(paths, "fresh-review", 1)).toBe(join(paths.members, expectedFolder, "notes.md"));
	expect(memberDeliverableFile(paths, "fresh-review", "t-cjk", 1, 1)).toBe(
		join(paths.members, expectedFolder, "deliverables", "t-cjk.v1.md"),
	);

	const wt = createWorktree({
		root: dir,
		taskId: "t-cjk-wt",
		owner: "fresh-review",
		ownerGeneration: 1,
		ownerSessionFile: hired.sessionFile,
	});
	expect(wt.path).toBe(join(paths.members, expectedFolder, "worktrees", "t-cjk-wt"));
	expect(existsSync(wt.path)).toBe(true);
	expect(inferWorktreeProjectRoot(wt.path)).toBe(dir);
	expect(removeWorktree(wt).ok).toBe(true);
});

it("worktree layout: task worktrees land under members/<dir>/worktrees/<taskId>, department worktrees land under departments/<deptId>/worktree, and artifacts/drop/wipe track both", () => {
	const dir = freshGitDir("wt");
	const paths = ordonPaths(dir);
	ensureDirs(paths);

	const deptId = departmentWorktreeId("eng");
	const deptWt = createWorktree({
		root: dir,
		taskId: deptId,
		kind: "department",
		department: "eng",
	});
	expect(deptWt.path).toBe(join(paths.departments, deptId, "worktree"));
	expect(existsSync(deptWt.path)).toBe(true);

	const taskWt = createWorktree({
		root: dir,
		taskId: "t-member-wt",
		owner: "lin",
		ownerGeneration: 2,
		department: "eng",
		baseDir: deptWt.path,
		parentTaskId: deptWt.taskId,
	});
	expect(taskWt.path).toBe(join(paths.members, "lin-g2", "worktrees", "t-member-wt"));
	expect(existsSync(taskWt.path)).toBe(true);

	const loaded = loadWorktrees(dir);
	expect(loaded.map((r) => r.taskId).sort()).toEqual([deptId, "t-member-wt"].sort());
	expect(loaded.find((r) => r.taskId === deptId)?.path).toBe(deptWt.path);
	expect(loaded.find((r) => r.taskId === "t-member-wt")?.path).toBe(taskWt.path);

	const artifacts = worktreeArtifacts(dir);
	expect(artifacts.some((p) => p.includes(join("members", "lin-g2", "worktrees", "t-member-wt")))).toBe(true);
	expect(artifacts.some((p) => p.includes(join("departments", deptId, "worktree")))).toBe(true);
	expect(() => wipeOrdonState(dir)).toThrow(/Accept or drop the pending worktrees first/);

	expect(removeWorktree(taskWt).ok).toBe(true);
	expect(removeWorktree(deptWt).ok).toBe(true);
	expect(pruneStaleWorktreeArtifactsDetailed(dir).probeFailures).toEqual([]);
	expect(worktreeArtifacts(dir)).toEqual([]);
	expect(() => wipeOrdonState(dir)).not.toThrow();
});

it("member-cwd & collision disambiguation: inferWorktreeProjectRoot handles per-member/department worktrees, and disambiguated members--gN isolates all assets + analyze-tokens", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-collision-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);

	// 1) inferWorktreeProjectRoot + stabilizeMemberSystemPromptOptions across all worktree shapes
	const memberWt = join(paths.members, "w1-g2", "worktrees", "t-1");
	const deptWt = join(paths.departments, "dept-eng", "worktree");
	expect(inferWorktreeProjectRoot(memberWt)).toBe(dir);
	expect(inferWorktreeProjectRoot(deptWt)).toBe(dir);

	for (const wtDir of [memberWt, deptWt]) {
		const opts = {
			cwd: wtDir,
			contextFiles: [{ path: join(dir, "AGENTS.md"), content: "# rules" }],
		};
		stabilizeMemberSystemPromptOptions(opts, wtDir, dir);
		expect(opts.cwd).toBe("");
		expect(opts.contextFiles[0]?.path).toBe("AGENTS.md");
	}

	// 2) Collision disambiguation: `w1-g2` (gen 1, matching codename) occupies `members/worker-w1-g2/`, then `w1` rehired at gen 2 (matching codename) gets `members/worker-w1--g2/`
	const team = loadTeam(paths);
	const first = hireMembers(team, paths, [
		{ name: "w1-g2", codename: "w1-g2", role: "worker", department: "" },
		{ name: "w1", codename: "w1", role: "worker", department: "" },
	]);
	expect(first[0]?.sessionFile).toBe(join(paths.members, "worker-w1-g2", "session.jsonl"));
	fireMembers(team, paths, ["w1"]);
	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "w1", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);

	expect(rehired.generation).toBe(2);
	expect(rehired.sessionFile).toBe(join(paths.members, "worker-w1--g2", "session.jsonl"));
	expect(memberDirOf(paths, rehired)).toBe(join(paths.members, "worker-w1--g2"));
	expect(statusFile(paths, "w1", 2, rehired.sessionFile)).toBe(join(paths.members, "worker-w1--g2", "status.json"));
	expect(notesFile(paths, "w1", 2, rehired.sessionFile)).toBe(join(paths.members, "worker-w1--g2", "notes.md"));
	expect(memberDeliverableFile(paths, "w1", "t-9", 1, 2, rehired.sessionFile)).toBe(
		join(paths.members, "worker-w1--g2", "deliverables", "t-9.v1.md"),
	);
	expect(reportFile(paths, "t-9", "w1", 2, rehired.sessionFile)).toBe(
		join(paths.members, "worker-w1--g2", "deliverables", "t-9.md"),
	);
	expect(
		worktreePath(dir, "t-9", "default", {
			owner: "w1",
			ownerGeneration: 2,
			ownerSessionFile: rehired.sessionFile,
		}),
	).toBe(join(paths.members, "worker-w1--g2", "worktrees", "t-9"));

	// StatusTracker & OrdonRuntime notes do not clobber `w1-g2`'s files
	setStatus(paths, { name: "w1-g2", state: "idle", lastEventAt: 100 }, 1, first[0]!.sessionFile);
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.hydrate();
	tracker.setPlan("w1", { done: 1, total: 2 });
	expect(getStatus(paths, "w1", 2, rehired.sessionFile)?.planTotal).toBe(2);
	expect(getStatus(paths, "w1-g2", 1, first[0]!.sessionFile)?.planTotal).toBeUndefined();

	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-collision",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "disambiguated task output" });
	try {
		rt.start();
		rt.prependNotes("w1", "only for disambiguated w1");
		expect(rt.readNotes("w1")).toContain("only for disambiguated w1");
		expect(rt.readNotes("w1-g2")).toBeUndefined();

		// createTask + finishTask for disambiguated `w1` (gen 2) must land in `members/worker-w1--g2/deliverables/`, never `members/worker-w1-g2/deliverables/`
		const created = await rt.createTask("w1", "Run task in disambiguated directory");
		expect(created.reportPath).toBe(join(paths.members, "worker-w1--g2", "deliverables", `${created.taskId}.md`));
		await rt.settlePending(3000);
		const fin = await rt.finishTask("boss", created.taskId, { outcome: "done" });
		expect(fin.ok).toBe(true);
		expect(existsSync(created.reportPath)).toBe(true);
		expect(readFileSync(created.reportPath, "utf8")).toContain(join("members", "worker-w1--g2", "session.jsonl"));
		expect(existsSync(join(paths.members, "worker-w1-g2", "deliverables"))).toBe(false);
	} finally {
		await rt.stopAndWait();
	}

	// 3) Offline token analyzer resolves `members/<dir>/session.jsonl` to the real member (never misattributing `session.jsonl` to `boss`), skips `worktrees/`, and keeps `worker-w1-g2` vs `worker-w1--g2` distinct even when copied elsewhere (`byDirName` fallback)
	mkdirSync(join(paths.members, "worker-w1-g2"), { recursive: true });
	writeFileSync(
		first[0]!.sessionFile,
		[
			JSON.stringify({ type: "session", id: "s-w1-g2", cwd: dir }),
			JSON.stringify({ type: "message", timestamp: 1000, message: { role: "user", content: "[from boss]\nTask for Alpha" } }),
			JSON.stringify({
				type: "message",
				timestamp: 1500,
				message: {
					role: "assistant",
					model: "gpt-test",
					provider: "openai",
					content: [{ type: "text", text: "alpha ok" }],
					usage: { input: 160, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 200, cost: { total: 0.02 } },
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	mkdirSync(join(paths.members, "worker-w1--g2", "worktrees", "t-noise"), { recursive: true });
	writeFileSync(
		rehired.sessionFile,
		[
			JSON.stringify({ type: "session", id: "s-w1", cwd: dir }),
			JSON.stringify({ type: "message", timestamp: 1000, message: { role: "user", content: "[from boss]\nNew task t-1" } }),
			JSON.stringify({
				type: "message",
				timestamp: 2000,
				message: {
					role: "assistant",
					model: "gpt-test",
					provider: "openai",
					content: [{ type: "text", text: "ok" }],
					usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } },
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	// Noise jsonl inside a member worktree must be ignored
	writeFileSync(
		join(paths.members, "worker-w1--g2", "worktrees", "t-noise", "fixture.jsonl"),
		`${JSON.stringify({
			type: "message",
			timestamp: 3000,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "noise" }],
				usage: { input: 9999, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10000, cost: { total: 9.99 } },
			},
		})}\n`,
		"utf8",
	);
	const copiedSessionsDir = mkdtempSync(join(tmpdir(), "ordon-copied-members-"));
	tmpDirs.push(copiedSessionsDir);
	cpSync(paths.members, copiedSessionsDir, { recursive: true });
	const analyzedRaw = execFileSync(
		process.execPath,
		[join(process.cwd(), "scripts", "analyze-tokens.mjs"), "--cwd", dir, "--sessions", copiedSessionsDir, "--json"],
		{ encoding: "utf8" },
	);
	const analyzed = JSON.parse(analyzedRaw) as {
		source: string;
		summary: {
			byAgent: Array<{ name: string; codename: string; turns: number; usage: { total: number } }>;
		};
	};
	expect(analyzed.source).toContain("2 files");
	expect(analyzed.summary.byAgent).toHaveLength(2);
	expect(analyzed.summary.byAgent.find((a) => a.name === "w1-g2")).toMatchObject({
		name: "w1-g2",
		codename: "w1-g2",
		turns: 1,
		usage: { total: 200 },
	});
	expect(analyzed.summary.byAgent.find((a) => a.name === "w1")).toMatchObject({
		name: "w1",
		codename: "w1",
		turns: 1,
		usage: { total: 150 },
	});
});

it("member-dir layout: newly hired 4-segment members never evict legacy pinned folders on reload (Bob-a and a-g2)", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-legacy-pinned-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const legacyBobDir = join(paths.members, "Bob-a");
	const legacyAg2Dir = join(paths.members, "a-g2");
	mkdirSync(legacyBobDir, { recursive: true });
	mkdirSync(legacyAg2Dir, { recursive: true });
	writeFileSync(join(legacyBobDir, "session.jsonl"), '{"type":"session","id":"legacy-bob"}\n', "utf8");
	writeFileSync(join(legacyAg2Dir, "session.jsonl"), '{"type":"session","id":"legacy-ag2"}\n', "utf8");

	// Pre-upgrade pinned members live in `members/Bob-a/` and `members/a-g2/`; post-upgrade members
	// live in distinct 4-segment folders (`eng-worker-Bob-a` and `eng-worker-a-g2`).
	const team = loadTeam(paths);
	team.members["Bob-a"] = {
		name: "Bob-a",
		codename: "Bob-a",
		role: "worker",
		department: "",
		generation: 1,
		hiredAt: "2026-01-01T00:00:00.000Z",
		sessionFile: join(legacyBobDir, "session.jsonl"),
	};
	team.members["a-g2"] = {
		name: "a-g2",
		codename: "a-g2",
		role: "worker",
		department: "",
		generation: 1,
		hiredAt: "2026-01-01T00:00:00.000Z",
		sessionFile: join(legacyAg2Dir, "session.jsonl"),
	};
	team.members["a"] = {
		name: "a",
		codename: "Bob",
		role: "worker",
		department: "eng",
		generation: 1,
		hiredAt: "2026-02-01T00:00:00.000Z",
		sessionFile: join(paths.members, "eng-worker-Bob-a", "session.jsonl"),
	};
	team.members["a2"] = {
		name: "a2",
		codename: "a2",
		role: "worker",
		department: "eng",
		generation: 2,
		hiredAt: "2026-02-01T00:00:00.000Z",
		sessionFile: join(paths.members, "eng-worker-a2-g2", "session.jsonl"),
	};
	team.members["a2-g2"] = {
		name: "a2-g2",
		codename: "a2-g2",
		role: "worker",
		department: "",
		generation: 1,
		hiredAt: "2026-01-01T00:00:00.000Z",
		sessionFile: join(paths.members, "a2-g2", "session.jsonl"),
	};
	saveTeam(paths, team);

	const reloaded = loadTeam(paths);
	expect(reloaded.members["Bob-a"]?.sessionFile, "legacy Bob-a must stay pinned on reload").toBe(
		join(paths.members, "Bob-a", "session.jsonl"),
	);
	expect(reloaded.members["a"]?.sessionFile, "new eng-worker-Bob-a must stay in its 4-segment dir").toBe(
		join(paths.members, "eng-worker-Bob-a", "session.jsonl"),
	);
	expect(reloaded.members["a2-g2"]?.sessionFile, "legacy a2-g2 must stay pinned when a2 gen 2 lives in eng-worker-a2-g2").toBe(
		join(paths.members, "a2-g2", "session.jsonl"),
	);
	expect(reloaded.members["a2"]?.sessionFile, "new eng-worker-a2-g2 must stay in its 4-segment dir").toBe(
		join(paths.members, "eng-worker-a2-g2", "session.jsonl"),
	);
});

it("member-dir layout: long CJK department + CJK codename + long name stays within Linux 255 UTF-8 bytes and preserves the unique name tail", () => {
	// Use Unicode escapes so the test file stays ASCII-only while exercising real 3-byte UTF-8 CJK characters.
	const longDept = "\u7814\u53d1\u5e73\u53f0".repeat(8); // 32 CJK chars = 96 UTF-8 bytes
	const longCodename = "\u5c0f\u6797\u67b6\u6784".repeat(8); // 32 CJK chars = 96 UTF-8 bytes
	const longName = `worker-${"x".repeat(55)}`; // 62 ASCII chars
	const generated = memberDirName(longName, 2, longCodename, { department: longDept, role: "reviewer" });
	expect(isSafeMemberDirName(generated), `generated name must pass isSafeMemberDirName: ${generated}`).toBe(true);
	expect(generated.length, "UTF-16 length must stay <= 128").toBeLessThanOrEqual(128);
	expect(Buffer.byteLength(generated, "utf8"), "UTF-8 byte length must stay <= 255 for Linux ext4/xfs/tmpfs").toBeLessThanOrEqual(255);
	expect(generated.endsWith(`-${longName}-g2`), `unique name tail must stay intact: ${generated}`).toBe(true);
	// Even extreme 3-byte CJK strings > 255 bytes must be rejected by isSafeMemberDirName directly.
	expect(isSafeMemberDirName("\u4e2d".repeat(90)), "90 CJK chars = 270 UTF-8 bytes must be rejected").toBe(false);
});

it("member-dir layout: a legacy flat sessionFile roster still derives the canonical 4-segment member paths when no recorded session path is passed", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-legacy-flat-roster-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const canonicalDir = join(paths.members, "eng-worker-Ada-w1");
	mkdirSync(join(canonicalDir, "deliverables"), { recursive: true });
	writeFileSync(join(canonicalDir, "session.jsonl"), '{"type":"session","id":"ada"}\n', "utf8");
	writeFileSync(join(canonicalDir, "notes.md"), "# Ada notes\n", "utf8");
	// Pre-2026-12-13 roster on disk: the flat legacy sessionFile is not normalized onto disk yet.
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [{ name: "eng", manager: "", members: [] }],
			members: { w1: { name: "w1", codename: "Ada", role: "worker", department: "eng", generation: 1, sessionFile: "sessions/w1.jsonl" } },
		})}\n`,
		"utf8",
	);

	const team = loadTeam(paths);
	expect(team.members.w1?.sessionFile, "loadTeam normalizes the in-memory session path to the 4-segment directory").toBe(
		join(canonicalDir, "session.jsonl"),
	);
	expect(readFileSync(paths.team, "utf8"), "precondition: the on-disk roster still holds the legacy flat sessionFile").toContain("sessions/w1.jsonl");

	// Callers without a recorded session path (TaskStore v1 lift, status/notes/report derivation) must resolve the same directory.
	expect(memberDir(paths, "w1", 1)).toBe(canonicalDir);
	expect(sessionFile(paths, "w1", 1)).toBe(join(canonicalDir, "session.jsonl"));
	expect(statusFile(paths, "w1", 1)).toBe(join(canonicalDir, "status.json"));
	expect(notesFile(paths, "w1", 1)).toBe(join(canonicalDir, "notes.md"));
	expect(reportFile(paths, "t-1", "w1", 1)).toBe(join(canonicalDir, "deliverables", "t-1.md"));
	expect(memberDeliverableFile(paths, "w1", "t-1", 1, 1)).toBe(join(canonicalDir, "deliverables", "t-1.v1.md"));
	expect(memberDirOf(paths, team.members.w1!), "the in-memory normalized record and disk-derived path must agree").toBe(canonicalDir);

	// An explicit legacy flat path is rejected as a directory anchor and still derives the canonical directory from roster metadata.
	expect(memberDir(paths, "w1", 1, "sessions/w1.jsonl")).toBe(canonicalDir);
	expect(statusFile(paths, "w1", 1, "sessions/w1.jsonl")).toBe(join(canonicalDir, "status.json"));
	// No shadow `members/w1` directory is created or used.
	expect(memberDir(paths, "w1", 1)).not.toBe(join(paths.members, "w1"));
});

it("member-dir layout: legacy default-department aliases normalize like migrateDirect before deriving paths", () => {
	for (const alias of ["general", "\u5168\u5c40", "\u9ed8\u8ba4"]) {
		const dir = mkdtempSync(join(tmpdir(), "ordon-layout-legacy-default-dept-"));
		tmpDirs.push(dir);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		writeFileSync(
			paths.team,
			`${JSON.stringify({
				departments: [{ name: alias, manager: "", members: [] }],
				members: { w1: { name: "w1", codename: "Ada", role: "worker", department: alias, generation: 1, sessionFile: "sessions/w1.jsonl" } },
			})}\n`,
			"utf8",
		);
		const team = loadTeam(paths);
		const expected = join(paths.members, "worker-Ada-w1");
		expect(team.members.w1?.sessionFile, `loadTeam must map the legacy default department ${alias} to boss-direct`).toBe(
			join(expected, "session.jsonl"),
		);
		expect(memberDir(paths, "w1", 1), `derived path for legacy department ${alias} must match the normalized canonical directory`).toBe(expected);
		expect(reportFile(paths, "t-1", "w1", 1)).toBe(join(expected, "deliverables", "t-1.md"));
		expect(statusFile(paths, "w1", 1)).toBe(join(expected, "status.json"));
	}
});

it("member-dir layout: a legacy recall snapshot with a default-department manager mirrors the migrateDirect role downgrade in derived paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-legacy-recall-manager-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const now = Date.now();
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {},
			recalls: [
				{
					name: "gm1",
					member: { name: "gm1", codename: "Olaf", role: "manager", department: "general", generation: 1, sessionFile: "sessions/gm1.jsonl" },
					firedAt: now,
					deadline: now + 30 * 60_000,
					reason: "fire",
				},
			],
		})}\n`,
		"utf8",
	);
	const team = loadTeam(paths);
	const expected = join(paths.members, "worker-Olaf-gm1");
	expect(team.recalls?.[0]?.member.role, "loadTeam demotes a recalled legacy default-department manager to worker").toBe("worker");
	expect(team.recalls?.[0]?.member.sessionFile, "loadTeam normalizes the recall snapshot's session path").toBe(
		join(expected, "session.jsonl"),
	);
	expect(memberDir(paths, "gm1", 1), "derived path for a recall snapshot must follow the downgraded worker role").toBe(expected);
	expect(reportFile(paths, "t-1", "gm1", 1)).toBe(join(expected, "deliverables", "t-1.md"));
	expect(statusFile(paths, "gm1", 1)).toBe(join(expected, "status.json"));
});

it("member-dir layout: legacy missing role and role=boss rosters match loadTeam in derived paths and TaskStore v1 reportPath lift", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-legacy-role-lift-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [{ name: "eng", manager: "", members: [] }],
			members: {
				w1: { name: "w1", codename: "Bo", role: "boss", department: "eng", generation: 1, sessionFile: "sessions/w1.jsonl" },
				w2: { name: "w2", codename: "Ada", department: "eng", generation: 1, sessionFile: "sessions/w2.jsonl" },
				w3: { name: "w3", codename: "Solo", generation: 1, sessionFile: "sessions/w3.jsonl" },
				w4: { name: "w4", codename: "Bad", role: "wizard", department: "eng", generation: 1, sessionFile: "sessions/w4.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const expected = {
		w1: join(paths.members, "eng-worker-Bo-w1"),
		w2: join(paths.members, "eng-worker-Ada-w2"),
		w3: join(paths.members, "worker-Solo-w3"),
	};
	expect(team.members.w1?.sessionFile, "loadTeam downgrades legacy role=boss with the roster metadata").toBe(join(expected.w1, "session.jsonl"));
	expect(team.members.w2?.sessionFile, "loadTeam defaults a missing role to worker").toBe(join(expected.w2, "session.jsonl"));
	expect(team.members.w3?.sessionFile, "loadTeam defaults missing role and department to worker boss-direct").toBe(join(expected.w3, "session.jsonl"));
	expect(team.members.w4, "loadTeam skips an unknown-role roster member").toBeUndefined();
	expect(warnings.find((line) => line.includes('"w1"')) ?? "", "the role=boss downgrade is warned").toMatch(/role "boss"/);
	expect(warnings.find((line) => line.includes('"w2"')) ?? "", "the missing-role default is warned").toMatch(/missing role/);

	expect(memberDir(paths, "w1", 1), "derived path for role=boss must follow the normalized worker role").toBe(expected.w1);
	expect(memberDir(paths, "w2", 1), "derived path for missing role must follow the normalized worker role").toBe(expected.w2);
	expect(memberDir(paths, "w3", 1), "derived path for missing role and department must omit both segments").toBe(expected.w3);
	expect(statusFile(paths, "w1", 1)).toBe(join(expected.w1, "status.json"));
	expect(reportFile(paths, "t-1", "w2", 1)).toBe(join(expected.w2, "deliverables", "t-1.md"));
	expect(memberDir(paths, "w4", 1), "an invalid roster record is skipped like loadTeam and falls back to the deterministic path").toBe(
		join(paths.members, "w4"),
	);

	writeFileSync(
		paths.tasks,
		`${JSON.stringify({
			version: 1,
			tasks: ["w1", "w2", "w3"].map((target, index) => ({
				taskId: `t-lift-${index + 1}`,
				target,
				text: "legacy snapshot body",
				sessionId: "sess-legacy",
				sender: "boss",
				generation: 1,
				acceptedAt: 1,
			})),
		})}\n`,
		"utf8",
	);
	const ledger = readTaskLedger(paths);
	expect(ledger.get("t-lift-1")?.reportPath, "TaskStore v1 lift must derive the role=boss member's canonical reportPath").toBe(
		join(expected.w1, "deliverables", "t-lift-1.md"),
	);
	expect(ledger.get("t-lift-2")?.reportPath, "TaskStore v1 lift must derive the missing-role member's canonical reportPath").toBe(
		join(expected.w2, "deliverables", "t-lift-2.md"),
	);
	expect(ledger.get("t-lift-3")?.reportPath, "TaskStore v1 lift must derive the missing-role/department member's canonical reportPath").toBe(
		join(expected.w3, "deliverables", "t-lift-3.md"),
	);
});

it("member-dir layout: recall snapshots with missing role or role=boss normalize with warnings and matching derived paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-recall-role-warning-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const now = Date.now();
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [{ name: "eng", manager: "", members: [] }],
			members: {},
			recalls: [
				{
					name: "gm1",
					member: { name: "gm1", codename: "Olaf", role: "boss", department: "eng", generation: 1, sessionFile: "sessions/gm1.jsonl" },
					firedAt: now,
					deadline: now + 30 * 60_000,
					reason: "fire",
				},
				{
					name: "gm2",
					member: { name: "gm2", codename: "Ada", department: "eng", generation: 1, sessionFile: "sessions/gm2.jsonl" },
					firedAt: now,
					deadline: now + 30 * 60_000,
					reason: "fire",
				},
			],
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const expectedBoss = join(paths.members, "eng-worker-Olaf-gm1");
	const expectedMissing = join(paths.members, "eng-worker-Ada-gm2");
	expect(team.recalls?.[0]?.member.role, "a recalled legacy role=boss manager normalizes to worker").toBe("worker");
	expect(team.recalls?.[0]?.member.sessionFile).toBe(join(expectedBoss, "session.jsonl"));
	expect(team.recalls?.[1]?.member.role, "a recalled missing-role manager defaults to worker").toBe("worker");
	expect(team.recalls?.[1]?.member.sessionFile).toBe(join(expectedMissing, "session.jsonl"));
	expect(warnings.find((line) => line.includes('"gm1"')) ?? "", "a recall snapshot's role=boss downgrade must be warned").toMatch(/role "boss"/);
	expect(warnings.find((line) => line.includes('"gm2"')) ?? "", "a recall snapshot's missing role must be warned").toMatch(/missing role/);
	expect(memberDir(paths, "gm1", 1)).toBe(expectedBoss);
	expect(memberDir(paths, "gm2", 1)).toBe(expectedMissing);
	expect(reportFile(paths, "t-1", "gm1", 1)).toBe(join(expectedBoss, "deliverables", "t-1.md"));
	expect(statusFile(paths, "gm2", 1)).toBe(join(expectedMissing, "status.json"));
});

it("member-dir layout: a recorded retired-identity directory is rejected by derived paths and TaskStore v1 lift like loadTeam", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-recorded-derived-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				"B-C-a": {
					name: "B-C-a",
					codename: "B-C-a",
					role: "worker",
					department: "",
					generation: 1,
					hiredAt: "2025-02-01T00:00:00.000Z",
					sessionFile: "members/B-C-a/session.jsonl",
				},
			},
			retired: { a: 1 },
			tombstones: { a: Date.parse("2025-01-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	const canonicalDir = join(paths.members, "worker-B-C-a--g1");
	expect(team.members["B-C-a"]?.sessionFile, "loadTeam rejects a retired-identity folder").toBe(join(canonicalDir, "session.jsonl"));
	expect(warnings.join("\n")).toContain("retired identity");
	expect(memberDir(paths, "B-C-a", 1), "memberDir must reject the recorded retired-identity folder too").toBe(canonicalDir);
	expect(memberDir(paths, "B-C-a", 1, "members/B-C-a/session.jsonl"), "an explicit retired recorded path is rejected as well").toBe(canonicalDir);
	expect(statusFile(paths, "B-C-a", 1)).toBe(join(canonicalDir, "status.json"));
	expect(reportFile(paths, "t-1", "B-C-a", 1)).toBe(join(canonicalDir, "deliverables", "t-1.md"));
	writeFileSync(
		paths.tasks,
		`${JSON.stringify({
			version: 1,
			tasks: [{ taskId: "t-lift-retired", target: "B-C-a", text: "legacy body", sessionId: "sess-legacy", sender: "boss", generation: 1, acceptedAt: 1 }],
		})}\n`,
		"utf8",
	);
	expect(readTaskLedger(paths).get("t-lift-retired")?.reportPath, "v1 lift must not point into the retired identity's folder").toBe(
		join(canonicalDir, "deliverables", "t-lift-retired.md"),
	);
});

it("member-dir layout: contested recorded session folders are reallocated per member by derived paths and TaskStore v1 lift", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-contested-derived-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w1: { name: "w1", codename: "Ada", role: "worker", department: "", generation: 1, sessionFile: "members/shared/session.jsonl" },
				w2: { name: "w2", codename: "Bo", role: "worker", department: "", generation: 1, sessionFile: "members/shared/session.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	const team = loadTeam(paths);
	const dirW1 = join(paths.members, "worker-Ada-w1");
	const dirW2 = join(paths.members, "worker-Bo-w2");
	expect(team.members.w1?.sessionFile).toBe(join(dirW1, "session.jsonl"));
	expect(team.members.w2?.sessionFile).toBe(join(dirW2, "session.jsonl"));
	expect(memberDir(paths, "w1", 1), "contested w1 must use its canonical folder").toBe(dirW1);
	expect(memberDir(paths, "w2", 1), "contested w2 must use its canonical folder").toBe(dirW2);
	expect(memberDir(paths, "w1", 1, "members/shared/session.jsonl"), "an explicit contested path is reallocated too").toBe(dirW1);
	expect(reportFile(paths, "t-1", "w1", 1)).not.toBe(reportFile(paths, "t-1", "w2", 1));
	expect(statusFile(paths, "w1", 1)).toBe(join(dirW1, "status.json"));
	expect(notesFile(paths, "w2", 1)).toBe(join(dirW2, "notes.md"));
	writeFileSync(
		paths.tasks,
		`${JSON.stringify({
			version: 1,
			tasks: ["w1", "w2"].map((target, index) => ({
				taskId: `t-lift-shared-${index + 1}`,
				target,
				text: "legacy shared body",
				sessionId: "sess-legacy",
				sender: "boss",
				generation: 1,
				acceptedAt: 1,
			})),
		})}\n`,
		"utf8",
	);
	const ledger = readTaskLedger(paths);
	expect(ledger.get("t-lift-shared-1")?.reportPath).toBe(join(dirW1, "deliverables", "t-lift-shared-1.md"));
	expect(ledger.get("t-lift-shared-2")?.reportPath).toBe(join(dirW2, "deliverables", "t-lift-shared-2.md"));
});

it("member-dir layout: collision and bare-name claim rosters follow loadTeam's sequential session normalization", () => {
	// Fixture 1: w1 has no recorded session (mints worker-Ada-w1--g1), w2 already records worker-Ada-w1/session.jsonl;
	// loadTeam keeps w2 pinned on worker-Ada-w1 instead of rejecting it against the freshly minted w1 dir.
	const dirCollision = mkdtempSync(join(tmpdir(), "ordon-layout-sequential-collision-"));
	tmpDirs.push(dirCollision);
	const pathsCollision = ordonPaths(dirCollision);
	ensureDirs(pathsCollision);
	writeFileSync(
		pathsCollision.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w1: { name: "w1", codename: "Ada", role: "worker", department: "", generation: 1 },
				w2: { name: "w2", codename: "Bo", role: "worker", department: "", generation: 1, sessionFile: "members/worker-Ada-w1/session.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	const warningsCollision: string[] = [];
	const teamCollision = loadTeam(pathsCollision, warningsCollision);
	const w1Dir = join(pathsCollision.members, "worker-Ada-w1--g1");
	const w2Dir = join(pathsCollision.members, "worker-Ada-w1");
	expect(warningsCollision, "the collision roster is valid and loads without warnings").toEqual([]);
	expect(teamCollision.members.w1?.sessionFile).toBe(join(w1Dir, "session.jsonl"));
	expect(teamCollision.members.w2?.sessionFile).toBe(join(w2Dir, "session.jsonl"));
	expect(memberDir(pathsCollision, "w1", 1), "w1 must use its canonical disambiguated folder").toBe(w1Dir);
	expect(memberDir(pathsCollision, "w2", 1), "w2 must keep the recorded worker-Ada-w1 folder like loadTeam").toBe(w2Dir);
	expect(memberDirOf(pathsCollision, teamCollision.members.w2!), "memberDirOf must agree with loadTeam's pinned session").toBe(w2Dir);
	expect(memberDir(pathsCollision, "w2", 1, teamCollision.members.w2!.sessionFile), "an explicit loadTeam session path must stay pinned").toBe(w2Dir);
	expect(statusFile(pathsCollision, "w2", 1)).toBe(join(w2Dir, "status.json"));
	expect(notesFile(pathsCollision, "w2", 1)).toBe(join(w2Dir, "notes.md"));
	expect(reportFile(pathsCollision, "t-1", "w2", 1)).toBe(join(w2Dir, "deliverables", "t-1.md"));

	// Fixture 2: a bare-name member `worker-Ada-w2` with a legacy flat session must not claim `worker-Ada-w2`
	// after its own session normalizes, so w2's canonical folder stays `worker-Ada-w2` (no --g1 suffix).
	const dirBare = mkdtempSync(join(tmpdir(), "ordon-layout-sequential-bare-claim-"));
	tmpDirs.push(dirBare);
	const pathsBare = ordonPaths(dirBare);
	ensureDirs(pathsBare);
	writeFileSync(
		pathsBare.team,
		`${JSON.stringify({
			departments: [],
			members: {
				"worker-Ada-w2": { name: "worker-Ada-w2", codename: "Bo", role: "worker", department: "", generation: 1, sessionFile: "sessions/worker-Ada-w2.jsonl" },
				w2: { name: "w2", codename: "Ada", role: "worker", department: "", generation: 1, sessionFile: "sessions/w2.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	const teamBare = loadTeam(pathsBare);
	const bareW2Dir = join(pathsBare.members, "worker-Ada-w2");
	expect(teamBare.members.w2?.sessionFile).toBe(join(bareW2Dir, "session.jsonl"));
	expect(memberDir(pathsBare, "w2", 1), "w2 must match loadTeam's worker-Ada-w2 directory").toBe(bareW2Dir);
	expect(memberDirOf(pathsBare, teamBare.members.w2!)).toBe(bareW2Dir);
	expect(reportFile(pathsBare, "t-bare", "w2", 1)).toBe(join(bareW2Dir, "deliverables", "t-bare.md"));

	writeFileSync(
		pathsCollision.tasks,
		`${JSON.stringify({
			version: 1,
			tasks: [{ taskId: "t-lift-pinned", target: "w2", text: "legacy body", sessionId: "sess-legacy", sender: "boss", generation: 1, acceptedAt: 1 }],
		})}\n`,
		"utf8",
	);
	expect(readTaskLedger(pathsCollision).get("t-lift-pinned")?.reportPath, "v1 lift must follow the pinned w2 directory").toBe(
		join(w2Dir, "deliverables", "t-lift-pinned.md"),
	);
	writeFileSync(
		pathsBare.tasks,
		`${JSON.stringify({
			version: 1,
			tasks: [{ taskId: "t-lift-bare", target: "w2", text: "legacy body", sessionId: "sess-legacy", sender: "boss", generation: 1, acceptedAt: 1 }],
		})}\n`,
		"utf8",
	);
	expect(readTaskLedger(pathsBare).get("t-lift-bare")?.reportPath, "v1 lift must follow the bare-name collision resolution").toBe(
		join(bareW2Dir, "deliverables", "t-lift-bare.md"),
	);
});

it("member-dir layout: Object.prototype keys are not mistaken for roster members while recall-only prototype names derive canonical paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-prototype-keys-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const now = Date.now();
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [{ name: "eng", manager: "", members: [] }],
			members: { w1: { name: "w1", codename: "Ada", role: "worker", department: "eng", generation: 1, sessionFile: "sessions/w1.jsonl" } },
			recalls: [
				{
					name: "toString",
					member: { name: "toString", codename: "Ada", role: "worker", department: "eng", generation: 1, sessionFile: "sessions/toString.jsonl" },
					firedAt: now,
					deadline: now + 30 * 60_000,
					reason: "fire",
				},
			],
		})}\n`,
		"utf8",
	);
	const team = loadTeam(paths);
	const recallDir = join(paths.members, "eng-worker-Ada-toString");
	expect(team.recalls?.[0]?.member.sessionFile, "loadTeam normalizes the recall-only prototype-named member").toBe(
		join(recallDir, "session.jsonl"),
	);
	expect(memberDir(paths, "toString", 1), "a recall-only prototype-named member must use its canonical directory, not a phantom prototype entry").toBe(
		recallDir,
	);
	expect(memberDirOf(paths, team.recalls![0]!.member)).toBe(recallDir);
	expect(reportFile(paths, "t-proto", "toString", 1)).toBe(join(recallDir, "deliverables", "t-proto.md"));
	for (const ghost of ["constructor", "valueOf", "hasOwnProperty", "toLocaleString"]) {
		expect(memberDir(paths, ghost, 1), `ghost prototype key ${ghost} must fall back to members/${ghost}, not a worker- prefixed phantom directory`).toBe(
			join(paths.members, ghost),
		);
	}
});

it("member-dir layout: normal roster fast path matches loadTeam and reflects roster or symlink changes on every call", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-fast-path-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const people = [
		{ name: "w1", codename: "Ada" },
		{ name: "w2", codename: "Bo" },
		{ name: "w3", codename: "Cy" },
	];
	const canonical = (person: { name: string; codename: string }) => ({
		name: person.name,
		codename: person.codename,
		role: "worker",
		department: "eng",
		generation: 1,
		sessionFile: `members/eng-worker-${person.codename}-${person.name}/session.jsonl`,
	});
	const writeRoster = (members: Record<string, unknown>): void => {
		writeFileSync(
			paths.team,
			`${JSON.stringify({ departments: [{ name: "eng", manager: "", members: [] }], members })}\n`,
			"utf8",
		);
	};
	const members: Record<string, unknown> = {};
	for (const person of people) {
		const memberPath = join(paths.members, `eng-worker-${person.codename}-${person.name}`);
		mkdirSync(memberPath, { recursive: true });
		writeFileSync(join(memberPath, "session.jsonl"), "{}\n", "utf8");
		members[person.name] = canonical(person);
	}
	writeRoster(members);
	const team = loadTeam(paths);
	for (const person of people) {
		const expected = join(paths.members, `eng-worker-${person.codename}-${person.name}`);
		expect(memberDir(paths, person.name, 1)).toBe(expected);
		expect(memberDirOf(paths, team.members[person.name]!)).toBe(expected);
		expect(statusFile(paths, person.name, 1)).toBe(join(expected, "status.json"));
	}
	// No process-global cache keyed only on team.json: editing the roster is visible on the next call.
	const pinned = join(paths.members, "pinned-w1");
	mkdirSync(pinned, { recursive: true });
	writeFileSync(join(pinned, "session.jsonl"), "{}\n", "utf8");
	writeRoster({ ...members, w1: { ...canonical(people[0]!), sessionFile: "members/pinned-w1/session.jsonl" } });
	expect(memberDir(paths, "w1", 1)).toBe(pinned);
	expect(memberDir(paths, "w2", 1)).toBe(join(paths.members, "eng-worker-Bo-w2"));
	// Restore the normal roster so the remaining assertions start from the fast-path shape again.
	writeRoster(members);
	// Deterministic file-access check: the normal roster resolves through the fast path with fewer realpath lookups than
	// the full sequential fallback forced by adding a legacy flat sibling.
	const originalRealpathNative = realpathSync.native;
	let realpathCalls = 0;
	realpathSync.native = ((path: string) => {
		realpathCalls += 1;
		return originalRealpathNative(path);
	}) as typeof realpathSync.native;
	try {
		realpathCalls = 0;
		expect(memberDir(paths, "w2", 1)).toBe(join(paths.members, "eng-worker-Bo-w2"));
		const fastCalls = realpathCalls;
		writeRoster({
			...members,
			legacy: { name: "legacy", codename: "Old", role: "worker", department: "eng", generation: 1, sessionFile: "sessions/legacy.jsonl" },
		});
		realpathCalls = 0;
		expect(memberDir(paths, "w2", 1)).toBe(join(paths.members, "eng-worker-Bo-w2"));
		const fallbackCalls = realpathCalls;
		expect(fastCalls, "fast path must avoid the fallback's per-member realpath verification").toBeLessThan(fallbackCalls);
	} finally {
		realpathSync.native = originalRealpathNative;
		writeRoster(members);
	}
	// Turning a recorded directory into an outside symlink must still fail loudly on the normal roster: the fast-path
	// containment check rejects it and the fallback exit check throws MemberPathEscapeError.
	const outside = mkdtempSync(join(tmpdir(), "ordon-layout-fast-path-outside-"));
	tmpDirs.push(outside);
	const w3Dir = join(paths.members, "eng-worker-Cy-w3");
	rmSync(w3Dir, { recursive: true, force: true });
	symlinkSync(outside, w3Dir);
	expect(() => memberDir(paths, "w3", 1)).toThrow(MemberPathEscapeError);
});

it("member-dir layout: huge retired.maxGen values are matched without generation expansion", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-retired-huge-gen-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const huge = 1_000_000_000;
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				w1: {
					name: "w1",
					codename: "Ada",
					role: "worker",
					department: "",
					generation: 1,
					hiredAt: "2025-02-01T00:00:00.000Z",
					sessionFile: "members/x-ghost-g999999999/session.jsonl",
				},
				w2: { name: "w2", codename: "Ada", role: "worker", department: "", generation: 2 },
			},
			retired: { ghost: huge, "worker-Ada-w2": huge },
			tombstones: { ghost: Date.parse("2025-01-01T00:00:00.000Z") },
		})}\n`,
		"utf8",
	);
	const warnings: string[] = [];
	const team = loadTeam(paths, warnings);
	expect(team.members.w1?.sessionFile, "retired generation suffix must be rejected without expanding 1..maxGen").toBe(
		join(paths.members, "worker-Ada-w1", "session.jsonl"),
	);
	expect(warnings.join("\n")).toContain("retired identity");
	expect(team.members.w2?.sessionFile, "allocation must avoid a retired generation's exact directory").toBe(
		join(paths.members, "worker-Ada-w2--g2", "session.jsonl"),
	);
	expect(memberDir(paths, "w1", 1)).toBe(join(paths.members, "worker-Ada-w1"));
	expect(memberDir(paths, "w2", 2)).toBe(join(paths.members, "worker-Ada-w2--g2"));
	expect(memberDirOf(paths, team.members.w2!)).toBe(join(paths.members, "worker-Ada-w2--g2"));
	expect(statusFile(paths, "w2", 2)).toBe(join(paths.members, "worker-Ada-w2--g2", "status.json"));
});

it("member-dir layout: fast path and sequential fallback agree with loadTeam across normal and edge rosters", () => {
	const scenarios: Array<{ tag: string; roster: Record<string, unknown>; extra?: Record<string, unknown> }> = [
		{
			tag: "normal",
			roster: {
				w1: {
					name: "w1",
					codename: "Ada",
					role: "worker",
					department: "",
					generation: 1,
					sessionFile: "members/worker-Ada-w1/session.jsonl",
				},
				w2: {
					name: "w2",
					codename: "Bo",
					role: "worker",
					department: "",
					generation: 2,
					sessionFile: "members/worker-Bo-w2-g2/session.jsonl",
				},
				w3: {
					name: "w3",
					codename: "Cy",
					role: "worker",
					department: "",
					generation: 1,
					sessionFile: "members/worker-Cy-w3/session.jsonl",
				},
			},
		},
		{
			tag: "contested",
			roster: {
				w1: {
					name: "w1",
					codename: "Ada",
					role: "worker",
					department: "",
					generation: 1,
					sessionFile: "members/shared/session.jsonl",
				},
				w2: {
					name: "w2",
					codename: "Bo",
					role: "worker",
					department: "",
					generation: 1,
					sessionFile: "members/shared/session.jsonl",
				},
			},
		},
		{
			tag: "legacy-flat",
			roster: {
				w1: {
					name: "w1",
					codename: "Ada",
					role: "worker",
					department: "",
					generation: 1,
					sessionFile: "sessions/w1.jsonl",
				},
				w2: { name: "w2", codename: "Bo", role: "worker", department: "", generation: 1 },
			},
		},
		{
			tag: "retired",
			roster: {
				"B-C-a": {
					name: "B-C-a",
					codename: "B-C-a",
					role: "worker",
					department: "",
					generation: 1,
					hiredAt: "2025-02-01T00:00:00.000Z",
					sessionFile: "members/B-C-a/session.jsonl",
				},
			},
			extra: { retired: { a: 1 }, tombstones: { a: Date.parse("2025-01-01T00:00:00.000Z") } },
		},
	];
	for (const scenario of scenarios) {
		const dir = mkdtempSync(join(tmpdir(), `ordon-layout-equivalence-${scenario.tag}-`));
		tmpDirs.push(dir);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		for (const member of Object.values(scenario.roster) as Array<Record<string, unknown>>) {
			const sessionFile = typeof member.sessionFile === "string" ? member.sessionFile : undefined;
			if (!sessionFile) continue;
			if (sessionFile.startsWith("members/")) {
				mkdirSync(join(paths.members, sessionFile.split("/")[1]!), { recursive: true });
			} else if (sessionFile.startsWith("sessions/")) {
				const legacyPath = join(paths.root, sessionFile);
				mkdirSync(dirname(legacyPath), { recursive: true });
				writeFileSync(legacyPath, "{}\n", "utf8");
			}
		}
		writeFileSync(
			paths.team,
			`${JSON.stringify({ departments: [], members: scenario.roster, ...scenario.extra })}\n`,
			"utf8",
		);
		const team = loadTeam(paths);
		for (const [name, member] of Object.entries(team.members)) {
			const generation = member.generation ?? 1;
			const expectedDir = dirname(member.sessionFile!);
			expect(memberDir(paths, name, generation), `${scenario.tag}: memberDir must equal loadTeam for ${name}`).toBe(expectedDir);
			expect(memberDirOf(paths, member), `${scenario.tag}: memberDirOf must equal loadTeam for ${name}`).toBe(expectedDir);
			expect(statusFile(paths, name, generation), `${scenario.tag}: statusFile must follow loadTeam for ${name}`).toBe(
				join(expectedDir, "status.json"),
			);
			expect(notesFile(paths, name, generation), `${scenario.tag}: notesFile must follow loadTeam for ${name}`).toBe(
				join(expectedDir, "notes.md"),
			);
			expect(reportFile(paths, "t-1", name, generation), `${scenario.tag}: reportFile must follow loadTeam for ${name}`).toBe(
				join(expectedDir, "deliverables", "t-1.md"),
			);
		}
	}
	// Forcing fallback on a normal roster by adding a legacy flat sibling must not change any existing member's paths.
	const dir = mkdtempSync(join(tmpdir(), "ordon-layout-equivalence-fallback-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const normal = scenarios[0]!.roster;
	for (const member of Object.values(normal) as Array<Record<string, unknown>>) {
		const sessionFile = member.sessionFile as string;
		mkdirSync(join(paths.members, sessionFile.split("/")[1]!), { recursive: true });
	}
	writeFileSync(paths.team, `${JSON.stringify({ departments: [], members: normal })}\n`, "utf8");
	const fastTeam = loadTeam(paths);
	const fastDirs = Object.fromEntries(
		Object.entries(fastTeam.members).map(([name, member]) => [name, dirname(member.sessionFile!)]),
	);
	writeFileSync(
		paths.team,
		`${JSON.stringify({
			departments: [],
			members: {
				...normal,
				legacy: { name: "legacy", codename: "Old", role: "worker", department: "", generation: 1, sessionFile: "sessions/legacy.jsonl" },
			},
		})}\n`,
		"utf8",
	);
	const fallbackTeam = loadTeam(paths);
	for (const [name, expectedDir] of Object.entries(fastDirs)) {
		expect(memberDir(paths, name, fallbackTeam.members[name]!.generation ?? 1), `fallback must agree with fast path for ${name}`).toBe(
			expectedDir,
		);
		expect(dirname(fallbackTeam.members[name]!.sessionFile!), `loadTeam fallback must agree for ${name}`).toBe(expectedDir);
	}
});
