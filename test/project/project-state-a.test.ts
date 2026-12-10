/** 由旧 `scripts/unit/project-state.mjs` 迁入（原生 Vitest），用例标题逐字保持。 */
import { afterEach, expect, it, vi } from "vitest";
import * as __load0 from "../../src/project/config.js";
import * as __load9 from "../../src/project/lock.js";
import * as __load5 from "../../src/project/paths.js";
import { stewardPaths, wipeStewardState } from "../../src/project/paths.js";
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
import { StewardRuntime } from "../../src/workflow/runtime.js";
import * as statusModule from "../../src/workflow/status.js";
import * as __load11 from "../../src/workflow/task-history.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";
import type { TaskMetricRecord } from "../../src/workflow/metrics.js";
import type { StewardPaths } from "../../src/project/paths.js";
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

// ---- 称呼：对话里用 codename，不用内部 name ----

/**
 * 旧 `project-state.mjs` 用 `(await import("node:fs")).default` 现场打补丁 + `syncBuiltinESMExports()`
 * 注入 lstat 瞬时故障、统计 readFileSync 次数。Vitest 下改成文件内自包含 `vi.mock("node:fs")`：
 * `src/` 对 fs 全部是命名导入，包一层即可拦到生产读路径，未命中钩子的调用一律委托真实现。
 * 边界不允许改 `test/helpers/*` 与 `vitest.config.ts`，故自持在本文件（与 lifecycle-status 同款）。
 */
const fsFaults = vi.hoisted(() => ({
	reads: [] as string[],
	counting: false,
	lstatHook: null as null | ((path: string) => { stub: unknown } | "pass"),
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((target: string, ...rest: unknown[]) => {
		if (fsFaults.counting) fsFaults.reads.push(String(target));
		return (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.readFileSync;
	const lstatSync = ((target: string, ...rest: unknown[]) => {
		const hooked = fsFaults.lstatHook?.(String(target));
		if (hooked !== undefined && hooked !== "pass") return hooked.stub;
		return (real.lstatSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.lstatSync;
	const wrapped = { ...real, readFileSync, lstatSync };
	// 同时包 `default`：旧代码里 `(await import("node:fs")).default.x` 那种复位写法才不会绕过钩子。
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	fsFaults.counting = false;
	fsFaults.reads.length = 0;
	fsFaults.lstatHook = null;
});

/** 子进程直跑 `.ts`：strip-types + `src/` 内 `.js`→`.ts` 解析回退（与 `test/helpers/child-probe` 同一 loader）。 */
const LOADER = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));
const SRC_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

it("回执用 codename 而不是内部 name", async () => {
	const { dir } = freshProject("codename");
	const seen: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			seen.push(text);
		},
	});
	runtime.start();
	await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	expect(runtime.codenameOf("w1"), `codenameOf 应回代号，得到 ${runtime.codenameOf("w1")}`).toBe("阿岩");
	expect(runtime.codenameOf("nobody"), "未知成员应退回 name").toBe("nobody");
	runtime.stop();
});

// ---- 插入模式：不排队 ----
it("插入模式：成员忙时新活插进当前回合，而不是排队等", async () => {
	const { dir } = freshProject("insert");
	// 直接铺一份已经有成员的 team.json，绕开 hire。
	const paths2 = stewardPaths(dir);
	ensureDirs(paths2);
	saveTeam(paths2, {
		root: dir,
		departments: [{ name: "docs" }],
		members: {
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "docs" },
		},
	} as unknown as Parameters<typeof saveTeam>[1]);

	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
	});
	// 只替换 pool，验的是「有没有走 followUp、有没有真的等 settled」。
	// 现在走 runTask（报告 H4 的三态结局），所以替换的是它。
	const calls: { name: string; text: string }[] = [];
	runtime.pool.runTask = async (name, text) => {
		calls.push({ name, text });
		return { status: "done", text: "done" };
	};
	runtime.start();
	await runtime.executeTask("t-test-1", "w1", "读一下 package.json", join(paths2.reports, "t-test-1.md"));
	expect(calls.length, `executeTask 应调用 runTask 一次，实际 ${calls.length}`).toBe(1);
	expect(calls[0]!.name, `派活对象错了：${calls[0]!.name}`).toBe("w1");
	expect(calls[0]!.text.includes("New task t-test-1"), `触发消息应指明任务编号：${calls[0]!.text}`).toBeTruthy();
	expect(runtime.memberContextOf("w1")?.state.includes("读一下 package.json"), "成员状态块 [TASKS] 应包含完整任务原文").toBeTruthy();
	runtime.stop();
});

// ---- 角色工具集 ----
it("角色工具集：reviewer 没有写权限，planner 纯只读", () => {
	expect(!toolsForRole("reviewer").includes("write"), "reviewer 不该有 write").toBeTruthy();
	expect(!toolsForRole("reviewer").includes("edit"), "reviewer 不该有 edit").toBeTruthy();
	expect(toolsForRole("reviewer").includes("bash"), "reviewer 要能跑测试").toBeTruthy();
	expect(!toolsForRole("planner").includes("bash"), "planner 不该能跑命令").toBeTruthy();
	expect(!toolsForRole("planner").includes("write"), "planner 不该能写文件").toBeTruthy();
	expect(toolsForRole("worker").includes("write"), "worker 要能写").toBeTruthy();
	expect(toolsForRole("manager").includes("talk"), "manager 要能派活").toBeTruthy();
	expect(!toolsForRole("worker").includes("hire"), "worker 不该能招人").toBeTruthy();
	expect(toolsForRole("unknown-role").join(), "未知角色按 worker").toBe(ROLE_TOOLS.worker.join());
});

it("codemode：全角色含 codemode、控制流工具标 model-only、配置支持开关且面板能摘要代码首行", async () => {
	const { pickConfig } = __load0;
	const { registerBossTools } = __load1;
	const { createMemberTools } = __load2;
	const { createMemberPlanTool } = __load3;
	const { rackSpawnEnv } = __load4;
	for (const role of ["manager", "worker", "reviewer", "planner"]) {
		expect(toolsForRole(role).includes("codemode"), `${role} 默认工具表应包含 codemode`).toBeTruthy();
		expect(toolsForRole(role).includes("plan"), `${role} 默认工具表应包含 plan`).toBeTruthy();
	}
	expect(toolsForRole("manager").includes("update_task"), "manager 默认工具表应包含 update_task").toBeTruthy();
	expect(toolsForRole("manager").includes("rework_task"), "manager 默认工具表应包含 rework_task").toBeTruthy();
	expect(!toolsForRole("worker").includes("update_task"), "worker 不应持有 update_task").toBeTruthy();
	expect(!toolsForRole("worker").includes("rework_task"), "worker 不应持有 rework_task").toBeTruthy();

	// 全量双侧 exposure 矩阵校验：控制流/审批/组织/破坏性/状态机一律 model-only，纯只读 get_task 放开给脚本批量查询。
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
		"wait", "pause", "resume", "hire", "fire", "dept", "worktree",
		"create_task", "board", "note",
		"update_task", "rework_task", "finish_task", "plan", "talk",
	]);
	const expectedBossOpen = new Set(["get_task"]);
	for (const [name, tool] of bossTools) {
		if (expectedBossModelOnly.has(name)) {
			expect(tool.exposure, `boss 工具 ${name} 必须标为 model-only`).toBe("model-only");
		} else {
			expect(expectedBossOpen.has(name), `未知 boss 工具 ${name} 未登记在 exposure 矩阵`).toBeTruthy();
			expect(tool.exposure, `boss 工具 ${name} 不应标为 model-only`).not.toBe("model-only");
		}
	}
	expect(bossTools.get("get_task")?.description.includes("tools.getTask"), "boss get_task 描述应说明 codemode 驼峰调用名 tools.getTask").toBeTruthy();
	const bossPlanTool = bossTools.get("plan");
	expect("taskId" in bossPlanTool!.parameters!.properties, "boss plan 应开放可选 taskId 以支持多根任务").toBeTruthy();

	const memberToolsList = createMemberTools(toolsForRole("manager"), 1, "manager", "docs", () => true, () => {});
	const memberTools = new Map(memberToolsList.map((t) => [t.name, t]));
	const expectedMemberModelOnly = new Set([
		"wait", "hire", "fire", "dept", "worktree",
		"create_task", "board", "note",
		"update_task", "rework_task", "finish_task", "plan", "talk", "report",
	]);
	const expectedMemberOpen = new Set(["get_task"]);
	for (const [name, tool] of memberTools) {
		if (expectedMemberModelOnly.has(name)) {
			expect(tool?.exposure, `member 工具 ${name} 必须标为 model-only`).toBe("model-only");
		} else {
			expect(expectedMemberOpen.has(name), `未知 member 工具 ${name} 未登记在 exposure 矩阵`).toBeTruthy();
			expect(tool?.exposure, `member 工具 ${name} 不应标为 model-only`).not.toBe("model-only");
		}
	}
	expect(memberTools.get("get_task")?.description.includes("tools.getTask"), "member get_task 描述应说明 codemode 驼峰调用名 tools.getTask").toBeTruthy();

	const workerPlanTool = createMemberPlanTool(1, () => [], () => true, "worker");
	expect(workerPlanTool.exposure, "member plan 应标为 model-only").toBe("model-only");
	for (const multiRole of ["manager", "worker", "reviewer", "planner"]) {
		const multiPlanTool = createMemberPlanTool(1, () => [], () => true, multiRole);
		expect("taskId" in multiPlanTool.parameters.properties, `多活跃/恢复可达的 ${multiRole} 的 plan 应开放可选 taskId`).toBeTruthy();
	}

	// rackSpawnEnv：默认按 rackSize 透传 PI_CODEMODE_MAX_WORKERS，避免同 rack 6 人抢 2 槽饿死，且尊重显式配置。
	expect(rackSpawnEnv(6, {}).PI_CODEMODE_MAX_WORKERS, "rackSize=6 应透传 PI_CODEMODE_MAX_WORKERS=6").toBe("6");
	expect(rackSpawnEnv(1, {}).PI_CODEMODE_MAX_WORKERS, "rackSize<2 至少保留默认 2 槽").toBe("2");
	expect(rackSpawnEnv(6, { PI_CODEMODE_MAX_WORKERS: "12" }).PI_CODEMODE_MAX_WORKERS, "用户显式设置的 PI_CODEMODE_MAX_WORKERS 不得被覆盖").toBe("12");
	expect(pickConfig({}, "config.json").codemode, "默认应启用 codemode").toBe(true);
	expect(pickConfig({ codemode: false }, "config.json").codemode, "config 应支持关闭 codemode").toBe(false);
	const preview = statusModule.describeTool("codemode", {
		code: "// @options: {\"timeout_ms\": 5000}\n\nconst out = await tools.ls({});\nreturn out;",
	});
	expect(preview, `面板应提取首行有效 JS：${preview}`).toBe("codemode const out = await tools.ls({});");
	const planPreview = statusModule.describeTool("plan", {
		steps: [
			{ title: "梳理调用链", status: "completed" },
			{ title: "补齐回归测试", status: "in_progress" },
		],
	});
	expect(planPreview, `面板应兼容 completed 状态预览进度：${planPreview}`).toBe("plan 1/2 · 补齐回归测试");
});

// ---- 黑板 ----
it("黑板：ensureDirs 建出空的 board.md，写入可读回", () => {
	const { paths } = freshProject("board");
	expect(readBoard(paths), "初始应为空").toBe("");
	writeBoard(paths, "# 目标\n- 修 README\n");
	expect(readBoard(paths).includes("修 README"), "写回失败").toBeTruthy();
});

// ---- 状态目录兼容 ----
it("路径：默认团队统一落入 teams/default，不回退旧平铺目录；新旧 .steward/teams/default 并存时新位置优先", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-legacy-roster-"));
	try {
		// 旧平铺 .pi/steward/team.json 与 .steward/team.json 都不再被默认团队回退读取
		mkdirSync(join(dir, ".steward"), { recursive: true });
		writeFileSync(join(dir, ".steward", "team.json"), JSON.stringify({ members: { flatOld: { name: "flatOld", role: "worker" } } }));
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });
		writeFileSync(join(dir, ".pi/steward", "team.json"), JSON.stringify({ members: { flatNew: { name: "flatNew", role: "worker" } } }));
		const defaultPaths = stewardPaths(dir);
		expect(defaultPaths.root, `默认团队必须落入 teams/default：${defaultPaths.root}`).toBe(join(dir, ".pi/steward/teams/default"));
		expect(!loadTeam(defaultPaths).members.flatOld && !loadTeam(defaultPaths).members.flatNew, "不得回退读取旧平铺 team.json").toBeTruthy();

		// 新旧 .steward/teams/default 并存时，新位置空壳不遮住旧 teams/default 花名册，新位置有 team.json 后优先
		const legacyDef = join(dir, ".steward/teams/default");
		mkdirSync(legacyDef, { recursive: true });
		const legacyPaths = stewardPaths(dir);
		expect(legacyPaths.root, `旧 .steward/teams/default 存在时应读旧位置：${legacyPaths.root}`).toBe(legacyDef);
		const oldTeam = loadTeam(legacyPaths);
		hireMembers(oldTeam, legacyPaths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(legacyPaths, oldTeam);

		const preferredDef = join(dir, ".pi/steward/teams/default");
		mkdirSync(preferredDef, { recursive: true });
		const resumed = stewardPaths(dir);
		expect(resumed.root === legacyDef && loadTeam(resumed).members.w1, "新位置 teams/default 只有空壳时仍应读到旧花名册").toBeTruthy();
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		expect(stewardPaths(dir).root, "新位置 teams/default 已有花名册时使用新位置，即使团队为空").toBe(preferredDef);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("路径：半迁移（旧 teams/default + 新命名团队）不吞旧花名册，完整迁移才切新位置", async () => {
	const pathsMod = __load5;
	const dir = mkdtempSync(join(tmpdir(), "steward-half-migration-"));
	try {
		// 旧布局：默认团队 w1 在 .steward/teams/default，另有一个旧版命名团队在 .steward/teams/legacy-foo。
		const legacy = join(dir, ".steward");
		const legacyDef = join(legacy, "teams", "default");
		mkdirSync(legacyDef, { recursive: true });
		const oldPaths = stewardPaths(dir);
		expect(oldPaths.root, `新位置不存在时默认团队应落旧 teams/default：${oldPaths.root}`).toBe(legacyDef);
		const oldTeam = loadTeam(oldPaths);
		hireMembers(oldTeam, oldPaths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(oldPaths, oldTeam);
		// 旧布局里新建命名团队仍落旧目录（当时新位置还不存在）；新位置出现后新建的落新位置。
		expect(stewardPaths(dir, "fresh-foo").root, "纯旧布局新建命名团队应落旧目录").toBe(join(legacy, "teams", "fresh-foo"));
		const legacyNamed = stewardPaths(dir, "legacy-foo");
		expect(legacyNamed.root, `旧版命名团队应在旧目录：${legacyNamed.root}`).toBe(join(legacy, "teams", "legacy-foo"));
		mkdirSync(legacyNamed.root, { recursive: true });
		const legacyNamedTeam = loadTeam(legacyNamed);
		hireMembers(legacyNamedTeam, legacyNamed, [{ name: "lf1", role: "worker", department: "" }]);
		saveTeam(legacyNamed, legacyNamedTeam);

		// 新位置局部就绪：部分迁移建出了 .pi/steward/teams/new-foo，默认团队花名册仍只在旧目录。
		const preferred = join(dir, ".pi/steward");
		const preferredDef = join(preferred, "teams", "default");
		const newNamedRoot = join(preferred, "teams", "new-foo");
		mkdirSync(newNamedRoot, { recursive: true });
		const newNamed = stewardPaths(dir, "new-foo");
		expect(newNamed.root, `已存在的命名团队目录应就地使用：${newNamed.root}`).toBe(newNamedRoot);
		mkdirSync(newNamed.root, { recursive: true });
		const newNamedTeam = loadTeam(newNamed);
		hireMembers(newNamedTeam, newNamed, [{ name: "nf1", role: "worker", department: "" }]);
		saveTeam(newNamed, newNamedTeam);

		// 半迁移重启：默认团队仍读旧 teams/default，整组不拆开。
		const half = stewardPaths(dir);
		expect(half.root, `半迁移时默认团队应继续读旧 teams/default：${half.root}`).toBe(legacyDef);
		expect(loadTeam(half).members.w1, "半迁移重启不得把默认团队花名册读空").toBeTruthy();
		expect(half.team === join(legacyDef, "team.json") && half.tasks === join(legacyDef, "tasks.json"), "花名册与账本整组留在旧目录，不拆开").toBeTruthy();
		const names = pathsMod.listTeamNames(dir);
		expect(names.includes("legacy-foo") && names.includes("new-foo"), `新旧命名团队都要列出来：${names.join(",")}`).toBeTruthy();
		expect(stewardPaths(dir, "fresh-bar").root, "半迁移时新建命名团队应落新位置").toBe(join(preferred, "teams", "fresh-bar"));
		expect(pathsMod.teamExists(dir, "legacy-foo") && pathsMod.teamExists(dir, "new-foo"), "两处命名团队都应视为存在").toBeTruthy();
		expect(stewardPaths(dir, "legacy-foo").root === legacyNamed.root && loadTeam(stewardPaths(dir, "legacy-foo")).members.lf1, "旧版命名团队入口仍可用").toBeTruthy();
		expect(pathsMod.activeTeamFile(dir), "项目指针属于项目级文件，写在新位置").toBe(join(preferred, "active-team"));

		// 激活旧版命名团队：指针写在新位置，但指向旧目录的团队时仍然认得。
		pathsMod.writeActiveTeam(dir, "legacy-foo");
		expect(pathsMod.readActiveTeam(dir), "active-team 指向旧目录的命名团队应生效").toBe("legacy-foo");
		expect(stewardPaths(dir).root, `按指针解析应落到旧目录命名团队：${stewardPaths(dir).root}`).toBe(legacyNamed.root);
		pathsMod.writeActiveTeam(dir, "default");

		// 完整迁移：新位置 teams/default 有了自己的 team.json → 默认团队切新位置，旧数据原样保留。
		mkdirSync(preferredDef, { recursive: true });
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify(oldTeam));
		const migrated = stewardPaths(dir);
		expect(migrated.root === preferredDef && loadTeam(migrated).members.w1, "完整迁移后应读新位置花名册").toBeTruthy();
		expect(existsSync(join(legacyDef, "team.json")) && loadTeam(oldPaths).members.w1, "旧数据不得被覆盖或删除").toBeTruthy();

		// 冲突：新旧各有完整花名册时以新位置为准，旧文件仍原样保留。
		writeFileSync(join(preferredDef, "team.json"), JSON.stringify({ ...oldTeam, members: {} }));
		expect(stewardPaths(dir, "default").root, "冲突数据以新位置为准").toBe(preferredDef);
		expect(loadTeam(oldPaths).members.w1, "冲突时旧花名册不被改写").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 清除全部设定 ----
it("clear：新旧 teams/default 目录都删掉，保留项目级 config.json 与其他命名团队", () => {
	const { dir, paths } = freshProject("wipe");
	// 造点内容，确认不是只删空目录；同时放入项目共享配置，clear 不得误删项目共享配置。
	writeFileSync(paths.projectConfig, JSON.stringify({ maxTeamSize: 20 }));
	writeFileSync(join(paths.root, "team.json"), JSON.stringify({ members: { w1: {} } }));
	mkdirSync(join(dir, ".steward/teams/default"), { recursive: true });
	writeFileSync(join(dir, ".steward/teams/default/team.json"), "{}");
	const { removed } = wipeStewardState(dir);
	expect(removed.length, `应删两个位置，实际 ${removed.join(",")}`).toBe(2);
	expect(!existsSync(paths.root), ".pi/steward/teams/default 还在").toBeTruthy();
	expect(!existsSync(join(dir, ".steward/teams/default")), ".steward/teams/default 还在").toBeTruthy();
	expect(existsSync(paths.projectConfig), "clear 默认团队不得误删项目级 .pi/steward/config.json").toBeTruthy();
	// 幂等：再删一次不报错、返回空。
	expect(wipeStewardState(dir).removed.length, "第二次应该没东西可删").toBe(0);
	// 不许伤到代码/别的插件状态。
	expect(existsSync(join(dir, ".pi")), ".pi 目录被误删").toBeTruthy();
});

it("只读沙箱：reviewer 默认启用 bwrap 改写 bash，禁用或无沙箱时安全降级且不破坏配置", async () => {
	
	const { DEFAULT_CONFIG } = __load6;
	const { pickConfig } = __load0;
	const { rewriteReadOnlyBashToolCall, sandboxCommand } = __load7;

	expect(DEFAULT_CONFIG.readonlySandbox, "默认应启用只读角色沙箱 readonlySandbox").toBe(true);
	expect(pickConfig({}, "config.json").readonlySandbox, "缺省配置 readonlySandbox 应为 true").toBe(true);
	expect(pickConfig({ readonlySandbox: false }, "config.json").readonlySandbox, "应支持配置关闭 readonlySandbox").toBe(false);

	const dir = mkdtempSync(join(tmpdir(), "steward-ro-sandbox-"));
	try {
		const nonBash = { toolName: "read", input: { path: "README.md" } };
		expect(rewriteReadOnlyBashToolCall(nonBash, dir, { enabled: true, sandboxAvailable: () => true }), "非 bash 工具不应改写").toBe(false);

		const disabled = { toolName: "bash", input: { command: "git status" } };
		expect(rewriteReadOnlyBashToolCall(disabled, dir, { enabled: false, sandboxAvailable: () => true }), "关闭开关时不应改写").toBe(false);
		expect(disabled.input.command, "关闭时应保持原命令").toBe("git status");

		const unavailable = { toolName: "bash", input: { command: "git status" } };
		expect(rewriteReadOnlyBashToolCall(unavailable, dir, { enabled: true, sandboxAvailable: () => false }), "无沙箱时应退回原命令").toBe(false);
		expect(unavailable.input.command, "无沙箱降级时不得破坏原命令").toBe("git status");

		const wrapped = { toolName: "bash", input: { command: "echo 'hi' && git status" } };
		const rewrote = rewriteReadOnlyBashToolCall(wrapped, dir, { enabled: true, sandboxAvailable: () => true });
		if (sandboxCommand("true", dir)) {
			expect(rewrote === true &&
					(wrapped.input.command.startsWith("bwrap") || wrapped.input.command.includes("/bwrap")) &&
					wrapped.input.command.includes("--ro-bind") &&
					wrapped.input.command.includes("git status"), `可用 bwrap 时应把命令包裹在只读挂载里：${wrapped.input.command}`).toBeTruthy();
		} else {
			expect(rewrote === false && wrapped.input.command === "echo 'hi' && git status", "当前环境无 bwrap 时应静默回退").toBeTruthy();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("临时清理：仅清理超 30 分钟且无活跃改动/无锁/非排除的 steward 临时目录，并受预算限制", async () => {
	
	const { sweepStaleTempDirs, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER, markManagedTempDir } = __load8;
	const { acquireProjectLock } = __load9;

	const root = mkdtempSync(join(tmpdir(), "tmp-cleanup-suite-"));
	const now = 1_800_000_000_000;
	const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
	const recentSec = (now - 120_000) / 1000;
	const touch = (target: string, sec: number) => utimesSync(target, sec, sec);

	try {
		// 1) 超 30 分钟的 steward-* / pi-steward-* 目录（带归属标记）：应当被删。
		const oldSteward = join(root, "steward-old-1");
		const oldPiSteward = join(root, "pi-steward-old-2");
		mkdirSync(join(oldSteward, "sub"), { recursive: true });
		writeFileSync(join(oldSteward, "sub", "a.txt"), "x", "utf8");
		markManagedTempDir(oldSteward);
		touch(join(oldSteward, MANAGED_TMP_MARKER), oldSec);
		touch(join(oldSteward, "sub", "a.txt"), oldSec);
		touch(join(oldSteward, "sub"), oldSec);
		touch(oldSteward, oldSec);

		mkdirSync(oldPiSteward, { recursive: true });
		markManagedTempDir(oldPiSteward);
		touch(join(oldPiSteward, MANAGED_TMP_MARKER), oldSec);
		touch(oldPiSteward, oldSec);

		// 1b) 同前缀但没有任何归属标记的真实目录：无论多旧都不得删（旧实现会把它当自家产物）。
		const unowned = join(root, "steward-unrelated-project");
		mkdirSync(unowned, { recursive: true });
		writeFileSync(join(unowned, "draft.txt"), "别动我", "utf8");
		touch(join(unowned, "draft.txt"), oldSec);
		touch(unowned, oldSec);

		// 1d) 标记是符号链接（指向别处一份合法标记）：不认作自家产物，绝不清理。
		const markerSource = join(root, "marker-source");
		mkdirSync(markerSource, { recursive: true });
		markManagedTempDir(markerSource);
		const symlinkMarkerDir = join(root, "steward-symlink-marker");
		mkdirSync(symlinkMarkerDir, { recursive: true });
		writeFileSync(join(symlinkMarkerDir, "payload.txt"), "别人的", "utf8");
		symlinkSync(join(markerSource, MANAGED_TMP_MARKER), join(symlinkMarkerDir, MANAGED_TMP_MARKER), "file");

		// 1e) 标记存在但不是普通文件（目录）：同样不认。
		const dirMarkerDir = join(root, "steward-dir-marker");
		mkdirSync(join(dirMarkerDir, MANAGED_TMP_MARKER), { recursive: true });
		writeFileSync(join(dirMarkerDir, "payload.txt"), "别人的", "utf8");
		for (const rel of ["payload.txt", MANAGED_TMP_MARKER, ""]) {
			touch(join(dirMarkerDir, rel), oldSec);
			touch(join(symlinkMarkerDir, rel), oldSec);
		}

		// 1c) 有标记，但扫描深度上限（4 层）处还有子目录：无法确认深处没有新写入，必须保留。
		const deepUnknown = join(root, "steward-deep-unknown");
		mkdirSync(join(deepUnknown, "a/b/c/d/live"), { recursive: true });
		writeFileSync(join(deepUnknown, "a/b/c/d/live", "blob.bin"), "x", "utf8");
		markManagedTempDir(deepUnknown);
		for (const rel of ["a/b/c/d/live/blob.bin", "a/b/c/d/live", "a/b/c/d", "a/b/c", "a/b", "a", "", MANAGED_TMP_MARKER]) {
			touch(join(deepUnknown, rel), oldSec);
		}

		// 2) 未满 30 分钟的活跃目录：保留。
		const freshDir = join(root, "steward-fresh");
		mkdirSync(freshDir, { recursive: true });
		touch(freshDir, recentSec);

		// 3) 顶层目录 mtime 很旧，但内部子文件 2 分钟前刚被写入：深度校验必须保住它。
		const deepActive = join(root, "steward-deep-active");
		mkdirSync(join(deepActive, "nested"), { recursive: true });
		markManagedTempDir(deepActive);
		touch(join(deepActive, MANAGED_TMP_MARKER), oldSec);
		const nestedFile = join(deepActive, "nested", "live.log");
		writeFileSync(nestedFile, "running", "utf8");
		touch(nestedFile, recentSec);
		touch(join(deepActive, "nested"), oldSec);
		touch(deepActive, oldSec);

		// 4) 非 steward 前缀与符号链接：一律不得触碰（目标目录也完好）。
		const otherApp = join(root, "other-app-old");
		mkdirSync(otherApp, { recursive: true });
		touch(otherApp, oldSec);

		const symlinkTarget = join(root, "external-target");
		mkdirSync(symlinkTarget, { recursive: true });
		touch(symlinkTarget, oldSec);
		const symlinkEntry = join(root, "steward-symlink-old");
		symlinkSync(symlinkTarget, symlinkEntry, "dir");

		// 5) 在 exclude 排除清单中的旧目录：保留。
		const excludedDir = join(root, "steward-excluded-old");
		mkdirSync(excludedDir, { recursive: true });
		markManagedTempDir(excludedDir);
		touch(join(excludedDir, MANAGED_TMP_MARKER), oldSec);
		touch(excludedDir, oldSec);

		// 6) 持有活跃 SQLite 排他锁的旧目录：即使 mtime 很旧也必须跳过。
		const lockedDir = join(root, "steward-locked-old");
		const lockFile = join(lockedDir, ".pi/steward-locks/state.sqlite");
		const release = acquireProjectLock(lockFile, "exclusive");
		let maxDeleteRes;
		let sweepRes;
		try {
			markManagedTempDir(lockedDir);
			touch(join(lockedDir, MANAGED_TMP_MARKER), oldSec);
			touch(lockFile, oldSec);
			touch(join(lockedDir, ".pi/steward-locks"), oldSec);
			touch(join(lockedDir, ".pi"), oldSec);
			touch(lockedDir, oldSec);

			// 7) 预算限流：maxDelete: 1 每次至多删 1 条，剩下的留给下一轮。
			maxDeleteRes = sweepStaleTempDirs({
				baseDir: root,
				now,
				exclude: [excludedDir],
				maxDelete: 1,
				maxDurationMs: 5_000,
			});
			expect(maxDeleteRes.removed.length, `maxDelete=1 时本轮只能删 1 个，实际 ${JSON.stringify(maxDeleteRes)}`).toBe(1);
			expect(maxDeleteRes.skippedBudget, `触达 maxDelete 上限时应记入 skippedBudget：${JSON.stringify(maxDeleteRes)}`).toBe(1);

			// 再跑一轮放开预算：剩下的那个超期目录也应删掉，其余全部安然无恙。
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

		expect(!existsSync(oldSteward) && !existsSync(oldPiSteward), "超 30 分钟且无锁的 steward 临时目录均应被清理").toBeTruthy();
		expect(existsSync(freshDir), "未满 30 分钟的新临时目录不得清理").toBeTruthy();
		expect(existsSync(unowned) && existsSync(join(unowned, "draft.txt")), "无归属标记的同前缀目录及其内容一律不得删除").toBeTruthy();
		expect(sweepRes.skippedUnowned, `无归属标记的同前缀目录应计入 skippedUnowned：${JSON.stringify(sweepRes)}`).toBeGreaterThanOrEqual(1);
		expect(existsSync(deepUnknown), "超出扫描深度仍可能有新写入时无法确认，必须保留").toBeTruthy();
		expect(existsSync(symlinkMarkerDir) && existsSync(join(symlinkMarkerDir, "payload.txt")), "标记为符号链接的目录不得清理").toBeTruthy();
		expect(existsSync(dirMarkerDir) && existsSync(join(dirMarkerDir, "payload.txt")), "标记不是普通文件的目录不得清理").toBeTruthy();
		expect(existsSync(deepActive) && existsSync(nestedFile), "内部近期活跃写入的临时目录不得清理").toBeTruthy();
		expect(existsSync(otherApp), "非 steward 前缀目录不得触碰").toBeTruthy();
		expect(existsSync(symlinkEntry) && existsSync(symlinkTarget), "符号链接及目标目录不得删除").toBeTruthy();
		expect(existsSync(excludedDir), "exclude 排除目录不得删除").toBeTruthy();
		expect(existsSync(lockedDir) && sweepRes.skippedLocked >= 1, `活跃 SQLite 锁占用的目录必须跳过：${JSON.stringify(sweepRes)}`).toBeTruthy();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("临时清理：清扫撞 0500 子目录报 EACCES 时保留原归属标记（原字节），不降级为 skippedUnowned，恢复权限后二扫成功删除", async (ctx) => {
		
		const { sweepStaleTempDirs, DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER } = __load8;

		// 0500 子目录挡得住的只有非 root 的 POSIX 运行时。
		if (process.platform === "win32") ctx.skip("win32 没有 POSIX 目录权限语义，造不出 EACCES");
		if (process.getuid?.() === 0) ctx.skip("root 下 0500 挡不住递归删除，造不出 EACCES");

		const root = mkdtempSync(join(tmpdir(), "tmp-cleanup-eacces-"));
		const now = 1_800_000_000_000;
		const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
		const touch = (target: string, sec: number) => utimesSync(target, sec, sec);

		// 原标记的 pid/createdAt 明显不是当前进程：复原必须原样回写，不得拿新标记覆盖。
		const dir = join(root, "steward-eacces-marker");
		const blocked = join(dir, "s-blocked");
		const markerPath = join(dir, MANAGED_TMP_MARKER);
		const markerBytes = `${JSON.stringify({
			version: 1,
			tool: "pi-steward",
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
			expect(first.errors, `撞 0500 子目录应记入 errors：${JSON.stringify(first)}`).toBeGreaterThanOrEqual(1);
			expect(first.removed.length, `未真正删除时不得计入 removed：${JSON.stringify(first)}`).toBe(0);
			expect(existsSync(dir), "rmSync 半途失败后目录仍在，必须保留").toBeTruthy();
			expect(first.skippedUnowned, `保留标记后不得降级为 skippedUnowned：${JSON.stringify(first)}`).toBe(0);
			expect(existsSync(markerPath), "清扫失败后归属标记必须仍在（否则下一轮会被当成无主残留永久滞留）").toBeTruthy();
			expect(readFileSync(markerPath, "utf8"), `复原必须原样写回原标记（pid/createdAt 不得改），实际 ${readFileSync(markerPath, "utf8").slice(0, 80)}`).toBe(markerBytes);

			// 恢复权限后第二次清扫：这次应当真正删掉，且不再报错。
			chmodSync(blocked, 0o700);
			unlocked = true;
			const second = sweepStaleTempDirs({ baseDir: root, now, maxDurationMs: 5_000 });
			expect(second.errors, `恢复权限后二次清扫不应再报错：${JSON.stringify(second)}`).toBe(0);
			expect(second.removed.includes(dir), `恢复权限后应成功删除该目录：${JSON.stringify(second)}`).toBeTruthy();
			expect(!existsSync(dir), "二次清扫成功后目录必须已从磁盘消失").toBeTruthy();
		} finally {
			if (!unlocked) {
				try {
					chmodSync(blocked, 0o700);
				} catch {
					// 夹具可能未建成，忽略。
				}
			}
			rmSync(root, { recursive: true, force: true });
		}
	});

it("日志路径归口：metrics / task-history / timeline / token-trace 落入 logs/ 且兼容合并读取旧扁平位置", async () => {
	
	const { legacyLogFile } = __load5;
	const { appendTaskMetric, readTaskMetrics } = __load10;
	const { appendTaskHistory, readTaskHistory } = __load11;
	const { ViewFeed } = __load12;

	const { dir, paths } = freshProject("logs-unify");
	expect(paths.logs, `logs 目录应为 ${join(paths.root, "logs")}，实际 ${paths.logs}`).toBe(join(paths.root, "logs"));
	expect(paths.metrics, `metrics 应落入 logs/：${paths.metrics}`).toBe(join(paths.logs, "metrics.jsonl"));
	expect(paths.taskHistory, `taskHistory 应落入 logs/：${paths.taskHistory}`).toBe(join(paths.logs, "task-history.jsonl"));
	expect(paths.timeline, `timeline 应落入 logs/：${paths.timeline}`).toBe(join(paths.logs, "timeline.jsonl"));
	expect(paths.tokenTrace, `tokenTrace 应落入 logs/：${paths.tokenTrace}`).toBe(join(paths.logs, "token-trace.jsonl"));

	const legacyMetrics = legacyLogFile(paths, "metrics.jsonl");
	const legacyHistory = legacyLogFile(paths, "task-history.jsonl");
	const legacyTimeline = legacyLogFile(paths, "timeline.jsonl");

	// 在旧扁平位置预置记录，模拟升级前的老项目目录。
	writeFileSync(
		legacyMetrics,
		`${JSON.stringify({
			version: 1,
			taskId: "t-old",
			member: "w1",
			codename: "阿岩",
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
			targetLabel: "阿岩",
			department: "",
			text: "旧任务",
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
			toLabel: "阿岩",
			kind: "assign",
			taskId: "t-old",
			summary: "旧消息",
		})}\n`,
		"utf8",
	);

	// 新写入应仅落入 logs/，不改动旧文件。
	appendTaskMetric(paths, {
		version: 1,
		taskId: "t-new",
		member: "w1",
		codename: "阿岩",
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
		targetLabel: "阿岩",
		department: "",
		text: "新任务",
		outcome: "done",
		createdAt: 3000,
		finishedAt: 4000,
		durationMs: 1000,
		closedBy: "boss",
		closedByLabel: "boss",
	});

	expect(existsSync(paths.metrics) && existsSync(paths.taskHistory), "新写入必须落到 logs/ 下").toBeTruthy();
	expect(readFileSync(legacyMetrics, "utf8").trim().split(/\r?\n/).length === 1 &&
			readFileSync(legacyHistory, "utf8").trim().split(/\r?\n/).length === 1, "新写入不得改写旧位置文件").toBeTruthy();

	const metrics = readTaskMetrics(paths);
	expect(metrics.length === 2 && metrics[0]!.taskId === "t-old" && metrics[1]!.taskId === "t-new", `readTaskMetrics 应合并新旧两条：${JSON.stringify(metrics)}`).toBeTruthy();
	const history = readTaskHistory(paths);
	expect(history.length === 2 && history[0]!.taskId === "t-old" && history[1]!.taskId === "t-new", `readTaskHistory 应合并新旧两条：${JSON.stringify(history)}`).toBeTruthy();

	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacyTimeline);
	const added = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-new", summary: "新消息", ts: 3500 });
	expect(added.id !== "m-2" && !feed.allMessages().some((one) => one !== added && one.id === added.id), `接续旧历史后新消息 ID 不得与旧记录 m-1/m-2 撞车，实际 ${added.id}`).toBeTruthy();
	expect(feed.allMessages().length, "内存流水线应合并旧+新消息").toBe(2);
	expect(existsSync(paths.timeline), "新消息应落入 logs/timeline.jsonl").toBeTruthy();
	expect(readFileSync(legacyTimeline, "utf8").trim().split(/\r?\n/).length, `旧 timeline.jsonl 不应被改写，目录=${dir}`).toBe(1);
});

/** 指标记录夹具：只保留读取路径真正关心的字段，便于按 ts 序列比对。 */
const metricRecord = (
	taskId: string,
	usageInput = 10,
	status: TaskMetricRecord["status"] = "done",
): TaskMetricRecord => ({
	version: 1,
	taskId,
	member: "w1",
	codename: "阿岩",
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

/** 冷读基准：直接按磁盘原文解析 taskId 序列，完全不经过被测模块的读取缓存。 */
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

/** 热读：走被测模块的 readTaskMetrics（legacy 空时即单文件口径）。 */
const hotTaskIds = (readTaskMetrics: (paths: StewardPaths) => TaskMetricRecord[], paths: StewardPaths): string =>
	readTaskMetrics(paths)
		.map((r) => r.taskId)
		.join(",");

const writeMetricRows = (file: string, rows: readonly unknown[]): void => {
	writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
};

it("metrics 读取缓存：指纹完全一致才复用解析，任何变化一律整份重解（同 inode 改写/截断/换 inode/追加）", async () => {
	
	const { appendTaskMetric, readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-fingerprint");
	mkdirSync(paths.logs, { recursive: true });
	/** 热读必须等于磁盘原文冷读（缓存只要能改变观测结果，这里就会不等）。 */
	const coldAssert = (label: string): string => {
		const hot = hotTaskIds(readTaskMetrics, paths);
		const cold = diskTaskIds(paths.metrics).join(",");
		expect(hot, `${label}：热读必须等于冷读，hot=${hot} cold=${cold}`).toBe(cold);
		return hot;
	};

	// A) 指纹不变时重复读结果稳定（命中缓存路径）。
	writeMetricRows(paths.metrics, [metricRecord("t-1"), metricRecord("t-2")]);
	expect(hotTaskIds(readTaskMetrics, paths), "首读应为 t-1,t-2").toBe("t-1,t-2");
	expect(coldAssert("指纹不变重复读"), "指纹不变时重复读必须仍为 t-1,t-2").toBe("t-1,t-2");

	// B) 追加后下一次读立刻可见，且不重复既有记录。
	appendTaskMetric(paths, metricRecord("t-3"));
	expect(hotTaskIds(readTaskMetrics, paths), "追加后必须立刻可见").toBe("t-1,t-2,t-3");

	// C) 同 inode 原地改写：只改中间行且体积变大（末行链与旧行数都还在，增量续读会漏掉）。
	const inoBefore = statSync(paths.metrics).ino;
	writeMetricRows(paths.metrics, [metricRecord("t-1"), metricRecord("t-9"), metricRecord("t-3"), metricRecord("t-4")]);
	expect(statSync(paths.metrics).ino, "夹具要求原地改写（同 inode）").toBe(inoBefore);
	expect(coldAssert("同 inode 中间行改写"), "同 inode 改写必须整份重解").toBe("t-1,t-9,t-3,t-4");

	// D) 同 inode 同体积改写：只能靠 mtime/ctime 指纹失配重解。
	writeMetricRows(paths.metrics, [metricRecord("t-20"), metricRecord("t-21")]);
	const sameSize = statSync(paths.metrics).size;
	writeMetricRows(paths.metrics, [metricRecord("t-30"), metricRecord("t-31")]);
	const later = new Date(Date.now() + 1000);
	utimesSync(paths.metrics, later, later); // 拉开 mtime，避免连续写落入同一毫秒
	expect(statSync(paths.metrics).ino, "夹具要求同 inode").toBe(inoBefore);
	expect(statSync(paths.metrics).size, "夹具要求同体积").toBe(sameSize);
	expect(coldAssert("同 inode 同体积改写"), "同体积改写必须整份重解").toBe("t-30,t-31");

	// E) 换 inode（rename 覆盖）：不得复用旧 inode 的解析结果。
	const staging = join(paths.logs, "staging.jsonl");
	writeMetricRows(staging, [metricRecord("t-50"), metricRecord("t-51"), metricRecord("t-52")]);
	renameSync(staging, paths.metrics);
	expect(statSync(paths.metrics).ino, "夹具要求换 inode").not.toBe(inoBefore);
	expect(coldAssert("换 inode"), "换 inode 必须重新解析").toBe("t-50,t-51,t-52");

	// F) 原地截断（同 inode 变小）：不得保留旧记录。
	writeMetricRows(paths.metrics, [metricRecord("t-60")]);
	expect(coldAssert("原地截断"), "截断后必须只返回剩余记录").toBe("t-60");

	// G) 坏行跳过语义不变；文件消失（ENOENT）返回空而非报错。
	appendFileSync(paths.metrics, '{"version":1,' , "utf8");
	expect(coldAssert("尾部坏半行"), "坏半行必须跳过").toBe("t-60");
	rmSync(paths.metrics);
	expect(readTaskMetrics(paths).length, "ENOENT 仍应返回空数组").toBe(0);
	expect(coldAssert("文件消失后"), "文件消失后热读也应为空").toBe("");
	rmSync(dir, { recursive: true, force: true });
});

it("metrics 读取缓存：legacy 与当前文件合并口径/顺序不变，改写上一轮返回值不得写脏缓存", async () => {
	
	const { legacyLogFile } = __load5;
	const { readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-merge-isolation");
	mkdirSync(paths.logs, { recursive: true });
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	writeMetricRows(legacy, [metricRecord("t-legacy-1"), metricRecord("t-legacy-2")]);
	writeMetricRows(paths.metrics, [metricRecord("t-current-1")]);

	// 合并顺序：legacy 在前、current 在后，逐条与磁盘原文一致。
	const diskMerged = [...diskTaskIds(legacy), ...diskTaskIds(paths.metrics)].join(",");
	expect(hotTaskIds(readTaskMetrics, paths), `合并口径应为 ${diskMerged}`).toBe(diskMerged);
	expect(hotTaskIds(readTaskMetrics, paths), "热读第二遍必须仍与冷读一致").toBe(diskMerged);

	// 命中缓存期间向 legacy 追加：下一次读必须立刻可见（两份文件各自独立指纹）。
	appendFileSync(legacy, `${JSON.stringify(metricRecord("t-legacy-3"))}\n`, "utf8");
	expect(hotTaskIds(readTaskMetrics, paths), `legacy 追加后必须立刻可见，实际 ${hotTaskIds(readTaskMetrics, paths)}`).toBe("t-legacy-1,t-legacy-2,t-legacy-3,t-current-1");

	// 读方就地改写上一轮返回对象：下一轮必须返回缓存原文。
	const first = readTaskMetrics(paths);
	expect(first[0]!.usage.input === 10 && first[0]!.codename === "阿岩", "首读字段应来自磁盘").toBeTruthy();
	first[0]!.usage.input = 999;
	first[0]!.codename = "tampered";
	const second = readTaskMetrics(paths);
	expect(second[0]!.usage.input, `第二轮 usage 不得被写脏，实际 ${second[0]!.usage.input}`).toBe(10);
	expect(second[0]!.codename, `第二轮 codename 不得被写脏，实际 ${second[0]!.codename}`).toBe("阿岩");
	expect(second[0] !== first[0] && second[0]!.usage !== first[0]!.usage, "命中缓存必须交付新对象，不得共享引用").toBeTruthy();

	// 替换记录（同 taskId 新内容）在正常刷新中可见，且不产生额外条目。
	writeMetricRows(paths.metrics, [metricRecord("t-current-2")]);
	expect(hotTaskIds(readTaskMetrics, paths), "替换后的 current 记录必须可见").toBe("t-legacy-1,t-legacy-2,t-legacy-3,t-current-2");
	rmSync(dir, { recursive: true, force: true });
});

it("metrics 去重：legacy 与 current 的同一轮记录只算一次，汇总用量不翻倍", async () => {
	const { legacyLogFile } = __load5;
	const { readTaskMetrics, summarizeTaskMetrics } = __load10;
	const { dir, paths } = freshProject("metrics-dedupe");
	mkdirSync(paths.logs, { recursive: true });
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	const record = metricRecord("t-dupe");
	writeMetricRows(legacy, [record]);
	writeMetricRows(paths.metrics, [record]);
	const rows = readTaskMetrics(paths);
	expect(rows.length, `同一轮记录跨旧/现文件应只读回一条：${JSON.stringify(rows)}`).toBe(1);
	const summary = summarizeTaskMetrics([...rows, { ...record, usage: { ...record.usage } }]);
	expect(summary.totalTasks, `重复记录不得把任务数翻倍：${JSON.stringify(summary)}`).toBe(1);
	expect(summary.byRole[0]?.usage.total, `重复记录不得把 token 翻倍：${JSON.stringify(summary.byRole)}`).toBe(15);
	expect(summary.totalWorkMs === 1000 && summary.parallelism === 1, `重复记录不得虚增活跃时长：${JSON.stringify(summary)}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("仓库地图：重写 map.md 走同目录临时文件 + rename，读者不会看到半截", async () => {
	const { writeRepoSkeleton } = __load13;
	const { dir, paths } = freshProject("repo-map-atomic");
	mkdirSync(join(dir, "src"), { recursive: true });
	const source = join(dir, "src", "a.ts");
	writeFileSync(source, "export const a = 1;\n", "utf8");
	const target = join(paths.root, "map.md");
	const first = writeRepoSkeleton(paths);
	expect(first === target && existsSync(target), `仓库地图应写到 ${target}`).toBeTruthy();
	const before = statSync(target).ino;
	writeFileSync(source, "export const a = 2;\n", "utf8");
	const second = writeRepoSkeleton(paths);
	expect(second, "重写后仍应返回同一路径").toBe(target);
	expect(statSync(target).ino, "原地 writeFileSync 保持 inode；原子 replace 必须换 inode").not.toBe(before);
	expect(!existsSync(`${target}.${process.pid}.tmp`), "成功替换后不得残留临时文件").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

/**
 * 统计「被测代码对某个具体路径」的 `readFileSync` 次数，用来判定「命中缓存时没有真的重读文件」。
 *
 * 不能用进程级字节计数（Linux `/proc/self/io` 的 `rchar`）：那个计数按字节累计，任何无关读写、
 * 甚至行内容长度/数字位数的变化都会让差值为非零而假红。迁移后改由文件内 `vi.mock("node:fs")`
 * 的包装器统一记路径（`fsFaults.reads`），只统计目标路径，其余原样委托真实现。
 * 回调结束（含抛错）后在 finally 里关窗，绝不留全局副作用。
 */
const readFileSyncCalls = async (
	targets: string[],
	run: () => void | Promise<void>,
): Promise<Record<string, number>> => {
	const wanted = new Set(targets);
	const counts = new Map(targets.map((target) => [target, 0]));
	const before = fsFaults.reads.length;
	// 上一轮（含抛错）没关窗就不允许继续往下跑，否则后续用例会静默测到错的东西。
	expect(fsFaults.counting, "进入统计前读取统计窗口必须已关闭").toBe(false);
	fsFaults.counting = true;
	try {
		await run();
	} finally {
		fsFaults.counting = false;
	}
	// 还原失败会污染同进程后续所有用例，必须显式报错而不是静静带着钩子往下跑。
	expect(fsFaults.counting, "统计结束后必须关闭读取统计窗口").toBe(false);
	for (const one of fsFaults.reads.slice(before)) {
		if (wanted.has(one)) counts.set(one, (counts.get(one) ?? 0) + 1);
	}
	return Object.fromEntries(counts);
};

it("metrics 读取缓存：畸形 role 归一为 worker 且 role 不回写缓存，命中时零读取、指纹变化时必重读", async () => {
	
	const { appendTaskMetric, readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-role-shape");
	mkdirSync(paths.logs, { recursive: true });
	// 合法行（version/taskId/member 都齐），但 role 写成对象：宝塔式畸形历史数据。
	// 若按 `as Role` 直接 cast，对象引用会进记录；一旦共享引用，读方改 `role.label` 就会把缓存写脏。
	const malformed = { ...metricRecord("t-role-obj"), role: { label: "worker" } };
	const good = { ...metricRecord("t-role-str"), role: "reviewer" };
	writeMetricRows(paths.metrics, [malformed, good]);

	const first = readTaskMetrics(paths);
	expect(first.length === 2 && first[0]!.taskId === "t-role-obj", `两条记录都应读出，实际 ${first.map((r) => r.taskId)}`).toBeTruthy();
	expect(first[0]!.role, `畸形 role 必须归一为 worker 字符串，实际 ${JSON.stringify(first[0]!.role)}`).toBe("worker");
	expect(typeof first[0]!.role, "role 必须是字符串，绝不能是外部对象引用").toBe("string");
	expect(first[1]!.role, "字符串 role 必须原样保留").toBe("reviewer");

	// 读方把 role 改成对象并就地改字段：下一轮必须仍是归一后的原值。
	first[0]!.role = { label: "tampered" } as unknown as Role;
	first[1]!.role = "manager";
	const second = readTaskMetrics(paths);
	expect(typeof second[0]!.role === "string" && second[0]!.role === "worker", `第二轮 role 不得被写脏，实际 ${JSON.stringify(second[0]!.role)}`).toBeTruthy();
	expect(second[1]!.role, `第二轮字符串 role 不得被写脏，实际 ${second[1]!.role}`).toBe("reviewer");
	// 再改一轮，第三轮仍干净；且每轮都是不同对象。
	second[0]!.role = { label: "tampered-again" } as unknown as Role;
	const third = readTaskMetrics(paths);
	expect(typeof third[0]!.role === "string" && third[0]!.role === "worker", "任意轮次改写都不得回写缓存").toBeTruthy();
	expect(third[0], "每轮必须交付新对象").not.toBe(second[0]!);

	// 正常记录与合并口径不受影响：legacy 仍在前。
	const { legacyLogFile } = __load5;
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	writeMetricRows(legacy, [metricRecord("t-legacy-role")]);
	expect(readTaskMetrics(paths).map((r) => r.taskId).join(","), "合并顺序仍应是 legacy 在前、current 在后").toBe("t-legacy-role,t-role-obj,t-role-str");

	// 冷读 = 磁盘原文（role 归一后），逐字段与热读一致。
	expect(readTaskMetrics(paths).map((r) => `${r.taskId}:${r.role}`).join(","), "冷读归一结果必须与热读一致").toBe("t-legacy-role:worker,t-role-obj:worker,t-role-str:reviewer");

	// 「缓存复用」断言：命中时只 stat 取指纹 + 交付，不得真的把文件读进内存（读次数为 0）。
	// 按目标路径统计 fs 读取次数，而不是照着进程级字节计数：计数按字节累计，命中窗口里只要有
	// 任何无关读写（甚至同一份数据的行长度/数字位数变化）就会让差值为非零而假红；
	// 耗时阈值在单测里同样不可靠。缓存被禁用（每次都重读）时这条必红。
	const noise = join(dir, "noise.txt");
	const hitReads = await readFileSyncCalls([paths.metrics], () => {
		const hit = readTaskMetrics(paths);
		expect(hit.length, "命中路径仍应返回 3 条").toBe(3);
		// 反假红：命中窗口里故意做两次长度不同的无关读写，旧 rchar 断言会因此漂移，
		// 按目标路径计数则完全不受影响。
		writeFileSync(noise, "x");
		readFileSync(noise, "utf8");
		writeFileSync(noise, "x".repeat(4096));
		readFileSync(noise, "utf8");
	});
	expect(hitReads[paths.metrics], `指纹未变时命中缓存不得重读文件，实际读 ${hitReads[paths.metrics]} 次：${paths.metrics}`).toBe(0);
	// 反向验证：文件指纹真变了（追加一行）就必须重新读取，而不是继续交旧结果。
	appendTaskMetric(paths, metricRecord("t-append-fresh"));
	const missReads = await readFileSyncCalls([paths.metrics], () => {
		readTaskMetrics(paths);
	});
	expect(missReads[paths.metrics], `指纹变化时必须重读文件，实际读 ${missReads[paths.metrics]} 次`).toBeGreaterThanOrEqual(1);
	// 计数窗口结束后补丁必须已拆：此刻的读走的是原始实现，计数与上一轮无关。
	rmSync(dir, { recursive: true, force: true });
});

it("metrics 读取缓存：5 万条以上记录冷热读都不抛 RangeError，且热读等于冷读", async () => {
	
	const { readTaskMetrics } = __load10;

	const { dir, paths } = freshProject("metrics-cache-huge");
	mkdirSync(paths.logs, { recursive: true });
	const ROWS = 60_000;
	const lines: string[] = [];
	for (let i = 0; i < ROWS; i += 1) lines.push(JSON.stringify(metricRecord(`t-${i}`)));
	writeFileSync(paths.metrics, `${lines.join("\n")}\n`, "utf8");

	const cold = readTaskMetrics(paths);
	expect(cold.length, `冷读条数应为 ${ROWS}，实际 ${cold.length}`).toBe(ROWS);
	expect(cold[ROWS - 1]!.taskId, "冷读必须读到末条").toBe(`t-${ROWS - 1}`);
	const hot = readTaskMetrics(paths);
	expect(hot.length, `缓存命中条数应为 ${ROWS}，实际 ${hot.length}`).toBe(ROWS);
	expect(hot[ROWS - 1]!.taskId, "缓存命中必须读到末条").toBe(`t-${ROWS - 1}`);
	expect(hot[0], "缓存命中必须交付独立对象").not.toBe(cold[0]!);
	rmSync(dir, { recursive: true, force: true });
});

it("锁等待：跨进程持锁期间 busy timeout 必须等待并在释放后成功，默认 0 仍由 errcode 5/6 转 ProjectBusyError（R-31）", async () => {
	const { spawn } = await import("node:child_process");
	const { DatabaseSync } = await import("node:sqlite");
	const { acquireProjectLock, ProjectBusyError } = __load9;
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-timeout-"));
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
		expect(existsSync(ready), "持锁子进程应先拿到排他锁再通知父进程").toBeTruthy();

		// 0ms：裸 SQLite 的 SQLITE_BUSY/SQLITE_LOCKED（errcode 5/6）经 acquireProjectLock 转成 ProjectBusyError。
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
		expect(rawCode === 5 || rawCode === 6, `裸 SQLite 抢锁失败应报 errcode 5/6，实际 ${rawCode}`).toBeTruthy();
		let busy: unknown;
		try {
			acquireProjectLock(lockFile, "exclusive");
		} catch (error) {
			busy = error;
		}
		expect(busy instanceof ProjectBusyError, `默认 timeoutMs=0 应立即抛 ProjectBusyError，实际 ${busy}`).toBeTruthy();

		// 正数：等待期间不能报错，持锁方释放后必须拿到；两种实现（Node 24 的 timeout 选项 / PRAGMA）都成立。
		const waitedAt = Date.now();
		const release = acquireProjectLock(lockFile, "exclusive", 4000);
		const waited = Date.now() - waitedAt;
		expect(waited, `持锁方占用期间应真等待，实际 ${waited}ms`).toBeGreaterThanOrEqual(500);
		release();
	} finally {
		child.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
});

it("锁不可用：ENOENT/EEXIST/ENOTDIR 与只读目录(SQLITE_CANTOPEN) 都必须映射成可读文案，不吐原始 syscall/SQLite 文本", async () => {
	const { acquireProjectLock, LockUnavailableError, ProjectBusyError } = __load9;
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-unavailable-"));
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
		expect(error instanceof LockUnavailableError, `${code} 必须抛 LockUnavailableError，实际：${error}`).toBeTruthy();
		expect(!(error instanceof ProjectBusyError), `${code} 不能被误报成「另一个进程正在使用」`).toBeTruthy();
		expect((error as Error).message.includes(code), `必须点名 ${code}：${(error as Error).message}`).toBeTruthy();
		expect((error as Error).message.includes(lockPath), `必须点名锁路径：${(error as Error).message}`).toBeTruthy();
		expect(!/mkdir '|file already exists|unable to open database file/i.test((error as Error).message), `不得把原始 syscall/SQLite 文本当错误信息：${(error as Error).message}`).toBeTruthy();
	};
	try {
		// ENOENT：锁目录是悬空符号链接（目标已被删除），建目录阶段就失败。
		const dangling = join(dir, "dangling");
		symlinkSync(join(dir, "gone-target"), dangling);
		const danglingLock = join(dangling, "state.sqlite");
		expectLockError(grab(danglingLock), "ENOENT", danglingLock);

		// EEXIST：锁目录的父级已被普通文件占位（递归 mkdir 直接读到 EEXIST）。
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a dir\n");
		const occupiedLock = join(blocker, "state.sqlite");
		expectLockError(grab(occupiedLock), "EEXIST", occupiedLock);

		// ENOTDIR：中间某级父目录不是目录。
		const notDirLock = join(blocker, "sub", "state.sqlite");
		expectLockError(grab(notDirLock), "ENOTDIR", notDirLock);

		// SQLITE_CANTOPEN(14)：锁目录存在但不可写（0555），打开锁文件时 SQLite 只报裸文本。
		mkdirSync(readOnlyDir, { recursive: true });
		chmodSync(readOnlyDir, 0o555);
		const unopenableLock = join(readOnlyDir, "state.sqlite");
		const cantOpen = grab(unopenableLock);
		expect(cantOpen instanceof LockUnavailableError, `不可写锁目录必须抛 LockUnavailableError，实际：${cantOpen}`).toBeTruthy();
		expect((cantOpen as Error).message.includes("SQLITE_CANTOPEN"), `应点名 SQLITE_CANTOPEN：${(cantOpen as Error).message}`).toBeTruthy();
		expect((cantOpen as Error).message.includes(unopenableLock), `必须点名锁路径：${(cantOpen as Error).message}`).toBeTruthy();
		expect(!/unable to open database file/i.test((cantOpen as Error).message), `不得把裸 SQLite 文本当错误信息：${(cantOpen as Error).message}`).toBeTruthy();
	} finally {
		if (existsSync(readOnlyDir)) chmodSync(readOnlyDir, 0o755);
		rmSync(dir, { recursive: true, force: true });
	}
});

