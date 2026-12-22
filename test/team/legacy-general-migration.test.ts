/**
 * Regression (Daphne D3): the legacy "general" department migration used to run only on the in-memory runtime copy,
 * so the next `commitRosterChange`/`commitRecall` re-read the unmigrated `team.json` from disk and wrote it back,
 * resurrecting `department: "general"` in memory and on disk (and dropping members out of the boss-direct tier).
 * `loadTeam` now migrates on every read, so all re-read/write paths agree and the migration is idempotent.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { departmentOf } from "../../src/team/department.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function legacyMember(name: string, codename: string, role: string, department: string) {
	return { name, codename, role, department, hiredAt: "2026-01-01", sessionFile: "" };
}

function legacyRoster(dir: string, extra: Record<string, unknown> = {}) {
	return {
		version: 1,
		createdAt: "2026-01-01T00:00:00.000Z",
		root: dir,
		departments: [{ name: "general", manager: "g1", members: ["g1", "w1", "w2"] }],
		members: {
			g1: legacyMember("g1", "Olaf", "manager", "general"),
			w1: legacyMember("w1", "Ada", "worker", "general"),
			w2: legacyMember("w2", "Bob", "worker", "general"),
		},
		...extra,
	};
}

function makePaths(prefix: string) {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths };
}

function diskTeam(paths: ReturnType<typeof stewardPaths>) {
	return JSON.parse(readFileSync(paths.team, "utf8")) as {
		departments: Array<{ name: string }>;
		members: Record<string, { department?: string }>;
		recalls?: Array<{ name: string; member: { department?: string } }>;
	};
}

describe("legacy general department migration on loadTeam", () => {
	it("loadTeam migrates the legacy general roster in memory, is idempotent, and keeps real departments", () => {
		const { dir, paths } = makePaths("steward-legacy-general-load-");
		writeFileSync(
			paths.team,
			JSON.stringify({
				version: 1,
				createdAt: "2026-01-01T00:00:00.000Z",
				root: dir,
				departments: [
					{ name: "general", manager: "g1", members: ["g1"] },
					{ name: "docs", manager: "m1", members: ["m1", "w3"] },
				],
				members: {
					g1: legacyMember("g1", "Olaf", "manager", "general"),
					m1: legacyMember("m1", "Nel", "manager", "docs"),
					w3: legacyMember("w3", "Otis", "worker", "docs"),
				},
			}),
			"utf8",
		);

		const team = loadTeam(paths);
		expect(team.departments.map((d) => d.name), "only the fake general department is removed").toEqual(["docs"]);
		expect(departmentOf(team.members.g1!), "a legacy general member becomes boss-direct").toBe("");
		expect(departmentOf(team.members.m1!), "a real department membership is untouched").toBe("docs");
		expect(departmentOf(team.members.w3!), "a real department worker is untouched").toBe("docs");
		expect(team.departments[0]?.members.sort(), "the real department roster is preserved").toEqual(["m1", "w3"]);

		const again = loadTeam(paths);
		expect(again.departments.map((d) => d.name)).toEqual(["docs"]);
		expect(departmentOf(again.members.g1!)).toBe("");
	});

	it("rt.fire and rt.recall never write the unmigrated general roster back to memory or disk", async () => {
		const { dir, paths } = makePaths("steward-legacy-general-fire-");
		writeFileSync(paths.team, JSON.stringify(legacyRoster(dir)), "utf8");

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-legacy-general", deliverToBoss: () => {} });
		trackRuntime(rt);
		expect(departmentOf(rt.reload().members.w1!), "the constructed runtime is migrated").toBe("");

		// Fire one member: commitRosterChange re-reads the roster from disk before writing.
		const fired = await rt.fire(["w2"], "boss");
		expect(fired.ok, fired.message).toBe(true);
		expect(departmentOf(rt.reload().members.w1!), "in-memory w1 must stay boss-direct after fire").toBe("");
		expect(rt.reload().departments.some((d) => d.name === "general"), "no general department in memory").toBe(false);
		const afterFire = diskTeam(paths);
		expect(afterFire.departments.some((d) => d.name === "general"), "no general department on disk after fire").toBe(false);
		expect(afterFire.members.w1?.department, "on-disk w1 must be boss-direct after fire").toBe("");
		expect(afterFire.recalls?.find((r) => r.name === "w2")?.member.department, "the recall snapshot is migrated too").toBe("");

		// Recall the fired member: commitRecall re-reads the roster from disk again before restoring.
		const recalled = await rt.recall("w2");
		expect(recalled.ok, recalled.message).toBe(true);
		expect(departmentOf(rt.reload().members.w2!), "recalled w2 stays boss-direct").toBe("");
		const afterRecall = diskTeam(paths);
		expect(afterRecall.departments.some((d) => d.name === "general"), "no general department on disk after recall").toBe(false);
		expect(afterRecall.members.w2?.department, "on-disk w2 must be boss-direct after recall").toBe("");
	});

	it("a legacy recall snapshot holding department general is migrated on load and recall", async () => {
		const { dir, paths } = makePaths("steward-legacy-general-recall-");
		const now = Date.now();
		writeFileSync(
			paths.team,
			JSON.stringify(
				legacyRoster(dir, {
					departments: [],
					members: { g1: legacyMember("g1", "Olaf", "manager", "general") },
					recalls: [
						{
							name: "w3",
							member: legacyMember("w3", "Otis", "worker", "general"),
							firedAt: now,
							deadline: now + 30 * 60_000,
							reason: "fire",
						},
					],
				}),
			),
			"utf8",
		);

		const loaded = loadTeam(paths);
		expect(loaded.recalls?.[0]?.member.department, "the load-time migration clears the recall snapshot").toBe("");

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-legacy-general-recall", deliverToBoss: () => {} });
		trackRuntime(rt);
		const recalled = await rt.recall("w3");
		expect(recalled.ok, recalled.message).toBe(true);
		expect(departmentOf(rt.reload().members.w3!), "the recalled member is boss-direct").toBe("");
		const disk = diskTeam(paths);
		expect(disk.departments.some((d) => d.name === "general"), "no general department is resurrected on disk").toBe(false);
		expect(disk.members.w3?.department, "on-disk recalled member stays boss-direct").toBe("");
	});

	it("demotes a recalled legacy general manager to worker so boss-direct never holds a manager", async () => {
		const { dir, paths } = makePaths("steward-legacy-general-recall-mgr-");
		const now = Date.now();
		writeFileSync(
			paths.team,
			JSON.stringify(
				legacyRoster(dir, {
					departments: [],
					members: { w1: legacyMember("w1", "Ada", "worker", "") },
					recalls: [
						{
							name: "gm1",
							member: legacyMember("gm1", "Olaf", "manager", "general"),
							firedAt: now,
							deadline: now + 30 * 60_000,
							reason: "fire",
						},
					],
				}),
			),
			"utf8",
		);

		const loaded = loadTeam(paths);
		expect(loaded.recalls?.[0]?.member.department).toBe("");
		expect(loaded.recalls?.[0]?.member.role).toBe("worker");

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-legacy-general-recall-mgr", deliverToBoss: () => {} });
		trackRuntime(rt);
		const recalled = await rt.recall("gm1");
		expect(recalled.ok, recalled.message).toBe(true);
		const restored = rt.reload().members.gm1!;
		expect(departmentOf(restored)).toBe("");
		expect(restored.role).toBe("worker");
	});

	it("teardown safety: a normal roster round-trips through fire/recall unchanged", async () => {
		const { dir, paths } = makePaths("steward-legacy-general-normal-");
		writeFileSync(
			paths.team,
			JSON.stringify({
				version: 1,
				createdAt: "2026-01-01T00:00:00.000Z",
				root: dir,
				departments: [{ name: "docs", manager: "m1", members: ["m1", "w1"] }],
				members: {
					m1: legacyMember("m1", "Nel", "manager", "docs"),
					w1: legacyMember("w1", "Ada", "worker", "docs"),
				},
			}),
			"utf8",
		);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-legacy-normal", deliverToBoss: () => {} });
		trackRuntime(rt);
		const fired = await rt.fire(["w1"], "boss");
		expect(fired.ok, fired.message).toBe(true);
		const recalled = await rt.recall("w1");
		expect(recalled.ok, recalled.message).toBe(true);
		const disk = diskTeam(paths);
		expect(disk.departments.map((d) => d.name)).toEqual(["docs"]);
		expect(disk.members.w1?.department, "a real department survives fire/recall").toBe("docs");
	});
});
