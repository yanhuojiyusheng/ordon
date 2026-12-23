import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { bossActiveWorktreeEditGuard, draftToolGate } from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.js";
import { createTalkTool } from "../../src/tools/boss/talk.js";
import { hireToolDocs } from "../../src/tools/hire-schema.js";
import { bgTaskToolDocs, boardToolDocs, deptToolDocs, fireToolDocs, noteToolDocs, planToolDocs, talkToolDocs } from "../../src/tools/org-tool-schemas.js";
import { poolToolDocs } from "../../src/tools/pool-schema.js";
import { createWfToolDocs, finishWfToolDocs, getWfToolDocs, updateWfToolDocs } from "../../src/tools/wf-schema.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { GetWfJsonSnapshot, LiveToolRegistrySnapshot } from "../../src/workflow/wf-snapshot.js";
import { createWorktree, departmentWorktreeId } from "../../src/workflow/worktree.js";

const tempDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length) {
		try {
			await runtimes.pop()!.stop();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-capabilities-"));
	tempDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "README.md"), "# test\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

/** Realistic Pi default Boss tool registry: `read`/`bash`/`edit`/`write`/`codemode` + Steward tools active, while `grep`/`find`/`ls` are registered `direct` but inactive. */
function defaultBossPiRegistry(overrides?: Partial<LiveToolRegistrySnapshot>): LiveToolRegistrySnapshot {
	return {
		allTools: [
			{ name: "read", exposure: "direct" },
			{ name: "grep", exposure: "direct" },
			{ name: "find", exposure: "direct" },
			{ name: "ls", exposure: "direct" },
			{ name: "write", exposure: "direct" },
			{ name: "edit", exposure: "direct" },
			{ name: "bash", exposure: "direct" },
			{ name: "codemode", exposure: "model-only" },
			{ name: "create_wf", exposure: "model-only" },
			{ name: "update_wf", exposure: "model-only" },
			{ name: "finish_wf", exposure: "model-only" },
			{ name: "get_wf", exposure: "direct" },
			{ name: "talk", exposure: "model-only" },
			{ name: "board", exposure: "model-only" },
			{ name: "note", exposure: "model-only" },
			{ name: "plan", exposure: "model-only" },
			{ name: "hire", exposure: "model-only" },
			{ name: "fire", exposure: "model-only" },
			{ name: "dept", exposure: "model-only" },
			{ name: "pool", exposure: "model-only" },
			{ name: "worktree", exposure: "model-only" },
			{ name: "bg_task", exposure: "model-only" },
			{ name: "pause", exposure: "model-only" },
			{ name: "resume", exposure: "model-only" },
			{ name: "wait", exposure: "model-only" },
			{ name: "mcp__docs__search", exposure: "codemode" },
		],
		activeTools: [
			"read",
			"bash",
			"edit",
			"write",
			"codemode",
			"create_wf",
			"update_wf",
			"finish_wf",
			"get_wf",
			"talk",
			"board",
			"note",
			"plan",
			"hire",
			"fire",
			"dept",
			"pool",
			"worktree",
			"bg_task",
			"pause",
			"resume",
			"wait",
		],
		...overrides,
	};
}

function createRuntime(dir: string, getLiveToolRegistry?: () => LiveToolRegistrySnapshot | undefined): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		...(getLiveToolRegistry ? { getLiveToolRegistry } : {}),
	});
	runtimes.push(rt);
	return rt;
}

function fakeCtx(): ExtensionToolContext {
	return {} as ExtensionToolContext;
}

describe("capability discovery (exposure markers, get_wf capabilities, and structured guard codes)", () => {
	it("tags all model-only tool descriptions with [model-only] and get_wf with [model + codemode]", () => {
		for (const scope of ["boss", "member"] as const) {
			expect(createWfToolDocs(scope).description).toContain("[model-only]");
			expect(updateWfToolDocs(scope).description).toContain("[model-only]");
			expect(finishWfToolDocs(scope).description).toContain("[model-only]");
			expect(getWfToolDocs(scope).description).toContain("[model + codemode]");
			expect(hireToolDocs(scope).description).toContain("[model-only]");
			expect(fireToolDocs(scope).description).toContain("[model-only]");
			expect(deptToolDocs(scope).description).toContain("[model-only]");
			expect(poolToolDocs(scope).description).toContain("[model-only]");
			expect(boardToolDocs(scope).description).toContain("[model-only]");
			expect(noteToolDocs(scope).description).toContain("[model-only]");
			expect(planToolDocs(scope).description).toContain("[model-only]");
			expect(bgTaskToolDocs(scope).description).toContain("[model-only]");
		}
		expect(talkToolDocs("boss").description).toContain("[model-only]");
		expect(talkToolDocs("manager", "eng").description).toContain("[model-only]");
		expect(talkToolDocs("worker", "eng").description).toContain("[model-only]");
	});

	it("reports live Boss capabilities and dynamic restrictions (EMPTY_TEAM_BOOTSTRAP, ACTIVE_ISOLATED_WORKTREES, PAUSED) in text and json", async () => {
		const dir = initGitProject();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		let liveRegistry: LiveToolRegistrySnapshot | undefined = defaultBossPiRegistry();
		const rt = createRuntime(dir, () => liveRegistry);

		// 1) Empty team bootstrap with live Pi registry (grep/find/ls registered direct but NOT active!)
		const bootJson = JSON.parse(rt.getWfText("boss", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(bootJson.section).toBe("capabilities");
		expect(bootJson.capabilities?.role).toBe("boss");
		expect(bootJson.capabilities?.registrySource).toBe("live");
		expect(bootJson.capabilities?.codemode).toBe(true);
		expect(bootJson.capabilities?.restrictions.map((r) => r.code)).toContain("EMPTY_TEAM_BOOTSTRAP");
		const talkCap = bootJson.capabilities?.tools.find((t) => t.name === "talk");
		expect(talkCap?.exposure).toBe("model-only");
		expect(talkCap?.status).toBe("restricted");
		expect(talkCap?.code).toBe("EMPTY_TEAM_BOOTSTRAP");
		const getWfCap = bootJson.capabilities?.tools.find((t) => t.name === "get_wf");
		expect(getWfCap?.exposure).toBe("model + codemode");
		expect(getWfCap?.status).toBe("available");
		const readCap = bootJson.capabilities?.tools.find((t) => t.name === "read");
		expect(readCap).toMatchObject({ status: "available", exposure: "model + codemode" });
		// Inactive Pi default tools MUST NOT falsely report available!
		for (const inactiveName of ["grep", "find", "ls"]) {
			const cap = bootJson.capabilities?.tools.find((t) => t.name === inactiveName);
			expect(cap).toMatchObject({ status: "unavailable", exposure: "none" });
			expect(cap?.reason).toMatch(/not active/i);
		}
		// External MCP codemode-only tool is blocked during empty-team bootstrap
		const mcpBootCap = bootJson.capabilities?.tools.find((t) => t.name === "mcp__docs__search");
		expect(mcpBootCap).toMatchObject({
			status: "restricted",
			exposure: "codemode-only",
			code: "EMPTY_TEAM_BOOTSTRAP",
		});

		// Structured error codes on create_wf / talk / draftToolGate during empty-team bootstrap
		const createTool = createCreateWfTool(() => rt);
		const talkTool = createTalkTool(() => rt);
		const blockedCreate = await createTool.execute(
			"c-1",
			{ target: "alice", goal: "do work" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(blockedCreate.isError).toBe(true);
		expect((blockedCreate.details as { code?: string }).code).toBe("EMPTY_TEAM_BOOTSTRAP");

		const blockedTalk = await talkTool.execute(
			"t-1",
			{ target: "alice", text: "hi" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(blockedTalk.isError).toBe(true);
		expect((blockedTalk.details as { code?: string }).code).toBe("EMPTY_TEAM_BOOTSTRAP");

		const gateBlocked = draftToolGate(
			{ toolName: "write", input: { path: "README.md" } },
			{ blocked: "empty team", shellGate: () => ({ allow: false }) },
		);
		expect(gateBlocked?.block).toBe(true);
		expect(gateBlocked?.code).toBe("EMPTY_TEAM_BOOTSTRAP");

		// 2) Hire team + create active isolated worktree -> ACTIVE_ISOLATED_WORKTREES
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", role: "manager", department: "eng" },
			{ name: "w1", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);
		rt.reload();

		createWorktree({ root: dir, taskId: "wf-active-1", owner: "w1", department: "eng" });

		const activeJson = JSON.parse(rt.getWfText("boss", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(activeJson.capabilities?.restrictions.map((r) => r.code)).toContain("ACTIVE_ISOLATED_WORKTREES");
		const editToolCap = activeJson.capabilities?.tools.find((t) => t.name === "edit");
		expect(editToolCap?.status).toBe("restricted");
		expect(editToolCap?.exposure).toBe("model + codemode");
		expect(editToolCap?.code).toBe("ACTIVE_ISOLATED_WORKTREES");
		expect(editToolCap?.related).toContain("wf-active-1");
		// Once team is hired, MCP codemode tool becomes available as codemode-only
		expect(activeJson.capabilities?.tools.find((t) => t.name === "mcp__docs__search")).toMatchObject({
			status: "available",
			exposure: "codemode-only",
		});

		// Verify codemode inactive & codemode.mode === "only" reflect live Pi registry immediately
		liveRegistry = defaultBossPiRegistry({
			activeTools: defaultBossPiRegistry().activeTools.filter((n) => n !== "codemode"),
		});
		const noCmJson = JSON.parse(rt.getWfText("boss", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(noCmJson.capabilities?.codemode).toBe(false);
		expect(noCmJson.capabilities?.tools.find((t) => t.name === "read")).toMatchObject({
			status: "available",
			exposure: "model-only",
		});
		expect(noCmJson.capabilities?.tools.find((t) => t.name === "get_wf")).toMatchObject({
			status: "available",
			exposure: "model-only",
		});
		expect(noCmJson.capabilities?.tools.find((t) => t.name === "mcp__docs__search")).toMatchObject({
			status: "unavailable",
			exposure: "none",
			code: "CODEMODE_DISABLED",
		});

		liveRegistry = defaultBossPiRegistry({ codemodeMode: "only" });
		const cmOnlyJson = JSON.parse(rt.getWfText("boss", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(cmOnlyJson.capabilities?.tools.find((t) => t.name === "read")).toMatchObject({
			status: "available",
			exposure: "codemode-only",
		});
		expect(cmOnlyJson.capabilities?.tools.find((t) => t.name === "get_wf")).toMatchObject({
			status: "available",
			exposure: "codemode-only",
		});
		expect(cmOnlyJson.capabilities?.tools.find((t) => t.name === "talk")).toMatchObject({
			status: "available",
			exposure: "model-only",
		});
		liveRegistry = defaultBossPiRegistry();

		const activeText = rt.getWfText("boss", { section: "capabilities" });
		expect(activeText).toContain("[CAPABILITIES]");
		expect(activeText).toContain("[ACTIVE_ISOLATED_WORKTREES]");
		expect(activeText).toContain("wf-active-1");

		// bossActiveWorktreeEditGuard emits structured code + related
		const wtGuard = bossActiveWorktreeEditGuard(
			{ toolName: "edit", input: { path: "README.md" } },
			{ cwd: dir, activeWorktrees: [{ taskId: "wf-active-1", branch: "steward/wf-active-1" }] },
		);
		expect(wtGuard?.block).toBe(true);
		expect(wtGuard?.code).toBe("ACTIVE_ISOLATED_WORKTREES");
		expect(wtGuard?.related).toEqual(["wf-active-1"]);

		// Skip-level talk to eng worker emits SKIP_LEVEL_MANAGER_GUARD + related
		const skipTalk = await talkTool.execute(
			"t-skip",
			{ target: "w1", text: "direct ping" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(skipTalk.isError).toBe(true);
		expect((skipTalk.details as { code?: string; related?: string[] }).code).toBe("SKIP_LEVEL_MANAGER_GUARD");
		expect((skipTalk.details as { related?: string[] }).related).toEqual(["w1"]);

		// 3) Paused state -> PAUSED restriction & structured error code on create_wf
		(rt as unknown as { paused: boolean }).paused = true;
		const pausedJson = JSON.parse(rt.getWfText("boss", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(pausedJson.capabilities?.paused).toBe(true);
		expect(pausedJson.capabilities?.restrictions.map((r) => r.code)).toContain("PAUSED");
		const pausedCreate = await createTool.execute(
			"c-paused",
			{ target: "m1", goal: "blocked by pause" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(pausedCreate.isError).toBe(true);
		expect((pausedCreate.details as { code?: string }).code).toBe("PAUSED");
	});

	it("reports accurate Manager, Reviewer, and Worker capabilities on both Host and disk-side Rack paths", async () => {
		const dir = initGitProject();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", role: "manager", department: "eng" },
			{ name: "r1", role: "reviewer", department: "eng" },
			{ name: "w1", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);

		// Manager before worktree init -> DEPARTMENT_WORKTREE_REQUIRED
		const mgrBefore = JSON.parse(rt.getWfText("m1", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(mgrBefore.capabilities?.role).toBe("manager");
		expect(mgrBefore.capabilities?.restrictions.map((r) => r.code)).toContain("DEPARTMENT_WORKTREE_REQUIRED");

		// Disk-side Rack read for manager matches
		const diskMgrBefore = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "capabilities", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(diskMgrBefore.capabilities?.restrictions.map((r) => r.code)).toContain("DEPARTMENT_WORKTREE_REQUIRED");

		// After worktree init -> restriction clears
		const initRes = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
		expect(initRes.ok).toBe(true);
		const mgrAfter = JSON.parse(rt.getWfText("m1", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(mgrAfter.capabilities?.restrictions.map((r) => r.code)).not.toContain("DEPARTMENT_WORKTREE_REQUIRED");

		// Disk-side Rack read for reviewer WITH live session registry -> READ_ONLY_ROLE blocks write/edit/mcp__*
		const reviewerLiveRegistry: LiveToolRegistrySnapshot = {
			allTools: [
				{ name: "read", exposure: "direct" },
				{ name: "grep", exposure: "direct" },
				{ name: "find", exposure: "direct" },
				{ name: "ls", exposure: "direct" },
				{ name: "bash", exposure: "direct" },
				{ name: "codemode", exposure: "model-only" },
				{ name: "get_wf", exposure: "direct" },
				{ name: "talk", exposure: "model-only" },
				{ name: "plan", exposure: "model-only" },
				{ name: "deliver", exposure: "model-only" },
				{ name: "report", exposure: "model-only" },
				{ name: "wait", exposure: "model-only" },
				{ name: "mcp__github__search", exposure: "deferred" },
			],
			activeTools: ["read", "grep", "find", "ls", "bash", "codemode", "get_wf", "talk", "plan", "deliver", "report", "wait"],
		};
		const diskRev = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"r1",
				"reviewer",
				undefined,
				1,
				"capabilities",
				undefined,
				undefined,
				"json",
				undefined,
				undefined,
				reviewerLiveRegistry,
				true,
			),
		) as GetWfJsonSnapshot;
		expect(diskRev.capabilities?.registrySource).toBe("live");
		expect(diskRev.capabilities?.restrictions.map((r) => r.code)).toContain("READ_ONLY_ROLE");
		expect(diskRev.capabilities?.tools.find((t) => t.name === "write")).toBeUndefined();
		expect(diskRev.capabilities?.tools.find((t) => t.name === "grep")).toMatchObject({
			status: "available",
			exposure: "model + codemode",
		});
		expect(diskRev.capabilities?.tools.find((t) => t.name === "get_wf")).toMatchObject({
			status: "available",
			exposure: "model + codemode",
		});
		expect(diskRev.capabilities?.tools.find((t) => t.name === "deliver")).toMatchObject({
			status: "available",
			exposure: "model-only",
		});
		expect(diskRev.capabilities?.tools.find((t) => t.name === "mcp__github__search")).toMatchObject({
			status: "unavailable",
			exposure: "none",
			code: "READ_ONLY_ROLE",
		});

		// Without a live registry, unverified tools MUST report "unknown" (never falsely "available")
		const headlessRt = createRuntime(dir);
		const headlessBoss = JSON.parse(
			headlessRt.getWfText("boss", { section: "capabilities", format: "json" }),
		) as GetWfJsonSnapshot;
		expect(headlessBoss.capabilities?.registrySource).toBe("unavailable");
		expect(headlessBoss.capabilities?.tools.find((t) => t.name === "grep")).toMatchObject({
			status: "unknown",
			exposure: "unknown",
		});
		expect(headlessBoss.capabilities?.tools.find((t) => t.name === "read")).toMatchObject({
			status: "unknown",
			exposure: "unknown",
		});

		// Disk-side fallback without live registry still marks reviewer write as unavailable [READ_ONLY_ROLE] and grep as unknown
		const diskRevFallback = JSON.parse(
			readMemberTasksFromDisk(paths.root, "r1", "reviewer", undefined, 1, "capabilities", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(diskRevFallback.capabilities?.registrySource).toBe("unavailable");
		expect(diskRevFallback.capabilities?.tools.find((t) => t.name === "write")).toMatchObject({
			status: "unavailable",
			exposure: "none",
			code: "READ_ONLY_ROLE",
		});
		expect(diskRevFallback.capabilities?.tools.find((t) => t.name === "grep")).toMatchObject({
			status: "unknown",
			exposure: "unknown",
		});

		const diskRevText = readMemberTasksFromDisk(
			paths.root,
			"r1",
			"reviewer",
			undefined,
			1,
			"capabilities",
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			reviewerLiveRegistry,
			true,
		);
		expect(diskRevText).toContain("[CAPABILITIES]");
		expect(diskRevText).toContain("Registry: live");
		expect(diskRevText).toContain("[READ_ONLY_ROLE]");
	});

	it("clears DEPARTMENT_WORKTREE_REQUIRED for uppercased/non-ASCII department names after worktree init (json and text)", async () => {
		const dir = initGitProject();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		// Uppercase (and non-ASCII/CJK) department names get a hashed main-branch id (`dept-u-<12hex>`), not `dept-<name>`.
		const dept = "QA-Review";
		expect(departmentWorktreeId(dept)).toMatch(/^dept-u-[0-9a-f]{12}$/);
		hireMembers(team, paths, [{ name: "m2", role: "manager", department: dept }]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const diskBeforeText = readMemberTasksFromDisk(
			paths.root,
			"m2",
			"manager",
			undefined,
			1,
			"capabilities",
			undefined,
			undefined,
			"text",
		);
		expect(diskBeforeText).toContain("[DEPARTMENT_WORKTREE_REQUIRED]");

		const initRes = rt.ensureDepartmentWorktree(dept, { owner: "m2", assigner: "boss" });
		expect(initRes.ok).toBe(true);
		if (initRes.ok) expect(initRes.record.taskId).toBe(departmentWorktreeId(dept));

		const hostAfter = JSON.parse(rt.getWfText("m2", { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		expect(hostAfter.capabilities?.restrictions.map((r) => r.code)).not.toContain("DEPARTMENT_WORKTREE_REQUIRED");

		const diskAfterJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m2", "manager", undefined, 1, "capabilities", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(diskAfterJson.capabilities?.restrictions.map((r) => r.code)).not.toContain("DEPARTMENT_WORKTREE_REQUIRED");

		const diskAfterText = readMemberTasksFromDisk(
			paths.root,
			"m2",
			"manager",
			undefined,
			1,
			"capabilities",
			undefined,
			undefined,
			"text",
		);
		expect(diskAfterText).toContain("[CAPABILITIES]");
		expect(diskAfterText).not.toContain("[DEPARTMENT_WORKTREE_REQUIRED]");
	});
});
