
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { runOrdonCommand } from "../../src/extension/ordon.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { createDepartment } from "../../src/team/department.ts";
import { fireMembers, hireMembers, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.ts";
import {
	aggregateModulesForDisplay,
	extractModuleFromPath,
	extractModulesFromPaths,
	formatMemberProfilesView,
	MemberProfilesStoreError,
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	recordMemberTaskCompletion,
	resetMemberProfiles,
	scoreModuleFamiliarity,
} from "../../src/workflow/member-profile.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readTaskHistoryAll } from "../../src/workflow/task-history.ts";
import { freshTemplateRepo, trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, { branch: "master", files: { ".gitignore": ".ordon-tmp-owner.json\n", "src/team/approval.ts": "export const a = 1;\n", "src/project/paths.ts": "export const p = 1;\n", "src/workflow/engine.ts": "export const w = 1;\n", "src/tui/panel.ts": "export const u = 1;\n" }, userName: "Test", userEmail: "test@example.com", commitMessage: "init repo" });
}

function setupRuntime(tag: string) {
	const dir = freshGitRepo(tag);
	const rt = new OrdonRuntime({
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
	it("normalizes source, test, package, doc, and config paths while ignoring ordon state and node_modules", () => {
		expect(extractModuleFromPath("src/team/approval.ts")).toBe("team");
		expect(extractModuleFromPath("./src/team/approval.ts:10-42")).toBe("team");
		expect(extractModuleFromPath("test/workflow/write-scope.test.ts")).toBe("workflow");
		expect(extractModuleFromPath("src/index.ts")).toBe("src");
		expect(extractModuleFromPath("src/team/")).toBe("team");
		expect(extractModuleFromPath("packages/core/src/main.ts")).toBe("core");
		expect(extractModuleFromPath("packages/core/src/auth/login.ts")).toBe("core/auth");
		expect(extractModuleFromPath("src/workflow/worktree/prune.ts")).toBe("workflow/worktree");
		expect(extractModuleFromPath("src/workflow/worktree/")).toBe("workflow/worktree");
		expect(extractModuleFromPath("test/workflow/worktree/prune.test.ts")).toBe("workflow/worktree");
		expect(extractModuleFromPath("src/tui/view/feed.ts")).toBe("tui/view");
		expect(extractModuleFromPath("src/workflow/__tests__/foo.ts")).toBe("workflow");
		expect(extractModuleFromPath("docs/DESIGN.md")).toBe("docs");
		expect(extractModuleFromPath("README.md")).toBe("docs");
		expect(extractModuleFromPath("package.json")).toBe("config");
		expect(extractModuleFromPath(".pi/ordon/tmp/notes.md")).toBeUndefined();
		expect(extractModuleFromPath("sub/.pi/ordon/teams/1230/logs/a.log")).toBeUndefined();
		expect(extractModuleFromPath("node_modules/pkg/index.js")).toBeUndefined();
		expect(extractModuleFromPath("packages/core/node_modules/pkg/index.js")).toBeUndefined();
		expect(extractModuleFromPath("/home/wxy/project/ordon/src/workflow/runtime.ts")).toBeUndefined();
		expect(extractModuleFromPath("C:\\Users\\dev\\src\\workflow\\runtime.ts")).toBeUndefined();
		expect(extractModuleFromPath("~/src/workflow/runtime.ts")).toBeUndefined();
		expect(extractModuleFromPath("https://example.com/src/workflow/runtime.ts")).toBeUndefined();
		expect(extractModuleFromPath("gateQueue")).toBeUndefined();

		expect(
			extractModulesFromPaths([
				"src/team/approval.ts",
				"src/team/authz.ts",
				"test/team/approval.test.ts",
				"src/project/paths.ts",
				"src/workflow/worktree/prune.ts",
				"/home/wxy/project/ordon/src/workflow/runtime.ts",
				".pi/ordon/tmp/scratch.md",
			]),
		).toEqual(["team", "project", "workflow/worktree"]);
	});

	it("scores exact 2-level submodule familiarity above parent-domain familiarity and rolls up submodules cleanly in profile views", () => {
		const worktreePro = { "workflow/worktree": { count: 2, lastAt: 200 } };
		const graphPro = { "workflow/graph": { count: 2, lastAt: 200 } };
		const parentPro = { workflow: { count: 2, lastAt: 200 } };
		const uiPro = { "tui/view": { count: 5, lastAt: 200 } };

		expect(scoreModuleFamiliarity(worktreePro, ["workflow/worktree"])).toBe(4);
		expect(scoreModuleFamiliarity(graphPro, ["workflow/worktree"])).toBe(2);
		expect(scoreModuleFamiliarity(parentPro, ["workflow/worktree"])).toBe(2);
		expect(scoreModuleFamiliarity(uiPro, ["workflow/worktree"])).toBe(0);
		// Multi-submodule target must not double-count a single parent-domain entry.
		expect(scoreModuleFamiliarity(graphPro, ["workflow/worktree", "workflow/tasks"])).toBe(2);

		const busyModules = {
			"workflow/worktree": { count: 4, lastAt: 400 },
			"workflow/tasks": { count: 3, lastAt: 300 },
			"workflow/graph": { count: 2, lastAt: 200 },
			"workflow/delivery": { count: 1, lastAt: 100 },
			"tui/view": { count: 2, lastAt: 250 },
			team: { count: 1, lastAt: 150 },
		};
		const rolled = aggregateModulesForDisplay(busyModules, 4, 3);
		expect(rolled.omittedGroups).toBe(0);
		expect(rolled.groups.map((g) => g.name)).toEqual(["workflow", "tui/view", "team"]);
		expect(rolled.groups[0]?.count).toBe(10);
		expect(rolled.groups[0]?.children.map((c) => `${c.name}×${c.count}`)).toEqual(["worktree×4", "tasks×3", "graph×2"]);
		expect(rolled.groups[0]?.omittedChildren).toBe(1);

		const store = {
			version: 1 as const,
			profiles: {
				"w1#1": {
					name: "w1",
					generation: 1,
					doneCount: 10,
					firstPassCount: 9,
					reworkCount: 1,
					modules: busyModules,
					recentTasks: [],
					updatedAt: 400,
				},
			},
		};
		const subject = [{ name: "w1", codename: "Ada", role: "worker", generation: 1 }];
		const compact = formatMemberProfilesView(subject, store);
		expect(compact).toContain("modules: workflow (10: worktree×4, tasks×3, graph×2, +1), tui/view (2), team (1)");

		const detailed = formatMemberProfilesView(subject, store, { detailed: true });
		expect(detailed).toContain("workflow       10 tasks (worktree×4, tasks×3, graph×2, delivery×1)");
		expect(detailed).toContain("tui/view       2 tasks");

		const byParent = formatMemberProfilesView(subject, store, { moduleFilter: "workflow" });
		expect(byParent).toContain("w1 (Ada)");
		const bySub = formatMemberProfilesView(subject, store, { moduleFilter: "workflow/worktree" });
		expect(bySub).toContain("w1 (Ada)");
		const byMiss = formatMemberProfilesView(subject, store, { moduleFilter: "rack" });
		expect(byMiss).toContain('No member profiles match module "rack".');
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

		// 2) Second task touching `team` with v2 delivery -> done=2, first-pass=2, reworks=0, modules: team(2), project(1).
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
		expect(baiProf?.firstPassCount).toBe(2);
		expect(baiProf?.reworkCount).toBe(0);
		expect(baiProf?.modules.team?.count).toBe(2);
		expect(baiProf?.modules.project?.count).toBe(1);
		expect(baiProf?.modules.tui).toBeUndefined();
		const rawFile = readFileSync(rt.paths.memberProfiles, "utf8");
		expect(rawFile).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

		const expProf = store.profiles[profileKey("exp", 1)];
		expect(expProf?.doneCount).toBe(1);
		expect(expProf?.firstPassCount).toBe(1);
		expect(expProf?.modules.workflow?.count).toBe(1);

		// Boss get_wf({ section: "profiles" }) is read-only and returns formatted objective summary.
		const bossGetWf = createGetWfTool(() => rt);
		expect(Object.keys(bossGetWf.parameters.properties)).not.toContain("reset");
		const listRes = await bossGetWf.execute("g-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(listRes.isError).toBeFalsy();
		const listText = contentText(listRes);
		expect(listText).toContain("[MEMBER PROFILES]");
		expect(listText).toContain("bai (Bai) · worker");
		expect(listText).toContain("modules: team (2), project (1)");
		expect(listText).toContain("done: 2 · first-pass: 2 · reworks: 0");

		// Module filter narrows to matching member.
		const modRes = await bossGetWf.execute("g-2", { section: "profiles", module: "workflow" }, undefined, undefined, fakeToolCtx(dir));
		expect(modRes.isError).toBeFalsy();
		expect(contentText(modRes)).toContain("exp (Scout)");
		expect(contentText(modRes)).not.toContain("bai (Bai)");

		// Rehiring same name (generation 2) starts with a clean slate (H3).
		fireMembers(rt.team, rt.paths, ["bai"]);
		hireMembers(rt.team, rt.paths, [{ name: "bai", codename: "BaiNew", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);
		const gen2Res = await bossGetWf.execute("g-3", { section: "profiles", member: "bai" }, undefined, undefined, fakeToolCtx(dir));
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
		const bossGetWf = createGetWfTool(() => rt);
		const bossList = await bossGetWf.execute("b-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(bossList.isError).toBeFalsy();
		const bossText = contentText(bossList);
		expect(bossText).toContain("lead (Lead) · manager [dept: eng]");
		expect(bossText).toContain("dept modules:");
		expect(bossText).toContain("workflow (1)");
		expect(bossText).not.toContain("subw");
		expect(bossText).not.toContain("Yan");

		// Boss filtering by module "workflow" matches the sitting manager via `dept modules`.
		const bossMod = await bossGetWf.execute("b-2", { section: "profiles", module: "workflow" }, undefined, undefined, fakeToolCtx(dir));
		expect(bossMod.isError).toBeFalsy();
		expect(contentText(bossMod)).toContain("lead (Lead)");

		// Boss explicitly requesting hidden subordinate `subw` is blocked by direct-chain boundary.
		const bossHidden = await bossGetWf.execute("b-3", { section: "profiles", member: "subw" }, undefined, undefined, fakeToolCtx(dir));
		expect(bossHidden.isError).toBe(true);
		expect(contentText(bossHidden)).toContain("Direct-chain boundary");

		// JSON format must preserve the same error markers instead of wrapping the refusal as a successful envelope.
		const bossHiddenJson = await bossGetWf.execute(
			"b-4",
			{ section: "profiles", member: "subw", format: "json" },
			undefined,
			undefined,
			fakeToolCtx(dir),
		);
		expect(bossHiddenJson.isError).toBe(true);
		expect((bossHiddenJson.details as { ok?: boolean }).ok).toBe(false);
		expect(contentText(bossHiddenJson).startsWith("Direct-chain boundary: ")).toBe(true);

		// Manager `lead` via member get_wf sees direct subordinate `subw` directly (disk read, zero RPC).
		const mgrTool = createMemberGetWfTool((wfId, section, filter) =>
			readMemberTasksFromDisk(rt.paths.root, "lead", "manager", wfId, 1, section, filter),
		);
		const mgrList = await mgrTool.execute("m-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(mgrList.isError).toBeFalsy();
		expect(contentText(mgrList)).toContain("subw (Yan) · worker");
		expect(contentText(mgrList)).toContain("done: 1 · first-pass: 1 · reworks: 0");
		expect(contentText(mgrList)).not.toContain("directw");

		// Ordinary worker can inspect self, but cannot inspect another member.
		const workerTool = createMemberGetWfTool((wfId, section, filter) =>
			readMemberTasksFromDisk(rt.paths.root, "subw", "worker", wfId, 1, section, filter),
		);
		const selfRes = await workerTool.execute("w-1", { section: "profiles" }, undefined, undefined, fakeToolCtx(dir));
		expect(selfRes.isError).toBeFalsy();
		expect(contentText(selfRes)).toContain("subw (Yan)");
		const otherRes = await workerTool.execute("w-2", { section: "profiles", member: "lead" }, undefined, undefined, fakeToolCtx(dir));
		expect(otherRes.isError).toBe(true);
		expect(contentText(otherRes)).toContain("Direct-chain boundary");
		const otherJson = await workerTool.execute(
			"w-3",
			{ section: "profiles", member: "lead", format: "json" },
			undefined,
			undefined,
			fakeToolCtx(dir),
		);
		expect(otherJson.isError).toBe(true);
		expect((otherJson.details as { ok?: boolean }).ok).toBe(false);
		expect(contentText(otherJson).startsWith("Direct-chain boundary: ")).toBe(true);
	});

	it("backfills once from task-history.jsonl on cold start and lets CLI /ordon profile reset without deleting task-history.jsonl", async () => {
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
			enterOrdon: () => {},
			leaveOrdon: () => {},
			sendToBoss: () => {},
		};

		// 1) `/ordon profile` backfills both members from history.
		await runOrdonCommand("profile", cliDeps as never);
		const initialOut = notifications.at(-1)?.text ?? "";
		expect(initialOut).toContain("bai (Bai)");
		expect(initialOut).toContain("modules: team (1)");
		expect(initialOut).toContain("yan (Yan)");
		expect(initialOut).toContain("done: 1 · first-pass: 0 · reworks: 2");

		// 2) `/ordon profile reset bai` clears ONLY bai and writes member-profiles.json so history never resurrects bai.
		await runOrdonCommand("profile reset bai", cliDeps as never);
		expect(existsSync(rt.paths.memberProfiles)).toBe(true);
		const afterOneReset = readMemberProfiles(profileStorageOf(rt.paths).profilesPath, profileStorageOf(rt.paths).historyPaths);
		expect(afterOneReset.profiles[profileKey("bai", 1)]).toBeUndefined();
		expect(afterOneReset.profiles[profileKey("yan", 1)]?.doneCount).toBe(1);
		// task-history.jsonl remains completely intact!
		expect(readTaskHistoryAll(rt.paths).length).toBe(2);

		// 3) `/ordon profile reset all` clears everyone while preserving task-history.jsonl.
		await runOrdonCommand("profile reset all", cliDeps as never);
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
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-profile-corrupt-")));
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
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-profile-future-")));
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
			enterOrdon: () => {},
			leaveOrdon: () => {},
			sendToBoss: () => {},
		};
		await expect(runOrdonCommand("profile reset all", cliDeps as never)).resolves.toBeUndefined();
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
