import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { runStewardCommand } from "../../src/extension/steward.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { createDepartment } from "../../src/team/department.ts";
import { fireMembers, hireMembers, saveTeam } from "../../src/team/team.ts";
import { createGetTaskTool } from "../../src/tools/boss/get-task.ts";
import { createMemberGetTaskTool } from "../../src/tools/member/get-task.ts";
import {
	extractModuleFromPath,
	extractModulesFromPaths,
	MemberProfilesStoreError,
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	recordMemberTaskCompletion,
	resetMemberProfiles,
} from "../../src/workflow/member-profile.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readTaskHistoryAll } from "../../src/workflow/task-history.ts";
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
	mkdirSync(join(dir, "src", "team"), { recursive: true });
	mkdirSync(join(dir, "src", "project"), { recursive: true });
	mkdirSync(join(dir, "src", "workflow"), { recursive: true });
	mkdirSync(join(dir, "src", "tui"), { recursive: true });
	writeFileSync(join(dir, "src", "team", "approval.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "src", "project", "paths.ts"), "export const p = 1;\n", "utf8");
	writeFileSync(join(dir, "src", "workflow", "engine.ts"), "export const w = 1;\n", "utf8");
	writeFileSync(join(dir, "src", "tui", "panel.ts"), "export const u = 1;\n", "utf8");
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
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	return { dir, rt };
}

function fakeToolCtx(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}

function contentText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("\n");
}

describe("member profile module extraction", () => {
	it("normalizes source, test, package, doc, and config paths while ignoring steward state and node_modules", () => {
		expect(extractModuleFromPath("src/team/approval.ts")).toBe("team");
		expect(extractModuleFromPath("./src/team/approval.ts:10-42")).toBe("team");
		expect(extractModuleFromPath("test/workflow/write-scope.test.ts")).toBe("workflow");
		expect(extractModuleFromPath("src/index.ts")).toBe("src");
		expect(extractModuleFromPath("src/team/")).toBe("team");
		expect(extractModuleFromPath("packages/core/src/main.ts")).toBe("core");
		expect(extractModuleFromPath("docs/DESIGN.md")).toBe("docs");
		expect(extractModuleFromPath("README.md")).toBe("docs");
		expect(extractModuleFromPath("package.json")).toBe("config");
		expect(extractModuleFromPath(".pi/steward/tmp/notes.md")).toBeUndefined();
		expect(extractModuleFromPath("node_modules/pkg/index.js")).toBeUndefined();

		expect(
			extractModulesFromPaths([
				"src/team/approval.ts",
				"src/team/authz.ts",
				"test/team/approval.test.ts",
				"src/project/paths.ts",
				".pi/steward/tmp/scratch.md",
			]),
		).toEqual(["team", "project"]);
	});
});

describe("member profiles lifecycle, visibility, and CLI reset", () => {
	it("tracks objective done/first-pass/rework counts, familiar modules, explorer auto-close, M13 redaction, and ignores cancelled tasks", async () => {
		const { dir, rt } = setupRuntime("profile-lifecycle");
		hireMembers(rt.team, rt.paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "exp", codename: "Scout", role: "explorer", department: "" },
		]);
		saveTeam(rt.paths, rt.team);

		const boundDirs = new Map<string, string>();
		let round = 0;
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			if (member === "bai") {
				round += 1;
				if (round === 1) {
					writeFileSync(join(wtDir, "src", "team", "approval.ts"), "export const a = 2;\n", "utf8");
					writeFileSync(join(wtDir, "src", "project", "paths.ts"), "export const p = 2;\n", "utf8");
				} else {
					writeFileSync(join(wtDir, "src", "team", "approval.ts"), "export const a = 3;\n", "utf8");
				}
			}
			return { status: "done", text: "done" };
		};

		// 1) First-pass isolated task touching `team` and `project`.
		const t1 = await rt.createTask("bai", "Fix approval recovery with ghp_1234567890abcdef1234567890abcdef1234", "boss", undefined, {
			title: "approval recovery",
			isolate: true,
		});
		await rt.settlePending(5_000);
		const del1 = await rt.handleMemberRpc("bai", {
			kind: "deliver",
			requestId: "p-del-1",
			generation: 1,
			taskId: t1.taskId,
			fields: { summary: "Fixed approval recovery" },
			body: "## Summary\n\nFixed approval recovery",
			expectedVersion: 1,
		});
		expect(del1.ok).toBe(true);
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", merge: true });
		expect(fin1.ok).toBe(true);

		// 2) Reworked task touching `team` -> done=2, first-pass=1, reworks=1, modules: team(2), project(1).
		const t2 = await rt.createTask("bai", "Harden approval token ghp_1234567890abcdef1234567890abcdef1234", "boss", undefined, {
			isolate: true,
		});
		await rt.settlePending(5_000);
		await rt.handleMemberRpc("bai", {
			kind: "deliver",
			requestId: "p-del-2a",
			generation: 1,
			taskId: t2.taskId,
			fields: { summary: "First draft" },
			body: "## Summary\n\nFirst draft",
			expectedVersion: 1,
		});
		const rw = await rt.reworkTask("boss", t2.taskId, "Handle edge case");
		expect(rw.ok).toBe(true);
		await rt.settlePending(5_000);
		const del2b = await rt.handleMemberRpc("bai", {
			kind: "deliver",
			requestId: "p-del-2b",
			generation: 1,
			taskId: t2.taskId,
			fields: { summary: "Handled edge case", reworkResponse: "Added edge check" },
			body: "## Summary\n\nHandled edge case",
			expectedVersion: 2,
		});
		expect(del2b.ok, del2b.text).toBe(true);
		const fin2 = await rt.finishTask("boss", t2.taskId, { outcome: "done", merge: true });
		expect(fin2.ok).toBe(true);

		// 3) Cancelled task must NOT increment done / first-pass / reworks.
		const t3 = await rt.createTask("bai", "Aborted experiment", "boss", undefined, { files: ["src/tui/panel.ts"] });
		await rt.settlePending(5_000);
		await rt.finishTask("boss", t3.taskId, { outcome: "cancelled" });

		// 4) Explorer auto-close records completion using `files` fallback (auto-closed on turn settlement).
		const tExp = await rt.createTask("exp", "Recon workflow engine", "boss", undefined, {
			title: "recon workflow",
			files: ["src/workflow/engine.ts"],
		});
		await rt.settlePending(5_000);
		expect(rt.assignedTasks.get(tExp.taskId)).toBeUndefined();

		const store = readMemberProfiles(rt.paths.memberProfiles);
		const baiProf = store.profiles[profileKey("bai", 1)];
		expect(baiProf?.doneCount).toBe(2);
		expect(baiProf?.firstPassCount).toBe(1);
		expect(baiProf?.reworkCount).toBe(1);
		expect(baiProf?.modules.team?.count).toBe(2);
		expect(baiProf?.modules.project?.count).toBe(1);
		expect(baiProf?.modules.tui).toBeUndefined();
		const rawFile = readFileSync(rt.paths.memberProfiles, "utf8");
		expect(rawFile).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

		const expProf = store.profiles[profileKey("exp", 1)];
		expect(expProf?.doneCount).toBe(1);
		expect(expProf?.firstPassCount).toBe(1);
		expect(expProf?.modules.workflow?.count).toBe(1);

		// Boss get_task({ section: "profiles" }) is read-only and returns formatted objective summary.
		const bossGetTask = createGetTaskTool(() => rt);
		expect(Object.keys(bossGetTask.parameters.properties)).not.toContain("reset");
		const listRes = await bossGetTask.execute("g-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(listRes.isError).toBeFalsy();
		const listText = contentText(listRes);
		expect(listText).toContain("[MEMBER PROFILES]");
		expect(listText).toContain("bai (Bai) · worker");
		expect(listText).toContain("modules: team (2), project (1)");
		expect(listText).toContain("done: 2 · first-pass: 1 · reworks: 1");

		// Module filter narrows to matching member.
		const modRes = await bossGetTask.execute("g-2", { section: "profiles", module: "workflow" }, undefined, undefined, fakeToolCtx(dir));
		expect(modRes.isError).toBeFalsy();
		expect(contentText(modRes)).toContain("exp (Scout)");
		expect(contentText(modRes)).not.toContain("bai (Bai)");

		// Rehiring same name (generation 2) starts with a clean slate (H3).
		fireMembers(rt.team, rt.paths, ["bai"]);
		hireMembers(rt.team, rt.paths, [{ name: "bai", codename: "BaiNew", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);
		const gen2Res = await bossGetTask.execute("g-3", { section: "profiles", member: "bai" }, undefined, undefined, fakeToolCtx(dir));
		expect(gen2Res.isError).toBeFalsy();
		expect(contentText(gen2Res)).toContain("no completed tasks recorded yet");
	});

	it("enforces direct-chain boundaries, surfaces aggregated dept modules on sitting managers, and supports member get_task profiles", async () => {
		const { dir, rt } = setupRuntime("profile-direct-chain");
		hireMembers(rt.team, rt.paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "" },
			{ name: "subw", codename: "Yan", role: "worker", department: "" },
			{ name: "directw", codename: "Solo", role: "worker", department: "" },
		]);
		createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
		rt.team.members.subw!.department = "eng";
		saveTeam(rt.paths, rt.team);

		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		rt.pool.runTask = async (member) => {
			if (member === "subw") {
				const wtDir = boundDirs.get(member) ?? dir;
				writeFileSync(join(wtDir, "src", "workflow", "engine.ts"), "export const w = 2;\n", "utf8");
				writeFileSync(join(wtDir, "src", "tui", "panel.ts"), "export const u = 2;\n", "utf8");
			}
			return { status: "done", text: "done" };
		};

		// subw completes a task in eng touching `workflow` and `tui`.
		const tSub = await rt.createTask("subw", "Refine engine and panel", "lead", undefined, {
			title: "engine and panel",
			isolate: true,
		});
		await rt.settlePending(5_000);
		const delSub = await rt.handleMemberRpc("subw", {
			kind: "deliver",
			requestId: "dc-del",
			generation: 1,
			taskId: tSub.taskId,
			fields: { summary: "Refined" },
			body: "## Summary\n\nRefined",
			expectedVersion: 1,
		});
		expect(delSub.ok, delSub.text).toBe(true);
		const finSub = await rt.finishTask("lead", tSub.taskId, { outcome: "done", merge: true });
		expect(finSub.ok, finSub.message).toBe(true);

		// Boss view: shows `lead` with aggregated `dept modules: tui (1), workflow (1)`, hides `subw`!
		const bossGetTask = createGetTaskTool(() => rt);
		const bossList = await bossGetTask.execute("b-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(bossList.isError).toBeFalsy();
		const bossText = contentText(bossList);
		expect(bossText).toContain("lead (Lead) · manager [dept: eng]");
		expect(bossText).toContain("dept modules:");
		expect(bossText).toContain("workflow (1)");
		expect(bossText).not.toContain("subw");
		expect(bossText).not.toContain("Yan");

		// Boss filtering by module "workflow" matches the sitting manager via `dept modules`.
		const bossMod = await bossGetTask.execute("b-2", { section: "profiles", module: "workflow" }, undefined, undefined, fakeToolCtx(dir));
		expect(bossMod.isError).toBeFalsy();
		expect(contentText(bossMod)).toContain("lead (Lead)");

		// Boss explicitly requesting hidden subordinate `subw` is blocked by direct-chain boundary.
		const bossHidden = await bossGetTask.execute("b-3", { section: "profiles", member: "subw" }, undefined, undefined, fakeToolCtx(dir));
		expect(bossHidden.isError).toBe(true);
		expect(contentText(bossHidden)).toContain("Direct-chain boundary");

		// Manager `lead` via member get_task sees direct subordinate `subw` directly (disk read, zero RPC).
		const mgrTool = createMemberGetTaskTool((taskId, section, filter) =>
			readMemberTasksFromDisk(rt.paths.root, "lead", "manager", taskId, 1, section, filter),
		);
		const mgrList = await mgrTool.execute("m-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(mgrList.isError).toBeFalsy();
		expect(contentText(mgrList)).toContain("subw (Yan) · worker");
		expect(contentText(mgrList)).toContain("done: 1 · first-pass: 1 · reworks: 0");
		expect(contentText(mgrList)).not.toContain("directw");

		// Ordinary worker can inspect self, but cannot inspect another member.
		const workerTool = createMemberGetTaskTool((taskId, section, filter) =>
			readMemberTasksFromDisk(rt.paths.root, "subw", "worker", taskId, 1, section, filter),
		);
		const selfRes = await workerTool.execute("w-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(selfRes.isError).toBeFalsy();
		expect(contentText(selfRes)).toContain("subw (Yan)");
		const otherRes = await workerTool.execute("w-2", { section: "profiles", member: "lead" }, undefined, undefined, fakeToolCtx(dir));
		expect(otherRes.isError).toBe(true);
		expect(contentText(otherRes)).toContain("Direct-chain boundary");
	});

	it("backfills once from task-history.jsonl on cold start and lets CLI /steward profile reset without deleting task-history.jsonl", async () => {
		const { rt } = setupRuntime("profile-cli-reset");
		hireMembers(rt.team, rt.paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
		]);
		saveTeam(rt.paths, rt.team);

		// Seed legacy task-history.jsonl WITHOUT member-profiles.json to verify one-time cold-start backfill.
		const now = Date.now();
		appendTaskHistory(rt.paths, {
			version: 1,
			taskId: "t-hist-1",
			assigner: "boss",
			assignerLabel: "boss",
			target: "bai",
			targetLabel: "Bai",
			targetGeneration: 1,
			department: "",
			title: "legacy approval fix",
			text: "Fix approval\n- files: src/team/approval.ts",
			outcome: "done",
			createdAt: now - 5_000,
			finishedAt: now - 1_000,
			durationMs: 4_000,
			closedBy: "boss",
			closedByLabel: "boss",
			reworkCount: 0,
		});
		appendTaskHistory(rt.paths, {
			version: 1,
			taskId: "t-hist-2",
			assigner: "boss",
			assignerLabel: "boss",
			target: "yan",
			targetLabel: "Yan",
			targetGeneration: 1,
			department: "",
			title: "tui polish",
			text: "Polish tui",
			outcome: "done",
			createdAt: now - 4_000,
			finishedAt: now,
			durationMs: 4_000,
			closedBy: "boss",
			closedByLabel: "boss",
			reworkCount: 2,
			touchedFiles: ["src/tui/panel.ts"],
		});
		expect(existsSync(rt.paths.memberProfiles)).toBe(false);

		const notifications: Array<{ text: string; level: string }> = [];
		const cliCtx = {
			hasUI: true,
			ui: {
				notify: (text: string, level: string) => notifications.push({ text, level }),
			},
		};
		const cliDeps = {
			runtime: rt,
			ctx: cliCtx,
			enterSteward: () => {},
			leaveSteward: () => {},
			sendToBoss: () => {},
		};

		// 1) `/steward profile` backfills both members from history.
		await runStewardCommand("profile", cliDeps as never);
		const initialOut = notifications.at(-1)?.text ?? "";
		expect(initialOut).toContain("bai (Bai)");
		expect(initialOut).toContain("modules: team (1)");
		expect(initialOut).toContain("yan (Yan)");
		expect(initialOut).toContain("done: 1 · first-pass: 0 · reworks: 2");

		// 2) `/steward profile reset bai` clears ONLY bai and writes member-profiles.json so history never resurrects bai.
		await runStewardCommand("profile reset bai", cliDeps as never);
		expect(existsSync(rt.paths.memberProfiles)).toBe(true);
		const afterOneReset = readMemberProfiles(profileStorageOf(rt.paths).profilesPath, profileStorageOf(rt.paths).historyPaths);
		expect(afterOneReset.profiles[profileKey("bai", 1)]).toBeUndefined();
		expect(afterOneReset.profiles[profileKey("yan", 1)]?.doneCount).toBe(1);
		// task-history.jsonl remains completely intact!
		expect(readTaskHistoryAll(rt.paths).length).toBe(2);

		// 3) `/steward profile reset all` clears everyone while preserving task-history.jsonl.
		await runStewardCommand("profile reset all", cliDeps as never);
		const afterAllReset = readMemberProfiles(profileStorageOf(rt.paths).profilesPath, profileStorageOf(rt.paths).historyPaths);
		expect(Object.keys(afterAllReset.profiles)).toEqual([]);
		expect(readTaskHistoryAll(rt.paths).length).toBe(2);
	});
});

describe("member profile store integrity", () => {
	const completion = {
		taskId: "t-new",
		target: "bai",
		generation: 1,
		title: "new completion",
		text: "new completion",
		finishedAt: 2_000,
		reworkCount: 0,
	};

	it("fails closed on corrupt profile JSON and preserves the original file for both record and reset", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-profile-corrupt-")));
		const storage = { profilesPath: join(dir, "member-profiles.json"), lockDir: join(dir, "locks") };
		const broken = '{ "version": 1, "profiles": ';
		writeFileSync(storage.profilesPath, broken, "utf8");

		expect(() => recordMemberTaskCompletion(storage, completion)).toThrow(MemberProfilesStoreError);
		expect(() => recordMemberTaskCompletion(storage, completion)).toThrow(/Cannot parse member profiles/);
		expect(readFileSync(storage.profilesPath, "utf8")).toBe(broken);
		expect(readMemberProfiles(storage.profilesPath).profiles).toEqual({});

		expect(() => resetMemberProfiles(storage, "all")).toThrow(MemberProfilesStoreError);
		expect(readFileSync(storage.profilesPath, "utf8")).toBe(broken);
	});

	it("fails closed on a future-version profile store instead of overwriting it with v1", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-profile-future-")));
		const storage = { profilesPath: join(dir, "member-profiles.json"), lockDir: join(dir, "locks") };
		const future = `${JSON.stringify({ version: 2, profiles: { "bai#1": { name: "bai", generation: 1, doneCount: 7 } } }, null, 2)}\n`;
		writeFileSync(storage.profilesPath, future, "utf8");

		expect(() => recordMemberTaskCompletion(storage, completion)).toThrow(/Unsupported member profiles version 2/);
		try {
			recordMemberTaskCompletion(storage, completion);
		} catch (error) {
			expect(error).toBeInstanceOf(MemberProfilesStoreError);
			expect((error as MemberProfilesStoreError).reason).toBe("unsupported-version");
		}
		expect(readFileSync(storage.profilesPath, "utf8")).toBe(future);
		expect(readMemberProfiles(storage.profilesPath).profiles).toEqual({});

		expect(() => resetMemberProfiles(storage, "bai")).toThrow(/Unsupported member profiles version 2/);
		expect(readFileSync(storage.profilesPath, "utf8")).toBe(future);
	});

	it("runtime resetMemberProfiles returns ok:false with a friendly message on corrupt/future stores instead of throwing (and CLI reset notifies instead of crashing)", async () => {
		const { rt } = setupRuntime("profile-reset-store-error");
		mkdirSync(dirname(rt.paths.memberProfiles), { recursive: true });
		const corrupt = '{ "version": 1, "profiles": ';
		writeFileSync(rt.paths.memberProfiles, corrupt, "utf8");
		for (const target of ["all", "bai"]) {
			const res = rt.resetMemberProfiles(target);
			expect(res.ok).toBe(false);
			expect(res.target).toBe(target);
			expect(res.clearedCount).toBe(0);
			expect(res.message).toContain("Cannot reset member profiles (corrupt store)");
			expect(res.message).toContain("left untouched");
			expect(readFileSync(rt.paths.memberProfiles, "utf8")).toBe(corrupt);
		}

		const notifications: Array<{ text: string; level: string }> = [];
		const cliDeps = {
			runtime: rt,
			ctx: { hasUI: true, ui: { notify: (text: string, level: string) => notifications.push({ text, level }) } },
			enterSteward: () => {},
			leaveSteward: () => {},
			sendToBoss: () => {},
		};
		await expect(runStewardCommand("profile reset all", cliDeps as never)).resolves.toBeUndefined();
		expect(notifications.at(-1)?.level).toBe("warning");
		expect(notifications.at(-1)?.text).toContain("Cannot reset member profiles (corrupt store)");
		expect(readFileSync(rt.paths.memberProfiles, "utf8")).toBe(corrupt);

		const future = `${JSON.stringify({ version: 2, profiles: {} })}\n`;
		writeFileSync(rt.paths.memberProfiles, future, "utf8");
		const res = rt.resetMemberProfiles("all");
		expect(res.ok).toBe(false);
		expect(res.message).toContain("Cannot reset member profiles (unsupported store version)");
		expect(readFileSync(rt.paths.memberProfiles, "utf8")).toBe(future);
	});
});
