import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createGetTaskTool } from "../../src/tools/boss/get-task.ts";
import { createMemberGetTaskTool } from "../../src/tools/member/get-task.ts";
import { PROFILE_NOT_FOUND_PREFIX, profileKey } from "../../src/workflow/member-profile.ts";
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

function fakeToolCtx(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}

function contentText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("\n");
}

function profileRecord(name: string, doneCount: number, modules: Record<string, { count: number; lastAt: number }> = {}) {
	return {
		name,
		generation: 1,
		doneCount,
		firstPassCount: doneCount,
		reworkCount: 0,
		modules,
		recentTasks: [],
		updatedAt: 1_000,
	};
}

function writeProfilesStore(root: string, records: Record<string, ReturnType<typeof profileRecord>>): void {
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "member-profiles.json"), JSON.stringify({ version: 1, profiles: records }), "utf8");
}

describe("get_task profiles metadata and section consistency", () => {
	it("reports section=profiles for module/member implicit profiles, including explicit section=ready, on both boss and member tools", async () => {
		const { dir, rt } = setupRuntime("profile-query-section");
		hireMembers(rt.team, rt.paths, [{ name: "bai", codename: "Bai", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);
		writeProfilesStore(rt.paths.root, {
			[profileKey("bai", 1)]: profileRecord("bai", 2, { workflow: { count: 2, lastAt: 2_000 } }),
		});

		const bossTool = createGetTaskTool(() => rt);
		const bossCases: Array<{
			params: { taskId?: string; section?: "all" | "plan" | "assigned" | "ready" | "profiles"; member?: string; module?: string };
			section: string;
			expectText: string;
		}> = [
			{ params: { module: "workflow" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { member: "bai" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { section: "ready", module: "workflow" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { section: "plan", member: "bai" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { section: "ready" }, section: "ready", expectText: "[READY]" },
			{ params: {}, section: "assigned", expectText: "" },
			{ params: { taskId: "t-missing", module: "workflow" }, section: "assigned", expectText: "not found" },
		];
		for (const [index, c] of bossCases.entries()) {
			const res = await bossTool.execute(`b-${index}`, c.params, undefined, undefined, fakeToolCtx(dir));
			expect(res.details).toMatchObject({ section: c.section });
			if (c.expectText) expect(contentText(res)).toContain(c.expectText);
			if (c.params.taskId) expect(res.isError).toBe(true);
		}

		const memberTool = createMemberGetTaskTool((taskId, section, filter) =>
			readMemberTasksFromDisk(rt.paths.root, "bai", "worker", taskId, 1, section, filter),
		);
		const memberCases: Array<{
			params: { taskId?: string; section?: "all" | "ready" | "profiles"; member?: string; module?: string };
			section: string;
			expectText: string;
		}> = [
			{ params: {}, section: "all", expectText: "[MY TASKS" },
			{ params: { section: "ready" }, section: "ready", expectText: "[READY]" },
			{ params: { module: "workflow" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { member: "bai" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { section: "ready", module: "workflow" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { section: "ready", member: "bai" }, section: "profiles", expectText: "[MEMBER PROFILES" },
			{ params: { taskId: "t-missing", module: "workflow" }, section: "all", expectText: "No unclosed tasks you can view" },
		];
		for (const [index, c] of memberCases.entries()) {
			const res = await memberTool.execute(`m-${index}`, c.params, undefined, undefined, fakeToolCtx(dir));
			expect(res.details).toMatchObject({ section: c.section });
			if (c.expectText) expect(contentText(res)).toContain(c.expectText);
			if (c.params.taskId) expect(res.isError).toBe(true);
		}
	});

	it("manager falls back to self-only profiles when team.json is missing", async () => {
		const root = trackTempDir(mkdtempSync(join(tmpdir(), "steward-profile-fallback-")));
		writeProfilesStore(root, {
			[profileKey("lead", 1)]: profileRecord("lead", 2, { workflow: { count: 1, lastAt: 1_000 } }),
			[profileKey("ghost", 1)]: profileRecord("ghost", 5),
		});
		expect(existsSync(join(root, "team.json"))).toBe(false);

		const list = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles");
		expect(list).toContain("[MEMBER PROFILES]");
		expect(list).toContain("lead · manager");
		expect(list).toContain("done: 2");
		expect(list).not.toContain("ghost");

		const byModule = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { module: "workflow" });
		expect(byModule).toContain("lead · manager");
		expect(byModule).not.toContain("ghost");

		const tool = createMemberGetTaskTool((taskId, section, filter) =>
			readMemberTasksFromDisk(root, "lead", "manager", taskId, 1, section, filter),
		);
		const selfRes = await tool.execute("f-1", { section: "profiles", member: "lead" }, undefined, undefined, fakeToolCtx(root));
		expect(selfRes.isError).toBeFalsy();
		expect(contentText(selfRes)).toContain("lead · manager");
		expect(contentText(selfRes)).toContain("done: 2");

		const other = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: "ghost" });
		expect(other).toBe(`${PROFILE_NOT_FOUND_PREFIX}ghost`);
	});
});
