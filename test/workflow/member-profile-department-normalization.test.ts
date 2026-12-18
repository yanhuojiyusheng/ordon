import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { profileKey, profileStorageOf } from "../../src/workflow/member-profile.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n", "utf8");
	writeFileSync(join(dir, "README.md"), "# fixture\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init repo");
	return dir;
}

function setupRuntime(tag: string) {
	const dir = freshGitRepo(tag);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	return { dir, rt };
}

function profileRecord(name: string, modules: Record<string, { count: number; lastAt: number }>) {
	return {
		name,
		generation: 1,
		doneCount: 1,
		firstPassCount: 1,
		reworkCount: 0,
		modules,
		recentTasks: [],
		updatedAt: 1_000,
	};
}

describe("member profile department normalization", () => {
	it("aggregates manager department modules when a legacy department snapshot carries outer whitespace", () => {
		const { rt } = setupRuntime("profile-dept-normalization");
		hireMembers(rt.team, rt.paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "Research" },
			{ name: "submgr", codename: "Submgr", role: "manager", department: "Research Sub", parentDepartment: "Research" },
			{ name: "w1", codename: "W1", role: "worker", department: "Research" },
			{ name: "w2", codename: "W2", role: "worker", department: "Research Sub" },
			{ name: "w3", codename: "W3", role: "worker", department: "" },
		]);
		saveTeam(rt.paths, rt.team);
		// Simulate a legacy roster snapshot whose manager department was persisted with outer whitespace.
		rt.team.members.lead!.department = " Research ";
		saveTeam(rt.paths, rt.team);

		const storage = profileStorageOf(rt.paths);
		mkdirSync(storage.profilesPath.replace(/\/[^/]+$/, ""), { recursive: true });
		writeFileSync(
			storage.profilesPath,
			JSON.stringify({
				version: 1,
				profiles: {
					[profileKey("w1", 1)]: profileRecord("w1", { workflow: { count: 2, lastAt: 2_000 } }),
					[profileKey("w2", 1)]: profileRecord("w2", { team: { count: 3, lastAt: 3_000 } }),
					[profileKey("w3", 1)]: profileRecord("w3", { outsider: { count: 9, lastAt: 4_000 } }),
				},
			}),
			"utf8",
		);

		const detailed = rt.getMemberProfilesText({ member: "lead", includeAll: true });
		expect(detailed).toContain("[dept: Research]");
		expect(detailed).not.toContain("[dept:  Research ]");
		expect(detailed).toContain("dept modules:");
		expect(detailed).toMatch(/workflow\s+2 tasks/);
		expect(detailed).toMatch(/team\s+3 tasks/);
		expect(detailed).not.toContain("outsider");

		const list = rt.getMemberProfilesText({ includeAll: true });
		expect(list).toContain("dept modules: team (3), workflow (2)");
		expect(list).not.toContain("dept modules: team (3), workflow (2), outsider");
	});
});
