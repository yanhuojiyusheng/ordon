/** Migrated from the old `scripts/unit/project-state.mjs` (native Vitest); case titles kept verbatim. */
import { afterEach, expect, it, vi } from "vitest";
import { waitChildExit } from "../helpers/fixture.ts";
import * as __load0 from "../../src/project/config.js";
import * as __load9 from "../../src/project/lock.js";
import * as __load5 from "../../src/project/paths.js";
import { reportFile, ordonPaths, wipeOrdonState } from "../../src/project/paths.js";
import * as __load8 from "../../src/project/tmp-cleanup.js";
import * as __load4 from "../../src/rack/host.js";
import { ROLE_TOOLS, toolsForRole } from "../../src/rack/rack-protocol.js";
import { ensureDirs, hireMembers, loadTeam, readBoard, saveTeam, writeBoard } from "../../src/team/team.js";
import * as __load6 from "../../src/team/types.js";
import * as __load1 from "../../src/tools/boss/index.js";
import * as __load2 from "../../src/tools/member/index.js";
import * as __load3 from "../../src/tools/member/plan.js";
import * as __load12 from "../../src/tui/view/feed.js";
import * as __load10 from "../../src/workflow/metrics.js";
import * as __load7 from "../../src/workflow/readonly.js";
import * as __load13 from "../../src/workflow/repo-map.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import * as statusModule from "../../src/workflow/status.js";
import * as __load11 from "../../src/workflow/task-history.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";
import type { TaskMetricRecord } from "../../src/workflow/metrics.js";
import type { OrdonPaths } from "../../src/project/paths.js";
import type { Role } from "../../src/team/types.js";

import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	fileURLToPath,
} from "node:url";

// ---- Naming: use the codename in conversations, not the internal name ----

/**
 * The old `project-state.mjs` patched `(await import("node:fs")).default` in place plus `syncBuiltinESMExports()`
 * to inject transient lstat failures and count readFileSync calls. Under Vitest this is a self-contained `vi.mock("node:fs")`:
 * `src/` imports fs only by named imports, so one wrapper catches every production read path and unmatched calls delegate to the real implementation.
 * The boundary forbids touching `test/helpers/*` and `vitest.config.ts`, so it stays local to this file (same shape as lifecycle-status).
 */
const fsFaults = vi.hoisted(() => ({
	reads: [] as string[],
	counting: false,
	lstatHook: null as null | ((path: string) => { stub: unknown } | "pass"),
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const fdPaths = new Map<number, string>();
	// The non-blocking state readers open a descriptor first and read it afterwards, so the path hook must follow the descriptor too.
	const openSync = ((...args: Parameters<typeof real.openSync>) => {
		const fd = (real.openSync as (...a: unknown[]) => unknown)(...args);
		if (typeof fd === "number") fdPaths.set(fd, String(args[0]));
		return fd;
	}) as unknown as typeof real.openSync;
	const closeSync = ((fd: number) => {
		fdPaths.delete(fd);
		return real.closeSync(fd);
	}) as unknown as typeof real.closeSync;
	const readFileSync = ((target: string | number, ...rest: unknown[]) => {
		if (fsFaults.counting) {
			const path = typeof target === "number" ? fdPaths.get(target) : String(target);
			if (path !== undefined) fsFaults.reads.push(path);
		}
		return (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.readFileSync;
	const lstatSync = ((target: string, ...rest: unknown[]) => {
		const hooked = fsFaults.lstatHook?.(String(target));
		if (hooked !== undefined && hooked !== "pass") return hooked.stub;
		return (real.lstatSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.lstatSync;
	const wrapped = { ...real, openSync, closeSync, readFileSync, lstatSync };
	// Wrap `default` too, so the old `(await import("node:fs")).default.x` reset style cannot bypass the hooks.
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	fsFaults.counting = false;
	fsFaults.reads.length = 0;
	fsFaults.lstatHook = null;
});

/** Run a `.ts` file directly in a child process: strip-types + the `.js`->`.ts` resolution fallback inside `src/` (same loader as `test/helpers/child-probe`). */
const LOADER = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));
const SRC_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

it("receipts use the codename, not the internal name", async () => {
	const { dir } = freshProject("codename");
	const seen: string[] = [];
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			seen.push(text);
		},
	});
	runtime.start();
	await hireApproved(runtime, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
	expect(runtime.codenameOf("w1"), `codenameOf should return the codename, got ${runtime.codenameOf("w1")}`).toBe("Alex");
	expect(runtime.codenameOf("nobody"), "unknown members should fall back to name").toBe("nobody");
	runtime.stop();
});

// ---- Insert mode: no queueing ----
it("insert mode: new work is injected into the current turn when a member is busy, not queued", async () => {
	const { dir } = freshProject("insert");
	// Lay down a team.json that already has members, bypassing hire.
	const paths2 = ordonPaths(dir);
	ensureDirs(paths2);
	saveTeam(paths2, {
		root: dir,
		departments: [{ name: "docs" }],
		members: {
			w1: { name: "w1", codename: "Alex", role: "worker", department: "docs" },
		},
	} as unknown as Parameters<typeof saveTeam>[1]);

	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => {},
	});
	// Only the pool is replaced: the check is whether followUp is used at all and whether it really waits for settled.
	// It now goes through runTask (which reports the H4 three-state outcome), so that is what gets replaced.
	const calls: { name: string; text: string; state: string }[] = [];
	runtime.pool.runTask = async (name, text) => {
		calls.push({ name, text, state: runtime.memberContextOf(name)?.state ?? "" });
		return { status: "done", text: "done" };
	};
	runtime.start();
	await runtime.executeTask("t-test-1", "w1", "read package.json", reportFile(paths2, "t-test-1", "w1"));
	expect(calls.length, `executeTask should call runTask once, actual ${calls.length}`).toBe(1);
	expect(calls[0]!.name, `task dispatched to the wrong member: ${calls[0]!.name}`).toBe("w1");
	expect(calls[0]!.text.includes("New task t-test-1"), `the trigger message should identify the task id: ${calls[0]!.text}`).toBeTruthy();
	expect(calls[0]!.state.includes("read package.json"), "the active member state block [TASKS] should contain the full task text").toBeTruthy();
	expect(runtime.memberContextOf("w1")?.state.includes("t-test-1"), "after completion [TASKS] should list the pending_review task id").toBeTruthy();
	runtime.stop();
});

// ---- Role tool sets ----
it("role tool sets: reviewer has no write permission", () => {
	expect(!toolsForRole("reviewer").includes("write"), "reviewer should not have write").toBeTruthy();
	expect(!toolsForRole("reviewer").includes("edit"), "reviewer should not have edit").toBeTruthy();
	expect(toolsForRole("reviewer").includes("bash"), "reviewer must be able to run tests").toBeTruthy();
	expect(!toolsForRole("reviewer").includes("write"), "reviewer should not be able to write files").toBeTruthy();
	expect(toolsForRole("worker").includes("write"), "worker must be able to write").toBeTruthy();
	expect(toolsForRole("manager").includes("talk"), "manager must be able to delegate").toBeTruthy();
	expect(!toolsForRole("worker").includes("hire"), "worker should not be able to hire").toBeTruthy();
	expect(toolsForRole("unknown-role").join(), "an unknown role falls back to worker").toBe(ROLE_TOOLS.worker.join());
});

it("codemode: all roles include codemode, control-flow tools are model-only, config can toggle it, and the panel summarizes the first code line", async () => {
	const { pickConfig } = __load0;
	const { registerBossTools } = __load1;
	const { createMemberTools } = __load2;
	const { createMemberPlanTool } = __load3;
	const { rackSpawnEnv } = __load4;
	for (const role of ["manager", "worker", "reviewer"]) {
		expect(toolsForRole(role).includes("codemode"), `${role} default tool set should include codemode`).toBeTruthy();
		expect(toolsForRole(role).includes("plan"), `${role} default tool set should include plan`).toBeTruthy();
	}
	expect(toolsForRole("manager").includes("create_wf"), "manager default tool set should include create_wf").toBeTruthy();
	expect(toolsForRole("manager").includes("update_wf"), "manager default tool set should include update_wf").toBeTruthy();
	expect(toolsForRole("manager").includes("finish_wf"), "manager default tool set should include finish_wf").toBeTruthy();
	expect(toolsForRole("manager").includes("bg_task"), "manager default tool set should include bg_task").toBeTruthy();
	expect(!toolsForRole("worker").includes("create_wf"), "worker must not hold create_wf").toBeTruthy();
	expect(!toolsForRole("worker").includes("update_wf"), "worker must not hold update_wf").toBeTruthy();
	expect(!toolsForRole("worker").includes("finish_wf"), "worker must not hold finish_wf").toBeTruthy();
	expect(toolsForRole("worker").includes("bg_task"), "worker should hold tailored leaf bg_task").toBeTruthy();
	expect(toolsForRole("reviewer").includes("bg_task"), "reviewer should hold tailored leaf bg_task").toBeTruthy();
	expect(toolsForRole("explorer").includes("bg_task"), "explorer should hold tailored leaf bg_task").toBeTruthy();

	// Full two-sided exposure matrix: control flow / approval / org / destructive / state machine stay model-only, while the read-only get_wf opens to scripts for batch queries.
	type ToolShape = {
	name: string;
	description: string;
	exposure?: string;
	parameters?: { properties: Record<string, unknown> };
};
	const bossTools = new Map<string, ToolShape>();
	const unusedRuntime = undefined as unknown as ReturnType<Parameters<typeof registerBossTools>[1]>;
	registerBossTools(
		{ registerTool: (tool: ToolShape) => bossTools.set(tool.name, tool) } as unknown as Parameters<
			typeof registerBossTools
		>[0],
		() => unusedRuntime,
		() => {},
		() => {},
	);
	const expectedBossModelOnly = new Set([
		"wait", "pause", "resume", "hire", "fire", "dept", "pool", "worktree", "bg_task",
		"create_wf", "board", "note",
		"update_wf", "finish_wf", "plan", "talk",
	]);
	const expectedBossOpen = new Set(["get_wf"]);
	for (const [name, tool] of bossTools) {
		if (expectedBossModelOnly.has(name)) {
			expect(tool.exposure, `boss tool ${name} must be marked model-only`).toBe("model-only");
		} else {
			expect(expectedBossOpen.has(name), `unknown boss tool ${name} is not registered in the exposure matrix`).toBeTruthy();
			expect(tool.exposure, `boss tool ${name} should not be marked model-only`).not.toBe("model-only");
		}
	}
	expect(bossTools.get("get_wf")?.description.includes("tools.getWf"), "boss get_wf description should mention the codemode camelCase name tools.getWf").toBeTruthy();
	const bossPlanTool = bossTools.get("plan");
	expect("wfId" in bossPlanTool!.parameters!.properties && !("taskId" in bossPlanTool!.parameters!.properties), "boss plan should expose an optional wfId for multi-root workflows").toBeTruthy();
	expect("id" in bossTools.get("worktree")!.parameters!.properties && "ids" in bossTools.get("worktree")!.parameters!.properties && !("taskId" in bossTools.get("worktree")!.parameters!.properties), "boss worktree should expose id/ids instead of taskId/taskIds").toBeTruthy();
	expect("wfId" in bossTools.get("talk")!.parameters!.properties && !("taskId" in bossTools.get("talk")!.parameters!.properties), "boss talk should expose wfId instead of taskId").toBeTruthy();
	expect("wfId" in bossTools.get("note")!.parameters!.properties && !("taskId" in bossTools.get("note")!.parameters!.properties), "boss note should expose wfId instead of taskId").toBeTruthy();
	expect("wfId" in bossTools.get("bg_task")!.parameters!.properties && !("taskId" in bossTools.get("bg_task")!.parameters!.properties), "boss bg_task should expose wfId instead of taskId").toBeTruthy();
	const bossUpdateProps = bossTools.get("update_wf")!.parameters!.properties;
	expect(!("boundaries" in bossUpdateProps) && !("verify" in bossUpdateProps), "boss update_wf must not expose retired boundaries/verify fields").toBeTruthy();
	const bossPlanStepStatus = (bossPlanTool!.parameters!.properties as { steps?: { items?: { properties?: { status?: { enum?: string[] } } } } }).steps?.items?.properties?.status?.enum;
	expect(bossPlanStepStatus, "boss plan step status enum must be strictly 3-state").toEqual(["pending", "in_progress", "done"]);

	const memberToolsList = createMemberTools(toolsForRole("manager"), 1, "manager", "docs", () => true, () => {});
	const memberTools = new Map(memberToolsList.map((t) => [t.name, t]));
	const expectedMemberModelOnly = new Set([
		"wait", "hire", "fire", "dept", "pool", "worktree", "bg_task",
		"create_wf", "board", "note",
		"update_wf", "finish_wf", "plan", "talk", "deliver", "report",
	]);
	const expectedMemberOpen = new Set(["get_wf"]);
	for (const [name, tool] of memberTools) {
		if (expectedMemberModelOnly.has(name)) {
			expect(tool?.exposure, `member tool ${name} must be marked model-only`).toBe("model-only");
		} else {
			expect(expectedMemberOpen.has(name), `unknown member tool ${name} is not registered in the exposure matrix`).toBeTruthy();
			expect(tool?.exposure, `member tool ${name} should not be marked model-only`).not.toBe("model-only");
		}
	}
	expect(memberTools.get("get_wf")?.description.includes("tools.getWf"), "member get_wf description should mention the codemode camelCase name tools.getWf").toBeTruthy();

	const workerPlanTool = createMemberPlanTool(1, () => [], () => true, "worker");
	expect(workerPlanTool.exposure, "member plan should be marked model-only").toBe("model-only");
	for (const multiRole of ["manager", "worker", "reviewer"]) {
		const multiPlanTool = createMemberPlanTool(1, () => [], () => true, multiRole);
		expect("taskId" in multiPlanTool.parameters.properties, `plan for ${multiRole} (multi-active/restorable) should expose an optional taskId`).toBeTruthy();
	}

	// rackSpawnEnv: by default it forwards PI_CODEMODE_MAX_WORKERS according to rackSize, so 6 members on one rack do not starve on 2 slots, and an explicit config is respected.
	expect(rackSpawnEnv(6, {}).PI_CODEMODE_MAX_WORKERS, "rackSize=6 should forward PI_CODEMODE_MAX_WORKERS=6").toBe("6");
	expect(rackSpawnEnv(1, {}).PI_CODEMODE_MAX_WORKERS, "rackSize<2 keeps at least the default 2 slots").toBe("2");
	expect(rackSpawnEnv(6, { PI_CODEMODE_MAX_WORKERS: "12" }).PI_CODEMODE_MAX_WORKERS, "an explicit user PI_CODEMODE_MAX_WORKERS must not be overridden").toBe("12");
	expect(pickConfig({}, "config.json").codemode, "codemode should be enabled by default").toBe(true);
	expect(pickConfig({ codemode: false }, "config.json").codemode, "config should support disabling codemode").toBe(false);
	// The panel allows 0–100%; a config ratio >1 would silently disable the growth approval gate, so out-of-range values must fall back.
	expect(pickConfig({ growthApprovalThreshold: 1 }, "config.json").growthApprovalThreshold, "a 100% ratio is still legal").toBe(1);
	expect(
		pickConfig({ growthApprovalThreshold: 1.5 }, "config.json").growthApprovalThreshold,
		"a >1 ratio must fall back to the default instead of silently disabling approval",
	).toBe(__load6.DEFAULT_CONFIG.growthApprovalThreshold);
	const preview = statusModule.describeTool("codemode", {
		code: "// @options: {\"timeout_ms\": 5000}\n\nconst out = await tools.ls({});\nreturn out;",
	});
	expect(preview, `the panel should extract the first valid JS line: ${preview}`).toBe("codemode const out = await tools.ls({});");
	const planPreview = statusModule.describeTool("plan", {
		steps: [
			{ title: "map the call chain", status: "completed" },
			{ title: "add regression tests", status: "in_progress" },
		],
	});
	expect(planPreview, `the panel should preview progress for completed steps: ${planPreview}`).toBe("plan 1/2 · add regression tests");
});

it("config: maxDepartmentDepth above 6 remains valid instead of being silently clamped", () => {
	const { pickConfig } = __load0;
	expect(pickConfig({ maxDepartmentDepth: 3 }, "config.json").maxDepartmentDepth).toBe(3);
	expect(
		pickConfig({ maxDepartmentDepth: 1_000_000 }, "config.json").maxDepartmentDepth,
		"existing configs with deeper department trees must load their real depth unchanged",
	).toBe(1_000_000);
});

// ---- Board ----
it("board: ensureDirs creates an empty board.md that reads back after writing", () => {
	const { paths } = freshProject("board");
	expect(readBoard(paths), "should initially be empty").toBe("");
	writeBoard(paths, "# Goals\n- fix README\n");
	expect(readBoard(paths).includes("fix README"), "write-back failed").toBeTruthy();
});

// ---- State-dir compatibility ----
it("paths: the default team always lands in teams/default without falling back to the old flat dir; when old and new .ordon/teams/default coexist, the new location wins", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-legacy-roster-"));
	try {
		// Neither the old flat .pi/ordon/team.json nor .ordon/team.json is read again by the default-team fallback
		mkdirSync(join(dir, ".ordon"), { recursive: true });
		writeFileSync(join(dir, ".ordon", "team.json"), JSON.stringify({ members: { flatOld: { name: "flatOld", role: "worker" } } }));
		mkdirSync(join(dir, ".pi/ordon"), { recursive: true });
		writeFileSync(join(dir, ".pi/ordon", "team.json"), JSON.stringify({ members: { flatNew: { name: "flatNew", role: "worker" } } }));
		const defaultPaths = ordonPaths(dir);
		expect(defaultPaths.root, `the default team must land in teams/default: ${defaultPaths.root}`).toBe(join(dir, ".pi/ordon/teams/default"));
		expect(!loadTeam(defaultPaths).members.flatOld && !loadTeam(defaultPaths).members.flatNew, "must not fall back to reading the old flat team.json").toBeTruthy();

		// When old and new .ordon/teams/default coexist, an empty shell in the new location must not hide the old roster, and the new location wins as soon as it has its own team.json
		const legacyDef = join(dir, ".ordon/teams/default");
		mkdirSync(legacyDef, { recursive: true });
		const legacyPaths = ordonPaths(dir);
		expect(legacyPaths.root, `when the old .ordon/teams/default exists it should be read: ${legacyPaths.root}`).toBe(legacyDef);
		const oldTeam = loadTeam(legacyPaths);
		hireMembers(oldTeam, legacyPaths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(legacyPaths, oldTeam);

		const preferredDef = join(dir, ".pi/ordon/teams/default");
		mkdirSync(preferredDef, { recursive: true });
		const resumed = ordonPaths(dir);
		expect(resumed.root === legacyDef && loadTeam(resumed).members.w1, "when the new teams/default is only an empty shell the old roster should still be read").toBeTruthy();
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		expect(ordonPaths(dir).root, "when the new teams/default already has a roster use the new location, even if the team is empty").toBe(preferredDef);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("paths: half migration (old teams/default + new named teams) does not swallow the old roster; only a full migration switches to the new location", async () => {
	const pathsMod = __load5;
	const dir = mkdtempSync(join(tmpdir(), "ordon-half-migration-"));
	try {
		// Old layout: default team w1 lives in .ordon/teams/default, plus an old-style named team in .ordon/teams/legacy-foo.
		const legacy = join(dir, ".ordon");
		const legacyDef = join(legacy, "teams", "default");
		mkdirSync(legacyDef, { recursive: true });
		const oldPaths = ordonPaths(dir);
		expect(oldPaths.root, `when the new location does not exist the default team should land in the old teams/default: ${oldPaths.root}`).toBe(legacyDef);
		const oldTeam = loadTeam(oldPaths);
		hireMembers(oldTeam, oldPaths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(oldPaths, oldTeam);
		// Under the old layout a newly created named team still lands in the old dir (the new location did not exist yet); once the new location appears, new teams land there.
		expect(ordonPaths(dir, "fresh-foo").root, "a named team created under the pure old layout should land in the old dir").toBe(join(legacy, "teams", "fresh-foo"));
		const legacyNamed = ordonPaths(dir, "legacy-foo");
		expect(legacyNamed.root, `a legacy named team should stay in the old dir: ${legacyNamed.root}`).toBe(join(legacy, "teams", "legacy-foo"));
		mkdirSync(legacyNamed.root, { recursive: true });
		const legacyNamedTeam = loadTeam(legacyNamed);
		hireMembers(legacyNamedTeam, legacyNamed, [{ name: "lf1", role: "worker", department: "" }]);
		saveTeam(legacyNamed, legacyNamedTeam);

		// Partially ready new location: a partial migration created .pi/ordon/teams/new-foo while the default roster still lives only in the old dir.
		const preferred = join(dir, ".pi/ordon");
		const preferredDef = join(preferred, "teams", "default");
		const newNamedRoot = join(preferred, "teams", "new-foo");
		mkdirSync(newNamedRoot, { recursive: true });
		const newNamed = ordonPaths(dir, "new-foo");
		expect(newNamed.root, `an existing named team dir should be used in place: ${newNamed.root}`).toBe(newNamedRoot);
		mkdirSync(newNamed.root, { recursive: true });
		const newNamedTeam = loadTeam(newNamed);
		hireMembers(newNamedTeam, newNamed, [{ name: "nf1", role: "worker", department: "" }]);
		saveTeam(newNamed, newNamedTeam);

		// Half-migrated restart: the default team still reads the old teams/default and the group is not split apart.
		const half = ordonPaths(dir);
		expect(half.root, `during half migration the default team should keep reading the old teams/default: ${half.root}`).toBe(legacyDef);
		expect(loadTeam(half).members.w1, "a half-migration restart must not read the default roster as empty").toBeTruthy();
		expect(half.team === join(legacyDef, "team.json") && half.tasks === join(legacyDef, "tasks.json"), "roster and ledgers stay together in the old dir, never split apart").toBeTruthy();
		const names = pathsMod.listTeamNames(dir);
		expect(names.includes("legacy-foo") && names.includes("new-foo"), `both old and new named teams should be listed: ${names.join(",")}`).toBeTruthy();
		expect(ordonPaths(dir, "fresh-bar").root, "during half migration a newly created named team should land in the new location").toBe(join(preferred, "teams", "fresh-bar"));
		expect(pathsMod.teamExists(dir, "legacy-foo") && pathsMod.teamExists(dir, "new-foo"), "both named teams should count as existing").toBeTruthy();
		expect(ordonPaths(dir, "legacy-foo").root === legacyNamed.root && loadTeam(ordonPaths(dir, "legacy-foo")).members.lf1, "the legacy named team entry still works").toBeTruthy();
		expect(pathsMod.activeTeamFile(dir), "the project pointer is a project-level file and writes to the new location").toBe(join(preferred, "active-team"));

		// Activating an old-style named team: the pointer is written in the new location but still recognises a team living in the old dir.
		pathsMod.writeActiveTeam(dir, "legacy-foo");
		expect(pathsMod.readActiveTeam(dir), "an active-team pointing at a named team in the old dir should take effect").toBe("legacy-foo");
		expect(ordonPaths(dir).root, `resolving the pointer should land on the named team in the old dir: ${ordonPaths(dir).root}`).toBe(legacyNamed.root);
		pathsMod.writeActiveTeam(dir, "default");

		// Full migration: the new location's teams/default has its own team.json -> the default team switches there and the old data is kept as-is.
		mkdirSync(preferredDef, { recursive: true });
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify(oldTeam));
		const migrated = ordonPaths(dir);
		expect(migrated.root === preferredDef && loadTeam(migrated).members.w1, "after a full migration the new location roster should be read").toBeTruthy();
		expect(existsSync(join(legacyDef, "team.json")) && loadTeam(oldPaths).members.w1, "old data must not be overwritten or deleted").toBeTruthy();

		// Conflict: when both locations hold a complete roster the new location wins, and the old file is still kept as-is.
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		expect(ordonPaths(dir, "default").root, "conflicting data defers to the new location").toBe(preferredDef);
		expect(loadTeam(oldPaths).members.w1, "on conflict the old roster is not rewritten").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- Clear all settings ----
it("clear: removes both old and new teams/default dirs while keeping the project-level config.json and other named teams", () => {
	const { dir, paths } = freshProject("wipe");
	// Create some content so this is not merely deleting empty dirs; also place the project shared config, which clear must not wipe.
	writeFileSync(paths.projectConfig, JSON.stringify({ maxTeamSize: 20 }));
	writeFileSync(join(paths.root, "team.json"), JSON.stringify({ members: { w1: {} } }));
	mkdirSync(join(dir, ".ordon/teams/default"), { recursive: true });
	writeFileSync(join(dir, ".ordon/teams/default/team.json"), "{}");
	const { removed } = wipeOrdonState(dir);
	expect(removed.length, `should remove two locations, actual ${removed.join(",")}`).toBe(2);
	expect(!existsSync(paths.root), ".pi/ordon/teams/default still exists").toBeTruthy();
	expect(!existsSync(join(dir, ".ordon/teams/default")), ".ordon/teams/default still exists").toBeTruthy();
	expect(existsSync(paths.projectConfig), "clearing the default team must not delete the project-level .pi/ordon/config.json").toBeTruthy();
	// Idempotent: a second clear does not throw and returns empty.
	expect(wipeOrdonState(dir).removed.length, "the second run should have nothing left to delete").toBe(0);
	// Must not touch code or another plugin's state.
	expect(existsSync(join(dir, ".pi")), "the .pi directory was deleted by mistake").toBeTruthy();
});

it("read-only sandbox: reviewer rewrites bash through bwrap by default, degrading safely when disabled or unavailable without breaking config", async () => {
	
	const { DEFAULT_CONFIG } = __load6;
	const { pickConfig } = __load0;
	const { rewriteReadOnlyBashToolCall, sandboxCommand } = __load7;

	expect(DEFAULT_CONFIG.readonlySandbox, "readonlySandbox should be enabled by default").toBe(true);
	expect(pickConfig({}, "config.json").readonlySandbox, "readonlySandbox should default to true when absent from config").toBe(true);
	expect(pickConfig({ readonlySandbox: false }, "config.json").readonlySandbox, "config should support disabling readonlySandbox").toBe(false);

	const dir = mkdtempSync(join(tmpdir(), "ordon-ro-sandbox-"));
	try {
		const nonBash = { toolName: "read", input: { path: "README.md" } };
		expect(rewriteReadOnlyBashToolCall(nonBash, dir, { enabled: true, sandboxAvailable: () => true }), "a non-bash tool should not be rewritten").toBe(false);

		const disabled = { toolName: "bash", input: { command: "git status" } };
		expect(rewriteReadOnlyBashToolCall(disabled, dir, { enabled: false, sandboxAvailable: () => true }), "should not rewrite when the switch is off").toBe(false);
		expect(disabled.input.command, "the command should stay unchanged when off").toBe("git status");

		const unavailable = { toolName: "bash", input: { command: "git status" } };
		expect(rewriteReadOnlyBashToolCall(unavailable, dir, { enabled: true, sandboxAvailable: () => false }), "should fall back to the original command without a sandbox").toBe(false);
		expect(unavailable.input.command, "degrading without a sandbox must not corrupt the original command").toBe("git status");

		const wrapped = { toolName: "bash", input: { command: "echo 'hi' && git status" } };
		const rewrote = rewriteReadOnlyBashToolCall(wrapped, dir, { enabled: true, sandboxAvailable: () => true });
		if (sandboxCommand("true", dir)) {
			expect(rewrote === true &&
					(wrapped.input.command.startsWith("bwrap") || wrapped.input.command.includes("/bwrap")) &&
					wrapped.input.command.includes("--ro-bind") &&
					wrapped.input.command.includes("git status"), `when bwrap is available the command should be wrapped in a read-only mount: ${wrapped.input.command}`).toBeTruthy();
		} else {
			expect(rewrote === false && wrapped.input.command === "echo 'hi' && git status", "should silently fall back when bwrap is unavailable in this environment").toBeTruthy();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("markManagedTempDir: rejects a non-absolute path instead of creating a relative dir under cwd", () => {
	const { markManagedTempDir } = __load8;
	expect(() => markManagedTempDir("ordon-relative-prefix-"), "a relative marker path must fail loudly").toThrow(/requires an absolute path/);
});

it("temp cleanup: only cleans ordon temp dirs older than 30 minutes with no active writes, no lock, and not excluded, subject to a budget", async () => {
	
	const { sweepStaleTempDirs, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER, markManagedTempDir } = __load8;
	const { acquireProjectLock } = __load9;

	const root = mkdtempSync(join(tmpdir(), "tmp-cleanup-suite-"));
	const now = 1_800_000_000_000;
	const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
	const recentSec = (now - 120_000) / 1000;
	const touch = (target: string, sec: number) => utimesSync(target, sec, sec);

	try {
		// 1) ordon-* / pi-ordon-* dirs older than 30 minutes (with an ownership marker): should be deleted.
		const oldOrdon = join(root, "ordon-old-1");
		const oldPiOrdon = join(root, "pi-ordon-old-2");
		mkdirSync(join(oldOrdon, "sub"), { recursive: true });
		writeFileSync(join(oldOrdon, "sub", "a.txt"), "x", "utf8");
		markManagedTempDir(oldOrdon);
		touch(join(oldOrdon, MANAGED_TMP_MARKER), oldSec);
		touch(join(oldOrdon, "sub", "a.txt"), oldSec);
		touch(join(oldOrdon, "sub"), oldSec);
		touch(oldOrdon, oldSec);

		mkdirSync(oldPiOrdon, { recursive: true });
		markManagedTempDir(oldPiOrdon);
		touch(join(oldPiOrdon, MANAGED_TMP_MARKER), oldSec);
		touch(oldPiOrdon, oldSec);

		// 1b) A real dir with the same prefix but no ownership marker: never deleted, however old (the old implementation took it for our own artifact).
		const unowned = join(root, "ordon-unrelated-project");
		mkdirSync(unowned, { recursive: true });
		writeFileSync(join(unowned, "draft.txt"), "do not touch", "utf8");
		touch(join(unowned, "draft.txt"), oldSec);
		touch(unowned, oldSec);

		// 1d) The marker is a symlink (pointing at a legit marker elsewhere): not ours, never cleaned.
		const markerSource = join(root, "marker-source");
		mkdirSync(markerSource, { recursive: true });
		markManagedTempDir(markerSource);
		const symlinkMarkerDir = join(root, "ordon-symlink-marker");
		mkdirSync(symlinkMarkerDir, { recursive: true });
		writeFileSync(join(symlinkMarkerDir, "payload.txt"), "someone else's", "utf8");
		symlinkSync(join(markerSource, MANAGED_TMP_MARKER), join(symlinkMarkerDir, MANAGED_TMP_MARKER), "file");

		// 1e) The marker exists but is not a regular file (a directory): likewise not ours.
		const dirMarkerDir = join(root, "ordon-dir-marker");
		mkdirSync(join(dirMarkerDir, MANAGED_TMP_MARKER), { recursive: true });
		writeFileSync(join(dirMarkerDir, "payload.txt"), "someone else's", "utf8");
		for (const rel of ["payload.txt", MANAGED_TMP_MARKER, ""]) {
			touch(join(dirMarkerDir, rel), oldSec);
			touch(join(symlinkMarkerDir, rel), oldSec);
		}

		// 1c) A marker exists, but sub-dirs remain at the scan-depth limit (4 levels): deep writes cannot be ruled out, so it must be kept.
		const deepUnknown = join(root, "ordon-deep-unknown");
		mkdirSync(join(deepUnknown, "a/b/c/d/live"), { recursive: true });
		writeFileSync(join(deepUnknown, "a/b/c/d/live", "blob.bin"), "x", "utf8");
		markManagedTempDir(deepUnknown);
		for (const rel of ["a/b/c/d/live/blob.bin", "a/b/c/d/live", "a/b/c/d", "a/b/c", "a/b", "a", "", MANAGED_TMP_MARKER]) {
			touch(join(deepUnknown, rel), oldSec);
		}

		// 2) An active dir younger than 30 minutes: kept.
		const freshDir = join(root, "ordon-fresh");
		mkdirSync(freshDir, { recursive: true });
		touch(freshDir, recentSec);

		// 3) The top-level dir mtime is old but an inner file was written 2 minutes ago: the depth check must keep it.
		const deepActive = join(root, "ordon-deep-active");
		mkdirSync(join(deepActive, "nested"), { recursive: true });
		markManagedTempDir(deepActive);
		touch(join(deepActive, MANAGED_TMP_MARKER), oldSec);
		const nestedFile = join(deepActive, "nested", "live.log");
		writeFileSync(nestedFile, "running", "utf8");
		touch(nestedFile, recentSec);
		touch(join(deepActive, "nested"), oldSec);
		touch(deepActive, oldSec);

		// 4) Non-ordon prefixes and symlinks: never touched (and the target dir stays intact).
		const otherApp = join(root, "other-app-old");
		mkdirSync(otherApp, { recursive: true });
		touch(otherApp, oldSec);

		const symlinkTarget = join(root, "external-target");
		mkdirSync(symlinkTarget, { recursive: true });
		touch(symlinkTarget, oldSec);
		const symlinkEntry = join(root, "ordon-symlink-old");
		symlinkSync(symlinkTarget, symlinkEntry, "dir");

		// 5) An old dir on the exclude list: kept.
		const excludedDir = join(root, "ordon-excluded-old");
		mkdirSync(excludedDir, { recursive: true });
		markManagedTempDir(excludedDir);
		touch(join(excludedDir, MANAGED_TMP_MARKER), oldSec);
		touch(excludedDir, oldSec);

		// 6) An old dir holding a live SQLite exclusive lock: skipped even when the mtime is very old.
		const lockedDir = join(root, "ordon-locked-old");
		const lockFile = join(lockedDir, ".pi/ordon-locks/state.sqlite");
		const release = acquireProjectLock(lockFile, "exclusive");
		let maxDeleteRes;
		let sweepRes;
		try {
			markManagedTempDir(lockedDir);
			touch(join(lockedDir, MANAGED_TMP_MARKER), oldSec);
			touch(lockFile, oldSec);
			touch(join(lockedDir, ".pi/ordon-locks"), oldSec);
			touch(join(lockedDir, ".pi"), oldSec);
			touch(lockedDir, oldSec);

			// 7) Budget throttling: with maxDelete: 1 at most one entry goes per round and the rest wait for the next one.
			maxDeleteRes = sweepStaleTempDirs({
				baseDir: root,
				now,
				exclude: [excludedDir],
				maxDelete: 1,
				maxDurationMs: 5_000,
			});
			expect(maxDeleteRes.removed.length, `with maxDelete=1 only one dir may be removed per round, actual ${JSON.stringify(maxDeleteRes)}`).toBe(1);
			expect(maxDeleteRes.skippedBudget, `hitting the maxDelete cap should count into skippedBudget: ${JSON.stringify(maxDeleteRes)}`).toBe(1);

			// A second round with the budget lifted: the remaining expired dir is deleted too and everything else is untouched.
			sweepRes = sweepStaleTempDirs({
				baseDir: root,
				now,
				exclude: [excludedDir],
				maxDelete: 50,
				maxDurationMs: 5_000,
			});
		} finally {
			release();
		}

		expect(!existsSync(oldOrdon) && !existsSync(oldPiOrdon), "ordon temp dirs older than 30 minutes without a lock should all be cleaned").toBeTruthy();
		expect(existsSync(freshDir), "a new temp dir younger than 30 minutes must not be cleaned").toBeTruthy();
		expect(existsSync(unowned) && existsSync(join(unowned, "draft.txt")), "same-prefix dirs without an ownership marker and their contents must never be deleted").toBeTruthy();
		expect(sweepRes.skippedUnowned, `same-prefix dirs without an ownership marker should count into skippedUnowned: ${JSON.stringify(sweepRes)}`).toBeGreaterThanOrEqual(1);
		expect(existsSync(deepUnknown), "beyond the scan depth new writes cannot be ruled out, so it must be kept").toBeTruthy();
		expect(existsSync(symlinkMarkerDir) && existsSync(join(symlinkMarkerDir, "payload.txt")), "a dir whose marker is a symlink must not be cleaned").toBeTruthy();
		expect(existsSync(dirMarkerDir) && existsSync(join(dirMarkerDir, "payload.txt")), "a dir whose marker is not a regular file must not be cleaned").toBeTruthy();
		expect(existsSync(deepActive) && existsSync(nestedFile), "a temp dir with recent writes inside must not be cleaned").toBeTruthy();
		expect(existsSync(otherApp), "non-ordon-prefix dirs must not be touched").toBeTruthy();
		expect(existsSync(symlinkEntry) && existsSync(symlinkTarget), "symlinks and their target dirs must not be deleted").toBeTruthy();
		expect(existsSync(excludedDir), "dirs excluded by exclude must not be deleted").toBeTruthy();
		expect(existsSync(lockedDir) && sweepRes.skippedLocked >= 1, `dirs held by an active SQLite lock must be skipped: ${JSON.stringify(sweepRes)}`).toBeTruthy();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("temp cleanup: keeps the original ownership marker bytes when a sweep hits an EACCES on a 0500 subdir without downgrading to skippedUnowned, then deletes successfully on a second sweep after permissions are restored", async (ctx) => {
		
		const { sweepStaleTempDirs, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER } = __load8;

		// A 0500 sub-dir only blocks non-root POSIX runtimes.
		if (process.platform === "win32") ctx.skip("win32 has no POSIX directory permission semantics, so EACCES cannot be produced");
		if (process.getuid?.() === 0) ctx.skip("as root a 0500 dir does not block recursive deletion, so EACCES cannot be produced");

		const root = mkdtempSync(join(tmpdir(), "tmp-cleanup-eacces-"));
		const now = 1_800_000_000_000;
		const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
		const touch = (target: string, sec: number) => utimesSync(target, sec, sec);

		// The original marker's pid/createdAt clearly are not this process: restoration must write it back as-is, never overwrite it with a new marker.
		const dir = join(root, "ordon-eacces-marker");
		const blocked = join(dir, "s-blocked");
		const markerPath = join(dir, MANAGED_TMP_MARKER);
		const markerBytes = `${JSON.stringify({
			version: 1,
			tool: "ordon",
			pid: 424242,
			createdAt: "1999-01-01T00:00:00.000Z",
		})}\n`;
		let unlocked = false;
		try {
			mkdirSync(blocked, { recursive: true });
			writeFileSync(join(blocked, "payload.txt"), "x", "utf8");
			writeFileSync(markerPath, markerBytes, "utf8");
			for (const target of [join(blocked, "payload.txt"), blocked, markerPath, dir]) touch(target, oldSec);
			chmodSync(blocked, 0o500);

			const first = sweepStaleTempDirs({ baseDir: root, now, maxDurationMs: 5_000 });
			expect(first.errors, `hitting a 0500 subdir should count into errors: ${JSON.stringify(first)}`).toBeGreaterThanOrEqual(1);
			expect(first.removed.length, `nothing really deleted must not count into removed: ${JSON.stringify(first)}`).toBe(0);
			expect(existsSync(dir), "the dir still exists after a half-way rmSync failure and must be kept").toBeTruthy();
			expect(first.skippedUnowned, `keeping the marker must not downgrade to skippedUnowned: ${JSON.stringify(first)}`).toBe(0);
			expect(existsSync(markerPath), "the ownership marker must still exist after a failed sweep (otherwise the next round treats it as an unowned residue forever)").toBeTruthy();
			expect(readFileSync(markerPath, "utf8"), `restore must write the original marker back verbatim (pid/createdAt unchanged), actual ${readFileSync(markerPath, "utf8").slice(0, 80)}`).toBe(markerBytes);

			// A second sweep after the permissions are restored: this time it really deletes, without errors.
			chmodSync(blocked, 0o700);
			unlocked = true;
			const second = sweepStaleTempDirs({ baseDir: root, now, maxDurationMs: 5_000 });
			expect(second.errors, `a second sweep after restoring permissions should not error: ${JSON.stringify(second)}`).toBe(0);
			expect(second.removed.includes(dir), `after restoring permissions the dir should be deleted successfully: ${JSON.stringify(second)}`).toBeTruthy();
			expect(!existsSync(dir), "after a successful second sweep the dir must be gone from disk").toBeTruthy();
		} finally {
			if (!unlocked) {
				try {
					chmodSync(blocked, 0o700);
				} catch {
					// The fixture may not have been built; ignore.
				}
			}
			rmSync(root, { recursive: true, force: true });
		}
	});

it("log paths unified: metrics / task-history / timeline / token-trace land in logs/ and still merge-read the old flat location", async () => {
	
	const { legacyLogFile } = __load5;
	const { appendTaskMetric, readTaskMetrics } = __load10;
	const { appendTaskHistory, readTaskHistory } = __load11;
	const { ViewFeed } = __load12;

	const { dir, paths } = freshProject("logs-unify");
	expect(paths.logs, `logs dir should be ${join(paths.root, "logs")}, actual ${paths.logs}`).toBe(join(paths.root, "logs"));
	expect(paths.metrics, `metrics should land in logs/: ${paths.metrics}`).toBe(join(paths.logs, "metrics.jsonl"));
	expect(paths.taskHistory, `taskHistory should land in logs/: ${paths.taskHistory}`).toBe(join(paths.logs, "task-history.jsonl"));
	expect(paths.timeline, `timeline should land in logs/: ${paths.timeline}`).toBe(join(paths.logs, "timeline.jsonl"));
	expect(paths.tokenTrace, `tokenTrace should land in logs/: ${paths.tokenTrace}`).toBe(join(paths.logs, "token-trace.jsonl"));

	const legacyMetrics = legacyLogFile(paths, "metrics.jsonl");
	const legacyHistory = legacyLogFile(paths, "task-history.jsonl");
	const legacyTimeline = legacyLogFile(paths, "timeline.jsonl");

	// Pre-seed the record in the old flat location, simulating a project dir from before the upgrade.
	writeFileSync(
		legacyMetrics,
		`${JSON.stringify({
			version: 1,
			taskId: "t-old",
			member: "w1",
			codename: "Alex",
			role: "worker",
			department: "",
			status: "done",
			startedAt: 1000,
			finishedAt: 2000,
			durationMs: 1000,
			usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 0, total: 35 },
			cost: 0.001,
			worktree: false,
			retries: 0,
		})}\n`,
		"utf8",
	);
	writeFileSync(
		legacyHistory,
		`${JSON.stringify({
			version: 1,
			taskId: "t-old",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Alex",
			department: "",
			text: "old task",
			outcome: "done",
			createdAt: 1000,
			finishedAt: 2000,
			durationMs: 1000,
			closedBy: "boss",
			closedByLabel: "boss",
		})}\n`,
		"utf8",
	);
	writeFileSync(
		legacyTimeline,
		`${JSON.stringify({
			id: "m-1",
			ts: 1000,
			from: "boss",
			fromLabel: "boss",
			to: "w1",
			toLabel: "Alex",
			kind: "assign",
			taskId: "t-old",
			summary: "old message",
		})}\n`,
		"utf8",
	);

	// New writes should land in logs/ only and leave the old file alone.
	appendTaskMetric(paths, {
		version: 1,
		taskId: "t-new",
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "",
		status: "done",
		startedAt: 3000,
		finishedAt: 4000,
		durationMs: 1000,
		usage: { input: 20, output: 10, cacheRead: 30, cacheWrite: 0, total: 60 },
		cost: 0.002,
		worktree: false,
		retries: 0,
	});
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-new",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Alex",
		department: "",
		text: "new task",
		outcome: "done",
		createdAt: 3000,
		finishedAt: 4000,
		durationMs: 1000,
		closedBy: "boss",
		closedByLabel: "boss",
	});

	expect(existsSync(paths.metrics) && existsSync(paths.taskHistory), "new writes must land under logs/").toBeTruthy();
	expect(readFileSync(legacyMetrics, "utf8").trim().split(/\r?\n/).length === 1 &&
			readFileSync(legacyHistory, "utf8").trim().split(/\r?\n/).length === 1, "new writes must not rewrite the old location file").toBeTruthy();

	const metrics = readTaskMetrics(paths);
	expect(metrics.length === 2 && metrics[0]!.taskId === "t-old" && metrics[1]!.taskId === "t-new", `readTaskMetrics should merge the old and new records: ${JSON.stringify(metrics)}`).toBeTruthy();
	const history = readTaskHistory(paths);
	expect(history.length === 2 && history[0]!.taskId === "t-old" && history[1]!.taskId === "t-new", `readTaskHistory should merge the old and new records: ${JSON.stringify(history)}`).toBeTruthy();

	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacyTimeline);
	const added = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-new", summary: "new message", ts: 3500 });
	expect(added.id !== "m-2" && !feed.allMessages().some((one) => one !== added && one.id === added.id), `after continuing old history a new message ID must not collide with the old m-1/m-2 records, actual ${added.id}`).toBeTruthy();
	expect(feed.allMessages().length, "the in-memory feed should merge old and new messages").toBe(2);
	expect(existsSync(paths.timeline), "new messages should land in logs/timeline.jsonl").toBeTruthy();
	expect(readFileSync(legacyTimeline, "utf8").trim().split(/\r?\n/).length, `the old timeline.jsonl must not be rewritten, dir=${dir}`).toBe(1);
});

/** Metrics fixture: keep only the fields the read path really cares about, so sequences can be compared by ts. */
const metricRecord = (
	taskId: string,
	usageInput = 10,
	status: TaskMetricRecord["status"] = "done",
): TaskMetricRecord => ({
	version: 1,
	taskId,
	member: "w1",
	codename: "Alex",
	role: "worker",
	department: "",
	status,
	startedAt: 1000,
	finishedAt: 2000,
	durationMs: 1000,
	usage: { input: usageInput, output: 5, cacheRead: 0, cacheWrite: 0, total: usageInput + 5 },
	cost: 0.001,
	worktree: false,
	retries: 0,
});

/** Cold-read baseline: parse the taskId sequence straight from the on-disk text, bypassing the module's read cache entirely. */
const diskTaskIds = (file: string): string[] => {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim())
		.flatMap((line) => {
			try {
				return [JSON.parse(line).taskId];
			} catch {
				return [];
			}
		});
};

/** Hot read through the module's readTaskMetrics (single-file semantics when legacy is empty). */
const hotTaskIds = (readTaskMetrics: (paths: OrdonPaths) => TaskMetricRecord[], paths: OrdonPaths): string =>
	readTaskMetrics(paths)
		.map((r) => r.taskId)
		.join(",");

const writeMetricRows = (file: string, rows: readonly unknown[]): void => {
	writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
};

it("metrics read cache: reuses the parse only on an identical fingerprint; any change reparses the whole file (same-inode rewrite/truncate/inode swap/append)", async () => {
	
	const { appendTaskMetric, readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-fingerprint");
	mkdirSync(paths.logs, { recursive: true });
	/** The hot read must equal the cold on-disk read (if the cache can change what is observed, they diverge here). */
	const coldAssert = (label: string): string => {
		const hot = hotTaskIds(readTaskMetrics, paths);
		const cold = diskTaskIds(paths.metrics).join(",");
		expect(hot, `${label}: a hot read must equal the cold read, hot=${hot} cold=${cold}`).toBe(cold);
		return hot;
	};

	// A) Repeated reads are stable while the fingerprint is unchanged (cache-hit path).
	writeMetricRows(paths.metrics, [metricRecord("t-1"), metricRecord("t-2")]);
	expect(hotTaskIds(readTaskMetrics, paths), "the first read should be t-1,t-2").toBe("t-1,t-2");
	expect(coldAssert("repeated read with an unchanged fingerprint"), "repeated reads must still be t-1,t-2 when the fingerprint is unchanged").toBe("t-1,t-2");

	// B) After an append the next read sees it at once and does not duplicate existing records.
	appendTaskMetric(paths, metricRecord("t-3"));
	expect(hotTaskIds(readTaskMetrics, paths), "appends must be visible immediately").toBe("t-1,t-2,t-3");

	// C) Same-inode in-place rewrite: only middle lines change and the size grows (last-line chain and old line count survive, so incremental tail reading would miss it).
	const inoBefore = statSync(paths.metrics).ino;
	writeMetricRows(paths.metrics, [metricRecord("t-1"), metricRecord("t-9"), metricRecord("t-3"), metricRecord("t-4")]);
	expect(statSync(paths.metrics).ino, "the fixture requires an in-place rewrite (same inode)").toBe(inoBefore);
	expect(coldAssert("same-inode rewrite of a middle line"), "a same-inode rewrite must reparse the whole file").toBe("t-1,t-9,t-3,t-4");

	// D) Same-inode same-size rewrite: only an mtime/ctime fingerprint mismatch can force a reparse.
	writeMetricRows(paths.metrics, [metricRecord("t-20"), metricRecord("t-21")]);
	const sameSize = statSync(paths.metrics).size;
	writeMetricRows(paths.metrics, [metricRecord("t-30"), metricRecord("t-31")]);
	const later = new Date(Date.now() + 1000);
	utimesSync(paths.metrics, later, later); // Widen the mtime gap so consecutive writes cannot land in the same millisecond
	expect(statSync(paths.metrics).ino, "the fixture requires the same inode").toBe(inoBefore);
	expect(statSync(paths.metrics).size, "the fixture requires the same size").toBe(sameSize);
	expect(coldAssert("same-inode same-size rewrite"), "a same-size rewrite must reparse the whole file").toBe("t-30,t-31");

	// E) Different inode (rename over): the old inode's parse result must not be reused.
	const staging = join(paths.logs, "staging.jsonl");
	writeMetricRows(staging, [metricRecord("t-50"), metricRecord("t-51"), metricRecord("t-52")]);
	renameSync(staging, paths.metrics);
	expect(statSync(paths.metrics).ino, "the fixture requires a new inode").not.toBe(inoBefore);
	expect(coldAssert("inode swap"), "an inode swap must reparse").toBe("t-50,t-51,t-52");

	// F) In-place truncation (same inode, smaller): stale records must not survive.
	writeMetricRows(paths.metrics, [metricRecord("t-60")]);
	expect(coldAssert("in-place truncate"), "after truncation only the remaining records are returned").toBe("t-60");

	// G) Bad-line skipping semantics unchanged; a vanished file (ENOENT) returns empty instead of throwing.
	appendFileSync(paths.metrics, '{"version":1,' , "utf8");
	expect(coldAssert("broken trailing half-line"), "a broken half-line must be skipped").toBe("t-60");
	rmSync(paths.metrics);
	expect(readTaskMetrics(paths).length, "ENOENT should still return an empty array").toBe(0);
	expect(coldAssert("after the file disappears"), "a hot read should be empty too after the file disappears").toBe("");
	rmSync(dir, { recursive: true, force: true });
});

it("metrics read cache: legacy and current merge semantics/order are unchanged, and mutating the previous result must not dirty the cache", async () => {
	
	const { legacyLogFile } = __load5;
	const { readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-merge-isolation");
	mkdirSync(paths.logs, { recursive: true });
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	writeMetricRows(legacy, [metricRecord("t-legacy-1"), metricRecord("t-legacy-2")]);
	writeMetricRows(paths.metrics, [metricRecord("t-current-1")]);

	// Merge order: legacy first, current second, entry by entry matching the on-disk text.
	const diskMerged = [...diskTaskIds(legacy), ...diskTaskIds(paths.metrics)].join(",");
	expect(hotTaskIds(readTaskMetrics, paths), `merge semantics should be ${diskMerged}`).toBe(diskMerged);
	expect(hotTaskIds(readTaskMetrics, paths), "a second hot read must still match the cold read").toBe(diskMerged);

	// Append to legacy while the cache is hot: the next read must see it at once (each file has its own fingerprint).
	appendFileSync(legacy, `${JSON.stringify(metricRecord("t-legacy-3"))}\n`, "utf8");
	expect(hotTaskIds(readTaskMetrics, paths), `legacy appends must be visible immediately, actual ${hotTaskIds(readTaskMetrics, paths)}`).toBe("t-legacy-1,t-legacy-2,t-legacy-3,t-current-1");

	// The reader mutates the object returned last round in place: the next round must still return the cached original.
	const first = readTaskMetrics(paths);
	expect(first[0]!.usage.input === 10 && first[0]!.codename === "Alex", "fields on the first read should come from disk").toBeTruthy();
	first[0]!.usage.input = 999;
	first[0]!.codename = "tampered";
	const second = readTaskMetrics(paths);
	expect(second[0]!.usage.input, `the second round's usage must not be dirtied, actual ${second[0]!.usage.input}`).toBe(10);
	expect(second[0]!.codename, `the second round's codename must not be dirtied, actual ${second[0]!.codename}`).toBe("Alex");
	expect(second[0] !== first[0] && second[0]!.usage !== first[0]!.usage, "a cache hit must deliver a new object, never share references").toBeTruthy();

	// A replaced record (same taskId, new content) is visible on a normal refresh and adds no extra entry.
	writeMetricRows(paths.metrics, [metricRecord("t-current-2")]);
	expect(hotTaskIds(readTaskMetrics, paths), "the replaced current records must be visible").toBe("t-legacy-1,t-legacy-2,t-legacy-3,t-current-2");
	rmSync(dir, { recursive: true, force: true });
});

it("metrics dedupe: the same round in legacy and current counts once, and aggregate usage is not doubled", async () => {
	const { legacyLogFile } = __load5;
	const { readTaskMetrics, summarizeTaskMetrics } = __load10;
	const { dir, paths } = freshProject("metrics-dedupe");
	mkdirSync(paths.logs, { recursive: true });
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	const record = metricRecord("t-dupe");
	writeMetricRows(legacy, [record]);
	writeMetricRows(paths.metrics, [record]);
	const rows = readTaskMetrics(paths);
	expect(rows.length, `the same round across old/current files should read back once: ${JSON.stringify(rows)}`).toBe(1);
	const summary = summarizeTaskMetrics([...rows, { ...record, usage: { ...record.usage } }]);
	expect(summary.totalTasks, `duplicate records must not double the task count: ${JSON.stringify(summary)}`).toBe(1);
	expect(summary.byRole[0]?.usage.total, `duplicate records must not double tokens: ${JSON.stringify(summary.byRole)}`).toBe(15);
	expect(summary.totalWorkMs === 1000 && summary.parallelism === 1, `duplicate records must not inflate active time: ${JSON.stringify(summary)}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("repo map: rewriting map.md uses a same-directory temp file + rename, so readers never see a partial file", async () => {
	const { writeRepoSkeleton } = __load13;
	const { dir, paths } = freshProject("repo-map-atomic");
	mkdirSync(join(dir, "src"), { recursive: true });
	const source = join(dir, "src", "a.ts");
	writeFileSync(source, "export const a = 1;\n", "utf8");
	const target = join(paths.root, "map.md");
	const first = writeRepoSkeleton(paths);
	expect(first === target && existsSync(target), `the repo map should be written to ${target}`).toBeTruthy();
	const before = statSync(target).ino;
	writeFileSync(source, "export const a = 2;\n", "utf8");
	const second = writeRepoSkeleton(paths);
	expect(second, "a rewrite should still return the same path").toBe(target);
	expect(statSync(target).ino, "in-place writeFileSync keeps the inode; an atomic replace must swap it").not.toBe(before);
	expect(!existsSync(`${target}.${process.pid}.tmp`), "no temp file may be left behind after a successful replace").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

/**
 * Count the `readFileSync` calls the code under test makes for one specific path, to decide "a cache hit really did not re-read the file".
 *
 * A process-level byte counter (Linux `/proc/self/io` `rchar`) cannot be used: it accumulates bytes, so any unrelated I/O --
 * even a change in line length or digit count -- makes the delta non-zero and the case falsely red. After the migration the
 * in-file `vi.mock("node:fs")` wrapper records paths centrally (`fsFaults.reads`), counting only the target path and
 * delegating everything else. The window closes in a finally even when the callback throws, leaving no global side effect.
 */
const readFileSyncCalls = async (
	targets: string[],
	run: () => void | Promise<void>,
): Promise<Record<string, number>> => {
	const wanted = new Set(targets);
	const counts = new Map(targets.map((target) => [target, 0]));
	const before = fsFaults.reads.length;
	// If the previous round (throw included) left the window open, do not continue, or later cases silently test the wrong thing.
	expect(fsFaults.counting, "the read-counting window must be closed before entering the stats").toBe(false);
	fsFaults.counting = true;
	try {
		await run();
	} finally {
		fsFaults.counting = false;
	}
	// A failed restore pollutes every later case in this process, so it must throw loudly instead of running on with the hook attached.
	expect(fsFaults.counting, "the read-counting window must be closed after the stats").toBe(false);
	for (const one of fsFaults.reads.slice(before)) {
		if (wanted.has(one)) counts.set(one, (counts.get(one) ?? 0) + 1);
	}
	return Object.fromEntries(counts);
};

it("metrics read cache: a malformed role is normalized to worker without writing back, a hit performs zero reads, and a fingerprint change forces a reread", async () => {
	
	const { appendTaskMetric, readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-role-shape");
	mkdirSync(paths.logs, { recursive: true });
	// A valid line (version/taskId/member all present) but role written as an object: BT-panel-style malformed legacy data.
	// A plain `as Role` cast would let the object reference into the record; once shared, a reader touching `role.label` dirties the cache.
	const malformed = { ...metricRecord("t-role-obj"), role: { label: "worker" } };
	const good = { ...metricRecord("t-role-str"), role: "reviewer" };
	writeMetricRows(paths.metrics, [malformed, good]);

	const first = readTaskMetrics(paths);
	expect(first.length === 2 && first[0]!.taskId === "t-role-obj", `both records should be read, actual ${first.map((r) => r.taskId)}`).toBeTruthy();
	expect(first[0]!.role, `a malformed role must be normalized to the string worker, actual ${JSON.stringify(first[0]!.role)}`).toBe("worker");
	expect(typeof first[0]!.role, "role must be a string, never an external object reference").toBe("string");
	expect(first[1]!.role, "a string role must be preserved as-is").toBe("reviewer");

	// The reader turns role into an object and mutates its fields: the next round must still be the normalised original.
	first[0]!.role = { label: "tampered" } as unknown as Role;
	first[1]!.role = "manager";
	const second = readTaskMetrics(paths);
	expect(typeof second[0]!.role === "string" && second[0]!.role === "worker", `the second round's role must not be dirtied, actual ${JSON.stringify(second[0]!.role)}`).toBeTruthy();
	expect(second[1]!.role, `the second round's string role must not be dirtied, actual ${second[1]!.role}`).toBe("reviewer");
	// Mutate once more; the third round is still clean, and every round yields a distinct object.
	second[0]!.role = { label: "tampered-again" } as unknown as Role;
	const third = readTaskMetrics(paths);
	expect(typeof third[0]!.role === "string" && third[0]!.role === "worker", "mutating any round must not write back to the cache").toBeTruthy();
	expect(third[0], "every round must deliver a new object").not.toBe(second[0]!);

	// Normal records and the merge semantics are unaffected: legacy still comes first.
	const { legacyLogFile } = __load5;
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	writeMetricRows(legacy, [metricRecord("t-legacy-role")]);
	expect(readTaskMetrics(paths).map((r) => r.taskId).join(","), "merge order should still be legacy first, current second").toBe("t-legacy-role,t-role-obj,t-role-str");

	// Cold read = on-disk text (role normalised), field by field equal to the hot read.
	expect(readTaskMetrics(paths).map((r) => `${r.taskId}:${r.role}`).join(","), "cold-read normalization must match the hot read").toBe("t-legacy-role:worker,t-role-obj:worker,t-role-str:reviewer");

	// The "cache reuse" assertion: a hit only stats for the fingerprint and delivers, without really pulling the file into memory (0 reads).
	// Count fs reads by target path instead of a process-level byte counter: the latter accumulates bytes, so during a hit window
	// any unrelated I/O (even the same data with a different line length or digit count) makes the delta non-zero and falsely red;
	// timing thresholds are equally unreliable in unit tests. This case goes red when the cache is disabled (re-reading every time).
	const noise = join(dir, "noise.txt");
	const hitReads = await readFileSyncCalls([paths.metrics], () => {
		const hit = readTaskMetrics(paths);
		expect(hit.length, "the hit path should still return 3 records").toBe(3);
		// Anti-false-red: inside the hit window, deliberately do two unrelated reads and writes of differing length; the old rchar
		// assertion would drift, while counting by target path is unaffected.
		writeFileSync(noise, "x");
		readFileSync(noise, "utf8");
		writeFileSync(noise, "x".repeat(4096));
		readFileSync(noise, "utf8");
	});
	expect(hitReads[paths.metrics], `an unchanged fingerprint must not reread the file on a hit, actual ${hitReads[paths.metrics]} reads: ${paths.metrics}`).toBe(0);
	// Reverse check: when the file fingerprint really changes (one appended line) it must re-read instead of serving the old result.
	appendTaskMetric(paths, metricRecord("t-append-fresh"));
	const missReads = await readFileSyncCalls([paths.metrics], () => {
		readTaskMetrics(paths);
	});
	expect(missReads[paths.metrics], `a fingerprint change must reread the file, actual ${missReads[paths.metrics]} reads`).toBeGreaterThanOrEqual(1);
	// Once the counting window ends the patch must be gone: reads now go through the original implementation, unrelated to the last round.
	rmSync(dir, { recursive: true, force: true });
});

it("metrics read cache: cold and hot reads of 50k+ records never throw RangeError, and the hot read equals the cold read", async () => {
	
	const { readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-huge");
	mkdirSync(paths.logs, { recursive: true });
	const ROWS = 60_000;
	const lines: string[] = [];
	for (let i = 0; i < ROWS; i += 1) lines.push(JSON.stringify(metricRecord(`t-${i}`)));
	writeFileSync(paths.metrics, `${lines.join("\n")}\n`, "utf8");

	const cold = readTaskMetrics(paths);
	expect(cold.length, `cold read should return ${ROWS} records, actual ${cold.length}`).toBe(ROWS);
	expect(cold[ROWS - 1]!.taskId, "the cold read must reach the last record").toBe(`t-${ROWS - 1}`);
	const hot = readTaskMetrics(paths);
	expect(hot.length, `cache hit should return ${ROWS} records, actual ${hot.length}`).toBe(ROWS);
	expect(hot[ROWS - 1]!.taskId, "cache hit must reach the last record").toBe(`t-${ROWS - 1}`);
	expect(hot[0], "a cache hit must deliver an independent object").not.toBe(cold[0]!);
	rmSync(dir, { recursive: true, force: true });
});

it("lock wait: with a cross-process hold the busy timeout must wait and succeed after release; the default 0 still maps errcode 5/6 to ProjectBusyError (R-31)", async () => {
	const { spawn } = await import("node:child_process");
	const { DatabaseSync } = await import("node:sqlite");
	const { acquireProjectLock, ProjectBusyError } = __load9;
	const dir = mkdtempSync(join(tmpdir(), "ordon-lock-timeout-"));
	const lockFile = join(dir, "wait.sqlite");
	const ready = join(dir, "ready");
	const childScript = [
		'import { writeFileSync } from "node:fs";',
		'import { pathToFileURL } from "node:url";',
		'const { acquireProjectLock } = await import(`${process.argv[1]}/project/lock.ts`);',
		'const release = acquireProjectLock(process.argv[2], "exclusive");',
		'writeFileSync(process.argv[3], "1");',
		'await new Promise((resolve) => setTimeout(resolve, 2500));',
		"release();",
	].join("\n");
	const child = spawn(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings",
			"--import",
			LOADER,
			"--input-type=module",
			"-e",
			childScript,
			SRC_ROOT,
			lockFile,
			ready,
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	try {
		const start = Date.now();
		while (!existsSync(ready) && Date.now() - start < 5000) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(existsSync(ready), "the lock-holding child should acquire the exclusive lock before notifying the parent").toBeTruthy();

		// 0ms: raw SQLite SQLITE_BUSY/SQLITE_LOCKED (errcode 5/6) are converted into ProjectBusyError by acquireProjectLock.
		const raw = new DatabaseSync(lockFile);
		let rawCode: number | undefined;
		try {
			raw.exec("PRAGMA busy_timeout = 0");
			raw.exec("BEGIN EXCLUSIVE");
		} catch (error) {
			rawCode = (error as { errcode: number }).errcode & 0xff;
		} finally {
			raw.close();
		}
		expect(rawCode === 5 || rawCode === 6, `raw SQLite lock contention should report errcode 5/6, actual ${rawCode}`).toBeTruthy();
		let busy: unknown;
		try {
			acquireProjectLock(lockFile, "exclusive");
		} catch (error) {
			busy = error;
		}
		expect(busy instanceof ProjectBusyError, `the default timeoutMs=0 should throw ProjectBusyError immediately, actual ${busy}`).toBeTruthy();

		// Positive value: no error while waiting, and the lock is acquired once the holder releases; both implementations (Node 24's timeout option / PRAGMA) hold.
		const waitedAt = Date.now();
		const release = acquireProjectLock(lockFile, "exclusive", 4000);
		const waited = Date.now() - waitedAt;
		expect(waited, `should really wait while the holder is busy, actual ${waited}ms`).toBeGreaterThanOrEqual(500);
		release();
	} finally {
		child.kill("SIGKILL");
		await waitChildExit(child);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("lock unavailable: ENOENT/EEXIST/ENOTDIR and a read-only dir (SQLITE_CANTOPEN) must all map to readable messages, never raw syscall/SQLite text", async () => {
	const { acquireProjectLock, LockUnavailableError, ProjectBusyError } = __load9;
	const dir = mkdtempSync(join(tmpdir(), "ordon-lock-unavailable-"));
	const readOnlyDir = join(dir, "readonly");
	const grab = (lockPath: string): unknown => {
		try {
			acquireProjectLock(lockPath, "exclusive");
			return undefined;
		} catch (error) {
			return error;
		}
	};
	const expectLockError = (error: unknown, code: string, lockPath: string): void => {
		expect(error instanceof LockUnavailableError, `${code} must throw LockUnavailableError, actual: ${error}`).toBeTruthy();
		expect(!(error instanceof ProjectBusyError), `${code} must not be misreported as "another process is using it"`).toBeTruthy();
		expect((error as Error).message.includes(code), `must name ${code}: ${(error as Error).message}`).toBeTruthy();
		expect((error as Error).message.includes(lockPath), `must name the lock path: ${(error as Error).message}`).toBeTruthy();
		expect(!/mkdir '|file already exists|unable to open database file/i.test((error as Error).message), `raw syscall/SQLite text must not be used as the error message: ${(error as Error).message}`).toBeTruthy();
	};
	try {
		// ENOENT: the lock dir is a dangling symlink (target deleted), so dir creation fails.
		const dangling = join(dir, "dangling");
		symlinkSync(join(dir, "gone-target"), dangling);
		const danglingLock = join(dangling, "state.sqlite");
		expectLockError(grab(danglingLock), "ENOENT", danglingLock);

		// EEXIST: the lock dir's parent is occupied by a regular file (recursive mkdir hits EEXIST at once).
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a dir\n");
		const occupiedLock = join(blocker, "state.sqlite");
		expectLockError(grab(occupiedLock), "EEXIST", occupiedLock);

		// ENOTDIR: one intermediate parent is not a directory.
		const notDirLock = join(blocker, "sub", "state.sqlite");
		expectLockError(grab(notDirLock), "ENOTDIR", notDirLock);

		// SQLITE_CANTOPEN(14): the lock dir exists but is not writable (0555), so SQLite reports bare text when opening the lock file.
		mkdirSync(readOnlyDir, { recursive: true });
		chmodSync(readOnlyDir, 0o555);
		const unopenableLock = join(readOnlyDir, "state.sqlite");
		const cantOpen = grab(unopenableLock);
		expect(cantOpen instanceof LockUnavailableError, `an unwritable lock dir must throw LockUnavailableError, actual: ${cantOpen}`).toBeTruthy();
		expect((cantOpen as Error).message.includes("SQLITE_CANTOPEN"), `should name SQLITE_CANTOPEN: ${(cantOpen as Error).message}`).toBeTruthy();
		expect((cantOpen as Error).message.includes(unopenableLock), `must name the lock path: ${(cantOpen as Error).message}`).toBeTruthy();
		expect(!/unable to open database file/i.test((cantOpen as Error).message), `raw SQLite text must not be used as the error message: ${(cantOpen as Error).message}`).toBeTruthy();
	} finally {
		if (existsSync(readOnlyDir)) chmodSync(readOnlyDir, 0o755);
		rmSync(dir, { recursive: true, force: true });
	}
});

