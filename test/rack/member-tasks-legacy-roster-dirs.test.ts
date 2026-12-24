import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { memberDir, statusFile, stewardPaths } from "../../src/project/paths.ts";
import { actingVacantDeptsOf, readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { actingVacantDeptsOfActor } from "../../src/team/dept-tree.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";

/**
 * A legacy roster written before the per-member directory layout (`sessionFile: "sessions/<name>.jsonl"`).
 * `loadTeam` normalizes it only in memory until the first roster write, while the member-side Rack readers run against
 * the raw on-disk `team.json`; they must still resolve the canonical `members/<dir>` the host writes status/session/
 * worktrees into (via Host `memberDir`), never derive a directory from `dirname(sessionFile)` (`sessions/`).
 */
function writeSessionFile(dir: string, lines: readonly unknown[]): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

/** Minimal chained session transcript: one compaction plus one assistant usage record (contextTokens 150). */
function canonicalSessionLines(): unknown[] {
	return [
		{ type: "compaction", id: "c1" },
		{
			type: "message",
			id: "m1",
			parentId: "c1",
			message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 } },
		},
	];
}

/** Stale legacy flat transcript with a completely different compaction count and context size. */
function legacySessionLines(): unknown[] {
	return [
		{ type: "compaction", id: "lc1" },
		{ type: "compaction", id: "lc2", parentId: "lc1" },
		{ type: "compaction", id: "lc3", parentId: "lc2" },
		{
			type: "message",
			id: "lm1",
			parentId: "lc3",
			message: { role: "assistant", usage: { input: 900000, output: 99999, cacheRead: 0, cacheWrite: 0, totalTokens: 999999 } },
		},
	];
}

interface JsonMemberView {
	name?: string;
	execution?: string;
	silentMs?: number;
}

it("rack/member-tasks legacy roster paths: flat sessionFile rosters still read canonical members/<dir> status, session and worktrees", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-legacy-roster-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] }],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					// Pre-upgrade flat paths: the on-disk roster has not been rewritten yet.
					w1: { name: "w1", codename: "Bo", role: "worker", department: "eng", generation: 1, sessionFile: "sessions/w1.jsonl" },
					w2: { name: "w2", codename: "Cy", role: "worker", department: "eng", generation: 1, sessionFile: "sessions/w2.jsonl" },
				},
			}),
			"utf8",
		);
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{
						taskId: "t-stall",
						target: "w1",
						assigner: "m1",
						assignerLabel: "Mia",
						department: "eng",
						state: "active",
						title: "Stalled task",
						text: "A task whose member is stuck",
						createdAt: 1000,
					},
					{
						taskId: "t-conflict",
						target: "w2",
						assigner: "m1",
						assignerLabel: "Mia",
						department: "eng",
						state: "active",
						title: "Conflicting task",
						text: "A task whose worktree is mid-merge",
						createdAt: 2000,
					},
				],
			}),
			"utf8",
		);

		const now = Date.now();
		const w1Dir = memberDir(paths, "w1", 1);
		const w2Dir = memberDir(paths, "w2", 1);
		expect(w1Dir.endsWith(join("members", "eng-worker-Bo-w1"))).toBe(true);
		expect(w2Dir.endsWith(join("members", "eng-worker-Cy-w2"))).toBe(true);

		// Legacy flat files exist and disagree with the canonical member directories.
		mkdirSync(join(paths.root, "sessions"), { recursive: true });
		writeFileSync(join(paths.root, "sessions", "w1.jsonl"), `${legacySessionLines().map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
		writeSessionFile(w1Dir, canonicalSessionLines());
		writeFileSync(
			join(w1Dir, "status.json"),
			JSON.stringify({ name: "w1", state: "stuck", taskId: "t-stall", note: "no progress", lastEventAt: now - 120_000 }),
			"utf8",
		);
		// Conflict marker lives in the canonical member worktree; the index entry is intentionally absent.
		mkdirSync(join(w2Dir, "worktrees", "t-conflict", ".git"), { recursive: true });
		writeFileSync(join(w2Dir, "worktrees", "t-conflict", ".git", "MERGE_HEAD"), `${"a".repeat(40)}\n`, "utf8");
		writeFileSync(join(w2Dir, "status.json"), JSON.stringify({ name: "w2", state: "running", taskId: "t-conflict" }), "utf8");

		// 1) READY queue: the stuck task surfaces with its stalled note, and the canonical worktree conflict is detected.
		const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready");
		expect(ready, `stuck task must be listed in READY (actual:\n${ready})`).toContain("t-stall");
		expect(ready).toContain("stalled: no progress");
		expect(ready, `canonical worktree conflict must be detected (actual:\n${ready})`).toContain("t-conflict");
		expect(ready).toContain("git conflict (MERGE_HEAD)");

		// 2) Member profile: live status and session context come from the canonical member directory.
		const profile = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "profiles", { member: "w1" });
		expect(profile, `profile must show the canonical stuck status (actual:\n${profile})`).toContain("· stuck");
		expect(profile).toContain("compactions: 1");
		expect(profile, "the stale legacy flat transcript must not be read").not.toContain("compactions: 3");
		expect(profile).not.toContain("999");

		// 3) JSON overview: the member is reported as stuck with silence, not as `starting`.
		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
		) as { members?: JsonMemberView[] };
		const w1 = (parsed.members ?? []).find((m) => m.name === "w1");
		expect(w1?.execution, "JSON overview must read the canonical status.json").toBe("stuck");
		expect(typeof w1?.silentMs).toBe("number");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: a recorded in-members session file with a non-standard name is read as-is", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-recorded-session-file-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					// Host `memberSessionFile` keeps any recorded path contained in `members/` (not only `session.jsonl`).
					w1: {
						name: "w1",
						codename: "Bo",
						role: "worker",
						department: "eng",
						generation: 1,
						sessionFile: "members/worker-Bo-w1/alt.jsonl",
					},
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");

		const altPath = join(paths.root, "members", "worker-Bo-w1", "alt.jsonl");
		mkdirSync(join(paths.root, "members", "worker-Bo-w1"), { recursive: true });
		writeFileSync(
			altPath,
			`${[
				{ type: "session", version: 3, id: "sess-alt", timestamp: "2026-12-16T00:00:00.000Z", cwd: "/repo" },
				{ type: "model_change", id: "mc-1", parentId: null, timestamp: "2026-12-16T00:00:00.000Z", provider: "stub", modelId: "probe" },
				{
					type: "message",
					id: "m-1",
					parentId: "mc-1",
					message: { role: "assistant", usage: { input: 48_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 48_010 } },
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n")}\n`,
			"utf8",
		);

		const resolved: Array<[string, string]> = [];
		const profile = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			undefined,
			1,
			"profiles",
			{ member: "w1" },
			(provider, modelId) => {
				resolved.push([provider, modelId]);
				return provider === "stub" && modelId === "probe" ? 200_000 : undefined;
			},
		);
		expect(resolved, `profile telemetry must read the recorded session file (actual:\n${profile})`).toEqual([["stub", "probe"]]);
		expect(profile).toContain("context used: 48.0k / 200.0k (24%)");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: a legacy role=boss member downgraded to worker by loadTeam is rendered and visible as a worker", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-legacy-boss-role-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [{ name: "eng", manager: "m1", members: ["m1", "w3"] }],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					// `role: "boss"` is not a roster role: `loadTeam` downgrades it to `worker`.
					w3: { name: "w3", codename: "Bo", role: "boss", department: "eng", generation: 1 },
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");

		const w3Dir = memberDir(paths, "w3", 1);
		expect(w3Dir.endsWith(join("members", "eng-worker-Bo-w3"))).toBe(true);
		mkdirSync(w3Dir, { recursive: true });
		writeFileSync(join(w3Dir, "status.json"), JSON.stringify({ name: "w3", state: "stuck", note: "no progress" }), "utf8");

		// Self profile: role normalized to worker (never boss) and the canonical member dir's status is read.
		const selfProfile = readMemberTasksFromDisk(paths.root, "w3", "worker", undefined, 1, "profiles", { member: "w3" });
		expect(selfProfile, `self profile must render the downgraded role (actual:\n${selfProfile})`).toContain("w3 (Bo) · worker");
		expect(selfProfile).not.toContain("· boss");
		expect(selfProfile).toContain("· stuck");

		// Manager query: the downgraded member is visible and addressable by name instead of "not found".
		const queried = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "profiles", { member: "w3" });
		expect(queried, `manager profile query must find the downgraded member (actual:\n${queried})`).toContain("w3 (Bo) · worker");
		expect(queried).not.toContain("Member profile not found");

		// Manager listing includes the downgraded worker.
		const listed = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "profiles");
		expect(listed, `manager profile list must include the downgraded worker (actual:\n${listed})`).toContain("w3 (Bo) · worker");

		// JSON overview reports the normalized role, not "boss".
		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
		) as { members?: Array<{ name?: string; role?: string; execution?: string }> };
		const w3 = (parsed.members ?? []).find((m) => m.name === "w3");
		expect(w3?.role, "JSON overview must report the loadTeam-normalized role").toBe("worker");
		expect(w3?.execution).toBe("stuck");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: legacy default-department aliases normalize like loadTeam on profiles and the JSON overview", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-legacy-dept-alias-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [
					{ name: "eng", manager: "m1", members: ["m1"] },
					// Legacy fallback department (`migrateDirect` maps it to boss-direct and drops the card).
					{ name: "general", manager: "g1", members: ["g1", "w1"] },
				],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					g1: { name: "g1", codename: "Gale", role: "manager", department: "general", generation: 1 },
					w1: { name: "w1", codename: "Bo", role: "boss", department: "general", generation: 1 },
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");

		// Host `loadTeam` normalization: legacy alias -> boss-direct (`""`), legacy boss role -> worker.
		const hostTeam = loadTeam(paths);
		expect(hostTeam.members.w1?.role).toBe("worker");
		expect(hostTeam.members.w1?.department).toBe("");
		expect(hostTeam.members.g1?.department).toBe("");

		// The canonical member directory drops the legacy department segment, matching Host `memberDir`.
		const w1Dir = memberDir(paths, "w1", 1);
		expect(w1Dir.endsWith(join("members", "worker-Bo-w1"))).toBe(true);
		mkdirSync(w1Dir, { recursive: true });
		writeFileSync(join(w1Dir, "status.json"), JSON.stringify({ name: "w1", state: "stuck", note: "no progress" }), "utf8");

		// Self profile: no legacy `[dept: general]` tag, normalized worker role, canonical status.
		const profile = readMemberTasksFromDisk(paths.root, "w1", "worker", undefined, 1, "profiles", { member: "w1" });
		expect(profile, `profile must drop the legacy department alias (actual:\n${profile})`).toContain("w1 (Bo) · worker");
		expect(profile).not.toContain("[dept:");
		expect(profile).toContain("· stuck");

		// JSON overview (self view): role and department match `loadTeam`.
		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "w1", "worker", undefined, 1, "all", undefined, undefined, "json"),
		) as { members?: Array<{ name?: string; role?: string; department?: string; execution?: string }> };
		const w1 = (parsed.members ?? []).find((m) => m.name === "w1");
		expect(w1?.role).toBe(hostTeam.members.w1?.role);
		expect(w1?.department).toBe(hostTeam.members.w1?.department);
		expect(w1?.execution).toBe("stuck");

		// Manager of `eng` must not adopt the boss-direct member as a direct report.
		const crossQuery = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "profiles", { member: "w1" });
		expect(crossQuery).toContain("outside your direct reporting scope");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: a department card's stale/non-manager manager is cleared like loadTeam", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-stale-dept-manager-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [
					{ name: "eng", manager: "m1", members: ["m1", "m2"] },
					{ name: "sub", parent: "eng", manager: "g1", members: ["g1", "w3"] },
				],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					m2: { name: "m2", codename: "Cy", role: "worker", department: "eng", generation: 1 },
					// Child department's card names a legacy `role: "boss"` member as manager: loadTeam downgrades it to
					// worker and vacates the manager seat (`alignDepartments`), so Rack must not keep `manager: "g1"`.
					g1: { name: "g1", codename: "Gale", role: "boss", department: "sub", generation: 1 },
					w3: { name: "w3", codename: "Wei", role: "worker", department: "sub", generation: 1 },
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");

		const hostTeam = loadTeam(paths);
		expect(hostTeam.members.g1?.role).toBe("worker");
		expect(hostTeam.departments.find((d) => d.name === "sub")?.manager).toBe("");

		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
		) as { departments?: Array<{ name?: string; manager?: string }>; members?: Array<{ name?: string }> };
		const sub = (parsed.departments ?? []).find((d) => d.name === "sub");
		expect(sub, "the child department card must be reported").toBeTruthy();
		expect(sub?.manager, "a vacated manager seat must match loadTeam").toBeUndefined();
		expect((parsed.members ?? []).map((m) => m.name), "children of a managerless child department stay visible").toEqual([
			"g1",
			"m2",
			"w3",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: rejected managers and cyclic department parents match loadTeam", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cycle-and-rejected-manager-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [
					// Named manager has an empty codename: `loadTeam` rejects the record, so the seat is vacant.
					{ name: "eng", manager: "r1" },
					// Two-card parent cycle: `alignDepartments` clears A's parent and keeps B.parent=A.
					{ name: "A", manager: "m1", parent: "B" },
					{ name: "B", manager: "m2", parent: "A" },
				],
				members: {
					r1: { name: "r1", codename: "", role: "manager", department: "eng", generation: 1 },
					w1: { name: "w1", codename: "Wei", role: "worker", department: "eng", generation: 1 },
					m1: { name: "m1", codename: "Mia", role: "manager", department: "A", generation: 1 },
					m2: { name: "m2", codename: "Mo", role: "manager", department: "B", generation: 1 },
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");

		const hostTeam = loadTeam(paths);
		expect(hostTeam.members.r1, "host loadTeam rejects the record").toBeUndefined();
		expect(hostTeam.departments.find((d) => d.name === "eng")?.manager).toBe("");
		expect(actingVacantDeptsOf(paths.root, "boss", "manager")).toEqual(actingVacantDeptsOfActor(hostTeam, "boss", "manager"));
		expect(actingVacantDeptsOf(paths.root, "boss", "manager").has("eng")).toBe(true);

		// Manager of A sees the cycle-surviving child department B and its seated manager, exactly like Host.
		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
		) as { departments?: Array<{ name?: string; manager?: string }>; members?: Array<{ name?: string }> };
		expect(parsed.departments).toEqual([
			expect.objectContaining({ name: "B", manager: "m2", managerCodename: "Mo" }),
		]);
		expect((parsed.members ?? []).map((m) => m.name)).toEqual(["m2"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: a members/<dir> or members/ symlink pointing outside the team state is never followed", () => {
	const outsideStatus = (dir: string, worktree: string): void => {
		mkdirSync(join(dir, "worktrees", "t-1", ".git"), { recursive: true });
		writeFileSync(join(dir, "status.json"), JSON.stringify({ name: "w1", state: "stuck", taskId: "t-1", note: "no progress" }), "utf8");
		writeFileSync(join(dir, "worktrees", "t-1", ".git", "MERGE_HEAD"), `${"a".repeat(40)}\n`, "utf8");
		void worktree;
	};
	for (const variant of ["member-dir", "members-root"] as const) {
		const dir = mkdtempSync(join(tmpdir(), `steward-escape-${variant}-`));
		const outside = mkdtempSync(join(tmpdir(), `steward-outside-${variant}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		try {
			writeFileSync(
				paths.team,
				JSON.stringify({
					revision: 1,
					departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
					members: {
						m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
						w1: {
							name: "w1",
							codename: "Bo",
							role: "worker",
							department: "eng",
							generation: 1,
							...(variant === "members-root" ? { sessionFile: "members/eng-worker-Bo-w1/session.jsonl" } : {}),
						},
					},
				}),
				"utf8",
			);
			writeFileSync(
				paths.tasks,
				JSON.stringify({
					version: 2,
					tasks: [{ taskId: "t-1", target: "w1", assigner: "m1", assignerLabel: "Mia", department: "eng", state: "active", title: "Stuck?", text: "x", createdAt: 1 }],
				}),
				"utf8",
			);
			if (variant === "member-dir") {
				outsideStatus(outside, "member");
				symlinkSync(outside, join(paths.members, "eng-worker-Bo-w1"), "dir");
			} else {
				outsideStatus(join(outside, "eng-worker-Bo-w1"), "member");
				rmSync(paths.members, { recursive: true, force: true });
				symlinkSync(outside, paths.members, "dir");
			}

			// Host refuses the escaping directory loudly and marks the member's session path unavailable.
			const hostTeam = loadTeam(paths);
			expect(hostTeam.members.w1?.sessionFileUnavailable, `${variant}: host marks the session unavailable`).toBeTruthy();
			expect(() => memberDir(paths, "w1", 1), `${variant}: host memberDir throws`).toThrow();

			// Rack must read nothing from outside the team's members root.
			const profile = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "profiles", { member: "w1" });
			expect(profile, `${variant}: outside status must not be read (actual:\n${profile})`).not.toContain("· stuck");
			const overview = JSON.parse(
				readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
			) as { members?: Array<{ name?: string; execution?: string }> };
			expect((overview.members ?? []).find((m) => m.name === "w1")?.execution).not.toBe("stuck");
			const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready");
			expect(ready, `${variant}: outside status/worktree must not appear in READY`).not.toContain("stalled: no progress");
			expect(ready).not.toContain("git conflict (MERGE_HEAD)");
			const decisions = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions");
			expect(decisions).not.toContain("git conflict (MERGE_HEAD)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	}
});

it("rack/member-tasks legacy roster paths: a leaf status.json or worktrees/<taskId> symlink pointing outside the team state is never followed", () => {
	for (const variant of ["status-leaf", "worktree-leaf", "worktree-leaf-index"] as const) {
		const dir = mkdtempSync(join(tmpdir(), `steward-leaf-escape-${variant}-`));
		const outside = mkdtempSync(join(tmpdir(), `steward-leaf-outside-${variant}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		try {
			writeFileSync(
				paths.team,
				JSON.stringify({
					revision: 1,
					departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
					members: {
						m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
						w1: { name: "w1", codename: "Bo", role: "worker", department: "eng", generation: 1 },
					},
				}),
				"utf8",
			);
			writeFileSync(
				paths.tasks,
				JSON.stringify({
					version: 2,
					tasks: [{ taskId: "t-1", target: "w1", assigner: "m1", assignerLabel: "Mia", department: "eng", state: "active", title: "Stuck?", text: "x", createdAt: 1 }],
				}),
				"utf8",
			);
			const memberDirPath = join(paths.members, "eng-worker-Bo-w1");
			mkdirSync(memberDirPath, { recursive: true });
			if (variant === "status-leaf") {
				const outsideStatus = join(outside, "stolen-status.json");
				writeFileSync(outsideStatus, JSON.stringify({ name: "w1", state: "stuck", taskId: "t-1", note: "secret-outside-note" }), "utf8");
				symlinkSync(outsideStatus, join(memberDirPath, "status.json"), "file");
				// Host refuses the escaping leaf: `statusFile` throws and `getStatus` degrades to undefined.
				expect(() => statusFile(paths, "w1", 1), `${variant}: host statusFile throws`).toThrow();
			} else {
				mkdirSync(join(outside, "wt", ".git"), { recursive: true });
				writeFileSync(join(outside, "wt", ".git", "MERGE_HEAD"), `${"a".repeat(40)}\n`, "utf8");
				mkdirSync(join(memberDirPath, "worktrees"), { recursive: true });
				symlinkSync(join(outside, "wt"), join(memberDirPath, "worktrees", "t-1"), "dir");
				if (variant === "worktree-leaf-index") {
					// A normal host-style index entry points at the (symlinked) member worktree path; Host drops it via
					// `pathWithinState`/`memberPathInside`, so Rack must not read its outside `MERGE_HEAD` either.
					mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
					writeFileSync(
						join(paths.root, "worktree-index", "t-1.json"),
						JSON.stringify({
							taskId: "t-1",
							kind: "task",
							owner: "w1",
							ownerGeneration: 1,
							base: "main",
							baseCommit: "a".repeat(40),
							createdAt: 1,
							path: join(memberDirPath, "worktrees", "t-1"),
						}),
						"utf8",
					);
				}
			}

			const profile = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "profiles", { member: "w1" });
			expect(profile, `${variant}: profile must not read outside leaf target (actual:\n${profile})`).not.toContain("· stuck");
			const overview = JSON.parse(
				readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json"),
			) as { members?: Array<{ name?: string; execution?: string; taskId?: string }> };
			expect((overview.members ?? []).find((m) => m.name === "w1")?.execution, `${variant}: overview execution`).not.toBe("stuck");
			const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready");
			expect(ready, `${variant}: READY must not show outside status/worktree`).not.toContain("secret-outside-note");
			expect(ready).not.toContain("git conflict (MERGE_HEAD)");
			const decisions = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions");
			expect(decisions).not.toContain("git conflict (MERGE_HEAD)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	}
});

it("rack/member-tasks legacy roster paths: settlement diff/fingerprint and integration preview ignore a worktree-index path symlinked outside the team state", () => {
	const git = (cwd: string, ...args: string[]): string =>
		execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const dir = mkdtempSync(join(tmpdir(), "steward-wt-index-escape-"));
	const outside = mkdtempSync(join(tmpdir(), "steward-wt-index-outside-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		// Outside standalone git repository with an uncommitted change: any read/`snapshotWorktreeCommit` against it
		// would leak its diff and/or write loose git objects.
		git(outside, "init", "-b", "main");
		git(outside, "config", "user.email", "test@example.com");
		git(outside, "config", "user.name", "Test");
		mkdirSync(join(outside, "src"), { recursive: true });
		writeFileSync(join(outside, "src", "outside-only.txt"), "seed\n", "utf8");
		git(outside, "add", ".");
		git(outside, "commit", "-m", "init");
		const outsideHead = git(outside, "rev-parse", "HEAD");
		writeFileSync(join(outside, "src", "outside-only.txt"), "seed\noutside change\n", "utf8");
		const objectsBefore = git(outside, "count-objects", "-v");

		const now = 1_700_000_000_000;
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					w1: { name: "w1", codename: "Bo", role: "worker", department: "eng", generation: 1 },
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");
		writeFileSync(
			join(paths.root, "workflows.json"),
			JSON.stringify({
				version: 3,
				workflows: {
					"wf-evil": {
						version: 3,
						id: "wf-evil",
						owner: "m1",
						ownerDepartment: "eng",
						round: 1,
						reworkCount: 0,
						contributors: [],
						entryNodes: ["impl"],
						outputNodes: ["impl"],
						status: "awaiting_settlement",
						worktreeId: "wf-evil",
						nodes: {
							impl: { id: "impl", kind: "agent", state: "done", pipe: "summary", target: "w1", title: "Impl", activations: 1, updatedAt: now },
						},
						nodeOrder: ["impl"],
						edges: [],
						edgeStates: {},
						edgeSeq: 0,
						activitySeq: 0,
						createdAt: now,
						roundStartedAt: now,
						updatedAt: now,
					},
				},
			}),
			"utf8",
		);

		// Host-style member-owned worktree-index record whose directory is a symlink to the outside repository.
		const memberWorktrees = join(paths.members, "eng-worker-Bo-w1", "worktrees");
		mkdirSync(memberWorktrees, { recursive: true });
		const linkedWorktree = join(memberWorktrees, "wf-evil");
		symlinkSync(outside, linkedWorktree, "dir");
		mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
		writeFileSync(
			join(paths.root, "worktree-index", "wf-evil.json"),
			JSON.stringify({
				taskId: "wf-evil",
				kind: "task",
				owner: "w1",
				ownerGeneration: 1,
				branch: "steward/wf-evil",
				base: "main",
				baseCommit: outsideHead,
				createdAt: 1,
				root: dir,
				path: linkedWorktree,
			}),
			"utf8",
		);

		// DECISIONS text must not list the outside repository's file.
		const decisions = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions");
		expect(decisions, `decisions must not read outside settlement diff (actual:\n${decisions})`).not.toContain("outside-only");

		// JSON with diff + integration: no outside diff/fingerprint, no clean integration verdict for the escaping worktree.
		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json", ["diff", "integration"]),
		) as {
			workflows?: Array<{
				id?: string;
				settlement?: { diff?: { touchedFiles?: string[]; files?: number } };
				integration?: { status?: string };
			}>;
			integration?: { included?: string[]; individual?: Array<{ id?: string; status?: string }> };
		};
		const wf = (parsed.workflows ?? []).find((w) => w.id === "wf-evil");
		expect(JSON.stringify(parsed), "no outside path/file may leak into the JSON snapshot").not.toContain("outside-only");
		expect(wf?.settlement?.diff, "escaping worktree must produce no settlement diff").toBeUndefined();
		expect(parsed.integration?.included ?? [], "escaping worktree must not be included in integration").not.toContain("wf-evil");

		// Read-only get_wf must not touch the outside git repository at all (no objects written, HEAD unchanged).
		expect(git(outside, "count-objects", "-v")).toBe(objectsBefore);
		expect(git(outside, "rev-parse", "HEAD")).toBe(outsideHead);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

it("rack/member-tasks legacy roster paths: a real member worktree-index record (root = project repository root) still computes settlement drift", () => {
	const git = (cwd: string, ...args: string[]): string =>
		execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const dir = mkdtempSync(join(tmpdir(), "steward-index-drift-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	try {
		git(dir, "init", "-b", "main");
		git(dir, "config", "user.email", "test@example.com");
		git(dir, "config", "user.name", "Test");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "base.ts"), "export const v = 1;\n", "utf8");
		git(dir, "add", ".");
		git(dir, "commit", "-m", "base");
		const baseCommit = git(dir, "rev-parse", "HEAD");

		// Real member worktree cut from the base branch with one commit ahead.
		const memberWorktrees = join(paths.members, "eng-worker-Bo-w1", "worktrees");
		mkdirSync(memberWorktrees, { recursive: true });
		const wtPath = join(memberWorktrees, "wf-ok");
		git(dir, "worktree", "add", "-b", "steward/wf-ok", wtPath, "main");
		writeFileSync(join(wtPath, "src", "base.ts"), "export const v = 2; // task\n", "utf8");
		git(wtPath, "add", ".");
		git(wtPath, "commit", "-m", "task change");
		// The base branch advances on the same file (base drift).
		writeFileSync(join(dir, "src", "base.ts"), "export const v = 1; // base advanced\n", "utf8");
		git(dir, "add", ".");
		git(dir, "commit", "-m", "base advance");

		const now = 1_700_000_000_000;
		writeFileSync(
			paths.team,
			JSON.stringify({
				revision: 1,
				departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
				members: {
					m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
					w1: { name: "w1", codename: "Bo", role: "worker", department: "eng", generation: 1 },
				},
			}),
			"utf8",
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }), "utf8");
		writeFileSync(
			join(paths.root, "workflows.json"),
			JSON.stringify({
				version: 3,
				workflows: {
					"wf-ok": {
						version: 3,
						id: "wf-ok",
						owner: "m1",
						ownerDepartment: "eng",
						round: 1,
						reworkCount: 0,
						contributors: [],
						entryNodes: ["impl"],
						outputNodes: ["impl"],
						status: "awaiting_settlement",
						worktreeId: "wf-ok",
						nodes: {
							impl: { id: "impl", kind: "agent", state: "done", pipe: "summary", target: "w1", title: "Impl", activations: 1, updatedAt: now },
						},
						nodeOrder: ["impl"],
						edges: [],
						edgeStates: {},
						edgeSeq: 0,
						activitySeq: 0,
						createdAt: now,
						roundStartedAt: now,
						updatedAt: now,
					},
				},
			}),
			"utf8",
		);
		mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
		writeFileSync(
			join(paths.root, "worktree-index", "wf-ok.json"),
			JSON.stringify({
				taskId: "wf-ok",
				kind: "task",
				owner: "w1",
				ownerGeneration: 1,
				branch: "steward/wf-ok",
				base: "main",
				baseCommit,
				createdAt: 1,
				// Real host-style record: `root` is the project repository root (outside the team state dir).
				root: dir,
				path: wtPath,
			}),
			"utf8",
		);

		// READY keeps the settlement drift line for a boss-direct/default-team style worktree without a dept worktree.
		const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready");
		expect(ready, `settlement drift must survive the trusted-root validation (actual:\n${ready})`).toContain("Base drift:");

		// JSON snapshot: diff + drift + integration preview all resolved from the in-state worktree using the project root.
		const parsed = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json", ["diff", "integration"]),
		) as {
			workflows?: Array<{
				id?: string;
				settlement?: {
					diff?: { files?: number; touchedFiles?: string[] };
					drift?: Record<string, unknown> | null;
				};
			}>;
			integration?: { included?: string[] };
		};
		const wf = (parsed.workflows ?? []).find((w) => w.id === "wf-ok");
		expect(wf?.settlement?.drift, "settlement drift must be computed for a real in-state worktree").toBeTruthy();
		expect(wf?.settlement?.diff?.touchedFiles ?? [], "settlement diff still reads the in-state worktree").toContain("src/base.ts");
		expect(parsed.integration?.included ?? [], "integration preview still includes the in-state worktree").toContain("wf-ok");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
